// Package refusingserver gives tests a PostgreSQL protocol stub that refuses each connection.
//
// The stub answers each startup message with an ErrorResponse. Its message quotes a marker, as a
// proxy can quote the password of the connection. A test checks that the marker does not reach an
// error text or the output of a command. The package also gives a silent server, which accepts
// each connection and never answers, for a test of the connect timeout. A resetting server accepts
// each connection and resets it, for a test of a connection with more than one host.
package refusingserver

import (
	"encoding/binary"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

// The request codes of an SSLRequest and a GSSENCRequest. The stub refuses both, so that the client
// sends the startup message.
const (
	sslRequestCode    = 80877103
	gssencRequestCode = 80877104
)

// ioTimeout bounds each connection of the stub.
const ioTimeout = 10 * time.Second

// Start starts a stub on the loopback address and returns its address as host:port. A cleanup of t
// stops it. The ErrorResponse has severity FATAL, the SQLSTATE sqlstate, and the message
// "proxy rejected password=" with the marker and an escape sequence after it. An empty sqlstate
// gives a response with no SQLSTATE field.
func Start(t testing.TB, sqlstate, marker string) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	fields := []byte("SFATAL\x00")
	if sqlstate != "" {
		fields = append(fields, 'C')
		fields = append(fields, sqlstate...)
		fields = append(fields, 0)
	}
	fields = append(fields, "Mproxy rejected password="+marker+"\x1b[31m\x00\x00"...)
	response := make([]byte, 5, 5+len(fields))
	response[0] = 'E'
	binary.BigEndian.PutUint32(response[1:], uint32(4+len(fields)))
	response = append(response, fields...)

	var connections sync.WaitGroup
	accepted := make(chan struct{})
	go func() {
		defer close(accepted)
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			connections.Go(func() { answer(connection, response) })
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-accepted
		connections.Wait()
	})
	return listener.Addr().String()
}

// answer refuses encryption, reads the startup message, and sends the ErrorResponse.
func answer(connection net.Conn, response []byte) {
	defer func() { _ = connection.Close() }()
	_ = connection.SetDeadline(time.Now().Add(ioTimeout))
	for {
		var header [4]byte
		if _, err := io.ReadFull(connection, header[:]); err != nil {
			return
		}
		size := binary.BigEndian.Uint32(header[:])
		if size < 8 || size > 1<<16 {
			return
		}
		body := make([]byte, size-4)
		if _, err := io.ReadFull(connection, body); err != nil {
			return
		}
		code := binary.BigEndian.Uint32(body[:4])
		if code != sslRequestCode && code != gssencRequestCode {
			break
		}
		if _, err := connection.Write([]byte{'N'}); err != nil {
			return
		}
	}
	// The client can close first. The test then sees no response, so a failed write needs no report.
	_, _ = connection.Write(response)
}

// StartSilent starts a server on the loopback address that accepts each connection and never
// answers. It returns the address as host:port. A cleanup of t closes the server and each
// connection.
func StartSilent(t testing.TB) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var held sync.Mutex
	var connections []net.Conn
	accepted := make(chan struct{})
	go func() {
		defer close(accepted)
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			held.Lock()
			connections = append(connections, connection)
			held.Unlock()
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-accepted
		held.Lock()
		defer held.Unlock()
		for _, connection := range connections {
			_ = connection.Close()
		}
	})
	return listener.Addr().String()
}

// StartResetting starts a server on the loopback address that accepts each connection, reads the
// first byte from it, and resets it. The client then gets ECONNRESET. The function returns the
// address as host:port. A cleanup of t closes the server.
func StartResetting(t testing.TB) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var connections sync.WaitGroup
	accepted := make(chan struct{})
	go func() {
		defer close(accepted)
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			connections.Go(func() { reset(connection) })
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-accepted
		connections.Wait()
	})
	return listener.Addr().String()
}

// reset reads one byte, then closes the connection with a linger of zero, which sends a reset.
func reset(connection net.Conn) {
	_ = connection.SetDeadline(time.Now().Add(ioTimeout))
	var first [1]byte
	_, _ = connection.Read(first[:])
	if tcp, ok := connection.(*net.TCPConn); ok {
		_ = tcp.SetLinger(0)
	}
	_ = connection.Close()
}
