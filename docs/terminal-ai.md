# Terminal AI

Use an AI you already run on a computer with terminal access. That computer needs permission to run the CLI, reach your Bluewing site over HTTPS and save private files. Bluewing can stay open on a different computer or phone. Your AI host still controls model usage, tool approvals, image viewing and how long it runs. A browser chat with no such terminal can use the remote MCP connector instead.

## Connect once

1. After signing in to the web app, choose **Start with Wingman** and select or create a project. In an open project choose **Connect AI app**. Choose **Terminal AI**.
2. Select **In Wingman** (default) or **My AI chat**. Choose **Copy prompt** and paste it into the AI chat. The AI downloads the dependency-free CLI from your Bluewing site and runs it with Node.js 22+. No registry package is required. You can leave setup or reload. Reopen **Terminal AI** on the same project to resume the request for up to one hour.
3. Approve your computer in Bluewing. Check the device and, if shown by your AI, its code. Deny unexpected requests. For editors, **Allow live edits, new projects and uploads** is checked by default. Clear it to require review before applying changes. **Connection options** includes a switch to restrict rendering and calculations to devices and cached results.
4. The command waits for approval and confirms access. In **My AI chat**, your AI confirms the project name and continues in its regular chat. In **In Wingman**, the CLI posts one greeting and your AI starts listening. Viewers use their AI chat.

## Where to talk

Use **My AI chat** for long tasks and ongoing work in your usual thread. Project tools and editing permissions stay available. Switching to this mode ends pending Wingman waits for this project and stops new in-app messages. It does not cancel edits or move the transcript.

Choose **In Wingman** for a conversation alongside plans or 3D views. When a wait ends, Bluewing offers a resume prompt. Your AI may be working, or its host may have ended the turn. After five idle minutes the terminal wait ends. If needed, use **Copy resume prompt** in the project and paste it into the original AI thread. There is no need to pair again. The choice is saved per member and project across devices.

The prompt identifies a pending request. It does not grant access. If your AI host stops the command or five minutes pass before approval, it can repeat the same command from the same account. A retry reuses the connection and greeting. Another machine requires its own prompt. A terminal with a standalone build can run `bluewing-cloud connect <setup URL> --wait`. Without `--wait`, `connect` only registers the request and returns the matching code. Use `status` and `hello` after approval in that case.

Bluewing cannot wake an idle AI. If a chat ends, reopen the AI and ask it to use the saved connection and check Wingman.

## Work on any project

One connection covers every project in your organization, including new ones. Commands use the project you connected from. Pass `projectId` from `project_list` to use another. Wingman messages stay with their project.

With live edits allowed, your AI can also do the following. Workers cannot create projects or issue upload links, but they can use `upload`.

- Start a job with `project_create`. A name already used by an open project is refused.
- Add PDF plans with `plan_upload`. Each page becomes a sheet after the current ones.
- Send a long edit from a `.json` file with a `plan_upload` link. The uploader returns a `commandsId`. Pass it in place of `commands` to preview the edit with `estimate`, then to save it with `project_edit` or `work_edit`. Sending the file changes nothing by itself. Bluewing holds up to 300 commands per file for three days, for your connections only.
- Store a takeoff's handoff document with a `plan_upload` link and `--takeoff <takeoffId>`. It can be up to 25 MB and replaces the one stored for that takeoff. People open it from the project menu. Project copies and [`archive.py`](../cloud/scripts/archive.py) backups do not include it, so keep the file too.
- Bring in desktop files with `project_import`. Each `.bluewing` file becomes a new project.

The Terminal AI program also has shorter [`create` and `upload` commands](#upload-drawings-and-start-projects). The two upload tools work from any AI app and return an uploader and a private link that lasts one hour. The AI runs them on the computer that has the files, with Node.js 22.13 or later. No browser has to be open. The link can only send files, never read them or edit the takeoff, and it ends when you revoke the connection. If an upload is interrupted, repeat the same command with the same link. Plans that already arrived are not added twice. Pausing agents stops plan uploads to that project. A repeated `.bluewing` import makes another project.

An AI app with no terminal can create projects, but it can't run the uploader. It gives you a page to open and drop the files on.

Connections made before this change keep their one project. Connect again to cover them all.

## What is shared

A device can read every project, its plans, your Wingman conversations, your organization's skills and the shared assembly library. Editors can choose **Propose changes** by clearing the live edits checkbox. The AI can prepare drafts, send replies and create restricted workers. Review proposals in **Settings → Agents** before applying them. With live editing enabled, the AI and its workers can edit any project directly and [upload PDFs to it](#upload-drawings-and-start-projects). The lead can also start projects and, if you are an owner, [change your organization's skills](cloud-pilot.md#give-agents-your-companys-standards). Connections last up to 90 days. Reconnect after expiry. Revoke a lost device in **Settings → Agents**. Revoking the lead also revokes its workers.

Connections are bearer credentials stored in your account’s `.bluewing-cloud` folder. Keep it out of shared directories and source control. POSIX uses private directory and file permissions. Windows relies on your user profile permissions. Treat a terminal with unrestricted access to these files as trusted. A process that can read the lead’s files can use its access. Use separate accounts or sandboxed credential directories for untrusted workers. Set `BLUEWING_CLOUD_HOME` to a private directory when isolation is needed. Remove local images when finished. Revoking a connection does not remove downloaded files.

## Command examples

```sh
bluewing-cloud connections
bluewing-cloud status
bluewing-cloud tools
bluewing-cloud tools sheet_render
bluewing-cloud call project_read
bluewing-cloud call sheet_render --file regions.json
bluewing-cloud wait --after 0 --seconds 100
bluewing-cloud call wingman_send --file reply.json
bluewing-cloud logout
```

For ongoing conversation the lead runs `listen --after ID` after the greeting and `reply --after ID --stdin` with a JSON text object after each user question. Use the returned `next` for the next call. Reply sends once per cursor and waits again. A question arriving during an answer stays in the queue. To send a final answer without waiting, use `call wingman_send`. The `--chat` option on connect skips the greeting and wait guidance.

With multiple saved connections, pass `--connection ID` on every command or set `BLUEWING_CONNECTION` for that process. The ID is the identifier returned by `connect` or `worker`. Use `status` to confirm the organization, project and access level. A pending connection cannot run tools. To clear an expired or denied request, run `logout` for that ID. If the server cannot be reached, revoke in the web app and retry logout once online.

Use a UTF-8 JSON object via `--file` or `--stdin`. Read tool schemas with `tools NAME` and edit payload schemas with `call command_guide`. The CLI fills in the project you connected from when you leave out `projectId`. For example, after replacing the sheet ID, use this as `regions.json`.

```json
{ "regions": [{ "sheetId": "sheet", "maxDimension": 1024 }] }
```

An example `reply.json` for an editor’s connection follows.

```json
{ "text": "Which floor should I review first?" }
```

Tool output is JSON. Read `result` and any `additional` blocks, including unread notices and saved image paths. A nonzero exit indicates failure. For a write, the CLI prints the operation ID to stderr before sending. If the outcome is uncertain, supply that exact `operationId` in the same input when retrying. A new ID can duplicate a write. Give every new operation a fresh ID. On throttling wait a minute.

## Upload drawings and start projects

Both commands need a connection with live edits allowed. A **Propose changes** or viewer connection is refused.

```sh
bluewing-cloud upload "Architectural.pdf" "Structural.pdf"
bluewing-cloud create "5072 Dutch Bros Coffee New Build"
bluewing-cloud upload "Architectural.pdf" --project PROJECT_ID
```

`upload` adds every page of each PDF as a sheet after the ones already in the project you connected from, or the one you pass with `--project`, in the order you list the files. It reads page sizes and labels on your computer with the editor's PDF reader, a 5 MB module it downloads from your Bluewing site for that run. It uses no render allowance. A PDF can be up to 768 MB and 2,000 pages, and counts toward the organization's storage. If an upload is interrupted, run it again with the same file. It sends the file again if needed and never adds a page twice. A file with another name or changed contents is a new drawing. An agent cannot replace an existing sheet or its scale this way, and pausing agents on a project stops uploads to it. It also stops `create` from a terminal set up in that project.

`create` starts a project in the same organization and returns its `projectId`. Workers cannot create projects. A name already used by an open project is refused. A connection limited to one project instead saves a **separate connection** for the new one, with the same member, compute restriction and expiry. Use the returned `connection` with `--connection`. It is revoked separately, so revoking the first connection does not end it.

## Lead and workers

Use a single lead to read Wingman and send replies. `wait` uses bounded server waits up to 25 seconds at a time and a total deadline of 1–300 seconds. It returns on a message, pause or timeout, and sleeps through project edits. Prefer `--seconds 100` while waiting: it takes about 36 turns an hour instead of 144 at the default 25, and ends inside the two minutes that Claude Code allows a command by default. Codex returns control of a long command after at most 30 seconds and can keep polling it. Use a shorter wait if your AI host stops commands sooner. A stopped wait loses nothing when it resumes from the last processed ID. Save the last processed message ID and pass it as `--after` on resume. Read through all pages using the returned `next` cursor. The wait returns only user messages and advances past the agent’s own replies. A final message read can take up to 15 seconds beyond the wait deadline. The server’s unread indicator is advisory. Avoid processing the same question twice if the agent restarts.

The lead starts work using `call work_start`, then runs `worker` for each trusted subagent that needs a separate credential. Pass the returned connection ID and the assigned `workId` to that agent. Each worker must pass its own connection ID and include the workspace ID on workspace calls. Use unique queue worker names. A lead can create up to 64 active worker credentials. Workers expire after 24 hours or with their lead, whichever comes first. The worker command prints a non-secret worker ID to stderr before contacting the service. Retry with `worker --worker-id UUID` after an uncertain result. Repeat the same connect command to recover a dropped pairing response. Workers inherit the lead’s access and compute restrictions and cannot use Wingman or mint other connections. They share the member’s project and draft permissions. Work allocation within that project is a coordination convention, not a workspace access boundary. Use `logout` for each worker when done. Logging out a lead removes its local worker profiles as well.

## Packaging and deployment

Apply all D1 migrations, through **0012_terminal_home.sql**, before rolling out this Worker. Pairing fails without it. Follow the [cloud runbook](../cloud/README.md) to build and deploy the matching UI and Worker. The hosted build includes the downloadable JavaScript files at `/bluewing-cloud.mjs` and `/bluewing-upload.mjs`, and the PDF reader for `upload` at `/bluewing-pdf.mjs`. The CLI trusts the pilot origin and local HTTP on 127.0.0.1. For another deployment explicitly configure `BLUEWING_TRUSTED_ORIGIN` with the verified HTTPS origin, without a trailing slash.

Run these from the repository root. The native build emits executables and SHA-256 files in `cloud/build/cli`, separate from the web assets. You can append one or more targets such as `windows-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64` or `linux-arm64`. These are unsigned engineering builds. Sign and test on the target OS before public distribution.

```sh
bun scripts/heavy.ts -- node cloud/cli/package.mjs
bun scripts/heavy.ts -- node cloud/tests/terminal.mjs
bun scripts/heavy.ts -- node cloud/tests/uploads.mjs
bun scripts/heavy.ts -- node cloud/tests/upload-links.mjs
bun scripts/heavy.ts -- node cloud/tests/terminal.mjs cloud/build/cli/bluewing-cloud-windows-x64.exe
bun run test:cloud terminal.cloud
```

The last five commands need the local QA Worker, renderer, database and owner account from the runbook. They create synthetic projects and revoke temporary credentials. Use only a separate QA workspace.

For an end-to-end check with a signed-in Codex installation, set `BLUEWING_TEST_CODEX=1` and run `bun run test:cloud wingman-codex.cloud --project=chromium` in a separate QA workspace. This optional test uses model quota, the clipboard and Codex automatic command review. It sends only the copied setup prompt to Codex. The test closes setup, reopens it, approves the terminal and asks a fresh question through Wingman. It verifies two replies separated by a wait renewal, then switches chats to release the listener. Set `BLUEWING_TEST_CHAT=1` to test a regular chat connection instead. Both tests revoke access. Set `BLUEWING_SLOW_APPROVAL=1` to delay approval by 75 seconds. The QA chat capture is saved under `output/`.
