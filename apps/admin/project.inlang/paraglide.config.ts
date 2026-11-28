import { resolve } from 'node:path'

import {
  compile,
  defineConfig,
  type ParaglideConfig,
  paraglideVitePlugin,
} from '@inlang/paraglide-js'

const config = {
  outdir: resolve(import.meta.dirname, '../src/paraglide'),
  strategy: ['localStorage', 'baseLocale'],
  outputStructure: 'locale-modules',
  emitTsDeclarations: true,
  emitGitIgnore: false,
  emitPrettierIgnore: false,
  emitReadme: false,
} satisfies ParaglideConfig

/** @public Paraglide CLI 与 Vite 插件按文件名加载此配置。 */
export default defineConfig(config)

export function adminParaglidePlugin(productionOutdir?: string) {
  return paraglideVitePlugin({
    project: import.meta.dirname,
    ...(productionOutdir && {
      outdir: productionOutdir,
      outputStructure: 'message-modules',
      emitTsDeclarations: false,
    }),
  })
}

export async function compileAdminMessages() {
  await compile({ ...config, project: import.meta.dirname, cleanOutdir: false })
}
