#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::query::SelectorSet;
use nwsapi::rtdom::tree::Tree;

#[test]
fn non_parse_indices_get_element_by_id_and_queries() {
    let mut tree = Tree::parse("<!doctype html><html><body></body></html>");
    let body = tree.query_selector("body").unwrap();
    let div = tree.create_element("div");
    tree.set_attribute(div, "id", "alpha");
    tree.set_attribute(div, "class", "box primary");
    let span = tree.create_element("span");
    tree.set_attribute(span, "id", "beta");
    tree.set_attribute(span, "data-key", "val-123");

    tree.append_child(body, div);
    tree.append_child(div, span);

    assert_eq!(tree.get_element_by_id("alpha"), Some(div));
    assert_eq!(tree.get_element_by_id("beta"), Some(span));
    assert_eq!(tree.get_element_by_id("missing"), None);
    assert_eq!(tree.get_element_by_id(""), None);

    assert_eq!(tree.query_selector("#alpha"), Some(div));
    assert_eq!(tree.query_selector("#beta"), Some(span));
    assert_eq!(tree.query_selector("#missing"), None);
    assert_eq!(
        tree.query_selector_all("div#alpha > span#beta"),
        vec![span].into()
    );
}

#[test]
fn selector_cache_eviction_above_cap() {
    let html = r#"<!doctype html><html><body>
        <div id="root" class="c0 c1 c2">
            <span class="item" data-n="1">A</span>
            <p class="item" data-n="2">B</p>
        </div>
    </body></html>"#;
    let tree = Tree::parse(html);

    for i in 0..160 {
        let sel = format!("div[data-miss-{i}]");
        assert!(tree.query_selector_all(&sel).is_empty());
        assert_eq!(tree.query_selector(&sel), None);
    }

    assert_eq!(tree.query_selector_all("span.item").len(), 1);
}

#[test]
fn bloom_overflow_custom_tags_and_warm_soa_selector_set() {
    let mut html = String::from("<!doctype html><html><body><main id=\"m\">");
    for i in 0..76 {
        html.push_str(&format!(
            "<t{i} class=\"c{i} common\" data-idx=\"{i}\"><x{i}>v{i}</x{i}></t{i}>"
        ));
    }
    html.push_str("</main></body></html>");

    let mut tree = Tree::parse(&html);
    let main = tree.get_element_by_id("m").unwrap();

    let mut patterns: Vec<String> = (0..76).map(|i| format!("t{i}.c{i}")).collect();
    patterns.extend([
        "main#m > t0.common".to_string(),
        "t0 + t1".to_string(),
        "t0 ~ t75".to_string(),
        "t10 x10".to_string(),
        "t20[data-idx='20']".to_string(),
        "t30[data-idx^='3']".to_string(),
        "t40[data-idx$='0']".to_string(),
        "t50[data-idx*='5']".to_string(),
        "t60:not(.c61)".to_string(),
        ":is(t70, t71).common".to_string(),
        "t75:last-child".to_string(),
    ]);
    let refs: Vec<&str> = patterns.iter().map(|s| s.as_str()).collect();
    let set = SelectorSet::compile(&refs).expect("valid selector set");

    let flat_all = set.match_all_flat(&tree, None);
    assert!(!flat_all.handles.is_empty());
    let flat_scoped = set.match_all_flat(&tree, Some(main));
    assert_eq!(flat_all.handles.len(), flat_scoped.handles.len());

    let prev = set.match_all(&tree, None);
    let t0 = tree.query_selector("t0").unwrap();
    tree.set_attribute(t0, "class", "common");
    let dirty = tree.take_dirty_batch();
    let _diff = set.recalc_diff(&tree, &prev, &dirty, None);
}

#[test]
fn prepared_selector_cold_and_warm_fast_plans() {
    let html = r#"<!doctype html><html><body>
        <section id="sec" class="wrap" data-role="main">
            <h1 class="title">Title</h1>
            <p class="lead" data-tags="alpha beta" lang="en-US">One</p>
            <p class="body" title="pre-mid-suf">Two</p>
            <span class="empty"></span>
            <div class="tail">Three</div>
        </section>
    </body></html>"#;
    let tree = Tree::parse(html);

    let selectors = [
        "h1",
        ".lead",
        "#sec",
        "p.lead",
        "p[data-tags~='beta']",
        "p[lang|='en']",
        "p[title^='pre']",
        "p[title$='suf']",
        "p[title*='mid']",
        "span:empty",
        "h1:first-child",
        "div:last-child",
        "p:nth-child(2)",
        "p:nth-last-child(3)",
        "section#sec > h1.title",
        "section.wrap div.tail",
        "h1 + p.lead",
        "h1 ~ div.tail",
    ];

    for sel in selectors {
        let all = tree.query_selector_all(sel);
        let first = tree.query_selector(sel);
        assert_eq!(first, all.first().copied(), "mismatch for {sel}");
        if let Some(node) = first {
            assert!(tree.matches(node, sel), "matches failed for {sel}");
        }
    }
}

#[test]
fn cascade_and_extension_pseudo_edge_cases() {
    let html = r#"<!doctype html><html><body>
        <div id="rtl" dir="auto">&#x05D0;&#x05D1;&#x05D2;</div>
        <input id="tel" type="tel" value="123-456" />
        <p id="p1" class="a b">Hello world</p>
    </body></html>"#;
    let tree = Tree::parse(html);

    assert_eq!(tree.query_selector("::scroll-marker-group:hover"), None);
    assert_eq!(tree.query_selector("::cue:hover"), None);
    assert_eq!(tree.query_selector("::selection:window-inactive"), None);
    assert_eq!(tree.query_selector("::search-text:current"), None);
    assert_eq!(tree.query_selector("::cue(div > span)"), None);

    let _ = tree.query_selector(":has(:nth-child(1 of :has(div)))");
    let _ = tree.query_selector(":has(:nth-last-child(1 of :has(div)))");

    let _ = tree.query_selector(":host(.foo)");
    let _ = tree.query_selector(":host-context(.foo)");

    let rtl = tree.get_element_by_id("rtl").unwrap();
    let tel = tree.get_element_by_id("tel").unwrap();
    assert!(tree.matches(rtl, ":dir(rtl)"));
    assert!(!tree.matches(tel, ":dir(rtl)"));
}

#[test]
fn utf16_and_bmp_surrogate_attributes_and_text() {
    let html = "<!doctype html><html><body><div id=\"u\" data-emoji=\"\u{1F600}\" title=\"caf\u{00E9}\">\u{1F600} caf\u{00E9}</div></body></html>";
    let tree = Tree::parse(html);
    let u = tree.get_element_by_id("u").unwrap();

    assert_eq!(
        tree.get_attribute(u, "data-emoji").as_deref(),
        Some("\u{1F600}")
    );
    assert_eq!(
        tree.get_attribute(u, "title").as_deref(),
        Some("caf\u{00E9}")
    );
    assert!(tree.query_selector("div[data-emoji='\u{1F600}']").is_some());
    assert!(tree.query_selector("div[title^='caf']").is_some());
}
