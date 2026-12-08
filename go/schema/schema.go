// Package schema installs and migrates the Workhorse schema with no Node.js.
//
// The package runs the schema plan of this module version: a copy of sql/schema-plan.json that
// the package embeds (ADR 0128). It follows the runner procedure of protocol/README.md, as the
// Python runner and the workhorse schema commands of the Node.js CLI do. Thus each one
// gives the same reports and the same errors.
//
// A run uses one dedicated connection in autocommit mode, and sends each query through the simple
// query protocol with no parameters. Install and Migrate open that connection from a database URL
// and close it at the end. InstallConn and MigrateConn use a connection of the caller, and refuse
// one that is inside a transaction.
//
// Migrate applies additive steps only. It stops before a contract step, and reports the stop.
// The Node.js CLI applies a contract step with workhorse schema contract.
//
// The command github.com/stablemates/workhorse/go/cmd/workhorse-schema runs Install and Migrate
// from a deployment step.
//
// The package is apart from the workhorse package, so a worker binary does not carry the plan.
package schema

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// MigrateOptions configures [Migrate] and [MigrateConn].
type MigrateOptions struct {
	// LockTimeout bounds the wait of each transactional step for a table lock. Zero gives the
	// default of the schema plan, 5 seconds. [NoLockTimeout] removes the bound. Another value must
	// be a positive whole number of milliseconds, at most 2147483647 milliseconds. The wait for a peer
	// migrator, on the workhorse:schema-migration advisory lock, has no bound.
	LockTimeout time.Duration
}

// NoLockTimeout is the [MigrateOptions] LockTimeout that removes the bound on the lock wait of a
// step. The runner then sends lock_timeout = 0, as lockTimeoutMs: 0 of the TypeScript SDK and
// lock_timeout_ms=0 of the Python SDK do. The value is negative because the zero value of
// LockTimeout gives the default of the schema plan.
const NoLockTimeout time.Duration = -1

// maxLockTimeout is the largest lock_timeout of PostgreSQL, 2147483647 milliseconds.
const maxLockTimeout = 2147483647 * time.Millisecond

// Result reports a migration.
type Result struct {
	// StartVersion is the schema version that the run read before its first step.
	StartVersion int
	// FinishedVersion is the schema version after the last step of the run.
	FinishedVersion int
	// ContractStop is the contract step that the run stopped before, or nil. Migrate never applies
	// a contract step.
	ContractStop *ContractStop
	// Report is the sentence that workhorse schema migrate writes, for example
	// "Migrated Workhorse schema v106 to v109.".
	Report string
}

// ContractStop is a contract step that a migration stopped before.
type ContractStop struct {
	// File is the migration file of the step.
	File string
	// FromVersion and ToVersion are the schema versions before and after the step.
	FromVersion int
	ToVersion   int
	// RetiresProtocolVersions lists the SQL protocol versions that the step retires.
	RetiresProtocolVersions []int
	// Message is the stop sentence of the schema plan.
	Message string
}

// CurrentVersion returns the schema version that [Install] gives and that [Migrate] migrates to.
// It returns 0 only if the embedded plan cannot be read or is in another format, and then Install
// and Migrate return the reason.
func CurrentVersion() int {
	p, err := embeddedPlan()
	if err != nil || checkFormat(p) != nil {
		return 0
	}
	return p.CurrentVersion
}

// Install installs the current schema into a clean database. It opens one connection to
// databaseURL for the run, and closes it at the end. If it cannot open the connection, it returns
// a *[ConnectionError], whose text never holds the URL or its password.
//
// Install refuses a server below the PostgreSQL floor and a workhorse schema that is not a clean
// copy of the current version. If the schema is already current, Install sends the installation
// script again, and the script changes nothing.
func Install(ctx context.Context, databaseURL string) error {
	return installWith(ctx, embeddedPlan, func(work func(session) error) error {
		return onURL(ctx, databaseURL, work)
	})
}

// InstallConn installs the current schema on a connection of the caller. The connection must be
// outside a transaction. InstallConn does not close it. If the installation script fails, the
// runner sends the abort query of the plan and returns the error of pgx unchanged. Thus the
// connection comes back outside a transaction, as it does after a failed step of [MigrateConn].
func InstallConn(ctx context.Context, conn *pgx.Conn) error {
	return installWith(ctx, embeddedPlan, func(work func(session) error) error {
		return onConnection(ctx, conn, work)
	})
}

// Migrate applies the pending additive steps to an installed schema. It opens one connection to
// databaseURL for the run, and closes it at the end. If it cannot open the connection, it returns
// a *[ConnectionError], whose text never holds the URL or its password.
//
// Each step commits one version step in its own transaction behind the workhorse:schema-migration
// advisory lock, so two concurrent runs apply each step one time. A run that loses the race to a
// peer reads the version again and continues. Migrate stops before a contract step and reports it
// in the result. It is not an error.
func Migrate(ctx context.Context, databaseURL string, options MigrateOptions) (Result, error) {
	return migrateWith(ctx, embeddedPlan, options, func(work func(session) error) error {
		return onURL(ctx, databaseURL, work)
	})
}

// MigrateConn migrates the schema on a connection of the caller. The connection must be outside a
// transaction. MigrateConn does not close it.
//
// If a step fails, also because ctx is cancelled, MigrateConn ends the transaction of the step
// before it returns. Those cleanup queries do not stop at the cancellation of ctx, and each one has
// a bound of 5 seconds. The default context handler of pgx closes a connection when the context of
// a query is cancelled. To keep the connection open, use pgconn.CancelRequestContextWatcherHandler.
func MigrateConn(ctx context.Context, conn *pgx.Conn, options MigrateOptions) (Result, error) {
	return migrateWith(ctx, embeddedPlan, options, func(work func(session) error) error {
		return onConnection(ctx, conn, work)
	})
}

// installWith reads the plan and checks its format, then gets a session and installs. A plan in
// another format thus stops the run before it opens a connection or sends a query.
func installWith(ctx context.Context, load func() (*plan, error), open func(func(session) error) error) error {
	p, err := load()
	if err != nil {
		return err
	}
	if err := checkFormat(p); err != nil {
		return err
	}
	return open(func(db session) error {
		return runner{plan: p, db: db}.install(ctx)
	})
}

// migrateWith reads the plan and checks its format, then checks the lock timeout. Then it gets a
// session and migrates. A plan in another format thus stops the run before it opens a connection
// or sends a query.
func migrateWith(ctx context.Context, load func() (*plan, error), options MigrateOptions, open func(func(session) error) error) (Result, error) {
	p, err := load()
	if err != nil {
		return Result{}, err
	}
	if err := checkFormat(p); err != nil {
		return Result{}, err
	}
	lockTimeoutMs, err := lockTimeoutMilliseconds(options.LockTimeout, p.Migrate.LockTimeout.DefaultMs)
	if err != nil {
		return Result{}, err
	}
	var result Result
	err = open(func(db session) error {
		var err error
		result, err = runner{plan: p, db: db}.migrate(ctx, lockTimeoutMs)
		return err
	})
	if err != nil {
		return Result{}, err
	}
	return result, nil
}

// lockTimeoutMilliseconds gives the lock timeout of a run in milliseconds. 0 means no bound.
func lockTimeoutMilliseconds(timeout time.Duration, defaultMs int) (int, error) {
	switch {
	case timeout == 0:
		return defaultMs, nil
	case timeout == NoLockTimeout:
		return 0, nil
	case timeout < 0 || timeout%time.Millisecond != 0 || timeout > maxLockTimeout:
		return 0, &Error{
			Code: InvalidLockTimeout,
			Message: fmt.Sprintf("The Workhorse schema migration lock timeout must be a positive whole number of milliseconds "+
				"up to %d, or schema.NoLockTimeout for no bound, not %s.", int64(maxLockTimeout/time.Millisecond), timeout),
		}
	}
	return int(timeout / time.Millisecond), nil
}
