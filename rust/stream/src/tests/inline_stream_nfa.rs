use super::*;

#[test]
fn cov_w12_stream_nfa_extra() {
    let _ = NfaProgram::try_compile(&[]);
    if let Ok(r1) = CompiledStreamSelector::compile("div > span") {
        let _ = NfaProgram::try_compile(&[r1]);
    }
    if let Ok(r2) = CompiledStreamSelector::compile("custom-long-tag *") {
        let _ = NfaProgram::try_compile(&[r2]);
    }
}

#[test]
fn cov_w14_stream_nfa_extra() {
    let mut rules = Vec::new();
    for sel in [
        "div > span",
        "div + p",
        "div ~ p",
        "a[href^='https']",
        "ul li:first-child",
        "#main .item",
    ] {
        if let Ok(r) = CompiledStreamSelector::compile(sel) {
            rules.push(r);
        }
    }
    let _ = NfaProgram::try_compile(&rules);
}

#[test]
fn cov_w15_stream_nfa_scan_batch() {
    let mut rules = Vec::new();
    for sel in [
        "div > span",
        "div + p",
        "div ~ p",
        "a[href^='https']",
        "#main .item",
        ".foo",
    ] {
        if let Ok(r) = CompiledStreamSelector::compile(sel) {
            rules.push(r);
        }
    }
    if let Some(nfa) = NfaProgram::try_compile(&rules) {
        let mut batch = StreamMatchBatch::default();
        let html = "<div id=\"main\"><span class=\"item foo\">hi</span></div><p>next</p><a href=\"https://example.com\">link</a><custom-long-tag></custom-long-tag>";
        scan_nfa_batch(&nfa, html, &mut batch);
        assert!(!batch.is_empty());
    }
}

#[test]
fn cov_w17_stream_nfa_clusters() {
    let sib = CompiledStreamSelector::compile("div + p").unwrap();
    assert!(NfaProgram::try_compile(&[sib]).is_none());

    let rules = vec![
        CompiledStreamSelector::compile("div > span.hit").unwrap(),
        CompiledStreamSelector::compile("custom-long-tag[data-x]").unwrap(),
    ];
    if let Some(nfa) = NfaProgram::try_compile(&rules) {
        let mut batch = StreamMatchBatch::default();
        let mut html =
            String::from("<div class=\"a\"   /><span data-x=\"1\" class=\"hit\"  /><div></div></>");
        for _ in 0..70 {
            html.push_str("<custom-long-tag>");
        }
        html.push_str("<span class=\"hit\">x</span>");
        for _ in 0..70 {
            html.push_str("</custom-long-tag>");
        }
        html.push_str("<p><div></div><!-- unclosed");
        scan_nfa_batch(&nfa, &html, &mut batch);
        scan_nfa_batch(&nfa, "<script>abc</scr", &mut batch);
        scan_nfa_batch(&nfa, "<div class=\"a\"", &mut batch);
    }
}

#[test]
fn cov_w18_8_stream_nfa_gaps() {
    let sib = CompiledStreamSelector::compile("div + p").unwrap();
    assert!(NfaProgram::try_compile(&[sib]).is_none());

    let rules = vec![
        CompiledStreamSelector::compile("div > span.hit").unwrap(),
        CompiledStreamSelector::compile("custom-long-tag[data-x]").unwrap(),
    ];
    if let Some(nfa) = NfaProgram::try_compile(&rules) {
        let mut batch = StreamMatchBatch::default();
        let mut html =
            String::from("<div class=\"a\"   /><span data-x=\"1\" class=\"hit\"  /><div></div></>");
        for _ in 0..70 {
            html.push_str("<custom-long-tag>");
        }
        html.push_str("<span class=\"hit\">x</span>");
        for _ in 0..70 {
            html.push_str("</custom-long-tag>");
        }
        html.push_str("<p><div></div><!-- unclosed");
        scan_nfa_batch(&nfa, &html, &mut batch);
        scan_nfa_batch(&nfa, "<script>abc</scr", &mut batch);
        scan_nfa_batch(&nfa, "<div class=\"a\"", &mut batch);
    }
}

#[test]
fn cov_w22_4_stream_nfa_gaps() {
    // Adjacent/general sibling combinators rejected by NfaProgram::try_compile
    let adj = CompiledStreamSelector::compile("div + p").unwrap();
    let gen_sib = CompiledStreamSelector::compile("div ~ p").unwrap();
    assert!(NfaProgram::try_compile(&[adj]).is_none());
    assert!(NfaProgram::try_compile(&[gen_sib]).is_none());

    // Attribute-checked rule + descendant rule + long tag stack
    let rules = vec![
        CompiledStreamSelector::compile("div > span[data-x]").unwrap(),
        CompiledStreamSelector::compile("custom-long-tag-name-exceeding-eight-bytes p").unwrap(),
    ];
    if let Some(nfa) = NfaProgram::try_compile(&rules) {
        let mut batch = StreamMatchBatch::default();
        // Empty-attr tag vs attr-present tag, self-closing with whitespace before />, unclosed tag at EOF
        let mut html = String::from("<div><span>noattr</span><span data-x=\"1\"   /></div>");
        for _ in 0..70 {
            html.push_str("<custom-long-tag-name-exceeding-eight-bytes>");
        }
        html.push_str("<p>hit</p>");
        for _ in 0..70 {
            html.push_str("</custom-long-tag-name-exceeding-eight-bytes>");
        }
        html.push_str("<div");
        scan_nfa_batch(&nfa, &html, &mut batch);
    }
}

#[test]
fn cov_w23_4_stream_nfa_gaps() {
    let rules = vec![
        CompiledStreamSelector::compile("div > span.hit").unwrap(),
        CompiledStreamSelector::compile("p").unwrap(),
    ];
    if let Some(nfa) = NfaProgram::try_compile(&rules) {
        let mut counts = vec![0usize; rules.len()];
        let html = "<div><span class=\"hit\">a</span></div><p>b</p>";
        let total = count_nfa_total(&nfa, html);
        assert_eq!(total, 2);
        count_nfa(&nfa, html, &mut counts);
        assert_eq!(counts, vec![1, 1]);
    }
}
