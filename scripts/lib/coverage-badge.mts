import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const BADGE_ASSET_PATH = 'assets/coverage.svg'
export const BADGE_HEIGHT = 20
export const BADGE_PLACEHOLDER = 'n/a'
export const SOCKET_BADGE_HTML =
  '<a href="https://socket.dev/npm/package/nwsapi"><picture><img src="https://socket.dev/api/badge/npm/package/nwsapi" height="20" alt="Socket Badge" /></picture></a>'

const LABEL = 'Coverage'
const PAD = 10

const LEGACY_BADGE_LINE_RE =
  /^(?:<picture>\s*)?<img\s+src="(?:https:\/\/raw\.githubusercontent\.com\/[^"]+\/)?assets\/coverage\.svg(?:\?[^"<>]*)?"[^>]*\/>(?:\s*<\/picture>)?|!\[Coverage\]\([^)]+\)|!\[[^\]]*\]\(https:\/\/img\.shields\.io\/[^)]+\)/

export function percentBadgeColor(pct: number): string {
  if (pct >= 80) {
    return '#48bb78'
  }
  if (pct >= 60) {
    return '#ed8936'
  }
  return '#f56565'
}

export function coverageBadgePercentage(pct: number): number {
  const rounded = Math.round(pct)
  return pct < 100 ? Math.min(rounded, 99) : rounded
}

export function textWidth(text: string): number {
  let w = 0
  for (let i = 0, { length } = text; i < length; i += 1) {
    const c = text[i]!
    if (c >= '0' && c <= '9') {
      w += 7
    } else if (c === '%') {
      w += 11
    } else if (c === '/') {
      w += 5
    } else {
      w += 6.5
    }
  }
  const width = Math.round(w)
  return width % 2 === 0 ? width + 1 : width
}

export function renderBadge(
  badgeLabel: string,
  text: string,
  color: string,
): string {
  const lw = textWidth(badgeLabel) + PAD
  const vw = textWidth(text) + PAD
  const w = lw + vw
  const lcx = lw * 5 + 10
  const vcx = (lw + vw / 2) * 10 - 10
  const ltl = (lw - PAD) * 10
  const vtl = (vw - PAD) * 10
  const label = `${badgeLabel}: ${text}`
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${label}">` +
    `<title>${label}</title>` +
    `<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>` +
    `<clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath>` +
    `<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${vw}" height="20" fill="${color}"/><rect width="${w}" height="20" fill="url(#s)"/></g>` +
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="110">` +
    `<text aria-hidden="true" x="${lcx}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${ltl}">${badgeLabel}</text>` +
    `<text x="${lcx}" y="140" transform="scale(.1)" textLength="${ltl}">${badgeLabel}</text>` +
    `<text aria-hidden="true" x="${vcx}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${vtl}">${text}</text>` +
    `<text x="${vcx}" y="140" transform="scale(.1)" textLength="${vtl}">${text}</text>` +
    `</g></svg>\n`
  )
}

export function coverageBadgeSvg(pct: number | undefined): string {
  if (pct === undefined) {
    return renderBadge(LABEL, BADGE_PLACEHOLDER, '#9f9f9f')
  }
  return renderBadge(
    LABEL,
    `${coverageBadgePercentage(pct)}%`,
    percentBadgeColor(pct),
  )
}

export function parseGitHubSlug(
  repository: string | { url?: string | undefined } | undefined,
): string | undefined {
  const raw =
    typeof repository === 'string' ? repository : (repository?.url ?? '')
  if (!raw) {
    return undefined
  }
  const m =
    /github\.com[:/]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/.exec(raw) ??
    /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(raw)
  return m ? `${m[1]}/${m[2]}` : undefined
}

export function repoGitHubSlug(repoRoot: string): string | undefined {
  const pkgPath = path.join(repoRoot, 'package.json')
  if (!existsSync(pkgPath)) {
    return undefined
  }
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      repository?: string | { url?: string }
    }
    return parseGitHubSlug(parsed.repository)
  } catch {
    return undefined
  }
}

export function rawAssetUrl(slug: string, assetPath: string): string {
  return `https://raw.githubusercontent.com/${slug}/HEAD/${assetPath}`
}

export function coverageBadgeRevision(svg: string): string {
  return crypto.createHash('sha256').update(svg).digest('hex').slice(0, 12)
}

export function coverageBadgeRef(
  slug: string | undefined,
  svg: string,
): string {
  const src = slug === undefined ? BADGE_ASSET_PATH : rawAssetUrl(slug, BADGE_ASSET_PATH)
  const revision = coverageBadgeRevision(svg)
  return `<picture><img src="${src}?v=${revision}" height="${BADGE_HEIGHT}" alt="Coverage" /></picture>`
}

export function migrateReadmeCoverageBadge(
  readme: string,
  slug: string | undefined,
  svg: string,
): string {
  const ref = coverageBadgeRef(slug, svg)
  if (readme.includes(ref)) {
    return readme
  }
  const picRe =
    /<picture>\s*<img\s+src="(?:https:\/\/raw\.githubusercontent\.com\/[^"]+\/)?assets\/coverage\.svg(?:\?[^"<>]*)?"[^>]*\/>\s*<\/picture>/
  if (picRe.test(readme)) {
    return readme.replace(picRe, () => ref)
  }
  const imgRe =
    /<img\s+src="(?:https:\/\/raw\.githubusercontent\.com\/[^"]+\/)?assets\/coverage\.svg(?:\?[^"<>]*)?"[^>]*\/>/
  if (imgRe.test(readme)) {
    return readme.replace(imgRe, () => ref)
  }
  if (LEGACY_BADGE_LINE_RE.test(readme)) {
    return readme.replace(LEGACY_BADGE_LINE_RE, () => ref)
  }
  return readme
}

export function syncCoverageBadge(options: {
  repoRoot: string
  pct: number
  check?: boolean
}): { status: 'current' | 'updated' | 'stale'; svgPath: string; pct: number } {
  const svgPath = path.join(options.repoRoot, BADGE_ASSET_PATH)
  const readmePath = path.join(options.repoRoot, 'README.md')
  const nextSvg = coverageBadgeSvg(options.pct)
  const currentSvg = existsSync(svgPath)
    ? readFileSync(svgPath, 'utf8')
    : undefined
  const currentReadme = existsSync(readmePath)
    ? readFileSync(readmePath, 'utf8')
    : undefined
  const slug = repoGitHubSlug(options.repoRoot)
  const nextReadme =
    currentReadme !== undefined
      ? migrateReadmeCoverageBadge(currentReadme, slug, nextSvg)
      : undefined

  if (currentSvg === nextSvg && currentReadme === nextReadme) {
    return { status: 'current', svgPath, pct: options.pct }
  }
  if (options.check) {
    return { status: 'stale', svgPath, pct: options.pct }
  }
  mkdirSync(path.dirname(svgPath), { recursive: true })
  writeFileSync(svgPath, nextSvg, 'utf8')
  if (nextReadme !== undefined && nextReadme !== currentReadme) {
    writeFileSync(readmePath, nextReadme, 'utf8')
  }
  return { status: 'updated', svgPath, pct: options.pct }
}
