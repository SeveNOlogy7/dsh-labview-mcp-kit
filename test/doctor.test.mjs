/**
 * The doctor is the answer to "why is LabVIEW MCP not working" — so the tests
 * pin the two things that make it useful: the verdict ranks checks by cause
 * (a missing runtime outranks the bridge that cannot connect to it), and every
 * failure carries exactly one next action.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { diagnose, renderReport } from '../lib/doctor.js'
import { layout } from '../lib/home.js'
import { PIN } from '../lib/runtime.js'
import { writeStateSync } from '../lib/launcher.js'
import { LABVIEW_AGENTS } from '../lib/agents.js'
import { apply } from '../lib/index.js'
import { fakeHost, withTempDir, writeFakeExecutable } from './helpers.mjs'

/**
 * A home that looks like a healthy install, without a 85 MB download.
 * @param {string} dir
 */
async function healthyHome(dir) {
  const paths = layout(dir)
  fs.mkdirSync(path.join(paths.runtime, 'bin', 'claude', 'agents'), { recursive: true })
  writeFakeExecutable(paths.exe)
  fs.writeFileSync(paths.versionFile, `tag: v${PIN.version}\n`)
  for (const agent of LABVIEW_AGENTS) {
    fs.writeFileSync(path.join(paths.runtime, 'bin', 'claude', 'agents', `${agent.id}.md`), `---\nname: ${agent.id}\n---\n# ${agent.id}\n`)
  }
  writeStateSync(paths, {
    exe: paths.exe,
    args: [],
    cwd: path.dirname(paths.exe),
    pin: { version: PIN.version, sha256: PIN.sha256, url: PIN.url },
    source: 'test',
    installedAt: new Date().toISOString(),
  })
  fs.writeFileSync(paths.launcher, fs.readFileSync(new URL('../lib/launch-template.mjs', import.meta.url)))
  return paths
}

/** @param {string} file */
function ageFile(file, minutes) {
  const when = new Date(Date.now() - minutes * 60 * 1000)
  fs.utimesSync(file, when, when)
}

describe('doctor verdicts', () => {
  it('fails on a home with no runtime and names the install tool', async () => {
    await withTempDir(async (dir) => {
      const report = await diagnose({ paths: layout(dir), bridgeTools: 0, subagentService: false, probe: false })
      assert.equal(report.level, 'fail')
      const runtime = report.checks.find((entry) => entry.id === 'runtime')
      assert.equal(runtime.level, 'fail')
      assert.match(report.text, /verdict: BROKEN/)
      assert.match(report.text, /next: restart DSH/)
    })
  })

  it('reports a healthy home as healthy, with the probe skipped on request', async () => {
    await withTempDir(async (dir) => {
      const paths = await healthyHome(dir)
      const report = await diagnose({ paths, bridgeTools: 124, subagentService: true, probe: false })
      assert.equal(report.level, 'ok', report.text)
      assert.equal(report.ok, true)
      assert.deepEqual(
        report.checks.map((entry) => entry.id),
        ['home', 'launcher', 'runtime', 'pin', 'version', 'lock', 'stale', 'cache', 'agents', 'subagents', 'bridge', 'probe'],
        'the report must carry the twelve documented checks, in dependency order',
      )
      assert.match(report.text, /verdict: HEALTHY/)
      assert.match(report.text, /probe {2,}skipped \(status only\)/)
      assert.match(report.text, /agents {2,}8\/8 role documents present/)
    })
  })

  it('treats a fresh provisioning lock as blocking and a stale one as advice', async () => {
    await withTempDir(async (dir) => {
      const paths = await healthyHome(dir)
      const lock = path.join(paths.root, 'provision.lock')
      fs.writeFileSync(lock, 'pid 4242')
      const fresh = await diagnose({ paths, bridgeTools: 1, subagentService: true, probe: false })
      assert.equal(fresh.checks.find((entry) => entry.id === 'lock').level, 'fail')
      assert.match(fresh.text, /another window is installing right now \(pid 4242\)/)

      ageFile(lock, 30)
      const stale = await diagnose({ paths, bridgeTools: 1, subagentService: true, probe: false })
      assert.equal(stale.checks.find((entry) => entry.id === 'lock').level, 'warn')
      assert.match(stale.text, /stale lock from 30 min ago/)
    })
  })

  it('warns about an interrupted download without blocking', async () => {
    await withTempDir(async (dir) => {
      const paths = await healthyHome(dir)
      fs.mkdirSync(paths.downloads, { recursive: true })
      fs.writeFileSync(path.join(paths.downloads, `labview-mcp-${PIN.version}.zip.part`), Buffer.alloc(2048))
      const report = await diagnose({ paths, bridgeTools: 3, subagentService: true, probe: false })
      assert.equal(report.level, 'warn')
      assert.match(report.text, /cache {2,}interrupted download/)
      assert.match(report.text, /verdict: USABLE with 1 warning/)
    })
  })

  it('counts missing role documents and a missing subagent provider as warnings', async () => {
    await withTempDir(async (dir) => {
      const paths = await healthyHome(dir)
      for (const agent of LABVIEW_AGENTS.slice(4)) fs.rmSync(path.join(paths.runtime, 'bin', 'claude', 'agents', `${agent.id}.md`))
      const report = await diagnose({ paths, bridgeTools: 0, subagentService: false, probe: false })
      assert.match(report.text, /agents {2,}4\/8 role documents/)
      assert.match(report.text, /subagents {2,}no subagent provider/)
      assert.match(report.text, /bridge {2,}no bridged LabVIEW tool/)
      assert.equal(report.level, 'warn')
    })
  })

  it('proves the handshake, and fails honestly when the executable is not one', async () => {
    await withTempDir(async (dir) => {
      const paths = await healthyHome(dir)
      fs.writeFileSync(paths.exe, Buffer.alloc(1024 * 1024, 0x41))
      const report = await diagnose({ paths, bridgeTools: 1, subagentService: true, probe: true, timeoutMs: 8000 })
      const probe = report.checks.find((entry) => entry.id === 'probe')
      assert.equal(probe.level, 'fail', probe.detail)
      assert.match(probe.detail, /could not start|exited with code|no answer within/)
      assert.match(report.text, /run the executable from a terminal/)
    })
  })

  it('renders a report for a caller that already has the checks', () => {
    const text = renderReport(layout('C:/tmp/x'), [
      { id: 'home', level: 'ok', detail: 'C:/tmp/x' },
      { id: 'runtime', level: 'fail', detail: 'NOT installed' },
    ], 'fail')
    assert.match(text, /^dsh-labview-mcp-kit — doctor/)
    assert.match(text, /FAIL {2}runtime/)
    assert.match(text, /run labview_mcp_install/)
  })
})

describe('doctor surfaces', () => {
  it('registers the tool, the command and the bundled skill', async () => {
    await withTempDir(async (dir) => {
      const host = fakeHost()
      const commands = []
      const skills = []
      host.services.commands = { register: (definition) => (commands.push(definition), () => {}) }
      host.services.skills = { register: (definition) => (skills.push(definition), () => {}) }
      const previous = process.env.DSH_HOME
      process.env.DSH_HOME = dir
      try {
        await apply(host.ctx, { autoProvision: false })
        assert.deepEqual(host.warnings.filter((line) => line.includes('doctor')), [])
        const tool = host.registered.get('labview_mcp_doctor')
        assert.ok(tool, 'the doctor tool must be registered')
        assert.equal(tool.parameters.properties.probe.type, 'boolean')

        assert.equal(commands.length, 1)
        assert.equal(commands[0].name, 'labview-mcp-doctor')
        const result = await commands[0].handler({})
        assert.equal(result.kind, 'success')
        assert.match(result.text, /^dsh-labview-mcp-kit — doctor/)
        assert.match(result.text, new RegExp(`^home: ${dir.replace(/\\/g, '\\\\')}`, 'm'))

        assert.equal(skills.length, 1)
        assert.equal(skills[0].name, 'labview-mcp-doctor')
        assert.equal(skills[0].source, 'bundled')
        assert.equal(skills[0].invocation.modelInvocable, true)
        assert.match(skills[0].content, /^# LabVIEW MCP doctor/)
        assert.doesNotMatch(skills[0].content, /^---/)
      } finally {
        if (previous === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previous
      }
    })
  })
})
