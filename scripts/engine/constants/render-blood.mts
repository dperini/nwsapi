import { BLOOD_TYPES, formatBloodFloat, formatBloodValue } from './format.mts'
import { HAS_POLICY_WEIGHT_SPECS } from './specs.mts'
import type { ConstSpec, EngineConstantsManifest } from './specs.mts'
import {
  packAsciiLowerLe64,
  packedAttrConstName,
  preinternedAttrConstName,
  preinternedTagConstName,
} from './pack.mts'

import { appendBloodSwarAndLookups } from './blood-tables.mts'
export { appendBloodSwarAndLookups } from './blood-tables.mts'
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
