import * as NodeSdk from '@effect/opentelemetry/NodeSdk'
import type { Resource } from '@effect/opentelemetry/Resource'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs'
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace-node'
import { type Layer } from 'effect'

import { type AppEnv } from './env.ts'

const TRACES_PATH = 'v1/traces'
const LOGS_PATH = 'v1/logs'

/** 将 OTLP 基地址拼成信号专属 HTTP 端点，兼容尾斜杠与已带路径的配置。 */
function resolveSignalUrl(endpoint: string, signalPath: string): string {
  return `${endpoint.replace(/\/+$/, '')}/${signalPath}`
}

/**
 * 构建生产态 OpenTelemetry SDK Layer：
 * - 真正消费 `env.OTEL_EXPORTER_OTLP_ENDPOINT` 与 `env.OTEL_SERVICE_NAME`，把 Effect 追踪与日志经 OTLP/HTTP 导出；
 * - `NODE_ENV === 'test'` 返回 `layerEmpty`，保证单测态零外网请求且类型与生产态一致；
 * - 非测试态接入 `BatchSpanProcessor` + `BatchLogRecordProcessor`，随 Effect `Scope` 优雅停机自动 flush/shutdown。
 */
export function buildOtelLayer(env: AppEnv): Layer.Layer<Resource> {
  if (env.NODE_ENV === 'test') {
    return NodeSdk.layerEmpty
  }

  const traceExporter = new OTLPTraceExporter({
    url: resolveSignalUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, TRACES_PATH),
  })
  const logExporter = new OTLPLogExporter({
    url: resolveSignalUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, LOGS_PATH),
  })

  return NodeSdk.layer(() => ({
    resource: {
      serviceName: env.OTEL_SERVICE_NAME,
      attributes: { 'deployment.environment': env.NODE_ENV },
    },
    spanProcessor: new BatchSpanProcessor(traceExporter),
    logRecordProcessor: new BatchLogRecordProcessor({ exporter: logExporter }),
  }))
}
