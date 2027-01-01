// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { createAiCapabilities as create_auditLogs_aiCapabilities } from '#features/audit-logs/ai'
import { createAiCapabilities as create_contextEngine_aiCapabilities } from '#features/context-engine/ai'
import { createAiCapabilities as create_dashboard_aiCapabilities } from '#features/dashboard/ai'
import { createAiCapabilities as create_departments_aiCapabilities } from '#features/departments/ai'
import { agentQuery as agentQuery0 } from '#features/dict-health/agent'
import { agentQuery as agentQuery1 } from '#features/dicts/agent'
import { createAiCapabilities as create_dicts_aiCapabilities } from '#features/dicts/ai'
import { createAiCapabilities as create_exports_aiCapabilities } from '#features/exports/ai'
import { agentQuery as agentQuery2, noticeList as agentQuery3 } from '#features/notices/agent'
import { createAiCapabilities as create_notices_aiCapabilities } from '#features/notices/ai'
import { createAiCapabilities as create_ops_aiCapabilities } from '#features/ops/ai'
import { createAiCapabilities as create_params_aiCapabilities } from '#features/params/ai'
import { agentQuery as agentQuery4 } from '#features/roles/agent'
import { createAiCapabilities as create_roles_aiCapabilities } from '#features/roles/ai'
import { createAiCapabilities as create_users_aiCapabilities } from '#features/users/ai'
import { defineReadTool } from '#shared/ai/capability-types'
import { defineAiRelation } from '#shared/ai/relation'

export function createFeatureAiCapabilities() {
  return [
    create_auditLogs_aiCapabilities(),
    create_contextEngine_aiCapabilities(),
    create_dashboard_aiCapabilities(),
    create_departments_aiCapabilities(),
    create_dicts_aiCapabilities(),
    create_exports_aiCapabilities(),
    create_notices_aiCapabilities(),
    create_ops_aiCapabilities(),
    create_params_aiCapabilities(),
    create_roles_aiCapabilities(),
    create_users_aiCapabilities(),
    {
      skills: [],
      readTools: [
        defineReadTool(agentQuery0),
        defineReadTool(agentQuery1),
        defineReadTool(agentQuery2),
        defineReadTool(agentQuery3),
        ...defineAiRelation({
          from: agentQuery4.required[0],
          to: agentQuery4.required[1],
          forward: agentQuery4,
        }),
      ],
    },
    {
      skills: [
        {
          name: 'department-members',
          description: '查看部门直属成员，或列出有停用成员的部门。',
          requiredTools: [
            'queryDepartments',
            'queryDepartmentMembers',
            'queryDepartmentsWithDisabledMembers',
          ],
          body: '# 核对部门和直属成员\n\n先用 queryDepartments 核对部门名称与编码，同名时请用户明确部门。已知部门 ID 时直接用 queryDepartmentMembers，可按账号状态筛选。只统计直属关系，不含下级部门或无归属账号。\n\n询问哪些部门有停用成员时，用 queryDepartmentsWithDisabledMembers，按分页总数报告部门数。同一部门有多名匹配成员仍只计一次。不要逐部门查询后在本地拼接分页结果。\n\n两种查询都取部门读取和用户读取范围的交集。组织树里能看到部门名称，也可能看不到该部门的成员。没有匹配结果只能说明当前可见范围内未找到。需要汇总子树、追踪多级关系或按未声明条件反查时，应说明暂不支持。',
          version: '3eb6af48ab82de798036e7c32b3b046302269d973d678b2edb90bc989ed38196',
        },
        {
          name: 'dict-maintenance',
          description:
            '手动添加字典项的页面步骤、字段规则，以及区分类型、选项与预填草稿。只问操作方法时直接查阅本指南。',
          requiredTools: ['findDictTypeByCode', 'queryDictTypes', 'queryDictItems'],
          body: '# 维护字典\n\n## 手工添加字典项\n\n只问方法时按以下步骤回答。即使提到具体编码，也不必查询记录或发起变更。\n\n在「字典管理」按编码找到已有类型，点该行的「字典项」。列表上方已显示添加表单，直接填写「值」（系统存储的编码）和「标签」（页面显示的文字），点「添加」直接保存，无需审批。没有写权限时看不到添加表单。只有委托助手代办变更才走助手确认流程。\n\n值应在同一类型下唯一，长度 1 到 64 个字符，以字母或数字开头，可含英文字母、数字、点、下划线、冒号和短横线。标签最多 100 个字符。示例值仅供参考，不能代替用户指定业务编码。\n\n## 核对类型与预填\n\n要求打开详情或查不到就预填类型时，若当前页面提供 inspectDictionary，直接单独调用。它已按编码核对，不要再先查一遍。没有页面动作时，按下方步骤核对后提供手填建议。\n\n“订单状态”可以是字典类型，“已付款”是该类型下的一个选项。先分清目标。仅给出名称时，用 queryDictTypes 找候选，遇到多个同名类型或编码不明确时请用户确认编码。\n\n拿到完整编码后，用 findDictTypeByCode 精确查询。编码区分大小写，停用类型仍占用编码。只有查询成功且结果为 null 才能说明该编码未占用。首屏未命中、无权查询和接口报错都不能作为依据。\n\n命中时给出已核实的名称、编码和状态。若要查询选项，用返回的类型 ID 调用 queryDictItems。不要创建字典项替代类型，不要覆盖用户输入或自动提交。用户保存后再按编码核对返回的 ID。',
          version: 'e879c11301dd346c613efb85746ec273b596830336054e8ea12f723e0fe06a8b',
        },
        {
          name: 'notice-status',
          description: '按状态统计公告，分页复核指定公告是否仍为草稿、已发布或已撤回。',
          requiredTools: ['getNoticeStatus', 'queryNotices'],
          body: '# 核对公告状态\n\n用 queryNotices 按状态查询，报告筛选条件和 pagination.total。单页最多 50 条，当前页为空不能直接判断总数为零。列表只提供 ID、状态和更新时间，不能据此推断正文、受众、阅读情况或审批结果。\n\n员工给出公告 ID 时用 getNoticeStatus 复核最新状态和更新时间。无法确定目标时请员工给出 ID，不凭排列顺序选择。草稿不等于已发布，预填表单或发起修改提案也不代表已保存。指南不授予修改、确认或发布权限。',
          version: '309c15535f991d606d7db254522ef5a5495520bf475ba27ad9ef643792934e6c',
        },
        {
          name: 'menu-access',
          description: '排查成员看不到菜单、能进页面但看不到其他成员等权限和数据范围问题。',
          requiredTools: ['diagnoseMenuAccess'],
          body: '# 排查访问问题\n\n确认目标成员与菜单。缺少 ID 时仅在当前可见范围内核对用户，同名时请用户确认。已有账号 ID 时直接用 diagnoseMenuAccess 查用户管理（/system/users）或角色管理（/system/roles）。不需要逐个读取角色。不要披露不可见角色或仅凭角色名推断权限。\n\n区分当前的访问判定和浏览器实际表现。允许访问用户管理时，检查返回的数据范围。仅本人限制了范围上限，不能据此判断是否还存在筛选条件。没有页面回执时，不能断言筛选生效、未生效或已排除。范围允许访问更多人时，仍需核实列表筛选和有效部门归属。调查者的查询结果不能代替目标成员的可见范围。\n\n诊断工具直接展示已核实的事实和缺少的证据，调用前不预判结论。无法取得有效访问判定、部门关系或模块状态时，明确说明还需核实哪一项。只要求排查时不生成改权提案。',
          version: '8f375e8afbd419fde4fb7639a3dfde9be71785b8abae4ce10eee2168a9888998',
        },
        {
          name: 'role-members',
          description: '按一个角色核对可见成员，区分当前生效的成员和管理台保留的绑定。',
          requiredTools: ['queryRoles', 'queryRoleMembers'],
          body: '# 按角色核对成员\n\n只查询单个角色下的用户。没有角色 ID 时，用 queryRoles 核实角色名称或编码，多个候选请用户确认。用 queryRoleMembers 传入已核实的 roleId 和明确的 mode。需要当前有效成员时用 runtime，仅包含启用角色下的启用账号。核对管理台成员绑定时用 management，保留停用角色和停用账号的绑定。两种模式均排除已删除记录。用户意图不清时先问清口径。\n\n成员查询同时受角色读取与用户读取的范围限制。角色的 dataScope 是默认范围，scopeOverrides 只替换对应权限点的范围，自定义部门明细未返回。不要据此推断成员对某条记录的实际权限。\n\n说明查询口径及当前可见范围。按返回的分页信息报告总数，单页最多 50 条。空结果仅表示该口径下未查到可见成员。不要推断其他范围的绑定或权限，不跨页拼接反向筛选、多角色交集或多跳关系。需要这些查询时明确说明暂不支持。查询不变更绑定。',
          version: '03b635228bbf9d40d4d2f78fcfef7b2997fd7229efa62c0c6d8469134b993994',
        },
        {
          name: 'user-management',
          description: '查找成员、按部门和启停状态筛选，或核对所选账号范围时使用。',
          requiredTools: ['queryUsers', 'getUserDetail'],
          body: '# 核对用户范围\n\n按 ID 查单个账号用 getUserDetail。筛选列表用 queryUsers，带上用户指定的条件。例如筛选研发部门的停用账号时指定部门和 disabled。部门或角色同名时展示可见候选，请用户确认后再查。部门信息不可用时说明缺失条件，避免省略条件后扩大范围。\n\n按返回的分页信息区分匹配总数、当页数量和实际选中数量。查询没有结果时说明当前可见范围。用户指向“这几条”时，先核对当前页面的选中 ID 和截断信息。页面变化、跨页选择不完整或选中项无法核实时，请用户重新确认范围。\n\nroleBindingsHidden 为真时，角色绑定不可见，不能判断为未分配角色。若已提供 diagnoseUserAccess，可核对指定成员对一条可见用户记录的查看、资料编辑或停用权限。来源命中只说明范围包含目标，最终判定以工具返回的 allowed 和 reason 为准。\n\n筛选、选中和停用是独立动作。用户列表按读取范围过滤，按角色筛选还要满足角色读取范围。选中和变更预览同时受用户读取和写入范围限制，不能从列表可见推断有权修改。只要求筛选或调查时不申请任何变更。未取得选择回执时只报告查询结果。',
          version: 'c5fdb90784c13c75b0cd3a6b9e2b6791443522bc4908300d6e8361a789bb8827',
        },
      ],
    },
  ] as const
}
export const crudAiFactories = [] as const
