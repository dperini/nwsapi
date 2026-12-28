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
fn cov_inline_prepared() {
    let mut v = Vec::new();
    let mut sink = SoaSink::Collect(&mut v);
    sink.reserve(32);

    let mut tree = Tree::parse("");
    let root = tree.create_element("section");
    let mid = tree.create_element("div");
    let s1 = tree.create_element("span");
    let s2 = tree.create_element("em");
    let s3 = tree.create_element("p");
    tree.set_attribute(s3, "id", "target");
    tree.set_attribute(s3, "class", "alpha beta");
    tree.append_child(root, mid);
    tree.append_child(mid, s1);
    tree.append_child(mid, s2);
    tree.append_child(mid, s3);

    let _ = tree.query_selector_all("#target");
    let _ = tree.query_selector_all(".alpha");
    let _ = tree.query_selector_all("p.alpha");
    let _ = tree.query_selector_all("p:not(.gamma)");
    let _ = tree.query_selector_all("section p");
    let _ = tree.query_selector_all("div > p");
    let _ = tree.query_selector_all("em + p");
    let _ = tree.query_selector_all("span ~ p");
}

#[test]
fn cov_inline_prepared_soa_and_has() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <section id='sec'><div id='wrap' class='w1' data-present='1'>\
         <span class='a'>1</span><em class='b'>2</em><p id='target' class='alpha beta'>3</p>\
         </div></section></body></html>",
    );
    let mut tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();

    let _ = tree.query_selector_all("div:has(span)");
    let _ = tree.query_selector_all("div:has(> span)");
    let _ = tree.query_selector_all("span:has(+ em)");
    let _ = tree.query_selector_all("span:has(~ p)");
    let _ = tree.query_selector_all("div:has(span.a)");
    let _ = tree.query_selector_all("div:has(#target)");
    let _ = tree.query_selector_all("div:has(em.b)");
    let _ = tree.query_selector_all("div:has(> p.missing)");
    let _ = tree.query_selector_all("div[data-present]");
    let _ = tree.query_selector_all("div[data-missing]");
    let _ = tree.query_selector_all("p.missing_cls");
    let _ = tree.query_selector_all("#missing_id");
    let _ = tree.query_selector_all("div:not(.missing_cls)");
    let _ = tree.query_selector_all("section > p");
    let _ = tree.query_selector_all("article p");

    let wrap = tree.by_id(None, "wrap")[0];
    let _ = tree.query_selector("span");
    let _ = tree.matches(wrap, "section > div");
    let _ = html.len();
}

#[test]
fn cov_inline_prepared_large_subtree_and_edge_cases() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <svg><rect id='svgrect' data-svg='1'/></svg>\
         <section id='outer' class='oc'><div id='big' class='bc'>",
    );
    for i in 0..40 {
        html.push_str(&format!("<span class='sc{}'>{}</span>", i % 5, i));
    }
    html.push_str(
        "<p id='p1' class='sc0'>p1</p>\
         <em id='e1' class='sc1'>e1</em>\
         </div></section>\
         <div id='empty_div' class='ec'><span>only</span></div>\
         <p id='other_p'>other</p>\
         </body></html>",
    );

    let tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();

    // Large subtree (span > 32) :has() paths
    let _ = tree.query_selector_all("div:has(em)");
    let _ = tree.query_selector_all("div:has(.sc1)");
    let _ = tree.query_selector_all("div:has(span.sc0)");
    let _ = tree.query_selector_all("div:has(p#p1)");
    let _ = tree.query_selector_all("div:has(b)");
    let _ = tree.query_selector_all("div:has(.ec)");
    let _ = tree.query_selector_all("div:has(span.missing_cls)");
    let _ = tree.query_selector_all("div:has(span[data-missing])");
    let _ = tree.query_selector_all("div:has(span:not(.missing_not))");

    // Repeated query_selector for last_first cache hit
    let _ = tree.query_selector("p#p1");
    let _ = tree.query_selector("p#p1");

    // ID candidate misses & non-matching parent
    let _ = tree.query_selector_all("#does_not_exist");
    let _ = tree.query_selector_all("article > #p1");
    let _ = tree.query_selector_all("section > #p1");

    // Non-HTML elements (svg) + attr + nth-child + ancestor bloom
    let _ = tree.query_selector_all("[data-svg]");
    let _ = tree.query_selector_all("p:nth-child(2n+1)");
    let _ = tree.query_selector_all(".oc .bc p.sc0");
}

#[test]
fn cov_inline_prepared_fast_paths_and_empty() {
    let mut html = String::from("<!doctype html><html><body><div id='wrap'>");
    for i in 0..30 {
        html.push_str(&format!("<div class='common_lo'>d{i}</div>"));
    }
    html.push_str("<div id='rare_div' class='rare_cls'>r</div>");
    for i in 0..70 {
        html.push_str(&format!("<span class='c{i}'>s{i}</span>"));
    }
    html.push_str("<div class='c68'>hi_div</div>");
    html.push_str("<p class='pcls' data-x='1'>p1</p><p class='pcls'>p2</p>");
    html.push_str("</div></body></html>");

    let tree = Tree::parse(&html);
    let root = tree.root();
    let _ = tree.soa_snapshot();

    // FastPlan::IdOnly + query_selector
    let _ = tree.query_selector_all("#rare_div");
    let _ = tree.query_selector("#rare_div");
    let _ = tree.query_selector("#no_such_id");

    // TagClass: c_slice < t_slice and t_slice <= c_slice, both lo and hi, plus None
    let _ = tree.query_selector_all("div.rare_cls");
    let _ = tree.query_selector("div.rare_cls");
    let _ = tree.query_selector("div.common_lo");
    let _ = tree.query_selector("div.c68");
    let _ = tree.query_selector("div.c69");

    // Empty PreparedList
    let empty_ps = PreparedList::with_positions(Vec::new(), None, 0);
    let _ = empty_ps.compute_first_from(&tree, root, None);

    // Repeated query_selector for last_first cache hit
    let _ = tree.query_selector("p.pcls");
    let _ = tree.query_selector("p.pcls");

    // NthChild variants in SOA SIMD with early exit (query_selector)
    let _ = tree.query_selector("span:nth-child(2n+1)");
    let _ = tree.query_selector("span:nth-child(2n)");
    let _ = tree.query_selector("span:nth-child(3n+1)");
    let _ = tree.query_selector("p.pcls:nth-child(2n+1)");
    let _ = tree.query_selector("p.pcls:nth-child(2n)");
    let _ = tree.query_selector("p.pcls:nth-child(3n+1)");
    let _ = tree.query_selector("p.pcls[data-x]");
}

#[test]
fn cov_inline_prepared_svg_and_many_tags() {
    // Include <svg> so has_non_html_elements is true, exercising non-fast-plan SOA & document_id_seed
    let mut html = String::from(
        "<!doctype html><html><body><svg><rect id='r1'/></svg>\
         <section id='s1'><div><p id='p1'>1</p><p id='p2'>2</p></div></section>",
    );
    // Create > 255 distinct tags to exercise tag_id >= 255 in TagCombTag
    for i in 0..260 {
        html.push_str(&format!("<xtag{i}><span>{i}</span></xtag{i}>"));
    }
    html.push_str("</body></html>");

    let tree = Tree::parse(&html);
    let _ = tree.query_selector_all("article > #missing_id");
    let _ = tree.query_selector_all("article > #p1");
    let _ = tree.query_selector_all("section p");
    let _ = tree.query_selector("section p");
    let _ = tree.query_selector_all("div > p");
    let _ = tree.query_selector("div > p");
    let _ = tree.query_selector_all("p + p");
    let _ = tree.query_selector("p + p");
    let _ = tree.query_selector_all("p ~ p");
    let _ = tree.query_selector("p ~ p");

    let _ = tree.soa_snapshot();
    let _ = tree.query_selector_all("xtag258 > span");
    let _ = tree.query_selector("xtag258 > span");
    let _ = tree.query_selector_all("xtag258 span");
    let _ = tree.query_selector("xtag258 span");
}

#[test]
fn cov_inline_prepared_tag_comb_tag_and_positions() {
    let mut tree = Tree::parse(
        "<!doctype html><html><body><div><em><span>a</span></em><b>x</b><span>c</span></div></body></html>",
    );
    let snap = tree.soa_snapshot();
    if let Some(tid) = snap.tags.get("span") {
        let cs = crate::rtdom::query::CompiledSelector::parse("div > span").unwrap();
        let ps = &cs.0;
        let root = tree.root();
        for comb in [
            FastComb::Child,
            FastComb::Adjacent,
            FastComb::Descendant,
            FastComb::GeneralSibling,
        ] {
            ps.resolved_fast.set(ResolvedFastPlan {
                tree_uid: tree.uid,
                version: tree.version,
                snap_ptr: std::rc::Rc::as_ptr(&snap) as usize,
                kind: ResolvedFastKind::TagCombTag {
                    anc_tid: 70_000,
                    comb,
                    subj_tid: tid,
                },
            });
            let _ = ps.try_select_fast_plan(&tree, root);
            let _ = ps.try_first_fast_plan(&tree, root);
        }
    }

    let arm1 = std::rc::Rc::new(PreparedList::with_positions(
        Vec::new(),
        Some(Vec::new().into_boxed_slice()),
        0,
    ));
    let arm2 = std::rc::Rc::new(PreparedList::with_positions(Vec::new(), None, 0));
    let _ = PreparedList::join(&[arm1, arm2]);
}

#[test]
fn cov_inline_prepared_nth_and_scoped_fast_plans() {
    let html = "<!doctype html><html><body>\
        <section id='s1' class='sc'>\
          <div id='d1' class='dc'>\
            <span class='c1'>1</span>\
            <span class='c2'>2</span>\
            <span class='c1 c2'>3</span>\
            <p id='p1' class='pc' data-a='1'>p</p>\
          </div>\
        </section>\
        </body></html>";
    let tree = Tree::parse(html);
    let _ = tree.soa_snapshot();

    // nth-child fast paths (2n+1, 2n, 3)
    let _ = tree.query_selector_all(".c1:nth-child(2n+1)");
    let _ = tree.query_selector_all(".c2:nth-child(2n)");
    let _ = tree.query_selector_all(".c1:nth-child(3)");
    let _ = tree.query_selector(".c1:nth-child(2n+1)");
    let _ = tree.query_selector(".c2:nth-child(2n)");

    let sec = tree.by_id(None, "s1")[0];
    let _ = tree.matches(sec, "section.sc, article.missing");

    // FastPlan::General & TagWithClass
    let _ = tree.query_selector_all("p.pc[data-a='1']");
    let _ = tree.query_selector_all("p.pc");
    let _ = tree.query_selector("p.pc");
    let _ = tree.query_selector_all("#nonexistent_id_xyz");
    let _ = tree.query_selector("#nonexistent_id_xyz");
}

#[test]
fn cov_inline_prepared_w16_5_clusters() {
    let mut html = String::from(
        "<!doctype html><html><body>\
         <section id='s1'><div id='d1'>",
    );
    for i in 0..40 {
        html.push_str(&format!("<span class='c{}'>{}</span>", i % 4, i));
    }
    html.push_str(
        "</div><div id='d2'><b class='c1'>b</b></div></section>\
         <p id='outside'>out</p>\
         </body></html>",
    );
    let tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();

    // Large subtree :has() with tag + class postings and early break
    let _ = tree.query_selector_all("div:has(b.c1)");
    let _ = tree.query_selector_all("div:has(span.c0)");
    let _ = tree.query_selector_all("div:has(article)");

    // Scoped matches / query_selector
    let s1 = tree.by_id(None, "s1")[0];
    for sel in ["div > span.c1", "#outside", "#nonexistent_id_999"] {
        let _ = tree.matches(s1, sel);
        let _ = tree.query_selector(sel);
        let _ = tree.query_selector_all(sel);
    }

    // Empty tag fast plan (tag not in document)
    let _ = tree.query_selector("nonexistenttag");
    let _ = tree.query_selector("nonexistenttag > span");
}

#[test]
fn cov_inline_prepared_w17_4_clusters() {
    // 1. ScratchHandles::reserve when capacity >= cap (L28)
    let mut v = Vec::with_capacity(64);
    let mut sink = SoaSink::Collect(&mut v);
    sink.reserve(64);
    sink.reserve(16);

    // 2. :not(.nonexistent_cls), [data-absent-attr], Combinator::Column (col || td)
    let html_small = "<!doctype html><html><body>\
        <table><colgroup><col></colgroup><tbody><tr><td>cell</td></tr></tbody></table>\
        <div class='present' data-present='1'>text</div>\
        </body></html>";
    let tree_small = Tree::parse(html_small);
    let _ = tree_small.soa_snapshot();
    let _ = tree_small.query_selector_all("div:not(.nonexistent_cls)");
    let _ = tree_small.query_selector_all("div[data-absent-attr]");
    let _ = tree_small.query_selector_all("col || td");

    // 3. div:has(span) where div has 40 <em> children and <span> exists outside div (L571-572, L596)
    let mut html_has = String::from("<!doctype html><html><body><div>");
    for i in 0..40 {
        html_has.push_str(&format!("<em>{i}</em>"));
    }
    html_has.push_str("</div><span>outside</span></body></html>");
    let tree_has = Tree::parse(&html_has);
    let _ = tree_has.soa_snapshot();
    let _ = tree_has.query_selector_all("div:has(span)");

    // 4. Overflow tags, ids, and > 130 distinct classes (!snap.tags.is_exact(), !snap.ids.is_exact(), !snap.classes.is_exact_128())
    let mut html_overflow = String::from("<!doctype html><html><body>");
    for i in 0..300 {
        html_overflow.push_str(&format!("<t{i} id='id{i}' class='c{i}'>x</t{i}>"));
    }
    html_overflow.push_str("</body></html>");
    let tree_overflow = Tree::parse(&html_overflow);
    let _ = tree_overflow.soa_snapshot();
    let _ = tree_overflow.query_selector_all("t0");
    let _ = tree_overflow.query_selector_all("body > t0");
    let _ = tree_overflow.query_selector_all("#id0");
    let _ = tree_overflow.query_selector_all("body > #id0");
    let _ = tree_overflow.query_selector_all(".c0");
    let _ = tree_overflow.query_selector_all("body > .c0");
    let _ = tree_overflow.query_selector_all("body > :not(.c0)");
}

fn parse_pl(s: &str) -> std::rc::Rc<PreparedList> {
    Tree::parse("").compile_selector(s).unwrap().0
}

#[test]
fn cov_w18_compile_soa_pred_and_chain_direct() {
    // 1. Non-scalar UTF-16 tag (!snap.tags.is_exact() -> L326)
    let mut html_tags = String::from("<!doctype html><html><body>");
    for i in 0..270 {
        html_tags.push_str(&format!("<t{i}>x</t{i}>"));
    }
    html_tags.push_str("<xtag260 class='rare'>1</xtag260><xtag260>2</xtag260></body></html>");
    let tree_tags = Tree::parse(&html_tags);
    let snap_tags = tree_tags.soa_snapshot();
    let _ = tree_tags.query_selector_all("xtag260.rare");
    let ps_tag = parse_pl("t0");
    let _ = compile_soa_pred(&ps_tag.selectors[0].first, &snap_tags);

    // 2. Non-scalar UTF-16 id (!snap.ids.is_exact() -> L341)
    let mut html_ids = String::from("<!doctype html><html><body>");
    for i in 0..270 {
        html_ids.push_str(&format!("<div id='id{i}'>x</div>"));
    }
    html_ids.push_str("</body></html>");
    let mut tree_ids = Tree::parse(&html_ids);
    let div_id = tree_ids.query_selector("div").unwrap();
    tree_ids.set_attribute_utf16(div_id, "id", &[0xD800]);
    let snap_ids = tree_ids.soa_snapshot();
    let ps_id = parse_pl("#id0");
    let _ = compile_soa_pred(&ps_id.selectors[0].first, &snap_ids);

    // 3. > 135 distinct classes (!snap.classes.is_exact_128() -> L352, L370)
    let mut html_cls = String::from("<!doctype html><html><body>");
    for i in 0..140 {
        html_cls.push_str(&format!("<div class='c{i}'>x</div>"));
    }
    html_cls.push_str("</body></html>");
    let tree_cls = Tree::parse(&html_cls);
    let snap_cls = tree_cls.soa_snapshot();
    let ps_cls = parse_pl(".c0");
    assert!(compile_soa_pred(&ps_cls.selectors[0].first, &snap_cls).is_none());
    let ps_not_cls = parse_pl(":not(.c0)");
    assert!(compile_soa_pred(&ps_not_cls.selectors[0].first, &snap_cls).is_none());

    // 4. :not(.absent) (L375), [data-absent] (L389), col || td (L446, L531), eval_soa_chain_at false (L491)
    let tree_small = Tree::parse(
        "<!doctype html><html><body><section></section><div class='a' data-x='1'><span></span></div></body></html>",
    );
    let snap_small = tree_small.soa_snapshot();
    let ps_not_absent = parse_pl(":not(.absent)");
    assert!(matches!(
        compile_soa_pred(&ps_not_absent.selectors[0].first, &snap_small),
        Some(Ok(_))
    ));
    let ps_attr_absent = parse_pl("[data-absent]");
    assert!(matches!(
        compile_soa_pred(&ps_attr_absent.selectors[0].first, &snap_small),
        Some(Err(()))
    ));

    let ps_col = parse_pl("col || td");
    assert!(compile_soa_chain(&ps_col.selectors[0], &snap_small).is_none());
    let ps_has_col = parse_pl(":has(col || td)");
    if let Some(crate::rtdom::query::Pseudo::Has(rels)) =
        ps_has_col.selectors[0].first.pseudos.first()
    {
        assert!(compile_soa_has_rels(rels.as_slice(), &snap_small).is_none());
    }

    let ps_chain = parse_pl("section span");
    if let Some(Ok(chain)) = compile_soa_chain(&ps_chain.selectors[0], &snap_small) {
        let span_tid = snap_small.tags.get("span").unwrap();
        let span_d = snap_small.tag_posting(span_tid)[0] as usize;
        let _ = eval_soa_chain_at(&snap_small, span_d, &chain, 0);
    }
}

#[test]
fn cov_w18_eval_soa_has_any_warm_postings() {
    let mut html = String::from("<!doctype html><html><body><div id='no'>");
    for i in 0..40 {
        html.push_str(&format!("<em>{i}</em>"));
    }
    html.push_str("</div><div id='yes'>");
    for i in 0..40 {
        html.push_str(&format!("<em>{i}</em>"));
    }
    html.push_str("<span class='w'>in</span></div></body></html>");

    let tree = Tree::parse(&html);
    let snap = tree.soa_snapshot();
    let span_tid = snap.tags.get("span").unwrap();
    let (cls_lo, _) = snap.classes.get_bit_128("w").unwrap();
    let cls_bit = cls_lo.trailing_zeros();
    let _ = snap.tag_posting(span_tid);
    let _ = snap.class_posting(cls_bit as usize);

    let ps = parse_pl(":has(span.w)");
    if let Some(crate::rtdom::query::Pseudo::Has(rels)) = ps.selectors[0].first.pseudos.first() {
        let has_rels = compile_soa_has_rels(rels.as_slice(), &snap).unwrap();
        let div_tid = snap.tags.get("div").unwrap();
        let div_slice = snap.tag_posting(div_tid);
        assert!(!eval_soa_has_any(&snap, div_slice[0] as usize, &has_rels));
        assert!(eval_soa_has_any(&snap, div_slice[1] as usize, &has_rels));
    }
}

#[test]
fn cov_w18_query_selector_first_and_scoped() {
    let tree = Tree::parse(
        "<!doctype html><html><body><section id='sub'><p></p><em></em><span data-x='1'>1</span><span>2</span><span>3</span></section><div id='outside'></div></body></html>",
    );
    let _ = tree.soa_snapshot();
    assert!(tree.query_selector("span[data-x]").is_some());
    assert!(tree.query_selector("span:nth-child(2n+1)").is_some());
    assert!(tree.query_selector("span:nth-child(2n)").is_some());
    assert!(tree.query_selector("span:nth-child(3)").is_some());
    assert!(tree.query_selector("section span").is_some());
    assert!(tree.query_selector("em ~ span").is_some());

    let sub_root = tree.get_element_by_id("sub").unwrap();
    let ps_missing = parse_pl("#missing");
    assert!(ps_missing.select_from(&tree, sub_root).is_empty());
    let ps_outside = parse_pl("section #outside");
    assert!(ps_outside.select_from(&tree, sub_root).is_empty());

    let ps_empty = PreparedList::join(&[]);
    let root = tree.root();
    assert!(ps_empty.select_uncached_from(&tree, root).is_empty());
    assert!(ps_empty.first_uncached_from(&tree, root, None).is_none());
    assert!(ps_empty.first_from(&tree, root, None).is_none());

    let ps_span = parse_pl("span");
    let _ = ps_span.first_from(&tree, root, None);
    let _ = ps_span.first_from(&tree, root, None);
}

#[test]
fn cov_w19_3_clusters() {
    // 1. Non-scalar UTF-16 tag & id (!snap.tags.is_exact(), !snap.ids.is_exact())
    let mut tree_u16 = Tree::parse(
        "<!doctype html><html><body><div id='a' class='c'><span>1</span></div></body></html>",
    );
    let div_el = tree_u16.query_selector("div").unwrap();
    tree_u16.set_attribute_utf16(div_el, "id", &[0xD800]);
    let snap_u16 = tree_u16.soa_snapshot();
    for sel in [
        "div",
        "#a",
        "div[class]",
        "div:not(.missing)",
        "div:nth-child(1)",
        "body > div",
        "div span",
    ] {
        let _ = tree_u16.query_selector_all(sel);
        let _ = tree_u16.query_selector(sel);
    }
    let ps_u16 = parse_pl("div");
    let _ = compile_soa_pred(&ps_u16.selectors[0].first, &snap_u16);

    // 2. Non-exact classes (!snap.classes.is_exact_128()) for ClassOnly & TagNotClass
    let mut html_cls = String::from("<!doctype html><html><body>");
    for i in 0..140 {
        html_cls.push_str(&format!("<div class='c{i}'>x</div>"));
    }
    html_cls.push_str("</body></html>");
    let tree_cls = Tree::parse(&html_cls);
    let _ = tree_cls.soa_snapshot();
    let _ = tree_cls.query_selector_all(".c0");
    let _ = tree_cls.query_selector_all("div:not(.c0)");

    // 3. TagWithClass c_slice < t_slice and TagCombTag (Child, Adjacent, Descendant, GeneralSibling)
    let mut html_fast = String::from("<!doctype html><html><body><section>");
    for i in 0..20 {
        html_fast.push_str(&format!("<div><p class='p{i}'>p</p></div>"));
    }
    html_fast.push_str("<div class='rare_div'><span>s1</span><em>e</em><span>s2</span></div>");
    html_fast.push_str("</section></body></html>");
    let tree_fast = Tree::parse(&html_fast);
    let _ = tree_fast.soa_snapshot();
    for sel in [
        "div.rare_div",
        "div > span",
        "span + em",
        "section span",
        "span ~ span",
        "article > span",
    ] {
        let _ = tree_fast.query_selector_all(sel);
        let _ = tree_fast.query_selector(sel);
    }

    // 4. Descendant/NthChild/Bloom with query_selector early exit
    let _ = tree_fast.query_selector("section p:nth-child(1)");
    let _ = tree_fast.query_selector("section p:nth-child(2n+1)");
    let _ = tree_fast.query_selector("section p:nth-child(2n)");
    let _ = tree_fast.query_selector(".rare_div span");
}

#[test]
fn cov_inline_prepared_w20_2_clusters() {
    // 1. L1952-1955 & L2298..2315: >255 distinct tags + rare class
    let mut html_tags = String::from("<!doctype html><html><body>");
    for i in 0..266 {
        html_tags.push_str(&format!("<t{i}></t{i}>"));
    }
    html_tags.push_str("<xtag260 class=\"rare\">1</xtag260><xtag260>2</xtag260></body></html>");
    let tree_tags = Tree::parse(&html_tags);
    let snap_tags = tree_tags.soa_snapshot();
    let _ = snap_tags.tag_postings_csr();
    let _ = snap_tags.class_postings_csr();
    let cs_tag = crate::CompiledSelector::parse("xtag260.rare").unwrap();
    let _ = cs_tag
        .0
        .try_select_soa_simd_with_snap(&tree_tags, None, &snap_tags);
    let _ = cs_tag.0.try_select_fast_plan(&tree_tags, tree_tags.root());
    for _ in 0..4 {
        assert_eq!(cs_tag.select(&tree_tags, None).len(), 1);
        assert!(cs_tag.first(&tree_tags, None).is_some());
    }

    // 2. L1466-1650: try_visit_soa_simd_with_snap
    let tree_nth = Tree::parse(
        "<!doctype html><html><body><div><em>0</em><span data-x=\"1\">a</span><span data-x=\"1\">b</span><span>c</span><span class=\"nope\">d</span></div></body></html>",
    );
    let snap_nth = tree_nth.soa_snapshot();
    let _ = snap_nth.tag_postings_csr();
    let _ = snap_nth.class_postings_csr();
    let div_scope = tree_nth.query_selector("div").unwrap();
    for sel in [
        "span[data-x]",
        "span:not(.nope)",
        "span:nth-child(2n+1)",
        "span:nth-child(2n)",
        "span:nth-child(3)",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let mut sink_out = Vec::new();
        let _ = cs.0.try_visit_soa_simd_with_snap(
            &tree_nth,
            Some(div_scope),
            &snap_nth,
            &mut SoaSink::Collect(&mut sink_out),
        );
        let mut first_out = None;
        let _ = cs.0.try_visit_soa_simd_with_snap(
            &tree_nth,
            Some(div_scope),
            &snap_nth,
            &mut SoaSink::First(&mut first_out),
        );
    }
    for sel in [
        "div span[data-x]",
        "div span:not(.nope)",
        "div span:nth-child(2n+1)",
        "div span:nth-child(2n)",
        "div span:nth-child(3)",
        "div > span",
        "em + span",
        "em ~ span",
        "div span",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let mut sink_out = Vec::new();
        let _ = cs.0.try_visit_soa_simd_with_snap(
            &tree_nth,
            None,
            &snap_nth,
            &mut SoaSink::Collect(&mut sink_out),
        );
        let mut first_out = None;
        let _ = cs.0.try_visit_soa_simd_with_snap(
            &tree_nth,
            None,
            &snap_nth,
            &mut SoaSink::First(&mut first_out),
        );
        for _ in 0..4 {
            let _ = cs.select(&tree_nth, None);
            assert!(cs.first(&tree_nth, None).is_some());
        }
    }

    // 3. L326, L1055, L1751..1865: fallback tags/ids + >128 classes + resolve_fast_kind_slow
    let mut html_fb = String::from("<!doctype html><html><body><div id=\"myid\">");
    for i in 0..140 {
        html_fb.push_str(&format!("<span class=\"c{i}\" data-x=\"1\">s</span>"));
    }
    html_fb.push_str("</div></body></html>");
    let tree_fb = Tree::parse(&html_fb);
    let mut snap_fb = tree_fb.soa_snapshot();
    tree_fb.qcache.borrow_mut().soa = Default::default();
    if let Some(snap_mut) = std::rc::Rc::get_mut(&mut snap_fb) {
        snap_mut.tags.mark_fallback();
        snap_mut.ids.mark_fallback();
    }
    for sel in [
        "div span",
        "#myid",
        ".c135",
        "span",
        "span.c135",
        "span[data-x]",
        "span:not(.c135)",
        "span:nth-child(2n+1)",
        "div > span",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let _ = cs.0.resolve_fast_kind_slow(&tree_fb, &snap_fb, 0);
        let _ = cs.0.try_select_soa_simd_with_snap(&tree_fb, None, &snap_fb);
    }

    // 4. L595-618: warm tag_postings_csr and class_postings, then :has(#id) and :has(span.hit) with span > 32
    let mut html_has = String::from("<!doctype html><html><body><div>");
    for _ in 0..40 {
        html_has.push_str("<p>x</p>");
    }
    html_has
        .push_str("<span id=\"hasid\" class=\"hit\">y</span></div><div><em/></div></body></html>");
    let tree_has = Tree::parse(&html_has);
    let snap_has = tree_has.soa_snapshot();
    let _ = snap_has.tag_postings_csr();
    let _ = snap_has.class_postings_csr();
    let cs_has_id = crate::CompiledSelector::parse("div:has(#hasid)").unwrap();
    let cs_has_tag_cls = crate::CompiledSelector::parse("div:has(span.hit)").unwrap();
    let _ = cs_has_id
        .0
        .try_select_soa_simd_with_snap(&tree_has, None, &snap_has);
    let _ = cs_has_tag_cls
        .0
        .try_select_soa_simd_with_snap(&tree_has, None, &snap_has);
    for _ in 0..4 {
        assert_eq!(cs_has_id.select(&tree_has, None).len(), 1);
        let _ = cs_has_id.first(&tree_has, None);
        assert_eq!(cs_has_tag_cls.select(&tree_has, None).len(), 1);
        let _ = cs_has_tag_cls.first(&tree_has, None);
    }

    // 5. L2720-2723: visit_selected with scope and positions == None
    let tree_visit = Tree::parse(
        "<!doctype html><html><body><div id=\"scope\"><span>a</span><span>b</span></div><span>c</span></body></html>",
    );
    let scope_div = tree_visit.get_element_by_id("scope").unwrap();
    let cs_visit = crate::CompiledSelector::parse(":scope > span").unwrap();
    let mut count = 0usize;
    cs_visit.0.visit_selected(
        &tree_visit,
        tree_visit.root(),
        Some(scope_div),
        None,
        |_| {
            count += 1;
            false
        },
    );
    assert_eq!(count, 2);
}

#[test]
fn cov_inline_prepared_extra_paths() {
    // 1. Namespace != Default in compile_soa_pred (line 326)
    let tree_ns = Tree::parse("<!doctype html><html><body><div><span>a</span></div></body></html>");
    let snap_ns = tree_ns.soa_snapshot();
    let ps_ns = parse_pl("*|div");
    assert!(compile_soa_pred(&ps_ns.selectors[0].first, &snap_ns).is_none());

    // 2. id_is_candidate miss and mismatch (lines 918, 924)
    let tree_id = Tree::parse("<!doctype html><html><body><span id='x'></span></body></html>");
    let cs_id_missing = crate::CompiledSelector::parse("div#missing").unwrap();
    assert!(cs_id_missing.select(&tree_id, None).is_empty());
    let cs_id_wrong_tag = crate::CompiledSelector::parse("div#x").unwrap();
    assert!(cs_id_wrong_tag.select(&tree_id, None).is_empty());

    // 3. try_select_soa_simd_with_snap: attr_presence, neg_cls_lo64, nth-child odd/even/custom (lines 1466, 1495, 1502, 1511)
    let mut html_simd = String::from("<!doctype html><html><body>");
    for i in 0..80 {
        let attr = if i % 2 == 0 { " data-x='1'" } else { "" };
        let cls = if i % 3 == 0 { "a b" } else { "a" };
        html_simd.push_str(&format!("<div class='{cls}'{attr}>{i}</div>"));
    }
    html_simd.push_str("</body></html>");
    let tree_simd = Tree::parse(&html_simd);
    let snap_simd = tree_simd.soa_snapshot();
    for sel in [
        ".a[data-x]",
        ".a:not(.b)",
        ".a:nth-child(odd)",
        ".a:nth-child(even)",
        ".a:nth-child(3n+1)",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let res =
            cs.0.try_select_soa_simd_with_snap(&tree_simd, None, &snap_simd);
        assert!(res.is_some());
        assert!(!cs.select(&tree_simd, None).is_empty());
    }

    // 4. Descendant and GeneralSibling with :has() and >64 tags
    let mut html_tags = String::from("<!doctype html><html><body>");
    for i in 0..70 {
        html_tags.push_str(&format!("<t{i}></t{i}>"));
    }
    html_tags.push_str("<t68><p></p></t68><t68></t68><p></p></body></html>");
    let tree_tags = Tree::parse(&html_tags);
    for sel in ["t68 p", "t68 ~ p", "t68 > p", "t68 + p"] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        assert!(!cs.select(&tree_tags, None).is_empty());
        let _ = cs.first(&tree_tags, None);
    }
}

#[test]
fn cov_inline_prepared_nth_first_and_overflow_tag_pair() {
    let mut html = String::from("<!doctype html><html><body><ul>");
    for i in 0..8 {
        html.push_str(&format!("<li class=\"a\">item{i}</li>"));
    }
    html.push_str("</ul></body></html>");
    let tree = Tree::parse(&html);
    for sel in [
        ".a:nth-child(odd)",
        ".a:nth-child(even)",
        ".a:nth-child(3n+1)",
        ".a:nth-child(50n+49)",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let _ = cs.first(&tree, None);
    }

    // Overflow tag_id >= 64 with non-matching leading `p` before matching `t68`.
    let mut html_tags = String::from("<!doctype html><html><body><p>lead</p>");
    for i in 0..70 {
        html_tags.push_str(&format!("<t{i}></t{i}>"));
    }
    html_tags.push_str("<t68><p>desc</p></t68><t68></t68><p>sib</p></body></html>");
    let tree_tags = Tree::parse(&html_tags);
    for sel in ["t68 p", "t68 ~ p"] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        assert_eq!(cs.select(&tree_tags, None).len(), 1);
        assert!(cs.first(&tree_tags, None).is_some());
    }
}

#[test]
fn cov_inline_prepared_final_branches() {
    // 1. Cold CompiledSelector #id miss (L913) & tag-mismatch (L919)
    let tree_cold =
        Tree::parse("<!doctype html><html><body><div id='existing_div_id'>x</div></body></html>");
    let cs_miss = crate::CompiledSelector::parse("div#missing_cold_id").unwrap();
    assert!(cs_miss.select(&tree_cold, None).is_empty());
    let cs_mismatch = crate::CompiledSelector::parse("span#existing_div_id").unwrap();
    assert!(cs_mismatch.select(&tree_cold, None).is_empty());
    let cs_hit = crate::CompiledSelector::parse("div#existing_div_id").unwrap();
    assert_eq!(cs_hit.select(&tree_cold, None).len(), 1);

    // 2. PreparedList::with_positions native-unsupported arms + compile_soa_has_rels custom comb
    let mut ext = crate::SelectorExtensions::default();
    let _ = ext.register_combinator('^', |_, node, visit| visit(node));
    let _ = ext.compile(":host(.a)");
    let _ = ext.compile("div ^ span");
    let has_custom = ext.compile("div:has(^ span)").unwrap();
    let mut tree_warm =
        Tree::parse("<!doctype html><html><body><div><span>x</span></div></body></html>");
    let _ = tree_warm.soa_snapshot();
    let _ = has_custom.select(&tree_warm, None);

    // 3. Direct try_select_fast_plan & try_first_fast_plan across TagNotClass, TagNthChild, TagCombTag
    let mut html = String::from("<!doctype html><html><body>");
    for i in 0..70 {
        html.push_str(&format!("<t{i} class='c{i}'></t{i}>"));
    }
    html.push_str(
        "<em class='c0'>lo</em><em class='c68'>hi</em>\
         <b class='c0'>b0</b><b class='c68'>b68</b>\
         <ul><li>a</li><li>b</li><li>c</li></ul>\
         <t68><div><b><span>deep</span></b></div></t68>\
         <t68></t68><em>x</em><b>y</b><span>sib</span>\
         <t4><div><span>fp</span></div></t4>\
         <t4></t4><div></div><span>fpsib</span>\
         </body></html>",
    );
    let tree = Tree::parse(&html);
    let _ = tree.soa_snapshot();
    let root = tree.root();

    for sel in [
        "#rare_missing_id",
        ".c0",
        "em",
        "em.c0",
        "em.c68",
        "em[data-present]",
        "em:not(.c0)",
        "em:not(.c68)",
        "b:not(.c0)",
        "b:not(.c68)",
        "li:nth-child(odd)",
        "li:nth-child(even)",
        "li:nth-child(3n+1)",
        "li:nth-child(99)",
        "t68 span",
        "t68 ~ span",
        "t67 span",
        "t67 ~ span",
        "nonexistent_tag_xyz",
        "b.c0",
        "b.c68",
        "b[data-present]",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let _ = cs.0.try_select_fast_plan(&tree, root);
        let _ = cs.0.try_first_fast_plan(&tree, root);
    }

    // 1. Multi-class lo+hi by_class (compiled.rs:429-439, +6 lines), by_id ids_dupes (compiled.rs:483-490, +4 lines),
    //    and by_tag with >255 tags (compiled.rs:549-555, +4 lines):
    let mut tree_big = Tree::parse(&{
        let mut s = String::from(
            "<!doctype html><html><body><div id='dup'>1</div><div id='dup' class='c0 c68'>2</div>",
        );
        for i in 0..260 {
            let _ = std::fmt::Write::write_fmt(
                &mut s,
                format_args!("<xt{i} class='c{}'></xt{i}>", i % 70),
            );
        }
        s.push_str("<xt258>hit</xt258></body></html>");
        s
    });
    let _ = tree_big.soa_snapshot();
    assert_eq!(tree_big.by_class(None, "c0 c68").len(), 1);
    assert_eq!(tree_big.by_tag(None, "xt258").len(), 2);
    assert_eq!(tree_big.by_tag(None, "XT258").len(), 2);
    let mut cfg = tree_big.selector_config();
    cfg.ids_dupes = true;
    tree_big.configure_selectors(cfg);
    let _ = tree_big.soa_snapshot();
    assert_eq!(tree_big.by_id(None, "dup").len(), 2);

    // 2. ResolverCache::get / ::has (config.rs:180-188, +4 lines):
    let _ = tree_big.select_resolvers().has("div");
    let _ = tree_big.select_resolvers().get("div");

    // 3. non-buf_fast SoaSnapshot build with prefixed + unprefixed attrs & uppercase tag (query.rs:5973-6012, +15 lines):
    let mut tree_mut =
        Tree::parse("<!doctype html><html><body><div id='m1' class='mc'></div></body></html>");
    let new_el = tree_mut.create_element_ns("MyTag", crate::rtdom::tree::Namespace::Svg);
    tree_mut.set_attribute(new_el, "data-plain", "1");
    tree_mut.set_attribute_ns(
        new_el,
        Some("http://www.w3.org/1999/xlink"),
        "xlink:href",
        "#x",
    );
    let m1 = tree_mut.by_id(None, "m1")[0];
    tree_mut.append_child(m1, new_el);
    let _ = tree_mut.soa_snapshot();

    // 4. Non-compact SIMD `SoaColumns` block loop (`L1700-1715`, +15 lines):
    let simd_tree = Tree::parse(
        "<!doctype html><html><body><div><span data-k='1'>hit</span><span>no</span></div></body></html>",
    );
    let simd_snap = simd_tree.soa_snapshot();
    let cs_non_compact = crate::CompiledSelector::parse("div [data-k='1']").unwrap();
    assert_eq!(
        cs_non_compact
            .0
            .try_select_soa_simd_with_snap(&simd_tree, None, &simd_snap),
        Some(vec![simd_tree.query_selector("span[data-k='1']").unwrap()])
    );
    assert!(cs_non_compact
        .0
        .try_find_first_soa_simd_with_snap(&simd_tree, None, &simd_snap)
        .unwrap()
        .is_some());

    // 5. `first_from` L2 `first_prepared` cache hit when L0 & L1 `first_fast` miss (`L2692-2697`, +6 lines):
    let cs_l2 = crate::CompiledSelector::parse("div > span").unwrap();
    let _ = cs_l2.first(&simd_tree, None);
    simd_tree.last_first_key.set(0);
    simd_tree
        .qcache
        .borrow_mut()
        .first_fast
        .fill((0, Handle::from_raw(0), None));
    assert!(cs_l2.first(&simd_tree, None).is_some());

    // 6. Cold SoA buffer fast plans in query.rs (L4770-4975 & L4280-4405, +25 lines):
    let mut cold_html = String::from(
        "<!doctype html><html><body><div id='cid' class='c1 c2'><a href='x'>1</a><a>2</a>\
         <p class='note'>n</p><p class='other'>o</p><p>plain</p><span>s1</span><em>e</em><span>s2</span></div>",
    );
    for i in 0..40 {
        let _ = std::fmt::Write::write_fmt(
            &mut cold_html,
            format_args!("<span class='common'>{i}</span>"),
        );
    }
    cold_html.push_str("</body></html>");
    let cold_tree = Tree::parse(&cold_html);
    for sel in [
        "div",
        "a[href]",
        "div.c1",
        "p:not(.note)",
        ".c1.c2",
        "div.c1[id]",
        "div > span",
        "div p.other",
        "span + em",
        "span ~ span",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let _ = cs.select(&cold_tree, None);
        let _ = cs.first(&cold_tree, None);
    }

    // 7. SoA :has() large-subtree (span > 32) with #id and .cls_lo + [attr] witness (L578-612, L420-423):
    let mut has_html = String::from("<!doctype html><html><body><div id='big_has'>");
    for _ in 0..40 {
        has_html.push_str("<b>x</b>");
    }
    has_html.push_str("<span id='hid' class='c0 c68' data-p='1'>w</span></div>");
    for i in 0..70 {
        let _ = std::fmt::Write::write_fmt(
            &mut has_html,
            format_args!("<i class='c{i}'></i><zt{i}></zt{i}>"),
        );
    }
    has_html.push_str("<zt68><b>1</b></zt68><zt68></zt68><b>2</b></body></html>");
    let mut has_tree = Tree::parse(&has_html);
    let has_snap = has_tree.soa_snapshot();
    let _ = has_snap.tag_postings_csr();
    let _ = has_snap.class_postings_csr();
    let _ = has_snap.id_postings_csr();
    for sel in [
        "div:has(#hid)",
        "div:has(.c0[data-p])",
        "div:has(span:not(.c68))",
    ] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let _ = cs.select(&has_tree, None);
    }

    // 8. visit_selected_dyn scoped, scoped by_class/by_tag/by_id, ResolverCache::size, compile_relative
    cs_l2.0.visit_selected(
        &simd_tree,
        simd_tree.root(),
        Some(simd_tree.query_selector("div").unwrap()),
        None,
        |_| true,
    );
    let scope_el = has_tree.by_id(None, "big_has")[0];
    let _ = has_tree.by_class(Some(scope_el), "c0");
    let _ = has_tree.by_tag(Some(scope_el), "*");
    let _ = has_tree.by_id(Some(scope_el), "hid");
    let _ = has_tree.select_resolvers().size();
    let _ = crate::SelectorExtensions::default().compile_relative("div, span");
    let _ = crate::SelectorExtensions::default().compile_relative("");
    let _ = crate::CompiledSelector::parse("div > b")
        .unwrap()
        .0
        .try_select_soa_simd_with_snap(&has_tree, Some(scope_el), &has_snap);
    for sel in ["zt68 b", "zt68 ~ b"] {
        let cs = crate::CompiledSelector::parse(sel).unwrap();
        let _ =
            cs.0.try_select_soa_simd_with_snap(&has_tree, None, &has_snap);
        let _ =
            cs.0.try_find_first_soa_simd_with_snap(&has_tree, None, &has_snap);
    }
    let _ = has_tree.query_selector_all("i:nth-of-type(2)");
    let _ = crate::CompiledSelector::parse("#hid")
        .unwrap()
        .first(&has_tree, None);
    let mut jq_ext = crate::SelectorExtensions::default();
    jq_ext.register_jquery();
    let _ = jq_ext.compile("div > span:first").map(|cs| {
        cs.0.visit_selected(
            &simd_tree,
            simd_tree.root(),
            Some(simd_tree.query_selector("div").unwrap()),
            None,
            |_| true,
        );
    });
    has_tree.clear_selector_caches();
}
