import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { EngineConstantsManifest } from '../constants/specs.mts'
import * as budgetMod from './budget.mts'
import type { DryBudgetCheck } from './budget.mts'
import {
  matchExcuseForHit,
  parseFileExcuses,
  type FloorExcuse,
  type FloorExcuseScope,
  type InvalidFloorExcuse,
} from './excuse.mts'
import { lexSourceLines } from './lexer.mts'
import { computeProductionLineMask } from './pragma.mts'
import {
  FLOOR_RULES,
  FLOOR_RULE_IDS,
  type EngineSite,
  type FloorRule,
} from './rules.mts'

export * from './budget.mts'
export * from './lexer.mts'
export { computeProductionLineMask } from './pragma.mts'

export interface FloorHit {
  ruleId: string
  site: EngineSite
  file: string
  line: number
  match: string
  snippet: string
  excuse: {
    line: number
    kind: 'line' | 'next' | 'block' | 'file'
    scope: Exclude<FloorExcuseScope, 'stop'>
    reason: string
  } | null
}

export interface RuleSummary {
  ruleId: string
  name: string
  shared: number
  rawHits: number
  excusedHits: number
  unexcusedHits: number
  floorPct: number
  atFloor: boolean
}

export interface SiteSummary {
  site: EngineSite
  filesScanned: number
  rulesApplicable: number
  shared: number
  rawHits: number
  excusedHits: number
  unexcusedHits: number
  activeExcuses: number
  excusedLines: number
  invalidExcuses: number
  staleExcuses: number
  floorPct: number
  atFloor: boolean
}

export interface FloorReport {
  roots: string[]
  sitesScanned: EngineSite[]
  filesScanned: number
  rules: RuleSummary[]
  sites: SiteSummary[]
  totals: {
    shared: number
    rawHits: number
    excusedHits: number
    excusedLines: number
    unexcusedHits: number
    floorPct: number
    activeExcuses: number
    invalidExcuses: number
    staleExcuses: number
  }
  hits: FloorHit[]
  excuses: FloorExcuse[]
  invalidExcuses: InvalidFloorExcuse[]
  staleExcuses: FloorExcuse[]
  budgetCheck?: DryBudgetCheck
  floorBreakerHint?: string
  ok: boolean
}

export interface ScanEngineFloorOptions {
  readonly budgetPath?: string | null
}

const SKIP_DIRS = new Set(
  'target,node_modules,.git,.blood,bazel-bin,bazel-out,tests,test,cover,examples,benches'.split(
    ',',
  ),
)

const SKIP_FILES = new Set(['conformance.rs', 'gauntlet.rs', 'dump.rs'])

export function isGeneratedOrTestFile(relPath: string, name: string): boolean {
  if (
    name.includes('engine_constants') ||
    name.includes('.generated.') ||
    name.endsWith('_test.rs') ||
    name.endsWith('tests.rs') ||
    name.endsWith('.test.mts') ||
    name.endsWith('.test.ts') ||
    SKIP_FILES.has(name)
  ) {
    return true
  }
  const norm = relPath.replaceAll('\\', '/')
  return norm.includes('/tests/') || norm.includes('/benches/')
}

export function collectSourceFiles(
  baseDir: string,
  exts: readonly string[],
): string[] {
  if (!existsSync(baseDir)) {
    return []
  }
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(abs)
        }
      } else if (exts.some(ext => entry.name.endsWith(ext))) {
        const rel = path.relative(baseDir, abs)
        if (!isGeneratedOrTestFile(rel, entry.name)) {
          out.push(abs)
        }
      }
    }
  }
  walk(baseDir)
  return out.toSorted()
}

export function scanFileForFloor(
  absPath: string,
  displayRelPath: string,
  site: EngineSite,
  rules: readonly FloorRule[] = FLOOR_RULES,
  citationRoots: readonly string[] = [],
): {
  hits: FloorHit[]
  excuses: FloorExcuse[]
  invalidExcuses: InvalidFloorExcuse[]
} {
  const src = readFileSync(absPath, 'utf8')
  const lines = src.split(/\r?\n/)
  const lexed = lexSourceLines(lines, site)
  const parsed = parseFileExcuses(
    displayRelPath,
    lines,
    FLOOR_RULE_IDS,
    lexed.map(l => l.trailingComment),
    lexed.map(l => l.code),
    {
      pragmaComments: lexed.map(l => l.pragmaComments),
      citationRoots,
      lexed,
    },
  )
  const prodMask = computeProductionLineMask(lines, site, lexed)
  const hits: FloorHit[] = []
  const activeRules = rules.filter(r => r.sites.includes(site))

  for (let i = 0; i < lines.length; i += 1) {
    if (!prodMask[i]) {
      continue
    }
    const code = lexed[i]!.code.trim()
    if (code.length === 0) {
      continue
    }
    const lineNo = i + 1
    for (const rule of activeRules) {
      const matched = rule.matchLine(code, displayRelPath, site)
      if (matched === null) {
        continue
      }
      const excuse = matchExcuseForHit(parsed.excuses, rule.id, lineNo)
      hits.push({
        ruleId: rule.id,
        site,
        file: displayRelPath,
        line: lineNo,
        match: matched,
        snippet: lines[i]!.trim().slice(0, 120),
        excuse: excuse
          ? {
              line: excuse.line,
              kind: excuse.kind,
              scope: excuse.scope,
              reason: excuse.reason,
            }
          : null,
      })
    }
  }

  return { hits, excuses: parsed.excuses, invalidExcuses: parsed.invalid }
}

const SITE_ALIASES: Readonly<Record<string, EngineSite>> = {
  rust: 'rust',
  rs: 'rust',
  blood: 'blood',
  rattle: 'rattle',
  rt: 'rattle',
  ts: 'ts',
  js_ts: 'ts',
}

export const SITE_DIRS: ReadonlyArray<{
  site: EngineSite
  subdir: string
  exts: readonly string[]
}> = [
  { site: 'rust', subdir: 'rust', exts: ['.rs'] },
  { site: 'blood', subdir: 'blood', exts: ['.blood'] },
  { site: 'rattle', subdir: 'rattle', exts: ['.rt'] },
  { site: 'ts', subdir: 'src', exts: ['.mts', '.ts'] },
]

export function parseSiteRootEntry(rawEntry: string): {
  explicitSite: EngineSite | null
  root: string
} {
  const colonIdx = rawEntry.indexOf(':')
  const mapped =
    colonIdx > 1 ? SITE_ALIASES[rawEntry.slice(0, colonIdx)] : undefined
  return mapped
    ? { explicitSite: mapped, root: rawEntry.slice(colonIdx + 1) }
    : { explicitSite: null, root: rawEntry }
}

export function countDistinctExcusedLines(
  excuses: readonly FloorExcuse[],
): number {
  const seen = new Set<string>()
  for (const ex of excuses) {
    if (ex.usedCount > 0) {
      for (const ln of ex.excusedLines) {
        seen.add(`${ex.file}:${ln}`)
      }
    }
  }
  return seen.size
}

export function computeFloorPct(shared: number, unexcused: number): number {
  const denom = shared + unexcused
  return denom === 0 ? 100 : Math.round((shared / denom) * 1000) / 10
}

export function buildSiteSummaries(
  sitesScanned: readonly EngineSite[],
  siteFileCounts: ReadonlyMap<EngineSite, number>,
  fileSiteMap: ReadonlyMap<string, EngineSite>,
  manifest: EngineConstantsManifest,
  allHits: readonly FloorHit[],
  allExcuses: readonly FloorExcuse[],
  allInvalid: readonly InvalidFloorExcuse[],
): SiteSummary[] {
  return sitesScanned.map(site => {
    const applicable = FLOOR_RULES.filter(r => r.sites.includes(site))
    const shared = applicable.reduce(
      (a, r) =>
        a +
        (r.siteSharedCount
          ? r.siteSharedCount(manifest, site)
          : r.sharedCount(manifest)),
      0,
    )
    const siteHits = allHits.filter(h => h.site === site)
    const excusedHits = siteHits.filter(h => h.excuse !== null).length
    const unexcusedHits = siteHits.length - excusedHits
    const siteExcuses = allExcuses.filter(
      ex => fileSiteMap.get(ex.file) === site,
    )
    const siteStale = siteExcuses.filter(ex => ex.usedCount === 0).length
    const siteInvalid = allInvalid.filter(
      inv => fileSiteMap.get(inv.file) === site,
    ).length
    return {
      site,
      filesScanned: siteFileCounts.get(site) ?? 0,
      rulesApplicable: applicable.length,
      shared,
      rawHits: siteHits.length,
      excusedHits,
      unexcusedHits,
      activeExcuses: siteExcuses.length - siteStale,
      excusedLines: countDistinctExcusedLines(siteExcuses),
      invalidExcuses: siteInvalid,
      staleExcuses: siteStale,
      floorPct: computeFloorPct(shared, unexcusedHits),
      atFloor: unexcusedHits === 0 && siteInvalid === 0 && siteStale === 0,
    }
  })
}

export function buildRuleSummaries(
  manifest: EngineConstantsManifest,
  allHits: readonly FloorHit[],
): RuleSummary[] {
  return FLOOR_RULES.map(rule => {
    const shared = rule.sharedCount(manifest)
    const ruleHits = allHits.filter(h => h.ruleId === rule.id)
    const excusedHits = ruleHits.filter(h => h.excuse !== null).length
    const unexcusedHits = ruleHits.length - excusedHits
    return {
      ruleId: rule.id,
      name: rule.name,
      shared,
      rawHits: ruleHits.length,
      excusedHits,
      unexcusedHits,
      floorPct: computeFloorPct(shared, unexcusedHits),
      atFloor: unexcusedHits === 0,
    }
  })
}

export function isDedicatedTsWorktreeRoot(root: string): boolean {
  return (
    existsSync(path.join(root, 'src')) &&
    !existsSync(path.join(root, 'rust')) &&
    !existsSync(path.join(root, 'blood')) &&
    !existsSync(path.join(root, 'rattle'))
  )
}

export function selectRootForSite(
  spec: (typeof SITE_DIRS)[number],
  parsedRoots: ReadonlyArray<{ explicitSite: EngineSite | null; root: string }>,
): string | null {
  for (const entry of parsedRoots) {
    if (
      entry.explicitSite === spec.site &&
      existsSync(path.join(entry.root, spec.subdir))
    ) {
      return entry.root
    }
  }
  const unprefixedMatches = parsedRoots.filter(
    entry =>
      entry.explicitSite === null &&
      existsSync(path.join(entry.root, spec.subdir)),
  )
  if (spec.site === 'ts' && parsedRoots.length > 1) {
    const dedicated = unprefixedMatches.find(e =>
      isDedicatedTsWorktreeRoot(e.root),
    )
    if (dedicated) {
      return dedicated.root
    }
  }
  return unprefixedMatches[0]?.root ?? null
}

export function collectWorktreeFloorData(roots: readonly string[]) {
  const parsedRoots = roots.map(parseSiteRootEntry)
  const citationRoots = [...new Set(parsedRoots.map(p => path.resolve(p.root)))]
  const sitesScanned: EngineSite[] = []
  const siteFileCounts = new Map<EngineSite, number>()
  const fileSiteMap = new Map<string, EngineSite>()
  const allHits: FloorHit[] = []
  const allExcuses: FloorExcuse[] = []
  const allInvalid: InvalidFloorExcuse[] = []
  let filesScanned = 0

  for (const spec of SITE_DIRS) {
    const chosenRoot = selectRootForSite(spec, parsedRoots)
    if (!chosenRoot) {
      continue
    }
    const siteRoot = path.join(chosenRoot, spec.subdir)
    sitesScanned.push(spec.site)
    const files = collectSourceFiles(siteRoot, spec.exts)
    siteFileCounts.set(spec.site, files.length)
    for (const abs of files) {
      filesScanned += 1
      const rel = `${spec.subdir}/${path.relative(siteRoot, abs).replaceAll('\\', '/')}`
      fileSiteMap.set(rel, spec.site)
      const res = scanFileForFloor(
        abs,
        rel,
        spec.site,
        FLOOR_RULES,
        citationRoots,
      )
      allHits.push(...res.hits)
      allExcuses.push(...res.excuses)
      allInvalid.push(...res.invalidExcuses)
    }
  }

  return {
    primaryRoot: parsedRoots[0]?.root ?? process.cwd(),
    sitesScanned,
    siteFileCounts,
    fileSiteMap,
    filesScanned,
    allHits,
    allExcuses,
    allInvalid,
  }
}

export function scanEngineFloor(
  roots: readonly string[],
  manifest: EngineConstantsManifest,
  options: ScanEngineFloorOptions = {},
): FloorReport {
  const data = collectWorktreeFloorData(roots)
  const staleExcuses = data.allExcuses.filter(ex => ex.usedCount === 0)
  const sites = buildSiteSummaries(
    data.sitesScanned,
    data.siteFileCounts,
    data.fileSiteMap,
    manifest,
    data.allHits,
    data.allExcuses,
    data.allInvalid,
  )
  const rules = buildRuleSummaries(manifest, data.allHits)
  const totalShared = rules.reduce((a, r) => a + r.shared, 0)
  const totalRaw = rules.reduce((a, r) => a + r.rawHits, 0)
  const totalExcused = rules.reduce((a, r) => a + r.excusedHits, 0)
  const totalUnexcused = rules.reduce((a, r) => a + r.unexcusedHits, 0)
  const activeExcuses = data.allExcuses.length - staleExcuses.length
  const excusedLines = countDistinctExcusedLines(data.allExcuses)

  const budgetCheck =
    options.budgetPath === null
      ? undefined
      : budgetMod.evaluateEngineDryBudget(
          data.primaryRoot,
          {
            sitesScanned: data.sitesScanned,
            activeExcuses,
            excusedHits: totalExcused,
            excusedLines,
            unexcusedHits: totalUnexcused,
          },
          options.budgetPath ?? budgetMod.DEFAULT_DRY_BUDGET_REL,
        )

  const excusesClean =
    totalUnexcused === 0 &&
    data.allInvalid.length === 0 &&
    staleExcuses.length === 0
  const ok = excusesClean && (budgetCheck?.violations.length ?? 0) === 0
  const floorBreakerHint =
    ok && budgetCheck?.canRatchet
      ? `Floor breaker! DRY excuses dropped below ${budgetCheck.budgetPath}. Run: node scripts/run.mts scripts/engine/floor.mts --ratchet`
      : undefined

  return {
    roots: [...roots],
    sitesScanned: data.sitesScanned,
    filesScanned: data.filesScanned,
    rules,
    sites,
    totals: {
      shared: totalShared,
      rawHits: totalRaw,
      excusedHits: totalExcused,
      excusedLines,
      unexcusedHits: totalUnexcused,
      floorPct: computeFloorPct(totalShared, totalUnexcused),
      activeExcuses,
      invalidExcuses: data.allInvalid.length,
      staleExcuses: staleExcuses.length,
    },
    hits: data.allHits,
    excuses: data.allExcuses,
    invalidExcuses: data.allInvalid,
    staleExcuses,
    ...(budgetCheck ? { budgetCheck } : {}),
    ...(floorBreakerHint ? { floorBreakerHint } : {}),
    ok,
  }
}
