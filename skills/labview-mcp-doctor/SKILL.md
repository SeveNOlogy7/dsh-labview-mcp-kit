---
name: labview-mcp-doctor
description: Diagnose a LabVIEW MCP session — launcher, runtime, pin, lock, role documents, bridge and the server's own handshake — and name the one check that matters.
whenToUse: Use when LabVIEW tools are missing from the session, when an `mcp__labview__*` call fails or hangs, after an upgrade, or when `labview_mcp_status` reports something that does not match what you expected.
---

# LabVIEW MCP doctor

Run the doctor before changing anything. It reports twelve checks in dependency
order, so the first `fail` is the cause and the rest are symptoms.

## How to run it

Call the `labview_mcp_doctor` tool with no arguments. It returns the same report
the human sees from `/labview-mcp-doctor`: one line per check, then a verdict.

The twelve checks, in order:

| Check | Passes when | If it fails |
|---|---|---|
| `home` | the state directory exists or can be created | `DSH_HOME` points somewhere unwritable |
| `launcher` | `launch.mjs` exists and matches the shipped template | restart DSH so the bundle rewrites it |
| `runtime` | `runtime/bin/LabVIEWMCP.exe` exists and is ≥ 1 MiB | call `labview_mcp_install` |
| `pin` | `runtime.json` records pin `v3.2.6` and its sha256 | call `labview_mcp_install` to update |
| `version` | `VERSION.txt` agrees with the pin | a hand-placed tree; reinstall |
| `lock` | no `provision.lock`, or the holder is dead | wait, or delete a lock older than 20 min |
| `stale` | no `runtime.old-*` trees | the next install prunes them |
| `cache` | no interrupted `.part` download | the next install resumes |
| `agents` | all eight `bin/claude/agents/*.md` exist | reinstall the runtime |
| `subagents` | a subagent provider is available | select a preset with `tool-subagent`, e.g. `standard` |
| `bridge` | at least one `mcp__labview__*` tool is connected | the bridge reconnects; restart DSH once if not |
| `probe` | the executable completes a JSON-RPC handshake and lists tools | run it in a terminal; check .NET 8 |

## Reading the verdict

- **HEALTHY** — every check passed; anything else that looks wrong is not the bundle's fault.
- **USABLE with warnings** — the session works, one part is missing. Read the warning; the common ones are a stale launcher copy, a pin mismatch, or no subagent provider.
- **BROKEN** — the report ends with one `next:` line naming the single action that fixes it. Do that, then run the doctor again.

## What the doctor does not do

It never downloads, extracts, or repairs anything by itself. `labview_mcp_install`
does that, and it is idempotent, so the safe order is always: doctor → read the
first failure → `labview_mcp_install` → doctor again.

The `probe` check starts the server once, outside the bridge, and kills it after
the handshake. If a LabVIEW MCP server is already running, that is harmless — the
process exits after `tools/list`.

## Reporting back

When you tell the user what was wrong, quote the failing check's line verbatim
and the `next:` advice. Do not summarize several checks into "the runtime is
broken" when the report says something narrower — the point of the doctor is
that it distinguishes a missing runtime from a stale one, a held lock from a
dead one, and a broken server from a missing bridge.
