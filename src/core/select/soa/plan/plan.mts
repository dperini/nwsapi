import type { AttrIndex, AttrOp } from '../../../cache/soa/attr/attr.mts'
import * as formFlags from '../../../cache/soa/form.mts'
import { asciiLower, isSoaRoot } from '../../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../../state/types.mts'
import { computeArmAncestorBloom, expandSelectorArms } from '../expand.mts'
import {
  applyHasChild,
  applyNotClause,
  isAlwaysEmptyAttr,
  matchesMissingNullCoercion,
} from './clauses.mts'

export { resolveActiveArms } from '../resolve.mts'

export type PosSpec = readonly [
  mode: 0 | 1 | 2 | 3 | 4 | 5,
  a: number,
  b: number,
]

export interface ParsedAttrPred {
  name: string
  op: AttrOp
  value: string
  caseFlag?: 'i' | 's' | undefined
}

export interface ResolvedAttrPred {
  name: string
  op: AttrOp
  value: string
  valueLower: string
  htmlCI: boolean
  forceCI: boolean
  attrIdx: AttrIndex
  valuesByDense: Array<string | null> | null
}

export interface ParsedHasRel {
  leadComb: 0 | 1 | 2 | 3
  steps: ParsedStep[]
  combs: number[]
}

export interface ResolvedHasRel {
  leadComb: 0 | 1 | 2 | 3
  steps: ResolvedStep[]
  combs: number[]
}

export interface ParsedStep {
  tag: string | null
  id: string | null
  posClasses: string[]
  negClasses: string[]
  negTags: string[] | null
  negIds: string[] | null
  pos: PosSpec | null
  attrPreds: ParsedAttrPred[] | null
  negAttrNames: string[] | null
  negAttrPreds: ParsedAttrPred[] | null
  hasChild: ParsedHasRel[][] | null
  formMask: number
  negFormMask: number
  isRoot: boolean
  isScope: boolean
  isLink: boolean
  impossible: boolean
}

export interface ResolvedStep {
  tagId: number
  idId: number
  posMask: number
  negMask: number
  posMaskHi: number
  negMaskHi: number
  negTagIds: number[] | null
  negIdIds: number[] | null
  extraPosClasses: number[] | null
  extraPosTables: Uint32Array[] | null
  extraNegTables: Uint32Array[] | null
  pos: PosSpec | null
  attrPreds: ResolvedAttrPred[] | null
  strippedAttrPred?: ResolvedAttrPred | undefined
  negAttrNames: string[] | null
  negAttrIdxs: AttrIndex[] | null
  negAttrPreds: ResolvedAttrPred[] | null
  hasChild: ResolvedHasRel[][] | null
  formMask: number
  negFormMask: number
  isRoot: boolean
  isLink: boolean
  linkATagId: number
  linkAreaTagId: number
  linkHrefIdx: AttrIndex | null
}

export interface Arm<Step> {
  steps: Step[]
  combs: number[]
  ancestorBloomLo?: number | undefined
  ancestorBloomHi?: number | undefined
  chainKind?: number | undefined
}

export interface SoaPlan {
  arms: Array<Arm<ParsedStep>>
  usesClasses: boolean
  usesForm: boolean
  usesEditable: boolean
  hasId: boolean
  usesHas: boolean
  usesScope: boolean
}

const PLAN_CACHE_LIMIT = 256
const MAX_ARMS = 16
const MAX_STEPS = 32
const EDITABLE_MASK = formFlags.FORM_READ_WRITE | formFlags.FORM_READ_ONLY
let planCache: Map<string, SoaPlan | null> | null = null

const FORM_FLAG_BY_NAME: Record<string, number> = {
  disabled: formFlags.FORM_DISABLED,
  enabled: formFlags.FORM_ENABLED,
  required: formFlags.FORM_REQUIRED,
  optional: formFlags.FORM_OPTIONAL,
  'read-write': formFlags.FORM_READ_WRITE,
  'read-only': formFlags.FORM_READ_ONLY,
}

const RE_TRIM = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g
const RE_NTH =
  /^(?:(even|odd)|([+-]?\d+)|([+-]?\d*)n(?:[\t\n\f\r ]*([+-])[\t\n\f\r ]*(\d+))?)$/i
const RE_TAG_Y = /(\*)|([a-zA-Z][a-zA-Z0-9-]*)/y
const RE_ESC = /\\(.)/g
const unescapeIdent = (s: string): string =>
  s.indexOf('\\') === -1 ? s : s.replace(RE_ESC, '$1')

const RE_PRED_Y =
  /#((?:--|-?[a-zA-Z_]|\\[^\da-fA-F\r\n\f])(?:[a-zA-Z0-9_-]|\\[^\da-fA-F\r\n\f])*)|\.((?:--|-?[a-zA-Z_]|\\[^\da-fA-F\r\n\f])(?:[a-zA-Z0-9_-]|\\[^\da-fA-F\r\n\f])*)|:not\(([^()]*)\)|:(first-child|last-child|only-child|first-of-type|last-of-type|only-of-type|root|scope|link|any-link)(?![a-zA-Z0-9_-]|\()|:(nth-child|nth-last-child|nth-of-type|nth-last-of-type)\(([^)]*)\)|:(enabled|disabled|optional|required|read-write|read-only)(?![a-zA-Z0-9_-]|\()|\[[\t\n\f\r ]*((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)(?:[\t\n\f\r ]*([~|^$*]?=)[\t\n\f\r ]*(?:"([^"\\\n\r\f]*)"|'([^'\\\n\r\f]*)'|((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*))(?:[\t\n\f\r ]+([is]))?)?[\t\n\f\r ]*\]|:has\(([^()]*)\)/iy
const RE_COMB_Y =
  /[\t\n\f\r ]*([>+~])[\t\n\f\r ]*|[\t\n\f\r ]+(?=[^\t\n\f\r >+~])/y

function toInt(raw: string): number | null {
  const n = Number.parseInt(raw, 10)
  return Number.isSafeInteger(n) && Math.abs(n) <= 1_000_000_000 ? n || 0 : null
}

function parseAnPlusB(raw: string, mode: 0 | 1 | 3 | 4): PosSpec | null {
  const m = RE_NTH.exec(raw.replace(RE_TRIM, ''))
  if (!m) {
    return null
  }
  if (m[1]) {
    return [mode, 2, asciiLower(m[1]) === 'odd' ? 1 : 0]
  }
  if (m[2]) {
    const b = toInt(m[2])
    return b === null ? null : [mode, 0, b]
  }
  const aRaw = m[3]!
  const a = aRaw === '' || aRaw === '+' ? 1 : aRaw === '-' ? -1 : toInt(aRaw)
  const b = m[4] ? toInt((m[4] === '-' ? '-' : '') + m[5]!) : 0
  return a === null || b === null ? null : [mode, a, b]
}

const SIMPLE_POS_MODE: Record<string, 0 | 1 | 2 | 3 | 4 | 5> = {
  'first-child': 0,
  'last-child': 1,
  'only-child': 2,
  'first-of-type': 3,
  'last-of-type': 4,
  'only-of-type': 5,
}
const NTH_POS_MODE: Record<string, 0 | 1 | 3 | 4> = {
  'nth-child': 0,
  'nth-last-child': 1,
  'nth-of-type': 3,
  'nth-last-of-type': 4,
}

function applyPosPred(m: RegExpExecArray, s: ParsedStep): boolean {
  if (m[4]) {
    const n = asciiLower(m[4])
    if (n === 'root' || n === 'scope') {
      s.isRoot = true
      if (n === 'scope') {
        s.isScope = true
      }
      return true
    }
    if (n === 'link' || n === 'any-link') {
      s.isLink = true
      return true
    }
    if (s.pos !== null) {
      return false
    }
    s.pos = [SIMPLE_POS_MODE[n]!, 0, 1]
    return true
  }
  if (s.pos !== null) {
    return false
  }
  s.pos = parseAnPlusB(m[6]!, NTH_POS_MODE[asciiLower(m[5]!)]!)
  return s.pos !== null
}

function applyAttrPred(m: RegExpExecArray, s: ParsedStep): boolean {
  const rawName = m[8]!
  const name = asciiLower(rawName)
  if (rawName !== name) {
    return false
  }
  const op = (m[9] || '') as AttrOp
  if (op === '') {
    ;(s.attrPreds || (s.attrPreds = [])).push({ name, op: '', value: '' })
    return true
  }
  const value = m[10] ?? m[11] ?? m[12]!
  const rawFlag = m[13]
  const caseFlag = rawFlag ? (asciiLower(rawFlag) as 'i' | 's') : undefined
  if (isAlwaysEmptyAttr(op, value)) {
    s.impossible = true
    return true
  }
  if (name === 'class' && op === '~=' && caseFlag === undefined) {
    s.posClasses[s.posClasses.length] = value
    return true
  }
  if (matchesMissingNullCoercion(op, value)) {
    return false
  }
  ;(s.attrPreds || (s.attrPreds = [])).push({ name, op, value, caseFlag })
  return true
}

function applyPred(
  m: RegExpExecArray,
  s: ParsedStep,
  allowHas: boolean,
): boolean {
  if (m[1]) {
    if (s.id !== null) {
      return false
    }
    s.id = unescapeIdent(m[1])
    return true
  }
  if (m[2]) {
    s.posClasses[s.posClasses.length] = unescapeIdent(m[2])
    return true
  }
  if (m[3] !== undefined) {
    return applyNotClause(m[3], s)
  }
  if (m[7]) {
    s.formMask |= FORM_FLAG_BY_NAME[asciiLower(m[7])]!
    return true
  }
  if (m[8]) {
    return applyAttrPred(m, s)
  }
  if (m[14] !== undefined) {
    return allowHas && applyHasChild(m[14], s, parseStep)
  }
  return applyPosPred(m, s)
}

function parseStep(
  text: string,
  startIdx: number,
  allowHas = true,
): { step: ParsedStep; nextIdx: number } | null {
  RE_TAG_Y.lastIndex = startIdx
  const tm = RE_TAG_Y.exec(text)
  const tag = tm && tm[2] ? asciiLower(tm[2]) : null
  let idx = tm ? RE_TAG_Y.lastIndex : startIdx
  const s: ParsedStep = {
    tag,
    id: null,
    posClasses: [],
    negClasses: [],
    negTags: null,
    negIds: null,
    pos: null,
    attrPreds: null,
    negAttrNames: null,
    negAttrPreds: null,
    hasChild: null,
    formMask: 0,
    negFormMask: 0,
    isRoot: false,
    isScope: false,
    isLink: false,
    impossible: false,
  }
  let hasPred = tag !== null
  for (
    let m: RegExpExecArray | null;
    (RE_PRED_Y.lastIndex = idx), (m = RE_PRED_Y.exec(text));
  ) {
    idx = RE_PRED_Y.lastIndex
    if (!applyPred(m, s, allowHas)) {
      return null
    }
    hasPred = true
  }
  return hasPred ? { step: s, nextIdx: idx } : null
}

function markPlanFlags(plan: SoaPlan, step: ParsedStep): void {
  plan.usesClasses ||= step.posClasses.length > 0 || step.negClasses.length > 0
  plan.usesForm ||= step.formMask !== 0 || step.negFormMask !== 0
  plan.usesEditable ||=
    ((step.formMask | step.negFormMask) & EDITABLE_MASK) !== 0
  plan.hasId ||= step.id !== null || step.negIds !== null
  plan.usesHas ||= step.hasChild !== null
  plan.usesScope ||= step.isScope
  for (let i = 0, len = step.hasChild?.length ?? 0; i < len; i++) {
    const branches = step.hasChild![i]!
    for (let b = 0, bLen = branches.length; b < bLen; b++) {
      const relSteps = branches[b]!.steps
      for (let j = 0, sLen = relSteps.length; j < sLen; j++) {
        markPlanFlags(plan, relSteps[j]!)
      }
    }
  }
}

function parseArm(armText: string, plan: SoaPlan): Arm<ParsedStep> | null {
  const len = armText.length
  const steps: ParsedStep[] = []
  const combs: number[] = []
  for (let idx = 0; idx < len;) {
    const parsed = parseStep(armText, idx)
    if (!parsed) {
      return null
    }
    const { step } = parsed
    steps[steps.length] = step
    markPlanFlags(plan, step)
    idx = parsed.nextIdx
    if (idx >= len) {
      break
    }
    RE_COMB_Y.lastIndex = idx
    const cm = RE_COMB_Y.exec(armText)
    idx = RE_COMB_Y.lastIndex
    if (!cm || idx >= len) {
      return null
    }
    const c = cm[1]
    combs[combs.length] = c === '>' ? 1 : c === '+' ? 2 : c === '~' ? 3 : 0
  }
  const bloom = combs.length > 0 ? computeArmAncestorBloom(steps, combs) : null
  const ancestorBloomLo = bloom !== null ? bloom[0] : 0
  const ancestorBloomHi = bloom !== null ? bloom[1] : 0
  return { steps, combs, ancestorBloomLo, ancestorBloomHi }
}

function parseSoaPlan(selector: string): SoaPlan | null {
  const rawArms = expandSelectorArms(selector, MAX_ARMS)
  if (!rawArms) {
    return null
  }
  const plan: SoaPlan = {
    arms: [],
    usesClasses: false,
    usesForm: false,
    usesEditable: false,
    hasId: false,
    usesHas: false,
    usesScope: false,
  }
  for (let i = 0, total = 0, len = rawArms.length; i < len; i++) {
    const arm = parseArm(rawArms[i]!, plan)
    if (!arm || (total += arm.steps.length) > MAX_STEPS) {
      return null
    }
    plan.arms[i] = arm
  }
  return plan
}

function stepHasNoExtras(s: ParsedStep): boolean {
  return (
    s.negTags === null &&
    s.negIds === null &&
    s.pos === null &&
    s.attrPreds === null &&
    s.negAttrNames === null &&
    s.negAttrPreds === null &&
    s.hasChild === null &&
    s.formMask === 0 &&
    s.negFormMask === 0 &&
    !s.isRoot &&
    !s.isLink &&
    !s.impossible
  )
}

function isPureIdPlan(plan: SoaPlan): boolean {
  const s =
    plan.arms.length === 1 && plan.arms[0]!.steps.length === 1
      ? plan.arms[0]!.steps[0]!
      : null
  return (
    s !== null &&
    s.id !== null &&
    s.tag === null &&
    s.posClasses.length === 0 &&
    s.negClasses.length === 0 &&
    stepHasNoExtras(s)
  )
}

export function isKnownIneligiblePlan(sel: string): boolean {
  return planCache !== null && planCache.get(sel) === null
}

function getCachedPlan(MapCtor: MapConstructor, sel: string): SoaPlan | null {
  const cache = planCache || (planCache = new MapCtor<string, SoaPlan | null>())
  let plan = cache.get(sel)
  if (plan === undefined) {
    plan = parseSoaPlan(sel)
    if (cache.size >= PLAN_CACHE_LIMIT) {
      cache.delete(cache.keys().next().value!)
    }
    cache.set(sel, plan)
  }
  return plan
}

function planHasRightmostId(plan: SoaPlan): boolean {
  const { arms } = plan
  for (let i = 0, len = arms.length; i < len; i++) {
    const steps = arms[i]!.steps
    if (steps[steps.length - 1]!.id !== null) {
      return true
    }
  }
  return false
}

/**
 * When `IDS_DUPES = false` on a document-rooted query, non-pure selectors
 * whose rightmost subject has an `#id` (e.g. `a#a1`, `main #dup`, `#dup, span`)
 * fall through to `getElementById` (matching the engine contract), while
 * ancestor-ID-anchored chains (`#app .card`, `#nav > ul > li`) remain on SoA
 * for O(1) subtree-span execution.
 */
function isRejectedIdPlan(
  engine: EngineState,
  docRooted: boolean,
  plan: SoaPlan,
): boolean {
  return (
    !engine.Config.IDS_DUPES &&
    docRooted &&
    plan.hasId &&
    !isPureIdPlan(plan) &&
    planHasRightmostId(plan)
  )
}

function isEngineSoaCapable(engine: EngineState): boolean {
  return (
    Boolean(engine.primordials.MapCtor) &&
    !engine.Config.LEGACY &&
    engine.HTML_DOCUMENT &&
    !engine.QUIRKS_MODE &&
    !engine.hasExtensions
  )
}

export function getEligiblePlan(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
  isDoc?: boolean,
) {
  const docRooted = isDoc ?? (ctx === engine.doc || isSoaRoot(ctx))
  if (!isEngineSoaCapable(engine) || (!docRooted && ctx.nodeType !== 1)) {
    return undefined
  }
  const plan = getCachedPlan(engine.primordials.MapCtor!, sel)
  if (
    !plan ||
    (plan.usesScope && (!docRooted || ctx.nodeType !== 9)) ||
    isRejectedIdPlan(engine, docRooted, plan) ||
    (plan.usesHas && engine.Config.ROUTE_PLANNER && engine.customBulkHasPlanner)
  ) {
    return undefined
  }
  return plan
}
