export { runCommentsCommand, type CliCommand, type RunCommentsCommandOptions } from './cli.ts'
export {
  collectComments,
  columnKey,
  enumKey,
  formatCommentKey,
  parseCommentKey,
  tableKey,
  type DesiredColumnEntry,
  type DesiredComments,
  type DesiredEnumEntry,
  type DesiredTableEntry,
} from './collect.ts'
export {
  describeEnum,
  describeTable,
  extractSchemaComment,
  extractSchemaComments,
  type CommentDescriptor,
  type CommentedFieldSchema,
  type CommentedObjectSchema,
  type EnumCommentDescriptor,
  type ExtractSchemaCommentsOptions,
  type TableCommentDescriptor,
  type TableCommentSpec,
} from './define.ts'
export {
  diffComments,
  type CommentChange,
  type CommentChangeAction,
  type CommentTargetKind,
  type DiffCommentsOptions,
} from './diff.ts'
export { formatCommentDiff } from './format.ts'
export {
  createPostgresExecutor,
  introspectPgComments,
  type ActualComments,
  type SqlQueryExecutor,
} from './introspect.ts'
export {
  applyCommentChanges,
  quoteIdent,
  quoteLiteral,
  renderCommentSql,
  renderCommentStatement,
} from './sql.ts'
