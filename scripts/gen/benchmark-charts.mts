import { refreshChartReferences } from './chart-references.mts'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeBenchmarkCharts } from '../bench/chart-report.mts'
import { isMainModule } from '../lib/run-node.mts'

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: pnpm run gen:bench')
    process.exit(0)
  }
  const root = fileURLToPath(
    new URL('../../assets/repo/bench/', import.meta.url),
  )
  for (const file of [
    'results.json',
    'documentation/results.json',
    'atomic/results.json',
  ]) {
    const { metadata, rows } = JSON.parse(
      readFileSync(path.join(root, file), 'utf8'),
    )
    writeBenchmarkCharts(path.dirname(path.join(root, file)), metadata, rows)
  }

  refreshChartReferences()
}
