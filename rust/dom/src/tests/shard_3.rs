#![allow(
    clippy::all,
    clippy::pedantic,
    unused_imports,
    unused_variables,
    unused_mut,
    unused_assignments,
    dead_code
)]
use crate::{CompiledSelector, Tree};

#[test]
fn shard3_cold_soa_buf_and_host_grammar() {
    let tree = Tree::parse(
        "<!DOCTYPE html><html><body><div>\
         <p id=\"i1\" class=\"k1\" data-a=\"1\">1</p>\
         <p id=\"i2\" class=\"k1\">2</p>\
         <span class=\"k2\">3</span>\
         </div></body></html>",
    );
    assert!(tree.query_selector("div #i1").is_some());
    assert!(tree.query_selector("div #i2").is_some());
    assert!(tree.query_selector("div #missing").is_none());
    assert!(tree.query_selector("div .k1").is_some());
    assert!(tree.query_selector("div p.k1[data-a]").is_some());
    assert!(tree.query_selector("section .k1").is_none());

    let u: Vec<u16> = "div".encode_utf16().collect();
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u,
        true,
        true,
        Some(":Sfoo;:Fbar;:Lisdiv:div;"),
        false,
        None,
    );
}

#[test]
fn shard3_prepared_fast_plans_and_soa_simd() {
    let mut html = String::from("<!DOCTYPE html><html><body><div id=\"wrap\" class=\"w\">");
    for i in 0..10 {
        html.push_str(&format!(
            "<p id=\"p{i}\" class=\"c{} c_common\" data-a=\"{i}\"><span>t{i}</span></p>",
            i % 3
        ));
    }
    html.push_str("<em class=\"c_common\">e</em></div></body></html>");
    let tree = Tree::parse(&html);

    // Warm up SoA snapshot & query cache.
    let _ = tree.query_selector("#p1");
    let _ = tree.query_selector_all("#p1");
    let _ = tree.query_selector("section #p1");
    let _ = tree.query_selector("div #missing");
    let _ = tree.query_selector_all("div #missing");

    // Empty selector
    if let Ok(empty_sel) = CompiledSelector::parse("") {
        let _ = empty_sel.first(&tree, None);
        let _ = empty_sel.select(&tree, None);
    }

    // Repeated first() hits last_first_ver cache (L2606)
    if let Ok(sel) = CompiledSelector::parse("p.c0") {
        let _ = sel.first(&tree, None);
        let _ = sel.first(&tree, None);
        let _ = sel.select(&tree, None);
    }

    // TagAttrPresent, TagNotClass, TagNthChild (including missing tag -> Empty)
    let _ = tree.query_selector("section[data-a]");
    let _ = tree.query_selector("section:not(.c0)");
    let _ = tree.query_selector("section:nth-child(2n+1)");
    let _ = tree.query_selector_all("p:nth-child(2n+1)");
    let _ = tree.query_selector_all("p:nth-child(2n)");
    let _ = tree.query_selector_all("p:nth-child(3n+1)");
    let _ = tree.query_selector_all(".c_common[data-a]");
    let _ = tree.query_selector_all("p:not(.c0)");

    // TagCombTag: Child, Adjacent, Descendant, GeneralSibling, plus empty subject
    let _ = tree.query_selector("div > p");
    let _ = tree.query_selector_all("div > p");
    let _ = tree.query_selector("p + em");
    let _ = tree.query_selector_all("p + em");
    let _ = tree.query_selector("body p");
    let _ = tree.query_selector_all("body p");
    let _ = tree.query_selector("p ~ em");
    let _ = tree.query_selector_all("p ~ em");
    let _ = tree.query_selector("div > article");
    let _ = tree.query_selector_all("div > article");

    // :has() in SoA SIMD (memchr tag, class_postings, descendant)
    let _ = tree.query_selector_all("div:has(span)");
    let _ = tree.query_selector_all("div:has(p.c0)");
    let _ = tree.query_selector_all("div:has(#p1)");
    let _ = tree.query_selector_all("p:has(div span)");
}

#[test]
fn shard3_host_grammar_and_snapshot() {
    let tree = Tree::parse("<div><p id=\"a\" class=\"b\">1</p><span>2</span></div>");
    let u_div: Vec<u16> = "div".encode_utf16().collect();
    let u_bad: Vec<u16> = "div[".encode_utf16().collect();
    let u_pe: Vec<u16> = "div::before".encode_utf16().collect();
    let u_scope: Vec<u16> = ":scope > p:nth-last-of-type(2n+1)".encode_utf16().collect();

    // parse_host_units_with_operator_grammar error & duplicate paths
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":Sfoo;:Sfoo;"),
        false,
        None,
    );
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":Fbar;:Fbar;"),
        false,
        None,
    );
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":C@;:C@;"),
        false,
        None,
    );
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":Obad"),
        false,
        None,
    );
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u_bad, true, false, None, false, None,
    );
    let _ = CompiledSelector::parse_host_units_with_operator_grammar(
        &u_pe, false, false, None, false, None,
    );

    // Instance methods on Tree
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &u_div,
        true,
        true,
        Some(":Sfoo;:Fbar;:Lisdiv:div;"),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":Sfoo;:Sfoo;"),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":Fbar;:Fbar;"),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":Obad"),
        false,
        None,
    );
    let _ = tree.compile_host_selector_units_with_operator_grammar(
        &u_div,
        false,
        false,
        Some(":X"),
        false,
        None,
    );
    let _ = tree
        .compile_host_selector_units_with_operator_grammar(&u_pe, false, false, None, false, None);
    let _ = tree.compile_host_selector_units_with_options(&u_bad, true, false);

    // HostDocumentSnapshot builder & query/traverse methods
}
