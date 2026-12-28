//! Compiler for forward-matchable CSS4 selectors used by streaming matchers
//! and rewriters.

use std::fmt;

/// Error returned when compiling a selector for zero-DOM streaming evaluation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StreamSelectorError {
    /// Selector syntax could not be parsed.
    Invalid(String),
    /// Valid CSS selector requires lookahead (`:last-child`, `:has()`, `:empty`, etc.)
    /// that cannot be decided in a single forward streaming pass without a DOM tree.
    Unsupported(&'static str),
}

impl StreamSelectorError {
    /// Static or owned error description without pulling `core::fmt` formatting
    /// machinery into WASM builds.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Invalid(msg) => msg.as_str(),
            Self::Unsupported(feat) => feat,
        }
    }
}

impl fmt::Display for StreamSelectorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(msg) => {
                f.write_str("invalid streaming selector: ")?;
                f.write_str(msg)
            }
            Self::Unsupported(feat) => {
                f.write_str("unsupported lookahead selector in streaming mode: ")?;
                f.write_str(feat)
            }
        }
    }
}

impl std::error::Error for StreamSelectorError {}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Combinator {
    Descendant,
    Child,
    AdjacentSibling,
    GeneralSibling,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AttrOp {
    Exists,
    Equals,
    Includes,
    DashMatch,
    Prefix,
    Suffix,
    Substring,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttrMatcher {
    pub name: String,
    pub op: AttrOp,
    pub value: String,
    pub case_insensitive: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct AnPlusB {
    pub a: i32,
    pub b: i32,
}

impl AnPlusB {
    #[must_use]
    pub fn matches(self, index_1based: usize) -> bool {
        let Ok(idx) = i32::try_from(index_1based) else {
            return false;
        };
        if self.a == 0 {
            return idx == self.b;
        }
        let diff = idx - self.b;
        if (diff < 0) != (self.a < 0) && diff != 0 {
            return false;
        }
        diff % self.a == 0 && diff / self.a >= 0
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum StreamPseudo {
    Root,
    FirstChild,
    FirstOfType,
    NthChild(AnPlusB),
    NthOfType(AnPlusB),
    Not(Vec<StreamBranch>),
    Is(Vec<StreamBranch>),
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct StreamCompound {
    pub tag: Option<String>,
    pub id: Option<String>,
    pub classes: Vec<String>,
    pub attrs: Vec<AttrMatcher>,
    pub pseudos: Vec<StreamPseudo>,
}

/// One complex selector branch stored left-to-right as compounds joined by
/// combinators (`combinators.len() + 1 == compounds.len()`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamBranch {
    pub compounds: Vec<StreamCompound>,
    pub combinators: Vec<Combinator>,
}

/// A compiled streaming selector list (comma-separated branches).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompiledStreamSelector {
    pub branches: Vec<StreamBranch>,
    pub needs_adjacent_sibling: bool,
    pub needs_general_sibling: bool,
    pub needs_type_counts: bool,
    pub needs_id: bool,
    pub needs_classes: bool,
    pub needs_attrs: bool,
    pub nfa_eligible: bool,
}

impl CompiledStreamSelector {
    /// Compile a CSS4 selector list for forward zero-DOM streaming evaluation.
    ///
    /// # Errors
    /// Returns [`StreamSelectorError::Invalid`] on syntax errors or
    /// [`StreamSelectorError::Unsupported`] for lookahead-only selectors.
    pub fn compile(selector: &str) -> Result<Self, StreamSelectorError> {
        let branches = parse_selector_list(selector)?;
        let mut flags = SelectorFeatureFlags {
            nfa_eligible: true,
            ..SelectorFeatureFlags::default()
        };
        scan_feature_flags(&branches, &mut flags);
        Ok(Self {
            branches,
            needs_adjacent_sibling: flags.needs_adjacent_sibling,
            needs_general_sibling: flags.needs_general_sibling,
            needs_type_counts: flags.needs_type_counts,
            needs_id: flags.needs_id,
            needs_classes: flags.needs_classes,
            needs_attrs: flags.needs_attrs,
            nfa_eligible: flags.nfa_eligible,
        })
    }
}

#[derive(Default)]
struct SelectorFeatureFlags {
    needs_adjacent_sibling: bool,
    needs_general_sibling: bool,
    needs_type_counts: bool,
    needs_id: bool,
    needs_classes: bool,
    needs_attrs: bool,
    nfa_eligible: bool,
}

fn scan_feature_flags(branches: &[StreamBranch], flags: &mut SelectorFeatureFlags) {
    for br in branches {
        for &c in &br.combinators {
            if c == Combinator::AdjacentSibling {
                flags.needs_adjacent_sibling = true;
                flags.nfa_eligible = false;
            } else if c == Combinator::GeneralSibling {
                flags.needs_general_sibling = true;
                flags.nfa_eligible = false;
            }
        }
        for comp in &br.compounds {
            if comp.id.is_some() {
                flags.needs_id = true;
            }
            if !comp.classes.is_empty() {
                flags.needs_classes = true;
            }
            if !comp.attrs.is_empty() {
                flags.needs_attrs = true;
            }
            for p in &comp.pseudos {
                match p {
                    StreamPseudo::Root => {}
                    StreamPseudo::FirstOfType | StreamPseudo::NthOfType(_) => {
                        flags.needs_type_counts = true;
                        flags.nfa_eligible = false;
                    }
                    StreamPseudo::FirstChild | StreamPseudo::NthChild(_) => {
                        flags.nfa_eligible = false;
                    }
                    StreamPseudo::Not(inner) | StreamPseudo::Is(inner) => {
                        flags.nfa_eligible = false;
                        scan_feature_flags(inner, flags);
                    }
                }
            }
        }
    }
}

fn split_top_level_commas(input: &str) -> Result<Vec<&str>, StreamSelectorError> {
    let bytes = input.as_bytes();
    let mut parts = Vec::new();
    let mut paren = 0u32;
    let mut bracket = 0u32;
    let mut quote = 0u8;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                if let Some(ch) = input[i + 1..].chars().next() {
                    i += 1 + ch.len_utf8();
                } else {
                    i += 1;
                }
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        match b {
            b'\\' => {
                if let Some((_, consumed)) = decode_css_escape(&input[i + 1..]) {
                    i += 1 + consumed;
                    continue;
                }
            }
            b'"' | b'\'' => quote = b,
            b'(' => paren += 1,
            b')' => {
                if paren == 0 {
                    return Err(StreamSelectorError::Invalid("unmatched ')'".to_owned()));
                }
                paren -= 1;
            }
            b'[' => bracket += 1,
            b']' => {
                if bracket == 0 {
                    return Err(StreamSelectorError::Invalid("unmatched ']'".to_owned()));
                }
                bracket -= 1;
            }
            b',' if paren == 0 && bracket == 0 => {
                let seg = input[start..i].trim();
                if seg.is_empty() {
                    return Err(StreamSelectorError::Invalid(
                        "empty selector branch".to_owned(),
                    ));
                }
                parts.push(seg);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    if quote != 0 || paren != 0 || bracket != 0 {
        return Err(StreamSelectorError::Invalid(
            "unclosed string, bracket, or parenthesis".to_owned(),
        ));
    }
    let tail = input[start..].trim();
    if tail.is_empty() {
        return Err(StreamSelectorError::Invalid("empty selector".to_owned()));
    }
    parts.push(tail);
    Ok(parts)
}

fn parse_selector_list(input: &str) -> Result<Vec<StreamBranch>, StreamSelectorError> {
    let parts = split_top_level_commas(input)?;
    let mut branches = Vec::with_capacity(parts.len());
    for part in parts {
        branches.push(parse_branch(part)?);
    }
    Ok(branches)
}

fn skip_balanced(
    input: &str,
    open_idx: usize,
    open: u8,
    close: u8,
) -> Result<usize, StreamSelectorError> {
    let bytes = input.as_bytes();
    let mut depth = 0u32;
    let mut quote = 0u8;
    let mut i = open_idx;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                if let Some(ch) = input[i + 1..].chars().next() {
                    i += 1 + ch.len_utf8();
                } else {
                    i += 1;
                }
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == open {
            depth += 1;
        } else if b == close {
            depth -= 1;
            if depth == 0 {
                return Ok(i);
            }
        }
        i += 1;
    }
    Err(StreamSelectorError::Invalid(
        "unclosed delimiter in selector".to_owned(),
    ))
}

/// Decode a CSS escape sequence starting immediately after `\` in `s`.
/// Returns `(decoded_char, bytes_consumed_after_backslash)`.
fn decode_css_escape(s: &str) -> Option<(char, usize)> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    if bytes[0].is_ascii_hexdigit() {
        let mut val = 0u32;
        let mut n = 0usize;
        while n < 6 && n < bytes.len() && bytes[n].is_ascii_hexdigit() {
            let d = match bytes[n] {
                b'0'..=b'9' => u32::from(bytes[n] - b'0'),
                b'a'..=b'f' => u32::from(bytes[n] - b'a' + 10),
                b'A'..=b'F' => u32::from(bytes[n] - b'A' + 10),
                _ => break,
            };
            val = (val << 4) | d;
            n += 1;
        }
        // Optional single whitespace terminator after hex escape (CSS Syntax §4.3.7)
        if n < bytes.len() {
            if bytes[n] == b'\r' && n + 1 < bytes.len() && bytes[n + 1] == b'\n' {
                n += 2;
            } else if matches!(bytes[n], b' ' | b'\t' | b'\n' | b'\r' | 0x0c) {
                n += 1;
            }
        }
        let ch = if val == 0
            || val > crate::engine_constants::UNICODE_MAX_CODEPOINT
            || (crate::engine_constants::UTF16_SURROGATE_START
                ..=crate::engine_constants::UTF16_SURROGATE_END)
                .contains(&val)
        {
            '\u{FFFD}'
        } else {
            char::from_u32(val).unwrap_or('\u{FFFD}')
        };
        return Some((ch, n));
    }
    let ch = s.chars().next()?;
    Some((ch, ch.len_utf8()))
}

fn read_ident_unescaped(input: &str, start: usize) -> (String, usize) {
    let bytes = input.as_bytes();
    let mut i = start;
    let mut out = String::new();
    let mut chunk_start = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            if i > chunk_start {
                out.push_str(&input[chunk_start..i]);
            }
            if let Some((ch, consumed)) = decode_css_escape(&input[i + 1..]) {
                out.push(ch);
                i += 1 + consumed;
                chunk_start = i;
            } else {
                out.push('\u{FFFD}');
                i += 1;
                chunk_start = i;
            }
        } else if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b >= 128 {
            i += 1;
        } else {
            break;
        }
    }
    if i > chunk_start {
        out.push_str(&input[chunk_start..i]);
    }
    (out, i)
}

fn read_ident(input: &str, start: usize) -> usize {
    let bytes = input.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            if let Some((_, consumed)) = decode_css_escape(&input[i + 1..]) {
                i += 1 + consumed;
            } else {
                i += 1;
            }
        } else if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b >= 128 {
            i += 1;
        } else {
            break;
        }
    }
    i
}

fn parse_an_plus_b(raw: &str) -> Result<AnPlusB, StreamSelectorError> {
    let s: String = raw
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if s == "odd" {
        return Ok(AnPlusB { a: 2, b: 1 });
    }
    if s == "even" {
        return Ok(AnPlusB { a: 2, b: 0 });
    }
    if let Some(n_pos) = s.find('n') {
        let a_str = &s[..n_pos];
        let a = match a_str {
            "" | "+" => 1,
            "-" => -1,
            other => other
                .parse::<i32>()
                .map_err(|_| StreamSelectorError::Invalid("bad An+B expression".to_owned()))?,
        };
        let b_str = &s[n_pos + 1..];
        let b = if b_str.is_empty() {
            0
        } else {
            b_str
                .parse::<i32>()
                .map_err(|_| StreamSelectorError::Invalid("bad An+B expression".to_owned()))?
        };
        return Ok(AnPlusB { a, b });
    }
    let b = s
        .parse::<i32>()
        .map_err(|_| StreamSelectorError::Invalid("bad An+B expression".to_owned()))?;
    Ok(AnPlusB { a: 0, b })
}

fn parse_attr(inner: &str) -> Result<AttrMatcher, StreamSelectorError> {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return Err(StreamSelectorError::Invalid(
            "empty attribute selector".to_owned(),
        ));
    }
    let (raw_name, name_end) = read_ident_unescaped(trimmed, 0);
    if name_end == 0 {
        return Err(StreamSelectorError::Invalid(
            "invalid attribute name".to_owned(),
        ));
    }
    let name = raw_name.to_ascii_lowercase();
    let rest = trimmed[name_end..].trim_start();
    if rest.is_empty() {
        return Ok(AttrMatcher {
            name,
            op: AttrOp::Exists,
            value: String::new(),
            case_insensitive: false,
        });
    }
    let (op, after_op) = if let Some(r) = rest.strip_prefix("~=") {
        (AttrOp::Includes, r)
    } else if let Some(r) = rest.strip_prefix("|=") {
        (AttrOp::DashMatch, r)
    } else if let Some(r) = rest.strip_prefix("^=") {
        (AttrOp::Prefix, r)
    } else if let Some(r) = rest.strip_prefix("$=") {
        (AttrOp::Suffix, r)
    } else if let Some(r) = rest.strip_prefix("*=") {
        (AttrOp::Substring, r)
    } else if let Some(r) = rest.strip_prefix('=') {
        (AttrOp::Equals, r)
    } else {
        return Err(StreamSelectorError::Invalid(
            "invalid attribute operator".to_owned(),
        ));
    };
    let val_part = after_op.trim();
    if val_part.is_empty() {
        return Err(StreamSelectorError::Invalid(
            "missing attribute value".to_owned(),
        ));
    }
    let (mut value, trailing) = if val_part.starts_with('"') || val_part.starts_with('\'') {
        let q = val_part.as_bytes()[0];
        let mut out = String::new();
        let bytes = val_part.as_bytes();
        let mut i = 1usize;
        let mut chunk_start = 1usize;
        let mut closed = false;
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                if i > chunk_start {
                    out.push_str(&val_part[chunk_start..i]);
                }
                if let Some((ch, consumed)) = decode_css_escape(&val_part[i + 1..]) {
                    out.push(ch);
                    i += 1 + consumed;
                } else {
                    out.push('\u{FFFD}');
                    i += 1;
                }
                chunk_start = i;
                continue;
            }
            if bytes[i] == q {
                if i > chunk_start {
                    out.push_str(&val_part[chunk_start..i]);
                }
                i += 1;
                closed = true;
                break;
            }
            i += 1;
        }
        if !closed {
            return Err(StreamSelectorError::Invalid(
                "unclosed attribute value string".to_owned(),
            ));
        }
        (out, val_part[i..].trim())
    } else {
        let (unquoted, end) = read_ident_unescaped(val_part, 0);
        if end == 0 {
            let ws = val_part
                .find(|c: char| c.is_ascii_whitespace())
                .unwrap_or(val_part.len());
            (val_part[..ws].to_owned(), val_part[ws..].trim())
        } else {
            (unquoted, val_part[end..].trim())
        }
    };
    let case_insensitive = if trailing.is_empty() || trailing.eq_ignore_ascii_case("s") {
        false
    } else if trailing.eq_ignore_ascii_case("i") {
        true
    } else {
        return Err(StreamSelectorError::Invalid(
            "invalid attribute modifier flag".to_owned(),
        ));
    };
    if case_insensitive {
        value.make_ascii_lowercase();
    }
    Ok(AttrMatcher {
        name,
        op,
        value,
        case_insensitive,
    })
}

fn parse_compound(input: &str) -> Result<StreamCompound, StreamSelectorError> {
    let bytes = input.as_bytes();
    let mut comp = StreamCompound::default();
    let mut i = 0usize;
    let mut saw_part = false;
    while i < bytes.len() {
        match bytes[i] {
            b'*' => {
                if saw_part {
                    return Err(StreamSelectorError::Invalid(
                        "unexpected '*' in compound selector".to_owned(),
                    ));
                }
                saw_part = true;
                i += 1;
            }
            b'#' => {
                let (id_val, end) = read_ident_unescaped(input, i + 1);
                if end == i + 1 {
                    return Err(StreamSelectorError::Invalid("empty id selector".to_owned()));
                }
                match comp.id.as_deref() {
                    None => comp.id = Some(id_val),
                    Some(existing) if existing == id_val => {}
                    Some(_) => comp.attrs.push(AttrMatcher {
                        name: "id".to_owned(),
                        op: AttrOp::Equals,
                        value: id_val,
                        case_insensitive: false,
                    }),
                }
                saw_part = true;
                i = end;
            }
            b'.' => {
                let (cls_val, end) = read_ident_unescaped(input, i + 1);
                if end == i + 1 {
                    return Err(StreamSelectorError::Invalid(
                        "empty class selector".to_owned(),
                    ));
                }
                comp.classes.push(cls_val);
                saw_part = true;
                i = end;
            }
            b'[' => {
                let close = skip_balanced(input, i, b'[', b']')?;
                comp.attrs.push(parse_attr(&input[i + 1..close])?);
                saw_part = true;
                i = close + 1;
            }
            b':' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b':' {
                    return Err(StreamSelectorError::Unsupported("pseudo-element ::"));
                }
                let name_end = read_ident(input, i + 1);
                let name = input[i + 1..name_end].to_ascii_lowercase();
                let mut next = name_end;
                let mut arg: Option<&str> = None;
                if next < bytes.len() && bytes[next] == b'(' {
                    let close = skip_balanced(input, next, b'(', b')')?;
                    arg = Some(&input[next + 1..close]);
                    next = close + 1;
                }
                let pseudo = match name.as_str() {
                    "root" => StreamPseudo::Root,
                    "first-child" => StreamPseudo::FirstChild,
                    "first-of-type" => StreamPseudo::FirstOfType,
                    "nth-child" => {
                        let raw = arg.ok_or_else(|| {
                            StreamSelectorError::Invalid(
                                ":nth-child() requires argument".to_owned(),
                            )
                        })?;
                        if raw.to_ascii_lowercase().contains(" of ") {
                            return Err(StreamSelectorError::Unsupported(":nth-child(... of S)"));
                        }
                        StreamPseudo::NthChild(parse_an_plus_b(raw)?)
                    }
                    "nth-of-type" => {
                        let raw = arg.ok_or_else(|| {
                            StreamSelectorError::Invalid(
                                ":nth-of-type() requires argument".to_owned(),
                            )
                        })?;
                        StreamPseudo::NthOfType(parse_an_plus_b(raw)?)
                    }
                    "not" => {
                        let raw = arg.ok_or_else(|| {
                            StreamSelectorError::Invalid(":not() requires argument".to_owned())
                        })?;
                        StreamPseudo::Not(parse_selector_list(raw)?)
                    }
                    "is" | "where" => {
                        let raw = arg.ok_or_else(|| {
                            StreamSelectorError::Invalid(
                                ":is()/:where() requires argument".to_owned(),
                            )
                        })?;
                        StreamPseudo::Is(parse_selector_list(raw)?)
                    }
                    "has" => return Err(StreamSelectorError::Unsupported(":has()")),
                    "last-child" => return Err(StreamSelectorError::Unsupported(":last-child")),
                    "last-of-type" => {
                        return Err(StreamSelectorError::Unsupported(":last-of-type"))
                    }
                    "nth-last-child" => {
                        return Err(StreamSelectorError::Unsupported(":nth-last-child()"));
                    }
                    "nth-last-of-type" => {
                        return Err(StreamSelectorError::Unsupported(":nth-last-of-type()"));
                    }
                    "only-child" => return Err(StreamSelectorError::Unsupported(":only-child")),
                    "only-of-type" => {
                        return Err(StreamSelectorError::Unsupported(":only-of-type"))
                    }
                    "empty" => return Err(StreamSelectorError::Unsupported(":empty")),
                    _ => {
                        return Err(StreamSelectorError::Invalid(
                            "unknown pseudo-class".to_owned(),
                        ))
                    }
                };
                comp.pseudos.push(pseudo);
                saw_part = true;
                i = next;
            }
            _ => {
                if saw_part {
                    return Err(StreamSelectorError::Invalid(
                        "type selector must appear first in compound".to_owned(),
                    ));
                }
                let (tag_val, end) = read_ident_unescaped(input, i);
                if end == i {
                    return Err(StreamSelectorError::Invalid(
                        "unexpected token in selector".to_owned(),
                    ));
                }
                comp.tag = Some(tag_val.to_ascii_lowercase());
                saw_part = true;
                i = end;
            }
        }
    }
    if !saw_part {
        return Err(StreamSelectorError::Invalid("empty compound".to_owned()));
    }
    Ok(comp)
}

fn parse_branch(branch: &str) -> Result<StreamBranch, StreamSelectorError> {
    let trimmed = branch.trim();
    let bytes = trimmed.as_bytes();
    let mut compounds = Vec::new();
    let mut combinators = Vec::new();
    let mut paren = 0u32;
    let mut bracket = 0u32;
    let mut quote = 0u8;
    let mut start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                if let Some(ch) = trimmed[i + 1..].chars().next() {
                    i += 1 + ch.len_utf8();
                } else {
                    i += 1;
                }
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => {
                quote = b;
                i += 1;
            }
            b'(' => {
                paren += 1;
                i += 1;
            }
            b')' => {
                paren = paren.saturating_sub(1);
                i += 1;
            }
            b'[' => {
                bracket += 1;
                i += 1;
            }
            b']' => {
                bracket = bracket.saturating_sub(1);
                i += 1;
            }
            b' ' | b'\t' | b'\n' | b'\r' | b'>' | b'+' | b'~' if paren == 0 && bracket == 0 => {
                let seg = trimmed[start..i].trim();
                if seg.is_empty() {
                    return Err(StreamSelectorError::Invalid(
                        "unexpected combinator".to_owned(),
                    ));
                }
                compounds.push(parse_compound(seg)?);
                let mut explicit: Option<Combinator> = None;
                let mut j = i;
                while j < bytes.len() {
                    match bytes[j] {
                        b'>' | b'+' | b'~' => {
                            if explicit.is_some() {
                                return Err(StreamSelectorError::Invalid(
                                    "double combinator".to_owned(),
                                ));
                            }
                            explicit = Some(match bytes[j] {
                                b'>' => Combinator::Child,
                                b'+' => Combinator::AdjacentSibling,
                                _ => Combinator::GeneralSibling,
                            });
                            j += 1;
                        }
                        b' ' | b'\t' | b'\n' | b'\r' => j += 1,
                        _ => break,
                    }
                }
                if j >= bytes.len() {
                    return Err(StreamSelectorError::Invalid(
                        "trailing combinator".to_owned(),
                    ));
                }
                combinators.push(explicit.unwrap_or(Combinator::Descendant));
                start = j;
                i = j;
            }
            b'\\' => {
                if let Some((_, consumed)) = decode_css_escape(&trimmed[i + 1..]) {
                    i += 1 + consumed;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    let tail = trimmed[start..].trim();
    if tail.is_empty() {
        return Err(StreamSelectorError::Invalid(
            "empty selector tail".to_owned(),
        ));
    }
    compounds.push(parse_compound(tail)?);
    Ok(StreamBranch {
        compounds,
        combinators,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        AnPlusB, AttrOp, Combinator, CompiledStreamSelector, StreamPseudo, StreamSelectorError,
    };

    #[test]
    fn error_display_and_as_str_cover_invalid_and_unsupported() {
        let inv = StreamSelectorError::Invalid("bad".to_owned());
        assert_eq!(inv.as_str(), "bad");
        assert!(inv.to_string().contains("invalid streaming selector: bad"));

        let unsup = StreamSelectorError::Unsupported(":has()");
        assert_eq!(unsup.as_str(), ":has()");
        assert!(unsup
            .to_string()
            .contains("unsupported lookahead selector in streaming mode: :has()"));
    }

    #[test]
    fn an_plus_b_matches_positive_negative_zero_and_overflow() {
        assert!(AnPlusB { a: 0, b: 3 }.matches(3));
        assert!(!AnPlusB { a: 0, b: 3 }.matches(2));
        assert!(AnPlusB { a: 2, b: 1 }.matches(1));
        assert!(AnPlusB { a: 2, b: 1 }.matches(5));
        assert!(!AnPlusB { a: 2, b: 1 }.matches(4));
        assert!(AnPlusB { a: -1, b: 3 }.matches(1));
        assert!(AnPlusB { a: -1, b: 3 }.matches(3));
        assert!(!AnPlusB { a: -1, b: 3 }.matches(4));
        assert!(!AnPlusB { a: 2, b: 0 }.matches(usize::MAX));
    }

    #[test]
    fn compiler_parses_escapes_attributes_pseudos_combinators_and_flags() {
        let sel = CompiledStreamSelector::compile(
            r#"div#a#a#b.c1.\31 2[data-x~="v\61 l" i][data-y|="en" s][data-p^='a\"b'][data-s$=foo][data-m*=123][data-q="a\0\110000\D800\41\r\nB"]:root:first-child:first-of-type:nth-child(odd):nth-child(even):nth-child(-n+3):nth-child(+n-1):nth-child(2n):nth-of-type(3):not(.skip):is(span, a) > p + em ~ i"#,
        )
        .expect("complex valid streaming selector");
        assert!(sel.needs_adjacent_sibling);
        assert!(sel.needs_general_sibling);
        assert!(sel.needs_type_counts);
        assert!(sel.needs_id);
        assert!(sel.needs_classes);
        assert!(sel.needs_attrs);
        assert!(!sel.nfa_eligible);
        assert_eq!(sel.branches[0].combinators.len(), 3);
        assert_eq!(sel.branches[0].combinators[0], Combinator::Child);
        assert_eq!(sel.branches[0].combinators[1], Combinator::AdjacentSibling);
        assert_eq!(sel.branches[0].combinators[2], Combinator::GeneralSibling);

        let comp = &sel.branches[0].compounds[0];
        assert_eq!(comp.id.as_deref(), Some("a"));
        assert!(comp.attrs.iter().any(|a| a.name == "id" && a.value == "b"));
        assert!(comp
            .attrs
            .iter()
            .any(|a| a.op == AttrOp::Includes && a.case_insensitive && a.value == "val"));
        assert!(comp.attrs.iter().any(|a| a.op == AttrOp::DashMatch));
        assert!(comp.attrs.iter().any(|a| a.op == AttrOp::Prefix));
        assert!(comp.attrs.iter().any(|a| a.op == AttrOp::Suffix));
        assert!(comp.attrs.iter().any(|a| a.op == AttrOp::Substring));
        assert!(comp
            .pseudos
            .iter()
            .any(|p| matches!(p, StreamPseudo::Is(_)) || matches!(p, StreamPseudo::Not(_))));

        // Universal selector, unquoted non-ident attribute value, escaped quotes inside parens, and :where()
        let ok2 =
            CompiledStreamSelector::compile(r#"*[data-a=/foo]:where(div[a="x,y"]), \64 iv > span"#)
                .expect("selector list");
        assert_eq!(ok2.branches.len(), 2);
        assert_eq!(ok2.branches[1].compounds[0].tag.as_deref(), Some("div"));
    }

    #[test]
    fn compiler_rejects_invalid_and_unsupported_selectors() {
        let invalid_cases = [
            "",
            "div,",
            ",div",
            "div,,span",
            "div)",
            "div]",
            "div[a=\"x\"",
            "div:is(.a",
            "div*",
            "#",
            ".",
            "[]",
            "[=1]",
            "[a!1]",
            "[a=]",
            "[a=\"unclosed]",
            "[a=x z]",
            "div:nth-child",
            "div:nth-child(bad)",
            "div:nth-child(2n+bad)",
            "div:nth-child(badn+1)",
            "div:nth-of-type",
            "div:not",
            "div:is",
            "div:unknown-pseudo",
            "[x]div",
            "@bad",
            "> div",
            "div > > span",
            "div >",
            ".a#b!",
            ".a:root!",
            "div[a=\"\\",
            "div:is([a=\"x)",
            "div[a=\"x\\",
            "div[a='x",
            "div:not(span",
            "div > >",
            "div +",
            "div ~",
            "div:nth-child(2n + )",
            "div +   ",
            "div:not([a=\"x\")",
            "div[a=\"x\\\"]",
            "div:is(a\\)",
        ];
        for case in invalid_cases {
            let err = CompiledStreamSelector::compile(case);
            assert!(
                matches!(err, Err(StreamSelectorError::Invalid(_))),
                "expected Invalid for {case:?}, got {err:?}"
            );
        }

        let unsupported_cases = [
            "div::before",
            "div:nth-child(2n of .x)",
            "div:has(p)",
            "div:last-child",
            "div:last-of-type",
            "div:nth-last-child(1)",
            "div:nth-last-of-type(1)",
            "div:only-child",
            "div:only-of-type",
            "div:empty",
        ];
        for case in unsupported_cases {
            let err = CompiledStreamSelector::compile(case);
            assert!(
                matches!(err, Err(StreamSelectorError::Unsupported(_))),
                "expected Unsupported for {case:?}, got {err:?}"
            );
        }

        assert!(CompiledStreamSelector::compile(r#"[a\62="1"]"#).is_ok());
        assert!(CompiledStreamSelector::compile(r#"[a\="1"]"#).is_err());
        assert!(CompiledStreamSelector::compile("[a=\"\\41\r\nx\"]").is_ok());
        assert!(CompiledStreamSelector::compile("[a=\"\\41g\"]").is_ok());
        assert!(CompiledStreamSelector::compile(r#"[a="x\y"]"#).is_ok());
        assert!(CompiledStreamSelector::compile(r#"div[a="x"#).is_err());
        assert!(CompiledStreamSelector::compile(r"div:is(a\)").is_err());
        assert!(CompiledStreamSelector::compile(r#"div[a="x\"#).is_err());
        assert!(CompiledStreamSelector::compile(r"div\").is_ok());
        assert!(CompiledStreamSelector::compile("div, ").is_err());
        assert!(CompiledStreamSelector::compile("div > ").is_err());
        assert!(super::parse_compound("").is_err());
        assert!(super::skip_balanced(r"[a\", 0, b'[', b']').is_err());
        assert!(super::skip_balanced(r#"[a="\"#, 0, b'[', b']').is_err());
        assert_eq!(super::decode_css_escape(""), None);
        assert_eq!(super::decode_css_escape("0"), Some(('\u{FFFD}', 1)));
        assert_eq!(super::decode_css_escape("d800"), Some(('\u{FFFD}', 4)));
        assert!(super::parse_attr(r#"a="unclosed"#).is_err());
        assert!(super::parse_attr(r#"a="x\"#).is_err());
        assert_eq!(super::read_ident(r"a\62 c", 0), 6);
        assert_eq!(super::read_ident(r"a\6f_z", 0), 6);
        assert!(CompiledStreamSelector::compile(r#"[a="\6f_z"]"#).is_ok());
        assert_eq!(super::read_ident(r"a\", 0), 2);
        assert_eq!(super::split_top_level_commas("div\\").unwrap().len(), 1);
        assert!(super::parse_branch("div\\").is_ok());
        assert!(super::parse_branch("div > ").is_err());
    }

    #[test]
    fn cov_w17_compiler_clusters() {
        assert!(super::skip_balanced("((a))", 0, b'(', b')').is_ok());
        assert_eq!(super::decode_css_escape("41g"), Some(('A', 2)));
        assert!(super::parse_branch("div\\").is_ok());
        assert!(super::parse_branch("div > ").is_err());
    }

    #[test]
    fn cov_w19_8_compiler_gaps() {
        assert_eq!(super::decode_css_escape("41z"), Some(('A', 2)));
        assert!(super::parse_branch("div\\").is_ok());
        assert!(super::parse_branch("div + ").is_err());
    }
}
