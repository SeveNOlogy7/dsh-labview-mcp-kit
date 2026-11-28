#!/usr/bin/env node
/**
 * stdio shim between the DSH MCP bridge and the LabVIEW MCP server.
 *
 * The bridge spawns this file as `node launch.mjs` (the DSH executable with
 * ELECTRON_RUN_AS_NODE=1). It exists for three reasons:
 *
 *   1. The bridge needs a command that is legal JSON and identical on every
 *      machine. `process.execPath` plus one path under the DSH home is, while an
 *      absolute path to the unpacked runtime is not.
 *   2. The runtime is provisioned after the first start, so the path to the
 *      server only becomes known later. `runtime.json` next to this file carries
 *      it and is rewritten atomically on every install.
 *   3. Without the runtime the bridge must get a short, actionable line on
 *      stderr instead of a stack trace from a missing executable.
 *
 * Generated file: `dsh-labview-mcp-kit` rewrites it on every plugin start, so edits
 * here are overwritten. Change `lib/launch-template.mjs` in the package.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// `0` is a meaningful value here (tests use it to fail fast), so it must not be
// swallowed by `||`. The bridge starts a probe process before the serving one and
// retries on its own, so blocking the first probe for long only delays boot.
const rawWait = process.env.LABVIEW_MCP_LAUNCH_WAIT_MS
const parsedWait = rawWait === undefined || rawWait.trim() === '' ? Number.NaN : Number(rawWait)
const WAIT_MS = Number.isFinite(parsedWait) && parsedWait >= 0 ? parsedWait : 1500
const here = path.dirname(fileURLToPath(import.meta.url))
const statePath = path.join(here, 'runtime.json')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (state === null || typeof state !== 'object' || typeof state.exe !== 'string') return null
    if (state.exe === '') return null
    if (!fs.existsSync(state.exe)) return null
    return state
  } catch {
    return null
  }
}

/**
 * The plugin provisions the runtime in the background at start, so the first
 * probe can arrive before it exists. Wait for it briefly, then fail so the
 * bridge's reconnect loop retries instead of blocking DSH startup.
 */
let state = readState()
const deadline = Date.now() + WAIT_MS
while (state === null && Date.now() < deadline) {
  await sleep(200)
  state = readState()
}

if (state === null) {
  const hint = fs.existsSync(statePath)
    ? `${statePath} points at an executable that is not there`
    : `${statePath} does not exist yet`
  process.stderr.write(
    `[dsh-labview-mcp-kit] the LabVIEW MCP runtime is not installed (${hint}). ` +
      'Call the labview_mcp_install tool once DSH is up, or let the bundle finish ' +
      'provisioning, and the bridge reconnects by itself.\n',
  )
  process.exit(11)
}

const exe = state.exe
const args = Array.isArray(state.args) ? state.args.map(String) : []
const cwd = typeof state.cwd === 'string' && state.cwd !== '' ? state.cwd : path.dirname(exe)

// The bridge writes JSON-RPC to this process and reads JSON-RPC from it. stdout and
// stderr are inherited, so the server's stream reaches the bridge untouched; stdin
// is piped so this process can see it close.
const child = spawn(exe, args, { cwd, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true })

child.on('error', (error) => {
  process.stderr.write(`[dsh-labview-mcp-kit] could not start ${exe}: ${error.message}\n`)
  process.exit(12)
})

// Windows cannot deliver a signal to a process it did not create - the bridge ends
// this shim with TerminateProcess, so no signal handler below ever runs. The piped
// stdin is the one channel that still closes, and its EOF is what tells the real
// server to stop. Without this, every reconnect orphans a LabVIEWMCP.exe that then
// holds the runtime directory against the next install.
let closing = false
function shutdown() {
  if (closing) return
  closing = true
  try {
    child.stdin.end()
  } catch {
    /* already closed */
  }
  try {
    child.kill()
  } catch {
    /* the child may already be gone */
  }
}

child.stdin.on('error', () => {
  /* the server closed its stdin first */
})
process.stdin.on('error', shutdown)
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.stdin.pipe(child.stdin)

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    shutdown()
  })
}

child.on('exit', (code, signal) => {
  if (typeof code === 'number') {
    process.exit(code)
    return
  }
  process.exit(signal === null ? 0 : 1)
})
