import {
  compactEulerToDense,
  lowerBoundByEnterKey,
} from '../../cache/soa/euler/euler.mts'
import { getNodeDense } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import { copyNodes, countModeFast } from './exec.mts'
import type { SoaExecCtx } from './match.mts'
import {
  scanAttrPresence1,
  scanBucketRange,
  scanExactBucket,
  scanSimple1,
} from './scan.mts'
import type { PreparedMode, PreparedSoa } from './select.mts'

const EMPTY_NODES: Element[] = []
const MAX_MATCHED_DENSE_BYTES = 524288
const elemExecScratch: SoaExecCtx = {
  engine: null as unknown as EngineState,
  snap: null as unknown as SoaSnapshot,
  formFlags: null,
}
let elemExecInUse = false

function acquireElemExec(
  engine: EngineState,
  snap: SoaSnapshot,
  formFlags: Uint8Array | null,
): SoaExecCtx {
  if (elemExecInUse) {
    return { engine, snap, formFlags }
  }
  elemExecInUse = true
  elemExecScratch.engine = engine
  elemExecScratch.snap = snap
  elemExecScratch.formFlags = formFlags
  return elemExecScratch
}

function releaseElemExec(exec: SoaExecCtx): void {
  if (exec !== elemExecScratch) {
    return
  }
  elemExecScratch.engine = null as unknown as EngineState
  elemExecScratch.snap = null as unknown as SoaSnapshot
  elemExecScratch.formFlags = null
  elemExecInUse = false
}

function readCachedElem(
  nodes: Element[],
  firstOnly: boolean,
  readonlyView: boolean,
): Element[] | Element | null {
  return firstOnly
    ? nodes.length > 0
      ? nodes[0]!
      : null
    : readonlyView
      ? nodes
      : copyNodes(nodes)
}

function cacheElemResult(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  ctx: Element,
  rootDense: number,
  results: Element[],
): void {
  const len = results.length
  const stored = len === 0 ? EMPTY_NODES : results.slice()
  const totalBytes = len * 8
  const maxBytes = Math.min(
    engine.Config.CACHE_BYTES || MAX_MATCHED_DENSE_BYTES,
    MAX_MATCHED_DENSE_BYTES,
  )
  if (totalBytes > maxBytes || snap.matchedDenseBytes + totalBytes > maxBytes) {
    return
  }
  prepared.lastElemCtx = ctx
  prepared.lastElemNodes = stored
  let cache = prepared.elemCache
  if (cache === null) {
    cache = new snap.MapCtor<number, Element[]>()
    prepared.elemCache = cache
  }
  const prev = cache.get(rootDense)
  if (prev !== undefined) {
    snap.matchedDenseBytes = Math.max(
      0,
      snap.matchedDenseBytes - prev.length * 8,
    )
  }
  snap.matchedDenseBytes += totalBytes
  cache.set(rootDense, stored)
}

function ensureMatchedDense(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
): Int32Array | null {
  if (prepared.matchedDense !== null) {
    return prepared.matchedDense
  }
  const { mode, matchedNodes } = prepared
  if (
    matchedNodes === null ||
    mode.kind === 'empty' ||
    mode.kind === 'exact' ||
    mode.kind === 'bitset' ||
    mode.kind === 'bitsetUnion' ||
    mode.kind === 'multi' ||
    mode.arm.steps.length !== 1
  ) {
    return null
  }
  const len = matchedNodes.length
  if (len === 0) {
    const empty = new Int32Array(0)
    prepared.matchedDense = empty
    return empty
  }
  const bytes = len * 4
  const maxBytes = Math.min(
    engine.Config.CACHE_BYTES || MAX_MATCHED_DENSE_BYTES,
    MAX_MATCHED_DENSE_BYTES,
  )
  if (snap.matchedDenseBytes + bytes > maxBytes) {
    return null
  }
  const dense = new Int32Array(len)
  for (let i = 0; i < len; i++) {
    dense[i] = getNodeDense(snap, matchedNodes[i]!)!
  }
  prepared.matchedDense = dense
  snap.matchedDenseBytes += bytes
  return dense
}

function computeElemResult(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  start: number,
  end: number,
  firstOnly: boolean,
  runMode: (
    exec: SoaExecCtx,
    mode: PreparedMode,
    start: number,
    end: number,
    fullDoc: boolean,
    firstOnly: boolean,
  ) => Element[] | Element | null,
): Element[] | Element | null {
  const { mode } = prepared
  if (mode.kind === 'exact') {
    return scanExactBucket(
      snap.nodes,
      mode.bucket,
      start,
      end,
      firstOnly,
      false,
    )
  }
  const matchedDense = ensureMatchedDense(engine, snap, prepared)
  if (matchedDense !== null) {
    return scanExactBucket(
      snap.nodes,
      matchedDense,
      start,
      end,
      firstOnly,
      false,
    )
  }
  const exec = acquireElemExec(engine, snap, prepared.formFlags)
  try {
    return runMode(exec, mode, start, end, false, firstOnly)
  } finally {
    releaseElemExec(exec)
  }
}

function cacheElemFirstResult(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  ctx: Element,
  rootDense: number,
  hit: Element | null,
): void {
  prepared.lastElemFirstCtx = ctx
  prepared.lastElemFirstNode = hit
  const cache =
    prepared.elemFirstCache ??
    (prepared.elemFirstCache = new snap.MapCtor<number, Element | null>())
  cache.set(rootDense, hit)
}

/**
 * Zero-allocation count for an element-rooted `PreparedSoa`, returning `-1`
 * when full materialization is required or `undefined` when `ctx` is not in
 * `snap`.
 */
export function countElemSoaFast(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  ctx: Element,
): number | undefined {
  if (prepared.lastElemCtx === ctx && prepared.lastElemNodes !== null) {
    return prepared.lastElemNodes.length
  }
  const rootDense = getNodeDense(snap, ctx)
  if (rootDense === undefined) {
    return undefined
  }
  const cachedByRoot = prepared.elemCache?.get(rootDense)
  if (cachedByRoot !== undefined) {
    prepared.lastElemCtx = ctx
    prepared.lastElemNodes = cachedByRoot
    return cachedByRoot.length
  }
  if (!snap.isDenseOrdered) {
    if (snap.firstChildIdx[rootDense]! < 0) {
      return 0
    }
    if (prepared.mode.kind === 'empty') {
      return 0
    }
    if (prepared.mode.kind === 'exact') {
      const ek = snap.enterKey!
      const b = prepared.mode.bucket
      const lo = lowerBoundByEnterKey(b, ek, ek[rootDense]!, true)
      const hi = lowerBoundByEnterKey(b, ek, snap.exitKey![rootDense]!, false)
      return hi - lo
    }
    return -1
  }
  const start = rootDense + 1
  const end = snap.subtreeEnd[rootDense]!
  if (start >= end) {
    return 0
  }
  return countModeFast(engine, snap, prepared.mode, start, end, false)
}

function lookupFastElemHit(
  prepared: PreparedSoa,
  ctx: Element,
  firstOnly: boolean,
  readonlyView: boolean,
): Element[] | Element | null | undefined {
  if (firstOnly) {
    if (
      prepared.lastElemFirstCtx === ctx &&
      prepared.lastElemFirstNode !== undefined
    ) {
      return prepared.lastElemFirstNode
    }
    if (prepared.lastElemCtx === ctx && prepared.lastElemNodes !== null) {
      return prepared.lastElemNodes.length > 0
        ? prepared.lastElemNodes[0]!
        : null
    }
    return undefined
  }
  if (prepared.lastElemCtx === ctx && prepared.lastElemNodes !== null) {
    return readCachedElem(prepared.lastElemNodes, false, readonlyView)
  }
  return undefined
}

function materializeEulerSlice(
  nodes: Element[],
  bucket: Int32Array,
  ek: Float64Array,
  rootEnter: number,
  rootExit: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const lo = lowerBoundByEnterKey(bucket, ek, rootEnter, true)
  const hi = lowerBoundByEnterKey(bucket, ek, rootExit, false)
  const len = hi - lo
  if (firstOnly) {
    return len > 0 ? nodes[bucket[lo]!]! : null
  }
  const out: Element[] = []
  for (let i = 0; i < len; i++) {
    out[i] = nodes[bucket[lo + i]!]!
  }
  return out
}

function scanEulerBucketMode(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  mode: Extract<PreparedMode, { kind: 'attrOnly' | 'simple1' | 'bucket' }>,
  rootEnter: number,
  rootExit: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const ek = snap.enterKey!
  const { arm, bucket } = mode
  const lo = lowerBoundByEnterKey(bucket, ek, rootEnter, true)
  const hi = lowerBoundByEnterKey(bucket, ek, rootExit, false)
  if (lo >= hi) {
    return firstOnly ? null : []
  }
  const exec = acquireElemExec(engine, snap, prepared.formFlags)
  const results: Element[] | null = firstOnly ? null : []
  let hit: Element | null
  try {
    hit =
      mode.kind === 'attrOnly' && bucket !== mode.attr.dense
        ? scanAttrPresence1(
            exec,
            arm.steps[0]!,
            mode.attr.presence,
            bucket,
            lo,
            hi,
            firstOnly,
            results,
          )
        : mode.kind !== 'bucket'
          ? scanSimple1(exec, arm.steps[0]!, bucket, lo, hi, firstOnly, results)
          : scanBucketRange(exec, arm, bucket, lo, hi, firstOnly, results)
  } finally {
    releaseElemExec(exec)
  }
  return firstOnly ? hit : results!
}

function computeElemEulerResult(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  rootDense: number,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const ek = snap.enterKey!
  const rootEnter = ek[rootDense]!
  const rootExit = snap.exitKey![rootDense]!
  const { mode } = prepared
  if (mode.kind === 'exact') {
    return materializeEulerSlice(
      snap.nodes,
      mode.bucket,
      ek,
      rootEnter,
      rootExit,
      firstOnly,
    )
  }
  const matchedDense = ensureMatchedDense(engine, snap, prepared)
  if (matchedDense !== null) {
    return materializeEulerSlice(
      snap.nodes,
      matchedDense,
      ek,
      rootEnter,
      rootExit,
      firstOnly,
    )
  }
  if (
    mode.kind === 'attrOnly' ||
    mode.kind === 'simple1' ||
    mode.kind === 'bucket'
  ) {
    return scanEulerBucketMode(
      engine,
      snap,
      prepared,
      mode,
      rootEnter,
      rootExit,
      firstOnly,
    )
  }
  return undefined
}

function evalElemUncached(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  rootDense: number,
  firstOnly: boolean,
  runMode: (
    exec: SoaExecCtx,
    mode: PreparedMode,
    start: number,
    end: number,
    fullDoc: boolean,
    firstOnly: boolean,
  ) => Element[] | Element | null,
): Element[] | Element | null | undefined {
  if (!snap.isDenseOrdered) {
    if (snap.firstChildIdx[rootDense]! < 0 || prepared.mode.kind === 'empty') {
      return firstOnly ? null : []
    }
    const eulerOut = computeElemEulerResult(
      engine,
      snap,
      prepared,
      rootDense,
      firstOnly,
    )
    if (eulerOut !== undefined) {
      return eulerOut
    }
    compactEulerToDense(snap)
    return undefined
  }
  const start = rootDense + 1
  const end = snap.subtreeEnd[rootDense]!
  if (start >= end || prepared.mode.kind === 'empty') {
    return firstOnly ? null : []
  }
  return computeElemResult(
    engine,
    snap,
    prepared,
    start,
    end,
    firstOnly,
    runMode,
  )
}

/**
 * Evaluates an element-rooted SoA query with per-element-root result caching
 * for both `select` and `first`.
 */
export function scanElemSoa(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  ctx: Element,
  firstOnly: boolean,
  runMode: (
    exec: SoaExecCtx,
    mode: PreparedMode,
    start: number,
    end: number,
    fullDoc: boolean,
    firstOnly: boolean,
  ) => Element[] | Element | null,
  readonlyView = false,
): Element[] | Element | null | undefined {
  const fastHit = lookupFastElemHit(prepared, ctx, firstOnly, readonlyView)
  if (fastHit !== undefined) {
    return fastHit
  }
  const rootDense = getNodeDense(snap, ctx)
  if (rootDense === undefined) {
    return undefined
  }
  if (firstOnly) {
    const cachedFirst = prepared.elemFirstCache?.get(rootDense)
    if (cachedFirst !== undefined) {
      prepared.lastElemFirstCtx = ctx
      prepared.lastElemFirstNode = cachedFirst
      return cachedFirst
    }
  }
  const cachedByRoot = prepared.elemCache?.get(rootDense)
  if (cachedByRoot !== undefined) {
    prepared.lastElemCtx = ctx
    prepared.lastElemNodes = cachedByRoot
    return readCachedElem(cachedByRoot, firstOnly, readonlyView)
  }
  const out = evalElemUncached(
    engine,
    snap,
    prepared,
    rootDense,
    firstOnly,
    runMode,
  )
  if (out === undefined) {
    return undefined
  }
  if (firstOnly) {
    cacheElemFirstResult(snap, prepared, ctx, rootDense, out as Element | null)
    return out
  }
  cacheElemResult(engine, snap, prepared, ctx, rootDense, out as Element[])
  return out
}
