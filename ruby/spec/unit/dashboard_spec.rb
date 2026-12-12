# frozen_string_literal: true

require "json"
require "stringio"

RSpec.describe W::Dashboard do
  # Reports a schema the client cannot use.
  let(:uninstalled) do
    Class.new(W::Executor) {
      def initialize = super(nil)

      def rows(_sql, _params = []) = []
    }.new
  end

  let(:audit) { {"actor" => "browser", "reason" => "Maintenance window", "requestId" => "req-1"} }

  def dashboard(executor = FakeExecutor.new, authorize: ->(_env) { W::Dashboard::Principal.new("operator") }, **options)
    described_class.new(executor, authorize: authorize, **options)
  end

  def env_for(path, method: "GET", body: nil, origin: :same, host: "dashboard.test")
    env = {
      "REQUEST_METHOD" => method, "SCRIPT_NAME" => "", "PATH_INFO" => path, "rack.url_scheme" => "http",
      "HTTP_HOST" => host, "rack.input" => StringIO.new(body.nil? ? "" : JSON.generate(body))
    }
    env["HTTP_ORIGIN"] = (origin == :same) ? "http://#{host}" : origin if origin
    env
  end

  def rpc(app, procedure, input, **options)
    status, headers, chunks = app.call(env_for("/workhorse/rpc/dashboard/#{procedure}", method: "POST",
      body: {"json" => input}, **options))
    expect(headers["content-type"]).to eq("application/json; charset=utf-8")
    [status, JSON.parse(chunks.join)]
  end

  describe "request routing" do
    it "refuses invalid actor text before it serves a page" do
      [42, "\xff".b, "\xff".b.force_encoding("UTF-8")].each do |actor|
        expect { dashboard(admin_actors: [actor]) }.to raise_error(ArgumentError)
        app = dashboard(admin_actors: ["admin"], authorize: ->(_env) { W::Dashboard::Principal.new(actor) })
        expect(app.call(env_for("/workhorse/tasks")).first).to eq(403)
      end
    end

    it "limits controls to a verified admin on a writable host" do
      admins = ["operator"]
      expect { dashboard(admin_actors: [" \t"]) }.to raise_error(ArgumentError)
      [dashboard(admin_actors: admins, authorize: ->(_env) { true }, audit_actor: "operator", enqueue_test: ->(*) { raise }),
        dashboard(admin_actors: admins, read_only: true, enqueue_test: ->(*) { raise }),
        dashboard(admin_actors: [], enqueue_test: ->(*) { raise })].each do |app|
        expect(app.call(env_for("/workhorse/tasks"))[2].join).to include('"demoTools":false')
        expect(rpc(app, "enqueueTest", {}).last.dig("json", "message")).to eq("This dashboard is read-only")
      end
      app = dashboard(admin_actors: admins, procedures: {custom: ->(*) { raise }})
      expect(rpc(app, "custom", {}).first).to eq(404)
    end

    it "answers 404 for a path outside its mount point" do
      status, = dashboard.call(env_for("/elsewhere"))

      expect(status).to eq(404)
    end

    it "redirects its root to the task list" do
      status, headers, = dashboard.call(env_for("/workhorse"))

      expect([status, headers["location"]]).to eq([302, "/workhorse/tasks"])
    end

    it "serves the application shell for a client-side route" do
      status, headers, chunks = dashboard(environment: "production").call(env_for("/workhorse/tasks/abc"))

      expect(status).to eq(200)
      expect(headers["content-type"]).to eq("text/html; charset=utf-8")
      expect(headers["cache-control"]).to eq("no-store")
      expect(chunks.join).to include(%("basePath":"/workhorse"), %("auditActor":"operator"), %("demoTools":false))
    end

    it "serves a bundled asset with an immutable cache policy and refuses traversal" do
      shell = dashboard.call(env_for("/workhorse/tasks"))[2].join
      asset = shell[%r{\./assets/[^"]+\.js}].delete_prefix(".")
      status, headers, = dashboard.call(env_for("/workhorse#{asset}"))

      expect([status, headers["content-type"]]).to eq([200, "text/javascript; charset=utf-8"])
      expect(headers["cache-control"]).to eq("public, max-age=31536000, immutable")
      expect(dashboard.call(env_for("/workhorse/assets/../index.html"))[0]).to eq(404)
      expect(dashboard.call(env_for("/workhorse/assets/missing.js"))[0]).to eq(404)
    end

    it "answers under a root mount point" do
      app = dashboard(path: "/")

      expect(app.call(env_for("/"))[1]["location"]).to eq("/tasks")
      expect(app.call(env_for("/tasks"))[0]).to eq(200)
    end
  end

  describe "the runtime configuration" do
    it "cannot close its inline script and escapes browser module sources" do
      app = dashboard(authorize: ->(_env) { true }, audit_actor: "</script><b>",
        browser_modules: [%(/ext.js?a=1&b="2")])
      html = app.call(env_for("/workhorse/tasks"))[2].join

      expect(html).not_to include("</script><b>")
      expect(html).to include(%("auditActor":"\\u003c/script\\u003e\\u003cb\\u003e"))
      expect(html).to include(%(<script type="module" src="/ext.js?a=1&amp;b=&quot;2&quot;"></script>))
    end

    it "advertises demo tools when enqueueTest is registered" do
      app = dashboard(enqueue_test: ->(_input, _actor) { {"taskId" => "x"} })

      expect(app.call(env_for("/workhorse/tasks"))[2].join).to include(%("demoTools":true))
    end
  end

  describe "authorization" do
    it "refuses a Host outside allowed_hosts before authorizing" do
      calls = 0
      app = described_class.new(FakeExecutor.new, authorize: ->(_env) { (calls += 1).positive? },
        allowed_hosts: ["Dashboard.Test:80"])

      expect(app.call(env_for("/workhorse/tasks", host: "attacker.test"))[0]).to eq(421)
      expect(calls).to eq(0)
      expect(app.call(env_for("/workhorse/tasks", host: "dashboard.test"))[0]).to eq(200)
    end

    it "rejects an allowed host that is not a bare host and port" do
      ["https://dashboard.test", "dashboard.test/path", "user@dashboard.test", ""].each do |entry|
        expect { dashboard(allowed_hosts: [entry]) }.to raise_error(ArgumentError, /bare host\[:port\]/)
      end
    end

    it "answers 401 when authorize refuses or returns nil and passes a Rack response through" do
      refused = described_class.new(FakeExecutor.new, authorize: ->(_env) { false })
      nil_auth = described_class.new(FakeExecutor.new, authorize: ->(_env) {})
      custom = described_class.new(FakeExecutor.new, authorize: ->(_env) { [302, {"location" => "/login"}, []] })

      expect(refused.call(env_for("/workhorse/tasks"))[0]).to eq(401)
      expect(nil_auth.call(env_for("/workhorse/tasks"))[0]).to eq(401)
      expect(custom.call(env_for("/workhorse/tasks"))[0..1]).to eq([302, {"location" => "/login"}])
    end

    it "answers 503 with the refusal while the schema is not usable" do
      status, _, chunks = dashboard(uninstalled).call(env_for("/workhorse/tasks"))

      expect(status).to eq(503)
      expect(JSON.parse(chunks.join)).to eq({"error" => "workhorse compatibility check refused: schema-not-installed"})
    end

    it "answers 503 with a generic message and logs an unexpected compatibility failure" do
      failing = Class.new(W::Executor) {
        def initialize = super(nil)

        def rows(_sql, _params = []) = raise(PG::ConnectionBad, "could not connect to db.internal:5432")
      }.new
      env = env_for("/workhorse/tasks").merge("rack.errors" => StringIO.new)

      status, _, chunks = dashboard(failing).call(env)

      expect(status).to eq(503)
      expect(JSON.parse(chunks.join)).to eq(
        {"error" => "Unable to verify Workhorse schema compatibility because the database query failed."}
      )
      expect(env["rack.errors"].string).to include("PG::ConnectionBad: could not connect to db.internal:5432")
    end
  end

  describe "procedure calls" do
    it "replaces the browser's audit actor with the authenticated actor" do
      received = nil
      app = dashboard(procedures: {setQueuePaused: ->(input, actor) {
        received = [input, actor]
        {"paused" => true}
      }})

      status, body = rpc(app, "setQueuePaused", {"queue" => "mail", "paused" => true, "audit" => audit})

      expect([status, body]).to eq([200, {"json" => {"paused" => true}}])
      expect(received).to eq([{"queue" => "mail", "paused" => true, "audit" => audit.merge("actor" => "operator")},
        "operator"])
    end

    it "uses the audit actor only when authorization names no principal" do
      actor = ->(**options) {
        received = nil
        app = dashboard(procedures: {setQueuePaused: ->(_input, given) { received = given }}, **options)
        rpc(app, "setQueuePaused", {"queue" => "mail", "paused" => true, "audit" => audit})
        received
      }

      expect(actor.call(audit_actor: "service-account")).to eq("operator")
      expect(actor.call(authorize: ->(_env) { true }, audit_actor: "service-account")).to eq("service-account")
      expect(actor.call(authorize: ->(_env) { true })).to eq("dashboard")
    end

    it "answers a tier switch and the guard that refused one" do
      tier = ->(answer) {
        executor = FakeExecutor.new { |sql, params| (sql == W::SqlCatalogue::SET_QUEUE_TIER) ? answer.call(params) : [] }
        status, body = rpc(dashboard(executor), "setQueueTier", {"queue" => "mail", "tier" => "fast", "audit" => audit})
        [status, body.dig("json", "status"), body.dig("json", "tier"), executor.statements.last&.last]
      }

      expect(tier.call(->(_params) { [{"tier" => "fast"}] }))
        .to eq([200, "set", "fast", ["mail", "fast", "operator", "Maintenance window"]])
      {"tier change" => "live_tasks", "concurrency policies" => "concurrency_policy",
       "rate-limit policies" => "rate_limit_policy"}.each do |feature, status|
        refused = tier.call(->(_params) { raise W::FastTierUnsupportedError.new("mail", feature, nil) })
        expect(refused[0..2]).to eq([200, status, nil])
      end
      expect(tier.call(->(_params) { raise W::FastTierUnsupportedError.new("mail", "signals", nil) })[0]).to eq(500)
      expect(rpc(dashboard, "setQueueTier", {"queue" => "mail", "tier" => "slow", "audit" => audit})[0]).to eq(400)
    end

    it "changes only the history settings that the request names" do
      executor = FakeExecutor.new do |sql, _params|
        (sql == W::SqlCatalogue::SET_QUEUE_HISTORY) ? [{"record_attempts" => "t", "record_claims" => "f"}] : []
      end

      status, body = rpc(dashboard(executor), "setQueueHistory",
        {"queue" => "mail", "recordAttempts" => true, "audit" => audit})

      expect([status, body]).to eq([200, {"json" => {"recordAttempts" => true, "recordClaims" => false}}])
      expect(executor.statements.last).to eq([W::SqlCatalogue::SET_QUEUE_HISTORY, ["mail", "true", nil]])
      expect(rpc(dashboard(read_only: true), "setQueueHistory", {"queue" => "mail", "audit" => audit})[0]).to eq(403)
    end

    it "refuses a mutation without a same-origin request" do
      status, body = rpc(dashboard, "setQueuePaused", {"queue" => "mail", "paused" => true, "audit" => audit},
        origin: "http://attacker.test")

      expect([status, body]).to eq([403, {"error" => "A same-origin mutation request is required"}])
      expect(rpc(dashboard, "setQueuePaused", {}, origin: nil)[0]).to eq(403)
    end

    # A host CORS policy with credentials would let a foreign page read these responses.
    it "refuses a page, an asset, or a read whose Origin names another origin" do
      ["http://attacker.test", "null", "not a url", ""].each do |origin|
        ["/workhorse", "/workhorse/tasks", "/workhorse/assets/index.js"].each do |path|
          status, _, chunks = dashboard.call(env_for(path, origin: origin))
          expect([status, JSON.parse(chunks.join)]).to eq([403, {"error" => "A same-origin request is required"}])
        end
        expect(rpc(dashboard, "meta", nil, origin: origin)).to eq([403, {"error" => "A same-origin request is required"}])
      end
    end

    it "compares the Origin without letter case or the default port, but refuses a path or a user" do
      ["http://dashboard.test", "HTTP://dashboard.test"].each do |origin|
        expect(dashboard.call(env_for("/workhorse/tasks", origin: origin, host: "DASHBOARD.test:80"))[0]).to eq(200)
      end
      ["http://dashboard.test/", "http://user@dashboard.test", "http://dashboard.test, http://attacker.test"].each do |origin|
        expect(dashboard.call(env_for("/workhorse/tasks", origin: origin))[0]).to eq(403)
      end
    end

    it "serves a page and a read without Origin or from the same origin" do
      [nil, :same].each do |origin|
        expect(dashboard.call(env_for("/workhorse", origin: origin))[0]).to eq(302)
        expect(dashboard.call(env_for("/workhorse/tasks", origin: origin))[0]).to eq(200)
        status, body = rpc(dashboard(environment: "production"), "meta", nil, origin: origin)
        expect([status, body]).to eq([200, {"json" => {"environment" => "production"}}])
      end
    end

    it "refuses a mutation on a read-only dashboard" do
      status, body = rpc(dashboard(read_only: true), "setQueuePaused",
        {"queue" => "mail", "paused" => true, "audit" => audit})

      expect(status).to eq(403)
      expect(body.dig("json", "message")).to eq("This dashboard is read-only")
    end

    it "refuses an optional mutation the host did not register and an unknown procedure" do
      status, body = rpc(dashboard, "enqueueTest", {"kind" => "success"})
      expect(status).to eq(403)
      expect(body).to eq("json" => {"defined" => false, "code" => "FORBIDDEN", "status" => 403,
                                    "message" => "This dashboard host does not provide the enqueueTest action"})
      expect(rpc(dashboard, "noSuchProcedure", nil)).to eq([404, {"json" => {"defined" => false,
                                                                             "code" => "NOT_FOUND", "status" => 404, "message" => "Procedure not found"}}])
    end

    it "refuses an optional mutation the host did not register as read-only on a read-only dashboard" do
      status, body = rpc(dashboard(read_only: true), "enqueueTest", {"kind" => "success"})

      expect(status).to eq(403)
      expect(body.dig("json", "message")).to eq("This dashboard is read-only")
    end

    it "answers 405 with Allow: POST for a method other than POST" do
      status, headers, = dashboard.call(env_for("/workhorse/rpc/dashboard/queues"))

      expect(status).to eq(405)
      expect(headers["allow"]).to eq("POST")
    end

    it "answers 400 for a malformed envelope or an input outside the schema" do
      env = env_for("/workhorse/rpc/dashboard/queues", method: "POST")
      env["rack.input"] = StringIO.new("{")

      expect(dashboard.call(env)[0]).to eq(400)
      expect(rpc(dashboard, "setQueuePaused", {"queue" => "", "paused" => true, "audit" => audit})[0]).to eq(400)
      expect(rpc(dashboard, "queues", {"unexpected" => true})[0]).to eq(400)
    end

    it "answers 413 before reading a body whose declared length is too large or malformed" do
      too_large = {"json" => {"defined" => false, "code" => "PAYLOAD_TOO_LARGE", "status" => 413,
                              "message" => "Payload Too Large"}}
      [((2 << 20) + 1).to_s, "12abc", "-1"].each do |declared|
        input = StringIO.new(JSON.generate({"json" => nil}))
        env = env_for("/workhorse/rpc/dashboard/queues", method: "POST")
          .merge("CONTENT_LENGTH" => declared, "rack.input" => input)

        status, _, chunks = dashboard.call(env)

        expect(status).to eq(413)
        expect(JSON.parse(chunks.join)).to eq(too_large)
        expect(input.pos).to eq(0)
      end
    end

    it "reads at most one byte past the bound of an undeclared body" do
      input = StringIO.new(" " * ((2 << 20) + 10))
      env = env_for("/workhorse/rpc/dashboard/queues", method: "POST").merge("rack.input" => input)

      expect(dashboard.call(env)[0]).to eq(413)
      expect(input.pos).to eq((2 << 20) + 1)
    end

    it "answers 500 without detail when a procedure fails" do
      app = dashboard(procedures: {queues: ->(_input, _actor) { raise "secret detail" }})

      status, body = rpc(app, "queues", nil)

      expect(status).to eq(500)
      expect(body.dig("json", "message")).to eq("Internal server error")
    end

    it "answers 500 without detail and logs the error when application code raises an ArgumentError" do
      marker = "application-marker db.internal:5432"
      internal = {"json" => {"defined" => false, "code" => "INTERNAL_SERVER_ERROR", "status" => 500,
                             "message" => "Internal server error"}}
      failing = ->(_input, _actor) { raise ArgumentError, marker }
      [
        [dashboard(read_only: true, procedures: {queues: failing}), "queues", nil],
        [dashboard(enqueue_test: failing), "enqueueTest", {"kind" => "success", "audit" => audit}]
      ].each do |app, procedure, input|
        errors = StringIO.new

        status, _, chunks = app.call(env_for("/workhorse/rpc/dashboard/#{procedure}", method: "POST",
          body: {"json" => input}).merge("rack.errors" => errors))

        expect(status).to eq(500)
        expect(JSON.parse(chunks.join)).to eq(internal)
        expect(errors.string).to include("ArgumentError: #{marker}")
      end
    end

    it "answers 500 without detail when application code raises a JSON::ParserError" do
      failing = ->(_input, _actor) { raise JSON::ParserError, "application-marker db.internal:5432" }

      status, body = rpc(dashboard(read_only: true, procedures: {queues: failing}), "queues", nil)

      expect(status).to eq(500)
      expect(body.dig("json", "message")).to eq("Internal server error")
    end

    it "answers 500 without detail when a driver raises an ArgumentError in a built-in procedure" do
      executor = FakeExecutor.new { |_sql, _params| raise ArgumentError, "driver-marker db.internal:5432" }

      status, body = rpc(dashboard(executor), "setQueueHistory",
        {"queue" => "mail", "recordAttempts" => true, "audit" => audit})

      expect(status).to eq(500)
      expect(body.dig("json", "message")).to eq("Internal server error")
    end

    it "keeps the message of an ArgumentError that Workhorse raises in a built-in procedure" do
      executor = FakeExecutor.new { |_sql, _params| W.checkpoint_input_fingerprint(Object.new) }

      status, body = rpc(dashboard(executor), "setQueueHistory",
        {"queue" => "mail", "recordAttempts" => true, "audit" => audit})

      expect(status).to eq(400)
      expect(body.dig("json", "message")).to eq("checkpoint input contains Object, which is not a JSON value")
    end

    it "keeps the message of its own input errors and of a deliberate RPC error" do
      env = env_for("/workhorse/rpc/dashboard/queues", method: "POST")
      env["rack.input"] = StringIO.new("{")
      status, _, chunks = dashboard.call(env)
      expect(status).to eq(400)
      expect(JSON.parse(chunks.join).dig("json", "code")).to eq("BAD_REQUEST")
      expect(JSON.parse(chunks.join).dig("json", "message")).not_to be_empty

      status, body = rpc(dashboard, "tasks", {"page" => 0})
      expect(status).to eq(400)
      expect(body.dig("json", "message")).to eq("Input validation failed")

      refusing = ->(_input, _actor) { raise W::Dashboard::RpcError.new(409, "CONFLICT", "Deliberate refusal") }
      status, body = rpc(dashboard(read_only: true, procedures: {queues: refusing}), "queues", nil)
      expect(status).to eq(409)
      expect(body.dig("json", "message")).to eq("Deliberate refusal")
    end

    it "enforces events rangeStart and rangeEnd pairing and ordering" do
      app = dashboard(procedures: {events: ->(input, _actor) { input }})
      t1 = "2026-08-15T12:00:00.000Z"
      t2 = "2026-08-15T14:00:00.000Z"

      expect(rpc(app, "events", {"rangeStart" => t1})[0]).to eq(400)
      expect(rpc(app, "events", {"rangeEnd" => t2})[0]).to eq(400)
      expect(rpc(app, "events", {"rangeStart" => t2, "rangeEnd" => t1})[0]).to eq(400)
      expect(rpc(app, "events", {"rangeStart" => t1, "rangeEnd" => t1})[0]).to eq(400)
      expect(rpc(app, "events", {"rangeStart" => t1, "rangeEnd" => t2})[0]).to eq(200)
    end

    it "rejects empty policy definitions and invalid statisticsRollupIntervalMs" do
      app = dashboard(procedures: {
        overrideMaintenancePolicy: ->(_input, _actor) {},
        overrideRetentionPolicy: ->(_input, _actor) {},
        previewRetentionPolicy: ->(_input, _actor) { {} }
      })

      expect(rpc(app, "overrideMaintenancePolicy", {"definition" => {}, "audit" => audit})[0]).to eq(400)
      expect(rpc(app, "overrideRetentionPolicy", {"definition" => {}, "audit" => audit})[0]).to eq(400)
      expect(rpc(app, "previewRetentionPolicy", {"definition" => {}})[0]).to eq(400)

      expect(rpc(app, "overrideMaintenancePolicy",
        {"definition" => {"statisticsRollupIntervalMs" => 500}, "audit" => audit})[0]).to eq(400)
      expect(rpc(app, "overrideMaintenancePolicy",
        {"definition" => {"statisticsRollupIntervalMs" => 0}, "audit" => audit})[0]).to eq(200)
      expect(rpc(app, "overrideMaintenancePolicy",
        {"definition" => {"statisticsRollupIntervalMs" => 1000}, "audit" => audit})[0]).to eq(200)
    end

    it "rejects whitespace-only strings on trimmed fields while keeping idempotencyKey untrimmed" do
      app = dashboard(procedures: {
        tasks: ->(_input, _actor) { {} },
        setQueuePaused: ->(_input, _actor) { {} },
        overrideMaintenancePolicy: ->(_input, _actor) {},
        signalTask: ->(_input, _actor) { {} }
      })
      uuid = "00000000-0000-4000-8000-000000000001"

      expect(rpc(app, "tasks", {"queue" => "   "})[0]).to eq(400)
      expect(rpc(app, "tasks", {"queue" => "\u00A0"})[0]).to eq(400)
      expect(rpc(app, "tasks", {"queue" => "\u2003\uFEFF\u2028"})[0]).to eq(400)
      expect(rpc(app, "tasks", {"tags" => ["   "]})[0]).to eq(400)
      expect(rpc(app, "setQueuePaused", {"queue" => "   ", "paused" => true, "audit" => audit})[0]).to eq(400)
      expect(rpc(app, "setQueuePaused",
        {"queue" => "mail", "paused" => true, "audit" => audit.merge("reason" => "   ")})[0]).to eq(400)
      expect(rpc(app, "overrideMaintenancePolicy",
        {"definition" => {"timezone" => "   "}, "audit" => audit})[0]).to eq(400)
      expect(rpc(app, "signalTask",
        {"id" => uuid, "name" => "go", "payload" => {}, "idempotencyKey" => " ", "audit" => audit})[0]).to eq(200)
    end

    it "refuses a number past the double range in each field, also in free JSON" do
      # JSON.parse in the TypeScript host reads such a number as infinity (ADR 0132).
      received = []
      record = ->(input, _actor) { received << input and {} }
      app = dashboard(procedures: {signalTask: record, completeHumanWait: record, tasks: record})
      post = lambda do |procedure, text|
        env = env_for("/workhorse/rpc/dashboard/#{procedure}", method: "POST")
        env["rack.input"] = StringIO.new(text)
        status, _headers, body = app.call(env)
        [status, JSON.parse(body.join)]
      end
      uuid = "00000000-0000-4000-8000-000000000001"
      overflow = (1 << 1024) - (1 << 970)
      signal = ->(payload) { %({"json":{"id":"#{uuid}","name":"go","payload":#{payload},"idempotencyKey":"k","audit":#{JSON.generate(audit)}}}) }
      refusal = [400, {"json" => {"defined" => false, "code" => "BAD_REQUEST", "status" => 400,
                                  "message" => "request body has a number past the double range"}}]

      expect(post.call("signalTask", signal.call(%({"count":#{overflow}})))).to eq(refusal)
      expect(post.call("signalTask", signal.call(%({"list":[1,{"n":-#{overflow}}]})))).to eq(refusal)
      expect(post.call("signalTask", signal.call(%({"n":1e400})))).to eq(refusal)
      expect(post.call("signalTask", signal.call(%({"n":-#{"9" * 1000}})))).to eq(refusal)
      expect(post.call("completeHumanWait", %({"json":{"id":"#{uuid}","name":"go","result":#{overflow},"idempotencyKey":"k","audit":#{JSON.generate(audit)}}}))).to eq(refusal)
      expect(post.call("tasks", %({"json":{"queue":"mail","unknown":#{overflow}}}))).to eq(refusal)
      expect(post.call("tasks", %({"json":{"queue":"mail","unknown":{"deep":[1e400]}}}))).to eq(refusal)
      expect(received).to be_empty

      # The largest integer below the overflow midpoint reads as the largest double. Free JSON keeps
      # it exactly, and a digit run inside a string is text.
      expect(post.call("signalTask", signal.call(%({"n":#{overflow - 1},"text":"#{"7" * 400}"})))[0]).to eq(200)
      expect(received.map { |input| input["payload"] }).to eq([{"n" => overflow - 1, "text" => "7" * 400}])
    end

    it "reads each float token as the nearest double in each procedure" do
      # The json gem reads 0e2147483648 as Infinity, and it rounds a long token to the wrong double.
      # JSON.parse in the TypeScript host reads each token as the nearest double (ADR 0132).
      received = []
      record = ->(input, _actor) { received << input and {} }
      app = dashboard(procedures: {statsExport: record, signalTask: record, tasks: record})
      post = lambda do |procedure, text|
        env = env_for("/workhorse/rpc/dashboard/#{procedure}", method: "POST")
        env["rack.input"] = StringIO.new(text)
        app.call(env)[0]
      end
      midpoint = "2.4703282292062327208828439643411068618252990130716238221279284125033775363510437593264991818081" \
        "79961898982823477228588654633283551779698981993873980053909390631503565951557022639229085839244" \
        "91051844359318028499365361525003193704576782492193656236698636584807570015857692699037063119282" \
        "79558551332927834338409351978015531246597263579574622766465272827220056374006485499977096599470" \
        "45402082816622623785739345073633900796776193057750674017632467360096895134053553745851666113422" \
        "37666786041621596804619144672918403005300575308490487653917113865916462395249126236538818796362" \
        "39373280423891018672348497668235089863388587925628302755995657524455507255189313690836254779186" \
        "948667994968324049705821028513185451396213837722826145437693412532098591327667236328125e-324"
      uuid = "00000000-0000-4000-8000-000000000001"
      payload = %({"zero":0e2147483648,"negative":-0e-2147483649,"midpoint":#{midpoint},) +
        %("past":#{midpoint.sub("125e-324", "126e-324")},"near":1.9999999999999999,"long":1#{"7" * 994}e-994})

      expect(post.call("signalTask", %({"json":{"id":"#{uuid}","name":"go","payload":#{payload},"idempotencyKey":"k","audit":#{JSON.generate(audit)}}}))).to eq(200)
      expect(post.call("statsExport", '{"json":{"pairLimit":9007199254740993,"windowDays":1.9999999999999999}}')).to eq(200)
      expect(post.call("statsExport", '{"json":{"pairLimit":5e-99999999999999,"windowDays":2.5}}')).to eq(200)
      expect(post.call("tasks", '{"json":{"page":1.0000000000000001,"pageSize":0.5e2,"priority":1e-20000}}')).to eq(200)
      expect(post.call("tasks", '{"json":{"page":1.5}}')).to eq(400)
      expect(received).to match([
        a_hash_including("payload" => {"zero" => 0.0, "negative" => 0.0, "midpoint" => 0.0, "past" => 5.0e-324,
                                       "near" => 2.0, "long" => 1.7777777777777777}),
        # A declared number reads as its double, and an integral double is an Integer.
        {"pairLimit" => 9007199254740992.0, "windowDays" => 2},
        {"pairLimit" => 0, "windowDays" => 2.5},
        a_hash_including("page" => 1, "pageSize" => 50, "priority" => 0)
      ])
      expect(received[0]["payload"]["negative"].to_s).to eq("0.0")
      expect(received[3].values_at("page", "pageSize", "priority")).to all(be_an(Integer))
    end

    it "checks escaped keys and returns plain hashes without the native duplicate check" do
      numbers = described_class.const_get(:RequestNumbers)
      stub_const("#{numbers.name}::NATIVE_DUPLICATE_CHECK", false)

      expect { numbers.parse('{"json":[{"a":null,"\u0061":1}]}') }.to raise_error(described_class::InputValidationError)
      expect { numbers.parse('{"json":{"é":1,"\u00e9":2}}'.b) }.to raise_error(described_class::InputValidationError)
      expect { numbers.check_duplicate_keys('{"a":1,/*"*/"a":2}') }.to raise_error(JSON::ParserError)
      expect(numbers.parse('{"é":"a/b"}')).to eq({"é" => "a/b"})
      expect(numbers.parse('{"json":[{"a":1},{"a":2}]}').fetch("json")).to all(be_an_instance_of(Hash))
    end

    it "reads a long number token under the body limit in bounded time" do
      # The json gem converted an integer token of 2,000,000 digits in about 0.6 s (SM-2124). The
      # host refuses it before the parse.
      app = dashboard(procedures: {signalTask: ->(_input, _actor) { {} }})
      post = lambda do |token|
        env = env_for("/workhorse/rpc/dashboard/signalTask", method: "POST")
        env["rack.input"] = StringIO.new(%({"json":{"id":"00000000-0000-4000-8000-000000000001","name":"go",) +
          %("payload":{"n":#{token}},"idempotencyKey":"k","audit":#{JSON.generate(audit)}}}))
        started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        status = app.call(env)[0]
        [status, Process.clock_gettime(Process::CLOCK_MONOTONIC) - started]
      end
      digits = 2_000_000

      expect(JSON).not_to receive(:parse)
      status, seconds = post.call("7" * digits)
      expect([status, seconds]).to match([400, be < 0.4])

      RSpec::Mocks.space.proxy_for(JSON).reset
      expect(post.call("1.#{"3" * digits}")).to match([400, be < 0.4])
      expect(post.call("1e-#{"7" * digits}")).to match([400, be < 0.4])
      expect(post.call("1e#{"7" * digits}")).to match([400, be < 0.4])

      # The tasks procedure drops an undeclared field, but the host still reads its value once for
      # the double range check. A long fraction costs one search, not a conversion of each digit.
      env = env_for("/workhorse/rpc/dashboard/tasks", method: "POST")
      env["rack.input"] = StringIO.new(%({"json":{"queue":"mail","unknown":1.#{"0" * (digits - 1)}1}}))
      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      app.call(env)
      expect(Process.clock_gettime(Process::CLOCK_MONOTONIC) - started).to be < 0.4

      # A body of many integers of 308 digits, one digit below the refusal. The search for a long
      # run must not start again inside each run.
      run = "7" * 308
      expect(post.call("[#{([run] * 6_700).join(",")}]")).to match([200, be < 0.4])

      # A short float token with an exponent of three digits does not take the exact reader.
      numbers = described_class.const_get(:RequestNumbers)
      expect(numbers).not_to receive(:nearest_double)
      short = ["1e-101", "-2.5E+280", "7e0", "1e300", "1e-320", "4.9e-324", "1.79e308"]
      expect(post.call("[#{(short * 1_000).join(",")}]")[0]).to eq(200)
    end

    it "reads a short token near the ends of the double range as the nearest double" do
      numbers = described_class.const_get(:RequestNumbers)
      smallest = Math.ldexp(1.0, -1074)
      expected = {
        "2.4703282292062327e-324" => 0.0, "2.4703282292062328e-324" => smallest, "-4.9e-324" => -smallest,
        "7.4109846876186981e-324" => smallest, "7.4109846876186982e-324" => 2 * smallest,
        "2.2250738585072014e-308" => Float::MIN, "1.5e-310" => 1.5e-310, "1e-325" => 0.0,
        "1.7976931348623157e308" => Float::MAX, "1.7976931348623158e308" => Float::MAX
      }

      expect(expected.keys.to_h { |token| [token, numbers.float(token)] }).to eq(expected)
      expect { numbers.float("1.797693134862316e308") }.to raise_error(described_class::InputValidationError)
      expect { numbers.float("1e309") }.to raise_error(described_class::InputValidationError)
    end

    it "writes each float of a dashboard input with its shortest digits" do
      # The json gem writes 9.999999999999999e+22 for 1e23. PostgreSQL stores that decimal, and a
      # signal retry through another host, which writes 1e+23, would get another fingerprint.
      numbers = described_class.const_get(:RequestNumbers)
      document = numbers.generate({"payload" => {"n" => [1e23, 5e-324, 0.1, 2.5, 7, "1e23"]}}, "payload")

      expect(document).to eq('{"payload":{"n":[1.0e+23,5.0e-324,0.1,2.5,7,"1e23"]}}')
      expect(JSON.parse(document).dig("payload", "n").first).to eq(1e23)
    end

    it "parses a request body one time" do
      received = []
      app = dashboard(procedures: {statsExport: ->(input, _actor) { received << input and {} }})
      env = env_for("/workhorse/rpc/dashboard/statsExport", method: "POST")
      env["rack.input"] = StringIO.new('{"json":{"windowDays":2.5,"extra":[1.5,{"deep":0.25}]},"meta":{"x":1.5}}')
      expect(JSON).to receive(:parse).once.and_call_original

      expect(app.call(env)[0]).to eq(200)
      expect(received).to eq([{"windowDays" => 2.5}])
    end

    it "reads a float token without a Ruby warning" do
      received = []
      app = dashboard(procedures: {statsExport: ->(input, _actor) { received << input and {} }})
      post = lambda do |text|
        env = env_for("/workhorse/rpc/dashboard/statsExport", method: "POST")
        env["rack.input"] = StringIO.new(text)
        app.call(env)[0]
      end
      # A Rack host can turn each Ruby warning into an error. Float("1e400") warns, the parser does not.
      allow(Warning).to receive(:warn) { |message| raise message }
      verbose = $VERBOSE
      $VERBOSE = true
      begin
        expect(post.call('{"json":{"grain":1e400}}')).to eq(400)
        expect(post.call('{"json":{"includeErrorMessages":1.5}}')).to eq(400)
        expect(post.call('{"json":{"windowDays":3,"extra":1e400}}')).to eq(400)
        expect(post.call('{"json":{"windowDays":1e99,"pairLimit":-1.5e-99,"extra":[1e-400,4.9e-324,1e-320,1e300,1.79e308,2e-324]}}')).to eq(200)
      ensure
        $VERBOSE = verbose
      end
      expect(received).to eq([{"windowDays" => 1.0e99, "pairLimit" => -1.5e-99}])
    end

    it "short-circuits free JSON in Validator.declared_only without re-validating" do
      validator = described_class.const_get(:Validator)
      deep = 80.times.reduce("leaf") { |inner, i| {"k#{i}" => [inner]} }
      payload = {"id" => "00000000-0000-4000-8000-000000000001", "name" => "sig", "payload" => deep,
                 "idempotencyKey" => "k", "audit" => audit, "extra" => "dropped"}

      validator.validate("signalTask", payload)
      expect(validator).not_to receive(:check)
      cleaned = validator.declared_only("signalTask", payload)

      expect(cleaned["payload"]).to equal(deep)
      expect(cleaned).not_to have_key("extra")
    end

    it "passes the cached health snapshot to queues, settings, and system reads" do
      health = {"status" => "healthy"}
      health_reads = 0
      seen = {}
      make_result = lambda do |rows|
        result = Object.new
        result.define_singleton_method(:type_map=) { |_| nil }
        result.define_singleton_method(:to_a) { rows }
        result.define_singleton_method(:clear) { nil }
        result
      end
      connection = Object.new
      connection.define_singleton_method(:with) { |&block| block.call(connection) }
      connection.define_singleton_method(:transaction_status) { PG::PQTRANS_INTRANS }
      connection.define_singleton_method(:status) { PG::CONNECTION_OK }
      connection.define_singleton_method(:exec_params) do |sql, params, *, **|
        rows = if sql == W::SqlCatalogue::COMPATIBILITY_STATE
          FakeExecutor::COMPATIBLE
        elsif sql.include?("queue_health_v1")
          health_reads += 1
          [{"result" => JSON.generate(health)}]
        elsif sql.include?("dashboard_queues_v1")
          seen["queues"] = JSON.parse(params.first)
          [{"result" => JSON.generate({})}]
        elsif sql.include?("dashboard_settings_v1")
          seen["settings"] = JSON.parse(params.first)
          [{"result" => JSON.generate({})}]
        elsif sql.include?("dashboard_system_v1")
          seen["system"] = JSON.parse(params.first)
          [{"result" => JSON.generate({})}]
        else
          []
        end
        make_result.call(rows)
      end
      app = dashboard(W::Executor.for(connection))

      expect(rpc(app, "queues", nil)[0]).to eq(200)
      expect(rpc(app, "settings", nil)[0]).to eq(200)
      expect(rpc(app, "system", {"window" => "1h"})[0]).to eq(200)
      expect(health_reads).to eq(1)
      expect(seen["queues"]).to eq("health" => health)
      expect(seen["settings"]["health"]).to eq(health)
      expect(seen["system"]).to eq("window" => "1h", "health" => health)
    end

    it "clears PG::Result handles in bounded_rows and translates PG::Error" do
      cleared = []
      make_result = lambda do |label|
        result = Object.new
        result.define_singleton_method(:clear) { cleared << label }
        result.define_singleton_method(:type_map=) { |_| nil }
        result.define_singleton_method(:to_a) { [{"result" => "{}"}] }
        result
      end
      connection = Object.new
      connection.define_singleton_method(:with) { |&block| block.call(connection) }
      connection.define_singleton_method(:transaction_status) { PG::PQTRANS_IDLE }
      connection.define_singleton_method(:status) { PG::CONNECTION_OK }
      connection.define_singleton_method(:exec) { |sql| make_result.call(sql) }
      connection.define_singleton_method(:exec_params) { |sql, *, **| make_result.call(sql) }

      backend = described_class.const_get(:Backend).new(W::Executor.for(connection), environment: "test",
        configured_workers: [], maintenance_loops: {}, read_only: false, statement_timeout_ms: 1000)
      expect(backend.task_counts(nil, "op")).to eq({})
      expect(cleared).to include("BEGIN READ ONLY", "COMMIT")

      failing = Object.new
      failing.define_singleton_method(:with) { |&block| block.call(failing) }
      failing.define_singleton_method(:transaction_status) { PG::PQTRANS_IDLE }
      failing.define_singleton_method(:status) { PG::CONNECTION_BAD }
      failing.define_singleton_method(:exec) { |_sql| raise PG::ConnectionBad, "gone" }
      failing_backend = described_class.const_get(:Backend).new(W::Executor.for(failing), environment: "test",
        configured_workers: [], maintenance_loops: {}, read_only: false, statement_timeout_ms: 1000)
      expect { failing_backend.task_counts(nil, "op") }.to raise_error(W::DatabaseError, /gone/)
    end
  end
end
