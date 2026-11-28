import { Button } from '@/components/ui/button'
import { useTheme } from '@/context/theme-provider'
import { handleServerError } from '@/lib/error-handler'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Pipette, RotateCcw } from 'lucide-react'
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

interface ThemeColorPickerProps {
  readonly className?: string
  readonly showValue?: boolean
}

/**
 * 主题色取色器：使用浏览器内置 <input type="color"> 选色，支持系统吸管与恢复默认。
 * 未选择自定义颜色时回落到「黑白」默认主题色。
 */
export function ThemeColorPicker({ className, showValue = false }: ThemeColorPickerProps) {
  const { themeColor, resolvedTheme, setThemeColor, resetThemeColor } = useTheme()
  const value = themeColor ?? (resolvedTheme === 'dark' ? DEFAULT_DARK_COLOR : DEFAULT_LIGHT_COLOR)
  const [canPickFromScreen] = useState(
    () => typeof window !== 'undefined' && 'EyeDropper' in window,
  )

  async function handleEyeDropper() {
    if (!window.EyeDropper) {
      return
    }
    const result = await new window.EyeDropper().open()
    setThemeColor(result.sRGBHex)
  }

  return (
    <div className={cn('flex items-center gap-2', className)}>
      <input
        type="color"
        value={value}
        onChange={(event) => setThemeColor(event.target.value)}
        aria-label={m.theme_color()}
        title={m.theme_color()}
        className="border-border size-9 shrink-0 cursor-pointer rounded-md border bg-transparent p-0.5 [&::-moz-color-swatch]:rounded [&::-moz-color-swatch]:border-none [&::-webkit-color-swatch]:rounded [&::-webkit-color-swatch]:border-none [&::-webkit-color-swatch-wrapper]:p-0"
      />
      {showValue ? <span className="font-mono text-xs uppercase tabular-nums">{value}</span> : null}
      {canPickFromScreen ? (
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-9 shrink-0"
          onClick={() => {
            handleEyeDropper().catch((error: unknown) => {
              if (!(error instanceof DOMException && error.name === 'AbortError')) {
                handleServerError(error)
              }
            })
          }}
          title={m.theme_color_eyedropper()}
        >
          <Pipette className="size-4" />
        </Button>
      ) : null}
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="size-9 shrink-0"
        onClick={resetThemeColor}
        disabled={!themeColor}
        title={m.theme_color_reset()}
      >
        <RotateCcw className="size-4" />
      </Button>
    </div>
  )
}
