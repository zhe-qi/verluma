---
name: role-members
description: 按一个角色核对可见成员，区分当前生效的成员和管理台保留的绑定。
metadata:
  verluma-status: enabled
  verluma-requires: queryRoles queryRoleMembers
---

# 按角色核对成员

只查询单个角色下的用户。没有角色 ID 时，用 queryRoles 核实角色名称或编码，多个候选请用户确认。用 queryRoleMembers 传入已核实的 roleId 和明确的 mode。需要当前有效成员时用 runtime，仅包含启用角色下的启用账号。核对管理台成员绑定时用 management，保留停用角色和停用账号的绑定。两种模式均排除已删除记录。用户意图不清时先问清口径。

成员查询同时受角色读取与用户读取的范围限制。角色的 dataScope 是默认范围，scopeOverrides 只替换对应权限点的范围，自定义部门明细未返回。不要据此推断成员对某条记录的实际权限。

说明查询口径及当前可见范围。按返回的分页信息报告总数，单页最多 50 条。空结果仅表示该口径下未查到可见成员。不要推断其他范围的绑定或权限，不跨页拼接反向筛选、多角色交集或多跳关系。需要这些查询时明确说明暂不支持。查询不变更绑定。
