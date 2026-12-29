# Deploying the site and demo

This document states what a deployment of the documentation site and demo must do. It ships no
deployment configuration.

The repository's [Kubernetes reference](../../docs/kubernetes.md) is an operator-neutral example
for applications that use Workhorse. It does not describe or deploy the public site or demo, whose
live configuration remains in the private operations repository.

That is deliberate. This repository used to carry parameterized Kamal files alongside the real ones,
which lived in a private operations repository. The copies were complete, executable, and sitting
under the ordinary names, so a reader looking for the deploy found them first and could not tell
they deployed nothing. They also drifted from the files they described.
[ADR 0060](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0060-describe-the-deployment-contract-instead-of-shipping-an-example.md)
removed them and made this page the contract instead. Requirements you have to satisfy yourself are
more work than a file to copy, and they are honest: the copy was never exercised by any deployment.

Maintainers operate the public installation from a private operations repository that holds its
credentials and concrete infrastructure. Nothing in this repository deploys anything.

## What this repository supplies

A deployment builds two images from this repository and nothing else:

- `Dockerfile` builds the demo.
- `Dockerfile.site` builds the documentation site, whose runtime serves the static bundle through
  the nginx configuration in `site/nginx.conf`.

Both dependency layers copy every workspace manifest, including the optional Knex adapter, before their frozen pnpm install.
The adapter does not add a runtime service or change which resources the deployment owns.

Both Dockerfiles pin every base image by its multi-platform manifest digest. When updating a base
image, resolve the new tag to a digest and commit both values together. The tag documents the
intended release; the digest prevents a registry-side tag change from altering a build.

The `node:24-alpine` digest must hold Node.js 24.22.1 or later. Earlier Node.js 24 releases have a
`JSON.parse` fault that can change an escaped object key (SM-1592). `docs/compatibility.md` lists
the affected releases.

Both build stages prepare the pnpm version `packageManager` names. That version is written out in
each Dockerfile as well, so it lives in three places: `package.json`, `mise.toml`, and the
Dockerfiles. Move all of them together.

Neither published image runs as root. The demo image runs as the `node` user. The site image builds
on nginx-unprivileged, whose master process runs as UID 101 and listens on 8080; a deployment that
publishes the site on 80 or 443 does that at the edge, not in the container.

The `node` user of the demo image cannot change the application code. root owns these paths, and
the `node` user can only read and run them:

- `/opt/workhorse-demo`, which holds the server, the TypeScript workers, and their dependencies;
- `/opt/workhorse-python` and `/opt/workhorse-python-worker.py`;
- `/opt/workhorse-ruby`;
- `/opt/workhorse-jvm` and the JRE in `/opt/java/openjdk`;
- `/opt/workhorse-dotnet` and the .NET runtime in `/usr/share/dotnet`;
- `/usr/local/bin/workhorse-go-demo-worker` and `/usr/local/bin/workhorse-rust-demo-worker`.

The `node` user writes no file in the image. The image build runs a check as the `node` user before
it finishes. The check fails when that user can write any file in the paths above, or cannot load
the SDK of a worker. The site image copies its files as root too, so the nginx user cannot change
them.

The demo container writes no log file. Each demo worker writes its worker records to standard output
as JSON lines, and the entry point writes each such line to the container log unchanged. Each other
line gets the short name of its process in front. The `resource` of each worker record names its
process. The Docker default log driver, `json-file`, does not rotate its files by default. Thus a
deployment sets the `max-size` and `max-file` options of that driver, or uses another log driver.
Else the container log grows without a limit.

The documented Kamal deployment has this limit by default. When the deploy configuration has no
`logging:` block, Kamal gives each container `--log-opt max-size=10m`, and `json-file` then keeps
one file. Anonymous visitors of the public demo start tasks, and each task writes worker records.
Thus a `logging:` block in the deploy configuration must keep a `max-size` option, or the records
of these tasks can fill the disk of the host.

Both builds cap each Node process at a 2 GiB heap. V8 otherwise sizes a heap from a fixed default,
not from the machine. Concurrent compilers on a small build machine can then ask for more memory
than it has. If a build genuinely needs more, raise `NODE_OPTIONS` at build time. Only the build
stages set it, so neither published image carries the ceiling.

Both builds need the Dockerfile frontend 1.19 or later, because `COPY --exclude` leaves out the files
that a build never reads. BuildKit 0.34 and Docker Engine 29.9 include it. An older builder stops with
`unknown flag: --exclude`.

Both builds keep the Go build and module caches in BuildKit cache mounts, which persist in the
builder between image builds. The site build compiles every Go documentation example as a gate, and
the demo build compiles its Go worker; with a warm cache, each recompiles only what changed. The demo
build also keeps the Cargo registry and target directory in cache mounts for its Rust worker. The
`rust-build` stage's image tag pins the same toolchain as `rust-toolchain.toml`, so the build downloads
no toolchain. Its Rust version therefore changes only together with `rust-toolchain.toml` and
`mise.toml`, and a test fails the build when they disagree. A new digest for the same version, which
carries the base image's own patches, can land on its own. The caches never reach an image. Pruning
the builder's cache, for example with `docker builder prune`, makes the next build of each image cold
and slower, not different.

The demo image installs Python runtime dependencies from the committed `python/uv.lock`. Update that
lock with uv whenever `python/pyproject.toml` changes; the image build rejects a stale lock.

The demo image uses one Python interpreter for the dependency build and for the worker. The
`ALPINE_PYTHON_VERSION` argument at the top of `Dockerfile` pins the exact Alpine `python3` package,
for example `3.14.8-r0`. The `python-build` stage starts from the runtime stage's base image and
installs that package, and uv installs the dependencies with it. Thus a compiled dependency, such as
`rpds-py` under `jsonschema`, always matches the interpreter that imports it. The runtime stage
installs the same package.

Before the build finishes, a check confirms that `python3` reports the pinned version and imports
`workhorse._contracts`. The check runs on each architecture that the build produces.

Alpine keeps only the newest build of each package in its repository. When Alpine publishes a new
Python build, `apk add` cannot find the pinned version, and the image build stops with
`unable to select packages`. That failure means the pin is old. It does not mean that the deployed
demo is broken, because the running image does not change. To update the pin:

1. Run `docker run --rm <the node:24-alpine base image with its digest> sh -c 'apk update -q && apk policy python3'`.
2. Copy the version that the command prints into `ARG ALPINE_PYTHON_VERSION` in `Dockerfile`.
3. If the minor version changes, confirm that `python/uv.lock` has wheels for it, for example for `rpds-py`.
4. Build the image.
5. Commit the new pin.

A new digest of the base image can move to a new Alpine branch. Then the pin must also move, in the
same commit. The other runtime packages, `libpq`, `ruby`, `ruby-bundler`, and `tzdata`, are not
pinned. They come from the Alpine branch of the pinned base image digest. The `ruby-build` stage
installs its gems on the same base, so its Ruby matches the runtime Ruby.

`tzdata` is the IANA time zone database. The Python worker reads the `TimeZone` setting of each
PostgreSQL session with `zoneinfo`. Without the database, a server time zone such as
`America/New_York` gives the warning `unknown PostgreSQL timezone`, and the worker reads timestamps
in UTC. The image build stops if Python cannot load a named time zone.

The demo image runs its Ruby worker on the Alpine `ruby` and `ruby-bundler` packages of the runtime
stage's base. The `ruby-build` stage starts from that same base image, so its gems match the Ruby that
runs them. It installs the gems from the committed `ruby/Gemfile.lock` with Bundler's frozen mode,
which checks each gem against the lockfile's checksum. It skips the development group, so the image
holds only `pg`, `connection_pool`, `concurrent-ruby`, and `logger`. The `pg` gem is the lockfile's
prebuilt `x86_64-linux-musl` or `aarch64-linux-musl` build, so the stage compiles nothing. Update the
lock with Bundler whenever `ruby/Gemfile` or the gemspec changes; the frozen install rejects a stale
lock.

The demo image runs its JVM worker on a JRE and its .NET worker on the .NET runtime. Neither image
carries Gradle, a JDK, or the .NET SDK:

- The `jvm-build` stage runs the Gradle task `:examples:programs:demoWorkerClassPath`, which copies
  the jar of `DemoWorkerProgram` and its runtime jars. Gradle checks each jar against
  `jvm/gradle/verification-metadata.xml`. The runtime stage copies the JRE of the `jre` stage, an
  Alpine Temurin build whose tag names the Java version that `mise.toml` pins.
- The `dotnet-build` stage publishes `dotnet/demo/Workhorse.DemoWorker` framework-dependent, on the
  SDK version that `mise.toml` pins. The runtime stage copies the runtime of the `dotnet-runtime`
  stage. Its version must be the runtime that the SDK carries.

`typescript/demo/src/multilang-workers.test.ts` fails when a stage tag and its `mise.toml` pin
disagree. Both runtimes are Alpine builds, so they run on the musl C library of the runtime base.
Before the build finishes, a check loads the JVM worker's main class and starts the .NET worker until
it asks for its database URL.

The demo image reuses production packages when only the demo source changes.
Put each standalone runtime script next to `typescript/demo/package.json`, for example
`typescript/demo/preload.mjs`. Add its filename to the `files` list in that manifest.

`pnpm deploy` copies the production packages and scripts before Docker copies `src/`.
A `files` entry for `src/preload.mjs` cannot include that script in the image.
Only the compiled output in `dist/` reaches the runtime image from `src/`.

The demo depends on `@stablemates/workhorse-dashboard-server`, which serves the
prebuilt dashboard. The dashboard facade, with Vite and the React UI libraries, stays a development
dependency, and the build removes development dependencies before `pnpm deploy`.

The site image negotiates the representation of a page on the request's `Accept` header: a client
that names `text/markdown` receives the page's Markdown twin, and every other client receives the
HTML. Every negotiated response carries `Vary: Accept`, and a 404 answers in the representation the
client asked for. If a CDN or cache sits in front of the site, it must honour `Vary` and must not
strip the header, or a browser can receive a cached twin. After a deploy that changes negotiation,
the operator must purge that cache.

The site origin compresses its text responses with gzip: HTML, Markdown, CSS, JavaScript, JSON,
SVG, plain text, and XML of at least 256 bytes. Each response of those types carries
`Vary: Accept-Encoding`, also when the client does not accept gzip. A cache in front of the site
must honour it. The origin states a `Cache-Control` policy for each path:

| Path                                                               | `Cache-Control`                       |
| ------------------------------------------------------------------ | ------------------------------------- |
| `/assets/`, the content-hashed build output                        | `public, max-age=31536000, immutable` |
| An image outside `/assets/`, such as `/diagrams/` and `/brand/`    | `public, max-age=3600`                |
| A page, a Markdown twin, a 404 body, `/api/`, and other text files | `no-cache`                            |
| A `406` response and `/up`                                         | `no-store`                            |
| A redirect                                                         | `public, max-age=3600`                |

An image keeps its URL when it changes, so a deploy that changes an image reaches every reader within
one hour. A `no-cache` response can stay in a cache, but the cache must revalidate it with the origin
before each use. An image is one representation, so it carries no `Vary: Accept`. A page and its
twin keep `Vary: Accept`.

The site image copies only the images that the site uses. `site/public` also holds diagram PNGs and
screenshots that only the repository's Markdown shows, because GitHub reads them from the repository
path. After the site build, `Dockerfile.site` runs `scripts/site-public-assets.ts --prune`, which
removes them from the build output. The step fails if a built page names an image that it would
remove. The diagram SVGs, which are the source of the PNGs, are in `site/diagrams`, outside the
published directory.

The site origin sends three security headers on every response, including its errors, its redirects
and its cached assets: `X-Content-Type-Options: nosniff`, a `Content-Security-Policy` that names
`frame-ancestors 'none'`, `base-uri 'self'` and `object-src 'none'`, and
`Referrer-Policy: strict-origin-when-cross-origin`. An edge or cache in front of the site must
forward them unchanged. The policy restricts framing, the document base and plugin embedding only;
it names no script or style source, so tightening it further is a change to the page bundle as well
as to the header. Transport security belongs to whatever terminates TLS: the origin sets no
`Strict-Transport-Security` header, so the edge must.

The site nginx disables origin access logging because the public privacy notice says the origin
keeps no access log. An operator must update that notice before enabling request logs anywhere in
the site container or retaining equivalent request data elsewhere in the deployment.

## What the deployment must provide

- A Linux host with Docker, SSH access, and public ports 80 and 443.
- DNS records for the site and demo hostnames pointing to that host.
- An OCI registry both the build machine and the host can reach.
- Two PostgreSQL databases the demo container can reach, each with a dedicated role.
- TLS termination that moves each hostname between healthy container versions.

Provisioning the registry, the databases, the edge gateway, and the host filesystem layout belongs
to the operator, because credentials, recovery procedures, and network topology differ between
installations.

## Private registry access

The registry must require TLS and authenticate every push and pull. Keep its username, password,
and password verifier in the private operations repository or its secret store. The deployment
tool must read the real password from that store and refuse to run when it is absent; a placeholder
or fallback credential can turn a configuration error into an anonymous or unusable deployment.

Restrict the registry port with a default-deny host firewall. Permit only the registry host itself
and the build or deployment hosts in the operator's approved inventory. Binding the service to a
private address is not sufficient, because any other client on that network could otherwise try a
credential or exploit the registry. Record each allowed source beside its inventory owner, and
remove its firewall rule when the host stops publishing or pulling images.

Verify authentication from an allowed host without sending a credential:

```sh
curl --silent --show-error --dump-header - --output /dev/null \
  --cacert <registry-ca> https://<registry-host>:<registry-port>/v2/
```

The response must be `401 Unauthorized` and include a `WWW-Authenticate` challenge. Repeat the
request with the deployment credential and require `200 OK`, then verify a push and pull through
the deployment tool. From a host outside the firewall allowlist, a TCP connection to the registry
port must fail; an authentication challenge from that host means the network restriction is open.

Rotate the credential in one maintenance window. Create a new password verifier, replace the
deployment secret with the matching password, reload or recreate the registry, and verify an
authenticated push and pull before retiring the previous credential. Confirm that the old
credential fails after cutover, and record the rotation date without copying either password into
the inventory or this repository.

## Host administrative access

The host accepts SSH public keys only. Disable password and keyboard-interactive authentication,
disable direct root login, and allow only the named maintainer and deployment accounts. Check the
effective configuration before reloading SSH, because included files can override the main file:

```sh
sudo sshd -t
sudo sshd -T | grep -E \
  '^(pubkeyauthentication|passwordauthentication|kbdinteractiveauthentication|permitrootlogin|allowusers) '
```

The effective values must enable `pubkeyauthentication`, disable `passwordauthentication` and
`kbdinteractiveauthentication`, disable `permitrootlogin`, and contain an explicit `allowusers`
list. Keep an existing session open while testing a second key-only login after each change, so a
bad rule does not remove the remaining recovery path.

Membership in the host's `docker` group grants control equivalent to root. Keep it limited to the
accounts that operate Docker, and reconcile this output against the administrator inventory after
each access change and during every access review:

```sh
getent group docker
```

Application containers must not mount the Docker daemon socket. Inspect every site and demo
container after a deployment, and reject any mount whose source is `/var/run/docker.sock`,
`/run/docker.sock`, or another socket configured for the daemon:

```sh
docker inspect <container> --format '{{json .Mounts}}'
```

The private operations repository owns the administrator inventory and one rotation date for every
authorized key. Before a key reaches that date, install and test its replacement, then remove the
old key during the same maintenance window. Record the new fingerprint and rotation date without
copying private key material.

When access is revoked, remove the key from every `authorized_keys` file and remove the account
from the SSH allowlist and the `docker` group. Terminate its active sessions, then verify that its
old key cannot open a new session and that `getent group docker` no longer lists the account. If the
key may have been copied, rotate every host or deployment credential the account could read.

## Configuration the demo reads

The demo server reads its configuration from the environment. These are the values a deployment must
supply:

| Variable                       | Purpose                                                       |
| ------------------------------ | ------------------------------------------------------------- |
| `DATABASE_URL_PRIMARY`         | Demo PostgreSQL URL, including credentials and TLS parameters |
| `DATABASE_URL_SECONDARY`       | Quiet staging workspace PostgreSQL URL, including credentials |
| `WORKHORSE_DEMO_PUBLIC_ORIGIN` | Complete HTTPS origin for browser links and origin validation |

`typescript/demo/src/index.ts` reads the remaining variables, which carry defaults: the port, the
demo mode and environment labels, the single-admin credentials, telemetry, seeding, and the shutdown
grace period.

The demo starts without `WORKHORSE_DEMO_PUBLIC_ORIGIN`, and it does not refuse to start in
production. Without the value, the dashboard host takes its origin from the `Host` header and has no
host check. A foreign host name that resolves to the demo (DNS rebinding) then passes the
same-origin check of the dashboard. The demo authorizes each visitor by design, so such a page can
use the same operator controls as a visitor, inside the same rate limit and budget. A refusal to
start would stop the public deployment if the variable went missing, and this repository cannot
test that deployment. Thus the deployment must set the variable, and the demo does not enforce it
(SM-1993).

`WORKHORSE_WORKER_POLL_MS` is optional. It sets the idle poll delay of the demo workers in
milliseconds, and the default is 15,000. Set an integer from 1 through 2,147,483,647. If the value
is 0, the TypeScript and Python workers stop at startup. Thus a deployment that set 0 to get a 1 ms
wait must set 1.

The primary URL must not require TLS. The Rust worker connects without TLS, so it accepts a URL whose
`sslmode` is `disable` or `prefer`, or a Unix socket, and refuses `sslmode=require`. A refused
connection stops the Rust worker, and the entry point then stops the container. The secondary URL
reaches only a TypeScript worker, so this constraint does not apply to it.

The JVM and .NET workers read the same `postgres://` URL. Each maps the host, port, database,
credentials, and the parameters `sslmode`, `application_name`, `connect_timeout`, and `options` to
its own driver. Both workers also map the `host` and `port` parameters. As in libpq, a `host` value
that starts with `/` is the directory of the server's Unix socket. If the URL names another
parameter, the worker stops. The .NET worker also maps `gssencmode`. If the URL does not name it,
the .NET worker connects without GSS encryption, as the other workers do. The image does not
contain the GSSAPI library.

Both launchers set the `application_name` parameter of `DATABASE_URL_PRIMARY` and
`DATABASE_URL_SECONDARY` for each process to its service name, for example
`workhorse-demo-worker-dotnet`. Thus `pg_stat_activity` names the process of each session. If the
URL names `application_name`, the launcher replaces that value.

Each primary worker holds one notification listener session. To find these sessions, do not filter
`pg_stat_activity` on `query = 'LISTEN workhorse_tasks'`. That column shows the last statement of
the session. The .NET listener runs `SELECT 1` as its keepalive after a quiet poll interval, so its
session then shows `SELECT 1`.

Each demo workspace should have a dedicated role and database. The primary workspace runs TypeScript,
Python, Go, Rust, Ruby, JVM, and .NET workers. When `DATABASE_URL_SECONDARY` is set, both launchers add one dedicated
TypeScript worker for staging, with two execution slots and its own connection pool. The launcher
maps the secondary URL to that child process only and sets `WORKHORSE_DEMO_WORKSPACE=staging`.
The container supervises and drains this worker alongside the primary workers.

The primary workspace shows its concurrency policy on the `report-exports` queue. The policy in
the `workhorse-demo` namespace admits three exports at a time and one for each customer key. Startup
syncs that namespace, so it removes the earlier policy on the whole `demo` queue. Only the TypeScript
worker serves `report-exports`. A seed step marked `long-running-dashboard-v3` enqueues the three
seeded long-running tasks on that queue. A primary database that carries the earlier marker
`long-running-dashboard-v2` runs this step once, with no migration and no reset. Its earlier
long-running tasks stay on `demo`.

The primary workspace adds seven tasks once under the `budget-examples-dashboard-v1` marker.
An existing database needs no reset. Startup syncs four budgets in `workhorse-demo-budget-examples`
and the `budget-examples` schedule in `workhorse-demo`. The schedule repeats the examples every
five minutes even when `SEED_DEMO_DATA=false` skips the startup seed. Staging gets neither these
budgets nor this schedule.

The primary workspace adds seven [workflow examples](WORKFLOWS.md) under `durable-workflows-v1` and two more under `durable-workflows-v2`.
`durable-workflows-v3` adds the payment inbox. The four [markers for 1.5](WORKFLOWS.md#connect-the-examples-to-the-demo) each add one root and require at least schema 143.
Existing databases need no reset. Startup adds fourteen hourly `workflow.*` schedules to `workhorse-demo`.
With `SEED_DEMO_DATA=false`, startup skips the seed and removes only those fourteen schedules.
It keeps existing tasks and markers. Staging uses the same handlers but gets neither the seed nor the schedules.

The TypeScript worker registers `delivery-v1` for `demo.workflow.delivery` and `payment-inbox-v1` for `demo.workflow.payment-inbox`.
It also registers `checkpoint-retry-v1`, `compensation-v1` and `task-update-v1` for the corresponding tasks.
Keep maintenance ticks at read committed isolation so they can enqueue the cleanup task.
The seed and the hourly starter tasks select these versions. Keep a matching worker until no live task needs it. Before a redrive, check the version again.
An older release removes schedules it does not define. It does not reset markers. Tasks that need a missing handler stay unclaimed until a matching worker returns.
Before you return to a release without the canceled delivery example, let its receipts finish. The old receipt handler rejects a canceled delivery parent.
See [handler version rollout](../../docs/decisions/0139-route-tasks-by-handler-version.md#rollout-and-recovery).

Staging stays read-only in the dashboard but executes a smaller release-validation seed and one
report every ten minutes. Its seed covers dependencies, retry recovery, durable timers, cancellation,
scheduled work, and expired deadlines. Startup markers prevent repeated seed insertion. The primary workspace also runs a fast-tier seed step,
marked `fast-tier-dashboard-v1`. It moves the new, empty queues `demo-fast`, `demo-python-fast`, and
`demo-go-fast` to the fast tier, enqueues a small batch, and syncs their schedules in the
`workhorse-demo-fast-tier` namespace. An existing primary database gains this step on its next start,
with no migration and no reset. A later step, marked `fast-tier-rust-dashboard-v1`, does the same for
the Rust worker. It moves the new, empty queue `demo-rust-fast` to the fast tier, records attempts but
not claims, and enqueues a small batch there and on `demo-rust`. It then syncs all four fast-tier
schedules. A primary database that already carries every earlier marker runs this step once. A step
marked `fast-tier-ruby-dashboard-v1` follows it for the Ruby worker. It moves `demo-ruby-fast` to the
fast tier, records both attempts and claims, and enqueues a small batch there and on `demo-ruby`. It
then syncs all five fast-tier schedules.

A step marked `fast-tier-jvm-dotnet-dashboard-v1` follows it for the JVM and .NET workers. It moves
`demo-jvm-fast` and `demo-dotnet-fast` to the fast tier. The JVM queue records claims but not
attempts, and the .NET queue records neither. The step enqueues a small batch on each fast-tier
queue and one task on `demo-jvm` and on `demo-dotnet`. It then syncs all seven fast-tier schedules.
The `workhorse-demo` namespace gains the schedules `language-worker.jvm` and `language-worker.dotnet`
at the next start.

A step marked `task-groups-dashboard-v2` creates five task groups for the task groups page: one that
finishes with the result `succeeded`, one that finishes with the result `failed`, one that stays
sealed with a pending member, one that stays open, and one that the step cancels. Their member tasks
run on `demo-python`, `demo-go`, `demo-rust`, and `demo-ruby`, and their callbacks run on
`demo-shared`. A primary database that already carries every earlier marker runs this step once,
with no migration and no reset. Four of the groups have a name, and the open group has none.
Version 1 of the step created the same groups with no names, so a demo that ran version 1 runs
version 2 once and keeps both sets. The sealed group keeps one member task whose run time never
arrives. The open group has two member tasks that finish normally. Thus neither group keeps a worker
busy. The `task-group` schedule in the `workhorse-demo` namespace then creates one group twice an
hour, named `scheduled import` with the UTC date and minute of its run. Each group adds about seven tasks, so the schedule adds about 340 tasks a day. Existing
staging history is retained, and admission policies also govern tasks left by the previous seed.
Fresh production history includes task-specific customer, email, order, and report context.
Each URL must resolve from inside the deployed container, so a loopback address on the build machine
is not usable.

If the demo reaches PostgreSQL over a Unix socket, give that instance a dedicated socket directory
and mount only that directory. Do not mount a host-wide socket directory such as
`/var/run/postgresql`, because it may contain sockets for unrelated databases.

Keep credentials out of this repository. A deployment supplies them from its own secret store.

## Resource and traffic requirements

The demo container is limited to one CPU, 1 GiB of memory, and 256 processes. The shared proxy is
limited to half a CPU, 256 MiB of memory, and 128 processes. Keep equivalent limits so traffic or a
runaway process cannot consume the host's full capacity.

The single CPU sets the container's start order. The entry point starts the server alone and starts
the workers once the server answers `/up` itself. A health check therefore waits only for the
server's startup, not for every process's startup at once. A server that exits first, or a shutdown
that arrives first, starts no worker. The workers begin a few seconds after the server, while the
previous container is still draining.

That overlap, and an image build on the same host, can starve a worker of CPU, so its heartbeats run
late. Every demo worker therefore sets a 90 s lease and a 10 s heartbeat instead of the library
defaults of 30 s and 10 s. Eight regular heartbeat rounds then fall before a lease ends, not two.
The cost is crash recovery: the lease of a worker that stops without releasing its task can stay
live for up to 90 s. Expired-lease recovery, its scan spacing, and any retry delay come after that. The values live beside each worker's other options:
`typescript/demo/src/constants.ts` for the TypeScript primary and staging workers, and the demo
worker program of each other SDK. Keep the seven in step. A worker that drains on shutdown still
completes or releases each task whose handler stops in the shutdown window, so such a task does not
wait for the lease. If that write fails, the task waits for lease expiry and recovery.

That memory limit and the image's Node heap ceiling are one pair. `Dockerfile` sets
`NODE_OPTIONS=--max-old-space-size=80` in its runtime stage. V8 sizes a heap from a fixed default
rather than from the container, so an uncapped Node process here believes it may grow to 4,288 MB.
It then defers collection while it believes memory remains, the container limit is reached first,
and the kernel kills the process. That kill carries no message and no stack, so it reads as an
unexplained restart rather than as a memory problem.

The container runs four Node processes: the supervisor, the server, the TypeScript worker, and the
staging worker. Each holds about 80 MiB outside its heap. The other workers share the same limit:

- The Python, Go, Rust, and Ruby workers hold under 120 MiB together.
- `container-entrypoint.mjs` starts the JVM worker with the serial collector and three ceilings:
  `-Xmx32m` for the heap, `-XX:MaxMetaspaceSize=24m`, and `-XX:ReservedCodeCacheSize=16m`. The JVM
  can grow each one to its ceiling, so the sum counts each whole ceiling. The JVM holds about
  48 MiB more for its own code, the class data archive, and thread stacks.
- The .NET worker holds under 112 MiB. This value is a measured budget, as the value for the
  Python, Go, Rust, and Ruby workers is.

Four Node ceilings, the JVM ceilings, and that overhead must fit the limit. With these values the
sum is 992 MiB of 1,024 MiB. Changing one value alone breaks the pair. A larger limit without a
larger ceiling is capacity the demo will not use, and a smaller limit without a smaller ceiling
restores the silent kill. `typescript/demo/src/container-memory.test.ts` reads `Dockerfile`, the
entry point, and this page, and fails when they disagree.

Both values were first measured in a container limited to 1 GiB, with both workspaces configured.
The load was the demo's own recurring schedules plus continuous dashboard reads. Without the
ceiling the container's resident set peaked at 821 MiB of the 1,024 MiB it is allowed, and each
Node process held about 290 MiB. With a ceiling of 128 MiB the container peaked at 611 MiB and no
process was killed. Nothing fails at the uncapped peak today, because the demo's working set is
small. Anything that grows that working set reaches the container limit before V8 collects.

The Rust worker's figure came later, from the same limits and both workspaces. Its resident set
peaked at 5 MiB. The Python worker peaked at 42 MiB and the Go worker at 15 MiB in the same run.

The Ruby worker's figure came from its own container under the same limits. That container ran the
`ruby-build` stage's gems on the runtime base. It completed 12,000 tasks on `demo-ruby` and
`demo-shared`, then idled for a minute. Its resident set peaked at 45 MiB, with at most 13 threads.

The JVM and .NET workers' figures came from the image with every worker, under the same limits and
both workspaces, with the Node ceiling at 80 MiB. The load was the demo's own schedules, a traffic
surge at the upper size of `traffic.surge`, and continuous dashboard reads. The container peaked at
586 MiB, and no process was killed. The JVM worker peaked at 72 MiB and the .NET worker at 104 MiB.
The largest V8 heap in use was 41 MiB, in the server, and the largest old space was 26 MiB. Thus
each Node process used at most about half of its ceiling.

The six-slot figures came from the same image limits and both workspaces, with six execution slots
in each worker and the `report-exports` policy. The load was the demo's own schedules plus a
backlog of 2,506 tasks on `demo`, in the mix of the `demo` schedules. The backlog drained in about
45 minutes, mostly because of its 533 twenty-second `demo.long-running` tasks. The container
peaked at 496 MiB, and no process was killed. The server peaked at 153 MiB, the TypeScript worker at
147 MiB, the .NET worker at 106 MiB, and the JVM worker at 76 MiB. The demo held at most 58
database connections, under the sum below.

Each demo process also holds its own connection pool, so the PostgreSQL server must accept the sum of the
pool ceilings. Each language worker has six execution slots. Its pool holds one connection for each
slot and a few for the heartbeat, the notification listener, the dispatch loop, and the registry
refresh. The JVM worker's pool is HikariCP. At startup, it opens one connection, then it opens
the others in the background, and it keeps them open. It replaces an idle connection after 30
minutes, which is the HikariCP default. It replaces a connection that the worker holds, such as the
listener, only when the worker gives it back.

| Process                    | Database  | Connections                                     |
| -------------------------- | --------- | ----------------------------------------------- |
| Server                     | primary   | 10, pool ceiling                                |
| Server                     | secondary | 3, pool ceiling                                 |
| TypeScript worker          | primary   | 10, slots + 4                                   |
| Staging worker             | secondary | 6, two slots + 4                                |
| Python worker              | primary   | 9, slots + 3                                    |
| Go, Ruby, and .NET workers | primary   | 10 each, slots + 4                              |
| Rust worker                | primary   | 11, slots + 4 and one listener outside the pool |
| JVM worker                 | primary   | 10, slots + 4                                   |

The sum is 80 connections to the primary database and 9 to the secondary database, 89 in total.
Give the demo roles a margin above that sum on the PostgreSQL server, in addition to its reserved
and other connections. Each worker checks the schema at startup with a connection of its pool.

The demo answers a fixed public surface. `GET /up` and `GET /robots.txt` respond without touching
the dashboard host. `GET` requests under the dashboard path serve the application shell, and `GET`
requests under `assets/` serve packaged files. Every dashboard RPC is a `POST` to
`<workspace>/rpc/dashboard/<procedure>`; `dashboard/v1/procedures.json` enumerates the procedures
and marks each one that mutates. When administrator credentials are configured, `GET` and `POST`
to `/login` and `POST` to `/logout` join the surface. No other method or path is meaningful, so the
edge may reject everything outside it.

The dashboard contract version is bound to the SDK release and browser bundle, not encoded in
these HTTP paths. One installed backend serves one matching pair. A release that moves to
`dashboard/v2` gives operators the transition steps in its release notes, and the old pair remains
available by keeping the installed SDK release. The host does not negotiate concurrent contract
versions, so `Deprecation` and `Sunset` response headers do not apply. This policy leaves the
transport and the edge allowlist unchanged.

The demo keeps anonymous operator controls available, and the server limits each client to a burst
of five mutations and then twelve mutations per minute. A statistics export read spends from the
same budget, because one export can run for seconds. The proxy in front of it must append the
address it observes to `X-Forwarded-For`; the server uses the right-most address so a caller cannot
choose the rate-limit key. When single-admin credentials are set, the dashboard's login throttle
counts failed logins by that same address, so each client gets its own failure window. Any
replacement proxy must preserve that append-only chain.

The standalone `workhorse dashboard` listener reads `WORKHORSE_DASHBOARD_TRUSTED_PROXIES`, a
comma-separated list of proxy addresses and CIDR ranges. For a connection from a listed proxy, its
login throttle counts the rightmost `X-Forwarded-For` or `Forwarded` hop that is not a listed proxy.
The list is empty by default, and a malformed entry stops the listener at startup. A deployment that
runs the standalone listener behind a proxy names that proxy there, or every client shares the
proxy's login window. The demo server does not run that listener and does not read the variable.

The server also bounds each request independently of the rate budget. It refuses a declared
request body over 131,072 bytes with 413, and a `POST`, `PUT`, or `PATCH` that streams without a
declared `Content-Length` with 411 — so the proxy must buffer request bodies and forward their
length. A request has sixty seconds to arrive in full; past that the server answers 408 and closes
the connection. Once the application starts handling a request, it has another sixty seconds to
answer before the server answers 504 in its place.

At most four operator mutations and statistics export reads execute at once. The server refuses
a fifth with 503 before it starts. A mutation keeps its slot until its database transaction commits or rolls back, even after its client disconnects or receives a 504.
PostgreSQL cancels any statement inside an operator mutation after ten seconds, which rolls the
mutation back.

The three admissions that create tasks — `enqueueTest`, `redriveTask`, and `redriveDeadLetters` —
share a budget of fifty tasks ready or running, so a flood of distinct clients cannot pile work on
the demo fleet faster than it drains. The budget counts both tiers. It also counts the demo's own work in
every queue. Thus a traffic spike, or a noisy-tenant burst that keeps about 19 exports ready for a
few minutes, leaves less room for operator admissions. A fast-tier task delayed to a
future run time does not count, like a scheduled full-tier task. An admission refuses unless the
budget has room for every task it creates; a feature example that seeds three tasks needs three. A
bulk redrive is clipped to the room left and returns a continuation cursor for the rest. Those
admissions take a transaction-scoped advisory lock before counting, so concurrent operator
admissions cannot overshoot the budget. Work the demo itself starts, such as its schedules, still
counts against the budget but is not refused by it.

Those guards classify a request by the procedure the dashboard host would dispatch it to, not by
the literal path, so a trailing slash or a doubled slash cannot carry a mutation past them.

An operator mutation on the demo is durable, and every later visitor would otherwise inherit it. A
reconciliation pass in the server process restores the defaults at startup and every fifteen
minutes after that. It restores these values:

- It resumes paused workers, paused queues, and paused schedules.
- It reverts each retention and maintenance setting that an operator overrode to the value the
  application ships. Provenance decides what to revert, so the pass never disturbs a value the
  application set.
- It sets the history settings, `recordAttempts` and `recordClaims`, of each demo queue back to
  the seeded values. Each fast-tier queue has its own seeded values. Every other queue records
  neither.
- It sets the tier of each demo queue back to the seeded tier: `fast` for the fast-tier queue of
  each language, and `full` for every other queue.

Workhorse refuses a tier change while the queue holds a live task. The pass then purges the
blocked, ready, and scheduled tasks of that queue, which are demo data, and tries again. If an
active or waiting task still blocks the change, the pass logs the queue in `workhorse.demo.deferred_queue_tiers`,
and the next pass tries again. The pass acts only on a queue that has a `queue_control` row,
because each visitor change writes one. A fast-tier queue whose seed step did not run yet has no
row, and its seed step sets its tier.

The pass writes nothing when nothing drifted. A visitor therefore sees a control take effect and
sees the demo repair itself within that interval. The database role needs the same write access the
writable demo already requires.

The server sends a `Content-Security-Policy` on every response. The production policy grants no
`ws:` or `wss:` source, because only Vite's hot-reload client opens a WebSocket and only the
development entry point serves it. A proxy must not add either source back.

The policy has `form-action 'self'`, and its `script-src` allows no inline script. Each dashboard
page gets the policy with a new nonce, and the inline boot scripts of the page carry that nonce.
The Google Analytics tag loads from `https://www.googletagmanager.com`, which `script-src` names.
The code that starts it is the same-origin file `/demo-analytics.js`, not an inline script. A proxy
must not add `'unsafe-inline'` to `script-src` or rewrite the page, because a rewrite can drop the
nonce.

Because the demo is unauthenticated by design, the edge in front of it must carry controls of its
own. The concrete rules live in the private operations repository; this list is the contract they
must satisfy:

- A managed WAF ruleset, such as Cloudflare Managed Rules, on the demo hostname.
- An edge rate limit on `POST` requests to `*/rpc/dashboard/*` stricter than the server's
  per-client bucket, so a flood spread across many addresses sheds load before it reaches the
  container. The server answers every other method on that path with `405`, so `POST` is the only
  method that reaches a procedure.
- A method allowlist of `GET`, `HEAD`, `POST`, and `OPTIONS` on the demo hostname.
- A request-body ceiling at or below the server's 131,072 bytes.

Demo tasks cannot reach production credentials or outside services. Every handler is fixed code
compiled into the image: the task path imports no network or process primitive and reads no
environment, which `typescript/demo/src/egress.test.ts` asserts on every run. The only channel a
task can touch is its own workspace's PostgreSQL pool. A deployment should still restrict the
container's egress to its two databases and the telemetry collector, so a future regression has no
network to use.

The server retains successful and failed operator audit rows for seven days. It removes at most
1,000 expired rows at startup and during each one-minute pass, so cleanup stays bounded while its
capacity remains above the accepted mutation rate. The database role needs `DELETE` access to
`public.workhorse_demo_audit` in addition to the access the writable demo requires.

The demo host omits persisted worker stack traces from task-detail RPC responses. It keeps the error
name and message so visitors can understand intentional failures without learning container paths or
package internals.

A routine deploy never creates, drops, or restores either database. Database recovery belongs to the
operator's runbook.

## The schema step runs from the pipeline

**This is the part of the contract a deployment must not get wrong.**

The schema step runs from the pipeline, after the image is built and pushed and before any container
from it starts:

```sh
node dist/prepare-schema.js
```

Run it in a container started from the exact version being deployed, with the same environment and
volumes the application role receives. The schema tool is then the one inside the image about to
serve traffic, and its version matches the application because it is the same image. That is the
container form of the local-binary rule on the
[installation page](https://workhorse.run/docs/installation).

`dist/prepare-schema.js` installs or migrates the Workhorse schema and the demo's own tables in
every configured workspace, then verifies each one with the checks the server makes at startup. It
stands in for the documented `workhorse schema status --json` verification, because the demo has two
databases and a second schema the CLI does not know about. A refusal exits non-zero, which must fail
the deploy before the container swap.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/demo-schema-step-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/demo-schema-step-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/demo-schema-step-dark.png">
  <img src="../../site/public/diagrams/demo-schema-step-light.png" width="960" alt="The demo prepares its schema from the new image before any container starts">
</picture>

Nothing prepares a schema at startup. The container entry point starts processes only, and the
server asserts compatibility and refuses to open `/up` when the step did not run. That is
deliberate: a component that migrated itself would be as many concurrent migrators as the deployment
has nodes, which is why
[ADR 0053](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0053-start-migrations-at-0-1-0-and-keep-them-additive.md)
makes migration a pipeline step. A deployment that recreates a demo database must let the step run
before the new container starts.

If the deployment tool runs one hooks directory per application, name it explicitly. A directory
shared between the site and the demo runs the demo's schema step during a site deploy.

### The first installation supplies the role env file once

The documented deployment uses Kamal. Kamal uploads a role's secret env file to the host only when
it boots a container, and the pre-deploy hook runs before that. The hook's `kamal app exec` passes
the file to `docker run --env-file`, so on the very first deploy it names a file that does not exist
and the deploy stops before booting anything. Every later deploy uses the file the previous boot
wrote.

Place the file once, then let the first deploy run the schema step itself. On each host the file is
`~/.kamal/apps/<service>/env/roles/<role>.env` under the deployment's SSH user, where `<service>` and
`<role>` come from the deploy configuration. It holds one `NAME=value` line per `secret:` entry in
that configuration — here, the two database URLs. Write it through standard input so no credential
appears on a command line:

```sh
ssh <host> 'install -d -m 700 .kamal/apps/<service>/env/roles'
env | grep -E '^(DATABASE_URL_PRIMARY|DATABASE_URL_SECONDARY)=' \
  | ssh <host> 'umask 077; cat > .kamal/apps/<service>/env/roles/<role>.env'
```

The hook's container also joins the `kamal` Docker network, which Kamal creates during `proxy boot`,
a step that runs after the pre-deploy hook. When no earlier application deploy created the network —
a host whose first application is the demo is the common case — create it once:

```sh
ssh <host> 'docker network inspect kamal >/dev/null 2>&1 || docker network create kamal'
```

Then run the first deploy:

```sh
kamal deploy --config-file <deploy.yml>
```

The pre-deploy hook runs `node dist/prepare-schema.js` through the same `kamal app exec` every
deploy uses, and the first boot rewrites the env file from the deployment's own secrets. Nothing in
this procedure repeats.

### The fast-tier release needs one offline cutover

The release that ships schema version 25 cannot deploy through the schema step alone. Migration 0025
adds the [fast tier](../../docs/guides/305-fast-tier.md) and is a contract step: it narrows the
database to protocol version 5 and drops the superseded functions older workers call.
`dist/prepare-schema.js` applies only additive steps, so it stops before 0025. The new build then
refuses the database at version 24, and the deploy fails before the container swap.

[ADR 0077](../../docs/decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md)
therefore makes this release one offline cutover. For this release only, deploy in this order:

1. Stop every demo container, so no worker, producer, or dashboard of the old build holds either
   database. An old worker left running fails on its next call once the contract step lands.
2. From a container of the new image, run `workhorse schema migrate` against each configured
   database, primary first, then secondary.
3. From the same image, run `workhorse schema contract --yes` against each database. Each run
   applies 0025 and leaves the database at version 25. Without `--yes`, the command applies nothing
   and names any old worker that still heartbeated inside its lease.
4. From the same image, run `workhorse schema migrate` again against each database. It applies the
   additive steps after 0025 and leaves the database at version 148.
5. Deploy the new release as usual. Its pre-deploy hook finds version 148, installs the demo's own
   tables, and verifies both workspaces before any container starts.

The CLI reads the database from `--database-url`, `WORKHORSE_DATABASE_URL`, or `DATABASE_URL`. Pass
the URL through the environment, as the role env file does, so no credential appears on a command
line. Use the CLI inside the new image, because only that build carries migration 0025. The image
installs it at `/opt/workhorse-demo/node_modules/.bin/workhorse`, under the working directory.

The cutover migrates the databases. If a soak window is open, the cutover keeps its observation
series. Every existing queue stays
full-tier, and nothing changes until an operator moves an empty queue to the fast tier. The demo's
fast-tier seed step does this for its own three new queues only. From the
next release on, the ordinary pipeline step applies again.

## The soak window forbids a database reinstall

The demo host is the soak site for
[ADR 0056](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0056-set-the-1-0-0-exit-criteria.md)
Gate 4. The gate asks one database to prove at least 14 consecutive complete UTC days of successful
task completions. The
[release gates page](https://github.com/stablemates/workhorse/blob/main/docs/release-gates.md#gate-4-verify-one-installation-through-retention)
shows the gate as met, with the last change on 2026-11-03. The demo host already runs TypeScript, Python, Go, Rust, Ruby, JVM, and .NET workers against one PostgreSQL database.
The evidence of a soak window is a matter of leaving it alone rather than building anything.

No soak window is open now. After Gate 4 passed, the
[amendment of 2026-11-16](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0056-set-the-1-0-0-exit-criteria.md#amendment-collection-after-gate-4-passes-is-not-required-2026-11-16)
made collection no longer required. A database reinstall now does not change the state of the gate.
The rules below apply only to a new soak window, if a later decision asks for new evidence.

While a soak window is open:

- **Containers may be redeployed.** A deploy replaces processes, not data, and the clock is a
  property of the database. Redeploy as often as the work requires.
- **Neither database may be reinstalled.** Dropping, recreating, or restoring the primary demo
  database starts a new observation series on the day it happens, and the days already served are
  gone.
  That includes a restore from backup, because the evidence is the migration ledger the restored
  copy no longer carries forward.
- **A migration is the only way the schema changes.** Carrying the database across releases by
  migration is one of the bars, so a release that would be easier to install fresh must still
  migrate.

If the database has to be reinstalled — a recovery, a host move, an unrecoverable corruption — do
it, and record the date. A soak window that ended is a fact to report, not a failure to hide.

### Collect an observation at least once a day

The evidence is a series of snapshots rather than one read at the end. PostgreSQL keeps no history
of a partition rollover or of a retention pass, and both raw history and the daily statistics tier
are pruned on the retention clock, so nothing older than the retention window is readable
afterwards. Run the collector from a checkout of this repository against the primary demo
database, at least once a day for the whole window, and keep every file:

```sh
pnpm soak:observe -- --database-url "$DATABASE_URL_PRIMARY" --output <observations>
```

It opens one read-only transaction and writes nothing to the installation it reads. It has to run
somewhere `DATABASE_URL_PRIMARY` resolves, which for a deployment that reaches PostgreSQL over a
Unix socket is the database host rather than the machine that deploys it.

One of the bars is an ungraceful kill. Stop a worker container with `SIGKILL` while the demo is
under its usual load, so the worker acknowledges nothing and its held tasks are recovered through
lease expiry. Then run the collector again, naming that worker and the moment it was killed, while
the attempts behind it are still inside the history retention window:

```sh
pnpm soak:observe -- --database-url "$DATABASE_URL_PRIMARY" --output <observations> \
  --kill-worker <worker-id> --kill-at <iso-8601-instant>
```

`pnpm soak:report -- --observations <observations>` derives the report from the series and exits
non-zero while any Gate 4 bar is unmet. The report belongs in the private operations repository.

## Deploying a revision that is on `main`

A deployment publishes whatever revision its source checkout holds. A checkout behind the branch
republishes the previous build and reports success, which is indistinguishable from a deploy that
did nothing. Verify the revision before deploying, and prefer a deployment path that refuses a
source checkout that is stale or has uncommitted changes rather than one that trusts the operator to
remember.

Build the demo image with the checkout's commit as the `WORKHORSE_REVISION` build argument:

```sh
docker build --build-arg WORKHORSE_REVISION="$(git rev-parse HEAD)" .
```

The dashboard then shows the commit's short hash beside the Workhorse version and links it to the
commit. A build from `main` keeps the version of the last release, so the hash is what tells a
visitor which revision serves the demo. It also confirms a deploy published the expected commit. The
build context excludes `.git`, so the image cannot find the commit itself. The argument must be a
hexadecimal commit hash; the demo refuses to start on any other value. Without the argument, the
dashboard shows the version alone. The argument sits after every filesystem layer of the runtime
stage, so a new commit invalidates none of the cached layers.

### Dashboard schema

The current build ships Workhorse schema version 148; its packaged migrations carry a version 6
baseline forward to it. Version 25 is a contract step, which the
[fast-tier cutover](#the-fast-tier-release-needs-one-offline-cutover) applies. Versions 26 through
148 are additive, so the ordinary schema step applies them to a database at version 25. Every client
in this build refuses mutations against a schema below 143. Run `workhorse schema migrate` before
any process from this build starts. Migration 0129 adds optional `featureHints` to the dashboard
task lists and task detail. Migrations 0126 through 0128 enable handler versions. See the
[upgrade steps](../../docs/upgrading.md#upgrade-order) for the required function grants.
Migration 0125 adds named budget details to full-tier claims
and the dashboard. Migrations 0122 and 0123 add and validate worker names.
Migration 0124 adds `checkpoint_permit_v1` for
[checkpoint permits](../../docs/guides/130-durable-waits.md#limit-checkpoint-operations).
Migrations 0120 and 0121 add and validate the cost of a named
budget. Migration 0119 produces version 118. It checks the size of the task type in a redrive dry
run and identifies the source of a refusal.
Migration 0118 produces version 117 and adds `cooldown_v1` for named budgets.
Migration 0117 produces version 116. It changes
`dashboard_activity_v1` to use the same worker as the task lists. Migration 0116 produces version 115.
It changes the body of `cron_occurrences_v1`, so a lookup without a position returns the
greatest instant at or before `now`. Neither migration changes stored data or raises the floor
above 114. Migration 0115 produces version 114. It adds
the 256-byte check to seven existing functions, keeps each function name, changes no stored data, and
raises the floor to 114. A process of an earlier build that writes a longer name then gets a plain
database error. Migration 0114 produces version 113. It adds
`dashboard_stats_export_v1`, the statistics export, and two internal functions. It changes
no stored data and raises the floor to 113. Migration 0113 produces
version 112. It adds the nullable column `task_group.name` with no default, the five `_v2` task
group functions that return the name, and the `search` key of `dashboard_task_groups_v1`. The step
changes no stored data and raises the floor to 112. Migration 0112 produces
version 111. It validates the check constraint of `queue_control.default_retry_policy` under
`SHARE UPDATE EXCLUSIVE`, changes no stored data, and keeps the floor at 110. Migration 0111
produces version 110. It adds the default retry policy of a queue in
`queue_control.default_retry_policy`, with a `NOT VALID` check constraint.
The step changes no stored data and raises the floor to 110. Migration 0110 produces
version 109. It adds `claim_many_v2`, `complete_many_and_claim_v2`, `claim_policy_batch_v2`, and
`fast_claim_v2`, which take a task-type filter, and the v1 functions call them with no filter. The
step changes no stored data and raised the floor to 109. Migration 0109 produces
version 108. It adds the table `enqueue_key_prune_position` and replaces the bodies of
`prune_enqueue_idempotency_v1`, `record_terminal_hold_ends_internal_v1`, and `queue_health_v1`, so
the key phase and the health snapshot read a bounded number of rows. Each terminal cleanup pass of
the demo then writes one row of `enqueue_key_prune_position`. The step changes no stored data and
does not raise the floor. Migration 0108 produces
version 107. It fixes SQL protocol lock orders, admission shard borrowing, child enqueue validation
guards, `dashboard_task_facets_v1` JIT settings, cold export segment cleanup, and terminal timestamp
consistency. It does not raise the floor. Migration 0107 produces
version 106. It replaces the body of `dashboard_task_facets_v1`, so each task filter reads its own
list and the worker list reads each fast-tier row once. It changes no stored data and does
not raise the floor. Migration 0106 produces
version 105. It replaces the bodies of `prune_enqueue_idempotency_v1` and
`prune_released_dependencies_v1`, so each cleanup pass deletes the keys and edges that it locked by
row address. It changes no stored data and does not raise the floor.
Migration 0105 produces
version 104. It replaces the body of `dashboard_event_detail_v1`, so the dashboard reads the event
detail of one task. It changes no stored data and does not raise the floor. Migration 0104 produces
version 103. It adds the tables `terminal_hold_end` and `terminal_retention_walk_start` and replaces
function bodies of terminal cleanup and queue health. A health poll of the demo then writes
`terminal_retention_walk_start` when the held rows that it reads change. The step changes no stored
row and does not raise the floor. Migration 0103 produces
version 102. It replaces four function bodies, so each enqueue call takes its key locks, then its
tier locks, then its row locks. It changes no stored data and does not raise the floor. Migration
0102 produces
version 101. It builds `task_runtime_active_queue_shard_idx` with `CREATE INDEX CONCURRENTLY`,
outside a transaction, so the demo keeps writing during the build. The build time grows with the
size of `task_runtime`. If the build fails, drop the invalid index with
`DROP INDEX CONCURRENTLY IF EXISTS workhorse.task_runtime_active_queue_shard_idx` and run the
migration again, as [the upgrade notes](../../docs/upgrading.md#build-the-shard-index) state.
Migration 0101 produces version 100. It replaces the bodies of `tick_v1` and
`notify_concurrency_capacity_v1`: the expired-lease scan runs at most once in 500 ms while a live
worker is registered, and a capacity release counts one admission shard through the new index.
Neither step changes stored data or raises the floor. Migration 0100 produces
version 99. It adds `fail_v2`, `fast_fail_v2`, and `save_checkpoint_v3`, and the internal functions
`bound_error_envelope_v1` and `utf8_prefix_v1`. After it, a worker of this build cuts the name,
the message, and the stack of a failure envelope to 1,024, 16,384, and 65,536 UTF-8 bytes, and
fails a task without a retry when a checkpoint value is too large to store. It replaces no function
body and changes no stored data, and it raises the floor from 98 to 99. Migration 0099 produces
version 98. It adds the nullable `operator_audit` column to
`retention_policy` and `maintenance_policy`, the audited functions `override_retention_policy_v2`,
`revert_retention_policy_v2`, `override_maintenance_policy_v2`, and `revert_maintenance_policy_v2`,
and three helper functions. It replaces the bodies of the six released policy writers and of
`dashboard_tasks_v1`, `dashboard_events_v1`, `dashboard_event_detail_v1`,
`dashboard_task_detail_v1`, and `dashboard_settings_v1`. After it, each settings change of the
dashboard keeps its actor and reason, a host can withhold error stacks, and each record of the
event feed opens its detail. It raises the floor from 97 to 98 and rewrites no rows. Migration 0098 produces
version 97. It adds `schedule_wait_v2`, `send_signal_v2`, and `create_children_v2`, and it replaces
the body of `get_task_group_v1`. It adds no column and rewrites no row. It raises the floor from 76
to 97. Migration 0097 produces
version 96. It adds the table `terminal_prune_position`, the nullable column
`task_outcome.held_until`, and thirteen internal functions, and replaces
the bodies of `queue_health_v1`, `evaluate_queue_health_v1`, `prune_full_terminal_tasks_internal_v1`,
`prune_fast_terminal_tasks_internal_v1`, `prune_terminal_storage_v1`,
`prune_released_dependencies_v1`, `retain_history_v1`,
`sync_retention_policy_v1`, `override_retention_policy_v1`, `prune_enqueue_idempotency_v1`,
`rollup_stats_v1`, `dashboard_retention_preview_v1`,
`enqueue_batch_v1`, `purge_queue_internal_v1`, `prune_schedule_occurrences_v1`, and
`maintain_task_groups_v1`. After it, terminal cleanup locks only rows
that it can delete, in bounded slices, and queue health counts only rows that cleanup can delete or
is late to release. Each retention window is a fixed number of hours. Health reports
`maintenance-failing` and `schedule-failing`. It rewrites no row and does not raise the floor. Migration 0096 produces
version 95. It adds two nullable columns to `cold_export_dataset` and
`cold_export_frontier_margin_ms_v1`. It replaces the bodies of `claim_cold_export_segment_v1`,
`send_signal_v1`, `complete_human_wait_v1`, `record_batch_event_v1`, `rollup_stats_v1`, and
`retain_history_v1`. After it, cold export waits for the transactions that can still write into a
day. The statistics catch-up keeps the minute rows that the hour tier needs. A held history
retention pass stays due. It fences each exporting cold export segment, so an exporter that holds
one when the migration runs exports the day again. Stop each cold exporter and let its uploads
finish before the migration, as for migration 0052. It does not raise the floor. Migration 0095, which
produces version 94, adds three nullable columns to `schedule_definition` and replaces the bodies of
`fire_due_schedules_v2`, `sync_schedule_definitions_internal_v1`, `cron_occurrences_v1`,
`dashboard_schedule_definition_v1`, and `dashboard_cron_v1`. After it, a schedule that fails in a
schedule pass records its error and does not stop the other schedules. It does not raise the floor
and rewrites no rows. Migration 0094, which
produces version 93, replaces the bodies of `purge_queue_internal_v1`, `lock_queue_tiers_v1`,
`set_queue_tier_v1`, `enqueue_batch_v1`, `enqueue_debounce_v1`, `sync_schedule_definitions_internal_v1`,
`add_task_group_members_v1`, `claim_policy_batch_v1`, and `claim_one_v1`. After it, a
queue purge removes only the tasks that it locked, and an enqueue refuses a queue name above 256
UTF-8 bytes. It does not raise the floor and changes no rows. Migration 0093, which
produces version 92, replaces the bodies of `enqueue_batch_v1`, `enqueue_debounce_v1`,
`lock_enqueue_prerequisites_internal_v1`, and `prune_enqueue_idempotency_v1`. After it, a debounce request decides with one clock value, and
maintenance keeps the key of a pending debounced task. It does not raise the floor and changes no
rows. Migration 0092, which
produces version 91, replaces `dashboard_task_estimate_v1` and the body of
`dashboard_task_counts_v1`. After it, the task estimate follows the current size of the task table.
It does not raise the floor and changes no rows. Migration 0091, which
produces version 90, replaces `dashboard_task_detail_v1`. After it, the task detail returns the task
group of a member task. It does not raise the floor and changes no rows. Migration 0090, which
produces version 89, replaces the body of `fast_recover_expired_v1`. It does not raise the floor
and changes no rows. Migration 0089, which
produces version 88, replaces the bodies of `recover_expired_v1`, `dashboard_cron_v1`,
`prune_worker_registry_v1`, and `create_history_day_v1`. It does not raise the floor and changes no
rows. Migration 0088, which
produces version 87, replaces `queue_health_v1`. Its row retention lag skips a member of an
unfinished task group, so the demo's open and sealed seed groups no longer report late cleanup. It
does not raise the floor and changes no rows. Migration 0087, which
produces version 86, appends the last skip of a schedule to `dashboard_schedule_definition_v1` and
returns it from `dashboard_cron_v1`. It does not raise the floor and changes no rows. Migration 0086, which
produces version 85, replaces `expire_owned_telemetry_v1`. After it, a fast-tier attempt timeout
that starts another attempt returns its retry state. Thus the TypeScript, Python, Ruby, JVM, and
.NET workers record the retry span and the retry count. It does not raise the floor and changes no rows. Migration 0085, which
produces version 84, replaces `create_history_day_v1`, `retire_history_day_v1`,
`retire_history_partitions_v1`, `prepare_history_partitions_v1`, `fire_schedule_v1`, and
`fire_due_schedules_v2`. After it, one history day has the same advisory lock and partition name
under every session `DateStyle` and `TimeZone`. Two schedules whose namespace or name contains a
colon no longer share an occurrence lock. It also renames a history partition that has the name of
the wrong UTC day. It does not raise the floor and changes no rows. Migration 0084, which
produces version 83, replaces `prune_full_terminal_tasks_internal_v1`, `recover_expired_v1`, and
`tick_v1`. After it, terminal cleanup keeps a task that got a new reference during a batch and
deletes the rest of the batch. A recovery scan that fills its limit no longer spaces the next scan.
It does not raise the floor and changes no stored data. Migration 0083, which
produces version 82, adds three nullable skip-record columns to `schedule_definition` and replaces
`fire_due_schedules_v2`. After it, a `skip` schedule fires every occurrence inside the supported
delay and records the occurrences it skips. It does not raise the floor and changes no stored data.
Migration 0082, which
produces version 81, adds the table `worker_pause_tombstone`. After it, a registry prune keeps the
operator pause of a paused worker instance, and the same instance gets the pause back when it
registers again. It does not raise the floor and changes no stored data. Migration 0081, which
produces version 80, replaces `cron_occurrences_v1`, so a schedule pass resolves only the
wall-clock times near its evaluation window. The results do not change. It does not raise the
floor and changes no stored data. Migration 0080, which
produces version 79, replaces `enqueue_batch_v1` and `enqueue_debounce_v1` and adds two helper
functions. After it, the `runAt` and `deadline` members of an enqueue fingerprint compare as
instants. Thus an exact replay matches from any session `TimeZone`. It does not raise the floor and changes no
stored data. Migration 0079, which
produces version 78, replaces `prepare_history_partitions_v1`, `retire_history_partitions_v1`, and
`run_maintenance_v1`, so partition DDL waits at most 250 ms for each lock, and retention and partition
preparation run last in the maintenance call. It does not
raise the floor and changes no stored data. Migration 0078, which
produces version 77, replaces the functions that raise SQLSTATE P1001 to P1010, so each error
also carries its diagnostic details in HINT. It does not raise the floor and changes no stored
data. Migration 0077, which
produces version 76, adds `deregister_worker_v2`, through which every worker of this build
deregisters, and changes no stored data. Migration 0076, which
produces version 75, adds `dashboard_retention_preview_v1`, through which every dashboard host of
this build reads the retention preview, and changes no stored data. Migration 0075, which
produces version 74, replaces `enqueue_throttle_v1` and `enqueue_many_v1`, so throttle works on a
fast-tier queue. It does not raise the floor and changes no stored data. Migration 0074, which
produces version 73, adds `heartbeat_v2` and changes no stored data. Migration 0073, which
produces version 72, adds `heartbeat_many_v2`, through which every worker of this build renews
leases, and changes no stored data. Version 69 fences a task
group member add. Migration 0072, which
produces version 71, replaces `purge_queue_internal_v1` again, so a purge cancels, not deletes, a
task that a dependent outside the purge waits for. It does not raise the floor and changes no stored
data. Migration 0071, which
produces version 70, replaces `purge_queue_internal_v1`, so a purge locks its tasks in identity
order. It does not raise the floor and changes no stored data. Migration 0070, which
produces version 69, is a non-transactional step. It builds `task_group_state_created_idx` with
`CREATE INDEX CONCURRENTLY`, so writes to `workhorse.task_group` continue during the build, and it
replaces `add_task_group_members_v1` and `dashboard_task_groups_v1`. It changes no stored data. If
the step fails part-way, drop the invalid index it can leave before the rerun, as
[Non-transactional steps](../../docs/schema-lifecycle.md#non-transactional-steps) describes. Migration 0069, which produces version 68, adds a nullable column to
`workhorse.task_checkpoint` without a table scan and replaces the checkpoint save functions. It
changes no stored data. Migration 0068, which produces version 67, only adds
`list_newest_task_group_events_v1` and changes no stored data. Migration 0067, which produces version 66, locks `workhorse.task_group` in
`EXCLUSIVE` mode while it moves the group counts into counter shards. A task group change waits for
that lock, and a member outcome that started before the migration and continues after it rolls
back. The migration
baseline is the `0.2.0` clean install, and the schema step refuses a
database below it: the `0.1.x` line had no production install and is not carried forward
([ADR 0073](../../docs/decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)). A
database below the baseline reaches it with Workhorse `0.2.1` first. The baseline includes custom
event date-time ranges, event worker/search filters, task detail tags and human-decision metadata,
and task enqueue modes.
Runtime processes validate compatibility and never install or migrate the schema at startup.

If the deployment runs cold exporters, the step to version 51 needs a short exporter outage. Stop
every exporter and let each finish its object and manifest uploads, keep cold export enabled, run
the schema step, and restart the exporters after it commits. Migration 0052 repairs the export
ledger but cannot stop an upload already in flight; the
[cold export guide](../../docs/guides/335-cold-export.md#a-day-is-a-utc-day) explains the repair and
its warnings. A deployment that never enabled cold export needs no extra step.
