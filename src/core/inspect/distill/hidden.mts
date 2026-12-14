export const HIDDEN_STYLE_RE = /display\s*:\s*none|visibility\s*:\s*hidden/i

export function isHiddenElement(el: Element): boolean {
  if (el.hasAttributes && !el.hasAttributes()) {
    return false
  }
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
    return true
  }
  const style = el.getAttribute('style')
  return Boolean(style && HIDDEN_STYLE_RE.test(style))
}
