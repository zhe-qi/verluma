interface SnapshotDiffLine {
  readonly text: string
  readonly changed: boolean
}

export interface SnapshotDiff {
  readonly beforeText: string
  readonly afterText: string
  readonly before: ReadonlyArray<SnapshotDiffLine>
  readonly after: ReadonlyArray<SnapshotDiffLine>
  readonly removedCount: number
  readonly addedCount: number
}

function toJsonText(value: unknown): string {
  // 顶层值不可序列化时，JSON.stringify 会返回 undefined。
  const text = JSON.stringify(value, null, 2) as string | undefined
  return text ?? 'null'
}

/**
 * 对两份审计快照做行级 LCS 差异计算：在“变更前”标记被删除行，在“变更后”标记新增行，
 * 让并排面板能直观高亮出真正变化的位置。
 */
export function computeSnapshotDiff(before: unknown, after: unknown): SnapshotDiff {
  const beforeText = toJsonText(before)
  const afterText = toJsonText(after)
  const beforeLines = beforeText.split('\n')
  const afterLines = afterText.split('\n')
  const beforeLength = beforeLines.length
  const afterLength = afterLines.length

  const lcs: number[][] = Array.from({ length: beforeLength + 1 }, () =>
    Array.from({ length: afterLength + 1 }, () => 0),
  )

  for (let i = beforeLength - 1; i >= 0; i -= 1) {
    for (let j = afterLength - 1; j >= 0; j -= 1) {
      lcs[i][j] =
        beforeLines[i] === afterLines[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }

  const beforeChanged = Array.from({ length: beforeLength }, () => true)
  const afterChanged = Array.from({ length: afterLength }, () => true)

  let i = 0
  let j = 0
  while (i < beforeLength && j < afterLength) {
    if (beforeLines[i] === afterLines[j]) {
      beforeChanged[i] = false
      afterChanged[j] = false
      i += 1
      j += 1
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      i += 1
    } else {
      j += 1
    }
  }

  return {
    beforeText,
    afterText,
    before: beforeLines.map((text, index) => ({ text, changed: beforeChanged[index] })),
    after: afterLines.map((text, index) => ({ text, changed: afterChanged[index] })),
    removedCount: beforeChanged.filter(Boolean).length,
    addedCount: afterChanged.filter(Boolean).length,
  }
}
