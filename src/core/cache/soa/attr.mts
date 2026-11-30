import type { EngineState } from '../../state/types.mts'
import { asciiLower } from './snapshot.mts'
import type { SoaSnapshot } from './snapshot.mts'

export type AttrOp = '' | '=' | '^=' | '$=' | '*=' | '~=' | '|='

export interface AttrIndex {
  dense: Int32Array
  presence: Uint8Array
  valuesByDense: Array<string | null> | null
  byExact: Map<string, Int32Array> | null
}

const XHTML_NS = 'http://www.w3.org/1999/xhtml'

function isCssSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

/**
 * Builds or retrieves the lazy per-attribute presence index for `name` on
 * `snap`.
 */
export function getAttrIndex(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
): AttrIndex {
  let map = snap.attrIndex
  const existing = map ? map.get(name) : undefined
  if (existing !== undefined) {
    return existing
  }
  const { nodes } = snap
  const len = nodes.length
  const denseArr: number[] = []
  const presence = new Uint8Array(len)
  const hasAttrOf = engine.hasAttrOf
  for (let d = 0; d < len; d++) {
    const el = nodes[d]!
    if (hasAttrOf ? hasAttrOf(el, name) : el.hasAttribute(name)) {
      denseArr[denseArr.length] = d
      presence[d] = 1
    }
  }
  const created: AttrIndex = {
    dense: new Int32Array(denseArr),
    presence,
    valuesByDense: null,
    byExact: null,
  }
  if (!map) {
    map = new snap.MapCtor<string, AttrIndex>()
    snap.attrIndex = map
  }
  map.set(name, created)
  return created
}

/**
 * Lazily populates and returns `idx.valuesByDense` for attribute `name` on
 * `snap`.
 */
export function getAttrValues(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
  idx: AttrIndex,
): Array<string | null> {
  let valuesByDense = idx.valuesByDense
  if (valuesByDense !== null) {
    return valuesByDense
  }
  const { nodes } = snap
  const len = nodes.length
  valuesByDense = []
  valuesByDense.length = len
  for (let d = 0; d < len; d++) {
    valuesByDense[d] = null
  }
  const attrOf = engine.attrOf
  const { dense } = idx
  for (let i = 0, dLen = dense.length; i < dLen; i++) {
    const d = dense[i]!
    const el = nodes[d]!
    valuesByDense[d] = attrOf ? attrOf(el, name) : el.getAttribute(name)
  }
  idx.valuesByDense = valuesByDense
  return valuesByDense
}

/**
 * Returns the dense-index bucket for exact `[name="value"]` matches.
 */
export function getAttrExactBucket(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
  value: string,
): Int32Array | undefined {
  const idx = getAttrIndex(engine, snap, name)
  let byExact = idx.byExact
  if (byExact === null) {
    const valuesByDense = getAttrValues(engine, snap, name, idx)
    const lists = new snap.MapCtor<string, number[]>()
    const { dense } = idx
    for (let i = 0, len = dense.length; i < len; i++) {
      const d = dense[i]!
      const v = valuesByDense[d]
      if (v === null || v === undefined) {
        continue
      }
      let list = lists.get(v)
      if (!list) {
        list = []
        lists.set(v, list)
      }
      list[list.length] = d
    }
    byExact = new snap.MapCtor<string, Int32Array>()
    lists.forEach((arr, key) => {
      byExact!.set(key, new Int32Array(arr))
    })
    idx.byExact = byExact
  }
  return byExact.get(value)
}

function matchesToken(actual: string, token: string): boolean {
  const tLen = token.length
  const aLen = actual.length
  if (tLen === 0 || aLen < tLen) {
    return false
  }
  for (let i = 0; i < aLen;) {
    while (i < aLen && isCssSpace(actual.charCodeAt(i))) {
      i++
    }
    if (i >= aLen) {
      break
    }
    let end = i + 1
    while (end < aLen && !isCssSpace(actual.charCodeAt(end))) {
      end++
    }
    if (end - i === tLen && actual.indexOf(token, i) === i) {
      return true
    }
    i = end + 1
  }
  return false
}

function matchesAttrOp(actual: string, op: AttrOp, expected: string): boolean {
  const eLen = expected.length
  switch (op) {
    case '=':
      return actual === expected
    case '^=':
      return (
        eLen > 0 &&
        actual.length >= eLen &&
        actual.lastIndexOf(expected, 0) === 0
      )
    case '$=':
      return (
        eLen > 0 &&
        actual.length >= eLen &&
        actual.indexOf(expected, actual.length - eLen) === actual.length - eLen
      )
    case '*=':
      return eLen > 0 && actual.indexOf(expected) >= 0
    case '~=':
      return matchesToken(actual, expected)
    case '|=':
      return (
        actual === expected ||
        (actual.length > eLen &&
          actual.charCodeAt(eLen) === 45 &&
          actual.lastIndexOf(expected, 0) === 0)
      )
    default:
      return true
  }
}

/**
 * Evaluates a single attribute predicate against dense node `idx`.
 */
export function matchesAttrPredicate(
  engine: EngineState,
  snap: SoaSnapshot,
  idx: number,
  name: string,
  op: AttrOp,
  expected: string,
  htmlCI: boolean,
): boolean {
  const attrIdx = getAttrIndex(engine, snap, name)
  if (op === '') {
    return attrIdx.presence[idx] === 1
  }
  const actual = getAttrValues(engine, snap, name, attrIdx)[idx]
  if (actual === null || actual === undefined) {
    return false
  }
  if (htmlCI && snap.nodes[idx]!.namespaceURI === XHTML_NS) {
    return matchesAttrOp(asciiLower(actual), op, asciiLower(expected))
  }
  return matchesAttrOp(actual, op, expected)
}
