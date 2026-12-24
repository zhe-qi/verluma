import { getLayoutCapabilities } from '@/components/layout/layout-capabilities'
import { ThemeColorPicker } from '@/components/theme-color-picker'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useLayout } from '@/context/layout-provider'
import { useTheme } from '@/context/theme-provider'
import { m } from '@/paraglide/messages.js'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { Layers, Monitor, Moon, RotateCcw, Sparkles, Sun } from 'lucide-react'

import { FrostedBackgroundPicker, FrostedSegmented } from './frosted-controls'

const THEME_OPTIONS = [
  { value: 'light', label: m.settings_light(), icon: Sun },
  { value: 'dark', label: m.settings_dark(), icon: Moon },
  { value: 'system', label: m.settings_system_theme(), icon: Monitor },
] as const

const MODAL_STYLE_OPTIONS = [
  { value: 'shadcn', label: m.settings_modal_style_shadcn(), icon: Layers },
  { value: 'frosted', label: m.settings_modal_style_frosted(), icon: Sparkles },
] as const

const SURFACE_THEME_OPTIONS = [
  { value: 'light', label: m.settings_surface_light(), icon: Sun },
  { value: 'dark', label: m.settings_surface_dark(), icon: Moon },
] as const

export function useAppearanceSettings(handleResetAll: () => void) {
  const {
    theme,
    resolvedTheme,
    enhancedFocus,
    setEnhancedFocus,
    colorVision,
    setColorVision,
    accessibility,
    setAccessibilityToggle,
    textScale,
    setTextScale,
    setTheme,
    lightBackground,
    setLightBackground,
    customLightBackground,
    setCustomLightBackground,
    darkBackground,
    setDarkBackground,
    customDarkBackground,
    setCustomDarkBackground,
  } = useTheme()
  const {
    layoutMode,
    sidebarTheme,
    setSidebarTheme,
    headerTheme,
    setHeaderTheme,
    settingsModalStyle,
    setSettingsModalStyle,
  } = useLayout()
  const capabilities = getLayoutCapabilities(layoutMode)
  const isGlobalDark = resolvedTheme === 'dark'
  return {
    appearance: [
      {
        title: m.settings_color_mode(),
        description: m.settings_color_mode_description(),
        keywords: m.settings_color_mode_keywords(),
        control: (
          <FrostedSegmented
            value={theme}
            options={THEME_OPTIONS}
            onChange={setTheme}
            ariaLabel={m.settings_color_mode()}
          />
        ),
      },
      {
        title: m.settings_modal_style(),
        description: m.settings_modal_style_description(),
        keywords: m.settings_modal_style_keywords(),
        control: (
          <FrostedSegmented
            value={settingsModalStyle}
            options={MODAL_STYLE_OPTIONS}
            onChange={setSettingsModalStyle}
            ariaLabel={m.settings_modal_style()}
          />
        ),
      },
      {
        title: m.settings_theme_color(),
        description: m.settings_theme_color_description(),
        keywords: m.settings_theme_color_keywords(),
        control: <ThemeColorPicker />,
      },
      {
        title: m.settings_light_background(),
        description: m.settings_light_background_description(),
        keywords: [
          m.settings_background_white(),
          m.settings_background_mist(),
          m.settings_background_warm(),
          m.settings_background_custom(),
        ].join(' '),
        control: (
          <FrostedBackgroundPicker
            value={lightBackground}
            options={[
              { value: 'default', label: m.settings_background_default() },
              { value: 'white', label: m.settings_background_white() },
              { value: 'mist', label: m.settings_background_mist() },
              { value: 'warm', label: m.settings_background_warm() },
              { value: 'custom', label: m.settings_background_custom() },
            ]}
            onChange={setLightBackground}
            customColor={customLightBackground}
            onCustomColorChange={setCustomLightBackground}
            customColorLabel={m.settings_custom_light_background_color()}
            ariaLabel={m.settings_light_background()}
          />
        ),
      },
      {
        title: m.settings_dark_background(),
        description: m.settings_dark_background_description(),
        keywords: [
          m.settings_background_cool(),
          m.settings_background_charcoal(),
          m.settings_background_black(),
          m.settings_background_custom(),
        ].join(' '),
        control: (
          <FrostedBackgroundPicker
            value={darkBackground}
            options={[
              {
                value: 'black',
                label: m.settings_background_default(),
                title: m.settings_background_black(),
              },
              { value: 'cool', label: m.settings_background_cool() },
              { value: 'charcoal', label: m.settings_background_charcoal() },
              { value: 'custom', label: m.settings_background_custom() },
            ]}
            onChange={setDarkBackground}
            customColor={customDarkBackground}
            onCustomColorChange={setCustomDarkBackground}
            customColorLabel={m.settings_custom_background_color()}
            ariaLabel={m.settings_dark_background()}
          />
        ),
      },
      {
        title: m.settings_sidebar_theme(),
        description: !capabilities.supportsSidebarTheme
          ? m.settings_layout_option_unavailable()
          : isGlobalDark
            ? m.settings_dark_mode_surface_hint()
            : m.settings_sidebar_theme_description(),
        keywords: m.settings_sidebar_theme_keywords(),
        control: (
          <FrostedSegmented
            value={sidebarTheme}
            options={SURFACE_THEME_OPTIONS}
            onChange={setSidebarTheme}
            ariaLabel={m.settings_sidebar_theme()}
            disabled={!capabilities.supportsSidebarTheme}
          />
        ),
      },
      {
        title: m.settings_header_theme(),
        description: !capabilities.supportsHeaderTheme
          ? m.settings_layout_option_unavailable()
          : isGlobalDark
            ? m.settings_dark_mode_surface_hint()
            : m.settings_header_theme_description(),
        keywords: m.settings_header_theme_keywords(),
        control: (
          <FrostedSegmented
            value={headerTheme}
            options={SURFACE_THEME_OPTIONS}
            onChange={setHeaderTheme}
            ariaLabel={m.settings_header_theme()}
            disabled={!capabilities.supportsHeaderTheme}
          />
        ),
      },
      {
        title: m.settings_restore_preferences(),
        description: m.settings_restore_preferences_description(),
        control: (
          <AlertDialog>
            <AlertDialogPrimitive.Trigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="lg-pill border-transparent shadow-none"
                />
              }
            >
              <RotateCcw />
              {m.settings_restore_defaults()}
            </AlertDialogPrimitive.Trigger>
            <AlertDialogContent data-settings-style={settingsModalStyle} className="lg-subdialog">
              <AlertDialogHeader>
                <AlertDialogTitle>{m.settings_confirm_restore_preferences()}</AlertDialogTitle>
                <AlertDialogDescription>
                  {m.settings_restore_preferences_description()}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{m.settings_cancel()}</AlertDialogCancel>
                <AlertDialogCancel variant="default" onClick={handleResetAll}>
                  {m.settings_restore_defaults()}
                </AlertDialogCancel>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ),
      },
    ],
    accessibility: [
      {
        title: m.settings_color_vision(),
        description: m.settings_color_vision_description(),
        keywords: m.settings_color_vision_keywords(),
        control: (
          <FrostedSegmented
            value={colorVision}
            options={[
              { value: 'standard', label: m.settings_vision_standard() },
              { value: 'red-green', label: m.settings_vision_red_green() },
              { value: 'blue-yellow', label: m.settings_vision_blue_yellow() },
              { value: 'monochrome', label: m.settings_vision_monochrome() },
            ]}
            onChange={setColorVision}
            ariaLabel={m.settings_color_vision()}
          />
        ),
      },
      {
        title: m.settings_enhanced_focus(),
        description: m.settings_enhanced_focus_description(),
        control: (
          <Checkbox
            aria-label={m.settings_enhanced_focus()}
            checked={enhancedFocus}
            onCheckedChange={setEnhancedFocus}
          />
        ),
      },
      ...(
        [
          ['reduced-motion', m.settings_reduced_motion(), m.settings_reduced_motion_description()],
          [
            'reduced-transparency',
            m.settings_reduced_transparency(),
            m.settings_reduced_transparency_description(),
          ],
          [
            'increased-contrast',
            m.settings_increased_contrast(),
            m.settings_increased_contrast_description(),
          ],
        ] as const
      ).map(([preference, title, description]) => ({
        title,
        description,
        control: (
          <FrostedSegmented
            value={accessibility[preference] ? 'always' : 'system'}
            options={[
              { value: 'system', label: m.settings_system_theme() },
              { value: 'always', label: m.settings_accessibility_always() },
            ]}
            onChange={(value) => setAccessibilityToggle(preference, value === 'always')}
            ariaLabel={title}
          />
        ),
      })),
      {
        title: m.settings_text_scale(),
        control: (
          <FrostedSegmented
            value={textScale}
            options={[
              { value: '100', label: '100%' },
              { value: '110', label: '110%' },
              { value: '125', label: '125%' },
            ]}
            onChange={setTextScale}
            ariaLabel={m.settings_text_scale()}
          />
        ),
      },
    ],
  }
}
