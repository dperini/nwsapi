import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { EngineConstantsManifest } from '../constants/specs.mts'
import {
  matchExcuseForHit,
  parseFileExcuses,
} from './excuse.mts'
import type { FloorExcuse, InvalidFloorExcuse } from './excuse.mts'
import { FLOOR_RULES, FLOOR_RULE_IDS } from './rules.mts'
import type { EngineSite, FloorRule } from './rules.mts'

export interface FloorHit {
  ruleId: string
  site: EngineSite
  file: string
  line: number
  match: string
  snippet: string
  excuse: {
    line: number
    kind: 'line' | 'next' | 'block'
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

export interface FloorReport {
  roots: string[]
  sitesScanned: EngineSite[]
  filesScanned: number
  rules: RuleSummary[]
  totals: {
    shared: number
    rawHits: number
    excusedHits: number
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
  ok: boolean
}

const SKIP_DIRS = new Set([
  'target',
  'node_modules',
  '.git',
  'bazel-bin',
  'bazel-out',
  'tests',
  'test',
  'cover',
  'examples',
  'benches',
])

const SKIP_FILES = new Set([
  'conformance.rs',
  'gauntlet.rs',
  'dump.rs',
])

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
  if (norm.includes('/tests/') || norm.includes('/benches/')) {
    return true
  }
  return false
}

export function collectSourceFiles(
  baseDir: string,
  exts: readonly string[],
): string[] {
  const out: string[] = []
  if (!existsSync(baseDir)) {
    return out
  }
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
  out.sort()
  return out
}

export interface LexedLine {
  code: string
  braceDelta: number
  trailingComment: string | null
}

export function isIdentChar(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95
  )
}

export function tryMatchRustRawStringStart(
  line: string,
  i: number,
): { endIdx: number; hashes: number } | null {
  const prev = i > 0 ? line[i - 1] : undefined
  if (isIdentChar(prev)) {
    return null
  }
  let pos = i
  if ((line[pos] === 'b' || line[pos] === 'c') && line[pos + 1] === 'r') {
    pos += 2
  } else if (line[pos] === 'r') {
    pos += 1
  } else {
    return null
  }
  let hashes = 0
  while (line[pos] === '#') {
    hashes += 1
    pos += 1
  }
  if (line[pos] === '"') {
    return { endIdx: pos, hashes }
  }
  return null
}

export function skipNonTsCharLiteral(line: string, i: number): number | null {
  if (line[i + 1] === '\\') {
    if (line[i + 2] === 'u' && line[i + 3] === '{') {
      const close = line.indexOf("'", i + 4)
      if (close > i) {
        return close
      }
    } else if (line[i + 2] === 'x' && line[i + 5] === "'") {
      return i + 5
    } else if (line[i + 3] === "'") {
      return i + 3
    }
    return null
  }
  if (line[i + 2] === "'") {
    return i + 2
  }
  return null
}

export function lexSourceLines(
  lines: readonly string[],
  site: EngineSite,
): LexedLine[] {
  const out: LexedLine[] = new Array(lines.length)
  const allowSingleStrings = site === 'ts'
  const allowNestedBlockComments = site === 'rust' || site === 'rattle'
  const allowRawStrings = site === 'rust' || site === 'rattle'

  let blockCommentDepth = 0
  let rawStringHashes: number | null = null

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!
    let code = ''
    let braceDelta = 0
    let trailingComment: string | null = null
    let inSingle = false
    let inDouble = false
    let inBacktick = false
    let escaped = false

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!

      if (blockCommentDepth > 0) {
        if (allowNestedBlockComments && ch === '/' && line[i + 1] === '*') {
          blockCommentDepth += 1
          i += 1
        } else if (ch === '*' && line[i + 1] === '/') {
          blockCommentDepth -= 1
          i += 1
        }
        continue
      }

      if (rawStringHashes !== null) {
        code += ch
        if (ch === '"') {
          let ok = true
          for (let h = 1; h <= rawStringHashes; h += 1) {
            if (line[i + h] !== '#') {
              ok = false
              break
            }
          }
          if (ok) {
            for (let h = 1; h <= rawStringHashes; h += 1) {
              code += '#'
            }
            i += rawStringHashes
            rawStringHashes = null
          }
        }
        continue
      }

      if (escaped) {
        code += ch
        escaped = false
        continue
      }

      if (inSingle || inDouble || inBacktick) {
        code += ch
        if (ch === '\\') {
          escaped = true
        } else if (inSingle && ch === "'") {
          inSingle = false
        } else if (inDouble && ch === '"') {
          inDouble = false
        } else if (inBacktick && ch === '`') {
          inBacktick = false
        }
        continue
      }

      if (ch === '/' && line[i + 1] === '/') {
        trailingComment = line.slice(i)
        break
      }

      if (ch === '/' && line[i + 1] === '*') {
        blockCommentDepth = 1
        code += ' '
        i += 1
        continue
      }

      if (allowRawStrings && (ch === 'r' || ch === 'b' || ch === 'c')) {
        const rawStart = tryMatchRustRawStringStart(line, i)
        if (rawStart) {
          code += line.slice(i, rawStart.endIdx + 1)
          i = rawStart.endIdx
          rawStringHashes = rawStart.hashes
          continue
        }
      }

      if (ch === '"') {
        inDouble = true
        code += ch
        continue
      }

      if (ch === "'") {
        if (allowSingleStrings) {
          inSingle = true
          code += ch
        } else {
          const charEnd = skipNonTsCharLiteral(line, i)
          if (charEnd !== null) {
            code += line.slice(i, charEnd + 1)
            i = charEnd
          } else {
            code += ch
          }
        }
        continue
      }

      if (allowSingleStrings && ch === '`') {
        inBacktick = true
        code += ch
        continue
      }

      if (ch === '{') {
        braceDelta += 1
      } else if (ch === '}') {
        braceDelta -= 1
      }
      code += ch
    }

    out[lineIdx] = { code, braceDelta, trailingComment }
  }

  return out
}

export function stripLineComment(
  line: string,
  site: EngineSite = 'ts',
): string {
  return lexSourceLines([line], site)[0]!.code
}

export function countBraces(code: string, site: EngineSite = 'rust'): number {
  return lexSourceLines([code], site)[0]!.braceDelta
}

export function computeProductionLineMask(
  lines: readonly string[],
  site: EngineSite,
  lexed?: readonly LexedLine[],
): boolean[] {
  const lexedLines = lexed ?? lexSourceLines(lines, site)
  const mask = new Array<boolean>(lines.length).fill(true)
  let pendingTestItem = false
  let inTestBlock = false
  let testBraceDepth = 0

  for (let i = 0; i < lines.length; i += 1) {
    const info = lexedLines[i]!
    const trimmed = info.code.trim()

    if (trimmed.length === 0) {
      mask[i] = false
      continue
    }

    if (site === 'rust' || site === 'rattle') {
      if (inTestBlock) {
        mask[i] = false
        testBraceDepth += info.braceDelta
        if (testBraceDepth <= 0) {
          inTestBlock = false
          testBraceDepth = 0
        }
        continue
      }
      if (
        /^#\[cfg\((?:test\b|all\(test\b)/.test(trimmed) ||
        /^mod\s+tests\s*\{/.test(trimmed)
      ) {
        mask[i] = false
        if (info.code.includes('{')) {
          pendingTestItem = false
          if (info.braceDelta > 0) {
            inTestBlock = true
            testBraceDepth = info.braceDelta
          }
        } else {
          pendingTestItem = true
        }
        continue
      }
      if (pendingTestItem) {
        mask[i] = false
        if (trimmed.startsWith('#[')) {
          continue
        }
        if (info.code.includes('{')) {
          pendingTestItem = false
          if (info.braceDelta > 0) {
            inTestBlock = true
            testBraceDepth = info.braceDelta
          }
        } else if (trimmed.endsWith(';')) {
          pendingTestItem = false
        }
        continue
      }
    }

    if (site === 'blood') {
      if (inTestBlock) {
        mask[i] = false
        testBraceDepth += info.braceDelta
        if (testBraceDepth <= 0) {
          inTestBlock = false
          testBraceDepth = 0
        }
        continue
      }
      if (/^test\s+fn\b/.test(trimmed)) {
        mask[i] = false
        if (info.code.includes('{')) {
          if (info.braceDelta > 0) {
            inTestBlock = true
            testBraceDepth = info.braceDelta
          }
        } else {
          pendingTestItem = true
        }
        continue
      }
      if (pendingTestItem) {
        mask[i] = false
        if (info.code.includes('{')) {
          pendingTestItem = false
          if (info.braceDelta > 0) {
            inTestBlock = true
            testBraceDepth = info.braceDelta
          }
        }
        continue
      }
    }
  }
  return mask
}

export function scanFileForFloor(
  absPath: string,
  displayRelPath: string,
  site: EngineSite,
  rules: readonly FloorRule[] = FLOOR_RULES,
): {
  hits: FloorHit[]
  excuses: FloorExcuse[]
  invalidExcuses: InvalidFloorExcuse[]
} {
  const src = readFileSync(absPath, 'utf8')
  const lines = src.split('\n')
  const lexed = lexSourceLines(lines, site)
  const parsed = parseFileExcuses(
    displayRelPath,
    lines,
    FLOOR_RULE_IDS,
    lexed.map(l => l.trailingComment),
  )
  const prodMask = computeProductionLineMask(lines, site, lexed)
  const hits: FloorHit[] = []

  const activeRules = rules.filter(r => r.sites.includes(site))

  for (let i = 0; i < lines.length; i += 1) {
    if (!prodMask[i]) {
      continue
    }
    const raw = lines[i]!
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
        snippet: raw.trim().slice(0, 120),
        excuse: excuse
          ? {
              line: excuse.line,
              kind: excuse.kind,
              reason: excuse.reason,
            }
          : null,
      })
    }
  }

  return {
    hits,
    excuses: parsed.excuses,
    invalidExcuses: parsed.invalid,
  }
}

const SITE_DIRS: ReadonlyArray<{
  site: EngineSite
  subdir: string
  exts: readonly string[]
}> = [
  { site: 'rust', subdir: 'rust', exts: ['.rs'] },
  { site: 'blood', subdir: 'blood', exts: ['.blood'] },
  { site: 'rattle', subdir: 'rattle', exts: ['.rt'] },
  { site: 'ts', subdir: 'src', exts: ['.mts', '.ts'] },
]

export function scanEngineFloor(
  roots: readonly string[],
  manifest: EngineConstantsManifest,
): FloorReport {
  const sitesScanned = new Set<EngineSite>()
  const allHits: FloorHit[] = []
  const allExcuses: FloorExcuse[] = []
  const allInvalid: InvalidFloorExcuse[] = []
  let filesScanned = 0

  for (const rawEntry of roots) {
    const colonIdx = rawEntry.indexOf(':')
    const explicitSite =
      colonIdx > 0 &&
      ['rust', 'blood', 'rattle', 'ts'].includes(rawEntry.slice(0, colonIdx))
        ? (rawEntry.slice(0, colonIdx) as EngineSite)
        : null
    const root = explicitSite ? rawEntry.slice(colonIdx + 1) : rawEntry

    for (const spec of SITE_DIRS) {
      if (explicitSite && spec.site !== explicitSite) {
        continue
      }
      if (sitesScanned.has(spec.site)) {
        continue
      }
      const siteRoot = path.join(root, spec.subdir)
      if (!existsSync(siteRoot)) {
        continue
      }
      sitesScanned.add(spec.site)
      const files = collectSourceFiles(siteRoot, spec.exts)
      for (const abs of files) {
        filesScanned += 1
        const rel = `${spec.subdir}/${path.relative(siteRoot, abs).replaceAll('\\', '/')}`
        const res = scanFileForFloor(abs, rel, spec.site)
        allHits.push(...res.hits)
        allExcuses.push(...res.excuses)
        allInvalid.push(...res.invalidExcuses)
      }
    }
  }

  const staleExcuses = allExcuses.filter(ex => ex.usedCount === 0)

  const ruleSummaries: RuleSummary[] = FLOOR_RULES.map(rule => {
    const shared = rule.sharedCount(manifest)
    const ruleHits = allHits.filter(h => h.ruleId === rule.id)
    const excusedHits = ruleHits.filter(h => h.excuse !== null).length
    const unexcusedHits = ruleHits.length - excusedHits
    const denom = shared + unexcusedHits
    const floorPct =
      denom === 0 ? 100 : Math.round((shared / denom) * 1000) / 10
    return {
      ruleId: rule.id,
      name: rule.name,
      shared,
      rawHits: ruleHits.length,
      excusedHits,
      unexcusedHits,
      floorPct,
      atFloor: unexcusedHits === 0,
    }
  })

  const totalShared = ruleSummaries.reduce((a, r) => a + r.shared, 0)
  const totalRaw = ruleSummaries.reduce((a, r) => a + r.rawHits, 0)
  const totalExcused = ruleSummaries.reduce((a, r) => a + r.excusedHits, 0)
  const totalUnexcused = ruleSummaries.reduce((a, r) => a + r.unexcusedHits, 0)
  const totalDenom = totalShared + totalUnexcused
  const totalFloorPct =
    totalDenom === 0 ? 100 : Math.round((totalShared / totalDenom) * 1000) / 10

  const ok =
    totalUnexcused === 0 &&
    allInvalid.length === 0 &&
    staleExcuses.length === 0

  return {
    roots: [...roots],
    sitesScanned: [...sitesScanned],
    filesScanned,
    rules: ruleSummaries,
    totals: {
      shared: totalShared,
      rawHits: totalRaw,
      excusedHits: totalExcused,
      unexcusedHits: totalUnexcused,
      floorPct: totalFloorPct,
      activeExcuses: allExcuses.length - staleExcuses.length,
      invalidExcuses: allInvalid.length,
      staleExcuses: staleExcuses.length,
    },
    hits: allHits,
    excuses: allExcuses,
    invalidExcuses: allInvalid,
    staleExcuses,
    ok,
  }
}
