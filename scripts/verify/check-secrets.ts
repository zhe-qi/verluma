import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { Effect } from 'effect'

import { runScript } from '../effect-script.ts'

await runScript(
  Effect.gen(function* () {
    const isCI = process.env.CI === 'true'
    const check = yield* Effect.sync(() => spawnSync('gitleaks', ['version'], { stdio: 'ignore' }))

    if (check.error || check.status !== 0) {
      if (isCI) {
        console.error('✗ gitleaks is required in CI but was not found or failed to run.')
        return 1
      }
      console.warn(
        '⚠ gitleaks not installed locally; skipping staged secret scan. Install gitleaks to enable pre-commit secret scanning.',
      )
      return 0
    }

    const result = yield* Effect.sync(() =>
      spawnSync('gitleaks', ['protect', '--staged', '--redact', '--verbose'], { stdio: 'inherit' }),
    )

    return result.status ?? 1
  }),
)
