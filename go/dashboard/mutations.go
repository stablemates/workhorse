package dashboard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	workhorse "github.com/stablemates/workhorse/go"
	"github.com/stablemates/workhorse/go/internal/cancellationmetric"
)

func document(input any) (map[string]any, error) {
	value, ok := input.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("dashboard input is not an object")
	}
	return value, nil
}

func adminAudit(value map[string]any, actor string) workhorse.AdminAudit {
	audit, _ := value["audit"].(map[string]any)
	reason, _ := audit["reason"].(string)
	requestID, _ := audit["requestId"].(string)
	return workhorse.AdminAudit{Actor: actor, Reason: reason, RequestID: requestID}
}

func (service *backend) setQueuePaused(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	paused, _ := value["paused"].(bool)
	var err error
	if paused {
		err = service.admin.PauseQueue(ctx, fmt.Sprint(value["queue"]), adminAudit(value, actor))
	} else {
		err = service.admin.ResumeQueue(ctx, fmt.Sprint(value["queue"]), adminAudit(value, actor))
	}
	return map[string]any{"paused": paused}, err
}

func (service *backend) purgeQueue(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	count, err := service.admin.PurgeQueue(ctx, fmt.Sprint(value["queue"]), adminAudit(value, actor))
	if err != nil {
		return nil, err
	}
	return map[string]any{"deletedCount": count}, nil
}

// setQueueTier answers the status of one tier switch. set_queue_tier_v1 holds every guard; a
// refused switch names its guard in the FastTierUnsupportedError feature, and this maps that name
// onto the wire status. Any other error stays an error.
func (service *backend) setQueueTier(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	tier, _ := value["tier"].(string)
	result, err := service.admin.SetQueueTier(ctx, fmt.Sprint(value["queue"]), workhorse.QueueTier(tier), adminAudit(value, actor))
	if err == nil {
		return map[string]any{"status": "set", "tier": string(result)}, nil
	}
	var refused *workhorse.FastTierUnsupportedError
	if errors.As(err, &refused) {
		if status, ok := refusedTierStatuses[refused.Feature]; ok {
			return map[string]any{"status": status, "tier": nil}, nil
		}
	}
	return nil, err
}

var refusedTierStatuses = map[string]string{
	"tier change":          "live_tasks",
	"concurrency policies": "concurrency_policy",
	"rate-limit policies":  "rate_limit_policy",
}

// setQueueHistory changes the history settings of one queue. An absent setting keeps its value.
func (service *backend) setQueueHistory(ctx context.Context, input any, _ string) (any, error) {
	value, _ := document(input)
	setting := func(name string) *bool {
		if flag, ok := value[name].(bool); ok {
			return &flag
		}
		return nil
	}
	history, err := service.admin.SetQueueHistory(ctx, fmt.Sprint(value["queue"]), setting("recordAttempts"), setting("recordClaims"))
	if err != nil {
		return nil, err
	}
	return map[string]any{"recordAttempts": history.RecordAttempts, "recordClaims": history.RecordClaims}, nil
}

func (service *backend) setWorkerPaused(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	paused, _ := value["paused"].(bool)
	result, err := service.admin.SetWorkerPaused(ctx, fmt.Sprint(value["workerId"]), paused, adminAudit(value, actor))
	if err != nil {
		return nil, err
	}
	if result == nil {
		return nil, &RPCError{Status: 404, Code: "NOT_FOUND", Message: "Worker not found"}
	}
	return map[string]any{"paused": result.Paused}, nil
}

// policyAudit is the audit that a settings mutation records in operator_audit. The actor is the
// authenticated actor of the request, as for queue control. The reason and the request ID come
// from the audit of the request.
func policyAudit(value map[string]any, actor string) (string, string, string) {
	audit := adminAudit(value, actor)
	return audit.Actor, audit.Reason, audit.RequestID
}

func (service *backend) overrideMaintenancePolicy(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	definition, _ := value["definition"].(map[string]any)
	auditActor, reason, requestID := policyAudit(value, actor)
	_, err := service.executor.Query(ctx, `SELECT (policy).* FROM workhorse.override_maintenance_policy_v2($1::text,$2::integer,$3::integer,$4::time,$5::integer,$6::integer,$7::integer,$8::text,$9::text,$10::text) policy`, definition["timezone"], definition["partitionPreparationIntervalMs"], definition["terminalCleanupIntervalMs"], definition["historyRetentionLocalTime"], definition["statisticsRollupIntervalMs"], definition["statisticsGroupLimit"], definition["statisticsRecomputeBuckets"], auditActor, reason, requestID)
	return nil, err
}

func snake(value string) string {
	var result strings.Builder
	for _, character := range value {
		if character >= 'A' && character <= 'Z' {
			result.WriteByte('_')
			character += 'a' - 'A'
		}
		result.WriteRune(character)
	}
	return result.String()
}

func stringSlice(value any) []string {
	items, _ := value.([]any)
	result := make([]string, 0, len(items))
	for _, item := range items {
		result = append(result, snake(item.(string)))
	}
	return result
}

func (service *backend) revertMaintenancePolicy(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	auditActor, reason, requestID := policyAudit(value, actor)
	_, err := service.executor.Query(ctx, "SELECT (policy).* FROM workhorse.revert_maintenance_policy_v2($1::text[],$2::text,$3::text,$4::text) policy", stringSlice(value["settings"]), auditActor, reason, requestID)
	return nil, err
}

func (service *backend) overrideRetentionPolicy(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	definition := value["definition"].(map[string]any)
	converted := make(map[string]any, len(definition))
	for key, item := range definition {
		converted[snake(key)] = item
	}
	payload, _ := json.Marshal(converted)
	auditActor, reason, requestID := policyAudit(value, actor)
	_, err := service.executor.Query(ctx, "SELECT (policy).* FROM workhorse.override_retention_policy_v2($1::jsonb,$2::text,$3::text,$4::text) policy", payload, auditActor, reason, requestID)
	return nil, err
}

func (service *backend) revertRetentionPolicy(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	auditActor, reason, requestID := policyAudit(value, actor)
	_, err := service.executor.Query(ctx, "SELECT (policy).* FROM workhorse.revert_retention_policy_v2($1::text[],$2::text,$3::text,$4::text) policy", stringSlice(value["settings"]), auditActor, reason, requestID)
	return nil, err
}

func (service *backend) runTaskNow(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	audit := value["audit"].(map[string]any)
	rows, err := service.executor.Query(ctx, "SELECT status,state,run_at FROM workhorse.run_task_now_v1($1::uuid,$2::text,$3::text,$4::text)", value["id"], actor, audit["reason"], audit["requestId"])
	if err != nil {
		return nil, err
	}
	row, err := oneRow(rows, "run_task_now_v1")
	if err != nil {
		return nil, err
	}
	if row["status"] == "not_found" {
		return nil, &RPCError{Status: 404, Code: "NOT_FOUND", Message: "Task not found"}
	}
	return map[string]any{"status": row["status"], "id": value["id"], "state": row["state"], "runAt": timestamp(row["run_at"])}, nil
}

func (service *backend) cancelTask(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	audit := value["audit"].(map[string]any)
	rows, err := service.executor.Query(ctx, "SELECT status,state,current_attempt,requested_at,requested_by,reason,finished_at FROM workhorse.cancel_v1($1::uuid,$2::text,$3::text)", value["id"], actor, audit["reason"])
	if err != nil {
		return nil, err
	}
	row, err := oneRow(rows, "cancel_v1")
	if err != nil {
		return nil, err
	}
	state := row["state"]
	if state == nil {
		state = "not_found"
	}
	// The queue counts and logs this result, so the dashboard writes the same count and record.
	cancellationmetric.Record(ctx, fmt.Sprint(row["status"]))
	logOperation(ctx, "workhorse.task.cancellation_processed", "Task cancellation processed",
		slog.Any("workhorse.task.id", value["id"]), slog.Any("workhorse.task.state", state),
		slog.Any("workhorse.operation.status", row["status"]))
	if row["status"] == "not_found" {
		return nil, &RPCError{Status: 404, Code: "NOT_FOUND", Message: "Task not found"}
	}
	return map[string]any{"status": row["status"], "taskId": value["id"], "state": row["state"], "currentAttempt": row["current_attempt"], "requestedAt": timestamp(row["requested_at"]), "requestedBy": row["requested_by"], "reason": row["reason"], "finishedAt": timestamp(row["finished_at"])}, nil
}

// PostgreSQL returns a bulk redrive cursor as exact microsecond text, and every backend has to
// hand back the same characters: a cursor rounded to the millisecond every other dashboard
// timestamp uses would point just before the page it already redrove, and the next page would
// redrive that row a second time.
const redriveCursorLayout = "2006-01-02T15:04:05.000000Z"

// The listing sends tags exactly as an operator selected them, so unlike a policy setting name
// they cross the boundary unchanged.
func tagSlice(value any) []string {
	items, _ := value.([]any)
	result := make([]string, 0, len(items))
	for _, item := range items {
		if tag, ok := item.(string); ok {
			result = append(result, tag)
		}
	}
	return result
}

// redriveLimit reads the batch size. The contract bounds the batch and supplies its default. A
// limit such as 1e1 is a float64 after readNumbers, and an integer token stays a json.Number.
func redriveLimit(value any) int {
	switch number := value.(type) {
	case float64:
		return int(number)
	case json.Number:
		if limit, err := number.Int64(); err == nil {
			return int(limit)
		}
	}
	return 100
}

func redriveResult(result workhorse.RedriveResult) map[string]any {
	value := map[string]any{
		"status":       result.Status,
		"sourceTaskId": result.SourceTaskID,
		"targetTaskId": nil,
		"sourceState":  nil,
		"targetState":  nil,
		"requestedAt":  nil,
	}
	if result.TargetTaskID != nil {
		value["targetTaskId"] = *result.TargetTaskID
	}
	if result.SourceState != nil {
		value["sourceState"] = string(*result.SourceState)
	}
	if result.TargetState != nil {
		value["targetState"] = string(*result.TargetState)
	}
	if result.RequestedAt != nil {
		value["requestedAt"] = timestamp(*result.RequestedAt)
	}
	return value
}

func redriveRefusal(err error) error {
	var limit *workhorse.RedriveNameSizeLimitError
	if errors.As(err, &limit) {
		return &RPCError{Status: 400, Code: "BAD_REQUEST", Message: fmt.Sprintf("Cannot redrive task %s: its task type exceeds 256 UTF-8 bytes.", limit.SourceTaskID)}
	}
	return err
}

func (service *backend) redriveTask(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	result, err := service.admin.Redrive(ctx, fmt.Sprint(value["id"]), adminAudit(value, actor))
	if err != nil {
		return nil, redriveRefusal(err)
	}
	if result.Status == "not_found" {
		return nil, &RPCError{Status: 404, Code: "NOT_FOUND", Message: "Task not found"}
	}
	return redriveResult(result), nil
}

func (service *backend) redriveDeadLetters(ctx context.Context, input any, actor string) (any, error) {
	return service.redrivePage(ctx, input, actor, false)
}

func (service *backend) previewRedriveDeadLetters(ctx context.Context, input any, actor string) (any, error) {
	return service.redrivePage(ctx, input, actor, true)
}

func (service *backend) redrivePage(ctx context.Context, input any, actor string, dryRun bool) (any, error) {
	value, _ := document(input)
	filter := workhorse.DeadLetterFilter{Tags: tagSlice(value["tags"])}
	if queue, ok := value["queue"].(string); ok {
		filter.Queue = queue
	}
	if taskType, ok := value["taskType"].(string); ok {
		filter.Type = taskType
	}
	options := workhorse.BulkRedriveOptions{DryRun: dryRun, Limit: redriveLimit(value["limit"])}
	if cursor, ok := value["cursor"].(map[string]any); ok {
		finished, err := time.Parse(time.RFC3339Nano, fmt.Sprint(cursor["finishedAt"]))
		if err != nil {
			return nil, &RPCError{
				Status: 400, Code: "BAD_REQUEST", Message: "Redrive cursor is not a timestamp",
			}
		}
		options.Cursor = &workhorse.AdminCursor{
			OccurredAt: finished,
			TaskID:     fmt.Sprint(cursor["taskId"]),
		}
	}
	page, err := service.admin.RedriveMany(ctx, filter, adminAudit(value, actor), options)
	if err != nil {
		return nil, redriveRefusal(err)
	}
	results := make([]any, 0, len(page.Results))
	for _, result := range page.Results {
		results = append(results, redriveResult(result))
	}
	response := map[string]any{"results": results, "nextCursor": nil}
	if page.NextCursor != nil {
		response["nextCursor"] = map[string]any{
			"finishedAt": page.NextCursor.OccurredAt.UTC().Format(redriveCursorLayout),
			"taskId":     page.NextCursor.TaskID,
		}
	}
	return response, nil
}

// signalTask and completeHumanWait read the retained JSON as text. The pgx executor decodes jsonb
// into Go values while database/sql hands back raw bytes, so text gives both executors one shape
// for decodeJSONCell, and a JSON string or null survives the round trip. The retained JSON is an
// application value, so the dashboard returns it without timestamp normalization.
func (service *backend) signalTask(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	payload, _ := json.Marshal(value["payload"])
	rows, err := service.executor.Query(ctx, "SELECT status,payload::text AS payload,delivered_at,delivered_by FROM workhorse.send_signal_v2($1::uuid,$2::text,$3::jsonb,$4::text,$5::text)", value["id"], value["name"], payload, value["idempotencyKey"], actor)
	if err != nil {
		return nil, err
	}
	row, err := oneRow(rows, "send_signal_v2")
	if err != nil {
		return nil, err
	}
	if row["status"] != "conflict" {
		logOperation(ctx, "workhorse.task.signal_processed", "Task signal processed",
			slog.Any("workhorse.task.id", value["id"]), slog.Any("workhorse.signal.name", value["name"]),
			slog.Any("workhorse.signal.status", row["status"]))
	}
	if row["status"] == "not_found" {
		return nil, &RPCError{Status: 404, Code: "NOT_FOUND", Message: "Task not found"}
	}
	delivered, err := decodeJSONCell(row["payload"])
	if err != nil {
		return nil, err
	}
	return map[string]any{"status": row["status"], "taskId": value["id"], "name": value["name"], "payload": delivered, "deliveredAt": timestamp(row["delivered_at"]), "deliveredBy": row["delivered_by"]}, nil
}

func (service *backend) completeHumanWait(ctx context.Context, input any, actor string) (any, error) {
	value, _ := document(input)
	payload, _ := json.Marshal(value["result"])
	rows, err := service.executor.Query(ctx, "SELECT status,result::text AS result,completed_at,completed_by FROM workhorse.complete_human_wait_v1($1::uuid,$2::text,$3::jsonb,$4::text,$5::text)", value["id"], value["name"], payload, value["idempotencyKey"], actor)
	if err != nil {
		return nil, err
	}
	row, err := oneRow(rows, "complete_human_wait_v1")
	if err != nil {
		return nil, err
	}
	if row["status"] != "conflict" {
		logOperation(ctx, "workhorse.task.human_wait_processed", "Human wait completion processed",
			slog.Any("workhorse.task.id", value["id"]), slog.Any("workhorse.human_wait.name", value["name"]),
			slog.Any("workhorse.human_wait.status", row["status"]))
	}
	if row["status"] == "not_found" {
		return nil, &RPCError{Status: 404, Code: "NOT_FOUND", Message: "Task not found"}
	}
	decision, err := decodeJSONCell(row["result"])
	if err != nil {
		return nil, err
	}
	return map[string]any{"status": row["status"], "taskId": value["id"], "name": value["name"], "result": decision, "completedAt": timestamp(row["completed_at"]), "completedBy": row["completed_by"]}, nil
}

// logOperation writes the info record that the queue writes for the same operation. The dashboard
// runs the cancel and delivery statements itself, so without it a dashboard action writes no
// record. It uses slog.Default(), as the host error records of the dashboard do. A logger that
// panics does not change the result of the operation.
func logOperation(ctx context.Context, event, message string, attributes ...slog.Attr) {
	defer func() { _ = recover() }()
	logger := slog.Default()
	if !logger.Enabled(ctx, slog.LevelInfo) {
		return
	}
	logger.LogAttrs(ctx, slog.LevelInfo, message, append([]slog.Attr{slog.String("event.name", event)}, attributes...)...)
}
