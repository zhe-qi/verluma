import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'

// 离线包保留独立的 deploy/ 目录，源码与派生工程将资源放在管理脚本旁。
export const projectRoot = join(import.meta.dirname, '../..')
export const composeDir = existsSync(join(import.meta.dirname, 'compose/compose.yml'))
  ? 'compose'
  : ''
export const root = composeDir ? import.meta.dirname : join(projectRoot, 'deploy')

// 发布时只收录明确支持的源文件，禁止复制客户环境、证书和备份。
export const resources = [
  'README.md',
  'compose/init.sql',
  'compose/compose.yml',
  'compose/compose.redis.yml',
  'licenses/hatchet.txt',
  'licenses/nginx.txt',
  'licenses/postgres.txt',
  'licenses/valkey.txt',
  'licenses/versitygw.txt',
  'storage/README.md',
  'storage/state-transfer.md',
  'storage/compose.storage.yml',
  'storage/user.sh',
  'storage/volume.sh',
  'storage/init.mjs',
  'storage/migrate.mjs',
  'workflow/README.md',
  'workflow/compose.workflow.yml',
]

const files = new Set([
  'scripts/deploy/selection.mjs',
  'scripts/deploy/manage.mjs',
  'scripts/deploy/bundle.mjs',
  'scripts/deploy/verify.mjs',
  'scripts/deploy/test-proxy.conf',
  ...resources.map((file) => 'scripts/deploy/' + file),
])

export function isDeploymentFile(path) {
  return files.has(path)
}

export function deployment({
  state = 'redis',
  storage = 'external',
  offline = false,
  split = false,
  cluster = false,
} = {}) {
  if (
    !['redis', 'postgres'].includes(state) ||
    !['external', 'versitygw'].includes(storage) ||
    ![offline, split, cluster].every((v) => typeof v === 'boolean')
  ) {
    throw new Error(
      '请使用 --state redis|postgres、--storage external|versitygw，可附加 --offline、--split 和 --cluster',
    )
  }
  return { state, storage, offline, split, cluster }
}

function preset() {
  const file = join(root, 'preset.json')
  return deployment(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {})
}

export async function choose(values) {
  const choice = { ...preset(), ...values }
  if (values.interactive) {
    const tty = createInterface({ input: process.stdin, output: process.stdout })
    const ask = async (label, initial) =>
      (await tty.question(`${label} [${initial}] `)).trim() || initial
    const confirm = async (label, initial) => {
      const answer = (await ask(label + ' y/n', initial ? 'y' : 'n')).toLowerCase()
      if (!['y', 'n'].includes(answer)) {
        throw new Error('请使用 y 或 n')
      }
      return answer === 'y'
    }
    try {
      choice.state = await ask('共享状态 redis/postgres', choice.state)
      choice.storage = await ask('对象存储 external/versitygw', choice.storage)
      choice.offline = await confirm('离线交付', choice.offline)
      choice.split = await confirm('拆分 API 与 Worker', choice.split)
      choice.cluster = await confirm('外接 Hatchet 集群', choice.cluster)
    } finally {
      tty.close()
    }
  }
  return deployment(choice)
}

export function layout({ state, storage, split, cluster }) {
  const redis = state === 'redis'
  const gateway = storage === 'versitygw'
  const volumes = [
    'pgdata',
    ...(!cluster ? ['hatchetconfig'] : []),
    ...(redis ? ['valkeydata'] : []),
    ...(gateway ? ['versitydata', 'versityiam'] : []),
  ]
  return {
    files: [
      'compose.yml',
      ...(redis ? ['compose.redis.yml'] : []),
      ...(!cluster ? ['workflow/compose.workflow.yml'] : []),
      ...(gateway ? ['storage/compose.storage.yml'] : []),
    ],
    services: [
      'postgres',
      ...(redis ? ['valkey'] : []),
      ...(!cluster ? ['hatchet-lite'] : []),
      ...(gateway ? ['versitygw'] : []),
      'api',
      ...(split ? ['worker'] : []),
      'admin',
    ],
    volumes,
    backup: [
      '配置与证书',
      ...volumes,
      ...(gateway ? [] : ['外部 S3 快照（另备）']),
      ...(cluster ? ['外部 Hatchet 快照（另备）'] : []),
    ],
  }
}

const secret = () => randomBytes(32).toString('hex')
export const instance = () => 'vl-' + randomBytes(10).toString('hex')

export function createSettings({ state, storage, split, cluster, offline }, api, admin) {
  return {
    PROJECT: instance(),
    STATE_PROVIDER: state,
    STORAGE_PROVIDER: storage,
    API_ROLE: split ? 'api' : 'all',
    OFFLINE: String(offline),
    HATCHET_MODE: cluster ? 'cluster' : 'lite',
    API_IMAGE: api ?? 'verluma-api:local',
    ADMIN_IMAGE: admin ?? 'verluma-admin:local',
    ADMIN_ORIGIN: 'https://erp.example.invalid',
    API_PORT: '13000',
    ADMIN_PORT: '18080',
    BETTER_AUTH_SECRET: secret(),
    POSTGRES_PASSWORD: secret(),
    OWNER_DB_PASSWORD: secret(),
    APP_DB_PASSWORD: secret(),
    SEED_SUPER_ADMIN_PASSWORD: secret(),
    ...(state === 'redis' ? { VALKEY_PASSWORD: secret() } : {}),
    HATCHET_CLIENT_TOKEN: '',
    HATCHET_CLIENT_TLS_STRATEGY: cluster ? 'tls' : 'none',
    ...(!cluster
      ? { HATCHET_DB_PASSWORD: secret(), HATCHET_ADMIN_PASSWORD: 'Aa7!' + secret().slice(0, 40) }
      : {}),
    S3_ENDPOINT: 'https://storage.example.invalid',
    S3_BUCKET: 'verluma-private',
    S3_REGION: 'us-east-1',
    S3_FORCE_PATH_STYLE: 'true',
    S3_ACCESS_KEY_ID: storage === 'external' ? 'CHANGE_ME' : secret().slice(0, 32),
    S3_SECRET_ACCESS_KEY: storage === 'external' ? 'CHANGE_ME' : secret(),
    ...(storage === 'versitygw'
      ? {
          VGW_ROOT_ACCESS_KEY: secret().slice(0, 32),
          VGW_ROOT_SECRET_KEY: secret(),
          VGW_VOLUME_ID: secret(),
          VGW_HOST_PORT: '19000',
        }
      : {}),
  }
}
