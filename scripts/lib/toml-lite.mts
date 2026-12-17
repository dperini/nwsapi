export interface MiseTask {
  name: string
  description: string
  run: string
}

export function parse(content: string): MiseTask[] {
  const tasks: MiseTask[] = []
  let current: MiseTask | undefined
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const header = /^\[tasks\.(?:"([^"]+)"|([a-zA-Z0-9:_-]+))\]$/.exec(line)
    if (header) {
      if (current) {
        tasks.push(current)
      }
      current = {
        name: (header[1] ?? header[2])!,
        description: '',
        run: '',
      }
      continue
    }
    if (!current) {
      continue
    }
    const field = /^(description|run)\s*=\s*"([^"]*)"$/.exec(line)
    if (field) {
      current[field[1] as 'description' | 'run'] = field[2]!
    }
  }
  if (current) {
    tasks.push(current)
  }
  return tasks
}
