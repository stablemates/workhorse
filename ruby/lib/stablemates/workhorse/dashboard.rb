# frozen_string_literal: true

require "cgi/escape"
require "json"
require "rubygems/package"
require "stringio"
require "time"
require "uri"
require "zlib"

module Stablemates
  module Workhorse
    # A Rack application serving one embedded dashboard and its dashboard/v1 RPC contract.
    #
    # Mount it in any Rack stack, such as a Rails route or +Rack::Builder#map+. +path+ is the full
    # request path it answers under, so it must equal the mount point.
    #
    # +authorize+ receives the Rack env and returns a Principal, +true+ to accept with the default
    # actor, +false+ or +nil+ to answer 401, or a Rack response to return as-is. +allowed_hosts+ lists the
    # +host[:port]+ values the dashboard answers to. When set, a request whose +Host+ is not listed
    # receives 421 Misdirected Request before +authorize+ runs. Letter case and a default port do
    # not matter. Leave it empty when the embedding application already validates +Host+.
    class Dashboard
      # Identity established by the embedding application's authorization boundary.
      Principal = Data.define(:actor)

      # A dashboard/v1 procedure refused its request with an RPC status and code.
      class RpcError < StandardError
        attr_reader :status, :code, :data

        def initialize(status, code, message, data = nil)
          @status = status
          @code = code
          @data = data
          super(message)
        end

        def self.not_found(message) = new(404, "NOT_FOUND", message)
      end
    end
  end
end

require_relative "dashboard/v1_generated"
require_relative "dashboard/validator"
require_relative "dashboard/backend"
require_relative "dashboard/request_numbers"

module Stablemates
  module Workhorse
    class Dashboard
      MUTATIONS = V1::MUTATIONS
      OPTIONAL_MUTATIONS = %w[enqueueTest setSchedulePaused].freeze
      CONTENT_TYPES = {
        ".css" => "text/css; charset=utf-8",
        ".html" => "text/html; charset=utf-8",
        ".js" => "text/javascript; charset=utf-8",
        ".png" => "image/png",
        ".svg" => "image/svg+xml",
        ".woff2" => "font/woff2"
      }.freeze
      JSON_TYPE = "application/json; charset=utf-8"
      # The largest RPC request body the dashboard reads, the same bound the Go and Rust hosts apply.
      MAX_REQUEST_BYTES = 2 << 20
      UNVERIFIED_COMPATIBILITY =
        "Unable to verify Workhorse schema compatibility because the database query failed."
      DEFAULT_PORTS = {"http" => ":80", "https" => ":443"}.freeze
      # Characters escaped in the runtime configuration so it cannot close its inline script.
      SCRIPT_ESCAPES = {"<" => "\\u003c", ">" => "\\u003e", "&" => "\\u0026",
                        " " => "\\u2028", " " => "\\u2029"}.freeze
      TOO_SMALL_PAGE = {
        "issues" => [{"origin" => "number", "code" => "too_small", "minimum" => 1, "inclusive" => true,
                      "path" => ["page"], "message" => "Too small: expected number to be >=1"}]
      }.freeze
      MISSING_FEATURE = {
        "issues" => [{"code" => "custom", "path" => ["feature"],
                      "message" => "The feature demo kind requires a feature family"}]
      }.freeze
      # The audit request ID bound of the SQL audit functions, in UTF-8 bytes. JSON Schema measures
      # strings in characters, so the request schema cannot state this bound.
      MAX_REQUEST_ID_BYTES = 512
      OVERSIZED_REQUEST_ID = {
        "issues" => [{"code" => "custom", "path" => ["audit", "requestId"],
                      "message" => "The request ID must contain at most 512 UTF-8 bytes"}]
      }.freeze
      # An ArgumentError from an application procedure. It gets the fixed 500 answer, because its
      # message can name a path or a database address. Its cause keeps the original error.
      class ApplicationProcedureError < StandardError; end

      # The lib directory of the gem, with a final separator.
      LIBRARY_ROOT = File.join(File.expand_path("../..", __dir__), "")

      private_constant :MUTATIONS, :OPTIONAL_MUTATIONS, :CONTENT_TYPES, :JSON_TYPE, :MAX_REQUEST_BYTES,
        :UNVERIFIED_COMPATIBILITY, :DEFAULT_PORTS, :SCRIPT_ESCAPES, :TOO_SMALL_PAGE, :MISSING_FEATURE,
        :MAX_REQUEST_ID_BYTES, :OVERSIZED_REQUEST_ID, :ApplicationProcedureError, :LIBRARY_ROOT

      attr_reader :base_path

      # How long one dashboard read can run, in milliseconds: the DASHBOARD_STATEMENT_TIMEOUT_MS
      # default of the TypeScript host.
      DEFAULT_STATEMENT_TIMEOUT_MS = 15_000

      # +executor+ is a PG::Connection, a ConnectionPool of them, or any object whose +with+
      # yields one. A control runs on its own in autocommit. A read runs in its own read-only
      # transaction, and PostgreSQL cancels a read that runs longer than +statement_timeout_ms+.
      # The procedure then answers the TIMEOUT RPC error with status 408. A connection inside a
      # caller transaction runs the read in that transaction with no bound. On one PG::Connection,
      # the dashboard runs one procedure at a time.
      #
      # +redact_error_stacks+ removes the stack of each worker error from task detail, the event
      # feed, and event detail, also from +details.error+ of a +failed+ or +retry_scheduled+ event.
      # The event search then does not match a withheld stack. A request cannot change it. The
      # default +false+ returns each error as stored.
      #
      # +logger+ receives the events of each control action, as the +logger:+ of Queue.new and
      # Admin.new does. Without one, the dashboard writes no record.
      def initialize(executor, authorize:, path: "/workhorse", environment: "development", audit_actor: nil,
        read_only: false, admin_actors: nil, browser_modules: [], configured_workers: [], maintenance_loops: nil,
        enqueue_test: nil, set_schedule_paused: nil, allowed_hosts: [], procedures: {},
        statement_timeout_ms: DEFAULT_STATEMENT_TIMEOUT_MS, redact_error_stacks: false, logger: nil)
        raise ArgumentError, "authorize must respond to call" unless authorize.respond_to?(:call)
        unless statement_timeout_ms.is_a?(Integer) && statement_timeout_ms.positive?
          raise ArgumentError, "statement_timeout_ms must be a positive Integer"
        end

        @executor = Executor.for(executor)
        @base_path = Dashboard.normalize_path(path)
        @allowed_hosts = Dashboard.allowed_hosts(allowed_hosts)
        @authorize = authorize
        @audit_actor = audit_actor
        @read_only = read_only
        unless admin_actors.nil?
          raise ArgumentError, "admin_actors must be an array" unless admin_actors.is_a?(Array)

          @admin_actors = admin_actors.map do |actor|
            unless actor_text?(actor) && actor.each_codepoint.any? { |symbol| symbol > 32 }
              raise ArgumentError, "admin_actors must contain nonblank actor names"
            end
            actor.dup.freeze
          end.freeze
        end
        @browser_modules = browser_modules.dup.freeze
        extensions = procedures.to_h { |name, handler| [name.to_s, handler] }
        extensions["enqueueTest"] = enqueue_test if enqueue_test
        extensions["setSchedulePaused"] = set_schedule_paused if set_schedule_paused
        overrides = extensions.transform_values { |handler| application_procedure(handler) }
        procedures_for = lambda do |restricted|
          Backend.new(@executor, environment: environment, configured_workers: configured_workers,
            maintenance_loops: maintenance_loops || {"tickIntervalMs" => 1_000}, read_only: restricted,
            statement_timeout_ms: statement_timeout_ms, redact_error_stacks: redact_error_stacks, logger: logger)
            .procedures.merge(overrides).freeze
        end
        @procedures = procedures_for.call(read_only)
        @restricted = (@admin_actors && !read_only) ? procedures_for.call(true) : @procedures
        @lock = Mutex.new
        # A read runs as several statements in one transaction. On one caller-owned PG::Connection,
        # the dashboard runs one procedure at a time, so a statement of another request cannot run
        # inside that transaction. A pool lends each request a connection of its own.
        @connection_lock = executor.is_a?(PG::Connection) ? Mutex.new : nil
        @compatible = false
        @assets = nil
      end

      def owns?(path) = path == @base_path || path.start_with?("#{@base_path}/")

      # The Rack entry point.
      def call(env)
        path = "#{env["SCRIPT_NAME"]}#{env["PATH_INFO"]}"
        return json(404, {"error" => "Not Found"}) unless owns?(path)

        # A name the dashboard does not answer to may resolve to this listener, so its requests are
        # refused before any credential or session is consulted.
        if !@allowed_hosts.empty? &&
            !@allowed_hosts.include?(Dashboard.canonical_host(env["HTTP_HOST"].to_s, scheme(env)))
          return json(421, {"error" => "Misdirected Request"})
        end

        authorization = @authorize.call(env)
        return authorization if authorization.is_a?(Array)
        return json(401, {"error" => "Unauthorized"}) unless authorization

        # A verified principal names the actor; the audit actor stands in only for a bare true.
        actor = (authorization == true) ? (@audit_actor || "dashboard") : authorization.actor
        return json(403, {"error" => "Forbidden"}) if @admin_actors && !actor_text?(actor)
        begin
          assert_compatible
        rescue CompatibilityError => e
          return json(503, {"error" => e.message})
        rescue => e
          # A driver error can name the database host, user, or path, so it stays in the log.
          env["rack.errors"]&.puts("workhorse dashboard: schema compatibility check failed: #{e.class}: #{e.message}")
          return json(503, {"error" => UNVERIFIED_COMPATIBILITY})
        end

        rpc_prefix = "#{@base_path}/rpc/dashboard/"
        if !path.start_with?(rpc_prefix) && cross_origin_read?(env)
          return json(403, {"error" => "A same-origin request is required"})
        end

        # A mounting stack may hand over the mount point itself as SCRIPT_NAME plus a PATH_INFO of "/".
        return [302, {"location" => "#{@base_path}/tasks"}, []] if [@base_path, "#{@base_path}/"].include?(path)
        return asset(path[(@base_path.length + 1)..]) if path.start_with?("#{@base_path}/assets/")

        restricted = @admin_actors && (@read_only || !authorization.is_a?(Principal) || !@admin_actors.include?(actor))
        return rpc(env, path.delete_prefix(rpc_prefix), actor, restricted) if path.start_with?(rpc_prefix)

        application(actor, restricted)
      end

      # "" for the root, otherwise "/" followed by the non-empty segments of +path+.
      def self.normalize_path(path) # :nodoc:
        segments = path.to_s.split("/").reject(&:empty?)
        segments.empty? ? "" : "/#{segments.join("/")}"
      end

      # Lowercase a host[:port] and drop the default port, so one address has one spelling.
      def self.canonical_host(host, scheme) # :nodoc:
        host = host.downcase
        default = DEFAULT_PORTS[scheme]
        host = host.delete_suffix(default) if default
        "#{scheme}://#{host}"
      end

      def self.allowed_hosts(entries) # :nodoc:
        entries.each_with_object(Set.new) do |entry, allowed|
          parsed = begin
            URI.parse("http://#{entry}")
          rescue URI::InvalidURIError
            nil
          end
          bare = parsed && !entry.include?("@") && parsed.userinfo.nil? && parsed.path.empty? &&
            parsed.query.nil? && parsed.fragment.nil? && !parsed.host.to_s.empty? &&
            [parsed.host, "#{parsed.host}:#{parsed.port}"].include?(entry)
          raise ArgumentError, "dashboard allowed host must be a bare host[:port]: #{entry.inspect}" unless bare

          allowed << canonical_host(entry, "http")
          allowed << canonical_host(entry, "https")
        end.freeze
      end

      private

      def on_connection(&) = @connection_lock ? @connection_lock.synchronize(&) : yield

      # A refusal is not cached, so the dashboard recovers once an operator migrates the schema.
      def assert_compatible
        return if @compatible

        @lock.synchronize do
          next if @compatible

          code = on_connection { Compatibility.evaluate(@executor) }
          raise CompatibilityError, code if code

          @compatible = true
        end
      end

      # An application procedure answers with a message only through RpcError. Each other error
      # gets the fixed 500 answer, also an ArgumentError or a JSON::ParserError, which are the
      # types of the host's own input errors.
      def application_procedure(handler)
        lambda do |input, actor|
          handler.call(input, actor)
        rescue RpcError
          raise
        rescue => e
          raise ApplicationProcedureError, e.class.name
        end
      end

      # Whether code of the gem raised +error+, not a driver or a library. Only such an error
      # carries a message that Workhorse wrote.
      def raised_by_workhorse?(error)
        path = error.backtrace_locations&.first&.absolute_path
        !path.nil? && path.start_with?(LIBRARY_ROOT)
      end

      def actor_text?(actor)
        actor.is_a?(String) && (actor.ascii_only? || (actor.encoding == Encoding::UTF_8 && actor.valid_encoding?))
      end

      def rpc(env, procedure, actor, restricted)
        unless env["REQUEST_METHOD"] == "POST"
          return rpc_error(405, "METHOD_NOT_SUPPORTED", "Method Not Supported", headers: {"allow" => "POST"})
        end
        if !MUTATIONS.include?(procedure) && cross_origin_read?(env)
          return json(403, {"error" => "A same-origin request is required"})
        end

        if MUTATIONS.include?(procedure)
          return json(403, {"error" => "A same-origin mutation request is required"}) unless same_origin?(env)
          return rpc_error(403, "FORBIDDEN", "This dashboard is read-only") if @read_only || restricted
        end
        return rpc_error(404, "NOT_FOUND", "Procedure not found") if @admin_actors && !V1::PROCEDURES.include?(procedure)

        handler = (restricted ? @restricted : @procedures)[procedure]
        if handler.nil?
          if OPTIONAL_MUTATIONS.include?(procedure)
            return rpc_error(403, "FORBIDDEN", "This dashboard host does not provide the #{procedure} action")
          end

          return rpc_error(404, "NOT_FOUND", "Procedure not found")
        end

        body = read_body(env)
        return rpc_error(413, "PAYLOAD_TOO_LARGE", "Payload Too Large") if body.nil?

        input = nil
        calling = false
        begin
          text = body.empty? ? "{}" : body
          # Each number reads as JSON.parse reads it in the TypeScript host (ADR 0132).
          envelope = RequestNumbers.parse(text)
          raise InputValidationError, "request envelope must be an object" unless envelope.is_a?(Hash)

          input = envelope["json"]
          Validator.validate(procedure, input)
          input = Validator.declared_only(procedure, input)
          validate_procedure_input(procedure, input)

          input = input.merge("audit" => input["audit"].merge("actor" => actor)) if input.is_a?(Hash) && input["audit"].is_a?(Hash)
          calling = true
          result = on_connection { handler.call(input, actor) }
        rescue InputValidationError => e
          if procedure == "tasks" && input.is_a?(Hash) && Validator.integer?(input["page"]) && input["page"] < 1
            return rpc_error(400, "BAD_REQUEST", "Input validation failed", TOO_SMALL_PAGE)
          end

          return rpc_error(400, "BAD_REQUEST", e.message)
        rescue JSON::ParserError, ArgumentError => e
          # A refused input keeps its message only when the host or Workhorse wrote it. A driver or
          # a library can put a stored value or an address in its message.
          if calling && !raised_by_workhorse?(e)
            env["rack.errors"]&.puts("workhorse dashboard: procedure #{procedure} failed: #{e.class}: #{e.message}")
            return rpc_error(500, "INTERNAL_SERVER_ERROR", "Internal server error")
          end

          return rpc_error(400, "BAD_REQUEST", e.message)
        rescue RpcError => e
          return rpc_error(e.status, e.code, e.message, e.data)
        rescue => e
          # The error text can name a path or a database address, so it stays in the log.
          failure = e.is_a?(ApplicationProcedureError) ? e.cause : e
          env["rack.errors"]&.puts("workhorse dashboard: procedure #{procedure} failed: #{failure.class}: #{failure.message}")
          return rpc_error(500, "INTERNAL_SERVER_ERROR", "Internal server error")
        end
        json(200, result.nil? ? {} : {"json" => result})
      end

      # Enforces cross-field and byte-length rules that JSON Schema cannot state.
      def validate_procedure_input(procedure, input)
        return unless input.is_a?(Hash)

        case procedure
        when "enqueueTest"
          if input["kind"] == "feature" && !input.key?("feature")
            raise RpcError.new(400, "BAD_REQUEST", "Input validation failed", MISSING_FEATURE)
          end
        when "events"
          validate_events_range(input)
        when "overrideMaintenancePolicy", "overrideRetentionPolicy", "previewRetentionPolicy"
          validate_policy_definition(procedure, input["definition"])
        end
        return unless MUTATIONS.include?(procedure) && oversized_request_id?(input)

        raise RpcError.new(400, "BAD_REQUEST", "Input validation failed", OVERSIZED_REQUEST_ID)
      end

      def validate_events_range(input)
        range_start = input["rangeStart"]
        range_end = input["rangeEnd"]
        if range_start.nil? != range_end.nil?
          missing = range_start.nil? ? "rangeStart" : "rangeEnd"
          raise RpcError.new(400, "BAD_REQUEST", "Input validation failed",
            custom_issue([missing], "rangeStart and rangeEnd must be supplied together"))
        elsif !range_start.nil? && !range_end.nil? && Time.iso8601(range_start) >= Time.iso8601(range_end)
          raise RpcError.new(400, "BAD_REQUEST", "Input validation failed",
            custom_issue(["rangeEnd"], "rangeEnd must be later than rangeStart"))
        end
      end

      def validate_policy_definition(procedure, definition)
        return unless definition.is_a?(Hash)

        if definition.empty?
          raise RpcError.new(400, "BAD_REQUEST", "Input validation failed",
            custom_issue(["definition"], "At least one setting is required"))
        end
        return unless procedure == "overrideMaintenancePolicy" && definition.key?("statisticsRollupIntervalMs")

        interval = definition["statisticsRollupIntervalMs"]
        return if interval == 0 || interval >= 1_000

        raise RpcError.new(400, "BAD_REQUEST", "Input validation failed",
          custom_issue(["definition", "statisticsRollupIntervalMs"], "Use 0 to opt out or at least 1000"))
      end

      def custom_issue(path, message)
        {"issues" => [{"code" => "custom", "path" => path, "message" => message}]}
      end

      # At most MAX_REQUEST_BYTES of the request body, or nil for a body that is larger.
      def oversized_request_id?(input)
        request_id = input.is_a?(Hash) && input["audit"].is_a?(Hash) && input["audit"]["requestId"]
        request_id.is_a?(String) && request_id.bytesize > MAX_REQUEST_ID_BYTES
      end

      def read_body(env)
        declared = env["CONTENT_LENGTH"].to_s
        unless declared.empty?
          return nil unless declared.match?(/\A\d+\z/) && declared.to_i <= MAX_REQUEST_BYTES
        end

        body = env["rack.input"]&.read(MAX_REQUEST_BYTES + 1).to_s
        (body.bytesize > MAX_REQUEST_BYTES) ? nil : body
      end

      # A browser sends Origin on every cross-origin fetch, so a host CORS policy cannot expose a read
      # to a foreign page. A top-level navigation sends none.
      def cross_origin_read?(env) = env.key?("HTTP_ORIGIN") && !same_origin?(env)

      def same_origin?(env)
        origin = env["HTTP_ORIGIN"]
        return false unless origin.is_a?(String)

        parsed = URI.parse(origin)
        return false if parsed.scheme.nil? || parsed.host.nil? || parsed.host.empty?

        # An origin is a scheme and an authority, with no path, query, fragment, or user.
        netloc = origin.sub(%r{\A#{Regexp.escape(parsed.scheme)}://}i, "")
        return false if netloc.match?(%r{[/?#@]}) || netloc == origin

        # Letter case and a default port do not change an origin.
        Dashboard.canonical_host(netloc, parsed.scheme.downcase) ==
          Dashboard.canonical_host(env["HTTP_HOST"].to_s, scheme(env))
      rescue URI::InvalidURIError
        false
      end

      def scheme(env) = (env["rack.url_scheme"] || "http").to_s

      def application(actor, restricted)
        config = {
          "basePath" => @base_path,
          "rpcUrl" => "#{@base_path}/rpc",
          "auditActor" => actor,
          "workhorseVersion" => VERSION,
          "authentication" => nil,
          "demoTools" => !restricted && @procedures.key?("enqueueTest"),
          "workspaces" => [],
          "workspace" => nil
        }
        modules = @browser_modules.map { |source|
          %(<script type="module" src="#{CGI.escapeHTML(source)}"></script>)
        }.join
        html = bundle_files.fetch("app/index.html").dup.force_encoding(Encoding::UTF_8)
          .sub("/*__WORKHORSE_RUNTIME_CONFIG__*/") {
            "window.workhorseDashboard = #{JSON.generate(config).gsub(/[<>&  ]/, SCRIPT_ESCAPES)}"
          }
          .sub("<!--__WORKHORSE_BROWSER_MODULES__-->") { modules }
        [200, {"content-type" => "text/html; charset=utf-8", "cache-control" => "no-store"}, [html]]
      end

      def asset(name)
        return json(404, {"error" => "Not Found"}) if name.split("/").include?("..") || name.start_with?("/")

        data = bundle_files["app/#{name}"]
        return json(404, {"error" => "Not Found"}) if data.nil?

        type = CONTENT_TYPES.fetch(File.extname(name), "application/octet-stream")
        [200, {"content-type" => type, "cache-control" => "public, max-age=31536000, immutable"}, [data]]
      end

      # The browser bundle's files by archive path, unpacked once from the gem.
      def bundle_files
        @assets || @lock.synchronize do
          @assets ||= begin
            directory = File.join(__dir__, "dashboard")
            manifest = JSON.parse(File.read(File.join(directory, "bundle.json")))
            archive = File.binread(File.join(directory, manifest.fetch("archive")))
            files = {}
            Zlib::GzipReader.wrap(StringIO.new(archive)) do |gzip|
              Gem::Package::TarReader.new(gzip) do |tar|
                tar.each { |entry| files[entry.full_name.delete_prefix("./")] = entry.read.to_s if entry.file? }
              end
            end
            files.freeze
          end
        end
      end

      def json(status, value, headers = {})
        [status, headers.merge("content-type" => JSON_TYPE), [JSON.generate(value)]]
      end

      def rpc_error(status, code, message, data = nil, headers: {})
        error = {"defined" => false, "code" => code, "status" => status, "message" => message}
        error["data"] = data unless data.nil?
        json(status, {"json" => error}, headers)
      end
    end
  end
end
