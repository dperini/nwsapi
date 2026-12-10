import { ancestorBloomMayMatch } from '../../cache/soa/bloom.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import { isFastChainStep, matchesPos } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import type { Arm, ResolvedStep } from './plan.mts'

interface SiblingMemoStack {
  parent: number[]
  end: number[]
  prevD: number[]
  matched: number[]
}

function matchSimpleStep(
  d: number,
  tagId: Int32Array,
  classBits: Int32Array,
  classBitsHi: Int32Array,
  formFlags: Uint8Array | null,
  s: ResolvedStep,
): boolean {
  const t = s.tagId
  if (t !== 0 && tagId[d] !== t) {
    return false
  }
  const pm = s.posMask
  if ((classBits[d]! & (pm | s.negMask)) !== pm) {
    return false
  }
  const pmH = s.posMaskHi
  const mH = pmH | s.negMaskHi
  if (mH !== 0 && (classBitsHi[d]! & mH) !== pmH) {
    return false
  }
  const fm = s.formMask
  return fm === 0 || (formFlags![d]! & fm) === fm
}

function matchChainStep(
  d: number,
  tagId: Int32Array,
  classBits: Int32Array,
  classBitsHi: Int32Array,
  formFlags: Uint8Array | null,
  snap: SoaSnapshot,
  s: ResolvedStep,
): boolean {
  if (!matchSimpleStep(d, tagId, classBits, classBitsHi, formFlags, s)) {
    return false
  }
  const ext = s.extraPosTables
  if (ext !== null && ext[0]![d] !== 1) {
    return false
  }
  return s.pos === null || matchesPos(snap, d, s.pos)
}

function popClosedParents(stack: SiblingMemoStack, d: number): void {
  while (stack.end.length > 0 && d >= stack.end[stack.end.length - 1]!) {
    stack.parent.pop()
    stack.end.pop()
    stack.prevD.pop()
    stack.matched.pop()
  }
}

function updateSiblingMemo(
  stack: SiblingMemoStack,
  par: number,
  d: number,
  found: number,
  subtreeEnd: Int32Array,
): void {
  const top = stack.parent.length - 1
  if (top >= 0 && stack.parent[top] === par) {
    stack.prevD[top] = d
    stack.matched[top] = found
  } else if (par >= 0) {
    stack.parent[stack.parent.length] = par
    stack.end[stack.end.length] = subtreeEnd[par]!
    stack.prevD[stack.prevD.length] = d
    stack.matched[stack.matched.length] = found
  }
}

/**
 * Scans `bucket[lo..hi)` for a 2-step direct (`>` or `+`) simple selector.
 */
export function scanSimple2Direct(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits, classBitsHi, parentIdx, prevSiblingIdx } =
    snap
  const links = arm.combs[0] === 1 ? parentIdx : prevSiblingIdx
  const s0 = arm.steps[0]!
  const s1 = arm.steps[1]!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    const p = links[d]!
    if (
      p >= 0 &&
      matchSimpleStep(d, tagId, classBits, classBitsHi, formFlags, s1) &&
      matchSimpleStep(p, tagId, classBits, classBitsHi, formFlags, s0)
    ) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

/**
 * O(K) general-sibling (`~`) scanner for 2-step `s0 ~ s1`: maintains a stack
 * of active ancestor parents (`parentIdx`) so each sibling is visited at most
 * ONCE across the entire document even on wide 10,000-child lists.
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
    prevSiblingIdx,
    subtreeEnd,
  } = snap
  const stack: SiblingMemoStack = {
    parent: [],
    end: [],
    prevD: [],
    matched: [],
  }

  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    const ok1 = chainMode
      ? matchChainStep(d, tagId, classBits, classBitsHi, formFlags, snap, s1)
      : matchSimpleStep(d, tagId, classBits, classBitsHi, formFlags, s1)
    if (!ok1) {
      continue
    }
    const par = parentIdx[d]!
    popClosedParents(stack, d)
    const top = stack.parent.length - 1
    let stopBefore = -1
    if (top >= 0 && stack.parent[top] === par) {
      if (stack.matched[top] === 1) {
        if (firstOnly) {
          return nodes[d]!
        }
        results![results!.length] = nodes[d]!
        stack.prevD[top] = d
        continue
      }
      stopBefore = stack.prevD[top]!
    }
    let found = 0
    for (
      let p = prevSiblingIdx[d]!;
      p >= 0 && p >= stopBefore;
      p = prevSiblingIdx[p]!
    ) {
      const ok0 = chainMode
        ? matchChainStep(p, tagId, classBits, classBitsHi, formFlags, snap, s0)
        : matchSimpleStep(p, tagId, classBits, classBitsHi, formFlags, s0)
      if (ok0) {
        found = 1
        break
      }
    }
    updateSiblingMemo(stack, par, d, found, subtreeEnd)
    if (found === 1) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

/**
 * Scans `bucket[lo..hi)` for a 2-step descendant (` `) or general-sibling (`~`)
 * simple selector.
 */
export function scanSimple2Chain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  if (arm.combs[0] === 3) {
    return scan2GeneralSibling(
      ctx,
      arm.steps[0]!,
      arm.steps[1]!,
      false,
      bucket,
      lo,
      hi,
      firstOnly,
      results,
    )
  }
  const { snap, formFlags } = ctx
  const {
    nodes,
    tagId,
    classBits,
    classBitsHi,
    parentIdx,
    ancestorBloomLo,
    ancestorBloomHi,
  } = snap
  const bLo = arm.ancestorBloomLo ?? 0
  const bHi = arm.ancestorBloomHi ?? 0
  const checkBloom = snap.ancestorBloomReady && (bLo !== 0 || bHi !== 0)
  const s0 = arm.steps[0]!
  const s1 = arm.steps[1]!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (!matchSimpleStep(d, tagId, classBits, classBitsHi, formFlags, s1)) {
      continue
    }
    if (
      checkBloom &&
      !ancestorBloomMayMatch(ancestorBloomLo, ancestorBloomHi, d, bLo, bHi)
    ) {
      continue
    }
    for (let p = parentIdx[d]!; p >= 0; p = parentIdx[p]!) {
      if (matchSimpleStep(p, tagId, classBits, classBitsHi, formFlags, s0)) {
        if (firstOnly) {
          return nodes[d]!
        }
        results![results!.length] = nodes[d]!
        break
      }
    }
  }
  return null
}

function matchDirectAncestors(
  d: number,
  steps: ResolvedStep[],
  combs: number[],
  snap: SoaSnapshot,
  formFlags: Uint8Array | null,
): boolean {
  const { tagId, classBits, classBitsHi, parentIdx, prevSiblingIdx } = snap
  let cur = d
  for (let j = steps.length - 2; j >= 0; j--) {
    cur = combs[j] === 1 ? parentIdx[cur]! : prevSiblingIdx[cur]!
    if (
      cur < 0 ||
      !matchChainStep(
        cur,
        tagId,
        classBits,
        classBitsHi,
        formFlags,
        snap,
        steps[j]!,
      )
    ) {
      return false
    }
  }
  return true
}

function scanDirectChain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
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
    ancestorBloomLo,
    ancestorBloomHi,
  } = snap
  const bLo = arm.ancestorBloomLo ?? 0
  const bHi = arm.ancestorBloomHi ?? 0
  const checkBloom = snap.ancestorBloomReady && (bLo !== 0 || bHi !== 0)
  const { steps, combs } = arm
  const sLast = steps[steps.length - 1]!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      !matchChainStep(d, tagId, classBits, classBitsHi, formFlags, snap, sLast)
    ) {
      continue
    }
    if (
      checkBloom &&
      !ancestorBloomMayMatch(ancestorBloomLo, ancestorBloomHi, d, bLo, bHi)
    ) {
      continue
    }
    if (matchDirectAncestors(d, steps, combs, snap, formFlags)) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function matchDescendantAncestors(
  d: number,
  steps: ResolvedStep[],
  snap: SoaSnapshot,
  formFlags: Uint8Array | null,
): boolean {
  const { tagId, classBits, classBitsHi, parentIdx } = snap
  let p = parentIdx[d]!
  let j = steps.length - 2
  while (j >= 0 && p >= 0) {
    if (
      matchChainStep(
        p,
        tagId,
        classBits,
        classBitsHi,
        formFlags,
        snap,
        steps[j]!,
      )
    ) {
      j--
    }
    p = parentIdx[p]!
  }
  return j < 0
}

function scanDescendantChain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { steps, combs } = arm
  if (steps.length === 2 && combs[0] === 3) {
    return scan2GeneralSibling(
      ctx,
      steps[0]!,
      steps[1]!,
      true,
      bucket,
      lo,
      hi,
      firstOnly,
      results,
    )
  }
  const { snap, formFlags } = ctx
  const {
    nodes,
    tagId,
    classBits,
    classBitsHi,
    ancestorBloomLo,
    ancestorBloomHi,
  } = snap
  const bLo = arm.ancestorBloomLo ?? 0
  const bHi = arm.ancestorBloomHi ?? 0
  const checkBloom = snap.ancestorBloomReady && (bLo !== 0 || bHi !== 0)
  const sLast = steps[steps.length - 1]!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      !matchChainStep(d, tagId, classBits, classBitsHi, formFlags, snap, sLast)
    ) {
      continue
    }
    if (
      checkBloom &&
      !ancestorBloomMayMatch(ancestorBloomLo, ancestorBloomHi, d, bLo, bHi)
    ) {
      continue
    }
    if (matchDescendantAncestors(d, steps, snap, formFlags)) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function fastChainKind(steps: ResolvedStep[], combs: number[]): -1 | 0 | 1 {
  const len = steps.length
  if (len < 2 || len > 4) {
    return -1
  }
  for (let i = 0; i < len; i++) {
    if (!isFastChainStep(steps[i]!)) {
      return -1
    }
  }
  if (len === 2 && combs[0] === 3) {
    return 0
  }
  let allDirect = true
  let allDesc = true
  for (let i = 0, cLen = combs.length; i < cLen; i++) {
    const c = combs[i]!
    if (c !== 1 && c !== 2) {
      allDirect = false
    }
    if (c !== 0) {
      allDesc = false
    }
  }
  return allDirect ? 1 : allDesc ? 0 : -1
}

/**
 * Dispatches fast-chain multi-step combinator scans (`>`/`+`, ` `, or 2-step
 * `~`), returning `undefined` when full recursive `matchesArm` is required.
 */
export function scanFastChain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null | undefined {
  const kind = fastChainKind(arm.steps, arm.combs)
  if (kind === 1) {
    return scanDirectChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  if (kind === 0) {
    return scanDescendantChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  return undefined
}
