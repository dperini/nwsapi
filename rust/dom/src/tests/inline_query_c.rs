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
fn inline_query_c_cold_soa_buf_first_paths() {
    // Exercise try_find_first_cold_soa_buf:
    // 1. id miss -> Some(None) (L5256)
    // 2. tag_id match with chain (L5277-5286)
    // 3. no tag_id with chain match & miss (L5293, L5299)
    let mut tree = crate::Tree::parse("<div><p id=\"a\" class=\"x\"><span>1</span></p></div>");
    tree.buf.has_parse_indices = false;

    assert!(tree.query_selector("#missing").is_none());
    assert!(tree.query_selector("div > p.x").is_some());
    assert!(tree.query_selector("div > .x").is_some());
    assert!(tree.query_selector("div > .missing").is_none());
}

#[test]
fn inline_query_c_soa_snapshot_mutated_with_svg_and_attrs() {
    // Exercise soa_snapshot (mutated tree) with non-HTML namespace, uppercase tag,
    // prefixed attribute, and newly added element with unprefixed attribute.
    let mut tree = crate::Tree::parse(
        "<div><svg><use xlink:href=\"#icon\"></use></svg><CUSTOM-TAG></CUSTOM-TAG></div>",
    );
    let div = tree.query_selector("div").unwrap();
    let added = tree.create_element("span");
    tree.set_attribute(added, "data-k", "v");
    tree.append_child(div, added);

    let hits = tree.query_selector_all("span[data-k='v']");
    assert_eq!(hits.len(), 1);
    let svg_hits = tree.query_selector_all("use");
    assert_eq!(svg_hits.len(), 1);
}

#[test]
fn inline_query_c_has_and_cache_eviction() {
    let tree = crate::Tree::parse(
        "<div class=\"card\"><span class=\"badge\">ok</span></div><div class=\"card\"></div>",
    );
    // Warm hot SoA snapshot, then exercise class_has_parts in collect_query_candidates.
    let hits = tree.query_selector_all(".card:has(.badge)");
    assert_eq!(hits.len(), 1);

    // Overflow QCACHE_SLOTS to trigger cache.entries.clear() (L6272).
    for i in 0..=nwsapi_has::engine_constants::QCACHE_SLOTS {
        let sel = format!(".c{i}");
        let _ = tree.query_selector_all(&sel);
    }
}

#[test]
fn inline_query_c_get_element_by_id_miss_paths() {
    // Unmutated tree with parse indices, missing IDs.
    let mut tree = crate::Tree::parse("<div id=\"a\"><span id=\"b\"></span></div>");
    assert!(tree.get_element_by_id("missing").is_none());
    assert!(tree.find_element_by_id_uncached("missing").is_none());

    // Mutated tree fallback.
    let div = tree.get_element_by_id("a").unwrap();
    let p = tree.create_element("p");
    tree.append_child(div, p);
    assert!(tree.get_element_by_id("missing").is_none());
}

#[test]
fn inline_query_c_remaining_clusters() {
    let mut tree = crate::Tree::parse(
        r#"<div id="a" class="card"><span class="badge">1</span>text<span class="other">2</span></div>"#,
    );
    // collect_matched_candidates (L5359, L5374-5375)
    let _ = tree.query_selector_all(".badge, .other");
    // collect_query_candidates class_has_parts (L6198-6208)
    let _ = tree.query_selector_all("div.card:has(.badge)");
    // get_element_by_id with snapshot built (L6578-6580)
    assert!(tree.get_element_by_id("a").is_some());
    assert!(tree.get_element_by_id("missing").is_none());
    // sibling traversal across text nodes (L8677-8678, L8687-8688)
    let _ = tree.query_selector_all("span.badge + span.other");
    let _ = tree.query_selector_all("span.other ~ span.badge");
    let _ = tree.query_selector_all("html + head");
}

#[test]
fn inline_query_c_cold_buf_and_candidates() {
    // 1. collect_simple_class_not_candidates (L4017, L4031, L4045, L4049, L4069)
    let tree = Tree::parse(
        r#"<!doctype html><div></div><div class="a"></div><div class="a b"></div><div class="c"></div>"#,
    );
    let mut empty_cls = Compound::default();
    empty_cls.classes.push(String::new());
    assert!(collect_simple_class_not_candidates(&tree, &empty_cls)
        .unwrap()
        .is_empty());

    let mut no_cls = Compound::default();
    no_cls.tag = Some("div".into());
    no_cls
        .pseudos
        .push(Pseudo::Not(parse_selector_list_str(".bad")));
    assert!(!collect_simple_class_not_candidates(&tree, &no_cls)
        .unwrap()
        .is_empty());

    let mut one_pos = Compound::default();
    one_pos.tag = Some("div".into());
    one_pos.classes.push("a".into());
    one_pos
        .pseudos
        .push(Pseudo::Not(parse_selector_list_str(".bad")));
    assert!(!collect_simple_class_not_candidates(&tree, &one_pos)
        .unwrap()
        .is_empty());

    // 2. cold_buf_has_prev_elem / next_elem / nth / match_chain / matches_step (L4124..L4401)
    let mut sib_tree = Tree::parse(
        r#"<!doctype html><div>t1<span id="s1" class="x">a</span>t2<span id="s2" class="y">b</span>t3</div>"#,
    );
    let s1 = sib_tree.get_element_by_id("s1").unwrap();
    let s2 = sib_tree.get_element_by_id("s2").unwrap();
    assert!(!cold_buf_has_prev_elem(&sib_tree.buf, s1.raw() as usize));
    assert!(cold_buf_has_prev_elem(&sib_tree.buf, s2.raw() as usize));
    assert!(cold_buf_has_next_elem(&sib_tree.buf, s1.raw() as usize));
    assert!(!cold_buf_has_next_elem(&sib_tree.buf, s2.raw() as usize));

    let _ = sib_tree.query_selector_all("span:nth-child(2)");
    let _ = sib_tree.query_selector_all("span:nth-last-child(2)");
    let _ = sib_tree.query_selector_all("span.x + span.y");
    let _ = sib_tree.query_selector_all("span.x ~ span.y");
    let _ = sib_tree.query_selector_all("p + span.y");
    let _ = sib_tree.query_selector_all("p ~ span.y");

    // cold_buf_matches_step with id_nid = None and cls_val = None (L4274, L4304-4306)
    let no_id_tree = Tree::parse(r#"<!doctype html><div><span></span></div>"#);
    let sels_id = parse_selector_list_str("#missing");
    let _ = try_collect_cold_soa_buf(&no_id_tree, &sels_id[0]);
    let sels_cls = parse_selector_list_str(".missing");
    let _ = try_collect_cold_soa_buf(&no_id_tree, &sels_cls[0]);

    // build_cold_buf_step edge cases (L4411, L4415, L4427, L4444)
    let mut ns_comp = Compound::default();
    ns_comp.namespace = TypeNamespace::Any;
    assert!(build_cold_buf_step(&no_id_tree.buf, &ns_comp, None).is_none());

    let mut upper_comp = Compound::default();
    upper_comp.tag = Some("DIV".into());
    assert!(build_cold_buf_step(&no_id_tree.buf, &upper_comp, None).is_some());

    assert!(build_cold_buf_step(&no_id_tree.buf, &empty_cls, None)
        .unwrap()
        .is_err());

    let sels_two_nth = parse_selector_list_str("span:first-child:last-child");
    assert!(try_collect_cold_soa_buf(&no_id_tree, &sels_two_nth[0]).is_none());

    // try_collect_cold_soa_buf & try_find_first_cold_soa_buf without parse indices (L5161-5169, L5277-5299)
    sib_tree.buf.has_parse_indices = false;
    sib_tree.buf.class_nodes.clear();
    sib_tree.buf.id_nodes.clear();
    let sels_span = parse_selector_list_str("div > span.x");
    let _ = try_collect_cold_soa_buf(&sib_tree, &sels_span[0]);
    let _ = try_find_first_cold_soa_buf(&sib_tree, &sels_span[0]);
    let sels_any = parse_selector_list_str("div > .missing");
    let _ = try_find_first_cold_soa_buf(&sib_tree, &sels_any[0]);

    // QCACHE_SLOTS overflow (L6272)
    for i in 0..=nwsapi_has::engine_constants::QCACHE_SLOTS {
        let sel = format!("div.qcache_{i}");
        let _ = sib_tree.query_selector_all(&sel);
    }
}

#[test]
fn inline_query_c_w20_targeted_coverage() {
    // 2. query_candidates, collect_query_candidates non-class :has(), QCACHE_SLOTS overflow
    let fresh = Tree::parse("<!doctype html><div><p>1</p></div>");
    let sels_hit = parse_selector_list_str("div > p");
    let sels_miss = parse_selector_list_str("article");
    let _ = fresh.query_candidates("div > p", &sels_hit);
    let _ = fresh.query_candidates("article", &sels_miss);

    let fresh_cls =
        Tree::parse("<!doctype html><div class=\"card\"><span class=\"badge\">1</span></div>");
    let _ = fresh_cls.collect_query_candidates(
        CandidateKey::Source(".card:has(.badge)"),
        &parse_selector_list_str(".card:has(.badge)"),
        None,
    );

    let sels_non_class_has = parse_selector_list_str("div:has(> span)");
    let _ = fresh.collect_query_candidates(
        CandidateKey::Source("div:has(> span)"),
        &sels_non_class_has,
        None,
    );
    let _ = fresh.collect_query_candidates(
        CandidateKey::Source("div:has(> span)"),
        &sels_non_class_has,
        None,
    );

    for i in 0..(nwsapi_has::engine_constants::QCACHE_SLOTS + 4) {
        let sel = format!("div:has(> s{i})");
        let sels = parse_selector_list_str(&sel);
        let _ = fresh.collect_query_candidates(CandidateKey::Source(&sel), &sels, None);
    }

    // 3a. L5915-5918: uppercase/mixed-case non-HTML tag in soa_snapshot
    let mut upper_tree = Tree::parse("<!doctype html><div></div>");
    let div_h = upper_tree.query_selector("div").unwrap();
    let custom_h = upper_tree.create_element("CustomTag");
    upper_tree.append_child(div_h, custom_h);
    let _ = upper_tree.soa_snapshot();

    // 3b. L5359, L5374-5375: collect_matched_candidates with Some(&mut admitted)
    let dup_tree = Tree::parse("<!doctype html><div><p>1</p></div>");
    let sels_dup = parse_selector_list_str("p, div p");
    let tails_dup: Vec<&Compound> = sels_dup
        .iter()
        .map(|s| compound_at(s, s.rest.len()))
        .collect();
    let mut admitted = Vec::new();
    let _ = collect_matched_candidates(
        &dup_tree,
        &sels_dup,
        &tails_dup,
        None,
        None,
        Some(&mut admitted),
    );

    // 3c. L6512, L6580: soa_snapshot with ids.mark_fallback()
    let id_tree = Tree::parse(r#"<!doctype html><div id="x"></div>"#);
    let mut snap = id_tree.soa_snapshot();
    let prev_ver = match id_tree.qcache.borrow().soa {
        crate::rtdom::tree::SoaState::Ready { version, .. } => version,
        _ => 0,
    };
    id_tree.qcache.borrow_mut().soa = crate::rtdom::tree::SoaState::Cold {
        version: 0,
        queries: 0,
    };
    std::rc::Rc::get_mut(&mut snap).unwrap().ids.mark_fallback();
    id_tree.qcache.borrow_mut().soa = crate::rtdom::tree::SoaState::Ready {
        version: prev_ver,
        snapshot: snap,
    };
    let _ = id_tree.get_element_by_id("x");
    let _ = id_tree.find_element_by_id_uncached("x");

    // 3d. L8677-8694: LiveNavigator methods
    let nav_tree = Tree::parse("<!doctype html><div><span>1</span><!--c--><p>2</p></div>");
    let nav = LiveNavigator(&nav_tree);
    let p_h = nav_tree.query_selector("p").unwrap();
    let span_h = nav_tree.query_selector("span").unwrap();
    let _ = nav.previous_element_sibling(p_h);
    let _ = nav.next_element_sibling(span_h);
    let _ = nav.element_siblings(p_h);
    let _ = nav.element_siblings(nav_tree.root());
}

#[test]
fn inline_query_c_targeted_branches_v2() {
    // 1. L4274-4401: cold_buf_matches_step & cold_buf_match_chain
    // 1a. id_nid == None (no id attributes in doc)
    let no_id_tree = Tree::parse("<!doctype html><div><span>1</span></div>");
    assert!(no_id_tree.query_selector("#missing").is_none());

    // 1b. id_val mismatch/match, pos_classes/neg_classes (with & without class attr), present_attr_nids
    let cold_attr_tree = Tree::parse(
        r#"<!doctype html><div id="b" class="b"></div><div id="a" class="a b"></div><div></div><div class="a" data-x="1"></div>"#,
    );
    assert!(cold_attr_tree.query_selector("#a").is_some());
    let cold_cls_tree = Tree::parse(
        r#"<!doctype html><div class="b"></div><div class="a b"></div><div></div><div class="a" data-x="1"></div>"#,
    );
    assert_eq!(cold_cls_tree.query_selector_all(".a:not(.b)").len(), 1);
    let cold_neg_only = Tree::parse(r#"<!doctype html><div></div><div class="b"></div>"#);
    assert_eq!(cold_neg_only.query_selector_all(":not(.b)").len(), 4);
    let cold_present = Tree::parse(r#"<!doctype html><div></div><div data-x="1"></div>"#);
    assert_eq!(cold_present.query_selector_all("[data-x]").len(), 1);

    // 1c. cold_buf_match_chain: Child, Descendant, Adjacent, GeneralSibling
    let chain_child = Tree::parse("<!doctype html><div><span>1</span></div>");
    assert_eq!(chain_child.query_selector_all("div > span").len(), 1);

    let chain_desc = Tree::parse("<!doctype html><div><section><span>1</span></section></div>");
    assert_eq!(chain_desc.query_selector_all("div span").len(), 1);

    let chain_adj = Tree::parse(
        "<!doctype html><div><b>1</b><!--c--><span>2</span><i>3</i><span>4</span></div>",
    );
    assert_eq!(chain_adj.query_selector_all("b + span").len(), 1);

    let chain_gsib = Tree::parse("<!doctype html><div><b>1</b><i>2</i><span>3</span></div>");
    assert_eq!(chain_gsib.query_selector_all("b ~ span").len(), 1);

    // 2. L5915-5918: soa_snapshot with non-HTML element & uppercase tag name
    let svg_tree = Tree::parse("<!doctype html><svg><linearGradient></linearGradient></svg>");
    let snap_svg = svg_tree.soa_snapshot();
    assert!(snap_svg.has_non_html_elements);

    // 3. L6196-6206: collect_query_candidates class_has_parts -> collect_bulk_has
    let has_tree = Tree::parse(
        r#"<!doctype html><div class="card"><span class="badge">1</span></div><div class="card"></div>"#,
    );
    assert_eq!(has_tree.query_selector_all(".card:has(.badge)").len(), 1);

    // 4. L6510, L6578: hot soa_snapshot id hit in find_element_by_id_uncached & get_element_by_id
    let hot_id_tree = Tree::parse(r#"<!doctype html><div id="x"></div>"#);
    let _ = hot_id_tree.soa_snapshot();
    assert!(hot_id_tree.find_element_by_id_uncached("x").is_some());
    assert!(hot_id_tree.get_element_by_id("x").is_some());

    // 5. L8675-8692: LiveNavigator previous_element_sibling / next_element_sibling / element_siblings
    let nav_tree =
        Tree::parse("<!doctype html><div><!--a--><span>1</span><!--b--><p>2</p><!--c--></div>");
    let nav = LiveNavigator(&nav_tree);
    let span_h = nav_tree.query_selector("span").unwrap();
    let p_h = nav_tree.query_selector("p").unwrap();
    assert_eq!(nav.previous_element_sibling(p_h), Some(span_h));
    assert_eq!(nav.previous_element_sibling(span_h), None);
    assert_eq!(nav.next_element_sibling(span_h), Some(p_h));
    assert_eq!(nav.next_element_sibling(p_h), None);
    assert_eq!(nav.element_siblings(p_h).len(), 2);
    assert_eq!(nav.element_siblings(nav_tree.root()).len(), 1);
}

#[test]
fn inline_query_c_targeted_uncovered_branches() {
    // 1. L783: `:state` without `(`
    let tree = Tree::parse("<div><span>1</span><b>2</b><span>3</span></div>");
    assert!(tree.query_selector_all(":state").is_empty());

    // 2. L1422: `:host-context()` (no arg) and `:host(div span)` (combinator in arg)
    assert!(tree.query_selector_all(":host-context()").is_empty());
    assert!(tree.query_selector_all(":host(div span)").is_empty());

    // 3. L1862, L1873: :first-of-type / :last-of-type skipping non-matching siblings
    assert_eq!(tree.query_selector_all("span:first-of-type").len(), 1);
    assert_eq!(tree.query_selector_all("span:last-of-type").len(), 1);

    // 4. L2591-2593: non-scalar UTF-16 attribute value
    let mut utf16_tree = Tree::parse("<div></div>");
    let div = utf16_tree.query_selector("div").unwrap();
    utf16_tree.set_attribute_utf16(div, "data-u", &[b'a' as u16, 0xD800]);
    assert_eq!(utf16_tree.query_selector_all("div[data-u^='a']").len(), 1);

    // 5. L3499, L3518, L3528, L3753: :has() bulk admission edge cases
    let has_tree =
        Tree::parse(r#"<div class="a"></div><div class="a"><span class="b"></span></div>"#);
    assert!(has_tree.query_selector_all(".a:has(.missing)").is_empty());
    assert!(has_tree
        .query_selector_all(".a:has(.b[data-ok='2'])")
        .is_empty());
    assert!(has_tree.query_selector_all(".a:has(+ .b)").is_empty());

    // 6. Cold SoA buf (has_parse_indices = false):
    // L4274 (no id attr in doc), L4304-4306 (attr without class), L4383-4385 (+), L4397-4401 (~), L5293
    let mut no_id_tree = Tree::parse("<div><span data-x=\"1\">1</span>text<b>2</b></div>");
    no_id_tree.buf.has_parse_indices = false;
    assert!(no_id_tree.query_selector("#missing").is_none());
    assert!(no_id_tree.query_selector("div > .missing").is_none());
    assert!(no_id_tree.query_selector("span + b").is_some());
    assert!(no_id_tree.query_selector("b + span").is_none());
    assert!(no_id_tree.query_selector("span ~ b").is_some());
    assert!(no_id_tree.query_selector("b ~ span").is_none());

    // L4286: id attr exists, step.id_val misses
    let mut id_miss_tree = Tree::parse("<div id=\"a\"><span>1</span></div>");
    id_miss_tree.buf.has_parse_indices = false;
    assert!(id_miss_tree.query_selector("span#missing").is_none());
}

#[test]
fn inline_query_c_w22_targeted_coverage() {
    // 1. L1838, L1850, L1861-1862, L1872-1873: of-type pseudos with mixed siblings
    let of_type_tree =
        Tree::parse("<div><b>0</b><span>1</span><i>2</i><span>3</span><b>4</b></div>");
    assert_eq!(
        of_type_tree.query_selector_all("span:nth-of-type(2)").len(),
        1
    );
    assert_eq!(
        of_type_tree
            .query_selector_all("span:nth-last-of-type(2)")
            .len(),
        1
    );
    assert_eq!(
        of_type_tree.query_selector_all("span:first-of-type").len(),
        1
    );
    assert_eq!(
        of_type_tree.query_selector_all("span:last-of-type").len(),
        1
    );

    // 2. L4182, L4212: cold_buf nth-child / nth-last-child
    let mut nth_cold = Tree::parse("<div><span>1</span><b>2</b><span>3</span></div>");
    nth_cold.buf.has_parse_indices = false;
    assert_eq!(nth_cold.query_selector_all("span:nth-child(3)").len(), 1);
    assert_eq!(
        nth_cold.query_selector_all("span:nth-last-child(3)").len(),
        1
    );

    // 3. L4274, L4304-4306: cold_buf id_nid=None and class_nid=None
    let mut no_id_cls = Tree::parse("<div data-x=\"a\"><span data-y=\"b\">1</span></div>");
    no_id_cls.buf.has_parse_indices = false;
    assert!(no_id_cls.query_selector("#a").is_none());
    assert!(no_id_cls.query_selector(".b").is_none());
    assert!(no_id_cls.query_selector_all(".b").is_empty());

    // 4. L4382-4385, L4396-4401: cold_buf + and ~ combinators with text nodes
    let mut sib_cold = Tree::parse("<div><span>1</span>text<b>2</b><i>3</i></div>");
    sib_cold.buf.has_parse_indices = false;
    assert_eq!(sib_cold.query_selector_all("span + b").len(), 1);
    assert!(sib_cold.query_selector_all("b + span").is_empty());
    assert_eq!(sib_cold.query_selector_all("span ~ i").len(), 1);
    assert!(sib_cold.query_selector_all("i ~ span").is_empty());

    // 5. L4814, L4916, L4927, L4939-4941: cold_buf id and repeated class
    let mut cls_cold = Tree::parse(
        "<div id=\"x\" class=\"c1\"></div><p class=\"c1\"></p><span class=\"c1\"></span>",
    );
    cls_cold.buf.has_parse_indices = false;
    assert_eq!(cls_cold.query_selector_all("div#x").len(), 1);
    assert_eq!(cls_cold.query_selector_all(".c1").len(), 3);

    // 6. L6510, L6576, L6578: get_element_by_id when !snap.ids.is_exact()
    let mut id_mut_tree = Tree::parse("<div id=\"a\"></div>");
    let div = id_mut_tree.get_element_by_id("a").unwrap();
    id_mut_tree.set_attribute(div, "id", "b");
    assert_eq!(id_mut_tree.get_element_by_id("b"), Some(div));
    assert!(id_mut_tree.get_element_by_id("a").is_none());

    // 7. L8675-8676, L8685-8686, L8692: DomNav skipping text nodes & orphan
    let nav_tree = Tree::parse("<div><!-- c1 --><span>1</span><!-- c2 --></div>");
    let nav = LiveNavigator(&nav_tree);
    let span = nav_tree.query_selector("span").unwrap();
    assert!(nav.previous_element_sibling(span).is_none());
    assert!(nav.next_element_sibling(span).is_none());
    let _ = nav.element_siblings(nav_tree.root());
}

#[test]
fn inline_query_c_prepared_class_has_and_structural() {
    // Exercise collect_query_candidates -> class_has_parts (L6196-6206) via PreparedList.
    let tree = Tree::parse(
        r#"<div class="cls1"><span class="cls2">ok</span></div><div class="cls1"></div>"#,
    );
    let prepared = crate::CompiledSelector::parse(".cls1:has(.cls2)").unwrap();
    let hits = prepared.select(&tree, None);
    assert_eq!(hits.len(), 1);

    // Exercise optgroup -> parent select disabled (L2350).
    let form_tree =
        Tree::parse(r#"<select disabled><optgroup><option id="o1">1</option></optgroup></select>"#);
    assert_eq!(form_tree.query_selector_all("option:disabled").len(), 1);

    // Exercise type_index / type_last_index / is_first_of_type / is_last_of_type (L1838, L1850, L1861, L1872).
    let type_tree = Tree::parse("<div><span>1</span><p>2</p><span>3</span></div>");
    assert_eq!(type_tree.query_selector_all("span:first-of-type").len(), 1);
    assert_eq!(type_tree.query_selector_all("span:last-of-type").len(), 1);
    assert_eq!(type_tree.query_selector_all("span:nth-of-type(2)").len(), 1);
    assert_eq!(
        type_tree
            .query_selector_all("span:nth-last-of-type(2)")
            .len(),
        1
    );

    // Exercise LiveNavigator previous_element_sibling / next_element_sibling returning Some (L8675, L8685).
    let nav = LiveNavigator(&type_tree);
    let p = type_tree.query_selector("p").unwrap();
    assert!(nav.previous_element_sibling(p).is_some());
    assert!(nav.next_element_sibling(p).is_some());
}

#[test]
fn inline_query_c_cold_buf_step_and_sibling_paths() {
    // 1. Tree with no `id` attribute at all -> id_nid is None in cold_buf_matches_step.
    let mut no_id_tree = crate::Tree::parse("<div><p data-x=\"1\">1</p></div>");
    no_id_tree.buf.has_parse_indices = false;
    assert!(no_id_tree.query_selector("div > #missing").is_none());
    // Element has attributes (data-x) but no `class` attribute.
    assert!(no_id_tree.query_selector("div > .missing").is_none());

    // 2. Tree with `id` mismatch and Adjacent/GeneralSibling over text nodes & misses.
    let mut tree = crate::Tree::parse(
        "<div><p class=\"x\">first</p><span>a</span> text <p id=\"a\" class=\"x\">second</p></div>",
    );
    tree.buf.has_parse_indices = false;
    assert!(tree.query_selector("div > #wrong").is_none());
    assert!(tree.query_selector("span + p.x").is_some());
    assert!(tree.query_selector("em + p.x").is_none());
    assert!(tree.query_selector("span ~ p.x").is_some());
    assert!(tree.query_selector("em ~ p.x").is_none());
}
