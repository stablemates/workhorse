package schema

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/stablemates/workhorse/go/internal/refusingserver"
	"github.com/stablemates/workhorse/go/internal/testdatabase"
)

// connectionFailures runs Install and Migrate on databaseURL, and gives their errors. Each one must
// be a *ConnectionError.
func connectionFailures(t *testing.T, databaseURL string) []*ConnectionError {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	installErr := Install(ctx, databaseURL)
	_, migrateErr := Migrate(ctx, databaseURL, MigrateOptions{})
	var failures []*ConnectionError
	for _, err := range []error{installErr, migrateErr} {
		var failure *ConnectionError
		if !errors.As(err, &failure) {
			t.Fatalf("got %T %v, want a *ConnectionError", err, err)
		}
		failures = append(failures, failure)
	}
	return failures
}

// formatVerbs lists each verb that a test applies to an error.
var formatVerbs = []string{"%v", "%+v", "%#v", "%s", "%q", "%#q", "%x", "%X", "% x", "%d", "%10.4s", "%T"}

// assertNoMarker checks that no format verb, no wrapper, and no Unwrap chain writes the marker. It
// formats the pointer, a copy of the value, a struct that holds the value, and fmt.Errorf wrappers.
func assertNoMarker(t *testing.T, failure *ConnectionError, marker string) {
	t.Helper()
	copied := *failure
	holder := struct {
		Failure ConnectionError
		private ConnectionError
	}{copied, copied}
	subjects := []any{
		failure, copied, &copied, holder, &holder,
		fmt.Errorf("deploy: %w", failure), fmt.Errorf("deploy: %w", copied),
		fmt.Errorf("outer: %w", fmt.Errorf("deploy: %w", failure)),
		[]any{failure, copied},
	}
	texts := []string{failure.Error(), copied.Error()}
	for _, subject := range subjects {
		for _, verb := range formatVerbs {
			texts = append(texts, fmt.Sprintf(verb, subject))
		}
		if err, ok := subject.(error); ok {
			for current := err; current != nil; current = errors.Unwrap(current) {
				texts = append(texts, current.Error(), fmt.Sprintf("%+v", current))
			}
		}
	}
	hexMarker := fmt.Sprintf("%x", marker)
	for _, text := range texts {
		compact := strings.ToLower(strings.ReplaceAll(text, " ", ""))
		if strings.Contains(text, marker) || strings.Contains(compact, hexMarker) {
			t.Fatalf("the error text holds the marker: %q", text)
		}
	}
	if errors.Unwrap(failure) != nil {
		t.Fatal("ConnectionError unwraps to the driver error")
	}
	want := "schema.ConnectionError{" + fmt.Sprintf("%q", failure.Error()) + "}"
	for _, subject := range []any{failure, copied} {
		if got := fmt.Sprintf("%#v", subject); got != want {
			t.Fatalf("%%#v = %s, want %s", got, want)
		}
		for _, verb := range []string{"%v", "%+v", "%s"} {
			if got := fmt.Sprintf(verb, subject); got != failure.Error() {
				t.Fatalf("%s = %q, want %q", verb, got, failure.Error())
			}
		}
		if got, want := fmt.Sprintf("%q", subject), fmt.Sprintf("%q", failure.Error()); got != want {
			t.Fatalf("%%q = %s, want %s", got, want)
		}
	}
	if copied.DriverError() != failure.DriverError() {
		t.Fatal("a copy of ConnectionError has another driver error")
	}
	// The driver error is still there for a caller that needs it.
	if failure.DriverError() == nil {
		t.Fatal("ConnectionError has no driver error")
	}
}

// No failure to open a connection writes the URL or its password. Each URL holds the marker in its
// password, and some also in another setting that pgx refuses.
func TestConnectionFailuresHoldNoPassword(t *testing.T) {
	const marker = "Mk7zQ9marker"
	const invalid = "Could not connect to PostgreSQL: the database URL is not valid."
	for _, testCase := range []struct {
		name string
		url  string
		want string
	}{
		{"bad percent escape", "postgres://workhorse:" + marker + "%zz@127.0.0.1:1/db", invalid},
		{"missing slash", "postgres:/workhorse:" + marker + "@127.0.0.1:1/db", invalid},
		{"port out of range", "postgres://workhorse:" + marker + "@127.0.0.1:99999/db", invalid},
		{"port not a number", "postgres://workhorse:" + marker + "@127.0.0.1:abc/db", invalid},
		{"password in the place of the port", "postgres://workhorse:" + marker + "/db", invalid},
		{"open bracket", "postgres://workhorse:" + marker + "@[::1/db", invalid},
		{"bad sslmode", "postgres://workhorse:" + marker + "@127.0.0.1:1/db?sslmode=" + marker, invalid},
		{"bad pgx setting", "postgres://workhorse:" + marker + "@127.0.0.1:1/db?statement_cache_capacity=" + marker, invalid},
		{"keyword form", "host=127.0.0.1 password=" + marker + " port=abc", invalid},
		{"nothing listens", "postgres://workhorse:" + marker + "@127.0.0.1:1/db", "Could not reach PostgreSQL at 127.0.0.1:1 (ECONNREFUSED)."},
		{"no socket file", "host=/nonexistent-" + marker + " password=" + marker, "Could not reach PostgreSQL (ENOENT)."},
		// The resolver gives ENOTFOUND or EAI_AGAIN, so the test checks only the start.
		{"unknown host", "postgres://workhorse:" + marker + "@" + strings.ToLower(marker) + ".invalid:5432/db", "Could not reach PostgreSQL ("},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			for _, failure := range connectionFailures(t, testCase.url) {
				if !strings.HasPrefix(failure.Error(), testCase.want) {
					t.Fatalf("got %q, want %q", failure.Error(), testCase.want)
				}
				assertNoMarker(t, failure, marker)
			}
		})
	}
}

// A zone of an IPv6 address comes from the URL, so the sentence never holds it. The address is
// written as the Python SDK writes it, with no brackets.
func TestConnectionSentenceHoldsNoZone(t *testing.T) {
	const marker = "zoneMk7zQ9marker"
	databaseURL := "postgres://workhorse:password@[::1%25" + marker + "]:1/db"
	for _, failure := range connectionFailures(t, databaseURL) {
		assertNoMarker(t, failure, marker)
		if !strings.Contains(failure.DriverError().Error(), marker) {
			t.Fatalf("the driver error does not hold the zone: %v", failure.DriverError())
		}
		// A host with no IPv6 loopback address gives another socket error.
		if ipv6Loopback(t) {
			if want := "Could not reach PostgreSQL at ::1:1 (ECONNREFUSED)."; failure.Error() != want {
				t.Fatalf("got %q, want %q", failure.Error(), want)
			}
		}
	}
}

// ipv6Loopback reports whether this host can listen on the IPv6 loopback address.
func ipv6Loopback(t *testing.T) bool {
	t.Helper()
	listener, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		return false
	}
	_ = listener.Close()
	return true
}

func TestTCPAddressHoldsNoZone(t *testing.T) {
	const marker = "zoneMk7zQ9marker"
	for _, testCase := range []struct {
		address *net.TCPAddr
		want    string
	}{
		{&net.TCPAddr{IP: net.ParseIP("::1"), Port: 5432, Zone: marker}, " at ::1:5432"},
		{&net.TCPAddr{IP: net.ParseIP("fe80::1"), Port: 1, Zone: marker}, " at fe80::1:1"},
		{&net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 5432}, " at 127.0.0.1:5432"},
		{&net.TCPAddr{Port: 5432, Zone: marker}, ""},
	} {
		err := fmt.Errorf("dial: %w", &net.OpError{Op: "dial", Net: "tcp", Addr: testCase.address, Err: syscall.ECONNREFUSED})
		if got := tcpAddressOf(err, syscall.ECONNREFUSED); got != testCase.want {
			t.Errorf("%#v: got %q, want %q", testCase.address, got, testCase.want)
		}
	}
}

// pgx joins the errors of each host. The sentence names the address of the attempt that was
// refused, not the address of an attempt with another socket error.
func TestRefusedAddressComesFromTheRefusedAttempt(t *testing.T) {
	reset := &net.OpError{Op: "read", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.2"), Port: 5432}, Err: syscall.ECONNRESET}
	refused := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.3"), Port: 5433}, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
	for _, err := range []error{
		errors.Join(reset, refused),
		errors.Join(fmt.Errorf("first host: %w", reset), fmt.Errorf("second host: %w", refused)),
		fmt.Errorf("connect: %w", errors.Join(errors.Join(reset), refused)),
	} {
		if got, want := describeConnectionFailure(err), "Could not reach PostgreSQL at 127.0.0.3:5433 (ECONNREFUSED)."; got != want {
			t.Errorf("%v: got %q, want %q", err, got, want)
		}
	}
}

// If two hosts refuse the connection, the sentence names the first of them. The Python SDK names
// the last of them, and go/CHANGELOG.md records the difference.
func TestTwoRefusedHostsNameTheFirstHost(t *testing.T) {
	first := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.2"), Port: 1}, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
	second := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.3"), Port: 1}, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
	if got, want := describeConnectionFailure(errors.Join(first, second)), "Could not reach PostgreSQL at 127.0.0.2:1 (ECONNREFUSED)."; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// The first host resets the connection and the second host refuses it. The sentence names the
// second host, as the Python SDK does.
func TestMultiHostFailureNamesTheRefusedHost(t *testing.T) {
	const marker = "Mk7zQ9marker"
	host, port, err := net.SplitHostPort(refusingserver.StartResetting(t))
	if err != nil {
		t.Fatal(err)
	}
	databaseURL := "host=" + host + "," + host + " port=" + port + ",1 user=workhorse password=" + marker + " dbname=db sslmode=disable"
	for _, failure := range connectionFailures(t, databaseURL) {
		if want := "Could not reach PostgreSQL at " + host + ":1 (ECONNREFUSED)."; failure.Error() != want {
			t.Fatalf("got %q, want %q", failure.Error(), want)
		}
		if !errors.Is(failure.DriverError(), syscall.ECONNRESET) {
			t.Fatalf("the first host gave no ECONNRESET, so the test proves nothing")
		}
		assertNoMarker(t, failure, marker)
	}
}

// A server that accepts the connection and never answers gives ETIMEDOUT at connect_timeout, as
// the Python SDK does.
func TestConnectTimeoutIsETIMEDOUT(t *testing.T) {
	const marker = "Mk7zQ9marker"
	address := refusingserver.StartSilent(t)
	started := time.Now()
	for _, failure := range connectionFailures(t, "postgres://workhorse:"+marker+"@"+address+"/db?connect_timeout=1") {
		if want := "Could not reach PostgreSQL (ETIMEDOUT)."; failure.Error() != want {
			t.Fatalf("got %q, want %q", failure.Error(), want)
		}
		assertNoMarker(t, failure, marker)
	}
	// Install and Migrate each wait for one connect_timeout of 1 second.
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Fatalf("the two runs took %v, want about 2 seconds", elapsed)
	}
}

func TestDescribeConnectionFailureOfADeadline(t *testing.T) {
	for _, err := range []error{
		fmt.Errorf("connect: %w", context.DeadlineExceeded),
		&net.OpError{Op: "read", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 1}, Err: os.ErrDeadlineExceeded},
		&net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 1}, Err: syscall.ETIMEDOUT},
	} {
		if got, want := describeConnectionFailure(err), "Could not reach PostgreSQL (ETIMEDOUT)."; got != want {
			t.Errorf("%v: got %q, want %q", err, got, want)
		}
	}
	if got, want := describeConnectionFailure(context.Canceled), "Could not connect to PostgreSQL."; got != want {
		t.Errorf("cancelled: got %q, want %q", got, want)
	}
}

// A wrong password gives the sentence of SQLSTATE 28P01. The sentence names no user.
func TestWrongPasswordIsAFixedSentence(t *testing.T) {
	const marker = "Mk7zQ9marker"
	// The host and the port go in query parameters, so a Unix socket of DATABASE_URL_TEST stays.
	wrong := testdatabase.PasswordURL(t, marker)
	for _, failure := range connectionFailures(t, wrong) {
		if want := "PostgreSQL refused the connection: password authentication failed (28P01)."; failure.Error() != want {
			t.Fatalf("got %q, want %q", failure.Error(), want)
		}
		assertNoMarker(t, failure, marker)
		var driverError *pgconn.PgError
		if !errors.As(failure.DriverError(), &driverError) || driverError.Code != "28P01" {
			t.Fatalf("the driver error is %v, want SQLSTATE 28P01", failure.DriverError())
		}
	}
}

// A server or a proxy can quote the password in the message of its startup error. The error of the
// run gives only the fixed sentence of the SQLSTATE.
func TestStartupErrorOfTheServerIsAFixedSentence(t *testing.T) {
	const marker = "pw-startup-91c3-marker"
	for _, testCase := range []struct {
		sqlstate string
		want     string
	}{
		{"28P01", "PostgreSQL refused the connection: password authentication failed (28P01)."},
		{"57P03", "Could not connect to PostgreSQL."},
		{"XX000", "Could not connect to PostgreSQL."},
		{"ZZ999", "Could not connect to PostgreSQL."},
		{"", "Could not connect to PostgreSQL."},
	} {
		t.Run("sqlstate "+testCase.sqlstate, func(t *testing.T) {
			address := refusingserver.Start(t, testCase.sqlstate, marker)
			for _, failure := range connectionFailures(t, "postgres://workhorse:"+marker+"@"+address+"/db") {
				if failure.Error() != testCase.want {
					t.Fatalf("got %q, want %q", failure.Error(), testCase.want)
				}
				assertNoMarker(t, failure, marker)
				// The marker is in the driver error, so the stub did quote the password.
				if !strings.Contains(failure.DriverError().Error(), marker) {
					t.Fatalf("the stub did not quote the marker: %v", failure.DriverError())
				}
			}
		})
	}
}

func TestStartupRefusalSentences(t *testing.T) {
	for _, testCase := range []struct {
		code, message, want string
	}{
		{"3D000", `database "secret" does not exist`, "PostgreSQL refused the connection: the database does not exist (3D000)."},
		{"28000", `role "secret" does not exist`, "PostgreSQL refused the connection: the role does not exist (28000)."},
		{"28000", `no pg_hba.conf entry for host "1.2.3.4", user "secret"`, "PostgreSQL refused the connection: no pg_hba.conf entry allows the connection (28000)."},
		{"28000", "secret", "Could not connect to PostgreSQL."},
		{"08006", "secret", "Could not connect to PostgreSQL."},
	} {
		if got := startupRefusal(&pgconn.PgError{Code: testCase.code, Message: testCase.message}); got != testCase.want {
			t.Errorf("%s %q: got %q, want %q", testCase.code, testCase.message, got, testCase.want)
		}
	}
}
