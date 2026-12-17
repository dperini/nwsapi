import { assertReportIdentity } from '../bench/report/identity.mts'
import type { ReportIdentity } from '../bench/report/identity.mts'
import { readFileSync, writeFileSync } from 'node:fs'
import { refreshChartReferences } from './chart-references.mts'
import { compactQueryChart } from '../bench/compact-query-chart.mts'
import { geometricSpeedup, summaryChart } from '../bench/summary-chart.mts'
import type { Measurement } from '../bench/charts.mts'
import { kib } from '../bench/footprint/shared.mts'
import type { QueryChartOptions } from '../bench/query-chart.mts'
import { isMainModule } from '../lib/run-node.mts'

const root = new URL('../../', import.meta.url)

export const reduction = (values: [number, number], labels: [string, string]) =>
  `${(Math.abs(1 - values[0] / values[1]) * 100).toFixed(1)}% ${labels[values[0] <= values[1] ? 0 : 1]}`

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: pnpm run gen:bench (README performance charts)')
    process.exit(0)
  }
  const data: {
    rows: QueryChartOptions['rows']
    metadata: ReportIdentity & {
      runtime: string
      competitor: string
      candidateVersion: string
      cpu: string
    }
  } = JSON.parse(
    readFileSync(
      new URL('assets/repo/bench/first-query-states.json', root),
      'utf8',
    ),
  )
  if (!data.metadata.runtime?.startsWith('Chromium')) {
    throw new Error(
      'Regenerate standalone browser measurements before publishing the hero.',
    )
  }
  const reports: Array<{ metadata: ReportIdentity; rows: Measurement[] }> = [
    'results.json',
    'documentation/results.json',
    'atomic/results.json',
  ].map(file =>
    JSON.parse(
      readFileSync(new URL('assets/repo/bench/' + file, root), 'utf8'),
    ),
  )
  const rows = reports.flatMap(report => report.rows)
  const speedup = geometricSpeedup(rows)
  const memory: {
    metadata: ReportIdentity & { queries: number }
    rows: Array<{ queried: { median: number } }>
  } = JSON.parse(
    readFileSync(
      new URL('assets/repo/bench/memory-footprint.json', root),
      'utf8',
    ),
  )
  const sizes: { metadata: ReportIdentity; rows: Array<{ brotli: number }> } =
    JSON.parse(
      readFileSync(new URL('assets/repo/bench/file-size.json', root), 'utf8'),
    )
  assertReportIdentity(data.metadata, [
    ...reports.map(report => report.metadata),
    memory.metadata,
    sizes.metadata,
  ])
  writeFileSync(
    new URL('assets/repo/bench/first-matches.svg', root),
    compactQueryChart({
      names: ['nwsapi', '@asamuzakjp/dom-selector'],
      rows: data.rows
        .toSorted((a, b) => b.warm[1] / b.warm[0] - a.warm[1] / a.warm[0])
        .slice(0, 4),
      notes: [
        'Cold: first query on a fresh engine/document. Warm: repeated query. Setup excluded.',
        `Direct first() / querySelector() · ${data.metadata.runtime} · ${data.metadata.cpu}`,
        `nwsapi v${data.metadata.candidateVersion} · @asamuzakjp/dom-selector v${data.metadata.competitor} · No jsdom`,
      ],
    }),
  )
  const heap: [number, number] = [
    memory.rows[0]!.queried.median,
    memory.rows[1]!.queried.median,
  ]
  const bytes: [number, number] = [sizes.rows[0]!.brotli, sizes.rows[1]!.brotli]
  writeFileSync(
    new URL('assets/repo/bench/perf-hero.svg', root),
    summaryChart(
      [
        {
          title: 'Performance',
          detail: 'Warm all-results queries · Relative query time',
          headline: `${Math.max(speedup, 1 / speedup).toFixed(2)}× ${speedup >= 1 ? 'faster' : 'slower'}`,
          values: [1 / speedup, 1],
          labels: [(1 / speedup).toFixed(2) + '×', '1.00×'],
        },
        {
          title: 'Memory footprint',
          detail: `Retained heap per engine after ${memory.metadata.queries} distinct queries`,
          headline: reduction(heap, ['less memory', 'more memory']),
          values: heap,
          labels: [kib(heap[0]), kib(heap[1])],
        },
        {
          title: 'File size',
          detail: 'Brotli-compressed browser JavaScript',
          headline: reduction(bytes, ['smaller', 'larger']),
          values: bytes,
          labels: [kib(bytes[0]), kib(bytes[1])],
        },
      ],
      [
        'Standalone libraries, no jsdom. Performance: geometric mean of query speedups. Memory: native DOM excluded.',
        `Browser core / full comparison bundle · Brotli quality 11 · ${data.metadata.runtime} · ${data.metadata.cpu}`,
        `nwsapi v${data.metadata.candidateVersion} · @asamuzakjp/dom-selector v${data.metadata.competitor} · Methodology: docs/repo/perf/benchmarks.md`,
      ],
      `@asamuzakjp/dom-selector ${data.metadata.competitor}`,
    ),
  )
  refreshChartReferences()
}
