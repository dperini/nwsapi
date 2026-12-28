use super::super::super::tree::SoaSnapshot;
use super::super::{
    compound_at, compound_attr_matches, matches_complex, matches_compound,
    matches_element_compound, AncestorMemoScope, AttrMatch, AttributeNamespace, Combinator,
    Complex, Compound, Handle, HostDocumentKind, LiveNavigator, Navigator, Pseudo, ScopedNavigator,
    Tree, TypeNamespace,
};
pub(super) use nwsapi_has::jit::background::Program;
use nwsapi_has::jit::background::{self, Job};
use nwsapi_has::jit::{
    attr_bloom_bits, class_bloom_bits, BackgroundBatch, BatchCombinator, BatchNth, BatchStep,
    Combinator as NativeCombinator, Host,
};
use rustc_hash::FxHashMap;
use std::{
    cell::RefCell,
    num::NonZeroUsize,
    rc::Rc,
    sync::mpsc::{Receiver, TryRecvError},
};

const MAX_BATCH_ARMS: usize = nwsapi_has::engine_constants::BATCH_ARM_LIMIT;
const MAX_BATCH_STEPS: usize = nwsapi_has::engine_constants::BATCH_STEP_LIMIT;

#[derive(Eq, Hash, PartialEq)]
enum Key {
    Batch(Vec<Vec<BatchStep>>),
    Chain(Vec<Vec<NativeCombinator>>),
}

pub(super) struct Slot(RefCell<CompileState>);

enum CompileState {
    Pending(Receiver<Option<Program>>),
    Compiled(Rc<Program>),
    Unsupported,
}

impl Slot {
    #[cfg(test)]
    pub(super) fn disconnected_for_test() -> Self {
        let (tx, rx) = std::sync::mpsc::channel();
        drop(tx);
        Self(RefCell::new(CompileState::Pending(rx)))
    }

    pub(super) fn program(&self) -> Option<Rc<Program>> {
        let mut state = self.0.borrow_mut();
        match &*state {
            CompileState::Compiled(program) => Some(program.clone()),
            CompileState::Unsupported => None,
            CompileState::Pending(reply) => match reply.try_recv() {
                Ok(Some(program)) => {
                    let program = Rc::new(program);
                    *state = CompileState::Compiled(program.clone());
                    Some(program)
                }
                Ok(None) | Err(TryRecvError::Disconnected) => {
                    *state = CompileState::Unsupported;
                    None
                }
                Err(TryRecvError::Empty) => None,
            },
        }
    }
}

type CodeCache = FxHashMap<Key, Rc<Slot>>;
const CACHE_CAPACITY: usize = nwsapi_has::engine_constants::JIT_CACHE_CAPACITY;
thread_local! {
    static CODE: RefCell<CodeCache> = RefCell::default();
    static BATCH_SCRATCH: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

use super::super::simple_not_class_name as simple_not_class;

fn exact_batch_nth(pseudo: &Pseudo) -> Option<BatchNth> {
    const LIMIT: i64 = nwsapi_has::engine_constants::NTH_ANB_LIMIT;
    match pseudo {
        Pseudo::FirstChild => Some(BatchNth {
            a: 0,
            b: 1,
            from_last: false,
        }),
        Pseudo::LastChild => Some(BatchNth {
            a: 0,
            b: 1,
            from_last: true,
        }),
        Pseudo::NthChild(a, b) if (-LIMIT..LIMIT).contains(a) && (-LIMIT..LIMIT).contains(b) => {
            Some(BatchNth {
                a: *a as i32,
                b: *b as i32,
                from_last: false,
            })
        }
        Pseudo::NthLastChild(a, b)
            if (-LIMIT..LIMIT).contains(a) && (-LIMIT..LIMIT).contains(b) =>
        {
            Some(BatchNth {
                a: *a as i32,
                b: *b as i32,
                from_last: true,
            })
        }
        _ => None,
    }
}

fn compound_pseudos_exact(compound: &Compound) -> bool {
    let mut nth_count = 0_usize;
    compound.pseudos.iter().all(|p| {
        if simple_not_class(p).is_some() {
            true
        } else if exact_batch_nth(p).is_some() {
            nth_count += 1;
            nth_count <= 1
        } else {
            false
        }
    })
}

fn batch_target_arms(selectors: &[Complex]) -> &[Complex] {
    if selectors.len() == 1
        && selectors[0].rest.is_empty()
        && selectors[0].first.tag.is_none()
        && selectors[0].first.id.is_none()
        && selectors[0].first.classes.is_empty()
        && selectors[0].first.attrs.is_empty()
        && selectors[0].first.namespace == TypeNamespace::Default
        && selectors[0].first.pseudos.len() == 1
    {
        if let Pseudo::Is(inner) | Pseudo::Where(inner) | Pseudo::Matches(inner) =
            &selectors[0].first.pseudos[0]
        {
            return inner.as_slice();
        }
    }
    selectors
}

fn batch_step(compound: &Compound, combinator: Option<BatchCombinator>) -> BatchStep {
    let has_tag_id = compound.tag.as_deref().is_some_and(|tag| tag != "*");
    let has_id_id = compound.id.is_some();
    let class_mask = compound
        .classes
        .iter()
        .fold(0_u64, |acc, class| acc | class_bloom_bits(class));
    let has_exact_pos_class = !compound.classes.is_empty();
    let has_exact_neg_class = compound
        .pseudos
        .iter()
        .any(|p| simple_not_class(p).is_some());
    let has_attr_presence = compound.attrs.iter().any(|a| {
        matches!(
            a.namespace,
            AttributeNamespace::Default | AttributeNamespace::Null
        ) && matches!(&a.m, AttrMatch::Present)
    });
    let attr_mask = compound
        .attrs
        .iter()
        .filter(|a| {
            matches!(
                a.namespace,
                AttributeNamespace::Default | AttributeNamespace::Null
            ) && !matches!(
                &a.m,
                AttrMatch::Units(m)
                    if m.matches_missing_html(false) || m.matches_missing_html(true)
            )
        })
        .fold(0_u64, |acc, a| acc | attr_bloom_bits(&a.name));
    let nth = compound
        .pseudos
        .iter()
        .find_map(exact_batch_nth)
        .or_else(|| {
            compound
                .pseudos
                .iter()
                .any(|pseudo| matches!(pseudo, Pseudo::OnlyChild))
                .then_some(BatchNth {
                    a: 0,
                    b: 1,
                    from_last: false,
                })
        });
    BatchStep {
        has_tag_id,
        has_id_id,
        class_mask,
        has_exact_pos_class,
        has_exact_neg_class,
        attr_mask,
        has_attr_presence,
        ancestor_bloom: 0,
        nth,
        combinator,
    }
}

fn selector_ancestor_bloom(selector: &Complex) -> u64 {
    let mut anc_bloom = 0_u64;
    for pos in (0..selector.rest.len()).rev() {
        let (comb, _) = &selector.rest[pos];
        if !matches!(comb, Combinator::Descendant | Combinator::Child) {
            continue;
        }
        let compound = compound_at(selector, pos);
        if compound.namespace == TypeNamespace::Default {
            if let Some(t) = compound.tag.as_deref().filter(|&t| t != "*") {
                if t.bytes().any(|b| b.is_ascii_uppercase()) {
                    anc_bloom |= nwsapi_has::simd::bloom_hash_token(b't', &t.to_ascii_lowercase());
                } else {
                    anc_bloom |= nwsapi_has::simd::bloom_hash_token(b't', t);
                }
            }
            if let Some(id) = compound.id.as_deref().filter(|id| !id.is_empty()) {
                anc_bloom |= nwsapi_has::simd::bloom_hash_token(b'i', id);
            }
            for cls in &compound.classes {
                anc_bloom |= nwsapi_has::simd::bloom_hash_token(b'c', cls);
            }
        }
    }
    anc_bloom
}

fn batch_arm_steps(selector: &Complex) -> Option<Vec<BatchStep>> {
    if selector.first.namespace != TypeNamespace::Default {
        return None;
    }
    let n = selector.rest.len();
    let mut steps = Vec::with_capacity(n + 1);
    let mut subject_step = batch_step(compound_at(selector, n), None);
    subject_step.ancestor_bloom = selector_ancestor_bloom(selector);
    steps.push(subject_step);
    for pos in (0..n).rev() {
        let (combinator, compound) = &selector.rest[pos];
        if compound.namespace != TypeNamespace::Default {
            return None;
        }
        let batch_comb = match combinator {
            Combinator::Child => BatchCombinator::Child,
            Combinator::Descendant => BatchCombinator::Descendant,
            Combinator::Adjacent => BatchCombinator::Adjacent,
            Combinator::GeneralSibling => BatchCombinator::GeneralSibling,
            _ => return None,
        };
        steps.push(batch_step(compound_at(selector, pos), Some(batch_comb)));
    }
    if !nwsapi_has::jit::validate_batch_steps(&steps) {
        return None;
    }
    steps
        .iter()
        .any(|step| {
            step.has_tag_id
                || step.has_id_id
                || step.class_mask != 0
                || step.has_exact_neg_class
                || step.attr_mask != 0
                || step.has_attr_presence
                || step.ancestor_bloom != 0
                || step.nth.is_some()
        })
        .then_some(steps)
}

fn batch_arms(selectors: &[Complex]) -> Option<Vec<Vec<BatchStep>>> {
    let arms = batch_target_arms(selectors);
    if !(1..=MAX_BATCH_ARMS).contains(&arms.len()) {
        return None;
    }
    let mut compiled_arms = Vec::with_capacity(arms.len());
    let mut total_steps = 0_usize;
    for selector in arms {
        total_steps += selector.rest.len() + 1;
        if total_steps > MAX_BATCH_STEPS {
            return None;
        }
        compiled_arms.push(batch_arm_steps(selector)?);
    }
    Some(compiled_arms)
}

fn selector_key(selectors: &[Complex]) -> Option<Key> {
    if selectors.iter().any(|selector| {
        selector
            .rest
            .iter()
            .any(|(combinator, _)| matches!(combinator, Combinator::Column))
    }) {
        return None;
    }
    Some(if let Some(arms) = batch_arms(selectors) {
        Key::Batch(arms)
    } else {
        Key::Chain(
            selectors
                .iter()
                .map(|selector| {
                    selector
                        .rest
                        .iter()
                        .map(|(combinator, _)| match combinator {
                            Combinator::Child => NativeCombinator::Child,
                            Combinator::Descendant => NativeCombinator::Descendant,
                            Combinator::Adjacent => NativeCombinator::Adjacent,
                            Combinator::GeneralSibling => NativeCombinator::GeneralSibling,
                            Combinator::Custom(..) | Combinator::Column => {
                                unreachable!("custom chains use the interpreter")
                            }
                        })
                        .collect()
                })
                .collect(),
        )
    })
}

/// Probes the thread-local compiled-code cache WITHOUT spawning the background
/// JIT thread or queueing a new compile (used on Query #1 so cold selectors
/// never pay OS thread-spawn latency).
pub(super) fn lookup_cached(selectors: &[Complex]) -> Option<Rc<Slot>> {
    let has_entries = CODE.with_borrow(|cache| !cache.is_empty());
    if !has_entries {
        return None;
    }
    let key = selector_key(selectors)?;
    CODE.with_borrow(|cache| cache.get(&key).cloned())
}

pub(super) fn prepare(selectors: &[Complex]) -> Option<Rc<Slot>> {
    let key = selector_key(selectors)?;

    CODE.with_borrow_mut(|cache| {
        if let Some(slot) = cache.get(&key) {
            return Some(slot.clone());
        }
        let job = match &key {
            Key::Batch(arms) => Job::Batch(arms.clone()),
            Key::Chain(shape) => Job::Chain(shape.clone()),
        };
        let slot = Rc::new(Slot(RefCell::new(CompileState::Pending(
            background::try_compile(job)?,
        ))));
        if cache.len() == CACHE_CAPACITY {
            cache.clear();
        }
        cache.insert(key, slot.clone());
        Some(slot)
    })
}

struct Dom<'a> {
    nav: &'a dyn Navigator,
    selectors: &'a [Complex],
}

fn encode(node: Handle) -> NonZeroUsize {
    NonZeroUsize::new(node.raw() as usize + 1).expect("64-bit handle")
}

fn decode(node: NonZeroUsize) -> Handle {
    Handle::from_raw((node.get() - 1) as u32)
}

impl Host for Dom<'_> {
    fn test(&mut self, node: NonZeroUsize, arm: usize, position: usize) -> bool {
        matches_compound(
            self.nav,
            decode(node),
            compound_at(&self.selectors[arm], position),
        )
    }

    fn parent(&mut self, node: NonZeroUsize) -> Option<NonZeroUsize> {
        self.nav.parent(decode(node)).map(encode)
    }

    fn previous_element_sibling(&mut self, node: NonZeroUsize) -> Option<NonZeroUsize> {
        self.nav.previous_element_sibling(decode(node)).map(encode)
    }
}

#[derive(Clone, Copy)]
enum BatchPostFilter<'a> {
    None,
    AttrsOnly(&'a Compound),
    Full,
}

#[derive(Clone, Copy)]
enum ArmResolution {
    Possible { exact: bool },
    Impossible,
}

impl ArmResolution {
    fn combine(self, other: Self) -> Self {
        match (self, other) {
            (Self::Impossible, side) | (side, Self::Impossible) => side,
            (Self::Possible { exact: a }, Self::Possible { exact: b }) => {
                Self::Possible { exact: a && b }
            }
        }
    }

    fn mark_inexact(&mut self) {
        if let Self::Possible { exact } = self {
            *exact = false;
        }
    }
}

#[allow(clippy::large_enum_variant)]
enum BatchPlan<'a> {
    Impossible,
    Execute(BatchContext<'a>),
}

struct BatchContext<'a> {
    batch: &'a BackgroundBatch,
    arms: &'a [Complex],
    post_filter: BatchPostFilter<'a>,
    snapshot: Rc<SoaSnapshot>,
    step_tag_id: [u32; MAX_BATCH_STEPS],
    step_id_id: [u32; MAX_BATCH_STEPS],
    step_class_pos: [u64; MAX_BATCH_STEPS],
    step_class_neg: [u64; MAX_BATCH_STEPS],
    step_attr_presence: [u64; MAX_BATCH_STEPS],
    start: usize,
    end: usize,
}

fn batch_plan<'a>(
    matcher: &'a Program,
    selectors: &'a [Complex],
    tree: &Tree,
    root: Option<Handle>,
    snapshot: Option<&std::rc::Rc<SoaSnapshot>>,
) -> Option<BatchPlan<'a>> {
    let Program::Batch(batch) = matcher else {
        return None;
    };
    if tree.host_document == Some(HostDocumentKind::Xml) || tree.compat_mode() == "BackCompat" {
        return None;
    }
    let arms = batch_target_arms(selectors);
    if !(1..=MAX_BATCH_ARMS).contains(&arms.len()) {
        return None;
    }
    if root.is_none()
        && !tree.selector_config().ids_dupes
        && arms.len() == 1
        && compound_at(&arms[0], arms[0].rest.len()).id_is_candidate
    {
        return None;
    }
    let snapshot = match snapshot {
        Some(s) => std::rc::Rc::clone(s),
        None => tree.soa_snapshot_if_hot()?,
    };
    let (start, end) = match root {
        Some(r) => snapshot.subtree_range(r)?,
        None => (0, snapshot.len()),
    };

    let mut step_tag_id = [0_u32; MAX_BATCH_STEPS];
    let mut step_id_id = [0_u32; MAX_BATCH_STEPS];
    let mut step_class_pos = [0_u64; MAX_BATCH_STEPS];
    let mut step_class_neg = [0_u64; MAX_BATCH_STEPS];
    let mut step_attr_presence = [0_u64; MAX_BATCH_STEPS];
    let mut flat_base = 0_usize;
    let mut resolution = ArmResolution::Impossible;

    for selector in arms {
        let n = selector.rest.len();
        if flat_base + n + 1 > MAX_BATCH_STEPS {
            return None;
        }
        let mut arm_res = ArmResolution::Possible { exact: true };
        for pos in 0..=n {
            let step_idx = flat_base + (n - pos);
            let compound = compound_at(selector, pos);

            if compound.namespace != TypeNamespace::Default {
                return None;
            }

            if let Some(tag) = compound.tag.as_deref().filter(|t| *t != "*") {
                if !snapshot.tags.is_exact() {
                    return None;
                }
                let id = if tag.bytes().any(|b| b.is_ascii_uppercase()) {
                    snapshot.tags.get(&tag.to_ascii_lowercase())
                } else {
                    snapshot.tags.get(tag)
                };
                if let Some(id) = id {
                    step_tag_id[step_idx] = id;
                } else {
                    step_tag_id[step_idx] = u32::MAX;
                    arm_res = ArmResolution::Impossible;
                }
            }

            if let Some(id_str) = compound.id.as_deref() {
                if !snapshot.ids.is_exact() {
                    return None;
                }
                if let Some(id) = snapshot.ids.get(id_str) {
                    step_id_id[step_idx] = id;
                } else {
                    step_id_id[step_idx] = u32::MAX;
                    arm_res = ArmResolution::Impossible;
                }
            }

            if !compound.classes.is_empty() {
                if snapshot.classes.is_exact_128() {
                    for cls in &compound.classes {
                        if let Some((lo, _hi)) = snapshot.classes.get_bit_128(cls.as_str()) {
                            if lo != 0 {
                                step_class_pos[step_idx] |= lo;
                            } else {
                                arm_res.mark_inexact();
                            }
                        } else {
                            step_class_pos[step_idx] = u64::MAX;
                            arm_res = ArmResolution::Impossible;
                            break;
                        }
                    }
                } else {
                    arm_res.mark_inexact();
                }
            }

            for pseudo in &compound.pseudos {
                if let Some(cls) = simple_not_class(pseudo) {
                    if snapshot.classes.is_exact_128() {
                        if let Some((lo, _hi)) = snapshot.classes.get_bit_128(cls) {
                            if lo != 0 {
                                step_class_neg[step_idx] |= lo;
                            } else {
                                arm_res.mark_inexact();
                            }
                        }
                    } else {
                        arm_res.mark_inexact();
                    }
                }
            }

            let mut attrs_exact = true;
            for a in &compound.attrs {
                if matches!(
                    a.namespace,
                    AttributeNamespace::Default | AttributeNamespace::Null
                ) && matches!(&a.m, AttrMatch::Present)
                    && !snapshot.has_non_html_elements
                {
                    let lookup_name = a.html_name.as_deref().unwrap_or(&a.name);
                    match snapshot.attr_names.lookup(lookup_name) {
                        super::super::super::tree::AttrPresenceLookup::Bit(bit) => {
                            step_attr_presence[step_idx] |= bit;
                        }
                        super::super::super::tree::AttrPresenceLookup::Absent => {
                            step_attr_presence[step_idx] = u64::MAX;
                            arm_res = ArmResolution::Impossible;
                            break;
                        }
                        super::super::super::tree::AttrPresenceLookup::Overflow => {
                            attrs_exact = false;
                        }
                    }
                } else {
                    attrs_exact = false;
                }
            }

            if !attrs_exact || !compound_pseudos_exact(compound) {
                arm_res.mark_inexact();
            }
        }
        resolution = resolution.combine(arm_res);
        flat_base += n + 1;
    }

    let ArmResolution::Possible { exact } = resolution else {
        return Some(BatchPlan::Impossible);
    };

    let post_filter = if exact {
        BatchPostFilter::None
    } else if arms.len() == 1
        && arms[0].rest.is_empty()
        && (snapshot.classes.is_exact()
            || (arms[0].first.classes.is_empty()
                && !arms[0]
                    .first
                    .pseudos
                    .iter()
                    .any(|p| simple_not_class(p).is_some())))
        && compound_pseudos_exact(&arms[0].first)
    {
        BatchPostFilter::AttrsOnly(&arms[0].first)
    } else {
        BatchPostFilter::Full
    };

    Some(BatchPlan::Execute(BatchContext {
        batch,
        arms,
        post_filter,
        snapshot,
        step_tag_id,
        step_id_id,
        step_class_pos,
        step_class_neg,
        step_attr_presence,
        start,
        end,
    }))
}

fn verify_full(nav: &dyn Navigator, arms: &[Complex], h: Handle) -> bool {
    arms.iter().any(|sel| {
        let tail = compound_at(sel, sel.rest.len());
        matches_element_compound(nav, h, tail)
            && super::super::continue_chain(nav, h, sel, sel.rest.len(), None)
    })
}

#[cfg(test)]
pub(in super::super) fn filter_batch(
    matcher: &Program,
    selectors: &[Complex],
    tree: &Tree,
) -> Option<Vec<Handle>> {
    filter_batch_range(matcher, selectors, tree, None)
}

#[cfg(test)]
pub(in super::super) fn filter_batch_range(
    matcher: &Program,
    selectors: &[Complex],
    tree: &Tree,
    root: Option<Handle>,
) -> Option<Vec<Handle>> {
    let snap = tree.soa_snapshot_if_hot()?;
    filter_batch_range_with_snap(matcher, selectors, tree, root, &snap)
}

pub(in super::super) fn filter_batch_range_with_snap(
    matcher: &Program,
    selectors: &[Complex],
    tree: &Tree,
    root: Option<Handle>,
    snapshot: &std::rc::Rc<SoaSnapshot>,
) -> Option<Vec<Handle>> {
    let ctx = match batch_plan(matcher, selectors, tree, root, Some(snapshot))? {
        BatchPlan::Impossible => return Some(Vec::new()),
        BatchPlan::Execute(ctx) => ctx,
    };
    let view = ctx.snapshot.as_view(
        ctx.step_tag_id.as_ptr(),
        ctx.step_id_id.as_ptr(),
        ctx.step_class_pos.as_ptr(),
        ctx.step_class_neg.as_ptr(),
        ctx.step_attr_presence.as_ptr(),
    );
    let mut raw = BATCH_SCRATCH.with_borrow_mut(std::mem::take);
    ctx.batch
        .filter_range_into(&view, ctx.start, ctx.end, &mut raw);
    let out = match ctx.post_filter {
        BatchPostFilter::None => raw.iter().copied().map(Handle::from_raw).collect(),
        BatchPostFilter::AttrsOnly(tail) => raw
            .iter()
            .copied()
            .map(Handle::from_raw)
            .filter(|&h| tail.attrs.iter().all(|a| compound_attr_matches(tree, h, a)))
            .collect(),
        BatchPostFilter::Full => {
            let _memo = AncestorMemoScope::new();
            let live = LiveNavigator(tree);
            let scoped = root.map(|scope| ScopedNavigator::new(live, scope, None));
            let nav: &dyn Navigator = scoped.as_ref().map_or(&live as &dyn Navigator, |nav| nav);
            raw.iter()
                .copied()
                .map(Handle::from_raw)
                .filter(|&h| verify_full(nav, ctx.arms, h))
                .collect()
        }
    };
    raw.clear();
    BATCH_SCRATCH.with_borrow_mut(|slot| *slot = raw);
    Some(out)
}

#[cfg(test)]
#[allow(clippy::option_option)]
pub(in super::super) fn find_first_batch(
    matcher: &Program,
    selectors: &[Complex],
    tree: &Tree,
    root: Option<Handle>,
) -> Option<Option<Handle>> {
    let snap = tree.soa_snapshot_if_hot()?;
    find_first_batch_with_snap(matcher, selectors, tree, root, &snap)
}

#[allow(clippy::option_option)]
pub(in super::super) fn find_first_batch_with_snap(
    matcher: &Program,
    selectors: &[Complex],
    tree: &Tree,
    root: Option<Handle>,
    snapshot: &std::rc::Rc<SoaSnapshot>,
) -> Option<Option<Handle>> {
    let ctx = match batch_plan(matcher, selectors, tree, root, Some(snapshot))? {
        BatchPlan::Impossible => return Some(None),
        BatchPlan::Execute(ctx) => ctx,
    };
    let view = ctx.snapshot.as_view(
        ctx.step_tag_id.as_ptr(),
        ctx.step_id_id.as_ptr(),
        ctx.step_class_pos.as_ptr(),
        ctx.step_class_neg.as_ptr(),
        ctx.step_attr_presence.as_ptr(),
    );
    let handles = ctx.snapshot.handles();
    match ctx.post_filter {
        BatchPostFilter::None => Some(
            ctx.batch
                .find_first_index(&view, ctx.start, ctx.end)
                .map(|idx| Handle::from_raw(handles[idx])),
        ),
        BatchPostFilter::AttrsOnly(tail) => {
            let mut cursor = ctx.start;
            while let Some(idx) = ctx.batch.find_first_index(&view, cursor, ctx.end) {
                let h = Handle::from_raw(handles[idx]);
                if tail.attrs.iter().all(|a| compound_attr_matches(tree, h, a)) {
                    return Some(Some(h));
                }
                cursor = idx + 1;
            }
            Some(None)
        }
        BatchPostFilter::Full => {
            let _memo = AncestorMemoScope::new();
            let live = LiveNavigator(tree);
            let scoped = root.map(|scope| ScopedNavigator::new(live, scope, None));
            let nav: &dyn Navigator = scoped.as_ref().map_or(&live as &dyn Navigator, |nav| nav);
            let mut cursor = ctx.start;
            while let Some(idx) = ctx.batch.find_first_index(&view, cursor, ctx.end) {
                let h = Handle::from_raw(handles[idx]);
                if verify_full(nav, ctx.arms, h) {
                    return Some(Some(h));
                }
                cursor = idx + 1;
            }
            Some(None)
        }
    }
}

pub(super) fn matches(
    matcher: &Program,
    selectors: &[Complex],
    nav: &dyn Navigator,
    node: Handle,
) -> bool {
    match matcher {
        Program::Chain(matcher) => matcher.matches(encode(node), &mut Dom { nav, selectors }),
        Program::Class(_) | Program::Batch(_) => selectors
            .iter()
            .any(|selector| matches_complex(nav, node, selector)),
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod tests {
    use super::super::super::super::Tree;

    #[test]
    fn native_sibling_combinators_absent_attr_and_cache_eviction() {
        let mut tree = Tree::parse(
            "<div><span id=a class=k></span><em id=b class=k></em><p id=c class=k></p></div>",
        );
        // Warm SOA snapshot so batch plan runs.
        for _ in 0..4 {
            let _ = tree.query_selector_all("div > .k");
        }

        let b = tree.get_element_by_id("b").unwrap();
        let c = tree.get_element_by_id("c").unwrap();
        assert!(tree.matches(b, "span + em"));
        assert!(tree.matches(c, "span ~ p"));

        // Absent attribute in batch plan -> AttrPresenceLookup::Absent.
        assert!(tree
            .query_selector_all("div > p[data-never-present]")
            .is_empty());

        // Exceed MAX_BATCH_STEPS with a long selector list.
        let long_list = (0..40)
            .map(|i| format!("div > span.c{i} + em.d{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        assert!(tree.query_selector_all(&long_list).is_empty());

        // Exceed CACHE_CAPACITY to exercise cache.clear().
        for i in 0..70 {
            let sel = format!("div > span.k{i}");
            let _ = tree.query_selector_all(&sel);
        }
    }

    #[test]
    fn cov3_native_paths() {
        let tree = Tree::parse(
            "<!DOCTYPE html><html><body><div class=\"a\"><p id=\"p1\"></p><span class=\"b\"></span><em></em></div></body></html>",
        );
        tree.warm_soa_index();

        // Adjacent and GeneralSibling combinators -> NativeCombinator::Adjacent / GeneralSibling & previous_element_sibling
        let cs_adj = tree.compile_selector("p + span.b").unwrap();
        assert_eq!(cs_adj.select(&tree, None).len(), 1);
        let cs_sib = tree.compile_selector("p ~ em").unwrap();
        assert_eq!(cs_sib.select(&tree, None).len(), 1);

        // Uppercase tag and class in ancestor bloom
        let cs_upper = tree.compile_selector("DIV.a span.b").unwrap();
        assert_eq!(cs_upper.select(&tree, None).len(), 1);

        // AttrPresenceLookup::Absent
        let cs_absent = tree.compile_selector("div > span[data-absent]").unwrap();
        assert!(cs_absent.select(&tree, None).is_empty());
    }

    #[test]
    fn cov4_native_adjacent_and_prev_sibling() {
        let tree = Tree::parse(
            "<!DOCTYPE html><html><body><div><p></p><span></span><em></em></div></body></html>",
        );
        tree.warm_soa_index();
        let cs = tree.compile_selector("p + span + em").unwrap();
        assert_eq!(cs.select(&tree, None).len(), 1);
    }

    #[test]
    fn cov5_native_targeted() {
        let tree = Tree::parse(
            "<!DOCTYPE html><html><body><div id=\"r\" class=\"a b\" data-x=\"1\"><p class=\"c\"></p><span></span></div></body></html>",
        );
        tree.warm_soa_index();
        let r = tree.get_element_by_id("r").unwrap();
        assert_eq!(tree.query_selector("div#r.a.b[data-x]").unwrap(), r);
        assert!(tree.query_selector("div#missing").is_none());
        assert_eq!(
            crate::CompiledSelector::parse("p.c")
                .unwrap()
                .select(&tree, Some(r))
                .len(),
            1
        );
        assert!(!tree.matches(r, "span + p"));
    }

    #[test]
    fn cov_w21_native_batch_and_chains() {
        let tree = Tree::parse(
            "<!DOCTYPE html><html><body><section id=s><div class=a><p class=b><span>1</span></p></div></section></body></html>",
        );
        tree.warm_soa_index();
        let s = tree.get_element_by_id("s").unwrap();
        let matches = tree.query_selector_all("section#s div.a > p.b span, div.missing");
        assert_eq!(matches.len(), 1);
        assert!(tree.matches(matches[0], "section div span"));
        let scoped = crate::CompiledSelector::parse("div.a > p.b")
            .unwrap()
            .select(&tree, Some(s));
        assert_eq!(scoped.len(), 1);
    }
}

#[cfg(all(test, feature = "full-dom"))]
#[path = "../../../tests/inline_native.rs"]
mod cov_inline;
