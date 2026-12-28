import type { FloorExcuse, InvalidFloorExcuse } from './excuse.mts'
import type { FloorHit, FloorReport } from './scan.mts'

export function formatRuleAndSiteTables(report: FloorReport): string[] {
  const lines: string[] = [
    '| Rule | Category | Shared | Raw | Excused | Remaining | Floor % | Status |',
    '|---|---|---:|---:|---:|---:|---:|---|',
  ]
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
  if (report.sites.length > 0) {
    lines.push(
      '',
      '| Engine | Files | Rules | Shared | Raw | Excused | Directives | Remaining | Floor % | Status |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|',
    )
    for (const s of report.sites) {
      const status = s.atFloor
        ? s.excusedHits > 0
          ? 'FLOOR (excused)'
          : 'FLOOR'
        : 'OPEN'
      lines.push(
        `| \`${s.site}\` | ${s.filesScanned} | ${s.rulesApplicable} | ${s.shared} | ${s.rawHits} | ${s.excusedHits} | ${s.activeExcuses} | ${s.unexcusedHits} | ${s.floorPct.toFixed(1)}% | ${status} |`,
      )
    }
  }
  return lines
}

export function appendHitAndExcuseSections(
  lines: string[],
  unexcused: readonly FloorHit[],
  activeExcuses: readonly FloorExcuse[],
  invalidExcuses: readonly InvalidFloorExcuse[],
  staleExcuses: readonly FloorExcuse[],
): void {
  if (unexcused.length > 0) {
    lines.push('', `Unexcused hits (${unexcused.length}):`)
    for (const h of unexcused) {
      lines.push(
        `  - [${h.ruleId}] ${h.file}:${h.line} (${h.match}) -> ${h.snippet}`,
      )
    }
  }
  if (activeExcuses.length > 0) {
    lines.push('', `Audited floor excuses (${activeExcuses.length}):`)
    for (const ex of activeExcuses) {
      const span =
        ex.kind === 'block' || ex.kind === 'file'
          ? `${ex.startLine}-${ex.endLine}`
          : `${ex.line}`
      lines.push(
        `  - [${ex.ruleId}] ${ex.file}:${span} (${ex.usedCount} hit${ex.usedCount === 1 ? '' : 's'}) — ${ex.reason}`,
      )
    }
  }
  if (invalidExcuses.length > 0) {
    lines.push('', `Invalid excuse directives (${invalidExcuses.length}):`)
    for (const inv of invalidExcuses) {
      lines.push(`  - [${inv.kind}] ${inv.file}:${inv.line}: ${inv.message}`)
    }
  }
  if (staleExcuses.length > 0) {
    lines.push('', `Stale (unused) excuse directives (${staleExcuses.length}):`)
    for (const st of staleExcuses) {
      lines.push(
        `  - [unused-excuse:${st.ruleId}] ${st.file}:${st.line} — ${st.reason}`,
      )
    }
  }
}

export function formatFloorReport(report: FloorReport): string {
  const lines: string[] = [
    `[engine:floor] sites=${report.sitesScanned.join(',')} files=${report.filesScanned} floor=${report.totals.floorPct.toFixed(1)}% (shared=${report.totals.shared}, excused=${report.totals.excusedHits}, directives=${report.totals.activeExcuses}, remaining=${report.totals.unexcusedHits})`,
    '',
    ...formatRuleAndSiteTables(report),
  ]
  appendHitAndExcuseSections(
    lines,
    report.hits.filter(h => h.excuse === null),
    report.excuses.filter(ex => ex.usedCount > 0),
    report.invalidExcuses,
    report.staleExcuses,
  )
  if (report.budgetCheck && report.budgetCheck.violations.length > 0) {
    lines.push(
      '',
      `DRY budget violations (${report.budgetCheck.violations.length}):`,
    )
    for (const v of report.budgetCheck.violations) {
      lines.push(`  - [dry-budget] ${v}`)
    }
  }
  if (report.floorBreakerHint) {
    lines.push('', report.floorBreakerHint)
  }
  return lines.join('\n')
}
