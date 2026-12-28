import type { EngineConstantsManifest } from '../constants/specs.mts'

export type EngineSite = 'rust' | 'blood' | 'rattle' | 'ts'

export interface FloorRule {
  id: string
  name: string
  description: string
  sites: readonly EngineSite[]
  sharedCount: (c: EngineConstantsManifest) => number
  siteSharedCount?: (c: EngineConstantsManifest, site: EngineSite) => number
  matchLine: (code: string, relPath: string, site: EngineSite) => string | null
}

export function findMatch(code: string, re: RegExp): string | null {
  const m = re.exec(code)
  return m ? m[0] : null
}

export const FLOOR_RULES: readonly FloorRule[] = [
  {
    id: 'hash-magic',
    name: 'Hash & Bloom Magic Constants',
    description:
      'FNV-1a, Bloom h2, Fibonacci, and fast-parse cache/bytes hash literals must come from engine-constants.json.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 11,
    matchLine: code =>
      findMatch(
        code,
        /\b(?:0x811c_?9dc5|0x0100_?0193|0xcbf2_?9ce4_?8422_?2325|0x0100_?0000_?01b3|0x9e37_?79b9_?7f4a_?7c15|0x517c_?c1b7_?2722_?0a95|0x9e37_?79b9|0x85eb_?ca6b|0x9e37_?79b1|2166136261|16777619|14695981039346656037|1099511628211)(?:_?(?:u32|u64|usize))?\b/i,
      ),
  },
  {
    id: 'swar-mask',
    name: 'SWAR Bitmask Constants',
    description:
      'SWAR ASCII lowercase, zero-byte, and ampersand bitmasks must come from generated SWAR_* constants.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 7,
    matchLine: code =>
      findMatch(
        code,
        /\b(?:0x8080_?8080_?8080_?8080|0x0101_?0101_?0101_?0101|0x0101_?0101|0x3f3f_?3f3f_?3f3f_?3f3f|0x2525_?2525_?2525_?2525|0x2626_?2626_?2626_?2626|0x2020_?2020)(?:_?(?:u32|u64|usize))?\b/i,
      ),
  },
  {
    id: 'ascii-lut',
    name: '256-Byte ASCII Lookup Tables',
    description:
      '256-entry HTML whitespace, tag-end, attribute-end, text, and CSS-ident LUTs must be generated.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 7,
    matchLine: code =>
      findMatch(
        code,
        /\[\s*(?:u8|bool)\s*;\s*256\s*\]|Uint8Array\(\s*256\s*\)/,
      ),
  },
  {
    id: 'sentinel-literal',
    name: 'Sentinel, Escape & Mask Literals',
    description:
      'Engine sentinels (NO_NODE, NO_PARENT, QCACHE_FIRST_MISS, TAG_U16_ESCAPE, STRPOOL_ARENA_*) must use shared constants.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 9,
    matchLine: code =>
      findMatch(
        code,
        /\b(?:0xffff_?ffff_?ffff_?ffff(?:u64)?|0xffff_?ffff(?:u32)?|0x8000_?0000(?:u32)?|0x7fff_?ffff(?:u32)?|0xffff(?:u16|u32)?)\b|=\s*65535(?:u16|u32)?\b/i,
      ),
  },
  {
    id: 'html-tag-set',
    name: 'HTML / AI / Foreign / Implicit-Close Tag Sets',
    description:
      'Void, rawtext, foreign breakout, implicit-close, bailout, AI interactive/landmark, and custom-element reserved tag lists must be generated.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: c =>
      c.dom.PREINTERNED_TAGS.length +
      c.dom.PREINTERNED_ATTRS.length +
      c.dom.CUSTOM_ELEMENT_RESERVED_NAMES.length +
      c.stream.PACKED_HTML_TAGS.length +
      c.stream.AI_INTERACTIVE_ROLES.length +
      c.stream.AI_TEST_ATTRS.length +
      c.stream.AI_LABEL_ATTRS.length,
    matchLine: (code, relPath) => {
      if (
        /^(?:pub\s+)?const\s+(?:T_|DTAG_)[A-Z0-9]+\s*:\s*u64\s*=/.test(code)
      ) {
        return 'local packed tag alias'
      }
      if (
        /^(?:pub\s+)?const\s+(?:VOID|RAW_TEXT)\s*:\s*&\[&str\]\s*=/.test(code)
      ) {
        return 'local VOID/RAW_TEXT slice'
      }
      if (
        !relPath.includes('char_ref') &&
        !relPath.includes('html5') &&
        !relPath.includes('tree_builder') &&
        !relPath.includes('tokenizer') &&
        !relPath.includes('form.mts') &&
        !relPath.includes('content-editable.mts')
      ) {
        const longTag = findMatch(
          code,
          /"(?:blockquote|figcaption|plaintext|selectedcontent|foreignobject|annotation-xml)"|b"plaintext"/,
        )
        if (longTag) {
          return longTag
        }
      }
      return null
    },
  },
  {
    id: 'dom-namespace-uri',
    name: 'W3C DOM Namespace URIs',
    description:
      'HTML, SVG, MathML, XML, and XLink namespace URI strings must reference shared *_NS constants.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 5,
    matchLine: code =>
      findMatch(
        code,
        /['"]http:\/\/www\.w3\.org\/(?:1999\/xhtml|2000\/svg|1998\/Math\/MathML|XML\/1998\/namespace|1999\/xlink)['"]/,
      ),
  },
  {
    id: 'dom-node-type',
    name: 'W3C DOM NodeType Constants',
    description:
      'DOM nodeType constants (NODE_TYPE_* / *_NODE = 1..11) must delegate to shared engine_constants / constants.generated.mts.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 7,
    siteSharedCount: (_c, site) => (site === 'blood' ? 0 : 7),
    matchLine: code => {
      if (
        /engine_constants|constants\.generated|\bhas\.NODE_TYPE_/.test(code)
      ) {
        return null
      }
      return findMatch(
        code,
        /\bconst\s+(?:(?:ELEMENT|TEXT|PROCESSING_INSTRUCTION|COMMENT|DOCUMENT|DOCUMENT_TYPE|DOCUMENT_FRAGMENT)_NODE|NODE_TYPE_[A-Z_]+)\b[^=]*=\s*(?:1|3|7|8|9|10|11)(?:u8|u32)?\b/,
      )
    },
  },
  {
    id: 'unicode-boundary',
    name: 'Unicode, UTF-16 Surrogate & C1 Control Boundaries',
    description:
      'HTML C1 control bounds (0x80..=0x9F), UTF-16 surrogate bounds (0xD800, 0xDC00, 0xDFFF), SMP base (0x10000), and max code point (0x10FFFF) must use shared unicode constants.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 7,
    siteSharedCount: (_c, site) => (site === 'blood' ? 3 : 7),
    matchLine: (code, relPath) => {
      if (relPath.includes('char_ref') || relPath.includes('entities')) {
        return null
      }
      return findMatch(
        code,
        /\b0x80\s*\.\.=\s*0x9f\b|\b(?:0xd800|0xdc00|0xdfff|0x10_?000|0x10_?ffff)(?:u32|u16)?\b/i,
      )
    },
  },
  {
    id: 'shared-soa-layout',
    name: 'WASM / Native SharedSoA Slab Layout & Thresholds',
    description:
      'SharedSoA column indices/stride and native SoA scan/scratch thresholds must come from engine-constants.json.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 11,
    siteSharedCount: (_c, site) => (site === 'blood' ? 0 : 11),
    matchLine: (code, relPath) => {
      if (/engine_constants|constants\.generated/.test(code)) {
        return null
      }
      if (relPath.includes('shared_soa')) {
        const col = findMatch(
          code,
          /\bconst\s+(?:COLUMN_COUNT|COL_TAG_ID|COL_CLASS_BITS|COL_CLASS_BITS_HI|COL_BLOOM_LO|COL_BLOOM_HI|COL_RESULTS)\b|\bstride\s*\/\s*16\b|\[\s*0u32\s*;\s*16\s*\]/,
        )
        if (col) {
          return col
        }
      }
      if (relPath.includes('worker-twin')) {
        const twinCol = findMatch(code, /\bstrideBytes\s*\*\s*[2-6]\b/)
        if (twinCol) {
          return twinCol
        }
      }
      return findMatch(
        code,
        /\bconst\s+(?:NATIVE_SOA_SCAN_MIN_LEN|MAX_NATIVE_SCRATCH|NATIVE_FIRST_CHUNK|MAX_RETAINED_SCRATCH)\s*=\s*\d+/,
      )
    },
  },
  {
    id: 'form-and-ai-tables',
    name: 'Form Input Types, Packed Stream Attrs, AI Tag Lookup & Bloom Helpers',
    description:
      'HTML5 input type sets, packed stream attribute constants, AI tag-name lookup, and FNV1a/Bloom bit helpers must come from engine-constants.json.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: c =>
      c.dom.KNOWN_HTML_INPUT_TYPES.length +
      c.dom.FORM_READWRITE_INPUT_TYPES.length +
      c.dom.FORM_NON_REQUIRED_INPUT_TYPES.length +
      c.stream.PACKED_STREAM_ATTRS.length +
      c.stream.AI_INTERACTIVE_TAGS.length +
      c.stream.AI_LANDMARK_TAGS.length +
      4,
    siteSharedCount: (c, site) => {
      const formCount =
        c.dom.KNOWN_HTML_INPUT_TYPES.length +
        c.dom.FORM_READWRITE_INPUT_TYPES.length +
        c.dom.FORM_NON_REQUIRED_INPUT_TYPES.length
      const streamAiBloomCount =
        c.stream.PACKED_STREAM_ATTRS.length +
        c.stream.AI_INTERACTIVE_TAGS.length +
        c.stream.AI_LANDMARK_TAGS.length +
        4
      if (site === 'ts') {
        return formCount
      }
      if (site === 'blood') {
        return streamAiBloomCount
      }
      return formCount + streamAiBloomCount
    },
    matchLine: (code, relPath) => {
      if (/engine_constants|constants\.generated/.test(code)) {
        return null
      }
      const formMatch = findMatch(
        code,
        /\bconst\s+(?:READ_WRITE_INPUT_TYPES|NON_REQUIRED_INPUT_TYPES|READONLY_INPUT_TYPES|KNOWN_INPUT_TYPES)\b[^=]*=\s*(?:\{|&?\[)|['"]datetime-local['"]\s*,|_t\s*==\s*['"]datetime-local['"]|\(\s*hidden\|range\|color\|button\|submit\|reset\|image\s*\)/,
      )
      if (formMatch) {
        return formMatch
      }
      if (/^(?:pub\s+)?fn\s+fnv1a_32\s*\(/.test(code)) {
        return 'local fnv1a_32 helper'
      }
      if (
        relPath.includes('distill') &&
        /(?:TAG_DIALOG|PTAG_DIALOG)\s*(?:=>|\{)\s*return\b/.test(code)
      ) {
        return 'local 16-tag AI packed name switch'
      }
      return null
    },
  },
  {
    id: 'array-size-literal',
    name: 'Fixed-Size Array Capacity Literals',
    description:
      'Array type sizes matching manifest cache/NFA slots ([T; 32], [T; 256], [T; 4]) should use manifest constants where language syntax permits.',
    sites: ['rust', 'blood', 'rattle'],
    sharedCount: () => 6,
    matchLine: code =>
      findMatch(code, /\[\s*(?:u64|u32|Vec<u32>)\s*;\s*(?:32|256|4)\s*\]/),
  },
  {
    id: 'engine-limit-const',
    name: 'Engine Limits, Masks, Hex & Regex Constants',
    description:
      'Shared batch/JIT/nth/cache limits, RAWTEXT_FIRST_BYTE_MASK, HEX_LOWER_DIGITS, and VOLATILE_ID_RE must come from engine-constants.json.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: () => 14,
    matchLine: code => {
      if (/engine_constants::|\b(?:has|stream)\.[A-Z0-9_]+/.test(code)) {
        return null
      }
      return findMatch(
        code,
        /\bconst\s+(?:RAWTEXT_FIRST_BYTE_MASK|HEX|STEP_LIMIT|ARM_LIMIT|MAX_BATCH_ARMS|MAX_BATCH_STEPS|CACHE_CAPACITY|MAX_SELECTOR_BYTES|COMPOUND_LIMIT|MAX_DIRTY_BATCH_ENTRIES|STYLESHEET_CACHE_LIMIT)\b|\bconst\s+LIMIT\s*:\s*i64\s*=\s*1\s*<<\s*30\b|\bconst\s+VOLATILE_ID_RE\s*=/,
      )
    },
  },
  {
    id: 'policy-literal',
    name: ':has() Host Policy & Parity Constants',
    description:
      ':has() host policy bounds/weights/thresholds and preset parity tables must come from engine-constants.json.',
    sites: ['rust', 'blood', 'rattle', 'ts'],
    sharedCount: c => 12 + 40 + c.parity.PRESET_SELECTORS.length + 3,
    matchLine: (code, relPath) => {
      if (relPath.includes('has_policy')) {
        return findMatch(code, /\b1\.\.=3\b|\b3\.00001\b|\b0\.00001\b/)
      }
      if (/^fn\s+fnv1a_32\(/.test(code) && relPath.includes('jit/batch')) {
        return 'duplicated fnv1a_32'
      }
      return null
    },
  },
]

export const FLOOR_RULE_IDS: ReadonlySet<string> = new Set(
  FLOOR_RULES.map(r => r.id),
)
