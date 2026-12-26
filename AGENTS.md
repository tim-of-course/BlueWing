# Bluewing

Bluewing is imperial only. Store lengths in decimal feet and show feet and inches in the UI. Do not add metric units, conversions or options.

YAGNI is a high priority. Add code, checks, and dependencies when they directly support the current product or the requested development tooling.

Read [docs/restart-brief.md](docs/restart-brief.md) for product decisions. Consult [docs/restart-reference-map.md](docs/restart-reference-map.md) only for the old behavior relevant to the task.

For Solid components, reactive state, Solid dependencies, or frontend verification, read [.agents/skills/solidjs-2/SKILL.md](.agents/skills/solidjs-2/SKILL.md) before editing. Use the installed Solid 2 APIs and preserve the pinned package set during unrelated work.

Use [README.md](README.md) for setup and verification. Keep geometry, measurement, and calculation logic independent of Solid and native adapters.

Run browser tests, native builds, and desktop tests through the guarded commands in [README.md](README.md#verify). Keep the resource guard enabled and browser tests at one worker. On a resource refusal or stop, continue lightweight work and report which checks did not run; retry heavy work only after resources recover.

If another checkout is using the heavy slot, set `BLUEWING_HEAVY_WAIT_SECONDS=120` for the pending command to avoid repeated status checks. This waits only for the slot.
