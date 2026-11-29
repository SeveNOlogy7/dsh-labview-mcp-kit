/**
 * dsh-labview-mcp-kit — the host half of the LabVIEW MCP bundle.
 *
 * Two things happen here, both before the bridge row activates:
 *
 *   1. `launch.mjs` and `runtime.json` are materialized under the DSH home, so
 *      the bridge row has a stable command to spawn on any machine.
 *   2. Four small tools are registered: provision/repair the runtime, report
 *      state truthfully, reveal the bridged LabVIEW schemas on demand, and hand
 *      one LabVIEW task to one of the eight upstream role agents as a subagent.
 *
 * The reveal gate is the interesting part. Upstream publishes 130 tools and
 * their JSON schemas cost roughly 75k tokens per request; a bundle that simply
 * mounts them makes the session unusable. So every `mcp__labview__*` schema is
 * denied until it is revealed, with a small core set (health, describe, inspect)
 * visible out of the box.
 */
import fs from 'node:fs'
import path from 'node:path'
import { dshHome, layout } from './home.js'
import { writeLauncherSync } from './launcher.js'
import { PIN, downloadProgress, inspect, provisionOnce, provisioning } from './runtime.js'
import { fileURLToPath } from 'node:url'
import { diagnose } from './doctor.js'
import { SETTINGS_ROUTE, pinnedModel, registerSettingsRoute, readPreferences } from './settings.js'

/** Where the bundled skill lives, relative to this module. */
const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const DOCTOR_SKILL_DIRECTORY = path.join(PACKAGE_ROOT, 'skills', 'labview-mcp-doctor')
const DOCTOR_TOOL = 'labview_mcp_doctor'
const DOCTOR_NAME = 'labview-mcp-doctor'

const DOCTOR_DESCRIPTION =
  'Run the twelve-check LabVIEW MCP doctor: state directory, launcher, runtime, pin, VERSION.txt, provisioning lock, leftovers, download cache, role documents, subagent provider, bridge and a real server handshake. Read-only apart from creating the state directory; pass `probe: false` to skip starting the server. Use it before and after `labview_mcp_install`.'

/**
 * How many bridged tools the session has right now. The bridge owns the count,
 * so it is read from the tools service rather than assumed.
 * @param {any} ctx
 */
function bridgedToolCount(ctx) {
  try {
    const schemas = ctx?.get?.('tools')?.schemas?.()
    if (!Array.isArray(schemas)) return 0
    return schemas.filter((schema) => typeof schema?.name === 'string' && schema.name.startsWith(BRIDGE_PREFIX)).length
  } catch {
    return 0
  }
}

/**
 * @param {any} ctx
 * @param {boolean} probe
 */
async function runDoctor(ctx, probe) {
  return await diagnose({
    paths: layout(dshHome()),
    bridgeTools: bridgedToolCount(ctx),
    subagentService: Boolean(ctx?.get?.('subagents')),
    probe,
  })
}

/**
 * The human surface (`/labview-mcp-doctor`) and the model surface (the bundled
 * skill) read the same report. The skill cannot run a command — a command result
 * never becomes a message the model sees — so it drives the tool registered in
 * the tools injection instead.
 * @param {{ ctx: any, warn: (message: string) => void }} input
 */
function registerDoctorSurfaces({ ctx, warn }) {
  const disposers = []
  const remember = (dispose) => {
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  try {
    const commands = ctx?.get?.('commands')
    if (commands && typeof commands.register === 'function') {
      remember(
        commands.register({
          name: DOCTOR_NAME,
          description: 'Diagnose the LabVIEW MCP bundle and name the check that matters.',
          async handler() {
            try {
              const report = await runDoctor(ctx, true)
              return { kind: 'success', text: report.text }
            } catch (error) {
              return { kind: 'error', text: `doctor failed: ${errorText(error)}` }
            }
          },
        }),
      )
    }
  } catch (error) {
    warn(`could not register /${DOCTOR_NAME}: ${errorText(error)}`)
  }

  try {
    const skills = ctx?.get?.('skills')
    const skillFile = path.join(DOCTOR_SKILL_DIRECTORY, 'SKILL.md')
    if (skills && typeof skills.register === 'function' && fs.existsSync(skillFile)) {
      const raw = fs.readFileSync(skillFile, 'utf8').replace(/\r\n/g, '\n')
      const end = raw.startsWith('---\n') ? raw.indexOf('\n---', 4) : -1
      const content = end === -1 ? raw.trim() : raw.slice(end + 4).trim()
      remember(
        skills.register({
          name: DOCTOR_NAME,
          description:
            'Diagnose a LabVIEW MCP session — launcher, runtime, pin, lock, role documents, bridge and the server handshake — and name the one check that matters.',
          whenToUse:
            'Use when LabVIEW tools are missing, an mcp__labview__* call fails or hangs, or labview_mcp_status disagrees with what you see.',
          invocation: { modelInvocable: true, userInvocable: true },
          source: 'bundled',
          provider: PACKAGE_ID,
          path: skillFile,
          resourceBase: { kind: 'directory', path: DOCTOR_SKILL_DIRECTORY },
          content,
        }),
      )
    }
  } catch (error) {
    warn(`could not register the ${DOCTOR_NAME} skill: ${errorText(error)}`)
  }

  if (disposers.length > 0) {
    const release = () => disposers.splice(0).reverse().forEach((dispose) => dispose())
    try {
      if (typeof ctx?.effect === 'function') ctx.effect(() => release)
      else if (typeof ctx?.on === 'function') ctx.on('dispose', release)
    } catch (error) {
      warn(`could not register the doctor cleanup: ${errorText(error)}`)
    }
  }
}


const PACKAGE_ID = 'dsh-labview-mcp-kit'
export const name = PACKAGE_ID

/**
 * Namespace the bridge gives every bridged tool, derived from the `serverName`
 * the patch sets for the `@deepseek-ai/dsh-mcp-client` row. Exported so the test
 * can keep the patch and this prefix from drifting apart.
 */
export const SERVER_NAME = 'labview'
export const BRIDGE_PREFIX = `mcp__${SERVER_NAME}__`
const REVEAL_TOOL = 'labview_tools'
const STATUS_TOOL = 'labview_mcp_status'
const INSTALL_TOOL = 'labview_mcp_install'

/**
 * Visible without a reveal: health, inspection and open/close. Everything here
 * answers "what is LabVIEW doing" without spending much context, and the 116
 * authoring tools stay one `labview_tools` call away.
 */
export const CORE_TOOLS = Object.freeze(
  [
    'lvai_status',
    'lvai_labview_state',
    'lvai_describe_vi',
    'lvai_describe_project',
    'lvai_error_list',
    'lvai_vi_terminals',
    'lvai_open_file',
    'lvai_close_vi',
  ].map((tool) => `${BRIDGE_PREFIX}${tool}`),
)

/**
 * What `labview_tools` reveals with no arguments, on top of the core set: the
 * authoring tools a first session reaches for. Pinned by hand rather than derived
 * from description length, so the same call reveals the same set after an
 * upstream release. Names that the bridge does not have are ignored.
 */
export const STARTER_TOOLS = Object.freeze(
  [
    'lvai_ensure_labview',
    'lvai_palette_index',
    'lvai_example_index',
    'lvai_exec_state',
    'lvai_convert_vi_to_aixml',
    'lvai_convert_aixml_to_vi',
    'lvai_validate_aixml',
    'lvai_generate_vi',
  ].map((tool) => `${BRIDGE_PREFIX}${tool}`),
)

/**
 * The role agents and their prompt helpers live in `lib/agents.js`, because the
 * doctor reads the same documents without going through the tool layer.
 * Re-exported here: `index.js` stays the bundle entry point and every existing
 * import keeps working.
 */
import { AGENT_TOOL, LABVIEW_AGENTS, agentDocumentPath, agentDocuments, agentToolDescription, composeAgentPrompt, contentText, parseAgentAllowlist, readAgentDocument } from './agents.js'

export { AGENT_TOOL, LABVIEW_AGENTS, agentDocumentPath, agentDocuments, agentToolDescription, composeAgentPrompt, contentText, parseAgentAllowlist, readAgentDocument }

const REVEAL_DESCRIPTION =
  'Reveal LabVIEW MCP capabilities for this session. Upstream publishes 130 tools whose schemas cost about 75k tokens per request, so they stay hidden until you ask. Call with no arguments to list and reveal the most useful ones, pass `query` for a keyword (vi, class, project, aixml, dqmh, palette, test) or `names` for exact tools (bare `lvai_…` or full `mcp__labview__…`). Revealed tools are callable on the next step; every hidden one stays hidden.'

const STATUS_DESCRIPTION =
  'Report the state of the LabVIEW MCP bundle: pinned upstream version, whether the runtime executable and launcher exist, whether a download is in progress, and how many bridged `mcp__labview__*` tools the session currently has. Read-only.'

const INSTALL_DESCRIPTION =
  'Download and install the pinned upstream LabVIEW MCP runtime into the DSH home, or repair a broken install. Idempotent: with a healthy runtime it returns immediately. Bounded wait (`waitMs`, default 60000) then reports progress; the download continues in the background if it is still running.'

/** Parameters shared by every tool that reports text back. */
const OUTPUT_SHAPE = {
  schema: {
    type: 'object',
    additionalProperties: true,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render(_args, value) {
    const text = typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2)
    return [{ type: 'text', text }]
  },
}

/** @param {unknown} ctx */
function makeLogger(ctx) {
  let sink = ctx?.logger
  sink = typeof sink === 'function' ? sink(PACKAGE_ID) : sink ?? null
  return (message) => {
    const line = `${PACKAGE_ID}: ${message}`
    if (sink?.warn) sink.warn(line)
    else console.warn(line)
  }
}

/** @param {unknown} value */
function errorText(value) {
  if (value instanceof Error) return value.message
  return String(value)
}

function selfVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * @param {unknown} config
 * @returns {{ reveal: 'none' | 'core' | 'all', autoProvision: boolean, runtimeZip: string | null, runtimeUrl: string | null, runtimeSha256: string | null }}
 */
function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const reveal = raw.reveal === 'all' || raw.reveal === 'none' || raw.reveal === 'core' ? raw.reveal : 'core'
  const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
  return {
    reveal,
    autoProvision: raw.autoProvision !== false,
    runtimeZip: text(raw.runtimeZip),
    runtimeUrl: text(raw.runtimeUrl),
    runtimeSha256: text(raw.runtimeSha256),
  }
}

/** @param {number} bytes */
function humanBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

/**
 * Per-agent reveal memory: one session's decision must not leak into another
 * window, and a subagent starts with the same defaults as its parent session.
 */
function createRevealStore() {
  const states = new WeakMap()
  /** @param {unknown} agent */
  return function revealStateFor(agent) {
    if (agent === null || typeof agent !== 'object') return null
    let state = states.get(agent)
    if (state === undefined) {
      state = { names: new Set(), all: false }
      states.set(agent, state)
    }
    return state
  }
}

/**
 * Keep bridged schemas out of the model-facing tool list until they are
 * revealed, and veto a dispatch that names a hidden tool anyway.
 * @param {{ ctx: any, warn: (message: string) => void, settings: ReturnType<typeof normalizeConfig> }} input
 * @returns {{ reapply: (agent?: unknown) => void, catalog: (tools: any) => any[] }}
 */
function registerToolGate({ ctx, warn, settings }) {
  const revealStateFor = createRevealStore()
  /** @type {Map<object, { key: string, dispose: () => void }>} */
  const applied = new Map()
  /** @type {Set<object>} */
  const live = new Set()
  /** @type {Array<() => void>} */
  const disposers = []
  /** @type {any} */
  let toolsService = null
  let applying = false
  let warnedCatalogFailure = false

  /**
   * Anything registered on the tools service outlives this plugin unless it is
   * released: unloading a bundle disposes agent-ctx registrations only, so a
   * stale guard would keep vetoing every `mcp__labview__*` call — including the
   * reveal tool that could clear it — until DSH restarts.
   * @param {unknown} dispose
   */
  function remember(dispose) {
    if (typeof dispose === 'function') disposers.push(/** @type {() => void} */ (dispose))
  }

  /** Release every mask and the dispatch guard. Safe to call twice. */
  function disposeAll() {
    const wasReactivating = reactivating
    reactivating = true
    try {
      for (const agent of [...applied.keys()]) release(agent)
      live.clear()
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          /* the service may already be gone */
        }
      }
    } finally {
      reactivating = wasReactivating
    }
  }

  function serviceOf() {
    if (toolsService !== null) return toolsService
    try {
      return (typeof ctx?.get === 'function' ? ctx.get('tools') : undefined) ?? ctx?.tools ?? null
    } catch {
      return null
    }
  }

  /** @param {unknown} toolName */
  function isBridgedTool(toolName) {
    return typeof toolName === 'string' && toolName.startsWith(BRIDGE_PREFIX)
  }

  /**
   * The catalog of bridged tools that exist right now.
   * @param {any} tools
   */
  function catalog(tools) {
    let schemas
    try {
      schemas = tools?.schemas?.()
    } catch {
      return []
    }
    if (!Array.isArray(schemas)) return []
    const entries = []
    for (const schema of schemas) {
      const toolName = Array.isArray(schema) ? schema[0] : schema?.name
      if (!isBridgedTool(toolName)) continue
      const description = Array.isArray(schema) ? '' : typeof schema?.description === 'string' ? schema.description : ''
      const bare = toolName.slice(BRIDGE_PREFIX.length)
      entries.push({ name: toolName, bare, description })
    }
    entries.sort((left, right) => left.bare.localeCompare(right.bare))
    return entries
  }

  /** @param {unknown} agent */
  function denyFor(agent) {
    let known
    try {
      known = serviceOf()?.schemas?.()
    } catch (error) {
      // Failing open costs context (the schemas stay visible) but the dispatch
      // guard still blocks the call; say so once instead of hiding it.
      if (!warnedCatalogFailure) {
        warnedCatalogFailure = true
        warn(`could not read the tool catalog, so LabVIEW schemas stay visible: ${errorText(error)}`)
      }
      return null
    }
    if (!Array.isArray(known)) return null
    const state = revealStateFor(agent)
    const deny = []
    for (const schema of known) {
      const toolName = Array.isArray(schema) ? schema[0] : schema?.name
      if (!isBridgedTool(toolName)) continue
      if (settings.reveal === 'all' || state?.all === true) continue
      if (CORE_TOOLS.includes(toolName) && settings.reveal === 'core') continue
      if (state?.names.has(toolName) === true) continue
      deny.push(toolName)
    }
    return deny
  }

  /** @param {unknown} agent */
  function release(agent) {
    const previous = applied.get(/** @type {object} */ (agent))
    if (previous === undefined) return
    applied.delete(/** @type {object} */ (agent))
    try {
      previous.dispose()
    } catch {
      /* the agent scope may be gone */
    }
  }

  /**
   * Restricted tools are a scoped-layer effect, and registering or disposing one
   * emits `tools/change` synchronously. Without the re-entrancy flag the
   * listener below stacks a fresh deny mask per level and leaks every earlier
   * handle, which permanently hides tools that were just revealed.
   */
  let reactivating = false

  /** @param {unknown} agent */
  function applyToAgent(agent) {
    if (reactivating) return
    if (agent === null || typeof agent !== 'object') return
    live.add(agent)
    reactivating = true
    try {
      const scoped = agent?.ctx?.get?.('tools') ?? agent?.ctx?.tools
      if (typeof scoped?.restrict !== 'function') return
      const deny = denyFor(agent)
      if (deny === null) return
      const key = deny.slice().sort().join(',')
      const previous = applied.get(agent)
      if (previous !== undefined && previous.key === key) return
      release(agent)
      if (deny.length === 0) return
      try {
        applied.set(agent, { key, dispose: scoped.restrict({ deny }) })
      } catch (error) {
        warn(`could not restrict LabVIEW tools: ${errorText(error)}`)
      }
    } finally {
      reactivating = false
    }
  }

  /** @param {unknown} [agent] */
  function reapply(agent) {
    if (agent !== undefined) {
      applyToAgent(agent)
      return
    }
    for (const candidate of live) applyToAgent(candidate)
    try {
      const registry = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
      const listed = typeof registry?.list === 'function' ? registry.list() : []
      if (Array.isArray(listed)) for (const candidate of listed) applyToAgent(candidate)
    } catch {
      /* optional */
    }
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('agent/created', (payload) => {
      try {
        applyToAgent(payload?.agent)
      } catch {
        /* a gate failure must never break agent creation */
      }
    })
    ctx.on('agent/disposed', (payload) => {
      try {
        release(payload?.agent)
        live.delete(payload?.agent)
      } catch {
        /* ignore */
      }
    })
    // A step resolves its tool set before `agent/pre-step`, so this only closes
    // the window for the next step; the reveal tool reapplies immediately.
    // The chain must be handed back: returning `undefined` here would replace
    // the built-in decision and kill the step.
    ctx.on('agent/pre-step', async (payload, next) => {
      try {
        applyToAgent(payload?.agent)
      } catch {
        /* ignore */
      }
      return typeof next === 'function' ? next() : undefined
    })
    // The bridge registers its schemas after startup, so a restriction computed
    // against an empty registry has to be recomputed once they exist.
    ctx.on('tools/change', () => {
      try {
        reapply()
      } catch {
        /* ignore */
      }
    })
  }

  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['tools'], (scoped) => {
        try {
          if (scoped?.tools) toolsService = scoped.tools
          if (typeof scoped?.tools?.guard !== 'function') return
          const disposeGuard = scoped.tools.guard((execution) => {
            const toolName = execution?.name
            if (!isBridgedTool(toolName)) return undefined
            const agent = execution?.agent
            if (agent === null || typeof agent !== 'object') return undefined
            const state = revealStateFor(agent)
            if (settings.reveal === 'all' || state?.all === true) return undefined
            if (state?.names.has(toolName) === true) return undefined
            if (settings.reveal === 'core' && CORE_TOOLS.includes(toolName)) return undefined
            return `"${toolName}" is hidden to keep its schema out of the context window. Call ${REVEAL_TOOL} (${toolName.slice(BRIDGE_PREFIX.length)}, or no arguments for the recommended set) and retry.`
          })
          if (typeof scoped?.effect === 'function') scoped.effect(() => disposeGuard)
          else remember(disposeGuard)
        } catch (error) {
          warn(`could not install the LabVIEW dispatch guard: ${errorText(error)}`)
        }
      })
    } catch (error) {
      warn(`could not inject the tools service for the dispatch guard: ${errorText(error)}`)
    }
  }

  return { reapply, catalog, revealStateFor, dispose: disposeAll }
}

/**
 * @param {{ ctx: any, warn: (message: string) => void, settings: ReturnType<typeof normalizeConfig>, paths: ReturnType<typeof layout> }} input
 */
function registerTools({ ctx, warn, settings, paths, gate, surfaces }) {
  if (typeof ctx?.inject !== 'function') {
    warn('the host has no ctx.inject, so no LabVIEW tool was registered')
    return
  }

  /** @param {string} serviceName */
  const serviceNamed = (serviceName) => {
    try {
      return (typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined) ?? null
    } catch {
      return null
    }
  }

  const buildStatus = () => {
    const snapshot = inspect(paths)
    const progress = downloadProgress(paths)
    const tools = (() => {
      try {
        return (typeof ctx?.get === 'function' ? ctx.get('tools') : undefined) ?? ctx.tools ?? null
      } catch {
        return null
      }
    })()
    const entries = gate.catalog(tools)
    const lines = []
    lines.push(`${PACKAGE_ID} ${selfVersion()} — LabVIEW MCP bridge`)
    lines.push(`host           : node ${process.version} / ${process.platform} ${process.arch}`)
    lines.push(`state directory: ${paths.root}`)
    lines.push(
      `launcher       : ${
        fs.existsSync(paths.launcher) ? `present (${humanBytes(fs.statSync(paths.launcher).size)})` : 'MISSING — restart DSH so the bundle can write it'
      }`,
    )
    lines.push(
      `runtime        : ${
        snapshot.ready
          ? `installed${snapshot.upstreamVersionFile === null ? '' : ` (VERSION.txt ${snapshot.upstreamVersionFile})`}, ${humanBytes(snapshot.bytes)}`
          : 'NOT installed'
      }`,
    )
    lines.push(`executable     : ${snapshot.exe}${snapshot.ready ? '' : ' (absent)'}`)
    lines.push(
      `pin            : v${PIN.version} sha256 ${PIN.sha256.slice(0, 12)}… ${
        snapshot.ready ? (snapshot.current ? '(matches the installed tree)' : '(installed tree came from another pin — run ' + INSTALL_TOOL + ' to update)') : ''
      }`.trim(),
    )
    lines.push(
      `provisioning   : ${
        provisioning()
          ? 'running now'
          : progress === null
            ? 'idle'
            : `idle, ${progress.partial ? 'partial download' : 'archive cached'} ${humanBytes(progress.bytes)}${
                progress.total === null ? '' : ` of ${humanBytes(progress.total)}`
              }`
      }`,
    )
    lines.push(
      `bridged tools  : ${entries.length === 0 ? 'none registered yet (the bridge reconnects on its own; restart DSH once if it does not)' : `${entries.length} mcp__labview__* tools registered`}`,
    )
    const visible = settings.reveal === 'all' ? entries.length : settings.reveal === 'none' ? 0 : Math.min(CORE_TOOLS.length, entries.length)
    lines.push(
      `reveal policy  : ${settings.reveal} — ${visible} visible before a reveal${settings.reveal === 'all' ? '' : `, the rest on demand with ${REVEAL_TOOL}`}`,
    )
    lines.push(`auto provision : ${settings.autoProvision ? 'on' : 'off'}`)
    const documents = agentDocuments(paths)
    const subagentService = serviceNamed('subagents')
    const agentsSuffix =
      documents.present.length === documents.total
        ? 'documents present'
        : `— ${snapshot.ready ? `run ${INSTALL_TOOL} to restore them` : 'runtime not installed; call ' + INSTALL_TOOL}${
            typeof subagentService?.startActivation === 'function' ? '' : '; subagent service missing'
          }`
    lines.push(`agents         : ${documents.present.length}/${documents.total} ${agentsSuffix}`)
    const pins = readPreferences(paths)
    lines.push(
      `agent models   : ${Object.keys(pins.models).length} of ${documents.total} pinned${pins.error === null ? '' : ` — ${pins.error}`}`,
    )
    // A settings page that never registered is invisible in every other signal,
    // so the status tool says it out loud.
    lines.push(`settings page  : ${surfaces.settings}`)
    const next =
      entries.length > 0
        ? `ask for a capability by name, e.g. "${BRIDGE_PREFIX}lvai_status"`
        : snapshot.ready
          ? `runtime is installed but the bridge has not connected; restart DSH once, then call ${STATUS_TOOL} again`
          : `call ${INSTALL_TOOL} to provision ${humanBytes(PIN.bytes)} from GitHub, or restart DSH to let the bundle do it in the background`
    lines.push(`next step      : ${next}`)
    return {
      text: lines.join('\n'),
      ready: snapshot.ready,
      pin: { version: PIN.version, sha256: PIN.sha256, url: PIN.url },
      launcher: { path: paths.launcher, present: fs.existsSync(paths.launcher) },
      runtime: {
        ready: snapshot.ready,
        exe: snapshot.exe,
        bytes: snapshot.bytes,
        upstreamVersionFile: snapshot.upstreamVersionFile,
        installedAt: snapshot.installedAt,
        source: snapshot.source,
        current: snapshot.current,
      },
      bridge: { toolCount: entries.length, reveal: settings.reveal, coreVisible: visible },
      agents: {
        present: documents.present.length,
        total: documents.total,
        missing: documents.missing,
        subagentService: typeof subagentService?.startActivation === 'function',
      },
      provisioning: { running: provisioning(), download: progress === null ? null : { bytes: progress.bytes, total: progress.total, partial: progress.partial } },
      settingsPage: { route: SETTINGS_ROUTE, state: surfaces.settings },
    }
  }

  try {
    ctx.inject(['tools'], (scoped) => {
      const tools = scoped?.tools
      if (typeof tools?.register !== 'function') {
        warn('the tools service has no register(), so no LabVIEW tool was registered')
        return
      }

      const register = (definition) => {
        try {
          const dispose = tools.register(definition)
          if (typeof dispose === 'function' && typeof scoped.on === 'function') scoped.on('dispose', dispose)
        } catch (error) {
          warn(`could not register ${definition.name}: ${errorText(error)}`)
        }
      }

      register({
        name: REVEAL_TOOL,
        description: REVEAL_DESCRIPTION,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'Exact capability names to reveal: `lvai_status`, `mcp__labview__lvai_status`, …',
            },
            query: {
              type: 'string',
              description: 'Keyword filter over names and descriptions: vi, class, project, aixml, dqmh, palette, test, icon, …',
            },
            all: {
              type: 'boolean',
              description: 'Reveal every capability the server offers, whatever the keywords matched.',
            },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              revealed: { type: 'array', items: { type: 'string' } },
              hidden: { type: 'number' },
              text: { type: 'string' },
            },
            required: ['revealed', 'text'],
          },
          render(_args, value) {
            return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2) }]
          },
        },
        execute(args, exec) {
          const entries = gate.catalog(tools)
          if (entries.length === 0) {
            return {
              revealed: [],
              hidden: 0,
              text: `The bridge has not registered any LabVIEW tool yet. Check ${STATUS_TOOL}: the upstream executable has to be installed and the bridge has to connect before anything can be revealed.`,
            }
          }
          const state = gate.revealStateFor(exec?.agent)
          const wanted = Array.isArray(args?.names) ? args.names.map((value) => String(value).trim()).filter((value) => value !== '') : []
          const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : ''
          let picked = entries
          if (wanted.length > 0) {
            picked = entries.filter((entry) =>
              wanted.some((name) => name === entry.name || name === entry.bare || `${BRIDGE_PREFIX}${name}` === entry.name),
            )
          } else if (query !== '') {
            picked = entries.filter(
              (entry) => entry.bare.toLowerCase().includes(query) || entry.description.toLowerCase().includes(query),
            )
          }
          // No filter means "give me the useful ones": the pinned starter set,
          // never the whole 75k-token catalog by accident.
          let automatic = false
          if (wanted.length === 0 && query === '' && args?.all !== true) {
            automatic = true
            const preferred = new Set([...CORE_TOOLS, ...STARTER_TOOLS])
            picked = entries.filter((entry) => preferred.has(entry.name))
          }
          let revealAll = args?.all === true
          if (revealAll || (automatic && picked.length === entries.length)) revealAll = true
          if (revealAll) {
            if (state !== null) state.all = true
            picked = entries
          } else if (state !== null) {
            for (const entry of picked) state.names.add(entry.name)
          }
          gate.reapply(exec?.agent)
          const revealedNames = picked.map((entry) => entry.name)
          const hiddenCount = entries.filter((entry) => !revealedNames.includes(entry.name) && !CORE_TOOLS.includes(entry.name)).length
          const lines = []
          lines.push(
            revealAll
              ? `Revealed all ${entries.length} LabVIEW capabilities for this session.`
              : `Revealed ${revealedNames.length} LabVIEW capabilit${revealedNames.length === 1 ? 'y' : 'ies'} for this session.`,
          )
          lines.push('')
          for (const entry of picked) lines.push(`${entry.bare} — ${entry.description.split(/\r?\n/)[0]}`)
          if (hiddenCount > 0) {
            lines.push('')
            lines.push(
              `${hiddenCount} more stay hidden to keep their schemas out of context. Call ${REVEAL_TOOL} again with \`query\` or \`names\`, or \`all: true\` for everything.`,
            )
          }
          return { revealed: revealedNames, hidden: hiddenCount, text: lines.join('\n') }
        },
      })

      register({
        name: STATUS_TOOL,
        description: STATUS_DESCRIPTION,
        parameters: { type: 'object', additionalProperties: false, properties: {} },
        output: OUTPUT_SHAPE,
        execute() {
          return buildStatus()
        },
      })

      register({
        name: INSTALL_TOOL,
        description: INSTALL_DESCRIPTION,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            waitMs: { type: 'number', description: 'How long to wait for the download before reporting progress (default 60000, max 180000).' },
            force: { type: 'boolean', description: 'Reinstall even when the pinned runtime is already present.' },
          },
        },
        output: OUTPUT_SHAPE,
        async execute(args) {
          const requested = Number(args?.waitMs)
          const waitMs = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 0), 180_000) : 60_000
          const lines = []
          const log = (message) => lines.push(`- ${message}`)
          const pending = provisionOnce(paths, {
            force: args?.force === true,
            runtimeZip: settings.runtimeZip,
            runtimeUrl: settings.runtimeUrl,
            runtimeSha256: settings.runtimeSha256,
            log,
          }).then(
            (value) => ({ ok: true, value }),
            (error) => ({ ok: false, error: errorText(error) }),
          )
          let timer = null
          const raced = await Promise.race([
            pending,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve({ timeout: true }), waitMs)
            }),
          ])
          if (timer !== null) clearTimeout(timer)
          const snapshot = inspect(paths)
          const progress = downloadProgress(paths)
          const summary = []
          summary.push(`${PACKAGE_ID} — runtime provisioning`)
          summary.push(`pin            : v${PIN.version} (${PIN.sha256.slice(0, 12)}…)`)
          summary.push(`archive        : ${humanBytes(PIN.bytes)} from GitHub`)
          summary.push('')
          for (const line of lines) summary.push(line)
          if (raced.timeout === true) {
            summary.push('')
            summary.push(
              `still running after ${waitMs} ms${
                progress === null ? '' : ` — ${humanBytes(progress.bytes)} of ${humanBytes(progress.total ?? PIN.bytes)} fetched`
              }. The download continues in the background; call ${STATUS_TOOL} later.`,
            )
            return { ok: false, status: 'in-progress', text: summary.join('\n') }
          }
          if (raced.ok !== true) {
            summary.push('')
            summary.push(`FAILED: ${raced.error}`)
            summary.push(
              `Nothing was installed. Retry ${INSTALL_TOOL}, or pass a local archive by setting the bundle setting runtimeZip to a release zip whose sha256 matches the pin.`,
            )
            return { ok: false, status: 'failed', error: raced.error, text: summary.join('\n') }
          }
          summary.push('')
          if (raced.value.changed === true) {
            summary.push(`installed v${PIN.version} at ${snapshot.exe} (${humanBytes(snapshot.bytes)}) in ${Math.round((raced.value.elapsedMs ?? 0) / 1000)} s`)
          } else {
            summary.push(`already installed: v${snapshot.installedVersion ?? PIN.version} at ${snapshot.exe} (${humanBytes(snapshot.bytes)})`)
          }
          summary.push(`the bridge picks the runtime up on its next connection attempt; if the tools stay missing, restart DSH once`)
          return { ok: true, status: snapshot.ready ? 'ready' : 'unknown', changed: raced.value.changed === true, text: summary.join('\n') }
        },
      })
      register({
        name: AGENT_TOOL,
        description: agentToolDescription(),
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            agent: {
              type: 'string',
              enum: LABVIEW_AGENTS.map((entry) => entry.id),
              description:
                'Which upstream role runs the task: labview-vi-generator, labview-vi-editor, labview-class-generator, labview-caraya-unit-test, labview-lunit-unit-test, labview-vitester-unit-test, labview-doc-generator, labview-dqmh-module.',
            },
            prompt: {
              type: 'string',
              description:
                'The complete task for the role, including everything its description asks for (paths, target folder, .lvproj, the user’s own words, and a build contract for multi-VI work).',
            },
          },
          required: ['agent', 'prompt'],
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              text: { type: 'string' },
              childId: { type: 'string' },
              name: { type: 'string' },
              stopReason: { type: 'string' },
            },
            required: ['text'],
          },
          render(_args, value) {
            return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2) }]
          },
        },
        async execute(args, exec) {
          const requested = typeof args?.agent === 'string' ? args.agent.trim() : ''
          const agent = LABVIEW_AGENTS.find((entry) => entry.id === requested)
          if (agent === undefined) {
            throw new Error(
              `${AGENT_TOOL}: unknown agent "${requested}". The eight roles are ${LABVIEW_AGENTS.map((entry) => entry.id).join(', ')}.`,
            )
          }
          const task = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
          if (task === '') throw new Error(`${AGENT_TOOL}: prompt is required — the role needs a complete task.`)

          // Resolve the role document BEFORE touching the subagent service: a
          // missing runtime must fail with the repair instruction, not a spawn.
          const document = readAgentDocument(paths, agent.id)
          if (document === null) {
            throw new Error(
              `${AGENT_TOOL}: ${agentDocumentPath(paths, agent.id)} is missing, so the ${agent.id} instructions cannot be loaded. Run ${INSTALL_TOOL} to restore the runtime, then retry.`,
            )
          }

          const subagents = serviceNamed('subagents')
          if (typeof subagents?.startActivation !== 'function') {
            throw new Error(
              `${AGENT_TOOL}: no subagent provider is available in this session, so no child can be started. A preset that mounts @deepseek-ai/dsh-tool-subagent (for example standard) provides one.`,
            )
          }

          // Same rule as the stock delegation tool: a call without a calling agent
          // has no parent to own the child, and guessing one (currentInitiator) could
          // attach it to the wrong session.
          const parent = exec?.agent
          if (parent === undefined || parent === null) {
            throw new Error(`${AGENT_TOOL} requires a calling agent (exec.agent was undefined)`)
          }

          const prompt = composeAgentPrompt({ agent, document, task })
          // A pinned model is the settings page's whole point: it applies to the
          // next child without a restart, and an unpinned role keeps inheriting,
          // so the key is omitted entirely rather than sent as `undefined`.
          const pinned = pinnedModel(paths, agent.id)
          let activation
          try {
            activation = await subagents.startActivation({
              provider: 'spawn',
              label: `LabVIEW · ${agent.id}`,
              // `prompt` is ContentBlock[], not a string: the role document is one
              // text block, exactly how the stock delegation tool hands its task over.
              prompt: [{ type: 'text', text: prompt }],
              parent,
              signal: exec?.signal,
              delivery: 'caller',
              ...(pinned === null ? {} : { agentOptions: { provider: pinned.provider, model: pinned.model } }),
            })
          } catch (error) {
            if (error?.name === 'SubagentDepthError') {
              throw new Error(
                `${AGENT_TOOL}: this session is already a subagent and the host limits delegation depth (${errorText(error)}). Do the LabVIEW work in this session instead.`,
              )
            }
            throw error
          }

          const result = await activation.result
          const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'unknown'
          if (stopReason !== 'completed') {
            throw new Error(
              `${AGENT_TOOL}: ${String(activation.name)} ended with ${stopReason}${
                typeof result?.diagnostic === 'string' ? ` — ${result.diagnostic}` : ''
              }`,
            )
          }
          const body = contentText(result?.output)
          const lines = []
          lines.push(`child          : ${String(activation.name)} (${String(activation.childId)})`)
          lines.push(`role           : ${agent.id} — ${agent.purpose}`)
          lines.push('')
          lines.push(body === '' ? 'The child finished without assistant text.' : body)
          return {
            text: lines.join('\n'),
            childId: String(activation.childId),
            name: String(activation.name),
            stopReason,
          }
        },
      })
      register({
        name: DOCTOR_TOOL,
        description: DOCTOR_DESCRIPTION,
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            probe: {
              type: 'boolean',
              description:
                'Start the installed server once to prove the handshake works (default true). Set false to keep the report to files on disk.',
            },
          },
        },
        output: { ...OUTPUT_SHAPE, render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }] },
        async execute(args) {
          try {
            return await runDoctor(ctx, args?.probe !== false)
          } catch (error) {
            throw new Error(`the doctor could not finish: ${errorText(error)}`)
          }
        },
      })
    })
  } catch (error) {
    warn(`could not inject the tools service: ${errorText(error)}`)
  }
}

/**
 * Cordis entry point. Must never throw: a bundle that fails here takes the whole
 * profile down.
 * @param {any} ctx
 * @param {unknown} [config]
 */
export function apply(ctx, config) {
  const warn = makeLogger(ctx)
  const settings = normalizeConfig(config)
  const paths = layout(dshHome())

  let launcherWritten = false
  try {
    writeLauncherSync(paths)
    launcherWritten = true
  } catch (error) {
    warn(`could not write ${paths.launcher}: ${errorText(error)}`)
  }

  const gate = registerToolGate({ ctx, warn, settings })
  // Filled in below once the browser route is registered; the status tool reads
  // it so "the page never appeared" is a sentence, not a mystery.
  const surfaces = { settings: 'not registered — the bundle has not finished activating' }
  registerTools({ ctx, warn, settings, paths, gate, surfaces })
  registerDoctorSurfaces({ ctx, warn })

  // The settings page is a browser surface: without a `connection` service there
  // is no page to serve, and registerSettingsRoute answers undefined instead of
  // failing the row. The outcome is reported by `labview_mcp_status`, because a
  // silently missing page is exactly the failure a human cannot diagnose.
  try {
    // The route reports back the moment it is really on the host: registration
    // can complete only after this row activated, once the `connection` service
    // mounts, and a status that ignored that would keep saying "missing".
    let reported = false
    const disposeRoute = registerSettingsRoute({
      ctx,
      paths,
      warn,
      bridgeTools: () => bridgedToolCount(ctx),
      subagentService: () => {
        // `ctx.get` on a service this composition never mounted may throw; the
        // page must render on such a host, so the lookup is total.
        try {
          return typeof ctx?.get?.('subagents')?.startActivation === 'function'
        } catch {
          return false
        }
      },
      onStatus: (state) => {
        // A route awaited through `inject` can land before this call returns, so
        // the flag keeps the block below from overwriting a true answer.
        reported = true
        surfaces.settings = state
      },
    })
    if (disposeRoute !== undefined) {
      if (!reported) surfaces.settings = `registered (POST ${SETTINGS_ROUTE})`
      if (typeof ctx?.effect === 'function') ctx.effect(() => disposeRoute)
    } else if (!reported) {
      surfaces.settings = 'not registered — this host has no connection.fetch route service'
    }
  } catch (error) {
    surfaces.settings = `failed — ${errorText(error)}`
    warn(`could not register ${SETTINGS_ROUTE}: ${errorText(error)}`)
  }

  // Unloading this bundle does not dispose what it registered on the tools
  // service, so hand the release back to the fiber that owns us.
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => () => gate.dispose())
    else if (typeof ctx?.on === 'function') ctx.on('dispose', () => gate.dispose())
  } catch (error) {
    warn(`could not register the plugin cleanup: ${errorText(error)}`)
  }

  if (!launcherWritten) warn('the launcher is missing, so the bridge cannot start until the next plugin start')

  if (!settings.autoProvision) {
    warn('autoProvision is off, so the runtime is only installed by the labview_mcp_install tool')
    return
  }

  const snapshot = inspect(paths)
  if (snapshot.ready && snapshot.current) {
    warn(`runtime ready at ${paths.exe}`)
    return
  }
  warn(
    snapshot.ready
      ? `the installed runtime does not match pin ${PIN.version}; run labview_mcp_install to update it`
      : `runtime missing; provisioning v${PIN.version} in the background`,
  )
  void provisionOnce(paths, {
    runtimeZip: settings.runtimeZip,
    runtimeUrl: settings.runtimeUrl,
    runtimeSha256: settings.runtimeSha256,
    log: (message) => warn(message),
  }).then(
    (value) => warn(`provisioning finished (changed: ${value.changed === true}, ${Math.round((value.elapsedMs ?? 0) / 1000)} s)`),
    (error) => warn(`provisioning failed: ${errorText(error)}`),
  )
}

export default { name: PACKAGE_ID, apply }
