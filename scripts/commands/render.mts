import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  CORE_CODIFY_GATES,
  OPTIONAL_RUST_CODIFY_GATES,
} from '../codify/gates.mts'
import type { CommandEntry } from '../develop/lookup/run.mts'
import { normalizePath } from '../lib/paths.mts'
import type { ResultFinding } from '../lib/result.mts'
import { loadPlaybooks } from '../play/run.mts'

export const COMMANDS_START_MARKER = '<!-- commands:start -->'
export const COMMANDS_END_MARKER = '<!-- commands:end -->'
export const PLAYBOOKS_START_MARKER = '<!-- playbooks:start -->'
export const PLAYBOOKS_END_MARKER = '<!-- playbooks:end -->'
export const GATES_START_MARKER = '<!-- gates:start -->'
export const GATES_END_MARKER = '<!-- gates:end -->'
export const SKILLS_START_MARKER = '<!-- skills:start -->'
export const SKILLS_END_MARKER = '<!-- skills:end -->'

export function renderAgentsCommandTable(
  commands: readonly CommandEntry[],
): string {
  const featured = commands
    .filter(entry => entry.featured)
    .toSorted(
      (left, right) =>
        left.category.localeCompare(right.category) ||
        left.name.localeCompare(right.name),
    )
  const rows = featured.map(
    entry =>
      `| \`pnpm run ${entry.name}\` | ${entry.category} | ${entry.description} |`,
  )
  return [
    COMMANDS_START_MARKER,
    '',
    '## Command routing (generated from `.config/commands.json`)',
    '',
    '| Command | Category | Purpose |',
    '| --- | --- | --- |',
    ...rows,
    '',
    'Use `pnpm run do "<intent>"` or `pnpm run wiz lookup <intent> --json` to search all declared commands.',
    '',
    COMMANDS_END_MARKER,
  ].join('\n')
}

export function renderAgentsPlaybooksTable(root: string): string {
  const config = loadPlaybooks(root)
  const rows = config.playbooks
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map(pb => {
      const steps = pb.steps
        .map(s => {
          const stepArgs =
            s.args && s.args.length > 0 ? ` ${s.args.join(' ')}` : ''
          return `\`${s.script}${stepArgs}\``
        })
        .join(' -> ')
      return `| \`pnpm run play ${pb.id}\` | ${pb.description} | ${steps} |`
    })
  return [
    PLAYBOOKS_START_MARKER,
    '',
    '## Playbooks (generated from `.config/playbooks.json`)',
    '',
    '| Playbook | Purpose | Steps |',
    '| --- | --- | --- |',
    ...rows,
    '',
    PLAYBOOKS_END_MARKER,
  ].join('\n')
}

export function renderCodifyGatesTable(): string {
  const all = [
    ...CORE_CODIFY_GATES.map(g => ({ ...g, scope: 'core' })),
    ...OPTIONAL_RUST_CODIFY_GATES.map(g => ({ ...g, scope: 'rust' })),
  ]
  const rows = all.map(
    gate =>
      `| \`${gate.name}\` | ${gate.scope} | \`${gate.entry}\` | ${gate.fixCommand ? `\`${gate.fixCommand.name}\`` : '—'} |`,
  )
  return [
    GATES_START_MARKER,
    '',
    '## Codify gates (generated from `scripts/codify/gates.mts`)',
    '',
    '| Gate | Scope | Entrypoint | Mechanical Fix |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    GATES_END_MARKER,
  ].join('\n')
}

export function parseSkillFrontmatter(raw: string): Record<string, unknown> {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
  const fm = fmMatch?.[1] ?? ''
  if (!fm.trim()) {
    return {}
  }
  try {
    const value = parseYaml(fm) as unknown
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch {
    // Fall back to defaults on malformed YAML frontmatter.
  }
  return {}
}

export function renderSkillsTable(root: string): string {
  const skillFiles = globSync('.claude/skills/*/SKILL.md', { cwd: root })
    .map(normalizePath)
    .toSorted((a, b) => a.localeCompare(b))
  const rows: string[] = []
  for (const file of skillFiles) {
    const parsed = parseSkillFrontmatter(
      readFileSync(path.join(root, file), 'utf8'),
    )
    const name =
      typeof parsed['name'] === 'string' && parsed['name'].trim()
        ? parsed['name'].trim()
        : path.basename(path.dirname(file))
    const rawDesc =
      typeof parsed['description'] === 'string' && parsed['description'].trim()
        ? parsed['description']
        : 'Repository agent skill.'
    const desc = rawDesc.replace(/\s+/g, ' ').trim()
    rows.push(`| \`${name}\` | ${desc} |`)
  }
  return [
    SKILLS_START_MARKER,
    '',
    '| Skill | Purpose |',
    '| --- | --- |',
    ...rows,
    '',
    SKILLS_END_MARKER,
  ].join('\n')
}

export function syncMarkedDocBlock(options: {
  root: string
  relFile: string
  startMarker: string
  endMarker: string
  expectedBlock: string
  staleCode: string
  write: boolean
  required?: boolean | undefined
}): ResultFinding[] {
  const absPath = path.join(options.root, options.relFile)
  if (!existsSync(absPath)) {
    return options.required
      ? [
          {
            severity: 'error',
            code: 'MISSING_DOC_FILE',
            file: options.relFile,
            message: `${options.relFile} is missing.`,
          },
        ]
      : []
  }
  const current = readFileSync(absPath, 'utf8')
  const start = current.indexOf(options.startMarker)
  const end = current.indexOf(options.endMarker)
  if (start === -1 || end === -1 || end < start) {
    return options.required
      ? [
          {
            severity: 'error',
            code: 'MISSING_DOC_MARKERS',
            file: options.relFile,
            message: `${options.relFile} must include ${options.startMarker} and ${options.endMarker}.`,
          },
        ]
      : []
  }
  const updated =
    current.slice(0, start) +
    options.expectedBlock +
    current.slice(end + options.endMarker.length)
  if (updated !== current) {
    if (options.write) {
      writeFileSync(absPath, updated, 'utf8')
      return []
    }
    return [
      {
        severity: 'error',
        code: options.staleCode,
        file: options.relFile,
        message: `${options.relFile} generated block (${options.startMarker}) is out of sync. Run node scripts/run.mts scripts/commands/check.mts --update.`,
      },
    ]
  }
  return []
}

export function syncAgentsCommandTable(
  root: string,
  commands: readonly CommandEntry[],
  write: boolean,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  findings.push(
    ...syncMarkedDocBlock({
      root,
      relFile: 'AGENTS.md',
      startMarker: COMMANDS_START_MARKER,
      endMarker: COMMANDS_END_MARKER,
      expectedBlock: renderAgentsCommandTable(commands),
      staleCode: 'STALE_AGENTS_COMMAND_TABLE',
      write,
      required: true,
    }),
  )
  if (existsSync(path.join(root, '.config/playbooks.json'))) {
    findings.push(
      ...syncMarkedDocBlock({
        root,
        relFile: 'AGENTS.md',
        startMarker: PLAYBOOKS_START_MARKER,
        endMarker: PLAYBOOKS_END_MARKER,
        expectedBlock: renderAgentsPlaybooksTable(root),
        staleCode: 'STALE_AGENTS_PLAYBOOKS_TABLE',
        write,
      }),
    )
  }
  findings.push(
    ...syncMarkedDocBlock({
      root,
      relFile: 'agents/codify.md',
      startMarker: GATES_START_MARKER,
      endMarker: GATES_END_MARKER,
      expectedBlock: renderCodifyGatesTable(),
      staleCode: 'STALE_CODIFY_GATES_TABLE',
      write,
    }),
  )
  findings.push(
    ...syncMarkedDocBlock({
      root,
      relFile: 'docs/repo/development/agent-guidance.md',
      startMarker: SKILLS_START_MARKER,
      endMarker: SKILLS_END_MARKER,
      expectedBlock: renderSkillsTable(root),
      staleCode: 'STALE_SKILLS_TABLE',
      write,
    }),
  )
  return findings
}
