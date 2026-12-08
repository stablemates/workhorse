package schema

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestFillWritesIntegersStringsAndNull(t *testing.T) {
	release := "0.2.1"
	var absent *string
	text, err := fill("{a}|{b}|{c}|{d}|{e}|{f}|{a}|{g}", values{
		"a": 109, "b": -1, "c": "quoted \"text\"", "d": nil, "e": absent, "f": &release, "g": 0,
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := `109|-1|quoted "text"|null|null|0.2.1|109|0`; text != want {
		t.Fatalf("fill = %q, want %q", text, want)
	}
	if _, err := fill("Workhorse {missing}", values{}); err == nil || !strings.Contains(err.Error(), "{missing}") {
		t.Fatalf("fill with no value = %v, want an error that names {missing}", err)
	}
	// Text that is not a placeholder stays as it is.
	if text, err := fill("{ a } {} {a-b}", values{}); err != nil || text != "{ a } {} {a-b}" {
		t.Fatalf("fill = %q, %v", text, err)
	}
}

func TestEmbeddedPlanParses(t *testing.T) {
	p := loadedPlan(t)
	if p.CurrentVersion != CurrentVersion() || p.CurrentVersion < p.BaselineVersion || len(p.Steps) == 0 {
		t.Fatalf("embedded plan: current %d, baseline %d, %d steps", p.CurrentVersion, p.BaselineVersion, len(p.Steps))
	}
	// Each template of the plan has a field here, and each field has a template.
	var raw struct {
		Messages map[string]string `json:"messages"`
	}
	if err := json.Unmarshal(embeddedPlanJSON, &raw); err != nil {
		t.Fatal(err)
	}
	read := reflect.ValueOf(p.Messages)
	fields := map[string]bool{}
	for index := range read.NumField() {
		name := strings.Split(read.Type().Field(index).Tag.Get("json"), ",")[0]
		fields[name] = true
		if read.Field(index).String() == "" {
			t.Errorf("message %s is empty", name)
		}
	}
	for name := range raw.Messages {
		// contractStop is the template from which the plan renders each stop sentence.
		if !fields[name] && name != "contractStop" {
			t.Errorf("the runner does not read message %s", name)
		}
	}
}

func TestRunnerHoldsTheFormatRefusalOfThePlan(t *testing.T) {
	if planFormatUnsupported != loadedPlan(t).Messages.PlanFormatUnsupported {
		t.Fatalf("planFormatUnsupported = %q, want the template of the embedded plan", planFormatUnsupported)
	}
}

// planWithFormat gives the embedded plan with another formatVersion field, or without it.
func planWithFormat(t *testing.T, format json.RawMessage) []byte {
	t.Helper()
	var document map[string]json.RawMessage
	if err := json.Unmarshal(embeddedPlanJSON, &document); err != nil {
		t.Fatal(err)
	}
	if format == nil {
		delete(document, "formatVersion")
	} else {
		document["formatVersion"] = format
	}
	data, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestUnknownPlanFormatIsRefusedBeforeAnyQuery(t *testing.T) {
	for _, testCase := range []struct {
		format json.RawMessage
		text   string
	}{
		{json.RawMessage(`2`), "2"},
		{json.RawMessage(`"1"`), `"1"`},
		{json.RawMessage(`null`), "null"},
		{nil, "null"},
	} {
		data := planWithFormat(t, testCase.format)
		load := func() (*plan, error) { return parsePlan(data) }
		opened := 0
		open := func(work func(session) error) error {
			opened++
			return work(&fakeSession{})
		}
		want := "Workhorse schema plan format " + testCase.text + " is not supported. This runner reads format 1."
		refusal := &Error{Code: PlanFormatUnsupported}
		installErr := installWith(context.Background(), load, open)
		_, migrateErr := migrateWith(context.Background(), load, MigrateOptions{}, open)
		for _, err := range []error{installErr, migrateErr} {
			if !errors.Is(err, refusal) || err.Error() != want {
				t.Errorf("format %s: %v, want %q", testCase.text, err, want)
			}
		}
		if opened != 0 {
			t.Errorf("format %s: the runner opened %d connections before the refusal", testCase.text, opened)
		}
	}
	// A plan in the format that the runner reads parses.
	if _, err := parsePlan(planWithFormat(t, json.RawMessage(`1`))); err != nil {
		t.Fatal(err)
	}
}

// fakeSession answers the reads of a migration from a script, and records each query.
type fakeSession struct {
	sent     []string
	versions [][]int
	failStep error
	// cancelled records, for each query, whether its context was done when the runner sent it.
	cancelled []bool
}

func (s *fakeSession) exec(ctx context.Context, sql string) error {
	s.sent = append(s.sent, sql)
	s.cancelled = append(s.cancelled, ctx.Err() != nil)
	if s.failStep != nil && strings.HasPrefix(sql, "BEGIN") {
		return s.failStep
	}
	return nil
}

func (s *fakeSession) query(ctx context.Context, sql string) ([]row, error) {
	s.sent = append(s.sent, sql)
	s.cancelled = append(s.cancelled, ctx.Err() != nil)
	if strings.Contains(sql, "server_version_num") {
		return []row{{"number": []byte("170004"), "version": []byte("17.4")}}, nil
	}
	if len(s.versions) == 0 {
		return nil, errors.New("the fake session has no more versions")
	}
	versions := s.versions[0]
	s.versions = s.versions[1:]
	rows := make([]row, 0, len(versions))
	for _, version := range versions {
		rows = append(rows, row{"version": []byte(strconv.Itoa(version))})
	}
	return rows, nil
}

// lockProbePlan gives the embedded plan with one transactional step from 109 to 110.
func lockProbePlan(t *testing.T) *plan {
	t.Helper()
	p := *loadedPlan(t)
	p.CurrentVersion = 110
	p.Steps = []planStep{{
		FromVersion: 109,
		ToVersion:   110,
		File:        "probe.sql",
		Kind:        "additive",
		Execution:   "transactional",
		Queries:     []string{"BEGIN;\nSET LOCAL lock_timeout = __WORKHORSE_LOCK_TIMEOUT_MS__;\nCOMMIT;"},
	}}
	return &p
}

func TestLockTimeoutReplacesThePlaceholder(t *testing.T) {
	p := lockProbePlan(t)
	for _, testCase := range []struct {
		timeout time.Duration
		want    string
	}{
		{0, "SET LOCAL lock_timeout = 5000;"},
		{NoLockTimeout, "SET LOCAL lock_timeout = 0;"},
		{time.Millisecond, "SET LOCAL lock_timeout = 1;"},
		{250 * time.Millisecond, "SET LOCAL lock_timeout = 250;"},
		{2 * time.Minute, "SET LOCAL lock_timeout = 120000;"},
		{maxLockTimeout, "SET LOCAL lock_timeout = 2147483647;"},
	} {
		db := &fakeSession{versions: [][]int{{109}, {110}}}
		result, err := migrateWith(context.Background(), func() (*plan, error) { return p, nil }, MigrateOptions{LockTimeout: testCase.timeout},
			func(work func(session) error) error { return work(db) })
		if err != nil {
			t.Fatal(err)
		}
		if result.Report != "Migrated Workhorse schema v109 to v110." || result.StartVersion != 109 || result.FinishedVersion != 110 {
			t.Fatalf("result = %+v", result)
		}
		step := db.sent[2]
		if !strings.Contains(step, testCase.want) || strings.Contains(step, p.Migrate.LockTimeout.Placeholder) {
			t.Errorf("lock timeout %s: the runner sent %q, want %q", testCase.timeout, step, testCase.want)
		}
	}
}

func TestInvalidLockTimeoutIsRefusedBeforeAnyQuery(t *testing.T) {
	p := lockProbePlan(t)
	invalid := []time.Duration{
		-time.Millisecond, NoLockTimeout - 1, math.MinInt64, 1500 * time.Microsecond, time.Nanosecond,
		maxLockTimeout + time.Millisecond, math.MaxInt64,
	}
	for _, timeout := range invalid {
		opened := 0
		_, err := migrateWith(context.Background(), func() (*plan, error) { return p, nil }, MigrateOptions{LockTimeout: timeout},
			func(func(session) error) error {
				opened++
				return nil
			})
		if !errors.Is(err, &Error{Code: InvalidLockTimeout}) || opened != 0 {
			t.Errorf("lock timeout %s: %v after %d connections, want a refusal before any connection", timeout, err, opened)
		}
	}
}

func TestFailedStepKeepsTheDriverErrorAsItsCause(t *testing.T) {
	p := lockProbePlan(t)
	lockTimeout := &pgconn.PgError{Code: "55P03", Message: "canceling statement due to lock timeout"}
	db := &fakeSession{versions: [][]int{{109}, {109}}, failStep: lockTimeout}
	_, err := migrateWith(context.Background(), func() (*plan, error) { return p, nil }, MigrateOptions{LockTimeout: 250 * time.Millisecond},
		func(work func(session) error) error { return work(db) })

	want := "Workhorse migration probe.sql failed and was rolled back because it waited longer than 250ms for a lock. Another transaction holds the table; end it and rerun the migration"
	if err == nil || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
	if !errors.Is(err, &Error{Code: StepRolledBack}) || errors.Is(err, &Error{Code: StepFailedPartWay}) {
		t.Fatalf("errors.Is does not match the code of %v", err)
	}
	var failure *Error
	if !errors.As(err, &failure) || failure.Step != "probe.sql" || failure.Err != lockTimeout {
		t.Fatalf("errors.As = %+v", failure)
	}
	var driverError *pgconn.PgError
	if !errors.As(err, &driverError) || driverError != lockTimeout || errors.Unwrap(err) != lockTimeout {
		t.Fatal("the error does not unwrap to the driver error")
	}
	// After the failed query, the runner ends the transaction and reads the version again.
	if got := db.sent[len(db.sent)-2:]; got[0] != "ROLLBACK" || got[1] != p.Reads.SchemaVersion.SQL {
		t.Fatalf("the runner sent %q after the failure", got)
	}
}

// A run whose context is cancelled during a step still ends the transaction of the step and reads
// the version, because those queries use the cleanup context.
func TestFailedStepCleansUpWithACancelledContext(t *testing.T) {
	p := lockProbePlan(t)
	ctx, cancel := context.WithCancel(context.Background())
	db := &fakeSession{versions: [][]int{{109}, {109}}, failStep: context.Canceled}
	_, err := migrateWith(ctx, func() (*plan, error) { return p, nil }, MigrateOptions{},
		func(work func(session) error) error {
			cancel()
			return work(db)
		})
	if !errors.Is(err, &Error{Code: StepRolledBack}) || !errors.Is(err, context.Canceled) {
		t.Fatalf("error = %v, want %s with the cancellation as its cause", err, StepRolledBack)
	}
	last := len(db.sent) - 2
	if db.sent[last] != "ROLLBACK" || db.sent[last+1] != p.Reads.SchemaVersion.SQL {
		t.Fatalf("the runner sent %q after the failure", db.sent[last:])
	}
	if db.cancelled[last] || db.cancelled[last+1] {
		t.Fatalf("the runner sent the cleanup with a cancelled context: %v", db.cancelled)
	}
}

func TestFloorDivideRoundsDown(t *testing.T) {
	for _, testCase := range [][3]int{{150000, 10000, 15}, {149999, 10000, 14}, {-1, 10000, -1}, {0, 10000, 0}, {-10000, 10000, -1}} {
		if got := floorDivide(testCase[0], testCase[1]); got != testCase[2] {
			t.Errorf("floorDivide(%d, %d) = %d, want %d", testCase[0], testCase[1], got, testCase[2])
		}
	}
}

// recordingSession records each query that the runner sends, and fails the test on a query.
type recordingSession struct {
	t    *testing.T
	sent []string
}

func (s *recordingSession) exec(_ context.Context, sql string) error {
	s.sent = append(s.sent, sql)
	s.t.Errorf("the runner sent %q", sql)
	return errors.New("the recording session refuses each query")
}

func (s *recordingSession) query(_ context.Context, sql string) ([]row, error) {
	s.sent = append(s.sent, sql)
	s.t.Errorf("the runner sent %q", sql)
	return nil, errors.New("the recording session refuses each query")
}

// The scenarios of the conformance fixture detect only the support query before the format check.
// This test gives the runner a plan of the run in format 2, with every other field of the embedded
// plan, on a connection that records each query. Install and migrate refuse it and send no query.
func TestAPlanInAnotherFormatIsRefusedBeforeAnyQuery(t *testing.T) {
	p := *loadedPlan(t)
	p.FormatVersion = float64(2)
	load := func() (*plan, error) { return &p, nil }
	db := &recordingSession{t: t}
	open := func(work func(session) error) error { return work(db) }
	want := "Workhorse schema plan format 2 is not supported. This runner reads format 1."

	installErr := installWith(context.Background(), load, open)
	_, migrateErr := migrateWith(context.Background(), load, MigrateOptions{}, open)
	for name, err := range map[string]error{"install": installErr, "migrate": migrateErr} {
		if !errors.Is(err, &Error{Code: PlanFormatUnsupported}) || err.Error() != want {
			t.Errorf("%s: %v, want %q", name, err, want)
		}
	}
	if len(db.sent) != 0 {
		t.Fatalf("the runner sent %d queries before the format check", len(db.sent))
	}
}

// installSession answers the reads of an installation into a blank database, and fails the
// installation script.
type installSession struct {
	plan          *plan
	scriptFailure error
	// onScript runs when the runner sends the script, before the failure.
	onScript  func()
	sent      []string
	cancelled []bool
}

func (s *installSession) exec(ctx context.Context, sql string) error {
	s.sent = append(s.sent, sql)
	s.cancelled = append(s.cancelled, ctx.Err() != nil)
	if sql == s.plan.Install.Script {
		s.onScript()
		return s.scriptFailure
	}
	return nil
}

func (s *installSession) query(ctx context.Context, sql string) ([]row, error) {
	s.sent = append(s.sent, sql)
	s.cancelled = append(s.cancelled, ctx.Err() != nil)
	switch sql {
	case s.plan.Postgres.SupportQuery.SQL:
		return []row{{"number": []byte("170004"), "version": []byte("17.4")}}, nil
	case s.plan.Reads.InstallationProbe.SQL:
		return []row{{"schema_exists": []byte("f"), "version_table_exists": []byte("f"), "legacy_relation_exists": []byte("f")}}, nil
	}
	return nil, fmt.Errorf("the install session does not answer %q", sql)
}

// After a failed installation script, the runner sends the abort query and returns the error of the
// driver unchanged. The abort query does not stop at the cancellation of the run.
func TestFailedInstallScriptSendsTheAbortQuery(t *testing.T) {
	p := loadedPlan(t)
	for _, testCase := range []struct {
		name    string
		failure error
		cancel  bool
	}{
		{"failed statement", &pgconn.PgError{Code: "25006", Message: "cannot execute CREATE SCHEMA in a read-only transaction"}, false},
		{"cancelled run", context.Canceled, true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			db := &installSession{plan: p, scriptFailure: testCase.failure, onScript: func() {
				if testCase.cancel {
					cancel()
				}
			}}
			err := installWith(ctx, func() (*plan, error) { return p, nil }, func(work func(session) error) error { return work(db) })
			if err != testCase.failure {
				t.Fatalf("installWith = %v, want the driver error unchanged", err)
			}
			want := []string{p.Postgres.SupportQuery.SQL, p.Reads.InstallationProbe.SQL, p.Install.Script, p.Migrate.AbortQuery}
			if !reflect.DeepEqual(db.sent, want) {
				t.Fatalf("the runner sent %q, want %q", db.sent, want)
			}
			if db.cancelled[len(db.cancelled)-1] {
				t.Fatal("the runner sent the abort query with a cancelled context")
			}
		})
	}
}
