import type { HookViolation } from './rules.mts'

export interface SourceInvariantHit {
  rule: 'no-fs-promises' | 'no-todo-comment' | 'no-debugger'
  line: number
  message: string
  guidance: string
}

const TODO_COMMENT_RE = /\b(?:TODO|FIXME)\b/u
const FS_PROMISES_IMPORT_RE =
  /\b(?:import|export)\b[^;\n]*\bfrom\s*['"]node:fs\/promises['"]|\bimport\s*\(\s*['"]node:fs\/promises['"]\s*\)/u

export interface LexedSource {
  codeLines: string[]
  comments: Array<{ line: number; text: string }>
}

const QUOTE_END: Readonly<Record<string, string>> = {
  single: "'",
  double: '"',
  template: '`',
}

export function advanceStringState(
  content: string,
  index: number,
  state: 'single' | 'double' | 'template',
): { nextIndex: number; closed: boolean } {
  const ch = content[index]!
  if (ch === '\\') {
    return { nextIndex: index + 1, closed: false }
  }
  return { nextIndex: index, closed: ch === QUOTE_END[state] }
}

type LexState = 'code' | 'single' | 'double' | 'template' | 'line' | 'block'

const QUOTE_START: Readonly<Record<string, 'single' | 'double' | 'template'>> =
  {
    "'": 'single',
    '"': 'double',
    '`': 'template',
  }

interface LexCursor {
  codeLines: string[]
  comments: Array<{ line: number; text: string }>
  line: number
  state: LexState
  commentBuf: string
  commentLine: number
}

export function stepCodeChar(
  cursor: LexCursor,
  ch: string,
  next: string,
): number {
  if (ch === '/' && (next === '/' || next === '*')) {
    cursor.state = next === '/' ? 'line' : 'block'
    cursor.commentLine = cursor.line
    cursor.commentBuf = ''
    return 1
  }
  const quoteState = QUOTE_START[ch]
  if (quoteState) {
    cursor.state = quoteState
  }
  cursor.codeLines[cursor.codeLines.length - 1] += ch
  return 0
}

export function lexSourceLines(content: string): LexedSource {
  const cursor: LexCursor = {
    codeLines: [''],
    comments: [],
    line: 1,
    state: 'code',
    commentBuf: '',
    commentLine: 1,
  }
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!
    const next = content[i + 1] ?? ''
    if (ch === '\n') {
      if (cursor.state === 'line') {
        cursor.comments.push({
          line: cursor.commentLine,
          text: cursor.commentBuf,
        })
        cursor.commentBuf = ''
        cursor.state = 'code'
      }
      cursor.line += 1
      cursor.codeLines.push('')
    } else if (cursor.state === 'line') {
      cursor.commentBuf += ch
    } else if (cursor.state === 'block') {
      if (ch === '*' && next === '/') {
        cursor.comments.push({
          line: cursor.commentLine,
          text: cursor.commentBuf,
        })
        cursor.commentBuf = ''
        cursor.state = 'code'
        i += 1
      } else {
        cursor.commentBuf += ch
      }
    } else if (cursor.state === 'code') {
      i += stepCodeChar(cursor, ch, next)
    } else {
      const step = advanceStringState(content, i, cursor.state)
      i = step.nextIndex
      if (step.closed) {
        cursor.state = 'code'
      }
    }
  }
  if (cursor.state === 'line' || cursor.state === 'block') {
    cursor.comments.push({ line: cursor.commentLine, text: cursor.commentBuf })
  }
  return { codeLines: cursor.codeLines, comments: cursor.comments }
}

export function scanSourceInvariants(content: string): SourceInvariantHit[] {
  const hits: SourceInvariantHit[] = []
  const seenRules = new Set<SourceInvariantHit['rule']>()
  const { codeLines, comments } = lexSourceLines(content)

  for (const comment of comments) {
    if (
      !seenRules.has('no-todo-comment') &&
      TODO_COMMENT_RE.test(comment.text)
    ) {
      seenRules.add('no-todo-comment')
      hits.push({
        rule: 'no-todo-comment',
        line: comment.line,
        message:
          'TODO/FIXME comments are forbidden by `nwsapi/no-todo-comments`.',
        guidance: 'Resolve the work or track it in a formal issue/plan.',
      })
    }
  }

  const rawLines = content.split(/\r?\n/)
  for (let idx = 0; idx < codeLines.length; idx += 1) {
    const codeOnly = codeLines[idx]!
    if (!seenRules.has('no-debugger') && /\bdebugger\b/u.test(codeOnly)) {
      seenRules.add('no-debugger')
      hits.push({
        rule: 'no-debugger',
        line: idx + 1,
        message:
          '`debugger` statements are forbidden in source and script files.',
        guidance: 'Remove the `debugger` statement before writing.',
      })
    }
    const rawLine = rawLines[idx] ?? ''
    if (
      !seenRules.has('no-fs-promises') &&
      /\b(?:import|export)\b/u.test(codeOnly) &&
      FS_PROMISES_IMPORT_RE.test(rawLine)
    ) {
      seenRules.add('no-fs-promises')
      hits.push({
        rule: 'no-fs-promises',
        line: idx + 1,
        message: 'Importing `node:fs/promises` violates repo oxlint policy.',
        guidance: 'Use synchronous `node:fs` helpers unless explicitly exempt.',
      })
    }
  }
  return hits
}

export function fixSourceInvariants(content: string): {
  changed: boolean
  text: string
  fixesApplied: number
} {
  let fixesApplied = 0
  const lines = content.split(/\r?\n/)
  const kept: string[] = []
  for (const line of lines) {
    if (/^\s*debugger\s*;?\s*$/u.test(line)) {
      fixesApplied += 1
      continue
    }
    kept.push(line)
  }
  const text = kept.join('\n')
  return { changed: text !== content, text, fixesApplied }
}

export function sourceInvariantsToHookViolations(
  normalizedPath: string,
  content: string,
): HookViolation[] {
  return scanSourceInvariants(content).map(hit => ({
    rule: 'source-invariants',
    message: `${normalizedPath}:${hit.line}: ${hit.message}`,
    guidance: hit.guidance,
  }))
}
