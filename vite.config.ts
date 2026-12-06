import { defineConfig } from 'vite-plus'

export default defineConfig({
  staged: {
    '*.{ts,tsx,mts,cts,js,mjs}': ['vp lint -c .oxlintrc.json', 'vp fmt -c .oxfmtrc.json --check'],
  },
})
