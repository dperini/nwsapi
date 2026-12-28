import { execFileSync, spawnSync } from 'node:child_process'

export const SHIP_BRANCH_STATES = Object.freeze({
  INIT: 'init',
  INSPECTING: 'inspecting',
  PLANNING: 'planning',
  EXECUTING: 'executing',
  DRY_RUN: 'dry-run',
  NOOP: 'noop',
  PREFLIGHT_FAILED: 'preflight-failed',
  DONE: 'done',
  FAILED: 'failed',
} as const)

export type ShipBranchState =
  (typeof SHIP_BRANCH_STATES)[keyof typeof SHIP_BRANCH_STATES]

export const SHIP_BRANCH_TRANSITIONS: Readonly<
  Record<ShipBranchState, readonly ShipBranchState[]>
> = Object.freeze({
  init: ['inspecting'],
  inspecting: ['planning', 'preflight-failed'],
  planning: ['executing', 'dry-run', 'noop'],
  executing: ['done', 'failed'],
  'dry-run': [],
  noop: [],
  'preflight-failed': [],
  done: [],
  failed: [],
})

export interface ShipStateMachine {
  readonly state: ShipBranchState
  readonly history: readonly ShipBranchState[]
  transition(next: ShipBranchState): ShipBranchState
}

export function createShipStateMachine(): ShipStateMachine {
  let current: ShipBranchState = SHIP_BRANCH_STATES.INIT
  const history: ShipBranchState[] = [current]
  return {
    get state() {
      return current
    },
    get history() {
      return history
    },
    transition(next: ShipBranchState) {
      const allowed = SHIP_BRANCH_TRANSITIONS[current]
      if (!allowed.includes(next)) {
        throw new Error(`Invalid ship state transition: ${current} -> ${next}`)
      }
      current = next
      history.push(next)
      return current
    },
  }
}

export interface ShipRepoSnapshot {
  branch: string
  clean: boolean
  commitCount: number
  rootSha: string
  headSha: string
  localRemoteSha: string | null
  remoteSha: string | null
}

export interface ShipCaptureResult {
  status: number
  stdout: string
  stderr: string
}

export type ShipCaptureFn = (
  cmd: string,
  args: readonly string[],
  cwd: string,
) => ShipCaptureResult

export function defaultShipCapture(
  cmd: string,
  args: readonly string[],
  cwd: string,
): ShipCaptureResult {
  const res = spawnSync(cmd, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

export function readRemoteHeadSha(
  capture: ShipCaptureFn,
  root: string,
  remote: string,
  branch: string,
): string | null {
  const remoteRef = capture(
    'git',
    ['ls-remote', '--heads', remote, `refs/heads/${branch}`],
    root,
  )
  if (remoteRef.status !== 0 || !remoteRef.stdout.trim()) {
    return null
  }
  const sha = remoteRef.stdout.trim().split(/\s+/u)[0]
  return sha && /^[a-f0-9]{40}$/iu.test(sha) ? sha : null
}

export function inspectShipSnapshot(
  root: string,
  remote: string,
  options: {
    checkRemote?: boolean | undefined
    capture?: ShipCaptureFn | undefined
  } = {},
): ShipRepoSnapshot {
  const capture = options.capture ?? defaultShipCapture
  const branch = capture(
    'git',
    ['branch', '--show-current'],
    root,
  ).stdout.trim()
  const status = capture(
    'git',
    ['status', '--porcelain=v1'],
    root,
  ).stdout.trim()
  const countText = capture(
    'git',
    ['rev-list', '--count', 'HEAD'],
    root,
  ).stdout.trim()
  const parsedCount = Number.parseInt(countText, 10)
  const commitCount = Number.isFinite(parsedCount) ? parsedCount : 0
  const rootSha =
    capture('git', ['rev-list', '--max-parents=0', 'HEAD'], root)
      .stdout.trim()
      .split(/\r?\n/)[0]
      ?.trim() ?? ''
  const headSha = capture('git', ['rev-parse', 'HEAD'], root).stdout.trim()
  let localRemoteSha: string | null = null
  let remoteSha: string | null = null
  if (branch && branch !== 'HEAD') {
    const localRef = capture(
      'git',
      ['rev-parse', '--verify', `refs/remotes/${remote}/${branch}`],
      root,
    )
    if (localRef.status === 0 && localRef.stdout.trim()) {
      localRemoteSha = localRef.stdout.trim()
    }
    if (options.checkRemote) {
      remoteSha = readRemoteHeadSha(capture, root, remote, branch)
    }
  }
  return {
    branch,
    clean: status.length === 0,
    commitCount,
    rootSha,
    headSha,
    localRemoteSha,
    remoteSha,
  }
}

export function checkOriginDrift(
  snapshot: ShipRepoSnapshot,
  remote: string,
  noPush: boolean,
): string | undefined {
  if (noPush || !snapshot.remoteSha) {
    return undefined
  }
  if (!snapshot.localRemoteSha) {
    return `${remote}/${snapshot.branch} exists on remote (${snapshot.remoteSha.slice(0, 7)}) without a local tracking ref; run pnpm run git:sync first.`
  }
  if (snapshot.remoteSha !== snapshot.localRemoteSha) {
    return `${remote}/${snapshot.branch} drifted (${snapshot.localRemoteSha.slice(0, 7)} -> ${snapshot.remoteSha.slice(0, 7)}); fetch and reconcile before pushing.`
  }
  return undefined
}

export type ShipCommandStep = readonly [string, readonly string[]]

export function planSquashSteps(options: {
  snapshot: ShipRepoSnapshot
  remote: string
  base: string
  squashRoot: boolean
  noEdit: boolean
  noPush: boolean
  message: string
}): ShipCommandStep[] {
  const steps: ShipCommandStep[] = []
  const amendArgs = options.noEdit
    ? ['commit', '--amend', '--no-edit']
    : ['commit', '--amend', '-m', options.message]
  if (options.squashRoot) {
    if (options.snapshot.commitCount > 1 && options.snapshot.rootSha) {
      steps.push(['git', ['reset', '--soft', options.snapshot.rootSha]])
    }
    steps.push(['git', amendArgs])
  } else {
    steps.push(['git', ['reset', '--soft', options.base]])
    steps.push([
      'git',
      options.noEdit
        ? ['commit', '--reuse-message=ORIG_HEAD']
        : ['commit', '-m', options.message],
    ])
  }
  if (!options.noPush) {
    steps.push([
      'git',
      ['push', '--force-with-lease', options.remote, options.snapshot.branch],
    ])
  }
  return steps
}

export function runGitSync(args: readonly string[], cwd: string): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
}
