//! Build for wasm32-unknown-unknown and generate browser glue with wasm-bindgen --target web.
//! Pass the initialized module to the JavaScript engine’s createWasmInstalledQuery method.

mod shared_soa;
pub use shared_soa::SharedSoaBuffer;

use nwsapi::stream::{RewriteAction, StreamingMatcher, StreamingRewriter};
use nwsapi::{
    CompiledSelector, FormProp, HasFeatures, HasRelationship, HasRoute, HostSnapshot, SelectorSet,
    SelectorState, Tree, VERSION,
};
use wasm_bindgen::prelude::*;

/// Run a zero-DOM streaming CSS4 scan over `html` for a newline-separated list
/// of selectors, returning the count of matches per selector.
#[wasm_bindgen]
#[must_use]
pub fn stream_match_counts(html: &str, selectors_newline: &str) -> Vec<u32> {
    let selectors: Vec<&str> = selectors_newline
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let Ok(matcher) = StreamingMatcher::compile(&selectors) else {
        return Vec::new();
    };
    matcher
        .count_per_rule(html)
        .into_iter()
        .map(|c| u32::try_from(c).unwrap_or(u32::MAX))
        .collect()
}

/// Rewrite `html` in a single zero-DOM streaming pass, adding `class_name` to
/// every element matching `selector`.
#[wasm_bindgen]
#[must_use]
pub fn stream_rewrite_add_class(html: &str, selector: &str, class_name: &str) -> String {
    let mut rewriter = StreamingRewriter::new();
    if rewriter
        .on(selector, RewriteAction::AddClass(class_name.to_owned()))
        .is_err()
    {
        return html.to_owned();
    }
    rewriter.rewrite(html)
}

/// Evaluate a newline-separated list of CSS4 selectors against `html` in a
/// single `SelectorSet::match_all` pass, returning per-rule match counts.
#[wasm_bindgen]
#[must_use]
pub fn selector_set_counts_html(html: &str, selectors_newline: &str) -> Vec<u32> {
    let selectors: Vec<&str> = selectors_newline
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let Ok(set) = SelectorSet::compile(&selectors) else {
        return Vec::new();
    };
    let tree = Tree::parse(html);
    let res = set.match_all(&tree, None);
    res.matches
        .into_iter()
        .map(|m| u32::try_from(m.len()).unwrap_or(u32::MAX))
        .collect()
}

/// Return the NWSAPI engine version represented by this WebAssembly module.
#[wasm_bindgen]
#[must_use]
pub fn version() -> String {
    VERSION.to_owned()
}

#[wasm_bindgen]
pub struct HostQueryPlan {
    plan: CompiledSelector,
}

#[wasm_bindgen]
#[must_use]
#[allow(clippy::needless_pass_by_value)]
pub fn compile_host_selector(
    selector: &[u16],
    jquery_enabled: bool,
    forgiving: bool,
    not_equal_operator: bool,
    custom_operator: Option<String>,
    operator_grammar: Option<String>,
) -> Option<HostQueryPlan> {
    CompiledSelector::parse_host_units_with_operator_grammar(
        selector,
        jquery_enabled,
        not_equal_operator,
        custom_operator.as_deref(),
        forgiving,
        operator_grammar.as_deref(),
    )
    .map(|plan| HostQueryPlan { plan })
}

/// Compile with an explicit grammar. Its presence signals support to the browser adapter.
#[wasm_bindgen]
#[must_use]
pub fn compile_host_selector_with_operator_grammar(
    selector: &[u16],
    jquery_enabled: bool,
    forgiving: bool,
    not_equal_operator: bool,
    custom_operator: Option<String>,
    operator_grammar: String,
) -> Option<HostQueryPlan> {
    compile_host_selector(
        selector,
        jquery_enabled,
        forgiving,
        not_equal_operator,
        custom_operator,
        Some(operator_grammar),
    )
}

#[wasm_bindgen]
#[derive(Default)]
pub struct BrowserSnapshot {
    snapshot: HostSnapshot,
    result_buf: Vec<u32>,
}

#[wasm_bindgen]
impl BrowserSnapshot {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new(xml_document: bool, quirks_document: Option<bool>) -> Self {
        if xml_document {
            Self {
                snapshot: HostSnapshot::for_xml_document(),
                result_buf: Vec::new(),
            }
        } else if quirks_document == Some(true) {
            Self {
                snapshot: HostSnapshot::for_quirks_document(),
                result_buf: Vec::new(),
            }
        } else {
            Self::default()
        }
    }

    /// Configure duplicate-ID handling for document-rooted query plans.
    pub fn set_ids_dupes(&mut self, enabled: bool) {
        self.snapshot.set_ids_dupes(enabled);
    }

    pub fn set_route_planner(&mut self, enabled: bool) {
        self.snapshot.set_route_planner(enabled);
    }

    #[allow(clippy::needless_pass_by_value)]
    pub fn set_route_planner_host(&mut self, host: Option<String>) {
        self.snapshot
            .set_route_planner_host(host.as_deref().and_then(|host| match host {
                "chromium" => Some(nwsapi::HasRoutePlannerHost::Chromium),
                "jsdom" => Some(nwsapi::HasRoutePlannerHost::Jsdom),
                _ => None,
            }));
    }

    // wasm-bindgen decodes optional JavaScript strings into owned Rust strings.
    #[allow(clippy::needless_pass_by_value)]
    pub fn push_node(
        &mut self,
        parent: Option<u32>,
        tag: Option<String>,
        namespace: Option<String>,
        text_child: bool,
        document: bool,
        shadow_root: bool,
    ) -> bool {
        self.snapshot
            .push(
                parent,
                tag.as_deref(),
                namespace.as_deref(),
                text_child,
                document,
                shadow_root,
            )
            .is_some()
    }

    /// Push a batch of nodes from a flat `u32` metadata buffer and a shared UTF-8 string table.
    ///
    /// Each node occupies 6 `u32`s:
    /// `[parent_or_u32_max, tag_off, tag_len, ns_off, ns_len, flags]`
    /// where `flags` bits are: bit 0 = `text_child`, bit 1 = `document`, bit 2 = `shadow_root`.
    /// Returns the number of nodes pushed before completion or any malformed entry.
    pub fn push_nodes_flat(&mut self, meta: &[u32], strings_utf8: &[u8]) -> u32 {
        let Ok(strings) = std::str::from_utf8(strings_utf8) else {
            return 0;
        };
        self.snapshot.push_nodes_flat_batch(meta, strings)
    }

    /// Push all attributes and per-node boolean state flags in a single flat
    /// typed-array FFI crossing (replaces ~32k per-node JS->WASM calls).
    pub fn push_attrs_and_flags_flat(
        &mut self,
        attr_meta: &[u32],
        attr_units: &[u16],
        node_flags: &[u32],
    ) -> bool {
        self.snapshot
            .push_attrs_and_flags_flat_batch(attr_meta, attr_units, node_flags)
    }

    /// Incrementally patch or remove a single ordinary attribute on an existing
    /// element in this snapshot without rebuilding.
    #[allow(clippy::needless_pass_by_value)]
    pub fn patch_attribute(&mut self, index: u32, name: &str, value: Option<String>) -> bool {
        self.snapshot
            .patch_ordinary_attribute(index, name, value.as_deref())
    }

    /// Return the number of nodes currently in the snapshot.
    #[must_use]
    pub fn node_count(&self) -> u32 {
        self.snapshot.node_count()
    }

    /// Return the parent index of `index`, or `None` if rootless or out of bounds.
    #[must_use]
    pub fn node_parent(&self, index: u32) -> Option<u32> {
        self.snapshot.node_parent(index)
    }

    // wasm-bindgen decodes optional typed array arguments into owned buffers.
    #[allow(clippy::needless_pass_by_value)]
    pub fn set_attribute(
        &mut self,
        index: u32,
        namespace: Option<Vec<u16>>,
        name: &[u16],
        value: &[u16],
    ) -> bool {
        self.snapshot
            .set_attribute(index, namespace.as_deref(), name, value)
    }

    pub fn set_form_property(&mut self, index: u32, checked: bool, value: bool) -> bool {
        let prop = if checked {
            FormProp::Checked
        } else {
            FormProp::Selected
        };
        self.snapshot.set_form_property(index, prop, value)
    }

    pub fn set_target(&mut self, index: u32, value: bool) -> bool {
        self.snapshot
            .set_selector_state(index, SelectorState::Target, value)
    }

    pub fn set_has_child(&mut self, index: u32, value: bool) -> bool {
        self.snapshot.set_has_child(index, value)
    }

    pub fn set_has_offset_dimensions(&mut self, index: u32, value: bool) -> bool {
        self.snapshot
            .set_selector_state(index, nwsapi::SelectorState::HasOffsetDimensions, value)
    }

    #[allow(clippy::needless_pass_by_value)] // wasm-bindgen accepts owned vectors across JS.
    pub fn set_host_states(&mut self, index: u32, states: Vec<String>) -> bool {
        self.snapshot.set_host_states(index, &states)
    }

    pub fn set_custom_element_defined(&mut self, index: u32, value: bool) -> bool {
        self.snapshot.set_custom_element_defined(index, value)
    }

    pub fn set_directionality(&mut self, index: u32, direction: &str) -> bool {
        self.snapshot.set_directionality(index, direction)
    }

    #[must_use]
    pub fn query(
        &mut self,
        method: &str,
        plan: &HostQueryPlan,
        index: u32,
        bulk_has_planner: Option<js_sys::Function>,
    ) -> Option<Vec<u32>> {
        if let Some(planner) = bulk_has_planner {
            self.snapshot.set_bulk_has_planner_with(move |features| {
                if !js_planner_is_eligible(features) {
                    return HasRoute::Inverse;
                }
                let result = planner.call5(
                    &wasm_bindgen::JsValue::UNDEFINED,
                    &wasm_bindgen::JsValue::from_f64(f64::from(features.anchors)),
                    &wasm_bindgen::JsValue::from_f64(f64::from(features.witnesses)),
                    &wasm_bindgen::JsValue::from_f64(f64::from(features.attributes)),
                    &wasm_bindgen::JsValue::from_f64(if features.dense_inverse {
                        1.0
                    } else {
                        0.0
                    }),
                    &wasm_bindgen::JsValue::from_f64(
                        f64::from(features.witnesses) / f64::from(features.anchors.max(1)),
                    ),
                );
                if result.is_ok_and(|value| value.as_bool() == Some(true)) {
                    HasRoute::Forward
                } else {
                    HasRoute::Inverse
                }
            });
        } else {
            self.snapshot.set_bulk_has_planner(None);
        }
        self.snapshot.query(method, &plan.plan, index)
    }

    /// Run a selector query and store matched node indices inside this snapshot's
    /// persistent linear-memory result buffer (`result_ptr()`), avoiding fresh JS
    /// `Uint32Array` allocations per query. Returns `-1` when unsupported/fallback,
    /// otherwise the number of matched indices written to `result_ptr()`.
    #[must_use]
    pub fn query_into_slab(
        &mut self,
        method: &str,
        plan: &HostQueryPlan,
        index: u32,
        bulk_has_planner: Option<js_sys::Function>,
    ) -> i32 {
        let Some(matches) = self.query(method, plan, index, bulk_has_planner) else {
            self.result_buf.clear();
            return -1;
        };
        let len = i32::try_from(matches.len()).unwrap_or(i32::MAX);
        self.result_buf = matches;
        len
    }

    /// Pointer to the persistent result buffer populated by [`Self::query_into_slab`].
    #[must_use]
    pub fn result_ptr(&self) -> *const u32 {
        self.result_buf.as_ptr()
    }
}

fn js_planner_is_eligible(features: HasFeatures) -> bool {
    if features.relationship != HasRelationship::Descendant || features.attributes == 0 {
        return false;
    }
    let anchors = u64::from(features.anchors);
    let witnesses = u64::from(features.witnesses);
    witnesses > anchors.saturating_mul(2)
        && (!features.dense_inverse || anchors > 192 || witnesses > anchors.saturating_mul(4))
}

#[cfg(test)]
mod tests {
    use super::BrowserSnapshot;

    #[test]
    fn push_nodes_flat_matches_sequential_push_node() {
        let mut seq = BrowserSnapshot::new(false, None);
        assert!(seq.push_node(None, None, None, false, true, false));
        assert!(seq.push_node(
            Some(0),
            Some("DIV".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false,
        ));
        assert!(seq.push_node(Some(1), Some("SPAN".to_owned()), None, true, false, false));

        let strings = b"DIVhttp://www.w3.org/1999/xhtmlSPAN";
        let meta: Vec<u32> = vec![
            u32::MAX,
            0,
            0,
            0,
            0,
            2, // doc
            0,
            0,
            3,
            3,
            28,
            0, // DIV in XHTML ns
            1,
            31,
            4,
            0,
            0,
            1, // SPAN with text_child
        ];
        let mut flat = BrowserSnapshot::new(false, None);
        assert_eq!(flat.push_nodes_flat(&meta, strings), 3);

        assert_eq!(flat.node_count(), seq.node_count());
        assert_eq!(flat.node_count(), 3);
        for i in 0..3 {
            assert_eq!(flat.node_parent(i), seq.node_parent(i));
        }
        assert_eq!(flat.node_parent(0), None);
        assert_eq!(flat.node_parent(1), Some(0));
        assert_eq!(flat.node_parent(2), Some(1));
        assert_eq!(flat.node_parent(99), None);
    }

    #[test]
    fn push_nodes_flat_handles_malformed_and_truncated_buffers() {
        let mut snap = BrowserSnapshot::new(false, None);
        // Truncated trailing elements (< 6 u32s) are ignored safely.
        let truncated = [u32::MAX, 0, 0, 0, 0];
        assert_eq!(snap.push_nodes_flat(&truncated, b""), 0);
        assert_eq!(snap.node_count(), 0);

        // Out-of-bounds string slice stops cleanly.
        let oob = [u32::MAX, 0, 10, 0, 0, 0];
        assert_eq!(snap.push_nodes_flat(&oob, b"DIV"), 0);

        // Invalid UTF-8 stops cleanly.
        let bad_utf8 = [u32::MAX, 0, 2, 0, 0, 0];
        assert_eq!(snap.push_nodes_flat(&bad_utf8, &[0xff, 0xfe]), 0);
    }

    #[test]
    #[ignore = "manual benchmark"]
    fn bench_push_nodes_flat_vs_push_node_2000() {
        let mut meta = Vec::with_capacity(2000 * 6);
        let strings = b"DIVSPAN";
        for i in 0u32..2000 {
            let parent = if i == 0 { u32::MAX } else { (i - 1) / 4 };
            let (tag_off, tag_len) = if i == 0 {
                (0, 0)
            } else if i % 2 == 0 {
                (0, 3)
            } else {
                (3, 4)
            };
            meta.extend_from_slice(&[parent, tag_off, tag_len, 0, 0, u32::from(i == 0) << 1]);
        }
        let iters = 200u32;
        let t_seq = std::time::Instant::now();
        for _ in 0..iters {
            let mut snap = BrowserSnapshot::new(false, None);
            for i in 0u32..2000 {
                let parent = (i != 0).then_some((i - 1) / 4);
                let tag = if i == 0 {
                    None
                } else if i % 2 == 0 {
                    Some("DIV".to_string())
                } else {
                    Some("SPAN".to_string())
                };
                assert!(snap.push_node(parent, tag, None, false, i == 0, false));
            }
            std::hint::black_box(snap.node_count());
        }
        let seq_ns = t_seq.elapsed().as_nanos();

        let t_flat = std::time::Instant::now();
        for _ in 0..iters {
            let mut snap = BrowserSnapshot::new(false, None);
            assert_eq!(snap.push_nodes_flat(&meta, strings), 2000);
            std::hint::black_box(snap.node_count());
        }
        let flat_ns = t_flat.elapsed().as_nanos();

        let speedup = seq_ns as f64 / flat_ns as f64;
        println!(
            "push_node (2000 nodes x {iters}): {:.3} ms | push_nodes_flat: {:.3} ms | speedup: {:.2}x",
            seq_ns as f64 / 1e6,
            flat_ns as f64 / 1e6,
            speedup
        );
    }
}
