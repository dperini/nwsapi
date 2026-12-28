//! Direct structure-of-arrays (`SoA`) Cranelift batch-loop matcher.

use super::{background, CodeMemory};
use cranelift_codegen::ir::condcodes::IntCC;
use cranelift_codegen::ir::{
    types, AbiParam, Block, BlockArg, InstBuilder, MemFlags, Type, UserFuncName, Value,
};
use cranelift_frontend::{FunctionBuilder, FunctionBuilderContext};
use cranelift_jit::{JITBuilder, JITModule};
use cranelift_module::{default_libcall_names, Linkage, Module, ModuleError};
use std::mem::offset_of;

/// Sentinel parent index indicating the element has no parent within the snapshot.
pub const NO_PARENT: u32 = crate::engine_constants::NO_PARENT;

const STEP_LIMIT: usize = crate::engine_constants::BATCH_STEP_LIMIT;
const ARM_LIMIT: usize = crate::engine_constants::BATCH_ARM_LIMIT;

/// Borrowed structure-of-arrays view over a contiguous DOM snapshot.
#[repr(C)]
pub struct SoaView {
    pub len: usize,
    pub handles: *const u32,
    pub parent_idx: *const u32,
    pub prev_sib_idx: *const u32,
    pub tag_id: *const u32,
    pub tag_id_u8: *const u8,
    pub class_bloom: *const u64,
    pub id_id: *const u32,
    pub child_index: *const u32,
    pub child_count: *const u32,
    pub class_bits: *const u64,
    pub class_bits_lo32: *const u32,
    pub attr_bloom: *const u64,
    pub attr_presence: *const u64,
    pub ancestor_bloom_lo: *const u32,
    pub ancestor_bloom_hi: *const u32,
    pub step_tag_id: *const u32,
    pub step_id_id: *const u32,
    pub step_class_pos: *const u64,
    pub step_class_neg: *const u64,
    pub step_attr_presence: *const u64,
}

/// Relationship between a right-hand compound and the compound to its left.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum BatchCombinator {
    Child,
    Descendant,
    Adjacent,
    GeneralSibling,
}

/// Parameters for an inline `:nth-child(an+b)` or `:nth-last-child(an+b)` check.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct BatchNth {
    pub a: i32,
    pub b: i32,
    pub from_last: bool,
}

/// One compound predicate in a right-to-left selector chain.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct BatchStep {
    pub has_tag_id: bool,
    pub has_id_id: bool,
    pub class_mask: u64,
    pub has_exact_pos_class: bool,
    pub has_exact_neg_class: bool,
    pub attr_mask: u64,
    pub has_attr_presence: bool,
    pub ancestor_bloom: u64,
    pub nth: Option<BatchNth>,
    pub combinator: Option<BatchCombinator>,
}

pub use crate::simd::{attr_bloom_bits, class_bloom_bits};

type BatchEntry = unsafe extern "C" fn(*const SoaView, usize, usize, *mut u32) -> usize;
type BatchFirstEntry = unsafe extern "C" fn(*const SoaView, usize, usize) -> usize;

/// Native batch-loop matcher operating directly over a [`SoaView`].
pub struct CompiledBatch {
    entry: BatchEntry,
    first_entry: BatchFirstEntry,
    _memory: CodeMemory,
}

/// Finalized batch-loop matcher whose allocation is kept on the compiler thread.
pub struct BackgroundBatch {
    entry: BatchEntry,
    first_entry: BatchFirstEntry,
    _lease: background::Lease,
}

impl CompiledBatch {
    /// Compiles a right-to-left slice of [`BatchStep`]s into a flat native loop.
    ///
    /// Returns `Ok(None)` if `steps` is empty, exceeds the step limit, has
    /// invalid combinator placement, or places `Child` after a `Descendant`
    /// step (which would require backtracking).
    ///
    /// # Errors
    ///
    /// Returns Cranelift's error when code generation fails.
    pub fn compile(steps: &[BatchStep]) -> Result<Option<Self>, Box<ModuleError>> {
        if !validate_batch_steps(steps) {
            return Ok(None);
        }
        Self::compile_arms(&[steps.to_vec()])
    }

    /// Compiles a union of selector arms into a single-pass, document-order,
    /// duplicate-free native loop.
    ///
    /// Returns `Ok(None)` if `arms` is empty, has more than 8 arms, exceeds 32
    /// total steps across all arms, or contains any arm failing [`validate_batch_steps`].
    ///
    /// # Errors
    ///
    /// Returns Cranelift's error when code generation fails.
    pub fn compile_arms(arms: &[Vec<BatchStep>]) -> Result<Option<Self>, Box<ModuleError>> {
        if arms.is_empty() || arms.len() > ARM_LIMIT {
            return Ok(None);
        }
        let mut total_steps = 0_usize;
        for arm in arms {
            if !validate_batch_steps(arm) {
                return Ok(None);
            }
            total_steps = total_steps.saturating_add(arm.len());
            if total_steps > STEP_LIMIT {
                return Ok(None);
            }
        }

        let mut memory = CodeMemory(Some(JITModule::new(JITBuilder::with_flags(
            &[("opt_level", "speed")],
            default_libcall_names(),
        )?)));
        let module = memory.0.as_mut().expect("module is initialized");
        let pointer = module.target_config().pointer_type();

        let mut context = module.make_context();
        let mut builder_context = FunctionBuilderContext::new();

        context
            .func
            .signature
            .params
            .extend([AbiParam::new(pointer); 4]);
        context.func.signature.returns.push(AbiParam::new(pointer));
        let filter_id =
            module.declare_function("batch_filter", Linkage::Local, &context.func.signature)?;
        context.func.name = UserFuncName::user(0, filter_id.as_u32());
        let builder = FunctionBuilder::new(&mut context.func, &mut builder_context);
        emit_batch_fn(builder, pointer, arms, false);
        module.define_function(filter_id, &mut context)?;
        module.clear_context(&mut context);

        context
            .func
            .signature
            .params
            .extend([AbiParam::new(pointer); 3]);
        context.func.signature.returns.push(AbiParam::new(pointer));
        let first_id =
            module.declare_function("batch_first", Linkage::Local, &context.func.signature)?;
        context.func.name = UserFuncName::user(0, first_id.as_u32());
        let builder = FunctionBuilder::new(&mut context.func, &mut builder_context);
        emit_batch_fn(builder, pointer, arms, true);
        module.define_function(first_id, &mut context)?;

        module.finalize_definitions()?;
        // SAFETY: The finalized `filter_id` entry uses the host C calling convention with
        // signature matching `BatchEntry`.
        let entry = unsafe {
            std::mem::transmute::<*const u8, BatchEntry>(module.get_finalized_function(filter_id))
        };
        // SAFETY: The finalized `first_id` entry uses the host C calling convention with
        // signature matching `BatchFirstEntry`.
        let first_entry = unsafe {
            std::mem::transmute::<*const u8, BatchFirstEntry>(
                module.get_finalized_function(first_id),
            )
        };
        Ok(Some(Self {
            entry,
            first_entry,
            _memory: memory,
        }))
    }

    /// Runs the native batch loop over `view`, writing matching handles into `out`.
    pub fn filter_into(&self, view: &SoaView, out: &mut Vec<u32>) {
        self.filter_range_into(view, 0, view.len, out);
    }

    /// Runs the native batch loop over `start..end` in `view`, writing matching handles into `out`.
    pub fn filter_range_into(&self, view: &SoaView, start: usize, end: usize, out: &mut Vec<u32>) {
        run_filter_range(self.entry, view, start, end, out);
    }

    /// Returns the first dense index in `start..end` matching the compiled steps.
    #[must_use]
    pub fn find_first_index(&self, view: &SoaView, start: usize, end: usize) -> Option<usize> {
        run_find_first(self.first_entry, view, start, end)
    }

    pub(super) fn background(&self, lease: background::Lease) -> BackgroundBatch {
        BackgroundBatch {
            entry: self.entry,
            first_entry: self.first_entry,
            _lease: lease,
        }
    }
}

impl BackgroundBatch {
    /// Runs the native batch loop over `view`, writing matching handles into `out`.
    pub fn filter_into(&self, view: &SoaView, out: &mut Vec<u32>) {
        self.filter_range_into(view, 0, view.len, out);
    }

    /// Runs the native batch loop over `start..end` in `view`, writing matching handles into `out`.
    pub fn filter_range_into(&self, view: &SoaView, start: usize, end: usize, out: &mut Vec<u32>) {
        run_filter_range(self.entry, view, start, end, out);
    }

    /// Returns the first dense index in `start..end` matching the compiled steps.
    #[must_use]
    pub fn find_first_index(&self, view: &SoaView, start: usize, end: usize) -> Option<usize> {
        run_find_first(self.first_entry, view, start, end)
    }
}

fn run_filter_range(
    entry: BatchEntry,
    view: &SoaView,
    start: usize,
    end: usize,
    out: &mut Vec<u32>,
) {
    let end = end.min(view.len);
    let start = start.min(end);
    out.clear();
    if start == end {
        return;
    }
    out.reserve(end - start);
    // SAFETY: `out` has capacity for at least `end - start` elements, which is the
    // maximum number of matches the loop over `start..end` can emit. `start <= end <= view.len`,
    // and `view` and all its slice pointers must be valid for `view.len` elements as required
    // by `SoaView`.
    let written = unsafe { entry(view, start, end, out.as_mut_ptr()) };
    debug_assert!(written <= end - start);
    // SAFETY: The JIT entry initialized `out[0..written]`.
    unsafe { out.set_len(written) };
}

fn run_find_first(
    first_entry: BatchFirstEntry,
    view: &SoaView,
    start: usize,
    end: usize,
) -> Option<usize> {
    let end = end.min(view.len);
    let start = start.min(end);
    if start == end {
        return None;
    }
    // SAFETY: `start < end <= view.len`, and `view` and all its slice pointers
    // must be valid for `view.len` elements as required by `SoaView`.
    let found = unsafe { first_entry(view, start, end) };
    debug_assert!((start..=end).contains(&found));
    (found < end).then_some(found)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ChainPhase {
    Subject,
    DirectPrefix,
    DescendantTail,
    GeneralSiblingTail,
}

impl ChainPhase {
    fn transition(self, combinator: Option<BatchCombinator>) -> Option<Self> {
        match (self, combinator) {
            (Self::Subject, None) => Some(Self::DirectPrefix),
            (Self::DirectPrefix, Some(BatchCombinator::Child | BatchCombinator::Adjacent)) => {
                Some(Self::DirectPrefix)
            }
            (Self::DirectPrefix | Self::DescendantTail, Some(BatchCombinator::Descendant)) => {
                Some(Self::DescendantTail)
            }
            (
                Self::DirectPrefix | Self::GeneralSiblingTail,
                Some(BatchCombinator::GeneralSibling),
            ) => Some(Self::GeneralSiblingTail),
            _ => None,
        }
    }
}

/// Returns whether `steps` forms a valid right-to-left batch selector chain.
#[must_use]
pub fn validate_batch_steps(steps: &[BatchStep]) -> bool {
    !steps.is_empty()
        && steps.len() <= STEP_LIMIT
        && steps
            .iter()
            .try_fold(ChainPhase::Subject, |phase, step| {
                phase.transition(step.combinator)
            })
            .is_some()
}

struct SoaPointers {
    handles: Option<Value>,
    parent_idx: Option<Value>,
    prev_sib_idx: Option<Value>,
    tag_id: Option<Value>,
    tag_id_u8: Option<Value>,
    id_id: Option<Value>,
    class_bloom: Option<Value>,
    class_bits: Option<Value>,
    class_bits_lo32: Option<Value>,
    attr_bloom: Option<Value>,
    attr_presence: Option<Value>,
    ancestor_bloom_lo: Option<Value>,
    ancestor_bloom_hi: Option<Value>,
    child_index: Option<Value>,
    child_count: Option<Value>,
}

#[derive(Clone, Copy)]
struct StepValues {
    tag_id: Option<Value>,
    id_id: Option<Value>,
    pos_mask: Option<Value>,
    pos_is_zero: Option<Value>,
    neg_mask: Option<Value>,
    attr_presence: Option<Value>,
}

fn load_opt_ptr(
    builder: &mut FunctionBuilder<'_>,
    pointer: Type,
    flags: MemFlags,
    view_ptr: Value,
    offset: usize,
    needed: bool,
) -> Option<Value> {
    needed.then(|| builder.ins().load(pointer, flags, view_ptr, offset as i32))
}

fn load_step_values(
    builder: &mut FunctionBuilder<'_>,
    flags: MemFlags,
    ty: Type,
    elem_bytes: usize,
    array_ptr: Option<Value>,
    steps: &[&BatchStep],
    pred: impl Fn(&BatchStep) -> bool,
) -> Vec<Option<Value>> {
    steps
        .iter()
        .enumerate()
        .map(|(step_idx, step)| {
            pred(step).then(|| {
                let ptr = array_ptr.expect("step array pointer loaded when step requires it");
                builder
                    .ins()
                    .load(ty, flags, ptr, (step_idx * elem_bytes) as i32)
            })
        })
        .collect()
}

fn emit_batch_fn(
    mut builder: FunctionBuilder<'_>,
    pointer: Type,
    arms: &[Vec<BatchStep>],
    first_only: bool,
) {
    let flags = MemFlags::trusted();

    let entry = builder.create_block();
    builder.append_block_params_for_function_params(entry);
    builder.switch_to_block(entry);

    let (view_ptr, start, end, out_ptr) = {
        let params = builder.block_params(entry);
        (
            params[0],
            params[1],
            params[2],
            (!first_only).then(|| params[3]),
        )
    };

    let flat_steps: Vec<&BatchStep> = arms.iter().flat_map(|arm| arm.iter()).collect();
    let need_parent = flat_steps.iter().any(|step| {
        matches!(
            step.combinator,
            Some(BatchCombinator::Child | BatchCombinator::Descendant)
        )
    });
    let need_prev_sib = flat_steps.iter().any(|step| {
        matches!(
            step.combinator,
            Some(BatchCombinator::Adjacent | BatchCombinator::GeneralSibling)
        )
    });
    let need_tag = flat_steps.iter().any(|step| step.has_tag_id);
    let need_id = flat_steps.iter().any(|step| step.has_id_id);
    let need_bloom = flat_steps.iter().any(|step| step.class_mask != 0);
    let need_exact_pos = flat_steps.iter().any(|step| step.has_exact_pos_class);
    let need_exact_neg = flat_steps.iter().any(|step| step.has_exact_neg_class);
    let need_class_bits = need_exact_pos || need_exact_neg;
    let need_attr_bloom = flat_steps.iter().any(|step| step.attr_mask != 0);
    let need_attr_presence = flat_steps.iter().any(|step| step.has_attr_presence);
    let need_anc_bloom_lo = flat_steps
        .iter()
        .any(|step| (step.ancestor_bloom as u32) != 0);
    let need_anc_bloom_hi = flat_steps
        .iter()
        .any(|step| ((step.ancestor_bloom >> 32) as u32) != 0);
    let need_child_index = flat_steps.iter().any(|step| step.nth.is_some());
    let need_child_count = flat_steps
        .iter()
        .any(|step| step.nth.is_some_and(|nth| nth.from_last));
    let single_subject = (arms.len() == 1).then(|| &arms[0][0]);
    let can_try_i8x16 = single_subject.is_some_and(|s| s.has_tag_id && !s.has_id_id);
    let can_try_cls32_simd = single_subject.is_some_and(|s| s.has_exact_pos_class);

    let soa = SoaPointers {
        handles: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, handles),
            !first_only,
        ),
        parent_idx: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, parent_idx),
            need_parent,
        ),
        prev_sib_idx: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, prev_sib_idx),
            need_prev_sib,
        ),
        tag_id: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, tag_id),
            need_tag,
        ),
        tag_id_u8: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, tag_id_u8),
            can_try_i8x16,
        ),
        id_id: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, id_id),
            need_id,
        ),
        class_bloom: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, class_bloom),
            need_bloom,
        ),
        class_bits: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, class_bits),
            need_class_bits,
        ),
        class_bits_lo32: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, class_bits_lo32),
            can_try_cls32_simd,
        ),
        attr_bloom: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, attr_bloom),
            need_attr_bloom,
        ),
        attr_presence: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, attr_presence),
            need_attr_presence,
        ),
        ancestor_bloom_lo: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, ancestor_bloom_lo),
            need_anc_bloom_lo,
        ),
        ancestor_bloom_hi: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, ancestor_bloom_hi),
            need_anc_bloom_hi,
        ),
        child_index: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, child_index),
            need_child_index,
        ),
        child_count: load_opt_ptr(
            &mut builder,
            pointer,
            flags,
            view_ptr,
            offset_of!(SoaView, child_count),
            need_child_count,
        ),
    };

    let step_tag_id_ptr = load_opt_ptr(
        &mut builder,
        pointer,
        flags,
        view_ptr,
        offset_of!(SoaView, step_tag_id),
        need_tag,
    );
    let step_id_id_ptr = load_opt_ptr(
        &mut builder,
        pointer,
        flags,
        view_ptr,
        offset_of!(SoaView, step_id_id),
        need_id,
    );
    let step_class_pos_ptr = load_opt_ptr(
        &mut builder,
        pointer,
        flags,
        view_ptr,
        offset_of!(SoaView, step_class_pos),
        need_exact_pos,
    );
    let step_class_neg_ptr = load_opt_ptr(
        &mut builder,
        pointer,
        flags,
        view_ptr,
        offset_of!(SoaView, step_class_neg),
        need_exact_neg,
    );
    let step_attr_presence_ptr = load_opt_ptr(
        &mut builder,
        pointer,
        flags,
        view_ptr,
        offset_of!(SoaView, step_attr_presence),
        need_attr_presence,
    );
    let step_tag_ids = load_step_values(
        &mut builder,
        flags,
        types::I32,
        4,
        step_tag_id_ptr,
        &flat_steps,
        |s| s.has_tag_id,
    );
    let step_id_ids = load_step_values(
        &mut builder,
        flags,
        types::I32,
        4,
        step_id_id_ptr,
        &flat_steps,
        |s| s.has_id_id,
    );
    let step_pos_masks = load_step_values(
        &mut builder,
        flags,
        types::I64,
        8,
        step_class_pos_ptr,
        &flat_steps,
        |s| s.has_exact_pos_class,
    );
    let step_neg_masks = load_step_values(
        &mut builder,
        flags,
        types::I64,
        8,
        step_class_neg_ptr,
        &flat_steps,
        |s| s.has_exact_neg_class,
    );
    let step_attr_presences = load_step_values(
        &mut builder,
        flags,
        types::I64,
        8,
        step_attr_presence_ptr,
        &flat_steps,
        |s| s.has_attr_presence,
    );
    let step_pos_is_zero: Vec<Option<Value>> = step_pos_masks
        .iter()
        .zip(flat_steps.iter())
        .map(|(pos_opt, step)| {
            if step.class_mask != 0 {
                pos_opt.map(|pos| builder.ins().icmp_imm(IntCC::Equal, pos, 0))
            } else {
                None
            }
        })
        .collect();

    // 16-wide I8X16 `tag_id_u8` prefilter OR 4-wide I32X4 SIMD subject prefilter
    // (`tag_id`, `id_id`, `class_bits_lo32`, `ancestor_bloom`).
    let simd_tag_splat = single_subject
        .filter(|s| s.has_tag_id)
        .and_then(|_| step_tag_ids[0])
        .map(|v| builder.ins().splat(types::I32X4, v));
    let simd_id_splat = single_subject
        .filter(|s| s.has_id_id)
        .and_then(|_| step_id_ids[0])
        .map(|v| builder.ins().splat(types::I32X4, v));
    let simd_anc_lo_splat = single_subject
        .map(|s| s.ancestor_bloom as u32)
        .filter(|&lo| lo != 0)
        .map(|lo| {
            let c = builder.ins().iconst(types::I32, i64::from(lo as i32));
            builder.ins().splat(types::I32X4, c)
        });
    let simd_anc_hi_splat = single_subject
        .map(|s| (s.ancestor_bloom >> 32) as u32)
        .filter(|&hi| hi != 0)
        .map(|hi| {
            let c = builder.ins().iconst(types::I32, i64::from(hi as i32));
            builder.ins().splat(types::I32X4, c)
        });
    let simd_cls32_splat = if can_try_cls32_simd {
        step_pos_masks[0].map(|pos64| {
            let lo32 = builder.ins().ireduce(types::I32, pos64);
            builder.ins().splat(types::I32X4, lo32)
        })
    } else {
        None
    };
    let use_simd_prefilter = simd_tag_splat.is_some()
        || simd_id_splat.is_some()
        || simd_anc_lo_splat.is_some()
        || simd_anc_hi_splat.is_some()
        || simd_cls32_splat.is_some();

    let loop_header = builder.create_block();
    builder.append_block_param(loop_header, pointer); // i
    builder.append_block_param(loop_header, pointer); // batch_end
    if !first_only {
        builder.append_block_param(loop_header, pointer); // count
    }

    let simd_header = use_simd_prefilter.then(|| {
        let blk = builder.create_block();
        builder.append_block_param(blk, pointer); // i
        if !first_only {
            builder.append_block_param(blk, pointer); // count
        }
        blk
    });

    let loop_body = builder.create_block();
    let match_block = builder.create_block();
    let next_i = builder.create_block();
    let exit = builder.create_block();
    if !first_only {
        builder.append_block_param(exit, pointer);
    }

    if let Some(simd_blk) = simd_header {
        // Compute runtime flags for optional fast paths (`I8X16` when `tag_id_u8 != null && tag < 255`,
        // `class_bits_lo32` when `ptr != null && pos != 0 && (pos >> 32) == 0`).
        let i8x16_enabled = if can_try_i8x16 {
            let ptr_u8 = soa.tag_id_u8.expect("tag_id_u8 loaded");
            let tag_v = step_tag_ids[0].expect("step_tag_ids[0]");
            let ptr_ok = builder.ins().icmp_imm(IntCC::NotEqual, ptr_u8, 0);
            let tag_ok = builder.ins().icmp_imm(IntCC::UnsignedLessThan, tag_v, 255);
            Some(builder.ins().band(ptr_ok, tag_ok))
        } else {
            None
        };
        let tag_u8_splat = if can_try_i8x16 {
            let tag_v = step_tag_ids[0].expect("step_tag_ids[0]");
            let t8 = builder.ins().ireduce(types::I8, tag_v);
            Some(builder.ins().splat(types::I8X16, t8))
        } else {
            None
        };
        let cls32_enabled = if can_try_cls32_simd {
            let ptr_cls = soa.class_bits_lo32.expect("class_bits_lo32 loaded");
            let pos64 = step_pos_masks[0].expect("step_pos_masks[0]");
            let ptr_ok = builder.ins().icmp_imm(IntCC::NotEqual, ptr_cls, 0);
            let pos_nz = builder.ins().icmp_imm(IntCC::NotEqual, pos64, 0);
            let hi = builder.ins().ushr_imm(pos64, 32);
            let hi_z = builder.ins().icmp_imm(IntCC::Equal, hi, 0);
            let t = builder.ins().band(ptr_ok, pos_nz);
            Some(builder.ins().band(t, hi_z))
        } else {
            None
        };

        if first_only {
            builder.ins().jump(simd_blk, &[BlockArg::Value(start)]);
        } else {
            let zero = builder.ins().iconst(pointer, 0);
            builder
                .ins()
                .jump(simd_blk, &[BlockArg::Value(start), BlockArg::Value(zero)]);
        }

        builder.switch_to_block(simd_blk);
        let si = builder.block_params(simd_blk)[0];
        let scount = (!first_only).then(|| builder.block_params(simd_blk)[1]);
        let rem = builder.ins().isub(end, si);
        let simd_tail = builder.create_block();
        let simd4_check = builder.create_block();

        if let (Some(use_u8), Some(u8_splat)) = (i8x16_enabled, tag_u8_splat) {
            let can_vec16 = builder
                .ins()
                .icmp_imm(IntCC::UnsignedGreaterThanOrEqual, rem, 16);
            let do_16 = builder.ins().band(use_u8, can_vec16);
            let simd16_body = builder.create_block();
            builder
                .ins()
                .brif(do_16, simd16_body, &[], simd4_check, &[]);

            builder.switch_to_block(simd16_body);
            let unaligned_flags = MemFlags::new().with_notrap();
            let ptr_u8 = soa.tag_id_u8.expect("tag_id_u8 loaded");
            let addr = builder.ins().iadd(ptr_u8, si);
            let vec16 = builder.ins().load(types::I8X16, unaligned_flags, addr, 0);
            let cmp16 = builder.ins().icmp(IntCC::Equal, vec16, u8_splat);
            let any16 = builder.ins().vany_true(cmp16);
            let next16 = builder.ins().iadd_imm(si, 16);
            if let Some(sc) = scount {
                builder.ins().brif(
                    any16,
                    loop_header,
                    &[
                        BlockArg::Value(si),
                        BlockArg::Value(next16),
                        BlockArg::Value(sc),
                    ],
                    simd_blk,
                    &[BlockArg::Value(next16), BlockArg::Value(sc)],
                );
            } else {
                builder.ins().brif(
                    any16,
                    loop_header,
                    &[BlockArg::Value(si), BlockArg::Value(next16)],
                    simd_blk,
                    &[BlockArg::Value(next16)],
                );
            }
        } else {
            builder.ins().jump(simd4_check, &[]);
        }

        builder.switch_to_block(simd4_check);
        let can_vec = builder
            .ins()
            .icmp_imm(IntCC::UnsignedGreaterThanOrEqual, rem, 4);
        let can_vec_eff = if simd_tag_splat.is_none()
            && simd_id_splat.is_none()
            && simd_anc_lo_splat.is_none()
            && simd_anc_hi_splat.is_none()
        {
            // Only `class_bits_lo32` SIMD is active; gate on `cls32_enabled`.
            let c_en = cls32_enabled.expect("cls32_enabled");
            builder.ins().band(can_vec, c_en)
        } else {
            can_vec
        };
        let simd_body = builder.create_block();
        builder
            .ins()
            .brif(can_vec_eff, simd_body, &[], simd_tail, &[]);

        builder.switch_to_block(simd_body);
        let off = builder.ins().ishl_imm(si, 2);
        let mut combined: Option<Value> = None;
        let unaligned_flags = MemFlags::new().with_notrap();

        if let Some(tag_splat) = simd_tag_splat {
            let ptr = soa.tag_id.expect("tag_id loaded");
            let addr = builder.ins().iadd(ptr, off);
            let vec = builder.ins().load(types::I32X4, unaligned_flags, addr, 0);
            let cmp = builder.ins().icmp(IntCC::Equal, vec, tag_splat);
            combined = Some(cmp);
        }
        if let Some(id_splat) = simd_id_splat {
            let ptr = soa.id_id.expect("id_id loaded");
            let addr = builder.ins().iadd(ptr, off);
            let vec = builder.ins().load(types::I32X4, unaligned_flags, addr, 0);
            let cmp = builder.ins().icmp(IntCC::Equal, vec, id_splat);
            combined = Some(match combined {
                Some(prev) => builder.ins().band(prev, cmp),
                None => cmp,
            });
        }
        if let Some(lo_splat) = simd_anc_lo_splat {
            let ptr = soa.ancestor_bloom_lo.expect("ancestor_bloom_lo loaded");
            let addr = builder.ins().iadd(ptr, off);
            let vec = builder.ins().load(types::I32X4, unaligned_flags, addr, 0);
            let masked = builder.ins().band(vec, lo_splat);
            let cmp = builder.ins().icmp(IntCC::Equal, masked, lo_splat);
            combined = Some(match combined {
                Some(prev) => builder.ins().band(prev, cmp),
                None => cmp,
            });
        }
        if let Some(hi_splat) = simd_anc_hi_splat {
            let ptr = soa.ancestor_bloom_hi.expect("ancestor_bloom_hi loaded");
            let addr = builder.ins().iadd(ptr, off);
            let vec = builder.ins().load(types::I32X4, unaligned_flags, addr, 0);
            let masked = builder.ins().band(vec, hi_splat);
            let cmp = builder.ins().icmp(IntCC::Equal, masked, hi_splat);
            combined = Some(match combined {
                Some(prev) => builder.ins().band(prev, cmp),
                None => cmp,
            });
        }
        if let (Some(cls_splat), Some(cls_en)) = (simd_cls32_splat, cls32_enabled) {
            let ptr = soa.class_bits_lo32.expect("class_bits_lo32 loaded");
            if let Some(prev) = combined {
                let do_cls = builder.create_block();
                let merge_cls = builder.create_block();
                builder.append_block_param(merge_cls, types::I32X4);
                builder
                    .ins()
                    .brif(cls_en, do_cls, &[], merge_cls, &[BlockArg::Value(prev)]);
                builder.switch_to_block(do_cls);
                let addr = builder.ins().iadd(ptr, off);
                let vec = builder.ins().load(types::I32X4, unaligned_flags, addr, 0);
                let masked = builder.ins().band(vec, cls_splat);
                let cmp = builder.ins().icmp(IntCC::Equal, masked, cls_splat);
                let both = builder.ins().band(prev, cmp);
                builder.ins().jump(merge_cls, &[BlockArg::Value(both)]);
                builder.switch_to_block(merge_cls);
                combined = Some(builder.block_params(merge_cls)[0]);
            } else {
                let addr = builder.ins().iadd(ptr, off);
                let vec = builder.ins().load(types::I32X4, unaligned_flags, addr, 0);
                let masked = builder.ins().band(vec, cls_splat);
                let cmp = builder.ins().icmp(IntCC::Equal, masked, cls_splat);
                combined = Some(cmp);
            }
        }

        let any_hit = builder
            .ins()
            .vany_true(combined.expect("at least one SIMD predicate"));
        let next_chunk = builder.ins().iadd_imm(si, 4);
        if let Some(sc) = scount {
            builder.ins().brif(
                any_hit,
                loop_header,
                &[
                    BlockArg::Value(si),
                    BlockArg::Value(next_chunk),
                    BlockArg::Value(sc),
                ],
                simd_blk,
                &[BlockArg::Value(next_chunk), BlockArg::Value(sc)],
            );
        } else {
            builder.ins().brif(
                any_hit,
                loop_header,
                &[BlockArg::Value(si), BlockArg::Value(next_chunk)],
                simd_blk,
                &[BlockArg::Value(next_chunk)],
            );
        }

        builder.switch_to_block(simd_tail);
        let has_tail = builder.ins().icmp(IntCC::UnsignedLessThan, si, end);
        if let Some(sc) = scount {
            builder.ins().brif(
                has_tail,
                loop_header,
                &[
                    BlockArg::Value(si),
                    BlockArg::Value(end),
                    BlockArg::Value(sc),
                ],
                exit,
                &[BlockArg::Value(sc)],
            );
        } else {
            builder.ins().brif(
                has_tail,
                loop_header,
                &[BlockArg::Value(si), BlockArg::Value(end)],
                exit,
                &[],
            );
        }
    } else if first_only {
        builder
            .ins()
            .jump(loop_header, &[BlockArg::Value(start), BlockArg::Value(end)]);
    } else {
        let zero = builder.ins().iconst(pointer, 0);
        builder.ins().jump(
            loop_header,
            &[
                BlockArg::Value(start),
                BlockArg::Value(end),
                BlockArg::Value(zero),
            ],
        );
    }

    builder.switch_to_block(loop_header);
    let i = builder.block_params(loop_header)[0];
    let batch_end = builder.block_params(loop_header)[1];
    let count = (!first_only).then(|| builder.block_params(loop_header)[2]);
    let has_more = builder.ins().icmp(IntCC::UnsignedLessThan, i, batch_end);
    if let Some(simd_blk) = simd_header {
        let chunk_done = builder.create_block();
        builder
            .ins()
            .brif(has_more, loop_body, &[], chunk_done, &[]);
        builder.switch_to_block(chunk_done);
        let more_after = builder.ins().icmp(IntCC::UnsignedLessThan, batch_end, end);
        if let Some(count) = count {
            builder.ins().brif(
                more_after,
                simd_blk,
                &[BlockArg::Value(batch_end), BlockArg::Value(count)],
                exit,
                &[BlockArg::Value(count)],
            );
        } else {
            builder.ins().brif(
                more_after,
                simd_blk,
                &[BlockArg::Value(batch_end)],
                exit,
                &[],
            );
        }
    } else if let Some(count) = count {
        builder
            .ins()
            .brif(has_more, loop_body, &[], exit, &[BlockArg::Value(count)]);
    } else {
        builder.ins().brif(has_more, loop_body, &[], exit, &[]);
    }

    builder.switch_to_block(loop_body);
    let arm_blocks: Vec<Block> = (0..arms.len()).map(|_| builder.create_block()).collect();
    builder.ins().jump(arm_blocks[0], &[]);

    let mut flat_base = 0_usize;
    for (arm_idx, arm) in arms.iter().enumerate() {
        builder.switch_to_block(arm_blocks[arm_idx]);
        let fail_block = if arm_idx + 1 < arms.len() {
            arm_blocks[arm_idx + 1]
        } else {
            next_i
        };
        let mut cur = i;
        for (local_idx, step) in arm.iter().enumerate() {
            let flat_idx = flat_base + local_idx;
            let values = StepValues {
                tag_id: step_tag_ids[flat_idx],
                id_id: step_id_ids[flat_idx],
                pos_mask: step_pos_masks[flat_idx],
                pos_is_zero: step_pos_is_zero[flat_idx],
                neg_mask: step_neg_masks[flat_idx],
                attr_presence: step_attr_presences[flat_idx],
            };
            if local_idx == 0 {
                emit_check_compound(
                    &mut builder,
                    flags,
                    &soa,
                    cur,
                    step,
                    values,
                    fail_block,
                    &[],
                );
            } else {
                match step.combinator.expect("validated combinator") {
                    BatchCombinator::Child => {
                        let p = emit_load_link(
                            &mut builder,
                            pointer,
                            flags,
                            soa.parent_idx
                                .expect("parent_idx loaded when a step uses Child"),
                            cur,
                            fail_block,
                        );
                        emit_check_compound(
                            &mut builder,
                            flags,
                            &soa,
                            p,
                            step,
                            values,
                            fail_block,
                            &[],
                        );
                        cur = p;
                    }
                    BatchCombinator::Descendant => {
                        let anc_loop = builder.create_block();
                        builder.append_block_param(anc_loop, pointer);
                        builder.ins().jump(anc_loop, &[BlockArg::Value(cur)]);

                        builder.switch_to_block(anc_loop);
                        let anc_cur = builder.block_params(anc_loop)[0];
                        let p = emit_load_link(
                            &mut builder,
                            pointer,
                            flags,
                            soa.parent_idx
                                .expect("parent_idx loaded when a step uses Descendant"),
                            anc_cur,
                            fail_block,
                        );
                        emit_check_compound(
                            &mut builder,
                            flags,
                            &soa,
                            p,
                            step,
                            values,
                            anc_loop,
                            &[BlockArg::Value(p)],
                        );
                        cur = p;
                    }
                    BatchCombinator::Adjacent => {
                        let s = emit_load_link(
                            &mut builder,
                            pointer,
                            flags,
                            soa.prev_sib_idx
                                .expect("prev_sib_idx loaded when a step uses Adjacent"),
                            cur,
                            fail_block,
                        );
                        emit_check_compound(
                            &mut builder,
                            flags,
                            &soa,
                            s,
                            step,
                            values,
                            fail_block,
                            &[],
                        );
                        cur = s;
                    }
                    BatchCombinator::GeneralSibling => {
                        let sib_loop = builder.create_block();
                        builder.append_block_param(sib_loop, pointer);
                        builder.ins().jump(sib_loop, &[BlockArg::Value(cur)]);

                        builder.switch_to_block(sib_loop);
                        let sib_cur = builder.block_params(sib_loop)[0];
                        let s = emit_load_link(
                            &mut builder,
                            pointer,
                            flags,
                            soa.prev_sib_idx
                                .expect("prev_sib_idx loaded when a step uses GeneralSibling"),
                            sib_cur,
                            fail_block,
                        );
                        emit_check_compound(
                            &mut builder,
                            flags,
                            &soa,
                            s,
                            step,
                            values,
                            sib_loop,
                            &[BlockArg::Value(s)],
                        );
                        cur = s;
                    }
                }
            }
        }
        builder.ins().jump(match_block, &[]);
        flat_base += arm.len();
    }

    builder.switch_to_block(match_block);
    if first_only {
        // An arm matched: return the first matching dense index immediately.
        builder.ins().return_(&[i]);
    } else {
        let handles_ptr = soa
            .handles
            .expect("handles loaded when collecting matched handles");
        let out_ptr = out_ptr.expect("out_ptr passed when collecting matched handles");
        let count = count.expect("count tracked when collecting matched handles");

        // An arm matched: append `handles[i]` to `out[count]`.
        let handle_off = builder.ins().ishl_imm(i, 2);
        let handle_addr = builder.ins().iadd(handles_ptr, handle_off);
        let handle = builder.ins().load(types::I32, flags, handle_addr, 0);

        let out_off = builder.ins().ishl_imm(count, 2);
        let out_addr = builder.ins().iadd(out_ptr, out_off);
        builder.ins().store(flags, handle, out_addr, 0);

        let next_count = builder.ins().iadd_imm(count, 1);
        let inc_i = builder.ins().iadd_imm(i, 1);
        builder.ins().jump(
            loop_header,
            &[
                BlockArg::Value(inc_i),
                BlockArg::Value(batch_end),
                BlockArg::Value(next_count),
            ],
        );
    }

    builder.switch_to_block(next_i);
    let inc_i_fail = builder.ins().iadd_imm(i, 1);
    if let Some(count) = count {
        builder.ins().jump(
            loop_header,
            &[
                BlockArg::Value(inc_i_fail),
                BlockArg::Value(batch_end),
                BlockArg::Value(count),
            ],
        );
    } else {
        builder.ins().jump(
            loop_header,
            &[BlockArg::Value(inc_i_fail), BlockArg::Value(batch_end)],
        );
    }

    builder.switch_to_block(exit);
    if first_only {
        builder.ins().return_(&[end]);
    } else {
        let total = builder.block_params(exit)[0];
        builder.ins().return_(&[total]);
    }

    builder.seal_all_blocks();
    builder.finalize();
}

fn emit_load_link(
    builder: &mut FunctionBuilder<'_>,
    pointer: Type,
    flags: MemFlags,
    link_ptr: Value,
    node: Value,
    no_link_block: Block,
) -> Value {
    let p_off = builder.ins().ishl_imm(node, 2);
    let p_addr = builder.ins().iadd(link_ptr, p_off);
    let p32 = builder.ins().load(types::I32, flags, p_addr, 0);
    let sentinel = builder
        .ins()
        .iconst(types::I32, i64::from(NO_PARENT as i32));
    let is_valid = builder.ins().icmp(IntCC::NotEqual, p32, sentinel);
    let have_link = builder.create_block();
    builder
        .ins()
        .brif(is_valid, have_link, &[], no_link_block, &[]);
    builder.switch_to_block(have_link);
    if pointer == types::I32 {
        p32
    } else {
        builder.ins().uextend(pointer, p32)
    }
}

fn emit_check_u32_eq(
    builder: &mut FunctionBuilder<'_>,
    flags: MemFlags,
    array_ptr: Value,
    node: Value,
    expected_val: Value,
    fail_block: Block,
    fail_args: &[BlockArg],
) {
    let off = builder.ins().ishl_imm(node, 2);
    let addr = builder.ins().iadd(array_ptr, off);
    let actual = builder.ins().load(types::I32, flags, addr, 0);
    let ok = builder.ins().icmp(IntCC::Equal, actual, expected_val);
    let pass = builder.create_block();
    builder.ins().brif(ok, pass, &[], fail_block, fail_args);
    builder.switch_to_block(pass);
}

fn emit_check_nth(
    builder: &mut FunctionBuilder<'_>,
    flags: MemFlags,
    soa: &SoaPointers,
    node: Value,
    nth: BatchNth,
    fail_block: Block,
    fail_args: &[BlockArg],
) {
    let child_index_ptr = soa
        .child_index
        .expect("child_index loaded when a step uses nth");
    let off = builder.ins().ishl_imm(node, 2);
    let idx_addr = builder.ins().iadd(child_index_ptr, off);
    let mut idx32 = builder.ins().load(types::I32, flags, idx_addr, 0);

    if nth.from_last {
        let child_count_ptr = soa
            .child_count
            .expect("child_count loaded when a step uses from_last nth");
        let cnt_addr = builder.ins().iadd(child_count_ptr, off);
        let cnt32 = builder.ins().load(types::I32, flags, cnt_addr, 0);
        let diff32 = builder.ins().isub(cnt32, idx32);
        idx32 = builder.ins().iadd_imm(diff32, 1);
    }

    let idx = builder.ins().uextend(types::I64, idx32);
    let a64 = i64::from(nth.a);
    let b64 = i64::from(nth.b);

    if a64 == 0 {
        let b_val = builder.ins().iconst(types::I64, b64);
        let ok = builder.ins().icmp(IntCC::Equal, idx, b_val);
        let pass = builder.create_block();
        builder.ins().brif(ok, pass, &[], fail_block, fail_args);
        builder.switch_to_block(pass);
        return;
    }

    let b_val = builder.ins().iconst(types::I64, b64);
    let (a_pos, d) = if a64 > 0 {
        (a64, builder.ins().isub(idx, b_val))
    } else {
        (-a64, builder.ins().isub(b_val, idx))
    };

    let ge_zero = builder
        .ins()
        .icmp_imm(IntCC::SignedGreaterThanOrEqual, d, 0);
    if a_pos == 1 {
        let pass = builder.create_block();
        builder
            .ins()
            .brif(ge_zero, pass, &[], fail_block, fail_args);
        builder.switch_to_block(pass);
        return;
    }

    let check_rem = builder.create_block();
    builder
        .ins()
        .brif(ge_zero, check_rem, &[], fail_block, fail_args);
    builder.switch_to_block(check_rem);

    let rem_zero = if (a_pos as u64).is_power_of_two() {
        let masked = builder.ins().band_imm(d, a_pos - 1);
        builder.ins().icmp_imm(IntCC::Equal, masked, 0)
    } else {
        let a_val = builder.ins().iconst(types::I64, a_pos);
        let rem = builder.ins().urem(d, a_val);
        builder.ins().icmp_imm(IntCC::Equal, rem, 0)
    };
    let pass = builder.create_block();
    builder
        .ins()
        .brif(rem_zero, pass, &[], fail_block, fail_args);
    builder.switch_to_block(pass);
}

fn emit_brif_mask_eq(
    builder: &mut FunctionBuilder<'_>,
    actual: Value,
    mask: Value,
    expect_zero: bool,
    fail_block: Block,
    fail_args: &[BlockArg],
) {
    let masked = builder.ins().band(actual, mask);
    let ok = if expect_zero {
        builder.ins().icmp_imm(IntCC::Equal, masked, 0)
    } else {
        builder.ins().icmp(IntCC::Equal, masked, mask)
    };
    let pass = builder.create_block();
    builder.ins().brif(ok, pass, &[], fail_block, fail_args);
    builder.switch_to_block(pass);
}

fn emit_check_u64_bloom(
    builder: &mut FunctionBuilder<'_>,
    flags: MemFlags,
    array_ptr: Value,
    node: Value,
    expected_mask: u64,
    fail_block: Block,
    fail_args: &[BlockArg],
) {
    let off = builder.ins().ishl_imm(node, 3);
    let addr = builder.ins().iadd(array_ptr, off);
    let actual = builder.ins().load(types::I64, flags, addr, 0);
    let mask = builder.ins().iconst(types::I64, expected_mask as i64);
    emit_brif_mask_eq(builder, actual, mask, false, fail_block, fail_args);
}

#[allow(clippy::too_many_arguments)]
fn emit_check_compound(
    builder: &mut FunctionBuilder<'_>,
    flags: MemFlags,
    soa: &SoaPointers,
    node: Value,
    step: &BatchStep,
    values: StepValues,
    fail_block: Block,
    fail_args: &[BlockArg],
) {
    if let Some(expected_id) = values.id_id {
        let id_ptr = soa.id_id.expect("id_id loaded when a step uses has_id_id");
        emit_check_u32_eq(
            builder,
            flags,
            id_ptr,
            node,
            expected_id,
            fail_block,
            fail_args,
        );
    }

    if let Some(expected_tag) = values.tag_id {
        let tag_ptr = soa
            .tag_id
            .expect("tag_id loaded when a step uses has_tag_id");
        emit_check_u32_eq(
            builder,
            flags,
            tag_ptr,
            node,
            expected_tag,
            fail_block,
            fail_args,
        );
    }

    if values.pos_mask.is_some() || values.neg_mask.is_some() {
        let class_bits_ptr = soa
            .class_bits
            .expect("class_bits loaded when a step uses exact class masks");
        let bits_off = builder.ins().ishl_imm(node, 3);
        let bits_addr = builder.ins().iadd(class_bits_ptr, bits_off);
        let actual_bits = builder.ins().load(types::I64, flags, bits_addr, 0);
        if let Some(pos) = values.pos_mask {
            emit_brif_mask_eq(builder, actual_bits, pos, false, fail_block, fail_args);
        }
        if let Some(neg) = values.neg_mask {
            emit_brif_mask_eq(builder, actual_bits, neg, true, fail_block, fail_args);
        }
    }

    if step.class_mask != 0 {
        let bloom_ptr = soa
            .class_bloom
            .expect("class_bloom loaded when a step uses class_mask");
        if let Some(pos_is_zero) = values.pos_is_zero {
            let check_bloom = builder.create_block();
            let after_bloom = builder.create_block();
            builder
                .ins()
                .brif(pos_is_zero, check_bloom, &[], after_bloom, &[]);
            builder.switch_to_block(check_bloom);
            emit_check_u64_bloom(
                builder,
                flags,
                bloom_ptr,
                node,
                step.class_mask,
                fail_block,
                fail_args,
            );
            builder.ins().jump(after_bloom, &[]);
            builder.switch_to_block(after_bloom);
        } else {
            emit_check_u64_bloom(
                builder,
                flags,
                bloom_ptr,
                node,
                step.class_mask,
                fail_block,
                fail_args,
            );
        }
    }

    if step.ancestor_bloom != 0 {
        let lo = step.ancestor_bloom as u32;
        if lo != 0 {
            let ptr = soa
                .ancestor_bloom_lo
                .expect("ancestor_bloom_lo loaded when step uses ancestor_bloom");
            let off = builder.ins().ishl_imm(node, 2);
            let addr = builder.ins().iadd(ptr, off);
            let actual = builder.ins().load(types::I32, flags, addr, 0);
            let mask = builder.ins().iconst(types::I32, i64::from(lo as i32));
            emit_brif_mask_eq(builder, actual, mask, false, fail_block, fail_args);
        }
        let hi = (step.ancestor_bloom >> 32) as u32;
        if hi != 0 {
            let ptr = soa
                .ancestor_bloom_hi
                .expect("ancestor_bloom_hi loaded when step uses ancestor_bloom");
            let off = builder.ins().ishl_imm(node, 2);
            let addr = builder.ins().iadd(ptr, off);
            let actual = builder.ins().load(types::I32, flags, addr, 0);
            let mask = builder.ins().iconst(types::I32, i64::from(hi as i32));
            emit_brif_mask_eq(builder, actual, mask, false, fail_block, fail_args);
        }
    }

    if let Some(want_ap) = values.attr_presence {
        let ap_ptr = soa
            .attr_presence
            .expect("attr_presence loaded when a step uses has_attr_presence");
        let ap_off = builder.ins().ishl_imm(node, 3);
        let ap_addr = builder.ins().iadd(ap_ptr, ap_off);
        let actual_ap = builder.ins().load(types::I64, flags, ap_addr, 0);
        emit_brif_mask_eq(builder, actual_ap, want_ap, false, fail_block, fail_args);
    }

    if step.attr_mask != 0 {
        let attr_ptr = soa
            .attr_bloom
            .expect("attr_bloom loaded when a step uses attr_mask");
        emit_check_u64_bloom(
            builder,
            flags,
            attr_ptr,
            node,
            step.attr_mask,
            fail_block,
            fail_args,
        );
    }

    if let Some(nth) = step.nth {
        emit_check_nth(builder, flags, soa, node, nth, fail_block, fail_args);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        attr_bloom_bits, class_bloom_bits, BatchCombinator, BatchNth, BatchStep, CompiledBatch,
        SoaView, ARM_LIMIT, NO_PARENT, STEP_LIMIT,
    };
    use crate::jit::background::{self, Job, Program};
    use std::collections::HashMap;
    use std::ptr;

    struct SyntheticSoa {
        handles: Vec<u32>,
        parent_idx: Vec<u32>,
        prev_sib_idx: Vec<u32>,
        tag_id: Vec<u32>,
        id_id: Vec<u32>,
        class_bloom: Vec<u64>,
        class_bits: Vec<u64>,
        attr_bloom: Vec<u64>,
        ancestor_bloom_lo: Vec<u32>,
        ancestor_bloom_hi: Vec<u32>,
        step_tag_id: Vec<u32>,
        step_id_id: Vec<u32>,
        step_class_pos: Vec<u64>,
        step_class_neg: Vec<u64>,
        child_index: Vec<u32>,
        child_count: Vec<u32>,
        tag_intern: HashMap<String, u32>,
        id_intern: HashMap<String, u32>,
    }

    impl SyntheticSoa {
        fn new() -> Self {
            Self {
                handles: Vec::new(),
                parent_idx: Vec::new(),
                prev_sib_idx: Vec::new(),
                tag_id: Vec::new(),
                id_id: Vec::new(),
                class_bloom: Vec::new(),
                class_bits: Vec::new(),
                attr_bloom: Vec::new(),
                ancestor_bloom_lo: Vec::new(),
                ancestor_bloom_hi: Vec::new(),
                step_tag_id: Vec::new(),
                step_id_id: Vec::new(),
                step_class_pos: Vec::new(),
                step_class_neg: Vec::new(),
                child_index: Vec::new(),
                child_count: Vec::new(),
                tag_intern: HashMap::new(),
                id_intern: HashMap::new(),
            }
        }

        fn intern_tag(&mut self, tag: &str) -> u32 {
            let key = tag.to_ascii_lowercase();
            let next_id = u32::try_from(self.tag_intern.len() + 1).expect("tag_id fits in u32");
            *self.tag_intern.entry(key).or_insert(next_id)
        }

        fn intern_id(&mut self, id: &str) -> u32 {
            let next_id = u32::try_from(self.id_intern.len() + 1).expect("id_id fits in u32");
            *self.id_intern.entry(id.to_owned()).or_insert(next_id)
        }

        fn push(&mut self, handle: u32, parent: Option<u32>, tag: &str, classes: &[&str]) -> u32 {
            self.push_full(handle, parent, tag, None, classes, 1, 1)
        }

        #[allow(clippy::too_many_arguments)]
        fn push_full(
            &mut self,
            handle: u32,
            parent: Option<u32>,
            tag: &str,
            id: Option<&str>,
            classes: &[&str],
            child_index: u32,
            child_count: u32,
        ) -> u32 {
            self.push_with_bits(
                handle,
                parent,
                tag,
                id,
                classes,
                0,
                &[],
                child_index,
                child_count,
            )
        }

        #[allow(clippy::too_many_arguments)]
        fn push_with_bits(
            &mut self,
            handle: u32,
            parent: Option<u32>,
            tag: &str,
            id: Option<&str>,
            classes: &[&str],
            class_bits: u64,
            attrs: &[&str],
            child_index: u32,
            child_count: u32,
        ) -> u32 {
            let idx = self.handles.len() as u32;
            let tag_id = self.intern_tag(tag);
            let id_id = id.map_or(0, |name| self.intern_id(name));
            self.handles.push(handle);
            let p_raw = parent.unwrap_or(NO_PARENT);
            let prev_sib = self
                .parent_idx
                .iter()
                .enumerate()
                .rev()
                .find_map(|(i, &p)| (p == p_raw).then_some(i as u32))
                .unwrap_or(NO_PARENT);
            self.parent_idx.push(p_raw);
            self.prev_sib_idx.push(prev_sib);
            self.tag_id.push(tag_id);
            self.id_id.push(id_id);
            let mut bloom = 0_u64;
            for class in classes {
                bloom |= class_bloom_bits(class);
            }
            self.class_bloom.push(bloom);
            self.class_bits.push(class_bits);
            let mut abloom = 0_u64;
            for attr in attrs {
                abloom |= attr_bloom_bits(attr);
            }
            self.attr_bloom.push(abloom);
            self.ancestor_bloom_lo.push(0);
            self.ancestor_bloom_hi.push(0);
            self.child_index.push(child_index);
            self.child_count.push(child_count);
            idx
        }

        fn view(&self) -> SoaView {
            SoaView {
                len: self.handles.len(),
                handles: self.handles.as_ptr(),
                parent_idx: self.parent_idx.as_ptr(),
                prev_sib_idx: self.prev_sib_idx.as_ptr(),
                tag_id: self.tag_id.as_ptr(),
                tag_id_u8: ptr::null(),
                class_bloom: self.class_bloom.as_ptr(),
                id_id: self.id_id.as_ptr(),
                child_index: self.child_index.as_ptr(),
                child_count: self.child_count.as_ptr(),
                class_bits: self.class_bits.as_ptr(),
                class_bits_lo32: ptr::null(),
                attr_bloom: self.attr_bloom.as_ptr(),
                attr_presence: ptr::null(),
                ancestor_bloom_lo: self.ancestor_bloom_lo.as_ptr(),
                ancestor_bloom_hi: self.ancestor_bloom_hi.as_ptr(),
                step_tag_id: self.step_tag_id.as_ptr(),
                step_id_id: self.step_id_id.as_ptr(),
                step_class_pos: self.step_class_pos.as_ptr(),
                step_class_neg: self.step_class_neg.as_ptr(),
                step_attr_presence: ptr::null(),
            }
        }
    }

    fn base_step() -> BatchStep {
        BatchStep {
            has_tag_id: false,
            has_id_id: false,
            class_mask: 0,
            has_exact_pos_class: false,
            has_exact_neg_class: false,
            attr_mask: 0,
            has_attr_presence: false,
            ancestor_bloom: 0,
            nth: None,
            combinator: None,
        }
    }

    #[test]
    fn bloom_bits_are_nonzero_and_expected_case_sensitivity() {
        assert_ne!(class_bloom_bits("card"), 0);
        assert_ne!(class_bloom_bits("Card"), class_bloom_bits("card"));
        assert_ne!(attr_bloom_bits("data-id"), 0);
        assert_eq!(attr_bloom_bits("HREF"), attr_bloom_bits("href"));
        assert_eq!(
            attr_bloom_bits("Data-Active"),
            attr_bloom_bits("data-active")
        );
    }

    #[test]
    fn filters_single_compound_tag_and_multi_class_bloom() {
        let mut soa = SyntheticSoa::new();
        soa.push(10, None, "div", &["card", "active"]);
        soa.push(20, None, "DIV", &["card", "active", "featured"]);
        soa.push(30, None, "div", &["card"]);
        soa.push(40, None, "span", &["card", "active"]);
        soa.step_tag_id = vec![soa.intern_tag("div")];

        let steps = vec![BatchStep {
            has_tag_id: true,
            class_mask: class_bloom_bits("card") | class_bloom_bits("active"),
            ..base_step()
        }];
        let batch = CompiledBatch::compile(&steps).unwrap().unwrap();
        let mut out = vec![999, 888, 777];
        batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [10, 20]);

        let empty = SoaView {
            len: 0,
            handles: [].as_ptr(),
            parent_idx: [].as_ptr(),
            prev_sib_idx: [].as_ptr(),
            tag_id: [].as_ptr(),
            tag_id_u8: ptr::null(),
            class_bloom: [].as_ptr(),
            id_id: [].as_ptr(),
            child_index: [].as_ptr(),
            child_count: [].as_ptr(),
            class_bits: [].as_ptr(),
            class_bits_lo32: ptr::null(),
            attr_bloom: [].as_ptr(),
            attr_presence: ptr::null(),
            ancestor_bloom_lo: [].as_ptr(),
            ancestor_bloom_hi: [].as_ptr(),
            step_tag_id: soa.step_tag_id.as_ptr(),
            step_id_id: [].as_ptr(),
            step_class_pos: [].as_ptr(),
            step_class_neg: [].as_ptr(),
            step_attr_presence: ptr::null(),
        };
        batch.filter_into(&empty, &mut out);
        assert_eq!(out, [] as [u32; 0]);
    }

    #[test]
    fn filters_id_id_and_skips_unused_arrays() {
        let mut soa = SyntheticSoa::new();
        soa.push_full(10, None, "div", Some("hero"), &["banner"], 1, 3);
        soa.push_full(20, None, "div", Some("Hero"), &["banner"], 2, 3);
        soa.push_full(30, None, "section", None, &[], 3, 3);

        // Step only inspects `id_id` and `step_id_id`: all other pointers can be null.
        let id_only = vec![BatchStep {
            has_id_id: true,
            ..base_step()
        }];
        let batch = CompiledBatch::compile(&id_only).unwrap().unwrap();
        soa.step_id_id = vec![soa.intern_id("hero")];
        let sparse_view = SoaView {
            len: soa.handles.len(),
            handles: soa.handles.as_ptr(),
            parent_idx: ptr::null(),
            prev_sib_idx: ptr::null(),
            tag_id: ptr::null(),
            tag_id_u8: ptr::null(),
            class_bloom: ptr::null(),
            id_id: soa.id_id.as_ptr(),
            child_index: ptr::null(),
            child_count: ptr::null(),
            class_bits: ptr::null(),
            class_bits_lo32: ptr::null(),
            attr_bloom: ptr::null(),
            attr_presence: ptr::null(),
            ancestor_bloom_lo: ptr::null(),
            ancestor_bloom_hi: ptr::null(),
            step_tag_id: ptr::null(),
            step_id_id: soa.step_id_id.as_ptr(),
            step_class_pos: ptr::null(),
            step_class_neg: ptr::null(),
            step_attr_presence: ptr::null(),
        };
        let mut out = Vec::new();
        batch.filter_into(&sparse_view, &mut out);
        assert_eq!(out, [10]);

        // Reuse the same compiled batch with a different runtime `step_id_id`.
        soa.step_id_id = vec![soa.intern_id("Hero")];
        let sparse_view_2 = SoaView {
            step_id_id: soa.step_id_id.as_ptr(),
            ..sparse_view
        };
        batch.filter_into(&sparse_view_2, &mut out);
        assert_eq!(out, [20]);

        // Combine `id_id` + `tag_id` + `class_mask`.
        let combined = vec![BatchStep {
            has_tag_id: true,
            has_id_id: true,
            class_mask: class_bloom_bits("banner"),
            ..base_step()
        }];
        let combined_batch = CompiledBatch::compile(&combined).unwrap().unwrap();
        soa.step_tag_id = vec![soa.intern_tag("div")];
        soa.step_id_id = vec![soa.intern_id("Hero")];
        combined_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [20]);
    }

    #[test]
    fn filters_nth_child_and_nth_last_child_variants() {
        let mut soa = SyntheticSoa::new();
        let parent = soa.push_full(100, None, "ul", Some("list"), &[], 1, 1);
        for pos in 1..=7_u32 {
            soa.push_full(pos, Some(parent), "li", None, &["item"], pos, 7);
        }
        // Second parent with 4 children to verify per-node child_count on :nth-last-child.
        let parent2 = soa.push_full(200, None, "ul", Some("other"), &[], 1, 1);
        for pos in 1..=4_u32 {
            soa.push_full(200 + pos, Some(parent2), "li", None, &["item"], pos, 4);
        }

        let mut run_nth = |nth: BatchNth, tag: Option<&str>, parent_id: Option<&str>| {
            soa.step_tag_id.clear();
            soa.step_id_id.clear();
            let mut steps = vec![BatchStep {
                has_tag_id: tag.is_some(),
                nth: Some(nth),
                ..base_step()
            }];
            let tag_val = tag.map_or(0, |t| soa.intern_tag(t));
            soa.step_tag_id.push(tag_val);
            soa.step_id_id.push(0);
            if let Some(id) = parent_id {
                steps.push(BatchStep {
                    has_id_id: true,
                    combinator: Some(BatchCombinator::Child),
                    ..base_step()
                });
                let id_val = soa.intern_id(id);
                soa.step_tag_id.push(0);
                soa.step_id_id.push(id_val);
            }
            let batch = CompiledBatch::compile(&steps).unwrap().unwrap();
            let mut out = Vec::new();
            batch.filter_into(&soa.view(), &mut out);
            out
        };

        // :nth-child(2n+1) — power-of-2 `a`
        assert_eq!(
            run_nth(
                BatchNth {
                    a: 2,
                    b: 1,
                    from_last: false,
                },
                Some("li"),
                Some("list"),
            ),
            [1, 3, 5, 7]
        );

        // :nth-child(2n+4) — negative `d` for early children, power-of-2 `a`
        assert_eq!(
            run_nth(
                BatchNth {
                    a: 2,
                    b: 4,
                    from_last: false,
                },
                Some("li"),
                Some("list"),
            ),
            [4, 6]
        );

        // :nth-child(3n+1) — general `urem`
        assert_eq!(
            run_nth(
                BatchNth {
                    a: 3,
                    b: 1,
                    from_last: false,
                },
                Some("li"),
                Some("list"),
            ),
            [1, 4, 7]
        );

        // :nth-child(n+5) — `a == 1` fast path
        assert_eq!(
            run_nth(
                BatchNth {
                    a: 1,
                    b: 5,
                    from_last: false,
                },
                Some("li"),
                Some("list"),
            ),
            [5, 6, 7]
        );

        // :nth-child(-n+2) — negative `a` with `a_pos == 1`
        assert_eq!(
            run_nth(
                BatchNth {
                    a: -1,
                    b: 2,
                    from_last: false,
                },
                Some("li"),
                Some("list"),
            ),
            [1, 2]
        );

        // :nth-child(-3n+7) — negative `a` with general `urem`
        assert_eq!(
            run_nth(
                BatchNth {
                    a: -3,
                    b: 7,
                    from_last: false,
                },
                Some("li"),
                Some("list"),
            ),
            [1, 4, 7]
        );

        // :nth-child(2) — `a == 0`
        assert_eq!(
            run_nth(
                BatchNth {
                    a: 0,
                    b: 2,
                    from_last: false,
                },
                Some("li"),
                Some("list"),
            ),
            [2]
        );

        // :nth-last-child(2n) — `from_last: true` across parents of lengths 7 and 4
        assert_eq!(
            run_nth(
                BatchNth {
                    a: 2,
                    b: 0,
                    from_last: true,
                },
                Some("li"),
                None,
            ),
            [2, 4, 6, 201, 203]
        );

        // Non-from-last nth does not load child_count.
        let nth_no_count = vec![BatchStep {
            nth: Some(BatchNth {
                a: 0,
                b: 2,
                from_last: false,
            }),
            ..base_step()
        }];
        let nth_batch = CompiledBatch::compile(&nth_no_count).unwrap().unwrap();
        let no_count_view = SoaView {
            len: soa.handles.len(),
            handles: soa.handles.as_ptr(),
            parent_idx: ptr::null(),
            prev_sib_idx: ptr::null(),
            tag_id: ptr::null(),
            tag_id_u8: ptr::null(),
            class_bloom: ptr::null(),
            id_id: ptr::null(),
            child_index: soa.child_index.as_ptr(),
            child_count: ptr::null(),
            class_bits: ptr::null(),
            class_bits_lo32: ptr::null(),
            attr_bloom: ptr::null(),
            attr_presence: ptr::null(),
            ancestor_bloom_lo: ptr::null(),
            ancestor_bloom_hi: ptr::null(),
            step_tag_id: ptr::null(),
            step_id_id: ptr::null(),
            step_class_pos: ptr::null(),
            step_class_neg: ptr::null(),
            step_attr_presence: ptr::null(),
        };
        let mut out = Vec::new();
        nth_batch.filter_into(&no_count_view, &mut out);
        assert_eq!(out, [2, 202]);
    }

    #[test]
    fn filters_child_combinator() {
        let mut soa = SyntheticSoa::new();
        let root = soa.push(1, None, "ul", &["nav"]);
        let li1 = soa.push(2, Some(root), "li", &["item"]);
        let _nested = soa.push(3, Some(li1), "li", &["item"]);
        let other = soa.push(4, None, "div", &["nav"]);
        let _wrong_parent_tag = soa.push(5, Some(other), "li", &["item"]);
        let li2 = soa.push(6, Some(root), "li", &["item", "current"]);
        let _wrong_child_tag = soa.push(7, Some(root), "span", &["item"]);
        let _ = li2;

        // `ul.nav > li.item` (right-to-left)
        let steps = vec![
            BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("item"),
                ..base_step()
            },
            BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("nav"),
                combinator: Some(BatchCombinator::Child),
                ..base_step()
            },
        ];
        soa.step_tag_id = vec![soa.intern_tag("li"), soa.intern_tag("ul")];
        let batch = CompiledBatch::compile(&steps).unwrap().unwrap();
        let mut out = Vec::new();
        batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [2, 6]);
    }

    #[test]
    fn filters_descendant_then_child_chain() {
        let mut soa = SyntheticSoa::new();
        let section_featured = soa.push(100, None, "section", &["featured"]);
        let wrapper = soa.push(101, Some(section_featured), "div", &["grid"]);
        let card1 = soa.push(102, Some(wrapper), "div", &["card"]);
        // Matches `section.featured .card > a.link`
        let _link1 = soa.push(103, Some(card1), "a", &["link", "primary"]);
        // Fails child: `a.link` is grandchild of `.card`, not direct child.
        let inner = soa.push(104, Some(card1), "span", &[]);
        let _link_nested = soa.push(105, Some(inner), "a", &["link"]);
        // Matches directly under `section.featured > .card > a.link`
        let card2 = soa.push(106, Some(section_featured), "div", &["card"]);
        let _link2 = soa.push(107, Some(card2), "a", &["link"]);

        // Fails descendant: `section` lacks `.featured`
        let section_plain = soa.push(200, None, "section", &["plain"]);
        let card3 = soa.push(201, Some(section_plain), "div", &["card"]);
        let _link3 = soa.push(202, Some(card3), "a", &["link"]);

        // `section.featured .card > a.link` (right-to-left)
        let steps = vec![
            BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("link"),
                ..base_step()
            },
            BatchStep {
                class_mask: class_bloom_bits("card"),
                combinator: Some(BatchCombinator::Child),
                ..base_step()
            },
            BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("featured"),
                combinator: Some(BatchCombinator::Descendant),
                ..base_step()
            },
        ];
        soa.step_tag_id = vec![soa.intern_tag("a"), 0, soa.intern_tag("section")];
        let batch = CompiledBatch::compile(&steps).unwrap().unwrap();
        let mut out = Vec::new();
        batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [103, 107]);

        // Also verify background compilation path produces the same result.
        let rx = background::try_compile(Job::Batch(vec![steps])).expect("worker running");
        let Program::Batch(bg_batch) = rx.recv().unwrap().unwrap() else {
            panic!("expected Program::Batch");
        };
        let mut bg_out = Vec::new();
        bg_batch.filter_into(&soa.view(), &mut bg_out);
        assert_eq!(bg_out, [103, 107]);
    }

    #[test]
    fn filters_attr_bloom_and_skips_when_unused() {
        let mut soa = SyntheticSoa::new();
        soa.push_with_bits(10, None, "a", None, &[], 0, &["HREF", "Data-Id"], 1, 4);
        soa.push_with_bits(20, None, "a", None, &[], 0, &["href"], 2, 4);
        soa.push_with_bits(30, None, "a", None, &[], 0, &["data-id"], 3, 4);
        soa.push_with_bits(40, None, "span", None, &[], 0, &["href", "data-id"], 4, 4);
        soa.step_tag_id = vec![soa.intern_tag("a")];

        let steps = vec![BatchStep {
            has_tag_id: true,
            attr_mask: attr_bloom_bits("href") | attr_bloom_bits("DATA-ID"),
            ..base_step()
        }];
        let batch = CompiledBatch::compile(&steps).unwrap().unwrap();
        let view = SoaView {
            class_bloom: ptr::null(),
            class_bits: ptr::null(),
            step_id_id: ptr::null(),
            step_class_pos: ptr::null(),
            step_class_neg: ptr::null(),
            ..soa.view()
        };
        let mut out = Vec::new();
        batch.filter_into(&view, &mut out);
        assert_eq!(out, [10]);
        assert_eq!(batch.find_first_index(&view, 0, view.len), Some(0));

        // Single-attribute filter matches both `HREF` and `href` regardless of case.
        let href_steps = vec![BatchStep {
            has_tag_id: true,
            attr_mask: attr_bloom_bits("Href"),
            ..base_step()
        }];
        let href_batch = CompiledBatch::compile(&href_steps).unwrap().unwrap();
        href_batch.filter_into(&view, &mut out);
        assert_eq!(out, [10, 20]);
    }

    #[test]
    fn filters_exact_pos_and_neg_class_bits_with_runtime_mask_reuse() {
        const BIT_ITEM: u64 = 1 << 0;
        const BIT_ODD: u64 = 1 << 1;
        const BIT_ACTIVE: u64 = 1 << 2;
        const BIT_NAV: u64 = 1 << 3;
        const BIT_DISABLED: u64 = 1 << 4;

        let mut soa = SyntheticSoa::new();
        let ul_nav = soa.push_with_bits(100, None, "ul", None, &[], BIT_NAV, &[], 1, 2);
        soa.push_with_bits(
            1,
            Some(ul_nav),
            "li",
            None,
            &[],
            BIT_ITEM | BIT_ODD,
            &[],
            1,
            4,
        );
        soa.push_with_bits(
            2,
            Some(ul_nav),
            "li",
            None,
            &[],
            BIT_ITEM | BIT_ACTIVE,
            &[],
            2,
            4,
        );
        soa.push_with_bits(
            3,
            Some(ul_nav),
            "li",
            None,
            &[],
            BIT_ITEM | BIT_ODD | BIT_ACTIVE,
            &[],
            3,
            4,
        );
        soa.push_with_bits(4, Some(ul_nav), "li", None, &[], BIT_ACTIVE, &[], 4, 4);
        let ul_disabled = soa.push_with_bits(
            200,
            None,
            "ul",
            None,
            &[],
            BIT_NAV | BIT_DISABLED,
            &[],
            2,
            2,
        );
        soa.push_with_bits(
            5,
            Some(ul_disabled),
            "li",
            None,
            &[],
            BIT_ITEM | BIT_ACTIVE,
            &[],
            1,
            1,
        );

        let tag_li = soa.intern_tag("li");
        let tag_ul = soa.intern_tag("ul");

        // Compile `li.item:not(.odd)` once and reuse with different runtime masks.
        let single_steps = vec![BatchStep {
            has_tag_id: true,
            has_exact_pos_class: true,
            has_exact_neg_class: true,
            ..base_step()
        }];
        let single_batch = CompiledBatch::compile(&single_steps).unwrap().unwrap();

        let mut out = Vec::new();
        // Run 1: `li.item:not(.odd)`
        soa.step_tag_id = vec![tag_li];
        soa.step_class_pos = vec![BIT_ITEM];
        soa.step_class_neg = vec![BIT_ODD];
        single_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [2, 5]);
        assert_eq!(
            single_batch.find_first_index(&soa.view(), 0, soa.handles.len()),
            Some(2)
        );

        // Run 2 (same CompiledBatch!): `li.item.active:not(.odd)`
        soa.step_class_pos = vec![BIT_ITEM | BIT_ACTIVE];
        soa.step_class_neg = vec![BIT_ODD];
        single_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [2, 5]);

        // Run 3 (same CompiledBatch!): `0` fallback masks (`pos = 0, neg = 0` matches all `li`).
        soa.step_class_pos = vec![0];
        soa.step_class_neg = vec![0];
        single_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [1, 2, 3, 4, 5]);

        // Run 4 (same CompiledBatch!): `pos = BIT_ACTIVE, neg = 0` (no exclusions).
        soa.step_class_pos = vec![BIT_ACTIVE];
        soa.step_class_neg = vec![0];
        single_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [2, 3, 4, 5]);

        // Multi-step chain using `step_idx` offsets: `ul.nav:not(.disabled) > li.item:not(.odd)`
        let chain_steps = vec![
            BatchStep {
                has_tag_id: true,
                has_exact_pos_class: true,
                has_exact_neg_class: true,
                ..base_step()
            },
            BatchStep {
                has_tag_id: true,
                has_exact_pos_class: true,
                has_exact_neg_class: true,
                combinator: Some(BatchCombinator::Child),
                ..base_step()
            },
        ];
        let chain_batch = CompiledBatch::compile(&chain_steps).unwrap().unwrap();
        soa.step_tag_id = vec![tag_li, tag_ul];
        soa.step_class_pos = vec![BIT_ITEM, BIT_NAV];
        soa.step_class_neg = vec![BIT_ODD, BIT_DISABLED];
        chain_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [2]);

        // Reusing chain_batch with `neg = 0` on parent includes handle 5 under `ul_disabled`.
        soa.step_class_neg = vec![BIT_ODD, 0];
        chain_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [2, 5]);

        // Pos-only step does not dereference `step_class_neg`, and neg-only does not dereference `step_class_pos`.
        let pos_only = CompiledBatch::compile(&[BatchStep {
            has_exact_pos_class: true,
            ..base_step()
        }])
        .unwrap()
        .unwrap();
        soa.step_class_pos = vec![BIT_ITEM | BIT_ACTIVE];
        let pos_only_view = SoaView {
            step_tag_id: ptr::null(),
            step_id_id: ptr::null(),
            step_class_pos: soa.step_class_pos.as_ptr(),
            step_class_neg: ptr::null(),
            ..soa.view()
        };
        pos_only.filter_into(&pos_only_view, &mut out);
        assert_eq!(out, [2, 3, 5]);

        let neg_only = CompiledBatch::compile(&[BatchStep {
            has_tag_id: true,
            has_exact_neg_class: true,
            ..base_step()
        }])
        .unwrap()
        .unwrap();
        soa.step_tag_id = vec![tag_ul];
        soa.step_class_neg = vec![BIT_DISABLED];
        let neg_only_view = SoaView {
            step_tag_id: soa.step_tag_id.as_ptr(),
            step_id_id: ptr::null(),
            step_class_pos: ptr::null(),
            step_class_neg: soa.step_class_neg.as_ptr(),
            ..soa.view()
        };
        neg_only.filter_into(&neg_only_view, &mut out);
        assert_eq!(out, [100]);
    }

    #[test]
    fn filters_union_h2_and_a_link_and_deduplicates_overlaps() {
        let mut soa = SyntheticSoa::new();
        soa.push(10, None, "h1", &[]); // 0: miss
        soa.push(20, None, "h2", &["title"]); // 1: matches arm 0 (`h2`)
        soa.push(30, None, "a", &["plain"]); // 2: miss
        soa.push(40, None, "a", &["link", "btn"]); // 3: matches arm 1 (`a.link`)
        soa.push(50, None, "h2", &["link"]); // 4: matches arm 0 (and arm 2 if `.link`)
        soa.push(60, None, "span", &["link"]); // 5: matches `.link`

        // `h2, a.link`
        let arms = vec![
            vec![BatchStep {
                has_tag_id: true,
                ..base_step()
            }],
            vec![BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("link"),
                ..base_step()
            }],
        ];
        soa.step_tag_id = vec![soa.intern_tag("h2"), soa.intern_tag("a")];
        let batch = CompiledBatch::compile_arms(&arms).unwrap().unwrap();
        let view = soa.view();

        let mut out = Vec::new();
        batch.filter_into(&view, &mut out);
        assert_eq!(out, [20, 40, 50]);

        batch.filter_range_into(&view, 2, 5, &mut out);
        assert_eq!(out, [40, 50]);
        batch.filter_range_into(&view, 2, 3, &mut out);
        assert_eq!(out, [] as [u32; 0]);

        let mut indices = Vec::new();
        let mut cursor = 0;
        while let Some(idx) = batch.find_first_index(&view, cursor, view.len) {
            indices.push(idx);
            cursor = idx + 1;
        }
        assert_eq!(indices, [1, 3, 4]);
        assert_eq!(batch.find_first_index(&view, 0, 1), None);

        // Overlapping arms (`h2, .link, a.link`): handle 50 (`h2.link`) and 40 (`a.link`) appear once.
        let overlap_arms = vec![
            vec![BatchStep {
                has_tag_id: true,
                ..base_step()
            }],
            vec![BatchStep {
                class_mask: class_bloom_bits("link"),
                ..base_step()
            }],
            vec![BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("link"),
                ..base_step()
            }],
        ];
        soa.step_tag_id = vec![soa.intern_tag("h2"), 0, soa.intern_tag("a")];
        let overlap_batch = CompiledBatch::compile_arms(&overlap_arms).unwrap().unwrap();
        let overlap_view = soa.view();
        overlap_batch.filter_into(&overlap_view, &mut out);
        assert_eq!(out, [20, 40, 50, 60]);
        assert_eq!(
            overlap_batch.find_first_index(&overlap_view, 2, overlap_view.len),
            Some(3)
        );
    }

    #[test]
    fn filters_union_is_with_combinators_and_runtime_step_arrays() {
        const BIT_FEATURED: u64 = 1 << 0;
        const BIT_EVEN: u64 = 1 << 1;

        let mut soa = SyntheticSoa::new();
        let sec = soa.push_with_bits(
            10,
            None,
            "section",
            Some("main"),
            &[],
            BIT_FEATURED,
            &[],
            1,
            2,
        ); // 0
        let div = soa.push_with_bits(20, Some(sec), "div", None, &[], 0, &[], 1, 2); // 1
        soa.push_with_bits(30, Some(div), "li", None, &[], BIT_EVEN, &[], 1, 2); // 2
        soa.push_with_bits(40, Some(div), "li", None, &[], 0, &[], 2, 2); // 3
        let ul_other = soa.push_with_bits(50, None, "ul", Some("other"), &[], 0, &[], 2, 2); // 4
        soa.push_with_bits(60, Some(ul_other), "li", None, &[], BIT_EVEN, &[], 1, 1); // 5

        // `:is(section.featured, li.even)` compiled once and evaluated in document order.
        let is_arms = vec![
            vec![BatchStep {
                has_tag_id: true,
                has_exact_pos_class: true,
                ..base_step()
            }],
            vec![BatchStep {
                has_tag_id: true,
                has_exact_pos_class: true,
                ..base_step()
            }],
        ];
        let tag_section = soa.intern_tag("section");
        let tag_li = soa.intern_tag("li");
        let tag_ul = soa.intern_tag("ul");
        let id_main = soa.intern_id("main");
        let id_other = soa.intern_id("other");

        soa.step_tag_id = vec![tag_section, tag_li];
        soa.step_class_pos = vec![BIT_FEATURED, BIT_EVEN];

        let is_batch = CompiledBatch::compile_arms(&is_arms).unwrap().unwrap();
        let mut out = Vec::new();
        is_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [10, 30, 60]);
        assert_eq!(
            is_batch.find_first_index(&soa.view(), 1, soa.handles.len()),
            Some(2)
        );

        // Background compilation for `Job::Batch(arms)`
        let rx = background::try_compile(Job::Batch(is_arms)).expect("worker running");
        let Program::Batch(bg_is) = rx.recv().unwrap().unwrap() else {
            panic!("expected Program::Batch");
        };
        let mut bg_out = Vec::new();
        bg_is.filter_into(&soa.view(), &mut bg_out);
        assert_eq!(bg_out, [10, 30, 60]);

        // Multi-step union where arm 0 uses Descendant (fails on node 5 `li.even` under `ul#other`)
        // and arm 1 (`ul#other > li.even`) succeeds on node 5 because `cur` resets to `i`:
        // `section#main li.even, ul#other > li.even`
        let combo_arms = vec![
            vec![
                BatchStep {
                    has_tag_id: true,
                    has_exact_pos_class: true,
                    ..base_step()
                },
                BatchStep {
                    has_tag_id: true,
                    has_id_id: true,
                    combinator: Some(BatchCombinator::Descendant),
                    ..base_step()
                },
            ],
            vec![
                BatchStep {
                    has_tag_id: true,
                    has_exact_pos_class: true,
                    ..base_step()
                },
                BatchStep {
                    has_tag_id: true,
                    has_id_id: true,
                    combinator: Some(BatchCombinator::Child),
                    ..base_step()
                },
            ],
        ];
        // Flat indices: [arm0 step0, arm0 step1, arm1 step0, arm1 step1]
        soa.step_tag_id = vec![tag_li, tag_section, tag_li, tag_ul];
        soa.step_id_id = vec![0, id_main, 0, id_other];
        soa.step_class_pos = vec![BIT_EVEN, 0, BIT_EVEN, 0];

        let combo_batch = CompiledBatch::compile_arms(&combo_arms).unwrap().unwrap();
        combo_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [30, 60]);
        assert_eq!(
            combo_batch.find_first_index(&soa.view(), 3, soa.handles.len()),
            Some(5)
        );

        // Reuse same `combo_batch` with updated runtime `step_id_id` so arm 1 no longer matches `ul#other`.
        soa.step_id_id = vec![0, id_main, 0, id_main];
        combo_batch.filter_into(&soa.view(), &mut out);
        assert_eq!(out, [30]);
    }

    #[test]
    fn filter_range_into_subranges_and_clamping() {
        let mut soa = SyntheticSoa::new();
        soa.push(10, None, "div", &["item"]); // 0: match
        soa.push(20, None, "span", &["item"]); // 1: no match
        soa.push(30, None, "div", &["item", "extra"]); // 2: match
        soa.push(40, None, "div", &["item"]); // 3: match
        soa.push(50, None, "div", &["other"]); // 4: no match
        soa.push(60, None, "div", &["item"]); // 5: match
        soa.step_tag_id = vec![soa.intern_tag("div")];

        let steps = vec![BatchStep {
            has_tag_id: true,
            class_mask: class_bloom_bits("item"),
            ..base_step()
        }];
        let batch = CompiledBatch::compile(&steps).unwrap().unwrap();
        let view = soa.view();

        let mut out = vec![999];
        batch.filter_range_into(&view, 0, 3, &mut out);
        assert_eq!(out, [10, 30]);

        batch.filter_range_into(&view, 1, 5, &mut out);
        assert_eq!(out, [30, 40]);

        batch.filter_range_into(&view, 3, 6, &mut out);
        assert_eq!(out, [40, 60]);

        batch.filter_range_into(&view, 1, 2, &mut out);
        assert_eq!(out, [] as [u32; 0]);

        // Empty and inverted ranges clear `out` and emit nothing.
        out = vec![123, 456];
        batch.filter_range_into(&view, 2, 2, &mut out);
        assert_eq!(out, [] as [u32; 0]);

        out = vec![123, 456];
        batch.filter_range_into(&view, 5, 2, &mut out);
        assert_eq!(out, [] as [u32; 0]);

        // Out-of-bounds `end` and `start` clamp cleanly to `view.len`.
        batch.filter_range_into(&view, 2, 100, &mut out);
        assert_eq!(out, [30, 40, 60]);

        out = vec![123];
        batch.filter_range_into(&view, 10, 20, &mut out);
        assert_eq!(out, [] as [u32; 0]);
    }

    #[test]
    fn find_first_index_resumes_and_handles_edge_cases() {
        let mut soa = SyntheticSoa::new();
        let root = soa.push(100, None, "ul", &["nav"]); // 0
        soa.push(101, Some(root), "li", &["item"]); // 1: match
        soa.push(102, Some(root), "span", &["item"]); // 2
        soa.push(103, Some(root), "li", &["other"]); // 3
        soa.push(104, Some(root), "li", &["item"]); // 4: match
        soa.push(105, Some(root), "li", &["item"]); // 5: match
        soa.step_tag_id = vec![soa.intern_tag("li"), soa.intern_tag("ul")];

        let steps = vec![
            BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("item"),
                ..base_step()
            },
            BatchStep {
                has_tag_id: true,
                class_mask: class_bloom_bits("nav"),
                combinator: Some(BatchCombinator::Child),
                ..base_step()
            },
        ];
        let batch = CompiledBatch::compile(&steps).unwrap().unwrap();
        let view = soa.view();

        // Resume iteratively from `found + 1` to collect all matching dense indices.
        let mut found_indices = Vec::new();
        let mut cursor = 0;
        while let Some(idx) = batch.find_first_index(&view, cursor, view.len) {
            found_indices.push(idx);
            cursor = idx + 1;
        }
        assert_eq!(found_indices, [1, 4, 5]);

        // Sub-range with no matches.
        assert_eq!(batch.find_first_index(&view, 2, 4), None);

        // Empty and inverted ranges.
        assert_eq!(batch.find_first_index(&view, 0, 0), None);
        assert_eq!(batch.find_first_index(&view, 4, 4), None);
        assert_eq!(batch.find_first_index(&view, 5, 2), None);

        // Out-of-bounds clamping.
        assert_eq!(batch.find_first_index(&view, 2, 999), Some(4));
        assert_eq!(batch.find_first_index(&view, 10, 20), None);

        // `batch_first` does not load or dereference `handles`.
        let no_handles_view = SoaView {
            handles: ptr::null(),
            ..view
        };
        assert_eq!(
            batch.find_first_index(&no_handles_view, 0, view.len),
            Some(1)
        );
        assert_eq!(
            batch.find_first_index(&no_handles_view, 2, view.len),
            Some(4)
        );
    }

    #[test]
    fn background_batch_range_and_first_index() {
        let mut soa = SyntheticSoa::new();
        soa.push(10, None, "div", &["hit"]); // 0
        soa.push(20, None, "div", &["miss"]); // 1
        soa.push(30, None, "div", &["hit"]); // 2
        soa.push(40, None, "div", &["hit"]); // 3
        soa.step_tag_id = vec![soa.intern_tag("div")];

        let steps = vec![BatchStep {
            has_tag_id: true,
            class_mask: class_bloom_bits("hit"),
            ..base_step()
        }];
        let rx = background::try_compile(Job::Batch(vec![steps])).expect("worker running");
        let Program::Batch(bg_batch) = rx.recv().unwrap().unwrap() else {
            panic!("expected Program::Batch");
        };
        let view = soa.view();

        let mut out = Vec::new();
        bg_batch.filter_range_into(&view, 1, 4, &mut out);
        assert_eq!(out, [30, 40]);
        bg_batch.filter_range_into(&view, 3, 1, &mut out);
        assert_eq!(out, [] as [u32; 0]);

        assert_eq!(bg_batch.find_first_index(&view, 0, view.len), Some(0));
        assert_eq!(bg_batch.find_first_index(&view, 1, view.len), Some(2));
        assert_eq!(bg_batch.find_first_index(&view, 3, 4), Some(3));
        assert_eq!(bg_batch.find_first_index(&view, 1, 2), None);
        assert_eq!(bg_batch.find_first_index(&view, 4, 4), None);
    }

    #[test]
    fn rejects_unsupported_step_and_union_shapes() {
        // Empty
        assert!(CompiledBatch::compile(&[]).unwrap().is_none());
        assert!(CompiledBatch::compile_arms(&[]).unwrap().is_none());

        // Non-None combinator on subject
        assert!(CompiledBatch::compile(&[BatchStep {
            class_mask: 1,
            combinator: Some(BatchCombinator::Child),
            ..base_step()
        }])
        .unwrap()
        .is_none());

        // Missing combinator on non-subject
        assert!(CompiledBatch::compile(&[
            BatchStep {
                class_mask: 1,
                ..base_step()
            },
            BatchStep {
                class_mask: 2,
                ..base_step()
            },
        ])
        .unwrap()
        .is_none());

        // Descendant on a non-last step (e.g. `a > b c` right-to-left: [c, b(Desc), a(Child)])
        assert!(CompiledBatch::compile(&[
            BatchStep {
                class_mask: 1,
                ..base_step()
            },
            BatchStep {
                class_mask: 2,
                combinator: Some(BatchCombinator::Descendant),
                ..base_step()
            },
            BatchStep {
                class_mask: 4,
                combinator: Some(BatchCombinator::Child),
                ..base_step()
            },
        ])
        .unwrap()
        .is_none());

        // Union with > ARM_LIMIT arms is rejected; exactly ARM_LIMIT arms succeeds.
        let one_step_arm = vec![BatchStep {
            class_mask: 1,
            ..base_step()
        }];
        let nine_arms = vec![one_step_arm.clone(); ARM_LIMIT + 1];
        assert!(CompiledBatch::compile_arms(&nine_arms).unwrap().is_none());
        let eight_arms = vec![one_step_arm.clone(); ARM_LIMIT];
        assert!(CompiledBatch::compile_arms(&eight_arms).unwrap().is_some());

        // Union with > STEP_LIMIT total steps across arms is rejected; == STEP_LIMIT succeeds.
        let make_chain = |len: usize| {
            let mut chain = vec![BatchStep {
                class_mask: 1,
                ..base_step()
            }];
            for _ in 1..len {
                chain.push(BatchStep {
                    class_mask: 1,
                    combinator: Some(BatchCombinator::Child),
                    ..base_step()
                });
            }
            chain
        };
        let half = STEP_LIMIT / 2;
        assert!(
            CompiledBatch::compile_arms(&[make_chain(half), make_chain(half + 1)])
                .unwrap()
                .is_none()
        );
        assert!(
            CompiledBatch::compile_arms(&[make_chain(half), make_chain(half)])
                .unwrap()
                .is_some()
        );

        // Union containing an invalid arm is rejected.
        assert!(
            CompiledBatch::compile_arms(&[one_step_arm.clone(), Vec::new()])
                .unwrap()
                .is_none()
        );
        assert!(CompiledBatch::compile_arms(&[
            one_step_arm,
            vec![
                BatchStep {
                    class_mask: 1,
                    ..base_step()
                },
                BatchStep {
                    class_mask: 2,
                    combinator: Some(BatchCombinator::Descendant),
                    ..base_step()
                },
                BatchStep {
                    class_mask: 4,
                    combinator: Some(BatchCombinator::Child),
                    ..base_step()
                },
            ],
        ])
        .unwrap()
        .is_none());
    }

    #[test]
    fn filters_adjacent_general_sibling_ancestor_bloom_and_simd_4wide_skips() {
        let mut soa = SyntheticSoa::new();
        let root = soa.push(1, None, "section", &["wrap"]);
        let mut expected_adj = Vec::new();
        let mut expected_gen = Vec::new();
        for i in 0..25_u32 {
            let tag = if i % 5 == 0 {
                "div"
            } else if i % 5 == 1 || i % 5 == 3 {
                "p"
            } else {
                "span"
            };
            let h = 100 + i;
            let idx = soa.push(h, Some(root), tag, &[]);
            soa.ancestor_bloom_lo[idx as usize] = 0x101;
            soa.ancestor_bloom_hi[idx as usize] = 0x202;
            if tag == "p" {
                expected_gen.push(h);
                if i % 5 == 1 {
                    expected_adj.push(h);
                }
            }
        }
        let div_id = *soa.tag_intern.get("div").unwrap();
        let p_id = *soa.tag_intern.get("p").unwrap();
        soa.step_tag_id = vec![p_id, div_id];

        let adj_batch = CompiledBatch::compile(&[
            BatchStep {
                has_tag_id: true,
                ancestor_bloom: (0x202_u64 << 32) | 0x101_u64,
                ..base_step()
            },
            BatchStep {
                has_tag_id: true,
                combinator: Some(BatchCombinator::Adjacent),
                ..base_step()
            },
        ])
        .unwrap()
        .unwrap();

        let gen_batch = CompiledBatch::compile(&[
            BatchStep {
                has_tag_id: true,
                ancestor_bloom: (0x202_u64 << 32) | 0x101_u64,
                ..base_step()
            },
            BatchStep {
                has_tag_id: true,
                combinator: Some(BatchCombinator::GeneralSibling),
                ..base_step()
            },
        ])
        .unwrap()
        .unwrap();

        let view = soa.view();
        let mut out = Vec::new();
        // Start at odd offset 1 to exercise unaligned I32X4 loads + 4-wide skip + tail.
        adj_batch.filter_range_into(&view, 1, view.len, &mut out);
        assert_eq!(out, expected_adj);
        assert_eq!(adj_batch.find_first_index(&view, 1, view.len), Some(2));

        gen_batch.filter_range_into(&view, 1, view.len, &mut out);
        assert_eq!(out, expected_gen);
        assert_eq!(gen_batch.find_first_index(&view, 1, view.len), Some(2));
    }

    #[test]
    fn cov_w18_batch_simple_tag() {
        let mut soa = SyntheticSoa::new();
        for i in 0..4_u32 {
            soa.push(100 + i, None, "div", &[]);
        }
        let div_id = *soa.tag_intern.get("div").unwrap();
        soa.step_tag_id = vec![div_id];
        let batch = CompiledBatch::compile(&[BatchStep {
            has_tag_id: true,
            ..base_step()
        }])
        .unwrap()
        .unwrap();
        let view = soa.view();
        let mut out = Vec::new();
        batch.filter_range_into(&view, 0, view.len, &mut out);
        assert_eq!(out, vec![100, 101, 102, 103]);
    }
}
