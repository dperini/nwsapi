import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'
import type { EngineAction, EngineAdapter } from './adapter.mts'
import { syncEngineConstants } from './constants.mts'

export type { EngineAction, EngineAdapter } from './adapter.mts'
export { runRepoScript } from './adapter.mts'

const VALID_ACTIONS: readonly EngineAction[] = [
  'check',
  'test',
  'cover',
  'bench',
  'build',
  'wasm',
  'all',
]

export function detectAdapterPath(root: string): string {
  for (const name of ['rust', 'blood', 'rattle', 'ts'] as const) {
    const candidate = path.join(root, 'scripts/engine/adapters', `${name}.mts`)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  throw new Error(
    `No engine adapter found under ${path.join(root, 'scripts/engine/adapters')}`,
  )
}

export function parseAction(argv: readonly string[]): EngineAction {
  const idx = argv.indexOf('--action')
  const raw = idx >= 0 ? argv[idx + 1] : argv[0]
  const action = (raw ?? 'check') as EngineAction
  if (!VALID_ACTIONS.includes(action)) {
    throw new Error(
      `Invalid action "${action}". Expected one of: ${VALID_ACTIONS.join(', ')}`,
    )
  }
  return action
}

export async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: node scripts/engine/harness.mts [--action <check|test|cover|bench|build|wasm|all>]\n\n' +
        'Runs the common cross-engine harness action via the active worktree engine adapter.',
    )
    return
  }
  const action = parseAction(args)
  const adapterPath = detectAdapterPath(REPO_ROOT)
  const mod = (await import(pathToFileURL(adapterPath).href)) as {
    adapter: EngineAdapter
  }
  const adapter = mod.adapter
  const sequence: ReadonlyArray<Exclude<EngineAction, 'all'>> =
    action === 'all'
      ? ['check', 'test', 'cover', 'build', 'wasm', 'bench']
      : [action]

  for (const step of sequence) {
    if (step === 'wasm' && !adapter.capabilities.wasm) {
      console.log(
        `[engine:${adapter.name}] wasm: unsupported (native ${adapter.name} target only)`,
      )
      continue
    }
    if (step === 'check') {
      const constCheck = syncEngineConstants(REPO_ROOT, false)
      if (!constCheck.ok) {
        console.error(
          `[engine:${adapter.name}] shared constants drift detected in: ${constCheck.drifted.join(', ')}`,
        )
        process.exit(1)
      }
    }
    console.log(`[engine:${adapter.name}] running ${step}...`)
    const code = await adapter.runAction(step)
    if (code !== 0) {
      process.exit(code)
    }
  }
}

if (isMainModule(import.meta.url)) {
  await main()
}
