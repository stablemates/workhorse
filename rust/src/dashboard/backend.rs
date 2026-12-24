//! The built-in dashboard/v1 procedures, each one statement from the generated catalogue or one
//! [`Admin`] call.
use std::time::{Duration, Instant};

use chrono::{DateTime, NaiveTime, Utc};
use serde_json::{json, Map, Value};
use tokio::sync::Mutex;
use tokio_postgres::types::ToSql;
use tokio_postgres::Row;
use uuid::Uuid;

use super::v1_generated as statements;
use super::{ProcedureError, RpcError};
use crate::queue::exactly_one;
use crate::queue::Rows as _;
use crate::sql_catalogue_generated as sql;
use crate::{
    Admin, AdminAudit, BulkRedriveOptions, DeadLetterCursor, DeadLetterFilter, Error, Executor,
    QueueTier, RedriveResult, RedriveStatus,
};

type Procedure = Result<Value, ProcedureError>;

/// Every procedure this module implements. `enqueueTest` and `setSchedulePaused` stay host
/// extensions, as in the Go and Python backends.
pub(super) const BUILT_INS: &[&str] = &[
    "meta",
    "taskCounts",
    "taskFacets",
    "queues",
    "tasks",
    "tasksCursor",
    "activity",
    "cron",
    "workers",
    "humanWaits",
    "events",
    "eventDetail",
    "previewRetentionPolicy",
    "taskDetail",
    "settings",
    "system",
    "checkpointValue",
    "taskValue",
    "setQueuePaused",
    "purgeQueue",
    "setQueueTier",
    "setQueueHistory",
    "setWorkerPaused",
    "overrideMaintenancePolicy",
    "revertMaintenancePolicy",
    "overrideRetentionPolicy",
    "revertRetentionPolicy",
    "runTaskNow",
    "cancelTask",
    "signalTask",
    "completeHumanWait",
    "redriveTask",
    "redriveDeadLetters",
    "previewRedriveDeadLetters",
    "taskGroups",
    "taskGroupDetail",
    "cancelTaskGroup",
    "statsExport",
];

/// How long one health document serves nearby reads. It matches the TypeScript, Go and Python
/// hosts, so every backend agrees on staleness.
const QUEUE_HEALTH_TTL: Duration = Duration::from_secs(3);

/// The window `queue_health_v1` applies when a caller supplies none.
const QUEUE_HEALTH_WINDOW: chrono::Duration = chrono::Duration::hours(24);

/// The SQLSTATE of a statement that PostgreSQL cancels for its `statement_timeout`.
const QUERY_CANCELED: &str = "57014";

/// `dashboard_queues_v1` with a JSONB input carrying the cached `queue_health_v1` snapshot.
const DASHBOARD_QUEUES_V1_WITH_INPUT: &str =
    r#"SELECT workhorse.dashboard_queues_v1($1::jsonb) AS result"#;

/// The `result` column of the one row of a dashboard statement.
fn json_result(rows: &[Row]) -> Result<Option<Value>, ProcedureError> {
    Ok(exactly_one(rows, "dashboard JSON projection")?.try_get("result").map_err(Error::from)?)
}

pub(super) struct Backend<E: Executor> {
    pub(super) admin: Admin<E>,
    /// The read bound in milliseconds, as the text that `set_config` takes.
    statement_timeout_ms: String,
    pub(super) environment: String,
    pub(super) configured_workers: Vec<String>,
    pub(super) read_only: bool,
    pub(super) maintenance_loops: Value,
    redact_error_stacks: bool,
    health: Mutex<Option<(Value, Instant)>>,
}

impl<E: Executor> Backend<E> {
    pub(super) fn new(
        executor: E,
        environment: String,
        configured_workers: Vec<String>,
        read_only: bool,
        maintenance_loops: Value,
        statement_timeout: Duration,
        redact_error_stacks: bool,
    ) -> Self {
        Self {
            admin: Admin::new(executor),
            statement_timeout_ms: statement_timeout.as_millis().to_string(),
            environment,
            configured_workers,
            read_only,
            maintenance_loops,
            redact_error_stacks,
            health: Mutex::new(None),
        }
    }

    pub(super) fn executor(&self) -> &E {
        self.admin.executor()
    }

    /// Runs one built-in procedure; `None` when `name` is not one.
    pub(super) async fn call(&self, name: &str, input: Value, actor: &str) -> Option<Procedure> {
        let writable = !self.read_only;
        Some(match name {
            "meta" => Ok(json!({ "environment": self.environment })),
            "taskCounts" => self.json_query(sql::DASHBOARD_TASK_COUNTS_V1, None).await,
            "taskFacets" => {
                let mut query = json!({ "configuredWorkers": self.configured_workers });
                // A filter menu names its list, and the procedure then reads only that list.
                if let Some(facet) = input.get("facet").and_then(Value::as_str) {
                    query["facet"] = facet.into();
                }
                // With a search, the list holds only the values that contain the text.
                if let Some(search) = input.get("search").and_then(Value::as_str) {
                    query["search"] = search.into();
                }
                self.json_query(sql::DASHBOARD_TASK_FACETS_V1, Some(query)).await
            }
            "queues" => self.queues().await,
            "tasks" => self.tasks(input).await,
            "tasksCursor" => {
                let mut value = document(input);
                value.insert("canCompleteHumanWait".into(), writable.into());
                let result =
                    self.raw_json_query(sql::DASHBOARD_TASKS_CURSOR_V1, Some(value.into()));
                result.await.map(Option::unwrap_or_default)
            }
            "activity" => self.json_query(sql::DASHBOARD_ACTIVITY_V1, Some(input)).await,
            "cron" => {
                let input = json!({ "maintenanceLoops": self.maintenance_loops });
                self.json_query(sql::DASHBOARD_CRON_V1, Some(input)).await
            }
            "workers" => {
                let input = json!({
                    "configuredWorkers": self.configured_workers,
                    "canManageWorkers": writable,
                });
                self.json_query(sql::DASHBOARD_WORKERS_V1, Some(input)).await
            }
            "humanWaits" => self.human_waits().await,
            "events" => {
                let input = self.with_stack_redaction(input);
                self.json_query(sql::DASHBOARD_EVENTS_V1, Some(input)).await
            }
            "eventDetail" => {
                let input = self.with_stack_redaction(input);
                let result = self.raw_json_query(sql::DASHBOARD_EVENT_DETAIL_V1, Some(input)).await;
                found(result, "Event not found")
            }
            // The function merges the definition into the current policy and caps each count.
            "previewRetentionPolicy" => {
                self.json_query(sql::DASHBOARD_RETENTION_PREVIEW_V1, Some(input)).await
            }
            "taskDetail" => self.task_detail(input).await,
            "settings" => self.settings(writable).await,
            "system" => self.system(input).await,
            // The SQL function applies each default, truncates and clamps each number, and reports it.
            "statsExport" => match stats_export_query(document(input)) {
                Ok(query) => {
                    self.json_query(sql::DASHBOARD_STATS_EXPORT_V1, Some(Value::Object(query)))
                        .await
                }
                Err(error) => Err(error.into()),
            },
            "checkpointValue" => {
                let result = self.optional_query(sql::DASHBOARD_CHECKPOINT_VALUE_V1, input).await;
                found(result, "Checkpoint not found")
            }
            "taskValue" => found(
                self.optional_query(sql::DASHBOARD_TASK_VALUE_V1, input).await,
                "Task not found",
            ),
            "setQueuePaused" => self.set_queue_paused(input, actor).await,
            "purgeQueue" => {
                let value = document(input);
                let (queue, audit) = (text(&value, "queue"), audit(&value, actor));
                let deleted = self.admin.purge_queue(&queue, &audit).await;
                deleted.map(|count| json!({ "deletedCount": count })).map_err(Into::into)
            }
            "setQueueTier" => self.set_queue_tier(input, actor).await,
            "setQueueHistory" => self.set_queue_history(input).await,
            "setWorkerPaused" => self.set_worker_paused(input, actor).await,
            "overrideMaintenancePolicy" => self.override_maintenance_policy(input, actor).await,
            "revertMaintenancePolicy" => {
                self.revert(sql::REVERT_MAINTENANCE_POLICY_V2, input, actor).await
            }
            "overrideRetentionPolicy" => {
                let value = document(input);
                let audit = audit(&value, actor);
                let definition: Map<String, Value> = object(&value, "definition")
                    .into_iter()
                    .map(|(key, item)| (snake(&key), item))
                    .collect();
                let definition = Value::Object(definition);
                let params: [&(dyn ToSql + Sync); 4] =
                    [&definition, &audit.actor, &audit.reason, &audit.request_id];
                let rows = self.rows(sql::OVERRIDE_RETENTION_POLICY_V2, &params).await;
                rows.map(|_| Value::Null).map_err(Into::into)
            }
            "revertRetentionPolicy" => {
                self.revert(sql::REVERT_RETENTION_POLICY_V2, input, actor).await
            }
            "runTaskNow" => self.run_task_now(input, actor).await,
            "cancelTask" => self.cancel_task(input, actor).await,
            "signalTask" => self.deliver(input, actor, Delivery::Signal).await,
            "completeHumanWait" => self.deliver(input, actor, Delivery::HumanWait).await,
            "redriveTask" => self.redrive_task(input, actor).await,
            "redriveDeadLetters" => self.redrive_dead_letters(input, actor, false).await,
            "previewRedriveDeadLetters" => self.redrive_dead_letters(input, actor, true).await,
            // The task group procedures (ADR 0095) run the statements that generate-bindings.ts
            // copies from the TypeScript server, so every backend answers with the same JSON.
            "taskGroups" => self.json_query(statements::TASK_GROUPS, Some(input)).await,
            "taskGroupDetail" => {
                let mut value = document(input);
                value.insert("canCancel".into(), writable.into());
                let result = self.optional_query(statements::TASK_GROUP_DETAIL, value.into());
                found(result.await, "Task group not found")
            }
            "cancelTaskGroup" => self.cancel_task_group(input, actor).await,
            _ => return None,
        })
    }

    /// Runs one mutation statement on the caller's executor, with no read bound.
    async fn rows(
        &self,
        statement: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        self.executor().rows(statement, params).await
    }

    /// Runs one read statement in its own read-only transaction under the statement timeout. A
    /// read that PostgreSQL cancels answers the `TIMEOUT` RPC error, as the TypeScript host does.
    ///
    /// The transaction needs a connection of its own, which only a pool can lend. A read through a
    /// client or a caller transaction runs directly and with no bound: a `BEGIN` there starts no new
    /// transaction, so a `COMMIT` would end the caller's, and a local setting stays in it.
    async fn read_rows(
        &self,
        statement: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, ProcedureError> {
        let result = match self.executor().dashboard_read_pool() {
            Some(pool) => {
                crate::queue::bounded_read(pool, &self.statement_timeout_ms, statement, params)
                    .await
            }
            None => self.executor().rows(statement, params).await,
        };
        result.map_err(|error| match error.sqlstate() {
            Some(QUERY_CANCELED) => {
                RpcError::new(408, "TIMEOUT", "This read exceeded its time bound").into()
            }
            _ => error.into(),
        })
    }

    async fn json_query(&self, statement: &str, input: Option<Value>) -> Procedure {
        Ok(self.raw_json_query(statement, input).await?.unwrap_or_default())
    }

    /// Reads the `result` column exactly as SQL wrote it. SQL formats every metadata timestamp
    /// through `dashboard_iso_v1`, and payloads, results, checkpoints, progress and event
    /// details are application or Workhorse values the dashboard must show unchanged.
    async fn raw_json_query(
        &self,
        statement: &str,
        input: Option<Value>,
    ) -> Result<Option<Value>, ProcedureError> {
        let rows = match &input {
            Some(input) => self.read_rows(statement, &[input]).await?,
            None => self.read_rows(statement, &[]).await?,
        };
        json_result(&rows)
    }

    async fn optional_query(
        &self,
        statement: &str,
        input: Value,
    ) -> Result<Option<Value>, ProcedureError> {
        self.raw_json_query(statement, Some(input)).await
    }

    /// Reads the raw `queue_health_v1` document and shares it for [`QUEUE_HEALTH_TTL`].
    ///
    /// One dashboard page reads the document from several procedures, and composing it is a pass
    /// over live queue state. The lock also serialises concurrent misses, so a burst shares one
    /// read. A failed read is never cached.
    async fn queue_health(&self) -> Result<Value, ProcedureError> {
        let mut cached = self.health.lock().await;
        if let Some((value, expires_at)) = cached.as_ref() {
            if Instant::now() < *expires_at {
                return Ok(value.clone());
            }
        }
        let since = Utc::now() - QUEUE_HEALTH_WINDOW;
        let rows = self.read_rows(sql::QUEUE_HEALTH_V1, &[&since]).await?;
        let value: Value =
            exactly_one(&rows, "queue_health_v1")?.try_get("snapshot").map_err(Error::from)?;
        *cached = Some((value.clone(), Instant::now() + QUEUE_HEALTH_TTL));
        Ok(value)
    }

    async fn tasks(&self, input: Value) -> Procedure {
        let mut value = document(input);
        let defaults = json!({
            "filter": "all", "queue": null, "page": 1, "worker": null, "taskType": null,
            "priority": null, "sort": "updated", "tags": [], "search": null, "pageSize": 50,
            "count": "none",
        });
        if let Value::Object(defaults) = defaults {
            for (key, default) in defaults {
                value.entry(key).or_insert(default);
            }
        }
        value.insert("canCompleteHumanWait".into(), (!self.read_only).into());
        self.json_query(sql::DASHBOARD_TASKS_V1, Some(value.into())).await
    }

    async fn queues(&self) -> Procedure {
        let health = self.queue_health().await?;
        let input = json!({ "health": health });
        let Value::Object(mut page) =
            self.json_query(DASHBOARD_QUEUES_V1_WITH_INPUT, Some(input)).await?
        else {
            return Err(Error::invalid("dashboard_queues_v1 did not return an object").into());
        };
        // This host provides every queue mutation, so writable mode alone sets the flags.
        let writable = !self.read_only;
        for flag in ["canPause", "canPurge", "canSetTier", "canSetHistory"] {
            page.insert(flag.into(), writable.into());
        }
        Ok(page.into())
    }

    async fn settings(&self, writable: bool) -> Procedure {
        let health = self.queue_health().await?;
        let input = json!({ "writable": writable, "settingsController": true, "health": health });
        self.json_query(sql::DASHBOARD_SETTINGS_V1, Some(input)).await
    }

    async fn system(&self, input: Value) -> Procedure {
        let Value::Object(mut value) = input else {
            return Err(Error::invalid("dashboard input is not an object").into());
        };
        let health = self.queue_health().await?;
        value.insert("health".into(), health);
        self.json_query(sql::DASHBOARD_SYSTEM_V1, Some(value.into())).await
    }

    async fn human_waits(&self) -> Procedure {
        let health = self.queue_health().await?;
        let writable = !self.read_only;
        let input = json!({ "canComplete": writable, "canSignal": writable, "health": health });
        self.json_query(sql::DASHBOARD_HUMAN_WAITS_V1, Some(input)).await
    }

    /// Sets the `redactErrorStacks` key of a history read from the host option. The host has
    /// already dropped each input key that the request schema does not declare, so a request
    /// cannot set it.
    fn with_stack_redaction(&self, input: Value) -> Value {
        let mut value = document(input);
        value.insert("redactErrorStacks".into(), self.redact_error_stacks.into());
        value.into()
    }

    async fn task_detail(&self, input: Value) -> Procedure {
        let mut value = document(self.with_stack_redaction(input));
        let health = self.queue_health().await?;
        value.insert("canSignal".into(), (!self.read_only).into());
        value.insert("canCompleteHumanWait".into(), (!self.read_only).into());
        value.insert("health".into(), health);
        found(
            self.optional_query(sql::DASHBOARD_TASK_DETAIL_V1, value.into()).await,
            "Task not found",
        )
    }

    /// Seals the group and cancels each member task that is not terminal. The authenticated
    /// actor is the actor of the cancel.
    async fn cancel_task_group(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let audit = audit(&value, actor);
        let request = json!({
            "id": value.get("id"),
            "actor": audit.actor,
            "reason": audit.reason,
            "requestId": audit.request_id,
        });
        // The cancel is a mutation, so it runs on the caller's executor with no read bound.
        let result = match self.rows(statements::CANCEL_TASK_GROUP, &[&request]).await {
            Ok(rows) => json_result(&rows),
            Err(error) => Err(error.into()),
        };
        found(result, "Task group not found")
    }

    async fn set_queue_paused(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let paused = value.get("paused").and_then(Value::as_bool).unwrap_or(false);
        let (queue, audit) = (text(&value, "queue"), audit(&value, actor));
        if paused {
            self.admin.pause_queue(&queue, &audit).await?;
        } else {
            self.admin.resume_queue(&queue, &audit).await?;
        }
        Ok(json!({ "paused": paused }))
    }

    /// Moves a queue between tiers. `set_queue_tier_v1` holds every guard; a refusal it names
    /// becomes a status with a null tier, and the switch changes nothing.
    async fn set_queue_tier(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let tier = QueueTier::parse(&text(&value, "tier"))
            .ok_or_else(|| Error::invalid("tier must be fast or full"))?;
        let (queue, audit) = (text(&value, "queue"), audit(&value, actor));
        match self.admin.set_queue_tier(&queue, tier, &audit).await {
            Ok(tier) => Ok(json!({ "status": "set", "tier": tier.as_str() })),
            Err(error) => match refused_tier_status(&error) {
                Some(status) => Ok(json!({ "status": status, "tier": null })),
                None => Err(error.into()),
            },
        }
    }

    /// Changes which history a fast-tier queue records. An omitted setting keeps its value.
    async fn set_queue_history(&self, input: Value) -> Procedure {
        let value = document(input);
        let setting = |key: &str| value.get(key).and_then(Value::as_bool);
        let (attempts, claims) = (setting("recordAttempts"), setting("recordClaims"));
        let history =
            self.admin.set_queue_history(&text(&value, "queue"), attempts, claims).await?;
        Ok(json!({
            "recordAttempts": history.record_attempts,
            "recordClaims": history.record_claims,
        }))
    }

    async fn set_worker_paused(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let paused = value.get("paused").and_then(Value::as_bool).unwrap_or(false);
        let worker = text(&value, "workerId");
        match self.admin.set_worker_paused(&worker, paused, &audit(&value, actor)).await? {
            Some(result) => Ok(json!({ "paused": result.paused })),
            None => Err(RpcError::not_found("Worker not found").into()),
        }
    }

    /// The actor of a settings change is the authenticated actor, as for queue control. The
    /// reason and the request ID come from the audit of the request.
    async fn override_maintenance_policy(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let audit = audit(&value, actor);
        let definition = object(&value, "definition");
        let number = |name: &str| -> Result<Option<i32>, Error> {
            definition
                .get(name)
                .filter(|value| !value.is_null())
                .map(|value| {
                    super::json_i64(value)
                        .ok_or_else(|| Error::invalid(format!("{name} is out of range")))
                        .and_then(|value| integer(value, name))
                })
                .transpose()
        };
        let timezone = definition.get("timezone").and_then(Value::as_str);
        let local_time = match definition.get("historyRetentionLocalTime").and_then(Value::as_str) {
            Some(value) => Some(
                NaiveTime::parse_from_str(value, "%H:%M:%S")
                    .or_else(|_| NaiveTime::parse_from_str(value, "%H:%M"))
                    .map_err(|_| Error::invalid("historyRetentionLocalTime is not a time"))?,
            ),
            None => None,
        };
        let partition = number("partitionPreparationIntervalMs")?;
        let cleanup = number("terminalCleanupIntervalMs")?;
        let rollup = number("statisticsRollupIntervalMs")?;
        let groups = number("statisticsGroupLimit")?;
        let buckets = number("statisticsRecomputeBuckets")?;
        let params: [&(dyn ToSql + Sync); 10] = [
            &timezone,
            &partition,
            &cleanup,
            &local_time,
            &rollup,
            &groups,
            &buckets,
            &audit.actor,
            &audit.reason,
            &audit.request_id,
        ];
        self.rows(sql::OVERRIDE_MAINTENANCE_POLICY_V2, &params).await?;
        Ok(Value::Null)
    }

    async fn revert(&self, statement: &str, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let audit = audit(&value, actor);
        let settings: Vec<String> = match value.get("settings") {
            Some(Value::Array(items)) => {
                items.iter().filter_map(Value::as_str).map(snake).collect()
            }
            _ => Vec::new(),
        };
        self.rows(statement, &[&settings, &audit.actor, &audit.reason, &audit.request_id]).await?;
        Ok(Value::Null)
    }

    async fn run_task_now(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let (id, audit) = (task_id(&value)?, object(&value, "audit"));
        let (reason, request_id) = (
            audit.get("reason").and_then(Value::as_str),
            audit.get("requestId").and_then(Value::as_str),
        );
        let rows = self.rows(sql::RUN_TASK_NOW_V1, &[&id, &actor, &reason, &request_id]).await?;
        let row = exactly_one(&rows, "run_task_now_v1")?;
        let status: String = row.try_get("status").map_err(Error::from)?;
        if status == "not_found" {
            return Err(RpcError::not_found("Task not found").into());
        }
        Ok(json!({
            "status": status,
            "id": value.get("id"),
            "state": column::<Option<String>>(row, "state")?,
            "runAt": optional_timestamp(column(row, "run_at")?),
        }))
    }

    async fn cancel_task(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let id = task_id(&value)?;
        let reason =
            object(&value, "audit").get("reason").and_then(Value::as_str).map(str::to_owned);
        let rows = self.rows(sql::CANCEL_V1, &[&id, &actor, &reason]).await?;
        let row = exactly_one(&rows, "cancel_v1")?;
        let status: String = column(row, "status")?;
        // The queue counts and logs this result, so a dashboard action does too.
        crate::telemetry::record_cancellation(&status);
        crate::queue::log_cancellation_processed(
            id,
            column::<Option<String>>(row, "state")?.as_deref(),
            &status,
        );
        if status == "not_found" {
            return Err(RpcError::not_found("Task not found").into());
        }
        Ok(json!({
            "status": status,
            "taskId": value.get("id"),
            "state": column::<Option<String>>(row, "state")?,
            "currentAttempt": column::<Option<i32>>(row, "current_attempt")?,
            "requestedAt": optional_timestamp(column(row, "requested_at")?),
            "requestedBy": column::<Option<String>>(row, "requested_by")?,
            "reason": column::<Option<String>>(row, "reason")?,
            "finishedAt": optional_timestamp(column(row, "finished_at")?),
        }))
    }

    async fn deliver(&self, input: Value, actor: &str, delivery: Delivery) -> Procedure {
        let value = document(input);
        let (statement, input_key, value_key, at, by, at_key, by_key) = match delivery {
            Delivery::Signal => (
                sql::SEND_SIGNAL_V2,
                "payload",
                "payload",
                "delivered_at",
                "delivered_by",
                "deliveredAt",
                "deliveredBy",
            ),
            Delivery::HumanWait => (
                sql::COMPLETE_HUMAN_WAIT_V1,
                "result",
                "result",
                "completed_at",
                "completed_by",
                "completedAt",
                "completedBy",
            ),
        };
        let id = task_id(&value)?;
        let name = value.get("name").and_then(Value::as_str);
        let document = value.get(input_key).cloned().unwrap_or(Value::Null);
        let key = value.get("idempotencyKey").and_then(Value::as_str);
        let rows = self.rows(statement, &[&id, &name, &document, &key, &actor]).await?;
        let row = rows.first().ok_or_else(|| Error::invalid("delivery returned no row"))?;
        let status: String = column(row, "status")?;
        // The queue writes these records for each answer but a conflict, so a dashboard action
        // writes them too.
        if status != "conflict" {
            let name = name.unwrap_or_default();
            match delivery {
                Delivery::Signal => crate::queue::log_signal_processed(id, name, &status),
                Delivery::HumanWait => crate::queue::log_human_wait_processed(id, name, &status),
            }
        }
        if status == "not_found" {
            return Err(RpcError::not_found("Task not found").into());
        }
        let mut result = Map::new();
        result.insert("status".into(), status.into());
        result.insert("taskId".into(), value.get("id").cloned().unwrap_or_default());
        result.insert("name".into(), name.into());
        result
            .insert(value_key.into(), column::<Option<Value>>(row, value_key)?.unwrap_or_default());
        result.insert(at_key.into(), optional_timestamp(column(row, at)?));
        result.insert(by_key.into(), column::<Option<String>>(row, by)?.into());
        Ok(result.into())
    }

    async fn redrive_task(&self, input: Value, actor: &str) -> Procedure {
        let value = document(input);
        let result = self.admin.redrive(task_id(&value)?, &audit(&value, actor)).await?;
        if result.status == RedriveStatus::NotFound {
            return Err(RpcError::not_found("Task not found").into());
        }
        Ok(redrive_result(&result))
    }

    async fn redrive_dead_letters(&self, input: Value, actor: &str, dry_run: bool) -> Procedure {
        let value = document(input);
        let string = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
        // The listing sends tags exactly as an operator selected them, so unlike a policy
        // setting name they cross the boundary unchanged.
        let tags = match value.get("tags") {
            Some(Value::Array(items)) => {
                items.iter().filter_map(Value::as_str).map(str::to_owned).collect()
            }
            _ => Vec::new(),
        };
        let filter = DeadLetterFilter {
            queue: string("queue"),
            task_type: string("taskType"),
            tags,
            ..Default::default()
        };
        let limit = value
            .get("limit")
            .and_then(super::json_i64)
            .and_then(|limit| u32::try_from(limit).ok());
        let mut options =
            BulkRedriveOptions { dry_run, limit: limit.unwrap_or(100), ..Default::default() };
        if let Some(Value::Object(cursor)) = value.get("cursor") {
            let finished_at = cursor
                .get("finishedAt")
                .and_then(Value::as_str)
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .ok_or_else(|| RpcError::bad_request("Redrive cursor is not a timestamp"))?;
            let task_id = cursor
                .get("taskId")
                .and_then(Value::as_str)
                .and_then(|value| Uuid::parse_str(value).ok())
                .ok_or_else(|| Error::invalid("redrive cursor taskId is not a UUID"))?;
            options.cursor =
                Some(DeadLetterCursor { finished_at: finished_at.with_timezone(&Utc), task_id });
        }
        let page = self.admin.redrive_many(filter, &audit(&value, actor), options).await?;
        let results: Vec<Value> = page.results.iter().map(redrive_result).collect();
        // PostgreSQL returns this cursor as exact microsecond text, and every backend hands back
        // the same characters: a cursor rounded to the millisecond would point just before the
        // page it already redrove, and the next page would redrive that row a second time.
        let next_cursor = page.next_cursor.map(|cursor| {
            json!({
                "finishedAt": cursor.finished_at.format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string(),
                "taskId": cursor.task_id,
            })
        });
        Ok(json!({ "results": results, "nextCursor": next_cursor }))
    }
}

#[derive(Clone, Copy)]
enum Delivery {
    Signal,
    HumanWait,
}

/// The wire status of a tier switch that `set_queue_tier_v1` refused, or `None` for another
/// error. The function names its guard in the error detail; this only maps that name.
fn refused_tier_status(error: &Error) -> Option<&'static str> {
    match error {
        Error::FastTierUnsupported { feature, .. } => match feature.as_str() {
            "tier change" => Some("live_tasks"),
            "concurrency policies" => Some("concurrency_policy"),
            "rate-limit policies" => Some("rate_limit_policy"),
            _ => None,
        },
        _ => None,
    }
}

fn found(result: Result<Option<Value>, ProcedureError>, message: &str) -> Procedure {
    match result? {
        None | Some(Value::Null) => Err(RpcError::not_found(message).into()),
        Some(value) => Ok(value),
    }
}

/// The `statsExport` input with `windowDays` and `pairLimit` as the nearest doubles, as
/// `JSON.parse` reads them in the TypeScript host. The host already read each request number as
/// ADR 0132 states. These two fields have no range, so this step makes each one an explicit double.
/// A number past the double range is `BAD_REQUEST`, because `JSON.parse` reads it as infinity.
fn stats_export_query(mut query: Map<String, Value>) -> Result<Map<String, Value>, RpcError> {
    for field in ["windowDays", "pairLimit"] {
        let Some(Value::Number(number)) = query.get(field) else {
            continue;
        };
        let value = number.as_f64().unwrap_or(f64::INFINITY);
        // JSON.stringify writes -0 as 0.
        let value = if value == 0.0 { 0.0 } else { value };
        let Some(number) = serde_json::Number::from_f64(value) else {
            return Err(RpcError::bad_request(format!("{field} must be inside the double range")));
        };
        query.insert(field.to_owned(), Value::Number(number));
    }
    Ok(query)
}

fn document(input: Value) -> Map<String, Value> {
    match input {
        Value::Object(value) => value,
        _ => Map::new(),
    }
}

fn object(value: &Map<String, Value>, key: &str) -> Map<String, Value> {
    match value.get(key) {
        Some(Value::Object(item)) => item.clone(),
        _ => Map::new(),
    }
}

/// A string field, or the text of any other value, as Go's `fmt.Sprint` reads it.
fn text(value: &Map<String, Value>, key: &str) -> String {
    match value.get(key) {
        Some(Value::String(item)) => item.clone(),
        Some(item) => item.to_string(),
        None => String::new(),
    }
}

fn task_id(value: &Map<String, Value>) -> Result<Uuid, Error> {
    Uuid::parse_str(&text(value, "id")).map_err(|_| Error::invalid("task id is not a UUID"))
}

fn integer(value: i64, name: &str) -> Result<i32, Error> {
    i32::try_from(value).map_err(|_| Error::invalid(format!("{name} is out of range")))
}

fn audit(value: &Map<String, Value>, actor: &str) -> AdminAudit {
    let audit = object(value, "audit");
    let field = |key: &str| audit.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
    AdminAudit { actor: actor.to_owned(), reason: field("reason"), request_id: field("requestId") }
}

fn column<'a, T: tokio_postgres::types::FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    Ok(row.try_get(name)?)
}

/// Converts a camelCase setting name to the snake_case column PostgreSQL stores it under.
fn snake(value: &str) -> String {
    let mut result = String::with_capacity(value.len() + 4);
    for character in value.chars() {
        if character.is_ascii_uppercase() {
            result.push('_');
            result.push(character.to_ascii_lowercase());
        } else {
            result.push(character);
        }
    }
    result
}

fn redrive_result(result: &RedriveResult) -> Value {
    json!({
        "status": result.status.as_str(),
        "sourceTaskId": result.source_task_id,
        "targetTaskId": result.target_task_id,
        "sourceState": result.source_state.map(|state| state.as_str()),
        "targetState": result.target_state.map(|state| state.as_str()),
        "requestedAt": optional_timestamp(result.requested_at),
    })
}

/// One instant serializes to one string in every language: UTC with exactly three fractional
/// digits, as JavaScript's `Date.toISOString()` writes it.
fn timestamp(value: DateTime<Utc>) -> String {
    value.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn optional_timestamp(value: Option<DateTime<Utc>>) -> Value {
    value.map_or(Value::Null, |value| timestamp(value).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_each_refused_tier_switch_to_its_status() {
        let refusal = |feature: &str| Error::FastTierUnsupported {
            queue: "mail".into(),
            feature: feature.into(),
            ordinal: None,
        };
        assert_eq!(refused_tier_status(&refusal("tier change")), Some("live_tasks"));
        assert_eq!(
            refused_tier_status(&refusal("concurrency policies")),
            Some("concurrency_policy")
        );
        assert_eq!(refused_tier_status(&refusal("rate-limit policies")), Some("rate_limit_policy"));
        assert_eq!(refused_tier_status(&refusal("durable steps")), None);
        assert_eq!(refused_tier_status(&Error::invalid("other")), None);
    }

    #[test]
    fn snake_cases_setting_names() {
        assert_eq!(snake("taskEventRetentionDays"), "task_event_retention_days");
    }

    /// statsExport reads windowDays and pairLimit as doubles, as JSON.parse does in the
    /// TypeScript host.
    #[test]
    fn reads_the_two_stats_export_numbers_as_doubles() {
        let input: Value = serde_json::from_str(
            r#"{"windowDays":9007199254740993,"pairLimit":-1e-20000,"grain":"day"}"#,
        )
        .unwrap();
        let query = stats_export_query(document(input)).unwrap();
        assert_eq!(
            Value::Object(query).to_string(),
            r#"{"grain":"day","pairLimit":0.0,"windowDays":9007199254740992.0}"#
        );
    }
}
