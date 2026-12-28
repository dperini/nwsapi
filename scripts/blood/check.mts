import { existsSync } from 'node:fs'
import { isMainModule } from '../lib/run-node.mts'
import { ensureBloodToolchain, resolveBloodBin, runBlood } from './env.mts'

// Note: Building `wasm` / `stream_wasm` with `--target wasm32-unknown-unknown`
// requires an LLVM 18+ wasm32 toolchain (`getelementptr nuw` in Blood IR).
// On hosts with older clang (e.g. clang-16), `blood check` validates both
// `wasm` and `stream_wasm` packages without invoking the wasm32 backend.

export async function runBloodCheck(
  args = process.argv.slice(2),
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: node scripts/blood/check.mts [setup|check|test] [--help]',
    )
    return 0
  }
  if (args[0] === 'setup') {
    const bin = await ensureBloodToolchain()
    console.log(`[blood:setup] ready: ${bin}`)
    return 0
  }
  const bin = resolveBloodBin()
  if (!existsSync(bin)) {
    console.log('[blood:check] skipped: blood toolchain not installed on host')
    return 0
  }
  const cmd = args.length > 0 ? args : ['check']
  return runBlood(cmd)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runBloodCheck()
}
