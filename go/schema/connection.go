package schema

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strconv"
	"syscall"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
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

// describeConnectionFailure gives the fixed sentence for a connection that pgx could not open.
func describeConnectionFailure(err error) string {
	var parseError *pgconn.ParseConfigError
	if errors.As(err, &parseError) {
		return invalidURLSentence
	}
	var driverError *pgconn.PgError
	if errors.As(err, &driverError) {
		return startupRefusal(driverError)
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

// connect opens the dedicated connection of one run. Each failure is a *ConnectionError.
func connect(ctx context.Context, databaseURL string) (*pgx.Conn, error) {
	config, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		// pgx gives a *pgconn.ParseConfigError for most URLs, and a plain error for some settings
		// of pgx itself. Each one is a URL that pgx cannot read.
		return nil, newConnectionError(invalidURLSentence, err)
	}
	conn, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		return nil, newConnectionError(describeConnectionFailure(err), err)
	}
	return conn, nil
}
