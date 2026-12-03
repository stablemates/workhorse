package dashboard

import (
	"reflect"
	"testing"
)

// A string of only whitespace follows the trim rule of JavaScript: U+FEFF is whitespace, and U+0085
// is not.
func TestBlankStringsFollowTheJavaScriptTrimRule(t *testing.T) {
	for _, testCase := range []struct {
		text  string
		blank bool
	}{
		{" \t\n\r\v\f", true},
		{"\u00a0\u2028\u2029\u3000", true},
		{"\ufeff", true},
		{"\u0085", false},
		{" a ", false},
	} {
		issue := inputIssue("setQueuePaused", map[string]any{"queue": testCase.text})
		if (issue != nil) != testCase.blank {
			t.Fatalf("queue %q gave issue %v, want blank %v", testCase.text, issue, testCase.blank)
		}
	}
}

// If two anyOf branches share a JSON type, the key filter validates each branch in full, so the
// branch that accepts the value keeps its own declared keys.
func TestDeclaredOnlyValidatesBranchesThatShareAType(t *testing.T) {
	schema := map[string]any{"anyOf": []any{
		map[string]any{
			"type": "object", "required": []any{"first"},
			"properties": map[string]any{"first": map[string]any{"type": "string"}},
		},
		map[string]any{
			"type": "object", "required": []any{"second"},
			"properties": map[string]any{"second": map[string]any{"type": "string"}},
		},
	}}
	kept := declaredOnly(schema, schema, map[string]any{"second": "kept", "other": "dropped"})
	if !reflect.DeepEqual(kept, map[string]any{"second": "kept"}) {
		t.Fatalf("the filter kept %v, want only the key of the second branch", kept)
	}
	distinct := map[string]any{"anyOf": []any{
		map[string]any{"type": "object", "properties": map[string]any{"first": map[string]any{"type": "string"}}},
		map[string]any{"type": "null"},
	}}
	if kept := declaredOnly(distinct, distinct, map[string]any{"first": "a", "other": "b"}); !reflect.DeepEqual(kept, map[string]any{"first": "a"}) {
		t.Fatalf("the filter kept %v", kept)
	}
}
