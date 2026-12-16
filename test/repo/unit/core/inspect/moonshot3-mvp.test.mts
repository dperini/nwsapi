import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { JSDOM } from 'jsdom'
import factory from '../../../../../dist/nwsapi.js'
import { getReadySoaSnapshotIfReady } from '../../../../../src/core/cache/soa/snapshot.mts'
import { initializeApi } from '../../../../../src/core/initialize/api.mts'
import { initializeMatching } from '../../../../../src/core/initialize/matching.mts'
import { initializeRuntime } from '../../../../../src/core/initialize/runtime.mts'
import {
  computeStructuralSimHash,
  hammingDistance64,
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

test('distillFromDom skips descendants of hidden elements on cold Document, detached Element, DocumentFragment, and hidden-ancestor scope', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <main id="app">
        <div hidden>
          <section>
            <button id="h-btn">Hidden Attr Button</button>
            <a href="/hidden">Hidden Attr Link</a>
          </section>
        </div>
        <div aria-hidden="true">
          <form><input id="h-inp" type="text" placeholder="Hidden Aria" /></form>
        </div>
        <div style="display: none">
          <button id="h-style">Hidden Style Button</button>
        </div>
        <div id="vis-wrap" style="visibility: hidden">
          <section id="inside-hidden">
            <button id="h-vis">Hidden Vis Descendant</button>
          </section>
        </div>
        <section id="visible">
          <button id="ok-btn">Visible Action</button>
          <a href="/ok">Visible Link</a>
        </section>
      </main>
    </body>`,
  )

  // Cold Document path (no SoA snapshot warmed yet)
  const cold = nw.distill(document, { interactiveOnly: true })
  assert.deepEqual(
    cold.elements.map(e => e.text),
    ['Visible Action', 'Visible Link'],
  )
  for (const item of cold.elements) {
    assert.equal(nw.select(item.selector, document).length, 1)
  }

  // Scope whose ancestor is hidden must yield 0 elements
  const insideHidden = nw.distill(document.getElementById('inside-hidden')!, {
    interactiveOnly: true,
  })
  assert.equal(insideHidden.distilledCount, 0)

  // Detached Element with hidden subtree
  const detached = document.createElement('div')
  detached.innerHTML =
    '<div hidden><button id="d-hide">No</button></div><button id="d-show">Yes</button>'
  const detRes = nw.distill(detached, { interactiveOnly: true })
  assert.deepEqual(
    detRes.elements.map(e => e.text),
    ['Yes'],
  )
  assert.equal(detRes.elements[0]!.selector, '#d-show')

  // DocumentFragment with hidden subtree
  const frag = document.createDocumentFragment()
  const wrap = document.createElement('div')
  wrap.setAttribute('aria-hidden', 'true')
  wrap.innerHTML = '<button>Secret</button>'
  const shown = document.createElement('button')
  shown.id = 'f-ok'
  shown.textContent = 'FragOk'
  frag.append(wrap, shown)
  const fragRes = nw.distill(frag, { interactiveOnly: true })
  assert.deepEqual(
    fragRes.elements.map(e => e.text),
    ['FragOk'],
  )
  assert.equal(fragRes.elements[0]!.selector, '#f-ok')
})

test('resolveDistillSnap preserves Euler mode after mid-tree edits instead of calling compactEulerToDense', t => {
  const items = Array.from(
    { length: 40 },
    (_, i) => `<li id="r${i}"><button id="b${i}">Btn ${i}</button></li>`,
  ).join('')
  const { window, document } = createFixture(
    t,
    `<!doctype html><body><main id="app"><ul id="list">${items}</ul></main></body>`,
  )
  const engine = createSourceEngine(window)
  const nw = engine.Dom
  nw.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    nw.configure({ DOM_HOOKS: false })
  })

  // Warm SoA snapshot
  assert.equal(nw.count('button', document), 40)
  assert.equal(nw.count('button', document), 40)

  // Perform a mid-tree insert to enter Euler mode (isDenseOrdered === false)
  const list = document.getElementById('list')!
  const inserted = document.createElement('li')
  inserted.id = 'mid'
  inserted.innerHTML = '<button id="b-mid">Mid Btn</button>'
  list.insertBefore(inserted, document.getElementById('r10')!)

  // Force snapshot sync so Euler mode is active
  assert.equal(nw.count('button', document), 41)

  const snap = getReadySoaSnapshotIfReady(engine, document)
  assert.ok(snap, 'expected warmed SoA snapshot')
  assert.equal(
    snap.isDenseOrdered,
    false,
    'expected Euler mode after mid-tree insert',
  )

  const distilled = nw.distill(document, { interactiveOnly: true })
  assert.equal(distilled.distilledCount, 41)
  assert.equal(distilled.elements[10]!.text, 'Mid Btn')
  assert.equal(
    snap.isDenseOrdered,
    false,
    'distill() must preserve Euler mode without compactEulerToDense()',
  )
  for (const item of distilled.elements) {
    assert.equal(nw.select(item.selector, document).length, 1)
  }

  const diff1 = nw.distillDiff(null, document, { interactiveOnly: true })
  assert.equal(diff1.fullReset, true)
  assert.equal(diff1.distilledCount, 41)
  assert.equal(
    snap.isDenseOrdered,
    false,
    'distillDiff() must preserve Euler mode',
  )
})

test('watch.mts skips unrelated class and attribute mutations in O(1) via SoaMutationSummary under DOM_HOOKS', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <main id="app">
        <button id="b1" class="btn">One</button>
        <button id="b2" class="btn">Two</button>
      </main>
    </body>`,
  )
  nw.configure({ DOM_HOOKS: true })
  t.onTestFinished(() => {
    nw.configure({ DOM_HOOKS: false })
  })

  // Warm snapshot & disconnect MutationObserver (DOM_HOOKS mode)
  assert.equal(nw.count('button.btn', document), 2)
  assert.equal(nw.count('button.btn', document), 2)

  const events: Array<{ added: string[]; removed: string[] }> = []
  const handle = nw.watch(
    'button.btn.active',
    change => {
      events.push({
        added: change.added.map(e => e.id),
        removed: change.removed.map(e => e.id),
      })
    },
    document,
  )

  const b1 = document.getElementById('b1')!
  const b2 = document.getElementById('b2')!

  // Unrelated class toggle under DOM_HOOKS -> skipped in O(1)
  b1.classList.add('hover-only')
  handle.flush()
  assert.equal(events.length, 0)
  assert.equal(handle.stats().evaluations, 1)
  assert.equal(handle.stats().skipped, 1)

  // Unrelated attribute mutation under DOM_HOOKS -> skipped in O(1)
  b2.setAttribute('data-tick', '42')
  handle.flush()
  assert.equal(events.length, 0)
  assert.equal(handle.stats().evaluations, 1)
  assert.equal(handle.stats().skipped, 2)

  // Relevant class toggle fires accurately
  b1.classList.add('active')
  handle.flush()
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { added: ['b1'], removed: [] })
  assert.equal(handle.stats().evaluations, 2)

  b1.classList.remove('active')
  handle.flush()
  assert.equal(events.length, 2)
  assert.deepEqual(events[1], { added: [], removed: ['b1'] })

  // Multi-watcher DOM_HOOKS: both watchers must continue skipping across
  // consecutive unrelated mutations instead of losing summary after batch #1
  const events2: string[] = []
  const handle2 = nw.watch(
    'button.btn.selected',
    change => {
      events2.push(...change.added.map(e => e.id))
    },
    document,
  )
  const evalsBefore1 = handle.stats().evaluations
  const skippedBefore1 = handle.stats().skipped
  const evalsBefore2 = handle2.stats().evaluations
  const skippedBefore2 = handle2.stats().skipped

  b1.classList.add('u1')
  handle.flush()
  handle2.flush()
  b2.classList.add('u2')
  handle.flush()
  handle2.flush()
  b1.setAttribute('data-other', '1')
  handle.flush()
  handle2.flush()

  assert.equal(handle.stats().evaluations, evalsBefore1)
  assert.equal(handle.stats().skipped, skippedBefore1 + 3)
  assert.equal(handle2.stats().evaluations, evalsBefore2)
  assert.equal(handle2.stats().skipped, skippedBefore2 + 3)

  b2.classList.add('selected')
  handle.flush()
  handle2.flush()
  assert.equal(handle.stats().evaluations, evalsBefore1)
  assert.deepEqual(events2, ['b2'])

  handle2.disconnect()
  handle.disconnect()
})

test('cold distill() fast path aborts early at maxElements without building a SoA snapshot', t => {
  const rows = Array.from(
    { length: 400 },
    (_, i) =>
      `<div class="row"><span>Row ${i}</span><button class="act">Act ${i}</button></div>`,
  ).join('')
  const { window, document } = createFixture(
    t,
    `<!doctype html><body><main>${rows}</main></body>`,
  )
  const engine = createSourceEngine(window)
  const nw = engine.Dom

  // Cold call with maxElements=10 must stop early without constructing a SoA snapshot
  const res = nw.distill(document, { interactiveOnly: true, maxElements: 10 })
  assert.equal(
    getReadySoaSnapshotIfReady(engine, document),
    undefined,
    'cold distill() must not build a full SoA snapshot',
  )
  assert.equal(res.distilledCount, 10)
  assert.ok(
    res.totalElements < 100,
    `Expected early abort (<100 visited), got ${res.totalElements}`,
  )
  for (let i = 0; i < res.elements.length; i++) {
    const item = res.elements[i]!
    assert.equal(item.text, `Act ${i}`)
    const hits = nw.select(item.selector, document)
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.textContent, `Act ${i}`)
  }
})

test('distillDiff() tracks stable refs, form .value/.checked polling, sparse deltas, characterData, and high-churn fullReset', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <main id="app">
        <form id="f">
          <input id="email" type="email" value="a@b.com" />
          <input id="agree" type="checkbox" />
          <button id="save">Save</button>
          <button id="cancel">Cancel</button>
          <a id="help" href="/help">Help</a>
        </form>
      </main>
    </body>`,
  )

  // Turn 1: initial fullReset with stable refs
  const t1 = nw.distillDiff(null, document, { interactiveOnly: true })
  assert.equal(t1.fullReset, true)
  assert.equal(t1.distilledCount, 5)
  assert.ok(t1.elements && t1.elements.length === 5)
  const emailRef = t1.elements!.find(e => e.type === 'email')!.ref
  const agreeRef = t1.elements!.find(e => e.type === 'checkbox')!.ref
  const saveRef = t1.elements!.find(e => e.text === 'Save')!.ref
  const cancelRef = t1.elements!.find(e => e.text === 'Cancel')!.ref

  // Turn 2: no mutations -> empty delta, same cursor
  const t2 = nw.distillDiff(t1.cursor, document, { interactiveOnly: true })
  assert.equal(t2.fullReset, false)
  assert.equal(t2.added.length, 0)
  assert.equal(t2.removed.length, 0)
  assert.equal(t2.updated.length, 0)

  // Turn 3: form .value and .checked property updates without DOM attribute mutation
  const emailEl = document.getElementById('email') as HTMLInputElement
  const agreeEl = document.getElementById('agree') as HTMLInputElement
  emailEl.value = 'new@example.com'
  agreeEl.checked = true
  const t3 = nw.distillDiff(t2.cursor, document, { interactiveOnly: true })
  assert.equal(t3.fullReset, false)
  assert.equal(t3.added.length, 0)
  assert.equal(t3.removed.length, 0)
  assert.deepEqual(t3.updated, [
    { ref: emailRef, value: 'new@example.com' },
    { ref: agreeRef, checked: true },
  ])

  // Turn 4: characterData text change + adding 1 button + hiding 1 button
  document.getElementById('save')!.firstChild!.nodeValue = 'Saved!'
  document.getElementById('cancel')!.setAttribute('hidden', '')
  const extra = document.createElement('button')
  extra.id = 'extra'
  extra.textContent = 'Extra'
  document.getElementById('f')!.appendChild(extra)

  const t4 = nw.distillDiff(t3.cursor, document, { interactiveOnly: true })
  assert.equal(t4.fullReset, false)
  assert.equal(t4.added.length, 1)
  assert.equal(t4.added[0]!.text, 'Extra')
  assert.deepEqual(t4.removed, [cancelRef])
  assert.ok(t4.updated.some(u => u.ref === saveRef && u.text === 'Saved!'))

  // Turn 5: > 60% churn triggers fullReset while preserving stable refs for surviving nodes
  document.getElementById('f')!.innerHTML =
    '<button id="n1">N1</button><button id="n2">N2</button><button id="n3">N3</button><button id="n4">N4</button>'
  const t5 = nw.distillDiff(t4.cursor, document, { interactiveOnly: true })
  assert.equal(t5.fullReset, true)
  assert.equal(t5.distilledCount, 4)
  assert.ok(t5.elements && t5.elements.length === 4)
})

test('nwsapi_distill_diff WebMCP tool executes initial and incremental turns', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body><main><button id="b1">Go</button><button id="b2">Stop</button></main></body>`,
  )
  const tools = nw.createWebMcpTools(document)
  const diffTool = tools.find(tool => tool.name === 'nwsapi_distill_diff')
  assert.ok(diffTool)

  const first = diffTool.execute({ interactiveOnly: true }) as {
    cursor: string
    fullReset: boolean
    elements: Array<{ ref: string; text: string }>
  }
  assert.equal(first.fullReset, true)
  assert.equal(first.elements.length, 2)

  document.getElementById('b1')!.setAttribute('disabled', '')
  const second = diffTool.execute({
    cursor: first.cursor,
    interactiveOnly: true,
  }) as {
    fullReset: boolean
    updated: Array<{ ref: string; disabled?: boolean }>
  }
  assert.equal(second.fullReset, false)
  assert.equal(second.updated.length, 1)
  assert.equal(second.updated[0]!.ref, first.elements[0]!.ref)
  assert.equal(second.updated[0]!.disabled, true)
})

test('64-bit Structural SimHash Tier-2 repairSelector() self-heals completely renamed hashed classes', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><body>
      <main>
        <section class="card">
          <h2>Billing Summary</h2>
          <form>
            <input type="text" name="coupon" placeholder="Promo code" />
            <button id="old-checkout" class="btn_a1b2c3 primary" data-testid="checkout-cta">Complete Order</button>
          </form>
        </section>
        <section class="card">
          <h2>Newsletter</h2>
          <form>
            <input type="email" name="email" placeholder="Email" />
            <button id="sub-btn" class="btn_998877">Subscribe</button>
          </form>
        </section>
      </main>
    </body>`,
  )

  const original = document.getElementById('old-checkout')!
  const fp = computeStructuralSimHash(original)
  assert.equal(hammingDistance64(fp.lo, fp.hi, fp.lo, fp.hi), 0)

  // Completely replace ID and hashed CSS-in-JS class so Tier-1 Levenshtein repair cannot match
  original.id = 'totally-different-id-999'
  original.className = 'css-zz9988 primary'

  const tier1Only = nw.repairSelector('#old-checkout.btn_a1b2c3', document)
  assert.equal(tier1Only.length, 0)

  const healed = nw.repairSelector('#old-checkout.btn_a1b2c3', document, {
    fingerprint: fp,
  })
  assert.ok(healed.length >= 1)
  assert.ok(healed[0]!.reason.includes('Structural SimHash'))
  assert.ok(healed[0]!.distance <= 14)
  assert.deepEqual(Array.from(nw.select(healed[0]!.selector, document)), [
    original,
  ])

  // Tag rename (button -> a) when other <button> elements still exist in DOM
  const renamed = document.createElement('a')
  renamed.id = 'renamed-link-cta'
  renamed.className = 'css-qq1122 primary'
  renamed.setAttribute('data-testid', 'checkout-cta')
  renamed.setAttribute('href', '/checkout')
  renamed.textContent = 'Complete Order'
  original.replaceWith(renamed)

  const healedTagRename = nw.repairSelector(
    '#old-checkout.btn_a1b2c3',
    document,
    {
      fingerprint: fp,
    },
  )
  assert.ok(healedTagRename.length >= 1)
  assert.ok(healedTagRename[0]!.distance <= 14)
  assert.deepEqual(
    Array.from(nw.select(healedTagRename[0]!.selector, document)),
    [renamed],
  )
})
