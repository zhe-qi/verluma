// 只接受本人命名空间下的受控路径，不能把资料中的任意链接当成存储键。
export function avatarKey(userId: string, image: string | null | undefined) {
  const url = image ? URL.parse(image) : null
  const prefix = '/api/avatars/' + userId + '/'
  if (!url?.pathname.startsWith(prefix) || !/^https?:$/.test(url.protocol)) {
    return null
  }
  const id = url.pathname.slice(prefix.length)
  return /^[a-f0-9-]{36}$/.test(id) ? 'avatars/' + userId + '/' + id : null
}
