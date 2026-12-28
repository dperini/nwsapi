import type { AttrOp } from '../../../cache/soa/attr/attr.mts'
import * as formFlags from '../../../cache/soa/form.mts'
import { asciiLower } from '../../../cache/soa/snapshot.mts'
import type { ParsedHasRel, ParsedStep } from './plan.mts'

const RE_TRIM = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g
const RE_CSS_SPACE = /[\t\n\f\r ]/
const NOT_FORM_FLAG_BY_NAME: Record<string, number> = {
  disabled: formFlags.FORM_DISABLED,
  enabled: formFlags.FORM_ENABLED,
  required: formFlags.FORM_REQUIRED,
  optional: formFlags.FORM_OPTIONAL,
  'read-write': formFlags.FORM_READ_WRITE,
  'read-only': formFlags.FORM_READ_ONLY,
}
const RE_NOT_ITEM =
  /^(?:\.((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)|([a-zA-Z][a-zA-Z0-9-]*)|\[[\t\n\f\r ]*((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)(?:[\t\n\f\r ]*([~|^$*]?=)[\t\n\f\r ]*(?:"([^"\\\n\r\f]*)"|'([^'\\\n\r\f]*)'|((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*))(?:[\t\n\f\r ]+([is]))?)?[\t\n\f\r ]*\]|#((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)|:(enabled|disabled|optional|required|read-write|read-only))$/i
const RE_COMB_Y =
  /[\t\n\f\r ]*([>+~])[\t\n\f\r ]*|[\t\n\f\r ]+(?=[^\t\n\f\r >+~])/y

export function isAlwaysEmptyAttr(op: AttrOp, value: string): boolean {
  if (value === '') {
    return op === '^=' || op === '$=' || op === '*=' || op === '~='
  }
  return op === '~=' && RE_CSS_SPACE.test(value)
}

export function matchesMissingNullCoercion(op: AttrOp, value: string): boolean {
  return (
    (op === '^=' || op === '$=' || op === '*=' || op === '|=') &&
    value.length > 0 &&
    value.length <= 4 &&
    'null'.includes(asciiLower(value))
  )
}

function pushTrimmedSegment(out: string[], raw: string): boolean {
  const seg = raw.replace(RE_TRIM, '')
  if (!seg) {
    return false
  }
  out[out.length] = seg
  return true
}

interface CommaScanState {
  inBracket: boolean
  parenDepth: number
  quote: number
}

function advanceCommaScan(
  c: number,
  state: CommaScanState,
): 'ok' | 'comma' | 'skip' | 'err' {
  if (state.quote !== 0) {
    if (c === 92) {
      return 'skip'
    }
    if (c === state.quote) {
      state.quote = 0
    }
    return 'ok'
  }
  if (c === 34 || c === 39) {
    state.quote = c
    return 'ok'
  }
  if (c === 91) {
    state.inBracket = true
    return 'ok'
  }
  if (c === 93) {
    state.inBracket = false
    return 'ok'
  }
  if (state.inBracket) {
    return 'ok'
  }
  if (c === 40) {
    state.parenDepth++
    return 'ok'
  }
  if (c === 41) {
    if (state.parenDepth === 0) {
      return 'err'
    }
    state.parenDepth--
    return 'ok'
  }
  return c === 44 && state.parenDepth === 0 ? 'comma' : 'ok'
}

function splitSimpleListCommas(inner: string): string[] | null {
  const out: string[] = []
  const state: CommaScanState = { inBracket: false, parenDepth: 0, quote: 0 }
  let start = 0
  for (let i = 0, len = inner.length; i < len; i++) {
    const res = advanceCommaScan(inner.charCodeAt(i), state)
    if (res === 'skip') {
      i++
    } else if (res === 'err') {
      return null
    } else if (res === 'comma') {
      if (!pushTrimmedSegment(out, inner.slice(start, i))) {
        return null
      }
      start = i + 1
    }
  }
  if (state.inBracket || state.parenDepth !== 0 || state.quote !== 0) {
    return null
  }
  return pushTrimmedSegment(out, inner.slice(start)) ? out : null
}

function applyNotAttrItem(nm: RegExpExecArray, s: ParsedStep): boolean {
  const rawName = nm[3]!
  const name = asciiLower(rawName)
  if (rawName !== name) {
    return false
  }
  const op = (nm[4] || '') as AttrOp
  if (op === '') {
    ;(s.negAttrNames || (s.negAttrNames = [])).push(name)
    return true
  }
  const value = nm[5] ?? nm[6] ?? nm[7]!
  const rawFlag = nm[8]
  const caseFlag = rawFlag ? (asciiLower(rawFlag) as 'i' | 's') : undefined
  if (!isAlwaysEmptyAttr(op, value)) {
    ;(s.negAttrPreds || (s.negAttrPreds = [])).push({
      name,
      op,
      value,
      caseFlag,
    })
  }
  return true
}

export function applyNotClause(rawInner: string, s: ParsedStep): boolean {
  const items = splitSimpleListCommas(rawInner)
  if (!items || items.length > 8) {
    return false
  }
  for (let i = 0, len = items.length; i < len; i++) {
    const nm = RE_NOT_ITEM.exec(items[i]!)
    if (!nm) {
      return false
    }
    if (nm[1]) {
      s.negClasses[s.negClasses.length] = nm[1]
    } else if (nm[2]) {
      ;(s.negTags || (s.negTags = [])).push(asciiLower(nm[2]))
    } else if (nm[9]) {
      ;(s.negIds || (s.negIds = [])).push(nm[9])
    } else if (nm[10]) {
      s.negFormMask |= NOT_FORM_FLAG_BY_NAME[asciiLower(nm[10])]!
    } else if (!nm[3] || !applyNotAttrItem(nm, s)) {
      return false
    }
  }
  return true
}

function parseHasLeadComb(inner: string): {
  leadComb: 0 | 1 | 2 | 3
  idx: number
} {
  const firstCh = inner.charCodeAt(0)
  if (firstCh !== 62 && firstCh !== 43 && firstCh !== 126) {
    return { leadComb: 0, idx: 0 }
  }
  const leadComb: 1 | 2 | 3 = firstCh === 62 ? 1 : firstCh === 43 ? 2 : 3
  let idx = 1
  const len = inner.length
  while (idx < len && RE_CSS_SPACE.test(inner[idx]!)) {
    idx++
  }
  return { leadComb, idx }
}

function parseSingleHasBranch(
  branch: string,
  parseStepFn: (
    text: string,
    startIdx: number,
    allowHas: boolean,
  ) => { step: ParsedStep; nextIdx: number } | null,
): ParsedHasRel | null {
  const lead = parseHasLeadComb(branch)
  let idx = lead.idx
  const len = branch.length
  if (idx >= len) {
    return null
  }
  const steps: ParsedStep[] = []
  const combs: number[] = []
  while (idx < len) {
    const parsed = parseStepFn(branch, idx, false)
    if (!parsed) {
      return null
    }
    steps[steps.length] = parsed.step
    idx = parsed.nextIdx
    if (idx >= len) {
      break
    }
    RE_COMB_Y.lastIndex = idx
    const cm = RE_COMB_Y.exec(branch)
    idx = RE_COMB_Y.lastIndex
    if (!cm || idx >= len) {
      return null
    }
    const c = cm[1]
    combs[combs.length] = c === '>' ? 1 : c === '+' ? 2 : c === '~' ? 3 : 0
  }
  if (steps.length === 0 || steps.length > 8) {
    return null
  }
  return { leadComb: lead.leadComb, steps, combs }
}

export function applyHasChild(
  rawInner: string,
  s: ParsedStep,
  parseStepFn: (
    text: string,
    startIdx: number,
    allowHas: boolean,
  ) => { step: ParsedStep; nextIdx: number } | null,
): boolean {
  const parts = splitSimpleListCommas(rawInner)
  if (!parts || parts.length > 8) {
    return false
  }
  const branches: ParsedHasRel[] = []
  for (let i = 0, len = parts.length; i < len; i++) {
    const rel = parseSingleHasBranch(parts[i]!, parseStepFn)
    if (!rel) {
      return false
    }
    branches[i] = rel
  }
  ;(s.hasChild || (s.hasChild = [])).push(branches)
  return true
}
