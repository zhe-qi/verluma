import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'

export const notificationToastKinds = ['notice', 'import', 'export'] as const
export type NotificationToastKind = (typeof notificationToastKinds)[number]

const changeEvent = 'admin-notification-preferences'

function preferenceKey(userId: string, kind: NotificationToastKind) {
  return `admin.notifications.v1:${userId}:${kind}`
}

export function showNotificationToast(userId: string | undefined, kind: NotificationToastKind) {
  return !userId || getStoredValue(preferenceKey(userId, kind)) !== 'inbox'
}

export function setNotificationToast(
  userId: string,
  kind: NotificationToastKind,
  enabled: boolean,
) {
  const key = preferenceKey(userId, kind)
  if (enabled) {
    removeStoredValue(key)
  } else {
    setStoredValue(key, 'inbox')
  }
  window.dispatchEvent(new Event(changeEvent))
}

export function resetNotificationToasts(userId: string) {
  for (const kind of notificationToastKinds) {
    removeStoredValue(preferenceKey(userId, kind))
  }
  window.dispatchEvent(new Event(changeEvent))
}

export function subscribeNotificationPreferences(listener: () => void) {
  window.addEventListener(changeEvent, listener)
  window.addEventListener('storage', listener)
  return () => {
    window.removeEventListener(changeEvent, listener)
    window.removeEventListener('storage', listener)
  }
}
