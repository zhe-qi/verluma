import '@/styles/index.css'

import { expect, test } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import {
  ContextFilePartSchema,
  ContextUploadSchema,
  contextDirectBytes,
  contextPartBytes,
  contextPartsUnavailable,
  type ContextCatalog,
  type ContextEntry,
  type ContextVersions,
} from '@verluma/contract'

import { mount } from './assessment-browser.fixture'
import { SourceLocation } from './source-location'

const dialog = page.getByRole('dialog')
const library = page.getByRole('region', { name: '知识库', exact: true })
const drawer = page.getByRole('dialog', { name: '版本记录' })
const drawerButton = (name: string) => drawer.getByRole('button', { name, exact: true })
const rowMore = library.getByRole('table').getByRole('button', { name: '更多操作' })
const libraryButton = (name: string) => library.getByRole('button', { name, exact: true })
async function rowAction(name: string) {
  await expect.element(library.getByText('构建中')).toBeVisible()
  const direct = libraryButton(name)
  if (direct.query()) {
    await direct.click()
  } else {
    await rowMore.click()
    await page.getByRole('menuitem', { name, exact: true }).click()
  }
}
const actionButton = (name: string) => dialog.getByRole('button', { name, exact: true })
const label = (text: string) => dialog.getByLabelText(text, { exact: true })
const documentId = crypto.randomUUID()
const collectionId = crypto.randomUUID()
const revisionId = crypto.randomUUID()
const buildId = crypto.randomUUID()
const latest = crypto.randomUUID()
const expected = 'a'.repeat(64)
const uploadFailed = '上传未确认。保留原件和表单重试，可避免重复提交。'
const item: ContextCatalog['rows'][number] = {
  documentId,
  collectionId,
  collectionName: '说明材料',
  enabled: true,
  latestBuildId: latest,
  activeBuildId: null,
  state: 'building',
  title: null,
}
const catalog: ContextCatalog = { rows: [item], formats: ['txt', 'md', 'csv'] }
const history: ContextVersions = {
  documentId,
  latestBuildId: latest,
  rows: [
    {
      revisionId,
      buildId,
      revisionNo: '7',
      publishSeq: '9007199254740993',
      parser: 'utf8-v1',
      splitter: 'structure-v1',
      recordedAt: '2026-01-01T00:00:00Z',
      releasedAt: null,
      validFrom: null,
      validTo: null,
      active: false,
      eligible: true,
      latest: false,
      revoked: false,
      parse: 'done',
      index: 'done',
    },
  ],
  audiences: { document: { mode: 'inherit' }, collection: { mode: 'all' }, version: expected },
}
const receipt = { revisionId, buildId, created: true, publishSeq: '9007199254740994' }

function fits(scope = dialog) {
  const node = scope.element()
  expect(node.scrollWidth).toBeLessThanOrEqual(node.clientWidth + 1)
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  const bounds = node.getBoundingClientRect()
  expect(bounds.left).toBeGreaterThanOrEqual(0)
  expect(bounds.right).toBeLessThanOrEqual(window.innerWidth + 1)
}

test('窄屏键盘打开目录，按集合和游标分页，无共享权限不显示受众，收回权限卸载敏感内容', async () => {
  await page.viewport(350, 640)
  const { calls, revoke, checkPrivacy } = mount(['context:write'], ({ action, input }) => {
    if (action === 'versions') {
      return history
    }
    if (input.keyword) {
      return { ...catalog, rows: [] }
    }
    return input.after
      ? { ...catalog, rows: [{ ...item, enabled: false, state: 'inactive' }] }
      : { ...catalog, next: documentId }
  })
  await expect.element(library.getByText('构建中')).toBeVisible()
  expect(calls[0]).toEqual({ action: 'catalog', input: { limit: 10 } })
  fits(library)
  const search = library.getByRole('textbox', { name: '标题或集合名' })
  await search.fill('无匹配标题')
  await userEvent.keyboard('{Enter}')
  await expect.element(library.getByText('当前范围内没有匹配的文档')).toBeVisible()
  expect(calls.at(-1)?.input).toEqual({ limit: 10, keyword: '无匹配标题' })
  fits(library)
  await expect.element(library.getByRole('columnheader', { name: '状态' })).toBeVisible()
  await libraryButton('清空搜索').click()
  await expect.element(library.getByText('构建中')).toBeVisible()
  libraryButton('说明材料').element().focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(libraryButton('全部集合')).toBeVisible()
  await libraryButton('下一页').click()
  await expect.element(library.getByText('已停用')).toBeVisible()
  expect(calls.at(-1)?.input).toEqual({ collectionId, limit: 10, after: documentId })
  await rowMore.click()
  expect(page.getByRole('menuitem', { name: '上传资料' }).query()).toBeNull()
  await userEvent.keyboard('{Escape}')
  await libraryButton('上一页').click()
  await rowAction('管理版本与可见范围')
  await expect.element(drawer.getByText('修订 7 · 发布序号 9007199254740993')).toBeVisible()
  expect(drawer.getByText('可见范围', { exact: true }).query()).toBeNull()
  fits(drawer)
  await userEvent.keyboard('{Escape}')
  await expect.element(drawer).not.toBeInTheDocument()
  await expect.element(library.getByText('构建中')).toBeVisible()
  expect(calls.filter((call) => call.action === 'catalog').at(-1)?.input).toEqual({
    collectionId,
    limit: 10,
  })
  checkPrivacy()
  revoke()
  await expect.element(library).not.toBeInTheDocument()
})

test('目录复用表格显示设置，主列与操作列固定，刷新后保留密度与列选择', async () => {
  const { calls, checkPrivacy } = mount(['context:write'], () => catalog)
  await expect.element(library.getByText('构建中')).toBeVisible()
  await libraryButton('显示设置').click()
  const settings = page.getByRole('dialog', { name: '显示设置' })
  await settings.getByText('紧凑', { exact: true }).click()
  await settings.getByRole('checkbox', { name: '所属集合' }).click()
  expect(settings.getByRole('checkbox', { name: '文档标题' }).query()).toBeNull()
  expect(settings.getByRole('checkbox', { name: '操作' }).query()).toBeNull()
  await userEvent.keyboard('{Escape}')
  await libraryButton('刷新列表').click()
  await expect.poll(() => calls.length).toBe(2)
  await expect.element(library.getByText('构建中')).toBeVisible()
  await expect.element(library.getByRole('table')).toHaveAttribute('data-density', 'compact')
  expect(library.getByRole('columnheader', { name: '所属集合' }).query()).toBeNull()
  await expect.element(library.getByRole('columnheader', { name: '文档标题' })).toBeVisible()
  checkPrivacy()
})

test('服务端搜索跨过空批次，翻页沿用关键词和集合，重新搜索清空游标', async () => {
  const skipped = crypto.randomUUID()
  const { calls, checkPrivacy } = mount(['context:write'], ({ input }) => {
    if (!input.keyword) {
      return catalog
    }
    if (input.keyword === '缺失') {
      return { ...catalog, rows: [], next: crypto.randomUUID() }
    }
    if (!input.after) {
      return { ...catalog, rows: [], next: skipped }
    }
    return {
      ...catalog,
      rows: [{ ...item, title: input.after === skipped ? '设备目录' : '设备报价' }],
      next: input.after === skipped ? documentId : undefined,
    }
  })
  await libraryButton('说明材料').click()
  await expect.element(libraryButton('全部集合')).toBeVisible()
  const search = library.getByRole('textbox', { name: '标题或集合名' })
  await search.fill('  设备  ')
  await userEvent.keyboard('{Enter}')
  await expect.element(libraryButton('设备目录')).toBeVisible()
  const request = { limit: 10, keyword: '设备', collectionId }
  expect(calls.slice(-2).map(({ input }) => input)).toEqual([
    request,
    { ...request, after: skipped },
  ])
  await libraryButton('下一页').click()
  await expect.element(libraryButton('设备报价')).toBeVisible()
  expect(calls.at(-1)?.input).toEqual({ ...request, after: documentId })
  await expect.element(search).toHaveValue('设备')
  await search.fill('缺失')
  const count = calls.length
  await userEvent.keyboard('{Enter}')
  await expect.element(library.getByText(/本批没有匹配/)).toBeVisible()
  expect(calls[count]?.input).toEqual({ ...request, keyword: '缺失' })
  expect(calls).toHaveLength(count + 5)
  await expect.element(libraryButton('下一页')).toBeEnabled()
  await libraryButton('清空搜索').click()
  await expect.element(library.getByText('构建中')).toBeVisible()
  expect(calls.at(-1)?.input).toEqual({ limit: 10, collectionId })
  checkPrivacy()
})

test('目录在加载、失败与空结果时保留列名，点击集合名称筛选并沿用集合建档', async () => {
  let count = 0
  let resume: () => void = () => {}
  const wait = new Promise<void>((resolve) => {
    resume = resolve
  })
  const { calls } = mount(['context:write'], async () => {
    count++
    if (count === 1) {
      await wait
      throw new TypeError('中断')
    }
    return count === 2 ? { ...catalog, rows: [] } : catalog
  })
  const header = library.getByRole('columnheader', { name: '文档标题' })
  await expect.element(header).toBeVisible()
  await expect.poll(() => count).toBe(1)
  resume()
  await expect.element(library.getByRole('alert')).toBeVisible()
  await expect.element(header).toBeVisible()
  await libraryButton('重试').click()
  await expect.element(library.getByText(/这里还没有/)).toBeVisible()
  await expect.element(header).toBeVisible()
  await libraryButton('刷新列表').click()
  await libraryButton('说明材料').click()
  await expect.element(libraryButton('全部集合')).toBeVisible()
  expect(calls.at(-1)?.input).toEqual({ collectionId, limit: 10 })
  await rowAction('在此集合导入')
  await expect.element(actionButton('所属集合')).toHaveTextContent('说明材料')
  await expect.element(actionButton('导入资料')).toBeDisabled()
})

test('直接导入先选集合并确认受众，上传中断后重试复用文档和请求键', async () => {
  await page.viewport(360, 680)
  let attempt = 0
  const { calls, checkPrivacy } = mount(['context:write'], ({ action }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'createDocument') {
      return { documentId, collectionId }
    }
    if (++attempt === 1) {
      throw new TypeError('中断')
    }
    return receipt
  })
  await libraryButton('导入资料').click()
  await expect.element(label('原件')).toBeEnabled()
  await label('原件').upload(new File(['abc'], '说明.txt'))
  await actionButton('所属集合').click()
  await page
    .getByRole('dialog', { name: '选择集合' })
    .getByRole('button', { name: '说明材料', exact: true })
    .click()
  await expect.element(page.getByRole('dialog', { name: '选择集合' })).not.toBeInTheDocument()
  await expect.element(actionButton('导入资料')).toBeDisabled()
  await dialog.getByRole('checkbox', { name: '我已确认资料的可见范围' }).click()
  fits()
  await actionButton('导入资料').click()
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(uploadFailed)
  await expect.element(actionButton('所属集合')).toBeDisabled()
  await actionButton('导入资料').click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  const writes = calls.filter(({ action }) => action !== 'catalog')
  expect(writes.map(({ action }) => action)).toEqual(['createDocument', 'upload', 'upload'])
  expect(writes[0]?.input).toEqual({ collectionId })
  expect(writes[1]?.input).toMatchObject({ documentId, title: '说明' })
  expect(writes[1]).toEqual(writes[2])
  checkPrivacy()
})

test('录入正文时创建新集合，更改集合需重新确认，丢失建档回执时阻止重复提交', async () => {
  const { calls } = mount(['context:write'], ({ action }) => {
    if (action === 'catalog') {
      return catalog
    }
    throw new TypeError('中断')
  })
  await libraryButton('录入正文').click()
  await label('文档标题').fill('说明')
  await label('正文').fill('文章内容')
  await dialog.getByRole('switch', { name: '新建全员集合' }).click()
  await label('新集合名称').fill('测试')
  const confirm = dialog.getByRole('checkbox', { name: '我已确认资料的可见范围' })
  await confirm.click()
  await label('新集合名称').fill('新集合')
  await expect.element(confirm).not.toBeChecked()
  await confirm.click()
  await actionButton('录入正文').click()
  await expect.element(dialog.getByText(/未能确认是否已建档/)).toBeVisible()
  await expect.element(actionButton('录入正文')).toBeDisabled()
  expect(calls.filter(({ action }) => action !== 'catalog')).toEqual([
    { action: 'createDocument', input: { collectionName: '新集合' } },
  ])
})

function dropFiles(...files: File[]) {
  const dataTransfer = new DataTransfer()
  for (const file of files) {
    dataTransfer.items.add(file)
  }
  const area = dialog.getByRole('button', { name: /拖放一个文件|重新选择/ }).element()
  for (const type of ['dragover', 'drop']) {
    const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true })
    area.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
}

test('拖放仅接受一个原件，立即提示格式、空文件和大小，手填标题在重选后保留', async () => {
  await page.viewport(350, 640)
  const { calls, checkPrivacy } = mount(['context:write'], ({ action }) =>
    action === 'catalog' ? catalog : receipt,
  )
  await rowAction('上传资料')
  await expect.element(label('原件')).toBeEnabled()
  const valid = new File(['abc'], '采购说明.markdown')
  dropFiles(valid, valid)
  await expect.element(dialog.getByText('每次只能上传一个文件。')).toBeVisible()
  await expect.element(label('文档标题')).toHaveValue('')
  dropFiles(new File(['bad'], '表格.pdf'))
  await expect.element(dialog.getByText('请选择支持的文件格式。')).toBeVisible()
  dropFiles(new File([], '空文件.txt'))
  await expect.element(dialog.getByText(/请选择非空且不超过/)).toBeVisible()
  dropFiles(valid)
  await expect.element(dialog.getByText('采购说明.markdown')).toBeVisible()
  await expect.element(dialog.getByText(/3 B/)).toBeVisible()
  await expect.element(label('文档标题')).toHaveValue('采购说明')
  await label('文档标题').fill('自定义标题')
  await label('原件').upload(new File(['xyz'], '重选.txt'))
  await expect.element(dialog.getByText('重选.txt')).toBeVisible()
  dropFiles(valid)
  await expect.element(label('文档标题')).toHaveValue('自定义标题')
  fits()
  expect(calls).toHaveLength(1)
  await actionButton('上传资料').click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(calls[1]?.input).toMatchObject({ format: 'md', title: '自定义标题', base64: 'YWJj' })
  checkPrivacy()
})

test('小文件按服务器可用格式校验，出现网络中断后使用同一请求键和有效期重试', async () => {
  await page.viewport(375, 680)
  let tries = 0
  const { calls, checkPrivacy } = mount(['context:write'], ({ action }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (++tries === 1) {
      throw new TypeError('中断')
    }
    return receipt
  })
  await rowAction('上传资料')
  await expect.element(label('原件')).toBeEnabled()
  fits()
  expect(label('文档 ID').query()).toBeNull()
  await label('原件').upload(new File(['无内容'], '无效原件.pdf'))
  await actionButton('上传资料').click()
  await expect.element(dialog.getByText('请选择支持的文件格式。')).toBeVisible()
  expect(calls).toHaveLength(1)
  await label('原件').upload(new File(['原文\n'], '资料.md'))
  await label('生效时间（东八区）').fill('2026-01-02T08:30')
  await label('失效时间（东八区）').fill('2036-01-02T08:30')
  await actionButton('上传资料').click()
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(uploadFailed)
  await actionButton('上传资料').click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(calls[2]).toEqual({ action: 'catalog', input: { limit: 1 } })
  expect(calls[1]).toEqual(calls[3])
  expect(ContextUploadSchema.parse(calls[1]!.input)).toEqual({
    documentId,
    title: '资料',
    requestKey: expect.any(String),
    format: 'md',
    base64: new Uint8Array(new TextEncoder().encode('原文\n')).toBase64(),
    validFrom: '2026-01-02T08:30:00+08:00',
    validTo: '2036-01-02T08:30:00+08:00',
  })
  checkPrivacy()
})

test('大文件分片回执不符时阻断提交，原件和请求键不变时可重新暂存并按完整摘要封口', async () => {
  const bytes = new Uint8Array(contextDirectBytes + 1).fill(97)
  bytes[contextPartBytes] = 98
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()
  let attempts = 0
  const { calls, checkPrivacy } = mount(['context:write'], ({ action, input }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'stageFile') {
      return { index: ++attempts === 1 ? 7 : input.index }
    }
    return receipt
  })
  await rowAction('上传资料')
  expect(label('文档 ID').query()).toBeNull()
  await label('原件').upload(new File([bytes], '长文.txt'))
  await actionButton('上传资料').click()
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(uploadFailed)
  expect(calls.map((c) => c.action)).toEqual(['catalog', 'stageFile', 'catalog'])
  await actionButton('上传资料').click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(calls.map((c) => c.action)).toEqual([
    'catalog',
    'stageFile',
    'catalog',
    'stageFile',
    'stageFile',
    'upload',
    'catalog',
  ])
  const parts = calls.slice(3, 5).map(({ input }) => ContextFilePartSchema.parse(input))
  expect(calls[1]?.input.requestKey).toBe(parts[0]?.requestKey)
  expect(parts.map((item) => item.index)).toEqual([0, 1])
  expect(parts[0]?.base64).toBe(bytes.subarray(0, contextPartBytes).toBase64())
  expect(parts[1]?.base64).toBe(bytes.subarray(contextPartBytes).toBase64())
  expect(calls.findLast((call) => call.action === 'upload')?.input).toEqual({
    documentId,
    title: '长文',
    format: 'txt',
    requestKey: parts[0]?.requestKey,
    sha256: digest,
    size: bytes.length,
  })
  checkPrivacy()
})

async function beginLargeUpload() {
  await rowAction('上传资料')
  await label('原件').upload(new File([new Uint8Array(contextDirectBytes + 1)], '采购.txt'))
  await label('生效时间（东八区）').fill('2026-03-03T08:30')
  await actionButton('上传资料').click()
}

test('分片达到暂存上限后丢失封口回执，仅用原请求核对已提交结果', async () => {
  await page.viewport(375, 680)
  let remaining = 2
  let submitted = false
  const { calls, checkPrivacy } = mount(['context:write'], ({ action, input }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'stageFile') {
      if (remaining-- === 0) {
        throw new TypeError('暂存已达上限')
      }
      return { index: input.index }
    }
    if (!submitted) {
      submitted = true
      throw new TypeError('已提交，连接中断')
    }
    return { ...receipt, created: false }
  })
  await beginLargeUpload()
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(uploadFailed)
  fits()
  expect(calls.map(({ action }) => action)).toEqual([
    'catalog',
    'stageFile',
    'stageFile',
    'upload',
    'catalog',
  ])
  await actionButton('上传资料').click()
  await expect.poll(() => calls.length).toBe(7)
  expect(calls.map(({ action }) => action)).toEqual([
    'catalog',
    'stageFile',
    'stageFile',
    'upload',
    'catalog',
    'upload',
    'catalog',
  ])
  await expect.element(page.getByText('已找到本次提交的修订，未重复创建。')).toBeVisible()
  expect(calls[3]).toEqual(calls[5])
  expect(ContextUploadSchema.parse(calls[5]!.input)).toMatchObject({
    validFrom: '2026-03-03T08:30:00+08:00',
    size: contextDirectBytes + 1,
    title: '采购',
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  checkPrivacy()
})

test('核对封口时仅明确暂存失效可重传，其他 422、403 和网络错误都不重传原件', async () => {
  let seals = 0
  const { calls } = mount(['context:write'], ({ action, input }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'stageFile') {
      return { index: input.index }
    }
    seals++
    if (seals === 1 || seals === 4) {
      throw new TypeError('封口回执未知')
    }
    if (seals === 6) {
      return receipt
    }
    const status = seals === 3 ? 403 : 422
    const code = status === 403 ? 'FORBIDDEN' : 'UNPROCESSABLE_ENTITY'
    const reason = seals === 2 ? '文件无法解析' : contextPartsUnavailable
    return Response.json(
      {
        json: {
          defined: true,
          code,
          message: contextPartsUnavailable,
          data: { params: { reason } },
        },
      },
      { status },
    )
  })
  await beginLargeUpload()
  async function retry(count: number) {
    await expect.element(dialog.getByRole('alert')).toHaveTextContent(uploadFailed)
    expect(calls.filter(({ action }) => action === 'stageFile')).toHaveLength(2)
    expect(seals).toBe(count)
    await actionButton('上传资料').click()
  }
  await retry(1)
  await retry(2)
  await retry(3)
  await retry(4)
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(calls.map(({ action }) => action)).toEqual([
    'catalog',
    'stageFile',
    'stageFile',
    'upload',
    'catalog',
    'upload',
    'catalog',
    'upload',
    'catalog',
    'upload',
    'catalog',
    'upload',
    'stageFile',
    'stageFile',
    'upload',
    'catalog',
  ])
  const writes = calls.filter(({ action }) => action !== 'catalog')
  expect(writes.slice(7, 10)).toEqual(writes.slice(0, 3))
  expect(writes.slice(3, 7)).toEqual(Array(4).fill(writes[2]))
})

test('主动停止封口后重试先核对回执，更改标题则另起请求并重新暂存', async () => {
  let seals = 0
  const { calls } = mount(['context:write'], ({ action, input }, signal) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'stageFile') {
      return { index: input.index }
    }
    seals++
    if (seals === 1) {
      return new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason))
      })
    }
    if (seals === 2) {
      throw new TypeError('断网')
    }
    return receipt
  })
  await beginLargeUpload()
  await expect.poll(() => seals).toBe(1)
  await actionButton('停止上传').click()
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(uploadFailed)
  await actionButton('上传资料').click()
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(uploadFailed)
  expect(calls.map(({ action }) => action)).toEqual([
    'catalog',
    'stageFile',
    'stageFile',
    'upload',
    'upload',
    'catalog',
  ])
  expect(calls[4]).toEqual(calls[3])
  await label('文档标题').fill('新的采购规则')
  await actionButton('上传资料').click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(calls.slice(6, 9).map(({ action }) => action)).toEqual([
    'stageFile',
    'stageFile',
    'upload',
  ])
  expect(calls[6]?.input.requestKey).not.toEqual(calls[1]?.input.requestKey)
  expect(calls[8]?.input.title).toBe('新的采购规则')
  expect(calls[8]?.input.requestKey).toBe(calls[6]?.input.requestKey)
})

test('上传失败后按新目录收起失效格式，阻止再次上传并允许改选', async () => {
  let writes = 0
  const { calls } = mount(['context:write'], ({ action }) => {
    if (action === 'catalog') {
      return writes ? { ...catalog, formats: ['txt', 'md'] } : catalog
    }
    if (++writes === 1) {
      throw new TypeError('组件离线')
    }
    return receipt
  })
  await rowAction('上传资料')
  await label('原件').upload(new File(['名称,值\n甲,1'], '资料.csv'))
  await actionButton('上传资料').click()
  await expect.element(label('原件')).toHaveAttribute('accept', '.txt,.md,.markdown')
  await actionButton('上传资料').click()
  await expect.element(dialog.getByText('请选择支持的文件格式。')).toBeVisible()
  expect(writes).toBe(1)
  await label('原件').upload(new File(['内容'], '资料.txt'))
  await actionButton('上传资料').click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(
    calls.filter(({ action }) => action === 'upload').map(({ input }) => input.format),
  ).toEqual(['csv', 'txt'])
})

test('更换原件保留手填标题，上传中停止会取消请求，不发送后续分片与封口', async () => {
  let aborted = false
  const { calls } = mount(['context:write'], ({ action }, signal) => {
    if (action === 'catalog') {
      return catalog
    }
    expect(signal).toBeInstanceOf(AbortSignal)
    return new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener('abort', () => {
        aborted = true
        reject(new DOMException('停止', 'AbortError'))
      })
    })
  })
  await rowAction('上传资料')
  await expect.element(label('原件')).toBeEnabled()
  expect(label('文档 ID').query()).toBeNull()
  await label('原件').upload(new File(['正文'], '旧版.txt'))
  await label('文档标题').fill('有效版本')
  await label('原件').upload(new File([new Uint8Array(contextDirectBytes + 1)], '新文件.txt'))
  await expect.element(label('文档标题')).toHaveValue('有效版本')
  await actionButton('上传资料').click()
  await expect.poll(() => calls.map((call) => call.action)).toEqual(['catalog', 'stageFile'])
  await expect.element(label('原件')).toBeDisabled()
  dropFiles(new File(['变更'], '上传中禁止重选.md'))
  await expect.element(dialog.getByText('新文件.txt')).toBeVisible()
  await actionButton('停止上传').click()
  await expect.element(label('原件')).toBeEnabled()
  expect(aborted).toBe(true)
  expect(calls).toHaveLength(2)
})

test('恢复历史版本需明确确认，重试保留最新构建条件与同一请求键', async () => {
  let attempts = 0
  const { calls } = mount(['context:write'], ({ action }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'versions') {
      return history
    }
    if (++attempts === 1) {
      throw new TypeError('中断')
    }
    return receipt
  })
  await rowAction('管理版本与可见范围')
  await drawerButton('恢复此版本').click()
  const confirmation = page.getByRole('alertdialog')
  await expect.element(confirmation.getByText('确认构建修订 7')).toBeVisible()
  expect(calls).toHaveLength(2)
  await confirmation.getByRole('button', { name: '确认' }).click()
  await confirmation.getByRole('button', { name: '确认' }).click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(calls[2]).toEqual({
    action: 'rebuild',
    input: { documentId, buildId, expectedBuildId: latest, requestKey: expect.any(String) },
  })
  expect(calls[2]).toEqual(calls[3])
})

test('版本过期、停用或撤销后仍可检查构建，不再显示当前发布或重建与恢复入口', async () => {
  await page.viewport(350, 640)
  const version = { ...history.rows[0]!, latest: true }
  const snapshots = [
    { ...version, active: true },
    { ...version, eligible: false, validTo: '2026-02-01T00:00:00Z' },
    { ...version, eligible: false, latest: false },
    { ...version, eligible: false, revoked: true },
  ]
  const { calls } = mount(['context:write'], ({ action }) => {
    if (action === 'catalog') {
      return catalog
    }
    return { ...history, latestBuildId: buildId, rows: [snapshots.shift()] }
  })
  await rowAction('管理版本与可见范围')
  await expect.element(drawer.getByText('当前发布版本')).toBeVisible()
  await expect.element(drawerButton('重新构建')).toBeVisible()
  async function refresh(status: RegExp) {
    await drawerButton('刷新列表').click()
    await expect.element(drawer.getByText(status)).toBeVisible()
    expect(drawer.getByText('当前发布版本').query()).toBeNull()
    expect(drawerButton('重新构建').query()).toBeNull()
    expect(drawerButton('恢复此版本').query()).toBeNull()
    await expect.element(drawerButton('检查构建')).toBeVisible()
    fits(drawer)
  }
  await refresh(/失效时间/)
  await refresh(/当前不可重建/)
  await refresh(/此修订已撤销/)
  expect(drawerButton('撤销修订').query()).toBeNull()
  expect(calls.map(({ action }) => action)).toEqual([
    'catalog',
    'versions',
    'versions',
    'versions',
    'versions',
  ])
})

test('打开历史后并发换版，刷新再翻页仅按该页最新构建恢复', async () => {
  const replacement = crypto.randomUUID()
  const newer = crypto.randomUUID()
  const next = '9007199254740994'
  let reads = 0
  const { calls } = mount(['context:write'], ({ action, input }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'rebuild') {
      return receipt
    }
    reads++
    if (input.before) {
      return { ...history, latestBuildId: newer }
    }
    const latestBuildId = reads === 1 ? latest : replacement
    return {
      ...history,
      latestBuildId,
      rows: [{ ...history.rows[0], buildId: latestBuildId, latest: true, publishSeq: next }],
      next,
    }
  })
  await rowAction('管理版本与可见范围')
  await drawer.getByText('技术信息').click()
  await expect.element(drawer.getByText('构建 ID ' + latest)).toBeVisible()
  await drawerButton('刷新列表').click()
  await drawer.getByText('技术信息').click()
  await expect.element(drawer.getByText('构建 ID ' + replacement)).toBeVisible()
  await drawerButton('下一页').click()
  await drawer.getByText('技术信息').click()
  await expect.element(drawer.getByText('构建 ID ' + buildId)).toBeVisible()
  await drawerButton('恢复此版本').click()
  await page.getByRole('alertdialog').getByRole('button', { name: '确认' }).click()
  await expect.element(page.getByText('发布序号 ' + receipt.publishSeq)).toBeVisible()
  expect(calls[3]?.input).toEqual({ documentId, before: next, limit: 10 })
  expect(calls.findLast((call) => call.action === 'rebuild')).toEqual({
    action: 'rebuild',
    input: { documentId, buildId, expectedBuildId: newer, requestKey: expect.any(String) },
  })
})

test('版本页缺少最新构建条件时不沿用目录的旧值', async () => {
  mount(['context:write'], ({ action }) =>
    action === 'catalog' ? catalog : { ...history, latestBuildId: null },
  )
  await rowAction('管理版本与可见范围')
  await expect.element(drawerButton('检查构建')).toBeVisible()
  expect(drawerButton('恢复此版本').query()).toBeNull()
})

test('受众调整绑定服务端范围版本，失败清除旧受众和历史，复读未授权时隐藏控件', async () => {
  const id = crypto.randomUUID()
  let reads = 0
  const { calls } = mount(['context:write', 'context:share'], ({ action }) => {
    if (action === 'catalog') {
      return catalog
    }
    if (action === 'versions') {
      return ++reads === 1 ? history : { ...history, audiences: undefined }
    }
    return Response.json(
      { json: { defined: true, code: 'FORBIDDEN', message: '无权访问' } },
      { status: 403 },
    )
  })
  await rowAction('管理版本与可见范围')
  await drawerButton('调整受众 · 文档受众').click()
  await drawerButton('指定角色').click()
  await drawer.getByLabelText('目标 ID').fill(id + '\n' + id)
  await drawerButton('确认调整受众').click()
  await expect.element(drawer.getByText(/请检查目标类型/)).toBeVisible()
  expect(calls).toHaveLength(2)
  await drawer.getByLabelText('目标 ID').fill(id)
  await drawerButton('确认调整受众').click()
  await expect.element(drawer.getByText(/受众调整未确认/)).toBeVisible()
  expect(calls[2]).toEqual({
    action: 'setAudience',
    input: {
      documentId,
      expected,
      level: 'document',
      audience: { mode: 'roles', ids: [id] },
    },
  })
  expect(drawer.getByText(/发布序号/).query()).toBeNull()
  await drawerButton('重试').click()
  await expect.element(drawer.getByText(/发布序号/)).toBeVisible()
  expect(drawer.getByText('可见范围', { exact: true }).query()).toBeNull()
})

test('多个原件锚点各自展示页框、置信度、人工复核和表格区域，不显示不透明引用值', async () => {
  await page.viewport(340, 640)
  const citation: ContextEntry['citations'][number] = {
    revision: revisionId,
    ref: 'opaque-reference',
    precision: 'exact',
    location: '规则',
    anchor: {
      kind: 'span',
      headingPath: [],
      startLine: 1,
      endLine: 1,
      startOffset: 0,
      endOffset: 6,
    },
  }
  const entry: ContextEntry = {
    id: 'doc',
    basis: { kind: 'document' },
    text: '规则',
    citations: [
      {
        ...citation,
        source: {
          format: 'pdf',
          reviewRequired: true,
          regions: [
            {
              kind: 'page',
              page: 3,
              box: [0.1, 0.3, 0.6, 0.9],
              method: 'ocr',
              confidence: 0.964,
              firstLine: 1,
              lastLine: 1,
            },
          ],
        },
      },
      {
        ...citation,
        anchor: { ...citation.anchor, startLine: 2, endLine: 2, startOffset: 7, endOffset: 12 },
        source: {
          format: 'xlsx',
          reviewRequired: false,
          regions: [
            {
              kind: 'cells',
              firstLine: 2,
              lastLine: 2,
              sheet: '预算',
              startRow: 4,
              endRow: 5,
              startColumn: 1,
              endColumn: 3,
            },
          ],
        },
      },
    ],
  }
  const { calls } = mount(['context:read'], () => undefined, <SourceLocation entry={entry} />)
  await expect.element(page.getByText(/需要核对原件/)).toBeVisible()
  await expect
    .element(page.getByText(/第 3 页 · OCR 识别 · 识别置信度 96.4% · 左 10%/))
    .toBeVisible()
  await expect.element(page.getByText(/预算 · 第 4 至 5 行 · 第 1 至 3 列/)).toBeVisible()
  expect(document.body.textContent).not.toContain(citation.ref)
  expect(calls).toEqual([])
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
})

test('集合搜索连续输入只请求最终关键词，去掉首尾空格', async () => {
  const { calls } = mount(['context:write'], () => catalog)
  await libraryButton('导入资料').click()
  await actionButton('所属集合').click()
  const picker = page.getByRole('dialog', { name: '选择集合' })
  const choice = picker.getByRole('button', { name: '说明材料', exact: true })
  await expect.element(choice).toBeVisible()
  const before = calls.length
  const input = picker.getByRole('searchbox')
  await input.fill('说')
  await input.fill('  说明  ')
  await expect.element(choice).toBeVisible()
  expect(calls.slice(before).map(({ input }) => input.keyword)).toEqual(['说明'])
})
