import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { EngineConstantsManifest } from './specs.mts'
import {
  POLICY_WEIGHT_PATTERNS,
  checkTsRouteBounds,
  checkTsRouteWeights,
  extractLinearWeights,
} from './ts-route-parity.mts'

export {
  checkTsRouteBounds,
  checkTsRouteWeights,
  checkTsThreshold,
  compareWeights,
  extractLinearWeights,
} from './ts-route-parity.mts'

export function parseRangePair(
  src: string,
  name: string,
): [number, number] | null {
  const m = new RegExp(`InRange\\(${name},\\s*([0-9.]+),\\s*([0-9.]+)\\)`).exec(
    src,
  )
  return m ? [Number(m[1]), Number(m[2])] : null
}

export function parseUnitWeights(
  body: string,
  re: RegExp,
  expectedTerms: number,
): number[] | null {
  const expr = re.exec(body)?.[1]
  return expr ? extractLinearWeights(expr, expectedTerms) : null
}

export function parsePolicyBounds(src: string) {
  const anchors = parseRangePair(src, 'anchors')
  const witnesses = parseRangePair(src, 'witnesses')
  const attrs = parseRangePair(src, 'attributes')
  const ratio = parseRangePair(src, 'ratio')
  const routeMul =
    /witnesses\s*>\s*anchors\s*\*\s*(\d+)[\s\S]*?witnesses\s*>\s*anchors\s*\*\s*(\d+)/.exec(
      src,
    )
  if (!anchors || !witnesses || !attrs || !ratio || !routeMul) {
    return null
  }
  return {
    HAS_POLICY_MIN_ANCHORS: anchors[0],
    HAS_POLICY_MAX_ANCHORS: anchors[1],
    HAS_POLICY_MIN_WITNESSES: witnesses[0],
    HAS_POLICY_MAX_WITNESSES: witnesses[1],
    HAS_POLICY_MAX_ATTRS: attrs[1],
    HAS_POLICY_MIN_WITNESS_MUL: Number(routeMul[1]),
    HAS_POLICY_DENSE_WITNESS_MUL: Number(routeMul[2]),
    HAS_POLICY_MIN_RATIO: ratio[0],
    HAS_POLICY_MAX_RATIO: ratio[1],
  }
}

export function parsePolicyWeights(chromiumBody: string, jsdomBody: string) {
  const h0 = parseUnitWeights(
    chromiumBody,
    ...POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H0,
  )
  const h1 = parseUnitWeights(
    chromiumBody,
    ...POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H1,
  )
  const h2 = parseUnitWeights(
    chromiumBody,
    ...POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H2,
  )
  const h3 = parseUnitWeights(
    chromiumBody,
    ...POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H3,
  )
  const out = parseUnitWeights(
    chromiumBody,
    ...POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_OUT,
  )
  const jsdomW = parseUnitWeights(
    jsdomBody,
    ...POLICY_WEIGHT_PATTERNS.HAS_POLICY_JSDOM_W,
  )
  if (!h0 || !h1 || !h2 || !h3 || !out || !jsdomW) {
    return null
  }
  return {
    HAS_POLICY_CHROMIUM_H0: h0,
    HAS_POLICY_CHROMIUM_H1: h1,
    HAS_POLICY_CHROMIUM_H2: h2,
    HAS_POLICY_CHROMIUM_H3: h3,
    HAS_POLICY_CHROMIUM_OUT: out,
    HAS_POLICY_JSDOM_W: jsdomW,
  }
}

export function extractHasPolicyFromTsSource(
  src: string,
): EngineConstantsManifest['hasPolicy'] | null {
  const modelId = /hasRouteDecisionModelId\s*=\s*['"]([a-z0-9-]+)['"]/.exec(
    src,
  )?.[1]
  const chromiumBody = /export function chromiumPolicy\b[\s\S]*?^}/m.exec(
    src,
  )?.[0]
  const jsdomBody = /export function jsdomPolicy\b[\s\S]*?^}/m.exec(src)?.[0]
  if (!modelId || !chromiumBody || !jsdomBody) {
    return null
  }
  const bounds = parsePolicyBounds(src)
  const weights = parsePolicyWeights(chromiumBody, jsdomBody)
  const cThresh = /value\s*>\s*([0-9.eE+-]+)/.exec(chromiumBody)?.[1]
  const jThresh = /value\s*>\s*([0-9.eE+-]+)/.exec(jsdomBody)?.[1]
  if (!bounds || !weights || !cThresh || !jThresh) {
    return null
  }
  return {
    HOST_MODEL_ID: modelId,
    ...bounds,
    HAS_POLICY_CHROMIUM_THRESHOLD: Number(cThresh),
    HAS_POLICY_JSDOM_THRESHOLD: Number(jThresh),
    ...weights,
  }
}

export interface TsParityRule {
  rel: string
  required?: readonly string[]
  forbidden?: ReadonlyArray<readonly [RegExp, string]>
}

const TS_PARITY_RULES: readonly TsParityRule[] = [
  {
    rel: 'src/core/cache/soa/bloom.mts',
    required: [
      './hash-constants.generated.mts',
      'FNV1A_32_OFFSET',
      'FNV1A_32_PRIME',
      'BLOOM_H2_SEED',
      'BLOOM_H2_PRIME',
      'BLOOM_H1_SHIFT',
      'BLOOM_H2_SHIFT',
    ],
  },
  {
    rel: 'src/core/cache/soa/bitset/bitset.mts',
    required: ['SWAR_LOW_BITS_32'],
    forbidden: [
      [
        /0x01010101\b/i,
        'hardcoded 0x01010101 should use SWAR_LOW_BITS_32 from ../hash-constants.generated.mts',
      ],
    ],
  },
  {
    rel: 'src/core/inspect/simhash.mts',
    required: ['../cache/soa/hash-constants.generated.mts'],
    forbidden: [
      [
        /0x01010101\b/i,
        'hardcoded 0x01010101 should reuse popcount32 from ../cache/soa/bitset/bitset.mts',
      ],
    ],
  },
  {
    rel: 'src/core/cache/weighted.mts',
    required: ['./soa/hash-constants.generated.mts'],
  },
  {
    rel: 'src/core/inspect/text.mts',
    required: [
      './ai-constants.generated.mts',
      'AI_LABEL_ATTR_NAMES',
      'INTERACTIVE_TAG_NAMES',
      'LANDMARK_TAG_NAMES',
      'INTERACTIVE_ROLE_NAMES',
    ],
  },
  {
    rel: 'src/core/inspect/distill/cold.mts',
    required: ['VOLATILE_ID_RE'],
    forbidden: [
      [
        /^const\s+VOLATILE_ID_RE\s*=/m,
        'local VOLATILE_ID_RE should import from ai-constants.generated.mts',
      ],
    ],
  },
  {
    rel: 'src/core/inspect/distill/composed-distill.mts',
    required: ['VOLATILE_ID_RE'],
    forbidden: [
      [
        /^const\s+VOLATILE_ID_RE\s*=/m,
        'local VOLATILE_ID_RE should import from ai-constants.generated.mts',
      ],
    ],
  },
  {
    rel: 'src/core/inspect/single-selector.mts',
    required: ['VOLATILE_ID_RE', 'AI_TEST_ATTR_NAMES'],
    forbidden: [
      [
        /^const\s+VOLATILE_ID_RE\s*=/m,
        'local VOLATILE_ID_RE should import from ai-constants.generated.mts',
      ],
    ],
  },
  {
    rel: 'src/core/inspect/distill/dirty.mts',
    required: ['AI_TEST_ATTR_NAMES'],
  },
  {
    rel: 'src/core/unicode/dom.mts',
    required: ['./constants.generated.mts', 'NODE_TYPE_DOCUMENT_FRAGMENT'],
  },
  {
    rel: 'src/core/select/soa/native-scan.mts',
    required: [
      'NATIVE_SOA_SCAN_MIN_LEN',
      'NATIVE_SOA_FIRST_CHUNK',
      'NATIVE_SOA_MAX_SCRATCH',
    ],
  },
  {
    rel: 'src/core/select/soa/has-eval.mts',
    required: ['NATIVE_SOA_MAX_SCRATCH'],
  },
  {
    rel: 'src/core/cache/soa/form.mts',
    required: ['FORM_READWRITE_INPUT_TYPES', 'FORM_NON_REQUIRED_INPUT_TYPES'],
  },
  {
    rel: 'src/core/compile/pseudo/input/state.mts',
    required: ['FORM_READWRITE_INPUT_TYPES'],
  },
  {
    rel: 'src/core/predicate/element.mts',
    required: ['FORM_NON_REQUIRED_INPUT_TYPES', 'NODE_TYPE_DOCUMENT'],
  },
  {
    rel: 'src/adapter/wasm/worker-twin.mts',
    required: [
      'SHARED_SOA_COLUMN_COUNT',
      'SHARED_SOA_COL_TAG_ID',
      'SHARED_SOA_COL_RESULTS',
    ],
  },
]

export function checkTsParityRule(root: string, rule: TsParityRule): string[] {
  const abs = path.join(root, rule.rel)
  if (!existsSync(abs)) {
    return []
  }
  const src = readFileSync(abs, 'utf8')
  const mismatches: string[] = []
  for (const sym of rule.required ?? []) {
    if (!src.includes(sym)) {
      mismatches.push(`${rule.rel} (expected generated ${sym} reference)`)
    }
  }
  for (const [re, msg] of rule.forbidden ?? []) {
    if (re.test(src)) {
      mismatches.push(`${rule.rel} (${msg})`)
    }
  }
  return mismatches
}

export function checkTypeScriptParity(
  root: string,
  c: EngineConstantsManifest,
): string[] {
  const mismatches: string[] = []
  for (const rule of TS_PARITY_RULES) {
    mismatches.push(...checkTsParityRule(root, rule))
  }
  const routeRel = 'src/core/select/has/route-decision.generated.mts'
  const routeAbs = path.join(root, routeRel)
  if (existsSync(routeAbs)) {
    const src = readFileSync(routeAbs, 'utf8')
    if (!src.includes(c.hasPolicy.HOST_MODEL_ID)) {
      mismatches.push(
        `${routeRel} (missing HOST_MODEL_ID=${c.hasPolicy.HOST_MODEL_ID})`,
      )
    }
    mismatches.push(...checkTsRouteBounds(src, routeRel, c))
    mismatches.push(...checkTsRouteWeights(src, routeRel, c))
  }
  return mismatches
}
