import type { EngineConstantsManifest } from './specs.mts'
import { parseUnitWeights } from './ts-parity.mts'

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

export const POLICY_WEIGHT_PATTERNS = {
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
