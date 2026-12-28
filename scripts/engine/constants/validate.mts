import { HAS_POLICY_WEIGHT_SPECS } from './specs.mts'
import type { EngineConstantsManifest } from './specs.mts'
import {
  assertByte,
  assertDisjointBitFlags,
  assertFiniteFloat,
  assertHex,
  assertPositiveInt,
  validateCacheAndHash,
  validateFastParseAndTree,
  validateFormInputTypes,
  validatePackedHtmlTags,
  validatePackedTagSubset,
  validatePreinternedDom,
  validateSharedSoaLayout,
  validateStringList,
} from './primitives.mts'

export {
  assertByte,
  assertDisjointBitFlags,
  assertFiniteFloat,
  assertHex,
  assertPositiveInt,
  assertPowerOfTwo,
  assertShiftMatchesSlots,
  validateCacheAndHash,
  validateFastParseAndTree,
  validateFormInputTypes,
  validatePackedHtmlTags,
  validatePackedTagSubset,
  validatePreinternedDom,
  validateSharedSoaLayout,
  validateStringList,
} from './primitives.mts'

export function validateDomSection(c: EngineConstantsManifest): void {
  const stringListKeys = new Set([
    'PREINTERNED_TAGS',
    'PREINTERNED_ATTRS',
    'CUSTOM_ELEMENT_RESERVED_NAMES',
    'KNOWN_HTML_INPUT_TYPES',
    'FORM_READWRITE_INPUT_TYPES',
    'FORM_NON_REQUIRED_INPUT_TYPES',
  ])
  for (const [k, v] of Object.entries(c.dom)) {
    if (k === 'NO_NODE') {
      assertHex(k, v as string, 8)
    } else if (k.endsWith('_NS')) {
      if (typeof v !== 'string' || !/^https?:\/\/www\.w3\.org\//.test(v)) {
        throw new Error(`Invalid W3C namespace URI dom.${k}: ${String(v)}`)
      }
    } else if (!stringListKeys.has(k)) {
      assertByte(k, v as number)
    }
  }
  validatePreinternedDom(c)
  validateFormInputTypes(c)
  validateSharedSoaLayout(c)
  validateStringList(
    'dom.CUSTOM_ELEMENT_RESERVED_NAMES',
    c.dom.CUSTOM_ELEMENT_RESERVED_NAMES,
    /^[a-z][a-z-]*-[a-z-]+$/,
  )
}

export function validateUnicodeBoundaries(c: EngineConstantsManifest): void {
  assertHex('HTML_C1_CONTROL_START', c.unicode.HTML_C1_CONTROL_START, 2)
  assertHex('HTML_C1_CONTROL_END', c.unicode.HTML_C1_CONTROL_END, 2)
  assertHex('UTF16_SURROGATE_START', c.unicode.UTF16_SURROGATE_START, 4)
  assertHex('UTF16_LOW_SURROGATE_START', c.unicode.UTF16_LOW_SURROGATE_START, 4)
  assertHex('UTF16_SURROGATE_END', c.unicode.UTF16_SURROGATE_END, 4)
  assertHex('UNICODE_SMP_BASE', c.unicode.UNICODE_SMP_BASE, 5)
  assertHex('UNICODE_MAX_CODEPOINT', c.unicode.UNICODE_MAX_CODEPOINT, 6)
  const bounds = [
    Number(c.unicode.HTML_C1_CONTROL_START),
    Number(c.unicode.HTML_C1_CONTROL_END),
    Number(c.unicode.UTF16_SURROGATE_START),
    Number(c.unicode.UTF16_LOW_SURROGATE_START),
    Number(c.unicode.UTF16_SURROGATE_END),
    Number(c.unicode.UNICODE_SMP_BASE),
    Number(c.unicode.UNICODE_MAX_CODEPOINT),
  ]
  for (let i = 1; i < bounds.length; i += 1) {
    if (bounds[i - 1]! >= bounds[i]!) {
      throw new Error('unicode boundary constants must be strictly ordered')
    }
  }
}

export function validateSoaSimdSection(c: EngineConstantsManifest): void {
  assertHex('NO_PARENT', c.soaSimd.NO_PARENT, 8)
  assertByte('TAG_U8_ESCAPE', c.soaSimd.TAG_U8_ESCAPE)
  assertHex('TAG_U16_ESCAPE', c.soaSimd.TAG_U16_ESCAPE, 4)
  assertDisjointBitFlags('soaSimd', [
    ['SOA_BIT_TAG', c.soaSimd.SOA_BIT_TAG],
    ['SOA_BIT_CLS', c.soaSimd.SOA_BIT_CLS],
    ['SOA_BIT_BLO', c.soaSimd.SOA_BIT_BLO],
    ['SOA_BIT_BHI', c.soaSimd.SOA_BIT_BHI],
  ])
  assertPositiveInt('SIMD_BENCH_LEN', c.soaSimd.SIMD_BENCH_LEN)
  assertPositiveInt('SIMD_BENCH_TAG_MOD', c.soaSimd.SIMD_BENCH_TAG_MOD)
  assertPositiveInt('SIMD_BENCH_CLASS_MOD', c.soaSimd.SIMD_BENCH_CLASS_MOD)
  assertPositiveInt(
    'SIMD_BENCH_BLOOM_LO_MOD',
    c.soaSimd.SIMD_BENCH_BLOOM_LO_MOD,
  )
  assertHex('SIMD_BENCH_CLASS_MATCH', c.soaSimd.SIMD_BENCH_CLASS_MATCH, 8)
  assertHex('SIMD_BENCH_CLASS_DEFAULT', c.soaSimd.SIMD_BENCH_CLASS_DEFAULT, 8)
  assertHex('SIMD_BENCH_BLOOM_LO_MATCH', c.soaSimd.SIMD_BENCH_BLOOM_LO_MATCH, 8)
  assertHex('SIMD_BENCH_BLOOM_HI', c.soaSimd.SIMD_BENCH_BLOOM_HI, 8)
  assertPositiveInt('SIMD_BENCH_PRED_TAG', c.soaSimd.SIMD_BENCH_PRED_TAG)
  if (
    !Array.isArray(c.soaSimd.NEON_BIT_WEIGHTS) ||
    c.soaSimd.NEON_BIT_WEIGHTS.length !== 16
  ) {
    throw new Error('soaSimd.NEON_BIT_WEIGHTS must be an array of 16 bytes')
  }
  for (let i = 0; i < 16; i += 1) {
    assertByte(`NEON_BIT_WEIGHTS[${i}]`, c.soaSimd.NEON_BIT_WEIGHTS[i]!)
  }
}

export function validateStreamCoreSection(c: EngineConstantsManifest): void {
  assertPositiveInt(
    'DISTILL_DEFAULT_MAX_ELEMENTS',
    c.stream.DISTILL_DEFAULT_MAX_ELEMENTS,
  )
  assertPositiveInt(
    'DISTILL_DEFAULT_MAX_TEXT_LENGTH',
    c.stream.DISTILL_DEFAULT_MAX_TEXT_LENGTH,
  )
  assertPositiveInt(
    'DISTILL_DEFAULT_MAX_BUFFERED_TAG_BYTES',
    c.stream.DISTILL_DEFAULT_MAX_BUFFERED_TAG_BYTES,
  )
  assertPositiveInt('WIDE_NFA_WORDS', c.stream.WIDE_NFA_WORDS)
  if (c.stream.WIDE_NFA_MAX_STATES !== c.stream.WIDE_NFA_WORDS * 64) {
    throw new Error('WIDE_NFA_MAX_STATES must equal WIDE_NFA_WORDS * 64')
  }
  assertHex('CHUNK_FLAG_FOREIGN', c.stream.CHUNK_FLAG_FOREIGN, 8)
  assertHex('CHUNK_WIDE_IDX_MASK', c.stream.CHUNK_WIDE_IDX_MASK, 8)
  const u32Max = 2 ** 32 - 1
  if (
    (Number(c.stream.CHUNK_FLAG_FOREIGN) ^
      Number(c.stream.CHUNK_WIDE_IDX_MASK)) >>>
      0 !==
    u32Max
  ) {
    throw new Error(
      'CHUNK_WIDE_IDX_MASK must be bitwise complement of CHUNK_FLAG_FOREIGN',
    )
  }
  assertDisjointBitFlags('stream.distillFrame', [
    ['DISTILL_FRAME_HIDDEN', c.stream.DISTILL_FRAME_HIDDEN],
    ['DISTILL_FRAME_IN_FOREIGN', c.stream.DISTILL_FRAME_IN_FOREIGN],
    ['DISTILL_FRAME_HAD_DISTILLED', c.stream.DISTILL_FRAME_HAD_DISTILLED],
    ['DISTILL_FRAME_TEXT_VALUE', c.stream.DISTILL_FRAME_TEXT_VALUE],
    [
      'DISTILL_FRAME_IMPLICIT_CLOSEABLE',
      c.stream.DISTILL_FRAME_IMPLICIT_CLOSEABLE,
    ],
  ])
  assertHex('DISTILL_NONE_U32', c.stream.DISTILL_NONE_U32, 8)
  if (c.stream.HEX_LOWER_DIGITS !== '0123456789abcdef') {
    throw new Error('stream.HEX_LOWER_DIGITS must be "0123456789abcdef"')
  }
  if (
    typeof c.stream.VOLATILE_ID_RE_SOURCE !== 'string' ||
    c.stream.VOLATILE_ID_RE_SOURCE.length === 0
  ) {
    throw new Error('stream.VOLATILE_ID_RE_SOURCE must be a non-empty string')
  }
  const volatileRe = new RegExp(c.stream.VOLATILE_ID_RE_SOURCE, 'i')
  if (!volatileRe.source) {
    throw new Error('stream.VOLATILE_ID_RE_SOURCE must compile')
  }
}

export function validateStreamTagSubsets(c: EngineConstantsManifest): void {
  validatePackedHtmlTags(c.stream.PACKED_HTML_TAGS)
  const packedTagSet = new Set(c.stream.PACKED_HTML_TAGS)
  const preinternedTagSet = new Set(c.dom.PREINTERNED_TAGS.slice(2))
  for (const tag of c.dom.PREINTERNED_TAGS.slice(2)) {
    if (!packedTagSet.has(tag)) {
      throw new Error(
        `dom.PREINTERNED_TAGS entry "${tag}" must also be present in stream.PACKED_HTML_TAGS`,
      )
    }
  }
  for (const [name, tags] of [
    ['stream.VOID_HTML_TAGS', c.stream.VOID_HTML_TAGS],
    ['stream.RAWTEXT_CORE_TAGS', c.stream.RAWTEXT_CORE_TAGS],
    ['stream.RAWTEXT_LEGACY_TAGS', c.stream.RAWTEXT_LEGACY_TAGS],
    ['stream.NON_RENDERED_TAGS', c.stream.NON_RENDERED_TAGS],
    ['stream.AI_INTERACTIVE_TAGS', c.stream.AI_INTERACTIVE_TAGS],
    ['stream.AI_LANDMARK_TAGS', c.stream.AI_LANDMARK_TAGS],
    ['stream.IMPLICIT_CLOSEABLE_TAGS', c.stream.IMPLICIT_CLOSEABLE_TAGS],
    [
      'stream.IMPLICIT_CLOSE_P_PACKED_TAGS',
      c.stream.IMPLICIT_CLOSE_P_PACKED_TAGS,
    ],
    ['stream.FOREIGN_ROOT_TAGS', c.stream.FOREIGN_ROOT_TAGS],
    [
      'stream.FOREIGN_BREAKOUT_PACKED_TAGS',
      c.stream.FOREIGN_BREAKOUT_PACKED_TAGS,
    ],
    ['stream.SERIALIZE_VOID_LEGACY_TAGS', c.stream.SERIALIZE_VOID_LEGACY_TAGS],
    [
      'stream.SERIALIZE_RAWTEXT_PACKED_TAGS',
      c.stream.SERIALIZE_RAWTEXT_PACKED_TAGS,
    ],
    ['fastParse.HEADING_TAGS', c.fastParse.HEADING_TAGS],
    ['fastParse.TABLE_STRUCT_TAGS', c.fastParse.TABLE_STRUCT_TAGS],
    ['fastParse.TRACKED_TAGS', c.fastParse.TRACKED_TAGS],
    ['fastParse.CLOSES_P_PACKED_TAGS', c.fastParse.CLOSES_P_PACKED_TAGS],
    ['fastParse.BAILOUT_PACKED_TAGS', c.fastParse.BAILOUT_PACKED_TAGS],
    [
      'fastParse.INBODY_SPECIAL_EXTRA_TAGS',
      c.fastParse.INBODY_SPECIAL_EXTRA_TAGS,
    ],
  ] as const) {
    validatePackedTagSubset(name, tags, packedTagSet)
  }
  for (const tag of c.stream.VOID_HTML_TAGS) {
    if (!preinternedTagSet.has(tag)) {
      throw new Error(
        `stream.VOID_HTML_TAGS entry "${tag}" must also be present in dom.PREINTERNED_TAGS`,
      )
    }
  }
  const listChecks: ReadonlyArray<
    readonly [string, readonly string[], RegExp]
  > = [
    [
      'stream.IMPLICIT_CLOSE_P_LONG_TAGS',
      c.stream.IMPLICIT_CLOSE_P_LONG_TAGS,
      /^[a-z]{9,}$/,
    ],
    ['stream.RAWTEXT_LONG_TAGS', c.stream.RAWTEXT_LONG_TAGS, /^[a-z]{9,}$/],
    [
      'stream.FOREIGN_BREAKOUT_LONG_TAGS',
      c.stream.FOREIGN_BREAKOUT_LONG_TAGS,
      /^[a-z]{9,}$/,
    ],
    ['stream.AI_TEST_ATTRS', c.stream.AI_TEST_ATTRS, /^[a-z][a-z0-9-]*$/],
    ['stream.AI_LABEL_ATTRS', c.stream.AI_LABEL_ATTRS, /^[a-z][a-z0-9-]*$/],
    [
      'stream.PACKED_STREAM_ATTRS',
      c.stream.PACKED_STREAM_ATTRS,
      /^[a-z][a-z0-9-]{0,7}$/,
    ],
    [
      'fastParse.CLOSES_P_LONG_TAGS',
      c.fastParse.CLOSES_P_LONG_TAGS,
      /^[a-z]{9,}$/,
    ],
    [
      'fastParse.BAILOUT_LONG_TAGS',
      c.fastParse.BAILOUT_LONG_TAGS,
      /^[a-z]{9,}$/,
    ],
    ['stream.AI_INTERACTIVE_ROLES', c.stream.AI_INTERACTIVE_ROLES, /^[a-z]+$/],
  ]
  for (const [name, list, pattern] of listChecks) {
    validateStringList(name, list, pattern)
  }
  const preAttrs = new Set(c.dom.PREINTERNED_ATTRS)
  for (const attr of c.stream.PACKED_STREAM_ATTRS) {
    if (preAttrs.has(attr)) {
      throw new Error(
        `stream.PACKED_STREAM_ATTRS "${attr}" duplicates dom.PREINTERNED_ATTRS`,
      )
    }
  }
}

export function validateDomAndStream(c: EngineConstantsManifest): void {
  validateDomSection(c)
  validateUnicodeBoundaries(c)
  validateSoaSimdSection(c)
  validateStreamCoreSection(c)
  validateStreamTagSubsets(c)
}

export function validateHasPolicy(c: EngineConstantsManifest): void {
  const hp = c.hasPolicy
  if (typeof hp.HOST_MODEL_ID !== 'string' || hp.HOST_MODEL_ID.length === 0) {
    throw new Error('HOST_MODEL_ID must be a non-empty string')
  }
  assertPositiveInt('HAS_POLICY_MIN_ANCHORS', hp.HAS_POLICY_MIN_ANCHORS)
  assertPositiveInt('HAS_POLICY_MAX_ANCHORS', hp.HAS_POLICY_MAX_ANCHORS)
  if (hp.HAS_POLICY_MIN_ANCHORS > hp.HAS_POLICY_MAX_ANCHORS) {
    throw new Error('HAS_POLICY_MIN_ANCHORS must be <= HAS_POLICY_MAX_ANCHORS')
  }
  assertPositiveInt('HAS_POLICY_MIN_WITNESSES', hp.HAS_POLICY_MIN_WITNESSES)
  assertPositiveInt('HAS_POLICY_MAX_WITNESSES', hp.HAS_POLICY_MAX_WITNESSES)
  if (hp.HAS_POLICY_MIN_WITNESSES > hp.HAS_POLICY_MAX_WITNESSES) {
    throw new Error(
      'HAS_POLICY_MIN_WITNESSES must be <= HAS_POLICY_MAX_WITNESSES',
    )
  }
  assertByte('HAS_POLICY_MAX_ATTRS', hp.HAS_POLICY_MAX_ATTRS)
  assertPositiveInt('HAS_POLICY_MIN_WITNESS_MUL', hp.HAS_POLICY_MIN_WITNESS_MUL)
  assertPositiveInt(
    'HAS_POLICY_DENSE_WITNESS_MUL',
    hp.HAS_POLICY_DENSE_WITNESS_MUL,
  )
  assertFiniteFloat('HAS_POLICY_MIN_RATIO', hp.HAS_POLICY_MIN_RATIO)
  assertFiniteFloat('HAS_POLICY_MAX_RATIO', hp.HAS_POLICY_MAX_RATIO)
  if (hp.HAS_POLICY_MIN_RATIO > hp.HAS_POLICY_MAX_RATIO) {
    throw new Error('HAS_POLICY_MIN_RATIO must be <= HAS_POLICY_MAX_RATIO')
  }
  assertFiniteFloat(
    'HAS_POLICY_CHROMIUM_THRESHOLD',
    hp.HAS_POLICY_CHROMIUM_THRESHOLD,
  )
  assertFiniteFloat('HAS_POLICY_JSDOM_THRESHOLD', hp.HAS_POLICY_JSDOM_THRESHOLD)
  for (const spec of HAS_POLICY_WEIGHT_SPECS) {
    const arr = spec.values(c)
    if (!Array.isArray(arr) || arr.length !== spec.expectedLen) {
      throw new Error(
        `${spec.name} must be an array of ${spec.expectedLen} finite numbers`,
      )
    }
    for (let i = 0; i < arr.length; i += 1) {
      assertFiniteFloat(`${spec.name}[${i}]`, arr[i]!)
    }
  }
}

export function validateParity(c: EngineConstantsManifest): void {
  assertPositiveInt(
    'EXPECTED_SELECTOR_SET_TOTAL',
    c.parity.EXPECTED_SELECTOR_SET_TOTAL,
  )
  assertPositiveInt(
    'EXPECTED_SIMD_PREFILTER_4096',
    c.parity.EXPECTED_SIMD_PREFILTER_4096,
  )
  assertPositiveInt(
    'EXPECTED_DISTILL_ELEMENTS',
    c.parity.EXPECTED_DISTILL_ELEMENTS,
  )
  if (
    !Array.isArray(c.parity.PRESET_SELECTORS) ||
    c.parity.PRESET_SELECTORS.length === 0
  ) {
    throw new Error('parity.PRESET_SELECTORS must be a non-empty array')
  }
  let presetSum = 0
  for (const entry of c.parity.PRESET_SELECTORS) {
    if (typeof entry.selector !== 'string' || entry.selector.length === 0) {
      throw new Error('Preset selector must be a non-empty string')
    }
    assertPositiveInt(
      `PRESET_SELECTORS[${entry.selector}]`,
      entry.expectedMatches,
    )
    presetSum += entry.expectedMatches
  }
  if (presetSum !== c.parity.EXPECTED_SELECTOR_SET_TOTAL) {
    throw new Error(
      `Sum of PRESET_SELECTORS expectedMatches (${presetSum}) !== EXPECTED_SELECTOR_SET_TOTAL (${c.parity.EXPECTED_SELECTOR_SET_TOTAL})`,
    )
  }
}

export function validateConstants(c: EngineConstantsManifest): void {
  validateCacheAndHash(c)
  validateFastParseAndTree(c)
  validateDomAndStream(c)
  validateHasPolicy(c)
  validateParity(c)
}
