package dashboard

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
	"sync"
	"time"

	workhorse "github.com/stablemates/workhorse/go"
)

type backend struct {
	executor workhorse.Executor
	// reader runs each read procedure under the statement timeout. Mutations use executor.
	reader            workhorse.Executor
	admin             *workhorse.Admin
	environment       string
	configuredWorkers []string
	readOnly          bool
	redactErrorStacks bool
	maintenanceLoops  map[string]int

	healthMu        sync.Mutex
	healthValue     any
	healthExpiresAt time.Time
}

// queueHealthTTL bounds how long one health document serves nearby reads. It matches the
// TypeScript host's createDashboardQueueHealthReader, so the three backends agree on staleness.
const queueHealthTTL = 3 * time.Second

// queueHealth reads the raw queue_health_v1() document and shares it for queueHealthTTL.
//
// Composing the document is a pass over live queue state, and one dashboard page reads it from
// several procedures. Each procedure accepts the document as its health input, so the page pays
// for one. The lock also serialises concurrent misses, so a burst shares one read. A failed read
// is never cached.
func (service *backend) queueHealth(ctx context.Context) (any, error) {
	service.healthMu.Lock()
	defer service.healthMu.Unlock()
	if service.healthValue != nil && time.Now().Before(service.healthExpiresAt) {
		return service.healthValue, nil
	}
	value, err := service.jsonQuery(ctx, "SELECT workhorse.queue_health_v1() AS result")
	if err != nil {
		return nil, err
	}
	service.healthValue = value
	service.healthExpiresAt = time.Now().Add(queueHealthTTL)
	return value, nil
}

func (service *backend) procedures() map[string]Procedure {
	return map[string]Procedure{
		"meta": service.meta, "taskCounts": service.taskCounts,
		"taskFacets": service.taskFacets, "queues": service.queues,
		"tasks": service.tasks, "tasksCursor": service.tasksCursor, "activity": service.activity,
		"cron": service.cron, "workers": service.workers, "humanWaits": service.humanWaits,
		"events": service.events, "eventDetail": service.eventDetail,
		"previewRetentionPolicy": service.previewRetentionPolicy,
		"taskDetail":             service.taskDetail, "settings": service.settings, "system": service.system,
		"checkpointValue": service.checkpointValue, "taskValue": service.taskValue,
		"setQueuePaused": service.setQueuePaused, "purgeQueue": service.purgeQueue,
		"setQueueTier": service.setQueueTier, "setQueueHistory": service.setQueueHistory,
		"setWorkerPaused":           service.setWorkerPaused,
		"overrideMaintenancePolicy": service.overrideMaintenancePolicy,
		"revertMaintenancePolicy":   service.revertMaintenancePolicy,
		"overrideRetentionPolicy":   service.overrideRetentionPolicy,
		"revertRetentionPolicy":     service.revertRetentionPolicy,
		"runTaskNow":                service.runTaskNow, "cancelTask": service.cancelTask,
		"signalTask": service.signalTask, "completeHumanWait": service.completeHumanWait,
		"redriveTask": service.redriveTask, "redriveDeadLetters": service.redriveDeadLetters,
		"taskGroups": service.taskGroups, "taskGroupDetail": service.taskGroupDetail,
		"cancelTaskGroup": service.cancelTaskGroup, "statsExport": service.statsExport,
	}
}

// jsonQuery returns the projection exactly as SQL wrote it. SQL formats every metadata timestamp
// through dashboard_iso_v1, and payloads, results, checkpoints, progress and event
// details are application or Workhorse values the dashboard must show unchanged.
func (service *backend) jsonQuery(ctx context.Context, statement string, arguments ...any) (any, error) {
	return jsonProjection(ctx, service.readExecutor(), statement, arguments...)
}

// readExecutor is the bounded reader. A backend that a test builds without one reads through its
// executor.
func (service *backend) readExecutor() workhorse.Executor {
	if service.reader == nil {
		return service.executor
	}
	return service.reader
}

// mutationJSON is jsonQuery for a mutation. It runs on the caller's executor with no read bound.
func (service *backend) mutationJSON(ctx context.Context, statement string, arguments ...any) (any, error) {
	return jsonProjection(ctx, service.executor, statement, arguments...)
}

func jsonProjection(ctx context.Context, executor workhorse.Executor, statement string, arguments ...any) (any, error) {
	rows, err := executor.Query(ctx, statement, arguments...)
	if err != nil {
		return nil, err
	}
	row, err := oneRow(rows, "dashboard JSON projection")
	if err != nil {
		return nil, err
	}
	return decodeJSONCell(row["result"])
}

func decodeJSONCell(value any) (any, error) {
	var decoded any
	switch encoded := value.(type) {
	case []byte:
		if err := json.Unmarshal(encoded, &decoded); err != nil {
			return nil, err
		}
		return decoded, nil
	case string:
		if err := json.Unmarshal([]byte(encoded), &decoded); err != nil {
			return nil, err
		}
		return decoded, nil
	default:
		return value, nil
	}
}

func (service *backend) meta(context.Context, any, string) (any, error) {
	return map[string]any{"environment": service.environment}, nil
}

func (service *backend) taskCounts(ctx context.Context, _ any, _ string) (any, error) {
	return service.jsonQuery(
		ctx,
		"SELECT workhorse.dashboard_task_counts_v1('{}'::jsonb) AS result",
	)
}

func (service *backend) taskFacets(ctx context.Context, input any, _ string) (any, error) {
	workers := service.configuredWorkers
	if workers == nil {
		workers = []string{}
	}
	query := map[string]any{"configuredWorkers": workers}
	// A filter menu names its list, and the procedure then reads only that list.
	if value, ok := input.(map[string]any); ok {
		if facet, ok := value["facet"].(string); ok {
			query["facet"] = facet
		}
	}
	return service.jsonQuery(
		ctx,
		"SELECT workhorse.dashboard_task_facets_v1($1::jsonb) AS result",
		string(mustJSON(query)),
	)
}

// statsExport reads the statistics export. The SQL function applies each default, truncates and
// clamps each number, and reports it. The host first reads windowDays and pairLimit as doubles.
func (service *backend) statsExport(ctx context.Context, input any, _ string) (any, error) {
	query := map[string]any{}
	if value, ok := input.(map[string]any); ok {
		query = value
	}
	query, err := statsExportQuery(query)
	if err != nil {
		return nil, err
	}
	return service.jsonQuery(
		ctx,
		"SELECT workhorse.dashboard_stats_export_v1($1::jsonb) AS result",
		string(mustJSON(query)),
	)
}

// statsExportQuery returns a copy of the statsExport input with windowDays and pairLimit as the
// nearest doubles, as JSON.parse reads them in the TypeScript host. The decoder keeps the decimal
// text, and PostgreSQL refuses a jsonb number such as 1e-20000 that JSON.parse reads as 0. A
// number past the double range is BAD_REQUEST, because JSON.parse reads it as infinity. Only these
// two fields change, and no other procedure reads a number in this way.
func statsExportQuery(input map[string]any) (map[string]any, error) {
	query := make(map[string]any, len(input))
	for key, value := range input {
		query[key] = value
	}
	for _, field := range []string{"windowDays", "pairLimit"} {
		number, ok := query[field].(json.Number)
		if !ok {
			continue
		}
		value, err := nearestDouble(string(number))
		if err != nil || math.IsInf(value, 0) {
			return nil, &RPCError{Status: 400, Code: "BAD_REQUEST", Message: field + " must be inside the double range"}
		}
		if value == 0 {
			// JSON.stringify writes -0 as 0.
			value = 0
		}
		query[field] = value
	}
	return query, nil
}

// statsExportDigits is the number of significant digits that nearestDouble keeps. A midpoint
// between two adjacent doubles has at most 767 significant decimal digits. So the first 800 digits
// and one nonzero digit in place of the rest round the same way as the whole token.
const statsExportDigits = 800

// nearestDouble returns the double nearest to a JSON number token, with ties to even, as
// JSON.parse reads it. strconv.ParseFloat is not used: it stops reading the exponent at 10,000,
// so it reads a long token such as 2, 10,000 zeros and e-10000 as 0. The token has at most a few
// million digits, so an exponent of more than nine digits decides the result alone.
func nearestDouble(token string) (float64, error) {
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
		return 0, nil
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
	if len(trimmed) > statsExportDigits {
		sticky := strings.Trim(trimmed[statsExportDigits:], "0") != ""
		trimmed = trimmed[:statsExportDigits]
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

// queues passes the shared health document, so the queue page and the other pages agree on one
// health read.
func (service *backend) queues(ctx context.Context, _ any, _ string) (any, error) {
	health, err := service.queueHealth(ctx)
	if err != nil {
		return nil, err
	}
	result, err := service.jsonQuery(
		ctx,
		"SELECT workhorse.dashboard_queues_v1($1::jsonb) AS result",
		string(mustJSON(map[string]any{"health": health})),
	)
	if err != nil {
		return nil, err
	}
	page, ok := result.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("dashboard_queues_v1 returned %T, not an object", result)
	}
	// This host provides every queue mutation, so writable mode alone sets the flags.
	writable := !service.readOnly
	page["canPause"] = writable
	page["canPurge"] = writable
	page["canSetTier"] = writable
	page["canSetHistory"] = writable
	return page, nil
}

func oneRow(rows []workhorse.Row, name string) (workhorse.Row, error) {
	if len(rows) != 1 {
		return nil, fmt.Errorf("%s returned %d rows", name, len(rows))
	}
	return rows[0], nil
}

// One instant must serialize to one string in every language, so this is the layout the whole
// dashboard uses. It matches JavaScript `Date.toISOString()` and Python
// `isoformat(timespec="milliseconds")`: UTC, always three fractional digits.
//
// `time.RFC3339Nano` cannot be used here. It drops trailing zeros, so a whole second becomes
// `...T00:00:00Z` where the other two backends write `...T00:00:00.000Z`, and it keeps microsecond
// precision PostgreSQL supplies where the other two truncate to milliseconds.
const dashboardTimestampLayout = "2006-01-02T15:04:05.000Z"

func timestamp(value any) any {
	if value == nil {
		return nil
	}
	if moment, ok := value.(time.Time); ok {
		return moment.UTC().Format(dashboardTimestampLayout)
	}
	return value
}

func mustJSON(value any) []byte {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return encoded
}
