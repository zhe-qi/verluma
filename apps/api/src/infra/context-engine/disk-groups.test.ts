import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { Effect } from 'effect'
import { expect, it, vi, type TestContext } from 'vitest'

import { openDiskIndex, type DiskGroup } from './disk-index.ts'

function group(id: number, count = 1): DiskGroup {
  return { key: id.toString(16).padStart(64, '0'), count }
}
const request = (groups: readonly DiskGroup[]) => ({ groups, query: '地铁', limit: 3 })
const read = (positions: readonly number[]) => Effect.succeed(positions.map((n) => '\n' + n))

// 测试对端只验证清单传输、连续块序、批读次数与进程句柄，不模拟 Tantivy 评分。
async function fixture(onTestFinished: TestContext['onTestFinished'], fault = '') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'context-groups-'))
  const program = join(root, 'server.mjs')
  const directory = join(root, 'index')
  await writeFile(
    program,
    String.raw`#!${process.execPath}
import { createInterface } from 'node:readline'
import process from 'node:process'
import { appendFileSync } from 'node:fs'
if(process.argv[2]!=='--index-v3'||process.argv[3]!==process.cwd()) process.exit(1)
const known=new Map(), views=new Map()
let active,requested,blocks,groups,start,pending,added,removed
for await(const line of createInterface({input:process.stdin})){
 const req=JSON.parse(line), {op,requestId,version}=req
 if(version!==3) process.exit(2)
 const out={version,requestId}
 if(op==='prepare'||op==='prune'){
   active=requestId
   requested=req.groups
   blocks=req.blocks
   pending=[]
   groups=start=added=removed=0
   if(req.reuse){
     const stored=views.get(req.reuse)
     if(!stored||stored.blocks!==blocks||stored.groups!==requested) process.exit(3)
     groups=requested
     start=blocks
     views.delete(req.reuse)
   }
   Object.assign(out,{op:'started',cached:!!req.reuse})
 }else if(requestId!==active)process.exit(4)
 else if(op==='groups'){
   if(req.first!==groups || pending.length || req.items.length>8192)process.exit(5)
   const positions=[]
   for(const item of req.items){
     if(!known.has(item.key)){
       positions.push(groups)
       known.set(item.key,item.count)
       for(let j=0;j<item.count;j++)pending.push(start+j)
     }else if(known.get(item.key)!==item.count)process.exit(6)
     start+=item.count
     groups++
   }
   Object.assign(out,{op:'missing',positions})
 }else if(op==='add'){
   if(!req.positions.length || req.positions.length>128 || req.positions.length!==req.documents.length)process.exit(7)
   for(const [i,p] of req.positions.entries()){
     if(pending.shift()!==p||req.documents[i]!=='\n'+p)process.exit(8)
     added++
   }
   Object.assign(out,{op:'accepted',count:req.positions.length})
 }else if(op==='warm'||op==='search'){
   if(requested!==groups||start!==blocks||pending.length)process.exit(9)
   if(views.size>=4)views.delete(views.keys().next().value)
   views.set(active,{blocks,groups})
   Object.assign(out,op==='warm'?{op:'warmed',added}:{op:'hits',added,hits:blocks?[{position:blocks-1,score:1}]:[]})
 }else if(op==='keys'){
   if(req.first!==groups || req.keys.length>8192)process.exit(10)
   groups+=req.keys.length
   for(const key of req.keys){
     removed+=known.get(key)??0
     known.delete(key)
   }
   Object.assign(out,{op:'accepted',count:req.keys.length})
 }else if(op==='commit'){
   if(requested!==groups)process.exit(11)
   views.clear()
   Object.assign(out,{op:'pruned',removed})
 }else process.exit(12)
 appendFileSync('events',JSON.stringify({op,first:req.first,count:req.positions?.length,cached:out.cached})+'\n')
 ${fault}
 process.stdout.write(JSON.stringify(out)+'\n')
}
`,
    { mode: 0o700 },
  )
  const disk = openDiskIndex(program, directory, 6000)
  onTestFinished(async () => {
    disk.close()
    await rm(root, { recursive: true, force: true })
  })
  async function events() {
    const text = await readFile(join(directory, 'events'), 'utf8')
    return text
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { op: string; cached?: boolean; count?: number; first?: number },
      )
  }
  return { disk, events }
}

it('预热不查词，交替权限不驱逐；顺序变化重置位置，显式清理只删指定组', async ({
  onTestFinished,
}) => {
  const { disk, events } = await fixture(onTestFinished)
  const readBatch = vi.fn<typeof read>(read)
  const a = group(1, 2),
    b = group(2, 1),
    c = group(3, 3)
  const first = await Effect.runPromise(disk.warm({ groups: [a, b] }, readBatch))
  expect(first).toEqual({ added: 3, removed: 0 })
  const recall = (groups: DiskGroup[]) => Effect.runPromise(disk.recall(request(groups), readBatch))
  expect(await recall([b, c])).toEqual({ added: 3, removed: 0, hits: [{ position: 3, score: 1 }] })
  expect(await recall([a, b])).toEqual({ added: 0, removed: 0, hits: [{ position: 2, score: 1 }] })
  expect(await recall([b, a])).toMatchObject({ added: 0, removed: 0 })
  expect(await recall([b, c])).toMatchObject({ added: 0, removed: 0 })
  expect(await recall([])).toEqual({ hits: [], added: 0, removed: 0 })
  expect(await Effect.runPromise(disk.prune([a.key, group(99).key]))).toEqual({ removed: 2 })
  expect(await recall([b, a])).toMatchObject({ added: 2, removed: 0 })
  expect(await recall([b, c])).toMatchObject({ added: 0, removed: 0 })
  expect(readBatch.mock.calls).toEqual([[[0, 1, 2]], [[1, 2, 3]], [[1, 2]]])
  const sent = await events()
  expect(sent.slice(0, 4).map((e) => e.op)).toEqual(['prepare', 'groups', 'add', 'warm'])
  expect(sent.filter((e) => e.op === 'prepare').map((e) => e.cached)).toEqual([
    false,
    false,
    true,
    false,
    true,
    false,
    false,
    false,
  ])
})

it('跨清单帧、组边界和 128 块批次的全局位置连续且不漏读', async ({ onTestFinished }) => {
  const { disk, events } = await fixture(onTestFinished)
  const groups = Array.from({ length: 8193 }, (_, i) => group(i, i === 0 ? 130 : 1))
  const indices: number[] = []
  const result = await Effect.runPromise(
    disk.recall(request(groups), (positions) => {
      indices.push(...positions)
      return read(positions)
    }),
  )
  expect(result).toEqual({ added: 8322, removed: 0, hits: [{ position: 8321, score: 1 }] })
  expect(indices).toEqual(Array.from({ length: 8322 }, (_, i) => i))
  expect(await Effect.runPromise(disk.prune(groups.map((g) => g.key)))).toEqual({ removed: 8322 })
  const log = await events()
  expect(log.filter((e) => e.op === 'groups').map((e) => e.first)).toEqual([0, 8192])
  expect(log.filter((e) => e.op === 'keys').map((e) => e.first)).toEqual([0, 8192])
  expect(log.filter((e) => e.op === 'add').every((e) => e.count! <= 128)).toBe(true)
})

it('四个清单句柄按最近使用顺序淘汰，旧构建保留并避免回读', async ({ onTestFinished }) => {
  const { disk, events } = await fixture(onTestFinished)
  const reader = vi.fn<typeof read>(read)
  await Effect.runPromise(
    Effect.forEach([1, 2, 3, 4, 1, 5, 2, 1], (id) => disk.warm({ groups: [group(id)] }, reader)),
  )
  expect(reader).toHaveBeenCalledTimes(5)
  const log = await events()
  expect(log.filter((e) => e.op === 'prepare').map((e) => e.cached)).toEqual([
    false,
    false,
    false,
    false,
    true,
    false,
    false,
    true,
  ])
})

it('重用条件绑定块数；相同键改写块数须重新核对并失败', async ({ onTestFinished }) => {
  const { disk } = await fixture(onTestFinished)
  await Effect.runPromise(disk.warm({ groups: [group(1, 3), group(2, 4)] }, read))
  const wrong = disk.recall(request([group(1, 4), group(2, 3)]), read)
  await expect(Effect.runPromise(Effect.flip(wrong))).resolves.toBe('unavailable')
})

it('拒绝缺组、非法键、重复及超限，跨轮中断保留回读错误', async ({ onTestFinished }) => {
  const { disk } = await fixture(onTestFinished)
  const bad = [
    [group(1), group(1)],
    [group(1, 0)],
    [group(1, 1.5)],
    [group(1, 1 << 24), group(2)],
    [{ key: 'A'.repeat(64), count: 2 }],
    [{ ...group(3), extra: 1 }],
    Array<DiskGroup>(1),
    Array<DiskGroup>((1 << 20) + 1),
  ]
  const unused = vi.fn<typeof read>(read)
  const failures = await Effect.runPromise(
    Effect.forEach(bad, (groups) => Effect.flip(disk.warm({ groups }, unused))),
  )
  expect(failures).toEqual(bad.map(() => 'unavailable'))
  await expect(
    Effect.runPromise(Effect.flip(disk.prune([group(1).key, group(1).key]))),
  ).resolves.toBe('unavailable')
  await expect(
    Effect.runPromise(
      Effect.flip(disk.warm({ groups: [group(2)], deadline: performance.now() }, unused)),
    ),
  ).resolves.toBe('budget')
  expect(unused).not.toHaveBeenCalled()
  const marker = { type: '业务拒绝' }
  const failed = disk.warm({ groups: [group(2)] }, () => Effect.fail(marker))
  await expect(Effect.runPromise(Effect.flip(failed))).resolves.toBe(marker)
  await expect(Effect.runPromise(disk.warm({ groups: [group(2)] }, read))).resolves.toEqual({
    added: 1,
    removed: 0,
  })
})

it.for([
  ['谎报缓存命中', "if(op==='prepare') out.cached=true"],
  ['组序越界', "if(op==='groups') out.positions=[1]"],
  ['重复缺组', "if(op==='groups') out.positions=[0,0]"],
  ['补录数不符', "if(op==='search') out.added=0"],
  ['超出可见块范围', "if(op==='search') out.hits[0].position=2"],
  ['未约定字段', "if(op==='search') out.dump='不允许的字段'"],
])('分组异常不交付排名，%s', async ([, fault], { onTestFinished }) => {
  const { disk } = await fixture(onTestFinished, fault)
  await expect(
    Effect.runPromise(Effect.flip(disk.recall(request([group(1, 2)]), read))),
  ).resolves.toBe('unavailable')
})
