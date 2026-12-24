# frozen_string_literal: true

module Stablemates
  module Workhorse
    class Dashboard
      # Answers each dashboard/v1 procedure with the PostgreSQL function that owns it. Internal to
      # the SDK.
      class Backend
        # How long one health document serves nearby reads, in seconds. It matches the other hosts'
        # queue health readers, so every backend agrees on staleness.
        QUEUE_HEALTH_TTL = 3.0
        MAINTENANCE_SETTINGS = %w[
          timezone partitionPreparationIntervalMs terminalCleanupIntervalMs historyRetentionLocalTime
          statisticsRollupIntervalMs statisticsGroupLimit statisticsRecomputeBuckets
        ].freeze
        # The wire status for each guard that set_queue_tier_v1 names when it refuses a tier switch.
        REFUSED_TIER_STATUSES = {
          "tier change" => "live_tasks",
          "concurrency policies" => "concurrency_policy",
          "rate-limit policies" => "rate_limit_policy"
        }.freeze
        # The SQLSTATE of a statement that PostgreSQL cancels for its statement_timeout.
        QUERY_CANCELED = "57014"
        SET_STATEMENT_TIMEOUT = "SELECT set_config('statement_timeout', $1, true)"
        DASHBOARD_QUEUES_WITH_HEALTH = "SELECT workhorse.dashboard_queues_v1($1::jsonb) AS result"
        private_constant :QUEUE_HEALTH_TTL, :MAINTENANCE_SETTINGS, :REFUSED_TIER_STATUSES, :QUERY_CANCELED,
          :SET_STATEMENT_TIMEOUT, :DASHBOARD_QUEUES_WITH_HEALTH

        def initialize(executor, environment:, configured_workers:, maintenance_loops:, read_only:,
          statement_timeout_ms:, redact_error_stacks: false, logger: nil)
          @executor = executor
          @statement_timeout_ms = statement_timeout_ms.to_s
          @logger = logger
          @admin = Admin.new(executor, logger: logger)
          @environment = environment
          @configured_workers = configured_workers.dup.freeze
          @maintenance_loops = maintenance_loops.dup.freeze
          @read_only = read_only
          @redact_error_stacks = redact_error_stacks
          @health_lock = Mutex.new
          @health = nil
        end

        # Procedure name to a callable that takes (input, actor).
        def procedures
          {
            "meta" => method(:meta), "taskCounts" => method(:task_counts), "tasks" => method(:tasks),
            "tasksCursor" => method(:tasks_cursor), "activity" => method(:activity),
            "taskFacets" => method(:task_facets), "queues" => method(:queues), "cron" => method(:cron),
            "workers" => method(:workers), "humanWaits" => method(:human_waits), "events" => method(:events),
            "eventDetail" => method(:event_detail), "taskDetail" => method(:task_detail),
            "checkpointValue" => method(:checkpoint_value), "taskValue" => method(:task_value),
            "settings" => method(:settings), "system" => method(:system),
            "statsExport" => method(:stats_export),
            "previewRetentionPolicy" => method(:preview_retention_policy),
            "setQueuePaused" => method(:set_queue_paused), "purgeQueue" => method(:purge_queue),
            "setQueueTier" => method(:set_queue_tier), "setQueueHistory" => method(:set_queue_history),
            "setWorkerPaused" => method(:set_worker_paused),
            "overrideMaintenancePolicy" => method(:override_maintenance_policy),
            "revertMaintenancePolicy" => method(:revert_maintenance_policy),
            "overrideRetentionPolicy" => method(:override_retention_policy),
            "revertRetentionPolicy" => method(:revert_retention_policy),
            "runTaskNow" => method(:run_task_now), "cancelTask" => method(:cancel_task),
            "signalTask" => method(:signal_task), "completeHumanWait" => method(:complete_human_wait),
            "redriveTask" => method(:redrive_task), "redriveDeadLetters" => method(:redrive_dead_letters),
            "previewRedriveDeadLetters" => ->(input, actor) { redrive_dead_letters(input, actor, dry_run: true) },
            "taskGroups" => method(:task_groups), "taskGroupDetail" => method(:task_group_detail),
            "cancelTaskGroup" => method(:cancel_task_group)
          }
        end

        def meta(_input, _actor) = {"environment" => @environment}

        def task_counts(_input, _actor) = result(SqlCatalogue::DASHBOARD_TASK_COUNTS_V1)

        def tasks(input, _actor)
          query = {
            "filter" => "all", "queue" => nil, "page" => 1, "worker" => nil, "taskType" => nil,
            "priority" => nil, "sort" => "updated", "tags" => [], "search" => nil, "pageSize" => 50,
            "count" => "none"
          }.merge(input, "canCompleteHumanWait" => !@read_only)
          result(SqlCatalogue::DASHBOARD_TASKS_V1, query)
        end

        def tasks_cursor(input, _actor)
          result(SqlCatalogue::DASHBOARD_TASKS_CURSOR_V1, input.merge("canCompleteHumanWait" => !@read_only))
        end

        def activity(input, _actor) = result(SqlCatalogue::DASHBOARD_ACTIVITY_V1, input)

        def task_facets(input, _actor)
          query = {"configuredWorkers" => @configured_workers}
          # A filter menu names its list, and the procedure then reads only that list.
          facet = input["facet"] if input.is_a?(Hash)
          query["facet"] = facet if facet.is_a?(String)
          # With a search, the list holds only the values that contain the text.
          search = input["search"] if input.is_a?(Hash)
          query["search"] = search if search.is_a?(String)
          result(SqlCatalogue::DASHBOARD_TASK_FACETS_V1, query)
        end

        # This host provides every queue mutation, so writable mode alone sets the flags.
        def queues(_input, _actor)
          writable = !@read_only
          result(DASHBOARD_QUEUES_WITH_HEALTH, {"health" => queue_health}).merge(
            "canPause" => writable, "canPurge" => writable,
            "canSetTier" => writable, "canSetHistory" => writable
          )
        end

        # The SQL function applies each default, truncates and clamps each number, and reports it.
        def stats_export(input, _actor)
          result(SqlCatalogue::DASHBOARD_STATS_EXPORT_V1, stats_export_query(input))
        end

        def workers(_input, _actor)
          result(SqlCatalogue::DASHBOARD_WORKERS_V1,
            {"configuredWorkers" => @configured_workers, "canManageWorkers" => !@read_only})
        end

        def human_waits(_input, _actor)
          result(SqlCatalogue::DASHBOARD_HUMAN_WAITS_V1,
            {"canComplete" => !@read_only, "canSignal" => !@read_only, "health" => queue_health})
        end

        def events(input, _actor) = result(SqlCatalogue::DASHBOARD_EVENTS_V1, with_stack_redaction(input))

        def event_detail(input, _actor)
          found(result(SqlCatalogue::DASHBOARD_EVENT_DETAIL_V1, with_stack_redaction(input)), "Event not found")
        end

        def task_detail(input, _actor)
          query = with_stack_redaction(input).merge("canSignal" => !@read_only,
            "canCompleteHumanWait" => !@read_only, "health" => queue_health)
          found(result(SqlCatalogue::DASHBOARD_TASK_DETAIL_V1, query), "Task not found")
        end

        # Task detail withholds a large checkpoint value and reports its size, so an operator opens
        # that one value here.
        def checkpoint_value(input, _actor)
          found(result(SqlCatalogue::DASHBOARD_CHECKPOINT_VALUE_V1, input), "Checkpoint not found")
        end

        # Task detail withholds a large payload or result and reports its size, so an operator
        # opens that one value here.
        def task_value(input, _actor)
          found(result(SqlCatalogue::DASHBOARD_TASK_VALUE_V1, input), "Task not found")
        end

        def settings(_input, _actor)
          result(SqlCatalogue::DASHBOARD_SETTINGS_V1,
            {"writable" => !@read_only, "settingsController" => true, "health" => queue_health})
        end

        def system(input, _actor) = result(SqlCatalogue::DASHBOARD_SYSTEM_V1, input.merge("health" => queue_health))

        def cron(_input, _actor)
          result(SqlCatalogue::DASHBOARD_CRON_V1, {"maintenanceLoops" => @maintenance_loops})
        end

        # The function merges the definition into the current policy and caps each count.
        def preview_retention_policy(input, _actor) = result(SqlCatalogue::DASHBOARD_RETENTION_PREVIEW_V1, input)

        def set_queue_paused(input, actor)
          paused = input.fetch("paused")
          audit = audit(input, actor)
          if paused
            @admin.pause_queue(input.fetch("queue"), audit: audit)
          else
            @admin.resume_queue(input.fetch("queue"), audit: audit)
          end
          {"paused" => paused}
        end

        def purge_queue(input, actor)
          {"deletedCount" => @admin.purge_queue(input.fetch("queue"), audit: audit(input, actor))}
        end

        # The guards stay in set_queue_tier_v1. A refused switch answers the status that names the
        # guard, and the queue keeps its tier.
        def set_queue_tier(input, actor)
          tier = @admin.set_queue_tier(input.fetch("queue"), input.fetch("tier").to_sym,
            audit: audit(input, actor))
          {"status" => "set", "tier" => tier.to_s}
        rescue FastTierUnsupportedError => error
          status = REFUSED_TIER_STATUSES[error.feature]
          raise if status.nil?

          {"status" => status, "tier" => nil}
        end

        # An absent setting keeps its current value.
        def set_queue_history(input, _actor)
          history = @admin.set_queue_history(input.fetch("queue"),
            record_attempts: input["recordAttempts"], record_claims: input["recordClaims"])
          {"recordAttempts" => history.record_attempts, "recordClaims" => history.record_claims}
        end

        def set_worker_paused(input, actor)
          result = @admin.set_worker_paused(input.fetch("workerId"), input.fetch("paused"),
            audit: audit(input, actor))
          raise RpcError.not_found("Worker not found") if result.nil?

          {"paused" => result.paused}
        end

        # A settings change records its audit. The actor is the authenticated actor, as for queue
        # control. The reason and the request ID come from the audit of the request.
        def override_maintenance_policy(input, actor)
          definition = input.fetch("definition")
          @executor.rows(SqlCatalogue::OVERRIDE_MAINTENANCE_POLICY_V2,
            MAINTENANCE_SETTINGS.map { |name| definition[name]&.to_s } + policy_audit(input, actor))
          nil
        end

        def revert_maintenance_policy(input, actor)
          revert(SqlCatalogue::REVERT_MAINTENANCE_POLICY_V2, input, actor)
        end

        def override_retention_policy(input, actor)
          overrides = input.fetch("definition").transform_keys { |name| snake(name) }
          @executor.rows(SqlCatalogue::OVERRIDE_RETENTION_POLICY_V2,
            [RequestNumbers.generate(overrides, "definition"), *policy_audit(input, actor)])
          nil
        end

        def revert_retention_policy(input, actor)
          revert(SqlCatalogue::REVERT_RETENTION_POLICY_V2, input, actor)
        end

        def run_task_now(input, actor)
          audit = input.fetch("audit")
          row = operation(SqlCatalogue::RUN_TASK_NOW_V1,
            [input.fetch("id"), actor, audit["reason"], audit["requestId"]])
          {"status" => row.fetch("status"), "id" => input.fetch("id"), "state" => row.fetch("state"),
           "runAt" => iso(row.fetch("run_at"))}
        end

        def cancel_task(input, actor)
          row = operation(SqlCatalogue::CANCEL_V1, [input.fetch("id"), actor, input.fetch("audit")["reason"]]) do |answer|
            # The queue counts and logs this result, so a dashboard action does too.
            Telemetry.record_cancellation(answer.fetch("status"))
            log_processed("workhorse.task.cancellation_processed", "Task cancellation processed",
              "workhorse.task.id" => input.fetch("id"), "workhorse.task.state" => answer.fetch("state") || "not_found",
              "workhorse.operation.status" => answer.fetch("status"))
          end
          {
            "status" => row.fetch("status"), "taskId" => input.fetch("id"), "state" => row.fetch("state"),
            "currentAttempt" => Values.parse_integer(row.fetch("current_attempt")),
            "requestedAt" => iso(row.fetch("requested_at")), "requestedBy" => row.fetch("requested_by"),
            "reason" => row.fetch("reason"), "finishedAt" => iso(row.fetch("finished_at"))
          }
        end

        def signal_task(input, actor)
          row = operation(SqlCatalogue::SEND_SIGNAL_V2, [
            input.fetch("id"), input.fetch("name"), RequestNumbers.generate(input.fetch("payload"), "payload"),
            input.fetch("idempotencyKey"), actor
          ]) do |answer|
            next if answer.fetch("status") == "conflict"

            log_processed("workhorse.task.signal_processed", "Task signal processed",
              "workhorse.task.id" => input.fetch("id"), "workhorse.signal.name" => input.fetch("name"),
              "workhorse.signal.status" => answer.fetch("status"))
          end
          {
            "status" => row.fetch("status"), "taskId" => input.fetch("id"), "name" => input.fetch("name"),
            "payload" => Values.parse_json(row.fetch("payload")), "deliveredAt" => iso(row.fetch("delivered_at")),
            "deliveredBy" => row.fetch("delivered_by")
          }
        end

        def complete_human_wait(input, actor)
          row = operation(SqlCatalogue::COMPLETE_HUMAN_WAIT_V1, [
            input.fetch("id"), input.fetch("name"), RequestNumbers.generate(input.fetch("result"), "result"),
            input.fetch("idempotencyKey"), actor
          ]) do |answer|
            next if answer.fetch("status") == "conflict"

            log_processed("workhorse.task.human_wait_processed", "Human wait completion processed",
              "workhorse.task.id" => input.fetch("id"), "workhorse.human_wait.name" => input.fetch("name"),
              "workhorse.human_wait.status" => answer.fetch("status"))
          end
          {
            "status" => row.fetch("status"), "taskId" => input.fetch("id"), "name" => input.fetch("name"),
            "result" => Values.parse_json(row.fetch("result")), "completedAt" => iso(row.fetch("completed_at")),
            "completedBy" => row.fetch("completed_by")
          }
        end

        def redrive_task(input, actor)
          result = @admin.redrive(input.fetch("id"), audit: audit(input, actor))
          raise RpcError.not_found("Task not found") if result.status == :not_found

          redrive_result(result)
        rescue NameSizeLimitError => error
          raise redrive_refusal(error)
        end

        def redrive_dead_letters(input, actor, dry_run: false)
          cursor = input["cursor"]
          page = @admin.redrive_many(
            dry_run: dry_run,
            audit: audit(input, actor),
            limit: input.fetch("limit", 100),
            cursor: cursor && DeadLetterCursor.new(cursor.fetch("finishedAt"), cursor.fetch("taskId")),
            queue: input["queue"], type: input["taskType"], tags: input["tags"] || []
          )
          next_cursor = page.next_cursor
          {
            "results" => page.results.map { |result| redrive_result(result) },
            "nextCursor" => next_cursor && {"finishedAt" => next_cursor.finished_at, "taskId" => next_cursor.task_id}
          }
        rescue NameSizeLimitError => error
          raise redrive_refusal(error)
        end

        # The task group procedures (ADR 0095) run the statements that generate-bindings.ts copies
        # from the TypeScript server, so every backend answers them with the same JSON.
        def task_groups(input, _actor) = result(V1::TASK_GROUPS, input)

        def task_group_detail(input, _actor)
          found(result(V1::TASK_GROUP_DETAIL, input.merge("canCancel" => !@read_only)), "Task group not found")
        end

        # Seals the group and cancels each member task that is not terminal. The authenticated
        # actor is the actor of the cancel.
        def cancel_task_group(input, actor)
          audit = audit(input, actor)
          request = {"id" => input.fetch("id"), "actor" => audit.actor, "reason" => audit.reason,
                     "requestId" => audit.request_id}
          rows = @executor.rows(V1::CANCEL_TASK_GROUP, [RequestNumbers.generate(request, "dashboard input")])
          found(Values.parse_json(one(rows, "cancel_task_group").fetch("result")), "Task group not found")
        end

        private

        def redrive_refusal(error)
          return error unless error.source_task_id

          RpcError.new(400, "BAD_REQUEST", "Cannot redrive task #{error.source_task_id}: its task type exceeds 256 UTF-8 bytes.")
        end

        # The statsExport input with windowDays and pairLimit as the nearest doubles, as JSON.parse
        # reads them in the TypeScript host. The host already read each request number as ADR 0132
        # states. These two fields have no range, so this step makes each one an explicit double.
        # A number past the double range is BAD_REQUEST, because JSON.parse reads it as infinity.
        def stats_export_query(input)
          query = input.is_a?(Hash) ? input.dup : {}
          %w[windowDays pairLimit].each do |field|
            value = query[field]
            next unless value.is_a?(Integer) || value.is_a?(Float)

            number = value.to_f
            raise RpcError.new(400, "BAD_REQUEST", "#{field} must be inside the double range") unless number.finite?

            # JSON.stringify writes -0 as 0.
            query[field] = number.zero? ? 0.0 : number
          end
          query
        end

        # The parsed +result+ column of a dashboard function, or nil when PostgreSQL returned null.
        def result(sql, document = nil)
          params = document.nil? ? [] : [RequestNumbers.generate(document, "dashboard input")]
          Values.parse_json(one(read_rows(sql, params), sql[/workhorse\.(\w+)/, 1]).fetch("result"))
        end

        # The rows of one read, run in its own read-only transaction with a transaction-local
        # statement_timeout. A read that PostgreSQL cancels answers the TIMEOUT RPC error, as the
        # TypeScript host does.
        #
        # PostgreSQL arms the statement timer when a statement starts, so the bound must be set
        # before the read and not inside it. A connection inside a caller transaction runs the read in
        # that transaction with no bound: a BEGIN there starts no new transaction, and a local setting
        # would stay in the caller's transaction.
        def read_rows(sql, params = [])
          @executor.with_connection do |connection|
            reader = Executor.for(connection)
            next reader.rows(sql, params) unless connection.transaction_status == PG::PQTRANS_IDLE

            bounded_rows(connection, reader, sql, params)
          end
        rescue PG::Error => e
          error = Executor.translate(e)
          if error.is_a?(DatabaseError) && error.sqlstate == QUERY_CANCELED
            raise RpcError.new(408, "TIMEOUT", "This read exceeded its time bound")
          end

          raise error
        rescue DatabaseError => e
          raise RpcError.new(408, "TIMEOUT", "This read exceeded its time bound") if e.sqlstate == QUERY_CANCELED

          raise
        end

        def bounded_rows(connection, reader, sql, params)
          committed = false
          connection.exec("BEGIN READ ONLY")&.clear
          begin
            reader.rows(SET_STATEMENT_TIMEOUT, [@statement_timeout_ms])
            rows = reader.rows(sql, params)
            connection.exec("COMMIT")&.clear
            committed = true
            rows
          ensure
            unless committed
              begin
                connection.exec("ROLLBACK")&.clear
              rescue PG::Error
                # The connection is broken; the error of the read is the one to report.
                nil
              end
            end
          end
        end

        # The raw queue_health_v1() document, shared for QUEUE_HEALTH_TTL.
        #
        # One dashboard page reads it from several procedures, and each accepts it as its +health+
        # input, so the page pays for one pass over live queue state. The lock serialises concurrent
        # misses, and a failed read is never cached.
        def queue_health
          @health_lock.synchronize do
            now = Process.clock_gettime(Process::CLOCK_MONOTONIC)
            return @health.last if @health && @health.first > now

            document = Values.parse_json(one(read_rows("SELECT workhorse.queue_health_v1() AS result"),
              "queue_health_v1").fetch("result"))
            @health = [Process.clock_gettime(Process::CLOCK_MONOTONIC) + QUEUE_HEALTH_TTL, document]
            document
          end
        end

        # Runs one task operation and gives its row to the block, which logs it, before a missing task
        # raises.
        def operation(sql, params)
          row = one(@executor.rows(sql, params), sql[/workhorse\.(\w+)/, 1])
          yield row if block_given?
          raise RpcError.not_found("Task not found") if row.fetch("status") == "not_found"

          row
        end

        def log_processed(event, body, attributes) = Telemetry.log(@logger, :info, event, body, attributes)

        def revert(sql, input, actor)
          settings = input.fetch("settings").map { |name| snake(name) }
          @executor.rows(sql, [Values.text_array(settings, "settings"), *policy_audit(input, actor)])
          nil
        end

        def policy_audit(input, actor)
          audit = audit(input, actor)
          [audit.actor, audit.reason, audit.request_id]
        end

        # Sets the redactErrorStacks key of a history read from the host option. The host has
        # already dropped each input key that the request schema does not declare, so a request
        # cannot set it.
        def with_stack_redaction(input) = input.merge("redactErrorStacks" => @redact_error_stacks)

        def one(rows, label)
          raise DatabaseError.new("#{label} returned #{rows.length} rows; expected one", nil) unless rows.one?

          rows.first
        end

        def found(value, message)
          raise RpcError.not_found(message) if value.nil?

          value
        end

        def audit(input, actor)
          audit = input.fetch("audit")
          AdminAudit.new(actor, audit.fetch("reason"), audit.fetch("requestId"))
        end

        def redrive_result(result)
          {
            "status" => result.status.to_s, "sourceTaskId" => result.source_task_id,
            "targetTaskId" => result.target_task_id, "sourceState" => result.source_state&.to_s,
            "targetState" => result.target_state&.to_s, "requestedAt" => iso(result.requested_at)
          }
        end

        def iso(value)
          value = Values.parse_time(value) if value.is_a?(String)
          value&.getutc&.strftime("%Y-%m-%dT%H:%M:%S.%LZ")
        end

        def snake(name) = name.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
      end
      private_constant :Backend
    end
  end
end
