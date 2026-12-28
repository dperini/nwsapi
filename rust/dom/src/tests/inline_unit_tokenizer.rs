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
fn cov_w9_inline_unit_tokenizer_branches() {
    struct LocalTolerantSink;
    impl TokenSink for LocalTolerantSink {
        type Handle = ();
        fn process_token(&self, _: Token, _: u64) -> TokenSinkResult<()> {
            TokenSinkResult::Continue
        }
    }

    let inputs = [
        "<plaintext>a\r\nb",
        "<script><!x</script>",
        "<script><!-x</script>",
        "<script><!-- ---></script>",
        "<script><!--<\0</script>",
        "<script><!--<script1></script>",
        "<script><!--<script><x</script>",
        "<script><!--<script></notscript></script>",
        "<script><!--<script></script1></script>",
        "<div \"a>",
        "<div a\"b>",
        "<div a \"b>",
        "<div a=\"x\r\ny\">",
        "<div a='x\r\ny'>",
        "<!--<<-->",
        "<!--<!x-->",
        "<!--<!-x-->",
        "<!--<!-->",
        "<!--<",
        "<!--<!",
        "<!--<!-",
        "<!--<!--",
    ];

    for html in inputs {
        let tok = Tokenizer::new(LocalTolerantSink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        queue.push_back(StrTendril::from(html));
        let _ = tok.feed(&queue);
        tok.end();
    }
}

#[test]
fn cov_w10_unit_tokenizer_extra() {
    struct LocalTolerantSink;
    impl TokenSink for LocalTolerantSink {
        type Handle = ();
        fn process_token(&self, _: Token, _: u64) -> TokenSinkResult<()> {
            TokenSinkResult::Continue
        }
    }
    let inputs = [
        "<!DOCTYPE\r\nhtml>",
        "<title>\n\r</title>",
        "<script><!--<script1></script1>--></script>",
        "<script><!--<script>-<a--></script>",
        "<script><!-- -\0 --></script>",
        "<script><!a</script>",
        "<script><!-a</script>",
        "<script><!-- --- --></script>",
        "<div \"a=1>",
        "<div '=1>",
        "<script><!--<script></foo>--></script>",
        "<script><!--<script></1>--></script>",
        "<div a \"b=1>",
        "<!--<<!-->",
        "<!--<!a-->",
        "<!--<!-a-->",
        "<!--<!-->",
    ];
    for html in inputs {
        let tok = Tokenizer::new(LocalTolerantSink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        queue.push_back(StrTendril::from(html));
        let _ = tok.feed(&queue);
        tok.end();
    }
}

#[test]
fn cov_w11_unit_tokenizer_targeted() {
    struct LocalTolerantSink;
    impl TokenSink for LocalTolerantSink {
        type Handle = ();
        fn process_token(&self, _: Token, _: u64) -> TokenSinkResult<()> {
            TokenSinkResult::Continue
        }
    }
    let inputs = [
        "<script><!--<script>--\0--<---</script>",
        "<title></1</title>",
        "<script><!a</script>",
        "<script><!-a</script>",
        "<!--a<<-->",
        "<!--a<!x-->",
        "<!--a<!-x-->",
        "<!--a<",
        "<!--a<!",
        "<!--a<!-",
        "<!--a<!--",
        "&#27;",
        "<title>&#27;</title>",
        "<div a=\"&#27;\">",
    ];
    for html in inputs {
        let tok = Tokenizer::new(LocalTolerantSink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        queue.push_back(StrTendril::from(html));
        let _ = tok.feed(&queue);
        tok.end();
    }
}

#[test]
fn cov_w12_unit_tokenizer_u8_and_u16_sinks() {
    use crate::rtdom::Tree;
    let cases = [
        "<plaintext>a\r\nb\0c",
        "<script><!x</script>",
        "<script><!-x</script>",
        "<script><!-- ---></script>",
        "<script><!--\0</script>",
        "<script><!--<\0</script>",
        "<script><!--<script1></script>",
        "<script><!--<script><x</script>",
        "<script><!--<script></notscript></script>",
        "<script><!--<script></script1></script>",
        "<script><!--<script>--></script>",
        "<script><!--<script>--!></script>",
        "<script><!--<script><</script>",
        "<script><!--<script>-</script>",
        "<script><!--<script>--</script>",
        "<div \"a>",
        "<div a\"b>",
        "<div a \"b>",
        "<div a=\"x\r\ny\">",
        "<div a='x\r\ny'>",
        "<div a=x\r\ny>",
        "<div a=x\"y>",
        "<div a=x'y>",
        "<div a=x<y>",
        "<div a=x=y>",
        "<div a=x`y>",
        "<textarea>a\r\nb</textarea>",
        "<title>a\r\nb</title>",
        "<style>a\r\nb</style>",
        "<!--->",
        "<!--\r\n-->",
        "<!doctype html>",
        "<?xml?>",
        "<123>",
        "</123>",
        "</>",
        "<div/>",
        "<div / >",
        "<div a = b >",
        "<div a=\"1\"b=\"2\">",
    ];
    for html in cases {
        let _ = Tree::parse_with_source_positions(html);
        let mut units: Vec<u16> = html.encode_utf16().collect();
        units.push(0xD800);
        let _ = Tree::parse_utf16(&units);
    }
}

#[test]
fn cov_w13_inline_unit_tokenizer_remaining_branches() {
    let cases = [
        "<pre>\r\nhello</pre>",
        "<textarea>\r\nhello</textarea>",
        "<script><!--\0--></script>",
        "<div a=1\"b>",
        "<div a=1'b>",
        "<div a=1<b c=2>",
    ];
    for html in cases {
        let _ = crate::rtdom::Tree::parse_with_source_positions(html);
    }
}

#[test]
fn cov_w14_unit_tokenizer_switching_and_chunked() {
    struct SwitchingSink;
    impl TokenSink for SwitchingSink {
        type Handle = ();
        fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
            if let Token::TagToken(ref tag) = token {
                if tag.kind == TagKind::StartTag {
                    return match tag.name.as_ref() {
                        "script" => TokenSinkResult::RawData(states::ScriptData),
                        "title" | "textarea" => TokenSinkResult::RawData(states::Rcdata),
                        "style" => TokenSinkResult::RawData(states::Rawtext),
                        "plaintext" => TokenSinkResult::Plaintext,
                        _ => TokenSinkResult::Continue,
                    };
                }
            }
            TokenSinkResult::Continue
        }
    }

    let inputs = [
        "<plaintext>a\r\nb\0c",
        "<title>a\r\n&#27;</title>",
        "<textarea>a\r\nb</textarea>",
        "<style>a\r\nb</style>",
        "<script><!x</script>",
        "<script><!-x</script>",
        "<script><!-- -\0 --></script>",
        "<script><!-- ---></script>",
        "<script><!--<\0</script>",
        "<script><!--<script1></script>",
        "<script><!--<script><x</script>",
        "<script><!--<script></notscript></script>",
        "<script><!--<script></script1></script>",
        "<div \"a>",
        "<div 'a>",
        "<div <a>",
        "<div =a>",
        "<div a \"b>",
        "<div a 'b>",
        "<div a <b=>",
        "&#27;",
        "<div a=\"&#27;\">",
        "<!--a<",
        "<!--a<!",
        "<!--a<!-",
        "<!--a<!--",
        "<!--a<<-->",
        "<!--a<!x-->",
        "<!--a<!-x-->",
        "<!--a<!-->",
    ];

    for html in inputs {
        let tok = Tokenizer::new(SwitchingSink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        for ch in html.chars() {
            let mut buf = [0u8; 4];
            queue.push_back(StrTendril::from(ch.encode_utf8(&mut buf) as &str));
            let _ = tok.feed(&queue);
        }
        tok.end();
    }
}

#[test]
fn tokenizer_uncovered_branch_cases() {
    struct Sink;
    impl TokenSink for Sink {
        type Handle = ();
        fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
            if let Token::TagToken(tag) = token {
                if tag.kind == StartTag && tag.name.as_ref() == "title" {
                    return TokenSinkResult::RawData(states::Rcdata);
                }
            }
            TokenSinkResult::Continue
        }
    }

    let inputs = [
        "&#27;",
        "<title>&#27;</title>",
        "<div a=\"&#27;\">",
        "<div a=&#27;>",
        "<div \0>",
        "<div a \0>",
        "<div \"a>",
        "<div 'a>",
        "<div <a>",
        "<div a \"b>",
        "<div a 'b>",
        "<div a <b=>",
    ];

    for html in inputs {
        let tok = Tokenizer::new(Sink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        queue.push_back(StrTendril::from(html));
        let _ = tok.feed(&queue);
        tok.end();
    }
}

#[test]
fn cov_w17_unit_tokenizer_clusters() {
    struct Sink;
    impl TokenSink for Sink {
        type Handle = ();
        fn process_token(&self, _token: Token, _line_number: u64) -> TokenSinkResult<()> {
            TokenSinkResult::Continue
        }
    }

    for html in [
        "a\r\nb",
        "<div \"=a>",
        "<div '=a>",
        "<div <=a>",
        "<div ==a>",
        "<div a \"=b>",
        "<div a '=b>",
        "<div a <=b>",
        "<!-- comment -->",
        "<!DOCTYPE html>",
    ] {
        let tok = Tokenizer::new(Sink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        queue.push_back(StrTendril::from(html));
        let _ = tok.feed(&queue);
        tok.end();
    }
}

#[test]
fn cov_w18_unit_tokenizer_escape() {
    struct Sink;
    impl TokenSink for Sink {
        type Handle = ();
        fn process_token(&self, token: Token, _line_number: u64) -> TokenSinkResult<()> {
            if let TagToken(tag) = token {
                if tag.kind == StartTag && tag.name.as_ref() == "title" {
                    return TokenSinkResult::RawData(states::Rcdata);
                }
            }
            TokenSinkResult::Continue
        }
    }

    let esc = format!("&#x{:x};", super::super::parser_units::ESCAPE as u32);
    let inputs = [
        esc.clone(),
        format!("<title>{esc}</title>"),
        format!("<div a=\"{esc}\">"),
    ];
    for html in inputs {
        let tok = Tokenizer::new(Sink, TokenizerOpts::default());
        let queue = BufferQueue::default();
        queue.push_back(StrTendril::from(html));
        let _ = tok.feed(&queue);
        tok.end();
    }
}
