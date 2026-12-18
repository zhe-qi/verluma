---
name: user-management
description: 查找成员、按部门和启停状态筛选，或核对所选账号范围时使用。
metadata:
  verluma-status: enabled
  verluma-requires: queryUsers getUserDetail
---

# 核对用户范围

按 ID 查单个账号用 getUserDetail。筛选列表用 queryUsers，带上用户指定的条件。例如筛选研发部门的停用账号时指定部门和 disabled。部门或角色同名时展示可见候选，请用户确认后再查。部门信息不可用时说明缺失条件，避免省略条件后扩大范围。

按返回的分页信息区分匹配总数、当页数量和实际选中数量。查询没有结果时说明当前可见范围。用户指向“这几条”时，先核对当前页面的选中 ID 和截断信息。页面变化、跨页选择不完整或选中项无法核实时，请用户重新确认范围。

筛选、选中和停用是独立动作。只要求筛选或调查时不申请任何变更。未取得选择回执时只报告查询结果。
