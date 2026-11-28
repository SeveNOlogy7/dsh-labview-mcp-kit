/**
 * The browser half, exercised without a browser.
 *
 * The page is a plain-JS module loaded through `window.__ModuleLoader__.load`, so
 * the test provides that global plus a tiny React shim with real state: enough to
 * mount the page, let its first request settle, and read what it rendered. That
 * catches the failures a syntax check cannot — a wrong slot id, a component that
 * throws on the empty payload, a dictionary key that never resolves.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const CLIENT = fileURLToPath(new URL('../ui/client.js', import.meta.url))

/**
 * A React shim with hooks: `useState` re-renders, `useEffect` runs once per
 * dependency change, `useCallback`/`useMemo` are pass-through.
 */
function createReactShim() {
  let component = null
  let props = null
  let tree = null
  let slots = []
  let cursor = 0
  let rendering = false
  let scheduled = false

  function sameDeps(previous, next) {
    if (previous === undefined || next === undefined) return false
    if (previous.length !== next.length) return false
    return previous.every((value, index) => Object.is(value, next[index]))
  }

  const React = {
    createElement(type, elementProps, ...children) {
      return { type, props: { ...(elementProps ?? {}), children: children.length <= 1 ? children[0] : children } }
    },
    useState(initial) {
      const index = cursor
      cursor += 1
      if (slots[index] === undefined) slots[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        const value = typeof next === 'function' ? next(slots[index]) : next
        if (Object.is(value, slots[index])) return
        slots[index] = value
        if (rendering) scheduled = true
        else render()
      }
      return [slots[index], set]
    },
    useCallback(fn, deps) {
      const index = cursor
      cursor += 1
      // A new function identity on every render would make an effect that
      // depends on it re-run forever, so memoise exactly like React does.
      const previous = slots[index]
      if (previous !== undefined && Array.isArray(deps) && sameDeps(previous.deps, deps)) return previous.value
      slots[index] = { deps: Array.isArray(deps) ? [...deps] : undefined, value: fn }
      return fn
    },
    useMemo(fn, deps) {
      const index = cursor
      cursor += 1
      const previous = slots[index]
      if (previous !== undefined && Array.isArray(deps) && sameDeps(previous.deps, deps)) return previous.value
      const value = fn()
      slots[index] = { deps: Array.isArray(deps) ? [...deps] : undefined, value }
      return value
    },
    useEffect(fn, deps) {
      const index = cursor
      cursor += 1
      const previous = slots[index]
      if (previous !== undefined && Array.isArray(deps) && sameDeps(previous, deps)) return
      slots[index] = Array.isArray(deps) ? [...deps] : deps
      fn()
    },
  }

  function render() {
    if (component === null) return
    rendering = true
    cursor = 0
    try {
      tree = component(props)
    } finally {
      rendering = false
    }
    if (scheduled) {
      scheduled = false
      render()
    }
  }

  return {
    React,
    mount(next, nextProps) {
      component = next
      props = nextProps
      slots = []
      render()
      return tree
    },
    get tree() {
      return tree
    },
  }
}

/** Every string in a rendered tree, so an assertion can search the whole page. */
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node === 'object' && node.props) {
    const { children } = node.props
    const list = Array.isArray(children) ? children : [children]
    return list.map(textOf).join(' ')
  }
  return ''
}

/** Load the client module against a fake loader and a fake React. */
let loadCount = 0

async function loadClient() {
  const harness = createReactShim()
  let spec = null
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: (value) => (spec = value) } }
  try {
    // A fresh URL fragment per call, because Node caches a data-URL module by
    // its full URL: without it the second test would reuse the first module
    // instance and never see its own `__ModuleLoader__.load` call.
    loadCount += 1
    const source = fs.readFileSync(CLIENT, 'utf8')
    const url = `data:text/javascript,${encodeURIComponent(source)}#${loadCount}`
    await import(url)
    assert.ok(spec !== null, 'the client module never called window.__ModuleLoader__.load')
    return { spec, harness }
  } finally {
    globalThis.window = previousWindow
  }
}

describe('the settings page', () => {
  it('registers one settings.section and translates its label', async () => {
    const client = await loadClient()
    assert.equal(client.spec.id, 'dsh-labview-ui')
    const half = client.spec.factory((name) => {
      if (name === 'react') return client.harness.React
      throw new Error(`unexpected require: ${name}`)
    })
    assert.deepEqual(half.inject, ['slots', 'locale'])

    /** @type {any[]} */
    const registrations = []
    /** @type {Array<[string, any]>} */
    const dictionaries = []
    const ctx = {
      get: (name) =>
        name === 'locale'
          ? {
              register: (namespace, values) => dictionaries.push([namespace, values]),
              bind: () => (key) => (key === 'nav' ? 'LabVIEW MCP' : key),
            }
          : undefined,
      effect: (fn) => fn(),
      slots: {
        inject: (name, callback) => {
          assert.equal(name, 'settings.section')
          callback()
        },
        register: (options, Component) => {
          registrations.push({ options, Component })
          return () => {}
        },
      },
    }

    half.apply(ctx)
    assert.equal(registrations.length, 1)
    const [{ options, Component }] = registrations
    assert.equal(options.name, 'settings.section')
    assert.equal(options.id, 'labview-mcp')
    assert.equal(options.order, 60)
    assert.equal(options.label(), 'LabVIEW MCP')
    assert.equal(dictionaries.length, 1)
    assert.equal(dictionaries[0][0], 'labview-mcp')
    assert.ok(dictionaries[0][1].en.title)
    assert.ok(dictionaries[0][1].zh.title)

    const injected = options.inject()
    assert.equal(typeof injected.controller.request, 'function')
    assert.equal(injected.fallbackT('title'), 'LabVIEW MCP')

    // Mount with no payload yet: the page must render its shell, not throw.
    const empty = client.harness.mount(Component, injected)
    assert.match(textOf(empty), /LabVIEW MCP/)
  })

  it('shows the status lines and a pinned model after its first request', async () => {
    const client = await loadClient()
    const half = client.spec.factory((name) => (name === 'react' ? client.harness.React : null))

    const payload = {
      ok: true,
      level: 'warn',
      status: {
        level: 'warn',
        checks: [
          { id: 'home', level: 'ok', detail: 'C:\\Users\\test\\.dsh\\labview-mcp' },
          { id: 'bridge', level: 'warn', detail: 'no bridged tool yet' },
        ],
      },
      agents: [
        { id: 'labview-vi-generator', purpose: 'builds VIs', model: { provider: 'deepseek', model: 'deepseek-chat' } },
        { id: 'labview-doc-generator', purpose: 'writes docs', model: null },
      ],
      catalog: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
      file: 'C:\\Users\\test\\.dsh\\labview-mcp\\agents.json',
      pinned: 1,
      error: null,
    }

    /** @type {any[]} */
    const requests = []
    const injected = {
      controller: {
        request: async (body) => {
          requests.push(body)
          return payload
        },
      },
      fallbackT: (key) => key,
    }

    // Capture the component the module registers, then mount it.
    let Component = null
    const ctx = {
      get: () => ({ register: () => {} }),
      effect: (fn) => fn(),
      slots: {
        inject: (_name, callback) => callback(),
        register: (_options, registered) => {
          Component = registered
          return () => {}
        },
      },
    }
    half.apply(ctx)
    assert.equal(typeof Component, 'function')

    client.harness.mount(Component, injected)
    // The first request is async; the shim re-renders on its setState, so a few
    // macrotask turns are enough for the page to show loaded state.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (textOf(client.harness.tree).includes('deepseek-chat')) break
    }

    assert.deepEqual(requests[0], { action: 'get' })
    const text = textOf(client.harness.tree)
    assert.match(text, /no bridged tool yet/)
    assert.match(text, /deepseek\/deepseek-chat/)
    assert.match(text, /1 (of|\/) 2 pinned/)
  })
})
