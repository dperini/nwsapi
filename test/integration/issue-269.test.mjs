import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const factory = require(process.env.NWSAPI_TEST_SOURCE || '../../src/nwsapi.js')

function setup(t, html) {
  const { window } = new JSDOM(html)
  t.after(() => window.close())
  const engine = factory(window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })
  return { window, engine }
}

test('issue 269: hex-escaped identifiers match in select, first, and match', t => {
  const { window, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body><section><div id="a\\c">x</div><div id="a b">y</div><div id="2o">z</div></section></body></html>',
  )
  const divs = window.document.querySelectorAll('div')

  const cases = [
    ['#a\\5c c', divs[0]],
    ['#a\\20 b', divs[1]],
    ['#\\32 o', divs[2]],
    ['#a\\\\c', divs[0]],
    ['section > #a\\5c c', divs[0]],
    ['section > #a\\20 b', divs[1]],
    ['section > #\\32 o', divs[2]],
    ['div#a\\5c c:lang(en)', divs[0]],
    ['div#a\\20 b:lang(en)', divs[1]],
    ['div#\\32 o:lang(en)', divs[2]],
  ]

  for (const [selector, expected] of cases) {
    assert.deepEqual(engine.select(selector, window.document), [expected], selector)
    assert.equal(engine.first(selector, window.document), expected, selector)
    assert.equal(engine.match(selector, expected), true, selector)
  }
})

test('issue 269: hex-escaped tag names and attribute names compile without SyntaxError', t => {
  const { window, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body><div id="x" data-x="1" data-2o="2" data-a(b="3"></div></body></html>',
  )
  const div = window.document.getElementById('x')

  for (const selector of [
    '\\64 iv',
    '\\64 iv#x',
    '\\64 iv:lang(en)',
    'd\\69 v:lang(en)',
    '[data-\\78]',
    'div[data-\\78]:lang(en)',
    'div[data-\\32 o]:lang(en)',
    'div[*|data-\\78="1"]:lang(en)',
    'div[*|data-a\\28 b]:lang(en)',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [div], selector)
    assert.equal(engine.first(selector, window.document), div, selector)
    assert.equal(engine.match(selector, div), true, selector)
  }

  for (const selector of [
    'div[data-\\22]:lang(en)',
    'div[data-\\5c]:lang(en)',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [], selector)
    assert.equal(engine.first(selector, window.document), null, selector)
    assert.equal(engine.match(selector, div), false, selector)
  }

  // Namespaced empty value, HTML case-insensitive escaped attribute name, and boundary/metacharacter specificity in hasAttributeNS
  assert.deepEqual(engine.select('div[*|\\78]', window.document), [], 'must not suffix-match data-x before xml:x exists')
  assert.deepEqual(engine.select('div[*|x]:lang(en)', window.document), [], 'must not suffix-match data-x')
  div.setAttribute('data-empty-x', '')
  div.setAttribute('type', 'TEXT')
  div.setAttribute('data-axb', '4')
  div.setAttribute('foo:type', 'TEXT')
  div.setAttribute('xml:type', 'TEXT')
  div.setAttribute('data-words', 'hello world')
  div.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:x', '1')
  div.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:data-ns', '1')
  for (const selector of [
    'div[*|data-empty-\\78=""]:lang(en)',
    'div[*|data-empty-\\78|=""]:lang(en)',
    'div[\\74 ype="text"]',
    'div[\\74 ype="text"]:lang(en)',
    'div[*|\\74 ype="text"]:lang(en)',
    'div[xml:\\74 ype="text"]',
    'div[xml:\\74 ype="text"]:lang(en)',
    'div[*|type="TEXT" s]:lang(en)',
    'div[*|data-words~="hel\\6c o"]:lang(en)',
    'div[*|data-words~="HELLO" I]:lang(en)',
    'div[*|data-words^="hel\\6c o"]:lang(en)',
    'div[*|data-words$="wor\\6c d"]:lang(en)',
    'div[*|data-words*="lo wo"]:lang(en)',
    'div[*|\\78]',
    'div[*|\\78]:lang(en)',
    'div[*|\\78="1"]',
    'div[*|\\78="1"]:lang(en)',
    'div[*|\\64 ata-ns]',
    'div[*|\\64 ata-ns]:lang(en)',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [div], selector)
  }

  for (const selector of [
    'div[*|data-empty-\\78^=""]:lang(en)',
    'div[*|data-empty-\\78$=""]:lang(en)',
    'div[*|data-empty-\\78*=""]:lang(en)',
    'div[*|data-empty-\\78~=""]:lang(en)',
    'div[*|data-a\\2e b]:lang(en)',
    'div[foo\\:type="text"]',
    'div[foo\\:type="text"]:lang(en)',
    'div[foo\\3a type="text"]',
    'div[foo\\3a type="text"]:lang(en)',
    'div[*|\\74 ype="text" s]:lang(en)',
    'div[*|\\74 ype="text" S]:lang(en)',
    'div[*|data-words~="hello\\20 world"]:lang(en)',
    'div[*|data-words~="hello\\000020world"]:lang(en)',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [], selector)
  }
  assert.deepEqual(engine.select('div:not([*|data-words~="hello\\20 world"]):lang(en)', window.document), [div])

  // SVG xlink:href, viewBox case-folding on foreign elements, multi-namespace same localName (WPT attribute-case/semantics), and XML case-sensitive [*|attr=val]
  const svg = window.document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', 'foo-bar')
  svg.setAttribute('viewBox', '0 0 10 10')
  window.document.body.append(svg)
  for (const selector of [
    'svg[*|href="foo-bar"]',
    'svg[*|href^="foo"]',
    'svg[*|href$="bar"]',
    'svg[*|href*="o-b"]',
    'svg[*|href|="foo"]',
    'svg[*|viewbox="0 0 10 10"]',
    'svg[*|VIEWBOX="0 0 10 10"]',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [svg], selector)
  }
  const multiNs = window.document.createElement('p')
  multiNs.setAttributeNS('', 'foo', 'x')
  multiNs.setAttributeNS('urn:ns-a', 'foo', 'x')
  multiNs.setAttributeNS('urn:ns-b', 'foo', 'BAR')
  multiNs.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:lang', 'EN-US')
  multiNs.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:HREF', 'up')
  multiNs.setAttribute('lin\u212a', 'FOO')
  window.document.body.append(multiNs)
  assert.deepEqual(engine.select('p[*|foo="bar" i]', window.document), [multiNs])
  assert.deepEqual(engine.select('p[*|foo="BAR"]', window.document), [multiNs])
  assert.deepEqual(engine.select('p[*|foo="bar"]', window.document), [])
  // [attr|=val] must not collide with STD.namespaces or match foreign-namespaced xml:lang, and foreign-ns attrs skip HTML_TABLE folding without i
  assert.deepEqual(engine.select('p[lang|="EN"]', window.document), [])
  assert.deepEqual(engine.select('p[lang|="EN"]:lang(en)', window.document), [])
  assert.deepEqual(engine.select('p[*|lang|="en"]', window.document), [])
  assert.deepEqual(engine.select('p[*|lang|="EN"]', window.document), [multiNs])
  assert.deepEqual(engine.select('p[*|lang|="en" i]', window.document), [multiNs])
  // HTML elements compare asciiLower(selectorName) against exact attr.localName; Kelvin U+212A must not ASCII-fold to HTML_TABLE.link
  assert.deepEqual(engine.select('p[*|href="up"]', window.document), [])
  assert.deepEqual(engine.select('p[*|HREF="up"]', window.document), [])
  assert.deepEqual(engine.select('p[lin\\212a="foo"]', window.document), [])
  assert.deepEqual(engine.select('p[*|lin\\212a="foo"]', window.document), [])
  assert.deepEqual(engine.select('p[lin\\212a="FOO"]', window.document), [multiNs])
  assert.deepEqual(engine.select('p[*|lin\\212a="FOO"]', window.document), [multiNs])

  const xmlDom = new JSDOM('<root xmlns:x="http://example.com"><item x:Foo="Bar-Baz"/></root>', {
    contentType: 'application/xml',
  })
  t.after(() => xmlDom.window.close())
  const xmlEngine = factory(xmlDom.window)
  xmlEngine.configure({ VERBOSITY: false, LOGERRORS: false })
  const xmlItem = xmlDom.window.document.querySelector('item')
  assert.deepEqual(xmlEngine.select('[*|Foo="Bar-Baz"]', xmlDom.window.document), [xmlItem])
  assert.deepEqual(xmlEngine.select('[*|Foo|="Bar"]', xmlDom.window.document), [xmlItem])
  assert.deepEqual(xmlEngine.select('[*|Foo="bar-baz" i]', xmlDom.window.document), [xmlItem])
  assert.deepEqual(xmlEngine.select('[*|foo="Bar-Baz"]', xmlDom.window.document), [])
  assert.deepEqual(xmlEngine.select('[*|Foo="bar-baz"]', xmlDom.window.document), [])

  // Custom operator uses compiled quoted attribute name path (non-empty, empty "", and i flag)
  engine.registerOperator('!=', { p1: '^(?!', p2: '$).*$', p3: 'true' })
  assert.deepEqual(engine.select('div[data-\\78!="2"]', window.document), [div])
  assert.deepEqual(engine.select('div[data-\\78!="1"]', window.document), [])
  assert.deepEqual(engine.select('div[data-\\78!=""]', window.document), [div])
  assert.deepEqual(engine.select('div[data-empty-\\78!=""]', window.document), [])
  assert.deepEqual(engine.select('div[\\74 ype!="other" i]', window.document), [div])
  assert.deepEqual(engine.select('div[\\74 ype!="text" i]', window.document), [])
})

test('issue 269: invalid leading - or \\ selectors do not throw TypeError and respect VERBOSITY/forgiving :is()', t => {
  const { window, engine } = setup(t, '<!doctype html><html lang="en"><body><div id="x"></div></body></html>')
  const div = window.document.getElementById('x')

  for (const selector of ['\\:lang(en)']) {
    engine.configure({ VERBOSITY: false, LOGERRORS: false })
    assert.deepEqual(engine.select(selector, window.document), [], selector)
    assert.equal(engine.first(selector, window.document), null, selector)
    assert.equal(engine.match(selector, div), false, selector)

    engine.configure({ VERBOSITY: true, LOGERRORS: false })
    assert.throws(() => engine.select(selector, window.document), /not a valid selector|SyntaxError/i, selector)

    engine.configure({ VERBOSITY: false, LOGERRORS: false, FORGIVING: true })
    assert.deepEqual(engine.select(`:is(${selector}, div)`, window.document), [div], selector)
  }

  // Direct compile() with lone/newline backslash or bare # / . hits !match cleanly without TypeError
  for (const bad of ['\\', '\\\n', '#', '#\\', '.', '.\\']) {
    engine.configure({ VERBOSITY: false, LOGERRORS: false })
    const fn = engine.compile(bad, false)
    assert.equal(fn(div, null, null, false), false, JSON.stringify(bad))

    engine.configure({ VERBOSITY: true, LOGERRORS: false })
    assert.throws(() => engine.compile(bad, false), /not a valid selector|SyntaxError/i, JSON.stringify(bad))
  }
})

test('issue 269: Snapshot exposes escapeIdentifier and unescapeIdentifier to compiled resolvers', t => {
  const { window, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body><div id="2o" data-key="\u{1f511}"></div></body></html>',
  )
  const div = window.document.getElementById('2o')

  assert.equal(typeof engine.Snapshot.escapeIdentifier, 'function')
  assert.equal(typeof engine.Snapshot.unescapeIdentifier, 'function')

  // CSS Syntax Level 3 §4.3.7 escaped code point cases
  assert.equal(engine.Snapshot.unescapeIdentifier('\\32 o'), '2o')
  assert.equal(engine.Snapshot.unescapeIdentifier('a\\5c c'), 'a\\c')
  assert.equal(engine.Snapshot.unescapeIdentifier('a\\20 b'), 'a b')
  assert.equal(engine.Snapshot.unescapeIdentifier('\\000030 connect'), '0connect')
  assert.equal(engine.Snapshot.unescapeIdentifier('zero\\0'), 'zero\ufffd')
  assert.equal(engine.Snapshot.unescapeIdentifier('\\d83d'), '\ufffd')
  assert.equal(engine.Snapshot.unescapeIdentifier('\\110000'), '\ufffd')
  assert.equal(engine.Snapshot.unescapeIdentifier('\\1f511 '), '\u{1f511}')
  assert.equal(engine.Snapshot.unescapeIdentifier('spac\\65\r\ns'), 'spaces')
  assert.equal(engine.Snapshot.unescapeIdentifier('a\\\u2028b'), 'a\u2028b')

  assert.equal(engine.Snapshot.escapeIdentifier('data-\\78'), 'data-\\u0078')
  assert.equal(engine.Snapshot.escapeIdentifier('data-\\22'), 'data-\\u0022')
  assert.equal(engine.Snapshot.escapeIdentifier('data-\\"'), 'data-\\"')
  assert.equal(engine.Snapshot.escapeIdentifier('\\1f511 '), '\\ud83d\\udd11')
  assert.equal(engine.Snapshot.escapeIdentifier('zero\\0'), 'zero\\ufffd')
  assert.equal(engine.Snapshot.escapeIdentifier('spac\\65\r\ns'), 'spac\\u0065s')
  assert.equal(engine.Snapshot.escapeIdentifier('a\\\u2028b'), 'a\\u2028b')
  assert.equal(engine.Snapshot.escapeIdentifier('a\u2029b'), 'a\\u2029b')
  assert.equal(engine.Snapshot.escapeIdentifier('a\\\u{1f600}b'), 'a\u{1f600}b')
  assert.equal(engine.Snapshot.escapeIdentifier('a\\g"c'), 'ag\\"c')

  // Accessible via `s` inside compiled resolver scope
  engine.registerSelector('esc-id', /^:esc-id\(([^)]+)\)(.*)/, (match, source) => ({
    source:
      'if(e.id===s.unescapeIdentifier(' +
      JSON.stringify(match[1]) +
      ')&&s.escapeIdentifier(' +
      JSON.stringify(match[1]) +
      ')==="\\\\u0032o"){' +
      source +
      '}',
    status: true,
    match: [match[0], match[2]],
  }))
  assert.deepEqual(engine.select('div:esc-id(\\32 o)', window.document), [div])
  assert.equal(engine.match('div:esc-id(\\33 o)', div), false)
})

test('issue 269: hex-escaped classes, attribute values, and custom/non-ASCII tags work in standard and quirks mode', t => {
  for (const doctype of ['<!doctype html>', '']) {
    const { window, engine } = setup(
      t,
      `${doctype}<html lang="en"><body><x-a id="x" class="a\\c a-b 2o" data-x="1a"></x-a></body></html>`,
    )
    const el = window.document.getElementById('x')
    for (const selector of [
      '.a\\5c c',
      '.a\\2d b',
      '.\\32 o',
      '.a\\5c c:lang(en)',
      '.a\\2d b:lang(en)',
      '.\\32 o:lang(en)',
      'x-\\61 :lang(en)',
      'x-a[*|data-\\78="\\31 a"]:lang(en)',
      'x-a[data-\\78^="\\31 "]:lang(en)',
    ]) {
      assert.deepEqual(engine.select(selector, window.document), [el], `${doctype || 'quirks'}: ${selector}`)
      assert.equal(engine.first(selector, window.document), el, `${doctype || 'quirks'}: ${selector}`)
      assert.equal(engine.match(selector, el), true, `${doctype || 'quirks'}: ${selector}`)
    }

    // Class token with hex-escaped or backslash-escaped space must never match two separate classes
    for (const selector of ['.a\\20 c', '.a\\20 c:lang(en)', '.a\\5c c\\20 a-b:lang(en)', '.a\\ b:lang(en)']) {
      assert.deepEqual(engine.select(selector, window.document), [], `${doctype || 'quirks'}: ${selector}`)
      assert.equal(engine.match(selector, el), false, `${doctype || 'quirks'}: ${selector}`)
    }
  }

  // CRLF, tab, form-feed hex-escape terminators and escaped literal tab (from test/css3-escape)
  const { window, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body><div id="spaces" data-v="spaces"></div><div id="spaces in\tident" data-v="foo i"></div></body></html>',
  )
  const [spacesEl, tabEl] = window.document.querySelectorAll('div')
  for (const selector of [
    '#spac\\65\r\ns',
    '#spac\\65\r\ns:lang(en)',
    '#sp\\61\tc\\65\fs',
    '#sp\\61\tc\\65\fs:lang(en)',
    '[data-v=spac\\65 s]',
    '[data-v=spac\\65\r\ns]:lang(en)',
    '[*|data-v=sp\\61\tc\\65\fs]:lang(en)',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [spacesEl], selector)
  }
  assert.deepEqual(engine.select('#spaces\\ in\\\tident:lang(en)', window.document), [tabEl])
  assert.deepEqual(engine.select('[data-v=foo\\ i]', window.document), [tabEl])
  assert.deepEqual(engine.select('[data-v=spac\\65  s]', window.document), [])
  spacesEl.setAttribute('data-v', 'SPACE')
  assert.deepEqual(engine.select('[data-v=spac\\65  s]', window.document), [])
  assert.deepEqual(engine.select('[data-v=spac\\65  i]', window.document), [spacesEl])
  spacesEl.setAttribute('data-v', 'foo-i')
  assert.deepEqual(engine.select('[data-v=foo-i]', window.document), [spacesEl])
  spacesEl.setAttribute('data-v', 'FOO-')
  assert.deepEqual(engine.select('[data-v=foo-i]', window.document), [])
})

test('issue 269: trailing escaped whitespace, EOF backslashes, U+2028/U+2029, and quirks DocumentFragment classes', t => {
  const { window, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body>' +
      '<div id="foo\\"></div>' +
      '<div id="foo\\\ufffd"></div>' +
      '<div id="foo "></div>' +
      '<div id=" "></div>' +
      '<section><div id="a\u2028b" data-x="a\u2028b"><span id=" hit "></span></div></section>' +
      '</body></html>',
  )
  const [bsEl, bsEofEl, trailSpaceEl, onlySpaceEl] = window.document.querySelectorAll('body > div')
  const span = window.document.querySelector('section span')

  // Even vs odd trailing backslashes at EOF
  assert.deepEqual(engine.select('#foo\\\\', window.document), [bsEl])
  assert.deepEqual(engine.select('#foo\\\\   ', window.document), [bsEl])
  assert.deepEqual(engine.select('#foo\\\\\\', window.document), [bsEofEl])

  // Trailing escaped whitespace in selectors, lists, and forgiving :is()
  assert.deepEqual(engine.select('#foo\\ ', window.document), [trailSpaceEl])
  assert.deepEqual(engine.select('#foo\\   ', window.document), [trailSpaceEl])
  assert.deepEqual(engine.select('#foo\\ , #missing', window.document), [trailSpaceEl])
  assert.deepEqual(engine.select(':is( #foo\\  )', window.document), [trailSpaceEl])
  assert.deepEqual(engine.select('#\\ ', window.document), [onlySpaceEl])
  assert.deepEqual(engine.select(':is(\\ , #\\ )', window.document), [onlySpaceEl])
  assert.deepEqual(engine.select(':is(#foo\\\n, #\\ )', window.document), [onlySpaceEl])

  // U+2028 / U+2029 in compound selectors and attribute strings
  assert.deepEqual(engine.select('section:lang(en) > div#a\u2028b > span', window.document), [span])
  assert.deepEqual(engine.select('div[*|data-x="a\\\u2028b"]:lang(en) > span', window.document), [span])

  // Quirks mode: DocumentFragment escaped regex metacharacters, SVG className.baseVal, null class guard, and non-ASCII spaces
  const quirks = setup(
    t,
    '<html lang="en"><body><div id="no-cls"></div><div id="nbsp" class="foo\u00a0bar \u2003"></div><div id="ls" class="a\u2028b x"></div><svg><g id="q-svg" class="Foo\\c Bar"></g></svg></body></html>',
  )
  assert.deepEqual(quirks.engine.select('.null:lang(en)', quirks.window.document), [])
  assert.deepEqual(quirks.engine.select('.foo:lang(en)', quirks.window.document), [])
  assert.deepEqual(quirks.engine.select('.\u2003:lang(en)', quirks.window.document), [
    quirks.window.document.getElementById('nbsp'),
  ])
  assert.deepEqual(quirks.engine.select('.a\u2028b.x:lang(en)', quirks.window.document), [
    quirks.window.document.getElementById('ls'),
  ])
  assert.deepEqual(quirks.engine.select('.foo\\5c c.BAR:not(:hover)', quirks.window.document), [
    quirks.window.document.getElementById('q-svg'),
  ])

  const frag = quirks.window.document.createDocumentFragment()
  const c1 = quirks.window.document.createElement('div')
  c1.className = 'a\\ca a(b'
  frag.append(c1)
  assert.deepEqual(quirks.engine.select('.missing', frag), [])
  const c2 = quirks.window.document.createElement('div')
  c2.className = 'Bar Foo'
  frag.append(c2)
  assert.deepEqual(quirks.engine.select('.a\\5c ca', frag), [c1])
  assert.deepEqual(quirks.engine.select('.a\\28 b', frag), [c1])
  assert.deepEqual(quirks.engine.select('.foo.bar', frag), [c2])

  // Unclosed EOF attribute/logical selectors and quoted ]#id[ must not be mis-optimized by candidatePlan
  const eofAttrEl = window.document.createElement('div')
  eofAttrEl.id = 'eof-target'
  eofAttrEl.setAttribute('data-eof', 'eof\ufffd')
  eofAttrEl.setAttribute('data-br', ']foo')
  eofAttrEl.setAttribute('data-br2', 'a]b')
  eofAttrEl.setAttribute('data-hash', '#myid')
  eofAttrEl.setAttribute('data-qbr', 'a]#myid[b')
  eofAttrEl.setAttribute('data-sp', 'foo   ')
  eofAttrEl.setAttribute('data-qbs', 'abc')
  const eofChild = window.document.createElement('b')
  eofAttrEl.append(eofChild)
  window.document.body.append(eofAttrEl)
  assert.deepEqual(engine.select('[data-eof=eof\\', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[data-br="]foo', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[data-hash="#myid', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[data-qbs=ABC i', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[data-br2="A]B" i', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[data-qbs= abc', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[ data-qbs', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('div[data-qbs=abc', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[data-qbr="a]#myid[b"]', window.document), [eofAttrEl])
  assert.deepEqual(engine.select("[data-qbr='a]#myid[b'] > b", window.document), [eofChild])
  assert.deepEqual(engine.select('[data-sp="foo   ', window.document), [eofAttrEl])
  assert.deepEqual(engine.select('[data-qbs="abc\\', window.document), [eofAttrEl])
  assert.equal(engine.select(':not(body:lang(en) > #eof-target', window.document).includes(eofAttrEl), false)
  assert.equal(engine.select(':not(body:lang(en) > #eof-target', window.document).includes(eofChild), true)
})

test('issue 269: all 68 test/css3-escape cases pass across simple and compiled ID, class, and attribute selectors', t => {
  const raw = readFileSync(new URL('../css3-escape/test_nwsapi_escaped_identifiers.js', import.meta.url), 'utf8')
  const cases = []
  const script = raw
    .replace(/function testMatched[\s\S]*?^}/m, 'function testMatched(id, s) { cases.push([true, id, s]); }')
    .replace(/function testNeverMatched[\s\S]*?^}/m, 'function testNeverMatched(id, s) { cases.push([false, id, s]); }')
  vm.runInNewContext(script, { document: {}, cases })
  assert.equal(cases.length, 68)

  for (const doctype of ['<!doctype html>', '']) {
    const { window, engine } = setup(t, `${doctype}<html lang="en"><body></body></html>`)
    for (const [shouldMatch, id, sel] of cases) {
      const container = window.document.createElement('div')
      const child = window.document.createElement('span')
      child.id = id
      child.className = id
      child.setAttribute('data-v', id)
      container.append(child)
      window.document.body.append(container)

      for (const s of [sel, `:lang(en)${sel}`]) {
        assert.equal(engine.first(s, container), shouldMatch ? child : null, `${doctype || 'quirks'} ${s}`)
      }
      const clsExpect = shouldMatch && !/[\t\n\f\r ]/.test(id)
      const clsSel = `.${sel.slice(1)}`
      for (const s of [clsSel, `:lang(en)${clsSel}`]) {
        assert.equal(engine.first(s, container), clsExpect ? child : null, `${doctype || 'quirks'} ${s}`)
      }
      const ident = sel.slice(1)
      const close = ident.endsWith('\\') ? '' : ']'
      for (const s of [`[data-v=${ident}${close}`, `:lang(en)[data-v=${ident}${close}`, `:lang(en)[*|data-v=${ident}${close}`]) {
        assert.equal(engine.first(s, container), shouldMatch ? child : null, `${doctype || 'quirks'} ${s}`)
      }
      container.remove()
    }
  }
})
