// 只使用本次向导生成的随机项目及临时卷，绝不读取工作区 .env。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomInt } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { parseArgs, parseEnv } from 'node:util'

import { docker, seal } from './bundle.mjs'
import { deployment, instance, layout } from './selection.mjs'

const { values } = parseArgs({
  options: {
    state: { type: 'string' },
    storage: { type: 'string' },
    'api-image': { type: 'string', default: 'verluma-api:ci' },
    'admin-image': { type: 'string', default: 'verluma-admin:ci' },
    'upgrade-api-image': { type: 'string' },
    'upgrade-admin-image': { type: 'string' },
    offline: { type: 'boolean' },
    split: { type: 'boolean' },
    plan: { type: 'boolean' },
    browser: { type: 'boolean' },
    recovery: { type: 'boolean' },
    faults: { type: 'boolean' },
    'keep-on-failure': { type: 'boolean' },
  },
})
const selected = deployment(values)
const browserCheck = join(import.meta.dirname, '../../apps/api/dev/deployment-check.mjs')
const targetApi = values['upgrade-api-image']
const targetAdmin = values['upgrade-admin-image']
if (targetApi !== undefined || targetAdmin !== undefined) {
  if (!targetApi || !targetAdmin || !values.recovery || values.offline || values.plan) {
    throw new Error(
      '请在联网 --recovery 演练中同时指定 --upgrade-api-image 和 --upgrade-admin-image',
    )
  }
  if (targetApi === values['api-image'] && targetAdmin === values['admin-image']) {
    throw new Error('目标镜像引用未变，同版演练请省略升级镜像参数')
  }
}
const timings = {}
const clock = performance.now()
const local = selected.storage === 'versitygw'
const temp = mkdtempSync(join(tmpdir(), 'verluma-production-'))
const site = join(temp, 'site')
const bundle = join(temp, 'bundle')
const backup = join(temp, 'backup')
const copy = join(temp, 'restored')
const cli = join(import.meta.dirname, 'manage.mjs')
let manager = cli
const run = (...args) => {
  const started = performance.now()
  execFileSync(process.execPath, [manager, ...args], { stdio: 'inherit' })
  timings[args[0]] = Math.round(performance.now() - started)
}
const read = (dir) => parseEnv(readFileSync(join(dir, 'deploy.env'), 'utf8'))
const projects = []
let passed = false
let originalData
const selection = [
  '--state',
  selected.state,
  '--storage',
  selected.storage,
  '--api-image',
  values['api-image'],
  '--admin-image',
  values['admin-image'],
  selected.split ? '--split' : '--no-split',
  '--no-cluster',
]
const silo =
  'pgsty/silo:RELEASE.2026-11-12T00-00-00Z@sha256:c20d112390b9a9ce8c11b8af95ad35bcaa62f4759663c09c936cd8d2b511f329'
const proxy = join(temp, 'proxy')
const snapshot = join(temp, 'external.tar')
const appPort = randomInt(18000, 23000)
const s3Port = randomInt(23000, 28000)

function certificates() {
  mkdirSync(proxy)
  const cert = join(proxy, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,DNS:s3.vl.test',
      '-keyout',
      join(proxy, 'key.pem'),
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  )
  copyFileSync(cert, join(site, 'certificates/ca.pem'))
  const conf = readFileSync(join(import.meta.dirname, 'test-proxy.conf'), 'utf8')
    .replace('APP_LISTEN', String(appPort))
    .replace('S3_LISTEN', String(s3Port))
    .replace('S3_BACKEND', local ? 'versitygw:7070' : 'silo:9000')
  writeFileSync(join(proxy, 'default.conf'), conf)
  appendFileSync(join(site, 'runtime.env'), 'NODE_EXTRA_CA_CERTS=/certificates/ca.pem\n')
}

function startProxy(project) {
  const edge = project + '_edge'
  if (values.offline && !docker(['network', 'ls', '-q', '--filter', 'name=^' + edge + '$'])) {
    docker(['network', 'create', edge])
  }
  docker([
    'create',
    '--rm',
    '--pull',
    'never',
    '--name',
    project + '-proxy',
    '--network',
    project + '_default',
    '--network-alias',
    's3.vl.test',
    '-v',
    proxy + ':/proxy:ro',
    '-v',
    join(proxy, 'default.conf') + ':/etc/nginx/conf.d/default.conf:ro',
    '-p',
    '127.0.0.1:' + appPort + ':' + appPort,
    '-p',
    '127.0.0.1:' + s3Port + ':' + s3Port,
    values['admin-image'],
  ])
  if (values.offline) {
    // 只有测试反代具备回环入口。应用、数据库和引擎始终留在内部网络。
    docker(['network', 'connect', edge, project + '-proxy'])
  }
  docker(['start', project + '-proxy'])
}

function saveExternal(project) {
  const name = project + '-external'
  docker(['stop', name])
  const fd = openSync(snapshot, 'wx', 0o600)
  try {
    docker(['cp', '-a', name + ':/data/.', '-'], {}, ['ignore', fd, 'inherit'])
  } finally {
    closeSync(fd)
  }
  docker(['start', name])
}

function startExternal(project, initial) {
  const external = project + '-external'
  if (docker(['ps', '-aq', '--filter', 'name=^/' + external + '$'])) {
    return
  }
  const settings = read(site)
  docker(
    [
      'create',
      '--pull',
      'never',
      '--name',
      external,
      '--network',
      project + '_default',
      '--network-alias',
      'silo',
      '--env',
      'MINIO_ROOT_USER',
      '--env',
      'MINIO_ROOT_PASSWORD',
      silo,
      'server',
      '/data',
    ],
    {
      MINIO_ROOT_USER: settings.S3_ACCESS_KEY_ID,
      MINIO_ROOT_PASSWORD: settings.S3_SECRET_ACCESS_KEY,
    },
  )
  if (!initial) {
    const fd = openSync(snapshot, 'r')
    try {
      docker(['cp', '-a', '-', external + ':/data/'], {}, [fd, 'ignore', 'inherit'])
    } finally {
      closeSync(fd)
    }
  }
  docker(['start', external])
}

function probe(project, initial, upgraded = false) {
  const service = (name) =>
    docker([
      'ps',
      '-q',
      '--filter',
      'label=com.docker.compose.project=' + project,
      '--filter',
      'label=com.docker.compose.service=' + name,
    ])
  const api = service('api')
  assert.ok(api)
  const apiImage = upgraded ? targetApi : values['api-image']
  const adminImage = upgraded ? targetAdmin : values['admin-image']
  const assertImage = (container, ref) =>
    assert.equal(
      docker(['inspect', '--format', '{{.Image}}', container]),
      docker(['image', 'inspect', '--format', '{{.Id}}', ref]),
    )
  assertImage(api, apiImage)
  assertImage(service('admin'), adminImage)
  if (selected.split) {
    assertImage(service('worker'), apiImage)
  }
  if (values.offline) {
    assert.equal(
      docker(['network', 'inspect', '--format', '{{.Internal}}', project + '_default']),
      'true',
    )
    assert.deepEqual(
      Object.keys(
        JSON.parse(docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', api])),
      ),
      [project + '_default'],
    )
  }
  assert.equal(Boolean(service('valkey')), selected.state === 'redis')
  assert.equal(Boolean(service('versitygw')), local)
  assert.equal(Boolean(service('worker')), selected.split)
  for (const container of selected.split ? [api, service('worker')] : [api]) {
    docker([
      'exec',
      '-w',
      '/tmp',
      container,
      'node',
      '-e',
      "require('node:assert/strict').notEqual(process.getuid(),0)",
    ])
    // module:exports
    // 由 runtime.env 原文注入，两个角色都必须拿到相同的预算。
    const checkBudget = `
      import assert from 'node:assert/strict'
      assert.equal(process.env.HATCHET_WORKER_SLOTS,'12')
      assert.equal(JSON.parse(process.env.VERLUMA_TRANSFER_BUDGET).slotCost,4)
    `
    docker(['exec', '-w', '/tmp', container, 'node', '--input-type=module', '-e', checkBudget])
    // endmodule
    // module:excelize
    docker(['exec', '-w', '/tmp', container, 'node', '/app/apps/api/dist/excelize-check.js'])
    // endmodule
    // module:csv
    docker(['exec', '-w', '/tmp', container, 'node', '/app/apps/api/dist/csv-check.js'])
    // endmodule
  }
  if (!local) {
    startExternal(project, initial)
  }
  startProxy(project)
  // 使用生产镜像和应用身份。确保最小种子、账号隔离、对象签名和版本内容都可用。
  const check = `
    import assert from 'node:assert/strict'
    import postgres from 'postgres'
    import { S3Client, CreateBucketCommand, PutBucketVersioningCommand, PutObjectCommand, GetObjectCommand, HeadObjectCommand, PutBucketCorsCommand } from '@aws-sdk/client-s3'
    import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
    const env=process.env
    assert.equal(env.NODE_ENV,'production')
    assert.equal(env.STATE_PROVIDER,'${selected.state}')
    assert.equal(env.APP_ROLE,'${selected.split ? 'api' : 'all'}')
    assert.equal('REDIS_URL' in env,${selected.state === 'redis'})
    assert.equal('DATABASE_MIGRATE_URL' in env,false)
    assert.equal('VGW_ROOT_SECRET_KEY' in env,false)
    assert.equal((await fetch('http://localhost:3000/readyz')).status,200)
    assert.equal((await (await fetch('http://localhost:3000/api/auth/captcha/challenge')).json()).provider, 'cap')
    const db=postgres(env.DATABASE_URL,{max:1})
    let admin
    try {
      const [roles]=await db.unsafe("select current_user, rolsuper,rolbypassrls,has_schema_privilege(current_user,'public','create') as ddl,has_database_privilege(current_user,'hatchet','connect') as engine from pg_roles where rolname=current_user")
      assert.equal(roles.current_user,'verluma_app')
      assert.equal(roles.rolsuper || roles.rolbypassrls || roles.ddl || roles.engine,false)
      assert.ok((await db.unsafe('select name, hash from drizzle.__drizzle_migrations')).length > 0)
      await assert.rejects(db.unsafe('update drizzle.__drizzle_migrations set hash=hash where false'), {code:'42501'})
      // 初始管理员 ID 固定，同时比较实际建库时生成的时间，避免误认重新播种的空库。
      const users=await db.unsafe('select id, username, created_at from "user"')
      assert.deepEqual(users.map(r=>r.username),['admin'])
      admin=users[0]
      assert.ok(admin.id && admin.created_at)
      await db.unsafe('select 1 from state_entries limit 1')
    } finally { await db.end() }
    const s3 = new S3Client({region:env.S3_REGION,endpoint:env.S3_ENDPOINT,forcePathStyle:true,
      requestChecksumCalculation:'WHEN_REQUIRED', credentials:{accessKeyId:env.S3_ACCESS_KEY_ID,secretAccessKey:env.S3_SECRET_ACCESS_KEY}})
    const Bucket=env.S3_BUCKET
    if(!${local}) {
      const until=performance.now()+60000
      while(performance.now()<until) {
        const res=await fetch(env.S3_ENDPOINT+'/minio/health/ready').catch(()=>null)
        if(res?.ok) break
        await new Promise(resolve=>setTimeout(resolve,500))
      }
    }
    if(!${local} && ${initial}) {
      await s3.send(new CreateBucketCommand({Bucket}))
      await s3.send(new PutBucketVersioningCommand({Bucket,VersioningConfiguration:{Status:'Enabled'}}))
      try {
        await s3.send(new PutBucketCorsCommand({Bucket,CORSConfiguration:{CORSRules:[{AllowedOrigins:[env.ADMIN_ORIGIN],AllowedHeaders:['*'],AllowedMethods:['PUT','GET','HEAD'],ExposeHeaders:['ETag']}]}}))
      } catch(error) {if(error.$metadata?.httpStatusCode!==501) throw error}
    }
    const key={Bucket,Key:'objects/deployment-test'}
    const body=Buffer.from('verluma-ci')
    if(${initial}) {
      const put=await getSignedUrl(s3,new PutObjectCommand({...key,IfNoneMatch:'*',ContentLength:body.length}),{expiresIn:120})
      const upload=()=>fetch(put,{method:'PUT',headers:{'if-none-match':'*'},body})
      assert.equal((await upload()).status,200)
      assert.equal((await upload()).status,412)
    }
    const {VersionId, ETag}=await s3.send(new HeadObjectCommand(key))
    assert.ok(VersionId && VersionId!=='null')
    assert.ok(ETag)
    const url=await getSignedUrl(s3,new GetObjectCommand({...key,VersionId}),{expiresIn:120})
    assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()),body)
    s3.destroy()
    process.stdout.write(JSON.stringify({admin,VersionId,ETag}))
  `
  const response = execFileSync(
    'docker',
    ['exec', '-i', '-w', '/app/apps/api', api, 'node', '--input-type=module'],
    { input: check, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] },
  )
  if (initial) {
    originalData = JSON.parse(response)
  } else {
    assert.deepEqual(JSON.parse(response), originalData)
  }
  if (selected.split) {
    const worker = service('worker')
    const log = docker(['logs', '--tail', '100', worker], {}, ['ignore', 'pipe', 'ignore'])
    assert.match(log, /Worker 已启动/)
  }
}

function cleanup(project) {
  assert.match(project, /^vl-[a-f0-9]{20}$/)
  const scope = ['--filter', 'label=com.docker.compose.project=' + project]
  const containers = docker(['ps', '-aq', ...scope])
    .split('\n')
    .filter(Boolean)
  if (!local && docker(['ps', '-aq', '--filter', 'name=^/' + project + '-external$'])) {
    containers.push(project + '-external')
  }
  if (docker(['ps', '-aq', '--filter', 'name=^/' + project + '-proxy$'])) {
    containers.push(project + '-proxy')
  }
  if (containers.length) {
    docker(['rm', '-fv', ...containers])
  }
  const volumes = docker(['volume', 'ls', '-q', ...scope])
    .split('\n')
    .filter(Boolean)
  for (const volume of volumes) {
    assert.ok(
      layout(selected)
        .volumes.map((name) => project + '_' + name)
        .includes(volume),
    )
    docker(['volume', 'rm', volume])
  }
  if (docker(['network', 'ls', '-q', ...scope])) {
    docker(['network', 'rm', project + '_default'])
  }
  const edge = project + '_edge'
  if (values.offline && docker(['network', 'ls', '-q', '--filter', 'name=^' + edge + '$'])) {
    docker(['network', 'rm', edge])
  }
}

function assertStopped(project) {
  for (const role of selected.split ? ['api', 'worker'] : ['api']) {
    const container = project + '-' + role + '-1'
    assert.equal(docker(['inspect', '--format', '{{.State.ExitCode}}', container]), '0')
    const logs = docker(['logs', '--tail', '200', container], {}, ['ignore', 'pipe', 'ignore'])
    assert.ok(!logs.includes('unexpected_exit'), role + ' 停机时引擎意外退出')
  }
}

const installation = (dir) => JSON.parse(readFileSync(join(dir, 'installation.json'), 'utf8'))

function rejects(args, reason) {
  assert.throws(
    () => execFileSync(process.execPath, [manager, ...args], { stdio: 'pipe' }),
    (error) => reason.test(error.stderr.toString()),
    args[0] + ' 应拒绝本次操作',
  )
}

function assertInterrupted(dir, operation) {
  const record = installation(dir)
  assert.equal(record.status, 'in-progress')
  assert.equal(record.operation, operation)
  assert.equal('selection' in record, false)
  run('status', dir)
  run('stop', dir)
  rejects(['start', dir], /尚未完成/)
  rejects(['upgrade', dir, join(temp, 'retry'), '--pitr-ready'], /尚未完成/)
  rejects(['install', dir], /拒绝重复安装/)
  console.log('操作中断后已阻止启动和重试', operation)
}

// 用真实的回环端口冲突，让 Compose 在数据库迁移后、服务启动时失败。
function failLaunch(dir, args) {
  const blocker = docker([
    'run',
    '-d',
    '--rm',
    '--pull',
    'never',
    '-p',
    '127.0.0.1::8080',
    values['admin-image'],
  ])
  try {
    const port = docker(['port', blocker, '8080']).split(':').at(-1)
    const file = join(dir, 'deploy.env')
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace("ADMIN_PORT='0'", "ADMIN_PORT='" + port + "'"),
    )
    rejects(
      args,
      /migrate-run-[\s\S]*(?:already allocated|address already in use|port is already in use)/i,
    )
    assertInterrupted(dir, args[0])
  } finally {
    docker(['rm', '-f', blocker])
  }
}

function failInstall() {
  const dir = join(temp, 'failed-install')
  cpSync(site, dir, { recursive: true })
  const file = join(dir, 'deploy.env')
  const project = instance()
  projects.push(project)
  const config = readFileSync(file, 'utf8').replace(read(site).PROJECT, project)
  writeFileSync(file, config.replace('https://s3.vl.test:', 'http://s3.vl.test:'))
  rejects(['install', dir], /实际服务地址 S3_ENDPOINT/)
  assert.ok(!existsSync(join(dir, 'installation.json')))
  writeFileSync(file, config)
  failLaunch(dir, ['install', dir])
}

// 在恢复演练的临时副本注入历史不一致，验证迁移任务的退出码确实阻止角色重启。
function failMigration() {
  const project = read(copy).PROJECT
  docker(['rm', '-f', project + '-proxy'])
  const starts = () =>
    docker([
      'inspect',
      '--format',
      '{{.Id}} {{.State.StartedAt}}',
      project + '-api-1',
      project + '-admin-1',
      ...(selected.split ? [project + '-worker-1'] : []),
    ])
  const before = starts()
  docker([
    'exec',
    project + '-postgres-1',
    'psql',
    '-U',
    'postgres',
    '-d',
    'verluma',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    "UPDATE drizzle.__drizzle_migrations SET hash='fault' WHERE id=(SELECT min(id) FROM drizzle.__drizzle_migrations)",
  ])
  rejects(
    [
      'upgrade',
      copy,
      join(temp, 'before-migration-fault'),
      '--pitr-ready',
      ...(local ? [] : ['--external-snapshot', 'external.tar']),
    ],
    /已执行迁移的校验和不一致/,
  )
  assert.equal(starts(), before)
  assertInterrupted(copy, 'upgrade')
}

function failRestore() {
  const dir = join(temp, 'failed-restore')
  const corrupted = join(temp, 'corrupted')
  cpSync(backup, corrupted, { recursive: true })
  // 使用校验和正确、末卷却无法解包的独立副本，覆盖清单验证后的中断。
  writeFileSync(join(corrupted, layout(selected).volumes.at(-1) + '.tar'), 'invalid tar')
  rmSync(join(corrupted, 'SHA256SUMS.json'))
  seal(corrupted)
  try {
    rejects(['restore', dir, corrupted], /tar:/)
  } finally {
    if (existsSync(join(dir, 'deploy.env'))) {
      projects.push(read(dir).PROJECT)
    }
  }
  assertInterrupted(dir, 'restore')
}

try {
  if (values.faults && (!values.recovery || values.offline || values.plan)) {
    throw new Error('端口冲突演练需使用 --recovery，并关闭 --offline 和 --plan')
  }
  if (!values.plan && !local) {
    // 外部服务只作为测试环境预置，不混入交付包。
    try {
      docker(['image', 'inspect', '--format', '{{.Id}}', silo])
    } catch {
      docker(['pull', silo], {}, 'inherit')
    }
  }
  if (values.offline && !values.plan) {
    run('pack', bundle, ...selection)
    const manifest = JSON.parse(readFileSync(join(bundle, 'images.json'), 'utf8'))
    assert.equal('VGW_IMAGE' in manifest, local)
    assert.equal('VALKEY_IMAGE' in manifest, selected.state === 'redis')
    assert.ok(statSync(join(bundle, 'bin/node')).isFile())
    assert.ok(statSync(join(bundle, 'bin/node.LICENSE')).isFile())
    // module:printing
    assert.ok(statSync(join(bundle, 'libs/typst/LICENSES.md')).isFile())
    // endmodule
    // module:excelize
    assert.ok(statSync(join(bundle, 'libs/excelize/LICENSES.md')).isFile())
    // endmodule
    // module:csv
    assert.ok(statSync(join(bundle, 'libs/csv/LICENSES.md')).isFile())
    // endmodule
    for (const name of ['nginx', 'postgres', 'hatchet', 'valkey', 'versitygw']) {
      const included =
        name === 'valkey' ? selected.state === 'redis' : name === 'versitygw' ? local : true
      assert.equal(existsSync(join(bundle, 'deploy/licenses', name + '.txt')), included)
    }
    assert.ok(statSync(join(bundle, 'deploy/storage/state-transfer.md')).isFile())
    console.log('离线镜像归档字节', statSync(join(bundle, 'images.tar')).size)
    run('load', bundle)
    manager = join(bundle, 'scripts/deploy/manage.mjs')
    run('init', site)
  } else {
    run('init', site, ...selection, selected.offline ? '--offline' : '--no-offline')
  }
  if (!values.plan) {
    certificates()
    if (values.browser) {
      appendFileSync(join(site, 'runtime.env'), 'AUTH_2FA_POLICY=super-admin\n')
    }
  }
  const file = join(site, 'deploy.env')
  if (values.offline) {
    appendFileSync(file, "ISOLATE_NETWORK='true'\n")
  }
  writeFileSync(
    file,
    readFileSync(file, 'utf8')
      .replace(
        'https://erp.example.invalid',
        values.plan ? 'https://erp.test' : 'https://localhost:' + appPort,
      )
      .replace(
        'https://storage.example.invalid',
        values.plan ? 'https://storage.test' : 'https://s3.vl.test:' + s3Port,
      )
      .replaceAll('CHANGE_ME', () => randomBytes(16).toString('hex'))
      .replaceAll(/_PORT='[0-9]+'/g, "_PORT='0'"),
  )
  appendFileSync(
    join(site, 'runtime.env'),
    'AI_PROVIDER=openai-compatible\nAI_BASE_URL=http://127.0.0.1:8181/v1\nAI_MODEL=ci\nAI_MODEL_CONTEXT_TOKENS=32768\nAI_MODEL_MAX_OUTPUT_TOKENS=4096\nAI_API_KEY=' +
      randomBytes(16).toString('hex') +
      '\n',
  )
  // module:exports
  // 仅供隔离测试。生产部署必须按实际容器和槽位组合测量。
  const budget = {
    maxInputBytes: 67108864,
    maxOutputBytes: 67108864,
    maxUnzipBytes: 268435456,
    maxTempBytes: 536870912,
    maxCells: 8000000,
    maxColumns: 64,
    maxSheets: 64,
    maxRecordBytes: 1048576,
    maxFieldBytes: 262144,
    timeoutMs: 300000,
    memoryBytes: 268435456,
    cpu: 2,
    maxProcesses: 4,
    slotCost: 4,
    maxRuns: 4,
  }
  appendFileSync(
    join(site, 'runtime.env'),
    'HATCHET_WORKER_SLOTS=12\nVERLUMA_TRANSFER_BUDGET=' + JSON.stringify(budget) + '\n',
  )
  // endmodule
  run('plan', site)
  if (values.plan) {
    const file = join(site, 'installation.json')
    writeFileSync(file, JSON.stringify({ selection: selected }))
    rejects(['start', site], /安装完成记录/)
    for (const images of [undefined, { api: 'latest' }]) {
      writeFileSync(file, JSON.stringify({ selection: selected, status: 'installed', images }))
      rejects(['start', site], /镜像清单缺失或无效/)
    }
  }
  if (!values.plan) {
    const { PROJECT } = read(site)
    projects.push(PROJECT)
    if (values.faults) {
      failInstall()
    }
    run('install', site)
    assert.equal(installation(site).status, 'installed')
    probe(PROJECT, true)
    if (values.recovery) {
      const previous = installation(site)
      const original = read(site)
      if (targetApi) {
        const id = (image) => docker(['image', 'inspect', '--format', '{{.Id}}', image])
        const apiChanged = id(targetApi) !== previous.images[values['api-image']]
        const adminChanged = id(targetAdmin) !== previous.images[values['admin-image']]
        console.log(apiChanged || adminChanged ? '升级镜像 ID 变化' : '仅标签变化，镜像 ID 相同', {
          apiChanged,
          adminChanged,
        })
        writeFileSync(
          file,
          readFileSync(file, 'utf8')
            .replace(/^API_IMAGE=.*$/m, () => "API_IMAGE='" + targetApi + "'")
            .replace(/^ADMIN_IMAGE=.*$/m, () => "ADMIN_IMAGE='" + targetAdmin + "'"),
        )
        rejects(['start', site], /服务镜像与安装记录不符/)
        rejects(['status', site], /服务镜像与安装记录不符/)
      }
      docker(['rm', '-f', PROJECT + '-proxy'])
      // 只在本次空卷演练升级及冷回滚，独立的 WAL/PITR 验收须由现场执行。
      if (!local) {
        saveExternal(PROJECT)
      }
      const upgrade = [
        'upgrade',
        site,
        backup,
        '--pitr-ready',
        ...(local ? [] : ['--external-snapshot', 'external.tar']),
      ]
      rejects(['upgrade', site, backup], /请先验证 PITR/)
      if (!local) {
        rejects(['upgrade', site, backup, '--pitr-ready'], /外部快照编号/)
      }
      assert.ok(!existsSync(backup))
      assert.deepEqual(installation(site), previous)
      if (values.faults) {
        failLaunch(site, upgrade)
        failRestore()
      } else {
        run(...upgrade)
        assert.equal(installation(site).status, 'installed')
        run('status', site)
        probe(PROJECT, false, Boolean(targetApi))
        docker(['rm', '-f', PROJECT + '-proxy'])
        run('stop', site)
        assertStopped(PROJECT)
      }
      try {
        run('restore', copy, backup)
      } finally {
        if (existsSync(join(copy, 'deploy.env'))) {
          const restored = read(copy).PROJECT
          assert.notEqual(restored, PROJECT)
          projects.push(restored)
        }
      }
      assert.deepEqual(installation(copy), previous)
      run('start', copy)
      assert.equal(read(copy).API_IMAGE, original.API_IMAGE)
      assert.equal(read(copy).ADMIN_IMAGE, original.ADMIN_IMAGE)
      probe(read(copy).PROJECT, false)
      console.log('新卷已启动原版，管理员 ID 和创建时间、对象版本、ETag 与内容一致')
    }
    if (values.browser) {
      const started = performance.now()
      execFileSync(
        process.execPath,
        [browserCheck, join(values.recovery ? copy : site, 'deploy.env'), '--isolated'],
        { stdio: 'inherit' },
      )
      timings.browser = Math.round(performance.now() - started)
    }
    if (values.faults) {
      failMigration()
    }
  }
  console.log(values.plan ? '部署计划通过' : '生产组合验证通过', selected)
  console.log(
    '各步骤耗时（毫秒）',
    JSON.stringify({ ...timings, total: Math.round(performance.now() - clock) }),
  )
  passed = true
} finally {
  if (!passed && values['keep-on-failure']) {
    console.error('保留隔离复现环境', temp, projects)
  } else {
    for (const project of projects.reverse()) {
      cleanup(project)
    }
    rmSync(temp, { recursive: true, force: true })
  }
}
