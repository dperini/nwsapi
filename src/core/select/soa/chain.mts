import { ancestorBloomMayMatch } from '../../cache/soa/bloom.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import { isFastChainStep } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import {
  matchChainStep,
  matchSimpleStep,
  scanMixedChain,
} from './mixed-chain.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'
import { scan2GeneralSibling, scanMultiGeneralSibling } from './sib-chain.mts'

export { scan2GeneralSibling }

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

function hasSimpleAncestor(
  par: number,
  s0: ResolvedStep,
  snap: SoaSnapshot,
  formFlags: Uint8Array | null,
): boolean {
  const { tagId, classBits, classBitsHi, parentIdx } = snap
  for (let p = par; p >= 0; p = parentIdx[p]!) {
    if (matchSimpleStep(p, tagId, classBits, classBitsHi, formFlags, s0)) {
      return true
    }
  }
  return false
}

/**
 * Scans `bucket[lo..hi)` for a 2-step descendant (` `) or general-sibling (`~`)
 * simple selector with shared-parent memoization across consecutive siblings.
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
  let lastPar = -2
  let lastParOk = false
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (!matchSimpleStep(d, tagId, classBits, classBitsHi, formFlags, s1)) {
      continue
    }
    const par = parentIdx[d]!
    if (par !== lastPar) {
      lastPar = par
      lastParOk =
        (!checkBloom ||
          ancestorBloomMayMatch(
            ancestorBloomLo,
            ancestorBloomHi,
            d,
            bLo,
            bHi,
          )) &&
        hasSimpleAncestor(par, s0, snap, formFlags)
    }
    if (lastParOk) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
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
    parentIdx,
    ancestorBloomLo,
    ancestorBloomHi,
  } = snap
  const bLo = arm.ancestorBloomLo ?? 0
  const bHi = arm.ancestorBloomHi ?? 0
  const checkBloom = snap.ancestorBloomReady && (bLo !== 0 || bHi !== 0)
  const sLast = steps[steps.length - 1]!
  let lastPar = -2
  let lastParOk = false
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      !matchChainStep(d, tagId, classBits, classBitsHi, formFlags, snap, sLast)
    ) {
      continue
    }
    const par = parentIdx[d]!
    if (par !== lastPar) {
      lastPar = par
      lastParOk =
        (!checkBloom ||
          ancestorBloomMayMatch(
            ancestorBloomLo,
            ancestorBloomHi,
            d,
            bLo,
            bHi,
          )) &&
        matchDescendantAncestors(d, steps, snap, formFlags)
    }
    if (lastParOk) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function allStepsFastChain(steps: ResolvedStep[]): boolean {
  for (let i = 0, len = steps.length; i < len; i++) {
    if (!isFastChainStep(steps[i]!)) {
      return false
    }
  }
  return true
}

function fastChainKind(
  steps: ResolvedStep[],
  combs: number[],
): -1 | 0 | 1 | 2 | 3 {
  const len = steps.length
  if (len < 2 || !allStepsFastChain(steps)) {
    return -1
  }
  let allDirect = true
  let allDesc = true
  let allGenSib = true
  let hasGenSib = false
  for (let i = 0, cLen = combs.length; i < cLen; i++) {
    const c = combs[i]!
    if (c !== 1 && c !== 2) {
      allDirect = false
    }
    if (c !== 0) {
      allDesc = false
    }
    if (c !== 3) {
      allGenSib = false
    } else {
      hasGenSib = true
    }
  }
  if (allGenSib) {
    return len === 2 ? 0 : 3
  }
  if (len > 4 || hasGenSib) {
    return -1
  }
  return allDirect ? 1 : allDesc ? 0 : 2
}

/**
 * Dispatches fast-chain multi-step combinator scans (`>`/`+`, ` `, mixed
 * ` `/`>`/`+`, or any-length `~`), caching `arm.chainKind`.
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
  let kind = arm.chainKind
  if (kind === undefined) {
    kind = fastChainKind(arm.steps, arm.combs)
    arm.chainKind = kind
  }
  if (kind === 3) {
    return scanMultiGeneralSibling(
      ctx,
      arm.steps,
      bucket,
      lo,
      hi,
      firstOnly,
      results,
    )
  }
  if (kind === 1) {
    return scanDirectChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  if (kind === 0) {
    return scanDescendantChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  if (kind === 2) {
    return scanMixedChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  return undefined
}
