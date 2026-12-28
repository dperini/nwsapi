import type { EngineAction, EngineAdapter } from '../adapter.mts'
import { runRepoScript } from '../adapter.mts'

export const adapter: EngineAdapter = {
  name: 'ts',
  capabilities: {
    wasm: false,
    warmCache: true,
  },
  runAction(action: Exclude<EngineAction, 'all'>): number {
    switch (action) {
      case 'check':
        return runRepoScript('scripts/type/check.mts')
      case 'test':
        return runRepoScript('scripts/test.mts')
      case 'cover':
        return runRepoScript('scripts/cover.mts')
      case 'bench':
        return runRepoScript('scripts/bench/run.mts', ['selectors'])
      case 'build':
        return runRepoScript('scripts/build/run.mts')
      case 'wasm':
        console.log(
          '[engine:ts] wasm: unsupported (TypeScript consumes WASM artifacts)',
        )
        return 0
      default:
        throw new Error(
          `Unsupported TypeScript engine action: ${String(action)}`,
        )
    }
  },
}
