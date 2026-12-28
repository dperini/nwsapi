#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::Tree;

#[test]
fn cov_e_rcdata_fragment_and_fast_parse_edges() {
    // core.rs L1795: rcdata_fragment with '\0' in textarea/title
    let mut tree = Tree::parse("<textarea>a</textarea>");
    let ta = tree.query_selector("textarea").unwrap();
    tree.set_inner_html(ta, "hello\0world");

    // fast_parse.rs edge cases
    let _ = Tree::parse("<!DOCTYPE html><html><body></body></html><p>after</p>");
    let _ = Tree::parse("<table><tr><td>1<tr><td>2</table>");
    let _ = Tree::parse("<dl><dt>a<dd>b</dl>");
    let _ = Tree::parse("<dt>orphan</dt><dd>orphan2</dd>");
    let _ = Tree::parse("<div><!-- a -> b --></div>");
    let _ = Tree::parse("<div><!----></div>");
}

#[test]
fn cov_e_unit_tokenizer_edges() {
    let cases = [
        "<script><!-- \0 --></script>",
        "<div \0=1></div>",
        "<div \"a=1></div>",
        "<div 'a=1></div>",
        "<div <=1></div>",
        "<div a></div>",
        "<!-- --\0 -->",
        "<!-- <!a -->",
        "<div>\r\nhello\r\n</div>",
        "<div title=\"a\u{1b}b\">\u{1b}</div>",
        "<textarea>\u{1b}</textarea>",
    ];
    for html in cases {
        let _ = Tree::parse(html);
    }
}

#[test]
fn cov_e_parser_units_adjacent_and_custom_element() {
    let mut tree = Tree::parse("<div id=root><p id=p>hi</p></div>");
    let p = tree.get_element_by_id("p").unwrap();
    tree.insert_adjacent_html(p, "beforebegin", "<span>1</span>");
    tree.insert_adjacent_html(p, "afterend", "<span>2</span>");
    tree.insert_adjacent_html(p, "afterbegin", "<span>3</span>");
    tree.insert_adjacent_html(p, "beforeend", "<span>4</span>");

    let mut tree2 = Tree::parse("<my-widget></my-widget>");
    let w = tree2.query_selector("my-widget").unwrap();
    tree2.set_inner_html(w, "<b>ok</b>");
}
