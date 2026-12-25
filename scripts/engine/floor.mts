import { loadEngineConstants } from './constants/sync.mts'
import { formatFloorReport } from './floor/report.mts'
import { scanEngineFloor } from './floor/scan.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'

export { parseFileExcuses } from './floor/excuse.mts'
export type {
  FloorExcuse,
  InvalidFloorExcuse,
  ParsedFileExcuses,
} from './floor/excuse.mts'
export { formatFloorReport } from './floor/report.mts'
export { FLOOR_RULES, FLOOR_RULE_IDS } from './floor/rules.mts'
export type { EngineSite, FloorRule } from './floor/rules.mts'
export { scanEngineFloor, scanFileForFloor } from './floor/scan.mts'
export type { FloorHit, FloorReport, RuleSummary } from './floor/scan.mts'

export function parseRootsArg(args: readonly string[]): string[] {
  const rootsIdx = args.indexOf('--roots')
  if (rootsIdx >= 0 && args[rootsIdx + 1]) {
    return args[rootsIdx + 1]!
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  }
  return [REPO_ROOT]
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: node scripts/engine/floor.mts [--check] [--json] [--roots <dir1,dir2,...>]\n\n' +
        'Audits cross-engine DRY & shared-constant floor compliance with inline excuse directive validation.\n\n' +
        'Excuse directive syntax (all 4 languages):\n' +
        '  // engine-floor-excuse(<rule-id>): <reason>\n' +
        '  // engine-floor-excuse-next(<rule-id>): <reason>\n' +
        '  // engine-floor-excuse-start(<rule-id>): <reason> ... // engine-floor-excuse-end(<rule-id>)\n',
    )
    process.exit(0)
  }
  const roots = parseRootsArg(args)
  const firstRoot = (roots[0] ?? REPO_ROOT).replace(/^(?:rust|blood|rattle|ts):/, '')
  const manifest = loadEngineConstants(firstRoot)
  const report = scanEngineFloor(roots, manifest)
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatFloorReport(report))
  }
  if (args.includes('--check') && !report.ok) {
    process.exit(1)
  }
}
