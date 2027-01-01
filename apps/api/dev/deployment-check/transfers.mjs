import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

// module:approvals
const { approveExport } = await import('./approved-export.mjs')
// endmodule
export async function checkTransfers(a, { rpc, report, upload, download }, departmentCode) {
  const formats = []
  // module:csv
  formats.push('csv')
  // endmodule
  // module:excelize
  formats.push('xlsx')
  // endmodule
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
  async function checkExport(page, id, format) {
    const signed = await rpc(page, 'exports/presignDownload', { id })
    if (format === 'csv') {
      assert.ok((await download(page, signed)).length)
    } else {
      const files = await workbook(page, signed)
      assert.ok(files['xl/worksheets/sheet1.xml'])
    }
  }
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

  async function checkFormat(format) {
    const pending = await rpc(a, 'exports/create', { jobType: 'dicts', format }, 202)
    const exported = await completedJob(a, 'exports', pending.id)
    await checkExport(a, exported.id, format)
    const template = await rpc(a, 'imports/downloadTemplate', { jobType: 'users', format })
    const bytes = Buffer.from(template.contentBase64, 'base64')
    function body(rows) {
      if (format === 'csv') {
        const header = bytes.toString().split(/\r?\n/)[0]
        return [header, ...rows.map((row) => row.join(',')), ''].join('\r\n')
      }
      const parts = unzipSync(bytes)
      const sheet = 'xl/worksheets/sheet1.xml'
      const xml = strFromU8(parts[sheet])
      assert.ok(xml.includes('</sheetData>'))
      const data = rows.map((row, index) => {
        const n = index + 2
        const cells = row.map((value, column) => {
          const escaped = value
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
          return `<c r="${String.fromCharCode(65 + column)}${n}" t="inlineStr"><is><t>${escaped}</t></is></c>`
        })
        return `<row r="${n}">${cells.join('')}</row>`
      })
      parts[sheet] = strToU8(xml.replace('</sheetData>', data.join('') + '</sheetData>'))
      return zipSync(parts)
    }
    const mime = format === 'csv' ? 'text/csv' : template.mimeType
    const rejected = newUser()
    rejected[2] = 'invalid-email'
    const valid = await preview(format, body([newUser(), rejected]), mime)
    const issues = await rpc(a, 'imports/issues', { id: valid.id, page: 1, pageSize: 10 })
    assert.deepEqual(
      issues.items.map((row) => [row.rowNumber, row.field]),
      [[3, 'email']],
    )
    const imported = await confirm(valid, 'partial_failed')
    assert.equal(imported.reportStatus, 'succeeded')
    const signed = await rpc(a, 'imports/presignErrorReportDownload', { id: imported.id })
    let reportText
    if (signed.filename.endsWith('.csv')) {
      assert.equal(formats.includes('csv'), true)
      reportText = await download(a, signed)
      assert.ok(
        reportText.includes('原始行号') &&
          reportText.includes('邮箱') &&
          !reportText.includes(rejected[0]),
      )
    } else {
      assert.equal(formats.includes('xlsx'), true)
      const files = await workbook(a, signed)
      assert.ok(files['xl/worksheets/sheet2.xml'])
      reportText = Object.entries(files)
        .filter(([name]) => name.endsWith('.xml'))
        .map(([, bytes]) => strFromU8(bytes))
        .join('')
      assert.ok(reportText.includes(rejected[0]))
    }
    assert.ok(!reportText.includes(rejected[3]))
    await confirm(await preview(format, body([newUser()]), mime), 'succeeded')
    const cancel = await preview(format, body([newUser()]), mime)
    const cancelled = await rpc(a, 'imports/cancel', { id: cancel.id })
    assert.equal(cancelled.stage, 'cancelled')
    assert.equal(cancelled.successRows, 0)
    report(format, '导出、预检、确认、失败报告和取消通过')
  }
  assert.ok(formats.length, '未选择表格组件')
  // 同一浏览器会话中按顺序核对两套任务和 SSE 事件。
  // module:csv
  await checkFormat('csv')
  // endmodule
  // module:excelize
  await checkFormat('xlsx')
  // endmodule
  // module:approvals
  await approveExport(a, {
    rpc,
    report,
    waitForStage,
    completedJob,
    checkExport,
    format: formats.at(-1),
  })
  // endmodule
}
