import { BLOOD_TYPES, formatBloodFloat, formatBloodValue } from './format.mts'
import { HAS_POLICY_WEIGHT_SPECS } from './specs.mts'
import type { ConstSpec, EngineConstantsManifest } from './specs.mts'
import {
  packAsciiLowerLe64,
  packedAttrConstName,
  preinternedAttrConstName,
  preinternedTagConstName,
} from './pack.mts'

export function buildAsciiLut(
  kind:
    | 'html_ws'
    | 'tag_end'
    | 'distill_attr_end'
    | 'distill_oneshot_end'
    | 'distill_text'
    | 'css_ident_safe',
): number[] {
  const t = Array.from({ length: 256 }, () => 0)
  const setWs = () => {
    for (const ch of [32, 9, 10, 12, 13]) {
      t[ch] = 1
    }
  }
  if (kind === 'css_ident_safe') {
    for (let b = 97; b <= 122; b += 1) {
      t[b] = 1
    }
    for (let b = 65; b <= 90; b += 1) {
      t[b] = 1
    }
    for (let b = 48; b <= 57; b += 1) {
      t[b] = 1
    }
    t[45] = 1 // '-'
    t[95] = 1 // '_'
    for (let b = 128; b < 256; b += 1) {
      t[b] = 1
    }
    return t
  }
  setWs()
  if (kind === 'html_ws') {
    return t
  }
  if (kind === 'tag_end') {
    t[62] = 1 // '>'
    t[47] = 1 // '/'
    return t
  }
  if (kind === 'distill_attr_end' || kind === 'distill_oneshot_end') {
    t[61] = 1 // '='
    t[47] = 1 // '/'
    if (kind === 'distill_oneshot_end') {
      t[62] = 1 // '>'
    }
    return t
  }
  // distill_text
  t[38] = 2 // '&'
  for (let b = 128; b < 256; b += 1) {
    t[b] = 2
  }
  return t
}

export function appendBloodAsciiLuts(lines: string[]): void {
  const emitLut = (name: string, vals: readonly number[]) => {
    lines.push('')
    lines.push(`pub const ${name}: [u8; 256] = [`)
    for (let i = 0; i < 256; i += 16) {
      const row = vals
        .slice(i, i + 16)
        .map(v => `${v}u8`)
        .join(', ')
      lines.push(`    ${row},`)
    }
    lines.push(']')
  }
  emitLut('HTML_WS_LUT', buildAsciiLut('html_ws'))
  emitLut('DISTILL_ONESHOT_NAME_END', buildAsciiLut('distill_oneshot_end'))
  emitLut('CSS_IDENT_SAFE_LUT', buildAsciiLut('css_ident_safe'))
}

export function appendBloodPreinternedDom(
  lines: string[],
  c: EngineConstantsManifest,
): void {
  const tags = c.dom.PREINTERNED_TAGS
  lines.push('')
  for (let i = 0; i < tags.length; i += 1) {
    lines.push(`pub const ${preinternedTagConstName(tags[i]!)}: u32 = ${i}u32`)
  }
  lines.push(`pub const PREINTERNED_TAG_COUNT: u64 = ${tags.length}u64`)
  lines.push(`pub const PREINTERNED_TAG_NAMES: [str; ${tags.length}] = [`)
  for (const tag of tags) {
    lines.push(`    ${JSON.stringify(tag)},`)
  }
  lines.push(']')

  const attrs = c.dom.PREINTERNED_ATTRS
  lines.push('')
  for (let i = 0; i < attrs.length; i += 1) {
    lines.push(
      `pub const ${preinternedAttrConstName(attrs[i]!)}: u32 = ${i}u32`,
    )
  }
  lines.push(`pub const PREINTERNED_ATTR_COUNT: u64 = ${attrs.length}u64`)
  lines.push(`pub const PREINTERNED_ATTR_NAMES: [str; ${attrs.length}] = [`)
  for (const attr of attrs) {
    lines.push(`    ${JSON.stringify(attr)},`)
  }
  lines.push(']')
}

export function appendBloodPackedHtmlTags(
  lines: string[],
  c: EngineConstantsManifest,
  includeStreamAttrs: boolean = false,
): void {
  lines.push('')
  for (const tag of c.stream.PACKED_HTML_TAGS) {
    const hex = packAsciiLowerLe64(tag)
    lines.push(`pub const PTAG_${tag.toUpperCase()}: u64 = ${hex}u64`)
  }
  lines.push('')
  const attrs = includeStreamAttrs
    ? [...c.dom.PREINTERNED_ATTRS, ...c.stream.PACKED_STREAM_ATTRS]
    : c.dom.PREINTERNED_ATTRS
  for (const attr of attrs) {
    const hex = packAsciiLowerLe64(attr)
    lines.push(`pub const ${packedAttrConstName(attr)}: u64 = ${hex}u64`)
  }
}

export function appendBloodHasArrays(
  lines: string[],
  c: EngineConstantsManifest,
): void {
  lines.push('')
  for (const spec of HAS_POLICY_WEIGHT_SPECS) {
    const vals = spec.values(c)
    lines.push(`pub const ${spec.name}: [f64; ${vals.length}] = [`)
    for (const v of vals) {
      lines.push(`    ${formatBloodFloat(v)},`)
    }
    lines.push(']')
  }

  const presets = c.parity.PRESET_SELECTORS
  lines.push('')
  lines.push(`pub const PRESET_SELECTORS: [str; ${presets.length}] = [`)
  for (const p of presets) {
    lines.push(`    ${JSON.stringify(p.selector)},`)
  }
  lines.push(']')
  lines.push(`pub const EXPECTED_PARITY_COUNTS: [u64; ${presets.length}] = [`)
  for (const p of presets) {
    lines.push(`    ${p.expectedMatches}u64,`)
  }
  lines.push(']')
}

export function appendBloodPackedTagPredicate(
  lines: string[],
  fnName: string,
  tags: readonly string[],
  prefix: string,
): void {
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push(`pub fn ${fnName}(p: u64) -> bool {`)
  const parts = tags.map(t => `p == ${prefix}${t.toUpperCase()}`)
  for (let i = 0; i < parts.length; i += 4) {
    const chunk = parts.slice(i, i + 4).join(' || ')
    lines.push(i === 0 ? `    ${chunk}` : `        || ${chunk}`)
  }
  lines.push('}')
}

export function appendBloodSwarAndLookups(
  lines: string[],
  c: EngineConstantsManifest,
  includeLookups: boolean,
): void {
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push('pub fn swar_lower_u64(w: u64) -> u64 {')
  lines.push('    let high = w & SWAR_HIGH_BITS')
  lines.push('    let ascii = w & ~high')
  lines.push('    let ge_a = (ascii + SWAR_LOWER_GE_A) & SWAR_HIGH_BITS')
  lines.push('    let gt_z = (ascii + SWAR_LOWER_GT_Z) & SWAR_HIGH_BITS')
  lines.push('    let is_upper = ge_a & ~gt_z & ~high')
  lines.push('    w | (is_upper >> 2u64)')
  lines.push('}')
  const appendBloodPackBody = (fnName: string, returnExpr: string) => {
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(`pub fn ${fnName}(data: [u8], start: u64, end: u64) -> u64 {`)
    lines.push('    let n = end - start')
    lines.push('    if n == 0u64 || n > 8u64 {')
    lines.push('        return 0u64')
    lines.push('    }')
    lines.push('    let w: u64 = 0u64')
    lines.push('    if start + 8u64 <= data.len() {')
    lines.push('        let mask = (~0u64) >> ((8u64 - n) * 8u64)')
    lines.push('        w = std.bytes.load_u64_le(data, start) & mask')
    lines.push('    } else {')
    lines.push('        let i: u64 = 0u64')
    lines.push('        while i < n {')
    lines.push('            w = w | (data[start + i].to_u64() << (i * 8u64))')
    lines.push('            i = i + 1u64')
    lines.push('        }')
    lines.push('    }')
    lines.push(
      '    let pad = if n < 8u64 { (~0u64) << (n * 8u64) } else { 0u64 }',
    )
    lines.push('    let filled = w | pad')
    lines.push(
      '    if ((filled - SWAR_LOW_BITS) & ~filled & SWAR_HIGH_BITS) != 0u64 {',
    )
    lines.push('        return 0u64')
    lines.push('    }')
    lines.push(`    ${returnExpr}`)
    lines.push('}')
  }
  if (includeLookups) {
    appendBloodPackBody('pack_u64', 'w')
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(
      'pub fn pack_lower_u64(data: [u8], start: u64, end: u64) -> u64 {',
    )
    lines.push('    swar_lower_u64(pack_u64(data, start, end))')
    lines.push('}')
  } else {
    appendBloodPackBody('pack_lower_u64', 'swar_lower_u64(w)')
  }
  appendBloodPackedTagPredicate(
    lines,
    'is_void_packed',
    c.stream.VOID_HTML_TAGS,
    'PTAG_',
  )
  if (!includeLookups) {
    appendBloodPackedTagPredicate(
      lines,
      'is_rawtext_core_packed',
      c.stream.RAWTEXT_CORE_TAGS,
      'PTAG_',
    )
    appendBloodPackedTagPredicate(
      lines,
      'is_rawtext_stream_packed',
      [...c.stream.RAWTEXT_CORE_TAGS, ...c.stream.RAWTEXT_LEGACY_TAGS],
      'PTAG_',
    )
    appendBloodPackedTagPredicate(
      lines,
      'is_non_rendered_packed',
      c.stream.NON_RENDERED_TAGS,
      'PTAG_',
    )
    appendBloodPackedTagPredicate(
      lines,
      'is_ai_interactive_tag_packed',
      c.stream.AI_INTERACTIVE_TAGS,
      'PTAG_',
    )
    appendBloodPackedTagPredicate(
      lines,
      'is_ai_landmark_tag_packed',
      c.stream.AI_LANDMARK_TAGS,
      'PTAG_',
    )
    const aiTags = [
      ...c.stream.AI_INTERACTIVE_TAGS,
      ...c.stream.AI_LANDMARK_TAGS,
    ]
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push('pub fn ai_tag_name_packed(p: u64) -> str {')
    for (const tag of aiTags) {
      lines.push(
        `    if p == PTAG_${tag.toUpperCase()} { return ${JSON.stringify(tag)} }`,
      )
    }
    lines.push('    ""')
    lines.push('}')
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push('pub fn is_ai_interactive_role(role: str) -> bool {')
    const roleParts = c.stream.AI_INTERACTIVE_ROLES.map(
      r => `str_eq(role, ${JSON.stringify(r)})`,
    )
    for (let i = 0; i < roleParts.length; i += 3) {
      const chunk = roleParts.slice(i, i + 3).join(' || ')
      lines.push(i === 0 ? `    ${chunk}` : `        || ${chunk}`)
    }
    lines.push('}')
    appendBloodPackedTagPredicate(
      lines,
      'is_implicit_closeable_packed',
      c.stream.IMPLICIT_CLOSEABLE_TAGS,
      'PTAG_',
    )
    appendBloodPackedTagPredicate(
      lines,
      'is_implicit_close_p_packed',
      c.stream.IMPLICIT_CLOSE_P_PACKED_TAGS,
      'PTAG_',
    )
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(
      'pub fn should_implicitly_close_packed(open_packed: u64, new_packed: u64) -> bool {',
    )
    lines.push('    if open_packed == PTAG_P {')
    lines.push('        return is_implicit_close_p_packed(new_packed)')
    lines.push('    }')
    lines.push('    if open_packed == PTAG_LI {')
    lines.push('        return new_packed == PTAG_LI')
    lines.push('    }')
    lines.push('    if open_packed == PTAG_DT || open_packed == PTAG_DD {')
    lines.push('        return new_packed == PTAG_DT || new_packed == PTAG_DD')
    lines.push('    }')
    lines.push('    if open_packed == PTAG_OPTION {')
    lines.push(
      '        return new_packed == PTAG_OPTION || new_packed == PTAG_OPTGROUP',
    )
    lines.push('    }')
    lines.push('    if open_packed == PTAG_OPTGROUP {')
    lines.push('        return new_packed == PTAG_OPTGROUP')
    lines.push('    }')
    lines.push('    if open_packed == PTAG_TR {')
    lines.push(
      '        return new_packed == PTAG_TR || new_packed == PTAG_THEAD',
    )
    lines.push(
      '            || new_packed == PTAG_TBODY || new_packed == PTAG_TFOOT',
    )
    lines.push('    }')
    lines.push('    if open_packed == PTAG_TD || open_packed == PTAG_TH {')
    lines.push(
      '        return new_packed == PTAG_TD || new_packed == PTAG_TH || new_packed == PTAG_TR',
    )
    lines.push(
      '            || new_packed == PTAG_THEAD || new_packed == PTAG_TBODY || new_packed == PTAG_TFOOT',
    )
    lines.push('    }')
    lines.push(
      '    if open_packed == PTAG_THEAD || open_packed == PTAG_TBODY || open_packed == PTAG_TFOOT {',
    )
    lines.push(
      '        return new_packed == PTAG_THEAD || new_packed == PTAG_TBODY || new_packed == PTAG_TFOOT',
    )
    lines.push('    }')
    lines.push('    false')
    lines.push('}')
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(
      'pub fn eq_ascii_ci_lit(data: [u8], start: u64, end: u64, lit: str) -> bool {',
    )
    lines.push('    let lb: [u8] = lit')
    lines.push('    let n = end - start')
    lines.push('    if n != lb.len() {')
    lines.push('        return false')
    lines.push('    }')
    lines.push('    let i: u64 = 0u64')
    lines.push('    while i < n {')
    lines.push('        let b = data[start + i]')
    lines.push(
      '        let lo = if b >= 65u8 && b <= 90u8 { b + 32u8 } else { b }',
    )
    lines.push('        if lo != lb[i] {')
    lines.push('            return false')
    lines.push('        }')
    lines.push('        i = i + 1u64')
    lines.push('    }')
    lines.push('    true')
    lines.push('}')
    const implicitLongChecks = c.stream.IMPLICIT_CLOSE_P_LONG_TAGS.map(
      t => `eq_ascii_ci_lit(data, start, end, ${JSON.stringify(t)})`,
    ).join(' || ')
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(
      'pub fn should_implicitly_close(open_packed: u64, new_packed: u64, data: [u8], start: u64, end: u64) -> bool {',
    )
    lines.push('    if new_packed != 0u64 {')
    lines.push(
      '        return should_implicitly_close_packed(open_packed, new_packed)',
    )
    lines.push('    }')
    lines.push(`    open_packed == PTAG_P && (${implicitLongChecks})`)
    lines.push('}')
    const rawLongChecks = c.stream.RAWTEXT_LONG_TAGS.map(
      t => `eq_ascii_ci_lit(data, start, end, ${JSON.stringify(t)})`,
    ).join(' || ')
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(
      'pub fn is_rawtext_long(data: [u8], start: u64, end: u64) -> bool {',
    )
    lines.push(`    ${rawLongChecks}`)
    lines.push('}')
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(
      'pub fn is_rawtext_packed(packed: u64, data: [u8], start: u64, end: u64) -> bool {',
    )
    lines.push('    if packed != 0u64 {')
    lines.push('        return is_rawtext_stream_packed(packed)')
    lines.push('    }')
    lines.push('    is_rawtext_long(data, start, end)')
    lines.push('}')
    appendBloodPackedTagPredicate(
      lines,
      'is_foreign_root_packed',
      c.stream.FOREIGN_ROOT_TAGS,
      'PTAG_',
    )
    appendBloodPackedTagPredicate(
      lines,
      'is_foreign_breakout_packed',
      c.stream.FOREIGN_BREAKOUT_PACKED_TAGS,
      'PTAG_',
    )
    const breakoutLongChecks = c.stream.FOREIGN_BREAKOUT_LONG_TAGS.map(
      t => `eq_ascii_ci_lit(data, start, end, ${JSON.stringify(t)})`,
    ).join(' || ')
    lines.push('')
    lines.push('@inline(always)')
    lines.push('@overflow(wrap)')
    lines.push(
      'pub fn next_foreign_state(parent_in_foreign: bool, packed: u64, data: [u8], start: u64, end: u64) -> bool {',
    )
    lines.push('    if is_foreign_root_packed(packed) {')
    lines.push('        return true')
    lines.push('    }')
    lines.push(
      '    if parent_in_foreign && (is_foreign_breakout_packed(packed) || (packed == 0u64 && (' +
        breakoutLongChecks +
        '))) {',
    )
    lines.push('        return false')
    lines.push('    }')
    lines.push('    parent_in_foreign')
    lines.push('}')
    return
  }
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push('pub fn is_void_tid(tid: u32) -> bool {')
  const tidParts = c.stream.VOID_HTML_TAGS.map(
    t => `tid == TID_${t.toUpperCase()}`,
  )
  for (let i = 0; i < tidParts.length; i += 4) {
    const chunk = tidParts.slice(i, i + 4).join(' || ')
    lines.push(i === 0 ? `    ${chunk}` : `        || ${chunk}`)
  }
  lines.push('}')
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push('pub fn lookup_preinterned_tag_packed(p: u64) -> u32 {')
  for (const tag of c.dom.PREINTERNED_TAGS.slice(2)) {
    const upper = tag.toUpperCase()
    lines.push(`    if p == PTAG_${upper} { return TID_${upper} }`)
  }
  lines.push('    NO_NODE')
  lines.push('}')
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push('pub fn lookup_preinterned_attr_packed(p: u64) -> u32 {')
  for (const attr of c.dom.PREINTERNED_ATTRS) {
    lines.push(
      `    if p == ${packedAttrConstName(attr)} { return ${preinternedAttrConstName(attr)} }`,
    )
  }
  lines.push('    NO_NODE')
  lines.push('}')
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push('pub fn fnv1a_32_str(input: str, ascii_lower: bool) -> u32 {')
  lines.push('    let bytes: [u8] = input')
  lines.push('    let hash: u32 = FNV1A_32_OFFSET')
  lines.push('    for b0 in bytes {')
  lines.push(
    '        let b = if ascii_lower && b0 >= 65u8 && b0 <= 90u8 { b0 + 32u8 } else { b0 }',
  )
  lines.push('        hash = (hash ^ b.to_u32()) * FNV1A_32_PRIME')
  lines.push('    }')
  lines.push('    hash')
  lines.push('}')
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push('pub fn class_bloom_bits_const(class: str) -> u64 {')
  lines.push('    let h = fnv1a_32_str(class, false)')
  lines.push(
    '    (1u64 << (h & 63u32).to_u64()) | (1u64 << ((h >> 6u32) & 63u32).to_u64())',
  )
  lines.push('}')
  lines.push('')
  lines.push('@inline(always)')
  lines.push('@overflow(wrap)')
  lines.push('pub fn attr_bloom_bits_const(name: str) -> u64 {')
  lines.push('    let h = fnv1a_32_str(name, true)')
  lines.push(
    '    (1u64 << (h & 63u32).to_u64()) | (1u64 << ((h >> 6u32) & 63u32).to_u64())',
  )
  lines.push('}')
}

export function renderBlood(
  c: EngineConstantsManifest,
  target: 'has' | 'stream',
  specs: readonly ConstSpec[],
): string {
  const lines: string[] = [
    `namespace ${target}`,
    '',
    '// Generated from .config/engine-constants.json by scripts/engine/constants.mts.',
    '// Do not edit by hand — update .config/engine-constants.json and run scripts/engine/constants.mts --write.',
  ]

  let prevGroup = ''
  for (const spec of specs) {
    if (spec.group !== prevGroup) {
      lines.push('')
      prevGroup = spec.group
    }
    const ty = BLOOD_TYPES[spec.kind]
    const val = formatBloodValue(spec.kind, spec.value(c))
    lines.push(`pub const ${spec.name}: ${ty} = ${val}`)
  }

  if (target === 'has') {
    lines.push(
      `pub const TAG_U16_ESCAPE_U32: u32 = ${c.soaSimd.TAG_U16_ESCAPE.toLowerCase()}u32`,
    )
    appendBloodPreinternedDom(lines, c)
    appendBloodPackedHtmlTags(lines, c, false)
    appendBloodHasArrays(lines, c)
    appendBloodSwarAndLookups(lines, c, true)
  } else {
    appendBloodAsciiLuts(lines)
    appendBloodPackedHtmlTags(lines, c, true)
    appendBloodSwarAndLookups(lines, c, false)
  }

  lines.push('')
  return lines.join('\n')
}
