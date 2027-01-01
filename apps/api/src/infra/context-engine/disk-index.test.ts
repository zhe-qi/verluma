import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { Context, Effect, Fiber } from 'effect'
import { expect, it, vi, type TestContext } from 'vitest'

import { openDiskIndex, type DiskIndex } from './disk-index.ts'

const key = (n: number) => n.toString(16).padStart(64, '0')
const request = { keys: [key(0), key(1)], query: '核验', limit: 2 }
const read = (positions: readonly number[]) => Effect.succeed(positions.map((i) => '\n片段' + i))
const recall = (disk: DiskIndex) => disk.recall(request, read)

// 在真实管道上运行最小协议对端。只记录编号、帧类型和大小，不读取外部资料或依赖 Rust 构建。
async function fixture(onTestFinished: TestContext['onTestFinished'], fault = '') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'context-index-'))
  const file = join(root, 'worker.mjs')
  const directory = join(root, 'index')
  const instances: DiskIndex[] = []
  onTestFinished(async () => {
    for (const instance of instances) {
      instance.close()
    }
    await rm(root, { force: true, recursive: true })
  })
  await writeFile(
    file,
    String.raw`#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Buffer } from 'node:buffer'
import process from 'node:process'

if(process.argv[2]!=='--index'||process.argv[3]!==process.cwd()||process.argv.length!==4||process.env.LAB_INDEX_TEST_SENTINEL){
  process.exit(3)
}
let known=new Set(), next, pending, active
for await (const line of createInterface({input:process.stdin})) {
  const {version,requestId,op,keys,query,limit,documents,positions}=JSON.parse(line)
  const bytes=Buffer.byteLength(line)+1
  if (version!==2 || bytes>8388608) process.exit(4)
  const reply={version,requestId}
  if(op==='prepare'){
    active=requestId
    next=new Set(keys)
    pending=keys.flatMap((k,i)=>known.has(k)?[]:[i])
    Object.assign(reply,{op:'missing',positions:pending,removed:[...known].filter(k=>!next.has(k)).length})
  }else if(requestId!==active){
    process.exit(5)
  }else if(op==='add'){
    if(documents.length!==positions.length||positions.length>128||positions.some(p=>pending.shift()!==p)){
      process.exit(6)
    }
    Object.assign(reply,{op:'accepted',count:positions.length})
  }else if(op==='search'&&query&&pending.length===0){
    known=next
    const hits=[...known].slice(0,limit).map((_,position)=>({score:3/(position+1),position}))
    Object.assign(reply,{op:'hits',hits})
  }else process.exit(7)
  appendFileSync('frames',JSON.stringify({op,requestId,pid:process.pid,bytes})+'\n')
  let encode=()=>JSON.stringify(reply)+'\n'
  ${fault}
  const output=encode()
  process.stdout.write(output.slice(0,7))
  process.stdout.write(output.slice(7))
}
`,
    { mode: 0o700 },
  )
  function open(timeout = 3000, dir = directory, program = file) {
    const disk = openDiskIndex(program, dir, timeout)
    instances.push(disk)
    return disk
  }
  async function frames() {
    const rows = await readFile(join(directory, 'frames'), 'utf8')
    return rows
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { op: string; requestId: string; pid: number; bytes: number },
      )
  }
  return { open, root, file, directory, frames }
}

it('单进程只按缺失位置回读，批次顺序、复用、换版和空集合清除可核对', async ({ onTestFinished }) => {
  const { open, directory, frames } = await fixture(onTestFinished)
  vi.stubEnv('LAB_INDEX_TEST_SENTINEL', '合成值')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const disk = open()
  const keys = Array.from({ length: 130 }, (_, i) => key(i))
  const reader = vi.fn<typeof read>(read)
  const first = await Effect.runPromise(disk.recall({ ...request, keys }, reader))
  expect(first).toEqual({
    added: 130,
    removed: 0,
    hits: [
      { position: 0, score: 3 },
      { position: 1, score: 1.5 },
    ],
  })
  expect((await lstat(directory)).mode & 0o777).toBe(0o700)
  const second = await Effect.runPromise(
    disk.recall({ ...request, keys: [key(129), key(145), key(2)] }, reader),
  )
  expect(second).toMatchObject({ added: 1, removed: 128 })
  expect(await Effect.runPromise(disk.recall({ ...request, keys: [] }, reader))).toEqual({
    hits: [],
    added: 0,
    removed: 3,
  })
  expect(reader.mock.calls).toEqual([
    [Array.from({ length: 128 }, (_, i) => i)],
    [[128, 129]],
    [[1]],
  ])
  const log = await frames()
  expect(log.map((row) => row.op)).toEqual([
    'prepare',
    'add',
    'add',
    'search',
    'prepare',
    'add',
    'search',
    'prepare',
    'search',
  ])
  expect(new Set(log.map((row) => row.pid)).size).toBe(1)
  expect(new Set(log.map((row) => row.requestId)).size).toBe(3)
  disk.close()
  await expect(Effect.runPromise(Effect.flip(recall(disk)))).resolves.toBe('unavailable')
})

it('转义后的多文档超过单行限制时拆包，不重复读取', async ({ onTestFinished }) => {
  const { open, frames } = await fixture(onTestFinished)
  const doc = '\n' + '\u0001'.repeat(710_000)
  const reader = vi.fn<typeof read>(() => Effect.succeed([doc, doc]))
  const result = await Effect.runPromise(open().recall(request, reader))
  expect(result.added).toBe(2)
  expect(reader).toHaveBeenCalledOnce()
  const sent = (await frames()).filter((row) => row.op === 'add')
  expect(sent).toHaveLength(2)
  expect(sent.every((row) => row.bytes <= 8 * 1024 * 1024)).toBe(true)
})

it.for([
  ['虚报删除数量', 'reply.removed=2'],
  ['等长但错误的补录位置', 'reply.positions=[0]'],
])('同一进程的后续增量与前次提交不符时不读正文，%s', async ([, fault], { onTestFinished }) => {
  const { open } = await fixture(onTestFinished, "if(op==='prepare'&&known.size) " + fault)
  const disk = open()
  await Effect.runPromise(recall(disk))
  const reader = vi.fn<typeof read>(read)
  const changed = { ...request, keys: [key(0), key(2)] }
  await expect(Effect.runPromise(Effect.flip(disk.recall(changed, reader)))).resolves.toBe(
    'unavailable',
  )
  expect(reader).not.toHaveBeenCalled()
  await expect(Effect.runPromise(disk.recall(changed, reader))).resolves.toMatchObject({ added: 2 })
})

it('目录原址重建后不复用原来的进程与清单', async ({ onTestFinished }) => {
  const { open, directory, root, frames } = await fixture(onTestFinished)
  const disk = open()
  await Effect.runPromise(recall(disk))
  const previous = await frames()
  await rename(directory, join(root, 'former'))
  await expect(Effect.runPromise(recall(disk))).resolves.toMatchObject({ added: 2 })
  expect((await frames())[0]!.pid).not.toBe(previous[0]!.pid)
})

it('拒绝截断字符、重复键、稀疏输入和无效预算，未处理任何批读', async ({ onTestFinished }) => {
  const { open, directory } = await fixture(onTestFinished)
  const disk = open()
  const reader = vi.fn<typeof read>(read)
  const bad = [
    { keys: [key(1), key(1)] },
    { keys: ['A'.repeat(64)] },
    { keys: ['0'.repeat(63)] },
    { keys: Array<string>(2) },
    { keys: Array<string>(65537).fill(key(1)) },
    { limit: 0 },
    { limit: 129 },
    { limit: 1.5 },
    { query: '' },
    { query: '\ud800' },
    { query: '🫧'.repeat(2049) },
    { deadline: Infinity },
  ]
  const errors = await Promise.all(
    bad.map((entry) =>
      Effect.runPromise(Effect.flip(disk.recall({ ...request, ...entry }, reader))),
    ),
  )
  expect(errors).toEqual(bad.map(() => 'unavailable'))
  await expect(
    Effect.runPromise(
      Effect.flip(disk.recall({ ...request, deadline: performance.now() }, reader)),
    ),
  ).resolves.toBe('budget')
  expect(reader).not.toHaveBeenCalled()
  await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('拒绝非私有目录、软链接、可共享写入的上级和缺失的中间目录', async ({ onTestFinished }) => {
  const { open, root, file, directory } = await fixture(onTestFinished)
  const disk = open()
  await Effect.runPromise(recall(disk))
  await chmod(directory, 0o750)
  await expect(Effect.runPromise(Effect.flip(recall(disk)))).resolves.toBe('unavailable')
  await chmod(directory, 0o700)
  const alias = join(root, 'alias')
  await symlink(directory, alias)
  const shared = join(root, 'shared')
  await mkdir(shared)
  await chmod(shared, 0o770)
  const bin = join(root, 'link')
  await symlink(file, bin)
  const requests = [
    open(2000, 'relative'),
    open(2000, alias),
    open(2000, join(alias, 'leaf')),
    open(2000, join(root, 'missing', 'leaf')),
    open(2000, join(shared, 'leaf')),
    open(2000, directory, bin),
  ]
  const results = await Promise.all(requests.map((d) => Effect.runPromise(Effect.flip(recall(d)))))
  expect(results).toEqual(requests.map(() => 'unavailable'))
  await expect(lstat(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(lstat(join(directory, 'leaf'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(Effect.runPromise(recall(disk))).resolves.toMatchObject({ added: 2 })
})

it('不吞掉回读的环境与原始错误，失败后重开空白进程', async ({ onTestFinished }) => {
  class Source extends Context.Service<Source, { marker: object }>()('test/index/Source') {}
  const { open, frames } = await fixture(onTestFinished)
  const disk = open()
  const marker = { tag: '读取失败' }
  const action = disk.recall(request, () =>
    Effect.gen(function* () {
      const source = yield* Source
      return yield* Effect.fail(source.marker)
    }),
  )
  const error = await Effect.runPromise(
    Effect.flip(action).pipe(Effect.provideService(Source, { marker })),
  )
  expect(error).toBe(marker)
  await expect(Effect.runPromise(recall(disk))).resolves.toMatchObject({ added: 2 })
  const log = await frames()
  expect(log.map((row) => row.op)).toEqual(['prepare', 'prepare', 'add', 'search'])
  expect(log[0]!.pid).not.toBe(log[1]!.pid)
})

it('争用立即拒绝，运行中断与关闭释放写者并中断批读', async ({ onTestFinished }) => {
  const { open } = await fixture(onTestFinished)
  const disk = open()
  const started = Promise.withResolvers<void>()
  const interrupted = vi.fn<() => void>()
  const waiting = () =>
    Effect.gen(function* () {
      started.resolve()
      return yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(interrupted)))
    })
  const fiber = Effect.runFork(disk.recall(request, waiting))
  await started.promise
  await expect(Effect.runPromise(Effect.flip(recall(disk)))).resolves.toBe('unavailable')
  await Effect.runPromise(Fiber.interrupt(fiber))
  expect(interrupted).toHaveBeenCalledOnce()
  await expect(Effect.runPromise(recall(disk))).resolves.toMatchObject({ added: 2 })
  const again = Promise.withResolvers<void>()
  const running = Effect.runPromise(
    Effect.flip(
      disk.recall({ ...request, keys: [key(6)] }, () => {
        again.resolve()
        return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(interrupted)))
      }),
    ),
  )
  await again.promise
  disk.close()
  await expect(running).resolves.toBe('unavailable')
  expect(interrupted).toHaveBeenCalledTimes(2)
})

it('截止时间覆盖批读，独立整轮超时覆盖不返回的对端', async ({ onTestFinished }) => {
  const { open } = await fixture(onTestFinished)
  const disk = open()
  await Effect.runPromise(disk.recall({ ...request, keys: [] }, read))
  const stopped = vi.fn<() => void>()
  const action = disk.recall({ ...request, deadline: performance.now() + 250 }, () =>
    Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(stopped))),
  )
  await expect(Effect.runPromise(Effect.flip(action))).resolves.toBe('timeout')
  expect(stopped).toHaveBeenCalledOnce()
  await expect(Effect.runPromise(recall(disk))).resolves.toMatchObject({ added: 2 })
  const silent = await fixture(onTestFinished, 'continue')
  await expect(Effect.runPromise(Effect.flip(recall(silent.open(120))))).resolves.toBe('timeout')
})

it('拒绝错误文档数量、缺少 LF、空正文、非法字符和超长 UTF-8 正文', async ({ onTestFinished }) => {
  const { open } = await fixture(onTestFinished)
  const disk = open()
  const rows = [
    [],
    ['\n片段'],
    ['\n有效', '无分隔符'],
    ['\n有效', '标题\n'],
    ['\n有效', '\n\ud800'],
    ['\n有效', '\n' + '界'.repeat(350000)],
    Array<string>(2),
  ]
  const errors = await Effect.runPromise(
    Effect.forEach(rows, (docs) => Effect.flip(disk.recall(request, () => Effect.succeed(docs)))),
  )
  expect(errors).toEqual(rows.map(() => 'unavailable'))
  await expect(Effect.runPromise(recall(disk))).resolves.toMatchObject({ added: 2 })
})

it.for([
  ['缺项编号乱序', "if(op==='prepare') reply.positions=[1,0]"],
  ['缺项编号重复', "if(op==='prepare') reply.positions=[0,0]"],
  ['缺项位置越界', "if(op==='prepare') reply.positions=[2]"],
  ['删除数量越界', "if(op==='prepare') reply.removed=65537"],
  ['缺项版本不符', 'reply.version=1'],
  ['请求编号错误', "reply.requestId='c0367ea1-b12c-4e34-bd7e-39812fa53da4'"],
  ['重名字段', `encode=()=>'{"version":1,'+JSON.stringify(reply).slice(1)+'\\n'`],
  ['额外字段', "reply.text='不应出现'"],
  ['一帧多行', `encode=()=>JSON.stringify(reply)+'\\n{}\\n'`],
  ['响应过大', `encode=()=>' '.repeat(540000)+'\\n'`],
  ['非法 UTF-8', `process.stdout.write(Buffer.from([255,10]));continue`],
  ['回执操作错误', "if(op==='add') reply.op='missing'"],
  ['回执数不符', "if(op==='add') reply.count=1"],
  ['命中越界', "if(op==='search') reply.hits[0].position=2"],
  ['命中重复', "if(op==='search') reply.hits[1].position=0"],
  ['命中数量超限', "if(op==='search') reply.hits.push(reply.hits[0])"],
  ['分数逆序', "if(op==='search') reply.hits.reverse()"],
  ['同分错序', "if(op==='search') reply.hits=[{position:1,score:1},{position:0,score:1}]"],
  ['分数为零', "if(op==='search') reply.hits[0].score=0"],
  ['分数非数值', "if(op==='search') reply.hits[0].score='NaN'"],
  ['意外退出', "if(op==='search') process.exit(1)"],
])('协议错误关闭并返回不可用，%s', async ([, change], { onTestFinished }) => {
  const { open } = await fixture(onTestFinished, change)
  await expect(Effect.runPromise(Effect.flip(recall(open())))).resolves.toBe('unavailable')
})
