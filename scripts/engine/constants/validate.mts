import { HAS_POLICY_WEIGHT_SPECS } from './specs.mts'
import type { EngineConstantsManifest } from './specs.mts'

export function assertPowerOfTwo(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0 || (value & (value - 1)) !== 0) {
    throw new Error(`${name} must be a positive power of two (got ${value})`)
  }
}

export function assertPositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer (got ${value})`)
  }
}

export function assertByte(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new Error(`${name} must be an integer in 0..=255 (got ${value})`)
  }
}

export function assertHex(
  name: string,
  value: string,
  maxHexDigits: number,
): void {
  if (
    typeof value !== 'string' ||
    !/^0x[0-9a-fA-F]+$/.test(value) ||
    value.length - 2 > maxHexDigits
  ) {
    throw new Error(
      `${name} must be a 0x-prefixed hex string <= ${maxHexDigits} hex digits (got ${value})`,
    )
  }
}

export function assertFiniteFloat(name: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number (got ${String(value)})`)
  }
}

export function assertShiftMatchesSlots(
  shiftName: string,
  shift: number,
  slotsName: string,
  slots: number,
): void {
  if (!Number.isInteger(shift) || shift < 33 || shift > 63) {
    throw new Error(`${shiftName} must be an integer in 33..=63 (got ${shift})`)
  }
  if (1n << BigInt(64 - shift) !== BigInt(slots)) {
    throw new Error(
      `${shiftName}=${shift} does not match ${slotsName}=${slots}`,
    )
  }
}

export function assertDisjointBitFlags(
  group: string,
  flags: ReadonlyArray<[string, number]>,
): void {
  let mask = 0
  for (const [name, value] of flags) {
    assertPowerOfTwo(name, value)
    if ((mask & value) !== 0) {
      throw new Error(`Overlapping bitflag ${name}=${value} in ${group}`)
    }
    mask |= value
  }
}

export function validateCacheAndHash(c: EngineConstantsManifest): void {
  assertPowerOfTwo('QCACHE_SLOTS', c.queryCache.QCACHE_SLOTS)
  if (c.queryCache.QCACHE_MASK !== c.queryCache.QCACHE_SLOTS - 1) {
    throw new Error('QCACHE_MASK must equal QCACHE_SLOTS - 1')
  }
  assertPositiveInt(
    'QCACHE_MAX_STR_ENTRIES',
    c.queryCache.QCACHE_MAX_STR_ENTRIES,
  )
  assertHex('QCACHE_FIRST_MISS', c.queryCache.QCACHE_FIRST_MISS, 16)
  assertPositiveInt(
    'SELECTOR_SET_INIT_CAP_MAX',
    c.queryCache.SELECTOR_SET_INIT_CAP_MAX,
  )
  assertPositiveInt('BATCH_ARM_LIMIT', c.queryCache.BATCH_ARM_LIMIT)
  assertPositiveInt('BATCH_STEP_LIMIT', c.queryCache.BATCH_STEP_LIMIT)
  assertPowerOfTwo('JIT_CACHE_CAPACITY', c.queryCache.JIT_CACHE_CAPACITY)
  assertPositiveInt(
    'JIT_MAX_SELECTOR_BYTES',
    c.queryCache.JIT_MAX_SELECTOR_BYTES,
  )
  assertPositiveInt('JIT_COMPOUND_LIMIT', c.queryCache.JIT_COMPOUND_LIMIT)
  assertPowerOfTwo('NTH_ANB_LIMIT', c.queryCache.NTH_ANB_LIMIT)
  assertPowerOfTwo(
    'DIRTY_BATCH_MAX_ENTRIES',
    c.queryCache.DIRTY_BATCH_MAX_ENTRIES,
  )
  assertPowerOfTwo(
    'STYLESHEET_CACHE_LIMIT',
    c.queryCache.STYLESHEET_CACHE_LIMIT,
  )
  assertHex('FNV1A_32_OFFSET', c.hashing.FNV1A_32_OFFSET, 8)
  assertHex('FNV1A_32_PRIME', c.hashing.FNV1A_32_PRIME, 8)
  assertHex('FNV1A_64_OFFSET', c.hashing.FNV1A_64_OFFSET, 16)
  assertHex('FNV1A_64_PRIME', c.hashing.FNV1A_64_PRIME, 16)
  assertHex('BLOOM_H2_SEED', c.hashing.BLOOM_H2_SEED, 8)
  assertHex('BLOOM_H2_PRIME', c.hashing.BLOOM_H2_PRIME, 8)
  assertPositiveInt('BLOOM_H1_SHIFT', c.hashing.BLOOM_H1_SHIFT)
  assertPositiveInt('BLOOM_H2_SHIFT', c.hashing.BLOOM_H2_SHIFT)
  assertHex('FIB_HASH_MUL_32', c.hashing.FIB_HASH_MUL_32, 8)
}

export function validateFastParseAndTree(c: EngineConstantsManifest): void {
  const fp = c.fastParse
  assertPowerOfTwo('FAST_PARSE_TAG_CACHE_SLOTS', fp.FAST_PARSE_TAG_CACHE_SLOTS)
  assertPowerOfTwo(
    'FAST_PARSE_ATTR_NAME_CACHE_SLOTS',
    fp.FAST_PARSE_ATTR_NAME_CACHE_SLOTS,
  )
  assertPowerOfTwo(
    'FAST_PARSE_CLASS_VAL_CACHE_SLOTS',
    fp.FAST_PARSE_CLASS_VAL_CACHE_SLOTS,
  )
  if (
    fp.FAST_PARSE_CLASS_VAL_CACHE_MASK !==
    fp.FAST_PARSE_CLASS_VAL_CACHE_SLOTS - 1
  ) {
    throw new Error('FAST_PARSE_CLASS_VAL_CACHE_MASK must equal SLOTS - 1')
  }
  assertShiftMatchesSlots(
    'FAST_PARSE_TAG_CACHE_SHIFT',
    fp.FAST_PARSE_TAG_CACHE_SHIFT,
    'FAST_PARSE_TAG_CACHE_SLOTS',
    fp.FAST_PARSE_TAG_CACHE_SLOTS,
  )
  assertShiftMatchesSlots(
    'FAST_PARSE_ATTR_NAME_CACHE_SHIFT',
    fp.FAST_PARSE_ATTR_NAME_CACHE_SHIFT,
    'FAST_PARSE_ATTR_NAME_CACHE_SLOTS',
    fp.FAST_PARSE_ATTR_NAME_CACHE_SLOTS,
  )
  assertShiftMatchesSlots(
    'FAST_PARSE_CLASS_VAL_CACHE_SHIFT',
    fp.FAST_PARSE_CLASS_VAL_CACHE_SHIFT,
    'FAST_PARSE_CLASS_VAL_CACHE_SLOTS',
    fp.FAST_PARSE_CLASS_VAL_CACHE_SLOTS,
  )
  assertHex('FAST_PARSE_CACHE_HASH_MUL', fp.FAST_PARSE_CACHE_HASH_MUL, 16)
  assertHex('FAST_PARSE_BYTES_HASH_K', fp.FAST_PARSE_BYTES_HASH_K, 16)
  assertHex('FAST_PARSE_LONG_TAG_BIT', fp.FAST_PARSE_LONG_TAG_BIT, 16)
  assertHex('SWAR_HIGH_BITS', fp.SWAR_HIGH_BITS, 16)
  assertHex('SWAR_LOW_BITS', fp.SWAR_LOW_BITS, 16)
  assertHex('SWAR_LOW_BITS_32', fp.SWAR_LOW_BITS_32, 8)
  assertHex('SWAR_LOWER_GE_A', fp.SWAR_LOWER_GE_A, 16)
  assertHex('SWAR_LOWER_GT_Z', fp.SWAR_LOWER_GT_Z, 16)
  assertHex('SWAR_AMP_MASK', fp.SWAR_AMP_MASK, 16)
  assertHex('SWAR_ASCII_CASE_32', fp.SWAR_ASCII_CASE_32, 8)
  if (BigInt(fp.SWAR_LOW_BITS) * 0x26n !== BigInt(fp.SWAR_AMP_MASK)) {
    throw new Error('SWAR_AMP_MASK must equal SWAR_LOW_BITS * 0x26')
  }
  if (
    (BigInt(fp.SWAR_LOW_BITS) & 0xffff_ffffn) !==
    BigInt(fp.SWAR_LOW_BITS_32)
  ) {
    throw new Error('SWAR_LOW_BITS_32 must equal low 32 bits of SWAR_LOW_BITS')
  }
  assertHex('STRPOOL_ARENA_BIT', fp.STRPOOL_ARENA_BIT, 8)
  assertHex('STRPOOL_ARENA_MASK', fp.STRPOOL_ARENA_MASK, 8)
  const u32Max = 2 ** 32 - 1
  if (
    (Number(fp.STRPOOL_ARENA_BIT) ^ Number(fp.STRPOOL_ARENA_MASK)) >>> 0 !==
    u32Max
  ) {
    throw new Error(
      'STRPOOL_ARENA_MASK must be bitwise complement of STRPOOL_ARENA_BIT',
    )
  }
  assertDisjointBitFlags('fastParse', [
    ['FAST_PARSE_TF_BAILOUT', fp.FAST_PARSE_TF_BAILOUT],
    ['FAST_PARSE_TF_CLOSES_P', fp.FAST_PARSE_TF_CLOSES_P],
    ['FAST_PARSE_TF_VOID', fp.FAST_PARSE_TF_VOID],
    ['FAST_PARSE_TF_HEADING', fp.FAST_PARSE_TF_HEADING],
    ['FAST_PARSE_TF_TABLE_STRUCT', fp.FAST_PARSE_TF_TABLE_STRUCT],
    ['FAST_PARSE_TF_RAWTEXT', fp.FAST_PARSE_TF_RAWTEXT],
    ['FAST_PARSE_TF_INBODY_SPECIAL', fp.FAST_PARSE_TF_INBODY_SPECIAL],
    ['FAST_PARSE_TF_TRACKED', fp.FAST_PARSE_TF_TRACKED],
  ])
  if (
    !Number.isInteger(c.treeVersion.TREE_VERSION_SHIFT) ||
    c.treeVersion.TREE_VERSION_SHIFT < 1 ||
    c.treeVersion.TREE_VERSION_SHIFT > 63
  ) {
    throw new Error('TREE_VERSION_SHIFT must be in 1..=63')
  }
  assertHex('TREE_VERSION_ID_MASK', c.treeVersion.TREE_VERSION_ID_MASK, 16)
}

export function validatePreinternedDom(c: EngineConstantsManifest): void {
  const tags = c.dom.PREINTERNED_TAGS
  if (
    !Array.isArray(tags) ||
    tags.length < 2 ||
    tags.length > 255 ||
    tags[0] !== '#document' ||
    tags[1] !== '#text'
  ) {
    throw new Error(
      'dom.PREINTERNED_TAGS must be 2..=255 entries starting with ["#document", "#text"]',
    )
  }
  const seenTags = new Set<string>(['#document', '#text'])
  for (let i = 2; i < tags.length; i += 1) {
    const tag = tags[i]!
    if (!/^[a-z][a-z0-9]{0,7}$/.test(tag) || seenTags.has(tag)) {
      throw new Error(`Invalid or duplicate dom.PREINTERNED_TAGS entry: ${tag}`)
    }
    seenTags.add(tag)
  }
  const attrs = c.dom.PREINTERNED_ATTRS
  if (!Array.isArray(attrs) || attrs.length === 0 || attrs.length > 32) {
    throw new Error('dom.PREINTERNED_ATTRS must have 1..=32 entries')
  }
  const seenAttrs = new Set<string>()
  for (const attr of attrs) {
    if (!/^[a-z][a-z0-9-]{0,7}$/.test(attr) || seenAttrs.has(attr)) {
      throw new Error(
        `Invalid or duplicate dom.PREINTERNED_ATTRS entry: ${attr}`,
      )
    }
    seenAttrs.add(attr)
  }
}

export function validatePackedHtmlTags(tags: readonly string[]): void {
  if (!Array.isArray(tags) || tags.length === 0) {
    throw new Error('stream.PACKED_HTML_TAGS must be a non-empty array')
  }
  const seen = new Set<string>()
  for (const tag of tags) {
    if (!/^[a-z][a-z0-9]{0,7}$/.test(tag) || seen.has(tag)) {
      throw new Error(`Invalid or duplicate stream.PACKED_HTML_TAGS: ${tag}`)
    }
    seen.add(tag)
  }
}

export function validatePackedTagSubset(
  name: string,
  tags: readonly string[],
  packedTagSet: ReadonlySet<string>,
): void {
  if (!Array.isArray(tags) || tags.length === 0) {
    throw new Error(`${name} must be a non-empty array`)
  }
  const seen = new Set<string>()
  for (const tag of tags) {
    if (seen.has(tag) || !packedTagSet.has(tag)) {
      throw new Error(
        `${name} entry "${tag}" is duplicate or missing from stream.PACKED_HTML_TAGS`,
      )
    }
    seen.add(tag)
  }
}

export function validateStringList(
  name: string,
  items: readonly string[],
  pattern: RegExp,
): void {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`${name} must be a non-empty array`)
  }
  const seen = new Set<string>()
  for (const item of items) {
    if (!pattern.test(item) || seen.has(item)) {
      throw new Error(`Invalid or duplicate ${name} entry: ${item}`)
    }
    seen.add(item)
  }
}

export function validateSharedSoaLayout(c: EngineConstantsManifest): void {
  const s = c.soaSimd
  assertPositiveInt('SHARED_SOA_COLUMN_COUNT', s.SHARED_SOA_COLUMN_COUNT)
  const cols = [
    s.SHARED_SOA_COL_TAG_ID,
    s.SHARED_SOA_COL_CLASS_BITS,
    s.SHARED_SOA_COL_CLASS_BITS_HI,
    s.SHARED_SOA_COL_BLOOM_LO,
    s.SHARED_SOA_COL_BLOOM_HI,
    s.SHARED_SOA_COL_RESULTS,
  ]
  if (cols.length !== s.SHARED_SOA_COLUMN_COUNT) {
    throw new Error('SHARED_SOA_COLUMN_COUNT must match SHARED_SOA_COL_* count')
  }
  const sorted = [...cols].toSorted((a, b) => a - b)
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i] !== i) {
      throw new Error('SHARED_SOA_COL_* indices must form 0..COLUMN_COUNT-1')
    }
  }
  assertPowerOfTwo('SHARED_SOA_MIN_STRIDE', s.SHARED_SOA_MIN_STRIDE)
  assertPowerOfTwo('NATIVE_SOA_SCAN_MIN_LEN', s.NATIVE_SOA_SCAN_MIN_LEN)
  assertPowerOfTwo('NATIVE_SOA_FIRST_CHUNK', s.NATIVE_SOA_FIRST_CHUNK)
  assertPowerOfTwo('NATIVE_SOA_MAX_SCRATCH', s.NATIVE_SOA_MAX_SCRATCH)
  if (
    s.NATIVE_SOA_SCAN_MIN_LEN > s.NATIVE_SOA_FIRST_CHUNK ||
    s.NATIVE_SOA_FIRST_CHUNK > s.NATIVE_SOA_MAX_SCRATCH
  ) {
    throw new Error(
      'NATIVE_SOA_SCAN_MIN_LEN <= NATIVE_SOA_FIRST_CHUNK <= NATIVE_SOA_MAX_SCRATCH required',
    )
  }
}

export function validateFormInputTypes(c: EngineConstantsManifest): void {
  validateStringList(
    'dom.KNOWN_HTML_INPUT_TYPES',
    c.dom.KNOWN_HTML_INPUT_TYPES,
    /^[a-z][a-z-]*$/,
  )
  validateStringList(
    'dom.FORM_READWRITE_INPUT_TYPES',
    c.dom.FORM_READWRITE_INPUT_TYPES,
    /^[a-z][a-z-]*$/,
  )
  validateStringList(
    'dom.FORM_NON_REQUIRED_INPUT_TYPES',
    c.dom.FORM_NON_REQUIRED_INPUT_TYPES,
    /^[a-z][a-z-]*$/,
  )
  const known = new Set(c.dom.KNOWN_HTML_INPUT_TYPES)
  const rw = new Set(c.dom.FORM_READWRITE_INPUT_TYPES)
  for (const t of c.dom.FORM_READWRITE_INPUT_TYPES) {
    if (!known.has(t)) {
      throw new Error(
        `FORM_READWRITE_INPUT_TYPES "${t}" missing from KNOWN_HTML_INPUT_TYPES`,
      )
    }
  }
  for (const t of c.dom.FORM_NON_REQUIRED_INPUT_TYPES) {
    if (!known.has(t) || rw.has(t)) {
      throw new Error(
        `FORM_NON_REQUIRED_INPUT_TYPES "${t}" must be in KNOWN_HTML_INPUT_TYPES and disjoint from FORM_READWRITE_INPUT_TYPES`,
      )
    }
  }
}

export function validateDomAndStream(c: EngineConstantsManifest): void {
  for (const [k, v] of Object.entries(c.dom)) {
    if (k === 'NO_NODE') {
      assertHex(k, v as string, 8)
    } else if (k.endsWith('_NS')) {
      if (typeof v !== 'string' || !/^https?:\/\/www\.w3\.org\//.test(v)) {
        throw new Error(`Invalid W3C namespace URI dom.${k}: ${String(v)}`)
      }
    } else if (
      k !== 'PREINTERNED_TAGS' &&
      k !== 'PREINTERNED_ATTRS' &&
      k !== 'CUSTOM_ELEMENT_RESERVED_NAMES' &&
      k !== 'KNOWN_HTML_INPUT_TYPES' &&
      k !== 'FORM_READWRITE_INPUT_TYPES' &&
      k !== 'FORM_NON_REQUIRED_INPUT_TYPES'
    ) {
      assertByte(k, v as number)
    }
  }
  assertHex('HTML_C1_CONTROL_START', c.unicode.HTML_C1_CONTROL_START, 2)
  assertHex('HTML_C1_CONTROL_END', c.unicode.HTML_C1_CONTROL_END, 2)
  assertHex('UTF16_SURROGATE_START', c.unicode.UTF16_SURROGATE_START, 4)
  assertHex('UTF16_LOW_SURROGATE_START', c.unicode.UTF16_LOW_SURROGATE_START, 4)
  assertHex('UTF16_SURROGATE_END', c.unicode.UTF16_SURROGATE_END, 4)
  assertHex('UNICODE_SMP_BASE', c.unicode.UNICODE_SMP_BASE, 5)
  assertHex('UNICODE_MAX_CODEPOINT', c.unicode.UNICODE_MAX_CODEPOINT, 6)
  if (
    Number(c.unicode.HTML_C1_CONTROL_START) >=
      Number(c.unicode.HTML_C1_CONTROL_END) ||
    Number(c.unicode.HTML_C1_CONTROL_END) >=
      Number(c.unicode.UTF16_SURROGATE_START) ||
    Number(c.unicode.UTF16_SURROGATE_START) >=
      Number(c.unicode.UTF16_LOW_SURROGATE_START) ||
    Number(c.unicode.UTF16_LOW_SURROGATE_START) >=
      Number(c.unicode.UTF16_SURROGATE_END) ||
    Number(c.unicode.UTF16_SURROGATE_END) >=
      Number(c.unicode.UNICODE_SMP_BASE) ||
    Number(c.unicode.UNICODE_SMP_BASE) >=
      Number(c.unicode.UNICODE_MAX_CODEPOINT)
  ) {
    throw new Error('unicode boundary constants must be strictly ordered')
  }
  validatePreinternedDom(c)
  validateFormInputTypes(c)
  validateSharedSoaLayout(c)
  validateStringList(
    'dom.CUSTOM_ELEMENT_RESERVED_NAMES',
    c.dom.CUSTOM_ELEMENT_RESERVED_NAMES,
    /^[a-z][a-z-]*-[a-z-]+$/,
  )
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
  validateStringList(
    'stream.IMPLICIT_CLOSE_P_LONG_TAGS',
    c.stream.IMPLICIT_CLOSE_P_LONG_TAGS,
    /^[a-z]{9,}$/,
  )
  validateStringList(
    'stream.RAWTEXT_LONG_TAGS',
    c.stream.RAWTEXT_LONG_TAGS,
    /^[a-z]{9,}$/,
  )
  validateStringList(
    'stream.FOREIGN_BREAKOUT_LONG_TAGS',
    c.stream.FOREIGN_BREAKOUT_LONG_TAGS,
    /^[a-z]{9,}$/,
  )
  validateStringList(
    'stream.AI_TEST_ATTRS',
    c.stream.AI_TEST_ATTRS,
    /^[a-z][a-z0-9-]*$/,
  )
  validateStringList(
    'stream.AI_LABEL_ATTRS',
    c.stream.AI_LABEL_ATTRS,
    /^[a-z][a-z0-9-]*$/,
  )
  validateStringList(
    'stream.PACKED_STREAM_ATTRS',
    c.stream.PACKED_STREAM_ATTRS,
    /^[a-z][a-z0-9-]{0,7}$/,
  )
  const preAttrs = new Set(c.dom.PREINTERNED_ATTRS)
  for (const attr of c.stream.PACKED_STREAM_ATTRS) {
    if (preAttrs.has(attr)) {
      throw new Error(
        `stream.PACKED_STREAM_ATTRS "${attr}" duplicates dom.PREINTERNED_ATTRS`,
      )
    }
  }
  validateStringList(
    'fastParse.CLOSES_P_LONG_TAGS',
    c.fastParse.CLOSES_P_LONG_TAGS,
    /^[a-z]{9,}$/,
  )
  validateStringList(
    'fastParse.BAILOUT_LONG_TAGS',
    c.fastParse.BAILOUT_LONG_TAGS,
    /^[a-z]{9,}$/,
  )
  validateStringList(
    'stream.AI_INTERACTIVE_ROLES',
    c.stream.AI_INTERACTIVE_ROLES,
    /^[a-z]+$/,
  )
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
