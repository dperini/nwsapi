import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from './paths.mts'

export const WORKTREE_DEPS_LEASE_ENV = 'NWSAPI_WORKTREE_DEPS_LEASE'
const LEASE_DIR_REL = '.cache/worktree-deps-leases'
const LOCK_DIR_REL = '.cache/worktree-deps-leases.lock'
const MANAGED_MARKER = '.managed'
const STALE_LOCK_MS = 30_000
const LOCK_TIMEOUT_MS = 10_000

export interface DepsState {
  status: 'real-directory' | 'symlink' | 'missing'
  nodeModulesPath: string
  symlinkTarget?: string | undefined
}

export interface WorktreeDepsLease {
  active: boolean
  linked: boolean
  donor?: string | undefined
  release: () => void
}

export function inspectNodeModules(root = REPO_ROOT): DepsState {
  const nodeModulesPath = path.join(root, 'node_modules')
  try {
    const stat = lstatSync(nodeModulesPath)
    if (stat.isSymbolicLink()) {
      return {
        status: 'symlink',
        nodeModulesPath,
        symlinkTarget: readlinkSync(nodeModulesPath),
      }
    }
    return { status: 'real-directory', nodeModulesPath }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing', nodeModulesPath }
    }
    throw error
  }
}

export function readLockfile(dir: string): Buffer | undefined {
  const lockPath = path.join(dir, 'pnpm-lock.yaml')
  return existsSync(lockPath) ? readFileSync(lockPath) : undefined
}

export function collectDonorCandidates(root: string): string[] {
  const candidates: string[] = []
  try {
    const porcelain = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const line of porcelain.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        const worktreeDir = line.slice('worktree '.length).trim()
        if (path.resolve(worktreeDir) !== path.resolve(root)) {
          candidates.push(path.join(worktreeDir, 'node_modules'))
        }
      }
    }
  } catch {
    // Ignore when not inside a git worktree.
  }
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (commonDir) {
      candidates.push(path.resolve(root, commonDir, '..', 'node_modules'))
    }
  } catch {
    // Ignore when not inside a git repository.
  }
  return candidates
}

export function filterValidDonors(candidates: readonly string[]): string[] {
  const seen = new Set<string>()
  const valid: string[] = []
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate)
    if (seen.has(resolved)) {
      continue
    }
    seen.add(resolved)
    try {
      const stat = lstatSync(resolved)
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        valid.push(resolved)
      }
    } catch {
      continue
    }
  }
  return valid
}

export function selectMatchingDonor(
  root: string,
  valid: readonly string[],
): string | undefined {
  const targetLock = readLockfile(root)
  if (targetLock) {
    for (const candidate of valid) {
      const donorLock = readLockfile(path.dirname(candidate))
      if (donorLock && donorLock.equals(targetLock)) {
        return candidate
      }
    }
  }
  return valid[0]
}

export function discoverSourceNodeModules(
  root = REPO_ROOT,
  explicitSource?: string | undefined,
): string | undefined {
  if (explicitSource) {
    const candidate = path.resolve(explicitSource)
    return existsSync(candidate) ? candidate : undefined
  }
  const valid = filterValidDonors(collectDonorCandidates(root))
  return selectMatchingDonor(root, valid)
}

export function cleanNodeModulesSymlink(root = REPO_ROOT): {
  removed: boolean
  state: DepsState
} {
  const state = inspectNodeModules(root)
  if (state.status === 'symlink') {
    unlinkSync(state.nodeModulesPath)
    return { removed: true, state }
  }
  return { removed: false, state }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function sleepSyncMs(ms: number): void {
  const view = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(view, 0, 0, ms)
}

export function withLeaseLock<T>(root: string, action: () => T): T {
  const cacheDir = path.join(root, '.cache')
  mkdirSync(cacheDir, { recursive: true })
  const lockDir = path.join(root, LOCK_DIR_REL)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let acquired = false
  while (!acquired) {
    try {
      mkdirSync(lockDir)
      acquired = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      const stat = statSync(lockDir, { throwIfNoEntry: false })
      if (stat && Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
        rmSync(lockDir, { recursive: true, force: true })
        continue
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for worktree deps lock at ${lockDir}.`,
        )
      }
      sleepSyncMs(15)
    }
  }
  try {
    return action()
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
}

export function pruneDeadLeases(leaseDir: string): string[] {
  if (!existsSync(leaseDir)) {
    return []
  }
  const live: string[] = []
  for (const name of readdirSync(leaseDir)) {
    if (!name.endsWith('.lease')) {
      continue
    }
    const filePath = path.join(leaseDir, name)
    const pidText = name.split('-')[0] ?? ''
    const pid = Number.parseInt(pidText, 10)
    if (isPidAlive(pid)) {
      live.push(name)
    } else {
      rmSync(filePath, { force: true })
    }
  }
  return live
}

export function isManagedWorktreeDepsLease(root = REPO_ROOT): boolean {
  const leaseDir = path.join(root, LEASE_DIR_REL)
  const markerPath = path.join(leaseDir, MANAGED_MARKER)
  if (!existsSync(markerPath)) {
    return false
  }
  return pruneDeadLeases(leaseDir).length > 0
}

export function createLeaseFile(leaseDir: string, pid: number): string {
  mkdirSync(leaseDir, { recursive: true })
  const token = randomBytes(4).toString('hex')
  const filePath = path.join(leaseDir, `${pid}-${token}.lease`)
  writeFileSync(
    filePath,
    JSON.stringify({ pid, createdAt: Date.now() }),
    'utf8',
  )
  return filePath
}

export function releaseLeaseInsideLock(
  root: string,
  leaseFile: string,
  leaseDir: string,
): void {
  rmSync(leaseFile, { force: true })
  const remaining = pruneDeadLeases(leaseDir)
  const markerPath = path.join(leaseDir, MANAGED_MARKER)
  if (remaining.length === 0 && existsSync(markerPath)) {
    const state = inspectNodeModules(root)
    if (state.status === 'symlink') {
      unlinkSync(state.nodeModulesPath)
    }
    rmSync(markerPath, { force: true })
    rmSync(leaseDir, { recursive: true, force: true })
  }
}

export function canonicalizeLeaseRoot(root: string): string {
  const resolved = path.resolve(root)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function hasActiveLeaseEnv(root = REPO_ROOT): boolean {
  const value = process.env[WORKTREE_DEPS_LEASE_ENV]
  if (!value) {
    return false
  }
  const resolved = canonicalizeLeaseRoot(root)
  if (value === '1') {
    return resolved === canonicalizeLeaseRoot(REPO_ROOT)
  }
  return value
    .split(path.delimiter)
    .filter(Boolean)
    .some(entry => canonicalizeLeaseRoot(entry) === resolved)
}

export function formatLeaseEnvValue(
  root = REPO_ROOT,
  existing = process.env[WORKTREE_DEPS_LEASE_ENV],
): string {
  const resolved = canonicalizeLeaseRoot(root)
  if (!existing || existing === '1') {
    return resolved
  }
  const entries = existing.split(path.delimiter).filter(Boolean)
  if (entries.some(entry => canonicalizeLeaseRoot(entry) === resolved)) {
    return existing
  }
  return [...entries, resolved].join(path.delimiter)
}

export function acquireWorktreeDepsLease(
  root = REPO_ROOT,
  explicitSource?: string | undefined,
): WorktreeDepsLease {
  const noop: WorktreeDepsLease = {
    active: false,
    linked: false,
    release: () => {},
  }
  const initial = inspectNodeModules(root)
  if (initial.status === 'real-directory') {
    return noop
  }
  if (hasActiveLeaseEnv(root) && initial.status === 'symlink') {
    return noop
  }
  const leaseDir = path.join(root, LEASE_DIR_REL)
  const markerPath = path.join(leaseDir, MANAGED_MARKER)
  let linked = false
  let donor: string | undefined
  let leaseFile: string | undefined

  withLeaseLock(root, () => {
    pruneDeadLeases(leaseDir)
    const state = inspectNodeModules(root)
    if (state.status === 'real-directory') {
      return
    }
    if (state.status === 'missing') {
      donor = discoverSourceNodeModules(root, explicitSource)
      if (!donor) {
        return
      }
      symlinkSync(
        donor,
        state.nodeModulesPath,
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      mkdirSync(leaseDir, { recursive: true })
      writeFileSync(markerPath, donor, 'utf8')
      linked = true
      leaseFile = createLeaseFile(leaseDir, process.pid)
      return
    }
    if (existsSync(markerPath)) {
      if (!existsSync(state.nodeModulesPath)) {
        unlinkSync(state.nodeModulesPath)
        donor = discoverSourceNodeModules(root, explicitSource)
        if (!donor) {
          rmSync(markerPath, { force: true })
          return
        }
        symlinkSync(
          donor,
          state.nodeModulesPath,
          process.platform === 'win32' ? 'junction' : 'dir',
        )
        writeFileSync(markerPath, donor, 'utf8')
        linked = true
      } else {
        donor = state.symlinkTarget
      }
      leaseFile = createLeaseFile(leaseDir, process.pid)
    }
  })

  if (!leaseFile) {
    return noop
  }
  let released = false
  const capturedLeaseFile = leaseFile
  const release = () => {
    if (released) {
      return
    }
    released = true
    try {
      withLeaseLock(root, () => {
        releaseLeaseInsideLock(root, capturedLeaseFile, leaseDir)
      })
    } catch {
      // Best-effort cleanup during exit/signal.
    }
  }
  return { active: true, linked, donor, release }
}
