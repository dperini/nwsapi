import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { JSDOM } from 'jsdom'
import factory from '../../../dist/nwsapi.js'

function createFixture(t: TestContext) {
  const { window } = new JSDOM(`
    <main id="main-header">
      <nav aria-label="Primary">
        <a href="/docs" class="nav-link">Docs</a>
        <a href="/blog" class="nav-link" hidden>Hidden Link</a>
      </nav>
      <form>
        <input id=":r0:" type="email" data-testid="email-input" placeholder="Email" />
        <button id="submit-btn" class="btn btn-primary">Submit</button>
        <button class="btn btn-secondary">Cancel</button>
      </form>
      <ul class="items">
        <li class="row">Alpha</li>
        <li class="row">Beta</li>
        <li class="row">Gamma</li>
      </ul>
    </main>
  `)
  t.onTestFinished(() => window.close())
  return {
    document: window.document,
    nw: factory(window),
  }
}

test('explain() reports pruning funnel, specificity, hints, and fuzzy repairs', t => {
  const { document, nw } = createFixture(t)

  const plan = nw.explain('main#main-header button.btn-primary', document)
  assert.equal(plan.valid, true)
  assert.equal(plan.strategy, 'class-bucket')
  assert.deepEqual(plan.specificity, [1, 1, 2])
  assert.equal(plan.matchCount, 1)
  assert.ok(plan.stages.length >= 3)
  assert.equal(plan.stages[0]!.stage, 'dom')
  assert.equal(plan.stages[1]!.stage, 'posting-list')

  // Typo triggers fuzzy auto-repair
  const typo = nw.explain('button.btn-primry', document)
  assert.equal(typo.valid, true)
  assert.equal(typo.matchCount, 0)
  assert.ok(typo.repairs.length >= 1)
  assert.equal(typo.repairs[0]!.selector, 'button.btn-primary')
  assert.equal(typo.repairs[0]!.matchCount, 1)

  // Invalid syntax returns structured invalid explanation
  const bad = nw.explain('div..foo', document)
  assert.equal(bad.valid, false)
  assert.equal(bad.strategy, 'invalid')
  assert.ok(bad.error)
})

test('minimalSelector() synthesizes unique stable selectors avoiding volatile IDs', t => {
  const { document, nw } = createFixture(t)

  const submit = document.getElementById('submit-btn')!
  assert.equal(nw.minimalSelector(submit, document), '#submit-btn')

  // Volatile React-style ID `:r0:` is skipped in stable mode in favor of data-testid
  const email = document.querySelector('input')!
  const emailSel = nw.minimalSelector(email, document, { stable: true })
  assert.ok(emailSel.includes('data-testid="email-input"'))
  assert.deepEqual(Array.from(nw.select(emailSel, document)), [email])

  // Repeated siblings without IDs/unique classes fall back to unique scoped selector
  const rows = Array.from(document.querySelectorAll('li.row'))
  for (const row of rows) {
    const sel = nw.minimalSelector(row, document)
    const found = Array.from(nw.select(sel, document))
    assert.deepEqual(found, [row], `Expected unique match for ${sel}`)
  }
})

test('distill() and createWebMcpTools() return compact interactive summaries', t => {
  const { document, nw } = createFixture(t)

  const summary = nw.distill(document, { interactiveOnly: true })
  assert.ok(summary.totalElements > summary.distilledCount)
  assert.ok(summary.elements.every(el => el.interactive))
  // Hidden link must be excluded
  assert.equal(
    summary.elements.some(el => el.text.includes('Hidden Link')),
    false,
  )
  // Every synthesized selector uniquely resolves back to 1 element
  for (const item of summary.elements) {
    assert.equal(nw.select(item.selector, document).length, 1)
  }

  const tools = nw.createWebMcpTools(document)
  assert.equal(tools.length, 5)
  assert.ok(tools.some(tool => tool.name === 'nwsapi_distill_diff'))
  const repairRes = tools[1]!.execute({ selector: '#main-hedr' }) as Array<{
    selector: string
  }>
  assert.equal(repairRes[0]!.selector, '#main-header')
})

test('distill() prunes descendants inside hidden subtrees and scopes tightly', t => {
  const { window } = new JSDOM(`
    <main id="app">
      <div hidden>
        <button id="secret-btn">Secret</button>
        <a href="/secret">Hidden Descendant</a>
      </div>
      <section id="visible-sec">
        <button id="shown-btn">Shown</button>
      </section>
    </main>
  `)
  t.onTestFinished(() => window.close())
  const nw = factory(window)
  const doc = window.document

  const full = nw.distill(doc, { interactiveOnly: true })
  assert.deepEqual(
    full.elements.map(e => e.text),
    ['Shown'],
  )
  const scoped = nw.distill(doc.getElementById('visible-sec')!, {
    interactiveOnly: true,
  })
  assert.equal(scoped.totalElements, 2)
  assert.deepEqual(
    scoped.elements.map(e => e.text),
    ['Shown'],
  )
})

test('distill() falls back cleanly for detached elements and DocumentFragment scopes', t => {
  const { window } = new JSDOM(
    `<!doctype html><button id="in-doc">Doc</button>`,
  )
  t.onTestFinished(() => window.close())
  const nw = factory(window)
  const doc = window.document

  const detached = doc.createElement('div')
  detached.innerHTML = '<button id="det">Detached</button>'
  const detRes = nw.distill(detached, { interactiveOnly: true })
  assert.equal(detRes.distilledCount, 1)
  assert.equal(detRes.elements[0]!.selector, '#det')

  const frag = doc.createDocumentFragment()
  const btn = doc.createElement('button')
  btn.id = 'in-frag'
  btn.textContent = 'Frag'
  frag.appendChild(btn)
  const fragRes = nw.distill(frag, { interactiveOnly: true })
  assert.equal(fragRes.distilledCount, 1)
  assert.equal(fragRes.elements[0]!.selector, '#in-frag')
})
