import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'

import { deployment, layout, projectRoot, resources, root } from './selection.mjs'

export function newDirectory(path) {
  const relativePath = relative(realpathSync(projectRoot), realpathSync(dirname(path)))
  if (relativePath !== '..' && !relativePath.startsWith('..' + sep)) {
    throw new Error('请将配置、离线包和备份保存至项目外的新目录')
  }
  mkdirSync(path, { mode: 0o700 })
}

export function writeJson(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
    flush: true,
  })
}

// 不让调用终端的开发配置覆盖部署值。Compose 插值和容器运行时配置分开。
export function docker(args, env = {}, stdio = ['ignore', 'pipe', 'inherit']) {
  const vars = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(?:HOME|PATH|USER|DOCKER_(?:HOST|CONTEXT|TLS_VERIFY|CERT_PATH|CONFIG)|XDG_RUNTIME_DIR|SSH_AUTH_SOCK)$/.test(
        key,
      ),
    ),
  )
  const result = execFileSync('docker', args, {
    stdio,
    encoding: 'utf8',
    env: { ...vars, ...env },
  })
  return typeof result === 'string' ? result.trim() : ''
}

function checksum(file) {
  const fd = openSync(file, 'r')
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let length
    while ((length = readSync(fd, buffer)) > 0) {
      hash.update(buffer.subarray(0, length))
    }
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function inventory(dir) {
  const files = Object.create(null)
  for (const entry of readdirSync(dir, { recursive: true }).sort((a, b) =>
    a.localeCompare(b, 'en'),
  )) {
    if (entry === 'SHA256SUMS.json') {
      continue
    }
    const path = join(dir, entry)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      continue
    }
    if (!stat.isFile()) {
      throw new Error('拒绝打包链接或特殊文件')
    }
    files[entry] = checksum(path)
  }
  return files
}

export function seal(dir) {
  const file = join(dir, 'SHA256SUMS.json')
  writeJson(file, inventory(dir))
  console.log('请经独立可信渠道核对 SHA256SUMS.json 的 SHA-256', checksum(file))
}

export function verify(dir) {
  const file = join(dir, 'SHA256SUMS.json')
  if (JSON.stringify(inventory(dir)) !== JSON.stringify(JSON.parse(readFileSync(file, 'utf8')))) {
    throw new Error('文件清单或 SHA-256 不一致，已中止')
  }
  console.log('文件校验通过，清单 SHA-256', checksum(file))
}

const images = {
  api: 'API_IMAGE',
  admin: 'ADMIN_IMAGE',
  postgres: 'POSTGRES_IMAGE',
  valkey: 'VALKEY_IMAGE',
  'hatchet-lite': 'HATCHET_IMAGE',
  versitygw: 'VGW_IMAGE',
}

export { images as imageVariables }

function inspect(image) {
  const [{ Id: id, Architecture: architecture, Os: os }] = JSON.parse(
    docker(['image', 'inspect', image]),
  )
  return { id, platform: os + '/' + architecture }
}

function releaseTag(name, id) {
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) {
    throw new Error('发布镜像缺少 SHA-256 ID')
  }
  const tag = 'verluma-bundle/' + name + ':' + id.slice(7)
  const existing = docker([
    'image',
    'ls',
    '--no-trunc',
    '--format',
    '{{.ID}}',
    '--filter',
    'reference=' + tag,
  ])
  if (existing && existing !== id) {
    throw new Error('发布标签已指向其他镜像，拒绝覆盖 ' + tag)
  }
  return tag
}

function copyNode(dir, image) {
  const container = docker(['create', '--pull', 'never', '--network', 'none', image])
  const bin = join(dir, 'bin')
  try {
    mkdirSync(bin)
    docker(['cp', container + ':/usr/local/bin/node', join(bin, 'node')])
    docker(['cp', container + ':/usr/local/LICENSE', join(bin, 'node.LICENSE')])
  } finally {
    docker(['rm', '-v', container])
  }
}

export function pack(dir, selection, config) {
  newDirectory(dir)
  const manifest = {}
  const target = docker(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'])
  for (const [name, key] of Object.entries(images)) {
    const ref = config.services[name]?.image
    if (!ref) {
      continue
    }
    let image
    try {
      image = inspect(ref)
    } catch {
      docker(['pull', ref], {}, 'inherit')
      image = inspect(ref)
    }
    const { id, platform } = image
    if (platform !== target) {
      throw new Error(`镜像架构不匹配，要求 ${target}，${ref} 为 ${platform}`)
    }
    // Docker save/load 不保证保留上游摘要引用。交付包用独立标签，并逐个核对镜像 ID。
    const tag = releaseTag(name, id)
    docker(['image', 'tag', id, tag])
    manifest[key] = { ref, tag, id, platform }
  }
  const list = Object.values(manifest)
  for (const service of Object.values(config.services)) {
    if (!list.some(({ ref }) => ref === service.image)) {
      throw new Error('离线清单缺少服务镜像 ' + service.image)
    }
  }
  copyNode(dir, manifest.API_IMAGE.tag)
  docker(
    ['image', 'save', '-o', join(dir, 'images.tar'), ...list.map((image) => image.tag)],
    {},
    'inherit',
  )
  copyDeploymentFiles(dir, selection)
  writeJson(join(dir, 'images.json'), manifest)
  seal(dir)
}

export function copyDeploymentFiles(dir, selection) {
  for (const source of resources) {
    const path = source.replace(/^compose\//, '')
    if (
      path.startsWith('storage/') &&
      selection.storage !== 'versitygw' &&
      !['storage/state-transfer.md', 'storage/README.md', 'storage/migrate.mjs'].includes(path)
    ) {
      continue
    }
    if (path === 'licenses/versitygw.txt' && selection.storage !== 'versitygw') {
      continue
    }
    if (
      ['workflow/compose.workflow.yml', 'licenses/hatchet.txt'].includes(path) &&
      selection.cluster
    ) {
      continue
    }
    if (
      ['compose.redis.yml', 'licenses/valkey.txt'].includes(path) &&
      selection.state !== 'redis'
    ) {
      continue
    }
    const destination = join(dir, 'deploy', path)
    if (!lstatSync(join(root, source)).isFile()) {
      throw new Error('部署源必须为普通文件')
    }
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(join(root, source), destination)
  }
  for (const path of [
    'LICENSE',
    'docs/third-party-notices.md',
    // module:printing
    'libs/typst/LICENSES.md',
    // endmodule
    // module:excelize
    'libs/excelize/LICENSES.md',
    // endmodule
    // module:csv
    'libs/csv/LICENSES.md',
    // endmodule
    'scripts/deploy/manage.mjs',
    'scripts/deploy/selection.mjs',
    'scripts/deploy/bundle.mjs',
  ]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(resolve(projectRoot, path), join(dir, path))
  }
  writeJson(join(dir, 'deploy/preset.json'), selection)
}

export function lockedImages(dir, load = false) {
  const file = join(dir, 'images.json')
  if (!load && !existsSync(file)) {
    return {}
  }
  if (load) {
    verify(dir)
  }
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  const target = docker(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'])
  const selected = deployment(JSON.parse(readFileSync(join(dir, 'deploy/preset.json'), 'utf8')))
  const required = layout(selected).services.filter((name) => name !== 'worker')
  if (required.length !== Object.keys(manifest).length) {
    throw new Error('发布预设与镜像清单不匹配')
  }
  for (const name of required) {
    const image = manifest[images[name]]
    if (image?.platform !== target || image.tag !== releaseTag(name, image.id)) {
      throw new Error('发布镜像的标签或架构与目标环境不匹配 ' + name)
    }
  }
  if (load) {
    docker(['image', 'load', '-i', join(dir, 'images.tar')], {}, 'inherit')
  }
  return Object.fromEntries(
    Object.entries(manifest).map(([key, { tag, id }]) => {
      if (inspect(tag).id !== id) {
        throw new Error('镜像 ID 或架构不匹配，请核对离线包并执行 load')
      }
      return [key, tag]
    }),
  )
}
