import {
  UNICODE_MAX_CODEPOINT,
  UNICODE_SMP_BASE,
  UTF16_LOW_SURROGATE_START,
  UTF16_SURROGATE_END,
  UTF16_SURROGATE_START,
} from './constants.generated.mts'
import type { EngineState } from '../state/types.mts'
export function codePointToUTF16(_engine: EngineState, codePoint: number) {
  // out of range, use replacement character
  if (
    codePoint < 1 ||
    codePoint > UNICODE_MAX_CODEPOINT ||
    (codePoint >= UTF16_SURROGATE_START && codePoint <= UTF16_SURROGATE_END)
  ) {
    return '\\ufffd'
  }
  // javascript strings are UTF-16 encoded
  if (codePoint < UNICODE_SMP_BASE) {
    var lowHex = '000' + codePoint.toString(16)
    return '\\u' + lowHex.substr(lowHex.length - 4)
  }
  // supplementary high + low surrogates
  return (
    '\\u' +
    (((codePoint - UNICODE_SMP_BASE) >> 0x0a) + UTF16_SURROGATE_START).toString(
      16,
    ) +
    '\\u' +
    (
      ((codePoint - UNICODE_SMP_BASE) % 0x400) +
      UTF16_LOW_SURROGATE_START
    ).toString(16)
  )
}
