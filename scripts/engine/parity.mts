import { loadEngineConstants } from './constants.mts'

const ENGINE_CONSTANTS = loadEngineConstants()

export const PRESET_SELECTORS: readonly string[] =
  ENGINE_CONSTANTS.parity.PRESET_SELECTORS.map(entry => entry.selector)

export type PresetSelector = string

export const EXPECTED_PARITY: Record<string, number> = Object.fromEntries(
  ENGINE_CONSTANTS.parity.PRESET_SELECTORS.map(entry => [
    entry.selector,
    entry.expectedMatches,
  ]),
)

export const EXPECTED_SELECTOR_SET_TOTAL =
  ENGINE_CONSTANTS.parity.EXPECTED_SELECTOR_SET_TOTAL
export const EXPECTED_SIMD_PREFILTER_4096 =
  ENGINE_CONSTANTS.parity.EXPECTED_SIMD_PREFILTER_4096
export const EXPECTED_DISTILL_ELEMENTS =
  ENGINE_CONSTANTS.parity.EXPECTED_DISTILL_ELEMENTS

export interface EngineWasmArtifact {
  name: string
  path: string
  rawBytes: number
  shakenBytes: number
  brotliBytes: number
  verifyShake: 'passed' | 'skipped' | 'failed'
}

export interface EngineBenchmarkReport {
  engine: 'ts' | 'rust' | 'blood' | 'rattle'
  commit: string
  stateless: {
    simdCompactU8Ns: number
    simdU32Ns: number
    scalar8xNs: number
    parseMs: number
    distillMs: number
  }
  cold: {
    selectorSetUs: number
    selectFirstNs: Record<PresetSelector, number>
    selectAllNs: Record<PresetSelector, number>
  }
  warm: {
    selectorSetUs: number
    selectFirstNs: Record<PresetSelector, number>
    selectAllNs: Record<PresetSelector, number>
  } | null
  wasm: EngineWasmArtifact[] | null
  coverage: {
    linesPct: number
    functionsPct: number
    summary: string
  }
}

export function assertExactParity(
  counts: Partial<Record<PresetSelector, number>>,
  selectorSetTotal?: number,
  simdMatches?: number,
): void {
  for (const sel of PRESET_SELECTORS) {
    const actual = counts[sel]
    const expected = EXPECTED_PARITY[sel]
    if (actual !== undefined && actual !== expected) {
      throw new Error(
        `Parity mismatch for "${sel}": expected ${expected}, got ${actual}`,
      )
    }
  }
  if (
    selectorSetTotal !== undefined &&
    selectorSetTotal !== EXPECTED_SELECTOR_SET_TOTAL
  ) {
    throw new Error(
      `SelectorSet parity mismatch: expected ${EXPECTED_SELECTOR_SET_TOTAL}, got ${selectorSetTotal}`,
    )
  }
  if (
    simdMatches !== undefined &&
    simdMatches !== EXPECTED_SIMD_PREFILTER_4096
  ) {
    throw new Error(
      `SIMD prefilter parity mismatch: expected ${EXPECTED_SIMD_PREFILTER_4096}, got ${simdMatches}`,
    )
  }
}
