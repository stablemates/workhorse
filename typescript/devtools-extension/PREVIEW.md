# Workhorse DevTools preview

This archive contains a Chrome extension and its local HTTPS server. Use them together on a development machine.
You do not need a Workhorse checkout or a database migration. This preview is not a Chrome Web Store release.

Use a Linux or macOS terminal with Node.js 22 or later and npm. Installation downloads dependencies from the npm registry.
Use Workhorse 1.5.0 (schema 144), schema 143 or Workhorse 1.4.2 (schema 139). All require SQL protocol 5.
Use your development certificate authority to issue a TLS certificate for the IP address `127.0.0.1`.
Chrome must trust the certificate. Do not disable certificate checks.

## Install the preview

1. Get the archive and its expected SHA-256 digest from a trusted maintainer. Compare the digest before installation.
   The digest covers only the archive, not the dependencies that npm downloads.
2. Copy the archive into a new directory outside your application. Run this command in that directory:

```sh
npm install --prefix . --ignore-scripts ./stablemates-workhorse-devtools-0.0.0-preview.tgz
```

3. Open `chrome://extensions`. Enable **Developer mode** and select **Load unpacked**.
4. Select `node_modules/@stablemates/workhorse-devtools/chrome-mv3` in the new directory. Moving the directory can change the extension ID.
5. Open your local application in Chrome. Open DevTools and select **Workhorse**. Copy the extension origin from the panel.

## Set up the development database

Never use a production database or a tunnel to one. The login can read raw task data. Keep its credentials private.

1. Create a separate login with no role memberships, object ownership or write access. Set its password privately.
2. As the database owner, replace `shop_reader` with that login and run these commands in your development database:

```sql
GRANT USAGE ON SCHEMA workhorse TO shop_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA workhorse TO shop_reader;
SELECT gen_random_uuid() AS development_id, oid FROM pg_database WHERE datname = current_database();
```

3. For a new setup, replace `shop_local` and `<development-id>` below. Use the UUID from step 2.
   Adapt the workspace, application and queue names. Give each queue one owner. Do not overwrite an existing setup.

```sql
ALTER DATABASE shop_local SET workhorse.devtools_id = '<development-id>';
ALTER DATABASE shop_local SET workhorse.devtools_owners =
  '[{"workspace":"local","application":"shop","queues":["orders"]}]';
```

## Connect the panel

If PostgreSQL runs in a local container, publish its port on loopback only. Set `profile.host` to `127.0.0.1` and `profile.port` to the published port.
Connect through that port and run `SELECT inet_server_addr(), inet_server_port()`.
Check the private IPv4 address and internal port against your container. Add them to `profile`, for example `"container": {"address": "172.18.0.2", "port": 5432}`.

1. Create a private JSON file outside the installation and the application. Set its permissions to `0600` before you add credentials.
2. Replace the example values below. Use the database OID from step 2 and the same development ID and queue scope.
   Use the exact extension origin and application origin without a final slash. Encode each PEM line break as `\n`.

```json
{
  "profile": {
    "workspace": "local",
    "application": "shop",
    "queues": ["orders"],
    "host": "127.0.0.1",
    "port": 5432,
    "database": "shop_local",
    "oid": 12345,
    "developmentId": "<development-id>",
    "user": "shop_reader",
    "password": "<login-password>"
  },
  "certificate": "<certificate-chain-in-PEM-format>",
  "privateKey": "<private-key-in-PEM-format>",
  "extensionOrigin": "chrome-extension://<extension-id>",
  "origins": ["http://localhost:3000"],
  "port": 0
}
```

3. In the installation directory, run `./node_modules/.bin/workhorse-devtools /path/to/profile.json`.
4. Paste the HTTPS address from the terminal into the panel. Select **Review access**.
5. Check the host before you allow access. Chrome grants HTTPS access to `127.0.0.1` across ports.
6. Check the instance, origins, application, workspace and queues. Select **Connect**.
7. If the scope matches, enter the six digits from the panel in the terminal. Never enter them in the application.
8. Select **Read snapshot**. The panel shows task metadata for any Workhorse SDK. This setup leaves request linking off.
9. Select the application name, then **Disconnect**. Press Ctrl+C in the terminal. To remove the extension, use `chrome://extensions`.

Optional request linking uses the `@stablemates/workhorse-devtools/browser` helper and an application integration.
The archive includes a Node.js adapter at `@stablemates/workhorse-devtools/adapter`. No SDK reports requests automatically.
