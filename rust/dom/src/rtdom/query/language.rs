#[cfg(feature = "full-dom")]
use super::{Handle, Tree};

#[derive(Clone, Debug)]
pub(super) enum LanguageRange {
    Unknown,
    Subtags(Vec<String>),
}

/// Skip CSS whitespace and `/* ... */` comments.
pub(super) fn skip_css_ws_and_comments(bytes: &[u8], mut i: usize) -> usize {
    let len = bytes.len();
    loop {
        while i < len && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | b'\x0c') {
            i += 1;
        }
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            if i + 1 < len {
                i += 2;
            } else {
                i = len;
            }
        } else {
            return i;
        }
    }
}

fn is_css_newline(b: u8) -> bool {
    matches!(b, b'\n' | b'\r' | b'\x0c')
}

fn is_css_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
}

fn is_css_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b >= 0x80
}

/// Consume a CSS escape after the leading `\` at `i` (pointing just past `\`).
fn consume_css_escape(source: &str, mut i: usize) -> (char, usize) {
    let bytes = source.as_bytes();
    let len = bytes.len();
    if i >= len {
        return ('\u{FFFD}', i);
    }
    if bytes[i].is_ascii_hexdigit() {
        let mut val: u32 = 0;
        let mut digits = 0usize;
        while i < len && digits < 6 && bytes[i].is_ascii_hexdigit() {
            let d = match bytes[i] {
                b'0'..=b'9' => u32::from(bytes[i] - b'0'),
                b'a'..=b'f' => u32::from(bytes[i] - b'a' + 10),
                b'A'..=b'F' => u32::from(bytes[i] - b'A' + 10),
                _ => break,
            };
            val = (val << 4) | d;
            i += 1;
            digits += 1;
        }
        // Optional single CSS whitespace terminates a hex escape (`\r\n` counts as one).
        if i < len {
            if bytes[i] == b'\r' && i + 1 < len && bytes[i + 1] == b'\n' {
                i += 2;
            } else if matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | b'\x0c') {
                i += 1;
            }
        }
        let ch = if val == 0
            || (nwsapi_has::engine_constants::UTF16_SURROGATE_START
                ..=nwsapi_has::engine_constants::UTF16_SURROGATE_END)
                .contains(&val)
            || val > nwsapi_has::engine_constants::UNICODE_MAX_CODEPOINT
        {
            '\u{FFFD}'
        } else {
            char::from_u32(val).unwrap_or('\u{FFFD}')
        };
        return (ch, i);
    }
    let ch = source[i..].chars().next().unwrap_or('\u{FFFD}');
    (ch, i + ch.len_utf8())
}

fn starts_css_escape(bytes: &[u8], i: usize) -> bool {
    i < bytes.len() && bytes[i] == b'\\' && (i + 1 >= bytes.len() || !is_css_newline(bytes[i + 1]))
}

/// Parse a CSS `<ident-token>` at `i`, returning `(decoded_ident, next_byte_offset)`.
pub(super) fn parse_css_ident(source: &str, mut i: usize) -> Option<(String, usize)> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    if i >= len {
        return None;
    }
    let valid_start = if bytes[i] == b'-' {
        if i + 1 >= len {
            false
        } else if bytes[i + 1] == b'-' || is_css_ident_start(bytes[i + 1]) {
            true
        } else {
            starts_css_escape(bytes, i + 1)
        }
    } else if is_css_ident_start(bytes[i]) {
        true
    } else {
        starts_css_escape(bytes, i)
    };
    if !valid_start {
        return None;
    }
    let mut out = String::new();
    while i < len {
        let b = bytes[i];
        if b == b'\\' {
            if i + 1 < len && is_css_newline(bytes[i + 1]) {
                break;
            }
            let (ch, next) = consume_css_escape(source, i + 1);
            out.push(ch);
            i = next;
        } else if is_css_ident_char(b) {
            let ch = source[i..].chars().next()?;
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    Some((out, i))
}

/// Parse a CSS `<string-token>` (`"..."` or `'...'`) at `i`.
fn parse_css_string(source: &str, mut i: usize) -> Option<(String, usize)> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    if i >= len || (bytes[i] != b'"' && bytes[i] != b'\'') {
        return None;
    }
    let quote = bytes[i];
    i += 1;
    let mut out = String::new();
    while i < len {
        let b = bytes[i];
        if b == quote {
            return Some((out, i + 1));
        }
        if is_css_newline(b) {
            return None;
        }
        if b == b'\\' {
            if i + 1 >= len {
                // Unescaped trailing backslash at EOF is ignored in CSS string tokens.
                return Some((out, len));
            }
            if bytes[i + 1] == b'\r' && i + 2 < len && bytes[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if is_css_newline(bytes[i + 1]) {
                i += 2;
                continue;
            }
            let (ch, next) = consume_css_escape(source, i + 1);
            out.push(ch);
            i = next;
        } else {
            let ch = source[i..].chars().next()?;
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    Some((out, len))
}

pub(super) fn parse(source: &str) -> Option<Vec<LanguageRange>> {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut i = skip_css_ws_and_comments(bytes, 0);
    if i >= len {
        return None;
    }
    let mut out = Vec::new();
    loop {
        let (raw, next) = if bytes.get(i).is_some_and(|&b| b == b'"' || b == b'\'') {
            parse_css_string(source, i)?
        } else {
            parse_css_ident(source, i)?
        };
        i = skip_css_ws_and_comments(bytes, next);
        if i < len && bytes[i] != b',' {
            return None;
        }
        let range = raw.to_ascii_lowercase();
        if range.is_empty() {
            out.push(LanguageRange::Unknown);
        } else {
            let valid = range
                .split('-')
                .enumerate()
                .all(|(idx, part)| part == "*" || valid_subtag(part, idx == 0));
            if valid {
                out.push(LanguageRange::Subtags(
                    range.split('-').map(str::to_owned).collect(),
                ));
            }
        }
        if i >= len {
            break;
        }
        debug_assert_eq!(bytes[i], b',');
        i = skip_css_ws_and_comments(bytes, i + 1);
    }
    Some(out)
}

fn valid_subtag(subtag: &str, primary: bool) -> bool {
    (1..=8).contains(&subtag.len())
        && subtag
            .bytes()
            .all(|byte| byte.is_ascii_alphabetic() || (!primary && byte.is_ascii_digit()))
}

#[cfg(feature = "full-dom")]
pub(super) fn matches(tree: &Tree, element: Handle, ranges: &[LanguageRange]) -> bool {
    let mut node = Some(element);
    while let Some(current) = node {
        let lang = tree
            .get_attribute_ns_borrowed(current, Some(nwsapi_has::engine_constants::XML_NS), "lang")
            .or_else(|| {
                matches!(
                    tree.namespace_uri(current),
                    Some(
                        nwsapi_has::engine_constants::HTML_NS
                            | nwsapi_has::engine_constants::SVG_NS
                    )
                )
                .then(|| tree.get_attribute_ns_borrowed(current, None, "lang"))
                .flatten()
            });
        if let Some(lang) = lang {
            return matches_language(lang, ranges);
        }
        node = tree.parent(current).or_else(|| tree.shadow_host(current));
    }
    matches_language("", ranges)
}

pub(super) fn matches_language(lang: &str, ranges: &[LanguageRange]) -> bool {
    if lang.is_empty() {
        return ranges
            .iter()
            .any(|range| matches!(range, LanguageRange::Unknown));
    }
    if !lang
        .split('-')
        .enumerate()
        .all(|(i, part)| valid_subtag(part, i == 0))
    {
        return false;
    }
    ranges.iter().any(|range| match range {
        LanguageRange::Unknown => false,
        LanguageRange::Subtags(wanted) => extended_match(lang, wanted),
    })
}

fn extended_match(lang: &str, wanted: &[String]) -> bool {
    let mut parts = lang.split('-');
    if !parts
        .next()
        .is_some_and(|first| wanted[0] == "*" || first.eq_ignore_ascii_case(&wanted[0]))
    {
        return false;
    }
    for subtag in wanted.iter().skip(1).filter(|part| part.as_str() != "*") {
        loop {
            match parts.next() {
                Some(part) if part.eq_ignore_ascii_case(subtag) => break,
                Some(part) if part.len() > 1 => {}
                _ => return false,
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_match_language_ranges_edge_cases() {
        for raw in [
            "/* comment */ en-US",
            "/* unclosed comment",
            r#""\41\r\n""#,
            "\"\\41\r\n\"",
            "\"\\41g\"",
            "\"a\\\nb\\\r\nc\\\"",
            "\"\\0\"",
            "\"\\110000\"",
            "\"unclosed",
            "-en",
            r"-\65 n",
            "-",
            r"a\41 b",
            "*-US",
            "en, fr-CA",
            "",
            "123",
            "\"\"",
            "\"a\\\"",
            "\"a\\\r\nb\"",
            "\"a\\\nb\"",
            "\"\\\"",
        ] {
            let parsed = parse(raw);
            if let Some(ranges) = parsed {
                let _ = matches_language("en-Latn-US", &ranges);
                let _ = matches_language("", &ranges);
            }
        }
        assert!(!matches_language(
            "",
            &[LanguageRange::Subtags(vec!["en".to_owned()])]
        ));
        assert!(!matches_language("en", &[LanguageRange::Unknown]));
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "../../tests/inline_language.rs"]
mod cov_inline;
