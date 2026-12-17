import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  hasActiveLeaseEnv,
  inspectNodeModules,
  isManagedWorktreeDepsLease,
} from '../../lib/worktree-deps.mts'

export interface ShipStep {
  name: string
  entry: string
  args: string[]
}

export function planCodifyShipSteps(root = REPO_ROOT): ShipStep[] {
  const hasRust = existsSync(path.join(root, 'rust/Cargo.toml'))
  return [
    ...(hasRust
      ? [
          {
            name: 'sync:3-ts:check',
            entry: 'scripts/sync/3-ts/check.mts',
            args: [],
          },
          {
            name: 'rust:gitignore:check',
            entry: 'scripts/rust/gitignore/check.mts',
            args: [],
          },
          {
            name: 'rust:budget:check',
            entry: 'scripts/rust/budget/check.mts',
            args: [],
          },
        ]
      : []),
    {
      name: 'check:codify',
      entry: 'scripts/codify/run.mts',
      args: [],
    },
  ]
}

export function runCodifyShip(options: {
  root?: string | undefined
  dryRun?: boolean | undefined
  apply?: boolean | undefined
  quiet?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const statusText = execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const deps = inspectNodeModules(root)
  const managedLease =
    hasActiveLeaseEnv(root) && isManagedWorktreeDepsLease(root)
  const steps = planCodifyShipSteps(root)
  const findings: ResultFinding[] = []
  if (deps.status === 'symlink' && !managedLease) {
    findings.push({
      severity: 'error',
      code: 'LINGERING_NODE_MODULES_SYMLINK',
      file: 'node_modules',
      message: 'Remove lingering node_modules symlink before shipping.',
    })
  }
  if (options.dryRun || !options.apply) {
    return createResult({
      command: 'codify:ship',
      status: findings.some(f => f.severity === 'error') ? 'failed' : 'preview',
      startedAt,
      findings,
      data: {
        branch,
        clean: statusText.length === 0,
        hasRustWorkspace: existsSync(path.join(root, 'rust/Cargo.toml')),
        steps,
      },
      nextAction:
        'Pass --apply to run full dual-branch codify ship verification.',
    })
  }
  const completed: Array<{ name: string; status: 'passed' | 'failed' }> = []
  for (const step of steps) {
    const res = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/run.mts'), step.entry, ...step.args],
      {
        cwd: root,
        env: process.env,
        stdio: options.quiet ? 'pipe' : 'inherit',
      },
    )
    const ok = res.status === 0
    completed.push({ name: step.name, status: ok ? 'passed' : 'failed' })
    if (!ok) {
      findings.push({
        severity: 'error',
        code: 'CODIFY_SHIP_STEP_FAILED',
        file: step.entry,
        message: `Ship gate ${step.name} failed with exit code ${res.status ?? 1}.`,
      })
      break
    }
  }
  return createResult({
    command: 'codify:ship',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { branch, clean: statusText.length === 0, steps: completed },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix failing codify ship gate before pushing.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:ship',
      brief: message`Run dual-branch codify ship preflight (3-ts/3-rs sync, worktree hygiene, budgets, and check:codify).`,
      description:
        'Dual-branch codify pre-push readiness orchestrator (previews by default).',
      mutates: false,
      extraParsers: {
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: ['--apply'],
    },
    args,
    values =>
      runCodifyShip({
        root,
        dryRun: values.dryRun,
        apply: values.apply,
        quiet: values.json,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
