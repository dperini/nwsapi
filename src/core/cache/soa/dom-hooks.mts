interface HookPatchEntry {
  target: object
  prop: string
  descriptor: PropertyDescriptor
}

interface HookWindowState {
  patches: HookPatchEntry[]
  active: boolean
}

let globalHookVersion = 1
let hookToggleEpoch = 1
let hookedWindows: WeakMap<object, HookWindowState> | null = null

function getHookedWindows(): WeakMap<object, HookWindowState> | null {
  if (hookedWindows === null && typeof WeakMap === 'function') {
    hookedWindows = new WeakMap<object, HookWindowState>()
  }
  return hookedWindows
}

/**
 * Returns the monotonically increasing DOM hook version counter.
 */
export function getDomHookVersion(): number {
  return globalHookVersion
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
 * Bumps the DOM hook version counter (called by hooked DOM mutators).
 */
export function bumpDomHookVersion(): void {
  globalHookVersion++
}

function getWindowForDoc(doc: Document | null | undefined): object | null {
  if (!doc) {
    return null
  }
  const win = doc.defaultView
  if (win && typeof win === 'object') {
    return win
  }
  return typeof globalThis === 'object' ? globalThis : null
}

/**
 * Returns `true` when opt-in DOM hooks are currently installed for `doc`'s
 * window realm.
 */
export function isDomHooksActive(doc: Document | null | undefined): boolean {
  const win = getWindowForDoc(doc)
  return win !== null && hookedWindows?.get(win)?.active === true
}

function patchMethod(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
): void {
  if (!proto) {
    return
  }
  const desc = Object.getOwnPropertyDescriptor(proto, prop)
  if (!desc || !desc.configurable || typeof desc.value !== 'function') {
    return
  }
  const orig = desc.value as (...args: unknown[]) => unknown
  Object.defineProperty(proto, prop, {
    configurable: true,
    enumerable: Boolean(desc.enumerable),
    writable: Boolean(desc.writable),
    value(this: unknown, ...args: unknown[]) {
      globalHookVersion++
      return orig.apply(this, args)
    },
  })
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

function patchSetter(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
): void {
  if (!proto) {
    return
  }
  const desc = Object.getOwnPropertyDescriptor(proto, prop)
  if (!desc || !desc.configurable || typeof desc.set !== 'function') {
    return
  }
  const origSet = desc.set
  const nextDesc: PropertyDescriptor = {
    configurable: true,
    enumerable: Boolean(desc.enumerable),
    set(this: unknown, val: unknown) {
      globalHookVersion++
      origSet.call(this, val)
    },
  }
  if (desc.get) {
    nextDesc.get = desc.get
  }
  Object.defineProperty(proto, prop, nextDesc)
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

function patchGetterBump(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
): void {
  if (!proto) {
    return
  }
  const desc = Object.getOwnPropertyDescriptor(proto, prop)
  if (!desc || !desc.configurable || typeof desc.get !== 'function') {
    return
  }
  const origGet = desc.get
  const nextDesc: PropertyDescriptor = {
    configurable: true,
    enumerable: Boolean(desc.enumerable),
    get(this: unknown) {
      globalHookVersion++
      return origGet.call(this)
    },
  }
  if (desc.set) {
    nextDesc.set = desc.set
  }
  Object.defineProperty(proto, prop, nextDesc)
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

interface DomRealm {
  Element?: { prototype?: object }
  Node?: { prototype?: object }
  Document?: { prototype?: object }
  DocumentFragment?: { prototype?: object }
  DOMTokenList?: { prototype?: object }
  Attr?: { prototype?: object }
  NamedNodeMap?: { prototype?: object }
  CSSStyleDeclaration?: { prototype?: object }
  HTMLElement?: { prototype?: object }
  HTMLInputElement?: { prototype?: object }
  HTMLButtonElement?: { prototype?: object }
  HTMLSelectElement?: { prototype?: object }
  HTMLTextAreaElement?: { prototype?: object }
  HTMLAnchorElement?: { prototype?: object }
  HTMLImageElement?: { prototype?: object }
}

const ELEMENT_METHODS = [
  'setAttribute',
  'setAttributeNS',
  'setAttributeNode',
  'setAttributeNodeNS',
  'removeAttribute',
  'removeAttributeNS',
  'removeAttributeNode',
  'toggleAttribute',
  'remove',
  'append',
  'prepend',
  'before',
  'after',
  'replaceWith',
  'replaceChildren',
  'insertAdjacentHTML',
  'insertAdjacentElement',
  'insertAdjacentText',
] as const

const NODE_METHODS = [
  'appendChild',
  'removeChild',
  'insertBefore',
  'replaceChild',
] as const

const PARENT_NODE_METHODS = ['append', 'prepend', 'replaceChildren'] as const

const TOKEN_LIST_METHODS = ['add', 'remove', 'toggle', 'replace'] as const

const NAMED_NODE_MAP_METHODS = [
  'setNamedItem',
  'setNamedItemNS',
  'removeNamedItem',
  'removeNamedItemNS',
] as const

const ELEMENT_SETTERS = ['id', 'className', 'innerHTML', 'outerHTML'] as const

const HTML_ELEMENT_SETTERS = [
  'innerText',
  'hidden',
  'title',
  'lang',
  'dir',
  'tabIndex',
  'contentEditable',
] as const

const FORM_CONTROL_SETTERS = [
  'disabled',
  'required',
  'readOnly',
  'type',
  'name',
] as const

function patchMethods(
  patches: HookPatchEntry[],
  proto: object | undefined,
  names: readonly string[],
): void {
  for (let i = 0, len = names.length; i < len; i++) {
    patchMethod(patches, proto, names[i]!)
  }
}

function patchSetters(
  patches: HookPatchEntry[],
  proto: object | undefined,
  names: readonly string[],
): void {
  for (let i = 0, len = names.length; i < len; i++) {
    patchSetter(patches, proto, names[i]!)
  }
}

function patchRealmMethods(patches: HookPatchEntry[], realm: DomRealm): void {
  patchMethods(patches, realm.Element?.prototype, ELEMENT_METHODS)
  patchMethods(patches, realm.Node?.prototype, NODE_METHODS)
  patchMethods(patches, realm.Document?.prototype, PARENT_NODE_METHODS)
  patchMethods(patches, realm.DocumentFragment?.prototype, PARENT_NODE_METHODS)
  patchMethods(patches, realm.DOMTokenList?.prototype, TOKEN_LIST_METHODS)
  patchMethods(patches, realm.NamedNodeMap?.prototype, NAMED_NODE_MAP_METHODS)
  patchMethods(patches, realm.CSSStyleDeclaration?.prototype, [
    'setProperty',
    'removeProperty',
  ])
}

function patchRealmSetters(patches: HookPatchEntry[], realm: DomRealm): void {
  const htmlProto = realm.HTMLElement?.prototype
  patchSetters(patches, realm.Element?.prototype, ELEMENT_SETTERS)
  patchSetter(patches, realm.Node?.prototype, 'textContent')
  patchSetter(patches, realm.DOMTokenList?.prototype, 'value')
  patchSetter(patches, realm.Attr?.prototype, 'value')
  patchSetter(patches, realm.CSSStyleDeclaration?.prototype, 'cssText')
  patchSetters(patches, htmlProto, HTML_ELEMENT_SETTERS)
  patchGetterBump(patches, htmlProto, 'dataset')
  patchSetters(patches, realm.HTMLInputElement?.prototype, FORM_CONTROL_SETTERS)
  patchSetters(
    patches,
    realm.HTMLButtonElement?.prototype,
    FORM_CONTROL_SETTERS,
  )
  patchSetters(
    patches,
    realm.HTMLSelectElement?.prototype,
    FORM_CONTROL_SETTERS,
  )
  patchSetters(
    patches,
    realm.HTMLTextAreaElement?.prototype,
    FORM_CONTROL_SETTERS,
  )
  patchSetter(patches, realm.HTMLAnchorElement?.prototype, 'href')
  patchSetter(patches, realm.HTMLImageElement?.prototype, 'src')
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
    globalHookVersion++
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
  globalHookVersion++
  hookToggleEpoch++
}

/**
 * Installs or uninstalls opt-in prototype mutation hooks for `doc`'s window
 * realm so standalone `select()`/`first()` queries can skip `takeRecords()`
 * when no DOM mutations have occurred.
 */
export function setDomHooksEnabled(
  doc: Document | null | undefined,
  enabled: boolean,
): void {
  const win = getWindowForDoc(doc)
  if (!win) {
    return
  }
  if (enabled) {
    installHooksForWindow(win)
  } else {
    uninstallHooksForWindow(win)
  }
}
