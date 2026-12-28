//! Generated from `.config/engine-constants.json` by `scripts/engine/constants.mts`.
//! Do not edit by hand — update `.config/engine-constants.json` and run `scripts/engine/constants.mts --write`.

pub const QCACHE_SLOTS: usize = 32;
pub const QCACHE_MASK: usize = 31;
pub const QCACHE_MAX_STR_ENTRIES: usize = 10_000;
pub const QCACHE_FIRST_MISS: u64 = 0xffff_ffff_ffff_ffff;
pub const SELECTOR_SET_INIT_CAP_MAX: usize = 4096;
pub const BATCH_ARM_LIMIT: usize = 8;
pub const BATCH_STEP_LIMIT: usize = 32;
pub const JIT_CACHE_CAPACITY: usize = 64;
pub const JIT_MAX_SELECTOR_BYTES: usize = 1024;
pub const JIT_COMPOUND_LIMIT: usize = 32;
pub const NTH_ANB_LIMIT: i64 = 1_073_741_824;
pub const DIRTY_BATCH_MAX_ENTRIES: usize = 256;
pub const STYLESHEET_CACHE_LIMIT: usize = 256;

pub const FNV1A_32_OFFSET: u32 = 0x811c_9dc5;
pub const FNV1A_32_PRIME: u32 = 0x0100_0193;
pub const FNV1A_64_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
pub const FNV1A_64_PRIME: u64 = 0x0100_0000_01b3;
pub const BLOOM_H2_SEED: u32 = 0x9e37_79b9;
pub const BLOOM_H2_PRIME: u32 = 0x85eb_ca6b;
pub const BLOOM_H1_SHIFT: u32 = 16;
pub const BLOOM_H2_SHIFT: u32 = 13;
pub const FIB_HASH_MUL_32: u32 = 0x9e37_79b1;

pub const FAST_PARSE_TAG_CACHE_SLOTS: usize = 64;
pub const FAST_PARSE_TAG_CACHE_SHIFT: u32 = 58;
pub const FAST_PARSE_ATTR_NAME_CACHE_SLOTS: usize = 64;
pub const FAST_PARSE_ATTR_NAME_CACHE_SHIFT: u32 = 58;
pub const FAST_PARSE_CLASS_VAL_CACHE_SLOTS: usize = 256;
pub const FAST_PARSE_CLASS_VAL_CACHE_MASK: usize = 255;
pub const FAST_PARSE_CLASS_VAL_CACHE_SHIFT: u32 = 56;
pub const FAST_PARSE_CACHE_HASH_MUL: u64 = 0x9e37_79b9_7f4a_7c15;
pub const FAST_PARSE_BYTES_HASH_K: u64 = 0x517c_c1b7_2722_0a95;
pub const FAST_PARSE_LONG_TAG_BIT: u64 = 0x8000_0000_0000_0000;
pub const SWAR_HIGH_BITS: u64 = 0x8080_8080_8080_8080;
pub const SWAR_LOW_BITS: u64 = 0x0101_0101_0101_0101;
pub const SWAR_LOW_BITS_32: u32 = 0x0101_0101;
pub const SWAR_LOWER_GE_A: u64 = 0x3f3f_3f3f_3f3f_3f3f;
pub const SWAR_LOWER_GT_Z: u64 = 0x2525_2525_2525_2525;
pub const STRPOOL_ARENA_BIT: u32 = 0x8000_0000;
pub const STRPOOL_ARENA_MASK: u32 = 0x7fff_ffff;
pub const FAST_PARSE_TF_BAILOUT: u8 = 1;
pub const FAST_PARSE_TF_CLOSES_P: u8 = 2;
pub const FAST_PARSE_TF_VOID: u8 = 4;
pub const FAST_PARSE_TF_HEADING: u8 = 8;
pub const FAST_PARSE_TF_TABLE_STRUCT: u8 = 16;
pub const FAST_PARSE_TF_RAWTEXT: u8 = 32;
pub const FAST_PARSE_TF_INBODY_SPECIAL: u8 = 64;
pub const FAST_PARSE_TF_TRACKED: u8 = 128;

pub const TREE_VERSION_SHIFT: u32 = 28;
pub const TREE_VERSION_ID_MASK: u64 = 0x01ff_ffff;

pub const NODE_TYPE_ELEMENT: u8 = 1;
pub const NODE_TYPE_TEXT: u8 = 3;
pub const NODE_TYPE_PROCESSING_INSTRUCTION: u8 = 7;
pub const NODE_TYPE_COMMENT: u8 = 8;
pub const NODE_TYPE_DOCUMENT: u8 = 9;
pub const NODE_TYPE_DOCUMENT_TYPE: u8 = 10;
pub const NODE_TYPE_DOCUMENT_FRAGMENT: u8 = 11;
pub const NO_NODE: u32 = 0xffff_ffff;
pub const HTML_NS: &str = "http://www.w3.org/1999/xhtml";
pub const SVG_NS: &str = "http://www.w3.org/2000/svg";
pub const MATHML_NS: &str = "http://www.w3.org/1998/Math/MathML";
pub const XML_NS: &str = "http://www.w3.org/XML/1998/namespace";
pub const XLINK_NS: &str = "http://www.w3.org/1999/xlink";

pub const HTML_C1_CONTROL_START: u32 = 0x80;
pub const HTML_C1_CONTROL_END: u32 = 0x9f;
pub const UTF16_SURROGATE_START: u32 = 0xd800;
pub const UTF16_LOW_SURROGATE_START: u32 = 0xdc00;
pub const UTF16_SURROGATE_END: u32 = 0xdfff;
pub const UNICODE_SMP_BASE: u32 = 0x1_0000;
pub const UNICODE_MAX_CODEPOINT: u32 = 0x10_ffff;

pub const NO_PARENT: u32 = 0xffff_ffff;
pub const TAG_U8_ESCAPE: u8 = 255;
pub const TAG_U16_ESCAPE: u16 = 0xffff;
pub const SOA_BIT_TAG: u8 = 1;
pub const SOA_BIT_CLS: u8 = 2;
pub const SOA_BIT_BLO: u8 = 4;
pub const SOA_BIT_BHI: u8 = 8;
pub const SHARED_SOA_COLUMN_COUNT: usize = 6;
pub const SHARED_SOA_COL_TAG_ID: usize = 0;
pub const SHARED_SOA_COL_CLASS_BITS: usize = 1;
pub const SHARED_SOA_COL_CLASS_BITS_HI: usize = 2;
pub const SHARED_SOA_COL_BLOOM_LO: usize = 3;
pub const SHARED_SOA_COL_BLOOM_HI: usize = 4;
pub const SHARED_SOA_COL_RESULTS: usize = 5;
pub const SHARED_SOA_MIN_STRIDE: usize = 16;
pub const NATIVE_SOA_SCAN_MIN_LEN: usize = 512;
pub const NATIVE_SOA_FIRST_CHUNK: usize = 1024;
pub const NATIVE_SOA_MAX_SCRATCH: usize = 16_384;
pub const SIMD_BENCH_LEN: usize = 4096;
pub const SIMD_BENCH_TAG_MOD: usize = 11;
pub const SIMD_BENCH_CLASS_MOD: usize = 16;
pub const SIMD_BENCH_BLOOM_LO_MOD: usize = 4;
pub const SIMD_BENCH_CLASS_MATCH: u32 = 0x0001_0005;
pub const SIMD_BENCH_CLASS_DEFAULT: u32 = 0x0000_0001;
pub const SIMD_BENCH_BLOOM_LO_MATCH: u32 = 0x0000_000f;
pub const SIMD_BENCH_BLOOM_HI: u32 = 0x8000_0001;
pub const SIMD_BENCH_PRED_TAG: u32 = 3;

pub const DISTILL_DEFAULT_MAX_ELEMENTS: usize = 500;
pub const DISTILL_DEFAULT_MAX_TEXT_LENGTH: usize = 120;
pub const DISTILL_DEFAULT_MAX_BUFFERED_TAG_BYTES: usize = 65_536;
pub const WIDE_NFA_WORDS: usize = 4;
pub const WIDE_NFA_MAX_STATES: usize = 256;
pub const CHUNK_FLAG_FOREIGN: u32 = 0x8000_0000;
pub const CHUNK_WIDE_IDX_MASK: u32 = 0x7fff_ffff;
pub const DISTILL_FRAME_HIDDEN: u8 = 1;
pub const DISTILL_FRAME_IN_FOREIGN: u8 = 2;
pub const DISTILL_FRAME_HAD_DISTILLED: u8 = 4;
pub const DISTILL_FRAME_TEXT_VALUE: u8 = 8;
pub const DISTILL_FRAME_IMPLICIT_CLOSEABLE: u8 = 16;
pub const DISTILL_NONE_U32: u32 = 0xffff_ffff;

pub const HOST_MODEL_ID: &str = "planner-dispatch-crossed-2026-10-05-r1";
pub const HAS_POLICY_MIN_ANCHORS: u32 = 32;
pub const HAS_POLICY_MAX_ANCHORS: u32 = 192;
pub const HAS_POLICY_MIN_WITNESSES: u32 = 80;
pub const HAS_POLICY_MAX_WITNESSES: u32 = 768;
pub const HAS_POLICY_MAX_ATTRS: u8 = 3;
pub const HAS_POLICY_MIN_WITNESS_MUL: u32 = 2;
pub const HAS_POLICY_DENSE_WITNESS_MUL: u32 = 4;
pub const HAS_POLICY_MIN_RATIO: f64 = 2.5;
pub const HAS_POLICY_MAX_RATIO: f64 = 4.0;
pub const HAS_POLICY_CHROMIUM_THRESHOLD: f64 = 3.000_01;
pub const HAS_POLICY_JSDOM_THRESHOLD: f64 = 0.000_01;

pub const EXPECTED_SELECTOR_SET_TOTAL: usize = 3341;
pub const EXPECTED_SIMD_PREFILTER_4096: usize = 23;
pub const EXPECTED_DISTILL_ELEMENTS: usize = 500;

pub const NEON_BIT_WEIGHTS: [u8; 16] = [1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128];

pub const HTML_WS_LUT: [u8; 256] = {
    let mut t = [0u8; 256];
    t[b' ' as usize] = 1;
    t[b'\t' as usize] = 1;
    t[b'\n' as usize] = 1;
    t[b'\x0c' as usize] = 1;
    t[b'\r' as usize] = 1;
    t
};

pub const TAG_END_LUT: [u8; 256] = {
    let mut t = HTML_WS_LUT;
    t[b'>' as usize] = 1;
    t[b'/' as usize] = 1;
    t
};

pub const ATTR_NAME_LUT: [u8; 256] = {
    let mut t = TAG_END_LUT;
    t[b'=' as usize] = 1;
    t[b'"' as usize] = 2;
    t[b'\'' as usize] = 2;
    t[b'<' as usize] = 2;
    t
};

pub const TID_DOCUMENT: u32 = 0;
pub const TID_TEXT: u32 = 1;
pub const TID_DIV: u32 = 2;
pub const TID_P: u32 = 3;
pub const TID_A: u32 = 4;
pub const TID_SPAN: u32 = 5;
pub const TID_LI: u32 = 6;
pub const TID_UL: u32 = 7;
pub const TID_OL: u32 = 8;
pub const TID_TR: u32 = 9;
pub const TID_TD: u32 = 10;
pub const TID_TH: u32 = 11;
pub const TID_TABLE: u32 = 12;
pub const TID_TBODY: u32 = 13;
pub const TID_THEAD: u32 = 14;
pub const TID_TFOOT: u32 = 15;
pub const TID_CODE: u32 = 16;
pub const TID_PRE: u32 = 17;
pub const TID_EM: u32 = 18;
pub const TID_STRONG: u32 = 19;
pub const TID_H1: u32 = 20;
pub const TID_H2: u32 = 21;
pub const TID_H3: u32 = 22;
pub const TID_H4: u32 = 23;
pub const TID_H5: u32 = 24;
pub const TID_H6: u32 = 25;
pub const TID_SECTION: u32 = 26;
pub const TID_ARTICLE: u32 = 27;
pub const TID_HEADER: u32 = 28;
pub const TID_FOOTER: u32 = 29;
pub const TID_NAV: u32 = 30;
pub const TID_MAIN: u32 = 31;
pub const TID_DL: u32 = 32;
pub const TID_DT: u32 = 33;
pub const TID_DD: u32 = 34;
pub const TID_IMG: u32 = 35;
pub const TID_BR: u32 = 36;
pub const TID_HR: u32 = 37;
pub const TID_META: u32 = 38;
pub const TID_LINK: u32 = 39;
pub const TID_TITLE: u32 = 40;
pub const TID_HEAD: u32 = 41;
pub const TID_BODY: u32 = 42;
pub const TID_HTML: u32 = 43;
pub const TID_STYLE: u32 = 44;
pub const TID_SCRIPT: u32 = 45;
pub const TID_INPUT: u32 = 46;
pub const TID_BUTTON: u32 = 47;
pub const TID_FORM: u32 = 48;
pub const TID_DFN: u32 = 49;
pub const TID_VAR: u32 = 50;
pub const TID_B: u32 = 51;
pub const TID_I: u32 = 52;
pub const TID_ASIDE: u32 = 53;
pub const TID_SUP: u32 = 54;
pub const TID_SUB: u32 = 55;
pub const TID_ABBR: u32 = 56;
pub const TID_CITE: u32 = 57;
pub const TID_TIME: u32 = 58;
pub const TID_COLGROUP: u32 = 59;
pub const TID_COL: u32 = 60;
pub const TID_AREA: u32 = 61;
pub const TID_BASE: u32 = 62;
pub const TID_WBR: u32 = 63;
pub const TID_EMBED: u32 = 64;
pub const TID_PARAM: u32 = 65;
pub const TID_SOURCE: u32 = 66;
pub const TID_TRACK: u32 = 67;
pub const PREINTERNED_TAG_COUNT: usize = 68;
pub const PREINTERNED_TAG_NAMES: [&str; 68] = [
    "#document",
    "#text",
    "div",
    "p",
    "a",
    "span",
    "li",
    "ul",
    "ol",
    "tr",
    "td",
    "th",
    "table",
    "tbody",
    "thead",
    "tfoot",
    "code",
    "pre",
    "em",
    "strong",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "section",
    "article",
    "header",
    "footer",
    "nav",
    "main",
    "dl",
    "dt",
    "dd",
    "img",
    "br",
    "hr",
    "meta",
    "link",
    "title",
    "head",
    "body",
    "html",
    "style",
    "script",
    "input",
    "button",
    "form",
    "dfn",
    "var",
    "b",
    "i",
    "aside",
    "sup",
    "sub",
    "abbr",
    "cite",
    "time",
    "colgroup",
    "col",
    "area",
    "base",
    "wbr",
    "embed",
    "param",
    "source",
    "track",
];

pub const AID_ID: u32 = 0;
pub const AID_CLASS: u32 = 1;
pub const AID_HREF: u32 = 2;
pub const AID_TITLE: u32 = 3;
pub const AID_NAME: u32 = 4;
pub const AID_SRC: u32 = 5;
pub const AID_TYPE: u32 = 6;
pub const AID_REL: u32 = 7;
pub const AID_STYLE: u32 = 8;
pub const AID_DIR: u32 = 9;
pub const AID_LANG: u32 = 10;
pub const AID_ALT: u32 = 11;
pub const AID_VALUE: u32 = 12;
pub const AID_TARGET: u32 = 13;
pub const AID_ROLE: u32 = 14;
pub const PREINTERNED_ATTR_COUNT: usize = 15;
pub const PREINTERNED_ATTR_NAMES: [&str; 15] = [
    "id", "class", "href", "title", "name", "src", "type", "rel", "style", "dir", "lang", "alt",
    "value", "target", "role",
];

pub const CUSTOM_ELEMENT_RESERVED_NAMES: [&str; 8] = [
    "annotation-xml",
    "color-profile",
    "font-face",
    "font-face-src",
    "font-face-uri",
    "font-face-format",
    "font-face-name",
    "missing-glyph",
];

pub const KNOWN_HTML_INPUT_TYPES: [&str; 22] = [
    "hidden",
    "text",
    "search",
    "tel",
    "url",
    "email",
    "password",
    "date",
    "month",
    "week",
    "time",
    "datetime-local",
    "number",
    "range",
    "color",
    "checkbox",
    "radio",
    "file",
    "submit",
    "image",
    "reset",
    "button",
];

pub const FORM_READWRITE_INPUT_TYPES: [&str; 12] = [
    "text",
    "search",
    "url",
    "tel",
    "email",
    "password",
    "date",
    "month",
    "week",
    "time",
    "datetime-local",
    "number",
];

pub const FORM_NON_REQUIRED_INPUT_TYPES: [&str; 7] = [
    "hidden", "range", "color", "button", "submit", "reset", "image",
];

pub const PTAG_A: u64 = 0x0000_0000_0000_0061;
pub const PTAG_ABBR: u64 = 0x0000_0000_7262_6261;
pub const PTAG_ADDRESS: u64 = 0x0073_7365_7264_6461;
pub const PTAG_APPLET: u64 = 0x0000_7465_6c70_7061;
pub const PTAG_AREA: u64 = 0x0000_0000_6165_7261;
pub const PTAG_ARTICLE: u64 = 0x0065_6c63_6974_7261;
pub const PTAG_ASIDE: u64 = 0x0000_0065_6469_7361;
pub const PTAG_B: u64 = 0x0000_0000_0000_0062;
pub const PTAG_BASE: u64 = 0x0000_0000_6573_6162;
pub const PTAG_BASEFONT: u64 = 0x746e_6f66_6573_6162;
pub const PTAG_BGSOUND: u64 = 0x0064_6e75_6f73_6762;
pub const PTAG_BODY: u64 = 0x0000_0000_7964_6f62;
pub const PTAG_BR: u64 = 0x0000_0000_0000_7262;
pub const PTAG_BUTTON: u64 = 0x0000_6e6f_7474_7562;
pub const PTAG_CAPTION: u64 = 0x006e_6f69_7470_6163;
pub const PTAG_CENTER: u64 = 0x0000_7265_746e_6563;
pub const PTAG_CITE: u64 = 0x0000_0000_6574_6963;
pub const PTAG_CODE: u64 = 0x0000_0000_6564_6f63;
pub const PTAG_COL: u64 = 0x0000_0000_006c_6f63;
pub const PTAG_COLGROUP: u64 = 0x7075_6f72_676c_6f63;
pub const PTAG_DD: u64 = 0x0000_0000_0000_6464;
pub const PTAG_DESC: u64 = 0x0000_0000_6373_6564;
pub const PTAG_DETAILS: u64 = 0x0073_6c69_6174_6564;
pub const PTAG_DFN: u64 = 0x0000_0000_006e_6664;
pub const PTAG_DIALOG: u64 = 0x0000_676f_6c61_6964;
pub const PTAG_DIR: u64 = 0x0000_0000_0072_6964;
pub const PTAG_DIV: u64 = 0x0000_0000_0076_6964;
pub const PTAG_DL: u64 = 0x0000_0000_0000_6c64;
pub const PTAG_DT: u64 = 0x0000_0000_0000_7464;
pub const PTAG_EM: u64 = 0x0000_0000_0000_6d65;
pub const PTAG_EMBED: u64 = 0x0000_0064_6562_6d65;
pub const PTAG_FIELDSET: u64 = 0x7465_7364_6c65_6966;
pub const PTAG_FIGURE: u64 = 0x0000_6572_7567_6966;
pub const PTAG_FOOTER: u64 = 0x0000_7265_746f_6f66;
pub const PTAG_FORM: u64 = 0x0000_0000_6d72_6f66;
pub const PTAG_FRAME: u64 = 0x0000_0065_6d61_7266;
pub const PTAG_FRAMESET: u64 = 0x7465_7365_6d61_7266;
pub const PTAG_H1: u64 = 0x0000_0000_0000_3168;
pub const PTAG_H2: u64 = 0x0000_0000_0000_3268;
pub const PTAG_H3: u64 = 0x0000_0000_0000_3368;
pub const PTAG_H4: u64 = 0x0000_0000_0000_3468;
pub const PTAG_H5: u64 = 0x0000_0000_0000_3568;
pub const PTAG_H6: u64 = 0x0000_0000_0000_3668;
pub const PTAG_HEAD: u64 = 0x0000_0000_6461_6568;
pub const PTAG_HEADER: u64 = 0x0000_7265_6461_6568;
pub const PTAG_HGROUP: u64 = 0x0000_7075_6f72_6768;
pub const PTAG_HR: u64 = 0x0000_0000_0000_7268;
pub const PTAG_HTML: u64 = 0x0000_0000_6c6d_7468;
pub const PTAG_I: u64 = 0x0000_0000_0000_0069;
pub const PTAG_IFRAME: u64 = 0x0000_656d_6172_6669;
pub const PTAG_IMAGE: u64 = 0x0000_0065_6761_6d69;
pub const PTAG_IMG: u64 = 0x0000_0000_0067_6d69;
pub const PTAG_INPUT: u64 = 0x0000_0074_7570_6e69;
pub const PTAG_ISINDEX: u64 = 0x0078_6564_6e69_7369;
pub const PTAG_KEYGEN: u64 = 0x0000_6e65_6779_656b;
pub const PTAG_LI: u64 = 0x0000_0000_0000_696c;
pub const PTAG_LINK: u64 = 0x0000_0000_6b6e_696c;
pub const PTAG_LISTING: u64 = 0x0067_6e69_7473_696c;
pub const PTAG_MAIN: u64 = 0x0000_0000_6e69_616d;
pub const PTAG_MARQUEE: u64 = 0x0065_6575_7172_616d;
pub const PTAG_MATH: u64 = 0x0000_0000_6874_616d;
pub const PTAG_MENU: u64 = 0x0000_0000_756e_656d;
pub const PTAG_MENUITEM: u64 = 0x6d65_7469_756e_656d;
pub const PTAG_META: u64 = 0x0000_0000_6174_656d;
pub const PTAG_NAV: u64 = 0x0000_0000_0076_616e;
pub const PTAG_NOBR: u64 = 0x0000_0000_7262_6f6e;
pub const PTAG_NOEMBED: u64 = 0x0064_6562_6d65_6f6e;
pub const PTAG_NOFRAMES: u64 = 0x7365_6d61_7266_6f6e;
pub const PTAG_NOSCRIPT: u64 = 0x7470_6972_6373_6f6e;
pub const PTAG_OBJECT: u64 = 0x0000_7463_656a_626f;
pub const PTAG_OL: u64 = 0x0000_0000_0000_6c6f;
pub const PTAG_OPTGROUP: u64 = 0x7075_6f72_6774_706f;
pub const PTAG_OPTION: u64 = 0x0000_6e6f_6974_706f;
pub const PTAG_P: u64 = 0x0000_0000_0000_0070;
pub const PTAG_PARAM: u64 = 0x0000_006d_6172_6170;
pub const PTAG_PRE: u64 = 0x0000_0000_0065_7270;
pub const PTAG_RB: u64 = 0x0000_0000_0000_6272;
pub const PTAG_RP: u64 = 0x0000_0000_0000_7072;
pub const PTAG_RT: u64 = 0x0000_0000_0000_7472;
pub const PTAG_RTC: u64 = 0x0000_0000_0063_7472;
pub const PTAG_RUBY: u64 = 0x0000_0000_7962_7572;
pub const PTAG_SCRIPT: u64 = 0x0000_7470_6972_6373;
pub const PTAG_SEARCH: u64 = 0x0000_6863_7261_6573;
pub const PTAG_SECTION: u64 = 0x006e_6f69_7463_6573;
pub const PTAG_SELECT: u64 = 0x0000_7463_656c_6573;
pub const PTAG_SOURCE: u64 = 0x0000_6563_7275_6f73;
pub const PTAG_SPAN: u64 = 0x0000_0000_6e61_7073;
pub const PTAG_STRONG: u64 = 0x0000_676e_6f72_7473;
pub const PTAG_STYLE: u64 = 0x0000_0065_6c79_7473;
pub const PTAG_SUB: u64 = 0x0000_0000_0062_7573;
pub const PTAG_SUMMARY: u64 = 0x0079_7261_6d6d_7573;
pub const PTAG_SUP: u64 = 0x0000_0000_0070_7573;
pub const PTAG_SVG: u64 = 0x0000_0000_0067_7673;
pub const PTAG_TABLE: u64 = 0x0000_0065_6c62_6174;
pub const PTAG_TBODY: u64 = 0x0000_0079_646f_6274;
pub const PTAG_TD: u64 = 0x0000_0000_0000_6474;
pub const PTAG_TEMPLATE: u64 = 0x6574_616c_706d_6574;
pub const PTAG_TEXTAREA: u64 = 0x6165_7261_7478_6574;
pub const PTAG_TFOOT: u64 = 0x0000_0074_6f6f_6674;
pub const PTAG_TH: u64 = 0x0000_0000_0000_6874;
pub const PTAG_THEAD: u64 = 0x0000_0064_6165_6874;
pub const PTAG_TIME: u64 = 0x0000_0000_656d_6974;
pub const PTAG_TITLE: u64 = 0x0000_0065_6c74_6974;
pub const PTAG_TR: u64 = 0x0000_0000_0000_7274;
pub const PTAG_TRACK: u64 = 0x0000_006b_6361_7274;
pub const PTAG_UL: u64 = 0x0000_0000_0000_6c75;
pub const PTAG_VAR: u64 = 0x0000_0000_0072_6176;
pub const PTAG_WBR: u64 = 0x0000_0000_0072_6277;
pub const PTAG_XMP: u64 = 0x0000_0000_0070_6d78;

pub const PATTR_ID: u64 = 0x0000_0000_0000_6469;
pub const PATTR_CLASS: u64 = 0x0000_0073_7361_6c63;
pub const PATTR_HREF: u64 = 0x0000_0000_6665_7268;
pub const PATTR_TITLE: u64 = 0x0000_0065_6c74_6974;
pub const PATTR_NAME: u64 = 0x0000_0000_656d_616e;
pub const PATTR_SRC: u64 = 0x0000_0000_0063_7273;
pub const PATTR_TYPE: u64 = 0x0000_0000_6570_7974;
pub const PATTR_REL: u64 = 0x0000_0000_006c_6572;
pub const PATTR_STYLE: u64 = 0x0000_0065_6c79_7473;
pub const PATTR_DIR: u64 = 0x0000_0000_0072_6964;
pub const PATTR_LANG: u64 = 0x0000_0000_676e_616c;
pub const PATTR_ALT: u64 = 0x0000_0000_0074_6c61;
pub const PATTR_VALUE: u64 = 0x0000_0065_756c_6176;
pub const PATTR_TARGET: u64 = 0x0000_7465_6772_6174;
pub const PATTR_ROLE: u64 = 0x0000_0000_656c_6f72;

pub const HAS_POLICY_CHROMIUM_H0: [f64; 7] = [
    4.179_537_448_329_07,
    0.006_445_970_393_207_164,
    -0.001_237_694_714_117_135,
    -1.693_496_998_779_078_9,
    1.998_774_040_388_822_3,
    -0.283_160_597_085_952_76,
    -1.210_197_369_257_609_1,
];
pub const HAS_POLICY_CHROMIUM_H1: [f64; 7] = [
    2.597_287_748_725_064,
    0.009_217_632_292_722_143,
    0.002_572_383_693_628_594_4,
    -0.888_835_499_375_548,
    -1.336_876_371_285_424_6,
    0.051_074_709_743_261_34,
    -0.685_463_428_497_314_5,
];
pub const HAS_POLICY_CHROMIUM_H2: [f64; 7] = [
    1.960_208_883_512_894_1,
    0.001_692_133_990_677_274_3,
    -0.001_167_914_931_574_293_1,
    2.067_933_731_341_015_8,
    -2.014_359_860_674_453_7,
    0.052_165_184_170_007_706,
    -0.389_738_400_777_180_97,
];
pub const HAS_POLICY_CHROMIUM_H3: [f64; 7] = [
    8.011_757_617_079_402,
    -0.012_647_065_327_815_697,
    -0.005_570_000_639_262_182_5,
    -2.130_954_860_248_142_5,
    0.063_823_034_603_230_6,
    0.178_647_547_960_281_37,
    -0.811_061_302_820_841_4,
];
pub const HAS_POLICY_CHROMIUM_OUT: [f64; 5] = [
    1.018_654_465_675_354,
    0.831_055_998_802_185_1,
    0.802_891_373_634_338_4,
    0.600_017_130_374_908_4,
    0.945_857_048_034_668,
];
pub const HAS_POLICY_JSDOM_W: [f64; 7] = [
    2.254_592_973_577_907_3,
    0.006_305_653_682_638_130_5,
    -0.000_076_101_428_114_832_55,
    -0.993_211_688_306_798_6,
    -0.686_017_011_890_783_7,
    0.181_680_336_594_581_6,
    -0.190_681_675_547_638_76,
];

pub const PRESET_SELECTORS: [&str; 10] = [
    "#title",
    ".note",
    "div.example",
    "div p",
    "div > p",
    "div + p",
    "div ~ p",
    "a[href]",
    "tr:nth-child(odd)",
    "p:not(.note)",
];
pub const EXPECTED_PARITY_COUNTS: [usize; 10] = [1, 42, 60, 91, 86, 34, 287, 2339, 37, 364];

#[inline]
#[must_use]
pub const fn swar_lower_u64(w: u64) -> u64 {
    let high = w & SWAR_HIGH_BITS;
    let ascii = w & !high;
    let ge_a = (ascii + SWAR_LOWER_GE_A) & SWAR_HIGH_BITS;
    let gt_z = (ascii + SWAR_LOWER_GT_Z) & SWAR_HIGH_BITS;
    let is_upper = ge_a & !gt_z & !high;
    w | (is_upper >> 2)
}

#[inline]
#[must_use]
#[allow(clippy::cast_lossless)]
pub const fn pack_u64(bytes: &[u8]) -> u64 {
    let len = bytes.len();
    if len == 0 || len > 8 {
        return 0;
    }
    let w = match len {
        1 => bytes[0] as u64,
        2 => u16::from_le_bytes([bytes[0], bytes[1]]) as u64,
        3 => (u16::from_le_bytes([bytes[0], bytes[1]]) as u64) | ((bytes[2] as u64) << 16),
        4 => u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64,
        5 => {
            (u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64)
                | ((bytes[4] as u64) << 32)
        }
        6 => {
            (u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64)
                | ((u16::from_le_bytes([bytes[4], bytes[5]]) as u64) << 32)
        }
        7 => {
            (u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64)
                | ((u16::from_le_bytes([bytes[4], bytes[5]]) as u64) << 32)
                | ((bytes[6] as u64) << 48)
        }
        _ => u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]),
    };
    let pad = if len < 8 { !0u64 << (len * 8) } else { 0 };
    let filled = w | pad;
    if (filled.wrapping_sub(SWAR_LOW_BITS) & !filled & SWAR_HIGH_BITS) != 0 {
        return 0;
    }
    w
}

#[inline]
#[must_use]
pub const fn pack_lower_u64(bytes: &[u8]) -> u64 {
    swar_lower_u64(pack_u64(bytes))
}

#[inline]
#[must_use]
pub const fn is_void_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_AREA
            | PTAG_BASE
            | PTAG_BR
            | PTAG_COL
            | PTAG_EMBED
            | PTAG_HR
            | PTAG_IMG
            | PTAG_INPUT
            | PTAG_LINK
            | PTAG_META
            | PTAG_PARAM
            | PTAG_SOURCE
            | PTAG_TRACK
            | PTAG_WBR
    )
}

#[inline]
#[must_use]
pub const fn lookup_preinterned_tag_packed(p: u64) -> Option<u32> {
    match p {
        PTAG_DIV => Some(TID_DIV),
        PTAG_P => Some(TID_P),
        PTAG_A => Some(TID_A),
        PTAG_SPAN => Some(TID_SPAN),
        PTAG_LI => Some(TID_LI),
        PTAG_UL => Some(TID_UL),
        PTAG_OL => Some(TID_OL),
        PTAG_TR => Some(TID_TR),
        PTAG_TD => Some(TID_TD),
        PTAG_TH => Some(TID_TH),
        PTAG_TABLE => Some(TID_TABLE),
        PTAG_TBODY => Some(TID_TBODY),
        PTAG_THEAD => Some(TID_THEAD),
        PTAG_TFOOT => Some(TID_TFOOT),
        PTAG_CODE => Some(TID_CODE),
        PTAG_PRE => Some(TID_PRE),
        PTAG_EM => Some(TID_EM),
        PTAG_STRONG => Some(TID_STRONG),
        PTAG_H1 => Some(TID_H1),
        PTAG_H2 => Some(TID_H2),
        PTAG_H3 => Some(TID_H3),
        PTAG_H4 => Some(TID_H4),
        PTAG_H5 => Some(TID_H5),
        PTAG_H6 => Some(TID_H6),
        PTAG_SECTION => Some(TID_SECTION),
        PTAG_ARTICLE => Some(TID_ARTICLE),
        PTAG_HEADER => Some(TID_HEADER),
        PTAG_FOOTER => Some(TID_FOOTER),
        PTAG_NAV => Some(TID_NAV),
        PTAG_MAIN => Some(TID_MAIN),
        PTAG_DL => Some(TID_DL),
        PTAG_DT => Some(TID_DT),
        PTAG_DD => Some(TID_DD),
        PTAG_IMG => Some(TID_IMG),
        PTAG_BR => Some(TID_BR),
        PTAG_HR => Some(TID_HR),
        PTAG_META => Some(TID_META),
        PTAG_LINK => Some(TID_LINK),
        PTAG_TITLE => Some(TID_TITLE),
        PTAG_HEAD => Some(TID_HEAD),
        PTAG_BODY => Some(TID_BODY),
        PTAG_HTML => Some(TID_HTML),
        PTAG_STYLE => Some(TID_STYLE),
        PTAG_SCRIPT => Some(TID_SCRIPT),
        PTAG_INPUT => Some(TID_INPUT),
        PTAG_BUTTON => Some(TID_BUTTON),
        PTAG_FORM => Some(TID_FORM),
        PTAG_DFN => Some(TID_DFN),
        PTAG_VAR => Some(TID_VAR),
        PTAG_B => Some(TID_B),
        PTAG_I => Some(TID_I),
        PTAG_ASIDE => Some(TID_ASIDE),
        PTAG_SUP => Some(TID_SUP),
        PTAG_SUB => Some(TID_SUB),
        PTAG_ABBR => Some(TID_ABBR),
        PTAG_CITE => Some(TID_CITE),
        PTAG_TIME => Some(TID_TIME),
        PTAG_COLGROUP => Some(TID_COLGROUP),
        PTAG_COL => Some(TID_COL),
        PTAG_AREA => Some(TID_AREA),
        PTAG_BASE => Some(TID_BASE),
        PTAG_WBR => Some(TID_WBR),
        PTAG_EMBED => Some(TID_EMBED),
        PTAG_PARAM => Some(TID_PARAM),
        PTAG_SOURCE => Some(TID_SOURCE),
        PTAG_TRACK => Some(TID_TRACK),
        _ => None,
    }
}

#[inline]
#[must_use]
pub const fn lookup_preinterned_attr_packed(p: u64) -> Option<u32> {
    match p {
        PATTR_ID => Some(AID_ID),
        PATTR_CLASS => Some(AID_CLASS),
        PATTR_HREF => Some(AID_HREF),
        PATTR_TITLE => Some(AID_TITLE),
        PATTR_NAME => Some(AID_NAME),
        PATTR_SRC => Some(AID_SRC),
        PATTR_TYPE => Some(AID_TYPE),
        PATTR_REL => Some(AID_REL),
        PATTR_STYLE => Some(AID_STYLE),
        PATTR_DIR => Some(AID_DIR),
        PATTR_LANG => Some(AID_LANG),
        PATTR_ALT => Some(AID_ALT),
        PATTR_VALUE => Some(AID_VALUE),
        PATTR_TARGET => Some(AID_TARGET),
        PATTR_ROLE => Some(AID_ROLE),
        _ => None,
    }
}

#[inline]
#[must_use]
pub const fn is_serialize_void_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_AREA
            | PTAG_BASE
            | PTAG_BR
            | PTAG_COL
            | PTAG_EMBED
            | PTAG_HR
            | PTAG_IMG
            | PTAG_INPUT
            | PTAG_LINK
            | PTAG_META
            | PTAG_PARAM
            | PTAG_SOURCE
            | PTAG_TRACK
            | PTAG_WBR
            | PTAG_BASEFONT
            | PTAG_BGSOUND
            | PTAG_FRAME
            | PTAG_KEYGEN
    )
}

#[inline]
#[must_use]
pub const fn is_serialize_rawtext_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_STYLE | PTAG_SCRIPT | PTAG_XMP | PTAG_IFRAME | PTAG_NOEMBED | PTAG_NOFRAMES
    )
}

#[inline]
#[must_use]
pub fn is_serialize_rawtext(packed: u64, raw: &str) -> bool {
    if packed != 0 {
        return is_serialize_rawtext_packed(packed);
    }
    raw.eq_ignore_ascii_case("plaintext")
}

#[inline]
#[must_use]
pub const fn is_heading_packed(p: u64) -> bool {
    matches!(p, PTAG_H1 | PTAG_H2 | PTAG_H3 | PTAG_H4 | PTAG_H5 | PTAG_H6)
}

#[inline]
#[must_use]
pub const fn is_table_structural_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_TABLE | PTAG_THEAD | PTAG_TBODY | PTAG_TFOOT | PTAG_TR | PTAG_COLGROUP
    )
}

#[inline]
#[must_use]
pub const fn is_rawtext_core_packed(p: u64) -> bool {
    matches!(p, PTAG_SCRIPT | PTAG_STYLE | PTAG_TITLE | PTAG_TEXTAREA)
}

#[inline]
#[must_use]
pub const fn is_closes_p_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_ADDRESS
            | PTAG_ARTICLE
            | PTAG_ASIDE
            | PTAG_CENTER
            | PTAG_DETAILS
            | PTAG_DIALOG
            | PTAG_DIR
            | PTAG_DIV
            | PTAG_DL
            | PTAG_FIELDSET
            | PTAG_FIGURE
            | PTAG_FOOTER
            | PTAG_FORM
            | PTAG_H1
            | PTAG_H2
            | PTAG_H3
            | PTAG_H4
            | PTAG_H5
            | PTAG_H6
            | PTAG_HEADER
            | PTAG_HGROUP
            | PTAG_HR
            | PTAG_MAIN
            | PTAG_MENU
            | PTAG_NAV
            | PTAG_OL
            | PTAG_P
            | PTAG_PRE
            | PTAG_SEARCH
            | PTAG_SECTION
            | PTAG_SUMMARY
            | PTAG_TABLE
            | PTAG_UL
    )
}

#[inline]
#[must_use]
pub const fn is_bailout_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_SVG
            | PTAG_MATH
            | PTAG_TEMPLATE
            | PTAG_SELECT
            | PTAG_OPTION
            | PTAG_OPTGROUP
            | PTAG_NOSCRIPT
            | PTAG_FRAMESET
            | PTAG_FRAME
            | PTAG_NOFRAMES
            | PTAG_XMP
            | PTAG_IFRAME
            | PTAG_NOEMBED
            | PTAG_LISTING
            | PTAG_NOBR
            | PTAG_APPLET
            | PTAG_MARQUEE
            | PTAG_OBJECT
            | PTAG_RUBY
            | PTAG_RB
            | PTAG_RT
            | PTAG_RTC
            | PTAG_RP
            | PTAG_IMAGE
            | PTAG_ISINDEX
            | PTAG_MENUITEM
            | PTAG_KEYGEN
            | PTAG_BASEFONT
            | PTAG_BGSOUND
    )
}

#[inline]
#[must_use]
pub const fn is_tracked_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_P | PTAG_LI | PTAG_DT | PTAG_DD | PTAG_A | PTAG_FORM | PTAG_BUTTON
    )
}

#[inline]
#[must_use]
pub const fn is_inbody_special_extra_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_HTML
            | PTAG_HEAD
            | PTAG_BODY
            | PTAG_LI
            | PTAG_DT
            | PTAG_DD
            | PTAG_A
            | PTAG_FORM
            | PTAG_BUTTON
            | PTAG_TD
            | PTAG_TH
            | PTAG_COL
            | PTAG_CAPTION
    )
}

#[inline]
#[must_use]
pub fn fast_parse_tag_flags(packed: u64, lower: &str) -> u8 {
    let mut flags = 0u8;
    if packed != 0 {
        if is_bailout_packed(packed) {
            flags |= FAST_PARSE_TF_BAILOUT;
        }
        if is_closes_p_packed(packed) {
            flags |= FAST_PARSE_TF_CLOSES_P;
        }
        if is_void_packed(packed) {
            flags |= FAST_PARSE_TF_VOID;
        }
        if is_heading_packed(packed) {
            flags |= FAST_PARSE_TF_HEADING;
        }
        if is_table_structural_packed(packed) {
            flags |= FAST_PARSE_TF_TABLE_STRUCT;
        }
        if is_rawtext_core_packed(packed) {
            flags |= FAST_PARSE_TF_RAWTEXT;
        }
        if is_tracked_packed(packed) {
            flags |= FAST_PARSE_TF_TRACKED;
        }
        if (flags & (FAST_PARSE_TF_CLOSES_P | FAST_PARSE_TF_HEADING | FAST_PARSE_TF_TABLE_STRUCT))
            != 0
            || is_inbody_special_extra_packed(packed)
        {
            flags |= FAST_PARSE_TF_INBODY_SPECIAL;
        }
    } else {
        if matches!(lower, "plaintext" | "selectedcontent") {
            flags |= FAST_PARSE_TF_BAILOUT;
        }
        if matches!(lower, "blockquote" | "figcaption") {
            flags |= FAST_PARSE_TF_CLOSES_P | FAST_PARSE_TF_INBODY_SPECIAL;
        }
    }
    flags
}

#[inline]
#[must_use]
pub const fn fnv1a_32_bytes(bytes: &[u8], ascii_lower: bool) -> u32 {
    let mut hash: u32 = FNV1A_32_OFFSET;
    let mut i = 0usize;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b = if ascii_lower && b0 >= b'A' && b0 <= b'Z' {
            b0 | 0x20
        } else {
            b0
        };
        hash ^= b as u32;
        hash = hash.wrapping_mul(FNV1A_32_PRIME);
        i += 1;
    }
    hash
}

#[inline]
#[must_use]
pub const fn class_bloom_bits_bytes(bytes: &[u8]) -> u64 {
    let h = fnv1a_32_bytes(bytes, false);
    (1u64 << (h & 63)) | (1u64 << ((h >> 6) & 63))
}

#[inline]
#[must_use]
pub const fn attr_bloom_bits_bytes(bytes: &[u8]) -> u64 {
    let h = fnv1a_32_bytes(bytes, true);
    (1u64 << (h & 63)) | (1u64 << ((h >> 6) & 63))
}
