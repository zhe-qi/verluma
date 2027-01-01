import { readFile } from 'node:fs/promises'

// 服务端不依赖 DOM 类型。只接入本模块的固定缓冲区 ABI，不向 WASM 开放系统调用。
interface Core {
  memory: { buffer: ArrayBuffer }
  input(): number
  output(): number
  segment(size: number): number
}

export async function loadJieba(path: string): Promise<(text: string) => string[]> {
  const { WebAssembly } = globalThis as typeof globalThis & {
    WebAssembly: {
      instantiate(
        bytes: Uint8Array,
        imports: Record<string, Record<string, () => never>>,
      ): Promise<{ instance: { exports: Core } }>
    }
  }
  // jieba-rs 的 TokenizeMode 派生了 wasm-bindgen 元数据。裸接口不应调用它。
  const unsupported = (): never => {
    throw new Error('分词组件不支持外部调用')
  }
  const {
    instance: { exports: core },
  } = await WebAssembly.instantiate(await readFile(path), {
    __wbindgen_placeholder__: { __wbindgen_describe: unsupported },
    __wbindgen_externref_xform__: {
      __wbindgen_externref_statics_end: unsupported,
      __wbindgen_externref_table_set_null: unsupported,
      __wbindgen_externref_table_grow: unsupported,
    },
  })
  const segment = (text: string) => {
    const input = Buffer.from(text)
    if (input.length > 16384) {
      throw new Error('分词输入过长')
    }
    const ptr = core.input()
    Buffer.from(core.memory.buffer, ptr, input.length).set(input)
    const size = core.segment(input.length)
    const output = Buffer.from(core.memory.buffer, core.output(), size)
    const words = output.toString('utf8')
    output.fill(0)
    return words ? words.split('\n') : []
  }
  if (!segment('中文分词').includes('中文')) {
    throw new Error('分词组件自检失败')
  }
  return segment
}
