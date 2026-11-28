/**
 * The doctor: one pass over everything that can make a LabVIEW MCP session
 * unusable, with a verdict a human can act on.
 *
 * It exists because "the tools are missing" has six different causes — no
 * launcher, no runtime, a pin mismatch, a half-finished download, a lock held by
 * another window, a server that cannot start — and the status tool, which is
 * meant for the model, reports state without ranking it. The checks here run in
 * dependency order and the first `fail` is the one that matters: a missing
 * runtime makes the bridge and the probe meaningless, so the report says so
 * instead of listing five symptoms of one cause.
 *
 * `lib/index.js` owns the two surfaces: a `/labview-mcp-doctor` command for the
 * human and a bundled `labview-mcp-doctor` skill for the model. Both call
 * `diagnose()`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { agentDocuments } from './agents.js'
import { PIN, downloadProgress, inspect, provisioning } from './runtime.js'

/** Older than this and the lock belongs to a window that died. */
const LOCK_STALE_MS = 20 * 60 * 1000
const DEFAULT_PROBE_TIMEOUT_MS = 15_000

const LEVEL_ORDER = { ok: 0, warn: 1, fail: 2 }

/** @param {'ok'|'warn'|'fail'} level @param {string} id @param {string} detail */
function check(level, id, detail) {
  return { id, level, detail }
}

/** @param {string} file */
function bytesOf(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/** @param {string} file */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * A launcher that does not match the shipped template is a stale copy from an
 * older bundle version — it will still start the right executable, but it will
 * not carry a fix either, so this is a warning, not a failure.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
function checkLauncher(paths) {
  if (!fs.existsSync(paths.launcher)) {
    return check('fail', 'launcher', `missing — ${paths.launcher}; restart DSH so the bundle can write it`)
  }
  const deployed = readText(paths.launcher)
  const template = readText(fileURLToPath(new URL('./launch-template.mjs', import.meta.url)))
  const size = bytesOf(paths.launcher)
  if (template !== null && deployed !== template) {
    return check('warn', 'launcher', `present (${size} bytes) but differs from the shipped template — restart DSH to refresh it`)
  }
  return check('ok', 'launcher', `present (${size} bytes)`)
}

/**
 * Leftover `.old-*` trees come from `swapRuntime()` and only waste disk; they are
 * pruned on the next successful install.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
function checkStale(paths) {
  let names = []
  try {
    names = fs.readdirSync(paths.root).filter((name) => name.startsWith('runtime.old-'))
  } catch {
    return check('ok', 'stale', 'nothing left over')
  }
  if (names.length === 0) return check('ok', 'stale', 'nothing left over')
  return check('warn', 'stale', `${names.length} leftover tree(s) under ${paths.root}; the next install prunes them`)
}

/**
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
function checkLock(paths) {
  const file = path.join(paths.root, 'provision.lock')
  let raw = null
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return check('ok', 'lock', 'no provisioning lock')
  }
  let age = null
  try {
    age = Date.now() - fs.statSync(file).mtimeMs
  } catch {
    age = null
  }
  if (age !== null && age > LOCK_STALE_MS) {
    return check('warn', 'lock', `stale lock from ${Math.round(age / 60000)} min ago (${raw?.trim() ?? 'no owner'}); the next install ignores it`)
  }
  return check('fail', 'lock', `another window is installing right now (${raw?.trim() ?? 'no owner'}) — wait for it to finish`)
}

/**
 * Cached archives are normal; a `.part` means a download was interrupted.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
function checkCache(paths) {
  const progress = downloadProgress(paths)
  if (progress === null) return check('ok', 'cache', 'no cached download')
  const size = `${Math.round(progress.bytes / 1024)} KB`
  if (progress.partial) return check('warn', 'cache', `interrupted download (${size}) — the next install resumes from the archive cache`)
  return check('ok', 'cache', `archive cached (${size})`)
}

/**
 * Ask the installed server to introduce itself. This is the only check that
 * proves the executable actually runs on this machine.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {number} timeoutMs
 */
async function probeServer(paths, timeoutMs) {
  const exe = paths.exe
  return await new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
    let child = null
    let settled = false
    let buffer = ''
    let serverVersion = null
    const timer = setTimeout(() => finish(check('fail', 'probe', `no answer within ${timeoutMs} ms — the server started but did not complete the handshake`)), timeoutMs)

    /** @param {ReturnType<typeof check>} result */
    function finish(result) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child?.kill()
      } catch {
        /* already gone */
      }
      resolve(result)
    }

    function send(message) {
      try {
        child?.stdin.write(`${JSON.stringify(message)}\n`)
      } catch {
        finish(check('fail', 'probe', 'the server closed its input before the handshake finished'))
      }
    }

    try {
      child = spawn(exe, [], { cwd: path.dirname(exe), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      finish(check('fail', 'probe', `could not start ${exe}: ${error instanceof Error ? error.message : String(error)}`))
      return
    }
    child.on('error', (error) => finish(check('fail', 'probe', `could not start ${exe}: ${error.message}`)))
    child.on('exit', (code) => {
      if (!settled) finish(check('fail', 'probe', `the server exited with code ${code} before completing the handshake`))
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.id === 1) {
          const info = message.result?.serverInfo
          serverVersion = typeof info?.version === 'string' ? info.version : null
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
        } else if (message.id === 2) {
          const tools = Array.isArray(message.result?.tools) ? message.result.tools.length : 0
          finish(
            tools > 0
              ? check('ok', 'probe', `server answered: ${tools} tools${serverVersion === null ? '' : `, version ${serverVersion}`}`)
              : check('warn', 'probe', 'server answered but published no tools'),
          )
        }
      }
    })
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-labview-mcp-kit-doctor', version: '1' } },
    })
  })
}

/**
 * @param {{
 *   paths: ReturnType<typeof import('./home.js').layout>,
 *   bridgeTools?: number,
 *   subagentService?: boolean,
 *   probe?: boolean,
 *   timeoutMs?: number,
 * }} options
 */
export async function diagnose(options) {
  const { paths } = options
  const bridgeTools = Number.isFinite(options.bridgeTools) ? Number(options.bridgeTools) : 0
  const subagentService = options.subagentService === true
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_PROBE_TIMEOUT_MS
  const snapshot = inspect(paths)
  const checks = []

  // 1. home: the directory the launcher and the runtime live in.
  try {
    fs.mkdirSync(paths.root, { recursive: true })
    checks.push(check('ok', 'home', paths.root))
  } catch (error) {
    checks.push(check('fail', 'home', `cannot create ${paths.root}: ${error instanceof Error ? error.message : String(error)}`))
  }

  // 2. launcher, 3. runtime, 4. pin, 5. version file.
  checks.push(checkLauncher(paths))
  if (!snapshot.ready) {
    checks.push(check('fail', 'runtime', `NOT installed at ${paths.exe}${bytesOf(paths.exe) > 0 ? ' (file is too small to be the server)' : ''}`))
  } else {
    checks.push(check('ok', 'runtime', `${snapshot.exe} (${Math.round(snapshot.bytes / (1024 * 1024))} MB)`))
  }
  if (!snapshot.ready) {
    checks.push(check('warn', 'pin', `cannot verify pin v${PIN.version} without an installed tree`))
  } else if (snapshot.current) {
    checks.push(check('ok', 'pin', `v${PIN.version} sha256 ${PIN.sha256.slice(0, 12)}… matches runtime.json`))
  } else {
    checks.push(check('warn', 'pin', `installed tree does not match pin v${PIN.version} — run labview_mcp_install to update it`))
  }
  const versionFile = snapshot.upstreamVersionFile
  if (!snapshot.ready) checks.push(check('warn', 'version', 'no VERSION.txt without an installed tree'))
  else if (versionFile !== null && !versionFile.includes(PIN.version))
    checks.push(check('warn', 'version', `VERSION.txt says ${versionFile}, the pin is v${PIN.version}`))
  else checks.push(check('ok', 'version', versionFile === null ? 'no VERSION.txt in the release' : versionFile))

  // 6. lock, 7. leftovers, 8. download cache.
  checks.push(checkLock(paths))
  checks.push(checkStale(paths))
  checks.push(checkCache(paths))

  // 9. role documents, 10. delegation service.
  const documents = agentDocuments(paths)
  checks.push(
    documents.present.length === documents.total
      ? check('ok', 'agents', `${documents.present.length}/${documents.total} role documents present`)
      : check(
          'warn',
          'agents',
          `${documents.present.length}/${documents.total} role documents — ${snapshot.ready ? 'run labview_mcp_install to restore them' : 'install the runtime first'}`,
        ),
  )
  checks.push(
    subagentService
      ? check('ok', 'subagents', 'delegation service available')
      : check('warn', 'subagents', 'no subagent provider in this session — labview_agent cannot start a child'),
  )

  // 11. bridge, 12. probe.
  checks.push(
    bridgeTools > 0
      ? check('ok', 'bridge', `${bridgeTools} mcp__labview__* tools connected`)
      : check('warn', 'bridge', 'no bridged LabVIEW tool yet — the bridge reconnects on its own; restart DSH once if it does not'),
  )
  if (options.probe === true) {
    if (!snapshot.ready) {
      checks.push(check('warn', 'probe', 'skipped: no executable to start'))
    } else if (provisioning()) {
      checks.push(check('warn', 'probe', 'skipped: a provisioning run is in progress'))
    } else {
      checks.push(await probeServer(paths, timeoutMs))
    }
  } else {
    checks.push(check('ok', 'probe', 'skipped (status only)'))
  }

  const worst = checks.reduce((level, entry) => (LEVEL_ORDER[entry.level] > LEVEL_ORDER[level] ? entry.level : level), 'ok')
  return {
    ok: worst !== 'fail',
    level: worst,
    checks,
    text: renderReport(paths, checks, worst),
  }
}

/**
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {Array<{ id: string, level: string, detail: string }>} checks
 * @param {'ok'|'warn'|'fail'} worst
 */
export function renderReport(paths, checks, worst) {
  const marks = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' }
  const lines = []
  lines.push('dsh-labview-mcp-kit — doctor')
  lines.push(`home: ${paths.root}`)
  lines.push('')
  for (const entry of checks) lines.push(`${marks[entry.level] ?? entry.level}  ${entry.id.padEnd(10)} ${entry.detail}`)
  lines.push('')
  const failures = checks.filter((entry) => entry.level === 'fail')
  if (failures.length > 0) {
    lines.push(`verdict: BROKEN — ${failures.length} blocking problem${failures.length === 1 ? '' : 's'}: ${failures.map((entry) => entry.id).join(', ')}`)
    lines.push(`next: ${failureAdvice(failures[0].id)}`)
  } else if (worst === 'warn') {
    const warnings = checks.filter((entry) => entry.level === 'warn')
    lines.push(`verdict: USABLE with ${warnings.length} warning${warnings.length === 1 ? '' : 's'} — ${warnings.map((entry) => entry.id).join(', ')}`)
  } else {
    lines.push('verdict: HEALTHY — every check passed')
  }
  return lines.join('\n')
}

/** @param {string} id */
function failureAdvice(id) {
  switch (id) {
    case 'home':
      return 'point DSH_HOME at a writable directory and restart DSH'
    case 'launcher':
      return 'restart DSH once so the bundle writes the launcher'
    case 'runtime':
      return 'run labview_mcp_install (or restart DSH and let it provision in the background)'
    case 'lock':
      return 'wait for the other window, or delete provision.lock if it is older than 20 minutes'
    case 'probe':
      return 'run the executable from a terminal to see its error, and check the .NET 8 runtime is installed'
    default:
      return 'read the failing check above; labview_mcp_status has the full state'
  }
}
