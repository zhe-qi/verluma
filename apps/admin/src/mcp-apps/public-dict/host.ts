import { App } from '@modelcontextprotocol/ext-apps'

type ToolResult = Awaited<ReturnType<App['callServerTool']>>

interface DictHostHandlers {
  onReady: () => void
  onConnectionFailure: () => void
  onToolInput: (code?: string) => void
  onToolResult: (result: ToolResult) => void
  onToolCancelled: () => void
}

function applyTheme(context?: { theme?: string }) {
  if (context?.theme === 'light' || context?.theme === 'dark') {
    document.documentElement.dataset.theme = context.theme
  }
}

export function connectDictHost(handlers: DictHostHandlers) {
  const app = new App({ name: 'Verluma 公开字典', version: '1.0.0' }, {}, { autoResize: false })
  let queriedFromApp = false
  let closed = false
  // 宿主只需根据内容调整 iframe 高度，宽度沿用宿主布局。
  const observer = new ResizeObserver(([entry]) => {
    if (!closed) {
      void app.sendSizeChanged({ height: Math.ceil(entry.contentRect.height) })
    }
  })
  const requestOptions = { timeout: 15_000 }

  app.ontoolinput = ({ arguments: args }) => {
    if (!queriedFromApp) {
      handlers.onToolInput(typeof args?.code === 'string' ? args.code : undefined)
    }
  }
  app.ontoolresult = (result) => {
    if (!queriedFromApp) {
      handlers.onToolResult(result)
    }
  }
  app.ontoolcancelled = () => {
    if (!queriedFromApp) {
      handlers.onToolCancelled()
    }
  }
  app.onhostcontextchanged = applyTheme
  app.onteardown = () => {
    observer.disconnect()
    return {}
  }

  void app
    .connect(undefined, requestOptions)
    .then(() => {
      if (closed) {
        return
      }
      applyTheme(app.getHostContext())
      observer.observe(document.body)
      handlers.onReady()
    })
    .catch(() => {
      if (!closed) {
        handlers.onConnectionFailure()
      }
    })

  return {
    query(code: string) {
      queriedFromApp = true
      return app.callServerTool({ name: 'dicts_getByCode', arguments: { code } }, requestOptions)
    },
    close() {
      closed = true
      observer.disconnect()
      void app.close()
    },
  }
}
