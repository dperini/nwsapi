import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { EngineSite } from './rules.mts'

export const DEFAULT_DRY_BUDGET_REL = 'data/dry/budget.json'

export interface DryFloorBudget {
  readonly schemaVersion: 1
  readonly sites?: readonly EngineSite[]
  readonly maxExcusedSymbols: number
  readonly maxExcusedHits?: number
  readonly maxExcusedDirectives: number
  readonly maxExcusedLines: number
  readonly maxUnexcusedDuplicates?: number
  readonly maxUnexcusedHits?: number
}

export interface DryBudgetCheck {
  readonly budgetPath: string
  readonly budget: DryFloorBudget
  readonly violations: string[]
  readonly canRatchet: boolean
  readonly coversAllBudgetSites: boolean
}

export interface DryBudgetCounts {
  readonly sitesScanned: readonly EngineSite[]
  readonly activeExcuses: number
  readonly excusedHits: number
  readonly excusedLines: number
  readonly unexcusedHits: number
}

export function isValidDryFloorBudget(b: DryFloorBudget): boolean {
  return (
    b.schemaVersion === 1 &&
    typeof b.maxExcusedSymbols === 'number' &&
    typeof b.maxExcusedDirectives === 'number' &&
    typeof b.maxExcusedLines === 'number'
  )
}

export function collectDryFloorViolations(
  budget: DryFloorBudget,
  counts: DryBudgetCounts,
): { violations: string[]; dropped: boolean } {
  const effectiveMaxHits = budget.maxExcusedHits ?? budget.maxExcusedSymbols
  const effectiveMaxUnexcused =
    budget.maxUnexcusedHits ?? budget.maxUnexcusedDuplicates
  const checks: ReadonlyArray<readonly [string, number, number | undefined]> = [
    [
      'Excused DRY directives',
      counts.activeExcuses,
      budget.maxExcusedDirectives,
    ],
    ['Excused DRY hits', counts.excusedHits, effectiveMaxHits],
    ['Excused DRY lines', counts.excusedLines, budget.maxExcusedLines],
    ['Unexcused DRY hits', counts.unexcusedHits, effectiveMaxUnexcused],
  ]
  const violations: string[] = []
  let dropped = false
  for (const [label, actual, limit] of checks) {
    if (typeof limit !== 'number') {
      continue
    }
    if (actual > limit) {
      violations.push(`${label} (${actual}) exceed budget (${limit})`)
    } else if (actual < limit) {
      dropped = true
    }
  }
  return { violations, dropped }
}

export function evaluateEngineDryBudget(
  rootDir: string,
  counts: DryBudgetCounts,
  budgetRel = DEFAULT_DRY_BUDGET_REL,
): DryBudgetCheck | undefined {
  const budgetAbs = path.resolve(rootDir, budgetRel)
  if (!existsSync(budgetAbs)) {
    return undefined
  }
  let budget: DryFloorBudget
  try {
    budget = JSON.parse(readFileSync(budgetAbs, 'utf8')) as DryFloorBudget
  } catch (err) {
    return {
      budgetPath: budgetRel,
      budget: {
        schemaVersion: 1,
        maxExcusedSymbols: 0,
        maxExcusedDirectives: 0,
        maxExcusedLines: 0,
      },
      violations: [`Failed to parse ${budgetRel}: ${String(err)}`],
      canRatchet: false,
      coversAllBudgetSites: false,
    }
  }
  if (!isValidDryFloorBudget(budget)) {
    return {
      budgetPath: budgetRel,
      budget,
      violations: [`Invalid DRY budget schema in ${budgetRel}`],
      canRatchet: false,
      coversAllBudgetSites: false,
    }
  }
  const scannedSet = new Set(counts.sitesScanned)
  const coversAllBudgetSites =
    !budget.sites || budget.sites.every(s => scannedSet.has(s))
  const { violations, dropped } = collectDryFloorViolations(budget, counts)
  return {
    budgetPath: budgetRel,
    budget,
    violations,
    canRatchet: violations.length === 0 && coversAllBudgetSites && dropped,
    coversAllBudgetSites,
  }
}

export function ratchetEngineDryBudget(
  rootDir: string,
  counts: DryBudgetCounts,
  hasExcuseIssues: boolean,
  budgetCheck: DryBudgetCheck | undefined,
  budgetRel = DEFAULT_DRY_BUDGET_REL,
): { ok: boolean; message: string } {
  if (
    hasExcuseIssues ||
    counts.unexcusedHits > 0 ||
    (budgetCheck && budgetCheck.violations.length > 0)
  ) {
    return {
      ok: false,
      message:
        'Cannot ratchet DRY canon budget while unexcused hits, excuse issues, or budget violations remain.',
    }
  }
  if (budgetCheck && !budgetCheck.coversAllBudgetSites) {
    return {
      ok: false,
      message: `Cannot ratchet multi-site ${budgetRel} from partial site scan (${counts.sitesScanned.join(',')}); pass all --roots first.`,
    }
  }
  const preservedSites = budgetCheck?.budget.sites
  const nextBudget: DryFloorBudget = {
    schemaVersion: 1,
    ...(preservedSites ? { sites: preservedSites } : {}),
    maxExcusedSymbols: counts.excusedHits,
    maxExcusedHits: counts.excusedHits,
    maxExcusedDirectives: counts.activeExcuses,
    maxExcusedLines: counts.excusedLines,
    maxUnexcusedDuplicates: counts.unexcusedHits,
    maxUnexcusedHits: counts.unexcusedHits,
  }
  const budgetAbs = path.resolve(rootDir, budgetRel)
  mkdirSync(path.dirname(budgetAbs), { recursive: true })
  writeFileSync(budgetAbs, `${JSON.stringify(nextBudget, null, 2)}\n`, 'utf8')
  return {
    ok: true,
    message: `Ratcheted ${budgetRel} to directives=${nextBudget.maxExcusedDirectives}, hits=${nextBudget.maxExcusedHits}, lines=${nextBudget.maxExcusedLines}, unexcused=${nextBudget.maxUnexcusedHits}.`,
  }
}
