---
name: cedar-policy
description: 在 Verluma 新增权限点、调整 AWS Cedar 静态策略/模板或排查 403 时使用。权限点在各业务域的 `libs/contract/src/domains/<domain>/permissions.ts` 声明，经 `pnpm gen` 聚合到 `libs/contract/src/permissions.ts` 的 `ACTIONS`。
---

# Cedar 权限策略

## 先读

1. `libs/contract/src/domains/<domain>/permissions.ts`（各域权限点定义，人工维护）与 `libs/contract/src/permissions.ts`（经 `pnpm gen` 聚合导出的 `ACTIONS` / `Permission` SSOT）。
2. `libs/authz/src/actions.ts`（由 `ACTIONS` 生成 `cedar.schema.json`）。
3. `libs/authz/policies/baseline.cedar` 与 `templates.cedar`。
4. `libs/authz/src/evaluator.ts` 与 `authz.test.ts`。

## 工作流

1. 先加权限点：在对应业务域的 `libs/contract/src/domains/<domain>/permissions.ts` 增加 `<resource>:<action>` 与中文 `label/group/mutating`，再运行 `pnpm gen` 重新生成 `libs/contract/src/permissions.gen.ts`（不要直接手改生成文件）。
2. 再同步并校验 Cedar Schema（`authz:sync` 按 `ACTIONS` 写入 `cedar.schema.json`，`authz:validate` 只做零漂移校验）：

```bash
pnpm --filter @verluma/authz authz:sync
pnpm --filter @verluma/authz authz:validate
```

3. 只有确实需要改变底线规则时才改 `baseline.cedar`；先说明「放宽了哪条 deny / 扩大了哪个 principal」。默认优先用角色权限集合与 Policy Templates，不要削弱 `forbid` 基线。
4. 新路由用 `adminProcedure('<permission>')` / `clientProcedure('<permission>')`，编译期由 `Permission` 强校验。
5. 前端只消费 `@verluma/contract/permissions` 的强类型权限，不写裸字符串。
6. 补测试：`pnpm test libs/authz/src/authz.test.ts`，覆盖 allow / deny / 数据范围边界。

## 排查 403

- 看 Wide Event 的 `cedarPolicy`、`errorCode` 与 `why`：`pnpm logs --errors --trace <traceId> --verbose`。
- 同一操作只合并实际授予它的角色，覆盖只替换本角色的范围。多项必要权限逐项检查后传操作数组取交集。转授权逐项核对部门及子树来源，保留管理态停用绑定。
- 区分「功能权限缺失」（Cedar）与「行级数据范围拒绝」（`resolveDataScope(actor, action)` / `toScopeSql()`）。
- 不要用关闭校验或放宽基线来让测试变绿；修角色绑定或数据范围计划。
