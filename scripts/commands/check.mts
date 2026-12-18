import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import {
  CORE_CODIFY_GATES,
  OPTIONAL_RUST_CODIFY_GATES,
} from '../codify/gates.mts'
import { ALL_TASKS, type Task } from '../develop/actions.mts'
import type { CommandEntry, CommandRegistry } from '../develop/lookup/run.mts'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { parse as parseTomlLines } from '../lib/toml-lite.mts'
import { loadPlaybooks } from '../play/run.mts'
import { loadDryRunEntries } from '../run/contract.mts'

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
      const steps = pb.steps.map(s => `\`${s.script}\``).join(' -> ')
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

export function renderSkillsTable(root: string): string {
  const skillFiles = globSync('.claude/skills/*/SKILL.md', { cwd: root })
    .map(normalizePath)
    .toSorted((a, b) => a.localeCompare(b))
  const rows: string[] = []
  for (const file of skillFiles) {
    const raw = readFileSync(path.join(root, file), 'utf8')
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
    const fm = fmMatch?.[1] ?? ''
    const name =
      /^name:\s*['"]?([^'"\n]+)['"]?/m.exec(fm)?.[1]?.trim() ??
      path.basename(path.dirname(file))
    const desc =
      /^description:\s*['"]?([^'"\n]+)['"]?/m.exec(fm)?.[1]?.trim() ??
      'Repository agent skill.'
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

export function validatePackageScripts(
  pkgScripts: Record<string, string>,
  registry: CommandRegistry,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  const byName = new Map<string, CommandEntry>()
  for (const entry of registry.commands) {
    if (byName.has(entry.name)) {
      findings.push({
        severity: 'error',
        code: 'DUPLICATE_COMMAND',
        file: '.config/commands.json',
        message: `Duplicate command entry: ${entry.name}`,
      })
    }
    byName.set(entry.name, entry)
  }
  for (const [name, command] of Object.entries(pkgScripts)) {
    const declared = byName.get(name)
    if (!declared) {
      findings.push({
        severity: 'error',
        code: 'UNDECLARED_SCRIPT',
        file: 'package.json',
        message: `package.json script "${name}" is not declared in .config/commands.json.`,
      })
    } else if (declared.command !== command) {
      findings.push({
        severity: 'error',
        code: 'COMMAND_DRIFT',
        file: '.config/commands.json',
        message: `Command mismatch for "${name}": .config/commands.json differs from package.json.`,
      })
    }
  }
  for (const entry of registry.commands) {
    if (!(entry.name in pkgScripts)) {
      findings.push({
        severity: 'error',
        code: 'PHANTOM_COMMAND',
        file: '.config/commands.json',
        message: `.config/commands.json declares "${entry.name}" which is absent from package.json#scripts.`,
      })
    }
  }
  return findings
}

export function validateMiseTasks(
  root: string,
  pkgScripts: Record<string, string>,
): ResultFinding[] {
  const misePath = path.join(root, 'mise.toml')
  if (!existsSync(misePath)) {
    return []
  }
  const tasks = parseTomlLines(readFileSync(misePath, 'utf8'))
  const findings: ResultFinding[] = []
  for (const task of tasks) {
    const scriptName = /^pnpm run ([^\s]+)$/.exec(task.run)?.[1]
    if (scriptName && !(scriptName in pkgScripts)) {
      findings.push({
        severity: 'error',
        code: 'INVALID_MISE_TASK',
        file: 'mise.toml',
        message: `mise.toml task "${task.name}" invokes undeclared script "${scriptName}".`,
      })
    }
  }
  return findings
}

export function validateDryRunContract(
  root: string,
  registry: CommandRegistry,
  dryRunEntries: ReadonlySet<string> = loadDryRunEntries(root),
): ResultFinding[] {
  const findings: ResultFinding[] = []
  const declaredDryRunEntries = new Set(
    registry.commands
      .filter(entry => entry.dryRun && entry.entry)
      .map(entry => entry.entry!),
  )
  for (const entry of dryRunEntries) {
    if (!existsSync(path.join(root, entry))) {
      findings.push({
        severity: 'error',
        code: 'MISSING_DRY_RUN_ENTRY',
        file: 'scripts/run/contract.mts',
        message: `DRY_RUN_ENTRIES references missing file: ${entry}`,
      })
    }
  }
  for (const entry of declaredDryRunEntries) {
    if (!dryRunEntries.has(entry)) {
      findings.push({
        severity: 'error',
        code: 'UNREGISTERED_DRY_RUN_ENTRY',
        file: 'scripts/run/contract.mts',
        message: `.config/commands.json marks ${entry} as dryRun: true, but it is missing from DRY_RUN_ENTRIES.`,
      })
    }
  }
  return findings
}

export const BOILERPLATE_DESCRIPTION_RE = /^Run .+ \(.+ workflow\)\.?$/

export function validateCommandEntries(
  root: string,
  registry: CommandRegistry,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  if (registry.schemaVersion !== 1) {
    findings.push({
      severity: 'error',
      code: 'INVALID_SCHEMA_VERSION',
      file: '.config/commands.json',
      message: `Expected schemaVersion 1 in .config/commands.json, received ${String(registry.schemaVersion)}.`,
    })
  }
  for (const entry of registry.commands) {
    if (typeof entry.mutates !== 'boolean') {
      findings.push({
        severity: 'error',
        code: 'MISSING_MUTATES_FLAG',
        file: '.config/commands.json',
        message: `Command "${entry.name}" must declare a boolean \`mutates\` field.`,
      })
    }
    if (BOILERPLATE_DESCRIPTION_RE.test(entry.description.trim())) {
      findings.push({
        severity: 'error',
        code: 'BOILERPLATE_COMMAND_DESCRIPTION',
        file: '.config/commands.json',
        message: `Command "${entry.name}" uses a boilerplate description: "${entry.description}". Provide a specific description.`,
      })
    }
    if (
      entry.entry &&
      !entry.entry.startsWith('node_modules/') &&
      !entry.entry.startsWith('dist/') &&
      !existsSync(path.join(root, entry.entry))
    ) {
      findings.push({
        severity: 'error',
        code: 'MISSING_COMMAND_ENTRY',
        file: '.config/commands.json',
        message: `Command "${entry.name}" references missing entry file: ${entry.entry}`,
      })
    }
    if (entry.testFile && !existsSync(path.join(root, entry.testFile))) {
      findings.push({
        severity: 'error',
        code: 'MISSING_COMMAND_TEST_FILE',
        file: '.config/commands.json',
        message: `Command "${entry.name}" references missing testFile: ${entry.testFile}`,
      })
    }
  }
  return findings
}

export function validateWizTasks(
  registry: CommandRegistry,
  tasks: readonly Task[] = ALL_TASKS,
): ResultFinding[] {
  const declared = new Set(registry.commands.map(entry => entry.name))
  const findings: ResultFinding[] = []
  for (const task of tasks) {
    if (task.command || task.script === 'setup') {
      continue
    }
    if (!declared.has(task.script)) {
      findings.push({
        severity: 'error',
        code: 'UNDECLARED_WIZ_TASK',
        file: 'scripts/develop/actions.mts',
        message: `wiz task "${task.script}" is not declared in .config/commands.json.`,
      })
    }
  }
  return findings
}

export function checkCommands(
  root = REPO_ROOT,
  options: {
    update?: boolean | undefined
    tasks?: readonly Task[] | undefined
  } = {},
) {
  const startedAt = performance.now()
  const pkg = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as { scripts?: Record<string, string> }
  const pkgScripts = pkg.scripts ?? {}
  const registry = JSON.parse(
    readFileSync(path.join(root, '.config/commands.json'), 'utf8'),
  ) as CommandRegistry
  const isRealRepo = path.resolve(root) === path.resolve(REPO_ROOT)
  const findings: ResultFinding[] = [
    ...validatePackageScripts(pkgScripts, registry),
    ...validateCommandEntries(root, registry),
    ...validateMiseTasks(root, pkgScripts),
    ...validateDryRunContract(root, registry),
    ...(options.tasks || isRealRepo
      ? validateWizTasks(registry, options.tasks ?? ALL_TASKS)
      : []),
    ...syncAgentsCommandTable(root, registry.commands, Boolean(options.update)),
  ]
  return createResult({
    command: 'commands:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      declaredCommands: registry.commands.length,
      packageScripts: Object.keys(pkgScripts).length,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Synchronize .config/commands.json, package.json, DRY_RUN_ENTRIES, AGENTS.md, agents/codify.md, and docs/repo/development/agent-guidance.md.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'commands:check',
      brief: message`Validate .config/commands.json parity with package.json, mise.toml, DRY_RUN_ENTRIES, and generated doc tables.`,
      description:
        'Validate .config/commands.json parity and generated Markdown tables.',
      mutates: false,
      extraParsers: {
        update: withDefault(flag('--update'), false),
      },
      extraOptions: ['--update'],
    },
    args,
    values => checkCommands(root, { update: values.update }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
