// Verluma 静态 Cedar 底线策略（受保护文件，变更必须经过人工审查与 cedar validate）
//
// 边界约定：Cedar 只负责**功能权限点**（谁能执行哪个业务动作）与账号状态底线。
// 数据不变量（系统内置参数/内置角色不可改删等）属于数据库约束，由 repo 层条件原子 SQL
// （`WHERE is_readonly = false` → 0 行即 409）保证，不得在策略层用 `forbid` 表达：
// 鉴权发生在资源加载之前，策略拿不到行级真值，调用方一旦漏传即静默失效，
// 会形成“看起来有保护、实际从不触发”的假象。
// 行级可见性由 `resolveDataScope()`（列表投影）+ `assertDataScopeAccess()`（单行校验）单点承担。

// 1. forbid 绝对优先：已禁用账号禁止执行任何操作（即使拥有超管标记或角色权限）
@id("forbid_disabled_user")
forbid (
  principal,
  action,
  resource
) when {
  principal.isDisabled == true
};

// 2. 超级管理员底线：未被 forbid 拦截时，超管放行全部动作
@id("permit_super_admin")
permit (
  principal,
  action,
  resource
) when {
  principal.isSuperAdmin == true
};

// 3. 动态 RBAC 授权：用户角色切片具备目标权限点即放行该业务动作。
//    作用域锚定合成资源实体 `Resource::"global"`，仅动作级请求会命中；
//    具体资源实例不由本策略放行（实例级共享走 `templates.cedar` 的 ReBAC 模板）。
@id("permit_action_global")
permit (
  principal,
  action,
  resource == Verluma::Resource::"global"
) when {
  resource.resourceType == "system" &&
  principal.permissions.contains(context.actionKey)
};
