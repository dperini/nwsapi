import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'
import { runDockerBazel } from './env.mts'

export function readRustToolchainChannel(): string {
  const tomlPath = path.join(REPO_ROOT, 'rust-toolchain.toml')
  const text = fs.readFileSync(tomlPath, 'utf8')
  const match = /^\s*channel\s*=\s*"([^"]+)"/m.exec(text)
  if (!match?.[1]) {
    throw new Error(`Unable to parse toolchain channel from ${tomlPath}`)
  }
  return match[1]
}

const RUST_TOOLCHAIN = readRustToolchainChannel()

const RATTLE_COVERAGE_MINIMUM = 99
const RATTLE_DIR = path.join(REPO_ROOT, 'rattle')
const WS_DIR = '/tmp/rattle-cov-ws'
const PROF_DIR = path.join(WS_DIR, 'prof')

interface CrateSpec {
  name: string
  deps: string[]
}

const CRATES: CrateSpec[] = [
  { name: 'has', deps: [] },
  { name: 'stream', deps: [] },
  { name: 'dom_core', deps: ['has', 'stream'] },
  { name: 'dom_tree', deps: ['dom_core', 'has'] },
  { name: 'dom_query', deps: ['dom_core', 'dom_tree', 'has'] },
  { name: 'dom_css', deps: ['dom_query', 'dom_tree'] },
  { name: 'dom_html5', deps: ['dom_core', 'dom_tree'] },
  { name: 'dom_web_apis', deps: ['dom_tree'] },
  { name: 'node', deps: ['dom_core', 'dom_query', 'dom_tree', 'stream'] },
]

const SIMD_SHIM = `
#[allow(dead_code)]
#[derive(Copy, Clone)]
pub struct Simd<T, const N: usize>(pub [T; N]);

impl<const N: usize> Simd<u8, N> {
    #[inline(always)]
    pub fn splat(v: u8) -> Self {
        Self([v; N])
    }
    #[inline(always)]
    pub fn from_slice(s: &[u8]) -> Self {
        let mut arr = [0u8; N];
        arr.copy_from_slice(&s[..N]);
        Self(arr)
    }
    #[inline(always)]
    pub fn simd_eq(self, other: Self) -> Mask<N> {
        let mut m = [false; N];
        for i in 0..N {
            m[i] = self.0[i] == other.0[i];
        }
        Mask(m)
    }
    #[inline(always)]
    pub fn simd_ne(self, other: Self) -> Mask<N> {
        let mut m = [false; N];
        for i in 0..N {
            m[i] = self.0[i] != other.0[i];
        }
        Mask(m)
    }
    #[inline(always)]
    pub fn simd_min(self, other: Self) -> Self {
        let mut arr = [0u8; N];
        for i in 0..N {
            arr[i] = if self.0[i] < other.0[i] { self.0[i] } else { other.0[i] };
        }
        Self(arr)
    }
}

impl<const N: usize> Simd<u32, N> {
    #[inline(always)]
    pub fn splat(v: u32) -> Self {
        Self([v; N])
    }
    #[inline(always)]
    pub fn from_slice(s: &[u32]) -> Self {
        let mut arr = [0u32; N];
        arr.copy_from_slice(&s[..N]);
        Self(arr)
    }
    #[inline(always)]
    pub fn simd_eq(self, other: Self) -> Mask<N> {
        let mut m = [false; N];
        for i in 0..N {
            m[i] = self.0[i] == other.0[i];
        }
        Mask(m)
    }
    #[inline(always)]
    pub fn simd_ne(self, other: Self) -> Mask<N> {
        let mut m = [false; N];
        for i in 0..N {
            m[i] = self.0[i] != other.0[i];
        }
        Mask(m)
    }
    #[inline(always)]
    pub fn simd_min(self, other: Self) -> Self {
        let mut arr = [0u32; N];
        for i in 0..N {
            arr[i] = if self.0[i] < other.0[i] { self.0[i] } else { other.0[i] };
        }
        Self(arr)
    }
}

impl<const N: usize> core::ops::BitAnd for Simd<u32, N> {
    type Output = Self;
    #[inline(always)]
    fn bitand(self, rhs: Self) -> Self {
        let mut arr = [0u32; N];
        for i in 0..N {
            arr[i] = self.0[i] & rhs.0[i];
        }
        Self(arr)
    }
}

impl<const N: usize> core::ops::BitOr for Simd<u32, N> {
    type Output = Self;
    #[inline(always)]
    fn bitor(self, rhs: Self) -> Self {
        let mut arr = [0u32; N];
        for i in 0..N {
            arr[i] = self.0[i] | rhs.0[i];
        }
        Self(arr)
    }
}

impl<const N: usize> core::ops::BitXor for Simd<u32, N> {
    type Output = Self;
    #[inline(always)]
    fn bitxor(self, rhs: Self) -> Self {
        let mut arr = [0u32; N];
        for i in 0..N {
            arr[i] = self.0[i] ^ rhs.0[i];
        }
        Self(arr)
    }
}

impl<const N: usize> core::ops::Not for Simd<u32, N> {
    type Output = Self;
    #[inline(always)]
    fn not(self) -> Self {
        let mut arr = [0u32; N];
        for i in 0..N {
            arr[i] = !self.0[i];
        }
        Self(arr)
    }
}

#[allow(dead_code)]
#[derive(Copy, Clone)]
pub struct Mask<const N: usize>(pub [bool; N]);

impl<const N: usize> core::ops::BitOr for Mask<N> {
    type Output = Self;
    #[inline(always)]
    fn bitor(self, rhs: Self) -> Self {
        let mut m = [false; N];
        for i in 0..N {
            m[i] = self.0[i] || rhs.0[i];
        }
        Self(m)
    }
}

impl<const N: usize> Mask<N> {
    #[inline(always)]
    pub fn any(self) -> bool {
        for i in 0..N {
            if self.0[i] {
                return true;
            }
        }
        false
    }
    #[inline(always)]
    pub fn to_bitmask(self) -> u64 {
        let mut mask = 0u64;
        for i in 0..N {
            if self.0[i] {
                mask |= 1u64 << i;
            }
        }
        mask
    }
}

impl<const N: usize> core::ops::BitAnd for Mask<N> {
    type Output = Self;
    #[inline(always)]
    fn bitand(self, rhs: Self) -> Self {
        let mut m = [false; N];
        for i in 0..N {
            m[i] = self.0[i] && rhs.0[i];
        }
        Self(m)
    }
}
`

export function transformRtSource(src: string): {
  code: string
  usesSimd: boolean
} {
  let out = src.replace(/^#!\[dialect\(Rust\)\]\s*\n?/m, '')
  out = out.replace(/#\[path\s*=\s*"([^"]+)\.rt"\]/g, '#[path = "$1.rs"]')
  // Strip Rattle AnTT #[total] and requires/ensures contract clauses
  out = out.replace(/#\[total\]\s*\n?/g, '')
  out = out.replace(/\b(?:requires|ensures)\s*\{[^}]*\}/g, '')
  const usesSimd = out.includes('core::simd::')
  if (usesSimd) {
    out = out.replace(/^\/\/!.*$/gm, m => '//' + m.slice(3))
    out = out.replace(/^use core::simd::[^;]+;\s*\n?/gm, '')
    out = out.replace(/core::simd::Simd/g, 'crate::simd_shim::Simd')
    out = `use crate::simd_shim::Simd;\n${out}`
  }
  return { code: out, usesSimd }
}

export function copyDirRt(srcDir: string, dstDir: string): boolean {
  let anySimd = false
  fs.mkdirSync(dstDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name)
    if (entry.isDirectory()) {
      if (copyDirRt(srcPath, path.join(dstDir, entry.name))) {
        anySimd = true
      }
    } else if (entry.name.endsWith('.rt')) {
      const dstName = entry.name.slice(0, -3) + '.rs'
      const content = fs.readFileSync(srcPath, 'utf8')
      const { code, usesSimd } = transformRtSource(content)
      if (usesSimd) {
        anySimd = true
      }
      fs.writeFileSync(path.join(dstDir, dstName), code)
    }
  }
  return anySimd
}

export function setupWorkspace(): void {
  fs.rmSync(WS_DIR, { recursive: true, force: true })
  fs.mkdirSync(PROF_DIR, { recursive: true })

  const members = CRATES.map(c => `"${c.name}"`).join(', ')
  fs.writeFileSync(
    path.join(WS_DIR, 'Cargo.toml'),
    `[workspace]\nmembers = [${members}]\nresolver = "2"\n`,
  )

  for (const crate of CRATES) {
    const crateDir = path.join(WS_DIR, crate.name)
    fs.mkdirSync(crateDir, { recursive: true })
    const depsToml = crate.deps
      .map(d => `${d} = { path = "../${d}" }`)
      .join('\n')
    fs.writeFileSync(
      path.join(crateDir, 'Cargo.toml'),
      `[package]\nname = "${crate.name}"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\npath = "src/lib.rs"\n\n[dependencies]\n${depsToml}\n`,
    )
    const srcDst = path.join(crateDir, 'src')
    const anySimd = copyDirRt(path.join(RATTLE_DIR, crate.name, 'src'), srcDst)
    if (anySimd) {
      fs.writeFileSync(path.join(srcDst, 'simd_shim.rs'), SIMD_SHIM)
      const libPath = path.join(srcDst, 'lib.rs')
      const libSrc = fs.readFileSync(libPath, 'utf8')
      fs.writeFileSync(
        libPath,
        `#[allow(dead_code)]\npub(crate) mod simd_shim;\n${libSrc}`,
      )
    }
  }
}

export function findTestBinaries(
  wsDir: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const out = execFileSync(
    'rustup',
    [
      'run',
      RUST_TOOLCHAIN,
      'cargo',
      'test',
      '--workspace',
      '--no-run',
      '--message-format=json',
    ],
    { cwd: wsDir, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  const bins: string[] = []
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) {
      continue
    }
    try {
      const msg = JSON.parse(line)
      if (msg.reason === 'compiler-artifact' && msg.executable) {
        bins.push(msg.executable)
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return bins
}

export function main(): void {
  const skipBazel = process.argv.includes('--skip-bazel')
  setupWorkspace()

  const sysroot = execFileSync(
    'rustup',
    ['run', RUST_TOOLCHAIN, 'rustc', '--print', 'sysroot'],
    {
      encoding: 'utf8',
    },
  ).trim()
  const hostTriple = path.basename(sysroot).replace(`${RUST_TOOLCHAIN}-`, '')
  const llvmBin = path.join(sysroot, 'lib', 'rustlib', hostTriple, 'bin')
  const llvmProfdata = path.join(llvmBin, 'llvm-profdata')
  const llvmCov = path.join(llvmBin, 'llvm-cov')

  const covEnv = {
    ...process.env,
    RUSTFLAGS: '-C instrument-coverage',
    LLVM_PROFILE_FILE: path.join(PROF_DIR, '%p-%m.profraw'),
  }

  console.log('Running cargo test with -C instrument-coverage...')
  execFileSync(
    'rustup',
    ['run', RUST_TOOLCHAIN, 'cargo', 'test', '--workspace'],
    {
      cwd: WS_DIR,
      stdio: 'inherit',
      env: covEnv,
    },
  )

  const profraws = fs
    .readdirSync(PROF_DIR)
    .filter(f => f.endsWith('.profraw'))
    .map(f => path.join(PROF_DIR, f))
  const profdata = path.join(WS_DIR, 'coverage.profdata')
  execFileSync(
    llvmProfdata,
    ['merge', '-sparse', ...profraws, '-o', profdata],
    {
      stdio: 'inherit',
    },
  )

  const bins = findTestBinaries(WS_DIR, covEnv)
  const objectArgs = bins.flatMap((b, i) => (i === 0 ? [b] : ['--object', b]))

  console.log('\n=== LLVM Coverage Report ===')
  execFileSync(
    llvmCov,
    [
      'report',
      ...objectArgs,
      `--instr-profile=${profdata}`,
      '--ignore-filename-regex=(/.cargo/|/rustc/|simd_shim\\.rs)',
    ],
    { stdio: 'inherit' },
  )

  const exportJson = execFileSync(
    llvmCov,
    [
      'export',
      '--summary-only',
      ...objectArgs,
      `--instr-profile=${profdata}`,
      '--ignore-filename-regex=(/.cargo/|/rustc/|simd_shim\\.rs)',
    ],
    { encoding: 'utf8' },
  )
  const summary = JSON.parse(exportJson)
  const totals = summary.data[0].totals
  console.log(
    `\nTOTALS: lines=${totals.lines.percent.toFixed(2)}% (${totals.lines.covered}/${totals.lines.count}) functions=${totals.functions.percent.toFixed(2)}% (${totals.functions.covered}/${totals.functions.count}) regions=${totals.regions.percent.toFixed(2)}% (${totals.regions.covered}/${totals.regions.count})`,
  )

  for (const [label, pct] of [
    ['lines', totals.lines.percent],
    ['functions', totals.functions.percent],
    ['regions', totals.regions.percent],
  ] as const) {
    if (pct < RATTLE_COVERAGE_MINIMUM) {
      console.error(
        `[cover] ERROR: ${label} ${pct.toFixed(2)}% is below ${RATTLE_COVERAGE_MINIMUM}% threshold`,
      )
      process.exit(1)
    }
  }

  if (!skipBazel) {
    console.log('\nRunning Docker bazel test //... ...')
    const status = runDockerBazel(
      'bazel --output_user_root=/cache test //...',
      REPO_ROOT,
    )
    if (status !== 0) {
      process.exit(status)
    }
  }
}

main()
