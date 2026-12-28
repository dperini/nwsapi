import { formatRustHex } from './format.mts'
import { packedAttrConstName, preinternedAttrConstName } from './pack.mts'
import { appendRustPackedTagPredicate } from './rust.mts'
import type { EngineConstantsManifest } from './specs.mts'
import { computeRawtextFirstByteMask } from './sync.mts'

export function appendRustSwarAndLookups(
  lines: string[],
  c: EngineConstantsManifest,
  includeLookups: boolean,
): void {
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push('pub const fn swar_lower_u64(w: u64) -> u64 {')
  lines.push('    let high = w & SWAR_HIGH_BITS;')
  lines.push('    let ascii = w & !high;')
  lines.push('    let ge_a = (ascii + SWAR_LOWER_GE_A) & SWAR_HIGH_BITS;')
  lines.push('    let gt_z = (ascii + SWAR_LOWER_GT_Z) & SWAR_HIGH_BITS;')
  lines.push('    let is_upper = ge_a & !gt_z & !high;')
  lines.push('    w | (is_upper >> 2)')
  lines.push('}')
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push('#[allow(clippy::cast_lossless)]')
  lines.push('pub const fn pack_u64(bytes: &[u8]) -> u64 {')
  lines.push('    let len = bytes.len();')
  lines.push('    if len == 0 || len > 8 {')
  lines.push('        return 0;')
  lines.push('    }')
  lines.push('    let w = match len {')
  lines.push('        1 => bytes[0] as u64,')
  lines.push('        2 => u16::from_le_bytes([bytes[0], bytes[1]]) as u64,')
  lines.push(
    '        3 => (u16::from_le_bytes([bytes[0], bytes[1]]) as u64) | ((bytes[2] as u64) << 16),',
  )
  lines.push(
    '        4 => u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64,',
  )
  lines.push('        5 => {')
  lines.push(
    '            (u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64)',
  )
  lines.push('                | ((bytes[4] as u64) << 32)')
  lines.push('        }')
  lines.push('        6 => {')
  lines.push(
    '            (u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64)',
  )
  lines.push(
    '                | ((u16::from_le_bytes([bytes[4], bytes[5]]) as u64) << 32)',
  )
  lines.push('        }')
  lines.push('        7 => {')
  lines.push(
    '            (u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as u64)',
  )
  lines.push(
    '                | ((u16::from_le_bytes([bytes[4], bytes[5]]) as u64) << 32)',
  )
  lines.push('                | ((bytes[6] as u64) << 48)')
  lines.push('        }')
  lines.push('        _ => u64::from_le_bytes([')
  lines.push(
    '            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],',
  )
  lines.push('        ]),')
  lines.push('    };')
  lines.push('    let pad = if len < 8 { !0u64 << (len * 8) } else { 0 };')
  lines.push('    let filled = w | pad;')
  lines.push(
    '    if (filled.wrapping_sub(SWAR_LOW_BITS) & !filled & SWAR_HIGH_BITS) != 0 {',
  )
  lines.push('        return 0;')
  lines.push('    }')
  lines.push('    w')
  lines.push('}')
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push('pub const fn pack_lower_u64(bytes: &[u8]) -> u64 {')
  lines.push('    swar_lower_u64(pack_u64(bytes))')
  lines.push('}')
  appendRustPackedTagPredicate(lines, 'is_void_packed', c.stream.VOID_HTML_TAGS)
  if (!includeLookups) {
    lines.push('')
    lines.push(
      `pub const HEX_LOWER_DIGITS: &[u8; 16] = b${JSON.stringify(c.stream.HEX_LOWER_DIGITS)};`,
    )
    lines.push(
      `pub const RAWTEXT_FIRST_BYTE_MASK: u32 = ${formatRustHex(computeRawtextFirstByteMask(c))};`,
    )
    appendRustPackedTagPredicate(lines, 'is_rawtext_stream_packed', [
      ...c.stream.RAWTEXT_CORE_TAGS,
      ...c.stream.RAWTEXT_LEGACY_TAGS,
    ])
    const rawLongChecks = c.stream.RAWTEXT_LONG_TAGS.map(
      t => `raw.eq_ignore_ascii_case(${JSON.stringify(t)})`,
    ).join(' || ')
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push('pub fn is_rawtext_long(raw: &str) -> bool {')
    lines.push(`    ${rawLongChecks}`)
    lines.push('}')
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push('pub fn is_rawtext_packed(packed: u64, raw: &str) -> bool {')
    lines.push('    if packed != 0 {')
    lines.push('        return is_rawtext_stream_packed(packed);')
    lines.push('    }')
    lines.push('    is_rawtext_long(raw)')
    lines.push('}')
    appendRustPackedTagPredicate(
      lines,
      'is_foreign_root_packed',
      c.stream.FOREIGN_ROOT_TAGS,
    )
    appendRustPackedTagPredicate(
      lines,
      'is_foreign_breakout_packed',
      c.stream.FOREIGN_BREAKOUT_PACKED_TAGS,
    )
    const breakoutLongChecks = c.stream.FOREIGN_BREAKOUT_LONG_TAGS.map(
      t => `raw.eq_ignore_ascii_case(${JSON.stringify(t)})`,
    ).join(' || ')
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push(
      'pub fn is_html_integration_point(packed: u64, raw: &str) -> bool {',
    )
    lines.push('    is_foreign_breakout_packed(packed)')
    lines.push(`        || (packed == 0 && (${breakoutLongChecks}))`)
    lines.push('}')
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push(
      'pub fn next_foreign_state(parent_in_foreign: bool, packed: u64, raw: &str) -> bool {',
    )
    lines.push('    if is_foreign_root_packed(packed) {')
    lines.push('        true')
    lines.push(
      '    } else if parent_in_foreign && is_html_integration_point(packed, raw) {',
    )
    lines.push('        false')
    lines.push('    } else {')
    lines.push('        parent_in_foreign')
    lines.push('    }')
    lines.push('}')
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push('pub const fn is_effective_void_or_self_closing(')
    lines.push('    packed: u64,')
    lines.push('    self_closing: bool,')
    lines.push('    parent_in_foreign: bool,')
    lines.push(') -> bool {')
    lines.push('    (packed != 0 && is_void_packed(packed))')
    lines.push(
      '        || (self_closing && (parent_in_foreign || is_foreign_root_packed(packed)))',
    )
    lines.push('}')
    appendRustPackedTagPredicate(
      lines,
      'is_non_rendered_packed',
      c.stream.NON_RENDERED_TAGS,
    )
    appendRustPackedTagPredicate(
      lines,
      'is_ai_interactive_tag_packed',
      c.stream.AI_INTERACTIVE_TAGS,
    )
    appendRustPackedTagPredicate(
      lines,
      'is_ai_landmark_tag_packed',
      c.stream.AI_LANDMARK_TAGS,
    )
    const aiTags = [
      ...c.stream.AI_INTERACTIVE_TAGS,
      ...c.stream.AI_LANDMARK_TAGS,
    ]
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push(
      "pub const fn ai_tag_name_packed(p: u64) -> Option<&'static str> {",
    )
    lines.push('    match p {')
    for (const tag of aiTags) {
      lines.push(
        `        PTAG_${tag.toUpperCase()} => Some(${JSON.stringify(tag)}),`,
      )
    }
    lines.push('        _ => None,')
    lines.push('    }')
    lines.push('}')
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push('pub fn is_ai_interactive_role(role: &str) -> bool {')
    lines.push('    matches!(')
    lines.push('        role,')
    for (let i = 0; i < c.stream.AI_INTERACTIVE_ROLES.length; i += 1) {
      const prefix = i === 0 ? '        ' : '            | '
      lines.push(
        `${prefix}${JSON.stringify(c.stream.AI_INTERACTIVE_ROLES[i]!)}`,
      )
    }
    lines.push('    )')
    lines.push('}')
    appendRustPackedTagPredicate(
      lines,
      'is_implicit_closeable_packed',
      c.stream.IMPLICIT_CLOSEABLE_TAGS,
    )
    appendRustPackedTagPredicate(
      lines,
      'is_implicit_close_p_packed',
      c.stream.IMPLICIT_CLOSE_P_PACKED_TAGS,
    )
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push(
      'pub const fn should_implicitly_close_packed(open_packed: u64, new_packed: u64) -> bool {',
    )
    lines.push('    match open_packed {')
    lines.push('        PTAG_P => is_implicit_close_p_packed(new_packed),')
    lines.push('        PTAG_LI => new_packed == PTAG_LI,')
    lines.push(
      '        PTAG_DT | PTAG_DD => new_packed == PTAG_DT || new_packed == PTAG_DD,',
    )
    lines.push(
      '        PTAG_OPTION => new_packed == PTAG_OPTION || new_packed == PTAG_OPTGROUP,',
    )
    lines.push('        PTAG_OPTGROUP => new_packed == PTAG_OPTGROUP,')
    lines.push('        PTAG_TR => {')
    lines.push('            new_packed == PTAG_TR')
    lines.push('                || new_packed == PTAG_THEAD')
    lines.push('                || new_packed == PTAG_TBODY')
    lines.push('                || new_packed == PTAG_TFOOT')
    lines.push('        }')
    lines.push('        PTAG_TD | PTAG_TH => {')
    lines.push('            new_packed == PTAG_TD')
    lines.push('                || new_packed == PTAG_TH')
    lines.push('                || new_packed == PTAG_TR')
    lines.push('                || new_packed == PTAG_THEAD')
    lines.push('                || new_packed == PTAG_TBODY')
    lines.push('                || new_packed == PTAG_TFOOT')
    lines.push('        }')
    lines.push('        PTAG_THEAD | PTAG_TBODY | PTAG_TFOOT => {')
    lines.push(
      '            new_packed == PTAG_THEAD || new_packed == PTAG_TBODY || new_packed == PTAG_TFOOT',
    )
    lines.push('        }')
    lines.push('        _ => false,')
    lines.push('    }')
    lines.push('}')
    lines.push('')
    lines.push('#[inline]')
    lines.push('#[must_use]')
    lines.push(
      'pub fn should_implicitly_close(open_packed: u64, new_packed: u64, new_raw: &str) -> bool {',
    )
    lines.push('    if new_packed != 0 {')
    lines.push(
      '        return should_implicitly_close_packed(open_packed, new_packed);',
    )
    lines.push('    }')
    const longChecks = c.stream.IMPLICIT_CLOSE_P_LONG_TAGS.map(
      t => `new_raw.eq_ignore_ascii_case(${JSON.stringify(t)})`,
    ).join('\n            || ')
    lines.push('    open_packed == PTAG_P')
    lines.push(`        && (${longChecks})`)
    lines.push('}')
    return
  }
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push(
    'pub const fn lookup_preinterned_tag_packed(p: u64) -> Option<u32> {',
  )
  lines.push('    match p {')
  for (const tag of c.dom.PREINTERNED_TAGS.slice(2)) {
    const upper = tag.toUpperCase()
    lines.push(`        PTAG_${upper} => Some(TID_${upper}),`)
  }
  lines.push('        _ => None,')
  lines.push('    }')
  lines.push('}')
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push(
    'pub const fn lookup_preinterned_attr_packed(p: u64) -> Option<u32> {',
  )
  lines.push('    match p {')
  for (const attr of c.dom.PREINTERNED_ATTRS) {
    lines.push(
      `        ${packedAttrConstName(attr)} => Some(${preinternedAttrConstName(attr)}),`,
    )
  }
  lines.push('        _ => None,')
  lines.push('    }')
  lines.push('}')
  appendRustPackedTagPredicate(lines, 'is_serialize_void_packed', [
    ...c.stream.VOID_HTML_TAGS,
    ...c.stream.SERIALIZE_VOID_LEGACY_TAGS,
  ])
  appendRustPackedTagPredicate(
    lines,
    'is_serialize_rawtext_packed',
    c.stream.SERIALIZE_RAWTEXT_PACKED_TAGS,
  )
  const serRawLong = c.stream.RAWTEXT_LONG_TAGS.map(
    t => `raw.eq_ignore_ascii_case(${JSON.stringify(t)})`,
  ).join(' || ')
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push('pub fn is_serialize_rawtext(packed: u64, raw: &str) -> bool {')
  lines.push('    if packed != 0 {')
  lines.push('        return is_serialize_rawtext_packed(packed);')
  lines.push('    }')
  lines.push(`    ${serRawLong}`)
  lines.push('}')
  appendRustPackedTagPredicate(
    lines,
    'is_heading_packed',
    c.fastParse.HEADING_TAGS,
  )
  appendRustPackedTagPredicate(
    lines,
    'is_table_structural_packed',
    c.fastParse.TABLE_STRUCT_TAGS,
  )
  appendRustPackedTagPredicate(
    lines,
    'is_rawtext_core_packed',
    c.stream.RAWTEXT_CORE_TAGS,
  )
  appendRustPackedTagPredicate(
    lines,
    'is_closes_p_packed',
    c.fastParse.CLOSES_P_PACKED_TAGS,
  )
  appendRustPackedTagPredicate(
    lines,
    'is_bailout_packed',
    c.fastParse.BAILOUT_PACKED_TAGS,
  )
  appendRustPackedTagPredicate(
    lines,
    'is_tracked_packed',
    c.fastParse.TRACKED_TAGS,
  )
  appendRustPackedTagPredicate(
    lines,
    'is_inbody_special_extra_packed',
    c.fastParse.INBODY_SPECIAL_EXTRA_TAGS,
  )
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push('pub fn fast_parse_tag_flags(packed: u64, lower: &str) -> u8 {')
  lines.push('    let mut flags = 0u8;')
  lines.push('    if packed != 0 {')
  lines.push('        if is_bailout_packed(packed) {')
  lines.push('            flags |= FAST_PARSE_TF_BAILOUT;')
  lines.push('        }')
  lines.push('        if is_closes_p_packed(packed) {')
  lines.push('            flags |= FAST_PARSE_TF_CLOSES_P;')
  lines.push('        }')
  lines.push('        if is_void_packed(packed) {')
  lines.push('            flags |= FAST_PARSE_TF_VOID;')
  lines.push('        }')
  lines.push('        if is_heading_packed(packed) {')
  lines.push('            flags |= FAST_PARSE_TF_HEADING;')
  lines.push('        }')
  lines.push('        if is_table_structural_packed(packed) {')
  lines.push('            flags |= FAST_PARSE_TF_TABLE_STRUCT;')
  lines.push('        }')
  lines.push('        if is_rawtext_core_packed(packed) {')
  lines.push('            flags |= FAST_PARSE_TF_RAWTEXT;')
  lines.push('        }')
  lines.push('        if is_tracked_packed(packed) {')
  lines.push('            flags |= FAST_PARSE_TF_TRACKED;')
  lines.push('        }')
  lines.push(
    '        if (flags & (FAST_PARSE_TF_CLOSES_P | FAST_PARSE_TF_HEADING | FAST_PARSE_TF_TABLE_STRUCT))',
  )
  lines.push('            != 0')
  lines.push('            || is_inbody_special_extra_packed(packed)')
  lines.push('        {')
  lines.push('            flags |= FAST_PARSE_TF_INBODY_SPECIAL;')
  lines.push('        }')
  lines.push('    } else {')
  lines.push(
    `        if matches!(lower, ${c.fastParse.BAILOUT_LONG_TAGS.map(t => JSON.stringify(t)).join(' | ')}) {`,
  )
  lines.push('            flags |= FAST_PARSE_TF_BAILOUT;')
  lines.push('        }')
  lines.push(
    `        if matches!(lower, ${c.fastParse.CLOSES_P_LONG_TAGS.map(t => JSON.stringify(t)).join(' | ')}) {`,
  )
  lines.push(
    '            flags |= FAST_PARSE_TF_CLOSES_P | FAST_PARSE_TF_INBODY_SPECIAL;',
  )
  lines.push('        }')
  lines.push('    }')
  lines.push('    flags')
  lines.push('}')
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push(
    'pub const fn fnv1a_32_bytes(bytes: &[u8], ascii_lower: bool) -> u32 {',
  )
  lines.push('    let mut hash: u32 = FNV1A_32_OFFSET;')
  lines.push('    let mut i = 0usize;')
  lines.push('    while i < bytes.len() {')
  lines.push('        let b0 = bytes[i];')
  lines.push("        let b = if ascii_lower && b0 >= b'A' && b0 <= b'Z' {")
  lines.push('            b0 | 0x20')
  lines.push('        } else {')
  lines.push('            b0')
  lines.push('        };')
  lines.push('        hash ^= b as u32;')
  lines.push('        hash = hash.wrapping_mul(FNV1A_32_PRIME);')
  lines.push('        i += 1;')
  lines.push('    }')
  lines.push('    hash')
  lines.push('}')
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push('pub const fn class_bloom_bits_bytes(bytes: &[u8]) -> u64 {')
  lines.push('    let h = fnv1a_32_bytes(bytes, false);')
  lines.push('    (1u64 << (h & 63)) | (1u64 << ((h >> 6) & 63))')
  lines.push('}')
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push('pub const fn attr_bloom_bits_bytes(bytes: &[u8]) -> u64 {')
  lines.push('    let h = fnv1a_32_bytes(bytes, true);')
  lines.push('    (1u64 << (h & 63)) | (1u64 << ((h >> 6) & 63))')
  lines.push('}')
}
