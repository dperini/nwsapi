use super::{
    cascade, units, CompiledRelativeSelector, CompiledSelector, Complex, PreparedList, Pseudo,
    SelectorError,
};
#[cfg(feature = "full-dom")]
use super::{Handle, Tree};
use rustc_hash::FxHashMap;
use std::collections::hash_map::Entry;
use std::fmt;
use std::rc::Rc;

/// The syntax accepted by a registered pseudo-class or pseudo-element.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SelectorArity {
    /// A bare selector such as `:featured` or `::featured`.
    Flag,
    /// A functional selector such as `:rating(5)` or `::rating(5)`.
    Function,
    /// Either spelling, for plugins whose expression makes the argument optional.
    Optional,
}

impl SelectorArity {
    fn accepts(self, has_argument: bool) -> bool {
        match self {
            Self::Flag => !has_argument,
            Self::Function => has_argument,
            Self::Optional => true,
        }
    }
}

/// CSS spellings matched by a plugin registration.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SelectorForm {
    PseudoClass,
    PseudoElement,
    Either,
}

struct RegisteredSelector {
    pseudo: String,
    arity: SelectorArity,
    form: SelectorForm,
    callback: SelectorCallback,
}

/// A predicate over the live tree and an optional CSS argument.
/// Functional arguments are passed as CSS source, with escapes still present.
#[cfg(feature = "full-dom")]
pub type SelectorPredicate = fn(&Tree, Handle, Option<&str>) -> bool;

/// Compare existing attribute and selector values as original UTF-16 code units.
/// The third argument reports whether ASCII case-insensitive matching was requested.
pub type AttributePredicate = fn(&[u16], &[u16], bool) -> bool;

/// Visit candidates on the left side of a custom combinator, given its right node.
/// Stop and return true when the visitor returns true. Otherwise return false.
/// Candidates must belong to the same tree.
#[cfg(feature = "full-dom")]
pub type CombinatorResolver = fn(&Tree, Handle, &mut dyn FnMut(Handle) -> bool) -> bool;

#[cfg(feature = "full-dom")]
type SelectorCallbackFn = dyn Fn(&Tree, Handle, Option<&str>) -> bool;
type AttributeCallbackFn = dyn Fn(&[u16], &[u16], bool) -> bool;
#[cfg(feature = "full-dom")]
type CombinatorCallbackFn = dyn Fn(&Tree, Handle, &mut dyn FnMut(Handle) -> bool) -> bool;

#[cfg(feature = "full-dom")]
#[derive(Clone)]
/// A retained native selector predicate, including its captured plugin state.
pub struct SelectorCallback(Rc<SelectorCallbackFn>);

#[cfg(not(feature = "full-dom"))]
#[derive(Clone)]
pub enum SelectorCallback {
    Stub,
    LocalName(String),
    Const(bool),
}

#[cfg(feature = "full-dom")]
impl SelectorCallback {
    fn new(callback: impl Fn(&Tree, Handle, Option<&str>) -> bool + 'static) -> Self {
        Self(Rc::new(callback))
    }

    pub fn matches(&self, tree: &Tree, node: Handle, argument: Option<&str>) -> bool {
        (self.0)(tree, node, argument)
    }
}

impl fmt::Debug for SelectorCallback {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("SelectorCallback(..)")
    }
}

#[derive(Clone)]
pub(super) struct AttributeCallback(Rc<AttributeCallbackFn>);

impl AttributeCallback {
    fn new(callback: impl Fn(&[u16], &[u16], bool) -> bool + 'static) -> Self {
        Self(Rc::new(callback))
    }

    pub(super) fn matches(&self, got: &[u16], wanted: &[u16], insensitive: bool) -> bool {
        (self.0)(got, wanted, insensitive)
    }
}

impl fmt::Debug for AttributeCallback {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("AttributeCallback(..)")
    }
}

#[cfg(feature = "full-dom")]
#[derive(Clone)]
/// A retained native combinator resolver.
pub struct CombinatorCallback(Rc<CombinatorCallbackFn>);

#[cfg(not(feature = "full-dom"))]
#[derive(Clone)]
pub enum CombinatorCallback {
    Stub,
    Identity,
}

#[cfg(feature = "full-dom")]
impl CombinatorCallback {
    fn new(
        callback: impl Fn(&Tree, Handle, &mut dyn FnMut(Handle) -> bool) -> bool + 'static,
    ) -> Self {
        Self(Rc::new(callback))
    }

    pub fn visit(
        &self,
        tree: &Tree,
        node: Handle,
        visitor: &mut dyn FnMut(Handle) -> bool,
    ) -> bool {
        (self.0)(tree, node, visitor)
    }
}

impl fmt::Debug for CombinatorCallback {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("CombinatorCallback(..)")
    }
}

/// Lightweight zero-dependency matcher for `CFG.operators` regex patterns
/// (supporting alternation `|`, groups `(...)`/`(?:...)`, lookarounds
/// `(?=...)`/`(?!...)`/`(?<=...)`/`(?<!...)`, character classes `[...]`/`[^...]`,
/// quantifiers `?`/`*`/`+`/`{m}`/`{m,}`/`{m,n}` with lazy `?` suffixes,
/// wildcard `.`, anchors `^`/`$`, shorthands `\d`/`\D`/`\w`/`\W`/`\s`/`\S`,
/// and escapes `\n`/`\r`/`\t`/`\f`/`\v`/`\0`/`\xHH`/`\uHHHH`/`\u{H...}`/literals)
/// without pulling in external regex crates or Unicode tables.
#[derive(Clone)]
struct OperatorPattern {
    alts: Vec<Vec<OpAtom>>,
    ignore_case: bool,
}

#[derive(Clone, Copy)]
enum ShorthandClass {
    Digit,
    NotDigit,
    Word,
    NotWord,
    Space,
    NotSpace,
}

impl ShorthandClass {
    #[inline]
    fn matches(self, c: char) -> bool {
        match self {
            Self::Digit => c.is_ascii_digit(),
            Self::NotDigit => !c.is_ascii_digit(),
            Self::Word => c.is_ascii_alphanumeric() || c == '_',
            Self::NotWord => !(c.is_ascii_alphanumeric() || c == '_'),
            Self::Space => c.is_whitespace() || matches!(c, '\x0b' | '\x0c' | '\u{FEFF}'),
            Self::NotSpace => !(c.is_whitespace() || matches!(c, '\x0b' | '\x0c' | '\u{FEFF}')),
        }
    }
}

#[derive(Clone)]
enum ClassItem {
    Range(char, char),
    Shorthand(ShorthandClass),
}

enum ParsedEscape {
    Char(char),
    Shorthand(ShorthandClass),
}

#[derive(Clone)]
enum OpAtom {
    Lit(char),
    Any,
    AnchorStart,
    AnchorEnd,
    Shorthand(ShorthandClass),
    Class {
        negated: bool,
        items: Vec<ClassItem>,
    },
    Group(OperatorPattern),
    Lookahead {
        positive: bool,
        inner: OperatorPattern,
    },
    Lookbehind {
        positive: bool,
        inner: OperatorPattern,
    },
    Quant {
        inner: Box<OpAtom>,
        min: usize,
        max: Option<usize>,
        lazy: bool,
    },
}

fn hex_val(ch: char) -> Option<u32> {
    match ch {
        '0'..='9' => Some(u32::from(ch) - u32::from('0')),
        'a'..='f' => Some(u32::from(ch) - u32::from('a') + 10),
        'A'..='F' => Some(u32::from(ch) - u32::from('A') + 10),
        _ => None,
    }
}

fn parse_fixed_hex(chars: &[char], pos: &mut usize, count: usize) -> Option<char> {
    if *pos + count > chars.len() {
        return None;
    }
    let mut val = 0u32;
    for k in 0..count {
        val = (val << 4) | hex_val(chars[*pos + k])?;
    }
    *pos += count;
    char::from_u32(val)
}

fn parse_escape(chars: &[char], pos: &mut usize) -> Option<ParsedEscape> {
    let esc = *chars.get(*pos)?;
    *pos += 1;
    match esc {
        'd' => Some(ParsedEscape::Shorthand(ShorthandClass::Digit)),
        'D' => Some(ParsedEscape::Shorthand(ShorthandClass::NotDigit)),
        'w' => Some(ParsedEscape::Shorthand(ShorthandClass::Word)),
        'W' => Some(ParsedEscape::Shorthand(ShorthandClass::NotWord)),
        's' => Some(ParsedEscape::Shorthand(ShorthandClass::Space)),
        'S' => Some(ParsedEscape::Shorthand(ShorthandClass::NotSpace)),
        'n' => Some(ParsedEscape::Char('\n')),
        'r' => Some(ParsedEscape::Char('\r')),
        't' => Some(ParsedEscape::Char('\t')),
        'f' => Some(ParsedEscape::Char('\x0c')),
        'v' => Some(ParsedEscape::Char('\x0b')),
        '0' => Some(ParsedEscape::Char('\0')),
        'x' => Some(ParsedEscape::Char(parse_fixed_hex(chars, pos, 2)?)),
        'u' => {
            if chars.get(*pos) == Some(&'{') {
                *pos += 1;
                let start = *pos;
                let mut val = 0u32;
                while *pos < chars.len() && chars[*pos] != '}' {
                    let digit = hex_val(chars[*pos])?;
                    val = val.checked_mul(16)?.checked_add(digit)?;
                    if val > nwsapi_has::engine_constants::UNICODE_MAX_CODEPOINT {
                        return None;
                    }
                    *pos += 1;
                }
                if *pos == start || chars.get(*pos) != Some(&'}') {
                    return None;
                }
                *pos += 1;
                Some(ParsedEscape::Char(char::from_u32(val)?))
            } else {
                Some(ParsedEscape::Char(parse_fixed_hex(chars, pos, 4)?))
            }
        }
        other => Some(ParsedEscape::Char(other)),
    }
}

/// Try to parse `{m}`, `{m,}`, or `{m,n}` starting at `chars[*pos] == '{'`.
/// Returns:
/// - `Ok(Some((min, max)))` if a valid brace quantifier was consumed,
/// - `Ok(None)` if `{` is not a quantifier syntax (so caller can treat `{` as literal),
/// - `Err(())` if it is a malformed quantifier range such as `{3,1}`.
fn try_parse_brace_quant(
    chars: &[char],
    pos: &mut usize,
) -> Result<Option<(usize, Option<usize>)>, ()> {
    if chars.get(*pos) != Some(&'{') {
        return Ok(None);
    }
    let mut p = *pos + 1;
    let m_start = p;
    let mut min = 0usize;
    while p < chars.len() && chars[p].is_ascii_digit() {
        min = min
            .saturating_mul(10)
            .saturating_add((chars[p] as u8 - b'0') as usize);
        p += 1;
    }
    if p == m_start || p >= chars.len() {
        return Ok(None);
    }
    if chars[p] == '}' {
        *pos = p + 1;
        return Ok(Some((min, Some(min))));
    }
    if chars[p] != ',' {
        return Ok(None);
    }
    p += 1;
    if p >= chars.len() {
        return Ok(None);
    }
    if chars[p] == '}' {
        *pos = p + 1;
        return Ok(Some((min, None)));
    }
    let n_start = p;
    let mut max = 0usize;
    while p < chars.len() && chars[p].is_ascii_digit() {
        max = max
            .saturating_mul(10)
            .saturating_add((chars[p] as u8 - b'0') as usize);
        p += 1;
    }
    if p == n_start || p >= chars.len() || chars[p] != '}' {
        return Ok(None);
    }
    if max < min {
        return Err(());
    }
    *pos = p + 1;
    Ok(Some((min, Some(max))))
}

#[inline]
fn char_eq(a: char, b: char, ignore_case: bool) -> bool {
    if ignore_case {
        a.eq_ignore_ascii_case(&b) || a.to_lowercase().eq(b.to_lowercase())
    } else {
        a == b
    }
}

#[inline]
fn char_in_range(c: char, start: char, end: char, ignore_case: bool) -> bool {
    if c >= start && c <= end {
        return true;
    }
    if !ignore_case {
        return false;
    }
    if start == end {
        return char_eq(c, start, true);
    }
    if c.is_ascii_alphabetic() {
        let lower = c.to_ascii_lowercase();
        let upper = c.to_ascii_uppercase();
        return (lower >= start && lower <= end) || (upper >= start && upper <= end);
    }
    let mut low = c.to_lowercase();
    if let (Some(lc), None) = (low.next(), low.next()) {
        if lc >= start && lc <= end {
            return true;
        }
        let mut s_low = start.to_lowercase();
        let mut e_low = end.to_lowercase();
        if let ((Some(sl), None), (Some(el), None)) =
            ((s_low.next(), s_low.next()), (e_low.next(), e_low.next()))
        {
            if sl <= el && lc >= sl && lc <= el {
                return true;
            }
        }
    }
    false
}

impl OperatorPattern {
    fn parse(pattern: &str) -> Option<Self> {
        Self::parse_with_flags(pattern, false)
    }

    fn parse_with_flags(pattern: &str, ignore_case: bool) -> Option<Self> {
        let chars: Vec<char> = pattern.chars().collect();
        let mut pos = 0;
        let parsed = Self::parse_alt(&chars, &mut pos, false, ignore_case)?;
        (pos == chars.len()).then_some(parsed)
    }

    fn parse_alt(
        chars: &[char],
        pos: &mut usize,
        in_group: bool,
        ignore_case: bool,
    ) -> Option<Self> {
        let mut alts = Vec::new();
        loop {
            alts.push(Self::parse_seq(chars, pos, in_group, ignore_case)?);
            if *pos < chars.len() && chars[*pos] == '|' {
                *pos += 1;
            } else {
                break;
            }
        }
        Some(Self { alts, ignore_case })
    }

    fn parse_seq(
        chars: &[char],
        pos: &mut usize,
        in_group: bool,
        ignore_case: bool,
    ) -> Option<Vec<OpAtom>> {
        let mut seq = Vec::new();
        while *pos < chars.len() {
            match chars[*pos] {
                '|' => break,
                ')' if in_group => break,
                ')' => return None,
                '^' => {
                    *pos += 1;
                    seq.push(OpAtom::AnchorStart);
                }
                '$' => {
                    *pos += 1;
                    seq.push(OpAtom::AnchorEnd);
                }
                _ => {
                    let atom = Self::parse_atom(chars, pos, ignore_case)?;
                    let quant = if *pos < chars.len() {
                        match chars[*pos] {
                            '?' => {
                                *pos += 1;
                                Some((0usize, Some(1usize)))
                            }
                            '*' => {
                                *pos += 1;
                                Some((0usize, None))
                            }
                            '+' => {
                                *pos += 1;
                                Some((1usize, None))
                            }
                            '{' => try_parse_brace_quant(chars, pos).ok()?,
                            _ => None,
                        }
                    } else {
                        None
                    };
                    let atom = if let Some((min, max)) = quant {
                        let lazy = if chars.get(*pos) == Some(&'?') {
                            *pos += 1;
                            true
                        } else {
                            false
                        };
                        OpAtom::Quant {
                            inner: Box::new(atom),
                            min,
                            max,
                            lazy,
                        }
                    } else {
                        atom
                    };
                    seq.push(atom);
                }
            }
        }
        Some(seq)
    }

    fn parse_atom(chars: &[char], pos: &mut usize, ignore_case: bool) -> Option<OpAtom> {
        let ch = *chars.get(*pos)?;
        if matches!(ch, '?' | '*' | '+') {
            return None;
        }
        if ch == '{' {
            let mut probe = *pos;
            if !matches!(try_parse_brace_quant(chars, &mut probe), Ok(None)) {
                return None;
            }
        }
        *pos += 1;
        match ch {
            '.' => Some(OpAtom::Any),
            '\\' => match parse_escape(chars, pos)? {
                ParsedEscape::Char(c) => Some(OpAtom::Lit(c)),
                ParsedEscape::Shorthand(s) => Some(OpAtom::Shorthand(s)),
            },
            '(' => {
                enum GroupKind {
                    Plain,
                    Lookahead(bool),
                    Lookbehind(bool),
                }
                let kind = if chars.get(*pos) == Some(&'?') {
                    match (chars.get(*pos + 1), chars.get(*pos + 2)) {
                        (Some(&':'), _) => {
                            *pos += 2;
                            GroupKind::Plain
                        }
                        (Some(&'='), _) => {
                            *pos += 2;
                            GroupKind::Lookahead(true)
                        }
                        (Some(&'!'), _) => {
                            *pos += 2;
                            GroupKind::Lookahead(false)
                        }
                        (Some(&'<'), Some(&'=')) => {
                            *pos += 3;
                            GroupKind::Lookbehind(true)
                        }
                        (Some(&'<'), Some(&'!')) => {
                            *pos += 3;
                            GroupKind::Lookbehind(false)
                        }
                        _ => return None,
                    }
                } else {
                    GroupKind::Plain
                };
                let inner = Self::parse_alt(chars, pos, true, ignore_case)?;
                if chars.get(*pos) != Some(&')') {
                    return None;
                }
                *pos += 1;
                Some(match kind {
                    GroupKind::Plain => OpAtom::Group(inner),
                    GroupKind::Lookahead(positive) => OpAtom::Lookahead { positive, inner },
                    GroupKind::Lookbehind(positive) => OpAtom::Lookbehind { positive, inner },
                })
            }
            '[' => {
                let negated = if chars.get(*pos) == Some(&'^') {
                    *pos += 1;
                    true
                } else {
                    false
                };
                let mut items = Vec::new();
                while *pos < chars.len() && chars[*pos] != ']' {
                    let first = if chars[*pos] == '\\' {
                        *pos += 1;
                        parse_escape(chars, pos)?
                    } else {
                        let c = chars[*pos];
                        *pos += 1;
                        ParsedEscape::Char(c)
                    };
                    match first {
                        ParsedEscape::Shorthand(s) => {
                            items.push(ClassItem::Shorthand(s));
                        }
                        ParsedEscape::Char(start) => {
                            if chars.get(*pos) == Some(&'-')
                                && chars.get(*pos + 1).is_some_and(|&c| c != ']')
                            {
                                *pos += 1;
                                let second = if chars[*pos] == '\\' {
                                    *pos += 1;
                                    parse_escape(chars, pos)?
                                } else {
                                    let c = chars[*pos];
                                    *pos += 1;
                                    ParsedEscape::Char(c)
                                };
                                match second {
                                    ParsedEscape::Char(end) => {
                                        if start > end {
                                            return None;
                                        }
                                        items.push(ClassItem::Range(start, end));
                                    }
                                    ParsedEscape::Shorthand(s) => {
                                        items.push(ClassItem::Range(start, start));
                                        items.push(ClassItem::Range('-', '-'));
                                        items.push(ClassItem::Shorthand(s));
                                    }
                                }
                            } else {
                                items.push(ClassItem::Range(start, start));
                            }
                        }
                    }
                }
                if chars.get(*pos) != Some(&']') {
                    return None;
                }
                *pos += 1;
                Some(OpAtom::Class { negated, items })
            }
            other => Some(OpAtom::Lit(other)),
        }
    }

    fn matches_full(&self, token: &str) -> bool {
        let chars: Vec<char> = token.chars().collect();
        self.match_alt(&chars, 0)
            .into_iter()
            .any(|end| end == chars.len())
    }

    fn match_alt(&self, input: &[char], start: usize) -> Vec<usize> {
        let mut out = Vec::new();
        for seq in &self.alts {
            let mut positions = vec![start];
            for atom in seq {
                let mut next = Vec::new();
                for p in positions {
                    Self::match_atom(atom, input, p, self.ignore_case, &mut next);
                }
                next.sort_unstable();
                next.dedup();
                positions = next;
                if positions.is_empty() {
                    break;
                }
            }
            out.extend(positions);
        }
        out
    }

    fn match_atom(
        atom: &OpAtom,
        input: &[char],
        pos: usize,
        ignore_case: bool,
        out: &mut Vec<usize>,
    ) {
        match atom {
            OpAtom::Lit(c) => {
                if let Some(&actual) = input.get(pos) {
                    if char_eq(actual, *c, ignore_case) {
                        out.push(pos + 1);
                    }
                }
            }
            OpAtom::Any => {
                if pos < input.len() && !matches!(input[pos], '\n' | '\r' | '\u{2028}' | '\u{2029}')
                {
                    out.push(pos + 1);
                }
            }
            OpAtom::AnchorStart => {
                if pos == 0 {
                    out.push(pos);
                }
            }
            OpAtom::AnchorEnd => {
                if pos == input.len() {
                    out.push(pos);
                }
            }
            OpAtom::Shorthand(s) => {
                if let Some(&c) = input.get(pos) {
                    if s.matches(c) {
                        out.push(pos + 1);
                    }
                }
            }
            OpAtom::Class { negated, items } => {
                if let Some(&c) = input.get(pos) {
                    let hit = items.iter().any(|item| match item {
                        ClassItem::Range(a, b) => char_in_range(c, *a, *b, ignore_case),
                        ClassItem::Shorthand(s) => s.matches(c),
                    });
                    if hit != *negated {
                        out.push(pos + 1);
                    }
                }
            }
            OpAtom::Group(inner) => out.extend(inner.match_alt(input, pos)),
            OpAtom::Lookahead { positive, inner } => {
                let matched = !inner.match_alt(input, pos).is_empty();
                if matched == *positive {
                    out.push(pos);
                }
            }
            OpAtom::Lookbehind { positive, inner } => {
                let matched = (0..=pos)
                    .rev()
                    .any(|start| inner.match_alt(input, start).contains(&pos));
                if matched == *positive {
                    out.push(pos);
                }
            }
            OpAtom::Quant {
                inner,
                min,
                max,
                lazy,
            } => {
                let mut cur = vec![pos];
                let mut count = 0usize;
                let mut emitted: Vec<usize> = Vec::new();
                let mut steps_out: Vec<Vec<usize>> = Vec::new();
                loop {
                    if count >= *min {
                        let mut fresh = Vec::new();
                        for &p in &cur {
                            if !emitted.contains(&p) {
                                emitted.push(p);
                                fresh.push(p);
                            }
                        }
                        if !fresh.is_empty() {
                            steps_out.push(fresh);
                        }
                    }
                    if max.is_some_and(|m| count >= m) {
                        break;
                    }
                    let mut next = Vec::new();
                    for &p in &cur {
                        Self::match_atom(inner, input, p, ignore_case, &mut next);
                    }
                    next.sort_unstable();
                    next.dedup();
                    if next == cur {
                        if count < *min {
                            let mut fresh = Vec::new();
                            for &p in &cur {
                                if !emitted.contains(&p) {
                                    emitted.push(p);
                                    fresh.push(p);
                                }
                            }
                            if !fresh.is_empty() {
                                steps_out.push(fresh);
                            }
                        }
                        break;
                    }
                    if count >= *min {
                        next.retain(|p| !emitted.contains(p));
                    }
                    if next.is_empty() {
                        break;
                    }
                    cur = next;
                    count += 1;
                }
                if *lazy {
                    for group in steps_out {
                        out.extend(group);
                    }
                } else {
                    for group in steps_out.into_iter().rev() {
                        out.extend(group);
                    }
                }
            }
        }
    }
}

/// Native selector extensions for explicitly compiled selectors.
///
/// ```
/// use nwsapi::{SelectorArity, SelectorExtensions, Tree};
///
/// let tree = Tree::parse("<article data-featured>One</article><article>Two</article>");
/// let mut extensions = SelectorExtensions::default();
/// assert!(extensions.register_selector("featured", SelectorArity::Flag, |tree, node, _| {
///     tree.has_attribute(node, "data-featured")
/// }));
/// let plan = extensions.compile("article:featured")?;
/// assert_eq!(plan.select(&tree, None).len(), 1);
/// # Ok::<(), nwsapi::rtdom::query::SelectorError>(())
/// ```
#[derive(Default)]
pub struct SelectorExtensions {
    syntax: ExtensionSyntax,
    operator_expression: std::cell::OnceCell<Option<OperatorPattern>>,
    selectors: Vec<(String, RegisteredSelector)>,
    operators: FxHashMap<u16, AttributeCallback>,
    jquery: bool,
    combinators: Vec<(char, (String, CombinatorCallback))>,
}

/// JavaScript regular-expression source for the registered extension symbols.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtensionSyntax {
    pub operators: String,
    pub combinators: String,
}

impl Default for ExtensionSyntax {
    fn default() -> Self {
        Self {
            operators: "[~*^$|]=|=".into(),
            combinators: r"[\x20\t>+~](?=[^>+~])".into(),
        }
    }
}

// ECMAScript own-property order places canonical array indices before string keys.
fn registry_index(key: &str) -> Option<u32> {
    if !key.as_bytes().first()?.is_ascii_digit() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    key.parse::<u32>().ok().filter(|&index| index != u32::MAX)
}

fn decoded_pseudo(name: &str) -> Option<String> {
    let bytes = name.as_bytes();
    let start = super::language::skip_css_ws_and_comments(bytes, 0);
    let (ident, next) = super::language::parse_css_ident(name, start)?;
    let end = super::language::skip_css_ws_and_comments(bytes, next);
    (end == bytes.len()).then(|| ident.to_ascii_lowercase())
}

impl SelectorExtensions {
    /// Current v3 CFG expressions, including custom symbols in registration order.
    #[must_use]
    pub fn syntax(&self) -> &ExtensionSyntax {
        &self.syntax
    }

    /// Edit the v3 CFG expressions used by subsequent extension registrations.
    /// Existing compiled plans retain the callbacks they were built with.
    pub fn syntax_mut(&mut self) -> &mut ExtensionSyntax {
        self.operator_expression.take();
        &mut self.syntax
    }

    /// Registered selector names, argument requirements and callable predicates.
    pub fn selectors(&self) -> impl Iterator<Item = (&str, SelectorArity, &SelectorCallback)> {
        self.selectors
            .iter()
            .map(|(key, entry)| (key.as_str(), entry.arity, &entry.callback))
    }

    /// Original combinator registration names and their callable resolvers.
    pub fn combinators(&self) -> impl Iterator<Item = (&str, &CombinatorCallback)> {
        self.combinators
            .iter()
            .map(|(_, (name, resolver))| (name.as_str(), resolver))
    }

    /// Look up the predicate by its exact public registration name.
    #[must_use]
    pub fn selector(&self, name: &str) -> Option<(SelectorArity, &SelectorCallback)> {
        self.selectors
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, entry)| (entry.arity, &entry.callback))
    }

    /// Look up a relationship by its original registration name.
    #[must_use]
    pub fn combinator(&self, name: &str) -> Option<&CombinatorCallback> {
        let symbol = name.chars().find(|&ch| ch != '=')?;
        let (_, (key, callback)) = self.combinators.iter().find(|(s, _)| *s == symbol)?;
        (key == name).then_some(callback)
    }

    /// Replace a registered predicate for future compilations. Existing plans retain their callback.
    #[cfg(not(feature = "full-dom"))]
    pub(super) fn register_selector_callback(
        &mut self,
        name: &str,
        arity: SelectorArity,
        callback: SelectorCallback,
    ) -> bool {
        let Some(key) = decoded_pseudo(name) else {
            return false;
        };
        if cascade::is_builtin_pseudo(&key) || (self.jquery && super::jquery::is_name(&key)) {
            return false;
        }
        if self.selectors.iter().any(|(k, _)| k == name) {
            return false;
        }
        self.selectors.push((
            name.to_owned(),
            RegisteredSelector {
                pseudo: key,
                arity,
                form: SelectorForm::Either,
                callback,
            },
        ));
        true
    }

    #[cfg(not(feature = "full-dom"))]
    pub(super) fn register_combinator_identity(&mut self, symbol: char) -> bool {
        if symbol.is_whitespace() || matches!(symbol, '>' | '+' | '~') {
            return false;
        }
        if self.combinators.iter().any(|(s, _)| *s == symbol) {
            return false;
        }
        self.combinators
            .push((symbol, (symbol.to_string(), CombinatorCallback::Identity)));
        true
    }

    #[cfg(feature = "full-dom")]
    pub fn replace_selector_with(
        &mut self,
        name: &str,
        predicate: impl Fn(&Tree, Handle, Option<&str>) -> bool + 'static,
    ) -> bool {
        let Some((_, entry)) = self.selectors.iter_mut().find(|(k, _)| k == name) else {
            return false;
        };
        entry.callback = SelectorCallback::new(predicate);
        true
    }

    /// Change which argument forms a registered selector accepts in future compilations.
    pub fn set_selector_arity(&mut self, name: &str, arity: SelectorArity) -> bool {
        let Some((_, entry)) = self.selectors.iter_mut().find(|(k, _)| k == name) else {
            return false;
        };
        entry.arity = arity;
        true
    }

    /// Replace a registered relationship for future compilations.
    #[cfg(feature = "full-dom")]
    pub fn replace_combinator_with(
        &mut self,
        name: &str,
        resolver: impl Fn(&Tree, Handle, &mut dyn FnMut(Handle) -> bool) -> bool + 'static,
    ) -> bool {
        let Some(symbol) = name.chars().find(|&ch| ch != '=') else {
            return false;
        };
        let Some((_, (key, callback))) = self.combinators.iter_mut().find(|(s, _)| *s == symbol)
        else {
            return false;
        };
        if key != name {
            return false;
        }
        *callback = CombinatorCallback::new(resolver);
        true
    }

    /// Delete a selector by its public registration key. Existing plans retain their resolver.
    pub fn remove_selector(&mut self, name: &str) -> bool {
        let Some(index) = self.selectors.iter().position(|(k, _)| k == name) else {
            return false;
        };
        self.selectors.remove(index);
        true
    }

    /// Delete a combinator registry entry. As in v3, editing the table leaves CFG intact.
    pub fn remove_combinator(&mut self, name: &str) -> bool {
        let Some(index) = self
            .combinators
            .iter()
            .position(|(_, (key, _))| key == name)
        else {
            return false;
        };
        self.combinators.remove(index);
        true
    }

    /// Whether any user-defined selector, attribute, or combinator resolver is registered.
    ///
    /// The built-in jQuery examples are not custom resolvers.
    #[must_use]
    pub fn has_custom_resolvers(&self) -> bool {
        !self.selectors.is_empty() || !self.operators.is_empty() || !self.combinators.is_empty()
    }

    /// Register a CSS pseudo-class or pseudo-element name without its colons.
    ///
    /// Returns false for an invalid, reserved, or duplicate name.
    /// Existing compiled plans retain their predicates.
    #[cfg(feature = "full-dom")]
    pub fn register_selector(
        &mut self,
        name: &str,
        arity: SelectorArity,
        predicate: SelectorPredicate,
    ) -> bool {
        self.register_selector_with(name, arity, predicate)
    }

    /// Register a pseudo-class or pseudo-element with a capturing Rust closure.
    ///
    /// Compiled plans retain a shared reference to the callback, so the closure
    /// must own any state it needs and be `'static`.
    #[cfg(feature = "full-dom")]
    pub fn register_selector_with(
        &mut self,
        name: &str,
        arity: SelectorArity,
        predicate: impl Fn(&Tree, Handle, Option<&str>) -> bool + 'static,
    ) -> bool {
        self.register_selector_form(name, arity, SelectorForm::Either, predicate)
    }

    /// Register a predicate restricted to a pseudo-class or pseudo-element spelling.
    #[cfg(feature = "full-dom")]
    pub fn register_selector_form(
        &mut self,
        name: &str,
        arity: SelectorArity,
        form: SelectorForm,
        predicate: impl Fn(&Tree, Handle, Option<&str>) -> bool + 'static,
    ) -> bool {
        if decoded_pseudo(name)
            .is_some_and(|key| self.selectors.iter().any(|(_, entry)| entry.pseudo == key))
        {
            return false;
        }
        self.register_selector_key(name, name, arity, form, predicate)
    }

    /// Register a CSS pseudo under an independent, case-sensitive public registry key.
    /// Plugin keys such as `"example:rating"` need not be CSS identifiers.
    #[cfg(feature = "full-dom")]
    pub fn register_selector_key(
        &mut self,
        registry_key: &str,
        pseudo: &str,
        arity: SelectorArity,
        form: SelectorForm,
        predicate: impl Fn(&Tree, Handle, Option<&str>) -> bool + 'static,
    ) -> bool {
        let Some(key) = decoded_pseudo(pseudo) else {
            return false;
        };
        if cascade::is_builtin_pseudo(&key) || (self.jquery && super::jquery::is_name(&key)) {
            return false;
        }
        if self.selectors.iter().any(|(k, _)| k == registry_key) {
            return false;
        }
        let position = registry_index(registry_key)
            .and_then(|index| {
                self.selectors.iter().position(|(key, _)| {
                    registry_index(key).is_none_or(|existing| existing > index)
                })
            })
            .unwrap_or(self.selectors.len());
        self.selectors.insert(
            position,
            (
                registry_key.to_owned(),
                RegisteredSelector {
                    pseudo: key,
                    arity,
                    form,
                    callback: SelectorCallback::new(predicate),
                },
            ),
        );
        true
    }

    /// Register a custom attribute comparison such as `!=`.
    ///
    /// Returns false for a duplicate or unsupported operator. Supported custom
    /// symbols are `!`, `#`, `%`, `&`, `/`, `<`, `>`, `?`, and `@`, followed by `=`.
    pub fn register_operator(&mut self, operator: &str, predicate: AttributePredicate) -> bool {
        self.register_operator_with(operator, predicate)
    }

    /// Register a custom attribute comparison with a capturing Rust closure.
    pub fn register_operator_with(
        &mut self,
        operator: &str,
        predicate: impl Fn(&[u16], &[u16], bool) -> bool + 'static,
    ) -> bool {
        let [symbol, b'='] = operator.as_bytes() else {
            return false;
        };
        let character = char::from(*symbol);
        let symbol = u16::from(*symbol);
        if !units::custom_operator_symbol(symbol) || self.syntax.operators.contains(character) {
            return false;
        }
        let Entry::Vacant(entry) = self.operators.entry(symbol) else {
            return false;
        };
        self.operator_expression.take();
        self.syntax.operators = self
            .syntax
            .operators
            .replacen("]=", &format!("{character}]="), 1);
        entry.insert(AttributeCallback::new(predicate));
        true
    }

    /// Register a single-character, right-to-left relationship between elements.
    ///
    /// Returns false for duplicates or punctuation that conflicts with CSS syntax.
    #[cfg(feature = "full-dom")]
    pub fn register_combinator(&mut self, symbol: char, resolver: CombinatorResolver) -> bool {
        self.register_combinator_symbol(
            symbol,
            &symbol.to_string(),
            CombinatorCallback::new(resolver),
        )
    }

    /// Register a single-character custom combinator with a capturing closure.
    #[cfg(feature = "full-dom")]
    pub fn register_combinator_with(
        &mut self,
        symbol: char,
        resolver: impl Fn(&Tree, Handle, &mut dyn FnMut(Handle) -> bool) -> bool + 'static,
    ) -> bool {
        self.register_combinator_symbol(
            symbol,
            &symbol.to_string(),
            CombinatorCallback::new(resolver),
        )
    }

    /// Register a combinator using NWSAPI's JavaScript registration-string form.
    ///
    /// The first non-`=` character is the selector symbol; for example, `"!="`
    /// registers `!`. Returns false when no symbol exists or the symbol is
    /// already registered or conflicts with CSS syntax.
    #[cfg(feature = "full-dom")]
    pub fn register_combinator_name(&mut self, name: &str, resolver: CombinatorResolver) -> bool {
        self.register_combinator_name_with(name, resolver)
    }

    /// Register a JS-style combinator name with a capturing Rust closure.
    #[cfg(feature = "full-dom")]
    pub fn register_combinator_name_with(
        &mut self,
        name: &str,
        resolver: impl Fn(&Tree, Handle, &mut dyn FnMut(Handle) -> bool) -> bool + 'static,
    ) -> bool {
        let Some(symbol) = name.chars().find(|&character| character != '=') else {
            return false;
        };
        self.register_combinator_symbol(symbol, name, CombinatorCallback::new(resolver))
    }

    fn register_combinator_symbol(
        &mut self,
        symbol: char,
        name: &str,
        resolver: CombinatorCallback,
    ) -> bool {
        if !super::custom_combinator_symbol(symbol) {
            return false;
        }
        if self.combinators.iter().any(|(s, _)| *s == symbol) {
            return false;
        }
        self.syntax.combinators = self
            .syntax
            .combinators
            .replacen("](", &format!("{symbol}]("), 1)
            .replacen("])", &format!("{symbol}])"), 1);
        self.combinators.push((symbol, (name.to_owned(), resolver)));
        true
    }

    /// Enable NWSAPI's optional jQuery selector examples.
    ///
    /// Returns false when already enabled or when a registered name conflicts.
    /// Set filters may be chained on the subject of each selector-list branch.
    /// Chained filters run in source order and share that branch's candidate index.
    /// Visibility follows the host-reported [`SelectorState::HasOffsetDimensions`](crate::SelectorState::HasOffsetDimensions).
    pub fn register_jquery(&mut self) -> bool {
        if self.jquery
            || self
                .selectors
                .iter()
                .any(|(_, entry)| super::jquery::is_name(&entry.pseudo))
        {
            return false;
        }
        self.jquery = true;
        true
    }

    /// Compile a selector using the registered extensions.
    ///
    /// # Errors
    ///
    /// Returns a selector syntax error for invalid input or an unregistered
    /// pseudo-class in an unforgiving context.
    pub fn compile(&self, source: &str) -> Result<CompiledSelector, SelectorError> {
        self.compile_with_forgiving(source, true)
    }

    pub fn compile_with_forgiving(
        &self,
        source: &str,
        forgiving: bool,
    ) -> Result<CompiledSelector, SelectorError> {
        let selectors = cascade::parse_with_extensions(source, self, forgiving)?;
        Ok(self.prepare(selectors, source.len()))
    }

    #[cfg(feature = "full-dom")]
    pub(super) fn compile_for_adapter(
        &self,
        source: &str,
        forgiving: bool,
    ) -> Result<CompiledSelector, SelectorError> {
        let mut selectors = cascade::parse_with_extensions(source, self, forgiving)?;
        if source.contains("||") {
            selectors
                .iter_mut()
                .for_each(super::adapter::apply_v3_column_rules);
        }
        Ok(self.prepare(selectors, source.len()))
    }

    fn prepare(&self, selectors: Vec<Complex>, source_bytes: usize) -> CompiledSelector {
        let prepared = if self.jquery {
            PreparedList::with_jquery(selectors, source_bytes)
        } else {
            PreparedList::new(selectors, source_bytes)
        };
        CompiledSelector(Rc::new(prepared))
    }

    /// Compile a relative selector list for an existence query with registered extensions.
    ///
    /// # Errors
    ///
    /// Returns a selector syntax error if the relative selector list is invalid.
    pub fn compile_relative(
        &self,
        source: &str,
    ) -> Result<CompiledRelativeSelector, SelectorError> {
        self.compile_relative_with_forgiving(source, true)
    }

    pub(super) fn compile_relative_with_forgiving(
        &self,
        source: &str,
        forgiving: bool,
    ) -> Result<CompiledRelativeSelector, SelectorError> {
        let normalized = super::source::normalize_str(source, super::source::Mode::Dom);
        let wrapped = format!(":has({normalized})");
        let invalid = SelectorError::Invalid("expected a relative selector list");
        if super::split_top_level_commas(&wrapped).len() != 1 {
            return Err(invalid);
        }
        let mut selectors = cascade::parse_with_extensions(&wrapped, self, forgiving)?;
        if selectors.len() != 1 {
            return Err(invalid);
        }
        let selector = selectors.pop().ok_or(invalid.clone())?;
        let compound = selector.first;
        if !selector.rest.is_empty()
            || compound.tag.is_some()
            || compound.id.is_some()
            || !compound.attrs.is_empty()
            || !compound.classes.is_empty()
            || compound.namespace != super::TypeNamespace::Default
        {
            return Err(invalid);
        }
        let mut pseudos = compound.pseudos;
        match (pseudos.len(), pseudos.pop()) {
            (1, Some(Pseudo::Has(relative))) => Ok(CompiledRelativeSelector(relative.into())),
            _ => Err(invalid),
        }
    }

    fn bind_combinator(&self, combinator: &mut super::Combinator) {
        if let super::Combinator::Custom(symbol, resolve) = combinator {
            *resolve = self
                .combinators
                .iter()
                .find(|(s, _)| s == symbol)
                .map(|(_, (_, resolver))| resolver.clone());
        }
    }

    pub(super) fn bind(&self, complex: &mut Complex) -> Result<(), SelectorError> {
        self.bind_complex(complex, true, true)
    }

    pub(super) fn bind_stylesheet(&self, complex: &mut Complex) -> Result<(), SelectorError> {
        self.bind_complex(complex, true, false)
    }

    fn allows_operator(&self, attribute: &super::AttrMatch) -> bool {
        use super::AttrMatch;
        if self.syntax.operators == "[~*^$|]=|=" {
            return !matches!(attribute, AttrMatch::Units(record) if self.operators.contains_key(&record.operator()));
        }
        let symbol = match attribute {
            AttrMatch::Present => return true,
            AttrMatch::Equals(_) => u16::from(b'='),
            AttrMatch::Prefix(_) => u16::from(b'^'),
            AttrMatch::Suffix(_) => u16::from(b'$'),
            AttrMatch::Includes(_) => u16::from(b'~'),
            AttrMatch::Substr(_) => u16::from(b'*'),
            AttrMatch::Units(record) => record.operator(),
        };
        if symbol == 0 {
            return true;
        }
        let mut token = String::new();
        if symbol != u16::from(b'=') {
            let Some(ch) = char::from_u32(u32::from(symbol)) else {
                return false;
            };
            token.push(ch);
        }
        token.push('=');
        self.operator_expression
            .get_or_init(|| OperatorPattern::parse(&self.syntax.operators))
            .as_ref()
            .is_some_and(|expression| expression.matches_full(&token))
    }

    fn bind_complex(
        &self,
        complex: &mut Complex,
        allow_positions: bool,
        bind_pseudo_elements: bool,
    ) -> Result<(), SelectorError> {
        for (combinator, _) in &mut complex.rest {
            self.bind_combinator(combinator);
        }
        let subject = complex.rest.len();
        for (index, compound) in std::iter::once(&mut complex.first)
            .chain(complex.rest.iter_mut().map(|(_, compound)| compound))
            .enumerate()
        {
            let allow_position = allow_positions && index == subject;
            if bind_pseudo_elements {
                self.bind_pseudo_element_extension(compound);
            }
            for attr in &mut compound.attrs {
                if !self.allows_operator(&attr.m) {
                    return Err(SelectorError::Invalid("attribute operator excluded by CFG"));
                }
                if let super::AttrMatch::Units(m) = &mut attr.m {
                    m.bind_operator(&self.operators);
                }
            }
            let mut jquery_pseudos = Vec::new();
            for (pseudo_index, pseudo) in compound.pseudos.iter_mut().enumerate() {
                if cascade::is_pseudo_element_marker(pseudo) {
                    break;
                }
                self.bind_pseudo(pseudo, allow_position, bind_pseudo_elements)?;
                if allow_position && matches!(pseudo, Pseudo::JqueryPosition(_)) {
                    jquery_pseudos.push(pseudo_index);
                }
            }
            for index in jquery_pseudos {
                compound.order.push(super::CompoundPart::Pseudo(index));
            }
        }
        Ok(())
    }

    fn matching_selector(
        &self,
        name: &str,
        form: SelectorForm,
        has_argument: bool,
    ) -> Option<&RegisteredSelector> {
        self.selectors
            .iter()
            .find(|(_, entry)| {
                entry.pseudo == name
                    && (entry.form == SelectorForm::Either || entry.form == form)
                    && entry.arity.accepts(has_argument)
            })
            .map(|(_, entry)| entry)
    }

    fn bind_pseudo_element_extension(&self, compound: &mut super::Compound) {
        let mut index = 0;
        while index + 1 < compound.pseudos.len() {
            let (name, has_argument) =
                match (&compound.pseudos[index], &compound.pseudos[index + 1]) {
                    (Pseudo::Unknown(marker), Pseudo::Unknown(extension))
                        if marker.name.is_empty() && marker.arg.is_none() =>
                    {
                        (extension.name.to_ascii_lowercase(), extension.arg.is_some())
                    }
                    _ => {
                        index += 1;
                        continue;
                    }
                };
            let Some(entry) =
                self.matching_selector(&name, SelectorForm::PseudoElement, has_argument)
            else {
                index += 1;
                continue;
            };
            let Pseudo::Unknown(extension) = compound.pseudos.remove(index + 1) else {
                unreachable!("matched pseudo-element name is an unknown pseudo");
            };
            let arg = extension.arg;
            compound.pseudos[index] = Pseudo::Extension(entry.callback.clone(), arg);
            compound.order.retain(
                |part| !matches!(part, super::CompoundPart::Pseudo(pseudo) if *pseudo == index + 1),
            );
            for part in &mut compound.order {
                if let super::CompoundPart::Pseudo(pseudo) = part {
                    if *pseudo > index + 1 {
                        *pseudo -= 1;
                    }
                }
            }
        }
    }

    fn bind_pseudo(
        &self,
        pseudo: &mut Pseudo,
        allow_position: bool,
        bind_pseudo_elements: bool,
    ) -> Result<(), SelectorError> {
        match pseudo {
            Pseudo::Unknown(unknown) => {
                let name = unknown.name.to_ascii_lowercase();
                if self.jquery && super::jquery::is_name(&name) {
                    if let Some(test) = super::jquery::parse(&name, unknown.arg.as_deref()) {
                        if allow_position || !matches!(test, Pseudo::JqueryPosition(_)) {
                            *pseudo = test;
                        }
                    }
                    return Ok(());
                }
                if let Some(entry) =
                    self.matching_selector(&name, SelectorForm::PseudoClass, unknown.arg.is_some())
                {
                    *pseudo = Pseudo::Extension(entry.callback.clone(), unknown.arg.take());
                }
            }
            Pseudo::Host {
                selectors: Some(list),
                ..
            }
            | Pseudo::Is(list)
            | Pseudo::Matches(list)
            | Pseudo::Where(list)
            | Pseudo::Not(list)
            | Pseudo::WebkitAny(list)
            | Pseudo::NthChildOf(_, _, list)
            | Pseudo::NthLastChildOf(_, _, list) => {
                for arm in list {
                    self.bind_complex(arm, false, bind_pseudo_elements)?;
                }
            }
            Pseudo::Has(list) => {
                for relative in list {
                    self.bind_combinator(&mut relative.combinator);
                    self.bind_complex(&mut relative.complex, false, bind_pseudo_elements)?;
                }
            }
            Pseudo::HasSlotted(Some(selector), _) => {
                self.bind_complex(selector, false, bind_pseudo_elements)?;
            }
            _ => {}
        }
        Ok(())
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod tests {
    use super::*;

    fn featured(tree: &Tree, node: Handle, _: Option<&str>) -> bool {
        tree.has_attribute(node, "data-featured")
    }

    fn rating(tree: &Tree, node: Handle, argument: Option<&str>) -> bool {
        tree.get_attribute(node, "data-rating") == argument.map(str::trim)
    }

    fn custom_combinator(_: &Tree, node: Handle, visit: &mut dyn FnMut(Handle) -> bool) -> bool {
        visit(node)
    }

    #[test]
    fn replacing_registry_entries_only_changes_new_plans() {
        let tree = Tree::parse("<main><p></p></main>");
        let mut registry = SelectorExtensions::default();
        registry.register_selector("Picked", SelectorArity::Flag, |_, _, _| true);
        registry.register_combinator_name("!=", |tree, node, visit| {
            tree.parent(node).is_some_and(visit)
        });
        assert!(registry.selector("Picked").is_some());
        assert!(registry.selector("picked").is_none());
        assert!(registry.combinator("!=").is_some());
        assert!(registry.combinator("!").is_none());
        let original = registry.compile("main ! p:picked").unwrap();
        assert!(registry.replace_selector_with("Picked", |_, _, _| false));
        assert_eq!(
            registry
                .compile("main ! p:picked")
                .unwrap()
                .select(&tree, None),
            []
        );
        assert!(registry.replace_combinator_with("!=", |_, _, _| false));
        assert_eq!(
            registry.compile("main ! p").unwrap().select(&tree, None),
            []
        );
        assert_eq!(original.select(&tree, None).len(), 1);
    }

    #[test]
    fn deleting_registry_entries_preserves_compiled_plans_and_public_keys() {
        let tree = Tree::parse("<main><p></p></main>");
        let mut registry = SelectorExtensions::default();
        registry.register_selector("Picked", SelectorArity::Flag, |_, _, _| true);
        registry.register_combinator_name("!=", |tree, node, visit| {
            tree.parent(node).is_some_and(visit)
        });
        let original = registry.compile("main ! p:picked").unwrap();
        let syntax = registry.syntax().clone();
        assert!(!registry.remove_selector("picked"));
        assert!(!registry.remove_combinator("!"));
        assert!(registry.remove_selector("Picked"));
        assert!(registry.compile(":picked").is_err());
        assert!(registry.remove_combinator("!="));
        assert!(registry.compile("main ! p").is_err());
        assert_eq!(registry.syntax(), &syntax);
        assert!(!registry.has_custom_resolvers());
        assert_eq!(original.select(&tree, None).len(), 1);
        assert!(registry.register_selector("Picked", SelectorArity::Flag, |_, _, _| false));
        assert_eq!(
            registry.compile(":picked").unwrap().select(&tree, None),
            Vec::new()
        );
    }

    #[test]
    fn numeric_registry_keys_follow_javascript_property_order() {
        let tree = Tree::parse("<p></p>");
        let mut registry = SelectorExtensions::default();
        for key in ["01", "4294967295", "9", "+1", "2", "4294967294", "0"] {
            assert!(registry.register_selector_key(
                key,
                "marked",
                SelectorArity::Flag,
                SelectorForm::Either,
                move |_, _, _| key == "0"
            ));
        }
        let keys: Vec<_> = registry.selectors().map(|(key, _, _)| key).collect();
        assert_eq!(
            keys,
            ["0", "2", "9", "4294967294", "01", "4294967295", "+1"]
        );
        assert_eq!(
            registry
                .compile("p:marked")
                .unwrap()
                .select(&tree, None)
                .len(),
            1
        );
        assert!(registry.remove_selector("0"));
        assert_eq!(
            registry.compile("p:marked").unwrap().select(&tree, None),
            Vec::new()
        );
    }

    #[test]
    fn identity_combinators_match_both_sides_on_one_node() {
        let tree = Tree::parse("<main><p></p><p></p><i></i></main>");
        let mut registry = SelectorExtensions::default();
        assert!(registry.register_combinator('!', |_, candidate, visit| visit(candidate)));
        let paragraphs = registry.compile("p").unwrap().select(&tree, None);
        for source in ["p!p", "p!p!p"] {
            assert_eq!(
                registry.compile(source).unwrap().select(&tree, None),
                paragraphs
            );
        }
        assert_eq!(
            registry.compile("main!p").unwrap().select(&tree, None),
            Vec::new()
        );
    }

    #[test]
    fn overlapping_plugin_keys_bind_in_registration_order() {
        let tree = Tree::parse("<p></p>");
        let mut registry = SelectorExtensions::default();
        registry.register_selector_key(
            "first",
            "picked",
            SelectorArity::Flag,
            SelectorForm::Either,
            |_, _, _| false,
        );
        registry.register_selector_key(
            "second",
            "picked",
            SelectorArity::Optional,
            SelectorForm::Either,
            |_, _, _| true,
        );
        for prefix in ["p:", "p::"] {
            assert_eq!(
                registry
                    .compile(&format!("{prefix}picked"))
                    .unwrap()
                    .select(&tree, None),
                Vec::new()
            );
            assert_eq!(
                registry
                    .compile(&format!("{prefix}picked(x)"))
                    .unwrap()
                    .select(&tree, None)
                    .len(),
                1
            );
        }
        registry.remove_selector("first");
        assert_eq!(
            registry
                .compile("p:picked")
                .unwrap()
                .select(&tree, None)
                .len(),
            1
        );
    }

    #[test]
    fn registry_keys_are_independent_of_css_pseudo_names() {
        let tree = Tree::parse("<p></p>");
        let mut registry = SelectorExtensions::default();
        let register = |registry: &mut SelectorExtensions, key, pseudo| {
            registry.register_selector_key(
                key,
                pseudo,
                SelectorArity::Flag,
                SelectorForm::PseudoClass,
                |_, _, _| true,
            )
        };
        assert!(register(&mut registry, "example:flag", "marked"));
        assert!(!register(&mut registry, "example:flag", "other"));
        assert!(registry.selector("example:flag").is_some());
        assert!(registry.selector("marked").is_none());
        let retained = registry.compile("p:marked").unwrap();
        assert!(registry.replace_selector_with("example:flag", |_, _, _| false));
        assert_eq!(
            registry.compile("p:marked").unwrap().select(&tree, None),
            Vec::new()
        );
        assert!(registry.remove_selector("example:flag"));
        assert!(registry.compile("p:marked").is_err());
        assert_eq!(retained.select(&tree, None).len(), 1);
    }

    #[test]
    fn plugins_can_restrict_pseudo_spelling() {
        let tree = Tree::parse("<p></p>");
        let mut registry = SelectorExtensions::default();
        registry.register_selector_form(
            "widget",
            SelectorArity::Flag,
            SelectorForm::PseudoElement,
            |_, _, _| true,
        );
        registry.register_selector_form(
            "marked",
            SelectorArity::Flag,
            SelectorForm::PseudoClass,
            |_, _, _| true,
        );
        for selector in ["p::widget", "p:marked"] {
            assert_eq!(
                registry
                    .compile(selector)
                    .unwrap()
                    .select(&tree, None)
                    .len(),
                1
            );
        }
        assert!(registry.compile("p:widget").is_err());
        assert!(registry
            .compile("p::marked")
            .map_or(true, |plan| plan.select(&tree, None).is_empty()));
    }

    #[test]
    fn editable_argument_rules_apply_to_classes_and_elements() {
        let tree = Tree::parse("<p id=x></p>");
        let mut registry = SelectorExtensions::default();
        registry.register_selector("Picked", SelectorArity::Optional, |_, _, arg| {
            arg.is_none() || arg == Some("yes")
        });
        let original = registry.compile("p::picked").unwrap();
        for prefix in ["p:", "p::"] {
            for (suffix, count) in [("picked", 1), ("picked(yes)", 1), ("picked(no)", 0)] {
                let plan = registry.compile(&format!("{prefix}{suffix}")).unwrap();
                assert_eq!(plan.select(&tree, None).len(), count);
            }
        }
        assert!(!registry.set_selector_arity("picked", SelectorArity::Function));
        assert!(registry.set_selector_arity("Picked", SelectorArity::Function));
        assert!(registry.compile("p:picked").is_err());
        assert!(registry.compile("p:picked(yes)").is_ok());
        assert_eq!(original.select(&tree, None).len(), 1);
    }

    #[test]
    fn registries_preserve_registration_order_and_public_spelling() {
        let mut registry = SelectorExtensions::default();
        for name in ["Zoo", "Alpha", "Middle"] {
            assert!(registry.register_selector(name, SelectorArity::Flag, |_, _, _| true));
        }
        for name in ["!=", "^"] {
            assert!(registry.register_combinator_name(name, |_, _, _| false));
        }
        assert_eq!(
            registry
                .selectors()
                .map(|(name, _, _)| name)
                .collect::<Vec<_>>(),
            ["Zoo", "Alpha", "Middle"]
        );
        assert_eq!(
            registry
                .combinators()
                .map(|(name, _)| name)
                .collect::<Vec<_>>(),
            ["!=", "^"]
        );
        assert!(registry.compile(":zoo").is_ok());
    }

    #[test]
    fn registries_expose_callable_resolvers_and_original_combinator_names() {
        let tree = Tree::parse("<main><p></p></main>");
        let p = tree.query_selector("p").unwrap();
        let main = tree.query_selector("main").unwrap();
        let mut registry = SelectorExtensions::default();
        registry.register_selector_with("picked", SelectorArity::Flag, move |_, node, _| node == p);
        registry.register_combinator_name_with("!=", |tree, node, visit| {
            tree.parent(node).is_some_and(visit)
        });
        let (name, arity, predicate) = registry.selectors().next().unwrap();
        assert_eq!((name, arity), ("picked", SelectorArity::Flag));
        assert!(predicate.matches(&tree, p, None));
        let (name, resolver) = registry.combinators().next().unwrap();
        assert_eq!(name, "!=");
        assert!(resolver.visit(&tree, p, &mut |node| node == main));
    }

    #[test]
    fn shadow_host_arguments_use_the_active_operator_grammar() {
        let mut registry = SelectorExtensions::default();
        registry.syntax_mut().operators = "=".into();
        for name in ["host", "host-context"] {
            assert!(registry.compile(&format!(":{name}([id=pick])")).is_ok());
            assert!(registry.compile(&format!(":{name}([id^=pi])")).is_err());
        }
    }

    #[test]
    fn cfg_operator_edits_apply_to_new_plans_and_nested_selectors() {
        let mut registry = SelectorExtensions::default();
        let tree = Tree::parse("<p id=pick></p>");
        let original = registry.compile("p[id^=pi]").unwrap();
        registry.syntax_mut().operators = "=".into();
        assert!(registry.compile("p[id^=pi]").is_err());
        assert!(registry.compile("p[id]").is_ok());
        assert!(registry.compile("p[id=pick]").is_ok());
        assert!(registry.compile("p:is([id^=pi], #pick)").is_err());
        assert_eq!(original.select(&tree, None).len(), 1);
        registry.syntax_mut().operators = "[~*^$|]=|=".into();
        assert!(registry.compile("p[id^=pi]").is_ok());
    }

    #[test]
    fn operator_registration_observes_edits_to_cfg() {
        let mut registry = SelectorExtensions::default();
        registry.syntax_mut().operators = "[~*^$|@]=|=".into();
        assert!(!registry.register_operator("@=", |_, _, _| true));
        assert!(!registry.has_custom_resolvers());
        registry.syntax_mut().operators = "[~*^$|]=|=".into();
        assert!(registry.register_operator("@=", |_, _, _| true));
        assert_eq!(registry.syntax().operators, "[~*^$|@]=|=");
        let tree = Tree::parse("<p data-code=x></p>");
        let plan = registry.compile("p[data-code@=other]").unwrap();
        assert_eq!(plan.select(&tree, None).len(), 1);
    }

    #[test]
    fn cfg_tracks_successful_registrations_in_order() {
        let mut registry = SelectorExtensions::default();
        assert!(registry.register_operator("@=", |_, _, _| true));
        assert!(registry.register_operator("!=", |_, _, _| true));
        assert!(!registry.register_operator("@=", |_, _, _| false));
        assert!(registry.register_combinator_name("!=", |_, _, _| false));
        assert!(!registry.register_combinator('!', |_, _, _| true));
        assert_eq!(registry.syntax().operators, "[~*^$|@!]=|=");
        assert_eq!(registry.syntax().combinators, r"[\x20\t>+~!](?=[^>+~!])");
    }

    #[test]
    fn custom_resolver_status_excludes_the_builtin_jquery_plugin() {
        let mut extensions = SelectorExtensions::default();
        assert!(!extensions.has_custom_resolvers());
        assert!(extensions.register_jquery());
        assert!(!extensions.has_custom_resolvers());
        assert!(extensions.register_selector("featured", SelectorArity::Flag, featured));
        assert!(extensions.has_custom_resolvers());

        let mut operators = SelectorExtensions::default();
        assert!(operators.register_operator("!=", |_, _, _| false));
        assert!(operators.has_custom_resolvers());

        let mut combinators = SelectorExtensions::default();
        assert!(combinators.register_combinator('!', custom_combinator));
        assert!(combinators.has_custom_resolvers());
    }

    #[test]
    fn registered_predicates_compose_and_read_live_trees() {
        let mut extensions = SelectorExtensions::default();
        assert!(extensions.register_selector("featured", SelectorArity::Flag, featured));
        assert!(extensions.register_selector("rating", SelectorArity::Function, rating));
        assert!(!extensions.register_selector("Featured", SelectorArity::Flag, featured));
        assert!(!extensions.register_selector("bad name", SelectorArity::Flag, featured));
        assert!(extensions.compile(":rating").is_err());
        assert!(extensions.compile(":featured(5)").is_err());
        assert!(extensions.compile("main > > :featured").is_err());

        let plan = extensions
            .compile(
                "main:has(> :FEATURED:rating( 5 )) > :is(:featured, :unregistered):not(:rating(2))",
            )
            .unwrap();
        drop(extensions);
        let mut tree = Tree::parse(
            "<main><p id=a data-featured data-rating=5></p><p id=b data-featured data-rating=2></p></main>",
        );
        let a = tree.get_element_by_id("a").unwrap();
        let b = tree.get_element_by_id("b").unwrap();
        assert!(tree.compile_selector(":featured").is_err());
        assert_eq!(plan.select(&tree, None), [a]);
        assert_eq!(plan.select(&tree, None), [a]);
        assert!(plan.matches(&tree, a));
        tree.remove_attribute(a, "data-featured");
        assert_eq!(plan.select(&tree, None), []);
        tree.set_attribute(b, "data-rating", "5");
        assert_eq!(plan.select(&tree, None), [b]);
    }

    #[test]
    fn registered_pseudo_element_resolvers_match_and_compose() {
        let mut extensions = SelectorExtensions::default();
        assert!(extensions.register_selector("featured", SelectorArity::Flag, featured));
        let tree = Tree::parse("<main><p id=featured data-featured></p><p id=plain></p></main>");
        let featured_node = tree.get_element_by_id("featured").unwrap();
        let plain_node = tree.get_element_by_id("plain").unwrap();

        let plan = extensions.compile("p::featured").unwrap();
        assert!(plan.matches(&tree, featured_node));
        assert!(!plan.matches(&tree, plain_node));
        assert_eq!(plan.select(&tree, None), [featured_node]);
        assert_eq!(
            extensions
                .compile("p:not(::featured)")
                .unwrap()
                .select(&tree, None),
            [plain_node]
        );
    }

    #[test]
    fn operators_compose_preserve_units_and_require_registration() {
        fn unequal(got: &[u16], want: &[u16], insensitive: bool) -> bool {
            if !insensitive {
                return got != want;
            }
            got.len() != want.len()
                || got.iter().zip(want).any(|(&a, &b)| {
                    let lower = |unit| {
                        if (65..=90).contains(&unit) {
                            unit + 32
                        } else {
                            unit
                        }
                    };
                    lower(a) != lower(b)
                })
        }
        let mut extensions = SelectorExtensions::default();
        assert!(extensions.register_operator("!=", unequal));
        assert!(extensions.register_operator(">=", |got, wanted, _| got >= wanted));
        assert!(!extensions.register_operator("!=", unequal));
        assert!(!extensions.register_operator("~=", unequal));
        assert!(extensions.compile("[title!=]").is_err());
        assert!(extensions.compile("[title?=x]").is_err());

        let mut tree =
            Tree::parse("<p id=a title=TEST data-n=3></p><p id=b title=else data-n=1></p><p></p>");
        let a = tree.get_element_by_id("a").unwrap();
        let b = tree.get_element_by_id("b").unwrap();
        assert!(tree.compile_selector("[title!=test]").is_err());
        let plan = extensions
            .compile("p:is([title!=test i], [data-n>=\"2\"])")
            .unwrap();
        assert_eq!(plan.select(&tree, None), [a, b]);
        let plan = extensions.compile("p[title!=test i]").unwrap();
        assert_eq!(plan.select(&tree, None), [b]);
        tree.set_attribute_utf16(a, "title", &[0xd800]);
        let plan = extensions.compile("p[title!='�']").unwrap();
        assert_eq!(plan.select(&tree, None), [a, b]);
        let wildcard = extensions.compile("p[*|title!='�']").unwrap();
        assert_eq!(wildcard.select(&tree, None), [a, b]);
    }

    #[test]
    fn custom_combinators_can_cross_subtrees_in_relative_queries() {
        fn points_to(tree: &Tree, right: Handle, visit: &mut dyn FnMut(Handle) -> bool) -> bool {
            tree.get_attribute(right, "data-points-to")
                .and_then(|id| tree.get_element_by_id(id))
                .is_some_and(visit)
        }
        let mut extensions = SelectorExtensions::default();
        assert!(extensions.register_combinator('!', points_to));
        assert!(extensions.register_combinator('^', points_to));
        assert!(!extensions.register_combinator('!', points_to));
        assert!(!extensions.register_combinator('>', points_to));
        assert!(extensions.compile("main ! ! span").is_err());
        assert!(extensions.compile("main !").is_err());

        let mut tree = Tree::parse(
            "<main id=anchor><i id=inside></i></main><aside><span class=target data-points-to=anchor data-detail=inside></span></aside>",
        );
        let anchor = tree.get_element_by_id("anchor").unwrap();
        let target = tree.query_selector(".target").unwrap();
        assert!(tree.compile_selector("main ! .target").is_err());
        let plan = extensions.compile("main ! .target").unwrap();
        assert_eq!(plan.select(&tree, None), [target]);
        assert_eq!(
            extensions
                .compile("main ^ .target")
                .unwrap()
                .select(&tree, None),
            [target]
        );
        assert_eq!(
            extensions
                .compile("main ! .t\\61 rget")
                .unwrap()
                .select(&tree, None),
            [target]
        );
        assert!(extensions
            .compile("main:has(! .target)")
            .unwrap()
            .matches(&tree, anchor));
        let relative = extensions.compile_relative("! .target, > strong").unwrap();
        assert!(relative.exists(&tree, anchor));
        tree.set_attribute(target, "data-points-to", "inside");
        assert!(!relative.exists(&tree, anchor));
        assert!(extensions
            .compile_relative("> i ! .target")
            .unwrap()
            .exists(&tree, anchor));
        assert!(!plan.exists(&tree, None));
    }

    #[test]
    fn combinator_registration_uses_the_first_non_equals_symbol() {
        let mut extensions = SelectorExtensions::default();
        assert!(extensions.register_combinator_name("!=", custom_combinator));
        let tree = Tree::parse("<main></main>");
        assert_eq!(
            extensions
                .compile("main ! main")
                .unwrap()
                .select(&tree, None),
            [tree.query_selector("main").unwrap()]
        );
        assert!(!extensions.register_combinator('!', custom_combinator));
        assert!(!extensions.register_combinator_name("===", custom_combinator));
        assert!(!extensions.register_combinator_name(">=", custom_combinator));
        assert!(!extensions.register_combinator_name("ab", custom_combinator));
    }

    #[test]
    fn capturing_rust_resolvers_are_retained_by_compiled_plans() {
        let mut extensions = SelectorExtensions::default();
        let expected_tier = String::from("gold");
        assert!(extensions.register_selector_with(
            "featured",
            SelectorArity::Flag,
            move |tree, node, _| {
                tree.get_attribute(node, "data-tier") == Some(expected_tier.as_str())
            },
        ));
        let required_suffix = String::from("ok");
        assert!(
            extensions.register_operator_with("@=", move |got, wanted, _| {
                got == wanted && String::from_utf16_lossy(got).ends_with(&required_suffix)
            })
        );
        let anchor_id = String::from("anchor");
        assert!(
            extensions.register_combinator_name_with("!=", move |tree, right, visit| {
                tree.get_attribute(right, "data-target") == Some(anchor_id.as_str())
                    && tree.get_element_by_id(&anchor_id).is_some_and(visit)
            },)
        );

        let plan = extensions
            .compile("main:featured ! span[data-code@=\"ok\"]")
            .unwrap();
        drop(extensions);
        let tree = Tree::parse(
            "<main id=anchor data-tier=gold></main><span id=hit data-target=anchor data-code=ok></span><span data-target=anchor data-code=no></span>",
        );
        assert_eq!(
            plan.select(&tree, None),
            [tree.get_element_by_id("hit").unwrap()]
        );
    }

    #[test]
    fn escaped_selector_names_register_by_their_decoded_identifier() {
        fn featured(tree: &Tree, node: Handle, _: Option<&str>) -> bool {
            tree.has_attribute(node, "data-featured")
        }

        let mut extensions = SelectorExtensions::default();
        assert!(extensions.register_selector(r"f\65 atured", SelectorArity::Flag, featured));
        assert!(!extensions.register_selector("featured", SelectorArity::Flag, featured));
        assert!(!extensions.register_selector(r"h\6f ver", SelectorArity::Flag, featured));
        let tree =
            Tree::parse("<article id=hit data-featured></article><article id=miss></article>");
        let hit = tree.get_element_by_id("hit").unwrap();
        let plan = extensions.compile(r"article:f\65 atured").unwrap();
        assert_eq!(plan.select(&tree, None), [hit]);
    }

    #[test]
    fn builtins_and_pseudo_elements_keep_their_meaning() {
        let mut extensions = SelectorExtensions::default();
        assert!(!extensions.register_selector("first-child", SelectorArity::Flag, featured));
        assert!(!extensions.register_selector("hover", SelectorArity::Flag, featured));
        assert!(!extensions.register_selector("nth-child", SelectorArity::Flag, featured));
        assert!(!extensions.register_selector("before", SelectorArity::Flag, featured));
        assert!(extensions.register_selector("badge", SelectorArity::Flag, featured));
        let tree = Tree::parse("<main><p id=a></p><p data-featured></p></main>");
        let a = tree.get_element_by_id("a").unwrap();
        let plan = extensions
            .compile("p:first-child, p:hover, p::before")
            .unwrap();
        assert_eq!(plan.select(&tree, None), [a]);
        let featured_node = tree.query_selector("[data-featured]").unwrap();
        assert_eq!(
            extensions.compile("p::badge").unwrap().select(&tree, None),
            [featured_node]
        );
        assert!(extensions.compile(":not(:unregistered)").is_err());
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod operator_pattern_tests {
    use super::OperatorPattern;

    fn matches(pattern: &str, token: &str) -> bool {
        OperatorPattern::parse(pattern)
            .expect("expected valid pattern")
            .matches_full(token)
    }

    #[test]
    fn quantifiers_exact_unbounded_bounded_and_lazy() {
        // {m}
        assert!(matches("a{3}", "aaa"));
        assert!(!matches("a{3}", "aa"));
        assert!(!matches("a{3}", "aaaa"));
        assert!(matches("a{0}b", "b"));
        assert!(!matches("a{0}b", "ab"));

        // {m,}
        assert!(!matches("a{2,}", "a"));
        assert!(matches("a{2,}", "aa"));
        assert!(matches("a{2,}", "aaaaa"));

        // {m,n}
        assert!(!matches("a{2,4}", "a"));
        assert!(matches("a{2,4}", "aa"));
        assert!(matches("a{2,4}", "aaa"));
        assert!(matches("a{2,4}", "aaaa"));
        assert!(!matches("a{2,4}", "aaaaa"));

        // Lazy suffixes on *, +, ?, {m,n}, {m,}, {m}
        assert!(matches("a*?b", "b"));
        assert!(matches("a*?b", "aaab"));
        assert!(!matches("a+?b", "b"));
        assert!(matches("a+?b", "ab"));
        assert!(matches("a+?b", "aaab"));
        assert!(matches("a??b", "b"));
        assert!(matches("a??b", "ab"));
        assert!(!matches("a??b", "aab"));
        assert!(matches("a{1,3}?b", "ab"));
        assert!(matches("a{1,3}?b", "aaab"));
        assert!(!matches("a{1,3}?b", "aaaab"));
        assert!(matches("a{2,}?b", "aab"));
        assert!(matches("a{2}?b", "aab"));

        // Zero-width inner quantifier terminates cleanly without runaway backtracking
        assert!(matches("(?:a?)+", "aaa"));
        assert!(matches("(?:a*)*b", "aaab"));
        assert!(!matches("(?:a*)*b", "aaa"));
        // Large min over nullable / zero-width inner atoms hits fixed-point shortcut immediately
        assert!(matches("(?:a?){10000000}", "aaa"));
        assert!(matches("(?:(?=a)){10000000}a", "a"));
        assert!(!matches("(?:(?=a)){10000000}a", "b"));

        // Literal brace when not quantifier syntax, vs invalid inverted/dangling/chained quantifiers
        assert!(matches("a{foo}", "a{foo}"));
        assert!(OperatorPattern::parse("a{4,2}").is_none());
        assert!(OperatorPattern::parse("{2}a").is_none());
        assert!(OperatorPattern::parse("a{2}{3}").is_none());
        assert!(OperatorPattern::parse("a*{2}").is_none());
    }

    #[test]
    fn escapes_standalone_and_inside_character_classes() {
        // Shorthands standalone
        assert!(matches(r"\d+", "0123456789"));
        assert!(!matches(r"\d+", "12a"));
        assert!(matches(r"\D+", "abc!@#"));
        assert!(!matches(r"\D+", "a1"));
        assert!(matches(r"\w+", "Az_09"));
        assert!(!matches(r"\w+", "a-b"));
        assert!(matches(r"\W+", "~*^$|="));
        assert!(!matches(r"\W+", "_"));
        assert!(matches(r"\s+", " \t\n\r\x0c\x0b"));
        assert!(!matches(r"\s+", " a"));
        assert!(matches(r"\S+", "abc123"));
        assert!(!matches(r"\S+", "a b"));

        // Control & hex/unicode escapes standalone
        assert!(matches(r"\n\r\t\f\v\0", "\n\r\t\x0c\x0b\0"));
        assert!(matches(r"\x3d", "="));
        assert!(matches(r"\x7e=", "~="));
        assert!(matches(r"\u003d", "="));
        assert!(matches(r"\u007E=", "~="));
        assert!(matches(r"\u{3d}", "="));
        assert!(matches(r"\u{1F600}", "\u{1F600}"));

        // Escaped metacharacters standalone
        assert!(matches(r"\.\\\[\]\-\^\$\(\)\+\*\?", r".\[]-^$()+*?"));
        assert!(!matches(r"\.", "a"));

        // Inside [...]
        assert!(matches(r"[\d]+", "42"));
        assert!(!matches(r"[\d]+", "4a"));
        assert!(matches(r"[^\d]+", "abc"));
        assert!(!matches(r"[^\d]+", "a1"));
        assert!(matches(r"[\w\s]+", "a_1 \t"));
        assert!(matches(r"[\D]", "x"));
        assert!(!matches(r"[\D]", "5"));
        assert!(matches(r"[\W]", "="));
        assert!(!matches(r"[\W]", "a"));
        assert!(matches(r"[\S]", "a"));
        assert!(!matches(r"[\S]", " "));
        assert!(matches(r"[\n\r\t\f\v\0]+", "\n\r\t\x0c\x0b\0"));
        assert!(matches(r"[\x30-\x39]+", "987"));
        assert!(!matches(r"[\x30-\x39]+", "a"));
        assert!(matches(r"[\u0041-\u005A]+", "AZ"));
        assert!(matches(r"[\u{61}-\u{7a}]+", "az"));
        assert!(matches(r"[\[\]\\\-]+", r"[]\-"));
    }

    #[test]
    fn lookarounds_positive_and_negative_ahead_and_behind() {
        // Positive lookahead
        assert!(matches(r"(?=ab)a.", "ab"));
        assert!(!matches(r"(?=ab)a.", "ac"));
        assert!(matches(r"(?=[~*^$|]=)..", "~="));
        assert!(!matches(r"(?=[~*^$|]=)..", "!="));

        // Negative lookahead
        assert!(matches(r"(?!==)[~*^$|=]=", "~="));
        assert!(!matches(r"(?!==)[~*^$|=]=", "=="));
        assert!(matches(r"(?!foo)[a-z]{3}", "bar"));
        assert!(!matches(r"(?!foo)[a-z]{3}", "foo"));

        // Positive lookbehind (fixed and variable length)
        assert!(matches(r".(?<=~)=", "~="));
        assert!(!matches(r".(?<=~)=", "!="));
        assert!(matches(r"a+b+(?<=ab+)c", "aabbc"));
        assert!(!matches(r"a+b+(?<=xb+)c", "aabbc"));
        assert!(matches(r"[~*^$|](?<=[~^])=", "~="));
        assert!(!matches(r"[~*^$|](?<=[~^])=", "*="));

        // Negative lookbehind
        assert!(matches(r".(?<!!)=", "~="));
        assert!(!matches(r".(?<!!)=", "!="));
        assert!(matches(r"[a-z]+(?<!foo)!", "bar!"));
        assert!(!matches(r"[a-z]+(?<!foo)!", "foo!"));
        assert!(!matches(r"[a-z]+(?<!foo)!", "xfoo!"));

        // Combined lookahead + lookbehind
        assert!(matches(r"^(?=~)(?:~|!)(?<=~)=$", "~="));
        assert!(!matches(r"^(?=~)(?:~|!)(?<=~)=$", "!="));

        // Multi-byte UTF-8 lookbehind with differing alternation lengths
        assert!(matches(r"(?:é+|😀)(?<=é+|😀)=", "éé="));
        assert!(matches(r"(?:é+|😀)(?<=é+|😀)=", "😀="));
        assert!(!matches(r"(?:é+|😀)(?<=é+|😀)=", "x="));
    }

    #[test]
    fn anchors_enforce_start_and_end_positions() {
        // Valid start/end anchors
        assert!(matches(r"^=$", "="));
        assert!(matches(r"^(?:[~*^$|]=|=)$", "~="));
        assert!(matches(r"^(?:[~*^$|]=|=)$", "="));
        assert!(!matches(r"^(?:[~*^$|]=|=)$", "!="));

        // Mid-pattern anchors must NOT be silently skipped!
        assert!(!matches(r"a^b", "ab"));
        assert!(!matches(r"a$b", "ab"));
        assert!(!matches(r"^a^$", "a"));
        assert!(!matches(r"^$a$", "a"));

        // Anchors inside alternations & lookarounds
        assert!(matches(r"(?:^a|b$)c", "ac"));
        assert!(!matches(r"(?:^a|b$)c", "bc"));
        assert!(matches(r"a(?:^b|c$)", "ac"));
        assert!(!matches(r"a(?:^b|c$)", "ab"));
        assert!(matches(r"a(?<=^a)b$", "ab"));
        assert!(matches(r"a(?=b$)b", "ab"));
    }

    #[test]
    fn case_sensitivity_and_flags_preserved() {
        // Default parse is case-sensitive
        assert!(matches("Ab", "Ab"));
        assert!(!matches("Ab", "ab"));
        assert!(!matches("Ab", "AB"));
        assert!(matches("[a-z]+", "abc"));
        assert!(!matches("[a-z]+", "ABC"));

        // Case-insensitive flag matches case-folded literals, ASCII ranges, and Unicode classes
        let ci = OperatorPattern::parse_with_flags("^[a-z]{2}=$", true).unwrap();
        assert!(ci.matches_full("ab="));
        assert!(ci.matches_full("AB="));
        assert!(ci.matches_full("Ab="));
        assert!(!ci.matches_full("12="));
        let ci_unicode = OperatorPattern::parse_with_flags("^[é][α-ω]$", true).unwrap();
        assert!(ci_unicode.matches_full("ÉΩ"));
        assert!(ci_unicode.matches_full("éω"));
        assert!(!ci_unicode.matches_full("eΩ"));
    }

    #[test]
    fn invalid_patterns_rejected_cleanly() {
        for bad in [
            "(",
            ")",
            "[",
            "[z-a]",
            "*a",
            "+a",
            "?a",
            "a\\",
            r"\x1",
            r"\xZZ",
            r"\u123",
            r"\u{}",
            r"\u{110000}",
            "(?x)a",
            "a{3,1}",
        ] {
            assert!(
                OperatorPattern::parse(bad).is_none(),
                "expected invalid pattern to fail: {bad}"
            );
        }

        // Cover register_combinator_with and operator predicate
        let mut ext = crate::SelectorExtensions::default();
        assert!(ext.register_combinator_with('@', |_, node, visit| visit(node)));
        assert!(ext.register_selector_with("myflag", crate::SelectorArity::Flag, |_, _, _| true));
        assert!(ext.register_operator("%=", |_, _, _| false));
        let tree = crate::Tree::parse(
            "<!DOCTYPE html><html><head></head><body><div data-a=\"1\">x</div></body></html>",
        );
        let div = tree.query_selector("div").unwrap();
        let plan = ext.compile("div[data-a%=\"1\"]").unwrap();
        assert!(!plan.matches(&tree, div));
        let comb_plan = ext.compile("div @ div:myflag").unwrap();
        assert!(comb_plan.matches(&tree, div));
        // Wave 3: Debug impls on SelectorCallback/AttributeCallback/CombinatorCallback,
        // regex `[a-\d]` class range, custom attr ops `$=`/`~=`/`*=`, column combinator `||`
        let ac = super::AttributeCallback::new(|_, _, _| true);
        assert!(format!("{ac:?}").contains("AttributeCallback"));
        #[cfg(feature = "full-dom")]
        {
            let sc = super::SelectorCallback::new(|_, _, _| true);
            let cc = super::CombinatorCallback::new(|_, node, visit| visit(node));
            assert!(format!("{sc:?}").contains("SelectorCallback"));
            assert!(format!("{cc:?}").contains("CombinatorCallback"));
        }
        let pat_dash_shorthand = OperatorPattern::parse(r"^[a-\d]+$").unwrap();
        assert!(pat_dash_shorthand.matches_full("a-5"));
        let _ = ext.compile("div[data-a$=\"1\"][data-a~=\"1\"][data-a*=\"1\"]");
        let _ = ext.compile("col || td");
    }

    #[test]
    fn extensions_pattern_quantifiers_and_registration_errors() {
        // {min,max} quantifier edge cases
        let p_range = OperatorPattern::parse(r"^[a-c]{1,2}$").unwrap();
        assert!(p_range.matches_full("a"));
        assert!(p_range.matches_full("ab"));
        assert!(!p_range.matches_full("abc"));
        let p_open = OperatorPattern::parse(r"^a{2,}$").unwrap();
        assert!(p_open.matches_full("aaa"));
        // Invalid quantifiers fall back to literal '{'
        assert!(OperatorPattern::parse(r"^a{2}$").is_some());
        assert!(OperatorPattern::parse(r"^a{2,x}$").is_some());
    }

    #[test]
    fn w4_extensions_coverage() {
        let pat = OperatorPattern::parse(r"^[A-C]$").unwrap();
        assert!(pat.matches_full("B"));
        assert!(!pat.matches_full("D"));
        // Invalid quantifier edge cases
        assert!(OperatorPattern::parse(r"^a{2$").is_some());
        assert!(OperatorPattern::parse(r"^a{2").is_some());

        let mut reg = super::SelectorExtensions::default();
        assert!(!reg.register_operator("=", |_, _, _| false));

        // compile with || column combinator
        let col = reg.compile("col || td");
        assert!(col.is_ok());

        // compile_relative error cases
        let _ = reg.compile_relative("div, span");
        let _ = reg.compile_relative("div");
    }

    #[test]
    fn cov_w20_extensions_targeted() {
        let pat = OperatorPattern::parse_with_flags(r"^[A-Z]$", true).unwrap();
        assert!(pat.matches_full("m"));

        let mut reg = super::SelectorExtensions::default();
        let _ = reg.replace_combinator_with(">", |_, n, v| v(n));
        assert!(!reg.replace_combinator_with(">", |_, n, v| v(n)));

        let _ = reg.register_operator_with("==", |_, _, _| true);
        assert!(!reg.register_operator_with("==", |_, _, _| false));

        let _ = reg.compile_relative_with_forgiving("a, b", false);
        assert!(reg.compile_relative_with_forgiving("svg|a", false).is_err());
        assert!(reg.compile_relative_with_forgiving("", false).is_err());
    }

    #[test]
    fn cov_w21_extensions_regex_and_relative() {
        let pat = OperatorPattern::parse(r"^\d+\w\s[^a-z]{0,1}$").unwrap();
        assert!(pat.matches_full("12a Z"));
        assert!(!pat.matches_full("12a z"));

        let mut reg = super::SelectorExtensions::default();
        assert!(reg.register_selector_with("w21", crate::SelectorArity::Flag, |_, _, _| true));
        assert!(!reg.register_selector_with("w21", crate::SelectorArity::Flag, |_, _, _| false));
        let rel = reg.compile_relative_with_forgiving("> div", true);
        assert!(rel.is_ok());
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "../../tests/inline_extensions.rs"]
mod cov_inline;
