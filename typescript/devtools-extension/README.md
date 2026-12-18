# Workhorse for Chrome DevTools

Use this development build to inspect task metadata from one local Workhorse application. It cannot change tasks. Request linking is optional.

The [local server](../devtools/README.md) can inspect a Workhorse 1.4.2 development database without a migration.
Build the server and the extension from the same checkout. You do not need to update the application SDK for task inspection.

To test the extension with sample tasks and linked clicks, [run the local demo](../demo/README.md#try-the-chrome-extension-locally).
It prepares a temporary database and the server profile for you.

## Prepare a private preview and a Chrome Web Store ZIP

The [preview instructions](PREVIEW.md) let a developer install both parts without a checkout.
This procedure builds the extension once and writes two local archives. It does not publish to npm or the Chrome Web Store.

1. In a clean checkout of a trusted commit, run `pnpm install --frozen-lockfile` from the repository root.
2. Run `pnpm exec tsx typescript/devtools-extension/pack-preview.ts`.
3. Give the developer `.build/stablemates-workhorse-devtools-0.0.0-preview.tgz` and the preview instructions.
4. Send the SHA-256 digest for the `.tgz` file through a separate trusted channel. Never include a profile or a private key.

The second archive, `.build/workhorse-devtools-0.1.0-chrome.zip`, contains only the extension, its icons and license notices.
Run `unzip -t .build/workhorse-devtools-0.1.0-chrome.zip` to check it. Before a Store upload, compare the SHA-256 digest of the ZIP with the digest from step 2.
Use the checked ZIP without changes. Do not upload the private preview.

For each Store update, increase `manifest.version` in `wxt.config.ts` and update the expected version in `test/preview.test.ts`.
The ZIP name uses this version, not the private package version. The Store copy has a different extension ID from an unpacked copy.
Copy the new origin from the panel into `extensionOrigin` in the server profile.

## Load the extension

1. In the repository root, run `pnpm install --frozen-lockfile` and `pnpm build:runtime`.
2. Open `chrome://extensions`. Enable **Developer mode** and select **Load unpacked**.
3. Select `typescript/devtools-extension/dist/chrome-mv3`.
4. Open the local application. Open Chrome DevTools and select **Workhorse**.
5. Copy the extension origin from the panel into `extensionOrigin` in the [local server profile](../devtools/README.md).
6. Start the server with that profile. Its certificate must already be trusted for `127.0.0.1`.

To rebuild only the extension, run `pnpm --dir typescript/devtools-extension build`. Reload the extension and reopen DevTools.

## Inspect tasks

1. Paste the HTTPS address from the server terminal. Select **Review access**.
2. If Chrome asks for site access, check the host before you allow access. Chrome grants access to HTTPS on `127.0.0.1` across ports. The extension contacts only the address you enter. It does not scan ports or follow redirects.
3. Check the application, workspace, instance, origins, and queues. Select **Connect**.
4. Compare the scope with the terminal. If it matches, enter the six digits from the panel in the terminal.
5. Select **Read snapshot**. Filter the newest 200 tasks by type, queue, state, or ID. Select **Refresh snapshot** for another read.
6. Select a task name to inspect the last sample. Select **Close** or press **Escape** to return to the list.
7. Select **Read attempts** to compare closed attempts on one time scale. Expand an attempt to see its start, claim and finish times.
8. Select **Read events** to check the order of events and the recorded retry delays.
9. Select the application name, then **Disconnect** before you close DevTools. This clears the view and requests revocation of the grant.

Select **Help** for instructions in the panel. To see the task ID, exact times and queue settings, open a task and expand **Task ID, times and queue settings**.

Task details show exact times in UTC, the attempt number and the queue settings at the last sample.
For the fast tier, the settings show whether the queue records closed attempts and claims. They do not prove which records exist.
During recording, the details update with the row and close if the row disappears. Opening the details makes no additional request.

Each history button makes a separate read, even when recording is paused. The read time can differ from the sample time.
The list shows up to 50 retained records, newest first. Select **Refresh attempts** or **Refresh events** to read the list again.
Switching lists replaces the previous result. Workhorse retains attempts and events separately. One list can have records that the other does not.
An empty list does not mean the task never ran. Closing the details or navigating clears the list. Exports do not include it.

The attempt waterfall starts at the earliest recorded start shown and ends at the latest finish shown.
Each row gives the start offset and the elapsed time until Workhorse closed that attempt. This time can include waits and lease recovery.
It does not measure worker activity. A fast attempt can show only the time since its last claim.
Short attempts can look like dots. Check the elapsed time for the exact value.
If the finish precedes the start, the panel shows the timestamps but omits that attempt from the scale.
A gap between bars does not explain why the next attempt started later.

**Retry scheduled** means that Workhorse recorded a retry. The panel does not read the error or infer the cause.
An expired lease or an execution timeout can also cause a retry. If the event gives a retry delay, the panel shows its value and source.
The delay is not the actual wait time. All events count toward the limit, so progress updates and claims can put older retries outside the list.

Fast queues do not record closed attempts by default. They can record claim events but not retry delays.
The panel does not reconstruct history from errors or the final task state.

The panel shows all tasks in the approved queues, not only tasks from this tab. The snapshot is not a history. It can miss short fast-tier tasks.

## Record tasks

Connecting does not start a recording. The extension never starts one automatically on a later visit.

1. Check the application and queues. Select **Record tasks** to replace the manual snapshot and start sampling.
2. Keep DevTools open. Recording continues when you select a different panel. Recording alone does not link requests.
3. To keep the recording during a reload, open **More options** (•••) and select **Keep on same-origin navigation**. Otherwise navigation stops and clears the recording. A different origin always ends the connection.
4. Select **Pause** to close the stream and freeze the rows. If a task finishes later, its row does not change.
5. Filter the list and select **Export JSON** (**Export** in a narrow panel). If recording is live, select **Pause and review**. Check the number of visible tasks. Select **Export visible JSON**. The extension checks access again before it starts the download. Recording stays paused.
6. Select **Resume** to replace the rows with a new snapshot. The panel counts the pause as a gap. To discard the recording, open **More options** and select **Stop and clear**.

The server samples task state at one-second intervals. The panel starts with up to 200 tasks. It keeps the last observed metadata for up to 1,000 task IDs in memory.
At the limit, each new ID replaces the least recently updated row. A missing row does not imply completion or cancellation.
The panel does not store each transition. Short fast-tier tasks can finish between samples.

After an interruption, the panel requests changes after the last continuous sequence. It hides the rows during recovery.
If replay is unavailable, the panel reports a gap and replaces the rows. Each session has a separate replay buffer.
About every five minutes, session renewal causes a gap. The new snapshot replaces the rows with up to 200 tasks.
If the server refuses access or recovery fails, the panel clears the recording and disconnects.

Filters do not limit collection. The JSON file contains the matching rows, the gap count, the sampling indicator and the task limit flag.
An export from **This tab** also marks request coverage as partial. Exports omit request IDs, enqueue outcomes and actions.
The file includes task IDs, types and queue names. Check these fields before you share the file.
The file does not include the search text, connection settings, credentials, or payloads.
Clearing, navigating, disconnecting or reaching the paused session deadline cancels a pending export. The extension cannot remove an existing download.

## Link requests from this tab

Use a trusted local application. Configure the [application adapter and browser helper](../devtools/README.md#link-requests-to-committed-tasks) first.
The server shows the option only if it has an adapter key. The page and the adapter must preserve the correct request ID.

1. Start a task recording. Open **Tracking** and check the exact origin. Select **Requests only** to share temporary IDs with the page. Select **Actions and requests** instead to also receive action labels from the app.
2. Send requests through the browser helper. Only requests to the same origin that reject redirects can receive an ID.
3. Select **This tab** for sampled tasks with a matching ID and an authorized report. Select **All tasks** to see the full sample.
4. With **Actions and requests**, open **All actions** in **This tab**. Select an action to see tasks from its requests.
5. To discard the links or change modes, open **Tracking** and select **Stop and clear links**. This does not stop the task recording.

Each action count includes each matching task in the sample once, before the text filter. A task can match several actions.
The row shows one label and the number of other labels. Open the task to see all verified request outcomes. **Unknown action** includes requests without a confirmed label.
If the last match disappears, the selected action stays at zero tasks. Select **All actions** to remove the filter.
Pause keeps the filter. **All tasks**, navigation and new links clear it. An export includes only visible tasks, not the action label.

Only `accepted` identifies a new task. A replay or replacement can link an existing task. **Requests only** shows distinct outcomes, not the number of requests.
Task metadata comes from the approved queues. Links do not add tasks to the sample. Missing links do not prove that a request created no tasks.
The extension does not read the network log, URLs of application requests, request bodies or cookies.
It exchanges IDs with the helper in the inspected document. It checks only IDs that it issued and the helper consumed.

With [action labels](../devtools/README.md#identify-the-action-for-a-request), `submit 2 → request 1 → accepted` means that the app linked the first call of its second numbered action to a new task.
The helper numbers actions when they first use an ID, not when the events occur. Request numbers count calls for that action, not replies.
The app supplies the event type (`click`, `submit` or `keydown`). The server confirms request outcomes, not user actions.
**Unknown action** means that a request has a match but no confirmed report with an action label. The panel does not guess from timing.
The helper does not read key values, text or targets. It sends no event times. Action labels stay in memory and never go to the server.

The helper holds up to four IDs for 20 seconds. Without contact from DevTools, it stops adding IDs after three seconds.
If linking continues without a restart, the helper reports IDs and labels it already used. It discards unused IDs.
The extension checks up to eight pending IDs each second. It tracks up to 48 issued IDs for 60 seconds and keeps matches for the last 64 linked requests.
Slow reports, bursts of requests and the last 65 seconds of a session can limit coverage. The extension does not issue new IDs during that interval.
Pause, stream recovery and session renewal stop linking. They keep verified matches. While recording, open **Tracking** and select a mode to replace the matches and give consent again.
Navigation clears all links even if you keep the task recording. Revocation, disconnect and **Stop and clear** clear both.

## Access and storage

The DevTools page checks the inspected origin with a fixed expression. It sends no credentials or task data to the inspected page.
The extension stores a nonextractable signing key in IndexedDB. It keeps the grant reference, session token, and task data only in memory.
Switching panels keeps the connection. Navigation clears a manual snapshot and cancels pending reads.
If the origin stays the same and no request is in progress, navigation keeps the approval. Otherwise, connect again.
A new server instance requires new approval.

The server checks access on each read. It ends an active stream on revocation. The extension does not poll while paused.
It clears a paused recording or a manual snapshot at session expiry or when a read fails.
If the grant is still valid, the next read or disconnect can renew the session with the installation key.
Closing DevTools can interrupt a disconnect request. An unreachable server can retain a grant for up to eight hours.
Stop the server to revoke all grants. To remove host access, use the extension settings in Chrome.
