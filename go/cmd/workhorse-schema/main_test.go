package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/stablemates/workhorse/go/internal/refusingserver"
	"github.com/stablemates/workhorse/go/internal/testdatabase"
	"github.com/stablemates/workhorse/go/schema"
)

const repositoryRoot = "../../.."

// runMainVariable makes the test binary run main, so that a test can run the command as a process.
const runMainVariable = "WORKHORSE_SCHEMA_TEST_RUN_MAIN"

func TestMain(m *testing.M) {
	if os.Getenv(runMainVariable) == "1" {
		main()
	}
	os.Exit(m.Run())
}

type outcome struct {
	code   int
	stdout string
	stderr string
}

func runCommand(t *testing.T, environment map[string]string, args ...string) outcome {
	t.Helper()
	var stdout, stderr bytes.Buffer
	lookup := func(name string) (string, bool) {
		value, ok := environment[name]
		return value, ok
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	code := run(ctx, args, lookup, &stdout, &stderr)
	return outcome{code: code, stdout: stdout.String(), stderr: stderr.String()}
}

func (o outcome) expect(t *testing.T, want outcome) {
	t.Helper()
	if o != want {
		t.Fatalf("got exit %d\nstdout %q\nstderr %q\nwant exit %d\nstdout %q\nstderr %q",
			o.code, o.stdout, o.stderr, want.code, want.stdout, want.stderr)
	}
}

func usage(message string) outcome {
	return outcome{code: usageExitCode, stderr: "Error: " + message + "\n"}
}

// Each usage error has the text of the Python workhorse-schema command with the same arguments.
// That text is the text of "workhorse schema" in the Node.js CLI. No runner repeats the value of
// an argument.
func TestUsage(t *testing.T) {
	none := map[string]string{}
	nodeOnly := func(action string) outcome {
		return usage(`The schema ` + action + ` command is only in the Node.js CLI. Run "workhorse schema ` + action + `" from @stablemates/workhorse.`)
	}
	for _, testCase := range []struct {
		args []string
		want outcome
	}{
		{nil, outcome{stdout: schemaHelp}},
		{[]string{"--help"}, outcome{stdout: schemaHelp}},
		{[]string{"-h"}, outcome{stdout: schemaHelp}},
		{[]string{"--help", "--help"}, outcome{stdout: schemaHelp}},
		// An empty argument is a positional argument, so the command refuses it and does not panic.
		{[]string{""}, usage("Unexpected schema argument: argument")},
		{[]string{"", "--help"}, usage("Unexpected schema argument: argument")},
		{[]string{"-h", ""}, usage("Unexpected schema argument: argument")},
		{[]string{"-h", "extra"}, usage("Unexpected schema argument: argument")},
		{[]string{"-hh"}, usage(unknownCommand)},
		{[]string{"--help=yes"}, usage(unknownCommand)},
		{[]string{"--bogus"}, usage(unknownCommand)},
		{[]string{"--version"}, usage(unknownCommand)},
		{[]string{"--database-url"}, usage(unknownCommand)},
		{[]string{"help"}, usage(unknownCommand)},
		{[]string{"schema"}, usage(unknownCommand)},
		{[]string{"upgrade"}, usage(unknownCommand)},
		{[]string{"install", "--help"}, outcome{stdout: schemaInstallHelp}},
		{[]string{"install", "-h"}, outcome{stdout: schemaInstallHelp}},
		{[]string{"migrate", "--help"}, outcome{stdout: schemaMigrateHelp}},
		{[]string{"migrate", "-hh"}, outcome{stdout: schemaMigrateHelp}},
		{[]string{"migrate", "--database-url", "postgres://unused", "--help"}, outcome{stdout: schemaMigrateHelp}},
		{[]string{"migrate", "--help", "--bogus"}, usage("Unknown schema migrate option: --bogus")},
		{[]string{"migrate", "-x"}, usage("Unknown schema migrate option: -x")},
		{[]string{"migrate", "-hx"}, usage("Unknown schema migrate option: -x")},
		{[]string{"migrate", "-h=yes"}, usage("Unknown schema migrate option: option")},
		{[]string{"migrate", "--foo.bar"}, usage("Unknown schema migrate option: --foo")},
		{[]string{"migrate", "--=x"}, usage("Unknown schema migrate option: --")},
		{[]string{"migrate", "--yes"}, usage("Unknown schema migrate option: --yes")},
		{[]string{"install", "--json"}, usage("Unknown schema install option: --json")},
		{[]string{"migrate", "extra"}, usage("Unexpected schema migrate argument: argument")},
		{[]string{"migrate", ""}, usage("Unexpected schema migrate argument: argument")},
		{[]string{"migrate", "it's"}, usage("Unexpected schema migrate argument: argument")},
		{[]string{"migrate", "--", "extra"}, usage("Unexpected schema migrate argument: argument")},
		{[]string{"migrate", "--", ""}, usage("Unexpected schema migrate argument: argument")},
		{[]string{"migrate", "--database-url"}, usage("--database-url requires a value")},
		{[]string{"migrate", "--database-url", "--help"}, usage("--database-url requires a value")},
		{[]string{"migrate", "--database-url="}, usage("--database-url requires a value")},
		{[]string{"migrate", "--help=yes"}, usage("-h requires a value")},
		{[]string{"install", "--help="}, usage("-h requires a value")},
		{[]string{"migrate"}, usage("No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.")},
		{[]string{"migrate", "--"}, usage("No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.")},
		{[]string{"status"}, nodeOnly("status")},
		{[]string{"status", "--help"}, nodeOnly("status")},
		{[]string{"contract", "--yes"}, nodeOnly("contract")},
	} {
		t.Run(fmt.Sprintf("%q", testCase.args), func(t *testing.T) {
			runCommand(t, none, testCase.args...).expect(t, testCase.want)
		})
	}
}

// No failure of a database URL writes the URL or its password. Each URL holds the marker in its
// password, and some also in another setting that pgx refuses.
func TestConnectionFailuresDoNotWriteTheDatabaseURL(t *testing.T) {
	const marker = "Mk7zQ9marker"
	invalid := "Error: Could not connect to PostgreSQL: the database URL is not valid. The database URL came from $DATABASE_URL.\n"
	for _, testCase := range []struct {
		name string
		url  string
		want string
	}{
		{"bad percent escape", "postgres://workhorse:" + marker + "%zz@127.0.0.1:1/db", invalid},
		{"missing slash", "postgres:/workhorse:" + marker + "@127.0.0.1:1/db", invalid},
		{"port out of range", "postgres://workhorse:" + marker + "@127.0.0.1:99999/db", invalid},
		{"port not a number", "postgres://workhorse:" + marker + "@127.0.0.1:abc/db", invalid},
		{"open bracket", "postgres://workhorse:" + marker + "@[::1/db", invalid},
		{"password in the place of the port", "postgres://workhorse:" + marker + "/db", invalid},
		{"bad sslmode", "postgres://workhorse:" + marker + "@127.0.0.1:1/db?sslmode=" + marker, invalid},
		{"bad pgx setting", "postgres://workhorse:" + marker + "@127.0.0.1:1/db?statement_cache_capacity=" + marker, invalid},
		{"keyword form", "host=127.0.0.1 password=" + marker + " port=abc", invalid},
		{"nothing listens", "postgres://workhorse:" + marker + "@127.0.0.1:1/db",
			"Error: Could not reach PostgreSQL at 127.0.0.1:1 (ECONNREFUSED). The database URL came from $DATABASE_URL.\n"},
		{"no socket file", "host=/nonexistent password=" + marker,
			"Error: Could not reach PostgreSQL (ENOENT). The database URL came from $DATABASE_URL.\n"},
		// The resolver gives ENOTFOUND or EAI_AGAIN, so the test checks only the start.
		{"unknown host", "postgres://workhorse:" + marker + "@workhorse-no-such-host.invalid:5432/db", "Error: Could not reach PostgreSQL ("},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			for _, action := range []string{"install", "migrate"} {
				got := runCommand(t, map[string]string{"DATABASE_URL": testCase.url}, action)
				if strings.Contains(got.stdout+got.stderr, marker) {
					t.Fatalf("%s wrote the password: stdout %q, stderr %q", action, got.stdout, got.stderr)
				}
				if got.code != failureExitCode || got.stdout != "" || !strings.HasPrefix(got.stderr, testCase.want) ||
					!strings.HasSuffix(got.stderr, " The database URL came from $DATABASE_URL.\n") {
					t.Fatalf("%s: exit %d, stdout %q, stderr %q, want %q", action, got.code, got.stdout, got.stderr, testCase.want)
				}
			}
		})
	}
}

// The zone of an IPv6 address comes from the URL, so no line holds it. The address is written as
// the Python and Node.js commands write it, with no brackets.
func TestConnectionSentenceDoesNotWriteTheZone(t *testing.T) {
	const marker = "zoneMk7zQ9marker"
	databaseURL := "postgres://workhorse:password@[::1%25" + marker + "]:1/db"
	ipv6Loopback := true
	if listener, err := net.Listen("tcp6", "[::1]:0"); err != nil {
		ipv6Loopback = false
	} else {
		_ = listener.Close()
	}
	for _, action := range []string{"install", "migrate"} {
		got := runCommand(t, map[string]string{"DATABASE_URL": databaseURL}, action)
		if strings.Contains(got.stdout+got.stderr, marker) {
			t.Fatalf("%s wrote the zone: stderr %q", action, got.stderr)
		}
		// A host with no IPv6 loopback address gives another socket error.
		if ipv6Loopback {
			got.expect(t, outcome{code: failureExitCode,
				stderr: "Error: Could not reach PostgreSQL at ::1:1 (ECONNREFUSED). The database URL came from $DATABASE_URL.\n"})
		}
	}
	// A socket error after the connection opened gives the address of the socket, also with no zone.
	stepError := &schema.Error{Code: schema.StepRolledBack, Message: "Workhorse migration 0002-broken.sql failed and was rolled back",
		Err: &net.OpError{Op: "read", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("fe80::1"), Port: 5432, Zone: marker}, Err: syscall.ECONNRESET}}
	if got, want := describeFailure(stepError, sourceDatabaseURLEnv),
		"Error: Workhorse migration 0002-broken.sql failed and was rolled back\nCause: Could not reach PostgreSQL at fe80::1:5432 (ECONNRESET). The database URL came from $DATABASE_URL.\n"; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// A socket error that has no Node.js name gives a fixed sentence, because the text of the error
// names the address with the zone from the URL.
func TestUnclassifiedSocketErrorDoesNotWriteTheZone(t *testing.T) {
	const marker = "zoneMk7zQ9marker"
	socketError := &net.OpError{Op: "read", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("fe80::1"), Port: 5432, Zone: marker}, Err: syscall.ENOBUFS}
	stepError := &schema.Error{Code: schema.StepRolledBack, Message: "Workhorse migration 0002-broken.sql failed and was rolled back", Err: socketError}
	for _, err := range []error{stepError, socketError, fmt.Errorf("query: %w", socketError)} {
		got := describeFailure(err, sourceDatabaseURLEnv)
		if strings.Contains(got, marker) {
			t.Fatalf("wrote the zone: %q", got)
		}
		if !strings.Contains(got, "Could not reach PostgreSQL. The database URL came from $DATABASE_URL.") {
			t.Fatalf("got %q, want the fixed socket sentence", got)
		}
	}
}

// The first host resets the connection and the second host refuses it. The sentence names the
// second host, as the Python command does.
func TestMultiHostFailureNamesTheRefusedHost(t *testing.T) {
	host, port, err := net.SplitHostPort(refusingserver.StartResetting(t))
	if err != nil {
		t.Fatal(err)
	}
	databaseURL := "host=" + host + "," + host + " port=" + port + ",1 user=workhorse password=secret dbname=db sslmode=disable"
	for _, action := range []string{"install", "migrate"} {
		runCommand(t, map[string]string{"DATABASE_URL": databaseURL}, action).expect(t, outcome{code: failureExitCode,
			stderr: "Error: Could not reach PostgreSQL at " + host + ":1 (ECONNREFUSED). The database URL came from $DATABASE_URL.\n"})
	}
}

// A step that fails with the errors of two sockets names the address of the socket error that the
// sentence names, not the address of the other socket.
func TestStepFailureNamesTheAddressOfItsSocketError(t *testing.T) {
	reset := &net.OpError{Op: "read", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.2"), Port: 5432}, Err: syscall.ECONNRESET}
	refused := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.3"), Port: 5433}, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
	stepError := &schema.Error{Code: schema.StepRolledBack, Message: "Workhorse migration 0002-broken.sql failed and was rolled back",
		Err: errors.Join(fmt.Errorf("first: %w", reset), refused)}
	if got, want := describeFailure(stepError, sourceDatabaseURLEnv),
		"Error: Workhorse migration 0002-broken.sql failed and was rolled back\nCause: Could not reach PostgreSQL at 127.0.0.3:5433 (ECONNREFUSED). The database URL came from $DATABASE_URL.\n"; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// A server that accepts the connection and never answers gives ETIMEDOUT at connect_timeout, as
// the Python command does.
func TestConnectTimeoutIsETIMEDOUT(t *testing.T) {
	const marker = "Mk7zQ9marker"
	address := refusingserver.StartSilent(t)
	databaseURL := "postgres://workhorse:" + marker + "@" + address + "/db?connect_timeout=1"
	started := time.Now()
	for _, action := range []string{"install", "migrate"} {
		runCommand(t, map[string]string{"DATABASE_URL": databaseURL}, action).expect(t, outcome{code: failureExitCode,
			stderr: "Error: Could not reach PostgreSQL (ETIMEDOUT). The database URL came from $DATABASE_URL.\n"})
	}
	// Each command waits for one connect_timeout of 1 second.
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Fatalf("the two commands took %v, want about 2 seconds", elapsed)
	}
}

// A wrong password gives the fixed sentence of SQLSTATE 28P01, which names no user.
func TestWrongPasswordDoesNotWriteThePassword(t *testing.T) {
	const marker = "Mk7zQ9marker"
	// The host and the port go in query parameters, so a Unix socket of DATABASE_URL_TEST stays.
	wrong := testdatabase.PasswordURL(t, marker)
	runCommand(t, map[string]string{"DATABASE_URL": wrong}, "migrate").expect(t, outcome{code: failureExitCode,
		stderr: "Error: PostgreSQL refused the connection: password authentication failed (28P01). The database URL came from $DATABASE_URL.\n"})
}

// A server or a proxy can quote the password in the message of its startup error. The command
// writes only the fixed sentence of the SQLSTATE.
func TestStartupErrorOfTheServerIsNotWritten(t *testing.T) {
	const marker = "pw-startup-91c3-marker"
	for _, testCase := range []struct {
		sqlstate string
		sentence string
	}{
		{"28P01", "PostgreSQL refused the connection: password authentication failed (28P01)."},
		{"57P03", "Could not connect to PostgreSQL."},
		{"XX000", "Could not connect to PostgreSQL."},
		{"ZZ999", "Could not connect to PostgreSQL."},
		{"", "Could not connect to PostgreSQL."},
	} {
		t.Run("sqlstate "+testCase.sqlstate, func(t *testing.T) {
			address := refusingserver.Start(t, testCase.sqlstate, marker)
			databaseURL := "postgres://workhorse:" + marker + "@" + address + "/db"
			for _, action := range []string{"install", "migrate"} {
				got := runCommand(t, map[string]string{}, action, "--database-url", databaseURL)
				if strings.Contains(got.stdout+got.stderr, marker) || strings.Contains(got.stderr, "\x1b") {
					t.Fatalf("%s wrote the server text: stderr %q", action, got.stderr)
				}
				got.expect(t, outcome{code: failureExitCode,
					stderr: "Error: " + testCase.sentence + " The database URL came from the --database-url option.\n"})
			}
		})
	}
}

// With sslnegotiation=direct, the command refuses a server that selects no ALPN protocol before it
// sends the startup message, as libpq does.
func TestDirectTLSWithoutALPNIsRefused(t *testing.T) {
	const marker = "pw-alpn-5e2a-marker"
	const sentence = "With sslnegotiation=direct, the server must select the postgresql ALPN protocol in the TLS handshake. The server did not select it."
	for _, sslmode := range []string{"require", "verify-full"} {
		t.Run(sslmode, func(t *testing.T) {
			stub := refusingserver.StartDirectTLS(t, false, "28P01", marker)
			query := url.Values{"sslnegotiation": {"direct"}, "sslmode": {sslmode}}
			// pgx gives sslmode=require with an sslrootcert the checks of verify-ca.
			if sslmode != "require" {
				query.Set("sslrootcert", stub.RootCertificate)
			}
			databaseURL := (&url.URL{Scheme: "postgres", User: url.UserPassword("workhorse", marker), Host: stub.Address,
				Path: "/db", RawQuery: query.Encode()}).String()
			for _, action := range []string{"install", "migrate"} {
				runCommand(t, map[string]string{"DATABASE_URL": databaseURL}, action).expect(t, outcome{code: failureExitCode,
					stderr: "Error: " + sentence + " The database URL came from $DATABASE_URL.\n"})
			}
			if len(stub.Hellos()) == 0 {
				t.Fatal("the stub got no ClientHello, so the command did not start TLS directly")
			}
			if count := stub.StartupBytes(); count != 0 {
				t.Fatalf("the stub read %d bytes of a startup message, want 0", count)
			}
		})
	}
}

// No usage error repeats the value of an argument or of an option. Each case puts a database URL
// with a marker password in the place of URL.
func TestUsageErrorsDoNotWriteTheDatabaseURL(t *testing.T) {
	const marker = "pw-6d1f0c-marker"
	databaseURL := "postgres://workhorse:" + marker + "@localhost/db"
	for _, testCase := range []struct {
		args    []string
		message string
	}{
		{[]string{"URL"}, unknownCommand},
		{[]string{"--help", "URL"}, "Unexpected schema argument: argument"},
		{[]string{"--", "URL"}, unknownCommand},
		{[]string{"-h", "--", "URL"}, "Unexpected schema argument: argument"},
		{[]string{"install", "URL"}, "Unexpected schema install argument: argument"},
		{[]string{"migrate", "--", "URL"}, "Unexpected schema migrate argument: argument"},
		{[]string{"migrate", "--database-url", "URL", "URL"}, "Unexpected schema migrate argument: argument"},
		{[]string{"migrate", "--yes", "URL"}, "Unknown schema migrate option: --yes"},
		{[]string{"migrate", "--yes=URL"}, "Unknown schema migrate option: --yes"},
		{[]string{"migrate", "-x", "URL"}, "Unknown schema migrate option: -x"},
		{[]string{"migrate", "--database-url=URL", "URL"}, "Unexpected schema migrate argument: argument"},
		{[]string{"migrate", "URL", "--database-url=URL"}, "Unexpected schema migrate argument: argument"},
		{[]string{"status", "URL"}, `The schema status command is only in the Node.js CLI. Run "workhorse schema status" from @stablemates/workhorse.`},
	} {
		args := make([]string, len(testCase.args))
		for index, argument := range testCase.args {
			args[index] = strings.ReplaceAll(argument, "URL", databaseURL)
		}
		got := runCommand(t, map[string]string{}, args...)
		if strings.Contains(got.stdout+got.stderr, marker) {
			t.Fatalf("%q wrote the password: stderr %q", testCase.args, got.stderr)
		}
		got.expect(t, usage(testCase.message))
	}
}

// Each URL names a port where nothing listens, so the failure names the source that won.
func TestDatabaseURLPrecedence(t *testing.T) {
	const (
		option    = "postgres://workhorse:secret@127.0.0.1:1/option"
		preferred = "postgres://workhorse:secret@127.0.0.1:2/preferred"
		fallback  = "postgres://workhorse:secret@127.0.0.1:3/fallback"
	)
	unreachable := func(port int, source string) outcome {
		return outcome{code: failureExitCode, stderr: fmt.Sprintf(
			"Error: Could not reach PostgreSQL at 127.0.0.1:%d (ECONNREFUSED). The database URL came from %s.\n", port, source)}
	}
	both := map[string]string{"WORKHORSE_DATABASE_URL": preferred, "DATABASE_URL": fallback}
	runCommand(t, both, "migrate", "--database-url", option).expect(t, unreachable(1, "the --database-url option"))
	runCommand(t, both, "install", "--database-url="+option).expect(t, unreachable(1, "the --database-url option"))
	runCommand(t, both, "migrate").expect(t, unreachable(2, "$WORKHORSE_DATABASE_URL"))
	runCommand(t, map[string]string{"DATABASE_URL": fallback}, "install").expect(t, unreachable(3, "$DATABASE_URL"))
	// An empty WORKHORSE_DATABASE_URL wins and fails: the run does not fall through to DATABASE_URL.
	runCommand(t, map[string]string{"WORKHORSE_DATABASE_URL": "", "DATABASE_URL": fallback}, "migrate").
		expect(t, usage("No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL."))
	runCommand(t, map[string]string{"DATABASE_URL": ""}, "migrate").
		expect(t, usage("No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL."))
}

// A value that holds only white space is not a URL: pgx would take the database from PGHOST, a
// service file, or its defaults. It fails as an empty value does, and it does not fall through to a
// later source.
func TestBlankDatabaseURLIsAUsageError(t *testing.T) {
	const fallback = "postgres://workhorse:secret@127.0.0.1:3/fallback"
	// If a guard regressed, pgx would read these and reach a stub that refuses each startup, not a
	// database of the host.
	host, port, err := net.SplitHostPort(refusingserver.Start(t, "28000", "blank-url-guard"))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PGHOST", host)
	t.Setenv("PGPORT", port)
	t.Setenv("PGSERVICE", "")
	t.Setenv("PGSERVICEFILE", filepath.Join(t.TempDir(), "none"))
	missing := usage("No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.")
	for _, blank := range []string{" ", "\t", " \n ", "\u00a0"} {
		t.Run(fmt.Sprintf("%q", blank), func(t *testing.T) {
			both := map[string]string{"WORKHORSE_DATABASE_URL": fallback, "DATABASE_URL": fallback}
			runCommand(t, both, "migrate", "--database-url", blank).expect(t, usage("--database-url requires a value"))
			runCommand(t, both, "install", "--database-url="+blank).expect(t, usage("--database-url requires a value"))
			runCommand(t, map[string]string{"WORKHORSE_DATABASE_URL": blank, "DATABASE_URL": fallback}, "migrate").expect(t, missing)
			runCommand(t, map[string]string{"DATABASE_URL": blank}, "install").expect(t, missing)
		})
	}
}

func driverError(message string, code, detail, hint string) *pgconn.PgError {
	return &pgconn.PgError{Severity: "ERROR", Message: message, Code: code, Detail: detail, Hint: hint}
}

func stepFailure(cause error) error {
	return &schema.Error{Code: schema.StepRolledBack, Message: "Workhorse migration 0002-broken.sql failed and was rolled back", Step: "0002-broken.sql", Err: cause}
}

// The cases of typescript/core/test/schema-cli-diagnostics.test.ts.
func TestDescribeDatabaseCause(t *testing.T) {
	const secret = "postgres://user:secret@host/db"
	for _, testCase := range []struct {
		name string
		err  error
		want string
	}{
		{"all fields", stepFailure(driverError("relation does not exist", "42P01", "The step reads workhorse.task_runtime.", "Install the schema.")),
			"Cause: relation does not exist (SQLSTATE 42P01)\nDetail: The step reads workhorse.task_runtime.\nHint: Install the schema.\n"},
		{"23514", stepFailure(driverError(`new row violates check constraint "probe"`, "23514", "Failing row contains ("+secret+").", "Check "+secret+".")),
			"Cause: new row violates check constraint \"probe\" (SQLSTATE 23514)\nDetail: " + withheld + "\nHint: " + withheld + "\n"},
		{"23505", stepFailure(driverError(`new row violates check constraint "probe"`, "23505", "Failing row contains ("+secret+").", "Check "+secret+".")),
			"Cause: new row violates check constraint \"probe\" (SQLSTATE 23505)\nDetail: " + withheld + "\nHint: " + withheld + "\n"},
		{"data exception", stepFailure(driverError(`invalid input syntax for type integer: "`+secret+`"`, "22P02", `Token "`+secret+`" is invalid.`, "")),
			"Cause: " + withheld + " (SQLSTATE 22P02)\nDetail: " + withheld + "\n"},
		{"no SQLSTATE", stepFailure(driverError("division by zero", "", "", "")), "Cause: division by zero\n"},
		{"under another wrapper", fmt.Errorf("outer: %w", fmt.Errorf("middle: %w", driverError("x", "", "", ""))), "Cause: x\n"},
		{"not from the driver", stepFailure(errors.New(secret)), ""},
		{"not a cause", driverError("top", "42P01", "", ""), ""},
		{"control characters", stepFailure(driverError("bad \u001b[31mvalue\u0007\nsecond line", "42601", "", "")),
			"Cause: bad [31mvalue\n  second line (SQLSTATE 42601)\n"},
	} {
		if got := describeDatabaseCause(testCase.err); got != testCase.want {
			t.Errorf("%s: got %q, want %q", testCase.name, got, testCase.want)
		}
	}
	deep := error(driverError("too deep", "", "", ""))
	for index := range 20 {
		deep = fmt.Errorf("wrap %d: %w", index, deep)
	}
	if got := describeDatabaseCause(deep); got != "" {
		t.Errorf("deep chain: got %q", got)
	}
}

func TestDescribeFailure(t *testing.T) {
	for _, testCase := range []struct {
		name string
		err  error
		want string
	}{
		{"step with a driver cause", stepFailure(driverError("boom", "XX000", "", "")),
			"Error: Workhorse migration 0002-broken.sql failed and was rolled back\nCause: boom (SQLSTATE XX000)\n"},
		{"step with another cause", stepFailure(errors.New("conn closed\nsecond line")),
			"Error: Workhorse migration 0002-broken.sql failed and was rolled back\nCause: conn closed\n"},
		// A failed step names the step also when its cause is a connection SQLSTATE.
		{"step with a connection SQLSTATE", stepFailure(driverError("terminating connection due to administrator command", "57P01", "", "")),
			"Error: Workhorse migration 0002-broken.sql failed and was rolled back\nCause: terminating connection due to administrator command (SQLSTATE 57P01)\n"},
		{"step with no cause", &schema.Error{Code: schema.StepFailedPartWay, Message: "Workhorse migration x.sql failed part-way"},
			"Error: Workhorse migration x.sql failed part-way\n"},
		{"refusal with a driver cause", &schema.Error{Code: schema.VersionUnreadable, Message: "Unable to read the Workhorse schema version before migration.", Err: driverError(`column "version" does not exist`, "42703", "", "")},
			"Error: Unable to read the Workhorse schema version before migration.\nCause: column \"version\" does not exist (SQLSTATE 42703)\n"},
		{"refusal", &schema.Error{Code: schema.NewerThanRuntime, Message: "Workhorse schema version 110 is newer than runtime version 109"},
			"Error: Workhorse schema version 110 is newer than runtime version 109\n"},
		{"driver error", driverError("schema runner fixture: the schema version is unreadable", "P0001", "", ""),
			"Error: schema runner fixture: the schema version is unreadable\n"},
		// A server that ends an open session with a SQLSTATE of class 08 or 28. A connection that the
		// run could not open is a *schema.ConnectionError, and TestStartupErrorOfTheServerIsNotWritten
		// covers it.
		{"session ended by the server", fmt.Errorf("query: %w", driverError("connection failure", "08006", "", "")),
			"Error: PostgreSQL refused the connection: connection failure (08006). The database URL came from $DATABASE_URL.\n"},
		// Each line of server text loses its control characters, also the first line.
		{"server text with a line break and an escape sequence", driverError("bad \u001b[31mvalue\u0007\nsecond \u001b]0;title\u0007line", "P0001", "", ""),
			"Error: bad [31mvalue\n  second ]0;titleline\n"},
		{"refusal that quotes the server", &schema.Error{Code: schema.UnsupportedPostgres, Message: "PostgreSQL 13.0\u001b[2J\nfake is below 14"},
			"Error: PostgreSQL 13.0[2J\n  fake is below 14\n"},
		{"session ended with an escape sequence", fmt.Errorf("query: %w", driverError("server \u001b[2Jclosed\nthe session", "08006", "", "")),
			"Error: PostgreSQL refused the connection: server [2Jclosed\n  the session (08006). The database URL came from $DATABASE_URL.\n"},
	} {
		if got := describeFailure(testCase.err, sourceDatabaseURLEnv); got != testCase.want {
			t.Errorf("%s: got %q, want %q", testCase.name, got, testCase.want)
		}
	}
}

type planMessages struct {
	Messages map[string]string `json:"messages"`
}

func readPlanMessages(t *testing.T) map[string]string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(repositoryRoot, "sql", "schema-plan.json"))
	if err != nil {
		t.Fatal(err)
	}
	var plan planMessages
	if err := json.Unmarshal(data, &plan); err != nil {
		t.Fatal(err)
	}
	return plan.Messages
}

// withOptions gives databaseURL with each option in its query. A non-empty host replaces the
// host and the port.
func withOptions(t *testing.T, databaseURL, host string, options map[string]string) string {
	t.Helper()
	parsed, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	if host != "" {
		parsed.Host = host
	}
	query := parsed.Query()
	for name, value := range options {
		query.Set(name, value)
	}
	parsed.RawQuery = query.Encode()
	return parsed.String()
}

// plainText gives databaseURL with sslmode=disable. A test that compares the standard error
// exactly uses it, because a local server with TLS gives the TLS warning for the default prefer.
func plainText(t *testing.T, databaseURL string) string {
	t.Helper()
	return withOptions(t, databaseURL, "", map[string]string{"sslmode": "disable"})
}

// A connection that uses TLS and does not verify the server gives one warning before the report.
// A verified connection, a connection without TLS, and a failed connection give no warning.
func TestUnverifiedTLSWarning(t *testing.T) {
	databaseURL := testdatabase.Scratch(t, "go_schema_cli_tls")
	parsed, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := refusingserver.StartTLSProxy(t, parsed.Host, true)
	current := fmt.Sprint(schema.CurrentVersion())
	report := strings.ReplaceAll(readPlanMessages(t)["alreadyCurrent"], "{currentVersion}", current) + "\n"
	warning := unverifiedTLSWarning + "\n"
	if got := runCommand(t, nil, "install", "--database-url", plainText(t, databaseURL)); got.code != successExitCode {
		t.Fatalf("install: exit %d, stderr %q", got.code, got.stderr)
	}
	for _, testCase := range []struct {
		options map[string]string
		stderr  string
	}{
		{map[string]string{"sslmode": "require"}, warning},
		{map[string]string{}, warning},
		// pgx does not verify with prefer, also with a root certificate.
		{map[string]string{"sslrootcert": proxy.RootCertificate}, warning},
		{map[string]string{"sslmode": "verify-full", "sslrootcert": proxy.RootCertificate}, ""},
		{map[string]string{"sslmode": "verify-ca", "sslrootcert": proxy.RootCertificate}, ""},
		// As libpq does, pgx verifies the chain with require and a root certificate.
		{map[string]string{"sslmode": "require", "sslrootcert": proxy.RootCertificate}, ""},
		{map[string]string{"sslmode": "disable"}, ""},
	} {
		run := withOptions(t, databaseURL, proxy.Address, testCase.options)
		got := runCommand(t, nil, "migrate", "--database-url", run)
		if got != (outcome{stdout: report, stderr: testCase.stderr}) {
			t.Fatalf("%v: exit %d, stdout %q, stderr %q", testCase.options, got.code, got.stdout, got.stderr)
		}
	}
	missing, err := url.Parse(withOptions(t, databaseURL, proxy.Address, map[string]string{"sslmode": "require"}))
	if err != nil {
		t.Fatal(err)
	}
	missing.Path = "/workhorse_schema_tls_missing"
	runCommand(t, map[string]string{"DATABASE_URL": missing.String()}, "install").expect(t, outcome{code: failureExitCode,
		stderr: "Error: PostgreSQL refused the connection: the database does not exist (3D000). The database URL came from $DATABASE_URL.\n"})
	// A prefer connection to a server that refuses TLS has no TLS, and gives no warning.
	plain := refusingserver.StartTLSProxy(t, parsed.Host, false)
	runCommand(t, nil, "migrate", "--database-url", withOptions(t, databaseURL, plain.Address, map[string]string{"sslmode": "prefer"})).
		expect(t, outcome{stdout: report})
	if got := runCommand(t, nil, "migrate", "--database-url", withOptions(t, databaseURL, plain.Address, map[string]string{"sslmode": "require"})); got.code != failureExitCode {
		t.Fatalf("require without TLS: exit %d, stderr %q", got.code, got.stderr)
	}
	runCommand(t, nil, "migrate", "--database-url", plainText(t, databaseURL)).expect(t, outcome{stdout: report})
}

// runProcess runs the command as a process with args and DATABASE_URL, and gives its exit error.
func runProcess(t *testing.T, databaseURL string, stdout, stderr *os.File, stdoutBuffer, stderrBuffer *bytes.Buffer, args ...string) error {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	command := exec.CommandContext(ctx, executable, args...)
	command.Env = []string{runMainVariable + "=1", "DATABASE_URL=" + databaseURL, "HOME=" + t.TempDir()}
	command.Stdout, command.Stderr = stdoutBuffer, stderrBuffer
	if stdout != nil {
		command.Stdout = stdout
	}
	if stderr != nil {
		command.Stderr = stderr
	}
	return command.Run()
}

// closedPipe gives the write end of a pipe whose read end is closed. A write to it fails with
// EPIPE.
func closedPipe(t *testing.T) *os.File {
	t.Helper()
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = writer.Close() })
	return writer
}

// A reader that closed standard error does not stop the command at the TLS warning. The Go runtime
// stops a program with SIGPIPE at a write to a closed pipe on standard error, unless the program
// ignores SIGPIPE. If standard output is the closed pipe, the command exits with code 1 and writes
// no line for the failed report, as the Rust command does.
func TestClosedStandardErrorDoesNotStopTheCommand(t *testing.T) {
	databaseURL := testdatabase.Scratch(t, "go_schema_cli_sigpipe")
	parsed, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := refusingserver.StartTLSProxy(t, parsed.Host, true)
	unverified := withOptions(t, databaseURL, proxy.Address, map[string]string{"sslmode": "require"})
	installed := strings.ReplaceAll(readPlanMessages(t)["installed"], "{currentVersion}", fmt.Sprint(schema.CurrentVersion()))

	var stdout, stderr bytes.Buffer
	if err := runProcess(t, unverified, nil, closedPipe(t), &stdout, &stderr, "install"); err != nil {
		t.Fatalf("install with a closed standard error: %v, stdout %q", err, stdout.String())
	}
	if stdout.String() != installed+"\n" {
		t.Fatalf("stdout %q", stdout.String())
	}
	var version int
	connection, err := pgx.Connect(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = connection.Close(context.Background()) }()
	if err := connection.QueryRow(context.Background(), "SELECT version FROM workhorse.schema_version").Scan(&version); err != nil {
		t.Fatalf("the install did not run: %v", err)
	}

	stdout.Reset()
	stderr.Reset()
	err = runProcess(t, unverified, closedPipe(t), nil, &stdout, &stderr, "migrate")
	var exitError *exec.ExitError
	if !errors.As(err, &exitError) || exitError.ExitCode() != failureExitCode {
		t.Fatalf("migrate with a closed standard output: %v, stderr %q", err, stderr.String())
	}
	// The failed report is not a database failure, so the command writes no Error: line.
	if stderr.String() != unverifiedTLSWarning+"\n" {
		t.Fatalf("stderr %q", stderr.String())
	}
}

func TestSchemaCommandsOnADatabase(t *testing.T) {
	databaseURL := testdatabase.Scratch(t, "go_schema_cli")
	environment := map[string]string{"DATABASE_URL": plainText(t, databaseURL)}
	messages := readPlanMessages(t)
	current := fmt.Sprint(schema.CurrentVersion())
	installed := strings.ReplaceAll(messages["installed"], "{currentVersion}", current)
	alreadyCurrent := strings.ReplaceAll(messages["alreadyCurrent"], "{currentVersion}", current)

	runCommand(t, environment, "migrate").expect(t, outcome{code: failureExitCode,
		stderr: "Error: " + messages["migrateNotInstalled"] + "\nCause: relation \"workhorse.schema_version\" does not exist (SQLSTATE 42P01)\n"})
	runCommand(t, environment, "install").expect(t, outcome{stdout: installed + "\n"})
	runCommand(t, environment, "migrate").expect(t, outcome{stdout: alreadyCurrent + "\n"})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	connection, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = connection.Close(context.Background()) }()
	script := func(sql string) {
		t.Helper()
		if _, err := connection.PgConn().Exec(ctx, sql).ReadAll(); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}

	// A failed non-transactional step names the step on the first line, and its cause below.
	script("DROP INDEX workhorse.task_runtime_active_queue_shard_idx")
	script("DELETE FROM workhorse.schema_migration WHERE version = 101")
	script("UPDATE workhorse.schema_version SET version = 100")
	// Two active leases on one shard make a unique build fail, and leave an invalid index.
	script(`INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts)
SELECT md5('schema-runner' || i)::uuid, 'schema-runner', 'index.step', '{}', 3
  FROM generate_series(1, 2) AS series(i)`)
	script(`INSERT INTO workhorse.task_runtime(
  task_id, queue_name, state, run_at, current_attempt, fence_token, worker_id,
  acquired_at, heartbeat_at, expires_at, attempt_started_at, admission_shard
)
SELECT md5('schema-runner' || i)::uuid, 'schema-runner', 'active', clock_timestamp(), 1, 1,
       'index-worker', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour',
       clock_timestamp(), 2
  FROM generate_series(1, 2) AS series(i)`)
	if _, err := connection.PgConn().Exec(ctx, "CREATE UNIQUE INDEX CONCURRENTLY task_runtime_active_queue_shard_idx ON workhorse.task_runtime (queue_name, admission_shard) WHERE state = 'active'").ReadAll(); err == nil {
		t.Fatal("the unique index build succeeded, so the step has no invalid index to find")
	}
	failed := runCommand(t, environment, "migrate")
	first, rest, _ := strings.Cut(failed.stderr, "\n")
	if failed.code != failureExitCode || failed.stdout != "" ||
		first != "Error: Workhorse migration 0102-index-the-active-leases-of-each-admission-shard.sql failed part-way and rolled nothing back; the schema is still at its starting version and the body reruns from the beginning" ||
		!strings.HasPrefix(rest, "Cause: ") || !strings.Contains(rest, "DROP INDEX CONCURRENTLY IF EXISTS workhorse.task_runtime_active_queue_shard_idx") {
		t.Fatalf("failed step: exit %d, stdout %q, stderr %q", failed.code, failed.stdout, failed.stderr)
	}
	// The conformance test covers the rerun. Here a new installation follows.
	script("DROP SCHEMA workhorse CASCADE")
	runCommand(t, environment, "install").expect(t, outcome{stdout: installed + "\n"})

	// A refusal of install names no cause.
	script("UPDATE workhorse.schema_version SET version = 100")
	runCommand(t, environment, "install").expect(t, outcome{code: failureExitCode,
		stderr: "Error: " + strings.ReplaceAll(messages["installNotClean"], "{currentVersion}", current) + "\n"})
	script("UPDATE workhorse.schema_version SET version = " + current)

	// A schema that stops before the contract step reports the stop, and exits 0.
	script("DROP SCHEMA workhorse CASCADE")
	release, err := os.ReadFile(filepath.Join(repositoryRoot, "sql", "releases", "0024.sql"))
	if err != nil {
		t.Fatal(err)
	}
	script(string(release))
	runCommand(t, environment, "migrate").expect(t, outcome{stdout: "Workhorse schema v24 applied no step. Stopped before 0025-add-a-fast-task-tier.sql: a contract step retires SQL protocol v1, v2, v3, v4; run \"workhorse schema contract\" when the fleet has moved.\n"})
}
