import { defineConfig } from 'vite-plus'

import { loadPublicDictHtml } from './src/http/mcp-apps/public-dict-html.ts'

export default defineConfig({
  pack: {
    entry: {
      server: 'src/server.ts',
      worker: 'src/worker.ts',
      migrate: 'src/migrate.ts',
      // module:external
      'external-register': 'src/infra/external-register-cli.ts',
      // endmodule
      // module:printing
      'printing-check': 'src/features/printing/templates/check.ts',
      // endmodule
      // module:csv
      'csv-check': 'dev/csv-check.ts',
      // endmodule
      // module:excelize
      'excelize-check': '../../libs/excelize/scripts/check.mjs',
      // endmodule
      seed: '../../libs/db/src/seed.ts',
    },
    outDir: 'dist',
    format: ['esm'],
    fixedExtension: false,
    platform: 'node',
    target: 'node26',
    clean: true,
    dts: false,
    sourcemap: true,
    plugins: [
      {
        name: 'public-dict-mcp-app',
        async load(id) {
          if (id.replaceAll('\\', '/').endsWith('/http/mcp-apps/public-dict-html.ts')) {
            // 生产构建直接嵌入生成的资源，运行时无需前端依赖或源码。
            return `export const loadPublicDictHtml = () => ${JSON.stringify(await loadPublicDictHtml())}`
          }
        },
      },
    ],
    // 将内部 workspace 包（@verluma/*）及其非 apps/api 直接依赖（如 @orpc/contract）内联进 dist/，
    // 仅排除测试态使用的 PGlite（含动态 eval 与 WASM 模拟库）
    deps: {
      alwaysBundle: [/^@verluma\//],
      neverBundle: ['@electric-sql/pglite'],
      onlyBundle: false,
    },
    // 拷贝运行时非 JS 静态资产（Cedar WASM 二进制与静态 .cedar 策略文件），确保 dist/ 自包含可运行
    copy: [
      { from: 'src/infra/avatar-verify.wasm', to: 'dist' },
      // module:printing
      { from: 'src/features/printing/templates/*.typ', to: 'dist/printing' },
      // endmodule
      // module:csv
      { from: '../../libs/csv/dist/csv-worker.mjs', to: 'dist/csv' },
      { from: '../../libs/csv/dist/csv.wasm', to: 'dist/csv' },
      // endmodule
      {
        from: '../../libs/authz/node_modules/@cedar-policy/cedar-wasm/nodejs/cedar_wasm_bg.wasm',
        to: 'dist',
      },
      {
        from: '../../libs/authz/policies/*.cedar',
        to: 'dist/policies',
      },
    ],
  },
})
