export interface FloorExcuse {
  file: string
  line: number
  kind: 'line' | 'next' | 'block'
  ruleId: string
  reason: string
  startLine: number
  endLine: number
  usedCount: number
}

export interface InvalidFloorExcuse {
  file: string
  line: number
  message: string
}

export interface ParsedFileExcuses {
  excuses: FloorExcuse[]
  invalid: InvalidFloorExcuse[]
}

const MIN_REASON_LEN = 12
const PLACEHOLDER_RE = /^(?:todo|tbd|fixme|ignore|none|n\/a|xyz|placeholder|because)\b/i

const DIRECTIVE_RE =
  /\/\/\s*engine-floor-excuse(?:-(next|start|end))?\s*(?:\(([^)]*)\))?\s*(?::\s*(.*))?$/

export function validateReason(
  file: string,
  line: number,
  ruleId: string,
  reason: string,
): InvalidFloorExcuse | null {
  const trimmed = reason.trim()
  if (trimmed.length < MIN_REASON_LEN) {
    return {
      file,
      line,
      message: `engine-floor-excuse(${ruleId}) requires a reason of at least ${MIN_REASON_LEN} characters`,
    }
  }
  if (PLACEHOLDER_RE.test(trimmed)) {
    return {
      file,
      line,
      message: `engine-floor-excuse(${ruleId}) reason must explain the real constraint, not a placeholder ("${trimmed}")`,
    }
  }
  return null
}

export function extractLineComment(
  line: string,
  allowSingleQuotedStrings: boolean,
): string | null {
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if ((inSingle || inDouble || inBacktick) && ch === '\\') {
      escaped = true
      continue
    }
    if (allowSingleQuotedStrings && !inDouble && !inBacktick && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!allowSingleQuotedStrings && !inDouble && ch === "'") {
      if (line[i + 1] === '\\') {
        if (line[i + 2] === 'u' && line[i + 3] === '{') {
          const close = line.indexOf("'", i + 4)
          if (close > i) {
            i = close
            continue
          }
        } else if (line[i + 2] === 'x' && line[i + 5] === "'") {
          i += 5
          continue
        } else if (line[i + 3] === "'") {
          i += 3
          continue
        }
      } else if (line[i + 2] === "'") {
        i += 2
        continue
      }
      continue
    }
    if (!inSingle && !inBacktick && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (allowSingleQuotedStrings && !inSingle && !inDouble && ch === '`') {
      inBacktick = !inBacktick
      continue
    }
    if (!inSingle && !inDouble && !inBacktick && ch === '/' && line[i + 1] === '/') {
      return line.slice(i)
    }
  }
  return null
}

export function parseFileExcuses(
  file: string,
  lines: readonly string[],
  validRuleIds: ReadonlySet<string>,
  trailingComments?: ReadonlyArray<string | null>,
): ParsedFileExcuses {
  const excuses: FloorExcuse[] = []
  const invalid: InvalidFloorExcuse[] = []
  const openBlocks: Array<{
    ruleId: string
    reason: string
    line: number
  }> = []
  const pendingNext: FloorExcuse[] = []
  const allowSingleStrings = /\.(?:mts|cts|ts|mjs|cjs|js|tsx|jsx)$/.test(file)

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!
    const lineNo = idx + 1
    const comment =
      trailingComments !== undefined
        ? trailingComments[idx] ?? null
        : extractLineComment(rawLine, allowSingleStrings)

    const hasDirective = comment !== null && comment.includes('engine-floor-excuse')
    if (!hasDirective) {
      if (pendingNext.length > 0) {
        for (const p of pendingNext) {
          p.startLine = lineNo
          p.endLine = lineNo
        }
        pendingNext.length = 0
      }
      continue
    }

    const m = DIRECTIVE_RE.exec(comment)
    if (!m) {
      if (pendingNext.length > 0) {
        for (const p of pendingNext) {
          p.startLine = lineNo
          p.endLine = lineNo
        }
        pendingNext.length = 0
      }
      invalid.push({
        file,
        line: lineNo,
        message:
          'Malformed engine-floor-excuse directive; expected // engine-floor-excuse(<rule-id>): <reason>',
      })
      continue
    }
    const mode = (m[1] ?? 'line') as 'line' | 'next' | 'start' | 'end'
    const ruleId = (m[2] ?? '').trim()
    const reason = (m[3] ?? '').trim()

    if (mode !== 'next' && pendingNext.length > 0) {
      for (const p of pendingNext) {
        p.startLine = lineNo
        p.endLine = lineNo
      }
      pendingNext.length = 0
    }

    if (!ruleId || !validRuleIds.has(ruleId)) {
      invalid.push({
        file,
        line: lineNo,
        message: `Unknown or missing floor rule "${ruleId}" in engine-floor-excuse directive`,
      })
      continue
    }

    if (mode === 'end') {
      let matchedIdx = -1
      for (let j = openBlocks.length - 1; j >= 0; j -= 1) {
        if (openBlocks[j]!.ruleId === ruleId) {
          matchedIdx = j
          break
        }
      }
      if (matchedIdx < 0) {
        invalid.push({
          file,
          line: lineNo,
          message: `Unmatched engine-floor-excuse-end(${ruleId}) with no open start block`,
        })
        continue
      }
      const [opened] = openBlocks.splice(matchedIdx, 1)
      excuses.push({
        file,
        line: opened!.line,
        kind: 'block',
        ruleId,
        reason: opened!.reason,
        startLine: opened!.line,
        endLine: lineNo,
        usedCount: 0,
      })
      continue
    }

    const reasonErr = validateReason(file, lineNo, ruleId, reason)
    if (reasonErr) {
      invalid.push(reasonErr)
      continue
    }

    if (mode === 'start') {
      openBlocks.push({ ruleId, reason, line: lineNo })
    } else if (mode === 'next') {
      const ex: FloorExcuse = {
        file,
        line: lineNo,
        kind: 'next',
        ruleId,
        reason,
        startLine: lineNo + 1,
        endLine: lineNo + 1,
        usedCount: 0,
      }
      excuses.push(ex)
      pendingNext.push(ex)
    } else {
      excuses.push({
        file,
        line: lineNo,
        kind: 'line',
        ruleId,
        reason,
        startLine: lineNo,
        endLine: lineNo,
        usedCount: 0,
      })
    }
  }

  for (const unclosed of openBlocks) {
    invalid.push({
      file,
      line: unclosed.line,
      message: `Unclosed engine-floor-excuse-start(${unclosed.ruleId}) — missing matching engine-floor-excuse-end(${unclosed.ruleId})`,
    })
  }

  return { excuses, invalid }
}

export function matchExcuseForHit(
  excuses: FloorExcuse[],
  ruleId: string,
  lineNo: number,
): FloorExcuse | null {
  for (const ex of excuses) {
    if (ex.ruleId === ruleId && lineNo >= ex.startLine && lineNo <= ex.endLine) {
      ex.usedCount += 1
      return ex
    }
  }
  return null
}
