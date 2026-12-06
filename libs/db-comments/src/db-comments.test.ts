import { PGlite } from '@electric-sql/pglite'
import { pgEnum, pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { runCommentsCommand } from './cli.ts'
import { collectComments, columnKey, parseCommentKey } from './collect.ts'
import {
  describeEnum,
  describeTable,
  extractSchemaComment,
  extractSchemaComments,
} from './define.ts'
import { diffComments } from './diff.ts'
import { introspectPgComments } from './introspect.ts'
import { quoteLiteral, renderCommentSql } from './sql.ts'

describe('@verluma/db-comments（PGlite 闭环幂等测试）', () => {
  const demoStatusEnum = pgEnum('demo_status', ['active', 'disabled'])
  const demoItems = pgTable('demo_items', {
    id: uuid('id').primaryKey(),
    itemCode: text('item_code').notNull(),
    status: demoStatusEnum('status').notNull(),
    note: text('note'),
  })

  it('完整闭环：diff -> apply -> check(0差异) -> 重复apply幂等 -> 变更注释增量更新 -> emit SQL', async () => {
    const pg = new PGlite()
    try {
      await pg.exec(`
        CREATE TYPE "public"."demo_status" AS ENUM ('active', 'disabled');
        CREATE TABLE "public"."demo_items" (
          "id" uuid PRIMARY KEY,
          "item_code" text NOT NULL,
          "status" "public"."demo_status" NOT NULL,
          "note" text
        );
      `)

      const initialDescriptors = [
        describeEnum(demoStatusEnum, '演示状态枚举'),
        describeTable(demoItems, {
          table: "演示条目表（含单引号 ' 转义验证）",
          columns: {
            id: '主键 UUIDv7',
            itemCode: '条目业务编码',
            status: '启停状态',
            note: '备注说明',
          },
        }),
      ]

      // 1. 初始 check 应检出 6 条缺失注释并返非零退出码
      const checkBeforeLogs: string[] = []
      const checkBefore = await runCommentsCommand({
        command: 'check',
        descriptors: initialDescriptors,
        executor: pg,
        write: (line) => checkBeforeLogs.push(line),
      })
      expect(checkBefore.exitCode).toBe(1)
      expect(checkBefore.changeCount).toBe(6)
      expect(checkBeforeLogs.join('\n')).toContain('检测到 6 项数据库注释差异')

      // 2. emit 输出合法 COMMENT ON SQL
      const emitted = await runCommentsCommand({
        command: 'emit',
        descriptors: initialDescriptors,
        executor: pg,
        write: () => undefined,
      })
      expect(emitted.exitCode).toBe(0)
      expect(emitted.sql).toContain('COMMENT ON TYPE "public"."demo_status" IS \'演示状态枚举\';')
      expect(emitted.sql).toContain(
        'COMMENT ON COLUMN "public"."demo_items"."item_code" IS \'条目业务编码\';',
      )
      expect(emitted.sql).toContain("演示条目表（含单引号 '' 转义验证）")

      // 3. apply 同步后 check 必须为 0 差异
      const appliedFirst = await runCommentsCommand({
        command: 'apply',
        descriptors: initialDescriptors,
        executor: pg,
        write: () => undefined,
      })
      expect(appliedFirst.exitCode).toBe(0)
      expect(appliedFirst.changeCount).toBe(6)

      const checkAfter = await runCommentsCommand({
        command: 'check',
        descriptors: initialDescriptors,
        executor: pg,
        write: () => undefined,
      })
      expect(checkAfter.exitCode).toBe(0)
      expect(checkAfter.changeCount).toBe(0)

      // 4. 重复执行 apply 必须严格幂等（执行 0 条 SQL）
      const appliedSecond = await runCommentsCommand({
        command: 'apply',
        descriptors: initialDescriptors,
        executor: pg,
        write: () => undefined,
      })
      expect(appliedSecond.exitCode).toBe(0)
      expect(appliedSecond.changeCount).toBe(0)

      // 5. 修改单列注释并移除一列声明（开启 prune），仅产生 2 条增量变更
      const updatedDescriptors = [
        describeEnum(demoStatusEnum, '演示状态枚举'),
        describeTable(demoItems, {
          table: "演示条目表（含单引号 ' 转义验证）",
          columns: {
            id: '主键 UUIDv7',
            itemCode: '条目唯一编码（已更新）',
            status: '启停状态',
          },
        }),
      ]

      const desired = collectComments(updatedDescriptors)
      const actual = await introspectPgComments(pg, desired.schemas)
      const incremental = diffComments(desired, actual, { prune: true })
      expect(incremental).toHaveLength(2)
      expect(renderCommentSql(incremental)).toContain(
        'COMMENT ON COLUMN "public"."demo_items"."item_code" IS \'条目唯一编码（已更新）\';',
      )
      expect(renderCommentSql(incremental)).toContain(
        'COMMENT ON COLUMN "public"."demo_items"."note" IS NULL;',
      )

      const appliedIncremental = await runCommentsCommand({
        command: 'apply',
        descriptors: updatedDescriptors,
        executor: pg,
        prune: true,
        write: () => undefined,
      })
      expect(appliedIncremental.changeCount).toBe(2)

      const finalCheck = await runCommentsCommand({
        command: 'check',
        descriptors: updatedDescriptors,
        executor: pg,
        prune: true,
        write: () => undefined,
      })
      expect(finalCheck.exitCode).toBe(0)
      expect(finalCheck.changeCount).toBe(0)
    } finally {
      await pg.close()
    }
  })

  it('注释对象键为可逆 JSON 元组，含点号标识符不会碰撞', () => {
    const legacy = columnKey('public', 'report', 'status.old')
    const current = columnKey('public', 'report', 'status')
    expect(legacy).not.toBe(current)
    expect(parseCommentKey(legacy)).toEqual(['public', 'report', 'status.old'])
    // 旧式 `${schema}.${table}.${column}` 拼接键无法解码，严禁再参与切分
    expect(parseCommentKey('public.report.status')).toBeUndefined()
  })

  it('prune 清理含点号的列时不得下探到外层列（"status.old" 不得删 "status"）', async () => {
    const reportTable = pgTable('report', {
      status: text('status'),
      legacyStatus: text('status.old'),
    })
    const pg = new PGlite()
    try {
      await pg.exec(`
        CREATE TABLE "public"."report" (
          "status" text,
          "status.old" text
        );
        COMMENT ON COLUMN "public"."report"."status" IS '当前状态';
        COMMENT ON COLUMN "public"."report"."status.old" IS '历史状态';
      `)

      const desired = collectComments([
        describeTable(reportTable, { columns: { status: '当前状态' } }),
      ])
      const actual = await introspectPgComments(pg, desired.schemas)
      const changes = diffComments(desired, actual, { prune: true })

      expect(changes).toHaveLength(1)
      expect(changes[0]).toMatchObject({
        kind: 'column',
        action: 'remove',
        objectName: 'report',
        columnName: 'status.old',
      })
      // 必须精确指向 "status.old"，绝不能误删受管列 "status" 的注释
      expect(renderCommentSql(changes)).toBe(
        'COMMENT ON COLUMN "public"."report"."status.old" IS NULL;\n',
      )
    } finally {
      await pg.close()
    }
  })

  it('含反斜杠和单引号的注释与 PostgreSQL 原生字面量编码一致', async () => {
    const pg = new PGlite()
    try {
      const comment = "O'Brien 的目录 C:\\new\\test\\"
      const result = await pg.query<{ literal: string }>(
        'SELECT quote_literal($1::text) AS literal',
        [comment],
      )
      expect(quoteLiteral(comment)).toBe(result.rows[0]?.literal)
    } finally {
      await pg.close()
    }
  })

  it('受管表、列或枚举缺失时 diff 报错且 check 返回非零', async () => {
    const pg = new PGlite()
    const item = describeTable(demoItems, { columns: { itemCode: '条目编码' } })
    const status = describeEnum(demoStatusEnum, '演示状态')
    try {
      async function assertMissing(descriptor: typeof item | typeof status, target: string) {
        const options = { descriptors: [descriptor], executor: pg, write: () => undefined }
        await expect(runCommentsCommand({ ...options, command: 'diff' })).rejects.toThrow(target)
        const logs: string[] = []
        expect(
          (
            await runCommentsCommand({
              ...options,
              command: 'check',
              write: (line) => logs.push(line),
            })
          ).exitCode,
        ).toBe(1)
        expect(logs.join('')).toContain(target)
      }
      await assertMissing(item, '受管表：public.demo_items')
      await assertMissing(status, '受管枚举：public.demo_status')
      await pg.exec('CREATE TABLE demo_items (id uuid)')
      await assertMissing(item, '受管列：public.demo_items.item_code')
    } finally {
      await pg.close()
    }
  })

  it('extractSchemaComment 从 .meta({ description }) 提取非空中文注释', () => {
    expect(extractSchemaComment({ meta: () => ({ description: '通用启停状态枚举' }) })).toBe(
      '通用启停状态枚举',
    )
  })

  it('extractSchemaComment 在描述缺失或空白时 fail-fast 抛出中文错误', () => {
    expect(() => extractSchemaComment({ meta: () => ({}) })).toThrow(/提取非空中文注释/)
    expect(() => extractSchemaComment({ meta: () => ({ description: '   ' }) })).toThrow(
      /提取非空中文注释/,
    )
    expect(() => extractSchemaComment({})).toThrow(/提取非空中文注释/)
  })

  it('extractSchemaComments 支持提取字段描述并按 omit 剔除派生字段', () => {
    const mockSchema = {
      shape: {
        id: { meta: () => ({ description: '主键 UUIDv7' }) },
        itemCode: { meta: () => ({ description: '条目业务编码' }) },
        derivedField: { meta: () => ({ description: '仅契约存在的派生字段' }) },
        emptyDesc: { meta: () => ({ description: '' }) },
        noMeta: {},
      },
    }

    expect(extractSchemaComments(mockSchema, { omit: ['derivedField'] })).toEqual({
      id: '主键 UUIDv7',
      itemCode: '条目业务编码',
    })
  })
})
