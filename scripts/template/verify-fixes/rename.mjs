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
  writeFileSync(
    readme,
    `# Verluma\n\n[Upstream](${upstream}/releases)\n\ngit clone ${upstream}.git\n`,
  )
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
    const contents = readFileSync(readme, 'utf8')
    assert.ok(contents.includes(`${upstream}/releases`), '官方发布链接应保留')
    assert.ok(contents.includes(`git clone ${upstream}.git`), '官方克隆地址应保留')
  } else {
    assert.equal(readFileSync(shared, 'utf8'), '# Shared Verluma notes\n')
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
