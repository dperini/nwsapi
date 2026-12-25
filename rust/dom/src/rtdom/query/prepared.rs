use super::Complex;
#[cfg(feature = "full-dom")]
use super::{matches_complex, Handle, LiveNavigator, Navigator, NodeType, ScopedNavigator, Tree};
use std::rc::Rc;

#[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
#[path = "prepared/native.rs"]
pub(super) mod native;

static NEXT_PREPARED_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[cfg(feature = "full-dom")]
trait SoaSink {
    fn reserve(&mut self, cap: usize);
    fn emit(&mut self, h: Handle) -> bool;
    fn emit_slice(&mut self, hs: &[Handle]) -> bool;
}

#[cfg(feature = "full-dom")]
struct CollectSink<'a>(&'a mut Vec<Handle>);

#[cfg(feature = "full-dom")]
impl SoaSink for CollectSink<'_> {
    #[inline]
    fn reserve(&mut self, cap: usize) {
        if self.0.capacity() < cap {
            self.0.reserve(cap);
        }
    }

    #[inline]
    fn emit(&mut self, h: Handle) -> bool {
        self.0.push(h);
        false
    }

    #[inline]
    fn emit_slice(&mut self, hs: &[Handle]) -> bool {
        self.0.extend_from_slice(hs);
        false
    }
}

#[cfg(feature = "full-dom")]
struct FirstSink<'a>(&'a mut Option<Handle>);

#[cfg(feature = "full-dom")]
impl SoaSink for FirstSink<'_> {
    #[inline]
    fn reserve(&mut self, _cap: usize) {}

    #[inline]
    fn emit(&mut self, h: Handle) -> bool {
        *self.0 = Some(h);
        true
    }

    #[inline]
    fn emit_slice(&mut self, hs: &[Handle]) -> bool {
        if let Some(&h) = hs.first() {
            *self.0 = Some(h);
            true
        } else {
            false
        }
    }
}

#[cfg(feature = "full-dom")]
#[derive(Clone, Copy)]
struct SoaPredStep {
    tag_id: u32,
    id_id: u32,
    cls_lo: u64,
    cls_hi: u64,
    neg_lo: u64,
    neg_hi: u64,
    attr_presence: u64,
}

#[cfg(feature = "full-dom")]
#[derive(Clone, Copy)]
enum SoaComb {
    Child,
    Descendant,
    Adjacent,
    GeneralSibling,
}

#[derive(Clone, Copy)]
enum FastComb {
    Child,
    Descendant,
    Adjacent,
    GeneralSibling,
}

/// Compile-time classification of simple single-selector shapes so uncached
/// queries bypass per-call AST traversal, `SmallVec` allocations, and `LiveNavigator`.
enum FastPlan {
    General,
    IdOnly(Box<str>),
    ClassOnly(Box<str>),
    TagOnly(Box<str>),
    TagClass {
        tag: Box<str>,
        class: Box<str>,
    },
    TagAttrPresent {
        tag: Box<str>,
        attr: Box<str>,
    },
    TagNotClass {
        tag: Box<str>,
        neg_class: Box<str>,
    },
    TagNthChild {
        tag: Box<str>,
        a: i64,
        b: i64,
    },
    TagCombTag {
        anc_tag: Box<str>,
        comb: FastComb,
        subj_tag: Box<str>,
    },
}

#[cfg(feature = "full-dom")]
#[derive(Clone, Copy)]
enum ResolvedFastKind {
    Unbound,
    Fallback,
    Empty,
    IdOnly(u32),
    ClassOnly {
        bit: usize,
    },
    TagOnly(u32),
    TagClass {
        tid: u32,
        cls_bit: usize,
        cls_lo: u64,
        cls_hi: u64,
    },
    TagAttrPresent {
        tid: u32,
        attr_bit: u64,
    },
    TagNotClass {
        tid: u32,
        neg_lo: u64,
        neg_hi: u64,
    },
    TagNthChild {
        tid: u32,
        a: i64,
        b: i64,
    },
    TagCombTag {
        anc_tid: u32,
        comb: FastComb,
        subj_tid: u32,
    },
}

#[cfg(feature = "full-dom")]
#[derive(Clone, Copy)]
struct ResolvedFastPlan {
    tree_uid: u64,
    version: u64,
    snap_ptr: usize,
    kind: ResolvedFastKind,
}

#[cfg(feature = "full-dom")]
impl ResolvedFastPlan {
    const fn unbound() -> Self {
        Self {
            tree_uid: 0,
            version: 0,
            snap_ptr: 0,
            kind: ResolvedFastKind::Unbound,
        }
    }
}

fn lower_plain_tag(c: &super::Compound) -> Option<Box<str>> {
    if c.namespace != super::TypeNamespace::Default {
        return None;
    }
    let tag = c.tag.as_deref().filter(|&t| t != "*")?;
    if tag.bytes().any(|b| b.is_ascii_uppercase()) {
        Some(tag.to_ascii_lowercase().into_boxed_str())
    } else {
        Some(Box::<str>::from(tag))
    }
}

fn is_pure_tag_compound(c: &super::Compound) -> Option<Box<str>> {
    if c.id.is_some() || !c.classes.is_empty() || !c.attrs.is_empty() || !c.pseudos.is_empty() {
        return None;
    }
    lower_plain_tag(c)
}

fn classify_fast_plan(selectors: &[Complex], has_positions: bool) -> FastPlan {
    if has_positions || selectors.len() != 1 {
        return FastPlan::General;
    }
    let sel = &selectors[0];
    if sel.rest.is_empty() {
        let c = &sel.first;
        if c.namespace != super::TypeNamespace::Default {
            return FastPlan::General;
        }
        if c.tag.is_none()
            && c.classes.is_empty()
            && c.attrs.is_empty()
            && c.pseudos.is_empty()
            && c.id_is_candidate
        {
            if let Some(id) = c.id.as_deref() {
                return FastPlan::IdOnly(Box::<str>::from(id));
            }
        }
        if c.tag.is_none()
            && c.id.is_none()
            && c.classes.len() == 1
            && c.attrs.is_empty()
            && c.pseudos.is_empty()
        {
            return FastPlan::ClassOnly(Box::<str>::from(c.classes[0].as_str()));
        }
        if let Some(tag) = lower_plain_tag(c) {
            if c.id.is_none() && c.classes.is_empty() && c.attrs.is_empty() && c.pseudos.is_empty()
            {
                return FastPlan::TagOnly(tag);
            }
            if c.id.is_none() && c.classes.len() == 1 && c.attrs.is_empty() && c.pseudos.is_empty()
            {
                return FastPlan::TagClass {
                    tag,
                    class: Box::<str>::from(c.classes[0].as_str()),
                };
            }
            if c.id.is_none() && c.classes.is_empty() && c.attrs.len() == 1 && c.pseudos.is_empty()
            {
                let a = &c.attrs[0];
                if matches!(
                    a.namespace,
                    super::AttributeNamespace::Default | super::AttributeNamespace::Null
                ) && matches!(a.m, super::AttrMatch::Present)
                {
                    let name = a.html_name.as_deref().unwrap_or(&a.name);
                    return FastPlan::TagAttrPresent {
                        tag,
                        attr: Box::<str>::from(name),
                    };
                }
            }
            if c.id.is_none() && c.classes.is_empty() && c.attrs.is_empty() && c.pseudos.len() == 1
            {
                if let Some(cls) = super::simple_not_class_name(&c.pseudos[0]) {
                    return FastPlan::TagNotClass {
                        tag,
                        neg_class: Box::<str>::from(cls),
                    };
                }
                if let super::Pseudo::NthChild(a, b) = c.pseudos[0] {
                    return FastPlan::TagNthChild { tag, a, b };
                }
            }
        }
        return FastPlan::General;
    }
    if sel.rest.len() == 1 {
        let (comb, subj) = &sel.rest[0];
        let fast_comb = match comb {
            super::Combinator::Child => FastComb::Child,
            super::Combinator::Descendant => FastComb::Descendant,
            super::Combinator::Adjacent => FastComb::Adjacent,
            super::Combinator::GeneralSibling => FastComb::GeneralSibling,
            _ => return FastPlan::General,
        };
        if let (Some(anc_tag), Some(subj_tag)) =
            (is_pure_tag_compound(&sel.first), is_pure_tag_compound(subj))
        {
            return FastPlan::TagCombTag {
                anc_tag,
                comb: fast_comb,
                subj_tag,
            };
        }
    }
    FastPlan::General
}

#[cfg(feature = "full-dom")]
#[derive(Clone, Copy)]
struct SoaChainStep {
    comb: SoaComb,
    pred: SoaPredStep,
}

#[cfg(feature = "full-dom")]
#[derive(Clone, Copy)]
struct SoaHasRel {
    comb: SoaComb,
    pred: SoaPredStep,
}

/// Compile a single compound into a pure-SoA predicate.
/// Returns `None` if unsupported (needs `LiveNavigator`), `Some(Err(()))` if impossible
/// (e.g. unknown tag/id/class/attr guaranteed absent in `snap`).
#[cfg(feature = "full-dom")]
fn compile_soa_pred(
    compound: &super::Compound,
    snap: &super::super::tree::SoaSnapshot,
) -> Option<Result<SoaPredStep, ()>> {
    if compound.namespace != super::TypeNamespace::Default || snap.has_non_html_elements {
        return None;
    }
    let mut tag_id = 0u32;
    if let Some(tag) = compound.tag.as_deref().filter(|&t| t != "*") {
        if !snap.tags.is_exact() {
            return None;
        }
        let lower = if tag.bytes().any(|b| b.is_ascii_uppercase()) {
            std::borrow::Cow::Owned(tag.to_ascii_lowercase())
        } else {
            std::borrow::Cow::Borrowed(tag)
        };
        let Some(tid) = snap.tags.get(lower.as_ref()) else {
            return Some(Err(()));
        };
        tag_id = tid;
    }
    let mut id_id = 0u32;
    if let Some(id_str) = compound.id.as_deref() {
        if !snap.ids.is_exact() {
            return None;
        }
        let Some(iid) = snap.ids.get(id_str) else {
            return Some(Err(()));
        };
        id_id = iid;
    }
    let mut cls_lo = 0u64;
    let mut cls_hi = 0u64;
    if !compound.classes.is_empty() {
        if !snap.classes.is_exact_128() {
            return None;
        }
        for cls in &compound.classes {
            let Some((lo, hi)) = snap.classes.get_bit_128(cls) else {
                return Some(Err(()));
            };
            cls_lo |= lo;
            cls_hi |= hi;
        }
        if cls_hi != 0 && snap.class_bits_hi().is_empty() {
            return Some(Err(()));
        }
    }
    let mut neg_lo = 0u64;
    let mut neg_hi = 0u64;
    for pseudo in &compound.pseudos {
        let cls = super::simple_not_class_name(pseudo)?;
        if !snap.classes.is_exact_128() {
            return None;
        }
        if let Some((lo, hi)) = snap.classes.get_bit_128(cls) {
            neg_lo |= lo;
            neg_hi |= hi;
        }
    }
    let mut attr_presence = 0u64;
    for a in &compound.attrs {
        if !matches!(
            a.namespace,
            super::AttributeNamespace::Default | super::AttributeNamespace::Null
        ) || !matches!(&a.m, super::AttrMatch::Present)
        {
            return None;
        }
        let lookup_name = a.html_name.as_deref().unwrap_or(&a.name);
        match snap.attr_names.lookup(lookup_name) {
            super::super::tree::AttrPresenceLookup::Bit(bit) => attr_presence |= bit,
            super::super::tree::AttrPresenceLookup::Absent => return Some(Err(())),
            super::super::tree::AttrPresenceLookup::Overflow => return None,
        }
    }
    Some(Ok(SoaPredStep {
        tag_id,
        id_id,
        cls_lo,
        cls_hi,
        neg_lo,
        neg_hi,
        attr_presence,
    }))
}

#[cfg(feature = "full-dom")]
#[inline]
fn eval_soa_pred_at(snap: &super::super::tree::SoaSnapshot, d: usize, p: SoaPredStep) -> bool {
    if p.tag_id != 0 && snap.tag_id_at(d) != p.tag_id {
        return false;
    }
    if p.id_id != 0 && snap.id_id()[d] != p.id_id {
        return false;
    }
    if p.cls_lo != 0 && (snap.class_bits()[d] & p.cls_lo) != p.cls_lo {
        return false;
    }
    if p.cls_hi != 0 {
        let hi = snap.class_bits_hi();
        if hi.is_empty() || (hi[d] & p.cls_hi) != p.cls_hi {
            return false;
        }
    }
    if p.neg_lo != 0 && (snap.class_bits()[d] & p.neg_lo) != 0 {
        return false;
    }
    if p.neg_hi != 0 {
        let hi = snap.class_bits_hi();
        if !hi.is_empty() && (hi[d] & p.neg_hi) != 0 {
            return false;
        }
    }
    p.attr_presence == 0 || (snap.attr_presence()[d] & p.attr_presence) == p.attr_presence
}

#[cfg(feature = "full-dom")]
fn compile_soa_chain(
    selector: &Complex,
    snap: &super::super::tree::SoaSnapshot,
) -> Option<Result<smallvec::SmallVec<[SoaChainStep; 4]>, ()>> {
    let mut steps = smallvec::SmallVec::with_capacity(selector.rest.len());
    for pos in (0..selector.rest.len()).rev() {
        let comb = match selector.rest[pos].0 {
            super::Combinator::Child => SoaComb::Child,
            super::Combinator::Descendant => SoaComb::Descendant,
            super::Combinator::Adjacent => SoaComb::Adjacent,
            super::Combinator::GeneralSibling => SoaComb::GeneralSibling,
            _ => return None,
        };
        let compound = if pos == 0 {
            &selector.first
        } else {
            &selector.rest[pos - 1].1
        };
        match compile_soa_pred(compound, snap)? {
            Ok(pred) => steps.push(SoaChainStep { comb, pred }),
            Err(()) => return Some(Err(())),
        }
    }
    Some(Ok(steps))
}

#[cfg(feature = "full-dom")]
fn eval_soa_chain_at(
    snap: &super::super::tree::SoaSnapshot,
    d: usize,
    steps: &[SoaChainStep],
    pos: usize,
) -> bool {
    if pos >= steps.len() {
        return true;
    }
    let step = steps[pos];
    match step.comb {
        SoaComb::Child => {
            let p = snap.parent_idx()[d];
            p != nwsapi_has::simd::NO_PARENT
                && eval_soa_pred_at(snap, p as usize, step.pred)
                && eval_soa_chain_at(snap, p as usize, steps, pos + 1)
        }
        SoaComb::Descendant => {
            let parents = snap.parent_idx();
            let mut p = parents[d];
            while p != nwsapi_has::simd::NO_PARENT {
                let pu = p as usize;
                if eval_soa_pred_at(snap, pu, step.pred)
                    && eval_soa_chain_at(snap, pu, steps, pos + 1)
                {
                    return true;
                }
                p = parents[pu];
            }
            false
        }
        SoaComb::Adjacent => {
            let s = snap.prev_sib_idx()[d];
            s != nwsapi_has::simd::NO_PARENT
                && eval_soa_pred_at(snap, s as usize, step.pred)
                && eval_soa_chain_at(snap, s as usize, steps, pos + 1)
        }
        SoaComb::GeneralSibling => {
            let prevs = snap.prev_sib_idx();
            let mut s = prevs[d];
            while s != nwsapi_has::simd::NO_PARENT {
                let su = s as usize;
                if eval_soa_pred_at(snap, su, step.pred)
                    && eval_soa_chain_at(snap, su, steps, pos + 1)
                {
                    return true;
                }
                s = prevs[su];
            }
            false
        }
    }
}

#[cfg(feature = "full-dom")]
fn compile_soa_has_rels(
    rels: &[super::RelativeSelector],
    snap: &super::super::tree::SoaSnapshot,
) -> Option<smallvec::SmallVec<[SoaHasRel; 4]>> {
    let mut out = smallvec::SmallVec::with_capacity(rels.len());
    for rel in rels {
        if !rel.complex.rest.is_empty() {
            return None;
        }
        let comb = match rel.combinator {
            super::Combinator::Child => SoaComb::Child,
            super::Combinator::Descendant => SoaComb::Descendant,
            super::Combinator::Adjacent => SoaComb::Adjacent,
            super::Combinator::GeneralSibling => SoaComb::GeneralSibling,
            _ => return None,
        };
        if let Ok(pred) = compile_soa_pred(&rel.complex.first, snap)? {
            out.push(SoaHasRel { comb, pred });
        }
    }
    Some(out)
}

#[cfg(feature = "full-dom")]
fn eval_soa_has_any(snap: &super::super::tree::SoaSnapshot, d: usize, rels: &[SoaHasRel]) -> bool {
    let len = snap.len();
    let parents = snap.parent_idx();
    let sub_ends = snap.subtree_end();
    let tag_u8 = snap.tag_id_u8();
    let use_u8_tag = !snap.slab.has_tag_id_u32();
    let cls_lo = snap.class_bits();
    let d_u32 = d as u32;
    let d_end = sub_ends[d] as usize;
    for &rel in rels {
        let p = rel.pred;
        match rel.comb {
            SoaComb::Descendant => {
                let span = d_end.saturating_sub(d + 1);
                if span == 0 {
                    continue;
                }
                if use_u8_tag
                    && p.tag_id != 0
                    && p.tag_id < 255
                    && p.id_id == 0
                    && p.cls_lo == 0
                    && p.cls_hi == 0
                    && p.neg_lo == 0
                    && p.neg_hi == 0
                    && p.attr_presence == 0
                {
                    if memchr::memchr(p.tag_id as u8, &tag_u8[(d + 1)..d_end]).is_some() {
                        return true;
                    }
                    continue;
                }
                if p.tag_id == 0
                    && p.id_id == 0
                    && p.cls_lo != 0
                    && p.cls_hi == 0
                    && p.neg_lo == 0
                    && p.neg_hi == 0
                    && p.attr_presence == 0
                {
                    let want = p.cls_lo;
                    if cls_lo[(d + 1)..d_end].iter().any(|&c| (c & want) == want) {
                        return true;
                    }
                    continue;
                }
                if span > 32 {
                    let mut posting: Option<&[u32]> = None;
                    if p.id_id != 0 {
                        posting = Some(snap.id_posting(p.id_id));
                    } else {
                        if p.tag_id != 0 {
                            if let Some(tcsr) = snap.tag_postings.get() {
                                posting = Some(tcsr.slice(p.tag_id as usize));
                            }
                        }
                        if p.cls_lo != 0 {
                            if let Some(ccsr) = snap.class_postings.get() {
                                let s = ccsr.slice(p.cls_lo.trailing_zeros() as usize);
                                if posting.is_none_or(|cur| s.len() < cur.len()) {
                                    posting = Some(s);
                                }
                            }
                        }
                    }
                    if let Some(slice) = posting {
                        let lo = slice.partition_point(|&w| w <= d_u32);
                        for &w_u32 in &slice[lo..] {
                            let w = w_u32 as usize;
                            if w >= d_end {
                                break;
                            }
                            if eval_soa_pred_at(snap, w, p) {
                                return true;
                            }
                        }
                        continue;
                    }
                }
                for w in (d + 1)..d_end {
                    if eval_soa_pred_at(snap, w, p) {
                        return true;
                    }
                }
            }
            SoaComb::Child => {
                let mut w = d + 1;
                while w < d_end {
                    if parents[w] == d_u32 && eval_soa_pred_at(snap, w, p) {
                        return true;
                    }
                    w = (sub_ends[w] as usize).max(w + 1);
                }
            }
            SoaComb::Adjacent => {
                if d_end < len && parents[d_end] == parents[d] && eval_soa_pred_at(snap, d_end, p) {
                    return true;
                }
            }
            SoaComb::GeneralSibling => {
                let my_parent = parents[d];
                let mut s = d_end;
                while s < len && parents[s] == my_parent {
                    if eval_soa_pred_at(snap, s, p) {
                        return true;
                    }
                    s = (sub_ends[s] as usize).max(s + 1);
                }
            }
        }
    }
    false
}

pub(super) struct ExactDeps {
    pub(super) classes: Rc<[Box<str>]>,
    pub(super) ids: Rc<[Box<str>]>,
    pub(super) attrs: Rc<[Box<str>]>,
}

pub(crate) struct PreparedList {
    pub(super) id: u64,
    pub(super) source_bytes: usize,
    pub(super) selectors: Rc<[Complex]>,
    pub(super) exact_deps: Option<ExactDeps>,
    pub(super) positions: Option<Box<[Box<[PositionStep]>]>>,
    fast_plan: FastPlan,
    #[cfg(feature = "full-dom")]
    resolved_fast: std::cell::Cell<ResolvedFastPlan>,
    document_matches: std::cell::Cell<DocumentMatchState>,
    #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
    native: std::cell::RefCell<NativeState>,
}

#[derive(Clone)]
pub(super) struct PositionStep {
    pub(super) position: super::jquery::Position,
    pub(super) prefix: Complex,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum DocumentMatchState {
    #[default]
    Unseen,
    ColdOnce,
    Warm,
}

impl DocumentMatchState {
    fn advance(self) -> (Self, bool) {
        match self {
            Self::Unseen => (Self::ColdOnce, true),
            Self::ColdOnce | Self::Warm => (Self::Warm, false),
        }
    }
}

#[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
enum NativeState {
    Unsupported,
    Cold,
    Seen,
    Requested(std::rc::Weak<native::Slot>),
}

#[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
impl NativeState {
    fn mark_seen(&mut self) {
        if matches!(self, Self::Cold) {
            *self = Self::Seen;
        }
    }
}

impl PreparedList {
    #[inline]
    pub(super) const fn has_positions(&self) -> bool {
        self.positions.is_some()
    }

    pub(super) fn join(arms: &[Rc<Self>]) -> Self {
        let mut selectors = Vec::new();
        let mut positions = arms
            .iter()
            .any(|arm| arm.positions.is_some())
            .then(Vec::new);
        for arm in arms {
            selectors.extend(arm.selectors.iter().cloned());
            if let Some(positions) = &mut positions {
                if let Some(steps) = &arm.positions {
                    positions.extend(steps.iter().cloned());
                } else {
                    positions.resize_with(selectors.len(), Box::default);
                }
            }
        }
        Self::with_positions(
            selectors,
            positions.map(Vec::into_boxed_slice),
            arms.iter()
                .fold(0usize, |bytes, arm| bytes.saturating_add(arm.source_bytes)),
        )
    }

    pub(super) fn new(selectors: Vec<Complex>, source_bytes: usize) -> Self {
        Self::with_positions(selectors, None, source_bytes)
    }

    pub(super) fn with_jquery(mut selectors: Vec<Complex>, source_bytes: usize) -> Self {
        let positions: Box<[_]> = selectors
            .iter_mut()
            .map(|selector| {
                let position_pseudos: Vec<_> = selector
                    .rest
                    .last()
                    .map_or(&selector.first, |(_, compound)| compound)
                    .pseudos
                    .iter()
                    .enumerate()
                    .filter_map(|(index, pseudo)| match pseudo {
                        super::Pseudo::JqueryPosition(position) => Some((index, *position)),
                        _ => None,
                    })
                    .collect();
                let steps: Vec<_> = position_pseudos
                    .iter()
                    .map(|(index, position)| PositionStep {
                        position: *position,
                        prefix: prefix_before_position(selector, *index),
                    })
                    .collect();
                let subject = selector
                    .rest
                    .last_mut()
                    .map_or(&mut selector.first, |(_, c)| c);
                subject
                    .pseudos
                    .retain(|pseudo| !matches!(pseudo, super::Pseudo::JqueryPosition(_)));
                steps.into_boxed_slice()
            })
            .collect();
        let positions = positions
            .iter()
            .any(|branch| !branch.is_empty())
            .then_some(positions);
        Self::with_positions(selectors, positions, source_bytes)
    }

    fn with_positions(
        selectors: Vec<Complex>,
        positions: Option<Box<[Box<[PositionStep]>]>>,
        source_bytes: usize,
    ) -> Self {
        let exact_deps = super::precompute_exact_deps(&selectors);
        let fast_plan = classify_fast_plan(&selectors, positions.is_some());
        Self {
            id: NEXT_PREPARED_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            source_bytes,
            fast_plan,
            #[cfg(feature = "full-dom")]
            resolved_fast: std::cell::Cell::new(ResolvedFastPlan::unbound()),
            document_matches: std::cell::Cell::new(DocumentMatchState::default()),
            #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
            native: std::cell::RefCell::new(
                if positions.is_some()
                    || selectors.iter().any(contains_host_selector)
                    || selectors.iter().any(|selector| {
                        selector
                            .rest
                            .iter()
                            .any(|(comb, _)| matches!(comb, super::Combinator::Custom(..)))
                    })
                {
                    NativeState::Unsupported
                } else {
                    NativeState::Cold
                },
            ),
            exact_deps,
            selectors: selectors.into(),
            positions,
        }
    }

    #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
    pub(super) fn native_program_cached(&self) -> Option<Rc<native::Program>> {
        let mut state = self.native.borrow_mut();
        match &*state {
            NativeState::Unsupported => return None,
            NativeState::Requested(slot) => {
                if let Some(slot) = slot.upgrade() {
                    return slot.program();
                }
            }
            NativeState::Cold | NativeState::Seen => {}
        }
        let slot = native::lookup_cached(&self.selectors)?;
        *state = NativeState::Requested(Rc::downgrade(&slot));
        slot.program()
    }

    #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
    pub(super) fn native_program(&self) -> Option<Rc<native::Program>> {
        let mut state = self.native.borrow_mut();
        match &*state {
            NativeState::Unsupported => return None,
            NativeState::Cold => {
                *state = NativeState::Seen;
                return None;
            }
            NativeState::Seen => {}
            NativeState::Requested(slot) => {
                if let Some(slot) = slot.upgrade() {
                    return slot.program();
                }
            }
        }
        let slot = native::prepare(&self.selectors)?;
        *state = NativeState::Requested(Rc::downgrade(&slot));
        slot.program()
    }

    pub(super) fn begin_document_match(&self) -> bool {
        let first_match = self.document_matches.get() == DocumentMatchState::Unseen;
        self.document_matches.update(|s| s.advance().0);
        #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
        self.native.borrow_mut().mark_seen();
        first_match
    }
}

#[cfg(feature = "full-dom")]
impl PreparedList {
    pub(super) fn select_from(&self, tree: &Tree, root: Handle) -> Vec<Handle> {
        // Direct-mapped L1 exact-hit fast path for document queries (zero borrow_mut, zero hash).
        // Write-time invariants ensure entries exist only when `positions.is_none()`,
        // `bulk_has_planner.is_none()`, and `selector_config().ids_dupes` hold.
        if root == Handle::from_raw(0) {
            let cache = tree.query_candidates.borrow();
            if cache.version == tree.version {
                let slot = &cache.prepared_exact_fast
                    [(self.id as usize) & nwsapi_has::engine_constants::QCACHE_MASK];
                if slot.0 == self.id {
                    return slot.1.clone();
                }
            }
        }
        if self.positions.is_none() {
            if let Some(results) = tree.query_scoped_bulk_has(root, self) {
                return results;
            }
        }
        if self.selectors.is_empty() {
            return Vec::new();
        }
        if tree.node_type(root) == NodeType::Document && self.positions.is_none() {
            if tree.selector_config().ids_dupes {
                let (candidates, cold_results) = tree.collect_query_candidates(
                    super::CandidateKey::Prepared(self.id),
                    &self.selectors,
                    Some(self),
                );
                return cold_results.unwrap_or_else(|| {
                    candidates
                        .expect("candidates present when cold_results is None")
                        .select(tree, self)
                });
            }
            if !tree.selector_config().ids_dupes && self.selectors.len() == 1 {
                let selector = &self.selectors[0];
                let subject = selector
                    .rest
                    .last()
                    .map_or(&selector.first, |(_, compound)| compound);
                if subject.id_is_candidate {
                    if let Some(id) = subject.id.as_deref() {
                        let Some(node) = tree.get_element_by_id(id) else {
                            return Vec::new();
                        };
                        let live = LiveNavigator(tree);
                        return if matches_complex(&live, node, selector) {
                            vec![node]
                        } else {
                            Vec::new()
                        };
                    }
                }
            }
        }
        if self.positions.is_none() {
            if let Some(snap) = tree.soa_snapshot_if_hot() {
                let _ = &snap;
                #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
                if tree.node_type(root) != NodeType::Document {
                    if let Some(results) = self.native_program().and_then(|p| {
                        native::filter_batch_range_with_snap(
                            &p,
                            &self.selectors,
                            tree,
                            Some(root),
                            &snap,
                        )
                    }) {
                        return results;
                    }
                }
                let root_opt = (tree.node_type(root) != NodeType::Document).then_some(root);
                if let Some(results) = self.try_select_soa_simd_with_snap(tree, root_opt, &snap) {
                    return results;
                }
            }
        }
        let scope = (tree.node_type(root) == NodeType::Element).then_some(root);
        let mut result = Vec::new();
        self.visit_selected(tree, root, scope, None, |node| {
            result.push(node);
            false
        });
        result
    }

    /// SIMD-accelerated `SoA` candidate filter wired directly into `rtdom` queries
    /// (works on `AArch64` NEON, x86-64 AVX2/SSE2, and WASM `simd128` without
    /// requiring the Cranelift JIT).
    #[cfg(all(test, feature = "html-parser"))]
    pub(super) fn try_select_soa_simd(
        &self,
        tree: &Tree,
        root: Option<Handle>,
    ) -> Option<Vec<Handle>> {
        let snap = tree.soa_snapshot_if_hot()?;
        self.try_select_soa_simd_with_snap(tree, root, &snap)
    }

    #[cfg(feature = "full-dom")]
    pub(super) fn try_select_soa_simd_with_snap(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        snap: &Rc<super::super::tree::SoaSnapshot>,
    ) -> Option<Vec<Handle>> {
        let mut out = Vec::new();
        self.try_visit_soa_simd_with_snap(tree, root, snap, &mut CollectSink(&mut out))?;
        Some(out)
    }

    #[cfg(feature = "full-dom")]
    #[allow(clippy::option_option)]
    pub(super) fn try_find_first_soa_simd_with_snap(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        snap: &Rc<super::super::tree::SoaSnapshot>,
    ) -> Option<Option<Handle>> {
        let mut first = None;
        self.try_visit_soa_simd_with_snap(tree, root, snap, &mut FirstSink(&mut first))?;
        Some(first)
    }

    #[cfg(feature = "full-dom")]
    #[allow(clippy::too_many_lines)]
    fn try_visit_soa_simd_with_snap<S: SoaSink>(
        &self,
        tree: &Tree,
        root: Option<Handle>,
        snap: &Rc<super::super::tree::SoaSnapshot>,
        sink: &mut S,
    ) -> Option<()> {
        use nwsapi_has::simd::{
            attr_bloom_bits, bloom_hash_token, filter_soa_compact_into, filter_soa_into,
            has_compact_u8_simd, SoaColumns, SoaColumnsCompact, SoaFilterPredicate,
        };
        if self.positions.is_some()
            || self.selectors.len() != 1
            || tree.host_document == Some(super::HostDocumentKind::Xml)
            || tree.compat_mode() == "BackCompat"
        {
            return None;
        }
        let selector = &self.selectors[0];
        let subject = selector
            .rest
            .last()
            .map_or(&selector.first, |(_, compound)| compound);
        if subject.namespace != super::TypeNamespace::Default
            || (root.is_none() && !tree.selector_config().ids_dupes && subject.id_is_candidate)
        {
            return None;
        }
        let (start, end) = match root {
            Some(r) => snap.subtree_range(r)?,
            None => (0, snap.len()),
        };
        if start >= end {
            return Some(());
        }

        let mut pred = SoaFilterPredicate::default();
        let mut exact_tag = true;
        if let Some(tag) = subject.tag.as_deref().filter(|&t| t != "*") {
            if snap.has_non_html_elements {
                exact_tag = false;
            }
            if snap.tags.is_exact() {
                let lower = if tag.bytes().any(|b| b.is_ascii_uppercase()) {
                    std::borrow::Cow::Owned(tag.to_ascii_lowercase())
                } else {
                    std::borrow::Cow::Borrowed(tag)
                };
                if let Some(tid) = snap.tags.get(lower.as_ref()) {
                    pred.tag_id = tid;
                } else {
                    return Some(());
                }
            } else {
                exact_tag = false;
            }
        }

        let mut want_id_id = 0u32;
        let mut exact_id = true;
        if let Some(id_str) = subject.id.as_deref() {
            if snap.ids.is_exact() {
                if let Some(iid) = snap.ids.get(id_str) {
                    want_id_id = iid;
                } else {
                    return Some(());
                }
            } else {
                exact_id = false;
            }
        }

        let mut want_cls_lo64 = 0u64;
        let mut want_cls_hi64 = 0u64;
        let exact_classes = snap.classes.is_exact_128();
        if exact_classes {
            for cls in &subject.classes {
                if let Some((lo, hi)) = snap.classes.get_bit_128(cls) {
                    want_cls_lo64 |= lo;
                    want_cls_hi64 |= hi;
                } else {
                    return Some(());
                }
            }
        }
        pred.class_mask = want_cls_lo64 as u32;

        let mut neg_cls_lo64 = 0u64;
        let mut neg_cls_hi64 = 0u64;
        let mut all_pseudos_exact_not = true;
        let mut has_other_pseudo = false;
        let mut nth_child: Option<(i64, i64)> = None;
        let mut has_pseudo_list: smallvec::SmallVec<[&[super::RelativeSelector]; 2]> =
            smallvec::SmallVec::new();
        for pseudo in &subject.pseudos {
            if let Some(cls) = super::simple_not_class_name(pseudo) {
                if let Some((lo, hi)) = snap.classes.get_bit_128(cls) {
                    neg_cls_lo64 |= lo;
                    neg_cls_hi64 |= hi;
                }
            } else if root.is_none()
                && nth_child.is_none()
                && matches!(pseudo, super::Pseudo::NthChild(..))
            {
                if let super::Pseudo::NthChild(a, b) = *pseudo {
                    nth_child = Some((a, b));
                }
            } else if selector.rest.is_empty() {
                if let super::Pseudo::Has(rels) = pseudo {
                    has_pseudo_list.push(rels.as_slice());
                    all_pseudos_exact_not = false;
                } else {
                    all_pseudos_exact_not = false;
                    has_other_pseudo = true;
                }
            } else {
                all_pseudos_exact_not = false;
                has_other_pseudo = true;
            }
        }
        if !snap.classes.is_exact_128() {
            all_pseudos_exact_not = false;
        }
        // Only treat `:has(...)` as pure-SoA when all subject pseudos are `:not(.c)` or `:has(...)`.
        let pure_has_only =
            !has_pseudo_list.is_empty() && !has_other_pseudo && snap.classes.is_exact_128();

        let mut want_attr_bloom = 0u64;
        let mut want_attr_presence = 0u64;
        let mut exact_attrs = true;
        for a in &subject.attrs {
            if matches!(
                a.namespace,
                super::AttributeNamespace::Default | super::AttributeNamespace::Null
            ) && !matches!(
                &a.m,
                super::AttrMatch::Units(m)
                    if m.matches_missing_html(false) || m.matches_missing_html(true)
            ) {
                if !matches!(&a.m, super::AttrMatch::Present) {
                    exact_attrs = false;
                }
                if snap.has_non_html_elements {
                    exact_attrs = false;
                    want_attr_bloom |= attr_bloom_bits(&a.name);
                } else {
                    let lookup_name = a.html_name.as_deref().unwrap_or(&a.name);
                    match snap.attr_names.lookup(lookup_name) {
                        super::super::tree::AttrPresenceLookup::Bit(bit) => {
                            want_attr_presence |= bit;
                        }
                        super::super::tree::AttrPresenceLookup::Absent => {
                            return Some(());
                        }
                        super::super::tree::AttrPresenceLookup::Overflow => {
                            exact_attrs = false;
                            want_attr_bloom |= attr_bloom_bits(&a.name);
                        }
                    }
                }
            } else {
                exact_attrs = false;
            }
        }

        // Compute ancestor Bloom bits from any ancestor compound before a
        // Descendant or Child combinator (only when all combinators are standard).
        let mut anc_bloom = 0u64;
        let all_standard_combs = selector.rest.iter().all(|(c, _)| {
            matches!(
                c,
                super::Combinator::Descendant
                    | super::Combinator::Child
                    | super::Combinator::Adjacent
                    | super::Combinator::GeneralSibling
            )
        });
        if all_standard_combs {
            for pos in (0..selector.rest.len()).rev() {
                let (comb, _) = &selector.rest[pos];
                if !matches!(
                    comb,
                    super::Combinator::Descendant | super::Combinator::Child
                ) {
                    continue;
                }
                let compound = if pos == 0 {
                    &selector.first
                } else {
                    &selector.rest[pos - 1].1
                };
                if compound.namespace == super::TypeNamespace::Default {
                    if let Some(t) = compound.tag.as_deref().filter(|&t| t != "*") {
                        if t.bytes().any(|b| b.is_ascii_uppercase()) {
                            anc_bloom |= bloom_hash_token(b't', &t.to_ascii_lowercase());
                        } else {
                            anc_bloom |= bloom_hash_token(b't', t);
                        }
                    }
                    if let Some(id) = compound.id.as_deref().filter(|id| !id.is_empty()) {
                        anc_bloom |= bloom_hash_token(b'i', id);
                    }
                    for cls in &compound.classes {
                        anc_bloom |= bloom_hash_token(b'c', cls);
                    }
                }
            }
        }
        pred.bloom_lo = anc_bloom as u32;
        pred.bloom_hi = (anc_bloom >> 32) as u32;

        if pred == SoaFilterPredicate::default()
            && want_cls_lo64 == 0
            && want_cls_hi64 == 0
            && want_id_id == 0
            && want_attr_bloom == 0
            && want_attr_presence == 0
        {
            return None;
        }

        let cls_hi_full = snap.class_bits_hi();
        if want_cls_hi64 != 0 && cls_hi_full.is_empty() {
            return Some(());
        }

        // AOT CSR posting fast path: seed from the shortest posting across `#id`,
        // tag, and EVERY required class bit in both `lo` (`0..63`) and `hi` (`63..127`).
        let mut csr_seed: Option<&[u32]> = None;
        let mut seed_is_id = false;
        let mut seed_is_tag = false;
        let mut seed_cls_bit: Option<usize> = None;
        if want_id_id != 0 {
            csr_seed = Some(snap.id_posting(want_id_id));
            seed_is_id = true;
        } else {
            if pred.tag_id != 0 {
                csr_seed = Some(snap.tag_posting(pred.tag_id));
                seed_is_tag = true;
            }
            if want_cls_lo64 != 0 || want_cls_hi64 != 0 {
                let mut lo_bits = want_cls_lo64 & ((1u64 << 63) - 1);
                while lo_bits != 0 {
                    let bit = lo_bits.trailing_zeros() as usize;
                    lo_bits &= lo_bits - 1;
                    let s = snap.class_posting(bit);
                    if csr_seed.is_none_or(|cur| s.len() < cur.len()) {
                        csr_seed = Some(s);
                        seed_is_tag = false;
                        seed_cls_bit = Some(bit);
                    }
                }
                let mut hi_bits = want_cls_hi64;
                while hi_bits != 0 {
                    let bit = 63 + hi_bits.trailing_zeros() as usize;
                    hi_bits &= hi_bits - 1;
                    let s = snap.class_posting(bit);
                    if csr_seed.is_none_or(|cur| s.len() < cur.len()) {
                        csr_seed = Some(s);
                        seed_is_tag = false;
                        seed_cls_bit = Some(bit);
                    }
                }
            }
        }

        let need_hi_class_check = (want_cls_lo64 >> 32) != 0 || want_cls_hi64 != 0;
        let need_neg_class_check = neg_cls_lo64 != 0 || neg_cls_hi64 != 0;
        let is_exact_subject_only = selector.rest.is_empty()
            && exact_tag
            && exact_id
            && exact_classes
            && exact_attrs
            && (subject.pseudos.is_empty() || all_pseudos_exact_not);

        let handles = snap.handles();
        let id_ids = snap.id_id();
        let attr_pres = snap.attr_presence();
        let attr_bloom = snap.attr_bloom();
        let use_attr_bloom = want_attr_bloom != 0 && !attr_bloom.is_empty();
        let cls_lo = snap.class_bits();
        let cls_hi = cls_hi_full;
        let child_indices = nth_child.map(|_| snap.child_index());

        let soa_has_groups =
            if pure_has_only && exact_tag && exact_id && exact_classes && exact_attrs {
                has_pseudo_list
                    .iter()
                    .map(|rels| compile_soa_has_rels(rels, snap))
                    .collect::<Option<smallvec::SmallVec<[smallvec::SmallVec<[SoaHasRel; 4]>; 2]>>>(
                    )
            } else {
                None
            };

        let soa_chain = if !is_exact_subject_only
            && soa_has_groups.is_none()
            && !selector.rest.is_empty()
            && all_standard_combs
            && root.is_none()
            && exact_tag
            && exact_id
            && exact_classes
            && exact_attrs
            && (subject.pseudos.is_empty() || all_pseudos_exact_not)
        {
            compile_soa_chain(selector, snap)
        } else {
            None
        };

        if let Some(ref groups) = soa_has_groups {
            if !groups.iter().all(|rels| !rels.is_empty()) {
                return Some(());
            }
        }
        if let Some(Err(())) = soa_chain {
            return Some(());
        }

        let need_live = !is_exact_subject_only && soa_has_groups.is_none() && soa_chain.is_none();
        let _ancestor_memo = need_live.then(super::AncestorMemoScope::new);
        let live = LiveNavigator(tree);
        let scope = root.filter(|&r| tree.node_type(r) == NodeType::Element);
        let scoped = scope.map(|s| ScopedNavigator {
            live,
            scope: s,
            shadow_scope: None,
        });
        let nav: &dyn Navigator = scoped.as_ref().map_or(&live as &dyn Navigator, |s| s);

        let eval_candidate = |d: usize, sink: &mut S| -> bool {
            if want_id_id != 0 && id_ids[d] != want_id_id {
                return false;
            }
            if want_attr_presence != 0 && (attr_pres[d] & want_attr_presence) != want_attr_presence
            {
                return false;
            }
            if use_attr_bloom && (attr_bloom[d] & want_attr_bloom) != want_attr_bloom {
                return false;
            }
            if need_hi_class_check
                && ((cls_lo[d] & want_cls_lo64) != want_cls_lo64
                    || (want_cls_hi64 != 0 && (cls_hi[d] & want_cls_hi64) != want_cls_hi64))
            {
                return false;
            }
            if need_neg_class_check
                && ((cls_lo[d] & neg_cls_lo64) != 0
                    || (neg_cls_hi64 != 0 && !cls_hi.is_empty() && (cls_hi[d] & neg_cls_hi64) != 0))
            {
                return false;
            }
            if let (Some((a, b)), Some(ci)) = (nth_child, child_indices) {
                if !super::nth_match(a, b, i64::from(ci[d])) {
                    return false;
                }
            }
            if is_exact_subject_only {
                return sink.emit(Handle::from_raw(handles[d]));
            }
            if let Some(ref groups) = soa_has_groups {
                if groups.iter().all(|rels| eval_soa_has_any(snap, d, rels)) {
                    return sink.emit(Handle::from_raw(handles[d]));
                }
                return false;
            }
            if let Some(Ok(ref steps)) = soa_chain {
                if eval_soa_chain_at(snap, d, steps, 0) {
                    return sink.emit(Handle::from_raw(handles[d]));
                }
                return false;
            }
            let h = Handle::from_raw(handles[d]);
            if matches_complex(nav, h, selector) {
                return sink.emit(h);
            }
            false
        };

        // Monomorphic zero-overhead CSR loops for the common exact selector shapes:
        // eliminates per-element `&mut dyn FnMut` calls, redundant checks, and recursive walks.
        if let Some(raw_slice) = csr_seed {
            let is_unscoped = start == 0 && end == snap.len();
            let clipped = if is_unscoped {
                raw_slice
            } else {
                let lo = raw_slice.partition_point(|&d| (d as usize) < start);
                let hi = raw_slice[lo..].partition_point(|&d| (d as usize) < end) + lo;
                &raw_slice[lo..hi]
            };
            if clipped.is_empty() {
                return Some(());
            }
            let rem_tag = if seed_is_tag { 0 } else { pred.tag_id };
            let rem_id = if seed_is_id { 0 } else { want_id_id };
            let (rem_cls_lo, rem_cls_hi) = match seed_cls_bit {
                Some(bit) if bit < 63 => (want_cls_lo64 & !(1u64 << bit), want_cls_hi64),
                Some(bit) => (want_cls_lo64, want_cls_hi64 & !(1u64 << (bit - 63))),
                None => (want_cls_lo64, want_cls_hi64),
            };
            let no_extra_bloom = pred.bloom_lo == 0 && pred.bloom_hi == 0 && !use_attr_bloom;
            let no_rem_id_cls = rem_id == 0 && rem_cls_lo == 0 && rem_cls_hi == 0;

            // Fast path A: exact subject-only selectors (`#id`, `.class`, `tag.class`, `a[href]`, `p:not(.note)`, `tr:nth-child(odd)`).
            if is_exact_subject_only && no_extra_bloom && no_rem_id_cls {
                if rem_tag == 0
                    && want_attr_presence == 0
                    && !need_neg_class_check
                    && nth_child.is_none()
                {
                    sink.reserve(clipped.len());
                    if seed_is_tag && is_unscoped {
                        let _ = sink.emit_slice(
                            snap.tag_postings_csr().handles_slice(pred.tag_id as usize),
                        );
                        return Some(());
                    }
                    for &d_u32 in clipped {
                        if sink.emit(Handle::from_raw(handles[d_u32 as usize])) {
                            return Some(());
                        }
                    }
                    return Some(());
                }
                if rem_tag != 0
                    && rem_tag < 255
                    && !snap.slab.has_tag_id_u32()
                    && want_attr_presence == 0
                    && !need_neg_class_check
                    && nth_child.is_none()
                {
                    sink.reserve(clipped.len());
                    let want_u8 = rem_tag as u8;
                    let tags = snap.tag_id_u8();
                    for &d_u32 in clipped {
                        let d = d_u32 as usize;
                        if tags[d] == want_u8 && sink.emit(Handle::from_raw(handles[d])) {
                            return Some(());
                        }
                    }
                    return Some(());
                }
                if rem_tag == 0
                    && want_attr_presence != 0
                    && !need_neg_class_check
                    && nth_child.is_none()
                {
                    sink.reserve(clipped.len());
                    if seed_is_tag && is_unscoped {
                        snap.tag_postings_csr().visit_attr_handles(
                            pred.tag_id as usize,
                            want_attr_presence,
                            sink,
                            SoaSink::emit,
                            SoaSink::emit_slice,
                        );
                        return Some(());
                    }
                    for &d_u32 in clipped {
                        let d = d_u32 as usize;
                        if (attr_pres[d] & want_attr_presence) == want_attr_presence
                            && sink.emit(Handle::from_raw(handles[d]))
                        {
                            return Some(());
                        }
                    }
                    return Some(());
                }
                if rem_tag == 0
                    && want_attr_presence == 0
                    && neg_cls_lo64 != 0
                    && neg_cls_hi64 == 0
                    && nth_child.is_none()
                {
                    sink.reserve(clipped.len());
                    for &d_u32 in clipped {
                        let d = d_u32 as usize;
                        if (cls_lo[d] & neg_cls_lo64) == 0
                            && sink.emit(Handle::from_raw(handles[d]))
                        {
                            return Some(());
                        }
                    }
                    return Some(());
                }
                if rem_tag == 0 && want_attr_presence == 0 && !need_neg_class_check {
                    if let (Some((a, b)), Some(ci)) = (nth_child, child_indices) {
                        sink.reserve(clipped.len());
                        if a == 2 && b == 1 {
                            for &d_u32 in clipped {
                                let d = d_u32 as usize;
                                if (ci[d] & 1) != 0 && sink.emit(Handle::from_raw(handles[d])) {
                                    return Some(());
                                }
                            }
                        } else if a == 2 && b == 0 {
                            for &d_u32 in clipped {
                                let d = d_u32 as usize;
                                if (ci[d] & 1) == 0 && sink.emit(Handle::from_raw(handles[d])) {
                                    return Some(());
                                }
                            }
                        } else {
                            for &d_u32 in clipped {
                                let d = d_u32 as usize;
                                if super::nth_match(a, b, i64::from(ci[d]))
                                    && sink.emit(Handle::from_raw(handles[d]))
                                {
                                    return Some(());
                                }
                            }
                        }
                        return Some(());
                    }
                }
            }

            // Fast path B: 1-combinator tag-only chains (`div > p`, `div p`, `div + p`, `div ~ p`).
            if rem_tag == 0
                && no_rem_id_cls
                && want_attr_presence == 0
                && !use_attr_bloom
                && !need_neg_class_check
                && nth_child.is_none()
                && !snap.slab.has_tag_id_u32()
            {
                if let Some(Ok(ref steps)) = soa_chain {
                    if steps.len() == 1 {
                        let st = steps[0];
                        let p = st.pred;
                        if p.tag_id != 0
                            && p.tag_id < 255
                            && p.id_id == 0
                            && p.cls_lo == 0
                            && p.cls_hi == 0
                            && p.neg_lo == 0
                            && p.neg_hi == 0
                            && p.attr_presence == 0
                        {
                            let want_u8 = p.tag_id as u8;
                            let tags = snap.tag_id_u8();
                            let rel_idx = snap.tag_rel_index();
                            sink.reserve(clipped.len());
                            match st.comb {
                                SoaComb::Child => {
                                    let want_u16 = u16::from(want_u8);
                                    let ptids = &rel_idx.parent_tid;
                                    for &d_u32 in clipped {
                                        let d = d_u32 as usize;
                                        if ptids[d] == want_u16
                                            && sink.emit(Handle::from_raw(handles[d]))
                                        {
                                            return Some(());
                                        }
                                    }
                                    return Some(());
                                }
                                SoaComb::Adjacent => {
                                    let want_u16 = u16::from(want_u8);
                                    let stids = &rel_idx.prev_elem_tid;
                                    for &d_u32 in clipped {
                                        let d = d_u32 as usize;
                                        if stids[d] == want_u16
                                            && sink.emit(Handle::from_raw(handles[d]))
                                        {
                                            return Some(());
                                        }
                                    }
                                    return Some(());
                                }
                                SoaComb::Descendant => {
                                    let bit = 1u64 << (p.tag_id & 63);
                                    let abloom = &rel_idx.ancestor_tag_bloom;
                                    if p.tag_id < 64 && (rel_idx.overflow_bloom_mask & bit) == 0 {
                                        for &d_u32 in clipped {
                                            let d = d_u32 as usize;
                                            if (abloom[d] & bit) != 0
                                                && sink.emit(Handle::from_raw(handles[d]))
                                            {
                                                return Some(());
                                            }
                                        }
                                        return Some(());
                                    }
                                    let parents = snap.parent_idx();
                                    let mut last_par = u32::MAX - 1;
                                    let mut last_ok = false;
                                    for &d_u32 in clipped {
                                        let d = d_u32 as usize;
                                        if (abloom[d] & bit) == 0 {
                                            continue;
                                        }
                                        let par0 = parents[d];
                                        let ok = if par0 == last_par {
                                            last_ok
                                        } else {
                                            let mut par = par0;
                                            let mut found = false;
                                            while par != nwsapi_has::simd::NO_PARENT {
                                                let pu = par as usize;
                                                if tags[pu] == want_u8 {
                                                    found = true;
                                                    break;
                                                }
                                                par = parents[pu];
                                            }
                                            last_par = par0;
                                            last_ok = found;
                                            found
                                        };
                                        if ok && sink.emit(Handle::from_raw(handles[d])) {
                                            return Some(());
                                        }
                                    }
                                    return Some(());
                                }
                                SoaComb::GeneralSibling => {
                                    let bit = 1u64 << (p.tag_id & 63);
                                    let sbloom = &rel_idx.prev_sib_tag_bloom;
                                    if p.tag_id < 64 && (rel_idx.overflow_bloom_mask & bit) == 0 {
                                        for &d_u32 in clipped {
                                            let d = d_u32 as usize;
                                            if (sbloom[d] & bit) != 0
                                                && sink.emit(Handle::from_raw(handles[d]))
                                            {
                                                return Some(());
                                            }
                                        }
                                        return Some(());
                                    }
                                    let prevs = snap.prev_sib_idx();
                                    for &d_u32 in clipped {
                                        let d = d_u32 as usize;
                                        if (sbloom[d] & bit) == 0 {
                                            continue;
                                        }
                                        let mut s = prevs[d];
                                        let mut found = false;
                                        while s != nwsapi_has::simd::NO_PARENT {
                                            let su = s as usize;
                                            if tags[su] == want_u8 {
                                                found = true;
                                                break;
                                            }
                                            s = prevs[su];
                                        }
                                        if found && sink.emit(Handle::from_raw(handles[d])) {
                                            return Some(());
                                        }
                                    }
                                    return Some(());
                                }
                            }
                        }
                    }
                }
            }

            let blo = snap.ancestor_bloom_lo();
            let bhi = snap.ancestor_bloom_hi();
            for &dense in clipped {
                let d = dense as usize;
                if pred.tag_id != 0 && snap.tag_id_at(d) != pred.tag_id {
                    continue;
                }
                if pred.bloom_lo != 0 && (blo[d] & pred.bloom_lo) != pred.bloom_lo {
                    continue;
                }
                if pred.bloom_hi != 0 && (bhi[d] & pred.bloom_hi) != pred.bloom_hi {
                    continue;
                }
                if (cls_lo[d] & want_cls_lo64) != want_cls_lo64
                    || (want_cls_hi64 != 0 && (cls_hi[d] & want_cls_hi64) != want_cls_hi64)
                {
                    continue;
                }
                if eval_candidate(d, sink) {
                    return Some(());
                }
            }
            return Some(());
        }

        if pred == SoaFilterPredicate::default() {
            for d in start..end {
                if (cls_lo[d] & want_cls_lo64) != want_cls_lo64
                    || (want_cls_hi64 != 0 && (cls_hi[d] & want_cls_hi64) != want_cls_hi64)
                {
                    continue;
                }
                if eval_candidate(d, sink) {
                    return Some(());
                }
            }
            return Some(());
        }

        // Fused 64-node stack-block SIMD pass eliminating `SIMD_SCRATCH` heap roundtrip.
        let mut block = [0u32; 64];
        let use_compact =
            has_compact_u8_simd() && pred.tag_id != 0 && pred.tag_id < 255 && snap.tags.len() < 255;
        if use_compact {
            let compact_cols = SoaColumnsCompact {
                tag_id_u8: snap.tag_id_u8(),
                class_bits: snap.class_bits_lo32(),
                bloom_lo: snap.ancestor_bloom_lo(),
                bloom_hi: snap.ancestor_bloom_hi(),
            };
            let mut pos = start;
            while pos < end {
                let chunk_end = (pos + 64).min(end);
                let n = filter_soa_compact_into(&compact_cols, pos, chunk_end, pred, &mut block);
                for &dense in &block[..n] {
                    if eval_candidate(dense as usize, sink) {
                        return Some(());
                    }
                }
                pos = chunk_end;
            }
        } else {
            let cols = SoaColumns {
                tag_id: snap.tag_id(),
                class_bits: snap.class_bits_lo32(),
                bloom_lo: snap.ancestor_bloom_lo(),
                bloom_hi: snap.ancestor_bloom_hi(),
            };
            let mut pos = start;
            while pos < end {
                let chunk_end = (pos + 64).min(end);
                let n = filter_soa_into(&cols, pos, chunk_end, pred, &mut block);
                for &dense in &block[..n] {
                    if eval_candidate(dense as usize, sink) {
                        return Some(());
                    }
                }
                pos = chunk_end;
            }
        }
        Some(())
    }

    #[inline]
    fn resolve_fast_kind(
        &self,
        tree: &Tree,
        snap: &super::super::tree::SoaSnapshot,
    ) -> ResolvedFastKind {
        let snap_ptr = std::ptr::from_ref(snap) as usize;
        let cached = self.resolved_fast.get();
        if cached.tree_uid == tree.uid
            && cached.version == tree.version
            && cached.snap_ptr == snap_ptr
        {
            return cached.kind;
        }
        self.resolve_fast_kind_slow(tree, snap, snap_ptr)
    }

    #[cold]
    #[optimize(size)]
    fn resolve_fast_kind_slow(
        &self,
        tree: &Tree,
        snap: &super::super::tree::SoaSnapshot,
        snap_ptr: usize,
    ) -> ResolvedFastKind {
        let kind = if snap.has_non_html_elements {
            ResolvedFastKind::Fallback
        } else {
            match &self.fast_plan {
                FastPlan::General => ResolvedFastKind::Fallback,
                FastPlan::IdOnly(id) => {
                    if !snap.ids.is_exact() {
                        ResolvedFastKind::Fallback
                    } else if let Some(iid) = snap.ids.get(id) {
                        ResolvedFastKind::IdOnly(iid)
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
                FastPlan::ClassOnly(cls) => {
                    if !snap.classes.is_exact_128() {
                        ResolvedFastKind::Fallback
                    } else if let Some((lo, hi)) = snap.classes.get_bit_128(cls) {
                        if hi != 0 && snap.class_bits_hi().is_empty() {
                            ResolvedFastKind::Empty
                        } else {
                            let bit = if lo != 0 {
                                lo.trailing_zeros() as usize
                            } else {
                                63 + hi.trailing_zeros() as usize
                            };
                            ResolvedFastKind::ClassOnly { bit }
                        }
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
                FastPlan::TagOnly(tag) => {
                    if !snap.tags.is_exact() {
                        ResolvedFastKind::Fallback
                    } else if let Some(tid) = snap.tags.get(tag) {
                        ResolvedFastKind::TagOnly(tid)
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
                FastPlan::TagClass { tag, class } => {
                    if !snap.tags.is_exact() || !snap.classes.is_exact_128() {
                        ResolvedFastKind::Fallback
                    } else if let (Some(tid), Some((cls_lo, cls_hi))) =
                        (snap.tags.get(tag), snap.classes.get_bit_128(class))
                    {
                        if cls_hi != 0 && snap.class_bits_hi().is_empty() {
                            ResolvedFastKind::Empty
                        } else {
                            let cls_bit = if cls_lo != 0 {
                                cls_lo.trailing_zeros() as usize
                            } else {
                                63 + cls_hi.trailing_zeros() as usize
                            };
                            ResolvedFastKind::TagClass {
                                tid,
                                cls_bit,
                                cls_lo,
                                cls_hi,
                            }
                        }
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
                FastPlan::TagAttrPresent { tag, attr } => {
                    if !snap.tags.is_exact() {
                        ResolvedFastKind::Fallback
                    } else if let Some(tid) = snap.tags.get(tag) {
                        match snap.attr_names.lookup(attr) {
                            super::super::tree::AttrPresenceLookup::Bit(attr_bit) => {
                                ResolvedFastKind::TagAttrPresent { tid, attr_bit }
                            }
                            super::super::tree::AttrPresenceLookup::Absent => {
                                ResolvedFastKind::Empty
                            }
                            super::super::tree::AttrPresenceLookup::Overflow => {
                                ResolvedFastKind::Fallback
                            }
                        }
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
                FastPlan::TagNotClass { tag, neg_class } => {
                    if !snap.tags.is_exact() || !snap.classes.is_exact_128() {
                        ResolvedFastKind::Fallback
                    } else if let Some(tid) = snap.tags.get(tag) {
                        let (neg_lo, mut neg_hi) =
                            snap.classes.get_bit_128(neg_class).unwrap_or((0, 0));
                        if neg_hi != 0 && snap.class_bits_hi().is_empty() {
                            neg_hi = 0;
                        }
                        ResolvedFastKind::TagNotClass {
                            tid,
                            neg_lo,
                            neg_hi,
                        }
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
                FastPlan::TagNthChild { tag, a, b } => {
                    if !snap.tags.is_exact() {
                        ResolvedFastKind::Fallback
                    } else if let Some(tid) = snap.tags.get(tag) {
                        ResolvedFastKind::TagNthChild {
                            tid,
                            a: *a,
                            b: *b,
                        }
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
                FastPlan::TagCombTag {
                    anc_tag,
                    comb,
                    subj_tag,
                } => {
                    if !snap.tags.is_exact() {
                        ResolvedFastKind::Fallback
                    } else if let (Some(anc_tid), Some(subj_tid)) =
                        (snap.tags.get(anc_tag), snap.tags.get(subj_tag))
                    {
                        ResolvedFastKind::TagCombTag {
                            anc_tid,
                            comb: *comb,
                            subj_tid,
                        }
                    } else {
                        ResolvedFastKind::Empty
                    }
                }
            }
        };
        self.resolved_fast.set(ResolvedFastPlan {
            tree_uid: tree.uid,
            version: tree.version,
            snap_ptr,
            kind,
        });
        kind
    }

    #[inline]
    fn try_select_fast_plan(&self, tree: &Tree, root: Handle) -> Option<Vec<Handle>> {
        if matches!(self.fast_plan, FastPlan::General)
            || tree.node_type(root) != NodeType::Document
            || tree.host_document == Some(super::HostDocumentKind::Xml)
            || tree.compat_mode() == "BackCompat"
        {
            return None;
        }
        if matches!(self.fast_plan, FastPlan::IdOnly(_)) && !tree.selector_config().ids_dupes {
            return None;
        }
        tree.with_ready_soa_snapshot(|snap| {
            let kind = self.resolve_fast_kind(tree, snap);
            match kind {
                ResolvedFastKind::Unbound | ResolvedFastKind::Fallback => None,
                ResolvedFastKind::Empty => Some(Vec::new()),
                ResolvedFastKind::IdOnly(iid) => {
                    Some(snap.id_postings_csr().handles_slice(iid as usize).to_vec())
                }
                ResolvedFastKind::ClassOnly { bit } => {
                    Some(snap.class_postings_csr().handles_slice(bit).to_vec())
                }
                ResolvedFastKind::TagOnly(tid) => {
                    Some(snap.tag_postings_csr().handles_slice(tid as usize).to_vec())
                }
                ResolvedFastKind::TagClass {
                    tid,
                    cls_bit,
                    cls_lo,
                    cls_hi,
                } => {
                    let t_csr = snap.tag_postings_csr();
                    let t_slice = t_csr.slice(tid as usize);
                    let c_csr = snap.class_postings_csr();
                    let c_slice = c_csr.slice(cls_bit);
                    if c_slice.len() <= t_slice.len() {
                        let cls_handles = c_csr.handles_slice(cls_bit);
                        let n = c_slice.len().min(cls_handles.len());
                        let mut out: Vec<Handle> = Vec::with_capacity(n);
                        if tid < 255 && !snap.slab.has_tag_id_u32() {
                            let want_u8 = tid as u8;
                            let tags = snap.tag_id_u8();
                            if c_slice[..n]
                                .last()
                                .is_none_or(|&m| (m as usize) < tags.len())
                            {
                                // SAFETY: `c_slice` is sorted ascending in `0..snap.len()` and
                                // `tags.len() >= snap.len()` is verified via `last()`; `out` has
                                // capacity `n >= written`.
                                #[allow(unsafe_code)]
                                unsafe {
                                    let out_ptr = out.as_mut_ptr();
                                    let h_ptr = cls_handles.as_ptr();
                                    let t_ptr = tags.as_ptr();
                                    let mut w = 0usize;
                                    for (i, &d_u32) in c_slice[..n].iter().enumerate() {
                                        let m = usize::from(*t_ptr.add(d_u32 as usize) == want_u8);
                                        out_ptr.add(w).write(*h_ptr.add(i));
                                        w += m;
                                    }
                                    out.set_len(w);
                                }
                            } else {
                                for (&d_u32, &h) in c_slice.iter().zip(cls_handles.iter()) {
                                    if tags[d_u32 as usize] == want_u8 {
                                        out.push(h);
                                    }
                                }
                            }
                        } else {
                            for (&d_u32, &h) in c_slice.iter().zip(cls_handles.iter()) {
                                if snap.tag_id_at(d_u32 as usize) == tid {
                                    out.push(h);
                                }
                            }
                        }
                        Some(out)
                    } else {
                        let h_slice = t_csr.handles_slice(tid as usize);
                        let mut out = Vec::with_capacity(t_slice.len().min(c_slice.len()));
                        if cls_lo != 0 {
                            let col = snap.class_bits();
                            for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                if (col[d_u32 as usize] & cls_lo) != 0 {
                                    out.push(h);
                                }
                            }
                        } else {
                            let col = snap.class_bits_hi();
                            for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                if (col[d_u32 as usize] & cls_hi) != 0 {
                                    out.push(h);
                                }
                            }
                        }
                        Some(out)
                    }
                }
                ResolvedFastKind::TagAttrPresent { tid, attr_bit } => {
                    let t_csr = snap.tag_postings_csr();
                    let mut out = Vec::with_capacity(t_csr.handles_slice(tid as usize).len());
                    t_csr.visit_attr_handles(
                        tid as usize,
                        attr_bit,
                        &mut CollectSink(&mut out),
                        SoaSink::emit,
                        SoaSink::emit_slice,
                    );
                    Some(out)
                }
                ResolvedFastKind::TagNotClass {
                    tid,
                    neg_lo,
                    neg_hi,
                } => {
                    let t_csr = snap.tag_postings_csr();
                    let h_slice = t_csr.handles_slice(tid as usize);
                    if neg_lo == 0 && neg_hi == 0 {
                        return Some(h_slice.to_vec());
                    }
                    let t_slice = t_csr.slice(tid as usize);
                    let n = t_slice.len().min(h_slice.len());
                    let mut out: Vec<Handle> = Vec::with_capacity(n);
                    let (col, mask) = if neg_lo != 0 {
                        (snap.class_bits(), neg_lo)
                    } else {
                        (snap.class_bits_hi(), neg_hi)
                    };
                    if t_slice[..n]
                        .last()
                        .is_none_or(|&m| (m as usize) < col.len())
                    {
                        // SAFETY: `t_slice` is sorted ascending in `0..snap.len()` and
                        // `last() < col.len()`; `out` has capacity `n >= w`.
                        #[allow(unsafe_code)]
                        unsafe {
                            let out_ptr = out.as_mut_ptr();
                            let h_ptr = h_slice.as_ptr();
                            let c_ptr = col.as_ptr();
                            let mut w = 0usize;
                            for (i, &d_u32) in t_slice[..n].iter().enumerate() {
                                let m = usize::from((*c_ptr.add(d_u32 as usize) & mask) == 0);
                                out_ptr.add(w).write(*h_ptr.add(i));
                                w += m;
                            }
                            out.set_len(w);
                        }
                    } else {
                        for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                            if (col[d_u32 as usize] & mask) == 0 {
                                out.push(h);
                            }
                        }
                    }
                    Some(out)
                }
                ResolvedFastKind::TagNthChild { tid, a, b } => {
                    let t_csr = snap.tag_postings_csr();
                    let t_slice = t_csr.slice(tid as usize);
                    let h_slice = t_csr.handles_slice(tid as usize);
                    let n = t_slice.len().min(h_slice.len());
                    let ci = snap.child_index();
                    let mut out: Vec<Handle> = Vec::with_capacity(n);
                    if a == 2 && b == 1 {
                        if t_slice[..n]
                            .last()
                            .is_none_or(|&m| (m as usize) < ci.len())
                        {
                            // SAFETY: `t_slice` is sorted ascending and `last() < ci.len()`;
                            // `out` has capacity `n >= w`.
                            #[allow(unsafe_code)]
                            unsafe {
                                let out_ptr = out.as_mut_ptr();
                                let h_ptr = h_slice.as_ptr();
                                let ci_ptr = ci.as_ptr();
                                let mut w = 0usize;
                                for (i, &d_u32) in t_slice[..n].iter().enumerate() {
                                    let m = (*ci_ptr.add(d_u32 as usize) & 1) as usize;
                                    out_ptr.add(w).write(*h_ptr.add(i));
                                    w += m;
                                }
                                out.set_len(w);
                            }
                        } else {
                            for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                if (ci[d_u32 as usize] & 1) != 0 {
                                    out.push(h);
                                }
                            }
                        }
                    } else if a == 2 && b == 0 {
                        for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                            if (ci[d_u32 as usize] & 1) == 0 {
                                out.push(h);
                            }
                        }
                    } else {
                        for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                            if super::nth_match(a, b, i64::from(ci[d_u32 as usize])) {
                                out.push(h);
                            }
                        }
                    }
                    Some(out)
                }
                ResolvedFastKind::TagCombTag {
                    anc_tid,
                    comb,
                    subj_tid,
                } => {
                    let t_csr = snap.tag_postings_csr();
                    let t_slice = t_csr.slice(subj_tid as usize);
                    let h_slice = t_csr.handles_slice(subj_tid as usize);
                    let n = t_slice.len().min(h_slice.len());
                    if n == 0 {
                        return Some(Vec::new());
                    }
                    let rel_idx = snap.tag_rel_index();
                    let mut out: Vec<Handle> = Vec::with_capacity(n);
                    let esc = u32::from(nwsapi_has::engine_constants::TAG_U16_ESCAPE);
                    match comb {
                        FastComb::Child => {
                            if anc_tid < esc {
                                let want = anc_tid as u16;
                                let ptids = &rel_idx.parent_tid;
                                if (t_slice[n - 1] as usize) < ptids.len() {
                                    // SAFETY: `t_slice` is sorted ascending and `t_slice[n - 1] < ptids.len()`;
                                    // `out` has capacity `n >= w`.
                                    #[allow(unsafe_code)]
                                    unsafe {
                                        let out_ptr = out.as_mut_ptr();
                                        let h_ptr = h_slice.as_ptr();
                                        let p_ptr = ptids.as_ptr();
                                        let mut w = 0usize;
                                        for (i, &d_u32) in t_slice[..n].iter().enumerate() {
                                            let m = usize::from(*p_ptr.add(d_u32 as usize) == want);
                                            out_ptr.add(w).write(*h_ptr.add(i));
                                            w += m;
                                        }
                                        out.set_len(w);
                                    }
                                } else {
                                    for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                        if ptids[d_u32 as usize] == want {
                                            out.push(h);
                                        }
                                    }
                                }
                            } else {
                                let parents = snap.parent_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let p = parents[d_u32 as usize];
                                    if p != nwsapi_has::simd::NO_PARENT
                                        && snap.tag_id_at(p as usize) == anc_tid
                                    {
                                        out.push(h);
                                    }
                                }
                            }
                        }
                        FastComb::Adjacent => {
                            if anc_tid < esc {
                                let want = anc_tid as u16;
                                let stids = &rel_idx.prev_elem_tid;
                                if (t_slice[n - 1] as usize) < stids.len() {
                                    // SAFETY: `t_slice` is sorted ascending and `t_slice[n - 1] < stids.len()`;
                                    // `out` has capacity `n >= w`.
                                    #[allow(unsafe_code)]
                                    unsafe {
                                        let out_ptr = out.as_mut_ptr();
                                        let h_ptr = h_slice.as_ptr();
                                        let s_ptr = stids.as_ptr();
                                        let mut w = 0usize;
                                        for (i, &d_u32) in t_slice[..n].iter().enumerate() {
                                            let m = usize::from(*s_ptr.add(d_u32 as usize) == want);
                                            out_ptr.add(w).write(*h_ptr.add(i));
                                            w += m;
                                        }
                                        out.set_len(w);
                                    }
                                } else {
                                    for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                        if stids[d_u32 as usize] == want {
                                            out.push(h);
                                        }
                                    }
                                }
                            } else {
                                let prevs = snap.prev_sib_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let s = prevs[d_u32 as usize];
                                    if s != nwsapi_has::simd::NO_PARENT
                                        && snap.tag_id_at(s as usize) == anc_tid
                                    {
                                        out.push(h);
                                    }
                                }
                            }
                        }
                        FastComb::Descendant => {
                            let bit = 1u64 << (anc_tid & 63);
                            let abloom = &rel_idx.ancestor_tag_bloom;
                            if anc_tid < 64 && (rel_idx.overflow_bloom_mask & bit) == 0 {
                                if (t_slice[n - 1] as usize) < abloom.len() {
                                    // SAFETY: `t_slice` is sorted ascending and `t_slice[n - 1] < abloom.len()`;
                                    // `out` has capacity `n >= w`.
                                    #[allow(unsafe_code)]
                                    unsafe {
                                        let out_ptr = out.as_mut_ptr();
                                        let h_ptr = h_slice.as_ptr();
                                        let a_ptr = abloom.as_ptr();
                                        let mut w = 0usize;
                                        for (i, &d_u32) in t_slice[..n].iter().enumerate() {
                                            let m = usize::from((*a_ptr.add(d_u32 as usize) & bit) != 0);
                                            out_ptr.add(w).write(*h_ptr.add(i));
                                            w += m;
                                        }
                                        out.set_len(w);
                                    }
                                } else {
                                    for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                        if (abloom[d_u32 as usize] & bit) != 0 {
                                            out.push(h);
                                        }
                                    }
                                }
                            } else {
                                let parents = snap.parent_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let d = d_u32 as usize;
                                    if (abloom[d] & bit) == 0 {
                                        continue;
                                    }
                                    let mut p = parents[d];
                                    while p != nwsapi_has::simd::NO_PARENT {
                                        let pu = p as usize;
                                        if snap.tag_id_at(pu) == anc_tid {
                                            out.push(h);
                                            break;
                                        }
                                        p = parents[pu];
                                    }
                                }
                            }
                        }
                        FastComb::GeneralSibling => {
                            let bit = 1u64 << (anc_tid & 63);
                            let sbloom = &rel_idx.prev_sib_tag_bloom;
                            if anc_tid < 64 && (rel_idx.overflow_bloom_mask & bit) == 0 {
                                if (t_slice[n - 1] as usize) < sbloom.len() {
                                    // SAFETY: `t_slice` is sorted ascending and `t_slice[n - 1] < sbloom.len()`;
                                    // `out` has capacity `n >= w`.
                                    #[allow(unsafe_code)]
                                    unsafe {
                                        let out_ptr = out.as_mut_ptr();
                                        let h_ptr = h_slice.as_ptr();
                                        let s_ptr = sbloom.as_ptr();
                                        let mut w = 0usize;
                                        for (i, &d_u32) in t_slice[..n].iter().enumerate() {
                                            let m = usize::from((*s_ptr.add(d_u32 as usize) & bit) != 0);
                                            out_ptr.add(w).write(*h_ptr.add(i));
                                            w += m;
                                        }
                                        out.set_len(w);
                                    }
                                } else {
                                    for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                        if (sbloom[d_u32 as usize] & bit) != 0 {
                                            out.push(h);
                                        }
                                    }
                                }
                            } else {
                                let prevs = snap.prev_sib_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let d = d_u32 as usize;
                                    if (sbloom[d] & bit) == 0 {
                                        continue;
                                    }
                                    let mut s = prevs[d];
                                    while s != nwsapi_has::simd::NO_PARENT {
                                        let su = s as usize;
                                        if snap.tag_id_at(su) == anc_tid {
                                            out.push(h);
                                            break;
                                        }
                                        s = prevs[su];
                                    }
                                }
                            }
                        }
                    }
                    Some(out)
                }
            }
        })
        .flatten()
    }

    #[inline]
    #[allow(clippy::option_option)]
    fn try_first_fast_plan(&self, tree: &Tree, root: Handle) -> Option<Option<Handle>> {
        if matches!(self.fast_plan, FastPlan::General)
            || tree.node_type(root) != NodeType::Document
            || tree.host_document == Some(super::HostDocumentKind::Xml)
            || tree.compat_mode() == "BackCompat"
        {
            return None;
        }
        tree.with_ready_soa_snapshot(|snap| {
            let kind = self.resolve_fast_kind(tree, snap);
            match kind {
                ResolvedFastKind::Unbound | ResolvedFastKind::Fallback => None,
                ResolvedFastKind::Empty => Some(None),
                ResolvedFastKind::IdOnly(iid) => Some(
                    snap.id_postings_csr()
                        .handles_slice(iid as usize)
                        .first()
                        .copied(),
                ),
                ResolvedFastKind::ClassOnly { bit } => Some(
                    snap.class_postings_csr()
                        .handles_slice(bit)
                        .first()
                        .copied(),
                ),
                ResolvedFastKind::TagOnly(tid) => Some(
                    snap.tag_postings_csr()
                        .handles_slice(tid as usize)
                        .first()
                        .copied(),
                ),
                ResolvedFastKind::TagClass {
                    tid,
                    cls_bit,
                    cls_lo,
                    cls_hi,
                } => {
                    let t_csr = snap.tag_postings_csr();
                    let t_slice = t_csr.slice(tid as usize);
                    let c_csr = snap.class_postings_csr();
                    let c_slice = c_csr.slice(cls_bit);
                    if c_slice.len() <= t_slice.len() {
                        let cls_handles = c_csr.handles_slice(cls_bit);
                        if tid < 255 && !snap.slab.has_tag_id_u32() {
                            let want_u8 = tid as u8;
                            let tags = snap.tag_id_u8();
                            for (&d_u32, &h) in c_slice.iter().zip(cls_handles.iter()) {
                                if tags[d_u32 as usize] == want_u8 {
                                    return Some(Some(h));
                                }
                            }
                        } else {
                            for (&d_u32, &h) in c_slice.iter().zip(cls_handles.iter()) {
                                if snap.tag_id_at(d_u32 as usize) == tid {
                                    return Some(Some(h));
                                }
                            }
                        }
                    } else {
                        let h_slice = t_csr.handles_slice(tid as usize);
                        if cls_lo != 0 {
                            let col = snap.class_bits();
                            for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                if (col[d_u32 as usize] & cls_lo) != 0 {
                                    return Some(Some(h));
                                }
                            }
                        } else {
                            let col = snap.class_bits_hi();
                            for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                if (col[d_u32 as usize] & cls_hi) != 0 {
                                    return Some(Some(h));
                                }
                            }
                        }
                    }
                    Some(None)
                }
                ResolvedFastKind::TagAttrPresent { tid, attr_bit } => {
                    let t_csr = snap.tag_postings_csr();
                    let h_slice = t_csr.handles_slice(tid as usize);
                    if (t_csr.common_attr_mask(tid as usize) & attr_bit) == attr_bit {
                        return Some(h_slice.first().copied());
                    }
                    let ab_slice = t_csr.abits_slice(tid as usize);
                    for (&ab, &h) in ab_slice.iter().zip(h_slice.iter()) {
                        if (ab & attr_bit) != 0 {
                            return Some(Some(h));
                        }
                    }
                    Some(None)
                }
                ResolvedFastKind::TagNotClass {
                    tid,
                    neg_lo,
                    neg_hi,
                } => {
                    let t_csr = snap.tag_postings_csr();
                    let h_slice = t_csr.handles_slice(tid as usize);
                    if neg_lo == 0 && neg_hi == 0 {
                        return Some(h_slice.first().copied());
                    }
                    let t_slice = t_csr.slice(tid as usize);
                    if neg_lo != 0 {
                        let col = snap.class_bits();
                        for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                            if (col[d_u32 as usize] & neg_lo) == 0 {
                                return Some(Some(h));
                            }
                        }
                    } else {
                        let col = snap.class_bits_hi();
                        for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                            if (col[d_u32 as usize] & neg_hi) == 0 {
                                return Some(Some(h));
                            }
                        }
                    }
                    Some(None)
                }
                ResolvedFastKind::TagNthChild { tid, a, b } => {
                    let t_csr = snap.tag_postings_csr();
                    let t_slice = t_csr.slice(tid as usize);
                    let h_slice = t_csr.handles_slice(tid as usize);
                    let ci = snap.child_index();
                    for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                        let matched = if a == 2 && b == 1 {
                            (ci[d_u32 as usize] & 1) != 0
                        } else if a == 2 && b == 0 {
                            (ci[d_u32 as usize] & 1) == 0
                        } else {
                            super::nth_match(a, b, i64::from(ci[d_u32 as usize]))
                        };
                        if matched {
                            return Some(Some(h));
                        }
                    }
                    Some(None)
                }
                ResolvedFastKind::TagCombTag {
                    anc_tid,
                    comb,
                    subj_tid,
                } => {
                    let t_csr = snap.tag_postings_csr();
                    let t_slice = t_csr.slice(subj_tid as usize);
                    let h_slice = t_csr.handles_slice(subj_tid as usize);
                    if t_slice.is_empty() {
                        return Some(None);
                    }
                    let rel_idx = snap.tag_rel_index();
                    let esc = u32::from(nwsapi_has::engine_constants::TAG_U16_ESCAPE);
                    match comb {
                        FastComb::Child => {
                            if anc_tid < esc {
                                let want = anc_tid as u16;
                                let ptids = &rel_idx.parent_tid;
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    if ptids[d_u32 as usize] == want {
                                        return Some(Some(h));
                                    }
                                }
                            } else {
                                let parents = snap.parent_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let p = parents[d_u32 as usize];
                                    if p != nwsapi_has::simd::NO_PARENT
                                        && snap.tag_id_at(p as usize) == anc_tid
                                    {
                                        return Some(Some(h));
                                    }
                                }
                            }
                        }
                        FastComb::Adjacent => {
                            if anc_tid < esc {
                                let want = anc_tid as u16;
                                let stids = &rel_idx.prev_elem_tid;
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    if stids[d_u32 as usize] == want {
                                        return Some(Some(h));
                                    }
                                }
                            } else {
                                let prevs = snap.prev_sib_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let s = prevs[d_u32 as usize];
                                    if s != nwsapi_has::simd::NO_PARENT
                                        && snap.tag_id_at(s as usize) == anc_tid
                                    {
                                        return Some(Some(h));
                                    }
                                }
                            }
                        }
                        FastComb::Descendant => {
                            let bit = 1u64 << (anc_tid & 63);
                            let abloom = &rel_idx.ancestor_tag_bloom;
                            if anc_tid < 64 && (rel_idx.overflow_bloom_mask & bit) == 0 {
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    if (abloom[d_u32 as usize] & bit) != 0 {
                                        return Some(Some(h));
                                    }
                                }
                            } else {
                                let parents = snap.parent_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let d = d_u32 as usize;
                                    if (abloom[d] & bit) == 0 {
                                        continue;
                                    }
                                    let mut p = parents[d];
                                    while p != nwsapi_has::simd::NO_PARENT {
                                        let pu = p as usize;
                                        if snap.tag_id_at(pu) == anc_tid {
                                            return Some(Some(h));
                                        }
                                        p = parents[pu];
                                    }
                                }
                            }
                        }
                        FastComb::GeneralSibling => {
                            let bit = 1u64 << (anc_tid & 63);
                            let sbloom = &rel_idx.prev_sib_tag_bloom;
                            if anc_tid < 64 && (rel_idx.overflow_bloom_mask & bit) == 0 {
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    if (sbloom[d_u32 as usize] & bit) != 0 {
                                        return Some(Some(h));
                                    }
                                }
                            } else {
                                let prevs = snap.prev_sib_idx();
                                for (&d_u32, &h) in t_slice.iter().zip(h_slice.iter()) {
                                    let d = d_u32 as usize;
                                    if (sbloom[d] & bit) == 0 {
                                        continue;
                                    }
                                    let mut s = prevs[d];
                                    while s != nwsapi_has::simd::NO_PARENT {
                                        let su = s as usize;
                                        if snap.tag_id_at(su) == anc_tid {
                                            return Some(Some(h));
                                        }
                                        s = prevs[su];
                                    }
                                }
                            }
                        }
                    }
                    Some(None)
                }
            }
        })
        .flatten()
    }

    pub(super) fn select_uncached_from(&self, tree: &Tree, root: Handle) -> Vec<Handle> {
        if let Some(results) = self.try_select_fast_plan(tree, root) {
            return results;
        }
        if self.selectors.is_empty() {
            return Vec::new();
        }
        if self.positions.is_none() {
            if let Some(snap) = tree.soa_snapshot_if_hot() {
                let root_opt = (tree.node_type(root) != NodeType::Document).then_some(root);
                if let Some(results) = self.try_select_soa_simd_with_snap(tree, root_opt, &snap) {
                    return results;
                }
            }
        }
        let scope = (tree.node_type(root) == NodeType::Element).then_some(root);
        let mut result = Vec::new();
        self.visit_selected(tree, root, scope, None, |node| {
            result.push(node);
            false
        });
        result
    }

    pub(super) fn first_uncached_from(
        &self,
        tree: &Tree,
        root: Handle,
        scope: Option<Handle>,
    ) -> Option<Handle> {
        if scope.is_none() {
            if let Some(found) = self.try_first_fast_plan(tree, root) {
                return found;
            }
        }
        if self.selectors.is_empty() {
            return None;
        }
        self.compute_first_from(tree, root, scope)
    }

    pub(super) fn select_in_shadow(&self, tree: &Tree, root: Handle) -> Vec<Handle> {
        let mut result = Vec::new();
        self.visit_selected(tree, root, Some(root), Some(root), |node| {
            result.push(node);
            false
        });
        result
    }

    pub(super) fn closest_from(&self, tree: &Tree, node: Handle) -> Option<Handle> {
        let matches = self.evaluator(tree, Some(node));
        let mut current = Some(node);
        while let Some(element) = current.filter(|&h| tree.node_type(h) == NodeType::Element) {
            if matches(element) {
                return Some(element);
            }
            current = tree.parent(element);
        }
        None
    }

    fn pure_id(&self) -> Option<&str> {
        if self.positions.is_some() || self.selectors.len() != 1 {
            return None;
        }
        let selector = &self.selectors[0];
        if !selector.rest.is_empty() || !selector.first.id_is_candidate {
            return None;
        }
        let c = &selector.first;
        if c.tag.is_some()
            || !c.classes.is_empty()
            || !c.attrs.is_empty()
            || !c.pseudos.is_empty()
            || !matches!(c.namespace, super::TypeNamespace::Default)
        {
            return None;
        }
        c.id.as_deref()
    }

    pub(super) fn first_from(
        &self,
        tree: &Tree,
        root: Handle,
        scope: Option<Handle>,
    ) -> Option<Handle> {
        if self.selectors.is_empty() {
            return None;
        }
        let standard_scope = self.positions.is_none()
            && scope == (tree.node_type(root) == NodeType::Element).then_some(root);
        if standard_scope {
            if tree.last_first_ver.get() == tree.version
                && tree.last_first_key.get() == self.id
                && tree.last_first_root.get() == root
            {
                return tree.last_first_val.get();
            }
            let slot = (self.id as usize) & nwsapi_has::engine_constants::QCACHE_MASK;
            {
                let cache = tree.qcache.borrow();
                if cache.version == tree.version {
                    let entry = cache.first_fast[slot];
                    if entry.0 == self.id && entry.1 == root {
                        tree.last_first_ver.set(tree.version);
                        tree.last_first_key.set(self.id);
                        tree.last_first_root.set(root);
                        tree.last_first_val.set(entry.2);
                        return entry.2;
                    }
                }
            }
            let mut cache = tree.qcache.borrow_mut();
            cache.sync(tree.version);
            if let Some(&hit) = cache.first_prepared.get(&(self.id, root)) {
                cache.first_fast[slot] = (self.id, root, hit);
                tree.last_first_ver.set(tree.version);
                tree.last_first_key.set(self.id);
                tree.last_first_root.set(root);
                tree.last_first_val.set(hit);
                return hit;
            }
        }
        let computed = if tree.node_type(root) == NodeType::Document {
            if let Some(id) = self.pure_id() {
                tree.find_element_by_id_uncached(id)
            } else {
                self.compute_first_from(tree, root, scope)
            }
        } else {
            self.compute_first_from(tree, root, scope)
        };
        if standard_scope {
            let mut cache = tree.qcache.borrow_mut();
            cache.first_fast[(self.id as usize) & nwsapi_has::engine_constants::QCACHE_MASK] =
                (self.id, root, computed);
            super::bounded_insert(&mut cache.first_prepared, (self.id, root), computed);
            tree.last_first_ver.set(tree.version);
            tree.last_first_key.set(self.id);
            tree.last_first_root.set(root);
            tree.last_first_val.set(computed);
        }
        computed
    }

    fn compute_first_from(
        &self,
        tree: &Tree,
        root: Handle,
        scope: Option<Handle>,
    ) -> Option<Handle> {
        if scope.is_none() {
            if let Some(found) = self.try_first_fast_plan(tree, root) {
                return found;
            }
        }
        let standard_scope = self.positions.is_none()
            && scope == (tree.node_type(root) == NodeType::Element).then_some(root);
        if standard_scope {
            let is_doc = tree.node_type(root) == NodeType::Document;
            if let Some(snap) = tree.soa_snapshot_if_hot() {
                let batch_root = (!is_doc).then_some(root);
                #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
                {
                    if let Some(found) = self.native_program().and_then(|p| {
                        native::find_first_batch_with_snap(
                            &p,
                            &self.selectors,
                            tree,
                            batch_root,
                            &snap,
                        )
                    }) {
                        return found;
                    }
                }
                if let Some(found) = self.try_find_first_soa_simd_with_snap(tree, batch_root, &snap)
                {
                    return found;
                }
            } else if is_doc && scope.is_none() && self.selectors.len() == 1 {
                if let Some(found) = super::try_find_first_cold_soa_buf(tree, &self.selectors[0]) {
                    return found;
                }
            }
        }
        let mut first = None;
        self.visit_selected(tree, root, scope, None, |node| {
            first = Some(node);
            true
        });
        first
    }

    pub(super) fn first_in_shadow(&self, tree: &Tree, root: Handle) -> Option<Handle> {
        let mut first = None;
        self.visit_selected(tree, root, Some(root), Some(root), |node| {
            first = Some(node);
            true
        });
        first
    }

    pub(super) fn visit_selected(
        &self,
        tree: &Tree,
        root: Handle,
        scope: Option<Handle>,
        shadow_scope: Option<Handle>,
        mut stop: impl FnMut(Handle) -> bool,
    ) {
        let _ancestor_memo = super::AncestorMemoScope::new();
        let document_id_seed =
            tree.node_type(root) == NodeType::Document && !tree.selector_config().ids_dupes;
        let Some(positions) = &self.positions else {
            if document_id_seed {
                let live = LiveNavigator(tree);
                let scoped = scope.map(|scope| ScopedNavigator {
                    live,
                    scope,
                    shadow_scope,
                });
                let nav: &dyn Navigator =
                    scoped.as_ref().map_or(&live as &dyn Navigator, |nav| nav);
                tree.some_descendant(root, |node| {
                    let selected = self.selectors.iter().any(|selector| {
                        document_id_seed_matches(tree, node, selector)
                            && matches_complex(nav, node, selector)
                    });
                    selected && stop(node)
                });
                return;
            }
            let matches = self.evaluator(tree, scope);
            tree.some_descendant(root, |node| matches(node) && stop(node));
            return;
        };
        let live = LiveNavigator(tree);
        let scoped = scope.map(|scope| ScopedNavigator {
            live,
            scope,
            shadow_scope,
        });
        let nav: &dyn Navigator = scoped.as_ref().map_or(&live as &dyn Navigator, |nav| nav);
        let mut counts = vec![0; positions.len()];
        tree.some_descendant(root, |node| {
            let mut selected = false;
            for ((selector, filters), count) in
                self.selectors.iter().zip(positions.iter()).zip(&mut counts)
            {
                if !document_id_seed || document_id_seed_matches(tree, node, selector) {
                    let mut branch_matches = true;
                    for filter in filters {
                        if !matches_complex(nav, node, &filter.prefix) {
                            branch_matches = false;
                            break;
                        }
                        let accepts_filter = filter.position.matches(*count);
                        *count += 1;
                        if !accepts_filter {
                            branch_matches = false;
                            break;
                        }
                    }
                    selected |= branch_matches && matches_complex(nav, node, selector);
                }
            }
            selected && stop(node)
        });
    }

    pub(super) fn matches_arm(&self, nav: &dyn Navigator, node: Handle, index: usize) -> bool {
        let mut count = 0;
        let positions_match = self.positions.as_ref().is_none_or(|positions| {
            positions[index].iter().all(|step| {
                if !matches_complex(nav, node, &step.prefix) {
                    return false;
                }
                let matches = step.position.matches(count);
                count += 1;
                matches
            })
        });
        positions_match && matches_complex(nav, node, &self.selectors[index])
    }

    pub(super) fn filter_document(
        &self,
        tree: &Tree,
        candidates: impl Iterator<Item = Handle>,
    ) -> Vec<Handle> {
        let _ancestor_memo = super::AncestorMemoScope::new();
        let nav = LiveNavigator(tree);
        if let [selector] = &*self.selectors {
            return candidates
                .filter(|&h| matches_complex(&nav, h, selector))
                .collect();
        }
        candidates
            .filter(|&h| {
                self.selectors
                    .iter()
                    .any(|selector| matches_complex(&nav, h, selector))
            })
            .collect()
    }

    pub(super) fn matches(&self, tree: &Tree, node: Handle, scope: Option<Handle>) -> bool {
        self.evaluator(tree, scope)(node)
    }

    pub(super) fn evaluator<'a>(
        &'a self,
        tree: &'a Tree,
        scope: Option<Handle>,
    ) -> impl Fn(Handle) -> bool + 'a {
        #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
        let program = self.native_program();
        move |node| {
            let live = LiveNavigator(tree);
            let scoped;
            let nav: &dyn Navigator = if let Some(scope) = scope {
                scoped = ScopedNavigator {
                    live,
                    scope,
                    shadow_scope: None,
                };
                &scoped
            } else {
                &live
            };
            #[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
            if let Some(program) = &program {
                return native::matches(program, &self.selectors, nav, node);
            }
            if self.positions.is_some() {
                return (0..self.selectors.len()).any(|index| self.matches_arm(nav, node, index));
            }
            self.selectors
                .iter()
                .any(|selector| matches_complex(nav, node, selector))
        }
    }
}

fn prefix_before_position(selector: &Complex, position_pseudo: usize) -> Complex {
    let original = selector
        .rest
        .last()
        .map_or(&selector.first, |(_, compound)| compound);
    let mut prefix = super::Compound {
        tag: original.tag.clone(),
        namespace: original.namespace,
        ..super::Compound::default()
    };
    for part in &original.order {
        match part {
            super::CompoundPart::Pseudo(index) if *index == position_pseudo => break,
            super::CompoundPart::Pseudo(_) if position_pseudo >= original.pseudos.len() => {
                // The position is represented by a synthetic pseudo appended after parsing.
            }
            super::CompoundPart::Id(id) => {
                prefix.id = Some(id.clone());
                prefix.order.push(super::CompoundPart::Id(id.clone()));
            }
            super::CompoundPart::Class(index) => {
                prefix.classes.push(original.classes[*index].clone());
                prefix
                    .order
                    .push(super::CompoundPart::Class(prefix.classes.len() - 1));
            }
            super::CompoundPart::Attribute(index) => {
                prefix.attrs.push(original.attrs[*index].clone());
                prefix
                    .order
                    .push(super::CompoundPart::Attribute(prefix.attrs.len() - 1));
            }
            super::CompoundPart::Pseudo(index) => {
                let pseudo = &original.pseudos[*index];
                if !matches!(pseudo, super::Pseudo::JqueryPosition(_)) {
                    prefix.pseudos.push(pseudo.clone());
                    prefix
                        .order
                        .push(super::CompoundPart::Pseudo(prefix.pseudos.len() - 1));
                }
            }
        }
    }
    let mut result = selector.clone();
    if let Some((_, subject)) = result.rest.last_mut() {
        *subject = prefix;
    } else {
        result.first = prefix;
    }
    result
}

#[cfg(feature = "full-dom")]
fn document_id_seed_matches(tree: &Tree, node: Handle, selector: &Complex) -> bool {
    let subject = selector
        .rest
        .last()
        .map_or(&selector.first, |(_, compound)| compound);
    subject
        .id_is_candidate
        .then_some(subject.id.as_deref())
        .flatten()
        .is_none_or(|id| tree.get_element_by_id(id) == Some(node))
}

#[cfg(all(feature = "jit", any(target_arch = "aarch64", target_arch = "x86_64")))]
fn contains_host_selector(selector: &Complex) -> bool {
    std::iter::once(&selector.first)
        .chain(selector.rest.iter().map(|(_, compound)| compound))
        .flat_map(|compound| compound.pseudos.iter())
        .any(|pseudo| match pseudo {
            super::Pseudo::Host { .. } => true,
            super::Pseudo::Is(list)
            | super::Pseudo::Matches(list)
            | super::Pseudo::Where(list)
            | super::Pseudo::Not(list)
            | super::Pseudo::WebkitAny(list) => list.iter().any(contains_host_selector),
            super::Pseudo::Has(list) => list
                .iter()
                .any(|relative| contains_host_selector(&relative.complex)),
            super::Pseudo::NthChildOf(_, _, list) | super::Pseudo::NthLastChildOf(_, _, list) => {
                list.iter().any(contains_host_selector)
            }
            _ => false,
        })
}

#[cfg(all(
    test,
    feature = "jit",
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
mod tests {
    use super::*;
    use crate::rtdom::query::parse_selector_list_str;

    fn wait_for_native(prepared: &PreparedList) -> Rc<native::Program> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if let Some(program) = prepared.native_program() {
                return program;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "compiler did not publish"
            );
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }

    #[test]
    fn native_chain_calls_the_bound_extension_on_live_nodes() {
        use crate::{SelectorArity, SelectorExtensions};

        let mut extensions = SelectorExtensions::default();
        assert!(
            extensions.register_selector("marked", SelectorArity::Flag, |tree, node, _| {
                tree.has_attribute(node, "data-mark")
            })
        );
        let predicate = extensions.compile("main > :marked").unwrap();
        let mut tree = Tree::parse("<main><p id=a data-mark></p><p id=b></p></main>");
        let a = tree.get_element_by_id("a").unwrap();
        let b = tree.get_element_by_id("b").unwrap();

        assert_eq!(predicate.select(&tree, None), [a]);
        let _program = wait_for_native(&predicate.0);
        assert_eq!(predicate.select(&tree, None), [a]);

        tree.remove_attribute(a, "data-mark");
        tree.set_attribute(b, "data-mark", "");
        assert_eq!(predicate.select(&tree, None), [b]);
    }

    #[test]
    fn native_selector_lists_match_the_interpreter() {
        let tree = Tree::parse(
            "<main class=a><div class=b><div class=b><span class=c id=deep data-x=y></span></div></div>
             <i class=before></i>text<b class=next></b><b class=next></b></main><aside class=outside></aside>",
        );
        let cases = [
            ".a",
            ".a > .b",
            ".b > .c",
            "main.a > .b .c[data-x=y]",
            "span[data-x=y]",
            "main > span[data-x=y]",
            ":not(.outside)",
            ".c:not(.missing)",
            ".before + .next",
            ".before ~ .next",
            ".absent, .a:has(> .b), .outside",
            "main > .absent, .a .c",
            ".missing > .next",
        ];
        let candidates = tree.query_selector_all("*");
        let nav = LiveNavigator(&tree);
        for source in cases {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            assert!(
                prepared.native_program().is_none(),
                "{source} compiled on first use"
            );
            let _program = wait_for_native(&prepared);
            for &node in candidates.iter() {
                let original = prepared
                    .selectors
                    .iter()
                    .any(|selector| matches_complex(&nav, node, selector));
                assert_eq!(
                    prepared.matches(&tree, node, None),
                    original,
                    "{source} on {node:?}"
                );
            }
        }
        let first = PreparedList::new(parse_selector_list_str(".a > .b .c"), ".a > .b .c".len());
        let same_shape =
            PreparedList::new(parse_selector_list_str(".x > .y .z"), ".x > .y .z".len());
        assert!(Rc::ptr_eq(
            &wait_for_native(&first),
            &wait_for_native(&same_shape)
        ));
    }

    #[test]
    fn native_batch_filter_matches_interpreter_and_invalidates_soa_snapshot() {
        let mut tree = Tree::parse(
            "<!doctype html><section class=featured><div class=card><a class=link id=hit1></a></div>\
             <div class=card><span class=other></span></div><template><div class=card><a class=link id=tpl></a></div></template></section>\
             <div class=card><a class=link id=outside></a></div>",
        );
        let cases = [
            "a.link",
            ".card > a.link",
            "section.featured .card > a.link",
            "section > div > a",
            "section.featured [id=hit1]",
        ];
        for source in cases {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let expected = prepared.select_from(&tree, tree.root());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Batch(_)), "{source}");
            let via_batch = native::filter_batch(&program, &prepared.selectors, &tree)
                .or_else(|| native::filter_batch(&program, &prepared.selectors, &tree))
                .unwrap();
            assert_eq!(via_batch, expected, "{source}");
        }

        // Mutation invalidates SoaSnapshot and updates batch results; non-scalar UTF-16 class passes bloom fallback.
        let hit1 = tree.get_element_by_id("hit1").unwrap();
        let outside = tree.get_element_by_id("outside").unwrap();
        let prepared = PreparedList::new(
            parse_selector_list_str("section.featured .card > a.link"),
            "section.featured .card > a.link".len(),
        );
        assert_eq!(prepared.select_from(&tree, tree.root()), vec![hit1]);
        let _program = wait_for_native(&prepared);
        let snap1 = tree.soa_snapshot();
        assert!(Rc::ptr_eq(&snap1, &tree.soa_snapshot()));
        let snap_ptr = Rc::as_ptr(&snap1);
        drop(snap1);

        // Unrelated attribute patches attr_bloom in place (requires sole ownership in qcache).
        tree.set_attribute(outside, "data-unrelated", "1");
        assert_eq!(prepared.select_from(&tree, tree.root()), vec![hit1]);
        let snap2 = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap2), snap_ptr);

        // Class and id attribute mutations patch SoaSnapshot in place (requires sole ownership in qcache).
        let card = tree.parent(hit1).unwrap();
        drop(snap2);
        tree.set_attribute(card, "class", "other");
        let snap_after_class_miss = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap_after_class_miss), snap_ptr);
        drop(snap_after_class_miss);
        assert_eq!(
            prepared.select_from(&tree, tree.root()),
            Vec::<Handle>::new()
        );

        tree.remove_attribute(card, "class");
        assert_eq!(
            prepared.select_from(&tree, tree.root()),
            Vec::<Handle>::new()
        );
        tree.set_attribute(card, "class", "card extra");
        let snap_after_class_hit = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap_after_class_hit), snap_ptr);
        drop(snap_after_class_hit);
        assert_eq!(prepared.select_from(&tree, tree.root()), vec![hit1]);

        let id_prepared = PreparedList::new(
            parse_selector_list_str("section.featured a#hit1"),
            "section.featured a#hit1".len(),
        );
        let _ = id_prepared.native_program();
        let id_program = wait_for_native(&id_prepared);
        assert!(matches!(&*id_program, native::Program::Batch(_)));
        assert_eq!(id_prepared.select_from(&tree, tree.root()), vec![hit1]);

        tree.set_attribute(hit1, "id", "moved");
        let snap_after_id_set = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap_after_id_set), snap_ptr);
        drop(snap_after_id_set);
        assert_eq!(
            id_prepared.select_from(&tree, tree.root()),
            Vec::<Handle>::new()
        );

        tree.remove_attribute(hit1, "id");
        let snap_after_id_remove = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap_after_id_remove), snap_ptr);
        drop(snap_after_id_remove);
        assert_eq!(
            id_prepared.select_from(&tree, tree.root()),
            Vec::<Handle>::new()
        );

        tree.set_attribute(hit1, "id", "hit1");
        let snap_after_id_restore = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap_after_id_restore), snap_ptr);
        assert_eq!(id_prepared.select_from(&tree, tree.root()), vec![hit1]);

        // Non-scalar UTF-16 class attribute on outside link invalidates via set_attribute_units.
        tree.set_attribute_units(
            outside,
            &"class".encode_utf16().collect::<Vec<_>>(),
            &[
                u16::from(b'l'),
                u16::from(b'i'),
                u16::from(b'n'),
                u16::from(b'k'),
                0xD800,
            ],
        );
        let snap_after_units = tree.soa_snapshot();
        assert!(!Rc::ptr_eq(&snap_after_id_restore, &snap_after_units));
        assert_eq!(prepared.select_from(&tree, tree.root()), vec![hit1]);

        // Structural mutations (append_child / remove_child) invalidate SoaSnapshot.
        let new_link = tree.create_element("a");
        tree.set_attribute(new_link, "class", "link");
        tree.append_child(card, new_link);
        let snap_after_append = tree.soa_snapshot();
        assert!(!Rc::ptr_eq(&snap_after_units, &snap_after_append));
        assert_eq!(
            prepared.select_from(&tree, tree.root()),
            vec![hit1, new_link]
        );

        tree.remove_child(card, new_link);
        let snap_after_remove = tree.soa_snapshot();
        assert!(!Rc::ptr_eq(&snap_after_append, &snap_after_remove));
        assert_eq!(prepared.select_from(&tree, tree.root()), vec![hit1]);

        tree.append_child(card, new_link);
        let utf16_hit = tree.create_element("a");
        tree.set_attribute_units(
            utf16_hit,
            &"class".encode_utf16().collect::<Vec<_>>(),
            &[
                u16::from(b'l'),
                u16::from(b'i'),
                u16::from(b'n'),
                u16::from(b'k'),
                u16::from(b' '),
                0xD800,
            ],
        );
        tree.append_child(card, utf16_hit);
        assert_eq!(
            prepared.select_from(&tree, tree.root()),
            vec![hit1, new_link, utf16_hit]
        );
        assert_eq!(
            &*tree.query_selector_all("section.featured .card > a.link"),
            &[hit1, new_link, utf16_hit]
        );
    }

    #[test]
    fn native_batch_skips_quirks_and_xml_documents() {
        let prepared = PreparedList::new(parse_selector_list_str("div.CARD"), "div.CARD".len());
        let _ = prepared.native_program();
        let program = wait_for_native(&prepared);
        assert!(matches!(&*program, native::Program::Batch(_)));

        let quirks = Tree::parse("<div class=card id=q></div>");
        assert_eq!(quirks.compat_mode(), "BackCompat");
        assert!(native::filter_batch(&program, &prepared.selectors, &quirks).is_none());
        assert_eq!(
            prepared.select_from(&quirks, quirks.root()),
            vec![quirks.get_element_by_id("q").unwrap()]
        );

        let mut xml = Tree::parse("<!doctype html><div class=CARD id=x></div>");
        xml.host_document = Some(super::super::HostDocumentKind::Xml);
        assert!(native::filter_batch(&program, &prepared.selectors, &xml).is_none());
        assert_eq!(
            prepared.select_from(&xml, xml.root()),
            vec![xml.get_element_by_id("x").unwrap()]
        );
    }

    #[test]
    fn native_batch_filter_matches_interpreter_for_id_and_nth_selectors() {
        let tree = Tree::parse(
            "<!doctype html>\
             <main id=main-root>\
               <div id=target class=box></div>\
               <span id=Target></span>\
               <div id=other></div>\
               <section class=solo><!-- only element --><div><p id=only>alone</p></div></section>\
               <ul class=list>\
                 text-before\
                 <li id=i1 class='item odd'>1</li>\
                 <!-- comment -->\
                 <li id=i2 class=item>2</li>\
                 <li id=i3 class='item odd'>3</li>\
                 <li id=i4 class=item>4</li>\
                 <li id=i5 class='item odd'>5</li>\
                 <li id=i6 class=item>6</li>\
               </ul>\
               <template><ul><li id=tpl-li>ignored</li></ul></template>\
             </main>",
        );

        let batch_cases = [
            "#target",
            "div#target",
            "#missing",
            "div#other",
            "span#target",
            "div#Target",
            "li:nth-child(2n+1)",
            "li:nth-child(3n+1)",
            "li:nth-child(-n+2)",
            "li:nth-last-child(2n)",
            ":first-child",
            ":last-child",
            ":only-child",
            "ul > li:nth-child(2n+1)",
            ".list li:nth-child(odd)",
            "li.odd:nth-child(2n+1)",
            "li#i3:nth-child(3n)",
            "li:nth-child(100000000000n+1)",
        ];

        for source in batch_cases {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let expected = prepared.select_from(&tree, tree.root());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Batch(_)), "{source}");
            let via_batch = native::filter_batch(&program, &prepared.selectors, &tree)
                .or_else(|| native::filter_batch(&program, &prepared.selectors, &tree))
                .unwrap();
            assert_eq!(via_batch, expected, "{source}");
        }

        // Out-of-range bare :nth-child has no BatchStep predicate, falls back to Chain,
        // and matches nothing just like the interpreter.
        let oor_source = ":nth-child(100000000000n+1)";
        let oor = PreparedList::new(parse_selector_list_str(oor_source), oor_source.len());
        let _ = oor.native_program();
        let oor_program = wait_for_native(&oor);
        assert!(matches!(&*oor_program, native::Program::Chain(_)));
        assert!(native::filter_batch(&oor_program, &oor.selectors, &tree).is_none());
        assert_eq!(oor.select_from(&tree, tree.root()), Vec::<Handle>::new());

        // Also confirm `li:nth-child(100000000000n+1)` returned empty.
        let li_oor_source = "li:nth-child(100000000000n+1)";
        let li_oor = PreparedList::new(parse_selector_list_str(li_oor_source), li_oor_source.len());
        assert_eq!(li_oor.select_from(&tree, tree.root()), Vec::<Handle>::new());
    }

    #[test]
    fn native_class_source_fallbacks_and_non_element_matching() {
        let tree = Tree::parse(
            "<!doctype html>\
             <div class=a><span class=b></span><span class=c></span></div>\
             <div class=other><i class=before></i>text<b class=next></b></div>\
             <aside class=outside></aside>",
        );
        let nav = LiveNavigator(&tree);
        let text_node = tree
            .next_sibling(tree.query_selector(".before").unwrap())
            .unwrap();
        assert_eq!(tree.node_type(text_node), NodeType::Text);

        let class_program_cases = [":not(.outside)", ":not(.a) > :not(.b)"];
        for source in class_program_cases {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Batch(_)), "{source}");
            for node in std::iter::once(tree.root())
                .chain(std::iter::once(text_node))
                .chain(tree.query_selector_all("*").iter().copied())
            {
                let expected = prepared
                    .selectors
                    .iter()
                    .any(|selector| matches_complex(&nav, node, selector));
                assert_eq!(
                    native::matches(&program, &prepared.selectors, &nav, node),
                    expected,
                    "{source} on {node:?}"
                );
            }
        }

        let fallback_cases = [
            ".a:not(.b)",
            ".a.b + .next",
            ".c:not(.missing) + .next",
            ":not(.a, .b)",
            ":not(.a > .b)",
            ":not(div)",
            ":not(div.a)",
            "*",
        ];
        for source in fallback_cases {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            if matches!(
                source,
                ".a:not(.b)" | ".a.b + .next" | ".c:not(.missing) + .next"
            ) {
                assert!(matches!(&*program, native::Program::Batch(_)), "{source}");
            } else {
                assert!(matches!(&*program, native::Program::Chain(_)), "{source}");
            }
            for node in
                std::iter::once(tree.root()).chain(tree.query_selector_all("*").iter().copied())
            {
                let expected = prepared
                    .selectors
                    .iter()
                    .any(|selector| matches_complex(&nav, node, selector));
                assert_eq!(
                    native::matches(&program, &prepared.selectors, &nav, node),
                    expected,
                    "{source} on {node:?}"
                );
            }
        }

        let column_selectors = parse_selector_list_str("col || td");
        assert!(native::prepare(&column_selectors).is_none());
    }

    #[test]
    fn native_namespace_selectors_bypass_batch_and_match_interpreter() {
        let tree = Tree::parse("<!doctype html><div><span></span></div>");
        let nav = LiveNavigator(&tree);
        for source in ["|div", "div > |span"] {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Chain(_)), "{source}");
            for &node in tree.query_selector_all("*").iter() {
                let expected = prepared
                    .selectors
                    .iter()
                    .any(|selector| matches_complex(&nav, node, selector));
                assert_eq!(
                    native::matches(&program, &prepared.selectors, &nav, node),
                    expected,
                    "{source} on {node:?}"
                );
            }
        }
    }

    #[test]
    fn native_batch_edge_cases_and_non_scalar_fallbacks() {
        let mut tree = Tree::parse(
            "<!doctype html>\
             <ul>\
               <div id=target class=box></div>\
               <div id=other></div>\
               <li id=i3 class=odd></li>\
             </ul>",
        );

        let utf16_id = tree.create_element("div");
        tree.set_attribute_units(
            utf16_id,
            &"id".encode_utf16().collect::<Vec<_>>(),
            &[u16::from(b'u'), 0xD800],
        );
        let root_el = tree.query_selector("ul").unwrap();
        tree.append_child(root_el, utf16_id);
        let snap_id = tree.soa_snapshot();
        assert!(!snap_id.ids.is_exact());
        assert!(snap_id.tags.is_exact());

        let id_sel = PreparedList::new(parse_selector_list_str("#u"), "#u".len());
        let _ = id_sel.native_program();
        let id_prog = wait_for_native(&id_sel);
        assert!(native::filter_batch(&id_prog, &id_sel.selectors, &tree).is_none());

        let box_sel = PreparedList::new(parse_selector_list_str(".box"), ".box".len());
        let _ = box_sel.native_program();
        let box_prog = wait_for_native(&box_sel);
        assert_eq!(
            native::filter_batch(&box_prog, &box_sel.selectors, &tree),
            Some(vec![tree.get_element_by_id("target").unwrap()])
        );

        let utf16_tag = tree.create_element_ns_units(
            &[u16::from(b'x'), 0xD800],
            crate::rtdom::tree::Namespace::Svg,
        );
        tree.append_child(root_el, utf16_tag);
        let snap_tag = tree.soa_snapshot();
        assert!(!snap_tag.tags.is_exact());

        let div_sel = PreparedList::new(parse_selector_list_str("div"), "div".len());
        let _ = div_sel.native_program();
        let div_prog = wait_for_native(&div_sel);
        assert!(native::filter_batch(&div_prog, &div_sel.selectors, &tree).is_none());

        // Exercises `.odd:nth-child(odd)` / `#i3:nth-child(3n)` on a clean tree.
        let clean = Tree::parse(
            "<!doctype html>\
             <ul>\
               <div id=target class=box></div>\
               <div id=other></div>\
               <li id=i3 class=odd></li>\
             </ul>",
        );
        let _ = clean.soa_snapshot();
        for source in [".odd:nth-child(odd)", "#i3:nth-child(3n)"] {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let expected = prepared.select_from(&clean, clean.root());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            let via_batch = native::filter_batch(&program, &prepared.selectors, &clean)
                .or_else(|| native::filter_batch(&program, &prepared.selectors, &clean))
                .unwrap();
            assert_eq!(via_batch, expected, "{source}");
        }

        // Exercises defensive arm/step/namespace bounds in `batch_context`.
        let single_batch = PreparedList::new(parse_selector_list_str("div"), "div".len());
        let _ = single_batch.native_program();
        let batch_program = wait_for_native(&single_batch);
        let nine_arms = parse_selector_list_str("a, b, c, d, e, f, g, h, i");
        assert!(native::filter_batch(&batch_program, &nine_arms, &clean).is_none());
        let too_many_steps = parse_selector_list_str(
            "a b c d e f g h i j k, a b c d e f g h i j k, a b c d e f g h i j k",
        );
        assert!(native::filter_batch(&batch_program, &too_many_steps, &clean).is_none());
        let ns_sel = parse_selector_list_str("|div");
        assert!(native::filter_batch(&batch_program, &ns_sel, &clean).is_none());
    }

    #[test]
    fn native_code_cache_evicts_when_full_and_handles_disconnected_slot() {
        let disconnected = native::Slot::disconnected_for_test();
        assert!(disconnected.program().is_none());
        assert!(disconnected.program().is_none());

        let tree = Tree::parse("<!doctype html><div id=cache_evict_64></div>");
        let hit = tree.get_element_by_id("cache_evict_64").unwrap();
        for i in 0..=64 {
            let source = format!("#cache_evict_{i}");
            let prepared = PreparedList::new(parse_selector_list_str(&source), source.len());
            let _ = prepared.native_program();
            let _program = wait_for_native(&prepared);
            if i == 64 {
                assert_eq!(prepared.select_from(&tree, tree.root()), vec![hit]);
            }
        }
    }

    #[test]
    fn native_batch_filter_range_element_rooted_and_scope() {
        let mut tree = Tree::parse(
            "<!doctype html>\
             <section id=s1 class=featured>\
               <div id=d1 class=card><a id=a1 class=link></a><div><a id=a2 class=link></a></div></div>\
               <div id=d2 class=card><a id=a3 class=link></a></div>\
             </section>\
             <section id=s2 class=other>\
               <div id=d3 class=card><a id=a4 class=link></a></div>\
             </section>",
        );
        let s1 = tree.get_element_by_id("s1").unwrap();
        let d1 = tree.get_element_by_id("d1").unwrap();
        let a1 = tree.get_element_by_id("a1").unwrap();
        let a2 = tree.get_element_by_id("a2").unwrap();
        let a3 = tree.get_element_by_id("a3").unwrap();
        let _snap = tree.soa_snapshot();

        let scope_child = PreparedList::new(
            parse_selector_list_str(":scope > div > a.link"),
            ":scope > div > a.link".len(),
        );
        let _ = scope_child.native_program();
        let scope_prog = wait_for_native(&scope_child);
        assert!(matches!(&*scope_prog, native::Program::Batch(_)));
        assert_eq!(
            native::filter_batch_range(&scope_prog, &scope_child.selectors, &tree, Some(s1)),
            Some(vec![a1, a3])
        );
        assert_eq!(scope_child.select_from(&tree, s1), vec![a1, a3]);
        assert_eq!(scope_child.select_from(&tree, d1), vec![a2]);

        // Ancestor combinators reaching above `root` still match.
        let ancestor_sel = PreparedList::new(
            parse_selector_list_str("section.featured .card > a.link"),
            "section.featured .card > a.link".len(),
        );
        let _ = ancestor_sel.native_program();
        let ancestor_prog = wait_for_native(&ancestor_sel);
        assert_eq!(
            native::filter_batch_range(&ancestor_prog, &ancestor_sel.selectors, &tree, Some(d1)),
            Some(vec![a1])
        );
        assert_eq!(ancestor_sel.select_from(&tree, d1), vec![a1]);

        // Disconnected element and Fragment roots are absent from SoaSnapshot and fall back cleanly.
        let detached = tree.create_element("div");
        let detached_child = tree.create_element("a");
        tree.set_attribute(detached_child, "class", "link");
        tree.append_child(detached, detached_child);
        let link_sel = PreparedList::new(parse_selector_list_str("a.link"), "a.link".len());
        let _ = link_sel.native_program();
        let link_prog = wait_for_native(&link_sel);
        assert!(
            native::filter_batch_range(&link_prog, &link_sel.selectors, &tree, Some(detached))
                .is_none()
        );
        assert_eq!(link_sel.select_from(&tree, detached), vec![detached_child]);

        let frag = tree.create_document_fragment();
        let frag_child = tree.create_element("a");
        tree.set_attribute(frag_child, "class", "link");
        tree.append_child(frag, frag_child);
        assert!(
            native::filter_batch_range(&link_prog, &link_sel.selectors, &tree, Some(frag))
                .is_none()
        );
        assert_eq!(link_sel.select_from(&tree, frag), vec![frag_child]);
    }

    #[test]
    fn native_batch_find_first_document_and_element_rooted() {
        let tree = Tree::parse(
            "<!doctype html>\
             <section id=s1>\
               <div class=card><a id=a1 class=link data-ok=0></a><a id=a2 class=link data-ok=1></a></div>\
               <ul><li id=l1 class=item></li><li id=l2 class='item odd'></li><li id=l3 class=item></li></ul>\
             </section>\
             <section id=s2>\
               <div class=card><a id=a3 class=link data-ok=1></a></div>\
             </section>",
        );
        let s1 = tree.get_element_by_id("s1").unwrap();
        let s2 = tree.get_element_by_id("s2").unwrap();
        let a2 = tree.get_element_by_id("a2").unwrap();
        let a3 = tree.get_element_by_id("a3").unwrap();
        let l1 = tree.get_element_by_id("l1").unwrap();
        let l2 = tree.get_element_by_id("l2").unwrap();
        let _snap = tree.soa_snapshot();

        // Candidate loop skips false-positive `a1` (`data-ok=0`) and returns `a2` (`data-ok=1`).
        let attr_link = PreparedList::new(
            parse_selector_list_str("a.link[data-ok='1']"),
            "a.link[data-ok='1']".len(),
        );
        let _ = attr_link.native_program();
        let attr_prog = wait_for_native(&attr_link);
        assert!(matches!(&*attr_prog, native::Program::Batch(_)));
        assert_eq!(
            native::find_first_batch(&attr_prog, &attr_link.selectors, &tree, None),
            Some(Some(a2))
        );
        assert_eq!(attr_link.first_from(&tree, tree.root(), None), Some(a2));
        assert_eq!(attr_link.first_from(&tree, s2, Some(s2)), Some(a3));

        // Non-matching document and element queries return Some(None).
        let miss = PreparedList::new(
            parse_selector_list_str("a.link[data-ok='missing']"),
            "a.link[data-ok='missing']".len(),
        );
        let _ = miss.native_program();
        let miss_prog = wait_for_native(&miss);
        assert_eq!(
            native::find_first_batch(&miss_prog, &miss.selectors, &tree, None),
            Some(None)
        );
        assert_eq!(miss.first_from(&tree, tree.root(), None), None);
        assert_eq!(miss.first_from(&tree, s1, Some(s1)), None);

        // Bare and qualified nth_verified in find_first_batch.
        let bare_nth = PreparedList::new(
            parse_selector_list_str(":first-child"),
            ":first-child".len(),
        );
        let _ = bare_nth.native_program();
        let bare_prog = wait_for_native(&bare_nth);
        assert_eq!(
            native::find_first_batch(&bare_prog, &bare_nth.selectors, &tree, Some(s1)),
            Some(Some(tree.first_child(s1).unwrap()))
        );
        let qual_nth = PreparedList::new(
            parse_selector_list_str("li.odd:nth-child(2n)"),
            "li.odd:nth-child(2n)".len(),
        );
        let _ = qual_nth.native_program();
        let qual_prog = wait_for_native(&qual_nth);
        assert_eq!(
            native::find_first_batch(&qual_prog, &qual_nth.selectors, &tree, Some(s1)),
            Some(Some(l2))
        );
        assert_eq!(
            native::find_first_batch(&qual_prog, &qual_nth.selectors, &tree, Some(s2)),
            Some(None)
        );

        // `find_first_batch` respects `ids_dupes: false` on document-rooted queries.
        let mut dup_tree = Tree::parse("<!doctype html><i id=dup></i><b id=dup class=hit></b>");
        let _ = dup_tree.soa_snapshot();
        dup_tree.configure_selectors(crate::SelectorConfig {
            ids_dupes: false,
            ..dup_tree.selector_config()
        });
        let dup_sel = PreparedList::new(parse_selector_list_str("b#dup"), "b#dup".len());
        let _ = dup_sel.native_program();
        let dup_prog = wait_for_native(&dup_sel);
        assert!(native::find_first_batch(&dup_prog, &dup_sel.selectors, &dup_tree, None).is_none());
        assert_eq!(dup_sel.first_from(&dup_tree, dup_tree.root(), None), None);
        let _ = l1;
    }

    #[test]
    fn native_batch_runs_on_first_call_when_compiled_and_snapshot_warm() {
        let tree = Tree::parse("<!doctype html><div class=first_call_box><span id=fc1 class=first_call_hit></span></div>");
        let fc1 = tree.get_element_by_id("fc1").unwrap();
        let _snap = tree.soa_snapshot();

        // Warm the thread-local CODE cache for this exact Batch shape.
        let warmup = PreparedList::new(
            parse_selector_list_str("div.first_call_box > span.first_call_hit"),
            "div.first_call_box > span.first_call_hit".len(),
        );
        let _ = warmup.native_program();
        let _ = wait_for_native(&warmup);

        // A brand-new PreparedList with the same shape uses Program::Batch on its very first select_from!
        let fresh = PreparedList::new(
            parse_selector_list_str("div.first_call_box > span.first_call_hit"),
            "div.first_call_box > span.first_call_hit".len(),
        );
        assert_eq!(fresh.select_from(&tree, tree.root()), vec![fc1]);
        assert!(matches!(*fresh.native.borrow(), NativeState::Requested(_)));
    }

    #[test]
    fn native_batch_exact_classes_not_class_and_short_circuit() {
        let tree = Tree::parse(
            "<!doctype html>\
             <ul id=list>\
               <li id=i1 class='item odd'>1</li>\
               <li id=i2 class=item>2</li>\
               <li id=i3 class='item odd'>3</li>\
               <li id=i4 class=item>4</li>\
             </ul>",
        );
        let i1 = tree.get_element_by_id("i1").unwrap();
        let i2 = tree.get_element_by_id("i2").unwrap();
        let list = tree.get_element_by_id("list").unwrap();
        let snap = tree.soa_snapshot();
        assert!(snap.classes.is_exact());

        let nav = LiveNavigator(&tree);
        let all_elements = tree.query_selector_all("*");
        let interp = |source: &str| -> Vec<Handle> {
            let selectors = parse_selector_list_str(source);
            all_elements
                .iter()
                .copied()
                .filter(|&h| selectors.iter().any(|s| matches_complex(&nav, h, s)))
                .collect()
        };

        for source in [
            "li.item:not(.odd)",
            ".item:not(.odd)",
            ":not(.odd)",
            ":not(.missing)",
            "li#i2.item:not(.odd)",
            ":nth-child(2n):not(.odd)",
            "li:first-child:last-child",
            ".does-not-exist",
            "li.does-not-exist",
            "ul > li.does-not-exist",
        ] {
            let expected = interp(source);
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Batch(_)), "{source}");
            assert_eq!(
                native::filter_batch(&program, &prepared.selectors, &tree),
                Some(expected.clone()),
                "{source}"
            );
            assert_eq!(
                native::find_first_batch(&program, &prepared.selectors, &tree, None),
                Some(expected.first().copied()),
                "first {source}"
            );
        }

        assert_eq!(
            PreparedList::new(parse_selector_list_str(".item:not(.odd)"), 14)
                .select_from(&tree, list),
            vec![i2, tree.get_element_by_id("i4").unwrap()]
        );
        let first_not = PreparedList::new(parse_selector_list_str("li.item:not(.odd)"), 17);
        let _ = first_not.native_program();
        let _ = wait_for_native(&first_not);
        assert_eq!(first_not.first_from(&tree, tree.root(), None), Some(i2));
        let _ = i1;
    }

    #[test]
    fn native_batch_attr_bloom_and_in_place_updates() {
        let mut tree = Tree::parse(
            "<!doctype html>\
             <main id=m>\
               <a id=a1 href='/one'>1</a>\
               <a id=a2>2</a>\
               <ul id=u>\
                 <li id=l1 data-k='1'>1</li>\
                 <li id=l2 data-k='2'>2</li>\
                 <li id=l3>3</li>\
               </ul>\
             </main>",
        );
        let a1 = tree.get_element_by_id("a1").unwrap();
        let a2 = tree.get_element_by_id("a2").unwrap();
        let l1 = tree.get_element_by_id("l1").unwrap();
        let l3 = tree.get_element_by_id("l3").unwrap();

        for (source, expected) in [
            ("[data-k]", vec![l1, tree.get_element_by_id("l2").unwrap()]),
            ("a[href]", vec![a1]),
            ("li[data-k=\"1\"]", vec![l1]),
        ] {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Batch(_)), "{source}");
            let _ = tree.soa_snapshot();
            assert_eq!(
                native::filter_batch(&program, &prepared.selectors, &tree),
                Some(expected.clone()),
                "{source}"
            );
            assert_eq!(
                native::find_first_batch(&program, &prepared.selectors, &tree, None),
                Some(expected.first().copied()),
                "first {source}"
            );
        }

        let attr_sel = PreparedList::new(parse_selector_list_str("li[data-k=\"1\"]"), 14);
        let _ = attr_sel.native_program();
        let attr_prog = wait_for_native(&attr_sel);
        let href_sel = PreparedList::new(parse_selector_list_str("a[href]"), 7);
        let _ = href_sel.native_program();
        let href_prog = wait_for_native(&href_sel);

        let snap = tree.soa_snapshot();
        let snap_ptr = Rc::as_ptr(&snap);
        drop(snap);

        // `set_attribute` patches `attr_bloom` in place without invalidating `SoaSnapshot`.
        tree.set_attribute(l3, "data-k", "1");
        let snap_after_set = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap_after_set), snap_ptr);
        drop(snap_after_set);
        assert_eq!(
            native::filter_batch(&attr_prog, &attr_sel.selectors, &tree),
            Some(vec![l1, l3])
        );

        // `remove_attribute` also patches `attr_bloom` in place.
        tree.remove_attribute(l1, "data-k");
        tree.remove_attribute(a1, "href");
        tree.set_attribute(a2, "href", "/two");
        let snap_after_remove = tree.soa_snapshot();
        assert_eq!(Rc::as_ptr(&snap_after_remove), snap_ptr);
        drop(snap_after_remove);
        assert_eq!(
            native::filter_batch(&attr_prog, &attr_sel.selectors, &tree),
            Some(vec![l3])
        );
        assert_eq!(
            native::filter_batch(&href_prog, &href_sel.selectors, &tree),
            Some(vec![a2])
        );

        // Host HTML `^='nu'` matches missing attributes via JS RegExp null coercion; attr_bloom skips it.
        tree.host_document = Some(super::super::HostDocumentKind::Html);
        let null_prefix_units: Vec<u16> = "li[data-k^='nu']".encode_utf16().collect();
        let expected_null_prefix = tree.query_selector_all_units(&null_prefix_units).to_vec();
        assert_eq!(expected_null_prefix, vec![l1]);
        let null_prefix_sel = PreparedList::new(
            super::super::units::list(&null_prefix_units),
            null_prefix_units.len() * 2,
        );
        let _ = null_prefix_sel.native_program();
        let null_prefix_prog = wait_for_native(&null_prefix_sel);
        assert_eq!(
            native::filter_batch(&null_prefix_prog, &null_prefix_sel.selectors, &tree),
            Some(expected_null_prefix)
        );
    }

    #[test]
    fn native_batch_class_overflow_matches_interpreter() {
        let mut html = String::from("<!doctype html><ul>");
        for i in 0..70 {
            use std::fmt::Write;
            let extra = if i % 2 == 0 { " early" } else { "" };
            let _ = write!(html, "<li id=n{i} class='c{i}{extra}'></li>");
        }
        html.push_str("</ul>");
        let tree = Tree::parse(&html);
        let snap = tree.soa_snapshot();
        assert!(!snap.classes.is_exact());
        assert_eq!(snap.classes.len(), 63);

        let nav = LiveNavigator(&tree);
        let all_elements = tree.query_selector_all("*");
        let interp = |source: &str| -> Vec<Handle> {
            let selectors = parse_selector_list_str(source);
            all_elements
                .iter()
                .copied()
                .filter(|&h| selectors.iter().any(|s| matches_complex(&nav, h, s)))
                .collect()
        };

        for source in [
            ".early",
            ".c68",
            ".c68.early",
            ".never-present",
            ":not(.early)",
            ":not(.c68)",
            ".early:not(.c68)",
            "li.c68:nth-child(odd)",
            ":nth-child(2n+1)",
        ] {
            let expected = interp(source);
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Batch(_)), "{source}");
            assert_eq!(
                native::filter_batch(&program, &prepared.selectors, &tree),
                Some(expected.clone()),
                "{source}"
            );
            assert_eq!(
                native::find_first_batch(&program, &prepared.selectors, &tree, None),
                Some(expected.first().copied()),
                "first {source}"
            );
        }
    }

    #[test]
    fn native_batch_stage5_multi_arm_exact_chains_attrs_only_and_short_circuit() {
        let mut tree = Tree::parse(
            "<!doctype html>\
             <main id=root>\
               <section id=s1 class=featured data-hot=1>\
                 <h2 id=h2a>Title</h2>\
                 <ul>\
                   <li id=li1 class=odd><a id=a1 class=link href='/item/1'>One</a></li>\
                   <li id=li2 class=even><a id=a2 class=link href='/item/10'>Ten</a></li>\
                   <li id=li3 class=odd><a id=a3 class=link href='/item/20'>Twenty</a></li>\
                 </ul>\
               </section>\
               <section id=s2 class=plain>\
                 <a id=a4 class=link href='/item/100'>Hundred</a>\
               </section>\
             </main>",
        );
        // Include an SVG element with mixed-case local name to cover intern_tag ASCII lowercasing.
        let svg_el = tree.create_element_ns("svg", crate::rtdom::tree::Namespace::Svg);
        let foreign = tree.create_element_ns("foreignObject", crate::rtdom::tree::Namespace::Svg);
        let root_el = tree.get_element_by_id("root").unwrap();
        tree.append_child(svg_el, foreign);
        tree.append_child(root_el, svg_el);

        let s1 = tree.get_element_by_id("s1").unwrap();
        let snap = tree.soa_snapshot();
        assert!(snap.classes.is_exact());
        assert!(snap.tags.is_exact());
        assert!(snap.ids.is_exact());
        assert!(snap.tags.get("foreignobject").is_some());

        let nav = LiveNavigator(&tree);
        let all_elements = tree.query_selector_all("*");
        let interp = |source: &str, scope: Option<Handle>| -> Vec<Handle> {
            let selectors = parse_selector_list_str(source);
            let scoped = scope.map(|s| ScopedNavigator::new(nav, s, None));
            let active_nav: &dyn Navigator = scoped.as_ref().map_or(&nav as &dyn Navigator, |n| n);
            all_elements
                .iter()
                .copied()
                .filter(|&h| {
                    scope.is_none_or(|s| {
                        std::iter::successors(tree.parent(h), |&p| tree.parent(p)).any(|p| p == s)
                    }) && selectors
                        .iter()
                        .any(|sel| matches_complex(active_nav, h, sel))
                })
                .collect()
        };

        let batch_cases = [
            // Multi-arm comma lists (including uppercase tag & missing-arm unions)
            "h2, a.link",
            "H2, A.link",
            "section.featured, li.odd",
            "article, a.link",
            "section.missing, li.odd",
            "#does-not-exist, #h2a",
            // :is() / :where() / :matches()
            ":is(h2, a.link)",
            ":where(h2, a.link)",
            ":matches(h2, a.link)",
            ":is(article, #h2a, li.even)",
            ":is(FOREIGNOBJECT, h2)",
            // Zero-post-filter exact multi-step chains
            "section.featured li.even a.link",
            "ul > li:nth-child(2n+1)",
            ":is(section.featured li.even a.link, ul > li:nth-child(2n+1))",
            // Fast AttrsOnly post-filter (hit & miss)
            "a[href^=\"/item/10\"]",
            "a[href^=\"/item/999\"]",
            "section[data-hot]",
            // Multi-arm Full post-filter
            "a[href^=\"/item/10\"], section[data-hot]",
            ":is(a[href^=\"/item/10\"], :scope > section)",
            // Short-circuit all arms impossible
            "article",
            "#does-not-exist",
            "article, #does-not-exist, .no-such-class",
        ];

        for source in batch_cases {
            let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(matches!(&*program, native::Program::Batch(_)), "{source}");

            let expected_doc = interp(source, None);
            assert_eq!(
                native::filter_batch(&program, &prepared.selectors, &tree),
                Some(expected_doc.clone()),
                "doc select {source}"
            );
            assert_eq!(
                native::find_first_batch(&program, &prepared.selectors, &tree, None),
                Some(expected_doc.first().copied()),
                "doc first {source}"
            );

            let expected_s1 = interp(source, Some(s1));
            assert_eq!(
                native::filter_batch_range(&program, &prepared.selectors, &tree, Some(s1)),
                Some(expected_s1.clone()),
                "s1 select {source}"
            );
            assert_eq!(
                native::find_first_batch(&program, &prepared.selectors, &tree, Some(s1)),
                Some(expected_s1.first().copied()),
                "s1 first {source}"
            );
        }

        // Empty :is() and >8 arms fall back cleanly to Chain.
        for fallback_source in [":is()", "h2, a, li, ul, section, main, svg, body, head"] {
            let prepared = PreparedList::new(
                parse_selector_list_str(fallback_source),
                fallback_source.len(),
            );
            let _ = prepared.native_program();
            let program = wait_for_native(&prepared);
            assert!(
                matches!(&*program, native::Program::Chain(_)),
                "{fallback_source}"
            );
        }
    }

    #[test]
    fn native_batch_attr_presence_does_not_collide_with_u64_max_impossible_sentinel() {
        use std::fmt::Write as _;
        let mut attrs = String::new();
        for i in 0..64 {
            let _ = write!(attrs, " data-a{i}=\"1\"");
        }
        let html = format!("<!doctype html><div id=\"d\"{attrs}></div><p id=\"p\"></p>");
        let tree = Tree::parse(&html);
        // Warm SoA snapshot so JIT batch runs.
        for _ in 0..4 {
            let _ = tree.soa_snapshot_if_hot();
        }
        let source = "div[nonexistent], p";
        let prepared = PreparedList::new(parse_selector_list_str(source), source.len());
        let _ = prepared.native_program();
        let program = wait_for_native(&prepared);
        let p = tree.get_element_by_id("p").expect("p");
        assert_eq!(
            native::filter_batch_range(&program, &prepared.selectors, &tree, None),
            Some(vec![p]),
            "64-attr div must not collide with u64::MAX impossible attr_presence sentinel"
        );
        assert_eq!(
            native::find_first_batch(&program, &prepared.selectors, &tree, None),
            Some(Some(p))
        );
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod soa_simd_tests {
    use super::*;
    use crate::rtdom::query::parse_selector_list_str;

    #[test]
    fn try_select_soa_simd_matches_interpreter_on_svg_and_mutated_ancestor_bloom() {
        let mut tree = Tree::parse(
            "<!doctype html><div id=\"wrap\"><svg><linearGradient id=\"g\" class=\"grad\"><stop class=\"s\"></stop></linearGradient></svg></div>",
        );
        // Warm SoA snapshot
        let _ = tree.soa_snapshot();
        let wrap = tree.get_element_by_id("wrap").unwrap();
        let grad = tree.get_element_by_id("g").unwrap();
        let stop = tree.query_selector(".s").unwrap();

        let lower = PreparedList::new(parse_selector_list_str("lineargradient"), 14);
        assert_eq!(
            lower.try_select_soa_simd(&tree, Some(wrap)),
            Some(tree.query_selector_all("lineargradient").to_vec())
        );

        let exact = PreparedList::new(parse_selector_list_str("linearGradient"), 14);
        assert_eq!(
            exact.try_select_soa_simd(&tree, Some(wrap)),
            Some(vec![grad])
        );

        // Mutating class on SVG camelCase element must keep ancestor bloom exact
        // (previously `tree.rs` forgot to lowercase `local_name_scalar` on recompute).
        tree.set_attribute(grad, "class", "grad active");
        let desc = PreparedList::new(parse_selector_list_str("linearGradient .s"), 17);
        assert_eq!(
            desc.try_select_soa_simd(&tree, Some(wrap)),
            Some(vec![stop])
        );
    }

    #[test]
    fn try_select_soa_simd_evaluates_all_has_clauses_and_high_class_bits() {
        use std::fmt::Write as _;
        let mut classes = String::new();
        for i in 0..70 {
            let _ = write!(classes, "<span class=\"c{i}\"></span>");
        }
        let html = format!(
            "<!doctype html><body>\
             <div id=\"d1\"><span class=\"a\"></span></div><p class=\"sib\"></p>\
             <div id=\"d2\"><span class=\"a\"></span><span class=\"b\"></span></div><p class=\"sib\"></p>\
             <div id=\"d3\"><em class=\"c68\"></em></div>\
             {classes}</body>"
        );
        let mut tree = Tree::parse(&html);
        // Warm SoA snapshot
        let _ = tree.soa_snapshot();
        let d1 = tree.get_element_by_id("d1").unwrap();
        let d2 = tree.get_element_by_id("d2").unwrap();
        let d3 = tree.get_element_by_id("d3").unwrap();

        let multi_has = PreparedList::new(parse_selector_list_str("div:has(> .a):has(> .b)"), 24);
        assert_eq!(multi_has.try_select_soa_simd(&tree, None), Some(vec![d2]));

        let sib_and_child_has =
            PreparedList::new(parse_selector_list_str("div:has(+ .sib):has(> .b)"), 26);
        assert_eq!(
            sib_and_child_has.try_select_soa_simd(&tree, None),
            Some(vec![d2])
        );

        let absent_second_has =
            PreparedList::new(parse_selector_list_str("div:has(> .a):has(> .missing)"), 30);
        assert_eq!(
            absent_second_has.try_select_soa_simd(&tree, None),
            Some(Vec::new())
        );

        let single_sib = PreparedList::new(parse_selector_list_str("div:has(+ .sib)"), 15);
        assert_eq!(
            single_sib.try_select_soa_simd(&tree, None),
            Some(vec![d1, d2])
        );

        // Verify lazy class_bits_hi allocation + mutation update (>64 distinct classes)
        let hi_has = PreparedList::new(parse_selector_list_str("div:has(> .c68)"), 15);
        assert_eq!(hi_has.try_select_soa_simd(&tree, None), Some(vec![d3]));
        tree.set_attribute(d1, "class", "c68");
        let hi_cls = PreparedList::new(parse_selector_list_str("div.c68"), 7);
        assert_eq!(hi_cls.try_select_soa_simd(&tree, None), Some(vec![d1]));
    }

    #[test]
    fn issue_269_hex_escaped_identifiers_and_tags() {
        let html = r#"<!doctype html><html lang="en"><body><section><div id="a\c" data-x="1">x</div><div id="a b">y</div><div id="2o">z</div></section></body></html>"#;
        let tree = Tree::parse(html);
        for (source, expected) in [
            (r"#a\5c c", 1usize),
            (r"#a\20 b", 1),
            (r"#\32 o", 1),
            (r"#a\\c", 1),
            (r"\64 iv", 3),
            (r"\64 iv:lang(en)", 3),
            (r"div[data-\78]:lang(en)", 1),
        ] {
            assert_eq!(
                tree.query_selector_all_checked(source).unwrap().len(),
                expected,
                "{source}"
            );
        }

        // Cover SoA :has() compiled predicates (memchr tag-only, class-only, cls_hi/neg_hi >64 classes,
        // uppercase tag, missing tag/id/class/attr, >64 attrs overflow, >64 IDs non-exact, >130 classes non-exact,
        // GeneralSibling & Adjacent & Child & Descendant inside :has())
        let mut h70 = String::from(
            "<!DOCTYPE html><html><head></head><body><div id=\"root\" class=\"c0 c68\"",
        );
        for i in 0..70 {
            use std::fmt::Write as _;
            let _ = write!(h70, " data-a{i}=\"v{i}\"");
        }
        h70.push_str(
            "><span id=\"s1\" class=\"c1 c68\">a</span><p class=\"c2\">b</p><b>c</b></div>",
        );
        for i in 0..70 {
            use std::fmt::Write as _;
            let _ = write!(h70, "<em id=\"e{i}\" class=\"c{i}\">{i}</em>");
        }
        h70.push_str("</body></html>");
        let t70 = Tree::parse(&h70);
        t70.warm_soa_index();
        for sel in [
            "div:has(span)",
            "div:has(SPAN)",
            "div:has(.c1)",
            "div:has(.c68)",
            "div:has(span.c68:not(.c2))",
            "div:has(span:not(.c68))",
            "div:has(> span.c1)",
            "div:has(span + p)",
            "div:has(span ~ b)",
            "div:has(#s1)",
            "div:has(missing_tag)",
            "div:has(#missing_id)",
            "div:has(.missing_cls)",
            "div:has([data-missing])",
            "div:has([data-a68])",
            "div:has([data-a1])",
            "span:has(+ p)",
            "span:has(~ b)",
            "div:has(> p.c2)",
        ] {
            let compiled = t70.compile_selector(sel).unwrap();
            let r1 = compiled.select(&t70, None);
            let r2 = compiled.select_uncached(&t70, None);
            assert_eq!(r1, r2, "sel={sel}");
            let _ = compiled.first(&t70, None);
            let _ = compiled.first_uncached(&t70, None);
        }

        // >135 distinct classes -> !classes.is_exact_128() fallback
        let mut h140 = String::from("<!DOCTYPE html><html><head></head><body><div>");
        for i in 0..140 {
            use std::fmt::Write as _;
            let _ = write!(h140, "<span class=\"k{i}\">x</span>");
        }
        h140.push_str("</div></body></html>");
        let t140 = Tree::parse(&h140);
        t140.warm_soa_index();
        assert_eq!(t140.query_selector_all("div:has(.k135)").len(), 1);
        assert_eq!(t140.query_selector_all("div:has(span:not(.k135))").len(), 1);

        // Wave 6: `class_bits_hi` positive/negative on warm SoA + `first_fast` & `first_prepared` cache hits
        let p_hi_pos = t70.compile_selector("em.c68").unwrap();
        assert_eq!(p_hi_pos.select(&t70, None).len(), 1);
        let p_hi_neg = t70.compile_selector("em:not(.c68)").unwrap();
        assert_eq!(p_hi_neg.select(&t70, None).len(), 69);
        // Create 33 prepared selectors so slot 0 collides between #0 and #32
        let mut preps = Vec::with_capacity(34);
        for i in 0..34 {
            preps.push(t70.compile_selector(&format!("em.c{i}")).unwrap());
        }
        let first0 = preps[0].first(&t70, None);
        let _ = preps[1].first(&t70, None); // changes last_first_key
        assert_eq!(preps[0].first(&t70, None), first0); // hits first_fast slot
        let _ = preps[32].first(&t70, None); // evicts slot 0 in first_fast
        assert_eq!(preps[0].first(&t70, None), first0); // hits cache.first_prepared map

        // Wave 2: trigger SoaColumnsCompact SIMD path (large warm tree with <255 tags and tag+class+ancestor),
        // class_bits_hi in eval_soa_step_pred, and jQuery positional prefix with #id and [attr]
        let mut hbig = String::from("<!DOCTYPE html><html><body><section class=\"hero\">");
        for i in 0..300 {
            use std::fmt::Write as _;
            let _ = write!(
                hbig,
                "<div class=\"card c{}\" data-k=\"{i}\"><span class=\"inner\">x</span></div>",
                i % 72
            );
        }
        hbig.push_str("</section></body></html>");
        let tbig = Tree::parse(&hbig);
        tbig.warm_soa_index();
        for sel in [
            "section.hero div.card",
            "section.hero div.card.c68",
            "section.hero div.card:not(.c68)",
            "section.hero > div.card.c68",
            "section.hero div.c68 > span.inner",
        ] {
            let p = tbig.compile_selector(sel).unwrap();
            let a = p.select(&tbig, None);
            let b = p.select_uncached(&tbig, None);
            assert_eq!(a, b, "sel={sel}");
            assert!(!a.is_empty(), "sel={sel}");
            assert_eq!(p.first(&tbig, None), a.first().copied());
        }
        // jQuery positional selector with #id + [attr] prefix
        let tjq = Tree::parse("<!DOCTYPE html><html><body><div id=\"j1\" data-x=\"1\">a</div><div data-x=\"1\">b</div></body></html>");
        for jsel in [
            "div#j1[data-x]:eq(0)",
            "div[data-x]:first",
            "div[data-x]:last",
        ] {
            let units: Vec<u16> = jsel.encode_utf16().collect();
            let compiled = crate::CompiledSelector::parse_host_units_with_operator_grammar(
                &units, true, false, None, true, None,
            )
            .unwrap();
            let r = compiled.select(&tjq, None);
            assert_eq!(r.len(), 1, "jsel={jsel}");
        }
    }

    #[test]
    fn tag_csr_postings_abits_common_attrs_and_invalidation() {
        use std::fmt::Write as _;
        // 19 <a> tags: 12 with href (exercises 8x unrolled blocks + tail + all-zero 8x block),
        // plus 10 <span> tags ALL with data-k (exercises common_attrs fast path).
        let mut html = String::from("<!DOCTYPE html><html><body><div id=\"wrap\">");
        for i in 0..8 {
            let _ = write!(html, "<a>no{i}</a>");
        }
        for i in 0..11 {
            if i % 2 == 0 {
                let _ = write!(html, "<a href=\"/x{i}\">yes{i}</a>");
            } else {
                let _ = write!(html, "<a>skip{i}</a>");
            }
        }
        for i in 0..10 {
            let _ = write!(html, "<span data-k=\"{i}\">s{i}</span>");
        }
        html.push_str("</div></body></html>");
        let mut tree = Tree::parse(&html);
        tree.warm_soa_index();

        let sel_a_href = tree.compile_selector("a[href]").unwrap();
        let sel_span_k = tree.compile_selector("span[data-k]").unwrap();
        let sel_span = tree.compile_selector("span").unwrap();
        assert_eq!(sel_a_href.select_uncached(&tree, None).len(), 6);
        assert!(sel_a_href.first_uncached(&tree, None).is_some());
        assert_eq!(sel_span_k.select_uncached(&tree, None).len(), 10);
        assert!(sel_span_k.first_uncached(&tree, None).is_some());
        assert_eq!(sel_span.select_uncached(&tree, None).len(), 10);
        assert!(sel_span.first_uncached(&tree, None).is_some());

        // Exercise SelectorSet tag-bucket AttrPresenceOnly + AlwaysTrue paths
        let sset = crate::SelectorSet::compile(&["a[href]", "span[data-k]", "span"]).unwrap();
        let sres = sset.match_all_uncached(&tree, None);
        assert_eq!(sres.matches[0].len(), 6);
        assert_eq!(sres.matches[1].len(), 10);
        assert_eq!(sres.matches[2].len(), 10);

        // Exercise out-of-bounds TagCsrPostings accessors directly
        if let Some(snap) = tree.qcache.borrow_mut().soa.cached(tree.version) {
            let tcsr = snap.tag_postings_csr();
            assert_eq!(tcsr.slice(9999), [0u32; 0]);
            assert_eq!(tcsr.handles_slice(9999), [] as [Handle; 0]);
            assert_eq!(tcsr.abits_slice(9999), [0u64; 0]);
            assert_eq!(tcsr.common_attr_mask(9999), 0);
        }

        // Mutate ordinary attribute in-place (`patch_ordinary_attr`) and confirm tag_postings invalidates!
        let first_a = tree
            .compile_selector("a")
            .unwrap()
            .first(&tree, None)
            .unwrap();
        tree.set_attribute(first_a, "href", "/added");
        assert_eq!(sel_a_href.select_uncached(&tree, None).len(), 7);
        let first_span = sel_span.first(&tree, None).unwrap();
        tree.remove_attribute(first_span, "data-k");
        assert_eq!(sel_span_k.select_uncached(&tree, None).len(), 9);
        assert!(sel_span_k.first_uncached(&tree, None).is_some());

        // Tail-only early exit: only the final <a> has data-tail
        let last_a = *tree
            .compile_selector("a")
            .unwrap()
            .select(&tree, None)
            .last()
            .unwrap();
        tree.set_attribute(last_a, "data-tail", "1");
        let sel_tail = tree.compile_selector("a[data-tail]").unwrap();
        assert_eq!(sel_tail.first_uncached(&tree, None), Some(last_a));
    }

    #[test]
    fn tag_csr_postings_u32_tags_multi_attr_overlap_and_mutations() {
        use std::fmt::Write as _;
        // Force `has_tag_id_u32() == true` (>255 distinct tags) and construct 20 <a> elements
        // where ALL 20 have `href` (so `common_attrs` has `href` bit set), chunk 0 (0..8) has no
        // `title`, chunk 1 (8..16) ALL have `title`, and tail (16..20) has `title` only on idx 18.
        let mut html = String::from("<!DOCTYPE html><html><body>");
        for i in 0..265 {
            let _ = write!(html, "<x-u{i}></x-u{i}>");
        }
        for i in 0..20 {
            if (8..16).contains(&i) || i == 18 {
                let _ = write!(html, "<a href=\"/{i}\" title=\"t{i}\">a{i}</a>");
            } else {
                let _ = write!(html, "<a href=\"/{i}\">a{i}</a>");
            }
        }
        html.push_str("</body></html>");
        let mut tree = Tree::parse(&html);
        tree.warm_soa_index();
        {
            let snap = tree.soa_snapshot();
            assert!(snap.slab.has_tag_id_u32(), "expected u32 tag-id escape");
        }

        let all_a = {
            let sel_href = tree.compile_selector("a[href]").unwrap();
            let sel_both = tree.compile_selector("a[href][title]").unwrap();
            let sel_none = tree.compile_selector("a[href][data-absent]").unwrap();
            let all_a = sel_href.select_uncached(&tree, None);
            assert_eq!(all_a.len(), 20);
            // `common_attrs` has `href` but NOT `title`, so `a[href][title]` must not false-positive.
            let both = sel_both.select_uncached(&tree, None);
            assert_eq!(both.len(), 9);
            assert_eq!(both[0], all_a[8]);
            assert_eq!(both[8], all_a[18]);
            // `first_uncached` early-exit on all-match 8x chunk 1 (returns index 8, not 0).
            assert_eq!(sel_both.first_uncached(&tree, None), Some(all_a[8]));
            assert_eq!(sel_none.select_uncached(&tree, None).len(), 0);
            assert_eq!(sel_none.first_uncached(&tree, None), None);
            all_a
        };

        {
            let sset =
                crate::SelectorSet::compile(&["a[href]", "a[href][title]", "a[href][data-absent]"])
                    .unwrap();
            let sres = sset.match_all_uncached(&tree, None);
            assert_eq!(sres.matches[0].len(), 20);
            assert_eq!(sres.matches[1].len(), 9);
            assert_eq!(sres.matches[2].len(), 0);
        }

        // With no external strong or weak `SoaSnapshot` handles, `patch_ordinary_attr` patches
        // the snapshot in-place: a value-only update on an already-present attr keeps `tag_postings`
        // warm, while adding/removing an attr invalidates `tag_postings` in-place!
        tree.set_attribute(all_a[0], "href", "/updated");
        assert!(
            tree.qcache
                .borrow_mut()
                .soa
                .cached(tree.version)
                .is_some_and(|s| s.tag_postings.get().is_some()),
            "value-only attr update should keep tag_postings warm"
        );
        // Adding a new attr presence bit in-place must invalidate `tag_postings` while keeping SoA Ready.
        tree.set_attribute(all_a[0], "title", "added-in-place");
        assert!(
            tree.qcache
                .borrow_mut()
                .soa
                .cached(tree.version)
                .is_some_and(|s| s.tag_postings.get().is_none()),
            "presence-adding attr update must invalidate tag_postings in-place"
        );
        assert_eq!(
            tree.compile_selector("a[href][title]")
                .unwrap()
                .select_uncached(&tree, None)
                .len(),
            10
        );
        // Removing that attr in-place must also invalidate `tag_postings` and restore 9 matches.
        tree.remove_attribute(all_a[0], "title");
        assert!(
            tree.qcache
                .borrow_mut()
                .soa
                .cached(tree.version)
                .is_some_and(|s| s.tag_postings.get().is_none()),
            "presence-removing attr update must invalidate tag_postings in-place"
        );
        assert_eq!(
            tree.compile_selector("a[href][title]")
                .unwrap()
                .select_uncached(&tree, None)
                .len(),
            9
        );

        // UTF-16 and NS mutation APIs invalidate/refresh properly.
        let utf16_val: Vec<u16> = "added".encode_utf16().collect();
        tree.set_attribute_utf16(all_a[0], "title", &utf16_val);
        let sel_both = tree.compile_selector("a[href][title]").unwrap();
        assert_eq!(sel_both.select_uncached(&tree, None).len(), 10);
        assert_eq!(sel_both.first_uncached(&tree, None), Some(all_a[0]));
        tree.remove_attribute_ns(all_a[0], None, "title");
        assert_eq!(sel_both.select_uncached(&tree, None).len(), 9);
        assert_eq!(sel_both.first_uncached(&tree, None), Some(all_a[8]));
    }

    #[test]
    fn shared_parity_constants_match_selectors_fixture() {
        use nwsapi_has::engine_constants::{
            EXPECTED_DISTILL_ELEMENTS, EXPECTED_PARITY_COUNTS, EXPECTED_SELECTOR_SET_TOTAL,
            EXPECTED_SIMD_PREFILTER_4096, PRESET_SELECTORS, SIMD_BENCH_LEN,
        };
        use nwsapi_has::simd::{
            filter_soa_compact_into, filter_soa_into, filter_soa_scalar_into, SimdBenchFixture,
        };

        const FIXTURE: &str = include_str!("../../../../../bench/fixtures/selectors.html");
        let tree = Tree::parse(FIXTURE);
        tree.warm_soa_index();
        for (idx, &sel) in PRESET_SELECTORS.iter().enumerate() {
            let compiled = tree.compile_selector(sel).expect("valid preset selector");
            assert_eq!(
                compiled.select_uncached(&tree, None).len(),
                EXPECTED_PARITY_COUNTS[idx],
                "cold parity mismatch for {sel}"
            );
            assert_eq!(
                compiled.select(&tree, None).len(),
                EXPECTED_PARITY_COUNTS[idx],
                "warm parity mismatch for {sel}"
            );
            assert_eq!(
                compiled.first_uncached(&tree, None),
                compiled.first(&tree, None),
                "first parity mismatch for {sel}"
            );
        }
        let sset = crate::SelectorSet::compile(&PRESET_SELECTORS).expect("valid preset set");
        let cold_total: usize = sset
            .match_all_uncached(&tree, None)
            .matches
            .iter()
            .map(Vec::len)
            .sum();
        assert_eq!(cold_total, EXPECTED_SELECTOR_SET_TOTAL);
        let warm_total: usize = sset
            .match_all(&tree, None)
            .matches
            .iter()
            .map(Vec::len)
            .sum();
        assert_eq!(warm_total, EXPECTED_SELECTOR_SET_TOTAL);
        assert_eq!(
            sset.match_all_flat_uncached(&tree, None).handles.len(),
            EXPECTED_SELECTOR_SET_TOTAL
        );
        assert_eq!(
            sset.match_all_flat(&tree, None).handles.len(),
            EXPECTED_SELECTOR_SET_TOTAL
        );
        assert_eq!(
            sset.match_all_flat(&tree, None).handles.len(),
            EXPECTED_SELECTOR_SET_TOTAL
        );

        let fx = SimdBenchFixture::build();
        let cols = fx.columns();
        let cols_c = fx.compact_columns();
        let mut out = vec![0u32; SIMD_BENCH_LEN];
        assert_eq!(
            filter_soa_into(&cols, 0, SIMD_BENCH_LEN, fx.pred, &mut out),
            EXPECTED_SIMD_PREFILTER_4096
        );
        assert_eq!(
            filter_soa_compact_into(&cols_c, 0, SIMD_BENCH_LEN, fx.pred, &mut out),
            EXPECTED_SIMD_PREFILTER_4096
        );
        assert_eq!(
            filter_soa_scalar_into(&cols, 0, SIMD_BENCH_LEN, fx.pred, &mut out),
            EXPECTED_SIMD_PREFILTER_4096
        );

        let distilled = nwsapi_stream::distill_html_bytes(
            FIXTURE.as_bytes(),
            &nwsapi_stream::DistillOptions::default(),
        );
        assert_eq!(distilled.elements.len(), EXPECTED_DISTILL_ELEMENTS);
    }

    #[test]
    fn fast_plan_and_tag_rel_index_edge_cases_and_invalidation() {
        use std::fmt::Write as _;
        // 1. Multi-tree sharing one CompiledSelector + DOM mutation invalidation
        let mut tree_a = Tree::parse(
            "<!DOCTYPE html><html><body><div id=\"u1\" class=\"a\"><p data-x=\"1\">1</p><p class=\"neg\">2</p><span>3</span></div></body></html>",
        );
        tree_a.warm_soa_index();
        let tree_b = Tree::parse(
            "<!DOCTYPE html><html><body><div id=\"u2\" class=\"a\"><p class=\"neg\">x</p></div></body></html>",
        );
        tree_b.warm_soa_index();

        let selectors = [
            "#u1",
            "#missing",
            ".a",
            ".missing",
            "p",
            "section",
            "div.a",
            "p.neg",
            "p.missing",
            "p[data-x]",
            "p[data-missing]",
            "p:not(.neg)",
            "p:not(.missing)",
            "p:nth-child(odd)",
            "p:nth-child(even)",
            "p:nth-child(3n+1)",
            "div > p",
            "div p",
            "p + span",
            "p ~ span",
            "section > p",
            "div > section",
            "DIV.a",
        ];
        for sel in selectors {
            let cs = tree_a.compile_selector(sel).unwrap();
            assert_eq!(
                cs.select_uncached(&tree_a, None),
                cs.select(&tree_a, None),
                "select parity tree_a for {sel}"
            );
            assert_eq!(
                cs.first_uncached(&tree_a, None),
                cs.first(&tree_a, None),
                "first parity tree_a for {sel}"
            );
            // Reuse same CompiledSelector on distinct tree_b (`tree.uid` invalidation)
            assert_eq!(
                cs.select_uncached(&tree_b, None),
                cs.select(&tree_b, None),
                "select parity tree_b for {sel}"
            );
            assert_eq!(
                cs.first_uncached(&tree_b, None),
                cs.first(&tree_b, None),
                "first parity tree_b for {sel}"
            );
        }

        // Mutate tree_a and verify `version` invalidates ResolvedFastPlan
        let cs_attr = tree_a.compile_selector("p[data-x]").unwrap();
        let cs_cls = tree_a.compile_selector("p.neg").unwrap();
        assert_eq!(cs_attr.select_uncached(&tree_a, None).len(), 1);
        let p_first = cs_attr.first_uncached(&tree_a, None).unwrap();
        tree_a.remove_attribute(p_first, "data-x");
        tree_a.warm_soa_index();
        assert_eq!(cs_attr.select_uncached(&tree_a, None).len(), 0);
        assert_eq!(cs_attr.first_uncached(&tree_a, None), None);
        tree_a.set_attribute(p_first, "class", "neg");
        tree_a.warm_soa_index();
        assert_eq!(cs_cls.select_uncached(&tree_a, None).len(), 2);

        // 2. TagClass branch where tag posting is shorter than class posting
        let t_short = Tree::parse(
            "<!DOCTYPE html><html><body><span class=\"common\"></span><span class=\"common\"></span><span class=\"common\"></span><em class=\"common\"></em></body></html>",
        );
        t_short.warm_soa_index();
        let cs_em_common = t_short.compile_selector("em.common").unwrap();
        assert_eq!(cs_em_common.select_uncached(&t_short, None).len(), 1);
        assert_eq!(
            cs_em_common.first_uncached(&t_short, None),
            cs_em_common.first(&t_short, None)
        );

        // 3. > 63 distinct classes (`class_bits_hi` path for ClassOnly, TagClass, TagNotClass)
        let mut cls_html = String::from("<!DOCTYPE html><html><body>");
        for i in 0..75 {
            let _ = write!(cls_html, "<div class=\"c{i}\"></div>");
        }
        cls_html.push_str("<em class=\"c70\"></em><em class=\"c1\"></em><p class=\"c70\"></p><p class=\"c70\"></p></body></html>");
        let t_hi_cls = Tree::parse(&cls_html);
        t_hi_cls.warm_soa_index();
        for sel in [".c70", "em.c70", "p.c70", "em:not(.c70)", "div.c70"] {
            let cs = t_hi_cls.compile_selector(sel).unwrap();
            assert_eq!(
                cs.select_uncached(&t_hi_cls, None),
                cs.select(&t_hi_cls, None),
                "hi-class select parity for {sel}"
            );
            assert_eq!(
                cs.first_uncached(&t_hi_cls, None),
                cs.first(&t_hi_cls, None),
                "hi-class first parity for {sel}"
            );
        }

        // 4. > 63 distinct tags triggering `overflow_bloom_mask` + > 254 tags triggering wide u32 tag path
        let mut tag_html = String::from("<!DOCTYPE html><html><body>");
        for i in 0..260 {
            let _ = write!(tag_html, "<x-t{i} class=\"w\">a</x-t{i}>");
        }
        tag_html.push_str("<x-t258><x-t259 class=\"w\"></x-t259></x-t258><x-t258></x-t258><x-t259></x-t259></body></html>");
        let t_wide = Tree::parse(&tag_html);
        t_wide.warm_soa_index();
        for sel in [
            "x-t258 x-t259",
            "x-t258 > x-t259",
            "x-t258 + x-t259",
            "x-t258 ~ x-t259",
            "x-t259.w",
            "x-t0 x-t259",
        ] {
            let cs = t_wide.compile_selector(sel).unwrap();
            assert_eq!(
                cs.select_uncached(&t_wide, None),
                cs.select(&t_wide, None),
                "wide-tag select parity for {sel}"
            );
            assert_eq!(
                cs.first_uncached(&t_wide, None),
                cs.first(&t_wide, None),
                "wide-tag first parity for {sel}"
            );
        }

        // 5. > 64 distinct attributes triggering AttrPresenceLookup::Overflow fallback
        let mut attr_html = String::from("<!DOCTYPE html><html><body><a ");
        for i in 0..70 {
            let _ = write!(attr_html, "data-a{i}=\"1\" ");
        }
        attr_html.push_str("></a></body></html>");
        let t_ovf_attr = Tree::parse(&attr_html);
        t_ovf_attr.warm_soa_index();
        let cs_ovf_attr = t_ovf_attr.compile_selector("a[data-a69]").unwrap();
        assert_eq!(cs_ovf_attr.select_uncached(&t_ovf_attr, None).len(), 1);
        assert_eq!(
            cs_ovf_attr.first_uncached(&t_ovf_attr, None),
            cs_ovf_attr.first(&t_ovf_attr, None)
        );

        // 6. BackCompat quirks mode, XML host document, SVG non-HTML elements, ids_dupes = false
        let t_quirks = Tree::parse("<html><body><div class=\"Foo\"></div></body></html>");
        t_quirks.warm_soa_index();
        assert_eq!(t_quirks.compat_mode(), "BackCompat");
        let cs_q = t_quirks.compile_selector(".foo").unwrap();
        assert_eq!(cs_q.select_uncached(&t_quirks, None).len(), 1);
        assert!(cs_q.first_uncached(&t_quirks, None).is_some());

        let mut t_xml = Tree::parse("<!DOCTYPE html><html><body><div id=\"x\"></div></body></html>");
        t_xml.host_document = Some(crate::rtdom::query::HostDocumentKind::Xml);
        t_xml.warm_soa_index();
        let cs_xml = t_xml.compile_selector("div").unwrap();
        assert_eq!(cs_xml.select_uncached(&t_xml, None).len(), 1);
        assert!(cs_xml.first_uncached(&t_xml, None).is_some());

        let t_svg = Tree::parse("<!DOCTYPE html><html><body><svg><g class=\"s\"></g></svg></body></html>");
        t_svg.warm_soa_index();
        let cs_svg = t_svg.compile_selector(".s").unwrap();
        assert_eq!(cs_svg.select_uncached(&t_svg, None).len(), 1);
        assert!(cs_svg.first_uncached(&t_svg, None).is_some());

        let mut t_nodup = Tree::parse(
            "<!DOCTYPE html><html><body><div id=\"dup\">1</div><span id=\"dup\">2</span></body></html>",
        );
        t_nodup.warm_soa_index();
        t_nodup.configure_selectors(crate::SelectorConfig {
            ids_dupes: false,
            ..Default::default()
        });
        let cs_dup = t_nodup.compile_selector("#dup").unwrap();
        assert_eq!(cs_dup.select_uncached(&t_nodup, None).len(), 1);
        assert_eq!(
            cs_dup.first_uncached(&t_nodup, None),
            cs_dup.first(&t_nodup, None)
        );
    }
}
