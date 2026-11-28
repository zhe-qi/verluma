/**
 * 把判别字段字面量包成 `{ status }`，在不写 `as const` 的前提下保留字面量类型，
 * 使 `repo.ts` 产出的语义化 DU 可被 `service.ts` 的 `match().exhaustive()` 穷举。
 */
export const outcome = <S extends string>(status: S): { status: S } => ({ status })
