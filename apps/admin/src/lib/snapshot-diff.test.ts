import { describe, expect, it } from 'vitest'

import { computeSnapshotDiff } from './snapshot-diff'

describe('computeSnapshotDiff', () => {
  it('marks nothing as changed for identical snapshots', () => {
    const diff = computeSnapshotDiff({ id: '1', status: 'active' }, { id: '1', status: 'active' })

    expect(diff.removedCount).toBe(0)
    expect(diff.addedCount).toBe(0)
    expect(diff.before.every((line) => !line.changed)).toBe(true)
    expect(diff.after.every((line) => !line.changed)).toBe(true)
  })

  it('highlights a single changed value on both sides', () => {
    const diff = computeSnapshotDiff({ status: 'active' }, { status: 'disabled' })

    expect(diff.removedCount).toBe(1)
    expect(diff.addedCount).toBe(1)
    expect(diff.before.find((line) => line.changed)?.text).toContain('"active"')
    expect(diff.after.find((line) => line.changed)?.text).toContain('"disabled"')
  })

  it('marks newly added lines in the after snapshot', () => {
    const diff = computeSnapshotDiff({}, { name: 'alice' })

    expect(diff.removedCount).toBe(1)
    expect(diff.addedCount).toBe(3)
    expect(diff.after.some((line) => line.changed && line.text.includes('"name": "alice"'))).toBe(
      true,
    )
  })

  it('marks removed lines in the before snapshot', () => {
    const diff = computeSnapshotDiff({ name: 'alice' }, {})

    expect(diff.removedCount).toBe(3)
    expect(diff.addedCount).toBe(1)
    expect(diff.before.some((line) => line.changed && line.text.includes('"name": "alice"'))).toBe(
      true,
    )
  })

  it('treats null snapshots as the JSON literal null', () => {
    const diff = computeSnapshotDiff(null, null)

    expect(diff.beforeText).toBe('null')
    expect(diff.afterText).toBe('null')
    expect(diff.removedCount).toBe(0)
    expect(diff.addedCount).toBe(0)
  })
})
