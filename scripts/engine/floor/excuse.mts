import { lexSourceLines, type LexedLine } from './lexer.mts'
import {
  DEFAULT_DRY_MIN_REASON_LEN,
  collectCodeLinesBetween,
  collectNextCodeStatementLines,
  parseCanonPragmaComment,
  validateReason,
  validateReasonCitations,
  type FloorExcuseScope,
  type InvalidFloorExcuse,
  type ParsedCanonPragma,
} from './pragma.mts'
import type { EngineSite } from './rules.mts'

export * from './pragma.mts'

export interface FloorExcuse {
  file: string
  line: number
  kind: 'line' | 'next' | 'block' | 'file'
  scope: Exclude<FloorExcuseScope, 'stop'>
  ruleId: string
  reason: string
  startLine: number
  endLine: number
  excusedLines: number[]
  usedCount: number
}

export interface ParsedFileExcuses {
  excuses: FloorExcuse[]
  invalid: InvalidFloorExcuse[]
}

export interface ParseFileExcusesOptions {
  readonly pragmaComments?: ReadonlyArray<readonly string[]>
  readonly citationRoots?: readonly string[]
  readonly minReasonLength?: number
  readonly lexed?: readonly LexedLine[]
}

export function siteFromFilePath(file: string): EngineSite {
  return file.endsWith('.blood')
    ? 'blood'
    : file.endsWith('.rt')
      ? 'rattle'
      : file.endsWith('.rs')
        ? 'rust'
        : 'ts'
}

export function extractLineComment(
  line: string,
  allowSingleQuotedStrings: boolean,
): string | null {
  return lexSourceLines([line], allowSingleQuotedStrings ? 'ts' : 'rust')[0]!
    .trailingComment
}

export interface OpenBlockEntry {
  readonly ruleId: string
  readonly reason: string
  readonly line: number
  readonly valid: boolean
}

export interface ExcuseParseContext {
  readonly file: string
  readonly validRuleIds: ReadonlySet<string>
  readonly codeLines: readonly string[]
  readonly lexed: readonly LexedLine[] | undefined
  readonly citationRoots: readonly string[]
  readonly minReasonLength: number
  readonly excuses: FloorExcuse[]
  readonly invalid: InvalidFloorExcuse[]
  readonly fileRules: Set<string>
  openBlocks: OpenBlockEntry[]
}

export function handleStopDirective(
  ctx: ExcuseParseContext,
  lineNo: number,
  ruleId: string,
): void {
  if (ruleId && !ctx.validRuleIds.has(ruleId)) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'unknown-rule',
      message: `Unknown floor rule "${ruleId}" in canon ignore-stop directive`,
    })
    return
  }
  if (ruleId && ctx.fileRules.has(ruleId)) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'redundant-excuse',
      message: `Redundant canon ignore-stop(${ruleId}) in file already covered by ignore-file`,
    })
    return
  }
  const matchedIdx = ruleId
    ? ctx.openBlocks.findLastIndex(b => b.ruleId === ruleId)
    : ctx.openBlocks.length - 1
  if (matchedIdx < 0) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'orphan-stop',
      message: ruleId
        ? `Orphan canon ignore-stop(${ruleId}) with no matching open ignore-start(${ruleId})`
        : 'Orphan canon ignore-stop with no open ignore-start block',
    })
    return
  }
  const opened = ctx.openBlocks[matchedIdx]!
  ctx.openBlocks = ctx.openBlocks.toSpliced(matchedIdx, 1)
  if (!opened.valid) {
    return
  }
  const covered = collectCodeLinesBetween(
    ctx.codeLines,
    opened.line + 1,
    lineNo - 1,
  )
  if (covered.length === 0) {
    ctx.invalid.push({
      file: ctx.file,
      line: opened.line,
      kind: 'empty-excuse',
      message: `canon: ignore-start(${opened.ruleId})..ignore-stop wraps zero code lines`,
    })
    return
  }
  ctx.excuses.push({
    file: ctx.file,
    line: opened.line,
    kind: 'block',
    scope: 'start',
    ruleId: opened.ruleId,
    reason: opened.reason,
    startLine: opened.line,
    endLine: lineNo,
    excusedLines: covered,
    usedCount: 0,
  })
}

export function rejectRedundantRuleScope(
  ctx: ExcuseParseContext,
  lineNo: number,
  scope: Exclude<FloorExcuseScope, 'stop'>,
  ruleId: string,
): boolean {
  if (ctx.fileRules.has(ruleId)) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'redundant-excuse',
      message: `Redundant canon ignore-${scope}(${ruleId}) in file already covered by ignore-file(${ruleId})`,
    })
    return true
  }
  const openSame = ctx.openBlocks.find(b => b.ruleId === ruleId)
  if (openSame) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'redundant-excuse',
      message: `Redundant canon ignore-${scope}(${ruleId}) inside open ignore-start(${ruleId}) from line ${openSame.line}`,
    })
    return true
  }
  return false
}

export function recordFileScopedExcuse(
  ctx: ExcuseParseContext,
  lineNo: number,
  ruleId: string,
  reason: string,
): void {
  if (ctx.excuses.some(e => e.ruleId === ruleId)) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'redundant-excuse',
      message: `canon: ignore-file(${ruleId}) overlaps earlier canon ignore(${ruleId}) directive`,
    })
    ctx.fileRules.add(ruleId)
    return
  }
  ctx.fileRules.add(ruleId)
  const covered = collectCodeLinesBetween(
    ctx.codeLines,
    1,
    ctx.codeLines.length,
    lineNo,
  )
  if (covered.length === 0) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'empty-excuse',
      message: `canon: ignore-file(${ruleId}) covers zero code lines`,
    })
    return
  }
  ctx.excuses.push({
    file: ctx.file,
    line: lineNo,
    kind: 'file',
    scope: 'file',
    ruleId,
    reason,
    startLine: 1,
    endLine: ctx.codeLines.length,
    excusedLines: covered,
    usedCount: 0,
  })
}

export function recordLineScopedExcuse(
  ctx: ExcuseParseContext,
  lineNo: number,
  pragma: ParsedCanonPragma,
): void {
  const { ruleId, reason, codePrefix } = pragma
  if (codePrefix.length === 0) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'empty-excuse',
      message: `canon: ignore-line(${ruleId}) has no code on the same line to excuse`,
    })
    return
  }
  if (
    ctx.excuses.some(
      e => e.ruleId === ruleId && e.excusedLines.includes(lineNo),
    )
  ) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'redundant-excuse',
      message: `Redundant canon: ignore-line(${ruleId}) on line ${lineNo} already covered by an earlier directive`,
    })
    return
  }
  ctx.excuses.push({
    file: ctx.file,
    line: lineNo,
    kind: 'line',
    scope: 'line',
    ruleId,
    reason,
    startLine: lineNo,
    endLine: lineNo,
    excusedLines: [lineNo],
    usedCount: 0,
  })
}

export function recordScopedExcuse(
  ctx: ExcuseParseContext,
  lineIndex: number,
  lineNo: number,
  pragma: ParsedCanonPragma,
): void {
  const { scope, ruleId, reason } = pragma
  if (scope === 'start') {
    ctx.openBlocks.push({ ruleId, reason, line: lineNo, valid: true })
    return
  }
  if (scope === 'file') {
    recordFileScopedExcuse(ctx, lineNo, ruleId, reason)
    return
  }
  if (scope === 'line') {
    recordLineScopedExcuse(ctx, lineNo, pragma)
    return
  }
  const covered = collectNextCodeStatementLines(
    ctx.codeLines,
    lineIndex,
    ctx.lexed,
  )
  if (covered.length === 0) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'empty-excuse',
      message: `canon: ignore-next(${ruleId}) has no subsequent code line to excuse`,
    })
    return
  }
  const targetStart = covered[0]!
  if (
    ctx.excuses.some(
      e =>
        e.scope === 'next' &&
        e.ruleId === ruleId &&
        e.startLine === targetStart,
    )
  ) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'redundant-excuse',
      message: `Duplicate stacked canon: ignore-next(${ruleId}) targeting line ${targetStart}`,
    })
    return
  }
  ctx.excuses.push({
    file: ctx.file,
    line: lineNo,
    kind: 'next',
    scope: 'next',
    ruleId,
    reason,
    startLine: targetStart,
    endLine: covered.at(-1)!,
    excusedLines: covered,
    usedCount: 0,
  })
}

export function processParsedPragma(
  ctx: ExcuseParseContext,
  lineIndex: number,
  pragma: ParsedCanonPragma,
): void {
  const lineNo = lineIndex + 1
  if (pragma.malformedMessage) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'unknown-rule',
      message: pragma.malformedMessage,
    })
    return
  }
  if (pragma.scope === 'stop') {
    handleStopDirective(ctx, lineNo, pragma.ruleId)
    return
  }
  if (!pragma.ruleId || !ctx.validRuleIds.has(pragma.ruleId)) {
    ctx.invalid.push({
      file: ctx.file,
      line: lineNo,
      kind: 'unknown-rule',
      message: `Unknown or missing floor rule "${pragma.ruleId}" in canon ignore directive`,
    })
    return
  }
  if (rejectRedundantRuleScope(ctx, lineNo, pragma.scope, pragma.ruleId)) {
    return
  }
  const reasonErr = validateReason(
    ctx.file,
    lineNo,
    pragma.ruleId,
    pragma.reason,
    ctx.minReasonLength,
  )
  const citeErrs = validateReasonCitations(
    ctx.file,
    lineNo,
    pragma.reason,
    ctx.citationRoots,
  )
  if (reasonErr || citeErrs.length > 0) {
    if (reasonErr) {
      ctx.invalid.push(reasonErr)
    }
    ctx.invalid.push(...citeErrs)
    if (pragma.scope === 'start') {
      ctx.openBlocks.push({
        ruleId: pragma.ruleId,
        reason: pragma.reason,
        line: lineNo,
        valid: false,
      })
    }
    return
  }
  recordScopedExcuse(ctx, lineIndex, lineNo, pragma)
}

export function resolveExcuseInputs(
  file: string,
  lines: readonly string[],
  trailingComments?: ReadonlyArray<string | null>,
  codeLines?: readonly string[],
  pragmaComments?: ReadonlyArray<readonly string[]>,
  lexedArg?: readonly LexedLine[],
): {
  resolvedCodeLines: readonly string[]
  commentsByLine: ReadonlyArray<readonly string[]>
  resolvedLexed: readonly LexedLine[] | undefined
} {
  if (codeLines !== undefined && pragmaComments !== undefined) {
    return {
      resolvedCodeLines: codeLines,
      commentsByLine: pragmaComments,
      resolvedLexed: lexedArg,
    }
  }
  const lexed = lexedArg ?? lexSourceLines(lines, siteFromFilePath(file))
  const resolvedCodeLines = codeLines ?? lexed.map(l => l.code)
  const commentsByLine =
    pragmaComments ??
    (trailingComments
      ? trailingComments.map((tc, i) => (tc ? [tc] : lexed[i]!.pragmaComments))
      : lexed.map(l => l.pragmaComments))
  return {
    resolvedCodeLines,
    commentsByLine,
    resolvedLexed: codeLines === undefined || lexedArg ? lexed : undefined,
  }
}

export function parseFileExcuses(
  file: string,
  lines: readonly string[],
  validRuleIds: ReadonlySet<string>,
  trailingComments?: ReadonlyArray<string | null>,
  codeLines?: readonly string[],
  options?: ParseFileExcusesOptions,
): ParsedFileExcuses {
  const { resolvedCodeLines, commentsByLine, resolvedLexed } =
    resolveExcuseInputs(
      file,
      lines,
      trailingComments,
      codeLines,
      options?.pragmaComments,
      options?.lexed,
    )
  const ctx: ExcuseParseContext = {
    file,
    validRuleIds,
    codeLines: resolvedCodeLines,
    lexed: resolvedLexed,
    citationRoots: options?.citationRoots ?? [],
    minReasonLength: options?.minReasonLength ?? DEFAULT_DRY_MIN_REASON_LEN,
    excuses: [],
    invalid: [],
    fileRules: new Set(),
    openBlocks: [],
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const codePrefix = (resolvedCodeLines[idx] ?? '').trim()
    for (const cmt of commentsByLine[idx] ?? []) {
      const parsed = parseCanonPragmaComment(cmt, codePrefix)
      if (parsed) {
        processParsedPragma(ctx, idx, parsed)
      }
    }
  }

  for (const unclosed of ctx.openBlocks) {
    ctx.invalid.push({
      file,
      line: unclosed.line,
      kind: 'unclosed-start',
      message: `Unclosed canon: ignore-start(${unclosed.ruleId}) — missing matching canon: ignore-stop`,
    })
  }

  return { excuses: ctx.excuses, invalid: ctx.invalid }
}

export function matchExcuseForHit(
  excuses: FloorExcuse[],
  ruleId: string,
  lineNo: number,
): FloorExcuse | null {
  for (const ex of excuses) {
    if (ex.ruleId === ruleId && ex.excusedLines.includes(lineNo)) {
      ex.usedCount += 1
      return ex
    }
  }
  return null
}
