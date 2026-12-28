import type { EngineSite } from './rules.mts'

export interface LexedLine {
  code: string
  braceDelta: number
  parenBracketDelta?: number
  hasTopLevelAssign?: boolean
  trailingComment: string | null
  pragmaComments: string[]
}

export interface LexerCarry {
  readonly kind: 'code' | 'block-comment' | 'raw-string' | 'backtick-string'
  readonly depth: number
  readonly commentBuf?: string
}

const CODE_CARRY: LexerCarry = { kind: 'code', depth: 0 }
const REGEX_PRECEDING_CHARS = new Set('=([{:;,!?&|')
const COMPOUND_OR_CMP_BEFORE_EQ = new Set('=!<>+-*/%&|^')

export function isIdentStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
}

export function isIdentChar(ch: string | undefined): boolean {
  const c = ch ? ch.charCodeAt(0) : 0
  return (c >= 48 && c <= 57) || isIdentStartCode(c)
}

export function isAsciiHexCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  )
}

export function isLifetimeOrLabelQuote(
  line: string,
  index: number,
  allowSingleStrings: boolean,
): boolean {
  const next = line.charCodeAt(index + 1)
  if (!isIdentStartCode(next) || line.charCodeAt(index + 2) === 39) {
    return false
  }
  const prev = index > 0 ? line.charCodeAt(index - 1) : 0
  if (prev === 38 || prev === 60) {
    return true
  }
  return !allowSingleStrings && (index === 0 || !isIdentChar(line[index - 1]))
}

export function isNonLiteralSingleQuote(
  line: string,
  index: number,
  allowSingleStrings = false,
): boolean {
  if (line.charCodeAt(index) !== 39) {
    return false
  }
  if (isLifetimeOrLabelQuote(line, index, allowSingleStrings)) {
    return true
  }
  const prev = index > 0 ? line.charCodeAt(index - 1) : 0
  if (prev === 38) {
    return true
  }
  const isHexSep =
    index > 0 &&
    isAsciiHexCode(prev) &&
    isAsciiHexCode(line.charCodeAt(index + 1))
  return (
    isHexSep &&
    !(
      index >= 2 &&
      line.charCodeAt(index - 2) === 117 &&
      prev === 56 &&
      line.charCodeAt(index + 2) === 39
    )
  )
}

export function tryMatchRustRawStringStart(
  line: string,
  i: number,
): { endIdx: number; hashes: number } | null {
  if (isIdentChar(i > 0 ? line[i - 1] : undefined)) {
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
  return line[pos] === '"' ? { endIdx: pos, hashes } : null
}

export function skipNonTsCharLiteral(line: string, i: number): number | null {
  if (line[i + 1] !== '\\') {
    return line[i + 2] === "'" ? i + 2 : null
  }
  if (line[i + 2] === 'u' && line[i + 3] === '{') {
    const close = line.indexOf("'", i + 4)
    return close > i ? close : null
  }
  if (line[i + 2] === 'x' && line[i + 5] === "'") {
    return i + 5
  }
  return line[i + 2] === 'u' && line[i + 7] === "'"
    ? i + 7
    : line[i + 3] === "'"
      ? i + 3
      : null
}

export function skipRegexLiteralEnd(line: string, start: number): number {
  let i = start + 1
  let inCharClass = false
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') {
      inCharClass = true
    } else if (ch === ']') {
      inCharClass = false
    } else if (ch === '/' && !inCharClass) {
      let end = i + 1
      while (end < line.length && /[a-z]/iu.test(line[end]!)) {
        end += 1
      }
      return end
    }
    i += 1
  }
  return -1
}

export function trySkipTsRegexLiteral(
  line: string,
  idx: number,
  precedingCode: string,
): number | null {
  if (line[idx] !== '/' || line[idx + 1] === '/' || line[idx + 1] === '*') {
    return null
  }
  const trimmedPrev = precedingCode.trimEnd()
  if (trimmedPrev.length > 0) {
    const lastCh = trimmedPrev[trimmedPrev.length - 1]!
    const isKw = /\b(?:return|throw|case|typeof|void|delete)$/u.test(
      trimmedPrev,
    )
    if (!REGEX_PRECEDING_CHARS.has(lastCh) && !isKw) {
      return null
    }
  }
  const end = skipRegexLiteralEnd(line, idx)
  return end > idx + 2 ? end : null
}

export function advanceBlockComment(
  line: string,
  startIdx: number,
  initialDepth: number,
  allowNested: boolean,
): { nextIndex: number; remainingDepth: number } {
  let depth = initialDepth
  let i = startIdx
  while (i < line.length) {
    if (allowNested && line[i] === '/' && line[i + 1] === '*') {
      depth += 1
      i += 2
      continue
    }
    if (line[i] === '*' && line[i + 1] === '/') {
      depth -= 1
      i += 2
      if (depth === 0) {
        return { nextIndex: i, remainingDepth: 0 }
      }
      continue
    }
    i += 1
  }
  return { nextIndex: line.length, remainingDepth: depth }
}

export function advanceRawString(
  line: string,
  startIdx: number,
  hashes: number,
): { closed: boolean; endIndex: number } {
  const closeSeq = `"${'#'.repeat(hashes)}`
  const idx = line.indexOf(closeSeq, startIdx)
  return idx === -1
    ? { closed: false, endIndex: line.length }
    : { closed: true, endIndex: idx + closeSeq.length }
}

export function advanceQuotedSpan(
  line: string,
  startIdx: number,
  quote: string,
): { closed: boolean; endIndex: number } {
  let i = startIdx
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2
      continue
    }
    if (line[i] === quote) {
      return { closed: true, endIndex: i + 1 }
    }
    i += 1
  }
  return { closed: false, endIndex: line.length }
}

export interface LineAccum {
  code: string
  braceDelta: number
  parenBracketDelta: number
  parenDepth: number
  braceDepth: number
  hasTopLevelAssign: boolean
  trailingComment: string | null
  readonly pragmaComments: string[]
  carry: LexerCarry
}

export function stepCarryMode(
  acc: LineAccum,
  line: string,
  i: number,
  allowNested: boolean,
): number {
  if (acc.carry.kind === 'block-comment') {
    const res = advanceBlockComment(line, i, acc.carry.depth, allowNested)
    const seg = line
      .slice(i, res.nextIndex)
      .replace(/^\s*\*(?!\/)\s?/u, ' ')
      .trim()
    const merged = `${acc.carry.commentBuf ?? '/*'} ${seg}`
    if (res.remainingDepth === 0) {
      acc.pragmaComments.push(merged)
      acc.code += ' '
      acc.carry = CODE_CARRY
    } else {
      acc.carry = {
        kind: 'block-comment',
        depth: res.remainingDepth,
        commentBuf: merged,
      }
    }
    return res.nextIndex
  }
  const span =
    acc.carry.kind === 'raw-string'
      ? advanceRawString(line, i, acc.carry.depth)
      : advanceQuotedSpan(line, i, '`')
  acc.code += line.slice(i, span.endIndex)
  if (span.closed) {
    acc.carry = CODE_CARRY
  }
  return span.endIndex
}

export function stepSingleQuoteToken(
  acc: LineAccum,
  line: string,
  i: number,
  allowSingleStrings: boolean,
): number {
  if (allowSingleStrings) {
    const res = advanceQuotedSpan(line, i + 1, "'")
    acc.code += line.slice(i, res.endIndex)
    return res.endIndex
  }
  if (!isNonLiteralSingleQuote(line, i, false)) {
    const charEnd = skipNonTsCharLiteral(line, i)
    if (charEnd !== null) {
      acc.code += line.slice(i, charEnd + 1)
      return charEnd + 1
    }
  }
  acc.code += "'"
  return i + 1
}

export function stepLiteralToken(
  acc: LineAccum,
  line: string,
  i: number,
  site: EngineSite,
): number | null {
  const ch = line[i]!
  const allowRaw = site === 'rust' || site === 'rattle'
  if (allowRaw && (ch === 'r' || ch === 'b' || ch === 'c')) {
    const raw = tryMatchRustRawStringStart(line, i)
    if (raw) {
      const res = advanceRawString(line, raw.endIdx + 1, raw.hashes)
      acc.code += line.slice(i, res.endIndex)
      if (!res.closed) {
        acc.carry = { kind: 'raw-string', depth: raw.hashes }
      }
      return res.endIndex
    }
  }
  if (ch === '"') {
    const res = advanceQuotedSpan(line, i + 1, '"')
    acc.code += line.slice(i, res.endIndex)
    return res.endIndex
  }
  if (ch === '`' && site === 'ts') {
    const res = advanceQuotedSpan(line, i + 1, '`')
    acc.code += line.slice(i, res.endIndex)
    if (!res.closed) {
      acc.carry = { kind: 'backtick-string', depth: 0 }
    }
    return res.endIndex
  }
  return ch === "'" ? stepSingleQuoteToken(acc, line, i, site === 'ts') : null
}

export function isLeadingPragmaHash(
  line: string,
  i: number,
  site: EngineSite,
): boolean {
  if (line[i + 1] === '[') {
    return false
  }
  return site === 'ts' ? /^#(?:\s*canon\b|!)/u.test(line.slice(i)) : true
}

export function stepSlashToken(
  acc: LineAccum,
  line: string,
  i: number,
  site: EngineSite,
  allowNested: boolean,
): number {
  if (line[i + 1] === '/') {
    const cmt = line.slice(i)
    acc.trailingComment = cmt
    acc.pragmaComments.push(cmt)
    return line.length
  }
  if (line[i + 1] === '*') {
    const res = advanceBlockComment(line, i + 2, 1, allowNested)
    const chunk = line.slice(i, res.nextIndex)
    acc.code += ' '
    if (res.remainingDepth > 0) {
      acc.carry = {
        kind: 'block-comment',
        depth: res.remainingDepth,
        commentBuf: chunk,
      }
    } else {
      acc.pragmaComments.push(chunk)
    }
    return res.nextIndex
  }
  if (site === 'ts') {
    const regexEnd = trySkipTsRegexLiteral(line, i, acc.code)
    if (regexEnd !== null) {
      acc.code += line.slice(i, regexEnd)
      return regexEnd
    }
  }
  acc.code += '/'
  return i + 1
}

export function recordCodeDelimiterOrAssign(
  acc: LineAccum,
  line: string,
  i: number,
  ch: string,
): void {
  if (ch === '(' || ch === '[') {
    acc.parenBracketDelta += 1
    acc.parenDepth += 1
  } else if (ch === ')' || ch === ']') {
    acc.parenBracketDelta -= 1
    acc.parenDepth = Math.max(0, acc.parenDepth - 1)
  } else if (ch === '{') {
    acc.braceDelta += 1
    acc.braceDepth += 1
  } else if (ch === '}') {
    acc.braceDelta -= 1
    acc.braceDepth = Math.max(0, acc.braceDepth - 1)
  } else if (ch === '=' && acc.parenDepth === 0 && acc.braceDepth === 0) {
    const prev = i > 0 ? line[i - 1]! : ''
    const next = line[i + 1] ?? ''
    if (next !== '=' && next !== '>' && !COMPOUND_OR_CMP_BEFORE_EQ.has(prev)) {
      acc.hasTopLevelAssign = true
    }
  }
}

export function lexSingleLine(
  line: string,
  site: EngineSite,
  initialCarry: LexerCarry,
): { lexed: LexedLine; nextCarry: LexerCarry } {
  const allowNested = site === 'rust' || site === 'rattle'
  const acc: LineAccum = {
    code: '',
    braceDelta: 0,
    parenBracketDelta: 0,
    parenDepth: 0,
    braceDepth: 0,
    hasTopLevelAssign: false,
    trailingComment: null,
    pragmaComments: [],
    carry: initialCarry,
  }
  let i = 0
  while (i < line.length) {
    if (acc.carry.kind !== 'code') {
      i = stepCarryMode(acc, line, i, allowNested)
      continue
    }
    const ch = line[i]!
    if (
      ch === '#' &&
      acc.code.trim().length === 0 &&
      isLeadingPragmaHash(line, i, site)
    ) {
      const cmt = line.slice(i)
      acc.trailingComment = cmt
      acc.pragmaComments.push(cmt)
      break
    }
    if (ch === '/') {
      i = stepSlashToken(acc, line, i, site, allowNested)
      continue
    }
    const litEnd = stepLiteralToken(acc, line, i, site)
    if (litEnd !== null) {
      i = litEnd
      continue
    }
    recordCodeDelimiterOrAssign(acc, line, i, ch)
    acc.code += ch
    i += 1
  }
  return {
    lexed: {
      code: acc.code,
      braceDelta: acc.braceDelta,
      parenBracketDelta: acc.parenBracketDelta,
      hasTopLevelAssign: acc.hasTopLevelAssign,
      trailingComment: acc.trailingComment,
      pragmaComments: acc.pragmaComments,
    },
    nextCarry: acc.carry,
  }
}

export function lexSourceLines(
  lines: readonly string[],
  site: EngineSite,
): LexedLine[] {
  const out: LexedLine[] = []
  let carry = CODE_CARRY
  for (let idx = 0; idx < lines.length; idx += 1) {
    const step = lexSingleLine(lines[idx]!, site, carry)
    out.push(step.lexed)
    carry = step.nextCarry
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
