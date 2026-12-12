//! Durable child tasks: the parent suspends until PostgreSQL has settled every child it created.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio_postgres::Row;
use uuid::Uuid;

use crate::context::{status, validate_name};
use crate::contracts::{load_contract, load_contract_version, PayloadContract};
use crate::names::check_queue_name;
use crate::queue::Rows as _;
use crate::queue::{insert_budget, stamp_contract, task_input, timestamp, validate_common_options};
use crate::sql_catalogue_generated as sql;
use crate::{ClaimedTask, EnqueueOptions, Error, HandlerContext, Operation};

const MAX_CHILDREN: usize = 100;
const NAMED_JOIN_KEY: &str = "child join";

/// The stored contract version and queue of each existing child, by child name. A child absent from
/// the map takes its type's current contract, and a `None` version stamps no contract.
type Versions = HashMap<String, Stored>;

/// The contract version and the queue of an existing child. A replayed request with no queue keeps
/// that queue, so a child created before the queue of the parent became the default does not
/// conflict.
struct Stored {
    version: Option<String>,
    queue: Option<String>,
}

/// How the children of one call are sent: one bare request, or a set of named requests.
#[derive(Clone, Copy)]
enum Shape {
    Single,
    Set,
}

/// One named child of a set passed to [`HandlerContext::run_children`].
#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct ChildTaskRequest {
    pub name: String,
    pub task_type: String,
    pub payload: Value,
    pub options: EnqueueOptions,
}

impl ChildTaskRequest {
    pub fn new(
        name: impl Into<String>,
        task_type: impl Into<String>,
        payload: &impl Serialize,
    ) -> Result<Self, Error> {
        Ok(Self {
            name: name.into(),
            task_type: task_type.into(),
            payload: crate::context::finite_json(payload, "child task payload")?,
            options: EnqueueOptions::default(),
        })
    }
}

/// How one child of a settled set ended.
#[non_exhaustive]
#[derive(Clone, Debug, PartialEq)]
pub enum ChildOutcome {
    Succeeded(Value),
    Failed(FailureEnvelope),
    Canceled,
}

/// The persisted error a failed child ended with.
#[non_exhaustive]
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct FailureEnvelope {
    pub name: String,
    pub message: String,
    pub stack: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum SettledChild {
    Succeeded {
        #[serde(default)]
        result: Value,
    },
    Failed {
        #[serde(default)]
        error: FailureEnvelope,
    },
    Canceled,
}

impl HandlerContext {
    /// Creates one named child and returns its result, suspending until the child succeeds.
    pub async fn run_child<P: Serialize, R: DeserializeOwned>(
        &self,
        name: &str,
        task_type: &str,
        payload: &P,
        options: EnqueueOptions,
    ) -> Result<R, Error> {
        self.create_child(None, name, task_type, payload, options).await
    }

    /// Creates one child in a named join. Replay named joins in the same order.
    pub async fn run_child_in<P: Serialize, R: DeserializeOwned>(
        &self,
        join_name: &str,
        name: &str,
        task_type: &str,
        payload: &P,
        options: EnqueueOptions,
    ) -> Result<R, Error> {
        self.create_child(Some(join_name), name, task_type, payload, options).await
    }

    async fn create_child<P: Serialize, R: DeserializeOwned>(
        &self,
        join_name: Option<&str>,
        name: &str,
        task_type: &str,
        payload: &P,
        options: EnqueueOptions,
    ) -> Result<R, Error> {
        self.fast_tier_guard("child tasks")?;
        validate_child_join(join_name, 1)?;
        validate_name(name, "child")?;
        // A child keeps its task type without a check here: the replay of a parent that an earlier
        // release started must get its stored child, and PostgreSQL refuses a new child with a
        // longer type (ADR 0133).
        options.queue.as_deref().map_or(Ok(()), check_queue_name)?;
        validate_child_options(join_name, &options)?;
        let child = ChildTaskRequest {
            name: name.into(),
            task_type: task_type.into(),
            payload: crate::context::finite_json(payload, "child task payload")?,
            options,
        };
        let children = std::slice::from_ref(&child);
        // A canceled handler unwinds before the contract lookups can wait on PostgreSQL.
        self.check(Operation::RunChild)?;
        let identity = self.identity(children, Shape::Single)?;
        let (key, identity, legacy_request) = match join_name {
            Some(join) => {
                (NAMED_JOIN_KEY.to_owned(), format!("{join:?}:{name:?}:{identity}"), None)
            }
            None => (
                format!("child:{name}"),
                identity.to_string(),
                Some(self.initial(None, children, Shape::Single).await?),
            ),
        };
        let value = self
            .shared(Operation::RunChild, &key, identity, || async {
                let request = match legacy_request {
                    Some(request) => request,
                    None => self.initial(join_name, children, Shape::Single).await?,
                };
                self.check(Operation::RunChild)?;
                let mut row = self.write_child(join_name, name, &request).await?;
                if let Some(accepted) =
                    self.replayed(join_name, &row, &request, children, Shape::Single).await?
                {
                    row = self.write_child(join_name, name, &accepted).await?;
                }
                let status = status(&row)?;
                if status == "completed" || status == "created" {
                    crate::stdout_log::worker_log!(
                        self.log(),
                        info,
                        "workhorse.task.child_processed",
                        "Child task processed",
                        workhorse.task.id = %self.task().id,
                        workhorse.queue.name = %self.task().queue,
                        workhorse.child.name = name,
                        workhorse.child.status = status.as_str(),
                        workhorse.worker.id = %self.worker_id()
                    );
                }
                match status.as_str() {
                    "completed" => {
                        Ok(row.try_get::<_, Option<Value>>("result")?.unwrap_or_default())
                    }
                    "created" => Err(self.suspend()),
                    "result_too_large" => Err(child_result_limit(&row)?),
                    "conflict" => {
                        let stored: Option<String> = row.try_get("stored_child_name")?;
                        let diagnosis = match stored {
                            Some(stored) if stored != name => {
                                format!("stored child {stored:?}, requested child {name:?}")
                            }
                            _ => name.to_owned(),
                        };
                        Err(self.refusal(Operation::RunChild, &diagnosis, "conflict"))
                    }
                    other => Err(self.refusal(Operation::RunChild, name, other)),
                }
            })
            .await?;
        Ok(serde_json::from_value(value)?)
    }

    async fn write_child(
        &self,
        join_name: Option<&str>,
        name: &str,
        request: &Value,
    ) -> Result<Row, Error> {
        match join_name {
            Some(join) => {
                self.call(sql::CREATE_CHILD_V3, "create_child_v3", &[&name, request, &join]).await
            }
            None => self.call(sql::CREATE_CHILD_V2, "create_child_v2", &[&name, request]).await,
        }
    }

    /// Creates a set of children and returns how each one ended, by name.
    pub async fn run_children(
        &self,
        children: Vec<ChildTaskRequest>,
    ) -> Result<BTreeMap<String, ChildOutcome>, Error> {
        self.settled_children(None, children).await
    }

    /// Returns the outcome of each child in a named join, by child name.
    pub async fn run_children_in(
        &self,
        join_name: &str,
        children: Vec<ChildTaskRequest>,
    ) -> Result<BTreeMap<String, ChildOutcome>, Error> {
        self.settled_children(Some(join_name), children).await
    }

    async fn settled_children(
        &self,
        join_name: Option<&str>,
        children: Vec<ChildTaskRequest>,
    ) -> Result<BTreeMap<String, ChildOutcome>, Error> {
        let results = self.create_children(join_name, children, "settled").await?;
        results
            .into_iter()
            .map(|(name, value)| {
                let outcome = match serde_json::from_value(value)? {
                    SettledChild::Succeeded { result } => ChildOutcome::Succeeded(result),
                    SettledChild::Failed { error } => ChildOutcome::Failed(error),
                    SettledChild::Canceled => ChildOutcome::Canceled,
                };
                Ok((name, outcome))
            })
            .collect()
    }

    /// Creates a set of children and returns their results, by name, once all of them succeed.
    ///
    /// A failed or canceled child fails or cancels the parent through its dependency policy.
    pub async fn run_children_all(
        &self,
        children: Vec<ChildTaskRequest>,
    ) -> Result<BTreeMap<String, Value>, Error> {
        self.create_children(None, children, "all_success").await
    }

    /// Returns the results of a named join when all its children succeed.
    pub async fn run_children_all_in(
        &self,
        join_name: &str,
        children: Vec<ChildTaskRequest>,
    ) -> Result<BTreeMap<String, Value>, Error> {
        self.create_children(Some(join_name), children, "all_success").await
    }

    async fn create_children(
        &self,
        join_name: Option<&str>,
        children: Vec<ChildTaskRequest>,
        mode: &'static str,
    ) -> Result<BTreeMap<String, Value>, Error> {
        self.fast_tier_guard("child tasks")?;
        validate_child_join(join_name, children.len())?;
        if children.len() > MAX_CHILDREN {
            let name = "children".to_owned();
            return Err(Error::LimitExceeded { operation: Operation::RunChildren, name });
        }
        let mut names = HashSet::new();
        for child in &children {
            validate_name(&child.name, "child")?;
            if !names.insert(child.name.as_str()) {
                return Err(Error::invalid("child names must be unique"));
            }
            child.options.queue.as_deref().map_or(Ok(()), check_queue_name)?;
            validate_child_options(join_name, &child.options)?;
        }
        self.check(Operation::RunChildren)?;
        let identity = self.identity(&children, Shape::Set)?;
        let (key, identity, legacy_requests) = match join_name {
            Some(join) => (NAMED_JOIN_KEY, format!("{join:?}:{mode}:{identity}"), None),
            None => (
                "children",
                format!("{mode}:{identity}"),
                Some(self.initial(None, &children, Shape::Set).await?),
            ),
        };
        let value = self
            .shared(Operation::RunChildren, key, identity, || async {
                let requests = match legacy_requests {
                    Some(requests) => requests,
                    None => self.initial(join_name, &children, Shape::Set).await?,
                };
                self.check(Operation::RunChildren)?;
                let mut row = self.write_children(join_name, &requests, mode).await?;
                if let Some(accepted) =
                    self.replayed(join_name, &row, &requests, &children, Shape::Set).await?
                {
                    row = self.write_children(join_name, &accepted, mode).await?;
                }
                let status = status(&row)?;
                if status == "completed" || status == "created" {
                    crate::stdout_log::worker_log!(
                        self.log(),
                        info,
                        "workhorse.task.child_processed",
                        "Child set processed",
                        workhorse.task.id = %self.task().id,
                        workhorse.queue.name = %self.task().queue,
                        workhorse.child.count = children.len(),
                        workhorse.child.status = status.as_str(),
                        workhorse.worker.id = %self.worker_id()
                    );
                }
                match status.as_str() {
                    "completed" => {
                        Ok(row.try_get::<_, Option<Value>>("results")?.unwrap_or_default())
                    }
                    "created" => Err(self.suspend()),
                    "result_too_large" => Err(child_result_limit(&row)?),
                    "limit_exceeded" if join_name.is_none() => {
                        Err(crate::context::second_child_set_limit())
                    }
                    other => Err(self.refusal(Operation::RunChildren, "children", other)),
                }
            })
            .await?;
        match value {
            Value::Object(results) => Ok(results.into_iter().collect()),
            Value::Null => Ok(BTreeMap::new()),
            _ => Err(Error::invalid("workhorse.create_children_v1 returned invalid results")),
        }
    }

    async fn write_children(
        &self,
        join_name: Option<&str>,
        requests: &Value,
        mode: &str,
    ) -> Result<Row, Error> {
        match join_name {
            Some(join) => {
                self.call(sql::CREATE_CHILDREN_V3, "create_children_v3", &[requests, &mode, &join])
                    .await
            }
            None => {
                self.call(sql::CREATE_CHILDREN_V2, "create_children_v2", &[requests, &mode]).await
            }
        }
    }
}

fn child_result_limit(row: &Row) -> Result<Error, tokio_postgres::Error> {
    Ok(Error::ChildResultLimitExceeded {
        result_bytes: row.try_get::<_, Option<i32>>("result_bytes")?.unwrap_or(0).into(),
        limit_bytes: row.try_get::<_, Option<i32>>("result_limit_bytes")?.unwrap_or(0).into(),
    })
}

impl HandlerContext {
    /// Builds the request under each child type's current contract. A replayed request that the
    /// current contract rejects builds again with each existing child at the version it was created
    /// under; PostgreSQL still rejects a request that differs from the accepted one.
    async fn initial(
        &self,
        join_name: Option<&str>,
        children: &[ChildTaskRequest],
        shape: Shape,
    ) -> Result<Value, Error> {
        let error = match self.child_document(children, shape, &Versions::new()).await {
            Err(error @ Error::ContractValidation { .. }) => error,
            built => return built,
        };
        let versions = self.accepted_contract_versions(join_name).await?;
        if versions.is_empty() {
            return Err(error);
        }
        match self.child_document(children, shape, &versions).await {
            Err(Error::ContractValidation { .. }) => Err(error),
            built => built,
        }
    }

    /// PostgreSQL compares a replayed child request with the one it accepted, contract stamp
    /// included. After a contract change, a `conflict` retries once with each existing child
    /// stamped with the contract version it was created under; this returns that request.
    async fn replayed(
        &self,
        join_name: Option<&str>,
        row: &Row,
        sent: &Value,
        children: &[ChildTaskRequest],
        shape: Shape,
    ) -> Result<Option<Value>, Error> {
        if status(row)? != "conflict" {
            return Ok(None);
        }
        let versions = self.accepted_contract_versions(join_name).await?;
        if versions.is_empty() {
            return Ok(None);
        }
        match self.child_document(children, shape, &versions).await {
            Ok(accepted) if accepted != *sent => Ok(Some(accepted)),
            Ok(_) | Err(Error::ContractValidation { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Renders the children's requests, each validated against and stamped with its contract.
    async fn child_document(
        &self,
        children: &[ChildTaskRequest],
        shape: Shape,
        versions: &Versions,
    ) -> Result<Value, Error> {
        let mut contracts = HashMap::new();
        let mut requests = Vec::with_capacity(children.len());
        for child in children {
            let stored = versions.get(&child.name);
            let version = stored.map(|stored| &stored.version);
            let key = (child.task_type.as_str(), version);
            let contract: Option<Arc<PayloadContract>> = match contracts.get(&key) {
                Some(contract) => Option::clone(contract),
                None => {
                    let loaded = match version {
                        None => load_contract(&self.pool(), &child.task_type).await?,
                        Some(None) => None,
                        Some(Some(version)) => {
                            load_contract_version(&self.pool(), &child.task_type, Some(version))
                                .await?
                        }
                    };
                    contracts.insert(key, loaded.clone());
                    loaded
                }
            };
            let stored_queue = stored.and_then(|stored| stored.queue.as_deref());
            requests.push(child_request(self.task(), child, contract.as_ref(), stored_queue)?);
        }
        shaped(children, shape, requests)
    }

    /// What identical concurrent calls share one call under: the requests without their contract
    /// stamps. A contract change between two such calls must not make them conflict, since the
    /// call that reaches PostgreSQL reconciles its stamps with the accepted ones.
    fn identity(&self, children: &[ChildTaskRequest], shape: Shape) -> Result<Value, Error> {
        let requests = children.iter().map(|child| child_request(self.task(), child, None, None));
        shaped(children, shape, requests.collect::<Result<_, _>>()?)
    }

    /// The contract version and queue of each child in this join, by child name.
    async fn accepted_contract_versions(&self, join_name: Option<&str>) -> Result<Versions, Error> {
        let task_id = self.task().id;
        let limit = MAX_CHILDREN as i32 + 1;
        let edges = match join_name {
            Some(join) => self.pool().rows(sql::TASK_CHILD_IN, &[&task_id, &join]).await?,
            None => self.pool().rows(sql::TASK_CHILD, &[&task_id, &limit]).await?,
        };
        let mut versions = Versions::new();
        for edge in edges {
            if edge.try_get::<_, Uuid>("parent_task_id")? != task_id {
                continue;
            }
            let child: Uuid = edge.try_get("child_task_id")?;
            let rows = self.pool().rows(sql::GET_TASK, &[&child]).await?;
            let stored = match rows.first() {
                Some(row) => Stored {
                    version: row.try_get("contract_version")?,
                    queue: Some(row.try_get("queue_name")?),
                },
                None => Stored { version: None, queue: None },
            };
            versions.insert(edge.try_get("child_name")?, stored);
        }
        Ok(versions)
    }
}

/// Puts one request per child into the document `shape` sends.
fn shaped(
    children: &[ChildTaskRequest],
    shape: Shape,
    requests: Vec<Value>,
) -> Result<Value, Error> {
    match shape {
        Shape::Single => {
            let mut requests = requests;
            requests.pop().ok_or_else(|| Error::invalid("a child call has no child"))
        }
        Shape::Set => Ok(Value::Array(
            children
                .iter()
                .zip(requests)
                .map(|(child, request)| json!({ "name": child.name, "request": request }))
                .collect(),
        )),
    }
}

fn validate_child_join(join_name: Option<&str>, count: usize) -> Result<(), Error> {
    if let Some(join) = join_name {
        validate_name(join, "child join")?;
        if join.contains('\0') {
            return Err(Error::invalid("child join name must not contain NUL"));
        }
        if count == 0 {
            return Err(Error::invalid("a named child join must have at least one child"));
        }
    }
    Ok(())
}

/// Refuses child options a child cannot use before any statement.
fn validate_child_options(join_name: Option<&str>, options: &EnqueueOptions) -> Result<(), Error> {
    if let Some(version) = &options.handler_version {
        if join_name.is_none() {
            return Err(Error::invalid("child tasks cannot use a handler version"));
        }
        crate::names::check_handler_version(version).map_err(Error::invalid)?;
    }
    validate_common_options(options)
        .map_err(|message| Error::invalid(format!("invalid child options: {message}")))?;
    if options.idempotency.is_some()
        || options.debounce.is_some()
        || options.throttle.is_some()
        || options.dependencies.is_some()
    {
        return Err(Error::invalid(
            "child options cannot use idempotency, debounce, throttle or dependencies",
        ));
    }
    Ok(())
}

/// The enqueue request PostgreSQL creates a child from, which inherits the parent's trace and
/// carries the child's contract stamp. A request with no queue goes to `stored_queue`, the queue of
/// the child a replay finds, or else to the queue of the parent task.
fn child_request(
    parent: &ClaimedTask,
    child: &ChildTaskRequest,
    contract: Option<&Arc<PayloadContract>>,
    stored_queue: Option<&str>,
) -> Result<Value, Error> {
    let options = &child.options;
    let mut input: Map<String, Value> = task_input(
        stored_queue.unwrap_or(&parent.queue),
        &child.task_type,
        &child.payload,
        options.queue.as_deref(),
        options.priority,
        options.concurrency_key.as_deref(),
        options.max_attempts,
        options.retry_policy.as_ref(),
    );
    input.insert("deadline".into(), options.deadline.map_or(Value::Null, timestamp));
    insert_budget(&mut input, options);
    input.insert(
        "executionTimeoutMs".into(),
        options.execution_timeout_ms.filter(|value| *value != 0).into(),
    );
    input.insert("prerequisiteTaskId".into(), Value::Null);
    input.insert("dependencies".into(), Value::Null);
    input.insert("tags".into(), json!(options.tags));
    if options.cancel_with_parent {
        input.insert("cancelWithParent".into(), Value::Bool(true));
    }
    if let Some(version) = &options.handler_version {
        input.insert("handlerVersion".into(), json!(version));
    }
    if let Some(trace) = &parent.trace_context {
        input.insert("traceContext".into(), trace.clone());
    }
    if let Some(run_at) = options.run_at {
        input.insert("runAt".into(), timestamp(run_at));
    }
    if let Some(contract) = contract {
        if !contract.validator.is_valid(&child.payload) {
            return Err(Error::ContractValidation {
                task_type: child.task_type.clone(),
                version: contract.version.clone(),
            });
        }
        stamp_contract(&mut input, contract);
    }
    Ok(Value::Object(input))
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use super::*;

    fn parent() -> ClaimedTask {
        ClaimedTask {
            id: uuid::Uuid::new_v4(),
            task_type: "order.process".into(),
            queue: "orders".into(),
            priority: 0,
            payload: json!({}),
            contract_version: None,
            result_max_bytes: None,
            redact_error_details: false,
            trace_context: None,
            attempt: 1,
            max_attempts: 1,
            retry_policy: json!({}),
            deadline_at: None,
            execution_timeout: None,
            attempt_timeout_at: None,
            fence_token: 1,
            lease_expires_at: Utc::now(),
            claim_sent_at: tokio::time::Instant::now(),
            fast_tier: false,
        }
    }

    #[test]
    fn child_budget_cost_is_omitted_at_one_and_preserved_on_replay() {
        let parent = parent();
        for stored_queue in [None, Some("stored")] {
            let request = |cost| {
                let mut child =
                    ChildTaskRequest::new("invoice", "invoice.create", &json!({})).unwrap();
                child.options.budget = Some("vendor".into());
                child.options.budget_cost = cost;
                validate_child_options(None, &child.options)?;
                child_request(&parent, &child, None, stored_queue)
            };
            let mut original = request(None).unwrap();
            assert!(original.get("budgetCost").is_none());
            assert_eq!(request(Some(1)).unwrap(), original);
            original["budgetCost"] = json!(2);
            assert_eq!(request(Some(2)).unwrap(), original);
            assert!(matches!(request(Some(0)), Err(Error::InvalidArgument(_))));
        }
    }

    #[test]
    fn only_a_named_join_accepts_a_child_handler_version() {
        let mut child = ChildTaskRequest::new("calculate", "tool", &json!({})).unwrap();
        let request =
            |child: &ChildTaskRequest| child_request(&parent(), child, None, None).unwrap();
        assert!(request(&child).get("handlerVersion").is_none());
        let version = "é".repeat(128);
        child.options.handler_version = Some(version.clone());
        assert!(validate_child_options(None, &child.options).is_err());
        validate_child_options(Some("first"), &child.options).unwrap();
        assert_eq!(request(&child)["handlerVersion"], version);
        for invalid in [String::new(), "a\0b".into(), format!("{version}a")] {
            child.options.handler_version = Some(invalid);
            assert!(validate_child_options(Some("first"), &child.options).is_err());
        }
    }

    #[test]
    fn a_child_goes_to_the_queue_of_its_parent_unless_its_options_name_a_queue() {
        let queue = |options: &EnqueueOptions| {
            let child = ChildTaskRequest {
                options: options.clone(),
                ..ChildTaskRequest::new("invoice", "invoice.create", &json!({})).unwrap()
            };
            child_request(&parent(), &child, None, None).unwrap()["queue"].clone()
        };
        assert_eq!(queue(&EnqueueOptions::default()), json!("orders"));
        let invoices = EnqueueOptions { queue: Some("invoices".into()), ..Default::default() };
        assert_eq!(queue(&invoices), json!("invoices"));
    }

    #[test]
    fn a_replayed_child_without_a_queue_keeps_the_queue_of_the_stored_child() {
        let queue = |options: &EnqueueOptions| {
            let child = ChildTaskRequest {
                options: options.clone(),
                ..ChildTaskRequest::new("invoice", "invoice.create", &json!({})).unwrap()
            };
            child_request(&parent(), &child, None, Some("default")).unwrap()["queue"].clone()
        };
        assert_eq!(queue(&EnqueueOptions::default()), json!("default"));
        let invoices = EnqueueOptions { queue: Some("invoices".into()), ..Default::default() };
        assert_eq!(queue(&invoices), json!("invoices"));
    }
}
