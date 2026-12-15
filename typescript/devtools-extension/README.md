# Workhorse for Chrome DevTools

Use this development build to inspect task metadata from one local Workhorse application. It does not record browser activity or change tasks.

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
6. Select **Disconnect** before you close DevTools. This clears the view and requests revocation of the grant.

The panel shows all tasks in the approved queues, not only tasks from this tab. The snapshot is not a history. It can miss short fast-tier tasks.

## Record tasks

Connecting does not start a recording. The extension never starts one automatically on a later visit.

1. Check the application and queues. Select **Record tasks** to replace the manual snapshot and start sampling.
2. Keep DevTools open. Recording continues when you select a different panel. The extension does not capture clicks, requests, or page content.
3. To keep the recording during a reload, select **Keep on same-origin navigation**. Otherwise navigation stops and clears the recording. A different origin always ends the connection.
4. Select **Pause** to close the stream and freeze the rows. If a task finishes later, its row does not change.
5. To save rows, filter the paused view and select **Export visible JSON**. The extension checks access again before it starts the download.
6. Select **Resume** to replace the rows with a new snapshot. The panel counts the pause as a gap. Select **Stop and clear** to discard the recording instead.

The server samples task state at one-second intervals. The panel starts with up to 200 tasks. It keeps the last observed metadata for up to 1,000 task IDs in memory.
At the limit, each new ID replaces the least recently updated row. A missing row does not imply completion or cancellation.
The panel does not store each transition. Short fast-tier tasks can finish between samples.

After an interruption, the panel requests changes after the last continuous sequence. It hides the rows during recovery.
If replay is unavailable, the panel reports a gap and replaces the rows. Each session has a separate replay buffer.
About every five minutes, session renewal causes a gap. The new snapshot replaces the rows with up to 200 tasks.
If the server refuses access or recovery fails, the panel clears the recording and disconnects.

Filters do not limit collection. The JSON file contains only the matching rows, the gap count, the sampling indicator and the task limit flag.
The file includes task IDs, types and queue names. Check these fields before you share the file.
The file does not include the filter, connection settings, credentials, or payloads.
Clearing, navigating, disconnecting or reaching the paused session deadline cancels a pending export. The extension cannot remove an existing download.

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
