import type { EngineAction, EngineAdapter } from '../adapter.mts'
import { runRepoScript } from '../adapter.mts'
import { RATTLE_TARGETS, runDockerBazel } from '../../rattle/env.mts'

const TARGETS_ARG = RATTLE_TARGETS.join(' ')

export const adapter: EngineAdapter = {
  name: 'rattle',
  capabilities: {
    wasm: false,
    warmCache: true,
  },
  runAction(action: Exclude<EngineAction, 'all'>): number {
    switch (action) {
      case 'check':
      case 'build':
        return runDockerBazel(
          `bazel --output_user_root=/cache build ${TARGETS_ARG}`,
        )
      case 'test':
        return runDockerBazel(
          `bazel --output_user_root=/cache test ${TARGETS_ARG}`,
        )
      case 'cover':
        return runRepoScript('scripts/rattle/cover.mts')
      case 'bench':
        return runDockerBazel(
          'bazel --output_user_root=/cache build -c opt //bench:smoke && ./bazel-bin/bench/smoke /tmp/selectors.html',
        )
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
