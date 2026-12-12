# frozen_string_literal: true

module Stablemates
  module Workhorse
    class Dashboard
      # Reads the numbers of a dashboard request body as JSON.parse does in the TypeScript host
      # (ADR 0132). Internal to the SDK.
      #
      # - A float token, with a fraction or an exponent, reads as the nearest double, with ties to
      #   even. The json gem reads a token such as 0e2147483648 as Infinity, and it rounds a long
      #   token to the wrong double. So the parser gives each float token to this module as text.
      #   A short token goes to Float. A long token gets its exact value, rounded one time.
      # - An integer token stays an exact Integer. A free JSON value, such as a signal payload,
      #   keeps it (see docs/parity.md, Integer semantics).
      # - A number past the double range, where JSON.parse gives infinity, is an
      #   InputValidationError in each field of the body.
      #
      # A value rounds to 0 when it is closer to 0 than to the smallest subnormal double, or when it
      # is exactly at the midpoint (ties to even). A negative zero reads as 0, as JSON.stringify
      # writes it.
      module RequestNumbers
        MESSAGE = "request body has a number past the double range"
        TOO_LONG = "request body has a number longer than 1000 characters"
        NATIVE_DUPLICATE_CHECK = Gem::Version.new(JSON::VERSION) >= Gem::Version.new("2.20.0")
        OBJECT_TOKEN = /\G(?:("(?:[^"\\]++|\\.)*+")(\s*:)?|([{}])|[^"{}\/]++)/
        # 2**1024 - 2**970 is the midpoint between the largest double and 2**1024. With ties to even
        # it rounds to 2**1024, so an integer of this magnitude or more reads as infinity.
        OVERFLOW = (1 << 1024) - (1 << 970)
        # The digits of OVERFLOW. A longer integer token is past the double range.
        OVERFLOW_DIGITS = 309
        # A run of at least 309 digits. The lookbehind starts each try at the first digit of a run, so
        # the search stays linear for a body of many runs of 308 digits.
        LONG_DIGITS = /(?<!\d)\d{309}/
        # A string, or an integer token of at least 309 digits. A digit, a letter, a point or a sign
        # before the token makes its digits part of a float token.
        LONG_INTEGER = /"(?:[^"\\]++|\\.)*+"|(?<![\w.+-])-?(?>(\d{309,}))(?![.eE])/
        # A token of at most this length with an exponent of at most 280 in magnitude has
        # at most 19 significant digits, and its value is inside the normal double range. Float reads
        # it correctly and writes no warning.
        SHORT_TOKEN_BYTES = 20
        # The first 19 digits of 2**1024 - 2**970, the midpoint between the largest double and
        # 2**1024. A value of at most 19 digits whose digits are at most these is below it.
        OVERFLOW_DIGITS_PREFIX = "1797693134862315807"
        SMALLEST_SUBNORMAL = Math.ldexp(1.0, -1074)
        # The first 19 digits of one half and of three halves of the smallest subnormal double, as
        # multiples of 10**-324.
        HALF_SUBNORMAL_DIGITS = "2470328229206232720"
        THREE_HALVES_SUBNORMAL_DIGITS = "7410984687618698162"
        FAST_EXPONENT = /[eE][+-]?(?:\d{1,2}|[01]\d\d|2[0-7]\d|280)\z/
        EXPONENT_MARK = /[eE]/
        NONZERO_DIGIT = /[1-9]/
        # A midpoint between two adjacent doubles has at most 767 significant decimal digits. So
        # the first 800 digits and one nonzero digit in place of the rest round the same way.
        MAX_DIGITS = 800
        SIGNIFICAND_LIMIT = 1 << 53
        MIN_EXPONENT = -1074

        # The decimal_class of the parse. The json gem calls try_convert with the text of each float
        # token.
        module Converter
          def self.try_convert(text) = RequestNumbers.float(text)
        end

        # A Float that JSON.generate writes with the shortest digits that read back as it, as
        # JSON.stringify does. The json gem can write other digits, such as 9.999999999999999e+22
        # for 1e23. PostgreSQL stores each decimal as it is, so a signal retry through another host
        # would get another fingerprint.
        ShortestFloat = Struct.new(:value) do
          def to_json(*) = value.to_s
        end

        private_constant :OBJECT_TOKEN, :NATIVE_DUPLICATE_CHECK, :OVERFLOW, :OVERFLOW_DIGITS, :LONG_DIGITS, :LONG_INTEGER, :SHORT_TOKEN_BYTES,
          :FAST_EXPONENT, :OVERFLOW_DIGITS_PREFIX, :SMALLEST_SUBNORMAL, :HALF_SUBNORMAL_DIGITS,
          :THREE_HALVES_SUBNORMAL_DIGITS, :EXPONENT_MARK, :NONZERO_DIGIT, :MAX_DIGITS, :SIGNIFICAND_LIMIT, :MIN_EXPONENT, :Converter, :ShortestFloat

        module_function

        # The request envelope, parsed one time with each number read as above.
        def parse(body)
          check_long_integers(body)
          check_duplicate_keys(body) unless NATIVE_DUPLICATE_CHECK
          JSON.parse(body, decimal_class: Converter, allow_duplicate_key: !NATIVE_DUPLICATE_CHECK, allow_comments: false)
        rescue JSON::ParserError
          raise InputValidationError, "Malformed request. Ensure the request body is properly formatted and the 'Content-Type' header is set correctly."
        end

        def check_duplicate_keys(body)
          objects = []
          position = 0
          body.b.scan(OBJECT_TOKEN) do |literal, colon, brace|
            position = Regexp.last_match.end(0)
            if brace == "{"
              objects << {}
            elsif brace == "}"
              objects.pop
            elsif colon && (keys = objects.last)
              key = literal.include?("\\") ? JSON.parse(literal).b : literal.byteslice(1, literal.bytesize - 2).b
              raise JSON::ParserError if keys.key?(key)

              keys[key] = true
            end
          end
          raise JSON::ParserError unless position == body.bytesize
        end

        # Refuses an integer token past the double range before the json gem converts it. The
        # conversion of a long integer takes time that grows faster than its length. Each string is
        # one match, so a digit run inside a string is not a token.
        def check_long_integers(body)
          return unless body.match?(LONG_DIGITS)

          body.scan(LONG_INTEGER) do |(digits)|
            next if digits.nil? || (digits.length == OVERFLOW_DIGITS && digits.to_i < OVERFLOW)
            raise InputValidationError, TOO_LONG if digits.length > 1000

            raise InputValidationError, MESSAGE
          end
        end

        # Whether Float reads the token exactly and without a warning, by its text alone.
        def short?(text)
          return false if text.bytesize > SHORT_TOKEN_BYTES

          !(text.include?("e") || text.include?("E")) || text.match?(FAST_EXPONENT)
        end

        # The double of a float token, as JSON.parse reads it.
        def float(text)
          raise InputValidationError, TOO_LONG if text.bytesize > 1000 && text.delete_prefix("-").bytesize > 1000

          value =
            if short?(text) then Float(text)
            elsif text.bytesize <= SHORT_TOKEN_BYTES then short_double(text)
            else nearest_double(text)
            end
          raise InputValidationError, MESSAGE unless value.finite?

          value.zero? ? 0.0 : value
        end

        # The double of a token of at most SHORT_TOKEN_BYTES with an exponent past FAST_EXPONENT.
        # The token has at most 16 significant digits. From 10**-323 to below 10**308, Float reads
        # it exactly and without a warning. Below that, and near the largest double, the digits are
        # compared with the midpoints, so Float never rounds to 0 or to infinity.
        def short_double(text)
          mark = text.index(EXPONENT_MARK)
          first = text.index(NONZERO_DIGIT)
          return 0.0 if first.nil? || first > mark

          point = text.index(".")
          int_end = (point && point < mark) ? point : mark
          exponent = text[(mark + 1)..].to_i
          # The value is at least 10**top and below 10**(top + 1).
          top = ((first < int_end) ? int_end - first - 1 : int_end - first) + exponent
          return Float(text) if top.between?(-323, 307)
          # The value is below 10**-324, closer to 0 than to the smallest subnormal double.
          return 0.0 if top < -324

          last = text.rindex(NONZERO_DIGIT, mark - 1)
          digits = text[first..last].delete(".").ljust(19, "0")
          sign = text.start_with?("-") ? -1 : 1
          if top == -324
            # The double is 0, or one or two times the smallest subnormal double. The midpoints have
            # hundreds of digits, so a value of at most 16 digits is never equal to one.
            return 0.0 if digits <= HALF_SUBNORMAL_DIGITS

            return sign * ((digits <= THREE_HALVES_SUBNORMAL_DIGITS) ? SMALLEST_SUBNORMAL : 2 * SMALLEST_SUBNORMAL)
          end
          return sign * Float::INFINITY if top > 308 || digits > OVERFLOW_DIGITS_PREFIX

          Float(text)
        end

        # A JSON document of a dashboard value for a jsonb parameter. Values.json checks the value,
        # and each Float gets its shortest digits.
        def generate(value, label)
          Values.json(value, label)
          JSON.generate(shortest_floats(value))
        end

        def shortest_floats(value)
          case value
          when Float then ShortestFloat.new(value)
          when Array then value.map { |item| shortest_floats(item) }
          when Hash then value.transform_values { |item| shortest_floats(item) }
          else value
          end
        end

        # The double of an integer, with ties to even. Integer#to_f does not round each large
        # integer in this way.
        def integer_double(value) = (value.negative? ? -1 : 1) * rational_double(value.abs, 1)

        # The nearest double of a JSON float token, with ties to even. The json gem already checked
        # the syntax of the token. Each step is one search or one copy of at most 802 characters, so
        # a token of a few million digits costs a few milliseconds.
        def nearest_double(text)
          sign = text.start_with?("-") ? -1 : 1
          e_at = text.index(EXPONENT_MARK) || text.length
          point = text.index(".")
          point = nil if point && point > e_at
          # Each mantissa digit before this index is in the integer part.
          int_end = point || e_at
          first = text.index(NONZERO_DIGIT)
          # A zero reads as 0, as JSON.stringify writes it.
          return 0.0 if first.nil? || first > e_at

          last = text.rindex(NONZERO_DIGIT, e_at - 1)
          exponent_text = text[(e_at + 1)..].to_s
          # A body has at most a few million digits, so an exponent of more than nine digits
          # decides the result alone. Integer conversion of a long exponent is slow, so skip it.
          magnitude = exponent_text.delete_prefix("+").delete_prefix("-").sub(/\A0+/, "")
          if magnitude.length > 9
            return exponent_text.start_with?("-") ? 0.0 : sign * Float::INFINITY
          end

          exponent = exponent_text.start_with?("-") ? -magnitude.to_i : magnitude.to_i
          power = ->(index) { (index < int_end) ? int_end - index - 1 : int_end - index }
          top = power.call(first) + exponent
          # The value is at least 10**top. Past 10**309 it is past the largest double, and below
          # 10**-330 it is closer to 0 than to the smallest subnormal double.
          return sign * Float::INFINITY if top > 309
          return 0.0 if top < -330

          # The first MAX_DIGITS significant digits, and a sticky digit for each nonzero digit after.
          window = text[first..[last, first + MAX_DIGITS].min]
          kept = window.delete(".")[0, MAX_DIGITS]
          kept_end = first + kept.length - 1
          kept_end += 1 if point && point > first && point <= kept_end
          significand = kept.to_i
          scale = power.call(kept_end) + exponent
          if last > kept_end
            significand = (significand * 10) + 1
            scale -= 1
          end
          value = scale.negative? ? rational_double(significand, 10**-scale) : rational_double(significand * 10**scale, 1)
          sign * value
        end

        # The nearest double of +numerator+ / +denominator+, both positive integers or a zero
        # numerator, with ties to even.
        def rational_double(numerator, denominator)
          return 0.0 if numerator.zero?

          exponent = [numerator.bit_length - denominator.bit_length - 53, MIN_EXPONENT].max
          significand, remainder = scaled_division(numerator, denominator, exponent)
          if significand >= SIGNIFICAND_LIMIT
            exponent += 1
            significand, remainder = scaled_division(numerator, denominator, exponent)
          end
          divisor = exponent.negative? ? denominator : denominator << exponent
          twice = remainder * 2
          significand += 1 if twice > divisor || (twice == divisor && significand.odd?)
          # ldexp gives Infinity past the largest double. The significand is at most 2**53, so the
          # Float is exact.
          Math.ldexp(significand.to_f, exponent)
        end

        # The quotient and the remainder of +numerator+ / (+denominator+ * 2**+exponent+).
        def scaled_division(numerator, denominator, exponent)
          exponent.negative? ? (numerator << -exponent).divmod(denominator) : numerator.divmod(denominator << exponent)
        end
      end
      private_constant :RequestNumbers
    end
  end
end
