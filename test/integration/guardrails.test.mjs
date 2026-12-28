import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { analyzeRegexPattern } from '../../scripts/eslint/plugin.mts'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const sourcePath =
  process.env['NWSAPI_TEST_SOURCE'] ||
  fileURLToPath(new URL('../../src/nwsapi.js', import.meta.url))
const factory = require(sourcePath)

test('runtime RegExp audit and adversarial ReDoS inputs stay within budget', t => {
  const raw = readFileSync(sourcePath, 'utf8')
  const { window } = new JSDOM('<!doctype html><html><body><div id="parent"><span></span></div></body></html>')
  t.after(() => window.close())

  const compiled = []
  const OriginalRegExp = RegExp
  function AuditedRegExp(pattern, flags) {
    if (typeof pattern === 'string') {
      compiled.push({ pattern, flags: flags || '' })
    }
    return new OriginalRegExp(pattern, flags)
  }
  AuditedRegExp.prototype = OriginalRegExp.prototype

  const module = { exports: {} }
  const sandbox = {
    RegExp: AuditedRegExp,
    module,
    exports: module.exports,
    window,
    document: window.document,
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(raw, sandbox)
  const engine = module.exports(window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })

  assert.ok(compiled.length > 0)
  for (const { pattern, flags } of compiled) {
    assert.deepEqual(analyzeRegexPattern(pattern, flags), [], `Unsafe runtime RegExp: ${pattern}`)
  }

  const start = performance.now()
  for (const bad of [
    '.' + '--'.repeat(60) + '!',
    `#parent:has(> .${'a-b-'.repeat(40)} ~ .x!)`,
    '[data-x="' + 'a'.repeat(200),
    ':not(' + 'div > '.repeat(30) + 'span',
  ]) {
    try {
      engine.select(bad, window.document)
    } catch {
      // SyntaxError expected for malformed inputs
    }
  }
  const elapsed = performance.now() - start
  assert.ok(elapsed < 100, `Adversarial selectors took ${elapsed.toFixed(1)}ms`)
})

test('past selector regressions and differential select/first/match/ancestor consistency', t => {
  const { window } = new JSDOM(
    '<!doctype html><html lang="en-US"><body>' +
      '<main id="root" data-kind="primary">' +
        '<section id="s1" class="box active" data-tags="alpha beta" lang="fr">' +
          '<p id="p1" class="lead">one</p>' +
          '<p id="p2" class="note">two</p>' +
          '<span id="sp1"></span>' +
        '</section>' +
        '<section id="s2" class="box" data-code="en-GB">' +
          '<div id="2o" class="a\\ b">escaped</div>' +
          '<input id="inp1" type="text">' +
        '</section>' +
      '</main>' +
    '</body></html>',
  )
  t.after(() => window.close())
  const { document } = window
  const engine = factory(window)
  engine.configure({ LOGERRORS: false })

  // #259: default body activeElement never matches :focus
  assert.deepEqual(engine.select(':focus', document), [])
  assert.equal(engine.match(':focus', document.body), false)

  // Invalid selectors throw consistently
  for (const invalid of ['[', ':unknown(', 'div >> span']) {
    assert.throws(() => engine.select(invalid, document))
  }

  // #274: inherited :lang() prefix matching
  assert.equal(engine.match(':lang(en)', document.getElementById('s2')), true)
  assert.equal(engine.match(':lang(en)', document.getElementById('p1')), false)
  assert.equal(engine.match(':lang(fr)', document.getElementById('p1')), true)
  assert.equal(engine.match(':lang(enga)', document.getElementById('s2')), false)

  const allElements = Array.from(document.querySelectorAll('*'))
  const corpus = [
    '#root',
    'section.box',
    'section.box.active',
    'main > section > p',
    'p + p',
    'p ~ span',
    '[data-kind="primary"]',
    '[data-tags~="alpha"]',
    '[data-code|="en"]',
    '[id^="p"]',
    '[id$="1"]',
    '[id*="p"]',
    '[data-kind="PRIMARY" i]',
    '[data-kind="PRIMARY" s]',
    ':not(span)',
    ':is(p, span)',
    ':where(section, main)',
    'section:has(> input)',
    'p:nth-child(1)',
    'p:nth-last-child(2)',
    'p:nth-of-type(2)',
    'span:empty',
    ':root',
    '#\\32 o',
  ]

  for (const sel of corpus) {
    const selected = engine.select(sel, document)
    assert.equal(engine.first(sel, document), selected[0] ?? null, `first mismatch: ${sel}`)
    for (const el of allElements) {
      assert.equal(
        engine.match(sel, el),
        selected.includes(el),
        `match mismatch for ${sel} on #${el.id || el.tagName}`,
      )
      let expectedAncestor = null
      let cur = el
      while (cur && cur.nodeType === 1) {
        if (engine.match(sel, cur)) {
          expectedAncestor = cur
          break
        }
        cur = cur.parentNode
      }
      assert.equal(
        engine.closest(sel, el),
        expectedAncestor,
        `closest mismatch for ${sel} on #${el.id || el.tagName}`,
      )
    }
  }
})
