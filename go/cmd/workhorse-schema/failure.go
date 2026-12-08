package main

import (
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"syscall"
	"unicode"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/stablemates/workhorse/go/schema"
)

// The failure output follows typescript/core/src/cli/database-cause.ts and database-failure.ts.
// The first line is "Error: " and the message, which a script can match. The Node.js CLI writes
// the stack of the error there, and the stack starts with the same line.
//
// The output never quotes the database URL, because a URL can hold a password. The text of pgx
// about a URL that it cannot read, or about a connection that it cannot open, can quote parts of
// the URL. A server or a proxy can quote the password in its startup error. Thus a connection that
// the run could not open gives the fixed sentence of *schema.ConnectionError, which holds no text
// of pgx or of the server.

// maximumCauseDepth bounds the walk along the causes. A real chain is one or two links long.
const maximumCauseDepth = 8

// withheld takes the place of a field that can quote stored data.
const withheld = "withheld, because it can quote the values of a row or an input"

// unreachable lists the socket and DNS failures, with the name that Node.js gives each one.
var unreachable = []struct {
	errno syscall.Errno
	code  string
}{
	{syscall.ECONNREFUSED, "ECONNREFUSED"},
	{syscall.ECONNRESET, "ECONNRESET"},
	{syscall.EHOSTUNREACH, "EHOSTUNREACH"},
	{syscall.ENETUNREACH, "ENETUNREACH"},
	{syscall.EPIPE, "EPIPE"},
	{syscall.ETIMEDOUT, "ETIMEDOUT"},
}

// printable removes terminal control characters from text that the server sent. A line break
// stays, and each continuation line gets the indent of its field.
func printable(text string) string {
	var kept strings.Builder
	for _, character := range text {
		if (character <= 0x08) || (character >= 0x0b && character <= 0x1f) || (character >= 0x7f && character <= 0x9f) {
			continue
		}
		kept.WriteRune(character)
	}
	// JavaScript trimEnd removes the white space of Unicode and the byte order mark.
	trimmed := strings.TrimRightFunc(kept.String(), func(character rune) bool {
		return unicode.IsSpace(character) || character == '\uFEFF'
	})
	return strings.ReplaceAll(trimmed, "\n", "\n  ")
}

// driverCause gives the first PostgreSQL error among the causes of err, not err itself.
func driverCause(err error) *pgconn.PgError {
	current := errors.Unwrap(err)
	for depth := 0; depth < maximumCauseDepth && current != nil; depth++ {
		if driverError, ok := current.(*pgconn.PgError); ok {
			return driverError
		}
		current = errors.Unwrap(current)
	}
	return nil
}

// describeDatabaseCause gives the lines that describe the PostgreSQL cause of err, each with a
// line break at its end, or "" when no cause came from the driver. A SQLSTATE of class 22 or 23
// can quote stored data, so those fields are withheld.
func describeDatabaseCause(err error) string {
	cause := driverCause(err)
	if cause == nil {
		return ""
	}
	dataException := strings.HasPrefix(cause.Code, "22")
	withholdDetail := dataException || strings.HasPrefix(cause.Code, "23")
	message := printable(cause.Message)
	if dataException {
		message = withheld
	}
	line := "Cause: " + message
	if cause.Code != "" {
		line += " (SQLSTATE " + printable(cause.Code) + ")"
	}
	lines := []string{line}
	if cause.Detail != "" {
		detail := printable(cause.Detail)
		if withholdDetail {
			detail = withheld
		}
		lines = append(lines, "Detail: "+detail)
	}
	if cause.Hint != "" {
		hint := printable(cause.Hint)
		if withholdDetail {
			hint = withheld
		}
		lines = append(lines, "Hint: "+hint)
	}
	return strings.Join(lines, "\n") + "\n"
}

// sourceSentence names the input that the reader edits.
func sourceSentence(source string) string {
	if source == "" {
		return ""
	}
	where := "$" + source
	if source == sourceOption {
		where = "the --database-url option"
	}
	return " The database URL came from " + where + "."
}

// describeDatabaseFailure gives one sentence for a database that this command could not use, or
// "" for another failure. It never writes the URL, because a URL can hold a password.
//
// A connection that the run could not open gives the fixed sentence of *schema.ConnectionError.
// The other branches describe a connection that failed after it opened, for example a socket
// error during a step, or a server that ended the session with a SQLSTATE of class 08.
func describeDatabaseFailure(err error, source string) string {
	var connectionError *schema.ConnectionError
	if errors.As(err, &connectionError) {
		return connectionError.Error() + sourceSentence(source)
	}
	for _, candidate := range unreachable {
		if errors.Is(err, candidate.errno) {
			return "Could not reach PostgreSQL" + addressOf(err, candidate.errno) + " (" + candidate.code + ")." + sourceSentence(source)
		}
	}
	var dnsError *net.DNSError
	if errors.As(err, &dnsError) {
		code := "EAI_AGAIN"
		if dnsError.IsNotFound {
			code = "ENOTFOUND"
		}
		return "Could not reach PostgreSQL (" + code + ")." + sourceSentence(source)
	}
	// The text of any other socket error names the address with its zone, and the zone comes from
	// the URL. So it gives a fixed sentence.
	var socketError *net.OpError
	if errors.As(err, &socketError) {
		return "Could not reach PostgreSQL." + sourceSentence(source)
	}
	var driverError *pgconn.PgError
	if errors.As(err, &driverError) {
		code := driverError.Code
		if strings.HasPrefix(code, "08") || strings.HasPrefix(code, "28") || code == "3D000" {
			return "PostgreSQL refused the connection: " + printable(driverError.Message) + " (" + printable(code) + ")." + sourceSentence(source)
		}
	}
	return ""
}

// addressOf gives " at 127.0.0.1:5432" or " at ::1:5432" when the socket that failed with errno
// has a TCP address, else "". The cause can join the errors of more than one socket, so the address
// comes from the *net.OpError that holds errno, not from the first *net.OpError. The text is the
// numeric address and the port, as the Node.js CLI writes them. It never holds the zone of an IPv6
// address, because the zone comes from the URL.
func addressOf(err error, errno syscall.Errno) string {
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

// describeStepCause gives the Cause line of a failed step whose cause is not a PostgreSQL error,
// or "" when the step has no cause.
func describeStepCause(err error, source string) string {
	if sentence := describeDatabaseFailure(err, source); sentence != "" {
		return "Cause: " + sentence + "\n"
	}
	cause := errors.Unwrap(err)
	if cause == nil {
		return ""
	}
	first, _, _ := strings.Cut(cause.Error(), "\n")
	var kept strings.Builder
	for _, character := range first {
		if character <= 0x1f || (character >= 0x7f && character <= 0x9f) {
			continue
		}
		kept.WriteRune(character)
	}
	text := strings.TrimSpace(kept.String())
	if text == "" {
		text = fmt.Sprintf("%T", cause)
	}
	return "Cause: " + text + "\n"
}

// describeFailure gives the text that the command writes to stderr for a failed run.
func describeFailure(err error, source string) string {
	var failure *schema.Error
	stepFailure := errors.As(err, &failure) &&
		(failure.Code == schema.StepRolledBack || failure.Code == schema.StepFailedPartWay)
	if !stepFailure {
		if sentence := describeDatabaseFailure(err, source); sentence != "" {
			return "Error: " + sentence + "\n"
		}
	}
	text := "Error: " + message(err) + "\n"
	cause := describeDatabaseCause(err)
	if cause == "" && stepFailure {
		cause = describeStepCause(err, source)
	}
	return text + cause
}

// message gives the text of the first line. A PostgreSQL error gives its primary message. The text
// can come from the server, also inside a sentence of the plan, so it loses its control characters.
func message(err error) string {
	if driverError, ok := err.(*pgconn.PgError); ok {
		return printable(driverError.Message)
	}
	return printable(err.Error())
}
