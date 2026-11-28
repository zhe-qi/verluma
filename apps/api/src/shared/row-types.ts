import { type z } from 'zod'

/**
 * 纯类型工具：把契约 DTO 中指定的 ISO 时间字符串字段替换为 `Temporal.Instant`，
 * 自动保留原字段的 `| null` 可空性，并把整体结果收敛为只读。
 *
 * 仅做类型派生、不含任何运行时代码与外部依赖，供 `logic.ts` 的入站端口复用，
 * 避免 `*Row` 接口逐字段手抄契约 DTO 造成漂移。
 */
export type WithInstant<T, K extends keyof T> = Readonly<
  Omit<T, K> & {
    readonly [P in K]: null extends T[P] ? Temporal.Instant | null : Temporal.Instant
  }
>

/**
 * 抽取对象类型中「去掉可空后仍可赋值给 `string`」的键，
 * 用于约束 `instantKeys` 只能传时间字符串列，防止误传数字/布尔列。
 */
type StringKeyOf<T> = {
  [P in keyof T]-?: Exclude<T[P], null> extends string ? P : never
}[keyof T]

/**
 * 纯映射工厂：按契约 Schema 的 `.shape` 生成「数据库行 → 契约 DTO」的白名单投影函数。
 *
 * 设计要点：
 * - 创建时一次性提取字段白名单与时间列集合，调用时**零校验开销**（不执行 `schema.parse()`）；
 * - 逐项拷贝白名单字段，绝不展开整行，杜绝 `createdBy` / `updatedBy` / `deletedAt` / `etag`
 *   等非契约内部列泄漏到响应；
 * - 命中时间列且值为 `Temporal.Instant` 时转 ISO 8601 字符串，可空时间列 `null` 原样保留。
 */
export function createRowMapper<S extends z.ZodObject, K extends StringKeyOf<z.output<S>> = never>(
  schema: S,
  instantKeys: readonly K[] = [],
): (row: WithInstant<z.output<S>, K>) => z.output<S> {
  const keys = Object.keys(schema.shape)
  const instantKeySet = new Set<PropertyKey>(instantKeys)

  return (row) => {
    const result = {} as z.output<S>
    for (const key of keys) {
      const value: unknown = Reflect.get(row, key)
      const mapped =
        instantKeySet.has(key) && value instanceof Temporal.Instant ? value.toString() : value
      Reflect.set(result, key, mapped)
    }
    return result
  }
}
