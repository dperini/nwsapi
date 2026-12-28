import { NO_NODE } from '../../core/unicode/constants.generated.mts'
import type { HostNode } from '../native/types.mts'

export interface PackedNodesFlat {
  meta: Uint32Array
  stringsUtf8: Uint8Array
}

export interface PackedAttrsAndFlagsFlat {
  attrMeta: Uint32Array
  attrUnits: Uint16Array
  nodeFlags: Uint32Array
  hasHostStates: boolean
}

const FLAG_HAS_CHECKED = 1 << 0
const FLAG_VAL_CHECKED = 1 << 1
const FLAG_HAS_SELECTED = 1 << 2
const FLAG_VAL_SELECTED = 1 << 3
const FLAG_HAS_TARGET = 1 << 4
const FLAG_VAL_TARGET = 1 << 5
const FLAG_HAS_DEFINED = 1 << 6
const FLAG_VAL_DEFINED = 1 << 7
const FLAG_HAS_DIR = 1 << 8
const FLAG_VAL_DIR_RTL = 1 << 9
const FLAG_HAS_CHILD = 1 << 10
const FLAG_VAL_HAS_CHILD = 1 << 11
const FLAG_HAS_OFFSET = 1 << 12
const FLAG_VAL_OFFSET = 1 << 13

const MAX_SCRATCH_U32 = 65_536
const MAX_SCRATCH_U16 = 131_072
const MAX_SCRATCH_U8 = 262_144

let sharedTextEncoder: TextEncoder | null = null
let scratchNodeMeta: Uint32Array | null = null
let scratchNodeUtf8: Uint8Array | null = null
let scratchNodeFlags: Uint32Array | null = null
let scratchAttrMeta: Uint32Array | null = null
let scratchAttrUnits: Uint16Array | null = null

function getTextEncoder(): TextEncoder {
  if (sharedTextEncoder === null) {
    sharedTextEncoder = new TextEncoder()
  }
  return sharedTextEncoder
}

function acquireScratchU32(
  existing: Uint32Array | null,
  needed: number,
): { backing: Uint32Array | null; view: Uint32Array } {
  if (needed > MAX_SCRATCH_U32) {
    return { backing: existing, view: new Uint32Array(needed) }
  }
  if (existing !== null && existing.length >= needed) {
    return { backing: existing, view: existing.subarray(0, needed) }
  }
  const cap = Math.min(MAX_SCRATCH_U32, Math.max(256, needed << 1))
  const next = new Uint32Array(cap)
  return { backing: next, view: next.subarray(0, needed) }
}

function acquireScratchU16(
  existing: Uint16Array | null,
  needed: number,
): { backing: Uint16Array | null; view: Uint16Array } {
  if (needed > MAX_SCRATCH_U16) {
    return { backing: existing, view: new Uint16Array(needed) }
  }
  if (existing !== null && existing.length >= needed) {
    return { backing: existing, view: existing.subarray(0, needed) }
  }
  const cap = Math.min(MAX_SCRATCH_U16, Math.max(512, needed << 1))
  const next = new Uint16Array(cap)
  return { backing: next, view: next.subarray(0, needed) }
}

function acquireScratchU8(
  existing: Uint8Array | null,
  needed: number,
): { backing: Uint8Array | null; view: Uint8Array } {
  if (needed > MAX_SCRATCH_U8) {
    return { backing: existing, view: new Uint8Array(needed) }
  }
  if (existing !== null && existing.length >= needed) {
    return { backing: existing, view: existing.subarray(0, needed) }
  }
  const cap = Math.min(MAX_SCRATCH_U8, Math.max(512, needed << 1))
  const next = new Uint8Array(cap)
  return { backing: next, view: next.subarray(0, needed) }
}

function unitsKey(units: Uint16Array): string | null {
  const len = units.length
  if (len === 0 || len > 64) {
    return null
  }
  let s = ''
  for (let i = 0; i < len; i++) {
    s += String.fromCharCode(units[i]!)
  }
  return s
}

/**
 * Packs host node rows into the 6-`u32`-per-node flat metadata + UTF-8 string
 * table ABI accepted by Rust `HostSnapshot::push_nodes_flat_batch`.
 * Returned typed array views are backed by capped reusable scratch buffers
 * and must be consumed synchronously before the next `packHostNodesFlat` call.
 */
export function packHostNodesFlat(nodes: HostNode[]): PackedNodesFlat {
  const length = nodes.length
  const metaRes = acquireScratchU32(scratchNodeMeta, length * 6)
  scratchNodeMeta = metaRes.backing
  const meta = metaRes.view
  const internOff = new Map<string, number>()
  const internLen = new Map<string, number>()
  let utf8Buf = scratchNodeUtf8 !== null ? scratchNodeUtf8 : new Uint8Array(512)
  let byteLen = 0
  const encoder = getTextEncoder()

  const ensureUtf8Capacity = (extra: number): void => {
    const needed = byteLen + extra
    if (needed <= utf8Buf.length) {
      return
    }
    const next = new Uint8Array(Math.max(utf8Buf.length << 1, needed))
    next.set(utf8Buf.subarray(0, byteLen), 0)
    utf8Buf = next
  }

  const internString = (value: string | undefined): [number, number] => {
    if (value === undefined || value.length === 0) {
      return [0, 0]
    }
    const off = internOff.get(value)
    if (off !== undefined) {
      return [off, internLen.get(value)!]
    }
    const maxBytes = value.length * 3
    ensureUtf8Capacity(maxBytes)
    const start = byteLen
    const res = encoder.encodeInto(value, utf8Buf.subarray(start))
    const written = res.written
    byteLen = start + written
    internOff.set(value, start)
    internLen.set(value, written)
    return [start, written]
  }

  for (let index = 0; index < length; index++) {
    const row = nodes[index]!
    const base = index * 6
    const tagEntry = internString(row.tag)
    const nsEntry = internString(row.namespace)
    meta[base] = row.parent ?? NO_NODE
    meta[base + 1] = tagEntry[0]
    meta[base + 2] = tagEntry[1]
    meta[base + 3] = nsEntry[0]
    meta[base + 4] = nsEntry[1]
    meta[base + 5] =
      (row.hasTextChild === true ? 1 : 0) |
      (row.document === true ? 2 : 0) |
      (row.shadowRoot === true ? 4 : 0)
  }

  if (utf8Buf.length <= MAX_SCRATCH_U8) {
    scratchNodeUtf8 = utf8Buf
    return { meta, stringsUtf8: utf8Buf.subarray(0, byteLen) }
  }
  const copyRes = acquireScratchU8(scratchNodeUtf8, byteLen)
  scratchNodeUtf8 = copyRes.backing
  copyRes.view.set(utf8Buf.subarray(0, byteLen), 0)
  return { meta, stringsUtf8: copyRes.view }
}

function packRowFlags(row: HostNode): number {
  let flags = 0
  if (row.checked !== undefined) {
    flags |= FLAG_HAS_CHECKED | (row.checked ? FLAG_VAL_CHECKED : 0)
  }
  if (row.selected !== undefined) {
    flags |= FLAG_HAS_SELECTED | (row.selected ? FLAG_VAL_SELECTED : 0)
  }
  if (row.target !== undefined) {
    flags |= FLAG_HAS_TARGET | (row.target ? FLAG_VAL_TARGET : 0)
  }
  if (row.defined !== undefined) {
    flags |= FLAG_HAS_DEFINED | (row.defined ? FLAG_VAL_DEFINED : 0)
  }
  if (row.directionRtl !== undefined) {
    flags |= FLAG_HAS_DIR | (row.directionRtl ? FLAG_VAL_DIR_RTL : 0)
  }
  if (row.hasChild !== undefined) {
    flags |= FLAG_HAS_CHILD | (row.hasChild ? FLAG_VAL_HAS_CHILD : 0)
  }
  if (row.hasOffsetDimensions !== undefined) {
    flags |= FLAG_HAS_OFFSET | (row.hasOffsetDimensions ? FLAG_VAL_OFFSET : 0)
  }
  return flags
}

/**
 * Packs all host attributes and per-node boolean state flags into flat typed
 * arrays accepted by Rust `HostSnapshot::push_attrs_and_flags_flat_batch`.
 * Interns repeated attribute names/namespaces inside `attrUnits` and reuses
 * capped scratch typed arrays (callers must consume synchronously).
 */
export function packHostAttrsAndFlagsFlat(
  nodes: HostNode[],
): PackedAttrsAndFlagsFlat {
  const length = nodes.length
  const flagsRes = acquireScratchU32(scratchNodeFlags, length)
  scratchNodeFlags = flagsRes.backing
  const nodeFlags = flagsRes.view
  let totalAttrs = 0
  let upperBoundUnits = 0
  let hasHostStates = false

  for (let index = 0; index < length; index++) {
    const row = nodes[index]!
    nodeFlags[index] = packRowFlags(row)
    if (row.states !== undefined) {
      hasHostStates = true
    }
    const attrs = row.attrs
    if (attrs) {
      totalAttrs += attrs.length
      for (let at = 0, count = attrs.length; at < count; at++) {
        const attr = attrs[at]!
        upperBoundUnits += attr.name.length + attr.value.length
        if (attr.namespace !== undefined) {
          upperBoundUnits += attr.namespace.length
        }
      }
    }
  }

  const metaRes = acquireScratchU32(scratchAttrMeta, totalAttrs * 7)
  scratchAttrMeta = metaRes.backing
  const attrMeta = metaRes.view
  const unitsRes = acquireScratchU16(scratchAttrUnits, upperBoundUnits)
  scratchAttrUnits = unitsRes.backing
  const attrUnitsBacking = unitsRes.view

  const internNameOff = new Map<string, number>()
  let metaPos = 0
  let unitPos = 0

  const internUnits = (units: Uint16Array): number => {
    const key = unitsKey(units)
    if (key !== null) {
      const cached = internNameOff.get(key)
      if (cached !== undefined) {
        return cached
      }
      const off = unitPos
      attrUnitsBacking.set(units, off)
      unitPos = off + units.length
      internNameOff.set(key, off)
      return off
    }
    const off = unitPos
    attrUnitsBacking.set(units, off)
    unitPos = off + units.length
    return off
  }

  for (let index = 0; index < length; index++) {
    const attrs = nodes[index]!.attrs
    if (!attrs) {
      continue
    }
    for (let at = 0, count = attrs.length; at < count; at++) {
      const attr = attrs[at]!
      attrMeta[metaPos] = index
      if (attr.namespace !== undefined) {
        attrMeta[metaPos + 1] = internUnits(attr.namespace)
        attrMeta[metaPos + 2] = attr.namespace.length
      } else {
        attrMeta[metaPos + 1] = NO_NODE
        attrMeta[metaPos + 2] = 0
      }
      attrMeta[metaPos + 3] = internUnits(attr.name)
      attrMeta[metaPos + 4] = attr.name.length
      attrMeta[metaPos + 5] = unitPos
      attrMeta[metaPos + 6] = attr.value.length
      attrUnitsBacking.set(attr.value, unitPos)
      unitPos += attr.value.length
      metaPos += 7
    }
  }

  return {
    attrMeta,
    attrUnits: attrUnitsBacking.subarray(0, unitPos),
    nodeFlags,
    hasHostStates,
  }
}
