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

## Access and storage

The DevTools page checks the inspected origin with a fixed expression. It sends no credentials or task data to the inspected page.
The extension stores a nonextractable signing key in IndexedDB. It keeps the grant reference, session token, and task data only in memory.
Switching panels keeps the connection. Navigation clears the view and cancels pending work.
If the origin stays the same and no request is in progress, navigation keeps the approval. Otherwise, connect again.
A new server instance requires new approval.

The server checks access on each read. The extension does not poll for revocation. It clears a snapshot at session expiry or when a read fails.
If the grant is still valid, the next read or disconnect can renew the session with the installation key.
Closing DevTools can interrupt a disconnect request. An unreachable server can retain a grant for up to eight hours.
Stop the server to revoke all grants. To remove host access, use the extension settings in Chrome.
