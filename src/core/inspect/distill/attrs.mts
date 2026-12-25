import { asciiLower } from '../../cache/soa/snapshot.mts'
import { INTERACTIVE_ROLES } from '../text.mts'
import { HIDDEN_STYLE_RE, isHiddenElement } from './hidden.mts'

export const scanAttr = {
  hidden: false,
  role: null as string | null,
  tabindex: null as string | null,
  contenteditable: null as string | null,
  href: null as string | null,
  type: null as string | null,
  disabled: false,
  ariaLabel: null as string | null,
  placeholder: null as string | null,
  title: null as string | null,
  alt: null as string | null,
}

function resetScanAttr(): void {
  scanAttr.hidden = false
  scanAttr.role = null
  scanAttr.tabindex = null
  scanAttr.contenteditable = null
  scanAttr.href = null
  scanAttr.type = null
  scanAttr.disabled = false
  scanAttr.ariaLabel = null
  scanAttr.placeholder = null
  scanAttr.title = null
  scanAttr.alt = null
}

function recordSemanticAttr(name: string, value: string): void {
  if (name === 'role') {
    scanAttr.role = value
  } else if (name === 'tabindex') {
    scanAttr.tabindex = value
  } else if (name === 'contenteditable') {
    scanAttr.contenteditable = value
  } else if (name === 'href') {
    scanAttr.href = value
  } else if (name === 'type') {
    scanAttr.type = value
  } else if (
    name === 'disabled' ||
    (name === 'aria-disabled' && value === 'true')
  ) {
    scanAttr.disabled = true
  } else if (name === 'aria-label') {
    scanAttr.ariaLabel = value
  } else if (name === 'placeholder') {
    scanAttr.placeholder = value
  } else if (name === 'title') {
    scanAttr.title = value
  } else if (name === 'alt') {
    scanAttr.alt = value
  }
}

function recordAttrField(name: string, value: string): boolean {
  if (name === 'hidden') {
    scanAttr.hidden = true
    return true
  }
  if (name === 'aria-hidden') {
    if (value === 'true') {
      scanAttr.hidden = true
      return true
    }
    return false
  }
  if (name === 'style') {
    if (value && HIDDEN_STYLE_RE.test(value)) {
      scanAttr.hidden = true
      return true
    }
    return false
  }
  recordSemanticAttr(name, value)
  return false
}

export function scanElementAttrsFast(el: Element): boolean {
  resetScanAttr()
  if (el.hasAttributes && !el.hasAttributes()) {
    return false
  }
  const attrs = el.attributes
  if (!attrs) {
    if (isHiddenElement(el)) {
      scanAttr.hidden = true
      return true
    }
    scanAttr.role = el.getAttribute('role')
    scanAttr.tabindex = el.getAttribute('tabindex')
    scanAttr.contenteditable = el.getAttribute('contenteditable')
    scanAttr.href = el.getAttribute('href')
    scanAttr.type = el.getAttribute('type')
    scanAttr.disabled =
      el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
    scanAttr.ariaLabel = el.getAttribute('aria-label')
    scanAttr.placeholder = el.getAttribute('placeholder')
    scanAttr.title = el.getAttribute('title')
    scanAttr.alt = el.getAttribute('alt')
    return false
  }
  for (let a = 0, len = attrs.length; a < len; a++) {
    const attr = attrs[a]!
    if (recordAttrField(attr.name, attr.value)) {
      return true
    }
  }
  return false
}

export function resolveScannedLabel(kind: number, tag: string): string | null {
  if (scanAttr.ariaLabel) {
    return scanAttr.ariaLabel
  }
  if ((kind === 3 || tag === 'textarea') && scanAttr.placeholder) {
    return scanAttr.placeholder
  }
  if (scanAttr.title) {
    return scanAttr.title
  }
  if ((tag === 'img' || tag === 'area' || kind === 3) && scanAttr.alt) {
    return scanAttr.alt
  }
  return null
}

export function isScannedInteractive(
  kind: number,
  role: string | null,
): boolean {
  if (kind === 1) {
    return true
  }
  if (kind === 2) {
    return scanAttr.href !== null
  }
  if (kind === 3) {
    return asciiLower(scanAttr.type || '') !== 'hidden'
  }
  if (role !== null && INTERACTIVE_ROLES.has(role)) {
    return true
  }
  return (
    (scanAttr.tabindex !== null && scanAttr.tabindex !== '-1') ||
    scanAttr.contenteditable === 'true'
  )
}
