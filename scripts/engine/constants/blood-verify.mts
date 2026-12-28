import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { EngineConstantsManifest } from './specs.mts'

const REQUIRED_DISTILL_SYMBOLS = [
  'stream.FNV1A_64_OFFSET',
  'stream.pack_lower_u64',
  'stream.is_non_rendered_packed',
  'stream.is_ai_interactive_tag_packed',
  'stream.is_ai_landmark_tag_packed',
  'stream.ai_tag_name_packed',
  'stream.PATTR_HIDDEN',
  'stream.is_ai_interactive_role',
  'stream.is_implicit_closeable_packed',
  'stream.should_implicitly_close',
  'stream.is_rawtext_packed',
  'stream.next_foreign_state',
  'stream.DISTILL_ONESHOT_NAME_END',
  'stream.CSS_IDENT_SAFE_LUT',
] as const

export function checkBloodDtags(
  distillAbs: string,
  distillRel: string,
): string[] {
  const mismatches: string[] = []
  const src = readFileSync(distillAbs, 'utf8')
  const re =
    /^(?:pub\s+)?const\s+DTAG_([A-Z0-9]+):\s*u64\s*=\s*(0x[0-9a-fA-F]+)u64\b/gm
  let match: RegExpExecArray | null = re.exec(src)
  while (match !== null) {
    const tagRaw = match[1]
    if (tagRaw) {
      mismatches.push(
        `${distillRel} (hand-packed const DTAG_${tagRaw} should use generated stream.PTAG_${tagRaw})`,
      )
    }
    match = re.exec(src)
  }
  if (!src.includes('stream.PTAG_')) {
    mismatches.push(
      `${distillRel} (expected generated stream.PTAG_* references)`,
    )
  }
  if (/14695981039346656037|1099511628211/.test(src)) {
    mismatches.push(
      `${distillRel} (decimal FNV1a-64 literal should use stream.FNV1A_64_OFFSET / stream.FNV1A_64_PRIME)`,
    )
  }
  if (REQUIRED_DISTILL_SYMBOLS.some(sym => !src.includes(sym))) {
    mismatches.push(
      `${distillRel} (expected generated stream.FNV1A_64_OFFSET, pack_lower_u64, ai_tag_name_packed, PATTR_HIDDEN, implicit-close, rawtext/foreign, LUTs, and AI/non-rendered tag helpers)`,
    )
  }
  if (/0xffffffffffffffffu64\b/i.test(src)) {
    mismatches.push(
      `${distillRel} (raw 0xffffffffffffffffu64 should use generated stream.pack_lower_u64)`,
    )
  }
  return mismatches
}

export function checkBloodTreeInvariants(
  root: string,
  c: EngineConstantsManifest,
): string[] {
  const mismatches: string[] = []
  const treeRel = 'blood/dom/tree.blood'
  const treeAbs = path.join(root, treeRel)
  if (existsSync(treeAbs)) {
    const src = readFileSync(treeAbs, 'utf8')
    const qSlots = c.queryCache.QCACHE_SLOTS
    const checks: Array<[string, RegExp]> = [
      [
        `first_keys: [u64; ${qSlots}]`,
        new RegExp(`pub first_keys:\\s*\\[u64;\\s*${qSlots}\\]`),
      ],
      [
        `first_vals: [u64; ${qSlots}]`,
        new RegExp(`pub first_vals:\\s*\\[u64;\\s*${qSlots}\\]`),
      ],
      [
        `select_keys: [u64; ${qSlots}]`,
        new RegExp(`pub select_keys:\\s*\\[u64;\\s*${qSlots}\\]`),
      ],
      [
        `select_vals: [Vec<u32>; ${qSlots}]`,
        new RegExp(`pub select_vals:\\s*\\[Vec<u32>;\\s*${qSlots}\\]`),
      ],
    ]
    for (const [label, re] of checks) {
      if (!re.test(src)) {
        mismatches.push(`${treeRel} (expected ${label})`)
      }
    }
    if (/0xffffu(?:16|32)\b/i.test(src)) {
      mismatches.push(
        `${treeRel} (raw 0xffff literal should use TAG_U16_ESCAPE)`,
      )
    }
    if (!src.includes('has.pack_u64')) {
      mismatches.push(
        `${treeRel} (expected generated has.pack_u64 delegation in pack_exact_u64)`,
      )
    }
    if (!src.includes('stream.DISTILL_ONESHOT_NAME_END')) {
      mismatches.push(
        `${treeRel} (expected generated stream.DISTILL_ONESHOT_NAME_END LUT)`,
      )
    }
  }

  const wideRel = 'blood/stream/wide_nfa.blood'
  const wideAbs = path.join(root, wideRel)
  if (existsSync(wideAbs)) {
    const src = readFileSync(wideAbs, 'utf8')
    const words = c.stream.WIDE_NFA_WORDS
    if (!new RegExp(`pub words:\\s*\\[u64;\\s*${words}\\]`).test(src)) {
      mismatches.push(`${wideRel} (expected pub words: [u64; ${words}])`)
    }
  }
  return mismatches
}

export function checkBloodCoreInvariants(root: string): string[] {
  const mismatches: string[] = []
  const bloodCoreRel = 'blood/dom/core.blood'
  const bloodCoreAbs = path.join(root, bloodCoreRel)
  if (existsSync(bloodCoreAbs)) {
    const src = readFileSync(bloodCoreAbs, 'utf8')
    if (
      /if\s+p\s*==\s*(?:0x[0-9a-fA-F]+u64|has\.P(?:TAG|ATTR)_[A-Z0-9]+)\s*\{\s*return\s+(?:TID|AID)_/.test(
        src,
      )
    ) {
      mismatches.push(
        `${bloodCoreRel} (hand-written lookup_preinterned_*_packed branches should delegate to has.lookup_preinterned_*_packed)`,
      )
    }
    for (const sym of [
      'has.lookup_preinterned_tag_packed',
      'has.lookup_preinterned_attr_packed',
      'has.pack_lower_u64',
      'has.is_void_tid',
      'has.TAG_U16_ESCAPE_U32',
    ]) {
      if (!src.includes(sym)) {
        mismatches.push(`${bloodCoreRel} (expected ${sym} delegation)`)
      }
    }
    if (/=\s*65535u32\b/.test(src)) {
      mismatches.push(
        `${bloodCoreRel} (raw 65535u32 should use has.TAG_U16_ESCAPE_U32)`,
      )
    }
    if (
      /str_eq_dom\(tag,\s*"div"\)/.test(src) ||
      !src.includes('has.PTAG_DIV')
    ) {
      mismatches.push(
        `${bloodCoreRel} (tag_code_from_str should use SWAR pack_lower_str + has.PTAG_*)`,
      )
    }
  }

  const symbolChecks: Array<[string, string[]]> = [
    [
      'blood/stream/scanner.blood',
      [
        'stream.pack_lower_u64',
        'stream.is_void_packed',
        'stream.is_rawtext_core_packed',
      ],
    ],
    [
      'blood/stream/nfa.blood',
      ['stream.is_void_packed', 'stream.pack_lower_u64'],
    ],
    ['blood/dom/fast_parse.blood', ['has.is_void_packed']],
  ]
  for (const [rel, syms] of symbolChecks) {
    const abs = path.join(root, rel)
    if (!existsSync(abs)) {
      continue
    }
    const src = readFileSync(abs, 'utf8')
    for (const sym of syms) {
      if (!src.includes(sym)) {
        mismatches.push(`${rel} (expected ${sym} delegation)`)
      }
    }
  }
  return mismatches
}

export function checkBloodStorageAndHasInvariants(root: string): string[] {
  const mismatches: string[] = []
  const bloodStorageRel = 'blood/dom/storage.blood'
  const bloodStorageAbs = path.join(root, bloodStorageRel)
  if (existsSync(bloodStorageAbs)) {
    const src = readFileSync(bloodStorageAbs, 'utf8')
    if (/v\.push\("#document"\)/.test(src) || /v\.push\("id"\)/.test(src)) {
      mismatches.push(
        `${bloodStorageRel} (hand-written preinterned pushes should loop over has.PREINTERNED_*_NAMES)`,
      )
    }
    if (
      !src.includes('has.PREINTERNED_TAG_NAMES') ||
      !src.includes('has.PREINTERNED_ATTR_NAMES')
    ) {
      mismatches.push(
        `${bloodStorageRel} (expected has.PREINTERNED_TAG_NAMES and has.PREINTERNED_ATTR_NAMES)`,
      )
    }
    if (/0xffffu(?:16|32)\b/i.test(src)) {
      mismatches.push(
        `${bloodStorageRel} (raw 0xffff literal should use TAG_U16_ESCAPE)`,
      )
    }
    if (/0xffffffffu32\b/i.test(src)) {
      mismatches.push(
        `${bloodStorageRel} (raw 0xffffffffu32 literal should use NONE_NODE)`,
      )
    }
  }

  const bloodHasLibRel = 'blood/has/lib.blood'
  const bloodHasLibAbs = path.join(root, bloodHasLibRel)
  if (existsSync(bloodHasLibAbs)) {
    const src = readFileSync(bloodHasLibAbs, 'utf8')
    if (/0xffffffffu32\b/i.test(src)) {
      mismatches.push(
        `${bloodHasLibRel} (raw 0xffffffffu32 should use NO_PARENT)`,
      )
    }
  }
  const bloodSimdRel = 'blood/has/simd.blood'
  const bloodSimdAbs = path.join(root, bloodSimdRel)
  if (existsSync(bloodSimdAbs)) {
    const src = readFileSync(bloodSimdAbs, 'utf8')
    if (
      !src.includes('class_bloom_bits_const') ||
      !src.includes('attr_bloom_bits_const')
    ) {
      mismatches.push(
        `${bloodSimdRel} (expected class_bloom_bits_const and attr_bloom_bits_const delegation)`,
      )
    }
  }
  return mismatches
}

export function checkBloodInvariants(
  root: string,
  c: EngineConstantsManifest,
): string[] {
  const mismatches: string[] = []
  mismatches.push(...checkBloodTreeInvariants(root, c))
  const distillRel = 'blood/stream/distill.blood'
  const distillAbs = path.join(root, distillRel)
  if (existsSync(distillAbs)) {
    mismatches.push(...checkBloodDtags(distillAbs, distillRel))
  }
  mismatches.push(...checkBloodCoreInvariants(root))
  mismatches.push(...checkBloodStorageAndHasInvariants(root))
  return mismatches
}
