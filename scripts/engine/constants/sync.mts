import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../../lib/paths.mts'
import { renderBlood } from './render-blood.mts'
import { renderRust } from './rust.mts'
import { CONST_SPECS } from './specs.mts'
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
export {
  appendRustAsciiLuts,
  appendRustHasArrays,
  appendRustPackedHtmlTags,
  appendRustPackedTagPredicate,
  appendRustPreinternedDom,
  appendRustSimdWeights,
  renderRust,
} from './rust.mts'
export { appendRustSwarAndLookups } from './swar.mts'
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
    `export const VOLATILE_ID_RE =\n  /${c.stream.VOLATILE_ID_RE_SOURCE}/i`,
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
