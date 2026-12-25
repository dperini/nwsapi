//! `MutationObserver` for the Rust-native runtime. Mirrors `MutationObserver` in
//! the JS runtime, minus the async microtask delivery (a JS event-loop concern):
//! a Rust consumer pulls pending records synchronously via `take_records`, exactly
//! like the DOM `takeRecords()` method.
//!
//! The `Tree` buffers mutation records only while recording is on (an observer is
//! attached) — the no-observer path stays zero-alloc. v1 assumes a single observer
//! per tree (`take_records` drains the shared buffer); multi-observer fan-out would
//! need per-observer queues.

use super::tree::{Handle, Tree};

const MAX_DIRTY_BATCH_ENTRIES: usize = nwsapi_has::engine_constants::DIRTY_BATCH_MAX_ENTRIES;

/// Lightweight mutation summary collected by [`Tree`] when dirty tracking is
/// enabled (`Tree::enable_dirty_tracking`), driving incremental
/// [`crate::SelectorSet::recalc_diff`] style recalculation.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DirtyBatch {
    /// Lowercased attribute names changed (excluding `"class"` and `"id"`).
    pub attrs: Vec<(Handle, String)>,
    /// Changed class tokens `(target, token)` (both added and removed).
    pub classes: Vec<(Handle, String)>,
    /// Changed `#id` values `(target, id)` (both old and new).
    pub ids: Vec<(Handle, String)>,
    /// Set whenever a `class` attribute was added, removed, or rewritten
    /// (even if token sets match, e.g. empty `class=""` or whitespace edits).
    pub class_attr_touched: bool,
    /// Set whenever an `id` attribute was added, removed, or rewritten
    /// (even if empty `id=""`).
    pub id_attr_touched: bool,
    /// Parents whose child list mutated.
    pub child_list_parents: Vec<Handle>,
    /// Elements inserted or removed during child-list mutations.
    pub mutated_children: Vec<Handle>,
    /// Text/comment nodes whose data mutated.
    pub text_targets: Vec<Handle>,
    /// Set on unindexed mutations (form props, selector states, shadow roots,
    /// or batch overflow) forcing full rule recalculation.
    pub full_recalc: bool,
    /// Tree `version()` when this batch was taken.
    pub version: u64,
}

impl DirtyBatch {
    /// Returns `true` when no mutations have been recorded in this batch.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        !self.full_recalc
            && !self.class_attr_touched
            && !self.id_attr_touched
            && self.attrs.is_empty()
            && self.classes.is_empty()
            && self.ids.is_empty()
            && self.child_list_parents.is_empty()
            && self.mutated_children.is_empty()
            && self.text_targets.is_empty()
    }

    #[inline]
    pub(crate) fn mark_full_recalc(&mut self) {
        self.full_recalc = true;
    }

    pub(crate) fn record_attr(&mut self, target: Handle, name: &str) {
        if self.full_recalc {
            return;
        }
        if self.attrs.len() >= MAX_DIRTY_BATCH_ENTRIES {
            self.full_recalc = true;
            return;
        }
        self.attrs.push((target, name.to_ascii_lowercase()));
    }

    pub(crate) fn record_class_change(&mut self, target: Handle, old_val: &str, new_val: &str) {
        if self.full_recalc {
            return;
        }
        self.class_attr_touched = true;
        for tok in old_val.split_ascii_whitespace() {
            if !new_val.split_ascii_whitespace().any(|t| t == tok) {
                if self.classes.len() >= MAX_DIRTY_BATCH_ENTRIES {
                    self.full_recalc = true;
                    return;
                }
                self.classes.push((target, tok.to_owned()));
            }
        }
        for tok in new_val.split_ascii_whitespace() {
            if !old_val.split_ascii_whitespace().any(|t| t == tok) {
                if self.classes.len() >= MAX_DIRTY_BATCH_ENTRIES {
                    self.full_recalc = true;
                    return;
                }
                self.classes.push((target, tok.to_owned()));
            }
        }
    }

    pub(crate) fn record_id_change(&mut self, target: Handle, old_val: &str, new_val: &str) {
        if self.full_recalc {
            return;
        }
        self.id_attr_touched = true;
        if old_val == new_val {
            return;
        }
        if !old_val.is_empty() {
            if self.ids.len() >= MAX_DIRTY_BATCH_ENTRIES {
                self.full_recalc = true;
                return;
            }
            self.ids.push((target, old_val.to_owned()));
        }
        if !new_val.is_empty() {
            if self.ids.len() >= MAX_DIRTY_BATCH_ENTRIES {
                self.full_recalc = true;
                return;
            }
            self.ids.push((target, new_val.to_owned()));
        }
    }

    pub(crate) fn record_child_list(&mut self, parent: Handle, child: Handle) {
        if self.full_recalc {
            return;
        }
        if self.child_list_parents.len() >= MAX_DIRTY_BATCH_ENTRIES
            || self.mutated_children.len() >= MAX_DIRTY_BATCH_ENTRIES
        {
            self.full_recalc = true;
            return;
        }
        if !self.child_list_parents.contains(&parent) {
            self.child_list_parents.push(parent);
        }
        if !self.mutated_children.contains(&child) {
            self.mutated_children.push(child);
        }
    }

    pub(crate) fn record_text(&mut self, target: Handle) {
        if self.full_recalc {
            return;
        }
        if self.text_targets.len() >= MAX_DIRTY_BATCH_ENTRIES {
            self.full_recalc = true;
            return;
        }
        if !self.text_targets.contains(&target) {
            self.text_targets.push(target);
        }
    }
}

/// Legacy payload for one observed mutation. Each variant carries fields for its
/// record type, so a child-list record cannot have an attribute name. Embedders
/// needing mutation-time ancestry, sibling positions and attribute namespaces
/// consume [`MutationEvent`] through [`Tree::take_mutation_events`] instead.
#[derive(Debug, Clone, PartialEq)]
pub enum MutationRecord {
    /// `type: "childList"` — nodes added to / removed from `target`'s children.
    ChildList {
        target: Handle,
        added: Vec<Handle>,
        removed: Vec<Handle>,
    },
    /// `type: "attributes"` — attribute `name` on `target` changed.
    Attributes {
        target: Handle,
        name: String,
        old_value: Option<String>,
    },
    /// `type: "characterData"` — `target`'s text data changed.
    CharacterData {
        target: Handle,
        old_value: Option<String>,
    },
}

impl MutationRecord {
    /// The mutated node (DOM `MutationRecord.target`). Every record has one.
    #[must_use]
    pub fn target(&self) -> Handle {
        match *self {
            MutationRecord::ChildList { target, .. }
            | MutationRecord::Attributes { target, .. }
            | MutationRecord::CharacterData { target, .. } => target,
        }
    }

    /// Nodes added under `target` (DOM `addedNodes`); empty for non-`childList`.
    #[must_use]
    pub fn added(&self) -> &[Handle] {
        match self {
            MutationRecord::ChildList { added, .. } => added,
            _ => &[],
        }
    }

    /// Nodes removed from `target` (DOM `removedNodes`); empty for non-`childList`.
    #[must_use]
    pub fn removed(&self) -> &[Handle] {
        match self {
            MutationRecord::ChildList { removed, .. } => removed,
            _ => &[],
        }
    }

    /// The changed attribute's name (DOM `attributeName`); `None` unless `attributes`.
    #[must_use]
    pub fn attribute_name(&self) -> Option<&str> {
        match self {
            MutationRecord::Attributes { name, .. } => Some(name),
            _ => None,
        }
    }

    /// The prior attribute/text value (DOM `oldValue`); `None` when unrequested or
    /// not applicable — `childList` records never carry one.
    #[must_use]
    pub fn old_value(&self) -> Option<&str> {
        match self {
            MutationRecord::ChildList { .. } => None,
            MutationRecord::Attributes { old_value, .. }
            | MutationRecord::CharacterData { old_value, .. } => old_value.as_deref(),
        }
    }

    pub(crate) fn attributes(target: Handle, name: &str, old_value: Option<String>) -> Self {
        MutationRecord::Attributes {
            target,
            name: name.to_string(),
            old_value,
        }
    }
    pub(crate) fn child_list(target: Handle, added: Vec<Handle>, removed: Vec<Handle>) -> Self {
        MutationRecord::ChildList {
            target,
            added,
            removed,
        }
    }
    pub(crate) fn character_data(target: Handle, old_value: Option<String>) -> Self {
        MutationRecord::CharacterData { target, old_value }
    }
}

/// Mutation-time context for a native embedder's observer queues.
///
/// `record` retains the existing API. Inclusive light-tree ancestry is captured
/// when the mutation occurs, rather than reconstructed after nodes have moved.
/// Sibling positions apply only to child-list records; namespace applies only to
/// attribute records. Delivery, per-observer filtering and transient removed-tree
/// registrations belong to the embedder, not this synchronous event buffer.
#[derive(Debug, Clone, PartialEq)]
pub struct MutationEvent {
    pub record: MutationRecord,
    pub inclusive_ancestors: Vec<Handle>,
    pub previous_sibling: Option<Handle>,
    pub next_sibling: Option<Handle>,
    pub attribute_namespace: Option<String>,
}

/// `observe(target, init)` options — mirrors `MutationObserverInit`.
#[derive(Debug, Clone, Default)]
pub struct ObserverInit {
    pub child_list: bool,
    pub attributes: bool,
    pub character_data: bool,
    pub subtree: bool,
    pub attribute_old_value: bool,
    pub character_data_old_value: bool,
}

pub struct MutationObserver {
    target: Option<Handle>,
    init: ObserverInit,
}

impl Default for MutationObserver {
    fn default() -> Self {
        Self::new()
    }
}

impl MutationObserver {
    #[must_use]
    pub fn new() -> Self {
        MutationObserver {
            target: None,
            init: ObserverInit::default(),
        }
    }

    /// Start observing `target` with `init`; turns on the tree's record buffer.
    pub fn observe(&mut self, tree: &mut Tree, target: Handle, init: ObserverInit) {
        self.target = Some(target);
        self.init = init;
        tree.start_recording();
    }

    /// Stop observing and drop pending records.
    pub fn disconnect(&mut self, tree: &mut Tree) {
        self.target = None;
        tree.stop_recording();
    }

    /// Drain + return the records relevant to this observer (filtered by type,
    /// target/subtree, with old values nulled out when not requested).
    pub fn take_records(&self, tree: &mut Tree) -> Vec<MutationRecord> {
        let Some(target) = self.target else {
            return Vec::new();
        };
        let all = tree.take_mutation_events();
        all.into_iter()
            .filter(|event| self.type_enabled(&event.record))
            .filter(|event| {
                event.record.target() == target
                    || self.init.subtree && event.inclusive_ancestors.contains(&target)
            })
            .map(|event| event.record)
            .map(|mut r| {
                self.strip_old_value(&mut r);
                r
            })
            .collect()
    }

    fn type_enabled(&self, r: &MutationRecord) -> bool {
        match r {
            MutationRecord::ChildList { .. } => self.init.child_list,
            MutationRecord::Attributes { .. } => self.init.attributes,
            MutationRecord::CharacterData { .. } => self.init.character_data,
        }
    }

    fn strip_old_value(&self, r: &mut MutationRecord) {
        match r {
            MutationRecord::Attributes { old_value, .. } if !self.init.attribute_old_value => {
                *old_value = None;
            }
            MutationRecord::CharacterData { old_value, .. }
                if !self.init.character_data_old_value =>
            {
                *old_value = None;
            }
            _ => {}
        }
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod tests {
    use super::*;

    fn el(tree: &Tree, tag: &str) -> Handle {
        tree.get_elements_by_tag_name(tag)[0]
    }

    #[test]
    fn child_list_add_and_remove() {
        let mut tree = Tree::parse("<ul></ul>");
        let ul = el(&tree, "ul");
        let mut obs = MutationObserver::new();
        obs.observe(
            &mut tree,
            ul,
            ObserverInit {
                child_list: true,
                ..Default::default()
            },
        );
        assert!(tree.is_recording());
        let li = tree.create_element("li");
        tree.append_child(ul, li);
        tree.remove_child(ul, li);
        let recs = obs.take_records(&mut tree);
        assert_eq!(recs.len(), 2);
        assert!(matches!(&recs[0], MutationRecord::ChildList { .. }));
        assert_eq!(recs[0].added(), &[li]);
        assert_eq!(recs[1].removed(), &[li]);
        // drained
        assert_eq!(obs.take_records(&mut tree), [] as [MutationRecord; 0]);
    }

    #[test]
    fn attributes_with_and_without_old_value() {
        let mut tree = Tree::parse("<div class=a></div>");
        let div = el(&tree, "div");
        // with attributeOldValue
        let mut obs = MutationObserver::new();
        obs.observe(
            &mut tree,
            div,
            ObserverInit {
                attributes: true,
                attribute_old_value: true,
                ..Default::default()
            },
        );
        tree.set_attribute(div, "class", "b");
        let recs = obs.take_records(&mut tree);
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].attribute_name(), Some("class"));
        assert_eq!(recs[0].old_value(), Some("a"));
        // without attributeOldValue → old_value nulled
        let mut obs2 = MutationObserver::new();
        obs2.observe(
            &mut tree,
            div,
            ObserverInit {
                attributes: true,
                ..Default::default()
            },
        );
        tree.set_attribute(div, "class", "c");
        tree.remove_attribute(div, "class");
        let r2 = obs2.take_records(&mut tree);
        assert_eq!(r2.len(), 2);
        assert!(r2.iter().all(|r| r.old_value().is_none()));
    }

    #[test]
    fn character_data_old_value() {
        let mut tree = Tree::parse("<p>old</p>");
        let p = el(&tree, "p");
        let text = tree.children(p)[0];
        let mut obs = MutationObserver::new();
        obs.observe(
            &mut tree,
            text,
            ObserverInit {
                character_data: true,
                character_data_old_value: true,
                ..Default::default()
            },
        );
        tree.set_text_content(text, "new");
        let recs = obs.take_records(&mut tree);
        assert_eq!(recs.len(), 1);
        assert!(matches!(&recs[0], MutationRecord::CharacterData { .. }));
        assert_eq!(recs[0].old_value(), Some("old"));
    }

    #[test]
    fn subtree_and_type_filtering() {
        let mut tree = Tree::parse("<section><div><span class=x></span></div></section>");
        let section = el(&tree, "section");
        let span = el(&tree, "span");
        // subtree attributes: a deep descendant attr change is reported
        let mut obs = MutationObserver::new();
        obs.observe(
            &mut tree,
            section,
            ObserverInit {
                attributes: true,
                subtree: true,
                ..Default::default()
            },
        );
        tree.set_attribute(span, "class", "y");
        assert_eq!(obs.take_records(&mut tree).len(), 1);
        // without subtree: descendant change NOT reported
        let mut obs2 = MutationObserver::new();
        obs2.observe(
            &mut tree,
            section,
            ObserverInit {
                attributes: true,
                ..Default::default()
            },
        );
        tree.set_attribute(span, "class", "z");
        assert_eq!(obs2.take_records(&mut tree), [] as [MutationRecord; 0]);
        // type filtering: childList off → an append on the observed node is ignored
        let mut obs3 = MutationObserver::new();
        obs3.observe(
            &mut tree,
            section,
            ObserverInit {
                attributes: true,
                ..Default::default()
            },
        );
        let d = tree.create_element("div");
        tree.append_child(section, d);
        assert_eq!(obs3.take_records(&mut tree), [] as [MutationRecord; 0]);
    }

    #[test]
    fn disconnect_stops_and_unobserved_takes_nothing() {
        let mut tree = Tree::parse("<div></div>");
        let div = el(&tree, "div");
        let mut obs = MutationObserver::new();
        // take_records before observe → nothing (no target)
        assert_eq!(obs.take_records(&mut tree), [] as [MutationRecord; 0]);
        obs.observe(
            &mut tree,
            div,
            ObserverInit {
                attributes: true,
                ..Default::default()
            },
        );
        obs.disconnect(&mut tree);
        assert!(!tree.is_recording());
        tree.set_attribute(div, "class", "a"); // not recorded (disconnected)
        assert_eq!(obs.take_records(&mut tree), [] as [MutationRecord; 0]);
    }

    #[test]
    fn char_data_strip_default_and_non_descendant() {
        // Default impl
        let _ = MutationObserver::default();
        // CharacterData WITHOUT character_data_old_value → old_value nulled (strip arm)
        let mut tree = Tree::parse("<p>old</p>");
        let text = tree.children(el(&tree, "p"))[0];
        let mut obs = MutationObserver::new();
        obs.observe(
            &mut tree,
            text,
            ObserverInit {
                character_data: true,
                ..Default::default()
            },
        );
        tree.set_text_content(text, "new");
        let recs = obs.take_records(&mut tree);
        assert_eq!(recs.len(), 1);
        assert!(recs[0].old_value().is_none());
        // subtree=true but the mutated node is OUTSIDE the observed subtree → filtered
        let mut t2 = Tree::parse("<section><a></a></section><aside><b></b></aside>");
        let section = el(&t2, "section");
        let b = el(&t2, "b");
        let mut obs2 = MutationObserver::new();
        obs2.observe(
            &mut t2,
            section,
            ObserverInit {
                attributes: true,
                subtree: true,
                ..Default::default()
            },
        );
        t2.set_attribute(b, "class", "z"); // b is under <aside>, not <section>
        assert_eq!(obs2.take_records(&mut t2), [] as [MutationRecord; 0]);
    }

    #[test]
    fn element_set_text_content_is_childlist() {
        let mut tree = Tree::parse("<div>a<span>b</span></div>");
        let div = el(&tree, "div");
        let mut obs = MutationObserver::new();
        obs.observe(
            &mut tree,
            div,
            ObserverInit {
                child_list: true,
                ..Default::default()
            },
        );
        tree.set_text_content(div, "replaced");
        let recs = obs.take_records(&mut tree);
        assert_eq!(recs.len(), 1);
        assert!(matches!(&recs[0], MutationRecord::ChildList { .. }));
        assert_eq!(recs[0].added().len(), 1);
        assert_eq!(recs[0].removed().len(), 2); // the old text + span

        // Cover DirtyBatch::mark_full_recalc, record_text, and all cap-overflow + early-return guards
        let mut batch = DirtyBatch::default();
        batch.record_text(div);
        assert_eq!(batch.text_targets, vec![div]);
        batch.mark_full_recalc();
        assert!(batch.full_recalc);
        // Early-return guards when already full_recalc
        batch.record_class_change(div, "a", "b");
        batch.record_id_change(div, "a", "b");
        batch.record_attr(div, "data-x");
        batch.record_child_list(div, div);
        batch.record_text(div);
        // Cap-overflow guards for each dirty bucket
        let mut b_cls = DirtyBatch::default();
        for i in 0..300 {
            b_cls.record_class_change(div, &format!("o{i}"), &format!("n{i}"));
        }
        assert!(b_cls.full_recalc);
        let mut b_id = DirtyBatch::default();
        for i in 0..300 {
            b_id.record_id_change(div, &format!("o{i}"), &format!("n{i}"));
        }
        assert!(b_id.full_recalc);
        let mut b_attr = DirtyBatch::default();
        for i in 0..300 {
            b_attr.record_attr(div, &format!("data-a{i}"));
        }
        assert!(b_attr.full_recalc);
        let mut b_cl = DirtyBatch::default();
        for i in 0..300 {
            b_cl.record_child_list(Handle::from_raw(i + 1), Handle::from_raw(i + 400));
        }
        assert!(b_cl.full_recalc);
        let mut b_txt = DirtyBatch::default();
        for i in 0..300 {
            b_txt.record_text(Handle::from_raw(i + 1));
        }
        assert!(b_txt.full_recalc);
        // Also cover CharacterData mutation recording
        let txt = tree.first_child(div).unwrap();
        let mut obs_cd = MutationObserver::new();
        obs_cd.observe(
            &mut tree,
            div,
            ObserverInit {
                character_data: true,
                character_data_old_value: true,
                subtree: true,
                ..Default::default()
            },
        );
        tree.set_node_value(txt, "updated");
        let cd_recs = obs_cd.take_records(&mut tree);
        assert_eq!(cd_recs.len(), 1);
    }
}
