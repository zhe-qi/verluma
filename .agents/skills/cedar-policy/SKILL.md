---
name: cedar-policy
description: 在 Verluma 新增权限点、调整 AWS Cedar 静态策略/模板或排查 403 时使用。
---

# Cedar 权限策略

## 先读

1. 按[核心工程约定](../../../AGENTS.md#核心工程约定)确认静态策略修改授权。权限声明位置和同步命令见[模块边界](../../../AGENTS.md#模块边界)。
2. `libs/authz/src/actions.ts`（由 `ACTIONS` 生成 `cedar.schema.json`）。
3. `libs/authz/policies/baseline.cedar` 与 `templates.cedar`。
4. `libs/authz/src/evaluator.ts` 与 `authz.test.ts`。

## 工作流

1. 在业务域增加 `<resource>:<action>`，填写中文 `label`、`group` 和 `mutating` 标记。生成注册表后，核对 [ACTIONS](../../../libs/contract/src/permissions.ts) 包含新权限。
2. 同步 `cedar.schema.json` 后，用 `pnpm --filter @verluma/authz authz:validate` 校验漂移。
3. 只有确实需要改变底线规则时才改 `baseline.cedar`；先说明「放宽了哪条 deny / 扩大了哪个 principal」。默认优先用角色权限集合与 Policy Templates，不要削弱 `forbid` 基线。
4. 新路由用 `adminProcedure('<permission>')` / `clientProcedure('<permission>')`，编译期由 `Permission` 强校验。
5. 前端只消费 `@verluma/contract/permissions` 的强类型权限，不写裸字符串。
6. 补测试：`pnpm test libs/authz/src/authz.test.ts`，覆盖 allow / deny / 数据范围边界。

## 排查 403

- 看 Wide Event 的 `cedarPolicy`、`errorCode` 与 `why`：`pnpm logs --errors --trace <traceId> --verbose`。
- 按[操作授权与切换](../../../docs/security.md#按操作授权与切换)核对角色授权来源、范围覆盖和转授权边界。
- 区分「功能权限缺失」（Cedar）与「行级数据范围拒绝」（`resolveDataScope(actor, action)` / `toScopeSql()`）。
- 不要用关闭校验或放宽基线来让测试变绿；修角色绑定或数据范围计划。
