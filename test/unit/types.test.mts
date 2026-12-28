import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import type { NwsapiFactory } from '../../.config/nwsapi.d.ts'

const require = createRequire(import.meta.url)
const factory = require('../../src/nwsapi.js') as NwsapiFactory

test('nwsapi public TypeScript declarations match runtime API', t => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><main id="app"><p class="lead">hi</p></main></body></html>',
  )
  t.after(() => window.close())

  const engine = factory(window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })

  const limit: number = engine.configure('CACHE_LIMIT')
  const bytes: number = engine.configure('CACHE_BYTES')
  const verbosity: boolean = engine.configure('VERBOSITY')
  assert.equal(limit, 4096)
  assert.equal(bytes, 4 * 1024 * 1024)
  assert.equal(verbosity, false)

  const selected: Element[] = engine.select('#app > p.lead', window.document)
  const first: Element | null = engine.first('#app > p.lead', window.document)
  assert.equal(selected.length, 1)
  assert.equal(first, selected[0] ?? null)
  assert.equal(engine.match('p.lead', first), true)
  assert.equal(engine.closest('#app', first)?.id, 'app')
  assert.equal(engine.byId('app', window.document).length, 1)
  assert.equal(engine.byTag('p', window.document).length, 1)
  assert.equal(engine.byClass('lead', window.document).length, 1)

  // @ts-expect-error unknown setting key must fail typechecking
  void (() => engine.configure('UNKNOWN_KEY'))
  // @ts-expect-error CACHE_LIMIT must be a number
  void (() => engine.configure({ CACHE_LIMIT: '4096' }))
  // @ts-expect-error VERBOSITY must be a boolean
  void (() => engine.configure({ VERBOSITY: 123 }))
})
