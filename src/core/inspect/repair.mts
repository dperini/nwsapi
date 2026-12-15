import {
  asciiLower,
  getNodeDense,
  getOrBuildSoaSnapshot,
  getTagBucket,
} from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import { consumeNested } from '../set/specificity.mts'
import type { ScanState } from '../set/specificity.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { minimalSelectorOnSnap } from './minimal.mts'
import { computeStructuralSimHash, hammingDistance64 } from './simhash.mts'
import type { StructuralFingerprint } from './simhash.mts'

export { computeStructuralSimHash, hammingDistance64 }
export type { StructuralFingerprint }

export interface RepairSuggestion {
  selector: string
  reason: string
  matchCount: number
  distance: number
}

export interface RepairSelectorOptions {
  /**
   * Optional previously captured 64-bit Structural SimHash fingerprint for
   * Tier-2 structural self-healing when Tier-1 typo repair finds no match.
   */
  fingerprint?: StructuralFingerprint | null
  /**
   * Optional reference `Element` whose 64-bit Structural SimHash is computed
   * on the fly for Tier-2 structural self-healing.
   */
  reference?: Element | null
  /**
   * Maximum 64-bit Hamming distance (`0..64`) accepted by Tier-2 SimHash
   * repair (default: `14`).
   */
  maxHammingDistance?: number
}

/**
 * Computes bounded Levenshtein edit distance between two short identifier
 * strings, returning `maxDist + 1` early if exceeded.
 */
export function boundedEditDistance(
  a: string,
  b: string,
  maxDist: number,
): number {
  const aLen = a.length
  const bLen = b.length
  if (a === b) {
    return 0
  }
  if (Math.abs(aLen - bLen) > maxDist) {
    return maxDist + 1
  }
  if (aLen === 0) {
    return bLen
  }
  if (bLen === 0) {
    return aLen
  }
  const prev = new Int32Array(bLen + 1)
  const curr = new Int32Array(bLen + 1)
  for (let j = 0; j <= bLen; j++) {
    prev[j] = j
  }
  for (let i = 1; i <= aLen; i++) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    let rowMin = i
    for (let j = 1; j <= bLen; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      let v = prev[j]! + 1
      const ins = curr[j - 1]! + 1
      if (ins < v) {
        v = ins
      }
      const sub = prev[j - 1]! + cost
      if (sub < v) {
        v = sub
      }
      curr[j] = v
      if (v < rowMin) {
        rowMin = v
      }
    }
    if (rowMin > maxDist) {
      return maxDist + 1
    }
    for (let j = 0; j <= bLen; j++) {
      prev[j] = curr[j]!
    }
  }
  return prev[bLen]!
}

function findClosestTokens(
  token: string,
  candidates: Iterable<string>,
  maxDist: number,
): Array<{ token: string; distance: number }> {
  const lowerTok = asciiLower(token)
  const hits: Array<{ token: string; distance: number }> = []
  const arr = Array.from(candidates)
  for (let i = 0, len = arr.length; i < len; i++) {
    const cand = arr[i]!
    if (!cand || cand === token) {
      continue
    }
    const d = boundedEditDistance(lowerTok, asciiLower(cand), maxDist)
    if (d <= maxDist) {
      hits[hits.length] = { token: cand, distance: d }
    }
  }
  // Insertion sort by distance then lexicographic
  for (let i = 1, len = hits.length; i < len; i++) {
    const cur = hits[i]!
    let j = i - 1
    while (
      j >= 0 &&
      (hits[j]!.distance > cur.distance ||
        (hits[j]!.distance === cur.distance && hits[j]!.token > cur.token))
    ) {
      hits[j + 1] = hits[j]!
      j--
    }
    hits[j + 1] = cur
  }
  return hits.slice(0, 5)
}

interface TokenOccurrence {
  kind: 'class' | 'id' | 'tag'
  token: string
  start: number
  end: number
}

function readWordEnd(str: string, start: number, len: number): number {
  let end = start
  while (end < len && /[\w-]/.test(str.charAt(end))) {
    end++
  }
  return end
}

function isAsciiAlpha(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

function extractTokensForRepair(selector: string): TokenOccurrence[] {
  const out: TokenOccurrence[] = []
  const state: ScanState = { depthParen: 0, depthBracket: 0, quote: 0 }
  for (let i = 0, len = selector.length; i < len;) {
    const next = consumeNested(state, selector, i)
    if (next >= 0) {
      i = next
      continue
    }
    const c = selector.charCodeAt(i)
    if (c === 58) {
      // Skip pseudo name
      i = readWordEnd(selector, i + 1, len)
      continue
    }
    if (c === 46 || c === 35) {
      const start = i + 1
      const end = readWordEnd(selector, start, len)
      if (end > start) {
        out[out.length] = {
          kind: c === 46 ? 'class' : 'id',
          token: selector.slice(start, end),
          start,
          end,
        }
        i = end
        continue
      }
    } else if (isAsciiAlpha(c)) {
      const start = i
      const end = readWordEnd(selector, start, len)
      out[out.length] = {
        kind: 'tag',
        token: selector.slice(start, end),
        start,
        end,
      }
      i = end
      continue
    }
    i++
  }
  return out
}

function tableForKind(
  snap: SoaSnapshot,
  kind: TokenOccurrence['kind'],
): Map<string, number> {
  if (kind === 'class') {
    return snap.classIds
  }
  if (kind === 'id') {
    return snap.idIds
  }
  return snap.tagIds
}

function tryRepairCandidate(
  engine: EngineState,
  scope: EngineContext,
  selector: string,
  occ: TokenOccurrence,
  hit: { token: string; distance: number },
  seen: Set<string>,
): RepairSuggestion | null {
  const candidate =
    selector.slice(0, occ.start) + hit.token + selector.slice(occ.end)
  if (seen.has(candidate)) {
    return null
  }
  seen.add(candidate)
  let matchCount = 0
  try {
    matchCount = engine.select(candidate, scope).length
  } catch {
    return null
  }
  if (matchCount <= 0) {
    return null
  }
  const prefix = occ.kind === 'class' ? '.' : occ.kind === 'id' ? '#' : ''
  return {
    selector: candidate,
    reason: `Replaced unknown ${occ.kind} \`${prefix}${occ.token}\` with \`${prefix}${hit.token}\``,
    matchCount,
    distance: hit.distance,
  }
}

function sortSuggestions(suggestions: RepairSuggestion[]): RepairSuggestion[] {
  for (let i = 1, len = suggestions.length; i < len; i++) {
    const cur = suggestions[i]!
    let j = i - 1
    while (
      j >= 0 &&
      (suggestions[j]!.distance > cur.distance ||
        (suggestions[j]!.distance === cur.distance &&
          suggestions[j]!.matchCount < cur.matchCount))
    ) {
      suggestions[j + 1] = suggestions[j]!
      j--
    }
    suggestions[j + 1] = cur
  }
  return suggestions.slice(0, 5)
}

function suggestFromSnapshot(
  engine: EngineState,
  selector: string,
  scope: EngineContext,
  snap: SoaSnapshot,
): RepairSuggestion[] {
  const tokens = extractTokensForRepair(selector)
  const seen = new Set<string>()
  const suggestions: RepairSuggestion[] = []

  for (let i = 0, len = tokens.length; i < len; i++) {
    const occ = tokens[i]!
    const table = tableForKind(snap, occ.kind)
    const lookupKey = occ.kind === 'tag' ? asciiLower(occ.token) : occ.token
    if (table.has(lookupKey)) {
      continue
    }
    const maxDist = Math.max(1, Math.min(3, Math.ceil(occ.token.length / 3)))
    const closest = findClosestTokens(occ.token, table.keys(), maxDist)
    for (let j = 0, jLen = closest.length; j < jLen; j++) {
      const sug = tryRepairCandidate(
        engine,
        scope,
        selector,
        occ,
        closest[j]!,
        seen,
      )
      if (sug) {
        suggestions[suggestions.length] = sug
      }
    }
  }

  return sortSuggestions(suggestions)
}

const DEFAULT_SIMHASH_MAX_DIST = 14

function resolveSimHashBounds(snap: SoaSnapshot, scope: EngineContext) {
  const scopeDense =
    scope.nodeType === 1 ? (getNodeDense(snap, scope as Element) ?? -1) : -1
  const scopeStart = scopeDense >= 0 && snap.isDenseOrdered ? scopeDense + 1 : 0
  const scopeEnd =
    scopeDense >= 0 && snap.isDenseOrdered
      ? snap.subtreeEnd[scopeDense]!
      : snap.nodes.length
  return { scopeDense, scopeStart, scopeEnd }
}

function maybePushSimHashHit(
  snap: SoaSnapshot,
  scope: EngineContext,
  fp: StructuralFingerprint,
  maxDist: number,
  d: number,
  hits: Array<{ denseIdx: number; dist: number }>,
): void {
  if (snap.slotAlive !== null && snap.slotAlive[d] === 0) {
    return
  }
  const el = snap.nodes[d]!
  if (scope.nodeType === 1 && (el === scope || !scope.contains(el))) {
    return
  }
  const cand = computeStructuralSimHash(el)
  const dist = hammingDistance64(fp.lo, fp.hi, cand.lo, cand.hi)
  if (dist <= maxDist) {
    hits[hits.length] = { denseIdx: d, dist }
  }
}

function collectSimHashCandidates(
  snap: SoaSnapshot,
  scope: EngineContext,
  fp: StructuralFingerprint,
  maxDist: number,
): Array<{ denseIdx: number; dist: number }> {
  const { scopeStart, scopeEnd } = resolveSimHashBounds(snap, scope)
  const wantTagId = fp.tag ? (snap.tagIds.get(asciiLower(fp.tag)) ?? 0) : 0
  const bucket = wantTagId > 0 ? getTagBucket(snap, wantTagId) : undefined
  const hits: Array<{ denseIdx: number; dist: number }> = []

  if (bucket !== undefined && bucket.length > 0) {
    for (let i = 0, len = bucket.length; i < len; i++) {
      const d = bucket[i]!
      if (!snap.isDenseOrdered || (d >= scopeStart && d < scopeEnd)) {
        maybePushSimHashHit(snap, scope, fp, maxDist, d, hits)
      }
    }
  }
  if (hits.length === 0) {
    for (let d = scopeStart; d < scopeEnd; d++) {
      maybePushSimHashHit(snap, scope, fp, maxDist, d, hits)
    }
  }

  hits.sort((a, b) => a.dist - b.dist || a.denseIdx - b.denseIdx)
  return hits.slice(0, 5)
}

function suggestFromSimHash(
  engine: EngineState,
  scope: EngineContext,
  snap: SoaSnapshot,
  fp: StructuralFingerprint,
  maxDist: number,
): RepairSuggestion[] {
  const hits = collectSimHashCandidates(snap, scope, fp, maxDist)
  if (hits.length === 0) {
    return []
  }
  const scopeDense =
    scope.nodeType === 1 ? (getNodeDense(snap, scope as Element) ?? -1) : -1
  const scopeStart = scopeDense >= 0 ? scopeDense + 1 : 0
  const scopeEnd =
    scopeDense >= 0 && snap.isDenseOrdered
      ? snap.subtreeEnd[scopeDense]!
      : snap.nodes.length
  const out: RepairSuggestion[] = []
  const seen = new Set<string>()
  for (let i = 0, len = hits.length; i < len; i++) {
    const hit = hits[i]!
    const el = snap.nodes[hit.denseIdx]!
    const selector = minimalSelectorOnSnap(
      engine,
      el,
      scope,
      snap,
      scopeStart,
      scopeEnd,
      hit.denseIdx,
      true,
    )
    if (seen.has(selector)) {
      continue
    }
    seen.add(selector)
    out[out.length] = {
      selector,
      reason: `Structural SimHash match (Hamming distance ${hit.dist}/64)`,
      matchCount: 1,
      distance: hit.dist,
    }
  }
  return out
}

/**
 * Suggests fuzzy selector repairs against the live SoA document index when a
 * selector returns zero matches due to a typo in a tag, class, or ID token,
 * with opt-in Tier-2 64-bit Structural SimHash self-healing.
 */
export function repairSelector(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
  options?: RepairSelectorOptions,
): RepairSuggestion[] {
  const scope: EngineContext = context || engine.doc
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
  if (!snap) {
    return []
  }
  const tier1 = suggestFromSnapshot(engine, selector, scope, snap)
  if (tier1.length > 0) {
    return tier1
  }
  const fp =
    options?.fingerprint ??
    (options?.reference ? computeStructuralSimHash(options.reference) : null)
  if (fp === null) {
    return tier1
  }
  const maxDist = options?.maxHammingDistance ?? DEFAULT_SIMHASH_MAX_DIST
  return suggestFromSimHash(engine, scope, snap, fp, maxDist)
}
