import { HTML_NS, SVG_NS, XML_NS } from '../../unicode/constants.generated.mts'
import { languageParent } from './parent.mts'
import type { EngineState } from '../../state/types.mts'

// The range arrives as a compile-time constant of the selector, so
// its lowered parts are remembered per range instead of being split
// again for every element tested.
var createWantedRangeCache = Object.create
var wantedRanges: Record<string, string[]> = createWantedRangeCache(null)
var wantedRangeCount = 0
var WANTED_RANGE_LIMIT = 256

function wantedParts(range: string) {
  var parts = wantedRanges[range]
  if (parts !== undefined) {
    return parts
  }
  if (wantedRangeCount >= WANTED_RANGE_LIMIT) {
    wantedRanges = createWantedRangeCache(null)
    wantedRangeCount = 0
  }
  parts = range.toLowerCase().split('-')
  wantedRanges[range] = parts
  ++wantedRangeCount
  return parts
}

export function isLanguage(
  engine: EngineState,
  element: Element,
  range: string,
) {
  var current: Element | null = element,
    language: string | null = null,
    parts,
    wanted = wantedParts(range),
    i: number,
    j: number
  {
    language = findInheritedLanguage()
  }
  if (!language) {
    return range === ''
  }
  if (
    !/^[a-z]{1,8}(?:-[a-z0-9]{1,8})*$/i.test(language) ||
    !/^(?:[a-z]{1,8}|\*)(?:-(?:[a-z0-9]{1,8}|\*))*$/i.test(range)
  ) {
    return false
  }
  parts = language.toLowerCase().split('-')
  if (wanted[0] != '*' && wanted[0] != parts[0]) {
    return false
  }
  i = 1
  j = 1
  while (i < wanted.length) {
    if (wanted[i] == '*') {
      ++i
      continue
    }
    if (j >= parts.length) {
      return false
    }
    if (wanted[i] == parts[j]) {
      ++i
      ++j
      continue
    }
    if (parts[j]!.length == 1) {
      return false
    }
    ++j
  }
  return true

  function findInheritedLanguage() {
    while (current) {
      language =
        current.getAttributeNS && current.getAttributeNS(XML_NS, 'lang')
      if (
        language == null &&
        (current.namespaceURI == HTML_NS || current.namespaceURI == SVG_NS)
      ) {
        language = engine.attrOf(current, 'lang')
      }
      if (language !== null) {
        break
      }
      current = languageParent(engine, current)
    }
    return language
  }
}
