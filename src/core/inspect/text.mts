import type { SoaSnapshot } from '../cache/soa/snapshot.mts'

export const INTERACTIVE_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'details',
])

export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'textbox',
  'combobox',
  'listbox',
  'menuitem',
  'option',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
])

export const LANDMARK_TAGS = new Set([
  'main',
  'nav',
  'header',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'dialog',
])

const LABEL_ATTRS = ['aria-label', 'placeholder', 'title', 'alt'] as const

function pushChildrenReversed(stack: Node[], node: Node): void {
  const base = stack.length
  let c = node.firstChild
  while (c) {
    stack[stack.length] = c
    c = c.nextSibling
  }
  for (let l = base, r = stack.length - 1; l < r; l++, r--) {
    const tmp = stack[l]!
    stack[l] = stack[r]!
    stack[r] = tmp
  }
}

function isTextSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

function appendCollapsedText(
  state: { out: string; pendingSpace: boolean },
  raw: string,
  targetLen: number,
): void {
  const len = raw.length
  let i = 0
  while (i < len) {
    if (state.out.length >= targetLen) {
      return
    }
    if (isTextSpace(raw.charCodeAt(i))) {
      if (state.out.length > 0) {
        state.pendingSpace = true
      }
      do {
        i++
      } while (i < len && isTextSpace(raw.charCodeAt(i)))
      continue
    }
    if (state.pendingSpace) {
      state.out += ' '
      state.pendingSpace = false
      if (state.out.length >= targetLen) {
        return
      }
    }
    const runStart = i
    const remaining = targetLen - state.out.length
    const maxEnd = runStart + remaining < len ? runStart + remaining : len
    i++
    while (i < maxEnd && !isTextSpace(raw.charCodeAt(i))) {
      i++
    }
    state.out += runStart === 0 && i === len ? raw : raw.slice(runStart, i)
  }
}

function collapseSingleText(raw: string, maxLen: number): string {
  const len = raw.length
  if (len === 0) {
    return ''
  }
  // Fast scan: check if raw is already clean (no leading/trailing/repeated/non-space whitespace).
  let i = 0
  if (!isTextSpace(raw.charCodeAt(0))) {
    let clean = true
    let prevSpace = false
    const limit = len <= maxLen ? len : maxLen + 1
    for (i = 0; i < limit; i++) {
      const c = raw.charCodeAt(i)
      if (isTextSpace(c)) {
        if (c !== 32 || prevSpace) {
          clean = false
          break
        }
        prevSpace = true
      } else {
        prevSpace = false
      }
    }
    if (clean && !prevSpace) {
      return len <= maxLen ? raw : raw.slice(0, Math.max(0, maxLen - 1)) + '…'
    }
  }
  const targetLen = maxLen + 1
  const state = { out: '', pendingSpace: false }
  appendCollapsedText(state, raw, targetLen)
  if (state.out.length <= maxLen) {
    return state.out
  }
  return state.out.slice(0, Math.max(0, maxLen - 1)) + '…'
}

/**
 * Collects collapsed visible text up to `maxLen` characters via an early-abort
 * depth-first walk so large landmark containers never serialize megabytes.
 */
export function readBoundedText(el: Element, maxLen: number): string {
  if (maxLen <= 0) {
    return ''
  }
  const first = el.firstChild
  if (!first) {
    return ''
  }
  if (first.nodeType === 3 && first.nextSibling === null) {
    return collapseSingleText(first.nodeValue || '', maxLen)
  }
  const targetLen = maxLen + 1
  const state = { out: '', pendingSpace: false }
  const stack: Node[] = []
  pushChildrenReversed(stack, el)

  while (stack.length > 0 && state.out.length < targetLen) {
    const node = stack.pop()!
    if (node.nodeType === 3) {
      appendCollapsedText(state, node.nodeValue || '', targetLen)
    } else if (node.nodeType === 1) {
      pushChildrenReversed(stack, node)
    }
  }
  if (state.out.length <= maxLen) {
    return state.out
  }
  return state.out.slice(0, Math.max(0, maxLen - 1)) + '…'
}

export function readElementLabel(el: Element): string | null {
  for (let i = 0, len = LABEL_ATTRS.length; i < len; i++) {
    const val = el.getAttribute(LABEL_ATTRS[i]!)
    if (val) {
      return val
    }
  }
  return null
}

/**
 * Presence-guarded label reader using cached SoA attribute presence arrays to
 * avoid DOM `getAttribute` calls when no label attribute is present.
 */
export function readElementLabelFromSnap(
  el: Element,
  denseIdx: number,
  ariaLabel: Uint8Array,
  placeholder: Uint8Array,
  title: Uint8Array,
  alt: Uint8Array,
): string | null {
  if (ariaLabel[denseIdx] === 1) {
    const val = el.getAttribute('aria-label')
    if (val) {
      return val
    }
  }
  if (placeholder[denseIdx] === 1) {
    const val = el.getAttribute('placeholder')
    if (val) {
      return val
    }
  }
  if (title[denseIdx] === 1) {
    const val = el.getAttribute('title')
    if (val) {
      return val
    }
  }
  if (alt[denseIdx] === 1) {
    const val = el.getAttribute('alt')
    if (val) {
      return val
    }
  }
  return null
}

/**
 * Returns a cached reverse map `tagId -> tagName` on `snap` (O(1) when
 * unchanged).
 */
export function getSnapTagNames(snap: SoaSnapshot): string[] {
  const curSize = snap.tagIds.size
  if (snap._tagNames !== null && snap._tagNamesLen === curSize) {
    return snap._tagNames
  }
  const names = snap._tagNames ?? []
  names.length = curSize + 1
  const minId = snap._tagNamesLen + 1
  snap.tagIds.forEach((id, name) => {
    if (id >= minId) {
      names[id] = name
    }
  })
  snap._tagNames = names
  snap._tagNamesLen = curSize
  return names
}

/**
 * Returns a cached reverse map `classId -> className` on `snap` (O(1) when
 * unchanged).
 */
export function getSnapClassNames(snap: SoaSnapshot): string[] {
  const curSize = snap.classIds.size
  if (snap._classNames !== null && snap._classNamesLen === curSize) {
    return snap._classNames
  }
  const names = snap._classNames ?? []
  names.length = curSize
  const minId = snap._classNamesLen
  snap.classIds.forEach((id, name) => {
    if (id >= minId) {
      names[id] = name
    }
  })
  snap._classNames = names
  snap._classNamesLen = curSize
  return names
}

/**
 * Returns a cached reverse map `idId -> idName` on `snap` (O(1) when
 * unchanged).
 */
export function getSnapIdNames(snap: SoaSnapshot): string[] {
  const curSize = snap.idIds.size
  if (snap._idNames !== null && snap._idNamesLen === curSize) {
    return snap._idNames
  }
  const names = snap._idNames ?? []
  names.length = curSize + 1
  const minId = snap._idNamesLen + 1
  snap.idIds.forEach((id, name) => {
    if (id >= minId) {
      names[id] = name
    }
  })
  snap._idNames = names
  snap._idNamesLen = curSize
  return names
}

/**
 * Builds dense `tagKind` (`0=other`, `1=interactive`, `2=a`, `3=input`,
 * `4=landmark`) and cached `tagNames` arrays indexed by `snap.tagId`.
 */
export function buildTagKindTables(snap: SoaSnapshot): {
  tagKind: Uint8Array
  tagNames: string[]
} {
  const tagNames = getSnapTagNames(snap)
  const size = tagNames.length
  const tagKind = new Uint8Array(size)
  for (let id = 1; id < size; id++) {
    const name = tagNames[id]
    if (name === 'a') {
      tagKind[id] = 2
    } else if (name === 'input') {
      tagKind[id] = 3
    } else if (name !== undefined && INTERACTIVE_TAGS.has(name)) {
      tagKind[id] = 1
    } else if (name !== undefined && LANDMARK_TAGS.has(name)) {
      tagKind[id] = 4
    }
  }
  return { tagKind, tagNames }
}
