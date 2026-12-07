import { Effect } from 'effect'

import {
  DEFAULT_LOG_DRAIN_SOURCE,
  LogDrainService,
  type SecurityLogEvent,
  type SecurityLogSource,
} from '#infra/log-drain.layer'

/** 对称测试 Stub Layer：内存收集安全日志外发事件 */
export function logDrainLayerStub(
  captured: SecurityLogEvent[] = [],
  source: SecurityLogSource = DEFAULT_LOG_DRAIN_SOURCE,
) {
  return LogDrainService.layerLive({
    adapters: [
      {
        name: 'stub',
        deliver: (events) =>
          Effect.sync(() => {
            for (const event of events) {
              captured.push(event)
            }
          }),
      },
    ],
    source,
  })
}
