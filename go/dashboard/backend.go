package dashboard

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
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
		"previewRedriveDeadLetters": service.previewRedriveDeadLetters,
		"taskGroups":                service.taskGroups, "taskGroupDetail": service.taskGroupDetail,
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
	// A filter menu names its list, and the procedure then reads only that list. With a search, the
	// list holds only the values that contain the text.
	if value, ok := input.(map[string]any); ok {
		if facet, ok := value["facet"].(string); ok {
			query["facet"] = facet
		}
		if search, ok := value["search"].(string); ok {
			query["search"] = search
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

// statsExportQuery returns a copy of the statsExport input with windowDays and pairLimit as
// doubles, as JSON.parse reads them in the TypeScript host. readNumber already made each token with
// a fraction or an exponent a double. These two fields have no range, so an integer token can be
// past 2^53, and SQL must get its double. A number past the double range is BAD_REQUEST.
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
