import { createHash, randomUUID } from 'node:crypto'
import process from 'node:process'

import postgres, { type ReservedSql } from 'postgres'

const usage = `用法：pnpm --filter @verluma/db db:context:vectors <操作> [参数]
  check
  status|repair|rebuild --workspace <UUID> --space <64 位小写十六进制>
  build --workspace <UUID> --space <空间标识> [--m 16] [--ef-construction 64]
  retire --workspace <UUID> --space <空间标识> --confirm <status 返回的完整索引名>`

class OperationError extends Error {}

interface Target {
  workspaceId: string
  spaceId: string
  name: string
}

type Command =
  | { action: 'check' }
  | (Target &
      (
        | { action: 'build'; m: number; efConstruction: number }
        | { action: 'status' | 'repair' | 'rebuild' | 'retire' }
      ))

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

function integer(option: string, raw: string, min: number, max: number) {
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new OperationError(`${option} 须为 ${min} 到 ${max} 的整数。`)
  }
  return Number(raw)
}

export function parseVectorCommand([action, ...args]: string[]): Command {
  if (action === 'check' && args.length === 0) {
    return { action }
  }
  if (
    action !== 'status' &&
    action !== 'build' &&
    action !== 'repair' &&
    action !== 'rebuild' &&
    action !== 'retire'
  ) {
    throw new OperationError(usage)
  }
  const options = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    const value = args[i + 1]
    if (
      !key ||
      !value ||
      options.has(key) ||
      !(
        key === '--workspace' ||
        key === '--space' ||
        (key === '--confirm' && action === 'retire') ||
        (action === 'build' && (key === '--m' || key === '--ef-construction'))
      )
    ) {
      throw new OperationError(usage)
    }
    options.set(key, value)
  }
  const workspaceId = options.get('--workspace')?.toLowerCase()
  const spaceId = options.get('--space')
  if (
    !workspaceId ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(workspaceId) ||
    !spaceId ||
    !/^[a-f0-9]{64}$/.test(spaceId)
  ) {
    throw new OperationError('须指定单个工作区 UUID 和 64 位小写十六进制空间标识。')
  }
  const name = 'ce_hnsw_' + digest(`${workspaceId}:${spaceId}`).slice(0, 40)
  const target = { workspaceId, spaceId, name }
  if (action === 'retire' && options.get('--confirm') !== name) {
    throw new OperationError('退役前请用 status 核对空间，并传入 --confirm 和完整索引名。')
  }
  if (action === 'build') {
    const m = integer('--m', options.get('--m') ?? '16', 2, 100)
    const efConstruction = integer(
      '--ef-construction',
      options.get('--ef-construction') ?? '64',
      2 * m,
      1000,
    )
    return { action, ...target, m, efConstruction }
  }
  return { action, ...target }
}

interface Environment {
  postgresVersion: string
  vectorVersion: string | null
  vectorSchema: string | null
  availableVersion: string | null
  hnswCosine: boolean
  owner: boolean
}

export function vectorsReady(env: Environment) {
  return (
    env.postgresVersion.startsWith('18.') &&
    /^1\.0\.\d+$/.test(env.vectorVersion ?? '') &&
    env.vectorSchema === 'public' &&
    env.hnswCosine &&
    env.owner
  )
}

async function inspectEnvironment(sql: ReservedSql) {
  // 无扩展时不能在 SQL 解析阶段引用 vector 类型、函数或运算符。
  const [env] = await sql<Environment[]>`
    SELECT current_setting('server_version') AS "postgresVersion",
      e.extversion AS "vectorVersion", n.nspname AS "vectorSchema",
      (SELECT default_version FROM pg_available_extensions WHERE name='vector') AS "availableVersion",
      EXISTS (
        SELECT FROM pg_opclass o JOIN pg_am a ON a.oid=o.opcmethod
        JOIN pg_depend d ON d.classid='pg_opclass'::regclass AND d.objid=o.oid
          AND d.refclassid='pg_extension'::regclass AND d.refobjid=e.oid AND d.deptype='e'
        JOIN pg_cast c ON c.castsource='real[]'::regtype AND c.casttarget=o.opcintype
        JOIN pg_operator op ON op.oprnamespace=e.extnamespace AND op.oprname='<=>'
          AND op.oprleft=o.opcintype AND op.oprright=o.opcintype
        WHERE o.opcnamespace=e.extnamespace AND o.opcname='vector_cosine_ops'
          AND o.opcintype=to_regtype('public.vector') AND a.amname='hnsw'
      ) AS "hnswCosine",
      (SELECT count(*)=3 FROM pg_class
        WHERE relnamespace='public'::regnamespace AND relkind='r'
          AND relname IN ('context_vector_spaces','context_vector_batches','context_embeddings')
          AND relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)) AS owner
    FROM (VALUES (1)) AS base(id)
    LEFT JOIN pg_extension e ON e.extname='vector'
    LEFT JOIN pg_namespace n ON n.oid=e.extnamespace`
  if (!env) {
    throw new OperationError('无法核对数据库环境。')
  }
  return { ...env, ready: vectorsReady(env) }
}

interface Space {
  provider: string
  model: string
  version: string
  dimensions: number
  normalization: string
}

async function readSpace(sql: ReservedSql, target: Target) {
  const [space] = await sql<Space[]>`
    SELECT provider, model, version, dimensions, normalization
    FROM public.context_vector_spaces
    WHERE workspace_id=${target.workspaceId}::uuid AND space_id=${target.spaceId}`
  if (!space) {
    throw new OperationError('指定工作区尚未登记该向量空间。')
  }
  if (
    space.normalization !== 'l2' ||
    !Number.isInteger(space.dimensions) ||
    space.dimensions < 1 ||
    space.dimensions > 2000
  ) {
    throw new OperationError('空间须采用 L2 归一化并登记 1 到 2000 之间的整数维度。')
  }
  return space
}

async function statistics(sql: ReservedSql, { workspaceId, spaceId }: Target) {
  // 批次和向量分开聚合，避免按向量条数重复累计费用。未结算金额不按零元计。
  const [result] = await sql`
    WITH batches AS (
      SELECT status, count(*)::text AS count, sum(size)::text AS items,
        sum(tokens)::text AS tokens, sum(truncated)::text AS truncated,
        sum(elapsed_ms)::text AS "elapsedMs", sum(cost_cny)::text AS "knownCostCny",
        (count(*) - count(cost_cny))::text AS "unpricedBatches"
      FROM public.context_vector_batches
      WHERE workspace_id=${workspaceId}::uuid AND space_id=${spaceId}
      GROUP BY GROUPING SETS ((), (status))
    )
    SELECT count(*)::text AS embeddings, count(embedding)::text AS populated,
      coalesce(sum(pg_column_size(embedding)),0)::text AS "embeddingBytes",
      (SELECT to_jsonb(b)-'status' FROM batches b WHERE status IS NULL) AS totals,
      (SELECT coalesce(jsonb_object_agg(status,to_jsonb(b)-'status'),'{}')
        FROM batches b WHERE status IS NOT NULL) AS "byStatus"
    FROM public.context_embeddings
    WHERE workspace_id=${workspaceId}::uuid AND space_id=${spaceId}`
  return result
}

interface CatalogEntry {
  oid: string
  definition: string | null
  comment: string | null
  valid: boolean
  ready: boolean
  live: boolean
  bytes: string | null
  m: number
  efConstruction: number
}

async function catalogEntry(
  sql: ReservedSql,
  target: Target,
  dimensions: number,
  name = target.name,
) {
  const [row] = await sql<CatalogEntry[]>`
    SELECT c.oid::text, obj_description(c.oid,'pg_class') AS comment,
      i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live,
      CASE WHEN i.indrelid='public.context_embeddings'::regclass
        AND c.relkind='i' AND c.relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
        AND am.amname='hnsw' AND opc.opcnamespace='public'::regnamespace
        AND opc.opcname='vector_cosine_ops' AND i.indnatts=1 AND i.indkey[0]=0
        AND a.atttypid=to_regtype('public.vector') AND a.atttypmod=${dimensions}
        AND pg_get_expr(i.indexprs,i.indrelid)=format('(embedding)::public.vector(%s)',${dimensions}::int)
        AND pg_get_expr(i.indpred,i.indrelid)=format(
          '((workspace_id = %L::uuid) AND (space_id = %L::text) AND (embedding IS NOT NULL))',
          ${target.workspaceId}::uuid,${target.spaceId}::text)
        THEN pg_get_indexdef(i.indexrelid) END AS definition,
      CASE WHEN i.indrelid='public.context_embeddings'::regclass THEN pg_relation_size(c.oid)::text END AS bytes,
      (SELECT option_value::int FROM pg_options_to_table(c.reloptions) WHERE option_name='m') AS m,
      (SELECT option_value::int FROM pg_options_to_table(c.reloptions) WHERE option_name='ef_construction') AS "efConstruction"
    FROM pg_class c
    LEFT JOIN pg_index i ON i.indexrelid=c.oid
    LEFT JOIN pg_am am ON am.oid=c.relam
    LEFT JOIN pg_opclass opc ON opc.oid=i.indclass[0]
    LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=1
    WHERE c.relnamespace='public'::regnamespace AND c.relname=${name}`
  return row
}

// 并发重建会换 OID 并迁移注释。用完整空间键和数据库反解的定义核对表达式、谓词及参数。
function marker(target: Target, dimensions: number, definition: string) {
  const body = definition.replace(/^CREATE INDEX [a-z0-9_]+ /, '')
  return (
    'Verluma 上下文向量索引 v1 ' +
    digest(JSON.stringify([target.workspaceId, target.spaceId, dimensions, body]))
  )
}

async function inspectIndex(sql: ReservedSql, target: Target, dimensions: number) {
  const { name } = target
  const row = await catalogEntry(sql, target, dimensions)
  if (!row) {
    return { name, state: 'absent' as const }
  }
  if (!row.definition || row.comment !== marker(target, dimensions, row.definition)) {
    return { name, state: 'conflict' as const }
  }
  const { oid, valid, ready, live, bytes, m, efConstruction } = row
  const state = !live ? 'dropping' : valid && ready ? 'ready' : 'invalid'
  return { name, state, oid, valid, ready, live, bytes, m, efConstruction } as const
}

async function build(
  sql: ReservedSql,
  cmd: Extract<Command, { action: 'build' }>,
  dimensions: number,
) {
  const { workspaceId, spaceId, name, m, efConstruction } = cmd
  // 并发建索引与写注释不能原子提交。先用本次独有的临时名，绝不认领同名旧对象。
  const staging = 'ce_build_' + randomUUID().replaceAll('-', '')
  process.stderr.write(`正在并发构建 public.${staging}，目标为 public.${name}。\n`)
  // PostgreSQL 的索引定义不接受绑定参数。标识和整数只能来自上述严格校验。
  const create = `CREATE INDEX CONCURRENTLY ${staging} ON public.context_embeddings
    USING hnsw ((embedding::public.vector(${dimensions})) public.vector_cosine_ops)
    WITH (m=${m}, ef_construction=${efConstruction})
    WHERE workspace_id='${workspaceId}'::uuid AND space_id='${spaceId}' AND embedding IS NOT NULL`
  let failure: unknown
  try {
    await sql.unsafe(create)
  } catch (error) {
    // 已开始扫描后取消或超时，会遗留无效索引。保留本次归属供 repair 使用。
    if (
      !(error instanceof postgres.PostgresError) ||
      !['57014', '55P03', '40P01', '53100', '53200'].includes(error.code)
    ) {
      throw error
    }
    failure = error
  }
  const row = await catalogEntry(sql, cmd, dimensions, staging)
  if (
    !row?.definition ||
    row.comment !== null ||
    row.m !== m ||
    row.efConstruction !== efConstruction ||
    (failure && row.valid)
  ) {
    throw failure ?? new OperationError('无法确认本次构建的索引，请核对临时对象。')
  }
  const label = marker(cmd, dimensions, row.definition)
  // batch 在一个隐式事务中完成短暂的改名和标记。命名冲突时两者都回滚。
  await sql.batch([
    sql`ALTER INDEX ${sql.identifier('public', staging)} RENAME TO ${sql(name)}`,
    sql.unsafe(`COMMENT ON INDEX public.${name} IS '${label}'`),
  ])
  if (failure) {
    throw failure
  }
}

async function operate(sql: ReservedSql, cmd: Command) {
  const write = cmd.action !== 'check' && cmd.action !== 'status'
  await sql`SET search_path = pg_catalog, pg_temp`
  await sql`SET lock_timeout = '5s'`
  await sql`SELECT set_config('statement_timeout', ${write ? '1h' : '2min'}, false)`
  if (write) {
    const [lock] =
      await sql`SELECT pg_try_advisory_lock(hashtext('verluma:migrations')) AS acquired`
    if (!lock?.acquired) {
      throw new OperationError('迁移、角色绑定或向量维护正在执行，请稍后重试。')
    }
  }
  const environment = await inspectEnvironment(sql)
  if (cmd.action === 'check') {
    return { action: cmd.action, environment }
  }
  if (!environment.owner) {
    throw new OperationError('请核对正式迁移，并使用三个向量表的所有者。')
  }
  if (write && !environment.ready) {
    throw new OperationError('请先用 check 核对 PostgreSQL 18 和 public 下的 pgvector 1.0.x。')
  }
  const { action, workspaceId, spaceId, name } = cmd
  const space = await readSpace(sql, cmd)
  const { dimensions } = space
  const base = { action, environment, workspaceId, spaceId, space }
  const index = await inspectIndex(sql, cmd, dimensions)
  if (action === 'status') {
    return { ...base, index, statistics: await statistics(sql, cmd) }
  }
  if (index.state === 'conflict') {
    throw new OperationError('同名对象的归属或定义不匹配，拒绝接管、修改或删除。')
  }
  const qualified = sql.identifier('public', name)
  switch (action) {
    case 'build':
      if (
        index.state === 'ready' &&
        index.m === cmd.m &&
        index.efConstruction === cmd.efConstruction
      ) {
        return { ...base, index, changed: false }
      }
      if (index.state !== 'absent') {
        throw new OperationError('索引参数不同或索引不可用，请用 status 核对后修复或退役。')
      }
      await build(sql, cmd, dimensions)
      break
    case 'repair':
    case 'rebuild':
      if (index.state === 'absent' || index.state === 'dropping') {
        throw new OperationError('索引不存在或正在退役，请先用 status 核对。')
      }
      if (action === 'repair' && index.state === 'ready') {
        return { ...base, index, changed: false }
      }
      await sql`REINDEX INDEX CONCURRENTLY ${qualified}`
      break
    case 'retire':
      if (index.state === 'absent') {
        return { ...base, index, changed: false }
      }
      await sql`DROP INDEX CONCURRENTLY ${qualified} RESTRICT`
      break
  }
  const after = await inspectIndex(sql, cmd, dimensions)
  if (after.state !== (action === 'retire' ? 'absent' : 'ready')) {
    throw new OperationError('操作后索引状态异常，请用 status 核对。')
  }
  return { ...base, index: after, changed: true }
}

async function run() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(usage + '\n')
    return
  }
  const cmd = parseVectorCommand(args)
  const url = URL.parse(process.env.DATABASE_MIGRATE_URL ?? '')
  if (
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    url.pathname.length < 2 ||
    url.hostname.includes(',') ||
    url.hash ||
    ['host', 'port', 'user', 'password', 'dbname'].some((key) => url.searchParams.has(key))
  ) {
    throw new OperationError('请用 DATABASE_MIGRATE_URL 显式指定所有者、主机和数据库。')
  }
  const pool = postgres(url.href, {
    max: 1,
    max_lifetime: null,
    prepare: false,
    debug: false,
    onnotice: false,
    port: Number(url.port || 5432),
    password: () => decodeURIComponent(url.password),
    connection: { application_name: 'verluma-context-vectors' },
  })
  try {
    // 持有同一个后端会话，失联即中止。关闭专用连接时释放会话级迁移锁。
    using sql = await pool.reserve()
    const result = await operate(sql, cmd)
    process.stdout.write(JSON.stringify(result) + '\n')
    if (cmd.action === 'check' && !result.environment.ready) {
      process.exitCode = 1
    }
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  run().catch((error: unknown) => {
    const reason =
      error instanceof OperationError
        ? error.message
        : error instanceof postgres.PostgresError
          ? `数据库操作失败（SQLSTATE ${error.code}），请先用 status 核对索引和批次。`
          : '请核对所有者连接和数据库日志。'
    process.stderr.write(`上下文向量维护失败：${reason}\n`)
    process.exitCode = 1
  })
}
