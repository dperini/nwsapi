import {
  HOOK_OP_ATTR,
  HOOK_OP_ATTR_VAL,
  HOOK_OP_CHILD_ADD,
  HOOK_OP_CHILD_APPEND,
  HOOK_OP_CHILD_REMOVE,
  HOOK_OP_CLASS_TOKEN,
  HOOK_OP_TEXT,
  inspectHookRingRange,
} from '../cache/soa/hook-ring.mts'
import { asciiLower } from '../cache/soa/snapshot.mts'
import type { RuleInvalidationIndex } from './rule-index.mts'

export { buildRuleInvalidationIndex } from './rule-index.mts'
export type { RuleInvalidationIndex } from './rule-index.mts'

const MAX_RING_RECORDS = 64
const MAX_SUBTREE_SCAN = 12

const FORM_DEP_ATTRS = new Set([
  'disabled',
  'readonly',
  'required',
  'type',
  'contenteditable',
  'checked',
  'selected',
  'open',
  'hidden',
  'value',
  'href',
  'lang',
  'dir',
  'min',
  'max',
  'step',
  'pattern',
  'placeholder',
])

const ringOpsBuf: number[] = []
const ringTargetsBuf: Array<Node | null> = []
const ringArgsBuf: Array<Node | string | null> = []

function markRules(
  list: number[] | undefined,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): void {
  if (list === undefined) {
    return
  }
  for (let i = 0, len = list.length; i < len; i++) {
    const r = list[i]!
    if (stampBuf[r] !== stamp) {
      stampBuf[r] = stamp
      out[out.length] = r
    }
  }
}

function markRulesForClassString(
  idx: RuleInvalidationIndex,
  rawClass: string,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): void {
  const len = rawClass.length
  let i = 0
  while (i < len) {
    while (i < len && rawClass.charCodeAt(i) <= 32) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && rawClass.charCodeAt(end) > 32) {
      end++
    }
    markRules(idx.byClass.get(rawClass.slice(i, end)), stampBuf, stamp, out)
    i = end + 1
  }
}

function markElementAttrs(
  idx: RuleInvalidationIndex,
  el: Element,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): void {
  if (el.hasAttributes && !el.hasAttributes()) {
    return
  }
  const attrs = el.attributes
  if (!attrs) {
    markRules(idx.allClassRules, stampBuf, stamp, out)
    markRules(idx.allIdRules, stampBuf, stamp, out)
    return
  }
  for (let a = 0, aLen = attrs.length; a < aLen; a++) {
    const attr = attrs[a]!
    const lower = asciiLower(attr.name)
    markRules(idx.byAttr.get(lower), stampBuf, stamp, out)
    if (lower === 'class' && attr.value) {
      markRulesForClassString(idx, attr.value, stampBuf, stamp, out)
    } else if (lower === 'id' && attr.value) {
      markRules(idx.byId.get(attr.value), stampBuf, stamp, out)
    }
    if (FORM_DEP_ATTRS.has(lower)) {
      markRules(idx.byForm, stampBuf, stamp, out)
    }
  }
}

function markRulesForSubtree(
  idx: RuleInvalidationIndex,
  rootNode: Node,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): boolean {
  if (rootNode.nodeType !== 1) {
    markRules(idx.byText, stampBuf, stamp, out)
    return true
  }
  const stack: Element[] = [rootNode as Element]
  let visited = 0
  while (stack.length > 0) {
    if (++visited > MAX_SUBTREE_SCAN) {
      return false
    }
    const el = stack.pop()!
    markRules(
      idx.byTag.get(asciiLower(el.localName || el.nodeName)),
      stampBuf,
      stamp,
      out,
    )
    markElementAttrs(idx, el, stampBuf, stamp, out)
    let c = el.firstElementChild
    while (c !== null) {
      stack[stack.length] = c
      c = c.nextElementSibling
    }
  }
  markRules(idx.byStructural, stampBuf, stamp, out)
  markRules(idx.byWild, stampBuf, stamp, out)
  return true
}

function markRulesForAttrName(
  idx: RuleInvalidationIndex,
  attrName: string | null,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): boolean {
  if (!attrName) {
    return false
  }
  const lower = asciiLower(attrName)
  if (lower === 'class') {
    markRules(idx.allClassRules, stampBuf, stamp, out)
    markRules(idx.byWild, stampBuf, stamp, out)
    return true
  }
  if (lower === 'id') {
    markRules(idx.allIdRules, stampBuf, stamp, out)
    markRules(idx.byAttr.get('id'), stampBuf, stamp, out)
    markRules(idx.byWild, stampBuf, stamp, out)
    return true
  }
  markRules(idx.byAttr.get(lower), stampBuf, stamp, out)
  if (FORM_DEP_ATTRS.has(lower)) {
    markRules(idx.byForm, stampBuf, stamp, out)
  }
  markRules(idx.byWild, stampBuf, stamp, out)
  return true
}

function applySingleHookOp(
  idx: RuleInvalidationIndex,
  op: number,
  arg: Node | string | null | undefined,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): boolean {
  if (op === HOOK_OP_CLASS_TOKEN) {
    if (typeof arg === 'string' && arg.length > 0) {
      markRules(idx.byClass.get(arg), stampBuf, stamp, out)
      markRules(idx.byAttr.get('class'), stampBuf, stamp, out)
    } else {
      markRules(idx.allClassRules, stampBuf, stamp, out)
    }
    markRules(idx.byWild, stampBuf, stamp, out)
    return true
  }
  if (op === HOOK_OP_ATTR || op === HOOK_OP_ATTR_VAL) {
    return markRulesForAttrName(
      idx,
      typeof arg === 'string' ? arg : null,
      stampBuf,
      stamp,
      out,
    )
  }
  if (op === HOOK_OP_TEXT) {
    markRules(idx.byText, stampBuf, stamp, out)
    return true
  }
  if (
    op === HOOK_OP_CHILD_ADD ||
    op === HOOK_OP_CHILD_APPEND ||
    op === HOOK_OP_CHILD_REMOVE
  ) {
    return Boolean(
      arg &&
      typeof arg === 'object' &&
      markRulesForSubtree(idx, arg, stampBuf, stamp, out),
    )
  }
  return false
}

/**
 * Resolves the exact subset of rule indices invalidated by `DOM_HOOKS` ring
 * records in `(fromVer, toVer]`. Returns `false` when full recalc is required.
 */
export function collectDirtyRulesFromHookRange(
  idx: RuleInvalidationIndex,
  fromVer: number,
  toVer: number,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): boolean {
  out.length = 0
  if (fromVer === toVer) {
    return true
  }
  try {
    if (
      !inspectHookRingRange(
        fromVer,
        toVer,
        MAX_RING_RECORDS,
        ringOpsBuf,
        ringTargetsBuf,
        ringArgsBuf,
      )
    ) {
      return false
    }
    for (let i = 0, len = ringOpsBuf.length; i < len; i++) {
      if (
        !applySingleHookOp(
          idx,
          ringOpsBuf[i]!,
          ringArgsBuf[i],
          stampBuf,
          stamp,
          out,
        )
      ) {
        return false
      }
    }
    return true
  } finally {
    ringOpsBuf.length = 0
    ringTargetsBuf.length = 0
    ringArgsBuf.length = 0
  }
}

function applyChildListRecord(
  idx: RuleInvalidationIndex,
  rec: MutationRecord,
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): boolean {
  for (let a = 0, aLen = rec.addedNodes.length; a < aLen; a++) {
    if (!markRulesForSubtree(idx, rec.addedNodes[a]!, stampBuf, stamp, out)) {
      return false
    }
  }
  for (let r = 0, rLen = rec.removedNodes.length; r < rLen; r++) {
    if (!markRulesForSubtree(idx, rec.removedNodes[r]!, stampBuf, stamp, out)) {
      return false
    }
  }
  return true
}

/**
 * Resolves the exact subset of rule indices invalidated by `MutationRecord[]`.
 * Returns `false` when full recalc is required.
 */
export function collectDirtyRulesFromRecords(
  idx: RuleInvalidationIndex,
  records: MutationRecord[],
  stampBuf: Uint32Array,
  stamp: number,
  out: number[],
): boolean {
  out.length = 0
  if (records.length === 0) {
    return true
  }
  if (records.length > MAX_RING_RECORDS) {
    return false
  }
  for (let i = 0, len = records.length; i < len; i++) {
    const rec = records[i]!
    if (rec.type === 'attributes') {
      if (!markRulesForAttrName(idx, rec.attributeName, stampBuf, stamp, out)) {
        return false
      }
    } else if (rec.type === 'characterData') {
      markRules(idx.byText, stampBuf, stamp, out)
    } else if (rec.type === 'childList') {
      if (!applyChildListRecord(idx, rec, stampBuf, stamp, out)) {
        return false
      }
    } else {
      return false
    }
  }
  return true
}

function diffSmallElementLists(
  prev: readonly Element[],
  next: readonly Element[],
): { added: Element[]; removed: Element[] } | null {
  const added: Element[] = []
  const removed: Element[] = []
  for (let i = 0, nLen = next.length; i < nLen; i++) {
    const el = next[i]!
    if (prev.indexOf(el) === -1) {
      added[added.length] = el
    }
  }
  for (let i = 0, pLen = prev.length; i < pLen; i++) {
    const el = prev[i]!
    if (next.indexOf(el) === -1) {
      removed[removed.length] = el
    }
  }
  return added.length > 0 || removed.length > 0 ? { added, removed } : null
}

function areElementListsEqual(
  prev: readonly Element[],
  next: readonly Element[],
): boolean {
  if (prev.length !== next.length) {
    return false
  }
  for (let i = 0, len = prev.length; i < len; i++) {
    if (prev[i] !== next[i]) {
      return false
    }
  }
  return true
}

/**
 * Computes added and removed elements between `prev` and `next` element lists.
 */
export function diffElementLists(
  prev: readonly Element[],
  next: readonly Element[],
): { added: Element[]; removed: Element[] } | null {
  const pLen = prev.length
  const nLen = next.length
  if (areElementListsEqual(prev, next)) {
    return null
  }
  if (pLen === 0) {
    return { added: next.slice(), removed: [] }
  }
  if (nLen === 0) {
    return { added: [], removed: prev.slice() }
  }
  if (pLen <= 4 && nLen <= 4) {
    return diffSmallElementLists(prev, next)
  }
  const added: Element[] = []
  const removed: Element[] = []
  const remaining = new Set<Element>(prev)
  for (let i = 0; i < nLen; i++) {
    const el = next[i]!
    if (!remaining.delete(el)) {
      added[added.length] = el
    }
  }
  if (remaining.size > 0) {
    remaining.forEach(el => {
      removed[removed.length] = el
    })
  }
  return added.length > 0 || removed.length > 0 ? { added, removed } : null
}
