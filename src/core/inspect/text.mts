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

function appendCollapsedText(
  state: { out: string; pendingSpace: boolean },
  raw: string,
  targetLen: number,
): void {
  for (let i = 0, len = raw.length; i < len; i++) {
    if (state.out.length >= targetLen) {
      return
    }
    const c = raw.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) {
      if (state.out.length > 0) {
        state.pendingSpace = true
      }
      continue
    }
    if (state.pendingSpace) {
      state.out += ' '
      state.pendingSpace = false
      if (state.out.length >= targetLen) {
        return
      }
    }
    state.out += raw.charAt(i)
  }
}

/**
 * Collects collapsed visible text up to `maxLen` characters via an early-abort
 * depth-first walk so large landmark containers never serialize megabytes.
 */
export function readBoundedText(el: Element, maxLen: number): string {
  if (maxLen <= 0) {
    return ''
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
 * Builds dense `tagKind` (`0=other`, `1=interactive`, `2=a`, `3=input`,
 * `4=landmark`) and `tagNames` arrays indexed by `snap.tagId`.
 */
export function buildTagKindTables(snap: SoaSnapshot): {
  tagKind: Uint8Array
  tagNames: string[]
} {
  const size = snap.tagIds.size + 1
  const tagKind = new Uint8Array(size)
  const tagNames: string[] = []
  tagNames.length = size
  snap.tagIds.forEach((id, name) => {
    tagNames[id] = name
    if (name === 'a') {
      tagKind[id] = 2
    } else if (name === 'input') {
      tagKind[id] = 3
    } else if (INTERACTIVE_TAGS.has(name)) {
      tagKind[id] = 1
    } else if (LANDMARK_TAGS.has(name)) {
      tagKind[id] = 4
    }
  })
  return { tagKind, tagNames }
}
