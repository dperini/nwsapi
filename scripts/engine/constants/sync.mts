import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  packAsciiLowerLe64,
  packedAttrConstName,
  preinternedAttrConstName,
  preinternedTagConstName,
} from './pack.mts'
import {
  RUST_TYPES,
  formatRustDec,
  formatRustFloat,
  formatRustHex,
  formatRustValue,
} from './format.mts'
import { renderBlood } from './render-blood.mts'
import { CONST_SPECS, HAS_POLICY_WEIGHT_SPECS } from './specs.mts'
import type { ConstSpec, EngineConstantsManifest } from './specs.mts'
import { validateConstants } from './validate.mts'
import {
  checkBloodInvariants,
  checkEngineConsumers,
  checkTypeScriptParity,
} from './verify.mts'

export {
  packAsciiLowerLe64,
  packedAttrConstName,
  preinternedAttrConstName,
  preinternedTagConstName,
} from './pack.mts'
export { renderBlood } from './render-blood.mts'
export type { EngineConstantsManifest, PresetSelectorEntry } from './specs.mts'

export function loadEngineConstants(
  root: string = REPO_ROOT,
): EngineConstantsManifest {
  const manifestPath = path.join(root, '.config/engine-constants.json')
  const raw = readFileSync(manifestPath, 'utf8')
  const data = JSON.parse(raw) as EngineConstantsManifest
  validateConstants(data)
  return data
}

export function filterSpecs(
  target: 'has' | 'stream',
  forBlood: boolean,
): ConstSpec[] {
  return CONST_SPECS.filter(s => {
    if (forBlood && !s.blood) {
      return false
    }
    if (target === 'stream') {
      if (forBlood && s.group === 'unicode') {
        return false
      }
      return s.scope === 'stream' || s.scope === 'both'
    }
    if (forBlood && s.group === 'stream') {
      return false
    }
    return s.scope === 'has' || s.scope === 'both'
  })
}

export function computeRawtextFirstByteMask(
  c: EngineConstantsManifest,
): string {
  const tags = [
    ...c.stream.RAWTEXT_CORE_TAGS,
    ...c.stream.RAWTEXT_LEGACY_TAGS,
    ...c.stream.RAWTEXT_LONG_TAGS,
  ]
  let mask = 0
  for (const tag of tags) {
    const bit = tag.charCodeAt(0) - 97
    if (bit < 0 || bit > 25) {
      throw new Error(`Invalid rawtext tag leading byte: ${tag}`)
    }
    mask |= 1 << bit
  }
  return `0x${(mask >>> 0).toString(16).padStart(8, '0')}`
}

export function appendRustPreinternedDom(
  lines: string[],
  c: EngineConstantsManifest,
): void {
  const tags = c.dom.PREINTERNED_TAGS
  lines.push('')
  for (let i = 0; i < tags.length; i += 1) {
    lines.push(`pub const ${preinternedTagConstName(tags[i]!)}: u32 = ${i};`)
  }
  lines.push(`pub const PREINTERNED_TAG_COUNT: usize = ${tags.length};`)
  lines.push(`pub const PREINTERNED_TAG_NAMES: [&str; ${tags.length}] = [`)
  for (const tag of tags) {
    lines.push(`    ${JSON.stringify(tag)},`)
  }
  lines.push('];')

  const attrs = c.dom.PREINTERNED_ATTRS
  lines.push('')
  for (let i = 0; i < attrs.length; i += 1) {
    lines.push(`pub const ${preinternedAttrConstName(attrs[i]!)}: u32 = ${i};`)
  }
  lines.push(`pub const PREINTERNED_ATTR_COUNT: usize = ${attrs.length};`)
  lines.push(`pub const PREINTERNED_ATTR_NAMES: [&str; ${attrs.length}] = [`)
  let row = '   '
  for (const attr of attrs) {
    const item = `${JSON.stringify(attr)},`
    if (row.length > 3 && row.length + 1 + item.length > 100) {
      lines.push(row)
      row = `    ${item}`
    } else {
      row = `${row} ${item}`
    }
  }
  if (row.trim().length > 0) {
    lines.push(row)
  }
  lines.push('];')

  const reserved = c.dom.CUSTOM_ELEMENT_RESERVED_NAMES
  lines.push('')
  lines.push(
    `pub const CUSTOM_ELEMENT_RESERVED_NAMES: [&str; ${reserved.length}] = [`,
  )
  for (const name of reserved) {
    lines.push(`    ${JSON.stringify(name)},`)
  }
  lines.push('];')

  for (const [constName, list] of [
    ['KNOWN_HTML_INPUT_TYPES', c.dom.KNOWN_HTML_INPUT_TYPES],
    ['FORM_READWRITE_INPUT_TYPES', c.dom.FORM_READWRITE_INPUT_TYPES],
    ['FORM_NON_REQUIRED_INPUT_TYPES', c.dom.FORM_NON_REQUIRED_INPUT_TYPES],
  ] as const) {
    lines.push('')
    lines.push(`pub const ${constName}: [&str; ${list.length}] = [`)
    for (const item of list) {
      lines.push(`    ${JSON.stringify(item)},`)
    }
    lines.push('];')
  }
}

export function appendRustSimdWeights(
  lines: string[],
  c: EngineConstantsManifest,
): void {
  const weights = c.soaSimd.NEON_BIT_WEIGHTS
  lines.push('')
  lines.push(
    `pub const NEON_BIT_WEIGHTS: [u8; ${weights.length}] = [${weights.join(', ')}];`,
  )
}

export function appendRustAsciiLuts(
  lines: string[],
  target: 'has' | 'stream',
): void {
  lines.push('')
  lines.push('pub const HTML_WS_LUT: [u8; 256] = {')
  lines.push('    let mut t = [0u8; 256];')
  lines.push("    t[b' ' as usize] = 1;")
  lines.push("    t[b'\\t' as usize] = 1;")
  lines.push("    t[b'\\n' as usize] = 1;")
  lines.push("    t[b'\\x0c' as usize] = 1;")
  lines.push("    t[b'\\r' as usize] = 1;")
  lines.push('    t')
  lines.push('};')
  lines.push('')
  lines.push('pub const TAG_END_LUT: [u8; 256] = {')
  lines.push('    let mut t = HTML_WS_LUT;')
  lines.push("    t[b'>' as usize] = 1;")
  lines.push("    t[b'/' as usize] = 1;")
  lines.push('    t')
  lines.push('};')
  if (target === 'has') {
    lines.push('')
    lines.push('pub const ATTR_NAME_LUT: [u8; 256] = {')
    lines.push('    let mut t = TAG_END_LUT;')
    lines.push("    t[b'=' as usize] = 1;")
    lines.push("    t[b'\"' as usize] = 2;")
    lines.push("    t[b'\\'' as usize] = 2;")
    lines.push("    t[b'<' as usize] = 2;")
    lines.push('    t')
    lines.push('};')
    return
  }
  lines.push('')
  lines.push('pub const DISTILL_ATTR_NAME_END: [u8; 256] = {')
  lines.push('    let mut t = HTML_WS_LUT;')
  lines.push("    t[b'=' as usize] = 1;")
  lines.push("    t[b'/' as usize] = 1;")
  lines.push('    t')
  lines.push('};')
  lines.push('')
  lines.push('pub const DISTILL_ONESHOT_NAME_END: [u8; 256] = {')
  lines.push('    let mut t = DISTILL_ATTR_NAME_END;')
  lines.push("    t[b'>' as usize] = 1;")
  lines.push('    t')
  lines.push('};')
  lines.push('')
  lines.push('pub const DISTILL_TEXT_LUT: [u8; 256] = {')
  lines.push('    let mut t = HTML_WS_LUT;')
  lines.push("    t[b'&' as usize] = 2;")
  lines.push('    let mut b = 128usize;')
  lines.push('    while b < 256 {')
  lines.push('        t[b] = 2;')
  lines.push('        b += 1;')
  lines.push('    }')
  lines.push('    t')
  lines.push('};')
  lines.push('')
  lines.push('pub const CSS_IDENT_SAFE_LUT: [u8; 256] = {')
  lines.push('    let mut t = [0u8; 256];')
  lines.push("    let mut b = b'a' as usize;")
  lines.push("    while b <= b'z' as usize {")
  lines.push('        t[b] = 1;')
  lines.push('        b += 1;')
  lines.push('    }')
  lines.push("    let mut b = b'A' as usize;")
  lines.push("    while b <= b'Z' as usize {")
  lines.push('        t[b] = 1;')
  lines.push('        b += 1;')
  lines.push('    }')
  lines.push("    let mut b = b'0' as usize;")
  lines.push("    while b <= b'9' as usize {")
  lines.push('        t[b] = 1;')
  lines.push('        b += 1;')
  lines.push('    }')
  lines.push("    t[b'-' as usize] = 1;")
  lines.push("    t[b'_' as usize] = 1;")
  lines.push('    let mut b = 128usize;')
  lines.push('    while b < 256 {')
  lines.push('        t[b] = 1;')
  lines.push('        b += 1;')
  lines.push('    }')
  lines.push('    t')
  lines.push('};')
}

export function appendRustPackedHtmlTags(
  lines: string[],
  c: EngineConstantsManifest,
  includeStreamAttrs: boolean = false,
): void {
  lines.push('')
  for (const tag of c.stream.PACKED_HTML_TAGS) {
    const hex = formatRustHex(packAsciiLowerLe64(tag))
    lines.push(`pub const PTAG_${tag.toUpperCase()}: u64 = ${hex};`)
  }
  lines.push('')
  const attrs = includeStreamAttrs
    ? [...c.dom.PREINTERNED_ATTRS, ...c.stream.PACKED_STREAM_ATTRS]
    : c.dom.PREINTERNED_ATTRS
  for (const attr of attrs) {
    const hex = formatRustHex(packAsciiLowerLe64(attr))
    lines.push(`pub const ${packedAttrConstName(attr)}: u64 = ${hex};`)
  }
}

export function appendRustHasArrays(
  lines: string[],
  c: EngineConstantsManifest,
): void {
  lines.push('')
  for (const spec of HAS_POLICY_WEIGHT_SPECS) {
    const vals = spec.values(c)
    lines.push(`pub const ${spec.name}: [f64; ${vals.length}] = [`)
    for (const v of vals) {
      lines.push(`    ${formatRustFloat(v)},`)
    }
    lines.push('];')
  }

  const presets = c.parity.PRESET_SELECTORS
  lines.push('')
  lines.push(`pub const PRESET_SELECTORS: [&str; ${presets.length}] = [`)
  for (const p of presets) {
    lines.push(`    ${JSON.stringify(p.selector)},`)
  }
  lines.push('];')
  const countItems = presets.map(p => formatRustDec(p.expectedMatches))
  const oneLine = `pub const EXPECTED_PARITY_COUNTS: [usize; ${presets.length}] = [${countItems.join(', ')}];`
  if (oneLine.length <= 100) {
    lines.push(oneLine)
  } else {
    lines.push(
      `pub const EXPECTED_PARITY_COUNTS: [usize; ${presets.length}] = [`,
    )
    for (const item of countItems) {
      lines.push(`    ${item},`)
    }
    lines.push('];')
  }
}

export function appendRustPackedTagPredicate(
  lines: string[],
  fnName: string,
  tags: readonly string[],
): void {
  lines.push('')
  lines.push('#[inline]')
  lines.push('#[must_use]')
  lines.push(`pub const fn ${fnName}(p: u64) -> bool {`)
  lines.push('    matches!(')
  lines.push('        p,')
  for (let i = 0; i < tags.length; i += 1) {
    const prefix = i === 0 ? '        ' : '            | '
    lines.push(`${prefix}PTAG_${tags[i]!.toUpperCase()}`)
  }
  lines.push('    )')
  lines.push('}')
}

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
    lines.push(
      `    is_foreign_breakout_packed(packed) || (packed == 0 && (${breakoutLongChecks}))`,
    )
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
    lines.push(
      'pub const fn is_effective_void_or_self_closing(packed: u64, self_closing: bool, parent_in_foreign: bool) -> bool {',
    )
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
    '        if (flags & (FAST_PARSE_TF_CLOSES_P | FAST_PARSE_TF_HEADING | FAST_PARSE_TF_TABLE_STRUCT)) != 0',
  )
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
  lines.push(
    "        let b = if ascii_lower && b0 >= b'A' && b0 <= b'Z' { b0 | 0x20 } else { b0 };",
  )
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

export function renderRust(
  c: EngineConstantsManifest,
  target: 'has' | 'stream',
  isRattle: boolean,
): string {
  const lines: string[] = []
  if (isRattle) {
    lines.push('#![dialect(Rust)]')
    lines.push('')
    lines.push(
      '// Generated from .config/engine-constants.json by scripts/engine/constants.mts.',
    )
    lines.push(
      '// Do not edit by hand — update .config/engine-constants.json and run scripts/engine/constants.mts --write.',
    )
  } else {
    lines.push(
      '//! Generated from `.config/engine-constants.json` by `scripts/engine/constants.mts`.',
    )
    lines.push(
      '//! Do not edit by hand — update `.config/engine-constants.json` and run `scripts/engine/constants.mts --write`.',
    )
  }

  const specs = filterSpecs(target, false)
  let prevGroup = ''
  for (const spec of specs) {
    if (spec.group !== prevGroup) {
      lines.push('')
      prevGroup = spec.group
    }
    const ty = RUST_TYPES[spec.kind]
    const val = formatRustValue(spec.kind, spec.value(c))
    lines.push(`pub const ${spec.name}: ${ty} = ${val};`)
  }

  if (target === 'has') {
    appendRustSimdWeights(lines, c)
    appendRustAsciiLuts(lines, 'has')
    appendRustPreinternedDom(lines, c)
    appendRustPackedHtmlTags(lines, c, false)
    appendRustHasArrays(lines, c)
    appendRustSwarAndLookups(lines, c, true)
  } else {
    appendRustSimdWeights(lines, c)
    appendRustAsciiLuts(lines, 'stream')
    appendRustPackedHtmlTags(lines, c, true)
    appendRustSwarAndLookups(lines, c, false)
  }

  lines.push('')
  return lines.join('\n')
}

export function renderTsHashConstants(c: EngineConstantsManifest): string {
  const h = c.hashing
  const fp = c.fastParse
  return [
    '// Generated from .config/engine-constants.json by scripts/engine/constants.mts.',
    '// Do not edit by hand — update .config/engine-constants.json and run scripts/engine/constants.mts --write.',
    '',
    `export const FNV1A_32_OFFSET = ${h.FNV1A_32_OFFSET.toLowerCase()}`,
    `export const FNV1A_32_PRIME = ${h.FNV1A_32_PRIME.toLowerCase()}`,
    `export const BLOOM_H2_SEED = ${h.BLOOM_H2_SEED.toLowerCase()}`,
    `export const BLOOM_H2_PRIME = ${h.BLOOM_H2_PRIME.toLowerCase()}`,
    `export const BLOOM_H1_SHIFT = ${h.BLOOM_H1_SHIFT}`,
    `export const BLOOM_H2_SHIFT = ${h.BLOOM_H2_SHIFT}`,
    `export const SWAR_LOW_BITS_32 = ${fp.SWAR_LOW_BITS_32.toLowerCase()}`,
    '',
  ].join('\n')
}

export function renderTsDomConstants(c: EngineConstantsManifest): string {
  const d = c.dom
  const u = c.unicode
  const s = c.soaSimd
  const formatArray = (name: string, items: readonly string[]) => [
    `export const ${name} = [`,
    ...items.map(item => `  '${item}',`),
    '] as const',
  ]
  return [
    '// Generated from .config/engine-constants.json by scripts/engine/constants.mts.',
    '// Do not edit by hand — update .config/engine-constants.json and run scripts/engine/constants.mts --write.',
    '',
    `export const NODE_TYPE_ELEMENT = ${d.NODE_TYPE_ELEMENT}`,
    `export const NODE_TYPE_TEXT = ${d.NODE_TYPE_TEXT}`,
    `export const NODE_TYPE_PROCESSING_INSTRUCTION = ${d.NODE_TYPE_PROCESSING_INSTRUCTION}`,
    `export const NODE_TYPE_COMMENT = ${d.NODE_TYPE_COMMENT}`,
    `export const NODE_TYPE_DOCUMENT = ${d.NODE_TYPE_DOCUMENT}`,
    `export const NODE_TYPE_DOCUMENT_TYPE = ${d.NODE_TYPE_DOCUMENT_TYPE}`,
    `export const NODE_TYPE_DOCUMENT_FRAGMENT = ${d.NODE_TYPE_DOCUMENT_FRAGMENT}`,
    '',
    `export const NO_NODE = ${d.NO_NODE.toLowerCase()}`,
    `export const HTML_NS = '${d.HTML_NS}'`,
    `export const SVG_NS = '${d.SVG_NS}'`,
    `export const MATHML_NS = '${d.MATHML_NS}'`,
    `export const XML_NS = '${d.XML_NS}'`,
    `export const XLINK_NS = '${d.XLINK_NS}'`,
    '',
    `export const HTML_C1_CONTROL_START = ${u.HTML_C1_CONTROL_START.toLowerCase()}`,
    `export const HTML_C1_CONTROL_END = ${u.HTML_C1_CONTROL_END.toLowerCase()}`,
    `export const UTF16_SURROGATE_START = ${u.UTF16_SURROGATE_START.toLowerCase()}`,
    `export const UTF16_LOW_SURROGATE_START = ${u.UTF16_LOW_SURROGATE_START.toLowerCase()}`,
    `export const UTF16_SURROGATE_END = ${u.UTF16_SURROGATE_END.toLowerCase()}`,
    `export const UNICODE_SMP_BASE = ${u.UNICODE_SMP_BASE.toLowerCase()}`,
    `export const UNICODE_MAX_CODEPOINT = ${u.UNICODE_MAX_CODEPOINT.toLowerCase()}`,
    '',
    `export const SHARED_SOA_COLUMN_COUNT = ${s.SHARED_SOA_COLUMN_COUNT}`,
    `export const SHARED_SOA_COL_TAG_ID = ${s.SHARED_SOA_COL_TAG_ID}`,
    `export const SHARED_SOA_COL_CLASS_BITS = ${s.SHARED_SOA_COL_CLASS_BITS}`,
    `export const SHARED_SOA_COL_CLASS_BITS_HI = ${s.SHARED_SOA_COL_CLASS_BITS_HI}`,
    `export const SHARED_SOA_COL_BLOOM_LO = ${s.SHARED_SOA_COL_BLOOM_LO}`,
    `export const SHARED_SOA_COL_BLOOM_HI = ${s.SHARED_SOA_COL_BLOOM_HI}`,
    `export const SHARED_SOA_COL_RESULTS = ${s.SHARED_SOA_COL_RESULTS}`,
    `export const SHARED_SOA_MIN_STRIDE = ${s.SHARED_SOA_MIN_STRIDE}`,
    `export const NATIVE_SOA_SCAN_MIN_LEN = ${s.NATIVE_SOA_SCAN_MIN_LEN}`,
    `export const NATIVE_SOA_FIRST_CHUNK = ${s.NATIVE_SOA_FIRST_CHUNK}`,
    `export const NATIVE_SOA_MAX_SCRATCH = ${s.NATIVE_SOA_MAX_SCRATCH}`,
    '',
    ...formatArray('KNOWN_HTML_INPUT_TYPES', d.KNOWN_HTML_INPUT_TYPES),
    '',
    ...formatArray('FORM_READWRITE_INPUT_TYPES', d.FORM_READWRITE_INPUT_TYPES),
    '',
    ...formatArray(
      'FORM_NON_REQUIRED_INPUT_TYPES',
      d.FORM_NON_REQUIRED_INPUT_TYPES,
    ),
    '',
  ].join('\n')
}

export function renderTsAiConstants(c: EngineConstantsManifest): string {
  const formatArray = (name: string, items: readonly string[]) => [
    `export const ${name} = [`,
    ...items.map(item => `  '${item}',`),
    '] as const',
  ]
  return [
    '// Generated from .config/engine-constants.json by scripts/engine/constants.mts.',
    '// Do not edit by hand — update .config/engine-constants.json and run scripts/engine/constants.mts --write.',
    '',
    ...formatArray('INTERACTIVE_TAG_NAMES', c.stream.AI_INTERACTIVE_TAGS),
    '',
    ...formatArray('LANDMARK_TAG_NAMES', c.stream.AI_LANDMARK_TAGS),
    '',
    ...formatArray('INTERACTIVE_ROLE_NAMES', c.stream.AI_INTERACTIVE_ROLES),
    '',
    ...formatArray('AI_TEST_ATTR_NAMES', c.stream.AI_TEST_ATTRS),
    '',
    ...formatArray('AI_LABEL_ATTR_NAMES', c.stream.AI_LABEL_ATTRS),
    '',
    `export const VOLATILE_ID_RE = /${c.stream.VOLATILE_ID_RE_SOURCE}/i`,
    '',
  ].join('\n')
}

export interface ConstantTarget {
  relPath: string
  content: string
}

export function collectTargets(
  root: string,
  c: EngineConstantsManifest,
): ConstantTarget[] {
  const targets: ConstantTarget[] = []
  if (existsSync(path.join(root, 'rust/src'))) {
    targets.push({
      relPath: 'rust/src/engine_constants.rs',
      content: renderRust(c, 'has', false),
    })
  }
  if (existsSync(path.join(root, 'rust/stream/src'))) {
    targets.push({
      relPath: 'rust/stream/src/engine_constants.rs',
      content: renderRust(c, 'stream', false),
    })
  }
  if (existsSync(path.join(root, 'blood/has'))) {
    targets.push({
      relPath: 'blood/has/engine_constants.blood',
      content: renderBlood(c, 'has', filterSpecs('has', true)),
    })
  }
  if (existsSync(path.join(root, 'blood/stream'))) {
    targets.push({
      relPath: 'blood/stream/engine_constants.blood',
      content: renderBlood(c, 'stream', filterSpecs('stream', true)),
    })
  }
  if (existsSync(path.join(root, 'rattle/has/src'))) {
    targets.push({
      relPath: 'rattle/has/src/engine_constants.rt',
      content: renderRust(c, 'has', true),
    })
  }
  if (existsSync(path.join(root, 'rattle/stream/src'))) {
    targets.push({
      relPath: 'rattle/stream/src/engine_constants.rt',
      content: renderRust(c, 'stream', true),
    })
  }
  if (existsSync(path.join(root, 'src/core/unicode'))) {
    targets.push({
      relPath: 'src/core/unicode/constants.generated.mts',
      content: renderTsDomConstants(c),
    })
  }
  if (existsSync(path.join(root, 'src/core/cache/soa'))) {
    targets.push({
      relPath: 'src/core/cache/soa/hash-constants.generated.mts',
      content: renderTsHashConstants(c),
    })
  }
  if (existsSync(path.join(root, 'src/core/inspect'))) {
    targets.push({
      relPath: 'src/core/inspect/ai-constants.generated.mts',
      content: renderTsAiConstants(c),
    })
  }
  return targets
}

export function syncEngineConstants(
  root: string = REPO_ROOT,
  write: boolean = false,
): { ok: boolean; drifted: string[]; written: string[] } {
  const c = loadEngineConstants(root)
  const targets = collectTargets(root, c)
  const drifted: string[] = []
  const written: string[] = []
  for (const t of targets) {
    const abs = path.join(root, t.relPath)
    const current = existsSync(abs) ? readFileSync(abs, 'utf8') : null
    if (current !== t.content) {
      if (write) {
        writeFileSync(abs, t.content, 'utf8')
        written.push(t.relPath)
      } else {
        drifted.push(t.relPath)
      }
    }
  }
  drifted.push(...checkBloodInvariants(root, c))
  drifted.push(...checkEngineConsumers(root))
  drifted.push(...checkTypeScriptParity(root, c))
  return { ok: drifted.length === 0, drifted, written }
}
