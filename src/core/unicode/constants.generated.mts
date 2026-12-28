// Generated from .config/engine-constants.json by scripts/engine/constants.mts.
// Do not edit by hand — update .config/engine-constants.json and run scripts/engine/constants.mts --write.

export const NODE_TYPE_ELEMENT = 1
export const NODE_TYPE_TEXT = 3
export const NODE_TYPE_PROCESSING_INSTRUCTION = 7
export const NODE_TYPE_COMMENT = 8
export const NODE_TYPE_DOCUMENT = 9
export const NODE_TYPE_DOCUMENT_TYPE = 10
export const NODE_TYPE_DOCUMENT_FRAGMENT = 11

export const NO_NODE = 0xffffffff
export const HTML_NS = 'http://www.w3.org/1999/xhtml'
export const SVG_NS = 'http://www.w3.org/2000/svg'
export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML'
export const XML_NS = 'http://www.w3.org/XML/1998/namespace'
export const XLINK_NS = 'http://www.w3.org/1999/xlink'

export const HTML_C1_CONTROL_START = 0x80
export const HTML_C1_CONTROL_END = 0x9f
export const UTF16_SURROGATE_START = 0xd800
export const UTF16_LOW_SURROGATE_START = 0xdc00
export const UTF16_SURROGATE_END = 0xdfff
export const UNICODE_SMP_BASE = 0x10000
export const UNICODE_MAX_CODEPOINT = 0x10ffff

export const SHARED_SOA_COLUMN_COUNT = 6
export const SHARED_SOA_COL_TAG_ID = 0
export const SHARED_SOA_COL_CLASS_BITS = 1
export const SHARED_SOA_COL_CLASS_BITS_HI = 2
export const SHARED_SOA_COL_BLOOM_LO = 3
export const SHARED_SOA_COL_BLOOM_HI = 4
export const SHARED_SOA_COL_RESULTS = 5
export const SHARED_SOA_MIN_STRIDE = 16
export const NATIVE_SOA_SCAN_MIN_LEN = 512
export const NATIVE_SOA_FIRST_CHUNK = 1024
export const NATIVE_SOA_MAX_SCRATCH = 16384

export const KNOWN_HTML_INPUT_TYPES = [
  'hidden',
  'text',
  'search',
  'tel',
  'url',
  'email',
  'password',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'number',
  'range',
  'color',
  'checkbox',
  'radio',
  'file',
  'submit',
  'image',
  'reset',
  'button',
] as const

export const FORM_READWRITE_INPUT_TYPES = [
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'number',
] as const

export const FORM_NON_REQUIRED_INPUT_TYPES = [
  'hidden',
  'range',
  'color',
  'button',
  'submit',
  'reset',
  'image',
] as const
