import { ancestorBloomMayMatch } from '../../cache/soa/bloom.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import { matchesPos } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'

export function matchSimpleStep(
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

export function matchChainStep(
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

function matchMixedStep(
  cur: number,
  idx: number,
  steps: ResolvedStep[],
  combs: number[],
  snap: SoaSnapshot,
  formFlags: Uint8Array | null,
): boolean {
  const { tagId, classBits, classBitsHi, parentIdx, prevSiblingIdx } = snap
  let pos = cur
  for (let j = idx; j >= 0; j--) {
    const c = combs[j]!
    const st = steps[j]!
    if (c === 1) {
      pos = parentIdx[pos]!
      if (
        pos < 0 ||
        !matchChainStep(pos, tagId, classBits, classBitsHi, formFlags, snap, st)
      ) {
        return false
      }
    } else if (c === 2) {
      pos = prevSiblingIdx[pos]!
      if (
        pos < 0 ||
        !matchChainStep(pos, tagId, classBits, classBitsHi, formFlags, snap, st)
      ) {
        return false
      }
    } else {
      for (let p = parentIdx[pos]!; p >= 0; p = parentIdx[p]!) {
        if (
          matchChainStep(
            p,
            tagId,
            classBits,
            classBitsHi,
            formFlags,
            snap,
            st,
          ) &&
          (j === 0 || matchMixedStep(p, j - 1, steps, combs, snap, formFlags))
        ) {
          return true
        }
      }
      return false
    }
  }
  return true
}

/**
 * Scans `bucket[lo..hi)` for mixed `{descendant, child, adjacent-sibling}`
 * combinator chains (e.g. `section.grid > article.featured
 * button.btn-primary`).
 */
export function scanMixedChain(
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
  const last = steps.length - 1
  const sLast = steps[last]!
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
    if (matchMixedStep(d, last - 1, steps, combs, snap, formFlags)) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}
