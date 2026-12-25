import { spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runCodifyChecks } from '../../codify/run.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  SHIP_BRANCH_STATES,
  checkOriginDrift,
  createShipStateMachine,
  inspectShipSnapshot,
  planSquashSteps,
  type ShipCaptureFn,
  type ShipCommandStep,
  type ShipRepoSnapshot,
} from './fsm.mts'

export {
  SHIP_BRANCH_STATES,
  SHIP_BRANCH_TRANSITIONS,
  checkOriginDrift,
  createShipStateMachine,
  inspectShipSnapshot,
  planSquashSteps,
} from './fsm.mts'

export const commandMeta = {
  name: 'git:ship',
  category: 'git',
  description:
    'Run preflight hygiene, build, check:codify, optional squash/drift check, and safely push the current branch (previews by default).',
  dryRun: true,
} as const

export function validateShipBranch(branch: string): ResultFinding[] {
  if (branch === 'prerelease/3-rs') {
    return [
      {
        severity: 'error',
        code: 'PROTECTED_SHIP_BRANCH',
        message:
          'Refusing to ship prerelease/3-rs directly via git:ship. Use pnpm run git:push:3-rs to preserve single-root history.',
      },
    ]
  }
  if (!branch || branch === 'master' || branch === 'main') {
    return [
      {
        severity: 'error',
        code: 'PROTECTED_SHIP_BRANCH',
        message: `Refusing to ship directly from "${branch || 'detached'}".`,
      },
    ]
  }
  return []
}

export function executeShipCommandSteps(
  root: string,
  steps: readonly ShipCommandStep[],
): ResultFinding[] {
  for (const [cmd, args] of steps) {
    const res = spawnSync(cmd, [...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.status !== 0) {
      return [
        {
          severity: 'error',
          code: 'GIT_SHIP_STEP_FAILED',
          message: `${cmd} ${args.join(' ')} failed: ${(res.stderr || res.stdout || `exit ${res.status ?? 1}`).trim()}`,
        },
      ]
    }
  }
  return []
}

export function executeGitShipApply(options: {
  root: string
  remote: string
  branch: string
  skipBuild: boolean
  noPush: boolean
  gitSteps: readonly ShipCommandStep[]
}): ResultFinding[] {
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  if (!options.skipBuild) {
    const buildRes = spawnSync(pnpm, ['run', 'build'], {
      cwd: options.root,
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
  const codify = runCodifyChecks({ root: options.root, json: true })
  if (codify.status === 'failed') {
    return codify.findings
  }
  return executeShipCommandSteps(options.root, options.gitSteps)
}

export function readGitShipPlan(
  root: string,
  remote: string,
  skipBuild: boolean,
  options: {
    squash?: boolean | undefined
    squashRoot?: boolean | undefined
    base?: string | undefined
    noEdit?: boolean | undefined
    noPush?: boolean | undefined
    commitMessage?: string | undefined
    checkRemote?: boolean | undefined
    capture?: ShipCaptureFn | undefined
  } = {},
) {
  const snapshot: ShipRepoSnapshot = inspectShipSnapshot(root, remote, {
    checkRemote: options.checkRemote,
    capture: options.capture,
  })
  const findings: ResultFinding[] = validateShipBranch(snapshot.branch)
  const drift = checkOriginDrift(snapshot, remote, Boolean(options.noPush))
  if (drift) {
    findings.push({
      severity: 'error',
      code: 'REMOTE_ORIGIN_DRIFT',
      message: drift,
    })
  }
  const gitSteps: ShipCommandStep[] = options.squash
    ? planSquashSteps({
        snapshot,
        remote,
        base: options.base ?? `${remote}/master`,
        squashRoot: Boolean(options.squashRoot),
        noEdit: Boolean(options.noEdit),
        noPush: Boolean(options.noPush),
        message: options.commitMessage ?? 'chore: squash branch commits',
      })
    : options.noPush
      ? []
      : [['git', ['push', remote, snapshot.branch]]]
  const plan = {
    branch: snapshot.branch,
    remote,
    clean: snapshot.clean,
    squash: Boolean(options.squash),
    noPush: Boolean(options.noPush),
    steps: [
      'Verify non-protected branch, clean working tree, and zero remote drift.',
      ...(skipBuild ? [] : ['pnpm run build']),
      'pnpm run check:codify',
      ...gitSteps.map(([cmd, args]) => `${cmd} ${args.join(' ')}`),
    ],
  }
  return { branch: snapshot.branch, snapshot, findings, gitSteps, plan }
}

export function runGitShip(options: {
  root?: string | undefined
  remote?: string | undefined
  base?: string | undefined
  squash?: boolean | undefined
  squashRoot?: boolean | undefined
  noEdit?: boolean | undefined
  noPush?: boolean | undefined
  commitMessage?: string | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
  skipBuild?: boolean | undefined
  capture?: ShipCaptureFn | undefined
}) {
  const startedAt = performance.now()
  const fsm = createShipStateMachine()
  fsm.transition(SHIP_BRANCH_STATES.INSPECTING)
  const root = options.root ?? REPO_ROOT
  const remote = options.remote ?? 'origin'
  const skipBuild = Boolean(options.skipBuild)
  const isApply = Boolean(options.apply) && !options.dryRun
  const { branch, snapshot, findings, gitSteps, plan } = readGitShipPlan(
    root,
    remote,
    skipBuild,
    {
      squash: options.squash,
      squashRoot: options.squashRoot,
      base: options.base,
      noEdit: options.noEdit,
      noPush: options.noPush,
      commitMessage: options.commitMessage,
      checkRemote: isApply,
      capture: options.capture,
    },
  )
  if (findings.length > 0) {
    fsm.transition(SHIP_BRANCH_STATES.PREFLIGHT_FAILED)
    return createResult({
      command: 'git:ship',
      status: 'failed',
      startedAt,
      findings,
      data: { ...plan, state: fsm.state, history: fsm.history },
      nextAction: 'Resolve git:ship preflight findings and rerun.',
    })
  }
  fsm.transition(SHIP_BRANCH_STATES.PLANNING)
  if (!isApply) {
    fsm.transition(SHIP_BRANCH_STATES.DRY_RUN)
    return createResult({
      command: 'git:ship',
      status: 'preview',
      startedAt,
      data: { ...plan, state: fsm.state, history: fsm.history },
      nextAction: `pnpm run git:ship --remote ${remote}${options.squash ? ' --squash' : ''} --apply`,
    })
  }
  if (!snapshot.clean) {
    fsm.transition(SHIP_BRANCH_STATES.EXECUTING)
    fsm.transition(SHIP_BRANCH_STATES.FAILED)
    return createResult({
      command: 'git:ship',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'DIRTY_WORKTREE',
          message:
            'Working tree must be clean before running git:ship --apply.',
        },
      ],
      data: { ...plan, state: fsm.state, history: fsm.history },
      nextAction:
        'Commit or stash local changes before running git:ship --apply.',
    })
  }
  if (gitSteps.length === 0) {
    fsm.transition(SHIP_BRANCH_STATES.NOOP)
    return createResult({
      command: 'git:ship',
      status: 'passed',
      startedAt,
      data: { ...plan, state: fsm.state, history: fsm.history },
      nextAction: null,
    })
  }
  fsm.transition(SHIP_BRANCH_STATES.EXECUTING)
  const execFindings = executeGitShipApply({
    root,
    remote,
    branch,
    skipBuild,
    noPush: Boolean(options.noPush),
    gitSteps,
  })
  fsm.transition(
    execFindings.length === 0
      ? SHIP_BRANCH_STATES.DONE
      : SHIP_BRANCH_STATES.FAILED,
  )
  return createResult({
    command: 'git:ship',
    status: execFindings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings: execFindings,
    data: { ...plan, state: fsm.state, history: fsm.history },
    nextAction:
      execFindings.length === 0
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
      brief: message`Preflight hygiene, build, check:codify, optional --squash with drift check, and push current branch safely (previews by default).`,
      description: commandMeta.description,
      mutates: values => values.apply && !values.dryRun,
      extraParsers: {
        remote: withDefault(option('--remote', string()), 'origin'),
        base: optional(option('--base', string())),
        message: optional(option('--message', string())),
        squash: withDefault(flag('--squash'), false),
        root: withDefault(flag('--root'), false),
        noEdit: withDefault(flag('--no-edit'), false),
        noPush: withDefault(flag('--no-push'), false),
        apply: withDefault(flag('--apply'), false),
        skipBuild: withDefault(flag('--skip-build'), false),
      },
      extraOptions: [
        '--remote',
        '--base',
        '--message',
        '--squash',
        '--root',
        '--no-edit',
        '--no-push',
        '--apply',
        '--skip-build',
      ],
    },
    args,
    values =>
      runGitShip({
        root,
        remote: values.remote,
        base: values.base,
        commitMessage: values.message,
        squash: values.squash,
        squashRoot: values.root,
        noEdit: values.noEdit,
        noPush: values.noPush,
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
