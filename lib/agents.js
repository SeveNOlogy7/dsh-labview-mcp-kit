/**
 * The eight role agents the upstream server ships as `agents/*.md` (a second,
 * client-ready copy lives at `bin/claude/agents/*.md`). DSH has no per-agent
 * files and no Agent tool, so each one is reached through `labview_agent`:
 * the child is an ordinary DSH subagent that composes from the CALLER's preset
 * and receives the role document as its task text. Nothing is declared as a
 * preset, so no `labview-*` entry can appear in the preset picker.
 *
 * Kept apart from `index.js` because two surfaces need it: the tool there, and
 * the doctor's "are the role documents installed" check.
 *
 * `purpose` and `pass` come from the upstream orchestrator brief's table; they
 * generate the tool's routing table, the enum descriptions and the tests from
 * one place.
 */
import fs from 'node:fs'
import path from 'node:path'

export const LABVIEW_AGENTS = Object.freeze([
  {
    id: 'labview-vi-generator',
    purpose: 'a new VI, or a SUPPLIED VI whose front panel must be kept (it grafts the diagram into it)',
    pass: 'the paths, the target folder, the .lvproj, and the user’s own words',
  },
  {
    id: 'labview-vi-editor',
    purpose: 'change an existing VI, or tidy its diagram',
    pass: 'the .vi path, the .lvproj, and what must change',
  },
  {
    id: 'labview-class-generator',
    purpose: 'a class, class hierarchy, interface, or library (.lvlib)',
    pass: 'the target folder, the .lvproj, the member list, and the user’s own words',
  },
  {
    id: 'labview-caraya-unit-test',
    purpose: 'unit tests — Caraya is the default framework',
    pass: 'the subject as .vi paths or a .lvclass path, the target directory, the .lvproj, and any case the user named',
  },
  {
    id: 'labview-lunit-unit-test',
    purpose: 'LUnit tests — only when the user names LUnit',
    pass: 'the subject, the target directory, the .lvproj, and the named cases',
  },
  {
    id: 'labview-vitester-unit-test',
    purpose: 'VI Tester tests — only when the user names VI Tester',
    pass: 'the subject, the target directory, the .lvproj, and the named cases',
  },
  {
    id: 'labview-doc-generator',
    purpose: 'documentation for a VI, class, or project',
    pass: 'the paths, the .lvproj, and the audience or format the user asked for',
  },
  {
    id: 'labview-dqmh-module',
    purpose: 'a DQMH module or event',
    pass: 'the module name, the target folder, the .lvproj, and the events the user named',
  },
])

/** The tool the model calls; the name the router description refers to. */
export const AGENT_TOOL = 'labview_agent'

/**
 * The description is also the translation layer: the upstream server's own
 * instructions (delivered to the parent as MCP server instructions) tell Claude
 * to use `Agent(...)` and `SendMessage(...)`, and a model reading those will look
 * for those tools. The first three lines say what they are here.
 */
export function agentToolDescription() {
  const lines = []
  lines.push(
    'Delegate one LabVIEW task to one of the eight role agents the upstream LabVIEW MCP server ships. Include everything the role needs: the paths, the .lvproj, the target folder and the user’s own words.',
  )
  lines.push('')
  lines.push('If the upstream instructions say `Agent(<role>, …)`, call this tool with that role. `SendMessage(<child>, …)` is `send_message` with the child this tool returns. A child that answers NEEDS CLARIFICATION is continued with `send_message` — never start a second child for the same work.')
  lines.push('')
  lines.push('Roles:')
  for (const agent of LABVIEW_AGENTS) lines.push(`- ${agent.id} — ${agent.purpose} (pass: ${agent.pass})`)
  lines.push('')
  lines.push(
    'The child composes from the caller’s preset and never becomes a preset of its own; it inherits this session’s LabVIEW tools and permissions, and sees the upstream role document as its task.',
  )
  return lines.join('\n')
}

/**
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {string} id
 */
export function agentDocumentPath(paths, id) {
  return path.join(paths.runtime, 'bin', 'claude', 'agents', `${id}.md`)
}

/**
 * Upstream ships the role as a CRLF markdown file with YAML frontmatter. It is
 * delivered verbatim apart from line endings: `{{PLACEHOLDER}}` inside the LUnit
 * document is prose, and a template-looking rewrite would corrupt it.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 * @param {string} id
 * @returns {{ path: string, text: string } | null}
 */
export function readAgentDocument(paths, id) {
  const file = agentDocumentPath(paths, id)
  try {
    return { path: file, text: fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') }
  } catch {
    return null
  }
}

/**
 * How many role documents the installed runtime carries. Cheap enough for the
 * status tool, and the only visible signal when the subagent service is missing.
 * @param {ReturnType<typeof import('./home.js').layout>} paths
 */
export function agentDocuments(paths) {
  const present = []
  const missing = []
  for (const agent of LABVIEW_AGENTS) {
    if (fs.existsSync(agentDocumentPath(paths, agent.id))) present.push(agent.id)
    else missing.push(agent.id)
  }
  return { present, missing, total: LABVIEW_AGENTS.length }
}

/**
 * The `tools:` line of the frontmatter, as a list. It is prose to the child, not
 * policy — the reveal gate still decides what it can actually call.
 * @param {string} text
 */
export function parseAgentAllowlist(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return []
  const end = normalized.indexOf('\n---', 4)
  if (end === -1) return []
  const frontmatter = normalized.slice(4, end)
  const lines = frontmatter.split('\n')
  const start = lines.findIndex((line) => /^tools:\s*/.test(line))
  if (start === -1) return []
  const collected = [lines[start].replace(/^tools:\s*/, '')]
  for (const line of lines.slice(start + 1)) {
    if (/^[A-Za-z_][\w-]*:/.test(line)) break
    collected.push(line)
  }
  return collected
    .join(' ')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/**
 * @param {{ agent: { id: string }, document: { text: string }, task: string }} input
 */
export function composeAgentPrompt({ agent, document, task }) {
  const allowlist = parseAgentAllowlist(document.text)
  const lines = []
  lines.push(`<labview-delegation agent="${agent.id}">`)
  if (allowlist.length > 0) {
    lines.push(`Upstream allowlist: ${allowlist.join(', ')} — use only these; if you need another tool, stop and say so.`)
  }
  lines.push(
    'Shared LabVIEW: another agent may hold the LabVIEW session — never open or close a project and never swap subVIs; call lvai_placeholder_subvi and report the socket name instead.',
  )
  lines.push('No sibling messaging: when you need something, end with a NEEDS CLARIFICATION block instead of writing to another agent.')
  lines.push('LabVIEW tools beyond the eight core ones stay hidden until labview_tools reveals them; call it before you reach for anything else.')
  lines.push('')
  lines.push(document.text.trim())
  lines.push('')
  lines.push('<task>')
  lines.push(task)
  lines.push('</task>')
  lines.push('</labview-delegation>')
  return lines.join('\n')
}

/** @param {unknown} blocks */
export function contentText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block) => (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
    .trim()
}
