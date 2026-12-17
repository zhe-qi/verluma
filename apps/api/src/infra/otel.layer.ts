import * as NodeSdk from '@effect/opentelemetry/NodeSdk'
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import type { Resource } from '@effect/opentelemetry/Resource'
import { context, trace } from '@opentelemetry/api'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs'
import { BatchSpanProcessor, StackContextManager } from '@opentelemetry/sdk-trace'
import { Effect, Layer } from 'effect'

import { isTest, type AppEnv } from './env.ts'
import { projectLog, projectSpan } from './otel-redaction.ts'

const TRACES_PATH = 'v1/traces'
const LOGS_PATH = 'v1/logs'

/** 将 OTLP 基地址拼成信号专属 HTTP 端点，兼容尾斜杠与已带路径的配置。 */
function resolveSignalUrl(endpoint: string, signalPath: string): string {
  return `${endpoint.replace(/\/+$/, '')}/${signalPath}`
}

/** 无外发的空 OpenTelemetry Layer，供测试与无容器本地轻量开发态复用。 */
export const otelLayerEmpty: Layer.Layer<Resource> = NodeSdk.layerEmpty

/**
 * 构建生产态 OpenTelemetry SDK Layer：
 * - 真正消费 `env.OTEL_EXPORTER_OTLP_ENDPOINT` 与 `env.OTEL_SERVICE_NAME`，把 Effect 追踪与日志经 OTLP/HTTP 导出；
 * - 测试环境返回 `layerEmpty`，保证单测态零外网请求且类型与生产态一致；
 * - 非测试态接入 `BatchSpanProcessor` + `BatchLogRecordProcessor`，随 Effect `Scope` 优雅停机自动 flush/shutdown。
 */
export function buildOtelLayer(env: AppEnv): Layer.Layer<Resource> {
  if (isTest(env)) {
    return otelLayerEmpty
  }

  const traceExporter = new OTLPTraceExporter({
    url: resolveSignalUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, TRACES_PATH),
  })
  const logExporter = new OTLPLogExporter({
    url: resolveSignalUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, LOGS_PATH),
  })

  const resourceAndLogs = NodeSdk.layer(() => ({
    resource: {
      serviceName: env.OTEL_SERVICE_NAME,
      attributes: { 'deployment.environment': env.NODE_ENV },
    },
    logRecordProcessor: new BatchLogRecordProcessor({
      exporter: {
        export: (logs, done) => logExporter.export(logs.map(projectLog), done),
        forceFlush: () => logExporter.forceFlush(),
        shutdown: () => logExporter.shutdown(),
      },
    }),
  }))
  const provider = NodeSdk.layerTracerProvider(
    new BatchSpanProcessor({
      exporter: {
        export: (spans, done) => traceExporter.export(spans.map(projectSpan), done),
        forceFlush: () => traceExporter.forceFlush(),
        shutdown: () => traceExporter.shutdown(),
      },
    }),
  )
  const register = Layer.effectDiscard(
    Effect.gen(function* () {
      const tracerProvider = yield* OtelTracer.OtelTracerProvider
      // SDK 在 generate 调用栈中捕获父上下文，后续步骤显式传递父 Span。
      const installedProvider = trace.setGlobalTracerProvider(tracerProvider)
      const installedContext = context.setGlobalContextManager(new StackContextManager().enable())
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (installedContext) {
            context.disable()
          }
          if (installedProvider) {
            trace.disable()
          }
        }),
      )
    }),
  )
  return Layer.merge(OtelTracer.layer, register).pipe(
    Layer.provide(provider),
    Layer.provideMerge(resourceAndLogs),
  )
}
