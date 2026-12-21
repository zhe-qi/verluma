import { spawn } from 'node:child_process'
import { mkdir, mkdtempDisposable, readdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createTypstCompiler, TypstError } from './index.ts'

// 保留真实进程，只观察启动参数、并发数和退出信号。
vi.mock('node:child_process', { spy: true })

const cli = vi.mocked(spawn)
const font = '#set text(font: "Noto Sans CJK SC", lang: "zh")\n'
const input = {
  template: font + '#json("data.json").value',
  data: { value: '中文 #panic("业务文本不能作为代码执行")' },
}
// 只做整数运算，不为超时测试分配大量排版内存。
const slow = {
  template:
    font +
    '#{ let i = 0; for a in range(1000) { for b in range(1000) { for c in range(1000) { i += 1 } } }; i }',
  data: {},
}
const limited = { code: 'LIMIT_EXCEEDED' }
const failed = { code: 'COMPILE_FAILED' }
const aborted = { code: 'ABORTED' }

let root: string
beforeEach(async () => {
  cli.mockClear()
  const temp = await mkdtempDisposable(join(tmpdir(), 'test-typst-'))
  vi.stubEnv('TMPDIR', temp.path)
  vi.stubEnv('TEMP', temp.path)
  root = join(temp.path, 'verluma-typst-' + (process.getuid?.() ?? 'user'))
  return () => temp.remove()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

it('中文与 SVG 一起编译，业务值只作 JSON 读取，子进程不继承环境与原文', async () => {
  vi.stubEnv('VERLUMA_TEST_CREDENTIAL', '不得传入子进程')
  const { compile } = createTypstCompiler()
  const pdf = await compile({
    ...input,
    template: input.template + '\n#image("assets/chart.svg", alt: "趋势图")',
    assets: {
      'chart.svg':
        '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><circle cx="25" cy="25" r="20"/></svg>',
    },
  })
  expect(pdf.toString('ascii', 0, 5)).toBe('%PDF-')
  expect(pdf.includes('NotoSansCJKsc')).toBe(true)
  expect(cli).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.arrayContaining(['--ignore-system-fonts', '--ignore-embedded-fonts', '--root', 'a-2u']),
    expect.objectContaining({
      shell: false,
      env: {
        TMPDIR: expect.any(String),
        TMP: expect.any(String),
        TEMP: expect.any(String),
        HOME: expect.any(String),
      },
    }),
  )
  expect(JSON.stringify(cli.mock.calls)).not.toContain('业务文本')
  expect(await readdir(root)).toEqual([])
})

it('以 UTF-8 字节计入预算，超限任务不占据后续名额', async () => {
  const size = Buffer.byteLength(JSON.stringify(input.data))
  const { compile } = createTypstCompiler({ maxInputBytes: size })
  await expect(
    compile({ ...input, data: { value: input.data.value + '字' } }),
  ).rejects.toMatchObject(limited)
  await expect(compile({ ...input, template: 'a'.repeat((256 << 10) + 1) })).rejects.toMatchObject(
    limited,
  )
  await expect(
    compile({ ...input, assets: { 'a.png': Buffer.alloc(2 << 20), 'b.svg': 'a' } }),
  ).rejects.toMatchObject(limited)
  const images = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i + '.svg', '']))
  await expect(compile({ ...input, assets: images })).rejects.toMatchObject(limited)
  expect(cli).not.toHaveBeenCalled()
  await expect(compile(input)).resolves.toBeInstanceOf(Buffer)
  await expect(createTypstCompiler({ maxOutputBytes: 1 }).compile(input)).rejects.toMatchObject(
    limited,
  )
  expect(() => createTypstCompiler({ maxProcesses: 0 })).toThrow(TypstError)
  expect(await readdir(root)).toEqual([])
})

it('拒绝路径、可执行附件、拉包、动态源码和非 JSON 数据', async () => {
  const { compile } = createTypstCompiler()
  await expect(compile({ ...input, assets: { '../main.svg': '' } })).rejects.toMatchObject(failed)
  await expect(compile({ ...input, assets: { 'other.typ': '' } })).rejects.toMatchObject(failed)
  await expect(
    compile({ template: '#import "@preview/example:0.1.0"', data: {} }),
  ).rejects.toMatchObject(failed)
  await expect(compile({ template: '#include "data.json"', data: {} })).rejects.toMatchObject(
    failed,
  )
  await expect(compile({ template: '#eval(json("data.json"))', data: {} })).rejects.toMatchObject(
    failed,
  )
  await expect(compile({ ...input, data: 1n })).rejects.toMatchObject(failed)
  expect(cli).not.toHaveBeenCalled()
})

it.each([
  ['缺文件', '#image("missing.png")'],
  ['缺字', '缺字 😇'],
  ['字体不存在', '#set text(font: "Not Available")\n测试'],
  ['编译错误', '#panic(json("data.json").value)'],
])('%s 时拒绝交付，诊断不带业务原文', async (_, body) => {
  const task = createTypstCompiler().compile({ ...input, template: font + body })
  await expect(task).rejects.toMatchObject(failed)
  const error = await task.catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(TypstError)
  expect(error).not.toHaveProperty('cause')
  expect(JSON.stringify(error)).not.toContain('业务文本')
  expect(String(error)).not.toContain('业务文本')
  expect(cli).toHaveBeenCalledOnce()
  expect(await readdir(root)).toEqual([])
})

it('缺少中文字体时禁止启动', async () => {
  const { compile } = createTypstCompiler()
  vi.stubEnv('TYPST_FONT_DIR', tmpdir())
  await expect(compile(input)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  expect(cli).not.toHaveBeenCalled()
  expect(await readdir(root)).toEqual([])
})

it('编译器摘要不匹配时禁止启动', async () => {
  const { compile } = createTypstCompiler()
  const fake = join(tmpdir(), 'typst')
  await writeFile(fake, '无效的发布物', { mode: 0o700 })
  vi.stubEnv('TYPST_BIN_PATH', fake)
  await expect(compile(input)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  expect(cli).not.toHaveBeenCalled()
  expect(await readdir(root)).toEqual([])
})

it('只清理已退出实例的任务目录，保留活动实例及无关目录', async () => {
  await mkdir(root, { mode: 0o700 })
  const live = process.pid + '-Active'
  await mkdir(join(root, live))
  await mkdir(join(root, '2147483646-OldRun'))
  await mkdir(join(root, 'unrelated'))
  await createTypstCompiler().compile(input)
  expect((await readdir(root)).sort()).toEqual([live, 'unrelated'].sort())
})

it('模板不能读取任务根之外的文件', async () => {
  await mkdir(root, { mode: 0o700 })
  await writeFile(join(root, 'other.txt'), '任务外的正文')
  const { compile } = createTypstCompiler()
  await expect(
    compile({ ...input, template: font + '#read("../other.txt")' }),
  ).rejects.toMatchObject(failed)
  expect(cli).toHaveBeenCalledOnce()
  expect(await readdir(root)).toEqual(['other.txt'])
})

it('拒绝通过链接重定向临时目录', async () => {
  const other = join(tmpdir(), 'other')
  await mkdir(other, { mode: 0o700 })
  await symlink(other, root, 'junction')
  const { compile } = createTypstCompiler()
  await expect(compile(input)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  expect(cli).not.toHaveBeenCalled()
  expect(await readdir(other)).toEqual([])
})

it('排队满、主动取消和等待超时均不会启动新进程', async () => {
  const compiler = createTypstCompiler({ maxQueue: 1, queueTimeoutMs: 50 })
  const running = new AbortController()
  const waiting = new AbortController()
  const active = compiler.compile({ ...slow, signal: running.signal })
  try {
    const queued = compiler.compile({ ...input, signal: waiting.signal })
    await expect(compiler.compile(input)).rejects.toMatchObject({ code: 'BUSY' })
    waiting.abort('内部消息')
    await expect(queued).rejects.toMatchObject(aborted)
    await expect(compiler.compile(input)).rejects.toMatchObject({ code: 'BUSY' })
    await expect(compiler.compile({ ...input, signal: waiting.signal })).rejects.toMatchObject(
      aborted,
    )
    await vi.waitFor(() => expect(cli).toHaveBeenCalledOnce())
  } finally {
    running.abort()
    await expect(active).rejects.toMatchObject(aborted)
  }
  expect(await readdir(root)).toEqual([])
})

it('编译超时后等待进程退出再清理', async () => {
  const compiler = createTypstCompiler({ timeoutMs: 500 })
  await expect(compiler.compile(slow)).rejects.toMatchObject({ code: 'TIMEOUT' })
  expect(cli.mock.results[0]?.value.signalCode).toBeTruthy()
  expect(await readdir(root)).toEqual([])
})

it('断开请求时强制回收无法自行退出的进程，下一项随后取得名额', async () => {
  const compiler = createTypstCompiler()
  const cancel = new AbortController()
  const first = compiler.compile({ ...slow, signal: cancel.signal })
  const second = compiler.compile(input)
  const results = Promise.allSettled([first, second])
  try {
    await vi.waitFor(() => expect(cli).toHaveBeenCalledOnce())
    const child = cli.mock.results[0]!.value
    // 模拟首次终止信号未生效，随后仍调用真实 kill 并等待子进程关闭。
    const kill = vi.spyOn(child, 'kill').mockReturnValueOnce(true)
    cancel.abort()
    expect(await results).toMatchObject([
      { status: 'rejected', reason: aborted },
      { status: 'fulfilled', value: expect.any(Buffer) },
    ])
    expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    expect(child.signalCode).toBe('SIGKILL')
    expect(cli).toHaveBeenCalledTimes(2)
    expect(await readdir(root)).toEqual([])
  } finally {
    await compiler.close()
  }
})

it('关机中止全部活动进程和排队项，等待清理后拒绝新请求', async () => {
  const compiler = createTypstCompiler({ maxProcesses: 2 })
  const results = Promise.allSettled([
    compiler.compile(slow),
    compiler.compile(slow),
    compiler.compile(input),
  ])
  try {
    await vi.waitFor(() => expect(cli).toHaveBeenCalledTimes(2))
  } finally {
    await compiler.close()
  }
  expect(await readdir(root)).toEqual([])
  expect(await results).toMatchObject(
    Array(3).fill({ status: 'rejected', reason: { code: 'CLOSED' } }),
  )
  await expect(compiler.compile(input)).rejects.toMatchObject({ code: 'CLOSED' })
  expect(cli).toHaveBeenCalledTimes(2)
  await compiler.close()
})
