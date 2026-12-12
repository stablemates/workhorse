package dashboard

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	workhorse "github.com/stablemates/workhorse/go"
)

// unverifiedCompatibility answers a compatibility check that failed without a verdict.
const unverifiedCompatibility = "Unable to verify Workhorse schema compatibility because the database query failed."

// Principal is the identity established by an embedding application's authorization boundary.
type Principal struct{ Actor string }

// Authorization is one host authorization decision. A nil Principal is unauthenticated.
type Authorization struct {
	Principal *Principal
	Response  *http.Response
}

// Authorize authenticates and authorizes every dashboard, asset, and RPC request.
type Authorize func(*http.Request) Authorization

// Procedure implements one dashboard/v1 RPC operation.
type Procedure func(context.Context, any, string) (any, error)

// RPCError is a defined dashboard error returned by a procedure.
type RPCError struct {
	Status  int
	Code    string
	Message string
	Data    any
}

func (failure *RPCError) Error() string { return failure.Message }

// HandlerOptions configure one single-workspace embedded dashboard.
type HandlerOptions struct {
	Executor    workhorse.Executor
	Authorize   Authorize
	Path        string
	Environment string
	ReadOnly    bool
	// RedactErrorStacks removes the stack of each worker error from task detail, the event feed,
	// and event detail, also from details.error of a failed or retry_scheduled event. The event
	// search then does not match a withheld stack. A request cannot change it. The default false
	// returns each error as stored.
	RedactErrorStacks bool
	BrowserModules    []string
	ConfiguredWorkers []string
	MaintenanceLoops  map[string]int
	// Procedures permits host-supplied extensions and is primarily useful for enqueueTest.
	Procedures map[string]Procedure
	// AllowedHosts lists the host[:port] values this dashboard answers to. When set, a request
	// under Path whose Host is not listed receives 421 Misdirected Request before Authorize runs.
	// Letter case and a default port do not matter. Leave it empty when the embedding application
	// already validates Host.
	AllowedHosts []string
	// StatementTimeout bounds each dashboard read when the handler owns its transaction. The read
	// then runs in its own read-only transaction, and PostgreSQL cancels it when it runs longer. The
	// procedure then answers the TIMEOUT RPC error with status 408. Zero selects
	// DefaultStatementTimeout. The handler owns the transaction only for an Executor of
	// NewPGXExecutor or NewSQLExecutor over a *pgxpool.Pool or a *sql.DB, over a *pgx.Conn or a
	// *pgxpool.Conn that pgx reports idle, or over a *sql.Conn of the pgx driver that it reports
	// idle. A read through each other source, such as a caller transaction, a connection inside one,
	// an *sql.Conn of another driver, a caller type that wraps a connection, or another Executor,
	// runs directly with no bound.
	StatementTimeout time.Duration
}

type handler struct {
	options                HandlerOptions
	adminActors            map[string]bool
	readOnlyProcedures     map[string]Procedure
	basePath               string
	allowedHosts           map[string]bool
	skipCompatibilityCheck bool
	compatible             bool
	compatibilityMu        sync.Mutex
	assets                 map[string][]byte
	assetsErr              error
	assetsOnce             sync.Once
	// procedureMu runs one procedure at a time when the executor wraps one connection. A read
	// uses several statements in one transaction there, and a statement of another request must
	// not run inside it. It is nil for a pool or a database/sql database.
	procedureMu *sync.Mutex
}

var optionalMutations = map[string]bool{
	"enqueueTest": true, "setSchedulePaused": true,
}

var contentTypes = map[string]string{
	".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml",
	".woff2": "font/woff2",
}

// normalizePath canonicalizes a dashboard mount. Root ownership is represented by an empty path.
func normalizePath(value string) string {
	parts := strings.FieldsFunc(value, func(r rune) bool { return r == '/' })
	if len(parts) == 0 {
		return ""
	}
	return "/" + strings.Join(parts, "/")
}

// NewHandler constructs a framework-neutral net/http dashboard backend.
func NewHandler(options HandlerOptions) (http.Handler, error) {
	return newHandler(options, false)
}

// NewHandlerWithAdminActors limits controls on a writable host to the verified actors in the list.
// An empty or nil list gives read-only access to everyone. NewHandler keeps the existing rules.
func NewHandlerWithAdminActors(options HandlerOptions, actors []string) (http.Handler, error) {
	admins := make(map[string]bool, len(actors))
	for _, actor := range actors {
		if !utf8.ValidString(actor) || strings.IndexFunc(actor, func(symbol rune) bool { return symbol > ' ' }) < 0 {
			return nil, errors.New("dashboard admin actors must be nonblank UTF-8 names")
		}
		admins[actor] = true
	}
	return buildHandler(options, false, admins)
}

// newHandler builds the handler. skipCompatibilityCheck is reserved for this package's transport
// tests, whose executor cannot reach PostgreSQL; a caller-facing handler always runs the check.
func newHandler(options HandlerOptions, skipCompatibilityCheck bool) (http.Handler, error) {
	return buildHandler(options, skipCompatibilityCheck, nil)
}

func buildHandler(options HandlerOptions, skipCompatibilityCheck bool, admins map[string]bool) (http.Handler, error) {
	if options.Executor == nil {
		return nil, errors.New("dashboard executor is required")
	}
	if options.Authorize == nil {
		return nil, errors.New("dashboard authorize callback is required")
	}
	if options.Path == "" {
		options.Path = "/workhorse"
	}
	if options.Environment == "" {
		options.Environment = "development"
	}
	if options.Procedures == nil {
		options.Procedures = make(map[string]Procedure)
	}
	if options.MaintenanceLoops == nil {
		options.MaintenanceLoops = map[string]int{"tickIntervalMs": 1000}
	}
	if options.StatementTimeout < 0 || options.StatementTimeout > 0 && options.StatementTimeout < time.Millisecond {
		return nil, fmt.Errorf("dashboard statement timeout must be zero or at least 1ms: %s", options.StatementTimeout)
	}
	if options.StatementTimeout == 0 {
		options.StatementTimeout = DefaultStatementTimeout
	}
	procedures := func(readOnly bool) map[string]Procedure {
		builtins := (&backend{executor: options.Executor, reader: newBoundedReader(options.Executor, options.StatementTimeout), admin: workhorse.NewAdmin(options.Executor), environment: options.Environment, configuredWorkers: options.ConfiguredWorkers, readOnly: readOnly, redactErrorStacks: options.RedactErrorStacks, maintenanceLoops: options.MaintenanceLoops}).procedures()
		for name, procedure := range options.Procedures {
			builtins[name] = procedure
		}
		return builtins
	}
	var readOnlyProcedures map[string]Procedure
	if admins != nil && !options.ReadOnly {
		readOnlyProcedures = procedures(true)
	}
	options.Procedures = procedures(options.ReadOnly)
	var allowedHosts map[string]bool
	if len(options.AllowedHosts) > 0 {
		allowedHosts = make(map[string]bool, len(options.AllowedHosts))
		for _, entry := range options.AllowedHosts {
			parsed, err := url.Parse("http://" + entry)
			if err != nil || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Host != entry {
				return nil, fmt.Errorf("dashboard allowed host must be a bare host[:port]: %q", entry)
			}
			allowedHosts[canonicalHost(entry, "http")] = true
			allowedHosts[canonicalHost(entry, "https")] = true
		}
	}
	var procedureMu *sync.Mutex
	if singleConnection(options.Executor) {
		procedureMu = &sync.Mutex{}
	}
	return &handler{options: options, basePath: normalizePath(options.Path), allowedHosts: allowedHosts, skipCompatibilityCheck: skipCompatibilityCheck, procedureMu: procedureMu, adminActors: admins, readOnlyProcedures: readOnlyProcedures}, nil
}

// canonicalHost lowercases a host[:port] and drops the scheme's default port, so one address has
// one spelling.
func canonicalHost(host, scheme string) string {
	host = strings.ToLower(host)
	name, port, err := net.SplitHostPort(host)
	if err != nil || !(scheme == "http" && port == "80" || scheme == "https" && port == "443") {
		return scheme + "://" + host
	}
	if strings.Contains(name, ":") {
		name = "[" + name + "]"
	}
	return scheme + "://" + name
}

func (host *handler) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	pathname := request.URL.Path
	if !host.owns(pathname) {
		http.NotFound(response, request)
		return
	}
	// A name the dashboard does not answer to may resolve to this listener, so its requests are
	// refused before any credential or session is consulted.
	if host.allowedHosts != nil {
		scheme := "http"
		if request.TLS != nil {
			scheme = "https"
		}
		if !host.allowedHosts[canonicalHost(request.Host, scheme)] {
			writeJSON(response, http.StatusMisdirectedRequest, map[string]any{"error": "Misdirected Request"})
			return
		}
	}
	authorization := host.options.Authorize(request)
	if authorization.Response != nil {
		copyResponse(response, authorization.Response)
		return
	}
	if authorization.Principal == nil {
		writeJSON(response, http.StatusUnauthorized, map[string]any{"error": "Unauthorized"})
		return
	}
	actor := authorization.Principal.Actor
	restricted := host.adminActors != nil && (host.options.ReadOnly || !host.adminActors[actor])
	if err := host.assertCompatible(request.Context()); err != nil {
		var refusal *workhorse.CompatibilityError
		message := unverifiedCompatibility
		if errors.As(err, &refusal) {
			message = err.Error()
		} else {
			// A driver error can name the database host, user, or path, so it stays in the log.
			slog.ErrorContext(request.Context(), "dashboard schema compatibility check failed", "error", err)
		}
		writeJSON(response, http.StatusServiceUnavailable, map[string]any{"error": message})
		return
	}
	rpcPrefix := host.basePath + "/rpc/dashboard/"
	if !strings.HasPrefix(pathname, rpcPrefix) && crossOriginRead(request) {
		writeJSON(response, http.StatusForbidden, map[string]any{"error": "A same-origin request is required"})
		return
	}
	mountRoot := host.basePath
	if mountRoot == "" {
		mountRoot = "/"
	}
	if pathname == mountRoot {
		http.Redirect(response, request, host.basePath+"/tasks", http.StatusFound)
		return
	}
	assetPrefix := host.basePath + "/assets/"
	if strings.HasPrefix(pathname, assetPrefix) {
		host.serveAsset(response, strings.TrimPrefix(pathname, host.basePath+"/"))
		return
	}
	if strings.HasPrefix(pathname, rpcPrefix) {
		host.serveRPC(response, request, strings.TrimPrefix(pathname, rpcPrefix), actor, restricted)
		return
	}
	host.serveApplication(response, actor, restricted)
}

func (host *handler) owns(pathname string) bool {
	if host.basePath == "" {
		return strings.HasPrefix(pathname, "/")
	}
	return pathname == host.basePath || strings.HasPrefix(pathname, host.basePath+"/")
}

func (host *handler) assertCompatible(ctx context.Context) error {
	if host.skipCompatibilityCheck {
		return nil
	}
	host.compatibilityMu.Lock()
	defer host.compatibilityMu.Unlock()
	if host.compatible {
		return nil
	}
	if err := workhorse.AssertSchemaCompatible(ctx, host.options.Executor); err != nil {
		return err
	}
	host.compatible = true
	return nil
}

func (host *handler) serveRPC(response http.ResponseWriter, request *http.Request, name, actor string, restricted bool) {
	if request.Method != http.MethodPost {
		response.Header().Set("Allow", http.MethodPost)
		writeRPCError(response, http.StatusMethodNotAllowed, "METHOD_NOT_SUPPORTED", "Method Not Supported")
		return
	}
	if !mutations[name] && crossOriginRead(request) {
		writeJSON(response, http.StatusForbidden, map[string]any{"error": "A same-origin request is required"})
		return
	}
	if mutations[name] {
		if !sameOrigin(request) {
			writeJSON(response, http.StatusForbidden, map[string]any{"error": "A same-origin mutation request is required"})
			return
		}
		if host.options.ReadOnly || restricted {
			writeRPCError(response, http.StatusForbidden, "FORBIDDEN", "This dashboard is read-only")
			return
		}
	}
	if _, known := inputSchemas[name]; host.adminActors != nil && !known {
		writeRPCError(response, http.StatusNotFound, "NOT_FOUND", "Procedure not found")
		return
	}
	procedure := host.options.Procedures[name]
	if restricted && host.readOnlyProcedures != nil {
		procedure = host.readOnlyProcedures[name]
	}
	if procedure == nil {
		if optionalMutations[name] {
			writeRPCError(response, http.StatusForbidden, "FORBIDDEN", "This dashboard host does not provide the "+name+" action")
			return
		}
		writeRPCError(response, http.StatusNotFound, "NOT_FOUND", "Procedure not found")
		return
	}
	body, err := io.ReadAll(io.LimitReader(request.Body, maxRequestBytes+1))
	if err != nil {
		// The reader of the request body failed. Its text can name a path or an address, so it
		// stays in the log.
		slog.WarnContext(request.Context(), "dashboard request body could not be read", "error", err)
		writeRPCError(response, http.StatusBadRequest, "BAD_REQUEST", malformedRequest)
		return
	}
	if len(body) > maxRequestBytes {
		writeRPCError(response, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Payload Too Large")
		return
	}
	envelope, err := decodeEnvelope(body)
	if err != nil {
		message := err.Error()
		if errors.Is(err, errMalformedRequest) {
			message = malformedRequest
		}
		writeRPCError(response, http.StatusBadRequest, "BAD_REQUEST", message)
		return
	}
	if err := ValidateInput(name, envelope.JSON); err != nil {
		if name == "tasks" {
			if input, ok := envelope.JSON.(map[string]any); ok {
				if page, valid := number(input["page"]); valid && page < 1 {
					writeRPCErrorData(response, http.StatusBadRequest, "BAD_REQUEST", "Input validation failed", map[string]any{"issues": []any{map[string]any{"origin": "number", "code": "too_small", "minimum": 1, "inclusive": true, "path": []any{"page"}, "message": "Too small: expected number to be >=1"}}})
					return
				}
			}
		}
		writeRPCError(response, http.StatusBadRequest, "BAD_REQUEST", err.Error())
		return
	}
	envelope.JSON = dropUndeclaredKeys(name, envelope.JSON)
	if issue := inputIssue(name, envelope.JSON); issue != nil {
		writeRPCErrorData(response, http.StatusBadRequest, "BAD_REQUEST", "Input validation failed", map[string]any{"issues": []any{issue}})
		return
	}
	if name == "enqueueTest" {
		if input, ok := envelope.JSON.(map[string]any); ok && input["kind"] == "feature" && input["feature"] == nil {
			writeRPCErrorData(response, http.StatusBadRequest, "BAD_REQUEST", "Input validation failed", map[string]any{"issues": []any{map[string]any{"code": "custom", "path": []any{"feature"}, "message": "The feature demo kind requires a feature family"}}})
			return
		}
	}
	if mutations[name] && oversizedRequestID(envelope.JSON) {
		writeRPCErrorData(response, http.StatusBadRequest, "BAD_REQUEST", "Input validation failed", map[string]any{"issues": []any{map[string]any{"code": "custom", "path": []any{"audit", "requestId"}, "message": "The request ID must contain at most 512 UTF-8 bytes"}}})
		return
	}
	assignActor(envelope.JSON, actor)
	if host.procedureMu != nil {
		host.procedureMu.Lock()
		defer host.procedureMu.Unlock()
	}
	result, err := procedure(request.Context(), envelope.JSON, actor)
	if err != nil {
		var rpcError *RPCError
		if errors.As(err, &rpcError) {
			writeRPCErrorData(response, rpcError.Status, rpcError.Code, rpcError.Message, rpcError.Data)
			return
		}
		writeRPCError(response, http.StatusInternalServerError, "INTERNAL_SERVER_ERROR", "Internal server error")
		return
	}
	if result == nil {
		writeJSON(response, http.StatusOK, map[string]any{})
		return
	}
	writeJSON(response, http.StatusOK, map[string]any{"json": result})
}

// malformedRequest is the message for a request body that the host could not read. The
// TypeScript host gives the same message.
const malformedRequest = "Malformed request. Ensure the request body is properly formatted and the 'Content-Type' header is set correctly."

var errMalformedRequest = errors.New("malformed request")

// maxRequestBytes bounds the body of one RPC request.
const maxRequestBytes = 2 << 20

// maxRequestDepth bounds the nesting of arrays and objects in one RPC request body, as the .NET
// host does. The validator and the key filter recurse once for each level.
const maxRequestDepth = 256

type rpcEnvelope struct {
	JSON any `json:"json"`
}

// decodeEnvelope decodes one RPC request body. An empty body is the envelope {}. A body that nests
// deeper than maxRequestDepth, or that has data after its JSON value, is malformed.
func decodeEnvelope(body []byte) (rpcEnvelope, error) {
	var envelope rpcEnvelope
	if len(body) == 0 {
		return envelope, nil
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	value, err := readRequestValue(decoder, 0)
	if err != nil {
		return envelope, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return envelope, errMalformedRequest
	}
	members, ok := value.(map[string]any)
	if !ok {
		return envelope, errors.New("request envelope must be an object")
	}
	envelope.JSON = members["json"]
	return envelope, nil
}

func readRequestValue(decoder *json.Decoder, depth int) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, errMalformedRequest
	}
	switch value := token.(type) {
	case json.Number:
		return readNumber(value)
	case json.Delim:
		if depth >= maxRequestDepth {
			return nil, fmt.Errorf("request body nests deeper than %d levels", maxRequestDepth)
		}
		var result any
		if value == '{' {
			object := make(map[string]any)
			for decoder.More() {
				key, err := decoder.Token()
				name, ok := key.(string)
				if _, exists := object[name]; err != nil || !ok || exists {
					return nil, errMalformedRequest
				}
				child, err := readRequestValue(decoder, depth+1)
				if err != nil {
					return nil, err
				}
				object[name] = child
			}
			result = object
		} else {
			array := []any{}
			for decoder.More() {
				child, err := readRequestValue(decoder, depth+1)
				if err != nil {
					return nil, err
				}
				array = append(array, child)
			}
			result = array
		}
		if _, err := decoder.Token(); err != nil {
			return nil, errMalformedRequest
		}
		return result, nil
	default:
		return value, nil
	}
}

// maxRequestIDBytes is the audit request ID bound of the SQL audit functions, in UTF-8 bytes.
const maxRequestIDBytes = 512

// oversizedRequestID reports whether a mutation's audit request ID exceeds maxRequestIDBytes.
// JSON Schema measures strings in characters, so the generated validator cannot state this bound.
func oversizedRequestID(input any) bool {
	document, ok := input.(map[string]any)
	if !ok {
		return false
	}
	audit, ok := document["audit"].(map[string]any)
	if !ok {
		return false
	}
	requestID, ok := audit["requestId"].(string)
	return ok && len(requestID) > maxRequestIDBytes
}

func assignActor(input any, actor string) {
	document, ok := input.(map[string]any)
	if !ok {
		return
	}
	audit, ok := document["audit"].(map[string]any)
	if ok {
		audit["actor"] = actor
	}
}

// crossOriginRead reports a request whose Origin names another origin. A browser sends Origin on
// every cross-origin fetch, so a host CORS policy cannot expose a read to a foreign page. A
// top-level navigation sends none.
func crossOriginRead(request *http.Request) bool {
	_, present := request.Header["Origin"]
	return present && !sameOrigin(request)
}

func sameOrigin(request *http.Request) bool {
	// Two Origin headers name no single origin, so neither one can pass.
	if len(request.Header.Values("Origin")) != 1 {
		return false
	}
	origin := request.Header.Get("Origin")
	// url.Parse, not request.URL.Parse: a relative reference such as "null" must not resolve
	// against the request URL and pass as this origin.
	parsed, err := url.Parse(origin)
	// An origin is a scheme and an authority, with no path, query, fragment, or user.
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.User != nil || !strings.EqualFold(origin, parsed.Scheme+"://"+parsed.Host) {
		return false
	}
	scheme := request.URL.Scheme
	if scheme == "" {
		if request.TLS != nil {
			scheme = "https"
		} else {
			scheme = "http"
		}
	}
	// Letter case and a default port do not change an origin.
	return canonicalHost(parsed.Host, parsed.Scheme) == canonicalHost(request.Host, scheme)
}

func (host *handler) serveApplication(response http.ResponseWriter, actor string, restricted bool) {
	assets, err := host.bundle()
	if err != nil {
		// The error can name a file of the bundle, so it stays in the log.
		slog.Error("dashboard bundle could not be read", "error", err)
		writeJSON(response, http.StatusInternalServerError, map[string]any{"error": "Internal server error"})
		return
	}
	template := string(assets["app/index.html"])
	config := map[string]any{
		"basePath":         host.basePath,
		"rpcUrl":           host.basePath + "/rpc",
		"auditActor":       actor,
		"workhorseVersion": workhorse.Version,
		"authentication":   nil,
		"demoTools":        !restricted && host.options.Procedures["enqueueTest"] != nil,
		"workspaces":       []any{},
		"workspace":        nil,
	}
	encoded, _ := json.Marshal(config)
	modules := strings.Builder{}
	for _, source := range host.options.BrowserModules {
		fmt.Fprintf(&modules, `<script type="module" src="%s"></script>`, html.EscapeString(source))
	}
	page := strings.Replace(template, "/*__WORKHORSE_RUNTIME_CONFIG__*/", "window.workhorseDashboard = "+string(encoded), 1)
	page = strings.Replace(page, "<!--__WORKHORSE_BROWSER_MODULES__-->", modules.String(), 1)
	response.Header().Set("Content-Type", "text/html; charset=utf-8")
	response.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(response, page)
}

func (host *handler) serveAsset(response http.ResponseWriter, name string) {
	clean := path.Clean(name)
	if clean != name || strings.HasPrefix(clean, "../") {
		http.NotFound(response, nil)
		return
	}
	assets, err := host.bundle()
	if err != nil {
		// The error can name a file of the bundle, so it stays in the log.
		slog.Error("dashboard bundle could not be read", "error", err)
		writeJSON(response, http.StatusInternalServerError, map[string]any{"error": "Internal server error"})
		return
	}
	data, ok := assets["app/"+name]
	if !ok {
		http.NotFound(response, nil)
		return
	}
	if contentType := contentTypes[path.Ext(name)]; contentType != "" {
		response.Header().Set("Content-Type", contentType)
	}
	response.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	_, _ = response.Write(data)
}

func (host *handler) bundle() (map[string][]byte, error) {
	host.assetsOnce.Do(func() {
		manifestData, err := Files.ReadFile("bundle.json")
		if err != nil {
			host.assetsErr = err
			return
		}
		var manifest struct {
			Archive string `json:"archive"`
		}
		if err := json.Unmarshal(manifestData, &manifest); err != nil {
			host.assetsErr = err
			return
		}
		archive, err := Files.Open(manifest.Archive)
		if err != nil {
			host.assetsErr = err
			return
		}
		defer archive.Close()
		gzipReader, err := gzip.NewReader(archive)
		if err != nil {
			host.assetsErr = err
			return
		}
		defer gzipReader.Close()
		result := make(map[string][]byte)
		reader := tar.NewReader(gzipReader)
		for {
			header, err := reader.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				host.assetsErr = err
				return
			}
			if header.Typeflag != tar.TypeReg {
				continue
			}
			data, err := io.ReadAll(reader)
			if err != nil {
				host.assetsErr = err
				return
			}
			result[header.Name] = data
		}
		host.assets = result
	})
	return host.assets, host.assetsErr
}

func writeJSON(response http.ResponseWriter, status int, value any) {
	response.Header().Set("Content-Type", "application/json; charset=utf-8")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(value)
}

func writeRPCError(response http.ResponseWriter, status int, code, message string) {
	writeRPCErrorData(response, status, code, message, nil)
}

func writeRPCErrorData(response http.ResponseWriter, status int, code, message string, data any) {
	failure := map[string]any{
		"defined": false, "code": code, "status": status, "message": message,
	}
	if data != nil {
		failure["data"] = data
	}
	writeJSON(response, status, map[string]any{"json": failure})
}

func copyResponse(destination http.ResponseWriter, source *http.Response) {
	for name, values := range source.Header {
		for _, value := range values {
			destination.Header().Add(name, value)
		}
	}
	destination.WriteHeader(source.StatusCode)
	if source.Body != nil {
		defer source.Body.Close()
		_, _ = io.Copy(destination, source.Body)
	}
}
