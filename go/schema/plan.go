package schema

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"sync"
)

// The schema plan of this module version: a copy of sql/schema-plan.json that
// pnpm sql-catalogues:generate writes. The runner reads only this copy, never a file of the
// repository, so the module zip carries everything that a run needs.
//
//go:embed schema-plan.json
var embeddedPlanJSON []byte

// supportedFormatVersion is the one plan format that this runner reads.
const supportedFormatVersion = 1

// planFormatUnsupported is the refusal of a plan in another format. The runner holds its own copy
// of this template, because it cannot trust the messages of a format that it does not know. A test
// checks that it equals messages.planFormatUnsupported of the embedded plan.
const planFormatUnsupported = "Workhorse schema plan format {formatVersion} is not supported. This runner reads format {supportedFormatVersion}."

// plan holds the fields of the schema plan that a runner reads (ADR 0128).
type plan struct {
	// FormatVersion is the value of formatVersion as JSON decodes it: a float64 for a number, and
	// nil for null or an absent field. [checkFormat] refuses each value except 1.
	FormatVersion            any     `json:"formatVersion"`
	BaselineVersion          int     `json:"baselineVersion"`
	CurrentVersion           int     `json:"currentVersion"`
	LastReleaseBelowBaseline *string `json:"lastReleaseBelowBaseline"`
	Postgres                 struct {
		MinimumMajor int `json:"minimumMajor"`
		SupportQuery struct {
			SQL string `json:"sql"`
		} `json:"supportQuery"`
	} `json:"postgres"`
	Reads struct {
		SchemaVersion     planRead `json:"schemaVersion"`
		InstallationProbe planRead `json:"installationProbe"`
	} `json:"reads"`
	Install struct {
		Script string `json:"script"`
	} `json:"install"`
	Migrate struct {
		LockTimeout struct {
			Placeholder string `json:"placeholder"`
			DefaultMs   int    `json:"defaultMs"`
		} `json:"lockTimeout"`
		AbortQuery               string   `json:"abortQuery"`
		LockNotAvailableSqlstate string   `json:"lockNotAvailableSqlstate"`
		MissingSchemaSqlstates   []string `json:"missingSchemaSqlstates"`
	} `json:"migrate"`
	Messages planMessages `json:"messages"`
	Steps    []planStep   `json:"steps"`
}

type planRead struct {
	SQL string `json:"sql"`
}

// planMessages holds the sentence templates of the plan. {name} is a value that the runner puts in.
type planMessages struct {
	PlanFormatUnsupported    string `json:"planFormatUnsupported"`
	UnsupportedPostgres      string `json:"unsupportedPostgres"`
	InstallUnversioned       string `json:"installUnversioned"`
	InstallNotClean          string `json:"installNotClean"`
	Installed                string `json:"installed"`
	MigrateNotInstalled      string `json:"migrateNotInstalled"`
	MigrateVersionUnreadable string `json:"migrateVersionUnreadable"`
	MigrateVersionAmbiguous  string `json:"migrateVersionAmbiguous"`
	BelowBaseline            string `json:"belowBaseline"`
	BelowBaselineRoute       string `json:"belowBaselineRoute"`
	NewerThanRuntime         string `json:"newerThanRuntime"`
	NoStepStarts             string `json:"noStepStarts"`
	StepRolledBack           string `json:"stepRolledBack"`
	StepFailedPartWay        string `json:"stepFailedPartWay"`
	StepLockTimeout          string `json:"stepLockTimeout"`
	StepFinishedShort        string `json:"stepFinishedShort"`
	AlreadyCurrent           string `json:"alreadyCurrent"`
	Migrated                 string `json:"migrated"`
	MigratedThenStopped      string `json:"migratedThenStopped"`
	StoppedWithoutStep       string `json:"stoppedWithoutStep"`
}

// planStep is one step of the migration chain.
type planStep struct {
	FromVersion             int      `json:"fromVersion"`
	ToVersion               int      `json:"toVersion"`
	File                    string   `json:"file"`
	Kind                    string   `json:"kind"`
	Execution               string   `json:"execution"`
	RetiresProtocolVersions []int    `json:"retiresProtocolVersions"`
	Queries                 []string `json:"queries"`
	ContractStop            string   `json:"contractStop"`
}

// parsePlan reads a schema plan. It reads the other fields only of a plan in the format that the
// runner reads. A plan in another format gives a plan with only FormatVersion, because its other
// fields can have other types. A run of that plan refuses it in [checkFormat] and sends no query.
func parsePlan(data []byte) (*plan, error) {
	var header struct {
		FormatVersion any `json:"formatVersion"`
	}
	if err := json.Unmarshal(data, &header); err != nil {
		return nil, fmt.Errorf("read the Workhorse schema plan: %w", err)
	}
	if !supportedFormat(header.FormatVersion) {
		return &plan{FormatVersion: header.FormatVersion}, nil
	}
	var result plan
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, fmt.Errorf("read the Workhorse schema plan: %w", err)
	}
	return &result, nil
}

// supportedFormat reports whether a formatVersion value is the format that this runner reads.
// JSON has one number type, so 1.0 is format 1. A string "1" is not.
func supportedFormat(formatVersion any) bool {
	number, ok := formatVersion.(float64)
	return ok && number == supportedFormatVersion
}

// checkFormat refuses a plan in a format that this runner does not read. A run calls it on the
// plan of the run, before it opens a connection, so a refused run sends no query.
func checkFormat(p *plan) error {
	if supportedFormat(p.FormatVersion) {
		return nil
	}
	// The value as JSON text, as JSON.stringify gives it: an absent field is null.
	text, err := json.Marshal(p.FormatVersion)
	if err != nil {
		return fmt.Errorf("read the Workhorse schema plan: %w", err)
	}
	message, err := fill(planFormatUnsupported, values{
		"formatVersion":          string(text),
		"supportedFormatVersion": supportedFormatVersion,
	})
	if err != nil {
		return err
	}
	return &Error{Code: PlanFormatUnsupported, Message: message}
}

// embeddedPlan parses the embedded plan one time.
var embeddedPlan = sync.OnceValues(func() (*plan, error) {
	return parsePlan(embeddedPlanJSON)
})

// values are the values that a template names: an int, a string, a *string, or nil.
type values map[string]any

var placeholderPattern = regexp.MustCompile(`\{(\w+)\}`)

// fill puts the values into a template. An integer is its decimal digits, a string is its
// characters with no quotes, and a null value is the four letters null.
func fill(template string, named values) (string, error) {
	var missing error
	text := placeholderPattern.ReplaceAllStringFunc(template, func(placeholder string) string {
		name := placeholder[1 : len(placeholder)-1]
		value, ok := named[name]
		if !ok {
			if missing == nil {
				missing = fmt.Errorf("the Workhorse schema runner has no value for %s", placeholder)
			}
			return placeholder
		}
		switch value := value.(type) {
		case nil:
			return "null"
		case int:
			return strconv.Itoa(value)
		case string:
			return value
		case *string:
			if value == nil {
				return "null"
			}
			return *value
		case *int:
			if value == nil {
				return "null"
			}
			return strconv.Itoa(*value)
		default:
			if missing == nil {
				missing = fmt.Errorf("the Workhorse schema runner cannot write %T for %s", value, placeholder)
			}
			return placeholder
		}
	})
	if missing != nil {
		return "", missing
	}
	return text, nil
}
