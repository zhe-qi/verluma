import { execFile } from 'node:child_process'
import { chmod, copyFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cwd = fileURLToPath(new URL('../', import.meta.url))
const target = 'wasm32-unknown-unknown'
const { stdout } = await run(
  'cargo',
  ['metadata', '--locked', '--format-version', '1', '--filter-platform', target],
  { cwd },
)
const { packages } = JSON.parse(stdout)
// panic 信息会包含源码绝对路径，统一映射以便在不同用户目录下复现产物。
const flags = packages.map(
  (pkg) => `--remap-path-prefix=${dirname(pkg.manifest_path)}=/src/${pkg.name}`,
)
await run(
  'cargo',
  ['build', '--locked', '--release', '--lib', '--target', target, '--target-dir', 'target'],
  {
    cwd,
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
  },
)
const dest = join(cwd, 'wasm/veilmark_screen.wasm')
await copyFile(join(cwd, 'target', target, 'release/veilmark_screen.wasm'), dest)
await chmod(dest, 0o644)
