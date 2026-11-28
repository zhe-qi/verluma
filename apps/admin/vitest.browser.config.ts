import { playwright } from '@vitest/browser-playwright'
import { defineConfig, mergeConfig } from 'vitest/config'

import viteConfig from './vite.config.ts'

export default defineConfig((env) =>
  mergeConfig(viteConfig(env), {
    test: {
      update: 'none',
      reporters: ['default', ['@vitest/ui/reporter', { singleFile: true }]],
      browser: {
        enabled: true,
        headless: true,
        provider: playwright({
          launchOptions: { channel: 'chromium' },
          contextOptions: {
            colorScheme: 'light',
            deviceScaleFactor: 1,
            reducedMotion: 'reduce',
          },
        }),
        instances: [{ browser: 'chromium', include: ['src/**/*.browser.test.{ts,tsx}'] }],
        viewport: { width: 1024, height: 720 },
        traceView: { mode: 'failure-only', ariaSnapshot: true },
      },
    },
  }),
)
