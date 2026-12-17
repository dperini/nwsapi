import { isMainModule } from '../lib/run-node.mts'
import { bootstrapNodeIssue } from './node-version.mts'

export function main(
  version = process.versions.node,
  log: (message: string) => void = console.error,
) {
  const issue = bootstrapNodeIssue(version)
  if (issue) {
    log(issue)
    return 1
  }
  return 0
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/setup/node-preflight.mts')
  } else {
    process.exitCode = main()
  }
}
