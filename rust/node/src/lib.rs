//! Optional Node-API boundary for selector queries on host-supplied DOM nodes.

mod plan_cache;
mod shared_soa;

#[cfg(not(test))]
mod binding {
    use super::plan_cache::{PlanCache, PlanOptionsRef};
    use super::shared_soa::{
        filter_shared_columns, filter_shared_columns_compact, simd_backend_name,
    };
    use napi::bindgen_prelude::{
        FnArgs, FunctionRef, Uint16Array, Uint16ArraySlice, Uint32Array, Uint32ArraySlice,
        Uint8ArraySlice,
    };
    use napi::Env;
    use napi_derive::napi;
    use nwsapi::stream::{RewriteAction, StreamingMatcher, StreamingRewriter};
    use nwsapi::{
        CompiledSelector, FormProp, HasFeatures, HasRelationship, HasRoute, HostSnapshot,
        SelectorSet, SelectorState, Tree, VERSION,
    };
    use rustc_hash::FxHashMap;
    use std::cell::RefCell;

    type BulkHasPlannerRef = FunctionRef<FnArgs<(f64, f64, f64, f64, f64)>, bool>;

    thread_local! {
        static PLANS: RefCell<FxHashMap<u32, PlanCache<CompiledSelector>>> = RefCell::default();
        static PLAN_ORDER: RefCell<Vec<u32>> = RefCell::default();
        static SNAPSHOTS: RefCell<FxHashMap<u32, HostSnapshot>> = RefCell::default();
        static NEXT_SNAPSHOT_ID: std::cell::Cell<u32> = const { std::cell::Cell::new(1) };
    }

    #[napi]
    pub const HOST_OPERATOR_GRAMMAR: bool = true;

    /// Return the NWSAPI engine version represented by this native module.
    #[napi]
    pub fn version() -> String {
        VERSION.to_owned()
    }

    type WrapperArgs<'env> = FnArgs<(napi::Unknown<'env>, napi::Unknown<'env>)>;
    type WrapperProbe<'env> = napi::bindgen_prelude::Function<'env, WrapperArgs<'env>, bool>;
    type WrapperLookup<'env> =
        napi::bindgen_prelude::Function<'env, WrapperArgs<'env>, napi::Unknown<'env>>;

    /// Resolve a jsdom implementation node while preserving an existing wrapper's identity.
    #[napi]
    #[allow(clippy::needless_pass_by_value)] // Node-API supplies scoped function handles by value.
    pub fn wrap_host_node<'env>(
        node: napi::Unknown<'env>,
        utils: napi::Unknown<'env>,
        is_wrapper: WrapperProbe<'env>,
        wrapper_for_impl: WrapperLookup<'env>,
    ) -> napi::Result<napi::Unknown<'env>> {
        if node.get_type()? == napi::ValueType::Object && is_wrapper.call((utils, node).into())? {
            return Ok(node);
        }
        wrapper_for_impl.call((utils, node).into())
    }

    /// Clear host selector plans retained by this Node thread.
    #[napi]
    pub fn clear_plan_cache(cache_id: Option<u32>) {
        PLANS.with_borrow_mut(|plans| {
            if let Some(cache_id) = cache_id {
                plans.remove(&cache_id);
                PLAN_ORDER.with_borrow_mut(|order| order.retain(|&id| id != cache_id));
            } else {
                plans.clear();
                PLAN_ORDER.with_borrow_mut(Vec::clear);
            }
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn host_plan(
        selector: &[u16],
        jquery_enabled: bool,
        not_equal_operator: bool,
        custom_operator: Option<&str>,
        forgiving: bool,
        cache_limit: usize,
        cache_bytes: usize,
        cache_id: Option<u32>,
        grammar: Option<&str>,
    ) -> Option<CompiledSelector> {
        PLANS.with_borrow_mut(|plans| {
            let cache_id = cache_id.unwrap_or(0);
            if plans.len() >= 64 && !plans.contains_key(&cache_id) {
                PLAN_ORDER.with_borrow_mut(|order| {
                    if let Some(evicted) = order.first().copied() {
                        order.remove(0);
                        plans.remove(&evicted);
                    }
                });
            }
            PLAN_ORDER.with_borrow_mut(|order| {
                order.retain(|&id| id != cache_id);
                order.push(cache_id);
            });
            let cache = plans.entry(cache_id).or_default();
            cache.get_or_compile_borrowed(
                selector,
                PlanOptionsRef {
                    grammar,
                    jquery_enabled,
                    not_equal_operator,
                    forgiving,
                    custom_operator,
                },
                cache_limit,
                cache_bytes,
                || {
                    CompiledSelector::parse_host_units_with_operator_grammar(
                        selector,
                        jquery_enabled,
                        not_equal_operator,
                        custom_operator,
                        forgiving,
                        grammar,
                    )
                },
            )
        })
    }

    #[napi(object)]
    pub struct HostAttribute {
        pub name: Uint16Array,
        pub value: Uint16Array,
        pub namespace: Option<Uint16Array>,
    }

    #[napi(object)]
    pub struct HostNode {
        pub parent: Option<u32>,
        pub tag: Option<String>,
        pub namespace: Option<String>,
        pub attrs: Option<Vec<HostAttribute>>,
        pub has_text_child: Option<bool>,
        pub document: Option<bool>,
        pub xml_document: Option<bool>,
        pub quirks_document: Option<bool>,
        pub shadow_root: Option<bool>,
        pub checked: Option<bool>,
        pub selected: Option<bool>,
        pub target: Option<bool>,
        pub defined: Option<bool>,
        pub direction_rtl: Option<bool>,
        pub has_child: Option<bool>,
        pub has_offset_dimensions: Option<bool>,
        pub states: Option<Vec<String>>,
    }

    /// Validate a selector under a host-supplied attribute operator grammar.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn supports_host_operator_grammar(
        selector: Uint16ArraySlice<'_>,
        grammar: String,
        jquery: bool,
        forgiving: bool,
        not_equal: bool,
        custom_operator: Option<String>,
    ) -> bool {
        CompiledSelector::parse_host_units_with_operator_grammar(
            &selector,
            jquery,
            not_equal,
            custom_operator.as_deref(),
            forgiving,
            Some(&grammar),
        )
        .is_some()
    }

    /// Check whether a selector can be evaluated on a host snapshot.
    #[allow(clippy::needless_pass_by_value, clippy::too_many_arguments)]
    #[napi]
    pub fn supports_host_selector(
        selector: Uint16ArraySlice<'_>,
        jquery_enabled: Option<bool>,
        forgiving: Option<bool>,
        cache_limit: Option<f64>,
        cache_bytes: Option<f64>,
        not_equal_operator: Option<bool>,
        custom_operator: Option<String>,
        cache_id: Option<u32>,
        grammar: Option<String>,
    ) -> bool {
        host_plan(
            &selector,
            jquery_enabled.unwrap_or(false),
            not_equal_operator.unwrap_or(false),
            custom_operator.as_deref(),
            forgiving.unwrap_or(true),
            cache_limit.map_or(4096, |value| value as usize),
            cache_bytes.map_or(4 * 1024 * 1024, |value| value as usize),
            cache_id,
            grammar.as_deref(),
        )
        .is_some()
    }

    /// Query a preorder DOM snapshot. Returns original row indexes, or no
    /// answer when the snapshot or selector is outside the supported subset.
    // Node-API decodes JavaScript string arguments into owned Rust strings.
    #[allow(clippy::needless_pass_by_value, clippy::too_many_arguments)]
    #[napi]
    pub fn query_host(
        env: Env,
        method: String,
        selector: Uint16ArraySlice<'_>,
        nodes: Vec<HostNode>,
        context: u32,
        jquery_enabled: Option<bool>,
        forgiving: Option<bool>,
        ids_dupes: Option<bool>,
        route_planner: Option<bool>,
        cache_limit: Option<f64>,
        cache_bytes: Option<f64>,
        route_planner_host: Option<String>,
        not_equal_operator: Option<bool>,
        custom_operator: Option<String>,
        cache_id: Option<u32>,
        bulk_has_planner: Option<BulkHasPlannerRef>,
        grammar: Option<String>,
    ) -> Option<Vec<u32>> {
        let plan = host_plan(
            &selector,
            jquery_enabled.unwrap_or(false),
            not_equal_operator.unwrap_or(false),
            custom_operator.as_deref(),
            forgiving.unwrap_or(true),
            cache_limit.map_or(4096, |value| value as usize),
            cache_bytes.map_or(4 * 1024 * 1024, |value| value as usize),
            cache_id,
            grammar.as_deref(),
        )?;
        let mut snapshot = if nodes
            .first()
            .is_some_and(|row| row.xml_document == Some(true))
        {
            HostSnapshot::for_xml_document()
        } else if nodes
            .first()
            .is_some_and(|row| row.quirks_document == Some(true))
        {
            HostSnapshot::for_quirks_document()
        } else {
            HostSnapshot::default()
        };
        snapshot.set_ids_dupes(ids_dupes.unwrap_or(true));
        snapshot.set_route_planner(route_planner.unwrap_or(true));
        snapshot.set_route_planner_host(route_planner_host.and_then(|host| match host.as_str() {
            "chromium" => Some(nwsapi::HasRoutePlannerHost::Chromium),
            "jsdom" => Some(nwsapi::HasRoutePlannerHost::Jsdom),
            _ => None,
        }));
        if let Some(planner) = bulk_has_planner {
            snapshot.set_bulk_has_planner_with(move |features| {
                if !js_planner_is_eligible(features) {
                    return HasRoute::Inverse;
                }
                let dense_value = if features.dense_inverse { 1.0 } else { 0.0 };
                let ratio_value =
                    f64::from(features.witnesses) / f64::from(features.anchors.max(1));
                let should_forward = planner
                    .borrow_back(&env)
                    .and_then(|planner| {
                        planner.call(FnArgs::from((
                            f64::from(features.anchors),
                            f64::from(features.witnesses),
                            f64::from(features.attributes),
                            dense_value,
                            ratio_value,
                        )))
                    })
                    .unwrap_or(false);
                if should_forward {
                    HasRoute::Forward
                } else {
                    HasRoute::Inverse
                }
            });
        }
        for row in nodes {
            let index = snapshot.push(
                row.parent,
                row.tag.as_deref(),
                row.namespace.as_deref(),
                row.has_text_child == Some(true),
                row.document == Some(true),
                row.shadow_root == Some(true),
            )?;
            for attr in row.attrs.unwrap_or_default() {
                if !snapshot.set_attribute(
                    index,
                    attr.namespace.as_deref(),
                    &attr.name,
                    &attr.value,
                ) {
                    return None;
                }
            }
            if let Some(value) = row.checked {
                if !snapshot.set_form_property(index, FormProp::Checked, value) {
                    return None;
                }
            }
            if let Some(value) = row.selected {
                if !snapshot.set_form_property(index, FormProp::Selected, value) {
                    return None;
                }
            }
            if let Some(value) = row.target {
                if !snapshot.set_selector_state(index, SelectorState::Target, value) {
                    return None;
                }
            }
            if let Some(value) = row.defined {
                if !snapshot.set_custom_element_defined(index, value) {
                    return None;
                }
            }
            if let Some(rtl) = row.direction_rtl {
                if !snapshot.set_directionality(index, if rtl { "rtl" } else { "ltr" }) {
                    return None;
                }
            }
            if let Some(value) = row.has_child {
                if !snapshot.set_has_child(index, value) {
                    return None;
                }
            }
            if let Some(value) = row.has_offset_dimensions {
                if !snapshot.set_selector_state(
                    index,
                    nwsapi::SelectorState::HasOffsetDimensions,
                    value,
                ) {
                    return None;
                }
            }
            if let Some(states) = row.states {
                if !snapshot.set_host_states(index, &states) {
                    return None;
                }
            }
        }
        snapshot.query(&method, &plan, context)
    }

    /// Return the active native SIMD backend compiled into this addon.
    #[napi]
    pub fn simd_backend() -> String {
        simd_backend_name().to_owned()
    }

    /// Create a persistent native `HostSnapshot` retained on this Node thread
    /// and return its numeric handle ID. Reusing the handle across queries
    /// keeps `SoaSnapshot` and Cranelift JIT hot without rebuilding DOM rows.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn create_host_snapshot(
        nodes: Vec<HostNode>,
        ids_dupes: Option<bool>,
        route_planner: Option<bool>,
        route_planner_host: Option<String>,
    ) -> napi::Result<u32> {
        let mut snapshot = if nodes
            .first()
            .is_some_and(|row| row.xml_document == Some(true))
        {
            HostSnapshot::for_xml_document()
        } else if nodes
            .first()
            .is_some_and(|row| row.quirks_document == Some(true))
        {
            HostSnapshot::for_quirks_document()
        } else {
            HostSnapshot::default()
        };
        snapshot.set_ids_dupes(ids_dupes.unwrap_or(true));
        snapshot.set_route_planner(route_planner.unwrap_or(true));
        snapshot.set_route_planner_host(route_planner_host.and_then(|host| match host.as_str() {
            "chromium" => Some(nwsapi::HasRoutePlannerHost::Chromium),
            "jsdom" => Some(nwsapi::HasRoutePlannerHost::Jsdom),
            _ => None,
        }));
        for row in nodes {
            let index = snapshot
                .push(
                    row.parent,
                    row.tag.as_deref(),
                    row.namespace.as_deref(),
                    row.has_text_child == Some(true),
                    row.document == Some(true),
                    row.shadow_root == Some(true),
                )
                .ok_or_else(|| napi::Error::from_reason("invalid host node row"))?;
            for attr in row.attrs.unwrap_or_default() {
                if !snapshot.set_attribute(
                    index,
                    attr.namespace.as_deref(),
                    &attr.name,
                    &attr.value,
                ) {
                    return Err(napi::Error::from_reason("invalid host attribute"));
                }
            }
            if let Some(value) = row.checked {
                snapshot.set_form_property(index, FormProp::Checked, value);
            }
            if let Some(value) = row.selected {
                snapshot.set_form_property(index, FormProp::Selected, value);
            }
            if let Some(value) = row.target {
                snapshot.set_selector_state(index, SelectorState::Target, value);
            }
            if let Some(value) = row.defined {
                snapshot.set_custom_element_defined(index, value);
            }
            if let Some(rtl) = row.direction_rtl {
                snapshot.set_directionality(index, if rtl { "rtl" } else { "ltr" });
            }
            if let Some(value) = row.has_child {
                snapshot.set_has_child(index, value);
            }
            if let Some(value) = row.has_offset_dimensions {
                snapshot.set_selector_state(
                    index,
                    nwsapi::SelectorState::HasOffsetDimensions,
                    value,
                );
            }
            if let Some(states) = row.states {
                snapshot.set_host_states(index, &states);
            }
        }
        let id = NEXT_SNAPSHOT_ID.with(|cell| {
            let cur = cell.get().max(1);
            cell.set(cur.wrapping_add(1).max(1));
            cur
        });
        SNAPSHOTS.with_borrow_mut(|map| {
            if map.len() >= 64 {
                if let Some(&oldest) = map.keys().min() {
                    map.remove(&oldest);
                }
            }
            map.insert(id, snapshot);
        });
        Ok(id)
    }

    /// Create a persistent native `HostSnapshot` from flat typed-array buffers
    /// in a single N-API crossing (eliminates ~100k per-property N-API reads).
    #[napi]
    #[allow(clippy::needless_pass_by_value, clippy::too_many_arguments)]
    pub fn create_host_snapshot_flat(
        node_meta: Uint32ArraySlice<'_>,
        strings_utf8: Uint8ArraySlice<'_>,
        attr_meta: Uint32ArraySlice<'_>,
        attr_units: Uint16ArraySlice<'_>,
        node_flags: Uint32ArraySlice<'_>,
        xml_document: Option<bool>,
        quirks_document: Option<bool>,
        ids_dupes: Option<bool>,
        route_planner: Option<bool>,
        route_planner_host: Option<String>,
    ) -> napi::Result<u32> {
        let strings = std::str::from_utf8(&strings_utf8)
            .map_err(|_| napi::Error::from_reason("invalid UTF-8 string table"))?;
        let mut snapshot = if xml_document == Some(true) {
            HostSnapshot::for_xml_document()
        } else if quirks_document == Some(true) {
            HostSnapshot::for_quirks_document()
        } else {
            HostSnapshot::default()
        };
        snapshot.set_ids_dupes(ids_dupes.unwrap_or(true));
        snapshot.set_route_planner(route_planner.unwrap_or(true));
        snapshot.set_route_planner_host(route_planner_host.and_then(|host| match host.as_str() {
            "chromium" => Some(nwsapi::HasRoutePlannerHost::Chromium),
            "jsdom" => Some(nwsapi::HasRoutePlannerHost::Jsdom),
            _ => None,
        }));
        let expected_nodes = (node_meta.len() / 6) as u32;
        if snapshot.push_nodes_flat_batch(&node_meta, strings) != expected_nodes {
            return Err(napi::Error::from_reason("invalid flat host node batch"));
        }
        if !snapshot.push_attrs_and_flags_flat_batch(&attr_meta, &attr_units, &node_flags) {
            return Err(napi::Error::from_reason(
                "invalid flat host attributes/flags batch",
            ));
        }
        let id = NEXT_SNAPSHOT_ID.with(|cell| {
            let cur = cell.get().max(1);
            cell.set(cur.wrapping_add(1).max(1));
            cur
        });
        SNAPSHOTS.with_borrow_mut(|map| {
            if map.len() >= 64 {
                if let Some(&oldest) = map.keys().min() {
                    map.remove(&oldest);
                }
            }
            map.insert(id, snapshot);
        });
        Ok(id)
    }

    /// Incrementally patch or remove a single ordinary attribute on a persistent
    /// native `HostSnapshot` without rebuilding the snapshot.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn patch_host_snapshot_attribute(
        snapshot_id: u32,
        index: u32,
        name: String,
        value: Option<String>,
    ) -> bool {
        SNAPSHOTS.with_borrow_mut(|map| {
            map.get_mut(&snapshot_id).is_some_and(|snapshot| {
                snapshot.patch_ordinary_attribute(index, &name, value.as_deref())
            })
        })
    }

    /// Query a persistent native `HostSnapshot` by handle ID without rebuilding
    /// DOM rows.
    #[napi]
    #[allow(clippy::needless_pass_by_value, clippy::too_many_arguments)]
    pub fn query_host_snapshot(
        snapshot_id: u32,
        method: String,
        selector: Uint16ArraySlice<'_>,
        context: u32,
        jquery_enabled: Option<bool>,
        forgiving: Option<bool>,
        cache_limit: Option<f64>,
        cache_bytes: Option<f64>,
        not_equal_operator: Option<bool>,
        custom_operator: Option<String>,
        cache_id: Option<u32>,
        grammar: Option<String>,
    ) -> Option<Vec<u32>> {
        let plan = host_plan(
            &selector,
            jquery_enabled.unwrap_or(false),
            not_equal_operator.unwrap_or(false),
            custom_operator.as_deref(),
            forgiving.unwrap_or(true),
            cache_limit.map_or(4096, |value| value as usize),
            cache_bytes.map_or(4 * 1024 * 1024, |value| value as usize),
            cache_id,
            grammar.as_deref(),
        )?;
        SNAPSHOTS.with_borrow_mut(|map| {
            let snapshot = map.get_mut(&snapshot_id)?;
            snapshot.query(&method, &plan, context)
        })
    }

    /// Release a persistent native `HostSnapshot` (or all snapshots when `None`).
    #[napi]
    pub fn release_host_snapshot(snapshot_id: Option<u32>) {
        SNAPSHOTS.with_borrow_mut(|map| {
            if let Some(id) = snapshot_id {
                map.remove(&id);
            } else {
                map.clear();
            }
        });
    }

    #[inline]
    fn ranges_overlap(a: &[u32], b: &[u32]) -> bool {
        if a.is_empty() || b.is_empty() {
            return false;
        }
        let a_start = a.as_ptr() as usize;
        let a_end = a_start.saturating_add(std::mem::size_of_val(a));
        let b_start = b.as_ptr() as usize;
        let b_end = b_start.saturating_add(std::mem::size_of_val(b));
        a_start < b_end && b_start < a_end
    }

    /// Filter caller-owned `SoA` `Uint32Array` columns in place using native SIMD
    /// with zero marshalling copies, writing matched indices into `out`.
    #[napi]
    #[allow(clippy::too_many_arguments, clippy::needless_pass_by_value)]
    pub fn filter_shared_soa(
        tag_id: Uint32ArraySlice<'_>,
        class_bits: Uint32ArraySlice<'_>,
        bloom_lo: Uint32ArraySlice<'_>,
        bloom_hi: Uint32ArraySlice<'_>,
        start: u32,
        end: u32,
        want_tag: u32,
        want_class_mask: u32,
        want_bloom_lo: u32,
        want_bloom_hi: u32,
        mut out: Uint32Array,
    ) -> napi::Result<u32> {
        let tag_slice = tag_id.as_ref();
        let cls_slice = class_bits.as_ref();
        let blo_slice = bloom_lo.as_ref();
        let bhi_slice = bloom_hi.as_ref();
        let out_ro = out.as_ref();
        for inp in [tag_slice, cls_slice, blo_slice, bhi_slice] {
            if ranges_overlap(out_ro, inp) {
                return Err(napi::Error::from_reason(
                    "output Uint32Array must not alias input SoA columns",
                ));
            }
        }
        // SAFETY: Node-API invokes this function synchronously on the JS thread,
        // `out` does not overlap any input column byte range checked above, and
        // the mutable borrow does not escape this call.
        let out_slice = unsafe { out.as_mut() };
        let written = filter_shared_columns(
            tag_slice,
            cls_slice,
            blo_slice,
            bhi_slice,
            start as usize,
            end as usize,
            want_tag,
            want_class_mask,
            want_bloom_lo,
            want_bloom_hi,
            out_slice,
        );
        Ok(u32::try_from(written).unwrap_or(u32::MAX))
    }

    #[inline]
    fn ranges_overlap_bytes(a: &[u32], b: &[u8]) -> bool {
        if a.is_empty() || b.is_empty() {
            return false;
        }
        let a_start = a.as_ptr() as usize;
        let a_end = a_start.saturating_add(std::mem::size_of_val(a));
        let b_start = b.as_ptr() as usize;
        let b_end = b_start.saturating_add(b.len());
        a_start < b_end && b_start < a_end
    }

    /// Filter caller-owned compact `Uint8Array` `tag_id_u8` + `Uint32Array` class/bloom
    /// columns in place using 64-element NEON / 32-element AVX2 narrow-tag SIMD.
    #[napi]
    #[allow(clippy::too_many_arguments, clippy::needless_pass_by_value)]
    pub fn filter_shared_soa_compact(
        tag_id_u8: Uint8ArraySlice<'_>,
        class_bits: Uint32ArraySlice<'_>,
        bloom_lo: Uint32ArraySlice<'_>,
        bloom_hi: Uint32ArraySlice<'_>,
        start: u32,
        end: u32,
        want_tag: u32,
        want_class_mask: u32,
        want_bloom_lo: u32,
        want_bloom_hi: u32,
        mut out: Uint32Array,
    ) -> napi::Result<u32> {
        let tag_slice = tag_id_u8.as_ref();
        let cls_slice = class_bits.as_ref();
        let blo_slice = bloom_lo.as_ref();
        let bhi_slice = bloom_hi.as_ref();
        let out_ro = out.as_ref();
        if ranges_overlap_bytes(out_ro, tag_slice) {
            return Err(napi::Error::from_reason(
                "output Uint32Array must not alias tag_id_u8 input column",
            ));
        }
        for inp in [cls_slice, blo_slice, bhi_slice] {
            if ranges_overlap(out_ro, inp) {
                return Err(napi::Error::from_reason(
                    "output Uint32Array must not alias input SoA columns",
                ));
            }
        }
        // SAFETY: Node-API invokes this function synchronously on the JS thread,
        // `out` does not overlap any input column byte range checked above, and
        // the mutable borrow does not escape this call.
        let out_slice = unsafe { out.as_mut() };
        let written = filter_shared_columns_compact(
            tag_slice,
            cls_slice,
            blo_slice,
            bhi_slice,
            start as usize,
            end as usize,
            want_tag,
            want_class_mask,
            want_bloom_lo,
            want_bloom_hi,
            out_slice,
        );
        Ok(u32::try_from(written).unwrap_or(u32::MAX))
    }

    /// Run a zero-DOM streaming CSS4 scan over `html`, returning match counts
    /// per selector.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn stream_match_counts(html: String, selectors: Vec<String>) -> napi::Result<Vec<u32>> {
        let matcher = StreamingMatcher::compile(&selectors)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        Ok(matcher
            .count_per_rule(&html)
            .into_iter()
            .map(|c| u32::try_from(c).unwrap_or(u32::MAX))
            .collect())
    }

    /// Rewrite `html` in a single zero-DOM streaming pass by adding `class_name`
    /// to elements matching `selector`.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn stream_rewrite_add_class(
        html: String,
        selector: String,
        class_name: String,
    ) -> napi::Result<String> {
        let mut rewriter = StreamingRewriter::new();
        rewriter
            .on(&selector, RewriteAction::AddClass(class_name))
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        Ok(rewriter.rewrite(&html))
    }

    /// Evaluate multiple CSS4 selectors against `html` in one `SelectorSet` pass.
    #[napi]
    #[allow(clippy::needless_pass_by_value)]
    pub fn selector_set_counts_html(
        html: String,
        selectors: Vec<String>,
    ) -> napi::Result<Vec<u32>> {
        let set = SelectorSet::compile(&selectors)
            .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        let tree = Tree::parse(&html);
        let res = set.match_all(&tree, None);
        Ok(res
            .matches
            .into_iter()
            .map(|m| u32::try_from(m.len()).unwrap_or(u32::MAX))
            .collect())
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
}
