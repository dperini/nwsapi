export type {
  AotClosest,
  AotFirst,
  AotMatch,
  AotSelect,
  ParseSelector,
} from './aot.d.ts'

export type AotMatcher = (el: Element) => boolean

export interface AotSelectorSet {
  match(el: Element): number[]
  matchAll(root: ParentNode): Element[][]
}

export declare function isHtml(node: Node): boolean
export declare function tag(el: Element, lower: string, html: boolean): boolean
export declare function hasId(el: Element, id: string): boolean
export declare function hasClass(
  el: Element,
  cls: string,
  quirks?: boolean,
): boolean
export declare function hasAttr(el: Element, name: string): boolean
export declare function attrEq(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean
export declare function attrIncludes(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean
export declare function attrDash(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean
export declare function attrPrefix(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean
export declare function attrSuffix(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean
export declare function attrSubstr(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean
export declare function isEmpty(el: Element): boolean
export declare function isRoot(el: Element): boolean
export declare function isFirstChild(el: Element): boolean
export declare function isLastChild(el: Element): boolean
export declare function isOnlyChild(el: Element): boolean
export declare function isNthChild(
  el: Element,
  a: number,
  b: number,
  fromEnd?: boolean,
): boolean
export declare function isNthOfType(
  el: Element,
  a: number,
  b: number,
  fromEnd?: boolean,
): boolean
export declare function isDisabled(el: Element): boolean
export declare function isEnabled(el: Element): boolean
export declare function isChecked(el: Element): boolean
export declare function isLink(el: Element): boolean
export declare function isRequired(el: Element): boolean
export declare function isOptional(el: Element): boolean
export declare function isReadOnly(el: Element): boolean
export declare function isReadWrite(el: Element): boolean
export declare function parentMatches(el: Element, fn: AotMatcher): boolean
export declare function ancestorMatches(el: Element, fn: AotMatcher): boolean
export declare function prevSibMatches(el: Element, fn: AotMatcher): boolean
export declare function precedingSibMatches(
  el: Element,
  fn: AotMatcher,
): boolean
export declare function match(
  el: Element | null | undefined,
  fn: AotMatcher,
): boolean
export declare function closest(
  el: Element | null | undefined,
  fn: AotMatcher,
): Element | null
export declare function first(
  root: ParentNode,
  fn: AotMatcher,
  seedKind?: 0 | 1 | 2 | 3,
  seedVal?: string,
): Element | null
export declare function select(
  root: ParentNode,
  fn: AotMatcher,
  seedKind?: 0 | 1 | 2 | 3,
  seedVal?: string,
): Element[]
export declare function compileSet(
  matchers: readonly AotMatcher[],
): AotSelectorSet
