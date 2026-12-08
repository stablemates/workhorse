package schema

// Runs each scenario of protocol/v1/schema-runner.json through the Go runner (ADR 0128).
//
// Before each scenario, the harness sends the statements of scenarioReset. A run with no fixture
// plan calls Install or Migrate, the exported functions. A run that names a fixture plan calls the
// same runner with the embedded plan, with each field of the fixture plan in its place.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgconn/ctxwatch"

	"github.com/stablemates/workhorse/go/internal/testdatabase"
)

const repositoryRoot = "../.."

type runnerFixture struct {
	FormatVersion        int                                   `json:"formatVersion"`
	GeneratedBy          string                                `json:"generatedBy"`
	Plan                 string                                `json:"plan"`
	ScenarioReset        []string                              `json:"scenarioReset"`
	AdvisoryWaitersQuery string                                `json:"advisoryWaitersQuery"`
	Plans                map[string]map[string]json.RawMessage `json:"plans"`
	Scenarios            []struct {
		ID          string          `json:"id"`
		Description string          `json:"description"`
		Actions     []fixtureAction `json:"actions"`
	} `json:"scenarios"`
}

// fixtureAction holds the fields of each action of the fixture. One key names the action.
type fixtureAction struct {
	Run           *string         `json:"run"`
	Plan          string          `json:"plan"`
	LockTimeoutMs *int            `json:"lockTimeoutMs"`
	Report        *string         `json:"report"`
	Error         *string         `json:"error"`
	CauseContains *string         `json:"causeContains"`
	DriverError   *driverFailure  `json:"driverError"`
	SQL           *string         `json:"sql"`
	Rows          json.RawMessage `json:"rows"`
	ErrorContains *string         `json:"errorContains"`

	InstallRelease *string         `json:"installRelease"`
	ApplyStep      *int            `json:"applyStep"`
	Hold           *string         `json:"hold"`
	Statements     []string        `json:"statements"`
	Release        *string         `json:"release"`
	Concurrently   []fixtureAction `json:"concurrently"`
	ReleaseWhen    *struct {
		Session string `json:"session"`
		Waiters int    `json:"waiters"`
	} `json:"releaseWhenWaiting"`
	ExpectVersion *int `json:"expectVersion"`
}

type driverFailure struct {
	SQLState string `json:"sqlstate"`
	Message  string `json:"message"`
}

func readRepositoryFile(t testing.TB, relative string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(repositoryRoot, filepath.FromSlash(relative)))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func loadRunnerFixture(t testing.TB) runnerFixture {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(readRepositoryFile(t, "protocol/v1/schema-runner.json")))
	// A new field of the fixture fails here, so the harness cannot ignore it.
	decoder.DisallowUnknownFields()
	var fixture runnerFixture
	if err := decoder.Decode(&fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.FormatVersion != 1 || len(fixture.Scenarios) == 0 {
		t.Fatalf("unexpected schema runner fixture: format %d, %d scenarios", fixture.FormatVersion, len(fixture.Scenarios))
	}
	return fixture
}

func loadedPlan(t testing.TB) *plan {
	t.Helper()
	p, err := embeddedPlan()
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// withFixturePlan gives the plan of one run: the embedded plan, with each field that the fixture
// plan holds in its place. A fixture plan can hold only the fields that protocol/README.md names:
// formatVersion, the chain, and postgres. The run checks the format of the plan that this gives.
func withFixturePlan(base *plan, fields map[string]json.RawMessage) (*plan, error) {
	merged := *base
	for name, value := range fields {
		var err error
		switch name {
		case "formatVersion":
			var formatVersion any
			err = json.Unmarshal(value, &formatVersion)
			merged.FormatVersion = formatVersion
		case "baselineVersion":
			err = json.Unmarshal(value, &merged.BaselineVersion)
		case "currentVersion":
			err = json.Unmarshal(value, &merged.CurrentVersion)
		case "lastReleaseBelowBaseline":
			var release *string
			err = json.Unmarshal(value, &release)
			merged.LastReleaseBelowBaseline = release
		case "steps":
			var steps []planStep
			err = json.Unmarshal(value, &steps)
			merged.Steps = steps
		case "postgres":
			var postgres struct {
				MinimumMajor int `json:"minimumMajor"`
				SupportQuery struct {
					SQL string `json:"sql"`
				} `json:"supportQuery"`
			}
			decoder := json.NewDecoder(bytes.NewReader(value))
			decoder.DisallowUnknownFields()
			err = decoder.Decode(&postgres)
			merged.Postgres.MinimumMajor = postgres.MinimumMajor
			merged.Postgres.SupportQuery.SQL = postgres.SupportQuery.SQL
		default:
			err = fmt.Errorf("a fixture plan cannot hold %s", name)
		}
		if err != nil {
			return nil, fmt.Errorf("fixture plan field %s: %w", name, err)
		}
	}
	return &merged, nil
}

// observation is what one action observed, and what the fixture expects of it.
type observation struct {
	Action   string
	Actual   any
	Expected any
}

func (o observation) matches() bool {
	return reflect.DeepEqual(normalized(o.Actual), normalized(o.Expected))
}

// normalized gives a value as JSON decodes it, so that int32 and float64 compare equal.
func normalized(value any) any {
	data, err := json.Marshal(value)
	if err != nil {
		return fmt.Sprintf("unencodable %T: %v", value, err)
	}
	var result any
	if err := json.Unmarshal(data, &result); err != nil {
		return fmt.Sprintf("undecodable %s: %v", data, err)
	}
	return result
}

type conformanceHarness struct {
	t           *testing.T
	fixture     runnerFixture
	plan        *plan
	databaseURL string
	connection  *pgx.Conn
	sessions    map[string]*pgx.Conn
}

// runOnce is one call of the runner under test, on its own connection, as one CLI process makes it.
func (h *conformanceHarness) runOnce(ctx context.Context, run fixtureAction) (string, error) {
	options := MigrateOptions{}
	if run.LockTimeoutMs != nil {
		options.LockTimeout = time.Duration(*run.LockTimeoutMs) * time.Millisecond
	}
	if run.Plan == "" {
		if *run.Run == "install" {
			if err := Install(ctx, h.databaseURL); err != nil {
				return "", err
			}
			// The line that workhorse schema install writes.
			return fill(h.plan.Messages.Installed, values{"currentVersion": CurrentVersion()})
		}
		result, err := Migrate(ctx, h.databaseURL, options)
		return result.Report, err
	}
	fields, ok := h.fixture.Plans[run.Plan]
	if !ok {
		return "", fmt.Errorf("the fixture has no plan %s", run.Plan)
	}
	p, err := withFixturePlan(h.plan, fields)
	if err != nil {
		return "", err
	}
	load := func() (*plan, error) { return p, nil }
	open := func(work func(session) error) error { return onURL(ctx, h.databaseURL, work) }
	if *run.Run == "install" {
		if err := installWith(ctx, load, open); err != nil {
			return "", err
		}
		return fill(p.Messages.Installed, values{"currentVersion": p.CurrentVersion})
	}
	result, err := migrateWith(ctx, load, options, open)
	return result.Report, err
}

// observeRun runs once, and observes the report or the error.
func (h *conformanceHarness) observeRun(ctx context.Context, run fixtureAction) observation {
	report, err := h.runOnce(ctx, run)
	var actual map[string]any
	switch {
	case err == nil:
		actual = map[string]any{"report": report}
	case run.DriverError != nil:
		// The error of the driver itself, not wrapped in a sentence of the plan.
		driverError, ok := err.(*pgconn.PgError)
		if ok {
			actual = map[string]any{"driverError": driverFailure{SQLState: driverError.Code, Message: driverError.Message}}
		} else {
			actual = map[string]any{"error": err.Error(), "type": fmt.Sprintf("%T", err)}
		}
	default:
		actual = map[string]any{"error": err.Error()}
		if run.CauseContains != nil {
			cause := fmt.Sprint(errors.Unwrap(err))
			var driverError *pgconn.PgError
			if errors.As(errors.Unwrap(err), &driverError) {
				cause = driverError.Message
			}
			if strings.Contains(cause, *run.CauseContains) {
				cause = *run.CauseContains
			}
			actual["cause"] = cause
		}
	}
	var expected map[string]any
	switch {
	case run.DriverError != nil:
		expected = map[string]any{"driverError": *run.DriverError}
	case run.Error == nil:
		expected = map[string]any{"report": run.Report}
	default:
		expected = map[string]any{"error": *run.Error}
		if run.CauseContains != nil {
			expected["cause"] = *run.CauseContains
		}
	}
	return observation{Action: strings.TrimSpace(*run.Run + " " + run.Plan), Actual: actual, Expected: expected}
}

// query sends sql on the connection of the harness, and gives its rows as JSON values.
func (h *conformanceHarness) query(ctx context.Context, sql string) ([]map[string]any, error) {
	rows, err := h.connection.Query(ctx, sql, pgx.QueryExecModeSimpleProtocol)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []map[string]any{}
	for rows.Next() {
		values, err := rows.Values()
		if err != nil {
			return nil, err
		}
		current := map[string]any{}
		for index, field := range rows.FieldDescriptions() {
			current[field.Name] = values[index]
		}
		result = append(result, current)
	}
	return result, rows.Err()
}

func (h *conformanceHarness) execScript(ctx context.Context, connection *pgx.Conn, sql string) error {
	_, err := connection.PgConn().Exec(ctx, sql).ReadAll()
	return err
}

// waitForAdvisoryWaiters waits until waiters sessions wait for an advisory lock. It stops early
// when a run already ended, because that run cannot wait any more.
func (h *conformanceHarness) waitForAdvisoryWaiters(ctx context.Context, waiters int, ended *atomic.Int32) error {
	deadline := time.Now().Add(30 * time.Second)
	for {
		var count int
		if err := h.connection.QueryRow(ctx, h.fixture.AdvisoryWaitersQuery, pgx.QueryExecModeSimpleProtocol).Scan(&count); err != nil {
			return err
		}
		if count >= waiters || ended.Load() > 0 {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("fewer than %d advisory lock waiters", waiters)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func (h *conformanceHarness) release(name string) error {
	connection, ok := h.sessions[name]
	if !ok {
		return fmt.Errorf("no session %s", name)
	}
	delete(h.sessions, name)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = h.execScript(ctx, connection, "ROLLBACK")
	return connection.Close(ctx)
}

// perform does one action, and gives what it observed.
func (h *conformanceHarness) perform(ctx context.Context, action fixtureAction) ([]observation, error) {
	switch {
	case action.Run != nil:
		return []observation{h.observeRun(ctx, action)}, nil
	case action.SQL != nil:
		rows, err := h.query(ctx, *action.SQL)
		var actual, expected map[string]any
		if action.ErrorContains == nil {
			expected = map[string]any{"rows": action.Rows}
		} else {
			expected = map[string]any{"error": *action.ErrorContains}
		}
		switch {
		case err != nil:
			text := err.Error()
			if action.ErrorContains != nil && strings.Contains(text, *action.ErrorContains) {
				text = *action.ErrorContains
			}
			actual = map[string]any{"error": text}
		case action.Rows == nil:
			actual = map[string]any{"rows": nil}
		default:
			actual = map[string]any{"rows": rows}
		}
		return []observation{{Action: *action.SQL, Actual: actual, Expected: expected}}, nil
	case action.InstallRelease != nil:
		return nil, h.execScript(ctx, h.connection, string(readRepositoryFile(h.t, *action.InstallRelease)))
	case action.ExpectVersion != nil:
		rows, err := h.query(ctx, h.plan.Reads.SchemaVersion.SQL)
		if err != nil {
			return nil, err
		}
		return []observation{{
			Action:   "expectVersion",
			Actual:   rows,
			Expected: []map[string]any{{"version": *action.ExpectVersion}},
		}}, nil
	case action.ApplyStep != nil:
		// The queries of the schema plan step, as workhorse schema contract --yes sends them.
		index := -1
		for candidate, step := range h.plan.Steps {
			if step.FromVersion == *action.ApplyStep {
				index = candidate
			}
		}
		if index < 0 {
			return nil, fmt.Errorf("the plan has no step from version %d", *action.ApplyStep)
		}
		return nil, onURL(ctx, h.databaseURL, func(db session) error {
			_, err := runner{plan: h.plan, db: db}.applyStep(ctx, h.plan.Steps[index], h.plan.Migrate.LockTimeout.DefaultMs)
			return err
		})
	case action.Hold != nil:
		connection, err := pgx.Connect(ctx, h.databaseURL)
		if err != nil {
			return nil, err
		}
		h.sessions[*action.Hold] = connection
		for _, statement := range action.Statements {
			if err := h.execScript(ctx, connection, statement); err != nil {
				return nil, err
			}
		}
		return nil, nil
	case action.Release != nil:
		return nil, h.release(*action.Release)
	case action.Concurrently != nil && action.ReleaseWhen != nil:
		var ended atomic.Int32
		observations := make([]observation, len(action.Concurrently))
		var runs sync.WaitGroup
		for index, run := range action.Concurrently {
			runs.Go(func() {
				defer ended.Add(1)
				observations[index] = h.observeRun(ctx, run)
			})
		}
		// On each path, end the gate and wait for every run, so that no run changes the schema
		// after this scenario ends.
		waitErr := h.waitForAdvisoryWaiters(ctx, action.ReleaseWhen.Waiters, &ended)
		releaseErr := h.release(action.ReleaseWhen.Session)
		runs.Wait()
		return observations, errors.Join(waitErr, releaseErr)
	default:
		return nil, errors.New("the harness does not know this action")
	}
}

func TestSchemaRunnerConformance(t *testing.T) {
	fixture := loadRunnerFixture(t)
	p := loadedPlan(t)
	databaseURL := testdatabase.Scratch(t, "go_schema")
	ctx := context.Background()
	connection, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = connection.Close(context.Background()) })

	for _, scenario := range fixture.Scenarios {
		t.Run(scenario.ID, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			h := &conformanceHarness{
				t:           t,
				fixture:     fixture,
				plan:        p,
				databaseURL: databaseURL,
				connection:  connection,
				sessions:    map[string]*pgx.Conn{},
			}
			defer func() {
				for name := range h.sessions {
					if err := h.release(name); err != nil {
						t.Errorf("release session %s: %v", name, err)
					}
				}
			}()
			for _, statement := range fixture.ScenarioReset {
				if err := h.execScript(ctx, connection, statement); err != nil {
					t.Fatalf("scenarioReset %q: %v", statement, err)
				}
			}
			var observations []observation
			for index, action := range scenario.Actions {
				observed, err := h.perform(ctx, action)
				observations = append(observations, observed...)
				if err != nil {
					t.Fatalf("action %d: %v", index, err)
				}
				// A later action reads the state that an earlier one left, so stop at the first miss.
				missed := false
				for _, current := range observed {
					missed = missed || !current.matches()
				}
				if missed {
					break
				}
			}
			for index, current := range observations {
				if !current.matches() {
					actual, _ := json.Marshal(current.Actual)
					expected, _ := json.Marshal(current.Expected)
					t.Errorf("observation %d (%s):\n  got  %s\n  want %s", index, current.Action, actual, expected)
				}
			}
		})
	}
}

// The runner reads the embedded plan, and that copy equals the plan that the fixture names.
func TestEmbeddedPlanIsTheFixturePlan(t *testing.T) {
	fixture := loadRunnerFixture(t)
	if !bytes.Equal(embeddedPlanJSON, readRepositoryFile(t, fixture.Plan)) {
		t.Fatalf("go/schema/schema-plan.json differs from %s; run pnpm sql-catalogues:generate", fixture.Plan)
	}
}

// Each released clean installation from the baseline has a scenario.
func TestFixtureInstallsEachReleaseFromTheBaseline(t *testing.T) {
	fixture := loadRunnerFixture(t)
	p := loadedPlan(t)
	installed := map[string]bool{}
	for _, scenario := range fixture.Scenarios {
		for _, action := range scenario.Actions {
			if action.InstallRelease != nil {
				installed[*action.InstallRelease] = true
			}
		}
	}
	entries, err := os.ReadDir(filepath.Join(repositoryRoot, "sql", "releases"))
	if err != nil {
		t.Fatal(err)
	}
	released := map[string]bool{}
	for _, entry := range entries {
		name := entry.Name()
		var version int
		if strings.HasSuffix(name, ".sql") && len(name) > 4 {
			if _, err := fmt.Sscanf(name[:4], "%d", &version); err == nil && version >= p.BaselineVersion {
				released["sql/releases/"+name] = true
			}
		}
	}
	if len(released) == 0 || !reflect.DeepEqual(installed, released) {
		t.Fatalf("installed releases %v, want %v", installed, released)
	}
}

// A caller connection inside a transaction is refused, and the same connection outside one runs.
func TestCallerConnection(t *testing.T) {
	databaseURL := testdatabase.Scratch(t, "go_schema_conn")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	connection, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = connection.Close(context.Background()) }()

	if _, err := connection.Exec(ctx, "BEGIN"); err != nil {
		t.Fatal(err)
	}
	refused := &Error{Code: ConnectionInTransaction}
	if err := InstallConn(ctx, connection); !errors.Is(err, refused) {
		t.Fatalf("InstallConn in a transaction: %v, want %s", err, refused.Code)
	}
	if _, err := MigrateConn(ctx, connection, MigrateOptions{}); !errors.Is(err, refused) {
		t.Fatalf("MigrateConn in a transaction: %v, want %s", err, refused.Code)
	}
	if _, err := connection.Exec(ctx, "ROLLBACK"); err != nil {
		t.Fatal(err)
	}

	if err := InstallConn(ctx, connection); err != nil {
		t.Fatal(err)
	}
	result, err := MigrateConn(ctx, connection, MigrateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	want := Result{StartVersion: CurrentVersion(), FinishedVersion: CurrentVersion(), Report: fmt.Sprintf("Workhorse schema v%d is already current.", CurrentVersion())}
	if !reflect.DeepEqual(result, want) {
		t.Fatalf("MigrateConn = %+v, want %+v", result, want)
	}
	if connection.IsClosed() || connection.PgConn().TxStatus() != 'I' {
		t.Fatal("MigrateConn left the caller connection closed or inside a transaction")
	}

	// A migration that stops before the contract step reports it in the result.
	if _, err := connection.Exec(ctx, "DROP SCHEMA workhorse CASCADE"); err != nil {
		t.Fatal(err)
	}
	if _, err := connection.PgConn().Exec(ctx, string(readRepositoryFile(t, "sql/releases/0023.sql"))).ReadAll(); err != nil {
		t.Fatal(err)
	}
	result, err = MigrateConn(ctx, connection, MigrateOptions{LockTimeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if result.StartVersion != 23 || result.FinishedVersion != 24 || result.ContractStop == nil ||
		result.ContractStop.File != "0025-add-a-fast-task-tier.sql" || result.ContractStop.FromVersion != 24 ||
		result.ContractStop.ToVersion != 25 || !reflect.DeepEqual(result.ContractStop.RetiresProtocolVersions, []int{1, 2, 3, 4}) ||
		!strings.HasSuffix(result.Report, " "+result.ContractStop.Message) {
		t.Fatalf("MigrateConn from v23 = %+v, stop %+v", result, result.ContractStop)
	}
}

// assertUsable checks that a caller connection is open, outside a transaction, and runs a query.
func assertUsable(ctx context.Context, t *testing.T, connection *pgx.Conn) {
	t.Helper()
	if connection.IsClosed() {
		t.Fatal("the run closed the caller connection")
	}
	if status := connection.PgConn().TxStatus(); status != 'I' {
		t.Fatalf("the caller connection has transaction status %q, want I", status)
	}
	var one int
	if err := connection.QueryRow(ctx, "SELECT 1").Scan(&one); err != nil || one != 1 {
		t.Fatalf("the caller connection cannot run a query: %v", err)
	}
}

func schemaVersion(ctx context.Context, t *testing.T, connection *pgx.Conn) int {
	t.Helper()
	var version int
	if err := connection.QueryRow(ctx, "SELECT version FROM workhorse.schema_version").Scan(&version); err != nil {
		t.Fatal(err)
	}
	return version
}

// A cancel in the middle of a step leaves the caller connection outside a transaction and usable.
// The step waits for the workhorse:schema-migration advisory lock that another session holds. The
// connection uses the cancel-request handler of pgx, so a cancel stops the query and keeps the
// connection open. The default handler of pgx closes the connection instead.
func TestCancelledMigrationLeavesTheCallerConnectionUsable(t *testing.T) {
	databaseURL := testdatabase.Scratch(t, "go_schema_cancel")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	config, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	config.BuildContextWatcherHandler = func(connection *pgconn.PgConn) ctxwatch.Handler {
		return &pgconn.CancelRequestContextWatcherHandler{Conn: connection, DeadlineDelay: 30 * time.Second}
	}
	connection, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = connection.Close(context.Background()) }()
	holder, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = holder.Close(context.Background()) }()

	if _, err := connection.PgConn().Exec(ctx, string(readRepositoryFile(t, "sql/releases/0023.sql"))).ReadAll(); err != nil {
		t.Fatal(err)
	}
	if _, err := holder.Exec(ctx, "SELECT pg_advisory_lock(hashtext('workhorse:schema-migration'))"); err != nil {
		t.Fatal(err)
	}

	run, stop := context.WithCancel(ctx)
	defer stop()
	type outcome struct {
		result Result
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		result, err := MigrateConn(run, connection, MigrateOptions{LockTimeout: NoLockTimeout})
		done <- outcome{result, err}
	}()
	// Cancel when the step waits for the advisory lock, inside the transaction of the step.
	deadline := time.Now().Add(30 * time.Second)
	for {
		var waiters int
		// Count only the sessions of the scratch database. A test of another package can wait for an
		// advisory lock on another database of the same server.
		if err := holder.QueryRow(ctx, "SELECT count(*)::integer FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())").Scan(&waiters); err != nil {
			t.Fatal(err)
		}
		if waiters > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the step did not wait for the advisory lock")
		}
		time.Sleep(25 * time.Millisecond)
	}
	stop()
	var got outcome
	select {
	case got = <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("MigrateConn did not return after the cancel")
	}
	if !errors.Is(got.err, &Error{Code: StepRolledBack}) {
		t.Fatalf("MigrateConn after a cancel = %+v, %v, want %s", got.result, got.err, StepRolledBack)
	}
	assertUsable(ctx, t, connection)
	if version := schemaVersion(ctx, t, connection); version != 23 {
		t.Fatalf("schema version %d after the cancelled step, want 23", version)
	}

	// The same connection completes the migration when the lock is free.
	if _, err := holder.Exec(ctx, "SELECT pg_advisory_unlock(hashtext('workhorse:schema-migration'))"); err != nil {
		t.Fatal(err)
	}
	result, err := MigrateConn(ctx, connection, MigrateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if result.StartVersion != 23 || result.FinishedVersion != 24 {
		t.Fatalf("MigrateConn after the cancel = %+v", result)
	}
	assertUsable(ctx, t, connection)
}

// A failed installation script leaves the caller connection outside a transaction. The session is
// read-only, so the script fails at its first write, after its BEGIN.
func TestFailedInstallLeavesTheCallerConnectionUsable(t *testing.T) {
	databaseURL := testdatabase.Scratch(t, "go_schema_failed_install")
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	connection, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = connection.Close(context.Background()) }()
	if _, err := connection.Exec(ctx, "SET default_transaction_read_only = on"); err != nil {
		t.Fatal(err)
	}

	err = InstallConn(ctx, connection)
	var driverError *pgconn.PgError
	if !errors.As(err, &driverError) || driverError.Code != "25006" {
		t.Fatalf("InstallConn in a read-only session = %v, want SQLSTATE 25006", err)
	}
	assertUsable(ctx, t, connection)

	if _, err := connection.Exec(ctx, "SET default_transaction_read_only = off"); err != nil {
		t.Fatal(err)
	}
	if err := InstallConn(ctx, connection); err != nil {
		t.Fatal(err)
	}
	if version := schemaVersion(ctx, t, connection); version != CurrentVersion() {
		t.Fatalf("schema version %d, want %d", version, CurrentVersion())
	}
}
