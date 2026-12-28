//! Build for wasm32-unknown-unknown and generate browser glue with wasm-bindgen --target web.
//! Pass the initialized module to the JavaScript engine’s createWasmInstalledQuery method.

mod shared_soa;
pub use shared_soa::SharedSoaBuffer;

#[cfg(feature = "html-parser")]
use nwsapi::stream::{RewriteAction, StreamingMatcher, StreamingRewriter};
use nwsapi::{
    CompiledSelector, FormProp, HasFeatures, HasRelationship, HasRoute, SelectorState,
    SnapshotBackend, VERSION,
};
#[cfg(feature = "html-parser")]
use nwsapi::{SelectorSet, Tree};
use wasm_bindgen::prelude::*;

/// Run a zero-DOM streaming CSS4 scan over `html` for a newline-separated list
/// of selectors, returning the count of matches per selector.
#[cfg(feature = "html-parser")]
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
#[cfg(feature = "html-parser")]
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
#[cfg(feature = "html-parser")]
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
#[optimize(size)]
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
    snapshot: SnapshotBackend,
    result_buf: Vec<u32>,
}

#[wasm_bindgen]
impl BrowserSnapshot {
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new(xml_document: bool, quirks_document: Option<bool>) -> Self {
        if xml_document {
            Self {
                snapshot: SnapshotBackend::for_xml_document(),
                result_buf: Vec::new(),
            }
        } else if quirks_document == Some(true) {
            Self {
                snapshot: SnapshotBackend::for_quirks_document(),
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

    fn apply_bulk_has_planner(&mut self, bulk_has_planner: Option<js_sys::Function>) {
        if let Some(planner) = bulk_has_planner {
            #[cfg(target_arch = "wasm32")]
            self.snapshot.set_bulk_has_planner_with(move |features| {
                decide_bulk_has_route(features, |a, w, attr, dense, ratio| {
                    planner
                        .call5(
                            &wasm_bindgen::JsValue::UNDEFINED,
                            &wasm_bindgen::JsValue::from_f64(a),
                            &wasm_bindgen::JsValue::from_f64(w),
                            &wasm_bindgen::JsValue::from_f64(attr),
                            &wasm_bindgen::JsValue::from_f64(dense),
                            &wasm_bindgen::JsValue::from_f64(ratio),
                        )
                        .ok()
                        .and_then(|v| v.as_bool())
                })
            });
            #[cfg(not(target_arch = "wasm32"))]
            let _ = planner;
        } else {
            self.snapshot.set_bulk_has_planner(None);
        }
    }

    #[must_use]
    pub fn query(
        &mut self,
        method: &str,
        plan: &HostQueryPlan,
        index: u32,
        bulk_has_planner: Option<js_sys::Function>,
    ) -> Option<Vec<u32>> {
        self.apply_bulk_has_planner(bulk_has_planner);
        self.snapshot.query(method, &plan.plan, index)
    }

    /// Run a selector query and store matched node indices directly inside this
    /// snapshot's persistent linear-memory result buffer (`result_ptr()`), avoiding
    /// both temporary Rust `Vec<u32>` and fresh JS `Uint32Array` allocations per
    /// query. Returns `-1` when unsupported/fallback, otherwise the number of
    /// matched indices written to `result_ptr()`.
    #[must_use]
    pub fn query_into_slab(
        &mut self,
        method: &str,
        plan: &HostQueryPlan,
        index: u32,
        bulk_has_planner: Option<js_sys::Function>,
    ) -> i32 {
        self.apply_bulk_has_planner(bulk_has_planner);
        if !self
            .snapshot
            .query_into(method, &plan.plan, index, &mut self.result_buf)
        {
            return -1;
        }
        i32::try_from(self.result_buf.len()).unwrap_or(i32::MAX)
    }

    /// Zero-string-copy, zero-temp-`Vec` fast variant of [`Self::query_into_slab`]
    /// taking a numeric `method_id` (`0` = select, `1` = first, `2` = match) and
    /// no JS callback wrapper overhead.
    #[must_use]
    pub fn query_into_slab_fast(&mut self, method_id: u8, plan: &HostQueryPlan, index: u32) -> i32 {
        let method = match method_id {
            0 => "select",
            1 => "first",
            2 => "match",
            _ => {
                self.result_buf.clear();
                return -1;
            }
        };
        self.snapshot.set_bulk_has_planner(None);
        if !self
            .snapshot
            .query_into(method, &plan.plan, index, &mut self.result_buf)
        {
            return -1;
        }
        i32::try_from(self.result_buf.len()).unwrap_or(i32::MAX)
    }

    /// Pointer to the persistent result buffer populated by [`Self::query_into_slab`].
    #[must_use]
    pub fn result_ptr(&self) -> *const u32 {
        self.result_buf.as_ptr()
    }
}

#[allow(dead_code)]
fn decide_bulk_has_route<F: Fn(f64, f64, f64, f64, f64) -> Option<bool>>(
    features: HasFeatures,
    call_js: F,
) -> HasRoute {
    if !js_planner_is_eligible(features) {
        return HasRoute::Inverse;
    }
    let dense = if features.dense_inverse { 1.0 } else { 0.0 };
    let ratio = f64::from(features.witnesses) / f64::from(features.anchors.max(1));
    let picked = call_js(
        f64::from(features.anchors),
        f64::from(features.witnesses),
        f64::from(features.attributes),
        dense,
        ratio,
    );
    if picked == Some(true) {
        HasRoute::Forward
    } else {
        HasRoute::Inverse
    }
}

fn js_planner_is_eligible(features: HasFeatures) -> bool {
    if features.relationship != HasRelationship::Descendant || features.attributes == 0 {
        return false;
    }
    let anchors = u64::from(features.anchors);
    let witnesses = u64::from(features.witnesses);
    witnesses
        > anchors.saturating_mul(u64::from(
            nwsapi::engine_constants::HAS_POLICY_MIN_WITNESS_MUL,
        ))
        && (!features.dense_inverse
            || anchors > u64::from(nwsapi::engine_constants::HAS_POLICY_MAX_ANCHORS)
            || witnesses
                > anchors.saturating_mul(u64::from(
                    nwsapi::engine_constants::HAS_POLICY_DENSE_WITNESS_MUL,
                )))
}

#[cfg(test)]
mod tests {
    use super::{
        compile_host_selector, compile_host_selector_with_operator_grammar, BrowserSnapshot,
    };

    fn utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn browser_snapshot_queries_lang_dir_and_operator_grammar_without_default_features() {
        let mut snap = BrowserSnapshot::new(false, None);
        assert!(snap.push_node(None, None, None, false, true, false)); // 0: document
        assert!(snap.push_node(
            Some(0),
            Some("HTML".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false,
        )); // 1: html
        assert!(snap.push_node(
            Some(1),
            Some("DIV".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false,
        )); // 2: div#a
        assert!(snap.push_node(
            Some(1),
            Some("DIV".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false,
        )); // 3: div#b

        assert!(snap.set_attribute(2, None, &utf16("lang"), &utf16("en-US")));
        assert!(snap.set_attribute(2, None, &utf16("data-k"), &utf16("yes")));
        assert!(snap.set_directionality(2, "rtl"));
        assert!(snap.set_attribute(3, None, &utf16("lang"), &utf16("fr")));
        assert!(snap.set_attribute(3, None, &utf16("data-k"), &utf16("no")));
        assert!(snap.set_directionality(3, "ltr"));

        let lang_plan = compile_host_selector(
            &utf16("div:lang(en):dir(rtl)"),
            false,
            false,
            false,
            None,
            None,
        )
        .expect("expected valid :lang/:dir host selector");
        assert_eq!(snap.query("select", &lang_plan, 0, None), Some(vec![2]));
        assert_eq!(snap.query_into_slab("select", &lang_plan, 0, None), 1);

        let neg_dir = compile_host_selector(
            &utf16("div:lang(fr):dir(ltr)"),
            false,
            false,
            false,
            None,
            None,
        )
        .expect("expected valid :lang(fr):dir(ltr) selector");
        assert_eq!(snap.query("select", &neg_dir, 0, None), Some(vec![3]));

        // Exercise OperatorPattern extensions (quantifiers, escapes, lookarounds, anchors)
        let grammar_plan = compile_host_selector_with_operator_grammar(
            &utf16("div[data-k=\"yes\"]"),
            false,
            false,
            false,
            None,
            r"^(?=[\x3d~*^$|])(?:[~*^$|]=|=){1,1}$".to_owned(),
        )
        .expect("expected valid host selector with extended operator grammar");
        assert_eq!(snap.query("select", &grammar_plan, 0, None), Some(vec![2]));
    }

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
    fn browser_snapshot_flat_attrs_patch_slab_fast_quirks_and_xml() {
        let mut snap = BrowserSnapshot::new(false, None);
        let strings = b"DIVSPAN";
        let meta = [
            u32::MAX,
            0,
            0,
            0,
            0,
            2, // 0: document
            0,
            0,
            3,
            0,
            0,
            0, // 1: div
            1,
            3,
            4,
            0,
            0,
            1, // 2: span (text child)
        ];
        assert_eq!(snap.push_nodes_flat(&meta, strings), 3);

        // Encode id="dup" on both 1 and 2, class="card" on 1
        let mut units = Vec::new();
        let mut push_u16 = |s: &str| -> (u32, u32) {
            let off = units.len() as u32;
            units.extend(s.encode_utf16());
            (off, (units.len() as u32) - off)
        };
        let (k_id, l_id) = push_u16("id");
        let (v_dup, lv_dup) = push_u16("dup");
        let (k_cls, l_cls) = push_u16("class");
        let (v_card, lv_card) = push_u16("card");
        let attr_meta = [
            1,
            u32::MAX,
            0,
            k_id,
            l_id,
            v_dup,
            lv_dup,
            2,
            u32::MAX,
            0,
            k_id,
            l_id,
            v_dup,
            lv_dup,
            1,
            u32::MAX,
            0,
            k_cls,
            l_cls,
            v_card,
            lv_card,
        ];
        let node_flags = [0u32, 1 << 4 | 1 << 5, 1 << 12 | 1 << 13];
        assert!(snap.push_attrs_and_flags_flat(&attr_meta, &units, &node_flags));

        let dup_plan = compile_host_selector(&utf16("#dup"), false, false, false, None, None)
            .expect("valid #dup");
        assert_eq!(snap.query("select", &dup_plan, 0, None), Some(vec![1, 2]));
        snap.set_ids_dupes(false);
        assert_eq!(snap.query("select", &dup_plan, 0, None), Some(vec![1]));
        snap.set_ids_dupes(true);

        let target_plan =
            compile_host_selector(&utf16("div.card:target"), false, false, false, None, None)
                .expect("valid :target");
        assert_eq!(snap.query_into_slab_fast(0, &target_plan, 0), 1);
        assert_eq!(snap.query_into_slab_fast(1, &target_plan, 0), 1);
        assert_eq!(snap.query_into_slab_fast(2, &target_plan, 1), 1);
        assert_eq!(snap.query_into_slab_fast(9, &target_plan, 0), -1);

        // Incremental patch_attribute updates class in place and removal clears it.
        assert!(snap.patch_attribute(1, "class", Some("card active".to_owned())));
        let active_plan = compile_host_selector(&utf16(".active"), false, false, false, None, None)
            .expect("valid .active");
        assert_eq!(snap.query("select", &active_plan, 0, None), Some(vec![1]));
        assert!(snap.patch_attribute(1, "class", None));
        assert_eq!(snap.query("select", &active_plan, 0, None), Some(vec![]));

        // Quirks mode ASCII case-insensitive class matching.
        let mut quirks = BrowserSnapshot::new(false, Some(true));
        assert!(quirks.push_node(None, None, None, false, true, false));
        assert!(quirks.push_node(Some(0), Some("P".to_owned()), None, false, false, false));
        assert!(quirks.set_attribute(1, None, &utf16("class"), &utf16("Mixed")));
        let qplan = compile_host_selector(&utf16(".mixed"), false, false, false, None, None)
            .expect("valid .mixed");
        assert_eq!(quirks.query("select", &qplan, 0, None), Some(vec![1]));

        // XML mode case-sensitive tag matching.
        let mut xml = BrowserSnapshot::new(true, None);
        assert!(xml.push_node(None, None, None, false, true, false));
        assert!(xml.push_node(Some(0), Some("Item".to_owned()), None, false, false, false));
        let lower_plan = compile_host_selector(&utf16("item"), false, false, false, None, None)
            .expect("valid item");
        let exact_plan = compile_host_selector(&utf16("Item"), false, false, false, None, None)
            .expect("valid Item");
        assert_eq!(xml.query("select", &lower_plan, 0, None), Some(vec![]));
        assert_eq!(xml.query("select", &exact_plan, 0, None), Some(vec![1]));
    }

    #[test]
    fn browser_snapshot_edge_cases_parity() {
        let plan = |sel: &str| {
            compile_host_selector(&utf16(sel), false, true, false, None, None)
                .expect("expected valid selector")
        };

        // 1. Null-namespace attributes containing `:` must NOT be split into prefix:local.
        let mut snap = BrowserSnapshot::new(false, None);
        assert!(snap.push_node(None, None, None, false, true, false)); // 0: doc
        assert!(snap.push_node(Some(0), Some("div".to_owned()), None, false, false, false)); // 1: div
        assert!(snap.set_attribute(1, None, &utf16("x:id"), &utf16("fake")));
        assert!(snap.set_attribute(1, None, &utf16("lang"), &utf16("en")));
        assert!(snap.set_attribute(1, None, &utf16("xml:lang"), &utf16("fr")));
        assert!(snap.patch_attribute(1, "x:class", Some("nope".to_owned())));
        assert_eq!(snap.query("select", &plan("#fake"), 0, None), Some(vec![]));
        assert_eq!(snap.query("select", &plan(".nope"), 0, None), Some(vec![]));
        assert_eq!(
            snap.query("select", &plan(":lang(en)"), 0, None),
            Some(vec![1])
        );
        assert_eq!(
            snap.query("select", &plan("[*|lang=\"fr\"]"), 0, None),
            Some(vec![])
        );

        // 2. Non-BMP & lone-surrogate UTF-16 attribute values preserve exact code units.
        assert!(snap.set_attribute(1, None, &utf16("data-emoji"), &utf16("café💡")));
        assert!(snap.set_attribute(1, None, &utf16("data-surr"), &[0xD800]));
        assert_eq!(
            snap.query("select", &plan("[data-emoji=\"café💡\"]"), 0, None),
            Some(vec![1])
        );
        assert_eq!(
            snap.query("select", &plan("[data-surr=\"\u{FFFD}\"]"), 0, None),
            Some(vec![])
        );

        // 3. `:has-slotted(.fallback)` must NOT fall back when host has an assigned text child,
        //    and nested shadow roots must match `:host-context()`.
        let mut shadow = BrowserSnapshot::new(false, None);
        assert!(shadow.push_node(None, None, None, false, true, false)); // 0: doc
        assert!(shadow.push_node(
            Some(0),
            Some("section".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 1: outer host
        assert!(shadow.set_attribute(1, None, &utf16("class"), &utf16("outer")));
        assert!(shadow.push_node(Some(1), None, None, false, false, true)); // 2: outer SR
        assert!(shadow.push_node(
            Some(2),
            Some("div".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            true, // host has text child assigned to default slot!
            false,
            false
        )); // 3: inner host (with text child)
        assert!(shadow.set_attribute(3, None, &utf16("class"), &utf16("inner")));
        assert!(shadow.push_node(Some(3), None, None, false, false, true)); // 4: inner SR
        assert!(shadow.push_node(
            Some(4),
            Some("slot".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 5: default slot
        assert!(shadow.push_node(
            Some(5),
            Some("span".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 6: fallback span inside slot
        assert!(shadow.set_attribute(6, None, &utf16("class"), &utf16("fallback")));
        assert_eq!(
            shadow.query("select", &plan(":has-slotted"), 4, None),
            Some(vec![5])
        );
        assert_eq!(
            shadow.query("select", &plan(":has-slotted(.fallback)"), 4, None),
            Some(vec![])
        );
        assert_eq!(
            shadow.query("select", &plan(":host(.inner) > slot"), 4, None),
            Some(vec![5])
        );
        assert_eq!(
            shadow.query("select", &plan(":host-context(.outer) > slot"), 4, None),
            Some(vec![5])
        );

        // 4. `:defined` obeys HTML valid custom element names (reserved/uppercase stay defined)
        //    and mutating `is` post-creation does not undefine a plain element.
        let mut ce = BrowserSnapshot::new(false, None);
        assert!(ce.push_node(None, None, None, false, true, false)); // 0: doc
        assert!(ce.push_node(
            Some(0),
            Some("font-face".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 1: reserved hyphenated name -> defined
        assert!(ce.push_node(
            Some(0),
            Some("My-El".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 2: uppercase -> defined
        assert!(ce.push_node(
            Some(0),
            Some("x-card".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 3: valid custom element -> undefined until defined
        assert!(ce.push_node(
            Some(0),
            Some("div".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 4: plain div
        assert!(ce.patch_attribute(4, "is", Some("x-div".to_owned())));
        assert_eq!(
            ce.query("select", &plan(":defined"), 0, None),
            Some(vec![1, 2, 4])
        );
        assert!(ce.set_custom_element_defined(3, true));
        assert_eq!(
            ce.query("select", &plan(":defined"), 0, None),
            Some(vec![1, 2, 3, 4])
        );

        // 5. Document-rooted `<form id="f">` with SVG `<button>` before HTML `<button form="f">`,
        //    plus detached rootless `<form>` (not connected to a document -> no `:default` submitter).
        let mut doc_form = BrowserSnapshot::new(false, None);
        assert!(doc_form.push_node(None, None, None, false, true, false)); // 0: doc
        assert!(doc_form.push_node(
            Some(0),
            Some("form".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 1: form
        assert!(doc_form.set_attribute(1, None, &utf16("id"), &utf16("f")));
        assert!(doc_form.push_node(
            Some(1),
            Some("button".to_owned()),
            Some("http://www.w3.org/2000/svg".to_owned()),
            false,
            false,
            false
        )); // 2: SVG button (not HTML submitter)
        assert!(doc_form.push_node(
            Some(0),
            Some("button".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 3: HTML submit button linked via form="f"
        assert!(doc_form.set_attribute(3, None, &utf16("form"), &utf16("f")));
        assert_eq!(
            doc_form.query("select", &plan(":default"), 0, None),
            Some(vec![3])
        );

        let mut detached_form = BrowserSnapshot::new(false, None);
        assert!(detached_form.push_node(
            None,
            Some("form".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 0: rootless form
        assert!(detached_form.set_attribute(0, None, &utf16("id"), &utf16("f")));
        assert!(detached_form.push_node(
            Some(0),
            Some("button".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 1: HTML submit button inside detached form
        assert!(detached_form.set_attribute(1, None, &utf16("form"), &utf16("f")));
        assert_eq!(
            detached_form.query("select", &plan(":default"), 0, None),
            Some(vec![])
        );
    }

    #[test]
    fn wasm_snapshot_helpers_route_planner_states_and_eligibility() {
        assert_ne!(super::version(), "");

        let mut snap = BrowserSnapshot::new(false, None);
        snap.set_route_planner(true);
        snap.set_route_planner_host(Some("chromium".to_owned()));
        snap.set_route_planner_host(Some("jsdom".to_owned()));
        snap.set_route_planner_host(Some("unknown".to_owned()));
        snap.set_route_planner_host(None);
        snap.set_route_planner(false);

        assert!(snap.push_node(None, None, None, false, true, false)); // 0: doc
        assert!(snap.push_node(
            Some(0),
            Some("input".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 1: input
        assert!(snap.push_node(
            Some(0),
            Some("option".to_owned()),
            Some("http://www.w3.org/1999/xhtml".to_owned()),
            false,
            false,
            false
        )); // 2: option
        assert!(snap.set_attribute(1, None, &utf16("type"), &utf16("checkbox")));
        assert!(snap.set_form_property(1, true, true));
        assert!(snap.set_form_property(2, false, true));
        assert!(snap.set_target(1, true));
        assert!(snap.set_has_child(1, false));
        assert!(snap.set_has_offset_dimensions(1, true));
        assert!(snap.set_host_states(1, vec!["hover".to_owned()]));

        let checked = compile_host_selector(&utf16(":checked"), false, false, false, None, None)
            .expect("valid :checked");
        assert_eq!(snap.query_into_slab("select", &checked, 0, None), 2);
        let ptr = snap.result_ptr();
        // SAFETY: `query_into_slab` wrote 2 `u32` entries into `result_buf` at `ptr`.
        let hits = unsafe { std::slice::from_raw_parts(ptr, 2) };
        assert_eq!(hits, &[1, 2]);

        // Unsupported method returns -1 on query_into_slab, and out-of-bounds index returns -1 on fast path.
        assert_eq!(snap.query_into_slab("unknown", &checked, 0, None), -1);
        assert_eq!(snap.query_into_slab_fast(0, &checked, 999), -1);

        // js_planner_is_eligible boundary checks
        let base = super::HasFeatures {
            relationship: super::HasRelationship::Descendant,
            anchors: 100,
            witnesses: 300,
            sibling_anchors: false,
            attributes: 1,
            dense_inverse: false,
        };
        assert!(super::js_planner_is_eligible(base));
        assert!(!super::js_planner_is_eligible(super::HasFeatures {
            relationship: super::HasRelationship::Child,
            ..base
        }));
        assert!(!super::js_planner_is_eligible(super::HasFeatures {
            attributes: 0,
            ..base
        }));
        assert!(!super::js_planner_is_eligible(super::HasFeatures {
            witnesses: 150,
            ..base
        }));
        assert!(!super::js_planner_is_eligible(super::HasFeatures {
            dense_inverse: true,
            anchors: 100,
            witnesses: 300,
            ..base
        }));
        assert!(super::js_planner_is_eligible(super::HasFeatures {
            dense_inverse: true,
            anchors: 200,
            witnesses: 500,
            ..base
        }));
        assert!(super::js_planner_is_eligible(super::HasFeatures {
            dense_inverse: true,
            anchors: 100,
            witnesses: 500,
            ..base
        }));
        let eligible = super::HasFeatures {
            dense_inverse: true,
            anchors: 100,
            witnesses: 500,
            ..base
        };
        let probe = |_: f64, _: f64, _: f64, dense: f64, _: f64| Some(dense > 0.5);
        assert_eq!(
            super::decide_bulk_has_route(
                super::HasFeatures {
                    attributes: 0,
                    ..base
                },
                probe
            ),
            super::HasRoute::Inverse
        );
        assert_eq!(
            super::decide_bulk_has_route(eligible, probe),
            super::HasRoute::Forward
        );
        assert_eq!(
            super::decide_bulk_has_route(
                super::HasFeatures {
                    dense_inverse: false,
                    ..eligible
                },
                probe
            ),
            super::HasRoute::Inverse
        );
    }

    fn run_push_nodes_flat_vs_push_node_bench(iters: u32) {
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
        let t_seq = std::time::Instant::now();
        for _ in 0..iters {
            let mut snap = BrowserSnapshot::new(false, None);
            for i in 0u32..2000 {
                let parent = (i != 0).then(|| (i - 1) / 4);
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

    #[test]
    fn bench_push_nodes_flat_vs_push_node_2000() {
        let iters = std::env::var_os("NWSAPI_BENCH").map_or(1, |_| 200);
        run_push_nodes_flat_vs_push_node_bench(iters);
    }
}
