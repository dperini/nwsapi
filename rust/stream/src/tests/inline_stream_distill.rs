use super::*;

#[test]
fn cov_w12_stream_distill_extra() {
    let opts = DistillOptions::default();
    for html in [
        "<html><head><title>Test</title></head><body><div><p>Hello</p></div></body></html>",
        "<custom-long-tag id='x' class='a b'><span>text</span></custom-long-tag>",
    ] {
        let res = distill_html(html, &opts);
        let _ = res.to_json();
    }
}

#[test]
fn cov_w14_stream_distill_extra() {
    let opts = DistillOptions::default();
    let html = "<html><head><style>p{color:red}</style><script>var x=1;</script></head><body><main><h1>Title</h1><p>Para <a href='https://example.com'>link</a></p><ul><li>One</li><li>Two</li></ul><table><tr><th>H</th><td>D</td></tr></table></main></body></html>";
    let res = distill_html(html, &opts);
    let _ = res.to_json();
}

#[test]
fn cov_w15_stream_distill_truncation_and_streaming() {
    let zero_opts = DistillOptions {
        max_text_length: 0,
        ..DistillOptions::default()
    };
    let _ = distill_html("<div><p>Hello &amp; world</p></div>", &zero_opts);

    let short_opts = DistillOptions {
        max_text_length: 3,
        ..DistillOptions::default()
    };
    let _ = distill_html(
        "<div><p>Hello &amp; world</p><span>abcdef</span></div>",
        &short_opts,
    );

    let mut distiller = StreamingDistiller::new(short_opts);
    let stream_html = "<div><p>caf\u{00e9} &amp; &lt;tag&gt;</p></div>";
    for chunk in stream_html.as_bytes().chunks(2) {
        let _ = distiller.write(chunk);
    }
    let _ = distiller.finish();
}

#[test]
fn cov_w17_stream_distill_clusters() {
    let short_opts = DistillOptions {
        max_text_length: 3,
        ..DistillOptions::default()
    };
    let html_trunc = "<button>abcdef&amp;ghi</button><button>ab&amp;cdef</button>";
    let _ = distill_html(html_trunc, &short_opts);
    let mut sd = StreamingDistiller::new(short_opts);
    for ch in html_trunc.as_bytes().chunks(1) {
        let _ = sd.write(ch);
    }
    let _ = sd.finish();

    let opts = DistillOptions::default();
    let mut sd2 = StreamingDistiller::new(opts.clone());
    let utf8_split = "<p>\u{1F600}\u{00E9}\u{20AC} &amp;</p>".as_bytes();
    for ch in utf8_split.chunks(1) {
        let _ = sd2.write(ch);
    }
    let _ = sd2.write(b"<p>\xff\xfe</p>");
    let _ = sd2.finish();

    let complex = concat!(
        "<div id='dup'><custom-long-tag><button style='display:none'>h1</button>",
        "<button aria-hidden='true'>h2</button>",
        "<button class='btn'>ok</button>",
        "<span style='display:none'>s1</span><span aria-hidden='true'>s2</span>",
        "<div id='dup'>d</div></custom-long-tag></div>",
        "<script>var a='</script';</script>",
        "<div style='display:none"
    );
    let _ = distill_html(complex, &opts);
}

#[test]
fn cov_w18_8_stream_distill_gaps() {
    let zero_opts = DistillOptions {
        max_text_length: 0,
        ..DistillOptions::default()
    };
    let _ = distill_html("<div><p>Hello</p></div>", &zero_opts);

    let short_opts = DistillOptions {
        max_text_length: 3,
        ..DistillOptions::default()
    };
    let html_trunc = "<button>abcdef&amp;ghi</button><button>ab&amp;cdef</button>";
    let _ = distill_html(html_trunc, &short_opts);

    let mut sd = StreamingDistiller::new(short_opts);
    for ch in html_trunc.as_bytes().chunks(1) {
        if sd.write(ch) {
            break;
        }
    }
    let _ = sd.finish();

    let mut sd2 = StreamingDistiller::new(DistillOptions::default());
    for ch in "<p>\u{1F600}\u{00E9}\u{20AC} &amp;</p>"
        .as_bytes()
        .chunks(1)
    {
        let _ = sd2.write(ch);
    }
    let _ = sd2.write(b"<p>\xff\xfe</p>");
    let _ = sd2.finish();

    let max_el_opts = DistillOptions {
        max_elements: 1,
        ..DistillOptions::default()
    };
    let mut sd3 = StreamingDistiller::new(max_el_opts);
    for ch in b"<button>1</button><button>2</button>".chunks(2) {
        if sd3.write(ch) {
            break;
        }
    }
    let _ = sd3.finish();

    let long_text = "a".repeat(2100);
    let _ = distill_html(
        &format!("<!doctype html><html><body><p>{long_text} &amp; more</p></body></html>"),
        &DistillOptions::default(),
    );
}

#[test]
fn cov_w19_8_stream_distill_gaps() {
    // Incomplete UTF-8 tails split across writes + invalid UTF-8 recovery
    let mut sd = StreamingDistiller::new(DistillOptions::default());
    let _ = sd.write(b"<p>abc\xe2\x82");
    let _ = sd.write(b"\xacdef</p>");
    let _ = sd.write(b"<p>\xf0\x9f");
    let _ = sd.write(b"\x80</p>");
    let _ = sd.finish();

    // Oneshot with max_text_length truncation + non-ASCII + duplicate IDs + unclosed attr + hit_gt attrs
    let short_opts = DistillOptions {
        max_text_length: 3,
        ..DistillOptions::default()
    };
    let html = concat!(
        "<div id=\"dup\"><button class>abcdef\u{00E9}</button></div>",
        "<div id=\"dup\"><button hidden>123456</button></div>",
        "<div style><input disabled></div>",
        "<div id=\"unclosed"
    );
    let _ = distill_html(html, &short_opts);
}

#[test]
fn cov_w22_4_stream_distill_gaps() {
    let short_opts = DistillOptions {
        max_text_length: 4,
        ..DistillOptions::default()
    };
    // Hit hit_gt on style="display:none" and aria-hidden="true",
    // plus nested text collectors where one truncates on entity/non-ASCII while another doesn't,
    // plus unclosed attribute value at EOF.
    let html = concat!(
        "<div style=\"display:none\">hidden</div>",
        "<div aria-hidden=\"true\">hidden</div>",
        "<a href=\"/x\">a<button>123&amp;456</button></a>",
        "<div data-x=\"unclosed_eof"
    );
    let _ = distill_html(html, &short_opts);

    // Streaming with max_elements = 1 to trigger early abort
    let mut sd = StreamingDistiller::new(DistillOptions {
        max_elements: 1,
        ..DistillOptions::default()
    });
    for chunk in b"<button>one</button><button>two</button>".chunks(3) {
        if sd.write(chunk) {
            break;
        }
    }
    let _ = sd.finish();
}

#[test]
fn cov_w23_4_stream_distill_gaps() {
    let short_opts = DistillOptions {
        max_text_length: 4,
        ..DistillOptions::default()
    };
    // Multiple active_collectors where one is truncated and another is not when whitespace (cls == 2) arrives,
    // plus single truncated collector where active_collectors becomes empty on whitespace.
    let html = concat!(
        "<a href=\"/x\">12345<button>ab</button> </a>",
        "<a href=\"/y\">12345 </a>",
    );
    let _ = distill_html(html, &short_opts);

    let mut sd = StreamingDistiller::new(short_opts);
    for chunk in html.as_bytes().chunks(3) {
        if sd.write(chunk) {
            break;
        }
    }
    let _ = sd.write(b"<p>abc\xff</p>");
    let _ = sd.finish();
}
