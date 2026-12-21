import * as NodeSdk from '@effect/opentelemetry/NodeSdk'
import * as OtelTracer from '@effect/opentelemetry/OtelTracer'
import type { Resource } from '@effect/opentelemetry/Resource'
import { context, trace } from '@opentelemetry/api'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs'
import {
  BatchSpanProcessor,
  NoopSpanProcessor,
  StackContextManager,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace'
import { Effect, Layer } from 'effect'

import { devTracing, emitDevSpan } from './dev-events.ts'
import { projectDevSpan } from './dev-spans.ts'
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

class DevSpanProcessor extends NoopSpanProcessor {
  override onEnd(span: ReadableSpan) {
    if (devTracing()) {
      emitDevSpan(projectDevSpan(span))
    }
  }
}

/** 轻量开发模式只消费进程内的 Span，未开启控制台时不初始化 SDK。 */
export function buildLiteOtelLayer(): Layer.Layer<Resource> {
  return devTracing()
    ? NodeSdk.layer(() => ({
        resource: { serviceName: 'verluma-api' },
        spanProcessor: new DevSpanProcessor(),
      }))
    : otelLayerEmpty
}

function otlpProcessors(env: AppEnv) {
  const traceExporter = new OTLPTraceExporter({
    url: resolveSignalUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, TRACES_PATH),
  })
  const logExporter = new OTLPLogExporter({
    url: resolveSignalUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, LOGS_PATH),
  })

  const logs = new BatchLogRecordProcessor({
    exporter: {
      export: (logs, done) => logExporter.export(logs.map(projectLog), done),
      forceFlush: () => logExporter.forceFlush(),
      shutdown: () => logExporter.shutdown(),
    },
  })
  const batch = new BatchSpanProcessor({
    exporter: {
      export: (spans, done) => traceExporter.export(spans.map(projectSpan), done),
      forceFlush: () => traceExporter.forceFlush(),
      shutdown: () => traceExporter.shutdown(),
    },
  })
  return { logs, batch }
}

/** 开发环境默认只在进程内追踪，避免停机时等待未启动的 OTLP 接收器重试。 */
export function buildOtelLayer(env: AppEnv): Layer.Layer<Resource> {
  if (isTest(env)) {
    return otelLayerEmpty
  }

  const development = env.NODE_ENV === 'development'
  const otlp = development && !env.DEV_OTLP_ENABLED ? undefined : otlpProcessors(env)
  const resourceAndLogs = NodeSdk.layer(() => ({
    resource: {
      serviceName: env.OTEL_SERVICE_NAME,
      attributes: { 'deployment.environment': env.NODE_ENV },
    },
    logRecordProcessor: otlp?.logs,
  }))
  const local = development && devTracing() ? new DevSpanProcessor() : undefined
  const provider = NodeSdk.layerTracerProvider(
    otlp && local ? [otlp.batch, local] : (otlp?.batch ?? local ?? new NoopSpanProcessor()),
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
