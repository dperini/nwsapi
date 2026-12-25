import type { ScalarKind } from './specs.mts'

export function expandUnsignedDecimal(n: number): string {
  const s = String(n)
  if (!s.includes('e') && !s.includes('E')) {
    return s.includes('.') ? s : `${s}.0`
  }
  const [mantissa = '0', expRaw = '0'] = s.toLowerCase().split('e')
  const exp = Number.parseInt(expRaw, 10)
  const dotIdx = mantissa.indexOf('.')
  const digits = dotIdx >= 0 ? mantissa.replace('.', '') : mantissa
  const fracLen = dotIdx >= 0 ? mantissa.length - dotIdx - 1 : 0
  const shift = exp - fracLen
  if (shift >= 0) {
    return `${digits}${'0'.repeat(shift)}.0`
  }
  const pos = digits.length + shift
  if (pos > 0) {
    return `${digits.slice(0, pos)}.${digits.slice(pos)}`
  }
  return `0.${'0'.repeat(-pos)}${digits}`
}

export function formatRustDec(n: number): string {
  const s = String(n)
  if (s.length <= 4) {
    return s
  }
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, '_')
}

export function formatRustHex(hex: string): string {
  const body = hex.replace(/^0x/i, '').toLowerCase()
  const grouped = body.replace(/\B(?=(?:[0-9a-f]{4})+(?!\w))/g, '_')
  return `0x${grouped}`
}

export function formatRustFloat(n: number): string {
  if (n < 0) {
    return `-${formatRustFloat(-n)}`
  }
  const expanded = expandUnsignedDecimal(n)
  const [intPart = '0', fracPart = '0'] = expanded.split('.')
  if (fracPart.length <= 4) {
    return `${intPart}.${fracPart}`
  }
  const groupedFrac = fracPart.replace(/(\d{3})(?=\d)/g, '$1_')
  return `${intPart}.${groupedFrac}`
}

export function formatBloodFloat(n: number): string {
  if (n < 0) {
    return `-${formatBloodFloat(-n)}`
  }
  return expandUnsignedDecimal(n)
}

export const RUST_TYPES: Record<ScalarKind, string> = {
  usize: 'usize',
  u8: 'u8',
  hex16: 'u16',
  u32: 'u32',
  shift64: 'u32',
  hex32: 'u32',
  u64: 'u64',
  i64: 'i64',
  hex64: 'u64',
  f64: 'f64',
  str: '&str',
}

export const BLOOD_TYPES: Record<ScalarKind, string> = {
  usize: 'u64',
  shift64: 'u64',
  u64: 'u64',
  i64: 'i64',
  hex64: 'u64',
  u8: 'u8',
  hex16: 'u16',
  u32: 'u32',
  hex32: 'u32',
  f64: 'f64',
  str: 'str',
}

export function formatRustValue(
  kind: ScalarKind,
  value: number | string,
): string {
  switch (kind) {
    case 'usize':
    case 'u8':
    case 'u32':
    case 'shift64':
    case 'u64':
    case 'i64':
      return formatRustDec(value as number)
    case 'hex16':
    case 'hex32':
    case 'hex64':
      return formatRustHex(value as string)
    case 'f64':
      return formatRustFloat(value as number)
    case 'str':
      return JSON.stringify(value as string)
    default:
      throw new Error(`Unsupported Rust scalar kind: ${String(kind)}`)
  }
}

export function formatBloodValue(
  kind: ScalarKind,
  value: number | string,
): string {
  switch (kind) {
    case 'usize':
    case 'shift64':
    case 'u64':
      return `${value}u64`
    case 'i64':
      return `${value}i64`
    case 'u8':
      return `${value}u8`
    case 'u32':
      return `${value}u32`
    case 'hex16':
      return `${(value as string).toLowerCase()}u16`
    case 'hex32':
      return `${(value as string).toLowerCase()}u32`
    case 'hex64':
      return `${(value as string).toLowerCase()}u64`
    case 'f64':
      return formatBloodFloat(value as number)
    case 'str':
      return JSON.stringify(value as string)
    default:
      throw new Error(`Unsupported Blood scalar kind: ${String(kind)}`)
  }
}
