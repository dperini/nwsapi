import { routePlannerPolicy } from '../select/has/policy.mts'
import { attributeValueNS, hasAttributeNS } from '../dom/attribute.mts'
import {
  attrNamesOf,
  classOf,
  connectedOf,
  firstOf,
  idOf,
  tagOf,
  useLegacy,
} from '../dom/readers.mts'
import { byClass, hasClass } from '../lookup/class.mts'
import {
  asciiLower,
  byTag,
  byTags,
  hasForeignTypes,
  matchesTag,
} from '../lookup/tag.mts'
import { collectionCopy } from '../collection/copy.mts'
import { collectionSnapshot } from '../collection/snapshot/get.mts'
import { codePointToUTF16 } from '../unicode/code-point.mts'
import { concatCall, concatList } from '../collection/append.mts'
import { createCache } from '../cache/plan.mts'
import { createWeakMap } from '../cache/weak-map.mts'
import { documentOrder, mergeResults, unique } from '../collection/order.mts'
import { isInstanceOf, toNodeList } from '../collection/node-list.mts'
import { switchContext } from '../dom/context.mts'
import type { EngineState, Primordials } from '../state/types.mts'
import { byId, byIdRaw } from '../lookup/id.mts'
import { byTagNS } from '../lookup/namespace.mts'
import {
  escapeIdentifier,
  stringFromCodePoint,
  unescapeIdentifier,
} from '../parser/identifier.mts'
import { matchLogical, matchNth } from '../parser/logical.mts'
import { normalizeCombinators } from '../parser/combinator.mts'
import { splitList } from '../parser/list.mts'

const SHARED_REX = {
  HasEscapes: /\\/,
  HexNumbers: /^[0-9a-fA-F]/,
  EscOrQuote: /^\\|[\x22\x27]/,
  RegExpChar: /(?!\\)[\\^$.,*+?()[\]{}|\/]/g,
  TrimSpaces: /^[\x20\t\r\n\f]+|[\x20\t\r\n\f]+$/g,
  SplitGroup: /(\([^)]*\)|\[[^[]*\]|\\.|[^,])+/g,
  CommaGroup: /(\s*,\s*)(?![^\x5b]*\x5d)(?![^\x28]*\x29)/g,
  FixEscapes: /\\([0-9a-fA-F]{1,6}[\x20\t\r\n\f]?|.)|([\x22\x27])/g,
  CombineWSP:
    /\\[0-9a-fA-F]{1,6}(?:\r\n|[\t\n\r\f\x20])?|[\n\r\f\x20]+(?=(?:[^']*['][^']*['])*[^']*$)(?=(?:[^"]*["][^"]*["])*[^"]*$)/g,
  TabCharWSP:
    /(\x20?\t+\x20?)(?=(?:[^']*['][^']*['])*[^']*$)(?=(?:[^"]*["][^"]*["])*[^"]*$)/g,
  LogicalPfx: /^:(is|where|matches|not|has)\x28/i,
}

const SHARED_STD = {
  apimethods: /^(?:\w+|\*)\|/,
}

const SHARED_PATTERNS: Record<string, RegExp> = {
  treestruct: /^:(nth(?:-last)?(?:-child|-of-type))\(/i,
  structural:
    /^:(?:(scope|root|empty|(?:(?:first|last|only)(?:-child|\-of\-type)))(?![-\w]))(.*)/i,
  linguistic: /^:(?:(dir)(?:\x28\s?([-\w]{2,})\s?(?:\x29|$)))(.*)/i,
  useraction:
    /^:(?:(hover|active|focus\-within|focus\-visible|focus)(?![-\w]))(.*)/i,
  inputstate:
    /^:(?:(enabled|disabled|read\-only|read\-write|placeholder\-shown|default|autofill|-webkit\-autofill)(?![-\w]))(.*)/i,
  inputvalue:
    /^:(?:(checked|indeterminate|required|optional|valid|invalid|in\-range|out\-of\-range)(?![-\w]))(.*)/i,
  rsrc_state:
    /^:(?:(playing|paused|seeking|buffering|stalled|muted|volume\-locked)(?![-\w]))(.*)/i,
  disp_state:
    /^:(?:(open|closed|modal|fullscreen|picture\-in\-picture|popover\-open|popover)(?![-\w]))(.*)/i,
  time_state: /^:(?:(current|past|future)(?![-\w]))(.*)/i,
  locationpc: /^:(?:(any\-link|link|visited|target|defined)(?![-\w]))(.*)/i,
  logicalsel:
    /^:(?:(is|where|matches|not|has)(?:\x28\s?([^()]*|.*)\s?(?:\x29|$)))(.*)/i,
  pseudo_sng: /^:(?:(after|before|first\-letter|first\-line)(?![-\w]))(.*)/i,
  children: /^[\x20\t\r\n\f]?\>[\x20\t\r\n\f]?(.*)/,
  adjacent: /^[\x20\t\r\n\f]?\+[\x20\t\r\n\f]?(.*)/,
  relative: /^[\x20\t\r\n\f]?\~[\x20\t\r\n\f]?(.*)/,
  ancestor: /^[\x20\t\r\n\f]+(.*)/,
  universal: /^(\*)(.*)/,
  namespace: /^(\*|[\w-]+)?\|(.*)/,
}

const SHARED_RE_LINK_NAME = /^(?:a|area)$/i
const SHARED_RE_NTH_ELEM = /(:nth(?:-last)?-child)/i
const SHARED_RE_NTH_TYPE = /(:nth(?:-last)?-of-type)/i
const SHARED_ATTR_STD_OPS: Record<string, number> = {
  '=': 1,
  '^=': 1,
  '$=': 1,
  '|=': 1,
  '*=': 1,
  '~=': 1,
}
const SHARED_HTML_TABLE: Record<string, number> = {
  accept: 1,
  'accept-charset': 1,
  align: 1,
  alink: 1,
  axis: 1,
  bgcolor: 1,
  charset: 1,
  checked: 1,
  clear: 1,
  codetype: 1,
  color: 1,
  compact: 1,
  declare: 1,
  defer: 1,
  dir: 1,
  direction: 1,
  disabled: 1,
  enctype: 1,
  face: 1,
  frame: 1,
  hreflang: 1,
  'http-equiv': 1,
  lang: 1,
  language: 1,
  link: 1,
  media: 1,
  method: 1,
  multiple: 1,
  nohref: 1,
  noresize: 1,
  noshade: 1,
  nowrap: 1,
  readonly: 1,
  rel: 1,
  rev: 1,
  rules: 1,
  scope: 1,
  scrolling: 1,
  selected: 1,
  shape: 1,
  target: 1,
  text: 1,
  type: 1,
  valign: 1,
  valuetype: 1,
  vlink: 1,
}
const SHARED_METHOD = {
  '#': 'getElementById',
  '*': 'getElementsByTagName',
  '|': 'getElementsByTagNameNS',
  '.': 'getElementsByClassName',
} as const
const DEFAULT_ATTR_OF = (e: Element, name: string) => e.getAttribute(name)
const DEFAULT_HAS_ATTR_OF = (e: Element, name: string) => e.hasAttribute(name)
const DEFAULT_UP_OF = (e: Element) => e.parentElement
const DEFAULT_NEXT_OF = (e: Element) => e.nextElementSibling
const DEFAULT_PREV_OF = (e: Element) => e.previousElementSibling
const DEFAULT_READ_DIRECT = {
  tag: (v: string) => v + '.localName',
  id: (v: string) => v + '.id',
  cls: (v: string) => 's.classOf(' + v + ')',
  up: (v: string) => v + '.parentElement',
  next: (v: string) => v + '.nextElementSibling',
  prev: (v: string) => v + '.previousElementSibling',
  attr: (v: string, name: string) => v + '.getAttribute("' + name + '")',
  has: (v: string, name: string) => v + '.hasAttribute("' + name + '")',
}
const DEFAULT_READ_GUARDED = {
  tag: DEFAULT_READ_DIRECT.tag,
  id: DEFAULT_READ_DIRECT.id,
  cls: DEFAULT_READ_DIRECT.cls,
  up: DEFAULT_READ_DIRECT.up,
  next: DEFAULT_READ_DIRECT.next,
  prev: DEFAULT_READ_DIRECT.prev,
  attr: (v: string, name: string) =>
    v + '.getAttribute&&' + v + '.getAttribute("' + name + '")',
  has: (v: string, name: string) =>
    v + '.hasAttribute&&' + v + '.hasAttribute("' + name + '")',
}

export function initializeRuntime(engine: EngineState) {
  engine.version = 'nwsapi-3.0.0-prerelease'
  engine.primordials = (
    engine.Factory as typeof engine.Factory & { _primordials: Primordials }
  )['_primordials']
  engine.hostReaders = engine.global.hostReaders
  engine.doc = engine.global.document
  engine.root = engine.doc.documentElement
  engine.ELEMENT_PROTO =
    engine.global.Element && engine.global.Element.prototype
  engine.sliceCall = engine.primordials.ArrayPrototypeSlice
  engine.CFG = {
    // extensions
    operators: '[~*^$|]=|=',
    combinators: '[\\x20\\t>+~](?=[^>+~])',
  }
  engine.REX = SHARED_REX
  engine.STD = SHARED_STD
  engine.Patterns = engine.primordials.ObjectCreate(
    SHARED_PATTERNS,
  ) as EngineState['Patterns']
  engine.reLinkName = SHARED_RE_LINK_NAME
  engine.qsNotArgs = 'Not enough arguments'
  engine.qsInvalid = ' is not a valid selector'
  engine.reNthElem = SHARED_RE_NTH_ELEM
  engine.reNthType = SHARED_RE_NTH_TYPE
  engine.Config = {
    CACHE_LIMIT: 4096,
    CACHE_BYTES: 4 * 1024 * 1024,
    IDS_DUPES: true,
    FORGIVING: true,
    LEGACY: false,
    ROUTE_PLANNER: true,
    NODE_LIST: false,
    LOGERRORS: true,
    USR_EVENT: true,
    VERBOSITY: true,
  }
  engine.bulkHasPlanner = routePlannerPolicy('chromium')
  engine.createWeakMap = createWeakMap.bind(
    null,
    engine,
  ) as EngineState['createWeakMap']
  engine.ATTR_STD_OPS = SHARED_ATTR_STD_OPS
  engine.HTML_TABLE = SHARED_HTML_TABLE
  engine.Combinators = {}
  engine.Selectors = {}
  engine.hasExtensions = false
  engine.Operators = {
    '=': { p1: '^', p2: '$', p3: 'true' },
    '^=': { p1: '^', p2: '', p3: 'true' },
    '$=': { p1: '', p2: '$', p3: 'true' },
    '*=': { p1: '', p2: '', p3: 'true' },
    '|=': { p1: '^', p2: '(-|$)', p3: 'true' },
    '~=': {
      p1: '(^|[\\t\\n\\f\\r ])',
      p2: '([\\t\\n\\f\\r ]|$)',
      p3: 'true',
    },
  }
  engine.concatCall = concatCall.bind(null, engine) as EngineState['concatCall']
  engine.concatList = concatList.bind(null, engine) as EngineState['concatList']
  engine.createCache = createCache.bind(
    null,
    engine,
  ) as EngineState['createCache']
  engine.toNodeList = toNodeList.bind(null, engine) as EngineState['toNodeList']
  engine.isInstanceOf = isInstanceOf.bind(
    null,
    engine,
  ) as EngineState['isInstanceOf']
  engine.documentOrder = documentOrder.bind(
    null,
    engine,
  ) as EngineState['documentOrder']
  engine.mergeResults = mergeResults.bind(
    null,
    engine,
  ) as EngineState['mergeResults']
  engine.hasDupes = false
  engine.unique = unique.bind(null, engine) as EngineState['unique']
  engine.switchContext = switchContext.bind(
    null,
    engine,
  ) as EngineState['switchContext']
  engine.codePointToUTF16 = codePointToUTF16.bind(
    null,
    engine,
  ) as EngineState['codePointToUTF16']
  engine.stringFromCodePoint = stringFromCodePoint.bind(
    null,
    engine,
  ) as EngineState['stringFromCodePoint']
  engine.escapeIdentifier = escapeIdentifier.bind(
    null,
    engine,
  ) as EngineState['escapeIdentifier']
  engine.unescapeIdentifier = unescapeIdentifier.bind(
    null,
    engine,
  ) as EngineState['unescapeIdentifier']
  engine.splitList = splitList.bind(null, engine) as EngineState['splitList']
  engine.matchLogical = matchLogical.bind(
    null,
    engine,
  ) as EngineState['matchLogical']
  engine.matchNth = matchNth.bind(null, engine) as EngineState['matchNth']
  engine.normalizeCombinators = normalizeCombinators.bind(
    null,
    engine,
  ) as EngineState['normalizeCombinators']
  engine.method = SHARED_METHOD
  engine.fetch = {
    '#': (n, c) => engine.byId(n, c),
    '*': (n, c) => engine.byTag(n, c),
    '|': (n, c) => engine.byTagNS(c, n),
    '.': (n: string, c) => (/[\t\n\f\r ]/.test(n) ? [] : engine.byClass(n, c)),
    '?': (n, c) => engine.byTags(n, c),
  }
  engine.byIdRaw = byIdRaw.bind(null, engine) as EngineState['byIdRaw']
  engine.byId = byId.bind(null, engine) as EngineState['byId']
  engine.byTagNS = byTagNS.bind(null, engine) as EngineState['byTagNS']
  engine.typeRoutes = engine.createCache<{
    broad: boolean
    remaining: number
  }>()
  engine.byTags = byTags.bind(null, engine) as EngineState['byTags']
  engine.collectionRoots = null
  engine.collectionStates = null
  engine.collectionSnapshot = collectionSnapshot.bind(
    null,
    engine,
  ) as EngineState['collectionSnapshot']
  engine.collectionCopy = collectionCopy.bind(
    null,
    engine,
  ) as EngineState['collectionCopy']
  engine.asciiLower = asciiLower.bind(null, engine) as EngineState['asciiLower']
  engine.matchesTag = matchesTag.bind(null, engine) as EngineState['matchesTag']
  engine.hasClass = hasClass.bind(null, engine) as EngineState['hasClass']
  engine.foreignTypeRoots = null
  engine.hasForeignTypes = hasForeignTypes.bind(
    null,
    engine,
  ) as EngineState['hasForeignTypes']
  engine.byTag = byTag.bind(null, engine) as EngineState['byTag']
  engine.byClass = byClass.bind(null, engine) as EngineState['byClass']
  engine.attributeValueNS = attributeValueNS.bind(
    null,
    engine,
  ) as EngineState['attributeValueNS']
  engine.hasAttributeNS = hasAttributeNS.bind(
    null,
    engine,
  ) as EngineState['hasAttributeNS']
  engine.includes = engine.primordials.StringPrototypeIncludes!
  engine.attrOf =
    (engine.hostReaders && engine.hostReaders.attrOf) || DEFAULT_ATTR_OF
  engine.hasAttrOf =
    (engine.hostReaders && engine.hostReaders.hasAttrOf) || DEFAULT_HAS_ATTR_OF
  engine.tagOf = tagOf.bind(null, engine) as EngineState['tagOf']
  engine.idOf = idOf.bind(null, engine) as EngineState['idOf']
  engine.upOf = (engine.hostReaders && engine.hostReaders.upOf) || DEFAULT_UP_OF
  engine.nextOf =
    (engine.hostReaders && engine.hostReaders.nextOf) || DEFAULT_NEXT_OF
  engine._prevOf =
    (engine.hostReaders && engine.hostReaders.prevOf) || DEFAULT_PREV_OF
  engine.firstOf = firstOf.bind(null, engine) as EngineState['firstOf']
  engine.attrNamesOf = attrNamesOf.bind(
    null,
    engine,
  ) as EngineState['attrNamesOf']
  engine.connectedOf = connectedOf.bind(
    null,
    engine,
  ) as EngineState['connectedOf']
  engine.modernReaders = {
    includes: engine.includes,
    attrOf: engine.attrOf,
    hasAttrOf: engine.hasAttrOf,
    tagOf: engine.tagOf,
    idOf: engine.idOf,
    legacyClassOf: function (e) {
      return engine.classOf(e) || ''
    },
    upOf: engine.upOf,
    nextOf: engine.nextOf,
    prevOf: engine._prevOf,
    firstOf: engine.firstOf,
    attrNamesOf: engine.attrNamesOf,
    connectedOf: engine.connectedOf,
  }
  engine.useLegacy = useLegacy.bind(null, engine) as EngineState['useLegacy']
  engine.classOf = classOf.bind(null, engine) as EngineState['classOf']
  if (!engine.hostReaders) {
    engine.readDirect = DEFAULT_READ_DIRECT
    engine.readGuarded = DEFAULT_READ_GUARDED
  } else {
    engine.readDirect = {
      tag: DEFAULT_READ_DIRECT.tag,
      id: DEFAULT_READ_DIRECT.id,
      cls: DEFAULT_READ_DIRECT.cls,
      up: function (v: string) {
        return engine.hostReaders && engine.hostReaders.upOf
          ? 's.upOf(' + v + ')'
          : v + '.parentElement'
      },
      next: function (v: string) {
        return engine.hostReaders && engine.hostReaders.nextOf
          ? 's.nextOf(' + v + ')'
          : v + '.nextElementSibling'
      },
      prev: function (v: string) {
        return engine.hostReaders && engine.hostReaders.prevOf
          ? 's.prevOf(' + v + ')'
          : v + '.previousElementSibling'
      },
      attr: function (v: string, name: string) {
        return engine.hostReaders && engine.hostReaders.attrOf
          ? 's.attrOf(' + v + ',"' + name + '")'
          : v + '.getAttribute("' + name + '")'
      },
      has: function (v: string, name: string) {
        return engine.hostReaders && engine.hostReaders.hasAttrOf
          ? 's.hasAttrOf(' + v + ',"' + name + '")'
          : v + '.hasAttribute("' + name + '")'
      },
    }
    engine.readGuarded = {
      tag: engine.readDirect.tag,
      id: engine.readDirect.id,
      cls: engine.readDirect.cls,
      up: engine.readDirect.up,
      next: engine.readDirect.next,
      prev: engine.readDirect.prev,
      attr: function (v: string, name: string) {
        return engine.hostReaders && engine.hostReaders.attrOf
          ? engine.readDirect.attr(v, name)
          : v + '.getAttribute&&' + v + '.getAttribute("' + name + '")'
      },
      has: function (v: string, name: string) {
        return engine.hostReaders && engine.hostReaders.hasAttrOf
          ? engine.readDirect.has(v, name)
          : v + '.hasAttribute&&' + v + '.hasAttribute("' + name + '")'
      },
    }
  }
}
