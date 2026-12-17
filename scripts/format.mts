import { runTool } from './lib/run-tool.mts'
import { globSync } from 'node:fs'
import { normalizePath, REPO_ROOT } from './lib/paths.mts'
import { isMainModule } from './lib/run-node.mts'
import { toolingFiles } from './lib/tooling-scope.mts'

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: pnpm run format [oxfmt options...]')
    process.exit(0)
  }
  runTool([
    'node_modules/oxfmt/bin/oxfmt',
    '--config',
    '.config/oxfmt.json',
    ...toolingFiles(),
    ...globSync('.config/*.json', { cwd: REPO_ROOT }).map(file =>
      normalizePath(file),
    ),
    ...process.argv.slice(2),
  ])
}
