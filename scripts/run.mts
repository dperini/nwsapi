import * as childProcess from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { invokedByForeignPackageManager } from './lib/package-manager.mts'
import { handoff, handoffCapture } from './setup/manager.mts'
import {
  COMPILE_CACHE_DIR,
  COVERAGE_SCRIPT_PATH,
  normalizePath,
  REPO_ROOT,
} from './lib/paths.mts'
import { parseRunArgs, RUN_HELP } from './run/options.mts'
import {
  clearExternalGitContext,
  isExternalWptRunner,
} from './lib/external-git-environment.mts'
import {
  describeScript,
  formatScriptDescription,
  normalizeRunnerJsonOutput,
  supportsNativeJson,
} from './run/contract.mts'
import {
  acquireWorktreeDepsLease,
  formatLeaseEnvValue,
  WORKTREE_DEPS_LEASE_ENV,
} from './lib/worktree-deps.mts'

const NO_AUTO_DEPS_ENTRIES = new Set(['scripts/worktree/ensure-deps/run.mts'])
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024

export interface ChildRunOutcome {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  error?: Error | undefined
}

export function resolveAsyncSpawn(): typeof childProcess.spawn | undefined {
  try {
    return typeof childProcess.spawn === 'function'
      ? childProcess.spawn
      : undefined
  } catch {
    return undefined
  }
}

export function runChildAsync(
  command: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    capture: boolean
    onSpawn?: (child: ChildProcess) => void
  },
): Promise<ChildRunOutcome> {
  const spawnFn = resolveAsyncSpawn()
  if (!spawnFn) {
    const sync = childProcess.spawnSync(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      ...(options.capture
        ? {
            encoding: 'utf8' as const,
            maxBuffer: MAX_CAPTURE_BYTES,
            stdio: ['inherit', 'pipe', 'pipe'] as const,
          }
        : { stdio: 'inherit' as const }),
    })
    return Promise.resolve({
      status: sync.status,
      signal: sync.signal,
      stdout: typeof sync.stdout === 'string' ? sync.stdout : '',
      stderr: typeof sync.stderr === 'string' ? sync.stderr : '',
      error: sync.error,
    })
  }
  return new Promise(resolve => {
    const child = spawnFn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: options.capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    })
    options.onSpawn?.(child)
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (outcome: ChildRunOutcome) => {
      if (settled) {
        return
      }
      settled = true
      resolve(outcome)
    }
    if (options.capture) {
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < MAX_CAPTURE_BYTES) {
          stdout += chunk
        }
      })
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < MAX_CAPTURE_BYTES) {
          stderr += chunk
        }
      })
    }
    child.on('error', error => {
      finish({ status: null, signal: null, stdout, stderr, error })
    })
    child.on('close', (status, signal) => {
      finish({ status, signal, stdout, stderr })
    })
  })
}

const request = parseRunArgs(process.argv.slice(2))
if (request.help) {
  console.log(RUN_HELP)
  process.exit(0)
}
const { args, entry } = request
const relativeEntry = normalizePath(
  path.relative(REPO_ROOT, path.resolve(REPO_ROOT, entry)),
)
const nativeJson = request.json && supportsNativeJson(entry)
const childArgs = [...args]
if (request.dryRun && !childArgs.includes('--dry-run')) {
  childArgs.push('--dry-run')
}
if (
  ((request.dryRun && request.json) || nativeJson) &&
  !childArgs.includes('--json')
) {
  childArgs.push('--json')
}
const description = describeScript(entry)
if (request.describe) {
  console.log(
    request.json
      ? JSON.stringify(description)
      : formatScriptDescription(description),
  )
  process.exit(0)
}
if (request.dryRun && !description.options.includes('--dry-run')) {
  throw new Error(`${entry} does not provide a dry-run plan.`)
}
// Node reads these at startup; descendants inherit the same cache and opt-out.
const filename = path.resolve(REPO_ROOT, entry)
if (isExternalWptRunner(filename, REPO_ROOT)) {
  clearExternalGitContext(process.env)
}
process.env['NODE_COMPILE_CACHE'] ||= COMPILE_CACHE_DIR
const coverage =
  filename === COVERAGE_SCRIPT_PATH ||
  childArgs.some(
    arg =>
      arg === '--coverage' ||
      arg.startsWith('--coverage.') ||
      arg.startsWith('--coverage='),
  ) ||
  Boolean(process.env['NODE_V8_COVERAGE'])
if (coverage) {
  process.env['NODE_DISABLE_COMPILE_CACHE'] = '1'
}

const lease = NO_AUTO_DEPS_ENTRIES.has(relativeEntry)
  ? { active: false, linked: false, release: () => {} }
  : acquireWorktreeDepsLease(REPO_ROOT)

const prevLeaseEnv = process.env[WORKTREE_DEPS_LEASE_ENV]
if (lease.active) {
  process.env[WORKTREE_DEPS_LEASE_ENV] = formatLeaseEnvValue(REPO_ROOT)
}
const childEnv: NodeJS.ProcessEnv = process.env

let activeChild: ChildProcess | undefined
let receivedSignal: NodeJS.Signals | undefined

export function handleLeaseSignal(
  activeLease: { release: () => void },
  listener: (signal: NodeJS.Signals) => void,
  signal: NodeJS.Signals,
) {
  receivedSignal = signal
  if (activeChild && activeChild.exitCode === null && !activeChild.killed) {
    try {
      activeChild.kill(signal)
    } catch {
      // Child already exited.
    }
    return
  }
  activeLease.release()
  process.off('SIGINT', listener)
  process.off('SIGTERM', listener)
  process.kill(process.pid, signal)
}

export const onSignal = function onLeaseSignal(signal: NodeJS.Signals) {
  handleLeaseSignal(lease, onSignal, signal)
}
process.on('SIGINT', onSignal)
process.on('SIGTERM', onSignal)

let exitSignal: NodeJS.Signals | undefined

try {
  const foreignManager = invokedByForeignPackageManager()
  if (request.json) {
    const child = foreignManager
      ? await handoffCapture(filename, childArgs)
      : await runChildAsync(process.execPath, [filename, ...childArgs], {
          cwd: REPO_ROOT,
          env: childEnv,
          capture: true,
          onSpawn: proc => {
            activeChild = proc
          },
        })
    const output = normalizeRunnerJsonOutput(entry, childArgs, {
      status: child.status,
      signal: child.signal,
      stdout: child.stdout ?? '',
      stderr: child.stderr ?? '',
      error: child.error,
    })
    console.log(JSON.stringify(output))
    if (receivedSignal ?? child.signal) {
      exitSignal = receivedSignal ?? child.signal ?? undefined
    } else {
      process.exitCode = child.status ?? (child.error ? 1 : 0)
    }
  } else {
    const child = foreignManager
      ? await handoff(filename, childArgs)
      : await runChildAsync(process.execPath, [filename, ...childArgs], {
          cwd: REPO_ROOT,
          env: childEnv,
          capture: false,
          onSpawn: proc => {
            activeChild = proc
          },
        })
    if (child.error) {
      throw child.error
    }
    if (receivedSignal ?? child.signal) {
      exitSignal = receivedSignal ?? child.signal ?? undefined
    } else {
      process.exitCode = child.status ?? 1
    }
  }
} finally {
  activeChild = undefined
  process.off('SIGINT', onSignal)
  process.off('SIGTERM', onSignal)
  if (lease.active) {
    if (prevLeaseEnv === undefined) {
      delete process.env[WORKTREE_DEPS_LEASE_ENV]
    } else {
      process.env[WORKTREE_DEPS_LEASE_ENV] = prevLeaseEnv
    }
  }
  lease.release()
}

if (exitSignal) {
  process.kill(process.pid, exitSignal)
}
