import { getNodeDense } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import { countModeFast } from './exec.mts'
import type { SoaExecCtx } from './match.mts'
import { scanExactBucket } from './scan.mts'
import type { PreparedMode, PreparedSoa } from './select.mts'

const EMPTY_NODES: Element[] = []
const MAX_MATCHED_DENSE_BYTES = 524288

function copyNodes(nodes: Element[]): Element[] {
  const len = nodes.length
  return len === 0 ? [] : len === 1 ? [nodes[0]!] : nodes.slice()
}

function readCachedElem(
  nodes: Element[],
  firstOnly: boolean,
  readonlyView: boolean,
): Element[] | Element | null {
  if (firstOnly) {
    return nodes.length > 0 ? nodes[0]! : null
  }
  return readonlyView ? nodes : copyNodes(nodes)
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
  const exec: SoaExecCtx = { engine, snap, formFlags: prepared.formFlags }
  return runMode(exec, mode, start, end, false, firstOnly)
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
  let cache = prepared.elemFirstCache
  if (cache === null) {
    cache = new snap.MapCtor<number, Element | null>()
    prepared.elemFirstCache = cache
  }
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
  const start = rootDense + 1
  const end = snap.subtreeEnd[rootDense]!
  const out =
    start >= end || prepared.mode.kind === 'empty'
      ? firstOnly
        ? null
        : []
      : computeElemResult(
          engine,
          snap,
          prepared,
          start,
          end,
          firstOnly,
          runMode,
        )
  if (firstOnly) {
    cacheElemFirstResult(snap, prepared, ctx, rootDense, out as Element | null)
    return out
  }
  cacheElemResult(engine, snap, prepared, ctx, rootDense, out as Element[])
  return out
}
