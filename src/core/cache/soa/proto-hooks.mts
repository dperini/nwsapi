import {
  HOOK_OP_ATTR,
  HOOK_OP_ATTR_VAL,
  HOOK_OP_CHILD_ADD,
  HOOK_OP_CHILD_REMOVE,
  HOOK_OP_CLASS_TOKEN,
  HOOK_OP_REBUILD,
  HOOK_OP_TEXT,
  pushHookRecord,
  pushHookRecordPayload,
} from './hook-ring.mts'
import { isNodeLiveForHooks, liveTargetAfterMutation } from './root.mts'

export interface HookPatchEntry {
  target: object
  prop: string
  descriptor: PropertyDescriptor
}

let tokenListOwners: WeakMap<object, Element> | null = null
let lastTokenList: object | null = null
let lastTokenOwner: Element | null = null

function getTokenListOwners(): WeakMap<object, Element> | null {
  if (tokenListOwners === null && typeof WeakMap === 'function') {
    tokenListOwners = new WeakMap<object, Element>()
  }
  return tokenListOwners
}

export function clearTokenListCache(): void {
  lastTokenList = null
  lastTokenOwner = null
}

function registerTokenListOwner(list: object, owner: Element): void {
  if (list === lastTokenList && owner === lastTokenOwner) {
    return
  }
  lastTokenList = list
  lastTokenOwner = owner
  getTokenListOwners()?.set(list, owner)
}

function recordTokenListOwner(list: object): Element | null {
  return list === lastTokenList
    ? lastTokenOwner
    : (tokenListOwners?.get(list) ?? null)
}

function recordTokenListMutation(list: object): void {
  const owner = recordTokenListOwner(list)
  if (owner !== null && !isNodeLiveForHooks(owner)) {
    return
  }
  pushHookRecord(
    owner !== null ? HOOK_OP_ATTR : HOOK_OP_REBUILD,
    owner,
    owner !== null ? 'class' : null,
  )
}

function recordTokenListSingle(
  list: object,
  token: string,
  present: boolean,
): void {
  const owner = recordTokenListOwner(list)
  if (owner !== null) {
    pushHookRecordPayload(
      HOOK_OP_CLASS_TOKEN,
      owner,
      token,
      null,
      present ? 1 : 0,
    )
  } else {
    pushHookRecord(HOOK_OP_REBUILD, null, null)
  }
}

export function installMethodHook(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
  wrap: (
    orig: (...args: unknown[]) => unknown,
  ) => (...args: unknown[]) => unknown,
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
    value: wrap(orig),
  })
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

function nodeTargetOf(self: unknown): Node | null {
  return self !== null &&
    self !== undefined &&
    typeof self === 'object' &&
    'nodeType' in self
    ? (self as Node)
    : null
}

export function patchRebuildMethod(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
): void {
  installMethodHook(
    patches,
    proto,
    prop,
    orig =>
      function (this: unknown) {
        const selfNode = nodeTargetOf(this)
        const prevParent = selfNode ? selfNode.parentNode : null
        const res = orig.apply(this, arguments as unknown as unknown[])
        pushHookRecord(
          HOOK_OP_REBUILD,
          selfNode ? liveTargetAfterMutation(selfNode, prevParent) : null,
          null,
        )
        return res
      },
  )
}

export function patchAttrSetter(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
  attrName: string,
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
    set(this: Node, val: unknown) {
      origSet.call(this, val)
      if (isNodeLiveForHooks(this)) {
        pushHookRecord(HOOK_OP_ATTR, this, attrName)
      }
    },
  }
  if (desc.get) {
    nextDesc.get = desc.get
  }
  Object.defineProperty(proto, prop, nextDesc)
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

export function patchTextMethod(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
): void {
  installMethodHook(
    patches,
    proto,
    prop,
    orig =>
      function (this: Node) {
        const res = orig.apply(this, arguments as unknown as unknown[])
        if (isNodeLiveForHooks(this)) {
          pushHookRecord(HOOK_OP_TEXT, this, null)
        }
        return res
      },
  )
}

export function patchTextSetter(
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
    set(this: Node, val: unknown) {
      origSet.call(this, val)
      if (isNodeLiveForHooks(this)) {
        pushHookRecord(HOOK_OP_TEXT, this, null)
      }
    },
  }
  if (desc.get) {
    nextDesc.get = desc.get
  }
  Object.defineProperty(proto, prop, nextDesc)
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

export function patchRebuildSetter(
  patches: HookPatchEntry[],
  proto: object | undefined,
  prop: string,
  checkConnected: boolean,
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
    set: checkConnected
      ? function (this: Node, val: unknown) {
          const live = isNodeLiveForHooks(this)
          const prevParent = live ? this.parentNode : null
          origSet.call(this, val)
          if (live) {
            pushHookRecord(
              HOOK_OP_REBUILD,
              liveTargetAfterMutation(this, prevParent),
              null,
            )
          }
        }
      : function (this: unknown, val: unknown) {
          origSet.call(this, val)
          pushHookRecord(HOOK_OP_REBUILD, nodeTargetOf(this), null)
        },
  }
  if (desc.get) {
    nextDesc.get = desc.get
  }
  Object.defineProperty(proto, prop, nextDesc)
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

export function patchGetterRebuild(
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
      pushHookRecord(HOOK_OP_REBUILD, nodeTargetOf(this), null)
      return origGet.call(this)
    },
  }
  if (desc.set) {
    nextDesc.set = desc.set
  }
  Object.defineProperty(proto, prop, nextDesc)
  patches[patches.length] = { target: proto, prop, descriptor: desc }
}

export function patchClassListGetter(
  patches: HookPatchEntry[],
  proto: object | undefined,
): void {
  if (!proto) {
    return
  }
  const desc = Object.getOwnPropertyDescriptor(proto, 'classList')
  if (!desc || !desc.configurable || typeof desc.get !== 'function') {
    return
  }
  const origGet = desc.get
  const nextDesc: PropertyDescriptor = {
    configurable: true,
    enumerable: Boolean(desc.enumerable),
    get(this: Element) {
      const list = origGet.call(this) as object | null | undefined
      if (list && typeof list === 'object') {
        registerTokenListOwner(list, this)
      }
      return list
    },
  }
  if (desc.set) {
    nextDesc.set = desc.set
  }
  Object.defineProperty(proto, 'classList', nextDesc)
  patches[patches.length] = {
    target: proto,
    prop: 'classList',
    descriptor: desc,
  }
}

export function patchTokenListProto(
  patches: HookPatchEntry[],
  proto: object | undefined,
): void {
  if (!proto) {
    return
  }
  installMethodHook(
    patches,
    proto,
    'toggle',
    orig =>
      function (this: object, token: unknown, force?: unknown) {
        const res =
          arguments.length > 1
            ? orig.call(this, token, force)
            : orig.call(this, token)
        recordTokenListSingle(this, String(token), Boolean(res))
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'add',
    orig =>
      function (this: object, token: unknown) {
        if (arguments.length === 1) {
          const res = orig.call(this, token)
          recordTokenListSingle(this, String(token), true)
          return res
        }
        const res = orig.apply(this, arguments as unknown as unknown[])
        recordTokenListMutation(this)
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'remove',
    orig =>
      function (this: object, token: unknown) {
        if (arguments.length === 1) {
          const res = orig.call(this, token)
          recordTokenListSingle(this, String(token), false)
          return res
        }
        const res = orig.apply(this, arguments as unknown as unknown[])
        recordTokenListMutation(this)
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'replace',
    orig =>
      function (this: object, oldToken: unknown, newToken: unknown) {
        const res = orig.call(this, oldToken, newToken)
        recordTokenListMutation(this)
        return res
      },
  )
  const valDesc = Object.getOwnPropertyDescriptor(proto, 'value')
  if (valDesc && valDesc.configurable && typeof valDesc.set === 'function') {
    const origSet = valDesc.set
    const nextDesc: PropertyDescriptor = {
      configurable: true,
      enumerable: Boolean(valDesc.enumerable),
      set(this: object, val: unknown) {
        origSet.call(this, val)
        recordTokenListMutation(this)
      },
    }
    if (valDesc.get) {
      nextDesc.get = valDesc.get
    }
    Object.defineProperty(proto, 'value', nextDesc)
    patches[patches.length] = {
      target: proto,
      prop: 'value',
      descriptor: valDesc,
    }
  }
}

export function patchElementSpecializedMethods(
  patches: HookPatchEntry[],
  proto: object | undefined,
): void {
  if (!proto) {
    return
  }
  installMethodHook(
    patches,
    proto,
    'setAttribute',
    orig =>
      function (this: Element, name: unknown, val: unknown) {
        const res = orig.call(this, name, val)
        pushHookRecordPayload(
          HOOK_OP_ATTR_VAL,
          this,
          String(name),
          String(val),
          1,
        )
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'removeAttribute',
    orig =>
      function (this: Element, name: unknown) {
        const res = orig.call(this, name)
        pushHookRecordPayload(HOOK_OP_ATTR_VAL, this, String(name), null, 0)
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'toggleAttribute',
    orig =>
      function (this: Element, name: unknown, force?: unknown) {
        const res =
          arguments.length > 1
            ? orig.call(this, name, force)
            : orig.call(this, name)
        if (isNodeLiveForHooks(this)) {
          if (!res) {
            pushHookRecordPayload(HOOK_OP_ATTR_VAL, this, String(name), null, 0)
          } else {
            pushHookRecord(HOOK_OP_ATTR, this, String(name))
          }
        }
        return res
      },
  )
  installMethodHook(patches, proto, 'remove', orig => {
    return function (this: Element) {
      const parent = this.parentNode
      const res = orig.call(this)
      if (parent !== null && isNodeLiveForHooks(parent)) {
        pushHookRecord(HOOK_OP_CHILD_REMOVE, parent, this)
      }
      return res
    }
  })
  installMethodHook(
    patches,
    proto,
    'insertAdjacentElement',
    orig =>
      function (this: Element, where: unknown, elem: unknown) {
        const el = elem as Element | null
        const prevParent = el && el.nodeType === 1 ? el.parentNode : null
        const res = orig.call(this, where, elem) as Element | null
        if (res && res.nodeType === 1) {
          if (prevParent !== null && isNodeLiveForHooks(prevParent)) {
            pushHookRecord(HOOK_OP_CHILD_REMOVE, prevParent, res)
          }
          const nextParent = res.parentNode
          if (nextParent !== null && isNodeLiveForHooks(nextParent)) {
            pushHookRecord(HOOK_OP_CHILD_ADD, nextParent, res)
          }
        }
        return res
      },
  )
}
