import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export async function approveExport(page, { rpc, report, waitForStage, completedJob, workbook }) {
  const { user } = await rpc(page, 'auth/me')
  const step = (id, config, x) => ({ id, title: '部署验收', position: { x, y: 0 }, config })
  const draft = await rpc(page, 'approvals/saveDraft', {
    key: 'test.' + randomUUID(),
    name: '部署验收',
    businessType: 'export.users.full',
    expectedRevision: 0,
    graph: {
      version: 3,
      steps: [
        step('start', { kind: 'start' }, 0),
        step(
          'review',
          { kind: 'approval', role: '', assignment: { kind: 'people', ids: [user.id] }, quorum: 1 },
          250,
        ),
        step('yes', { kind: 'end', result: 'approved' }, 500),
        step('no', { kind: 'end', result: 'rejected' }, 750),
      ],
      transitions: [
        { source: 'start', target: 'review', outcome: 'next' },
        { source: 'review', target: 'yes', outcome: 'approve' },
        { source: 'review', target: 'no', outcome: 'reject' },
      ],
    },
  })
  await rpc(page, 'approvals/publish', { id: draft.id, expectedRevision: draft.revision })
  await rpc(page, 'approvals/setActive', {
    id: draft.id,
    expectedRevision: draft.revision + 1,
    active: true,
  })
  const exportJob = await rpc(page, 'exports/create', { jobType: 'users', format: 'xlsx' }, 202)
  const frozen = await waitForStage(page, 'exports', exportJob.id, 'approval')
  assert.equal(frozen.status, 'pending')
  assert.equal(frozen.resourceId, null)
  assert.ok(frozen.rowCount > 0)
  const { id } = await rpc(page, 'approvals/start', {
    businessType: 'export.users.full',
    businessId: exportJob.id,
  })
  const before = await rpc(page, 'approvals/detail', { id })
  assert.ok(before.canVote && before.currentNodeId)
  await rpc(page, 'approvals/vote', { id, nodeId: before.currentNodeId, decision: 'approve' })
  const deadline = performance.now() + 60000
  async function waitForExecution() {
    const result = await rpc(page, 'approvals/detail', { id })
    // 投票事务只落节点和 outbox，实例由 Worker 消费信号后推进。
    assert.ok(['pending', 'approved'].includes(result.status))
    assert.notEqual(result.executionStatus, 'failed')
    if (result.executionStatus === 'succeeded') {
      assert.equal(result.status, 'approved')
      assert.equal(result.events.filter((event) => event.kind === 'voted').length, 1)
      assert.equal(result.events.filter((event) => event.kind === 'executionSucceeded').length, 1)
      report('审批发布、投票及执行成功')
      return
    }
    assert.ok(performance.now() < deadline, '等待审批执行超时')
    await delay(1000)
    return waitForExecution()
  }
  await waitForExecution()
  const done = await completedJob(page, 'exports', exportJob.id)
  assert.equal(done.rowCount, frozen.rowCount)
  const files = await workbook(page, await rpc(page, 'exports/presignDownload', { id: done.id }))
  assert.ok(files['xl/worksheets/sheet1.xml'])
}
