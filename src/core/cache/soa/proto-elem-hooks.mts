import {
  HOOK_OP_ATTR,
  HOOK_OP_ATTR_VAL,
  HOOK_OP_CHILD_ADD,
  HOOK_OP_CHILD_APPEND,
  HOOK_OP_CHILD_REMOVE,
  HOOK_OP_REBUILD,
  HOOK_OP_TEXT,
  pushHookRecord,
  pushHookRecordPayload,
} from './hook-ring.mts'
import type { HookPatchEntry } from './proto-hooks.mts'
import { installMethodHook } from './proto-hooks.mts'
import {
  findLiveArgTarget,
  isNodeLiveForHooks,
  liveTargetAfterMutation,
} from './root.mts'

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
        if (isNodeLiveForHooks(this)) {
          pushHookRecordPayload(
            HOOK_OP_ATTR_VAL,
            this,
            String(name),
            String(val),
            1,
          )
        }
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
        if (isNodeLiveForHooks(this)) {
          pushHookRecordPayload(HOOK_OP_ATTR_VAL, this, String(name), null, 0)
        }
        return res
      },
  )
  installMethodHook(
    patches,
    proto,
    'append',
    orig =>
      function (this: Element, first?: unknown) {
        if (arguments.length === 1) {
          if (typeof first === 'string') {
            const res = orig.call(this, first)
            if (isNodeLiveForHooks(this)) {
              pushHookRecord(HOOK_OP_TEXT, this, null)
            }
            return res
          }
          const c = first as Node | null
          if (c && typeof c === 'object' && c.nodeType === 1) {
            const prevParent = c.parentNode
            const res = orig.call(this, first)
            if (prevParent !== null && isNodeLiveForHooks(prevParent)) {
              pushHookRecord(HOOK_OP_CHILD_REMOVE, prevParent, c)
            }
            if (isNodeLiveForHooks(this)) {
              pushHookRecord(HOOK_OP_CHILD_APPEND, this, c)
            }
            return res
          }
        }
        const wasLive = isNodeLiveForHooks(this)
        const prevParent = this.parentNode
        const liveArgTarget = !wasLive
          ? findLiveArgTarget(arguments)
          : undefined
        const res = orig.apply(this, arguments as unknown as unknown[])
        if (wasLive || isNodeLiveForHooks(this)) {
          pushHookRecord(
            HOOK_OP_REBUILD,
            liveTargetAfterMutation(this, prevParent),
            null,
          )
        } else if (liveArgTarget !== undefined) {
          pushHookRecord(HOOK_OP_REBUILD, liveArgTarget, null)
        }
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
