import type { ModuleManifest } from '#shared/module-manifest'

import { findNoticeTargetUserIdsRepo } from './repo.ts'

export const moduleManifest = {
  id: 'notices',
  contributes: {
    sseNoticeAudience: (audience, ids) =>
      findNoticeTargetUserIdsRepo(
        audience.targetScope,
        audience.targetDepartmentIds,
        audience.targetRoleIds,
        ids,
      ),
  },
} satisfies ModuleManifest
