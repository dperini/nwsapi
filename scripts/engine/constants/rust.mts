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
import { appendRustSwarAndLookups } from './swar.mts'
import { HAS_POLICY_WEIGHT_SPECS } from './specs.mts'
import type { EngineConstantsManifest } from './specs.mts'
import { filterSpecs } from './sync.mts'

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
    const singleLine = `    ${list.map(item => JSON.stringify(item)).join(', ')},`
    if (singleLine.length <= 100) {
      lines.push(singleLine)
    } else {
      for (const item of list) {
        lines.push(`    ${JSON.stringify(item)},`)
      }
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
  const inlineLine = `    matches!(p, ${tags.map(t => `PTAG_${t.toUpperCase()}`).join(' | ')})`
  if (inlineLine.length <= 75) {
    lines.push(inlineLine)
  } else {
    lines.push('    matches!(')
    lines.push('        p,')
    const singleLine = `        ${tags.map(t => `PTAG_${t.toUpperCase()}`).join(' | ')}`
    if (singleLine.length <= 100) {
      lines.push(singleLine)
    } else {
      for (let i = 0; i < tags.length; i += 1) {
        const prefix = i === 0 ? '        ' : '            | '
        lines.push(`${prefix}PTAG_${tags[i]!.toUpperCase()}`)
      }
    }
    lines.push('    )')
  }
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
