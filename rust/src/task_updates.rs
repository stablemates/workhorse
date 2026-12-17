//! State and updates that a full-tier task with a handler version explicitly accepts.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::context::{finite_json, status};
use crate::queue::{exactly_one, parse_status, validate_delivery_name, Rows as _};
use crate::sql_catalogue_generated as sql;
use crate::types::string_enum;
use crate::{Error, Executor, HandlerContext, Operation, Queue};

/// The state the handler published, including any changes from applied updates.
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct PublishedTaskState {
    pub state: Value,
    pub revision: i32,
}

string_enum!(
    /// The status of a new or repeated update request, including refusals.
    #[non_exhaustive]
    TaskUpdateRequestStatus {
        Pending => "pending",
        Applied => "applied",
        Rejected => "rejected",
        Closed => "closed",
        Conflict => "conflict",
        Unavailable => "unavailable",
        Invalid => "invalid",
        Full => "full",
        Stale => "stale",
        LimitExceeded => "limit_exceeded",
        NotFound => "not_found",
    }
);

string_enum!(
    /// The status of a retained update receipt.
    #[non_exhaustive]
    TaskUpdateStatus {
        Pending => "pending",
        Applied => "applied",
        Rejected => "rejected",
        Closed => "closed",
    }
);

string_enum!(
    /// Why the task closed an update without a decision.
    #[non_exhaustive]
    TaskUpdateClosedReason {
        Canceled => "canceled",
        Failed => "failed",
        Finished => "finished",
    }
);

/// An update receipt. A result of JSON `null` is `Some(Value::Null)`, not `None`.
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct TaskUpdateReceipt {
    pub status: TaskUpdateStatus,
    pub result: Option<Value>,
    pub reason: Option<TaskUpdateClosedReason>,
}

string_enum!(
    /// Only a `Delivered` update needs a decision. The other statuses replay a decision.
    #[non_exhaustive]
    TaskUpdateDeliveryStatus {
        Delivered => "delivered",
        Applied => "applied",
        Rejected => "rejected",
    }
);

/// Use the request ID and actor from the delivery, not values inside `input`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct TaskUpdateDelivery {
    pub status: TaskUpdateDeliveryStatus,
    pub request_id: Uuid,
    pub requested_by: String,
    pub input: Value,
}

/// Apply a new state (including JSON `null`), or reject the update without changing state.
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub enum TaskUpdateDecision {
    Apply(Value),
    Reject,
}

async fn read_state(
    executor: &impl Executor,
    task_id: Uuid,
) -> Result<Option<PublishedTaskState>, Error> {
    let rows = executor.rows(sql::GET_TASK_STATE_V1, &[&task_id]).await?;
    rows.first()
        .map(|row| {
            Ok(PublishedTaskState {
                state: row.try_get("state")?,
                revision: row.try_get("revision")?,
            })
        })
        .transpose()
}

impl<E: Executor> Queue<E> {
    /// Reads only live state that the handler published, not task progress or payload.
    pub async fn get_task_state(&self, task_id: Uuid) -> Result<Option<PublishedTaskState>, Error> {
        self.assert_compatible().await?;
        read_state(self.executor(), task_id).await
    }

    /// Submit an update with a stable request ID and the authenticated actor. Reuse all
    /// arguments on retry. A task retains at most 64 receipts. Input can use up to 65,536 bytes
    /// of PostgreSQL `jsonb` text.
    pub async fn request_task_update<I: Serialize + ?Sized>(
        &self,
        task_id: Uuid,
        expected_handler_version: &str,
        request_id: Uuid,
        actor: &str,
        input: &I,
    ) -> Result<TaskUpdateRequestStatus, Error> {
        crate::names::check_handler_version(expected_handler_version).map_err(Error::invalid)?;
        let input = finite_json(input, "task update input")?;
        self.assert_compatible().await?;
        let rows = self
            .executor()
            .rows(
                sql::REQUEST_TASK_UPDATE_V1,
                &[&task_id, &expected_handler_version, &request_id, &actor, &input],
            )
            .await?;
        let row = exactly_one(&rows, "request_task_update_v1")?;
        parse_status(Operation::RequestTaskUpdate, row.try_get("status")?)
    }

    /// Reads a retained receipt. A missing receipt does not authorize resubmission.
    pub async fn get_task_update(
        &self,
        task_id: Uuid,
        request_id: Uuid,
    ) -> Result<Option<TaskUpdateReceipt>, Error> {
        self.assert_compatible().await?;
        let rows = self.executor().rows(sql::GET_TASK_UPDATE_V1, &[&task_id, &request_id]).await?;
        let Some(row) = rows.first() else { return Ok(None) };
        let operation = Operation::GetTaskUpdate;
        Ok(Some(TaskUpdateReceipt {
            status: parse_status(operation, row.try_get("status")?)?,
            result: row.try_get("result")?,
            reason: row
                .try_get::<_, Option<&str>>("reason")?
                .map(|reason| parse_status(operation, reason))
                .transpose()?,
        }))
    }
}

impl HandlerContext {
    /// Publish the same initial state on each claim. Replay keeps the latest revision.
    pub async fn publish_task_state<S: Serialize + ?Sized>(
        &self,
        initial: &S,
    ) -> Result<(), Error> {
        self.fast_tier_guard("task state")?;
        self.check(Operation::PublishTaskState)?;
        let initial = finite_json(initial, "initial task state")?;
        let row =
            self.call(sql::PUBLISH_TASK_STATE_V1, "publish_task_state_v1", &[&initial]).await?;
        match status(&row)?.as_str() {
            "published" => Ok(()),
            other => Err(self.refusal(Operation::PublishTaskState, "state", other)),
        }
    }

    /// Reads this task's published state and the revision to use for a decision.
    pub async fn get_task_state(&self) -> Result<Option<PublishedTaskState>, Error> {
        self.fast_tier_guard("task state")?;
        self.check(Operation::GetTaskState)?;
        read_state(&self.pool(), self.task().id).await
    }

    /// Suspend until an update arrives, or replay the delivery for this receive ID.
    /// Decide only a `Delivered` update, before asking for the next one.
    pub async fn receive_update(&self, receive_id: &str) -> Result<TaskUpdateDelivery, Error> {
        self.fast_tier_guard("task updates")?;
        validate_delivery_name(receive_id, "update receive ID")?;
        let operation = Operation::ReceiveUpdate;
        let key = format!("update:{receive_id}");
        let value = self
            .shared(operation, &key, String::new(), || async {
                self.check(operation)?;
                let row = self
                    .call(sql::RECEIVE_TASK_UPDATE_V1, "receive_task_update_v1", &[&receive_id])
                    .await?;
                let delivery = match status(&row)?.as_str() {
                    "waiting" => return Err(self.suspend()),
                    other => TaskUpdateDeliveryStatus::parse(other)
                        .ok_or_else(|| self.refusal(operation, receive_id, other))?,
                };
                Ok(serde_json::to_value(TaskUpdateDelivery {
                    status: delivery,
                    request_id: row.try_get("request_id")?,
                    requested_by: row.try_get("requested_by")?,
                    input: row.try_get("input")?,
                })?)
            })
            .await?;
        Ok(serde_json::from_value(value)?)
    }

    /// Commit the decision and result together at the observed revision. Each state and result
    /// can use up to 65,536 bytes of PostgreSQL `jsonb` text.
    pub async fn acknowledge_update<R: Serialize + ?Sized>(
        &self,
        receive_id: &str,
        request_id: Uuid,
        revision: i32,
        decision: TaskUpdateDecision,
        result: &R,
    ) -> Result<TaskUpdateStatus, Error> {
        self.fast_tier_guard("task updates")?;
        validate_delivery_name(receive_id, "update receive ID")?;
        self.check(Operation::AcknowledgeUpdate)?;
        let (decision, state) = match decision {
            TaskUpdateDecision::Apply(state) => (TaskUpdateStatus::Applied, Some(state)),
            TaskUpdateDecision::Reject => (TaskUpdateStatus::Rejected, None),
        };
        let result = finite_json(result, "task update result")?;
        let row = self
            .call(
                sql::ACKNOWLEDGE_TASK_UPDATE_V1,
                "acknowledge_task_update_v1",
                &[&receive_id, &request_id, &revision, &decision.as_str(), &state, &result],
            )
            .await?;
        let status = status(&row)?;
        if status == decision.as_str() {
            Ok(decision)
        } else {
            Err(self.refusal(Operation::AcknowledgeUpdate, receive_id, &status))
        }
    }
}
