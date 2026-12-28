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
fn cov_w9_inline_fast_parse_branches() {
    let cases = [
        // Entity decoding: hex lowercase + &apos;
        "<div>&#x6a;&apos;</div>",
        // Malformed short comments
        "<!---><div></div>",
        // Comments in BeforeHead and AfterHead
        "<html><!--bh--><head></head><!--ah--><body>hello",
        // </html> when stack.len() != 2
        "<div></html></div>",
        // <li> inside <div> without <ul>/<ol>
        "<li><div><li>a</li></div></li>",
        // <dt><div><dd> with and without <dl>
        "<dl><dt><div><dd>a</dd></div></dt></dl>",
        "<dt><div><dd>a</dd></div></dt>",
        // Multiple implicit tbody
        "<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>",
    ];

    for html in cases {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w11_fast_parse_targeted() {
    let cases = [
        "<div>&#x6a;&#x6B;&apos;</div>",
        "<!--bh--><head></head><!--ah--><body>hello</body>",
        "<div></html></div>",
        "<li><div><li>a</li></div></li>",
        "<dl><dt><div><dd>a</dd></div></dt></dl>",
        "<dt><div><dd>a</dd></div></dt>",
        "<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>",
        "<div><p><span></span></p></div>",
        "<b><i></b></i>",
    ];
    for html in cases {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w12_fast_parse_branches() {
    use crate::rtdom::Tree;
    let _ = Tree::parse("<div>&#x6a;&apos;&nbsp;</div>");
    let _ = Tree::parse("<!---><div></div>");
    let _ = Tree::parse("<html><!--c--><head></head><!--c2--><body><p>1</p></body></html>");
}

#[test]
fn cov_w13_fast_parse_extra() {
    for html in [
        "<div>&#x6a;&#X6B;</div>",
        "plain text without lt or amp",
        "<!--c1--><html><!--c2--><head></head><!--c3--><body></body></html>",
        "<div></br></div>",
        "<table><tr><td>a<tr><td>b</table>",
        "<ul><li>a<ul><li>b</ul></ul>",
        "<dl><dt>a<dd>b</dl>",
        "<div></span></div>",
    ] {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w14_fast_parse_extra() {
    for html in [
        "<div>&#x6a;&#X6B;&apos;&nbsp;</div>",
        "<dl><dt>a<dl><dt>b</dt></dl></dt></dl>",
        "<ul><li>a<ul><li>b</li></ul></li></ul>",
        "<html><body><p>1</p></body><!--c--></html>",
    ] {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w15_fast_parse_extra() {
    for html in [
        "<div>&#x61;</div>",
        "<button>click</button>",
        "<table><tbody><tr><td>a</td></tr></tbody></table>",
        "<div>tail",
        "<html></html>",
        "<div></html>",
        "<ul><span><li>a</span></ul>",
        "<dl><div><dt>a</div></dl>",
        "<dl><dt>a</dt><dd>b</dd></dl>",
    ] {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w22_3_fast_parse_b() {
    for html in [
        "<div>&#x61;</div>",
        "<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>",
        "<html><body>hello",
        "<html><!--bh--><head></head><!--ah--><body></body></html>",
        "<div><li>a</li></div>",
        "<dl><dt>a</dt></dl>",
        "<div><dt>a</dt></div>",
    ] {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w17_fast_parse_clusters() {
    let mut many_tags = String::from("<div>");
    for i in 0..70 {
        many_tags.push_str(&format!("<xtag{i}>v</xtag{i}>"));
    }
    many_tags.push_str("</div>");

    let cases = [
        "<div>&#x6a;</div>",
        "plain text without tags",
        "<html><!--bh--><head></head><!--ah--><body>hello</body></html>",
        "<div></html></div>",
        "</div>",
        "<li><div><li>a</li></div></li>",
        "<dl><dt><div><dd>a</dd></div></dt></dl>",
        "<dt><div><dd>a</dd></div></dt>",
        "<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>",
        many_tags.as_str(),
    ];
    for html in cases {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w18_fast_parse_extra() {
    for html in [
        "<div>&#x4a;</div>",
        "<html><head></head><!--after-head--><body>ok</body></html>",
        "<table><tr><td>a</td></tr></table>",
        "<ul><li>a</li></ul>",
        "plain text",
    ] {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_w19_fast_parse_gaps() {
    let mut many_tags = String::from("<div>");
    for i in 0..70 {
        many_tags.push_str(&format!("<t{i}>x</t{i}>"));
    }
    many_tags.push_str("</div>");
    for html in [
        "<div>&#x61;&#x4f;</div>",
        "<div><div><div><div><span>a</span><b>b</b></div></div></div></div>",
        "<table><tr><td>a</td></tr></table><table><tr><td>b</td></tr></table>",
        "<html><body>hello",
        "</div>",
        "<li>a</li>",
        "<dl><dt>a</dt><dd>b</dd></dl>",
        "<dt>a</dt>",
        many_tags.as_str(),
    ] {
        let _ = try_parse_html_soa_fast(html);
    }
}

#[test]
fn cov_fast_parse_final_table_list_heading_edges() {
    for html in [
        "<h1><h2>nested</h2></h1>",
        "<dl><dt><dd>1</dd></dt></dl>",
        "<dl><dt><span><dt>2</dt></span></dt></dl>",
        "<html><body><div></body></html>",
        "<table><div></tr></table>",
        "<table><tbody><div></tbody></table>",
        "<table><div></table>",
        "<ul><li>a</ul>",
        "<dl><dt>a</dl>",
    ] {
        let _ = try_parse_html_soa_fast(html);
    }
}
