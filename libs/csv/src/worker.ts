import { parentPort, workerData, type MessagePort } from 'node:worker_threads'

import { check } from './frame.ts'
import {
  version,
  type Control,
  type Request,
  type Response,
  type Result,
  type WasmModule,
} from './protocol.ts'
import { instantiate, WasmTask } from './wasm.ts'

const invalid = { kind: 'error', reason: 'PROTOCOL_ERROR' } as const

function control({ v, id, seq, mode }: Omit<Control, 'mode'> & { mode: unknown }): Control {
  check(v === version && Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(seq) && seq > 0)
  check(mode === 'read' || mode === 'write')
  return { v, id, seq, mode }
}

function listen(port: MessagePort, module: WasmModule) {
  let initial: ReturnType<typeof instantiate> | undefined = instantiate(module)
  let task: WasmTask | undefined
  let previous: Control | undefined
  let failed = false

  function dispatch(request: Request): Result {
    if (request.op === 'start') {
      check(!task && request.seq === 1 && (!previous || previous.id < request.id))
      task = new WasmTask(initial ?? instantiate(module), request.mode, request.policy)
      initial = undefined
      return { kind: 'ack' }
    }
    check(
      task &&
        previous?.id === request.id &&
        previous.mode === request.mode &&
        previous.seq + 1 === request.seq,
    )
    return task.run(request)
  }

  port.on('message', (request: Request) => {
    let meta: Control | undefined
    let result: Result
    try {
      meta = control(request)
      check(!failed)
      result = dispatch(request)
    } catch {
      // 不回传原始请求、解析片段或异常内容。
      result = invalid
    }
    if (result.kind === 'done' || result.kind === 'error') {
      try {
        task?.close()
      } catch {
        result = invalid
      }
      task = undefined
    }
    if (meta) {
      previous = meta
      const response: Response = { ...meta, ...result }
      port.postMessage(response, result.kind === 'bytes' ? [result.bytes.buffer] : [])
    } else {
      port.postMessage({ v: version, ...invalid })
    }
    if (result.kind === 'error') {
      // 由主线程在收到错误后销毁，避免 exit 事件先于源清理覆盖原始错误码。
      failed = true
    }
  })
  port.postMessage({ v: version, kind: 'ready' })
}

if (parentPort) {
  try {
    listen(parentPort, workerData.module)
  } catch {
    parentPort.postMessage({ v: version, ...invalid })
    parentPort.close()
  }
}
