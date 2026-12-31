# Bluewing device helper

A personal, outbound-only compute process for one hosted project. It can run with the editor closed. It uses PDFium in a worker thread, reads private PDF ranges over HTTPS and returns pixels, text or calculation results to your own agents. It does not run AI models. Closing the process releases its in-memory document cache.

1. Install Node 22.13 or later. Unzip the helper into a private folder.
2. In Bluewing, open Cloud → Agents. Create a read-only MCP key. It works for any project you run a helper for. Save it in a private text file outside source control. A key for a different member cannot accept your jobs.
3. In the unzipped folder run `npm ci --omit=dev`. In Windows PowerShell, `npm.cmd ci --omit=dev` also works.
4. Run `node build/device.mjs https://YOUR-BLUEWING-URL PROJECT-ID PATH-TO-KEY-FILE`. Cloud → Agents has the command with your actual URL and selected project. The last argument is optional if `BLUEWING_MCP_TOKEN` is set in the process environment.
5. Keep this window open. Press Ctrl+C to stop. Revoke the key in Cloud → Agents when finished.

Two jobs can run at once by default. Set `BLUEWING_SLOTS` to 1 through 4 before launch to change that. Use one slot on a low-memory laptop. Each PDF worker retains up to 32 MiB of recent source ranges and 64 MiB of decoded images. A further 16 MiB of source data and 32 MiB of results can be shared across workers in this process. These are cache limits. PDF decoding, calculations, attached originals and images can take more memory. Stop the helper before sharing a machine with someone else.

Only connect to your trusted Bluewing deployment. It can send the helper PDF data and takeoff calculations for the selected project.

## Check both MCP routes

Append `--check` to the command for a one-time test using a personal key. A read-only key with hosted jobs disabled works. Use a project with at least one PDF sheet. Stop other personal helpers for this project first if you want to isolate this computer.

The check opens a temporary authenticated loopback port. It reads the project revision, renders the first page and a detail in parallel on this computer, then requests the same detail through the remote MCP endpoint with device compute required. The last step sends the detail through Bluewing and can reuse cached pixels. It prints timings and where each job ran, then exits. It does not edit the project, invoke a model or request hosted rendering. The service still handles authorization, file reads, activity and usage. Restart without `--check` for normal use.

## Use a PDF you already have

If the original plan is on this computer, append `"--pdf=C:\Plans\Alder Yard.pdf"` to the command. Repeat the option for another file. Select only files you are authorized to share with the chosen project. The helper never scans folders or sends your local path. This is optional.

For newly uploaded sources, the helper checks the bytes it reads against the server's SHA-256 digests of the original upload. A matching range can be rendered directly from disk. The helper still checks access online and can download a small PDF directory. If a part differs, the file is unavailable or the PDF predates these checksums, it reads the required range from private storage. Append `--stats` to see the sizes of source and directory downloads without their content.

## Local desktop MCP clients

The default helper makes outbound connections only. To let desktop agents share its compute pool and receive images directly, add `--listen=45885` at the end of the command. Set the clients' MCP URL to `http://127.0.0.1:45885/mcp`. Use the same private key as the bearer credential. Calls for another project still work, but only this project uses this computer. Use an edit key only if you want these clients to write.

For a smaller tool list use `http://127.0.0.1:45885/mcp?profile=plans`, `?profile=trace` or `?profile=lead`. Pass the project ID, unless the key was limited to one project. Keep the work ID on workspace calls. Profiles only filter discovery. The key's actual access determines who can publish.

The two connections share one model pool for this project. After a save, a personal helper can reuse the previous model and receive only newer changes. A new workspace can start from that same live base. The helper checks revisions before applying each change. If the base has gone, the server can resend the pinned model. A concurrent edit may require a fresh read. Look for `modelSync` on calculations to see whether the helper used a snapshot, a workspace base, changes, or an already current model.

Only loopback connections with the expected Host, a matching bearer token and no browser Origin are accepted. The cloud checks each request, resolves a fixed project revision, authorizes PDF reads, and commits all edits. Local jobs return images or calculations directly. An automatic request can retry via the hosted endpoint. Specify `compute="device"` to prohibit cloud rendering, or `compute="cloud"` for an independent check. Both routes require an internet connection.

## Team compute

An organization owner can issue a **Team helper** key for one project. Run the helper on a trusted computer with this key and no listening port. Other members can explicitly select `compute="team"` for that project's live PDF and estimate requests. A team computer can read the PDF and see live project information included in those jobs. Automatic mode never lends a teammate's computer. Private workspace jobs and preview commands are excluded.

To stop sharing, revoke the team key in Cloud → Agents or close the helper.
