import type { SelectorSetFlatResult, SelectorSetResult } from './index.mts'

export function buildSelectorSetFlatResult(
  res: SelectorSetResult,
): SelectorSetFlatResult {
  const { matches } = res
  const matchCount = matches.length
  const offsets = new Uint32Array(matchCount)
  const counts = new Uint32Array(matchCount)
  let total = 0
  for (let i = 0; i < matchCount; i++) {
    offsets[i] = total
    const count = matches[i]!.length
    counts[i] = count
    total += count
  }
  const elements = Array.from<Element>({ length: total })
  let cursor = 0
  for (let i = 0; i < matchCount; i++) {
    const group = matches[i]!
    for (let j = 0, gLen = group.length; j < gLen; j++) {
      elements[cursor++] = group[j]!
    }
  }
  return {
    elements,
    offsets,
    counts,
    matchedRuleCount: res.matchedRuleCount,
    elementsScanned: res.elementsScanned,
    bloomPruned: res.bloomPruned,
  }
}
