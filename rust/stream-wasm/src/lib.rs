//! Standalone `< 95 KB` Edge WASM entry point for `nwsapi-stream`
//! (zero `html5ever`, zero DOM tree, SIMD `StructBlockScanner` + 64/256-state NFA).

use nwsapi_stream::{
    distill_html_bytes, ChunkedRewriter, DistillOptions, RewriteAction, StreamingDistiller,
};
use wasm_bindgen::prelude::*;

/// Stateful chunk-resumable HTML rewriter for Edge Workers / browser `TransformStream`.
#[wasm_bindgen]
pub struct WasmChunkedRewriter {
    inner: ChunkedRewriter,
    out_slab: Vec<u8>,
}

#[wasm_bindgen]
impl WasmChunkedRewriter {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: ChunkedRewriter::new(),
            out_slab: Vec::new(),
        }
    }

    /// Add a CSS class to elements matching `selector`.
    pub fn on_add_class(&mut self, selector: &str, class_name: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::AddClass(class_name.to_owned()))
            .map_err(|e| JsValue::from_str(e.as_str()))?;
        Ok(())
    }

    /// Remove a CSS class from elements matching `selector`.
    pub fn on_remove_class(&mut self, selector: &str, class_name: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::RemoveClass(class_name.to_owned()))
            .map_err(|e| JsValue::from_str(e.as_str()))?;
        Ok(())
    }

    /// Set or replace an attribute on elements matching `selector`.
    pub fn on_set_attr(&mut self, selector: &str, name: &str, value: &str) -> Result<(), JsValue> {
        self.inner
            .on(
                selector,
                RewriteAction::SetAttr(name.to_owned(), value.to_owned()),
            )
            .map_err(|e| JsValue::from_str(e.as_str()))?;
        Ok(())
    }

    /// Remove an attribute from elements matching `selector`.
    pub fn on_remove_attr(&mut self, selector: &str, name: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::RemoveAttr(name.to_owned()))
            .map_err(|e| JsValue::from_str(e.as_str()))?;
        Ok(())
    }

    /// Prepend raw HTML immediately inside elements matching `selector`.
    pub fn on_prepend_inner(&mut self, selector: &str, html: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::PrependInner(html.to_owned()))
            .map_err(|e| JsValue::from_str(e.as_str()))?;
        Ok(())
    }

    /// Append raw HTML immediately before closing elements matching `selector`.
    pub fn on_append_inner(&mut self, selector: &str, html: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::AppendInner(html.to_owned()))
            .map_err(|e| JsValue::from_str(e.as_str()))?;
        Ok(())
    }

    /// Strip elements matching `selector` and their subtrees.
    pub fn on_remove_element(&mut self, selector: &str) -> Result<(), JsValue> {
        self.inner
            .on(selector, RewriteAction::RemoveElement)
            .map_err(|e| JsValue::from_str(e.as_str()))?;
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
        .map_err(|e| JsValue::from_str(e.as_str()))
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
        .map_err(|e| JsValue::from_str(e.as_str()))?;
    let mut out = rw.write(html);
    let tail = rw.finish();
    if !tail.is_empty() {
        out.push_str(&tail);
    }
    Ok(out)
}
