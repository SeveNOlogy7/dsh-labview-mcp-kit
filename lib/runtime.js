/**
 * Pinned upstream release, download, digest check and extraction.
 *
 * The server is a single self-contained Windows executable published by
 * Zuehlke/labview-mcp; it is not vendored in this package because the archive is
 * 62 MB and the DSH plugin registry has to stay small. The pin below is the
 * whole integrity story: the archive is only unpacked when its SHA-256 matches,
 * and the state file records which pin produced the installed tree.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { downloadFile, sha256File } from './download.js'
import { readStateSync, writeStateSync } from './launcher.js'

/** Upstream release this bundle installs. */
export const PIN = Object.freeze({
  version: '3.3.0',
  repository: 'Zuehlke/labview-mcp',
  url: 'https://github.com/Zuehlke/labview-mcp/releases/download/v3.3.0/labview-mcp.zip',
  sha256: 'e816d1d2d921c7d4e4259bf980cbdd2829b66073fac8e70005254810e16f47fd',
  bytes: 65_236_450,
})

/** Name inside the archive that proves the extraction worked. */
const EXECUTABLE_RELATIVE = path.join('bin', 'LabVIEWMCP.exe')

/**
 * The shipped executable is ~85 MB. A tiny file is a truncated download, an
 * antivirus stub or a half-deleted tree: calling that "installed" would send the
 * bridge into 30 failed reconnect attempts instead of one clear message.
 */
const MIN_EXECUTABLE_BYTES = 1 << 20

/** Every subprocess here is a local archiver; it either finishes or is hung. */
const SUBPROCESS_TIMEOUT_MS = 600_000

/** @param {string} file */
function statSize(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/** @param {string} file */
function isFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * What is on disk right now, without touching it.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
export function inspect(paths) {
  const state = readStateSync(paths)
  const size = statSize(paths.exe)
  const ready = size >= MIN_EXECUTABLE_BYTES
  let version = null
  if (ready) {
    try {
      version = fs.readFileSync(paths.versionFile, 'utf8').trim().split(/\r?\n/)[0] || null
    } catch {
      version = null
    }
  }
  const pinned = typeof state?.pin === 'object' && state.pin !== null ? state.pin : null
  return {
    ready,
    exe: paths.exe,
    bytes: size,
    installedVersion: typeof pinned?.version === 'string' ? pinned.version : null,
    upstreamVersionFile: version,
    installedAt: typeof state?.installedAt === 'string' ? state.installedAt : null,
    source: typeof state?.source === 'string' ? state.source : null,
    /**
     * The installed tree came from the pin this package ships today. Both halves
     * are needed: a rebuild can keep the digest of the archive it replaces, and
     * the version then lives only in `pin.version`.
     */
    current: ready && pinned?.sha256 === PIN.sha256 && pinned?.version === PIN.version && state?.format === 1,
    state,
  }
}

/**
 * Bytes already fetched for the pinned archive, for progress reporting.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
export function downloadProgress(paths) {
  const archive = path.join(paths.downloads, `labview-mcp-${PIN.version}.zip`)
  const partial = `${archive}.part`
  const done = statSize(archive)
  if (done > 0) return { bytes: done, total: PIN.bytes, partial: false, path: archive }
  const partialBytes = statSize(partial)
  if (partialBytes > 0) return { bytes: partialBytes, total: PIN.bytes, partial: true, path: partial }
  return null
}

/** @param {string} command @param {string[]} args */
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    let settled = false
    const finish = (settle) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle()
    }
    // A hung archiver must not hold the process-wide `inFlight` promise forever:
    // every later install would answer "in progress" until DSH restarts.
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      finish(() => reject(new Error(`${path.basename(command)} did not finish within ${Math.round(SUBPROCESS_TIMEOUT_MS / 1000)} s and was killed`)))
    }, SUBPROCESS_TIMEOUT_MS)
    timer.unref?.()
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => finish(() => reject(new Error(`${path.basename(command)} failed to start: ${error.message}`))))
    child.on('exit', (code) => {
      if (code === 0) {
        finish(resolve)
        return
      }
      finish(() =>
        reject(
          new Error(
            `${path.basename(command)} exited with ${code}${stderr.trim() === '' ? '' : `: ${stderr.trim().split(/\r?\n/).slice(-3).join(' ')}`}`,
          ),
        ),
      )
    })
    if (typeof options.onStdout === 'function') {
      child.stdout?.on('data', (chunk) => options.onStdout(String(chunk)))
    } else {
      child.stdout?.resume()
    }
  })
}

/**
 * Unpack `archive` into `target`. Windows 10+ and every supported macOS ship
 * bsdtar, which reads zip; PowerShell is the fallback on Windows only.
 * @param {string} archive @param {string} target
 */
async function extract(archive, target) {
  await fsp.mkdir(target, { recursive: true })
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
  if (process.platform === 'win32' && !fs.existsSync(tar)) {
    await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${target.replace(/'/g, "''")}' -Force`,
    ])
    return
  }
  await run(tar, ['-xf', archive, '-C', target])
}

/**
 * The archive root is `bin/`, `docs/`, `VERSION.txt`. Tolerate one wrapping
 * directory so a future release that zips its own folder still works.
 * @param {string} staging
 */
function findArchiveRoot(staging) {
  if (isFile(path.join(staging, EXECUTABLE_RELATIVE))) return staging
  let entries
  try {
    entries = fs.readdirSync(staging, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(staging, entry.name)
    if (isFile(path.join(candidate, EXECUTABLE_RELATIVE))) return candidate
  }
  return null
}

/**
 * Move the freshly extracted tree into place without ever deleting the working
 * one first. On Windows the rename fails while `LabVIEWMCP.exe` is still running;
 * deleting before renaming would then leave neither tree behind, while a stale
 * `runtime.json` keeps claiming the install is healthy.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {string} root
 * @param {(message: string) => void} log
 */
async function swapRuntime(paths, root, log) {
  await fsp.mkdir(path.dirname(paths.runtime), { recursive: true })
  const retired = `${paths.runtime}.old-${process.pid}-${Date.now()}`
  let moved = false
  if (fs.existsSync(paths.runtime)) {
    try {
      await fsp.rename(paths.runtime, retired)
      moved = true
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `cannot replace ${paths.runtime}: ${detail}. Close any running LabVIEWMCP.exe (or restart DSH) and call labview_mcp_install again.`,
      )
    }
  }
  try {
    await fsp.rename(root, paths.runtime)
  } catch (error) {
    if (moved) await fsp.rename(retired, paths.runtime).catch(() => {})
    throw error
  }
  for (const stale of staleRuntimes(paths)) {
    await fsp.rm(stale, { recursive: true, force: true }).catch((error) => {
      log(`could not delete the previous runtime at ${stale}: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
}

/**
 * Leftovers from an earlier swap whose delete was blocked by a running server.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
function staleRuntimes(paths) {
  const base = path.basename(paths.runtime)
  try {
    return fs
      .readdirSync(path.dirname(paths.runtime), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${base}.old-`))
      .map((entry) => path.join(path.dirname(paths.runtime), entry.name))
  } catch {
    return []
  }
}

/**
 * Two DSH windows can provision at the same time. They would share one `.part`
 * file and one staging tree, so the work is serialized through a lock file with
 * a stale timeout (a crashed window must not block the next one forever).
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {(message: string) => void} log
 * @returns {Promise<() => Promise<void>>}
 */
async function acquireProvisioningLock(paths, log) {
  const lock = path.join(paths.root, 'provision.lock')
  await fsp.mkdir(paths.root, { recursive: true })
  const deadline = Date.now() + 120_000
  for (;;) {
    try {
      await fsp.writeFile(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' })
      return async () => {
        await fsp.rm(lock, { force: true }).catch(() => {})
      }
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
      let age = 0
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs
      } catch {
        continue
      }
      if (age > 20 * 60_000) {
        log('removing a stale provisioning lock')
        await fsp.rm(lock, { force: true }).catch(() => {})
        continue
      }
      if (Date.now() > deadline) {
        throw new Error(`another DSH window is already installing the LabVIEW MCP runtime (${lock}); retry in a minute`)
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
}

/**
 * Provision, or confirm the runtime is already there.
 *
 * Idempotent and safe to call concurrently: the caller shares one in-flight run
 * per process through `provisionOnce`, and separate processes serialize on the
 * lock file.
 *
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {{ force?: boolean, runtimeZip?: string | null, runtimeUrl?: string | null, runtimeSha256?: string | null, log?: (message: string) => void }} [options]
 */
export async function provision(paths, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const release = await acquireProvisioningLock(paths, log)
  try {
    return await provisionInner(paths, options)
  } finally {
    await release()
  }
}

/**
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {{ force?: boolean, runtimeZip?: string | null, runtimeUrl?: string | null, runtimeSha256?: string | null, log?: (message: string) => void }} [options]
 */
async function provisionInner(paths, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const startedAt = Date.now()
  const url = typeof options.runtimeUrl === 'string' && options.runtimeUrl.trim() !== '' ? options.runtimeUrl.trim() : PIN.url
  const expected = (typeof options.runtimeSha256 === 'string' && options.runtimeSha256.trim() !== ''
    ? options.runtimeSha256.trim()
    : PIN.sha256
  ).toLowerCase()
  const current = inspect(paths)
  if (
    current.ready &&
    current.state?.pin?.sha256 === expected &&
    current.state?.pin?.version === PIN.version &&
    options.force !== true
  ) {
    return { changed: false, ...inspect(paths), elapsedMs: Date.now() - startedAt }
  }

  await fsp.mkdir(paths.downloads, { recursive: true })
  let source = null
  let archive = null

  const local = typeof options.runtimeZip === 'string' ? options.runtimeZip.trim() : ''
  if (local !== '') {
    archive = path.resolve(local)
    if (!isFile(archive)) throw new Error(`runtimeZip does not exist: ${archive}`)
    source = `file:${archive}`
    log(`using the local archive ${archive}`)
  } else {
    archive = path.join(paths.downloads, `labview-mcp-${PIN.version}.zip`)
    const cached = isFile(archive) && (await sha256File(archive)) === expected
    if (cached) {
      log(`reusing the verified archive ${archive}`)
    } else {
      log(`downloading ${url}`)
      let lastLog = 0
      await downloadFile(url, archive, {
        timeoutMs: 180_000,
        onProgress: (bytes, total) => {
          const now = Date.now()
          if (now - lastLog < 4000) return
          lastLog = now
          const of = total === null ? '' : ` of ${(total / 1e6).toFixed(1)} MB`
          log(`${(bytes / 1e6).toFixed(1)} MB${of}`)
        },
      })
    }
    source = url
  }

  const bytes = statSize(archive)
  log(`verifying sha256 of ${path.basename(archive)} (${bytes} bytes)`)
  const actual = await sha256File(archive)
  if (actual !== expected) {
    // A downloaded archive that fails the pin is junk AND poisons the cache, so
    // remove it here instead of promising the user that something was discarded.
    let note
    if (archive.startsWith(paths.downloads + path.sep)) {
      await fsp.rm(archive, { force: true }).catch(() => {})
      note = ' The downloaded archive was deleted; call labview_mcp_install to fetch it again.'
    } else {
      note = ' The local archive was left untouched; fix runtimeZip or runtimeSha256.'
    }
    throw new Error(`sha256 mismatch for ${path.basename(archive)}: expected ${expected}, got ${actual}.${note}`)
  }

  const staging = path.join(paths.staging, `run-${process.pid}-${Date.now()}`)
  await fsp.rm(staging, { recursive: true, force: true })
  try {
    log('extracting')
    await extract(archive, staging)
    const root = findArchiveRoot(staging)
    if (root === null) throw new Error(`the archive does not contain ${EXECUTABLE_RELATIVE}`)
    await swapRuntime(paths, root, log)
  } finally {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {})
  }

  if (!isFile(paths.exe)) throw new Error(`extraction finished without ${paths.exe}`)

  const state = writeStateSync(paths, {
    exe: paths.exe,
    args: [],
    cwd: path.dirname(paths.exe),
    pin: { version: PIN.version, sha256: expected, url },
    source,
    installedAt: new Date().toISOString(),
  })
  log(`installed LabVIEW MCP ${PIN.version} at ${paths.exe}`)
  return { changed: true, state, elapsedMs: Date.now() - startedAt, ...inspect(paths) }
}

/** @type {Promise<unknown> | null} */
let inFlight = null

/**
 * One provisioning run per process, so the boot-time warm start and an explicit
 * `labview_mcp_install` never fight over the staging directory.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {Parameters<typeof provision>[1]} [options]
 */
export function provisionOnce(paths, options = {}) {
  if (inFlight === null) {
    inFlight = provision(paths, options).finally(() => {
      inFlight = null
    })
  }
  return inFlight
}

/** True while a provisioning run is in progress in this process. */
export function provisioning() {
  return inFlight !== null
}
