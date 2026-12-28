#[cfg(feature = "full-dom")]
use super::{
    class_matches_value, has_match, Handle, LiveNavigator, Navigator, NodeType, ScopedNavigator,
    SelectorExtensions, Tree,
};
use super::{PreparedList, RelativeSelector, SelectorError};
use std::rc::Rc;

/// A validated DOM selector list that can be reused across roots and trees.
///
/// The plan retains selector data and may request native code on repeat use.
/// It reads the live tree each time it runs.
#[derive(Clone)]
pub struct CompiledSelector(pub(super) Rc<PreparedList>);

/// A compiled relative selector list for an existence query anchored at an element.
#[derive(Clone)]
pub struct CompiledRelativeSelector(pub(super) Rc<[RelativeSelector]>);

#[cfg(feature = "full-dom")]
impl CompiledRelativeSelector {
    /// Return whether any relative selector has a witness from the anchor.
    #[must_use]
    pub fn exists(&self, tree: &Tree, anchor: Handle) -> bool {
        tree.is_live(anchor)
            && tree.node_type(anchor) == NodeType::Element
            && self
                .0
                .iter()
                .any(|selector| has_match(&LiveNavigator(tree), anchor, selector))
    }
}

impl CompiledSelector {
    /// Validate and prepare a DOM selector without needing a `Tree` instance.
    ///
    /// Uses the default forgiving selector validation policy and thread-local
    /// shared parse cache.
    ///
    /// # Errors
    ///
    /// Returns the same syntax error as [`Tree::compile_selector`].
    pub fn parse(source: &str) -> Result<Self, SelectorError> {
        super::cascade::validate_dom(source, true)?;
        Ok(Self(super::parse_selector_shared(source).1))
    }

    /// Prepare a DOM selector from UTF-16 code units without needing a `Tree`.
    ///
    /// # Errors
    ///
    /// Returns a selector syntax error if validation fails.
    pub fn parse_units(source: &[u16]) -> Result<Self, SelectorError> {
        super::cascade::validate_dom(&String::from_utf16_lossy(source), true)?;
        let prepared = std::rc::Rc::new(PreparedList::new(
            super::units::dom_list(source),
            std::mem::size_of_val(source),
        ));
        Ok(Self(prepared))
    }
}

#[cfg(feature = "full-dom")]
impl CompiledSelector {
    pub(super) fn select_in_shadow(&self, tree: &Tree, root: Handle) -> Vec<Handle> {
        self.0.select_in_shadow(tree, root)
    }

    pub(super) fn first_in_shadow(&self, tree: &Tree, root: Handle) -> Option<Handle> {
        self.0.first_in_shadow(tree, root)
    }

    /// Test whether the root has a matching descendant.
    #[must_use]
    pub fn exists(&self, tree: &Tree, root: Option<Handle>) -> bool {
        self.first(tree, root).is_some()
    }

    /// Select matches in document order below the supplied root.
    /// With no root, select from the document.
    #[inline]
    #[must_use]
    pub fn select(&self, tree: &Tree, root: Option<Handle>) -> Vec<Handle> {
        // `prepared_exact_fast` is only populated when `positions.is_none()`,
        // `bulk_has_planner.is_none()`, and `selector_config().ids_dupes` held,
        // and is invalidated on any config/planner/version change.
        if root.is_none() {
            let cache = tree.query_candidates.borrow();
            if cache.version == tree.version {
                let slot = &cache.prepared_exact_fast
                    [(self.0.id as usize) & nwsapi_has::engine_constants::QCACHE_MASK];
                if slot.0 == self.0.id {
                    return slot.1.clone();
                }
            }
        }
        self.0
            .select_from(tree, root.unwrap_or_else(|| tree.root()))
    }

    /// Select matches in document order below the supplied root, bypassing all
    /// query result caches while still using any warm `SoA`/CSR index.
    #[inline]
    #[must_use]
    pub fn select_uncached(&self, tree: &Tree, root: Option<Handle>) -> Vec<Handle> {
        self.0
            .select_uncached_from(tree, root.unwrap_or_else(|| tree.root()))
    }

    /// Return the first matching descendant of the supplied root, bypassing all
    /// query result caches while still using any warm `SoA`/CSR index.
    #[inline]
    #[must_use]
    pub fn first_uncached(&self, tree: &Tree, root: Option<Handle>) -> Option<Handle> {
        let root_h = root.unwrap_or_else(|| tree.root());
        let scope =
            (root.is_some() && tree.node_type(root_h) == NodeType::Element).then_some(root_h);
        self.0.first_uncached_from(tree, root_h, scope)
    }

    /// Select until the callback returns false. The stopping node is included.
    pub fn select_with(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        mut callback: impl FnMut(Handle) -> bool,
    ) -> Vec<Handle> {
        let root = root.unwrap_or_else(|| tree.root());
        let scope = (tree.node_type(root) == NodeType::Element).then_some(root);
        let mut result = Vec::new();
        self.0.visit_selected(tree, root, scope, None, |node| {
            result.push(node);
            !callback(node)
        });
        result
    }

    /// Return the first matching descendant of the supplied root.
    #[inline]
    #[must_use]
    pub fn first(&self, tree: &Tree, root: Option<Handle>) -> Option<Handle> {
        let root_h = root.unwrap_or_else(|| tree.root());
        // `last_first_key` is only populated when `standard_scope` held (which implies
        // `positions.is_none()` and non-zero unique `PreparedList::id`), so a single
        // branchless XOR-OR test validates version, selector id, and root simultaneously.
        if ((tree.last_first_ver.get() ^ tree.version)
            | (tree.last_first_key.get() ^ self.0.id)
            | u64::from(tree.last_first_root.get().raw() ^ root_h.raw()))
            == 0
        {
            return tree.last_first_val.get();
        }
        let scope =
            (root.is_some() && tree.node_type(root_h) == NodeType::Element).then_some(root_h);
        self.0.first_from(tree, root_h, scope)
    }

    /// Return the first match and call the callback once if one exists.
    pub fn first_with(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        callback: impl FnOnce(Handle),
    ) -> Option<Handle> {
        self.first(tree, root).inspect(|&node| callback(node))
    }

    /// Return whether the node matches. The node is the `:scope` element.
    #[must_use]
    pub fn matches(&self, tree: &Tree, node: Handle) -> bool {
        self.0.matches(tree, node, Some(node))
    }

    /// Call the callback once for each matching alternative in the selector list.
    pub fn matches_with(&self, tree: &Tree, node: Handle, callback: impl FnMut(Handle)) -> bool {
        self.matches_arms(tree, node, node, callback)
    }

    /// Return the nearest inclusive matching ancestor.
    #[must_use]
    pub fn closest(&self, tree: &Tree, node: Handle) -> Option<Handle> {
        self.0.closest_from(tree, node)
    }

    /// Find the nearest matching ancestor and report each matching alternative for it.
    pub fn closest_with(
        &self,
        tree: &Tree,
        node: Handle,
        mut callback: impl FnMut(Handle),
    ) -> Option<Handle> {
        let mut current = Some(node);
        while let Some(element) = current.filter(|&h| tree.node_type(h) == NodeType::Element) {
            if self.matches_arms(tree, element, node, &mut callback) {
                return Some(element);
            }
            current = tree.parent(element);
        }
        None
    }

    fn matches_arms(
        &self,
        tree: &Tree,
        node: Handle,
        scope: Handle,
        mut callback: impl FnMut(Handle),
    ) -> bool {
        let nav = ScopedNavigator::new(LiveNavigator(tree), scope, None);
        let mut matched = false;
        for index in 0..self.0.selectors.len() {
            if self.0.matches_arm(&nav, node, index) {
                callback(node);
                matched = true;
            }
        }
        matched
    }
}

/// Target for the element traversal helpers.
#[derive(Clone, Copy)]
pub enum TraversalTarget<'a> {
    /// A zero-based position in the traversal.
    Index(usize),
    /// The first candidate matching a compiled selector.
    Selector(&'a CompiledSelector),
}

#[cfg(feature = "full-dom")]
impl TraversalTarget<'_> {
    fn matches(self, tree: &Tree, node: Handle, index: usize) -> bool {
        match self {
            Self::Index(target) => index == target,
            Self::Selector(selector) => selector.matches(tree, node),
        }
    }
}

#[cfg(feature = "full-dom")]
impl Tree {
    /// Eagerly build and warm the `SoA` snapshot and CSR postings indexes for
    /// deterministic low-latency uncached queries.
    pub fn warm_soa_index(&self) {
        let snap = self.soa_snapshot();
        let _ = snap.id_posting(1);
        let _ = snap.tag_posting(1);
        let _ = snap.class_posting(0);
        let _ = snap.child_index();
        let _ = snap.tag_rel_index();
    }

    /// Clear all per-tree query result caches while preserving any warm `SoA`
    /// index snapshot.
    pub fn clear_query_cache(&self) {
        self.last_first_ver.set(0);
        self.last_first_key.set(0);
        self.last_first_val.set(None);
        {
            let mut qc = self.qcache.borrow_mut();
            qc.first_fast =
                [(0, Handle::from_raw(0), None); nwsapi_has::engine_constants::QCACHE_SLOTS];
            qc.map.clear();
            qc.id_map.clear();
            qc.first.clear();
            qc.first_prepared.clear();
            qc.first_units.clear();
            qc.units_by_root.clear();
            qc.child_positions.clear();
            qc.type_positions.clear();
        }
        {
            let mut cc = self.query_candidates.borrow_mut();
            cc.entries.clear();
            cc.prepared_entries.clear();
            for slot in &mut cc.prepared_exact_fast {
                slot.0 = 0;
                slot.1.clear();
            }
        }
    }

    /// Compile a relative selector list for an existence query, with `:has()` syntax.
    ///
    /// # Errors
    ///
    /// Returns a selector syntax error if the relative selector list is invalid.
    pub fn compile_relative_selector(
        &self,
        source: &str,
    ) -> Result<CompiledRelativeSelector, SelectorError> {
        SelectorExtensions::default()
            .compile_relative_with_forgiving(source, self.selector_config.forgiving)
    }

    /// Validate and prepare a DOM selector for reuse across multiple queries.
    ///
    /// # Errors
    ///
    /// Returns the same syntax error as the checked selector APIs.
    pub fn compile_selector(&self, source: &str) -> Result<CompiledSelector, SelectorError> {
        self.validate_selector(source)?;
        Ok(CompiledSelector(self.parse_selector_cached(source)))
    }

    /// Prepare a DOM selector and preserve its original UTF-16 code units.
    ///
    /// # Errors
    ///
    /// Returns a selector syntax error. Validation projects unpaired units to
    /// U+FFFD, while the actual matcher retains the original units.
    pub fn compile_selector_units(
        &self,
        source: &[u16],
    ) -> Result<CompiledSelector, SelectorError> {
        self.validate_selector(&String::from_utf16_lossy(source))?;
        Ok(CompiledSelector(self.parse_units_cached(source)))
    }

    /// Find an ancestor, starting at the parent element.
    #[must_use]
    pub fn up(&self, node: Handle, target: TraversalTarget<'_>) -> Option<Handle> {
        self.walk_elements(node, target, |node| {
            self.parent(node)
                .filter(|&parent| self.node_type(parent) == NodeType::Element)
        })
    }

    /// Find a following element sibling, starting at the adjacent element.
    #[must_use]
    pub fn next(&self, node: Handle, target: TraversalTarget<'_>) -> Option<Handle> {
        let nav = LiveNavigator(self);
        self.walk_elements(node, target, |node| nav.next_element_sibling(node))
    }

    /// Find a preceding element sibling, starting at the adjacent element.
    #[must_use]
    pub fn previous(&self, node: Handle, target: TraversalTarget<'_>) -> Option<Handle> {
        let nav = LiveNavigator(self);
        self.walk_elements(node, target, |node| nav.previous_element_sibling(node))
    }

    /// Find the first direct element child when no target is supplied.
    /// With a target, search the starting element and descendants in document order.
    #[must_use]
    pub fn down(&self, node: Handle, target: Option<TraversalTarget<'_>>) -> Option<Handle> {
        let mut found = None;
        if let Some(target) = target {
            if target.matches(self, node, 0) {
                return Some(node);
            }
            let mut index = 0;
            self.some_descendant(node, |candidate| {
                index += 1;
                if !target.matches(self, candidate, index) {
                    return false;
                }
                found = Some(candidate);
                true
            });
        } else {
            self.some_element_child(node, |child| {
                found = Some(child);
                true
            });
        }
        found
    }

    fn walk_elements(
        &self,
        node: Handle,
        target: TraversalTarget<'_>,
        mut step: impl FnMut(Handle) -> Option<Handle>,
    ) -> Option<Handle> {
        let mut current = node;
        for index in 0.. {
            current = step(current)?;
            if target.matches(self, current, index) {
                return Some(current);
            }
        }
        None
    }

    /// Find descendants containing every CSS whitespace-delimited class token.
    #[must_use]
    pub fn by_class(&self, root: Option<Handle>, classes: &str) -> Vec<Handle> {
        let tokens: Vec<_> = classes
            .split([' ', '\t', '\n', '\r', '\x0c'])
            .filter(|token| !token.is_empty())
            .collect();
        if tokens.is_empty() {
            return Vec::new();
        }
        if self.compat_mode() != "BackCompat"
            && self.host_document != Some(super::HostDocumentKind::Xml)
        {
            if let Some(snap) = self.soa_snapshot_if_hot() {
                if snap.classes.is_exact_128() {
                    let range = match root {
                        Some(r) if self.node_type(r) != NodeType::Document => snap.subtree_range(r),
                        _ => Some((0, snap.len())),
                    };
                    if let Some((start, end)) = range {
                        let mut want_lo = 0_u64;
                        let mut want_hi = 0_u64;
                        for &tok in &tokens {
                            if let Some((lo, hi)) = snap.classes.get_bit_128(tok) {
                                want_lo |= lo;
                                want_hi |= hi;
                            } else {
                                return Vec::new();
                            }
                        }
                        let mut result = Vec::new();
                        let lo_slice = &snap.class_bits()[start..end];
                        let cls_hi_full = snap.class_bits_hi();
                        let handles = &snap.handles()[start..end];
                        if want_hi == 0 {
                            for i in 0..lo_slice.len() {
                                if (lo_slice[i] & want_lo) == want_lo {
                                    result.push(Handle::from_raw(handles[i]));
                                }
                            }
                        } else if !cls_hi_full.is_empty() {
                            let hi_slice = &cls_hi_full[start..end];
                            for i in 0..lo_slice.len() {
                                if (lo_slice[i] & want_lo) == want_lo
                                    && (hi_slice[i] & want_hi) == want_hi
                                {
                                    result.push(Handle::from_raw(handles[i]));
                                }
                            }
                        }
                        return result;
                    }
                }
            }
        }
        let mut result = Vec::new();
        self.some_descendant(root.unwrap_or_else(|| self.root()), |node| {
            if self
                .get_attribute_ns_borrowed(node, None, "class")
                .is_some_and(|value| {
                    tokens
                        .iter()
                        .all(|class| class_matches_value(self, node, value, class))
                })
            {
                result.push(node);
            }
            false
        });
        result
    }

    /// Find descendants by literal ID in document order.
    /// By default, this includes duplicate IDs.
    #[must_use]
    pub fn by_id(&self, root: Option<Handle>, id: &str) -> Vec<Handle> {
        if !id.is_empty() {
            if root.is_none() && !self.selector_config.ids_dupes {
                return self.get_element_by_id(id).into_iter().collect();
            }
            if let Some(snap) = self.soa_snapshot_if_hot().filter(|s| s.ids.is_exact()) {
                let range = match root {
                    Some(r) if self.node_type(r) != NodeType::Document => snap.subtree_range(r),
                    _ => Some((0, snap.len())),
                };
                if let Some((start, end)) = range {
                    let Some(want_id) = snap.ids.get(id) else {
                        return Vec::new();
                    };
                    let mut result = Vec::new();
                    let ids = &snap.id_id()[start..end];
                    let handles = &snap.handles()[start..end];
                    let allow_dupes = self.selector_config.ids_dupes;
                    for i in 0..ids.len() {
                        if ids[i] == want_id {
                            result.push(Handle::from_raw(handles[i]));
                            if !allow_dupes {
                                break;
                            }
                        }
                    }
                    return result;
                }
            }
        }
        let mut result = Vec::new();
        self.some_descendant(root.unwrap_or_else(|| self.root()), |node| {
            if self.get_attribute_ns_borrowed(node, None, "id") == Some(id)
                && self.attribute_is_scalar(node, "id")
            {
                result.push(node);
                return !self.selector_config.ids_dupes;
            }
            false
        });
        result
    }

    /// Find descendants by local tag name, or all descendant elements for `*`.
    #[must_use]
    pub fn by_tag(&self, root: Option<Handle>, tag: &str) -> Vec<Handle> {
        let xml_document = self.host_document == Some(super::HostDocumentKind::Xml);
        if let Some(snap) = (!xml_document)
            .then(|| self.soa_snapshot_if_hot())
            .flatten()
        {
            let range = match root {
                Some(r) if self.node_type(r) != NodeType::Document => snap.subtree_range(r),
                _ => Some((0, snap.len())),
            };
            if let Some((start, end)) = range {
                if tag == "*" {
                    return snap.handles()[start..end]
                        .iter()
                        .copied()
                        .map(Handle::from_raw)
                        .collect();
                }
                if snap.tags.is_exact() && !snap.has_non_html_elements {
                    let lower = if tag.bytes().any(|b| b.is_ascii_uppercase()) {
                        std::borrow::Cow::Owned(tag.to_ascii_lowercase())
                    } else {
                        std::borrow::Cow::Borrowed(tag)
                    };
                    let Some(want_tid) = snap.tags.get(lower.as_ref()) else {
                        return Vec::new();
                    };
                    let mut result = Vec::new();
                    let handles = &snap.handles()[start..end];
                    if snap.tags.len() < 255 && want_tid < 255 {
                        let want_u8 = want_tid as u8;
                        let tags = &snap.tag_id_u8()[start..end];
                        for i in 0..tags.len() {
                            if tags[i] == want_u8 {
                                result.push(Handle::from_raw(handles[i]));
                            }
                        }
                    } else {
                        let tags = &snap.tag_id()[start..end];
                        for i in 0..tags.len() {
                            if tags[i] == want_tid {
                                result.push(Handle::from_raw(handles[i]));
                            }
                        }
                    }
                    return result;
                }
            }
        }
        let mut result = Vec::new();
        self.some_descendant(root.unwrap_or_else(|| self.root()), |node| {
            if tag == "*"
                || self.local_name_scalar(node).is_some_and(|name| {
                    if xml_document {
                        name == tag
                    } else {
                        name.eq_ignore_ascii_case(tag)
                    }
                })
            {
                result.push(node);
            }
            false
        });
        result
    }
}

#[cfg(all(test, feature = "html-parser"))]
#[allow(clippy::all, clippy::pedantic, unused_variables, unused_mut)]
mod tests {
    use super::*;

    #[test]
    fn plans_reuse_live_trees_scopes_and_callback_semantics() {
        let mut tree = Tree::parse("<main><p id=dup class='x y'></p><p id=dup class=x></p></main>");
        let root = tree.query_selector("main").unwrap();
        let nodes = tree.by_id(Some(root), "dup");
        let selector = tree.compile_selector(":scope > .x").unwrap();
        assert_eq!(selector.select(&tree, Some(root)), nodes);
        assert_eq!(selector.first(&tree, Some(root)), Some(nodes[0]));
        assert_eq!(
            selector.select_with(&tree, Some(root), |_| false),
            [nodes[0]]
        );
        assert_eq!(tree.by_class(Some(root), "x\ty"), [nodes[0]]);
        assert_eq!(tree.by_tag(Some(root), "P"), nodes);

        let both = tree.compile_selector(".x, p").unwrap();
        let mut reported = Vec::new();
        assert!(both.matches_with(&tree, nodes[0], |node| reported.push(node)));
        assert_eq!(reported, [nodes[0], nodes[0]]);
        reported.clear();
        assert_eq!(
            both.closest_with(&tree, nodes[0], |node| reported.push(node)),
            Some(nodes[0])
        );
        assert_eq!(reported, [nodes[0], nodes[0]]);

        tree.set_attribute(nodes[0], "class", "removed");
        assert_eq!(selector.select(&tree, Some(root)), [nodes[1]]);
        let other = Tree::parse("<main><p class=x></p></main>");
        let other_root = other.query_selector("main").unwrap();
        assert_eq!(selector.select(&other, Some(other_root)).len(), 1);
        assert!(tree.compile_selector(".x > > p").is_err());
    }

    #[test]
    fn html_quirks_class_selectors_and_lookups_ignore_ascii_case() {
        let quirks = Tree::parse(
            "<main><p class='MiXeD token'></p><p class='other'></p><svg><g class='MiXeD'></g></svg></main>",
        );
        assert_eq!(quirks.compat_mode(), "BackCompat");
        let root = quirks.query_selector("main").unwrap();
        let mixed = quirks.query_selector("p").unwrap();
        let svg = quirks.query_selector("svg > g").unwrap();
        assert_eq!(&*quirks.query_selector_all(".mixed"), [mixed, svg]);
        assert_eq!(quirks.by_class(Some(root), "MIXED"), [mixed, svg]);
        assert_eq!(quirks.by_class(Some(root), "MIXED TOKEN"), [mixed]);

        let standards = Tree::parse("<!doctype html><main><p class='MiXeD token'></p></main>");
        let root = standards.query_selector("main").unwrap();
        assert_eq!(&*standards.query_selector_all(".mixed"), []);
        assert_eq!(standards.by_class(Some(root), "MIXED"), []);
    }

    #[test]
    fn template_content_fragments_do_not_leak_into_structural_selectors() {
        let tree = Tree::parse(
            "<main><template id=template><span id=inert></span></template><p id=first></p><p id=second></p></main>",
        );
        let template = tree.get_element_by_id("template").unwrap();
        let first = tree.get_element_by_id("first").unwrap();
        let second = tree.get_element_by_id("second").unwrap();

        assert!(tree.matches(template, ":empty"));
        assert!(tree.matches(template, ":first-child"));
        assert!(!tree.matches(template, ":parent"));
        assert_eq!(&*tree.query_selector_all("#inert"), []);
        assert_eq!(&*tree.query_selector_all("main > :nth-child(2)"), [first]);
        assert!(tree.matches(first, ":nth-child(2)"));
        assert!(!tree.matches(second, ":nth-child(2)"));
    }

    #[test]
    fn traversal_skips_non_elements_and_uses_candidate_scope() {
        use TraversalTarget::{Index, Selector};
        let tree = Tree::parse("<main>text<section><p></p></section>text<aside></aside></main>");
        let main = tree.query_selector("main").unwrap();
        let section = tree.query_selector("section").unwrap();
        let paragraph = tree.query_selector("p").unwrap();
        let aside = tree.query_selector("aside").unwrap();
        let scoped = tree.compile_selector("p:scope").unwrap();
        assert_eq!(tree.down(main, None), Some(section));
        assert_eq!(tree.down(main, Some(Index(0))), Some(main));
        assert_eq!(tree.down(main, Some(Index(3))), Some(aside));
        assert_eq!(tree.down(main, Some(Selector(&scoped))), Some(paragraph));
        assert_eq!(tree.up(paragraph, Index(1)), Some(main));
        assert_eq!(tree.next(section, Index(0)), Some(aside));
        assert_eq!(tree.previous(aside, Index(0)), Some(section));
        assert_eq!(tree.previous(section, Index(0)), None);
    }

    #[test]
    fn by_tag_is_case_sensitive_for_xml_and_ascii_insensitive_for_html() {
        let mut tree = Tree::parse("");
        tree.host_document = Some(super::super::HostDocumentKind::Xml);
        let root = tree.create_element_namespace(Some("urn:test"), "root");
        let upper = tree.create_element_namespace(Some("urn:test"), "Item");
        let lower = tree.create_element_namespace(Some("urn:test"), "item");
        tree.append_child(tree.root(), root);
        tree.append_child(root, upper);
        tree.append_child(root, lower);
        assert_eq!(tree.by_tag(None, "Item"), [upper]);
        assert_eq!(tree.by_tag(None, "item"), [lower]);
        assert_eq!(tree.by_tag(None, "ITEM"), []);

        let html = Tree::parse("<main><p></p></main>");
        assert_eq!(html.by_tag(None, "P").len(), 1);
    }

    #[test]
    fn heading_matches_only_requested_html_levels() {
        let mut tree = Tree::parse("<main><h1></h1><h2></h2><h6></h6></main>");
        let main = tree.query_selector("main").unwrap();
        let foreign = tree.create_element_ns("h1", crate::rtdom::tree::Namespace::Svg);
        tree.append_child(main, foreign);
        assert_eq!(
            tree.query_selector_all_checked(":heading").unwrap().len(),
            3
        );
        let plan = tree
            .compile_selector(":heading(+01, 6, -2, 1000000000000000000000)")
            .unwrap();
        assert_eq!(
            plan.select(&tree, None),
            tree.query_selector_all("h1, h6")
                .iter()
                .copied()
                .filter(|&node| node != foreign)
                .collect::<Vec<_>>()
        );
        assert_eq!(
            tree.query_selector_all_from_units(
                main,
                &":heading(2)".encode_utf16().collect::<Vec<_>>()
            ),
            tree.query_selector_all("h2")
        );
        assert!(tree.compile_selector(":heading(2,)").is_err());
        assert!(tree.compile_selector(":heading(2.0)").is_err());
    }

    #[test]
    fn open_and_closed_read_live_details_and_dialog_state() {
        let mut tree = Tree::parse("<details open></details><dialog></dialog><div open></div>");
        let details = tree.query_selector("details").unwrap();
        let dialog = tree.query_selector("dialog").unwrap();
        let open = tree.compile_selector(":open").unwrap();
        let closed = tree.compile_selector(":closed").unwrap();
        assert_eq!(open.select(&tree, None), [details]);
        assert_eq!(closed.select(&tree, None), [dialog]);
        tree.remove_attribute(details, "open");
        tree.set_attribute(dialog, "open", "");
        assert_eq!(open.select(&tree, None), [dialog]);
        assert_eq!(closed.select(&tree, None), [details]);
    }

    #[test]
    fn compiled_utf16_keeps_unpaired_attribute_values() {
        let mut tree = Tree::parse("<p id=one></p><p id=two></p>");
        let one = tree.get_element_by_id("one").unwrap();
        let two = tree.get_element_by_id("two").unwrap();
        tree.set_attribute_utf16(one, "title", &[0xd800]);
        tree.set_attribute_utf16(two, "title", &[0xd801]);
        let mut source: Vec<_> = "[title=\"".encode_utf16().collect();
        source.extend([0xd800, u16::from(b'"'), u16::from(b']')]);
        let selector = tree.compile_selector_units(&source).unwrap();
        assert_eq!(selector.select(&tree, None), [one]);
        assert!(!selector.matches(&tree, two));
    }

    #[test]
    fn compiled_selector_standalone_uncached_callbacks_and_traversal() {
        let tree = Tree::parse(
            "<div id=root><section id=s1><p id=p1 class=hit>a</p><p id=p2 class=hit>b</p></section><footer id=f></footer></div>",
        );
        let root = tree.get_element_by_id("root").unwrap();
        let s1 = tree.get_element_by_id("s1").unwrap();
        let p1 = tree.get_element_by_id("p1").unwrap();
        let p2 = tree.get_element_by_id("p2").unwrap();
        let footer = tree.get_element_by_id("f").unwrap();

        let standalone = CompiledSelector::parse("p.hit, .hit").unwrap();
        let standalone_u16 =
            CompiledSelector::parse_units(&"p.hit".encode_utf16().collect::<Vec<_>>()).unwrap();
        assert!(CompiledSelector::parse("div >").is_err());
        assert!(
            CompiledSelector::parse_units(&"div >".encode_utf16().collect::<Vec<_>>()).is_err()
        );

        tree.warm_soa_index();
        assert!(standalone.exists(&tree, None));
        assert_eq!(standalone.select(&tree, None), [p1, p2]);
        assert_eq!(standalone.select(&tree, None), [p1, p2]); // cache hit
        assert_eq!(standalone.select_uncached(&tree, None), [p1, p2]);
        assert_eq!(standalone.select_uncached(&tree, Some(s1)), [p1, p2]);
        assert_eq!(standalone.first(&tree, None), Some(p1));
        assert_eq!(standalone.first(&tree, None), Some(p1)); // last_first fast hit
        assert_eq!(standalone.first_uncached(&tree, None), Some(p1));
        assert_eq!(standalone.first_uncached(&tree, Some(s1)), Some(p1));
        assert_eq!(standalone_u16.select(&tree, Some(root)), [p1, p2]);

        tree.clear_query_cache();
        assert_eq!(standalone.first(&tree, None), Some(p1));

        let stopped = standalone.select_with(&tree, Some(s1), |_| false);
        assert_eq!(stopped, [p1]);
        let mut seen_first = None;
        assert_eq!(
            standalone.first_with(&tree, None, |h| seen_first = Some(h)),
            Some(p1)
        );
        assert_eq!(seen_first, Some(p1));

        let mut match_arms = 0;
        assert!(standalone.matches_with(&tree, p1, |_| match_arms += 1));
        assert_eq!(match_arms, 2);

        let sec_sel = CompiledSelector::parse("section, div").unwrap();
        let mut closest_arms = 0;
        assert_eq!(
            sec_sel.closest_with(&tree, p1, |_| closest_arms += 1),
            Some(s1)
        );
        assert_eq!(closest_arms, 1);
        fn noop_visit(_: Handle) {}
        noop_visit(p1);
        assert_eq!(standalone.closest_with(&tree, root, noop_visit), None);

        let rel = tree.compile_relative_selector("> p.hit").unwrap();
        assert!(rel.exists(&tree, s1));
        assert!(!rel.exists(&tree, footer));

        assert_eq!(tree.up(p1, TraversalTarget::Index(0)), Some(s1));
        assert_eq!(tree.up(p1, TraversalTarget::Selector(&sec_sel)), Some(s1));
        assert_eq!(tree.next(p1, TraversalTarget::Index(0)), Some(p2));
        assert_eq!(tree.previous(p2, TraversalTarget::Index(0)), Some(p1));
        assert_eq!(tree.down(root, None), Some(s1));
        assert_eq!(tree.down(root, Some(TraversalTarget::Index(0))), Some(root));
        assert_eq!(
            tree.down(root, Some(TraversalTarget::Selector(&standalone))),
            Some(p1)
        );

        let mut hit_count = 0usize;
        assert!(standalone
            .closest_with(&tree, p1, |_| hit_count += 1)
            .is_some());
        assert_eq!(hit_count, 2);

        let mut xml = Tree::parse("");
        let root_el = xml.create_element_ns("root", crate::rtdom::tree::Namespace::Svg);
        let item_el = xml.create_element_ns("Item", crate::rtdom::tree::Namespace::Svg);
        let r = xml.root();
        xml.append_child(r, root_el);
        xml.append_child(root_el, item_el);
        assert_eq!(xml.query_selector_all("Item").len(), 1);
    }

    #[test]
    fn w4_s2_compiled_soa_class_hi_tag_and_id_branches() {
        let mut classes = String::new();
        for i in 0..70 {
            classes.push_str(&format!("k{i} "));
        }
        let html = format!(
            "<!DOCTYPE html><html><body>\
             <div id=\"dup\" class=\"{classes}\">a</div>\
             <span id=\"dup\" class=\"k68\">b</span>\
             <custom-tag id=\"solo\">c</custom-tag>\
             </body></html>"
        );
        let tree = Tree::parse(&html);
        // Empty class name -> L394
        assert!(tree.by_class(None, "").is_empty());
        // >64 classes -> cls_hi_full branch L426-439
        assert_eq!(tree.by_class(None, "k68").len(), 2);
        assert_eq!(tree.by_class(None, "k0 k68").len(), 1);
        // Tag lookup in Standards mode
        assert_eq!(tree.get_elements_by_tag_name("custom-tag").len(), 1);
        // ID lookup
        assert!(tree.get_element_by_id("dup").is_some());
        assert!(tree.get_element_by_id("missing").is_none());

        // closest_with returning None
        let standalone = tree.compile_selector("article").unwrap();
        let solo = tree.get_element_by_id("solo").unwrap();
        fn noop_visit(_: Handle) {}
        noop_visit(solo);
        assert_eq!(standalone.closest_with(&tree, solo, noop_visit), None);
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "../../tests/inline_compiled.rs"]
mod cov_inline;
