import { asciiLower, getNodeDense } from './snapshot.mts'
import type { SoaMutationSummary, SoaSnapshot, SoaStateCell } from './types.mts'

function diffElementsWithSet(
  prev: readonly Element[],
  next: readonly Element[],
): { added: Element[]; removed: Element[] } {
  const prevSet = new Set<Element>(prev)
  const nextSet = new Set<Element>(next)
  const added: Element[] = []
  const removed: Element[] = []
  for (let i = 0, len = next.length; i < len; i++) {
    const el = next[i]!
    if (!prevSet.has(el)) {
      added[added.length] = el
    }
  }
  for (let i = 0, len = prev.length; i < len; i++) {
    const el = prev[i]!
    if (!nextSet.has(el)) {
      removed[removed.length] = el
    }
  }
  return { added, removed }
}

function orderKeyAt(
  snap: SoaSnapshot,
  enterKey: Float64Array | null,
  list: readonly Element[],
  idx: number,
): number | undefined {
  if (idx >= list.length) {
    return undefined
  }
  const d = getNodeDense(snap, list[idx]!)
  if (d === undefined) {
    return undefined
  }
  return enterKey !== null ? enterKey[d]! : d
}

function drainOrderedTail(
  snap: SoaSnapshot,
  enterKey: Float64Array | null,
  list: readonly Element[],
  startIdx: number,
  initialKey: number | undefined,
  initialLast: number,
  out: Element[],
): boolean {
  let i = startIdx
  let k = initialKey
  let last = initialLast
  for (const len = list.length; i < len;) {
    if (k === undefined || k <= last) {
      return false
    }
    out[out.length] = list[i]!
    last = k
    k = orderKeyAt(snap, enterKey, list, ++i)
  }
  return true
}

function mergeOrderedMismatch(
  snap: SoaSnapshot,
  enterKey: Float64Array | null,
  prev: readonly Element[],
  next: readonly Element[],
  piStart: number,
  niStart: number,
  added: Element[],
  removed: Element[],
): boolean {
  const pLen = prev.length
  const nLen = next.length
  let pi = piStart
  let ni = niStart
  let lastPk = -1
  let lastNk = -1
  let pk = pi < pLen ? orderKeyAt(snap, enterKey, prev, pi) : undefined
  let nk = ni < nLen ? orderKeyAt(snap, enterKey, next, ni) : undefined
  while (pi < pLen && ni < nLen) {
    const pe = prev[pi]!
    const ne = next[ni]!
    if (pe === ne) {
      lastPk = pk!
      lastNk = nk!
      pk = orderKeyAt(snap, enterKey, prev, ++pi)
      nk = orderKeyAt(snap, enterKey, next, ++ni)
      continue
    }
    if (
      pk === undefined ||
      nk === undefined ||
      pk <= lastPk ||
      nk <= lastNk ||
      pk === nk
    ) {
      return false
    }
    if (pk < nk) {
      removed[removed.length] = pe
      lastPk = pk
      pk = orderKeyAt(snap, enterKey, prev, ++pi)
    } else {
      added[added.length] = ne
      lastNk = nk
      nk = orderKeyAt(snap, enterKey, next, ++ni)
    }
  }
  return (
    drainOrderedTail(snap, enterKey, prev, pi, pk, lastPk, removed) &&
    drainOrderedTail(snap, enterKey, next, ni, nk, lastNk, added)
  )
}

function diffElementsOrdered(
  prev: readonly Element[],
  next: readonly Element[],
  snap: SoaSnapshot,
): { added: Element[]; removed: Element[] } | null {
  const pLen = prev.length
  const nLen = next.length
  const added: Element[] = []
  const removed: Element[] = []
  let pi = 0
  let ni = 0
  while (pi < pLen && ni < nLen && prev[pi] === next[ni]) {
    pi++
    ni++
  }
  if (pi === pLen && ni === nLen) {
    return { added: [], removed: [] }
  }
  if (
    !mergeOrderedMismatch(
      snap,
      snap.enterKey,
      prev,
      next,
      pi,
      ni,
      added,
      removed,
    )
  ) {
    return null
  }
  return { added, removed }
}

export function diffWatchElements(
  prev: readonly Element[],
  next: readonly Element[],
  snap: SoaSnapshot | null,
): { added: Element[]; removed: Element[] } {
  if (prev.length === 0) {
    return { added: next.slice(), removed: [] }
  }
  if (next.length === 0) {
    return { added: [], removed: prev.slice() }
  }
  if (snap !== null) {
    const ordered = diffElementsOrdered(prev, next, snap)
    if (ordered !== null) {
      return ordered
    }
  }
  return diffElementsWithSet(prev, next)
}

export function createEmptyHookSummary(): SoaMutationSummary {
  return {
    classDiffLo: 0,
    classDiffHi: 0,
    classOverflowChanged: false,
    hasNonClassAttr: false,
    hasChildList: false,
    attrNames: new Set<string>(),
    empty: true,
  }
}

export function recordHookAttrSummary(
  summary: SoaMutationSummary,
  isClassToken: boolean,
  arg: Node | string | null,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
): void {
  summary.empty = false
  if (isClassToken) {
    summary.classDiffLo |= diffLo
    summary.classDiffHi |= diffHi
    if (overflowChanged) {
      summary.classOverflowChanged = true
    }
    if (summary.attrNames !== null && summary.attrNames !== undefined) {
      summary.attrNames.add('class')
    }
    return
  }
  const attrName =
    typeof arg === 'string' && arg.length > 0 ? asciiLower(arg) : null
  if (attrName === 'class') {
    summary.classDiffLo |= diffLo
    summary.classDiffHi |= diffHi
    if (overflowChanged) {
      summary.classOverflowChanged = true
    }
    if (summary.attrNames !== null && summary.attrNames !== undefined) {
      summary.attrNames.add('class')
    }
    return
  }
  summary.hasNonClassAttr = true
  if (attrName === null) {
    summary.attrNames = null
  } else if (summary.attrNames !== null && summary.attrNames !== undefined) {
    summary.attrNames.add(attrName)
  }
}

export function mergeHookDrainSummary(
  cell: SoaStateCell,
  fromVer: number,
  toVer: number,
  summary: SoaMutationSummary | null,
): void {
  const prev = cell.lastHookSummary
  if (prev !== null && prev !== undefined && prev.toVer === fromVer) {
    if (prev.summary === null || summary === null) {
      cell.lastHookSummary = {
        fromVer: prev.fromVer,
        toVer,
        summary: null,
        consumed: 0,
      }
      return
    }
    const merged = prev.summary
    if (!summary.empty) {
      merged.empty = false
      merged.classDiffLo |= summary.classDiffLo
      merged.classDiffHi |= summary.classDiffHi
      if (summary.classOverflowChanged) {
        merged.classOverflowChanged = true
      }
      if (summary.hasChildList) {
        merged.hasChildList = true
      }
      if (summary.hasNonClassAttr) {
        merged.hasNonClassAttr = true
      }
      if (summary.attrNames === null) {
        merged.attrNames = null
      } else if (
        merged.attrNames !== null &&
        merged.attrNames !== undefined &&
        summary.attrNames !== undefined
      ) {
        summary.attrNames.forEach(a => {
          merged.attrNames!.add(a)
        })
      }
    }
    cell.lastHookSummary = {
      fromVer: prev.fromVer,
      toVer,
      summary: merged,
      consumed: 0,
    }
    return
  }
  cell.lastHookSummary = { fromVer, toVer, summary, consumed: 0 }
}

export function attrNamesAffectDeps(
  attrNames: Set<string> | null | undefined,
  idsSize: number,
  attrs: Set<string>,
  usesFormOrState: boolean,
  formStateAttrs: Set<string>,
): boolean {
  if (attrNames === null || attrNames === undefined) {
    return true
  }
  let matched = false
  attrNames.forEach(lower => {
    if (matched) {
      return
    }
    if (lower === 'id') {
      if (idsSize > 0 || attrs.has('id')) {
        matched = true
      }
    } else if (
      attrs.has(lower) ||
      (usesFormOrState && formStateAttrs.has(lower))
    ) {
      matched = true
    }
  })
  return matched
}

export function consumeHookWatchSummary(
  cell: SoaStateCell,
  fromVer: number,
  toVer: number,
): SoaMutationSummary | null {
  const cached = cell.lastHookSummary
  const matched =
    cached !== null &&
    cached !== undefined &&
    cached.fromVer <= fromVer &&
    cached.toVer === toVer
  if (matched) {
    cached.consumed++
    if (cached.consumed >= (cell.hookWatchers ?? 1)) {
      cell.lastHookSummary = null
    }
    return cached.summary
  }
  if (cached && cached.toVer === toVer && (cell.hookWatchers ?? 0) <= 1) {
    cell.lastHookSummary = null
  }
  return null
}
