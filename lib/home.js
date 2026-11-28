/**
 * Where this bundle keeps its state.
 *
 * Everything lives under the DSH home, not under the profile, so two profiles
 * share one downloaded runtime and one launcher. The path is also what the
 * cordis patch has to compute for the bridge row: that expression cannot import
 * this module, so it repeats the same rules and a test keeps the two in sync for
 * every environment that matters (an unset home, `~`, a blank `USERPROFILE`,
 * spaces and non-ASCII characters).
 */
import os from 'node:os'
import path from 'node:path'

/** Directory name under the DSH home. Also part of the bridge command line. */
export const RUNTIME_SLUG = 'labview-mcp'

/** @param {NodeJS.ProcessEnv | undefined} env @param {string} key */
function envText(env, key) {
  const value = env?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The user's home directory, by the same precedence the harness uses. Kept to
 * environment variables only, because the patch expression can reach nothing else.
 * @param {NodeJS.ProcessEnv | undefined} env
 */
function homeDir(env) {
  const profile = envText(env, 'USERPROFILE')
  if (profile !== '') return profile
  const drive = envText(env, 'HOMEDRIVE')
  const pathPart = envText(env, 'HOMEPATH')
  if (drive !== '' && pathPart !== '') return `${drive}${pathPart}`
  const home = envText(env, 'HOME')
  if (home !== '') return home
  return os.homedir()
}

/**
 * `~` is a shell convention, not a path: `path.resolve('~/dsh')` produces a
 * directory literally named `~` beside the current one. DSH expands it, so this
 * has to expand it too, or the plugin writes a tree the bridge never spawns.
 * @param {string} value @param {string} home
 */
function expandTilde(value, home) {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return home + value.slice(1)
  return value
}

/**
 * The configured home, expanded but not resolved — `launcherArgument()` needs the
 * same string the patch expression builds.
 * @param {NodeJS.ProcessEnv | undefined} env
 */
function configuredHome(env) {
  return expandTilde(envText(env, 'DSH_HOME'), homeDir(env))
}

/**
 * The DSH home, read from the environment on every call so tests and hosts can
 * override it. Mirrors the harness: `$DSH_HOME`, else `~/.dsh`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function dshHome(env = process.env) {
  const configured = configuredHome(env)
  if (configured !== '') return path.resolve(configured)
  return path.resolve(homeDir(env), '.dsh')
}

/**
 * Every path this bundle reads or writes.
 * @param {string} [home]
 */
export function layout(home = dshHome()) {
  const root = path.join(home, RUNTIME_SLUG)
  const runtime = path.join(root, 'runtime')
  return {
    home,
    root,
    runtime,
    /** The stdio shim the bridge spawns. Written at every plugin start. */
    launcher: path.join(root, 'launch.mjs'),
    /** `{ exe, args, cwd, pin, installedAt }`, read by the launcher. */
    state: path.join(root, 'runtime.json'),
    exe: path.join(runtime, 'bin', 'LabVIEWMCP.exe'),
    /** Upstream ships the release version next to `bin/`. */
    versionFile: path.join(runtime, 'VERSION.txt'),
    downloads: path.join(root, 'downloads'),
    staging: path.join(root, 'staging'),
  }
}

/**
 * The launcher path as the cordis patch computes it: forward slashes, and the
 * same fallbacks the `!!js` expression uses. Kept free of imports so a test can
 * compare it with `layout(...).launcher` for arbitrary environments.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function launcherArgument(env = process.env) {
  const configured = configuredHome(env)
  const base = configured !== '' ? configured : `${homeDir(env)}/.dsh`
  return `${base.replace(/\\/g, '/')}/${RUNTIME_SLUG}/launch.mjs`
}
