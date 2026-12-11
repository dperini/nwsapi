import {
  bloomTmpHi,
  bloomTmpLo,
  computeBloomBits,
} from '../../cache/soa/bloom.mts'
import type { ParsedStep } from './plan/plan.mts'

const RE_TRIM = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g
const RE_OUTER_LOGICAL = /^:(?:is|where|matches)\(/i
const RE_LOGICAL_Y = /:(?:is|where|matches)\(/iy
const RE_ENDS_COMB_OR_SPACE = /[\t\n\f\r >+~]$/
const RE_STARTS_COMPOUND_PRED = /^[.#[:]/
const RE_BAD_SUFFIX = /^[a-zA-Z0-9_*-]/

interface ScanState {
  depth: number
  inBracket: boolean
  quote: string
}

interface LogicalCall {
  start: number
  openIdx: number
  closeIdx: number
}

function updateScanState(str: string, i: number, state: ScanState): number {
  const ch = str.charAt(i)
  if (state.quote !== '') {
    if (ch === '\\') {
      return i + 1
    }
    if (ch === state.quote) {
      state.quote = ''
    }
    return i
  }
  if (ch === '"' || ch === "'") {
    state.quote = ch
    return i
  }
  if (ch === '[') {
    state.inBracket = true
    return i
  }
  if (ch === ']') {
    if (!state.inBracket) {
      return -1
    }
    state.inBracket = false
    return i
  }
  if (!state.inBracket) {
    if (ch === '(') {
      state.depth++
    } else if (ch === ')') {
      if (state.depth === 0) {
        return -1
      }
      state.depth--
    }
  }
  return i
}

function unwrapOuterLogical(trimmed: string): string | null {
  let cur = trimmed
  for (;;) {
    const m = RE_OUTER_LOGICAL.exec(cur)
    if (!m) {
      return cur
    }
    const openIdx = m[0].length - 1
    const state: ScanState = { depth: 1, inBracket: false, quote: '' }
    const last = cur.length - 1
    let i = openIdx + 1
    for (; i <= last; i++) {
      i = updateScanState(cur, i, state)
      if (i < 0) {
        return null
      }
      if (state.depth === 0) {
        break
      }
    }
    if (state.depth !== 0 || state.inBracket || state.quote !== '') {
      return null
    }
    if (i < last) {
      return cur
    }
    cur = cur.slice(openIdx + 1, last).replace(RE_TRIM, '')
  }
}

function splitTopLevelCommas(source: string): string[] | null {
  if (!source) {
    return null
  }
  const out: string[] = []
  const state: ScanState = { depth: 0, inBracket: false, quote: '' }
  let segStart = 0
  for (let i = 0, len = source.length; i < len; i++) {
    const ch = source.charAt(i)
    if (
      ch === ',' &&
      state.depth === 0 &&
      !state.inBracket &&
      state.quote === ''
    ) {
      const seg = source.slice(segStart, i).replace(RE_TRIM, '')
      if (!seg) {
        return null
      }
      out[out.length] = seg
      segStart = i + 1
      continue
    }
    i = updateScanState(source, i, state)
    if (i < 0) {
      return null
    }
  }
  if (state.depth !== 0 || state.inBracket || state.quote !== '') {
    return null
  }
  const tail = source.slice(segStart).replace(RE_TRIM, '')
  if (!tail) {
    return null
  }
  out[out.length] = tail
  return out
}

function findSimpleCloseParen(str: string, openIdx: number): number | 'nested' {
  const state: ScanState = { depth: 1, inBracket: false, quote: '' }
  for (let i = openIdx + 1, len = str.length; i < len; i++) {
    const ch = str.charAt(i)
    if (ch === '(') {
      return 'nested'
    }
    i = updateScanState(str, i, state)
    if (i < 0) {
      return 'nested'
    }
    if (state.depth === 0) {
      return i
    }
  }
  return 'nested'
}

function findFirstLogicalCall(arm: string): LogicalCall | 'nested' | null {
  const state: ScanState = { depth: 0, inBracket: false, quote: '' }
  for (let i = 0, len = arm.length; i < len; i++) {
    if (
      state.depth === 0 &&
      !state.inBracket &&
      state.quote === '' &&
      arm.charCodeAt(i) === 58
    ) {
      RE_LOGICAL_Y.lastIndex = i
      const m = RE_LOGICAL_Y.exec(arm)
      if (m) {
        const openIdx = RE_LOGICAL_Y.lastIndex - 1
        const closeIdx = findSimpleCloseParen(arm, openIdx)
        return closeIdx === 'nested'
          ? 'nested'
          : { start: i, openIdx, closeIdx }
      }
    }
    i = updateScanState(arm, i, state)
    if (i < 0) {
      return null
    }
  }
  return null
}

function hasTopLevelCombinator(alt: string): boolean {
  const state: ScanState = { depth: 0, inBracket: false, quote: '' }
  for (let i = 0, len = alt.length; i < len; i++) {
    const ch = alt.charAt(i)
    if (
      !state.inBracket &&
      state.quote === '' &&
      (ch === '>' ||
        ch === '+' ||
        ch === '~' ||
        ch === ' ' ||
        ch === '\t' ||
        ch === '\n' ||
        ch === '\f' ||
        ch === '\r')
    ) {
      return true
    }
    i = updateScanState(alt, i, state)
    if (i < 0) {
      return true
    }
  }
  return false
}

function canConcatLogicalAlt(prefix: string, alt: string): boolean {
  if (prefix === '') {
    return true
  }
  if (hasTopLevelCombinator(alt)) {
    return false
  }
  return RE_ENDS_COMB_OR_SPACE.test(prefix) || RE_STARTS_COMPOUND_PRED.test(alt)
}

function expandArmLogical(
  arm: string,
  maxArms: number,
  out: string[],
): boolean {
  const queue: string[] = [arm]
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]!
    const hit = findFirstLogicalCall(cur)
    if (hit === 'nested') {
      return false
    }
    if (!hit) {
      if (out.length >= maxArms) {
        return false
      }
      out[out.length] = cur
      continue
    }
    const prefix = cur.slice(0, hit.start)
    const suffix = cur.slice(hit.closeIdx + 1)
    if (suffix !== '' && RE_BAD_SUFFIX.test(suffix)) {
      return false
    }
    const alts = splitTopLevelCommas(cur.slice(hit.openIdx + 1, hit.closeIdx))
    if (!alts || out.length + (queue.length - head) + alts.length > maxArms) {
      return false
    }
    for (let i = 0, len = alts.length; i < len; i++) {
      const alt = alts[i]!
      if (!canConcatLogicalAlt(prefix, alt)) {
        return false
      }
      queue[queue.length] = prefix + alt + suffix
    }
  }
  return true
}

/**
 * Expands top-level and single-level `:is()`/`:where()`/`:matches()` selector
 * arms, returning `null` if nested parens appear or `maxArms` is exceeded.
 */
export function expandSelectorArms(
  selector: string,
  maxArms: number,
): string[] | null {
  const trimmed = selector.replace(RE_TRIM, '')
  if (!trimmed) {
    return null
  }
  const source = unwrapOuterLogical(trimmed)
  if (!source) {
    return null
  }
  const rawArms = splitTopLevelCommas(source)
  if (!rawArms || rawArms.length > maxArms) {
    return null
  }
  const expanded: string[] = []
  for (let i = 0, len = rawArms.length; i < len; i++) {
    if (!expandArmLogical(rawArms[i]!, maxArms, expanded)) {
      return null
    }
  }
  return expanded
}

export function computeArmAncestorBloom(
  steps: ParsedStep[],
  combs: number[],
): [number, number] {
  let lo = 0
  let hi = 0
  for (let i = combs.length - 1; i >= 0; i--) {
    const c = combs[i]!
    if (c !== 0 && c !== 1) {
      continue
    }
    const st = steps[i]!
    if (st.tag !== null) {
      computeBloomBits(116, st.tag)
      lo = (lo | bloomTmpLo) >>> 0
      hi = (hi | bloomTmpHi) >>> 0
    }
    if (st.id !== null) {
      computeBloomBits(105, st.id)
      lo = (lo | bloomTmpLo) >>> 0
      hi = (hi | bloomTmpHi) >>> 0
    }
    for (let j = 0, cLen = st.posClasses.length; j < cLen; j++) {
      computeBloomBits(99, st.posClasses[j]!)
      lo = (lo | bloomTmpLo) >>> 0
      hi = (hi | bloomTmpHi) >>> 0
    }
  }
  return [lo, hi]
}
