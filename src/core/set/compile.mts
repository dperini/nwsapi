import { hashBloomBits } from '../cache/soa/bloom.mts'
import { asciiLower } from '../cache/soa/snapshot.mts'
import { extractRuleSetDeps } from './deps.mts'
import type { RuleSetDeps } from './deps.mts'
import type { ScanState, Specificity } from './specificity.mts'
import {
  computeSpecificity,
  consumeNested,
  splitTopLevelCommas,
} from './specificity.mts'

export type { RuleSetDeps }

export interface RuleKeyInfo {
  bucketKind: 'id' | 'class' | 'tag' | 'universal'
  bucketKey: string
  ancestorBloomLo: number
  ancestorBloomHi: number
  combinators: string[]
  compounds: string[]
}

export interface CompiledRuleArm {
  index: number
  selector: string
  branch: string
  specificity: Specificity
  bucketKind: 'id' | 'class' | 'tag' | 'universal'
  bucketKey: string
  ancestorBloomLo: number
  ancestorBloomHi: number
  hasCombinator: boolean
  /**
   * Pure single-compound simple predicate (only tag/id/class, no attr/pseudo).
   */
  simpleTag: string | null
  simpleIds: string[]
  simpleClasses: string[]
  isSimpleCompound: boolean
}

function isSpaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13
}

function isCombinatorStart(c: number): boolean {
  return isSpaceCode(c) || c === 62 || c === 43 || c === 126
}

function readCombinatorSpan(
  trimmed: string,
  start: number,
  len: number,
): { comb: string; next: number } {
  let comb = ' '
  let j = start
  while (j < len) {
    const cj = trimmed.charCodeAt(j)
    if (cj === 62 || cj === 43 || cj === 126) {
      comb = trimmed.charAt(j)
      j++
    } else if (isSpaceCode(cj)) {
      j++
    } else {
      break
    }
  }
  return { comb, next: j }
}

/**
 * Splits a single complex selector into its sequence of compound segments and
 * the combinators (`' '`, `'>'`, `'+'`, `'~'`) connecting them.
 */
export function splitComplexSelector(branch: string): {
  compounds: string[]
  combinators: string[]
} {
  const compounds: string[] = []
  const combinators: string[] = []
  const state: ScanState = { depthParen: 0, depthBracket: 0, quote: 0 }
  let start = 0
  const trimmed = branch.trim()
  const len = trimmed.length

  for (let i = 0; i < len;) {
    const next = consumeNested(state, trimmed, i)
    if (next >= 0) {
      i = next
      continue
    }
    if (isCombinatorStart(trimmed.charCodeAt(i))) {
      const seg = trimmed.slice(start, i).trim()
      if (seg) {
        compounds[compounds.length] = seg
      }
      const span = readCombinatorSpan(trimmed, i, len)
      if (compounds.length > 0 && span.next < len) {
        combinators[combinators.length] = span.comb
      }
      start = span.next
      i = span.next
      continue
    }
    i++
  }
  const tail = trimmed.slice(start).trim()
  if (tail) {
    compounds[compounds.length] = tail
  }
  return { compounds, combinators }
}

function isAsciiIdentChar(nc: number): boolean {
  return (
    (nc >= 65 && nc <= 90) ||
    (nc >= 97 && nc <= 122) ||
    (nc >= 48 && nc <= 57) ||
    nc === 45 ||
    nc === 95
  )
}

function readTokenEnd(
  compound: string,
  start: number,
  len: number,
  allowNonAscii: boolean,
): number {
  let end = start
  while (end < len) {
    const nc = compound.charCodeAt(end)
    if (isAsciiIdentChar(nc) || (allowNonAscii && nc >= 128)) {
      end++
    } else {
      break
    }
  }
  return end
}

function skipPseudoName(compound: string, i: number, len: number): number {
  let pos = i + 1
  if (pos < len && compound.charCodeAt(pos) === 58) {
    pos++
  }
  return readTokenEnd(compound, pos, len, false)
}

function extractCompoundTokens(compound: string): {
  tag: string | null
  ids: string[]
  classes: string[]
} {
  let tag: string | null = null
  const ids: string[] = []
  const classes: string[] = []
  const state: ScanState = { depthParen: 0, depthBracket: 0, quote: 0 }
  const len = compound.length

  for (let i = 0; i < len;) {
    const next = consumeNested(state, compound, i)
    if (next >= 0) {
      i = next
      continue
    }
    const c = compound.charCodeAt(i)
    if (c === 58) {
      // Skip pseudo name (keep paren tracking for its argument)
      i = skipPseudoName(compound, i, len)
      continue
    }
    if (c === 35 || c === 46) {
      const start = i + 1
      const end = readTokenEnd(compound, start, len, true)
      const tok = compound.slice(start, end)
      if (tok) {
        const target = c === 35 ? ids : classes
        target[target.length] = tok
      }
      i = end
      continue
    }
    if (i === 0 && c !== 42) {
      const end = readTokenEnd(compound, i, len, false)
      if (end > i) {
        tag = asciiLower(compound.slice(i, end))
        i = end
        continue
      }
    }
    i++
  }
  return { tag, ids, classes }
}

/**
 * Analyzes a selector branch to determine its rightmost lookup bucket and
 * required strict-ancestor Bloom bits (from ancestor ` ` / `>` compounds).
 */
export function analyzeSelectorBranch(branch: string): RuleKeyInfo {
  const { compounds, combinators } = splitComplexSelector(branch)
  if (compounds.length === 0) {
    return {
      bucketKind: 'universal',
      bucketKey: '*',
      ancestorBloomLo: 0,
      ancestorBloomHi: 0,
      combinators,
      compounds,
    }
  }
  const rightmost = extractCompoundTokens(compounds[compounds.length - 1]!)
  let bucketKind: RuleKeyInfo['bucketKind'] = 'universal'
  let bucketKey = '*'
  if (rightmost.ids.length > 0) {
    bucketKind = 'id'
    bucketKey = rightmost.ids[0]!
  } else if (rightmost.classes.length > 0) {
    bucketKind = 'class'
    bucketKey = rightmost.classes[0]!
  } else if (rightmost.tag !== null) {
    bucketKind = 'tag'
    bucketKey = rightmost.tag
  }

  // Compute strict-ancestor Bloom filter from every compound whose outgoing
  // combinator is descendant (' ') or child ('>'). Sibling combinators ('+',
  // '~') step sideways to siblings/uncles, which are NOT ancestors of the subject.
  let bloomLo = 0
  let bloomHi = 0
  for (let i = combinators.length - 1; i >= 0; i--) {
    const comb = combinators[i]!
    if (comb !== ' ' && comb !== '>') {
      continue
    }
    const toks = extractCompoundTokens(compounds[i]!)
    if (toks.tag) {
      const b = hashBloomBits(116, toks.tag)
      bloomLo = (bloomLo | b[0]) >>> 0
      bloomHi = (bloomHi | b[1]) >>> 0
    }
    for (let j = 0, jLen = toks.ids.length; j < jLen; j++) {
      const b = hashBloomBits(105, toks.ids[j]!)
      bloomLo = (bloomLo | b[0]) >>> 0
      bloomHi = (bloomHi | b[1]) >>> 0
    }
    for (let j = 0, jLen = toks.classes.length; j < jLen; j++) {
      const b = hashBloomBits(99, toks.classes[j]!)
      bloomLo = (bloomLo | b[0]) >>> 0
      bloomHi = (bloomHi | b[1]) >>> 0
    }
  }

  return {
    bucketKind,
    bucketKey,
    ancestorBloomLo: bloomLo,
    ancestorBloomHi: bloomHi,
    combinators,
    compounds,
  }
}

export interface CompiledRuleBuckets {
  selectors: string[]
  arms: CompiledRuleArm[]
  byId: Map<string, CompiledRuleArm[]>
  byClass: Map<string, CompiledRuleArm[]>
  byTag: Map<string, CompiledRuleArm[]>
  universal: CompiledRuleArm[]
  deps: RuleSetDeps
}

function pushBucket(
  map: Map<string, CompiledRuleArm[]>,
  key: string,
  arm: CompiledRuleArm,
): void {
  let list = map.get(key)
  if (!list) {
    list = []
    map.set(key, list)
  }
  list[list.length] = arm
}

/**
 * Compiles a list of CSS selectors into rightmost-key indexed buckets ready
 * for single-pass evaluation.
 */
export function buildRuleBuckets(
  selectors: readonly string[],
): CompiledRuleBuckets {
  const byId = new Map<string, CompiledRuleArm[]>()
  const byClass = new Map<string, CompiledRuleArm[]>()
  const byTag = new Map<string, CompiledRuleArm[]>()
  const universal: CompiledRuleArm[] = []
  const arms: CompiledRuleArm[] = []
  const copy: string[] = []

  for (let i = 0, len = selectors.length; i < len; i++) {
    const raw = selectors[i]!
    copy[i] = raw
    const branches = splitTopLevelCommas(raw)
    for (let b = 0, bLen = branches.length; b < bLen; b++) {
      const branch = branches[b]!
      const info = analyzeSelectorBranch(branch)
      const isSimpleCompound =
        info.combinators.length === 0 &&
        info.compounds.length === 1 &&
        !branch.includes('[') &&
        !branch.includes(':') &&
        !branch.includes('\\') &&
        !branch.includes('*')
      const simpleToks = isSimpleCompound
        ? extractCompoundTokens(info.compounds[0]!)
        : { tag: null, ids: [], classes: [] }
      const arm: CompiledRuleArm = {
        index: i,
        selector: raw,
        branch,
        specificity: computeSpecificity(branch),
        bucketKind: info.bucketKind,
        bucketKey: info.bucketKey,
        ancestorBloomLo: info.ancestorBloomLo,
        ancestorBloomHi: info.ancestorBloomHi,
        hasCombinator: info.combinators.length > 0,
        simpleTag: simpleToks.tag,
        simpleIds: simpleToks.ids,
        simpleClasses: simpleToks.classes,
        isSimpleCompound,
      }
      arms[arms.length] = arm
      if (arm.bucketKind === 'id') {
        pushBucket(byId, arm.bucketKey, arm)
      } else if (arm.bucketKind === 'class') {
        pushBucket(byClass, arm.bucketKey, arm)
      } else if (arm.bucketKind === 'tag') {
        pushBucket(byTag, arm.bucketKey, arm)
      } else {
        universal[universal.length] = arm
      }
    }
  }

  return {
    selectors: copy,
    arms,
    byId,
    byClass,
    byTag,
    universal,
    deps: extractRuleSetDeps(copy, arms),
  }
}
