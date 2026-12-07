/**
 * 全库表、列与枚举的简体中文元数据注释聚合入口，供 `verluma-db-comments` CLI 增量同步至 PostgreSQL `pg_description`。
 * 各业务域注释就近维护在 `schema/*.comments.ts` 中，并由 `@verluma/registry-plugin` 自动汇总到 `comments.gen.ts`。
 */
export { commentDescriptors } from './comments.gen.ts'
