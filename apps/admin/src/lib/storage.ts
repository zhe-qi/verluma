/**
 * 前端轻量偏好存储（主题、字体、方向、侧栏折叠等非敏感 UI 状态；认证会话由后端 HttpOnly Cookie 管理）。
 * 统一使用 localStorage：不随请求发送、无需 path/sameSite/secure 等 Cookie 属性；隐私模式或配额受限时静默降级为不持久化。
 */

function withStorage<T>(operation: (storage: Storage) => T): T | undefined {
  if (typeof window === 'undefined') {
    return undefined
  }
  try {
    return operation(window.localStorage)
  } catch {
    return undefined
  }
}

export function getStoredValue(name: string): string | undefined {
  return withStorage((storage) => storage.getItem(name)) ?? undefined
}

export function setStoredValue(name: string, value: string): void {
  withStorage((storage) => storage.setItem(name, value))
}

export function removeStoredValue(name: string): void {
  withStorage((storage) => storage.removeItem(name))
}
