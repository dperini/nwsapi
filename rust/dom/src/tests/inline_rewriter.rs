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
fn cov_w12_rewriter_extra() {
    let mut rw = StreamingRewriter::new();
    let _ = rw.on(
        "div",
        RewriteAction::PrependInner("<span>appended</span>".into()),
    );
    let _ = rw.on("p", RewriteAction::AddClass("x".into()));
    let _ = rw.rewrite_chunks(["<div><p>inner</p></DIV>", "<div>unclosed"]);
}

#[test]
fn cov_w14_rewriter_extra() {
    let mut rw = StreamingRewriter::new();
    let _ = rw.on("div", RewriteAction::AppendInner("<span>end</span>".into()));
    let _ = rw.on("p", RewriteAction::AppendInner("<em>!</em>".into()));
    let _ = rw.on("b", RewriteAction::RemoveElement);
    let _ = rw.rewrite_chunks([
        "<!DOCTYPE html><div><p>hi</p><b>del</b></DIV>",
        "<div>unclosed",
    ]);
}

#[test]
fn cov_w17_rewriter_clusters() {
    let mut rw = StreamingRewriter::new();
    let _ = rw.on("div", RewriteAction::AppendInner("<span>end</span>".into()));
    let _ = rw.on("b", RewriteAction::RemoveElement);
    let out = rw.rewrite_chunks(["<!DOCTYPE><div><b>del</b></DIV><div>unclosed"]);
    assert!(out.contains("<span>end</span>"));
    assert!(!out.contains("del"));
}

#[test]
fn cov_w19_8_rewriter_gaps() {
    let mut rw = StreamingRewriter::new();
    let _ = rw.on("div", RewriteAction::AppendInner("<span>end</span>".into()));
    let _ = rw.on("b", RewriteAction::RemoveElement);
    let out = rw.rewrite_chunks(["<div><b>del</b><br class=\"x\" /></DIV><div>unclosed"]);
    assert!(out.contains("<span>end</span>"));
    assert!(!out.contains("del"));
}
