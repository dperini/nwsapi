#![allow(
    clippy::all,
    clippy::pedantic,
    unused_imports,
    unused_variables,
    unused_mut,
    unused_assignments,
    dead_code
)]
use super::*;

#[test]
fn cov_w9_inline_query_cascade_branches() {
    let ext = crate::rtdom::query::SelectorExtensions::default();
    let selectors = [
        "::before:visited",
        ":lang( en)",
        ":lang(en,fr)",
        ":host(div)",
        ":host-context(div)",
        ":is(div):where(span):not(p):-webkit-any(a):nth-child(1 of div):nth-last-child(1 of span)",
        "::slotted(:not(div span))",
        "::slotted(:nth-child(1 of div span))",
    ];
    for sel in selectors {
        let _ = parse_with_extensions(sel, &ext, false);
    }

    // is_rtl on <input type="tel">
    let soa = crate::core::parse_html_soa("<input type=\"tel\">");
    let tree = crate::rtdom::tree::Tree::from_soa(soa, "CSS1Compat");
    if let Ok(compiled) = ext.compile("input:dir(rtl)") {
        let _ = compiled.select(&tree, None);
    }
}

#[test]
fn cov_w11_query_cascade_extra() {
    let ext = crate::rtdom::query::SelectorExtensions::default();
    for sel in [
        ":window-inactive",
        ":target-current",
        ":lang(en fr)",
        ":lang(en, fr)",
        ":host(div span)",
        ":host-context(div span)",
        ":current(div)",
        ":is(div):where(span):not(p):-webkit-any(a)",
        ":nth-child(1 of div):nth-last-child(1 of span)",
    ] {
        let _ = parse_with_extensions(sel, &ext, false);
    }
    let soa =
        crate::core::parse_html_soa("<textarea>hello</textarea><input type=\"text\" dir=\"rtl\">");
    let tree = crate::rtdom::tree::Tree::from_soa(soa, "CSS1Compat");
    if let Ok(compiled) = ext.compile("textarea:dir(rtl), input:dir(rtl)") {
        let _ = compiled.select(&tree, None);
    }
}

#[test]
fn cov_w12_query_cascade_extra() {
    let ext = crate::rtdom::query::SelectorExtensions::default();
    for sel in [
        ":is(div)",
        ":matches(div)",
        ":where(div)",
        ":not(div)",
        ":-webkit-any(div)",
        ":nth-child(1 of div)",
        ":nth-last-child(1 of div)",
        ":not(div span)",
        ":nth-child(1 of div span)",
        ":host(div)",
        ":host-context(div)",
        ":lang(en!)",
    ] {
        let _ = parse_with_extensions(sel, &ext, false);
    }
    for p in [
        Pseudo::Is(Vec::new()),
        Pseudo::Matches(Vec::new()),
        Pseudo::Where(Vec::new()),
        Pseudo::Not(Vec::new()),
        Pseudo::WebkitAny(Vec::new()),
        Pseudo::NthChildOf(1, 0, Vec::new()),
        Pseudo::NthLastChildOf(1, 0, Vec::new()),
    ] {
        let _ = selector_list(&p);
    }
}

#[test]
fn cov_w16_query_cascade_extra() {
    let ext = crate::rtdom::query::SelectorExtensions::default();
    for sel in [
        "::part(foo):hover",
        "::part( foo )",
        "::part(foo!)",
        ":host(div)",
        ":host-context(div)",
        "::slotted(:not(div span))",
        "::slotted(:nth-child(1 of div span))",
    ] {
        let _ = parse_with_extensions(sel, &ext, false);
    }

    let soa = crate::core::parse_html_soa("<textarea>שלום</textarea>");
    let tree = crate::rtdom::tree::Tree::from_soa(soa, "CSS1Compat");
    if let Ok(compiled) = ext.compile("textarea:dir(rtl)") {
        let _ = compiled.select(&tree, None);
    }
}

#[test]
fn cov_w14_query_cascade_extra() {
    let ext = SelectorExtensions::default();
    for sel in [
        "::before:window-inactive",
        "::before:target-current",
        ":lang(en-US fr)",
        ":host(div)",
        ":host-context(div)",
        ":current(div)",
        ":not(div > span)",
        ":nth-child(1 of div > span)",
    ] {
        let _ = parse_with_extensions(sel, &ext, false);
    }
    let mut tree = Tree::parse("<html><body><div dir='auto'>hello</div></body></html>");
    let div = tree.query_selector("div").unwrap();
    let _ = tree.query_selector("div:dir(ltr)");
    let _ = tree.query_selector("div:dir(rtl)");
    let _ = div;
}

#[test]
fn cov_w17_query_cascade_gaps() {
    let ext = SelectorExtensions::default();
    for sel in [
        "::before:window-inactive",
        "::before:not(div > p)",
        "::before:nth-child(1 of div > p)",
        ":host(div)",
        ":host-context(div)",
    ] {
        let _ = parse_with_extensions(sel, &ext, false);
    }
    let tree = Tree::parse(
        "<html><body><div dir='rtl'><span dir='ltr'>a</span></div><textarea>א</textarea></body></html>",
    );
    let _ = tree.query_selector("span:dir(rtl)");
    let _ = tree.query_selector("textarea:dir(rtl)");
}

#[test]
fn cov_w19_query_cascade_gaps() {
    let ext = SelectorExtensions::default();
    for sel in [
        "::before:hover",
        "::before:not(div > p)",
        "::before:nth-child(1 of div > p)",
        ":host(div.a)",
        ":host-context(div.a)",
    ] {
        let _ = parse_with_extensions(sel, &ext, false);
    }
    let tree =
        Tree::parse("<html><body><div dir='auto'><textarea>א</textarea></div></body></html>");
    let _ = tree.query_selector("textarea:dir(rtl)");
}

#[test]
fn cov_w22_query_cascade_gaps() {
    let ext = SelectorExtensions::default();
    for sel in [
        "::part(foo):fullscreen",
        "::part(foo):not(div > span)",
        "::part(foo):nth-child(1 of div > span)",
        "::slotted(div:not(span > p))",
        "::slotted(div:nth-child(1 of span > p))",
        ":host(div)",
        ":host-context(div)",
    ] {
        let _ = parse_with_extensions(sel, &ext, false);
    }
    let tree = Tree::parse(
        "<html><body><div dir='invalid'><textarea><!-- c -->א</textarea></div></body></html>",
    );
    let _ = tree.query_selector("textarea:dir(rtl)");
    let _ = tree.query_selector("div:dir(rtl)");
}
