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
fn cov_w16_native_extra() {
    let mut tree = Tree::parse("<div><span></span><p class=\"a\"></p></div>");
    let _ = tree.query_selector_all("span + p");
    let _ = tree.query_selector_all("span ~ p");
    let _ = tree.query_selector_all("p[data-nonexistent-w16]");
    let _ = tree.query_selector_all("p:not([data-x])");
}
fn cov_inline_native() {
    let mut c_upper = Complex {
        first: Compound {
            tag: Some("DIV".to_string()),
            id: Some("myid".to_string()),
            classes: vec!["cls".to_string()],
            ..Default::default()
        },
        rest: vec![(Combinator::Descendant, Compound::default())],
    };
    let _ = batch_arm_steps(&c_upper);

    let c_custom = Complex {
        first: Compound::default(),
        rest: vec![(Combinator::Column, Compound::default())],
    };
    let _ = batch_arm_steps(&c_custom);

    let mut c_many = Complex {
        first: Compound::default(),
        rest: Vec::new(),
    };
    for _ in 0..=MAX_BATCH_STEPS {
        c_many.rest.push((Combinator::Child, Compound::default()));
    }
    let _ = batch_arms(&[c_many]);

    let mut res = ArmResolution::Possible { exact: true };
    res.mark_inexact();

    let mut tree = Tree::parse("");
    let root = tree.create_element("div");
    let a = tree.create_element("span");
    let b = tree.create_element("p");
    tree.append_child(root, a);
    tree.append_child(root, b);
    let _ = tree.query_selector_all("span + p, span ~ p");
    let _ = tree.query_selector_all("div[data-nonexistent-attr]");

    let c_adj = Complex {
        first: Compound::default(),
        rest: vec![
            (Combinator::Adjacent, Compound::default()),
            (Combinator::GeneralSibling, Compound::default()),
        ],
    };
    let _ = batch_arm_steps(&c_adj);
}

#[test]
fn cov_w16_native_extra_2() {
    let mut tree = Tree::parse("<div><span></span><p class=\"a\"></p></div>");
    let _ = tree.query_selector_all("span + p");
    let _ = tree.query_selector_all("span ~ p");
    let _ = tree.query_selector_all("p[data-nonexistent-w16]");
    let _ = tree.query_selector_all("p:not([data-x])");
}

#[test]
fn cov_w14_native_extra() {
    let mut tree = Tree::parse("<html><body><div class='wrap'><span class='a'></span><p class='b'></p></div></body></html>");
    for _ in 0..4 {
        let _ = tree.query_selector_all("div.wrap span.a");
        let _ = tree.query_selector_all("span.a + p.b");
        let _ = tree.query_selector_all("span.a ~ p.b");
        let _ = tree.query_selector_all("div[data-nonexistent-attr]");
    }
}

#[test]
fn cov_w17_native_clusters() {
    let c_upper = Complex {
        first: Compound {
            tag: Some("DIV".to_string()),
            id: Some("w17id".to_string()),
            classes: vec!["w17cls".to_string()],
            ..Default::default()
        },
        rest: vec![(Combinator::Descendant, Compound::default())],
    };
    let _ = batch_arm_steps(&c_upper);

    let c_col = Complex {
        first: Compound::default(),
        rest: vec![(Combinator::Column, Compound::default())],
    };
    let _ = batch_arm_steps(&c_col);

    let mut c_many = Complex {
        first: Compound::default(),
        rest: Vec::new(),
    };
    for _ in 0..=MAX_BATCH_STEPS {
        c_many.rest.push((Combinator::Child, Compound::default()));
    }
    let _ = batch_arms(&[c_many]);

    let mut res = ArmResolution::Possible { exact: true };
    res.mark_inexact();

    let mut tree = Tree::parse("<div><span></span><p class='b'></p></div>");
    let _ = tree.soa_snapshot();
    let _ = tree.query_selector_all("span + p.b, span ~ p.b");
    let _ = tree.query_selector_all("div[data-nonexistent-w17]");
}

#[test]
fn cov_w19_native_gaps() {
    let mut tree = Tree::parse("<div class='parent'><span></span><p class='b'></p></div>");
    let _ = tree.query_selector_all(".parent .b");
    let _ = tree.query_selector_all("span + p.b");
    let _ = tree.query_selector_all("span ~ p.b");
    let _ = tree.soa_snapshot();
    let _ = tree.query_selector_all("div[data-nonexistent-w19]");
}

#[test]
fn cov_native_w22_2() {
    let tree = Tree::parse(
        "<!doctype html><html><body><div><em>0</em><span class='a'>1</span><p class='b'>2</p></div></body></html>",
    );
    let _ = tree.soa_snapshot();
    for sel in ["em + span", "em ~ p", "span[data-nonexistent]"] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        for _ in 0..4 {
            let _ = cs.select(&tree, None);
        }
    }
}
