import { asciiLower } from '../cache/soa/snapshot.mts'
import { selectDeep } from '../select/deep.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { isHiddenElement } from './distill/hidden.mts'
import { readElementLabel } from './text.mts'

export interface LocatorDescriptor {
  selector?: string
  role?: string
  text?: string | RegExp
  label?: string | RegExp
  testId?: string
  pierceShadow?: boolean
}

export type LocatorTarget = string | LocatorDescriptor

export interface LocatorFilterOptions {
  hasText?: string | RegExp
  has?: string | Locator
  visible?: boolean
}

export interface LocatorStep {
  kind: 'query' | 'filter'
  selector?: string | undefined
  role?: string | undefined
  text?: string | RegExp | undefined
  label?: string | RegExp | undefined
  testId?: string | undefined
  pierceShadow: boolean
  visible?: boolean | undefined
}

export interface LocatorPlan {
  selector: string | null
  pierceShadow: boolean
  steps: LocatorStep[]
}

export interface Locator {
  first(): Element | null
  all(): Element[]
  count(): number
  nth(index: number): Element | null
  locator(target: LocatorTarget): Locator
  filter(options: LocatorFilterOptions): Locator
  describe(): LocatorPlan
}

interface InternalStep {
  kind: 'query' | 'filter'
  selector?: string | undefined
  role?: string | undefined
  text?: string | RegExp | undefined
  label?: string | RegExp | undefined
  testId?: string | undefined
  pierceShadow: boolean
  hasText?: string | RegExp | undefined
  has?: string | Locator | undefined
  visible?: boolean | undefined
}

const IMPLICIT_ROLE_BY_TAG: Record<string, string> = {
  button: 'button',
  nav: 'navigation',
  main: 'main',
  header: 'banner',
  footer: 'contentinfo',
  aside: 'complementary',
  form: 'form',
  select: 'combobox',
  textarea: 'textbox',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  dialog: 'dialog',
  ul: 'list',
  ol: 'list',
  li: 'listitem',
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function implicitRoleOf(el: Element): string | null {
  const explicit = el.getAttribute('role')
  if (explicit) {
    return asciiLower(explicit)
  }
  const tag = asciiLower(el.localName)
  if (tag === 'a') {
    return el.hasAttribute('href') ? 'link' : null
  }
  if (tag === 'input') {
    const type = asciiLower(el.getAttribute('type') || 'text')
    if (type === 'checkbox') {
      return 'checkbox'
    }
    if (type === 'radio') {
      return 'radio'
    }
    if (type === 'button' || type === 'submit' || type === 'reset') {
      return 'button'
    }
    return 'textbox'
  }
  return IMPLICIT_ROLE_BY_TAG[tag] || null
}

function matchesTextPattern(
  value: string | null | undefined,
  pattern: string | RegExp,
): boolean {
  const text = value || ''
  return typeof pattern === 'string'
    ? text.indexOf(pattern) !== -1
    : pattern.test(text)
}

function buildBaseSelector(step: InternalStep): string {
  if (step.selector) {
    return step.selector
  }
  if (step.testId !== undefined) {
    return '[data-testid="' + escapeAttrValue(step.testId) + '"]'
  }
  return '*'
}

let locatorStepMap: WeakMap<Locator, InternalStep[]> | null | undefined =
  undefined

function getLocatorStepMap(): WeakMap<Locator, InternalStep[]> | null {
  if (locatorStepMap === undefined) {
    try {
      locatorStepMap =
        typeof WeakMap === 'function'
          ? new WeakMap<Locator, InternalStep[]>()
          : null
    } catch {
      locatorStepMap = null
    }
  }
  return locatorStepMap
}

function elementMatchesQueryStep(el: Element, step: InternalStep): boolean {
  if (
    step.testId !== undefined &&
    el.getAttribute('data-testid') !== step.testId
  ) {
    return false
  }
  if (step.role !== undefined && implicitRoleOf(el) !== asciiLower(step.role)) {
    return false
  }
  if (
    step.label !== undefined &&
    !matchesTextPattern(readElementLabel(el), step.label)
  ) {
    return false
  }
  if (
    step.text !== undefined &&
    !matchesTextPattern(el.textContent, step.text)
  ) {
    return false
  }
  return true
}

function queryCandidates(
  engine: EngineState,
  scope: EngineContext,
  step: InternalStep,
): Element[] {
  const baseSelector = buildBaseSelector(step)
  const useDeep = step.pierceShadow || baseSelector.indexOf('>>>') !== -1
  const raw = useDeep
    ? selectDeep(engine, baseSelector, scope)
    : (engine.select(baseSelector, scope) as Element[])
  if (
    step.role === undefined &&
    step.label === undefined &&
    step.text === undefined &&
    !(step.selector && step.testId !== undefined)
  ) {
    return raw
  }
  const out: Element[] = []
  for (let i = 0, len = raw.length; i < len; i++) {
    const el = raw[i]!
    if (elementMatchesQueryStep(el, step)) {
      out[out.length] = el
    }
  }
  return out
}

function isComposedHidden(el: Element): boolean {
  let cur: Element | null = el
  let guard = 0
  while (cur && guard < 256) {
    guard++
    if (isHiddenElement(cur)) {
      return true
    }
    const slot: Element | null | undefined = (
      cur as Element & { assignedSlot?: Element | null }
    ).assignedSlot
    if (slot && slot.nodeType === 1) {
      cur = slot
      continue
    }
    const parent: Element | null = cur.parentElement
    if (parent) {
      cur = parent
    } else {
      const root: Node | null =
        typeof cur.getRootNode === 'function'
          ? cur.getRootNode()
          : cur.parentNode
      cur =
        root && root.nodeType === 11
          ? ((root as ShadowRoot).host as Element | null)
          : null
    }
  }
  return false
}

function withPierceEnabled(steps: InternalStep[]): InternalStep[] {
  const out: InternalStep[] = []
  for (let i = 0, len = steps.length; i < len; i++) {
    const s = steps[i]!
    out[i] = s.pierceShadow
      ? s
      : {
          kind: s.kind,
          selector: s.selector,
          role: s.role,
          text: s.text,
          label: s.label,
          testId: s.testId,
          pierceShadow: true,
          hasText: s.hasText,
          has: s.has,
          visible: s.visible,
        }
  }
  return out
}

function matchesHasFilter(
  engine: EngineState,
  el: Element,
  has: string | Locator,
  pierceShadow: boolean,
): boolean {
  if (typeof has === 'string') {
    const hits =
      pierceShadow || has.indexOf('>>>') !== -1
        ? selectDeep(engine, has, el)
        : (engine.select(has, el) as Element[])
    return hits.length > 0
  }
  const stepMap = getLocatorStepMap()
  const subSteps = stepMap ? stepMap.get(has) : undefined
  if (subSteps && subSteps.length > 0) {
    const effective = pierceShadow ? withPierceEnabled(subSteps) : subSteps
    return evaluateLocatorSteps(engine, el, effective).length > 0
  }
  const subPlan = has.describe()
  const subSel = subPlan.selector || '*'
  const hits =
    pierceShadow || subPlan.pierceShadow || subSel.indexOf('>>>') !== -1
      ? selectDeep(engine, subSel, el)
      : (engine.select(subSel, el) as Element[])
  return hits.length > 0
}

function applyFilterStep(
  engine: EngineState,
  candidates: Element[],
  step: InternalStep,
): Element[] {
  const out: Element[] = []
  for (let i = 0, len = candidates.length; i < len; i++) {
    const el = candidates[i]!
    if (step.visible !== undefined && isComposedHidden(el) === step.visible) {
      continue
    }
    if (
      step.hasText !== undefined &&
      !matchesTextPattern(el.textContent, step.hasText)
    ) {
      continue
    }
    if (
      step.has !== undefined &&
      !matchesHasFilter(engine, el, step.has, step.pierceShadow)
    ) {
      continue
    }
    out[out.length] = el
  }
  return out
}

function normalizeTargetStep(
  target: LocatorTarget,
  inheritedPierce: boolean,
): InternalStep {
  if (typeof target === 'string') {
    return {
      kind: 'query',
      selector: target,
      pierceShadow: inheritedPierce || target.indexOf('>>>') !== -1,
    }
  }
  const pierce =
    target.pierceShadow !== undefined
      ? target.pierceShadow
      : inheritedPierce ||
        Boolean(target.selector && target.selector.indexOf('>>>') !== -1)
  return {
    kind: 'query',
    selector: target.selector,
    role: target.role,
    text: target.text,
    label: target.label,
    testId: target.testId,
    pierceShadow: pierce,
  }
}

function dedupeElements(engine: EngineState, items: Element[]): Element[] {
  if (items.length <= 1) {
    return items
  }
  const MapCtor = engine.primordials.MapCtor || Map
  const seen = new MapCtor<Element, number>()
  const out: Element[] = []
  for (let i = 0, len = items.length; i < len; i++) {
    const el = items[i]!
    if (!seen.has(el)) {
      seen.set(el, 1)
      out[out.length] = el
    }
  }
  return out
}

function appendStep(steps: InternalStep[], next: InternalStep): InternalStep[] {
  const out: InternalStep[] = []
  for (let i = 0, len = steps.length; i < len; i++) {
    out[i] = steps[i]!
  }
  out[steps.length] = next
  return out
}

function evaluateLocatorSteps(
  engine: EngineState,
  rootScope: EngineContext,
  steps: InternalStep[],
): Element[] {
  let current: Element[] = []
  for (let s = 0, sLen = steps.length; s < sLen; s++) {
    const step = steps[s]!
    if (step.kind === 'filter') {
      current = applyFilterStep(engine, current, step)
    } else if (s === 0) {
      current = queryCandidates(engine, rootScope, step)
    } else {
      const next: Element[] = []
      for (let i = 0, len = current.length; i < len; i++) {
        const hits = queryCandidates(engine, current[i]!, step)
        for (let j = 0, hLen = hits.length; j < hLen; j++) {
          next[next.length] = hits[j]!
        }
      }
      current = dedupeElements(engine, next)
    }
    if (current.length === 0) {
      break
    }
  }
  return current
}

function createLocatorFromSteps(
  engine: EngineState,
  rootScope: EngineContext,
  steps: InternalStep[],
): Locator {
  const lastPierce =
    steps.length > 0 ? steps[steps.length - 1]!.pierceShadow : false

  function evaluateAll(): Element[] {
    return evaluateLocatorSteps(engine, rootScope, steps)
  }

  const loc: Locator = {
    all: evaluateAll,
    first() {
      const hits = evaluateAll()
      return hits.length > 0 ? hits[0]! : null
    },
    count() {
      return evaluateAll().length
    },
    nth(index: number) {
      const hits = evaluateAll()
      const idx = index < 0 ? hits.length + index : index
      return idx >= 0 && idx < hits.length ? hits[idx]! : null
    },
    locator(target: LocatorTarget) {
      const nextStep = normalizeTargetStep(target, lastPierce)
      return createLocatorFromSteps(
        engine,
        rootScope,
        appendStep(steps, nextStep),
      )
    },
    filter(options: LocatorFilterOptions) {
      const nextStep: InternalStep = {
        kind: 'filter',
        pierceShadow: lastPierce,
        hasText: options.hasText,
        has: options.has,
        visible: options.visible,
      }
      return createLocatorFromSteps(
        engine,
        rootScope,
        appendStep(steps, nextStep),
      )
    },
    describe(): LocatorPlan {
      const planned: LocatorStep[] = []
      const selParts: string[] = []
      let pierce = false
      for (let i = 0, len = steps.length; i < len; i++) {
        const st = steps[i]!
        if (st.pierceShadow) {
          pierce = true
        }
        planned[i] = {
          kind: st.kind,
          selector: st.selector,
          role: st.role,
          text: st.text,
          label: st.label,
          testId: st.testId,
          pierceShadow: st.pierceShadow,
          visible: st.visible,
        }
        if (st.kind === 'query') {
          selParts[selParts.length] = buildBaseSelector(st)
        }
      }
      return {
        selector:
          selParts.length > 0 ? selParts.join(pierce ? ' >>> ' : ' ') : null,
        pierceShadow: pierce,
        steps: planned,
      }
    },
  }
  const stepMap = getLocatorStepMap()
  if (stepMap) {
    stepMap.set(loc, steps)
  }
  return loc
}

/**
 * Creates a unified `Locator` planner supporting CSS selectors, `>>>` shadow
 * piercing, ARIA role/label/text/testId queries, chained sub-locators, and
 * filters over light and composed shadow trees.
 */
export function createLocator(
  engine: EngineState,
  target: LocatorTarget,
  context?: EngineContext | null,
): Locator {
  const scope: EngineContext = context || engine.doc
  const firstStep = normalizeTargetStep(target, false)
  return createLocatorFromSteps(engine, scope, [firstStep])
}
