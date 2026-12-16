import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { test, type TestContext } from 'vitest'
import factory from '../../../../../dist/nwsapi.js'
import { getOrBuildSoaSnapshot } from '../../../../../src/core/cache/soa/snapshot.mts'
import { initializeApi } from '../../../../../src/core/initialize/api.mts'
import { initializeMatching } from '../../../../../src/core/initialize/matching.mts'
import { initializeRuntime } from '../../../../../src/core/initialize/runtime.mts'
import {
  computeStructuralSimHash,
  getOrCreateSnapSimHashCache,
} from '../../../../../src/core/inspect/simhash.mts'
import { createState } from '../../../../../src/core/state/create.mts'
import type {
  EngineGlobal,
  EngineState,
} from '../../../../../src/core/state/types.mts'

function createSourceEngine(window: unknown) {
  const engine = createState(
    window as EngineGlobal,
    factory as unknown as EngineState['Factory'],
  )
  initializeRuntime(engine)
  initializeMatching(engine)
  initializeApi(engine)
  engine.initialize(engine.doc)
  return engine
}

function createFixture(t: TestContext, html: string) {
  const { window } = new JSDOM(html)
  t.onTestFinished(() => window.close())
  return {
    window,
    document: window.document,
    nw: factory(window),
  }
}

test('Wave 24: toggling form attributes selectively evicts only dependent plans', t => {
  const { window, document } = createFixture(
    t,
    `<!doctype html><body>
      <main id="app">
        <div class="card"><span class="badge">One</span></div>
        <button id="btn" class="cta">Save</button>
        <input id="inp" type="text" value="hi" />
      </main>
    </body>`,
  )
  const engine = createSourceEngine(window)
  engine.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    engine.configure({ DOM_HOOKS: false })
  })

  // Warm SoA snapshot before caching query plans
  const snap = getOrBuildSoaSnapshot(engine, document)!
  engine.select('.card', document)
  engine.select('.badge', document)
  engine.select('button:disabled', document)
  const plans = snap.resolvedPlans as Map<string, unknown>
  assert.ok(plans.has('.card'))
  assert.ok(plans.has('.badge'))
  assert.ok(plans.has('button:disabled'))

  const btn = document.getElementById('btn')!
  btn.setAttribute('disabled', '')
  assert.equal(engine.select('button:disabled', document).length, 1)
  // Unrelated cached plans (.card, .badge) survive form attribute mutation
  assert.ok(plans.has('.card'))
  assert.ok(plans.has('.badge'))

  btn.removeAttribute('disabled')
  assert.equal(engine.select('button:disabled', document).length, 0)
  assert.ok(plans.has('.card'))
  assert.ok(plans.has('.badge'))
})

test('Wave 24: distillReadonly respects configGen invalidation under DOM_HOOKS', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body><main><button id="a">Click</button></main></body>`,
  )
  nw.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    nw.configure({ DOM_HOOKS: false })
  })

  const first = nw.distillReadonly(document)
  const second = nw.distillReadonly(document)
  assert.strictEqual(first, second)

  nw.configure({ IDS_DUPES: false })
  const third = nw.distillReadonly(document)
  assert.equal(third.distilledCount, first.distilledCount)
  assert.notStrictEqual(third, first)
})

test('Wave 25: cold distill handles connected ShadowRoot element scope and attributeless elements', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body><div id="host"></div><button id="dup">Light</button></body>`,
  )
  const host = document.getElementById('host')!
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `<section id="panel"><div><button id="dup">Shadow Btn</button></div><button>Plain</button></section>`

  const panel = shadow.getElementById('panel')!
  const res = nw.distill(panel, { interactiveOnly: true })
  assert.equal(res.distilledCount, 2)
  assert.equal(res.elements[0]!.selector, '#dup')
  assert.equal(res.elements[1]!.text, 'Plain')
  assert.equal(nw.select(res.elements[0]!.selector, panel).length, 1)
  assert.equal(nw.select(res.elements[1]!.selector, panel).length, 1)
})

test('Wave 25/26: dirty-slot incremental distillDiff updates text, disabled, aria-label, and form values', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <main id="app">
        <button id="save" aria-label="Save draft">Save</button>
        <input id="email" type="text" value="a@b.com" />
        <input id="agree" type="checkbox" />
        <div id="note" data-ping="0">Note</div>
      </main>
    </body>`,
  )
  nw.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    nw.configure({ DOM_HOOKS: false })
  })

  const d0 = nw.distillDiff(null, document)
  assert.equal(d0.fullReset, true)
  const mainRef = d0.elements!.find(e => e.tag === 'main')!.ref
  const saveRef = d0.elements!.find(e => e.tag === 'button')!.ref
  const emailRef = d0.elements!.find(
    e => e.tag === 'input' && e.type === 'text',
  )!.ref
  const agreeRef = d0.elements!.find(
    e => e.tag === 'input' && e.type === 'checkbox',
  )!.ref

  // Unchanged clean call
  const clean = nw.distillDiff(d0.cursor, document)
  assert.equal(clean.cursor, d0.cursor)
  assert.equal(clean.updated.length, 0)

  // Unrelated attribute mutation on non-distilled element → 0 updates
  document.getElementById('note')!.setAttribute('data-ping', '1')
  const noop = nw.distillDiff(d0.cursor, document)
  assert.equal(noop.updated.length, 0)
  assert.equal(noop.added.length, 0)
  assert.equal(noop.removed.length, 0)

  // Localized dirty-slot mutations: text + disabled + aria-label
  // (updates both button and ancestor <main> landmark text!)
  const save = document.getElementById('save')!
  save.textContent = 'Saving...'
  save.setAttribute('disabled', '')
  save.setAttribute('aria-label', 'Saving draft')
  const d1 = nw.distillDiff(d0.cursor, document)
  assert.equal(d1.fullReset, false)
  assert.equal(d1.added.length, 0)
  assert.equal(d1.removed.length, 0)
  assert.equal(d1.updated.length, 2)
  const savePatch = d1.updated.find(u => u.ref === saveRef)!
  const mainPatch = d1.updated.find(u => u.ref === mainRef)!
  assert.equal(savePatch.text, 'Saving...')
  assert.equal(savePatch.disabled, true)
  assert.equal(savePatch.label, 'Saving draft')
  assert.equal(mainPatch.text, 'Saving... Note')

  // Live form polling via cached formEntries[]
  const email = document.getElementById('email') as HTMLInputElement
  const agree = document.getElementById('agree') as HTMLInputElement
  email.value = 'new@b.com'
  agree.checked = true
  const d2 = nw.distillDiff(d1.cursor, document)
  assert.equal(d2.fullReset, false)
  assert.equal(d2.updated.length, 2)
  assert.deepEqual(
    d2.updated.map(u => [u.ref, u.value, u.checked]),
    [
      [emailRef, 'new@b.com', undefined],
      [agreeRef, undefined, true],
    ],
  )
})

test('Wave 25/26: lazy typed-array SimHash cache & heading memoization accelerate warm repairSelector', t => {
  const { window, document } = createFixture(
    t,
    `<!doctype html><body>
      <main id="app">
        <section class="card">
          <h2>Billing Summary</h2>
          <button data-testid="pay-now" class="btn-primary">Pay Now</button>
        </section>
        <section class="card">
          <h2>Shipping Details</h2>
          <button data-testid="edit-ship" class="btn-secondary">Edit</button>
        </section>
      </main>
    </body>`,
  )
  const engine = createSourceEngine(window)
  const payBtn = document.querySelector('[data-testid="pay-now"]')!
  const fp = computeStructuralSimHash(payBtn)

  // Warm snapshot and run Tier-2 SimHash repair twice
  const first = engine.Dom.repairSelector('.nonexistent-xyz', document, {
    fingerprint: fp,
  })
  assert.ok(first.length > 0)
  assert.ok(first[0]!.selector.includes('pay-now'))

  const snap = getOrBuildSoaSnapshot(engine, document)!
  const cache = getOrCreateSnapSimHashCache(snap)
  let validCount = 0
  for (let i = 0; i < cache.valid.length; i++) {
    if (cache.valid[i] === 1) {
      validCount++
    }
  }
  assert.ok(validCount >= 2)

  // Repeat call uses cached typed arrays and finds same top candidate
  const second = engine.Dom.repairSelector('.nonexistent-xyz', document, {
    fingerprint: fp,
  })
  assert.equal(second[0]!.selector, first[0]!.selector)
})

test('Wave 26: SelectorSet.recalc() uses RuleInvalidationIndex to recompute only dirty rules', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <main id="app">
        <div id="a" class="item"></div>
        <div id="b" class="item active"></div>
        <button id="btn" data-state="idle">Go</button>
      </main>
    </body>`,
  )
  nw.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    nw.configure({ DOM_HOOKS: false })
  })

  const rules: string[] = [
    '.active',
    'button[data-state="busy"]',
    'span.added-tag',
  ]
  for (let i = 0; i < 40; i++) {
    rules.push(`.unrelated-${i}`)
  }
  const set = nw.compileSet(rules)

  // Baseline recalc evaluates all rules
  const r0 = set.recalc(document)
  assert.equal(r0.recomputedRuleCount, rules.length)
  assert.equal(r0.matches[0]!.length, 1)
  assert.equal(r0.matches[1]!.length, 0)

  // Clean recalc does zero recomputation
  const rClean = set.recalc(document)
  assert.equal(rClean.changed, false)
  assert.equal(rClean.recomputedRuleCount, 0)

  // Single class toggle invalidates ONLY rule 0 (.active), NOT all 43 rules!
  const a = document.getElementById('a')!
  a.classList.add('active')
  const r1 = set.recalc(document)
  assert.equal(r1.changed, true)
  assert.deepEqual(r1.dirtyRules, [0])
  assert.equal(r1.recomputedRuleCount, 1)
  assert.deepEqual(r1.addedByRule.get(0), [a])
  assert.equal(r1.matches[0]!.length, 2)

  // Single attribute change invalidates ONLY rule 1 (button[data-state="busy"])
  const btn = document.getElementById('btn')!
  btn.setAttribute('data-state', 'busy')
  const r2 = set.recalc(document)
  assert.equal(r2.changed, true)
  assert.deepEqual(r2.dirtyRules, [1])
  assert.equal(r2.recomputedRuleCount, 1)
  assert.deepEqual(r2.addedByRule.get(1), [btn])

  // Adding a new element invalidates only matching tag/class rules
  const span = document.createElement('span')
  span.className = 'added-tag'
  document.getElementById('app')!.appendChild(span)
  const r3 = set.recalc(document)
  assert.equal(r3.changed, true)
  assert.ok(r3.recomputedRuleCount < rules.length)
  assert.deepEqual(r3.addedByRule.get(2), [span])
})

test('Wave 26: nw.watchSet() delivers incremental per-rule diffs under DOM_HOOKS and MutationObserver', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <ul id="list"><li id="x" class="row">One</li><li id="y" class="row">Two</li></ul>
    </body>`,
  )
  const changes: Array<{
    dirtyRules: number[]
    added: number
    removed: number
  }> = []
  const handle = nw.watchSet(
    ['.selected', '.pinned', '.other'],
    change => {
      changes.push({
        dirtyRules: change.dirtyRules,
        added: change.addedByRule.get(0)?.length ?? 0,
        removed: change.removedByRule.get(0)?.length ?? 0,
      })
    },
    document,
  )
  t.onTestFinished(() => handle.disconnect())

  const x = document.getElementById('x')!
  x.classList.add('selected')
  handle.flush()
  assert.equal(changes.length, 1)
  assert.equal(changes[0]!.added, 1)
  assert.equal(changes[0]!.removed, 0)

  x.classList.remove('selected')
  handle.flush()
  assert.equal(changes.length, 2)
  assert.equal(changes[1]!.added, 0)
  assert.equal(changes[1]!.removed, 1)

  handle.disconnect()
  x.classList.add('selected')
  handle.flush()
  assert.equal(changes.length, 2)
})

test('Wave 26: single-pass getAttrIndexWithValues and elem-cache CoW preserve readonly safety', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <section id="s1">
        <a data-env="prod" href="https://a.test">A</a>
        <a data-env="stage" href="https://b.test">B</a>
        <span>NoAttrs</span>
      </section>
    </body>`,
  )
  const s1 = document.getElementById('s1')!
  assert.equal(nw.select('[data-env="prod"]', s1).length, 1)
  assert.equal(nw.select('[data-env^="st"]', s1).length, 1)
  assert.equal(nw.select('[href$=".test"]', s1).length, 2)

  // Readonly elem-cache miss followed by mutable select() must not alias cached array
  const ro = nw.selectReadonly('a[data-env]', s1)
  assert.equal(ro.length, 2)
  const mut = nw.select('a[data-env]', s1) as Element[]
  assert.equal(mut.length, 2)
  mut.pop()
  assert.equal(nw.selectReadonly('a[data-env]', s1).length, 2)
})

test('Wave 26 regression: SelectorSet ownPlans evict cleanly with null resolvedPlans, >8 inserts, new tags/classes, and Euler edits', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <ul id="list"><li class="item">0</li></ul>
      <div id="mid"><p class="a">1</p></div>
    </body>`,
  )
  // No prior nw.select() call: snap.resolvedPlans starts null.
  const set = nw.compileSet(['li.item', 'p.a', 'article.brandnew'])
  assert.deepEqual(
    set.matchAll().matches.map(m => m.length),
    [1, 1, 0],
  )

  // Single tail append when snap.resolvedPlans === null
  const p2 = document.createElement('p')
  p2.className = 'a'
  document.getElementById('mid')!.appendChild(p2)
  assert.deepEqual(
    set.matchAll().matches.map(m => m.length),
    [1, 2, 0],
  )

  // >8 inserts + brand-new tag & class (hits tail-splice fallback path)
  const list = document.getElementById('list')!
  for (let i = 0; i < 10; i++) {
    const li = document.createElement('li')
    li.className = 'item'
    list.appendChild(li)
  }
  const art = document.createElement('article')
  art.className = 'brandnew'
  document.body.appendChild(art)
  assert.deepEqual(
    set.matchAll().matches.map(m => m.length),
    [11, 2, 1],
  )

  // Mid-tree Euler insert + removal must also tombstone ownPlans
  const mid = document.getElementById('mid')!
  const p0 = document.createElement('p')
  p0.className = 'a'
  mid.insertBefore(p0, mid.firstChild)
  assert.deepEqual(
    set.matchAll().matches.map(m => m.length),
    [11, 3, 1],
  )
  p0.remove()
  assert.deepEqual(
    set.matchAll().matches.map(m => m.length),
    [11, 2, 1],
  )
})

test('Wave 26 regression: RuleInvalidationIndex invalidates escaped and wild attributes on recalc()', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body><div id="t"></div></body>`,
  )
  nw.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    nw.configure({ DOM_HOOKS: false })
  })

  const set = nw.compileSet(['[data\\-x="1"]', '.unrelated'])
  const r0 = set.recalc(document)
  assert.equal(r0.matches[0]!.length, 0)

  const target = document.getElementById('t')!
  target.setAttribute('data-x', '1')
  const r1 = set.recalc(document)
  assert.equal(r1.changed, true)
  assert.deepEqual(r1.dirtyRules, [0])
  assert.deepEqual(r1.addedByRule.get(0), [target])
  assert.equal(r1.matches[0]!.length, 1)
})

test('Wave 25/26 regression: distillDiff advances version on no-op and refreshes warm [aria-label] selector changes', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <div id="wrap">
        <button aria-label="Save">Icon</button>
        <button aria-label="Cancel">Icon</button>
      </div>
    </body>`,
  )
  // Warm snapshot so single-selector picks button[aria-label="Save"]
  nw.select('button', document)
  nw.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    nw.configure({ DOM_HOOKS: false })
  })

  const d0 = nw.distillDiff(null, document)
  assert.equal(d0.fullReset, true)
  const firstBtn = document.querySelector('button')!

  // Burst >32 irrelevant mutations followed by no-op diff should not drift
  const wrap = document.getElementById('wrap')!
  for (let i = 0; i < 40; i++) {
    wrap.setAttribute('data-noise', String(i))
    const noop = nw.distillDiff(d0.cursor, document)
    assert.equal(noop.updated.length, 0)
  }

  // Mutating aria-label when cached selector references aria-label must update selector too
  firstBtn.setAttribute('aria-label', 'Submit')
  const d1 = nw.distillDiff(d0.cursor, document)
  assert.equal(d1.fullReset, false)
  assert.equal(d1.updated.length, 1)
  assert.equal(d1.updated[0]!.label, 'Submit')
  if (d0.elements![0]!.selector.includes('aria-label')) {
    assert.ok(d1.updated[0]!.selector?.includes('Submit'))
  }
})
