package schema

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// session is the connection of one run. A run uses one dedicated connection in autocommit mode,
// from the first read to the report.
type session interface {
	// exec sends sql as one simple query. The text can hold more than one statement.
	exec(ctx context.Context, sql string) error
	// query sends sql as one simple query, and gives the rows of its last result.
	query(ctx context.Context, sql string) ([]row, error)
}

// row maps each column name to its value in text format. A null value is nil.
type row map[string][]byte

// pgSession sends each query through the simple query protocol of pgconn, with no parameters.
// A script holds more than one statement, and the extended query protocol cannot send that. pgx
// Conn.Exec with no arguments also uses the simple protocol, but it first looks for a prepared
// statement of the same text. pgconn.PgConn.Exec has no such path.
type pgSession struct {
	connection *pgconn.PgConn
}

func (s pgSession) exec(ctx context.Context, sql string) error {
	_, err := s.connection.Exec(ctx, sql).ReadAll()
	return err
}

func (s pgSession) query(ctx context.Context, sql string) ([]row, error) {
	results, err := s.connection.Exec(ctx, sql).ReadAll()
	if err != nil {
		return nil, err
	}
	if len(results) == 0 {
		return nil, nil
	}
	last := results[len(results)-1]
	rows := make([]row, 0, len(last.Rows))
	for _, values := range last.Rows {
		current := make(row, len(last.FieldDescriptions))
		for index, field := range last.FieldDescriptions {
			current[field.Name] = values[index]
		}
		rows = append(rows, current)
	}
	return rows, nil
}

// runner runs one plan on one session.
type runner struct {
	plan *plan
	db   session
}

func sqlstate(err error) string {
	var driverError *pgconn.PgError
	if errors.As(err, &driverError) {
		return driverError.Code
	}
	return ""
}

func integerColumn(current row, column string) (int, error) {
	value, ok := current[column]
	if !ok || value == nil {
		return 0, fmt.Errorf("the Workhorse schema runner read no %s value", column)
	}
	number, err := strconv.Atoi(string(value))
	if err != nil {
		return 0, fmt.Errorf("the Workhorse schema runner read %s %q, which is not an integer", column, value)
	}
	return number, nil
}

func booleanColumn(current row, column string) (bool, error) {
	switch string(current[column]) {
	case "t":
		return true, nil
	case "f":
		return false, nil
	default:
		return false, fmt.Errorf("the Workhorse schema runner read %s %q, which is not a boolean", column, current[column])
	}
}

// readVersions sends reads.schemaVersion, and gives each version that it reads. A failed read
// gives the error of the driver, unchanged.
func (r runner) readVersions(ctx context.Context) ([]int, error) {
	rows, err := r.db.query(ctx, r.plan.Reads.SchemaVersion.SQL)
	if err != nil {
		return nil, err
	}
	versions := make([]int, 0, len(rows))
	for _, current := range rows {
		version, err := integerColumn(current, "version")
		if err != nil {
			return nil, err
		}
		versions = append(versions, version)
	}
	return versions, nil
}

// floorDivide divides and rounds down, also for a negative dividend.
func floorDivide(dividend, divisor int) int {
	quotient := dividend / divisor
	if dividend%divisor != 0 && (dividend < 0) != (divisor < 0) {
		quotient--
	}
	return quotient
}

func (r runner) refuse(code ErrorCode, template string, named values) error {
	message, err := fill(template, named)
	if err != nil {
		return err
	}
	return &Error{Code: code, Message: message}
}

// checkPostgres sends postgres.supportQuery, and refuses a server below the PostgreSQL floor.
func (r runner) checkPostgres(ctx context.Context) error {
	rows, err := r.db.query(ctx, r.plan.Postgres.SupportQuery.SQL)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return errors.New("the PostgreSQL support query of the Workhorse schema plan gave no row")
	}
	number, err := integerColumn(rows[0], "number")
	if err != nil {
		return err
	}
	if floorDivide(number, 10_000) < r.plan.Postgres.MinimumMajor {
		return r.refuse(UnsupportedPostgres, r.plan.Messages.UnsupportedPostgres, values{
			"minimumPostgresMajor": r.plan.Postgres.MinimumMajor,
			"serverVersion":        string(rows[0]["version"]),
		})
	}
	return nil
}

// install installs the current schema into a clean database.
func (r runner) install(ctx context.Context) error {
	if err := r.checkPostgres(ctx); err != nil {
		return err
	}
	rows, err := r.db.query(ctx, r.plan.Reads.InstallationProbe.SQL)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return errors.New("the installation probe of the Workhorse schema plan gave no row")
	}
	schemaExists, err := booleanColumn(rows[0], "schema_exists")
	if err != nil {
		return err
	}
	if schemaExists {
		versionTableExists, err := booleanColumn(rows[0], "version_table_exists")
		if err != nil {
			return err
		}
		if !versionTableExists {
			return r.refuse(InstallUnversioned, r.plan.Messages.InstallUnversioned, nil)
		}
		legacyRelationExists, err := booleanColumn(rows[0], "legacy_relation_exists")
		if err != nil {
			return err
		}
		versions, err := r.readVersions(ctx)
		if err != nil {
			return err
		}
		if len(versions) != 1 || versions[0] != r.plan.CurrentVersion || legacyRelationExists {
			return r.refuse(InstallNotClean, r.plan.Messages.InstallNotClean, values{
				"currentVersion": r.plan.CurrentVersion,
			})
		}
	}
	err = r.db.exec(ctx, r.plan.Install.Script)
	if err != nil {
		// The script holds its own BEGIN, so a failure can leave its transaction open. Send the
		// abort query with the cleanup context, also when ctx is cancelled. Its result does not
		// change the outcome: the error of the driver goes to the caller unchanged.
		cleanup, cancel := cleanupContext(ctx)
		defer cancel()
		_ = r.db.exec(cleanup, r.plan.Migrate.AbortQuery)
	}
	return err
}

// renderQuery puts the lock timeout in place of the placeholder. The TypeScript reference runner
// replaces the first occurrence, and the plan generator gives each query at most one.
func (r runner) renderQuery(query string, lockTimeoutMs int) string {
	return strings.Replace(query, r.plan.Migrate.LockTimeout.Placeholder, strconv.Itoa(lockTimeoutMs), 1)
}

// cleanupTimeout bounds each query that the runner sends after a failure.
const cleanupTimeout = 5 * time.Second

// cleanupContext gives the context of the queries after a failure. A cancelled run must still end
// the transaction of the failed step, or a caller connection stays in a failed transaction. Thus
// the context keeps the values of ctx but not its cancellation, and it has its own bound.
func cleanupContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
}

// applyStep sends the queries of one step, and gives the version that the database finished at.
func (r runner) applyStep(ctx context.Context, step planStep, lockTimeoutMs int) (int, error) {
	var failed error
	for _, query := range step.Queries {
		if err := r.db.exec(ctx, r.renderQuery(query, lockTimeoutMs)); err != nil {
			failed = err
			break
		}
	}
	if failed != nil {
		// The queries after the failure use the cleanup context, also when ctx is cancelled.
		cleanup, cancel := cleanupContext(ctx)
		defer cancel()
		ctx = cleanup
		// End the transaction of the failed step. The result does not change the outcome.
		_ = r.db.exec(ctx, r.plan.Migrate.AbortQuery)
		concurrent, err := r.readVersions(ctx)
		// A peer migrator applied this step: the outcome is the same as our own success.
		if err != nil || len(concurrent) != 1 || concurrent[0] < step.ToVersion {
			template := r.plan.Messages.StepRolledBack
			code := StepRolledBack
			if step.Execution == "nontransactional" {
				template = r.plan.Messages.StepFailedPartWay
				code = StepFailedPartWay
			}
			message, err := fill(template, values{"file": step.File})
			if err != nil {
				return 0, err
			}
			if sqlstate(failed) == r.plan.Migrate.LockNotAvailableSqlstate {
				reason, err := fill(r.plan.Messages.StepLockTimeout, values{"lockTimeoutMs": lockTimeoutMs})
				if err != nil {
					return 0, err
				}
				message += reason
			}
			return 0, &Error{Code: code, Message: message, Step: step.File, Err: failed}
		}
	}
	// A failed read gives the error of the driver, unchanged.
	finished, err := r.readVersions(ctx)
	if err != nil {
		return 0, err
	}
	if len(finished) != 1 || finished[0] < step.ToVersion {
		var finishedVersion any
		if len(finished) == 1 {
			finishedVersion = finished[0]
		}
		message, err := fill(r.plan.Messages.StepFinishedShort, values{
			"file":            step.File,
			"finishedVersion": finishedVersion,
			"toVersion":       step.ToVersion,
		})
		if err != nil {
			return 0, err
		}
		return 0, &Error{Code: StepFinishedShort, Message: message, Step: step.File}
	}
	return finished[0], nil
}

// migrate migrates along the plan, and stops before a contract step.
func (r runner) migrate(ctx context.Context, lockTimeoutMs int) (Result, error) {
	if err := r.checkPostgres(ctx); err != nil {
		return Result{}, err
	}
	versions, err := r.readVersions(ctx)
	if err != nil {
		template, code := r.plan.Messages.MigrateVersionUnreadable, VersionUnreadable
		if state := sqlstate(err); state != "" && slices.Contains(r.plan.Migrate.MissingSchemaSqlstates, state) {
			template, code = r.plan.Messages.MigrateNotInstalled, NotInstalled
		}
		return Result{}, &Error{Code: code, Message: template, Err: err}
	}
	if len(versions) != 1 {
		return Result{}, r.refuse(VersionAmbiguous, r.plan.Messages.MigrateVersionAmbiguous, nil)
	}
	version := versions[0]
	installed := values{
		"installedVersion":         version,
		"baselineVersion":          r.plan.BaselineVersion,
		"currentVersion":           r.plan.CurrentVersion,
		"lastReleaseBelowBaseline": r.plan.LastReleaseBelowBaseline,
	}
	if version < r.plan.BaselineVersion {
		message, err := fill(r.plan.Messages.BelowBaseline, installed)
		if err != nil {
			return Result{}, err
		}
		if r.plan.LastReleaseBelowBaseline != nil {
			route, err := fill(r.plan.Messages.BelowBaselineRoute, installed)
			if err != nil {
				return Result{}, err
			}
			message += route
		}
		return Result{}, &Error{Code: BelowBaseline, Message: message}
	}
	if version > r.plan.CurrentVersion {
		return Result{}, r.refuse(NewerThanRuntime, r.plan.Messages.NewerThanRuntime, installed)
	}

	before := version
	var stop *planStep
	for version < r.plan.CurrentVersion {
		index := slices.IndexFunc(r.plan.Steps, func(step planStep) bool { return step.FromVersion == version })
		if index < 0 {
			return Result{}, r.refuse(NoStepStarts, r.plan.Messages.NoStepStarts, values{"version": version})
		}
		step := r.plan.Steps[index]
		if step.Kind == "contract" {
			stop = &step
			break
		}
		version, err = r.applyStep(ctx, step, lockTimeoutMs)
		if err != nil {
			return Result{}, err
		}
	}

	result := Result{StartVersion: before, FinishedVersion: version}
	report := values{
		"beforeVersion":   before,
		"finishedVersion": version,
		"currentVersion":  r.plan.CurrentVersion,
	}
	template := r.plan.Messages.Migrated
	switch {
	case stop != nil:
		result.ContractStop = &ContractStop{
			File:                    stop.File,
			FromVersion:             stop.FromVersion,
			ToVersion:               stop.ToVersion,
			RetiresProtocolVersions: slices.Clone(stop.RetiresProtocolVersions),
			Message:                 stop.ContractStop,
		}
		report["contractStop"] = stop.ContractStop
		template = r.plan.Messages.MigratedThenStopped
		if before == version {
			template = r.plan.Messages.StoppedWithoutStep
		}
	case before == r.plan.CurrentVersion:
		template = r.plan.Messages.AlreadyCurrent
	}
	result.Report, err = fill(template, report)
	if err != nil {
		return Result{}, err
	}
	return result, nil
}

// closeTimeout bounds the close of a connection that the runner opened.
const closeTimeout = 5 * time.Second

// onConnection runs work on a caller connection after it checks that the connection is outside a
// transaction. pgx has no autocommit setting: a connection outside a transaction block commits each
// statement.
//
// A failed installation script or a cancelled step can leave the connection inside a failed
// transaction. Then onConnection sends ROLLBACK with the cleanup context before it returns the
// error, so the caller gets the connection back outside a transaction.
func onConnection(ctx context.Context, conn *pgx.Conn, work func(session) error) error {
	if conn == nil {
		return errors.New("the Workhorse schema runner needs a connection, and the connection is nil")
	}
	if status := conn.PgConn().TxStatus(); status != 'I' {
		return &Error{
			Code:    ConnectionInTransaction,
			Message: "The Workhorse schema runner needs a connection outside a transaction. The connection is inside a transaction.",
		}
	}
	db := pgSession{connection: conn.PgConn()}
	err := work(db)
	if err != nil && !conn.IsClosed() && conn.PgConn().TxStatus() != 'I' {
		cleanup, cancel := cleanupContext(ctx)
		defer cancel()
		// The error of the run is the outcome. A failed ROLLBACK does not replace it.
		_ = db.exec(cleanup, "ROLLBACK")
	}
	return err
}

// onURL opens one dedicated connection for work, and closes it after. A failure to open it is a
// *ConnectionError.
func onURL(ctx context.Context, databaseURL string, work func(session) error) error {
	conn, err := connect(ctx, databaseURL)
	if err != nil {
		return err
	}
	defer func() {
		// The outcome of the run does not depend on the close, so its error is not reported.
		closing, cancel := context.WithTimeout(context.WithoutCancel(ctx), closeTimeout)
		defer cancel()
		_ = conn.Close(closing)
	}()
	return work(pgSession{connection: conn.PgConn()})
}
