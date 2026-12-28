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
fn w13_query_has_and_not_class_and_cold_soa() {
    let tree = crate::Tree::parse(
        r#"
        <div class="a"><span class="x"></span></div>
        <div class="a"><p></p></div>
        <div><span class="pos"></span><span class="pos neg"></span><span></span></div>
        <p id="p1" class="a b">text</p><!-- c --><span>s</span>
        "#,
    );
    let _ = tree.query_selector_all("div.a:has(span.x)");
    let _ = tree.query_selector_all("div.a:has(> span.x)");
    let _ = tree.query_selector_all("div.a:has(> span.missing)");
    let _ = tree.query_selector_all("div:has(span, p)");
    let _ = tree.query_selector_all("div:has(+ p)");

    let _ = tree.query_selector_all("span:not(.neg)");
    let _ = tree.query_selector_all("span.pos:not(.neg)");
    let _ = tree.query_selector_all("span.a.b:not(.c)");

    let _ = tree.query_selector_all("DIV");
    let _ = tree.query_selector_all("p + span");
    let _ = tree.query_selector_all("p ~ span");
    let _ = tree.query_selector_all("p:nth-child(1):nth-last-child(2)");
    let _ = tree.query_selector_all("p.a:not(.b)");
    let _ = tree.query_selector("#missing");
    let _ = tree.query_selector(".missing");
    let _ = tree.query_selector("span");
}

#[test]
fn w14_query_lex_parse_pseudo_and_type_nth() {
    let tree = crate::Tree::parse(
        r#"
        <div>
            <span>1</span>
            <b>2</b>
            <span>3</span>
            <span>4</span>
        </div>
        "#,
    );
    let _ = tree.query_selector_all("div:is(::part)");
    let _ = tree.query_selector_all("div:is(span");
    let _ = tree.query_selector_all(":host-context");
    let _ = tree.query_selector_all("span:nth-of-type(2)");
    let _ = tree.query_selector_all("span:nth-last-of-type(2)");
    let _ = tree.query_selector_all("span:first-of-type");
    let _ = tree.query_selector_all("span:last-of-type");
}

#[test]
fn w14_query_disabled_editable_and_host() {
    let tree = crate::Tree::parse(
        r#"
        <svg><rect/></svg>
        <select disabled>
            <optgroup><option id="o1">1</option></optgroup>
        </select>
        <select>
            <optgroup disabled><option id="o2">2</option></optgroup>
            <option disabled id="o3">3</option>
        </select>
        <div contenteditable="false" id="ed">no</div>
        <section><div id="host"></div></section>
        "#,
    );
    let _ = tree.query_selector_all(":disabled");
    let _ = tree.query_selector_all(":enabled");
    let _ = tree.query_selector_all("#ed:read-write");
    let _ = tree.query_selector_all("#ed:read-only");
    let _ = tree.query_selector_all(":host");
    let _ = tree.query_selector_all(":host(div)");
    let _ = tree.query_selector_all(":host-context(section)");
}

#[test]
fn w14_query_xml_attrs_bloom_and_table_col() {
    let mut xml = crate::Tree::parse(r#"<root><item data-x="1"/></root>"#);
    xml.host_document = Some(HostDocumentKind::Xml);
    let _ = xml.query_selector_all(r#"[data-x="1"]"#);

    let tree = crate::Tree::parse(
        r#"
        <div id="d1" class="c1 c2">
            <section class="s1">
                <p id="p1" class="p1 p2"><span>hi</span></p>
            </section>
        </div>
        <table>
            <colgroup span="2" class="cg1"></colgroup>
            <colgroup class="cg2"><col class="c_a"></colgroup>
            <tr><td>a</td><td>b</td><td>c</td></tr>
            <tr><td><table><tr><td>nested</td></tr></table></td></tr>
        </table>
        <p id="out">outside</p>
        "#,
    );
    let _ = tree.query_selector_all("div#d1.c1.c2 section.s1 p#p1.p1 span");
    let _ = tree.query_selector_all(".cg1 || td");
    let _ = tree.query_selector_all(".c_a || td");
    let _ = tree.query_selector_all("#out || td");
}

#[test]
fn w14_query_has_not_and_cold_soa_edges() {
    let tree = crate::Tree::parse(
        r#"
        <div class="a"><span class="x" data-x="2"></span></div>
        <div class="a"><p></p></div>
        <div class="pos"></div>
        <div class="pos neg"></div>
        <div></div>
        <section>
            <!-- c1 -->
            <p id="p1" class="a b">1</p>
            <!-- c2 -->
            <p id="p2">2</p>
        </section>
        "#,
    );
    let _ = tree.query_selector_all("div.a:has(span.x, p)");
    let _ = tree.query_selector_all(r#"div.a:has([data-x="2"])"#);
    let _ = tree.query_selector_all("div.a:has(+ div)");
    let _ = tree.query_selector_all("div.missing:has(span.x)");
    let _ = tree.query_selector_all("div:not(.a.b)");
    let _ = tree.query_selector_all("div.pos:not(.neg)");
    let _ = tree.query_selector_all("div.pos:not(.neg):not(.other)");
    let _ = tree.query_selector_all("div:not(.neg)");
    let _ = tree.query_selector_all("p#missing");
    let _ = tree.query_selector_all("p.missing");
    let _ = tree.query_selector_all("p:nth-child(2)");
    let _ = tree.query_selector_all("p:nth-last-child(1)");

    if let Some(p2) = tree.query_selector("#p2") {
        let _ = cold_buf_matches_nth(&tree.buf, p2.idx(), ColdNth::Nth(0, 2), None);
    }
}

#[test]
fn w16_query_coverage_clusters() {
    // 1. nth-of-type / nth-last-of-type / first-of-type / last-of-type with mixed siblings & early bail
    let tree = crate::Tree::parse(
        r#"
        <div>
            <b>0</b>
            <span>1</span>
            <i>2</i>
            <span>3</span>
            <b>4</b>
            <span>5</span>
        </div>
        "#,
    );
    let _ = tree.query_selector_all("span:first-of-type");
    let _ = tree.query_selector_all("span:last-of-type");
    let _ = tree.query_selector_all("span:nth-of-type(2)");
    let _ = tree.query_selector_all("span:nth-last-of-type(2)");

    // 2. XML host document attribute & compound tag+class+not
    let mut xml =
        crate::Tree::parse(r#"<root><Item class="a" data-X="1"/><Item class="a b"/></root>"#);
    xml.host_document = Some(HostDocumentKind::Xml);
    let _ = xml.query_selector_all(r#"[data-X="1"]"#);
    let _ = xml.query_selector_all("Item.a:not(.b)");
    let _ = xml.query_selector_all("td || td");

    // 3. Cold SoA: duplicate class values (class_vid_cache), neg_classes, combinators, nth-child
    let cold = crate::Tree::parse(
        r#"
        <div class="wrap">
            <span class="dup">a</span>
            <span class="dup">b</span>
            <p class="pos neg">c</p>
            <p class="pos">d</p>
            <p>e</p>
            <b id="b1">f</b>
        </div>
        "#,
    );
    let _ = cold.query_selector_all("SPAN.dup");
    let _ = cold.query_selector_all("p.pos:not(.neg)");
    let _ = cold.query_selector_all("span.dup + p.pos");
    let _ = cold.query_selector_all("span.dup ~ p");
    let _ = cold.query_selector_all("div.wrap > p:nth-child(4)");
    let _ = cold.query_selector_all("div.wrap p:nth-last-child(2)");
    let _ = cold.query_selector_all("#missing_id");

    // 4. Tree without class attribute at all
    let no_cls = crate::Tree::parse(r#"<div><span>x</span></div>"#);
    let _ = no_cls.query_selector_all(".any");
    let _ = no_cls.query_selector_all("span.any");
}

#[test]
fn w17_query_coverage_clusters() {
    // 1. Lexer/parser edge cases: unclosed '[' and '(' in tokenize, ':host-context' without arg
    let _ = tokenize("[unclosed");
    let _ = tokenize("(unclosed");
    let _ = parse_pseudo("host-context", None);
    let _ = parse_selector_list_str(":is(div");

    // 2. Tree element_siblings & of-type pseudos
    let tree =
        crate::Tree::parse(r#"<div><b>0</b><span>1</span><i>2</i><span>3</span><b>4</b></div>"#);
    let _ = tree.query_selector_all("span:first-of-type");
    let _ = tree.query_selector_all("span:last-of-type");
    let _ = tree.query_selector_all("span:nth-of-type(2)");
    let _ = tree.query_selector_all("span:nth-last-of-type(2)");
    if let Some(mid_span) = tree.query_selector("span:nth-of-type(2)") {
        let _ = tree.element_siblings(mid_span);
    }
    let _ = tree.element_siblings(tree.root());

    // 3. Form :default and :disabled edge cases
    let form_tree = crate::Tree::parse(
        r#"
        <form>
            <button type="button" id="b_btn">btn</button>
            <button type="reset" id="b_rst">rst</button>
            <input type="text" id="i_txt">
        </form>
        <select>
            <optgroup><option id="opt_ok">ok</option></optgroup>
        </select>
        "#,
    );
    let _ = form_tree.query_selector_all(":default");
    let _ = form_tree.query_selector_all(":disabled");

    // 4. XML host document attribute matching & namespaced attr
    let mut xml = crate::Tree::parse(r#"<root><item data-X="1" ns:a="2"/></root>"#);
    xml.host_document = Some(HostDocumentKind::Xml);
    let _ = xml.query_selector_all(r#"[data-X="1"]"#);
    let _ = xml.query_selector_all(r#"[*|a="2"]"#);

    // 5. Shadow DOM / :host / :host-context / ancestor bloom
    let mut shadow_tree = crate::Tree::parse(
        r#"<section class="outer"><div id="host" class="h1  h2"></div><p id="plain"></p></section>"#,
    );
    if let Some(host) = shadow_tree.query_selector("#host") {
        let sr = shadow_tree.attach_shadow(host);
        let inner = shadow_tree.create_element("span");
        shadow_tree.append_child(sr, inner);
        let _ = shadow_tree.query_selector_all("section.outer div#host.h1");
    }

    // 6. Table column helpers edge cases (outside table, missing col/cell)
    let tbl = crate::Tree::parse(
        r#"<p id="outside">out</p><table><colgroup><col id="c1"></colgroup><tr><td id="td1">1</td></tr></table>"#,
    );
    if let (Some(out), Some(td1)) = (tbl.query_selector("#outside"), tbl.query_selector("#td1")) {
        let _ = same_table_column(&tbl, out, td1);
        let _ = cell_column_range(&tbl, td1, out);
        let _ = column_element_range(&tbl, td1, out);
    }
}

#[test]
fn w18_live_navigator_direct_helpers() {
    let tree = crate::Tree::parse(
        r#"<div id="wrap"><div>a</div><span id="mid">b</span><div>c</div>text</div>"#,
    );
    let nav = LiveNavigator(&tree);
    let mid = tree.query_selector("#mid").unwrap();
    assert_eq!(nav.type_index(mid), 1);
    assert_eq!(nav.type_last_index(mid), 1);
    assert!(nav.is_first_of_type(mid));
    assert!(nav.is_last_of_type(mid));

    let sibs = nav.element_siblings(mid);
    assert_eq!(sibs.len(), 3);

    let form_tree =
        crate::Tree::parse(r#"<form><p>x</p><button type="submit" id="sub">ok</button></form>"#);
    let sub = form_tree.query_selector("#sub").unwrap();
    assert!(form_tree.is_default(sub));

    let sel_tree =
        crate::Tree::parse(r#"<select><optgroup><option id="opt">1</option></optgroup></select>"#);
    let opt = sel_tree.query_selector("#opt").unwrap();
    assert_eq!(sel_tree.disabled_state(opt), Some(false));
}

#[test]
fn w18_matches_host_pseudo_direct() {
    let mut tree =
        crate::Tree::parse(r#"<div id="outer"><div id="host1"></div><div id="host2"></div></div>"#);
    let host1 = tree.query_selector("#host1").unwrap();
    let host2 = tree.query_selector("#host2").unwrap();
    let sr1 = tree.attach_shadow(host1);
    let sr2 = tree.attach_shadow(host2);

    let nav_sr1 = ScopedNavigator::new(LiveNavigator(&tree), sr1, Some(sr1));
    let non_host = parse_pseudo("first-child", None);
    let _ = matches_host_pseudo(&nav_sr1, host1, &non_host);

    let host_pseudo = parse_pseudo("host", None);
    assert!(!matches_host_pseudo(&nav_sr1, host2, &host_pseudo));

    let inner_host = tree.create_element("span");
    tree.append_child(sr1, inner_host);
    let inner_sr = tree.attach_shadow(inner_host);
    let nav_inner = ScopedNavigator::new(LiveNavigator(&tree), inner_sr, Some(inner_sr));
    let host_ctx = parse_pseudo("host-context", Some("div"));
    assert!(matches_host_pseudo(&nav_inner, inner_host, &host_ctx));
    let _ = sr2;
}

#[test]
fn w18_bloom_and_nested_table_col() {
    let mut tree = crate::Tree::parse(r#"<div id="el" class="a  b">hello</div>"#);
    let el = tree.query_selector("#el").unwrap();
    let text = tree.children(el)[0];

    let mut bloom = 0_u64;
    add_element_bloom(&tree, text, &mut bloom);
    add_element_bloom(&tree, el, &mut bloom);

    let bad_el = tree.create_element("span");
    tree.set_attribute_utf16(bad_el, "class", &[0xD800]);
    let mut bad_bloom = 0_u64;
    add_element_bloom(&tree, bad_el, &mut bad_bloom);
    assert_eq!(bad_bloom, u64::MAX);

    let selectors = parse_selector_list_str("* > span");
    if let Some(cx) = selectors.first() {
        let _ = required_ancestor_bloom(cx, 0);
    }

    let tbl = crate::Tree::parse(
        r#"<table><colgroup><col></colgroup><table><tr><td>x</td></tr></table><tr><td>y</td></tr></table>"#,
    );
    let _ = tbl.query_selector_all("col || td");
}

#[test]
fn w19_pseudo_and_type_selectors() {
    let tree = crate::Tree::parse(
        r#"<!doctype html><div><p id="p1">1</p><span>s</span><p id="p2">2</p><p id="p3">3</p></div>"#,
    );
    assert_eq!(tree.query_selector_all("p:first-of-type").len(), 1);
    assert_eq!(tree.query_selector_all("p:last-of-type").len(), 1);
    assert_eq!(tree.query_selector_all("p:nth-of-type(2)").len(), 1);
    assert_eq!(tree.query_selector_all("p:nth-last-of-type(2)").len(), 1);

    // :host-context without argument -> Pseudo::unknown
    assert!(tree.query_selector_all(":host-context").is_empty());
    // Unclosed pseudo argument
    let _ = tree.query_selector_all(":is(p");

    // Disabled state with optgroup/option and fieldset/legend
    let form_tree = crate::Tree::parse(
        r#"<!doctype html><form><fieldset disabled><legend><input id="in_leg"></legend><input id="in_fs"></fieldset><select><optgroup disabled><option id="opt">x</option></optgroup></select></form>"#,
    );
    assert_eq!(form_tree.query_selector_all(":disabled").len(), 4);
}

#[test]
fn w19_bulk_has_and_class_has_parts() {
    let tree = crate::Tree::parse(
        r#"<!doctype html><div class="a"><span class="b" data-x="12"></span></div><div class="a"></div>"#,
    );
    // Multiple relative selectors in :has()
    assert_eq!(tree.query_selector_all(".a:has(.b, .c)").len(), 1);
    // Non-equals attr match in class_has_parts
    assert_eq!(
        tree.query_selector_all(r#".a:has(> .b[data-x^="1"])"#)
            .len(),
        1
    );
    // Adjacent combinator in class_has_parts
    assert!(tree.query_selector_all(".a:has(+ .b)").is_empty());
    // BulkHas with empty witnesses / empty anchors / non-empty both
    assert!(tree.query_selector_all(".a:has(.missing)").is_empty());
    assert!(tree.query_selector_all(".missing:has(.b)").is_empty());
    assert_eq!(tree.query_selector_all(".a:has(.b)").len(), 1);
}
