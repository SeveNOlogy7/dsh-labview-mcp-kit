/**
 * Materializing the stdio shim and the state file it reads.
 *
 * Both writes happen at plugin start, before the bridge row activates, so the
 * launcher always exists when the bridge probes it. Both are synchronous on
 * purpose: `apply()` must finish before the next patch row loads.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** The shipped template, copied verbatim to `<home>/labview-mcp/launch.mjs`. */
export const LAUNCHER_TEMPLATE = path.join(HERE, 'launch-template.mjs')

/** Bumped when the meaning of `runtime.json` changes. */
export const STATE_FORMAT = 1

/**
 * Write the launcher, skipping the write when the bytes already match.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @returns {{ written: boolean, path: string }}
 */
export function writeLauncherSync(paths) {
  const source = fs.readFileSync(LAUNCHER_TEMPLATE, 'utf8')
  fs.mkdirSync(path.dirname(paths.launcher), { recursive: true })
  let current = null
  try {
    current = fs.readFileSync(paths.launcher, 'utf8')
  } catch {
    current = null
  }
  if (current === source) return { written: false, path: paths.launcher }
  fs.writeFileSync(paths.launcher, source)
  return { written: true, path: paths.launcher }
}

/**
 * Write `runtime.json` atomically: the launcher polls it from another process.
 *
 * A fixed `.tmp` name would let two DSH windows write into the same file and then
 * rename each other's half-written bytes into place, so the temp name carries the
 * pid and the bytes are flushed before the rename.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {Record<string, unknown>} state
 */
export function writeStateSync(paths, state) {
  const payload = { format: STATE_FORMAT, updatedAt: new Date().toISOString(), ...state }
  fs.mkdirSync(path.dirname(paths.state), { recursive: true })
  const temporary = `${paths.state}.${process.pid}.tmp`
  const handle = fs.openSync(temporary, 'w')
  try {
    fs.writeFileSync(handle, `${JSON.stringify(payload, null, 2)}\n`)
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
  try {
    fs.renameSync(temporary, paths.state)
  } catch (error) {
    fs.rmSync(temporary, { force: true })
    throw error
  }
  return payload
}

/**
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @returns {Record<string, any> | null}
 */
export function readStateSync(paths) {
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.state, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}
