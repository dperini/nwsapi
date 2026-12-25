import { matchChainStep, matchSimpleStep } from './mixed-chain.mts'
import type { SoaExecCtx } from './match.mts'
import type { ResolvedStep } from './plan/plan.mts'

let memoCap = 64
let memoParent = new Int32Array(memoCap)
let memoEnd = new Float64Array(memoCap)
let memoPrevD = new Int32Array(memoCap)
let memoMatched = new Uint8Array(memoCap)

function growSiblingMemo(): void {
  const next = memoCap * 2
  const p = new Int32Array(next)
  p.set(memoParent)
  memoParent = p
  const e = new Float64Array(next)
  e.set(memoEnd)
  memoEnd = e
  const d = new Int32Array(next)
  d.set(memoPrevD)
  memoPrevD = d
  const m = new Uint8Array(next)
  m.set(memoMatched)
  memoMatched = m
  memoCap = next
}

let sibParDone = new Uint32Array(256)
let sibMatchHit = new Uint32Array(256)
let sibStampCur = 0

function nextSibChainStamp(minLen: number): number {
  if (sibParDone.length < minLen) {
    const cap = Math.max(minLen, sibParDone.length * 2)
    sibParDone = new Uint32Array(cap)
    sibMatchHit = new Uint32Array(cap)
    sibStampCur = 1
    return 1
  }
  sibStampCur = (sibStampCur + 1) >>> 0
  if (sibStampCur === 0) {
    sibParDone.fill(0)
    sibMatchHit.fill(0)
    sibStampCur = 1
  }
  return sibStampCur
}

function scanPrevSiblingsUntil(
  ctx: SoaExecCtx,
  s0: ResolvedStep,
  chainMode: boolean,
  d: number,
  stopBefore: number,
): 0 | 1 {
  const { snap, formFlags } = ctx
  const { tagId, classBits, classBitsHi, prevSiblingIdx } = snap
  for (let p = prevSiblingIdx[d]!; p >= 0; p = prevSiblingIdx[p]!) {
    const ok0 = chainMode
      ? matchChainStep(p, tagId, classBits, classBitsHi, formFlags, snap, s0)
      : matchSimpleStep(p, tagId, classBits, classBitsHi, formFlags, s0)
    if (ok0) {
      return 1
    }
    if (p === stopBefore) {
      break
    }
  }
  return 0
}

function pushSiblingMemo(
  sp: number,
  par: number,
  d: number,
  found: 0 | 1,
  endVal: number,
): number {
  if (sp > 0 && memoParent[sp - 1] === par) {
    memoPrevD[sp - 1] = d
    memoMatched[sp - 1] = found
    return sp
  }
  if (par < 0) {
    return sp
  }
  if (sp >= memoCap) {
    growSiblingMemo()
  }
  memoParent[sp] = par
  memoEnd[sp] = endVal
  memoPrevD[sp] = d
  memoMatched[sp] = found
  return sp + 1
}

/**
 * O(K) general-sibling (`~`) scanner for 2-step `s0 ~ s1` using reusable
 * module-level typed arrays (ZERO allocations).
 */
export function scan2GeneralSibling(
  ctx: SoaExecCtx,
  s0: ResolvedStep,
  s1: ResolvedStep,
  chainMode: boolean,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const {
    nodes,
    tagId,
    classBits,
    classBitsHi,
    parentIdx,
    subtreeEnd,
    enterKey,
    exitKey,
  } = snap
  let sp = 0
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    const ok1 = chainMode
      ? matchChainStep(d, tagId, classBits, classBitsHi, formFlags, snap, s1)
      : matchSimpleStep(d, tagId, classBits, classBitsHi, formFlags, s1)
    if (!ok1) {
      continue
    }
    const par = parentIdx[d]!
    const dPos = enterKey !== null ? enterKey[d]! : d
    while (sp > 0 && dPos >= memoEnd[sp - 1]!) {
      sp--
    }
    let stopBefore = -1
    if (sp > 0 && memoParent[sp - 1] === par) {
      if (memoMatched[sp - 1] === 1) {
        if (firstOnly) {
          return nodes[d]!
        }
        results![results!.length] = nodes[d]!
        memoPrevD[sp - 1] = d
        continue
      }
      stopBefore = memoPrevD[sp - 1]!
    }
    const found = scanPrevSiblingsUntil(ctx, s0, chainMode, d, stopBefore)
    const endVal =
      par >= 0 ? (exitKey !== null ? exitKey[par]! : subtreeEnd[par]!) : 0
    sp = pushSiblingMemo(sp, par, d, found, endVal)
    if (found === 1) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function stampParentSibChain(
  ctx: SoaExecCtx,
  steps: ResolvedStep[],
  par: number,
  stamp: number,
): void {
  const { snap, formFlags } = ctx
  const { tagId, classBits, classBitsHi, firstChildIdx, nextSiblingIdx } = snap
  const last = steps.length - 1
  const sLast = steps[last]!
  let stage = 0
  for (let c = firstChildIdx[par]!; c >= 0; c = nextSiblingIdx[c]!) {
    if (stage === last) {
      if (
        matchChainStep(c, tagId, classBits, classBitsHi, formFlags, snap, sLast)
      ) {
        sibMatchHit[c] = stamp
      }
    } else if (
      matchChainStep(
        c,
        tagId,
        classBits,
        classBitsHi,
        formFlags,
        snap,
        steps[stage]!,
      )
    ) {
      stage++
    }
  }
}

/**
 * O(N) linear general-sibling scanner for 3+ step all-`~` chains (`a ~ b ~ c`).
 */
export function scanMultiGeneralSibling(
  ctx: SoaExecCtx,
  steps: ResolvedStep[],
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits, classBitsHi, parentIdx } = snap
  const sLast = steps[steps.length - 1]!
  const stamp = nextSibChainStamp(nodes.length)
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      !matchChainStep(d, tagId, classBits, classBitsHi, formFlags, snap, sLast)
    ) {
      continue
    }
    const par = parentIdx[d]!
    if (par < 0) {
      continue
    }
    if (sibParDone[par] !== stamp) {
      sibParDone[par] = stamp
      stampParentSibChain(ctx, steps, par, stamp)
    }
    if (sibMatchHit[d] === stamp) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}
