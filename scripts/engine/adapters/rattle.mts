import { spawnSync } from 'node:child_process'
import type { EngineAction, EngineAdapter } from '../adapter.mts'
import { runRepoScript } from '../adapter.mts'
import { ensureRattleToolchain, runCargoRattle } from '../../rattle/env.mts'

export async function ensureRattleReady(): Promise<boolean> {
  if (process.platform === 'linux' && process.arch === 'x64') {
    await ensureRattleToolchain()
    return true
  }
  const probe = spawnSync('docker', ['info'], {
    encoding: 'utf8',
    timeout: 5000,
  })
  if (probe.status !== 0) {
    console.log(
      '[engine:rattle] skipped: native linux-x64 or running Docker daemon required',
    )
    return false
  }
  return true
}

export const adapter: EngineAdapter = {
  name: 'rattle',
  capabilities: {
    wasm: false,
    warmCache: true,
  },
  async runAction(action: Exclude<EngineAction, 'all'>): Promise<number> {
    switch (action) {
      case 'check':
      case 'build':
        return (await ensureRattleReady()) ? runCargoRattle(['build']) : 0
      case 'test':
        return (await ensureRattleReady()) ? runCargoRattle(['test']) : 0
      case 'cover':
        return runRepoScript('scripts/rattle/cover.mts')
      case 'bench':
        return (await ensureRattleReady())
          ? runCargoRattle(['run', '--release', '--bin', 'bench'])
          : 0
      case 'wasm':
        console.log(
          '[engine:rattle] wasm: unsupported (native rattle target only)',
        )
        return 0
      default:
        throw new Error(`Unsupported Rattle engine action: ${String(action)}`)
    }
  },
}
