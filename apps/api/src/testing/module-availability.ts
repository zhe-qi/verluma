import { moduleRegistry } from '../composition/modules.gen.ts'

/**
 * 部门模块是否提供数据范围策略（测试期模块可用性判定的唯一入口）。
 *
 * 读取 Composition Root 的已安装模块集，而不是任何 `*.gen.ts` 的全局布尔：
 * 后者属于实现细节（`scope-mode` 已并入 `scope-strategy` 端口），测试不应与其耦合。
 *
 * 缺失部门策略时 `setUserDepartment()` 为 no-op、主体范围收窄为 ALL / SELF_ONLY，
 * 任何断言部门数据范围的用例都不成立，应整块跳过而不是删除测试文件——
 * 跳过会在 CI 报告中可见，删除会让覆盖静默消失。
 *
 * 矩阵场景下的整块用例或单条输入按它门控。
 */
export function moduleAvailable(id: string): boolean {
  return moduleRegistry.installedModuleIds.includes(id)
}

export const hasDepartmentScope = moduleAvailable('departments')
