import { EventEmitter, getEventListeners } from 'node:events'
import { resolve } from 'node:path'

import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import { localEmbeddings } from './embeddings.ts'

const spawn = vi.hoisted(() => vi.fn<(file: string, args: string[], options: object) => Worker>())
vi.mock('node:child_process', () => ({ spawn }))

const config = { python: resolve('python'), script: resolve('embed.py'), models: resolve('models') }
const signal = new AbortController().signal
const version = 'v1-999a17ff4e1105e394725c1acaa562b1c5add78ed6c01d6b10e401a0efdd227d'
const model = 'Xenova/bge-small-zh-v1.5'
const vector = (axis: number) => Array.from({ length: 512 }, (_, i) => Number(i === axis))

interface Request {
  requestId: string
  purpose: 'document' | 'query'
  texts: string[]
}

// 在管道边界替身模拟拥塞、碎片、进程退出和错误帧。常规单测无需 Python 或权重。
class Worker extends EventEmitter {
  requests: Request[] = []
  stdin = Object.assign(new EventEmitter(), {
    write: (input: string) => {
      if (!input.endsWith('\n')) {
        throw new Error('缺少帧分隔符')
      }
      this.requests.push(JSON.parse(input))
      return false
    },
  })
  stdout = new EventEmitter()
  kill = vi.fn<(signal: string) => void>()

  reply(axis = 0) {
    const request = this.requests.at(-1)!
    return {
      version: 1,
      requestId: request.requestId,
      model,
      modelVersion: version,
      rows: request.texts.map((_, index) => ({
        index,
        tokens: request.purpose === 'query' ? 25 : 6,
        truncated: false,
        vector: vector(axis + index),
      })),
    }
  }

  write(data: unknown) {
    const line = Buffer.from(JSON.stringify(data) + '\n')
    this.stdout.emit('data', line.subarray(0, 19))
    this.stdout.emit('data', line.subarray(19))
  }
}

function setup(options: Partial<Parameters<typeof localEmbeddings>[0]> = {}) {
  const workers: Worker[] = []
  spawn.mockImplementation(() => {
    const worker = new Worker()
    workers.push(worker)
    return worker
  })
  const provider = localEmbeddings({ ...config, ...options })
  onTestFinished(provider.close)
  return { provider, workers }
}

afterEach(() => {
  vi.useRealTimers()
  spawn.mockReset()
})

it('固定模型和分词口径，按需启动进程，只传部署参数和禁用遥测标志', async () => {
  const { provider, workers } = setup()
  expect(provider).toMatchObject({
    model,
    version,
    dimensions: 512,
    normalization: 'l2',
    batchSize: 16,
  })
  expect(Object.isFrozen(provider)).toBe(true)
  expect(spawn).not.toHaveBeenCalled()
  const work = provider.embed('document', ['内部材料'], signal)
  expect(spawn).toHaveBeenCalledWith(
    config.python,
    ['-I', '-B', config.script, config.models, '1'],
    {
      env: { ORT_DISABLE_TELEMETRY: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  )
  const worker = workers[0]!
  expect(worker.requests).toEqual([
    {
      version: 1,
      requestId: expect.any(String),
      modelVersion: version,
      purpose: 'document',
      texts: ['内部材料'],
    },
  ])
  worker.write(worker.reply())
  await expect(work).resolves.toEqual({
    vectors: [vector(0)],
    tokens: 6,
    truncated: 0,
    elapsedMs: expect.any(Number),
    costCny: '0',
  })
  expect(getEventListeners(signal, 'abort')).toHaveLength(0)
})

it('拒绝相对路径、非法配置、空槽和超限输入，取消原因不透传', async () => {
  for (const invalid of [
    { python: 'python' },
    { script: 'embed.py' },
    { models: 'models' },
    { script: '/x\0y' },
    { batchSize: 0 },
    { batchSize: 65 },
    { threads: 0 },
    { threads: 5 },
    { timeoutMs: 0 },
    { timeoutMs: 1.5 },
    { timeoutMs: 120001 },
    { extra: '私密配置' },
  ]) {
    expect(() => localEmbeddings({ ...config, ...invalid })).toThrow(/^本机嵌入配置无效/)
  }
  const { provider } = setup()
  await Promise.all(
    [
      [],
      [''],
      [' \t'],
      ['\ud800'],
      ['a\0b'],
      Array<string>(1),
      ['中'.repeat(349526)],
      Array<string>(65).fill('测'),
    ].map((texts) => expect(provider.embed('document', texts, signal)).rejects.toThrow(/无效/)),
  )
  await expect(provider.embed('query', ['原文'], AbortSignal.abort('私密原因'))).rejects.toThrow(
    /^本机嵌入已取消$/,
  )
  expect(spawn).not.toHaveBeenCalled()
})

it('长页分批时查询可轮转，顺序、计量、截断和输入快照逐次隔离', async () => {
  const { provider, workers } = setup({ batchSize: 2 })
  const texts = ['甲', '乙', '丙']
  const doc = provider.embed('document', texts, signal)
  const query = provider.embed('query', ['查询'], signal)
  texts[2] = '被修改'
  const worker = workers[0]!
  expect(worker.requests).toHaveLength(1)
  const first = worker.reply()
  Object.assign(first.rows[1]!, { tokens: 512, truncated: true })
  worker.write(first)
  expect(worker.requests[1]).toMatchObject({ purpose: 'query', texts: ['查询'] })
  worker.write(worker.reply(3))
  expect(worker.requests[2]).toMatchObject({ purpose: 'document', texts: ['丙'] })
  worker.write(worker.reply(2))
  await expect(query).resolves.toMatchObject({ vectors: [vector(3)], tokens: 25, truncated: 0 })
  await expect(doc).resolves.toMatchObject({
    vectors: [vector(0), vector(1), vector(2)],
    tokens: 524,
    truncated: 1,
  })
  expect(new Set(worker.requests.map((r) => r.requestId))).toHaveLength(3)
  expect(spawn).toHaveBeenCalledOnce()
})

it('按 UTF-8 字节拆页并接受恰好 1 MiB 的文本', async () => {
  const { provider, workers } = setup({ batchSize: 64 })
  const work = provider.embed('document', ['中'.repeat(349525) + 'x', '另起一页'], signal)
  const worker = workers[0]!
  expect(worker.requests[0]!.texts).toHaveLength(1)
  worker.write(worker.reply())
  expect(worker.requests[1]!.texts).toEqual(['另起一页'])
  worker.write(worker.reply(1))
  await expect(work).resolves.toMatchObject({ vectors: [vector(0), vector(1)] })
})

it('默认每页最多 16 条，64 条上界保留所有项和原顺序', async () => {
  const { provider, workers } = setup()
  const texts = Array.from({ length: 64 }, (_, i) => '第' + i + '段')
  const work = provider.embed('document', texts, signal)
  const worker = workers[0]!
  for (const offset of [0, 16, 32, 48]) {
    expect(worker.requests.at(-1)!.texts).toEqual(texts.slice(offset, offset + 16))
    worker.write(worker.reply(offset))
  }
  const result = await work
  expect(worker.requests).toHaveLength(4)
  expect(result.vectors.map((v) => v.indexOf(1))).toEqual(Array.from({ length: 64 }, (_, i) => i))
  expect(result.tokens).toBe(384)
})

it.each([
  '版本',
  '模型',
  '摘要',
  '串读',
  '重复行号',
  '乱序',
  '缺行',
  '额外行',
  '维度',
  '非数',
  '零向量',
  '未归一化',
  '词元越界',
  '词元小数',
  '缺指令',
  '截断伪报',
  '附加正文',
  '非法 JSON',
  '多帧',
  '超限',
  '非 UTF-8',
])('丢弃整页并中止异常进程，不回显内容或异常细节（%s）', async (fault) => {
  const { provider, workers } = setup()
  const work = provider.embed('query', ['私密原文', '另一项'], signal)
  const worker = workers[0]!
  const result = worker.reply()
  const item = result.rows[1]!
  switch (fault) {
    case '版本':
      result.version = 2
      break
    case '模型':
      result.model = '任意模型'
      break
    case '摘要':
      result.modelVersion += '0'
      break
    case '串读':
      result.requestId = '另一请求'
      break
    case '重复行号':
      item.index = 0
      break
    case '乱序':
      result.rows.reverse()
      break
    case '缺行':
      result.rows.pop()
      break
    case '额外行':
      result.rows.push(item)
      break
    case '维度':
      item.vector.pop()
      break
    case '非数':
      item.vector[1] = Number.NaN
      break
    case '零向量':
      item.vector.fill(0)
      break
    case '未归一化':
      item.vector[1] = 0.8
      break
    case '词元越界':
      item.tokens = 513
      break
    case '词元小数':
      item.tokens = 21.5
      break
    case '缺指令':
      item.tokens = 4
      break
    case '截断伪报':
      item.truncated = true
      break
    case '附加正文':
      Object.assign(result, { text: '私密原文' })
      break
  }
  const malformed: Record<string, Buffer | undefined> = {
    '非法 JSON': Buffer.from('私密原文\n'),
    多帧: Buffer.from(JSON.stringify(result) + '\n{}\n'),
    超限: Buffer.alloc(34_000),
    '非 UTF-8': Buffer.from([255, 10]),
  }
  const raw = malformed[fault]
  if (raw) {
    worker.stdout.emit('data', raw)
  } else {
    worker.write(result)
  }
  await expect(work).rejects.toThrow(fault === '超限' ? /^本机嵌入响应超限$/ : /^本机嵌入响应无效$/)
  expect(worker.kill).toHaveBeenCalledWith('SIGKILL')
})

it('撤掉排队项不中断当前批，取消运行项后等旧进程回收再启动，迟到响应无效', async () => {
  const { provider, workers } = setup()
  const first = new AbortController()
  const second = new AbortController()
  const active = provider.embed('document', ['运行中'], first.signal)
  const queued = provider.embed('query', ['排队中'], second.signal)
  const next = provider.embed('query', ['保留'], signal)
  const worker = workers[0]!
  second.abort()
  await expect(queued).rejects.toThrow('已取消')
  expect(worker.kill).not.toHaveBeenCalled()
  first.abort(new Error('内部原因'))
  await expect(active).rejects.toThrow(/^本机嵌入已取消$/)
  worker.write(worker.reply())
  expect(spawn).toHaveBeenCalledOnce()
  worker.emit('close')
  const replacement = workers[1]!
  expect(replacement.requests[0]!.texts).toEqual(['保留'])
  worker.write(worker.reply())
  worker.stdin.emit('error', new Error('旧进程错误'))
  expect(replacement.kill).not.toHaveBeenCalled()
  replacement.write(replacement.reply(2))
  await expect(next).resolves.toMatchObject({ vectors: [vector(2)] })
})

it('启动同步抛错时不泄露路径或占用槽位，下一次调用可以重新启动', async () => {
  const { provider, workers } = setup()
  spawn.mockImplementationOnce(() => {
    throw new Error('内部路径')
  })
  await expect(provider.embed('query', ['问题'], signal)).rejects.toThrow(/^本机嵌入进程不可用$/)
  const retry = provider.embed('query', ['新问题'], signal)
  workers[0]!.write(workers[0]!.reply())
  await expect(retry).resolves.toMatchObject({ tokens: 25 })
})

it('整次时限包含排队和前页耗时，中途超时不交付首批，空闲进程定时关闭', async () => {
  vi.useFakeTimers()
  const { provider, workers } = setup({ batchSize: 1, timeoutMs: 100 })
  const work = provider.embed('document', ['第一项', '第二项'], signal)
  const worker = workers[0]!
  vi.advanceTimersByTime(80)
  worker.write(worker.reply())
  expect(worker.requests).toHaveLength(2)
  vi.advanceTimersByTime(20)
  await expect(work).rejects.toThrow('超时')
  expect(worker.kill).toHaveBeenCalledOnce()
  const queued = provider.embed('query', ['仍在排队'], signal)
  vi.advanceTimersByTime(100)
  await expect(queued).rejects.toThrow('超时')
  worker.emit('close')
  const next = provider.embed('query', ['重试'], signal)
  const replacement = workers[1]!
  vi.advanceTimersByTime(6)
  replacement.write(replacement.reply())
  await expect(next).resolves.toMatchObject({ elapsedMs: 6 })
  vi.advanceTimersByTime(60_000)
  expect(replacement.kill).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('队列有界，关闭拒绝所有在途、等待和后来请求，重复关闭安全', async () => {
  const { provider, workers } = setup()
  const calls = Array.from({ length: 16 }, () =>
    provider.embed('query', ['问题'], new AbortController().signal),
  )
  await expect(provider.embed('query', ['溢出'], signal)).rejects.toThrow('资源忙')
  provider.close()
  provider.close()
  await Promise.all(calls.map((p) => expect(p).rejects.toThrow('已关闭')))
  await expect(provider.embed('query', ['新请求'], signal)).rejects.toThrow('已关闭')
  expect(spawn).toHaveBeenCalledOnce()
  expect(workers[0]!.kill).toHaveBeenCalledOnce()
})

it.each(['spawn', 'stdin', 'stdout', 'close'])(
  '进程或管道错误可恢复且不透传路径（%s）',
  async (fault) => {
    const { provider, workers } = setup()
    const work = provider.embed('document', ['原文'], signal)
    const worker = workers[0]!
    if (fault !== 'close') {
      const target = fault === 'stdin' || fault === 'stdout' ? worker[fault] : worker
      target.emit('error', new Error('私密路径'))
    }
    worker.emit('close')
    await expect(work).rejects.toThrow(/^本机嵌入进程不可用$/)
    const retry = provider.embed('document', ['重试'], signal)
    workers[1]!.write(workers[1]!.reply())
    await expect(retry).resolves.toMatchObject({ vectors: [vector(0)] })
  },
)
