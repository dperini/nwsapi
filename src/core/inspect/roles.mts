import { asciiLower } from '../cache/soa/snapshot.mts'

export const IMPLICIT_ROLE_BY_TAG: Record<string, string> = {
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

export const ROLE_CANDIDATE_SELECTORS: Record<string, string> = {
  button:
    'button,input[type="button"],input[type="submit"],input[type="reset"],[role="button" i]',
  link: 'a[href],[role="link" i]',
  checkbox: 'input[type="checkbox"],[role="checkbox" i]',
  radio: 'input[type="radio"],[role="radio" i]',
  textbox: 'input,textarea,[role="textbox" i]',
  combobox: 'select,[role="combobox" i]',
  heading: 'h1,h2,h3,h4,h5,h6,[role="heading" i]',
  navigation: 'nav,[role="navigation" i]',
  main: 'main,[role="main" i]',
  banner: 'header,[role="banner" i]',
  contentinfo: 'footer,[role="contentinfo" i]',
  complementary: 'aside,[role="complementary" i]',
  form: 'form,[role="form" i]',
  dialog: 'dialog,[role="dialog" i]',
  list: 'ul,ol,[role="list" i]',
  listitem: 'li,[role="listitem" i]',
}

export function implicitRoleOf(el: Element): string | null {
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
