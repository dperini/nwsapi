import type { EngineState, PlanCache } from '../state/types.mts'
import {
  BLOOM_H1_SHIFT,
  BLOOM_H2_PRIME,
  FNV1A_32_OFFSET,
  FNV1A_32_PRIME,
} from './soa/hash-constants.generated.mts'

export interface CacheBudget<Value> {
  publicWrites?: boolean
  bytes?: number
  weight: (value: Value) => number
}

interface Entry<Value> {
  external: boolean
  key: string
  value: Value
  bytes: number
  visited: number
  previous: Entry<Value> | undefined
  next: Entry<Value> | undefined
}

const CMS_BYTES = 256
const CMS_RESET_INTERVAL = 256

function hashKey32(key: string): number {
  let h = FNV1A_32_OFFSET
  for (let i = 0, len = key.length; i < len; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, FNV1A_32_PRIME)
  }
  return h >>> 0
}

function cmsIncrementAndEst(sketch: Uint8Array, h1: number): number {
  const h2 = (Math.imul(h1 ^ (h1 >>> BLOOM_H1_SHIFT), BLOOM_H2_PRIME) >>> 0) | 1
  let minVal = 15
  for (let row = 0; row < 4; row++) {
    const slot = ((h1 + Math.imul(row, h2)) >>> 0) & 127
    const byteIdx = (row << 6) | (slot >>> 1)
    const cur = sketch[byteIdx]!
    if ((slot & 1) === 0) {
      const nib = cur & 15
      const next = nib < 15 ? nib + 1 : 15
      sketch[byteIdx] = (cur & 0xf0) | next
      if (next < minVal) {
        minVal = next
      }
    } else {
      const nib = cur >>> 4
      const next = nib < 15 ? nib + 1 : 15
      sketch[byteIdx] = (cur & 0x0f) | (next << 4)
      if (next < minVal) {
        minVal = next
      }
    }
  }
  return minVal
}

function cmsEstimate(sketch: Uint8Array, h1: number): number {
  const h2 = (Math.imul(h1 ^ (h1 >>> BLOOM_H1_SHIFT), BLOOM_H2_PRIME) >>> 0) | 1
  let minVal = 15
  for (let row = 0; row < 4; row++) {
    const slot = ((h1 + Math.imul(row, h2)) >>> 0) & 127
    const cur = sketch[(row << 6) | (slot >>> 1)]!
    const nib = (slot & 1) === 0 ? cur & 15 : cur >>> 4
    if (nib < minVal) {
      minVal = nib
    }
  }
  return minVal
}

function cmsHalve(sketch: Uint8Array): void {
  for (let i = 0; i < CMS_BYTES; i++) {
    const b = sketch[i]!
    sketch[i] = (b >>> 1) & 0x77
  }
}

export function createWeightedCache<Value>(
  engine: EngineState,
  limit?: number,
  budget?: CacheBudget<Value>,
): PlanCache<Value> {
  let map: Map<string, Entry<Value>> | undefined
  let fallback: Record<string, Entry<Value> | undefined> = {}
  let head: Entry<Value> | undefined
  let tail: Entry<Value> | undefined
  let hand: Entry<Value> | undefined
  let sketch: Uint8Array | null = null
  let sketchOps = 0
  let sketchEpoch = 1
  let size = 0
  let externalEntries = 0
  let bytes = 0
  let capacity = limit === undefined ? engine.Config.CACHE_LIMIT : limit
  let byteLimit = budget
    ? (budget.bytes ?? engine.Config.CACHE_BYTES)
    : Infinity
  let initialized = false

  function clear() {
    map = undefined
    initialized = false
    fallback = {}
    head = tail = hand = undefined
    sketch = null
    sketchOps = 0
    sketchEpoch = 1
    externalEntries = size = bytes = 0
    capacity = limit === undefined ? engine.Config.CACHE_LIMIT : limit
    byteLimit = budget ? (budget.bytes ?? engine.Config.CACHE_BYTES) : Infinity
  }

  function lookup(key: string) {
    return map ? map.get(key) : fallback['\x01' + key]
  }

  function unlink(entry: Entry<Value>) {
    if (hand === entry) {
      hand = entry.next
    }
    if (entry.previous) {
      entry.previous.next = entry.next
    } else {
      head = entry.next
    }
    if (entry.next) {
      entry.next.previous = entry.previous
    } else {
      tail = entry.previous
    }
  }

  function append(entry: Entry<Value>) {
    entry.previous = tail
    entry.next = undefined
    if (tail) {
      tail.next = entry
    } else {
      head = entry
    }
    tail = entry
  }

  function remove(entry: Entry<Value>) {
    unlink(entry)
    if (map) {
      map.delete(entry.key)
    } else {
      delete fallback['\x01' + entry.key]
    }
    if (entry.external) {
      --externalEntries
    }
    --size
    bytes -= entry.bytes
  }

  function peekSieveVictim(): Entry<Value> | undefined {
    let cur = hand ?? head
    const minFreshEpoch = sketchEpoch - 1
    while (cur && cur.visited > 0 && cur.visited >= minFreshEpoch) {
      cur.visited = 0
      cur = cur.next ?? head
    }
    hand = cur
    return cur
  }

  function findSieveVictim(): Entry<Value> | undefined {
    const cur = peekSieveVictim()
    if (cur) {
      hand = cur.next
    }
    return cur
  }

  function recordSketch(key: string): number {
    if (sketch === null) {
      sketch = new Uint8Array(CMS_BYTES)
    }
    if (++sketchOps >= CMS_RESET_INTERVAL) {
      sketchOps = 0
      sketchEpoch++
      cmsHalve(sketch)
    }
    return cmsIncrementAndEst(sketch, hashKey32(key))
  }

  function shouldAdmit(incomingFreq: number): boolean {
    const victim = peekSieveVictim()
    if (!victim || sketch === null) {
      return true
    }
    if (victim.visited > 0 && sketchEpoch - victim.visited > 2) {
      return true
    }
    return incomingFreq > cmsEstimate(sketch, hashKey32(victim.key))
  }

  // eslint-disable-next-line complexity -- Cache insertion updates retention, accounting, and admission as one atomic operation.
  function set(
    key: string,
    value: Value,
    external = budget?.publicWrites === true,
  ) {
    if (typeof key !== 'string' || capacity === 0) {
      return value
    }
    initialize()
    const weight = budget ? key.length * 2 + budget.weight(value) + 96 : 0
    const previous = lookup(key)
    if (weight > byteLimit || byteLimit === 0) {
      if (previous) {
        remove(previous)
      }
      return value
    }
    const incomingFreq = recordSketch(key)
    const overflow = size >= capacity || bytes + weight > byteLimit
    if (!previous && overflow && !shouldAdmit(incomingFreq)) {
      return value
    }
    if (previous) {
      remove(previous)
    }
    while (head && (size >= capacity || bytes + weight > byteLimit)) {
      const victim = findSieveVictim()
      if (!victim) {
        break
      }
      remove(victim)
    }
    const entry: Entry<Value> = {
      external,
      key,
      value,
      bytes: weight,
      visited: 0,
      previous: undefined,
      next: undefined,
    }
    if (map) {
      map.set(key, entry)
    } else {
      fallback['\x01' + key] = entry
    }
    append(entry)
    if (external) {
      ++externalEntries
    }
    ++size
    bytes += weight
    return value
  }

  // Keep caches lazy because most instances use only a few query paths.
  function initialize() {
    if (!initialized) {
      map = engine.primordials.MapCtor
        ? new engine.primordials.MapCtor<string, Entry<Value>>()
        : undefined
      initialized = true
    }
  }

  return {
    clear,
    has(key) {
      return lookup(key) !== undefined
    },
    get(key) {
      const entry = lookup(key)
      if (entry) {
        if (entry.external) {
          ++engine.pluginPlanReads
        }
        entry.visited = sketchEpoch
        if (sketch !== null) {
          recordSketch(key)
        }
        return entry.value
      }
      return undefined
    },
    set,
    hasExternalEntries() {
      return externalEntries > 0
    },
    size() {
      return size
    },
    bytes() {
      return bytes
    },
  }
}
