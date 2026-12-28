import {
  FORM_NON_REQUIRED_INPUT_TYPES,
  FORM_READWRITE_INPUT_TYPES,
  HTML_NS as XHTML_NS,
} from '../../unicode/constants.generated.mts'
import type { EngineElement, EngineState } from '../../state/types.mts'
import { lowerNodeName } from './snapshot.mts'
import type { SoaSnapshot } from './snapshot.mts'

export const FORM_DISABLED = 1
export const FORM_ENABLED = 2
export const FORM_REQUIRED = 4
export const FORM_OPTIONAL = 8
export const FORM_READ_WRITE = 16
export const FORM_READ_ONLY = 32

const TK_INPUT = 1
const TK_TEXTAREA = 2
const TK_SELECT = 3
const TK_BUTTON = 4
const TK_OPTION = 5
const TK_OPTGROUP = 6
const TK_FIELDSET = 7
const TK_LEGEND = 8
const TK_OPT_BOUNDARY = 9
const TK_CUSTOM = 10

const TAG_KIND_BY_NAME: Record<string, number> = {
  input: TK_INPUT,
  textarea: TK_TEXTAREA,
  select: TK_SELECT,
  button: TK_BUTTON,
  option: TK_OPTION,
  optgroup: TK_OPTGROUP,
  fieldset: TK_FIELDSET,
  legend: TK_LEGEND,
  datalist: TK_OPT_BOUNDARY,
  hr: TK_OPT_BOUNDARY,
}

function toInputTypeLookup(types: readonly string[]): Record<string, 1> {
  const map: Record<string, 1> = {}
  for (let i = 0, { length } = types; i < length; i += 1) {
    map[types[i]!] = 1
  }
  return map
}

const READ_WRITE_INPUT_TYPES = toInputTypeLookup(FORM_READWRITE_INPUT_TYPES)
const NON_REQUIRED_INPUT_TYPES = toInputTypeLookup(
  FORM_NON_REQUIRED_INPUT_TYPES,
)

export function isFormRelevantTagName(name: string): boolean {
  return TAG_KIND_BY_NAME[name] !== undefined || name.indexOf('-') >= 0
}

export function clearFormFlagsIfLegendRemoved(
  snap: SoaSnapshot,
  start: number,
  end: number,
): void {
  if (snap.formFlags === null) {
    return
  }
  const legendId = snap.tagIds.get('legend')
  if (legendId === undefined) {
    return
  }
  const tagId = snap._tagId
  for (let d = start; d < end; d++) {
    if (tagId[d] === legendId) {
      snap.formFlags = null
      snap.formEditableReady = false
      return
    }
  }
}

export function patchFormFlagsOnInsertRange(
  snap: SoaSnapshot,
  start: number,
  end: number,
): void {
  const flags = snap.formFlags
  if (flags === null) {
    return
  }
  if (snap.formEditableReady || flags.length < end) {
    snap.formFlags = null
    snap.formEditableReady = false
    return
  }
  const { nodes } = snap
  for (let d = start; d < end; d++) {
    const el = nodes[d]
    if (!el || isFormRelevantTagName(lowerNodeName(el.nodeName))) {
      snap.formFlags = null
      snap.formEditableReady = false
      return
    }
    flags[d] = FORM_READ_ONLY
  }
}

export function patchFormFlagsOnEulerSlots(
  snap: SoaSnapshot,
  slots: number[],
  isInsert: boolean,
): void {
  const flags = snap.formFlags
  if (flags === null) {
    return
  }
  if (isInsert) {
    if (snap.formEditableReady) {
      snap.formFlags = null
      snap.formEditableReady = false
      return
    }
    const { nodes } = snap
    for (let i = 0, len = slots.length; i < len; i++) {
      const s = slots[i]!
      const el = nodes[s]
      if (
        s >= flags.length ||
        !el ||
        isFormRelevantTagName(lowerNodeName(el.nodeName))
      ) {
        snap.formFlags = null
        snap.formEditableReady = false
        return
      }
      flags[s] = FORM_READ_ONLY
    }
    return
  }
  const legendId = snap.tagIds.get('legend')
  if (legendId === undefined) {
    return
  }
  const tagId = snap._tagId
  for (let i = 0, len = slots.length; i < len; i++) {
    if (tagId[slots[i]!] === legendId) {
      snap.formFlags = null
      snap.formEditableReady = false
      return
    }
  }
}

function buildTagKinds(tagIds: Map<string, number>): Uint8Array {
  const kinds = new Uint8Array(tagIds.size + 1)
  tagIds.forEach((id, name) => {
    const known = TAG_KIND_BY_NAME[name]
    if (known !== undefined) {
      kinds[id] = known
    } else if (name.indexOf('-') >= 0) {
      kinds[id] = TK_CUSTOM
    }
  })
  return kinds
}

function computeInputFlags(
  el: EngineElement,
  isDisabled: boolean,
  hasAttr: (e: Element, name: string) => boolean,
): number {
  let f = isDisabled ? FORM_DISABLED : FORM_ENABLED
  let cachedType: string | undefined
  const getType = (): string =>
    cachedType !== undefined ? cachedType : (cachedType = el.type || '')

  if (el.required && NON_REQUIRED_INPUT_TYPES[getType()] !== 1) {
    f |= FORM_REQUIRED
  } else {
    f |= FORM_OPTIONAL
  }
  const input = el as HTMLInputElement
  const rw =
    !input.readOnly &&
    !isDisabled &&
    ((el.namespaceURI === XHTML_NS && !hasAttr(el, 'type')) ||
      READ_WRITE_INPUT_TYPES[getType()] === 1)
  return f | (rw ? FORM_READ_WRITE : FORM_READ_ONLY)
}

function computeControlFlags(
  el: EngineElement,
  tk: number,
  isDisabled: boolean,
  isCe: number,
): number {
  let f = isDisabled ? FORM_DISABLED : FORM_ENABLED
  if (tk === TK_TEXTAREA) {
    f |= el.required ? FORM_REQUIRED : FORM_OPTIONAL
    const rw = !(el as HTMLTextAreaElement).readOnly && !isDisabled
    return f | (rw ? FORM_READ_WRITE : FORM_READ_ONLY)
  }
  if (tk === TK_SELECT) {
    f |= el.required ? FORM_REQUIRED : FORM_OPTIONAL
  } else if (tk === TK_BUTTON) {
    f |= FORM_OPTIONAL
  }
  return f | (isCe === 1 ? FORM_READ_WRITE : FORM_READ_ONLY)
}

function computeNodeFlags(
  engine: EngineState,
  el: Element,
  tk: number,
  fsCount: number,
  parentOptDis: number,
  isCe: number,
  hasAttr: (e: Element, name: string) => boolean,
): number {
  const ee = el as EngineElement
  if (
    tk >= TK_INPUT &&
    tk <= TK_FIELDSET &&
    ('form' in el || tk === TK_OPTGROUP) &&
    'disabled' in el
  ) {
    const isDisabled =
      ee.disabled === true ||
      fsCount > 0 ||
      (tk === TK_OPTION && parentOptDis === 1)
    if (tk === TK_INPUT) {
      return computeInputFlags(ee, isDisabled, hasAttr)
    }
    return computeControlFlags(ee, tk, isDisabled, isCe)
  }
  let f = isCe === 1 ? FORM_READ_WRITE : FORM_READ_ONLY
  if (tk === TK_CUSTOM && engine.matchesNative) {
    if (engine.matchesNative(ee, ':disabled', undefined)) {
      f |= FORM_DISABLED
    } else if (engine.matchesNative(ee, ':enabled', undefined)) {
      f |= FORM_ENABLED
    }
  }
  return f
}

function nextOptgroupDisabled(
  el: Element,
  tk: number,
  parentOptDis: number,
): number {
  if (tk === TK_OPTGROUP) {
    return (el as EngineElement).disabled === true ? 1 : 0
  }
  if (tk === TK_OPTION || tk === TK_SELECT || tk === TK_OPT_BOUNDARY) {
    return 0
  }
  return parentOptDis
}

function nextContentEditable(
  el: Element,
  parentCe: number,
  readAttr: (e: Element, name: string) => string | null,
): number {
  const ce = readAttr(el, 'contenteditable')
  if (ce === '' || ce === 'true' || ce === 'plaintext-only') {
    return 1
  }
  if (ce === 'false') {
    return 0
  }
  return parentCe
}

function populateContentEditableFlags(
  engine: EngineState,
  snap: SoaSnapshot,
  flags: Uint8Array,
): void {
  const { nodes, parentIdx, tagId, tagIds } = snap
  const len = nodes.length
  const tagKinds = buildTagKinds(tagIds)
  const editable = new Uint8Array(len)
  const readAttr =
    engine.attrOf || ((e: Element, name: string) => e.getAttribute(name))

  for (let d = 0; d < len; d++) {
    const el = nodes[d]!
    const parent = parentIdx[d]!
    const isCe = nextContentEditable(
      el,
      parent >= 0 ? editable[parent]! : 0,
      readAttr,
    )
    editable[d] = isCe
    const tk = tagKinds[tagId[d]!]!
    if (tk !== TK_INPUT && tk !== TK_TEXTAREA) {
      flags[d] =
        (flags[d]! & ~(FORM_READ_WRITE | FORM_READ_ONLY)) |
        (isCe === 1 ? FORM_READ_WRITE : FORM_READ_ONLY)
    }
  }
}

function adjustLegendFieldsetCount(
  nodes: Element[],
  tagId: Int32Array,
  tagKinds: Uint8Array,
  seenLegend: Uint8Array,
  tk: number,
  parent: number,
  fsCount: number,
): number {
  if (
    tk !== TK_LEGEND ||
    parent < 0 ||
    tagKinds[tagId[parent]!] !== TK_FIELDSET ||
    seenLegend[parent] !== 0
  ) {
    return fsCount
  }
  seenLegend[parent] = 1
  return (nodes[parent] as EngineElement).disabled === true && fsCount > 0
    ? fsCount - 1
    : fsCount
}

function buildFormFlags(
  engine: EngineState,
  snap: SoaSnapshot,
  includeEditable: boolean,
): Uint8Array {
  const { nodes, parentIdx, tagId, tagIds } = snap
  const len = nodes.length
  const tagKinds = buildTagKinds(tagIds)
  const flags = new Uint8Array(Math.max(len, snap.capacity))
  const fsDisabledCount = new Uint16Array(len)
  const seenLegend = new Uint8Array(len)
  const optDisabled = new Uint8Array(len)
  const editable = includeEditable ? new Uint8Array(len) : null
  const readAttr =
    engine.attrOf || ((e: Element, name: string) => e.getAttribute(name))
  const hasAttr =
    engine.hasAttrOf || ((e: Element, name: string) => e.hasAttribute(name))

  for (let d = 0; d < len; d++) {
    const el = nodes[d]!
    const parent = parentIdx[d]!
    const tk = tagKinds[tagId[d]!]!
    const fsCount = adjustLegendFieldsetCount(
      nodes,
      tagId,
      tagKinds,
      seenLegend,
      tk,
      parent,
      parent >= 0 ? fsDisabledCount[parent]! : 0,
    )
    fsDisabledCount[d] =
      tk === TK_FIELDSET && (el as EngineElement).disabled === true
        ? fsCount + 1
        : fsCount
    const parentOptDis = parent >= 0 ? optDisabled[parent]! : 0
    optDisabled[d] = nextOptgroupDisabled(el, tk, parentOptDis)
    let isCe = 0
    if (editable !== null) {
      isCe = nextContentEditable(
        el,
        parent >= 0 ? editable[parent]! : 0,
        readAttr,
      )
      editable[d] = isCe
    }
    flags[d] = computeNodeFlags(
      engine,
      el,
      tk,
      fsCount,
      parentOptDis,
      isCe,
      hasAttr,
    )
  }
  return flags
}

/**
 * Lazily computes or returns the per-node form-state bit flags, skipping
 * `contenteditable` DOM scans unless `needsEditable` (`:read-write` /
 * `:read-only`) is requested. Returns `null` when `document.designMode ===
 * 'on'`.
 */
export function getFormFlags(
  engine: EngineState,
  snap: SoaSnapshot,
  needsEditable = true,
): Uint8Array | null {
  const doc = snap.nodes[0]?.ownerDocument
  if (doc && doc.designMode === 'on') {
    return null
  }
  let flags = snap.formFlags
  if (flags === null) {
    flags = buildFormFlags(engine, snap, needsEditable)
    snap.formFlags = flags
    snap.formEditableReady = needsEditable
  } else if (needsEditable && !snap.formEditableReady) {
    populateContentEditableFlags(engine, snap, flags)
    snap.formEditableReady = true
  }
  return flags
}
