import {
  UNICODE_MAX_CODEPOINT,
  UNICODE_SMP_BASE,
  UTF16_LOW_SURROGATE_START,
  UTF16_SURROGATE_END,
  UTF16_SURROGATE_START,
} from '../unicode/constants.generated.mts'
import type { EngineState } from '../state/types.mts'
export function stringFromCodePoint(engine: EngineState, codePoint: number) {
  // out of range, use replacement character
  if (
    codePoint < 1 ||
    codePoint > UNICODE_MAX_CODEPOINT ||
    (codePoint >= UTF16_SURROGATE_START && codePoint <= UTF16_SURROGATE_END)
  ) {
    return '\ufffd'
  }
  if (codePoint < UNICODE_SMP_BASE) {
    return engine.primordials.StringFromCharCode(codePoint)
  }
  if (engine.primordials.StringFromCodePoint) {
    return engine.primordials.StringFromCodePoint(codePoint)
  }
  return engine.primordials.StringFromCharCode(
    ((codePoint - UNICODE_SMP_BASE) >> 0x0a) + UTF16_SURROGATE_START,
    ((codePoint - UNICODE_SMP_BASE) % 0x400) + UTF16_LOW_SURROGATE_START,
  )
}

export function escapeIdentifier(engine: EngineState, str: string) {
  return engine.REX.HasEscapes.test(str)
    ? str.replace(
        engine.REX.FixEscapes,
        function (substring, p1: string, p2: string) {
          // unescaped " or '
          return p2
            ? '\\' + p2
            : // javascript strings are UTF-16 encoded
              engine.REX.HexNumbers.test(p1)
              ? engine.codePointToUTF16(parseInt(p1, 16))
              : // \' \"
                engine.REX.EscOrQuote.test(p1)
                ? substring
                : // \g \h \. \# etc
                  p1
        },
      )
    : str
}

export function unescapeIdentifier(engine: EngineState, str: string) {
  return engine.REX.HasEscapes.test(str)
    ? str.replace(
        engine.REX.FixEscapes,
        function (_substring: string, p1: string, p2: string) {
          // unescaped " or '
          return p2
            ? p2
            : // javascript strings are UTF-16 encoded
              engine.REX.HexNumbers.test(p1)
              ? engine.stringFromCodePoint(parseInt(p1, 16))
              : // \' \" \\ \g \h \. \# etc
                p1
        },
      )
    : str
}
