import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { CORE_CODIFY_GATES, OPTIONAL_RUST_CODIFY_GATES } from './gates.mts'
import {
  SCRIPT_OUTPUTS_MANIFEST,
  type ScriptOutputsManifest,
} from './outputs/check.mts'

export interface CodifyFixStep {
  name: string
  entry: string
  args: string[]
  description: string
}

export function collectScriptOutputFixSteps(
  root: string,
  seenEntries: ReadonlySet<string>,
): CodifyFixStep[] {
  const manifestPath = path.join(root, SCRIPT_OUTPUTS_MANIFEST)
  if (!existsSync(manifestPath)) {
    return []
  }
  const steps: CodifyFixStep[] = []
  const addedGenerators = new Set<string>(seenEntries)
  try {
    const manifest = JSON.parse(
      readFileSync(manifestPath, 'utf8'),
    ) as ScriptOutputsManifest
    for (const item of manifest.outputs) {
      if (
        item.mode !== 'verify' ||
        addedGenerators.has(item.generator) ||
        !existsSync(path.join(root, item.generator))
      ) {
        continue
      }
      addedGenerators.add(item.generator)
      steps.push({
        name: `regen:${path.basename(path.dirname(item.generator))}/${path.basename(item.generator, '.mts')}`,
        entry: item.generator,
        args: [],
        description: `Regenerate verified script output ${item.output}.`,
      })
    }
  } catch {
    // Skip dynamic output regeneration if manifest is unreadable.
  }
  return steps
}

export function planCodifyFixes(
  root = REPO_ROOT,
  options: {
    sync?: boolean | undefined
    verify?: boolean | undefined
    format?: boolean | undefined
    outputs?: boolean | undefined
  } = {},
): CodifyFixStep[] {
  const steps: CodifyFixStep[] = []
  const seenEntries = new Set<string>()
  const allGates = [...OPTIONAL_RUST_CODIFY_GATES, ...CORE_CODIFY_GATES]
  for (const gate of allGates) {
    const fix = gate.fixCommand
    if (!fix) {
      continue
    }
    if (fix.requiresOptIn === 'sync' && !options.sync) {
      continue
    }
    if (existsSync(path.join(root, fix.entry))) {
      seenEntries.add(fix.entry)
      steps.push({
        name: fix.name,
        entry: fix.entry,
        args: [...fix.args],
        description: fix.description,
      })
    }
  }
  if (options.outputs) {
    steps.push(...collectScriptOutputFixSteps(root, seenEntries))
  }
  if (options.format && existsSync(path.join(root, 'scripts/format.mts'))) {
    steps.push({
      name: 'format',
      entry: 'scripts/format.mts',
      args: [],
      description: 'Format modified repository files with oxfmt.',
    })
  }
  if (
    options.verify !== false &&
    existsSync(path.join(root, 'scripts/codify/run.mts'))
  ) {
    steps.push({
      name: 'check:codify',
      entry: 'scripts/codify/run.mts',
      args: ['--skip-artifacts'],
      description: 'Verify codify governance gates after mechanical fixes.',
    })
  }
  return steps
}

export function defaultRunFixStep(
  step: CodifyFixStep,
  cwd: string,
  quiet: boolean,
): { status: number | null; stdout?: string | undefined; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/run.mts'), step.entry, ...step.args],
    {
      cwd,
      env: process.env,
      encoding: 'utf8',
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    },
  )
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

export function runCodifyFixes(
  options: {
    root?: string | undefined
    dryRun?: boolean | undefined
    sync?: boolean | undefined
    format?: boolean | undefined
    outputs?: boolean | undefined
    verify?: boolean | undefined
    json?: boolean | undefined
    runStep?: typeof defaultRunFixStep | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const steps = planCodifyFixes(root, {
    sync: options.sync,
    format: options.format,
    outputs: options.outputs,
    verify: options.verify,
  })
  if (options.dryRun) {
    return createResult({
      command: 'fix:codify',
      status: 'preview',
      startedAt,
      data: { steps },
      nextAction: 'pnpm run fix:codify',
    })
  }
  const runStep = options.runStep ?? defaultRunFixStep
  const completed: Array<{
    name: string
    status: 'passed' | 'failed'
    exitCode: number
  }> = []
  const findings: ResultFinding[] = []
  for (const step of steps) {
    const outcome = runStep(step, root, Boolean(options.json))
    const code = outcome.status ?? 1
    completed.push({
      name: step.name,
      status: code === 0 ? 'passed' : 'failed',
      exitCode: code,
    })
    if (code !== 0) {
      const detail = (
        outcome.stderr.trim() ||
        outcome.stdout?.trim() ||
        ''
      ).split(/\r?\n/)[0]
      findings.push({
        severity: 'error',
        code: 'CODIFY_FIX_FAILED',
        file: step.entry,
        message: `${step.name} failed with exit code ${code}${detail ? `: ${detail}` : ''}`,
      })
      break
    }
  }
  const passed = findings.length === 0
  return createResult({
    command: 'fix:codify',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { steps: completed },
    nextAction: passed
      ? null
      : 'Resolve the failing codify fix step and rerun pnpm run fix:codify.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'fix:codify',
      brief: message`Run data-driven mechanical codify autofixers derived from checker fixCommand metadata.`,
      description:
        'Run deterministic mechanical codify autofixers declared on codify gates.',
      mutates: true,
      extraParsers: {
        sync: withDefault(flag('--sync'), false),
        format: withDefault(flag('--format'), false),
        outputs: withDefault(flag('--outputs'), false),
        noVerify: withDefault(flag('--no-verify'), false),
      },
      extraOptions: ['--sync', '--format', '--outputs', '--no-verify'],
    },
    args,
    values =>
      runCodifyFixes({
        root,
        dryRun: values.dryRun,
        sync: values.sync,
        format: values.format,
        outputs: values.outputs,
        verify: !values.noVerify,
        json: values.json,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
