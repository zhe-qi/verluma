import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual, parseArgs, parseEnv } from 'node:util'

import {
  docker,
  imageVariables,
  lockedImages,
  newDirectory,
  pack,
  seal,
  verify,
  writeJson,
} from './bundle.mjs'
import {
  choose,
  composeDir,
  createSettings,
  deployment,
  instance,
  layout,
  projectRoot,
  root,
} from './selection.mjs'

const read = (file) => readFileSync(file, 'utf8')
const output = (...parts) => process.stdout.write(parts.join(' ') + '\n')
const runtimeExample = `# 不加引号，Compose 按原文传递。改为内网采集器地址。
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
APP_TRUST_PROXY=false
# 如需运行策略，放在实例目录 certificates/verluma.json，确保运行账号可读。
# VERLUMA_CONFIG_FILE=/certificates/verluma.json
# HATCHET_WORKER_SLOTS=16
# module:exports
# 未配置文件任务预算时禁用导入导出。只使用通过本机容量验收的参数。
# 在配置文件中设置 transfers.budget。
# endmodule
# NODE_EXTRA_CA_CERTS=/certificates/ca.pem
# 安装 AI 模块时填入实际模型配置；裁剪后无需填写。
# 单模型的提供商、模型和容量在配置文件的 ai 下填写。
# AI_BASE_URL=https://model.internal/v1
# AI_API_KEY=
# 示例：将实例 .env.secrets/ 中的凭证只读挂载给 API 与 Worker。文件单独保管和恢复。
# AI_API_KEY_FILE=/run/secrets/ai
# 使用下面的文件时清空 deploy.env 中对应的值。
# BETTER_AUTH_SECRET_FILE=/run/secrets/auth
# 仅限外部存储
# S3_SECRET_ACCESS_KEY_FILE=/run/secrets/storage
`

function saveSettings(dir, env) {
  const file = join(dir, 'deploy.env')
  const lines = Object.entries(env).map(([key, value]) => {
    if (/['\n\r]/.test(value)) {
      throw new Error('部署参数不支持单引号和换行 ' + key)
    }
    return key + "='" + value + "'"
  })
  const temp = file + '.tmp'
  writeFileSync(temp, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(temp, file)
}

function describe(selection) {
  const plan = layout(selection)
  output(selection.state, '+', selection.storage, selection.offline ? '离线' : '联网')
  output('服务', plan.services.join(', '))
  output('备份', plan.backup.join(', '))
}

function context(directory, settings) {
  // deploy.env 只包含向导自身配置，不能夹带 Docker、Compose 或 Node 进程开关。
  const permitted = new Set([
    ...Object.keys(createSettings({ state: 'redis', storage: 'versitygw', cluster: false })),
    'POSTGRES_IMAGE',
    'VGW_IMAGE',
    'VALKEY_IMAGE',
    'HATCHET_IMAGE',
    'ISOLATE_NETWORK',
  ])
  if (Object.keys(settings).some((key) => !permitted.has(key))) {
    throw new Error('deploy.env 包含未知配置。业务变量请写入 runtime.env')
  }
  const env = { ...settings, CONFIG_DIR: directory, INIT_SQL: join(root, composeDir, 'init.sql') }
  if (
    !/^vl-[a-f0-9]{20}$/.test(env.PROJECT) ||
    !['all', 'api'].includes(env.API_ROLE) ||
    !['lite', 'cluster'].includes(env.HATCHET_MODE) ||
    !['true', 'false'].includes(env.OFFLINE)
  ) {
    throw new Error('部署标识、角色或引擎无效')
  }
  const selected = deployment({
    state: env.STATE_PROVIDER,
    storage: env.STORAGE_PROVIDER,
    offline: env.OFFLINE === 'true',
    split: env.API_ROLE === 'api',
    cluster: env.HATCHET_MODE === 'cluster',
  })
  const { files, volumes } = layout(selected)
  const base = [
    'compose',
    '--project-directory',
    root,
    '-p',
    env.PROJECT,
    '--env-file',
    '/dev/null',
    ...files.flatMap((f) => ['-f', join(root, f.startsWith('compose.') ? composeDir : '', f)]),
    ...(selected.split ? ['--profile', 'split'] : []),
  ]
  const call = (...args) => docker([...base, ...args], env)
  const run = (...args) => docker([...base, ...args], env, 'inherit')
  const compose = () =>
    JSON.parse(call('--profile', 'maintenance', '--profile', 'split', 'config', '--format', 'json'))
  function check() {
    const config = compose()
    const { api, worker } = config.services
    for (const role of [api, worker]) {
      const runtime = role.environment
      for (const key of [
        'BETTER_AUTH_SECRET',
        'S3_ACCESS_KEY_ID',
        'S3_SECRET_ACCESS_KEY',
        'HATCHET_CLIENT_TOKEN',
      ]) {
        const file = runtime[key + '_FILE']
        if (file !== undefined) {
          if (runtime[key]) {
            throw new Error(key + ' 与文件重复配置')
          }
          if (!/^\/run\/secrets\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(file)) {
            throw new Error(key + '_FILE 需指向 /run/secrets/ 下的文件')
          }
          if (
            (key.startsWith('S3_') && selected.storage !== 'external') ||
            (key === 'HATCHET_CLIENT_TOKEN' && !selected.cluster)
          ) {
            throw new Error(key + ' 由内置服务管理，不能使用文件覆盖')
          }
        } else if (!runtime[key] && key !== 'HATCHET_CLIENT_TOKEN') {
          throw new Error('缺少部署凭证 ' + key)
        }
      }
      if (
        Object.hasOwn(runtime, 'REDIS_URL') !== (selected.state === 'redis') ||
        runtime.STATE_PROVIDER !== selected.state ||
        [
          'POSTGRES_PASSWORD',
          'DATABASE_MIGRATE_URL',
          'APP_DB_PASSWORD',
          'VALKEY_PASSWORD',
          'VGW_ROOT_ACCESS_KEY',
          'VGW_ROOT_SECRET_KEY',
          'HATCHET_ADMIN_PASSWORD',
          'HATCHET_DB_PASSWORD',
          'OWNER_DB_PASSWORD',
          'SEED_SUPER_ADMIN_PASSWORD',
        ].some((key) => key in runtime)
      ) {
        throw new Error('运行环境泄露管理凭据或状态配置冲突')
      }
    }
    for (const key of Object.keys(api.environment)) {
      if (key !== 'APP_ROLE' && api.environment[key] !== worker.environment[key]) {
        throw new Error('API 与 Worker 配置不一致 ' + key)
      }
    }
    return config
  }
  return { directory, settings, env, selected, volumes, call, run, check }
}

function validate(ctx, install, runtime) {
  const { env, selected } = ctx
  for (const key of ['ADMIN_ORIGIN', 'S3_ENDPOINT']) {
    const url = URL.parse(env[key])
    if (
      !url ||
      url.hostname.endsWith('.invalid') ||
      url.origin !== env[key] ||
      url.protocol !== 'https:'
    ) {
      throw new Error('请配置实际服务地址 ' + key)
    }
  }
  if (env.S3_ACCESS_KEY_ID === 'CHANGE_ME' || env.S3_SECRET_ACCESS_KEY === 'CHANGE_ME') {
    throw new Error('请配置指定私有桶的 S3 应用凭据')
  }
  if (selected.storage === 'versitygw' && env.S3_FORCE_PATH_STYLE !== 'true') {
    throw new Error('VersityGW 需要路径式寻址')
  }
  if (install && !env.SEED_SUPER_ADMIN_PASSWORD?.trim()) {
    throw new Error('缺少首次管理员密码')
  }
  if (
    (selected.cluster || !install) &&
    !env.HATCHET_CLIENT_TOKEN &&
    !runtime.HATCHET_CLIENT_TOKEN_FILE
  ) {
    throw new Error('缺少 Hatchet 令牌')
  }
  if (selected.cluster && env.HATCHET_CLIENT_TLS_STRATEGY === 'none') {
    throw new Error('外部集群必须使用 TLS')
  }
  if (selected.offline && !existsSync(join(projectRoot, 'images.json'))) {
    throw new Error('离线运行请从已导入的离线包执行')
  }
}

function assertVolumes(ctx, fresh = false) {
  const names = new Set(docker(['volume', 'ls', '-q']).split('\n'))
  for (const volume of ctx.volumes) {
    const name = ctx.env.PROJECT + '_' + volume
    if (fresh === names.has(name)) {
      throw new Error((fresh ? '拒绝复用既有卷 ' : '部署卷缺失 ') + name)
    }
    if (
      !fresh &&
      docker([
        'volume',
        'inspect',
        '--format',
        '{{index .Labels "com.docker.compose.project"}}',
        name,
      ]) !== ctx.env.PROJECT
    ) {
      throw new Error('卷所属项目不一致 ' + name)
    }
  }
}

function stop(ctx) {
  ctx.run('stop', 'admin', 'api', ...(ctx.selected.split ? ['worker'] : []))
  ctx.run('stop')
}

function copyVolumes(ctx, dir, restore) {
  for (const volume of ctx.volumes) {
    const name = ctx.env.PROJECT + '_' + volume
    if (docker(['ps', '-q', '--filter', 'volume=' + name])) {
      throw new Error('卷仍有运行中的容器 ' + name)
    }
    if (restore) {
      docker([
        'volume',
        'create',
        '--label',
        'com.docker.compose.project=' + ctx.env.PROJECT,
        '--label',
        'com.docker.compose.volume=' + volume,
        name,
      ])
    }
    const file = openSync(join(dir, volume + '.tar'), restore ? 'r' : 'wx', 0o600)
    try {
      docker(
        [
          'run',
          '--rm',
          '-i',
          '--network',
          'none',
          '--pull',
          'never',
          '--user',
          '0:0',
          '--entrypoint',
          'sh',
          '--mount',
          'type=volume,volume-nocopy,source=' +
            name +
            ',target=/data' +
            (restore ? '' : ',readonly'),
          ctx.env.API_IMAGE,
          '-ec',
          restore
            ? 'cd /data && test -z "$(ls -A)" && exec tar --numeric-owner --xattrs --xattrs-include="user.*" -xpf -'
            : 'cd /data && test -n "$(ls -A)" && exec tar --numeric-owner --xattrs --xattrs-include="user.*" -cpf - .',
        ],
        {},
        restore ? [file, 'ignore', 'inherit'] : ['ignore', file, 'inherit'],
      )
    } finally {
      closeSync(file)
    }
  }
}

function resolveImages(config, pull) {
  const images = {}
  for (const image of new Set(Object.values(config.services).map((service) => service.image))) {
    const identify = () => docker(['image', 'inspect', '--format', '{{.Id}}', image])
    try {
      images[image] = identify()
    } catch {
      if (!pull) {
        throw new Error('本地镜像缺失 ' + image)
      }
      docker(['image', 'pull', image], {}, 'inherit')
      images[image] = identify()
    }
  }
  return images
}

function imageRefs(config) {
  return Object.fromEntries(
    Object.entries(imageVariables)
      .filter(([name]) => config.services[name])
      .map(([name, key]) => [key, config.services[name].image]),
  )
}

function assertInstalledImages(installed, config, images) {
  if (
    !isDeepStrictEqual(installed.images, images) ||
    (installed.imageRefs !== undefined &&
      !isDeepStrictEqual(installed.imageRefs, imageRefs(config)))
  ) {
    throw new Error('服务镜像与安装记录不符。恢复需使用原发布包，升级请执行 upgrade')
  }
}

function backupContext(ctx, installed) {
  // 离线镜像由恢复时的旧发布包锁定，不把新包的标签写入站点配置。
  if (ctx.selected.offline) {
    return ctx
  }
  const settings = { ...ctx.settings }
  const configured = imageRefs(ctx.check())
  for (const [name, key] of Object.entries(imageVariables)) {
    if (!Object.hasOwn(configured, key)) {
      continue
    }
    let ref = installed.imageRefs?.[key]
    if (installed.imageRefs === undefined) {
      // 旧记录只有引用到 ID 的映射。配置已改时从本项目原容器取回角色，禁止按标签名猜测。
      ref = configured[key]
      if (!Object.hasOwn(installed.images, ref)) {
        const id = ctx.call('ps', '--all', '--quiet', name)
        if (!id || id.includes('\n')) {
          throw new Error('无法确定旧镜像，请先用原部署配置和发布包核对 ' + name)
        }
        ref = docker(['inspect', '--format', '{{.Config.Image}}', id])
      }
    }
    if (typeof ref !== 'string' || !Object.hasOwn(installed.images, ref)) {
      throw new Error('无法匹配安装记录中的旧镜像 ' + name)
    }
    settings[key] = ref
  }
  const previous = context(ctx.directory, settings)
  const config = previous.check()
  assertInstalledImages(installed, config, resolveImages(config, false))
  return previous
}

function backup(ctx, dir, values, installed) {
  if (
    (ctx.selected.cluster || ctx.selected.storage === 'external') &&
    !values['external-snapshot']
  ) {
    throw new Error('请先冻结写入并用 --external-snapshot 记录外部快照编号')
  }
  const previous = backupContext(ctx, installed)
  newDirectory(dir)
  saveSettings(dir, previous.settings)
  for (const file of ['runtime.env', 'certificates']) {
    cpSync(join(ctx.directory, file), join(dir, file), { recursive: true })
  }
  writeJson(join(dir, 'installation.json'), installed)
  stop(previous)
  copyVolumes(previous, dir, false)
  writeJson(join(dir, 'backup.json'), {
    createdAt: Temporal.Instant.fromEpochMilliseconds(
      Math.trunc(performance.timeOrigin + performance.now()),
    ).toString(),
    external: values['external-snapshot'],
  })
  seal(dir)
  output('冷备份完成，服务保持停止')
}

function requireInstalled(record, selection) {
  if (record?.status === 'in-progress') {
    throw new Error('安装、升级或恢复尚未完成。请保持停机并由上一次完整备份恢复至独立新卷')
  }
  if (record?.status !== 'installed') {
    throw new Error('缺少有效的安装完成记录，请用原发布包核实安装状态和备份')
  }
  const { images } = record
  if (
    !images ||
    typeof images !== 'object' ||
    Array.isArray(images) ||
    Object.keys(images).length === 0 ||
    Object.values(images).some((id) => typeof id !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(id))
  ) {
    throw new Error('安装记录的镜像清单缺失或无效，请核对原发布包和完整备份')
  }
  if (!isDeepStrictEqual(record.selection, selection)) {
    throw new Error('部署预设与既有卷不符，请使用独立的新环境迁移')
  }
}

function transition(ctx, operation, previous) {
  const path = join(ctx.directory, 'installation.json')
  const temp = path + '.tmp'
  const pending = { status: 'in-progress', operation, id: instance() }
  function publish(expected, next) {
    // 同目录独占暂存，再核对读到的版本，避免并行操作覆盖彼此的进度。
    writeJson(temp, next)
    try {
      const current = existsSync(path) ? JSON.parse(read(path)) : null
      if (!isDeepStrictEqual(current, expected)) {
        throw new Error('安装记录已变化，拒绝并发操作')
      }
      renameSync(temp, path)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
    const fd = openSync(ctx.directory, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  publish(previous, pending)
  return (record) => publish(pending, { ...record, status: 'installed' })
}

function restore(dir, source) {
  verify(source)
  const settings = parseEnv(read(join(source, 'deploy.env')))
  const ctx = context(dir, { ...settings, PROJECT: instance() })
  const installed = JSON.parse(read(join(source, 'installation.json')))
  requireInstalled(installed, ctx.selected)
  assertVolumes(ctx, true)
  const locked = lockedImages(projectRoot)
  Object.assign(ctx.env, locked)
  // 在创建新卷之前，用备份中的运行配置和原发布包核对恢复所需镜像。
  const config = context(source, { ...settings, ...locked }).check()
  assertInstalledImages(installed, config, resolveImages(config, false))
  newDirectory(dir)
  for (const file of ['runtime.env', 'certificates']) {
    cpSync(join(source, file), join(dir, file), { recursive: true })
  }
  saveSettings(dir, { ...settings, PROJECT: ctx.env.PROJECT })
  const complete = transition(ctx, 'restore', null)
  copyVolumes(ctx, source, true)
  complete(installed)
  output('恢复到独立新卷，未启动。核对外部快照、服务版本与会话撤销后执行 start。')
}

function token(ctx, settings) {
  const jwt = ctx.call(
    'exec',
    '-T',
    'hatchet-lite',
    '/hatchet-admin',
    'token',
    'create',
    '--config',
    '/config',
    '--name',
    'verluma',
  )
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) {
    throw new Error('签发 Hatchet 令牌失败')
  }
  settings.HATCHET_CLIENT_TOKEN = jwt
  ctx.env.HATCHET_CLIENT_TOKEN = jwt
  saveSettings(ctx.directory, settings)
}

async function launch(ctx, settings, command) {
  const install = command === 'install'
  const { run, selected } = ctx
  const up = (...services) =>
    run('up', '-d', '--wait', '--wait-timeout', '480', '--pull', 'never', ...services)
  const job = (name) => run('run', '--pull', 'never', '--rm', '--no-deps', '-T', name)
  up('postgres', ...(selected.state === 'redis' ? ['valkey'] : []))
  if (command !== 'start') {
    job('migrate')
  }
  if (install) {
    job('bootstrap')
  }
  if (selected.storage === 'versitygw') {
    if (install) {
      job('storage-provision')
    }
    up('versitygw')
    if (command !== 'start') {
      job('storage-user')
      job('storage-init')
    }
  }
  if (!selected.cluster) {
    up('hatchet-lite')
    if (install) {
      token(ctx, settings)
    }
  }
  up('api', ...(selected.split ? ['worker'] : []), 'admin')
  if (selected.split) {
    // 独立 Worker 无 HTTP 端口，必须等本次启动成功注册到引擎。
    const id = ctx.call('ps', '-q', 'worker')
    if (!id) {
      throw new Error('Worker 未能保持运行')
    }
    const deadline = performance.now() + 120000
    while (performance.now() < deadline) {
      const started = docker(['inspect', '--format', '{{.State.StartedAt}}', id])
      const until = Temporal.Instant.from(started).add({ seconds: 120 }).toString()
      const logs = docker(['logs', '--since', started, '--until', until, id], {}, [
        'ignore',
        'pipe',
        'ignore',
      ])
      if (logs.includes('Verluma Worker 已启动')) {
        return
      }
      // oxlint-disable-next-line no-await-in-loop -- 按顺序轮询本次 Worker 注册结果。
      await delay(1000)
    }
    throw new Error('独立 Worker 注册超时，请检查容器日志和 Hatchet 连接')
  }
}

async function main() {
  const {
    positionals: [command, path, backupPath, ...rest],
    values,
  } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options: {
      state: { type: 'string' },
      storage: { type: 'string' },
      offline: { type: 'boolean' },
      interactive: { type: 'boolean' },
      split: { type: 'boolean' },
      cluster: { type: 'boolean' },
      'api-image': { type: 'string' },
      'admin-image': { type: 'string' },
      'external-snapshot': { type: 'string' },
      'pitr-ready': { type: 'boolean' },
    },
  })
  if (
    !path ||
    rest.length ||
    ['restore', 'upgrade', 'backup'].includes(command) !== Boolean(backupPath)
  ) {
    throw new Error(
      '用法 node scripts/deploy/manage.mjs init|plan|pack|load|install|start|status|stop|rotate-token|backup|upgrade|restore <目录> [备份目录]，详见部署目录下的 README.md',
    )
  }
  const dir = resolve(path)
  if (command === 'load') {
    lockedImages(dir, true)
    return
  }
  if (command === 'init' || command === 'pack') {
    const selected = await choose(values)
    if (command === 'pack') {
      selected.offline = true
    }
    const settings = createSettings(selected, values['api-image'], values['admin-image'])
    describe(selected)
    if (command === 'pack') {
      const temp = mkdtempSync(join(tmpdir(), 'vl-compose-'))
      try {
        writeFileSync(join(temp, 'runtime.env'), runtimeExample)
        pack(dir, selected, context(temp, settings).check())
      } finally {
        rmSync(temp, { recursive: true, force: true })
      }
    } else {
      newDirectory(dir)
      saveSettings(dir, settings)
      writeFileSync(join(dir, 'runtime.env'), runtimeExample, { mode: 0o600 })
      mkdirSync(join(dir, 'certificates'))
      mkdirSync(join(dir, '.env.secrets'))
      output(
        '请填写 deploy.env 和 runtime.env，确认 HTTPS 域名、可信代理、内网服务及快照策略后执行 install。',
      )
    }
    return
  }
  if (command === 'restore') {
    restore(dir, resolve(backupPath))
    return
  }
  const settings = parseEnv(read(join(dir, 'deploy.env')))
  const ctx = context(dir, settings)
  describe(ctx.selected)
  if (command === 'plan') {
    ctx.check()
    return
  }
  const record = join(dir, 'installation.json')
  const installed = existsSync(record) ? JSON.parse(read(record)) : null
  if (command === 'stop' && installed) {
    stop(ctx)
    return
  }
  if (command === 'status' && installed) {
    ctx.run('ps', '-a')
    if (installed.status === 'in-progress') {
      output('操作未完成，禁止启动或再次升级', installed.operation)
      return
    }
    requireInstalled(installed, ctx.selected)
    assertVolumes(ctx)
    Object.assign(ctx.env, lockedImages(projectRoot))
    const config = ctx.check()
    assertInstalledImages(installed, config, resolveImages(config, false))
    output('配置与本地镜像符合安装记录')
    if (ctx.selected.storage === 'versitygw') {
      ctx.run('run', '--rm', '--pull', 'never', '--no-deps', '-T', 'storage-check')
    }
    return
  }
  const install = command === 'install'
  if (install && installed) {
    throw new Error('安装目录已有记录，拒绝重复安装')
  }
  if (!install) {
    requireInstalled(installed, ctx.selected)
  }
  assertVolumes(ctx, install)
  if (command === 'rotate-token' && !ctx.selected.cluster) {
    token(ctx, settings)
    output('请执行 start 让 API 和 Worker 加载新令牌，并在确认后撤销旧令牌')
    return
  }
  Object.assign(ctx.env, lockedImages(projectRoot))
  if (command === 'backup') {
    backup(ctx, resolve(backupPath), values, installed)
    return
  }
  if (!['install', 'start', 'upgrade'].includes(command)) {
    throw new Error('未知命令或不支持的部署方式')
  }
  const config = ctx.check()
  validate(ctx, install, config.services.api.environment)
  const images = resolveImages(config, !ctx.selected.offline)
  if (command === 'start') {
    assertInstalledImages(installed, config, images)
    await launch(ctx, settings, command)
    return
  }
  if (command === 'upgrade') {
    if (!values['pitr-ready']) {
      throw new Error('请先验证 PITR 和隔离升级演练，再用 --pitr-ready 确认')
    }
    backup(ctx, resolve(backupPath), values, installed)
  }
  const complete = transition(ctx, command, installed)
  try {
    await launch(ctx, settings, command)
    complete({ selection: ctx.selected, images, imageRefs: imageRefs(config) })
  } catch (error) {
    stop(ctx)
    throw error
  }
}

try {
  await main()
} catch (error) {
  process.stderr.write('部署失败，已停止后续操作。' + error.message + '\n')
  process.exitCode = 1
}
