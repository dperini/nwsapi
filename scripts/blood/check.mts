import { runBlood } from './env.mts'

// Note: Building `wasm` / `stream_wasm` with `--target wasm32-unknown-unknown`
// requires an LLVM 18+ wasm32 toolchain (`getelementptr nuw` in Blood IR).
// On hosts with older clang (e.g. clang-16), `blood check` validates both
// `wasm` and `stream_wasm` packages without invoking the wasm32 backend.

const args = process.argv.slice(2)
const cmd = args.length > 0 ? args : ['check']

process.exit(runBlood(cmd))
