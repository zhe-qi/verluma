import { Effect } from 'effect'

import { appError, type AppError } from '#shared/errors'

// 仅归档键允许扩展名，每个分隔符两侧都必须有合法字符。
const SAFE_OBJECT_KEY_PATTERN =
  /^(?:(?:uploads|avatars|exports|imports|objects)\/[\w-]+(?:\/[\w-]+)*|archives\/[\w-]+(?:[/.][\w-]+)*)$/

export function assertSafeObjectKey(objectKey: string): Effect.Effect<void, AppError> {
  if (!SAFE_OBJECT_KEY_PATTERN.test(objectKey)) {
    return appError('UNPROCESSABLE_ENTITY', { reason: '非法的对象存储键路径' })
  }
  return Effect.void
}

export function normalizeObjectEtag(etag: string): string {
  return etag.replace(/^"|"$/g, '')
}

export function objectVersionConflict() {
  return appError('STATE_TRANSITION_CONFLICT', {
    resource: '存储对象',
    from: '已变更',
    to: '预期版本',
  })
}
