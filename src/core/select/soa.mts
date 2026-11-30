import { asciiLower, getSoaSnapshot } from '../cache/soa.mts'
import type { SoaSnapshot } from '../cache/soa.mts'
import type { EngineContext, EngineState } from '../state/types.mts'

type ChainPhase = 'descendant' | 'child'
type PosSpec = readonly [mode: 0 | 1 | 2, a: number, b: number]

interface ParsedStep {
  tag: string | null
  id: string | null
  posClasses: string[]
  negClasses: string[]
  pos: PosSpec | null
}
interface ResolvedStep {
  tagId: number
  idId: number
  posMask: number
  negMask: number
  pos: PosSpec | null
}
interface Arm<Step> {
  steps: Step[]
  childSteps: number
}
interface SoaPlan {
  arms: Array<Arm<ParsedStep>>
  usesClasses: boolean
  hasId: boolean
}

const PLAN_CACHE_LIMIT = 256
const MAX_ARMS = 8
const MAX_STEPS = 32
let planCache: Map<string, SoaPlan | null> | null = null

const RE_TRIM = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g
const RE_LOGICAL = /^:(?:is|where|matches)\(([\s\S]*)\)$/i
const RE_NTH =
  /^(?:(even|odd)|([+-]?\d+)|([+-]?\d*)n(?:[\t\n\f\r ]*([+-])[\t\n\f\r ]*(\d+))?)$/i
const RE_TAG_Y = /(\*)|([a-zA-Z][a-zA-Z0-9-]*)/y
const RE_PRED_Y =
  /#((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)|\.((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)|:not\([\t\n\f\r ]*\.((?:--|-?[a-zA-Z_])[a-zA-Z0-9_-]*)[\t\n\f\r ]*\)|:(first-child|last-child|only-child)(?![a-zA-Z0-9_-]|\()|:(nth-child|nth-last-child)\(([^)]*)\)/iy
const RE_COMB_Y = /[\t\n\f\r ]*(>)[\t\n\f\r ]*|[\t\n\f\r ]+(?=[^\t\n\f\r >])/y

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

function applyPred(m: RegExpExecArray, s: ParsedStep): boolean {
  if (m[1]) {
    if (s.id !== null) {
      return false
    }
    s.id = m[1]
  } else if (m[2]) {
    s.posClasses[s.posClasses.length] = m[2]
  } else if (m[3]) {
    s.negClasses[s.negClasses.length] = m[3]
  } else if (s.pos !== null) {
    return false
  } else if (m[4]) {
    const n = asciiLower(m[4])
    s.pos = [n === 'last-child' ? 1 : n === 'only-child' ? 2 : 0, 0, 1]
  } else {
    s.pos = parseAnPlusB(m[6]!, asciiLower(m[5]!) === 'nth-last-child' ? 1 : 0)
    return s.pos !== null
  }
  return true
}

function parseStep(text: string, startIdx: number) {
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
  }
  let hasPred = tag !== null
  for (
    let m: RegExpExecArray | null;
    (RE_PRED_Y.lastIndex = idx), (m = RE_PRED_Y.exec(text));
    idx = RE_PRED_Y.lastIndex
  ) {
    if (!applyPred(m, s)) {
      return null
    }
    hasPred = true
  }
  return hasPred ? { step: s, nextIdx: idx } : null
}

function parseArm(armText: string, plan: SoaPlan): Arm<ParsedStep> | null {
  const len = armText.length
  const steps: ParsedStep[] = []
  let phase: ChainPhase = 'descendant'
  let childSteps = 0
  for (let idx = 0; idx < len;) {
    const parsed = parseStep(armText, idx)
    if (!parsed) {
      return null
    }
    const { step } = parsed
    steps.unshift(step)
    plan.usesClasses ||=
      step.posClasses.length > 0 || step.negClasses.length > 0
    plan.hasId ||= step.id !== null
    idx = parsed.nextIdx
    if (idx >= len) {
      break
    }
    RE_COMB_Y.lastIndex = idx
    const cm = RE_COMB_Y.exec(armText)
    idx = RE_COMB_Y.lastIndex
    if (!cm || idx >= len || (!cm[1] && phase === 'child')) {
      return null
    }
    if (cm[1]) {
      phase = 'child'
      childSteps++
    }
  }
  return { steps, childSteps }
}

function isTrivialSingleStep(plan: SoaPlan): boolean {
  if (plan.arms.length !== 1 || plan.arms[0]!.steps.length !== 1) {
    return false
  }
  const step = plan.arms[0]!.steps[0]!
  const count = (step.tag ? 1 : 0) + (step.id ? 1 : 0) + step.posClasses.length
  return !step.pos && step.negClasses.length === 0 && count <= 1
}

function parseSoaPlan(selector: string): SoaPlan | null {
  const trimmed = selector.replace(RE_TRIM, '')
  const lm = RE_LOGICAL.exec(trimmed)
  const source = lm ? lm[1]!.replace(RE_TRIM, '') : trimmed
  const rawArms = source ? source.split(',') : null
  if (!rawArms || rawArms.length > MAX_ARMS) {
    return null
  }
  const plan: SoaPlan = { arms: [], usesClasses: false, hasId: false }
  for (let i = 0, total = 0, len = rawArms.length; i < len; i++) {
    const part = rawArms[i]!.replace(RE_TRIM, '')
    const arm = part ? parseArm(part, plan) : null
    if (!arm || (total += arm.steps.length) > MAX_STEPS) {
      return null
    }
    plan.arms[i] = arm
  }
  return !lm && isTrivialSingleStep(plan) ? null : plan
}

function resolveMask(
  classes: string[],
  ids: Map<string, number>,
  req: boolean,
) {
  let mask = 0
  for (let i = 0, len = classes.length; i < len; i++) {
    const bit = ids.get(classes[i]!)
    if (bit !== undefined) {
      mask |= 1 << bit
    } else if (req) {
      return -1
    }
  }
  return mask
}

function resolveActiveArms(plan: SoaPlan, snap: SoaSnapshot) {
  const active: Array<Arm<ResolvedStep>> = []
  armLoop: for (let i = 0, len = plan.arms.length; i < len; i++) {
    const arm = plan.arms[i]!
    const steps: ResolvedStep[] = []
    for (let j = 0, sLen = arm.steps.length; j < sLen; j++) {
      const s = arm.steps[j]!
      const tagId = s.tag === null ? 0 : snap.tagIds.get(s.tag)
      const idId = s.id === null ? 0 : snap.idIds.get(s.id)
      const posMask = resolveMask(s.posClasses, snap.classIds, true)
      if (tagId === undefined || idId === undefined || posMask < 0) {
        continue armLoop
      }
      const negMask = resolveMask(s.negClasses, snap.classIds, false)
      steps[j] = { tagId, idId, posMask, negMask, pos: s.pos }
    }
    active[active.length] = { steps, childSteps: arm.childSteps }
  }
  return active
}

function matchesPos(snap: SoaSnapshot, idx: number, pos: PosSpec) {
  const [mode, a, b] = pos
  if (mode === 2) {
    return snap.childCount[idx] === 1
  }
  const n = mode
    ? snap.childCount[idx]! - snap.childIndex[idx]! + 1
    : snap.childIndex[idx]!
  return a === 0
    ? n === b
    : a > 0
      ? n >= b && (n - b) % a === 0
      : n <= b && (b - n) % -a === 0
}

function matchesStep(snap: SoaSnapshot, idx: number, s: ResolvedStep) {
  return (
    (s.tagId === 0 || snap.tagId[idx] === s.tagId) &&
    (s.idId === 0 || snap.idId[idx] === s.idId) &&
    (s.posMask === 0 || (snap.classBits[idx]! & s.posMask) === s.posMask) &&
    (s.negMask === 0 || (snap.classBits[idx]! & s.negMask) === 0) &&
    (s.pos === null || matchesPos(snap, idx, s.pos))
  )
}

function matchesArm(snap: SoaSnapshot, idx: number, arm: Arm<ResolvedStep>) {
  const { steps, childSteps } = arm
  if (!matchesStep(snap, idx, steps[0]!)) {
    return false
  }
  let cur = idx
  for (let k = 1, len = steps.length; k < len; k++) {
    const step = steps[k]!
    if (k <= childSteps) {
      if ((cur = snap.parentIdx[cur]!) < 0 || !matchesStep(snap, cur, step)) {
        return false
      }
      continue
    }
    do {
      cur = snap.parentIdx[cur]!
    } while (cur >= 0 && !matchesStep(snap, cur, step))
    if (cur < 0) {
      return false
    }
  }
  return true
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

function getEligiblePlan(engine: EngineState, sel: string, ctx: EngineContext) {
  const MapCtor = engine.primordials.MapCtor
  if (
    !MapCtor ||
    engine.Config.LEGACY ||
    !engine.HTML_DOCUMENT ||
    engine.QUIRKS_MODE ||
    engine.hasExtensions ||
    (ctx.nodeType !== 9 && ctx.nodeType !== 1)
  ) {
    return undefined
  }
  const plan = getCachedPlan(MapCtor, sel)
  return !plan ||
    (!engine.Config.IDS_DUPES &&
      ctx.nodeType === 9 &&
      plan.arms.length === 1 &&
      plan.hasId)
    ? undefined
    : plan
}

function prepareSoa(engine: EngineState, sel: string, ctx: EngineContext) {
  const plan = getEligiblePlan(engine, sel, ctx)
  const doc =
    plan && (ctx.nodeType === 9 ? (ctx as Document) : ctx.ownerDocument)
  const snap = doc ? getSoaSnapshot(engine, doc) : undefined
  if (!plan || !snap || (!snap.classExact && plan.usesClasses)) {
    return undefined
  }
  const rootDense =
    ctx.nodeType === 1 ? snap.nodeToDense.get(ctx as Element) : -1
  if (rootDense === undefined) {
    return undefined
  }
  const start = rootDense + 1
  const end = rootDense < 0 ? snap.nodes.length : snap.subtreeEnd[rootDense]!
  const arms = start < end ? resolveActiveArms(plan, snap) : []
  return [snap, start, end, arms] as const
}

function scanSoa(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
  firstOnly: boolean,
) {
  const q = prepareSoa(engine, sel, ctx)
  if (!q) {
    return undefined
  }
  const [snap, start, end, arms] = q
  const results: Element[] | null = firstOnly ? null : []
  const { nodes } = snap
  for (let i = start, armCount = arms.length; armCount > 0 && i < end; i++) {
    for (let a = 0; a < armCount; a++) {
      if (matchesArm(snap, i, arms[a]!)) {
        if (firstOnly) {
          return nodes[i]!
        }
        results![results!.length] = nodes[i]!
        break
      }
    }
  }
  return firstOnly ? null : results!
}

export function selectSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element[] | undefined {
  return scanSoa(engine, selector, context, false) as Element[] | undefined
}

export function firstSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element | null | undefined {
  return scanSoa(engine, selector, context, true) as Element | null | undefined
}
