import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMainModule } from '../lib/run-node.mts'

export function parseSemver(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  if (!match) {
    return null
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) {
    return b.localeCompare(a)
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) {
      return pb[i]! - pa[i]!
    }
  }
  return 0
}

export function matchesNodeSpec(candidate: string, spec: string): boolean {
  const cleanCandidate = candidate.trim().replace(/^v/, '')
  const cleanSpec = spec.trim().replace(/^v/, '')
  const parts = cleanSpec.split('.')
  if (parts.length === 3) {
    return cleanCandidate === cleanSpec
  }
  if (parts.length === 1 || parts.length === 2) {
    return cleanCandidate.startsWith(`${cleanSpec}.`)
  }
  return false
}

export function nodeBinaryDir(
  installDir: string,
  platform = process.platform,
): string {
  return platform === 'win32' ? installDir : path.join(installDir, 'bin')
}

export function nodeBinaryPath(
  installDir: string,
  platform = process.platform,
): string {
  return path.join(
    nodeBinaryDir(installDir, platform),
    platform === 'win32' ? 'node.exe' : 'node',
  )
}

export function findInToolCache(
  spec: string,
  toolCacheDir: string,
  arch = process.arch,
  platform = process.platform,
): string | null {
  const nodeRoot = path.join(toolCacheDir, 'node')
  if (!existsSync(nodeRoot)) {
    return null
  }
  const versions = readdirSync(nodeRoot)
    .filter(name => parseSemver(name) !== null && matchesNodeSpec(name, spec))
    .toSorted(compareSemverDesc)
  for (const version of versions) {
    const installDir = path.join(nodeRoot, version, arch)
    if (existsSync(nodeBinaryPath(installDir, platform))) {
      return installDir
    }
  }
  return null
}

export function parseShasums(text: string, filename: string): string {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim())
    if (match && match[2] === filename) {
      return match[1]!.toLowerCase()
    }
  }
  throw new Error(
    `SHA-256 checksum for ${filename} not found in SHASUMS256.txt.`,
  )
}

export async function resolveNodeVersion(
  spec: string,
  request: typeof fetch = fetch,
): Promise<string> {
  const clean = spec.trim().replace(/^v/, '')
  if (parseSemver(clean)) {
    return clean
  }
  const response = await request('https://nodejs.org/dist/index.json', {
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) {
    throw new Error(
      `Failed to fetch Node.js release index: HTTP ${response.status}.`,
    )
  }
  const releases = (await response.json()) as Array<{ version?: string }>
  const matched = releases
    .map(entry => entry.version?.replace(/^v/, '') ?? '')
    .filter(
      version =>
        parseSemver(version) !== null && matchesNodeSpec(version, clean),
    )
    .toSorted(compareSemverDesc)
  if (!matched[0]) {
    throw new Error(`No Node.js release matches version spec "${spec}".`)
  }
  return matched[0]
}

export function nodeArchiveName(
  version: string,
  platform = process.platform,
  arch = process.arch,
): { filename: string; ext: 'tar.xz' | 'tar.gz' | 'zip'; folder: string } {
  const osName =
    platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'win' : 'linux'
  const ext =
    platform === 'win32' ? 'zip' : platform === 'darwin' ? 'tar.gz' : 'tar.xz'
  const folder = `node-v${version}-${osName}-${arch}`
  return { filename: `${folder}.${ext}`, ext, folder }
}

export function extractNodeArchive(
  archiveFile: string,
  ext: 'tar.xz' | 'tar.gz' | 'zip',
  extractRoot: string,
  folder: string,
  destDir: string,
) {
  mkdirSync(extractRoot, { recursive: true })
  const args =
    ext === 'tar.xz'
      ? ['-xJf', archiveFile, '-C', extractRoot]
      : ext === 'tar.gz'
        ? ['-xzf', archiveFile, '-C', extractRoot]
        : ['-xf', archiveFile, '-C', extractRoot]
  const res = spawnSync('tar', args, { stdio: 'inherit' })
  if (res.status !== 0) {
    throw new Error(`Failed to extract ${path.basename(archiveFile)}.`)
  }
  mkdirSync(path.dirname(destDir), { recursive: true })
  rmSync(destDir, { recursive: true, force: true })
  renameSync(path.join(extractRoot, folder), destDir)
}

export async function downloadAndInstallNode(
  version: string,
  targetRoot: string,
  tempRoot: string,
  request: typeof fetch = fetch,
  platform = process.platform,
  arch = process.arch,
): Promise<string> {
  const destDir = path.join(targetRoot, 'node', version, arch)
  if (existsSync(nodeBinaryPath(destDir, platform))) {
    return destDir
  }
  const { filename, ext, folder } = nodeArchiveName(version, platform, arch)
  const base = `https://nodejs.org/dist/v${version}`
  const sumsRes = await request(`${base}/SHASUMS256.txt`, {
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  })
  if (!sumsRes.ok) {
    throw new Error(
      `Failed to fetch SHASUMS256.txt for Node v${version}: HTTP ${sumsRes.status}.`,
    )
  }
  const expectedSha = parseShasums(await sumsRes.text(), filename)
  const archiveRes = await request(`${base}/${filename}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(5 * 60_000),
  })
  if (!archiveRes.ok) {
    throw new Error(
      `Failed to download ${filename}: HTTP ${archiveRes.status}.`,
    )
  }
  const bytes = Buffer.from(await archiveRes.arrayBuffer())
  const actualSha = crypto.createHash('sha256').update(bytes).digest('hex')
  if (actualSha !== expectedSha) {
    throw new Error(
      `SHA-256 mismatch for ${filename}: expected ${expectedSha}, got ${actualSha}.`,
    )
  }
  const workDir = path.join(
    tempRoot,
    `nwsapi-node-${version}-${crypto.randomUUID()}`,
  )
  mkdirSync(workDir, { recursive: true })
  try {
    const archiveFile = path.join(workDir, filename)
    writeFileSync(archiveFile, bytes)
    extractNodeArchive(
      archiveFile,
      ext,
      path.join(workDir, 'extract'),
      folder,
      destDir,
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
  return destDir
}

export function writableInstallRoot(
  toolCache: string,
  tempRoot: string,
): string {
  if (toolCache) {
    try {
      mkdirSync(path.join(toolCache, 'node'), { recursive: true })
      return toolCache
    } catch {
      // Fall back to RUNNER_TEMP if tool cache directory is read-only.
    }
  }
  return path.join(tempRoot, 'nwsapi-toolcache')
}

export async function resolveBinDir(
  spec: string,
  toolCache: string,
  tempRoot: string,
  request: typeof fetch,
): Promise<string> {
  const cached = toolCache ? findInToolCache(spec, toolCache) : null
  if (cached) {
    const binDir = nodeBinaryDir(cached)
    console.log(`Found Node ${spec} in tool cache: ${binDir}`)
    return binDir
  }
  if (matchesNodeSpec(process.version, spec)) {
    const binDir = path.dirname(process.execPath)
    console.log(`Using current Node ${process.version} at ${binDir}`)
    return binDir
  }
  const version = await resolveNodeVersion(spec, request)
  const targetRoot = writableInstallRoot(toolCache, tempRoot)
  const installDir = await downloadAndInstallNode(
    version,
    targetRoot,
    tempRoot,
    request,
  )
  const binDir = nodeBinaryDir(installDir)
  console.log(`Installed verified Node v${version} at ${binDir}`)
  return binDir
}

export async function runSetupNodeAction(
  env = process.env,
  request: typeof fetch = fetch,
): Promise<string> {
  const spec = env['INPUT_NODE-VERSION']?.trim() || '24'
  const toolCache = env['RUNNER_TOOL_CACHE']?.trim() || ''
  const tempRoot = env['RUNNER_TEMP']?.trim() || os.tmpdir()
  const binDir = await resolveBinDir(spec, toolCache, tempRoot, request)
  const githubPath = env['GITHUB_PATH']
  if (githubPath) {
    appendFileSync(githubPath, `${binDir}\n`)
  }
  return binDir
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/ci/setup-node.mts [--help]')
  } else {
    await runSetupNodeAction()
  }
}
