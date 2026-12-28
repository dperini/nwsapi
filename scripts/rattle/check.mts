import { spawnSync } from 'node:child_process'
import { isMainModule } from '../lib/run-node.mts'
import { ensureRattleToolchain, runCargoRattle } from './env.mts'

export async function runRattleCheck(
  args = process.argv.slice(2),
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/rattle/check.mts [build|test] [--help]')
    return 0
  }
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    const probe = spawnSync('docker', ['info'], {
      encoding: 'utf8',
      timeout: 5000,
    })
    if (probe.status !== 0) {
      console.log(
        '[rattle:check] skipped: native linux-x64 or running Docker daemon required',
      )
      return 0
    }
  } else {
    await ensureRattleToolchain()
  }
  const mode = args[0] ?? 'build'
  return runCargoRattle([mode === 'test' ? 'test' : 'build'])
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runRattleCheck()
}
