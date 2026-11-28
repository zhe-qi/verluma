import { spawnSync } from 'node:child_process'

const isCI = process.env.CI === 'true'
const check = spawnSync('gitleaks', ['version'], { stdio: 'ignore' })

if (check.error || check.status !== 0) {
  if (isCI) {
    console.error('✗ gitleaks is required in CI but was not found or failed to run.')
    process.exit(1)
  }
  console.warn(
    '⚠ gitleaks not installed locally; skipping staged secret scan. Install gitleaks to enable pre-commit secret scanning.',
  )
  process.exit(0)
}

const result = spawnSync('gitleaks', ['protect', '--staged', '--redact', '--verbose'], {
  stdio: 'inherit',
})

process.exit(result.status ?? 1)
