# frozen_string_literal: true

module Stablemates
  module Workhorse
    class Dashboard
      # A dashboard request does not match its dashboard/v1 JSON Schema.
      class InputValidationError < ArgumentError; end

      # Checks a request against the dashboard/v1 JSON Schema subset the contract uses. Internal to
      # the SDK.
      module Validator
        SCHEMAS = JSON.parse(V1::INPUT_SCHEMAS).freeze
        PATTERNS = Hash.new { |cache, source| cache[source] = EcmaPattern.compile(source) }
        LOCK = Mutex.new
        FREE_JSON_REF = "#/$defs/__schema0"
        # The paths of the values that reach PostgreSQL as sent.
        UNTRIMMED = /\A\$\.(?:idempotencyKey|(?:queues|workers|taskTypes)\[\d+\])\z/
        # ECMAScript WhiteSpace and LineTerminator characters, matching JavaScript String#trim.
        ECMA_BLANK = /\A[\t\n\v\f\r\uFEFF\u2028\u2029\p{Zs}]*\z/
        # The largest integer that every double up to it holds exactly.
        MAX_SAFE_INTEGER = 1 << 53
        private_constant :SCHEMAS, :PATTERNS, :LOCK, :FREE_JSON_REF, :UNTRIMMED, :ECMA_BLANK,
          :MAX_SAFE_INTEGER

        module_function

        # Raises InputValidationError unless +value+ satisfies the request schema of +procedure+.
        def validate(procedure, value)
          raise InputValidationError, "unknown dashboard procedure #{procedure.inspect}" unless SCHEMAS.key?(procedure)

          schema = SCHEMAS[procedure]
          if schema.nil?
            raise InputValidationError, "#{procedure} does not accept input" unless value.nil?

            return
          end
          check(schema, schema, value, "$")
        end

        # +value+, a valid input of +procedure+, without the object keys that its request schema does
        # not declare, as the TypeScript host's schema parse drops them. Each SQL procedure reads its
        # input document by key, so an undeclared key, such as a health document in a system read,
        # must not reach SQL. An object schema with additionalProperties, such as a signal payload,
        # is free JSON and keeps every key.
        def declared_only(procedure, value)
          schema = SCHEMAS[procedure]
          schema.is_a?(Hash) ? declared(schema, schema, value) : value
        end

        def declared(schema, root, value)
          reference = schema["$ref"]
          if reference.is_a?(String)
            # Free JSON keeps every key and element, so skip walking the subtree.
            return value if reference == FREE_JSON_REF

            return declared(definition(root, reference, "$"), root, value)
          end

          branches = schema["anyOf"]
          if branches.is_a?(Array)
            # The value is already valid, so pick the matching branch in O(1) without re-validating
            # nested subtrees.
            branch = branches.find { |candidate| matches_branch?(candidate, root, value) }
            return branch ? declared(branch, root, value) : value
          end

          return declared_number(value) if %w[integer number].include?(schema["type"])

          case value
          when Hash
            additional = schema["additionalProperties"]
            return value.to_h { |name, child| [name, declared(additional, root, child)] } if additional.is_a?(Hash)

            properties = schema["properties"]
            return value unless properties.is_a?(Hash)

            value.filter_map { |name, child| [name, declared(properties[name], root, child)] if properties[name].is_a?(Hash) }.to_h
          when Array
            items = schema["items"]
            items.is_a?(Hash) ? value.map { |item| declared(items, root, item) } : value
          else value
          end
        end

        # A number of a declared field as the TypeScript host sends it to SQL. JSON.stringify writes
        # an integral double such as 2.0 as 2, and a SQL function can read the field as an integer.
        # So an integral Float up to 2**53 in magnitude becomes an Integer. A larger Integer becomes
        # its nearest double, as JSON.parse reads it.
        def declared_number(value)
          if value.is_a?(Float) && value.finite? && value == value.truncate && value.abs <= MAX_SAFE_INTEGER
            value.to_i
          elsif value.is_a?(Integer) && value.abs > MAX_SAFE_INTEGER
            RequestNumbers.integer_double(value)
          else
            value
          end
        end

        # Whether a JSON number is an integer by its value, as JSON Schema defines it.
        def integer?(value) = value.is_a?(Integer) || (value.is_a?(Float) && value.finite? && value == value.truncate)

        def matches_branch?(schema, root, value)
          reference = schema["$ref"]
          return true if reference == FREE_JSON_REF
          return matches_branch?(definition(root, reference, "$"), root, value) if reference.is_a?(String)
          return false if schema.key?("const") && value != schema["const"]

          allowed = schema["enum"]
          return false if allowed.is_a?(Array) && !allowed.include?(value)

          case schema["type"]
          when "null" then value.nil?
          when "boolean" then value == true || value == false
          when "string" then value.is_a?(String)
          when "integer" then integer?(value)
          when "number" then value.is_a?(Integer) || value.is_a?(Float)
          when "array" then value.is_a?(Array)
          when "object"
            return false unless value.is_a?(Hash)

            required = schema["required"]
            !required.is_a?(Array) || required.all? { |name| value.key?(name) }
          else true
          end
        end

        def check(schema, root, value, path)
          reference = schema["$ref"]
          return check(definition(root, reference, path), root, value, path) if reference.is_a?(String)

          branches = schema["anyOf"]
          return any_of(branches, root, value, path) if branches.is_a?(Array)

          fail!(path, "value must equal #{schema["const"].inspect}") if schema.key?("const") && value != schema["const"]
          allowed = schema["enum"]
          fail!(path, "value is not in the allowed set") if allowed.is_a?(Array) && !allowed.include?(value)

          case schema["type"]
          when "null" then fail!(path, "expected null") unless value.nil?
          when "boolean" then fail!(path, "expected boolean") unless value == true || value == false
          when "string" then string(schema, value, path)
          when "integer", "number" then number(schema, value, path)
          when "array" then array(schema, root, value, path)
          when "object" then object(schema, root, value, path)
          end
        end

        def definition(root, reference, path)
          definitions = root["$defs"]
          name = reference.delete_prefix("#/$defs/")
          unless definitions.is_a?(Hash) && definitions.key?(name)
            fail!(path, "unresolved schema reference #{reference}")
          end

          definitions[name]
        end

        def any_of(branches, root, value, path)
          matched = branches.any? do |branch|
            check(branch, root, value, path)
            true
          rescue InputValidationError
            false
          end
          fail!(path, "value does not match any allowed schema") unless matched
        end

        def string(schema, value, path)
          fail!(path, "expected string") unless value.is_a?(String)
          min_length = schema["minLength"]
          if min_length.is_a?(Integer)
            fail!(path, "string is too short") if value.length < min_length
            # Every minLength >= 1 field except idempotencyKey and the values of a filter with several
            # values is trimmed in the dashboard/v1 contract.
            fail!(path, "string must not be blank") if min_length >= 1 && !UNTRIMMED.match?(path) && ECMA_BLANK.match?(value)
          end
          fail!(path, "string is too long") if schema["maxLength"].is_a?(Integer) && value.length > schema["maxLength"]
          pattern = schema["pattern"]
          fail!(path, "string does not match #{pattern}") if pattern.is_a?(String) && !pattern(pattern).match?(value)
        end

        def number(schema, value, path)
          kind = schema["type"]
          fail!(path, "expected #{kind}") unless value.is_a?(Integer) || value.is_a?(Float)
          fail!(path, "expected integer") if kind == "integer" && !integer?(value)
          fail!(path, "number is below minimum") if schema["minimum"].is_a?(Numeric) && value < schema["minimum"]
          fail!(path, "number is above maximum") if schema["maximum"].is_a?(Numeric) && value > schema["maximum"]
        end

        def array(schema, root, value, path)
          fail!(path, "expected array") unless value.is_a?(Array)
          fail!(path, "array has too few items") if schema["minItems"].is_a?(Integer) && value.length < schema["minItems"]
          fail!(path, "array has too many items") if schema["maxItems"].is_a?(Integer) && value.length > schema["maxItems"]
          items = schema["items"]
          return unless items.is_a?(Hash)

          value.each_with_index { |item, index| check(items, root, item, "#{path}[#{index}]") }
        end

        def object(schema, root, value, path)
          fail!(path, "expected object") unless value.is_a?(Hash) && value.keys.all?(String)
          properties = schema.fetch("properties", {})
          schema.fetch("required", []).each do |name|
            fail!("#{path}.#{name}", "required property is missing") unless value.key?(name)
          end
          additional = schema["additionalProperties"]
          value.each do |name, child|
            if properties[name].is_a?(Hash)
              check(properties[name], root, child, "#{path}.#{name}")
            elsif additional == false
              fail!("#{path}.#{name}", "additional property is not allowed")
            elsif additional.is_a?(Hash)
              check(additional, root, child, "#{path}.#{name}")
            end
          end
        end

        def pattern(source) = LOCK.synchronize { PATTERNS[source] }

        def fail!(path, message) = raise(InputValidationError, "#{path}: #{message}")
      end
      private_constant :Validator
    end
  end
end
