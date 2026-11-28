/**
 * 前后端独立部署 API 地址解析器：
 * - 留空时走同源路径（本地由 Vite proxy 转发，生产可由 Nginx 反代 `/api/*`）；
 * - 配置 `VITE_API_BASE_URL`（如 `https://api.example.com`）时自动拼接跨域 API 根路径。
 */
export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').trim().replace(/\/+$/, '')

export function buildApiUrl(path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return API_BASE_URL ? `${API_BASE_URL}${normalizedPath}` : normalizedPath
}
