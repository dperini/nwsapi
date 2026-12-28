//! Standalone `< 95 KB` Edge WASM entry point for `nwsapi-stream`
//! (zero `html5ever`, zero DOM tree, SIMD `StructBlockScanner` + 64/256-state NFA).

use nwsapi_stream::{
    distill_html_bytes, ChunkedRewriter, DistillOptions, RewriteAction, StreamSelectorError,
    StreamingDistiller,
};
use wasm_bindgen::prelude::*;

#[allow(clippy::needless_pass_by_value)]
#[optimize(size)]
fn to_js_err(err: StreamSelectorError) -> JsValue {
    #[cfg(target_arch = "wasm32")]
    {
        JsValue::from_str(err.as_str())
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = err.as_str();
        JsValue::NULL
    }
}

/// Stateful chunk-resumable HTML rewriter for Edge Workers / browser `TransformStream`.
#[wasm_bindgen]
pub struct WasmChunkedRewriter {
    inner: ChunkedRewriter,
    in_slab: Vec<u8>,
    out_slab: Vec<u8>,
}

#[wasm_bindgen]
impl WasmChunkedRewriter {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: ChunkedRewriter::new(),
            in_slab: Vec::new(),
            out_slab: Vec::new(),
        }
    }

    /// Add a CSS class to elements matching `selector`.
    pub fn on_add_class(&mut self, selector: &str, class_name: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::AddClass(class_name.to_owned()))
            .map_err(to_js_err)?;
        Ok(())
    }

    /// Remove a CSS class from elements matching `selector`.
    pub fn on_remove_class(&mut self, selector: &str, class_name: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::RemoveClass(class_name.to_owned()))
            .map_err(to_js_err)?;
        Ok(())
    }

    /// Set or replace an attribute on elements matching `selector`.
    pub fn on_set_attr(&mut self, selector: &str, name: &str, value: &str) -> Result<(), JsValue> {
        self.inner
            .on(
                selector,
                RewriteAction::SetAttr(name.to_owned(), value.to_owned()),
            )
            .map_err(to_js_err)?;
        Ok(())
    }

    /// Remove an attribute from elements matching `selector`.
    pub fn on_remove_attr(&mut self, selector: &str, name: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::RemoveAttr(name.to_owned()))
            .map_err(to_js_err)?;
        Ok(())
    }

    /// Prepend raw HTML immediately inside elements matching `selector`.
    pub fn on_prepend_inner(&mut self, selector: &str, html: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::PrependInner(html.to_owned()))
            .map_err(to_js_err)?;
        Ok(())
    }

    /// Append raw HTML immediately before closing elements matching `selector`.
    pub fn on_append_inner(&mut self, selector: &str, html: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::AppendInner(html.to_owned()))
            .map_err(to_js_err)?;
        Ok(())
    }

    /// Strip elements matching `selector` and their subtrees.
    pub fn on_remove_element(&mut self, selector: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::RemoveElement)
            .map_err(to_js_err)?;
        Ok(())
    }

    /// Feed a UTF-8 HTML chunk and return the rewritten output produced so far.
    #[must_use]
    pub fn write(&mut self, chunk: &str) -> String {
        self.inner.write(chunk)
    }

    /// Feed a raw byte chunk and return rewritten bytes.
    #[must_use]
    pub fn write_bytes(&mut self, chunk: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(chunk.len() + 32);
        self.inner.write_bytes(chunk, &mut out);
        out
    }

    /// Zero-copy slab write: rewrites `chunk` into the reusable internal output
    /// slab and returns the written byte length. JS callers read a direct
    /// `Uint8Array(wasm.memory.buffer, rewriter.slab_ptr(), len)` view without
    /// per-chunk heap allocation.
    pub fn write_into_slab(&mut self, chunk: &[u8]) -> u32 {
        self.out_slab.clear();
        self.inner.write_bytes(chunk, &mut self.out_slab);
        self.out_slab.len() as u32
    }

    /// Ensure the reusable bidirectional input slab has at least `len` bytes
    /// and return its WASM linear-memory pointer so JS can `.set(chunk)` directly
    /// without per-chunk `wasm-bindgen` `Vec<u8>` allocation.
    pub fn reserve_in_slab(&mut self, len: u32) -> *mut u8 {
        let needed = len as usize;
        if self.in_slab.len() < needed {
            self.in_slab.resize(needed, 0);
        }
        self.in_slab.as_mut_ptr()
    }

    /// Pointer into WASM linear memory for the bidirectional input slab.
    #[must_use]
    pub fn in_slab_ptr(&mut self) -> *mut u8 {
        self.in_slab.as_mut_ptr()
    }

    /// Process the first `len` bytes written into `in_slab_ptr()` into the
    /// reusable output slab (`slab_ptr()`) and return the output byte length.
    pub fn write_in_slab(&mut self, len: u32) -> u32 {
        let n = (len as usize).min(self.in_slab.len());
        self.out_slab.clear();
        self.inner
            .write_bytes(&self.in_slab[..n], &mut self.out_slab);
        self.out_slab.len() as u32
    }

    /// Zero-copy slab finish: flushes remaining buffered bytes and open
    /// `AppendInner` payloads into the reusable internal output slab and
    /// returns the byte length.
    pub fn finish_into_slab(&mut self) -> u32 {
        self.out_slab.clear();
        self.inner.finish_bytes(&mut self.out_slab);
        self.out_slab.len() as u32
    }

    /// Pointer into WASM linear memory for the current output slab contents.
    #[must_use]
    pub fn slab_ptr(&self) -> *const u8 {
        self.out_slab.as_ptr()
    }

    /// Byte length of the current output slab contents.
    #[must_use]
    pub fn slab_len(&self) -> u32 {
        self.out_slab.len() as u32
    }

    /// Flush remaining buffered bytes and open `AppendInner` payloads as UTF-8.
    #[must_use]
    pub fn finish(&mut self) -> String {
        self.inner.finish()
    }

    /// Flush remaining buffered bytes and open `AppendInner` payloads as bytes.
    #[must_use]
    pub fn finish_bytes(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        self.inner.finish_bytes(&mut out);
        out
    }

    /// Reset streaming state while keeping compiled rules for reuse.
    pub fn reset(&mut self) {
        self.inner.reset();
        self.in_slab.clear();
        self.out_slab.clear();
    }
}

impl Default for WasmChunkedRewriter {
    fn default() -> Self {
        Self::new()
    }
}

/// Stateful chunk-resumable AI-agent HTML distiller.
#[wasm_bindgen]
pub struct WasmStreamingDistiller {
    inner: Option<StreamingDistiller>,
}

#[wasm_bindgen]
impl WasmStreamingDistiller {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new(max_elements: u32, max_text_length: u32, include_landmarks: bool) -> Self {
        let opts = DistillOptions {
            max_elements: max_elements as usize,
            max_text_length: max_text_length as usize,
            include_landmarks,
            ..DistillOptions::default()
        };
        Self {
            inner: Some(StreamingDistiller::new(opts)),
        }
    }

    /// Feed a raw UTF-8 byte chunk. Returns `true` when `max_elements` has been
    /// exceeded so the caller can abort reading the upstream response body.
    pub fn write_bytes(&mut self, chunk: &[u8]) -> bool {
        self.inner.as_mut().is_none_or(|d| d.write(chunk))
    }

    /// Feed a string chunk. Returns `true` on early abort.
    pub fn write_str(&mut self, chunk: &str) -> bool {
        self.inner.as_mut().is_none_or(|d| d.write_str(chunk))
    }

    /// Finalize and serialize the distilled representation as compact JSON.
    #[must_use]
    pub fn finish_json(&mut self) -> String {
        self.inner
            .take()
            .map_or_else(|| "{}".to_owned(), |d| d.finish().to_json())
    }
}

/// One-shot HTML byte distillation returning compact JSON.
#[wasm_bindgen]
#[must_use]
pub fn distill_html_json(
    html: &[u8],
    max_elements: u32,
    max_text_length: u32,
    include_landmarks: bool,
) -> String {
    let opts = DistillOptions {
        max_elements: max_elements as usize,
        max_text_length: max_text_length as usize,
        include_landmarks,
        ..DistillOptions::default()
    };
    distill_html_bytes(html, &opts).to_json()
}

/// One-shot SIMD NFA match count for a single forward CSS selector.
#[wasm_bindgen]
pub fn stream_count_selector(html: &str, selector: &str) -> Result<u32, JsValue> {
    ChunkedRewriter::count_selector_str(selector, html)
        .map(|c| c as u32)
        .map_err(to_js_err)
}

/// One-shot SIMD NFA rewrite adding `class_name` to all `selector` matches.
/// Delegates to [`ChunkedRewriter`] so `nwsapi-stream-wasm` compiles a single
/// rewriter monomorphization.
#[wasm_bindgen]
pub fn rewrite_html_add_class(
    html: &str,
    selector: &str,
    class_name: &str,
) -> Result<String, JsValue> {
    let mut rw = ChunkedRewriter::new();
    rw.on(selector, RewriteAction::AddClass(class_name.to_owned()))
        .map_err(to_js_err)?;
    let mut out = rw.write(html);
    let tail = rw.finish();
    if !tail.is_empty() {
        out.push_str(&tail);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{
        distill_html_json, rewrite_html_add_class, stream_count_selector, WasmChunkedRewriter,
        WasmStreamingDistiller,
    };

    #[test]
    #[allow(unsafe_code)]
    fn bidirectional_in_slab_preserves_multibyte_utf8_and_rawtext_across_chunks() {
        let mut rw = WasmChunkedRewriter::default();
        rw.on_add_class("p.msg", "seen").expect("valid selector");
        let html = concat!(
            "<p class=\"msg\">café 日本語 🚀</p>",
            "<script>const s = '<p class=\"msg\">ignored</p>';</script>",
            "<p class=\"msg\">end</p>",
            "<span"
        );
        let bytes = html.as_bytes();
        let mut collected = Vec::new();
        // Feed 3-byte chunks to split multi-byte UTF-8 code points and rawtext tags.
        for chunk in bytes.chunks(3) {
            let ptr = rw.reserve_in_slab(chunk.len() as u32);
            assert_eq!(ptr, rw.in_slab_ptr());
            // SAFETY: `reserve_in_slab(chunk.len())` guarantees at least `chunk.len()`
            // writable bytes at `ptr`.
            unsafe {
                std::ptr::copy_nonoverlapping(chunk.as_ptr(), ptr, chunk.len());
            }
            let out_len = rw.write_in_slab(chunk.len() as u32) as usize;
            assert_eq!(out_len, rw.slab_len() as usize);
            if out_len > 0 {
                // SAFETY: `write_in_slab` wrote `out_len` initialized bytes at `slab_ptr()`.
                let slice = unsafe { std::slice::from_raw_parts(rw.slab_ptr(), out_len) };
                collected.extend_from_slice(slice);
            }
        }
        let tail_len = rw.finish_into_slab() as usize;
        if tail_len > 0 {
            // SAFETY: `finish_into_slab` wrote `tail_len` initialized bytes at `slab_ptr()`.
            let slice = unsafe { std::slice::from_raw_parts(rw.slab_ptr(), tail_len) };
            collected.extend_from_slice(slice);
        }
        let result = String::from_utf8(collected).expect("valid UTF-8 output");
        assert!(result.contains("<p class=\"msg seen\">café 日本語 🚀</p>"));
        assert!(result.contains("<script>const s = '<p class=\"msg\">ignored</p>';</script>"));
        assert!(result.contains("<p class=\"msg seen\">end</p>"));
        rw.reset();
        assert_eq!(rw.slab_len(), 0);
    }

    #[test]
    fn rewriter_actions_and_one_shot_helpers_cover_all_paths() {
        let mut rw = WasmChunkedRewriter::new();
        rw.on_add_class("div.a", "added").expect("add class");
        rw.on_remove_class("div.a", "old").expect("remove class");
        rw.on_set_attr("div.a", "data-ok", "1").expect("set attr");
        rw.on_remove_attr("div.a", "data-drop")
            .expect("remove attr");
        rw.on_prepend_inner("div.a", "<i>pre</i>").expect("prepend");
        rw.on_append_inner("div.a", "<b>post</b>").expect("append");
        rw.on_remove_element("span.rm").expect("remove element");

        let html = r#"<div class="a old" data-drop="x">body<span class="rm">gone</span></div>"#;
        let out = format!("{}{}", rw.write(html), rw.finish());
        assert!(out.contains("added"));
        assert!(!out.contains("old"));
        assert!(out.contains(r#"data-ok="1""#));
        assert!(!out.contains("data-drop"));
        assert!(out.contains("<i>pre</i>"));
        assert!(out.contains("<b>post</b>"));
        assert!(!out.contains("gone"));

        rw.reset();
        let mut out_bytes = rw.write_bytes(html.as_bytes());
        out_bytes.extend_from_slice(&rw.finish_bytes());
        assert!(String::from_utf8(out_bytes)
            .expect("utf8")
            .contains("added"));

        rw.reset();
        let slab_len = rw.write_into_slab(html.as_bytes());
        assert!(slab_len > 0);
        let _ = rw.finish_into_slab();

        let count = stream_count_selector("<ul><li>1</li><li>2</li></ul>", "li").expect("count");
        assert_eq!(count, 2);

        let rewritten =
            rewrite_html_add_class("<p class=\"x\">hi</p>", "p.x", "y").expect("rewrite");
        assert!(rewritten.contains("x y"));

        // Incomplete trailing tag flushes non-empty tail on finish().
        let with_tail = rewrite_html_add_class("<p class=\"x\">hi</p><span", "p.x", "y")
            .expect("rewrite with tail");
        assert!(with_tail.ends_with("<span"));

        // Invalid selector error paths route through to_js_err cleanly.
        assert!(rw.on_add_class("", "x").is_err());
        assert!(rw.on_remove_class("", "x").is_err());
        assert!(rw.on_set_attr("", "a", "b").is_err());
        assert!(rw.on_remove_attr("", "a").is_err());
        assert!(rw.on_prepend_inner("", "x").is_err());
        assert!(rw.on_append_inner("", "x").is_err());
        assert!(rw.on_remove_element("").is_err());
        assert!(stream_count_selector("<p></p>", "").is_err());
        assert!(rewrite_html_add_class("<p></p>", "", "x").is_err());
    }

    #[test]
    fn streaming_and_one_shot_distillers_emit_json() {
        let mut distiller = WasmStreamingDistiller::new(16, 64, true);
        let _ = distiller.write_bytes(b"<main><button>Save</button>");
        let _ = distiller.write_str("<a href=\"/ok\">Go</a></main>");
        let json = distiller.finish_json();
        assert!(json.contains("Save"));
        // Calling after finish returns empty object / early-abort true.
        assert!(distiller.write_bytes(b"<p>x</p>"));
        assert!(distiller.write_str("<p>x</p>"));
        assert_eq!(distiller.finish_json(), "{}");

        let oneshot = distill_html_json(b"<nav><a href=\"/\">Home</a></nav>", 16, 64, true);
        assert!(oneshot.contains("Home"));
    }
}
