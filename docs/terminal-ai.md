# Terminal AI

Use an AI you already run on a computer with terminal access. That computer needs permission to run the CLI, reach your Bluewing site over HTTPS and save private files. Bluewing can stay open on a different computer or phone. Your AI host still controls model usage, tool approvals, image viewing and how long it runs. A browser chat with no such terminal can use the remote MCP connector instead.

## Connect once per project

1. After signing in to the web app, choose **Start with Wingman** and select or create a project. In an open project choose **Connect AI app**. Choose **Terminal AI**.
2. Choose **Copy prompt** and paste it into the AI chat. The AI downloads the dependency-free CLI from your Bluewing site and runs it with Node.js 22+. No registry package is required. You can leave setup or reload. Reopen **Terminal AI** on the same project to resume the request for up to one hour.
3. Approve your computer in Bluewing. Check the device and, if shown by your AI, its code. Deny unexpected requests. For editors, **Allow live edits to this project** is checked by default. Clear it to require review before applying changes. **Connection options** includes a switch to restrict rendering and calculations to devices and cached results.
4. The command waits for approval, confirms access and sends one greeting. Send your question in Wingman. A viewer can confirm read access in the AI chat only.

The prompt identifies a pending request. It does not grant access. If your AI host stops the command or five minutes pass before approval, it can repeat the same command from the same account. A retry reuses the connection and greeting. Another machine requires its own prompt. A terminal with a standalone build can run `bluewing-cloud connect <setup URL> --wait`. Without `--wait`, `connect` only registers the request and returns the matching code. Use `status` and `hello` after approval in that case.

Bluewing cannot wake an idle AI. If a chat ends, reopen the AI and ask it to use the saved connection and check Wingman.

## What is shared

A device can read the selected project, its plans, your Wingman conversation and the shared assembly library. Editors can choose **Propose changes** by clearing the live edits checkbox. The AI can prepare drafts, send replies and create restricted workers. Review proposals in **Cloud → Agents** before applying them. With live editing enabled, the AI and its workers can edit the selected project directly. Connections last up to 90 days. Reconnect after expiry. Revoke a lost device in **Cloud → Agents**. Revoking the lead also revokes its workers.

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

With multiple saved connections, pass `--connection ID` on every command or set `BLUEWING_CONNECTION` for that process. The ID is the identifier returned by `connect` or `worker`. Use `status` to confirm the organization, project and access level. A pending connection cannot run tools. To clear an expired or denied request, run `logout` for that ID. If the server cannot be reached, revoke in the web app and retry logout once online.

Use a UTF-8 JSON object via `--file` or `--stdin`. Read tool schemas with `tools NAME` and edit payload schemas with `call command_guide`. The CLI inserts the sole authorized project ID when the tool takes one. For example, after replacing the sheet ID, use this as `regions.json`.

```json
{ "regions": [{ "sheetId": "sheet", "maxDimension": 1024 }] }
```

An example `reply.json` for an editor’s connection follows.

```json
{ "text": "Which floor should I review first?" }
```

Tool output is JSON. Read `result` and any `additional` blocks, including unread notices and saved image paths. A nonzero exit indicates failure. For a write, the CLI prints the operation ID to stderr before sending. If the outcome is uncertain, supply that exact `operationId` in the same input when retrying. A new ID can duplicate a write. Give every new operation a fresh ID. On throttling wait a minute.

## Lead and workers

Use a single lead to read Wingman and send replies. `wait` uses bounded server waits up to 25 seconds at a time and a total deadline of 1–300 seconds. It returns on a message, pause or timeout, and sleeps through project edits. Prefer `--seconds 100` while waiting: it takes about 36 turns an hour instead of 144 at the default 25, and ends inside the two minutes that Claude Code allows a command by default. Codex returns control of a long command after at most 30 seconds and can keep polling it. Use a shorter wait if your AI host stops commands sooner. A stopped wait loses nothing when it resumes from the last processed ID. Save the last processed message ID and pass it as `--after` on resume. Read through all pages using the returned `next` cursor. The wait returns only user messages and advances past the agent’s own replies. A final message read can take up to 15 seconds beyond the wait deadline. The server’s unread indicator is advisory. Avoid processing the same question twice if the agent restarts.

The lead starts work using `call work_start`, then runs `worker` for each trusted subagent that needs a separate credential. Pass the returned connection ID and the assigned `workId` to that agent. Each worker must pass its own connection ID and include the workspace ID on workspace calls. Use unique queue worker names. A lead can create up to 64 active worker credentials. Workers expire after 24 hours or with their lead, whichever comes first. The worker command prints a non-secret worker ID to stderr before contacting the service. Retry with `worker --worker-id UUID` after an uncertain result. Repeat the same connect command to recover a dropped pairing response. Workers inherit project and compute restrictions and cannot use Wingman or mint other connections. They share the member’s project and draft permissions. Work allocation within that project is a coordination convention, not a workspace access boundary. Use `logout` for each worker when done. Logging out a lead removes its local worker profiles as well.

## Packaging and deployment

Apply D1 migration **0007_terminals.sql** before rolling out this Worker. Older Workers do not implement terminal pairing. Follow the [cloud runbook](../cloud/README.md) to build and deploy the matching UI and Worker. The hosted build includes the downloadable JavaScript file at `/bluewing-cloud.mjs`. The CLI trusts the pilot origin and local HTTP on 127.0.0.1. For another deployment explicitly configure `BLUEWING_TRUSTED_ORIGIN` with the verified HTTPS origin, without a trailing slash.

Run these from the repository root. The native build emits executables and SHA-256 files in `cloud/build/cli`, separate from the web assets. You can append one or more targets such as `windows-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64` or `linux-arm64`. These are unsigned engineering builds. Sign and test on the target OS before public distribution.

```sh
bun scripts/heavy.ts -- node cloud/cli/package.mjs
bun scripts/heavy.ts -- node cloud/tests/terminal.mjs
bun scripts/heavy.ts -- node cloud/tests/terminal.mjs cloud/build/cli/bluewing-cloud-windows-x64.exe
bun run test:cloud terminal.cloud
```

The last three commands need the local QA Worker, renderer, database and owner account from the runbook. They create synthetic projects and revoke temporary credentials. Use only a separate QA workspace.

For an end-to-end check with a signed-in Codex installation, set `BLUEWING_TEST_CODEX=1` and run `bun run test:cloud wingman-codex.cloud --project=chromium` in a separate QA workspace. This optional test uses model quota, the clipboard and Codex automatic command review. It sends only the copied setup prompt to Codex. The test closes setup, reopens it, approves the terminal and asks a fresh question through Wingman. It verifies the AI’s reply contains the project name and a random code before revoking access. Set `BLUEWING_SLOW_APPROVAL=1` to delay approval by 75 seconds. The QA chat capture is saved under `output/`.
