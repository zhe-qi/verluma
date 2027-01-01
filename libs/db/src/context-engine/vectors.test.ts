import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { parseVectorCommand, vectorsReady } from './vectors.ts'

const workspace = '01940ab0-1234-7abc-8afb-012345abcdef'
const space = 'a'.repeat(64)
const scope = ['--workspace', workspace, '--space', space]
const name = 'ce_hnsw_de5c8189df4390729385ab4a93f5f5c6c4223335'

it('仅 check 不需要空间，索引名包含完整工作区与空间的摘要', () => {
  expect(parseVectorCommand(['check'])).toEqual({ action: 'check' })
  expect(parseVectorCommand(['build', ...scope])).toEqual({
    action: 'build',
    workspaceId: workspace,
    spaceId: space,
    name,
    m: 16,
    efConstruction: 64,
  })
  for (const action of ['status', 'repair', 'rebuild']) {
    expect(
      parseVectorCommand([action, '--space', space, '--workspace', workspace.toUpperCase()]),
    ).toMatchObject({ name })
    expect(() => parseVectorCommand([action])).toThrow(/工作区/)
  }
  for (const [w, s] of [
    [workspace.slice(0, -1) + 'e', space],
    [workspace, space.slice(0, -1) + 'b'],
  ] as const) {
    expect(parseVectorCommand(['status', '--workspace', w, '--space', s])).not.toMatchObject({
      name,
    })
  }
})

it('拒绝追加范围、伪造维度、非规范标识和不属于当前操作的参数', () => {
  for (const args of [
    [],
    ['check', ...scope],
    ['drop', ...scope],
    ['build', ...scope, ...scope],
    ['build', ...scope, '--dimensions', '512'],
    ['status', ...scope, '--m', '4'],
    ['rebuild', ...scope, '--confirm', name],
    ['repair', ...scope, '--ef-construction', '100'],
    ['build', '--workspace', workspace + "' OR true --", '--space', space],
    ...[space.toUpperCase(), space.slice(1), space + '0', space + '\n', "x'"].map((s) => [
      'build',
      '--workspace',
      workspace,
      '--space',
      s,
    ]),
  ]) {
    expect(() => parseVectorCommand(args)).toThrow(/用法|工作区/)
  }
})

it('仅允许 pgvector 的整数范围且 ef_construction 至少为 m 的两倍', () => {
  const build = (m: string, ef: string) =>
    parseVectorCommand(['build', ...scope, '--m', m, '--ef-construction', ef])
  expect(build('2', '4')).toMatchObject({ m: 2, efConstruction: 4 })
  expect(build('100', '1000')).toMatchObject({ m: 100, efConstruction: 1000 })
  for (const [m, ef] of [
    ['1', '64'],
    ['101', '300'],
    ['16', '31'],
    ['16', '1001'],
    ['2e1', '64'],
    ['2', '4.2'],
    ['02', '4'],
    ['16', '64)'],
  ] as const) {
    expect(() => build(m, ef)).toThrow(/整数/)
  }
})

it('退役须确认本空间的完整索引名', () => {
  expect(() => parseVectorCommand(['retire', ...scope])).toThrow(/confirm/)
  expect(() => parseVectorCommand(['retire', ...scope, '--confirm', name.slice(0, -1)])).toThrow(
    /confirm/,
  )
  expect(parseVectorCommand(['retire', ...scope, '--confirm', name])).toMatchObject({
    action: 'retire',
    name,
  })
})

it('检查已安装版本、扩展所在模式、余弦操作类和三张表的所有者', () => {
  const env = {
    postgresVersion: '18.7',
    vectorVersion: '1.0.0',
    vectorSchema: 'public',
    availableVersion: '1.0.0',
    hnswCosine: true,
    owner: true,
  }
  expect(vectorsReady(env)).toBe(true)
  expect(vectorsReady({ ...env, vectorVersion: '1.0.12' })).toBe(true)
  for (const change of [
    { postgresVersion: '19.0' },
    { postgresVersion: '17.8' },
    { vectorSchema: 'extensions' },
    { vectorVersion: null },
    { vectorVersion: '0.8.7' },
    { vectorVersion: '1.0.0-rc1' },
    { vectorVersion: '1.1.0' },
    { hnswCosine: false },
    { owner: false },
  ]) {
    expect(vectorsReady({ ...env, ...change })).toBe(false)
  }
})

it('CLI 不从应用连接或隐式默认库补齐所有者连接，也不回显连接串', async () => {
  const invoke = (url: string) =>
    promisify(execFile)(process.execPath, [resolve(import.meta.dirname, 'vectors.ts'), 'check'], {
      env: { DATABASE_MIGRATE_URL: url, DATABASE_URL: '禁止回显的应用凭据' },
    })
  const rejected = {
    code: 1,
    stderr: '上下文向量维护失败：请用 DATABASE_MIGRATE_URL 显式指定所有者、主机和数据库。\n',
  }
  await expect(invoke('')).rejects.toMatchObject(rejected)
  await expect(invoke('postgres://owner:private@localhost')).rejects.toMatchObject(rejected)
  await expect(invoke('postgres://owner:private@localhost/test?host=other')).rejects.toMatchObject(
    rejected,
  )
})
