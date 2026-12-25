import { runTool } from './lib/run-tool.mts'
import { isMainModule } from './lib/run-node.mts'
import { lintConfigPath } from './lint/config.mts'
import { lintBinary } from './lint/binary.mts'
import { parseLintArguments, selectedLintFiles } from './lint/files.mts'

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: pnpm run lint [files...] [oxlint options...]')
    process.exit(0)
  }
  const { files, forwarded } = parseLintArguments(process.argv.slice(2))
  process.env['OXLINT_TSGOLINT_PATH'] ??= lintBinary()

  runTool([
    'node_modules/oxlint/bin/oxlint',
    '--config',
    lintConfigPath(),
    '--tsconfig',
    '.config/tsconfig.check.json',
    ...selectedLintFiles(files),
    ...forwarded,
  ])
}
