/** Shared fixtures for the bundle tests: no network, no real DSH, no real LabVIEW. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Create a throwaway directory and remove it afterwards.
 * @param {(dir: string) => Promise<void> | void} run
 */
export async function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-labview-mcp-kit-'))
  try {
    await run(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Point `$DSH_HOME` at `dir` for the duration of `run`, so `apply()` writes into
 * the fixture instead of the real profile.
 * @template T
 * @param {string} dir
 * @param {() => Promise<T> | T} run
 * @returns {Promise<T>}
 */
export async function withDshHome(dir, run) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

/**
 * A stand-in for the host: the pieces of `ctx` the plugin touches, plus the
 * registries the assertions read. `guard` and `restrict` hand back releasing
 * disposers that unregister themselves, so a test can prove that unloading the
 * bundle leaves nothing behind.
 *
 * `subagents` (optional) is the delegation service; when it is passed, `inject`
 * behaves like the real one and only calls back once EVERY requested name
 * resolves — a two-service injection must not fire early.
 *
 * @param {{ bridged?: string[], subagents?: any, routes?: boolean }} [options]
 */
export function fakeHost(options = {}) {
  /** @type {Map<string, any>} */
  const registered = new Map()
  /** @type {any[]} */
  const restrictions = []
  /** @type {((execution: any) => string | undefined)[]} */
  const guards = []
  /** @type {Map<string, Function>} */
  const handlers = new Map()
  const warnings = []
  const subagents = options.subagents ?? null

  const tools = {
    schemas: () => [...registered.keys()].map((name) => ({ name, description: `bridged ${name}` })),
    register: (definition) => {
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
    guard: (fn) => {
      guards.push(fn)
      return () => {
        const index = guards.indexOf(fn)
        if (index >= 0) guards.splice(index, 1)
      }
    },
  }
  const scoped = {
    tools: {
      ...tools,
      restrict: (options) => {
        restrictions.push(options)
        return () => {
          const index = restrictions.indexOf(options)
          if (index >= 0) restrictions.splice(index, 1)
        }
      },
    },
    on: () => () => {},
  }

  /** @type {Record<string, any>} */
  const services = { tools, agents: { list: () => [] } }
  if (subagents !== null) services.subagents = subagents

  // `routes: true` mounts the browser route service, so a test can tell the
  // "page registered" report apart from the "no browser channel" one.
  /** @type {any[]} */
  const routes = []
  if (options.routes === true) {
    services.connection = {
      fetch: {
        register: (definition) => {
          routes.push(definition)
          return () => {
            const index = routes.indexOf(definition)
            if (index >= 0) routes.splice(index, 1)
          }
        },
      },
    }
  }

  const ctx = {
    logger: () => ({ warn: (message) => warnings.push(String(message)) }),
    on: (event, handler) => {
      handlers.set(event, handler)
      return () => {}
    },
    get: (name) => services[name],
    inject: (names, callback) => {
      const list = Array.isArray(names) ? names : []
      if (list.length > 0 && list.every((name) => services[name] !== undefined)) callback(scoped)
      return () => {}
    },
  }

  for (const name of options.bridged ?? []) {
    registered.set(name, { name, description: `bridged ${name}` })
  }

  return { ctx, registered, restrictions, guards, handlers, warnings, subagents, services, routes }
}

/**
 * The subagent service, recording what the tool asks for. `startActivation`
 * resolves the way the real manager does: an activation record first, then the
 * child's result.
 *
 * @param {{ output?: any[], stopReason?: string, diagnostic?: string, name?: string }} [options]
 */
export function fakeSubagents(options = {}) {
  /** @type {any[]} */
  const calls = []
  /** @type {any[][]} */
  const messages = []
  let started = 0
  return {
    calls,
    messages,
    startActivation(spec) {
      calls.push(spec)
      started += 1
      const name = options.name ?? `agent-${started}`
      const childId = `child-${started}`
      const result = {
        output: options.output ?? [{ type: 'text', text: `${name} finished` }],
        stopReason: options.stopReason ?? 'completed',
        ...(options.diagnostic === undefined ? {} : { diagnostic: options.diagnostic }),
      }
      return Promise.resolve({
        childId,
        name,
        messageId: `message-${started}`,
        result: Promise.resolve(result),
        dispose: () => {},
      })
    },
    sendMessage(...args) {
      messages.push(args)
      return Promise.resolve()
    },
  }
}

/**
 * A fake agent whose scoped tools service records restrictions, like a real
 * Cordis agent scope does, and records the releases too.
 */
export function fakeAgent() {
  /** @type {any[]} */
  const restrictions = []
  /** @type {any[]} */
  const released = []
  const tools = {
    schemas: () => [],
    register: () => () => {},
    guard: () => () => {},
    restrict: (options) => {
      restrictions.push(options)
      return () => {
        released.push(options)
        const index = restrictions.indexOf(options)
        if (index >= 0) restrictions.splice(index, 1)
      }
    },
  }
  return {
    restrictions,
    released,
    agent: {
      ctx: { get: (name) => (name === 'tools' ? tools : undefined), tools },
    },
  }
}

/**
 * Write a stand-in `LabVIEWMCP.exe` large enough to pass the size floor
 * `inspect()` applies before it believes a tree is runnable.
 *
 * @param {string} file
 * @param {number} [bytes]
 */
export function writeFakeExecutable(file, bytes = 1 << 20) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.alloc(bytes, 0x4d))
  return bytes
}
