import { asciiLower } from '../cache/soa/snapshot.mts'

export interface RuleInvalidationIndex {
  readonly ruleCount: number
  byTag: Map<string, number[]>
  byClass: Map<string, number[]>
  byId: Map<string, number[]>
  byAttr: Map<string, number[]>
  allClassRules: number[]
  allIdRules: number[]
  byForm: number[]
  byText: number[]
  byStructural: number[]
  byWild: number[]
}

const FORM_PSEUDOS = new Set([
  'disabled',
  'enabled',
  'required',
  'optional',
  'read-write',
  'read-only',
  'open',
  'closed',
  'lang',
  'dir',
  'link',
  'any-link',
  'visited',
  'checked',
  'indeterminate',
  'valid',
  'invalid',
  'in-range',
  'out-of-range',
  'placeholder-shown',
  'default',
  'user-valid',
  'user-invalid',
  'autofill',
])

const STRUCTURAL_PSEUDOS = new Set([
  'first-child',
  'last-child',
  'only-child',
  'first-of-type',
  'last-of-type',
  'only-of-type',
  'nth-child',
  'nth-last-child',
  'nth-of-type',
  'nth-last-of-type',
  'empty',
  'has',
  'root',
  'not',
  'is',
  'where',
])

interface RuleIndexFlags {
  hasWild: boolean
  hasClass: boolean
  hasId: boolean
  hasForm: boolean
  hasText: boolean
  hasStructural: boolean
}

function pushMapList(
  map: Map<string, number[]>,
  key: string,
  ruleIdx: number,
): void {
  let list = map.get(key)
  if (list === undefined) {
    list = [ruleIdx]
    map.set(key, list)
    return
  }
  if (list[list.length - 1] !== ruleIdx) {
    list[list.length] = ruleIdx
  }
}

function pushUnique(list: number[], ruleIdx: number): void {
  if (list.length === 0 || list[list.length - 1] !== ruleIdx) {
    list[list.length] = ruleIdx
  }
}

function isIdentChar(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 95
  )
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95
}

function readSimpleIdentEnd(sel: string, start: number, len: number): number {
  let j = start
  if (j >= len || !isIdentChar(sel.charCodeAt(j))) {
    return -1
  }
  while (j < len && isIdentChar(sel.charCodeAt(j))) {
    j++
  }
  if (j < len && (sel.charCodeAt(j) === 92 || sel.charCodeAt(j) >= 128)) {
    return -1
  }
  return j
}

function isTagStartBoundary(sel: string, pos: number): boolean {
  if (pos === 0) {
    return true
  }
  const prev = sel.charCodeAt(pos - 1)
  return prev <= 32 || prev === 44 || prev === 62 || prev === 43 || prev === 126
}

function scanBracketAttr(
  idx: RuleInvalidationIndex,
  ruleIdx: number,
  sel: string,
  pos: number,
  len: number,
  flags: RuleIndexFlags,
): number {
  let j = pos + 1
  while (j < len && sel.charCodeAt(j) <= 32) {
    j++
  }
  const attrStart = j
  while (
    j < len &&
    (isIdentChar(sel.charCodeAt(j)) || sel.charCodeAt(j) === 58)
  ) {
    j++
  }
  const nextCode = j < len ? sel.charCodeAt(j) : 0
  if (j > attrStart && nextCode !== 92 && nextCode !== 124 && nextCode < 128) {
    const attrName = asciiLower(sel.slice(attrStart, j))
    pushMapList(idx.byAttr, attrName, ruleIdx)
    if (attrName === 'class') {
      flags.hasClass = true
    } else if (attrName === 'id') {
      flags.hasId = true
    }
  } else {
    flags.hasWild = true
  }
  return j
}

function scanPseudoToken(
  sel: string,
  pos: number,
  len: number,
  flags: RuleIndexFlags,
): number {
  let j = pos + 1
  if (j < len && sel.charCodeAt(j) === 58) {
    j++
  }
  const pStart = j
  while (j < len && isIdentChar(sel.charCodeAt(j))) {
    j++
  }
  if (j > pStart) {
    const pseudo = asciiLower(sel.slice(pStart, j))
    if (FORM_PSEUDOS.has(pseudo)) {
      flags.hasForm = true
    }
    if (pseudo === 'empty') {
      flags.hasText = true
    }
    if (STRUCTURAL_PSEUDOS.has(pseudo)) {
      flags.hasStructural = true
    }
  }
  return j
}

function scanClassOrIdToken(
  idx: RuleInvalidationIndex,
  ruleIdx: number,
  sel: string,
  pos: number,
  len: number,
  isClass: boolean,
  flags: RuleIndexFlags,
): number {
  if (isClass) {
    flags.hasClass = true
  } else {
    flags.hasId = true
  }
  const end = readSimpleIdentEnd(sel, pos + 1, len)
  if (end < 0) {
    flags.hasWild = true
    return pos + 1
  }
  pushMapList(
    isClass ? idx.byClass : idx.byId,
    sel.slice(pos + 1, end),
    ruleIdx,
  )
  return end
}

function commitRuleFlags(
  idx: RuleInvalidationIndex,
  ruleIdx: number,
  flags: RuleIndexFlags,
): void {
  if (flags.hasClass) {
    pushUnique(idx.allClassRules, ruleIdx)
  }
  if (flags.hasId) {
    pushUnique(idx.allIdRules, ruleIdx)
  }
  if (flags.hasForm) {
    pushUnique(idx.byForm, ruleIdx)
  }
  if (flags.hasText) {
    pushUnique(idx.byText, ruleIdx)
  }
  if (flags.hasStructural) {
    pushUnique(idx.byStructural, ruleIdx)
  }
  if (flags.hasWild) {
    pushUnique(idx.byWild, ruleIdx)
  }
}

function scanRuleToken(
  idx: RuleInvalidationIndex,
  ruleIdx: number,
  sel: string,
  i: number,
  len: number,
  c: number,
  parenDepth: number,
  flags: RuleIndexFlags,
): number {
  if (c === 46 || c === 35) {
    return scanClassOrIdToken(idx, ruleIdx, sel, i, len, c === 46, flags)
  }
  if (c === 58) {
    return scanPseudoToken(sel, i, len, flags)
  }
  if (c === 42) {
    flags.hasWild = true
    return i + 1
  }
  if (c === 43 || c === 126) {
    flags.hasStructural = true
    return i + 1
  }
  if (parenDepth === 0 && isIdentStart(c) && isTagStartBoundary(sel, i)) {
    const end = readSimpleIdentEnd(sel, i, len)
    if (end > i) {
      pushMapList(idx.byTag, asciiLower(sel.slice(i, end)), ruleIdx)
      return end
    }
  }
  return i + 1
}

function indexSingleRule(
  idx: RuleInvalidationIndex,
  ruleIdx: number,
  sel: string,
): void {
  let quote = 0
  let inBracket = 0
  let parenDepth = 0
  const flags: RuleIndexFlags = {
    hasWild: false,
    hasClass: false,
    hasId: false,
    hasForm: false,
    hasText: false,
    hasStructural: false,
  }
  for (let i = 0, len = sel.length; i < len;) {
    const c = sel.charCodeAt(i)
    if (quote !== 0) {
      i = c === 92 ? i + 2 : i + 1
      if (c === quote) {
        quote = 0
      }
      continue
    }
    if (c === 34 || c === 39) {
      quote = c
      i++
    } else if (c === 91) {
      inBracket++
      i = scanBracketAttr(idx, ruleIdx, sel, i, len, flags)
    } else if (c === 93) {
      inBracket = inBracket > 0 ? inBracket - 1 : 0
      i++
    } else if (inBracket > 0) {
      i++
    } else if (c === 40 || c === 41) {
      parenDepth += c === 40 ? 1 : parenDepth > 0 ? -1 : 0
      i++
    } else {
      i = scanRuleToken(idx, ruleIdx, sel, i, len, c, parenDepth, flags)
    }
  }
  commitRuleFlags(idx, ruleIdx, flags)
}

/**
 * Builds an inverted mutation-dependency index over a `SelectorSet`'s rules so
 * `SelectorSet.recalc()` only re-evaluates rules affected by recent DOM edits.
 */
export function buildRuleInvalidationIndex(
  selectors: readonly string[],
): RuleInvalidationIndex {
  const ruleCount = selectors.length
  const idx: RuleInvalidationIndex = {
    ruleCount,
    byTag: new Map<string, number[]>(),
    byClass: new Map<string, number[]>(),
    byId: new Map<string, number[]>(),
    byAttr: new Map<string, number[]>(),
    allClassRules: [],
    allIdRules: [],
    byForm: [],
    byText: [],
    byStructural: [],
    byWild: [],
  }
  for (let r = 0; r < ruleCount; r++) {
    indexSingleRule(idx, r, selectors[r]!)
  }
  return idx
}
