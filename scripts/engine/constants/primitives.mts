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
    (BigInt(fp.SWAR_LOW_BITS) & BigInt('0xffffffff')) !==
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
