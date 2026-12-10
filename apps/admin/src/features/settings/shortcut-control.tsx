import { Button } from '@/components/ui/button'
import { SIDEBAR_KEYBOARD_SHORTCUT } from '@/components/ui/sidebar'
import { m } from '@/paraglide/messages.js'
import {
  useAppHotkeys,
  useCustomHotkeys,
  useFormatForDisplay,
  useHotkeyRecorder,
  type AppHotkeyId,
} from '@tanstack/react-hotkeys'
import { useState } from 'react'

export const shortcutLabels = {
  'command-menu.toggle': m.settings_shortcut_command_toggle,
  'command-menu.open': m.settings_shortcut_command_open,
  'settings.toggle': m.settings_shortcut_settings_toggle,
} satisfies Record<AppHotkeyId, () => string>

export function ShortcutControl({ id }: { readonly id: AppHotkeyId }) {
  const { hotkey } = useAppHotkeys()[id]
  const { findConflicts, setCustomHotkey } = useCustomHotkeys()
  const formatForDisplay = useFormatForDisplay()
  const shortcut = hotkey ? formatForDisplay(hotkey) : ''
  const commandIndex = shortcut.indexOf('⌘')
  const label = shortcutLabels[id]()
  const [error, setError] = useState('')
  const recorder = useHotkeyRecorder({
    validate: (next, context) => {
      const { ctrl, meta, alt, shift, key } = context.parsedChord
      if (!ctrl && !meta && !alt) {
        return m.settings_shortcut_modifier_required()
      }
      if (key?.toLowerCase() === SIDEBAR_KEYBOARD_SHORTCUT && (ctrl || meta) && !shift) {
        return m.settings_shortcut_conflict({ action: m.settings_shortcut_sidebar() })
      }
      if (alt && shift && key === 'F') {
        return m.settings_shortcut_conflict({ action: m.nav_exit_full_content() })
      }
      if (alt && !ctrl && !meta && !shift && key === 'T') {
        return m.settings_shortcut_conflict({ action: m.settings_notification_toast() })
      }
      const conflict = findConflicts(id, next, context).at(0)
      return conflict
        ? m.settings_shortcut_conflict({ action: shortcutLabels[conflict.id as AppHotkeyId]() })
        : true
    },
    onRecord: (next, context) => {
      setError('')
      setCustomHotkey(id, next, context)
    },
    onReject: (rejection) => setError(rejection.message ?? m.settings_shortcut_invalid()),
    onCancel: () => setError(''),
  })

  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="lg-pill"
        aria-label={m.settings_shortcut_change({ action: label })}
        aria-pressed={recorder.isRecording}
        data-recording-hotkey={recorder.isRecording ? '' : undefined}
        onBlur={() => recorder.isRecording && recorder.cancelRecording()}
        onClick={() => {
          setError('')
          if (recorder.isRecording) {
            recorder.cancelRecording()
          } else {
            recorder.startRecording()
          }
        }}
      >
        {recorder.isRecording ? (
          m.settings_shortcut_recording()
        ) : hotkey ? (
          <kbd>
            {commandIndex === -1 ? (
              shortcut
            ) : (
              <>
                {shortcut.slice(0, commandIndex)}
                <span className="inline-block align-middle font-sans text-xl leading-none">⌘</span>
                {shortcut.slice(commandIndex + 1)}
              </>
            )}
          </kbd>
        ) : (
          m.settings_disabled()
        )}
      </Button>
      {hotkey ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={recorder.isRecording}
          aria-label={m.settings_shortcut_unbind({ action: label })}
          onClick={() => setCustomHotkey(id, null)}
        >
          {m.settings_shortcut_disable()}
        </Button>
      ) : null}
      {error ? (
        <p className="text-destructive basis-full text-end text-xs" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}
