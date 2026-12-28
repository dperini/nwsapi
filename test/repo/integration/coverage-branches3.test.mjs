import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const root = new URL('../../../', import.meta.url)
const source =
  process.env['NWSAPI_TEST_SOURCE'] ||
  fileURLToPath(new URL('src/nwsapi.js', root))
const factory = require(source)
const { JSDOM } = require('jsdom')

function setup(
  t,
  html = '<!doctype html><html lang="en"><body><main></main></body></html>',
  options = {},
) {
  const dom = new JSDOM(html, options)
  t.after(() => dom.window.close())
  const engine = factory(dom.window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })
  return { window: dom.window, document: dom.window.document, engine }
}

test('NODE_LIST, fragment collections, class helpers, and XML attributes', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body><div class="a b"></div></body></html>',
  )
  engine.configure({ NODE_LIST: true })

  // Fragment with empty children and nested descendants to hit both concatList paths
  const emptyFrag = document.createDocumentFragment()
  assert.equal(engine.byTag('span', emptyFrag).length, 0)
  assert.equal(engine.byClass('missing', emptyFrag).length, 0)

  const frag = document.createDocumentFragment()
  const d1 = document.createElement('div')
  d1.className = 'alpha beta'
  const nested = document.createElement('div')
  nested.className = 'alpha'
  d1.append(nested)
  const d2 = document.createElement('span')
  d2.className = 'alpha'
  frag.append(d1, d2)

  // byTag and byClass on DocumentFragment with NODE_LIST: true
  const tagNodes = engine.byTag('div', frag)
  assert.equal(tagNodes.length, 2)
  assert.equal(tagNodes.item(0), d1)
  const clsNodes = engine.byClass('alpha', frag)
  assert.equal(clsNodes.length, 3)
  assert.equal(engine.byClass('   ', frag).length, 0)

  // select with NODE_LIST: true
  const selNodes = engine.select('div', document)
  assert.equal(selNodes.length, 1)
  engine.configure({ NODE_LIST: false })

  // hasClassValue with empty and whitespace-containing names (directly and via escaped class)
  const holder = document.createElement('div')
  holder.setAttribute('data-list', 'one two')
  holder.className = 'foo'
  document.body.append(holder)
  assert.equal(engine.select('[data-list~=""]', document).length, 0)
  assert.equal(engine.select('[data-list~="one two"]', document).length, 0)
  assert.equal(engine.select('.a\\ b', document).length, 0)
  assert.equal(engine.Snapshot.hasClassValue('one two', ''), false)
  assert.equal(engine.Snapshot.hasClassValue('\tfoo\t', 'foo'), true)
  assert.equal(engine.Snapshot.hasClassValue('\nfoo\n', 'foo'), true)
  assert.equal(engine.Snapshot.hasClassValue('\ffoo\f', 'foo'), true)
  assert.equal(engine.Snapshot.hasClassValue('\rfoo\r', 'foo'), true)

  // Non-simple attributeMatches with '=' operator and SVG vs XHTML folding === 2
  assert.equal(engine.select('div:not(:hover)[data-list="one two"]', document).length, 1)
  assert.equal(engine.select('div:not(:hover)[data-list="other"]', document).length, 0)
  assert.equal(engine.Snapshot.attributeMatches(holder, 'data-list', '??', 'one', 0), false)

  // XML document for hasAttributeNS non-HTML case sensitivity and CDATA in :empty
  const xmlDom = new JSDOM(
    '<root xmlns:x="http://example.com"><item x:Foo="1"/><empty><!-- c --></empty><cdata><![CDATA[hi]]></cdata></root>',
    { contentType: 'application/xml' },
  )
  t.after(() => xmlDom.window.close())
  const xmlEngine = factory(xmlDom.window)
  xmlEngine.configure({ VERBOSITY: false, LOGERRORS: false })
  assert.equal(xmlEngine.select('[*|Foo]', xmlDom.window.document).length, 1)
  assert.equal(xmlEngine.select('[*|foo]', xmlDom.window.document).length, 0)
  assert.equal(xmlEngine.select('empty:empty', xmlDom.window.document).length, 1)
  assert.equal(xmlEngine.select('cdata:empty', xmlDom.window.document).length, 0)

  // HTML document SVG vs XHTML folding === 2 attribute case sensitivity via attributeMatches
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  svgEl.setAttribute('type', 'TEXT')
  svg.append(svgEl)
  const inp = document.createElement('input')
  inp.setAttribute('type', 'TEXT')
  document.body.append(svg, inp)
  assert.equal(engine.select(':not(:hover)[type="text"]', document).includes(inp), true)
  assert.equal(engine.select(':not(:hover)[type="text"]', document).includes(svgEl), false)
})

test('pseudos: contenteditable, defined, optgroup, focusable, playing, native throw, nth detached', t => {
  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<div id="ce-empty" contenteditable=""></div>' +
      '<div id="ce-plain" contenteditable="plaintext-only"></div>' +
      '<div id="ce-true" contenteditable="true"><span id="ce-child"></span></div>' +
      '<div id="ce-false" contenteditable="false"></div>' +
      '<button id="empty-is" is=""></button>' +
      '<select><optgroup id="og-en"><option id="opt1">1</option></optgroup></select>' +
      '<video id="vid"><source id="src1"></video>' +
      '<iframe id="ifr"></iframe>' +
      '</body></html>',
  )
  t.after(() => dom.window.close())
  const { window } = dom
  const { document } = window

  // Make native Element.prototype.matches throw for :open to cover matchesNative catch
  const origMatches = window.Element.prototype.matches
  window.Element.prototype.matches = function (sel) {
    if (sel === ':open') throw new Error('unsupported')
    return origMatches.call(this, sel)
  }
  const engine = factory(window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })

  assert.equal(engine.match(':open', document.getElementById('ce-empty')), false)
  assert.equal(engine.match(':read-write', document.getElementById('ce-empty')), true)
  assert.equal(engine.match(':read-write', document.getElementById('ce-plain')), true)
  assert.equal(engine.match(':read-write', document.getElementById('ce-child')), true)
  assert.equal(engine.match(':read-write', document.getElementById('ce-false')), false)

  // isDefined: empty `is=""` attribute and document without defaultView
  assert.equal(engine.match(':defined', document.getElementById('empty-is')), false)
  const detachedDoc = document.implementation.createHTMLDocument('no-view')
  const customEl = detachedDoc.createElement('x-noview')
  detachedDoc.body.append(customEl)
  assert.equal(engine.match(':defined', customEl), false)

  // isDisabled: enabled optgroup
  assert.equal(engine.match(':disabled', document.getElementById('og-en')), false)

  // isFocusable: iframe with contentDocument
  const ifr = document.getElementById('ifr')
  assert.ok(ifr.contentDocument)
  assert.equal(engine.match(':focus', ifr), false)

  // isPlaying: <source> whose parent <video> is playing
  const vid = document.getElementById('vid')
  const src1 = document.getElementById('src1')
  Object.defineProperties(vid, {
    currentTime: { value: 5, configurable: true },
    paused: { value: false, configurable: true },
    ended: { value: false, configurable: true },
    readyState: { value: 4, configurable: true },
  })
  assert.equal(engine.match(':playing', src1), true)

  // nth cache with detached element, nthUncachedDepth (callback on match + :valid), and missing-from-parent fallback
  const orphan = document.createElement('p')
  assert.equal(engine.match(':nth-child(2n+1)', orphan), true)
  assert.equal(engine.match(':nth-last-child(2n+1)', orphan), true)
  const list = document.createElement('ul')
  for (let i = 0; i < 4; i++) {
    const li = document.createElement('li')
    list.append(li)
  }
  document.body.append(list)
  let cbHit = false
  assert.equal(
    engine.match('li:nth-child(2n+1)', list.firstElementChild, () => {
      cbHit = true
    }),
    true,
  )
  assert.equal(cbHit, true)
  // Missing element from its claimed parentNode hits return -1 in createNthCache
  const ghost = { parentNode: list, localName: 'li', namespaceURI: 'http://www.w3.org/1999/xhtml' }
  assert.equal(engine.Snapshot.nthElement(ghost, 0), -1)
})

test('quirks mode, escapes, compileSimple, compileMixed, combinator extension, compile modes, and forgiving', t => {
  // Quirks mode (no doctype)
  const { document, engine } = setup(
    t,
    '<html><body>' +
      '<div id="QuIrK" class="MyCls">' +
        '<section class="s1"><article class="a1"><p class="p1"><span class="k1">x</span></p></article></section>' +
        '<b class="x"></b><i class="y"></i><u class="z"></u><em class="w"></em>' +
      '</div>' +
      '</body></html>',
  )
  assert.equal(engine.select('#quirk', document).length, 1)
  assert.equal(engine.select('.mycls', document).length, 1)
  assert.equal(engine.select('div.mycls.mycls', document).length, 1)
  assert.equal(engine.select('div#quirk.mycls', document).length, 1)

  // Escaped quotes/hex in selectors & makeref (hits escapeIdentifier p2 branch)
  const esc = document.createElement('div')
  esc.id = 'q"1'
  esc.setAttribute('data-q', 'a"b\'c')
  esc.className = 'c"q'
  document.body.append(esc)
  assert.equal(engine.select('[data-q="a\\"b\'c"]', document).length, 1)
  assert.equal(engine.select('.c\\"q', document).length, 1)
  assert.equal(engine.select('.\\6d ycls', document).length, 1)
  assert.equal(engine.closest(':scope', esc), null)
  const plainEsc = document.createElement('div')
  plainEsc.className = 'c"q'
  document.body.append(plainEsc)
  engine.closest(':scope', plainEsc)

  // compileSimple structural pseudos: :scope, :first-child, :last-child
  const div = document.getElementById('QuIrK')
  assert.equal(engine.select(':scope', div).length, 0)
  assert.equal(engine.match(':scope', div), true)
  assert.equal(engine.select('section:first-child', div).length, 1)
  assert.equal(engine.select('em:last-child', div).length, 1)

  // compileMixed: <2 descendant/sibling combinators vs >=2 with class vars + sibling/parent steps
  assert.equal(engine.select('div > section > article > p > span', document).length, 1)
  assert.equal(engine.select('div.mycls section.s1 > article.a1 p.p1 span.k1', document).length, 1)
  assert.equal(engine.select('body div.mycls i.y + u.z', document).length, 1)
  assert.equal(engine.select('b.x ~ i.y + u.z ~ em.w', document).length, 1)
  assert.equal(engine.select('b ~ i + u ~ em', document).length, 1)

  // Direct compile() calls covering mode === null, default mode, mode === 3, and tab combinator
  const nullFactory = engine.compile('div', null)
  assert.equal(typeof nullFactory, 'function')
  assert.equal(engine.compile('div', null), nullFactory)
  assert.equal(typeof engine.compile('div', 'unknown'), 'function')
  assert.equal(typeof engine.compile('div', 3), 'function')
  assert.equal(typeof engine.compile('div\tspan', false), 'function')
  // Invalid character hitting compileSelector default branch
  assert.equal(typeof engine.compile('@invalid', false), 'function')

  // Budget overflow in selectorInfo
  const huge = 'div' + '.a'.repeat(160)
  assert.equal(engine.select(huge, document).length, 0)

  // Registered combinator extension using a regex-safe symbol ('!')
  engine.registerCombinator('!', () => 'e=e;')
  assert.equal(typeof engine.compile('div ! section', false), 'function')
  assert.ok(Array.isArray(engine.select('div ! section', document)))

  // Config.FORGIVING with :is/:where, array input to matchForgiving, runtime throwing extension, and trailing backslash
  engine.configure({ FORGIVING: true })
  assert.equal(engine.select(':is(span, :unknown-pseudo-xyz)', document).length, 1)
  assert.equal(engine.select(':where(span, )', document).length, 1)
  assert.equal(engine.select(':is(div[a="x\\)', document).length, 0)
  assert.equal(engine.Snapshot.matchForgiving('div[a="x\\', document.querySelector('span')), false)
  assert.equal(engine.Snapshot.matchForgiving(['span', 'em'], document.querySelector('span')), true)
  engine.registerSelector('boom', /^:(boom)(.*)/, m => ({
    source: 'throw new Error("boom");',
    status: true,
    match: m,
  }))
  assert.equal(engine.select(':is(div:boom, span)', document).length, 1)
  engine.configure({ FORGIVING: false })
})

test('match, first, sharedPlans, has, bulkHas, siblingChain, ancestor, and install 0-arg', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<div id="wrap">' +
        '<section class="c"><p class="a b"></p><p class="b"></p><span class="s"></span></section>' +
      '</div>' +
      '</body></html>',
  )

  // 0-argument calls with VERBOSITY: false
  assert.equal(engine.select().length, 0)
  assert.equal(engine.match('', null), false)
  assert.equal(engine.first(), null)

  // ancestor / closest on Document (nodeType === 9)
  assert.equal(engine.closest('html', document), null)
  assert.equal(engine.closest('html', document.body), document.documentElement)

  // match with { element } wrapper, cross-document, and replaced documentElement
  const pA = document.querySelector('p.a')
  assert.equal(engine.match('p.a', { element: pA }), false)
  const freshDoc = document.implementation.createHTMLDocument('other')
  const freshP = freshDoc.createElement('p')
  freshP.className = 'a'
  freshDoc.body.append(freshP)
  assert.equal(engine.match('p.a', freshP), true)

  // sharedPlans in select() and first(): mixed shared + singleton groups
  assert.equal(engine.select('p.a[class], p.a:first-child, span.s', document).length, 2)
  assert.equal(engine.first('p.a[class], p.a:first-child, span.s', document), pA)
  // first() with fallback = true (2+ branches with effectful :valid)
  const formInput = document.createElement('input')
  document.body.append(formInput)
  assert.equal(engine.first('input:valid, p.a', document), pA)

  // Extension in first() and :has() (compile mode === 3 & compilePlan extension wrapper mode 1 & 2, both hit & miss)
  engine.registerSelector('myext', /^:(myext)(.*)/, (m, s) => ({
    source: 'if(e.localName==="p"){' + s + '}',
    status: true,
    match: m,
  }))
  assert.equal(engine.first('p:myext', document), pA)
  assert.equal(engine.first('span:myext', document), null)
  assert.equal(engine.select('section:has(p:myext)', document).length, 1)
  assert.equal(engine.select('section:has(span:myext)', document).length, 0)

  // :has() edge cases via Snapshot.has and select()
  const sec = document.querySelector('section.c')
  assert.equal(engine.Snapshot.has(['p'], sec), true)
  assert.equal(engine.Snapshot.has([''], sec), false)
  assert.equal(engine.Snapshot.has(['[bad'], sec), false)
  assert.equal(engine.Snapshot.has(['>'], sec), false)
  assert.equal(engine.Snapshot.has(['div,,span'], sec), false)
  assert.equal(engine.select('section:has(+ div span)', document).length, 0)
  assert.equal(engine.select('span:has(+ div p)', document).length, 0)
  assert.equal(engine.select('div:has(> section p)', document).length, 1)
  assert.equal(engine.select('section:has(> .a.b)', document).length, 1)
  // Mixed > and ~ inside :has hits compileRelative non-all-tilde `~` loop branch
  assert.equal(engine.select('section:has(> p.a ~ span.s)', document).length, 1)
  // Detached element with mocked nextElementSibling and null parentNode hits `if (!context) continue`
  const fakeAnchor = { nextElementSibling: pA, parentNode: null }
  assert.equal(engine.Snapshot.has('+ div p', fakeAnchor), false)

  // plan.empty in planCandidates via extension returning empty source
  engine.registerSelector('emptyext', /^:(emptyext)(.*)/, m => ({
    source: '',
    status: true,
    match: m,
  }))
  assert.equal(engine.first('div:emptyext', document), null)
  // parse returning falsy in select() and first()
  assert.equal(engine.first('>', document), null)
  assert.equal(engine.first('', document), null)
  assert.equal(engine.select('', document).length, 0)
  assert.equal(engine.select('>', document).length, 0)
  assert.equal(engine.select('div,,span', document).length, 0)

  // bulkHasPlan & bulkHasScan branches:
  const grid = document.createElement('div')
  grid.id = 'grid'
  for (let i = 0; i < 36; i++) {
    const card = document.createElement('article')
    card.className = 'card'
    card.setAttribute('data-k', 'v')
    if (i === 5 || i === 20) {
      const hit = document.createElement('em')
      hit.className = 'hit'
      hit.setAttribute('data-only', '1')
      card.append(hit)
    } else if (i === 6) {
      const miss = document.createElement('em')
      miss.className = 'hit'
      card.append(miss)
    }
    grid.append(card)
  }
  document.body.append(grid)
  assert.equal(engine.select('article.card[data-k="v"]:has(em.hit[data-only="1"])', document).length, 2)
  assert.equal(engine.select('article.a\\-b:has(em.hit)', document).length, 0)
  assert.equal(engine.select(':has(em.hit[data-only="1"])', document).length > 0, true)
  assert.equal(engine.select('article.card[data-k="v"]:has(em.none)', document).length, 0)
  assert.equal(engine.select('article.card:has(*)', document).length, 3)
  assert.equal(engine.select('article.card:hover:has(em.hit)', document).length, 0)
  assert.equal(engine.select('article[data-k="a\\b"]:has(em.hit)', document).length, 0)
  assert.equal(engine.select('article[data-k=":has(em)"]', document).length, 0)
  // Dense witnesses (> anchors.length * 2)
  for (let i = 0; i < 80; i++) {
    const tag = document.createElement('i')
    grid.children[i % 36].append(tag)
  }
  assert.equal(engine.select('article.card:has(i)', document).length, 36)

  // siblingChain & parseSiblingChain & parseSiblingChildChain edge cases
  assert.equal(engine.select('div p ~ span', document).length, 1)
  assert.equal(engine.select('div\\#wrap ~ p', document).length, 0)
  assert.equal(engine.select('section[class] > p ~ span', document).length, 1)
  assert.equal(engine.select('section > p.a p ~ span', document).length, 0)
  assert.equal(engine.select('* ~ *', document).length > 1, true)
  const g1 = document.createElement('div')
  g1.className = 'grp'
  g1.innerHTML = '<b class="k"></b><u class="m"></u><u class="m"></u>'
  const g2 = document.createElement('div')
  g2.className = 'grp'
  g2.innerHTML = '<b class="k"></b><u class="m"></u>'
  document.body.append(g1, g2)
  assert.equal(engine.select('div.grp > b.k ~ u.m', document).length, 3)

  // install() + 0-arg method call covers parseQSArgs arguments.length < 2
  const prevElement = globalThis.Element
  const prevHTMLElement = globalThis.HTMLElement
  const prevDocument = globalThis.Document
  const prevFragment = globalThis.DocumentFragment
  globalThis.Element = window.Element
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Document = window.Document
  globalThis.DocumentFragment = window.DocumentFragment
  t.after(() => {
    if (prevElement === undefined) delete globalThis.Element
    else globalThis.Element = prevElement
    if (prevHTMLElement === undefined) delete globalThis.HTMLElement
    else globalThis.HTMLElement = prevHTMLElement
    if (prevDocument === undefined) delete globalThis.Document
    else globalThis.Document = prevDocument
    if (prevFragment === undefined) delete globalThis.DocumentFragment
    else globalThis.DocumentFragment = prevFragment
  })
  engine.install()
  assert.equal(document.body.querySelector(), null)
  assert.deepEqual(document.body.querySelectorAll(), [])
  engine.uninstall()

  // Replace documentElement after caching a match resolver to hit `root !== doc.documentElement`
  assert.equal(engine.match('html', document.documentElement, () => {}), true)
  const newHtml = document.createElement('html')
  document.replaceChild(newHtml, document.documentElement)
  assert.equal(engine.match('html', newHtml, () => {}), true)
})

test('cache byteLimit, native :open/:closed delegation, EOF string continuations, non-forgiving fallbacks, and escaped bulk :has probes', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body><div id="cont" data-v="hello world"></div><div id="eof\ufffd"></div><div id="ab" class="a-b" data-k=":has(em)"></div><div id="bs" data-a="\\" data-k=":has(em)"></div></body></html>',
  )

  // Exported cache byteLimit() reflects default and reconfigured CACHE_BYTES
  const prevBytes = engine.Config.CACHE_BYTES
  assert.equal(engine.selectResolvers.byteLimit(), prevBytes)
  assert.equal(engine.matchLambdas.byteLimit(), prevBytes)
  engine.configure({ CACHE_BYTES: 32768 })
  assert.equal(engine.selectResolvers.byteLimit(), 32768)
  engine.configure({ CACHE_BYTES: prevBytes })
  assert.equal(engine.selectResolvers.byteLimit(), prevBytes)

  // escapeIdentifier unescaped quote branch via closest(:scope) and custom attribute operator
  const quotedIdEl = document.createElement('div')
  quotedIdEl.id = '\\61 "b'
  document.body.append(quotedIdEl)
  assert.equal(engine.closest(':scope', quotedIdEl), null)
  engine.registerOperator('!=', { p1: '^', p2: '$', p3: 'false' })
  quotedIdEl.setAttribute('data-q', "ab'c")
  assert.equal(engine.match('[data-q!="a\\62 \'c"]', quotedIdEl), false)
  assert.equal(engine.match('[data-q!="other\\62 \'c"]', quotedIdEl), true)

  // stringContinuations trailing EOF backslash inside and outside unclosed strings
  const cont = document.getElementById('cont')
  const eof = document.getElementById('eof\ufffd')
  assert.deepEqual(engine.select('[data-v="hello \\\nworld\\', document), [cont])
  assert.deepEqual(engine.select('body\n#eof\\', document), [eof])

  // Non-forgiving silent parse failure (parsed === null -> `parsed || []` in first and select)
  engine.configure({ FORGIVING: false, VERBOSITY: false, LOGERRORS: false })
  assert.equal(engine.first('>', document), null)
  assert.deepEqual(engine.select('+', document), [])
  engine.configure({ FORGIVING: true })

  // bulkHasPlan escape handling before quoted `:has(` probe and invalid Snapshot.has block
  const ab = document.getElementById('ab')
  const bs = document.getElementById('bs')
  assert.deepEqual(engine.select('.a\\-b[data-k=":has(em)"]', document), [ab])
  assert.deepEqual(engine.select('[data-a="\\\\"][data-k=":has(em)"]', document), [bs])
  assert.equal(engine.Snapshot.has(['[bad)'], document.body), false)
  assert.equal(engine.Snapshot.has([':unknown-pseudo-xyz'], document.body), false)
  assert.deepEqual(engine.select('div:nth-of-type(9), div:nth-child(9)', document), [])

  // matchesNative non-throwing host :open / :closed support (e.g. native picker state)
  const pickerDom = new JSDOM(
    '<!doctype html><html><body><select id="picker"></select></body></html>',
  )
  t.after(() => pickerDom.window.close())
  const origMatches = pickerDom.window.Element.prototype.matches
  let mode = 'normal'
  let pickerEngine
  pickerDom.window.Element.prototype.matches = function (sel) {
    if (mode === 'reenter') {
      assert.equal(pickerEngine.match(':open', this), false)
      return true
    }
    if (mode === 'throw') {
      throw new Error('host matcher failure')
    }
    if (sel === ':open') return this.dataset.pickerOpen === '1'
    if (sel === ':closed') return this.dataset.pickerOpen !== '1'
    return origMatches.call(this, sel)
  }
  pickerEngine = factory(pickerDom.window)
  pickerEngine.configure({ VERBOSITY: false, LOGERRORS: false })
  const picker = pickerDom.window.document.getElementById('picker')
  assert.equal(pickerEngine.match(':open', picker), false)
  assert.equal(pickerEngine.match(':closed', picker), true)
  picker.dataset.pickerOpen = '1'
  assert.equal(pickerEngine.match(':open', picker), true)
  assert.equal(pickerEngine.match(':closed', picker), false)

  // Re-entrant host matches delegation + throw still resets matchingNative cleanly
  mode = 'reenter'
  assert.equal(pickerEngine.match(':open', picker), true)
  mode = 'throw'
  assert.equal(pickerEngine.match(':open', picker), false)
  mode = 'normal'
  assert.equal(pickerEngine.match(':open', picker), true)
})

test('byId context.all, quirks fragment byClass, NODE_LIST instanceof, detached radio root, disabled fieldset non-legend child, XML namespaces, and full compileSelector branches', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html dir="ltr"><body>' +
      '<div id="wrap" class="grp" data-x="abc" data-a="1" type="text">' +
        '<b class="k"></b><u class="m" data-b="2"></u>' +
      '</div>' +
      '<fieldset id="fs" disabled><span></span><legend><input id="in-leg"></legend><input id="out-leg"></fieldset>' +
      '<a id="esc-a"></a>' +
      '<div id="crlf" data-v="ab"></div>' +
      '<div id="hex-eof" data-v="a"></div>' +
      '</body></html>',
  )

  // byId context.all branches: single element match, id === 'length' miss, and collection match
  const singleEl = document.getElementById('wrap')
  assert.deepEqual(
    engine.byId('wrap', {
      ownerDocument: document,
      all: { wrap: singleEl },
    }),
    [singleEl],
  )
  assert.deepEqual(
    engine.byId('length', {
      ownerDocument: document,
      all: { length: 2 },
      getElementById: () => null,
    }),
    [],
  )
  const dupA = document.createElement('div')
  dupA.id = 'dup'
  const dupOther = document.createElement('div')
  dupOther.id = 'other'
  assert.deepEqual(
    engine.byId('dup', {
      ownerDocument: document,
      all: { dup: [dupA, dupOther] },
    }),
    [dupA],
  )

  // Snapshot.classOf fallback to '' when className is missing or non-string baseVal
  assert.equal(engine.Snapshot.classOf({}), '')
  assert.equal(engine.Snapshot.classOf({ className: { baseVal: 42 } }), '')

  // Quirks-mode DocumentFragment byClass: single non-matching child fast path and multi-child case-insensitive match
  const quirksDom = new JSDOM('<html><body></body></html>')
  t.after(() => quirksDom.window.close())
  const qDoc = quirksDom.window.document
  const qEngine = factory(quirksDom.window)
  qEngine.configure({ VERBOSITY: false, LOGERRORS: false })
  const fragSingle = qDoc.createDocumentFragment()
  const outer = qDoc.createElement('div')
  outer.className = 'other'
  const inner = qDoc.createElement('span')
  inner.className = 'Target'
  outer.append(inner)
  fragSingle.append(outer)
  assert.deepEqual(qEngine.byClass('target', fragSingle), [inner])

  const fragMulti = qDoc.createDocumentFragment()
  const m1 = qDoc.createElement('div')
  m1.className = 'TARGET'
  const m2 = qDoc.createElement('div')
  m2.className = 'miss'
  fragMulti.append(m1, m2)
  assert.deepEqual(qEngine.byClass('target', fragMulti), [m1])

  // NODE_LIST: true when nodes is already recognized by isInstanceOf(nodes)
  function FakeNodeList() {}
  Object.defineProperty(FakeNodeList, Symbol.hasInstance, {
    value: arr => Array.isArray(arr),
  })
  const nlWin = {
    NodeList: FakeNodeList,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Document: window.Document,
    DocumentFragment: window.DocumentFragment,
    DOMException: window.DOMException,
    WeakSet,
    WeakMap,
    document,
  }
  const nlEngine = factory(nlWin)
  nlEngine.configure({ NODE_LIST: true, VERBOSITY: false, LOGERRORS: false })
  const emptyFrag = document.createDocumentFragment()
  assert.deepEqual(nlEngine.byTag('div', emptyFrag), [])
  assert.deepEqual(nlEngine.byClass('grp', emptyFrag), [])
  assert.equal(nlEngine.select('div', document).length > 0, true)

  // isRadioGroupChecked: detached checked radio root containing unchecked radio child, plus root without querySelectorAll
  const rootRadio = document.createElement('input')
  rootRadio.type = 'radio'
  rootRadio.name = 'rg'
  rootRadio.checked = true
  const childRadio = document.createElement('input')
  childRadio.type = 'radio'
  childRadio.name = 'rg'
  rootRadio.appendChild(childRadio)
  assert.equal(engine.match(':indeterminate', childRadio), false)

  const orphanRadio = {
    nodeType: 1,
    localName: 'input',
    type: 'radio',
    name: 'rg2',
    checked: false,
    form: null,
    ownerDocument: document,
    parentNode: { parentNode: null },
  }
  assert.equal(engine.match(':indeterminate', orphanRadio), true)

  // isDisabled: disabled fieldset whose firstElementChild is not <legend>
  assert.equal(engine.match(':disabled', document.getElementById('in-leg')), false)
  assert.equal(engine.match(':disabled', document.getElementById('out-leg')), true)

  // XML document with null namespaceURI element (:nth-of-type) and prefixed root element (compileSelector namespace guards)
  const xmlDom = new JSDOM('<ns:root xmlns:ns="urn:test"><ns:item/><plain/></ns:root>', {
    contentType: 'text/xml',
  })
  t.after(() => xmlDom.window.close())
  const xmlDoc = xmlDom.window.document
  const xmlEngine = factory(xmlDom.window)
  xmlEngine.configure({ VERBOSITY: false, LOGERRORS: false })
  const nullNs1 = xmlDoc.createElementNS(null, 'bare')
  const nullNs2 = xmlDoc.createElementNS(null, 'bare')
  xmlDoc.documentElement.append(nullNs1, nullNs2)
  assert.deepEqual(xmlEngine.select('bare:nth-of-type(2n+1)', xmlDoc), [nullNs1])
  assert.equal(typeof xmlEngine.compile('*|item:hover', false), 'function')
  assert.equal(typeof xmlEngine.compile('|bare:hover', false), 'function')
  assert.equal(typeof xmlEngine.compile('ns|item:hover', false), 'function')
  assert.equal(typeof xmlEngine.compile('unknownns|item:hover', false), 'function')

  // normalizeSelector whitespace immediately before backslash escapes
  const escA = document.getElementById('esc-a')
  assert.equal(typeof engine.compile('body \\#esc-a', false), 'function')
  assert.equal(typeof engine.compile('body > \\#esc-a', false), 'function')
  assert.equal(typeof engine.compile(' \\#esc-a', false), 'function')
  assert.deepEqual(engine.select('body #esc\\-a', document), [escA])

  // readCompound invalid branches inside forgiving :is(), stateExpression 0n, and compoundExpression attribute folding
  assert.equal(engine.select(':is(#, ., -, \\, [123], #wrap)', document).length, 1)
  assert.deepEqual(engine.select('div:nth-child(0n)', document), [])
  assert.deepEqual(engine.select('div[data-x][data-x="abc"]', document), [singleEl])
  assert.deepEqual(engine.select('div[data-x="abc"][data-x^="a"]', document), [singleEl])
  assert.deepEqual(engine.select('div[data-x="abc" i][data-x^="A" i]', document), [singleEl])
  assert.deepEqual(engine.select('div[data-x="abc"][data-x^="z"]', document), [])
  assert.deepEqual(engine.select('div[type="text"]', document), [singleEl])
  assert.deepEqual(engine.select('div:is([data-x^=""])', document), [])
  assert.equal(engine.select('div:not([data-x^=""])', document).length > 0, true)

  // compileSimple multi-part with callback (mode=true + callback) and memoized '~' with left/right attribute vars
  const selectCbFn = engine.compile('div u', true, () => true)
  assert.equal(selectCbFn([document.querySelector('u')], () => true, document, []).length, 1)
  assert.equal(engine.select('b[class="k"] ~ u[data-b="2"]', document).length, 1)

  // compile mode === null with callback
  const itemFn = engine.compile('div:hover', null, () => true)
  const fakeCol = { item: i => (i === 0 ? singleEl : null) }
  engine.Snapshot.HOVER = singleEl
  assert.deepEqual(itemFn(fakeCol, () => true, document, []), [singleEl])
  engine.Snapshot.HOVER = null

  // compileSelector non-simple paths (forced past compileSimple via :hover or non-pure constructs)
  engine.registerOperator('!=', { p1: '^', p2: '$', p3: 'false' })
  assert.deepEqual(engine.select('[xml:lang="en"]:hover', document), [])
  assert.deepEqual(engine.select('[data-x=""]:hover', document), [])
  assert.deepEqual(engine.select('[*|data-x~=""]:hover', document), [])
  assert.deepEqual(engine.select('[*|data-x=""]:hover', document), [])
  assert.deepEqual(engine.select('[*|data-x!=""]:hover', document), [])
  assert.deepEqual(engine.select('[*|data-x~="a b"]:hover', document), [])
  assert.deepEqual(engine.select('[*|data-x~="ab"]:hover', document), [])

  engine.configure({ FORGIVING: false })
  assert.equal(engine.compile(':is(+):hover', false).empty, true)
  assert.equal(engine.compile(':is(div):hover', false).empty, false)
  assert.equal(engine.compile(':matches(+):hover', false).empty, true)
  assert.equal(typeof engine.compile('\\', false), 'function')
  engine.configure({ FORGIVING: true })

  const savedCaret = engine.Operators['^=']
  delete engine.Operators['^=']
  try {
    const fnMissingOp = engine.compile('[a^="x"]:hover', false)
    assert.equal(fnMissingOp.empty, true)
  } finally {
    engine.Operators['^='] = savedCaret
  }

  assert.equal(engine.match(':root:hover', document.documentElement), false)
  for (const sel of [
    'u:hover:nth-last-child(1)',
    'b:hover:nth-of-type(1)',
    'div:hover:nth-last-of-type(9)',
    'div:hover:nth-child(+n-2)',
    'div:hover:nth-child(+n+2)',
    'div:hover:nth-child(3n+1)',
    'div:hover:nth-child(-3n+5)',
    'div:hover:nth-child(0n+2)',
    'div:hover:nth-child(n+0)',
    'div:hover:is(*)',
    'div:hover:matches(div)',
    'div:hover:matches([bad)',
    'div:has(::before)',
    'b:has(+ *)',
    'div:dir(ltr)',
    'div:popover',
  ]) {
    assert.equal(Array.isArray(engine.select(sel, document)), true, sel)
  }

  assert.equal(engine.compile(':hover:nth-child()', false).empty, false)
  assert.equal(
    engine.match('div:before', { element: singleEl, type: '::before', ownerDocument: document }),
    true,
  )
  assert.equal(
    engine.match('div::after', { element: singleEl, type: '::after', ownerDocument: document }),
    true,
  )
  assert.equal(engine.compile(':unknownxyz:is(div)', false).empty, true)
  assert.equal(engine.compile('[]:is(div)', false).empty, true)
  assert.equal(engine.compile('[]', false).empty, true)

  // stringContinuations hex escape + CRLF in string and hex escape at EOF of unclosed string
  assert.deepEqual(engine.select('[data-v="\\61\r\nb"]', document), [document.getElementById('crlf')])
  assert.deepEqual(engine.select('[data-v="\\\n\\61', document), [document.getElementById('hex-eof')])

  // parse invalid blocks & empty list branch via match() (type === false)
  assert.equal(engine.match('[bad)', document.body), false)
  assert.equal(engine.match('div, ', document.body), false)

  // first() effectful multi-branch fallback returning null, parseSiblingChildChain & siblingChain tag tail
  assert.equal(engine.first('b:invalid, u:invalid', document), null)
  assert.equal(engine.select('.grp > b.k ~ u.m', document).length, 1)
  assert.equal(engine.select('> :is(b.k) ~ u.m', singleEl).length, 1)
  assert.equal(engine.select('b ~ u', document).length, 1)
})
