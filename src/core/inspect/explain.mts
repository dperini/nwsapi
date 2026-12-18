import {
  ancestorBloomMayMatch,
  ensureAncestorBlooms,
} from '../cache/soa/bloom.mts'
import {
  getClassBucket,
  getIdBucket,
  getTagBucket,
} from '../cache/soa/buckets.mts'
import { getOrBuildSoaSnapshot } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import { selectReadonlyQuery } from '../select/batch.mts'
import { analyzeSelectorBranch } from '../set/compile.mts'
import { computeSpecificity, splitTopLevelCommas } from '../set/specificity.mts'
import type { Specificity } from '../set/specificity.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { repairSelector } from './repair.mts'
import type { RepairSuggestion } from './repair.mts'

export interface ExplainStage {
  stage: string
  label: string
  inputCount: number
  outputCount: number
  prunedPct: number
}

export interface SelectorExplanation {
  selector: string
  valid: boolean
  error: string | null
  specificity: Specificity
  branches: number
  strategy:
    | 'id-bucket'
    | 'class-bucket'
    | 'tag-bucket'
    | 'universal-scan'
    | 'multi-branch'
    | 'invalid'
  combinators: string[]
  totalElements: number
  matchCount: number
  durationMs: number
  stages: ExplainStage[]
  warnings: string[]
  hints: string[]
  repairs: RepairSuggestion[]
}

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

function pctPruned(input: number, output: number): number {
  if (input <= 0) {
    return 0
  }
  const pct = ((input - output) / input) * 100
  return Math.round(pct * 10) / 10
}

function lookupRightmostBucket(
  snap: SoaSnapshot,
  kind: 'id' | 'class' | 'tag' | 'universal',
  key: string,
): Int32Array | null {
  if (kind === 'id') {
    const id = snap.idIds.get(key)
    return id !== undefined
      ? (getIdBucket(snap, id) ?? new Int32Array(0))
      : new Int32Array(0)
  }
  if (kind === 'class') {
    const cid = snap.classIds.get(key)
    return cid !== undefined
      ? (getClassBucket(snap, cid) ?? new Int32Array(0))
      : new Int32Array(0)
  }
  if (kind === 'tag') {
    const tid = snap.tagIds.get(key)
    return tid !== undefined
      ? (getTagBucket(snap, tid) ?? new Int32Array(0))
      : new Int32Array(0)
  }
  return null
}

function collectWarningsAndHints(
  selector: string,
  combinators: string[],
  strategy: SelectorExplanation['strategy'],
  totalElements: number,
  bucketSize: number,
): { warnings: string[]; hints: string[] } {
  const warnings: string[] = []
  const hints: string[] = []
  if (strategy === 'universal-scan' && totalElements > 50) {
    warnings[warnings.length] =
      'Rightmost compound has no tag, class, or ID key — requires full DOM scan.'
    hints[hints.length] =
      'Add a specific class, ID, or tag to the rightmost compound so the posting-list index can prune candidates.'
  }
  let siblingCount = 0
  let descendantCount = 0
  for (let i = 0, len = combinators.length; i < len; i++) {
    if (combinators[i] === '~') {
      siblingCount++
    } else if (combinators[i] === ' ') {
      descendantCount++
    }
  }
  if (siblingCount > 0) {
    warnings[warnings.length] =
      'Uses general sibling combinator (`~`), which scans preceding siblings.'
    hints[hints.length] =
      'Prefer direct class/attribute hooks or `+` adjacent sibling when matching immediate peers.'
  }
  if (descendantCount >= 3) {
    warnings[warnings.length] =
      `Deep descendant chain (${descendantCount} descendant combinators) increases ancestor traversal.`
    hints[hints.length] =
      'Replace broad descendant spaces with `>` child combinators or a scoped class on the target.'
  }
  if (
    totalElements > 100 &&
    bucketSize > totalElements * 0.5 &&
    strategy === 'tag-bucket'
  ) {
    hints[hints.length] =
      `Rightmost tag bucket covers ${bucketSize}/${totalElements} elements; adding a class qualifier narrows candidates.`
  }
  if (selector.includes(':has(')) {
    hints[hints.length] =
      'Contains `:has()` — NWSAPI routes this through its trained bulk `:has()` planner when matching many nodes.'
  }
  return { warnings, hints }
}

function strategyFor(
  branchCount: number,
  bucketKind: 'id' | 'class' | 'tag' | 'universal',
): SelectorExplanation['strategy'] {
  if (branchCount > 1) {
    return 'multi-branch'
  }
  switch (bucketKind) {
    case 'id':
      return 'id-bucket'
    case 'class':
      return 'class-bucket'
    case 'tag':
      return 'tag-bucket'
    default:
      return 'universal-scan'
  }
}

function buildInvalidExplanation(
  selector: string,
  err: unknown,
  totalElements: number,
  durationMs: number,
): SelectorExplanation {
  return {
    selector,
    valid: false,
    error: err instanceof Error ? err.message : String(err),
    specificity: [0, 0, 0],
    branches: 0,
    strategy: 'invalid',
    combinators: [],
    totalElements,
    matchCount: 0,
    durationMs,
    stages: [],
    warnings: ['Selector failed CSS syntax validation.'],
    hints: [
      'Fix syntax errors (unclosed brackets, invalid combinator, or unknown pseudo-class).',
    ],
    repairs: [],
  }
}

function appendBucketStages(
  stages: ExplainStage[],
  snap: SoaSnapshot,
  primary: ReturnType<typeof analyzeSelectorBranch>,
  totalElements: number,
  matchCount: number,
): number {
  const bucket = lookupRightmostBucket(
    snap,
    primary.bucketKind,
    primary.bucketKey,
  )
  const bucketCount = bucket ? bucket.length : totalElements
  const keyPrefix =
    primary.bucketKind === 'id'
      ? '#'
      : primary.bucketKind === 'class'
        ? '.'
        : ''
  stages[stages.length] = {
    stage: 'posting-list',
    label: `Posting list (${primary.bucketKind} \`${keyPrefix}${primary.bucketKey}\`)`,
    inputCount: totalElements,
    outputCount: bucketCount,
    prunedPct: pctPruned(totalElements, bucketCount),
  }
  if (
    bucket &&
    (primary.ancestorBloomLo !== 0 || primary.ancestorBloomHi !== 0)
  ) {
    ensureAncestorBlooms(snap)
    let bloomSurvivors = 0
    for (let i = 0, len = bucket.length; i < len; i++) {
      if (
        ancestorBloomMayMatch(
          snap.ancestorBloomLo,
          snap.ancestorBloomHi,
          bucket[i]!,
          primary.ancestorBloomLo,
          primary.ancestorBloomHi,
        )
      ) {
        bloomSurvivors++
      }
    }
    stages[stages.length] = {
      stage: 'ancestor-bloom',
      label: '64-bit Ancestor Bloom filter',
      inputCount: bucketCount,
      outputCount: bloomSurvivors,
      prunedPct: pctPruned(bucketCount, bloomSurvivors),
    }
    stages[stages.length] = {
      stage: 'final-match',
      label: 'Combinator & predicate verification',
      inputCount: bloomSurvivors,
      outputCount: matchCount,
      prunedPct: pctPruned(bloomSurvivors, matchCount),
    }
    return bucketCount
  }
  stages[stages.length] = {
    stage: 'final-match',
    label: 'Predicate & combinator verification',
    inputCount: bucketCount,
    outputCount: matchCount,
    prunedPct: pctPruned(bucketCount, matchCount),
  }
  return bucketCount
}

function buildExplainStages(
  snap: SoaSnapshot | undefined,
  branches: string[],
  primary: ReturnType<typeof analyzeSelectorBranch>,
  totalElements: number,
  matchCount: number,
): { stages: ExplainStage[]; bucketCount: number } {
  const stages: ExplainStage[] = []
  if (!snap) {
    return { stages, bucketCount: totalElements }
  }
  stages[stages.length] = {
    stage: 'dom',
    label: 'Total DOM elements (SoA)',
    inputCount: totalElements,
    outputCount: totalElements,
    prunedPct: 0,
  }
  if (branches.length === 1 && primary.bucketKind !== 'universal') {
    const bucketCount = appendBucketStages(
      stages,
      snap,
      primary,
      totalElements,
      matchCount,
    )
    return { stages, bucketCount }
  }
  stages[stages.length] = {
    stage: 'final-match',
    label:
      branches.length > 1
        ? `Multi-branch evaluation (${branches.length} branches)`
        : 'Full scan predicate verification',
    inputCount: totalElements,
    outputCount: matchCount,
    prunedPct: pctPruned(totalElements, matchCount),
  }
  return { stages, bucketCount: totalElements }
}

/**
 * SQL `EXPLAIN ANALYZE` for CSS selectors: inspects strategy, specificity,
 * stage-by-stage candidate pruning funnel, timing, warnings, optimization
 * hints, and fuzzy repair suggestions when zero elements match.
 */
export function explainSelector(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): SelectorExplanation {
  const scope: EngineContext = context || engine.doc
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
  const totalElements = snap ? snap.liveCount : 0

  let matchCount = 0
  const t0 = nowMs()
  const prevVerbosity = engine.Config.VERBOSITY
  try {
    engine.Config.VERBOSITY = true
    matchCount = selectReadonlyQuery(engine, selector, scope).length
  } catch (err) {
    engine.Config.VERBOSITY = prevVerbosity
    const durationMs = Math.round((nowMs() - t0) * 1000) / 1000
    return buildInvalidExplanation(selector, err, totalElements, durationMs)
  }
  engine.Config.VERBOSITY = prevVerbosity
  const durationMs = Math.round((nowMs() - t0) * 1000) / 1000
  const branches = splitTopLevelCommas(selector)
  const specificity = computeSpecificity(selector)
  const primary = analyzeSelectorBranch(branches[0] || selector)
  const strategy = strategyFor(branches.length, primary.bucketKind)

  const { stages, bucketCount } = buildExplainStages(
    snap,
    branches,
    primary,
    totalElements,
    matchCount,
  )

  const { warnings, hints } = collectWarningsAndHints(
    selector,
    primary.combinators,
    strategy,
    totalElements,
    bucketCount,
  )
  const repairs =
    matchCount === 0 ? repairSelector(engine, selector, scope) : []

  return {
    selector,
    valid: true,
    error: null,
    specificity,
    branches: branches.length,
    strategy,
    combinators: primary.combinators,
    totalElements,
    matchCount,
    durationMs,
    stages,
    warnings,
    hints,
    repairs,
  }
}
