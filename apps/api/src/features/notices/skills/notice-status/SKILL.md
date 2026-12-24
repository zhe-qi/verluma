---
name: notice-status
description: 按状态统计公告，分页复核指定公告是否仍为草稿、已发布或已撤回。
metadata:
  verluma-status: enabled
  verluma-requires: getNoticeStatus queryNotices
  verluma-external: true
---

# 核对公告状态

用 queryNotices 按状态查询，报告筛选条件和 pagination.total。单页最多 50 条，当前页为空不能直接判断总数为零。列表只提供 ID、状态和更新时间，不能据此推断正文、受众、阅读情况或审批结果。

员工给出公告 ID 时用 getNoticeStatus 复核最新状态和更新时间。无法确定目标时请员工给出 ID，不凭排列顺序选择。草稿不等于已发布，预填表单或发起修改提案也不代表已保存。指南不授予修改、确认或发布权限。
