import {
  setNotificationToast,
  showNotificationToast,
  subscribeNotificationPreferences,
  type NotificationToastKind,
} from '@/lib/notification-preferences'
import { m } from '@/paraglide/messages.js'
import { useSyncExternalStore } from 'react'

import { FrostedSegmented } from './frosted-controls'

export function NotificationPreferenceControl({
  userId,
  kind,
  label,
}: {
  readonly userId: string
  readonly kind: NotificationToastKind
  readonly label: string
}) {
  const enabled = useSyncExternalStore(subscribeNotificationPreferences, () =>
    showNotificationToast(userId, kind),
  )

  return (
    <FrostedSegmented
      ariaLabel={label}
      value={enabled ? 'toast' : 'inbox'}
      options={[
        { value: 'toast', label: m.settings_notification_toast() },
        { value: 'inbox', label: m.settings_notification_inbox() },
      ]}
      onChange={(value) => setNotificationToast(userId, kind, value === 'toast')}
    />
  )
}
