import { orpc } from '@/lib/orpc'
import type { QueryClient } from '@tanstack/react-query'

// 发布者可能不在接收范围内。写入成功和 SSE 都需触发刷新，后一次写入仍可取消旧请求。
export function invalidateNoticeQueries(client: QueryClient) {
  void client.invalidateQueries({ queryKey: orpc.notices.list.key() })
  void client.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
  void client.invalidateQueries({ queryKey: orpc.notifications.listNotices.key() })
}
