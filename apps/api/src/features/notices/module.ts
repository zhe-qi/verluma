import type { ModuleManifest } from '#shared/module-manifest'

import {
  findNoticeTargetUserIdsRepo,
  getNoticeReachStatsRepo,
  listRecentPublishedNoticesRepo,
} from './repo.ts'

export const moduleManifest = {
  id: 'notices',
  contributes: {
    dashboardMetrics: {
      noticeReach: getNoticeReachStatsRepo,
      recentNotices: listRecentPublishedNoticesRepo,
    },
    sseNoticeAudience: (audience, ids) =>
      findNoticeTargetUserIdsRepo(
        audience.targetScope,
        audience.targetDepartmentIds,
        audience.targetRoleIds,
        ids,
      ),
  },
} satisfies ModuleManifest
