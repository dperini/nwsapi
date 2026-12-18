import { notifyShadowRootAttached } from './composed.mts'
import {
  clearTokenListCache,
  installMethodHook,
  patchAttrSetter,
  patchAttrValSetter,
  patchClassListGetter,
  patchElementSpecializedMethods,
  patchGetterRebuild,
  patchRebuildMethod,
  patchRebuildSetter,
  patchTextContentSetter,
  patchTextMethod,
  patchTextSetter,
  patchTokenListProto,
} from './proto-hooks.mts'
import type { HookPatchEntry } from './proto-hooks.mts'
import { isNodeLiveForHooks } from './root.mts'
import type { SoaRoot } from './types.mts'
import {
  clearHookRingRefs,
  getDomHookVersion,
  HOOK_OP_CHILD_ADD,
  HOOK_OP_CHILD_APPEND,
  HOOK_OP_CHILD_REMOVE,
  HOOK_OP_REBUILD,
  HOOK_OP_TEXT,
  pushHookRecord,
} from './hook-ring.mts'

function recordNodeInsert(
  parent: Node,
  c: Node | null,
  prevParent: Node | null,
  isAppend = false,
): void {
  const parentLive = isNodeLiveForHooks(parent)
  if (c && c.nodeType === 1) {
    if (prevParent !== null && isNodeLiveForHooks(prevParent)) {
      pushHookRecord(HOOK_OP_CHILD_REMOVE, prevParent, c)
    }
    if (parentLive) {
      pushHookRecord(
        isAppend ? HOOK_OP_CHILD_APPEND : HOOK_OP_CHILD_ADD,
        parent,
        c,
      )
    }
  } else if (c && c.nodeType === 11) {
    if (parentLive) {
      pushHookRecord(HOOK_OP_REBUILD, parent, null)
    }
  } else if (parentLive) {
    pushHookRecord(HOOK_OP_TEXT, parent, null)
  }
}

function patchNodeSpecializedMethods(
  patches: HookPatchEntry[],
  proto: object | undefined,
): void {
  if (!proto) {
    return
  }
  installMethodHook(
    patches,
    proto,
    'appendChild',
    orig =>
      function (this: Node, child: unknown) {
        const c = child as Node | null
        const prevParent = c && c.nodeType === 1 ? c.parentNode : null
        const res = orig.call(this, child)
        recordNodeInsert(this, c, prevParent, true)
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'removeChild',
    orig =>
      function (this: Node, child: unknown) {
        const c = child as Node | null
        const res = orig.call(this, child)
        if (isNodeLiveForHooks(this)) {
          pushHookRecord(
            c && c.nodeType === 1 ? HOOK_OP_CHILD_REMOVE : HOOK_OP_TEXT,
            this,
            c && c.nodeType === 1 ? c : null,
          )
        }
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'insertBefore',
    orig =>
      function (this: Node, child: unknown, ref: unknown) {
        const c = child as Node | null
        const prevParent = c && c.nodeType === 1 ? c.parentNode : null
        const res = orig.call(this, child, ref)
        recordNodeInsert(this, c, prevParent)
        return res
      },
  )
  patchRebuildMethod(patches, proto, 'replaceChild')
}

export { getDomHookVersion }

interface HookWindowState {
  patches: HookPatchEntry[]
  active: boolean
}

let hookToggleEpoch = 1
let hookedWindows: WeakMap<object, HookWindowState> | null = null

function getHookedWindows(): WeakMap<object, HookWindowState> | null {
  if (hookedWindows === null && typeof WeakMap === 'function') {
    hookedWindows = new WeakMap<object, HookWindowState>()
  }
  return hookedWindows
}

/**
 * Returns an epoch incremented whenever DOM hooks are toggled on or off for
 * any realm, allowing `SoaStateCell` to cache `domHooksActive` without
 * crossing `doc.defaultView` on every query.
 */
export function getDomHookToggleEpoch(): number {
  return hookToggleEpoch
}

/**
 * Bumps the DOM hook version counter and records a full-rebuild barrier.
 */
export function bumpDomHookVersion(): void {
  pushHookRecord(HOOK_OP_REBUILD, null, null)
}

function getWindowForRoot(root: SoaRoot | null | undefined): object | null {
  if (!root) {
    return null
  }
  const doc =
    root.nodeType === 9
      ? (root as Document)
      : (root as ShadowRoot).host?.ownerDocument || root.ownerDocument
  const win = doc?.defaultView
  if (win && typeof win === 'object') {
    return win
  }
  return typeof globalThis === 'object' ? globalThis : null
}

/**
 * Returns `true` when opt-in DOM hooks are currently installed for `root`'s
 * window realm.
 */
export function isDomHooksActive(root: SoaRoot | null | undefined): boolean {
  const win = getWindowForRoot(root)
  return win !== null && hookedWindows?.get(win)?.active === true
}

interface DomRealm {
  Element?: { prototype?: object }
  Node?: { prototype?: object }
  CharacterData?: { prototype?: object }
  Text?: { prototype?: object }
  Document?: { prototype?: object }
  DocumentFragment?: { prototype?: object }
  ShadowRoot?: { prototype?: object }
  DOMTokenList?: { prototype?: object }
  Attr?: { prototype?: object }
  NamedNodeMap?: { prototype?: object }
  CSSStyleDeclaration?: { prototype?: object }
  HTMLElement?: { prototype?: object }
  HTMLInputElement?: { prototype?: object }
  HTMLButtonElement?: { prototype?: object }
  HTMLSelectElement?: { prototype?: object }
  HTMLTextAreaElement?: { prototype?: object }
  HTMLFieldSetElement?: { prototype?: object }
  HTMLOptGroupElement?: { prototype?: object }
  HTMLOptionElement?: { prototype?: object }
  HTMLDetailsElement?: { prototype?: object }
  HTMLDialogElement?: { prototype?: object }
  HTMLAnchorElement?: { prototype?: object }
  HTMLLinkElement?: { prototype?: object }
  HTMLAreaElement?: { prototype?: object }
  HTMLLabelElement?: { prototype?: object }
  HTMLImageElement?: { prototype?: object }
}

const ELEMENT_REBUILD_METHODS = [
  'setAttributeNS',
  'setAttributeNode',
  'setAttributeNodeNS',
  'removeAttributeNS',
  'removeAttributeNode',
  'prepend',
  'before',
  'after',
  'replaceWith',
  'replaceChildren',
  'insertAdjacentHTML',
  'insertAdjacentText',
] as const

const PARENT_NODE_METHODS = ['append', 'prepend', 'replaceChildren'] as const

const NAMED_NODE_MAP_METHODS = [
  'setNamedItem',
  'setNamedItemNS',
  'removeNamedItem',
  'removeNamedItemNS',
] as const

const HTML_ELEMENT_ATTR_SETTERS: ReadonlyArray<readonly [string, string]> = [
  ['hidden', 'hidden'],
  ['title', 'title'],
  ['lang', 'lang'],
  ['dir', 'dir'],
  ['tabIndex', 'tabindex'],
  ['contentEditable', 'contenteditable'],
  ['inert', 'inert'],
  ['role', 'role'],
  ['ariaDisabled', 'aria-disabled'],
  ['ariaHidden', 'aria-hidden'],
  ['ariaLabel', 'aria-label'],
]

const FORM_CONTROL_ATTR_SETTERS: ReadonlyArray<readonly [string, string]> = [
  ['disabled', 'disabled'],
  ['required', 'required'],
  ['readOnly', 'readonly'],
  ['type', 'type'],
  ['name', 'name'],
  ['value', 'value'],
  ['defaultValue', 'value'],
  ['placeholder', 'placeholder'],
]

const INPUT_EXTRA_ATTR_SETTERS: ReadonlyArray<readonly [string, string]> = [
  ['checked', 'checked'],
  ['defaultChecked', 'checked'],
]

const OPTION_ATTR_SETTERS: ReadonlyArray<readonly [string, string]> = [
  ['disabled', 'disabled'],
  ['selected', 'selected'],
  ['defaultSelected', 'selected'],
  ['value', 'value'],
]

const SELECT_EXTRA_ATTR_SETTERS: ReadonlyArray<readonly [string, string]> = [
  ['multiple', 'multiple'],
  ['selectedIndex', 'selected'],
]

function patchRebuildMethods(
  patches: HookPatchEntry[],
  proto: object | undefined,
  names: readonly string[],
): void {
  for (let i = 0, len = names.length; i < len; i++) {
    patchRebuildMethod(patches, proto, names[i]!)
  }
}

function patchAttrSetterPairs(
  patches: HookPatchEntry[],
  proto: object | undefined,
  pairs: ReadonlyArray<readonly [string, string]>,
): void {
  for (let i = 0, len = pairs.length; i < len; i++) {
    const pair = pairs[i]!
    patchAttrSetter(patches, proto, pair[0], pair[1])
  }
}

function patchRealmMethods(patches: HookPatchEntry[], realm: DomRealm): void {
  const elemProto = realm.Element?.prototype
  patchElementSpecializedMethods(patches, elemProto)
  patchRebuildMethods(patches, elemProto, ELEMENT_REBUILD_METHODS)
  installMethodHook(
    patches,
    elemProto,
    'attachShadow',
    orig =>
      function (this: Element, init: unknown) {
        const sr = orig.call(this, init) as ShadowRoot
        if (isNodeLiveForHooks(this)) {
          pushHookRecord(HOOK_OP_REBUILD, this, null)
        }
        notifyShadowRootAttached(this, sr)
        return sr
      },
  )
  patchNodeSpecializedMethods(patches, realm.Node?.prototype)
  patchRebuildMethods(patches, realm.Document?.prototype, PARENT_NODE_METHODS)
  patchRebuildMethods(
    patches,
    realm.DocumentFragment?.prototype,
    PARENT_NODE_METHODS,
  )
  patchTokenListProto(patches, realm.DOMTokenList?.prototype)
  patchRebuildMethods(
    patches,
    realm.NamedNodeMap?.prototype,
    NAMED_NODE_MAP_METHODS,
  )
  patchRebuildMethods(patches, realm.CSSStyleDeclaration?.prototype, [
    'setProperty',
    'removeProperty',
  ])
  const charDataProto = realm.CharacterData?.prototype
  patchTextMethod(patches, charDataProto, 'appendData')
  patchTextMethod(patches, charDataProto, 'deleteData')
  patchTextMethod(patches, charDataProto, 'insertData')
  patchTextMethod(patches, charDataProto, 'replaceData')
  patchTextMethod(patches, realm.Text?.prototype, 'splitText')
}

function patchFormSetters(patches: HookPatchEntry[], realm: DomRealm): void {
  const inputProto = realm.HTMLInputElement?.prototype
  const selectProto = realm.HTMLSelectElement?.prototype
  patchAttrSetterPairs(patches, inputProto, FORM_CONTROL_ATTR_SETTERS)
  patchAttrSetterPairs(patches, inputProto, INPUT_EXTRA_ATTR_SETTERS)
  patchAttrSetterPairs(
    patches,
    realm.HTMLButtonElement?.prototype,
    FORM_CONTROL_ATTR_SETTERS,
  )
  patchAttrSetterPairs(patches, selectProto, FORM_CONTROL_ATTR_SETTERS)
  patchAttrSetterPairs(patches, selectProto, SELECT_EXTRA_ATTR_SETTERS)
  patchAttrSetterPairs(
    patches,
    realm.HTMLTextAreaElement?.prototype,
    FORM_CONTROL_ATTR_SETTERS,
  )
  patchAttrSetter(
    patches,
    realm.HTMLFieldSetElement?.prototype,
    'disabled',
    'disabled',
  )
  patchAttrSetter(
    patches,
    realm.HTMLOptGroupElement?.prototype,
    'disabled',
    'disabled',
  )
  patchAttrSetterPairs(
    patches,
    realm.HTMLOptionElement?.prototype,
    OPTION_ATTR_SETTERS,
  )
}

function patchElementSpecificSetters(
  patches: HookPatchEntry[],
  realm: DomRealm,
): void {
  patchAttrSetter(patches, realm.HTMLDetailsElement?.prototype, 'open', 'open')
  patchAttrSetter(patches, realm.HTMLDialogElement?.prototype, 'open', 'open')
  patchAttrSetter(patches, realm.HTMLAnchorElement?.prototype, 'href', 'href')
  patchAttrSetter(patches, realm.HTMLLinkElement?.prototype, 'href', 'href')
  patchAttrSetter(patches, realm.HTMLAreaElement?.prototype, 'href', 'href')
  patchAttrSetter(patches, realm.HTMLLabelElement?.prototype, 'htmlFor', 'for')
  patchAttrSetter(patches, realm.HTMLImageElement?.prototype, 'src', 'src')
}

function patchRealmSetters(patches: HookPatchEntry[], realm: DomRealm): void {
  const elemProto = realm.Element?.prototype
  const htmlProto = realm.HTMLElement?.prototype
  const styleProto = realm.CSSStyleDeclaration?.prototype
  patchClassListGetter(patches, elemProto)
  patchAttrValSetter(patches, elemProto, 'id', 'id')
  patchAttrValSetter(patches, elemProto, 'className', 'class')
  patchAttrSetter(patches, elemProto, 'slot', 'slot')
  patchRebuildSetter(patches, elemProto, 'innerHTML', true)
  patchRebuildSetter(patches, elemProto, 'outerHTML', true)
  patchRebuildSetter(patches, realm.ShadowRoot?.prototype, 'innerHTML', false)
  patchTextContentSetter(patches, realm.Node?.prototype)
  patchTextSetter(patches, realm.Node?.prototype, 'nodeValue')
  patchTextSetter(patches, realm.CharacterData?.prototype, 'data')
  patchRebuildSetter(patches, realm.Attr?.prototype, 'value', false)
  patchRebuildSetter(patches, styleProto, 'cssText', false)
  patchRebuildSetter(patches, styleProto, 'display', false)
  patchRebuildSetter(patches, styleProto, 'visibility', false)
  patchRebuildSetter(patches, htmlProto, 'innerText', true)
  patchAttrSetterPairs(patches, htmlProto, HTML_ELEMENT_ATTR_SETTERS)
  patchGetterRebuild(patches, htmlProto, 'dataset')
  patchFormSetters(patches, realm)
  patchElementSpecificSetters(patches, realm)
}

function installHooksForWindow(win: object): void {
  const map = getHookedWindows()
  if (!map) {
    return
  }
  const existing = map.get(win)
  if (existing?.active) {
    return
  }
  const realm = win as DomRealm
  const patches: HookPatchEntry[] = []
  patchRealmMethods(patches, realm)
  patchRealmSetters(patches, realm)

  if (patches.length > 0) {
    pushHookRecord(HOOK_OP_REBUILD, null, null)
    hookToggleEpoch++
    map.set(win, { patches, active: true })
  }
}

function uninstallHooksForWindow(win: object): void {
  const state = hookedWindows?.get(win)
  if (!state || !state.active) {
    return
  }
  const { patches } = state
  for (let i = patches.length - 1; i >= 0; i--) {
    const entry = patches[i]!
    try {
      Object.defineProperty(entry.target, entry.prop, entry.descriptor)
    } catch {}
  }
  state.patches = []
  state.active = false
  clearTokenListCache()
  clearHookRingRefs()
  pushHookRecord(HOOK_OP_REBUILD, null, null)
  hookToggleEpoch++
}

/**
 * Installs or uninstalls opt-in prototype mutation hooks for `doc`'s window
 * realm so standalone `select()`/`first()` queries can bypass
 * `MutationObserver` via a zero-alloc JS mutation ring buffer.
 */
export function setDomHooksEnabled(
  root: SoaRoot | null | undefined,
  enabled: boolean,
): void {
  const win = getWindowForRoot(root)
  if (!win) {
    return
  }
  if (enabled) {
    installHooksForWindow(win)
  } else {
    uninstallHooksForWindow(win)
  }
}
