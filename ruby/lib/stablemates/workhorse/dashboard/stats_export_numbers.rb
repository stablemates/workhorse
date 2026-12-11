# frozen_string_literal: true

module Stablemates
  module Workhorse
    class Dashboard
      # Reads windowDays and pairLimit of a statsExport request from their JSON tokens, as the
      # nearest double. JSON.parse in the TypeScript host gives that double. The json gem reads a
      # token such as 0e2147483648 as Infinity, because its exponent overflows. So this module
      # reads the exact value of the token and rounds it one time. Internal to the SDK.
      #
      # A value rounds to 0 when it is closer to 0 than to the smallest subnormal double, or when it
      # is exactly at the midpoint (ties-to-even). A value past the largest double rounds to
      # Infinity. No other procedure and no other field reads a number in this way.
      module StatsExportNumbers
        FIELDS = %w[windowDays pairLimit].freeze
        # A JSON number token, which JSON.parse keeps as text in place of a Float.
        Token = Struct.new(:text)
        NUMBER = /\A(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?\z/
        # A midpoint between two adjacent doubles has at most 767 significant decimal digits. So
        # the first 800 digits and one nonzero digit in place of the rest round the same way.
        MAX_DIGITS = 800
        SIGNIFICAND_LIMIT = 1 << 53
        MIN_EXPONENT = -1074
        private_constant :FIELDS, :Token, :NUMBER, :MAX_DIGITS, :SIGNIFICAND_LIMIT, :MIN_EXPONENT

        module_function

        # The request envelope of a statsExport request, parsed one time. windowDays and pairLimit
        # of its "json" member are the nearest doubles of their tokens. Every other float token
        # stays a Token and is not converted. The validator refuses a Token in a declared field by
        # its type, and it drops an undeclared field. So no other value reaches the procedure.
        def parse(body)
          envelope = JSON.parse(body, decimal_class: Token)
          return envelope unless envelope.is_a?(Hash) && envelope["json"].is_a?(Hash)

          envelope.merge("json" => export_input(envelope["json"]))
        end

        # The "json" member, with windowDays and pairLimit as the nearest doubles.
        def export_input(input)
          input.to_h do |key, value|
            next [key, value] unless FIELDS.include?(key)

            case value
            when Token then [key, nearest_double(value.text)]
            when Integer then [key, (value.negative? ? -1 : 1) * rational_double(value.abs, 1)]
            else [key, value]
            end
          end
        end

        # The nearest double of a JSON number token, with ties to even.
        def nearest_double(text)
          sign, whole, fraction, exponent = NUMBER.match(text)&.captures
          raise ArgumentError, "#{text} is not a JSON number" if whole.nil?

          fraction = fraction.to_s
          digits = (whole + fraction).sub(/\A0+/, "")
          # A zero keeps the sign of its token, as the json gem gives -0.0 for -0.0.
          return (sign.empty? ? 1 : -1) * 0.0 if digits.delete("0").empty?

          # A body has at most a few million digits, so an exponent of more than nine digits
          # decides the result alone. Integer conversion of a long exponent is slow, so skip it.
          magnitude = exponent.to_s.sub(/\A[+-]/, "").sub(/\A0+/, "")
          if magnitude.length > 9
            value = exponent.start_with?("-") ? 0.0 : Float::INFINITY
            return sign.empty? ? value : -value
          end
          scale = exponent.to_i - fraction.length
          trimmed = digits.sub(/0+\z/, "")
          scale += digits.length - trimmed.length
          digits = trimmed
          value =
            if digits.empty? then 0.0
            # The value is at least 10**(scale + size - 1), past the largest double.
            elsif scale + digits.length > 310 then Float::INFINITY
            # The value is below 10**-330, closer to 0 than to the smallest subnormal double.
            elsif scale + digits.length < -330 then 0.0
            else
              if digits.length > MAX_DIGITS
                scale += digits.length - MAX_DIGITS - 1
                digits = "#{digits[0, MAX_DIGITS]}1"
              end
              significand = digits.to_i
              scale.negative? ? rational_double(significand, 10**-scale) : rational_double(significand * 10**scale, 1)
            end
          sign.empty? ? value : -value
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
      private_constant :StatsExportNumbers
    end
  end
end
