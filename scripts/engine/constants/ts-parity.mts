import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { EngineConstantsManifest } from './specs.mts'

export function extractLinearWeights(
  expr: string,
  expectedTerms: number,
): number[] | null {
  const weights: number[] = []
  const parts = expr.split(/\+\s*(?=-?\d)/)
  for (const part of parts) {
    const m = /^\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(part)
    if (m && m[1]) {
      weights.push(Number(m[1]))
    }
  }
  return weights.length === expectedTerms ? weights : null
}

export function compareWeights(
  routeRel: string,
  label: string,
  actual: readonly number[] | null,
  expected: readonly number[],
): string[] {
  if (!actual || actual.length !== expected.length) {
    return [`${routeRel} (could not parse ${label} weights)`]
  }
  const out: string[] = []
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) {
      out.push(
        `${routeRel} (${label}[${i}] TS=${String(actual[i])} !== manifest=${String(expected[i])})`,
      )
    }
  }
  return out
}

export function checkTsThreshold(
  body: string,
  routeRel: string,
  label: string,
  expected: number,
): string[] {
  const actual = /value\s*>\s*([0-9.eE+-]+)/.exec(body)?.[1]
  if (!actual || Number(actual) !== expected) {
    return [`${routeRel} (${label} TS=${String(actual)} !== ${expected})`]
  }
  return []
}

const POLICY_WEIGHT_PATTERNS = {
  HAS_POLICY_CHROMIUM_H0: [
    /var h0 = Math\.max\(\s*0,\s*([\s\S]*?\*\s*ratio)/,
    7,
  ],
  HAS_POLICY_CHROMIUM_H1: [
    /var h1 = Math\.max\(\s*0,\s*([\s\S]*?\*\s*ratio)/,
    7,
  ],
  HAS_POLICY_CHROMIUM_H2: [
    /var h2 = Math\.max\(\s*0,\s*([\s\S]*?\*\s*ratio)/,
    7,
  ],
  HAS_POLICY_CHROMIUM_H3: [
    /var h3 = Math\.max\(\s*0,\s*([\s\S]*?\*\s*ratio)/,
    7,
  ],
  HAS_POLICY_CHROMIUM_OUT: [/var value =\s*([\s\S]*?\*\s*h3)/, 5],
  HAS_POLICY_JSDOM_W: [/var h0 =\s*([\s\S]*?)\n\s*var value\b/, 7],
} as const

export function checkTsRouteWeights(
  src: string,
  routeRel: string,
  c: EngineConstantsManifest,
): string[] {
  const mismatches: string[] = []
  const hp = c.hasPolicy

  const chromiumBody = /export function chromiumPolicy\b[\s\S]*?^}/m.exec(
    src,
  )?.[0]
  const jsdomBody = /export function jsdomPolicy\b[\s\S]*?^}/m.exec(src)?.[0]
  if (!chromiumBody || !jsdomBody) {
    return [`${routeRel} (missing chromiumPolicy or jsdomPolicy function)`]
  }

  const unitSpecs: Array<
    [string, string, readonly [RegExp, number], readonly number[]]
  > = [
    [
      'HAS_POLICY_CHROMIUM_H0',
      chromiumBody,
      POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H0,
      hp.HAS_POLICY_CHROMIUM_H0,
    ],
    [
      'HAS_POLICY_CHROMIUM_H1',
      chromiumBody,
      POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H1,
      hp.HAS_POLICY_CHROMIUM_H1,
    ],
    [
      'HAS_POLICY_CHROMIUM_H2',
      chromiumBody,
      POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H2,
      hp.HAS_POLICY_CHROMIUM_H2,
    ],
    [
      'HAS_POLICY_CHROMIUM_H3',
      chromiumBody,
      POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_H3,
      hp.HAS_POLICY_CHROMIUM_H3,
    ],
    [
      'HAS_POLICY_CHROMIUM_OUT',
      chromiumBody,
      POLICY_WEIGHT_PATTERNS.HAS_POLICY_CHROMIUM_OUT,
      hp.HAS_POLICY_CHROMIUM_OUT,
    ],
    [
      'HAS_POLICY_JSDOM_W',
      jsdomBody,
      POLICY_WEIGHT_PATTERNS.HAS_POLICY_JSDOM_W,
      hp.HAS_POLICY_JSDOM_W,
    ],
  ]
  for (const [label, body, [re, expectedTerms], expected] of unitSpecs) {
    mismatches.push(
      ...compareWeights(
        routeRel,
        label,
        parseUnitWeights(body, re, expectedTerms),
        expected,
      ),
    )
  }

  mismatches.push(
    ...checkTsThreshold(
      chromiumBody,
      routeRel,
      'HAS_POLICY_CHROMIUM_THRESHOLD',
      hp.HAS_POLICY_CHROMIUM_THRESHOLD,
    ),
    ...checkTsThreshold(
      jsdomBody,
      routeRel,
      'HAS_POLICY_JSDOM_THRESHOLD',
      hp.HAS_POLICY_JSDOM_THRESHOLD,
    ),
  )

  return mismatches
}

export function checkTsRouteBounds(
  src: string,
  routeRel: string,
  c: EngineConstantsManifest,
): string[] {
  const mismatches: string[] = []
  const hp = c.hasPolicy
  const rangeChecks: Array<[string, RegExp, number, number]> = [
    [
      'anchors',
      /InRange\(anchors,\s*([0-9.]+),\s*([0-9.]+)\)/,
      hp.HAS_POLICY_MIN_ANCHORS,
      hp.HAS_POLICY_MAX_ANCHORS,
    ],
    [
      'witnesses',
      /InRange\(witnesses,\s*([0-9.]+),\s*([0-9.]+)\)/,
      hp.HAS_POLICY_MIN_WITNESSES,
      hp.HAS_POLICY_MAX_WITNESSES,
    ],
    [
      'attributes',
      /InRange\(attributes,\s*([0-9.]+),\s*([0-9.]+)\)/,
      0,
      hp.HAS_POLICY_MAX_ATTRS,
    ],
    [
      'ratio',
      /InRange\(ratio,\s*([0-9.]+),\s*([0-9.]+)\)/,
      hp.HAS_POLICY_MIN_RATIO,
      hp.HAS_POLICY_MAX_RATIO,
    ],
  ]
  for (const [label, re, minVal, maxVal] of rangeChecks) {
    const m = re.exec(src)
    if (!m || Number(m[1]) !== minVal || Number(m[2]) !== maxVal) {
      mismatches.push(
        `${routeRel} (${label} range mismatch, expected ${minVal}..=${maxVal})`,
      )
    }
  }
  const routeMul =
    /witnesses\s*>\s*anchors\s*\*\s*(\d+)[\s\S]*?witnesses\s*>\s*anchors\s*\*\s*(\d+)/.exec(
      src,
    )
  if (
    !routeMul ||
    Number(routeMul[1]) !== hp.HAS_POLICY_MIN_WITNESS_MUL ||
    Number(routeMul[2]) !== hp.HAS_POLICY_DENSE_WITNESS_MUL
  ) {
    mismatches.push(
      `${routeRel} (witness multiplier mismatch, expected ${hp.HAS_POLICY_MIN_WITNESS_MUL}/${hp.HAS_POLICY_DENSE_WITNESS_MUL})`,
    )
  }
  return mismatches
}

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

export function checkTypeScriptParity(
  root: string,
  c: EngineConstantsManifest,
): string[] {
  const mismatches: string[] = []

  const bloomRel = 'src/core/cache/soa/bloom.mts'
  const bloomAbs = path.join(root, bloomRel)
  if (existsSync(bloomAbs)) {
    const src = readFileSync(bloomAbs, 'utf8')
    if (!src.includes('./hash-constants.generated.mts')) {
      mismatches.push(
        `${bloomRel} (must import hash constants from ./hash-constants.generated.mts)`,
      )
    }
    for (const sym of [
      'FNV1A_32_OFFSET',
      'FNV1A_32_PRIME',
      'BLOOM_H2_SEED',
      'BLOOM_H2_PRIME',
      'BLOOM_H1_SHIFT',
      'BLOOM_H2_SHIFT',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${bloomRel} (missing generated symbol ${sym})`)
      }
    }
  }

  const bitsetRel = 'src/core/cache/soa/bitset/bitset.mts'
  const bitsetAbs = path.join(root, bitsetRel)
  if (existsSync(bitsetAbs)) {
    const src = readFileSync(bitsetAbs, 'utf8')
    if (/0x01010101\b/i.test(src)) {
      mismatches.push(
        `${bitsetRel} (hardcoded 0x01010101 should use SWAR_LOW_BITS_32 from ../hash-constants.generated.mts)`,
      )
    }
    if (!src.includes('SWAR_LOW_BITS_32')) {
      mismatches.push(
        `${bitsetRel} (expected generated SWAR_LOW_BITS_32 reference)`,
      )
    }
  }

  const simhashRel = 'src/core/inspect/simhash.mts'
  const simhashAbs = path.join(root, simhashRel)
  if (existsSync(simhashAbs)) {
    const src = readFileSync(simhashAbs, 'utf8')
    if (!src.includes('../cache/soa/hash-constants.generated.mts')) {
      mismatches.push(
        `${simhashRel} (must import hash constants from ../cache/soa/hash-constants.generated.mts)`,
      )
    }
    if (/0x01010101\b/i.test(src)) {
      mismatches.push(
        `${simhashRel} (hardcoded 0x01010101 should reuse popcount32 from ../cache/soa/bitset/bitset.mts)`,
      )
    }
  }

  const weightedRel = 'src/core/cache/weighted.mts'
  const weightedAbs = path.join(root, weightedRel)
  if (existsSync(weightedAbs)) {
    const src = readFileSync(weightedAbs, 'utf8')
    if (!src.includes('./soa/hash-constants.generated.mts')) {
      mismatches.push(
        `${weightedRel} (must import hash constants from ./soa/hash-constants.generated.mts)`,
      )
    }
  }

  const textRel = 'src/core/inspect/text.mts'
  const textAbs = path.join(root, textRel)
  if (existsSync(textAbs)) {
    const src = readFileSync(textAbs, 'utf8')
    if (!src.includes('./ai-constants.generated.mts')) {
      mismatches.push(
        `${textRel} (must import AI tag/role constants from ./ai-constants.generated.mts)`,
      )
    }
    for (const sym of [
      'AI_LABEL_ATTR_NAMES',
      'INTERACTIVE_TAG_NAMES',
      'LANDMARK_TAG_NAMES',
      'INTERACTIVE_ROLE_NAMES',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${textRel} (missing generated symbol ${sym})`)
      }
    }
  }

  for (const volRel of [
    'src/core/inspect/distill/cold.mts',
    'src/core/inspect/distill/composed-distill.mts',
    'src/core/inspect/single-selector.mts',
  ]) {
    const volAbs = path.join(root, volRel)
    if (existsSync(volAbs)) {
      const src = readFileSync(volAbs, 'utf8')
      if (!src.includes('VOLATILE_ID_RE')) {
        mismatches.push(`${volRel} (expected generated VOLATILE_ID_RE import)`)
      }
      if (/^const\s+VOLATILE_ID_RE\s*=/m.test(src)) {
        mismatches.push(
          `${volRel} (local VOLATILE_ID_RE should import from ai-constants.generated.mts)`,
        )
      }
    }
  }

  for (const testAttrRel of [
    'src/core/inspect/single-selector.mts',
    'src/core/inspect/distill/dirty.mts',
  ]) {
    const testAttrAbs = path.join(root, testAttrRel)
    if (existsSync(testAttrAbs)) {
      const src = readFileSync(testAttrAbs, 'utf8')
      if (!src.includes('AI_TEST_ATTR_NAMES')) {
        mismatches.push(
          `${testAttrRel} (expected generated AI_TEST_ATTR_NAMES import)`,
        )
      }
    }
  }

  const domUtilRel = 'src/core/unicode/dom.mts'
  const domUtilAbs = path.join(root, domUtilRel)
  if (existsSync(domUtilAbs)) {
    const src = readFileSync(domUtilAbs, 'utf8')
    if (!src.includes('./constants.generated.mts')) {
      mismatches.push(
        `${domUtilRel} (expected HTML_NS from ./constants.generated.mts)`,
      )
    }
  }

  const nativeScanRel = 'src/core/select/soa/native-scan.mts'
  const nativeScanAbs = path.join(root, nativeScanRel)
  if (existsSync(nativeScanAbs)) {
    const src = readFileSync(nativeScanAbs, 'utf8')
    for (const sym of [
      'NATIVE_SOA_SCAN_MIN_LEN',
      'NATIVE_SOA_FIRST_CHUNK',
      'NATIVE_SOA_MAX_SCRATCH',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${nativeScanRel} (expected generated ${sym} import)`)
      }
    }
  }

  const hasEvalRel = 'src/core/select/soa/has-eval.mts'
  const hasEvalAbs = path.join(root, hasEvalRel)
  if (existsSync(hasEvalAbs)) {
    const src = readFileSync(hasEvalAbs, 'utf8')
    if (!src.includes('NATIVE_SOA_MAX_SCRATCH')) {
      mismatches.push(
        `${hasEvalRel} (expected generated NATIVE_SOA_MAX_SCRATCH import)`,
      )
    }
  }

  const formRel = 'src/core/cache/soa/form.mts'
  const formAbs = path.join(root, formRel)
  if (existsSync(formAbs)) {
    const src = readFileSync(formAbs, 'utf8')
    for (const sym of [
      'FORM_READWRITE_INPUT_TYPES',
      'FORM_NON_REQUIRED_INPUT_TYPES',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${formRel} (expected generated ${sym} import)`)
      }
    }
  }

  const inputStateRel = 'src/core/compile/pseudo/input/state.mts'
  const inputStateAbs = path.join(root, inputStateRel)
  if (existsSync(inputStateAbs)) {
    const src = readFileSync(inputStateAbs, 'utf8')
    if (!src.includes('FORM_READWRITE_INPUT_TYPES')) {
      mismatches.push(
        `${inputStateRel} (expected generated FORM_READWRITE_INPUT_TYPES import)`,
      )
    }
  }

  const predElemRel = 'src/core/predicate/element.mts'
  const predElemAbs = path.join(root, predElemRel)
  if (existsSync(predElemAbs)) {
    const src = readFileSync(predElemAbs, 'utf8')
    for (const sym of ['FORM_NON_REQUIRED_INPUT_TYPES', 'NODE_TYPE_DOCUMENT']) {
      if (!src.includes(sym)) {
        mismatches.push(`${predElemRel} (expected generated ${sym} import)`)
      }
    }
  }

  const unicodeDomRel = 'src/core/unicode/dom.mts'
  const unicodeDomAbs = path.join(root, unicodeDomRel)
  if (existsSync(unicodeDomAbs)) {
    const src = readFileSync(unicodeDomAbs, 'utf8')
    if (!src.includes('NODE_TYPE_DOCUMENT_FRAGMENT')) {
      mismatches.push(
        `${unicodeDomRel} (expected generated NODE_TYPE_DOCUMENT_FRAGMENT import)`,
      )
    }
  }

  const workerTwinRel = 'src/adapter/wasm/worker-twin.mts'
  const workerTwinAbs = path.join(root, workerTwinRel)
  if (existsSync(workerTwinAbs)) {
    const src = readFileSync(workerTwinAbs, 'utf8')
    for (const sym of [
      'SHARED_SOA_COLUMN_COUNT',
      'SHARED_SOA_COL_TAG_ID',
      'SHARED_SOA_COL_RESULTS',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${workerTwinRel} (expected generated ${sym} import)`)
      }
    }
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
