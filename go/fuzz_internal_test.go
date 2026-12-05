package workhorse

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

// The fuzz targets of the Go SDK (SM-2100). `go test` runs each target on its seed corpus, so CI
// runs the seeds with the other unit tests. To search for new inputs, run one target at a time:
//
//	go test -run '^$' -fuzz '^FuzzCheckpointInputFingerprint$' -fuzztime 60s -parallel 4 .
//
// A failing input goes to testdata/fuzz/<target>/. Keep it there as a regression seed.

// FuzzCheckpointInputFingerprint gives the fingerprint arbitrary JSON text. The canonical form must
// be a fixed point: the canonical form of the canonical form is the same text, with the same
// digest. Otherwise two SDKs, or two calls of one SDK, can give different fingerprints for one
// checkpoint input.
func FuzzCheckpointInputFingerprint(f *testing.F) {
	contents, err := os.ReadFile("../protocol/v1/checkpoint-fingerprints.json")
	if err != nil {
		f.Fatal(err)
	}
	var fixture struct {
		Vectors []checkpointFingerprintVector `json:"vectors"`
	}
	if err := json.Unmarshal(contents, &fixture); err != nil {
		f.Fatal(err)
	}
	for _, vector := range fixture.Vectors {
		f.Add([]byte(vector.Input))
	}
	f.Fuzz(func(t *testing.T, input []byte) {
		canonical, err := canonicalCheckpointInput(json.RawMessage(input))
		if err != nil {
			return
		}
		if !json.Valid(canonical) {
			t.Fatalf("canonical form %q of %q is not JSON", canonical, input)
		}
		again, err := canonicalCheckpointInput(json.RawMessage(canonical))
		if err != nil {
			t.Fatalf("canonical form %q of %q is refused: %v", canonical, input, err)
		}
		if !bytes.Equal(again, canonical) {
			t.Fatalf("canonical form of %q is %q, but its canonical form is %q", input, canonical, again)
		}
		digest := sha256.Sum256(canonical)
		fingerprint, err := CheckpointInputFingerprint(json.RawMessage(input))
		if err != nil || fingerprint != hex.EncodeToString(digest[:]) {
			t.Fatalf("fingerprint of %q is %q (%v), not the digest of %q", input, fingerprint, err, canonical)
		}
	})
}

// FuzzParsePostgresTextArray encodes a list of strings as the body of a PostgreSQL text array, with
// each element quoted and escaped, and reads it back. The fuzzer gives the list as one string, with
// a NUL byte between the elements, because PostgreSQL text cannot hold a NUL byte.
func FuzzParsePostgresTextArray(f *testing.F) {
	for _, seed := range []string{
		"", "a", "a\x00b", "with,comma", `with"quote`, `with\backslash`, "with space\x00", "{nested}\x00}",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, joined string) {
		elements := strings.Split(joined, "\x00")
		quoted := make([]string, len(elements))
		escape := strings.NewReplacer(`\`, `\\`, `"`, `\"`)
		for index, element := range elements {
			quoted[index] = `"` + escape.Replace(element) + `"`
		}
		body := strings.Join(quoted, ",")
		if parsed := parsePostgresTextArray(body); !reflect.DeepEqual(parsed, elements) {
			t.Fatalf("parsePostgresTextArray(%q) = %q, want %q", body, parsed, elements)
		}
		if parsed := stringValues("{" + body + "}"); !reflect.DeepEqual(parsed, elements) {
			t.Fatalf("stringValues(%q) = %q, want %q", "{"+body+"}", parsed, elements)
		}
	})
}
