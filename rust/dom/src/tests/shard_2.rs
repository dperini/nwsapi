#![allow(
    clippy::all,
    clippy::pedantic,
    unused_imports,
    unused_variables,
    unused_mut,
    unused_assignments,
    dead_code
)]
use crate::rtdom::query::{SelectorArity, SelectorExtensions};
use crate::rtdom::Tree;

#[test]
fn shard2_extensions_coverage() {
    let mut reg = SelectorExtensions::default();

    // replace_selector_with / replace_combinator_with failure paths
    assert!(!reg.replace_selector_with("nonexistent", |_, _, _| false));
    assert!(!reg.replace_combinator_with("=", |_, _, _| false));
    assert!(!reg.replace_combinator_with("!=", |_, _, _| false));
    let _ = reg.register_combinator('>', |_, _, _| false);
    assert!(!reg.replace_combinator_with("<>", |_, _, _| false));

    // register_operator duplicate
    let _ = reg.register_operator("~=", |_, _, _| true);
    assert!(!reg.register_operator("~=", |_, _, _| true));

    // register_jquery blocked if jquery-named selector already registered
    assert!(reg.register_selector("eq", SelectorArity::Optional, |_, _, _| false));
    assert!(!reg.register_jquery());

    // custom operator
    let mut reg2 = SelectorExtensions::default();
    let _ = reg2.register_operator("^=", |_, _, _| true);
    let tree = Tree::parse("<div data-x='aBxc'></div><div data-x='a\n'></div>");
    let compiled = reg2.compile("div[data-x^='ignored' i]").expect("compile");
    let _ = compiled.select(&tree, None);

    // compile with column combinator `||`
    let col_compiled = reg2.compile("col || td").expect("compile col");
    let _ = col_compiled.select(&tree, None);

    // compile_relative error paths
    let _ = reg2.compile_relative("a, b");
    let _ = reg2.compile_relative("div");
    let _ = reg2.compile_relative(":not(div)");
    let _ = reg2.compile_relative(":has(div)");

    // :has-slotted(div)
    let slotted_compiled = reg2
        .compile_with_forgiving("::slotted(:has-slotted(div))", true)
        .expect("compile slotted");
    let _ = slotted_compiled.select(&tree, None);
}

#[test]
fn shard2_query_utf16_coverage() {
    let tree = Tree::parse("<div id='a' data-x='foo' xml:lang='en'><span></span></div>");
    let _ = tree.query_selector_all("div[data-x]");
    let _ = tree.query_selector_all("div[xml\\:lang='en']");
    let _ = tree.query_selector_all("div[data-x^='f']");
    let _ = tree.query_selector_all(":state(\\\n)");
    let _ = tree.query_selector_all(":state(\\61\r\n)");
    let _ = tree.query_selector_all("div[data-x=\"foo\\61\r\nbar\"]");
}

#[test]
fn shard2_native_and_prepared_coverage() {
    // Build a tree with > 260 distinct tag names and > 65 classes/attrs to hit SoA overflow & fallback paths
    let mut html = String::from("<!DOCTYPE html><html><body><div id='root' data-root='1'>");
    for i in 0..270 {
        html.push_str(&format!(
            "<t{i} id='id{i}' class='c{i} cls' data-a{i}='1'><span><b>x</b></span><em>y</em></t{i}>"
        ));
    }
    html.push_str("</div></body></html>");
    let tree = Tree::parse(&html);
    tree.warm_soa_index();
    let _ = tree
        .compile_selector("div [data-a1]")
        .map(|p| p.select(&tree, None));
    let _ = tree
        .compile_selector("div *")
        .map(|p| p.select(&tree, None));
    let root = tree.get_element_by_id("root").expect("root");
    let reg = SelectorExtensions::default();

    // Warm up SoA snapshot
    let _ = tree.query_selector_all("DIV span");
    let _ = tree.query_selector_all("t260 + em");
    let _ = tree.query_selector_all("span ~ em");
    let _ = tree.query_selector_all("div[data-nonexistent]");
    let _ = tree.query_selector_all("col || td");

    // Scoped tag[attr] on hot SoA snapshot
    let c1 = reg.compile("span[data-a0]").expect("c1");
    let _ = c1.select(&tree, Some(root));
    let c2 = reg.compile("t260[data-a260]").expect("c2");
    let _ = c2.select(&tree, Some(root));

    // High tag IDs (>= 256) in query_selector_all and query_selector
    let _ = tree.query_selector_all("t260.cls");
    let _ = tree.query_selector_all("t260 > span");
    let _ = tree.query_selector_all("t260 + em");
    let _ = tree.query_selector("t260 > span");
    let _ = tree.query_selector("t260 + em");

    // Absent attr, absent id, absent class, :not(.cls)
    let _ = tree.query_selector_all("div[data-absent]");
    let _ = tree.query_selector_all("#absent-id");
    let _ = tree.query_selector_all(".absent-class");
    let _ = tree.query_selector_all("div:not(.absent-class)");
}

#[test]
fn shard2_selector_set_matching_and_soa_coverage() {
    use crate::rtdom::query::SelectorSet;
    use std::fmt::Write;

    // Build a rich HTML document with:
    // - 70+ distinct classes (to exercise cls_hi / neg_hi)
    // - 70+ distinct attributes (to exercise attr_presence overflow / attr_bloom)
    // - 70+ distinct tags (to exercise DescendantTagOnly fallback when tag_id >= 64)
    // - nested elements for ancestor_bloom, combinators (>, +, ~, descendant), :nth-child, :nth-last-child
    let mut html = String::from("<div id='root' class='c0");
    for i in 1..72 {
        let _ = write!(html, " c{i}");
    }
    html.push('\'');
    for i in 0..72 {
        let _ = write!(html, " data-a{i}='v{i}'");
    }
    html.push('>');
    html.push_str("<h6 id='h6id' class='c1 c70'>H6</h6>");
    html.push_str("<section class='wrap'><article class='inner'>");
    html.push_str("<span id='s1' class='c2 c68' data-a1='x'>1</span>");
    html.push_str("<em id='e1' class='c3'>2</em>");
    html.push_str("<p id='p1' class='c4 c69'>3</p>");
    html.push_str("<b id='b1' class='c5'>4</b>");
    html.push_str("</article></section>");
    for i in 0..70 {
        let _ = write!(
            html,
            "<xtag{i} class='c{i}' data-a{i}='1'><span class='c1'>t</span></xtag{i}>"
        );
    }
    html.push_str("</div>");

    let tree = Tree::parse(&html);
    let root = tree.get_element_by_id("root").expect("root");
    let s1 = tree.get_element_by_id("s1").expect("s1");
    let h6 = tree.get_element_by_id("h6id").expect("h6");

    let rules = vec![
        "h6",
        "div, #h6id.c1",
        "DIV.c1",
        "*",
        ":is(span, em)",
        ":where(p, b)",
        "section :nth-child(even)",
        "section :nth-child(odd)",
        "section :nth-last-child(2n+1)",
        "section :nth-child(1n+1):nth-last-child(1n+1)",
        "div[data-a70]",
        "div[data-a1='x']",
        "div.c68:not(.c69)",
        "div.c68:not(.c70)",
        "article > span",
        "article > p",
        "span + em",
        "span ~ b",
        "section p",
        "xtag68 span",
        "nonexistent_parent span",
        "col || td",
        "#s1.c2",
        "span#s1",
    ];
    let set = SelectorSet::compile(&rules).expect("compile set");

    // Uncached / element-level matching before SoA snapshot is built
    let _ = set.match_element(&tree, h6);

    // Warm up SoA snapshot
    let _ = tree.query_selector_all("div");

    // Cached doc result: call twice on unchanged tree

    // Flat matching (cached & uncached via scoped root)

    // Element-level matching with SoA snapshot active
    let _ = set.match_element(&tree, s1);
}
