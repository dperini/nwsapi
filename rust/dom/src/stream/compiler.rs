//! Compiler for forward-matchable CSS4 selectors used by [`super::StreamingMatcher`]
//! and [`super::StreamingRewriter`].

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

impl fmt::Display for StreamSelectorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(msg) => write!(f, "invalid streaming selector: {msg}"),
            Self::Unsupported(feat) => {
                write!(
                    f,
                    "unsupported lookahead selector in streaming mode: {feat}"
                )
            }
        }
    }
}

impl std::error::Error for StreamSelectorError {}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Combinator {
    Descendant,
    Child,
    AdjacentSibling,
    GeneralSibling,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AttrOp {
    Exists,
    Equals,
    Includes,
    DashMatch,
    Prefix,
    Suffix,
    Substring,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct AttrMatcher {
    pub name: String,
    pub op: AttrOp,
    pub value: String,
    pub case_insensitive: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct AnPlusB {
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
pub(crate) enum StreamPseudo {
    Root,
    FirstChild,
    FirstOfType,
    NthChild(AnPlusB),
    NthOfType(AnPlusB),
    Not(Vec<StreamBranch>),
    Is(Vec<StreamBranch>),
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct StreamCompound {
    pub tag: Option<String>,
    pub id: Option<String>,
    pub classes: Vec<String>,
    pub attrs: Vec<AttrMatcher>,
    pub pseudos: Vec<StreamPseudo>,
}

/// One complex selector branch stored left-to-right as compounds joined by
/// combinators (`combinators.len() + 1 == compounds.len()`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StreamBranch {
    pub compounds: Vec<StreamCompound>,
    pub combinators: Vec<Combinator>,
}

/// A compiled streaming selector list (comma-separated branches).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompiledStreamSelector {
    pub(crate) branches: Vec<StreamBranch>,
    pub(crate) needs_adjacent_sibling: bool,
    pub(crate) needs_general_sibling: bool,
    pub(crate) needs_type_counts: bool,
    pub(crate) needs_id: bool,
    pub(crate) needs_classes: bool,
    pub(crate) needs_attrs: bool,
    pub(crate) nfa_eligible: bool,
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
                i += 2;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        match b {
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
    bytes: &[u8],
    open_idx: usize,
    open: u8,
    close: u8,
) -> Result<usize, StreamSelectorError> {
    let mut depth = 0u32;
    let mut quote = 0u8;
    let mut i = open_idx;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                i += 2;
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

fn read_ident(input: &str, start: usize) -> usize {
    let bytes = input.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b >= 128 {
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
                .map_err(|_| StreamSelectorError::Invalid(format!("bad An+B: {raw}")))?,
        };
        let b_str = &s[n_pos + 1..];
        let b = if b_str.is_empty() {
            0
        } else {
            b_str
                .parse::<i32>()
                .map_err(|_| StreamSelectorError::Invalid(format!("bad An+B: {raw}")))?
        };
        return Ok(AnPlusB { a, b });
    }
    let b = s
        .parse::<i32>()
        .map_err(|_| StreamSelectorError::Invalid(format!("bad An+B: {raw}")))?;
    Ok(AnPlusB { a: 0, b })
}

fn parse_attr(inner: &str) -> Result<AttrMatcher, StreamSelectorError> {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return Err(StreamSelectorError::Invalid(
            "empty attribute selector".to_owned(),
        ));
    }
    let name_end = read_ident(trimmed, 0);
    if name_end == 0 {
        return Err(StreamSelectorError::Invalid(format!(
            "invalid attribute name in [{inner}]"
        )));
    }
    let name = trimmed[..name_end].to_ascii_lowercase();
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
        return Err(StreamSelectorError::Invalid(format!(
            "invalid attribute operator in [{inner}]"
        )));
    };
    let val_part = after_op.trim();
    let (value, trailing) = if val_part.starts_with('"') || val_part.starts_with('\'') {
        let q = val_part.as_bytes()[0];
        let mut out = String::new();
        let bytes = val_part.as_bytes();
        let mut i = 1usize;
        let mut closed = false;
        while i < bytes.len() {
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                out.push(bytes[i + 1] as char);
                i += 2;
                continue;
            }
            if bytes[i] == q {
                i += 1;
                closed = true;
                break;
            }
            out.push(bytes[i] as char);
            i += 1;
        }
        if !closed {
            return Err(StreamSelectorError::Invalid(
                "unclosed attribute value string".to_owned(),
            ));
        }
        (out, val_part[i..].trim())
    } else {
        let end = val_part
            .find(|c: char| c.is_ascii_whitespace())
            .unwrap_or(val_part.len());
        (val_part[..end].to_owned(), val_part[end..].trim())
    };
    let case_insensitive = trailing.eq_ignore_ascii_case("i");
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
                saw_part = true;
                i += 1;
            }
            b'#' => {
                let end = read_ident(input, i + 1);
                if end == i + 1 {
                    return Err(StreamSelectorError::Invalid(format!("empty id in {input}")));
                }
                comp.id = Some(input[i + 1..end].to_owned());
                saw_part = true;
                i = end;
            }
            b'.' => {
                let end = read_ident(input, i + 1);
                if end == i + 1 {
                    return Err(StreamSelectorError::Invalid(format!(
                        "empty class in {input}"
                    )));
                }
                comp.classes.push(input[i + 1..end].to_owned());
                saw_part = true;
                i = end;
            }
            b'[' => {
                let close = skip_balanced(bytes, i, b'[', b']')?;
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
                    let close = skip_balanced(bytes, next, b'(', b')')?;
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
                            StreamSelectorError::Invalid(format!(":{name}() requires argument"))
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
                        return Err(StreamSelectorError::Invalid(format!(
                            "unknown pseudo :{name}"
                        )))
                    }
                };
                comp.pseudos.push(pseudo);
                saw_part = true;
                i = next;
            }
            _ => {
                let end = read_ident(input, i);
                if end == i {
                    return Err(StreamSelectorError::Invalid(format!(
                        "unexpected token in {input}"
                    )));
                }
                comp.tag = Some(input[i..end].to_ascii_lowercase());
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
                i += 2;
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
                    return Err(StreamSelectorError::Invalid(format!(
                        "unexpected combinator in {branch}"
                    )));
                }
                compounds.push(parse_compound(seg)?);
                let mut explicit: Option<Combinator> = None;
                let mut j = i;
                while j < bytes.len() {
                    match bytes[j] {
                        b'>' | b'+' | b'~' => {
                            if explicit.is_some() {
                                return Err(StreamSelectorError::Invalid(format!(
                                    "double combinator in {branch}"
                                )));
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
                    return Err(StreamSelectorError::Invalid(format!(
                        "trailing combinator in {branch}"
                    )));
                }
                combinators.push(explicit.unwrap_or(Combinator::Descendant));
                start = j;
                i = j;
            }
            _ => i += 1,
        }
    }
    let tail = trimmed[start..].trim();
    if tail.is_empty() {
        return Err(StreamSelectorError::Invalid(format!(
            "empty tail in {branch}"
        )));
    }
    compounds.push(parse_compound(tail)?);
    Ok(StreamBranch {
        compounds,
        combinators,
    })
}
