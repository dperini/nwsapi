import { spawnSync } from 'node:child_process'
import { REPO_ROOT } from '../lib/paths.mts'

export type EngineAction =
  | 'check'
  | 'test'
  | 'cover'
  | 'bench'
  | 'build'
  | 'wasm'
  | 'all'

export interface EngineAdapter {
  name: 'ts' | 'rust' | 'blood' | 'rattle'
  capabilities: {
    wasm: boolean
    warmCache: boolean
  }
  runAction(action: Exclude<EngineAction, 'all'>): Promise<number> | number
}

export function runRepoScript(
  relPath: string,
  args: readonly string[] = [],
  root: string = REPO_ROOT,
): number {
  const res = spawnSync(
    process.execPath,
    ['scripts/run.mts', relPath, ...args],
    { cwd: root, stdio: 'inherit' },
  )
  return res.status ?? 1
}
