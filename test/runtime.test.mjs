/** Provisioning: digest handling, state truthfulness, extraction. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { sha256Of } from '../lib/download.js'
import { readStateSync, writeLauncherSync, writeStateSync } from '../lib/launcher.js'
import { PIN, downloadProgress, inspect, provision } from '../lib/runtime.js'
import { layout } from '../lib/home.js'
import { withTempDir, writeFakeExecutable } from './helpers.mjs'

describe('pin', () => {
  it('is a full lowercase sha256', () => {
    assert.match(PIN.sha256, /^[0-9a-f]{64}$/)
    assert.match(PIN.url, /^https:\/\/github\.com\/Zuehlke\/labview-mcp\/releases\/download\/v[\d.]+\/labview-mcp\.zip$/)
    assert.ok(PIN.url.includes(`/v${PIN.version}/`))
    assert.ok(PIN.bytes > 60_000_000)
  })
})

describe('inspect', () => {
  it('reports an absent runtime as not ready', async () => {
    await withTempDir((dir) => {
      const snapshot = inspect(layout(dir))
      assert.equal(snapshot.ready, false)
      assert.equal(snapshot.bytes, 0)
      assert.equal(snapshot.installedVersion, null)
    })
  })

  it('only calls the tree current when the state carries the pinned digest', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      writeFakeExecutable(paths.exe)
      fs.writeFileSync(paths.versionFile, '3.2.6\n')
      writeStateSync(paths, { exe: paths.exe, pin: { version: '3.2.6', sha256: 'deadbeef' } })
      const stale = inspect(paths)
      assert.equal(stale.ready, true)
      assert.equal(stale.current, false)
      assert.equal(stale.upstreamVersionFile, '3.2.6')

      writeStateSync(paths, { exe: paths.exe, pin: { version: PIN.version, sha256: PIN.sha256 } })
      assert.equal(inspect(paths).current, true)
    })
  })
})

describe('launcher materialization', () => {
  it('writes the shim and the state atomically', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      const first = writeLauncherSync(paths)
      assert.equal(first.written, true)
      assert.match(fs.readFileSync(paths.launcher, 'utf8'), /runtime\.json/)
      assert.equal(writeLauncherSync(paths).written, false, 'a second write must be skipped')

      writeStateSync(paths, { exe: paths.exe, args: [] })
      assert.equal(readStateSync(paths).exe, paths.exe)
      assert.equal(readStateSync(paths).format, 1)
      const leftovers = fs.readdirSync(paths.root).filter((name) => name.endsWith('.tmp'))
      assert.deepEqual(leftovers, [], 'the temporary file must be renamed')
    })
  })
})

describe('download progress', () => {
  it('reports nothing before the first byte', async () => {
    await withTempDir((dir) => {
      assert.equal(downloadProgress(layout(dir)), null)
    })
  })

  it('reports a partial download and a cached archive', async () => {
    await withTempDir((dir) => {
      const paths = layout(dir)
      fs.mkdirSync(paths.downloads, { recursive: true })
      const archive = path.join(paths.downloads, `labview-mcp-${PIN.version}.zip`)
      fs.writeFileSync(`${archive}.part`, Buffer.alloc(1024))
      const partial = downloadProgress(paths)
      assert.equal(partial.partial, true)
      assert.equal(partial.bytes, 1024)

      fs.writeFileSync(archive, Buffer.alloc(2048))
      const cached = downloadProgress(paths)
      assert.equal(cached.partial, false)
      assert.equal(cached.bytes, 2048)
    })
  })
})

describe('provision', () => {
  it('refuses an archive whose digest does not match, and installs nothing', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      const archive = path.join(dir, 'fake.zip')
      fs.writeFileSync(archive, 'this is not the release')
      await assert.rejects(
        () => provision(paths, { runtimeZip: archive, runtimeSha256: 'f'.repeat(64) }),
        /sha256 mismatch/,
      )
      assert.equal(fs.existsSync(paths.exe), false)
      assert.equal(fs.existsSync(paths.runtime), false)
    })
  })

  it('is a no-op when the pinned tree is already installed', async () => {
    await withTempDir(async (dir) => {
      const paths = layout(dir)
      const bytes = writeFakeExecutable(paths.exe)
      writeStateSync(paths, { exe: paths.exe, pin: { version: PIN.version, sha256: PIN.sha256 }, format: 1 })
      const result = await provision(paths, {})
      assert.equal(result.changed, false)
      assert.equal(fs.statSync(paths.exe).size, bytes, 'the installed tree must be left untouched')
    })
  })

  it('installs a synthetic archive that mimics the release layout', async (t) => {
    const { spawnSync } = await import('node:child_process')
    const zipTool = process.platform === 'win32' ? 'powershell.exe' : 'zip'
    const probe = spawnSync(zipTool, process.platform === 'win32' ? ['-NoProfile', '-Command', 'exit 0'] : ['--version'])
    if (probe.status !== 0) {
      t.skip(`${zipTool} is not available to build a fixture archive`)
      return
    }
    await withTempDir(async (dir) => {
      const source = path.join(dir, 'release')
      fs.mkdirSync(path.join(source, 'bin'), { recursive: true })
      writeFakeExecutable(path.join(source, 'bin', 'LabVIEWMCP.exe'))
      fs.writeFileSync(path.join(source, 'VERSION.txt'), '9.9.9\n')
      const archive = path.join(dir, 'labview-mcp-fixture.zip')
      const zipped =
        process.platform === 'win32'
          ? spawnSync('powershell.exe', [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `Compress-Archive -Path '${path.join(source, '*')}' -DestinationPath '${archive}' -Force`,
            ])
          : spawnSync('zip', ['-qr', archive, '.'], { cwd: source })
      assert.equal(zipped.status, 0, String(zipped.stderr ?? ''))
      const digest = sha256Of(fs.readFileSync(archive))

      const paths = layout(dir)
      const result = await provision(paths, { runtimeZip: archive, runtimeSha256: digest })
      assert.equal(result.changed, true)
      assert.equal(fs.existsSync(paths.exe), true)
      assert.equal(fs.readFileSync(paths.versionFile, 'utf8').trim(), '9.9.9')
      const state = readStateSync(paths)
      assert.equal(state.pin.sha256, digest)
      assert.equal(state.exe, paths.exe)
      assert.deepEqual(state.args, [])
      assert.equal(state.cwd, path.dirname(paths.exe))
      assert.equal(inspect(paths).current, false, 'a fixture digest is not the pin')
      assert.equal(inspect(paths).ready, true)
    })
  })
})
