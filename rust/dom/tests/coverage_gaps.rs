#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::cascade;
use nwsapi::rtdom::events::Dom;
use nwsapi::rtdom::query::SelectorSet;
use nwsapi::rtdom::serialize;
use nwsapi::rtdom::tree::Tree;

#[test]
fn selector_set_flat_uncached_diff_and_combinators() {
    let html = r#"<!doctype html><html><body>
        <main id="app" class="root">
            <section class="card active" data-id="1" data-tags="a b c" lang="en-US">
                <h1 id="title">Hello</h1>
                <p class="lead">First</p>
                <p class="body">Second</p>
                <span class="badge" title="prefix-mid-suffix">Tag</span>
            </section>
            <section class="card" data-id="2" data-tags="x y">
                <p class="body">Third</p>
            </section>
        </main>
    </body></html>"#;

    let mut tree = Tree::parse(html);
    let set = SelectorSet::compile(&[
        "section.card",
        "h1 + p.lead",
        "h1 ~ p.body",
        "main#app > section.active",
        "span[title^='prefix'][title$='suffix'][title*='-mid-'][data-none]",
        "section[data-tags~='b'][lang|='en']",
        "section:not(.active)",
        "p:nth-child(2n+1)",
        ":is(h1, span).badge",
    ])
    .expect("valid selector set");

    assert_eq!(set.len(), 9);
    assert!(!set.is_empty());

    let flat = set.match_all_flat(&tree, None);
    assert!(!flat.matches_for(0).is_empty());
    assert_eq!(flat.matches_for(999).len(), 0);

    let flat_uncached = set.match_all_flat_uncached(&tree, None);
    assert_eq!(flat_uncached.matches_for(0).len(), 2);

    let mut flat_into = set.match_all_flat(&tree, None);
    set.match_all_flat_into(&tree, None, &mut flat_into);
    assert_eq!(flat_into.matches_for(0).len(), 2);

    let full_uncached = set.match_all_uncached(&tree, None);
    let _ = full_uncached;

    let app = tree.query_selector("#app").unwrap();
    let extra = tree.create_element("section");
    tree.set_attribute(extra, "class", "card");
    tree.append_child(app, extra);
    let new = set.match_all(&tree, None);
    let _ = new;

    let title = tree.query_selector("#title").unwrap();
    let _ = set.match_element(&tree, title);
    let _ = set.cascade(&tree, title);

    assert!(SelectorSet::compile(&["div["]).is_err());
}

#[test]
fn dom_mutations_cascade_shorthands_and_serialization() {
    let html = r#"<!doctype html><html><head><style>
        .box {
            margin: 1px 2px 3px 4px;
            padding: 5px 10px;
            border: 1px solid rgb(10, 20, 30);
            border-radius: 4px 8px;
            background: #ff00aa;
            font: italic bold 12px/1.5 sans-serif;
            flex: 1 0 auto;
            gap: 8px 12px;
            inset: 1px 2px;
            outline: 2px dashed red;
            overflow: hidden auto;
        }
    </style></head><body><div id="root" class="box"><p id="p1">One</p><p id="p2">Two</p></div></body></html>"#;

    let mut dom = Dom::parse(html);
    let root = dom.tree.query_selector("#root").unwrap();
    let p1 = dom.tree.query_selector("#p1").unwrap();
    let p2 = dom.tree.query_selector("#p2").unwrap();

    let cs = cascade::computed_style(&dom.tree, root);
    assert_eq!(cascade::get_property_value(&cs, "margin-top"), "1px");
    assert_eq!(cascade::get_property_value(&cs, "padding-left"), "10px");

    let text = dom.tree.create_text_node("Inserted");
    let comment = dom.tree.create_comment("note");
    dom.tree.insert_before(root, text, Some(p1));
    dom.tree.append_child(root, comment);
    dom.tree.remove_child(root, p2);

    assert!(dom.tree.has_attribute(root, "class"));
    dom.tree.remove_attribute(root, "class");
    assert!(!dom.tree.has_attribute(root, "class"));

    let outer = serialize::serialize_outer(&dom.tree, root);
    assert!(outer.contains("Inserted"));
    assert!(outer.contains("<!--note-->"));
}

#[test]
fn css_shorthand_and_cascade_comprehensive() {
    let html = r#"<!doctype html><html><head><style>
        .all-shorthands {
            margin: 1px 2px 3px 4px;
            padding: 1px 2px 3px 4px;
            border-width: 1px 2px 3px 4px;
            border-style: solid dashed dotted double;
            border-color: red green blue yellow;
            border-top: 2px solid #123;
            border-right: 3px dashed rgb(1, 2, 3);
            border-bottom: 4px dotted rgba(1, 2, 3, 0.5);
            border-left: 5px double hsl(120, 50%, 50%);
            border-radius: 1px 2px 3px 4px / 5px 6px 7px 8px;
            background: url("a.png") no-repeat center/cover fixed content-box #abc;
            font: small-caps italic 700 14px/1.4 "Inter", sans-serif;
            flex: 2 1 100px;
            flex-flow: row wrap;
            grid-area: 1 / 2 / 3 / 4;
            grid-column: 1 / span 2;
            grid-row: 2 / -1;
            place-items: center start;
            place-content: space-between center;
            place-self: stretch end;
            gap: 10px 20px;
            inset: 1px 2px 3px 4px;
            outline: 3px solid invert;
            overflow: visible hidden;
            text-decoration: underline wavy red 2px;
            transition: opacity 200ms ease-in 50ms, transform 1s linear;
            animation: fade 300ms ease-out 0s 2 alternate forwards running;
            list-style: square inside url("b.png");
            columns: 3 12em;
            column-rule: 1px solid #000;
            scroll-margin: 1px 2px 3px 4px;
            scroll-padding: 5px 6px 7px 8px;
        }
    </style></head><body><div id="s" class="all-shorthands">x</div></body></html>"#;

    let dom = Dom::parse(html);
    let el = dom.tree.query_selector("#s").unwrap();
    let cs = cascade::computed_style(&dom.tree, el);
    for prop in [
        "margin-top",
        "margin-right",
        "padding-bottom",
        "border-top-width",
        "border-left-style",
        "border-top-left-radius",
        "background-color",
        "font-family",
        "flex-grow",
        "flex-direction",
        "grid-row-start",
        "align-items",
        "justify-content",
        "row-gap",
        "top",
        "outline-style",
        "overflow-x",
        "text-decoration-line",
        "transition-duration",
        "animation-name",
        "list-style-type",
        "column-count",
        "scroll-margin-top",
        "scroll-padding-left",
    ] {
        let _ = cascade::get_property_value(&cs, prop);
    }
}
