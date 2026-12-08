// Package refusingserver gives tests a PostgreSQL protocol stub that refuses each connection.
//
// The stub answers each startup message with an ErrorResponse. Its message quotes a marker, as a
// proxy can quote the password of the connection. A test checks that the marker does not reach an
// error text or the output of a command. The package also gives a silent server, which accepts
// each connection and never answers, for a test of the connect timeout. A resetting server accepts
// each connection and resets it, for a test of a connection with more than one host. A direct TLS
// stub accepts a TLS start with no SSLRequest, for a test of sslnegotiation=direct.
package refusingserver

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"slices"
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
	response := errorResponse(sqlstate, marker)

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

// errorResponse gives the ErrorResponse that [Start] describes.
func errorResponse(sqlstate, marker string) []byte {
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
	return append(response, fields...)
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

// DirectTLS is a stub that accepts a direct TLS start: the client sends a TLS ClientHello with no
// SSLRequest first. After the handshake, the stub reads the startup message and sends the
// ErrorResponse of [Start]. The stub records each ClientHello and each byte of the startup message
// that it reads, so a test can check that the client sent no startup message.
type DirectTLS struct {
	// Address is the address of the stub as host:port.
	Address string
	// RootCertificate is the path of a PEM file with the certificate of the stub. The certificate
	// is self-signed and names 127.0.0.1, ::1, and localhost, so it is also the root of
	// sslmode=verify-ca and sslmode=verify-full.
	RootCertificate string

	mutex        sync.Mutex
	offered      [][]string
	startupBytes int
}

// Hellos gives the ALPN protocols that each ClientHello offered, in the order of the ClientHellos.
func (stub *DirectTLS) Hellos() [][]string {
	stub.mutex.Lock()
	defer stub.mutex.Unlock()
	return slices.Clone(stub.offered)
}

// StartupBytes gives the count of bytes that the stub read after a TLS handshake. Each one is a
// byte of a startup message.
func (stub *DirectTLS) StartupBytes() int {
	stub.mutex.Lock()
	defer stub.mutex.Unlock()
	return stub.startupBytes
}

// StartDirectTLS starts a direct TLS stub on the loopback address. If selectALPN is true, the stub
// selects the postgresql ALPN protocol in the handshake, as PostgreSQL 17 does. If it is false, the
// stub selects no protocol. The ErrorResponse after the startup message has the SQLSTATE sqlstate
// and the marker, as in [Start]. A cleanup of t stops the stub.
func StartDirectTLS(t testing.TB, selectALPN bool, sqlstate, marker string) *DirectTLS {
	t.Helper()
	certificate, rootPEM := selfSignedCertificate(t)
	rootPath := filepath.Join(t.TempDir(), "root.pem")
	if err := os.WriteFile(rootPath, rootPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	stub := &DirectTLS{Address: listener.Addr().String(), RootCertificate: rootPath}
	config := &tls.Config{
		Certificates: []tls.Certificate{certificate},
		MinVersion:   tls.VersionTLS12,
	}
	if selectALPN {
		config.NextProtos = []string{"postgresql"}
	}
	config.GetConfigForClient = func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		stub.mutex.Lock()
		stub.offered = append(stub.offered, slices.Clone(hello.SupportedProtos))
		stub.mutex.Unlock()
		return nil, nil
	}
	response := errorResponse(sqlstate, marker)

	var connections sync.WaitGroup
	accepted := make(chan struct{})
	go func() {
		defer close(accepted)
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			connections.Go(func() { stub.answer(tls.Server(connection, config), response) })
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-accepted
		connections.Wait()
	})
	return stub
}

// answer does the handshake, reads the startup message, and sends the ErrorResponse.
func (stub *DirectTLS) answer(connection *tls.Conn, response []byte) {
	defer func() { _ = connection.Close() }()
	_ = connection.SetDeadline(time.Now().Add(ioTimeout))
	if err := connection.Handshake(); err != nil {
		return
	}
	var header [4]byte
	count, err := io.ReadFull(connection, header[:])
	stub.addStartupBytes(count)
	if err != nil {
		return
	}
	size := binary.BigEndian.Uint32(header[:])
	if size < 8 || size > 1<<16 {
		return
	}
	body := make([]byte, size-4)
	count, err = io.ReadFull(connection, body)
	stub.addStartupBytes(count)
	if err != nil {
		return
	}
	// The client can close first. The test then sees no response, so a failed write needs no report.
	_, _ = connection.Write(response)
}

func (stub *DirectTLS) addStartupBytes(count int) {
	stub.mutex.Lock()
	defer stub.mutex.Unlock()
	stub.startupBytes += count
}

// selfSignedCertificate gives a self-signed certificate for 127.0.0.1, ::1, and localhost, and the
// certificate in PEM form.
func selfSignedCertificate(t testing.TB) (tls.Certificate, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "refusingserver"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		IPAddresses:           []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback},
		DNSNames:              []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key},
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}
