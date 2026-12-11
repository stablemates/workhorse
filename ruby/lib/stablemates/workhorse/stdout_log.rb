# frozen_string_literal: true

module Stablemates
  module Workhorse
    # The standard output route of the worker records (ADR 0131). Internal to the SDK.
    #
    # A worker without a +logger:+ writes its records to standard output as JSON lines. Four parts
    # do this: an encoder (one record to the bytes of one line), an environment reader
    # (+WORKHORSE_LOG_LEVEL+ and +OTEL_SERVICE_NAME+), one writer for each process, and one sink for
    # each worker. A Telemetry::LogRoute holds the target of one worker: its sink or its Logger.
    module StdoutLog # :nodoc:
      SEVERITIES = {debug: ["DEBUG", 5], info: ["INFO", 9], warn: ["WARN", 13], error: ["ERROR", 17]}.freeze
      # The telemetry.sdk.language value of the Ruby SDK.
      LANGUAGE = "ruby"
      # The text of an invalid WORKHORSE_LOG_LEVEL. Each SDK uses the same text.
      LEVEL_ERROR = "WORKHORSE_LOG_LEVEL must be debug, info, warn, or off"
      LEVELS = {"debug" => 5, "info" => 9, "warn" => 13, "off" => nil}.freeze
      # An integer outside this range has no exact text in each SDK, so the encoder drops it.
      MAX_INTEGER = (2**53) - 1
      ESCAPES = {
        '"' => '\\"', "\\" => "\\\\", "\b" => "\\b", "\t" => "\\t", "\n" => "\\n", "\f" => "\\f", "\r" => "\\r"
      }.freeze
      ESCAPE = /["\\\x00-\x1f]/
      REPLACEMENT = "\uFFFD"
      CLOSED_REPORT = "Workhorse stopped writing log records because standard output is closed"

      module_function

      # The lowest severity number that the writer writes for a WORKHORSE_LOG_LEVEL value, or nil
      # for +off+. No value and an empty value give 9 (info). The comparison ignores the case of
      # ASCII letters only. Each other value raises ArgumentError.
      def threshold(value)
        return 9 if value.nil? || value.empty?

        level = value.b.tr("A-Z", "a-z")
        raise ArgumentError, LEVEL_ERROR unless LEVELS.key?(level)

        LEVELS.fetch(level)
      end

      # The service.name of the resource: OTEL_SERVICE_NAME as it is, or the default name.
      def service_name(value) = (value.nil? || value.empty?) ? "unknown_service:#{LANGUAGE}" : value

      def resource(service_name) = {"service.name" => service_name, "telemetry.sdk.language" => LANGUAGE}.freeze

      # The bytes of one line, as a binary String: the JSON object of the record and one "\n"
      # (ADR 0131 section 4). +time_ms+ is the time in whole milliseconds since the Unix epoch.
      # +attributes+ is a Hash or a list of key and value pairs, in the order that the SDK gives
      # them. A later key replaces an earlier one, also when its value cannot be written.
      def encode(time_ms:, severity:, body:, attributes:, resource:, event: nil)
        severity_text, severity_number = SEVERITIES.fetch(severity)
        timestamp = json_string(Time.at(time_ms / 1000, time_ms % 1000, :millisecond, in: "UTC")
          .strftime("%Y-%m-%dT%H:%M:%S.%LZ"))
        event_name = event.nil? ? "" : "\"eventName\":#{json_string(event)},"
        "{\"timestamp\":#{timestamp},\"observedTimestamp\":#{timestamp}," \
          "\"severityText\":\"#{severity_text}\",\"severityNumber\":#{severity_number},#{event_name}" \
          "\"body\":#{json_string(body)},\"attributes\":{#{encode_attributes(attributes)}}," \
          "\"resource\":{\"service.name\":#{json_string(resource.fetch("service.name"))}," \
          "\"telemetry.sdk.language\":#{json_string(resource.fetch("telemetry.sdk.language"))}}," \
          "\"scope\":{\"name\":\"workhorse\"}}\n".b
      end

      def encode_attributes(attributes)
        values = {}
        attributes&.each do |key, value|
          key = key.name if key.is_a?(Symbol)
          next unless key.is_a?(String)

          # A key is made valid before the comparison, so two keys that become the same text are
          # one key. The event name has its own key, so the attribute is dropped.
          key = utf8(key)
          next if key == "event.name"

          values.delete(key)
          encoded = encode_value(value)
          values[key] = encoded unless encoded.nil?
        end
        # The bytes of valid UTF-8 sort in the order of their code points.
        values.keys.sort.map { |key| "#{json_string(key)}:#{values.fetch(key)}" }.join(",")
      end

      # The JSON text of one attribute value, or nil when the value cannot be written.
      def encode_value(value)
        return encode_scalar(value) unless value.is_a?(Array)

        items = value.map do |item|
          encoded = encode_scalar(item)
          return nil if encoded.nil?

          encoded
        end
        "[#{items.join(",")}]"
      end

      def encode_scalar(value)
        case value
        when String then json_string(value)
        when Integer then (value.abs <= MAX_INTEGER) ? value.to_s : nil
        # A fraction is truncated toward zero. -0.0 truncates to 0.
        when Float then value.finite? ? encode_scalar(value.truncate) : nil
        when true then "true"
        when false then "false"
        end
      end

      # A JSON string as JSON.stringify of ECMAScript writes it (ADR 0131 section 4.6).
      def json_string(value)
        "\"#{utf8(value).gsub(ESCAPE) { |char| ESCAPES[char] || format("\\u%04x", char.ord) }}\""
      end

      # +text+ as valid UTF-8. Each maximal subpart of an ill-formed sequence becomes one U+FFFD,
      # as String#scrub does. A String of another encoding is converted.
      def utf8(text)
        encoding = text.encoding
        if encoding == Encoding::UTF_8
          text.valid_encoding? ? text : text.scrub(REPLACEMENT)
        elsif encoding == Encoding::BINARY || encoding == Encoding::US_ASCII
          copy = text.dup.force_encoding(Encoding::UTF_8)
          copy.valid_encoding? ? copy : copy.scrub(REPLACEMENT)
        else
          text.encode(Encoding::UTF_8, invalid: :replace, undef: :replace, replace: REPLACEMENT)
        end
      rescue EncodingError
        utf8(text.b)
      end

      # Writes one line to standard error and ignores a failure of that write.
      def report_to_standard_error(message)
        STDERR.write("#{message}\n") # standard:disable Style/GlobalStdStream
        nil
      rescue
        nil
      end

      # The standard output writer of one process (ADR 0131 section 5). It writes each line under
      # one lock, on the calling thread, with no deadline and no queue, so the line is complete when
      # the call returns. EPIPE, EBADF, and a closed stream turn off the route for the life of the
      # process. Each other error drops the rest of the line, and the first one is reported once to
      # standard error.
      #
      # The writer first flushes the bytes that the application left in the buffer of the stream,
      # so they keep their order. Then it gives the line to +syswrite+ in a loop: it writes the rest
      # after a short write, writes again after EINTR, and waits after EAGAIN. +syswrite+ keeps no
      # byte in the buffer of the stream. A failed +write+ keeps the line there, and Ruby sends it
      # again at the next flush: before each Process.fork, Ruby flushes STDOUT, and a closed pipe
      # then stops the process with SIGPIPE.
      #
      # A child of +fork+ gets the lock and the closed flag of its parent (ADR 0131 section 5.8).
      # The fork hook below resets the state of the process writer in a child of a fork of Ruby. The
      # writer also keeps the Process.pid value of the process that made its state, and compares it
      # once for each record, before it reads the flag or takes the lock. Ruby clears its cache of
      # the process ID in each child of its own forks, also of Process.daemon, so a different value
      # makes a new lock and a clear flag. A change of the parent process ID never resets the state.
      # A child of a fork of the C library keeps the cached value, so it keeps the state of its
      # parent. Workhorse does not support Ruby code in such a child.
      class Writer
        State = Struct.new(:pid, :lock, :closed, :failure_reported)

        # +output+ responds to +flush+, +syswrite+, and +wait_writable+, as an IO does. +report+
        # takes one line of text for standard error.
        def initialize(output, report: StdoutLog.method(:report_to_standard_error))
          @output = output
          @report = report
          # Guards only the change of the state after a fork, so that all threads of the child get
          # the same new state. The writer makes it one time and never replaces it. CRuby releases a
          # mutex that a thread of the parent held, because that thread does not exist in the child.
          @refresh = Mutex.new
          @state = new_state
        end

        # True after standard output closed. A later record costs no encode and no write.
        def closed? = state.closed

        # The lock of the writer. A test holds it to check the fork rule.
        def lock = state.lock

        # Writes one encoded line, or the line that the block gives. The writer calls the block only
        # when standard output is open, so a record after the route turned off costs no encode. It
        # never raises a StandardError.
        def write(line = nil)
          current = state
          return if current.closed

          line = yield if line.nil?
          current.lock.synchronize do
            next if current.closed

            begin
              send_line(line)
            rescue Errno::EPIPE, Errno::EBADF, IOError
              current.closed = true
              @report.call(CLOSED_REPORT)
            rescue => e
              unless current.failure_reported
                current.failure_reported = true
                @report.call("Workhorse could not write a log record to standard output (#{error_code(e)})")
              end
            end
          end
          nil
        rescue
          # A failure of the report is ignored. The record never changes the result of an operation.
          nil
        end

        # Makes a new lock and a clear closed flag for this process, if the state belongs to another
        # process. Another fork hook can write a record before this hook runs. That write already
        # made the state of the child, so this call keeps it and does not change the lock.
        def reset
          state
          nil
        end

        private

        def send_line(line)
          @output.flush
          offset = 0
          while offset < line.bytesize
            begin
              offset += @output.syswrite(offset.zero? ? line : line.byteslice(offset..))
            rescue IO::WaitWritable
              @output.wait_writable
            rescue Errno::EINTR
              nil
            end
          end
        end

        def state
          current = @state
          pid = Process.pid
          return current if current.pid == pid

          @refresh.synchronize do
            current = @state
            (current.pid == pid) ? current : (@state = new_state(pid))
          end
        end

        def new_state(pid = Process.pid) = State.new(pid, Mutex.new, false, false)

        def error_code(error)
          error.is_a?(SystemCallError) ? error.class.name.delete_prefix("Errno::") : error.class.name
        rescue
          "unknown error"
        end
      end

      # The log sink of one worker without a logger. It maps the severity, checks the
      # WORKHORSE_LOG_LEVEL threshold, and gives the line to the writer of the process. A failure
      # never reaches the caller.
      class Sink
        # The lowest severity number that standard output gets, or nil for off.
        attr_reader :threshold, :resource

        # Reads WORKHORSE_LOG_LEVEL and OTEL_SERVICE_NAME from +environment+. An invalid level
        # raises ArgumentError.
        def self.from_environment(environment = ENV)
          new(StdoutLog.threshold(environment["WORKHORSE_LOG_LEVEL"]),
            StdoutLog.resource(StdoutLog.service_name(environment["OTEL_SERVICE_NAME"])))
        end

        def initialize(threshold, resource, writer: -> { StdoutLog.writer })
          @threshold = threshold
          @resource = resource
          @writer = writer
        end

        # Whether a record of +severity+ reaches standard output. The catalogue has no error
        # record, so +:error+ counts as +:warn+ (ADR 0131 section 4.3).
        def write?(severity)
          !@threshold.nil? && SEVERITIES.fetch(Sink.mapped(severity)).last >= @threshold
        rescue
          false
        end

        # Writes one record. +attributes+ is a Hash of attribute name to value.
        def emit(severity, event, body, attributes)
          severity = Sink.mapped(severity)
          return unless write?(severity)

          @writer.call.write do
            StdoutLog.encode(time_ms: Process.clock_gettime(Process::CLOCK_REALTIME, :millisecond),
              severity: severity, event: event, body: body, attributes: attributes, resource: @resource)
          end
          nil
        rescue
          # A failed record never changes the result of an operation.
          nil
        end

        def self.mapped(severity) = (severity == :error) ? :warn : severity
      end

      @writer = Writer.new(STDOUT) # standard:disable Style/GlobalStdStream

      # The writer of this process. It writes to the constant STDOUT, not to $stdout, because an
      # application or a test can replace $stdout.
      def writer = @writer

      # Replaces the writer of this process, for tests only. Returns the earlier writer.
      def replace_writer(writer)
        previous = @writer
        @writer = writer
        previous
      end

      # Resets the writer of this process in a child of Kernel#fork or Process.fork, before code of
      # the child runs. Ruby 3.1 added Process._fork. Process.daemon does not call it, so the
      # process ID check of the writer resets the state in a daemon.
      module ForkHook
        def _fork
          pid = super
          if pid.zero?
            begin
              StdoutLog.writer.reset
            rescue
              # The process ID check of the writer still resets the state at its first use.
              nil
            end
          end
          pid
        end
      end
      Process.singleton_class.prepend(ForkHook)
    end

    module Telemetry
      # The log target of one worker: the stdout sink of the worker, or the Logger of the
      # application. The internal Queue, the heartbeat, and each handler context of the worker hold
      # the route, so a change of its target applies to all of them. Internal to the SDK.
      class LogRoute # :nodoc:
        def initialize(stdout, logger)
          @stdout = stdout
          @logger = logger
          @lock = Mutex.new
          @sealed = false
        end

        # The Logger of the application, or the stdout sink without one. Each logger that is not
        # nil, also +false+, is the target (ADR 0131 section 3.1).
        def target = @logger.nil? ? @stdout : @logger

        # Whether the target is the stdout sink.
        def stdout? = @logger.nil?

        # Makes the logger that the block gives the target of a route without a logger, and returns
        # whether it did. The route calls the block only when it has no logger. A block that gives
        # nil changes nothing. After +seal+, a change raises ArgumentError.
        def adopt
          @lock.synchronize do
            return false unless @logger.nil?

            logger = yield
            return false if logger.nil?
            raise ArgumentError, "the logger of a worker can change only before its first run" if @sealed

            @logger = logger
            true
          end
        end

        # Stops each later change of the target. A worker seals its route at the start of a run.
        def seal = @lock.synchronize { @sealed = true }
      end
    end
  end
end
