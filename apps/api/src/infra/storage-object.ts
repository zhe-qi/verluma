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

/** S3 未开启版本管理或暂停版本管理时的 null 版本不能固定对象内容。 */
export function normalizeVersionId(versionId: string | null | undefined): string | null {
  return versionId && versionId !== 'null' ? versionId : null
}

/** 无版本对象依赖 If-Match 绑定内容，空值和弱 ETag 都不能作为依据。 */
export function strongObjectEtag(etag: string | null): string | null {
  const value = etag && normalizeObjectEtag(etag)
  return value?.trim() && !value.startsWith('W/') ? value : null
}

export function objectVersionConflict() {
  return appError('STATE_TRANSITION_CONFLICT', {
    resource: '存储对象',
    from: '已变更',
    to: '预期版本',
  })
}
