export interface MiseTask {
  name: string
  description: string
  run: string
}

export function stripTomlQuotes(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return undefined
}

export function parseMultilineTomlValue(
  lines: readonly string[],
  startIndex: number,
  delimiter: '"""' | "'''",
  firstRemainder: string,
): { value: string; nextIndex: number } {
  const closingFirst = firstRemainder.indexOf(delimiter)
  if (closingFirst !== -1) {
    return {
      value: firstRemainder.slice(0, closingFirst).trim(),
      nextIndex: startIndex,
    }
  }
  const chunks: string[] = firstRemainder ? [firstRemainder] : []
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const raw = lines[index]!
    const closing = raw.indexOf(delimiter)
    if (closing !== -1) {
      chunks.push(raw.slice(0, closing))
      return { value: chunks.join('\n').trim(), nextIndex: index }
    }
    chunks.push(raw)
  }
  return { value: chunks.join('\n').trim(), nextIndex: lines.length - 1 }
}

export function applyTomlField(
  current: MiseTask,
  lines: readonly string[],
  index: number,
  line: string,
): number {
  const field = /^(description|run)\s*=\s*(.+)$/.exec(line)
  if (!field) {
    return index
  }
  const key = field[1] as 'description' | 'run'
  const rawValue = field[2]!.trim()
  if (rawValue.startsWith('"""') || rawValue.startsWith("'''")) {
    const delimiter = rawValue.startsWith('"""') ? '"""' : "'''"
    const parsed = parseMultilineTomlValue(
      lines,
      index,
      delimiter,
      rawValue.slice(3),
    )
    current[key] = parsed.value
    return parsed.nextIndex
  }
  const unquoted = stripTomlQuotes(rawValue)
  if (unquoted !== undefined) {
    current[key] = unquoted
  }
  return index
}

export function parse(content: string): MiseTask[] {
  const tasks: MiseTask[] = []
  let current: MiseTask | undefined
  const lines = content.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const header =
      /^\[tasks\.(?:"([^"]+)"|'([^']+)'|([a-zA-Z0-9:_-]+))\]$/.exec(line)
    if (header) {
      if (current) {
        tasks.push(current)
      }
      current = {
        name: (header[1] ?? header[2] ?? header[3])!,
        description: '',
        run: '',
      }
      continue
    }
    if (line.startsWith('[')) {
      if (current) {
        tasks.push(current)
        current = undefined
      }
      continue
    }
    if (current) {
      index = applyTomlField(current, lines, index, line)
    }
  }
  if (current) {
    tasks.push(current)
  }
  return tasks
}

export type TomlScalar = string | number | boolean
export type TomlValue = TomlScalar | TomlScalar[]
export type TomlSection = Record<string, TomlValue>
export type TomlDocument = Record<string, TomlSection>

export function stripInlineTomlComment(line: string): string {
  let quote: '"' | "'" | '' = ''
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false
      } else if (quote === '"' && ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      return line.slice(0, i).trim()
    }
  }
  return line.trim()
}

export function parseTomlScalar(raw: string): TomlScalar {
  const trimmed = raw.trim()
  const unquoted = stripTomlQuotes(trimmed)
  if (unquoted !== undefined) {
    return unquoted
  }
  if (trimmed === 'true') {
    return true
  }
  if (trimmed === 'false') {
    return false
  }
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed)
  }
  return trimmed
}

export function parseTomlArray(raw: string): TomlScalar[] {
  const inner = raw.trim().slice(1, -1).trim()
  if (!inner) {
    return []
  }
  const items: TomlScalar[] = []
  let current = ''
  let quote: '"' | "'" | '' = ''
  let escaped = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (quote) {
      current += ch
      if (quote === '"' && escaped) {
        escaped = false
      } else if (quote === '"' && ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === ',') {
      if (current.trim()) {
        items.push(parseTomlScalar(current))
      }
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) {
    items.push(parseTomlScalar(current))
  }
  return items
}

export function arrayBracketBalance(text: string): number {
  let depth = 0
  let quote: '"' | "'" | '' = ''
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false
      } else if (quote === '"' && ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '[') {
      depth += 1
    } else if (ch === ']') {
      depth -= 1
    }
  }
  return depth
}

export function parseTomlDocument(content: string): TomlDocument {
  const doc: TomlDocument = { '': {} }
  let sectionName = ''
  const lines = content.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = stripInlineTomlComment(lines[index]!)
    if (!line) {
      continue
    }
    const header = /^\[([^[\]]+)\]$/.exec(line)
    if (header) {
      sectionName = header[1]!.trim()
      if (!doc[sectionName]) {
        doc[sectionName] = {}
      }
      continue
    }
    const assign = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.*)$/.exec(line)
    if (!assign) {
      continue
    }
    const rawKey = assign[1]!
    const key = stripTomlQuotes(rawKey) ?? rawKey
    let rawValue = assign[2]!.trim()
    if (rawValue.startsWith('[')) {
      let balance = arrayBracketBalance(rawValue)
      while (balance > 0 && index + 1 < lines.length) {
        index += 1
        const nextLine = stripInlineTomlComment(lines[index]!)
        if (!nextLine) {
          continue
        }
        rawValue = `${rawValue} ${nextLine}`
        balance = arrayBracketBalance(rawValue)
      }
      doc[sectionName]![key] = parseTomlArray(rawValue)
    } else if (rawValue.startsWith('"""') || rawValue.startsWith("'''")) {
      const delimiter = rawValue.startsWith('"""') ? '"""' : "'''"
      const parsed = parseMultilineTomlValue(
        lines,
        index,
        delimiter,
        rawValue.slice(3),
      )
      doc[sectionName]![key] = parsed.value
      index = parsed.nextIndex
    } else {
      doc[sectionName]![key] = parseTomlScalar(rawValue)
    }
  }
  return doc
}
