# Bluewing cloud hosting and MCP

**Historical proposal.** The [implemented pilot and measurements](cloud-pilot.md) supersede the deployment, compute, storage and cost assumptions below. The pilot runs local and hosted PDFium without a headless browser and gives parallel agents separate, persistent workspaces.

**Design proposal · December 26, 2026 · Based on commit `7b47c42`**

An estimator opens Bluewing on a second computer and picks up a job at its last saved revision. In their own AI app they ask for a partition detail and a quantity check. The agent can inspect the same revision, even after the estimator closes the tab. The company owns the plans, estimate and assembly library.

**Host the editor and MCP tools, keep interaction on the device, and render remote requests on demand.** The browser caches the pages the estimator sees. A cloud renderer serves the agent independently. The user's AI subscription supplies the model where the host supports remote tools.

The first experiment should be a single round trip on an actual subscriber's account. With Bluewing closed, can the model read a known detail from a crop and submit an accurate, reversible edit? Test this before investing in background preparation or additional rendering engines.

[Rendering](#two-ways-to-look-at-the-same-drawing) · [Editing](#reliable-editing-across-devices) · [Storage](#organization-storage-and-recovery) · [AI subscriptions](#using-existing-ai-subscriptions) · [Costs](#what-to-budget-and-measure) · [Pilot](#pilot-and-release-gates)

This extends the [restart brief](restart-brief.md), which deferred cloud synchronization. Today [browser projects](../src/platform/browser-storage.ts) live in IndexedDB, the desktop uses local SQLite and the CLI operates a running desktop session. The hosted services below are proposed. Keep standalone desktop projects working, with explicit import and export between local and hosted copies.

## What changed after review

Claude Opus 5.6 (xhigh) and Gemini Neon (high) independently recommended dropping live render delegation to browser tabs. An estimator can close a laptop, switch projects or [have a background tab frozen](https://developer.chrome.com/blog/freezing-on-energy-saver). Waiting to discover that adds latency. Accepting client pixels as shared evidence also gives one device control over what another user's agent sees. Unattended work already requires a cloud renderer.

The reviews differed on two decisions.

- **When to prepare pages.** Opus favored preparing the set once. Neon favored preparing the first sheet and working on demand. Start with a page manifest and the selected sheet. Use page visits, unused bytes and cold waits to decide how many more pages to prepare.
- **Which engine to ship.** Opus favored the current web renderer in headless Chromium. Neon favored native PDFium with a Skia canvas. Start with the web renderer in a container to reuse known behavior. Benchmark native rendering only if the baseline misses the latency, memory or cost targets below. Maintain one production implementation.

## Where the work runs

| Component                                    | Responsibility                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web editor or optional desktop client        | Camera, drafts, drawing, snapping, live preview calculations, 2D overlays and interactive 3D. Save a semantic command per completed gesture or batch.                           |
| Cloudflare Worker                            | Serve static assets, authenticate users and AI clients, expose the web API and remote MCP, issue limited asset access and enforce usage limits.                                 |
| D1 organization catalog                      | Memberships, project directory and permissions, pooled storage reservations, shared assemblies and standard sizes.                                                              |
| One SQLite-backed Durable Object per project | Own accepted records and revisions, serialize writes through the TypeScript core, keep bounded history and publish revision notifications.                                      |
| Private R2 storage                           | Immutable source PDFs, attachments, recovery exports and separately disposable page images.                                                                                     |
| On-demand Container                          | Read authorized PDF sources, prepare pages, render 2D regions and composite overlays. Use a separate job with the same core for calculations that exceed project memory limits. |

A normal edit goes from the browser or MCP through the Worker to the project's Durable Object. A render gets an immutable source reference and, when needed, a compact overlay snapshot from that project. The Worker can then serve a cached image or dispatch a render. Release the edit queue before fetching a PDF or waiting on a renderer. A long image request must never block saving a wall.

## Two ways to look at the same drawing

The estimator needs fast access to an entire sheet. An agent may need to read one dimension at higher resolution. Share sheet coordinates, rendering rules and the original PDF. Choose the resolution and timing independently.

| Situation                       | Work to do                                                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Someone opens a sheet           | Show available preview pixels, then the existing full-sheet image at 200 DPI within [current limits](../src/pdf/image-resolution.ts). Keep pan, zoom, snapping, overlays, 3D and live calculations on the device.                                 |
| An agent needs to find a detail | List sheets, return matching names and bounded text, then offer a small overview. The [current extractor](../src/pdf/page-text.ts) reads the title block only. Generalize it to a requested rectangle. A scanned sheet with no text needs pixels. |
| The agent zooms into a callout  | Draw the rectangle at the requested resolution. Skip full-page preparation and decoding. Never enlarge a thumbnail to supply a detail.                                                                                                            |
| The agent checks takeoff marks  | Read the requested takeoff at a known revision. Draw marks alone without touching the PDF, or composite them over source pixels. Include only the requested annotations and highlights.                                                           |

### Full pages for the estimator

Read the page count, boxes, rotation, physical size and transforms at import. Save a versioned manifest. Extract title text in bounded batches as needed. Prioritize the selected sheet, then explicit requests, then speculative preparation. Let background work yield between pages. A new MCP crop can bypass preparation entirely.

Generate the 640-pixel thumbnail and a screen-fit preview up to 2,048 pixels from the same full raster when preparing a master. Reuse the preview for AI overviews that match it. Fetch available images in increasing quality without moving the camera. If the preview is missing, display the first available result without waiting for a lower resolution.

On a new device, check the private [page image store](../src/platform/page-image-store.ts) and fetch just the selected image from R2. A [recorded 165-sheet import](pdfium.md#verification) requested the whole 348 MB source despite range support. Keep decoded images within a byte budget. Benchmark lossless grayscale or RGB PNG only when removing channels preserves every displayed color.

### Example on sheet A602

A sheet measuring 48 by 36 inches has 3,456 × 2,592 page points. An agent can ask for a 1,152 × 864 overview, then request the following close-up through the proposed `sheet_render` tool. IDs are illustrative.

```json
{
  "projectId": "p17",
  "takeoffId": "main",
  "sheetId": "s602",
  "expectedRevision": 42,
  "bounds": { "x": 864, "y": 540, "width": 384, "height": 256 },
  "maxDimension": 1536,
  "sampling": "detail",
  "mode": "plan",
  "showSheetAnnotations": false
}
```

The result is **1,536 × 1,024 pixels**. Its scale is four pixels per point, equivalent to 288 DPI for this detail. The estimator's 200 DPI master cannot supply that detail. Render from the original. One RGBA buffer for this crop is 6 MiB. The full 9,600 × 7,200 master takes about 264 MiB per buffer. These numbers describe output memory only. A complex vector page can still be slow to parse, and a scan may require decoding a large embedded image.

Return the PNG as [MCP image content](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) with compact structured metadata. Include a frame ID, project, takeoff, sheet, immutable source version, accepted revision, actual bounds, pixel dimensions, sampling method, layer options, `pdfToPage`, `pageToPixel` and `pixelToPage`. Put the caption and takeoff name in metadata. The current [CLI painter](../src/app/render.ts) paints a label across the bottom 28 pixels, which could hide a dimension.

- Use Bluewing's rotated, top-left page points, x right and y down. Omit bounds for a whole-sheet overview. Preserve aspect ratio. Start with integer long edges from 64 through 4,096 pixels. Reject invalid or out-of-sheet bounds, excessive scale and oversized responses with a suggested smaller region or dimension.
- Use one transform for PDF pixels, overlays and metadata. For the example, `pixelToPage = [0.25, 0, 0, 0.25, 864, 540]`. Pixel coordinate `(768, 512)` maps to page point `(1056, 668)`. Map using the actual raster scale before rounding the canvas extent up. For clients that resize images, also accept a normalized rectangle relative to an earlier frame ID. Resolve it using the saved bounds and source identity.
- Keep measurement in the core using sheet calibration. A crop's resolution never changes the takeoff scale. Ask the core for quantities and source IDs before sending images. A missing calibration stays unavailable.
- Choose `plan` (default), `takeoff` or `combined`. Include original PDF annotations and widgets in plan pixels under the existing [PDFium policy](pdfium.md). Bluewing annotations are a separate explicit option. Ignore the last viewer's toggles, zoom, selected takeoff and draft.

### Reuse the existing renderer

[CLI sheet renders](../src/app/application.ts) already call [`renderPixels`](../src/pdf/documents.ts) with bounds. [PDFium](../src/pdf/pdfium-document.ts) sets a matrix and clip and allocates a region-sized bitmap. [Wingman previews](../src/app/controller.ts) separately try [prepared pixels](../src/pdf/page-images.ts) first. Their disk fallback can decode a whole PNG. Preserve both local workflows. Extract the shared region math and overlay painter, with separate output adapters for a viewer bitmap, a CLI file and an MCP image.

For the first cloud renderer, test the pinned PDFium build and the same painter inside an isolated container. Run a small packaged render page in headless Chromium for DOM canvas, workers and OffscreenCanvas. Share the [takeoff](../src/components/canvas/paint.ts) and [annotation](../src/components/canvas/annotations.ts) painters. Bundle fonts and engine assets. Isolate untrusted PDFs from credentials, other jobs and arbitrary network access. Kill jobs that exceed time or memory limits. Leave [WebGL 2](../src/three/renderer.ts) on the device until a remote 3D workflow is proven.

### How a render request runs

1. **Check access and revision.** Resolve the sheet and takeoff to a saved snapshot. Reject a mismatched expected revision before scheduling. Pin the source and any requested overlays to that snapshot. Always report the revision rendered, even if the project advances.
2. **Check the exact cache before waking a container.** Key source pixels by organization, project, source version, page index, box, rotation, effective bounds, scale, sampling, engine version and appearance settings. Edits to a wall leave these pixels valid. Keep composites transient. Coalescing identical composites also requires the takeoff, revision, mode, filters, highlights and annotation settings. Authorize each recipient separately.
3. **Choose the cheapest faithful source.** For `preview`, use a decoded master only if its actual pixels per page point cover the request. Oversized sheets may have a lower effective DPI. Apply fractional offsets without rounding the source rectangle. For `detail`, or if no suitable image is ready, render the region directly from the PDF. [Knockout transparency](pdfium.md#known-rendering-differences) can differ between a master and a direct crop. Cache these separately and identify the actual method. Default to preview for whole sheets and detail for explicit crops.
4. **Bound the work.** Reuse warm documents for nearby calls within the same project. Limit concurrent draws by memory. Start with one large draw per container. Test [range reads](../src/pdf/pdfium-source.ts) against R2 and cap bytes and time for whole-file recovery. Encode only the final output once. Cache frequent crops briefly. Skip a precomputed tile pyramid.
5. **Deliver a usable result.** Check the host's tested byte limit after base64 expansion. Return a smaller suggested request if it won't fit. For slow work, persist a job under an expiring lease, return a scoped ID and retry interval, and expose a status/result tool. Allow a single retry owner to reclaim an abandoned job. Cancel unused work, reject late completions, recheck access on retrieval and expire private outputs.

## Reliable editing across devices

Start with one active human editor per project, agents acting for authorized users and additional viewers. Allow a user to take over editing on a second device. Issue a new editor session ID on handoff and reject writes from the old session. A disconnected editor keeps its draft and clearly marks it unsaved. Automatic offline merging and simultaneous human editing can wait.

1. Authenticate at the Worker. Bind organization, actor, connection and origin on the server. Recheck current grants before executing queued writes. Enforce Wingman pause for agents while keeping human saves available. Scope each operation ID to its project and actor. Retrying the same authorized operation returns its saved receipt. Reject reuse with a different payload.
2. Move the accepted [`ProjectSession`](../src/core/session.ts) to the project object. Reuse the registry, validation, [field merge](../src/core/merge.ts) and [record changes](../src/platform/storage-model.ts). Ordinary edits retain project-wide revision checks and field conflicts across [takeoffs](named-takeoffs.md). A reviewed preview saves nothing. Bind its commit to the exact commands, actor, takeoff and revision. Require a fresh preview if any change.
3. In a [single storage transaction](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) check the current revision and write changed records, next revision, actor, operation receipt and reversible change data. Extend the persistence interface to include those fields before publication. Use an explicit schema version table. Publish only after commit. Hibernating WebSockets carry revision notices. Reconnect by fetching changes since the last accepted revision, or a fresh snapshot when there is a gap.
4. Store the last 50 revision changes, their direction and bounded undo/redo state. On wake, recover the same merge window and session history. Restrict undo to the eligible latest action of that editor or their agent. Name the actor in the UI. Do not silently reverse a colleague's work. Keep private agent branches on desktop initially. Hosted branches will need durable saves on each accepted branch edit because [hibernation](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) loses memory and pending timers prevent sleep.

**Why state recovery matters.** A local probe saved a project rename, then sent a notes edit based on the previous revision. The warm session merged it. Rebuilding `ProjectSession` from the saved project alone produced `PROJECT_CONFLICT` for the same edit and lost undo. A server restart must be invisible to that workflow.

**Why previews need a memory test.** A local Node 22.22.3 probe used 3,000 identical 26 ft walls, 10 ft high, with studs at 1 ft and no finishes. The complete model generated 99,000 pieces. JS heap after garbage collection was about 86 MB with one calculation. Immediately after previewing a change that shortened one wall to 24 ft, it was about 198 MB, including memory awaiting collection. Test this workload against the [128 MB isolate limit](https://developers.cloudflare.com/durable-objects/platform/limits/) on Cloudflare.

[Preview compares two calculations](../src/core/quantity-changes.ts) but only needs their totals for the delta. Retain compact totals from the first, release unnecessary model references, and compute the second from the draft. Test peak memory under concurrent load. Route large previews, exports and inspections to a bounded compute job on a pinned revision before they exhaust the isolate. Return revision-tagged results. Revalidate any subsequent write through the project owner. If the write path itself cannot fit, move command execution to a larger runtime before accepting such jobs.

## Organization storage and recovery

- The organization owns projects, files and [library definitions](../src/platform/assembly-library.ts). Give owners and admins membership and quota controls. Editors can change assigned projects and viewers can inspect them. Copy assemblies and company sizes into a job explicitly so library edits never silently reprice existing work. Keep Wingman conversations private by default. Share project change history without publishing private AI transcripts.
- Reserve bytes against the organization's pool before a [multipart upload](https://developers.cloudflare.com/r2/objects/upload-objects/). Send parts directly to private R2 with [short-lived, scoped access](https://developers.cloudflare.com/r2/api/s3/presigned-urls/). The server owns completion. Verify length, integrity and PDF metadata before committing the immutable source reference and sheets together. No browser-supplied image or manifest becomes shared evidence.
- D1, project SQLite and R2 cannot commit as one unit. Keep upload IDs and explicit pending, attached and failed states. Retry finalization safely, reconcile reservations and collect abandoned uploads after checking project references. Count shared sources once within an organization. Track temporary images against a separate cache budget. Never deduplicate or share cache keys across organizations.
- Revoke access on removal, invalidate sessions, close affected sockets and block later result retrieval. Use private responses, isolate local caches by account and project, and clear them on sign-out. Short-lived links can remain valid until expiry. Use authenticated reads when immediate revocation is required. Keep document contents and access URLs out of logs.
- Before accepting customer work, test backups and a restore into a new project, including referenced binaries. Retain originals through undo, backup and deletion windows. Provide a current-format `.bluewing` export and validate it by reopening offline. Version the hosted schema and API, migrate against a recovery copy and block incompatible stale clients from writing. The pre-alpha desktop reset policy is unsuitable for customer data.

## Using existing AI subscriptions

Let the user's AI app run the conversation and call Bluewing's remote tools. Bluewing hosts the data and tools. The chosen host controls model usage, availability, action confirmations and when the agent stops. An agent can request work while every Bluewing window is closed. MCP alone does not keep the agent running or let Wingman wake a suspended conversation.

- Pilot with a customer’s actual host and plan. [Codex signed in with ChatGPT](https://learn.chatgpt.com/docs/auth) supports [remote MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli). [Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) supports remote connectors subject to plan and admin rules.
- [ChatGPT web](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) documents full custom MCP connections for Business and Enterprise/Edu with admin controls. Test a [reviewed plugin](https://developers.openai.com/plugins/deploy/submission) for broader distribution before promising access to individual subscribers.
- Treat direct chat inside hosted Wingman as a separate decision. [Sign in with ChatGPT](https://developers.openai.com/siwc/quickstart) requires separate plan-use consent and [commercial or hosted access](https://developers.openai.com/siwc/token-sharing-open-source). Keep the existing [desktop CLI and Wingman](wingman.md) available. Never collect a customer's AI session credentials or silently switch to paid model calls.

Expose a small allowlist over [Streamable HTTP](https://developers.cloudflare.com/agents/model-context-protocol/). Use [OAuth for MCP](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) with audience validation and separate read, render and edit grants. Check the user's current organization and project permissions on every request, even for cached results. A grant can only narrow their access. Treat drawing text and notes as untrusted content. Send the chosen host only what the requested operation needs and show users which project and AI app are connected.

Start with project and takeoff selection by ID, sheet lookup, bounded text and renders, quantity summaries and source inspection. Then expose preview and atomic commit for allowed edits. Validate every child of a batch. Exclude shell operations, paths, arbitrary URLs, raw SQL, app updates, cross-project administration and unscoped undo. Return concise errors with the current revision, conflicting fields or retry instructions.

## What to budget and measure

Use the published rates below as planning inputs, checked December 25, 2026. These examples isolate different costs and should be evaluated separately. Allowances are shared at account level. A single turn in an AI app can make many tool calls, including initialization, retries and polling.

- **[Workers](https://developers.cloudflare.com/workers/platform/pricing/).** The $5 monthly plan includes 10 million requests and 30 million CPU milliseconds. Additional usage costs $0.30 per million requests and $0.02 per million CPU milliseconds. For 50 estimators × 1,000 requests per person per day × 20 workdays at 100 CPU ms each, the Worker portion alone is **$6.40/month** with all allowances initially available. Count only CPU in the ordinary Worker here. Network waits do not count. [128 MB per isolate](https://developers.cloudflare.com/workers/platform/limits/) includes JS and WASM and can be shared by concurrent requests. Keep full PDFs and rendering buffers out of Workers.
- **[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/).** Track requests, SQL and active wall time separately. An object holding an ordinary socket or waiting for I/O can accrue duration. Fifty objects kept active for eight hours on each of 20 days use 3,686,400 GB-s at 0.128 GB each. With the 400,000 GB-s allowance and rounding up to million-unit blocks, duration alone costs **$50**. Use [hibernating sockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) for notifications, avoid polling timers and keep long renders out of the project request.
- **[Containers](https://developers.cloudflare.com/containers/platform/pricing/).** Model active vCPU seconds plus provisioned memory and disk until [shutdown](https://developers.cloudflare.com/containers/concepts/architecture/). For an illustrative 10,000 uncached crops on `standard-2` at 3 vCPU-seconds and 5 allocated seconds each, raw compute is `10,000 × (3 × $0.000020 + 5 × (6 × $0.0000025 + 12 × $0.00000007))`, about **$1.39** before allowances. Another 30 idle seconds after each isolated job adds **$4.75**. These are hypotheses for a load test. Include controller Worker and Durable Object usage, cold starts and outbound data, including container writes to R2.
- **[R2 Standard](https://developers.cloudflare.com/r2/pricing/).** Budget $18.50 per 1,000 GB-months before allowances at the announced January 1, 2027 new subscription rate. Existing pay-as-you-go accounts switch on March 15. Track original and retained bytes, cache bytes, multipart and range operations separately. Include [database usage](https://developers.cloudflare.com/d1/platform/pricing/), backups, identity and observability in a deployment estimate.

The local sizing exercise used Node 22.22.3 on Windows, synthetic paths grouped in twenties, one length recipe and one modeled wall, based on the [workflow fixture](../tests/browser/performance-workflows.dev.spec.ts). With 300 and 3,000 paths respectively, cached calculation reads averaged 1.2 and 12.5 ms of thread CPU. Editing one path and inspecting quantities averaged 8.6 and 139.1 ms. This included JSON serialization with a no-op save. It excluded PDF work, MCP, network, authentication and real database I/O. The larger quantity response alone approached 487 KB. Return totals and diagnostics first and page through source records on demand. Re-run on the intended host before sizing a launch.

## Pilot and release gates

These are proposed tests and targets. No Cloudflare deployment or AI-host integration has been measured.

1. **Prove the subscription path first.** Use a disposable project and a known sheet with labeled targets. Connect each intended host through OAuth. Return an overview and one requested crop, identify a known mark, then preview and commit one reversible edit. Confirm the actual image reaches the model, coordinates survive host resizing, action controls work and a revoked account cannot fetch the result. Repeat with Bluewing closed.
2. **Prove the project owner.** Force eviction, disconnect after a successful commit, resend the same operation and race two edits. Require exactly one committed revision per operation. Check a non-overlapping merge and a same-field conflict before and after eviction, plus undo, redo, pause and takeover. Test separate organizations with overlapping local IDs. Exercise large modeled projects near the [100,000-element budget](../src/core/construction.ts), including concurrent previews. Measure peak memory in the target runtime and enforce a safe routing threshold before launch.
3. **Compare rendering paths.** Use small fixtures, a scan, a rotated sheet with a nonzero crop origin, an oversized sheet and an approved large real set. Run repeated overview, fractional crop, tight detail, overlay-only and combined requests. Separate cold container, warm document and exact cache hits. Repeat with a concurrent estimator tracing. Require coordinate round trips within half an output pixel, color and text probes consistent with [existing fidelity checks](pdfium.md), and unchanged [interaction budgets](workflow-performance.md). Identical simultaneous misses should produce one render. Changing a takeoff must never serve stale overlays.
4. **Decide from measurements.** Record p50/p95 for queue, startup, PDF reads, parse, draw, encode and delivery. Track bytes, effective DPI, cache hits, billed seconds and cost per completed review. Initial service targets for a 1,536-pixel crop are p95 under 1 second warm and 5 seconds cold, excluding model time. If parsing dominates, test same-document reuse and batched nearby crops. If startup or encoding dominates, compare native PDFium and Skia on the identical workload. If users repeatedly wait on page switches, compare preparing neighbors with the cost and storage of preparing every page.

Release read-only tools and organization storage first. Enable remote writes after isolation, retry and restore tests pass. Set per-organization limits on concurrent jobs, pixels, original bytes, render time and retries. On exhaustion return a clear retry or quota response while keeping ordinary saves available. Follow the [guarded verification commands](../README.md#verify) for any implementation work.
