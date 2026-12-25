import type { FloorReport } from './scan.mts'

export function formatFloorReport(report: FloorReport): string {
  const lines: string[] = []
  lines.push(
    `[engine:floor] sites=${report.sitesScanned.join(',')} files=${report.filesScanned} floor=${report.totals.floorPct.toFixed(1)}% (shared=${report.totals.shared}, excused=${report.totals.excusedHits}, remaining=${report.totals.unexcusedHits})`,
  )
  lines.push('')
  lines.push(
    '| Rule | Category | Shared | Raw | Excused | Remaining | Floor % | Status |',
  )
  lines.push(
    '|---|---|---:|---:|---:|---:|---:|---|',
  )
  for (const r of report.rules) {
    const status = r.atFloor
      ? r.excusedHits > 0
        ? 'FLOOR (excused)'
        : 'FLOOR'
      : 'OPEN'
    lines.push(
      `| \`${r.ruleId}\` | ${r.name} | ${r.shared} | ${r.rawHits} | ${r.excusedHits} | ${r.unexcusedHits} | ${r.floorPct.toFixed(1)}% | ${status} |`,
    )
  }
  lines.push(
    `| **TOTAL** | **All tracked DRY categories** | **${report.totals.shared}** | **${report.totals.rawHits}** | **${report.totals.excusedHits}** | **${report.totals.unexcusedHits}** | **${report.totals.floorPct.toFixed(1)}%** | **${report.ok ? 'FLOOR' : 'OPEN'}** |`,
  )

  const unexcused = report.hits.filter(h => h.excuse === null)
  if (unexcused.length > 0) {
    lines.push('')
    lines.push(`Unexcused hits (${unexcused.length}):`)
    for (const h of unexcused) {
      lines.push(`  - [${h.ruleId}] ${h.file}:${h.line} (${h.match}) -> ${h.snippet}`)
    }
  }

  const activeExcuses = report.excuses.filter(ex => ex.usedCount > 0)
  if (activeExcuses.length > 0) {
    lines.push('')
    lines.push(`Audited floor excuses (${activeExcuses.length}):`)
    for (const ex of activeExcuses) {
      const span =
        ex.kind === 'block' ? `${ex.startLine}-${ex.endLine}` : `${ex.line}`
      lines.push(
        `  - [${ex.ruleId}] ${ex.file}:${span} (${ex.usedCount} hit${ex.usedCount === 1 ? '' : 's'}) — ${ex.reason}`,
      )
    }
  }

  if (report.invalidExcuses.length > 0) {
    lines.push('')
    lines.push(`Invalid excuse directives (${report.invalidExcuses.length}):`)
    for (const inv of report.invalidExcuses) {
      lines.push(`  - ${inv.file}:${inv.line}: ${inv.message}`)
    }
  }

  if (report.staleExcuses.length > 0) {
    lines.push('')
    lines.push(`Stale (unused) excuse directives (${report.staleExcuses.length}):`)
    for (const st of report.staleExcuses) {
      lines.push(
        `  - [${st.ruleId}] ${st.file}:${st.line} — ${st.reason}`,
      )
    }
  }

  return lines.join('\n')
}
