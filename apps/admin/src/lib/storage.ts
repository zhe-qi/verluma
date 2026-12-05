/**
 * 前端轻量偏好存储（主题、字体、方向、侧栏折叠等非敏感 UI 状态；认证会话由后端 HttpOnly Cookie 管理）。
 * 默认使用 localStorage，需要限定在当前浏览器标签内时使用 sessionStorage；存储不可用时静默降级。
 */

type StorageArea = 'localStorage' | 'sessionStorage'

function withStorage<T>(operation: (storage: Storage) => T, area: StorageArea): T | undefined {
  if (typeof window === 'undefined') {
    return undefined
  }
  try {
    return operation(window[area])
  } catch {
    return undefined
  }
}

export function getStoredValue(
  name: string,
  area: StorageArea = 'localStorage',
): string | undefined {
  return withStorage((storage) => storage.getItem(name), area) ?? undefined
}

export function setStoredValue(
  name: string,
  value: string,
  area: StorageArea = 'localStorage',
): void {
  withStorage((storage) => storage.setItem(name, value), area)
}

export function removeStoredValue(name: string, area: StorageArea = 'localStorage'): void {
  withStorage((storage) => storage.removeItem(name), area)
}
