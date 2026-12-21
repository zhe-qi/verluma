import { Button, buttonVariants } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { applyServerError } from '@/lib/error-handler'
import { m } from '@/paraglide/messages.js'
import { Download, ExternalLink, FileText, LoaderCircle, Printer, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const errorEnvelope = z.object({ message: z.string(), code: z.string(), traceId: z.string() })

async function readPdf(response: Response) {
  if (!response.ok) {
    const envelope = errorEnvelope.safeParse(await response.json().catch(() => null))
    throw Object.assign(new Error(m.printing_failed()), {
      // 项目信封提供队列、超时等具体提示，非业务响应沿用通用状态码提示。
      status: envelope.success ? undefined : response.status,
      traceId: response.headers.get('x-trace-id'),
      ...envelope.data,
    })
  }
  if (response.headers.get('content-type')?.split(';')[0] !== 'application/pdf') {
    throw new Error(m.printing_failed())
  }
  const blob = await response.blob()
  if (!blob.size) {
    throw new Error(m.printing_failed())
  }
  return blob
}

interface PdfPreviewProps {
  title: string
  description: string
  filename: string
  disabled?: boolean
  request: (signal: AbortSignal) => Promise<Response>
}

type Preview =
  | { url: string; loaded: boolean; openingTab: () => void }
  | { error: string }
  | 'loading'

export function PdfPreviewButton({
  title,
  description,
  filename,
  disabled,
  request,
}: PdfPreviewProps) {
  const frame = useRef<HTMLIFrameElement>(null)
  const active = useRef<AbortController | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)

  useEffect(() => () => active.current?.abort(), [])

  function close() {
    active.current?.abort()
    active.current = null
    setPreview(null)
  }

  async function generate() {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setPreview('loading')
    try {
      const blob = await readPdf(await request(signal))
      if (signal.aborted) {
        return
      }
      const url = URL.createObjectURL(blob)
      let openingTab = false
      signal.addEventListener(
        'abort',
        () => {
          // 点击新窗口后立即关闭面板，也给浏览器留出完成导航的时间。
          if (openingTab) {
            setTimeout(() => URL.revokeObjectURL(url), 30_000)
          } else {
            URL.revokeObjectURL(url)
          }
        },
        { once: true },
      )
      setPreview({
        url,
        loaded: false,
        openingTab: () => {
          openingTab = true
        },
      })
    } catch (error) {
      if (!signal.aborted) {
        setPreview({ error: applyServerError(error).message })
      }
    }
  }

  function print() {
    const viewer = frame.current?.contentWindow
    if (!viewer) {
      toast.error(m.printing_fallback())
      return
    }
    try {
      viewer.print()
    } catch {
      // 部分浏览器禁止控制内嵌 PDF 查看器，仍可在新窗口中使用原生打印。
      toast.error(m.printing_fallback())
    }
  }

  const document = preview && preview !== 'loading' && 'url' in preview ? preview : null
  return (
    <>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => void generate()}>
        <FileText />
        {m.printing_preview()}
      </Button>
      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) {
            close()
          }
        }}
      >
        <DialogContent className="flex h-[90dvh] flex-col gap-3 sm:max-w-5xl">
          <DialogHeader className="pe-8">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {preview === 'loading' && (
            <p
              role="status"
              className="text-muted-foreground mx-auto flex flex-1 items-center gap-2"
            >
              <LoaderCircle className="size-4 animate-spin" />
              {m.printing_loading()}
            </p>
          )}
          {preview && preview !== 'loading' && 'error' in preview && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3">
              <p role="alert">{preview.error}</p>
              <Button variant="outline" onClick={() => void generate()}>
                <RefreshCw />
                {m.common_retry()}
              </Button>
            </div>
          )}
          {document && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={!document.loaded} onClick={print}>
                  <Printer />
                  {m.printing_print()}
                </Button>
                <a
                  className={buttonVariants({ variant: 'outline' })}
                  download={filename}
                  href={document.url}
                >
                  <Download />
                  {m.printing_download()}
                </a>
                <a
                  className={buttonVariants({ variant: 'ghost' })}
                  target="_blank"
                  onClick={document.openingTab}
                  rel="noopener noreferrer"
                  href={document.url}
                >
                  <ExternalLink />
                  {m.printing_open()}
                </a>
                <Button className="ms-auto" variant="outline" onClick={() => void generate()}>
                  <RefreshCw />
                  {m.printing_refresh()}
                </Button>
              </div>
              {navigator.pdfViewerEnabled === false ? (
                <p className="text-muted-foreground m-auto">{m.printing_fallback()}</p>
              ) : (
                <iframe
                  title={title}
                  ref={frame}
                  className="bg-muted min-h-0 w-full flex-1 rounded-lg border"
                  src={document.url}
                  onLoad={() =>
                    setPreview((current) =>
                      current === document ? { ...document, loaded: true } : current,
                    )
                  }
                />
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
