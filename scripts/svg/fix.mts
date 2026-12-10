import { isMainModule } from '../lib/run-node.mts'
import { checkSvgs } from './check.mts'

if (isMainModule(import.meta.url)) {
  if (process.argv.slice(2).length > 0) {
    throw new Error('Usage: pnpm run fix:svg')
  }
  checkSvgs(true)
}
