/**
 * The settings store, the catalog, the route and the payload — the Host half of
 * the settings page. No browser, no network, no real DSH.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { layout } from '../lib/home.js'
import { LABVIEW_AGENTS } from '../lib/agents.js'
import {
  SETTINGS_ROUTE,
  applySetting,
  createSettingsHandler,
  modelCatalog,
  pinnedModel,
  preferencesFile,
  readPreferences,
  registerSettingsRoute,
  settingsPayload,
  writePreferences,
} from '../lib/settings.js'
import { withTempDir } from './helpers.mjs'

const CARAYA = 'labview-caraya-unit-test'

/** A fake `llm` service with one healthy and one unreachable provider. */
function fakeLlm() {
  return {
    listProviders: () => [
      { id: 'deepseek', name: 'DeepSeek' },
      { id: 'broken', name: 'Broken gateway' },
    ],
    listModels: async (providerId) => {
      if (providerId === 'broken') throw new Error('gateway unreachable')
      return [
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ]
    },
  }
}

/** A POST request as the browser would send it. */
function postRequest(body) {
  return new Request('http://127.0.0.1/api/labview/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('preferences store', () => {
  it('reads a missing file as empty, not as an error', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      assert.deepEqual(readPreferences(paths), { models: {}, error: null })
      assert.equal(preferencesFile(paths), path.join(paths.root, 'agents.json'))
    })
  })

  it('round-trips a pin and leaves no temp file behind', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      writePreferences(paths, { [CARAYA]: { provider: 'deepseek', model: 'deepseek-chat' } })
      const read = readPreferences(paths)
      assert.deepEqual(read.models, { [CARAYA]: { provider: 'deepseek', model: 'deepseek-chat' } })
      assert.equal(read.error, null)
      const stored = JSON.parse(fs.readFileSync(preferencesFile(paths), 'utf8'))
      assert.equal(stored.format, 1)
      assert.match(stored.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
      const leftovers = fs.readdirSync(paths.root).filter((name) => name.endsWith('.tmp'))
      assert.deepEqual(leftovers, [])
      assert.deepEqual(pinnedModel(paths, CARAYA), { provider: 'deepseek', model: 'deepseek-chat' })
      assert.equal(pinnedModel(paths, 'labview-vi-generator'), null)
    })
  })

  it('reports a malformed file instead of throwing, and keeps the page usable', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      fs.mkdirSync(paths.root, { recursive: true })
      fs.writeFileSync(preferencesFile(paths), '{ not json', 'utf8')
      const read = readPreferences(paths)
      assert.deepEqual(read.models, {})
      assert.match(read.error, /not valid JSON/)
    })
  })

  it('drops half-written and unknown-agent entries', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      fs.mkdirSync(paths.root, { recursive: true })
      fs.writeFileSync(
        preferencesFile(paths),
        JSON.stringify({
          format: 1,
          models: {
            [CARAYA]: { provider: 'deepseek' },
            'labview-nope': { provider: 'deepseek', model: 'deepseek-chat' },
            'labview-vi-generator': { provider: 'deepseek', model: 'deepseek-chat' },
          },
        }),
        'utf8',
      )
      assert.deepEqual(readPreferences(paths).models, {
        'labview-vi-generator': { provider: 'deepseek', model: 'deepseek-chat' },
      })
    })
  })
})

describe('model catalog', () => {
  it('lists every provider and survives one that cannot advertise', async () => {
    const ctx = { get: (name) => (name === 'llm' ? fakeLlm() : undefined) }
    assert.deepEqual(await modelCatalog(ctx), [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
        ],
      },
      { id: 'broken', name: 'Broken gateway', models: [] },
    ])
  })

  it('answers empty when the composition has no llm service', async () => {
    assert.deepEqual(await modelCatalog({ get: () => undefined }), [])
    assert.deepEqual(await modelCatalog(undefined), [])
  })
})

describe('set and clear validation', () => {
  const catalog = [{ id: 'deepseek', models: [{ id: 'deepseek-chat' }] }]

  it('accepts a known route', () => {
    const result = applySetting({ action: 'set', agent: CARAYA, provider: 'deepseek', model: 'deepseek-chat' }, { models: {} }, catalog)
    assert.equal(result.status, 200)
    assert.deepEqual(result.models, { [CARAYA]: { provider: 'deepseek', model: 'deepseek-chat' } })
  })

  it('rejects an unknown agent, provider or model with a message naming the known ones', () => {
    const unknownAgent = applySetting({ action: 'set', agent: 'nope', provider: 'deepseek', model: 'deepseek-chat' }, { models: {} }, catalog)
    assert.equal(unknownAgent.status, 400)
    assert.match(unknownAgent.body.error, /unknown agent/)

    const unknownProvider = applySetting({ action: 'set', agent: CARAYA, provider: 'mystery', model: 'x' }, { models: {} }, catalog)
    assert.equal(unknownProvider.status, 400)
    assert.match(unknownProvider.body.error, /unknown provider: mystery; known providers: deepseek/)

    const unknownModel = applySetting({ action: 'set', agent: CARAYA, provider: 'deepseek', model: 'nope' }, { models: {} }, catalog)
    assert.equal(unknownModel.status, 400)
    assert.match(unknownModel.body.error, /does not advertise model nope/)
  })

  it('clears one role and leaves the others alone', () => {
    const result = applySetting(
      { action: 'clear', agent: CARAYA },
      { models: { [CARAYA]: { provider: 'deepseek', model: 'deepseek-chat' }, 'labview-vi-generator': { provider: 'a', model: 'b' } } },
      catalog,
    )
    assert.equal(result.status, 200)
    assert.deepEqual(result.models, { 'labview-vi-generator': { provider: 'a', model: 'b' } })
  })

  it('rejects an unknown action', () => {
    assert.equal(applySetting({ action: 'delete-everything' }, { models: {} }, catalog).status, 400)
  })
})

describe('payload and route', () => {
  it('answers the doctor verdict, the eight roles and the catalog', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      writePreferences(paths, { [CARAYA]: { provider: 'deepseek', model: 'deepseek-chat' } })
      const ctx = { get: (name) => (name === 'llm' ? fakeLlm() : undefined) }
      const payload = await settingsPayload({ ctx, paths, bridgeTools: 3, subagentService: true })
      assert.equal(payload.agents.length, LABVIEW_AGENTS.length)
      assert.equal(payload.status.checks.length, 12)
      assert.equal(payload.pinned, 1)
      assert.deepEqual(payload.agents.find((agent) => agent.id === CARAYA).model, {
        provider: 'deepseek',
        model: 'deepseek-chat',
      })
      assert.equal(payload.agents.find((agent) => agent.id === 'labview-vi-generator').model, null)
      assert.deepEqual(payload.catalog.map((entry) => entry.id), ['deepseek', 'broken'])
      assert.equal(payload.error, null)
    })
  })

  it('writes a pin, answers the new payload, and reports a bad request with 400', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      const warnings = []
      const ctx = { get: (name) => (name === 'llm' ? fakeLlm() : undefined) }
      const handler = createSettingsHandler({ ctx, paths, warn: (message) => warnings.push(message) })

      const read = await handler(postRequest({ action: 'get' }))
      assert.equal(read.status, 200)
      const before = await read.json()
      assert.equal(before.pinned, 0)

      const saved = await handler(postRequest({ action: 'set', agent: CARAYA, provider: 'deepseek', model: 'deepseek-reasoner' }))
      assert.equal(saved.status, 200)
      const after = await saved.json()
      assert.equal(after.pinned, 1)
      assert.deepEqual(pinnedModel(paths, CARAYA), { provider: 'deepseek', model: 'deepseek-reasoner' })

      const cleared = await handler(postRequest({ action: 'clear', agent: CARAYA }))
      assert.equal((await cleared.json()).pinned, 0)
      assert.equal(pinnedModel(paths, CARAYA), null)

      const bad = await handler(postRequest({ action: 'set', agent: CARAYA, provider: 'mystery', model: 'x' }))
      assert.equal(bad.status, 400)
      assert.match((await bad.json()).error, /unknown provider/)

      const notJson = await handler(postRequest('not json'))
      assert.equal(notJson.status, 400)
      assert.deepEqual(warnings, [])
    })
  })

  it('registers one exact POST route on the connection service', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      /** @type {any[]} */
      const specs = []
      const ctx = {
        get: (name) => (name === 'connection' ? { fetch: { register: (spec) => (specs.push(spec), () => specs.pop()) } } : undefined),
      }
      const dispose = registerSettingsRoute({ ctx, paths, warn: () => {} })
      assert.equal(specs.length, 1)
      assert.equal(specs[0].path, SETTINGS_ROUTE)
      assert.deepEqual(specs[0].methods, ['POST'])
      assert.equal(specs[0].requestBody, 'buffered')
      assert.equal(typeof specs[0].fetch, 'function')
      assert.equal(typeof dispose, 'function')
      dispose()
      assert.equal(specs.length, 0)
    })
  })

  it('answers undefined when the composition has no browser channel', async () => {
    await withTempDir(async (dir) => {
      assert.equal(registerSettingsRoute({ ctx: { get: () => undefined }, paths: layout(dir), warn: () => {} }), undefined)
    })
  })

  // A restart can activate this row before the web app mounts `connection`.
  // Reading the service once then loses the page for the life of the process,
  // so the registration has to wait for the service instead.
  it('registers when the connection service arrives after activation', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      /** @type {any[]} */
      const specs = []
      /** @type {string[]} */
      const states = []
      let deliver
      const ctx = {
        get: () => undefined,
        inject: (names, callback) => {
          assert.deepEqual(names, ['connection'])
          deliver = () =>
            callback({
              get: (name) => (name === 'connection' ? { fetch: { register: (spec) => (specs.push(spec), () => specs.pop()) } } : undefined),
            })
          return () => {}
        },
      }
      const dispose = registerSettingsRoute({ ctx, paths, warn: () => {}, onStatus: (state) => states.push(state) })
      assert.equal(dispose, undefined)
      assert.deepEqual(specs, [])
      deliver()
      assert.equal(specs.length, 1)
      assert.equal(specs[0].path, SETTINGS_ROUTE)
      assert.deepEqual(states, [`registered (POST ${SETTINGS_ROUTE}), after waiting for the connection service`])
    })
  })

  it('reports the missing channel when the arrived service has no route registrar', async () => {
    await withTempDir(async (dir) => {
      /** @type {string[]} */
      const states = []
      const ctx = {
        get: () => undefined,
        inject: (names, callback) => (callback({ get: () => undefined }), () => {}),
      }
      registerSettingsRoute({ ctx, paths: layout(dir), warn: () => {}, onStatus: (state) => states.push(state) })
      assert.deepEqual(states, ['not registered — this host has no connection.fetch route service'])
    })
  })
})
