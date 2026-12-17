# How do I find what stops a task in the dashboard?

An indicator is an icon with a label. It can show a wait, a setting or a past event.
Use task details to check which one explains a delay.

The drawer and the task page show **Input**, **Reported progress**, **Saved checkpoints** and **Outcome** in order.
Expand an empty row for an explanation. Check the accepted enqueue mode under **Input**.

## Check a wait and its history

**Example.** A delivery task waits for two child tasks to return quotes.

1. In **Tasks**, open **Indicators**. **Configured** shows a setting, not proof of a delay.
2. Look for **Child tasks** under **Waiting now**. **Recorded** can describe an earlier wait.
3. Open **Task history**. Compare the recorded durations in the latest visible attempt.
4. If an earlier attempt failed, expand it to check the reason. If you see **Shown**, the counts cover only the visible events.

<details>
<summary>Reference: indicators and attempts</summary>

- On a phone, look under the task name. `+N` counts the other indicators.
- If the history is complete and the first attempt succeeded, the timeline omits the attempt heading.

More detail: [Task indicators](../architecture/dashboard.md#task-indicators) and [Task history](../architecture/dashboard.md#task-history).

</details>

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/dashboard-task-details-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/dashboard-task-details-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/dashboard-task-details-dark.png">
  <img src="../../site/public/diagrams/dashboard-task-details-light.png" width="800" alt="For a current child wait, expand the execution tree. For an earlier wait, inspect the recorded duration in Task history.">
</picture>

## Follow a child task

**Example.** Open a [delivery in the demo](https://demo.workhorse.run/production/tasks?type=demo.workflow.delivery).
The parent uses the results of two quotes to book a delivery.

1. In **Execution tree**, compare the quote tasks and the booking on a completed delivery.
2. Select the arrow beside a child to read it. Check the time of the read. Select **Reload** for a new reading.
3. At a limit, open the task link. The selected task becomes the root of a new tree.

The label **not joined** does not mean that the child failed. The parent can stop before it reads a successful result.

To inspect the data elsewhere, select **Copy task details**. Check the notification before you paste.
The JSON can contain the payload, result and saved checkpoint values. Check for sensitive data before you share it.

For local development in a Workhorse checkout, the [DevTools reader](../../typescript/devtools/README.md)
returns task metadata without payloads. This private TypeScript package is separate from the dashboard.
Use a separate read-only login. Never connect it to production.

The optional server accepts HTTPS sessions only on `127.0.0.1`. Use a trusted certificate.
Limit the session to selected queues of one local application.
Check the server instance, workspace, application, queues and origins before you approve access.
Confirm the pairing code in the terminal or another trusted interface, never in the inspected page.
After a restart, approve access again.

The separate [Chrome DevTools extension](../../typescript/devtools-extension/README.md) is a private development build.
Select **Read snapshot** to read task metadata for the approved queues. The extension does not record a history.

Pairing does not start recording. In a custom client, start the authenticated metadata stream only after the developer agrees.
The stream samples task state. It does not record every change. On `gap`, mark the break and replace the view with the next `snapshot`.

<details>
<summary>Reference: tree and copy limits</summary>

- The tree permits 12 reads, including retries and reloads. Level 6 shows links instead of expansion controls.
- The copy retrieves omitted values, not additional history or related tasks. A failed read does not copy partial JSON.

More detail: [Execution tree](../architecture/dashboard.md#follow-a-task-in-the-execution-tree) and [Copy task details](../architecture/dashboard.md#copy-task-details).

</details>

## Next

- [170 Child tasks](170-child-tasks.md) explains how a parent joins its children.
- [325 Statistics export](325-statistics-export.md) compares settings with counts across tasks.
- [370 Dashboard authentication](370-dashboard-authentication.md) explains who can read task data.

---

Exact limits: [Dashboard](../architecture/dashboard.md).
