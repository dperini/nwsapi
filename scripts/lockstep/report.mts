import type { AreaSummary, Report } from './types.mts'

export function summarize(reports: readonly Report[]): AreaSummary[] {
  const byArea = new Map<string, AreaSummary>()
  for (const r of reports) {
    let s = byArea.get(r.area)
    if (!s) {
      s = { area: r.area, total: 0, ok: 0, drift: 0, error: 0 }
      byArea.set(r.area, s)
    }
    s.total += 1
    s[r.severity] += 1
  }
  return [...byArea.values()].toSorted((a, b) => a.area.localeCompare(b.area))
}

export function emitHuman(
  reports: readonly Report[],
  summaries: readonly AreaSummary[],
): number {
  console.log(
    `lockstep — ${reports.length} row(s) across ${summaries.length} area(s)\n`,
  )
  for (const s of summaries) {
    const label = s.area.padEnd(24)
    console.log(
      `  ${label}total=${String(s.total).padStart(3)}  ok=${String(s.ok).padStart(3)}  drift=${String(s.drift).padStart(3)}  error=${String(s.error).padStart(3)}`,
    )
  }
  console.log('')

  let hadError = false
  let hadDrift = false
  for (const r of reports) {
    if (r.severity === 'error') {
      hadError = true
    } else if (r.severity === 'drift') {
      hadDrift = true
    }

    if (r.severity !== 'ok') {
      console.log(
        `[${r.area}/${r.id}] (${r.kind}) -> ${r.severity.toUpperCase()}`,
      )
      for (const msg of r.messages) {
        console.log(`  ${msg}`)
      }
    }
  }

  if (hadError) {
    return 1
  }
  if (hadDrift) {
    return 2
  }
  console.log('lockstep: all rows ok')
  return 0
}
