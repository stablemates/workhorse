package schema

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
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

// directTLSURL gives a URL for the direct TLS stub with sslnegotiation=direct and sslmode. A mode
// that verifies the certificate gets root as sslrootcert.
func directTLSURL(address, password, sslmode, root string) string {
	query := url.Values{"sslnegotiation": {"direct"}, "sslmode": {sslmode}}
	if sslmode != "require" {
		query.Set("sslrootcert", root)
	}
	return (&url.URL{
		Scheme:   "postgres",
		User:     url.UserPassword("workhorse", password),
		Host:     address,
		Path:     "/db",
		RawQuery: query.Encode(),
	}).String()
}

// assertDirectHellos checks that the stub got a direct TLS start and that each ClientHello offered
// the postgresql ALPN protocol. Else the test proves nothing.
func assertDirectHellos(t *testing.T, stub *refusingserver.DirectTLS) {
	t.Helper()
	hellos := stub.Hellos()
	if len(hellos) == 0 {
		t.Fatal("the stub got no ClientHello, so the client did not start TLS directly")
	}
	for _, offered := range hellos {
		if !slices.Equal(offered, []string{"postgresql"}) {
			t.Fatalf("the ClientHello offered the ALPN protocols %q, want [postgresql]", offered)
		}
	}
}

// With sslnegotiation=direct, a server that selects no ALPN protocol can be a TLS server of another
// protocol. Install and Migrate refuse it before they send the startup message, as libpq and the
// Rust runner do. The startup message holds the user name and the database.
func TestDirectTLSRefusesAServerThatSelectsNoALPN(t *testing.T) {
	const marker = "Mk7zQ9alpnmarker"
	for _, sslmode := range []string{"require", "verify-ca", "verify-full"} {
		t.Run(sslmode, func(t *testing.T) {
			stub := refusingserver.StartDirectTLS(t, false, "28P01", marker)
			databaseURL := directTLSURL(stub.Address, marker, sslmode, stub.RootCertificate)
			for _, failure := range connectionFailures(t, databaseURL) {
				if failure.Error() != noPostgresqlALPNSentence {
					t.Fatalf("got %q, want %q", failure.Error(), noPostgresqlALPNSentence)
				}
				assertNoMarker(t, failure, marker)
				if !errors.Is(failure.DriverError(), errNoPostgresqlALPN) {
					t.Fatalf("the driver error is %v, want the ALPN refusal", failure.DriverError())
				}
			}
			assertDirectHellos(t, stub)
			if count := stub.StartupBytes(); count != 0 {
				t.Fatalf("the stub read %d bytes of a startup message, want 0", count)
			}
		})
	}
}

// A server that selects the postgresql ALPN protocol gets the startup message. Its startup error
// then gives the sentence of its SQLSTATE.
func TestDirectTLSAcceptsAServerThatSelectsPostgresql(t *testing.T) {
	const marker = "Mk7zQ9alpnmarker"
	for _, sslmode := range []string{"require", "verify-ca", "verify-full"} {
		t.Run(sslmode, func(t *testing.T) {
			stub := refusingserver.StartDirectTLS(t, true, "28P01", marker)
			databaseURL := directTLSURL(stub.Address, marker, sslmode, stub.RootCertificate)
			for _, failure := range connectionFailures(t, databaseURL) {
				if want := "PostgreSQL refused the connection: password authentication failed (28P01)."; failure.Error() != want {
					t.Fatalf("got %q, want %q", failure.Error(), want)
				}
				assertNoMarker(t, failure, marker)
			}
			assertDirectHellos(t, stub)
			if stub.StartupBytes() == 0 {
				t.Fatal("the stub read no startup message")
			}
		})
	}
}

// A certificate that does not verify fails before the ALPN check, so the sentence is not the ALPN
// sentence. The client sends no startup message.
func TestDirectTLSChecksTheCertificateFirst(t *testing.T) {
	const marker = "Mk7zQ9alpnmarker"
	stub := refusingserver.StartDirectTLS(t, false, "28P01", marker)
	other := refusingserver.StartDirectTLS(t, false, "28P01", marker)
	for _, sslmode := range []string{"verify-ca", "verify-full"} {
		databaseURL := directTLSURL(stub.Address, marker, sslmode, other.RootCertificate)
		for _, failure := range connectionFailures(t, databaseURL) {
			if failure.Error() == noPostgresqlALPNSentence {
				t.Fatalf("%s: got the ALPN sentence for a certificate that does not verify", sslmode)
			}
			assertNoMarker(t, failure, marker)
		}
	}
	if count := stub.StartupBytes(); count != 0 {
		t.Fatalf("the stub read %d bytes of a startup message, want 0", count)
	}
}

// A direct TLS URL with an sslmode that can start without TLS is refused before any connection, as
// libpq refuses it. sslmode=prefer with a direct start keeps no attempt without TLS.
func TestDirectTLSRefusesAModeThatCanStartInPlainText(t *testing.T) {
	const marker = "Mk7zQ9alpnmarker"
	stub := refusingserver.Start(t, "28P01", marker)
	host, port, _ := net.SplitHostPort(stub)
	for _, sslmode := range []string{"allow", "disable"} {
		databaseURL := "host=" + host + " port=" + port + " user=workhorse password=" + marker +
			" dbname=db sslnegotiation=direct sslmode=" + sslmode
		for _, failure := range connectionFailures(t, databaseURL) {
			if got := failure.Error(); got != weakDirectSSLModeSentence {
				t.Fatalf("sslmode=%s: got %q, want %q", sslmode, got, weakDirectSSLModeSentence)
			}
			assertNoMarker(t, failure, marker)
		}
	}
	for _, sslmode := range []string{"", "prefer", "require"} {
		keyValues := "host=" + host + " port=" + port + " user=workhorse dbname=db sslnegotiation=direct"
		if sslmode != "" {
			keyValues += " sslmode=" + sslmode
		}
		config, err := pgx.ParseConfig(keyValues)
		if err != nil {
			t.Fatal(err)
		}
		if plaintextDirectStart(&config.Config) {
			t.Fatalf("sslmode=%q: refused a direct start that keeps TLS on each attempt", sslmode)
		}
	}
	// A Unix socket uses no TLS in each sslmode. It is not a start without TLS, as the host and as
	// a fallback.
	for _, keyValues := range []string{
		"host=/var/run/postgresql user=workhorse dbname=db sslnegotiation=direct sslmode=require",
		"host=/var/run/postgresql user=workhorse dbname=db sslnegotiation=direct sslmode=verify-full",
		"host=" + host + ",/var/run/postgresql port=" + port + ",5432 user=workhorse dbname=db sslnegotiation=direct sslmode=require",
	} {
		config, err := pgx.ParseConfig(keyValues)
		if err != nil {
			t.Fatal(err)
		}
		if plaintextDirectStart(&config.Config) {
			t.Fatalf("%q: refused a Unix socket", keyValues)
		}
	}
}

// The first host selects no ALPN protocol and the second host refuses the password. The sentence
// is the refusal of the second host, because that host read the startup message.
func TestDirectTLSRefusalOfALaterHostComesFirst(t *testing.T) {
	const marker = "Mk7zQ9alpnmarker"
	first := refusingserver.StartDirectTLS(t, false, "28P01", marker)
	second := refusingserver.StartDirectTLS(t, true, "28P01", marker)
	firstHost, firstPort, _ := net.SplitHostPort(first.Address)
	secondHost, secondPort, _ := net.SplitHostPort(second.Address)
	databaseURL := "host=" + firstHost + "," + secondHost + " port=" + firstPort + "," + secondPort +
		" user=workhorse password=" + marker + " dbname=db sslmode=require sslnegotiation=direct"
	for _, failure := range connectionFailures(t, databaseURL) {
		if got, want := failure.Error(), "PostgreSQL refused the connection: password authentication failed (28P01)."; got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
		assertNoMarker(t, failure, marker)
	}
	if count := first.StartupBytes(); count != 0 {
		t.Fatalf("the first host read %d bytes of a startup message, want 0", count)
	}
}

// requirePostgresqlALPN changes the TLS configuration of each host of a direct TLS URL. It does not
// change a TLS configuration after an SSLRequest, because PostgreSQL 16 and earlier select no ALPN
// protocol.
func TestRequirePostgresqlALPNChangesOnlyDirectTLS(t *testing.T) {
	const hosts = "host=127.0.0.2,127.0.0.3,localhost port=1,2,3 user=workhorse dbname=db"
	for _, testCase := range []struct {
		settings string
		direct   bool
	}{
		{"sslmode=require", false},
		{"sslmode=prefer", false},
		{"sslmode=require sslnegotiation=postgres", false},
		{"sslmode=require sslnegotiation=direct", true},
		{"sslmode=prefer sslnegotiation=direct", true},
		{"sslmode=verify-full sslnegotiation=direct", true},
	} {
		config, err := pgx.ParseConfig(hosts + " " + testCase.settings)
		if err != nil {
			t.Fatal(err)
		}
		requirePostgresqlALPN(&config.Config)
		configs := []*tls.Config{config.TLSConfig}
		for _, fallback := range config.Fallbacks {
			configs = append(configs, fallback.TLSConfig)
		}
		if len(configs) < 3 {
			t.Fatalf("%s: got %d configurations, want one for each host", testCase.settings, len(configs))
		}
		for index, tlsConfig := range configs {
			if tlsConfig == nil {
				continue
			}
			if got := tlsConfig.VerifyConnection != nil; got != testCase.direct {
				t.Fatalf("%s: configuration %d has a VerifyConnection %v, want %v", testCase.settings, index, got, testCase.direct)
			}
			if !testCase.direct {
				continue
			}
			if err := tlsConfig.VerifyConnection(tls.ConnectionState{}); !errors.Is(err, errNoPostgresqlALPN) {
				t.Fatalf("%s: no protocol gave %v, want the ALPN refusal", testCase.settings, err)
			}
			if err := tlsConfig.VerifyConnection(tls.ConnectionState{NegotiatedProtocol: "http/1.1"}); !errors.Is(err, errNoPostgresqlALPN) {
				t.Fatalf("%s: http/1.1 gave %v, want the ALPN refusal", testCase.settings, err)
			}
			if err := tlsConfig.VerifyConnection(tls.ConnectionState{NegotiatedProtocol: "postgresql"}); err != nil {
				t.Fatalf("%s: postgresql gave %v, want no error", testCase.settings, err)
			}
		}
	}
}

// requirePostgresqlALPN keeps a VerifyConnection of the configuration and calls it first. It
// changes a configuration that two hosts share one time only.
func TestRequirePostgresqlALPNKeepsVerifyConnection(t *testing.T) {
	errPrevious := errors.New("previous check")
	calls := 0
	shared := &tls.Config{VerifyConnection: func(state tls.ConnectionState) error {
		calls++
		if state.ServerName == "refuse" {
			return errPrevious
		}
		return nil
	}}
	config := &pgconn.Config{
		SSLNegotiation: "direct",
		TLSConfig:      shared,
		Fallbacks:      []*pgconn.FallbackConfig{{TLSConfig: shared}, {TLSConfig: nil}},
	}
	requirePostgresqlALPN(config)
	if err := shared.VerifyConnection(tls.ConnectionState{ServerName: "refuse", NegotiatedProtocol: "postgresql"}); !errors.Is(err, errPrevious) {
		t.Fatalf("got %v, want the error of the previous check", err)
	}
	if err := shared.VerifyConnection(tls.ConnectionState{}); !errors.Is(err, errNoPostgresqlALPN) {
		t.Fatalf("got %v, want the ALPN refusal", err)
	}
	if err := shared.VerifyConnection(tls.ConnectionState{NegotiatedProtocol: "postgresql"}); err != nil {
		t.Fatalf("got %v, want no error", err)
	}
	if calls != 3 {
		t.Fatalf("the previous check ran %d times, want 3", calls)
	}
}

// unverifiedTLS follows the TLS configuration that pgx makes for each sslmode, and is false for a
// connection without TLS.
func TestUnverifiedTLSFollowsTheConfigurationOfPgx(t *testing.T) {
	root := refusingserver.StartTLSProxy(t, "127.0.0.1:1", true).RootCertificate
	client, server := net.Pipe()
	t.Cleanup(func() { _ = client.Close(); _ = server.Close() })
	encrypted := tls.Client(client, &tls.Config{InsecureSkipVerify: true})
	for _, testCase := range []struct {
		options    string
		unverified bool
	}{
		{"", true},
		{"sslmode=prefer", true},
		{"sslmode=allow", true},
		{"sslmode=require", true},
		{"sslmode=prefer&sslrootcert=" + url.QueryEscape(root), true},
		{"sslmode=require&sslrootcert=" + url.QueryEscape(root), false},
		{"sslmode=verify-ca&sslrootcert=" + url.QueryEscape(root), false},
		{"sslmode=verify-full&sslrootcert=" + url.QueryEscape(root), false},
		{"sslmode=verify-full", false},
	} {
		config, err := pgconn.ParseConfig("postgres://workhorse@127.0.0.1:5432/workhorse?" + testCase.options)
		if err != nil {
			t.Fatalf("%s: %v", testCase.options, err)
		}
		if got := unverifiedTLS(config, encrypted); got != testCase.unverified {
			t.Errorf("%s with TLS: got %v, want %v", testCase.options, got, testCase.unverified)
		}
		if unverifiedTLS(config, client) {
			t.Errorf("%s without TLS: got true", testCase.options)
		}
	}
}

// A database URL that is empty or holds only white space is refused before any connection. pgx
// would read it as a key/value string with no settings and take the database from PGHOST and
// PGPORT, here a stub that the URL does not name. A key/value string with settings still connects.
func TestBlankURLIsRefusedBeforeAnyConnection(t *testing.T) {
	const marker = "Mk7zQ9blankmarker"
	stub := refusingserver.Start(t, "28P01", marker)
	host, port, _ := net.SplitHostPort(stub)
	t.Setenv("PGHOST", host)
	t.Setenv("PGPORT", port)
	t.Setenv("PGUSER", "workhorse")
	t.Setenv("PGPASSWORD", marker)
	t.Setenv("PGDATABASE", "unselected")
	t.Setenv("PGSSLMODE", "disable")
	t.Setenv("PGSERVICE", "")
	t.Setenv("PGSERVICEFILE", "")
	for _, databaseURL := range []string{"", " ", "\t\n ", " "} {
		for _, failure := range connectionFailures(t, databaseURL) {
			if got := failure.Error(); got != emptyURLSentence {
				t.Fatalf("URL %q: got %q, want %q", databaseURL, got, emptyURLSentence)
			}
		}
	}
	refused := "PostgreSQL refused the connection: password authentication failed (28P01)."
	for _, failure := range connectionFailures(t, " host="+host+" port="+port+" dbname=named ") {
		if got := failure.Error(); got != refused {
			t.Fatalf("key/value URL: got %q, want %q", got, refused)
		}
		assertNoMarker(t, failure, marker)
	}
}

// An sslnegotiation value that is not postgres or direct is refused before any connection, as
// libpq refuses it. The sentence does not quote the value. postgres and an empty value still
// connect.
func TestInvalidSSLNegotiationIsRefusedBeforeAnyConnection(t *testing.T) {
	const marker = "Mk7zQ9negmarker"
	stub := refusingserver.Start(t, "28P01", marker)
	host, port, _ := net.SplitHostPort(stub)
	base := "host=" + host + " port=" + port + " user=workhorse password=" + marker + " dbname=db sslmode=disable"
	for _, value := range []string{"dircet" + marker, "Direct", "none"} {
		for _, failure := range connectionFailures(t, base+" sslnegotiation="+value) {
			if got := failure.Error(); got != invalidSSLNegotiationSentence {
				t.Fatalf("sslnegotiation=%s: got %q, want %q", value, got, invalidSSLNegotiationSentence)
			}
			assertNoMarker(t, failure, marker)
			assertNoMarker(t, failure, "dircet")
		}
	}
	refused := "PostgreSQL refused the connection: password authentication failed (28P01)."
	for _, suffix := range []string{"", " sslnegotiation=postgres"} {
		for _, failure := range connectionFailures(t, base+suffix) {
			if got := failure.Error(); got != refused {
				t.Fatalf("%q: got %q, want %q", suffix, got, refused)
			}
		}
	}
}

// pgx sends hostaddr to the server as a startup setting and does not dial it. Thus a URL with
// hostaddr is refused before any connection, in the URL form and in the key/value form.
func TestHostaddrIsRefusedBeforeAnyConnection(t *testing.T) {
	const marker = "Mk7zQ9hostaddrmarker"
	stub := refusingserver.Start(t, "28P01", marker)
	host, port, _ := net.SplitHostPort(stub)
	for _, databaseURL := range []string{
		"postgres://workhorse:" + marker + "@localhost:" + port + "/db?sslmode=disable&hostaddr=" + host,
		"host=localhost hostaddr=" + host + " port=" + port + " user=workhorse password=" + marker + " dbname=db sslmode=disable",
	} {
		for _, failure := range connectionFailures(t, databaseURL) {
			if got := failure.Error(); got != hostaddrSentence {
				t.Fatalf("got %q, want %q", got, hostaddrSentence)
			}
			assertNoMarker(t, failure, marker)
		}
	}
}
