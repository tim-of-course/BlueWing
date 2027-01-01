# Bluewing

Bluewing is a construction takeoff app for Windows, macOS and the web. Import PDF plans, calibrate sheets, draw paths, areas, and counts, and calculate quantities with editable project assemblies. Flat groups can reuse the same drawing objects. Quantities show source contributions, waste, whole-package rounding, and incomplete calculations.

Desktop projects save locally as `.bluewing` SQLite files. UI and CLI edits share one TypeScript command session with revision checks and session undo/redo. The small Tauri shell provides files, database transactions, the CLI connection, and offline web bundles.

The [hosted pilot](docs/cloud-pilot.md) stores shared projects and PDFs by organization. Open the same project on a phone to inspect a plan or 3D model and exchange marked-up views with Wingman. See the [workspace map and mobile walkthrough](docs/estimator-review.md).

Import multiple PDFs with the file picker or drop them into an open project. Click the sheet name in the status bar or press Ctrl/⌘ K to find a sheet by number or name. Use Up and Down to move through sheets in order, and the back and forward buttons or Alt+Left and Alt+Right to follow viewed-sheet history. Each sheet retains its zoom and position. Recent projects are available on the start screen and in the project menu.

## Run

Use Bun (the project pins 1.3.14), Node from `.node-version`, Rust, and Python 3 for verification. Windows development requires Visual Studio Build Tools with Desktop development with C++ and the Windows SDK, the MSVC Rust toolchain, and Microsoft Edge WebView2. macOS requires 15.4 or newer and Xcode command-line tools.

Web development and verification use the same commands on Windows, macOS, and Linux. Linux desktop development also requires the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux), including WebKitGTK 4.1 development libraries. Use a recent WebKitGTK release with worker OffscreenCanvas support; older distribution packages may lack the PDF worker's required graphics APIs. Native Linux verification is separate from browser verification.

```sh
bun install --frozen-lockfile
bun run desktop
```

For browser development, use `bun run dev`. It runs the real application with IndexedDB storage; Open reopens the most recently created browser project. Desktop projects use native file dialogs and SQLite.

The optional [hosted pilot](docs/cloud-pilot.md) adds organization storage, a web editor and MCP tools for parallel agents. See the [cloud runbook](cloud/README.md) for setup and verification. The desktop and ordinary browser builds keep their local storage.

Build the desktop app for the current platform:

```sh
bun run desktop:build
```

On Windows, the installer is in `src-tauri/target/release/bundle/nsis/`. You can also run `src-tauri/target/release/bluewing-desktop.exe` directly; `bluewing.exe` is its CLI. On macOS, the output is `src-tauri/target/release/bundle/macos/Bluewing.app`, with the CLI beside its desktop executable in `Contents/MacOS`. Local builds are unsigned; distribution signing is separate.

For Linux development binaries, use `bun run desktop:build --no-bundle`; the desktop app and CLI are in `src-tauri/target/release/`. Linux installer packaging is not configured.

From PowerShell, with the desktop app running, call the CLI with:

```powershell
.\src-tauri\target\release\bluewing.exe commands.list
```

## Use

Choose **Plan**, **3D**, **Split**, or **Quantities** in the header. The project name opens file actions. **Tools** holds Assemblies, Construction, Review and Show annotations. Tap the sheet title on a phone to switch sheets or takeoffs.

1. Create a project and import a PDF. Every page becomes a sheet.
2. Choose Set scale (R) and select the scale printed on the sheet. Architectural presets come first, followed by Custom ratio. For a resized plan or a missing printed scale, choose Two points, then Measure on plan, click a known dimension's endpoints, and enter its physical length. A scale is only saved when you apply it.
3. Draw a Path, Area, or Count set. Finish a gesture with Enter or Finish; Escape cancels.
4. Select drawing objects and add a named group. Assign an assembly, edit its inputs, and inspect Quantities.
5. Export CSV or JSON, or choose **Export to EstiMaker** for purchased LF/SF/count quantities with piece sizes; missing dimensions export as named zero-quantity rows ([contract](docs/estimaker-export.md)). Material totals show packed stock and allowances. Expand the source details for installed quantities and drawing links. Each completed edit saves before the UI accepts it. Close and reopen to continue later; undo history lasts for the current project session.

Shortcuts: V select, L path, F area, C count, R scale setup, Q drawing/quantities, Cmd-Z / Shift-Cmd-Z undo/redo, Cmd-D duplicate, Backspace/Delete remove, Cmd-0 fit sheet, and Cmd-1 actual size. Use Ctrl in place of Cmd outside macOS. Scroll zooms toward the pointer; Space-drag or middle-drag pans. Hold B and sweep the pointer to paint-select without clicking; Alt/Option+B removes objects. Release B to return to the current tool. This temporary brush is available when no drawing or inspector edit is unfinished. Shift-click/Shift-drag adds to selection; Alt/Option-click or Alt/Option-drag subtracts. Drag selected objects to move them or a selected point to edit it. Shift bypasses point and angle snapping. Snapping copies coordinates without linking objects.

Hover or focus a sheet to preview its source page. The sidebar requests thumbnails only for visible rows and an open preview. Completed page images and previews are cached separately from the project, so scrolling away and returning can reuse them. Background preparation starts near the selected sheet and works through the remaining pages, yielding to foreground rendering and interaction. Groups appear under each sheet containing their drawing objects; selecting a group inspects its sheet-local members. The inspector's **Group for new drawing** choice is separate from inspection. Drag a panel's inner edge to resize it, or use its fixed corner control to collapse, peek, and pin it. Folded panels keep a named control at the edge of the workspace. Layout preferences are saved on this device. Right-click a sheet for its actions, and drag rows or use Alt-Up/Down to reorder them.

The full editor uses one cached plan image at 200 DPI based on the PDF's paper size, with grayscale text antialiasing and high-quality smoothing while zooming. When switching pages, an available preview appears while the full image loads, then sharpens in place without moving the view. The loading indicator remains until the full image is ready. Zoom does not regenerate the image or switch resolutions. Oversized sheets are limited to 100 megapixels and 16,384 pixels per side; sidebar thumbnails are cached separately. Existing image caches refresh automatically after this rendering update.

Use **AI Page Naming** (the **Aa** button beside Sheets) to prepare compact bottom-right title-block snippets and copy a page-naming task for your agent. The agent follows the dedicated `sheet.naming.start`, `sheet.naming.read`, and `sheet.naming.apply` workflow, inspecting title-block crops for unclear pages and applying names in one undoable batch. This replaces the heuristic suggestion/review tool. See [the AI naming workflow](docs/cli.md#ai-page-naming-workflow).

The compact navigator shows each group's length in feet and inches, area (ft²), or marker count (ea), followed by its color and eye button. New groups receive distinct editable colors. Mixed groups show separate totals; uncalibrated lengths/areas show a dash. Search stays above the scrolling list and has a clear button. Sheet and group eyes hide drawing without changing estimate totals; hidden drawing cannot be selected or snapped to. These visibility choices are saved on this device. A center-dot scope cursor replaces the system pointer over the canvas, alongside full-canvas crosshairs. Both disappear during panning or when the pointer leaves the canvas; panning uses a hand cursor.

The Assemblies editor manages project definitions and a device-local global library. Definitions support required number/boolean inputs, units, formulas, material outputs, and piece cut/stock lengths. Assignments have group values and individual drawing-object overrides. The starter templates include modeled steel walls, box headers, joists, kicks, furring, blocking, FRP, acoustical wall panels, drywall, plywood, gypsum sheathing, cement board and 2x2/2x4 acoustical ceilings, alongside explicitly labeled formula estimates. **Add missing starters** adds new catalog entries while preserving company edits. See [assemblies and tested examples](docs/assemblies.md). See the [product brief](docs/restart-brief.md) for calculation rules and deferred features.

Project/global libraries also hold component systems with copied assembly definitions and shared inputs. Wall and ceiling assemblies apply to groups or individual traces. Changing a project definition updates its applications, while explicit local overrides remain. Imported global definitions remain independent project copies. Use **Tools → Construction** for walls, openings, component headers, levels, sheet placements, finishes, backing, and ceilings. **Preview quantities** shows material changes before saving. Plan, 3D, and split views share generated pieces and linked source selection, with level, material, role, and selection filters. Every material object in 3D comes from the same calculated piece or surface that contributes to Quantities. Formula estimates remain explicitly unmodeled; the quantity view reports model coverage separately from calculation validity.

Construction dimensions use feet and rotations use radians internally; drawing and snippet points remain in page coordinates. Cuts follow explicit allowances and project details. Track channel flange envelopes do not impose stud-cut deductions. Header components use entered extensions and offsets; jamb centres sit outside the rough opening width. Shared conditions and multiple-member positions are explicit. The rectangular 3D envelopes do not design connections or describe metal-profile fabrication; bent/stepped track joints still need project details. Ceiling layouts clip mains, 4 ft tees, 2 ft tees, wall angle, and tile surfaces to the measured room. Enter the grid origin, direction, elevation, and actual member specifications. Waste and package rounding change purchasing quantities without adding material to the 3D layout. Modeled members share stock and reuse offcuts across assignments within each material, category, stock length, direction and allowance. Starter stock orders add 5% waste after packing, and starter surfaces add 5% to installed area. Hangers and connection hardware require separate details.

The 3D viewer uses Three.js with WebGL 2 for depth-correct rendering and selection. Left-drag to orbit, middle-drag to pan, and right-drag or scroll to zoom. Choose isometric, top, front, back, left, or right views; fit the whole model or selected materials. **Solid** shows opaque finishes, **Framing** hides finishes, and **X-ray** shows their outlines through the framing. Desktop, Wingman, and CLI images use the same renderer and camera state. A WebGL 2 context is required for 3D. The viewer draws on demand, batches members into GPU instances, and uses the screen's pixel density up to the graphics device's limits.

3D starts with **Current page**. Open **Model filters** and choose **Combined pages** to select multiple sheets and **Align pages** to enter X/Y offsets and rotation or pick one/two matching reference points. Saved alignments travel with the project and affect combined 3D only; individual-page views, 2D points, dimensions, and quantities retain their original values. Scale comes from calibration. Combined scenes omit PDF backgrounds. The CLI exposes the same scope and saved alignments through `construction.render` and `construction.alignment.*`; see [CLI examples](docs/cli.md).

Use **Tools → Review** for source-linked snippets, geometry highlights, annotations, and review marks. Relevant dependency changes flag previously reviewed sources as changed. Generation shares a 100,000-piece/surface budget and reports incomplete results when exhausted. The 3D viewer displays all generated objects matching its filters; CSV retains all generated pieces regardless of scene filters or selection.

Only project format 10 is supported. Bluewing is pre-alpha; incompatible projects must be recreated, with no backward compatibility or migration paths. The global library also starts fresh with the current catalog. `project.backup` remains an explicit recovery-copy command. Current web releases require native bridge 9, which supports chunked native PNG writes. Rebuild the native binaries when updating from an older checkout.

The CLI operates the running desktop app:

```sh
src-tauri/target/release/bundle/macos/Bluewing.app/Contents/MacOS/bluewing commands.list
```

Wingman’s right sidebar shows the project conversation and CLI activity. Click a live plan or 3D thumbnail to open its saved position. **Return to your view** restores your original workspace. Each AI reply folds the preceding work into an expandable elapsed-time summary. Choose **Copy AI prompt** in the empty chat or the **Wingman options** menu, then **Wingman + chat** or **Chat only**, and paste it into your AI's chat to get started. In Wingman chat, Enter sends and Shift+Enter adds a new line. **Pause CLI** stops new and queued CLI actions; **End conversation** ends an active message wait. Use **Attach screenshot** or Cmd/Ctrl+Shift+X to capture any rectangle inside the app for the next message. See [Wingman behavior and verification](docs/wingman.md).

Agents working in parallel can each edit a private branch and merge it into the project when done; Wingman shows each merge as one change. A stale edit merges with later edits unless they changed the same fields. See [branches for parallel agents](docs/cli.md#branches-for-parallel-agents).

See [CLI requests and coordinates](docs/cli.md) and [building web releases](docs/web-releases.md). A public web-release host is not configured in this repository.

**Open handoff document** displays a standalone HTML file without importing it
into the project. It works with no project open. The viewer allows embedded
scripts, styles, and images in an isolated frame; external resources and native
access are unavailable. Close the viewer to return to the workspace.

A hosted project also stores one handoff document for each takeoff. An agent
uploads it with a `plan_upload` link, and a new upload replaces the last one.
Anyone who can open the project finds it in the project menu with its status and
can download a copy. Scripts in a document do not run on the hosted site. **Open handoff from a file** still opens one from the
computer.

Agents write the document. The [takeoff guide](src/app/takeoff-guide.ts) gives
them a default format and a starter page, which a company skill can change. Its
readers can show no screenshots, the ones marked necessary for review, or all of
them. Bluewing reads only this optional metadata:

```html
<script type="application/json" id="bluewing-handoff">
  { "draft": true }
</script>
```

`true` shows **Draft** while the agent is working or waiting on blockers; `false`
shows **Complete** when the agent has finished. This does not track human
review or imply approval or verified quantities. Missing or malformed metadata
shows **Status not supplied** and the document remains viewable. Opening a
document does not change project data.

## Verify

Install the browsers once, then run the web checks:

```sh
bun scripts/heavy.ts -- bun x --no-install playwright install chromium firefox webkit
bun run verify
```

For local iteration, `bun run typecheck` and `bun run check` reuse TypeScript's incremental project state. TypeScript 6.0.3 can miss errors in other files when a module loses its last `declare global` block. After editing global declarations, use `bun run typecheck:full`. `bun run verify` starts with this fresh typecheck and runs the same lint and formatting checks as `bun run check`.

`bun run format:check` updates Prettier's content cache only after every file passes. Both caches are local to this checkout. Delete `tmp/typecheck.tsbuildinfo` and `tmp/prettier-checked.cache` to force a cold run. The type-aware lint pass still checks the full project because a change in one file can affect diagnostics in another.

Chromium and Firefox run the complete development and production suites on every OS. WebKit also runs those suites on macOS and Linux. The pinned Windows WebKit build lacks worker OffscreenCanvas, so it cannot exercise the PDF renderer; Windows still runs its PDF-independent IndexedDB platform test. This limitation is not a skipped PDF pass. PDF fidelity tests compare PDFium with an independent PDF.js DOM reference, verify physical units and rotations, and check annotation/widget colors and lossless PNG round trips. Documented engine differences have explicit pixel probes.

For WebKit PDF verification from Windows, run the checkout inside a supported Ubuntu WSL environment. Install Bun, the Node version in `.node-version`, and dependencies there, then run:

```sh
bun install --frozen-lockfile
bun scripts/heavy.ts -- bun x --no-install playwright install --with-deps chromium firefox webkit
bun run test:dev --project=webkit
bun run build
bun run test:production --project=webkit
```

Keep the Linux checkout, its `node_modules`, and test output in the Linux filesystem; copy reports to Windows after the run. Playwright also provides [version-pinned Linux Docker images](https://playwright.dev/docs/docker); match the image to `@playwright/test` in `package.json`. Linux WebKit is useful additional coverage. [Playwright recommends macOS for the closest Safari behavior](https://playwright.dev/docs/browsers#webkit), and the actual Tauri WKWebView still needs the native checks below on a Mac.

If another app uses the default test ports, set `BLUEWING_TEST_DEV_PORT` and `BLUEWING_TEST_PRODUCTION_PORT` to available ports before running the same commands. For example, in PowerShell: `$env:BLUEWING_TEST_DEV_PORT = '4175'` and `$env:BLUEWING_TEST_PRODUCTION_PORT = '4176'`. Tests start their own server and refuse to reuse an existing one. Run heavy work serially across Windows and WSL/container environments; their loopback resource locks are separate.

Heavy commands use a shared resource guard across Bluewing checkouts on the same computer. Browser tests run with one worker; native builds default to one Cargo job. A second heavy command exits immediately with the active command and PID. Nested build steps share the parent's guard, so `desktop:build` can build its web assets without blocking itself.

When other checkouts are active, set `BLUEWING_HEAVY_WAIT_SECONDS` to a whole number from 1 to 3600 in the command's environment. Each guarded step can then wait for a busy slot in the same process, avoiding repeated `resources:check` invocations or restarting `verify` from the beginning. The default is 0 (fail immediately). A timeout exits with code 75. The guard still checks memory and load after it gets the slot. It never retries a resource refusal or failed command.

Allow about 120 seconds for a short step or 300–600 seconds for a build in another checkout. The wait covers an owner that disconnects or stops answering during handoff. A reply from an unrelated service fails immediately.

Before starting, the guard requires a memory reading of at least 2 GiB, macOS memory pressure below critical, and system load no higher than twice the CPU count. Every three seconds it checks memory again and stops its process tree if macOS reports critical pressure or the memory reading falls below 1 GiB. macOS warning pressure logs a warning and allows work to continue. A resource refusal or stop exits with code 75, not a test pass. Run `bun run resources:check` for the current readings, memory metric, warnings, and active job. Continue lightweight checks while resources recover; keep the guard enabled when retrying.

On macOS, the memory reading is an estimate of the non-compressed memory pool, calculated from `memory_pressure -Q`'s free percentage and total RAM. This pool includes active application pages, so it does not measure how much more memory a job can allocate. The 2 GiB and 1 GiB thresholds apply to that pool. Linux uses `MemAvailable`; Windows uses available physical memory.

Use the `bun run` scripts for browser tests and builds, including focused runs such as `bun run test:dev tests/browser/assemblies.dev.spec.ts`. Direct Playwright test execution and worker-count overrides are rejected before tests run. The Python native/desktop scripts automatically enter the same guard even when called directly. Extra Cargo commands should use `bun scripts/heavy.ts -- cargo ...`. Raw external commands and other applications do not participate in the lock, so this reduces contention rather than imposing a machine-wide memory limit.

The slot uses loopback port 47631. The OS releases it when the guard exits, so there is no stale lock file to delete. Keep the guard process alive for the duration of its job; use ordinary Ctrl-C to cancel, which cleans up the supervised process tree. Process-tree cancellation is tested on macOS; Windows uses `taskkill /T` and still needs native verification.

`bun run test:tooling` checks mutual exclusion across checkouts, nested commands, startup refusal, cancellation of detached descendants, exit codes, worker enforcement, and release after a killed guard. These tests use tiny dummy jobs and injected readings, without exhausting real memory. No desktop rebuild is needed for changes confined to this guard or test configuration.

On Linux, add `--with-deps` to the browser install. Verification runs type checking, lint, formatting, core/storage tests, development diagnostics, the production build, and production browser workflows. The platform test command uses Bun to bundle its tests and Node's SQLite implementation to execute SQL; Chromium, Firefox, and WebKit exercise actual IndexedDB transactions.

Native checks:

```sh
bun run build
bun run test:native
bun run native:build
python3 tests/native/smoke.py
python3 tests/desktop/workflow.py
python3 tests/desktop/assemblies.py
python3 tests/desktop/detailed.py
python3 tests/desktop/wingman.py
```

Set `BLUEWING_TEST_PLAN` to the local Behavioral Health Group PDF when running the desktop workflow to include its 15-sheet import and rendering check. That source plan is not stored in Git. Independent fixtures establish 384 sq ft wall area, 360 sq ft floor area, three items, and allowance/package arithmetic.

The detailed-takeoff desktop/CLI workflow is `tests/desktop/detailed.py`. Optionally set `BLUEWING_TEST_DETAILED_PLAN` to the local path of the private Bingham Elementary School conformed PDF (about 333 MB, 164 pages) for real-plan import/render coverage. The downloaded plan belongs in ignored `tmp/reference-plans/` and is not committed. The command above is a verification instruction, not a claimed pass. See [the current detailed-takeoff report](docs/detailed-takeoff.md) for pending checks and actual results.

On Windows, use `python` in place of `python3`. Set test environment variables with PowerShell syntax, for example `$env:BLUEWING_NATIVE_BIN_DIR = "$PWD/src-tauri/target/release"`. Formatting accepts the checkout's LF or CRLF line endings.

To verify full web delivery, build a release with `bun run web:release <version>` and set `BLUEWING_TEST_RELEASE_DIRECTORY` to that output directory when running `tests/desktop/workflow.py`. The test starts a local release server, stages and activates the release, stops the server, then restarts and uses the cached app. Set `BLUEWING_NATIVE_BIN_DIR` to an app bundle's `Contents/MacOS` directory to test its included binaries.

Browser traces and Solid diagnostic JSON are retained in `test-results/`. Native product evidence is written to `tmp/desktop-workflow/`. A local pass does not establish results on other operating systems or a hosted CI run.

See the [MVP validation record](docs/validation.md) for the completed checks, real-plan evidence, and remaining verification limits.

The [UI restoration record](docs/ux-restoration.md) documents the subsequent reference review and restored interaction decisions. The [PDF worker performance record](docs/pdf-worker-performance.md) describes the rendering refactor and separates passing checks from pending browser/native verification.

## Icon assets

Edit the vector master at [`assets/brand/bluewing.svg`](assets/brand/bluewing.svg), then run `bun run icons:generate`. The script uses the installed Tauri CLI to export the browser SVG/favicons and Windows/macOS icons. Commit the master and generated files together. See [the branding notes](docs/branding.md) for the design, research, and output sizes.

## Development

Named independent Main, phase and change-order takeoffs use project format 10. Recreate older development projects. See [takeoff workflows and CLI/handoff contracts](docs/named-takeoffs.md).

The [Solid 2 repo skill](.agents/skills/solidjs-2/SKILL.md) covers RC-specific APIs and diagnostics. Solid is pinned to `2.0.0-rc.8` with its compatible compiler, renderer, diagnostics, and Vite integration. Keep `bun.lock` and `src-tauri/Cargo.lock` committed. Upgrade the Solid package set deliberately.

`@solidjs/diagnostics` is installed and enabled by `diagnostics: true` in Vite. Development browser tests save its artifacts in `test-results/dev/`. For a manual desktop recording, POST `{"method":"begin"}` to `http://127.0.0.1:1420/__solid/diagnostics`, reproduce the interaction, then POST `{"method":"costs"}` and `{"method":"end"}`. Keep one development window connected while recording. These reports explain reactive updates; browser performance recordings are also needed for PDF parsing, canvas work, and long input delays. Production bundles omit the diagnostics bridge.

Use these Solid artifacts and **Record performance** as the common diagnostics on all three operating systems. Compare product-stage timings and frame gaps across browsers; input-delay, long-task, and long-animation-frame measurements depend on the browser's APIs, with availability recorded in each report. Missing measurements do not mean zero work or delay. Browser-specific profilers can supplement these recordings when investigating an engine-specific problem.

On Windows, after changing PDF rendering, page caching, native byte transfers or canvas painting, build the current web assets and release binaries, then run `bun run test:desktop:performance`. It drives the real WebView2 crosshair while seven cold 36 × 48-inch sheets prepare at 200 DPI. It fails on any visible frame gap above 150 ms and requires preparation to advance during interaction. Reports are saved under `tmp/preparation/current/` before assertions. See [workflow performance checks](docs/workflow-performance.md) for prerequisites and the companion real-plan recording.

PDFium WebAssembly parses and renders PDFs in one dedicated worker per open document. A worker that has only read a small PDF can close it and open the next one, which skips loading the engine again. On Windows, the worker waits for just the ranges PDFium reads. Other desktop sources, and any PDF whose blocking read fails, use 256 KiB cached chunks, combining adjacent requests into native transfers up to 1 MiB. Imports read an immutable file snapshot; saved SQLite assets are streamed once into the same kind of temporary snapshot for fast random access. For those sources, PDFium's availability API requests missing ranges before synchronous parsing; fetched chunks remain available until the document closes, and recovery paths can request the whole file. This is not a constant-memory engine. Pages render on demand and through background preparation. Obsolete foreground renders are cancelled; shared requests retain work still needed by another viewer. Two idle document workers remain reusable and active operations stay pinned. Browser development loads imported asset bytes in full.

The full editor's plan image uses 200 DPI from the PDF's paper dimensions, limited to 100 megapixels and 16,384 pixels per side; sidebar previews use 640 pixels. Page images have a 512 MiB memory budget and previews have a separate 32 MiB budget, excluding images held by viewers after eviction, encoded PNGs, PDF workers and browser/GPU overhead. The main viewer holds one immutable image lease and scales it with high-quality smoothing at every zoom. PDFium uses grayscale text antialiasing with a white page background; LCD text mode is disabled to prevent colored fringes. Recent foreground images have priority over speculative background images. Desktop PNGs live in the OS temporary directory under `bluewing-page-images-v1`, never in or beside the takeoff file. Bluewing does not purge them on project close or reboot; the OS may remove them, and missing or unreadable images are regenerated. Browser development uses disposable Cache Storage instead. Background preparation eventually covers every page, one at a time, and makes previews from full images without another PDF render. Only one PNG encoding job runs per PDF worker to limit simultaneous large page buffers. The footer shows preparation progress and lets the user pause or resume it. Selected-page pixels display before PNG encoding and disk persistence finish. These caches contain source pixels only; overlays and calculations remain live. Worker encoding canvases stay CPU-backed, and native PNG writes use 256 KiB chunks to avoid large synchronous WebView2 copies. Rebuild the native binaries for bridge 9 when updating from an older checkout.

See [the PDF worker performance record](docs/pdf-worker-performance.md) for the current implementation and pending runtime checks. The earlier [desktop performance record](docs/desktop-performance.md) retains historical Bingham measurements for comparison.

Bluewing pins `@embedpdf/engine-runtime` and its WASM package to `3.0.0-next.15`. This prerelease provides physical PDF units, progressive page parsing, exact matrix rendering and widget appearances. Parsing and drawing yield between slices for pause, cancellation and foreground preemption. The WASM binary ships with each complete offline web release, so PDF engine updates use web delivery and require no new native bridge. Cached PNGs decode in a separate lazy worker. Closing a document terminates its worker and settles pending requests. PDF.js remains development-only for the comparison sample and independent fidelity tests. See [PDFium integration and rendering limits](docs/pdfium.md).

Open the project menu and choose **Record performance**, reproduce the slowdown, then choose **Save performance recording** in the status bar. The JSON includes page/cache stages, worker draw/resize/encoding times, frame gaps, and supported browser input-delay and long-task measurements. Capture is bounded and starts only on request. Reports omit plan text, file paths, screenshots, and DOM targets; they include browser/device context and source page IDs. Missing timing APIs are reported explicitly. The CLI offers `performance.start`, `performance.status`, `performance.stop`, and `performance.export`; see [CLI diagnostics](docs/cli.md#performance-recordings).

Activity summaries preserve whole-recording counts, durations, worst completed stages and latest preparation progress after detailed events are overwritten. See the [real-plan before/after comparison](docs/performance-diagnostics-comparison.md) for what the diagnostics detected and what remains unverified.

Recordings also time pointer handling, canvas painting, trace commits, full-page display and CLI commands. Frame summaries count gaps above 17, 33, 50 and 100 ms. A small [workflow performance suite](docs/workflow-performance.md) runs as part of `verify`; use `bun run test:performance` for just tracing, page navigation, navigator search and CLI lookup/view scenarios. The document defines measurement boundaries, budgets and report locations.

`src/core` owns plain TypeScript geometry, measurement, recipes, commands, and accepted state. `src/platform` maps records/assets to storage and orchestrates web updates. `src/app` connects UI and CLI to the session. `src/pdf` and the shared canvas painter serve both drawing and CLI images. Rust in `src-tauri` supplies generic native capabilities.

Use Git checkpoints after relevant checks pass. The old PlanVyper project is a separate reference, never a runtime dependency.
