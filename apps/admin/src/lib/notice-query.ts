import { orpc } from '@/lib/orpc'
import type { QueryClient } from '@tanstack/react-query'

export function noticeQueryKeys() {
  return [
    orpc.notices.list.key(),
    orpc.notifications.unreadSummary.key(),
    orpc.notifications.listNotices.key(),
  ]
}

// 发布者可能不在接收范围内。写入成功和 SSE 都需触发刷新，后一次写入仍可取消旧请求。
export function invalidateNoticeQueries(client: QueryClient) {
  for (const queryKey of noticeQueryKeys()) {
    void client.invalidateQueries({ queryKey })
  }
}
