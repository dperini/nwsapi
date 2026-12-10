import { getOrBuildSoaSnapshot, asciiLower } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import { consumeNested } from '../set/specificity.mts'
import type { ScanState } from '../set/specificity.mts'
import type { EngineContext, EngineState } from '../state/types.mts'

export interface RepairSuggestion {
  selector: string
  reason: string
  matchCount: number
  distance: number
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

/**
 * Suggests fuzzy selector repairs against the live SoA document index when a
 * selector returns zero matches due to a typo in a tag, class, or ID token.
 */
export function repairSelector(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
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
  return suggestFromSnapshot(engine, selector, scope, snap)
}
