import { getComposedSoaSnapshot } from '../cache/soa/composed.mts'
import type { ComposedSoaSnapshot } from '../cache/soa/composed.mts'
import { isShadowRoot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'

interface DelimiterState {
  paren: number
  bracket: number
  quote: number
}

function stepDelimiter(state: DelimiterState, ch: number): number {
  if (state.quote !== 0) {
    if (ch === 92 /* '\\' */) {
      return 1
    }
    if (ch === state.quote) {
      state.quote = 0
    }
    return 0
  }
  if (ch === 34 || ch === 39) {
    state.quote = ch
  } else if (ch === 40) {
    state.paren++
  } else if (ch === 41 && state.paren > 0) {
    state.paren--
  } else if (ch === 91) {
    state.bracket++
  } else if (ch === 93 && state.bracket > 0) {
    state.bracket--
  }
  return 0
}

function splitTopLevelCommas(selector: string): string[] {
  const parts: string[] = []
  const state: DelimiterState = { paren: 0, bracket: 0, quote: 0 }
  let start = 0
  for (let i = 0, len = selector.length; i < len; i++) {
    const ch = selector.charCodeAt(i)
    if (
      state.quote === 0 &&
      state.paren === 0 &&
      state.bracket === 0 &&
      ch === 44 /* ',' */
    ) {
      const seg = selector.slice(start, i).trim()
      if (seg) {
        parts[parts.length] = seg
      }
      start = i + 1
      continue
    }
    i += stepDelimiter(state, ch)
  }
  const tail = selector.slice(start).trim()
  if (tail) {
    parts[parts.length] = tail
  }
  return parts
}

/**
 * Splits a selector arm on the `>>>` shadow-piercing combinator outside
 * strings, attribute brackets, and pseudo parentheses. Returns `null` when the
 * arm contains no `>>>` combinator.
 */
export function splitDeepSegments(arm: string): string[] | null {
  if (arm.indexOf('>>>') === -1) {
    return null
  }
  const segments: string[] = []
  const state: DelimiterState = { paren: 0, bracket: 0, quote: 0 }
  let start = 0
  let found = false
  for (let i = 0, len = arm.length; i < len; i++) {
    const ch = arm.charCodeAt(i)
    if (
      state.quote === 0 &&
      state.paren === 0 &&
      state.bracket === 0 &&
      ch === 62 /* '>' */ &&
      i + 2 < len &&
      arm.charCodeAt(i + 1) === 62 &&
      arm.charCodeAt(i + 2) === 62
    ) {
      found = true
      const seg = arm.slice(start, i).trim()
      if (!seg) {
        return []
      }
      segments[segments.length] = seg
      i += 2
      start = i + 1
      continue
    }
    i += stepDelimiter(state, ch)
  }
  if (!found) {
    return null
  }
  const tail = arm.slice(start).trim()
  if (!tail) {
    return []
  }
  segments[segments.length] = tail
  return segments
}

function resolveScopeDoc(
  engine: EngineState,
  context?: EngineContext | null,
): Document {
  const scope = context || engine.doc
  if (scope.nodeType === 9) {
    return scope as Document
  }
  if (isShadowRoot(scope)) {
    return (
      (scope as ShadowRoot).host?.ownerDocument ||
      scope.ownerDocument ||
      engine.doc
    )
  }
  return scope.ownerDocument || engine.doc
}

function composedScanLimit(snap: ComposedSoaSnapshot, anc: number): number {
  let top = anc
  let host = snap.shadowHostIdx[top]!
  while (host >= 0) {
    top = host
    host = snap.shadowHostIdx[top]!
  }
  return snap.shadowSubtreeEnd[top]!
}

function resolveScopeRange(
  snap: ComposedSoaSnapshot,
  scope: EngineContext,
): {
  start: number
  end: number
  excludeStart: boolean
  ancestorIdx: number
} | null {
  if (scope.nodeType === 9) {
    return {
      start: 0,
      end: snap.nodes.length,
      excludeStart: false,
      ancestorIdx: -1,
    }
  }
  if (isShadowRoot(scope)) {
    const tId = snap.rootToTreeId.get(scope as ShadowRoot)
    if (tId === undefined) {
      return null
    }
    const hostIdx = snap.treeHostIdx[tId]!
    return {
      start: snap.treeStart[tId]!,
      end: hostIdx >= 0 ? composedScanLimit(snap, hostIdx) : snap.treeEnd[tId]!,
      excludeStart: false,
      ancestorIdx: -1,
    }
  }
  if (scope.nodeType === 1) {
    const idx = snap.nodeToIdx.get(scope as Element)
    if (idx === undefined) {
      return null
    }
    return {
      start: idx,
      end: composedScanLimit(snap, idx),
      excludeStart: true,
      ancestorIdx: idx,
    }
  }
  return null
}

function isComposedDescendant(
  snap: ComposedSoaSnapshot,
  ancestorIdx: number,
  candidateIdx: number,
): boolean {
  if (candidateIdx <= ancestorIdx) {
    return false
  }
  let cur = snap.composedParentIdx[candidateIdx]!
  while (cur >= 0) {
    if (cur === ancestorIdx) {
      return true
    }
    if (cur < ancestorIdx) {
      return false
    }
    cur = snap.composedParentIdx[cur]!
  }
  return false
}

function matchInRange(
  engine: EngineState,
  snap: ComposedSoaSnapshot,
  selector: string,
  start: number,
  end: number,
  ancestorIdx: number,
  scopeTreeId: number,
): number[] {
  const matched: number[] = []
  const nodes = snap.nodes
  const treeId = snap.treeId
  for (let i = start; i < end; i++) {
    if (ancestorIdx >= 0 && !isComposedDescendant(snap, ancestorIdx, i)) {
      continue
    }
    if (
      scopeTreeId > 0 &&
      treeId[i] !== scopeTreeId &&
      !isWithinTreeRoot(snap, scopeTreeId, i)
    ) {
      continue
    }
    if (engine.matchPublic(selector, nodes[i]!)) {
      matched[matched.length] = i
    }
  }
  return matched
}

function isWithinTreeRoot(
  snap: ComposedSoaSnapshot,
  scopeTreeId: number,
  candidateIdx: number,
): boolean {
  const tStart = snap.treeStart[scopeTreeId]!
  const tEnd = snap.treeEnd[scopeTreeId]!
  if (candidateIdx >= tStart && candidateIdx < tEnd) {
    return true
  }
  let cur = snap.composedParentIdx[candidateIdx]!
  while (cur >= 0) {
    if (cur >= tStart && cur < tEnd) {
      return true
    }
    cur = snap.composedParentIdx[cur]!
  }
  return false
}

function evalDeepArm(
  engine: EngineState,
  snap: ComposedSoaSnapshot,
  arm: string,
  start: number,
  end: number,
  ancestorIdx: number,
  scopeTreeId: number,
): number[] {
  const segments = splitDeepSegments(arm)
  if (segments === null) {
    return matchInRange(engine, snap, arm, start, end, ancestorIdx, scopeTreeId)
  }
  if (segments.length === 0) {
    engine.emit("'" + arm + "'" + engine.qsInvalid)
    return []
  }
  let current = matchInRange(
    engine,
    snap,
    segments[0]!,
    start,
    end,
    ancestorIdx,
    scopeTreeId,
  )
  const nodes = snap.nodes
  for (let s = 1, sLen = segments.length; s < sLen; s++) {
    const cLen = current.length
    if (cLen === 0) {
      break
    }
    const seg = segments[s]!
    const seen = new Uint8Array(nodes.length)
    let minHit = nodes.length
    let maxHit = -1
    for (let c = 0; c < cLen; c++) {
      const anc = current[c]!
      const limit = composedScanLimit(snap, anc)
      for (let d = anc + 1; d < limit; d++) {
        if (seen[d] !== 0) {
          continue
        }
        if (
          isComposedDescendant(snap, anc, d) &&
          engine.matchPublic(seg, nodes[d]!)
        ) {
          seen[d] = 1
          if (d < minHit) {
            minHit = d
          }
          if (d > maxHit) {
            maxHit = d
          }
        }
      }
    }
    const nextMatched: number[] = []
    for (let d = minHit; d <= maxHit; d++) {
      if (seen[d] === 1) {
        nextMatched[nextMatched.length] = d
      }
    }
    current = nextMatched
  }
  return current
}

function collectSingleArmDeep(
  engine: EngineState,
  snap: ComposedSoaSnapshot,
  arm: string,
  start: number,
  end: number,
  ancestorIdx: number,
  scopeTreeId: number,
  callback?: (element: Element) => unknown,
): Element[] {
  const nodes = snap.nodes
  const indices = evalDeepArm(
    engine,
    snap,
    arm,
    start,
    end,
    ancestorIdx,
    scopeTreeId,
  )
  const out: Element[] = []
  for (let i = 0, len = indices.length; i < len; i++) {
    const el = nodes[indices[i]!]!
    out[i] = el
    if (callback && callback(el) === false) {
      break
    }
  }
  return out
}

function collectMultiArmDeep(
  engine: EngineState,
  snap: ComposedSoaSnapshot,
  arms: string[],
  start: number,
  end: number,
  ancestorIdx: number,
  scopeTreeId: number,
  callback?: (element: Element) => unknown,
): Element[] {
  const nodes = snap.nodes
  const bitmask = new Uint8Array(nodes.length)
  for (let a = 0, aLen = arms.length; a < aLen; a++) {
    const indices = evalDeepArm(
      engine,
      snap,
      arms[a]!,
      start,
      end,
      ancestorIdx,
      scopeTreeId,
    )
    for (let i = 0, len = indices.length; i < len; i++) {
      bitmask[indices[i]!] = 1
    }
  }
  const out: Element[] = []
  for (let i = start; i < end; i++) {
    if (bitmask[i] === 1) {
      const el = nodes[i]!
      out[out.length] = el
      if (callback) {
        callback(el)
      }
    }
  }
  return out
}

/**
 * Selects elements across the unified composed tree (`Document` + all open
 * `ShadowRoot`s) with support for the `>>>` shadow-piercing combinator.
 */
export function selectDeep(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
  callback?: (element: Element) => unknown,
): Element[] {
  if (typeof selector !== 'string') {
    engine.emit(engine.qsNotArgs, TypeError)
    return []
  }
  const trimmed = selector.trim()
  if (!trimmed) {
    engine.emit("'" + selector + "'" + engine.qsInvalid)
    return []
  }
  const scope: EngineContext = context || engine.doc
  const snap = getComposedSoaSnapshot(
    resolveScopeDoc(engine, scope),
    engine.primordials.MapCtor || Map,
    engine.primordials.WeakMapCtor || WeakMap,
  )
  const range = resolveScopeRange(snap, scope)
  if (!range) {
    return []
  }
  const start = range.excludeStart ? range.start + 1 : range.start
  if (start >= range.end) {
    return []
  }
  const arms = splitTopLevelCommas(trimmed)
  if (arms.length === 0) {
    engine.emit("'" + selector + "'" + engine.qsInvalid)
    return []
  }
  const scopeTreeId = isShadowRoot(scope)
    ? snap.rootToTreeId.get(scope as ShadowRoot) || 0
    : 0
  return arms.length === 1
    ? collectSingleArmDeep(
        engine,
        snap,
        arms[0]!,
        start,
        range.end,
        range.ancestorIdx,
        scopeTreeId,
        callback,
      )
    : collectMultiArmDeep(
        engine,
        snap,
        arms,
        start,
        range.end,
        range.ancestorIdx,
        scopeTreeId,
        callback,
      )
}

/**
 * Returns the first element matching `selector` across the unified composed
 * tree (`Document` + all open `ShadowRoot`s), supporting `>>>`.
 */
export function firstDeep(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
  callback?: (element: Element) => unknown,
): Element | null {
  const hits = selectDeep(engine, selector, context)
  if (hits.length === 0) {
    return null
  }
  const hit = hits[0]!
  if (callback) {
    callback(hit)
  }
  return hit
}
