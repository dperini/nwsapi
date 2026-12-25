import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { onTestFinished, test } from 'vitest'
import factory from '../../../../../dist/nwsapi.js'

function createDom(html: string) {
  const dom = new JSDOM(html)
  onTestFinished(() => dom.window.close())
  const nw = factory(dom.window)
  return { dom, doc: dom.window.document, nw }
}

test('Wave 12.1: Euler mid-tree stress parity across 150 edits, subtree splices, and compaction', () => {
  let cards = ''
  for (let i = 0; i < 60; i++) {
    cards +=
      `<article id="c${i}" class="card${i % 4 === 0 ? ' hot' : ''}" data-k="${i % 3}">` +
      `<header><h3>T${i}</h3><span class="badge">b</span></header>` +
      `<footer><button class="btn primary">Go</button></footer>` +
      `</article>`
  }
  const { doc, nw } = createDom(
    `<!doctype html><main id="app"><section id="grid" class="grid">${cards}</section></main>`,
  )
  nw.configure({ DOM_HOOKS: true })
  const grid = doc.getElementById('grid')!
  const selectors = [
    'article.card',
    'article.card.hot',
    'section.grid > article.card > footer > button.primary',
    'article[data-k="1"]',
    '.card, .badge',
    'article:has(> footer > button.primary)',
    'article.hot + article.card',
    'article.hot ~ article.card',
  ]
  const checkParity = (step: number) => {
    for (let s = 0, len = selectors.length; s < len; s++) {
      const sel = selectors[s]!
      const expected = Array.from(doc.querySelectorAll(sel))
      const actual = nw.select(sel, doc)
      assert.deepEqual(actual, expected, `step=${step} sel=${sel}`)
      assert.equal(
        nw.count(sel, doc),
        expected.length,
        `count step=${step} sel=${sel}`,
      )
      assert.equal(
        nw.first(sel, doc),
        expected[0] ?? null,
        `first step=${step} sel=${sel}`,
      )
    }
  }
  checkParity(0)

  for (let i = 1; i <= 150; i++) {
    const kids = grid.children
    if (i % 5 === 0 && kids.length > 10) {
      // Mid-tree subtree remove
      kids[Math.floor(kids.length / 2)]!.remove()
    } else if (i % 3 === 0) {
      // Mid-tree multi-node subtree insert
      const art = doc.createElement('article')
      art.id = `ins-sub-${i}`
      art.className = i % 2 === 0 ? 'card hot' : 'card'
      art.setAttribute('data-k', String(i % 3))
      const f = doc.createElement('footer')
      const b = doc.createElement('button')
      b.className = 'btn primary'
      b.textContent = `B${i}`
      f.appendChild(b)
      art.appendChild(f)
      grid.insertBefore(art, kids[Math.min(5, kids.length - 1)]!)
    } else if (i % 2 === 0) {
      // Mid-tree single leaf insert at same anchor (tests Euler key bisection & compaction)
      const leaf = doc.createElement('article')
      leaf.id = `ins-leaf-${i}`
      leaf.className = 'card'
      leaf.setAttribute('data-k', '1')
      grid.insertBefore(leaf, kids[0]!)
    } else {
      // Mid-tree class/attr mutation while in Euler mode
      const target = kids[Math.min(7, kids.length - 1)]!
      target.classList.toggle('hot')
      target.setAttribute('data-k', String(i % 3))
    }
    if (i <= 20 || i % 10 === 0 || i === 150) {
      checkParity(i)
    }
  }
  nw.configure({ DOM_HOOKS: false })
})

test('Wave 12.2: general :has(), 3-step general sibling ~, bitsetUnion, and SelectorSet matchAllReadonly/cascade', () => {
  const { doc, nw } = createDom(
    '<!doctype html><main id="m">' +
      '<div id="d1" class="a"><p id="p1" class="x"></p><span id="s1" class="y"></span><em id="e1" class="z"></em><strong id="st1"></strong></div>' +
      '<div id="d2" class="b"><footer><button id="btn1" class="primary">Ok</button></footer></div>' +
      '<div id="d3" class="a"><span class="badge">new</span></div>' +
      '<p id="p2" class="after"></p>' +
      '</main>',
  )
  const selectors = [
    'div:has(> footer > button.primary)',
    'div:has(.badge)',
    'div:has(+ p.after)',
    'div:has(~ p.after)',
    'p.x ~ span.y ~ em.z ~ strong',
    '.a, .b',
    'button, strong',
  ]
  for (let i = 0, len = selectors.length; i < len; i++) {
    const sel = selectors[i]!
    const expected = Array.from(doc.querySelectorAll(sel))
    assert.deepEqual(nw.select(sel, doc), expected, sel)
    assert.equal(nw.first(sel, doc), expected[0] ?? null, `first ${sel}`)
    assert.equal(nw.count(sel, doc), expected.length, `count ${sel}`)
  }

  const rules = [
    'div.a',
    'div.b',
    'div:has(> footer > button.primary)',
    'main > div > footer > button.primary',
    'p.x ~ span.y ~ em.z',
  ]
  const set = nw.compileSet(rules)
  const ro = set.matchAllReadonly(doc)
  const copy = set.matchAll(doc)
  assert.equal(ro.matchedRuleCount, copy.matchedRuleCount)
  for (let i = 0, len = rules.length; i < len; i++) {
    const expected = Array.from(doc.querySelectorAll(rules[i]!))
    assert.deepEqual(ro.matches[i], expected, `ro rule ${rules[i]}`)
    assert.deepEqual(copy.matches[i], expected, `copy rule ${rules[i]}`)
  }
  const btn = doc.getElementById('btn1')!
  const casc = set.cascade(btn)
  assert.deepEqual(
    casc.map(c => c.index),
    [3],
  )
})

test('Wave 12.3: nw.prepare() handle invalidation and distill() text cache freshness', () => {
  const { doc, nw } = createDom(
    '<!doctype html><main id="app">' +
      '<nav><a id="lnk" href="/home">Home</a></nav>' +
      '<section><button id="b1" class="btn">Initial</button><button id="b2" class="btn" hidden>Hidden</button></section>' +
      '</main>',
  )
  nw.configure({ DOM_HOOKS: true })

  const q = nw.prepare('button.btn', doc)
  assert.equal(q.count(), 2)
  assert.equal(q.first()?.id, 'b1')
  assert.equal(q.selectReadonly().length, 2)
  const buf: Element[] = []
  assert.equal(q.selectInto(buf), buf)
  assert.equal(buf.length, 2)
  assert.equal(buf[0]?.id, 'b1')

  // Mutation invalidates prepared handle
  const b3 = doc.createElement('button')
  b3.id = 'b3'
  b3.className = 'btn'
  b3.textContent = 'Third'
  doc.querySelector('section')!.appendChild(b3)
  assert.equal(q.count(), 3)
  assert.equal(q.select().length, 3)

  // configure() invalidates prepared handle cleanly
  nw.configure({ DOM_HOOKS: false })
  assert.equal(q.count(), 3)

  // distill() text freshness with DOM_HOOKS off
  const d1 = nw.distill(doc, { interactiveOnly: true })
  const b1Handle1 = d1.elements.find(e => e.text === 'Initial')
  assert.ok(b1Handle1)
  doc.getElementById('b1')!.firstChild!.nodeValue = 'UpdatedOff'
  const d2 = nw.distill(doc, { interactiveOnly: true })
  assert.ok(d2.elements.some(e => e.text === 'UpdatedOff'))

  // distill() text freshness with DOM_HOOKS on (text cached in skeleton, invalidated by HOOK_OP_TEXT)
  nw.configure({ DOM_HOOKS: true })
  const d3 = nw.distill(doc, { interactiveOnly: true })
  assert.ok(d3.elements.some(e => e.text === 'UpdatedOff'))
  const d3Cached = nw.distill(doc, { interactiveOnly: true })
  assert.ok(d3Cached.elements.some(e => e.text === 'UpdatedOff'))
  doc.getElementById('b1')!.firstChild!.nodeValue = 'UpdatedOn'
  const d4 = nw.distill(doc, { interactiveOnly: true })
  assert.ok(d4.elements.some(e => e.text === 'UpdatedOn'))
  ;(doc.getElementById('b1')!.firstChild as Text).appendData('!')
  const d5 = nw.distill(doc, { interactiveOnly: true })
  assert.ok(d5.elements.some(e => e.text === 'UpdatedOn!'))
  nw.configure({ DOM_HOOKS: false })
})

test('Wave 10–12 regressions: pure-tag tail append, bitset/bitsetUnion capacity growth, prepare() dynamic pseudos, and SelectorSet overflow classes', () => {
  // 1. Pure tag selector after tail append on a warmed SoA snapshot (>= 32 nodes)
  {
    const items = Array.from(
      { length: 40 },
      (_, i) => `<li id="i${i}">x</li>`,
    ).join('')
    const { doc, nw } = createDom(
      `<!doctype html><html><body><ul id="list">${items}</ul></body></html>`,
    )
    nw.configure({ DOM_HOOKS: true })
    for (let w = 0; w < 4; w++) {
      assert.equal(nw.select('li').length, 40)
    }
    const newLi = doc.createElement('li')
    newLi.id = 'i40'
    doc.getElementById('list')!.appendChild(newLi)
    const after = nw.select('li')
    assert.equal(after.length, 41)
    assert.equal(after[40], newLi)
    nw.configure({ DOM_HOOKS: false })
  }

  // 2. bitset and bitsetUnion plans across backing TypedArray capacity doubling
  {
    const items = Array.from(
      { length: 70 },
      (_, i) => `<div class="item" id="d${i}"></div>`,
    ).join('')
    const { doc, nw } = createDom(
      `<!doctype html><html><body><section id="s">${items}</section></body></html>`,
    )
    nw.configure({ DOM_HOOKS: true })
    for (let w = 0; w < 4; w++) {
      assert.equal(nw.select('div.item').length, 70)
      assert.equal(nw.select('div, section').length, 71)
    }
    const sec = doc.getElementById('s')!
    for (let i = 70; i < 140; i++) {
      const d = doc.createElement('div')
      d.className = 'item'
      d.id = `d${i}`
      sec.appendChild(d)
      if (i % 10 === 0) {
        assert.equal(nw.select('div.item').length, i + 1)
        assert.equal(nw.select('div, section').length, i + 2)
      }
    }
    assert.equal(nw.select('div.item').length, 140)
    assert.equal(nw.select('div, section').length, 141)
    nw.configure({ DOM_HOOKS: false })
  }

  // 3. nw.prepare() must not stale-cache dynamic pseudos (:focus) or form/designMode state
  {
    const { doc, nw } = createDom(
      '<!doctype html><html><body><input id="inp" type="text"><div id="d"></div></body></html>',
    )
    nw.configure({ DOM_HOOKS: true })
    for (let w = 0; w < 4; w++) {
      nw.select('div')
    }
    const qFocus = nw.prepare('input:focus')
    assert.deepEqual(qFocus.select(), [])
    const inp = doc.getElementById('inp') as HTMLInputElement
    inp.focus()
    assert.deepEqual(qFocus.select(), [inp])

    const qRw = nw.prepare('div:read-write')
    assert.deepEqual(qRw.select(), [])
    doc.designMode = 'on'
    assert.deepEqual(qRw.select(), [doc.getElementById('d')])
    doc.designMode = 'off'
    nw.configure({ DOM_HOOKS: false })
  }

  // 4. SelectorSet.matchElement / cascade must invalidate overflow-class tables (>= 60 classes)
  {
    const clsDefs = Array.from(
      { length: 66 },
      (_, i) => `<i class="c${i}"></i>`,
    ).join('')
    const { doc, nw } = createDom(
      `<!doctype html><html><body>${clsDefs}<section class="c65"><div id="wrap" class="c64 c65"><span id="t" class="c0"></span></div></section></body></html>`,
    )
    nw.configure({ DOM_HOOKS: true })
    const set = nw.compileSet(['div.c65 > span.c0'])
    const t = doc.getElementById('t')!
    const wrap = doc.getElementById('wrap')!
    assert.deepEqual(set.matchElement(t), [0])
    wrap.classList.remove('c65')
    assert.deepEqual(set.matchElement(t), [])
    wrap.classList.add('c65')
    assert.deepEqual(set.matchElement(t), [0])
    nw.configure({ DOM_HOOKS: false })
  }
})
