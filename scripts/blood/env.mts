import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'

export const BLOOD_DIR = path.join(REPO_ROOT, 'blood')
export const BLOOD_BIN =
  process.env.BLOOD_BIN ?? '/Users/jdalton/.blood/bin/blood'

export function bloodEnv(
  extraPath?: string,
  ccOverride?: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    BLOOD_CC: ccOverride ?? process.env.BLOOD_CC ?? '/usr/bin/clang',
    ...(extraPath ? { PATH: `${extraPath}:${process.env.PATH ?? ''}` } : {}),
  }
}

export function runBlood(
  args: readonly string[],
  extraPath?: string,
  ccOverride?: string,
): number {
  const res = spawnSync(BLOOD_BIN, [...args], {
    cwd: BLOOD_DIR,
    env: bloodEnv(extraPath, ccOverride),
    stdio: 'inherit',
  })
  if (res.error) {
    console.error(
      `[blood] failed to execute ${BLOOD_BIN}: ${res.error.message}`,
    )
  }
  return res.status ?? 1
}
