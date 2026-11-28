/**
 * Per-agent model preferences — the data behind the settings page.
 *
 * The eight LabVIEW roles used to inherit whatever model the calling session
 * runs on. That is usually right and occasionally expensive: a role that only
 * drafts prose does not need the session's top model, and a role that generates
 * VIs should not silently run on the cheapest one. So each role may be pinned to
 * one `provider/model` pair, and every unpinned role keeps inheriting.
 *
 * The store is a single JSON file inside the bundle's own state directory, not
 * the profile's configuration: an uninstall removes the directory, and a second
 * DSH window reads the same file instead of a private copy. `labview_agent`
 * reads it on every call, so a change on the page applies to the next delegation
 * without a restart.
 *
 * The browser never touches this file. `ui/client.js` asks the Host over
 * `POST /api/labview/settings`, and the Host — which is the only side with a
 * filesystem — validates and writes it here.
 */
import fs from 'node:fs'
import path from 'node:path'
import { LABVIEW_AGENTS } from './agents.js'
import { diagnose } from './doctor.js'

/** The route the settings page calls; namespaced so no other bundle collides. */
export const SETTINGS_ROUTE = '/api/labview/settings'
export const PREFERENCES_FORMAT = 1

const AGENT_IDS = new Set(LABVIEW_AGENTS.map((agent) => agent.id))

/** @param {ReturnType<typeof import('./home.js').layout>} paths */
export function preferencesFile(paths) {
  return path.join(paths.root, 'agents.json')
}

/** @param {unknown} value */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read the preferences file.
 *
 * A missing file is not an error — it is the normal state of a fresh install. A
 * malformed one is reported instead of thrown: the page must still render, and a
 * human needs to see why their pins disappeared.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @returns {{ models: Record<string, { provider: string, model: string }>, error: string | null }}
 */
export function readPreferences(paths) {
  const file = preferencesFile(paths)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { models: {}, error: null }
    return { models: {}, error: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}` }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { models: {}, error: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!isRecord(parsed) || !isRecord(parsed.models)) {
    return { models: {}, error: `${file} does not carry a "models" object` }
  }
  /** @type {Record<string, { provider: string, model: string }>} */
  const models = {}
  for (const [agentId, value] of Object.entries(parsed.models)) {
    if (!AGENT_IDS.has(agentId) || !isRecord(value)) continue
    const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
    const model = typeof value.model === 'string' ? value.model.trim() : ''
    // An entry naming only one half is a half-written pin, and a child started
    // with a provider but no model is a runtime error far from its cause.
    if (provider === '' || model === '') continue
    models[agentId] = { provider, model }
  }
  return { models, error: null }
}

/**
 * Write the preferences file atomically.
 *
 * The settings page can be open while a delegation starts, and a truncated read
 * would drop every pin at once, so the write goes to a sibling temp file and is
 * renamed over the target.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {Record<string, { provider: string, model: string }>} models
 */
export function writePreferences(paths, models) {
  fs.mkdirSync(paths.root, { recursive: true })
  const file = preferencesFile(paths)
  const temp = `${file}.${process.pid}.tmp`
  const body = `${JSON.stringify({ format: PREFERENCES_FORMAT, models, updatedAt: new Date().toISOString() }, null, 2)}\n`
  const handle = fs.openSync(temp, 'w')
  try {
    fs.writeFileSync(handle, body)
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
  try {
    fs.renameSync(temp, file)
  } catch (error) {
    try {
      fs.unlinkSync(temp)
    } catch {
      // the temp file is best-effort cleanup; the rename error is the one to report
    }
    throw error
  }
}

/**
 * The provider/model pairs the host can actually run, for the page's selects.
 *
 * `llm` is optional in a composition, and a provider may advertise no models
 * (a gateway that only serves a fixed route), so every step degrades to an empty
 * list instead of failing the page.
 * @param {any} ctx
 * @returns {Promise<Array<{ id: string, name: string, models: Array<{ id: string, name: string }> }>>}
 */
export async function modelCatalog(ctx) {
  const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
  if (typeof llm?.listProviders !== 'function') return []
  let providers
  try {
    providers = llm.listProviders()
  } catch {
    return []
  }
  if (!Array.isArray(providers)) return []
  const catalog = []
  for (const provider of providers) {
    const id = typeof provider?.id === 'string' ? provider.id : ''
    if (id === '') continue
    const models = []
    if (typeof llm.listModels === 'function') {
      try {
        const advertised = await llm.listModels(id)
        for (const model of Array.isArray(advertised) ? advertised : []) {
          const modelId = typeof model?.id === 'string' ? model.id : ''
          if (modelId === '') continue
          models.push({ id: modelId, name: typeof model?.name === 'string' && model.name !== '' ? model.name : modelId })
        }
      } catch {
        // one unreachable provider must not hide the others
      }
    }
    catalog.push({ id, name: typeof provider?.name === 'string' && provider.name !== '' ? provider.name : id, models })
  }
  return catalog
}

/**
 * What the page renders: the doctor's verdict, the eight roles with their pins,
 * and the selectable routes.
 * @param {{ ctx: any, paths: any, probe?: boolean, bridgeTools?: number, subagentService?: boolean }} options
 */
export async function settingsPayload(options) {
  const { ctx, paths } = options
  const report = await diagnose({
    paths,
    bridgeTools: Number.isFinite(options.bridgeTools) ? options.bridgeTools : 0,
    subagentService: options.subagentService === true,
    probe: options.probe === true,
  })
  const preferences = readPreferences(paths)
  const catalog = await modelCatalog(ctx)
  return {
    ok: report.ok,
    level: report.level,
    status: { level: report.level, checks: report.checks, text: report.text },
    agents: LABVIEW_AGENTS.map((agent) => ({
      id: agent.id,
      purpose: agent.purpose,
      model: preferences.models[agent.id] ?? null,
    })),
    catalog,
    file: preferencesFile(paths),
    pinned: Object.keys(preferences.models).length,
    error: preferences.error,
  }
}

/** @param {unknown} value */
function badRequest(message) {
  return { status: 400, body: { error: message } }
}

/**
 * Apply one request to the stored preferences.
 *
 * Validation is the Host's job, not the page's: a browser tab can be stale, and
 * a pin naming a provider that was removed from the profile would otherwise fail
 * inside a child, far from the page that set it.
 * @param {{ action?: unknown, agent?: unknown, provider?: unknown, model?: unknown }} body
 * @param {{ models: Record<string, { provider: string, model: string }> }} preferences
 * @param {Array<{ id: string, models: Array<{ id: string }> }>} catalog
 */
export function applySetting(body, preferences, catalog) {
  const action = typeof body?.action === 'string' ? body.action : ''
  // `get` is the page's first request and a re-read after a probe: it changes
  // nothing, and refusing it would make the page unable to load at all.
  if (action === 'get') return { status: 200, models: { ...preferences.models }, changed: false }
  if (action === 'clear') {
    const agentId = typeof body.agent === 'string' ? body.agent.trim() : ''
    if (!AGENT_IDS.has(agentId)) return badRequest(`unknown agent: ${agentId === '' ? '(empty)' : agentId}`)
    const next = { ...preferences.models }
    delete next[agentId]
    return { status: 200, models: next, changed: true }
  }
  if (action !== 'set') return badRequest(`unknown action: ${action === '' ? '(empty)' : action}`)

  const agentId = typeof body.agent === 'string' ? body.agent.trim() : ''
  if (!AGENT_IDS.has(agentId)) return badRequest(`unknown agent: ${agentId === '' ? '(empty)' : agentId}`)
  const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (provider === '' || model === '') return badRequest('provider and model are both required')

  const known = catalog.find((entry) => entry.id === provider)
  if (catalog.length > 0 && known === undefined) {
    return badRequest(`unknown provider: ${provider}; known providers: ${catalog.map((entry) => entry.id).join(', ')}`)
  }
  if (known !== undefined && known.models.length > 0 && !known.models.some((entry) => entry.id === model)) {
    return badRequest(`provider ${provider} does not advertise model ${model}`)
  }

  return { status: 200, models: { ...preferences.models, [agentId]: { provider, model } }, changed: true }
}

/**
 * The route handler.
 *
 * It always answers the whole payload, so the page re-renders from one response
 * and never has to hope its second request succeeded.
 * @param {{ ctx: any, paths: any, warn: (message: string) => void, bridgeTools?: () => number, subagentService?: () => boolean }} options
 */
export function createSettingsHandler(options) {
  const { ctx, paths, warn } = options
  return async function handleSettingsRequest(request) {
    const json = (status, body) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    let body
    try {
      body = await request.json()
    } catch {
      return json(400, { error: 'the request body must be JSON' })
    }
    if (!isRecord(body)) return json(400, { error: 'the request body must be an object' })
    try {
      const preferences = readPreferences(paths)
      const result = applySetting(body, preferences, await modelCatalog(ctx))
      if (result.status !== 200) return json(result.status, { error: result.body.error })
      if (result.changed === true) writePreferences(paths, result.models)
      const payload = await settingsPayload({
        ctx,
        paths,
        probe: body.probe === true,
        bridgeTools: typeof options.bridgeTools === 'function' ? options.bridgeTools() : 0,
        subagentService: typeof options.subagentService === 'function' ? options.subagentService() : false,
      })
      return json(200, payload)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`settings request failed: ${message}`)
      return json(500, { error: `labview settings failed: ${message}` })
    }
  }
}

/**
 * Register the route on DSH's authenticated `/api` channel.
 *
 * Without a browser channel (a shell, a headless run) there is no page to serve,
 * and that must not fail the bundle.
 *
 * Row order is not load order. `connection` is mounted by the web app's own
 * rows, so this row can activate first — a profile change that shifts bundle
 * order is enough — and a one-shot `ctx.get('connection')` then misses for the
 * whole life of the process: the page answers 404 while every other surface
 * works. The service is therefore also awaited through `inject`, which fires
 * whenever it eventually arrives; a host without `inject` keeps the one-shot
 * behaviour.
 * @param {{ ctx: any, paths: any, warn: (message: string) => void, bridgeTools?: () => number, subagentService?: () => boolean, onStatus?: (state: string) => void }} options
 * @returns {undefined | (() => void)}
 */
export function registerSettingsRoute(options) {
  const report = typeof options.onStatus === 'function' ? options.onStatus : () => {}

  /** @param {any} host @param {string} [suffix] @returns {undefined | (() => void)} */
  const register = (host, suffix = '') => {
    const routes = host?.fetch
    if (typeof routes?.register !== 'function') return undefined
    const dispose = routes.register({
      path: SETTINGS_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: createSettingsHandler(options),
    })
    report(`registered (POST ${SETTINGS_ROUTE})${suffix}`)
    return typeof dispose === 'function' ? dispose : () => {}
  }

  const immediate = register(lookup(options.ctx))
  if (immediate !== undefined) return immediate

  if (typeof options.ctx?.inject === 'function') {
    try {
      options.ctx.inject(['connection'], (scoped) => {
        const host = lookup(scoped)
        const later = register(host, ', after waiting for the connection service')
        if (later === undefined) {
          // Two different failures deserve two different sentences: no service at
          // all is a composition without a browser channel, a service without a
          // registrar is a host whose route shape this bundle does not know.
          report(
            host === undefined
              ? 'not registered — this host has no connection.fetch route service'
              : 'not registered — the connection service exposes no fetch route registrar',
          )
        } else if (typeof scoped?.effect === 'function') scoped.effect(() => later)
      })
    } catch (error) {
      report(`failed — ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return undefined
}

/**
 * Read one service without letting an unmounted composition throw.
 * @param {any} ctx
 * @returns {any}
 */
function lookup(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  } catch {
    return undefined
  }
}

/**
 * The pin for one role, or `null` to inherit.
 *
 * Read per call, not cached: the settings page writes the file while the session
 * runs, and a cached pin would apply a change only after a restart.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {string} agentId
 * @returns {{ provider: string, model: string } | null}
 */
export function pinnedModel(paths, agentId) {
  const { models } = readPreferences(paths)
  return models[agentId] ?? null
}
