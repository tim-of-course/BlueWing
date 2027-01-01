# Running the hosted pilot

Read [the product guide](../docs/cloud-pilot.md) for the deployment URL, limits, agent workflow and benchmark methodology. The default desktop and Vite builds still use local files or IndexedDB. The hosted build sets `VITE_BLUEWING_CLOUD=1` and uses the same estimator UI.

## Install and build

Use Bun 1.3.14, Node from [the pin](../.node-version) and npm. The Worker packages have a separate lockfile. The downloadable device package and Linux renderer use the same npm lockfile and bundled TypeScript engine. Keep the root Solid pins unchanged.

```sh
bun install --frozen-lockfile
cd cloud
bun install --frozen-lockfile
cd renderer
npm ci
cd ../..
node cloud/scripts/build.mjs
```

The script builds the renderer and invokes the [guarded browser build](../README.md#verify). The publishable directory is `cloud/build/site`. It contains the hosted UI, response headers and helper zip. Keep owner keys, D1 bootstrap SQL and local Wrangler state outside it. Build again after modifying client or engine code. A Worker-only change can use the existing site.

## Terminal AI

Apply every D1 migration, through 0012, before deploying the updated Worker. See [Terminal AI setup, permissions and packaging](../docs/terminal-ai.md) for the provider-independent CLI. The hosted build serves the Node file and the plan uploader that agents run. Native executables are separate release artifacts.

## Connect T3 and other stdio clients

The [stdio adapter](scripts/mcp-stdio.mjs) uses the same MCP SDK as the pilot. It forwards requests to Bluewing over HTTPS. It starts no listener, renderer or model. A running device helper for the same Bluewing member and project can still supply compute.

1. Under **Settings → Agents → Create a connection key**, issue a **Propose changes** key. It covers every project in the organization. Keep the organization login key out of MCP.
2. Store a JSON object with the fields `url` (the full HTTPS endpoint ending in `/mcp`) and `token` (the connection key without the Bearer prefix) in a private, user-only file outside the checkout. This file contains the raw key.
3. From the repository root, run `bun build cloud/scripts/mcp-stdio.mjs --target=node --outfile=tmp/bluewing-t3-stdio.mjs`. Copy the bundle to a stable folder outside the worktree.
4. In T3, add a command MCP server named `bluewing` for the intended project. Use the absolute path to Node as the command. Pass the absolute bundle and JSON paths as two arguments. Every new thread in that T3 project can use this grant.
5. Open a new thread and ask it to call `project_list`, check its scope, and inspect a small plan region. Use **Settings → Agents → Review agent drafts** to check an agent's proposal before applying it.

Revoke the key in **Settings → Agents → Active connections** to stop access. Rotate it by replacing the private file and starting a fresh thread. Each adapter reads its configuration once at startup. For local development only, an HTTP loopback endpoint is also supported.

Run `node cloud/tests/stdio.mjs` against a test deployment to verify tool discovery, a concurrent image and project request, proposal permissions and revocation. An optional argument selects a compiled bundle. This check creates a QA project.

## Run against local storage

Start at the repo root. Initialize D1 once. Keep generated login files private. For local Wrangler, the directory and database name must match the ones used at provisioning.

```sh
cd cloud
bun x --no-install wrangler d1 migrations apply bluewing-pilot-directory --local
cd ..
node cloud/scripts/owner.mjs
node cloud/scripts/owner.mjs --peer
```

Run these two processes in separate terminals, both starting at the repo root.

```sh
node cloud/renderer/build/server.mjs
```

```sh
cd cloud
bun x --no-install wrangler dev --local --port 8797 --inspector-port 0 --var LOCAL_RENDERER:http://127.0.0.1:8080
```

Open `http://127.0.0.1:8797`. The local fixture owner uses `output/local-owner.txt` and the second test organization uses `output/local-peer.txt`. Do not bind the development renderer to the LAN. The hosted container is reached only through a private binding. It requests bounded PDF ranges over its job socket and starts with Internet access disabled.

## Verify

On this Windows pilot, the installed Bun 1.4.4 ran the guarded suites. The pinned Bun 1.3.14 passed the static checks, ledger and sign-in tests and 433 core tests outside the branch suite. This version lacked the Node timer mock used by the desktop branch test, and several resource guard self-tests failed with that runtime. All 17 branch tests passed on the pinned Node 22.22.3 after bundling with `bun build tests/core/branches.test.ts --target=node --outfile=tmp/branches.mjs` and running `node --test tmp/branches.mjs`. Keep the guard enabled.

Run these commands at the root. Use the [repository resource guard](../README.md#verify). When other checkouts share this machine, set `BLUEWING_HEAVY_WAIT_SECONDS=120`. Browser tests use one worker. For native tests, run the normal `bun run build` first so Tauri can find `dist`.

```sh
bun run check
bun run test:tooling
bun run test:core
bun run test:platform
bun x --no-install tsc --noEmit -p cloud
bun x --no-install tsc --noEmit -p cloud/client
bun x --no-install tsc --noEmit -p cloud/cli
bun x --no-install tsc --noEmit -p cloud/renderer
bun test cloud/tests/ledger.test.mjs cloud/tests/directory-plans.test.mjs cloud/tests/sign-in.test.mjs cloud/tests/identity.test.mjs cloud/tests/skills.test.mjs cloud/tests/trash.test.mjs cloud/tests/renderer-busy.test.mjs cloud/tests/pdf-index.test.mjs cloud/tests/estimate-changes.test.mjs cloud/tests/kept-quantities.test.mjs cloud/tests/command-guide.test.mjs cloud/tests/devices.test.mjs cloud/tests/waits.test.mjs cloud/tests/live-edits.test.mjs cloud/tests/review-check.test.mjs cloud/tests/work-area.test.mjs cloud/tests/storage-totals.test.mjs cloud/tests/hidden-tabs.test.mjs cloud/tests/uploads.test.mjs cloud/tests/handoffs.test.mjs
node --test cloud/renderer/test.mjs cloud/renderer/pool.test.mjs cloud/renderer/heartbeat.test.mjs cloud/scripts/rates.test.mjs
bun run test:cloud
```

`estimate-changes` compares cloud estimates with a fresh calculation over random edits. The project's object sends the renderer a random name for the saved revision and the edits since recent ones, and the renderer steps from a revision it still holds. After any miss, the Worker sends the whole project as before, and only an answer is charged. Names of the latest 16 revisions are saved in one `model-names` row, which adds one row write to each edit. Earlier releases ignore the row. A stepped revision keeps the finished quantities of every takeoff that `untouchedTakeoffs` finds unedited. If a calculation starts to read another part of the project, compare that part there. `kept-quantities` fails until you do.

Run `bun test cloud/tests/write-checks.test.mjs` for permission checks shared by waiting claims, and `bun test cloud/tests/previews.test.mjs` for shared page previews. These 640-pixel images sit under `.pdf.preview/` beside a PDF over 4 MiB, with the same access rules. Only the web editor reads them, and they can be deleted at any time.

With the two local processes running, use `node cloud/tests/NAME.mjs` for the following integration checks. Each creates synthetic data. For a remote test, set `BLUEWING_URL` to the pilot's HTTPS origin and provision the separate QA users described below. Run sequentially to avoid tripping sign-in protection. These tests write projects, consume storage and can incur charges. Keep QA separate from customer organizations. Run `allowance`, `check`, `policy`, the hosted browser suite, `transfers`, `reuse` and `copies` without other writers in that organization because they temporarily change the QA cloud limit or check exact storage deltas. Restore the previous daily allowance after an interrupted test.

| Name                                    | Coverage                                                                                                                                                                                                                                                                                                       |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                                 | Run the helper with `--check` against an empty project and again after importing a PDF. Assert the revision and cloud job counter are unchanged. Run alone.                                                                                                                                                    |
| `survey`                                | Check a numbered grid against four independent lossless crops, all affine transforms, JPEG titles, a mixed-PDF rejection and a 16-region loopback call.                                                                                                                                                        |
| `paired`                                | Compare 12 assignments with separate requests, paired reads, and a final batch at handoff. Add `--cloud` for server rendering, `--reverse` to run the fewest calls first.                                                                                                                                      |
| `finish`                                | Retry concurrent final batches. Check assignment ownership, revision, attempt, failed saves, overlap warnings, scale changes and proposal-only approvals.                                                                                                                                                      |
| `profiles`                              | Discover task-specific MCP tools on the public and loopback endpoints. Check project binding and the handoff from a coordinator to a tracer.                                                                                                                                                                   |
| `codex`                                 | Optional installed Codex client test. Runs [App Server](https://developers.openai.com/codex/app-server/) in a temporary home with a QA proposal key, calls tools without a model turn, and checks the PNG, draft replay and live state. Add `--loopback` for the shared local helper. Tested with CLI 0.179.0. |
| `proposals`                             | Proposal-only tool visibility, scoped drafts, approval on pinned revisions and review checks, queue state, discard, duplicates and replay. Use `node cloud/tests/auth.mjs --draft` to verify this permission on OAuth too.                                                                                     |
| `pool`                                  | Four concurrent cold crops on one helper must fetch one source. A fifth client must reuse a crop remotely. Verify sheet and overlay separation. Pass `--baseline` to measure a previous release.                                                                                                               |
| `original`                              | Verify multipart digests, a local file, a wrong same-size file, both agent routes and a project copy.                                                                                                                                                                                                          |
| `policy`                                | Restrict a single key to devices and cached results. Check the counter, two transports, assignment retention, explicit cloud requests and continued edits. Run alone.                                                                                                                                          |
| `allowance`                             | Owner-only changes, race for the last cloud slot, identical request coalescing, continued edits and device compute at zero                                                                                                                                                                                     |
| `burst`                                 | Guarded cloud pool test. Run `bun scripts/heavy.ts -- node cloud/tests/burst.mjs` in an otherwise idle QA organization. From 40 concurrent crop calls and 32 more repeats, only 32 distinct jobs should use the daily allowance. Then 100 different images at once must all succeed.                           |
| `scan`                                  | PNG and JPEG output, shared transforms, cache isolation and inspection on noisy synthetic paper                                                                                                                                                                                                                |
| `large-project`                         | Agents, a person and a helper on a made-up project that runs on the project server. Set `BLUEWING_TRACES=61000` and `BLUEWING_AGENTS=6` for about 50 MB.                                                                                                                                                       |
| `uploads`                               | The CLI uploads PDFs and starts projects. Checks saved bytes, sheet order, repeats, lost replies, isolation, pause and denied access.                                                                                                                                                                          |
| `smoke`, `large`                        | Authenticated project, plan details, estimates, 3D, multipart source, crop and cache paths                                                                                                                                                                                                                     |
| `leases`                                | Four simultaneous standby clients compete for a stopped worker's lease. Verify the final save, a single winner, renewal, retained ordinary assignments and stale attempt fencing. Then a client leaves while it waits. It must be given nothing, and the next worker must wake.                                |
| `queue`                                 | Six clients drain 24 assignments. Check claim retries, blocked and stopped workers, stale saves, completion, discard, privacy and replay. The same clients then wait for later tasks and each wake once.                                                                                                       |
| `capacity`                              | Use `bun scripts/heavy.ts -- node cloud/tests/capacity.mjs` for this check. Fill 100 drafts on a 3,000-record project and use 16 clients on one helper. Verify ticket pages, exact membership, a concurrent rename, rejection at capacity and submission retries.                                              |
| `batch`                                 | Compare response sizes for 32 grid cells, wait for 33 decisions with one call, page ready or blocked tickets, and verify proposal-only isolation.                                                                                                                                                              |
| `member-delta`                          | Reversible compact group membership, old readers, private helper and loopback catch-up. Run `prepare` before a restart and `verify` after it. Pass `--legacy` with an older `BLUEWING_TEST_DEVICE`.                                                                                                            |
| `regions`                               | Grid and manual assignments. Verify seam ownership, margins, stale observations, queue reuse and membership changes.                                                                                                                                                                                           |
| `handoff`                               | Force a cached model eviction. Check full retry size and rejection when the live revision advances.                                                                                                                                                                                                            |
| `reuse`                                 | Private same-organization source reuse, changed bytes, incomplete imports, source access through copies, overlay isolation and quota. Runs in both QA organizations.                                                                                                                                           |
| `copies`                                | Independent project copies, pinned historical recovery, immutable source sharing, scoped access and pagination                                                                                                                                                                                                 |
| `storage`                               | Accounted bytes for uploads, attachment and original storage, linked savings and stopped imports. Verifies access after a member is removed. Run alone on a QA organization.                                                                                                                                   |
| `transfers`                             | Quota reservations, failed import cleanup, ownership checks and protection of published sources                                                                                                                                                                                                                |
| `upload-links`                          | One connection creates a project, uploads PDFs, previews and saves edits from a file, stores a handoff document, and imports a `.bluewing` file with the downloaded uploader. Checks repeats, what a link can reach, and revocation.                                                                           |
| `trash`                                 | Local server only. Trash ends every access, recovery is exact, and permanent deletion keeps a shared PDF until its last project is gone. It backdates its own projects and runs the hourly job.                                                                                                                |
| `shift`                                 | Twelve MCP clients inspect and trace a synthetic plan, lose the personal helper for four rounds, verify quantities, then review and merge. Run with `bun scripts/heavy.ts -- node cloud/tests/shift.mjs`.                                                                                                      |
| `device`, `bridge`, `team`              | Outbound compute, loopback MCP, multiple agents, team isolation and fallback                                                                                                                                                                                                                                   |
| `auth`, `tenant`                        | OAuth, consent, permission checks, cross-organization isolation and revocation                                                                                                                                                                                                                                 |
| `parallel`, `dependencies`, `sustained` | Pinned concurrent workspaces, conflicts, receipts, merge timing and modeled quantities                                                                                                                                                                                                                         |
| `wingman`, `watch`                      | Private messages and images, pause, long waits, revocation and paginated changes                                                                                                                                                                                                                               |
| `wake prepare` and `wake verify`        | Run `node cloud/tests/wake.mjs prepare`, restart Wrangler or deploy the next version, then `node cloud/tests/wake.mjs verify`. Tests recovery across checkpoints, a claimed assignment and a pending task.                                                                                                     |

To test the actual distribution, download `/bluewing-device.zip`, compare its hash to the matching file in `cloud/build/site`, extract to a fresh directory and follow `README.md` there to install the dependencies. Set `BLUEWING_TEST_DEVICE` to the absolute path of the extracted `build/device.mjs` for `capacity`, `check`, `device`, `bridge`, `team` or `shift`. Keep any credential files out of that directory.

For the three-route comparison set `BLUEWING_SHIFT_ROUTE` to `loopback`, `device` or `cloud` for each guarded run of `shift`. The default `outage` scenario stops and reconnects the helper. Include at least 135 seconds after the cloud run in the usage window to capture the idle tail.

For the large modeled run set `BLUEWING_LENGTH=484`, `BLUEWING_AGENTS=12` and `BLUEWING_ROUNDS=3` before `sustained`. Timings include network and startup. Inspect the returned counts, diagnostics and elapsed time together.

For a large sparse-read check, use `bun scripts/heavy.ts -- node cloud/renderer/scale.mjs --index` after building the renderer. Omit `--index` to compare the same reader without hints. Add `--pilot` to upload a **348,822,562-byte** synthetic PDF to the selected QA organization, compare the retrieved directory, run the actual helper and verify cloud pixels. With `--pilot --resume` the last uploaded project for that target is reused. Test only in QA. The pilot smoke test retains its project.

#### Check the Linux renderer memory budget

Build the web assets first. Run from the repository root with Docker Desktop in Linux mode, or Docker Engine on Linux. The image name is local. The check runs the actual two-thread server under a CPU and memory limit with external networking off. It mounts the test script read-only and sends only synthetic data on stdin. The kernel must expose cgroup v2 memory statistics.

```sh
bun scripts/heavy.ts -- docker build -t bluewing-render-check cloud/renderer
bun scripts/heavy.ts -- bun cloud/tests/sizing.mjs
```

The default check uses 3,000 walls and 2,560 MiB. Set `BLUEWING_WALLS=3500` for the intentionally incomplete over-budget case. Set `BLUEWING_SIZING_MIB` to 2048 or 4096 to test the other budgets. Set these per command so they do not affect other tests.

## Keep an independent organization copy

From the repository root use Bun and Python 3.11 or later with SQLite support. Choose a private, encrypted destination outside the checkout. Replace the directory and owner key file paths below. The key goes only to the origin supplied on the command line. Check it before signing in.

```sh
python cloud/scripts/archive.py export "/backup/2026-12-26" --origin https://bluewing-pilot.tjceight.workers.dev --key-file "/private/owner.txt"
python cloud/scripts/archive.py verify "/backup/2026-12-26"
```

The first command creates a **new** directory. Add `--project UUID` once per project for a smaller export. Each saved estimate is a native SQLite `.bluewing` file with its referenced PDFs. The library is saved as `library.json` and each organization skill as a `SKILL.md` file, which **Settings → Skills** can import. The manifest records revisions and SHA-256 digests. Verification is offline. Keep the manifest protected with the files. Checksums detect accidental damage but cannot authenticate an untrusted copy.

The export lists visible projects at start, then takes one saved revision per project. Allow space for all PDF copies, even if several estimates share one source in the cloud. A missing manifest or `.partial` file means the run did not finish. Rerun to a fresh directory. Save regularly and before deployment. Keep older verified exports. This is not an atomic snapshot of the service. Unsaved edits, earlier revisions, workspaces, memberships, keys and messages stay on the service.

Verify a trusted export, then use **Cloud → Projects → Import .bluewing** to restore each estimate as a new project. Spot-check the PDF, scale, quantities and assembly selections. Existing project IDs and agent keys are unchanged. Reconnect agents to the recovered copy if needed.

To compare the shared assembly library, run the following read-only check.

```sh
python cloud/scripts/archive.py restore-library "/backup/2026-12-26" --origin https://bluewing-pilot.tjceight.workers.dev --key-file "/private/owner.txt"
```

To replace the library for the whole organization, first export the current state. Then repeat the check with `--expect-revision N` using the current revision shown. Only the original organization is accepted. The tool saves the previous library alongside the export, writes a new revision if the live revision still matches and reads it back. After a timeout, check the live revision before retrying.

The QA check `node cloud/tests/archive.mjs` saves two tiny estimates and writes the identical shared library at the next revision. Run it separately from other library edits. With `BLUEWING_ARCHIVE_CHECK=1`, `bun run test:cloud` also exercises import of a command-line export in Chromium and a web export in Firefox.

### Compare cold and warm searches

After `scale.mjs --index --pilot` has created a 165-sheet project in the selected QA organization, run `bun scripts/heavy.ts -- node cloud/tests/search-set.mjs`. This creates a temporary synthetic local copy and checks new search terms over loopback, a remote agent with its helper and cloud compute. Add `--network` to skip the file and measure private PDF range downloads. Use `--cold-device` to run the remote helper first. Add `--legacy` if checking an earlier helper without text batching. Run `bun scripts/heavy.ts -- node cloud/tests/mixed.mjs` to check that calculations on a single-slot helper preserve the open large PDF. Use a QA set uploaded with part checksums. A cold cloud run can consume 165 jobs. Run `bun scripts/heavy.ts -- node cloud/renderer/scale.mjs --index --text-first` for a standalone measurement of the ranges PDFium needs to search that entire set.

## Authentication and diagnostics

Run the optional Codex checks separately from the regular browser suite. Registration, consent pages and sign-ins share a limit of 30 requests per minute per address. If the test host reaches it, let the window expire before rerunning the affected cases. Keep Playwright traces, screenshots and automatic error page snapshots off for hosted tests. The latter can include password field values.

The guarded `bun run test:cloud` suite includes a browser OAuth client with a temporary loopback callback. Both Chromium and Firefox submit the real sign-in and consent forms. Avoid manually setting Origin for these requests. The separate `auth.mjs` protocol check rejects null and cross-site origins, switches accounts during approval and tests revocation. Run it with and without `--draft` to exercise both refresh-first and resource-first revocation.

With the Codex CLI installed, set `BLUEWING_CODEX_CHECK=1` for `bun run test:cloud --grep "Codex OAuth"`. For the public pilot also set `BLUEWING_URL`. This exercises the [app server's OAuth login](https://developers.openai.com/codex/app-server/) and its real loopback callback. Codex uses automatic registration on the public service. Against local Wrangler the test selects dynamic registration so it doesn't depend on Wrangler fetching external client metadata. The test uses a temporary home, [file-based credentials](https://developers.openai.com/codex/config-reference/), a fresh QA project and a proposal grant. It starts a new session after consent, verifies a crop and a private save, then revokes the grant. One case allows hosted compute. Another blocks hosted jobs and routes the image through a separate read-only helper. No model key or personal profile is used.

The pilot [logs configuration](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) records explicit console events and turns off per-invocation records. Bluewing reports fixed categories and generated source positions for unexpected errors. It avoids copying exception messages, project labels, tokens and request bodies into those reports. Treat platform metadata and third-party runtime logs as sensitive. Keep observability access separate from tenant accounts.

## Measure usage

With Wrangler authenticated, set `CLOUDFLARE_ACCOUNT_ID` to the account holding this deployment. From the root, run the following, replacing the two UTC timestamps with a test interval up to 24 hours long. The end is exclusive.

```sh
node cloud/scripts/usage.mjs 2026-12-26T09:09:44Z 2026-12-26T09:11:52Z
```

The script reads Cloudflare GraphQL and the Wrangler deployment configuration. It needs access to the renderer and analytics. It aggregates all activity for these resources, including other users. It counts active object namespaces from the invocation data. CPU times for the Worker and Durable Objects are in microseconds. Durable Object duration is in GB-seconds. The renderer estimate covers container CPU, allocated memory and disk. The separate `listRateEquivalentsUsd` fields multiply observed units by [December 2026 rates](../docs/cloud-pilot.md#cost-model). They include the same container components and [Durable Object requests](https://developers.cloudflare.com/durable-objects/platform/pricing/) for RPC, HTTP and alarms, including draft cleanup. Use these to compare workloads on the same pricing plan. There is no invoice total. They omit monthly allowances and billing unit rounding, other account activity outside the window, WebSocket messages, storage capacity, startup, bandwidth, KV and logs. R2 counts only successful listed operations. Null means there was no matching data. Let metrics settle before comparing reports.

For a controlled test, set `BLUEWING_URL` and `BLUEWING_SHIFT_ROUTE` before running `bun scripts/heavy.ts -- node cloud/tests/shift.mjs`. Use `cloud` for server-only, `device` for a two-slot personal helper, `loopback` for the local MCP listener, `auto` for normal routing, or `outage` to force a mid-run disconnect and reconnect. Each run uses a new synthetic project. Keep other traffic quiet, use the same pacing and include at least two minutes after the last render for the idle tail. The default remote run takes about two minutes. Leave room under the 1,200-request per-member, per-minute throttle when running multiple checks locally. The script verifies the final revision and all 2,880 pieces in every mode.

For a longer test of the merge path run `node cloud/tests/endurance.mjs --handoff`. This HTTP client uses the peer QA organization and the hosted renderer. It creates 12 independent drafts per round on one sheet and one shared framing assignment. It reconnects a client, repeats an accepted edit, compares reviewed quantities, replays the submissions, verifies the final member IDs and exercises a timed recovery every 12 rounds. Set `BLUEWING_ROUNDS` to 1–96 (default 3) and `BLUEWING_CADENCE_MS` to the minimum interval between rounds (remote default 20000, minimum 15000). A 96-round public test makes over 6,400 tool calls and can run more than a thousand cloud jobs. Use this only against a QA deployment authorized for that usage. The harness supplies deterministic edits, without model inference.

Add `--finish` to combine the final save, review and handoff on assignments that need no intermediate save or detailed quantity preview. Use `bun scripts/heavy.ts -- node cloud/tests/endurance.mjs --handoff --finish --loopback` to run the same project through one shared local helper. This variant asserts that all twelve crops and both quantities per round were returned directly to the MCP clients. It still performs live authorization and durable writes.

Replace `--loopback` with `--relay` to keep every MCP client on the public endpoint and send compute to the same helper over its outbound connection. Neither device run permits a cloud-render fallback. Append `--measure-device` on either device route to record one CPU and resident memory reading at the end. The harness loads a test-only [Node process probe](tests/device-usage.mjs) in the helper and reads totals over a private child process channel. Divide user plus system CPU milliseconds by elapsed milliseconds to estimate average use of one logical CPU. Peak resident memory includes shared pages. These measurements exclude the MCP callers, the browser, other processes and the AI model. The harness verifies both the reported source of every result and the project's hosted job count. Use the same cadence and count when comparing Cloudflare analytics across runs.

## Deploy or update

The checked-in bindings target the existing pilot. Use a Workers paid account with Containers enabled, authenticated Wrangler, and a working Docker builder. For an independent installation create a new D1 database, KV namespace and **private** R2 bucket. Replace resource names and IDs in `wrangler.jsonc` and the bootstrap script as needed. Keep OAuth metadata and token material on that environment only. Configure R2 lifecycle rules to expire only `derived/` objects after three days and abort incomplete multipart uploads after seven days. Never apply the derived-object expiration to the bucket root. This rule also cleans up temporary PDF directory fragments. The optional final `.pdf.directory` and `.pdf.directory-pages` objects sit beside their original under the same access rules. Keep the static asset isolation headers for the browser's sparse reader.

1. Back up important projects with the `archive.py` from the release that is running, since a newer script can request routes the old Worker lacks. Review migrations. Never reset a live namespace. Preserve the Durable Object class names, binding names and migration tags. Add forward-compatible migrations before a data layout change. Treat active older tabs and durable journals as existing clients.
2. From `cloud`, run `bun x --no-install wrangler d1 migrations apply bluewing-pilot-directory --remote` when there are new migrations. Inspect the target account and database first.
3. From the root run `node cloud/scripts/build.mjs`, then from `cloud` run `bun x --no-install wrangler deploy --minify`. The renderer Dockerfile packages the compiled engine. Do not export `LOCAL_RENDERER` into the deployment. Record the new deployment version and URL.
4. On first setup only, provision the real organization from the root with `node cloud/scripts/owner.mjs --remote`. It creates a single private access key in `output/Bluewing-owner.txt`, storing a hash in D1. Move the key to a password manager. An interrupted bootstrap can use `--resume` with the original SQL and key files. Do not bootstrap a second organization to rotate a lost key. For another company, run `node cloud/scripts/owner.mjs --remote --org "Company name" --email owner@example.com`. It gets its own organization, owner and key file.
5. Provision remote verification identities once with `node cloud/scripts/owner.mjs --remote --qa` and `node cloud/scripts/owner.mjs --remote --peer`. These use `output/test-owner.txt` and `output/test-peer.txt`. Keep the owner and QA key files out of logs and source control. Use `BLUEWING_URL` for remote browser and integration tests. Never point a test at another deployment with these keys.
6. Verify OAuth discovery, an unauthenticated rejection, authenticated live reads, a write and retry, a device job, a cloud render with the tab closed, cross-organization denial and a desktop round trip. Check usage and failures in the Workers dashboard. Roll back incompatible code only when the prior version can read the new state.

### Journal and source compatibility

Before enabling compact group records on a deployment that still runs the original ledger, deploy this version with `--var MEMBERSHIP_JOURNAL:read --var SOURCE_REUSE:read --var WORKSPACE_STORAGE:read`. That release reads both formats, keeps writing full records and can serve both generations of client. Run `node cloud/tests/member-delta.mjs prepare`. Deploy normally to enable compact writes, then run `node cloud/tests/member-delta.mjs verify`. Repeat across another restart to exercise persisted deltas. A reader-only deployment remains safe for rollback. **Avoid any version that predates the decoder once compact writes begin.** Removing the variable or setting it to `read` stops new compact writes without rewriting history.

Migration 0012 adds the home project of a terminal that covers every project. Apply it before deploying this Worker, or pairing fails. The previous Worker refuses these terminals, so reconnect them after a rollback.

Migration 0011 keeps a running storage total for each organization. It and the Worker can be deployed in either order, and the previous Worker keeps exact totals with it too, so rolling back is safe. The storage details in the editor still add up every file, so a different total there is the sign of an error. This statement recounts every organization, repairs wrong totals and returns the ones it changed. No rows means all were right. A new organization with no saved files is also returned once, because its total starts with its first file. It reads every file once, so run it at a quiet time.

```sql
INSERT INTO org_storage
  SELECT o.id,
    (SELECT COALESCE(sum(a.bytes),0) FROM projects p JOIN assets a ON a.project_id=p.id
      WHERE p.org_id=o.id AND +a.ready=1 AND a.source_project_id IS NULL)
    +(SELECT COALESCE(sum(f.bytes),0) FROM projects p JOIN attachments f ON f.project_id=p.id
      WHERE p.org_id=o.id AND f.counted=1)
  FROM organizations o WHERE true
  ON CONFLICT(org_id) DO UPDATE SET bytes=excluded.bytes WHERE bytes<>excluded.bytes
  RETURNING org_id;
```

Migration 0010 adds the project trash. Apply it before deploying this Worker. An hourly trigger erases projects that were trashed 14 days ago. `ready` is 2 for a trashed project and 4 for an erased one. Its empty row keeps the ID from being used again and holds any original that another project links to. An older version hides trashed projects but cannot recover or erase them.

Migration 0006 adds a compute policy to each MCP grant and token. Apply it before deploying this Worker. Existing credentials allow normal routing. Older versions ignore a device-only credential's restriction, so do not roll back to those versions with restricted connections active. A daily allowance of zero can suspend new hosted jobs for the organization during recovery. The `auth --draft` test checks the restricted OAuth grant through refresh.

Migration 0005 adds an optional original asset ID and organization-specific verification key. Apply it before deploying this Worker. Setting `SOURCE_REUSE` to `read` still resolves existing references and writes verified metadata on new originals but disables new links from browser hashes. The normal `verified` setting only links to uploaded originals on a published project. Preserve the canonical object, its directory and the source project while any link exists. Do not downgrade to a build without `source_asset_id` support after creating such links.

The pilot's first compatible rollback version is `197ec853-cadb-4c6c-a29b-b342ccad63e8`. Later deployments must retain readers for all three formats. `WORKSPACE_STORAGE=pinned` writes a reference to revision zero of a draft as the parent project revision number. Each draft keeps its own subsequent edits and checkpoints. A cold read must load that exact parent revision. Preserve the parent journal. With `read`, new workspaces instead store a full starting snapshot. To verify both, run `node cloud/tests/wake.mjs prepare` before upgrading and `node cloud/tests/wake.mjs verify` afterward. Retry with `node cloud/tests/wake.mjs receipt` once closed draft cleanup has had at least one minute to run.

A newly inspected pinned draft can be discarded or evicted without a draft database write. Until its first change, the project's accepted assignment supplies its base. The first edit records its base, change, revision and receipt atomically. The live activity log records the submitted merge. Each draft's own changes remain queryable until it closes. A project may keep one serialized base of up to two million characters in memory to serve parallel readers. For a larger project it keeps the parsed base instead, until the project itself is loaded. Its journal remains authoritative.

## Email sign-in

In **Settings → Team**, choose **Add member**, enter a display name and choose Viewer or Editor. Enter the member's verified sign-in email or leave the field blank to issue a personal access key. If Bluewing shows a key after you submit, copy it now and share it privately. To link an existing member, find their row under **Team members**, choose **Add email** or **Edit email**, and select **Save email**.

Email sign-in is optional and has two sources. Each only proves an email address. The person also needs an active membership with that email. One email belongs to one membership across all organizations. Bluewing then issues its own 30-day session, so roles, agent connections and removal work as before.

- **WorkOS** signs in members of any organization on its hosted AuthKit page, with whichever methods its environment enables. The page also handles emailed verification codes and two-step login. Create a WorkOS application for Bluewing, add `https://YOUR-HOST/auth/callback` as a redirect URI and `https://YOUR-HOST/api/sign-in/workos` as the sign-in endpoint. WorkOS must report the email as verified.
- **PocketBase** email and password works for a single organization. The PocketBase account must be verified. Bluewing calls only its public sign-in endpoint and holds no PocketBase administrator credentials. It cannot open any other organization.

Apply migrations 0008 and 0009 before deploying the Worker. Then, from `cloud`:

```sh
bun x --no-install wrangler secret put WORKOS_CLIENT_ID
bun x --no-install wrangler secret put WORKOS_API_KEY
bun x --no-install wrangler secret put POCKETBASE_URL
bun x --no-install wrangler secret put POCKETBASE_ORG
```

`POCKETBASE_ORG` is the Bluewing organization ID that PocketBase backs. Set neither PocketBase value on a deployment without one. Enter the owner's own email in **Team** first. Disabling a PocketBase account stops its password, but the person can still use WorkOS or an open session. Remove them in **Team** to end all access. Replacing or clearing a member's email ends the sessions and agent connections they already had, but not an access key an owner issued.

## Recover a member or owner key

This operation requires direct [Cloudflare D1 operator access](https://developers.cloudflare.com/d1/cli-commands/). Verify the person's identity and confirm the organization before changing anything. For a lost owner login, use the Cloudflare dashboard or Wrangler from `cloud` to look up the organization and member IDs without selecting credential data.

```sql
SELECT o.name, o.id AS organization, m.name AS member, m.id, m.role
FROM organizations o JOIN members m ON m.org_id=o.id
WHERE m.disabled=0 ORDER BY o.name,m.name
```

From the root, use the **first command to check** the target. The second command makes the change. Substitute `--local` for a local rehearsal.

```sh
node cloud/scripts/recover.mjs --remote ORGANIZATION_UUID MEMBER_UUID
node cloud/scripts/recover.mjs --remote ORGANIZATION_UUID MEMBER_UUID --rotate
```

The script writes a new private file under `output` before replacing the login digest and expiring the selected person's sessions, OAuth grants, MCP and team keys in [one conditional update](https://developers.cloudflare.com/d1/sql-api/sql-statements/). This includes the owner's integrations if you recover the owner. It does not undo accepted edits, invalidate earlier downloads, stop every in-flight request or review membership changes made with a compromised key. Recheck the member list, review recent changes and revoke any unintended access. The new key lasts one year. Deliver it privately and store it in a password manager. Replace the old key in any export procedure. Recreate just the connections still needed. Keep the identified file if a connection fails mid-operation and check its sign-in before repeating the change. The original bootstrap file is now obsolete.

`node cloud/tests/recover.mjs` checks a new temporary editor account with the configured QA organization. It requires Wrangler access even when testing the hosted Worker. It verifies that a different organization cannot be targeted, the old credentials stop working and the account retains access to the same private draft.

## Data boundaries and operations

- D1 holds the directory, role and connection records, shared library and storage reservations. The capability to edit is checked on writes. Credential modes in `writable` are 0 for read, 1 for live editing and 2 for proposals only. Only 1 can commit live changes. The project object owns revisions and the authoritative journal. The directory's revision is an index and can lag.
- A signed-in user can export the saved estimate with source PDFs. Owners can retrieve a specific revision. Test the exported copy by importing under a new ID. This does not back up every organization record, workspace, private message or OAuth grant. Hosted copies share the canonical source object. Preserve that object while any asset or retained revision references it, including copies of copies.
- Revoke unused agent keys in **Settings → Agents → Active connections**. The pilot has no public registration or self-service owner recovery. An email sign-in only opens a membership an owner already created. Preserve the current private key outside the worktree. Do not post owner keys in chat or place them in a URL.
- A request that times out may have committed. Retry an edit with the exact operation ID and payload. For a conflict, inspect the returned revision and affected records before preparing a new edit. Never clear the journal to resolve a stale edit.
- The rate limits are per location. Keep the renderer pool bounded and check active container time, Durable Object duration, R2 object operations and total stored bytes. Use a new cache version in `src/compute.ts` when changing trusted source rendering semantics. For CPU work placement and per-device trust, see the [device instructions](renderer/README.md).
