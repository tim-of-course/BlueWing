# Estimator workspace and mobile review

## Build proposal

Give the estimator one row of permanent controls. Leave the plan visible while moving between sheets, checking a wall, and asking a question. On a phone, opening the same cloud project should lead straight to the plan. A reviewer can follow the wall into 3D, ask Wingman about it, and get back to the same spot with one tap.

This proposal is implemented in the interface PR against the cloud branch. It uses the same web app, project, permissions, calculation engine, and Wingman conversation. It needs no new app install, project conversion, AI subscription, or hosted service. The pilot changes only when a build from this branch is deployed.

## Start with Wingman

After signing in, choose **Start with Wingman**. Pick an existing project or create an empty one. You can have the first conversation before importing a drawing. If a project link opened the plan directly, use **Wingman → Connect AI app** or the project menu (**More** on a phone).

1. Choose **ChatGPT**, **Claude** or **Other app**. Copy the URL and follow the link to the app’s settings. Check your [ChatGPT workspace support](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) or [Claude connector permissions](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) if you cannot add a server. Keep your personal Bluewing sign-in key out of chat.
2. Check the app on the Bluewing approval screen. It will be able to open every project in your organization. **Propose changes** lets an agent reply and prepare drafts without publishing changes. **Edit live projects** also lets it change and create projects, upload plans and import `.bluewing` files. **Read only** keeps replies in the external AI chat. Viewers have read-only access.
3. Enable Bluewing in your AI chat. Copy the test prompt from setup and send it there. Approve the message if requested. Open Wingman when a new reply arrives. Only a new incoming message changes the panel to **New reply in Wingman**. Another agent on the same private conversation could also send it, so check the reply itself.

For the next question, send a message in Wingman. Ask your AI to “check Wingman” if it is idle. Setup does not run a model in the background. Reopen setup from **Wingman options → Connect AI app**. Use **Settings → Agents** for advanced settings and revocation.

The native desktop app offers a local connection prompt for agents that can run commands on the same computer. Keep Bluewing open while the agent works.

## Desktop

Two stacked control rows become one 50 px header. The project name opens the file menu. The active takeoff stays visible on the left, workspace views are in the middle, and edit history and tools are on the right. The hosted app has a **Settings** gear and a **Project settings** entry in the project menu. Connection warnings appear only when sync needs attention. A narrow window drops secondary icons and shortens long names.

| To do this                                                             | Go here                                                                                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Open, reopen, rename or close a job                                    | Project name. Create a job from the start screen.                                                                                    |
| Switch phases or change orders                                         | Active takeoff. Use the adjacent settings button to create, rename, copy or delete.                                                  |
| See the plan, model, both, or material totals                          | **Plan**, **3D**, **Split**, **Quantities**. **Q** still switches between quantities and the drawing workspace.                      |
| Navigate sheets or groups                                              | Sheets pane. Click the sheet name at the bottom or press **Ctrl/⌘ K** to search by number or name. The arrows retrace viewed sheets. |
| Find assemblies, construction, formal review, or annotation visibility | **Tools**                                                                                                                            |
| Draw, measure, calibrate, or annotate                                  | Existing tool rail and keyboard shortcuts                                                                                            |
| Duplicate or delete                                                    | Select an item to reveal these actions at the bottom.                                                                                |
| Zoom to the sheet or selection                                         | Controls in the corner of the plan                                                                                                   |
| Choose a model angle or display                                        | Controls on the model. **Model filters** holds page scope, level, role, material and alignment.                                      |
| See storage, manage connectors, or review agent drafts                 | **Settings** in the hosted app                                                                                                       |
| Send diagnostics                                                       | Project name → **Record performance**. Save from the status bar.                                                                     |

Preserve the estimator's mouse choices. On the plan the wheel zooms around the pointer. Middle-drag or Space-drag pans. Left-drag retains selection and drawing behavior. In the model, left-drag orbits, middle-drag or Shift-drag pans, and right-drag or the wheel zooms. Keep pinning, hover previews, resize handles, compact tree rows and saved panel widths. Keep the current edit visible if the window narrows while a draft is open.

## Phone walkthrough

1. Open a shared project link and sign in. To find another job, open **Settings** and search the project names. **Project files and history** holds imports, downloads, copies and recovery. Tap the sheet title to search the set, switch takeoffs, or narrow the visible categories. The subtitle identifies the takeoff and project.
2. In **Plan**, use one finger to pan and pinch to zoom. Tap an item to see its measurement, groups and calculated materials. **Fit selection** frames it above the card. Use **Fit** to see the whole sheet again.
3. In **3D**, drag to orbit, pinch to zoom, and use two fingers to pan. Tap a member for its material and source. **Show on plan** selects the source on its sheet. Switching away releases the model renderer. Reopening 3D on the same sheet restores the last inspected view.
4. Tap **Ask Wingman** on a plan item or model member. Mark up the captured view or leave it as is. **Done** adds it to a message draft. **Cancel** returns to the item. Only **Send** shares the message. Use **Wingman** at the bottom to start with a question or revisit the conversation.
5. Tap the thumbnail in a reply. **My view** restores the previous workspace. An unread count stays on the Wingman button when a reply arrives while reviewing.
6. Open **More → Quantities**. Each material shows the order amount, waste and rounding, category, pieces and status. **Show on plan** takes you to the drawing sources. The export choices stay folded until requested.
7. **More** also holds annotation visibility, project actions and **Open full editor**. Use the project menu to **Return to review**. The full editor works best with a pointer and a larger screen.

Opening a project in the review layout always starts on its plan, even after closing the last job in 3D. The review layout opens below 720 CSS pixels and on primary touch screens up to 1,100 CSS pixels wide, including phone landscape. It prevents accidental drawing edits. It is a navigation mode. Cloud roles and connector permissions still govern access. **Tools → Review** remains the separate workflow for authoring snippets and formal review marks.

Wingman uses the existing connected agent. A message can wait in the conversation until the agent reads it. Opening this UI does not start an AI process or buy inference. The hosted project link carries a project ID. Keep personal access keys separate.

## Performance and storage

- Sheet history checks the current workspace snapshot for existing sheet IDs. Going back or forward does not need a full project copy.
- The full editor retains the existing 200 DPI page images, size limits, and preparation queue.
- Mobile review limits the overview to 2,048 pixels on the long side. Plan and 3D reuse the same overview. Automatic background preparation is held while reviewing. The retained non-preview page cache has a 32 MiB budget. A Wingman thumbnail can reuse a sufficiently sharp overview. A cache miss cannot decode a master larger than the budget for that thumbnail. Total process memory also includes live views, the PDF engine, and model data.
- After 140 ms without camera motion, render a sharper crop only if it adds detail. Clip it to the paper, use the screen's pixel density, and cap the result at 2,048 pixels. Paint the crop under the same live takeoff and annotation layers. Keep the overview during movement or a failed crop and cancel stale requests.
- These renders use the browser's PDF worker. Pan, pinch and inspection do not call the hosted MCP renderer or write project revisions. Opening files, synchronizing the project, and exchanging messages still require the hosted service. Device memory, PDF complexity, network access and WebGL 2 support still matter.

## What we verified

In the Windows desktop app, the cold preparation test starts an unfinished path and moves the pointer while seven generated 36″ × 48″ sheets render at 200 DPI. All seven sheets completed in each of three runs. The largest frame gaps measured 18.6, 18.8 and 18.8 ms on this machine against a 150 ms ceiling. The test checks the position of the drawn crosshair. The Pause control stays in place when the first pointer press starts background work.

The hosted test opens the same two-sheet project in Chromium and Firefox against a local Cloudflare Worker, using a 390 × 844 CSS pixel viewport. The drawing measures 36″ × 24″. The full editor uses a 7,200 px image. Both browsers used a 2,048 px review image, then drew a clipped region when the test zoomed in. The region's long side measured 1,438 px at 2× in Chromium and 720 px at 1× in Firefox. These are source image dimensions for that view. No claim about phone memory or frame rate follows from those sizes.

The reviewer checks a 24′ wall, attaches a marked-up view, visits 3D with a question still in the composer, then sends it. A scoped MCP client checks the arrow position and retrieves its PNG with \`wingman_image\`. A deterministic reply links to another crop. The test follows it, restores the camera, taps a modeled member, cancels a second message, and opens the source on the plan. The final project read still reports revision 1.

Chromium exercises multi-touch pan and pinch on the plan, drawing an arrow with a finger, and orbit and pinch on the model. The editor tests in Chromium, Firefox and Linux WebKit cover the sheet and takeoff picker and a simulated reduction of the visual viewport while typing. Only Chromium runs the native multi-pointer simulation. Physical-device and subscriber tests remain separate.

Linux WebKit passed the 24 packaged workflows. Its offline handoff test blocks HTTP and HTTPS and verifies zero requests because Playwright's WebKit offline switch also blocks local file reads. Two development checks missed their thresholds on both this branch and the parent cloud commit `d88dbd6` in Ubuntu 26.04 on WSL.

- The embedded-font image had 1.226 times the non-white pixels of the independent PDF.js render. The limit is 1.2. The prepared PNG and temporary crop matched PDFium's output pixel for pixel. WebKit passed the font comparison with a virtual display.
- During drawing and panning over 300 traces, the 95th percentile frame gap reached 52 ms here and 48 ms in a focused parent run, above the 33 ms limit. Pointer processing and canvas paint each measured 1 ms at the 95th percentile in the first run. These WSL measurements do not establish performance on a physical phone.

## Acceptance checks

| Scenario                          | Expected result                                                                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop keyboard and pointer      | Escape dismisses a menu, view switching respects drafts, and the established selection, pan, zoom, annotation and undo workflows pass.                            |
| Small screen and rotation         | At 320×568, 390×844, 844×390 and 768×1024 the three destinations, sheet picker, filters and composer fit. A desktop draft remains editable across the breakpoint. |
| Inspect a shared estimate         | Pick a wall on A1.01, compare it in 3D and return to the correct drawing. Reviewing leaves project geometry and revision unchanged.                               |
| Real message path                 | Send a view to a scoped test MCP client. Receive a reply with a different plan region. The unread badge, linked view and return trip work.                        |
| Coverage still needed on hardware | Safari on an iPhone and Chrome on Android, with the software keyboard, notches, browser chrome, backgrounding, large scanned jobs and a real subscriber's agent.  |

Run `bun run verify` for the editor. For the local hosted build follow the [cloud setup](../cloud/README.md) and run `bun run test:cloud phone-review`. The hosted test creates a synthetic two-sheet QA project, connects a proposal-only MCP client, checks a deterministic reply and revokes its key. It does not contact a model provider.
