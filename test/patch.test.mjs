/**
 * The patch is the only thing DSH actually loads, so its two spellings of the
 * launcher path have to agree with the plugin that writes it.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { dshHome, launcherArgument, layout } from '../lib/home.js'
import { BRIDGE_PREFIX, CORE_TOOLS, SERVER_NAME, STARTER_TOOLS } from '../lib/index.js'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Evaluate a loader `!!js` expression the way `cordis-plugin-loader` does. */
function evaluate(expression) {
  // eslint-disable-next-line no-new-func
  return new Function('ctx', 'expr', 'with (ctx) { return eval(expr) }')({}, expression)
}

/** Pull `- !!js '...'` out of the patch without a YAML dependency. */
function jsExpressions(source) {
  const found = []
  const pattern = /!!js\s+'((?:[^']|'')*)'/g
  let match
  while ((match = pattern.exec(source)) !== null) found.push(match[1].replace(/''/g, "'"))
  return found
}

describe('cordis patch', () => {
  // Normalise line endings: a Windows checkout may hand us CRLF, and every
  // assertion below spells the file with `\n`.
  const source = fs.readFileSync(path.join(packageRoot, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n')

  it('declares both rows, the plugin before the bridge', () => {
    const runtime = source.indexOf('id: labview-mcp-runtime')
    const bridge = source.indexOf('id: labview-mcp-bridge')
    assert.ok(runtime > 0, 'the runtime row is missing')
    assert.ok(bridge > runtime, 'the bridge row must come after the runtime row')
    assert.match(source, /name: dsh-labview-mcp-kit\n/)
    assert.match(source, /name: '@deepseek-ai\/dsh-mcp-client'/)
  })

  it('configures a stdio bridge under the labview namespace', () => {
    assert.match(source, new RegExp(`serverName: ${SERVER_NAME}\\b`))
    assert.match(source, /transport: stdio/)
    assert.match(source, /ELECTRON_RUN_AS_NODE: '1'/)
    assert.match(source, /failOnStartupError: false/)
    assert.match(source, /enabled: true/)
  })

  it('names the bridged tools the way the plugin filters them', () => {
    assert.equal(BRIDGE_PREFIX, `mcp__${SERVER_NAME}__`)
    for (const tool of [...CORE_TOOLS, ...STARTER_TOOLS]) {
      assert.ok(tool.startsWith(BRIDGE_PREFIX), `${tool} is outside ${BRIDGE_PREFIX}`)
    }
  })

  it('spawns the host executable, not a PATH lookup', () => {
    assert.match(source, /command: !!js 'process\.execPath'/)
  })

  it('computes the same launcher path as the plugin', () => {
    const expressions = jsExpressions(source)
    assert.equal(expressions.length, 2, 'expected one expression per row value')
    const [command, args] = expressions.map((expression) => evaluate(expression))
    assert.equal(command, process.execPath)
    assert.equal(path.resolve(String(args)), path.resolve(layout(dshHome()).launcher))
    assert.equal(String(args), launcherArgument(process.env))
  })

  it('survives a DSH home that does not follow the profile layout', () => {
    const expressions = jsExpressions(source)
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = 'D:\\custom home\\dsh'
    try {
      const evaluated = expressions.map((expression) => evaluate(expression))
      assert.equal(path.resolve(String(evaluated[1])), path.resolve('D:/custom home/dsh/labview-mcp/launch.mjs'))
      assert.equal(String(evaluated[1]), launcherArgument(process.env))
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})

describe('home layout', () => {
  it('falls back to ~/.dsh when DSH_HOME is blank', () => {
    const home = dshHome({ USERPROFILE: 'C:\\Users\\example', DSH_HOME: '   ' })
    assert.equal(home, path.join('C:\\Users\\example', '.dsh'))
  })

  it('resolves DSH_HOME as given', () => {
    assert.equal(dshHome({ DSH_HOME: 'E:\\scratch\\home' }), path.resolve('E:\\scratch\\home'))
  })

  it('keeps every path under the runtime root', () => {
    const paths = layout(path.join('C:', 'Users', 'example', '.dsh'))
    for (const key of ['launcher', 'state', 'exe', 'versionFile', 'downloads', 'staging']) {
      assert.ok(paths[key].startsWith(paths.root), `${key} escaped ${paths.root}`)
    }
    assert.ok(paths.exe.endsWith(path.join('runtime', 'bin', 'LabVIEWMCP.exe')))
  })

  it('uses forward slashes in the bridge argument on every platform', () => {
    const argument = launcherArgument({ DSH_HOME: 'C:\\Users\\example\\.dsh' })
    assert.equal(argument, 'C:/Users/example/.dsh/labview-mcp/launch.mjs')
    assert.ok(!argument.includes('\\'), 'a Windows path in a YAML scalar would need escaping')
  })

  it('agrees with the patch expression under every home chain', () => {
    // DSH expands `~` itself, so the patch must too: a literal `~` directory
    // would put the launcher somewhere the plugin never writes.
    const cases = [
      { DSH_HOME: '~/scratch-home' },
      { DSH_HOME: '~' },
      { DSH_HOME: '~/a b/höme' },
      { DSH_HOME: '', USERPROFILE: 'C:\\Users\\Zoë Example' },
      { DSH_HOME: '', USERPROFILE: '', HOMEDRIVE: 'D:', HOMEPATH: '\\profiles\\example' },
    ]
    const keys = ['DSH_HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME']
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    const expressions = jsExpressions(fs.readFileSync(path.join(packageRoot, 'cordis.patch.yml'), 'utf8'))
    try {
      for (const scenario of cases) {
        for (const key of keys) delete process.env[key]
        Object.assign(process.env, scenario)
        const evaluated = expressions.map((expression) => evaluate(expression))
        const label = JSON.stringify(scenario)
        assert.equal(String(evaluated[1]), launcherArgument(process.env), `${label} disagrees with the patch`)
        assert.equal(path.resolve(String(evaluated[1])), path.resolve(layout(dshHome()).launcher), label)
        assert.ok(!String(evaluated[1]).includes('~'), `${label} left a tilde unresolved`)
      }
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  })
})

describe('package manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))

  it('is a DSH bundle with a patch', () => {
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
    assert.equal(manifest.type, 'module')
    assert.ok(fs.existsSync(path.join(packageRoot, manifest.main)))
  })

  it('exports the locale, the icon and the manifest', () => {
    assert.ok(manifest.exports['./locale/*.json'])
    assert.ok(manifest.exports['./icon'])
    assert.ok(manifest.exports['./package.json'])
  })

  it('ships every runtime file it lists in `files`', () => {
    for (const entry of manifest.files) {
      const target = path.join(packageRoot, entry)
      assert.ok(fs.existsSync(target), `files entry not found: ${entry}`)
    }
  })

  it('keeps the icon inside the display budget', () => {
    const icon = fs.statSync(path.join(packageRoot, 'icon.svg'))
    assert.ok(icon.size > 0 && icon.size <= 256 * 1024, `icon is ${icon.size} bytes`)
  })

  it('has locale entries with a title and a description, and a real detail page', () => {
    const localeDir = path.join(packageRoot, 'locale')
    const files = fs.readdirSync(localeDir).filter((file) => file.endsWith('.json'))
    assert.ok(files.length >= 2, 'expected at least English and Chinese')
    for (const file of files) {
      const locale = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8'))
      assert.ok(typeof locale.meta?.title === 'string' && locale.meta.title !== '', `${file} has no title`)
      assert.ok(typeof locale.meta?.description === 'string' && locale.meta.description !== '', `${file} has no description`)
      const detail = locale.meta.detail
      assert.ok(typeof detail === 'string' && detail.endsWith('.md'), `${file} has no detail page`)
      assert.ok(fs.existsSync(path.join(packageRoot, detail)), `${file} points at a missing ${detail}`)
    }
  })

  it('keeps each detail document a single image line with its image beside it', () => {
    const docs = path.join(packageRoot, 'docs')
    for (const file of fs.readdirSync(docs).filter((name) => name.startsWith('DETAIL') && name.endsWith('.md'))) {
      const lines = fs.readFileSync(path.join(docs, file), 'utf8').trim().split(/\r?\n/)
      assert.equal(lines.length, 1, `${file} must contain only the image line`)
      const match = /^!\[([^\]]+)\]\(([^)]+)\)$/.exec(lines[0].trim())
      assert.ok(match !== null, `${file} is not a markdown image line: ${lines[0]}`)
      assert.ok(match[1].trim() !== '', `${file} has empty alternative text`)
      assert.ok(fs.existsSync(path.join(docs, match[2])), `${file} points at a missing ${match[2]}`)
    }
  })

  it('ships a 640x300 text-free preview', () => {
    const svg = fs.readFileSync(path.join(packageRoot, 'docs', 'preview.svg'), 'utf8')
    assert.match(svg, /width="640"/)
    assert.match(svg, /height="300"/)
    assert.match(svg, /viewBox="0 0 640 300"/)
    for (const forbidden of [/<text[\s>]/, /<style[\s>]/, /<script[\s>]/, /<foreignObject[\s>]/, /font-family/]) {
      assert.equal(forbidden.test(svg), false, `preview.svg must not contain ${forbidden}`)
    }
  })

  it('pins the release workflow to a tag and to npm trusted publishing', () => {
    const workflow = fs
      .readFileSync(path.join(packageRoot, '.github', 'workflows', 'publish.yml'), 'utf8')
      .replace(/\r\n/g, '\n')
    assert.match(workflow, /^name: publish$/m)
    assert.match(workflow, /tags:\n\s+- 'v\*'/, 'the workflow must trigger on version tags')
    assert.match(workflow, /id-token: write/, 'trusted publishing needs the OIDC permission')
    assert.match(workflow, /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/)
    assert.match(workflow, /run: npm publish --access public --provenance/)
    assert.match(workflow, /runs-on: windows-latest/, 'the gates must run where the bundle runs')
    for (const job of ['verify', 'publish', 'dry-run', 'release']) {
      assert.match(workflow, new RegExp(`^  ${job}:`, 'm'), `job ${job} is missing`)
    }
  })

  it('keeps the browser half on the package version', () => {
    const ui = JSON.parse(fs.readFileSync(path.join(packageRoot, 'ui', 'package.json'), 'utf8'))
    assert.equal(ui.version, manifest.version, 'ui/package.json must track the root version')
  })

  it('documents the release path', () => {
    const doc = fs.readFileSync(path.join(packageRoot, 'docs', 'releasing.md'), 'utf8')
    assert.match(doc, /npm trust github dsh-labview-mcp-kit/)
    assert.match(doc, /publish\.yml/)
    assert.match(doc, /two days/)
  })
})
