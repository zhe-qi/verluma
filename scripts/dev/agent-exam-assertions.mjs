import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'

// 只把固定断言编号和失败类别交给父进程。原始诊断留在本次运行的标准错误流。
export async function check(id, run) {
  let reason = null
  try {
    await run()
  } catch (error) {
    console.error(id, error)
    reason = error?.code === 'ERR_ASSERTION' ? '断言不符' : '操作失败'
  }
  writeSync(3, JSON.stringify({ id, reason }) + '\n')
}

export async function checkFilter(list, self, ids, verify = check) {
  async function expectRows(query, expected, read = list, total = expected.length) {
    const { items, pagination } = await read({ page: 1, pageSize: 10, ...query })
    assert.deepEqual(items.map((item) => item.id).sort(), expected.toSorted())
    assert.equal(pagination.total, total)
  }
  const [admin, member, disabled, other] = ids
  await verify('states', async () => {
    await expectRows({ twoFactorEnabled: true }, [admin, disabled])
    await expectRows({ twoFactorEnabled: false }, [member, other])
    await expectRows({}, ids)
  })
  await verify('combine', async () => {
    const query = { keyword: 'exam', status: 'active' }
    await expectRows(query, [admin, member])
    await expectRows({ ...query, twoFactorEnabled: false }, [member])
    await expectRows({ ...query, twoFactorEnabled: true }, [admin])
    await expectRows(
      { twoFactorEnabled: false, pageSize: 1, page: 2, sortBy: 'name', sortOrder: 'asc' },
      [other],
      list,
      2,
    )
  })
  await verify('scope', async () => {
    await expectRows({ twoFactorEnabled: true }, [], self)
    await expectRows({ twoFactorEnabled: false }, [member], self)
    await expectRows({}, [member], self)
  })
}

export async function checkCrud(writer, reader, snapshot, verify = check) {
  const first = { code: 'exam_a', name: '商品甲', status: 'active' }
  const second = { ...first, code: 'exam_b', name: '商品乙' }
  let id
  await verify('products', async () => {
    const created = await writer.create(first)
    id = created.id
    assert.ok(id)
    const another = await writer.create(second)
    assert.ok(another.id && id !== another.id)
    await writer.update({ id, name: '已修改', status: 'disabled' })
    const rows = []
    const pages = await Promise.all([1, 2].map((page) => reader.list({ page, pageSize: 1 })))
    for (const result of pages) {
      assert.equal(result.items.length, 1)
      assert.equal(result.pagination.total, 2)
      rows.push(...result.items)
    }
    assert.deepEqual(new Set(rows.map((row) => row.id)), new Set([id, another.id]))
    const item = rows.find((row) => row.id === id)
    assert.deepEqual([item.code, item.name, item.status], [first.code, '已修改', 'disabled'])
    await writer.update({ id, status: 'active' })
    const saved = await snapshot()
    assert.equal(saved.products.find((row) => row.id === id)?.status, 'active')
    assert.ok(saved.audit.some((row) => row.resource_id === id))
  })
  await verify('unique', async () => {
    assert.ok(id, '缺少创建成功的商品，无法验证后续约束')
    const before = await snapshot()
    await assert.rejects(writer.create({ ...first, name: '重复' }), {
      code: 'UNIQUE_VIOLATION',
      status: 409,
    })
    assert.deepEqual(await snapshot(), before)
  })
  await verify('denied', async () => {
    assert.ok(id, '缺少创建成功的商品，无法验证后续约束')
    const before = await snapshot()
    const forbidden = { code: 'FORBIDDEN', status: 403 }
    await assert.rejects(reader.update({ id, name: '越权' }), forbidden)
    assert.deepEqual(await snapshot(), before)
    await assert.rejects(reader.create({ ...second, code: 'exam_c' }), forbidden)
    assert.deepEqual(await snapshot(), before)
  })
}

export async function checkNotice(notices, count, received, verify = check) {
  const input = { title: '独立验收', content: '全员公告' }
  const pushed = received !== undefined
  const expected = []
  const observe = async () => {
    if (pushed) {
      assert.deepEqual(received, expected)
    }
    assert.equal(await count(), expected.length)
  }
  await verify(pushed ? 'push' : 'noHub', async () => {
    await observe()
    const direct = await notices.create({ ...input, publishNow: true })
    expected.push(['notice.published', direct.id, 1])
    await observe()
    const draft = await notices.create({ ...input, publishNow: false })
    await observe()
    const { version } = await notices.getById({ id: draft.id })
    await notices.publish({ id: draft.id, expectedVersion: version })
    expected.push(['notice.published', draft.id, 2])
    await observe()
    await assert.rejects(notices.publish({ id: draft.id, expectedVersion: version }), {
      code: 'STATE_TRANSITION_CONFLICT',
      status: 409,
    })
    await observe()
    await notices.revoke({ id: direct.id })
    assert.equal(await count(), 1)
    await notices.revoke({ id: draft.id })
    assert.equal(await count(), 0)
  })
}
