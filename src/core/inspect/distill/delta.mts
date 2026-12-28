import type { DistilledElement } from './distill.mts'

export interface DistilledElementRef extends DistilledElement {
  ref: string
  value?: string | null
  checked?: boolean | null
}

export interface DistillDiffUpdate {
  ref: string
  selector?: string
  role?: string | null
  label?: string | null
  text?: string
  disabled?: boolean
  href?: string | null
  type?: string | null
  value?: string | null
  checked?: boolean | null
}

export interface DistillDiffResult {
  cursor: string
  epoch: number
  fullReset: boolean
  totalElements: number
  distilledCount: number
  elements?: DistilledElementRef[]
  added: DistilledElementRef[]
  removed: string[]
  updated: DistillDiffUpdate[]
}

export function readFormValue(
  el: Element,
  tag: string,
): string | null | undefined {
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    const raw = (el as HTMLInputElement).value
    return typeof raw === 'string' ? raw : null
  }
  return undefined
}

export function readFormChecked(
  el: Element,
  tag: string,
  type: string | null,
): boolean | null | undefined {
  if (tag === 'input') {
    const t = type ? type.toLowerCase() : ''
    if (t === 'checkbox' || t === 'radio') {
      return Boolean((el as HTMLInputElement).checked)
    }
  }
  return undefined
}

export function computeSparseUpdate(
  prev: DistilledElementRef,
  next: DistilledElementRef,
): DistillDiffUpdate | null {
  let changed = false
  const patch: DistillDiffUpdate = { ref: next.ref }
  if (prev.selector !== next.selector) {
    patch.selector = next.selector
    changed = true
  }
  if (prev.role !== next.role) {
    patch.role = next.role
    changed = true
  }
  if (prev.label !== next.label) {
    patch.label = next.label
    changed = true
  }
  if (prev.text !== next.text) {
    patch.text = next.text
    changed = true
  }
  if (prev.disabled !== next.disabled) {
    patch.disabled = next.disabled
    changed = true
  }
  if (prev.href !== next.href) {
    patch.href = next.href
    changed = true
  }
  if (prev.type !== next.type) {
    patch.type = next.type
    changed = true
  }
  if (prev.value !== next.value) {
    patch.value = next.value ?? null
    changed = true
  }
  if (prev.checked !== next.checked) {
    patch.checked = next.checked ?? null
    changed = true
  }
  return changed ? patch : null
}

export function buildFullResetResult(
  cursor: string,
  epoch: number,
  totalElements: number,
  elements: DistilledElementRef[],
): DistillDiffResult {
  return {
    cursor,
    epoch,
    fullReset: true,
    totalElements,
    distilledCount: elements.length,
    elements,
    added: [],
    removed: [],
    updated: [],
  }
}
