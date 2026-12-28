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
use html5ever::interface::{NodeOrText, QuirksMode, TreeSink};
use html5ever::{ns, LocalName, QualName};

#[test]
fn cov_w9_inline_core_branches() {
    // chrome_doctype with empty system_id
    let dt = Token::DoctypeToken(html5ever::tokenizer::Doctype {
        name: Some(StrTendril::from("html")),
        public_id: None,
        system_id: Some(StrTendril::from("")),
        force_quirks: false,
    });
    let _ = chrome_doctype(dt);

    // parse_html_fragment_with_context: rcdata with \0 and selectedcontent with comment
    let textarea_ctx = QualName::new(None, ns!(html), LocalName::from("textarea"));
    let _ = parse_html_fragment_with_context("a\0b", textarea_ctx, Vec::new());

    let div_ctx = QualName::new(None, ns!(html), LocalName::from("div"));
    let _ = parse_html_fragment_with_context(
        "<select><selectedcontent>old</selectedcontent><option selected>x<!--c--></option></select>",
        div_ctx,
        Vec::new(),
    );

    // Soa text/attr_value out-of-bounds and append_to_text_span non-tail
    let mut soa = Soa::default();
    let id_a = soa.push_text_span("hello");
    let _id_b = soa.push_text_span("world");
    let _ = soa.append_to_text_span(id_a, "!");
    let _ = soa.text_at(9999);
    let _ = soa.push_attr_value_raw("v1");
    let _ = soa.attr_value_at(9999);

    // SoaSink TreeSink edge paths
    let sink = SoaTreeSink::with_capacity(0);
    let doc = sink.get_document();
    let div1 = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("div")),
        Vec::new(),
        Default::default(),
    );
    let div2 = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("div")),
        Vec::new(),
        Default::default(),
    );
    let span = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("span")),
        Vec::new(),
        Default::default(),
    );
    sink.append(&doc, NodeOrText::AppendNode(div1));
    // element (div2) has no parent -> appends to prev_element (div1)
    sink.append_based_on_parent_node(&div2, &div1, NodeOrText::AppendText(StrTendril::from("t1")));
    sink.append(&div1, NodeOrText::AppendNode(span));
    // append_before_sibling with AppendText when prev is TEXT_NODE
    sink.append_before_sibling(&span, NodeOrText::AppendText(StrTendril::from("t2")));

    // add_attrs_if_missing: empty missing, then non-empty missing
    let attr_a = html5ever::Attribute {
        name: QualName::new(None, ns!(), LocalName::from("a")),
        value: StrTendril::from("1"),
    };
    sink.add_attrs_if_missing(&div1, vec![attr_a.clone()]);
    sink.add_attrs_if_missing(&div1, vec![attr_a]);
    sink.set_quirks_mode(QuirksMode::NoQuirks);
}

#[test]
fn cov_w11_core_targeted() {
    // append_to_text_span non-tail in text_arena
    let mut soa = Soa::default();
    let id_a = soa.push_text_arena_span("hello");
    let _id_b = soa.push_text_arena_span("world");

    // SoaTreeSink: id/class interning, template, unlink, prefixed attr
    let sink = SoaTreeSink::with_capacity(0);
    let doc = sink.get_document();
    let div1 = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("div")),
        vec![
            html5ever::Attribute {
                name: QualName::new(None, ns!(), LocalName::from("id")),
                value: StrTendril::from("d1"),
            },
            html5ever::Attribute {
                name: QualName::new(None, ns!(), LocalName::from("class")),
                value: StrTendril::from("c1"),
            },
            html5ever::Attribute {
                name: QualName::new(
                    Some(html5ever::Prefix::from("xlink")),
                    ns!(xlink),
                    LocalName::from("href"),
                ),
                value: StrTendril::from("#"),
            },
        ],
        Default::default(),
    );
    let c1 = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("span")),
        Vec::new(),
        Default::default(),
    );
    let c2 = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("b")),
        Vec::new(),
        Default::default(),
    );
    sink.append(&doc, NodeOrText::AppendNode(div1));
    sink.append(&div1, NodeOrText::AppendNode(c1));
    sink.append(&div1, NodeOrText::AppendNode(c2));
    // unlink middle child c1 by re-appending it
    sink.append(&doc, NodeOrText::AppendNode(c1));
    // add_attrs_if_missing on div1 with prefixed attr
    sink.add_attrs_if_missing(
        &div1,
        vec![html5ever::Attribute {
            name: QualName::new(None, ns!(), LocalName::from("data-x")),
            value: StrTendril::from("1"),
        }],
    );

    // template element in parse_html_fragment_with_context
    let div_ctx = QualName::new(None, ns!(html), LocalName::from("div"));
    let _ = parse_html_fragment_with_context(
        "<template><span>x</span></template>",
        div_ctx,
        Vec::new(),
    );
}

#[test]
fn cov_w12_core_branches() {
    use crate::rtdom::Tree;
    let _ = Tree::parse(
        "<select><option>a</option><option>b</option><hr><optgroup><option>c</option></optgroup></select>",
    );
}

#[test]
fn cov_w13_core_extra() {
    use crate::rtdom::Tree;
    let _ = Tree::parse(
        "<select><option><span>x</span></option><datalist><option>y</option></datalist></select>",
    );
    let _ = Tree::parse("<template><div><span>z</span></div></template>");
    let mut soa = Soa::default();
    let _ = soa.attr_value_at(99);
    let _ = soa.text_at(99);
    let _ = soa.push_text_arena_span("hello");
    let _ = soa.push_text_arena_span("world");
}

#[test]
fn cov_w14_core_append_zc() {
    let mut soa = Soa::default();
    let t1 = soa.push_text_arena_span("hello");
    let _ = soa.push_text_arena_span("world");
    let _ = soa.append_to_text_span_zc(t1, "", "!", None);
}

#[test]
fn cov_w15_core_extra() {
    use crate::rtdom::Tree;
    let _ = Tree::parse("<div class='a' id='b'></div>");
    let _ = Tree::parse("<table><p>foster</p><tr><td>a</td></tr></table>");
}

#[test]
fn cov_w17_core_clusters() {
    let mut soa = Soa::default();
    let _ = soa.push_attr_value_raw("v0");
    let _ = soa.attr_value_at(9999);
    let _ = soa.push_text_span("t0");
    let _ = soa.text_at(9999);

    let sink = SoaTreeSink::with_capacity(0);
    let doc = sink.get_document();
    let div = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("div")),
        Vec::new(),
        Default::default(),
    );
    let span = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("span")),
        Vec::new(),
        Default::default(),
    );
    let p = sink.create_element(
        QualName::new(None, ns!(html), LocalName::from("p")),
        Vec::new(),
        Default::default(),
    );
    sink.append(&doc, NodeOrText::AppendNode(div));
    sink.append(&div, NodeOrText::AppendNode(span));
    sink.append(&div, NodeOrText::AppendNode(p));
    // insert_node_before on an already-attached node triggers unlink
    sink.append_before_sibling(&span, NodeOrText::AppendNode(p));

    let _ = parse_html_fragment_with_context(
        "<template><span>hi</span></template>",
        QualName::new(None, ns!(html), LocalName::from("div")),
        Vec::new(),
    );
}

#[test]
fn cov_w18_core_extra() {
    use crate::rtdom::Tree;
    let _ = Tree::parse("<select><option>a</option><hr><option>b</option></select>");
    let _ = Tree::parse(
        "<select><selectedcontent></selectedcontent><option><span>x</span></option></select>",
    );
}

#[test]
fn cov_w19_core_gaps() {
    use crate::rtdom::Tree;
    let _ = Tree::parse("<select><optgroup disabled><option>a</option></optgroup></select>");
    let _ = Tree::parse("<textarea>hello</textarea>");
    let _ = Tree::parse("<svg><a xlink:href='#x'></a></svg>");
    let soa = crate::core::Soa::default();
    let _ = soa.attr_value_at(999);
    let _ = soa.text_at(999);
}

#[test]
fn cov_w22_3_core() {
    let mut soa = Soa::default();
    let _ = soa.push_attr_val_arena_span("v1");
    assert_eq!(soa.attr_value_at(999), "");
    let _ = soa.push_text_arena_span("t1");
    assert_eq!(soa.text_at(999), "");
}
