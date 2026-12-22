import { matchesResolvedAttrPredicate } from '../../cache/soa/attr/attr.mts'
import { ancestorBloomMayMatch } from '../../cache/soa/bloom.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import { matchesHasChild, scanHasChildBucket } from './has-eval.mts'
import type {
  Arm,
  PosSpec,
  ResolvedAttrPred,
  ResolvedStep,
} from './plan/plan.mts'

export {
  isAttrOnlyStep,
  isExactBucketStep,
  isFastChainStep,
  isSimpleStep,
  pickSmallestBucket,
} from './bucket.mts'
export { scanHasChildBucket }

export interface SoaExecCtx {
  engine: EngineState
  snap: SoaSnapshot
  formFlags: Uint8Array | null
}

let typeCountScratch = new Int32Array(64)

function fillSiblingChainTypes(
  firstChild: number,
  nextSib: Int32Array,
  tagId: Int32Array,
  typeIndex: Int32Array,
  typeCount: Int32Array,
  counts: Int32Array,
): void {
  for (let c = firstChild; c >= 0; c = nextSib[c]!) {
    const tid = tagId[c]!
    const next = counts[tid]! + 1
    counts[tid] = next
    typeIndex[c] = next
  }
  for (let c = firstChild; c >= 0; c = nextSib[c]!) {
    typeCount[c] = counts[tagId[c]!]!
  }
  for (let c = firstChild; c >= 0; c = nextSib[c]!) {
    counts[tagId[c]!] = 0
  }
}

function ensureTypeIndex(snap: SoaSnapshot): void {
  const n = snap.nodes.length
  if (
    snap.typeIndex !== null &&
    snap.typeCount !== null &&
    snap.typeGen === snap.structureGen &&
    snap.typeIndex.length >= n
  ) {
    return
  }
  const tagCap = snap.tagIds.size + 2
  if (typeCountScratch.length < tagCap) {
    typeCountScratch = new Int32Array(
      Math.max(tagCap, typeCountScratch.length * 2),
    )
  }
  const counts = typeCountScratch
  const typeIndex =
    snap.typeIndex !== null && snap.typeIndex.length >= n
      ? snap.typeIndex
      : new Int32Array(n)
  const typeCount =
    snap.typeCount !== null && snap.typeCount.length >= n
      ? snap.typeCount
      : new Int32Array(n)
  const { firstChildIdx, nextSiblingIdx, tagId, slotAlive } = snap
  if (snap.firstRootChild >= 0) {
    fillSiblingChainTypes(
      snap.firstRootChild,
      nextSiblingIdx,
      tagId,
      typeIndex,
      typeCount,
      counts,
    )
  }
  for (let i = 0; i < n; i++) {
    if (slotAlive !== null && slotAlive[i] === 0) {
      continue
    }
    const fc = firstChildIdx[i]!
    if (fc >= 0) {
      fillSiblingChainTypes(
        fc,
        nextSiblingIdx,
        tagId,
        typeIndex,
        typeCount,
        counts,
      )
    }
  }
  snap.typeIndex = typeIndex
  snap.typeCount = typeCount
  snap.typeGen = snap.structureGen
}

function countTypeSiblings(
  snap: SoaSnapshot,
  idx: number,
  forward: boolean,
): number {
  const { tagId, nodes } = snap
  const links = forward ? snap.nextSiblingIdx : snap.prevSiblingIdx
  const tid = tagId[idx]!
  const ns = nodes[idx]!.namespaceURI
  let count = 1
  for (let s = links[idx]!; s >= 0; s = links[s]!) {
    if (tagId[s] === tid && nodes[s]!.namespaceURI === ns) {
      count++
    }
  }
  return count
}

function hasTypeSibling(
  snap: SoaSnapshot,
  idx: number,
  forward: boolean,
): boolean {
  const { tagId, nodes } = snap
  const links = forward ? snap.nextSiblingIdx : snap.prevSiblingIdx
  const tid = tagId[idx]!
  const ns = nodes[idx]!.namespaceURI
  for (let s = links[idx]!; s >= 0; s = links[s]!) {
    if (tagId[s] === tid && nodes[s]!.namespaceURI === ns) {
      return true
    }
  }
  return false
}

function computeTypePos(
  snap: SoaSnapshot,
  idx: number,
  fromEnd: boolean,
): number {
  if (!snap.hasForeignNs) {
    ensureTypeIndex(snap)
    return fromEnd
      ? snap.typeCount![idx]! - snap.typeIndex![idx]! + 1
      : snap.typeIndex![idx]!
  }
  return countTypeSiblings(snap, idx, fromEnd)
}

/**
 * Evaluates a `:nth-child` / `:nth-last-child` / `:only-child` /
 * `:nth-of-type` / `:nth-last-of-type` / `:only-of-type` positional spec.
 */
export function matchesPos(
  snap: SoaSnapshot,
  idx: number,
  pos: PosSpec,
): boolean {
  const mode = pos[0]
  const a = pos[1]
  const b = pos[2]
  if (mode === 2) {
    const p = snap.parentIdx[idx]!
    return (p >= 0 ? snap.childCount[p]! : snap.rootChildCount) === 1
  }
  if (mode === 5) {
    if (!snap.hasForeignNs) {
      ensureTypeIndex(snap)
      return snap.typeCount![idx] === 1
    }
    return !hasTypeSibling(snap, idx, false) && !hasTypeSibling(snap, idx, true)
  }
  let n: number
  if (mode === 0) {
    n = snap.childIndex[idx]!
  } else if (mode === 1) {
    const p = snap.parentIdx[idx]!
    const sibCount = p >= 0 ? snap.childCount[p]! : snap.rootChildCount
    n = sibCount - snap.childIndex[idx]! + 1
  } else {
    n = computeTypePos(snap, idx, mode === 4)
  }
  if (a === 0) {
    return n === b
  }
  if (a > 0) {
    return (
      n >= b &&
      ((a & (a - 1)) === 0 ? ((n - b) & (a - 1)) === 0 : (n - b) % a === 0)
    )
  }
  return n <= b && (b - n) % -a === 0
}

function matchesExtraTables(
  idx: number,
  tables: Uint32Array[],
  expected: 0 | 1,
): boolean {
  const word = idx >>> 5
  const bit = 1 << (idx & 31)
  for (let i = 0, len = tables.length; i < len; i++) {
    const present = (tables[i]![word]! & bit) !== 0
    if (expected === 1 ? !present : present) {
      return false
    }
  }
  return true
}

function matchesAttrPreds(
  snap: SoaSnapshot,
  idx: number,
  preds: ResolvedAttrPred[],
  negate = false,
): boolean {
  for (let i = 0, len = preds.length; i < len; i++) {
    const p = preds[i]!
    const ok = matchesResolvedAttrPredicate(
      snap,
      idx,
      p.attrIdx,
      p.valuesByDense,
      p.op,
      p.value,
      p.valueLower,
      p.htmlCI,
      p.forceCI,
    )
    if (negate ? ok : !ok) {
      return false
    }
  }
  return true
}

function matchesNegTagIds(
  snap: SoaSnapshot,
  idx: number,
  negTagIds: number[],
): boolean {
  const tid = snap.tagId[idx]!
  for (let i = 0, len = negTagIds.length; i < len; i++) {
    if (negTagIds[i] === tid) {
      return false
    }
  }
  return true
}

function matchesNegAttrs(
  idx: number,
  idxs: ResolvedStep['negAttrIdxs'],
): boolean {
  const word = idx >>> 5
  const bit = 1 << (idx & 31)
  for (let i = 0, len = idxs!.length; i < len; i++) {
    if ((idxs![i]!.presenceBits[word]! & bit) !== 0) {
      return false
    }
  }
  return true
}

function matchesFormPreds(
  formFlags: Uint8Array | null,
  idx: number,
  s: ResolvedStep,
): boolean {
  if (s.formMask !== 0 && (formFlags![idx]! & s.formMask) !== s.formMask) {
    return false
  }
  return s.negFormMask === 0 || (formFlags![idx]! & s.negFormMask) === 0
}

function matchesFastFields(
  ctx: SoaExecCtx,
  idx: number,
  s: ResolvedStep,
): boolean {
  const { snap, formFlags } = ctx
  if (s.tagId !== 0 && snap.tagId[idx] !== s.tagId) {
    return false
  }
  if (s.idId !== 0 && snap.idId[idx] !== s.idId) {
    return false
  }
  if (s.posMask !== 0 && (snap.classBits[idx]! & s.posMask) !== s.posMask) {
    return false
  }
  if (s.negMask !== 0 && (snap.classBits[idx]! & s.negMask) !== 0) {
    return false
  }
  if (
    s.posMaskHi !== 0 &&
    (snap.classBitsHi[idx]! & s.posMaskHi) !== s.posMaskHi
  ) {
    return false
  }
  if (s.negMaskHi !== 0 && (snap.classBitsHi[idx]! & s.negMaskHi) !== 0) {
    return false
  }
  return matchesFormPreds(formFlags, idx, s)
}

function matchesSlowAttrs(
  snap: SoaSnapshot,
  idx: number,
  s: ResolvedStep,
): boolean {
  if (s.attrPreds !== null && !matchesAttrPreds(snap, idx, s.attrPreds)) {
    return false
  }
  if (s.negAttrIdxs !== null && !matchesNegAttrs(idx, s.negAttrIdxs)) {
    return false
  }
  return (
    s.negAttrPreds === null || matchesAttrPreds(snap, idx, s.negAttrPreds, true)
  )
}

function matchesNegIdIds(
  snap: SoaSnapshot,
  idx: number,
  negIdIds: number[],
): boolean {
  const iid = snap.idId[idx]!
  if (iid === 0) {
    return true
  }
  for (let i = 0, len = negIdIds.length; i < len; i++) {
    if (negIdIds[i] === iid) {
      return false
    }
  }
  return true
}

function matchesLinkPred(
  snap: SoaSnapshot,
  idx: number,
  s: ResolvedStep,
): boolean {
  const tid = snap.tagId[idx]!
  return (
    (tid === s.linkATagId || tid === s.linkAreaTagId) &&
    (s.linkHrefIdx!.presenceBits[idx >>> 5]! & (1 << (idx & 31))) !== 0
  )
}

function matchesExtraClassTables(idx: number, s: ResolvedStep): boolean {
  if (
    s.extraPosTables !== null &&
    !matchesExtraTables(idx, s.extraPosTables, 1)
  ) {
    return false
  }
  return (
    s.extraNegTables === null || matchesExtraTables(idx, s.extraNegTables, 0)
  )
}

function matchesSlowFields(
  ctx: SoaExecCtx,
  idx: number,
  s: ResolvedStep,
): boolean {
  const { snap } = ctx
  if (s.isRoot && (snap.isShadowRoot || idx !== 0)) {
    return false
  }
  if (s.isLink && !matchesLinkPred(snap, idx, s)) {
    return false
  }
  if (s.negTagIds !== null && !matchesNegTagIds(snap, idx, s.negTagIds)) {
    return false
  }
  if (s.negIdIds !== null && !matchesNegIdIds(snap, idx, s.negIdIds)) {
    return false
  }
  if (s.pos !== null && !matchesPos(snap, idx, s.pos)) {
    return false
  }
  return matchesExtraClassTables(idx, s) && matchesSlowAttrs(snap, idx, s)
}

/**
 * Evaluates fast and slow scalar predicates of `s` (excluding `hasChild`).
 */
export function matchesStepBase(
  ctx: SoaExecCtx,
  idx: number,
  s: ResolvedStep,
): boolean {
  return matchesFastFields(ctx, idx, s) && matchesSlowFields(ctx, idx, s)
}

function matchesStep(ctx: SoaExecCtx, idx: number, s: ResolvedStep): boolean {
  return (
    matchesStepBase(ctx, idx, s) &&
    (s.hasChild === null || matchesHasChild(ctx, idx, s.hasChild))
  )
}

function matchStep(
  ctx: SoaExecCtx,
  cur: number,
  steps: ResolvedStep[],
  combs: number[],
  idx: number,
): boolean {
  const step = steps[idx]!
  const comb = combs[idx]!
  const links =
    comb === 0 || comb === 1 ? ctx.snap.parentIdx : ctx.snap.prevSiblingIdx
  if (comb === 1 || comb === 2) {
    const next = links[cur]!
    return (
      next >= 0 &&
      matchesStep(ctx, next, step) &&
      (idx === 0 || matchStep(ctx, next, steps, combs, idx - 1))
    )
  }
  for (let next = links[cur]!; next >= 0; next = links[next]!) {
    if (
      matchesStep(ctx, next, step) &&
      (idx === 0 || matchStep(ctx, next, steps, combs, idx - 1))
    ) {
      return true
    }
  }
  return false
}

/**
 * Evaluates a full combinator arm against dense node `idx`, pruning dead
 * descendant chains in O(1) via `snap.ancestorBloomLo/Hi`.
 */
export function matchesArm(
  ctx: SoaExecCtx,
  idx: number,
  arm: Arm<ResolvedStep>,
): boolean {
  const { steps, combs } = arm
  const last = steps.length - 1
  if (!matchesStep(ctx, idx, steps[last]!)) {
    return false
  }
  if (last === 0) {
    return true
  }
  const bLo = arm.ancestorBloomLo ?? 0
  const bHi = arm.ancestorBloomHi ?? 0
  if (
    (bLo !== 0 || bHi !== 0) &&
    ctx.snap.ancestorBloomReady &&
    !ancestorBloomMayMatch(
      ctx.snap.ancestorBloomLo,
      ctx.snap.ancestorBloomHi,
      idx,
      bLo,
      bHi,
    )
  ) {
    return false
  }
  return matchStep(ctx, idx, steps, combs, last - 1)
}
