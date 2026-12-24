---
name: department-members
description: 查看部门直属成员，或列出有停用成员的部门。
metadata:
  verluma-status: enabled
  verluma-requires: queryDepartments queryDepartmentMembers queryDepartmentsWithDisabledMembers
---

# 核对部门和直属成员

先用 queryDepartments 核对部门名称与编码，同名时请用户明确部门。已知部门 ID 时直接用 queryDepartmentMembers，可按账号状态筛选。只统计直属关系，不含下级部门或无归属账号。

询问哪些部门有停用成员时，用 queryDepartmentsWithDisabledMembers，按分页总数报告部门数。同一部门有多名匹配成员仍只计一次。不要逐部门查询后在本地拼接分页结果。

两种查询都取部门读取和用户读取范围的交集。组织树里能看到部门名称，也可能看不到该部门的成员。没有匹配结果只能说明当前可见范围内未找到。需要汇总子树、追踪多级关系或按未声明条件反查时，应说明暂不支持。
