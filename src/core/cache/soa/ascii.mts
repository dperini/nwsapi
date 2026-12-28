const LOWER_NODE_NAME_CACHE: Record<string, string> = {
  A: 'a',
  ARTICLE: 'article',
  ASIDE: 'aside',
  BODY: 'body',
  BUTTON: 'button',
  DIV: 'div',
  FOOTER: 'footer',
  FORM: 'form',
  H1: 'h1',
  H2: 'h2',
  H3: 'h3',
  H4: 'h4',
  HEADER: 'header',
  HTML: 'html',
  IMG: 'img',
  INPUT: 'input',
  LABEL: 'label',
  LI: 'li',
  MAIN: 'main',
  NAV: 'nav',
  OL: 'ol',
  OPTION: 'option',
  P: 'p',
  SECTION: 'section',
  SELECT: 'select',
  SPAN: 'span',
  TABLE: 'table',
  TBODY: 'tbody',
  TD: 'td',
  TEXTAREA: 'textarea',
  TH: 'th',
  TR: 'tr',
  UL: 'ul',
}

/**
 * Lowercases an element's `nodeName` without allocating on common HTML tags.
 */
export function lowerNodeName(nodeName: string): string {
  const cached = LOWER_NODE_NAME_CACHE[nodeName]
  return cached !== undefined ? cached : asciiLower(nodeName)
}

/**
 * Lowercases ASCII uppercase letters in `name` without allocating when clean.
 */
export function asciiLower(name: string): string {
  for (let i = 0, len = name.length; i < len; i++) {
    const c = name.charCodeAt(i)
    if (c >= 65 && c <= 90) {
      return name.toLowerCase()
    }
  }
  return name
}
