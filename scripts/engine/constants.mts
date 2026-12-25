import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  loadEngineConstants,
  syncEngineConstants,
} from './constants/sync.mts'
import { parseRootsArg } from './floor.mts'
import { formatFloorReport } from './floor/report.mts'
import { scanEngineFloor } from './floor/scan.mts'

export {
  collectTargets,
  loadEngineConstants,
  syncEngineConstants,
} from './constants/sync.mts'
export type {
  ConstantTarget,
  EngineConstantsManifest,
  PresetSelectorEntry,
} from './constants/sync.mts'
export { formatFloorReport, scanEngineFloor } from './floor.mts'

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: node scripts/engine/constants.mts [--check | --write | --floor | --floor-check] [--json] [--roots <dirs>]\n\n' +
        'Syncs or verifies cross-language engine constants from .config/repo/engine-constants.json,\n' +
        'or runs DRY/sharing floor detection with inline excuse directive validation.',
    )
    process.exit(0)
  }
  if (args.includes('--floor') || args.includes('--floor-check')) {
    const roots = parseRootsArg(args)
    const firstRoot = (roots[0] ?? REPO_ROOT).replace(
      /^(?:rust|blood|rattle|ts):/,
      '',
    )
    const manifest = loadEngineConstants(firstRoot)
    const report = scanEngineFloor(roots, manifest)
    if (args.includes('--json')) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(formatFloorReport(report))
    }
    if (args.includes('--floor-check') && !report.ok) {
      process.exit(1)
    }
    process.exit(0)
  }
  const write = args.includes('--write')
  const res = syncEngineConstants(REPO_ROOT, write)
  if (write) {
    console.log(
      res.written.length > 0
        ? `[engine:constants] wrote ${res.written.join(', ')}`
        : '[engine:constants] already up to date',
    )
    if (!res.ok) {
      console.error(
        `[engine:constants] invariant drift remains in: ${res.drifted.join(', ')}`,
      )
      process.exit(1)
    }
    process.exit(0)
  }
  if (!res.ok) {
    console.error(
      `[engine:constants] drift detected in: ${res.drifted.join(', ')}\nRun: node scripts/run.mts scripts/engine/constants.mts --write`,
    )
    process.exit(1)
  }
  console.log(
    '[engine:constants] ok (matches .config/repo/engine-constants.json)',
  )
}
