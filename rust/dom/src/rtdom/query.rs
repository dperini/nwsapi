//! Selector matching + query API over `Tree`. Mirrors the JS runtime's
//! alloc-free matcher discipline (whole-word class scan, index loops, no regex)
//! and version-keyed result caching (`Document.__version` → `Tree.version`).
//!
//! Selector support: comma lists, descendant (` `), child (`>`), adjacent (`+`)
//! and general-sibling (`~`) combinators, compounds of `tag` (optionally `*|` / `|`
//! namespace-prefixed) / `.class` / `#id` / `[attr]` / `[attr=val]`, the `:is()` /
//! `:where()` / `:not()` selector-list pseudo-classes, the relational `:has()`, and the
//! structural / form-state / link pseudo-classes listed on `Pseudo`. Enough for
//! RTL-style queries; extend as the gauntlet demands.
//!
//! Chrome 156 is the reference (consolidation S3a + P5b, miaskiewicz/turbo-dom#18, control
//! `tests/fixtures/cascade_selectors_chrome156.json`): CSS escapes and non-ASCII
//! identifiers (a selector containing `\` is parsed by the UTF-16 parser in
//! `query_utf16.rs`, which decodes escapes), `:empty` ignoring comments / processing
//! instructions / template content, the HTML `:read-only` / `:read-write` and `:disabled`
//! rules, `:nth-child(An+B of S)`, `:link` / `:any-link`, `:lang()`, `:dir()`, `:defined`,
//! `:root` = the document element, queries that never enter template content, and
//! `_checked` validity equal to Chrome's `querySelector` (see `docs/selector-engine.md`).
//! The npm JS engine (`src/runtime/selectors.mjs`) is kept in lockstep against the same
//! control.
//! Stylesheet selectors (`parse_for_cascade` / `match_for_cascade`, consolidation S3b) live
//! in `query_cascade.rs`; matching is generic over a [`Navigator`].

#[path = "query/prepared.rs"]
pub(crate) mod prepared;

#[path = "query/adapter.rs"]
#[cfg(feature = "full-dom")]
mod adapter;
#[path = "query/compiled.rs"]
mod compiled;
#[cfg(feature = "full-dom")]
pub use adapter::{AdapterError, DomSelector, QueryOptions, SelectorSubject, StylesheetMatch};
#[path = "query/config.rs"]
pub(crate) mod config;
#[cfg(feature = "full-dom")]
pub use config::ResolverCache;
pub use config::{SelectorConfig, SelectorErrorMode};
#[path = "query/extensions.rs"]
mod extensions;
pub use compiled::{CompiledRelativeSelector, CompiledSelector, TraversalTarget};
pub use extensions::{
    AttributePredicate, CombinatorCallback, ExtensionSyntax, SelectorArity, SelectorCallback,
    SelectorExtensions, SelectorForm,
};
#[cfg(feature = "full-dom")]
pub use extensions::{CombinatorResolver, SelectorPredicate};
use prepared::PreparedList;

#[path = "query/language.rs"]
mod language;

#[path = "query/jquery.rs"]
mod jquery;

#[path = "query/host.rs"]
mod host;
pub(crate) use host::HostDocumentKind;
#[cfg(feature = "full-dom")]
pub use host::HostSnapshot;
#[path = "query/lite_host.rs"]
#[cfg(not(feature = "full-dom"))]
mod lite_host;
#[cfg(not(feature = "full-dom"))]
pub use lite_host::LiteHostSnapshot;

#[path = "query/slot.rs"]
#[cfg(feature = "full-dom")]
mod slot;

#[path = "query/selector_set.rs"]
#[cfg(feature = "full-dom")]
mod selector_set;
#[cfg(feature = "full-dom")]
pub use selector_set::{
    CascadeMatch, RuleMatchDiff, RuleSpecificity, SelectorSet, SelectorSetFlatResult,
    SelectorSetRecalcResult, SelectorSetResult,
};

#[cfg(not(feature = "full-dom"))]
use super::selector_state::{FormProp, SelectorState};
#[cfg(feature = "full-dom")]
use super::tree::{FormProp, Handle, NodeType, SelectorState, Tree};

/// Max distinct entries held in the version-keyed query cache (`Tree.qcache`)
/// before it is cleared wholesale. Mirrors the JS `__selectorCache` cap (10000):
/// the cache exists for the repeated-query RTL pattern, not to memoize an
/// unbounded stream of unique selectors, so a hard ceiling keeps it from leaking.
const CACHE_CAP: usize = nwsapi_has::engine_constants::QCACHE_MAX_STR_ENTRIES;

const HTML_NS: &str = nwsapi_has::engine_constants::HTML_NS;

/// `<input type>` states the `readonly` attribute applies to (HTML); a missing or unknown
/// type is the Text state.
const READONLY_INPUT_TYPES: &[&str] = &nwsapi_has::engine_constants::FORM_READWRITE_INPUT_TYPES;

/// Every `<input type>` keyword HTML defines (anything else falls back to Text).
const KNOWN_INPUT_TYPES: &[&str] = &nwsapi_has::engine_constants::KNOWN_HTML_INPUT_TYPES;

/// Insert `(key, val)` into a `CACHE_CAP`-bounded map, clearing it wholesale first
/// if it has reached the cap. Shared by the parse cache and the two query caches so
/// the clear-on-overflow idiom lives in one place.
fn bounded_insert<K: std::hash::Hash + Eq, V>(
    map: &mut rustc_hash::FxHashMap<K, V>,
    key: K,
    val: V,
) {
    if map.len() >= CACHE_CAP {
        map.clear();
    }
    map.insert(key, val);
}

/// How an `[attr...]` test compares against the element's attribute value. The
/// operator and its operand are ONE inseparable thing: a presence test `[attr]`
/// carries no value, and every value-bearing operator carries its value. This
/// makes "presence with a value" / "equals with no value" unrepresentable — the
/// old `Attr { op, value }` could express both.
#[derive(Debug, Clone)]
enum AttrMatch {
    Present, // [attr]
    Units(UnitAttrMatch),
    Equals(String),   // [attr=v]
    Includes(String), // [attr~=v]  whitespace-separated word
    // (`[attr|=v]` always takes the unit path: `specialized_attribute` claims every `|`)
    Prefix(String), // [attr^=v]
    Suffix(String), // [attr$=v]
    Substr(String), // [attr*=v]
}

#[path = "selector_source.rs"]
mod source;

#[cfg(all(test, feature = "html-parser"))]
#[path = "query_internal_tests.rs"]
mod internal_tests;

#[path = "query_utf16.rs"]
mod units;
use units::UnitAttrMatch;

#[path = "query_cascade.rs"]
mod cascade;
pub(super) use cascade::parse_for_cascade_with_extensions;
#[cfg(feature = "full-dom")]
pub use cascade::{match_for_cascade, PositionCache, SiblingGroup};
pub use cascade::{
    parse_for_cascade, parse_for_supports, CascadeSelector, SelectorList, Specificity,
};

impl AttrMatch {
    /// Does `got` (the element's attribute value) satisfy this test? SAME
    /// semantics as the old `attr_op_matches`: the `!want.is_empty()` guards on
    /// prefix/suffix/substr/includes are preserved.
    fn matches(&self, got: &str) -> bool {
        match self {
            AttrMatch::Present => true,
            // unit records are matched against unit values (`matches_compound`)
            AttrMatch::Units(_) => unreachable!("unit attribute records match units"),
            AttrMatch::Equals(want) => got == want,
            AttrMatch::Prefix(want) => !want.is_empty() && got.starts_with(want.as_str()),
            AttrMatch::Suffix(want) => !want.is_empty() && got.ends_with(want.as_str()),
            AttrMatch::Substr(want) => !want.is_empty() && got.contains(want.as_str()),
            AttrMatch::Includes(want) => {
                !want.is_empty() && got.split_ascii_whitespace().any(|w| w == want)
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttributeNamespace {
    Default,
    Any,
    Null,
}

#[derive(Debug, Clone)]
struct Attr {
    name: String,
    html_name: Option<String>,
    namespace: AttributeNamespace,
    m: AttrMatch,
}
impl Attr {
    fn new(name: String, m: AttrMatch) -> Self {
        Self::namespaced(AttributeNamespace::Default, name, m)
    }

    fn namespaced(namespace: AttributeNamespace, name: String, m: AttrMatch) -> Self {
        let html_name = name
            .bytes()
            .any(|b| b.is_ascii_uppercase())
            .then(|| name.to_ascii_lowercase());
        Self {
            name,
            html_name,
            namespace,
            m,
        }
    }
}

/// The namespace prefix of a type/universal selector. DOM selector APIs have no
/// `@namespace` declarations, so (as in Chrome) the only meaningful prefixes are `*|`
/// (any namespace — same as no prefix) and `|` (no namespace); any other prefix is
/// undeclared, which the strict `_checked` path rejects and the lenient path never matches.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum TypeNamespace {
    /// No prefix (`p`, `*`): any namespace.
    #[default]
    Default,
    /// `*|p`: any namespace.
    Any,
    /// `|p`: elements with no namespace.
    Null,
    /// `foo|p` (undeclared prefix) or a prefix with no name (`p|`): never matches.
    Invalid,
}

/// Split a type/universal selector's raw text at its namespace bar. `None` tag = any
/// element. The input never contains escapes (the string API hands escaped selectors to
/// the UTF-16 parser, which splits on the raw units itself).
fn split_type_selector(raw: &str) -> (TypeNamespace, Option<String>) {
    let Some(bar) = raw.find('|') else {
        return (
            TypeNamespace::Default,
            (raw != "*").then(|| raw.to_string()),
        );
    };
    let (prefix, name) = (&raw[..bar], &raw[bar + 1..]);
    let namespace = match prefix {
        _ if name.is_empty() => TypeNamespace::Invalid,
        "*" => TypeNamespace::Any,
        "" => TypeNamespace::Null,
        _ => TypeNamespace::Invalid,
    };
    (namespace, (name != "*").then(|| name.to_string()))
}

#[derive(Debug, Clone, Default)]
struct Compound {
    tag: Option<String>, // None or "*" = any
    namespace: TypeNamespace,
    id: Option<String>,
    // NWSAPI uses the last terminal class/ID token as the candidate seed.
    // This matters for IDS_DUPES=false: an ID seed uses only getElementById's
    // first document match, while a class seed still sees duplicate IDs.
    id_is_candidate: bool,
    classes: Vec<String>,
    attrs: Vec<Attr>,
    pseudos: Vec<Pseudo>,
    order: Vec<CompoundPart>,
}

#[derive(Debug, Clone)]
enum CompoundPart {
    Id(String),
    Class(usize),
    Attribute(usize),
    Pseudo(usize),
}

/// Supported pseudo-classes. Mirrors `src/runtime/selectors.mjs` `matchPseudo`.
/// `Unknown` (anything not parsed into a variant) NEVER matches — honest, not a
/// silent true — matching the JS `default: return false`.
#[derive(Debug, Clone)]
enum Pseudo {
    // Structural
    Heading(u8),
    Open(bool),
    HostState(SelectorState),
    HasSlotted(Option<Box<Complex>>, Option<String>),
    FirstChild,
    LastChild,
    OnlyChild,
    FirstOfType,
    LastOfType,
    OnlyOfType,
    NthChild(i64, i64), // (a, b) from `an+b`
    NthLastChild(i64, i64),
    // `:nth-child(An+B of S)` / `:nth-last-child(An+B of S)`: positions count only the
    // element siblings matching the selector list S, and the element itself must match S.
    NthChildOf(i64, i64, Vec<Complex>),
    NthLastChildOf(i64, i64, Vec<Complex>),
    NthOfType(i64, i64),
    NthLastOfType(i64, i64),
    Empty,
    Root,
    // `:scope`: the scoping element of a DOM-API match (`matches` / `closest`: the element
    // called on; element-rooted queries: that element; document queries and stylesheets:
    // `:root`; miaskiewicz/turbo-dom#96).
    Scope,
    // Form-state
    Checked,
    Disabled,
    Enabled,
    Required,
    Optional,
    ReadOnly,
    ReadWrite,
    Selected,
    State(Vec<u16>),
    // `:link` / `:any-link`: an HTML `a`/`area` or SVG `a` with an `href` (every link is
    // unvisited here, so the two are identical and `:visited` never matches).
    Link,
    /// Shadow-tree host selector; only matches when the navigator supplies a shadow scope.
    Host {
        selectors: Option<Vec<Complex>>,
        contextual: bool,
    },
    // Matching pseudos whose argument is a SELECTOR LIST (comma-separated complex
    // selectors), each anchored at the element under test. `:where` matches
    // identically to `:is` (the specificity difference is a cascade concern, out of
    // scope here); `:not` is the negation (NONE of the list may match).
    Is(Vec<Complex>),
    /// Legacy DOM-query alias for `:is()`; rejected in stylesheet selector lists.
    Matches(Vec<Complex>),
    Where(Vec<Complex>),
    Not(Vec<Complex>),
    // `:has(<relative-selector-list>)` — relational. Each entry is a leading
    // combinator (None = descendant) paired with the relative complex selector.
    // `el:has(S)` is true iff SOME element reachable from `el` per S's leading
    // combinator matches S, scoped to `el`. Empty list → never matches.
    Has(Vec<RelativeSelector>),
    Lang(Vec<language::LanguageRange>),
    // `:dir(ltr|rtl)`: the element's HTML directionality; any other identifier is valid and
    // never matches (`Some(true)` = rtl, `None` = neither).
    Dir(Option<bool>),
    // `:defined`: not an (undefined) custom element — see `query_cascade::is_defined`.
    Defined,
    // `:fullscreen`: in the embedder-reported fullscreen stack
    // (`Tree::fullscreen_stack`, miaskiewicz/turbo-dom#58).
    Fullscreen,
    // Cascade-only (produced by `parse_for_cascade`, never by the DOM-API parsers):
    // `:-webkit-any()` (matches like `:is()`, specificity of a pseudo-class).
    WebkitAny(Vec<Complex>),
    // Unrecognized / unparseable → never matches. Keeps the name and argument text so the
    // cascade parser (`parse_for_cascade`) can tell pseudo-elements and the pseudo-classes
    // Chrome knows from invalid ones.
    Unknown(UnknownPseudo),
    Extension(extensions::SelectorCallback, Option<String>),
    Jquery(jquery::Test),
    JqueryPosition(jquery::Position),
}

/// The name and argument of a pseudo the engine does not implement (`Pseudo::Unknown`).
#[derive(Debug, Clone, Default)]
struct UnknownPseudo {
    name: String,
    arg: Option<String>,
}

impl Pseudo {
    fn unknown(name: &str, arg: Option<&str>) -> Pseudo {
        Pseudo::Unknown(UnknownPseudo {
            name: name.to_string(),
            arg: arg.map(str::to_string),
        })
    }
}

/// One relative selector inside `:has()`: an optional leading combinator (None =
/// descendant) and the complex selector that follows. `> li.active` → `(Child,
/// li.active)`; `.a .b` → `(Descendant, .a .b)`.
#[derive(Debug, Clone)]
struct RelativeSelector {
    combinator: Combinator,
    complex: Complex,
}

#[derive(Debug, Clone)]
enum Combinator {
    Descendant,
    Child,
    Adjacent,       // + immediately-preceding element sibling
    GeneralSibling, // ~ any preceding element sibling
    Column,         // || elements occupying the same table column
    Custom(char, Option<extensions::CombinatorCallback>),
}

impl Combinator {
    fn memo_tag(&self) -> u32 {
        match self {
            Self::Descendant => 0,
            Self::Child => 1,
            Self::Adjacent => 2,
            Self::GeneralSibling => 3,
            Self::Column => 4,
            Self::Custom(symbol, _) => *symbol as u32 + 5,
        }
    }
}

fn custom_combinator_symbol(c: char) -> bool {
    c.is_ascii_punctuation()
        && !matches!(
            c,
            '"' | '#'
                | '\''
                | '('
                | ')'
                | '*'
                | '+'
                | ','
                | '-'
                | '.'
                | ':'
                | '='
                | '>'
                | '_'
                | '['
                | ']'
                | '\\'
                | '|'
                | '~'
        )
}

fn explicit_combinator(c: char) -> bool {
    matches!(c, '>' | '+' | '~') || custom_combinator_symbol(c)
}

/// A complex selector = a non-empty head compound + a tail of
/// `(combinator, compound)` pairs, left-to-right. In `rest`, entry `i`'s
/// combinator connects its compound to the one on its LEFT (`rest[i-1].1`, or
/// `first` when `i==0`). Modeling the head separately makes "empty complex" and
/// "meaningless leading combinator" unrepresentable — `parse_complex` returns
/// `Option<Complex>`, so a `Complex` is always non-empty by construction.
#[derive(Debug, Clone)]
pub(crate) struct Complex {
    first: Compound,
    rest: Vec<(Combinator, Compound)>,
}

/// A lexical token. The lexer is the ONE pass that centrally handles quoted
/// strings and balanced `[...]` / `(...)`; everything the grammar sees is already
/// well-formed tokens, so the recursive-descent parser never tracks bracket/paren
/// depth itself (the class of bug this refactor exists to kill).
///
/// `*` and digits are ordinary identifier characters here, so a leading `*` lexes
/// as `Ident("*")` (the parser maps it to "any tag") and `*foo` stays `Ident("*foo")`
/// — preserving the old substring-tag semantics. `[..]` / `(..)` carry their already
/// quote-/depth-balanced inner text, so `svg[viewBox="0 0 10 10"]` is one `Attr` token
/// and `:not(:nth-child(2))` is one `Paren` token.
enum Token {
    Ident(String), // run of non-special chars: tag / class / id / pseudo-name / stray
    Hash,          // #
    Dot,           // .
    Colon,         // :
    Attr(String),  // inner text of a balanced `[ ... ]`
    Paren(String), // inner text of a balanced `( ... )` (a pseudo argument)
    Ws,            // a run of significant whitespace (descendant separator)
    Gt,            // > child combinator
    Plus,          // + adjacent-sibling combinator
    Tilde,         // ~ general-sibling combinator
    Column,        // || column combinator
    Custom(char),
}

#[inline]
pub(super) const fn is_css_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0c')
}

#[inline]
pub(super) fn trim_css(s: &str) -> &str {
    s.trim_matches(|c: char| is_css_ws(c))
}

/// is `ch` a token boundary (the lexer can never put it inside an `Ident`)?
#[inline]
fn is_special(ch: char) -> bool {
    let delimiter = matches!(
        ch,
        '>' | '+' | '~' | '#' | '.' | ':' | '[' | ']' | '(' | ')'
    );
    is_css_ws(ch) || delimiter || custom_combinator_symbol(ch)
}

/// A type-selector / pseudo-name may START with an ASCII letter (mirrors the JS
/// `isTypeStart`).
#[inline]
fn is_type_start(ch: char) -> bool {
    ch.is_ascii_alphabetic()
}

/// A name character inside a type/id/class run (mirrors the JS `NAME_CHAR` `[\w-]`).
#[inline]
fn is_name_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'
}

/// Why a selector string is invalid. The infallible `query_selector*`/`matches` path is
/// deliberately lenient (drops the bad bits and does its best); the `_checked` variants
/// return this instead, matching the `SyntaxError` the JS runtime — and real browsers —
/// throw for the same inputs. Kept in lockstep with `selectors.mjs` `tokenize`/
/// `parseCompound`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SelectorError {
    /// An unterminated `[...]` attribute selector, e.g. `div[href` (JS: "unterminated
    /// attribute selector").
    UnterminatedAttribute,
    /// A character that cannot start any selector token, e.g. the `!` in `div!p`
    /// (JS: "unexpected '{c}' in selector").
    UnexpectedChar(char),
    /// A combinator with no compound on one side — a leading (`>`), doubled (`a > > b`),
    /// mixed (`a + > b`) or trailing (`a >`) combinator — or an empty list item (`""`,
    /// `a,,b`) (JS: "empty compound").
    EmptyCompound,
    /// A selector the lenient grammar reads but Chrome rejects: an unknown or misplaced
    /// pseudo, a type selector after another simple selector (`[a]div`), a simple selector
    /// after a pseudo-element (`::before.x`), an invalid `An+B` (`:nth-child(foo)`), …
    Invalid(&'static str),
    /// A pseudo-class Chrome does not know, named as written (a functional one ends in
    /// `()`): `a:bogus` → `"bogus"` (turbo-surf#117).
    UnknownPseudoClass(String),
}

impl std::fmt::Display for SelectorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SelectorError::UnterminatedAttribute => f.write_str("unterminated attribute selector"),
            SelectorError::UnexpectedChar(c) => write!(f, "unexpected '{c}' in selector"),
            SelectorError::EmptyCompound => f.write_str("empty compound (stray combinator)"),
            SelectorError::Invalid(reason) => write!(f, "invalid selector: {reason}"),
            SelectorError::UnknownPseudoClass(name) => {
                write!(f, "invalid selector: unknown pseudo-class ':{name}'")
            }
        }
    }
}

impl std::error::Error for SelectorError {}

/// One coarse token for STRICT validation only (not the matching lexer above): we care
/// only about a token's structural role — a compound `Part`, a `Comb`inator, the `Ws`
/// separator, or a `Comma` segment break — plus the two lexical errors a browser rejects
/// (unterminated `[...]`, an unexpected char). Reuses `scan_balanced` for `[...]`/`(...)`.
enum StrictTok {
    /// A type or universal selector (with its namespace prefix): only valid as the first
    /// simple selector of a compound (`[a]div`, `.x*` are invalid).
    Type,
    Part,
    Comb,
    Ws,
    Comma,
}

/// Is `chars[i]` (a `\`) a valid CSS escape — i.e. not followed by a newline? A `\` at the
/// very end is valid (CSS turns it into U+FFFD).
fn valid_escape(chars: &[char], i: usize) -> bool {
    chars
        .get(i + 1)
        .is_none_or(|&next| !matches!(next, '\n' | '\r' | '\u{c}'))
}

/// Index just past the CSS escape starting at `chars[i]` (a `\`): up to six hex digits
/// plus one optional whitespace terminator, or the single escaped code point.
fn escape_end(chars: &[char], i: usize) -> usize {
    let mut j = i + 1;
    while j < chars.len() && j < i + 7 && chars[j].is_ascii_hexdigit() {
        j += 1;
    }
    if j == i + 1 {
        return (i + 2).min(chars.len());
    }
    if chars.get(j).is_some_and(|&c| is_css_ws(c)) {
        if chars[j] == '\r' && chars.get(j + 1) == Some(&'\n') {
            j += 1;
        }
        j += 1;
    }
    j
}

/// Scan a run of name code points from `*i`: `keep(c)` ASCII characters, any non-ASCII
/// code point, and valid CSS escapes (CSS ident rules; Chrome accepts `.café`, `.md\:flex`).
fn scan_name(chars: &[char], i: &mut usize, keep: fn(char) -> bool) {
    while *i < chars.len() {
        let c = chars[*i];
        if keep(c) || !c.is_ascii() {
            *i += 1;
        } else if c == '\\' && valid_escape(chars, *i) {
            *i = escape_end(chars, *i);
        } else {
            break;
        }
    }
}

/// Does a CSS identifier start at `chars[i]` (CSS Syntax "would start an ident")? A letter,
/// `_`, a non-ASCII code point or a valid escape, or `-` followed by one of those or by a
/// second `-`. Type, class, id and pseudo names are identifiers (`.1a`, `#-1` are invalid).
fn starts_ident(chars: &[char], i: usize) -> bool {
    let name_start = |j: usize| {
        chars.get(j).is_some_and(|&c| {
            is_type_start(c) || c == '_' || !c.is_ascii() || (c == '\\' && valid_escape(chars, j))
        })
    };
    name_start(i)
        || (chars.get(i) == Some(&'-') && (chars.get(i + 1) == Some(&'-') || name_start(i + 1)))
}

/// The CSS2 pseudo-elements that also parse with a single colon (`:before`).
pub(super) const LEGACY_PSEUDO_ELEMENT_NAMES: &[&str] =
    &["after", "before", "first-letter", "first-line"];

/// Strict lex (the structural half of [`validate_checked`] / [`parse_for_cascade`];
/// `selectors.mjs` `tokenize` mirrors it): throws on an unterminated attribute, an
/// unexpected character, a type/class/id/pseudo name that is not a CSS identifier
/// (`.1a`, `p:`), and a non-pseudo simple selector after a pseudo-element (`::before.x`).
/// Unterminated `(...)` is tolerated (CSS closes blocks at the end of input). Names follow
/// CSS ident rules (non-ASCII code points and escapes included), and a type/universal
/// selector may carry the `*|` or `|` namespace prefix (no other prefix is declared for DOM
/// selector APIs).
fn lex_strict(src: &str) -> Result<Vec<StrictTok>, SelectorError> {
    let chars: Vec<char> = src.chars().collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut i = 0;
    let mut after_pseudo_element = false;
    while i < n {
        lex_strict_step(&chars, &mut i, &mut out, &mut after_pseudo_element)?;
        if matches!(
            out.last(),
            Some(StrictTok::Ws | StrictTok::Comb | StrictTok::Comma)
        ) {
            after_pseudo_element = false;
        }
    }
    Ok(out)
}

fn lex_id_or_class(
    chars: &[char],
    i: &mut usize,
    c: char,
    out: &mut Vec<StrictTok>,
    after_pseudo_element: bool,
) -> Result<(), SelectorError> {
    *i += 1;
    if !starts_ident(chars, *i) {
        return Err(SelectorError::UnexpectedChar(c));
    }
    scan_name(chars, i, is_name_char);
    push_part(out, StrictTok::Part, after_pseudo_element)
}

fn lex_strict_step(
    chars: &[char],
    i: &mut usize,
    out: &mut Vec<StrictTok>,
    after_pseudo_element: &mut bool,
) -> Result<(), SelectorError> {
    let c = chars[*i];
    if let Some(result) = lex_strict_simple(chars, i, c, out) {
        return result;
    }
    if c == '*' || (c == '|' && !matches!(out.last(), Some(StrictTok::Part | StrictTok::Type))) {
        lex_universal_or_ns_prefix(chars, i, c, out, *after_pseudo_element)
    } else if matches!(c, '#' | '.') {
        lex_id_or_class(chars, i, c, out, *after_pseudo_element)
    } else if c == '[' {
        lex_attribute(chars, i, out, *after_pseudo_element)
    } else if c == ':' {
        lex_pseudo(chars, i, out, after_pseudo_element)
    } else if starts_ident(chars, *i) {
        scan_name(chars, i, is_name_char);
        push_part(out, StrictTok::Type, *after_pseudo_element)
    } else {
        Err(SelectorError::UnexpectedChar(c))
    }
}

/// Handle whitespace, ',' and combinator tokens. Returns `Some(_)` when the character
/// was handled (the result to propagate), `None` to let the caller continue.
fn lex_strict_simple(
    chars: &[char],
    i: &mut usize,
    c: char,
    out: &mut Vec<StrictTok>,
) -> Option<Result<(), SelectorError>> {
    if c == '|' && chars.get(*i + 1) == Some(&'|') {
        out.push(StrictTok::Comb);
        *i += 2;
        return Some(Ok(()));
    }
    if is_css_ws(c) {
        while *i < chars.len() && is_css_ws(chars[*i]) {
            *i += 1;
        }
        out.push(StrictTok::Ws);
        return Some(Ok(()));
    }
    if c == ',' {
        out.push(StrictTok::Comma);
        *i += 1;
        return Some(Ok(()));
    }
    if explicit_combinator(c) {
        out.push(StrictTok::Comb);
        *i += 1;
        return Some(Ok(()));
    }
    None
}

fn lex_universal_or_ns_prefix(
    chars: &[char],
    i: &mut usize,
    c: char,
    out: &mut Vec<StrictTok>,
    after_pseudo_element: bool,
) -> Result<(), SelectorError> {
    if c == '*' {
        *i += 1;
    }
    if chars.get(*i) == Some(&'|') {
        if chars.get(*i + 1) == Some(&'*') {
            *i += 2;
        } else if starts_ident(chars, *i + 1) {
            *i += 1;
            scan_name(chars, i, is_name_char);
        } else {
            return Err(SelectorError::UnexpectedChar('|'));
        }
    }
    push_part(out, StrictTok::Type, after_pseudo_element)
}

fn lex_attribute(
    chars: &[char],
    i: &mut usize,
    out: &mut Vec<StrictTok>,
    after_pseudo_element: bool,
) -> Result<(), SelectorError> {
    *i += 1; // past '['
    let attribute = scan_balanced(chars, i, '[', ']');
    if *i >= chars.len() {
        return Err(SelectorError::UnterminatedAttribute);
    }
    if !units::valid_attribute(&attribute) {
        return Err(SelectorError::UnexpectedChar('['));
    }
    *i += 1; // past ']'
    push_part(out, StrictTok::Part, after_pseudo_element)
}

fn lex_pseudo(
    chars: &[char],
    i: &mut usize,
    out: &mut Vec<StrictTok>,
    after_pseudo_element: &mut bool,
) -> Result<(), SelectorError> {
    let n = chars.len();
    *i += 1; // past ':'
    let double = chars.get(*i) == Some(&':');
    if double {
        *i += 1;
    }
    if !starts_ident(chars, *i) {
        return Err(SelectorError::UnexpectedChar(':'));
    }
    let name_start = *i;
    scan_name(chars, i, is_name_char);
    let lower = chars[name_start..*i]
        .iter()
        .collect::<String>()
        .to_ascii_lowercase();
    if double || LEGACY_PSEUDO_ELEMENT_NAMES.contains(&lower.as_str()) {
        *after_pseudo_element = true;
    }
    let selector_list = matches!(lower.as_str(), "not" | "has");
    let state = chars[name_start..*i]
        .iter()
        .map(char::to_ascii_lowercase)
        .eq("state".chars());
    if *i < n && chars[*i] == '(' {
        lex_pseudo_argument(chars, i, n, &lower, selector_list, state)?;
    } else if state {
        return Err(SelectorError::UnexpectedChar(':'));
    }
    out.push(StrictTok::Part);
    Ok(())
}

fn invalid_state_ident(argument: &str, at_end: bool) -> bool {
    at_end || units::state_argument(&argument.encode_utf16().collect::<Vec<_>>()).is_none()
}

fn lex_pseudo_argument(
    chars: &[char],
    i: &mut usize,
    n: usize,
    lower: &str,
    selector_list: bool,
    state: bool,
) -> Result<(), SelectorError> {
    *i += 1; // past '('
    let argument = scan_balanced(chars, i, '(', ')');
    if selector_list {
        lex_strict(&argument)?;
    } else if matches!(lower, "nth-child" | "nth-last-child") {
        if let Some(at) = nth_of_position(argument.as_bytes()) {
            lex_strict(&argument[at + 2..])?;
        }
    }
    if state && invalid_state_ident(argument.as_str(), *i == n) {
        return Err(SelectorError::UnexpectedChar('('));
    }
    if *i < n {
        *i += 1;
    }
    Ok(())
}

/// Push a non-pseudo simple selector, rejecting one that follows a pseudo-element in the
/// same compound (`::before.x`, `::-webkit-scrollbar[a]`).
fn push_part(
    out: &mut Vec<StrictTok>,
    tok: StrictTok,
    after_pseudo_element: bool,
) -> Result<(), SelectorError> {
    if after_pseudo_element {
        return Err(SelectorError::Invalid(
            "simple selector after a pseudo-element",
        ));
    }
    out.push(tok);
    Ok(())
}

/// Structural validation of one selector-list item: a combinator must have a non-empty
/// compound on its LEFT (else "empty compound"), and a type selector must be the first
/// simple selector of its compound (`[a]div`). A trailing combinator passes here;
/// [`parse_for_cascade`] (which calls this per item) rejects it, as Chrome does.
fn validate_selector_list(src: &str) -> Result<(), SelectorError> {
    let toks = lex_strict(src)?;
    // `matched` = the compound currently being built has at least one part; whitespace
    // is a transparent separator.
    let mut matched = false;
    // `compound` = the current compound has a part not separated from the next by
    // whitespace (a type selector must come first).
    let mut compound = false;
    for t in &toks {
        match t {
            // callers validate one top-level item (commas inside arguments are lexed
            // by the nested `lex_strict` only)
            StrictTok::Comma => unreachable!("validate_selector_list takes one item"),
            StrictTok::Ws => compound = false,
            StrictTok::Comb => {
                if !matched {
                    return Err(SelectorError::EmptyCompound);
                }
                // a compound must follow (a trailing combinator is the stylesheet layer's
                // concern: `parse_for_cascade` rejects it)
                (matched, compound) = (false, false);
            }
            StrictTok::Type if compound => {
                return Err(SelectorError::Invalid(
                    "type selector after another simple selector",
                ));
            }
            StrictTok::Type | StrictTok::Part => (matched, compound) = (true, true),
        }
    }
    Ok(())
}

/// Scan from just past an opening `open` to its matching `close`, honoring quotes
/// and nesting. Returns the inner text and leaves `*i` on the closing delimiter
/// (or at end if unterminated). Centralizing this is the whole point: `[...]` and
/// `(...)` share one balanced, quote-aware scanner instead of two ad-hoc loops.
fn scan_balanced(chars: &[char], i: &mut usize, open: char, close: char) -> String {
    let start = *i;
    let mut depth = 1i32;
    let mut quote: Option<char> = None;
    while *i < chars.len() {
        let c = chars[*i];
        if c == '\\' {
            *i = (*i + 2).min(chars.len());
            continue;
        }
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if matches!(c, '"' | '\'') {
            quote = Some(c);
        } else if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                break;
            }
        }
        *i += 1;
    }
    chars[start..*i].iter().collect()
}

/// Lex one complex selector (already comma-split + trimmed) into tokens.
fn tokenize(src: &str) -> Vec<Token> {
    let chars: Vec<char> = src.chars().collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        let ch = chars[i];
        match ch {
            c if is_css_ws(c) => {
                // collapse a whitespace run into a single descendant separator
                while i < n && is_css_ws(chars[i]) {
                    i += 1;
                }
                out.push(Token::Ws);
            }
            '>' => {
                out.push(Token::Gt);
                i += 1;
            }
            '+' => {
                out.push(Token::Plus);
                i += 1;
            }
            '~' => {
                out.push(Token::Tilde);
                i += 1;
            }
            '|' if chars.get(i + 1) == Some(&'|') => {
                out.push(Token::Column);
                i += 2;
            }
            c if custom_combinator_symbol(c) => {
                out.push(Token::Custom(c));
                i += 1;
            }
            '#' => {
                out.push(Token::Hash);
                i += 1;
            }
            '.' => {
                out.push(Token::Dot);
                i += 1;
            }
            ':' => {
                out.push(Token::Colon);
                i += 1;
            }
            '[' => {
                i += 1; // past '['
                let inner = scan_balanced(&chars, &mut i, '[', ']');
                if i < n {
                    i += 1; // past ']'
                }
                out.push(Token::Attr(inner));
            }
            '(' => {
                i += 1; // past '('
                let inner = scan_balanced(&chars, &mut i, '(', ')');
                if i < n {
                    i += 1; // past ')'
                }
                out.push(Token::Paren(inner));
            }
            // a stray closer at top level isn't part of any token — drop it
            ']' | ')' => i += 1,
            _ => {
                let start = i;
                while i < n
                    && !is_special(chars[i])
                    && !(chars[i] == '|' && chars.get(i + 1) == Some(&'|'))
                {
                    i += 1;
                }
                out.push(Token::Ident(chars[start..i].iter().collect()));
            }
        }
    }
    out
}

/// Consume the `Ident` at `*i` (advancing past it) or `""` if the current token
/// isn't an `Ident`. Lets `.`/`#`/`:` with no following name yield an empty
/// class/id/pseudo-name — exactly the old "read until the next part-start" result.
fn take_ident(toks: &[Token], i: &mut usize) -> String {
    if let Some(Token::Ident(s)) = toks.get(*i) {
        let s = s.clone();
        *i += 1;
        s
    } else {
        String::new()
    }
}

/// Parse a single compound starting at `*i`, stopping at a combinator (`Ws`/`Gt`)
/// or end. Leniency preserved: a bare `Ident` in the suffix position (e.g. the
/// trailing `y` of `div[id=x]y`) is skipped, an unknown pseudo becomes
/// `Pseudo::Unknown`, and a leading `Ident` of `"*"` means "any tag".
fn parse_compound_tokens(toks: &[Token], i: &mut usize) -> Compound {
    let mut c = Compound::default();
    // optional leading type selector (with an optional `*|` / `|` namespace prefix)
    if let Some(Token::Ident(s)) = toks.get(*i) {
        (c.namespace, c.tag) = split_type_selector(s);
        *i += 1;
    }
    while let Some(tok) = toks.get(*i) {
        match tok {
            Token::Ws
            | Token::Gt
            | Token::Plus
            | Token::Tilde
            | Token::Column
            | Token::Custom(_) => break,
            Token::Dot => {
                *i += 1;
                c.id_is_candidate = false;
                let index = c.classes.len();
                c.classes.push(take_ident(toks, i));
                c.order.push(CompoundPart::Class(index));
            }
            Token::Hash => {
                *i += 1;
                let id = take_ident(toks, i);
                c.id = Some(id.clone());
                c.id_is_candidate = true;
                c.order.push(CompoundPart::Id(id));
            }
            Token::Colon => {
                *i += 1;
                let name = take_ident(toks, i);
                // borrow the paren's argument text — parse_pseudo takes &str, so the
                // old `.clone()` here only to immediately re-borrow was pure waste.
                let arg = match toks.get(*i) {
                    Some(Token::Paren(p)) => {
                        *i += 1;
                        Some(p.as_str())
                    }
                    _ => None,
                };
                let index = c.pseudos.len();
                c.pseudos.push(parse_pseudo(&name, arg));
                c.order.push(CompoundPart::Pseudo(index));
            }
            Token::Attr(inner) => {
                let index = c.attrs.len();
                let attribute = parse_attr(inner);
                c.attrs.push(attribute);
                c.order.push(CompoundPart::Attribute(index));
                *i += 1;
            }
            // bare ident (lenient trailing junk) or stray paren → ignore
            Token::Ident(_) | Token::Paren(_) => *i += 1,
        }
    }
    c
}

/// Split a selector string on TOP-LEVEL commas only — commas inside `[...]`,
/// `(...)`, or quoted strings are NOT separators. Mirrors the JS `splitTopLevel`
/// and is required now that `:is()/:where()/:not()` arguments hold comma-separated
/// lists: a naive `split(',')` would break `li:not(.a, .b)` mid-paren.
fn split_top_level_commas(src: &str) -> Vec<&str> {
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;
    let mut last = 0usize;
    let mut escaped = false;
    for (i, &b) in bytes.iter().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }
        if b == b'\\' {
            escaped = true;
            continue;
        }
        if top_level_comma_at(b, &mut quote, &mut depth) {
            out.push(&src[last..i]);
            last = i + 1;
        }
    }
    out.push(&src[last..]);
    out
}

/// Advance the quote/bracket state for one byte and return `true` iff this byte is a
/// top-level comma (outside quotes and all brackets). The in/out `quote` and `depth`
/// track the running state; an escaped byte (`\\c`) must be filtered out upstream.
fn top_level_comma_at(b: u8, quote: &mut Option<u8>, depth: &mut i32) -> bool {
    if let Some(q) = *quote {
        if b == q {
            *quote = None;
        }
        return false;
    }
    match b {
        b'"' | b'\'' => {
            *quote = Some(b);
        }
        b'(' | b'[' => *depth += 1,
        b')' | b']' => *depth -= 1,
        b',' if *depth == 0 => return true,
        _ => {}
    }
    false
}

/// Parse a pseudo argument as a SELECTOR LIST (comma-separated complex selectors)
/// for `:is(...)` / `:where(...)` / `:not(...)`. Each non-empty segment becomes a
/// `Complex` (reusing `parse_complex`); empty segments are dropped. A single-item
/// list is the degenerate `:not(.x)` case, so existing behavior is preserved.
fn parse_selector_list_str(src: &str) -> Vec<Complex> {
    split_top_level_commas(src)
        .into_iter()
        .filter_map(|s| parse_complex(trim_css(s)))
        .collect()
}

/// Parse a `:has()` argument into a list of relative selectors. Each top-level
/// comma segment may begin with a combinator (`>`/`+`/`~`); absent ⇒ descendant.
/// The remainder is parsed as a normal complex (reusing `parse_complex`). Segments
/// that yield no complex (empty, or a lone combinator) are dropped.
fn parse_relative_selector_list(src: &str) -> Vec<RelativeSelector> {
    split_top_level_commas(src)
        .into_iter()
        .filter_map(|seg| {
            // Tokenize once, then strip the leading combinator at the TOKEN level
            // (mirrors the JS parseRelativeSelectorList): skip a leading `Ws`, then
            // peek for a `Gt`/`Plus`/`Tilde` combinator token — combinator recognition
            // stays inside the lexer rather than re-spelled on raw bytes.
            let toks = tokenize(seg);
            let mut lo = 0;
            while matches!(toks.get(lo), Some(Token::Ws)) {
                lo += 1; // skip the segment's leading whitespace
            }
            let combinator = match toks.get(lo) {
                Some(Token::Gt) => {
                    lo += 1;
                    Combinator::Child
                }
                Some(Token::Plus) => {
                    lo += 1;
                    Combinator::Adjacent
                }
                Some(Token::Tilde) => {
                    lo += 1;
                    Combinator::GeneralSibling
                }
                Some(Token::Column) => {
                    lo += 1;
                    Combinator::Column
                }
                Some(Token::Custom(symbol)) => {
                    lo += 1;
                    Combinator::Custom(*symbol, None)
                }
                _ => Combinator::Descendant,
            };
            parse_complex_tokens(&toks[lo..]).map(|mut complex| {
                forgive_nested_has(&mut complex);
                RelativeSelector {
                    combinator,
                    complex,
                }
            })
        })
        .collect()
}

/// Inside `:has()`, the forgiving `:is()` / `:where()` / `:-webkit-any()` drop their items
/// that contain a nested `:has()` (Chrome 156: `:has(:is(p, :has(q)))` is `:has(p)`); a
/// direct or unforgiving nesting is a stylesheet error (`query_cascade::reject_nested_has`).
fn forgive_nested_has(complex: &mut Complex) {
    let compounds =
        std::iter::once(&mut complex.first).chain(complex.rest.iter_mut().map(|(_, c)| c));
    for compound in compounds {
        for pseudo in &mut compound.pseudos {
            if let Pseudo::Is(list)
            | Pseudo::Matches(list)
            | Pseudo::Where(list)
            | Pseudo::WebkitAny(list) = pseudo
            {
                list.retain(|c| !cascade::contains_has(c));
            }
        }
    }
}

/// Does a selector-list argument have an invalid item: empty (`p, `, `,p`, `p,,a`, or
/// nothing), ending in a combinator (`p >`), or — unless `relative` (`:has()`) —
/// starting with one (`> p`)? The unforgiving lists reject it.
fn has_empty_item(arg: &str, relative: bool) -> bool {
    split_top_level_commas(arg)
        .iter()
        .any(|item| invalid_list_item(item, relative))
}

/// See [`has_empty_item`]; an escaped `\>` is a name, not a combinator.
fn invalid_list_item(item: &str, relative: bool) -> bool {
    let item = trim_css(item);
    let mut tail = item.chars().rev();
    item.is_empty()
        || (tail.next().is_some_and(explicit_combinator) && tail.next() != Some('\\'))
        || (!relative && item.starts_with(explicit_combinator))
}

/// A forgiving list (`:is()` / `:where()`): its invalid items are dropped.
fn parse_forgiving_list(src: &str) -> Vec<Complex> {
    split_top_level_commas(src)
        .into_iter()
        .filter(|item| !invalid_list_item(item, false))
        .filter_map(|item| parse_complex(trim_css(item)))
        .collect()
}

/// Parse `:nth-child(...)` / `:nth-last-child(...)`. Returns `Pseudo::Unknown` for an
/// invalid `An+B`, an invalid `of S` list, or an unrecognized `name`.
fn parse_nth_child_pseudo(name: &str, arg: &str) -> Pseudo {
    let last = name == "nth-last-child";
    if let Some((anb, of)) = split_nth_of(arg) {
        if !valid_anb(anb) || has_empty_item(of, false) {
            return Pseudo::unknown(name, Some(arg));
        }
        let (a, b) = parse_nth(anb);
        let mut of = parse_selector_list_str(of);
        if of.iter().any(|selector| {
            std::iter::once(&selector.first)
                .chain(selector.rest.iter().map(|(_, compound)| compound))
                .any(|compound| {
                    compound
                        .pseudos
                        .iter()
                        .any(cascade::is_pseudo_element_marker)
                })
        }) {
            // NWSAPI accepts pseudo-elements in the `of S` clause but they never match
            // an element, so this filtered sibling set is empty.
            of.clear();
        }
        if last {
            Pseudo::NthLastChildOf(a, b, of)
        } else {
            Pseudo::NthChildOf(a, b, of)
        }
    } else {
        if !valid_anb(arg) {
            return Pseudo::unknown(name, Some(arg));
        }
        let (a, b) = parse_nth(arg);
        if last {
            Pseudo::NthLastChild(a, b)
        } else {
            Pseudo::NthChild(a, b)
        }
    }
}

/// Parse `:nth-of-type(...)` / `:nth-last-of-type(...)`. Returns `Pseudo::Unknown` for an
/// invalid `An+B`.
fn parse_nth_of_type_pseudo(name: &str, arg: &str) -> Pseudo {
    if !valid_anb(arg) {
        return Pseudo::unknown(name, Some(arg));
    }
    let (a, b) = parse_nth(arg);
    if name == "nth-of-type" {
        Pseudo::NthOfType(a, b)
    } else {
        Pseudo::NthLastOfType(a, b)
    }
}

/// Map a pseudo `name` + optional `arg` to a `Pseudo`. Unrecognized → `Unknown`
/// (never matches). Mirrors selectors.mjs `matchPseudo` switch.
fn parse_pseudo(name: &str, arg: Option<&str>) -> Pseudo {
    // pseudo-class names are ASCII case-insensitive (`P:FIRST-CHILD`, `:Not(.x)`)
    if name.bytes().any(|b| b.is_ascii_uppercase()) {
        return match parse_pseudo(&name.to_ascii_lowercase(), arg) {
            // keep the author's spelling for the stylesheet layer's checks and errors
            Pseudo::Unknown(_) => Pseudo::unknown(name, arg),
            parsed => parsed,
        };
    }
    if name.eq_ignore_ascii_case("state") {
        return arg
            .and_then(|value| units::state_argument(&value.encode_utf16().collect::<Vec<_>>()))
            .map_or_else(|| Pseudo::unknown(name, arg), Pseudo::State);
    }
    if name == "heading" {
        return arg.map_or(Pseudo::Heading(0b11_1111), |levels| {
            heading_levels(levels).map_or_else(|| Pseudo::unknown(name, arg), Pseudo::Heading)
        });
    }
    if name == "has-slotted" {
        return arg.map_or(Pseudo::HasSlotted(None, None), |source| {
            if split_top_level_commas(source).len() == 1 && validate_selector_list(source).is_ok() {
                if let Some(compound) =
                    parse_complex(source).filter(|selector| selector.rest.is_empty())
                {
                    return Pseudo::HasSlotted(
                        Some(Box::new(compound)),
                        Some(trim_css(source).to_string()),
                    );
                }
            }
            Pseudo::unknown(name, arg)
        });
    }
    if name == "current" {
        if arg.is_none() {
            return Pseudo::HostState(SelectorState::Current);
        }
        return arg
            .and_then(|source| {
                let items = split_top_level_commas(source);
                let selectors = parse_selector_list_str(source);
                (!items.is_empty()
                    && items.len() == selectors.len()
                    && items.iter().all(|item| !trim_css(item).is_empty())
                    && selectors.iter().all(|s| s.rest.is_empty()))
                .then_some(Pseudo::Unknown(UnknownPseudo {
                    name: name.to_string(),
                    arg: Some(source.to_string()),
                }))
            })
            .unwrap_or_else(|| Pseudo::unknown(name, arg));
    }
    if name == "active-view-transition-type" {
        let valid = arg.is_some_and(|list| {
            let items = split_top_level_commas(list);
            !items.is_empty()
                && items.iter().all(|item| {
                    units::lang_range(&trim_css(item).encode_utf16().collect::<Vec<_>>()).is_some()
                })
        });
        return if valid {
            Pseudo::Unknown(UnknownPseudo {
                name: name.to_string(),
                arg: arg.map(str::to_string),
            })
        } else {
            Pseudo::unknown(name, arg)
        };
    }
    // arity: a functional pseudo needs its argument, a plain one must not have one (both
    // are SyntaxErrors in Chrome; the lenient path never matches them)
    let functional = matches!(
        name,
        "nth-child"
            | "nth-last-child"
            | "nth-of-type"
            | "nth-last-of-type"
            | "is"
            | "matches"
            | "host-context"
            | "where"
            | "not"
            | "has"
            | "lang"
            | "dir"
            | "-webkit-any"
            | "current"
            | "active-view-transition-type"
    );
    let functional = functional || (name == "host" && arg.is_some());
    if functional != arg.is_some() {
        return Pseudo::unknown(name, arg);
    }
    if name == "host-context" {
        let selectors = parse_selector_list_str(arg.unwrap_or(""));
        if selectors.is_empty() || selectors.iter().any(|selector| !selector.rest.is_empty()) {
            return Pseudo::unknown(name, arg);
        }
    }
    if arg.is_none() {
        if name == "-webkit-autofill" {
            return Pseudo::HostState(SelectorState::Autofill);
        }
        match name {
            "-webkit-full-screen" => return Pseudo::Fullscreen,
            "-webkit-full-screen-ancestor" => {
                return Pseudo::HostState(SelectorState::FullscreenAncestor);
            }
            _ => {}
        }
        if let Some(state) = SelectorState::from_pseudo(name) {
            if !matches!(
                state,
                SelectorState::Open | SelectorState::Closed | SelectorState::Fullscreen
            ) {
                return Pseudo::HostState(state);
            }
        }
    }
    match name {
        "popover" => Pseudo::HostState(SelectorState::PopoverOpen),
        "first-child" => Pseudo::FirstChild,
        "last-child" => Pseudo::LastChild,
        "only-child" => Pseudo::OnlyChild,
        "first-of-type" => Pseudo::FirstOfType,
        "last-of-type" => Pseudo::LastOfType,
        "only-of-type" => Pseudo::OnlyOfType,
        "empty" => Pseudo::Empty,
        "root" => Pseudo::Root,
        "scope" => Pseudo::Scope,
        "checked" => Pseudo::Checked,
        "disabled" => Pseudo::Disabled,
        "enabled" => Pseudo::Enabled,
        "required" => Pseudo::Required,
        "optional" => Pseudo::Optional,
        "read-only" => Pseudo::ReadOnly,
        "read-write" => Pseudo::ReadWrite,
        "selected" => Pseudo::Selected,
        "link" | "any-link" => Pseudo::Link,
        "host" | "host-context" => {
            let contextual = name == "host-context";
            if contextual && arg.is_none() {
                Pseudo::unknown(name, arg)
            } else if let Some(argument) = arg {
                let selectors = parse_selector_list_str(argument);
                if selectors.is_empty()
                    || selectors.iter().any(|selector| !selector.rest.is_empty())
                {
                    Pseudo::unknown(name, arg)
                } else {
                    Pseudo::Host {
                        selectors: Some(selectors),
                        contextual,
                    }
                }
            } else {
                Pseudo::Host {
                    selectors: None,
                    contextual,
                }
            }
        }
        "defined" => Pseudo::Defined,
        "open" | "closed" => Pseudo::Open(name == "open"),
        "fullscreen" => Pseudo::Fullscreen,
        "nth-child" | "nth-last-child" => parse_nth_child_pseudo(name, arg.unwrap_or("")),
        "nth-of-type" | "nth-last-of-type" => parse_nth_of_type_pseudo(name, arg.unwrap_or("")),
        "is" => Pseudo::Is(parse_forgiving_list(arg.unwrap_or(""))),
        "matches" => Pseudo::Matches(parse_forgiving_list(arg.unwrap_or(""))),
        "where" => Pseudo::Where(parse_forgiving_list(arg.unwrap_or(""))),
        // the unforgiving lists reject an empty item (`:not(p, )`; Chrome: SyntaxError)
        "not" if has_empty_item(arg.unwrap_or(""), false) => Pseudo::unknown(name, arg),
        "has" if has_empty_item(arg.unwrap_or(""), true) => Pseudo::unknown(name, arg),
        "not" => Pseudo::Not(parse_selector_list_str(arg.unwrap_or(""))),
        "has" => Pseudo::Has(parse_relative_selector_list(arg.unwrap_or(""))),
        "-webkit-any" => cascade::webkit_any(arg.unwrap_or(""))
            .map_or_else(|| Pseudo::unknown(name, arg), Pseudo::WebkitAny),
        "lang" => arg
            .and_then(language::parse)
            .map_or_else(|| Pseudo::unknown(name, arg), Pseudo::Lang),
        // one identifier, like `:lang()` (`:dir("ltr")`, `:dir(ltr, rtl)` are invalid)
        "dir" => arg
            .and_then(|arg| units::lang_range(&arg.encode_utf16().collect::<Vec<_>>()))
            .map_or_else(
                || Pseudo::unknown(name, arg),
                |value| {
                    Pseudo::Dir(match value.as_str() {
                        "ltr" => Some(false),
                        "rtl" => Some(true),
                        _ => None,
                    })
                },
            ),
        _ => Pseudo::unknown(name, arg),
    }
}

fn heading_levels(levels: &str) -> Option<u8> {
    let mut mask = 0;
    for level in levels.split(',') {
        let level = level.trim_matches([' ', '\t', '\n', '\r', '\x0c']);
        let digits = level.strip_prefix(['+', '-']).unwrap_or(level);
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        if level.starts_with('-') {
            continue;
        }
        if let [digit @ b'1'..=b'6'] = digits.trim_start_matches('0').as_bytes() {
            mask |= 1 << (*digit - b'1');
        }
    }
    Some(mask)
}

/// Position of the `of` keyword in an `:nth-child()` / `:nth-last-child()` argument
/// (`2n+1 of .x`): lowercase `of` (Chrome rejects `OF`), whitespace before it, a non-empty
/// `An+B` part, and no name code point right after it (`of.x` is fine, `ofx` is not). Works on any code-unit slice so the
/// UTF-16 parser shares it; `An+B` is ASCII, so the first such `of` is the keyword.
fn nth_of_position<T: Copy + Into<u32>>(units: &[T]) -> Option<usize> {
    let unit = |i: usize| units.get(i).map(|&u| u.into());
    let space = |u: u32| matches!(u, 9 | 10 | 12 | 13 | 32);
    (1..units.len().saturating_sub(1)).find(|&i| {
        let after = unit(i + 2);
        unit(i) == Some(u32::from(b'o'))
            && unit(i + 1) == Some(u32::from(b'f'))
            && unit(i - 1).is_some_and(space)
            && units[..i].iter().any(|&u| !space(u.into()))
            && after.is_none_or(|u| {
                u < 128
                    && !(char::from_u32(u).is_some_and(|c| c.is_ascii_alphanumeric())
                        || u == u32::from(b'_')
                        || u == u32::from(b'-')
                        || u == u32::from(b'\\'))
            })
    })
}

/// Split `An+B of S` into `("An+B", "S")`; `None` when there is no `of` clause.
fn split_nth_of(arg: &str) -> Option<(&str, &str)> {
    let bytes = arg.as_bytes();
    nth_of_position(bytes).map(|at| (&arg[..at], &arg[at + 2..]))
}

/// Is `arg` a valid `<an+b>` (CSS Syntax 3 §6): `odd`, `even`, an integer, or `An+B` with
/// the sign glued to its number or `n` (`2n + 1`, `2n- 1`, `-n+3`, `+5`), ASCII
/// case-insensitive, surrounded by optional whitespace. `foo`, `2n+`, `+ 2n`, `2 n` and
/// `2.5n` are not (Chrome: `SyntaxError`).
fn anb_glued_overflow(b: &[u8], s: &str, i: usize) -> bool {
    b.get(i) == Some(&b'-')
        && b.get(i + 1).is_some_and(u8::is_ascii_digit)
        && clamped_int(true, &s[i + 1..]) == i64::from(i32::MIN) - 1
}

fn valid_anb(arg: &str) -> bool {
    let space = |b: u8| matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0c);
    let s = arg
        .trim_matches(|c: char| c.is_ascii() && space(c as u8))
        .to_ascii_lowercase();
    if matches!(s.as_str(), "odd" | "even") {
        return true;
    }
    let b = s.as_bytes();
    let mut i = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    let digits = |i: &mut usize| {
        let start = *i;
        while b.get(*i).is_some_and(u8::is_ascii_digit) {
            *i += 1;
        }
        *i > start
    };
    let coefficient = digits(&mut i);
    if b.get(i) != Some(&b'n') {
        return coefficient && i == b.len();
    }
    i += 1;
    if anb_glued_overflow(b, &s, i) {
        return false;
    }
    let skip = |i: &mut usize| {
        while b.get(*i).copied().is_some_and(space) {
            *i += 1;
        }
    };
    skip(&mut i);
    if i == b.len() {
        return true;
    }
    if !matches!(b[i], b'+' | b'-') {
        return false;
    }
    i += 1;
    skip(&mut i);
    if !digits(&mut i) {
        return false;
    }
    skip(&mut i);
    i == b.len()
}

/// Parse an `An+B` / `odd` / `even` / integer argument into `(a, b)` coefficients
/// (so the predicate is `nth_match(a, b, index)`). Mirrors selectors.mjs `nthMatch`
/// keyword handling. A pure integer `k` → `(0, k)`; `odd` → `(2, 1)`; `even` → `(2, 0)`.
/// Unparseable → `(0, 0)` which matches index 0 (never, since indices are 1-based).
fn parse_nth(arg: &str) -> (i64, i64) {
    let a0: String = trim_css(arg)
        .to_ascii_lowercase()
        .chars()
        .filter(|&c| !is_css_ws(c))
        .collect();
    if a0 == "odd" {
        return (2, 1);
    }
    if a0 == "even" {
        return (2, 0);
    }
    // An+B form
    if let Some(npos) = a0.find('n') {
        let acoef = &a0[..npos];
        let a = match acoef {
            "" | "+" => 1,
            "-" => -1,
            s => signed_int(s),
        };
        let brest = &a0[npos + 1..];
        let b = if brest.is_empty() {
            0
        } else {
            signed_int(brest)
        };
        return (a, b);
    }
    // bare integer
    (0, signed_int(&a0))
}

/// A validated `[+-]digits` integer as Chrome stores it: clamped to 32 bits.
fn signed_int(s: &str) -> i64 {
    let negative = s.starts_with('-');
    let digits = s.trim_start_matches(['+', '-']);
    clamped_int(negative, digits).clamp(i64::from(i32::MIN), i64::from(i32::MAX))
}

/// The value of `digits` (ASCII digits, leading ones only) with that sign, saturating
/// one past the 32-bit range (so `i32::MIN - 1` / `i32::MAX + 1` mean "does not fit").
fn clamped_int(negative: bool, digits: &str) -> i64 {
    let limit = i64::from(i32::MAX) + 2;
    let magnitude = digits
        .bytes()
        .take_while(u8::is_ascii_digit)
        .fold(0i64, |v, d| (v * 10 + i64::from(d - b'0')).min(limit));
    if negative {
        (-magnitude).max(i64::from(i32::MIN) - 1)
    } else {
        magnitude.min(i64::from(i32::MAX) + 1)
    }
}

/// Does 1-based `index` satisfy `an+b`? Mirrors selectors.mjs `nthMatch`:
/// for a==0, exact match; otherwise `(index-b) % a == 0 && (index-b)/a >= 0`.
/// Chrome 156 matches nothing when A or B is outside 31 bits (`1073741824n+1`).
fn nth_match(a: i64, b: i64, index: i64) -> bool {
    const LIMIT: i64 = nwsapi_has::engine_constants::NTH_ANB_LIMIT;
    if !(-LIMIT..LIMIT).contains(&a) || !(-LIMIT..LIMIT).contains(&b) {
        return false;
    }
    if a == 0 {
        return index == b;
    }
    let d = index - b;
    d % a == 0 && d / a >= 0
}

fn parse_attr(inner: &str) -> Attr {
    if let Some(attribute) = units::specialized_attribute(inner) {
        return attribute;
    }
    match inner.find('=') {
        Some(eq) => {
            // operator char (if any) sits immediately before '='
            let raw_name = &inner[..eq];
            let mut val = trim_css(&inner[eq + 1..]);
            // Strip matching surrounding quotes. The `len >= 2` guard is load-bearing: a
            // lone quote char (unterminated value, e.g. `[a="`) satisfies both
            // starts_with AND ends_with on the same byte, and `val[1..0]` would panic.
            // Mirrors the JS `value.length >= 2` guard in selectors.mjs parseAttr.
            if val.len() >= 2
                && ((val.starts_with('"') && val.ends_with('"'))
                    || (val.starts_with('\'') && val.ends_with('\'')))
            {
                val = &val[1..val.len() - 1];
            }
            let val = val.to_string();
            let (m, name) = match raw_name.as_bytes().last() {
                Some(b'~') => (AttrMatch::Includes(val), &raw_name[..raw_name.len() - 1]),
                Some(b'|') => unreachable!("`|=` takes the unit path"),
                Some(b'^') => (AttrMatch::Prefix(val), &raw_name[..raw_name.len() - 1]),
                Some(b'$') => (AttrMatch::Suffix(val), &raw_name[..raw_name.len() - 1]),
                Some(b'*') => (AttrMatch::Substr(val), &raw_name[..raw_name.len() - 1]),
                _ => (AttrMatch::Equals(val), raw_name),
            };
            Attr::new(trim_css(name).to_string(), m)
        }
        None => Attr::new(trim_css(inner).to_string(), AttrMatch::Present),
    }
}

/// Parse one complex selector (already comma-split + trimmed) into an
/// `Option<Complex>` — `None` when the segment yields no compound at all (empty
/// or combinator-only), so empty segments are dropped at PARSE time and a built
/// `Complex` is always non-empty. A `Gt` between two compounds is a child
/// combinator; otherwise (whitespace or nothing) it is descendant — matching the
/// old "default descendant, `>` ⇒ child" rule exactly. Leading/trailing/extra
/// `Ws` are inert separators, and a leading/trailing combinator simply never
/// lands in `rest` (so `a >` parses to `Complex { first: a, rest: [] }` and
/// matches exactly what `a` matches).
fn parse_complex(src: &str) -> Option<Complex> {
    parse_complex_tokens(&tokenize(src))
}

/// Token-level `parse_complex`: run the compound/combinator loop over an
/// already-tokenized slice. Mirrors the JS `parseComplexTokens` so a caller that
/// has tokenized once (e.g. the `:has()` relative parse) can hand off a sub-slice.
fn parse_complex_tokens(toks: &[Token]) -> Option<Complex> {
    let mut first: Option<Compound> = None;
    let mut rest: Vec<(Combinator, Compound)> = Vec::new();
    let mut combinator = Combinator::Descendant;
    let mut i = 0;
    while i < toks.len() {
        match toks[i] {
            Token::Ws => i += 1,
            Token::Gt => {
                combinator = Combinator::Child;
                i += 1;
            }
            Token::Plus => {
                combinator = Combinator::Adjacent;
                i += 1;
            }
            Token::Tilde => {
                combinator = Combinator::GeneralSibling;
                i += 1;
            }
            Token::Column => {
                combinator = Combinator::Column;
                i += 1;
            }
            Token::Custom(symbol) => {
                combinator = Combinator::Custom(symbol, None);
                i += 1;
            }
            _ => {
                let c = parse_compound_tokens(toks, &mut i);
                if first.is_none() {
                    // the head carries no combinator (a leading `>` is inert)
                    first = Some(c);
                } else {
                    rest.push((combinator, c));
                }
                combinator = Combinator::Descendant;
            }
        }
    }
    first.map(|first| Complex { first, rest })
}

/// whole-word class scan, alloc-free — mirrors JS `hasClass`.
fn has_class(class_attr: &str, cls: &str) -> bool {
    if cls.is_empty() {
        return false;
    }
    let bytes = class_attr.as_bytes();
    let mut search = 0;
    while let Some(rel) = class_attr[search..].find(cls) {
        let pos = search + rel;
        let before_ok = pos == 0 || bytes[pos - 1].is_ascii_whitespace();
        let end = pos + cls.len();
        let after_ok = end == bytes.len() || bytes[end].is_ascii_whitespace();
        if before_ok && after_ok {
            return true;
        }
        search = end;
    }
    false
}

/// The structure selector matching reads around an element: its scoped parent and element
/// siblings, its structural position, its type name, `:root` and `:empty`, and the
/// descendants `:has()` searches. Matching is generic over it so one engine serves every
/// context:
///
/// - [`LiveNavigator`]: the live [`Tree`] with raw-node semantics (`matches`,
///   `querySelector*`): a parent may be a fragment or the document, `template > p` is false
///   while `template p` crosses into the content, a parentless element is its own only
///   sibling.
/// - a layout view (turbo-dom-layout's `TreeView` scope): kept nodes only, scope cut-offs,
///   the document scope, markers — used through [`match_for_cascade`].
///
/// Element-side state (names, namespaces, attributes, form state, custom states) is always
/// read from [`Navigator::tree`].
#[cfg(feature = "full-dom")]
pub trait Navigator {
    /// The tree the elements live in.
    fn tree(&self) -> &Tree;
    /// The node combinators and ancestor walks step to from `h` (any node type: matching
    /// rejects non-elements), or `None` past the scope root.
    fn parent(&self, h: Handle) -> Option<Handle>;
    /// The element sibling right before `h` in the scope.
    fn previous_element_sibling(&self, h: Handle) -> Option<Handle>;
    /// The element sibling right after `h` in the scope.
    fn next_element_sibling(&self, h: Handle) -> Option<Handle>;
    /// `h`'s element siblings in order, `h` included.
    fn element_siblings(&self, h: Handle) -> Vec<Handle>;
    /// Whether `a` and `b` have the same element type (`*-of-type`).
    fn same_type(&self, a: Handle, b: Handle) -> bool;
    /// `(index, count)`: `h`'s 1-based index among its element siblings and their number.
    fn child_position(&self, h: Handle) -> (usize, usize) {
        let siblings = self.element_siblings(h);
        let index = siblings.iter().position(|&s| s == h).map_or(0, |i| i + 1);
        (index, siblings.len())
    }
    /// 1-based index of `h` among its element siblings.
    fn child_index(&self, h: Handle) -> usize {
        let mut index = 1;
        let mut cur = h;
        while let Some(prev) = self.previous_element_sibling(cur) {
            index += 1;
            cur = prev;
        }
        index
    }
    /// 1-based index of `h` from the end among its element siblings.
    fn child_last_index(&self, h: Handle) -> usize {
        let mut index = 1;
        let mut cur = h;
        while let Some(next) = self.next_element_sibling(cur) {
            index += 1;
            cur = next;
        }
        index
    }
    /// `(index, count)` among the element siblings of `h`'s type.
    fn type_position(&self, h: Handle) -> (usize, usize) {
        let same: Vec<Handle> = self
            .element_siblings(h)
            .into_iter()
            .filter(|&s| self.same_type(s, h))
            .collect();
        let index = same.iter().position(|&s| s == h).map_or(0, |i| i + 1);
        (index, same.len())
    }
    /// 1-based index of `h` among element siblings of the same type.
    fn type_index(&self, h: Handle) -> usize {
        let mut index = 1;
        let mut cur = h;
        while let Some(prev) = self.previous_element_sibling(cur) {
            if self.same_type(prev, h) {
                index += 1;
            }
            cur = prev;
        }
        index
    }
    /// 1-based index of `h` from the end among element siblings of the same type.
    fn type_last_index(&self, h: Handle) -> usize {
        let mut index = 1;
        let mut cur = h;
        while let Some(next) = self.next_element_sibling(cur) {
            if self.same_type(next, h) {
                index += 1;
            }
            cur = next;
        }
        index
    }
    /// Whether no preceding element sibling has the same type as `h`.
    fn is_first_of_type(&self, h: Handle) -> bool {
        let mut cur = h;
        while let Some(prev) = self.previous_element_sibling(cur) {
            if self.same_type(prev, h) {
                return false;
            }
            cur = prev;
        }
        true
    }
    /// Whether no following element sibling has the same type as `h`.
    fn is_last_of_type(&self, h: Handle) -> bool {
        let mut cur = h;
        while let Some(next) = self.next_element_sibling(cur) {
            if self.same_type(next, h) {
                return false;
            }
            cur = next;
        }
        true
    }
    /// The name type selectors compare against (ASCII case-insensitively); `None` means no
    /// type selector matches `h`.
    fn type_name(&self, h: Handle) -> Option<&str>;
    /// `:root`.
    fn is_root(&self, h: Handle) -> bool;
    /// `:scope`: without a scoping element (document queries, stylesheets) it is `:root`.
    fn is_scope(&self, h: Handle) -> bool {
        self.is_root(h)
    }
    /// Shadow root whose tree is currently being matched, if the embedder supplies one.
    fn shadow_scope(&self) -> Option<Handle> {
        None
    }
    /// `:empty`.
    fn is_empty(&self, h: Handle) -> bool;
    /// Whether some descendant element of `root` (in the scope, `root` excluded) satisfies
    /// `pred` — the `:has()` search.
    fn some_descendant(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool;

    /// Whether a direct element child in this scope satisfies the predicate.
    fn some_element_child(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        self.some_descendant(root, &mut |child| {
            self.parent(child) == Some(root) && pred(child)
        })
    }

    /// `root` itself (when an element) or one of its scope descendants satisfies `pred`.
    fn some_self_or_descendant(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        (self.tree().node_type(root) == NodeType::Element && pred(root))
            || self.some_descendant(root, pred)
    }
    /// The slot `h` is assigned to, for `::slotted()` (`None`: not in a composed context).
    fn assigned_slot(&self, _h: Handle) -> Option<Handle> {
        None
    }
}

/// [`LiveNavigator`] with a scoping element: `:scope` is `scope` (the DOM APIs).
#[cfg(feature = "full-dom")]
pub(crate) struct ScopedNavigator<'t> {
    live: LiveNavigator<'t>,
    scope: Handle,
    shadow_scope: Option<Handle>,
}

#[cfg(feature = "full-dom")]
impl<'t> ScopedNavigator<'t> {
    pub(crate) fn new(
        live: LiveNavigator<'t>,
        scope: Handle,
        shadow_scope: Option<Handle>,
    ) -> Self {
        Self {
            live,
            scope,
            shadow_scope,
        }
    }
}

#[cfg(feature = "full-dom")]
impl Navigator for ScopedNavigator<'_> {
    fn tree(&self) -> &Tree {
        self.live.tree()
    }
    fn parent(&self, h: Handle) -> Option<Handle> {
        self.live.parent(h)
    }
    fn previous_element_sibling(&self, h: Handle) -> Option<Handle> {
        self.live.previous_element_sibling(h)
    }
    fn next_element_sibling(&self, h: Handle) -> Option<Handle> {
        self.live.next_element_sibling(h)
    }
    fn element_siblings(&self, h: Handle) -> Vec<Handle> {
        self.live.element_siblings(h)
    }
    fn same_type(&self, a: Handle, b: Handle) -> bool {
        self.live.same_type(a, b)
    }
    fn type_name(&self, h: Handle) -> Option<&str> {
        self.live.type_name(h)
    }
    fn is_root(&self, h: Handle) -> bool {
        self.live.is_root(h)
    }
    fn is_scope(&self, h: Handle) -> bool {
        h == self.scope
    }
    fn shadow_scope(&self) -> Option<Handle> {
        self.shadow_scope
    }
    fn assigned_slot(&self, node: Handle) -> Option<Handle> {
        let scope = self.shadow_scope?;
        let host = self.tree().shadow_host(scope)?;
        (self.tree().parent(node) == Some(host))
            .then(|| self.tree().assigned_slot_in_shadow(node, scope))
            .flatten()
    }
    fn is_empty(&self, h: Handle) -> bool {
        self.live.is_empty(h)
    }
    fn some_descendant(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        self.live.some_descendant(root, pred)
    }
    fn some_element_child(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        self.live.some_element_child(root, pred)
    }
    fn some_self_or_descendant(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        self.live.some_self_or_descendant(root, pred)
    }
}

/// The live-[`Tree`] [`Navigator`]: raw-node semantics, exactly what `matches` /
/// `querySelector*` have always used.
#[cfg(feature = "full-dom")]
#[derive(Clone, Copy)]
pub struct LiveNavigator<'t>(pub &'t Tree);

#[cfg(feature = "full-dom")]
impl Navigator for LiveNavigator<'_> {
    fn tree(&self) -> &Tree {
        self.0
    }
    // a template content fragment has no parent in the DOM (its nodes never match
    // `template p`)
    fn parent(&self, h: Handle) -> Option<Handle> {
        if self.0.node_type(h) == NodeType::Fragment {
            return None;
        }
        self.0.parent(h)
    }
    fn previous_element_sibling(&self, h: Handle) -> Option<Handle> {
        self.0.previous_element_sibling(h)
    }
    fn next_element_sibling(&self, h: Handle) -> Option<Handle> {
        self.0.next_element_sibling(h)
    }
    fn element_siblings(&self, h: Handle) -> Vec<Handle> {
        self.0.element_siblings(h)
    }
    fn child_position(&self, h: Handle) -> (usize, usize) {
        let Some(p) = self.0.parent(h) else {
            return (1, 1);
        };
        {
            let mut cache = self.0.qcache.borrow_mut();
            cache.sync(self.0.version);
            if let Some(&(index, count)) = cache.child_positions.get(&h) {
                return (index as usize, count as usize);
            }
        }
        let mut children: smallvec::SmallVec<[Handle; 16]> = smallvec::SmallVec::new();
        self.0.for_each_child(p, |c| {
            if self.0.node_type(c) == NodeType::Element {
                children.push(c);
            }
        });
        let count = children.len();
        let mut target_index = 0;
        let mut cache = self.0.qcache.borrow_mut();
        for (i, &c) in children.iter().enumerate() {
            let idx = i + 1;
            if c == h {
                target_index = idx;
            }
            cache.child_positions.insert(c, (idx as u32, count as u32));
        }
        (target_index, count)
    }
    fn child_index(&self, h: Handle) -> usize {
        self.child_position(h).0
    }
    fn child_last_index(&self, h: Handle) -> usize {
        let (index, count) = self.child_position(h);
        count.saturating_sub(index) + 1
    }
    fn type_position(&self, h: Handle) -> (usize, usize) {
        let Some(p) = self.0.parent(h) else {
            return (1, 1);
        };
        {
            let mut cache = self.0.qcache.borrow_mut();
            cache.sync(self.0.version);
            if let Some(&(index, count)) = cache.type_positions.get(&h) {
                return (index as usize, count as usize);
            }
        }
        let mut children: smallvec::SmallVec<[Handle; 16]> = smallvec::SmallVec::new();
        self.0.for_each_child(p, |c| {
            if self.0.node_type(c) == NodeType::Element {
                children.push(c);
            }
        });
        // Group element children by element type in one pass and cache (index, count) for all.
        let mut groups: smallvec::SmallVec<[(Handle, smallvec::SmallVec<[Handle; 8]>); 4]> =
            smallvec::SmallVec::new();
        for &c in &children {
            if let Some((_, list)) = groups
                .iter_mut()
                .find(|(rep, _)| self.0.same_element_type(*rep, c))
            {
                list.push(c);
            } else {
                let mut list = smallvec::SmallVec::new();
                list.push(c);
                groups.push((c, list));
            }
        }
        let mut target = (0usize, 0usize);
        let mut cache = self.0.qcache.borrow_mut();
        for (_, list) in groups {
            let count = list.len();
            for (i, &c) in list.iter().enumerate() {
                let idx = i + 1;
                if c == h {
                    target = (idx, count);
                }
                cache.type_positions.insert(c, (idx as u32, count as u32));
            }
        }
        target
    }
    fn type_index(&self, h: Handle) -> usize {
        self.type_position(h).0
    }
    fn type_last_index(&self, h: Handle) -> usize {
        let (index, count) = self.type_position(h);
        count.saturating_sub(index) + 1
    }
    fn is_first_of_type(&self, h: Handle) -> bool {
        self.type_position(h).0 == 1
    }
    fn is_last_of_type(&self, h: Handle) -> bool {
        let (index, count) = self.type_position(h);
        index == count
    }
    fn same_type(&self, a: Handle, b: Handle) -> bool {
        self.0.same_element_type(a, b)
    }
    fn type_name(&self, h: Handle) -> Option<&str> {
        self.0.local_name_scalar(h)
    }
    // `:root` is the document element only: never the top of a fragment, a shadow tree,
    // template content or a detached subtree (Chrome; P5b, miaskiewicz/turbo-dom#18)
    fn is_root(&self, h: Handle) -> bool {
        self.0
            .parent(h)
            .is_some_and(|p| self.0.node_type(p) == NodeType::Document)
    }
    // :empty — no element child and no non-empty text child (Chrome). Comments,
    // processing instructions, empty text nodes and a <template>'s content
    // fragment don't count; whitespace-only text does.
    fn is_empty(&self, h: Handle) -> bool {
        let tree = self.0;
        let mut empty = true;
        tree.for_each_child(h, |c| {
            empty &= match tree.node_type(c) {
                NodeType::Element => false,
                NodeType::Text | NodeType::CDataSection => {
                    tree.node_value(c).is_none_or(|t| t.is_empty())
                }
                _ => true,
            };
        });
        empty
    }
    fn some_descendant(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        self.0.some_descendant(root, pred)
    }
    fn some_element_child(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        self.0.some_element_child(root, pred)
    }
    fn some_self_or_descendant(&self, root: Handle, pred: &mut dyn FnMut(Handle) -> bool) -> bool {
        self.0.some_self_or_descendant(root, pred)
    }
}

#[cfg(feature = "full-dom")]
impl Tree {
    /// Visit `h`'s children as selectors see them: a `<template>`'s content fragment (a
    /// fragment child in this tree) is a separate document fragment in the DOM — never a
    /// child, so `querySelectorAll`, `getElementById`, `getElementsByTagName` and `:has()`
    /// do not descend into it (Chrome; P5b, miaskiewicz/turbo-dom#18).
    pub(crate) fn for_each_light_child(&self, h: Handle, mut f: impl FnMut(Handle)) {
        self.for_each_child(h, |c| {
            if self.node_type(c) != NodeType::Fragment {
                f(c);
            }
        });
    }

    /// Element-only siblings of `h` (children of its parent that are elements).
    /// Returns `[h]` if `h` has no parent — as selectors.mjs `position` (a parentless element
    /// is its own only sibling).
    fn element_siblings(&self, h: Handle) -> Vec<Handle> {
        match self.parent(h) {
            Some(p) => {
                let mut out = Vec::new();
                self.for_each_child(p, |c| {
                    if self.node_type(c) == NodeType::Element {
                        out.push(c);
                    }
                });
                out
            }
            None => vec![h],
        }
    }

    /// A boolean form-state property: the live IDL override if a consumer set one, else
    /// the presence of the HTML attribute. Mirrors the JS `__x !== undefined ? __x :
    /// hasAttribute(x)` pattern shared by the form-state pseudo-classes.
    fn form_state(&self, h: Handle, prop: FormProp, attr: &str) -> bool {
        self.form_property(h, prop)
            .unwrap_or_else(|| self.has_attribute(h, attr))
    }

    pub(crate) fn is_html(&self, h: Handle) -> bool {
        self.namespace_uri(h) == Some(HTML_NS)
    }

    fn is_html_named(&self, h: Handle, names: &[&str]) -> bool {
        self.is_html(h) && self.local_name(h).is_some_and(|name| names.contains(&name))
    }

    /// `:link` / `:any-link`: an HTML `a`/`area` or an SVG `a` with an `href` (SVG also
    /// honours `xlink:href`), as in Chrome. Every link is unvisited.
    fn is_link(&self, h: Handle) -> bool {
        if self.is_html_named(h, &["a", "area"]) {
            return self.has_attribute(h, "href");
        }
        self.namespace_uri(h) == Some(nwsapi_has::engine_constants::SVG_NS)
            && self.local_name(h) == Some("a")
            && (self.get_attribute_ns_borrowed(h, None, "href").is_some()
                || self
                    .get_attribute_ns_borrowed(
                        h,
                        Some(nwsapi_has::engine_constants::XLINK_NS),
                        "href",
                    )
                    .is_some())
    }

    /// Whether an element is the HTML form default for `:default`.
    ///
    /// Checked checkboxes/radios and selected options derive this from their
    /// default-content attributes. For submit controls, the first submit/image
    /// input or submit button associated with a form is its default submitter.
    fn is_default(&self, h: Handle) -> bool {
        if !self.is_html(h) {
            return false;
        }
        match self.local_name(h) {
            Some("option") => return self.has_attribute(h, "selected"),
            Some("input") => {
                let kind = self.get_attribute(h, "type").unwrap_or("text");
                if matches!(kind.to_ascii_lowercase().as_str(), "checkbox" | "radio") {
                    return self.has_attribute(h, "checked");
                }
                if !matches!(kind.to_ascii_lowercase().as_str(), "submit" | "image") {
                    return false;
                }
            }
            Some("button") => {
                let kind = self.get_attribute(h, "type").unwrap_or("submit");
                if kind.eq_ignore_ascii_case("button") || kind.eq_ignore_ascii_case("reset") {
                    return false;
                }
            }
            _ => return false,
        }

        let Some(form) = self.form_owner(h) else {
            return false;
        };
        let mut default = None;
        self.some_descendant(self.root(), |candidate| {
            if !self.is_html(candidate) || self.form_owner(candidate) != Some(form) {
                return false;
            }
            let name = self.local_name(candidate);
            let kind = self.get_attribute(candidate, "type").unwrap_or_default();
            let submitter = match name {
                Some("input") => {
                    kind.eq_ignore_ascii_case("submit") || kind.eq_ignore_ascii_case("image")
                }
                Some("button") => {
                    !kind.eq_ignore_ascii_case("button") && !kind.eq_ignore_ascii_case("reset")
                }
                _ => false,
            };
            if submitter {
                default = Some(candidate);
                true
            } else {
                false
            }
        });
        default == Some(h)
    }

    fn form_owner(&self, control: Handle) -> Option<Handle> {
        if let Some(id) = self.get_attribute(control, "form") {
            return self
                .get_element_by_id(id)
                .filter(|&form| self.is_html_named(form, &["form"]));
        }
        let mut ancestor = self.parent(control);
        while let Some(node) = ancestor {
            if self.is_html_named(node, &["form"]) {
                return Some(node);
            }
            ancestor = self.parent(node);
        }
        None
    }

    /// HTML "actually disabled" for a form control: its own disabled state (live property
    /// or attribute), or a disabled `<fieldset>` ancestor unless the control sits inside
    /// that fieldset's first `<legend>` child.
    fn is_actually_disabled(&self, h: Handle) -> bool {
        if self.form_state(h, FormProp::Disabled, "disabled") {
            return true;
        }
        let mut child = h;
        let mut ancestor = self.parent(h);
        while let Some(a) = ancestor {
            if self.is_html_named(a, &["fieldset"])
                && self.form_state(a, FormProp::Disabled, "disabled")
            {
                let mut first_legend = None;
                self.for_each_child(a, |c| {
                    if first_legend.is_none() && self.is_html_named(c, &["legend"]) {
                        first_legend = Some(c);
                    }
                });
                if first_legend != Some(child) {
                    return true;
                }
            }
            child = a;
            ancestor = self.parent(a);
        }
        false
    }

    /// `:disabled` / `:enabled` (HTML "actually disabled", as Chrome 156 evaluates it):
    /// `None` for an element the pair does not apply to (anything but an HTML `button`,
    /// `input`, `select`, `textarea`, `fieldset`, `optgroup` or `option`), else whether it
    /// is disabled. A form control or fieldset is disabled by its own state or a disabled
    /// `<fieldset>` ancestor outside that fieldset's first `<legend>`; an `optgroup` by its
    /// own attribute; an `option` by its own state, a disabled parent `optgroup`, or a
    /// disabled owner `select`.
    fn disabled_state(&self, h: Handle) -> Option<bool> {
        if !self.is_html(h) {
            return None;
        }
        match self.local_name(h)? {
            "button" | "input" | "select" | "textarea" | "fieldset" => {
                Some(self.is_actually_disabled(h))
            }
            "optgroup" => Some(self.form_state(h, FormProp::Disabled, "disabled")),
            "option" => {
                if self.form_state(h, FormProp::Disabled, "disabled") {
                    return Some(true);
                }
                let mut parent = self.parent(h);
                if let Some(group) = parent.filter(|&p| self.is_html_named(p, &["optgroup"])) {
                    if self.form_state(group, FormProp::Disabled, "disabled") {
                        return Some(true);
                    }
                    parent = self.parent(group);
                }
                Some(
                    parent
                        .filter(|&p| self.is_html_named(p, &["select"]))
                        .is_some_and(|select| self.is_actually_disabled(select)),
                )
            }
            _ => None,
        }
    }

    /// Whether the HTML `required` attribute applies to this form control.
    fn is_required(&self, h: Handle) -> bool {
        if !self.is_html(h) {
            return false;
        }
        match self.local_name(h) {
            Some("select" | "textarea") => self.form_state(h, FormProp::Required, "required"),
            Some("input") => {
                let kind = self.get_attribute(h, "type").unwrap_or("text");
                ![
                    "hidden", "range", "color", "button", "submit", "reset", "image",
                ]
                .iter()
                .any(|excluded| kind.eq_ignore_ascii_case(excluded))
                    && self.form_state(h, FormProp::Required, "required")
            }
            _ => false,
        }
    }

    /// Is `h` an editing host or editable content? The nearest HTML ancestor-or-self with
    /// a valid `contenteditable` state decides (`""`/`true`/`plaintext-only` = editable,
    /// `false` = not); invalid values inherit.
    fn is_editable(&self, h: Handle) -> bool {
        let mut node = Some(h);
        while let Some(n) = node {
            if self.node_type(n) == NodeType::Element && self.is_html(n) {
                if let Some(value) = self.get_attribute(n, "contenteditable") {
                    if value.is_empty()
                        || value.eq_ignore_ascii_case("true")
                        || value.eq_ignore_ascii_case("plaintext-only")
                    {
                        return true;
                    }
                    if value.eq_ignore_ascii_case("false") {
                        return false;
                    }
                }
            }
            node = self.parent(n);
        }
        false
    }

    /// The HTML `:read-write` rule (for an HTML element): a mutable `input` whose type
    /// accepts `readonly`, a mutable `textarea`, or any other element that is editable.
    /// Mutable = not readonly (live property or attribute) and not actually disabled.
    fn read_write(&self, h: Handle) -> bool {
        match (self.is_html(h), self.local_name(h)) {
            (true, Some("input")) => {
                let readonly_applies = self.get_attribute(h, "type").is_none_or(|kind| {
                    READONLY_INPUT_TYPES
                        .iter()
                        .any(|t| kind.eq_ignore_ascii_case(t))
                        || !KNOWN_INPUT_TYPES
                            .iter()
                            .any(|t| kind.eq_ignore_ascii_case(t))
                });
                readonly_applies
                    && !self.form_state(h, FormProp::ReadOnly, "readonly")
                    && !self.is_actually_disabled(h)
            }
            (true, Some("textarea")) => {
                !self.form_state(h, FormProp::ReadOnly, "readonly") && !self.is_actually_disabled(h)
            }
            _ => self.is_editable(h),
        }
    }
}

#[cfg(feature = "full-dom")]
fn compound_classes_match(tree: &Tree, h: Handle, c: &Compound) -> bool {
    if c.classes.is_empty() {
        return true;
    }
    let Some(cv) = tree.get_attribute_ns_borrowed(h, None, "class") else {
        return false;
    };
    classes_match_value(tree, h, cv, c.classes.iter().map(String::as_str))
}

#[cfg(feature = "full-dom")]
fn compound_class_attr_match(tree: &Tree, h: Handle, compound: &Compound) -> bool {
    compound_classes_match(tree, h, compound)
        && compound
            .attrs
            .iter()
            .all(|attr| compound_attr_matches(tree, h, attr))
}

#[cfg(feature = "full-dom")]
fn class_matches_value(tree: &Tree, h: Handle, value: &str, class: &str) -> bool {
    classes_match_value(tree, h, value, std::iter::once(class))
}

#[cfg(feature = "full-dom")]
fn classes_match_value<'a>(
    tree: &Tree,
    h: Handle,
    value: &str,
    classes: impl Iterator<Item = &'a str> + Clone,
) -> bool {
    let quirks =
        tree.compat_mode() == "BackCompat" && tree.host_document != Some(HostDocumentKind::Xml);
    if quirks {
        if tree.attribute_is_scalar(h, "class") {
            return classes.into_iter().all(|cls| {
                !cls.is_empty()
                    && value
                        .split([' ', '\t', '\n', '\r', '\x0c'])
                        .any(|token| token.eq_ignore_ascii_case(cls))
            });
        }
        return tree
            .get_attribute_ns_utf16(h, None, "class")
            .is_some_and(|units| {
                classes.into_iter().all(|cls| {
                    let wanted: Vec<u16> = cls.encode_utf16().collect();
                    has_class_units_quirks(&units, &wanted)
                })
            });
    }
    if !classes
        .clone()
        .all(|cls| !cls.is_empty() && (value == cls || has_class(value, cls)))
    {
        return false;
    }
    tree.attribute_is_scalar(h, "class")
        || tree
            .get_attribute_ns_utf16(h, None, "class")
            .is_some_and(|units| {
                classes.into_iter().all(|cls| {
                    units::has_class_units(&units, &cls.encode_utf16().collect::<Vec<_>>())
                })
            })
}

fn has_class_units_quirks(value: &[u16], wanted: &[u16]) -> bool {
    if wanted.is_empty() {
        return false;
    }
    let whitespace = |unit: u16| matches!(unit, 9 | 10 | 12 | 13 | 32);
    value.split(|unit| whitespace(*unit)).any(|token| {
        token.len() == wanted.len()
            && token.iter().zip(wanted).all(|(left, right)| {
                let fold = |unit: u16| {
                    if (u16::from(b'A')..=u16::from(b'Z')).contains(&unit) {
                        unit + u16::from(b'a' - b'A')
                    } else {
                        unit
                    }
                };
                fold(*left) == fold(*right)
            })
    })
}

#[cfg(feature = "full-dom")]
fn compound_attr_matches(tree: &Tree, h: Handle, a: &Attr) -> bool {
    let html = tree.host_document != Some(HostDocumentKind::Xml) && tree.is_html(h);
    let name = if html {
        a.html_name.as_deref().unwrap_or(&a.name)
    } else {
        &a.name
    };
    if let (Some(document), AttrMatch::Units(m)) = (tree.host_document, &a.m) {
        let xml = document == HostDocumentKind::Xml;
        let host_html = document == HostDocumentKind::Html && html;
        match a.namespace {
            AttributeNamespace::Any => {
                let wanted = if xml {
                    a.name.clone()
                } else {
                    a.name.to_ascii_lowercase()
                };
                return tree.attributes_units(h).iter().any(|attribute| {
                    let local = String::from_utf16_lossy(&attribute.local_name);
                    let matches_name = if xml {
                        local == wanted
                    } else {
                        local.eq_ignore_ascii_case(&wanted)
                    };
                    matches_name
                        && m.matches_case(
                            &attribute.value,
                            !xml && html && units::v3_default_insensitive(&wanted),
                        )
                });
            }
            AttributeNamespace::Default if !xml => {
                return tree.get_attribute_utf16(h, name).map_or_else(
                    || {
                        host_html
                            && m.matches_missing_html(html && units::v3_default_insensitive(name))
                    },
                    |value| m.matches_case(&value, html && units::v3_default_insensitive(name)),
                );
            }
            _ => {}
        }
    }
    if a.namespace == AttributeNamespace::Any {
        let AttrMatch::Units(m) = &a.m else {
            unreachable!("namespaced attribute selectors are unit records")
        };
        if m.has_bound_operator() {
            let name: Vec<_> = name.encode_utf16().collect();
            return tree
                .attributes_units(h)
                .into_iter()
                .any(|attr| attr.local_name == name && m.matches(&attr.value));
        }
        return tree.local_attributes(h).any(|(local, value)| {
            local == name && m.matches(&value.encode_utf16().collect::<Vec<_>>())
        });
    }
    match &a.m {
        AttrMatch::Units(m) => tree
            .get_attribute_ns_utf16(h, None, name)
            .is_some_and(|got| {
                m.matches_case(
                    &got,
                    tree.host_document.is_some() && html && units::v3_default_insensitive(name),
                )
            }),
        _ => match tree.get_attribute_ns_borrowed(h, None, name) {
            Some(got) => {
                a.m.matches(got)
                    && (tree.attribute_is_scalar(h, name)
                        || tree
                            .get_attribute_ns_utf16(h, None, name)
                            .is_some_and(|got| UnitAttrMatch::scalar(&a.m).matches(&got)))
            }
            _ => false,
        },
    }
}

#[cfg(feature = "full-dom")]
fn matches_compound(nav: &dyn Navigator, h: Handle, c: &Compound) -> bool {
    matches_compound_fields::<true, true, false>(nav, h, c)
}

#[cfg(feature = "full-dom")]
fn matches_element_compound(nav: &dyn Navigator, h: Handle, c: &Compound) -> bool {
    matches_compound_fields::<false, true, false>(nav, h, c)
}

#[cfg(feature = "full-dom")]
fn matches_compound_fields<
    const CHECK_ELEMENT: bool,
    const CHECK_CLASSES: bool,
    const IS_HOST: bool,
>(
    nav: &dyn Navigator,
    h: Handle,
    c: &Compound,
) -> bool {
    let tree = nav.tree();
    if CHECK_ELEMENT && tree.node_type(h) != NodeType::Element {
        return false;
    }
    match c.namespace {
        TypeNamespace::Default | TypeNamespace::Any => {}
        TypeNamespace::Null if tree.namespace_uri(h).is_none() => {}
        TypeNamespace::Null | TypeNamespace::Invalid => return false,
    }
    if let Some(tag) = &c.tag {
        if !nav.type_name(h).is_some_and(|name| {
            name == tag.as_str()
                || (tree.host_document != Some(HostDocumentKind::Xml)
                    && name.eq_ignore_ascii_case(tag))
        }) {
            return false;
        }
    }
    if c.id.as_ref().is_some_and(|id| {
        tree.get_attribute_ns_borrowed(h, None, "id") != Some(id.as_str())
            || !tree.attribute_is_scalar(h, "id")
    }) {
        return false;
    }
    if CHECK_CLASSES && !compound_classes_match(tree, h, c) {
        return false;
    }
    if c.attrs.iter().any(|a| !compound_attr_matches(tree, h, a)) {
        return false;
    }
    c.pseudos.iter().all(|pseudo| {
        if IS_HOST {
            matches_host_pseudo(nav, h, pseudo)
        } else {
            matches_pseudo(nav, h, pseudo)
        }
    })
}

#[cfg(feature = "full-dom")]
fn matches_host_pseudo(nav: &dyn Navigator, host: Handle, pseudo: &Pseudo) -> bool {
    let Pseudo::Host {
        selectors,
        contextual,
    } = pseudo
    else {
        return matches_pseudo(nav, host, pseudo);
    };
    if nav.tree().shadow_root(host).is_none()
        || nav
            .shadow_scope()
            .is_some_and(|scope| nav.tree().shadow_host(scope) != Some(host))
    {
        return false;
    }
    let Some(selectors) = selectors else {
        return true;
    };
    let mut candidate = Some(host);
    while let Some(element) = candidate {
        if selectors
            .iter()
            .any(|selector| matches_complex(nav, element, selector))
        {
            return true;
        }
        if !contextual {
            break;
        }
        candidate = if element == host {
            nav.tree().parent(host)
        } else {
            nav.tree()
                .parent(element)
                .or_else(|| nav.tree().shadow_host(element))
        };
        while candidate.is_some_and(|ancestor| nav.tree().node_type(ancestor) != NodeType::Element)
        {
            candidate = candidate.and_then(|ancestor| {
                nav.tree()
                    .parent(ancestor)
                    .or_else(|| nav.tree().shadow_host(ancestor))
            });
        }
    }
    false
}

#[cfg(feature = "full-dom")]
fn matches_pseudo(nav: &dyn Navigator, h: Handle, p: &Pseudo) -> bool {
    let tree = nav.tree();
    match p {
        Pseudo::Unknown(unknown)
            if matches!(
                unknown.name.to_ascii_lowercase().as_str(),
                "current" | "active-view-transition-type"
            ) =>
        {
            let selector = format!(
                ":{}({})",
                unknown.name.to_ascii_lowercase(),
                unknown.arg.as_deref().unwrap_or("")
            );
            tree.host_functional_state(h, &selector)
        }
        Pseudo::State(value) => tree.has_custom_state_utf16(h, value),
        Pseudo::Heading(levels) => {
            matches!(
                tree.local_name_scalar(h).map(str::as_bytes),
                Some([b'h', digit @ b'1'..=b'6']) if levels & (1 << (*digit - b'1')) != 0
            ) && tree.is_html(h)
        }
        Pseudo::FirstChild => nav.previous_element_sibling(h).is_none(),
        Pseudo::LastChild => nav.next_element_sibling(h).is_none(),
        Pseudo::OnlyChild => {
            nav.previous_element_sibling(h).is_none() && nav.next_element_sibling(h).is_none()
        }
        Pseudo::FirstOfType => nav.is_first_of_type(h),
        Pseudo::LastOfType => nav.is_last_of_type(h),
        Pseudo::OnlyOfType => nav.is_first_of_type(h) && nav.is_last_of_type(h),
        Pseudo::NthChild(a, b) => nth_match(*a, *b, nav.child_index(h) as i64),
        Pseudo::NthLastChild(a, b) => nth_match(*a, *b, nav.child_last_index(h) as i64),
        Pseudo::NthChildOf(a, b, of) | Pseudo::NthLastChildOf(a, b, of) => {
            let matches_of = |c: Handle| of.iter().any(|cx| matches_complex(nav, c, cx));
            if !matches_of(h) {
                return false;
            }
            let sibs: Vec<Handle> = nav
                .element_siblings(h)
                .into_iter()
                .filter(|&c| c == h || matches_of(c))
                .collect();
            let last = matches!(p, Pseudo::NthLastChildOf(..));
            sibs.iter().position(|&c| c == h).is_some_and(|idx| {
                let index = if last {
                    sibs.len() as i64 - idx as i64
                } else {
                    idx as i64 + 1
                };
                nth_match(*a, *b, index)
            })
        }
        Pseudo::NthOfType(a, b) => nth_match(*a, *b, nav.type_index(h) as i64),
        Pseudo::NthLastOfType(a, b) => nth_match(*a, *b, nav.type_last_index(h) as i64),
        Pseudo::Empty => nav.is_empty(h),
        Pseudo::Root => nav.is_root(h),
        Pseudo::Scope => nav.is_scope(h),
        // Form-state. Mirrors selectors.mjs: read the live IDL property first (what a
        // consumer / React sets via set_form_property, the analogue of `el.checked`),
        // falling back to the HTML attribute when no live override is set.
        Pseudo::Checked => {
            if tree.local_name(h) == Some("option") {
                tree.form_state(h, FormProp::Selected, "selected")
            } else {
                tree.local_name(h) == Some("input")
                    && tree.get_attribute(h, "type").is_some_and(|kind| {
                        kind.eq_ignore_ascii_case("checkbox") || kind.eq_ignore_ascii_case("radio")
                    })
                    && tree.form_state(h, FormProp::Checked, "checked")
            }
        }
        Pseudo::Disabled => tree.disabled_state(h) == Some(true),
        Pseudo::Enabled => tree.disabled_state(h) == Some(false),
        Pseudo::Required => tree.is_required(h),
        Pseudo::Optional => {
            tree.is_html(h)
                && matches!(
                    tree.local_name(h),
                    Some("button" | "input" | "select" | "textarea")
                )
                && !tree.is_required(h)
        }
        // Read-only is the complement of the editable state for every element,
        // including foreign-namespace elements such as SVG. Read-write itself
        // is limited to editable HTML controls and contenteditable subtrees.
        Pseudo::ReadOnly => !tree.read_write(h),
        Pseudo::ReadWrite => tree.read_write(h),
        Pseudo::Selected => tree.form_state(h, FormProp::Selected, "selected"),
        Pseudo::Link => tree.is_link(h),
        Pseudo::Host { .. } => nav
            .shadow_scope()
            .and_then(|scope| tree.shadow_host(scope))
            .is_some_and(|host| matches_host_pseudo(nav, host, p)),
        Pseudo::Unknown(_) | Pseudo::JqueryPosition(_) => false,
        // selector-list pseudos: each Complex is anchored at `h` (matches_chain_element
        // tests the rightmost compound against `h`—already verified Element—and walks left).
        Pseudo::Is(list)
        | Pseudo::Matches(list)
        | Pseudo::Where(list)
        | Pseudo::WebkitAny(list) => list
            .iter()
            .any(|cx| matches_chain_element(nav, h, cx, cx.rest.len(), None)),
        Pseudo::Not(list) => !list
            .iter()
            .any(|cx| matches_chain_element(nav, h, cx, cx.rest.len(), None)),
        // relational: SOME relative selector finds a matching element reachable
        // from `h` per its leading combinator, scoped to `h`'s subtree.
        Pseudo::Has(list) => list.iter().any(|rel| has_match(nav, h, rel)),
        Pseudo::Defined => cascade::is_defined(tree, h),
        Pseudo::Open(open) => {
            matches!(tree.local_name_scalar(h), Some("details" | "dialog"))
                && tree.is_html(h)
                && tree.has_attribute(h, "open") == *open
                || if *open {
                    tree.selector_state(h, SelectorState::Open)
                } else {
                    tree.selector_state(h, SelectorState::Closed)
                }
        }
        Pseudo::HostState(SelectorState::Modal) => {
            tree.selector_state(h, SelectorState::Modal) || tree.is_fullscreen(h)
        }
        Pseudo::HostState(SelectorState::PopoverOpen) => {
            tree.has_attribute(h, "popover") && tree.selector_state(h, SelectorState::PopoverOpen)
        }
        Pseudo::HostState(SelectorState::Visited) => {
            tree.is_link(h) && tree.selector_state(h, SelectorState::Visited)
        }
        Pseudo::HostState(SelectorState::Default) => {
            tree.is_default(h) || tree.selector_state(h, SelectorState::Default)
        }
        Pseudo::HostState(state) => tree.selector_state(h, *state),
        Pseudo::HasSlotted(selector, source) => {
            let host_match = if let Some(source) = source {
                tree.host_slotted_selector(h, source)
            } else {
                tree.selector_state(h, SelectorState::HostHasSlotted)
            };
            host_match || slot::matches(tree, h, selector.as_deref())
        }
        Pseudo::Fullscreen => {
            tree.is_fullscreen(h) || tree.selector_state(h, SelectorState::Fullscreen)
        }
        Pseudo::Lang(ranges) => language::matches(tree, h, ranges),
        Pseudo::Dir(rtl) => rtl.is_some_and(|rtl| {
            let host_rtl = tree.selector_state(h, SelectorState::HostDirectionRtl);
            let host_ltr = tree.selector_state(h, SelectorState::HostDirectionLtr);
            if host_rtl || host_ltr {
                host_rtl == rtl
            } else {
                cascade::is_rtl(tree, h) == rtl
            }
        }),
        Pseudo::Jquery(test) => test.matches(tree, h),
        Pseudo::Extension(predicate, arg) => predicate.matches(tree, h, arg.as_deref()),
    }
}

/// The compound at position `k` in the chain: `k==0` is the head (`first`),
/// `k>0` is `rest[k-1].1`. (`rest` entry `i` pairs the combinator on its left
/// with the compound at chain position `i+1`.)
fn compound_at(cx: &Complex, k: usize) -> &Compound {
    if k == 0 {
        &cx.first
    } else {
        &cx.rest[k - 1].1
    }
}

/// Does `h` match the full complex selector, anchored at its rightmost compound?
/// Recursive with backtracking: a descendant combinator tries EVERY matching
/// ancestor, not just the nearest, so a mixed chain such as `.a > .b .c` — where
/// the `.b` that is a direct child of `.a` is *farther* from `.c` than another
/// `.b` — is matched correctly. A greedy nearest-ancestor walk would miss it.
#[cfg(feature = "full-dom")]
fn matches_complex(nav: &dyn Navigator, h: Handle, cx: &Complex) -> bool {
    matches_chain(nav, h, cx, cx.rest.len(), None)
}

/// Match the chain prefix ending at position `k` against element `h`. The
/// combinator in `rest[k-1]` connects position `k` to position `k-1`
/// (see `parse_complex`); position 0 (the head) has no combinator.
///
/// `scope` supports `:has()`: when `Some((comb, el))`, the LEFTMOST compound must,
/// in addition to matching, relate to the scope element `el` by `comb` — so a
/// relative selector's head is anchored to the `:has()` subject. `None` (plain
/// matching) means the leftmost compound stands alone.
#[cfg(feature = "full-dom")]
fn matches_ancestor_chain(
    nav: &dyn Navigator,
    h: Handle,
    cx: &Complex,
    k: usize,
    scope: Option<&(Combinator, Handle)>,
) -> bool {
    let ancestor = nav.parent(h);
    let key = AncestorMemoKey {
        tree: std::ptr::from_ref(nav.tree()) as usize,
        node: ancestor.unwrap_or(h).raw(),
        selector: std::ptr::from_ref(cx) as usize,
        chain_index: k,
        scope: scope.map(|(combinator, node)| (node.raw(), combinator.memo_tag())),
        shadow_scope: nav.shadow_scope().map(Handle::raw),
    };
    if let Some(result) = ancestor_memo_lookup(key) {
        return result;
    }
    if k >= 2 && nav.shadow_scope().is_none() {
        let required = required_ancestor_bloom(cx, k);
        if required != 0
            && ancestor.is_some_and(|a| {
                inclusive_ancestor_bloom(nav, a).is_some_and(|bloom| bloom & required != required)
            })
        {
            ancestor_memo_store(key, false);
            return false;
        }
    }
    let tree = nav.tree();
    let mut anc = ancestor;
    while let Some(a) = anc {
        match tree.node_type(a) {
            NodeType::Element => {
                if matches_chain_element(nav, a, cx, k, scope) {
                    ancestor_memo_store(key, true);
                    return true;
                }
            }
            NodeType::Fragment => {
                if tree
                    .shadow_host(a)
                    .is_some_and(|host| matches_shadow_host_chain(nav, host, cx, k, scope))
                {
                    ancestor_memo_store(key, true);
                    return true;
                }
            }
            NodeType::Document => break,
            _ => {}
        }
        anc = nav.parent(a);
    }
    ancestor_memo_store(key, false);
    false
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
struct AncestorMemoKey {
    tree: usize,
    node: u32,
    selector: usize,
    chain_index: usize,
    scope: Option<(u32, u32)>,
    shadow_scope: Option<u32>,
}

thread_local! {
    static ANCESTOR_MEMO: std::cell::RefCell<Vec<AncestorMemo>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

#[derive(Default)]
struct AncestorMemo {
    chains: rustc_hash::FxHashMap<AncestorMemoKey, bool>,
    blooms: rustc_hash::FxHashMap<(usize, u32), u64>,
    last: Option<(AncestorMemoKey, bool)>,
}

struct AncestorMemoScope;

impl AncestorMemoScope {
    fn new() -> Self {
        ANCESTOR_MEMO.with_borrow_mut(|stack| stack.push(AncestorMemo::default()));
        Self
    }
}

impl Drop for AncestorMemoScope {
    fn drop(&mut self) {
        ANCESTOR_MEMO.with_borrow_mut(|stack| {
            stack.pop();
        });
    }
}

#[cfg(feature = "full-dom")]
fn ancestor_memo_lookup(key: AncestorMemoKey) -> Option<bool> {
    ANCESTOR_MEMO.with_borrow_mut(|stack| {
        let memo = stack.last_mut()?;
        if let Some((last_key, last_val)) = memo.last {
            if last_key == key {
                return Some(last_val);
            }
        }
        let val = memo.chains.get(&key).copied()?;
        memo.last = Some((key, val));
        Some(val)
    })
}

#[cfg(feature = "full-dom")]
fn ancestor_memo_store(key: AncestorMemoKey, value: bool) {
    ANCESTOR_MEMO.with_borrow_mut(|stack| {
        if let Some(memo) = stack.last_mut() {
            memo.last = Some((key, value));
            if memo.chains.len() < 100_000 {
                memo.chains.insert(key, value);
            }
        }
    });
}

#[cfg(feature = "full-dom")]
fn ancestor_bloom_lookup(key: (usize, u32)) -> Option<u64> {
    ANCESTOR_MEMO.with_borrow(|stack| stack.last().and_then(|memo| memo.blooms.get(&key).copied()))
}

#[cfg(feature = "full-dom")]
fn ancestor_bloom_store(key: (usize, u32), value: u64) {
    ANCESTOR_MEMO.with_borrow_mut(|stack| {
        if let Some(memo) = stack.last_mut().filter(|m| m.blooms.len() < 100_000) {
            memo.blooms.insert(key, value);
        }
    });
}

#[cfg(feature = "full-dom")]
fn bloom_bits(kind: u8, value: &str) -> u64 {
    let mut hash: u64 = nwsapi_has::engine_constants::FNV1A_64_OFFSET ^ u64::from(kind);
    hash = hash.wrapping_mul(nwsapi_has::engine_constants::FNV1A_64_PRIME);
    for &b in value.as_bytes() {
        hash ^= u64::from(b.to_ascii_lowercase());
        hash = hash.wrapping_mul(nwsapi_has::engine_constants::FNV1A_64_PRIME);
    }
    (1_u64 << (hash & 63)) | (1_u64 << ((hash >> 17) & 63))
}

#[cfg(feature = "full-dom")]
fn add_element_bloom(tree: &Tree, node: Handle, bloom: &mut u64) {
    if let Some(tag) = tree.local_name(node) {
        *bloom |= bloom_bits(1, tag);
    }
    if let Some(id) = tree
        .get_attribute_ns_borrowed(node, None, "id")
        .filter(|_| tree.attribute_is_scalar(node, "id"))
    {
        *bloom |= bloom_bits(2, id);
    }
    if tree.has_attribute(node, "class") && !tree.attribute_is_scalar(node, "class") {
        // Lossless UTF-16 classes may not round-trip through the scalar view.
        *bloom = u64::MAX;
    } else if let Some(classes) = tree.get_attribute_ns_borrowed(node, None, "class") {
        for class in classes.split([' ', '\t', '\n', '\r', '\x0c']) {
            if !class.is_empty() {
                *bloom |= bloom_bits(3, class);
            }
        }
    }
}

#[cfg(feature = "full-dom")]
fn inclusive_ancestor_bloom(nav: &dyn Navigator, start: Handle) -> Option<u64> {
    let tree_key = std::ptr::from_ref(nav.tree()) as usize;
    let mut path = Vec::new();
    let mut node = Some(start);
    let mut bloom = 0;
    while let Some(current) = node {
        if let Some(cached) = ancestor_bloom_lookup((tree_key, current.raw())) {
            bloom = cached;
            break;
        }
        match nav.tree().node_type(current) {
            NodeType::Document => break,
            // A shadow boundary needs host-specific ancestry rules. Skip the filter
            // for this chain rather than risk excluding a valid shadow match.
            NodeType::Fragment => return None,
            NodeType::Element => path.push(current),
            _ => {}
        }
        node = nav.parent(current);
    }
    for current in path.into_iter().rev() {
        add_element_bloom(nav.tree(), current, &mut bloom);
        ancestor_bloom_store((tree_key, current.raw()), bloom);
    }
    Some(bloom)
}

#[cfg(feature = "full-dom")]
fn required_ancestor_bloom(selector: &Complex, k: usize) -> u64 {
    let mut required = 0;
    for index in 0..=k {
        let compound = compound_at(selector, index);
        if let Some(tag) = compound.tag.as_deref().filter(|tag| *tag != "*") {
            required |= bloom_bits(1, tag);
        }
        if let Some(id) = compound.id.as_deref() {
            required |= bloom_bits(2, id);
        }
        for class in &compound.classes {
            required |= bloom_bits(3, class);
        }
    }
    required
}

#[cfg(feature = "full-dom")]
fn matches_sibling_chain(
    nav: &dyn Navigator,
    h: Handle,
    cx: &Complex,
    k: usize,
    scope: Option<&(Combinator, Handle)>,
) -> bool {
    let mut prev = nav.previous_element_sibling(h);
    while let Some(p) = prev {
        if matches_chain_element(nav, p, cx, k, scope) {
            return true;
        }
        prev = nav.previous_element_sibling(p);
    }
    false
}

#[cfg(feature = "full-dom")]
fn matches_chain(
    nav: &dyn Navigator,
    h: Handle,
    cx: &Complex,
    k: usize,
    scope: Option<&(Combinator, Handle)>,
) -> bool {
    if !matches_compound(nav, h, compound_at(cx, k)) {
        return false;
    }
    continue_chain(nav, h, cx, k, scope)
}

#[cfg(feature = "full-dom")]
fn matches_chain_element(
    nav: &dyn Navigator,
    h: Handle,
    cx: &Complex,
    k: usize,
    scope: Option<&(Combinator, Handle)>,
) -> bool {
    if !matches_element_compound(nav, h, compound_at(cx, k)) {
        return false;
    }
    continue_chain(nav, h, cx, k, scope)
}

#[cfg(feature = "full-dom")]
fn nearest_table(nav: &dyn Navigator, mut node: Handle) -> Option<Handle> {
    loop {
        if nav
            .tree()
            .local_name(node)
            .is_some_and(|name| name.eq_ignore_ascii_case("table"))
        {
            return Some(node);
        }
        node = nav.parent(node)?;
    }
}

#[cfg(feature = "full-dom")]
fn span_value(tree: &Tree, node: Handle, attribute: &str) -> usize {
    tree.get_attribute(node, attribute)
        .and_then(|value| trim_css(value).parse::<usize>().ok())
        .filter(|&span| span > 0)
        .unwrap_or(1)
        .min(1000)
}

#[cfg(feature = "full-dom")]
fn table_rows(tree: &Tree, table: Handle) -> Vec<Handle> {
    fn visit(tree: &Tree, node: Handle, rows: &mut Vec<Handle>) {
        for child in tree.children(node) {
            let Some(name) = tree.local_name(child) else {
                continue;
            };
            if name.eq_ignore_ascii_case("table") {
                continue;
            }
            if name.eq_ignore_ascii_case("tr") {
                rows.push(child);
            } else {
                visit(tree, child, rows);
            }
        }
    }
    let mut rows = Vec::new();
    visit(tree, table, &mut rows);
    rows
}

#[cfg(feature = "full-dom")]
fn cell_column_range(tree: &Tree, table: Handle, target: Handle) -> Option<(usize, usize)> {
    let mut occupied_until = Vec::<usize>::new();
    for (row_index, row) in table_rows(tree, table).into_iter().enumerate() {
        let mut cursor = 0usize;
        for cell in tree.children(row).into_iter().filter(|&child| {
            tree.local_name(child).is_some_and(|name| {
                name.eq_ignore_ascii_case("td") || name.eq_ignore_ascii_case("th")
            })
        }) {
            let span = span_value(tree, cell, "colspan");
            loop {
                if occupied_until.len() < cursor + span {
                    occupied_until.resize(cursor + span, 0);
                }
                if (cursor..cursor + span).all(|column| occupied_until[column] <= row_index) {
                    break;
                }
                cursor += 1;
            }
            let range = (cursor, cursor + span);
            let row_span = span_value(tree, cell, "rowspan");
            for occupied in &mut occupied_until[range.0..range.1] {
                *occupied = row_index.saturating_add(row_span);
            }
            if cell == target {
                return Some(range);
            }
            cursor = range.1;
        }
    }
    None
}

#[cfg(feature = "full-dom")]
fn column_element_range(tree: &Tree, table: Handle, target: Handle) -> Option<(usize, usize)> {
    let mut offset = 0usize;
    for group in tree.children(table).into_iter().filter(|&child| {
        tree.local_name(child)
            .is_some_and(|name| name.eq_ignore_ascii_case("colgroup"))
    }) {
        let columns: Vec<_> = tree
            .children(group)
            .into_iter()
            .filter(|&child| {
                tree.local_name(child)
                    .is_some_and(|name| name.eq_ignore_ascii_case("col"))
            })
            .collect();
        let group_start = offset;
        if columns.is_empty() {
            offset = offset.saturating_add(span_value(tree, group, "span"));
        } else {
            for column in columns {
                let end = offset.saturating_add(span_value(tree, column, "span"));
                if column == target {
                    return Some((offset, end));
                }
                offset = end;
            }
        }
        if group == target {
            return Some((group_start, offset));
        }
    }
    None
}

#[cfg(feature = "full-dom")]
fn same_table_column(tree: &Tree, left: Handle, right: Handle) -> bool {
    fn table_for(tree: &Tree, mut node: Handle) -> Option<Handle> {
        loop {
            if tree
                .local_name(node)
                .is_some_and(|name| name.eq_ignore_ascii_case("table"))
            {
                return Some(node);
            }
            node = tree.parent(node)?;
        }
    }
    let Some(table) = table_for(tree, left) else {
        return false;
    };
    if table_for(tree, right) != Some(table) {
        return false;
    }
    let range = |node| match tree
        .local_name(node)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("td" | "th") => cell_column_range(tree, table, node),
        Some("col" | "colgroup") => column_element_range(tree, table, node),
        _ => None,
    };
    let (Some((left_start, left_end)), Some((right_start, right_end))) =
        (range(left), range(right))
    else {
        return false;
    };
    left_start < right_end && right_start < left_end
}

#[inline]
#[cfg(feature = "full-dom")]
fn continue_chain(
    nav: &dyn Navigator,
    h: Handle,
    cx: &Complex,
    k: usize,
    scope: Option<&(Combinator, Handle)>,
) -> bool {
    if k == 0 {
        return match scope {
            None => true,
            Some((comb, el)) => relates_to_scope(nav, h, comb.clone(), *el),
        };
    }
    match &cx.rest[k - 1].0 {
        Combinator::Child => {
            nav.parent(h)
                .is_some_and(|parent| match nav.tree().node_type(parent) {
                    NodeType::Element => matches_chain_element(nav, parent, cx, k - 1, scope),
                    NodeType::Fragment => nav
                        .tree()
                        .shadow_host(parent)
                        .is_some_and(|host| matches_shadow_host_chain(nav, host, cx, k - 1, scope)),
                    _ => false,
                })
        }
        Combinator::Descendant => matches_ancestor_chain(nav, h, cx, k - 1, scope),
        Combinator::Adjacent => nav
            .previous_element_sibling(h)
            .is_some_and(|prev| matches_chain_element(nav, prev, cx, k - 1, scope)),
        Combinator::GeneralSibling => matches_sibling_chain(nav, h, cx, k - 1, scope),
        Combinator::Column => {
            // v3 accepts this relationship in a host query but never matches it.
            if nav.tree().host_document.is_some() {
                return false;
            }
            let Some(table) = nearest_table(nav, h) else {
                return false;
            };
            let result = nav.some_self_or_descendant(table, &mut |candidate| {
                candidate != h
                    && same_table_column(nav.tree(), candidate, h)
                    && matches_chain(nav, candidate, cx, k - 1, scope)
            });
            result
        }
        Combinator::Custom(_, resolver) => resolver.as_ref().is_some_and(|resolve| {
            let tree = nav.tree();
            resolve.visit(tree, h, &mut |left| {
                tree.is_live(left) && matches_chain(nav, left, cx, k - 1, scope)
            })
        }),
    }
}

#[cfg(feature = "full-dom")]
fn matches_shadow_host_chain(
    nav: &dyn Navigator,
    host: Handle,
    selector: &Complex,
    k: usize,
    scope: Option<&(Combinator, Handle)>,
) -> bool {
    let compound = compound_at(selector, k);
    let result = compound
        .pseudos
        .iter()
        .any(|pseudo| matches!(pseudo, Pseudo::Host { .. }))
        && matches_compound_fields::<true, true, true>(nav, host, compound)
        && continue_chain(nav, host, selector, k, scope);
    result
}

/// Does `node` stand in relation `comb` to the `:has()` scope element `el`? This
/// anchors the HEAD (leftmost) compound of a relative selector to the subject:
/// `> .a` ⇒ the `.a` head is a direct child, `.a .b` ⇒ the `.a` head is a
/// descendant, etc. The leading combinator constrains the head — NOT the whole
/// complex (anchoring the entire complex at a child/sibling candidate was the bug).
#[cfg(feature = "full-dom")]
fn relates_to_scope(nav: &dyn Navigator, node: Handle, comb: Combinator, el: Handle) -> bool {
    match comb {
        Combinator::Child => nav.parent(node) == Some(el),
        Combinator::Custom(_, resolver) => resolver
            .as_ref()
            .is_some_and(|resolve| resolve.visit(nav.tree(), node, &mut |left| left == el)),
        Combinator::Adjacent => nav.previous_element_sibling(node) == Some(el),
        Combinator::GeneralSibling => {
            let mut prev = nav.previous_element_sibling(node);
            while let Some(s) = prev {
                if s == el {
                    return true;
                }
                prev = nav.previous_element_sibling(s);
            }
            false
        }
        Combinator::Column => {
            nav.tree().host_document.is_none() && same_table_column(nav.tree(), node, el)
        }
        // Descendant: `el` is a proper ancestor of `node`.
        Combinator::Descendant => {
            let mut anc = nav.parent(node);
            while let Some(a) = anc {
                if a == el {
                    return true;
                }
                anc = nav.parent(a);
            }
            false
        }
    }
}

/// `:has()` existence search. The relative complex must match some target element
/// (its rightmost compound) reachable from the subject `h`, with its HEAD compound
/// related to `h` by the leading combinator (enforced at `k == 0` via
/// `relates_to_scope`). Candidate targets: descendants of `h` for `>`/descendant
/// heads (the head, and thus the whole match, lives in `h`'s subtree); a
/// following-sibling subtree for `+`/`~` heads. Mirrors the JS `hasMatch`.
#[cfg(feature = "full-dom")]
fn has_match(nav: &dyn Navigator, h: Handle, rel: &RelativeSelector) -> bool {
    let scope = (rel.combinator.clone(), h);
    let k = rel.complex.rest.len();
    if k == 0 && matches!(rel.combinator, Combinator::Child) {
        return nav.some_element_child(h, &mut |child| {
            matches_compound(nav, child, &rel.complex.first)
        });
    }
    let mut target = |x: Handle| matches_chain(nav, x, &rel.complex, k, Some(&scope));
    if matches!(rel.combinator, Combinator::Custom(..) | Combinator::Column)
        || rel
            .complex
            .rest
            .iter()
            .any(|(comb, _)| matches!(comb, Combinator::Custom(..) | Combinator::Column))
    {
        // An extension may cross the normal descendant or sibling search boundary.
        let tree = nav.tree();
        let mut root = h;
        while let Some(parent) = tree.parent(root) {
            root = parent;
        }
        return nav.some_self_or_descendant(root, &mut target);
    }
    match rel.combinator.clone() {
        Combinator::Custom(..) | Combinator::Column => {
            unreachable!("non-local relationships search the whole tree")
        }
        Combinator::Adjacent => match nav.next_element_sibling(h) {
            Some(sib) => nav.some_self_or_descendant(sib, &mut target),
            None => false,
        },
        Combinator::GeneralSibling => {
            let mut sib = nav.next_element_sibling(h);
            while let Some(s) = sib {
                if nav.some_self_or_descendant(s, &mut target) {
                    return true;
                }
                sib = nav.next_element_sibling(s);
            }
            false
        }
        // Child / Descendant leading combinator: the head (hence every match) is
        // within `h`'s subtree, so any descendant can be the target endpoint.
        Combinator::Child | Combinator::Descendant => nav.some_descendant(h, &mut target),
    }
}

// Only a single class anchor and a single class witness are eligible.
fn class_has_parts(
    selectors: &[Complex],
) -> Option<(&Compound, &Compound, nwsapi_has::Relationship, u8, bool)> {
    use nwsapi_has::Relationship;

    let [selector] = selectors else {
        return None;
    };
    let [Pseudo::Has(relative)] = selector.first.pseudos.as_slice() else {
        return None;
    };
    let [relative] = relative.as_slice() else {
        return None;
    };
    let anchor = &selector.first;
    let witness = &relative.complex.first;
    if !selector.rest.is_empty()
        || !relative.complex.rest.is_empty()
        || !witness.pseudos.is_empty()
        || [anchor, witness].into_iter().any(|compound| {
            compound.namespace != TypeNamespace::Default
                || compound.tag.is_some()
                || compound.id.is_some()
                || compound.classes.len() != 1
                || compound.attrs.len() > 1
                || compound.attrs.iter().any(|attr| {
                    attr.name != "data-ok"
                        || attr.namespace != AttributeNamespace::Default
                        || !match &attr.m {
                            AttrMatch::Equals(value) => value == "1",
                            AttrMatch::Units(value) => value.is_plain_equals_one(),
                            _ => false,
                        }
                })
        })
    {
        return None;
    }
    let relationship = match relative.combinator {
        Combinator::Child => Relationship::Child,
        Combinator::Descendant => Relationship::Descendant,
        _ => return None,
    };
    let attributes = u8::from(!anchor.attrs.is_empty()) << 1 | u8::from(!witness.attrs.is_empty());
    Some((anchor, witness, relationship, attributes, attributes == 0))
}

#[cfg(feature = "full-dom")]
pub(crate) struct CandidateCache {
    pub(super) version: u64,
    /// Direct-mapped L1 cache for exact `PreparedList::select_from` document queries
    /// (avoids `borrow_mut`, `FxHashMap` hashing, and `Rc` indirection on warm hits).
    pub(super) prepared_exact_fast:
        [(u64, Vec<Handle>); nwsapi_has::engine_constants::QCACHE_SLOTS],
    entries: rustc_hash::FxHashMap<String, CachedCandidates>,
    prepared_entries: rustc_hash::FxHashMap<u64, CachedCandidates>,
}

#[cfg(feature = "full-dom")]
impl Default for CandidateCache {
    fn default() -> Self {
        Self {
            version: 0,
            prepared_exact_fast: std::array::from_fn(|_| (0, Vec::new())),
            entries: rustc_hash::FxHashMap::default(),
            prepared_entries: rustc_hash::FxHashMap::default(),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum CandidateKey<'a> {
    Source(&'a str),
    Prepared(u64),
}

#[cfg(feature = "full-dom")]
struct CachedCandidates {
    candidates: std::rc::Rc<Candidates>,
    class_dependencies: std::rc::Rc<[Box<str>]>,
    id_dependencies: std::rc::Rc<[Box<str>]>,
    attr_dependencies: std::rc::Rc<[Box<str>]>,
}

fn contains_dep(deps: &[Box<str>], needle: &str) -> bool {
    deps.iter().any(|item| item.as_ref() == needle)
}

fn compact_deps(set: rustc_hash::FxHashSet<String>) -> std::rc::Rc<[Box<str>]> {
    if set.is_empty() {
        std::rc::Rc::from([])
    } else {
        set.into_iter().map(String::into_boxed_str).collect()
    }
}

fn precompute_exact_deps(selectors: &[Complex]) -> Option<prepared::ExactDeps> {
    let mut class_dependencies = rustc_hash::FxHashSet::default();
    let mut id_dependencies = rustc_hash::FxHashSet::default();
    let mut attr_dependencies = rustc_hash::FxHashSet::default();
    if collect_exact_dependencies(
        selectors,
        &mut class_dependencies,
        &mut id_dependencies,
        &mut attr_dependencies,
    ) {
        Some(prepared::ExactDeps {
            classes: compact_deps(class_dependencies),
            ids: compact_deps(id_dependencies),
            attrs: compact_deps(attr_dependencies),
        })
    } else {
        None
    }
}

#[cfg(feature = "full-dom")]
impl CandidateCache {
    fn sync(&mut self, version: u64) {
        if self.version != version {
            self.version = version;
            for slot in &mut self.prepared_exact_fast {
                slot.0 = 0;
                slot.1.clear();
            }
            self.entries.clear();
            self.prepared_entries.clear();
        }
    }

    fn retain_both(&mut self, mut keep: impl FnMut(&CachedCandidates) -> bool) {
        self.entries.retain(|_, entry| keep(entry));
        self.prepared_entries.retain(|_, entry| keep(entry));
        for slot in &mut self.prepared_exact_fast {
            if slot.0 != 0 && !self.prepared_entries.contains_key(&slot.0) {
                slot.0 = 0;
                slot.1.clear();
            }
        }
    }

    pub(crate) fn preserve_class_change(&mut self, before: u64, after: u64, old: &str, new: &str) {
        if self.version != before {
            return;
        }
        self.retain_both(|entry| {
            !contains_dep(&entry.attr_dependencies, "class")
                && !entry
                    .class_dependencies
                    .iter()
                    .any(|token| has_class(old, token) != has_class(new, token))
        });
        self.version = after;
    }

    pub(crate) fn preserve_id_change(&mut self, before: u64, after: u64, old: &str, new: &str) {
        if self.version != before && self.version != after {
            return;
        }
        self.retain_both(|entry| {
            !contains_dep(&entry.id_dependencies, old)
                && !contains_dep(&entry.id_dependencies, new)
                && !contains_dep(&entry.attr_dependencies, "id")
        });
        self.version = after;
    }

    pub(crate) fn preserve_attr_change(&mut self, before: u64, after: u64, name: &str) {
        if self.version != before {
            return;
        }
        let lower = name.to_ascii_lowercase();
        self.retain_both(|entry| {
            !contains_dep(&entry.attr_dependencies, name)
                && !contains_dep(&entry.attr_dependencies, &lower)
        });
        self.version = after;
    }
}

// Learned on native route costs. Missing rules keep the original inverse route.
const NATIVE_HAS_POLICY: nwsapi_has::has_policy::Policy = nwsapi_has::has_policy::Policy {
    child: None,
    descendant: None,
};

#[cfg(feature = "full-dom")]
fn forward_class_has(tree: &Tree, selector: &Complex, anchors: &[Handle]) -> Vec<Handle> {
    let [Pseudo::Has(relatives)] = selector.first.pseudos.as_slice() else {
        unreachable!("bulk admission supplies one :has()");
    };
    let relative = &relatives[0];
    let witness = &relative.complex.first;
    anchors
        .iter()
        .copied()
        .filter(|&node| {
            if matches!(relative.combinator, Combinator::Descendant) {
                return tree.some_descendant(node, |h| compound_class_attr_match(tree, h, witness));
            }
            tree.some_element_child(node, |h| compound_class_attr_match(tree, h, witness))
        })
        .collect()
}

/// Override the route for selectors eligible for bulk `:has()` evaluation.
pub type BulkHasPlanner = fn(nwsapi_has::has_policy::Features) -> nwsapi_has::has_policy::Route;

#[derive(Clone)]
pub(crate) struct BulkHasPlannerCallback(
    std::rc::Rc<dyn Fn(nwsapi_has::has_policy::Features) -> nwsapi_has::has_policy::Route>,
);

impl BulkHasPlannerCallback {
    pub(crate) fn new(
        planner: impl Fn(nwsapi_has::has_policy::Features) -> nwsapi_has::has_policy::Route + 'static,
    ) -> Self {
        Self(std::rc::Rc::new(planner))
    }

    fn choose(&self, features: nwsapi_has::has_policy::Features) -> nwsapi_has::has_policy::Route {
        (self.0)(features)
    }
}

#[cfg(feature = "full-dom")]
enum Candidates {
    Subjects(Vec<Handle>),
    Exact(Vec<Handle>),
    BulkHas {
        anchors: Vec<Handle>,
        witnesses: Vec<Handle>,
        relationship: nwsapi_has::Relationship,
        attributes: u8,
        dense_inverse: bool,
        host_policy_eligible: bool,
        siblings: std::cell::Cell<Option<bool>>,
    },
}

#[cfg(feature = "full-dom")]
impl Candidates {
    fn len(&self) -> usize {
        match self {
            Self::Subjects(nodes) | Self::Exact(nodes) => nodes.len(),
            Self::BulkHas {
                anchors, witnesses, ..
            } => anchors.len() + witnesses.len(),
        }
    }

    fn select(&self, tree: &Tree, selectors: &PreparedList) -> Vec<Handle> {
        match self {
            Self::Subjects(nodes) => selectors.filter_document(tree, nodes.iter().copied()),
            Self::Exact(nodes) => nodes.clone(),
            Self::BulkHas {
                anchors,
                witnesses,
                relationship,
                attributes,
                dense_inverse,
                host_policy_eligible,
                siblings,
            } => {
                use nwsapi_has::has_policy::{Features, Route};
                if witnesses.is_empty() || anchors.is_empty() {
                    return Vec::new();
                }
                let mut features = Features {
                    relationship: *relationship,
                    anchors: u32::try_from(anchors.len()).unwrap_or(u32::MAX),
                    witnesses: u32::try_from(witnesses.len()).unwrap_or(u32::MAX),
                    sibling_anchors: true,
                    attributes: *attributes,
                    dense_inverse: *dense_inverse,
                };
                let planner = tree.bulk_has_planner.as_ref();
                // An explicitly registered planner owns route selection, even when a host
                // model is also configured. This mirrors the JS API where custom planners
                // replace the generated host policy.
                let host_policy = (planner.is_none()
                    && *host_policy_eligible
                    && tree.host_document == Some(HostDocumentKind::Html)
                    && tree.compat_mode() != "BackCompat")
                    .then_some(tree.bulk_has_host_policy)
                    .flatten()
                    .map(|host| {
                        nwsapi_has::has_policy::choose_host(
                            host,
                            nwsapi_has::has_policy::HostFeatures {
                                anchors: features.anchors,
                                witnesses: features.witnesses,
                                attributes: features.attributes,
                                dense_inverse: features.dense_inverse,
                            },
                        )
                    });
                let default_route =
                    host_policy.unwrap_or_else(|| NATIVE_HAS_POLICY.choose(features));
                if tree.selector_config.route_planner
                    && (planner.is_some() || default_route == Route::Forward)
                {
                    features.sibling_anchors = siblings.get().unwrap_or_else(|| {
                        let parent = tree.parent(anchors[0]);
                        let shares = anchors.iter().all(|&anchor| tree.parent(anchor) == parent);
                        siblings.set(Some(shares));
                        shares
                    });
                    let route = planner.map_or_else(
                        || host_policy.unwrap_or_else(|| NATIVE_HAS_POLICY.choose(features)),
                        |choose| choose.choose(features),
                    );
                    if route == Route::Forward {
                        return forward_class_has(tree, &selectors.selectors[0], anchors);
                    }
                }
                let nav = LiveNavigator(tree);
                nwsapi_has::filter_anchors(
                    anchors.iter().copied(),
                    witnesses.iter().copied(),
                    *relationship,
                    |h| nav.parent(h),
                )
            }
        }
    }
}

fn collect_compound_dependencies(
    compound: &Compound,
    classes: &mut rustc_hash::FxHashSet<String>,
    ids: &mut rustc_hash::FxHashSet<String>,
    attrs: &mut rustc_hash::FxHashSet<String>,
) -> bool {
    if !matches!(
        compound.namespace,
        TypeNamespace::Default | TypeNamespace::Any
    ) {
        return false;
    }
    for attr in &compound.attrs {
        if !matches!(
            attr.namespace,
            AttributeNamespace::Default | AttributeNamespace::Any
        ) {
            return false;
        }
        attrs.insert(attr.name.clone());
        if let Some(html_name) = &attr.html_name {
            attrs.insert(html_name.clone());
        }
    }
    for pseudo in &compound.pseudos {
        match pseudo {
            Pseudo::FirstChild
            | Pseudo::LastChild
            | Pseudo::OnlyChild
            | Pseudo::FirstOfType
            | Pseudo::LastOfType
            | Pseudo::OnlyOfType
            | Pseudo::NthChild(..)
            | Pseudo::NthLastChild(..)
            | Pseudo::NthOfType(..)
            | Pseudo::NthLastOfType(..)
            | Pseudo::Empty
            | Pseudo::Root => {}
            Pseudo::Is(list) | Pseudo::Matches(list) | Pseudo::Where(list) | Pseudo::Not(list) => {
                if !list
                    .iter()
                    .all(|cx| collect_complex_dependencies(cx, classes, ids, attrs))
                {
                    return false;
                }
            }
            Pseudo::Has(relatives) => {
                if !relatives.iter().all(|rel| {
                    matches!(
                        rel.combinator,
                        Combinator::Child
                            | Combinator::Descendant
                            | Combinator::Adjacent
                            | Combinator::GeneralSibling
                    ) && collect_complex_dependencies(&rel.complex, classes, ids, attrs)
                }) {
                    return false;
                }
            }
            Pseudo::Heading(_)
            | Pseudo::Open(_)
            | Pseudo::HostState(_)
            | Pseudo::HasSlotted(..)
            | Pseudo::NthChildOf(..)
            | Pseudo::NthLastChildOf(..)
            | Pseudo::Scope
            | Pseudo::Checked
            | Pseudo::Disabled
            | Pseudo::Enabled
            | Pseudo::Required
            | Pseudo::Optional
            | Pseudo::ReadOnly
            | Pseudo::ReadWrite
            | Pseudo::Selected
            | Pseudo::State(_)
            | Pseudo::Link
            | Pseudo::Host { .. }
            | Pseudo::Lang(_)
            | Pseudo::Dir(_)
            | Pseudo::Defined
            | Pseudo::Fullscreen
            | Pseudo::WebkitAny(_)
            | Pseudo::Unknown(_)
            | Pseudo::Extension(..)
            | Pseudo::Jquery(_)
            | Pseudo::JqueryPosition(_) => return false,
        }
    }
    classes.extend(compound.classes.iter().cloned());
    ids.extend(compound.id.iter().cloned());
    true
}

fn collect_complex_dependencies(
    selector: &Complex,
    classes: &mut rustc_hash::FxHashSet<String>,
    ids: &mut rustc_hash::FxHashSet<String>,
    attrs: &mut rustc_hash::FxHashSet<String>,
) -> bool {
    collect_compound_dependencies(&selector.first, classes, ids, attrs)
        && selector.rest.iter().all(|(combinator, compound)| {
            matches!(
                combinator,
                Combinator::Child
                    | Combinator::Descendant
                    | Combinator::Adjacent
                    | Combinator::GeneralSibling
            ) && collect_compound_dependencies(compound, classes, ids, attrs)
        })
}

fn collect_exact_dependencies(
    selectors: &[Complex],
    classes: &mut rustc_hash::FxHashSet<String>,
    ids: &mut rustc_hash::FxHashSet<String>,
    attrs: &mut rustc_hash::FxHashSet<String>,
) -> bool {
    !selectors.is_empty()
        && selectors
            .iter()
            .all(|selector| collect_complex_dependencies(selector, classes, ids, attrs))
}

#[cfg(all(test, feature = "html-parser"))]
fn is_cacheable_exact_selector(selectors: &[Complex]) -> bool {
    let mut classes = rustc_hash::FxHashSet::default();
    let mut ids = rustc_hash::FxHashSet::default();
    let mut attrs = rustc_hash::FxHashSet::default();
    collect_exact_dependencies(selectors, &mut classes, &mut ids, &mut attrs)
}

#[cfg(feature = "full-dom")]
fn tail_seed_matches(
    tree: &Tree,
    h: Handle,
    tails: &[&Compound],
    id_seed: Option<&Compound>,
    tag_seed: Option<&[&Compound]>,
) -> bool {
    if let Some(tail) = id_seed {
        tree.get_attribute_ns_borrowed(h, None, "id") == tail.id.as_deref()
            && tree.attribute_is_scalar(h, "id")
    } else if let Some(tails) = tag_seed {
        tails.iter().any(|tail| {
            tree.local_name(h).is_some_and(|name| {
                if tree.host_document == Some(HostDocumentKind::Xml) {
                    tail.tag.as_deref() == Some(name)
                } else {
                    tail.tag
                        .as_deref()
                        .is_some_and(|tag| tag.eq_ignore_ascii_case(name))
                }
            })
        })
    } else {
        tails
            .iter()
            .any(|tail| compound_classes_match(tree, h, tail))
    }
}

fn simple_not_class_name(pseudo: &Pseudo) -> Option<&str> {
    let Pseudo::Not(selectors) = pseudo else {
        return None;
    };
    let [selector] = selectors.as_slice() else {
        return None;
    };
    if !selector.rest.is_empty()
        || selector.first.tag.is_some()
        || selector.first.namespace != TypeNamespace::Default
        || selector.first.id.is_some()
        || !selector.first.attrs.is_empty()
        || !selector.first.pseudos.is_empty()
    {
        return None;
    }
    let [class] = selector.first.classes.as_slice() else {
        return None;
    };
    (!class.is_empty()).then_some(class.as_str())
}

#[cfg(feature = "full-dom")]
fn collect_simple_class_not_candidates(tree: &Tree, tail: &Compound) -> Option<Vec<Handle>> {
    if tail.namespace != TypeNamespace::Default
        || tail.id.is_some()
        || !tail.attrs.is_empty()
        || (tail.classes.is_empty() && tail.pseudos.is_empty())
        || tree.has_non_scalar_attributes()
    {
        return None;
    }
    let is_xml = tree.host_document == Some(HostDocumentKind::Xml);
    if !is_xml && tree.compat_mode() == "BackCompat" {
        return None;
    }
    let mut neg_classes = Vec::with_capacity(tail.pseudos.len());
    for pseudo in &tail.pseudos {
        neg_classes.push(simple_not_class_name(pseudo)?);
    }
    if tail.classes.iter().any(String::is_empty) {
        return Some(Vec::new());
    }
    let tag = tail.tag.as_deref().filter(|t| *t != "*");
    let mut matched = Vec::new();
    tree.visit_document_elements(|h| {
        if tag.is_some_and(|expected_tag| {
            !tree.local_name(h).is_some_and(|name| {
                name == expected_tag || (!is_xml && name.eq_ignore_ascii_case(expected_tag))
            })
        }) {
            return;
        }
        let Some(cv) = tree.get_attribute_ns_borrowed(h, None, "class") else {
            if tail.classes.is_empty() {
                matched.push(h);
            }
            return;
        };
        if let ([pos], [neg]) = (tail.classes.as_slice(), neg_classes.as_slice()) {
            let pos = pos.as_str();
            let neg = *neg;
            let mut saw_pos = false;
            for tok in cv.split([' ', '\t', '\n', '\r', '\x0c']) {
                if tok == neg {
                    return;
                }
                if tok == pos {
                    saw_pos = true;
                }
            }
            if saw_pos {
                matched.push(h);
            }
            return;
        }
        let pos_ok = tail.classes.iter().all(|want| {
            cv == want.as_str()
                || cv
                    .split([' ', '\t', '\n', '\r', '\x0c'])
                    .any(|tok| tok == want.as_str())
        });
        if !pos_ok {
            return;
        }
        let neg_hit = neg_classes.iter().any(|&forbid| {
            cv == forbid
                || cv
                    .split([' ', '\t', '\n', '\r', '\x0c'])
                    .any(|tok| tok == forbid)
        });
        if !neg_hit {
            matched.push(h);
        }
    });
    Some(matched)
}

#[derive(Clone, Copy)]
enum ColdComb {
    Child,
    Descendant,
    Adjacent,
    GeneralSibling,
}

#[derive(Clone, Copy)]
enum ColdNth {
    First,
    Last,
    Only,
    Nth(i64, i64),
    NthLast(i64, i64),
}

struct ColdNthMemo {
    parent: i32,
    last_node: usize,
    last_idx: usize,
}

impl ColdNthMemo {
    const fn new() -> Self {
        Self {
            parent: -2,
            last_node: 0,
            last_idx: 0,
        }
    }
}

struct ColdBufStep<'a> {
    comb: Option<ColdComb>,
    tag_id: Option<u32>,
    id_val: Option<&'a str>,
    pos_classes: &'a [String],
    neg_classes: smallvec::SmallVec<[&'a str; 2]>,
    present_attr_nids: smallvec::SmallVec<[u32; 2]>,
    nth: Option<ColdNth>,
}

#[inline]
fn cold_buf_has_prev_elem(buf: &crate::core::Soa, idx: usize) -> bool {
    let mut s = buf.prev_sib_at(idx);
    while s >= 0 {
        let su = s as usize;
        if buf.node_type_at(su) == crate::core::ELEMENT_NODE {
            return true;
        }
        s = buf.prev_sib_at(su);
    }
    false
}

#[inline]
fn cold_buf_has_next_elem(buf: &crate::core::Soa, idx: usize) -> bool {
    let mut s = buf.next_sib_at(idx);
    while s >= 0 {
        let su = s as usize;
        if buf.node_type_at(su) == crate::core::ELEMENT_NODE {
            return true;
        }
        s = buf.next_sib_at(su);
    }
    false
}

#[inline]
fn cold_buf_matches_nth(
    buf: &crate::core::Soa,
    idx: usize,
    nth: ColdNth,
    memo: Option<&mut ColdNthMemo>,
) -> bool {
    match nth {
        ColdNth::First => !cold_buf_has_prev_elem(buf, idx),
        ColdNth::Last => !cold_buf_has_next_elem(buf, idx),
        ColdNth::Only => !cold_buf_has_prev_elem(buf, idx) && !cold_buf_has_next_elem(buf, idx),
        ColdNth::Nth(a, b) => {
            let p = buf.parent_at(idx);
            let child_idx = if let Some(m) = memo {
                if m.parent == p {
                    let mut delta = 0usize;
                    let mut s = buf.prev_sib_at(idx);
                    let mut hit = false;
                    while s >= 0 {
                        let su = s as usize;
                        if buf.node_type_at(su) == crate::core::ELEMENT_NODE {
                            delta += 1;
                            if su == m.last_node {
                                hit = true;
                                break;
                            }
                        }
                        s = buf.prev_sib_at(su);
                    }
                    let c = if hit { m.last_idx + delta } else { delta + 1 };
                    m.last_node = idx;
                    m.last_idx = c;
                    c
                } else {
                    let mut c = 1usize;
                    let mut s = buf.prev_sib_at(idx);
                    while s >= 0 {
                        let su = s as usize;
                        if buf.node_type_at(su) == crate::core::ELEMENT_NODE {
                            c += 1;
                        }
                        s = buf.prev_sib_at(su);
                    }
                    m.parent = p;
                    m.last_node = idx;
                    m.last_idx = c;
                    c
                }
            } else {
                let mut c = 1usize;
                let mut s = buf.prev_sib_at(idx);
                while s >= 0 {
                    let su = s as usize;
                    if buf.node_type_at(su) == crate::core::ELEMENT_NODE {
                        c += 1;
                    }
                    s = buf.prev_sib_at(su);
                }
                c
            };
            nth_match(a, b, child_idx as i64)
        }
        ColdNth::NthLast(a, b) => {
            let mut c = 1usize;
            let mut s = buf.next_sib_at(idx);
            while s >= 0 {
                let su = s as usize;
                if buf.node_type_at(su) == crate::core::ELEMENT_NODE {
                    c += 1;
                }
                s = buf.next_sib_at(su);
            }
            nth_match(a, b, c as i64)
        }
    }
}

#[inline]
fn cold_buf_has_class(val: &str, want: &str) -> bool {
    let vb = val.as_bytes();
    let wb = want.as_bytes();
    if vb.len() < wb.len() {
        return false;
    }
    if vb.len() == wb.len() {
        return vb == wb;
    }
    vb.split(|&b| matches!(b, b' ' | b'\t' | b'\n' | b'\r' | b'\x0c'))
        .any(|tok| tok == wb)
}

#[inline]
fn cold_buf_matches_step(
    buf: &crate::core::Soa,
    idx: usize,
    step: &ColdBufStep<'_>,
    id_nid: Option<u32>,
    class_nid: Option<u32>,
    memo: Option<&mut ColdNthMemo>,
) -> bool {
    if let Some(tid) = step.tag_id {
        if u32::from(buf.tag_id[idx]) != tid {
            return false;
        }
    }
    if let Some(nth) = step.nth {
        if !cold_buf_matches_nth(buf, idx, nth, memo) {
            return false;
        }
    }
    if step.id_val.is_none()
        && step.pos_classes.is_empty()
        && step.neg_classes.is_empty()
        && step.present_attr_nids.is_empty()
    {
        return true;
    }
    let a_start = buf.payload[idx];
    if a_start < 0 {
        return step.id_val.is_none()
            && step.pos_classes.is_empty()
            && step.present_attr_nids.is_empty();
    }
    let start_u = a_start as usize;
    let end_u = start_u + usize::from(buf.attr_count[idx]);
    let name_ids = &buf.attr_name_id[start_u..end_u];
    let val_ids = &buf.attr_value_id[start_u..end_u];
    let has_pfx = buf.has_attr_prefixes();

    if let Some(want_id) = step.id_val {
        let Some(inid) = id_nid else {
            return false;
        };
        let mut found = false;
        for k in 0..name_ids.len() {
            if u32::from(name_ids[k]) == inid
                && (!has_pfx || buf.attr_prefix_at(start_u + k).is_empty())
            {
                found = buf.attr_value_at(val_ids[k]) == want_id;
                break;
            }
        }
        if !found {
            return false;
        }
    }

    if !step.pos_classes.is_empty() || !step.neg_classes.is_empty() {
        let mut cls_val: Option<&str> = None;
        if let Some(cnid) = class_nid {
            for k in 0..name_ids.len() {
                if u32::from(name_ids[k]) == cnid
                    && (!has_pfx || buf.attr_prefix_at(start_u + k).is_empty())
                {
                    cls_val = Some(buf.attr_value_at(val_ids[k]));
                    break;
                }
            }
        }
        match cls_val {
            None => {
                if !step.pos_classes.is_empty() {
                    return false;
                }
            }
            Some(cv) => {
                for want in step.pos_classes {
                    if !cold_buf_has_class(cv, want) {
                        return false;
                    }
                }
                for &forbid in &step.neg_classes {
                    if cold_buf_has_class(cv, forbid) {
                        return false;
                    }
                }
            }
        }
    }

    for &want_nid in &step.present_attr_nids {
        let mut found = false;
        for (k, &nid) in name_ids.iter().enumerate() {
            if u32::from(nid) == want_nid
                && (!has_pfx || buf.attr_prefix_at(start_u + k).is_empty())
            {
                found = true;
                break;
            }
        }
        if !found {
            return false;
        }
    }

    true
}

fn cold_buf_match_chain(
    buf: &crate::core::Soa,
    idx: usize,
    steps: &[ColdBufStep<'_>],
    pos: usize,
    id_nid: Option<u32>,
    class_nid: Option<u32>,
) -> bool {
    if pos >= steps.len() {
        return true;
    }
    let step = &steps[pos];
    match step.comb {
        Some(ColdComb::Child) => {
            let p = buf.parent_at(idx);
            p >= 0
                && buf.node_type_at(p as usize) == crate::core::ELEMENT_NODE
                && cold_buf_matches_step(buf, p as usize, step, id_nid, class_nid, None)
                && cold_buf_match_chain(buf, p as usize, steps, pos + 1, id_nid, class_nid)
        }
        Some(ColdComb::Descendant) => {
            let mut p = buf.parent_at(idx);
            while p >= 0 {
                let pu = p as usize;
                if buf.node_type_at(pu) == crate::core::ELEMENT_NODE
                    && cold_buf_matches_step(buf, pu, step, id_nid, class_nid, None)
                    && cold_buf_match_chain(buf, pu, steps, pos + 1, id_nid, class_nid)
                {
                    return true;
                }
                p = buf.parent_at(pu);
            }
            false
        }
        Some(ColdComb::Adjacent) => {
            let mut s = buf.prev_sib_at(idx);
            while s >= 0 {
                let su = s as usize;
                if buf.node_type_at(su) == crate::core::ELEMENT_NODE {
                    return cold_buf_matches_step(buf, su, step, id_nid, class_nid, None)
                        && cold_buf_match_chain(buf, su, steps, pos + 1, id_nid, class_nid);
                }
                s = buf.prev_sib_at(su);
            }
            false
        }
        Some(ColdComb::GeneralSibling) => {
            let mut s = buf.prev_sib_at(idx);
            while s >= 0 {
                let su = s as usize;
                if buf.node_type_at(su) == crate::core::ELEMENT_NODE
                    && cold_buf_matches_step(buf, su, step, id_nid, class_nid, None)
                    && cold_buf_match_chain(buf, su, steps, pos + 1, id_nid, class_nid)
                {
                    return true;
                }
                s = buf.prev_sib_at(su);
            }
            false
        }
        None => false,
    }
}

fn build_cold_buf_step<'a>(
    buf: &crate::core::Soa,
    compound: &'a Compound,
    combinator: Option<ColdComb>,
) -> Option<Result<ColdBufStep<'a>, ()>> {
    if compound.namespace != TypeNamespace::Default {
        return None;
    }
    let tag_id = if let Some(t) = compound.tag.as_deref().filter(|&t| t != "*") {
        let lower = if t.bytes().any(|b| b.is_ascii_uppercase()) {
            std::borrow::Cow::Owned(t.to_ascii_lowercase())
        } else {
            std::borrow::Cow::Borrowed(t)
        };
        let Some(tid) = buf.tag_names.position(lower.as_ref()).map(|i| i as u16) else {
            return Some(Err(()));
        };
        Some(u32::from(tid))
    } else {
        None
    };
    if compound.classes.iter().any(String::is_empty) {
        return Some(Err(()));
    }
    let mut neg_classes = smallvec::SmallVec::new();
    let mut nth = None;
    for pseudo in &compound.pseudos {
        if let Some(cls) = simple_not_class_name(pseudo) {
            neg_classes.push(cls);
        } else {
            let parsed_nth = match pseudo {
                Pseudo::FirstChild => ColdNth::First,
                Pseudo::LastChild => ColdNth::Last,
                Pseudo::OnlyChild => ColdNth::Only,
                Pseudo::NthChild(a, b) => ColdNth::Nth(*a, *b),
                Pseudo::NthLastChild(a, b) => ColdNth::NthLast(*a, *b),
                _ => return None,
            };
            if nth.is_some() {
                return None;
            }
            nth = Some(parsed_nth);
        }
    }
    let mut present_attr_nids = smallvec::SmallVec::new();
    for a in &compound.attrs {
        if !matches!(
            a.namespace,
            AttributeNamespace::Default | AttributeNamespace::Null
        ) || !matches!(&a.m, AttrMatch::Present)
        {
            return None;
        }
        let lookup_name = a.html_name.as_deref().unwrap_or(&a.name);
        let Some(nid) = buf.attr_names.position(lookup_name).map(|i| i as u32) else {
            return Some(Err(()));
        };
        present_attr_nids.push(nid);
    }
    Some(Ok(ColdBufStep {
        comb: combinator,
        tag_id,
        id_val: compound.id.as_deref(),
        pos_classes: compound.classes.as_slice(),
        neg_classes,
        present_attr_nids,
        nth,
    }))
}

#[cfg(feature = "full-dom")]
fn prepare_cold_soa_steps<'a>(
    tree: &Tree,
    selector: &'a Complex,
) -> Option<Result<smallvec::SmallVec<[ColdBufStep<'a>; 4]>, ()>> {
    if !tree.is_unmutated_preorder()
        || !tree.is_unmutated_attrs()
        || tree.host_document == Some(HostDocumentKind::Xml)
        || tree.compat_mode() == "BackCompat"
        || (!tree.selector_config().ids_dupes
            && compound_at(selector, selector.rest.len()).id_is_candidate)
    {
        return None;
    }
    let buf = &tree.buf;
    if buf.has_non_html {
        return None;
    }

    let n = selector.rest.len();
    let mut steps: smallvec::SmallVec<[ColdBufStep<'a>; 4]> =
        smallvec::SmallVec::with_capacity(n + 1);
    match build_cold_buf_step(buf, compound_at(selector, n), None)? {
        Ok(step) => steps.push(step),
        Err(()) => return Some(Err(())),
    }
    for pos in (0..n).rev() {
        let comb = match &selector.rest[pos].0 {
            Combinator::Child => ColdComb::Child,
            Combinator::Descendant => ColdComb::Descendant,
            Combinator::Adjacent => ColdComb::Adjacent,
            Combinator::GeneralSibling => ColdComb::GeneralSibling,
            _ => return None,
        };
        match build_cold_buf_step(buf, compound_at(selector, pos), Some(comb))? {
            Ok(step) => steps.push(step),
            Err(()) => return Some(Err(())),
        }
    }
    Some(Ok(steps))
}

#[inline]
fn cold_buf_visit_tag_u16(tag_ids: &[u16], want_tid: u16, mut on_hit: impl FnMut(usize) -> bool) {
    cold_buf_visit_tag_u16_dyn(tag_ids, want_tid, &mut on_hit);
}

fn cold_buf_visit_tag_u16_dyn(
    tag_ids: &[u16],
    want_tid: u16,
    on_hit: &mut dyn FnMut(usize) -> bool,
) {
    let len = tag_ids.len();
    let mut i = 1usize;
    #[cfg(all(target_arch = "aarch64", target_endian = "little"))]
    {
        use nwsapi_has::engine_constants::NEON_BIT_WEIGHTS as BIT_WEIGHTS;
        use std::arch::aarch64::{
            vandq_u8, vceqq_u16, vdupq_n_u16, vget_lane_u64, vgetq_lane_u32, vld1q_u16, vld1q_u8,
            vmaxvq_u16, vorrq_u16, vpaddq_u8, vreinterpret_u64_u8, vreinterpretq_u32_u8,
            vreinterpretq_u8_u16, vshrn_n_u16, vuzp1q_u8,
        };
        let ptr = tag_ids.as_ptr();
        // SAFETY: Every `vld1q_u16` reads strictly within `i + 32 <= len` (or `i + 16 <= len`).
        #[allow(unsafe_code)]
        unsafe {
            let v_want = vdupq_n_u16(want_tid);
            let v_w = vld1q_u8(BIT_WEIGHTS.as_ptr());
            while i + 32 <= len {
                let c0 = vceqq_u16(vld1q_u16(ptr.add(i)), v_want);
                let c1 = vceqq_u16(vld1q_u16(ptr.add(i + 8)), v_want);
                let c2 = vceqq_u16(vld1q_u16(ptr.add(i + 16)), v_want);
                let c3 = vceqq_u16(vld1q_u16(ptr.add(i + 24)), v_want);
                if vmaxvq_u16(vorrq_u16(vorrq_u16(c0, c1), vorrq_u16(c2, c3))) != 0 {
                    let p01 = vuzp1q_u8(vreinterpretq_u8_u16(c0), vreinterpretq_u8_u16(c1));
                    let p23 = vuzp1q_u8(vreinterpretq_u8_u16(c2), vreinterpretq_u8_u16(c3));
                    let q = vpaddq_u8(vandq_u8(p01, v_w), vandq_u8(p23, v_w));
                    let r = vpaddq_u8(q, q);
                    let s = vpaddq_u8(r, r);
                    let mut mask = vgetq_lane_u32(vreinterpretq_u32_u8(s), 0);
                    while mask != 0 {
                        let k = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        if on_hit(i + k) {
                            return;
                        }
                    }
                }
                i += 32;
            }
            while i + 16 <= len {
                let c0 = vceqq_u16(vld1q_u16(ptr.add(i)), v_want);
                let c1 = vceqq_u16(vld1q_u16(ptr.add(i + 8)), v_want);
                if vmaxvq_u16(vorrq_u16(c0, c1)) != 0 {
                    let mut m0 = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(c0, 8)), 0)
                        & nwsapi_has::engine_constants::SWAR_LOW_BITS;
                    while m0 != 0 {
                        let k = (m0.trailing_zeros() >> 3) as usize;
                        m0 &= m0 - 1;
                        if on_hit(i + k) {
                            return;
                        }
                    }
                    let mut m1 = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(c1, 8)), 0)
                        & nwsapi_has::engine_constants::SWAR_LOW_BITS;
                    while m1 != 0 {
                        let k = (m1.trailing_zeros() >> 3) as usize;
                        m1 &= m1 - 1;
                        if on_hit(i + 8 + k) {
                            return;
                        }
                    }
                }
                i += 16;
            }
        }
    }
    #[cfg(all(target_arch = "x86_64", target_endian = "little"))]
    {
        use std::arch::x86_64::{
            _mm_cmpeq_epi16, _mm_loadu_si128, _mm_movemask_epi8, _mm_set1_epi16,
        };
        let ptr = tag_ids.as_ptr();
        // SAFETY: x86-64 guarantees SSE2 and every `_mm_loadu_si128` reads strictly
        // within `i + 16 <= len` (32 bytes = 16 `u16` elements).
        #[allow(unsafe_code, clippy::cast_ptr_alignment)]
        unsafe {
            let v_want = _mm_set1_epi16(want_tid.cast_signed());
            while i + 16 <= len {
                let c0 = _mm_cmpeq_epi16(_mm_loadu_si128(ptr.add(i).cast()), v_want);
                let c1 = _mm_cmpeq_epi16(_mm_loadu_si128(ptr.add(i + 8).cast()), v_want);
                let mut m0 = (_mm_movemask_epi8(c0).cast_unsigned()) & 0x5555;
                let mut m1 = (_mm_movemask_epi8(c1).cast_unsigned()) & 0x5555;
                while m0 != 0 {
                    let k = (m0.trailing_zeros() >> 1) as usize;
                    m0 &= m0 - 1;
                    if on_hit(i + k) {
                        return;
                    }
                }
                while m1 != 0 {
                    let k = (m1.trailing_zeros() >> 1) as usize;
                    m1 &= m1 - 1;
                    if on_hit(i + 8 + k) {
                        return;
                    }
                }
                i += 16;
            }
        }
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::{i16x8_bitmask, u16x8_eq, u16x8_splat, v128_load};
        let ptr = tag_ids.as_ptr();
        // SAFETY: `simd128` target feature is enabled and every `v128_load` reads strictly
        // within `i + 16 <= len` (32 bytes = 16 `u16` elements).
        #[allow(unsafe_code)]
        unsafe {
            let v_want = u16x8_splat(want_tid);
            while i + 16 <= len {
                let c0 = u16x8_eq(v128_load(ptr.add(i).cast()), v_want);
                let c1 = u16x8_eq(v128_load(ptr.add(i + 8).cast()), v_want);
                let mut m0 = i16x8_bitmask(c0);
                let mut m1 = i16x8_bitmask(c1);
                while m0 != 0 {
                    let k = m0.trailing_zeros() as usize;
                    m0 &= m0 - 1;
                    if on_hit(i + k) {
                        return;
                    }
                }
                while m1 != 0 {
                    let k = m1.trailing_zeros() as usize;
                    m1 &= m1 - 1;
                    if on_hit(i + 8 + k) {
                        return;
                    }
                }
                i += 16;
            }
        }
    }
    while i < len {
        if tag_ids[i] == want_tid && on_hit(i) {
            return;
        }
        i += 1;
    }
}

#[inline]
fn cold_buf_matches_class_value(cv: &str, subj: &ColdBufStep<'_>) -> bool {
    for want in subj.pos_classes {
        if !cold_buf_has_class(cv, want) {
            return false;
        }
    }
    for &forbid in &subj.neg_classes {
        if cold_buf_has_class(cv, forbid) {
            return false;
        }
    }
    true
}

/// Direct interned-ID scan over an unmutated `core::Soa` buffer for cold
/// document queries — bypasses `SoaSnapshot` construction, `LiveNavigator`,
/// and per-node string/overlay lookups.
#[cfg(feature = "full-dom")]
fn try_collect_cold_soa_buf(tree: &Tree, selector: &Complex) -> Option<Vec<Handle>> {
    let Ok(steps) = prepare_cold_soa_steps(tree, selector)? else {
        return Some(Vec::new());
    };
    let buf = &tree.buf;
    let id_nid = buf.id_attr_nid;
    let class_nid = buf.class_attr_nid;
    let subj = &steps[0];
    let kind_ns = &buf.kind_ns;
    let tag_ids = &buf.tag_id;
    let mut nth_memo = ColdNthMemo::new();

    if buf.has_parse_indices {
        if let Some(want_id) = subj.id_val {
            let id_only = subj.tag_id.is_none()
                && subj.pos_classes.is_empty()
                && subj.neg_classes.is_empty()
                && subj.present_attr_nids.is_empty()
                && subj.nth.is_none();
            let mut matched = Vec::with_capacity(1);
            for &(node_idx, vid) in &buf.id_nodes {
                if buf.attr_value_at(vid) != want_id {
                    continue;
                }
                let idx = node_idx as usize;
                if !id_only {
                    if let Some(want_tid) = subj.tag_id {
                        if u32::from(tag_ids[idx]) != want_tid {
                            continue;
                        }
                    }
                    if !cold_buf_matches_step(
                        buf,
                        idx,
                        subj,
                        id_nid,
                        class_nid,
                        Some(&mut nth_memo),
                    ) {
                        continue;
                    }
                }
                if steps.len() == 1 || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid)
                {
                    matched.push(Handle::from_raw(node_idx));
                }
            }
            return Some(matched);
        }
        // Pick class index vs NEON tag scan by selectivity.
        let prefer_tag_scan = subj.tag_id.is_some_and(|want_tid| {
            let tid = want_tid as usize;
            tid < 64 && (buf.tag_counts[tid] as usize).saturating_mul(2) < buf.class_nodes.len()
        });
        if !subj.pos_classes.is_empty() && !prefer_tag_scan {
            let init_cap = (buf.class_nodes.len() / 8)
                .clamp(64, nwsapi_has::engine_constants::SELECTOR_SET_INIT_CAP_MAX);
            let mut matched = Vec::with_capacity(init_cap);
            let has_extra_preds =
                subj.id_val.is_some() || !subj.present_attr_nids.is_empty() || subj.nth.is_some();
            let mut class_vid_cache: [(u32, u8); 256] = [(u32::MAX, 0); 256];
            if subj.tag_id.is_none()
                && !has_extra_preds
                && steps.len() == 1
                && subj.pos_classes.len() == 1
                && subj.neg_classes.is_empty()
            {
                let want_cls = subj.pos_classes[0].as_str();
                for &(node_idx, vid) in &buf.class_nodes {
                    if vid != u32::MAX {
                        let slot = (vid.wrapping_mul(nwsapi_has::engine_constants::FIB_HASH_MUL_32)
                            >> 24) as usize;
                        let cached = class_vid_cache[slot];
                        let cls_ok = if cached.0 == vid {
                            cached.1 != 0
                        } else {
                            let ok = cold_buf_has_class(buf.attr_value_at(vid), want_cls);
                            class_vid_cache[slot] = (vid, u8::from(ok));
                            ok
                        };
                        if cls_ok {
                            matched.push(Handle::from_raw(node_idx));
                        }
                    } else if cold_buf_matches_step(
                        buf,
                        node_idx as usize,
                        subj,
                        id_nid,
                        class_nid,
                        None,
                    ) {
                        matched.push(Handle::from_raw(node_idx));
                    }
                }
                return Some(matched);
            }
            let want_tid_u16 = subj.tag_id.map(|t| t as u16);
            for &(node_idx, vid) in &buf.class_nodes {
                let idx = node_idx as usize;
                if want_tid_u16.is_some_and(|wt| tag_ids[idx] != wt) {
                    continue;
                }
                if vid != u32::MAX {
                    let slot = (vid.wrapping_mul(nwsapi_has::engine_constants::FIB_HASH_MUL_32)
                        >> 24) as usize;
                    let cached = class_vid_cache[slot];
                    let cls_ok = if cached.0 == vid {
                        cached.1 != 0
                    } else {
                        let ok = cold_buf_matches_class_value(buf.attr_value_at(vid), subj);
                        class_vid_cache[slot] = (vid, u8::from(ok));
                        ok
                    };
                    if !cls_ok {
                        continue;
                    }
                    if !has_extra_preds {
                        if steps.len() == 1
                            || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid)
                        {
                            matched.push(Handle::from_raw(node_idx));
                        }
                        continue;
                    }
                }
                if cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                    && (steps.len() == 1
                        || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
                {
                    matched.push(Handle::from_raw(node_idx));
                }
            }
            return Some(matched);
        }
    }

    let init_cap = if subj.id_val.is_some() {
        1
    } else if let Some(want_tid) = subj.tag_id {
        let tid = want_tid as usize;
        if buf.has_parse_indices && tid < 64 {
            buf.tag_counts[tid] as usize
        } else {
            (kind_ns.len() / 16).clamp(16, nwsapi_has::engine_constants::SELECTOR_SET_INIT_CAP_MAX)
        }
    } else {
        (kind_ns.len() / 16).clamp(16, nwsapi_has::engine_constants::SELECTOR_SET_INIT_CAP_MAX)
    };
    let mut matched = Vec::with_capacity(init_cap);

    if let Some(want_tid) = subj.tag_id {
        let want_tid_u16 = want_tid as u16;
        let has_zero_sentinel =
            want_tid_u16 > 0 && !buf.tag_names.is_empty() && buf.tag_names.get(0).is_empty();
        if has_zero_sentinel {
            let has_pfx = buf.has_attr_prefixes();
            let subj_tag_only = subj.id_val.is_none()
                && subj.pos_classes.is_empty()
                && subj.neg_classes.is_empty()
                && subj.present_attr_nids.is_empty()
                && subj.nth.is_none();

            // FastPlan 1: `tag` only
            if steps.len() == 1 && subj_tag_only {
                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                    matched.push(Handle::from_raw(idx as u32));
                    false
                });
                return Some(matched);
            }

            // FastPlan 2: `tag[attr]` (e.g. `a[href]`)
            if steps.len() == 1
                && !has_pfx
                && subj.id_val.is_none()
                && subj.pos_classes.is_empty()
                && subj.neg_classes.is_empty()
                && subj.nth.is_none()
                && subj.present_attr_nids.len() == 1
            {
                let want_attr_id = subj.present_attr_nids[0] as u16;
                let payloads = &buf.payload;
                let attr_counts = &buf.attr_count;
                let attr_name_ids = &buf.attr_name_id;
                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                    let a_start = payloads[idx];
                    if a_start >= 0 {
                        let s = a_start as usize;
                        let c = usize::from(attr_counts[idx]);
                        if c > 0
                            && (attr_name_ids[s] == want_attr_id
                                || (c > 1 && attr_name_ids[s + 1..s + c].contains(&want_attr_id)))
                        {
                            matched.push(Handle::from_raw(idx as u32));
                        }
                    }
                    false
                });
                return Some(matched);
            }

            // FastPlan 3: `tag.class` (e.g. `div.example` when `prefer_tag_scan` won)
            if steps.len() == 1
                && !has_pfx
                && subj.id_val.is_none()
                && subj.pos_classes.len() == 1
                && subj.neg_classes.is_empty()
                && subj.present_attr_nids.is_empty()
                && subj.nth.is_none()
            {
                let Some(cnid) = class_nid else {
                    return Some(matched);
                };
                let cnid_u16 = cnid as u16;
                let want_cls = subj.pos_classes[0].as_str();
                let payloads = &buf.payload;
                let attr_counts = &buf.attr_count;
                let attr_name_ids = &buf.attr_name_id;
                let attr_value_ids = &buf.attr_value_id;
                let mut class_vid_cache: [(u32, u8); 64] = [(u32::MAX, 0); 64];
                let mut last_vid = u32::MAX;
                let mut last_ok = false;
                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                    let a_start = payloads[idx];
                    if a_start >= 0 {
                        let s = a_start as usize;
                        let c = usize::from(attr_counts[idx]);
                        let vid_opt = if c > 0 && attr_name_ids[s] == cnid_u16 {
                            Some(attr_value_ids[s])
                        } else if c > 1 {
                            let mut found_vid = None;
                            for ai in (s + 1)..(s + c) {
                                if attr_name_ids[ai] == cnid_u16 {
                                    found_vid = Some(attr_value_ids[ai]);
                                    break;
                                }
                            }
                            found_vid
                        } else {
                            None
                        };
                        if let Some(vid) = vid_opt {
                            let ok = if vid == last_vid {
                                last_ok
                            } else {
                                let slot = (vid
                                    .wrapping_mul(nwsapi_has::engine_constants::FIB_HASH_MUL_32)
                                    >> 26) as usize;
                                let cached = class_vid_cache[slot];
                                let res = if cached.0 == vid {
                                    cached.1 != 0
                                } else {
                                    let r = cold_buf_has_class(buf.attr_value_at(vid), want_cls);
                                    class_vid_cache[slot] = (vid, u8::from(r));
                                    r
                                };
                                last_vid = vid;
                                last_ok = res;
                                res
                            };
                            if ok {
                                matched.push(Handle::from_raw(idx as u32));
                            }
                        }
                    }
                    false
                });
                return Some(matched);
            }

            // FastPlan 4: `tag:not(.class)` (e.g. `p:not(.note)`)
            if steps.len() == 1
                && !has_pfx
                && subj.id_val.is_none()
                && subj.pos_classes.is_empty()
                && subj.neg_classes.len() == 1
                && subj.present_attr_nids.is_empty()
                && subj.nth.is_none()
            {
                let forbid_cls = subj.neg_classes[0];
                let Some(cnid) = class_nid else {
                    cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                        matched.push(Handle::from_raw(idx as u32));
                        false
                    });
                    return Some(matched);
                };
                let cnid_u16 = cnid as u16;
                let payloads = &buf.payload;
                let attr_counts = &buf.attr_count;
                let attr_name_ids = &buf.attr_name_id;
                let attr_value_ids = &buf.attr_value_id;
                let mut class_vid_cache: [(u32, u8); 64] = [(u32::MAX, 0); 64];
                let mut last_vid = u32::MAX;
                let mut last_forbid = false;
                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                    let a_start = payloads[idx];
                    if a_start < 0 {
                        matched.push(Handle::from_raw(idx as u32));
                        return false;
                    }
                    let s = a_start as usize;
                    let c = usize::from(attr_counts[idx]);
                    let vid_opt = if c > 0 && attr_name_ids[s] == cnid_u16 {
                        Some(attr_value_ids[s])
                    } else if c > 1 {
                        let mut found_vid = None;
                        for ai in (s + 1)..(s + c) {
                            if attr_name_ids[ai] == cnid_u16 {
                                found_vid = Some(attr_value_ids[ai]);
                                break;
                            }
                        }
                        found_vid
                    } else {
                        None
                    };
                    if let Some(vid) = vid_opt {
                        let has_forbid = if vid == last_vid {
                            last_forbid
                        } else {
                            let slot = (vid
                                .wrapping_mul(nwsapi_has::engine_constants::FIB_HASH_MUL_32)
                                >> 26) as usize;
                            let cached = class_vid_cache[slot];
                            let res = if cached.0 == vid {
                                cached.1 != 0
                            } else {
                                let r = cold_buf_has_class(buf.attr_value_at(vid), forbid_cls);
                                class_vid_cache[slot] = (vid, u8::from(r));
                                r
                            };
                            last_vid = vid;
                            last_forbid = res;
                            res
                        };
                        if !has_forbid {
                            matched.push(Handle::from_raw(idx as u32));
                        }
                        return false;
                    }
                    matched.push(Handle::from_raw(idx as u32));
                    false
                });
                return Some(matched);
            }

            // FastPlan 5: `anc_tag (>, ' ', +, ~) sub_tag` (e.g. `div > p`, `div p`, `div + p`, `div ~ p`)
            if steps.len() == 2 && subj_tag_only {
                let anc = &steps[1];
                if let (Some(comb), Some(anc_tid)) = (anc.comb, anc.tag_id) {
                    let anc_tid_u16 = anc_tid as u16;
                    if anc_tid_u16 > 0
                        && anc.id_val.is_none()
                        && anc.pos_classes.is_empty()
                        && anc.neg_classes.is_empty()
                        && anc.present_attr_nids.is_empty()
                        && anc.nth.is_none()
                    {
                        let links = &buf.links;
                        match comb {
                            ColdComb::Child => {
                                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                                    let p = links[idx].parent;
                                    if p >= 0 && tag_ids[p as usize] == anc_tid_u16 {
                                        matched.push(Handle::from_raw(idx as u32));
                                    }
                                    false
                                });
                                return Some(matched);
                            }
                            ColdComb::Descendant => {
                                let mut last_parent = i32::MIN;
                                let mut last_ok = false;
                                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                                    let p0 = links[idx].parent;
                                    if p0 == last_parent {
                                        if last_ok {
                                            matched.push(Handle::from_raw(idx as u32));
                                        }
                                        return false;
                                    }
                                    let mut p = p0;
                                    let mut ok = false;
                                    while p >= 0 {
                                        let pu = p as usize;
                                        if tag_ids[pu] == anc_tid_u16 {
                                            ok = true;
                                            break;
                                        }
                                        p = links[pu].parent;
                                    }
                                    last_parent = p0;
                                    last_ok = ok;
                                    if ok {
                                        matched.push(Handle::from_raw(idx as u32));
                                    }
                                    false
                                });
                                return Some(matched);
                            }
                            ColdComb::Adjacent => {
                                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                                    let mut s = links[idx].prev_sib;
                                    while s >= 0 {
                                        let su = s as usize;
                                        if (kind_ns[su] & 0x0F) == crate::core::ELEMENT_NODE {
                                            if tag_ids[su] == anc_tid_u16 {
                                                matched.push(Handle::from_raw(idx as u32));
                                            }
                                            break;
                                        }
                                        s = links[su].prev_sib;
                                    }
                                    false
                                });
                                return Some(matched);
                            }
                            ColdComb::GeneralSibling => {
                                let mut last_parent = i32::MIN;
                                let mut last_matched = false;
                                let mut last_node = -1i32;
                                cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                                    let p = links[idx].parent;
                                    if p == last_parent {
                                        if last_matched {
                                            matched.push(Handle::from_raw(idx as u32));
                                            return false;
                                        }
                                        let mut s = links[idx].prev_sib;
                                        let mut found = false;
                                        while s >= 0 {
                                            let su = s as usize;
                                            if tag_ids[su] == anc_tid_u16 {
                                                found = true;
                                                break;
                                            }
                                            if s == last_node {
                                                break;
                                            }
                                            s = links[su].prev_sib;
                                        }
                                        last_node = idx as i32;
                                        if found {
                                            last_matched = true;
                                            matched.push(Handle::from_raw(idx as u32));
                                        }
                                    } else {
                                        let mut s = links[idx].prev_sib;
                                        let mut found = false;
                                        while s >= 0 {
                                            let su = s as usize;
                                            if tag_ids[su] == anc_tid_u16 {
                                                found = true;
                                                break;
                                            }
                                            s = links[su].prev_sib;
                                        }
                                        last_parent = p;
                                        last_matched = found;
                                        last_node = idx as i32;
                                        if found {
                                            matched.push(Handle::from_raw(idx as u32));
                                        }
                                    }
                                    false
                                });
                                return Some(matched);
                            }
                        }
                    }
                }
            }

            cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                if cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                    && (steps.len() == 1
                        || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
                {
                    matched.push(Handle::from_raw(idx as u32));
                }
                false
            });
        } else {
            for (idx, &kn) in kind_ns.iter().enumerate().skip(1) {
                if (kn & 0x0F) == crate::core::ELEMENT_NODE
                    && tag_ids[idx] == want_tid_u16
                    && cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                    && (steps.len() == 1
                        || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
                {
                    matched.push(Handle::from_raw(idx as u32));
                }
            }
        }
    } else {
        for (idx, &kn) in kind_ns.iter().enumerate().skip(1) {
            if (kn & 0x0F) == crate::core::ELEMENT_NODE
                && cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                && (steps.len() == 1
                    || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
            {
                matched.push(Handle::from_raw(idx as u32));
            }
        }
    }
    Some(matched)
}

/// Zero-allocation early-exit cold `querySelector` (`first()`) scan over an
/// unmutated `core::Soa` buffer.
#[allow(clippy::option_option)]
#[cfg(feature = "full-dom")]
pub(super) fn try_find_first_cold_soa_buf(
    tree: &Tree,
    selector: &Complex,
) -> Option<Option<Handle>> {
    let Ok(steps) = prepare_cold_soa_steps(tree, selector)? else {
        return Some(None);
    };
    let buf = &tree.buf;
    let id_nid = buf.id_attr_nid;
    let class_nid = buf.class_attr_nid;
    let subj = &steps[0];
    let kind_ns = &buf.kind_ns;
    let tag_ids = &buf.tag_id;
    let mut nth_memo = ColdNthMemo::new();

    if buf.has_parse_indices {
        if let Some(want_id) = subj.id_val {
            for &(node_idx, vid) in &buf.id_nodes {
                if buf.attr_value_at(vid) != want_id {
                    continue;
                }
                let idx = node_idx as usize;
                if cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                    && (steps.len() == 1
                        || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
                {
                    return Some(Some(Handle::from_raw(node_idx)));
                }
            }
            return Some(None);
        }
        if !subj.pos_classes.is_empty() {
            let class_only = subj.id_val.is_none()
                && subj.tag_id.is_none()
                && subj.present_attr_nids.is_empty()
                && subj.neg_classes.is_empty()
                && subj.nth.is_none();
            let mut class_vid_cache: [(u32, u8); 256] = [(u32::MAX, 0); 256];
            for &(node_idx, vid) in &buf.class_nodes {
                let idx = node_idx as usize;
                if class_only && vid != u32::MAX {
                    let slot = (vid.wrapping_mul(nwsapi_has::engine_constants::FIB_HASH_MUL_32)
                        >> 24) as usize;
                    let cached = class_vid_cache[slot];
                    let ok = if cached.0 == vid {
                        cached.1 != 0
                    } else {
                        let r = cold_buf_matches_class_value(buf.attr_value_at(vid), subj);
                        class_vid_cache[slot] = (vid, u8::from(r));
                        r
                    };
                    if ok
                        && (steps.len() == 1
                            || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
                    {
                        return Some(Some(Handle::from_raw(node_idx)));
                    }
                    continue;
                }
                if cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                    && (steps.len() == 1
                        || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
                {
                    return Some(Some(Handle::from_raw(node_idx)));
                }
            }
            return Some(None);
        }
    }

    if let Some(want_tid) = subj.tag_id {
        let want_tid_u16 = want_tid as u16;
        let has_zero_sentinel =
            want_tid_u16 > 0 && !buf.tag_names.is_empty() && buf.tag_names.get(0).is_empty();
        if has_zero_sentinel {
            let mut found = None;
            cold_buf_visit_tag_u16(tag_ids, want_tid_u16, |idx| {
                if cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                    && (steps.len() == 1
                        || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
                {
                    found = Some(Handle::from_raw(idx as u32));
                    return true;
                }
                false
            });
            return Some(found);
        }
        for (idx, &kn) in kind_ns.iter().enumerate().skip(1) {
            if (kn & 0x0F) == crate::core::ELEMENT_NODE
                && tag_ids[idx] == want_tid_u16
                && cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                && (steps.len() == 1
                    || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
            {
                return Some(Some(Handle::from_raw(idx as u32)));
            }
        }
    } else {
        for (idx, &kn) in kind_ns.iter().enumerate().skip(1) {
            if (kn & 0x0F) == crate::core::ELEMENT_NODE
                && cold_buf_matches_step(buf, idx, subj, id_nid, class_nid, Some(&mut nth_memo))
                && (steps.len() == 1
                    || cold_buf_match_chain(buf, idx, &steps, 1, id_nid, class_nid))
            {
                return Some(Some(Handle::from_raw(idx as u32)));
            }
        }
    }
    Some(None)
}

#[cfg(feature = "full-dom")]
fn collect_matched_candidates(
    tree: &Tree,
    selectors: &[Complex],
    tails: &[&Compound],
    id_seed: Option<&Compound>,
    tag_seed: Option<&[&Compound]>,
    mut admitted_nodes: Option<&mut Vec<Handle>>,
) -> Vec<Handle> {
    if admitted_nodes.is_none() {
        if let [selector] = selectors {
            if let Some(fast) = try_collect_cold_soa_buf(tree, selector) {
                return fast;
            }
            let tail = tails[0];
            if selector.rest.is_empty() {
                if let Some(fast) = collect_simple_class_not_candidates(tree, tail) {
                    return fast;
                }
            }
            let _ancestor_memo = AncestorMemoScope::new();
            let nav = LiveNavigator(tree);
            let mut matched = Vec::new();
            tree.visit_document_elements(|h| {
                if matches_element_compound(&nav, h, tail)
                    && continue_chain(&nav, h, selector, selector.rest.len(), None)
                {
                    matched.push(h);
                }
            });
            return matched;
        }
        let _ancestor_memo = AncestorMemoScope::new();
        let nav = LiveNavigator(tree);
        let mut matched = Vec::new();
        tree.visit_document_elements(|h| {
            for (selector, tail) in selectors.iter().zip(tails) {
                if matches_element_compound(&nav, h, tail)
                    && continue_chain(&nav, h, selector, selector.rest.len(), None)
                {
                    matched.push(h);
                    break;
                }
            }
        });
        return matched;
    }
    let _ancestor_memo = AncestorMemoScope::new();
    let nav = LiveNavigator(tree);
    let mut matched = Vec::new();
    tree.visit_document_elements(|h| {
        if !tail_seed_matches(tree, h, tails, id_seed, tag_seed) {
            return;
        }
        let mut admitted = false;
        for (selector, tail) in selectors.iter().zip(tails) {
            if !compound_classes_match(tree, h, tail) {
                continue;
            }
            admitted = true;
            // The walk supplied an element and the class admission
            // already tested the rightmost classes.
            if matches_compound_fields::<false, false, false>(&nav, h, tail)
                && continue_chain(&nav, h, selector, selector.rest.len(), None)
            {
                matched.push(h);
                break;
            }
        }
        if let Some(nodes) = admitted_nodes.as_deref_mut().filter(|_| admitted) {
            nodes.push(h);
        }
    });
    matched
}

#[cfg(feature = "full-dom")]
impl Tree {
    fn visit_document_elements(&self, mut visit: impl FnMut(Handle)) {
        if self.is_unmutated_preorder() {
            let kind_ns = &self.buf.kind_ns;
            for (idx, &kn) in kind_ns.iter().enumerate() {
                if (kn & 0x0F) == crate::core::ELEMENT_NODE {
                    visit(Handle::from_raw(idx as u32));
                }
            }
            return;
        }
        let mut stack = vec![self.root()];
        while let Some(node) = stack.pop() {
            if self.node_type(node) == NodeType::Element {
                visit(node);
            }
            let base = stack.len();
            self.for_each_light_child(node, |child| stack.push(child));
            stack[base..].reverse();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_bulk_has(
        &self,
        root: Handle,
        anchor: &Compound,
        witness: &Compound,
        relationship: nwsapi_has::Relationship,
        attributes: u8,
        dense_inverse: bool,
        host_policy_eligible: bool,
    ) -> Candidates {
        let mut anchors = Vec::new();
        let mut witnesses = Vec::new();
        self.some_descendant(root, |h| {
            if compound_class_attr_match(self, h, anchor) {
                anchors.push(h);
            }
            if compound_class_attr_match(self, h, witness) {
                witnesses.push(h);
            }
            false
        });
        Candidates::BulkHas {
            anchors,
            witnesses,
            relationship,
            attributes,
            dense_inverse,
            host_policy_eligible,
            siblings: std::cell::Cell::new(None),
        }
    }

    fn query_scoped_bulk_has(&self, root: Handle, selectors: &PreparedList) -> Option<Vec<Handle>> {
        let (anchor, witness, relationship, attributes, dense_inverse) =
            class_has_parts(&selectors.selectors)?;
        Some(
            self.collect_bulk_has(
                root,
                anchor,
                witness,
                relationship,
                attributes,
                dense_inverse,
                self.node_type(root) == NodeType::Document,
            )
            .select(self, selectors),
        )
    }

    pub(super) fn element_attr_bloom(&self, node: Handle) -> u64 {
        let mut bloom = 0_u64;
        self.for_each_attr(node, |name, _| {
            bloom |= nwsapi_has::simd::attr_bloom_bits(name);
        });
        bloom
    }

    #[inline]
    pub(super) fn with_ready_soa_snapshot<R>(
        &self,
        f: impl FnOnce(&super::tree::SoaSnapshot) -> R,
    ) -> Option<R> {
        let qc = self.qcache.borrow();
        let snap = qc.soa.ready_ref(self.version)?;
        Some(f(snap))
    }

    pub(super) fn soa_snapshot_if_hot(&self) -> Option<std::rc::Rc<super::tree::SoaSnapshot>> {
        let threshold = if self.node_count() >= 256 { 4 } else { 2 };
        let action = self
            .qcache
            .borrow_mut()
            .soa
            .record_query(self.version, threshold);
        match action {
            super::tree::SoaQueryAction::SkipCold => None,
            super::tree::SoaQueryAction::BuildNow => Some(self.soa_snapshot()),
            super::tree::SoaQueryAction::Hit(hit) => Some(hit),
        }
    }

    /// Fast linear preorder `SoaSnapshot` builder for unmutated parsed trees:
    /// skips all text/comment nodes in a single pass, packs all 18 fixed-width
    /// columns into 1 single `SoaSlab` allocation, and uses zero-String-alloc
    /// arena tables (`1,261` objects / `902 KB` / `~500 µs` → `~15` objects / `~60-90 µs`).
    fn soa_snapshot_preorder_fast(&self) -> super::tree::SoaSnapshot {
        #[derive(Clone, Copy)]
        struct PreorderFrame {
            buf_idx: i32,
            dense_idx: u32,
            child_bloom: u64,
            last_child_dense: u32,
        }

        let buf = &self.buf;
        let kind_ns = &buf.kind_ns;
        let buf_len = kind_ns.len();
        let elem_count = if buf.has_parse_indices
            && buf.tag_names.len() <= 64
            && !buf.tag_names.is_empty()
            && buf.tag_names.get(0).is_empty()
        {
            let c: usize = buf.tag_counts[1..buf.tag_names.len()]
                .iter()
                .map(|&n| n as usize)
                .sum();
            debug_assert_eq!(
                c,
                kind_ns
                    .iter()
                    .skip(1)
                    .filter(|&&kn| (kn & 0x0F) == crate::core::ELEMENT_NODE)
                    .count()
            );
            c
        } else {
            kind_ns
                .iter()
                .skip(1)
                .filter(|&&kn| (kn & 0x0F) == crate::core::ELEMENT_NODE)
                .count()
        };

        let mut slab = super::tree::SoaSlab::new_zeroed(elem_count, self.next_handle as usize);
        let buf_attr_len = buf.attr_names.len();
        let has_pfx = buf.has_attr_prefixes();
        let need_attr_bloom = buf.has_non_html || has_pfx || buf_attr_len > 63;
        if need_attr_bloom {
            slab.alloc_attr_bloom();
        }
        let mut tags = super::tree::ScalarTable::with_capacity(
            buf.tag_names.len().max(16),
            buf.tag_names.arena.len().max(128),
        );
        let mut ids =
            super::tree::ScalarTable::with_capacity((elem_count / 4).max(16), elem_count * 4);
        let mut classes = super::tree::ClassTable::with_capacity(64, 1024);
        let mut attr_names = super::tree::AttrPresenceTable::with_capacity(
            buf_attr_len.clamp(16, 63),
            buf.attr_names.arena.len().max(256),
        );

        let mut buf_attr_bloom: smallvec::SmallVec<[u64; 64]> = if need_attr_bloom {
            let mut v = smallvec::SmallVec::with_capacity(buf_attr_len);
            for name in buf.attr_names.iter() {
                v.push(nwsapi_has::simd::attr_bloom_bits(name));
            }
            v
        } else {
            smallvec::SmallVec::new()
        };
        let mut buf_attr_bit: smallvec::SmallVec<[u64; 64]> =
            smallvec::smallvec![0u64; buf_attr_len];
        let mut buf_attr_seen: smallvec::SmallVec<[bool; 64]> = if need_attr_bloom {
            smallvec::smallvec![false; buf_attr_len]
        } else {
            for (nidx, slot) in buf_attr_bit.iter_mut().enumerate() {
                let name = buf.attr_names.get(nidx);
                if !name.is_empty() {
                    *slot = attr_names.intern(name);
                }
            }
            smallvec::SmallVec::new()
        };
        let buf_id_nid = buf.id_attr_nid;
        let buf_class_nid = buf.class_attr_nid;
        let id_nid_raw = buf_id_nid.unwrap_or(u32::MAX);
        let cls_nid_raw = buf_class_nid.unwrap_or(u32::MAX);

        let buf_tag_len = buf.tag_names.len();
        let mut buf_tag_to_soa: smallvec::SmallVec<[u32; 64]> =
            smallvec::smallvec![0u32; buf_tag_len];
        let mut buf_tag_bloom: smallvec::SmallVec<[u64; 64]> =
            smallvec::smallvec![0u64; buf_tag_len];

        let mut open_stack: smallvec::SmallVec<[PreorderFrame; 32]> = smallvec::SmallVec::new();
        let mut class_vid_cache: [(u32, u64, u64, u64, u64); 256] = [(u32::MAX, 0, 0, 0, 0); 256];
        let mut root_last_elem = nwsapi_has::simd::NO_PARENT;
        let mut cur_dense = 0usize;

        let tag_ids_buf = &buf.tag_id;
        let links_buf = &buf.links;
        let payloads = &buf.payload;
        let attr_counts = &buf.attr_count;
        let attr_name_ids = &buf.attr_name_id;
        let attr_value_ids = &buf.attr_value_id;

        {
            let cols = slab.columns_mut();
            let _ = &mut buf_attr_bloom;
            for ni in 1..buf_len {
                if (kind_ns[ni] & 0x0F) != crate::core::ELEMENT_NODE {
                    continue;
                }
                let parent_ni = links_buf[ni].parent;
                // Pop completed ancestor frames until top matches `parent_ni` (or empty if root child).
                while let Some(top) = open_stack.last() {
                    if top.buf_idx == parent_ni {
                        break;
                    }
                    let done = open_stack.pop().expect("non-empty");
                    cols.subtree_end[done.dense_idx as usize] = cur_dense as u32;
                }

                let idx = cur_dense;
                let idx_u32 = idx as u32;
                cur_dense += 1;

                let (parent_dense, prev_sib, anc_bloom) =
                    if let Some(pframe) = open_stack.last_mut() {
                        let prev = pframe.last_child_dense;
                        pframe.last_child_dense = idx_u32;
                        (pframe.dense_idx, prev, pframe.child_bloom)
                    } else {
                        let prev = root_last_elem;
                        root_last_elem = idx_u32;
                        (nwsapi_has::simd::NO_PARENT, prev, 0u64)
                    };

                let btid = tag_ids_buf[ni] as usize;
                let mut tid = buf_tag_to_soa[btid];
                let mut tb = buf_tag_bloom[btid];
                if tid == 0 {
                    let raw = buf.tag_names.get(btid);
                    if raw.bytes().any(|b| b.is_ascii_uppercase()) {
                        let lower = raw.to_ascii_lowercase();
                        tid = tags.intern(&lower);
                        tb = nwsapi_has::simd::bloom_hash_token(b't', &lower);
                    } else {
                        tid = tags.intern(raw);
                        tb = nwsapi_has::simd::bloom_hash_token(b't', raw);
                    }
                    buf_tag_to_soa[btid] = tid;
                    buf_tag_bloom[btid] = tb;
                }

                let mut id_v: Option<&str> = None;
                let mut cls_vid: Option<u32> = None;
                let mut a_bloom = 0_u64;
                let mut a_pres = 0_u64;
                let a_start = payloads[ni];
                if a_start >= 0 {
                    let start_u = a_start as usize;
                    let end_u = start_u + usize::from(attr_counts[ni]);
                    if need_attr_bloom {
                        for ai in start_u..end_u {
                            let nid = u32::from(attr_name_ids[ai]);
                            let pfx = if has_pfx { buf.attr_prefix_at(ai) } else { "" };
                            if pfx.is_empty() {
                                let nidx = nid as usize;
                                a_bloom |= buf_attr_bloom[nidx];
                                if !buf_attr_seen[nidx] {
                                    buf_attr_seen[nidx] = true;
                                    buf_attr_bit[nidx] =
                                        attr_names.intern(buf.attr_names.get(nidx));
                                }
                                a_pres |= buf_attr_bit[nidx];
                                if nid == id_nid_raw && id_v.is_none() {
                                    id_v = Some(buf.attr_value_at(attr_value_ids[ai]));
                                } else if nid == cls_nid_raw && cls_vid.is_none() {
                                    cls_vid = Some(attr_value_ids[ai]);
                                }
                            } else {
                                let local = buf.attr_names.get(nid as usize);
                                let mut q = String::with_capacity(pfx.len() + 1 + local.len());
                                q.push_str(pfx);
                                q.push(':');
                                q.push_str(local);
                                a_bloom |= nwsapi_has::simd::attr_bloom_bits(&q);
                            }
                        }
                    } else {
                        for ai in start_u..end_u {
                            let nid = u32::from(attr_name_ids[ai]);
                            a_pres |= buf_attr_bit[nid as usize];
                            if nid == id_nid_raw && id_v.is_none() {
                                id_v = Some(buf.attr_value_at(attr_value_ids[ai]));
                            } else if nid == cls_nid_raw && cls_vid.is_none() {
                                cls_vid = Some(attr_value_ids[ai]);
                            }
                        }
                    }
                }

                let id_id = match id_v.filter(|v| !v.is_empty()) {
                    Some(v) => ids.intern(v),
                    None => 0,
                };
                let (c_bloom, c_bits_lo, c_bits_hi, anc_cls_bloom) = match cls_vid {
                    Some(vid) => {
                        let slot = (vid.wrapping_mul(2_654_435_761) >> 24) as usize;
                        let cached = class_vid_cache[slot];
                        if cached.0 == vid {
                            (cached.1, cached.2, cached.3, cached.4)
                        } else {
                            let res = classes.intern_tokens_128(buf.attr_value_at(vid), true);
                            class_vid_cache[slot] = (vid, res.0, res.1, res.2, res.3);
                            res
                        }
                    }
                    None => (0, 0, 0, 0),
                };

                let mut node_self_bloom = tb | anc_cls_bloom;
                if let Some(idv) = id_v.filter(|v| !v.is_empty()) {
                    node_self_bloom |= nwsapi_has::simd::bloom_hash_token(b'i', idv);
                }

                cols.handles[idx] = ni as u32;
                cols.parent_idx[idx] = parent_dense;
                cols.prev_sib_idx[idx] = prev_sib;
                if tid < 255 {
                    cols.tag_id_u8[idx] = tid as u8;
                    if !cols.tag_id_u32.is_empty() {
                        cols.tag_id_u32[idx] = tid;
                    }
                } else {
                    cols.tag_id_u8[idx] = nwsapi_has::simd::TAG_U8_ESCAPE;
                    if cols.tag_id_u32.is_empty() {
                        *cols.tag_id_u32 = cols.tag_id_u8.iter().map(|&b| u32::from(b)).collect();
                    }
                    cols.tag_id_u32[idx] = tid;
                }
                cols.id_id[idx] = id_id;
                #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
                {
                    cols.class_bloom[idx] = c_bloom;
                }
                #[cfg(not(all(
                    feature = "jit",
                    any(target_arch = "aarch64", target_arch = "x86_64")
                )))]
                let _ = c_bloom;
                cols.class_bits[idx] = c_bits_lo;
                if c_bits_hi != 0 || !cols.class_bits_hi.is_empty() {
                    if cols.class_bits_hi.is_empty() {
                        cols.class_bits_hi.resize(elem_count, 0);
                    }
                    cols.class_bits_hi[idx] = c_bits_hi;
                }
                cols.ancestor_bloom_lo[idx] = anc_bloom as u32;
                cols.ancestor_bloom_hi[idx] = (anc_bloom >> 32) as u32;
                if !cols.attr_bloom.is_empty() {
                    cols.attr_bloom[idx] = a_bloom;
                }
                cols.attr_presence[idx] = a_pres;

                open_stack.push(PreorderFrame {
                    buf_idx: ni as i32,
                    dense_idx: idx_u32,
                    child_bloom: anc_bloom | node_self_bloom,
                    last_child_dense: nwsapi_has::simd::NO_PARENT,
                });
            }

            // Drain remaining open frames.
            while let Some(done) = open_stack.pop() {
                cols.subtree_end[done.dense_idx as usize] = cur_dense as u32;
            }
        }

        super::tree::SoaSnapshot {
            slab,
            tags,
            ids,
            classes,
            attr_names,
            has_non_html_elements: buf.has_non_html,
            tag_postings: std::cell::OnceCell::new(),
            id_postings: std::cell::OnceCell::new(),
            class_postings: std::cell::OnceCell::new(),
            child_index_col: std::cell::OnceCell::new(),
            child_count_col: std::cell::OnceCell::new(),
            handle_to_dense: std::cell::OnceCell::new(),
            tag_id_cache: std::cell::OnceCell::new(),
            class_bits_lo32_cache: std::cell::OnceCell::new(),
            tag_rel: std::cell::OnceCell::new(),
            #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
            attr_bloom_fallback: std::cell::OnceCell::new(),
        }
    }

    pub(super) fn soa_snapshot(&self) -> std::rc::Rc<super::tree::SoaSnapshot> {
        enum SoaFrame {
            Visit(Handle, u32, u32, u32, u64),
            Close(usize),
        }
        if let Some(hit) = self.qcache.borrow_mut().soa.cached(self.version) {
            return hit;
        }
        if self.is_unmutated_preorder() && self.is_unmutated_attrs() {
            let snapshot = std::rc::Rc::new(self.soa_snapshot_preorder_fast());
            self.qcache
                .borrow_mut()
                .soa
                .install(self.version, std::rc::Rc::clone(&snapshot));
            return snapshot;
        }

        // General path for mutated/template/overlay trees: count elements first,
        // then populate a single contiguous `SoaSlab`.
        let mut elem_count = 0usize;
        {
            let mut count_stack = vec![self.root()];
            while let Some(n) = count_stack.pop() {
                if self.node_type(n) == NodeType::Element {
                    elem_count += 1;
                }
                self.for_each_light_child(n, |c| count_stack.push(c));
            }
        }

        let mut slab = super::tree::SoaSlab::new_zeroed(elem_count, self.next_handle as usize);
        slab.alloc_attr_bloom();
        let mut snapshot = super::tree::SoaSnapshot {
            slab,
            tags: super::tree::ScalarTable::with_capacity(
                self.buf.tag_names.len().max(16),
                self.buf.tag_names.arena.len().max(128),
            ),
            ids: super::tree::ScalarTable::with_capacity((elem_count / 4).max(16), elem_count * 4),
            classes: super::tree::ClassTable::with_capacity(64, 1024),
            attr_names: super::tree::AttrPresenceTable::with_capacity(64, 512),
            has_non_html_elements: false,
            tag_postings: std::cell::OnceCell::new(),
            id_postings: std::cell::OnceCell::new(),
            class_postings: std::cell::OnceCell::new(),
            child_index_col: std::cell::OnceCell::new(),
            child_count_col: std::cell::OnceCell::new(),
            handle_to_dense: std::cell::OnceCell::new(),
            tag_id_cache: std::cell::OnceCell::new(),
            class_bits_lo32_cache: std::cell::OnceCell::new(),
            tag_rel: std::cell::OnceCell::new(),
            #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
            attr_bloom_fallback: std::cell::OnceCell::new(),
        };

        let units_empty = !self.has_attribute_units();
        let buf_attr_bloom: Vec<u64> = self
            .buf
            .attr_names
            .iter()
            .map(nwsapi_has::simd::attr_bloom_bits)
            .collect();
        let mut buf_attr_bit: Vec<u64> = vec![0; self.buf.attr_names.len()];
        let mut buf_attr_seen: Vec<bool> = vec![false; self.buf.attr_names.len()];
        let buf_id_nid = self.buf.id_attr_nid;
        let buf_class_nid = self.buf.class_attr_nid;
        let has_pfx = self.buf.has_attr_prefixes();
        let mut buf_tag_to_soa: Vec<u32> = vec![0; self.buf.tag_names.len()];
        let mut buf_tag_bloom: Vec<u64> = vec![0; self.buf.tag_names.len()];
        let mut last_child_elem: Vec<u32> = vec![nwsapi_has::simd::NO_PARENT; elem_count];
        let mut root_last_elem = nwsapi_has::simd::NO_PARENT;
        let mut cur_dense = 0usize;

        let mut stack = vec![SoaFrame::Visit(
            self.root(),
            nwsapi_has::simd::NO_PARENT,
            0_u32,
            0_u32,
            0_u64,
        )];
        while let Some(frame) = stack.pop() {
            match frame {
                SoaFrame::Close(idx) => {
                    snapshot.slab.subtree_end_mut()[idx] = cur_dense as u32;
                }
                SoaFrame::Visit(node, parent_dense, _child_idx, _child_cnt, anc_bloom) => {
                    let (child_parent, child_bloom) = if self.node_type(node) == NodeType::Element {
                        let idx = cur_dense;
                        let idx_u32 = idx as u32;
                        cur_dense += 1;
                        snapshot.slab.handles_mut()[idx] = node.raw();
                        snapshot.slab.parent_idx_mut()[idx] = parent_dense;
                        let prev_sib = if parent_dense == nwsapi_has::simd::NO_PARENT {
                            let prev = root_last_elem;
                            root_last_elem = idx_u32;
                            prev
                        } else {
                            let slot = &mut last_child_elem[parent_dense as usize];
                            let prev = *slot;
                            *slot = idx_u32;
                            prev
                        };
                        snapshot.slab.prev_sib_idx_mut()[idx] = prev_sib;

                        let is_buf_fast =
                            !self.is_new(node) && !self.has_attrs_overlay(node) && units_empty;
                        let (
                            tag_id,
                            tag_bloom,
                            id_val,
                            id_scalar,
                            class_val,
                            class_scalar,
                            a_bloom,
                            a_pres,
                        ) = if is_buf_fast {
                            let ni = node.idx();
                            if self.buf.ns_at(ni) != 0 {
                                snapshot.has_non_html_elements = true;
                            }
                            let btid = self.buf.tag_id[ni] as usize;
                            let mut tid = buf_tag_to_soa[btid];
                            let mut tb = buf_tag_bloom[btid];
                            if tid == 0 {
                                let raw = self.buf.tag_names.get(btid);
                                tid = snapshot.intern_tag(Some(raw));
                                tb = if raw.bytes().any(|b| b.is_ascii_uppercase()) {
                                    nwsapi_has::simd::bloom_hash_token(
                                        b't',
                                        &raw.to_ascii_lowercase(),
                                    )
                                } else {
                                    nwsapi_has::simd::bloom_hash_token(b't', raw)
                                };
                                buf_tag_to_soa[btid] = tid;
                                buf_tag_bloom[btid] = tb;
                            }
                            let mut id_v: Option<&str> = None;
                            let mut cls_v: Option<&str> = None;
                            let mut ab = 0_u64;
                            let mut ap = 0_u64;
                            let a_start = self.buf.payload[ni];
                            if a_start >= 0 {
                                let start_u = a_start as usize;
                                let end_u = start_u + self.buf.attr_count[ni] as usize;
                                for ai in start_u..end_u {
                                    let nid = u32::from(self.buf.attr_name_id[ai]);
                                    let pfx = if has_pfx {
                                        self.buf.attr_prefix_at(ai)
                                    } else {
                                        ""
                                    };
                                    if pfx.is_empty() {
                                        let nidx = nid as usize;
                                        ab |= buf_attr_bloom[nidx];
                                        if !buf_attr_seen[nidx] {
                                            buf_attr_seen[nidx] = true;
                                            buf_attr_bit[nidx] = snapshot
                                                .attr_names
                                                .intern(self.buf.attr_names.get(nidx));
                                        }
                                        ap |= buf_attr_bit[nidx];
                                        if id_v.is_none() && buf_id_nid == Some(nid) {
                                            id_v = Some(
                                                self.buf.attr_value_at(self.buf.attr_value_id[ai]),
                                            );
                                        } else if cls_v.is_none() && buf_class_nid == Some(nid) {
                                            cls_v = Some(
                                                self.buf.attr_value_at(self.buf.attr_value_id[ai]),
                                            );
                                        }
                                    } else {
                                        let local = self.buf.attr_names.get(nid as usize);
                                        let mut q =
                                            String::with_capacity(pfx.len() + 1 + local.len());
                                        q.push_str(pfx);
                                        q.push(':');
                                        q.push_str(local);
                                        ab |= nwsapi_has::simd::attr_bloom_bits(&q);
                                    }
                                }
                            }
                            (tid, tb, id_v, true, cls_v, true, ab, ap)
                        } else {
                            if self.namespace(node) != super::tree::Namespace::Html {
                                snapshot.has_non_html_elements = true;
                            }
                            let tag_scalar = self.local_name_scalar(node);
                            let tid = snapshot.intern_tag(tag_scalar);
                            let tb = tag_scalar.map_or(0, |t| {
                                if t.bytes().any(|b| b.is_ascii_uppercase()) {
                                    nwsapi_has::simd::bloom_hash_token(
                                        b't',
                                        &t.to_ascii_lowercase(),
                                    )
                                } else {
                                    nwsapi_has::simd::bloom_hash_token(b't', t)
                                }
                            });
                            let id_v = self.get_attribute_ns_borrowed(node, None, "id");
                            let id_sc = id_v.is_none() || self.attribute_is_scalar(node, "id");
                            let cls_v = self.get_attribute_ns_borrowed(node, None, "class");
                            let cls_sc = cls_v.is_none() || self.attribute_is_scalar(node, "class");
                            let mut ab = 0_u64;
                            let mut ap = 0_u64;
                            self.for_each_attr_namespace(node, |ns, pfx, local, _, _| {
                                if pfx.is_empty() {
                                    ab |= nwsapi_has::simd::attr_bloom_bits(local);
                                    if ns.is_none() {
                                        ap |= snapshot.attr_names.intern(local);
                                    }
                                } else {
                                    let mut q = String::with_capacity(pfx.len() + 1 + local.len());
                                    q.push_str(pfx);
                                    q.push(':');
                                    q.push_str(local);
                                    ab |= nwsapi_has::simd::attr_bloom_bits(&q);
                                }
                            });
                            (tid, tb, id_v, id_sc, cls_v, cls_sc, ab, ap)
                        };

                        snapshot.slab.set_tag_id(idx, tag_id);
                        let id_id = snapshot.intern_id(id_val, id_scalar);
                        snapshot.slab.id_id_mut()[idx] = id_id;
                        let (c_bloom, c_bits_lo, c_bits_hi, anc_cls_bloom) =
                            if let Some(cv) = class_val {
                                snapshot.intern_class_tokens_128(cv, class_scalar)
                            } else {
                                (0, 0, 0, 0)
                            };
                        snapshot.slab.set_class_bloom(idx, c_bloom);
                        snapshot.slab.class_bits_mut()[idx] = c_bits_lo;
                        snapshot.slab.set_class_bits_hi(idx, c_bits_hi);
                        snapshot.slab.ancestor_bloom_lo_mut()[idx] = anc_bloom as u32;
                        snapshot.slab.ancestor_bloom_hi_mut()[idx] = (anc_bloom >> 32) as u32;
                        snapshot.slab.set_attr_bloom(idx, a_bloom);
                        snapshot.slab.attr_presence_mut()[idx] = a_pres;
                        stack.push(SoaFrame::Close(idx));

                        let mut node_self_bloom = tag_bloom | anc_cls_bloom;
                        if let Some(idv) = id_val.filter(|idv| !idv.is_empty()) {
                            node_self_bloom |= nwsapi_has::simd::bloom_hash_token(b'i', idv);
                        }
                        (idx_u32, anc_bloom | node_self_bloom)
                    } else {
                        (nwsapi_has::simd::NO_PARENT, anc_bloom)
                    };
                    let base = stack.len();
                    let mut elem_count = 0_u32;
                    self.for_each_light_child(node, |child| {
                        let c_idx = if self.node_type(child) == NodeType::Element {
                            elem_count += 1;
                            elem_count
                        } else {
                            0
                        };
                        stack.push(SoaFrame::Visit(child, child_parent, c_idx, 0, child_bloom));
                    });
                    for child_frame in &mut stack[base..] {
                        if let SoaFrame::Visit(_, _, c_idx, c_cnt, _) = child_frame {
                            if *c_idx != 0 {
                                *c_cnt = elem_count;
                            }
                        }
                    }
                    stack[base..].reverse();
                }
            }
        }
        let snapshot = std::rc::Rc::new(snapshot);
        self.qcache
            .borrow_mut()
            .soa
            .install(self.version, std::rc::Rc::clone(&snapshot));
        snapshot
    }

    #[cfg(all(test, feature = "html-parser"))]
    fn query_candidates(&self, source: &str, selectors: &[Complex]) -> std::rc::Rc<Candidates> {
        self.collect_query_candidates(CandidateKey::Source(source), selectors, None)
            .0
            .expect("source query returns candidates")
    }

    fn collect_query_candidates(
        &self,
        key: CandidateKey<'_>,
        selectors: &[Complex],
        prepared: Option<&PreparedList>,
    ) -> (Option<std::rc::Rc<Candidates>>, Option<Vec<Handle>>) {
        {
            let mut cache = self.query_candidates.borrow_mut();
            cache.sync(self.version);
            let cached = match key {
                CandidateKey::Source(source) => cache.entries.get(source),
                CandidateKey::Prepared(id) => cache.prepared_entries.get(&id),
            };
            if let Some(cached) = cached {
                if prepared.is_some() {
                    if let Candidates::Exact(ref nodes) = *cached.candidates {
                        return (None, Some(nodes.clone()));
                    }
                }
                return (Some(cached.candidates.clone()), None);
            }
        }

        let match_cold = prepared.is_some_and(PreparedList::begin_document_match);
        #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
        let batch_program = if match_cold {
            prepared.and_then(PreparedList::native_program_cached)
        } else {
            prepared.and_then(PreparedList::native_program)
        };

        // A rightmost class is a necessary condition for its selector-list arm.
        // Visiting each element once preserves document order and removes duplicates.
        let mut results = None;
        let precomputed_exact = prepared.and_then(|p| p.exact_deps.as_ref());
        let (candidates, compact_cls, compact_id, compact_attr) = if let Some(ed) =
            precomputed_exact
        {
            let tails: smallvec::SmallVec<[&Compound; 4]> = selectors
                .iter()
                .map(|selector| compound_at(selector, selector.rest.len()))
                .collect();
            let tag_seed = (tails.iter().all(|tail| tail.classes.is_empty())
                && tails.iter().all(|tail| tail.id.is_none())
                && tails.iter().all(|tail| tail.tag.is_some()))
            .then_some(tails.as_slice());
            let id_seed = (tails.len() == 1)
                .then_some(tails[0])
                .filter(|tail| tail.id.is_some());
            let snap = self.soa_snapshot_if_hot();
            #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
            let matched = snap
                .as_ref()
                .and_then(|s| {
                    batch_program
                        .as_deref()
                        .and_then(|program| {
                            prepared::native::filter_batch_range_with_snap(
                                program, selectors, self, None, s,
                            )
                        })
                        .or_else(|| {
                            prepared.and_then(|p| p.try_select_soa_simd_with_snap(self, None, s))
                        })
                })
                .unwrap_or_else(|| {
                    collect_matched_candidates(self, selectors, &tails, id_seed, tag_seed, None)
                });
            #[cfg(not(all(
                feature = "jit",
                any(target_arch = "aarch64", target_arch = "x86_64")
            )))]
            let matched = snap
                .as_ref()
                .and_then(|s| prepared.and_then(|p| p.try_select_soa_simd_with_snap(self, None, s)))
                .unwrap_or_else(|| {
                    collect_matched_candidates(self, selectors, &tails, id_seed, tag_seed, None)
                });
            if match_cold {
                // Gate `CandidateCache` on Query #2+: Query #1 returns `matched`
                // directly with zero throwaway `Rc` allocation.
                return (None, Some(matched));
            }
            (
                Candidates::Exact(matched),
                ed.classes.clone(),
                ed.ids.clone(),
                ed.attrs.clone(),
            )
        } else {
            let mut class_dependencies = rustc_hash::FxHashSet::default();
            let mut id_dependencies = rustc_hash::FxHashSet::default();
            let mut attr_dependencies = rustc_hash::FxHashSet::default();
            let cands = if prepared.is_none()
                && collect_exact_dependencies(
                    selectors,
                    &mut class_dependencies,
                    &mut id_dependencies,
                    &mut attr_dependencies,
                ) {
                let tails: smallvec::SmallVec<[&Compound; 4]> = selectors
                    .iter()
                    .map(|selector| compound_at(selector, selector.rest.len()))
                    .collect();
                let tag_seed = (tails.iter().all(|tail| tail.classes.is_empty())
                    && tails.iter().all(|tail| tail.id.is_none())
                    && tails.iter().all(|tail| tail.tag.is_some()))
                .then_some(tails.as_slice());
                let id_seed = (tails.len() == 1)
                    .then_some(tails[0])
                    .filter(|tail| tail.id.is_some());
                let matched =
                    collect_matched_candidates(self, selectors, &tails, id_seed, tag_seed, None);
                Candidates::Exact(matched)
            } else {
                class_dependencies.clear();
                id_dependencies.clear();
                attr_dependencies.clear();
                {
                    let tails: smallvec::SmallVec<[&Compound; 4]> = selectors
                        .iter()
                        .map(|selector| compound_at(selector, selector.rest.len()))
                        .collect();
                    let tag_seed = (tails.iter().all(|tail| tail.classes.is_empty())
                        && tails.iter().all(|tail| tail.id.is_none())
                        && tails.iter().all(|tail| tail.tag.is_some()))
                    .then_some(tails.as_slice());
                    let id_seed = (tails.len() == 1)
                        .then_some(tails[0])
                        .filter(|tail| tail.id.is_some());
                    if tails.iter().any(|tail| tail.classes.is_empty()) {
                        // This arm admits every element, so class changes cannot alter the union.
                        class_dependencies.clear();
                    } else {
                        for tail in &tails {
                            class_dependencies.extend(tail.classes.iter().cloned());
                        }
                    }
                    if let Some(tail) = id_seed {
                        id_dependencies.extend(tail.id.iter().cloned());
                    }
                    let mut nodes = Vec::new();
                    if match_cold {
                        results = Some(collect_matched_candidates(
                            self,
                            selectors,
                            &tails,
                            id_seed,
                            tag_seed,
                            Some(&mut nodes),
                        ));
                    } else {
                        self.visit_document_elements(|h| {
                            if tail_seed_matches(self, h, &tails, id_seed, tag_seed) {
                                nodes.push(h);
                            }
                        });
                    }
                    Candidates::Subjects(nodes)
                }
            };
            (
                cands,
                compact_deps(class_dependencies),
                compact_deps(id_dependencies),
                compact_deps(attr_dependencies),
            )
        };
        let candidates = std::rc::Rc::new(candidates);
        if candidates.len() <= 16_384 {
            let mut cache = self.query_candidates.borrow_mut();
            cache.sync(self.version);
            let entry = CachedCandidates {
                candidates: candidates.clone(),
                class_dependencies: compact_cls,
                id_dependencies: compact_id,
                attr_dependencies: compact_attr,
            };
            match key {
                CandidateKey::Source(source) => {
                    if cache.entries.len() == nwsapi_has::engine_constants::QCACHE_SLOTS {
                        cache.entries.clear();
                    }
                    cache.entries.insert(source.to_owned(), entry);
                }
                CandidateKey::Prepared(id) => {
                    if cache.prepared_entries.len() == nwsapi_has::engine_constants::QCACHE_SLOTS {
                        cache.prepared_entries.clear();
                        for slot in &mut cache.prepared_exact_fast {
                            slot.0 = 0;
                            slot.1.clear();
                        }
                    }
                    if prepared.is_some_and(|p| p.positions.is_none())
                        && self.bulk_has_planner.is_none()
                        && self.selector_config().ids_dupes
                    {
                        if let Candidates::Exact(ref nodes) = *entry.candidates {
                            let slot = (id as usize) & nwsapi_has::engine_constants::QCACHE_MASK;
                            cache.prepared_exact_fast[slot] = (id, nodes.clone());
                        }
                    }
                    cache.prepared_entries.insert(id, entry);
                }
            }
        }
        (Some(candidates), results)
    }
}

thread_local! {
    static SHARED_PARSE_CACHE: std::cell::RefCell<
        lru::LruCache<std::rc::Rc<str>, std::rc::Rc<PreparedList>, rustc_hash::FxBuildHasher>,
    > = std::cell::RefCell::new(lru::LruCache::with_hasher(
        std::num::NonZeroUsize::new(2048).expect("non-zero shared parse cache capacity"),
        rustc_hash::FxBuildHasher,
    ));
}

pub(super) fn parse_selector_shared(
    selector: &str,
) -> (std::rc::Rc<str>, std::rc::Rc<PreparedList>) {
    SHARED_PARSE_CACHE.with(|shared| {
        let mut pool = shared.borrow_mut();
        if let Some((k, v)) = pool.get_key_value(selector) {
            return (std::rc::Rc::clone(k), std::rc::Rc::clone(v));
        }
        // A selector with CSS escapes goes through the UTF-16 parser, which decodes them
        // (the scalar tokenizer would split `.md\:flex` at the `:`). The binding already
        // routes escaped JS selectors there, so both APIs read escapes the same way.
        let source = source::normalize_str(selector, source::Mode::Dom);
        let list = std::rc::Rc::new(PreparedList::new(
            if source.contains('\\') {
                units::list(&source.encode_utf16().collect::<Vec<_>>())
            } else {
                parse_selector_list_str(&source)
            },
            selector.len(),
        ));
        let key: std::rc::Rc<str> = std::rc::Rc::from(selector);
        pool.put(std::rc::Rc::clone(&key), std::rc::Rc::clone(&list));
        (key, list)
    })
}

#[cfg(feature = "full-dom")]
impl Tree {
    /// Parse `selector` into its selector-list, memoized by string in `parse_cache`
    /// and shared across trees on the same thread via `SHARED_PARSE_CACHE`.
    fn parse_selector_cached_keyed(
        &self,
        selector: &str,
    ) -> (std::rc::Rc<str>, std::rc::Rc<PreparedList>) {
        if let Some(hit) = self.parse_cache.borrow_mut().get_with_key(selector) {
            return hit;
        }
        let (key, list) = parse_selector_shared(selector);
        let mut cache = self.parse_cache.borrow_mut();
        cache.retain_plan(
            self.selector_config,
            selector.len(),
            || std::rc::Rc::clone(&key),
            &list,
        );
        (key, list)
    }

    fn parse_selector_cached(&self, selector: &str) -> std::rc::Rc<PreparedList> {
        self.parse_selector_cached_keyed(selector).1
    }

    /// `element.matches(selector)`: `:scope` is `h` itself.
    pub fn matches(&self, h: Handle, selector: &str) -> bool {
        self.matches_scoped(h, selector, h)
    }

    /// Does `h` match `selector` with `scope` as the `:scope` element (an element-rooted
    /// query or `closest()` tests each candidate against the element it was called on)?
    pub fn matches_scoped(&self, h: Handle, selector: &str, scope: Handle) -> bool {
        // every `cx` reaching the matcher is a non-empty `Complex` (parse_selector_cached
        // drops empty/combinator-only segments). Re-parsing is avoided across an
        // element-loop `matches()` via the parse cache.
        self.parse_selector_cached(selector)
            .matches(self, h, Some(scope))
    }

    /// `element.closest(selector)`: the nearest inclusive element ancestor of `h` matching
    /// `selector`, with `h` as the `:scope` element.
    #[must_use]
    pub fn closest(&self, h: Handle, selector: &str) -> Option<Handle> {
        self.parse_selector_cached(selector).closest_from(self, h)
    }

    /// querySelectorAll, document-order, version-cached by selector string. Returns a
    /// shared `Rc<[Handle]>` so a cache hit (the common RTL repeated-query case) is a
    /// pointer bump — no Vec copy. Deref to `&[Handle]` for `.len()`/`[i]`/`.iter()`.
    pub fn query_selector_all(&self, selector: &str) -> std::rc::Rc<[Handle]> {
        {
            let mut cache = self.qcache.borrow_mut();
            cache.sync(self.version);
            if let Some(hit) = cache.map.get(selector) {
                return hit.clone();
            }
        }
        let (key, selectors) = self.parse_selector_cached_keyed(selector);
        let out = if self.selector_config.ids_dupes {
            let (candidates, cold_results) = self.collect_query_candidates(
                CandidateKey::Source(selector),
                &selectors.selectors,
                Some(&selectors),
            );
            cold_results.unwrap_or_else(|| {
                candidates
                    .expect("candidates present when cold_results is None")
                    .select(self, &selectors)
            })
        } else {
            selectors.select_from(self, self.root())
        };
        let rc: std::rc::Rc<[Handle]> = out.into();
        {
            let mut cache = self.qcache.borrow_mut();
            // Bound the cache (parity with the JS __selectorCache cap): once it grows
            // past CACHE_CAP distinct keys, clear it wholesale rather than grow
            // unbounded. A pathological caller cycling unique selectors can't leak.
            bounded_insert(&mut cache.map, key, rc.clone());
        }
        rc
    }

    pub fn query_selector(&self, selector: &str) -> Option<Handle> {
        {
            let mut cache = self.qcache.borrow_mut();
            cache.sync(self.version);
            if let Some(hit) = cache.map.get(selector) {
                return hit.first().copied();
            }
            if let Some(&hit) = cache.first.get(selector) {
                return hit;
            }
        }
        let first = self.query_selector_from(self.root(), selector, None);
        bounded_insert(
            &mut self.qcache.borrow_mut().first,
            selector.to_owned(),
            first,
        );
        first
    }

    pub(crate) fn query_selector_from(
        &self,
        root: Handle,
        selector: &str,
        scope: Option<Handle>,
    ) -> Option<Handle> {
        self.parse_selector_cached(selector)
            .first_from(self, root, scope)
    }

    /// Strict (`_checked`) variants: validate the selector first and return
    /// `Err(SelectorError)` for exactly the input Chrome 156's `querySelector` rejects with a
    /// `SyntaxError` (the stylesheet grammar of [`parse_for_cascade`]; P5b,
    /// miaskiewicz/turbo-dom#18), instead of the lenient "do my best / return nothing" of the
    /// infallible methods above. This is the opt-in parity path for consumers that want a typo'd or
    /// user-supplied selector to fail loudly rather than silently match nothing. On a
    /// valid selector they delegate to the (cached) lenient method — no extra matching
    /// cost beyond the one validation pass.
    ///
    /// # Errors
    /// Returns [`SelectorError`] when `selector` is malformed (unterminated `[...]`, an
    /// unexpected character, a dangling combinator or empty item, or a selector Chrome
    /// rejects: [`SelectorError::Invalid`]).
    pub fn query_selector_all_checked(
        &self,
        selector: &str,
    ) -> Result<std::rc::Rc<[Handle]>, SelectorError> {
        self.validate_selector(selector)?;
        Ok(self.query_selector_all(selector))
    }

    /// Strict `query_selector` — see [`Tree::query_selector_all_checked`].
    ///
    /// # Errors
    /// Returns [`SelectorError`] when `selector` is malformed.
    pub fn query_selector_checked(&self, selector: &str) -> Result<Option<Handle>, SelectorError> {
        self.validate_selector(selector)?;
        Ok(self.query_selector(selector))
    }

    /// Strict `matches` — see [`Tree::query_selector_all_checked`].
    ///
    /// # Errors
    /// Returns [`SelectorError`] when `selector` is malformed.
    pub fn matches_checked(&self, h: Handle, selector: &str) -> Result<bool, SelectorError> {
        self.validate_selector(selector)?;
        Ok(self.matches(h, selector))
    }

    /// Zero-allocation ID lookup without inserting into `qcache.id_map`
    /// (used by `PreparedList::first_from`, which caches under `first_prepared`).
    pub(super) fn find_element_by_id_uncached(&self, id: &str) -> Option<Handle> {
        if id.is_empty() {
            return None;
        }
        {
            let cache = self.qcache.borrow();
            if cache.version == self.version {
                if let Some(&hit) = cache.id_map.get(id) {
                    return hit;
                }
            }
        }
        if let Some(snap) = self.soa_snapshot_if_hot() {
            if let Some(iid) = snap.ids.get(id) {
                return snap
                    .id_posting(iid)
                    .first()
                    .map(|&d| Handle::from_raw(snap.handles()[d as usize]));
            }
            if !snap.ids.is_exact() {
                return self.scan_element_by_id_slow(id);
            }
            return None;
        }
        if self.is_unmutated_preorder() && self.is_unmutated_attrs() {
            let buf = &self.buf;
            if buf.has_parse_indices {
                for &(ni, vid) in &buf.id_nodes {
                    if buf.attr_value_at(vid) == id {
                        return Some(Handle::from_raw(ni));
                    }
                }
                return None;
            }
            if let Some(id_nid) = buf.id_attr_nid {
                let kind_ns = &buf.kind_ns;
                let payloads = &buf.payload;
                let attr_counts = &buf.attr_count;
                let attr_name_ids = &buf.attr_name_id;
                let attr_value_ids = &buf.attr_value_id;
                let has_pfx = buf.has_attr_prefixes();
                for (idx, &kn) in kind_ns.iter().enumerate().skip(1) {
                    if (kn & 0x0F) != crate::core::ELEMENT_NODE {
                        continue;
                    }
                    let a_start = payloads[idx];
                    if a_start < 0 {
                        continue;
                    }
                    let s = a_start as usize;
                    let e = s + attr_counts[idx] as usize;
                    for ai in s..e {
                        if u32::from(attr_name_ids[ai]) == id_nid
                            && (!has_pfx || buf.attr_prefix_at(ai).is_empty())
                        {
                            if buf.attr_value_at(attr_value_ids[ai]) == id {
                                return Some(Handle::from_raw(idx as u32));
                            }
                            break;
                        }
                    }
                }
            }
            return None;
        }
        self.scan_element_by_id_slow(id)
    }

    /// getElementById, version-cached via zero-alloc `id_map`, backed by warm
    /// `SoaSnapshot::id_posting` or parse-time `buf.id_nodes` on miss.
    pub fn get_element_by_id(&self, id: &str) -> Option<Handle> {
        if id.is_empty() {
            return None;
        }
        {
            let mut cache = self.qcache.borrow_mut();
            cache.sync(self.version);
            if let Some(&hit) = cache.id_map.get(id) {
                return hit;
            }
        }
        let mut found = None;
        if let Some(snap) = self.soa_snapshot_if_hot() {
            if let Some(iid) = snap.ids.get(id) {
                if let Some(&d) = snap.id_posting(iid).first() {
                    found = Some(Handle::from_raw(snap.handles()[d as usize]));
                }
            } else if !snap.ids.is_exact() {
                found = self.scan_element_by_id_slow(id);
            }
        } else if self.is_unmutated_preorder() && self.is_unmutated_attrs() {
            let buf = &self.buf;
            if buf.has_parse_indices {
                for &(ni, vid) in &buf.id_nodes {
                    if buf.attr_value_at(vid) == id {
                        found = Some(Handle::from_raw(ni));
                        break;
                    }
                }
            } else if let Some(id_nid) = buf.id_attr_nid {
                let kind_ns = &buf.kind_ns;
                let payloads = &buf.payload;
                let attr_counts = &buf.attr_count;
                let attr_name_ids = &buf.attr_name_id;
                let attr_value_ids = &buf.attr_value_id;
                let has_pfx = buf.has_attr_prefixes();
                'scan: for (idx, &kn) in kind_ns.iter().enumerate().skip(1) {
                    if (kn & 0x0F) != crate::core::ELEMENT_NODE {
                        continue;
                    }
                    let a_start = payloads[idx];
                    if a_start < 0 {
                        continue;
                    }
                    let s = a_start as usize;
                    let e = s + attr_counts[idx] as usize;
                    for ai in s..e {
                        if u32::from(attr_name_ids[ai]) == id_nid
                            && (!has_pfx || buf.attr_prefix_at(ai).is_empty())
                        {
                            if buf.attr_value_at(attr_value_ids[ai]) == id {
                                found = Some(Handle::from_raw(idx as u32));
                                break 'scan;
                            }
                            break;
                        }
                    }
                }
            }
        } else {
            found = self.scan_element_by_id_slow(id);
        }
        {
            let mut cache = self.qcache.borrow_mut();
            bounded_insert(&mut cache.id_map, id.to_owned(), found);
        }
        found
    }

    fn scan_element_by_id_slow(&self, id: &str) -> Option<Handle> {
        let mut stack = vec![self.root()];
        while let Some(h) = stack.pop() {
            if self.node_type(h) == NodeType::Element
                && self.get_attribute_ns_borrowed(h, None, "id") == Some(id)
                && self.attribute_is_scalar(h, "id")
            {
                return Some(h);
            }
            let base = stack.len();
            self.for_each_light_child(h, |c| stack.push(c));
            stack[base..].reverse();
        }
        None
    }

    pub fn get_elements_by_tag_name(&self, tag: &str) -> Vec<Handle> {
        self.by_tag(None, tag)
    }
}

#[cfg(all(test, feature = "html-parser"))]
#[allow(clippy::all, clippy::pedantic, unused_variables, unused_mut)]
mod tests {
    use super::super::tree::Tree;
    use super::{
        class_has_parts, inclusive_ancestor_bloom, is_cacheable_exact_selector,
        parse_selector_list_str, required_ancestor_bloom, AncestorMemoScope, Candidates,
        LiveNavigator, Navigator,
    };

    #[test]
    fn qsa_compound_and_descendant() {
        let tree = Tree::parse(
            "<main class=grid><div class='card x'><span class=t>a</span></div><div class=card><b>b</b></div></main>",
        );
        assert_eq!(tree.query_selector_all("div.card").len(), 2);
        assert_eq!(tree.query_selector_all(".grid .t").len(), 1);
        assert_eq!(tree.query_selector_all("main > div").len(), 2);
        assert_eq!(tree.query_selector_all("main > span").len(), 0);
    }

    #[test]
    fn qsa_id_and_attr() {
        let tree = Tree::parse("<a id=home href='/x' data-k=v>hi</a><a href='/y'>z</a>");
        assert!(tree.query_selector("#home").is_some());
        assert_eq!(tree.query_selector_all("a[href]").len(), 2);
        assert_eq!(tree.query_selector_all("a[data-k=v]").len(), 1);
        assert_eq!(tree.query_selector_all("[data-k='v']").len(), 1);
    }

    #[test]
    fn attr_operators() {
        let tree = Tree::parse(
            "<a href='/docs/intro' lang='en-US' class='btn primary' data-x='foobar'>1</a>\
             <a href='/help' lang='en' class='btn' data-x='bazfoo'>2</a>",
        );
        assert_eq!(tree.query_selector_all("a[href^='/docs']").len(), 1);
        assert_eq!(tree.query_selector_all("a[href$='intro']").len(), 1);
        assert_eq!(tree.query_selector_all("a[data-x*='oba']").len(), 1); // foobar
        assert_eq!(tree.query_selector_all("a[class~='primary']").len(), 1);
        assert_eq!(tree.query_selector_all("a[class~='btn']").len(), 2);
        assert_eq!(tree.query_selector_all("a[lang|='en']").len(), 2); // en + en-US
        assert_eq!(tree.query_selector_all("a[href^='/x']").len(), 0);
    }

    #[test]
    fn get_element_by_id_caches_and_invalidates() {
        let mut tree = Tree::parse("<div id=a></div><div id=b></div>");
        let a = tree.get_element_by_id("a").unwrap(); // miss → walk → cache
        assert_eq!(tree.get_element_by_id("a"), Some(a)); // hit path
        assert_eq!(tree.get_element_by_id("missing"), None); // negative cached
        assert_eq!(tree.get_element_by_id("missing"), None); // hit of negative
                                                             // mutation bumps version → cache cleared, new id visible
        let root = tree.root();
        let c = tree.create_element("div");
        tree.set_attribute(c, "id", "c");
        tree.append_child(root, c);
        assert_eq!(tree.get_element_by_id("c"), Some(c));
    }

    #[test]
    fn cache_invalidates_on_mutation() {
        let mut tree = Tree::parse("<ul><li class=x>1</li></ul>");
        assert_eq!(tree.query_selector_all(".x").len(), 1);
        let ul = tree.get_elements_by_tag_name("ul")[0];
        let li = tree.create_element("li");
        tree.set_attribute(li, "class", "x");
        tree.append_child(ul, li);
        assert_eq!(tree.query_selector_all(".x").len(), 2); // cache cleared by version bump
    }

    #[test]
    fn document_candidates_survive_data_writes_and_follow_class_and_tree_changes() {
        let mut tree = Tree::parse(
            "<main><div class=a id=first><i class=b></i></div><div class=a id=second></div></main>",
        );
        let first = tree.get_element_by_id("first").unwrap();
        let second = tree.get_element_by_id("second").unwrap();
        let witness = tree.query_selector(".b").unwrap();
        let source = ".a[data-on]";
        let selectors = tree.parse_selector_cached(source);
        let candidates = tree.query_candidates(source, &selectors.selectors);
        assert!(matches!(&*candidates, Candidates::Exact(nodes) if nodes.is_empty()));
        assert!(tree.query_selector_all(source).is_empty());

        tree.set_attribute(second, "data-tick", "1");
        assert!(std::rc::Rc::ptr_eq(
            &candidates,
            &tree.query_candidates(source, &selectors.selectors)
        ));

        tree.set_attribute(second, "data-on", "");
        let after_data_on = tree.query_candidates(source, &selectors.selectors);
        assert!(!std::rc::Rc::ptr_eq(&candidates, &after_data_on));
        assert_eq!(&*tree.query_selector_all(source), &[second]);

        let bulk = ".a:has(> .b)";
        let bulk_parsed = tree.parse_selector_cached(bulk);
        assert!(matches!(
            &*tree.query_candidates(bulk, &bulk_parsed.selectors),
            Candidates::Exact(nodes) if nodes.as_slice() == [first]
        ));
        assert_eq!(&*tree.query_selector_all(bulk), &[first]);
        tree.append_child(second, witness);
        assert_eq!(&*tree.query_selector_all(bulk), &[second]);
        tree.set_attribute(second, "class", "other");
        let after_class = tree.query_candidates(source, &selectors.selectors);
        assert!(!std::rc::Rc::ptr_eq(&after_data_on, &after_class));
        tree.set_attribute(first, "data-pass", "");
        assert!(std::rc::Rc::ptr_eq(
            &after_class,
            &tree.query_candidates(source, &selectors.selectors)
        ));
        assert!(tree.query_selector_all(source).is_empty());
        assert!(tree.query_selector_all(bulk).is_empty());
    }

    #[test]
    fn candidate_cache_keeps_entries_when_unrelated_class_membership_is_unchanged() {
        let mut tree = Tree::parse(
            "<main class=root><div class='flag title' id=subject></div><i class=witness></i></main>",
        );
        let root = tree.query_selector("main").unwrap();
        let subject = tree.get_element_by_id("subject").unwrap();
        let selector = ".title";
        let parsed = tree.parse_selector_cached(selector);
        let before = tree.query_candidates(selector, &parsed.selectors);

        tree.set_attribute(root, "class", "root changed");
        let after = tree.query_candidates(selector, &parsed.selectors);
        assert!(std::rc::Rc::ptr_eq(&before, &after));
        assert_eq!(&*tree.query_selector_all(selector), &[subject]);

        let witness_query = ".flag:has(.witness)";
        let parsed_witness = tree.parse_selector_cached(witness_query);
        let before_witness = tree.query_candidates(witness_query, &parsed_witness.selectors);
        tree.set_attribute(subject, "class", "title");
        let after_witness = tree.query_candidates(witness_query, &parsed_witness.selectors);
        assert!(!std::rc::Rc::ptr_eq(&before_witness, &after_witness));
        assert!(tree.query_selector_all(witness_query).is_empty());
    }

    #[test]
    fn candidate_seeds_recheck_attributes_and_invalidate_ids() {
        let mut tree = Tree::parse(
            "<main><div id=target data-ready></div><div id=target></div><input><input></main>",
        );
        tree.configure_selectors(super::SelectorConfig {
            ids_dupes: true,
            ..tree.selector_config()
        });
        assert_eq!(tree.query_selector_all("#target").len(), 2);
        let id_selector = "#target";
        let parsed_id = tree.parse_selector_cached(id_selector);
        let id_candidates = tree.query_candidates(id_selector, &parsed_id.selectors);
        assert_eq!(id_candidates.len(), 2);
        let first_div = tree.get_elements_by_tag_name("div")[0];
        tree.set_attribute(first_div, "id", "renamed");
        assert_eq!(tree.query_selector_all(id_selector).len(), 1);
        let changed_candidates = tree.query_candidates(id_selector, &parsed_id.selectors);
        assert!(!std::rc::Rc::ptr_eq(&id_candidates, &changed_candidates));

        let tag_selector = "input[data-toggle]:enabled";
        let parsed = tree.parse_selector_cached(tag_selector);
        let tag_candidates = tree.query_candidates(tag_selector, &parsed.selectors);
        assert!(matches!(&*tag_candidates, Candidates::Subjects(nodes) if nodes.len() == 2));
        assert_eq!(tree.query_selector_all(tag_selector).len(), 0);
        let input = tree.get_elements_by_tag_name("input")[1];
        tree.set_attribute(input, "data-toggle", "yes");
        assert_eq!(tree.query_selector_all(tag_selector).len(), 1);
        assert!(std::rc::Rc::ptr_eq(
            &tag_candidates,
            &tree.query_candidates(tag_selector, &parsed.selectors)
        ));
    }

    #[test]
    fn pure_structural_candidates_cache_exact_matches_and_track_all_dependencies() {
        assert!(!is_cacheable_exact_selector(&[]));
        for ok in [
            "div",
            "*|div.a > span#b + i ~ b",
            "section .card, main > p",
            "div[data-x]",
            "div > span:first-child",
            ".a:has(.b)",
            "ul:has(> li[data-kind='alpha'])",
            "li:is(.a, [data-kind='x'])",
            "div:not(:empty)",
            "li:nth-child(2n+1)",
            "p:nth-of-type(2)",
            ":root > body",
        ] {
            assert!(
                is_cacheable_exact_selector(&parse_selector_list_str(ok)),
                "{ok}"
            );
        }
        for bad in [
            "|div",
            "ns|div",
            "#col || td",
            "div:hover",
            "input:checked",
            "button:disabled",
            "div:lang(en)",
            "div:dir(ltr)",
            "div:unknown",
            ":host",
            "div:has(:hover)",
            "div:is(.a, :disabled)",
            "div:has(|| td)",
        ] {
            assert!(
                !is_cacheable_exact_selector(&parse_selector_list_str(bad)),
                "{bad}"
            );
        }

        let mut tree = Tree::parse(
            "<main id=shell><div class=outer><span id=lead></span><i class=item id=hit></i></div>\
             <div class=other><i class=item id=miss></i></div></main>",
        );
        let shell = tree.get_element_by_id("shell").unwrap();
        let outer = tree.query_selector(".outer").unwrap();
        let lead = tree.get_element_by_id("lead").unwrap();
        let hit = tree.get_element_by_id("hit").unwrap();
        let miss = tree.get_element_by_id("miss").unwrap();

        let selector = "#shell > .outer > #lead ~ .item";
        let parsed = tree.parse_selector_cached(selector);
        let before = tree.query_candidates(selector, &parsed.selectors);
        assert!(matches!(&*before, Candidates::Exact(nodes) if nodes.as_slice() == [hit]));
        assert_eq!(&*tree.query_selector_all(selector), &[hit]);

        // Unrelated data attribute, class, and id mutations preserve the Exact entry.
        tree.set_attribute(hit, "data-state", "active");
        tree.set_attribute(miss, "class", "item extra");
        tree.set_attribute(miss, "id", "renamed-miss");
        assert!(std::rc::Rc::ptr_eq(
            &before,
            &tree.query_candidates(selector, &parsed.selectors)
        ));
        assert_eq!(&*tree.query_selector_all(selector), &[hit]);

        // Changing a non-tail ancestor class (`outer`) invalidates the Exact entry.
        tree.set_attribute(outer, "class", "none");
        let after_outer_class = tree.query_candidates(selector, &parsed.selectors);
        assert!(!std::rc::Rc::ptr_eq(&before, &after_outer_class));
        assert!(matches!(&*after_outer_class, Candidates::Exact(nodes) if nodes.is_empty()));
        assert!(tree.query_selector_all(selector).is_empty());

        tree.set_attribute(outer, "class", "outer");
        let restored = tree.query_candidates(selector, &parsed.selectors);
        assert_eq!(&*tree.query_selector_all(selector), &[hit]);

        // Changing a non-tail ancestor id (`shell`) or sibling id (`lead`) invalidates it too.
        tree.set_attribute(shell, "id", "other-shell");
        let after_shell_id = tree.query_candidates(selector, &parsed.selectors);
        assert!(!std::rc::Rc::ptr_eq(&restored, &after_shell_id));
        assert!(tree.query_selector_all(selector).is_empty());

        tree.set_attribute(shell, "id", "shell");
        let restored_again = tree.query_candidates(selector, &parsed.selectors);
        assert_eq!(&*tree.query_selector_all(selector), &[hit]);
        tree.set_attribute(lead, "id", "other-lead");
        let after_lead_id = tree.query_candidates(selector, &parsed.selectors);
        assert!(!std::rc::Rc::ptr_eq(&restored_again, &after_lead_id));
        assert!(tree.query_selector_all(selector).is_empty());
    }

    #[test]
    fn exact_attribute_cache_invalidates_target_attr_and_preserves_unrelated_attrs() {
        let mut tree = Tree::parse(
            "<ul><li id=a data-kind='alpha'>1</li><li id=b data-kind='beta'>2</li></ul>",
        );
        let li_a = tree.get_element_by_id("a").unwrap();
        let li_b = tree.get_element_by_id("b").unwrap();

        let selector = r#"li[data-kind="alpha"]"#;
        let parsed = tree.parse_selector_cached(selector);
        let initial = tree.query_candidates(selector, &parsed.selectors);
        assert!(matches!(&*initial, Candidates::Exact(nodes) if nodes.as_slice() == [li_a]));
        assert_eq!(&*tree.query_selector_all(selector), &[li_a]);

        // Mutating an unrelated attribute (`data-tick`) preserves the Exact entry.
        tree.set_attribute(li_a, "data-tick", "1");
        assert!(std::rc::Rc::ptr_eq(
            &initial,
            &tree.query_candidates(selector, &parsed.selectors)
        ));
        assert_eq!(&*tree.query_selector_all(selector), &[li_a]);

        tree.remove_attribute(li_a, "data-tick");
        assert!(std::rc::Rc::ptr_eq(
            &initial,
            &tree.query_candidates(selector, &parsed.selectors)
        ));

        // Mutating `data-kind` invalidates `li[data-kind="alpha"]`.
        tree.set_attribute(li_b, "data-kind", "alpha");
        let after_set = tree.query_candidates(selector, &parsed.selectors);
        assert!(!std::rc::Rc::ptr_eq(&initial, &after_set));
        assert!(
            matches!(&*after_set, Candidates::Exact(nodes) if nodes.as_slice() == [li_a, li_b])
        );
        assert_eq!(&*tree.query_selector_all(selector), &[li_a, li_b]);

        tree.remove_attribute(li_a, "data-kind");
        let after_remove = tree.query_candidates(selector, &parsed.selectors);
        assert!(!std::rc::Rc::ptr_eq(&after_set, &after_remove));
        assert_eq!(&*tree.query_selector_all(selector), &[li_b]);

        // Nested attribute / class / id dependencies in :has(), :is(), :not(), :nth-* also get Exact.
        let nested = r#"ul:has(> li:nth-child(2):is([data-kind="alpha"]):not(.skip))"#;
        let nested_parsed = tree.parse_selector_cached(nested);
        let nested_before = tree.query_candidates(nested, &nested_parsed.selectors);
        assert!(matches!(&*nested_before, Candidates::Exact(nodes) if nodes.len() == 1));
        tree.set_attribute(li_b, "data-tick", "2");
        assert!(std::rc::Rc::ptr_eq(
            &nested_before,
            &tree.query_candidates(nested, &nested_parsed.selectors)
        ));
        tree.set_attribute(li_b, "data-kind", "gamma");
        let nested_after = tree.query_candidates(nested, &nested_parsed.selectors);
        assert!(!std::rc::Rc::ptr_eq(&nested_before, &nested_after));
        assert!(matches!(&*nested_after, Candidates::Exact(nodes) if nodes.is_empty()));

        // `[class=...]` and `[id=...]` track attribute dependencies through class/id writes too.
        let class_attr = r#"li[class="marked"]"#;
        let class_parsed = tree.parse_selector_cached(class_attr);
        let class_before = tree.query_candidates(class_attr, &class_parsed.selectors);
        tree.set_attribute(li_a, "class", "marked");
        let class_after = tree.query_candidates(class_attr, &class_parsed.selectors);
        assert!(!std::rc::Rc::ptr_eq(&class_before, &class_after));
        assert_eq!(&*tree.query_selector_all(class_attr), &[li_a]);
    }

    #[test]
    fn ancestor_bloom_keeps_required_literals_and_skips_shadow_boundaries() {
        let tree = Tree::parse(
            "<main class=featured id=root><section><ul><li class=card><a class=link></a></li></ul></section></main>",
        );
        let nav = LiveNavigator(&tree);
        let link = tree.query_selector("a.link").unwrap();
        let selector = tree.parse_selector_cached("main.featured#root section ul li.card a.link");
        let complex = &selector.selectors[0];
        let required = required_ancestor_bloom(complex, complex.rest.len() - 1);
        let scope = AncestorMemoScope::new();
        let parent = nav.parent(link).unwrap();
        let bloom = inclusive_ancestor_bloom(&nav, parent).unwrap();
        assert_eq!(bloom & required, required);

        let absent = tree.parse_selector_cached("main.featured#missing section ul li.card a.link");
        let absent = &absent.selectors[0];
        let missing = required_ancestor_bloom(absent, absent.rest.len() - 1);
        assert_ne!(bloom & missing, missing);

        let mut shadow = Tree::parse("<main></main>");
        let host = shadow.query_selector("main").unwrap();
        let root = shadow.attach_shadow(host);
        let child = shadow.create_element("span");
        shadow.append_child(root, child);
        let shadow_nav = LiveNavigator(&shadow);
        assert!(inclusive_ancestor_bloom(&shadow_nav, child).is_none());
        drop(scope);
    }

    #[test]
    fn first_results_do_not_truncate_all_and_units_respect_scope() {
        let mut tree = Tree::parse("<section id=a><i class=item></i><i class=item></i></section><section id=b><i class=item></i></section>");
        let a = tree.get_element_by_id("a").unwrap();
        let b = tree.get_element_by_id("b").unwrap();
        let first = tree.query_selector(".item").unwrap();
        let all = tree.query_selector_all(".item");
        assert_eq!(all.len(), 3);
        assert_eq!(all[0], first);
        let units: Vec<_> = ":scope > .item".encode_utf16().collect();
        let a_results = tree.query_selector_all_from_units(a, &units);
        let b_results = tree.query_selector_all_from_units(b, &units);
        assert_eq!(&*a_results, &all[..2]);
        assert_eq!(&*b_results, &all[2..]);
        assert!(std::rc::Rc::ptr_eq(
            &a_results,
            &tree.query_selector_all_from_units(a, &units)
        ));
        tree.set_attribute(first, "class", "other");
        assert_eq!(&*tree.query_selector_all_from_units(a, &units), &all[1..2]);
        assert_eq!(tree.query_selector(".item"), Some(all[1]));
        assert_eq!(
            tree.query_selector_units(&".item".encode_utf16().collect::<Vec<_>>()),
            Some(all[1])
        );
    }

    #[test]
    fn matches_parse_cache_repeated_selector() {
        // Repeated matches() with the SAME selector over an element loop must hit the
        // parse cache and still return the correct per-element verdict.
        let tree = Tree::parse("<ul><li class=x>1</li><li>2</li><li class=x>3</li></ul>");
        let lis = tree.get_elements_by_tag_name("li");
        // first pass populates the parse cache; second pass hits it — both agree.
        for _ in 0..2 {
            let hits: Vec<_> = lis
                .iter()
                .copied()
                .filter(|&h| tree.matches(h, "li.x"))
                .collect();
            assert_eq!(hits.len(), 2);
            assert_eq!(tree.text_content(hits[0]), "1");
            assert_eq!(tree.text_content(hits[1]), "3");
        }
        // a different selector parses fresh and is also correct
        assert!(tree.matches(lis[1], "li:not(.x)"));
        assert!(!tree.matches(lis[0], "li:not(.x)"));
    }

    #[test]
    fn matches_and_get_by_id() {
        let tree = Tree::parse("<div id=root><p class=lead>hi</p></div>");
        let p = tree.query_selector("p.lead").unwrap();
        assert!(tree.matches(p, "div#root p.lead"));
        assert!(tree.matches(p, ".lead"));
        assert!(!tree.matches(p, "span"));
        assert!(tree.get_element_by_id("root").is_some());
    }

    #[test]
    fn pseudo_structural_first_last() {
        let tree = Tree::parse("<ul><li>1</li><li>2</li><li>3</li></ul>");
        assert_eq!(tree.query_selector_all("li:first-child").len(), 1);
        assert_eq!(tree.query_selector_all("li:last-child").len(), 1);
        // the first li matches :first-child and contains text "1"
        let first = tree.query_selector("li:first-child").unwrap();
        assert_eq!(tree.text_content(first), "1");
        let last = tree.query_selector("li:last-child").unwrap();
        assert_eq!(tree.text_content(last), "3");
    }

    #[test]
    fn pseudo_nth_child() {
        let tree = Tree::parse("<ul><li>1</li><li>2</li><li>3</li><li>4</li></ul>");
        // nth-child(2) → exactly the 2nd
        let two = tree.query_selector_all("li:nth-child(2)");
        assert_eq!(two.len(), 1);
        assert_eq!(tree.text_content(two[0]), "2");
        // odd → 1st and 3rd
        let odd = tree.query_selector_all("li:nth-child(odd)");
        assert_eq!(odd.len(), 2);
        assert_eq!(tree.text_content(odd[0]), "1");
        assert_eq!(tree.text_content(odd[1]), "3");
        // even → 2nd and 4th
        assert_eq!(tree.query_selector_all("li:nth-child(even)").len(), 2);
        // 2n+1 == odd
        assert_eq!(tree.query_selector_all("li:nth-child(2n+1)").len(), 2);

        let filtered = Tree::parse(
            "<ul><li id=a class=item></li><li id=b></li><li id=c class=item></li></ul>",
        );
        assert_eq!(
            filtered
                .query_selector_all("li:nth-child(odd/**/of .item)")
                .iter()
                .filter_map(|&node| filtered.get_attribute(node, "id"))
                .collect::<Vec<_>>(),
            ["a"]
        );
    }

    #[test]
    fn pseudo_of_type() {
        let tree = Tree::parse("<div><span>a</span><b>x</b><span>b</span></div>");
        assert_eq!(tree.query_selector_all("span:first-of-type").len(), 1);
        assert_eq!(tree.query_selector_all("span:last-of-type").len(), 1);
        assert_eq!(tree.query_selector_all("b:only-of-type").len(), 1);
        assert_eq!(tree.query_selector_all("span:only-of-type").len(), 0);
    }

    #[test]
    fn attr_value_with_spaces() {
        // quoted attribute value containing spaces must not be split by the complex tokenizer
        let tree = Tree::parse("<svg viewBox=\"0 0 10 10\"></svg>");
        assert_eq!(
            tree.query_selector_all("svg[viewBox=\"0 0 10 10\"]").len(),
            1
        );
        assert_eq!(tree.query_selector_all("[viewBox=\"0 0 10 10\"]").len(), 1);
        assert_eq!(tree.query_selector_all("svg[viewBox=\"9 9 9 9\"]").len(), 0);
    }

    #[test]
    fn pseudo_checked() {
        let tree = Tree::parse("<form><input type=checkbox checked><input type=checkbox></form>");
        let checked = tree.query_selector_all("input:checked");
        assert_eq!(checked.len(), 1);
        // option[selected] also counts as :checked
        let t2 = Tree::parse("<select><option>a</option><option selected>b</option></select>");
        assert_eq!(t2.query_selector_all("option:checked").len(), 1);
    }

    #[test]
    fn pseudo_disabled_required() {
        let tree = Tree::parse("<form><input disabled><input required><button></button></form>");
        assert_eq!(tree.query_selector_all(":disabled").len(), 1);
        assert_eq!(tree.query_selector_all("input:required").len(), 1);
        // enabled: input/button that isn't disabled (the required input + the button)
        assert_eq!(tree.query_selector_all(":enabled").len(), 2);
    }

    #[test]
    fn pseudo_default_uses_default_form_values_and_submitter_order() {
        let tree = Tree::parse(
            "<form id=f><input id=check type=checkbox checked><input id=first type=submit>\
             <button id=second>Submit</button><select><option id=choice selected></option></select></form>\
             <input id=external type=submit form=f>",
        );
        let matches = |id: &str| {
            let element = tree.get_element_by_id(id).unwrap();
            tree.matches(element, ":default")
        };
        assert!(matches("check"));
        assert!(matches("choice"));
        assert!(matches("first"));
        assert!(!matches("second"));
        assert!(!matches("external"));
    }

    #[test]
    fn pseudo_default_orders_image_inputs_with_all_submit_buttons() {
        let tree = Tree::parse(
            "<form id=f><button id=button>Go</button><input id=image type=image>\
             <input id=submit type=submit></form><form id=g><input id=first-image type=image>\
             <button id=later-button>Go</button></form>",
        );
        let matches = |id: &str| {
            let element = tree.get_element_by_id(id).unwrap();
            tree.matches(element, ":default")
        };
        assert!(matches("button"));
        assert!(!matches("image"));
        assert!(!matches("submit"));
        assert!(matches("first-image"));
        assert!(!matches("later-button"));
    }

    /// turbo-dom#18 (P5b): `:disabled` follows HTML "actually disabled" like Chrome 156 —
    /// a disabled fieldset ancestor (outside its first legend), live properties included,
    /// and an option of a disabled select; elements outside the form set match neither.
    #[test]
    fn pseudo_disabled_follows_fieldsets_and_owner_selects() {
        use super::super::tree::FormProp;
        let mut tree = Tree::parse(
            "<fieldset id=f><legend><input id=a></legend><input id=b></fieldset>\
             <select id=s><optgroup id=g><option id=o>x</option></optgroup></select><div id=d disabled></div>",
        );
        let el = |tree: &Tree, id: &str| tree.get_element_by_id(id).unwrap();
        assert!(!tree.matches(el(&tree, "b"), ":disabled"));
        let f = el(&tree, "f");
        tree.set_form_property(f, FormProp::Disabled, true);
        assert!(tree.matches(el(&tree, "b"), ":disabled"));
        assert!(
            tree.matches(el(&tree, "a"), ":enabled"),
            "inside the first legend"
        );
        assert!(tree.matches(f, ":disabled"));
        let (s, o) = (el(&tree, "s"), el(&tree, "o"));
        assert!(tree.matches(o, ":enabled"));
        tree.set_form_property(s, FormProp::Disabled, true);
        assert!(
            tree.matches(o, ":disabled"),
            "owner select through an optgroup"
        );
        assert!(
            !tree.matches(el(&tree, "g"), ":disabled"),
            "optgroup: own state only"
        );
        let d = el(&tree, "d");
        assert!(!tree.matches(d, ":disabled") && !tree.matches(d, ":enabled"));
    }

    #[test]
    fn pseudo_not() {
        let tree = Tree::parse("<ul><li class=x>1</li><li>2</li><li class=x>3</li></ul>");
        let not_x = tree.query_selector_all("li:not(.x)");
        assert_eq!(not_x.len(), 1);
        assert_eq!(tree.text_content(not_x[0]), "2");
        // :not with a tag
        assert_eq!(tree.query_selector_all("li:not(li)").len(), 0);
    }

    #[test]
    fn pseudo_empty() {
        let tree = Tree::parse("<ul><li></li><li>x</li><li></li></ul>");
        assert_eq!(tree.query_selector_all("li:empty").len(), 2);
    }

    #[test]
    fn pseudo_unknown_matches_nothing() {
        let tree = Tree::parse("<div><p>a</p><p>b</p></div>");
        // an unsupported pseudo never matches (honest)
        assert_eq!(tree.query_selector_all("p:hover").len(), 0);
        assert_eq!(tree.query_selector_all("p:focus-within").len(), 0);
        // but the rest of the compound is still parsed: p without the pseudo matches
        assert_eq!(tree.query_selector_all("p").len(), 2);
    }

    #[test]
    fn pseudo_combined_with_combinator() {
        let tree = Tree::parse("<ul><li class=a>1</li><li class=a>2</li></ul><ol><li>x</li></ol>");
        // descendant + pseudo
        assert_eq!(tree.query_selector_all("ul li:first-child").len(), 1);
        assert_eq!(tree.query_selector_all("ul > li:last-child.a").len(), 1);
    }

    #[test]
    fn pseudo_nth_of_type_and_last() {
        // 2 spans then a b then a span — nth-of-type counts only same-tag siblings
        let tree = Tree::parse("<div><span>1</span><span>2</span><b>x</b><span>3</span></div>");
        // nth-of-type(2) → the 2nd span
        let nt = tree.query_selector_all("span:nth-of-type(2)");
        assert_eq!(nt.len(), 1);
        assert_eq!(tree.text_content(nt[0]), "2");
        // nth-last-of-type(1) → the last span (the 3rd)
        let nlt = tree.query_selector_all("span:nth-last-of-type(1)");
        assert_eq!(nlt.len(), 1);
        assert_eq!(tree.text_content(nlt[0]), "3");
        // nth-last-child(1) → last child of each parent
        let nlc = tree.query_selector_all("span:nth-last-child(1)");
        assert_eq!(nlc.len(), 1);
        assert_eq!(tree.text_content(nlc[0]), "3");
        // nth-of-type with An+B coefficient form covering nth-of-type arm
        assert_eq!(tree.query_selector_all("span:nth-of-type(2n)").len(), 1); // the 2nd span
                                                                              // nth-last-of-type An+B form
        assert_eq!(
            tree.query_selector_all("span:nth-last-of-type(2n+1)").len(),
            2
        );
    }

    #[test]
    fn pseudo_only_child() {
        let tree = Tree::parse("<div><p>solo</p></div><div><p>a</p><p>b</p></div>");
        // only the first div's p is an only-child
        let only = tree.query_selector_all("p:only-child");
        assert_eq!(only.len(), 1);
        assert_eq!(tree.text_content(only[0]), "solo");
    }

    #[test]
    fn pseudo_root() {
        // <html> is the root element (parent is the document container, not an element)
        let tree = Tree::parse("<div>x</div>");
        let root = tree.query_selector_all(":root");
        assert_eq!(root.len(), 1);
        assert_eq!(tree.local_name(root[0]), Some("html"));
        // a nested element is NOT :root (its parent IS an element)
        assert_eq!(tree.query_selector_all("div:root").len(), 0);
    }

    #[test]
    fn pseudo_optional_readonly_readwrite_selected() {
        let tree = Tree::parse(
            "<form>\
               <input>\
               <input required>\
               <input readonly>\
               <select><option>a</option><option selected>b</option></select>\
               <input id=hidden-required type=hidden required>\
               <input id=range-required type=range required>\
               <input id=color-required type=color required>\
               <input id=submit-required type=submit required>\
               <button id=button-required required></button>\
               <svg><input id=svg-required required></input></svg>\
             </form>",
        );
        let optional_inputs = tree
            .query_selector_all("input:optional")
            .iter()
            .map(|&node| tree.get_attribute(node, "id"))
            .collect::<Vec<_>>();
        assert_eq!(
            optional_inputs,
            [
                None,
                None,
                Some("hidden-required"),
                Some("range-required"),
                Some("color-required"),
                Some("submit-required"),
            ]
        );
        assert_eq!(tree.query_selector_all(":required").len(), 1);
        assert_eq!(
            tree.query_selector_all(":optional")
                .iter()
                .filter(|&&node| tree.local_name(node) == Some("button"))
                .count(),
            1
        );
        assert_eq!(tree.query_selector_all("svg :optional").len(), 0);
        // changed@S3a (control: cascade_selectors_chrome156.json "read-only-read-write"):
        // :read-only — every element that is not read-write, including the two SVG
        // elements and the readonly input, select and options.
        assert_eq!(tree.query_selector_all(":read-only").len(), 15);
        assert_eq!(tree.query_selector_all("input:read-only").len(), 6);
        // :read-write — mutable text inputs (the bare and the required one)
        let rw = tree.query_selector_all("input:read-write");
        assert_eq!(rw.len(), 2);
        assert_eq!(tree.query_selector_all(":read-write").len(), 2);
        // :selected — the selected option
        let sel = tree.query_selector_all("option:selected");
        assert_eq!(sel.len(), 1);
        assert_eq!(tree.text_content(sel[0]), "b");
    }

    #[test]
    fn read_only_state_pseudos_follow_the_v3_supported_names() {
        let mut tree =
            Tree::parse("<input id=readonly readonly><input id=editable><input id=autofill>");
        let readonly = tree.get_element_by_id("readonly").unwrap();
        let editable = tree.get_element_by_id("editable").unwrap();
        let autofill = tree.get_element_by_id("autofill").unwrap();
        assert!(tree.compile_selector(":-moz-read-only").is_err());
        assert!(tree.compile_selector(":-moz-read-write").is_err());
        assert!(tree.compile_selector(":-webkit-full-screen").is_ok());
        assert!(tree
            .compile_selector(":-webkit-full-screen-ancestor")
            .is_ok());
        assert!(tree.set_selector_state(editable, crate::SelectorState::Fullscreen, true));
        assert!(tree.matches(editable, ":-webkit-full-screen"));
        assert!(tree.set_selector_state(readonly, crate::SelectorState::FullscreenAncestor, true));
        assert!(tree.matches(readonly, ":-webkit-full-screen-ancestor"));
        assert!(tree.set_selector_state(autofill, crate::SelectorState::Autofill, true));
        for selector in [":autofill", ":-webkit-autofill"] {
            assert!(tree.matches(autofill, selector), "{selector}");
            assert!(!tree.matches(readonly, selector), "{selector}");
            assert!(!tree.matches(editable, selector), "{selector}");
        }
    }

    #[test]
    fn modern_host_reported_states_are_valid_and_match_only_when_enabled() {
        let mut tree = Tree::parse("<main id=state></main>");
        let element = tree.get_element_by_id("state").unwrap();
        let states = [
            (":interest-source", crate::SelectorState::InterestSource),
            (":interest-target", crate::SelectorState::InterestTarget),
            (":target-after", crate::SelectorState::TargetAfter),
            (":target-before", crate::SelectorState::TargetBefore),
            (":target-current", crate::SelectorState::TargetCurrent),
            (":xr-overlay", crate::SelectorState::XrOverlay),
        ];

        for (selector, state) in states {
            assert!(tree.compile_selector(selector).is_ok(), "{selector}");
            assert!(!tree.matches(element, selector), "{selector}");
            assert!(tree.set_selector_state(element, state, true));
            assert!(tree.matches(element, selector), "{selector}");
            assert!(tree.set_selector_state(element, state, false));
        }
    }

    #[test]
    fn nth_no_position_match_via_not() {
        // nth-* of an element with no parent isn't reachable through qSA (root always
        // has a container parent); but exercise the bare-integer-out-of-range nth.
        let tree = Tree::parse("<ul><li>1</li><li>2</li></ul>");
        // nth-child(0) never matches (1-based indices)
        assert_eq!(tree.query_selector_all("li:nth-child(0)").len(), 0);
        // nth-child() with empty arg → parse_nth("") bare-integer Err branch → (0,0) → matches index 0 → never
        assert_eq!(tree.query_selector_all("li:nth-child()").len(), 0);
        // nth-child(n) → a=1,b=0 (brest empty branch): matches every index
        assert_eq!(tree.query_selector_all("li:nth-child(n)").len(), 2);
    }

    #[test]
    fn nested_not_balanced_parens() {
        // a nested paren inside :not(...) exercises the depth-increment parse branch
        // (the inner `(2)` raises paren depth before the outer `)` closes it).
        // :not(:nth-child(2)) → all <p> EXCEPT the 2nd → here only the 1st.
        let tree = Tree::parse("<div><p>a</p><p>b</p></div>");
        let r = tree.query_selector_all("p:not(:nth-child(2))");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.text_content(r[0]), "a");
    }

    #[test]
    fn compound_trailing_non_part_byte() {
        // After consuming a `[...]` attr the next byte is a plain char (not .#[:),
        // exercising the catch-all `_ => i += 1` arm in parse_compound (it skips
        // the stray byte). `div[id=x]y` → the trailing `y` is ignored.
        let tree = Tree::parse("<div id=x>hit</div>");
        assert_eq!(tree.query_selector_all("div[id=x]y").len(), 1);
    }

    #[test]
    fn tokenize_child_combinator_no_spaces() {
        // `a>b` with no surrounding whitespace: tokenize must flush the non-empty
        // `cur` ("section") when it hits `>`.
        let tree = Tree::parse("<section><div>x</div></section>");
        assert_eq!(tree.query_selector_all("section>div").len(), 1);
    }

    #[test]
    fn has_class_multi_word_scan() {
        // class value where the target word appears only after a non-matching prefix
        // substring — exercises the search-advance loop in has_class.
        let tree = Tree::parse("<div class='cardx card'>a</div><div class='cardx'>b</div>");
        // ".card" must whole-word match only the first (cardx is not "card")
        assert_eq!(tree.query_selector_all("div.card").len(), 1);
        // empty class selector never matches (has_class empty-cls guard) — via attr form
        // a selector like ".." parses an empty class then a second empty class
        assert_eq!(tree.query_selector_all(".").len(), 0);
    }

    #[test]
    fn child_combinator_fails_at_ancestor() {
        // `a > b` where b exists but its parent isn't `a` → Child combinator returns
        // false at the parent check.
        let tree = Tree::parse("<section><div><span>x</span></div></section>");
        // span's parent is div, not section → no match
        assert_eq!(tree.query_selector_all("section > span").len(), 0);
        // chain where the leftmost child combinator's parent is the root container
        // (parent() is Some but not matching) is covered above; force the parent()=None
        // path: `x > html` — html's parent is the document container, matches_compound
        // on a non-element parent returns false (handled), here parent IS Some.
        assert_eq!(tree.query_selector_all("span > nothing").len(), 0);
    }

    #[test]
    fn descendant_combinator_fails() {
        // `nomatch span` — no ancestor matches `nomatch` → descendant walk exhausts.
        let tree = Tree::parse("<div><span>x</span></div>");
        assert_eq!(tree.query_selector_all("nomatch span").len(), 0);
    }

    #[test]
    fn get_element_by_id_hit_and_miss() {
        let tree = Tree::parse("<div id=present><p>x</p></div>");
        assert!(tree.get_element_by_id("present").is_some());
        assert!(tree.get_element_by_id("absent").is_none());
    }

    #[test]
    fn detached_element_pseudos_and_child_parent_none() {
        // A freshly created element has no parent. `matches` drives the no-parent
        // branches directly:
        let mut tree = Tree::parse("<div>x</div>");
        let orphan = tree.create_element("p");
        // element_siblings → vec![h] fallback (no parent), so :first-child is true
        assert!(tree.matches(orphan, "p:first-child"));
        assert!(tree.matches(orphan, "p:last-child"));
        assert!(tree.matches(orphan, "p:only-child"));
        // :root is the document element only (P5b, Chrome): never a detached element
        assert!(!tree.matches(orphan, ":root"));
        // child combinator whose left side needs a parent that doesn't exist → false
        assert!(!tree.matches(orphan, "div > p"));
    }

    #[test]
    fn get_elements_by_tag_name_wildcard() {
        let tree = Tree::parse("<div><p>a</p><span>b</span></div>");
        // "*" returns every element (html, head, body, div, p, span)
        let all = tree.get_elements_by_tag_name("*");
        assert!(all.len() >= 4);
        // a specific tag, case-insensitive
        assert_eq!(tree.get_elements_by_tag_name("P").len(), 1);
        assert_eq!(tree.get_elements_by_tag_name("nope").len(), 0);
    }

    #[test]
    fn nth_child_with_whitespace_in_arg() {
        // CSS `An+B` notation permits whitespace: `2n + 1` is valid and means "odd".
        // The complex tokenizer must not split on the spaces inside the pseudo's
        // parentheses (it already protects `[...]` and quotes; parens are the same).
        let tree = Tree::parse("<ul><li>1</li><li>2</li><li>3</li><li>4</li></ul>");
        let odd = tree.query_selector_all("li:nth-child(2n + 1)");
        assert_eq!(odd.len(), 2);
        assert_eq!(tree.text_content(odd[0]), "1");
        assert_eq!(tree.text_content(odd[1]), "3");
    }

    #[test]
    fn parser_parity_corpus() {
        // The tricky-case corpus that the tokenizer + recursive-descent parser must
        // handle identically to the old ad-hoc scanner (mirrors the parallel JS effort).
        // Each selector is exercised against a fixture chosen to make it match exactly once.
        let cases: &[(&str, &str)] = &[
            ("div.card", "<div class='card'>x</div>"),
            (
                ".grid .t",
                "<div class='grid'><span class='t'>x</span></div>",
            ),
            ("main > div", "<main><div>x</div></main>"),
            ("a[href]", "<a href='/x'>x</a>"),
            ("a[data-k=v]", "<a data-k='v'>x</a>"),
            ("[data-k='v']", "<a data-k='v'>x</a>"),
            ("a[href^='/docs']", "<a href='/docs/intro'>x</a>"),
            ("a[data-x*='oba']", "<a data-x='foobar'>x</a>"),
            ("a[class~='primary']", "<a class='btn primary'>x</a>"),
            ("a[lang|='en']", "<a lang='en-US'>x</a>"),
            (
                "svg[viewBox=\"0 0 10 10\"]",
                "<svg viewBox=\"0 0 10 10\"></svg>",
            ),
            ("li:nth-child(2n + 1)", "<ul><li>1</li></ul>"),
            (
                ".a > .b .c",
                "<div class='a'><div class='b'><div class='c'>c</div></div></div>",
            ),
            ("div[id=x]y", "<div id='x'>hit</div>"), // lenient: trailing `y` ignored → matches
        ];
        for (sel, html) in cases {
            let tree = Tree::parse(html);
            assert_eq!(
                tree.query_selector_all(sel).len(),
                1,
                "selector {sel:?} should match exactly once in {html:?}"
            );
        }
        // :not with a NESTED pseudo whose argument itself contains balanced parens.
        let tree = Tree::parse("<div><p>a</p><p>b</p></div>");
        let r = tree.query_selector_all(":not(:nth-child(2))");
        // every element except the 2nd child of its parent: html, head, body, div, the 1st p
        assert!(r.iter().any(|&h| tree.local_name(h) == Some("p")));
        assert_eq!(
            tree.query_selector_all("p:not(:nth-child(2))").len(),
            1,
            "only the first <p> survives :not(:nth-child(2))"
        );
    }

    #[test]
    fn tokenizer_lenient_edges() {
        let tree = Tree::parse("<div><p>x</p></div>");
        // universal `*` selector: parsed compound has tag None → matches every element
        // (exercises the `s == \"*\"` any-tag branch of parse_compound_tokens).
        let all = tree.query_selector_all("*");
        assert!(all.len() >= 4); // html, head, body, div, p
        assert_eq!(tree.query_selector_all("*.nope").len(), 0); // `*` + a class that matches nothing
                                                                // a stray top-level closer is not part of any token — it is dropped, so the
                                                                // selector degrades to the rest (exercises the `']' | ')'` arm of tokenize;
                                                                // without that arm the ident scanner would stall on the special char).
        assert_eq!(tree.query_selector_all("div]").len(), 1);
        assert_eq!(tree.query_selector_all("p)").len(), 1);
    }

    #[test]
    fn descendant_then_child_backtracks() {
        // `.a > .b .c`: a `.c` inside a `.b` that is a DIRECT child of `.a`.
        // The matching `.b` (the outer one) is a child of `.a`; a *nearer* `.b`
        // (the inner one) is NOT a child of `.a`. A greedy nearest-ancestor matcher
        // picks the inner `.b`, fails the `> .a` child check, and wrongly reports no
        // match. The correct answer is 1 — the outer `.b` satisfies the chain.
        let tree = Tree::parse(
            "<div class=a>\
               <div class=b>\
                 <div class=x>\
                   <div class=b>\
                     <div class=c>c</div>\
                   </div>\
                 </div>\
               </div>\
             </div>",
        );
        assert_eq!(tree.query_selector_all(".a > .b .c").len(), 1);
    }

    #[test]
    fn dangling_trailing_combinator_matches_head_only() {
        // A trailing combinator with nothing after it (`a >`) is inert: it never
        // lands in `Complex.rest`, so the selector is exactly `a`. This preserves
        // the old behavior BY RESULT now that "leading/trailing combinator" is
        // unrepresentable in the AST (head+tail).
        let tree = Tree::parse("<section><div><a>1</a></div><a>2</a></section>");
        let plain = tree.query_selector_all("a");
        let dangling = tree.query_selector_all("a >");
        assert_eq!(dangling.len(), plain.len());
        assert_eq!(*dangling, *plain); // same handles, same document order
                                       // and `matches` agrees element-by-element
        for &h in plain.iter() {
            assert!(tree.matches(h, "a >"));
        }
        // a leading combinator is likewise inert: `> a` == `a`
        assert_eq!(*tree.query_selector_all("> a"), *plain);
    }

    #[test]
    fn adjacent_sibling_combinator() {
        // `a + b`: b must be the element IMMEDIATELY after an `a` sibling. A non-
        // element node (text) between them is skipped (previous_element_sibling).
        let tree =
            Tree::parse("<div><h2>t</h2> <p>after</p><span>x</span><p>not-after-h2</p></div>");
        // the first <p> is the immediate element sibling after <h2> → matches once
        let r = tree.query_selector_all("h2 + p");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.text_content(r[0]), "after");
        // `span + p` → the 2nd <p> immediately follows the <span>
        let r2 = tree.query_selector_all("span + p");
        assert_eq!(r2.len(), 1);
        assert_eq!(tree.text_content(r2[0]), "not-after-h2");
        // no previous element sibling → no match (the <h2> is first)
        assert_eq!(tree.query_selector_all("p + h2").len(), 0);
    }

    #[test]
    fn general_sibling_combinator() {
        // `a ~ b`: b is ANY element preceded (at any distance) by a matching `a`.
        let tree = Tree::parse("<div><span class=mark>m</span><p>1</p><b>x</b><p>2</p></div>");
        // both <p> follow the .mark span → 2 matches
        assert_eq!(tree.query_selector_all(".mark ~ p").len(), 2);
        // a sibling with no preceding .mark → exhausts to false
        let t2 = Tree::parse("<div><p>1</p><span class=mark>m</span></div>");
        assert_eq!(t2.query_selector_all(".mark ~ p").len(), 0);
    }

    #[test]
    fn column_combinator_matches_table_cells_with_spans_and_in_has() {
        let tree = Tree::parse(
            "<table><colgroup><col id=col1><col id=col2 span=2></colgroup>\
             <tbody><tr><td id=a colspan=2>A</td><td id=b>B</td></tr>\
             <tr><td id=c rowspan=2>C</td><td id=d>D</td><td id=e>E</td></tr>\
             <tr><td id=f>F</td><td id=g>G</td></tr></tbody></table>",
        );
        let ids = |selector: &str| {
            let plan = tree.compile_selector(selector).expect("selector compiles");
            let result = plan.select(&tree, None);
            result
                .iter()
                .filter_map(|&node| tree.get_attribute(node, "id"))
                .collect::<Vec<_>>()
        };

        assert_eq!(ids("#col1 || td"), ["a", "c"]);
        assert_eq!(ids("#col2 || td"), ["a", "b", "d", "e", "f", "g"]);
        assert_eq!(ids("td#a || td"), ["c", "d", "f"]);
        assert_eq!(ids("td#a:has(|| td#d)"), ["a"]);
        assert_eq!(ids("td#a:has(|| td#b)"), Vec::<&str>::new());
    }

    #[test]
    fn general_sibling_backtracks() {
        // Mirrors the descendant backtracking case but over PREVIOUS element
        // siblings: `.a ~ .b ~ .c` must try every preceding sibling, not just the
        // nearest. Here .c is preceded by .b which is preceded by .a, but a SECOND
        // .b sits between .a and the first .b with no .a before it directly — the
        // matcher must backtrack across siblings to satisfy the full chain.
        let tree = Tree::parse(
            "<ul>               <li class=a>a</li>               <li class=q>q</li>               <li class=b>b1</li>               <li class=c>c</li>             </ul>",
        );
        // .a ~ .b ~ .c : .c's preceding .b is li.b, whose preceding .a is li.a → 1
        assert_eq!(tree.query_selector_all(".a ~ .b ~ .c").len(), 1);
        // adjacent vs general: `.a + .c` (immediate) does NOT match (q is between)
        assert_eq!(tree.query_selector_all(".a + .c").len(), 0);
        // but `.a ~ .c` does (general sibling, any distance)
        assert_eq!(tree.query_selector_all(".a ~ .c").len(), 1);
    }

    #[test]
    fn pseudo_is_selector_list() {
        let tree = Tree::parse("<div class=a>1</div><div class=b>2</div><div class=c>3</div>");
        // :is(.a, .b) → the .a and .b divs (2), not .c
        assert_eq!(tree.query_selector_all(":is(.a, .b)").len(), 2);
        assert_eq!(tree.query_selector_all(":matches(.a, .b)").len(), 2);
        // single-item list is the degenerate case
        assert_eq!(tree.query_selector_all(":is(.c)").len(), 1);
        // :is matching nothing
        assert_eq!(tree.query_selector_all(":is(.nope)").len(), 0);
    }

    #[test]
    fn pseudo_is_with_combinator_and_descendant_arg() {
        // div:is(.x) anchors the :is list at the element; combine with a descendant.
        let tree = Tree::parse(
            "<div class=x><span class=y>hit</span></div>             <div class=z><span class=y>miss</span></div>",
        );
        // div:is(.x) .y → only the .y inside the div.x
        let r = tree.query_selector_all("div:is(.x) .y");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.text_content(r[0]), "hit");
        // :is() argument may itself be a complex selector (descendant)
        let t2 = Tree::parse("<section><p class=t>a</p></section><p class=t>b</p>");
        // :is(section .t, .nope) → only the .t inside the section
        let r2 = t2.query_selector_all(":is(section .t, .nope)");
        assert_eq!(r2.len(), 1);
        assert_eq!(t2.text_content(r2[0]), "a");
    }

    #[test]
    fn pseudo_where_matches_like_is() {
        let tree = Tree::parse("<i class=a>1</i><i class=b>2</i><i>3</i>");
        // :where(.a,.b) matches identically to :is (specificity aside)
        assert_eq!(tree.query_selector_all(":where(.a,.b)").len(), 2);
        assert_eq!(tree.query_selector_all("i:where(.a)").len(), 1);
    }

    #[test]
    fn pseudo_not_selector_list() {
        let tree = Tree::parse("<ul><li class=a>1</li><li class=b>2</li><li class=c>3</li></ul>");
        // :not(.a, .b) → only the .c li survives
        let r = tree.query_selector_all("li:not(.a, .b)");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.text_content(r[0]), "3");
        // :not(div, span) on a tag list — none of these <li> are div or span → all 3
        assert_eq!(tree.query_selector_all("li:not(div, span)").len(), 3);
        // :not(li, .c) → li that is neither (none) → 0
        assert_eq!(tree.query_selector_all("li:not(li, .c)").len(), 0);
    }

    #[test]
    fn pseudo_has_descendant() {
        let tree = Tree::parse(
            "<div id=hit><span class=x>y</span></div><div id=miss><span>z</span></div>",
        );
        // div:has(.x) → only the div containing a .x descendant
        let r = tree.query_selector_all("div:has(.x)");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.get_attribute(r[0], "id"), Some("hit"));
        // negative: nothing has a .absent descendant
        assert_eq!(tree.query_selector_all("div:has(.absent)").len(), 0);
    }

    #[test]
    fn custom_bulk_has_planner_receives_candidate_counts() {
        fn forward(features: crate::HasFeatures) -> crate::HasRoute {
            assert_eq!(features.relationship, crate::HasRelationship::Child);
            assert_eq!(features.anchors, 2);
            assert_eq!(features.witnesses, 1);
            assert!(!features.sibling_anchors);
            crate::HasRoute::Forward
        }
        let mut tree = Tree::parse(
            "<main><div class=anchor><span class=witness></span></div>\
             <section><div class=anchor></div></section></main>",
        );
        let plan = tree.compile_selector(".anchor:has(> .witness)").unwrap();
        let expected = plan.select(&tree, None);
        assert_eq!(expected.len(), 1);
        tree.set_bulk_has_planner(Some(forward));
        assert_eq!(plan.select(&tree, None), expected);
        tree.set_bulk_has_planner(None);
        assert_eq!(plan.select(&tree, None), expected);
    }

    #[test]
    fn host_route_model_admission_tracks_supported_class_attribute_features() {
        for (selector, expected_mask) in [
            (".anchor[data-ok='1']:has(.witness)", 2),
            (".anchor:has(.witness[data-ok='1'])", 1),
            (".anchor[data-ok='1']:has(.witness[data-ok='1'])", 3),
            (".anchor:has(.witness)", 0),
        ] {
            let plan = parse_selector_list_str(selector);
            assert_eq!(plan.len(), 1, "{selector}: {plan:?}");
            let (_, _, _, attributes, dense_inverse) =
                class_has_parts(&plan).expect("class_has_parts");
            assert_eq!(attributes, expected_mask, "{selector}");
            assert_eq!(dense_inverse, expected_mask == 0, "{selector}");
        }
        for selector in [
            ".anchor[data-ok=2]:has(.witness)",
            ".anchor[data-other=1]:has(.witness)",
            ".anchor[data-ok='1' i]:has(.witness)",
        ] {
            assert!(
                class_has_parts(&parse_selector_list_str(selector)).is_none(),
                "{selector}"
            );
        }
    }

    #[test]
    fn pseudo_has_child_combinator() {
        let tree = Tree::parse(
            "<ul id=a><li class=active>1</li></ul>             <ul id=b><li>2</li></ul>             <ul id=c><div><li class=active>deep</li></div></ul>",
        );
        // ul:has(> li.active) → only the ul with a DIRECT li.active child (a).
        // c has an li.active but it is a grandchild → must NOT match.
        let r = tree.query_selector_all("ul:has(> li.active)");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.get_attribute(r[0], "id"), Some("a"));
        // descendant form (no `>`) DOES reach the grandchild → a and c match
        assert_eq!(tree.query_selector_all("ul:has(li.active)").len(), 2);
    }

    #[test]
    fn pseudo_has_adjacent_sibling() {
        let tree = Tree::parse(
            "<section><h2 id=p>t</h2><p>para</p></section>             <section><h2 id=q>t2</h2><div>not-p</div></section>",
        );
        // h2:has(+ p) → only the h2 immediately followed by a <p> (the first one)
        let r = tree.query_selector_all("h2:has(+ p)");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.get_attribute(r[0], "id"), Some("p"));
    }

    #[test]
    fn pseudo_has_multi_compound_scoped() {
        // :has(.a .b) — a multi-compound relative complex. The match must be
        // CONFINED to the scope element's subtree: `.a` and `.b` both inside it.
        let tree = Tree::parse(
            "<section id=in><div class=a><span class=b>hit</span></div></section>             <section id=out><span class=b>noA</span></section>             <div class=a><section id=split><span class=b>aOutside</span></section></div>",
        );
        let r = tree.query_selector_all("section:has(.a .b)");
        // `in` matches (.a and .b both inside). `out` has no .a. `split` has a .b
        // but its only .a ancestor is OUTSIDE the section → scope cap rejects it.
        assert_eq!(r.len(), 1);
        assert_eq!(tree.get_attribute(r[0], "id"), Some("in"));
    }

    #[test]
    fn pseudo_has_general_sibling_and_list() {
        let tree = Tree::parse(
            "<div><h3 id=a>x</h3><span>s</span><p>after</p></div>             <div><h3 id=b>y</h3><span>only</span></div>",
        );
        // h3:has(~ p) → an h3 with SOME following sibling <p> (a, not b)
        let r = tree.query_selector_all("h3:has(~ p)");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.get_attribute(r[0], "id"), Some("a"));
        // a comma list of relative selectors: matches if ANY relative matches
        assert_eq!(tree.query_selector_all("h3:has(~ p, ~ .none)").len(), 1);
        // empty :has() never matches
        assert_eq!(tree.query_selector_all("div:has()").len(), 0);
    }

    #[test]
    fn pseudo_has_relative_complex_combinators() {
        // The relative complex inside :has() may itself contain combinators —
        // exercises the scoped matcher's Child/Adjacent/GeneralSibling arms.
        let tree = Tree::parse(
            "<section id=s1><div class=a><span class=b>x</span></div></section>             <section id=s2><div class=a></div><span class=b>y</span></section>             <section id=s3><div class=a></div><i>z</i><span class=b>w</span></section>",
        );
        // child combinator in the relative complex → s1 only
        let gt = tree.query_selector_all("section:has(.a > .b)");
        assert_eq!(gt.len(), 1);
        assert_eq!(tree.get_attribute(gt[0], "id"), Some("s1"));
        // adjacent → s2 only
        let plus = tree.query_selector_all("section:has(.a + .b)");
        assert_eq!(plus.len(), 1);
        assert_eq!(tree.get_attribute(plus[0], "id"), Some("s2"));
        // general sibling → s2 and s3
        assert_eq!(tree.query_selector_all("section:has(.a ~ .b)").len(), 2);
    }

    #[test]
    fn pseudo_has_ancestor_walk_iterates_within_scope() {
        // `.b` nested two levels under `.a` with a non-`.a` wrapper between → the
        // scoped descendant ancestor walk must skip the wrapper and keep ascending
        // (but never reach/pass the scope element).
        let tree = Tree::parse(
            "<section id=hit><div class=a><div class=wrap><span class=b>x</span></div></div></section>             <section id=miss><div class=wrap><span class=b>y</span></div></section>",
        );
        let r = tree.query_selector_all("section:has(.a .b)");
        assert_eq!(r.len(), 1);
        assert_eq!(tree.get_attribute(r[0], "id"), Some("hit"));
    }

    #[test]
    fn pseudo_has_leading_combinator_binds_head_not_whole_complex() {
        // Regression: a leading combinator constrains the HEAD compound of the relative
        // complex, not the whole thing. Anchoring the entire complex at a child/sibling
        // candidate made `> .a .b` / `> .a > .b` return 0.
        let tree = Tree::parse(
            "<div id=u><span class=a><span class=b>hit</span></span></div>             <div id=v><div><span class=a><span class=b>deep</span></span></div></div>",
        );
        // u: `.a` is a DIRECT child, `.b` a descendant of it → match
        assert_eq!(tree.query_selector_all("#u:has(> .a .b)").len(), 1);
        assert_eq!(tree.query_selector_all("#u:has(> .a > .b)").len(), 1);
        // v: `.a` is a grandchild, so `> .a …` must NOT match, but descendant form does
        assert_eq!(tree.query_selector_all("#v:has(> .a .b)").len(), 0);
        assert_eq!(tree.query_selector_all("#v:has(.a .b)").len(), 1);
    }

    #[test]
    fn pseudo_has_sibling_combinator_binds_head_multi_compound() {
        let tree = Tree::parse(
            "<h2 id=h>t</h2><div class=s><span class=x>hit</span></div>             <p id=p>t</p><em>z</em><div class=s2><span class=x>y</span></div>",
        );
        // head bound to the subject's next / following sibling, then a descendant tail
        assert_eq!(tree.query_selector_all("#h:has(+ div .x)").len(), 1);
        assert_eq!(tree.query_selector_all("#h:has(~ div .x)").len(), 1);
        // #p's IMMEDIATE next sibling is <em>, not the div → `+` fails, `~` succeeds
        assert_eq!(tree.query_selector_all("#p:has(+ div .x)").len(), 0);
        assert_eq!(tree.query_selector_all("#p:has(~ div .x)").len(), 1);
    }

    #[test]
    fn form_state_pseudos_read_live_property_over_attribute() {
        use super::super::tree::FormProp;
        let mut tree = Tree::parse(
            "<input id=a type=checkbox><input id=b type=checkbox checked><select id=s><option id=o>x</option></select>",
        );
        let a = tree.query_selector("#a").unwrap();
        let b = tree.query_selector("#b").unwrap();
        let o = tree.query_selector("#o").unwrap();
        // baseline: attribute-driven (parity with the pre-existing behavior)
        assert_eq!(tree.query_selector_all(":checked").len(), 1); // only #b (attr)
                                                                  // set the live property on #a WITHOUT the attribute → now matches (like React)
        tree.set_form_property(a, FormProp::Checked, true);
        assert!(tree.matches(a, ":checked"));
        assert_eq!(tree.query_selector_all("input:checked").len(), 2); // #a (prop) + #b (attr)
                                                                       // live property overrides an attribute the other way: #b unchecked despite attr
        tree.set_form_property(b, FormProp::Checked, false);
        assert!(!tree.matches(b, ":checked"));
        // clearing reverts to the attribute
        tree.clear_form_property(b, FormProp::Checked);
        assert!(tree.matches(b, ":checked"));
        // clearing an unset property is a no-op (doesn't bump / panic)
        let v = tree.version;
        tree.clear_form_property(b, FormProp::ReadOnly);
        assert_eq!(tree.version, v);
        // option :selected / :checked via the live selected property
        assert!(!tree.matches(o, ":checked"));
        tree.set_form_property(o, FormProp::Selected, true);
        assert!(tree.matches(o, ":checked")); // option → reads Selected
        assert!(tree.matches(o, ":selected"));
        // disabled / required / read-only likewise honor the live property
        assert!(!tree.matches(a, ":disabled"));
        tree.set_form_property(a, FormProp::Disabled, true);
        assert!(tree.matches(a, ":disabled"));
        assert!(!tree.matches(a, ":enabled"));
    }

    #[test]
    fn checked_query_rejects_malformed_selectors_like_the_js_runtime() {
        use super::super::query::SelectorError;
        let tree = Tree::parse("<div class=a><span id=s>x</span></div>");
        // valid selectors go through unchanged and return the same as the lenient path
        assert_eq!(tree.query_selector_all_checked(".a span").unwrap().len(), 1);
        assert_eq!(
            tree.query_selector_checked("#s").unwrap(),
            tree.query_selector("#s")
        );
        let s = tree.query_selector("#s").unwrap();
        assert!(tree.matches_checked(s, "span#s").unwrap());
        // malformed selectors are rejected with the same taxonomy the JS side throws on
        assert_eq!(
            tree.query_selector_all_checked(">"),
            Err(SelectorError::EmptyCompound) // leading combinator
        );
        assert_eq!(
            tree.query_selector_all_checked("a > > b"),
            Err(SelectorError::EmptyCompound) // doubled combinator
        );
        assert_eq!(
            tree.query_selector_all_checked("a + > b"),
            Err(SelectorError::EmptyCompound) // mixed combinator
        );
        assert_eq!(
            tree.query_selector_all_checked("div!p"),
            Err(SelectorError::UnexpectedChar('!'))
        );
        // the end of a DOM-API selector closes an open `[` (Chrome 156; turbo-dom#91) ...
        assert_eq!(
            tree.query_selector_all_checked("[href").map(|l| l.len()),
            Ok(0)
        );
        assert_eq!(tree.query_selector_checked("[href"), Ok(None));
        // ... while a stylesheet prelude never ends inside one
        assert_eq!(
            super::parse_for_cascade("[href").map(|_| ()),
            Err(SelectorError::UnterminatedAttribute)
        );
        assert!(tree.matches_checked(s, ">").is_err());
        // P5b (turbo-dom#18): Chrome 156 throws on empty lists and items and on a trailing
        // combinator (the lenient path still drops them)
        for bad in ["", " ", ",", "a,,span", "span >", "p,"] {
            assert!(tree.query_selector_all_checked(bad).is_err(), "{bad:?}");
        }
        assert_eq!(tree.query_selector_all("a,,span").len(), 1);
        assert_eq!(tree.query_selector_all("span >").len(), 1);
        // ... a type selector after another simple selector, a non-identifier name, a
        // simple selector after a pseudo-element, a bad An+B, a wrong pseudo arity
        assert_eq!(
            tree.query_selector_all_checked("[a]div"),
            Err(SelectorError::Invalid(
                "type selector after another simple selector"
            ))
        );
        assert_eq!(
            tree.query_selector_all_checked("::before.x"),
            Err(SelectorError::Invalid(
                "simple selector after a pseudo-element"
            ))
        );
        for (bad, c) in [
            ("#1a", '#'),
            (".1a", '.'),
            (".-1", '.'),
            ("p..x", '.'),
            ("p:", ':'),
            ("::", ':'),
        ] {
            assert_eq!(
                tree.query_selector_all_checked(bad),
                Err(SelectorError::UnexpectedChar(c)),
                "{bad}"
            );
        }
        for bad in [
            "p:nth-child(foo)",
            ":nth-child",
            ":nth-of-type(1 of p)",
            ":first-child(1)",
            ":is",
            ":bogus",
            "option:selected",
            "a\\:b:hover:x",
        ] {
            assert!(tree.query_selector_all_checked(bad).is_err(), "{bad}");
        }
        for ok in [
            ".--a",
            "#-a",
            "_p",
            "-p",
            "\\31 23",
            ":nth-child(2n - 1)",
            "::before",
            "P:FIRST-CHILD",
        ] {
            assert!(tree.query_selector_all_checked(ok).is_ok(), "{ok}");
        }
        // Display renders a human message
        assert_eq!(
            SelectorError::UnexpectedChar('!').to_string(),
            "unexpected '!' in selector"
        );
        assert_eq!(
            SelectorError::EmptyCompound.to_string(),
            "empty compound (stray combinator)"
        );
        assert_eq!(
            SelectorError::UnterminatedAttribute.to_string(),
            "unterminated attribute selector"
        );
    }

    #[test]
    fn pseudo_lang_in_the_dom_apis() {
        let mut tree = Tree::parse(
            "<div lang=zh-Hant-TW><p id=a></p><i lang='' id=e></i></div>\
             <svg lang=fr><g id=g></g></svg><svg lang=fr xml:lang=de><g id=gx></g></svg>\
             <math lang=es><mi id=m></mi></math><div lang=en-DE id=reg></div>\
             <div lang=EN><p id=up></p></div><p lang=zh-x-TW id=x></p>",
        );
        let a = tree.get_element_by_id("a").unwrap();
        let empty = tree.get_element_by_id("e").unwrap();
        let foreign = tree.get_element_by_id("g").unwrap();
        let svg_xml = tree.get_element_by_id("gx").unwrap();
        let math_el = tree.get_element_by_id("m").unwrap();
        let reg = tree.get_element_by_id("reg").unwrap();
        let up = tree.get_element_by_id("up").unwrap();
        let private_use = tree.get_element_by_id("x").unwrap();
        assert!(tree.matches(a, ":lang(en, 'zh-TW')"));
        assert!(tree.matches(a, ":lang('zh-*-TW')"));
        assert!(tree.matches_units(a, &":lang(\\*-TW)".encode_utf16().collect::<Vec<_>>()));
        assert!(tree.matches(empty, ":lang('')"));
        assert!(!tree.matches(empty, ":lang('zh')"));
        assert!(tree.matches(foreign, ":lang(fr)"));
        assert!(tree.matches(svg_xml, ":lang(de)"));
        assert!(!tree.matches(svg_xml, ":lang(fr)"));
        assert!(!tree.matches(math_el, ":lang(es)"));
        assert!(tree.matches(reg, ":lang(en)"));
        assert!(!tree.matches(reg, ":lang(de)"));
        assert!(tree.matches(up, ":lang(en)"));
        assert!(!tree.matches(private_use, ":lang(zh-TW)"));
        assert_eq!(tree.query_selector_all(":lang(fr)").len(), 2);
        assert_eq!(tree.query_selector_all(":lang(de)").len(), 2);

        let host = tree.get_element_by_id("a").unwrap();
        let shadow = tree.attach_shadow(host);
        let child = tree.create_element("span");
        tree.append_child(shadow, child);
        assert!(tree.matches(child, ":lang(zh-TW)"));
        for invalid in [":lang()", ":lang", ":lang(1)", ":lang(en x)", ":lang(en,)"] {
            assert!(tree.matches_checked(a, invalid).is_err(), "{invalid}");
        }
    }

    /// turbo-dom#18 (P5b): `:defined` in the DOM APIs (Chrome 156, parsed document).
    #[test]
    fn pseudo_defined_in_the_dom_apis() {
        let tree = Tree::parse(
            "<x-foo id=c></x-foo><button is=x-b id=b></button><p is id=p></p><div id=d></div>\
             <svg><x-bar id=s></x-bar></svg>",
        );
        let el = |id: &str| tree.get_element_by_id(id).unwrap();
        for (id, defined) in [
            ("c", false),
            ("b", false),
            ("p", false),
            ("d", true),
            ("s", true),
        ] {
            assert_eq!(tree.matches(el(id), ":defined"), defined, "{id}");
            assert_eq!(tree.matches(el(id), ":not(:defined)"), !defined, "{id}");
        }
        assert!(tree.matches_checked(el("d"), ":defined()").is_err());
        assert!(!tree.matches(el("d"), ":defined(x)"));
    }

    /// turbo-dom#18 (P5b): attribute selectors follow Chrome's grammar — `[*|a]` is any
    /// namespace, `[|a]` none, undeclared prefixes / non-identifier names and unquoted
    /// values are invalid — and `:has()` does not nest.
    #[test]
    fn attribute_grammar_and_nested_has() {
        let tree = Tree::parse("<svg><a id=x xlink:href='#y'></a></svg><p id=p data-n=v>p</p>");
        let x = tree.get_element_by_id("x").unwrap();
        let p = tree.get_element_by_id("p").unwrap();
        assert!(tree.matches(x, "[*|href]"));
        assert!(tree.matches(x, "[*|href='#y']"));
        assert!(tree.matches(x, "[*|href^='#' i]"));
        assert!(!tree.matches(x, "[|href]") && !tree.matches(x, "[href]"));
        assert!(tree.matches(p, "[|data-n=v]") && tree.matches(p, "[*|data-n|=v]"));
        for bad in [
            "[ns|a]",
            "[1a]",
            "[a=1]",
            "[a=]",
            "[href=a.html]",
            "[|=v]",
            "[a=b c]",
            ":has(:has(p))",
            "p:has(> :not(:has(a)))",
        ] {
            assert!(tree.matches_checked(p, bad).is_err(), "{bad}");
            assert!(!tree.matches(p, bad), "{bad}");
        }
        assert!(tree.matches_checked(p, ":not(:has(a))").unwrap());
        // a forgiving :is() drops its items that contain :has() (Chrome)
        assert!(!tree.matches_checked(p, ":has(:is(:has(p)))").unwrap());
        assert!(tree
            .matches_checked(tree.query_selector("svg").unwrap(), ":has(:is(a, :has(p)))")
            .unwrap());
        assert!(tree.matches_checked(p, "[data-n=\\76]").unwrap());
    }

    /// `<an+b>` grammar edges (CSS Syntax 3 §6; Chrome 156 cases in the malformed control).
    #[test]
    fn an_plus_b_validity() {
        for ok in [
            "odd", " EVEN ", "5", "+5", "-5", "n", "+n", "-n", "2n", "2N+1", "2n + 1", "2n- 1",
            "2n -1", " -n+3 ", "-2n+ 0", "\t3n\n",
        ] {
            assert!(super::valid_anb(ok), "{ok:?}");
        }
        for bad in [
            "", " ", "foo", "+", "-", "n-", "2n+", "+ 2n", "- n+1", "2 n", "2.5n", "1 of", "2n+-1",
            "2n + +1", "n1", "2n 1", "--n", "1e1",
        ] {
            assert!(!super::valid_anb(bad), "{bad:?}");
        }
        // the lenient path never matches an invalid argument (it used to read `(0, 0)`)
        let tree = Tree::parse("<p>a</p><p>b</p>");
        assert_eq!(tree.query_selector_all("p:nth-child(foo)").len(), 0);
        assert_eq!(tree.query_selector_all("p:nth-of-type(1 of p)").len(), 0);
        assert_eq!(tree.query_selector_all("p:first-child(1)").len(), 0);
        assert_eq!(tree.query_selector_all("p:nth-last-child(n)").len(), 2);
        let units: Vec<u16> = ":nth-child(2n+ of p)".encode_utf16().collect();
        assert_eq!(tree.query_selector_all_units(&units).len(), 0);
    }

    #[test]
    fn s3a_selector_fixes_edge_cases() {
        // Edges of the S3a Chrome fixes not reached by the Chrome control
        // (tests/cascade_selectors_chrome.rs covers the main cases).
        use super::super::query::SelectorError;
        let mut tree = Tree::parse(
            "<div class='md:flex'><p>x</p></div>\
             <div contenteditable=bogus><span id=inherit>x</span></div>\
             <div contenteditable><div contenteditable=bogus><i id=deep>x</i></div></div>",
        );
        let root = tree.root();
        // strict lexer: escapes (CRLF after a hex escape, `\` at the very end), a `\` +
        // newline is not an escape, namespace prefixes
        assert!(tree.query_selector_all_checked(".md\\3a\r\nflex").is_ok());
        assert!(tree.query_selector_all_checked(".a\\").is_ok());
        assert_eq!(
            tree.query_selector_all_checked(".a\\\nb"),
            Err(SelectorError::UnexpectedChar('\\'))
        );
        for ok in ["*|*", "*|p", "|p", "a |p", "\\70", "\\@x"] {
            assert!(tree.query_selector_all_checked(ok).is_ok(), "{ok}");
        }
        for bad in ["*|", "*|.x", "a|p", ".x|p", "[a]|p", "|"] {
            assert_eq!(
                tree.query_selector_all_checked(bad),
                Err(SelectorError::UnexpectedChar('|')),
                "{bad}"
            );
        }
        // lenient namespace forms: `p|` and undeclared prefixes never match, `*|*` is `*`
        assert_eq!(tree.query_selector_all("p|").len(), 0);
        assert_eq!(tree.query_selector_all("x|p").len(), 0);
        assert_eq!(
            *tree.query_selector_all("*|*"),
            *tree.query_selector_all("*")
        );
        assert_eq!(
            tree.query_selector_all_units(&"p|".encode_utf16().collect::<Vec<_>>())
                .len(),
            0
        );
        assert_eq!(
            tree.query_selector_all_units(&"x|p".encode_utf16().collect::<Vec<_>>())
                .len(),
            0
        );
        // an escaped bar is part of the type name, not a namespace separator
        let escaped_bar: Vec<u16> = "p\\|x".encode_utf16().collect();
        assert_eq!(tree.query_selector_all_units(&escaped_bar).len(), 0);
        assert_eq!(tree.query_selector_all("p\\|x").len(), 0);
        // `|p`: only elements with no namespace
        let bare = tree.create_element_namespace(None, "p");
        tree.append_child(root, bare);
        assert!(tree.matches(bare, "|p") && tree.matches(bare, "*|p"));
        let html_p = tree.query_selector("div > p").unwrap();
        assert!(!tree.matches(html_p, "|p") && tree.matches(html_p, "*|p"));
        // Foreign namespace elements are read-only, but never read-write.
        assert!(tree.matches(bare, ":read-only") && !tree.matches(bare, ":read-write"));
        // :empty: an empty text node and a processing instruction don't count
        let host = tree.create_element("div");
        tree.append_child(root, host);
        let empty_text = tree.create_text_node("");
        tree.append_child(host, empty_text);
        let pi = tree.create_processing_instruction_utf16("x", &[]);
        tree.append_child(host, pi);
        assert!(tree.matches(host, ":empty"));
        let text = tree.create_text_node(" ");
        tree.append_child(host, text);
        assert!(!tree.matches(host, ":empty"));
        // contenteditable: an invalid value inherits (no editable ancestor / an editable one)
        let inherit = tree.get_element_by_id("inherit").unwrap();
        assert!(tree.matches(inherit, ":read-only"));
        let deep = tree.get_element_by_id("deep").unwrap();
        assert!(tree.matches(deep, ":read-write"));
        // `of` needs whitespace before it and no name code point after it
        let list = Tree::parse("<ul><li class=x>1</li><li class=x>2</li></ul>");
        assert_eq!(list.query_selector_all(":nth-child(2 of .x)").len(), 1);
        assert_eq!(list.query_selector_all(":nth-child(2of .x)").len(), 0);
        assert_eq!(list.query_selector_all(":nth-child(2 ofx)").len(), 0);
        assert_eq!(list.query_selector_all(":nth-child(2 of)").len(), 0);
        let units: Vec<u16> = ":nth-last-child(1 of .x)".encode_utf16().collect();
        assert_eq!(list.query_selector_all_units(&units).len(), 1);
    }

    #[test]
    fn attr_selector_unterminated_quote_does_not_panic() {
        // Regression: a lone quote char as the attribute value (unterminated `[a="`)
        // used to panic in parse_attr via `val[1..0]`. Must degrade gracefully.
        let tree = Tree::parse("<div a=\"\"></div><div a=x></div>");
        // no panic; the queries simply return without crashing the process
        let _ = tree.query_selector_all("div[a=\"");
        let _ = tree.query_selector_all("div[a='");
        let _ = tree.query_selector_all("div[a=\"\"]");
    }

    #[test]
    fn csr_class_postings_cover_64_through_128_distinct_classes() {
        use std::fmt::Write as _;
        for n in [64usize, 65, 100, 127, 128] {
            let mut html = String::from("<!doctype html><html><body>");
            for i in 0..n {
                let _ = write!(html, "<span id=\"e{i}\" class=\"c{i}\"></span>");
            }
            html.push_str("</body></html>");
            let tree = Tree::parse(&html);
            // Force warm SoA snapshot and CSR class postings.
            let _ = tree.soa_snapshot();
            let last_sel = format!(".c{}", n - 1);
            let edge_63 = ".c63";
            assert_eq!(
                tree.query_selector_all(edge_63).len(),
                1,
                "c63 missing for n={n}"
            );
            assert_eq!(
                tree.query_selector_all(&last_sel).len(),
                1,
                "last class {last_sel} missing for n={n}"
            );
            assert_eq!(
                tree.query_selector(&last_sel),
                tree.get_element_by_id(&format!("e{}", n - 1)),
                "query_selector/get_element_by_id mismatch for n={n}"
            );
            let set = crate::SelectorSet::compile(&[".c0", edge_63, &last_sel]).unwrap();
            let res = set.match_all(&tree, None);
            assert_eq!(res.matches[0].len(), 1, "SelectorSet .c0 n={n}");
            assert_eq!(res.matches[1].len(), 1, "SelectorSet .c63 n={n}");
            assert_eq!(res.matches[2].len(), 1, "SelectorSet {last_sel} n={n}");
            let flat = set.match_all_flat(&tree, None);
            assert_eq!(flat.matches_for(1).len(), 1, "flat .c63 n={n}");
            assert_eq!(flat.matches_for(2).len(), 1, "flat {last_sel} n={n}");
            // Absent value attribute O(1) short-circuit on warm SoA.
            assert!(tree
                .query_selector_all("span[data-missing=\"x\"]")
                .is_empty());
            assert_eq!(tree.query_selector("span[data-missing=\"x\"]"), None);
        }
    }

    #[test]
    fn cold_fast_plan_and_exact_tag_mask_edge_cases() {
        use std::fmt::Write as _;
        // Exercise self-sibling (`p ~ p`), adjacent with interleaved text, multi-attr,
        // repeated class vids, `:not(.cls)`, and >64 distinct tags fallback.
        let html = concat!(
            "<!doctype html><html><body>",
            "<div id=\"root\" class=\"example box\">",
            "<p class=\"note\">p0</p>text<p>p1</p><p class=\"other note\">p2</p>",
            "<div></div>text<p>after-div</p><p>second-after-div</p>",
            "<a data-k=\"1\" href=\"/a\">a1</a><a href=\"/b\">a2</a><a>no-href</a>",
            "</div>",
            "<section><p>outside-div</p><p>outside-p2</p></section>",
            "</body></html>",
        );
        let selectors = [
            "#root",
            "#missing",
            ".note",
            "div.example",
            "a[href]",
            "p:not(.note)",
            "div > p",
            "div p",
            "div + p",
            "div ~ p",
            "p ~ p",
            "p + p",
            "tr:nth-child(odd)",
        ];
        // Fresh cold tree per selector vs warm SelectorSet parity.
        let warm_tree = Tree::parse(html);
        let _ = warm_tree.soa_snapshot();
        let set = crate::SelectorSet::compile(&selectors).unwrap();
        let set_res = set.match_all(&warm_tree, None);
        for (idx, &sel) in selectors.iter().enumerate() {
            let cold_tree = Tree::parse(html);
            let compiled = cold_tree.compile_selector(sel).unwrap();
            let cold = compiled.select(&cold_tree, None);
            let warm = compiled.select(&warm_tree, None);
            assert_eq!(
                cold.len(),
                warm.len(),
                "cold vs warm len mismatch for {sel}"
            );
            assert_eq!(
                cold.len(),
                set_res.matches[idx].len(),
                "cold vs SelectorSet len mismatch for {sel}"
            );
            assert_eq!(
                compiled.first(&cold_tree, None).is_some(),
                !cold.is_empty(),
                "first mismatch for {sel}"
            );
        }
        // Explicitly verify `p ~ p` self-sibling counts:
        // inside div: p0, p1, p2, after-div, second-after-div -> 4 match `p ~ p`
        // inside section: outside-div, outside-p2 -> 1 matches `p ~ p`
        assert_eq!(warm_tree.query_selector_all("p ~ p").len(), 5);

        // > 64 distinct custom tags: verifies multi-tag descendant/sibling parity.
        let mut big = String::from("<!doctype html><html><body>");
        for i in 0..70 {
            let _ = write!(big, "<x-t{i}></x-t{i}>");
        }
        big.push_str("<x-t68><x-t69></x-t69></x-t68><x-t68></x-t68><x-t69></x-t69></body></html>");
        let big_tree = Tree::parse(&big);
        let big_set =
            crate::SelectorSet::compile(&["x-t68 x-t69", "x-t68 ~ x-t69", "x-t68 > x-t69"])
                .unwrap();
        let big_res = big_set.match_all(&big_tree, None);
        assert_eq!(big_res.matches[0].len(), 1);
        assert_eq!(big_res.matches[1].len(), 2);
        assert_eq!(big_res.matches[2].len(), 1);
        assert_eq!(big_tree.query_selector_all("x-t68 ~ x-t69").len(), 2);

        // Nested same-tag siblings & descendants (exercises general-sibling parent-change reset
        // and descendant last_parent memoization), plus mutation bypassing cold buffer.
        let nested_html = "<!doctype html><html><body><div><p id=\"p1\">1</p><div><p id=\"p2\">2</p></div><p id=\"p3\">3</p><span>x</span><p id=\"p4\">4</p></div></body></html>";
        for sel in ["div > p", "div p", "div + p", "div ~ p", "p ~ p", "p + p"] {
            let cold_t = Tree::parse(nested_html);
            let warm_t = Tree::parse(nested_html);
            let _ = warm_t.soa_snapshot();
            assert_eq!(
                cold_t.query_selector_all(sel).len(),
                warm_t.query_selector_all(sel).len(),
                "nested mismatch for {sel}"
            );
        }
        let mut mut_tree = Tree::parse(nested_html);
        let p3 = mut_tree.get_element_by_id("p3").unwrap();
        let body = mut_tree.query_selector("body").unwrap();
        mut_tree.append_child(body, p3);
        assert_eq!(mut_tree.query_selector_all("div > p").len(), 3);
        assert_eq!(mut_tree.query_selector_all("div + p").len(), 1);

        // `cold_buf_visit_tag_u16` NEON 32-wide / 16-wide / scalar tail boundary lengths.
        for len in [
            0usize, 1, 2, 15, 16, 17, 31, 32, 33, 47, 48, 49, 63, 64, 65, 97,
        ] {
            let mut tids = vec![1u16; len];
            for idx in (1..len).step_by(3) {
                tids[idx] = 7;
            }
            if len > 1 {
                tids[len - 1] = 7;
            }
            let expected: Vec<usize> = (1..len).filter(|&i| tids[i] == 7).collect();
            let mut got = Vec::new();
            super::cold_buf_visit_tag_u16(&tids, 7, |i| {
                got.push(i);
                false
            });
            assert_eq!(
                got, expected,
                "cold_buf_visit_tag_u16 mismatch at len={len}"
            );
            // Early-stop on first hit
            let mut first = None;
            super::cold_buf_visit_tag_u16(&tids, 7, |i| {
                first = Some(i);
                true
            });
            assert_eq!(
                first,
                expected.first().copied(),
                "cold_buf_visit_tag_u16 early stop mismatch at len={len}"
            );
        }

        // `soa_snapshot_preorder_fast` exact 63 vs 64 distinct attribute-name boundary.
        for n_attrs in [62usize, 63, 64, 65] {
            let mut doc =
                String::from("<!doctype html><html><body><div id=\"target\" class=\"hit\"");
            for k in 0..n_attrs.saturating_sub(2) {
                let _ = write!(doc, " data-a{k}=\"1\"");
            }
            doc.push_str("></div></body></html>");
            let t = Tree::parse(&doc);
            let _ = t.soa_snapshot();
            assert_eq!(t.query_selector_all("div#target.hit").len(), 1);
            let last_attr = format!("div[data-a{}]", n_attrs.saturating_sub(3));
            assert_eq!(
                t.query_selector_all(&last_attr).len(),
                1,
                "attr boundary mismatch for n_attrs={n_attrs}"
            );
        }

        // Cover cold_buf_matches_nth (even, 3n+1, -n+2, 2, first/last/only-child, nth-last-child),
        // cold_buf_matches_step/chain with classes & attrs, warm SoA :has(), and get_element_by_id edges
        // on BOTH fast-parsed (`has_parse_indices == true`, requires `<head></head>`) AND fallback trees (`has_parse_indices == false`).
        let mut nth_html_fast = String::from(concat!(
            "<!DOCTYPE html><html><head></head><body>",
            "<div id=\"main\" class=\"wrap active\" data-kind=\"primary\">",
            "<ul class=\"list\">",
            "<li class=\"item a\" data-n=\"1\">1</li>",
            "<li class=\"item b\" data-n=\"2\">2</li>",
            "<li class=\"item a\" data-n=\"3\">3</li>",
            "<li class=\"item b\" data-n=\"4\">4</li>",
            "<li class=\"item a\" data-n=\"5\">5</li>",
            "</ul>",
            "<section class=\"box\"><span class=\"solo\">only</span></section>",
            "<div id=\"dup\">d1</div><div id=\"dup\">d2</div>",
        ));
        for i in 0..70 {
            use std::fmt::Write as _;
            let _ = write!(nth_html_fast, "<p class=\"pcls\" data-i=\"{i}\">row{i}</p>");
        }
        nth_html_fast.push_str("</div></body></html>");
        let nth_html_fallback = format!(
            "<!DOCTYPE html><html><head></head><body><svg><g/></svg>{}",
            &nth_html_fast["<!DOCTYPE html><html><head></head><body>".len()..]
        );

        let warm_nth = Tree::parse(&nth_html_fast);
        warm_nth.warm_soa_index();
        for sel in [
            "li:nth-child(odd)",
            "li:nth-child(even)",
            "li:nth-child(3n+1)",
            "li:nth-child(-n+2)",
            "li:nth-child(2)",
            "li:nth-last-child(odd)",
            "li:nth-last-child(2)",
            "li:first-child",
            "li:last-child",
            "span:only-child",
            "div.wrap > ul.list > li.item.a",
            "div.wrap li[data-n=\"3\"]",
            "div.wrap li[data-n]",
            "li.item:not(.a)",
            "li.a + li.b",
            "li.a ~ li.b",
            "ul.list:has(> li.b)",
            "div.wrap:has(span.solo)",
            "div.wrap:has(.missing)",
            "li:not(.a)",
            "li:not(.missing)",
            "p.pcls",
            "p[data-i]",
            "#main",
            "#main.wrap",
            "#dup",
            "#nonexistent",
        ] {
            let cold_nth = Tree::parse(&nth_html_fast);
            let c_all = cold_nth.query_selector_all(sel);
            let w_all = warm_nth.query_selector_all(sel);
            assert_eq!(c_all.len(), w_all.len(), "cold/warm all mismatch for {sel}");
            let cold_first_tree = Tree::parse(&nth_html_fast);
            let c_first = cold_first_tree.query_selector(sel);
            let w_first = warm_nth.query_selector(sel);
            assert_eq!(
                c_first.is_some(),
                w_first.is_some(),
                "cold/warm first mismatch for {sel}"
            );
            let compiled = warm_nth.compile_selector(sel).unwrap();
            assert_eq!(compiled.select_uncached(&warm_nth, None).len(), w_all.len());
            assert_eq!(
                compiled.first_uncached(&warm_nth, None).is_some(),
                w_first.is_some()
            );
            // UTF-16 selector parser coverage
            let units: Vec<u16> = sel.encode_utf16().collect();
            let u_comp = super::CompiledSelector::parse_units(&units).unwrap();
            assert_eq!(u_comp.select(&warm_nth, None).len(), w_all.len());
        }
        // Extra UTF-16 selector forms (namespaces, attr matchers, functional pseudos, comments)
        for usel in [
            "*|div.wrap",
            "|div",
            "div/*comment*/[data-kind~=\"primary\" i][data-kind|=\"primary\" s][data-kind^=\"pri\"][data-kind$=\"ary\"][data-kind*=\"ima\"]",
            "li:nth-child(2n+1 of .item)",
            "li:nth-last-child(1 of .item)",
            "li:nth-of-type(2)",
            "li:nth-last-of-type(1)",
            "li:is(.a, .b):where(li):not(.missing)",
            "ul:has(> li.a):lang(en):dir(ltr)",
        ] {
            let units: Vec<u16> = usel.encode_utf16().collect();
            let _ = super::CompiledSelector::parse_units(&units);
        }
        assert!(warm_nth.get_element_by_id("main").is_some());
        assert!(warm_nth.get_element_by_id("dup").is_some());
        assert!(warm_nth.get_element_by_id("nope").is_none());
        assert!(warm_nth.get_element_by_id("").is_none());
        let cold_id = Tree::parse(&nth_html_fast);
        assert!(cold_id.get_element_by_id("main").is_some());
        assert!(cold_id.get_element_by_id("nope").is_none());
        // Fallback tree (`has_parse_indices == false`) covering linear id scan in both get_element_by_id & query_selector
        let fb_id = Tree::parse(&nth_html_fallback);
        assert!(fb_id.get_element_by_id("main").is_some());
        assert!(fb_id.get_element_by_id("nope").is_none());
        let fb_id2 = Tree::parse(&nth_html_fallback);
        assert!(fb_id2.query_selector("#main").is_some());
        assert!(fb_id2.query_selector("#nope").is_none());
        assert_ne!(fb_id2.query_selector_all("li:nth-last-child(odd)").len(), 0);

        // Cover Tree::closest, quirks-mode UTF-16 class matching (`has_class_units_quirks`),
        // and Navigator default trait methods (`child_position`, `child_last_index`, `type_index`,
        // `type_last_index`, `is_first_of_type`, `is_last_of_type`, `some_element_child`, `element_siblings`, `same_type`).
        let li = warm_nth.query_selector("li").unwrap();
        assert!(warm_nth.closest(li, "ul").is_some());
        assert!(warm_nth.closest(li, "section.missing").is_none());
        let quirks = Tree::parse("<html><body><div class=\"MyBox\">x</div></body></html>");
        let q_sel: Vec<u16> = ".mybox".encode_utf16().collect();
        assert_eq!(quirks.query_selector_all_units(&q_sel).len(), 1);
        let q_sel_miss: Vec<u16> = ".other".encode_utf16().collect();
        assert_eq!(quirks.query_selector_all_units(&q_sel_miss).len(), 0);

        let nav = DefaultNav(&warm_nth);
        let ul = warm_nth.query_selector("ul").unwrap();
        let all_lis = warm_nth.query_selector_all("li");
        let mid_li = if all_lis.len() >= 2 { all_lis[1] } else { li };
        let _ = super::Navigator::child_position(&nav, mid_li);
        let _ = super::Navigator::child_last_index(&nav, mid_li);
        let _ = super::Navigator::type_index(&nav, mid_li);
        let _ = super::Navigator::type_last_index(&nav, mid_li);
        let _ = super::Navigator::is_first_of_type(&nav, mid_li);
        let _ = super::Navigator::is_last_of_type(&nav, mid_li);
        let _ = super::Navigator::is_first_of_type(&nav, li);
        let _ = super::Navigator::is_last_of_type(&nav, *all_lis.last().unwrap());
        let _ = super::Navigator::some_element_child(&nav, ul, &mut |c| c == mid_li);
        let _ = super::Navigator::some_element_child(&nav, ul, &mut |_| false);
        // SVG <a xlink:href> :link/:any-link & :popover pseudo
        let svg_a = Tree::parse("<!DOCTYPE html><html><head></head><body><svg><a xlink:href=\"#x\">s</a><a href=\"#y\">h</a></svg></body></html>");
        assert_eq!(svg_a.query_selector_all("a:link").len(), 2);
        let _ = svg_a.query_selector_all(":popover");

        // Wave 6: foster-parented tree (`has_parse_indices == false`, `id_attr_nid == Some(_)`)
        let foster = Tree::parse("<!DOCTYPE html><html><head></head><body><table><div id=\"foster\">x</div><tr><td>1</td></tr></table></body></html>");
        assert!(foster.get_element_by_id("foster").is_some());
        assert!(foster.get_element_by_id("miss").is_none());
        let foster2 = Tree::parse("<!DOCTYPE html><html><head></head><body><table><div id=\"foster\">x</div><tr><td>1</td></tr></table></body></html>");
        assert!(foster2.query_selector("#foster").is_some());
        assert!(foster2.query_selector("#miss").is_none());

        // Quirks mode UTF-16 class matching (`has_class_units_quirks`) with lone surrogate
        let mut q_u16 = Tree::parse("<html><body><div>x</div></body></html>");
        let q_div = q_u16.query_selector("div").unwrap();
        q_u16.set_attribute_utf16(q_div, "class", &[0x0041, 0xD800, 0x0020, 0x0042]); // "A\u{d800} B"
        assert!(q_u16.matches_units(q_div, &[0x002E, 0x0062])); // ".b"
        assert!(!q_u16.matches_units(q_div, &[0x002E, 0x0063])); // ".c"

        // Single-pos + single-neg class compound & bulk `:has(...)` on mutated cold tree
        let mut cold_cls = Tree::parse("<!DOCTYPE html><html><head></head><body><div class=\"card\"><span class=\"badge\">1</span></div><div class=\"card blocked\">2</div></body></html>");
        let body_h = cold_cls.query_selector("body").unwrap();
        let extra_div = cold_cls.create_element("div");
        cold_cls.set_attribute(extra_div, "class", "card");
        cold_cls.append_child(body_h, extra_div);
        assert_eq!(
            cold_cls.query_selector_all("div.card:not(.blocked)").len(),
            2
        );
        assert_eq!(cold_cls.query_selector_all(".card:has(.badge)").len(), 1);
        assert_eq!(cold_cls.query_selector_all(".card:has(> .badge)").len(), 1);
        // Exercise DefaultNav::next_element_sibling on first/last li
        let _ = super::Navigator::next_element_sibling(&nav, li);
        let _ = super::Navigator::next_element_sibling(&nav, *all_lis.last().unwrap());
    }

    struct DefaultNav<'a>(&'a Tree);
    impl super::Navigator for DefaultNav<'_> {
        fn tree(&self) -> &Tree {
            self.0
        }
        fn parent(&self, h: crate::Handle) -> Option<crate::Handle> {
            self.0.parent(h)
        }
        fn previous_element_sibling(&self, h: crate::Handle) -> Option<crate::Handle> {
            let mut cur = self.0.previous_sibling(h);
            while let Some(n) = cur {
                if self.0.node_type(n) == crate::rtdom::tree::NodeType::Element {
                    return Some(n);
                }
                cur = self.0.previous_sibling(n);
            }
            None
        }
        fn next_element_sibling(&self, h: crate::Handle) -> Option<crate::Handle> {
            let mut cur = self.0.next_sibling(h);
            while let Some(n) = cur {
                if self.0.node_type(n) == crate::rtdom::tree::NodeType::Element {
                    return Some(n);
                }
                cur = self.0.next_sibling(n);
            }
            None
        }
        fn element_siblings(&self, h: crate::Handle) -> Vec<crate::Handle> {
            let Some(p) = self.0.parent(h) else {
                return Vec::new();
            };
            self.0
                .children(p)
                .into_iter()
                .filter(|&c| self.0.node_type(c) == crate::rtdom::tree::NodeType::Element)
                .collect()
        }
        fn same_type(&self, a: crate::Handle, b: crate::Handle) -> bool {
            self.0.local_name(a) == self.0.local_name(b)
                && self.0.namespace(a) == self.0.namespace(b)
        }
        fn type_name(&self, h: crate::Handle) -> Option<&str> {
            self.0.local_name(h)
        }
        fn is_root(&self, h: crate::Handle) -> bool {
            self.0.parent(h) == Some(self.0.root())
        }
        fn is_empty(&self, h: crate::Handle) -> bool {
            self.0.children(h).is_empty()
        }
        fn some_descendant(
            &self,
            root: crate::Handle,
            pred: &mut dyn FnMut(crate::Handle) -> bool,
        ) -> bool {
            for c in self.0.children(root) {
                if pred(c) || self.some_descendant(c, pred) {
                    return true;
                }
            }
            false
        }
    }

    #[test]
    fn wave2_cold_soa_id_scan_multi_attr_has_and_navigator_coverage() {
        // 1) Non-fast-parse tree (has_parse_indices == false, id_attr_nid == Some) via foster-parenting
        //    and parse_with_source_positions -> exercises get_element_by_id & get_element_by_id_uncached slow-cold scan
        let slow_html = "<!DOCTYPE html><html><body><table><div data-a=\"1\" id=\"other\">x</div><div data-a=\"1\" id=\"target\">hit</div><tr><td>c</td></tr></table></body></html>";
        for t in [
            Tree::parse(slow_html),
            Tree::parse_with_source_positions(slow_html),
        ] {
            assert!(t.get_element_by_id("target").is_some());
            assert!(t.get_element_by_id("missing").is_none());
            assert!(t.query_selector("#target").is_some());
            assert!(t.query_selector("#missing").is_none());
        }
        // 2) Cold un-warmed fast-parse tree with multi-attr elements, combinators, :nth-child, :has with anchor+witness classes
        let cold_html = concat!(
            "<!DOCTYPE html><html><body>",
            "<section class=\"sec\" data-s=\"1\">",
            "<div data-a=\"1\" data-b=\"2\" id=\"d1\" class=\"a b\">",
            "<p data-a=\"1\" data-b=\"2\" class=\"p1\">1</p>",
            "<span data-a=\"1\" data-b=\"2\" class=\"s1\">2</span>",
            "<p data-a=\"1\" data-b=\"3\" class=\"p2\">3</p>",
            "</div></section></body></html>",
        );
        for sel in [
            "div[data-b=\"2\"]",
            "[data-b=\"2\"]",
            "[data-b]",
            "div > p[data-b=\"2\"]",
            "div p:nth-child(3)",
            "section.sec div.a p.p2",
            "p + span",
            "p ~ p",
            "div.a:has(span.s1)",
            "div.a:has(> p.p1)",
            "div.a:has(p.p1 + span.s1)",
            "section.sec > div.a > span.s1",
            "article div.a > span.s1",
        ] {
            let cold = Tree::parse(cold_html);
            let res_cold = cold.query_selector_all(sel);
            let first_cold = cold.query_selector(sel);
            assert_eq!(first_cold, res_cold.first().copied(), "sel={sel}");
        }
        // 3) Direct DefaultNav & ScopedNavigator methods
        let nav_tree = Tree::parse("<!DOCTYPE html><html><body><div id=\"w\"><p id=\"p1\">1</p>text<span>2</span>text<p id=\"p2\">3</p><em></em></div></body></html>");
        let w = nav_tree.get_element_by_id("w").unwrap();
        let p = nav_tree.query_selector("p").unwrap();
        let p2 = nav_tree.get_element_by_id("p2").unwrap();
        let em = nav_tree.query_selector("em").unwrap();
        let dn = DefaultNav(&nav_tree);
        assert_eq!(Navigator::tree(&dn).root(), nav_tree.root());
        assert_eq!(Navigator::type_name(&dn, p), Some("p"));
        assert!(!Navigator::is_root(&dn, p));
        assert!(Navigator::is_empty(&dn, em));
        assert!(!Navigator::is_empty(&dn, w));
        assert_eq!(Navigator::element_siblings(&dn, p).len(), 4);
        assert_eq!(Navigator::element_siblings(&dn, nav_tree.root()).len(), 0);
        assert!(Navigator::same_type(&dn, p, p));
        assert!(Navigator::next_element_sibling(&dn, p).is_some());
        assert!(Navigator::previous_element_sibling(&dn, p2).is_some());
        assert_eq!(Navigator::type_index(&dn, p2), 2);
        assert_eq!(Navigator::type_last_index(&dn, p), 2);
        assert!(!Navigator::is_first_of_type(&dn, p2));
        assert!(!Navigator::is_last_of_type(&dn, p));
        let live = LiveNavigator(&nav_tree);
        #[cfg(feature = "full-dom")]
        {
            let scoped = super::ScopedNavigator::new(live, w, None);
            assert_eq!(Navigator::element_siblings(&scoped, p).len(), 4);
            assert!(Navigator::same_type(&scoped, p, p));
        }
    }

    #[test]
    fn inline_coverage_query_paths() {
        use crate::rtdom::query::{Combinator, SelectorError};
        // SelectorError Display variants
        let errs = [
            SelectorError::UnterminatedAttribute,
            SelectorError::UnexpectedChar('!'),
            SelectorError::EmptyCompound,
            SelectorError::Invalid("bad"),
        ];
        for e in errs {
            assert!(!e.to_string().is_empty());
        }

        // Combinator::memo_tag variants
        assert_eq!(Combinator::Descendant.memo_tag(), 0);
        assert_eq!(Combinator::Child.memo_tag(), 1);
        assert_eq!(Combinator::Adjacent.memo_tag(), 2);
        assert_eq!(Combinator::GeneralSibling.memo_tag(), 3);
        assert_eq!(Combinator::Column.memo_tag(), 4);
        assert_eq!(Combinator::Custom('x', None).memo_tag(), ('x' as u32) + 5);

        // get_element_by_id & scan_element_by_id_slow
        let tree = Tree::parse(
            "<!DOCTYPE html><html><body><div id=\"a\"><span id=\"b\"></span></div>\
             <table><colgroup><col class=\"c1\"><col class=\"c2\"></colgroup>\
             <tbody><tr><td id=\"td1\" colspan=\"2\">1</td><td id=\"td2\">2</td></tr></tbody></table>\
             </body></html>",
        );
        assert!(tree.get_element_by_id("").is_none());
        assert!(tree.get_element_by_id("nonexistent").is_none());
        assert!(tree.get_element_by_id("b").is_some());
        assert!(tree.scan_element_by_id_slow("b").is_some());
        assert!(tree.scan_element_by_id_slow("missing").is_none());

        // Column combinator (same_table_column / cell_column_range)
        let col_tds = tree.query_selector_all("col.c1 || td");
        assert_eq!(col_tds.len(), 1);

        // :not(.a) simple class not candidates
        let not_c1 = tree.query_selector_all("col:not(.c1)");
        assert_eq!(not_c1.len(), 1);
    }

    #[test]
    fn query_rs_shard1_uncovered_branches_and_closures() {
        let mut tree = Tree::parse(
            "<!DOCTYPE html><html><body>\
            <div id=\"d1\" class=\"a b\" data-x=\"1\"><span></span><p></p><span></span></div>\
            <form><button type=\"button\" id=\"b1\">b</button><button type=\"reset\" id=\"b2\">r</button></form>\
            <div id=\"host\"></div>\
            </body></html>",
        );
        for sel in [
            "div:state(123bad)",
            "div:-webkit-any(div > span)",
            "div:dir(123)",
            "div:host-context",
            "div:nth-child(2n-2147483649)",
            "div:empty",
            "span:only-of-type",
            "span:nth-of-type(2)",
            "button:default",
            "div:has(span.a[data-x=\"1\"])",
        ] {
            let _ = tree.query_selector_all(sel);
        }

        assert!(!super::has_class("a b", ""));

        let mut frag_tree = Tree::parse("");
        let frag = frag_tree.create_document_fragment();
        let svg_item = frag_tree.create_element_ns("item", crate::rtdom::tree::Namespace::Svg);
        frag_tree.append_child(frag, svg_item);
        let nav = LiveNavigator(&frag_tree);
        assert_eq!(nav.parent(frag), None);
        assert_eq!(nav.child_position(frag), (1, 1));
        assert_eq!(nav.type_position(frag), (1, 1));
    }

    #[test]
    fn coverage_final_a_inline_id_and_cold_soa() {
        let mut tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div id="a" class="c1 c2"><span class="s1">1</span></div>
            <div id="b" class="c1 c2"><span class="s1">2</span></div>
            <div class="c1"><span class="s2">3</span></div>
            </body></html>"#,
        );
        tree.buf.has_parse_indices = false;
        assert!(tree.find_element_by_id_uncached("").is_none());
        assert!(tree.find_element_by_id_uncached("b").is_some());
        assert!(tree.find_element_by_id_uncached("missing").is_none());
        assert!(tree.get_element_by_id("a").is_some());
        assert!(tree.get_element_by_id("missing2").is_none());

        // Cold SOA with has_parse_indices = false and repeated class values
        assert_eq!(tree.query_selector_all("div.c1").len(), 3);
        assert_eq!(tree.query_selector_all(".c1:not(.c2)").len(), 1);
        assert!(tree.query_selector("div.c1").is_some());
        assert!(tree.query_selector(".c1.c2").is_some());
    }

    #[test]
    fn coverage_w1_get_element_by_id_cold_no_parse_indices() {
        let mut tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div>plain</div>
            <div data-x="1"><p id="other"></p><p id="target"></p></div>
            </body></html>"#,
        );
        tree.buf.has_parse_indices = false;
        assert!(tree.get_element_by_id("target").is_some());
        assert!(tree.get_element_by_id("missing").is_none());
    }

    #[test]
    fn coverage_w1_cold_small_tree_query_first_and_all() {
        let mut tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div><p data-x="1">a</p><span data-x="2">b</span></div>
            </body></html>"#,
        );
        tree.buf.has_parse_indices = false;
        assert!(tree.query_selector("p[data-x='1']").is_some());
        assert!(tree.query_selector("p[data-x='9']").is_none());
        assert!(tree.query_selector("*[data-x='2']").is_some());
        assert!(tree.query_selector("*[data-x='9']").is_none());
        assert_eq!(tree.query_selector_all("p[data-x='1']").len(), 1);
        assert_eq!(tree.query_selector_all("div > p[data-x='1']").len(), 1);
    }

    #[test]
    fn coverage_w1_collect_bulk_has_and_ancestor_bloom() {
        let tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div class="anchor"><span class="witness">1</span></div>
            <div class="anchor"><span>2</span></div>
            <div><span><p class="c">3</p></span></div>
            <div class="a"><div class="b"><p class="c">4</p></div></div>
            </body></html>"#,
        );
        assert_eq!(tree.query_selector_all(".anchor:has(.witness)").len(), 1);
        assert_eq!(tree.query_selector_all(".a .b .c").len(), 1);
    }

    #[test]
    fn coverage_w1_class_nodes_fast_path_extra_preds() {
        let tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div>
                <p class="note" data-x="1">1</p>
                <p class="other" data-x="1">2</p>
                <p class="note" data-x="2">3</p>
                <span class="note a b" data-x="1">4</span>
            </div>
            </body></html>"#,
        );
        assert_eq!(tree.query_selector_all(".note[data-x='1']").len(), 2);
        assert_eq!(tree.query_selector_all("p.note[data-x='1']").len(), 1);
        assert_eq!(tree.query_selector_all("div > p.note").len(), 2);
        assert_eq!(tree.query_selector_all("span.note.a").len(), 1);
    }

    #[test]
    fn coverage_w1_cold_class_second_attr_and_zero_class() {
        let mut html = String::from("<!DOCTYPE html><html><body>");
        for _ in 0..520 {
            html.push_str("<p id=\"a\" class=\"note\">x</p><p id=\"b\" data-k=\"v\">y</p>");
        }
        html.push_str("</body></html>");
        let mut tree = Tree::parse(&html);
        tree.buf.has_parse_indices = false;
        assert_eq!(tree.query_selector_all("p.note").len(), 520);
        assert_eq!(tree.query_selector_all("p:not(.note)").len(), 520);

        let mut zero_cls = Tree::parse("<!DOCTYPE html><html><body><p>x</p><p>y</p></body></html>");
        zero_cls.buf.has_parse_indices = false;
        assert_eq!(zero_cls.query_selector_all("p:not(.note)").len(), 2);
    }

    #[test]
    fn coverage_w1_cold_nth_child_memo_and_chain() {
        let mut tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div>text<p>1</p>text<p><span>a</span></p></div>
            <div><p>2</p><p><span>b</span></p></div>
            </body></html>"#,
        );
        tree.buf.has_parse_indices = false;
        assert_eq!(tree.query_selector_all("p:nth-child(2)").len(), 2);
        assert_eq!(tree.query_selector_all("p:nth-child(2) > span").len(), 2);
    }

    #[test]
    fn coverage_w4_1_cold_query_selector_and_nth_ancestor() {
        let mut tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div class="a">
                <p id="p1" class="c1">1</p>
                <p id="p2" class="c1 c2" data-x="1"><span>hit</span></p>
            </div>
            <section>
                <div><span>first</span></div>
                <div><span>second</span></div>
            </section>
            </body></html>"#,
        );
        tree.buf.has_parse_indices = false;

        // L5283-5305: query_selector (single) with tag_id Some and None
        assert!(tree.query_selector("p:nth-child(2)").is_some());
        assert!(tree.query_selector("p:nth-child(99)").is_none());
        assert!(tree.query_selector(":nth-child(2)").is_some());
        assert!(tree.query_selector(":nth-child(99)").is_none());
        assert!(tree.query_selector("div > p:nth-child(2)").is_some());

        // L4196-4205: :nth-child on non-subject step (nth_memo = None)
        assert_eq!(tree.query_selector_all("div:nth-child(2) > span").len(), 1);

        // L5167-5175: cold_buf_query_selector_all with tag_id and has_parse_indices = false
        assert_eq!(tree.query_selector_all("p:nth-child(2)").len(), 1);
        assert_eq!(tree.query_selector_all("div > p:nth-child(2)").len(), 1);
    }

    #[test]
    fn coverage_w4_1_class_postings_and_chains() {
        let mut tree = Tree::parse(
            r#"<!DOCTYPE html><html><body>
            <div class="wrap">
                <p class="c1" data-x="1">1</p>
                <p class="c1 c2" data-x="2">2</p>
                <span class="c1" data-x="1">3</span>
            </div>
            <section><p class="c1" data-x="1">4</p></section>
            </body></html>"#,
        );
        // L4764-4773 & L4797-4813: class postings with extra predicates and chains
        assert_eq!(tree.query_selector_all("p.c1[data-x='1']").len(), 2);
        assert_eq!(
            tree.query_selector_all("div.wrap > p.c1[data-x='1']").len(),
            1
        );
        assert_eq!(tree.query_selector_all("div.wrap > p.c1.c2").len(), 1);
        assert_eq!(tree.query_selector_all("p.c1:not(.c2)").len(), 2);
    }

    #[test]
    fn coverage_w4_1_ancestor_bloom_and_bulk_has() {
        let tree = Tree::parse(
            r##"<!DOCTYPE html><html><body>
            <div class="outer"><div class="inner"><span class="leaf">1</span></div></div>
            <section class="anchor"><p class="witness">w</p></section>
            <div class="anchor"><span class="other">o</span></div>
            <svg><linearGradient id="g"><stop/></linearGradient><use xlink:href="#g"/></svg>
            </body></html>"##,
        );
        // L2919-2929: k >= 2 ancestor bloom rejection
        assert_eq!(tree.query_selector_all("article div span.leaf").len(), 0);
        assert_eq!(
            tree.query_selector_all("#missing .inner span.leaf").len(),
            0
        );

        // L6204-6214: class_has_parts bulk :has()
        assert_eq!(tree.query_selector_all(".anchor:has(.witness)").len(), 1);
        assert_eq!(tree.query_selector_all(".anchor:has(> .witness)").len(), 1);

        // L5921-5924 & L5966-5972: uppercase SVG tag & prefixed attr in :has() snapshot
        assert_eq!(tree.query_selector_all("svg:has(stop)").len(), 1);
    }

    #[test]
    fn coverage_w5_s1_private_helpers() {
        // L2501: has_class_units_quirks with empty wanted
        assert!(!super::has_class_units_quirks(&[b'a' as u16], &[]));

        // L5167-5175 & L5283-5292: cold_buf tag scan when has_parse_indices is false
        let mut tree =
            Tree::parse("<!DOCTYPE html><html><body><div><p>1</p><p>2</p></div></body></html>");
        tree.buf.has_parse_indices = false;
        assert_eq!(tree.query_selector_all("p").len(), 2);
        assert_eq!(tree.query_selector_all("div > p").len(), 2);
        assert!(tree.query_selector("p").is_some());
        assert!(tree.query_selector("div > p").is_some());
        assert!(tree.query_selector("article").is_none());

        // L6078-6079: query_candidates returning Exact
        let sels = parse_selector_list_str("div > p");
        let cands = tree.query_candidates("div > p", &sels);
        assert!(matches!(*cands, Candidates::Exact(ref v) if v.len() == 2));
        let empty_sels = parse_selector_list_str("article");
        let empty_cands = tree.query_candidates("article", &empty_sels);
        assert!(matches!(*empty_cands, Candidates::Exact(ref v) if v.is_empty()));
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "../tests/inline_query.rs"]
mod cov_inline;

#[cfg(all(test, feature = "full-dom"))]
#[path = "../tests/inline_query_b.rs"]
mod cov_inline_b;

#[cfg(all(test, feature = "full-dom"))]
#[path = "../tests/inline_query_c.rs"]
mod cov_inline_c;
