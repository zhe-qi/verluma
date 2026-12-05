import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useTheme, type ResolvedTheme } from '@/context/theme-provider'
import { handleServerError } from '@/lib/error-handler'
import { m } from '@/paraglide/messages.js'
import { Ellipsis, Moon, Pipette, RotateCcw, Sun } from 'lucide-react'
import { useState } from 'react'

const DEFAULT_LIGHT_COLOR = '#4a4a4a'
const DEFAULT_DARK_COLOR = '#f5f5f5'

type EyeDropperResult = { sRGBHex: string }
type EyeDropperConstructor = new () => { open: () => Promise<EyeDropperResult> }
declare global {
  interface Window {
    EyeDropper?: EyeDropperConstructor
  }
}

function ThemeColorSwatch({ mode }: { readonly mode: ResolvedTheme }) {
  const { themeColors, setThemeColor } = useTheme()
  const themeColor = themeColors[mode]
  const value = themeColor ?? (mode === 'dark' ? DEFAULT_DARK_COLOR : DEFAULT_LIGHT_COLOR)
  const Icon = mode === 'dark' ? Moon : Sun
  const colorLabel = m.theme_color({
    mode: mode === 'dark' ? m.settings_dark() : m.settings_light(),
  })

  return (
    <div className="border-border hover:border-foreground/40 has-focus-visible:outline-ring relative grid size-14 shrink-0 place-items-center rounded-full border transition-colors has-focus-visible:outline-2 has-focus-visible:outline-offset-2">
      <span
        aria-hidden="true"
        className="size-11 rounded-full bg-radial-[at_30%_22%] from-white/25 via-transparent to-black/25 shadow-inner"
        style={{ backgroundColor: value }}
      />
      <span
        aria-hidden="true"
        className="bg-card text-card-foreground ring-border absolute end-0 bottom-0 grid size-5 place-items-center rounded-full shadow-sm ring-1"
      >
        <Icon className="size-3" />
      </span>
      <input
        type="color"
        value={value}
        onChange={(event) => setThemeColor(mode, event.target.value)}
        aria-label={colorLabel}
        title={`${colorLabel} · ${value.toUpperCase()}`}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
      />
    </div>
  )
}

export function ThemeColorPicker() {
  const { themeColors, setThemeColor, resetThemeColor } = useTheme()
  const [canPickFromScreen] = useState(
    () => typeof window !== 'undefined' && 'EyeDropper' in window,
  )

  async function handleEyeDropper(mode: ResolvedTheme) {
    if (!window.EyeDropper) {
      return
    }
    const result = await new window.EyeDropper().open()
    setThemeColor(mode, result.sRGBHex)
  }

  return (
    <div className="flex items-center gap-3">
      <ThemeColorSwatch mode="light" />
      <ThemeColorSwatch mode="dark" />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button type="button" variant="ghost" size="icon-sm" className="rounded-full" />}
          aria-label={m.theme_color_options()}
          title={m.theme_color_options()}
        >
          <Ellipsis aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-max max-w-[calc(100vw-2rem)]">
          {(['light', 'dark'] as const).map((mode) => {
            const modeLabel = mode === 'dark' ? m.settings_dark() : m.settings_light()
            return (
              <DropdownMenuGroup key={mode}>
                {mode === 'dark' ? <DropdownMenuSeparator /> : null}
                {canPickFromScreen ? (
                  <DropdownMenuItem
                    onClick={() => {
                      handleEyeDropper(mode).catch((error: unknown) => {
                        if (!(error instanceof DOMException && error.name === 'AbortError')) {
                          handleServerError(error)
                        }
                      })
                    }}
                  >
                    <Pipette aria-hidden="true" />
                    {m.theme_color_eyedropper({ mode: modeLabel })}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  disabled={!themeColors[mode]}
                  onClick={() => resetThemeColor(mode)}
                >
                  <RotateCcw aria-hidden="true" />
                  {m.theme_color_reset({ mode: modeLabel })}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
