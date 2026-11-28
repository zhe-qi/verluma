import type { DictWithItems } from '@verluma/contract'

interface HostContext {
  theme?: string
}

interface ToolResult {
  isError?: boolean
  structuredContent?: DictWithItems
}

interface HostMessage {
  jsonrpc: string
  id?: number | string
  method?: string
  params?: HostContext & ToolResult & { arguments?: { code?: unknown } }
  result?: ToolResult & { hostContext?: HostContext }
  error?: unknown
}

interface DictHostHandlers {
  onReady: () => void
  onConnectionFailure: () => void
  onToolInput: (code?: string) => void
  onToolResult: (result?: ToolResult) => void
  onToolCancelled: () => void
}

function applyTheme(context?: HostContext) {
  if (context?.theme === 'light' || context?.theme === 'dark') {
    document.documentElement.dataset.theme = context.theme
  }
}

export function connectDictHost(handlers: DictHostHandlers) {
  const pending = new Map<
    number | string,
    {
      resolve: (result: HostMessage['result']) => void
      reject: (error: Error) => void
      timer: number
    }
  >()
  let nextId = 0
  let queriedFromApp = false
  let closed = false

  function send(message: object) {
    // 沙箱代理可能使用不透明来源。接收消息时以当前 iframe 的父窗口校验来源。
    window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*')
  }

  function request(method: string, params: object) {
    return new Promise<HostMessage['result']>((resolve, reject) => {
      const id = ++nextId
      const timer = window.setTimeout(() => {
        pending.delete(id)
        reject(new Error('宿主响应超时'))
      }, 15000)
      pending.set(id, { resolve, reject, timer })
      send({ id, method, params })
    })
  }

  const observer = new ResizeObserver(([entry]) => {
    send({
      method: 'ui/notifications/size-changed',
      params: { height: Math.ceil(entry.contentRect.height) },
    })
  })

  function receive(event: MessageEvent<HostMessage | null>) {
    const message = event.data
    if (event.source !== window.parent || message?.jsonrpc !== '2.0') {
      return
    }

    const { id, method, params, result, error } = message
    switch (method) {
      case 'ping':
        send({ id, result: {} })
        return
      case 'ui/resource-teardown':
        observer.disconnect()
        send({ id, result: {} })
        return
      case 'ui/notifications/host-context-changed':
        applyTheme(params)
        return
      case 'ui/notifications/tool-input':
        if (!queriedFromApp) {
          const code = params?.arguments?.code
          handlers.onToolInput(typeof code === 'string' ? code : undefined)
        }
        return
      case 'ui/notifications/tool-result':
        if (!queriedFromApp) {
          handlers.onToolResult(params)
        }
        return
      case 'ui/notifications/tool-cancelled':
        if (!queriedFromApp) {
          handlers.onToolCancelled()
        }
        return
      case undefined: {
        if (id === undefined) {
          return
        }
        const operation = pending.get(id)
        if (!operation) {
          return
        }
        pending.delete(id)
        window.clearTimeout(operation.timer)
        if (error) {
          operation.reject(new Error('宿主调用失败'))
        } else {
          operation.resolve(result)
        }
      }
    }
  }

  window.addEventListener('message', receive)
  void request('ui/initialize', {
    appInfo: { name: 'Verluma 公开字典', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: '2026-01-26',
  })
    .then((result) => {
      if (closed) {
        return
      }
      applyTheme(result?.hostContext)
      send({ method: 'ui/notifications/initialized' })
      handlers.onReady()
      observer.observe(document.body)
    })
    .catch(() => {
      if (!closed) {
        handlers.onConnectionFailure()
      }
    })

  return {
    query(code: string) {
      queriedFromApp = true
      return request('tools/call', { name: 'dicts_getByCode', arguments: { code } })
    },
    close() {
      closed = true
      window.removeEventListener('message', receive)
      observer.disconnect()
      for (const operation of pending.values()) {
        window.clearTimeout(operation.timer)
        operation.reject(new Error('宿主连接已关闭'))
      }
      pending.clear()
    },
  }
}
