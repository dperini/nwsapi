import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'
import { loadEngineConstants } from './constants/sync.mts'
import {
  DEFAULT_DRY_BUDGET_REL,
  evaluateEngineDryBudget,
  ratchetEngineDryBudget,
  type DryBudgetCheck,
  type DryFloorBudget,
} from './floor/budget.mts'
import {
  DEFAULT_DRY_MIN_REASON_LEN,
  DRY_PLACEHOLDER_REASON_RE,
  extractReasonRefs,
  parseFileExcuses,
  type FloorExcuse,
  type FloorExcuseIssueKind,
  type FloorExcuseScope,
  type InvalidFloorExcuse,
  type ParsedFileExcuses,
} from './floor/excuse.mts'
import { formatFloorReport } from './floor/report.mts'
import {
  FLOOR_RULES,
  FLOOR_RULE_IDS,
  type EngineSite,
  type FloorRule,
} from './floor/rules.mts'
import {
  parseSiteRootEntry,
  scanEngineFloor,
  scanFileForFloor,
  type FloorHit,
  type FloorReport,
  type RuleSummary,
  type SiteSummary,
} from './floor/scan.mts'

export {
  DEFAULT_DRY_BUDGET_REL,
  DEFAULT_DRY_MIN_REASON_LEN,
  DRY_PLACEHOLDER_REASON_RE,
  FLOOR_RULES,
  FLOOR_RULE_IDS,
  evaluateEngineDryBudget,
  extractReasonRefs,
  formatFloorReport,
  parseFileExcuses,
  ratchetEngineDryBudget,
  scanEngineFloor,
  scanFileForFloor,
}
export type {
  DryBudgetCheck,
  DryFloorBudget,
  EngineSite,
  FloorExcuse,
  FloorExcuseIssueKind,
  FloorExcuseScope,
  FloorHit,
  FloorReport,
  FloorRule,
  InvalidFloorExcuse,
  ParsedFileExcuses,
  RuleSummary,
  SiteSummary,
}

export function parseRootsArg(args: readonly string[]): string[] {
  const rootsIdx = args.indexOf('--roots')
  if (rootsIdx >= 0 && args[rootsIdx + 1]) {
    return args[rootsIdx + 1]!.split(',')
      .map(s => s.trim())
      .filter(Boolean)
  }
  return [REPO_ROOT]
}

export function parseBudgetArg(args: readonly string[]): string {
  const idx = args.indexOf('--budget')
  if (idx >= 0 && args[idx + 1]) {
    return args[idx + 1]!.trim()
  }
  return DEFAULT_DRY_BUDGET_REL
}

export function runFloorCli(args: readonly string[]): number {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: node scripts/engine/floor.mts [--check] [--ratchet] [--json] [--budget <path>] [--roots <[site:]dir1,[site:]dir2,...>]\n\n' +
        'Audits cross-engine DRY & shared-constant floor compliance using Pulk Canon DRY directives and budgets.\n\n' +
        'Canonical ignore directive syntax (all languages, // or /* ... */ or #):\n' +
        '  // canon: ignore-line(<rule>) -- <reason>\n' +
        '  // canon: ignore-next(<rule>) -- <reason>\n' +
        '  // canon: ignore-start(<rule>) -- <reason> ... // canon: ignore-stop\n' +
        '  // canon: ignore-file(<rule>) -- <reason>\n',
    )
    return 0
  }
  const roots = parseRootsArg(args)
  const budgetRel = parseBudgetArg(args)
  const primaryRoot = parseSiteRootEntry(roots[0] ?? REPO_ROOT).root
  const manifest = loadEngineConstants(primaryRoot)
  const report = scanEngineFloor(roots, manifest, { budgetPath: budgetRel })

  let ratchetError: string | null = null
  let ratchetMessage: string | null = null
  if (args.includes('--ratchet')) {
    const hasExcuseIssues =
      report.invalidExcuses.length > 0 || report.staleExcuses.length > 0
    const res = ratchetEngineDryBudget(
      primaryRoot,
      {
        sitesScanned: report.sitesScanned,
        activeExcuses: report.totals.activeExcuses,
        excusedHits: report.totals.excusedHits,
        excusedLines: report.totals.excusedLines,
        unexcusedHits: report.totals.unexcusedHits,
      },
      hasExcuseIssues,
      report.budgetCheck,
      budgetRel,
    )
    if (res.ok) {
      ratchetMessage = res.message
    } else {
      ratchetError = res.message
    }
  }

  if (args.includes('--json')) {
    console.log(
      JSON.stringify(
        {
          ...report,
          ...(ratchetMessage ? { ratchetMessage } : {}),
          ...(ratchetError ? { ratchetError } : {}),
        },
        null,
        2,
      ),
    )
  } else {
    console.log(formatFloorReport(report))
    if (ratchetMessage) {
      console.log(ratchetMessage)
    }
    if (ratchetError) {
      console.error(ratchetError)
    }
  }

  if (ratchetError || (args.includes('--check') && !report.ok)) {
    return 1
  }
  return 0
}

if (isMainModule(import.meta.url)) {
  process.exit(runFloorCli(process.argv.slice(2)))
}
