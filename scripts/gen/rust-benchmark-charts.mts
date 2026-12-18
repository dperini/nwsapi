import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'

interface RustBenchRow {
  selector: string
  milliseconds: [number, number]
}

interface RustFirstRow {
  selector: string
  warm: [number, number]
}

interface RustMemorySample {
  queried: number
}

interface RustBenchReport {
  metadata: {
    runtime: string
    cpu: string
    candidateVersion: string
    competitorVersion: string
  }
  allRows: RustBenchRow[]
  firstRows: RustFirstRow[]
  memorySamples: [RustMemorySample[], RustMemorySample[]]
}

const parser = object({
  check: withDefault(flag('--check'), false),
  dryRun: withDefault(flag('--dry-run'), false),
  json: withDefault(flag('--json'), false),
})

export function geometricMean(values: number[]) {
  const sum = values.reduce((acc, value) => acc + Math.log(value), 0)
  return Math.exp(sum / values.length)
}

export function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!
}

export function formatMicroseconds(ms: number) {
  const us = ms * 1000
  return us < 10 ? `${us.toFixed(2)} µs` : `${us.toFixed(1)} µs`
}

export function renderRustHeroSvg(report: RustBenchReport) {
  const allRatios = report.allRows.map(
    row => row.milliseconds[1] / row.milliseconds[0],
  )
  const allGeomean = geometricMean(allRatios)
  const allCandidateUs = geometricMean(
    report.allRows.map(row => row.milliseconds[0]),
  )
  const allCompetitorUs = geometricMean(
    report.allRows.map(row => row.milliseconds[1]),
  )
  const allFaster = allRatios.filter(ratio => ratio > 1).length
  const allTenX = allRatios.filter(ratio => ratio >= 10).length
  const allMax = Math.round(Math.max(...allRatios)).toLocaleString('en-US')

  const firstRatios = report.firstRows.map(row => row.warm[1] / row.warm[0])
  const firstGeomean = geometricMean(firstRatios)
  const firstCandidateUs = geometricMean(
    report.firstRows.map(row => row.warm[0]),
  )
  const firstCompetitorUs = geometricMean(
    report.firstRows.map(row => row.warm[1]),
  )
  let maxFirstRatio = 0
  let maxFirstSelector = ''
  for (const row of report.firstRows) {
    const ratio = row.warm[1] / row.warm[0]
    if (ratio > maxFirstRatio) {
      maxFirstRatio = ratio
      maxFirstSelector = row.selector
    }
  }

  const candKib = median(report.memorySamples[0].map(s => s.queried)) / 1024
  const compKib = median(report.memorySamples[1].map(s => s.queried)) / 1024
  const lessHeapPct = ((1 - candKib / compKib) * 100).toFixed(1)

  const allBar = Math.max(4, (allCandidateUs / allCompetitorUs) * 460).toFixed(
    1,
  )
  const firstBar = Math.max(
    4,
    (firstCandidateUs / firstCompetitorUs) * 460,
  ).toFixed(1)
  const memBar = Math.max(4, (candKib / compKib) * 460).toFixed(1)

  const compVer = report.metadata.competitorVersion
  const candVer = report.metadata.candidateVersion
  const allCandLabel = formatMicroseconds(allCandidateUs)
  const allCompLabel = formatMicroseconds(allCompetitorUs)
  const firstCandLabel = formatMicroseconds(firstCandidateUs)
  const firstCompLabel = formatMicroseconds(firstCompetitorUs)

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="720" viewBox="0 0 1100 720" role="img"><title>NWSAPI (Rust) vs turbo-dom ${compVer}</title><desc>Head-to-head Rust benchmark: nwsapi vs upstream turbo-dom ${compVer}. Result cache invalidated outside timers so both engines evaluate every selector against the SoA DOM. ${report.metadata.runtime} · nwsapi v${candVer} vs upstream turbo-dom v${compVer} ${report.metadata.cpu} · ${report.allRows.length} all-results queries + ${report.firstRows.length} first-match queries across components, documentation, and atomic corpora Shorter bars are better.</desc><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#101d30"/><stop offset="1" stop-color="#0b1220"/></linearGradient><linearGradient id="series0"><stop stop-color="#baf471"/><stop offset="1" stop-color="#2bc5ae"/></linearGradient><linearGradient id="series1"><stop stop-color="#a4aff7"/><stop offset="1" stop-color="#ef9bc9"/></linearGradient><linearGradient id="series2"><stop stop-color="#80d7ff"/><stop offset="1" stop-color="#739be8"/></linearGradient></defs><style>text{font-family:Arial,Helvetica,sans-serif;fill:#f0f5fa}
.muted{fill:#aabbd0;font:16px Arial,Helvetica,sans-serif}
.code{font:18px Consolas,Menlo,monospace;fill:#dce6f1}
.note .code{font:16px Consolas,Menlo,monospace}
.metadata,.metadata .code{fill:#75808e;font-size:14px}
.chart-title{font-size:24px;font-weight:700}
.unit{fill:#75808e}
.package{font-family:Consolas,Menlo,monospace}
.comparison{font-size:14px;font-variant-numeric:tabular-nums}
.tick{fill:#aabbd0;font-size:12px}
.time{fill:#aabbd0;font-size:13px;font-variant-numeric:tabular-nums}
.tagline{fill:#aabbd0;font-weight:400}.metric-title{font-size:20px;font-weight:700}.engine{font-size:16px}.headline{font-size:30px;font-weight:700;fill:#baf471}</style><rect width="1100" height="720" rx="24" fill="url(#bg)"/><rect x=".5" y=".5" width="1099" height="719" rx="24" fill="none" stroke="#2b3a50"/><text x="48" y="58" class="chart-title">NWSAPI (Rust)<tspan class="tagline"> vs turbo-dom ${compVer}</tspan></text><text x="48" y="145" class="metric-title">All-results selector evaluation</text><text x="48" y="170" class="muted">Geometric mean across ${report.allRows.length} corpus queries (${allFaster}/${report.allRows.length} faster, ${allTenX}/${report.allRows.length} &gt;= 10×, max ${allMax}×)</text><text x="1052" y="157" text-anchor="end" class="headline">${allGeomean.toFixed(1)}<tspan class="unit">×</tspan> faster</text><g><title>All-results selector evaluation · nwsapi (Rust): ${allCandLabel}</title><text x="48" y="209" class="code engine">nwsapi (Rust)</text><path d="M410 204h460" stroke="#223048" stroke-width="2"/><rect x="410" y="203" width="${allBar === '4.0' ? '4' : allBar}" height="2" fill="url(#series0)"/><text x="1052" y="209" text-anchor="end" class="muted">${allCandLabel}</text></g><g><title>All-results selector evaluation · turbo-dom ${compVer}: ${allCompLabel}</title><text x="48" y="237" class="code engine">turbo-dom ${compVer}</text><path d="M410 232h460" stroke="#223048" stroke-width="2"/><rect x="410" y="231" width="460" height="2" fill="url(#series1)"/><text x="1052" y="237" text-anchor="end" class="muted">${allCompLabel}</text></g><text x="48" y="290" class="metric-title">First-match query_selector()</text><text x="48" y="315" class="muted">Geometric mean across ${report.firstRows.length} warm first-match queries (max ${maxFirstRatio.toFixed(1)}× on ${maxFirstSelector})</text><text x="1052" y="302" text-anchor="end" class="headline">${firstGeomean.toFixed(1)}<tspan class="unit">×</tspan> faster</text><g><title>First-match query_selector() · nwsapi (Rust): ${firstCandLabel}</title><text x="48" y="354" class="code engine">nwsapi (Rust)</text><path d="M410 349h460" stroke="#223048" stroke-width="2"/><rect x="410" y="348" width="${firstBar}" height="2" fill="url(#series0)"/><text x="1052" y="354" text-anchor="end" class="muted">${firstCandLabel}</text></g><g><title>First-match query_selector() · turbo-dom ${compVer}: ${firstCompLabel}</title><text x="48" y="382" class="code engine">turbo-dom ${compVer}</text><path d="M410 377h460" stroke="#223048" stroke-width="2"/><rect x="410" y="376" width="460" height="2" fill="url(#series1)"/><text x="1052" y="382" text-anchor="end" class="muted">${firstCompLabel}</text></g><text x="48" y="435" class="metric-title">Retained Rust heap (40 trees, 100 queries)</text><text x="48" y="460" class="muted">Exact live bytes via counting GlobalAlloc (shared parse pool + compact dependency slices)</text><text x="1052" y="447" text-anchor="end" class="headline">${lessHeapPct}<tspan class="unit">%</tspan> less heap</text><g><title>Retained Rust heap (40 trees, 100 queries) · nwsapi (Rust): ${candKib.toFixed(2)}KiB</title><text x="48" y="499" class="code engine">nwsapi (Rust)</text><path d="M410 494h460" stroke="#223048" stroke-width="2"/><rect x="410" y="493" width="${memBar}" height="2" fill="url(#series0)"/><text x="1052" y="499" text-anchor="end" class="muted">${candKib.toFixed(2)}<tspan class="unit">KiB</tspan></text></g><g><title>Retained Rust heap (40 trees, 100 queries) · turbo-dom ${compVer}: ${compKib.toFixed(2)}KiB</title><text x="48" y="527" class="code engine">turbo-dom ${compVer}</text><path d="M410 522h460" stroke="#223048" stroke-width="2"/><rect x="410" y="521" width="460" height="2" fill="url(#series1)"/><text x="1052" y="527" text-anchor="end" class="muted">${compKib.toFixed(2)}<tspan class="unit">KiB</tspan></text></g><path d="M48 582h1004" stroke="#304159"/><text x="48" y="616" class="muted note">Result cache invalidated outside timers so both engines evaluate every selector against the SoA DOM.</text><text x="1052" y="668" text-anchor="end" class="muted note metadata">${report.metadata.runtime} · <tspan class="package">nwsapi</tspan> v${candVer} vs upstream turbo-dom v${compVer}</text><text x="1052" y="692" text-anchor="end" class="muted note metadata">${report.metadata.cpu} · ${report.allRows.length} all-results queries + ${report.firstRows.length} first-match queries across components, documentation, and atomic corpora</text></svg>
`
}

export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const values = runCli(
    parser,
    'gen:bench:rust',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Generate assets/repo/bench/rust-perf-hero.generated.svg from assets/repo/bench/rust-results.json.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const inputPath = path.join(root, 'assets/repo/bench/rust-results.json')
  const outputPath = path.join(
    root,
    'assets/repo/bench/rust-perf-hero.generated.svg',
  )
  if (values.dryRun) {
    console.log(
      values.json
        ? JSON.stringify({
            schemaVersion: 1,
            type: 'preview',
            command: 'gen:bench:rust',
            input: inputPath,
            output: outputPath,
          })
        : `Would generate ${outputPath} from ${inputPath}`,
    )
    return 0
  }
  const report = JSON.parse(readFileSync(inputPath, 'utf8')) as RustBenchReport
  const svg = renderRustHeroSvg(report)
  if (values.check) {
    const existing = readFileSync(outputPath, 'utf8')
    if (existing !== svg) {
      throw new Error(
        'rust-perf-hero.svg is out of date. Run pnpm run gen:bench:rust.',
      )
    }
    return 0
  }
  writeFileSync(outputPath, svg)
  console.log(`Wrote ${path.relative(root, outputPath)}`)
  return 0
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
