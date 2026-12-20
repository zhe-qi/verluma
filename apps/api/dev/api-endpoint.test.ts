import process from 'node:process'

import { expect, it, vi } from 'vitest'

const session = 'a'.repeat(32)
const origin = 'http://127.0.0.1:3101'

vi.mock('node:fs/promises', () => ({
  readdir: async () => [
    `2-${process.pid}-${'b'.repeat(32)}.url`,
    `1-${process.pid}-${session}.url`,
  ],
  readFile: async () => origin,
}))

it('联合启动只代理到本次会话，首批请求等待同一次就绪检查', async () => {
  vi.stubEnv('VERLUMA_DEV_SESSION', session)
  const { resolveDevApi } = await import('../../../scripts/dev/api-endpoint.ts')
  const own = `1-${process.pid}-${session}.url`
  const ready = Promise.withResolvers<Response>()
  const probe = vi.fn<(url: URL) => Promise<Response>>((url) =>
    url.pathname === '/readyz' ? ready.promise : Promise.resolve(Response.json({ ok: true })),
  )
  vi.stubGlobal('fetch', probe)
  try {
    const requests = Promise.all([resolveDevApi(''), resolveDevApi('')])
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1))
    expect(probe.mock.calls[0]?.[0].href).toBe(`${origin}/readyz`)
    ready.resolve(new Response())
    const endpoint = { origin, record: own }
    await expect(requests).resolves.toEqual([endpoint, endpoint])
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})
