//! Compile-time CSS4 and streaming selector validation macros (`selector!`,
//! `stream_selector!`, `compiled_selector!`).
//!
//! Zero external proc-macro dependencies (`syn`/`quote` not required): parses
//! string-literal arguments directly from `proc_macro::TokenStream` and emits
//! rustc `compile_error!` diagnostics for malformed selectors at compile time.

use proc_macro::{Delimiter, Spacing, TokenStream, TokenTree};

/// Validate a CSS4 selector string literal at compile time and expand to the
/// validated `&'static str` literal.
///
/// Rejects empty selectors, unbalanced brackets/parentheses/quotes, leading or
/// trailing combinators, consecutive combinators, empty selector list arms,
/// empty `#`/`.`/`:` tokens, and malformed attribute selectors at compile time.
///
/// ```compile_fail
/// const BAD: &str = nwsapi_macros::selector!("div >");
/// ```
/// ```compile_fail
/// const EMPTY: &str = nwsapi_macros::selector!("   ");
/// ```
#[proc_macro]
pub fn selector(input: TokenStream) -> TokenStream {
    run_macro(input, expand_selector_tokens)
}

/// Validate a forward streaming CSS selector at compile time using
/// `nwsapi_stream::CompiledStreamSelector::compile`, expanding to the
/// validated `&'static str` literal.
///
/// ```compile_fail
/// const LOOKAHEAD: &str = nwsapi_macros::stream_selector!("div:has(> span)");
/// ```
#[proc_macro]
pub fn stream_selector(input: TokenStream) -> TokenStream {
    run_macro(input, expand_stream_selector_tokens)
}

/// Validate a CSS4 selector string literal at compile time and expand to a
/// lazily-initialized `&'static ::nwsapi::CompiledSelector` expression (zero
/// re-parsing on repeated calls).
#[proc_macro]
pub fn compiled_selector(input: TokenStream) -> TokenStream {
    run_macro(input, expand_compiled_selector_tokens)
}

fn run_macro(input: TokenStream, expand: fn(&[Option<String>]) -> String) -> TokenStream {
    let reprs: Vec<Option<String>> = input.into_iter().flat_map(flatten_tt).collect();
    expand(&reprs).parse().expect("valid proc-macro expansion")
}

fn flatten_tt(tt: TokenTree) -> Vec<Option<String>> {
    match tt {
        TokenTree::Group(g) if g.delimiter() == Delimiter::None => {
            g.stream().into_iter().flat_map(flatten_tt).collect()
        }
        TokenTree::Literal(l) => vec![Some(l.to_string())],
        _ => vec![None],
    }
}

fn quote_rust_string(s: &str) -> String {
    format!("{s:?}")
}

fn format_compile_error(msg: &str) -> String {
    let lit = quote_rust_string(msg);
    format!("compile_error!({lit})")
}

fn extract_single_string_from_reprs(reprs: &[Option<String>]) -> Result<String, &'static str> {
    if reprs.is_empty() {
        return Err("expected a CSS selector string literal");
    }
    if reprs.len() > 1 {
        return Err("expected a single CSS selector string literal");
    }
    let Some(repr) = &reprs[0] else {
        return Err("expected a CSS selector string literal");
    };
    parse_rust_string_literal(repr)
}

fn expand_selector_tokens(reprs: &[Option<String>]) -> String {
    let raw = match extract_single_string_from_reprs(reprs) {
        Ok(s) => s,
        Err(msg) => return format_compile_error(msg),
    };
    if let Err(err) = validate_css4_selector(&raw) {
        return format_compile_error(&err);
    }
    quote_rust_string(&raw)
}

fn expand_stream_selector_tokens(reprs: &[Option<String>]) -> String {
    let raw = match extract_single_string_from_reprs(reprs) {
        Ok(s) => s,
        Err(msg) => return format_compile_error(msg),
    };
    if let Err(err) = nwsapi_stream::CompiledStreamSelector::compile(&raw) {
        return format_compile_error(err.as_str());
    }
    quote_rust_string(&raw)
}

fn expand_compiled_selector_tokens(reprs: &[Option<String>]) -> String {
    let raw = match extract_single_string_from_reprs(reprs) {
        Ok(s) => s,
        Err(msg) => return format_compile_error(msg),
    };
    if let Err(err) = validate_css4_selector(&raw) {
        return format_compile_error(&err);
    }
    let lit = quote_rust_string(&raw);
    format!(
        "{{ ::std::thread_local! {{ static __NWSAPI_SEL: ::std::cell::OnceCell<::nwsapi::CompiledSelector> = \
         const {{ ::std::cell::OnceCell::new() }}; }} \
         __NWSAPI_SEL.with(|cell| cell.get_or_init(|| ::nwsapi::CompiledSelector::parse({lit}) \
         .expect(\"validated by compiled_selector!\")).clone()) }}"
    )
}

fn parse_rust_string_literal(repr: &str) -> Result<String, &'static str> {
    if let Some(rest) = repr.strip_prefix('r') {
        let hashes = rest.bytes().take_while(|&b| b == b'#').count();
        let after_hashes = &rest[hashes..];
        if !after_hashes.starts_with('"') || after_hashes.len() < 2 + hashes {
            return Err("invalid raw string literal");
        }
        let inner_end = after_hashes.len() - 1 - hashes;
        if &after_hashes[inner_end..=inner_end] != "\""
            || !after_hashes[inner_end + 1..].bytes().all(|b| b == b'#')
        {
            return Err("invalid raw string literal");
        }
        return Ok(after_hashes[1..inner_end].to_owned());
    }
    if !repr.starts_with('"') || !repr.ends_with('"') || repr.len() < 2 {
        return Err("expected a CSS selector string literal");
    }
    let inner = &repr[1..repr.len() - 1];
    let bytes = inner.as_bytes();
    let mut out = String::with_capacity(inner.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            let ch = inner[i..].chars().next().ok_or("invalid UTF-8 literal")?;
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        i += 1;
        if i >= bytes.len() {
            return Err("unterminated escape in string literal");
        }
        match bytes[i] {
            b'\\' => {
                out.push('\\');
                i += 1;
            }
            b'"' => {
                out.push('"');
                i += 1;
            }
            b'\'' => {
                out.push('\'');
                i += 1;
            }
            b'n' => {
                out.push('\n');
                i += 1;
            }
            b'r' => {
                out.push('\r');
                i += 1;
            }
            b't' => {
                out.push('\t');
                i += 1;
            }
            b'0' => {
                out.push('\0');
                i += 1;
            }
            b'x' if i + 2 < bytes.len() => {
                let hex = &inner[i + 1..i + 3];
                let val = u8::from_str_radix(hex, 16).map_err(|_| "invalid \\x escape")?;
                out.push(char::from(val));
                i += 3;
            }
            b'u' if i + 1 < bytes.len() && bytes[i + 1] == b'{' => {
                let close = inner[i + 2..]
                    .find('}')
                    .ok_or("unterminated \\u{} escape")?;
                let hex = &inner[i + 2..i + 2 + close];
                let code = u32::from_str_radix(hex, 16).map_err(|_| "invalid \\u{} escape")?;
                let ch = char::from_u32(code).ok_or("invalid Unicode scalar in \\u{}")?;
                out.push(ch);
                i += 2 + close + 1;
            }
            _ => return Err("unsupported escape sequence in selector literal"),
        }
    }
    let _ = Spacing::Alone;
    Ok(out)
}

fn skip_escape(s: &str, backslash_idx: usize) -> Result<usize, String> {
    let rest = &s[backslash_idx + 1..];
    let Some(ch) = rest.chars().next() else {
        return Err("dangling trailing backslash in selector".to_owned());
    };
    Ok(backslash_idx + 1 + ch.len_utf8())
}

fn validate_css4_selector(input: &str) -> Result<(), String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("selector must not be empty".to_owned());
    }
    let bytes = trimmed.as_bytes();
    let mut depth_paren = 0u32;
    let mut depth_bracket = 0u32;
    let mut quote = 0u8;
    let mut arm_start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                i = skip_escape(trimmed, i)?;
                continue;
            }
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'\\' {
            i = skip_escape(trimmed, i)?;
            continue;
        }
        match b {
            b'"' | b'\'' => quote = b,
            b'(' => depth_paren += 1,
            b')' => {
                if depth_paren == 0 {
                    return Err("unmatched ')' in selector".to_owned());
                }
                depth_paren -= 1;
            }
            b'[' => depth_bracket += 1,
            b']' => {
                if depth_bracket == 0 {
                    return Err("unmatched ']' in selector".to_owned());
                }
                depth_bracket -= 1;
            }
            b',' if depth_paren == 0 && depth_bracket == 0 => {
                validate_complex(&trimmed[arm_start..i])?;
                arm_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }

    if quote != 0 {
        return Err("unclosed string literal in selector".to_owned());
    }
    if depth_paren != 0 {
        return Err("unclosed '(' in selector".to_owned());
    }
    if depth_bracket != 0 {
        return Err("unclosed '[' in selector".to_owned());
    }
    validate_complex(&trimmed[arm_start..])
}

fn validate_complex(arm: &str) -> Result<(), String> {
    let s = arm.trim();
    if s.is_empty() {
        return Err("empty selector in comma-separated list".to_owned());
    }
    let bytes = s.as_bytes();
    if matches!(bytes[0], b'>' | b'+' | b'~') {
        return Err("leading combinator is not valid in a non-relative selector".to_owned());
    }
    if matches!(bytes[bytes.len() - 1], b'>' | b'+' | b'~') {
        return Err("dangling trailing combinator in selector".to_owned());
    }
    let mut i = 0usize;
    let mut expect_compound = true;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if matches!(bytes[i], b'>' | b'+' | b'~') {
            if expect_compound {
                return Err("consecutive combinators in selector".to_owned());
            }
            i += 1;
            expect_compound = true;
            continue;
        }
        let comp_start = i;
        let mut depth_paren = 0u32;
        let mut depth_bracket = 0u32;
        let mut quote = 0u8;
        while i < bytes.len() {
            let b = bytes[i];
            if quote != 0 {
                if b == b'\\' {
                    i = skip_escape(s, i)?;
                    continue;
                }
                if b == quote {
                    quote = 0;
                }
                i += 1;
                continue;
            }
            if b == b'\\' {
                i = skip_escape(s, i)?;
                continue;
            }
            if b == b'"' || b == b'\'' {
                quote = b;
                i += 1;
                continue;
            }
            if b == b'(' {
                depth_paren += 1;
            } else if b == b')' {
                depth_paren = depth_paren.saturating_sub(1);
            } else if b == b'[' {
                depth_bracket += 1;
            } else if b == b']' {
                depth_bracket = depth_bracket.saturating_sub(1);
            } else if depth_paren == 0
                && depth_bracket == 0
                && (b.is_ascii_whitespace() || matches!(b, b'>' | b'+' | b'~'))
            {
                break;
            }
            i += 1;
        }
        validate_compound(&s[comp_start..i])?;
        expect_compound = false;
    }
    if expect_compound {
        return Err("expected compound selector after combinator".to_owned());
    }
    Ok(())
}

fn validate_compound(comp: &str) -> Result<(), String> {
    let bytes = comp.as_bytes();
    if bytes.is_empty() {
        return Err("empty compound selector".to_owned());
    }
    let mut i = 0usize;
    let mut saw_part = false;
    while i < bytes.len() {
        match bytes[i] {
            b'#' | b'.' => {
                let kind = if bytes[i] == b'#' { "id" } else { "class" };
                i += 1;
                let start = i;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i = skip_escape(comp, i)?;
                        continue;
                    }
                    if bytes[i].is_ascii_alphanumeric()
                        || bytes[i] == b'-'
                        || bytes[i] == b'_'
                        || bytes[i] >= 128
                    {
                        i += 1;
                    } else {
                        break;
                    }
                }
                if i == start {
                    return Err(format!("empty {kind} selector"));
                }
                saw_part = true;
            }
            b'[' => {
                let start = i + 1;
                let mut quote = 0u8;
                i += 1;
                while i < bytes.len() {
                    if quote != 0 {
                        if bytes[i] == b'\\' {
                            i = skip_escape(comp, i)?;
                            continue;
                        }
                        if bytes[i] == quote {
                            quote = 0;
                        }
                    } else if bytes[i] == b'"' || bytes[i] == b'\'' {
                        quote = bytes[i];
                    } else if bytes[i] == b']' {
                        break;
                    }
                    i += 1;
                }
                if i >= bytes.len() || bytes[i] != b']' {
                    return Err("unclosed attribute selector".to_owned());
                }
                let attr_inner = comp[start..i].trim();
                if attr_inner.is_empty() {
                    return Err("empty attribute selector '[]'".to_owned());
                }
                if attr_inner.starts_with('=')
                    || attr_inner.starts_with("~=")
                    || attr_inner.starts_with("^=")
                    || attr_inner.starts_with("$=")
                    || attr_inner.starts_with("*=")
                    || attr_inner.ends_with('=')
                {
                    return Err("malformed attribute selector".to_owned());
                }
                i += 1;
                saw_part = true;
            }
            b':' => {
                i += 1;
                if i < bytes.len() && bytes[i] == b':' {
                    i += 1;
                }
                let start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_')
                {
                    i += 1;
                }
                if i == start {
                    return Err("empty pseudo-class or pseudo-element name".to_owned());
                }
                let pseudo_name = &comp[start..i];
                if i < bytes.len() && bytes[i] == b'(' {
                    let arg_start = i + 1;
                    let mut depth = 1u32;
                    let mut quote = 0u8;
                    i += 1;
                    while i < bytes.len() && depth > 0 {
                        let b = bytes[i];
                        if quote != 0 {
                            if b == b'\\' {
                                i = skip_escape(comp, i)?;
                                continue;
                            }
                            if b == quote {
                                quote = 0;
                            }
                        } else if b == b'"' || b == b'\'' {
                            quote = b;
                        } else if b == b'(' {
                            depth += 1;
                        } else if b == b')' {
                            depth -= 1;
                        }
                        i += 1;
                    }
                    if depth != 0 {
                        return Err("unclosed functional pseudo-class".to_owned());
                    }
                    let arg_inner = comp[arg_start..i - 1].trim();
                    if arg_inner.is_empty()
                        && matches!(
                            pseudo_name.to_ascii_lowercase().as_str(),
                            "is" | "where"
                                | "not"
                                | "has"
                                | "nth-child"
                                | "nth-last-child"
                                | "nth-of-type"
                                | "nth-last-of-type"
                                | "lang"
                                | "dir"
                        )
                    {
                        return Err(format!(":{pseudo_name}() requires a non-empty argument"));
                    }
                }
                saw_part = true;
            }
            b'*' => {
                if saw_part {
                    return Err("unexpected '*' in compound selector".to_owned());
                }
                i += 1;
                if i < bytes.len() && bytes[i] == b'|' {
                    i += 1;
                    if i < bytes.len() && bytes[i] == b'*' {
                        i += 1;
                    } else if i < bytes.len()
                        && (bytes[i] == b'\\'
                            || bytes[i].is_ascii_alphabetic()
                            || bytes[i] == b'_'
                            || bytes[i] == b'-'
                            || bytes[i] >= 128)
                    {
                        while i < bytes.len() {
                            if bytes[i] == b'\\' {
                                i = skip_escape(comp, i)?;
                                continue;
                            }
                            if bytes[i].is_ascii_alphanumeric()
                                || bytes[i] == b'-'
                                || bytes[i] == b'_'
                                || bytes[i] >= 128
                            {
                                i += 1;
                            } else {
                                break;
                            }
                        }
                    } else {
                        return Err("expected type or '*' after namespace '|'".to_owned());
                    }
                }
                saw_part = true;
            }
            b'|' => {
                if saw_part {
                    return Err("unexpected '|' in compound selector".to_owned());
                }
                i += 1;
                if i < bytes.len() && bytes[i] == b'*' {
                    i += 1;
                } else if i < bytes.len()
                    && (bytes[i] == b'\\'
                        || bytes[i].is_ascii_alphabetic()
                        || bytes[i] == b'_'
                        || bytes[i] == b'-'
                        || bytes[i] >= 128)
                {
                    while i < bytes.len() {
                        if bytes[i] == b'\\' {
                            i = skip_escape(comp, i)?;
                            continue;
                        }
                        if bytes[i].is_ascii_alphanumeric()
                            || bytes[i] == b'-'
                            || bytes[i] == b'_'
                            || bytes[i] >= 128
                        {
                            i += 1;
                        } else {
                            break;
                        }
                    }
                } else {
                    return Err("expected type or '*' after '|'".to_owned());
                }
                saw_part = true;
            }
            b if b == b'\\' || b.is_ascii_alphabetic() || b == b'_' || b == b'-' || b >= 128 => {
                if saw_part {
                    return Err("type selector must appear first in compound".to_owned());
                }
                let mut saw_pipe = false;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i = skip_escape(comp, i)?;
                        continue;
                    }
                    if bytes[i] == b'|' {
                        if saw_pipe {
                            return Err("duplicate namespace '|' in type selector".to_owned());
                        }
                        saw_pipe = true;
                        i += 1;
                        if i < bytes.len() && bytes[i] == b'*' {
                            i += 1;
                            break;
                        }
                        if i >= bytes.len()
                            || !(bytes[i] == b'\\'
                                || bytes[i].is_ascii_alphabetic()
                                || bytes[i] == b'_'
                                || bytes[i] == b'-'
                                || bytes[i] >= 128)
                        {
                            return Err("expected type or '*' after namespace '|'".to_owned());
                        }
                        continue;
                    }
                    if bytes[i].is_ascii_alphanumeric()
                        || bytes[i] == b'-'
                        || bytes[i] == b'_'
                        || bytes[i] >= 128
                    {
                        i += 1;
                    } else {
                        break;
                    }
                }
                saw_part = true;
            }
            other => {
                return Err(format!(
                    "unexpected character '{}' in compound selector",
                    char::from(other)
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        expand_compiled_selector_tokens, expand_selector_tokens, expand_stream_selector_tokens,
        extract_single_string_from_reprs, format_compile_error, parse_rust_string_literal,
        skip_escape, validate_complex, validate_compound, validate_css4_selector,
    };

    #[test]
    fn expand_helpers_handle_valid_and_invalid_token_inputs() {
        assert_eq!(
            extract_single_string_from_reprs(&[]),
            Err("expected a CSS selector string literal")
        );
        assert_eq!(
            extract_single_string_from_reprs(&[None]),
            Err("expected a CSS selector string literal")
        );
        assert_eq!(
            extract_single_string_from_reprs(&[Some("\"div\"".into()), Some("\"p\"".into())]),
            Err("expected a single CSS selector string literal")
        );
        assert_eq!(
            format_compile_error("bad"),
            "compile_error!(\"bad\")".to_owned()
        );

        assert_eq!(
            expand_selector_tokens(&[Some("\"div > p\"".into())]),
            "\"div > p\""
        );
        assert!(expand_selector_tokens(&[]).starts_with("compile_error!"));
        assert!(expand_selector_tokens(&[Some("\"div >\"".into())]).starts_with("compile_error!"));

        assert_eq!(
            expand_stream_selector_tokens(&[Some("\"div > p\"".into())]),
            "\"div > p\""
        );
        assert!(expand_stream_selector_tokens(&[]).starts_with("compile_error!"));
        assert!(
            expand_stream_selector_tokens(&[Some("\"div:has(> span)\"".into())])
                .starts_with("compile_error!")
        );

        let compiled = expand_compiled_selector_tokens(&[Some("\"div.card\"".into())]);
        assert!(compiled.contains("__NWSAPI_SEL"));
        assert!(compiled.contains("CompiledSelector::parse(\"div.card\")"));
        assert!(expand_compiled_selector_tokens(&[]).starts_with("compile_error!"));
        assert!(expand_compiled_selector_tokens(&[Some("\"div >\"".into())])
            .starts_with("compile_error!"));
    }

    #[test]
    fn parse_rust_string_literal_handles_raw_escaped_and_invalid_literals() {
        assert_eq!(
            parse_rust_string_literal(r##"r#"div > span"#"##),
            Ok("div > span".to_owned())
        );
        assert_eq!(parse_rust_string_literal(r#"r"a.b""#), Ok("a.b".to_owned()));
        assert!(parse_rust_string_literal("r#").is_err());
        assert!(parse_rust_string_literal("r#\"abc\"").is_err());
        assert!(parse_rust_string_literal("123").is_err());
        assert_eq!(
            parse_rust_string_literal(r#""\\ \" \' \n \r \t \0 \x41 \u{1F600} café""#),
            Ok("\\ \" ' \n \r \t \0 A \u{1F600} café".to_owned())
        );
        assert!(parse_rust_string_literal("\"abc\\\"").is_err());
        assert!(parse_rust_string_literal(r#""\xZZ""#).is_err());
        assert!(parse_rust_string_literal(r#""\u{123""#).is_err());
        assert!(parse_rust_string_literal(r#""\u{ZZZZ}""#).is_err());
        assert!(parse_rust_string_literal(r#""\u{D800}""#).is_err());
        assert!(parse_rust_string_literal(r#""\q""#).is_err());
    }

    #[test]
    fn skip_escape_handles_valid_and_dangling_backslashes() {
        assert_eq!(skip_escape(r"\a", 0), Ok(2));
        assert_eq!(skip_escape(r"\é", 0), Ok(3));
        assert!(skip_escape(r"\", 0).is_err());
    }

    #[test]
    fn validate_css4_selector_accepts_valid_complex_and_namespaced_selectors() {
        for valid in [
            "div",
            "div > p + span ~ a",
            r#"div[data-x="a\"b,c"] > span.c\.1#id\:2"#,
            r"a[href='x\'y'], b:is(.foo, .bar):not(:hover)::before",
            "*|div, *|*, |div, |*, svg|path, svg|*, *",
            r"*|\div, |\div, \div, ns|\tag",
            "div:nth-child(2n+1):lang(en):dir(ltr):has(> span)",
            "div:custom(a(b)'c\\'d')",
            "div[a=\"x\"][b='y']",
            "div[a=1] > p",
            "div[a=1]+p~span",
        ] {
            assert!(
                validate_css4_selector(valid).is_ok(),
                "expected valid selector: {valid}"
            );
        }
    }

    #[test]
    fn validate_css4_selector_rejects_malformed_inputs() {
        for invalid in [
            "",
            "   ",
            "div\\",
            r#"div[a="x\"#,
            r#"div[a="x"#,
            "div)",
            "div]",
            "div(",
            "div[",
            "div, ",
            ", div",
            "> div",
            "div >",
            "div > > p",
            "div + ~ p",
            "#",
            ".",
            "div.",
            "div#",
            "div[]",
            "div[=a]",
            "div[~=a]",
            "div[^=a]",
            "div[$=a]",
            "div[*=a]",
            "div[a=]",
            "div:",
            "div::",
            "div:is()",
            "div:where( )",
            "div:not()",
            "div:has()",
            "div:nth-child()",
            "div:lang()",
            "div:dir()",
            "div*",
            "*|1",
            "div|",
            "|1",
            ".a div",
            ".a*",
            "a|b|c",
            "div@bad",
        ] {
            if invalid == ".a div" {
                assert!(validate_compound(invalid).is_err(), "compound: {invalid}");
            } else {
                assert!(
                    validate_css4_selector(invalid).is_err(),
                    "expected invalid selector: {invalid}"
                );
            }
        }
        assert!(validate_compound("").is_err());
        assert!(validate_compound("div[a=1").is_err());
        assert!(validate_compound("div:is(a").is_err());
        assert!(validate_compound(r"div#\").is_err());
        assert!(validate_compound(r#"div[a="\"#).is_err());
        assert!(validate_compound(r#"div:is("\"#).is_err());
        assert!(validate_compound(r"*|a\").is_err());
        assert!(validate_compound(r"|a\").is_err());
        assert!(validate_compound(r"a\").is_err());
        assert!(validate_complex(r#"div[a="\"#).is_err());
        assert!(validate_complex(r"div\").is_err());
        assert!(validate_complex("div > ").is_err());
        assert!(validate_complex("div >").is_err());
        assert!(validate_complex("").is_err());
        assert!(validate_complex("div   ").is_ok());
        assert!(validate_compound("ns|_tag").is_ok());
        assert!(validate_compound("ns|-tag").is_ok());
        assert!(validate_compound("ns|étag").is_ok());
        assert!(validate_compound("ns|1").is_err());
        assert!(validate_compound("*|a_b-1\u{e9}.c").is_ok());
        assert!(validate_compound("|a_b-1\u{e9}.c").is_ok());
        assert!(validate_compound("a_b-1\u{e9}.c").is_ok());
        assert!(validate_compound(".a|b").is_err());
        assert!(validate_compound("[a]div").is_err());
    }
}
