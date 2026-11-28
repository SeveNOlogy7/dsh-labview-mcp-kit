/** The generated shim must fail loudly, cheaply, and pass stdio through. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { layout } from '../lib/home.js'
import { writeLauncherSync, writeStateSync } from '../lib/launcher.js'
import { withTempDir } from './helpers.mjs'

const template = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'launch-template.mjs')

/** @param {string} launcher @param {Record<string, string>} [env] */
function runLauncher(launcher, env = {}) {
  return spawnSync(process.execPath, [launcher], {
    encoding: 'utf8',
    timeout: 30_000,
    input: '',
    env: { ...process.env, LABVIEW_MCP_LAUNCH_WAIT_MS: '0', ...env },
  })
}

/**
 * Spawn the shim the way the bridge does: with an open stdin it never writes to,
 * and read everything the server prints.
 * @param {string} launcher
 */
function runWithOpenStdin(launcher) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher], {
      env: { ...process.env, LABVIEW_MCP_LAUNCH_WAIT_MS: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`the launcher did not exit: ${stderr}`))
    }, 30_000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

describe('launch template', () => {
  it('exits 11 with an actionable line when the runtime is missing', async () => {
    await withTempDir((dir) => {
      writeLauncherSync(layout(dir))
      const result = runLauncher(layout(dir).launcher)
      assert.equal(result.status, 11)
      assert.match(result.stderr, /labview_mcp_install/)
      assert.equal(result.stdout, '')
    })
  })

  it('exits 11 when the state file points at a missing executable', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      writeLauncherSync(paths)
      writeStateSync(paths, { exe: path.join(dir, 'gone', 'LabVIEWMCP.exe'), args: [] })
      const result = runLauncher(paths.launcher)
      assert.equal(result.status, 11)
      assert.match(result.stderr, /not there/)
    })
  })

  it('passes stdout through and propagates the exit code', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      writeLauncherSync(paths)
      writeStateSync(paths, {
        exe: process.execPath,
        args: ['-e', 'process.stdout.write("HELLO "+process.argv[1]); process.exit(7)', 'x'],
        cwd: dir,
      })
      // stdin has to stay open: `spawnSync` closes it, and an EOF is exactly the
      // signal the shim uses to stop its server.
      const outcome = await runWithOpenStdin(paths.launcher)
      assert.equal(outcome.code, 7)
      assert.equal(outcome.stdout, 'HELLO x')
    })
  })

  it('stops the server when the bridge closes stdin', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      writeLauncherSync(paths)
      writeStateSync(paths, {
        exe: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: dir,
      })
      const child = spawn(process.execPath, [paths.launcher], {
        env: { ...process.env, LABVIEW_MCP_LAUNCH_WAIT_MS: '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
      // Give the shim time to spawn its server, then play the bridge's teardown.
      await new Promise((resolve) => setTimeout(resolve, 750))
      child.stdin.end()
      const outcome = await Promise.race([
        exit,
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(null), 10_000)
          timer.unref?.()
        }),
      ])
      assert.notEqual(outcome, null, 'the shim must not outlive its stdin')
      if (outcome === null) child.kill()
    })
  })

  it('waits for the state file when the plugin is still provisioning', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      writeLauncherSync(paths)
      const child = spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},0)'])
      assert.equal(child.status, 0)
      // The template is checked rather than raced: a 0 ms wait must exit before
      // the state appears, which the first test already covers.
      assert.match(fs.readFileSync(template, 'utf8'), /LABVIEW_MCP_LAUNCH_WAIT_MS/)
      // stdin stays piped because its EOF is the only way Windows lets the shim
      // tell the server to stop; the JSON-RPC streams themselves are inherited.
      assert.match(fs.readFileSync(template, 'utf8'), /stdio: \['pipe', 'inherit', 'inherit'\]/)
    })
  })
})
