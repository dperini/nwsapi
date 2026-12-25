import { asciiLower } from '../cache/soa/snapshot.mts'

export type Specificity = [number, number, number]

export interface ScanState {
  depthParen: number
  depthBracket: number
  quote: number
}

const ARG_SPEC_PSEUDOS = new Set(['is', 'not', 'has', 'matches'])
const NTH_OF_PSEUDOS = new Set(['nth-child', 'nth-last-child'])

function stepQuote(state: ScanState, c: number, i: number): number {
  if (c === 92) {
    return i + 2
  }
  if (c === state.quote) {
    state.quote = 0
  }
  return i + 1
}

/**
 * Advances past quotes, escaped chars inside quotes, parentheses, and brackets.
 * Returns the next index when consumed or nested inside parens/brackets, or
 * `-1` when `str[i]` is at top level.
 */
export function consumeNested(
  state: ScanState,
  str: string,
  i: number,
): number {
  const c = str.charCodeAt(i)
  if (state.quote !== 0) {
    return stepQuote(state, c, i)
  }
  switch (c) {
    case 34:
    case 39:
      state.quote = c
      return i + 1
    case 40:
      state.depthParen++
      return i + 1
    case 41:
      state.depthParen = Math.max(0, state.depthParen - 1)
      return i + 1
    case 91:
      state.depthBracket++
      return i + 1
    case 93:
      state.depthBracket = Math.max(0, state.depthBracket - 1)
      return i + 1
    default:
      break
  }
  return state.depthParen > 0 || state.depthBracket > 0 ? i + 1 : -1
}

/**
 * Splits a CSS selector list on top-level commas outside strings, brackets,
 * and parentheses.
 */
export function splitTopLevelCommas(selector: string): string[] {
  const parts: string[] = []
  const state: ScanState = { depthParen: 0, depthBracket: 0, quote: 0 }
  let start = 0
  for (let i = 0, len = selector.length; i < len;) {
    const next = consumeNested(state, selector, i)
    if (next >= 0) {
      i = next
      continue
    }
    if (selector.charCodeAt(i) === 44) {
      const part = selector.slice(start, i).trim()
      if (part) {
        parts[parts.length] = part
      }
      start = i + 1
    }
    i++
  }
  const tail = selector.slice(start).trim()
  if (tail) {
    parts[parts.length] = tail
  }
  return parts
}

function compareSpec(a: Specificity, b: Specificity): number {
  if (a[0] !== b[0]) {
    return a[0] - b[0]
  }
  if (a[1] !== b[1]) {
    return a[1] - b[1]
  }
  return a[2] - b[2]
}

/**
 * Compares two CSS specificity tuples `[id, class, type]`.
 */
export function compareSpecificity(a: Specificity, b: Specificity): number {
  return compareSpec(a, b)
}

function maxListSpecificity(list: string): Specificity {
  const parts = splitTopLevelCommas(list)
  let best: Specificity = [0, 0, 0]
  for (let i = 0, len = parts.length; i < len; i++) {
    const s = singleSpecificity(parts[i]!)
    if (compareSpec(s, best) > 0) {
      best = s
    }
  }
  return best
}

function skipBalanced(
  str: string,
  openIdx: number,
  openCh: number,
  closeCh: number,
): number {
  let depth = 0
  let quote = 0
  for (let i = openIdx, len = str.length; i < len; i++) {
    const c = str.charCodeAt(i)
    if (quote !== 0) {
      if (c === 92) {
        i++
      } else if (c === quote) {
        quote = 0
      }
      continue
    }
    if (c === 34 || c === 39) {
      quote = c
    } else if (c === openCh) {
      depth++
    } else if (c === closeCh) {
      depth--
      if (depth === 0) {
        return i
      }
    }
  }
  return str.length - 1
}

function isIdentCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 95 ||
    c >= 128
  )
}

function readIdent(str: string, start: number): number {
  let i = start
  const len = str.length
  while (i < len) {
    const c = str.charCodeAt(i)
    if (c === 92 && i + 1 < len) {
      i += 2
      continue
    }
    if (!isIdentCode(c)) {
      break
    }
    i++
  }
  return i
}

function isSelectorSkipChar(ch: number): boolean {
  switch (ch) {
    case 32:
    case 9:
    case 10:
    case 13:
    case 62:
    case 43:
    case 126:
    case 42:
      return true
    default:
      return false
  }
}

function addPseudoSpecificity(
  sel: string,
  i: number,
  len: number,
  spec: Specificity,
): number {
  const isPseudoEl = i + 1 < len && sel.charCodeAt(i + 1) === 58
  const nameStart = isPseudoEl ? i + 2 : i + 1
  const nameEnd = readIdent(sel, nameStart)
  const name = asciiLower(sel.slice(nameStart, nameEnd))
  let next = nameEnd
  let arg: string | null = null
  if (next < len && sel.charCodeAt(next) === 40) {
    const close = skipBalanced(sel, next, 40, 41)
    arg = sel.slice(next + 1, close)
    next = close + 1
  }
  if (isPseudoEl) {
    spec[2]++
  } else if (name === 'where') {
    // :where() has zero specificity
  } else if (ARG_SPEC_PSEUDOS.has(name) && arg !== null) {
    const inner = maxListSpecificity(arg)
    spec[0] += inner[0]
    spec[1] += inner[1]
    spec[2] += inner[2]
  } else if (NTH_OF_PSEUDOS.has(name) && arg !== null) {
    spec[1]++
    const ofIdx = asciiLower(arg).indexOf(' of ')
    if (ofIdx >= 0) {
      const inner = maxListSpecificity(arg.slice(ofIdx + 4))
      spec[0] += inner[0]
      spec[1] += inner[1]
      spec[2] += inner[2]
    }
  } else {
    spec[1]++
  }
  return next
}

function singleSpecificity(sel: string): Specificity {
  const spec: Specificity = [0, 0, 0]
  for (let i = 0, len = sel.length; i < len;) {
    const ch = sel.charCodeAt(i)
    if (isSelectorSkipChar(ch)) {
      i++
      continue
    }
    if (ch === 35) {
      spec[0]++
      i = readIdent(sel, i + 1)
      continue
    }
    if (ch === 46) {
      spec[1]++
      i = readIdent(sel, i + 1)
      continue
    }
    if (ch === 91) {
      spec[1]++
      i = skipBalanced(sel, i, 91, 93) + 1
      continue
    }
    if (ch === 58) {
      i = addPseudoSpecificity(sel, i, len, spec)
      continue
    }
    const end = readIdent(sel, i)
    if (end > i) {
      spec[2]++
      i = end
    } else {
      i++
    }
  }
  return spec
}

/**
 * Computes CSS Selectors Level 4 specificity `[id, class/attr/pseudo, tag]`
 * for a selector or selector list (returning the maximum branch specificity).
 */
export function computeSpecificity(selector: string): Specificity {
  return maxListSpecificity(selector)
}
