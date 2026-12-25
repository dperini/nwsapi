import { isMainModule } from '../lib/run-node.mts'

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      'Usage: pnpm run prepack (guards direct npm pack/publish; use pnpm run package instead)',
    )
    process.exit(0)
  }
  throw new Error(
    'Use pnpm run package. The package must be staged in os.tmpdir() to preserve its published src/ paths.',
  )
}
