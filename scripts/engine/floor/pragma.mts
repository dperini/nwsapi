import { existsSync } from 'node:fs'
import path from 'node:path'
import { lexSourceLines, type LexedLine } from './lexer.mts'
import type { EngineSite } from './rules.mts'

export type FloorExcuseScope = 'line' | 'next' | 'start' | 'stop' | 'file'

export type FloorExcuseIssueKind =
  | 'unreasoned-excuse'
  | 'placeholder-reason'
  | 'unknown-rule'
  | 'broken-citation'
  | 'unused-excuse'
  | 'empty-excuse'
  | 'orphan-stop'
  | 'unclosed-start'
  | 'redundant-excuse'

export interface InvalidFloorExcuse {
  file: string
  line: number
  kind: FloorExcuseIssueKind
  message: string
}

export interface ParsedCanonPragma {
  readonly scope: FloorExcuseScope
  readonly codePrefix: string
  readonly ruleId: string
  readonly reason: string
  readonly malformedMessage?: string
}

export const DEFAULT_DRY_MIN_REASON_LEN = 12

export const DRY_PLACEHOLDER_REASON_RE =
  /^(?:todo|tbd|fixme|ignore|none|n\/a|xyz|placeholder|because)\b/iu

const REASON_REPO_PATH_RE =
  /(?:^|[\s(`'"])((?:lang|rust|blood|rattle|go|cpp|test|scripts|npm|wasm|docs|agents|bench|fuzz|data|\.config|\.pulk|packages|src)\/[A-Za-z0-9_@./-]+\.[A-Za-z0-9]+)/gu

const CANON_PRAGMA_RE =
  /^(.*?)(?:\/\/|\/\*|#)\s*canon(?::|\s+)\s*ignore(?:-(line|next|start|stop|file)|\s+(line|next|start|stop|file))?(?=$|[\s([\]:-])(?:\s*(?:\(([^)]*)\)|\[([^\]]*)\]))?(.*)$/u

const CANON_BAD_SCOPE_RE =
  /(?:\/\/|\/\*|#)\s*canon(?::|\s+)\s*ignore(?:-([A-Za-z0-9_]+)|([_A-Za-z0-9]+))/u

const CANON_RAW_HEAD_RE = /(?:\/\/|\/\*|#)\s*canon(?::|\s+)\s*ignore\b/u
const VALID_SCOPES = new Set(['line', 'next', 'start', 'stop', 'file'])
const DELIM_DELTA: Readonly<Record<string, number>> = {
  '(': 1,
  '[': 1,
  '{': 1,
  ')': -1,
  ']': -1,
  '}': -1,
}
const PAREN_BRACKET_DELTA: Readonly<Record<string, number>> = {
  '(': 1,
  '[': 1,
  ')': -1,
  ']': -1,
}
const NON_INITIALIZER_HEADER_RE =
  /^(?:if|else\s+if|for|while|loop|match|switch|(?:export\s+)?(?:default\s+)?(?:async\s+)?function|(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn|func)\b/u

export function cleanPragmaReason(rawTail: string): string {
  return rawTail
    .replace(/\*\/.*$/u, '')
    .replace(/^\s*(?:--|\/\/|:|-)\s*/u, '')
    .trim()
}

export function extractReasonRefs(reason: string): string[] {
  const refs = new Set<string>()
  for (const match of reason.matchAll(REASON_REPO_PATH_RE)) {
    const candidate = match[1]!.replace(/[.,;:]+$/u, '')
    if (!candidate.includes('*') && !candidate.includes('{')) {
      refs.add(candidate)
    }
  }
  return [...refs]
}

export function validateReason(
  file: string,
  line: number,
  ruleId: string,
  reason: string,
  minReasonLength = DEFAULT_DRY_MIN_REASON_LEN,
): InvalidFloorExcuse | null {
  const trimmed = reason.trim()
  if (trimmed.length < minReasonLength) {
    return {
      file,
      line,
      kind: 'unreasoned-excuse',
      message: `canon: ignore(${ruleId}) requires "-- <reason>" of at least ${minReasonLength} characters`,
    }
  }
  if (DRY_PLACEHOLDER_REASON_RE.test(trimmed)) {
    return {
      file,
      line,
      kind: 'placeholder-reason',
      message: `canon: ignore(${ruleId}) reason must explain the real constraint, not a placeholder ("${trimmed}")`,
    }
  }
  return null
}

export function validateReasonCitations(
  file: string,
  line: number,
  reason: string,
  citationRoots: readonly string[],
): InvalidFloorExcuse[] {
  if (citationRoots.length === 0) {
    return []
  }
  const issues: InvalidFloorExcuse[] = []
  for (const ref of extractReasonRefs(reason)) {
    if (!citationRoots.some(root => existsSync(path.resolve(root, ref)))) {
      issues.push({
        file,
        line,
        kind: 'broken-citation',
        message: `Cited repo path "${ref}" in canon ignore reason no longer exists`,
      })
    }
  }
  return issues
}

export function makeMalformedPragma(
  codePrefix: string,
  malformedMessage: string,
): ParsedCanonPragma {
  return {
    scope: 'next',
    codePrefix,
    ruleId: '',
    reason: '',
    malformedMessage,
  }
}

export function buildMatchedPragma(
  m: RegExpExecArray,
  codePrefix: string,
): ParsedCanonPragma {
  const rawTail = (m[6] ?? '').trimStart()
  if (
    m[4] === undefined &&
    m[5] === undefined &&
    (rawTail.startsWith('(') || rawTail.startsWith('['))
  ) {
    return makeMalformedPragma(
      codePrefix,
      `Malformed canon ignore directive: unclosed "${rawTail[0]}" in rule tag`,
    )
  }
  const effectivePrefix = (codePrefix || m[1]!).trim()
  const rawScope = (m[2] ?? m[3] ?? '') as FloorExcuseScope | ''
  const scope: FloorExcuseScope =
    rawScope || (effectivePrefix.length > 0 ? 'line' : 'next')
  const rawTag = (m[4] ?? m[5] ?? '').trim()
  const colonIdx = rawTag.indexOf(':')
  const ruleId = (colonIdx === -1 ? rawTag : rawTag.slice(0, colonIdx)).trim()
  return {
    scope,
    codePrefix: effectivePrefix,
    ruleId,
    reason: cleanPragmaReason(m[6] ?? ''),
  }
}

export function parseCanonPragmaComment(
  commentText: string,
  codePrefix: string,
): ParsedCanonPragma | null {
  if (commentText.includes('engine-floor-excuse')) {
    return makeMalformedPragma(
      codePrefix,
      'Legacy engine-floor-excuse directive is deprecated; use // canon: ignore-next(<rule>) -- <reason>',
    )
  }
  if (!commentText.includes('canon') || !commentText.includes('ignore')) {
    return null
  }
  const badScope = CANON_BAD_SCOPE_RE.exec(commentText)
  if (badScope && (!badScope[1] || !VALID_SCOPES.has(badScope[1]))) {
    const token = badScope[1] ? `ignore-${badScope[1]}` : `ignore${badScope[2]}`
    return makeMalformedPragma(
      codePrefix,
      `Malformed canon ignore scope "${token}"; expected ignore-{line,next,start,stop,file}(<rule>) -- <reason>`,
    )
  }
  const m = CANON_PRAGMA_RE.exec(commentText)
  if (!m) {
    return CANON_RAW_HEAD_RE.test(commentText)
      ? makeMalformedPragma(
          codePrefix,
          'Malformed canon ignore directive; expected // canon: ignore-next(<rule>) -- <reason>',
        )
      : null
  }
  return buildMatchedPragma(m, codePrefix)
}

export function countCodeDelimiterDelta(
  codeLine: string,
  table: Readonly<Record<string, number>> = DELIM_DELTA,
): { delta: number; hasAssign: boolean } {
  const info = lexSourceLines([codeLine], 'ts')[0]!
  const pb = info.parenBracketDelta ?? 0
  const includeBraces = table['{'] === 1
  return {
    delta: includeBraces ? pb + info.braceDelta : pb,
    hasAssign: Boolean(info.hasTopLevelAssign),
  }
}

export function getStatementLineDelta(
  codeLines: readonly string[],
  index: number,
  isInitializer: boolean,
  lexed?: readonly LexedLine[],
): number {
  const info = lexed?.[index]
  if (info && info.parenBracketDelta !== undefined) {
    return isInitializer
      ? info.parenBracketDelta + info.braceDelta
      : info.parenBracketDelta
  }
  const table = isInitializer ? DELIM_DELTA : PAREN_BRACKET_DELTA
  return countCodeDelimiterDelta((codeLines[index] ?? '').trim(), table).delta
}

export function collectNextCodeStatementLines(
  codeLines: readonly string[],
  afterIndex: number,
  lexed?: readonly LexedLine[],
): number[] {
  const startIdx = codeLines.findIndex(
    (c, j) => j > afterIndex && c.trim().length > 0,
  )
  if (startIdx < 0) {
    return []
  }
  const firstClean = codeLines[startIdx]!.trim()
  const hasAssign =
    lexed?.[startIdx]?.hasTopLevelAssign ??
    countCodeDelimiterDelta(firstClean, DELIM_DELTA).hasAssign
  const isInitializer = !NON_INITIALIZER_HEADER_RE.test(firstClean) && hasAssign
  let depth = getStatementLineDelta(codeLines, startIdx, isInitializer, lexed)
  const covered = [startIdx + 1]
  let idx = startIdx
  if (isInitializer && firstClean.endsWith('=') && depth <= 0) {
    const nextIdx = codeLines.findIndex(
      (c, k) => k > startIdx && c.trim().length > 0,
    )
    if (nextIdx >= 0) {
      covered.push(nextIdx + 1)
      idx = nextIdx
      depth += getStatementLineDelta(codeLines, nextIdx, isInitializer, lexed)
    }
  }
  for (
    let k = idx + 1;
    depth > 0 && k < Math.min(codeLines.length, idx + 512);
    k += 1
  ) {
    const seg = (codeLines[k] ?? '').trim()
    if (seg.length > 0) {
      covered.push(k + 1)
      depth += getStatementLineDelta(codeLines, k, isInitializer, lexed)
    }
  }
  return covered
}

export function collectCodeLinesBetween(
  codeLines: readonly string[],
  startLineInclusive: number,
  endLineInclusive: number,
  skipLine?: number,
): number[] {
  const out: number[] = []
  for (let ln = startLineInclusive; ln <= endLineInclusive; ln += 1) {
    if (ln !== skipLine && (codeLines[ln - 1] ?? '').trim().length > 0) {
      out.push(ln)
    }
  }
  return out
}

type TestMaskMode = 'prod' | 'pending-test' | 'in-test'

export function isSiteTestHeader(trimmed: string, site: EngineSite): boolean {
  if (site === 'rust' || site === 'rattle' || site === 'blood') {
    if (
      /^#\[cfg\((?:test\b|all\(test\b)/u.test(trimmed) ||
      /^#\[(?:\w+::)*test\s*(?:\([^)]*\))?\]/u.test(trimmed) ||
      /^mod\s+tests\s*\{/u.test(trimmed)
    ) {
      return true
    }
  }
  return site === 'blood' && /^test\s+(?:fn\b|")/u.test(trimmed)
}

export function stepTestMask(
  state: { mode: TestMaskMode; depth: number },
  info: LexedLine,
  trimmed: string,
  site: EngineSite,
): boolean {
  if (state.mode === 'in-test') {
    state.depth += info.braceDelta
    if (state.depth <= 0) {
      state.mode = 'prod'
      state.depth = 0
    }
    return false
  }
  if (state.mode === 'pending-test') {
    if (trimmed.startsWith('#[')) {
      return false
    }
    if (info.code.includes('{')) {
      state.mode = info.braceDelta > 0 ? 'in-test' : 'prod'
      state.depth = Math.max(0, info.braceDelta)
    } else if (trimmed.endsWith(';')) {
      state.mode = 'prod'
    }
    return false
  }
  if (isSiteTestHeader(trimmed, site)) {
    if (info.code.includes('{')) {
      state.mode = info.braceDelta > 0 ? 'in-test' : 'prod'
      state.depth = Math.max(0, info.braceDelta)
    } else {
      state.mode = 'pending-test'
      state.depth = 0
    }
    return false
  }
  return true
}

export function computeProductionLineMask(
  lines: readonly string[],
  site: EngineSite,
  lexed?: readonly LexedLine[],
): boolean[] {
  const lexedLines = lexed ?? lexSourceLines(lines, site)
  const mask = Array.from({ length: lines.length }, () => true)
  const state: { mode: TestMaskMode; depth: number } = {
    mode: 'prod',
    depth: 0,
  }
  for (let i = 0; i < lines.length; i += 1) {
    const info = lexedLines[i]!
    const trimmed = info.code.trim()
    if (trimmed.length === 0) {
      mask[i] = false
    } else if (site !== 'ts') {
      mask[i] = stepTestMask(state, info, trimmed, site)
    }
  }
  return mask
}
