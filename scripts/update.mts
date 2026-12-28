export {
  updateArgs,
  updateDependencies,
  updateReferences,
} from './dependency/update.mts'
import { fileURLToPath } from 'node:url'
import { isMainModule, runNode } from './lib/run-node.mts'
if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/update.mts [--help]')
  } else {
    runNode(
      fileURLToPath(new URL('./update/run.mts', import.meta.url)),
      process.argv.slice(2),
    )
  }
}
