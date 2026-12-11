package dashboard

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
)

// numberPastDoubleRange is the message of the refusal of a number past the double range. Each
// dashboard host gives it.
const numberPastDoubleRange = "request body has a number past the double range"

// errNumberPastDoubleRange refuses a request with a number that JSON.parse reads as infinity.
var errNumberPastDoubleRange = errors.New(numberPastDoubleRange)

// readNumbers reads each number of a decoded request body as JSON.parse does in the TypeScript
// host (ADR 0132). The decoder keeps each number as its decimal text.
//
//   - A token with a fraction or an exponent becomes the nearest double. So SQL gets that double and
//     not the decimal text. PostgreSQL refuses a jsonb number such as 1e-20000, and JSON.parse reads
//     it as 0.
//   - An integer token keeps its digits. A free JSON value, such as a signal payload, keeps an
//     integer exactly (see docs/parity.md, Integer semantics). The validator reads an integer token
//     of a declared field as a double.
//   - A number past the double range is an error in each field, also in free JSON and in a field
//     that the procedure does not declare. JSON.parse reads such a number as infinity.
//
// A negative zero becomes 0, as JSON.stringify writes it. readNumbers changes the value in place
// and returns it.
func readNumbers(value any) (any, error) {
	switch value := value.(type) {
	case json.Number:
		return readNumber(value)
	case map[string]any:
		for key, child := range value {
			read, err := readNumbers(child)
			if err != nil {
				return nil, err
			}
			value[key] = read
		}
	case []any:
		for index, child := range value {
			read, err := readNumbers(child)
			if err != nil {
				return nil, err
			}
			value[index] = read
		}
	}
	return value, nil
}

func readNumber(token json.Number) (any, error) {
	text := string(token)
	double, err := nearestDouble(text)
	if err != nil {
		return nil, err
	}
	if math.IsInf(double, 0) {
		return nil, errNumberPastDoubleRange
	}
	if !strings.ContainsAny(text, ".eE") {
		return token, nil
	}
	if double == 0 {
		return float64(0), nil
	}
	return double, nil
}

// shortTokenLength is the longest token that nearestDouble gives to strconv.ParseFloat. A shorter
// token has fewer than 10,000 digits, so the exponent limit of ParseFloat does not change its value.
const shortTokenLength = 800

// exactDigits is the number of significant digits that nearestDouble keeps. A midpoint between two
// adjacent doubles has at most 767 significant decimal digits. So the first 800 digits and one
// nonzero digit in place of the rest round the same way as the whole token.
const exactDigits = 800

// nearestDouble returns the double nearest to a JSON number token, with ties to even, as
// JSON.parse reads it. A value past the double range is an infinity. strconv.ParseFloat reads a
// short token correctly. It stops reading the exponent at 10,000, so it reads a long token such as
// 2, 10,000 zeros and e-10000 as 0. The token has at most a few million digits, so an exponent of
// more than nine digits decides the result alone.
func nearestDouble(token string) (float64, error) {
	if len(token) <= shortTokenLength {
		value, err := strconv.ParseFloat(token, 64)
		if err != nil && !math.IsInf(value, 0) {
			return 0, fmt.Errorf("%s is not a JSON number", token)
		}
		return value, nil
	}
	text := token
	negative := strings.HasPrefix(text, "-")
	text = strings.TrimPrefix(text, "-")
	mantissa, exponentText, _ := strings.Cut(strings.ToLower(text), "e")
	whole, fraction, _ := strings.Cut(mantissa, ".")
	digits := strings.TrimLeft(whole+fraction, "0")
	if whole == "" || strings.Trim(whole+fraction, "0123456789") != "" {
		return 0, fmt.Errorf("%s is not a JSON number", token)
	}
	signed := func(value float64) (float64, error) {
		if negative {
			return -value, nil
		}
		return value, nil
	}
	trimmed := strings.TrimRight(digits, "0")
	if trimmed == "" {
		return signed(0)
	}
	exponentNegative := strings.HasPrefix(exponentText, "-")
	magnitude := strings.TrimLeft(strings.TrimLeft(exponentText, "+-"), "0")
	if strings.Trim(magnitude, "0123456789") != "" {
		return 0, fmt.Errorf("%s is not a JSON number", token)
	}
	if len(magnitude) > 9 {
		if exponentNegative {
			return signed(0)
		}
		return signed(math.Inf(1))
	}
	exponent := int64(0)
	if magnitude != "" {
		parsed, err := strconv.ParseInt(magnitude, 10, 64)
		if err != nil {
			return 0, err
		}
		exponent = parsed
		if exponentNegative {
			exponent = -exponent
		}
	}
	// The value is 0.<trimmed> * 10**decimal.
	decimal := exponent + int64(len(whole)) - int64(len(whole+fraction)-len(digits))
	if decimal > 310 {
		return signed(math.Inf(1))
	}
	if decimal < -330 {
		return signed(0)
	}
	if len(trimmed) > exactDigits {
		sticky := strings.Trim(trimmed[exactDigits:], "0") != ""
		trimmed = trimmed[:exactDigits]
		if sticky {
			trimmed += "1"
		}
	}
	exact, ok := new(big.Rat).SetString("0." + trimmed + "e" + strconv.FormatInt(decimal, 10))
	if !ok {
		return 0, fmt.Errorf("%s is not a JSON number", token)
	}
	value, _ := exact.Float64()
	return signed(value)
}
