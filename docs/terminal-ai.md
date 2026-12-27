# Terminal AI

Use an AI you already run on a computer with terminal access. That computer needs permission to run the CLI, reach your Bluewing site over HTTPS and save private files. Bluewing can stay open on a different computer or phone. Your AI host still controls model usage, tool approvals, image viewing and how long it runs. A browser chat with no such terminal can use the remote MCP connector instead.

## Connect once per project

1. After signing in to the web app, choose **Start with Wingman** and select or create a project. In an open project choose **Connect AI app**. Choose **Terminal AI**.
2. On the AI’s computer, put the appropriate standalone build on PATH as `bluewing-cloud` (`bluewing-cloud.exe` on Windows). Alternatively, select **download the CLI for Node.js 22+** and save it somewhere permanent. For that version use `node /path/to/bluewing-cloud.mjs` in place of `bluewing-cloud` below. The file has no npm dependencies. Use the same account and machine that will run the AI. The existing desktop `bluewing` launcher is independent.
3. Choose **Devices and cached results only** if this connection should never request new hosted renders or calculations. Choose **Create setup prompt** and paste the prompt into the AI. If the command is missing, the prompt includes the direct Node download URL for the AI’s machine. Do not install a similarly named registry package. Keep the setup panel open. Each prompt works once and expires after ten minutes.
4. Check that you initiated this request, the machine is yours and the code shown by your terminal matches the code in Bluewing. A computer supplies its own name. If in doubt, deny the request. Only click **Allow terminal** after confirming the match.
5. Tell your AI “Approved”. It can run `status` and `hello`. The first hello appears in Wingman. Retries reuse the same message. With a viewer account the AI can confirm access in its own chat and cannot send Wingman replies.

Ask the AI to check Wingman for new messages or to review a sheet. The CLI cannot start or wake the AI. If an AI chat ends, reopen the AI and tell it to use the saved Bluewing connection. You can close setup once approved.

## What is shared

A device can read the selected project, its plans, your Wingman conversation and the shared assembly library. Editors grant **Propose changes**. The AI can prepare drafts, send replies and create restricted workers. Review proposals in **Cloud → Agents** before applying them. Neither the terminal nor its workers can publish edits. Connections last up to 90 days. Reconnect after expiry. Revoke a lost device in **Cloud → Agents**. Revoking the lead also revokes its workers.

Connections are bearer credentials stored in your account’s `.bluewing-cloud` folder. Keep it out of shared directories and source control. POSIX uses private directory and file permissions. Windows relies on your user profile permissions. Treat a terminal with unrestricted access to these files as trusted. A process that can read the lead’s files can use its access. Use separate accounts or sandboxed credential directories for untrusted workers. Set `BLUEWING_CLOUD_HOME` to a private directory when isolation is needed. Remove local images when finished. Revoking a connection does not remove downloaded files.

## Command examples

```sh
bluewing-cloud connections
bluewing-cloud status
bluewing-cloud tools
bluewing-cloud tools sheet_render
bluewing-cloud call project_read
bluewing-cloud call sheet_render --file regions.json
bluewing-cloud wait --after 0 --seconds 60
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

Use a single lead to read Wingman and send replies. `wait` uses bounded server waits up to 25 seconds at a time and a total deadline of 1–300 seconds. It returns on a message, pause or timeout. Save the last processed message ID and pass it as `--after` on resume. Read through all pages using the returned `next` cursor. The wait returns only user messages and advances past the agent’s own replies. A final message read can take up to 15 seconds beyond the wait deadline. The server’s unread indicator is advisory. Avoid processing the same question twice if the agent restarts.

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
