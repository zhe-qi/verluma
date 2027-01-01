import { crc32, inflateRawSync } from 'node:zlib'

import { SaxesParser } from 'saxes'

type Anchor =
  | { kind: 'paragraph'; paragraph: number }
  | { kind: 'slide'; slide: number; shape: number }

function ensure(value: unknown): asserts value {
  if (!value) {
    throw new Error('无法核对 Office 原件位置')
  }
}

// 仅在内存中读有限的 OOXML 部件。只支持普通 ZIP，不落盘、不解析外部关系。
function archive(input: Buffer) {
  const end = input.length - 22
  ensure(end > 0 && input.readUInt32LE(end) === 0x06054b50 && input.readUInt32LE(end + 4) === 0)
  const count = input.readUInt16LE(end + 10)
  let at = input.readUInt32LE(end + 16)
  ensure(count <= 2048 && at + input.readUInt32LE(end + 12) === end)
  const entries = new Map<string, Buffer>()
  let size = 0
  for (let i = 0; i < count; i++) {
    ensure(input.readUInt32LE(at) === 0x02014b50)
    const length = input.readUInt16LE(at + 28)
    const name = input.toString('utf8', at + 46, at + 46 + length)
    const local = input.readUInt32LE(at + 42)
    const method = input.readUInt16LE(at + 10)
    const compressed = input.readUInt32LE(at + 20)
    const raw = input.readUInt32LE(at + 24)
    size += raw
    ensure(size <= 32 * 1024 * 1024 && raw <= 8 * 1024 * 1024)
    ensure(!entries.has(name) && !/\\|\.\.|vbaProject|embeddings\/|media\//iu.test(name))
    ensure(input.readUInt32LE(local) === 0x04034b50 && !(input.readUInt16LE(at + 8) & 1))
    ensure(input.readUInt16LE(local + 8) === method && (method === 0 || method === 8))
    ensure(
      input.readUInt16LE(local + 26) === length &&
        input.toString('utf8', local + 30, local + 30 + length) === name,
    )
    const start = local + 30 + length + input.readUInt16LE(local + 28)
    ensure(start + compressed <= input.readUInt32LE(end + 16))
    const data = input.subarray(start, start + compressed)
    const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, raw) })
    ensure(bytes.length === raw && crc32(bytes) === input.readUInt32LE(at + 16))
    entries.set(name, bytes)
    at += 46 + length + input.readUInt16LE(at + 30) + input.readUInt16LE(at + 32)
  }
  ensure(at === end && entries.has('[Content_Types].xml'))
  let nodes = 0
  return (name: string) => {
    const data = entries.get(name)
    ensure(data)
    const root: Element = { name: '', attrs: {}, children: [], text: '' }
    const stack = [root]
    const parser = new SaxesParser()
    parser.on('doctype', () => ensure(false))
    parser.on('opentag', ({ name, attributes }) => {
      ensure(++nodes <= 120_000 && stack.length <= 64)
      ensure(
        !/^(?:w:(?:del|ins|sdt|vanish|fldSimple|fldChar|drawing|pict|object|altChunk|strike|dstrike|gridSpan|vMerge)|p:(?:pic|grpSp|oleObj)|a:(?:fld|blip)|mc:AlternateContent)$/u.test(
          name,
        ),
      )
      ensure(
        !['1', 'true'].includes(attributes['hidden'] ?? '') &&
          !['0', 'false'].includes(attributes['show'] ?? ''),
      )
      ensure(attributes['TargetMode'] !== 'External')
      const child: Element = { name, attrs: attributes, children: [], text: '' }
      stack.at(-1)!.children.push(child)
      stack.push(child)
    })
    parser.on('text', (text) => {
      stack.at(-1)!.text += text
    })
    parser.on('cdata', () => ensure(false))
    parser.on('closetag', () => {
      stack.pop()
    })
    parser.write(new TextDecoder('utf-8', { fatal: true }).decode(data)).close()
    return root
  }
}

interface Element {
  name: string
  attrs: Record<string, string | undefined>
  children: Element[]
  text: string
}

function find(node: Element, name: string): Element[] {
  return node.name === name ? [node] : node.children.flatMap((child) => find(child, name))
}

function one(node: Element, name: string) {
  const items = find(node, name)
  ensure(items.length === 1)
  return items[0]!
}

function content(node: Element): string {
  switch (node.name) {
    case 'w:t':
    case 'a:t':
      return node.text
    case 'w:tab':
      return '\t'
    case 'w:br':
    case 'a:br':
      return '\n'
    default:
      return node.children.map(content).join('')
  }
}

function table(node: Element, prefix: 'a' | 'w') {
  ensure(find(node, prefix + ':tbl').length === 1)
  return find(node, prefix + ':tr').map((row) =>
    find(row, prefix + ':tc').map((cell) =>
      find(cell, prefix + ':p')
        .map(content)
        .join('\n')
        .trim(),
    ),
  )
}

// 只用原件确定位置。正文或整张表在同一作用域内必须唯一，全部可见块都要被转换结果消费。
export function officeIndex(format: 'docx' | 'pptx', input: Buffer) {
  const xml = archive(input)
  const anchors = new Map<string, Anchor>()
  function add(anchor: Anchor, value: string | string[][]) {
    if (typeof value === 'string' && !value.trim()) {
      return
    }
    const key = JSON.stringify([anchor.kind === 'slide' ? anchor.slide : 0, value])
    ensure(!anchors.has(key))
    anchors.set(key, anchor)
  }
  let pages = 0
  if (format === 'docx') {
    const body = one(xml('word/document.xml'), 'w:body')
    let paragraph = 0
    for (const block of body.children) {
      if (block.name === 'w:sectPr') {
        continue
      }
      ensure(block.name === 'w:p' || block.name === 'w:tbl')
      add(
        { kind: 'paragraph', paragraph: ++paragraph },
        block.name === 'w:tbl' ? table(block, 'w') : content(block).trim(),
      )
    }
  } else {
    const ids = one(xml('ppt/presentation.xml'), 'p:sldIdLst').children
    ensure(ids.length > 0 && ids.length <= 256)
    const links = find(xml('ppt/_rels/presentation.xml.rels'), 'Relationship')
    const seen = new Set<string>()
    for (const id of ids) {
      const rel = id.attrs['r:id']
      const targets = links.filter((link) => link.attrs['Id'] === rel)
      const path = targets[0]?.attrs['Target']
      ensure(
        rel &&
          targets.length === 1 &&
          path &&
          /^slides\/slide\d+\.xml$/u.test(path) &&
          !seen.has(path),
      )
      seen.add(path)
      const tree = one(xml('ppt/' + path), 'p:spTree')
      const shapes = new Set<number>()
      const slide = ++pages
      for (const item of tree.children) {
        if (item.name === 'p:nvGrpSpPr' || item.name === 'p:grpSpPr') {
          continue
        }
        ensure(item.name === 'p:sp' || item.name === 'p:graphicFrame')
        const shape = Number(one(item, 'p:cNvPr').attrs['id'])
        ensure(Number.isSafeInteger(shape) && shape > 0 && !shapes.has(shape))
        shapes.add(shape)
        const anchor: Anchor = { kind: 'slide', slide, shape }
        if (item.name === 'p:graphicFrame') {
          add(anchor, table(item, 'a'))
        } else {
          for (const p of find(item, 'a:p')) {
            add(anchor, content(p).trim())
          }
        }
      }
    }
  }
  return {
    pages,
    take(page: number, value: string | string[][]) {
      const key = JSON.stringify([page, value])
      const anchor = anchors.get(key)
      ensure(anchor)
      anchors.delete(key)
      return anchor
    },
    complete: () => anchors.size === 0,
  }
}
