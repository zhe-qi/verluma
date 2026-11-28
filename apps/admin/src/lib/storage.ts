/**
 * 前端轻量偏好存储（主题、字体、方向、侧栏折叠等非敏感 UI 状态；认证会话由后端 HttpOnly Cookie 管理）。
 * 统一使用 localStorage：不随请求发送、无需 path/sameSite/secure 等 Cookie 属性；隐私模式或配额受限时静默降级为不持久化。
 */

function getStorage(): Storage | undefined {
  if (typeof window === 'undefined') {
    return undefined
  }
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

export function getStoredValue(name: string): string | undefined {
  try {
    return getStorage()?.getItem(name) ?? undefined
  } catch {
    return undefined
  }
}

export function setStoredValue(name: string, value: string): void {
  try {
    getStorage()?.setItem(name, value)
  } catch {
    // 隐私模式或配额受限时放弃持久化，UI 仍以内存状态正常工作
  }
}

export function removeStoredValue(name: string): void {
  try {
    getStorage()?.removeItem(name)
  } catch {
    // 同上：删除失败时静默忽略
  }
}
