import { isMainModule } from './lib/run-node.mts'
import { main } from './lockstep/cli.mts'

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    process.exit(main(['--help']))
  }
  process.exit(main(args))
}
