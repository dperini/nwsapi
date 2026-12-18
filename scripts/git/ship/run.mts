import { execFileSync, spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runCodifyChecks } from '../../codify/run.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'git:ship',
  category: 'git',
  description:
    'Run preflight hygiene, build, check:codify, and optionally push the current branch safely (previews by default).',
  dryRun: true,
} as const

export function executeGitShipApply(
  root: string,
  remote: string,
  branch: string,
  skipBuild: boolean,
): ResultFinding[] {
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  if (!skipBuild) {
    const buildRes = spawnSync(pnpm, ['run', 'build'], {
      cwd: root,
      env: process.env,
      stdio: 'inherit',
    })
    if (buildRes.status !== 0) {
      return [
        {
          severity: 'error',
          code: 'SHIP_BUILD_FAILED',
          message: 'pnpm run build failed during git:ship preflight.',
        },
      ]
    }
  }
  const codify = runCodifyChecks({ root, json: true })
  if (codify.status === 'failed') {
    return codify.findings
  }
  const pushRes = spawnSync('git', ['push', remote, branch], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (pushRes.status !== 0) {
    return [
      {
        severity: 'error',
        code: 'GIT_PUSH_FAILED',
        message: (pushRes.stderr || pushRes.stdout || 'git push failed').trim(),
      },
    ]
  }
  return []
}

export function readGitShipPlan(
  root: string,
  remote: string,
  skipBuild: boolean,
) {
  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const status = execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const findings: ResultFinding[] = []
  if (!branch || branch === 'master' || branch === 'main') {
    findings.push({
      severity: 'error',
      code: 'PROTECTED_SHIP_BRANCH',
      message: `Refusing to ship directly from "${branch || 'detached'}".`,
    })
  }
  const plan = {
    branch,
    remote,
    clean: status.length === 0,
    steps: [
      'Verify non-protected branch and clean working tree.',
      ...(skipBuild ? [] : ['pnpm run build']),
      'pnpm run check:codify',
      `git push ${remote} ${branch}`,
    ],
  }
  return { branch, status, findings, plan }
}

export function runGitShip(options: {
  root?: string | undefined
  remote?: string | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
  skipBuild?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const remote = options.remote ?? 'origin'
  const skipBuild = Boolean(options.skipBuild)
  const { branch, status, findings, plan } = readGitShipPlan(
    root,
    remote,
    skipBuild,
  )
  if (options.dryRun || !options.apply) {
    return createResult({
      command: 'git:ship',
      status: findings.length > 0 ? 'failed' : 'preview',
      startedAt,
      findings,
      data: plan,
      nextAction:
        findings.length > 0
          ? 'Switch to a shippable branch first.'
          : `pnpm run git:ship --remote ${remote} --apply`,
    })
  }
  if (status.length > 0) {
    findings.push({
      severity: 'error',
      code: 'DIRTY_WORKTREE',
      message: 'Working tree must be clean before running git:ship --apply.',
    })
  }
  if (findings.length === 0) {
    findings.push(...executeGitShipApply(root, remote, branch, skipBuild))
  }
  return createResult({
    command: 'git:ship',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: plan,
    nextAction:
      findings.length === 0
        ? null
        : 'Resolve git:ship preflight findings and rerun.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'git:ship',
      brief: message`Preflight hygiene, build, check:codify, and push current branch safely (previews by default).`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        remote: withDefault(option('--remote', string()), 'origin'),
        apply: withDefault(flag('--apply'), false),
        skipBuild: withDefault(flag('--skip-build'), false),
      },
      extraOptions: ['--remote', '--apply', '--skip-build'],
    },
    args,
    values =>
      runGitShip({
        root,
        remote: values.remote,
        apply: values.apply,
        dryRun: values.dryRun,
        skipBuild: values.skipBuild,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
