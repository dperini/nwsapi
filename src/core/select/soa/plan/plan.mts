import type { AttrIndex, AttrOp } from '../../../cache/soa/attr.mts'
import * as formFlags from '../../../cache/soa/form.mts'
import { asciiLower } from '../../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../../state/types.mts'
import { computeArmAncestorBloom, expandSelectorArms } from '../expand.mts'

export { resolveActiveArms } from '../resolve.mts'

export type PosSpec = readonly [mode: 0 | 1 | 2, a: number, b: number]

export interface ParsedAttrPred {
  name: string
  op: AttrOp
  value: string
}

export interface ResolvedAttrPred {
  name: string
  op: AttrOp
  value: string
  valueLower: string
  htmlCI: boolean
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
  pos: PosSpec | null
  attrPreds: ParsedAttrPred[] | null
  negAttrNames: string[] | null
  hasChild: ParsedHasRel[] | null
  formMask: number
  impossible: boolean
}

export interface ResolvedStep {
  tagId: number
  idId: number
  posMask: number
  negMask: number
  posMaskHi: number
  negMaskHi: number
  extraPosClasses: number[] | null
  extraPosTables: Uint8Array[] | null
  extraNegTables: Uint8Array[] | null
  pos: PosSpec | null
  attrPreds: ResolvedAttrPred[] | null
  strippedAttrPred?: ResolvedAttrPred | undefined
  negAttrNames: string[] | null
  negAttrIdxs: AttrIndex[] | null
  hasChild: ResolvedHasRel[] | null
  formMask: number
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
}

const PLAN_CACHE_LIMIT = 256
const MAX_ARMS = 8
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
const RE_CSS_SPACE = /[\t\n\f\r ]/
const RE_NTH =
  /^(?:(even|odd)|([+-]?\d+)|([+-]?\d*)n(?:[\t\n\f\r ]*([+-])[\t\n\f\r ]*(\d+))?)$/i
const RE_TAG_Y = /(\*)|([a-zA-Z][a-zA-Z0-9-]*)/y
const RE_PRED_Y =
  /#((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)|\.((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)|:not\([\t\n\f\r ]*\.((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)[\t\n\f\r ]*\)|:not\([\t\n\f\r ]*\[[\t\n\f\r ]*((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)[\t\n\f\r ]*\][\t\n\f\r ]*\)|:(first-child|last-child|only-child)(?![a-zA-Z0-9_-]|\()|:(nth-child|nth-last-child)\(([^)]*)\)|:(enabled|disabled|optional|required|read-write|read-only)(?![a-zA-Z0-9_-]|\()|\[[\t\n\f\r ]*((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)(?:[\t\n\f\r ]*([~|^$*]?=)[\t\n\f\r ]*(?:"([^"\\\n\r\f]*)"|'([^'\\\n\r\f]*)'|((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)))?[\t\n\f\r ]*\]|:has\(([^()]*)\)/iy
const RE_COMB_Y =
  /[\t\n\f\r ]*([>+~])[\t\n\f\r ]*|[\t\n\f\r ]+(?=[^\t\n\f\r >+~])/y

function toInt(raw: string): number | null {
  const n = Number.parseInt(raw, 10)
  return Number.isSafeInteger(n) && Math.abs(n) <= 1_000_000_000 ? n || 0 : null
}

function parseAnPlusB(raw: string, mode: 0 | 1): PosSpec | null {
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

function applyPosPred(m: RegExpExecArray, s: ParsedStep): boolean {
  if (s.pos !== null) {
    return false
  }
  if (m[5]) {
    const n = asciiLower(m[5])
    s.pos = [n === 'last-child' ? 1 : n === 'only-child' ? 2 : 0, 0, 1]
    return true
  }
  s.pos = parseAnPlusB(m[7]!, asciiLower(m[6]!) === 'nth-last-child' ? 1 : 0)
  return s.pos !== null
}

function isAlwaysEmptyAttr(op: AttrOp, value: string): boolean {
  if (value === '') {
    return op === '^=' || op === '$=' || op === '*=' || op === '~='
  }
  return op === '~=' && RE_CSS_SPACE.test(value)
}

function applyAttrPred(m: RegExpExecArray, s: ParsedStep): boolean {
  const rawName = m[9]!
  const name = asciiLower(rawName)
  if (rawName !== name) {
    return false
  }
  const op = (m[10] || '') as AttrOp
  if (op === '') {
    ;(s.attrPreds || (s.attrPreds = [])).push({ name, op: '', value: '' })
    return true
  }
  const value = m[11] ?? m[12] ?? m[13]!
  if (isAlwaysEmptyAttr(op, value)) {
    s.impossible = true
    return true
  }
  if (name === 'class' && op === '~=') {
    s.posClasses[s.posClasses.length] = value
    return true
  }
  ;(s.attrPreds || (s.attrPreds = [])).push({ name, op, value })
  return true
}

function parseHasLeadComb(inner: string): {
  leadComb: 0 | 1 | 2 | 3
  idx: number
} {
  const firstCh = inner.charCodeAt(0)
  if (firstCh !== 62 && firstCh !== 43 && firstCh !== 126) {
    return { leadComb: 0, idx: 0 }
  }
  const leadComb: 1 | 2 | 3 = firstCh === 62 ? 1 : firstCh === 43 ? 2 : 3
  let idx = 1
  const len = inner.length
  while (idx < len && RE_CSS_SPACE.test(inner[idx]!)) {
    idx++
  }
  return { leadComb, idx }
}

function applyHasChild(rawInner: string, s: ParsedStep): boolean {
  const inner = rawInner.replace(RE_TRIM, '')
  if (!inner || inner.indexOf(',') >= 0) {
    return false
  }
  const lead = parseHasLeadComb(inner)
  let idx = lead.idx
  const len = inner.length
  if (idx >= len) {
    return false
  }
  const steps: ParsedStep[] = []
  const combs: number[] = []
  while (idx < len) {
    const parsed = parseStep(inner, idx, false)
    if (!parsed) {
      return false
    }
    steps[steps.length] = parsed.step
    idx = parsed.nextIdx
    if (idx >= len) {
      break
    }
    RE_COMB_Y.lastIndex = idx
    const cm = RE_COMB_Y.exec(inner)
    idx = RE_COMB_Y.lastIndex
    if (!cm || idx >= len) {
      return false
    }
    const c = cm[1]
    combs[combs.length] = c === '>' ? 1 : c === '+' ? 2 : c === '~' ? 3 : 0
  }
  if (steps.length === 0 || steps.length > 8) {
    return false
  }
  ;(s.hasChild || (s.hasChild = [])).push({
    leadComb: lead.leadComb,
    steps,
    combs,
  })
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
    s.id = m[1]
    return true
  }
  if (m[2]) {
    s.posClasses[s.posClasses.length] = m[2]
    return true
  }
  if (m[3]) {
    s.negClasses[s.negClasses.length] = m[3]
    return true
  }
  if (m[4]) {
    const raw = m[4]
    const name = asciiLower(raw)
    if (raw !== name) {
      return false
    }
    ;(s.negAttrNames || (s.negAttrNames = [])).push(name)
    return true
  }
  if (m[8]) {
    s.formMask |= FORM_FLAG_BY_NAME[asciiLower(m[8])]!
    return true
  }
  if (m[9]) {
    return applyAttrPred(m, s)
  }
  if (m[14] !== undefined) {
    return allowHas && applyHasChild(m[14], s)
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
    pos: null,
    attrPreds: null,
    negAttrNames: null,
    hasChild: null,
    formMask: 0,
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
  plan.usesForm ||= step.formMask !== 0
  plan.usesEditable ||= (step.formMask & EDITABLE_MASK) !== 0
  plan.hasId ||= step.id !== null
  plan.usesHas ||= step.hasChild !== null
  for (let i = 0, len = step.hasChild?.length ?? 0; i < len; i++) {
    const relSteps = step.hasChild![i]!.steps
    for (let j = 0, sLen = relSteps.length; j < sLen; j++) {
      markPlanFlags(plan, relSteps[j]!)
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
  const [ancestorBloomLo, ancestorBloomHi] =
    combs.length > 0 ? computeArmAncestorBloom(steps, combs) : [0, 0]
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
    s.pos === null &&
    s.attrPreds === null &&
    s.negAttrNames === null &&
    s.hasChild === null &&
    s.formMask === 0 &&
    !s.impossible
  )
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

/**
 * Returns a cached `SoaPlan` when `sel` and `ctx` are eligible for SoA
 * execution.
 */
export function getEligiblePlan(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
  isDoc?: boolean,
) {
  const { MapCtor } = engine.primordials
  const docRooted = isDoc ?? (ctx === engine.doc || ctx.nodeType === 9)
  if (
    !MapCtor ||
    engine.Config.LEGACY ||
    !engine.HTML_DOCUMENT ||
    engine.QUIRKS_MODE ||
    engine.hasExtensions ||
    (!docRooted && ctx.nodeType !== 1)
  ) {
    return undefined
  }
  const plan = getCachedPlan(MapCtor, sel)
  if (
    !plan ||
    isRejectedIdPlan(engine, docRooted, plan) ||
    (plan.usesHas && engine.Config.ROUTE_PLANNER && engine.customBulkHasPlanner)
  ) {
    return undefined
  }
  return plan
}
