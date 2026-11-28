# Changelog

The bundle's own version. The LabVIEW MCP runtime it installs is pinned separately
(`PIN.version` in [`lib/runtime.js`](lib/runtime.js), currently v3.2.6).

## 1.1.1 — 2026-11-28

### Fixed

- **The settings page came back 404 after a restart.** The route asked the host for its
  `connection` service once, during activation, and gave up when the answer was "not yet":
  the web app mounts that service from its own rows, so any bundle-order shift (installing
  another plugin is enough) can activate this bundle first, and the page then belonged to a
  process that never registered it. The registration now also waits for the service through
  `inject`, and `labview_mcp_status` reports the state it really reached, including a late
  registration.

## 1.1.0 — 2026-11-28

### Added

- **Settings page** — `Settings → LabVIEW MCP`. Shows the twelve doctor checks with a
  `HEALTHY` / `USABLE` / `BROKEN` verdict, and one row per LabVIEW role where a preferred
  model can be pinned from the live provider catalog. Pins live in
  `<DSH home>/labview-mcp/agents.json` and are read on every delegation, so a change
  applies to the next child without a restart. A role left at `(inherit)` sends no
  `agentOptions` and follows the parent's model.
- **`/labview-mcp-doctor` command, `labview-mcp-doctor` skill and `labview_mcp_doctor` tool** —
  twelve checks in dependency order (`home → launcher → runtime → pin → version → lock →
  stale → cache → agents → subagents → bridge → probe`) so the first failure is the cause and
  the rest are symptoms. `probe: true` starts the server once and really handshakes.
- **Eight LabVIEW role agents** — `labview_agent` delegates to the upstream role documents
  (`labview-vi-generator`, `-vi-editor`, `-class-generator`, `-caraya-unit-test`,
  `-lunit-unit-test`, `-vitester-unit-test`, `-dqmh-module`, `-doc-generator`) without adding
  a preset to the picker: the child composes from the caller's preset.
- **`agent models` and `settings page` lines** in `labview_mcp_status`, so a page that never
  registered is visible instead of silent.

### Changed

- `toolCallTimeoutMs` raised to 300 s: VI generation regularly exceeds two minutes.
- The launcher stops the server when the bridge closes stdin, instead of leaving an orphan
  that holds the runtime lock.

### Fixed

- `applySetting` rejected the page's own `get` request with 400.
- Runtime swap is rename-based with restore, so a locked executable no longer leaves a
  gutted tree that still reports itself as ready.
- A second DSH window no longer races the first into the runtime directory
  (`provision.lock`, 20-minute staleness).

## 1.0.0 — 2026-11-27

### Added

- Provisions the official Zuehlke `labview-mcp` release (sha256-verified, 1 MiB executable
  floor) and mounts it through `@deepseek-ai/dsh-mcp-client`; no bundled binary, no manual
  configuration, no restart.
- `labview_tools`, `labview_mcp_status`, `labview_mcp_install` — 124 bridged tools stay
  hidden until revealed (`reveal: core | none | all`), so the 124 schemas (~70k tokens) never
  land in a system prompt.
- Generation-safe stdio launcher (`<DSH home>/labview-mcp/launch.mjs`) with an atomic state
  file, and `scripts/verify-runtime.mjs` for a headless end-to-end check.
