import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'
import {
  checkCrossRowConsistency,
  checkFeatureParity,
  checkFileFork,
  checkLangParity,
  checkSpecConformance,
  checkVersionPin,
} from './checks.mts'
import { loadManifestTree, resolveManifestRoot } from './manifest.mts'
import { emitHuman, summarize } from './report.mts'
import type { LockstepManifest, Report, Row } from './types.mts'

export interface LockstepRunOptions {
  rootDir?: string | undefined
  manifestPath?: string | undefined
  id?: string | undefined
  site?: string | undefined
  json?: boolean | undefined
}

export function evaluateRows(
  rowsWithArea: ReadonlyArray<{ row: Row; area: string }>,
  merged: LockstepManifest,
  rootDir: string,
  activeSite?: string,
): Report[] {
  const reports: Report[] = []
  for (const { row, area } of rowsWithArea) {
    switch (row.kind) {
      case 'file-fork':
        reports.push(checkFileFork(row, merged, area, rootDir))
        break
      case 'version-pin':
        reports.push(checkVersionPin(row, merged, area))
        break
      case 'feature-parity':
        reports.push(checkFeatureParity(row, merged, area, rootDir))
        break
      case 'spec-conformance':
        reports.push(checkSpecConformance(row, merged, area, rootDir))
        break
      case 'lang-parity':
        reports.push(checkLangParity(row, merged, area, rootDir, activeSite))
        break
    }
  }
  return reports
}

export function runLockstep(opts: LockstepRunOptions = {}): {
  exitCode: number
  reports: Report[]
  summaries: ReturnType<typeof summarize>
  crossRowErrors: string[]
} {
  const rootDir = opts.rootDir ?? REPO_ROOT
  const manifestPath = opts.manifestPath
    ? path.resolve(rootDir, opts.manifestPath)
    : resolveManifestRoot(rootDir)

  const { areas, merged } = loadManifestTree(manifestPath)
  const rowsWithArea: Array<{ row: Row; area: string }> = []
  for (const { area, manifest } of areas) {
    for (const row of manifest.rows) {
      rowsWithArea.push({ row, area })
    }
  }

  const crossRowErrors = checkCrossRowConsistency(rowsWithArea, merged)
  if (crossRowErrors.length > 0) {
    return { exitCode: 1, reports: [], summaries: [], crossRowErrors }
  }

  const selected = opts.id
    ? rowsWithArea.filter(({ row }) => row.id === opts.id)
    : rowsWithArea
  const reports = evaluateRows(selected, merged, rootDir, opts.site)
  const summaries = summarize(reports)

  const anyError = reports.some(r => r.severity === 'error')
  const anyDrift = reports.some(r => r.severity === 'drift')
  const exitCode = anyError ? 1 : anyDrift ? 2 : 0
  return { exitCode, reports, summaries, crossRowErrors: [] }
}

export function main(argv = process.argv.slice(2)): number {
  const json = argv.includes('--json') || argv.includes('--format=json')
  const idIdx = argv.indexOf('--id')
  const id = idIdx >= 0 ? argv[idIdx + 1] : undefined
  const siteIdx = argv.indexOf('--site')
  const site = siteIdx >= 0 ? argv[siteIdx + 1] : undefined
  const manIdx = argv.indexOf('--manifest')
  const manifestPath = manIdx >= 0 ? argv[manIdx + 1] : undefined

  const res = runLockstep({ id, site, manifestPath, json })
  if (res.crossRowErrors.length > 0) {
    if (json) {
      console.log(
        JSON.stringify(
          { ok: false, crossRowErrors: res.crossRowErrors },
          null,
          2,
        ),
      )
    } else {
      for (const err of res.crossRowErrors) {
        console.error(err)
      }
    }
    return 1
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: res.exitCode === 0,
          summaries: res.summaries,
          reports: res.reports,
        },
        null,
        2,
      ),
    )
    return res.exitCode
  }

  return emitHuman(res.reports, res.summaries)
}
