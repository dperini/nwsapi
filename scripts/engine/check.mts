import { isMainModule } from '../lib/run-node.mts'
import { main as runHarnessMain } from './harness.mts'

export async function runEngineCheck(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(
      'Usage: node scripts/engine/check.mts [--help]\n\n' +
        'Runs the active engine static verification check via scripts/engine/harness.mts.',
    )
    return
  }
  const prevArgv = process.argv
  process.argv = [
    prevArgv[0] ?? 'node',
    prevArgv[1] ?? 'scripts/engine/check.mts',
    '--action',
    'check',
  ]
  try {
    await runHarnessMain()
  } finally {
    process.argv = prevArgv
  }
}

if (isMainModule(import.meta.url)) {
  await runEngineCheck()
}
