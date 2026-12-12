package dashboard

import (
	"strings"
	"time"
	"unicode"
)

// The request schemas cannot state some rules of the reference router. inputIssue applies them
// after the schema validation and the key filter, and gives the first issue, or nil.

// trimmedStrings names, for each procedure, the string inputs that the reference router trims
// before its minimum length check. A path segment "*" is each item of an array. A string of only
// whitespace thus fails as an empty string fails.
var trimmedStrings = map[string][][]string{
	"tasks":                     {{"queue"}, {"worker"}, {"taskType"}, {"tags", "*"}},
	"tasksCursor":               {{"queue"}, {"worker"}, {"taskType"}, {"tags", "*"}},
	"activity":                  {{"queue"}, {"worker"}, {"tags", "*"}},
	"events":                    {{"queue"}, {"taskType"}, {"worker"}, {"search"}},
	"checkpointValue":           {{"name"}},
	"setSchedulePaused":         {{"namespace"}, {"name"}},
	"setQueuePaused":            {{"queue"}},
	"purgeQueue":                {{"queue"}},
	"setQueueTier":              {{"queue"}},
	"setQueueHistory":           {{"queue"}},
	"setWorkerPaused":           {{"workerId"}},
	"signalTask":                {{"name"}},
	"completeHumanWait":         {{"name"}},
	"previewRedriveDeadLetters": {{"queue"}, {"taskType"}, {"tags", "*"}},
	"redriveDeadLetters": {
		{"queue"}, {"taskType"}, {"tags", "*"},
	},
	"overrideMaintenancePolicy": {{"definition", "timezone"}},
}

// auditReasonOptional names the mutations whose audit reason the reference router reads as
// optional. A reason of only whitespace there is no reason, not an issue.
var auditReasonOptional = map[string]bool{"cancelTask": true}

// policyDefinitions names the procedures whose definition must change at least one setting.
var policyDefinitions = map[string]bool{
	"previewRetentionPolicy":    true,
	"overrideRetentionPolicy":   true,
	"overrideMaintenancePolicy": true,
}

func inputIssue(procedure string, input any) map[string]any {
	value, ok := input.(map[string]any)
	if !ok {
		return nil
	}
	paths := trimmedStrings[procedure]
	if mutations[procedure] {
		paths = append(append([][]string(nil), paths...), []string{"audit", "requestId"})
		if !auditReasonOptional[procedure] {
			paths = append(paths, []string{"audit", "reason"})
		}
	}
	for _, path := range paths {
		if issue := blankString(value, path, nil); issue != nil {
			return issue
		}
	}
	if policyDefinitions[procedure] {
		definition, _ := value["definition"].(map[string]any)
		if definition != nil && len(definition) == 0 {
			return customIssue([]any{"definition"}, "At least one setting is required")
		}
		if procedure == "overrideMaintenancePolicy" {
			if interval, ok := number(definition["statisticsRollupIntervalMs"]); ok && interval != 0 && interval < 1000 {
				return customIssue([]any{"definition", "statisticsRollupIntervalMs"}, "Use 0 to opt out or at least 1000")
			}
		}
	}
	if procedure == "events" {
		return eventRangeIssue(value)
	}
	return nil
}

// blankString finds the first string of only whitespace at path in value.
func blankString(value any, path []string, at []any) map[string]any {
	if len(path) == 0 {
		text, ok := value.(string)
		if ok && text != "" && strings.TrimFunc(text, javaScriptWhitespace) == "" {
			return map[string]any{
				"origin": "string", "code": "too_small", "minimum": 1, "inclusive": true,
				"path": at, "message": "Too small: expected string to have >=1 characters",
			}
		}
		return nil
	}
	if path[0] == "*" {
		items, _ := value.([]any)
		for index, item := range items {
			if issue := blankString(item, path[1:], append(append([]any(nil), at...), index)); issue != nil {
				return issue
			}
		}
		return nil
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	child, exists := object[path[0]]
	if !exists {
		return nil
	}
	return blankString(child, path[1:], append(append([]any(nil), at...), path[0]))
}

// eventRangeIssue requires both ends of an event range or neither, and an end later than the
// start. The comparison keeps three fractional digits, as JavaScript does.
func eventRangeIssue(value map[string]any) map[string]any {
	start, hasStart := value["rangeStart"].(string)
	end, hasEnd := value["rangeEnd"].(string)
	if hasStart != hasEnd {
		field := "rangeEnd"
		if !hasStart {
			field = "rangeStart"
		}
		return customIssue([]any{field}, "rangeStart and rangeEnd must be supplied together")
	}
	if !hasStart {
		return nil
	}
	startTime, startErr := time.Parse(time.RFC3339Nano, start)
	endTime, endErr := time.Parse(time.RFC3339Nano, end)
	if startErr != nil || endErr != nil {
		return nil
	}
	if !startTime.Truncate(time.Millisecond).Before(endTime.Truncate(time.Millisecond)) {
		return customIssue([]any{"rangeEnd"}, "rangeEnd must be later than rangeStart")
	}
	return nil
}

func customIssue(path []any, message string) map[string]any {
	return map[string]any{"code": "custom", "path": path, "message": message}
}

// javaScriptWhitespace is the rule of String.prototype.trim in JavaScript: the WhiteSpace and
// LineTerminator code points of ECMAScript. It differs from unicode.IsSpace, which omits U+FEFF and
// includes U+0085.
func javaScriptWhitespace(character rune) bool {
	switch character {
	case '\t', '\v', '\f', ' ', '\u00a0', '\ufeff', '\n', '\r', '\u2028', '\u2029':
		return true
	}
	return unicode.Is(unicode.Zs, character)
}
