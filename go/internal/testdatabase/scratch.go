package testdatabase

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const (
	scratchDropAttempts = 20
	scratchDropPause    = 250 * time.Millisecond
	scratchTimeout      = 30 * time.Second
)

var safeScratchName = regexp.MustCompile(`^[a-z0-9_]+$`)

// Scratch creates an empty scratch database for t, and returns its URL.
//
// The name is the name of the DATABASE_URL_TEST database, then label, then a digest of the test
// name and the process. A cleanup of t drops the database. Scratch skips or fails t as SourceURL
// does. It refuses a URL with a host that is not the loopback address or a Unix socket.
//
// Each connection that Scratch opens, which includes the lease and the cleanup connections, dials
// only a Unix socket or a loopback IP address. The dialer examines the address after the name
// lookup, so a host name such as localhost cannot send the create or the drop to a remote server.
// The test connects to the returned URL with its own settings. The scratch database is only on the
// server that Scratch reached, so on another server that URL selects no database.
func Scratch(t testing.TB, label string) string {
	t.Helper()
	target, err := newScratchTarget(SourceURL(t), label, t.Name()+label+strconv.Itoa(os.Getpid()))
	if err != nil {
		t.Fatal(err)
	}
	name := target.name
	connect := func(ctx context.Context) (*pgx.Conn, error) { return pgx.ConnectConfig(ctx, target.admin) }

	ctx, cancel := context.WithTimeout(context.Background(), scratchTimeout)
	defer cancel()
	admin, err := connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := dropScratch(ctx, admin, name); err != nil {
		_ = admin.Close(ctx)
		t.Fatal(err)
	}
	if err := create(t, ctx, admin, connect, name); err != nil {
		_ = admin.Close(ctx)
		t.Fatal(err)
	}
	if err := admin.Close(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), scratchTimeout)
		defer cancel()
		admin, err := connect(cleanup)
		if err != nil {
			t.Errorf("connect for the drop of %s: %v; run pnpm db:sweep", name, err)
			return
		}
		defer func() { _ = admin.Close(cleanup) }()
		if err := dropScratch(cleanup, admin, name); err != nil {
			t.Errorf("drop %s: %v; run pnpm db:sweep", name, err)
		}
	})
	return target.databaseURL
}

// scratchTarget names a scratch database. It gives the configuration of a connection to the
// postgres database, which dials only a local address, and the URL that selects the scratch
// database.
type scratchTarget struct {
	name        string
	admin       *pgx.ConnConfig
	databaseURL string
}

// newScratchTarget gives the scratch database of source for label. seed makes the name unique.
//
// The database, the host, and the other settings come from pgx.ParseConfig, so a dbname or host in
// the query string counts as pgx counts it. Each URL that the function gives is parsed again, and
// it must select its database, so a test never writes to the DATABASE_URL_TEST database itself.
func newScratchTarget(source, label, seed string) (scratchTarget, error) {
	config, err := pgx.ParseConfig(source)
	if err != nil {
		// The error of pgx can quote the URL, and the URL can hold a password.
		return scratchTarget{}, errors.New("DATABASE_URL_TEST is not a valid PostgreSQL URL")
	}
	if err := requireLocalHosts(config); err != nil {
		return scratchTarget{}, err
	}
	sourceName := config.Database
	if !strings.Contains(sourceName, "test") {
		return scratchTarget{}, errors.New("DATABASE_URL_TEST must name a test database")
	}
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(seed)))[:10]
	// PostgreSQL keeps 63 bytes of a name. The prefix keeps the _test root that pnpm db:sweep reads.
	prefix := sourceName
	if limit := 63 - len(label) - len(digest) - 2; len(prefix) > limit {
		prefix = strings.TrimRight(prefix[:limit], "_")
	}
	name := prefix + "_" + label + "_" + digest
	if !safeScratchName.MatchString(name) || len(name) > 63 {
		return scratchTarget{}, fmt.Errorf("generated unsafe database name %q", name)
	}
	adminURL, err := selectDatabase(source, "postgres")
	if err != nil {
		return scratchTarget{}, err
	}
	databaseURL, err := selectDatabase(source, name)
	if err != nil {
		return scratchTarget{}, err
	}
	admin, err := pgx.ParseConfig(adminURL)
	if err != nil {
		return scratchTarget{}, errors.New("DATABASE_URL_TEST cannot be changed to select the database postgres")
	}
	dialLocalOnly(admin)
	return scratchTarget{name: name, admin: admin, databaseURL: databaseURL}, nil
}

// requireLocalHosts refuses a host of config that is not the loopback address or a Unix socket.
//
// pgx tries each host of a URL in turn. It keeps the first host in config.Host and each other host
// in config.Fallbacks, so the function examines each of them. pgx does not connect to a hostaddr
// setting, but libpq does, so a hostaddr must also be the loopback address.
func requireLocalHosts(config *pgx.ConnConfig) error {
	hosts := []string{config.Host}
	for _, fallback := range config.Fallbacks {
		hosts = append(hosts, fallback.Host)
	}
	if hostaddr, ok := config.RuntimeParams["hostaddr"]; ok {
		hosts = append(hosts, strings.Split(hostaddr, ",")...)
	}
	for _, host := range hosts {
		if !localHost(host) {
			return fmt.Errorf("database host %q is not the loopback address, and the Go database tests refuse it", host)
		}
	}
	return nil
}

// dialLocalOnly makes config dial only a Unix socket or a loopback IP address.
//
// pgx looks up the IP addresses of a host name, and then it calls DialFunc with each address. A
// name such as localhost can resolve to a remote address, and the result can change between two
// lookups. Thus the check is in the dialer, on the address that the connection uses. The check
// applies to each fallback host and to a cancel request, because each of them uses DialFunc.
func dialLocalOnly(config *pgx.ConnConfig) {
	dial := config.DialFunc
	config.DialFunc = func(ctx context.Context, network, address string) (net.Conn, error) {
		if network != "unix" && !loopbackAddress(address) {
			return nil, fmt.Errorf("database address %q is not a loopback address, and the Go database tests refuse it", address)
		}
		return dial(ctx, network, address)
	}
}

// loopbackAddress reports an address of the form host:port with a loopback IP address as the host.
func loopbackAddress(address string) bool {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// localHost reports a host name of the loopback address, a loopback IP address, or the directory
// of a Unix socket.
func localHost(host string) bool {
	if host == "localhost" || strings.HasPrefix(host, "/") {
		return true
	}
	address := net.ParseIP(host)
	return address != nil && address.IsLoopback()
}

// selectDatabase gives source with database as its path and with no dbname parameter. It refuses
// a result that pgx does not read as database.
func selectDatabase(source, database string) (string, error) {
	parsed, err := url.Parse(source)
	if err != nil {
		return "", errors.New("DATABASE_URL_TEST is not a URL")
	}
	query := parsed.Query()
	query.Del("dbname")
	parsed.RawQuery = query.Encode()
	parsed.Path = "/" + database
	parsed.RawPath = ""
	selected := parsed.String()
	config, err := pgx.ParseConfig(selected)
	if err != nil || config.Database != database {
		return "", fmt.Errorf("DATABASE_URL_TEST cannot be changed to select the database %s", database)
	}
	return selected, nil
}

// dropScratch drops a scratch database after it ends the sessions of this user on it.
func dropScratch(ctx context.Context, admin *pgx.Conn, name string) error {
	statement := "DROP DATABASE IF EXISTS " + pgx.Identifier{name}.Sanitize()
	for attempt := 1; ; attempt++ {
		if _, err := admin.Exec(ctx,
			"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND usename = current_user AND pid <> pg_backend_pid()",
			name,
		); err != nil {
			return fmt.Errorf("terminate sessions on %s: %w", name, err)
		}
		_, err := admin.Exec(ctx, statement)
		var databaseError *pgconn.PgError
		if err == nil || !errors.As(err, &databaseError) || databaseError.Code != "55006" {
			return err
		}
		if attempt >= scratchDropAttempts {
			return fmt.Errorf("other sessions kept %s in use through %d attempts: %w", name, attempt, err)
		}
		time.Sleep(scratchDropPause)
	}
}
