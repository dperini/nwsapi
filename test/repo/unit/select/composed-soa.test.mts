import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import factory from '../../../../dist/nwsapi.js'
import {
  disposeComposedSnapshot,
  getComposedObserverCount,
  getComposedSoaSnapshot,
} from '../../../../src/core/cache/soa/composed.mts'

function buildNestedShadowDom() {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="light-wrap"><button id="light-btn">Light</button><my-app id="app"><span slot="title" id="slotted-title">Projected Title</span></my-app><div hidden id="hidden-host"></div></div></body></html>',
  )
  const doc = dom.window.document
  const app = doc.getElementById('app')!
  const appSr = app.attachShadow({ mode: 'open' })
  appSr.innerHTML =
    '<section class="shell"><header><slot name="title"></slot></header><my-card id="card"></my-card><button class="app-btn" data-testid="app-action">App Action</button></section>'

  const card = appSr.getElementById('card')!
  const cardSr = card.attachShadow({ mode: 'open' })
  cardSr.innerHTML =
    '<div class="card-body"><input type="text" aria-label="Email" name="email"><button class="save" data-arrow=">>>">Save</button></div>'

  const hiddenHost = doc.getElementById('hidden-host')!
  const hiddenSr = hiddenHost.attachShadow({ mode: 'open' })
  hiddenSr.innerHTML = '<button id="secret-btn">Hidden</button>'

  return { dom, doc, app, appSr, card, cardSr }
}

test('ComposedSoaSnapshot packs document + nested open ShadowRoots with slot composedParentIdx and ONE MutationObserver', () => {
  const { doc, app, appSr, card, cardSr } = buildNestedShadowDom()
  const snap = getComposedSoaSnapshot(doc)

  expect(snap.hasShadowRoots).toBe(true)
  expect(getComposedObserverCount(doc)).toBe(1)

  const appIdx = snap.nodeToIdx.get(app)!
  const cardIdx = snap.nodeToIdx.get(card)!
  const saveBtn = cardSr.querySelector('button.save')!
  const saveIdx = snap.nodeToIdx.get(saveBtn)!
  const slotEl = appSr.querySelector('slot[name="title"]')!
  const slotIdx = snap.nodeToIdx.get(slotEl)!
  const slottedTitle = doc.getElementById('slotted-title')!
  const slottedIdx = snap.nodeToIdx.get(slottedTitle)!

  expect(snap.treeId[appIdx]).toBe(0)
  expect(snap.treeId[cardIdx]).toBeGreaterThan(0)
  expect(snap.treeId[saveIdx]).toBeGreaterThan(snap.treeId[cardIdx]!)
  expect(snap.shadowHostIdx[cardIdx]).toBe(appIdx)
  expect(snap.shadowHostIdx[saveIdx]).toBe(cardIdx)
  // Shadow subtree interval encloses nested shadow descendants
  expect(saveIdx).toBeGreaterThan(appIdx)
  expect(saveIdx).toBeLessThan(snap.shadowSubtreeEnd[appIdx]!)
  // Assigned light-DOM element points to its <slot> via composedParentIdx
  expect(snap.composedParentIdx[slottedIdx]).toBe(slotIdx)

  // Dynamically attaching 20 more shadow roots STILL uses ONE shared observer
  // and auto-invalidates via Element.prototype.attachShadow hook!
  for (let i = 0; i < 20; i++) {
    const host = doc.createElement('my-chip')
    doc.body.appendChild(host)
    const sr = host.attachShadow({ mode: 'open' })
    sr.innerHTML = `<span class="chip-label">Chip ${i}</span>`
  }
  const snap2 = getComposedSoaSnapshot(doc)
  expect(snap2).not.toBe(snap)
  expect(getComposedObserverCount(doc)).toBe(1)
  expect(snap2.treeRoots.length).toBeGreaterThanOrEqual(24)

  disposeComposedSnapshot(doc)
})

test('nw.selectDeep / nw.firstDeep pierce nested ShadowRoots via >>> while nw.select preserves encapsulation', () => {
  const { dom, doc, cardSr } = buildNestedShadowDom()
  const nw = factory(dom.window)

  // Standard select MUST NOT pierce into ShadowRoots.
  expect(nw.select('button.save')).toEqual([])
  expect(nw.first('button.save')).toBeNull()

  // Deep select with >>> crosses 2 shadow boundaries.
  const saveBtn = cardSr.querySelector('button.save')!
  expect(nw.firstDeep('#app >>> #card >>> button.save')).toBe(saveBtn)
  expect(nw.selectDeep('my-app >>> my-card >>> .card-body > button')).toEqual([
    saveBtn,
  ])

  // Quoted >>> inside an attribute selector is NOT split as a combinator.
  expect(nw.firstDeep('#app >>> [data-arrow=">>>"]')).toBe(saveBtn)

  // Comma-separated deep selector list preserves composed preorder (#card precedes .app-btn) and dedupes.
  const combo = nw.selectDeep(
    '#light-btn, #app >>> .app-btn, #app >>> #card >>> button.save',
  )
  expect(combo.map(el => el.textContent)).toEqual([
    'Light',
    'Save',
    'App Action',
  ])

  // Deep query without >>> finds all matching buttons across light + open shadow trees.
  const allButtons = nw.selectDeep('button')
  expect(allButtons.length).toBe(4)

  disposeComposedSnapshot(doc)
})

test('nw.distill({ pierceShadow: true }) emits >>> selectors that round-trip via nw.firstDeep', () => {
  const { dom, doc } = buildNestedShadowDom()
  const nw = factory(dom.window)

  const res = nw.distill(doc, { pierceShadow: true, interactiveOnly: true })
  const texts = res.elements.map(e => e.text || e.label)
  expect(texts).toContain('Light')
  expect(texts).toContain('App Action')
  expect(texts).toContain('Email')
  expect(texts).toContain('Save')
  // Hidden shadow host and its shadow subtree must be skipped!
  expect(texts).not.toContain('Hidden')

  const saveEntry = res.elements.find(e => e.text === 'Save')!
  expect(saveEntry.selector).toContain('>>>')
  expect(nw.firstDeep(saveEntry.selector)?.textContent).toBe('Save')

  disposeComposedSnapshot(doc)
})

test('nw.locator() plans unified light & shadow-piercing queries with role, label, testId, chaining, and filters', () => {
  const { dom, doc, cardSr } = buildNestedShadowDom()
  const nw = factory(dom.window)

  const saveLoc = nw.locator('#app >>> #card').locator({
    role: 'button',
    text: 'Save',
    pierceShadow: true,
  })
  expect(saveLoc.count()).toBe(1)
  expect(saveLoc.first()).toBe(cardSr.querySelector('button.save'))
  expect(saveLoc.describe().pierceShadow).toBe(true)

  const emailLoc = nw.locator({ label: 'Email', pierceShadow: true })
  expect(emailLoc.first()?.getAttribute('name')).toBe('email')

  const testIdLoc = nw.locator({ testId: 'app-action', pierceShadow: true })
  expect(testIdLoc.first()?.textContent).toBe('App Action')

  const visibleButtons = nw
    .locator({ role: 'button', pierceShadow: true })
    .filter({ visible: true })
  expect(visibleButtons.count()).toBe(3)
  expect(visibleButtons.nth(-1)?.textContent).toBe('App Action')

  disposeComposedSnapshot(doc)
})

test('slot projection >>> queries, ShadowRoot-scoped distill, duplicate-ID roundtrip, and locator has/testId/slot visibility', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <my-card id="card"><button id="slotted-btn" slot="act">Slotted</button></my-card>
    <div class="box"><button>Cancel</button></div>
    <div class="box"><button>Save</button></div>
    <button data-testid="other">Other</button>
    <button data-testid="target">Target</button>
    <div id="dup-wrap"><button id="dup">First</button><button id="dup">Second</button></div>
  </body></html>`)
  const doc = dom.window.document
  const card = doc.getElementById('card')!
  const sr = card.attachShadow({ mode: 'open' })
  sr.innerHTML =
    '<div class="wrap" hidden><slot name="act"></slot></div><div class="inner"><button id="inner-btn">Inner</button></div>'
  const nw = factory(dom.window)

  // Slotted light-DOM child is a composed descendant of shadow wrapper & slot.
  const slottedBtn = doc.getElementById('slotted-btn')!
  expect(nw.selectDeep('.wrap >>> #slotted-btn')).toEqual([slottedBtn])
  expect(nw.firstDeep('slot[name="act"] >>> #slotted-btn')).toBe(slottedBtn)

  // Light-DOM element projected into a hidden shadow wrapper is hidden in composed visibility.
  expect(nw.locator('#slotted-btn').filter({ visible: true }).count()).toBe(0)
  expect(nw.locator('#slotted-btn').filter({ visible: false }).count()).toBe(1)

  // filter({ has: Locator }) evaluates full role/text/filter steps, not just '*'.
  const saveBox = nw
    .locator('.box')
    .filter({ has: nw.locator({ role: 'button', text: 'Save' }) })
  expect(saveBox.count()).toBe(1)
  expect(saveBox.first()?.textContent).toBe('Save')

  // Combining selector + testId enforces BOTH constraints.
  const targetBtn = nw.locator({ selector: 'button', testId: 'target' })
  expect(targetBtn.count()).toBe(1)
  expect(targetBtn.first()?.textContent).toBe('Target')

  // ShadowRoot-scoped distill({ pierceShadow: true }) emits selectors scoped to that ShadowRoot.
  const srDistill = nw.distill(sr, {
    pierceShadow: true,
    interactiveOnly: true,
  })
  expect(srDistill.elements.length).toBe(1)
  expect(nw.firstDeep(srDistill.elements[0]!.selector, sr)?.id).toBe(
    'inner-btn',
  )

  // Duplicate IDs fall back to structural :nth-child paths so every distilled element round-trips.
  const dupWrap = doc.getElementById('dup-wrap')!
  const dupDistill = nw.distill(dupWrap, {
    pierceShadow: true,
    interactiveOnly: true,
  })
  expect(dupDistill.elements.length).toBe(2)
  expect(
    nw.firstDeep(dupDistill.elements[0]!.selector, dupWrap)?.textContent,
  ).toBe('First')
  expect(
    nw.firstDeep(dupDistill.elements[1]!.selector, dupWrap)?.textContent,
  ).toBe('Second')

  disposeComposedSnapshot(doc)
})
