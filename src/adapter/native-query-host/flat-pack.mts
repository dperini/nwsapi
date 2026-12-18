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

let sharedTextEncoder: TextEncoder | null = null

function getTextEncoder(): TextEncoder {
  if (sharedTextEncoder === null) {
    sharedTextEncoder = new TextEncoder()
  }
  return sharedTextEncoder
}

/**
 * Packs host node rows into the 6-`u32`-per-node flat metadata + UTF-8 string
 * table ABI accepted by Rust `HostSnapshot::push_nodes_flat_batch`.
 */
export function packHostNodesFlat(nodes: HostNode[]): PackedNodesFlat {
  const length = nodes.length
  const meta = new Uint32Array(length * 6)
  const intern = new Map<string, [number, number]>()
  const chunks: Uint8Array[] = []
  let byteLen = 0
  const encoder = getTextEncoder()
  const internString = (value: string | undefined): [number, number] => {
    if (value === undefined) {
      return [0, 0]
    }
    const cached = intern.get(value)
    if (cached !== undefined) {
      return cached
    }
    const encoded = encoder.encode(value)
    const entry: [number, number] = [byteLen, encoded.length]
    intern.set(value, entry)
    chunks.push(encoded)
    byteLen += encoded.length
    return entry
  }
  for (let index = 0; index < length; index++) {
    const row = nodes[index]!
    const base = index * 6
    const tagEntry = internString(row.tag)
    const nsEntry = internString(row.namespace)
    meta[base] = row.parent ?? 0xffff_ffff
    meta[base + 1] = tagEntry[0]
    meta[base + 2] = tagEntry[1]
    meta[base + 3] = nsEntry[0]
    meta[base + 4] = nsEntry[1]
    meta[base + 5] =
      (row.hasTextChild === true ? 1 : 0) |
      (row.document === true ? 2 : 0) |
      (row.shadowRoot === true ? 4 : 0)
  }
  const stringsUtf8 = new Uint8Array(byteLen)
  let offset = 0
  for (let i = 0, len = chunks.length; i < len; i++) {
    const chunk = chunks[i]!
    stringsUtf8.set(chunk, offset)
    offset += chunk.length
  }
  return { meta, stringsUtf8 }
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
 */
export function packHostAttrsAndFlagsFlat(
  nodes: HostNode[],
): PackedAttrsAndFlagsFlat {
  const length = nodes.length
  const nodeFlags = new Uint32Array(length)
  let totalAttrs = 0
  let totalUnits = 0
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
        totalUnits += attr.name.length + attr.value.length
        if (attr.namespace !== undefined) {
          totalUnits += attr.namespace.length
        }
      }
    }
  }

  const attrMeta = new Uint32Array(totalAttrs * 7)
  const attrUnits = new Uint16Array(totalUnits)
  let metaPos = 0
  let unitPos = 0

  for (let index = 0; index < length; index++) {
    const attrs = nodes[index]!.attrs
    if (!attrs) {
      continue
    }
    for (let at = 0, count = attrs.length; at < count; at++) {
      const attr = attrs[at]!
      attrMeta[metaPos] = index
      if (attr.namespace !== undefined) {
        attrMeta[metaPos + 1] = unitPos
        attrMeta[metaPos + 2] = attr.namespace.length
        attrUnits.set(attr.namespace, unitPos)
        unitPos += attr.namespace.length
      } else {
        attrMeta[metaPos + 1] = 0xffff_ffff
        attrMeta[metaPos + 2] = 0
      }
      attrMeta[metaPos + 3] = unitPos
      attrMeta[metaPos + 4] = attr.name.length
      attrUnits.set(attr.name, unitPos)
      unitPos += attr.name.length
      attrMeta[metaPos + 5] = unitPos
      attrMeta[metaPos + 6] = attr.value.length
      attrUnits.set(attr.value, unitPos)
      unitPos += attr.value.length
      metaPos += 7
    }
  }

  return { attrMeta, attrUnits, nodeFlags, hasHostStates }
}
