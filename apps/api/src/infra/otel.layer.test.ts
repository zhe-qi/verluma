import * as NodeSdk from '@effect/opentelemetry/NodeSdk'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node'
import { Effect, ManagedRuntime } from 'effect'
import { describe, expect, it } from 'vitest'

describe('otel.layer：@effect/opentelemetry NodeSdk 真实导出 Effect Span', () => {
  it('ManagedRuntime + NodeSdk.layer 将 Effect.withSpan 导出为真实 OTel Span', async () => {
    const exporter = new InMemorySpanExporter()
    const runtime = ManagedRuntime.make(
      NodeSdk.layer(() => ({
        resource: { serviceName: 'verluma-otel-test' },
        spanProcessor: new SimpleSpanProcessor(exporter),
      })),
    )

    try {
      const result = await runtime.runPromise(
        Effect.succeed(42).pipe(
          Effect.withSpan('verluma.test.span', {
            attributes: { 'verluma.test.kind': 'unit' },
          }),
        ),
      )
      expect(result).toBe(42)

      const spans = exporter.getFinishedSpans()
      expect(spans).toHaveLength(1)
      expect(spans[0]?.name).toBe('verluma.test.span')
      expect(spans[0]?.attributes['verluma.test.kind']).toBe('unit')
      expect(spans[0]?.resource.attributes['service.name']).toBe('verluma-otel-test')
      expect(spans[0]?.spanContext().traceId).toHaveLength(32)
    } finally {
      await runtime.dispose()
    }
  })
})
