package schema

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strconv"
	"strings"
	"syscall"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/stablemates/workhorse/go/internal/schematls"
)

// ConnectionError is a connection that [Install] or [Migrate] could not open from a database URL.
//
// Error returns a fixed sentence. The sentence holds no text of the URL, of pgx, or of the server.
// It holds only a socket error code, a SQLSTATE, and a numeric address and port. The text of pgx
// can quote parts of the URL, and a malformed URL can put the password in such a part. A server or
// a proxy can also put the password into the message of its startup error. Thus ConnectionError has
// no Unwrap method, and no format verb of package fmt writes the driver error. This is also true
// for a copy of the value: each verb gives the sentence, and %#v gives the type and the sentence.
//
// SchemaConnectionError of the Python SDK uses the same sentences. Go selects the sentence of a
// startup error of the server by its SQLSTATE. psycopg gives no SQLSTATE for a startup error, so
// the Python SDK selects the sentence by the text of libpq, and the two can differ.
//
// [ConnectionError.DriverError] gives the error of pgx for a caller that must examine it, for
// example with errors.As and *pgconn.PgError. Do not log or print that error.
type ConnectionError struct {
	message string
	// driver gives the error of pgx. A function keeps the error out of the reach of package fmt,
	// which prints the fields of a struct value through reflection.
	driver func() error
}

// newConnectionError gives a *ConnectionError with the sentence and the error of pgx.
func newConnectionError(message string, driver error) *ConnectionError {
	return &ConnectionError{message: message, driver: func() error { return driver }}
}

// Error returns the fixed sentence, for example "Could not connect to PostgreSQL.".
func (err ConnectionError) Error() string { return err.message }

// GoString returns the type and the sentence, without the driver error.
func (err ConnectionError) GoString() string {
	return "schema.ConnectionError{" + strconv.Quote(err.message) + "}"
}

// Format writes the sentence for each verb, and the type and the sentence for %#v. It never writes
// the driver error, for the pointer and for a copy of the value.
func (err ConnectionError) Format(state fmt.State, verb rune) {
	if verb == 'v' && state.Flag('#') {
		_, _ = io.WriteString(state, err.GoString())
		return
	}
	_, _ = fmt.Fprintf(state, fmt.FormatString(state, verb), err.message)
}

// DriverError returns the error of pgx under the failure. Its text can quote the database URL and
// its password, so do not log or print it.
func (err ConnectionError) DriverError() error {
	if err.driver == nil {
		return nil
	}
	return err.driver()
}

// invalidURLSentence is the sentence for a database URL that pgx cannot read.
const invalidURLSentence = "Could not connect to PostgreSQL: the database URL is not valid."

// connectFailedSentence is the sentence for each other failure, also for a startup error of the
// server with a SQLSTATE that has no sentence of its own.
const connectFailedSentence = "Could not connect to PostgreSQL."

// unreachableErrors lists the socket failures, with the name that Node.js gives each one.
var unreachableErrors = []struct {
	errno syscall.Errno
	code  string
}{
	{syscall.ECONNREFUSED, "ECONNREFUSED"},
	{syscall.ECONNRESET, "ECONNRESET"},
	{syscall.EHOSTUNREACH, "EHOSTUNREACH"},
	{syscall.ENETUNREACH, "ENETUNREACH"},
	{syscall.EPIPE, "EPIPE"},
	{syscall.ETIMEDOUT, "ETIMEDOUT"},
	{syscall.ENOENT, "ENOENT"},
}

// The server messages of SQLSTATE 28000 that have a sentence. The sentence names no role, because
// a malformed URL can put the password in the place of the user name.
var (
	missingRoleMessage = regexp.MustCompile(`role "[^"]*" does not exist`)
	noHBAEntryMessage  = regexp.MustCompile(`no pg_hba\.conf entry`)
)

// startupRefusal gives the sentence for a startup error of the server, chosen by its SQLSTATE. The
// message of the server never goes into the sentence.
func startupRefusal(driverError *pgconn.PgError) string {
	switch driverError.Code {
	case "28P01":
		return "PostgreSQL refused the connection: password authentication failed (28P01)."
	case "3D000":
		return "PostgreSQL refused the connection: the database does not exist (3D000)."
	case "28000":
		switch {
		case missingRoleMessage.MatchString(driverError.Message):
			return "PostgreSQL refused the connection: the role does not exist (28000)."
		case noHBAEntryMessage.MatchString(driverError.Message):
			return "PostgreSQL refused the connection: no pg_hba.conf entry allows the connection (28000)."
		}
	}
	return connectFailedSentence
}

// postgresqlALPN is the ALPN protocol of PostgreSQL. With sslnegotiation=direct, pgx offers it.
const postgresqlALPN = "postgresql"

// noPostgresqlALPNSentence is the sentence for a direct TLS connection whose server did not select
// the postgresql ALPN protocol. The Rust runner gives the same sentence.
const noPostgresqlALPNSentence = "With sslnegotiation=direct, the server must select the postgresql ALPN protocol in the TLS handshake. The server did not select it."

// noPostgresqlALPNError is the error of the TLS handshake for a server that did not select the
// postgresql ALPN protocol after a direct TLS start. Its text is the sentence.
type noPostgresqlALPNError struct{}

func (noPostgresqlALPNError) Error() string { return noPostgresqlALPNSentence }

// errNoPostgresqlALPN is the value that errors.Is matches.
var errNoPostgresqlALPN error = noPostgresqlALPNError{}

// weakDirectSSLModeSentence refuses sslnegotiation=direct with an sslmode that can start without
// TLS. libpq refuses the same URL, because the startup message would go to the server in plain text
// and the ALPN check would not apply.
const weakDirectSSLModeSentence = "With sslnegotiation=direct, sslmode must be require, verify-ca or verify-full."

// weakDirectSSLModeError is the driver error of that refusal. Its text is the sentence.
type weakDirectSSLModeError struct{}

func (weakDirectSSLModeError) Error() string { return weakDirectSSLModeSentence }

// errWeakDirectSSLMode is the value that errors.Is matches.
var errWeakDirectSSLMode error = weakDirectSSLModeError{}

// plaintextDirectStart reports a direct TLS URL with a host attempt that has no TLS. pgx gives
// sslmode=allow and sslmode=disable such an attempt. With sslmode=prefer and a direct start, pgx
// keeps no attempt without TLS.
//
// pgx gives a Unix socket no TLS configuration in each sslmode, and a Unix socket uses no TLS, so a
// Unix socket host is not a start without TLS.
func plaintextDirectStart(config *pgconn.Config) bool {
	if config.SSLNegotiation != "direct" {
		return false
	}
	if config.TLSConfig == nil && !unixSocketHost(config.Host) {
		return true
	}
	for _, fallback := range config.Fallbacks {
		if fallback.TLSConfig == nil && !unixSocketHost(fallback.Host) {
			return true
		}
	}
	return false
}

// unixSocketHost reports a host that pgx reaches through a Unix socket: a directory path.
func unixSocketHost(host string) bool {
	return strings.HasPrefix(host, "/")
}

// requirePostgresqlALPN makes each TLS configuration of a direct TLS start refuse a server that
// does not select the postgresql ALPN protocol. A direct TLS start is sslnegotiation=direct: the
// client starts TLS with no SSLRequest. A server that selects no protocol can be a TLS server of
// another protocol, so libpq refuses it, and the Rust runner refuses it too. pgx offers the
// protocol but does not check the answer.
//
// The check is in VerifyConnection, so the handshake fails before pgx writes the startup message,
// which holds the user name and the database. The cancel request of a connection uses the same
// TLS configuration, so the check applies to it too. The function changes each configuration in
// place, because pgx finds the client certificate of a configuration by its pointer. It keeps a
// VerifyConnection of the configuration and calls it first. pgx does verify-ca in
// VerifyPeerCertificate, which crypto/tls calls before VerifyConnection.
//
// After an SSLRequest, the server is PostgreSQL. PostgreSQL 16 and earlier select no protocol, so
// as libpq, the runner does not check the protocol then.
func requirePostgresqlALPN(config *pgconn.Config) {
	if config.SSLNegotiation != "direct" {
		return
	}
	changed := make(map[*tls.Config]bool)
	require := func(tlsConfig *tls.Config) {
		if tlsConfig == nil || changed[tlsConfig] {
			return
		}
		changed[tlsConfig] = true
		previous := tlsConfig.VerifyConnection
		tlsConfig.VerifyConnection = func(state tls.ConnectionState) error {
			if previous != nil {
				if err := previous(state); err != nil {
					return err
				}
			}
			if state.NegotiatedProtocol != postgresqlALPN {
				return errNoPostgresqlALPN
			}
			return nil
		}
	}
	require(config.TLSConfig)
	for _, fallback := range config.Fallbacks {
		require(fallback.TLSConfig)
	}
}

// describeConnectionFailure gives the fixed sentence for a connection that pgx could not open.
func describeConnectionFailure(err error) string {
	var parseError *pgconn.ParseConfigError
	if errors.As(err, &parseError) {
		return invalidURLSentence
	}
	// pgx joins the errors of all hosts. A refusal of a later host that read the startup message
	// tells more than an earlier host without ALPN, so the refusal comes first.
	var driverError *pgconn.PgError
	if errors.As(err, &driverError) {
		return startupRefusal(driverError)
	}
	if errors.Is(err, errNoPostgresqlALPN) {
		return noPostgresqlALPNSentence
	}
	for _, candidate := range unreachableErrors {
		if errors.Is(err, candidate.errno) {
			// As in the Python SDK, only a refused connection names the address.
			at := ""
			if candidate.errno == syscall.ECONNREFUSED {
				at = tcpAddressOf(err, candidate.errno)
			}
			return "Could not reach PostgreSQL" + at + " (" + candidate.code + ")."
		}
	}
	if timedOut(err) {
		return "Could not reach PostgreSQL (ETIMEDOUT)."
	}
	var dnsError *net.DNSError
	if errors.As(err, &dnsError) {
		if dnsError.IsNotFound {
			return "Could not reach PostgreSQL (ENOTFOUND)."
		}
		return "Could not reach PostgreSQL (EAI_AGAIN)."
	}
	return connectFailedSentence
}

// timedOut reports a connection attempt that ended at its deadline, for example the deadline of
// connect_timeout. libpq reports it as "timeout expired", and the Python SDK gives ETIMEDOUT.
func timedOut(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var networkError net.Error
	return errors.As(err, &networkError) && networkError.Timeout()
}

// tcpAddressOf gives " at 127.0.0.1:5432" or " at ::1:5432" when the attempt that failed with errno
// has a TCP address, else "". pgx joins the errors of each host of a URL, so the address comes from
// the *net.OpError that holds errno, not from the first *net.OpError.
//
// The text is the numeric address and the port, as the Python SDK and the Node.js CLI write them.
// It never holds the zone of an IPv6 address, because the zone comes from the URL. A path of a
// Unix socket is not written, because a malformed URL can put the password in it.
func tcpAddressOf(err error, errno syscall.Errno) string {
	if operation := operationWith(err, errno); operation != nil {
		if address, ok := operation.Addr.(*net.TCPAddr); ok && address.IP != nil {
			return " at " + address.IP.String() + ":" + strconv.Itoa(address.Port)
		}
	}
	return ""
}

// operationWith gives the first *net.OpError in the tree of err whose cause is errno, or nil. It
// follows each branch of a joined error, in the order of errors.Is.
func operationWith(err error, errno syscall.Errno) *net.OpError {
	if operation, ok := err.(*net.OpError); ok && errors.Is(operation.Err, errno) {
		return operation
	}
	switch wrapper := err.(type) {
	case interface{ Unwrap() error }:
		if cause := wrapper.Unwrap(); cause != nil {
			return operationWith(cause, errno)
		}
	case interface{ Unwrap() []error }:
		for _, branch := range wrapper.Unwrap() {
			if operation := operationWith(branch, errno); operation != nil {
				return operation
			}
		}
	}
	return nil
}

// emptyURLSentence refuses a database URL that is empty or holds only white space. pgx reads such
// a value as a key/value string with no settings. It then takes the host, the database, and the
// user from PGHOST, PGDATABASE, a service file, or its defaults, which can name a database that the
// operator did not select.
const emptyURLSentence = "Could not connect to PostgreSQL: the database URL is empty."

// invalidSSLNegotiationSentence refuses an sslnegotiation value that is not postgres or direct.
// pgx keeps an unknown value and starts with an SSLRequest, so a typing error of direct would
// remove the direct TLS checks. libpq refuses the same URL. The sentence does not quote the value.
const invalidSSLNegotiationSentence = "Could not connect to PostgreSQL: sslnegotiation must be postgres or direct."

// hostaddrSentence refuses a URL with hostaddr. pgx does not use hostaddr as the address to dial.
// It sends hostaddr to the server as a startup setting, which PostgreSQL refuses. A proxy that
// ignores the setting lets the connection go to the address of host, not to hostaddr.
const hostaddrSentence = "Could not connect to PostgreSQL: the Go schema runner does not support the hostaddr setting. Put the address in host."

// urlRefusal is the driver error of a URL that connect refuses before it dials. Its text is the
// sentence, which holds no part of the URL.
type urlRefusal string

func (refusal urlRefusal) Error() string { return string(refusal) }

// refuseURL gives the driver error for a parsed URL that connect must not dial, or nil. The text
// of the error is the sentence of the refusal.
func refuseURL(config *pgconn.Config) error {
	switch config.SSLNegotiation {
	case "", "postgres", "direct":
	default:
		return urlRefusal(invalidSSLNegotiationSentence)
	}
	if _, ok := config.RuntimeParams["hostaddr"]; ok {
		return urlRefusal(hostaddrSentence)
	}
	if plaintextDirectStart(config) {
		return errWeakDirectSSLMode
	}
	return nil
}

// connect opens the dedicated connection of one run. Each failure is a *ConnectionError.
func connect(ctx context.Context, databaseURL string) (*pgx.Conn, error) {
	if strings.TrimSpace(databaseURL) == "" {
		return nil, newConnectionError(emptyURLSentence, urlRefusal(emptyURLSentence))
	}
	config, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		// pgx gives a *pgconn.ParseConfigError for most URLs, and a plain error for some settings
		// of pgx itself. Each one is a URL that pgx cannot read.
		return nil, newConnectionError(invalidURLSentence, err)
	}
	if refusal := refuseURL(&config.Config); refusal != nil {
		return nil, newConnectionError(refusal.Error(), refusal)
	}
	requirePostgresqlALPN(&config.Config)
	conn, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		return nil, newConnectionError(describeConnectionFailure(err), err)
	}
	if unverifiedTLS(&config.Config, conn.PgConn().Conn()) {
		schematls.Unverified(ctx)
	}
	return conn, nil
}

// unverifiedTLS reports a connection that uses TLS and does not verify the certificate of the
// server. pgx gives each TLS configuration of one URL the same verification, so the first one
// tells what the connection verified. pgx verifies nothing with sslmode=prefer or allow, also with
// sslrootcert, and with sslmode=require and no sslrootcert. Then the configuration has
// InsecureSkipVerify and no VerifyPeerCertificate. With sslmode=require and sslrootcert, and with
// verify-ca, pgx verifies the chain in VerifyPeerCertificate. With verify-full, crypto/tls verifies
// the chain and the host name.
func unverifiedTLS(config *pgconn.Config, conn net.Conn) bool {
	if _, encrypted := conn.(*tls.Conn); !encrypted {
		return false
	}
	tlsConfig := config.TLSConfig
	for _, fallback := range config.Fallbacks {
		if tlsConfig != nil {
			break
		}
		tlsConfig = fallback.TLSConfig
	}
	return tlsConfig == nil || (tlsConfig.InsecureSkipVerify && tlsConfig.VerifyPeerCertificate == nil)
}
