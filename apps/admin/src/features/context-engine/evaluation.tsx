import { ListEmptyState } from '@/components/list-empty-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { Download, FileUp, Play, Square } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import { ContextRequestSchema, ContextViewSchema, type ContextView } from '@verluma/contract'

import { useEvidenceExpiry } from './assessment'
import { HistoryButton, type RunSummary } from './run-history'
import { ToolPanels } from './tool-layout'

type Sample = { query: string; expected: string }
type Result = {
  status: 'hit' | 'empty' | 'miss' | 'extra' | 'error'
  rank?: number
  elapsedMs: number
}
const labels: Record<Result['status'], () => string> = {
  hit: m.context_engine_eval_pass,
  empty: m.context_engine_eval_empty,
  miss: m.context_engine_eval_miss,
  extra: m.context_engine_eval_extra,
  error: m.context_engine_eval_error,
}

function parseDataset(text: string) {
  const samples: Sample[] = []
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) {
      continue
    }
    const sep = line.indexOf('|')
    const query = line.slice(0, sep).trim()
    const expected = line.slice(sep + 1).trim()
    if (
      sep < 1 ||
      !expected ||
      expected.length > 4096 ||
      samples.length >= 50 ||
      !ContextRequestSchema.shape.query.safeParse(query).success
    ) {
      return m.context_engine_eval_invalid({ line: i + 1 })
    }
    samples.push({ query, expected })
  }
  return samples.length ? samples : m.context_engine_eval_invalid({ line: 1 })
}

function score(view: ContextView, expected: string): Pick<Result, 'status' | 'rank'> {
  const first = view.entries.findIndex((entry) =>
    entry.text.toLowerCase().includes(expected.toLowerCase()),
  )
  if (expected !== '-') {
    return first >= 0 ? { status: 'hit', rank: first + 1 } : { status: 'miss' }
  }
  if (view.entries.length) {
    return { status: 'extra' }
  }
  // 降级或超时都不能证明资料不存在。
  return {
    status:
      !view.degraded &&
      view.coverage.every(({ result }) => result.status === 'gap' && result.reason === 'noEvidence')
        ? 'empty'
        : 'error',
  }
}

function Report({
  samples,
  results,
  running,
}: {
  samples: Sample[]
  results: Result[]
  running: boolean
}) {
  const positive = results.filter((_, i) => samples[i]!.expected !== '-')
  const hits = positive.filter((r) => r.status === 'hit')
  const metrics = [
    [m.context_engine_eval_positive(), hits.length, positive.length],
    [
      m.context_engine_eval_top(),
      hits.filter((r) => r.rank && r.rank <= 5).length,
      positive.length,
    ],
    [
      m.context_engine_eval_negative(),
      results.filter((r) => r.status === 'empty').length,
      results.length - positive.length,
    ],
  ] as const
  function download() {
    // 报告只导出行号与统计，不携带问题、正文、引用和内部标识。
    const rows = results.map((row, i) => ({
      sample: i + 1,
      negative: samples[i]!.expected === '-',
      ...row,
    }))
    const blob = new Blob(
      [JSON.stringify({ planned: samples.length, completed: rows.length, rows }, null, 2)],
      { type: 'application/json' },
    )
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'context-evaluation.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  return (
    <Card className="@container/report min-w-0 px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{m.context_engine_eval_report()}</h2>
        <div className="flex flex-wrap gap-1">
          <HistoryButton />
          <Button
            size="sm"
            variant="outline"
            disabled={running || !results.length}
            onClick={download}
          >
            <Download />
            {m.context_engine_eval_export()}
          </Button>
        </div>
      </div>
      <p className="text-muted-foreground text-xs leading-relaxed">
        {m.context_engine_eval_rules()}
      </p>
      {samples.length > 0 && (
        <>
          <div className="grid grid-cols-3 gap-2">
            {metrics.map(([name, value, total]) => (
              <div key={name} className="bg-muted/50 rounded-lg p-3">
                <p className="text-muted-foreground text-xs">{name}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums">
                  {total ? value + ' / ' + total : '—'}
                </p>
              </div>
            ))}
          </div>
          <p role="status" className="text-muted-foreground text-xs tabular-nums">
            {m.context_engine_eval_progress({ done: results.length, total: samples.length })}
          </p>
        </>
      )}
      <Table className="@lg/report:table-fixed [&_td]:px-2 [&_th]:px-2">
        <TableHeader>
          <TableRow>
            <TableHead className="whitespace-normal">
              {m.context_engine_search_question()}
            </TableHead>
            <TableHead className="w-24 whitespace-normal @lg/report:w-44">
              {m.context_engine_library_status()}
            </TableHead>
            <TableHead className="w-16 whitespace-normal @lg/report:w-24">
              {m.context_engine_eval_rank()}
            </TableHead>
            <TableHead className="hidden w-24 @lg/report:table-cell">
              {m.context_engine_eval_duration()}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {!results.length && (
            <TableRow>
              <TableCell colSpan={4} className="whitespace-normal">
                <ListEmptyState
                  title={running ? m.common_loading() : m.context_engine_eval_ready()}
                />
              </TableCell>
            </TableRow>
          )}
          {results.map(({ status, rank, elapsedMs }, i) => (
            <TableRow key={i}>
              <TableCell className="wrap-anywhere whitespace-normal">{samples[i]!.query}</TableCell>
              <TableCell>
                <Badge
                  className="h-auto rounded-lg text-center wrap-anywhere whitespace-normal"
                  variant={status === 'hit' || status === 'empty' ? 'secondary' : 'destructive'}
                >
                  {labels[status]()}
                </Badge>
              </TableCell>
              <TableCell className="tabular-nums">{rank ? '#' + rank : '—'}</TableCell>
              <TableCell className="hidden tabular-nums @lg/report:table-cell">
                {elapsedMs} ms
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  )
}

export function Evaluation({ onRun }: { onRun: (run: RunSummary) => void }) {
  const id = useId()
  const file = useRef<HTMLInputElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [text, setText] = useState('')
  const [samples, setSamples] = useState<Sample[]>([])
  const [results, setResults] = useState<Result[]>([])
  const [notice, setNotice] = useState('')
  const [running, setRunning] = useState(false)
  const [until, setUntil] = useState(Infinity)
  useEffect(() => () => pending.current?.abort(), [])
  function stop() {
    pending.current?.abort()
    pending.current = null
    setRunning(false)
    setNotice(m.context_engine_eval_stop())
  }
  function reset(message = '') {
    stop()
    setSamples([])
    setResults([])
    setNotice(message)
    setUntil(Infinity)
  }
  useEvidenceExpiry(until, () => {
    if (pending.current || samples.length) {
      reset(m.context_engine_eval_reset())
    }
  })
  async function loadFile(source: File) {
    reset()
    const controller = new AbortController()
    pending.current = controller
    setRunning(true)
    try {
      if (source.size > 1048576) {
        setNotice(m.context_engine_eval_file())
        return
      }
      const data = new TextDecoder('utf-8', { fatal: true }).decode(await source.arrayBuffer())
      if (!controller.signal.aborted) {
        setText(data)
      }
    } catch {
      if (!controller.signal.aborted) {
        setNotice(m.context_engine_eval_file())
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setRunning(false)
      }
    }
  }
  async function run() {
    if (document.hidden || pending.current) {
      return
    }
    const dataset = parseDataset(text)
    if (typeof dataset === 'string') {
      reset(dataset)
      return
    }
    reset()
    setSamples(dataset)
    const controller = new AbortController()
    pending.current = controller
    setRunning(true)
    const cases = dataset
    let expiry = Infinity
    // 每次只发送一个问题，取消或失效后不启动后续请求。
    async function evaluate(index: number): Promise<void> {
      const sample = cases.at(index)
      if (!sample || controller.signal.aborted) {
        return
      }
      const { query, expected } = sample
      const start = performance.now()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)])
      const packet = await orpcClient.contextEngine.resolve(
        { version: 1, task: 'lookup', query },
        { signal },
      )
      signal.throwIfAborted()
      const view = ContextViewSchema.parse(packet)
      for (const { basis } of view.entries) {
        if (basis.validTo) {
          expiry = Math.min(expiry, Date.parse(basis.validTo))
        }
      }
      if (document.hidden || expiry <= Date.now()) {
        reset(m.context_engine_eval_reset())
        return
      }
      setUntil(expiry)
      const elapsedMs = Math.round(performance.now() - start)
      const result = score(view, expected)
      setResults((previous) => [...previous, { ...result, elapsedMs }])
      onRun({ kind: 'evaluation', runId: view.runId, count: view.entries.length, elapsedMs })
      return evaluate(index + 1)
    }
    try {
      await evaluate(0)
    } catch {
      if (!controller.signal.aborted) {
        reset(m.context_engine_assess_failed())
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setRunning(false)
      }
    }
  }
  return (
    <ToolPanels>
      <Card className="min-w-0 px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={id}>{m.context_engine_dataset()}</Label>
          <input
            type="file"
            hidden
            accept=".txt,text/plain"
            ref={file}
            onChange={(event) => {
              const source = event.target.files?.[0]
              event.target.value = ''
              if (source) {
                void loadFile(source)
              }
            }}
          />
          <Button
            variant="outline"
            size="sm"
            disabled={running}
            onClick={() => file.current?.click()}
          >
            <FileUp />
            {m.context_engine_eval_import()}
          </Button>
        </div>
        <p className="text-muted-foreground text-xs leading-relaxed">
          {m.context_engine_eval_help()}
        </p>
        <Textarea
          id={id}
          autoComplete="off"
          spellCheck={false}
          disabled={running}
          className="max-h-[50dvh] min-h-48 resize-y leading-relaxed"
          value={text}
          placeholder={m.context_engine_eval_example()}
          onChange={(event) => {
            reset()
            setText(event.target.value)
          }}
        />
        {notice && (
          <p role="alert" className="text-destructive">
            {notice}
          </p>
        )}
        {running ? (
          <Button variant="outline" onClick={stop}>
            <Square />
            {m.context_engine_stop_eval()}
          </Button>
        ) : (
          <Button disabled={!text.trim()} onClick={() => void run()}>
            <Play />
            {m.context_engine_run_eval()}
          </Button>
        )}
      </Card>
      <Report samples={samples} results={results} running={running} />
    </ToolPanels>
  )
}
