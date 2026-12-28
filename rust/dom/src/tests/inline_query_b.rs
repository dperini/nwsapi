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
fn inline_query_b_cold_soa_chains_and_steps() {
    let html = r#"
        <div id="root">
            <span class="a b">1</span>
            <span class="a b">1b</span>
            <span class="a b">1c</span>
            text
            <p class="a b">2</p>
            <em class="a">3</em>
            <strong class="b">4</strong>
            <u data-k="v">5</u>
        </div>
    "#;
    let doc = Tree::parse(html);

    let _ = doc.query_selector_all("span + p");
    let _ = doc.query_selector_all("span + em");
    let _ = doc.query_selector_all("span ~ strong");
    let _ = doc.query_selector_all("strong ~ span");

    let _ = doc.query_selector_all("DIV > P");
    let _ = doc.query_selector_all("p:nth-child(2):nth-child(3)");

    let _ = doc.query_selector_all(".a:not(.b)");
    let _ = doc.query_selector_all(".a");
    let _ = doc.query_selector_all("div > .a");
    let _ = doc.query_selector_all("div > [data-k]");
    let _ = doc.query_selector_all("div > *");
}

#[test]
fn inline_query_b_cold_soa_find_first_and_no_class() {
    let doc = Tree::parse(r#"<div id="a"><span id="b" data-x="1">hi</span><p>no</p></div>"#);
    let _ = doc.query_selector_all(".missing");
    let _ = doc.query_selector(".missing");
    let _ = doc.query_selector("div > [data-x]");
    let _ = doc.query_selector("div > .missing");
    let _ = doc.query_selector("#b.missing");
    let _ = doc.query_selector("#nonexistent");
}

#[test]
fn inline_query_b_cold_soa_mutated_and_ids_dupes() {
    let mut doc =
        Tree::parse(r#"<div id="x" class="c1"><span class="c1">a</span><p class="c2">b</p></div>"#);
    let extra = doc.create_element("section");
    doc.set_attribute(extra, "xml:lang", "en");
    doc.set_attribute(extra, "id", "x");
    let root = doc.query_selector("#x").unwrap();
    doc.append_child(root, extra);

    let _ = doc.query_selector_all("section");
    let _ = doc.query_selector("section");
    let _ = doc.query_selector_all(".c1");
    let _ = doc.query_selector(".c1");

    let _ = doc.get_element_by_id("x");
    let _ = doc.get_element_by_id("missing");
}

#[test]
fn inline_query_b_cold_no_parse_indices_and_bulk_has() {
    let mut doc = Tree::parse(
        r#"
        <div class="anchor"><span class="witness">1</span></div>
        <div class="anchor"><em class="other">2</em></div>
        <p class="x">3</p>
        <svg><a xlink:href="x"></a></svg>
    "#,
    );
    let _ = doc.query_selector_all(".anchor:has(.witness)");
    let _ = doc.query_selector_all(".anchor:has(> .witness)");
    let _ = doc.query_selector_all("div.anchor, p.x, span.missing");

    let sels = parse_selector_list_str(".anchor:has(.witness)");
    let _ =
        doc.collect_query_candidates(CandidateKey::Source(".anchor:has(.witness)"), &sels, None);

    let _ = doc.soa_snapshot();

    doc.buf.has_parse_indices = false;
    let _ = doc.query_selector_all("span");
    let _ = doc.query_selector("span");
}

#[test]
fn inline_query_b_cold_buf_and_tail_class_paths() {
    let mut doc = Tree::parse(
        r#"
        <div id="wrap" class="a b">
            <span id="s1" class="c1 c2">1</span>
            <span id="s2" class="c1 neg">2</span>
            <p id="p1" class="c1 c2 c3">3</p>
            <em id="e1">4</em>
        </div>
    "#,
    );
    // Tail class fast-path: single pos + single neg, multi-class, empty class, no class
    let _ = doc.query_selector_all(".c1:not(.neg)");
    let _ = doc.query_selector_all(".c1.c2:not(.neg):not(.missing)");
    let _ = doc.query_selector_all("em:not(.neg)");

    // Cold buffer paths with combinators, neg_classes, tag_id, and nth-child
    doc.buf.has_parse_indices = false;
    let _ = doc.query_selector_all("div.a span.c1:not(.neg)");
    let _ = doc.query_selector_all("div > span.c1.c2:nth-child(1)");
    let _ = doc.query_selector_all("span + p.c1:not(.neg)");
    let _ = doc.query_selector_all("span ~ em");
    let _ = doc.query_selector_all("p.c1:not(.c2)");
    let _ = doc.query_selector_all("div#wrap span#s1");
}

#[test]
fn inline_query_b_xml_and_table_column_and_ancestor_bloom() {
    let mut xml = Tree::parse(r#"<root><Item ATTR="v1" class="x"><Sub>ok</Sub></Item></root>"#);
    xml.host_document = Some(HostDocumentKind::Xml);
    let _ = xml.query_selector_all(r#"Item[ATTR="v1"] > Sub"#);
    let _ = xml.query_selector_all(r#"item[attr="v1"]"#);

    let mut html = Tree::parse(
        r#"
        <table>
            <colgroup><col class="col1"><col class="col2"></colgroup>
            <tbody><tr><td class="a">1</td><td class="b">2</td></tr></tbody>
        </table>
    "#,
    );
    let _ = html.query_selector_all(".col1 || td");
    let _ = html.query_selector_all("div || td");

    // Deep chain to exercise ancestor bloom & memoization
    let _ = html.query_selector_all("table tbody tr td.b");
    let _ = html.query_selector_all("section tbody tr td.b");

    // Shadow DOM host chain
    let host = html.create_element("div");
    let body = html.query_selector("body").unwrap_or_else(|| html.root());
    html.append_child(body, host);
    let shadow = html.attach_shadow(host);
    let inner = html.create_element("span");
    html.set_attribute(inner, "class", "sh");
    html.append_child(shadow, inner);
    let _ = html.query_selector_all("span.sh");
}

#[test]
fn inline_query_b_column_and_bulk_has_edge_cases() {
    // Combinator::Column on XML host_document (L3347) and outside table (L3350)
    let mut xml = Tree::parse(
        r#"<root><table><colgroup><col class="c"/></colgroup><tr><td>1</td></tr></table></root>"#,
    );
    xml.host_document = Some(HostDocumentKind::Xml);
    let _ = xml.query_selector_all(".c || td");

    let no_table = Tree::parse(r#"<div><span class="c">1</span><p>2</p></div>"#);
    let _ = no_table.query_selector_all(".c || p");

    // class_has_parts edge cases: multiple :has() args (L3499), non-1 attr (L3518), + combinator (L3528)
    let doc = Tree::parse(
        r#"
        <div class="a" data-k="2"><span class="w">1</span></div>
        <div class="a"><em class="w">2</em></div>
        <p class="a"></p>
    "#,
    );
    let _ = doc.query_selector_all(".a:has(.w, .x)");
    let _ = doc.query_selector_all(r#".a[data-k^="2"]:has(.w)"#);
    let _ = doc.query_selector_all(".a:has(+ .a)");

    // forward_class_has with Descendant (L3685)
    let sels = parse_selector_list_str(".a:has(.w)");
    let anchors: Vec<Handle> = doc.query_selector_all(".a").to_vec();
    let _ = forward_class_has(&doc, &sels[0], &anchors);
}

#[test]
fn inline_query_b_simple_class_not_and_cold_nth_siblings() {
    // collect_simple_class_not_candidates (L4017, L4031, L4045, L4049, L4069)
    let doc = Tree::parse(
        r#"
        <div>no-class</div>
        <span class="a b">pos-only</span>
        <span class="a neg">pos-and-neg</span>
        <p class="a b c">multi</p>
    "#,
    );
    let _ = doc.query_selector_all("div:not(.neg)");
    let _ = doc.query_selector_all(".a:not(.neg)");
    let _ = doc.query_selector_all(".a.b:not(.neg)");
    let empty_cls_sels = parse_selector_list_str("div:not(.neg)");
    let _ = collect_simple_class_not_candidates(&doc, &empty_cls_sels[0].first);

    // cold_buf_has_prev_elem / next_elem / nth-child / nth-last-child with text nodes (L4124-4125, L4137-4138, L4182, L4212)
    let mut nth_doc =
        Tree::parse(r#"<div><span>1</span>txt1<p>2</p>txt2<em>3</em>txt3<b>4</b></div>"#);
    nth_doc.buf.has_parse_indices = false;
    let _ = nth_doc.query_selector_all("b:nth-child(4)");
    let _ = nth_doc.query_selector_all("span:nth-last-child(4)");
    let _ = nth_doc.query_selector_all("p:empty");
    let _ = nth_doc.query_selector_all("span + p");
    let _ = nth_doc.query_selector_all("span ~ b");
}

#[test]
fn inline_query_b_cold_buf_steps_and_no_indices_paths() {
    // Document with no id or class attributes at all (L4274, L4888)
    let mut bare = Tree::parse(r#"<div><span>1</span><p data-x="1">2</p></div>"#);
    bare.buf.has_parse_indices = false;
    let _ = bare.query_selector_all("#missing");
    let _ = bare.query_selector_all(".missing");
    let _ = bare.query_selector_all("[data-x]");
    let _ = bare.query_selector_all("DIV");
    let _ = bare.query_selector_all("span#missing");

    // Document with shared class values (class_vid_cache hit) and mixed elements (L4283, L4286, L4301, L4304-4306, L4705, L4716, L4722, L4751, L4760-4769, L4791, L4795, L4798-4807)
    let mut rich = Tree::parse(
        r#"
        <div id="d1" class="c1">
            <span id="s1" class="c1">a</span>
            <span id="s2" class="c1">b</span>
            <p id="p1" class="c1 neg">c</p>
            <em data-z="1">d</em>
        </div>
    "#,
    );
    let _ = rich.query_selector_all("p#s1");
    let _ = rich.query_selector_all("div > span#s1.missing");
    let _ = rich.query_selector_all(".c1");
    let _ = rich.query_selector_all("span.c1");
    let _ = rich.query_selector_all("span.c1:not(.neg)");
    let _ = rich.query_selector_all("div > span.c1");
    let _ = rich.query_selector_all("em.c1");
    let _ = rich.query_selector("div > .c1");
    let _ = rich.query_selector("#s2");
    let _ = rich.query_selector("#s1.missing");

    // Same queries with has_parse_indices = false (L4871, L4916, L4927, L4939-4941, L4992, L5161-5169)
    rich.buf.has_parse_indices = false;
    let _ = rich.query_selector_all(".c1");
    let _ = rich.query_selector_all("em:not(.neg)");
    let _ = rich.query_selector_all("span");
    let _ = rich.query_selector_all("[data-z]");
    let _ = rich.query_selector_all("div > .c1");
}

#[test]
fn inline_query_b_prepare_cold_soa_steps_edge_cases() {
    let doc = Tree::parse(r#"<div id="a" class="x"><span>1</span></div>"#);
    let sels_ns = parse_selector_list_str("*|div");
    let _ = prepare_cold_soa_steps(&doc, &sels_ns[0]);

    let sels_col = parse_selector_list_str("div || span");
    let _ = prepare_cold_soa_steps(&doc, &sels_col[0]);

    let sels_double_nth = parse_selector_list_str("span:nth-child(1):nth-last-child(1)");
    let _ = prepare_cold_soa_steps(&doc, &sels_double_nth[0]);

    let sels_id = parse_selector_list_str("#a");
    let _ = prepare_cold_soa_steps(&doc, &sels_id[0]);
}

#[test]
fn inline_query_b_direct_cold_soa_buf_collect_and_find_first() {
    let mut tree = Tree::parse(
        r#"<!doctype html><div id="root"><span class="a b">1</span><span class="a b">2</span><span class="a b">3</span><p id="miss">m</p></div><u id="not_in_div">u</u>"#,
    );

    // col || td (L4507, L5195)
    let sels_col = parse_selector_list_str("col || td");
    let _ = try_collect_cold_soa_buf(&tree, &sels_col[0]);
    let _ = try_find_first_cold_soa_buf(&tree, &sels_col[0]);

    // .a:not(.b) on 3 <span class="a b"> (L4666-4668, L4751)
    let sels_not_b = parse_selector_list_str(".a:not(.b)");
    let _ = try_collect_cold_soa_buf(&tree, &sels_not_b[0]);

    // p#root, #root:nth-child(9), div > #miss (L4705, L4716, L4722)
    for sel in ["p#root", "#root:nth-child(9)", "div > #miss"] {
        let sels = parse_selector_list_str(sel);
        let _ = try_collect_cold_soa_buf(&tree, &sels[0]);
    }

    // div > span.a, div > span.a:nth-child(1), div > span.miss (L4791, L4795, L4798-4807)
    for sel in [
        "div > span.a",
        "div > span.a:nth-child(1)",
        "div > span.miss",
    ] {
        let sels = parse_selector_list_str(sel);
        let _ = try_collect_cold_soa_buf(&tree, &sels[0]);
    }

    // Push (span_idx as u32, u32::MAX) to class_nodes and call try_collect_cold_soa_buf on .a (L4760-4769)
    let span_idx = tree.query_selector("span").unwrap().raw();
    tree.buf.class_nodes.push((span_idx, u32::MAX));
    let sels_a = parse_selector_list_str(".a");
    let _ = try_collect_cold_soa_buf(&tree, &sels_a[0]);
}

#[test]
fn inline_query_b_direct_cold_soa_buf_cleared_indices() {
    let mut tree = Tree::parse(
        r#"<!doctype html><div id="root"><span class="a" data-a="1" data-b="2">1</span><span class="a">2</span><span class="a">3</span><span>4</span></div>"#,
    );
    tree.buf.id_nodes.clear();
    tree.buf.class_nodes.clear();

    for sel in ["#root", "span[data-a][data-b]", "span.a", "span:not(.b)"] {
        let sels = parse_selector_list_str(sel);
        let _ = try_collect_cold_soa_buf(&tree, &sels[0]);
    }

    tree.buf.class_attr_nid = None;
    let sels_a = parse_selector_list_str("span.a");
    let _ = try_collect_cold_soa_buf(&tree, &sels_a[0]);
}

#[test]
fn inline_query_b_direct_cold_soa_buf_no_parse_indices_and_find_first() {
    let mut tree = Tree::parse(
        r#"<!doctype html><div id="first_id"><span class="a">1</span><span class="a">2</span><span class="a">3</span></div><p id="second_id"></p><u id="not_in_div"></u>"#,
    );

    // Direct try_find_first_cold_soa_buf with parse indices (L5209, L5217-5219, L5235, L5243, L5256)
    for sel in ["#second_id", "div > #not_in_div", "div > .a", ".missing"] {
        let sels = parse_selector_list_str(sel);
        let _ = try_find_first_cold_soa_buf(&tree, &sels[0]);
    }

    // Without parse indices (L5161-5169, L5277-5286)
    tree.buf.has_parse_indices = false;
    tree.buf.class_nodes.clear();
    tree.buf.id_nodes.clear();
    let sels_div_span = parse_selector_list_str("div > span");
    let _ = try_collect_cold_soa_buf(&tree, &sels_div_span[0]);
    let _ = try_find_first_cold_soa_buf(&tree, &sels_div_span[0]);

    // Uncached tagless class :has() -> collect_query_candidates L6198-6208
    let fresh = Tree::parse(
        r#"<!doctype html><div class="fresh_anchor"><span class="fresh_witness">1</span></div>"#,
    );
    let sels_has = parse_selector_list_str(".fresh_anchor:has(.fresh_witness)");
    let _ = fresh.collect_query_candidates(
        CandidateKey::Source(".fresh_anchor:has(.fresh_witness)"),
        &sels_has,
        None,
    );
}

#[test]
fn inline_query_b_nonempty_sentinel_and_sib_cache() {
    // 1. has_zero_sentinel == false with has_parse_indices = false
    let mut tree = Tree::parse("<!doctype html><div><span>hi</span></div>");
    tree.buf.has_parse_indices = false;
    let old = std::mem::take(&mut tree.buf.tag_names);
    let mut new_pool = crate::core::StrPool::default();
    let _ = new_pool.push("__nonempty_sentinel__");
    for i in 1..old.len() {
        let _ = new_pool.push(old.get(i));
    }
    tree.buf.tag_names = new_pool;

    for sel in ["div > span", "span", "[data-x]", "*"] {
        let sels = parse_selector_list_str(sel);
        let _ = try_collect_cold_soa_buf(&tree, &sels[0]);
        let _ = try_find_first_cold_soa_buf(&tree, &sels[0]);
    }

    // div ~ span when two <span> siblings share the same <div> parent and a <p> precedes the second
    let sib_tree = Tree::parse("<!doctype html><div><span>1</span><p></p><span>2</span></div>");
    let sels_sib = parse_selector_list_str("div ~ span");
    let _ = try_collect_cold_soa_buf(&sib_tree, &sels_sib[0]);
}
