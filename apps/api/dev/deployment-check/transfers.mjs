import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

// module:approvals
const { approveExport } = await import('./approved-export.mjs')
// endmodule
export async function checkTransfers(a, { rpc, report, upload, download }, departmentCode) {
  async function workbook(page, signed) {
    const encoded = await page.evaluate(async (url) => {
      const response = await fetch(url)
      if (!response.ok) {
        throw new Error('工作簿下载失败 ' + response.status)
      }
      return new Uint8Array(await response.arrayBuffer()).toBase64()
    }, signed.downloadUrl)
    const parts = unzipSync(Buffer.from(encoded, 'base64'))
    assert.ok(parts['xl/workbook.xml'])
    return parts
  }
  async function waitForStage(page, domain, id, stage) {
    const deadline = performance.now() + 120000
    async function wait() {
      const detail = await rpc(page, domain + '/getById', { id })
      if (detail.stage === stage) {
        return detail
      }
      assert.ok(
        ['pending', 'running'].includes(detail.status) && performance.now() < deadline,
        domain + ' ' + detail.stage + ' ' + detail.status + ' ' + (detail.errorCode ?? ''),
      )
      await delay(500)
      return wait()
    }
    return wait()
  }
  async function completedJob(page, domain, id, status = 'succeeded') {
    const detail = await waitForStage(page, domain, id, 'done')
    assert.equal(detail.status, status)
    await page.waitForFunction(
      ({ domain, id }) =>
        window.testEvents.some(
          ([name, data]) => name === domain.slice(0, -1) + '.completed' && data.includes(id),
        ),
      { domain, id },
      { timeout: 15000 },
    )
    report(domain, '任务成功且收到 SSE')
    return detail
  }
  const pending = await rpc(a, 'exports/create', { jobType: 'dicts', format: 'csv' }, 202)
  const exported = await completedJob(a, 'exports', pending.id)
  const csv = await download(a, await rpc(a, 'exports/presignDownload', { id: exported.id }))
  assert.ok(csv.length)
  const newUser = () => [
    'trial' + randomUUID().slice(0, 8),
    '验收测试',
    '',
    randomUUID() + 'aA1!',
    departmentCode ?? '',
    '',
    'disabled',
  ]
  const preview = async (format, body, mimeType) => {
    const filename = 'users.' + format
    const signed = await upload(
      a,
      'imports/presignUpload',
      { jobType: 'users', filename, mimeType },
      body,
    )
    const accepted = await rpc(
      a,
      'imports/preflight',
      {
        jobType: 'users',
        originalFilename: filename,
        sourceObjectKey: signed.objectKey,
      },
      202,
    )
    assert.equal(accepted.stage, 'preflight')
    const valid = await waitForStage(a, 'imports', accepted.id, 'confirmation')
    assert.equal(valid.validatedRows, 1)
    assert.ok(valid.validationId)
    return valid
  }
  async function confirm(valid, status) {
    const { id } = await rpc(
      a,
      'imports/confirm',
      {
        id: valid.id,
        validationId: valid.validationId,
        confirmedRows: valid.validatedRows,
      },
      202,
    )
    assert.equal(id, valid.id)
    const result = await completedJob(a, 'imports', id, status)
    assert.equal(result.successRows, 1)
    assert.equal(result.checkpoint, valid.totalRows)
    return result
  }

  const template = await rpc(a, 'imports/downloadTemplate', { jobType: 'users', format: 'csv' })
  const header = Buffer.from(template.contentBase64, 'base64').toString().split(/\r?\n/)[0]
  const rejected = newUser()
  rejected[2] = 'invalid-email'
  const csvPreview = await preview(
    'csv',
    [header, newUser().join(','), rejected.join(','), ''].join('\r\n'),
    'text/csv',
  )
  const issues = await rpc(a, 'imports/issues', { id: csvPreview.id, page: 1, pageSize: 10 })
  assert.deepEqual(
    issues.items.map((row) => [row.rowNumber, row.field]),
    [[3, 'email']],
  )
  const imported = await confirm(csvPreview, 'partial_failed')
  assert.equal(imported.reportStatus, 'succeeded')
  const files = await workbook(
    a,
    await rpc(a, 'imports/presignErrorReportDownload', { id: imported.id }),
  )
  assert.ok(files['xl/worksheets/sheet2.xml'])
  const reportText = Object.entries(files)
    .filter(([name]) => name.endsWith('.xml'))
    .map(([, bytes]) => strFromU8(bytes))
    .join('')
  assert.ok(reportText.includes(rejected[0]) && !reportText.includes(rejected[3]))

  // 只修改本次下载的空白模板，在第一张表补一行合成数据。
  const xlsx = await rpc(a, 'imports/downloadTemplate', { jobType: 'users', format: 'xlsx' })
  const parts = unzipSync(Buffer.from(xlsx.contentBase64, 'base64'))
  const sheet = 'xl/worksheets/sheet1.xml'
  const row = newUser()
    .map((value, index) => {
      const escaped = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      return (
        '<c r="' +
        String.fromCharCode(65 + index) +
        '2" t="inlineStr"><is><t>' +
        escaped +
        '</t></is></c>'
      )
    })
    .join('')
  const xml = strFromU8(parts[sheet])
  assert.ok(xml.includes('</sheetData>'))
  parts[sheet] = strToU8(xml.replace('</sheetData>', '<row r="2">' + row + '</row></sheetData>'))
  const ready = await preview('xlsx', zipSync(parts), xlsx.mimeType)
  await confirm(ready, 'succeeded')
  const cancel = await preview('csv', [header, newUser().join(',')].join('\r\n'), 'text/csv')
  const cancelled = await rpc(a, 'imports/cancel', { id: cancel.id })
  assert.equal(cancelled.stage, 'cancelled')
  assert.equal(cancelled.successRows, 0)
  report('CSV 和 XLSX 预检、确认、失败报告和取消通过')
  // module:approvals
  await approveExport(a, { rpc, report, waitForStage, completedJob, workbook })
  // endmodule
}
