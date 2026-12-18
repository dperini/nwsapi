//! Zero-DOM streaming CSS4 selector matcher, chunked HTML rewriter, and
//! streaming AI-agent distiller (`nwsapi-stream`).
//!
//! Zero `html5ever` dependency: operates directly on `&[u8]` / `&str` HTML
//! streams using a 64-state bitmask NFA + 64-byte SIMD `StructBlockScanner`
//! with O(depth) stack memory.

use smallvec::SmallVec;
use smol_str::SmolStr;

pub mod chunked;
pub mod compiler;
pub mod distill;
pub mod nfa;
mod scanner;
pub mod wide_nfa;

/// Snapshot of a matched element captured during streaming without allocating
/// a DOM tree.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamMatch {
    /// Index of the selector rule that matched.
    pub rule_index: usize,
    /// Lowercase ASCII tag name.
    pub tag: SmolStr,
    /// Optional `id` attribute value.
    pub id: Option<SmolStr>,
    /// Whitespace-split `class` tokens.
    pub classes: SmallVec<[SmolStr; 4]>,
    /// All `(local_name, value)` attributes on the start tag.
    pub attrs: SmallVec<[(SmolStr, SmolStr); 4]>,
    /// 1-based nesting depth (`1` for document root element).
    pub depth: usize,
}

/// Zero-copy borrowed view of a matched element yielded by streaming scans.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StreamMatchRef<'a> {
    /// Index of the selector rule that matched.
    pub rule_index: usize,
    /// Lowercase ASCII tag name.
    pub tag: &'a str,
    /// Optional `id` attribute value.
    pub id: Option<&'a str>,
    /// Whitespace-split `class` tokens.
    pub classes: &'a [&'a str],
    /// All `(local_name, value)` attributes on the start tag.
    pub attrs: &'a [(&'a str, &'a str)],
    /// 1-based nesting depth (`1` for document root element).
    pub depth: usize,
}

impl StreamMatchRef<'_> {
    /// Materialize an owned [`StreamMatch`] from this borrowed view.
    #[must_use]
    pub fn to_owned_match(&self) -> StreamMatch {
        StreamMatch {
            rule_index: self.rule_index,
            tag: SmolStr::new(self.tag),
            id: self.id.map(SmolStr::new),
            classes: self.classes.iter().map(|&c| SmolStr::new(c)).collect(),
            attrs: self
                .attrs
                .iter()
                .map(|&(k, v)| (SmolStr::new(k), SmolStr::new(v)))
                .collect(),
            depth: self.depth,
        }
    }
}

/// Transformation applied to every element matching a streaming selector rule.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RewriteAction {
    /// Add a CSS class token if not already present.
    AddClass(String),
    /// Remove a CSS class token if present.
    RemoveClass(String),
    /// Set or replace an HTML attribute `(name, value)`.
    SetAttr(String, String),
    /// Remove an HTML attribute by lowercase name.
    RemoveAttr(String),
    /// Insert raw HTML immediately after the matched start tag.
    PrependInner(String),
    /// Insert raw HTML immediately before the matched end tag.
    AppendInner(String),
    /// Strip the entire matched element and its subtree from the stream.
    RemoveElement,
}

pub use chunked::{ChunkedRewriter, DEFAULT_MAX_BUFFERED_TAG_BYTES};
pub use compiler::{CompiledStreamSelector, StreamSelectorError};
pub use distill::{
    distill_html, distill_html_bytes, DistillOptions, StreamDistillResult, StreamDistilledElement,
    StreamingDistiller,
};
pub use nfa::{
    count_nfa, count_nfa_total, rewrite_nfa_single_pass, scan_nfa, scan_nfa_batch, scan_nfa_owned,
    scan_nfa_ref, NfaProgram, ScanTagEvent, StreamMatchBatch,
};
pub use wide_nfa::{WideMask, WideNfaProgram};
