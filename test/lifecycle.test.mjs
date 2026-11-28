/**
 * Unloading a bundle disposes the agent-scoped registrations but NOT a plain
 * guard on the tools service, so the plugin has to take its guard and its deny
 * masks down itself. Without that, disabling or upgrading the bundle leaves every
 * `mcp__labview__*` call vetoed with no `labview_tools` left to reveal them.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BRIDGE_PREFIX, apply } from '../lib/index.js'
import { fakeAgent, fakeHost, withDshHome, withTempDir } from './helpers.mjs'

const bridged = [`${BRIDGE_PREFIX}lvai_status`, `${BRIDGE_PREFIX}lvai_generate_vi`]

describe('plugin lifecycle', () => {
  it('releases its dispatch guard and its deny masks when unloaded', async () => {
    await withTempDir(async (dir) => {
      const host = fakeHost({ bridged })
      await withDshHome(dir, () => apply(host.ctx, { autoProvision: false, reveal: 'none' }))
      assert.equal(host.guards.length, 1, 'activation must install exactly one guard')

      const { agent, restrictions, released } = fakeAgent()
      host.handlers.get('agent/created')({ agent })
      assert.equal(restrictions.length, 1, 'the agent gets a deny mask')
      assert.deepEqual([...restrictions[0].deny].sort(), [...bridged].sort())

      const dispose = host.handlers.get('dispose')
      assert.equal(typeof dispose, 'function', 'the plugin must register a dispose handler')
      dispose()

      assert.equal(host.guards.length, 0, 'the dispatch guard must be released')
      assert.equal(restrictions.length, 0, 'the deny mask must be released')
      assert.equal(released.length, 1, 'the old handle must be released exactly once')
    })
  })

  it('leaves one guard behind after a reload, not two', async () => {
    await withTempDir(async (dir) => {
      const host = fakeHost({ bridged })
      await withDshHome(dir, () => apply(host.ctx, { autoProvision: false, reveal: 'none' }))
      host.handlers.get('dispose')()

      await withDshHome(dir, () => apply(host.ctx, { autoProvision: false, reveal: 'none' }))
      assert.equal(host.guards.length, 1, 'a reload must not stack a second guard')
    })
  })

  it('works when the host offers no disposal hook at all', async () => {
    await withTempDir(async (dir) => {
      const host = fakeHost({ bridged })
      const bare = { ...host.ctx, effect: undefined }
      delete bare.on
      await withDshHome(dir, () => apply(bare, { autoProvision: false, reveal: 'none' }))
      assert.equal(host.guards.length, 1, 'activation must still work')
      assert.deepEqual(
        host.warnings.filter((line) => line.includes('could not register the plugin cleanup')),
        [],
        'a missing dispose hook is not a warning: it is simply absent',
      )
    })
  })
})
