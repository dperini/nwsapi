export interface PresetSelectorEntry {
  selector: string
  expectedMatches: number
}

export interface EngineConstantsManifest {
  description: string
  queryCache: {
    QCACHE_SLOTS: number
    QCACHE_MASK: number
    QCACHE_MAX_STR_ENTRIES: number
    QCACHE_FIRST_MISS: string
    SELECTOR_SET_INIT_CAP_MAX: number
    BATCH_ARM_LIMIT: number
    BATCH_STEP_LIMIT: number
    JIT_CACHE_CAPACITY: number
    JIT_MAX_SELECTOR_BYTES: number
    JIT_COMPOUND_LIMIT: number
    NTH_ANB_LIMIT: number
    DIRTY_BATCH_MAX_ENTRIES: number
    STYLESHEET_CACHE_LIMIT: number
  }
  hashing: {
    FNV1A_32_OFFSET: string
    FNV1A_32_PRIME: string
    FNV1A_64_OFFSET: string
    FNV1A_64_PRIME: string
    BLOOM_H2_SEED: string
    BLOOM_H2_PRIME: string
    BLOOM_H1_SHIFT: number
    BLOOM_H2_SHIFT: number
    FIB_HASH_MUL_32: string
  }
  fastParse: {
    FAST_PARSE_TAG_CACHE_SLOTS: number
    FAST_PARSE_TAG_CACHE_SHIFT: number
    FAST_PARSE_ATTR_NAME_CACHE_SLOTS: number
    FAST_PARSE_ATTR_NAME_CACHE_SHIFT: number
    FAST_PARSE_CLASS_VAL_CACHE_SLOTS: number
    FAST_PARSE_CLASS_VAL_CACHE_MASK: number
    FAST_PARSE_CLASS_VAL_CACHE_SHIFT: number
    FAST_PARSE_CACHE_HASH_MUL: string
    FAST_PARSE_BYTES_HASH_K: string
    FAST_PARSE_LONG_TAG_BIT: string
    SWAR_HIGH_BITS: string
    SWAR_LOW_BITS: string
    SWAR_LOW_BITS_32: string
    SWAR_LOWER_GE_A: string
    SWAR_LOWER_GT_Z: string
    SWAR_AMP_MASK: string
    SWAR_ASCII_CASE_32: string
    STRPOOL_ARENA_BIT: string
    STRPOOL_ARENA_MASK: string
    FAST_PARSE_TF_BAILOUT: number
    FAST_PARSE_TF_CLOSES_P: number
    FAST_PARSE_TF_VOID: number
    FAST_PARSE_TF_HEADING: number
    FAST_PARSE_TF_TABLE_STRUCT: number
    FAST_PARSE_TF_RAWTEXT: number
    FAST_PARSE_TF_INBODY_SPECIAL: number
    FAST_PARSE_TF_TRACKED: number
    HEADING_TAGS: string[]
    TABLE_STRUCT_TAGS: string[]
    TRACKED_TAGS: string[]
    CLOSES_P_PACKED_TAGS: string[]
    CLOSES_P_LONG_TAGS: string[]
    BAILOUT_PACKED_TAGS: string[]
    BAILOUT_LONG_TAGS: string[]
    INBODY_SPECIAL_EXTRA_TAGS: string[]
  }
  treeVersion: {
    TREE_VERSION_SHIFT: number
    TREE_VERSION_ID_MASK: string
  }
  dom: {
    NODE_TYPE_ELEMENT: number
    NODE_TYPE_TEXT: number
    NODE_TYPE_PROCESSING_INSTRUCTION: number
    NODE_TYPE_COMMENT: number
    NODE_TYPE_DOCUMENT: number
    NODE_TYPE_DOCUMENT_TYPE: number
    NODE_TYPE_DOCUMENT_FRAGMENT: number
    NO_NODE: string
    HTML_NS: string
    SVG_NS: string
    MATHML_NS: string
    XML_NS: string
    XLINK_NS: string
    PREINTERNED_TAGS: string[]
    PREINTERNED_ATTRS: string[]
    CUSTOM_ELEMENT_RESERVED_NAMES: string[]
    KNOWN_HTML_INPUT_TYPES: string[]
    FORM_READWRITE_INPUT_TYPES: string[]
    FORM_NON_REQUIRED_INPUT_TYPES: string[]
  }
  unicode: {
    HTML_C1_CONTROL_START: string
    HTML_C1_CONTROL_END: string
    UTF16_SURROGATE_START: string
    UTF16_LOW_SURROGATE_START: string
    UTF16_SURROGATE_END: string
    UNICODE_SMP_BASE: string
    UNICODE_MAX_CODEPOINT: string
  }
  soaSimd: {
    NO_PARENT: string
    TAG_U8_ESCAPE: number
    TAG_U16_ESCAPE: string
    SOA_BIT_TAG: number
    SOA_BIT_CLS: number
    SOA_BIT_BLO: number
    SOA_BIT_BHI: number
    SHARED_SOA_COLUMN_COUNT: number
    SHARED_SOA_COL_TAG_ID: number
    SHARED_SOA_COL_CLASS_BITS: number
    SHARED_SOA_COL_CLASS_BITS_HI: number
    SHARED_SOA_COL_BLOOM_LO: number
    SHARED_SOA_COL_BLOOM_HI: number
    SHARED_SOA_COL_RESULTS: number
    SHARED_SOA_MIN_STRIDE: number
    NATIVE_SOA_SCAN_MIN_LEN: number
    NATIVE_SOA_FIRST_CHUNK: number
    NATIVE_SOA_MAX_SCRATCH: number
    SIMD_BENCH_LEN: number
    SIMD_BENCH_TAG_MOD: number
    SIMD_BENCH_CLASS_MOD: number
    SIMD_BENCH_BLOOM_LO_MOD: number
    SIMD_BENCH_CLASS_MATCH: string
    SIMD_BENCH_CLASS_DEFAULT: string
    SIMD_BENCH_BLOOM_LO_MATCH: string
    SIMD_BENCH_BLOOM_HI: string
    SIMD_BENCH_PRED_TAG: number
    NEON_BIT_WEIGHTS: number[]
  }
  stream: {
    DISTILL_DEFAULT_MAX_ELEMENTS: number
    DISTILL_DEFAULT_MAX_TEXT_LENGTH: number
    DISTILL_DEFAULT_MAX_BUFFERED_TAG_BYTES: number
    WIDE_NFA_WORDS: number
    WIDE_NFA_MAX_STATES: number
    CHUNK_FLAG_FOREIGN: string
    CHUNK_WIDE_IDX_MASK: string
    DISTILL_FRAME_HIDDEN: number
    DISTILL_FRAME_IN_FOREIGN: number
    DISTILL_FRAME_HAD_DISTILLED: number
    DISTILL_FRAME_TEXT_VALUE: number
    DISTILL_FRAME_IMPLICIT_CLOSEABLE: number
    DISTILL_NONE_U32: string
    HEX_LOWER_DIGITS: string
    VOLATILE_ID_RE_SOURCE: string
    PACKED_HTML_TAGS: string[]
    VOID_HTML_TAGS: string[]
    RAWTEXT_CORE_TAGS: string[]
    RAWTEXT_LEGACY_TAGS: string[]
    NON_RENDERED_TAGS: string[]
    AI_INTERACTIVE_TAGS: string[]
    AI_LANDMARK_TAGS: string[]
    AI_INTERACTIVE_ROLES: string[]
    IMPLICIT_CLOSEABLE_TAGS: string[]
    IMPLICIT_CLOSE_P_PACKED_TAGS: string[]
    IMPLICIT_CLOSE_P_LONG_TAGS: string[]
    RAWTEXT_LONG_TAGS: string[]
    FOREIGN_ROOT_TAGS: string[]
    FOREIGN_BREAKOUT_PACKED_TAGS: string[]
    FOREIGN_BREAKOUT_LONG_TAGS: string[]
    SERIALIZE_VOID_LEGACY_TAGS: string[]
    SERIALIZE_RAWTEXT_PACKED_TAGS: string[]
    AI_TEST_ATTRS: string[]
    AI_LABEL_ATTRS: string[]
    PACKED_STREAM_ATTRS: string[]
  }
  hasPolicy: {
    HOST_MODEL_ID: string
    HAS_POLICY_MIN_ANCHORS: number
    HAS_POLICY_MAX_ANCHORS: number
    HAS_POLICY_MIN_WITNESSES: number
    HAS_POLICY_MAX_WITNESSES: number
    HAS_POLICY_MAX_ATTRS: number
    HAS_POLICY_MIN_WITNESS_MUL: number
    HAS_POLICY_DENSE_WITNESS_MUL: number
    HAS_POLICY_MIN_RATIO: number
    HAS_POLICY_MAX_RATIO: number
    HAS_POLICY_CHROMIUM_THRESHOLD: number
    HAS_POLICY_JSDOM_THRESHOLD: number
    HAS_POLICY_CHROMIUM_H0: number[]
    HAS_POLICY_CHROMIUM_H1: number[]
    HAS_POLICY_CHROMIUM_H2: number[]
    HAS_POLICY_CHROMIUM_H3: number[]
    HAS_POLICY_CHROMIUM_OUT: number[]
    HAS_POLICY_JSDOM_W: number[]
  }
  parity: {
    EXPECTED_SELECTOR_SET_TOTAL: number
    EXPECTED_SIMD_PREFILTER_4096: number
    EXPECTED_DISTILL_ELEMENTS: number
    PRESET_SELECTORS: PresetSelectorEntry[]
  }
}

export type ScalarKind =
  | 'usize'
  | 'u8'
  | 'hex16'
  | 'u32'
  | 'shift64'
  | 'u64'
  | 'i64'
  | 'hex32'
  | 'hex64'
  | 'f64'
  | 'str'

export type EmitScope = 'has' | 'stream' | 'both'
export type ConstantGroup = Exclude<
  keyof EngineConstantsManifest,
  'description'
>

export interface ConstSpec {
  group: ConstantGroup
  name: string
  kind: ScalarKind
  scope: EmitScope
  blood: boolean
  value: (c: EngineConstantsManifest) => number | string
}

export interface F64ArraySpec {
  name: keyof EngineConstantsManifest['hasPolicy']
  expectedLen: number
  values: (c: EngineConstantsManifest) => readonly number[]
}

export const HAS_POLICY_WEIGHT_SPECS: readonly F64ArraySpec[] = [
  {
    name: 'HAS_POLICY_CHROMIUM_H0',
    expectedLen: 7,
    values: c => c.hasPolicy.HAS_POLICY_CHROMIUM_H0,
  },
  {
    name: 'HAS_POLICY_CHROMIUM_H1',
    expectedLen: 7,
    values: c => c.hasPolicy.HAS_POLICY_CHROMIUM_H1,
  },
  {
    name: 'HAS_POLICY_CHROMIUM_H2',
    expectedLen: 7,
    values: c => c.hasPolicy.HAS_POLICY_CHROMIUM_H2,
  },
  {
    name: 'HAS_POLICY_CHROMIUM_H3',
    expectedLen: 7,
    values: c => c.hasPolicy.HAS_POLICY_CHROMIUM_H3,
  },
  {
    name: 'HAS_POLICY_CHROMIUM_OUT',
    expectedLen: 5,
    values: c => c.hasPolicy.HAS_POLICY_CHROMIUM_OUT,
  },
  {
    name: 'HAS_POLICY_JSDOM_W',
    expectedLen: 7,
    values: c => c.hasPolicy.HAS_POLICY_JSDOM_W,
  },
]

type SpecRow = readonly [ConstantGroup, string, ScalarKind, EmitScope, boolean]

const RAW_SPEC_ROWS: readonly SpecRow[] = [
  ['queryCache', 'QCACHE_SLOTS', 'usize', 'has', true],
  ['queryCache', 'QCACHE_MASK', 'usize', 'has', true],
  ['queryCache', 'QCACHE_MAX_STR_ENTRIES', 'usize', 'has', true],
  ['queryCache', 'QCACHE_FIRST_MISS', 'hex64', 'has', true],
  ['queryCache', 'SELECTOR_SET_INIT_CAP_MAX', 'usize', 'has', true],
  ['queryCache', 'BATCH_ARM_LIMIT', 'usize', 'has', false],
  ['queryCache', 'BATCH_STEP_LIMIT', 'usize', 'has', false],
  ['queryCache', 'JIT_CACHE_CAPACITY', 'usize', 'has', false],
  ['queryCache', 'JIT_MAX_SELECTOR_BYTES', 'usize', 'has', false],
  ['queryCache', 'JIT_COMPOUND_LIMIT', 'usize', 'has', false],
  ['queryCache', 'NTH_ANB_LIMIT', 'i64', 'has', false],
  ['queryCache', 'DIRTY_BATCH_MAX_ENTRIES', 'usize', 'has', false],
  ['queryCache', 'STYLESHEET_CACHE_LIMIT', 'usize', 'has', false],

  ['hashing', 'FNV1A_32_OFFSET', 'hex32', 'has', true],
  ['hashing', 'FNV1A_32_PRIME', 'hex32', 'has', true],
  ['hashing', 'FNV1A_64_OFFSET', 'hex64', 'both', true],
  ['hashing', 'FNV1A_64_PRIME', 'hex64', 'both', true],
  ['hashing', 'BLOOM_H2_SEED', 'hex32', 'has', true],
  ['hashing', 'BLOOM_H2_PRIME', 'hex32', 'has', true],
  ['hashing', 'BLOOM_H1_SHIFT', 'u32', 'has', true],
  ['hashing', 'BLOOM_H2_SHIFT', 'u32', 'has', true],
  ['hashing', 'FIB_HASH_MUL_32', 'hex32', 'has', false],

  ['fastParse', 'FAST_PARSE_TAG_CACHE_SLOTS', 'usize', 'both', false],
  ['fastParse', 'FAST_PARSE_TAG_CACHE_SHIFT', 'shift64', 'both', false],
  ['fastParse', 'FAST_PARSE_ATTR_NAME_CACHE_SLOTS', 'usize', 'has', false],
  ['fastParse', 'FAST_PARSE_ATTR_NAME_CACHE_SHIFT', 'shift64', 'has', false],
  ['fastParse', 'FAST_PARSE_CLASS_VAL_CACHE_SLOTS', 'usize', 'has', true],
  ['fastParse', 'FAST_PARSE_CLASS_VAL_CACHE_MASK', 'usize', 'has', true],
  ['fastParse', 'FAST_PARSE_CLASS_VAL_CACHE_SHIFT', 'shift64', 'has', true],
  ['fastParse', 'FAST_PARSE_CACHE_HASH_MUL', 'hex64', 'both', true],
  ['fastParse', 'FAST_PARSE_BYTES_HASH_K', 'hex64', 'both', true],
  ['fastParse', 'FAST_PARSE_LONG_TAG_BIT', 'hex64', 'has', false],
  ['fastParse', 'SWAR_HIGH_BITS', 'hex64', 'both', true],
  ['fastParse', 'SWAR_LOW_BITS', 'hex64', 'both', true],
  ['fastParse', 'SWAR_LOW_BITS_32', 'hex32', 'both', false],
  ['fastParse', 'SWAR_LOWER_GE_A', 'hex64', 'both', true],
  ['fastParse', 'SWAR_LOWER_GT_Z', 'hex64', 'both', true],
  ['fastParse', 'SWAR_AMP_MASK', 'hex64', 'stream', false],
  ['fastParse', 'SWAR_ASCII_CASE_32', 'hex32', 'stream', false],
  ['fastParse', 'STRPOOL_ARENA_BIT', 'hex32', 'has', true],
  ['fastParse', 'STRPOOL_ARENA_MASK', 'hex32', 'has', true],
  ['fastParse', 'FAST_PARSE_TF_BAILOUT', 'u8', 'has', false],
  ['fastParse', 'FAST_PARSE_TF_CLOSES_P', 'u8', 'has', false],
  ['fastParse', 'FAST_PARSE_TF_VOID', 'u8', 'has', false],
  ['fastParse', 'FAST_PARSE_TF_HEADING', 'u8', 'has', false],
  ['fastParse', 'FAST_PARSE_TF_TABLE_STRUCT', 'u8', 'has', false],
  ['fastParse', 'FAST_PARSE_TF_RAWTEXT', 'u8', 'has', false],
  ['fastParse', 'FAST_PARSE_TF_INBODY_SPECIAL', 'u8', 'has', false],
  ['fastParse', 'FAST_PARSE_TF_TRACKED', 'u8', 'has', false],

  ['treeVersion', 'TREE_VERSION_SHIFT', 'shift64', 'has', true],
  ['treeVersion', 'TREE_VERSION_ID_MASK', 'hex64', 'has', true],

  ['dom', 'NODE_TYPE_ELEMENT', 'u8', 'has', false],
  ['dom', 'NODE_TYPE_TEXT', 'u8', 'has', false],
  ['dom', 'NODE_TYPE_PROCESSING_INSTRUCTION', 'u8', 'has', false],
  ['dom', 'NODE_TYPE_COMMENT', 'u8', 'has', false],
  ['dom', 'NODE_TYPE_DOCUMENT', 'u8', 'has', false],
  ['dom', 'NODE_TYPE_DOCUMENT_TYPE', 'u8', 'has', false],
  ['dom', 'NODE_TYPE_DOCUMENT_FRAGMENT', 'u8', 'has', false],
  ['dom', 'NO_NODE', 'hex32', 'has', true],
  ['dom', 'HTML_NS', 'str', 'has', false],
  ['dom', 'SVG_NS', 'str', 'has', false],
  ['dom', 'MATHML_NS', 'str', 'has', false],
  ['dom', 'XML_NS', 'str', 'has', false],
  ['dom', 'XLINK_NS', 'str', 'has', false],

  ['unicode', 'HTML_C1_CONTROL_START', 'hex32', 'both', false],
  ['unicode', 'HTML_C1_CONTROL_END', 'hex32', 'both', false],
  ['unicode', 'UTF16_SURROGATE_START', 'hex32', 'both', true],
  ['unicode', 'UTF16_LOW_SURROGATE_START', 'hex32', 'both', true],
  ['unicode', 'UTF16_SURROGATE_END', 'hex32', 'both', false],
  ['unicode', 'UNICODE_SMP_BASE', 'hex32', 'both', true],
  ['unicode', 'UNICODE_MAX_CODEPOINT', 'hex32', 'both', false],

  ['soaSimd', 'NO_PARENT', 'hex32', 'has', true],
  ['soaSimd', 'TAG_U8_ESCAPE', 'u8', 'has', true],
  ['soaSimd', 'TAG_U16_ESCAPE', 'hex16', 'has', true],
  ['soaSimd', 'SOA_BIT_TAG', 'u8', 'has', false],
  ['soaSimd', 'SOA_BIT_CLS', 'u8', 'has', false],
  ['soaSimd', 'SOA_BIT_BLO', 'u8', 'has', false],
  ['soaSimd', 'SOA_BIT_BHI', 'u8', 'has', false],
  ['soaSimd', 'SHARED_SOA_COLUMN_COUNT', 'usize', 'has', false],
  ['soaSimd', 'SHARED_SOA_COL_TAG_ID', 'usize', 'has', false],
  ['soaSimd', 'SHARED_SOA_COL_CLASS_BITS', 'usize', 'has', false],
  ['soaSimd', 'SHARED_SOA_COL_CLASS_BITS_HI', 'usize', 'has', false],
  ['soaSimd', 'SHARED_SOA_COL_BLOOM_LO', 'usize', 'has', false],
  ['soaSimd', 'SHARED_SOA_COL_BLOOM_HI', 'usize', 'has', false],
  ['soaSimd', 'SHARED_SOA_COL_RESULTS', 'usize', 'has', false],
  ['soaSimd', 'SHARED_SOA_MIN_STRIDE', 'usize', 'has', false],
  ['soaSimd', 'NATIVE_SOA_SCAN_MIN_LEN', 'usize', 'has', false],
  ['soaSimd', 'NATIVE_SOA_FIRST_CHUNK', 'usize', 'has', false],
  ['soaSimd', 'NATIVE_SOA_MAX_SCRATCH', 'usize', 'has', false],
  ['soaSimd', 'SIMD_BENCH_LEN', 'usize', 'has', true],
  ['soaSimd', 'SIMD_BENCH_TAG_MOD', 'usize', 'has', true],
  ['soaSimd', 'SIMD_BENCH_CLASS_MOD', 'usize', 'has', true],
  ['soaSimd', 'SIMD_BENCH_BLOOM_LO_MOD', 'usize', 'has', true],
  ['soaSimd', 'SIMD_BENCH_CLASS_MATCH', 'hex32', 'has', true],
  ['soaSimd', 'SIMD_BENCH_CLASS_DEFAULT', 'hex32', 'has', true],
  ['soaSimd', 'SIMD_BENCH_BLOOM_LO_MATCH', 'hex32', 'has', true],
  ['soaSimd', 'SIMD_BENCH_BLOOM_HI', 'hex32', 'has', true],
  ['soaSimd', 'SIMD_BENCH_PRED_TAG', 'u32', 'has', true],

  ['stream', 'DISTILL_DEFAULT_MAX_ELEMENTS', 'usize', 'both', true],
  ['stream', 'DISTILL_DEFAULT_MAX_TEXT_LENGTH', 'usize', 'both', true],
  ['stream', 'DISTILL_DEFAULT_MAX_BUFFERED_TAG_BYTES', 'usize', 'both', false],
  ['stream', 'WIDE_NFA_WORDS', 'usize', 'both', true],
  ['stream', 'WIDE_NFA_MAX_STATES', 'usize', 'both', false],
  ['stream', 'CHUNK_FLAG_FOREIGN', 'hex32', 'both', false],
  ['stream', 'CHUNK_WIDE_IDX_MASK', 'hex32', 'both', false],
  ['stream', 'DISTILL_FRAME_HIDDEN', 'u8', 'both', true],
  ['stream', 'DISTILL_FRAME_IN_FOREIGN', 'u8', 'both', true],
  ['stream', 'DISTILL_FRAME_HAD_DISTILLED', 'u8', 'both', true],
  ['stream', 'DISTILL_FRAME_TEXT_VALUE', 'u8', 'both', true],
  ['stream', 'DISTILL_FRAME_IMPLICIT_CLOSEABLE', 'u8', 'both', true],
  ['stream', 'DISTILL_NONE_U32', 'hex32', 'both', true],

  ['hasPolicy', 'HOST_MODEL_ID', 'str', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MIN_ANCHORS', 'u32', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MAX_ANCHORS', 'u32', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MIN_WITNESSES', 'u32', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MAX_WITNESSES', 'u32', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MAX_ATTRS', 'u8', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MIN_WITNESS_MUL', 'u32', 'has', true],
  ['hasPolicy', 'HAS_POLICY_DENSE_WITNESS_MUL', 'u32', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MIN_RATIO', 'f64', 'has', true],
  ['hasPolicy', 'HAS_POLICY_MAX_RATIO', 'f64', 'has', true],
  ['hasPolicy', 'HAS_POLICY_CHROMIUM_THRESHOLD', 'f64', 'has', true],
  ['hasPolicy', 'HAS_POLICY_JSDOM_THRESHOLD', 'f64', 'has', true],

  ['parity', 'EXPECTED_SELECTOR_SET_TOTAL', 'usize', 'has', true],
  ['parity', 'EXPECTED_SIMD_PREFILTER_4096', 'usize', 'has', true],
  ['parity', 'EXPECTED_DISTILL_ELEMENTS', 'usize', 'has', true],
]

export const CONST_SPECS: readonly ConstSpec[] = RAW_SPEC_ROWS.map(
  ([group, name, kind, scope, blood]) => ({
    group,
    name,
    kind,
    scope,
    blood,
    value(c: EngineConstantsManifest): number | string {
      const section = c[group] as Record<string, unknown>
      const raw = section[name]
      if (typeof raw !== 'number' && typeof raw !== 'string') {
        throw new Error(`Missing scalar ${group}.${name}`)
      }
      return raw
    },
  }),
)
