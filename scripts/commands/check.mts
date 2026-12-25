import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { ALL_TASKS, type Task } from '../develop/actions.mts'
import type { CommandEntry, CommandRegistry } from '../develop/lookup/run.mts'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { parse as parseTomlLines } from '../lib/toml-lite.mts'
import { loadDryRunEntries } from '../run/contract.mts'
import {
  COMMANDS_END_MARKER,
  COMMANDS_START_MARKER,
  GATES_END_MARKER,
  GATES_START_MARKER,
  PLAYBOOKS_END_MARKER,
  PLAYBOOKS_START_MARKER,
  SKILLS_END_MARKER,
  SKILLS_START_MARKER,
  renderAgentsCommandTable,
  renderAgentsPlaybooksTable,
  renderCodifyGatesTable,
  renderSkillsTable,
  syncAgentsCommandTable,
  syncMarkedDocBlock,
} from './render.mts'

export {
  COMMANDS_END_MARKER,
  COMMANDS_START_MARKER,
  GATES_END_MARKER,
  GATES_START_MARKER,
  PLAYBOOKS_END_MARKER,
  PLAYBOOKS_START_MARKER,
  SKILLS_END_MARKER,
  SKILLS_START_MARKER,
  renderAgentsCommandTable,
  renderAgentsPlaybooksTable,
  renderCodifyGatesTable,
  renderSkillsTable,
  syncAgentsCommandTable,
  syncMarkedDocBlock,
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
      mutates: values => values.update,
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
