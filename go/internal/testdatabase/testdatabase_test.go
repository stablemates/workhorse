package testdatabase

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const databaseURL = "postgres://workhorse:workhorse@localhost:5432/workhorse_test"

// recorder is a testing.TB that records the first Fatal or Skip and stops the goroutine, as the
// testing package does.
type recorder struct {
	testing.TB
	outcome string
	message string
}

func (r *recorder) Helper() {}

func (r *recorder) Fatal(arguments ...any) { r.stop("fail", arguments) }

func (r *recorder) Skip(arguments ...any) { r.stop("skip", arguments) }

func (r *recorder) stop(outcome string, arguments []any) {
	r.outcome = outcome
	for _, argument := range arguments {
		if text, ok := argument.(string); ok {
			r.message += text
		}
	}
	runtime.Goexit()
}

func resolve(short bool, environment map[string]string) (string, *recorder) {
	result := &recorder{}
	source := make(chan string, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		source <- sourceURL(result, short, func(key string) string { return environment[key] })
	}()
	<-done
	select {
	case value := <-source:
		return value, result
	default:
		return "", result
	}
}

func TestRequiredRunFailsWithoutDatabaseURL(t *testing.T) {
	for _, environment := range []map[string]string{
		{"CI": "true"},
		{"CI": "true", "DATABASE_URL_TEST": ""},
		{"WORKHORSE_REQUIRE_DATABASE": "1"},
		{"WORKHORSE_REQUIRE_DATABASE": "1", "DATABASE_URL_TEST": ""},
		{"CI": "yes"},
		{"WORKHORSE_REQUIRE_DATABASE": "yes"},
		{"CI": "true", "WORKHORSE_REQUIRE_DATABASE": "0"},
		{"CI": "false", "WORKHORSE_REQUIRE_DATABASE": "1"},
	} {
		_, result := resolve(false, environment)
		if result.outcome != "fail" || !strings.Contains(result.message, "requires PostgreSQL") {
			t.Fatalf("environment %v: outcome %q %q, want a failure", environment, result.outcome, result.message)
		}
	}
}

func TestOptionalRunSkipsWithoutDatabaseURL(t *testing.T) {
	for _, environment := range []map[string]string{
		{},
		{"DATABASE_URL_TEST": ""},
		{"CI": "", "WORKHORSE_REQUIRE_DATABASE": "0"},
		{"CI": "false", "WORKHORSE_REQUIRE_DATABASE": "false"},
	} {
		_, result := resolve(false, environment)
		if result.outcome != "skip" {
			t.Fatalf("environment %v: outcome %q %q, want a skip", environment, result.outcome, result.message)
		}
	}
}

func TestShortRunSkipsEvenWhenRequired(t *testing.T) {
	for _, environment := range []map[string]string{
		{"CI": "true"},
		{"WORKHORSE_REQUIRE_DATABASE": "1", "DATABASE_URL_TEST": databaseURL},
	} {
		value, result := resolve(true, environment)
		if result.outcome != "skip" || value != "" {
			t.Fatalf("environment %v: outcome %q, value %q, want a skip", environment, result.outcome, value)
		}
	}
}

func TestDatabaseURLIsReturnedWhenSet(t *testing.T) {
	for _, environment := range []map[string]string{
		{"DATABASE_URL_TEST": databaseURL},
		{"CI": "true", "DATABASE_URL_TEST": databaseURL},
	} {
		value, result := resolve(false, environment)
		if result.outcome != "" || value != databaseURL {
			t.Fatalf("environment %v: outcome %q, value %q, want the URL", environment, result.outcome, value)
		}
	}
}

// A host I/O stall can make a WAL flush take seconds, so a commit in a test does not wait for it
// (SM-1809). A new session of a database that Create makes takes the setting. The database is also
// under the lease that keeps pnpm db:sweep from dropping it (SM-1702).
func TestCreateCommitsWithoutWaitingForTheWalFlush(t *testing.T) {
	parsed, err := url.Parse(SourceURL(t))
	if err != nil {
		t.Fatal(err)
	}
	sourceName := strings.TrimPrefix(parsed.Path, "/")
	if !strings.Contains(sourceName, "test") {
		t.Fatal("DATABASE_URL_TEST must name a test database")
	}
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(t.Name()+strconv.Itoa(os.Getpid()))))[:10]
	databaseName := sourceName[:min(len(sourceName), 44)] + "_go_" + digest
	adminURL := *parsed
	adminURL.Path = "/postgres"
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	admin, err := pgx.Connect(ctx, adminURL.String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = admin.Close(ctx) }()
	drop := func() error {
		statement := "DROP DATABASE IF EXISTS " + pgx.Identifier{databaseName}.Sanitize()
		for attempt := 1; ; attempt++ {
			_, err := admin.Exec(ctx, statement)
			var databaseError *pgconn.PgError
			if err == nil || !errors.As(err, &databaseError) || databaseError.Code != "55006" || attempt >= 10 {
				return err
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
	if err := drop(); err != nil {
		t.Fatal(err)
	}
	if err := Create(t, ctx, admin, adminURL.String(), databaseName); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := drop(); err != nil {
			t.Errorf("drop %s: %v; run pnpm db:sweep", databaseName, err)
		}
	}()

	databaseURL := *parsed
	databaseURL.Path = "/" + databaseName
	connection, err := pgx.Connect(ctx, databaseURL.String())
	if err != nil {
		t.Fatal(err)
	}
	var commit string
	err = connection.QueryRow(ctx, "SHOW synchronous_commit").Scan(&commit)
	_ = connection.Close(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if commit != "off" {
		t.Fatalf("the scratch database has synchronous_commit %q; want off", commit)
	}

	// No session of the test is on the scratch database now. pnpm db:sweep takes this lock with no
	// wait before it drops a scratch database, so the lease of Create must make it fail (SM-1702).
	var locked bool
	if err := admin.QueryRow(ctx, "SELECT pg_try_advisory_lock(hashtextextended($1, 0))", databaseName).Scan(&locked); err != nil {
		t.Fatal(err)
	}
	if locked {
		_, _ = admin.Exec(ctx, "SELECT pg_advisory_unlock(hashtextextended($1, 0))", databaseName)
		t.Fatalf("the sweep took the lock of %s; want the lease of Create to hold it", databaseName)
	}
}

// A dbname in the query string names the database for pgx. The scratch URL must still select the
// scratch database, and the admin URL the postgres database.
func TestScratchTargetSelectsTheScratchDatabase(t *testing.T) {
	for _, source := range []string{
		"postgres://workhorse:workhorse@localhost:5432/workhorse_test",
		"postgres://workhorse:workhorse@localhost:5432/workhorse_test?dbname=workhorse_test",
		"postgres://workhorse:workhorse@localhost:5432/other?dbname=workhorse_test&sslmode=disable",
		"postgres://workhorse@127.0.0.1?dbname=workhorse_test",
	} {
		target, err := newScratchTarget(source, "label", "seed")
		if err != nil {
			t.Fatalf("%s: %v", source, err)
		}
		if !strings.HasPrefix(target.name, "workhorse_test_label_") {
			t.Errorf("%s: scratch name %q does not start with the source database", source, target.name)
		}
		scratch, err := pgx.ParseConfig(target.databaseURL)
		if err != nil {
			t.Fatal(err)
		}
		for _, selected := range []struct {
			config *pgx.ConnConfig
			want   string
		}{{scratch, target.name}, {target.admin, "postgres"}} {
			if selected.config.Database != selected.want {
				t.Errorf("%s: the configuration selects %q, want %q", source, selected.config.Database, selected.want)
			}
			if strings.Contains(source, "sslmode=disable") && selected.config.TLSConfig != nil {
				t.Errorf("%s: the configuration of %s lost sslmode=disable", source, selected.want)
			}
		}
	}
	for source, want := range map[string]string{
		"postgres://workhorse@localhost/workhorse_test?host=db.example.com": "not the loopback address",
		"postgres://workhorse@localhost/workhorse_test?dbname=production":   "must name a test database",
		"postgres://workhorse:secret@localhost:99999/workhorse_test":        "not a valid PostgreSQL URL",
	} {
		if _, err := newScratchTarget(source, "label", "seed"); err == nil || !strings.Contains(err.Error(), want) ||
			strings.Contains(err.Error(), "secret") {
			t.Errorf("%s: error %v, want one that contains %q", source, err, want)
		}
	}
}

// pgx tries each host of a URL in turn, and keeps each host after the first in Fallbacks. Each
// host must be the loopback address or a Unix socket, so a test never reaches a remote database.
func TestScratchTargetRefusesEachRemoteHost(t *testing.T) {
	for _, source := range []string{
		"postgres://workhorse@localhost/workhorse_test?host=localhost,127.0.0.1,::1",
		"postgres://workhorse@localhost,127.0.0.2:5433/workhorse_test",
		"postgres://workhorse@localhost/workhorse_test?host=/var/run/postgresql",
		"postgres://workhorse@localhost/workhorse_test?host=/tmp,localhost",
		"postgres://workhorse@localhost/workhorse_test?hostaddr=127.0.0.1",
	} {
		if _, err := newScratchTarget(source, "label", "seed"); err != nil {
			t.Errorf("%s: %v", source, err)
		}
	}
	for _, source := range []string{
		"postgres://workhorse@localhost/workhorse_test?host=localhost,db.example.com",
		"postgres://workhorse@localhost,db.example.com/workhorse_test",
		"postgres://workhorse@127.0.0.1,10.0.0.5:5433/workhorse_test",
		"postgres://workhorse@localhost/workhorse_test?host=/tmp,db.example.com",
		"postgres://workhorse@localhost/workhorse_test?hostaddr=10.0.0.5",
		"postgres://workhorse@localhost/workhorse_test?hostaddr=127.0.0.1,10.0.0.5",
	} {
		if _, err := newScratchTarget(source, "label", "seed"); err == nil || !strings.Contains(err.Error(), "not the loopback address") {
			t.Errorf("%s: error %v, want a refusal of the remote host", source, err)
		}
	}
}

// errStopDial stops a recorded dial before it reaches the network.
var errStopDial = errors.New("the test stops the dial")

// A host name such as localhost can resolve to a remote address. The dialer of a scratch connection
// examines the address that pgx dials, so it refuses a remote result of the lookup. It lets a
// loopback result and a Unix socket through.
func TestScratchConnectionDialsOnlyALocalAddress(t *testing.T) {
	for _, testCase := range []struct {
		source  string
		lookup  []string
		allowed string
	}{
		{"postgres://workhorse@localhost:5432/workhorse_test", []string{"192.0.2.19"}, ""},
		{"postgres://workhorse@localhost:5432/workhorse_test", []string{"127.0.0.1", "192.0.2.19"}, "127.0.0.1:5432"},
		{"postgres://workhorse@localhost:5432/workhorse_test", []string{"::ffff:192.0.2.19"}, ""},
		{"postgres://workhorse@localhost:5432/workhorse_test", []string{"::1"}, "[::1]:5432"},
		{"postgres://workhorse@localhost,db.local:5432/workhorse_test", []string{"10.0.0.5"}, ""},
		{"postgres://workhorse@/workhorse_test?host=/var/run/postgresql&port=5432", nil, "/var/run/postgresql/.s.PGSQL.5432"},
	} {
		config, err := pgx.ParseConfig(testCase.source)
		if err != nil {
			t.Fatal(err)
		}
		config.LookupFunc = func(context.Context, string) ([]string, error) { return testCase.lookup, nil }
		var dialled []string
		config.DialFunc = func(_ context.Context, _, address string) (net.Conn, error) {
			dialled = append(dialled, address)
			return nil, errStopDial
		}
		dialLocalOnly(config)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, err = pgx.ConnectConfig(ctx, config)
		cancel()
		if err == nil {
			t.Fatalf("%s: the connection opened", testCase.source)
		}
		for _, address := range dialled {
			if address != testCase.allowed {
				t.Errorf("%s with lookup %v: dialled %q", testCase.source, testCase.lookup, address)
			}
		}
		if testCase.allowed == "" && !strings.Contains(err.Error(), "not a loopback address") {
			t.Errorf("%s with lookup %v: error %v, want a refusal of the address", testCase.source, testCase.lookup, err)
		}
		if testCase.allowed != "" && len(dialled) == 0 {
			t.Errorf("%s with lookup %v: did not dial %s", testCase.source, testCase.lookup, testCase.allowed)
		}
	}
}

// Scratch opens the admin, lease, and cleanup connections from the configuration of its target, so
// that configuration must refuse a remote result of the lookup.
func TestScratchTargetRefusesARemoteResultOfTheLookup(t *testing.T) {
	target, err := newScratchTarget("postgres://workhorse@localhost:5432/workhorse_test?connect_timeout=2", "label", "seed")
	if err != nil {
		t.Fatal(err)
	}
	config := target.admin.Copy()
	config.LookupFunc = func(context.Context, string) ([]string, error) { return []string{"192.0.2.19"}, nil }
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := pgx.ConnectConfig(ctx, config); err == nil || !strings.Contains(err.Error(), "not a loopback address") {
		t.Fatalf("error %v, want a refusal of 192.0.2.19", err)
	}
}

// The URL of a wrong password keeps the host and the port of DATABASE_URL_TEST, also when the host
// is the directory of a Unix socket.
func TestPasswordURLKeepsTheHostAndThePort(t *testing.T) {
	for _, testCase := range []struct {
		source, host string
		port         uint16
	}{
		{"postgres://workhorse:secret@localhost:5433/workhorse_test", "localhost", 5433},
		{"postgres://workhorse@[::1]:5434/workhorse_test", "::1", 5434},
		{"postgres://workhorse@/workhorse_test?host=/var/run/postgresql&port=5435", "/var/run/postgresql", 5435},
		{"host=/tmp port=5436 user=workhorse dbname=workhorse_test", "/tmp", 5436},
	} {
		wrong, err := passwordURL(testCase.source, "pw 'marker'")
		if err != nil {
			t.Fatalf("%s: %v", testCase.source, err)
		}
		config, err := pgx.ParseConfig(wrong)
		if err != nil {
			t.Fatalf("%s: %s does not parse: %v", testCase.source, wrong, err)
		}
		if config.Host != testCase.host || config.Port != testCase.port || config.User != "workhorse" ||
			config.Password != "pw 'marker'" || config.Database != "postgres" {
			t.Errorf("%s: %s gives host %q, port %d, user %q, password %q, database %q", testCase.source, wrong,
				config.Host, config.Port, config.User, config.Password, config.Database)
		}
	}
	if _, err := passwordURL("postgres://workhorse:secret@localhost:99999/workhorse_test", "marker"); err == nil ||
		strings.Contains(err.Error(), "secret") {
		t.Errorf("error %v, want one that does not quote the URL", err)
	}
}
