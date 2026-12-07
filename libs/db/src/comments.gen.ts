// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { aiComments } from './schema/ai.comments.ts'
import { authComments } from './schema/auth.comments.ts'
import { enumComments } from './schema/enums.comments.ts'
import { noticesComments } from './schema/notices.comments.ts'
import { opsComments } from './schema/ops.comments.ts'
import { orgComments } from './schema/org.comments.ts'
import { platformComments } from './schema/platform.comments.ts'
import { rlsOptInComments } from './schema/rls-opt-in.comments.ts'

export const commentDescriptors = [
  ...aiComments,
  ...authComments,
  ...enumComments,
  ...noticesComments,
  ...opsComments,
  ...orgComments,
  ...platformComments,
  ...rlsOptInComments,
] as const
