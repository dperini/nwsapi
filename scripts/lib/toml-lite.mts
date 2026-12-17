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
