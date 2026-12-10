import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

const [fix, project = process.cwd()] = process.argv.slice(2)
assert.ok(['rename-upstream-links', 'rename-skip-symlinks'].includes(fix))
const temp = mkdtempSync(join(tmpdir(), 'verluma-rename-check-'))
try {
  const cwd = join(temp, 'project')
  mkdirSync(cwd)
  const readme = join(cwd, 'README.md')
  const upstream = 'https://github.com/zhe-qi/verluma'
  const shared = join(temp, 'shared.md')
  writeFileSync(readme, `# Verluma\n\n[Upstream](${upstream}/releases)\n`)
  if (fix === 'rename-skip-symlinks') {
    writeFileSync(shared, '# Shared Verluma notes\n')
    symlinkSync(shared, join(cwd, 'shared.md'))
    symlinkSync('missing-target.md', join(cwd, 'missing.md'))
  }
  execFileSync(process.execPath, [resolve(project, 'scripts/codegen/rename.ts'), 'example-app'], {
    cwd,
    stdio: 'inherit',
  })
  assert.match(readFileSync(readme, 'utf8'), /^# ExampleApp\n/)
  if (fix === 'rename-upstream-links') {
    assert.ok(readFileSync(readme, 'utf8').includes(`${upstream}/releases`))
  } else {
    assert.equal(readFileSync(shared, 'utf8'), '# Shared Verluma notes\n')
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
