import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { parseEnv } from 'node:util'

// 在启动 Vite 前准备完整开发环境。裁剪后的工程没有对应脚本。
if (process.env.VERLUMA_DEV_LITE !== '1' && process.env.VERLUMA_DEV_LITE !== 'true') {
  const root = resolve(import.meta.dirname, '../..')
  const file = resolve(root, '.env')
  const defaults = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'VERLUMA_TRANSFER_BUDGET',
    'VERLUMA_CONFIG_FILE',
    'VERLUMA_CSV_ASSET_DIR',
    'EXCELIZE_BIN_PATH',
    'TYPST_BIN_PATH',
    'TYPST_FONT_DIR',
  ]) {
    if (defaults[key] !== undefined) {
      env[key] ??= defaults[key]
    }
  }
  const printing = resolve(root, 'libs/typst/scripts/prepare.ts')
  const transfers = resolve(root, 'scripts/dev/prepare-transfers.mjs')
  if (existsSync(printing)) {
    execFileSync(process.execPath, [printing], { stdio: 'inherit', env })
  }
  const budget =
    env.VERLUMA_CONFIG_FILE === undefined
      ? env.VERLUMA_TRANSFER_BUDGET
      : (await import('../../apps/api/src/infra/runtime-config.ts')).configuredValue(
          env,
          'VERLUMA_TRANSFER_BUDGET',
        )
  if (budget && existsSync(resolve(root, 'libs/excelize/scripts/build.mjs'))) {
    execFileSync(process.execPath, [transfers], { stdio: 'inherit', env })
  }
}
