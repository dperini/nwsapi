import {
  asciiLower,
  getNodeDense,
  getTagBucket,
} from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext } from '../state/types.mts'
import {
  getOrCreateSnapSimHashCache,
  simHashDistanceOnSnap,
} from './simhash.mts'
import type { StructuralFingerprint } from './simhash.mts'

interface SimHashScanCtx {
  snap: SoaSnapshot
  scope: EngineContext
  scopeDense: number
  scopeStart: number
  scopeEnd: number
  denseBounded: boolean
  fp: StructuralFingerprint
  maxDist: number
  cache: ReturnType<typeof getOrCreateSnapSimHashCache>
  headingMemo: Map<Element, string>
  hits: Array<{ denseIdx: number; dist: number }>
}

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

function isSlotInScope(
  snap: SoaSnapshot,
  scope: EngineContext,
  scopeDense: number,
  boundsVerified: boolean,
  d: number,
): boolean {
  if (scope.nodeType !== 1 || boundsVerified) {
    return true
  }
  if (scopeDense >= 0) {
    if (d === scopeDense) {
      return false
    }
    if (snap.enterKey !== null && snap.exitKey !== null) {
      const ek = snap.enterKey[d]!
      return ek > snap.enterKey[scopeDense]! && ek <= snap.exitKey[scopeDense]!
    }
  }
  const el = snap.nodes[d]!
  return el !== scope && scope.contains(el)
}

function tryEvalSimHashSlot(ctx: SimHashScanCtx, d: number): void {
  const { snap } = ctx
  if (snap.slotAlive !== null && snap.slotAlive[d] === 0) {
    return
  }
  if (!isSlotInScope(snap, ctx.scope, ctx.scopeDense, ctx.denseBounded, d)) {
    return
  }
  const dist = simHashDistanceOnSnap(
    snap,
    ctx.cache,
    d,
    ctx.fp.lo,
    ctx.fp.hi,
    ctx.headingMemo,
  )
  if (dist <= ctx.maxDist) {
    ctx.hits[ctx.hits.length] = { denseIdx: d, dist }
  }
}

function scanSimHashTagBucket(ctx: SimHashScanCtx, bucket: Int32Array): void {
  const { denseBounded, scopeStart, scopeEnd } = ctx
  for (let i = 0, len = bucket.length; i < len; i++) {
    const d = bucket[i]!
    if (!denseBounded || (d >= scopeStart && d < scopeEnd)) {
      tryEvalSimHashSlot(ctx, d)
    }
  }
}

function scanSimHashFallback(ctx: SimHashScanCtx, skipTagId: number): void {
  const { tagId } = ctx.snap
  for (let d = ctx.scopeStart; d < ctx.scopeEnd; d++) {
    if (skipTagId > 0 && tagId[d] === skipTagId) {
      continue
    }
    tryEvalSimHashSlot(ctx, d)
  }
}

/**
 * Collects top-5 structural SimHash healing candidates on `snap` using the
 * lazy typed-array SimHash cache and parent-memoized heading resolution.
 */
export function collectSimHashCandidates(
  snap: SoaSnapshot,
  scope: EngineContext,
  fp: StructuralFingerprint,
  maxDist: number,
): Array<{ denseIdx: number; dist: number }> {
  const { scopeDense, scopeStart, scopeEnd } = resolveSimHashBounds(snap, scope)
  const denseBounded =
    scope.nodeType !== 1 || (scopeDense >= 0 && snap.isDenseOrdered)
  const wantTagId = fp.tag ? (snap.tagIds.get(asciiLower(fp.tag)) ?? 0) : 0
  const bucket = wantTagId > 0 ? getTagBucket(snap, wantTagId) : undefined
  const ctx: SimHashScanCtx = {
    snap,
    scope,
    scopeDense,
    scopeStart,
    scopeEnd,
    denseBounded,
    fp,
    maxDist,
    cache: getOrCreateSnapSimHashCache(snap),
    headingMemo: new Map<Element, string>(),
    hits: [],
  }
  const scannedBucket = bucket !== undefined && bucket.length > 0
  if (scannedBucket) {
    scanSimHashTagBucket(ctx, bucket)
  }
  if (ctx.hits.length === 0) {
    scanSimHashFallback(ctx, scannedBucket ? wantTagId : 0)
  }
  ctx.hits.sort((a, b) => a.dist - b.dist || a.denseIdx - b.denseIdx)
  return ctx.hits.slice(0, 5)
}
