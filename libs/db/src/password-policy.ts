import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

/** API、Worker 和种子 CLI 启动时各装载一次本地泄露密码清单，运行中不外发任何凭据。 */
export async function loadPasswordBlocklist(file: string): Promise<ReadonlySet<string>> {
  const lines = (await readFile(file, 'utf8')).trim().split(/\r?\n/)
  if (!lines.every((line) => /^[0-9a-f]{64}$/i.test(line))) {
    throw new Error('密码阻断清单须每行提供一个 SHA-256 十六进制摘要')
  }
  return new Set(lines.map((line) => line.toLowerCase()))
}

export function listedPassword(password: string, blocklist?: ReadonlySet<string>) {
  return (
    blocklist?.has(createHash('sha256').update(password.normalize('NFKC')).digest('hex')) ?? false
  )
}
