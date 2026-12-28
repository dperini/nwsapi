#![allow(clippy::all, clippy::pedantic)]
use nwsapi::Tree;

#[test]
fn cov_w6_unit_tokenizer_u8_and_u16_states() {
    let inputs = [
        "<plaintext>a\nb\rc\0d",
        "<script><!--<script>x</script>--></script>",
        "<script><!--x\0y--></script>",
        "<script><!--<div-->a--></script>",
        "<script><!--a--<b>--></script>",
        "<script><!--a---></script>",
        "<script><!-a</script>",
        "<script><!-</script>",
        "<script><!--<script/-->a</script>",
        "<script><!--<script\n-->a</script>",
        "<script><!--<script -->a</script>",
        "<script><!--",
        "<div \"a'b<c=d>",
        "<div a\"b'c<d>",
        "<div a \"b'c<d>",
        "<div a=\"x\ny\rz\" b='x\ny\rz'>",
        "<!--<<!-->",
        "<!--<!a-->",
        "<!--<!-a-->",
        "<!--<!-->",
        "<!--<!--a-->",
        "<!--a<",
        "<!--a<!",
        "<!--a<!-",
        "<!--a<!--",
        "<?pi target?>",
    ];
    for html in inputs {
        let _ = Tree::parse(html);
        let u16_units: Vec<u16> = html.encode_utf16().collect();
        let _ = Tree::parse_utf16(&u16_units);
    }
}

#[test]
fn cov_w6_query_cascade_selector_list_variants() {
    let tree = Tree::parse("<div><p class='a'>1</p><span>2</span></div>");
    for sel in [
        ":is(p)",
        ":matches(p)",
        ":where(p)",
        "div > :not(span)",
        ":-webkit-any(p)",
        "p:nth-child(1 of .a)",
        "p:nth-last-child(1 of .a)",
    ] {
        let _ = tree.query_selector_all(sel);
    }
}

#[test]
fn cov_w6_parser_units_utf16_lone_surrogate_and_adjacent() {
    let mut tree = Tree::parse("<div><p id='t'>hi</p></div>");
    let p = tree.query_selector("#t").unwrap();
    // Lone surrogate 0xD800 forces the UTF-16 escape path in parser_units.
    let mut units: Vec<u16> = "<span is='x-foo'>".encode_utf16().collect();
    units.push(0xD800);
    units.extend("</span>".encode_utf16());

    tree.insert_adjacent_html_utf16(p, "beforebegin", &units);
    tree.insert_adjacent_html_utf16(p, "afterend", &units);
    tree.insert_adjacent_html_utf16(p, "afterbegin", &units);
    tree.insert_adjacent_html_utf16(p, "beforeend", &units);
    tree.set_inner_html_utf16(p, &units);
}

#[test]
fn cov_w6_query_cascade_pseudos_and_host() {
    let tree = Tree::parse("<div><p class='a' lang='en'>1</p><textarea>hello</textarea></div>");
    for sel in [
        "p:hover",
        "p:active",
        "p:focus",
        "p:visited",
        "p:target-current",
        "p:window-inactive",
        "p:lang( en)",
        "p:lang(en!)",
        ":not(div p)",
        "p:nth-child(1 of div p)",
        "p:nth-last-child(1 of div p)",
        ":host(div)",
        ":host-context(div)",
    ] {
        let _ = tree.query_selector_all(sel);
    }
}

#[test]
fn cov_w6_fast_parse_entities_tbody_and_eof() {
    let t1 = Tree::parse("<div>&#x61;&#x62;</div><table><tr><td>1</td></tr></table><table><tr><td>2</td></tr></table>tail");
    assert!(t1.query_selector("tbody").is_some());
}

#[test]
fn cov_w6_core_selectedcontent_foster_and_attrs() {
    let mut tree = Tree::parse("<html lang='en'><body><div id='d'></div></body></html>");
    let d = tree.query_selector("#d").unwrap();
    tree.set_inner_html(
        d,
        "<select><selectedcontent></selectedcontent><option>A</option><option selected>B</option></select>",
    );
    let _ = Tree::parse("<table>a<b>1</b>b</table>");
    let _ = Tree::parse("<b><p></b></p>");
    let _ = Tree::parse("<html lang='en'><body><html lang='en'></body></html>");
}

#[test]
fn cov_w6_stream_matcher_branches() {
    use nwsapi::stream::StreamingMatcher;
    let m = StreamingMatcher::compile(&[
        "DIV",
        "[a*=\"\"]",
        "br + p",
        "div:first-of-type",
        "span:nth-of-type(2)",
    ])
    .unwrap();
    let _ = m.scan("<DIV a='x'><br><p></p><span>1</span><span>2</span></DIV></p>");
}
