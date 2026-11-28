/**
 * The host plugin, exercised against a fake host: registration, the reveal gate,
 * and the report. No network and no DSH involved.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { CORE_TOOLS, LABVIEW_AGENTS, agentDocumentPath, agentDocuments, apply, composeAgentPrompt, readAgentDocument } from '../lib/index.js'
import { layout } from '../lib/home.js'
import { readPreferences, writePreferences } from '../lib/settings.js'
import { fakeAgent, fakeHost, fakeSubagents, withDshHome, withTempDir } from './helpers.mjs'

const STATUS = 'mcp__labview__lvai_status'
const GENERATE = 'mcp__labview__lvai_generate_vi'
const DESCRIBE = 'mcp__labview__lvai_describe_vi'
const BUNDLE_TOOLS = ['labview_tools', 'labview_mcp_status', 'labview_mcp_install']

/** @param {Record<string, unknown>} config */
async function bootInto(host, dir, config) {
  await withDshHome(dir, () => apply(host.ctx, config))
  return host
}

/** @param {string} dir @param {Record<string, unknown>} config */
async function boot(dir, config) {
  const host = await bootInto(fakeHost(), dir, config)
  for (const name of [STATUS, GENERATE, DESCRIBE]) host.registered.set(name, { name, description: `bridged ${name}` })
  return host
}

/** Ask the gate to recompute for one agent, the way a step boundary does. */
function restrictFor(host, agent) {
  host.handlers.get('agent/created')({ agent: agent.agent })
  return agent.restrictions.at(-1)
}

describe('plugin activation', () => {
  it('registers the three bundle tools and writes the launcher', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false })
      for (const name of BUNDLE_TOOLS) {
        assert.ok(host.registered.has(name), `${name} was not registered`)
        const definition = host.registered.get(name)
        assert.equal(typeof definition.execute, 'function')
        assert.equal(definition.parameters?.type, 'object')
        assert.equal(typeof definition.output?.render, 'function')
      }
      const paths = layout(dir)
      assert.equal(fs.existsSync(paths.launcher), true)
      assert.match(fs.readFileSync(paths.launcher, 'utf8'), /LabVIEW MCP runtime is not installed/)
      assert.deepEqual(
        host.warnings.filter((line) => /could not/.test(line)),
        [],
        'a clean activation must not fail',
      )
    })
  })

  it('never throws when the host offers no tools service', async () => {
    const warnings = []
    const bare = {
      logger: () => ({ warn: (message) => warnings.push(message) }),
      on: () => () => {},
      get: () => undefined,
      inject: () => {
        throw new Error('no such service: tools')
      },
    }
    await withTempDir(async (dir) => {
      await withDshHome(dir, () => apply(bare, { autoProvision: false }))
    })
    assert.ok(warnings.some((line) => /tools service/.test(line)), warnings.join('\n'))
  })
})

describe('reveal gate', () => {
  it('denies every bridged schema under reveal: none', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false, reveal: 'none' })
      const agent = fakeAgent()
      const restriction = restrictFor(host, agent)
      assert.deepEqual(restriction.deny.slice().sort(), [DESCRIBE, GENERATE, STATUS].sort())
      assert.equal(restriction.deny.includes('labview_tools'), false, 'the reveal tool itself stays visible')
    })
  })

  it('keeps the core set visible under the default policy', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false })
      const restriction = restrictFor(host, fakeAgent())
      assert.equal(restriction.deny.includes(STATUS), false, 'lvai_status is core')
      assert.equal(restriction.deny.includes(DESCRIBE), false, 'lvai_describe_vi is core')
      assert.equal(restriction.deny.includes(GENERATE), true, 'lvai_generate_vi is not core')
      assert.ok(CORE_TOOLS.includes(STATUS))
    })
  })

  it('treats an unknown reveal value as core', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false, reveal: 'everything' })
      assert.equal(restrictFor(host, fakeAgent()).deny.includes(STATUS), false)
    })
  })

  it('reveals one tool and keeps the rest denied', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false, reveal: 'none' })
      const agent = fakeAgent()
      host.handlers.get('agent/created')({ agent: agent.agent })

      const reveal = host.registered.get('labview_tools')
      const value = reveal.execute({ names: ['lvai_generate_vi'] }, { agent: agent.agent })
      assert.deepEqual(value.revealed, [GENERATE])
      assert.match(value.text, /Revealed 1 LabVIEW capability/)

      const deny = agent.restrictions.at(-1).deny
      assert.equal(deny.includes(GENERATE), false, 'the revealed tool stays visible')
      assert.equal(deny.includes(STATUS), true, 'the rest stays hidden')

      const guard = host.guards.at(-1)
      assert.equal(guard({ name: GENERATE, agent: agent.agent }), undefined)
      assert.match(String(guard({ name: STATUS, agent: agent.agent })), /hidden/)
      // No agent (an internal dispatch) is never vetoed by this bundle.
      assert.equal(guard({ name: STATUS }), undefined)
    })
  })

  it('reveals by keyword and then everything', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false, reveal: 'none' })
      const agent = fakeAgent()
      host.handlers.get('agent/created')({ agent: agent.agent })
      const reveal = host.registered.get('labview_tools')

      const byQuery = reveal.execute({ query: 'generate' }, { agent: agent.agent })
      assert.deepEqual(byQuery.revealed, [GENERATE])

      const everything = reveal.execute({ all: true }, { agent: agent.agent })
      assert.equal(everything.revealed.length, 3)
      const guard = host.guards.at(-1)
      for (const name of [STATUS, GENERATE, DESCRIBE]) {
        assert.equal(guard({ name, agent: agent.agent }), undefined, `${name} should be callable after all: true`)
      }
    })
  })

  it('restricts each agent scope separately', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false, reveal: 'none' })
      const agent = fakeAgent()
      host.handlers.get('agent/created')({ agent: agent.agent })
      assert.equal(agent.restrictions.length, 1)
      assert.deepEqual(agent.restrictions[0].deny.slice().sort(), [DESCRIBE, GENERATE, STATUS].sort())
      // A second event with the same decision must not stack another mask.
      host.handlers.get('agent/created')({ agent: agent.agent })
      assert.equal(agent.restrictions.length, 1)
    })
  })

  it('recomputes when the bridge registers its schemas late', async () => {
    await withTempDir(async (dir) => {
      const host = await bootInto(fakeHost(), dir, { autoProvision: false, reveal: 'none' })
      const agent = fakeAgent()
      host.handlers.get('agent/created')({ agent: agent.agent })
      assert.equal(agent.restrictions.length, 0, 'nothing to deny before the bridge connects')
      host.registered.set(STATUS, { name: STATUS, description: 'bridged' })
      host.handlers.get('tools/change')()
      assert.deepEqual(agent.restrictions.at(-1).deny, [STATUS])
    })
  })
})

describe('reporting', () => {
  it('says the runtime is missing and names the next step', async () => {
    await withTempDir(async (dir) => {
      const host = await bootInto(fakeHost(), dir, { autoProvision: false })
      const value = host.registered.get('labview_mcp_status').execute()
      assert.equal(value.ready, false)
      assert.equal(value.runtime.ready, false)
      assert.match(value.text, /runtime\s+: NOT installed/)
      assert.match(value.text, /next step\s+: call labview_mcp_install/)
      assert.match(value.text, /launcher\s+: present/)
      assert.equal(value.text.includes('MISSING'), false, 'the launcher was just written')
    })
  })

  it('reports registered bridge tools and the reveal policy', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false, reveal: 'core' })
      const value = host.registered.get('labview_mcp_status').execute()
      assert.equal(value.bridge.toolCount, 3)
      assert.match(value.text, /3 mcp__labview__\* tools registered/)
      assert.match(value.text, /reveal policy\s+: core/)
    })
  })

  // A settings page that never appeared is invisible everywhere else, so the
  // status report has to say which of the two states the host is in.
  it('reports the settings route as registered when the host has one', async () => {
    await withTempDir(async (dir) => {
      const host = await bootInto(fakeHost({ routes: true }), dir, { autoProvision: false })
      const value = host.registered.get('labview_mcp_status').execute()
      assert.equal(value.settingsPage.route, '/api/labview/settings')
      assert.equal(value.settingsPage.state, 'registered (POST /api/labview/settings)')
      assert.match(value.text, /settings page\s+: registered \(POST \/api\/labview\/settings\)/)
      assert.equal(host.routes.length, 1, 'exactly one route per activation')
      assert.equal(host.routes[0].path, '/api/labview/settings')
    })
  })

  it('reports the settings route as unavailable without a browser channel', async () => {
    await withTempDir(async (dir) => {
      const host = await bootInto(fakeHost(), dir, { autoProvision: false })
      const value = host.registered.get('labview_mcp_status').execute()
      assert.equal(value.settingsPage.state, 'not registered — this host has no connection.fetch route service')
      assert.match(value.text, /settings page\s+: not registered — this host has no connection\.fetch route service/)
    })
  })

  it('says the bridge has not connected when no schema exists', async () => {    await withTempDir(async (dir) => {
      const host = await bootInto(fakeHost(), dir, { autoProvision: false })
      const value = host.registered.get('labview_mcp_status').execute()
      assert.equal(value.bridge.toolCount, 0)
      assert.match(value.text, /none registered yet/)
    })
  })

  it('refuses to reveal anything while the bridge has no tools', async () => {
    await withTempDir(async (dir) => {
      const host = await bootInto(fakeHost(), dir, { autoProvision: false })
      const value = host.registered.get('labview_tools').execute({}, {})
      assert.deepEqual(value.revealed, [])
      assert.match(value.text, /has not registered any LabVIEW tool yet/)
    })
  })

  it('accepts bare and namespaced names alike', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false, reveal: 'none' })
      const value = host.registered.get('labview_tools').execute({ names: ['lvai_status', 'mcp__labview__lvai_describe_vi'] }, {})
      assert.deepEqual(value.revealed.slice().sort(), [STATUS, DESCRIBE].sort())
    })
  })
})

describe('install tool', () => {
  it('reports a failure instead of hanging when the archive cannot be fetched', async () => {
    await withTempDir(async (dir) => {
      const host = fakeHost()
      await withDshHome(dir, () =>
        apply(host.ctx, {
          autoProvision: false,
          // A localhost port nobody listens on: fails in well under a second.
          runtimeUrl: 'http://127.0.0.1:9/labview-mcp.zip',
        }),
      )
      const value = await host.registered.get('labview_mcp_install').execute({ waitMs: 5000 })
      assert.equal(value.ok, false)
      assert.equal(value.status, 'failed')
      assert.match(value.text, /FAILED/)
      assert.match(value.text, /runtimeZip/)
      assert.equal(fs.existsSync(path.join(dir, 'labview-mcp', 'runtime')), false)
    })
  })
})

const AGENT_IDS = LABVIEW_AGENTS.map((entry) => entry.id)
const CARAYA = 'labview-caraya-unit-test'
const CARAYA_MARKER = 'You write **Caraya** unit tests'

/**
 * Write role documents into the fixture's runtime tree, the way an installed
 * release lays them out (`runtime/bin/claude/agents/<id>.md`).
 * @param {string} dir
 * @param {{ ids?: string[], body?: (id: string) => string }} [options]
 */
function writeRuntimeAgents(dir, options = {}) {
  const ids = options.ids ?? AGENT_IDS
  const paths = layout(dir)
  const target = path.dirname(agentDocumentPath(paths, ids[0]))
  fs.mkdirSync(target, { recursive: true })
  for (const id of ids) {
    const text =
      options.body?.(id) ??
      `---\nname: ${id}\ndescription: >-\n  role ${id}\ntools: Read, Write, mcp__labview__lvai_status\n---\n\nYou are ${id}. Marker ${id}-marker.\n`
    fs.writeFileSync(path.join(target, `${id}.md`), text, 'utf8')
  }
  return paths
}

/** Run the delegation tool with a calling agent and a signal, like a step does. */
function delegate(host, args, exec = { agent: fakeAgent().agent, signal: new AbortController().signal }) {
  return host.registered.get('labview_agent').execute(args, exec)
}

describe('labview agents', () => {
  it('enumerates the eight upstream roles and translates the parent verbs', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false })
      const definition = host.registered.get('labview_agent')
      assert.ok(definition, 'labview_agent was not registered')
      assert.deepEqual(definition.parameters.properties.agent.enum, AGENT_IDS)
      assert.deepEqual(definition.parameters.required, ['agent', 'prompt'])
      assert.match(definition.description, /send_message/)
      assert.match(definition.description, /NEEDS CLARIFICATION/)
      for (const id of AGENT_IDS) assert.ok(definition.description.includes(id), `${id} missing from the routing table`)
    })
  })

  it('sends no agentOptions when the role is not pinned', async () => {
    await withTempDir(async (dir) => {
      const subagents = fakeSubagents()
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      writeRuntimeAgents(dir)
      await delegate(host, { agent: CARAYA, prompt: 'write tests' })
      assert.equal(subagents.calls.length, 1)
      // Present-but-undefined would still create the key, and DSH would treat it
      // as an explicit choice instead of inheriting.
      assert.equal('agentOptions' in subagents.calls[0], false)
    })
  })

  it('passes the pinned model as agentOptions', async () => {
    await withTempDir(async (dir) => {
      const subagents = fakeSubagents()
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      const paths = writeRuntimeAgents(dir)
      writePreferences(paths, { [CARAYA]: { provider: 'deepseek', model: 'deepseek-chat' } })
      await delegate(host, { agent: CARAYA, prompt: 'write tests' })
      assert.deepEqual(subagents.calls[0].agentOptions, { provider: 'deepseek', model: 'deepseek-chat' })
      // The pin is per role: another role must still inherit.
      await delegate(host, { agent: 'labview-vi-generator', prompt: 'build it' })
      assert.equal('agentOptions' in subagents.calls[1], false)
    })
  })

  it('rejects an unknown role without starting a child', async () => {    await withTempDir(async (dir) => {
      const subagents = fakeSubagents()
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      writeRuntimeAgents(dir)
      await assert.rejects(delegate(host, { agent: 'labview-nope', prompt: 'do it' }), /unknown agent "labview-nope"/)
      assert.equal(subagents.calls.length, 0)
    })
  })

  it('names labview_mcp_install when the runtime documents are missing', async () => {
    await withTempDir(async (dir) => {
      const subagents = fakeSubagents()
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      await assert.rejects(delegate(host, { agent: CARAYA, prompt: 'write tests' }), /labview_mcp_install/)
      assert.equal(subagents.calls.length, 0)
    })
  })

  it('requires a calling agent, like the stock delegation tool', async () => {
    await withTempDir(async (dir) => {
      const subagents = fakeSubagents()
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      writeRuntimeAgents(dir)
      await assert.rejects(delegate(host, { agent: CARAYA, prompt: 'write tests' }, { agent: undefined }), /exec\.agent was undefined/)
      assert.equal(subagents.calls.length, 0)
    })
  })

  it('reports the missing subagent service instead of throwing somewhere else', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false })
      writeRuntimeAgents(dir)
      await assert.rejects(delegate(host, { agent: CARAYA, prompt: 'write tests' }), /no subagent provider/)
    })
  })

  it('spawns the child with the role document and no preset', async () => {
    await withTempDir(async (dir) => {
      const subagents = fakeSubagents({ output: [{ type: 'text', text: 'suite is green' }] })
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      writeRuntimeAgents(dir)
      const value = await delegate(host, { agent: CARAYA, prompt: 'test the accessors' })
      assert.equal(subagents.calls.length, 1)
      const spec = subagents.calls[0]
      assert.equal(spec.provider, 'spawn')
      assert.equal(spec.label, `LabVIEW · ${CARAYA}`)
      assert.equal(spec.delivery, 'caller')
      assert.equal(Object.hasOwn(spec, 'agentPreset'), false, 'the preset key must be absent, not undefined')
      assert.ok(spec.signal instanceof AbortSignal)
      assert.deepEqual(spec.prompt.map((block) => block.type), ['text'])
      const text = spec.prompt[0].text
      assert.ok(text.startsWith(`<labview-delegation agent="${CARAYA}">`), text.slice(0, 120))
      assert.match(text, /Upstream allowlist: Read, Write, mcp__labview__lvai_status/)
      assert.match(text, /You are labview-caraya-unit-test\. Marker labview-caraya-unit-test-marker\./)
      assert.match(text, /<task>\ntest the accessors\n<\/task>/)
      assert.match(value.text, /suite is green/)
      assert.equal(value.childId, 'child-1')
      assert.equal(value.stopReason, 'completed')
    })
  })

  it('delivers template-looking prose unchanged', async () => {
    await withTempDir(async (dir) => {
      const subagents = fakeSubagents()
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      writeRuntimeAgents(dir, {
        body: (id) => `---\nname: ${id}\ntools: Read\n---\n\ntext: {{PLACEHOLDER}} and "{{STUB_X}}" stay prose\n`,
      })
      await delegate(host, { agent: CARAYA, prompt: 'go' })
      const text = subagents.calls[0].prompt[0].text
      assert.match(text, /\{\{PLACEHOLDER\}\}/)
      assert.match(text, /\{\{STUB_X\}\}/)
    })
  })

  it('surfaces a child that did not complete', async () => {
    await withTempDir(async (dir) => {
      const subagents = fakeSubagents({ stopReason: 'error', diagnostic: 'LabVIEW was closed', output: [] })
      const host = await bootInto(fakeHost({ subagents }), dir, { autoProvision: false })
      writeRuntimeAgents(dir)
      await assert.rejects(delegate(host, { agent: CARAYA, prompt: 'go' }), /ended with error — LabVIEW was closed/)
    })
  })

  it('counts the role documents in the status report', async () => {
    await withTempDir(async (dir) => {
      const host = await boot(dir, { autoProvision: false })
      const status = host.registered.get('labview_mcp_status')
      const missing = await status.execute({})
      assert.match(missing.text, /agents\s+: 0\/8 /)
      const paths = writeRuntimeAgents(dir)
      assert.deepEqual(agentDocuments(paths).missing, [])
      const value = host.registered.get('labview_mcp_status').execute({})
      assert.match(value.text, /agents\s+: 8\/8 documents present/)
      assert.equal(value.agents.present, 8)
    })
  })

  it('keeps the role-marker assertion honest (negative control)', async () => {
    await withTempDir(async (dir) => {
      const paths = writeRuntimeAgents(dir, {
        body: (id) => `---\nname: ${id}\ntools: Read\n---\n\n${id === CARAYA ? `${CARAYA_MARKER}.\n` : ''}`,
      })
      const document = readAgentDocument(paths, CARAYA)
      assert.ok(document !== null)
      const withText = composeAgentPrompt({ agent: { id: CARAYA }, document, task: 'go' })
      assert.ok(withText.includes(CARAYA_MARKER))
      const empty = composeAgentPrompt({ agent: { id: CARAYA }, document: { text: '' }, task: 'go' })
      assert.equal(empty.includes(CARAYA_MARKER), false, 'an empty document must not satisfy the marker assertion')
    })
  })
})
