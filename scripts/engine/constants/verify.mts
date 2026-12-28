import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export {
  checkTsRouteBounds,
  checkTsRouteWeights,
  checkTsThreshold,
  checkTypeScriptParity,
  compareWeights,
  extractHasPolicyFromTsSource,
  extractLinearWeights,
  parsePolicyBounds,
  parsePolicyWeights,
  parseRangePair,
  parseUnitWeights,
} from './ts-parity.mts'
export {
  checkBloodCoreInvariants,
  checkBloodDtags,
  checkBloodInvariants,
  checkBloodStorageAndHasInvariants,
  checkBloodTreeInvariants,
} from './blood-verify.mts'

export function checkRtCoreConsumers(root: string): string[] {
  const mismatches: string[] = []
  // Rattle core.rt must delegate to generated lookup_preinterned_*_packed & swar_lower_u64.
  const rtCoreRel = 'rattle/dom_core/src/core.rt'
  const rtCoreAbs = path.join(root, rtCoreRel)
  if (existsSync(rtCoreAbs)) {
    const src = readFileSync(rtCoreAbs, 'utf8')
    if (/0x[0-9a-fA-F_]+\s*=>\s*Some\(ec::(?:TID|AID)_/.test(src)) {
      mismatches.push(
        `${rtCoreRel} (hand-packed hex literal in lookup_preinterned_*_packed should delegate to has::engine_constants::lookup_preinterned_*_packed)`,
      )
    }
    if (/ec::P(?:TAG|ATTR)_[A-Z0-9]+\s*=>\s*Some\(ec::(?:TID|AID)_/.test(src)) {
      mismatches.push(
        `${rtCoreRel} (hand-written match arms in lookup_preinterned_*_packed should delegate to has::engine_constants::lookup_preinterned_*_packed)`,
      )
    }
    for (const sym of [
      'has::engine_constants::lookup_preinterned_tag_packed',
      'has::engine_constants::lookup_preinterned_attr_packed',
      'has::engine_constants::pack_lower_u64',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${rtCoreRel} (expected ${sym} delegation)`)
      }
    }
  }

  return mismatches
}

export function checkFastParseAndNfaConsumers(root: string): string[] {
  const mismatches: string[] = []
  // Rust & Rattle fast_parse must use generated PTAG_*, pack_lower_u64, fast_parse_tag_flags, TAG_U16_ESCAPE.
  for (const fpRel of [
    'rust/dom/src/fast_parse.rs',
    'rattle/dom_core/src/fast_parse.rt',
  ]) {
    const fpAbs = path.join(root, fpRel)
    if (existsSync(fpAbs)) {
      const src = readFileSync(fpAbs, 'utf8')
      if (/^const\s+T_[A-Z0-9]+:\s*u64\s*=/m.test(src)) {
        mismatches.push(
          `${fpRel} (local const T_* aliases should use generated engine_constants::PTAG_* / fast_parse_tag_flags)`,
        )
      }
      if (
        /^const\s+(?:HTML_WS_LUT|TAG_END_LUT|ATTR_NAME_LUT):\s*\[u8;\s*256\]\s*=/m.test(
          src,
        )
      ) {
        mismatches.push(
          `${fpRel} (local 256-byte LUT should import generated engine_constants::{HTML_WS_LUT, TAG_END_LUT, ATTR_NAME_LUT})`,
        )
      }
      for (const sym of [
        'engine_constants::',
        'PTAG_',
        'pack_lower_u64',
        'fast_parse_tag_flags',
        'TAG_U16_ESCAPE',
        'HTML_C1_CONTROL_START',
        'HTML_C1_CONTROL_END',
        'HTML_WS_LUT',
        'TAG_END_LUT',
        'ATTR_NAME_LUT',
      ]) {
        if (!src.includes(sym)) {
          mismatches.push(`${fpRel} (expected generated ${sym} reference)`)
        }
      }
    }
  }

  // Rust & Rattle stream NFA must use generated FAST_PARSE_CACHE_HASH_MUL, PATTR_CLASS, pack_lower_u64, is_void_packed, is_rawtext_stream_packed.
  for (const nfaRel of ['rust/stream/src/nfa.rs', 'rattle/stream/src/nfa.rt']) {
    const nfaAbs = path.join(root, nfaRel)
    if (existsSync(nfaAbs)) {
      const src = readFileSync(nfaAbs, 'utf8')
      if (/0x9E37_79B9_7F4A_7C15/i.test(src)) {
        mismatches.push(
          `${nfaRel} (hardcoded 0x9E37_79B9_7F4A_7C15 should use crate::engine_constants::FAST_PARSE_CACHE_HASH_MUL)`,
        )
      }
      if (/^const\s+TAG_NAME_STOP:\s*\[bool;\s*256\]\s*=/m.test(src)) {
        mismatches.push(
          `${nfaRel} (local TAG_NAME_STOP should use generated crate::engine_constants::TAG_END_LUT)`,
        )
      }
      for (const sym of [
        'engine_constants::PATTR_CLASS',
        'engine_constants::pack_lower_u64',
        'is_effective_void_or_self_closing',
        'is_rawtext_packed',
        'next_foreign_state',
        'engine_constants::should_implicitly_close',
        'RAWTEXT_FIRST_BYTE_MASK',
        'TAG_END_LUT',
      ]) {
        if (!src.includes(sym)) {
          mismatches.push(`${nfaRel} (expected ${sym} reference)`)
        }
      }
    }
  }

  return mismatches
}

export function checkCoreAndDistillConsumers(root: string): string[] {
  const mismatches: string[] = []
  // Rust & Rattle core must use generated STRPOOL_ARENA_BIT / STRPOOL_ARENA_MASK.
  for (const coreRel of [
    'rust/dom/src/core.rs',
    'rattle/dom_core/src/core.rt',
  ]) {
    const coreAbs = path.join(root, coreRel)
    if (existsSync(coreAbs)) {
      const src = readFileSync(coreAbs, 'utf8')
      if (/0x8000_0000|0x7fff_ffff/i.test(src)) {
        mismatches.push(
          `${coreRel} (hardcoded arena mask 0x8000_0000/0x7fff_ffff should use STRPOOL_ARENA_BIT/STRPOOL_ARENA_MASK)`,
        )
      }
      if (
        !src.includes('STRPOOL_ARENA_BIT') ||
        !src.includes('STRPOOL_ARENA_MASK')
      ) {
        mismatches.push(
          `${coreRel} (expected STRPOOL_ARENA_BIT and STRPOOL_ARENA_MASK references)`,
        )
      }
    }
  }

  // Rust & Rattle stream distill must use generated SWAR masks & no leaked hexes.
  for (const distillRel of [
    'rust/stream/src/distill.rs',
    'rattle/stream/src/distill.rt',
  ]) {
    const distillAbs = path.join(root, distillRel)
    if (existsSync(distillAbs)) {
      const src = readFileSync(distillAbs, 'utf8')
      if (
        /0x8080_8080_8080_8080|0x0101_0101_0101_0101|0x2626_2626_2626_2626|0x2020_2020/i.test(
          src,
        )
      ) {
        mismatches.push(
          `${distillRel} (hardcoded SWAR mask should use crate::engine_constants::SWAR_*)`,
        )
      }
      if (/0x9E37_79B9_7F4A_7C15/i.test(src)) {
        mismatches.push(
          `${distillRel} (hardcoded 0x9e37_79b9_7f4a_7c15 should use crate::engine_constants::FAST_PARSE_CACHE_HASH_MUL)`,
        )
      }
      if (
        /^const\s+(?:DISTILL_WS_LUT|DISTILL_ATTR_NAME_END|DISTILL_ONESHOT_NAME_END|DISTILL_TEXT_LUT|CSS_IDENT_SAFE_LUT):\s*\[u8;\s*256\]\s*=/m.test(
          src,
        )
      ) {
        mismatches.push(
          `${distillRel} (local 256-byte LUT should use generated crate::engine_constants::*)`,
        )
      }
      for (const sym of [
        'SWAR_HIGH_BITS',
        'SWAR_LOW_BITS',
        'SWAR_AMP_MASK',
        'SWAR_ASCII_CASE_32',
        'HEX_LOWER_DIGITS',
        'ai_tag_name_packed',
        'PATTR_HIDDEN',
        'is_rawtext_long',
        'is_non_rendered_packed',
        'is_ai_interactive_tag_packed',
        'is_ai_landmark_tag_packed',
        'is_ai_interactive_role',
        'is_implicit_closeable_packed',
        'HTML_WS_LUT',
        'DISTILL_ATTR_NAME_END',
        'DISTILL_ONESHOT_NAME_END',
        'DISTILL_TEXT_LUT',
        'CSS_IDENT_SAFE_LUT',
      ]) {
        if (!src.includes(sym)) {
          mismatches.push(`${distillRel} (expected ${sym} reference)`)
        }
      }
    }
  }

  return mismatches
}

export function checkPolicyAndCustomElementConsumers(root: string): string[] {
  const mismatches: string[] = []
  // Rust, Blood, & Rattle has_policy must use generated HAS_POLICY_MAX_ATTRS / *_WITNESS_MUL (no 1..=3 leak).
  for (const hpRel of [
    'rust/src/has_policy.rs',
    'blood/has/has_policy.blood',
    'rattle/has/src/has_policy.rt',
  ]) {
    const hpAbs = path.join(root, hpRel)
    if (existsSync(hpAbs)) {
      const src = readFileSync(hpAbs, 'utf8')
      if (/1\.\.=3\b/.test(src)) {
        mismatches.push(
          `${hpRel} (hardcoded 1..=3 should use HAS_POLICY_MAX_ATTRS)`,
        )
      }
      for (const sym of [
        'HAS_POLICY_MIN_WITNESS_MUL',
        'HAS_POLICY_DENSE_WITNESS_MUL',
      ]) {
        if (!src.includes(sym)) {
          mismatches.push(`${hpRel} (expected ${sym} reference)`)
        }
      }
    }
  }

  // Rust custom element reserved names must use generated CUSTOM_ELEMENT_RESERVED_NAMES.
  for (const ceRel of [
    'rust/dom/src/rtdom/custom_elements.rs',
    'rust/dom/src/rtdom/custom_element_state.rs',
    'rust/dom/src/rtdom/query/lite_host.rs',
  ]) {
    const ceAbs = path.join(root, ceRel)
    if (existsSync(ceAbs)) {
      const src = readFileSync(ceAbs, 'utf8')
      if (!src.includes('CUSTOM_ELEMENT_RESERVED_NAMES')) {
        mismatches.push(
          `${ceRel} (expected CUSTOM_ELEMENT_RESERVED_NAMES reference)`,
        )
      }
    }
  }

  // Rust & Rattle DOM void-tag helpers must delegate to generated is_void_packed.
  for (const voidRel of [
    'rust/dom/src/stream/matcher.rs',
    'rattle/dom_tree/src/tree.rt',
    'rattle/dom_html5/src/tree_builder.rt',
  ]) {
    const voidAbs = path.join(root, voidRel)
    if (existsSync(voidAbs)) {
      const src = readFileSync(voidAbs, 'utf8')
      if (!src.includes('is_void_packed') || !src.includes('pack_lower_u64')) {
        mismatches.push(
          `${voidRel} (expected generated is_void_packed and pack_lower_u64)`,
        )
      }
    }
  }

  return mismatches
}

export function checkRtdomQueryCore(root: string): string[] {
  const mismatches: string[] = []
  // Rust rtdom query & config must not leak FNV1a-64 / Bloom / Fibonacci hash hex literals.
  const rsQueryRel = 'rust/dom/src/rtdom/query.rs'
  const rsQueryAbs = path.join(root, rsQueryRel)
  if (existsSync(rsQueryAbs)) {
    const src = readFileSync(rsQueryAbs, 'utf8')
    if (/0xcbf2_9ce4_8422_2325|0x0100_0000_01b3|0x9e37_79b1/i.test(src)) {
      mismatches.push(
        `${rsQueryRel} (hardcoded FNV1a-64 or Fibonacci hash literal should use nwsapi_has::engine_constants::*)`,
      )
    }
    for (const sym of [
      'FNV1A_64_OFFSET',
      'FNV1A_64_PRIME',
      'FIB_HASH_MUL_32',
      'SELECTOR_SET_INIT_CAP_MAX',
      'FORM_READWRITE_INPUT_TYPES',
      'KNOWN_HTML_INPUT_TYPES',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${rsQueryRel} (expected ${sym} reference)`)
      }
    }
  }

  return mismatches
}

export function checkRtdomQueryFormAndConfig(root: string): string[] {
  const mismatches: string[] = []
  for (const rsFormConsumerRel of [
    'rust/dom/src/rtdom/query/lite_host.rs',
    'rust/dom/src/rtdom/query/jquery.rs',
  ]) {
    const abs = path.join(root, rsFormConsumerRel)
    if (existsSync(abs)) {
      const src = readFileSync(abs, 'utf8')
      if (!src.includes('KNOWN_HTML_INPUT_TYPES')) {
        mismatches.push(
          `${rsFormConsumerRel} (expected KNOWN_HTML_INPUT_TYPES reference)`,
        )
      }
    }
  }

  const rsSharedSoaRel = 'rust/wasm/src/shared_soa.rs'
  const rsSharedSoaAbs = path.join(root, rsSharedSoaRel)
  if (existsSync(rsSharedSoaAbs)) {
    const src = readFileSync(rsSharedSoaAbs, 'utf8')
    for (const sym of [
      'SHARED_SOA_COLUMN_COUNT',
      'SHARED_SOA_COL_TAG_ID',
      'SHARED_SOA_COL_RESULTS',
      'SHARED_SOA_MIN_STRIDE',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${rsSharedSoaRel} (expected ${sym} reference)`)
      }
    }
    if (/\bstride\s*\/\s*16\b|\[\s*0u32\s*;\s*16\s*\]/.test(src)) {
      mismatches.push(
        `${rsSharedSoaRel} (hardcoded 16 should use SHARED_SOA_MIN_STRIDE)`,
      )
    }
  }

  const rsConfigRel = 'rust/dom/src/rtdom/query/config.rs'
  const rsConfigAbs = path.join(root, rsConfigRel)
  if (existsSync(rsConfigAbs)) {
    const src = readFileSync(rsConfigAbs, 'utf8')
    if (/0x9e37_79b9/i.test(src)) {
      mismatches.push(
        `${rsConfigRel} (hardcoded 0x9e37_79b9 should use nwsapi_has::engine_constants::BLOOM_H2_SEED)`,
      )
    }
  }

  return mismatches
}

export function checkSimdAndBatchConsumers(root: string): string[] {
  const mismatches: string[] = []
  const rsSimdRel = 'rust/src/simd.rs'
  const rsSimdAbs = path.join(root, rsSimdRel)
  if (existsSync(rsSimdAbs)) {
    const src = readFileSync(rsSimdAbs, 'utf8')
    if (/0x9e37_79b9|0x85eb_ca6b/i.test(src)) {
      mismatches.push(
        `${rsSimdRel} (hardcoded Bloom hex literal should use crate::engine_constants::BLOOM_H2_*)`,
      )
    }
    if (!src.includes('NEON_BIT_WEIGHTS')) {
      mismatches.push(`${rsSimdRel} (expected NEON_BIT_WEIGHTS reference)`)
    }
    if (
      !src.includes('class_bloom_bits_bytes') ||
      !src.includes('attr_bloom_bits_bytes')
    ) {
      mismatches.push(
        `${rsSimdRel} (expected class_bloom_bits_bytes and attr_bloom_bits_bytes delegation)`,
      )
    }
  }

  const rtSimdRel = 'rattle/has/src/simd.rt'
  const rtSimdAbs = path.join(root, rtSimdRel)
  if (existsSync(rtSimdAbs)) {
    const src = readFileSync(rtSimdAbs, 'utf8')
    if (
      !src.includes('class_bloom_bits_bytes') ||
      !src.includes('attr_bloom_bits_bytes')
    ) {
      mismatches.push(
        `${rtSimdRel} (expected class_bloom_bits_bytes and attr_bloom_bits_bytes delegation)`,
      )
    }
  }

  const rsBatchRel = 'rust/src/jit/batch.rs'
  const rsBatchAbs = path.join(root, rsBatchRel)
  if (existsSync(rsBatchAbs)) {
    const src = readFileSync(rsBatchAbs, 'utf8')
    if (/^fn fnv1a_32\(/m.test(src)) {
      mismatches.push(
        `${rsBatchRel} (duplicated fnv1a_32 should re-export crate::simd::{attr_bloom_bits, class_bloom_bits})`,
      )
    }
  }

  return mismatches
}

export function checkSelectorAndBenchConsumers(root: string): string[] {
  const mismatches: string[] = []
  // Blood & Rattle SelectorSet must use generated SELECTOR_SET_INIT_CAP_MAX.
  for (const ssRel of [
    'blood/dom/selector_set.blood',
    'rattle/dom_query/src/selector_set.rt',
  ]) {
    const ssAbs = path.join(root, ssRel)
    if (existsSync(ssAbs)) {
      const src = readFileSync(ssAbs, 'utf8')
      if (!src.includes('SELECTOR_SET_INIT_CAP_MAX')) {
        mismatches.push(
          `${ssRel} (expected SELECTOR_SET_INIT_CAP_MAX reference)`,
        )
      }
    }
  }

  // All three native engine benches must enforce shared EXPECTED_* parity assertions and SimdBenchFixture.
  for (const benchRel of [
    'rust/dom/benches/selectors.rs',
    'blood/bench/main.blood',
    'rattle/bench/src/main.rt',
  ]) {
    const benchAbs = path.join(root, benchRel)
    if (existsSync(benchAbs)) {
      const src = readFileSync(benchAbs, 'utf8')
      for (const sym of [
        'EXPECTED_PARITY_COUNTS',
        'EXPECTED_SELECTOR_SET_TOTAL',
        'EXPECTED_SIMD_PREFILTER_4096',
        'EXPECTED_DISTILL_ELEMENTS',
        'SimdBenchFixture',
      ]) {
        if (!src.includes(sym)) {
          mismatches.push(
            `${benchRel} (missing shared bench parity symbol ${sym})`,
          )
        }
      }
    }
  }

  return mismatches
}

export function checkEngineConsumers(root: string): string[] {
  return [
    ...checkRtCoreConsumers(root),
    ...checkFastParseAndNfaConsumers(root),
    ...checkCoreAndDistillConsumers(root),
    ...checkPolicyAndCustomElementConsumers(root),
    ...checkRtdomQueryCore(root),
    ...checkRtdomQueryFormAndConfig(root),
    ...checkSimdAndBatchConsumers(root),
    ...checkSelectorAndBenchConsumers(root),
  ]
}
