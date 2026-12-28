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
fn cov_w12_conformance_branches() {
    let html = "<!doctype html><html><body><div><p>hello</p></div></body></html>";
    let _ = Tree::parse_with_source_positions(html);
    let _ = Tree::parse(html);
}

#[test]
fn cov_w14_conformance_parse_dat() {
    let dat = "#data\n<p>hi</p>\n#errors\n#document\n| <html>\n|   <head>\n|   <body>\n|     <p>\n|       \"hi\"\n";
    let cases = parse_dat(dat);
    assert_eq!(cases.len(), 1);
}

#[test]
fn cov_w17_conformance_gaps() {
    let dat = "#data\n<p>hi</p>\n#document\n| <html>";
    let cases = parse_dat(dat);
    assert_eq!(cases.len(), 1);
    let empty_dir = std::env::temp_dir().join("nwsapi_w17_empty_conformance");
    let _ = std::fs::create_dir_all(&empty_dir);
    run_full_document_conformance_in(&empty_dir);
    let _ = std::fs::remove_dir_all(&empty_dir);
}

#[test]
fn cov_w19_conformance_gaps() {
    let dat = "#data\n<p>hi</p>\n#document\n| <html>";
    let cases = parse_dat(dat);
    assert_eq!(cases.len(), 1);
    let empty_dir = std::env::temp_dir().join("nwsapi_w19_empty_conformance");
    let _ = std::fs::create_dir_all(&empty_dir);
    run_full_document_conformance_in(&empty_dir);
    let _ = std::fs::remove_dir_all(&empty_dir);
}

#[test]
fn cov_w23_eval_conformance_case() {
    let dat = "#data\n<p>hi</p>\n#errors\n#document\n| <html>\n|   <head>\n|   <body>\n|     <p>\n|       \"hi\"\n";
    let cases = parse_dat(dat);
    assert_eq!(cases.len(), 1);
    let res = eval_conformance_case(&cases[0]);
    assert!(matches!(res, Some((_, true))));
}
