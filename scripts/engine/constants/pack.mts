export function packAsciiLowerLe64(tag: string): string {
  let acc = 0n
  for (let i = 0; i < tag.length; i += 1) {
    acc |= BigInt(tag.charCodeAt(i)) << BigInt(i * 8)
  }
  return `0x${acc.toString(16).padStart(16, '0')}`
}

export function preinternedTagConstName(tag: string): string {
  if (tag === '#document') {
    return 'TID_DOCUMENT'
  }
  if (tag === '#text') {
    return 'TID_TEXT'
  }
  return `TID_${tag.toUpperCase()}`
}

export function preinternedAttrConstName(attr: string): string {
  return `AID_${attr.toUpperCase().replaceAll('-', '_')}`
}

export function packedAttrConstName(attr: string): string {
  return `PATTR_${attr.toUpperCase().replaceAll('-', '_')}`
}
