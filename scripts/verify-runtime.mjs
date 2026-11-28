#!/usr/bin/env node
/**
 * End-to-end check of one install: provision a DSH home, start the generated
 * launcher the way the bridge does, and speak MCP to whatever comes out.
 *
 *   node scripts/verify-runtime.mjs                    # use the real DSH home
 *   node scripts/verify-runtime.mjs --home .tmp/home --zip release.zip --sha256 <digest>
 *
 * Exit code 0 means the handshake, `tools/list` and `lvai_status` all answered.
 * `--home` with `--zip` (and the release's own `--sha256`) is how a new release is
 * checked before the pin is bumped: the real DSH home is not touched.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { dshHome, layout } from '../lib/home.js'
import { writeLauncherSync } from '../lib/launcher.js'
import { PIN, inspect, provision } from '../lib/runtime.js'

const USAGE = `usage: node scripts/verify-runtime.mjs [options]

  --home <dir>      DSH home to provision (default: the real one)
  --zip <file>      release archive to install instead of downloading
  --sha256 <hex>    digest the archive must have (default: the pinned one)
  --url <url>       download URL override
  --timeout <secs>  per-request timeout (default 60)
  -h, --help        this text`

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = { home: null, zip: null, url: null, sha256: null, timeoutMs: 60_000, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === '--home') {
      options.home = path.resolve(value)
      index += 1
    } else if (flag === '--zip') {
      options.zip = path.resolve(value)
      index += 1
    } else if (flag === '--sha256') {
      options.sha256 = String(value ?? '')
        .trim()
        .toLowerCase()
      index += 1
    } else if (flag === '--url') {
      options.url = value
      index += 1
    } else if (flag === '--timeout') {
      options.timeoutMs = Number(value) * 1000
      index += 1
    } else if (flag === '--help' || flag === '-h') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${flag}`)
    }
  }
  return options
}

let steps = 0
/** @param {string} name @param {unknown} [detail] */
function step(name, detail) {
  steps += 1
  console.log(`  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** Minimal newline-delimited JSON-RPC client for one stdio server. */
class StdioClient {
  /** @param {import('node:child_process').ChildProcess} child */
  constructor(child) {
    this.child = child
    this.buffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.stderr = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.consume(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk
      if (this.stderr.length > 4000) this.stderr = this.stderr.slice(-4000)
    })
  }

  /** @param {string} chunk */
  consume(chunk) {
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line !== '') {
        try {
          this.dispatch(JSON.parse(line))
        } catch {
          // A server that logs to stdout would break the stream; ignore noise.
        }
      }
      newline = this.buffer.indexOf('\n')
    }
  }

  /** @param {any} message */
  dispatch(message) {
    if (message.id === undefined || message.id === null) return
    const waiter = this.pending.get(message.id)
    if (waiter === undefined) return
    this.pending.delete(message.id)
    clearTimeout(waiter.timer)
    if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`))
    else waiter.resolve(message.result)
  }

  /** @param {string} method @param {Record<string, unknown>} params @param {number} timeoutMs */
  request(method, params, timeoutMs) {
    const id = this.nextId
    this.nextId += 1
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(`${payload}\n`)
    })
  }

  /** @param {string} method @param {Record<string, unknown>} params */
  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  kill() {
    try {
      this.child.kill()
    } catch {
      /* already gone */
    }
  }
}

/** @param {string} text */
function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return 0
  }

  const home = options.home ?? dshHome()
  const paths = layout(home)
  console.log(`home      ${home}`)
  console.log(`pin       ${PIN.version} (${PIN.sha256.slice(0, 16)}...)`)
  console.log(`archive   ${options.zip ?? options.url ?? 'pinned release'}`)
  console.log('')

  writeLauncherSync(paths)
  step('launcher written', paths.launcher)

  const before = inspect(paths)
  const forced = options.zip !== null || options.url !== null
  if (before.current && !forced) {
    step('runtime already current', before.installedVersion ?? PIN.version)
  } else {
    await provision(paths, {
      force: forced,
      runtimeZip: options.zip ?? undefined,
      runtimeUrl: options.url ?? undefined,
      runtimeSha256: options.sha256 ?? undefined,
      log: (line) => console.log(`    - ${line}`),
    })
    step('runtime provisioned', inspect(paths).installedVersion ?? 'unknown version')
  }

  const env = { ...process.env, LABVIEW_MCP_LAUNCH_WAIT_MS: '30000' }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  const child = spawn(process.execPath, [paths.launcher], {
    cwd: paths.root,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  })
  const client = new StdioClient(child)
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  let exitCode = 0

  try {
    const started = Date.now()
    const init = await client.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'dsh-labview-mcp-kit-verify', version: '1.0.0' },
      },
      options.timeoutMs,
    )
    client.notify('notifications/initialized', {})
    step('initialize', `${init.serverInfo?.name} ${init.serverInfo?.version} (${Date.now() - started} ms)`)

    const list = await client.request('tools/list', {}, options.timeoutMs)
    const tools = list.tools ?? []
    step('tools/list', `${tools.length} tools`)
    if (tools.length === 0) throw new Error('the server exposed no tools')
    if (!tools.some((tool) => tool.name === 'lvai_status')) throw new Error('lvai_status is missing from tools/list')

    const status = await client.request('tools/call', { name: 'lvai_status', arguments: {} }, options.timeoutMs)
    const text = (status.content ?? []).map((part) => part.text ?? '').join('\n')
    const parsed = parseJson(text)
    step('lvai_status', parsed?.serverVersion ? `server ${parsed.serverVersion}` : 'answered')
    if (parsed?.ok === false) throw new Error(`lvai_status reported a failure: ${text.slice(0, 400)}`)
    console.log('')
    console.log(text.trim().split('\n').slice(0, 24).join('\n'))
  } catch (error) {
    exitCode = 1
    console.error('')
    console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
    if (client.stderr.trim() !== '') console.error(`server stderr: ${client.stderr.trim().slice(-1200)}`)
  } finally {
    client.kill()
    const result = await exited
    if (exitCode === 0 && typeof result.code === 'number' && result.code !== 0 && result.signal === null) {
      console.error(`FAILED: the server exited with ${result.code}`)
      exitCode = 1
    }
  }

  console.log('')
  console.log(exitCode === 0 ? `ok — ${steps} checks passed` : 'not ok')
  process.exitCode = exitCode
  return exitCode
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
