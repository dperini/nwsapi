//! Generated from `.config/engine-constants.json` by `scripts/engine/constants.mts`.
//! Do not edit by hand — update `.config/engine-constants.json` and run `scripts/engine/constants.mts --write`.

pub const FNV1A_64_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
pub const FNV1A_64_PRIME: u64 = 0x0100_0000_01b3;

pub const FAST_PARSE_TAG_CACHE_SLOTS: usize = 64;
pub const FAST_PARSE_TAG_CACHE_SHIFT: u32 = 58;
pub const FAST_PARSE_CACHE_HASH_MUL: u64 = 0x9e37_79b9_7f4a_7c15;
pub const FAST_PARSE_BYTES_HASH_K: u64 = 0x517c_c1b7_2722_0a95;
pub const SWAR_HIGH_BITS: u64 = 0x8080_8080_8080_8080;
pub const SWAR_LOW_BITS: u64 = 0x0101_0101_0101_0101;
pub const SWAR_LOW_BITS_32: u32 = 0x0101_0101;
pub const SWAR_LOWER_GE_A: u64 = 0x3f3f_3f3f_3f3f_3f3f;
pub const SWAR_LOWER_GT_Z: u64 = 0x2525_2525_2525_2525;
pub const SWAR_AMP_MASK: u64 = 0x2626_2626_2626_2626;
pub const SWAR_ASCII_CASE_32: u32 = 0x2020_2020;

pub const HTML_C1_CONTROL_START: u32 = 0x80;
pub const HTML_C1_CONTROL_END: u32 = 0x9f;
pub const UTF16_SURROGATE_START: u32 = 0xd800;
pub const UTF16_LOW_SURROGATE_START: u32 = 0xdc00;
pub const UTF16_SURROGATE_END: u32 = 0xdfff;
pub const UNICODE_SMP_BASE: u32 = 0x1_0000;
pub const UNICODE_MAX_CODEPOINT: u32 = 0x10_ffff;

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

pub const DISTILL_ATTR_NAME_END: [u8; 256] = {
    let mut t = HTML_WS_LUT;
    t[b'=' as usize] = 1;
    t[b'/' as usize] = 1;
    t
};

pub const DISTILL_ONESHOT_NAME_END: [u8; 256] = {
    let mut t = DISTILL_ATTR_NAME_END;
    t[b'>' as usize] = 1;
    t
};

pub const DISTILL_TEXT_LUT: [u8; 256] = {
    let mut t = HTML_WS_LUT;
    t[b'&' as usize] = 2;
    let mut b = 128usize;
    while b < 256 {
        t[b] = 2;
        b += 1;
    }
    t
};

pub const CSS_IDENT_SAFE_LUT: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut b = b'a' as usize;
    while b <= b'z' as usize {
        t[b] = 1;
        b += 1;
    }
    let mut b = b'A' as usize;
    while b <= b'Z' as usize {
        t[b] = 1;
        b += 1;
    }
    let mut b = b'0' as usize;
    while b <= b'9' as usize {
        t[b] = 1;
        b += 1;
    }
    t[b'-' as usize] = 1;
    t[b'_' as usize] = 1;
    let mut b = 128usize;
    while b < 256 {
        t[b] = 1;
        b += 1;
    }
    t
};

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
pub const PATTR_HIDDEN: u64 = 0x0000_6e65_6464_6968;
pub const PATTR_CHECKED: u64 = 0x0064_656b_6365_6863;
pub const PATTR_DISABLED: u64 = 0x6465_6c62_6173_6964;
pub const PATTR_TABINDEX: u64 = 0x7865_646e_6962_6174;
pub const PATTR_DATA_CY: u64 = 0x0079_632d_6174_6164;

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

pub const HEX_LOWER_DIGITS: &[u8; 16] = b"0123456789abcdef";
pub const RAWTEXT_FIRST_BYTE_MASK: u32 = 0x008c_a100;

#[inline]
#[must_use]
pub const fn is_rawtext_stream_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_SCRIPT
            | PTAG_STYLE
            | PTAG_TITLE
            | PTAG_TEXTAREA
            | PTAG_XMP
            | PTAG_IFRAME
            | PTAG_NOEMBED
            | PTAG_NOFRAMES
    )
}

#[inline]
#[must_use]
pub fn is_rawtext_long(raw: &str) -> bool {
    raw.eq_ignore_ascii_case("plaintext")
}

#[inline]
#[must_use]
pub fn is_rawtext_packed(packed: u64, raw: &str) -> bool {
    if packed != 0 {
        return is_rawtext_stream_packed(packed);
    }
    is_rawtext_long(raw)
}

#[inline]
#[must_use]
pub const fn is_foreign_root_packed(p: u64) -> bool {
    matches!(p, PTAG_SVG | PTAG_MATH)
}

#[inline]
#[must_use]
pub const fn is_foreign_breakout_packed(p: u64) -> bool {
    matches!(p, PTAG_DESC | PTAG_TITLE)
}

#[inline]
#[must_use]
pub fn is_html_integration_point(packed: u64, raw: &str) -> bool {
    is_foreign_breakout_packed(packed)
        || (packed == 0 && (raw.eq_ignore_ascii_case("foreignobject")))
}

#[inline]
#[must_use]
pub fn next_foreign_state(parent_in_foreign: bool, packed: u64, raw: &str) -> bool {
    if is_foreign_root_packed(packed) {
        true
    } else if parent_in_foreign && is_html_integration_point(packed, raw) {
        false
    } else {
        parent_in_foreign
    }
}

#[inline]
#[must_use]
pub const fn is_effective_void_or_self_closing(
    packed: u64,
    self_closing: bool,
    parent_in_foreign: bool,
) -> bool {
    (packed != 0 && is_void_packed(packed))
        || (self_closing && (parent_in_foreign || is_foreign_root_packed(packed)))
}

#[inline]
#[must_use]
pub const fn is_non_rendered_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_HEAD | PTAG_SCRIPT | PTAG_STYLE | PTAG_TEMPLATE | PTAG_NOSCRIPT
    )
}

#[inline]
#[must_use]
pub const fn is_ai_interactive_tag_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_A
            | PTAG_BUTTON
            | PTAG_INPUT
            | PTAG_SELECT
            | PTAG_TEXTAREA
            | PTAG_SUMMARY
            | PTAG_DETAILS
    )
}

#[inline]
#[must_use]
pub const fn is_ai_landmark_tag_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_MAIN
            | PTAG_NAV
            | PTAG_HEADER
            | PTAG_FOOTER
            | PTAG_FORM
            | PTAG_H1
            | PTAG_H2
            | PTAG_H3
            | PTAG_DIALOG
    )
}

#[inline]
#[must_use]
pub const fn ai_tag_name_packed(p: u64) -> Option<&'static str> {
    match p {
        PTAG_A => Some("a"),
        PTAG_BUTTON => Some("button"),
        PTAG_INPUT => Some("input"),
        PTAG_SELECT => Some("select"),
        PTAG_TEXTAREA => Some("textarea"),
        PTAG_SUMMARY => Some("summary"),
        PTAG_DETAILS => Some("details"),
        PTAG_MAIN => Some("main"),
        PTAG_NAV => Some("nav"),
        PTAG_HEADER => Some("header"),
        PTAG_FOOTER => Some("footer"),
        PTAG_FORM => Some("form"),
        PTAG_H1 => Some("h1"),
        PTAG_H2 => Some("h2"),
        PTAG_H3 => Some("h3"),
        PTAG_DIALOG => Some("dialog"),
        _ => None,
    }
}

#[inline]
#[must_use]
pub fn is_ai_interactive_role(role: &str) -> bool {
    matches!(
        role,
        "button"
            | "link"
            | "checkbox"
            | "radio"
            | "textbox"
            | "combobox"
            | "listbox"
            | "menuitem"
            | "option"
            | "searchbox"
            | "slider"
            | "spinbutton"
            | "switch"
            | "tab"
    )
}

#[inline]
#[must_use]
pub const fn is_implicit_closeable_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_P
            | PTAG_LI
            | PTAG_DT
            | PTAG_DD
            | PTAG_OPTION
            | PTAG_OPTGROUP
            | PTAG_TR
            | PTAG_TD
            | PTAG_TH
            | PTAG_THEAD
            | PTAG_TBODY
            | PTAG_TFOOT
    )
}

#[inline]
#[must_use]
pub const fn is_implicit_close_p_packed(p: u64) -> bool {
    matches!(
        p,
        PTAG_P
            | PTAG_LI
            | PTAG_DT
            | PTAG_DD
            | PTAG_HR
            | PTAG_ADDRESS
            | PTAG_ARTICLE
            | PTAG_ASIDE
            | PTAG_DETAILS
            | PTAG_DIALOG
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
            | PTAG_MAIN
            | PTAG_NAV
            | PTAG_OL
            | PTAG_PRE
            | PTAG_SECTION
            | PTAG_TABLE
            | PTAG_UL
    )
}

#[inline]
#[must_use]
pub const fn should_implicitly_close_packed(open_packed: u64, new_packed: u64) -> bool {
    match open_packed {
        PTAG_P => is_implicit_close_p_packed(new_packed),
        PTAG_LI => new_packed == PTAG_LI,
        PTAG_DT | PTAG_DD => new_packed == PTAG_DT || new_packed == PTAG_DD,
        PTAG_OPTION => new_packed == PTAG_OPTION || new_packed == PTAG_OPTGROUP,
        PTAG_OPTGROUP => new_packed == PTAG_OPTGROUP,
        PTAG_TR => {
            new_packed == PTAG_TR
                || new_packed == PTAG_THEAD
                || new_packed == PTAG_TBODY
                || new_packed == PTAG_TFOOT
        }
        PTAG_TD | PTAG_TH => {
            new_packed == PTAG_TD
                || new_packed == PTAG_TH
                || new_packed == PTAG_TR
                || new_packed == PTAG_THEAD
                || new_packed == PTAG_TBODY
                || new_packed == PTAG_TFOOT
        }
        PTAG_THEAD | PTAG_TBODY | PTAG_TFOOT => {
            new_packed == PTAG_THEAD || new_packed == PTAG_TBODY || new_packed == PTAG_TFOOT
        }
        _ => false,
    }
}

#[inline]
#[must_use]
pub fn should_implicitly_close(open_packed: u64, new_packed: u64, new_raw: &str) -> bool {
    if new_packed != 0 {
        return should_implicitly_close_packed(open_packed, new_packed);
    }
    open_packed == PTAG_P
        && (new_raw.eq_ignore_ascii_case("blockquote")
            || new_raw.eq_ignore_ascii_case("figcaption"))
}
