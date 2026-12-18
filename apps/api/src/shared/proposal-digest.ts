import { createHash } from 'node:crypto'

import { Predicate } from 'effect'

// jsonb 读取后的对象属性顺序与原始请求可能不同，数组顺序保留。
export function digest(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        Predicate.isObject(item) && !Array.isArray(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((key) => [key, item[key]]),
            )
          : item,
      ),
    )
    .digest('hex')
}
