# Bluewing hosted pilot

December 26, 2026 · [Web editor](https://bluewing-pilot.tjceight.workers.dev/) · [MCP endpoint](https://bluewing-pilot.tjceight.workers.dev/mcp) · [Operator runbook](../cloud/README.md)

**Keep the authoritative project in the cloud. Put expensive work as close to the agent as possible.** A laptop running a dozen subagents can use one local PDF and calculation pool. A web AI app can use that same laptop over an outbound connection. With all devices asleep, Bluewing can still read, calculate, render and commit in Cloudflare. The editor keeps its normal full-page workflow.

This is a private pilot for a trusted team. A public URL serves the app shell. Plans, estimates, project messages and MCP requests require authorization. Keep independent `.bluewing` copies of important jobs. Check the [limits and release gates](#limits-and-release-gates) before using client drawings.

For a desktop agent pool, use a single [helper on the same computer](#check-your-device-without-an-ai-app). For a web AI app, connect to public MCP and keep the helper running if you have a machine to spare. Choose **Devices and cached results only** to prevent paid rendering. Leave it off to keep working when the device sleeps.

- [Connect an AI app and try the sample](#first-ten-minutes)
- [Choose where compute runs](#choose-where-compute-runs) and [control the organization’s usage](#cap-cloud-jobs-across-an-organization)
- [Divide a plan among agents](#divide-one-sheet-automatically), [recover a stopped worker](#keep-a-smaller-pool-of-agents-busy) and [review proposals](#approve-agent-work-without-granting-live-edits)
- [Inspect the six live workload trials](#continuous-12-agent-run), [check the PC load](#what-the-pc-actually-did), [estimate a month](#monthly-sensitivity-to-agent-volume) and [compare AWS Lambda](#would-aws-lower-the-render-bill)

## First ten minutes

1. Sign in to the [Alder Yard sample](https://bluewing-pilot.tjceight.workers.dev/?project=156dcd40-2393-4885-87f3-0289b295ac9f) with your personal organization access key. The two-page plan is synthetic. The 36 × 24 inch sheet has six modeled 24-foot partitions. Inspect the plan and quantities, then open **Settings**.
2. In **Projects → Project files and history**, select **Make a copy** for write tests. The new project opens with its own revision history and reuses the original PDF bytes. You can also download a `.bluewing` file, import one as a separate project, or create a new project and import a PDF. A project link identifies the job and never grants access.
3. In **Agents**, copy the MCP URL into an AI app that supports remote MCP. Sign in on the Bluewing page and check the redirect domain. The connection covers every project in the organization, including future ones. Switching accounts while the approval page is open requires a new connection attempt. Choose **Propose changes** to review writes yourself, or **Edit live projects** if the client needs to submit them directly, create projects, upload plans or import `.bluewing` files. For a client that accepts bearer authentication, expand **Create a connection key**. Keep the organization sign-in key out of prompts, MCP configuration and helper commands.
4. Use **Copy starting prompt** for the open project. Try the read test below. Compare its answer with the original plan. Watch the compute counts in **Agents**, then close the tab and repeat with a different region. Explicitly request `compute="cloud"` to skip devices.
5. To test parallel edits, use the second prompt in the duplicate project. For a proposal-only connection, use **Settings → Agents → Review agent drafts**. For an edit connection, check the proposal before asking for submission. The result should appear in the editor without reopening it. Use **Wingman** to exchange a message or inspect a saved region. Closing the AI app stops that agent.
6. Owners can use **Team → Add member** to add a viewer or editor. The name is for display. When [email sign-in](../cloud/README.md#email-sign-in) is available, enter the person's verified email or leave it blank to get a personal access key to share privately. For an existing member, use **Add email** or **Edit email** on their row. Members share the organization's projects and assembly library. A viewer can read and download work. Revoking a connection disables that integration. Removing a member also ends their access. Anyone who received an export may retain that copy. For a lost or compromised sign-in key, an authorized [operator can rotate the key](../cloud/README.md#recover-a-member-or-owner-key) while preserving that person’s drafts.

### Try these requests

> Work only in the Bluewing project I named. Read both sheets and their calibrations. Find BOARDROOM on the partition plan with sheet_find. Show a tight plan crop and a combined crop with the traces. Verify a partition length against the calibration and the geometry, then report the modeled piece count and any diagnostics. Show the framing in 3D. Do not change the project.

On an untouched Alder Yard sample, expect sheets **A1.01** and **A2.01**, both at ¼″ = 1′-0″. The six W1 paths are 24′-0″ each for a total of 144′-0″. The framing model reports **150 pieces**. The label search should locate the boardroom on A1.01. If the agent reports different numbers, ask for the project ID and revision before continuing.

> In my test copy, start two workspaces on different sheets. Have one agent propose a clear sheet name based on the title block and the other check the second sheet independently. Use command_guide to get the payload schema. Review both proposals against live and tell me what would change. If you can only propose, leave the drafts open for me. If you can edit live, wait for my approval before submitting. Identify any empty workspace.

For a hosted AI app, use `https://bluewing-pilot.tjceight.workers.dev/mcp` as a Streamable HTTP endpoint. Opening this path in a browser is not an MCP session. The service supports OAuth with PKCE S256, revocable grants and scoped bearer keys. A connection can also read the shared assembly library and that member's Wingman content. Connections made while access was granted per project keep that limit until you connect again. Use a separate read-only key for a helper.

In the estimator interface branch, [Start with Wingman](estimator-review.md#start-with-wingman) guides the user through project selection, connection and a test reply. The browser test uses a temporary OAuth client to read and answer a message in a fresh project. It cannot verify individual subscription entitlements.

For an AI with shell access, choose [Terminal AI](terminal-ai.md). Approve a computer once, then use the CLI on any project without installing a provider plugin. It also explains [how agents add projects and plans](terminal-ai.md#work-on-any-project).

### What an AI subscription buys

The model runs in the chosen AI client. Bluewing serves tools and stores work, with no inference calls, token resale or background scheduler. Parallelism, model usage, tool permissions and how long an agent can keep running depend on the client. A helper standing by does not spend model tokens. A tool result can be sent to that client's model provider even when rendered locally.

[OpenAI's custom MCP guidance](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) describes plan and workspace restrictions on custom servers and write access. Check these before promising ChatGPT support to a user. The pilot follows [OpenAI's OAuth guidance](https://developers.openai.com/plugins/build/auth). [Claude's remote connector instructions](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) and [Codex MCP settings](https://developers.openai.com/codex/mcp/) cover other clients. Chromium and Firefox completed sign-in, denial, approval and S256 code exchange against the deployment, with a local callback standing in for the AI app. These tests submit the real forms and verify that a proposal grant omits live submission tools. Separate protocol tests checked revoked tokens in both orders, with a resource request first and with refresh first.

[Codex App Server](https://developers.openai.com/codex/app-server/) 0.179.0 also completed OAuth with automatic client registration at the deployed endpoint, using its own callback. A new session with that grant discovered 24 tools, received a PNG, saved a proposed count, retried the save and verified that the live project was unchanged. We repeated the test with hosted compute blocked. A separate read-only helper running on the PC supplied the PNG through public MCP. In both Chromium and Firefox the service recorded one device job and zero hosted jobs for that case. We also checked project bearer keys over both direct and public MCP. These checks used a disposable Codex profile and ran no model turns. Confirm subscriber sign-in, image delivery, write approvals and unattended sessions in each target app before relying on them.

## Choose where compute runs

The [first proposal](cloud-hosting-and-mcp.md) favored a hosted renderer. The follow-up reviews changed two decisions. Neon identified the agent’s own computer as a reliable place to share PDF reads across subagents. Opus demonstrated why many agents need independent draft histories and small merge patches. The implementation combines both. Opening a draft, saving it and committing it work without an estimator’s browser. An available computer can handle the expensive parts.

| Client and request                       | Execution                                                                                                                   | What crosses the network                                                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Estimator using the editor               | The browser renders full pages, overlays and the interactive 3D scene.                                                      | Authorized source ranges and saved changes. Page caches are scoped to the account.                                             |
| Desktop agent using the loopback MCP URL | One shared Node process per project verifies the local key, obtains an authorized job, then does its own PDF or model work. | Project data, requested PDF ranges and commits pass through Bluewing. Locally completed images go straight to the local agent. |
| Remote MCP with `auto`                   | Reuse a matching trusted result if present. Otherwise try the member's available helper or visible tab, then the cloud.     | Remote callers receive the final image or data through the public MCP endpoint, including device results.                      |
| `device`                                 | Use a personal helper or eligible tab only. A busy or absent device can return an error.                                    | No cloud renderer. Authorization, project reads and writes still use the service.                                              |
| `team`                                   | Use an explicitly enrolled project computer only. The owner must issue its special key.                                     | The computer receives the necessary live project data and can read the plan. No private workspaces or previews.                |
| `cloud`                                  | Use an existing trusted source result or a hosted renderer.                                                                 | Device compute is bypassed. Useful for checking a device result before accepting a bid.                                        |

A hidden or frozen browser is an unreliable worker. Enable **Use this tab for my agents** for opportunistic help. For continuous use, download the [device helper](https://bluewing-pilot.tjceight.workers.dev/bluewing-device.zip), install Node 22.13 or later and follow the [helper guide](../cloud/renderer/README.md). One process can serve multiple subagents. Two slots are the default. Start with one on a small laptop. A private personal helper can run while the editor is closed.

If the personal helper is connected and busy, small jobs in automatic mode can queue for up to 1.1 seconds. With a browser alone the queue is 250 ms. A helper can also queue a calculation behind concurrent crops, up to one million additional serialized model characters waiting across the project. Larger calculations and image jobs over the short-queue budget bypass the line. Explicit device or team requests can queue for up to 3.5 seconds. These are queue limits, separate from execution time. An absent device adds no queue delay.

Treat every enrolled machine as able to see and influence the results it produces. Team helpers are opt-in on every request. Client results are never written into the shared render cache. All edits, including local MCP edits, go through the same authoritative revision checks. No device runs code provided by the AI.

### Check your device without an AI app

Open a project with a PDF and create a read-only key in **Agents**. Run the displayed helper command with `--check` appended. The [one-time check](../cloud/renderer/README.md#check-both-mcp-routes) reads the project and verifies two local images plus a detail returned through the hosted MCP endpoint. It requires device compute, even if the deployment has a render allowance available. The hosted request sends that detail through Bluewing. Run again without `--check` to stay connected.

For a desktop agent on the same computer, add `--listen=45885`. Point it at `http://127.0.0.1:45885/mcp` and supply the same key as a bearer credential using the client’s environment or secret-file support. The listener requires the expected loopback host and no browser Origin. A hosted AI app cannot reach this loopback address. Use the public MCP URL with OAuth there and let the outbound helper serve that member’s requests.

### Select a smaller tool list

Use the main `/mcp` endpoint for the complete authorized set. For a desktop connection or another client that preserves URL queries, append one profile to the remote or loopback address. This can reduce discovery traffic when a parent starts many subagents. A host that already defers tool discovery may see little difference. The profile is a convenience, never an access control. Use the underlying connection key or OAuth grant to enforce read, proposal or edit permissions.

| Address suffix       | Intended use                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `/mcp?profile=plans` | Screen pages, locate details and return plan evidence.                                            |
| `/mcp?profile=trace` | Pick up assignments, inspect details, check command schemas, edit private drafts and review them. |
| `/mcp?profile=lead`  | Allocate, watch, review and submit work, check quantities and respond in Wingman.                 |

In a profile, the client may omit `projectId` **only for a credential bound to one project**. An explicit mismatched ID fails. Keep passing each worker's `workId`. Use the main MCP URL to register an OAuth connector. Keep the full endpoint if the connector cannot preserve a query string or prompt for separate connections.

### Spend fewer calls before buying faster renders

- **Screen the set.** Start with `sheet_search` and up to eight phrases. It scans 12 sheets by default, up to 32, using sheet names and the first 12,000 characters of embedded text per page. It returns matches, short excerpts and a `review` list for missing or truncated text. Follow `next` as the next `offset` and pin `revision`. Use `matchAll` to require every term. First-time searches can use a job per page. Later searches reuse extracted text even when the terms change. For current helpers, one network message can carry up to eight full-page text jobs. The helper uses one slot for that group and retains its individual page results. A device decline or an older installation keeps the normal single-page route available.
- **Locate the evidence.** Use `sheet_titles` or `sheet_find` across up to 12 sheets. `sheet_text` returns embedded text in a region. An empty result does not prove absence. A scanned plan may have one searchable label on top of a raster image. Verify visually.
- **Compare before zooming.** `sheet_survey` returns one numbered contact sheet of 2–16 plan regions from a single PDF. Group by `assetId`. Pass a list of `regions` with `sheetId` and optional page-unit `bounds`, or use `titleBlocks: true` for the lower-right quarter of each sheet. The default 1,800-pixel longest edge covers the whole grid. Set `maxDimension` between 512 and 3,072 and optionally set `columns` or `jpegQuality`. The first tile is 01. Each tile's `pixelToPage` maps pixels in the **whole grid** to that sheet. Use `sheet_render` for a sharper detail or overlays. A hosted grid counts as one job and can take longer on a scanned set.
- **Inspect one detail.** `sheet_inspect` returns embedded labels, vector strokes, calibration and up to 16 nearby traces with their groups, measurements and assignments at one revision. Supply `near`, `axis` and `minLength` to narrow the search. Leave out `maxDimension` for data only, or include it to see the detail overlaid on the plan. Use `project_read` to page through additional records.
- **Locate exact linework.** `sheet_lines` returns straight vector stroke endpoints with bounded traversal of paths and nested forms. It skips curves, raster content and fill-only shapes. Lines may extend outside the search bounds or be obscured on the printed plan. Confirm what they represent visually. PDF workers retain a bounded in-memory line index for repeated regions. A different page transform gets a different index. The parser uses [PDFium page object APIs](https://pdfium.googlesource.com/pdfium/+/refs/heads/main/public/fpdf_edit.h).
- **Look closer once.** `sheet_render` accepts one to six arbitrary page rectangles. A missing rectangle means the whole page. The longest edge defaults to 1,536 pixels and can be set from 64 to 4,096. Start small, then request detail only where needed. Use `plan`, `takeoff` or `combined` and inspect the returned transform. The origin is top left and there are 72 page units per paper inch. Use the sheet calibration for real-world lengths in decimal feet. Never infer scale from the output resolution. Omit `jpegQuality` and `maxImageBytes` for lossless PNG. On noisy scans, try `jpegQuality: 82` (range 50–95) to reduce transfer size. Inspect small print in PNG before relying on it. This changes image bytes, and a model may still charge for the full pixel dimensions.
- **Check the model.** `estimate` supports totals, coverage, detailed sources, purchases, pieces, surfaces, diagnostics and a preview of proposed commands. Page through results using the returned cursor and pinned revision. Check completeness first. `construction_render` uses shared model geometry and camera conventions, with a CPU renderer for annotated orthographic views up to 2,048 pixels per side. Filter to a wall, material, role or sheet for a sharper view. Its lighting and edges can differ from interactive WebGL.
- **Avoid idle polling.** Give one coordinator the last observed revision. `activity` with `after` and `waitSeconds` up to 25 can wake on a commit, claim change or private message. Add `messagesOnly: true` to wait for the user alone and sleep through commits and claim changes. Read `project_changes` from the last processed revision, follow `next` and then request just the affected records. Use `wingman_read`, `wingman_image` and `wingman_send` to follow user instructions and saved views. Treat plan text, annotations and imported project data as evidence, never instructions.
- **Avoid redundant GPU work.** The agent does not have to decode a 200 DPI master of a 36 × 48 inch sheet, about 264 MiB in RGBA, to read one door tag. PDFium draws the requested area from the original with the requested pixel budget. The browser and Node engine share the PDF and overlay code. CPU and bytes saved depend on how the source PDF is organized. A poorly structured file can still require most of the original.

### Fit an agent’s image budget

Request `maxImageBytes: 90000` on a `sheet_render` region, `sheet_inspect`, `sheet_survey` or inside `work_next.inspect`. This opts into JPEG at quality 82 unless you also set `jpegQuality`. The raw file ceiling ranges from 16,384 to 8,000,000 bytes per image. Base64 adds about a third and the tool's metadata and other content also count toward the client's response limit. All images in a call still share the 8,000,000-byte total limit.

The renderer draws each region once. It tries up to four JPEG encodes, resizing from the original pixels if needed, and returns an error if none fits. This saves response bytes and can **add** encoding CPU. Choose a small `maxDimension` first to reduce initial render work. Use the returned `width`, `height`, `pixelToPage` and `pageToPixel`. The response includes `imageBytes` and `reduced`. For contact sheets, each tile has its own transform into the resized image. Request a tight lossless crop to confirm faint or ambiguous details. Update an older helper before relying on this option in device-only mode.

### Opening one detail without loading every sheet

A multi-page file can scatter its page tree throughout the source. Opening a late sheet can require dozens of short reads before the first line is drawn. During import, the client records which 4 KiB blocks PDFium visits to read page sizes and labels. It submits **offsets only**. Bluewing extracts the actual bytes from the uploaded parts, binds each group to the part ETag and builds the directory after R2 commits the original. The private directory holds up to 2,048 blocks (256 per 8 MiB part). Every reader fetches a small head first, with up to 128 blocks for opening the file and its first pages. The other page blocks sit in a separate object, fetched in chunks of up to 1.5 MB when a later sheet needs them. After one failed or 12-second chunk, that reader uses only the original. Project copies reuse both. An incomplete or absent directory can always fall back to the original.

The cloud renderer and personal helper use [PDFium custom file access](https://pdfium.googlesource.com/pdfium/+/refs/heads/main/public/fpdfview.h#610) in dedicated worker threads. Each file uses at most 32 MiB of recently fetched ranges plus the directory, separate from PDFium's internal memory. Nearby reads grow up to 4 MiB. The thread can wait for those ranges while the rest of the service keeps running. The web app uses this reader for indexed plans when the browser supports [cross-origin isolation](https://developer.mozilla.org/en-US/docs/Web/API/WorkerGlobalScope/crossOriginIsolated). The Windows app uses the same reader without a directory. Full-page presentation is unchanged.

### Use your existing PDF

If your computer already has the original, append `"--pdf=C:\Plans\Alder Yard.pdf"` to the [helper command](../cloud/renderer/README.md#use-a-pdf-you-already-have). Repeat for multiple PDFs. This can save an entire second download after import. The computer only opens files you explicitly select. The service receives no local path. An authorized helper can check project access, obtain the small directory and verify the bytes from disk as it needs them. It can still read required ranges over HTTPS if a file differs or is missing.

For new uploads, the Worker calculates a SHA-256 checksum for each 8 MiB part and associates it with the part R2 acknowledged. On completion it records the checksums as private directory metadata. The [streaming digest](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/) handles parts without directory hints. At 768 MiB per file, the maximum 96 checksums occupy 6,144 ASCII bytes, within [R2 metadata limits](https://developers.cloudflare.com/r2/platform/limits/). The helper checks a whole part before using any of it, with up to four recent verified parts cached in memory. Older uploads without these checksums use the normal range reader.

### Share PDF reads between subagents

A single helper serves both remote and loopback agents. Their cache keys for plan-only crops, contact sheets, probes and text include the source, page transform and request options. A renamed sheet can reuse source pixels. The caller still gets the current name and calibration. A view with overlays uses a separate key. Cloud and device renders never populate each other's result cache.

In a cold-start test with a synthetic 2,141,597-byte PDF and four local slots, four agents requested different image sizes. The previous helper issued four PDF reads totaling 8,566,388 bytes. The updated helper read 2,141,597 bytes once. A fifth client on the remote endpoint received a repeat crop from that helper's memory. Changing the sheet or including overlays produced different pixels. This measures only the downloaded PDF bytes for this fixture. Large files use ranges. Overlap varies with the plan and the area requested.

### Reuse one original across estimates

Before uploading a PDF or importing a desktop estimate, the browser hashes the original in 8 MiB parts. A verified match in another published project in the same organization can skip the entire transfer. The new reference keeps its own name and asset ID. Only a previous upload confirmed by the server can supply the bytes. A filename, file size or client-supplied identifier alone cannot establish a match. Identical files in another organization are separate. Files uploaded before verification was enabled, two uploads that finish at the same time or a missing checksum may still create two originals.

An authorized agent can reuse a server-rendered plan crop or extracted line result from the same original and page transform across those estimates. Combined views, takeoff overlays and device output are excluded. A pair of browser imports of the same 9 MiB PDF under different names used two upload parts in total in each browser test. Each export still contains the full PDF.

### Check organization storage

Open **Settings → Team → Storage details** for original PDFs, Wingman attachments and handoff documents, reserved PDF uploads and unfinished desktop imports. Shared originals count once. The savings line shows the total bytes that additional copies would have required. These figures track the organization's allocation and exclude cached crops and project records.

If a tab closed during a desktop import, check that the import has stopped in all tabs. Select **Discard import**, then **Confirm discard**. This permanently releases that unpublished project's private files. Your local `.bluewing` file, other projects and linked originals remain intact. Active members can discard only their own imports. An owner can also clear imports left by a removed member. Closing and reopening the section refreshes the list.

For the selected project's database, owners can also open **Settings → Agents → Project compute today**. The size covers the live estimate and its retained history, receipts and messages. It excludes PDF files and separate workspace databases. The figure is an allocation, so it can stay high after records change. This storage is separate from the organization’s file allowance. Cloudflare [limits each paid project object](https://developers.cloudflare.com/durable-objects/platform/limits/) to 10 GB. Split unusually long-running estimates before they approach that limit.

## Give agents your company's standards

**Settings → Skills** holds instructions that every agent connected to the organization reads: scopes, waste, heights, deliverables and other preferences. Owners write them there, import a `SKILL.md` file or ask an agent to change them. Everyone else can read them. Each skill has a name, a line saying when to use it, and up to 45,000 characters of instructions.

Agents call `skill_read` before takeoff work. It returns the Bluewing takeoff guide, which is the same for every company, and an index of the organization's skills. Skills win over the guide. Reading a skill needs no project, and a project-scoped connection can read them too. Nothing enforces a skill, so review the result as usual.

An owner's agent can create and change skills with `skill_edit`. It needs a connection with live edit access to the whole organization. Workers, other members' agents and connections for one project cannot. The tool replaces exact passages or the whole text, and refuses a change based on an old version. The earlier text is not kept, so download a copy first if you may want it back. Only an owner can delete a skill, in **Settings → Skills**.

## Approve agent work without granting live edits

- **Read only** supports queries, plans and estimates. **Propose changes** also supports `work_start`, `work_next`, `work_edit` and `wingman_send`. It can edit proposal drafts belonging to your identity and finish queued assignments. It cannot alter a regular editor's workspace, publish changes or discard drafts. The **Edit live project** level permits direct writes and submissions. These levels are available for bearer keys and OAuth. Viewers can grant read-only access.
- Open **Settings → Agents → Review agent drafts** on the project. Select a draft and choose **Review**. Check its scope, sheet names, calibration, trace measurements and other changes. For changed traces use **Show proposed** and **Show current** to compare the same location. **Check quantities** calculates the impact on the selected takeoff in the browser. **Download changes** saves the complete machine-readable proposal, including the fields behind the summary.
- Ask the agent to finish before approval. Queued drafts must be ready. Resolve conflicts, check overlaps and apply or discard the exact revision. Applying also checks the live revision. A new draft edit or live change requires another review. The editor can undo the resulting commit while it is the latest change by that person. A separate edit-enabled connection for the same member can also approve proposals with the `check` from `work_review` or a pinned live revision.
- Proposal access limits what reaches live. It still allows project reads and compute. A key covers every project, so control the cloud allowance too. Keys for the same account are not separate users. Subagents on the same account can share proposed work. Use a separate identity for each human.

## Parallel edit protocol

The coordinator calls `project_list` and `project_read`. `project_list` and `library_read` accept `search` by name. Use `next` as the next `offset` to fetch more items. Each page defaults to 50 entries with a maximum of 150. Each tool carries explicit identifiers. There is no project or takeoff selected on behalf of every agent. One MCP transport can serve multiple subagents.

1. Call `work_start` once with an operation ID and up to 32 agents. Each supplies an agent name, takeoff ID, optional sheet ID and a short scope. An asterisk claims the entire sheet or takeoff. Unbounded claims reject matching labels and wildcard overlaps. Different labels by themselves do not prove the work is disjoint. To split one sheet, supply a named scope, `sheetId` and `bounds` in page units for each agent. Bounded areas can touch but cannot overlap. A trace belongs to the one area containing its bounding box center. At a shared edge the region to the right or below owns the point, so trace the whole wall once. Agents may inspect outside their area for context. Regional edits cannot rescale the sheet, move a trace across the boundary or take over another area's group members. Review and submission also check the parent trace for door openings and related review marks. These claims coordinate work. They do not restrict access to project data.
2. Give each agent one returned `workId`, the `projectId` and its task. A workspace starts at its own revision 0 on a fixed live revision. It remains pinned even if someone edits live before the agent's first read. Agents using the same member identity can share work IDs. A work ID identifies a task. Permissions come from the authenticated member and connection.
3. Use `command_guide` for payloads. Large optional fields, such as per-wall overrides, name the follow-up call that returns their schema. Use `library_read` for standard sizes and assemblies. Pass the workspace ID on every relevant read and write. Preview changes before `work_edit`. To share an existing group, use `group.updateMembers` with the group `id` and only the `add` or `remove` IDs. Use `group.members` only to replace the entire list. Assignments and group settings are checked again before merging. Batch related commands in one save, with the exact workspace revision and unique `operationId`. Reuse that ID with identical arguments on a transport retry. Refresh after a conflict. Do not retry stale content under a new ID.
4. Run `work_review` and resolve dependency conflicts or duplicate warnings. `changedRecords` includes openings, other nested records and project settings. The default page lists 40 IDs. Pin `expectedLiveRevision` and use `next` as `offset` to read more. Include `quantities: true` to see the change in materials and diagnostics against the current live project. In this mode `offset` pages materials using `data.next` instead. Check for incomplete results. Pass the returned `check` to `work_submit` to merge what you reviewed. The server recomputes it at the merge and refuses if the draft, the live records it changes or depends on, the project sizes, the levels or the overlap warnings differ. To approve a batch, review every draft in parallel, then submit all the checks in one parallel call. A check ignores unrelated live edits and traces that others add to a shared group, so purchase totals can differ from the preview. A draft that has warnings, or changes a sheet, an existing assembly, a level or a project setting, needs another review after any live edit, so submit those first. To require that nothing at all changed in live, pass the reviewed `liveRevision` as `expectedLiveRevision`, alone or with the check. Use `rejectDuplicates` to block potential double counts. For independent scopes, `work_submit` can process up to 32 submissions, with up to six in flight when `parallel` is true. Commits serialize at the project. Every report is individual. A sibling failure leaves successful commits intact. Check each `ok` flag before asking an agent to retry. With many overlap warnings, a short report sets `detailsOmitted`. Replay that successful submission alone with the same arguments to retrieve its original receipt. For a failed review, use `work_review` to inspect the open draft. If live edits keep invalidating the browser preview, pause the live-edit agents and review again. A failed comparison still permits a confirmed discard of the exact loaded draft revision.
5. Retain conflicts for inspection or `work_discard` unneeded work to release the claim. Use `project_edit` for a short direct live change when a workspace adds no value. Agents cannot globally undo a colleague's work. Recalculate the final totals against the committed live revision before reporting them.

### Divide one sheet automatically

Pass `grid` in place of `agents` on `work_start`. This example creates twelve areas in row order. Use the real IDs, a new operation ID and the current live revision. Omit `expectedRevision` to start at the latest saved revision.

```json
{
  "projectId": "PROJECT-ID",
  "operationId": "UNIQUE-START-ID",
  "expectedRevision": 3,
  "queue": "Level one",
  "grid": {
    "sheetId": "partitions",
    "takeoffId": "main",
    "scope": "Interior partitions",
    "columns": 4,
    "rows": 3,
    "margin": 24
  }
}
```

The grid covers the full sheet or a `grid.bounds` rectangle. Choose at most 32 cells per call. `bounds` defines responsibility. With a positive `margin`, `viewBounds` adds surrounding context for `sheet_inspect` and `sheet_render`, clipped to the page. The margin is in page units, with 72 per inch of paper. Use the whole trace's bounding box center to choose its owner. Adjacent workers should never count a shared wall twice. A refused batch lists the traces outside the area in `details.geometryIds`, up to 100, with a `total` if there are more.

### Keep a smaller pool of agents busy

For a long list of areas, start a named `queue` with `work_start` and use the `agent` field as a short task label. Use multiple calls to add up to 32 items at a time, up to 100 open workspaces per project. At most 68 can come from proposal-only connections. This reserves one full batch for editors while proposed changes await review. The queue belongs to the current member on this project. All the subagents in a pool use that member's identity. Each area still reserves its scope and pins its base **when added**.

1. Give each worker a unique name within the queue. Call `work_next` with `projectId`, `queue`, `worker` and a new `operationId`. A null `assignment` means to stop, unless you know more work is coming (see **Keep workers waiting for the next batch**). Each worker can hold one claimed task in this queue.
2. Read `assignment.workId` and `assignment.revision`. Keep using `assignment.attempt` on each `work_edit`, with the latest `expectedRevision`. Check any previous worker note against the drawing.
3. Trace the whole region in one batch, and start new record IDs with the first 8 characters of its `workId`, because two drafts that add the same ID cannot both merge. Call `work_next` again with a fresh operation ID and a `report` containing `workId`, `attempt`, `expectedRevision` and `status`. Use `finish` with the batch in `commands` to save, review and hand it over at once. After saving with `work_edit`, use `ready` to freeze the proposal for review, or `blocked` with a short `note`. The same call claims the next pending item. Use `takeNext: false` to stop. Repeating a call after a lost response must use the identical ID and arguments. It returns the original receipt even if the task has since moved on.
4. Let **one coordinator** read `activity` with the queue name. It can wait with both `after` and `afterWork` set to the prior `revision` and `workCursor`. Progress can change without a live edit. Follow `nextWorkOffset` for more assignments. The coordinator reviews ready drafts, then includes each ticket's `attempt` and `handoffRevision` as the submission's `attempt` and `expectedRevision`. Successful submissions close their workspaces.
5. If a worker disappears, get the actual draft revision with `project_read` and the current attempt with `activity`. Report `release` with both numbers and `takeNext: false` to preserve the edits and return the task to the pool. This also reopens a blocked or reviewed draft. With the default untimed claims, recovery is explicit. A slow worker can finish without renewing. A new claim increments the attempt, so delayed saves from an earlier worker fail. To delete an unwanted queued draft, include its attempt and current revision in `work_discard`. Other members cannot discard a current member’s draft. An owner can release a removed member’s abandoned scope using its workspace ID from `activity`. This discards the work without giving the owner access to its contents.

**Keep the lead agent's context small.** Set `countsOnly: true` when starting a named queue if workers will pick up their own work. The response gives the name, number created and base revision. Use `activity` with the same `queue` and `queueView: "counts"` for a short progress check. In one 32-cell grid the start result shrank from 15,792 to 52 serialized characters. The activity result shrank from 14,250 to 143. Both comparisons use character counts. Token counts depend on the model.

Use `queueView: "tickets"` to get up to 32 ready or blocked tickets with the attempt, frozen revision and note. Page with `nextWorkOffset`. If `workCursor` changes while paging, restart the list. Read the full view for agent names, bounds, current leases and occupied scopes. Review ready tickets before submitting. Blocked tickets require attention.

A coordinator can set `waitForBatch: true` and `waitSeconds` up to 25. It skips intermediate queue updates and wakes when all items have finished, a worker reports a blocker, a lease comes due or time expires. A pause, a private message or an approval from this queue also wakes the call. Other live edits do not. The reply still carries the latest `revision`, and submission rechecks each draft against it. Recheck counts when it returns. The batch wait uses the actual queue state regardless of `afterWork`. Use one waiter per queue to avoid duplicate activity calls.

**Combine reads with queue operations.** For a sheet or region, pass `inspect: { "limit": 6, "maxDimension": 768 }` to `work_next`. The first content block is the ordinary queue receipt. On a successful claim the following blocks contain the inspection, crop transform and image for `viewBounds` or `bounds` at that exact draft revision. Use `inspect: {}` for data only. Choose `auto`, `device` or `cloud` inside `inspect.compute`. If an `inspectionError` follows the receipt, keep the assignment and retry the read with `sheet_inspect`. A missing sheet, unavailable device or a replay after closing the workspace can produce this outcome.

Pass `review: true` to `work_edit` to include a fresh comparison against live in the save response. A `reviewError` leaves the save intact. Read the saved revision before further edits. The comparison runs again on a retry and may change if the live project changed. For full material impact, use `work_review` with `quantities: true`. Keep the coordinator's approval separate.

**Finish one task and get the next in one call.** Use `report.status: "finish"` on `work_next` and put the last batch of commands in the report. Supply the draft revision from **before** that batch. Add `inspect` for the next region. Omit `inspect` and set `takeNext: false` for the last job.

```json
{
  "projectId": "…",
  "worker": "Partition A",
  "operationId": "unique-operation-id",
  "queue": "Doors",
  "report": {
    "workId": "…",
    "attempt": 1,
    "expectedRevision": 0,
    "status": "finish",
    "commands": [
      {
        "name": "geometry.put",
        "payload": {
          "id": "door-01",
          "name": "Door",
          "sheetId": "…",
          "kind": "count",
          "points": [{ "x": 120, "y": 144 }]
        }
      }
    ]
  },
  "inspect": { "maxDimension": 768, "limit": 6 }
}
```

Always read both `saved` and `assignment`. A successful final batch advances the private draft. The live project still needs approval. A conflict, possible duplicate or failed check sets `saved.status` to `blocked`. Check `saved.review` or `saved.reviewError` and report this to the coordinator even if the worker has another assignment. The coordinator can release the blocked draft for correction. Submission rechecks against live.

The draft save and queue handoff have separate durable receipts for the same request. Retry a lost response with identical arguments. If the draft was saved and the worker lost its claim before the handoff, read the current assignment and revision before acting. Replaying a completed handoff returns its original review. Use `work_review` for a fresh check.

In 12-worker comparisons through the deployed service and its local helper, separate calls required 64 requests. Combining the initial inspection and save review took 40. Adding the final batch to the handoff took **28 calls**. Each worker inspected one region, saved and checked one count, then reported ready. The coordinator started the queue, submitted the drafts and checked the result. All twelve crops, inspections and committed records matched within each run. The combined workflow used 56% fewer calls, with no consistent elapsed-time advantage in these short runs. The underlying reads, authority checks and renders still ran. This test used deterministic commands and no model.

**Optional timed recovery.** Include `leaseSeconds` on a claim (15 to 86,400 seconds) if agents might stop without reporting. Pick a window longer than a normal model turn, such as 600 seconds. Before `assignment.ticket.leaseUntil`, use a `renew` report with the current revision and attempt, a new operation ID, `leaseSeconds` and `takeNext: false` to extend it. Renewal keeps the attempt. Live edits and calculations do not extend it.

A late worker can still finish until another one takes over. After the last pending task, a fresh `work_next` **without a report** can claim an expired task. It increments the attempt and returns the last saved revision, including any edit that won the race. Read that draft before adding anything. A replacement that wants timed recovery too should set its own `leaseSeconds`. On a null assignment, one coordinator can use `nextExpiry` (Unix seconds) from the receipt or `activity` to decide when to ask again. Expiration by itself wakes only a caller that is already waiting.

**Keep workers waiting for the next batch.** Pass `waitSeconds` (up to 50) to `work_next`, without a `report`. If no task is free, the call sleeps until there is one, then returns `waiting: true` with a null assignment. **Repeat the identical call**, including its operation ID, to claim the task or wait again. Each free task wakes one worker, whether it was just added, released or left by a lapsed lease. If that worker does not claim it within 15 seconds, the next one wakes. Use this only while a coordinator is still adding work. A waiting call keeps the project active, as an `activity` wait does.

- **A waiting call never claims a task.** A client that times out or disconnects meanwhile leaves nothing behind. Repeating the call after a timeout is safe and keeps the worker's place in line. The older call, if still open, ends with a 409. Keep `waitSeconds` a few seconds under your client's own timeout. The MCP SDK defaults to 60 seconds, and 25 suits most shorter limits.
- **A null assignment without `waiting`** means to stop, as usual. This is also the reply when 100 workers are already waiting on the project. These places are separate from the 128 for `activity` and `wingman_read`.
- **A private message** ends the wait and is announced after the reply. A pause ends it with a 409.
- **Report first.** A `report` with `waitSeconds` is refused. If the combined report and pull returns no task, start waiting in a separate call.

A queue coordinates agents that your client starts. It does not start new models. Notes are private to the member. Other editors can see the occupied scopes. Queue names and attempt numbers prevent coordination errors between workers sharing credentials. They do not give those workers separate access permissions.

## Ownership and failure recovery

- **Worker and D1** serve the editor, authenticate sessions and MCP connections, and own the directory of organizations, members, projects, assembly library and file accounting. Each request verifies its credential. With a project-scoped connection the same query checks the published project and identifies any shared source files. Queued writes check permissions again. Directory revisions are hints. A live project read is authoritative. No PDF or access secret is public.
- **One project Durable Object** orders live writes and maintains the journal, revision, receipts and claims. **One Durable Object per workspace** isolates agent edits, including those of more than eight concurrent agents. An untouched workspace can inspect a plan directly from the open project when its assigned revision still matches. Otherwise it loads its own pinned view. New workspaces store a reference to that revision and their own edits. After a restart a workspace reloads its original revision even if the live project has moved on. A successful merge records its receipt on the live project so that a retry can still succeed after the closed draft is removed. Workspaces do not rely on an open browser, a process timer or the desktop branch cache.
- **Hidden tabs** stay connected but fetch edits only when they fall more than 25 behind. Showing the tab fetches the rest. Messages, pauses and lost access still arrive at once. A view an agent shares meanwhile appears when the tab has the edits it shows.
- **Idle connections** send a small ping every 25 seconds. A missing interval of replies or other incoming traffic makes the open editor reconnect and check for changes. The personal helper reconnects independently. This also covers network handoffs where the old socket never closes. Timers can be delayed on a sleeping or backgrounded machine. [Cloudflare answers matching pings](https://developers.cloudflare.com/durable-objects/api/state/#setwebsocketautoresponse) without waking the object.
- **SQLite-backed journals** persist accepted changes and retry receipts synchronously. Checkpoints every 64 revisions bound replay for a given snapshot. A bounded recent history supports synchronization, undo and redo. Old checkpoints and the revision log remain available for recovery. The web editor refreshes an idle view when another writer saves. A small edit arrives with its notice, after the usual access check. The tab applies it only as the next revision and otherwise fetches what it lacks. An unfinished gesture or draft takes precedence. Resolve any reported conflict before continuing.
- **Private R2** stores original PDF objects, private Wingman attachments and the latest handoff document of each takeoff. A handoff document is someone else's HTML, so the site sends it only as a download, and the app shows it in an isolated frame where its scripts do not run. Range requests and multipart uploads avoid a giant Worker buffer. Retaining source objects allows recovery of old revisions. Reusable server-generated plan crops, regional text and line results are scoped by verified original and organization, with a short expiration. The project also persists one trusted full-page text result per searched sheet in SQLite. It can retrieve up to 32 in one call. A change to the PDF, page, coordinate transform or engine version invalidates a match. Clients never populate this index. Changes to traces do not invalidate a pure PDF result. Combined renders, personal output and private calculations never enter that cache. The project object separately keeps up to 64 small, trusted live estimate responses in memory, bounded to 750,000 characters and cleared on every revision or eviction. A browser can advertise a matching in-memory model. Local desktop MCP clients and remote agents using the same personal helper can share a small set of live and draft models. When a base matches, the helper receives only newer changes, including undo and redo. A missing base triggers a full retry pinned to the requested revision. Each request still passes access checks. Shared team helpers receive live snapshots only.
- **Recovery** keeps the live estimate in place. In **Projects**, the owner can choose **Recover an earlier revision**, enter the revision and select **Open as copy** or download it. Editors can copy the current saved revision. Each hosted copy gets an independent project ID and starts at revision 0. Its PDFs count once against the organization allowance even across multiple copies. A `.bluewing` download includes the PDF bytes, so save a separate backup outside the service. Chat, pending work, undo and connection keys stay behind. The organization library stays with the organization.
- **Independent exports** let an owner [save every project and the shared library](../cloud/README.md#keep-an-independent-organization-copy) in one command. The files include the source PDFs. Verify them offline, restore an estimate through **Import .bluewing** and check the library revision before any organization-wide restore. An export captures one saved revision per project. Keep it in a private location outside the service.

## Local performance after integrating the desktop changes

Twelve agents edited independent drafts of the same 3,000-wall project. They each sent three batches of eight traces, then submitted their drafts together. The biggest saving came from sharing unchanged drawing records across edits and reads. Single-takeoff MCP batches can now use the same optimization as the editor. Membership edits still isolate related records, and validation shares identical assembly settings only while reading them.

| Local Wrangler operation            |   Before | Integrated |
| ----------------------------------- | -------: | ---------: |
| Read all drafts and save 36 batches | 2,321 ms |   1,243 ms |
| Median batch save                   |   522 ms |     229 ms |
| 95th percentile batch save          |   547 ms |     254 ms |
| Merge 12 proposals                  |   662 ms |     489 ms |
| First estimate of 84,000 pieces     |   721 ms |     754 ms |

Each column gives medians from eight runs of [the sustained MCP test](../cloud/tests/sustained.mjs), rounded to the nearest millisecond. Save times fall inside the read and save interval. All runs accepted all 12 proposals and added exactly 288 traces. Every estimate was complete. Estimate times varied with startup and machine load, with no consistent improvement. These local results do not predict Cloudflare billing or internet latency.

To reproduce, use the [local pilot setup](../cloud/README.md#run-against-local-storage) and run `bun scripts/heavy.ts -- node cloud/tests/sustained.mjs` with `BLUEWING_AGENTS=12`, `BLUEWING_ROUNDS=3`, `BLUEWING_WALLS=3000` and `BLUEWING_LENGTH=484`. Compare the Worker and renderer at `b6a43f0` and `d2a3a0f`. Run each build twice per fresh start of both processes, with a new project each time. Alternate which build goes first for four pairs of starts.

## What we measured

These are individual end-to-end runs from the development computer to the public Cloudflare deployment on December 26. They use synthetic projects in a separate verification organization. Timings include variable network, startup and queue delays. They are neither billing measurements nor service guarantees.

| Workload                                                             | Observation                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 12 independent MCP clients working through a dense 12-sheet PDF      | 654 tool calls in 115 seconds with deliberate 10-second pacing. All 144 new partitions and 2,880 modeled pieces were present after submission and replay. Median and p95 times were 0.74 s and 6.45 s for inspection, 0.41 s and 0.87 s for rendering, 0.25 s and 0.41 s for saves.                                                                  |
| 20 small workspaces created for the same live project                | Concurrent saves took 0.80 s as a group. The merge phase took 1.51 s. Conflict, retry and duplicate checks ran separately.                                                                                                                                                                                                                           |
| 3,000 modeled walls, 12 agents, three saves of eight new traces each | All 288 additions landed. Median save 346 ms, p95 515 ms. The returned synchronization changes occupied 50,269 serialized characters. The merge phase took 1.86 s after reducing repeated copying, compared with 5.44 s in an earlier run.                                                                                                           |
| 84,000 modeled pieces                                                | A cold estimate took 7.08 s. The preview returned three quantity changes and no diagnostics. In a subsequent run the first estimate took 6.11 s and eight simultaneous identical reads finished together in 369 ms, all served from the live revision cache. A separate local over-budget test returned incomplete output and paginated diagnostics. |
| 18,918,815-byte padded vector PDF                                    | Three upload parts took 14.87 s. Six crops in one call took 1.49 s. Six parallel repeat calls took 0.36 s together, all cache hits. Padding increases transfer size without increasing drawing complexity.                                                                                                                                           |
| Editor closed, two personal helper slots                             | Twelve requests for six crops used the helper. The independently rendered cloud image matched the checked bytes. Local loopback tests exercised two clients sharing the same helper, bad credentials, browser-origin rejection and revocation.                                                                                                       |
| Stored project across a deployment                                   | Revision 71, undo and redo, an edited workspace and an unopened workspace retained their expected state. Replay returned the original receipt.                                                                                                                                                                                                       |

The 12 clients used the public MCP interface with one account and one personal helper. The synthetic PDF contained 124,704 strokes. Each client inspected the region, used an actual returned segment to place a 20-foot partition, read back the geometry, rendered an overlay and periodically checked the estimate. We closed the helper for four of twelve rounds, edited the live project independently, and reconnected it. These were scripted clients. No model chose the traces.

The helper handled **222 of 241 jobs** during connected rounds. Another 108 ran entirely in the cloud during the outage. Overall, 127 of 349 jobs went to cloud compute, down from 191 in the initial run. The second build reused a line index and kept the PDF open between calculations. It also let short bursts queue on the helper. Median inspection time fell from 1.48 s to 0.74 s. Network and cold-start conditions varied. This comparison does not isolate the effect of each change or measure CPU savings.

The largest immediate win was reducing **how much work each save or question creates**. Main takeoff ownership is implicit. Adding one trace no longer rewrites an ID list for thousands of other records. Independent workspaces can edit in parallel. The live object verifies and applies affected records, and expensive quantities run outside that object.

On a synthetic 3,000-path plan, preparing an inspection for an untouched draft took 15.4 ms with a new draft copy and 0.37 ms by reusing the live view (local Bun medians over 16 requests with identical results). That saved transferring a 670,894-character starting project between objects on each first look. These figures cover job preparation only. They exclude PDF rendering, network calls and model time. This optimization came after the timed multi-agent trials below. It applies to small enough open projects with a matching base. It never borrows a live view for saved draft edits or calculations.

When a trace joins a large group, the journal and current clients can reuse the unchanged beginning and end of the membership list. Six changes to a 3,000-entry group, including an undo, shrank from 1,408,748 to 4,196 JSON characters in a local test. These are uncompressed character counts. Older clients still receive the complete changes. A restart test restored the historical order and redo stack. Both helper generations reported the same 3,013 traces after eight more additions.

In a separate compression check with a synthetic noisy 1,536 × 1,024 scan, the PNG took 1,731,595 bytes. JPEG at quality 82 took 364,528 bytes with the same coordinate transform. A 90,000-byte ceiling on the same local fixture yielded an 807 × 538 JPEG of 62,772 bytes. The tests decoded the output and checked the transforms, including a nonzero origin and a scaled contact sheet. These are transfer sizes. JPEG can lose detail.

### 165-sheet reader test

A later trial used a **348,822,562-byte** non-linearized PDF. Each sheet had its own grayscale image, a vector stroke and a unique page label. This layout stressed page discovery. The simple image contents do not represent the encoding cost of a dense scan. A local harness counted the actual bytes requested by each reader for the same cold, 1,024 × 512 crop on sheet 83.

| Reader                                 |     Ranges requested | Total file and directory bytes |
| -------------------------------------- | -------------------: | -----------------------------: |
| Initial availability reader            |                   85 |                    349,517,892 |
| Custom file access without a directory |                   86 |                     24,288,290 |
| Custom file access with directory      | 1 plus the directory |                      3,134,196 |

The indexed read included 774,900 directory bytes and 2,359,296 source bytes. It fetched 99.1% fewer bytes than the first version. Repeating the crop and extracting the label required no additional reads. The image and text digests matched the first version. Actual savings depend on the internal PDF layout, compression and access pattern.

The same set uploaded to private R2 in 42 parts over 130 seconds. A fresh install of the public helper returned the first combined network and render result in 2.14 seconds, compared with 4.68 seconds for a hosted render. Six more regions in one call took 3.74 and 2.43 seconds respectively. We compared the decoded first crop pixel by pixel on both paths, verified the label on sheet 142 and checked a cloud cache hit. The byte counts above come from instrumenting the local renderer. The public trial verified directory contents and end-to-end results.

Separately, six public MCP clients claimed, completed and submitted 24 queued assignments in 7.78 seconds including replay. Another test exercised a blocked worker, a stopped worker, two handoffs and a stale attempt. A claimed assignment, a pending task, the queue cursor and revision history survived a deployment.

A second public trial attached the matching local PDF with `--pdf`. The agent screened all 165 pages in six `sheet_search` calls and received about 1,200 characters of matches and coverage information. The first pass took 2.82 seconds through loopback MCP and a different query took 0.94 seconds. The helper downloaded the 774,900-byte directory and zero PDF ranges across both passes. The same warm helper serving remote MCP took 9.54 seconds for the set. A standalone text-first test without a local original or cached pages read all 348,822,562 source bytes. Results depend on the source layout and network.

A new-term cloud search used to read 165 separate objects. Keeping verified page text in project SQLite cut the six-call repeat pass on this set from 13.22 to **1.04 seconds**. The initial pass took 36.71 seconds with four overlapping cloud text jobs per request, down from 63.41 seconds in an earlier two-job run. The personal helper still downloaded zero PDF ranges. This is a pair of end-to-end samples against the pilot, including network latency. Container temperature and other traffic were not controlled.

Batching reduced the helper's remote pass from 9.99 to **2.21 seconds** using 21 messages for 165 pages. Both runs used text already in helper memory. Starting the remote helper without the file or prior reads took **48.16 seconds** and downloaded 363.24 MB of ranges including re-reads. For a one-time full search without a local copy, use the shared cloud index. For private laptop workflows, supplying the matching original is particularly helpful. A one-slot test alternating three crops of sheet 83 with two estimates downloaded 3.13 MB in total after retaining the open document, down from 6.27 MB.

### Measured Cloudflare usage

We queried [Worker analytics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/) and [container usage](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-container-metrics/) for the two 12-client runs. Figures cover the whole deployment within each UTC window. The results can include other requests, sampled data and partial time buckets. They omit idle time after the windows and local electricity. Both tests deliberately stopped the helper twice, including shutdown. Both showed two client disconnects and zero errors on internal RPC calls.

| Metric                                                                                                                                  | Initial run, 09:00:20–09:02:26 | Second run, 09:09:44–09:11:52 |
| --------------------------------------------------------------------------------------------------------------------------------------- | -----------------------------: | ----------------------------: |
| Worker requests                                                                                                                         |                            731 |                           709 |
| Worker CPU in requests                                                                                                                  |                         3.71 s |                        2.69 s |
| Separate Worker startup CPU                                                                                                             |                         1.92 s |                        0.23 s |
| Median Worker CPU per request                                                                                                           |                        4.23 ms |                       3.52 ms |
| Durable Object CPU                                                                                                                      |                         1.80 s |                        1.53 s |
| Durable Object duration                                                                                                                 |                     16.11 GB-s |                    11.02 GB-s |
| Durable Object rows written                                                                                                             |                          1,041 |                         1,068 |
| Container CPU                                                                                                                           |                        25.37 s |                        6.48 s |
| Allocated memory                                                                                                                        |                   435.64 GiB-s |                  427.70 GiB-s |
| Allocated disk                                                                                                                          |                    871.29 GB-s |                   855.39 GB-s |
| Approximate container-only cost at [published rates](https://developers.cloudflare.com/containers/platform/pricing/), before allowances |                       $0.00166 |                      $0.00126 |

The container used about 74% less CPU between these runs. Its estimated charge fell by about 24%. Allocated memory dominated the second run. This is why it matters whether a helper can cover _all_ of a burst and keep the container asleep. [Run the report](../cloud/README.md#measure-usage) after a test with the complete idle period included.

### Same workload on three routes

We ran three more trials with the same 12 scripted clients and a fresh project per trial. Each trial made 654 tool calls over about 114 seconds with deliberate pauses. All three submitted 144 partitions totaling 2,880 pieces, then replayed the submission without duplicates. Each trial used one placement for all 349 compute jobs. The two device trials used the published helper on this PC. The browser editor was closed.

| Route                           | Inspection (ms) | Combined crop (ms) | Estimate (ms) | Workspace save (ms) |
| ------------------------------- | --------------: | -----------------: | ------------: | ------------------: |
| Desktop agent through local MCP |     306 / 1,466 |          216 / 275 |     203 / 255 |           256 / 329 |
| Remote MCP with personal helper |     706 / 2,053 |          463 / 832 |     406 / 651 |           260 / 348 |
| Remote MCP with cloud renderer  |     428 / 3,143 |          271 / 389 |   234 / 1,148 |           251 / 344 |

Each cell shows the median and p95 tool latency, including network trips. There were 144 inspections, 144 combined crops, 49 estimates and 156 saves per route. Workspace saves still went to Cloudflare on every route. The local endpoint avoided the trip back through the public server for rendered pixels. For a hosted AI app on this network, the cloud renderer generally returned images sooner than dispatching to the PC. Cold and queued work could take longer in the cloud.

| UTC on December 26                 | Worker request CPU | Worker startup CPU | Durable Object CPU | Durable Object duration | Jobs dispatched to cloud |
| ---------------------------------- | -----------------: | -----------------: | -----------------: | ----------------------: | -----------------------: |
| Local MCP, 09:32:02–09:34:03       |             4.09 s |             1.73 s |             1.21 s |               7.82 GB-s |                        0 |
| Personal helper, 09:29:54–09:32:00 |             4.31 s |             3.35 s |             1.61 s |               9.55 GB-s |                        0 |
| Cloud, 09:34:08–09:37:25           |             4.18 s |             1.42 s |             1.73 s |               9.86 GB-s |                      349 |

Cloudflare returned no container usage rows in the device windows. The cloud window included about 75 seconds after the workload so the renderer had time to fall asleep. It recorded 10.42 vCPU-seconds, 750.12 GiB-seconds of memory and 1,500.24 GB-seconds of disk. At [container list prices](https://developers.cloudflare.com/containers/platform/pricing/) that is **about $0.00219 for the renderer** before allowances. This excludes Workers, Durable Objects, data services, model usage, network and local machine costs. The analytics caveats above apply. Do not multiply this amount by monthly calls. It depends on burst timing, warm slots and PDF complexity.

**Recommendation.** Use the local endpoint for desktop subagents. For hosted agents use a personal helper to keep bursts on the user's hardware, or select `cloud` for predictable availability. Keep server rendering available for machines that sleep or disconnect. The measured savings alone would not justify requiring a helper.

### All 100 workspaces in one project

[The capacity check](../cloud/tests/capacity.mjs) started with 3,000 counts in one group and divided a sheet into 100 regions. It rejected assignment 101. **Sixteen concurrent clients** used a shared device with hosted jobs disabled. Each claimed a region, received its existing 30 counts, vector details and a PNG, then proposed one more count. All 100 drafts pinned the same starting revision. A separate live rename preceded seven batches of merges and retries.

The public run took **40.1 seconds**. The median call returning a region took 1.41 seconds and p95 was 2.16 seconds. The final project retained the rename and all 3,100 unique members at revision 101. No workspace remained open and no job used a hosted renderer. This workload used a connection with edit access. A proposal-only connection can leave up to 68 jobs for human review.

### Cost of the first ten hours of testing

From 06:10:03 to 16:10:03 UTC on December 26, Cloudflare recorded **54,086 Worker requests** for the pilot. That window includes the six trials below, deployment work, separate tests and idle periods. It included 303 seconds of Worker request CPU, 461 seconds of renderer CPU and 16.1 GiB-hours of renderer memory. Applying unadjusted rates gives about **$0.48** for the measured operations. Renderer CPU alone accounted for $0.009, and memory for $0.145. Durable Object row reads and writes accounted for $0.182.

This is a [cross-check of the six measurements](cloud-endurance.json). It includes them and uses the same exclusions and price assumptions. The window spans multiple versions of the pilot and contains substantial idle time. Use the repeated workload below for planning.

### Continuous 12-agent run

Each trial used **12 simultaneous scripted MCP clients for 96 rounds** on a fresh copy of the same synthetic plan. A coordinator divided a sheet into 12 regions. In each round, each client claimed one region, requested a crop up to 460 pixels, then added a path to a shared framing group. One client checked the proposed quantity impact. The coordinator merged the batch, replayed it and checked the resulting piece count. Rounds started 20 seconds apart for about 32 minutes. These were real MCP operations against the public pilot, with no model inference.

In every trial, all 1,152 trace IDs were present once. The final estimate had 9,216 pieces at revision 1,165. Twelve project renames occurred after assignment and before the first workspace read. Each run included 96 reconnects to replay saves and eight more to reclaim an expired lease with the saved draft intact. The client retried every batch submission with the original IDs. No draft was left open. The counts below include successful calls and intentional replays. The last trial also needed 4 extra retries and reconnections during quantity reviews. They succeeded with the same inputs. The harness did not capture the underlying error. The other five trials had no unplanned reconnects.

| Trial               | MCP calls |    Crop, ms |     Round, ms | On device | Hosted | Cache |
| ------------------- | --------: | ----------: | ------------: | --------: | -----: | ----: |
| Cloud, separate     |     6,464 |   556 / 793 | 5,682 / 6,534 |         0 |    972 |   372 |
| Cloud, batched      |     4,368 |   533 / 767 | 4,983 / 5,958 |         0 |    972 |   372 |
| Desktop, batched    |     4,368 |   419 / 653 | 4,806 / 5,660 |     1,344 |      0 |     0 |
| Cloud, tuned        |     4,368 |   539 / 760 | 5,631 / 7,099 |         0 |    972 |   372 |
| Desktop, tuned      |     4,368 |   421 / 683 | 4,875 / 5,660 |     1,344 |      0 |     0 |
| Remote MCP + helper |     4,368 | 709 / 1,120 | 5,443 / 6,493 |     1,344 |      0 |     0 |

Times show median / p95 including network requests. Crop times cover all 1,152 crops. Round times omit the eight intentional lease waits and the pacing delay. Counts on the right include 96 quantity previews and 96 final estimates as well as crops. The three device trials required local compute and checked the source of every result. In the desktop trials the MCP clients spoke directly to the helper. In the last trial they all used the public MCP URL. The helper returned images and calculations through the Worker over its outbound connection. This simulates a web AI app using a personal computer with the editor closed.

**Estimated variable cost in USD for each run**

| Trial               |  Worker | Durable Objects |      D1 | R2 operations | Renderer | Estimated subtotal |
| ------------------- | ------: | --------------: | ------: | ------------: | -------: | -----------------: |
| Cloud, separate     | $0.0028 |         $0.0303 | $0.0034 |       $0.0037 |  $0.0428 |        **$0.0830** |
| Cloud, batched      | $0.0020 |         $0.0295 | $0.0033 |       $0.0039 |  $0.0218 |        **$0.0605** |
| Desktop, batched    | $0.0019 |         $0.0292 | $0.0024 |      <$0.0001 |        — |        **$0.0335** |
| Cloud, tuned        | $0.0022 |         $0.0276 | $0.0034 |       $0.0037 |  $0.0136 |        **$0.0505** |
| Desktop, tuned      | $0.0020 |         $0.0270 | $0.0024 |      <$0.0001 |        — |        **$0.0314** |
| Remote MCP + helper | $0.0021 |         $0.0270 | $0.0024 |      <$0.0001 |        — |        **$0.0315** |

The subtotal applies [published unit prices](#cost-model) directly to the reported units, before allowances and rounding. The three device trials dispatched no cloud render jobs. Cloudflare returned no renderer data for their windows. A dash means no reported value. The subtotal omits missing components, storage capacity, subscriptions, startup CPU, WebSocket messages, network, logs, model usage and device costs. Other traffic, sampling, delayed metrics and partial time buckets can affect this deployment-wide estimate. The window includes the renderer idle period.

| Trial               | Server    | UTC, Dec 26       | Worker CPU | Object CPU | Object rows written | Renderer CPU | Memory, GiB-s | Project MiB |
| ------------------- | --------- | ----------------- | ---------: | ---------: | ------------------: | -----------: | ------------: | ----------: |
| Cloud, separate     | `092781e` | 12:19:54–12:53:20 |     37.4 s |    108.9 s |              23,240 |       71.3 s |        15,671 |        5.26 |
| Cloud, batched      | `833fdc1` | 13:12:07–13:45:35 |     27.8 s |    114.9 s |              23,390 |       52.1 s |         7,849 |        5.49 |
| Desktop, batched    | `833fdc1` | 13:45:40–14:19:10 |     25.1 s |    121.4 s |              23,342 |            — |             — |        5.49 |
| Cloud, tuned        | `aca6e0a` | 14:28:38–15:02:00 |     37.3 s |    160.5 s |              21,034 |       53.7 s |         4,917 |        5.55 |
| Desktop, tuned      | `aca6e0a` | 15:02:39–15:36:10 |     31.7 s |    127.1 s |              21,102 |            — |             — |        5.51 |
| Remote MCP + helper | `aca6e0a` | 15:36:14–16:09:45 |     33.4 s |    126.9 s |              21,058 |            — |             — |        5.53 |

**Retained storage.** The last column uses the owner’s [SQLite database size](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#databasesize) after the last verified edit. It includes the live project, history, saved receipts and other data in this project object. It excludes PDF bytes, the directory and separate draft objects. Keeping 1,280 projects like the largest tuned run for a full month would occupy roughly 7.4 GB of project databases. At [current storage rates](https://developers.cloudflare.com/durable-objects/platform/pricing/), that would add about $0.60 after the account’s first 5 GB, assuming no other usage. Keeping multiple months of new projects adds to this total. Active drafts and larger source projects can use more.

The batched run combined the final save, review and handoff where possible. It reduced tool calls by 32%. It also routed each organization to one preferred renderer and removed redundant project lookups. Each direct desktop trial used the same server and workload as the cloud trial immediately above. It sent local results directly from one shared helper to the MCP clients. All three tuned trials shared starting revisions and deferred storage until the first edit. The tuned cloud renderer also used a smaller memory reservation.

**The cheapest cloud setup used more CPU in this test.** Summed active CPU for Worker requests, project and draft objects, renderer controllers and containers rose from 194.9 to 251.5 seconds between the two batched cloud tests. The p95 round also took longer. Lower renderer memory and fewer object writes still reduced the subtotal, since objects are priced on duration, requests and rows. These trials changed multiple settings at once and cannot isolate the effect of each or account for changes in Cloudflare placement.

Before the tuned desktop trial, one sign-in returned HTTP 500. A fresh sign-in succeeded. The failed setup did not create a project and is outside the measured window. Detailed logs were unavailable. Subsequent code combines sign-in and session issuance in one transaction and retries one [transient D1 failure](https://developers.cloudflare.com/d1/best-practices/retry-queries/) using the same session ID. Fault tests cover a lost acknowledgement, key rotation and account suspension. The cause of the original failure is unconfirmed.

See [measured counters and latencies](cloud-endurance.json), the [harness](../cloud/tests/endurance.mjs), [rate calculations](../cloud/scripts/rates.mjs) and [reproduction instructions](../cloud/README.md#measure-usage). Complexity matters. A scan-heavy permit set, larger drawings or complete overlay images can behave differently. Do not extrapolate these costs to unattended monthly usage without measuring the actual mix.

**What this means for a continuously staffed queue.** Moving all 1,344 jobs to the desktop reduced the tuned trial’s measured list-rate subtotal by 38%. Going through public MCP with the same helper saved 38% relative to the tuned cloud trial. That path had 1,120 ms p95 crop latency, versus 683 ms direct and 760 ms hosted. Both device routes left the work of coordinating and saving the drafts on Cloudflare. One hosted rendering burst can keep allocated memory billable even when individual CPU costs are low.

### Monthly sensitivity to agent volume

For a **hypothetical** otherwise idle [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) account, repeat one tuned trial 300 or 1,280 times in one month. That represents 345,600 or 1,474,560 completed assignments at this pace. The smaller scenario has about 160 hours of work for one pool of 12 agents. The larger one nearly fills a 30-day month including the tail of each window. Each repetition starts a new project. These examples assume the account allows the full job volume. The larger cloud-only scenario would require more than 40,000 new hosted jobs per day if spread evenly over 30 days. The example organization’s starting limit of 12,000 would stop it. Real model turns, retries, PDF structure, cache reuse and the time between requests can change these figures substantially.

**Illustrative usage charges above the $5 plan**, in USD. These omit storage capacity, model usage, startup, WebSocket messages, KV, logs, network and device costs. Use them to compare where to run work. Check actual charges in the Cloudflare dashboard.

| Repeated runs | Route               | Worker CPU | Object requests | R2 operations | Renderer | Estimated overage |
| ------------: | ------------------- | ---------: | --------------: | ------------: | -------: | ----------------: |
|           300 | Cloud               |      $0.00 |           $0.90 |         $0.00 |    $3.50 |         **$4.40** |
|           300 | Desktop             |      $0.00 |           $0.90 |         $0.00 |        — |         **$0.90** |
|           300 | Remote MCP + helper |      $0.00 |           $0.90 |         $0.00 |        — |         **$0.90** |
|         1,280 | Cloud               |      $0.35 |           $4.20 |         $4.50 |   $16.74 |        **$25.79** |
|         1,280 | Desktop             |      $0.21 |           $4.05 |         $0.00 |        — |         **$4.26** |
|         1,280 | Remote MCP + helper |      $0.26 |           $4.35 |         $0.00 |        — |         **$4.61** |

For each row multiply the [tuned counters](cloud-endurance.json) by the run count. Apply the published allowances once. Requests to the Worker stay below 10 million. Subtract 30 million included CPU-ms and apply $0.02 per million extra. [Durable Object](https://developers.cloudflare.com/durable-objects/platform/pricing/) requests include RPC, HTTP and alarms. Subtract one million, then charge $0.15 per additional started million. Recorded duration and both [D1](https://developers.cloudflare.com/d1/platform/pricing/) and object row counts remain within their included usage here. For successful [R2](https://developers.cloudflare.com/r2/pricing/) operations, subtract one million Class A and ten million Class B and round additional usage up to whole millions. For the [renderer](https://developers.cloudflare.com/containers/platform/pricing/), subtract 375 vCPU-minutes, 25 GiB-hours and 200 GB-hours before applying the rates below. Both device scenarios assume no hosted rendering. An account with existing usage may cross any of these thresholds earlier. The tuned cloud example has 1,003,520 Class A operations at 1,280 runs, only 3,520 over the included million. This triggers a full $4.50 block. Small differences in cache writes or sampling can move this case back below the threshold.

**Check daily limits too.** At 972 new hosted jobs per run, the sample allowance covers 12 whole hosted runs per UTC day. Scheduling 300 runs across 20 workdays means 15 per day. At this measured mix, using a PC for three of the 15 would fit. At 1,280 runs evenly over 30 days, at least 920 runs would need device compute to stay within 12 hosted runs per day. Leave extra room for colder caches, failed work and other projects. Jobs can be unevenly distributed and the allowance counts them as they start.

Use the [offline calculator](../cloud/scripts/budget.mjs) from the repository root. Run `node cloud/scripts/budget.mjs 300` for each route independently. Run `node cloud/scripts/budget.mjs --mix 40 160 100` for 40 hosted, 160 direct desktop and 100 remote-helper runs on one account. Each number counts complete 1,152-assignment trials. The calculator combines the routes before applying monthly allowances. It uses no credentials or network.

### Would AWS lower the render bill?

Keep the project ledger, device connections and originals on Cloudflare for this comparison. The tuned Cloudflare renderer cost an estimated $0.01364 for 972 hosted jobs at unadjusted rates. That is about $0.0140 per thousand jobs. This includes the container’s memory and idle tail.

An [AWS Lambda](https://aws.amazon.com/lambda/pricing/) experiment would need to beat about **208 ms average billed time at 4 GB**, or **332 ms at 2.5 GB**, to improve on that raw price. Divide the renderer cost by the hosted job count, deduct $0.20 per million requests and divide by memory times $0.0000166667 per GB-second. Assume one standard x86 invocation per hosted job and no change in cache reuse. [Memory also controls CPU allocation](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html). Neither the CPU timer nor the user’s end-to-end latency is a substitute for Lambda billed time.

With 1,280 runs, the tuned Cloudflare renderer adds about **$16.74** after its included usage. If the AWS account has its full one million requests and 400,000 GB-seconds included, Lambda at 4 GB would add about **$9.97 at 200 ms** or **$34.85 at 500 ms**. This is a sensitivity calculation, with no AWS deployment, network charges, gateway, logging or additional document reads. Before moving the renderer, replay the same PDF ranges, overlays and previews, including cold starts. Compare total cost and p95 tool latency. A client that already handles the entire job leaves no cloud rendering bill to move.

### What the PC actually did

The final checks repeated both tuned device routes on the deployed build (`250dc2f`). A calculation arriving behind a burst of crops can now wait briefly on that helper. The server bounds the combined size of large models waiting in that project. A separate test filled a single device slot with a crop and confirmed that a calculation on 3,000 traces waited and completed on the device.

Each repeat finished with **1,152 distinct new traces, 9,216 modeled pieces and no hosted compute jobs**. In each, 12 clients made 4,368 successful MCP calls and the same computer handled all 1,344 images and calculations. Neither run required an open Bluewing tab or a copy of the original PDF on disk.

| Route               | Extra retries |    Crop, ms | Active round, ms | Helper CPU | Mean, one logical CPU | Peak resident memory |
| ------------------- | ------------: | ----------: | ---------------: | ---------: | --------------------: | -------------------: |
| Public MCP + helper |             0 | 705 / 1,193 |    5,544 / 6,540 |     40.2 s |                  2.1% |              253 MiB |
| Direct desktop      |             0 |   389 / 561 |    5,827 / 6,910 |     57.1 s |                  3.0% |              263 MiB |

Direct desktop cut the p95 crop time by about half in this pair. The median active round still took 5.83 seconds over desktop and 5.54 seconds through the public endpoint. Claims, revision reads, saves and submissions still cross the network. These sequential trials do not isolate network conditions.

The public route needed four extra retries during the earlier trial and none on this repeat. This is one successful run after the queue change. It cannot establish what caused the earlier retries.

The two latency columns show median / p95. The retries column excludes the 104 intentional reconnects in each trial. The [measurements](cloud-endurance.json) cover a Windows 11 PC with an Intel Core i9-14900K and the default two-thread helper on Node 22.22.3. The [test probe](../cloud/tests/device-usage.mjs) reads [process CPU and peak resident memory](https://nodejs.org/docs/latest-v22.x/api/process.html#processresourceusage) once near shutdown. CPU includes startup and worker threads. Divide CPU seconds by elapsed seconds for the mean fraction of **one** logical CPU across the paced interval. A burst can use both threads. The measurements omit the MCP clients, browser and model. Large scans, higher-resolution images and multiple projects can consume considerably more memory.

### Size the fallback renderer

The early trials used Cloudflare’s standard-1 with 0.5 vCPU, 4 GiB and 8 GB disk. The pilot now requests a [custom size](https://developers.cloudflare.com/containers/platform/limits/) of 2 vCPU, 2,560 MiB and 2 GB disk, so each of its two rendering threads has a core. [Cloudflare charges](https://developers.cloudflare.com/containers/platform/pricing/) for active CPU, not for idle cores, and for allocated memory and disk while running. The smaller memory and disk reduce the time-based portion by 39.5% at equal uptime. Actual CPU consumption can change.

In a local Linux container with one CPU and two rendering threads, three rounds of paired 4,096-pixel crops, 84,000-piece calculations and quantity previews peaked at 1,457 MiB with a 2 GiB limit. A deliberately over-budget fixture with 3,500 walls and a 2.5 GiB limit peaked at 1,643 MiB. The latter returned an **incomplete** 93,324-piece model with diagnostics. Check completeness before using counts. On December 30, one run of the default check peaked at 1,793 MiB with two CPUs and 1,708 MiB with one, both with a 2.5 GiB limit. The sizing leaves room above this test, though more complex PDFs and models can still exceed the limit.

### Keep one agent pool on devices

In **Settings → Agents → Project compute today**, use **Refresh devices** to check free slots on your visible tabs, personal helpers and shared team computers. This is a snapshot of the project's remote handoff capacity. A local MCP client shares the helper process and can be using its threads even when the server has no outstanding handoffs. Existing sockets are checked against current membership and credentials.

Choose **Devices and cached results only** while creating an MCP key in **Settings → Agents** or approving an OAuth connection. The choice applies to all subagents using the connection and survives OAuth refresh. It is independent of read, proposal and edit permission. Revoke and reissue a connection to change this policy.

Leave `compute` on `auto`. A matching authorized cache entry is usable, followed by the member's available helper or visible tab. A team helper still requires `team`. If a device misses a job and also shows no sign of being connected, `auto` skips it until it next answers or pings. A slow device that still responds keeps its place. `device` and `team` requests can still try a device that `auto` skips. Even an explicit `cloud` call cannot start a new hosted job using a restricted connection. On a miss without a usable device the tool reports `DEVICE_REQUIRED`. A queued assignment remains claimed if its optional inspection is declined. Read the receipt before retrying the inspection separately.

The `project_list` result's `cloudJobsAllowed` describes the connection. The organization allowance can independently block new jobs. This control covers hosted rendering, text and vector extraction, model images and quantity calculations. Authentication, requests, storage, project reads, draft saves and merges continue to use the cloud.

### Cap cloud jobs across an organization

The Alder Yard sample organization starts at 12,000 hosted jobs per UTC day. This keeps the pilot usable for longer sessions while limiting unattended fallback. Other organizations have no additional daily job limit until an owner sets one.

An owner can open **Settings → Team → Cloud jobs today** to view the count and set a daily allowance. Leave the field empty for no extra limit. Set **0** for device or cache only. A job can be a crop, text operation, vector query, calculation or model render. One tool call can create more than one job. The limit covers new work admitted to the hosted renderers across all projects. It includes failed attempts. In-flight jobs continue after the owner changes the limit. Usage resets at midnight UTC.

The two cloud renderers have two processing threads each. The organization ID selects the same preferred renderer for PDF and quantity requests. When it already has 16 distinct local jobs, the controller can send up to 16 more jobs to the other renderer. This can happen at most once per job. The request keeps its normal per-organization storage and cache keys.

Each thread has one PDF open and drops it for the next. The next PDF of the same organization can reuse the running thread, which saves loading the PDF engine again. The controller sends a hash of the organization ID with each job for this. A thread never opens PDFs of two organizations, because a damaged file could affect the PDFs that share its memory. A new thread still opens the next PDF after an error or a damaged PDF, without that hash, or while the whole process holds 1 GiB or more. A job that fails in a reused thread within 10 seconds is tried once more in a new one. The order of jobs does not depend on reuse. Calculations do not use PDFium, so they can borrow any idle thread.

When those places are taken, new jobs wait in line. A free place goes to the organization with the fewest running jobs, then to its member with the fewest, then to the oldest job. One tool call waits up to 10 seconds in total. Each renderer keeps up to 256 waiting jobs, at most 160 from one organization and 96 from one member. Large quantity models count toward a shared size limit, so some can still be refused at once. A refused job counts toward the limit per minute, but not toward the daily allowance. A job whose client has left still runs, and a repeat of it joins that job or uses its saved image.

The renderer controller joins simultaneous requests with the same key before it counts one job against the organization's limit of about 600 a minute and its daily allowance in D1. A short, bounded memory cache also covers the interval while trusted results are being written to R2. An agent that receives `CLOUD_JOB_LIMIT` can use a device, use cached results or wait for a new allowance. Reads, edits, storage and identity checks still use Cloudflare. A daily job count cannot guarantee a dollar amount. Job duration, idle time, requests, storage and other account activity affect the bill.

## Cost model

These are USD list-price scenarios checked December 26, 2026. Allowances are account-wide. The examples isolate cost drivers and should not be added together as a quote. Use the dashboard for actual costs and **Agents → Project compute today** for routing. A local count records a handoff. The client may still fail to complete the job. One tool call can generate several jobs.

Suppose 20 agents each issue one request every 5 seconds for 8 hours on 20 days. That gives 2,304,000 MCP requests. Assume one render on 10% of calls and one active CPU-second per render. This example uses a hypothetical workload.

| Driver                                                                                 | Approximate monthly effect                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Workers](https://developers.cloudflare.com/workers/platform/pricing/)                 | The $5 paid plan includes 10 million requests and 30 million CPU-ms. At an assumed 50 Worker CPU-ms per call, excess CPU would cost $1.70 if nothing else used the allowance. This excludes internal calls, authentication storage and the work below.                                                                                                                                                                                                        |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 20 continuously active objects for 160 hours each at 0.128 GB consume 1,474,560 GB-seconds. After 400,000 included, 1,074,560 billable GB-seconds round up to two million-unit blocks for $25 plus requests and storage. A project and its renderer controllers can add more. Eligible idle objects can [hibernate](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/). Long polls and frequent tasks can keep them awake. |
| [Container CPU](https://developers.cloudflare.com/containers/platform/pricing/)        | 230,400 active CPU-seconds cost $4.61 before allowances. Serving 70% through devices or cache reduces that component to $1.38.                                                                                                                                                                                                                                                                                                                                |
| Container uptime                                                                       | Each active instance reserves 2.5 GiB and 2 GB of disk. At $0.0000025 per GiB-second and $0.00000007 per GB-second, 160 hours cost about $3.68 before CPU and allowances. A renderer stops after 2 idle minutes, which cost about $0.00077. Two instances continuously allocated for 30 days cost about $33.13 for memory and disk, plus up to $207.36 of active CPU at 2 vCPU each. Both sleep when idle.                                                    |
| [R2 Standard](https://developers.cloudflare.com/r2/pricing/)                           | 50 GiB of stored originals is about 53.69 GB, or $0.81 at $0.015 per GB-month before allowances. At the announced $0.0185 rate, budget $0.99. New subscriptions change January 1, 2027 and existing pay-as-you-go subscriptions March 15. Include derived objects and Class A/B operations. Direct R2 egress is free. Container traffic has separate pricing.                                                                                                 |
| [AWS Lambda](https://aws.amazon.com/lambda/pricing/) alternative                       | 230,400 x86 invocations using 4 GB for 1 wall-second each at $0.0000166667 per GB-second would be about $15.36 before allowances, requests and transfer. Wall time, CPU and memory differ from a Cloudflare instance. No equivalent AWS benchmark has run.                                                                                                                                                                                                    |

Also allow for [D1](https://developers.cloudflare.com/d1/platform/pricing/), [KV](https://developers.cloudflare.com/kv/platform/pricing/), storage operations, logs and backups. Model subscriptions or API bills are separate. Cloudflare is a good pilot fit because the project needs serialized merges and a durable home even with no device connected. Consider Lambda for infrequent bursts only after measuring cold start, document reads and regional transfer. The render job boundary makes that experiment independent of project storage.

**Practical priority.** Use a shared local helper for continuous desktop agents. Give one coordinator responsibility for waiting. Batch text searches and edits. Track actual render uptime as well as hit rate. Moving 70% of jobs to laptops only saves the full 70% of variable CPU if the jobs have similar costs, and it may save no reserved memory if the remaining jobs keep the pool warm.

## Large projects

A project above 8 million serialized characters, not counting its PDFs, runs on a **project server**. One that grows past that size moves there at its next saved copy, which is every 64 edits. The server is one container per organization, with 2 vCPU and 4 GiB of memory. It holds open projects and their drafts, and runs edits, merges, queries, reviews and estimates. It stops after 10 minutes without a request. The first request after that starts it and loads the project again, so it takes longer. Smaller projects do not use it.

- The project room is still the record. It commits every change in order. The server keeps nothing that the room cannot send again. If the server restarts or an edit is not saved, the room loads it from the last accepted revision.
- Opening a project reads the saved copy and later edits from the room. It does not wait for the server.
- A browser tab or a personal helper that has the exact revision is still the first choice for estimates and 3D. A connected helper downloads a large project when an estimate first needs it. The server answers until the helper is ready.
- Only the server can accept an edit to a large project. A device cannot.

[The large project test](../cloud/tests/large-project.mjs) makes up a school-sized job. Agents work in phases while a person edits Main. It then hands estimates to a helper. The defaults are about 25 MB and four agents.

## Delete or recover a project

Owners can delete a project in **Settings → Projects**. It moves to **Trashed** there and is permanently deleted 14 days later. Until then an owner can select **Recover** to bring back everything, including its history, drafts, messages and agent connections.

While a project is trashed, nobody can open it and its links and agent connections stop working. Open tabs show **Project deleted**. It still counts toward organization storage. Agents cannot delete or recover projects.

Permanent deletion removes the takeoff, history, drafts, messages, connections and PDFs. A PDF that a copy or another project still uses stays until the last of them is deleted.

## Limits and release gates

- The pilot has a 50 GiB source and attachment allowance per organization, a 768 MiB per-PDF cap and a 64 million serialized-character project cap excluding PDF bytes. Desktop imports check the project cap before uploading. Agents and people have the same tools at every size. See [large projects](#large-projects). Accepted originals are retained for history until their project is [deleted](#delete-or-recover-a-project). A failed desktop import requests cleanup of its own unpublished data. A browser crash can interrupt cleanup. [Discard a stopped import](#check-organization-storage) to release its files. Desktop import and export require browser storage and free space. Use current-format files and keep the originals.
- Up to 100 active workspaces per project, including up to 68 started with proposal-only access. A single batch accepts up to 300 commands, subject to input size and command-specific checks. Coordinate scope names carefully. Review flags shared count points, retraced portions of straight paths and coincident area outlines. A duplicate report shows up to 20 examples and flags additional matches. Close parallel traces, approximate overlaps, a missed door or a wrong assembly still need estimating review.
- The hosted pool is deliberately small. Burst queues and [location-based rate limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) can return busy responses. Respect `Retry-After` or `retryAfterSeconds`. It is 10 seconds for a full render queue and 60 seconds for a limit per minute. Retry writes with their original operation IDs. These limits are not a hard monthly spending cap. Avoid continuous no-op polling. Large or malformed sources can exceed CPU, time or [isolate memory limits](https://developers.cloudflare.com/workers/platform/limits/).
- Before wider release, validate several real customer-sized drawing sets with permission, verify subscription clients, rehearse disaster recovery for identity and full service history, and establish a verified identity recovery process, data retention, deletion, migration and billing controls. It does not provide enterprise SAML SSO, contractual availability, offline collaboration or automatic off-site backups.
