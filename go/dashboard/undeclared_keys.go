package dashboard

import "strings"

// dropUndeclaredKeys returns a valid procedure input without the object keys that its request
// schema does not declare, as the TypeScript host's schema parse does.
//
// Each SQL procedure reads its input document by key. A key that the contract does not declare,
// such as a health document in a system read, must not reach SQL, so a later SQL change that reads
// one more key cannot read a value that the caller controls. An object schema with
// additionalProperties, such as a signal payload, is free JSON and keeps every key.
func dropUndeclaredKeys(procedure string, value any) any {
	schema, ok := inputSchemas[procedure].(map[string]any)
	if !ok {
		return value
	}
	return declaredOnly(schema, schema, value)
}

// freeJSONReference is the shared definition of free JSON, such as a signal payload. It keeps every
// key, so the filter does not read into it.
const freeJSONReference = "#/$defs/__schema0"

// declaredOnly reads each level of value one time. The host validates value before the filter. If
// the branches of an anyOf have distinct JSON types, a shallow type check selects the branch, and
// the filter does not validate a subtree again on each level.
func declaredOnly(schema, root map[string]any, value any) any {
	if ref, ok := schema["$ref"].(string); ok {
		if ref == freeJSONReference {
			return value
		}
		defs, _ := root["$defs"].(map[string]any)
		resolved, ok := defs[strings.TrimPrefix(ref, "#/$defs/")].(map[string]any)
		if !ok {
			return value
		}
		return declaredOnly(resolved, root, value)
	}
	if branches, ok := schema["anyOf"].([]any); ok {
		// The first branch that accepts the value owns it, as in validateSchema.
		shallow := distinctBranchTypes(branches)
		for _, raw := range branches {
			branch, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			if shallow && branchHasType(branch, value) || !shallow && validateSchema(branch, root, value, "$") == nil {
				return declaredOnly(branch, root, value)
			}
		}
		return value
	}
	switch value := value.(type) {
	case map[string]any:
		if additional, ok := schema["additionalProperties"].(map[string]any); ok {
			kept := make(map[string]any, len(value))
			for name, child := range value {
				kept[name] = declaredOnly(additional, root, child)
			}
			return kept
		}
		properties, ok := schema["properties"].(map[string]any)
		if !ok {
			return value
		}
		kept := make(map[string]any, len(value))
		for name, child := range value {
			if childSchema, declared := properties[name].(map[string]any); declared {
				kept[name] = declaredOnly(childSchema, root, child)
			}
		}
		return kept
	case []any:
		items, ok := schema["items"].(map[string]any)
		if !ok {
			return value
		}
		kept := make([]any, len(value))
		for index, item := range value {
			kept[index] = declaredOnly(items, root, item)
		}
		return kept
	default:
		return value
	}
}

// distinctBranchTypes reports whether each branch of an anyOf has a JSON type and no const or enum,
// and no two branches share a JSON type. Then the host, which validated the value before the
// filter, can select the branch by the JSON type of the value alone. Integer and number count as one
// JSON type. Otherwise the filter validates each branch in full.
func distinctBranchTypes(branches []any) bool {
	seen := make(map[string]bool, len(branches))
	for _, raw := range branches {
		branch, ok := raw.(map[string]any)
		if !ok {
			return false
		}
		typeName, typed := branch["type"].(string)
		_, hasConst := branch["const"]
		_, hasEnum := branch["enum"]
		if !typed || hasConst || hasEnum {
			return false
		}
		if typeName == "integer" {
			typeName = "number"
		}
		if seen[typeName] {
			return false
		}
		seen[typeName] = true
	}
	return true
}

// branchHasType reports whether value has the JSON type of branch. It reads one level of value.
func branchHasType(branch map[string]any, value any) bool {
	switch branch["type"] {
	case "null":
		return value == nil
	case "boolean":
		_, ok := value.(bool)
		return ok
	case "string":
		_, ok := value.(string)
		return ok
	case "number", "integer":
		_, ok := number(value)
		return ok
	case "array":
		_, ok := value.([]any)
		return ok
	case "object":
		_, ok := value.(map[string]any)
		return ok
	}
	return false
}
