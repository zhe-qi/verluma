import { resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { describe, expect, it as test } from 'vitest'

import {
  contextBindingSql,
  contextLockdownSql,
  contextPushOptions,
  contextRoleSql,
} from './policy.ts'

const roles = { app: 'app_user', reader: 'read_context', worker: 'build_context' }

test('只在已安装模块的个人库 push 排除采纳表', () => {
  expect(contextPushOptions(true, true)).toEqual({ tablesFilter: '!context_adoptions' })
  expect(contextPushOptions(true, false)).toEqual({})
  expect(contextPushOptions(false, true)).toEqual({})
})

test('绑定须显式提供上次映射，拒绝未知能力、broker 和共用账号', () => {
  expect(contextBindingSql({ next: roles, previous: null })).toBe(contextRoleSql(roles, null))
  expect(() => contextBindingSql({ next: roles })).toThrow(/previous/)
  expect(() => contextBindingSql({ next: roles, previous: { reader: 'old' } })).toThrow(/app/)
  for (const extra of [{ broker: 'service' }, { worker: 1 }, { raeder: 'reader' }]) {
    expect(() => contextBindingSql({ next: { ...roles, ...extra }, previous: null })).toThrow(
      /映射/,
    )
  }
  expect(() => contextRoleSql({ ...roles, source: roles.app }, null)).toThrow(/独立/)
  expect(() => contextRoleSql(roles, { app: roles.app, worker: ' ' })).toThrow(/独立/)
  const legacy = { ...roles, reader: 'ce-reader' }
  expect(() => contextBindingSql({ next: legacy, previous: null })).toThrow(/角色名/)
  expect(contextBindingSql({ next: roles, previous: legacy })).toContain('ce-reader')
})

describe('上下文引擎正式迁移与角色绑定', () => {
  const it = test.extend('pg', async ({ onTestFinished }) => {
    const pg = new PGlite({ extensions: { btree_gist, pg_trgm } })
    onTestFinished(() => pg.close())
    // 与 Compose 一样，先给普通应用新表默认授权，再由迁移收回模块权限。
    await pg.exec(`
      CREATE ROLE app_user;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
    `)
    await migrate(drizzle({ client: pg }), {
      migrationsFolder: resolve(import.meta.dirname, '../../migrations'),
    })
    return pg
  })

  it('拒绝普通应用的表、函数与类型权限，保留业务表权限及采纳排斥约束', async ({ pg }) => {
    const access = async () =>
      (
        await pg.query(`
        SELECT relname FROM pg_class
        WHERE relnamespace='public'::regnamespace AND starts_with(relname,'context_') AND relkind IN ('r','v')
          AND (has_any_column_privilege('app_user',oid,'SELECT,INSERT,UPDATE,REFERENCES')
            OR has_table_privilege('app_user',oid,'DELETE,TRUNCATE,TRIGGER,MAINTAIN'))
        UNION ALL
        SELECT proname FROM pg_proc
        WHERE pronamespace='public'::regnamespace AND starts_with(proname,'context_')
          AND has_function_privilege('app_user',oid,'EXECUTE')
        UNION ALL
        SELECT typname FROM pg_type WHERE oid='context_span'::regtype AND has_type_privilege('app_user',oid,'USAGE')
      `)
      ).rows
    expect(await access()).toEqual([])
    const result = await pg.query(`
      SELECT has_table_privilege('app_user','dict_types','SELECT,INSERT') AS business,
        EXISTS(SELECT FROM pg_constraint WHERE conrelid='context_adoptions'::regclass AND contype='x') AS exclusion
    `)
    expect(result.rows).toEqual([{ business: true, exclusion: true }])
    // 在隔离库模拟新对象事务，独立检查生成授权清单能覆盖列、重载函数和复合类型。
    await pg.exec(`
      GRANT SELECT (name) ON context_workspaces TO app_user;
      GRANT EXECUTE ON FUNCTION context_span_text(text,context_span) TO PUBLIC;
      GRANT USAGE ON TYPE context_span TO app_user;
    `)
    expect(await access()).toHaveLength(3)
    await pg.exec(contextLockdownSql)
    expect(await access()).toEqual([])
  })

  it('仅授权指定列，重绑撤回旧账号权限，保留外部授权，失败时整条回滚', async ({ pg }) => {
    await pg.exec(`
      CREATE ROLE read_context;
      CREATE ROLE build_context;
      CREATE ROLE read_next;
      CREATE ROLE broker NOINHERIT;
      CREATE ROLE manual_grantee;
      GRANT app_user,read_context,build_context TO broker WITH INHERIT FALSE, SET TRUE;
      GRANT SELECT (actor_id) ON context_builds TO manual_grantee;
    `)
    await pg.exec(contextRoleSql(roles, null))
    await pg.exec(`
      SET ROLE read_context;
      SELECT id,is_default FROM context_workspaces;
      RESET ROLE;
      SET ROLE build_context;
      SELECT workspace_id,id,document_id,revision_id,publish_seq,actor_id,parser_version,splitter_version,config_sha256 FROM context_builds;
      SELECT workspace_id,document_id,desired_build_id,active_build_id FROM context_publications;
      RESET ROLE;
    `)
    const access = async () =>
      (
        await pg.query(`
        SELECT has_column_privilege('read_context','context_workspaces','id','SELECT') AS previous,
          has_column_privilege('read_next','context_workspaces','id','SELECT') AS next,
          has_column_privilege('manual_grantee','context_builds','actor_id','SELECT') AS manual,
          has_column_privilege('broker','context_workspaces','id','SELECT') AS inherited,
          has_column_privilege('read_context','context_workspaces','name','SELECT') AS name,
          has_column_privilege('build_context','context_builds','request_key','SELECT') AS request,
          has_column_privilege('build_context','context_publications','active_seq','SELECT') AS active
      `)
      ).rows
    const initial = {
      previous: true,
      next: false,
      manual: true,
      inherited: false,
      name: false,
      request: false,
      active: false,
    }
    expect(await access()).toEqual([initial])
    const next = { ...roles, reader: 'read_next' }
    await pg.exec('GRANT manual_grantee TO read_next')
    await expect(pg.exec(contextRoleSql(next, roles))).rejects.toThrow(/外部授权/)
    expect(await access()).toEqual([initial])
    await pg.exec('REVOKE manual_grantee FROM read_next')
    await pg.exec(contextBindingSql({ next, previous: roles }))
    expect(await access()).toEqual([{ ...initial, previous: false, next: true }])
    await pg.exec('GRANT read_next TO build_context WITH INHERIT FALSE, SET TRUE')
    await expect(pg.exec(contextRoleSql(next, next))).rejects.toThrow(/未隔离/)
    await pg.exec('REVOKE read_next FROM build_context')
    await pg.exec(contextRoleSql({ app: roles.app }, next))
    expect(await access()).toEqual([{ ...initial, previous: false }])
  })
})
