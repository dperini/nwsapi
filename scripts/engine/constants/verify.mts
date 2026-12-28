import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { EngineConstantsManifest } from './specs.mts'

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

export function checkBloodDtags(
  distillAbs: string,
  distillRel: string,
): string[] {
  const mismatches: string[] = []
  const src = readFileSync(distillAbs, 'utf8')
  const re =
    /^(?:pub\s+)?const\s+DTAG_([A-Z0-9]+):\s*u64\s*=\s*(0x[0-9a-fA-F]+)u64\b/gm
  let match: RegExpExecArray | null = re.exec(src)
  while (match !== null) {
    const tagRaw = match[1]
    if (tagRaw) {
      mismatches.push(
        `${distillRel} (hand-packed const DTAG_${tagRaw} should use generated stream.PTAG_${tagRaw})`,
      )
    }
    match = re.exec(src)
  }
  if (!src.includes('stream.PTAG_')) {
    mismatches.push(
      `${distillRel} (expected generated stream.PTAG_* references)`,
    )
  }
  if (/14695981039346656037|1099511628211/.test(src)) {
    mismatches.push(
      `${distillRel} (decimal FNV1a-64 literal should use stream.FNV1A_64_OFFSET / stream.FNV1A_64_PRIME)`,
    )
  }
  if (
    !src.includes('stream.FNV1A_64_OFFSET') ||
    !src.includes('stream.pack_lower_u64') ||
    !src.includes('stream.is_non_rendered_packed') ||
    !src.includes('stream.is_ai_interactive_tag_packed') ||
    !src.includes('stream.is_ai_landmark_tag_packed') ||
    !src.includes('stream.ai_tag_name_packed') ||
    !src.includes('stream.PATTR_HIDDEN') ||
    !src.includes('stream.is_ai_interactive_role') ||
    !src.includes('stream.is_implicit_closeable_packed') ||
    !src.includes('stream.should_implicitly_close') ||
    !src.includes('stream.is_rawtext_packed') ||
    !src.includes('stream.next_foreign_state') ||
    !src.includes('stream.DISTILL_ONESHOT_NAME_END') ||
    !src.includes('stream.CSS_IDENT_SAFE_LUT')
  ) {
    mismatches.push(
      `${distillRel} (expected generated stream.FNV1A_64_OFFSET, pack_lower_u64, ai_tag_name_packed, PATTR_HIDDEN, implicit-close, rawtext/foreign, LUTs, and AI/non-rendered tag helpers)`,
    )
  }
  if (/0xffffffffffffffffu64\b/i.test(src)) {
    mismatches.push(
      `${distillRel} (raw 0xffffffffffffffffu64 should use generated stream.pack_lower_u64)`,
    )
  }
  return mismatches
}

export function checkBloodInvariants(
  root: string,
  c: EngineConstantsManifest,
): string[] {
  const mismatches: string[] = []

  // 1. Blood 0.0.19 requires integer literals in `[T; N]` array type syntax.
  const treeRel = 'blood/dom/tree.blood'
  const treeAbs = path.join(root, treeRel)
  if (existsSync(treeAbs)) {
    const src = readFileSync(treeAbs, 'utf8')
    const qSlots = c.queryCache.QCACHE_SLOTS
    const checks: Array<[string, RegExp]> = [
      [
        `first_keys: [u64; ${qSlots}]`,
        new RegExp(`pub first_keys:\\s*\\[u64;\\s*${qSlots}\\]`),
      ],
      [
        `first_vals: [u64; ${qSlots}]`,
        new RegExp(`pub first_vals:\\s*\\[u64;\\s*${qSlots}\\]`),
      ],
      [
        `select_keys: [u64; ${qSlots}]`,
        new RegExp(`pub select_keys:\\s*\\[u64;\\s*${qSlots}\\]`),
      ],
      [
        `select_vals: [Vec<u32>; ${qSlots}]`,
        new RegExp(`pub select_vals:\\s*\\[Vec<u32>;\\s*${qSlots}\\]`),
      ],
    ]
    for (const [label, re] of checks) {
      if (!re.test(src)) {
        mismatches.push(`${treeRel} (expected ${label})`)
      }
    }
    if (/0xffffu(?:16|32)\b/i.test(src)) {
      mismatches.push(
        `${treeRel} (raw 0xffff literal should use TAG_U16_ESCAPE)`,
      )
    }
    if (!src.includes('has.pack_u64')) {
      mismatches.push(
        `${treeRel} (expected generated has.pack_u64 delegation in pack_exact_u64)`,
      )
    }
    if (!src.includes('stream.DISTILL_ONESHOT_NAME_END')) {
      mismatches.push(
        `${treeRel} (expected generated stream.DISTILL_ONESHOT_NAME_END LUT)`,
      )
    }
  }

  const wideRel = 'blood/stream/wide_nfa.blood'
  const wideAbs = path.join(root, wideRel)
  if (existsSync(wideAbs)) {
    const src = readFileSync(wideAbs, 'utf8')
    const words = c.stream.WIDE_NFA_WORDS
    if (!new RegExp(`pub words:\\s*\\[u64;\\s*${words}\\]`).test(src)) {
      mismatches.push(`${wideRel} (expected pub words: [u64; ${words}])`)
    }
  }

  // 2. Verify blood/stream/distill.blood uses generated PTAG_*, FNV1A_64_*, swar_lower_u64.
  const distillRel = 'blood/stream/distill.blood'
  const distillAbs = path.join(root, distillRel)
  if (existsSync(distillAbs)) {
    mismatches.push(...checkBloodDtags(distillAbs, distillRel))
  }

  // 3. Verify blood/dom/core.blood delegates to generated lookup_preinterned_*_packed & swar_lower_u64.
  const bloodCoreRel = 'blood/dom/core.blood'
  const bloodCoreAbs = path.join(root, bloodCoreRel)
  if (existsSync(bloodCoreAbs)) {
    const src = readFileSync(bloodCoreAbs, 'utf8')
    if (
      /if\s+p\s*==\s*(?:0x[0-9a-fA-F]+u64|has\.P(?:TAG|ATTR)_[A-Z0-9]+)\s*\{\s*return\s+(?:TID|AID)_/.test(
        src,
      )
    ) {
      mismatches.push(
        `${bloodCoreRel} (hand-written lookup_preinterned_*_packed branches should delegate to has.lookup_preinterned_*_packed)`,
      )
    }
    for (const sym of [
      'has.lookup_preinterned_tag_packed',
      'has.lookup_preinterned_attr_packed',
      'has.pack_lower_u64',
      'has.is_void_tid',
      'has.TAG_U16_ESCAPE_U32',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${bloodCoreRel} (expected ${sym} delegation)`)
      }
    }
    if (/=\s*65535u32\b/.test(src)) {
      mismatches.push(
        `${bloodCoreRel} (raw 65535u32 should use has.TAG_U16_ESCAPE_U32)`,
      )
    }
    if (
      /str_eq_dom\(tag,\s*"div"\)/.test(src) ||
      !src.includes('has.PTAG_DIV')
    ) {
      mismatches.push(
        `${bloodCoreRel} (tag_code_from_str should use SWAR pack_lower_str + has.PTAG_*)`,
      )
    }
  }

  // 3b. Verify blood/stream/{scanner,nfa}.blood & blood/dom/fast_parse.blood use generated void/rawtext helpers.
  const bloodScannerRel = 'blood/stream/scanner.blood'
  const bloodScannerAbs = path.join(root, bloodScannerRel)
  if (existsSync(bloodScannerAbs)) {
    const src = readFileSync(bloodScannerAbs, 'utf8')
    for (const sym of [
      'stream.pack_lower_u64',
      'stream.is_void_packed',
      'stream.is_rawtext_core_packed',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${bloodScannerRel} (expected ${sym} delegation)`)
      }
    }
  }
  const bloodNfaRel = 'blood/stream/nfa.blood'
  const bloodNfaAbs = path.join(root, bloodNfaRel)
  if (existsSync(bloodNfaAbs)) {
    const src = readFileSync(bloodNfaAbs, 'utf8')
    if (
      !src.includes('stream.is_void_packed') ||
      !src.includes('stream.pack_lower_u64')
    ) {
      mismatches.push(
        `${bloodNfaRel} (expected stream.is_void_packed and stream.pack_lower_u64)`,
      )
    }
  }
  const bloodFpRel = 'blood/dom/fast_parse.blood'
  const bloodFpAbs = path.join(root, bloodFpRel)
  if (existsSync(bloodFpAbs)) {
    const src = readFileSync(bloodFpAbs, 'utf8')
    if (!src.includes('has.is_void_packed')) {
      mismatches.push(`${bloodFpRel} (expected has.is_void_packed delegation)`)
    }
  }

  // 4. Verify blood/dom/storage.blood uses generated PREINTERNED_*_NAMES and TAG_U16_ESCAPE.
  const bloodStorageRel = 'blood/dom/storage.blood'
  const bloodStorageAbs = path.join(root, bloodStorageRel)
  if (existsSync(bloodStorageAbs)) {
    const src = readFileSync(bloodStorageAbs, 'utf8')
    if (/v\.push\("#document"\)/.test(src) || /v\.push\("id"\)/.test(src)) {
      mismatches.push(
        `${bloodStorageRel} (hand-written preinterned pushes should loop over has.PREINTERNED_*_NAMES)`,
      )
    }
    if (
      !src.includes('has.PREINTERNED_TAG_NAMES') ||
      !src.includes('has.PREINTERNED_ATTR_NAMES')
    ) {
      mismatches.push(
        `${bloodStorageRel} (expected has.PREINTERNED_TAG_NAMES and has.PREINTERNED_ATTR_NAMES)`,
      )
    }
    if (/0xffffu(?:16|32)\b/i.test(src)) {
      mismatches.push(
        `${bloodStorageRel} (raw 0xffff literal should use TAG_U16_ESCAPE)`,
      )
    }
    if (/0xffffffffu32\b/i.test(src)) {
      mismatches.push(
        `${bloodStorageRel} (raw 0xffffffffu32 literal should use NONE_NODE)`,
      )
    }
  }

  // 5. Verify blood/has/lib.blood & blood/has/simd.blood use shared constants/helpers.
  const bloodHasLibRel = 'blood/has/lib.blood'
  const bloodHasLibAbs = path.join(root, bloodHasLibRel)
  if (existsSync(bloodHasLibAbs)) {
    const src = readFileSync(bloodHasLibAbs, 'utf8')
    if (/0xffffffffu32\b/i.test(src)) {
      mismatches.push(
        `${bloodHasLibRel} (raw 0xffffffffu32 should use NO_PARENT)`,
      )
    }
  }
  const bloodSimdRel = 'blood/has/simd.blood'
  const bloodSimdAbs = path.join(root, bloodSimdRel)
  if (existsSync(bloodSimdAbs)) {
    const src = readFileSync(bloodSimdAbs, 'utf8')
    if (
      !src.includes('class_bloom_bits_const') ||
      !src.includes('attr_bloom_bits_const')
    ) {
      mismatches.push(
        `${bloodSimdRel} (expected class_bloom_bits_const and attr_bloom_bits_const delegation)`,
      )
    }
  }

  return mismatches
}

export function checkEngineConsumers(root: string): string[] {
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
