/**
 * TypeScript template-literal CSS selector -> HTML/SVG/MathML element type
 * inference for AOT-compiled `nwsapi` calls (`first`, `select`, `closest`).
 */

type TrimLeft<S extends string> =
  S extends `${' ' | '\t' | '\n' | '\r'}${infer R}` ? TrimLeft<R> : S

type TrimRight<S extends string> =
  S extends `${infer L}${' ' | '\t' | '\n' | '\r'}` ? TrimRight<L> : S

type Trim<S extends string> = TrimLeft<TrimRight<S>>

type SplitTopList<S extends string> = S extends `${infer Head},${infer Tail}`
  ? Trim<Head> | SplitTopList<Tail>
  : Trim<S>

type AfterCombinator<S extends string> = S extends `${string}>>>${infer R}`
  ? AfterCombinator<Trim<R>>
  : S extends `${string}>${infer R}`
    ? AfterCombinator<Trim<R>>
    : S extends `${string}+${infer R}`
      ? AfterCombinator<Trim<R>>
      : S extends `${string}~${infer R}`
        ? AfterCombinator<Trim<R>>
        : S extends `${string} ${infer R}`
          ? AfterCombinator<Trim<R>>
          : Trim<S>

type StripPredicates<S extends string> = S extends `${infer Tag}#${string}`
  ? StripPredicates<Tag>
  : S extends `${infer Tag}.${string}`
    ? StripPredicates<Tag>
    : S extends `${infer Tag}[${string}`
      ? StripPredicates<Tag>
      : S extends `${infer Tag}:${string}`
        ? StripPredicates<Tag>
        : S

type LookupElementTag<Tag extends string> =
  Lowercase<Tag> extends keyof HTMLElementTagNameMap
    ? HTMLElementTagNameMap[Lowercase<Tag>]
    : Tag extends keyof SVGElementTagNameMap
      ? SVGElementTagNameMap[Tag]
      : Lowercase<Tag> extends keyof SVGElementTagNameMap
        ? SVGElementTagNameMap[Lowercase<Tag>]
        : Lowercase<Tag> extends keyof MathMLElementTagNameMap
          ? MathMLElementTagNameMap[Lowercase<Tag>]
          : Element

type ParseSingleArm<S extends string> =
  StripPredicates<AfterCombinator<Trim<S>>> extends infer Tag extends string
    ? Tag extends '' | '*'
      ? Element
      : LookupElementTag<Tag>
    : Element

/**
 * Infers the concrete DOM `Element` union matched by a static CSS selector
 * literal, e.g.:
 *
 * - `ParseSelector<'div.card > ul > li.active > a[href^="https"]'>` ->
 *   `HTMLAnchorElement`
 * - `ParseSelector<'button#save, input[type="submit"]'>` -> `HTMLButtonElement |
 *   HTMLInputElement`
 * - `ParseSelector<'.card'>` -> `Element`
 */
export type ParseSelector<S extends string> = string extends S
  ? Element
  : ParseSingleArm<SplitTopList<S>>

export type AotFirst = <S extends string>(
  selector: S,
  context?: ParentNode | null,
) => ParseSelector<S> | null

export type AotSelect = <S extends string>(
  selector: S,
  context?: ParentNode | null,
) => Array<ParseSelector<S>>

export type AotClosest = <S extends string>(
  selector: S,
  element: Element | null | undefined,
) => ParseSelector<S> | null

export type AotMatch = <S extends string>(
  selector: S,
  element: Element | null | undefined,
) => element is ParseSelector<S>
