//! The UTF-8 size limit of a task type and of a queue name (ADR 0133).
//!
//! PostgreSQL refuses a longer name at each write. The SDK refuses it first, with
//! [`Error::NameSizeLimit`], before it sends a statement.

use crate::Error;

/// The UTF-8 size limit of a task type and of a queue name.
pub(crate) const MAX_NAME_BYTES: usize = 256;

pub(crate) fn check_handler_version(version: &str) -> Result<(), &'static str> {
    if !(1..=MAX_NAME_BYTES).contains(&version.len()) || version.contains('\0') {
        return Err("handler version must contain 1 to 256 UTF-8 bytes and no NUL");
    }
    Ok(())
}

pub(crate) fn check(kind: &'static str, name: &str) -> Result<(), Error> {
    // A Rust string is UTF-8, so its length is its UTF-8 size.
    if name.len() > MAX_NAME_BYTES {
        return Err(Error::NameSizeLimit {
            kind,
            actual_bytes: name.len(),
            max_bytes: MAX_NAME_BYTES,
        });
    }
    Ok(())
}

/// Refuses a task type of more than 256 UTF-8 bytes.
pub(crate) fn check_task_type(task_type: &str) -> Result<(), Error> {
    check("task type", task_type)
}

/// Refuses a queue name of more than 256 UTF-8 bytes.
pub(crate) fn check_queue_name(queue: &str) -> Result<(), Error> {
    check("queue name", queue)
}

/// Refuses the task type or the queue name of one enqueue request. A request without a queue uses
/// a queue that the caller checks.
pub(crate) fn check_enqueue_names(task_type: &str, queue: Option<&str>) -> Result<(), Error> {
    check_task_type(task_type)?;
    queue.map_or(Ok(()), check_queue_name)
}
