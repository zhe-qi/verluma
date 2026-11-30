import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'

import { DictWithItemsSchema, type DictWithItems } from '@verluma/contract'

import { connectDictHost } from './host.ts'

import css from './public-dict.css?inline'

type Connection = 'connecting' | 'ready' | 'querying' | 'failed'
type QueryResult = Awaited<ReturnType<ReturnType<typeof connectDictHost>['query']>>

function PublicDict() {
  const [connection, setConnection] = useState<Connection>('connecting')
  const [code, setCode] = useState('')
  const [status, setStatus] = useState('正在连接宿主…')
  const [dict, setDict] = useState<DictWithItems>()
  const hostRef = useRef<ReturnType<typeof connectDictHost>>(null)

  const clearResult = useCallback((message: string) => {
    setDict(undefined)
    setStatus(message)
  }, [])

  const showResult = useCallback(
    (result?: QueryResult) => {
      const parsed = DictWithItemsSchema.safeParse(result?.structuredContent)
      if (result?.isError || !parsed.success) {
        clearResult('查询失败。请确认字典已启用且公开后重试。')
        return
      }

      const data = parsed.data
      setDict(data)
      setCode(data.code)
      setStatus(data.items.length === 0 ? '暂无启用的字典项' : `共 ${data.items.length} 项`)
    },
    [clearResult],
  )

  useEffect(() => {
    const host = connectDictHost({
      onReady() {
        setConnection('ready')
        setStatus('输入编码查询公开字典')
      },
      onConnectionFailure() {
        setConnection('failed')
        setStatus('无法连接 MCP 宿主')
      },
      onToolInput(value) {
        if (value !== undefined) {
          setCode(value)
        }
        clearResult('查询中…')
      },
      onToolResult: showResult,
      onToolCancelled: () => clearResult('查询已取消'),
    })
    hostRef.current = host
    return () => {
      hostRef.current = null
      host.close()
    }
  }, [clearResult, showResult])

  async function queryDict() {
    const value = code.trim()
    const host = hostRef.current
    if (!value || connection !== 'ready' || !host) {
      return
    }

    setConnection('querying')
    clearResult('查询中…')
    try {
      showResult(await host.query(value))
    } catch {
      clearResult('宿主未能完成查询，请重试。')
    } finally {
      setConnection('ready')
    }
  }

  return (
    <main>
      <h1>{dict?.name ?? '公开字典'}</h1>
      <div>
        <label htmlFor="code">字典编码</label>
        <div className="controls">
          <input
            id="code"
            required
            autoComplete="off"
            spellCheck={false}
            readOnly={connection === 'querying'}
            value={code}
            onChange={(event) => setCode(event.currentTarget.value)}
            onKeyDown={(event) => {
              // 交互只走消息通道，宿主沙箱无需授予表单提交权限。
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void queryDict()
              }
            }}
          />
          <button type="button" disabled={connection !== 'ready'} onClick={() => void queryDict()}>
            查询
          </button>
        </div>
      </div>
      <p role="status">{status}</p>
      {dict && dict.items.length > 0 && (
        <div className="items">
          <table aria-label="字典项">
            <thead>
              <tr>
                <th scope="col">名称</th>
                <th scope="col">值</th>
                <th scope="col">默认</th>
              </tr>
            </thead>
            <tbody>
              {dict.items.map((item) => (
                <tr key={item.value}>
                  <td>{item.label}</td>
                  <td>{item.value}</td>
                  <td>{item.isDefault ? '是' : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  )
}

export function mountPublicDict(container: HTMLElement) {
  const style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  const root = createRoot(container)
  root.render(<PublicDict />)
  return () => {
    root.unmount()
    style.remove()
  }
}

const container = document.getElementById('public-dict')
if (container) {
  mountPublicDict(container)
}
