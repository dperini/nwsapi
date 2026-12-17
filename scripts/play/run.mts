import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { argument, flag } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export interface PlaybookStep {
  script: string
  args?: string[] | undefined
}

export interface PlaybookDefinition {
  id: string
  description: string
  steps: PlaybookStep[]
}

export interface PlaybooksConfig {
  schemaVersion: 1
  playbooks: PlaybookDefinition[]
}

export function loadPlaybooks(root = REPO_ROOT): PlaybooksConfig {
  const filePath = path.join(root, '.config/playbooks.json')
  if (!existsSync(filePath)) {
    return { schemaVersion: 1, playbooks: [] }
  }
  return JSON.parse(readFileSync(filePath, 'utf8')) as PlaybooksConfig
}

export function runPlaybook(options: {
  id?: string | undefined
  list?: boolean | undefined
  dryRun?: boolean | undefined
  quiet?: boolean | undefined
  root?: string | undefined
  runStep?: (
    step: PlaybookStep,
    root: string,
    quiet: boolean,
  ) => { status: number | null }
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const config = loadPlaybooks(root)
  if (options.list || !options.id) {
    return createResult({
      command: 'play',
      status: 'passed',
      startedAt,
      data: {
        count: config.playbooks.length,
        playbooks: config.playbooks.map(pb => ({
          id: pb.id,
          description: pb.description,
          steps: pb.steps,
        })),
      },
      nextAction: config.playbooks[0]
        ? `pnpm run play -- ${config.playbooks[0].id} --dry-run`
        : null,
    })
  }
  const selected = config.playbooks.find(pb => pb.id === options.id)
  if (!selected) {
    const available = config.playbooks.map(pb => pb.id).join(', ')
    return createResult({
      command: 'play',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'UNKNOWN_PLAYBOOK',
          file: '.config/playbooks.json',
          message: `Unknown playbook "${options.id}". Available: ${available || 'none'}.`,
        },
      ],
      nextAction: 'pnpm run play -- --list --json',
    })
  }
  if (options.dryRun) {
    return createResult({
      command: 'play',
      status: 'preview',
      startedAt,
      data: {
        id: selected.id,
        description: selected.description,
        steps: selected.steps,
      },
      nextAction: `pnpm run play -- ${selected.id}`,
    })
  }
  const runStep =
    options.runStep ??
    ((step, cwd, quiet) => {
      const runner = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
      const stepArgs =
        step.args && step.args.length > 0
          ? ['run', step.script, '--', ...step.args]
          : ['run', step.script]
      const res = spawnSync(runner, stepArgs, {
        cwd,
        env: process.env,
        stdio: quiet ? 'pipe' : 'inherit',
      })
      return { status: res.status }
    })
  const findings: ResultFinding[] = []
  const completed: Array<{ script: string; status: 'passed' | 'failed' }> = []
  for (const step of selected.steps) {
    const out = runStep(step, root, Boolean(options.quiet))
    const ok = out.status === 0
    completed.push({ script: step.script, status: ok ? 'passed' : 'failed' })
    if (!ok) {
      findings.push({
        severity: 'error',
        code: 'PLAYBOOK_STEP_FAILED',
        message: `Playbook "${selected.id}" step "${step.script}" failed with exit code ${out.status ?? 1}.`,
      })
      break
    }
  }
  return createResult({
    command: 'play',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { id: selected.id, steps: completed },
    nextAction:
      findings.length === 0
        ? null
        : `Resolve failing step and rerun pnpm run play -- ${selected.id}.`,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'play',
      brief: message`List, preview, or execute declarative multi-step repository playbooks from .config/playbooks.json.`,
      description: 'Execute declarative multi-step playbooks.',
      mutates: false,
      extraParsers: {
        id: optional(argument(string())),
        list: withDefault(flag('--list'), false),
      },
      extraOptions: ['--list'],
    },
    args,
    values =>
      runPlaybook({
        id: values.id,
        list: values.list,
        dryRun: values.dryRun,
        quiet: values.json,
        root,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
