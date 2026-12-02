import { useEditorStore } from '../../store/editorStore'
import { useStudioV2Store } from '../../store/slices/studioV2Slice'
import { Switch } from '../ui/switch'
import { Section } from '../ui/section'
import { ToggleRow } from '../ui/toggle-row'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Moon, Sun } from 'tabler-icons-react'
import { ICON_SIZE, ICON_STROKE } from '../ui/icons'
import { PanelHeader } from '../editor/PanelHeader'
import { useShallow } from 'zustand/react/shallow'
import { useState, useEffect } from 'react'
import { START_MODE_SETTINGS_KEY, HIDE_STUDIO_SETTINGS_KEY } from '../../../shared/virtual-studio-types'

const AUTO_SAVE_INTERVALS = [
  { value: '15', label: 'Every 15 seconds' },
  { value: '30', label: 'Every 30 seconds' },
  { value: '60', label: 'Every minute' },
  { value: '300', label: 'Every 5 minutes' },
]

export function GeneralTab() {
  const { featureFlags, dispatch: dispatchStudio, init: initStudioV2 } = useStudioV2Store()
  const [startMode, setStartMode] = useState<string>('edit')
  const [hideStudio, setHideStudio] = useState<boolean>(false)

  useEffect(() => {
    let cleanup: (() => void) | undefined
    void initStudioV2().then((c) => {
      cleanup = c
    })
    void window.electronAPI.getSetting(START_MODE_SETTINGS_KEY).then((v) => {
      if (v === 'dock' || v === 'edit' || v === 'studio') setStartMode(v)
    })
    void window.electronAPI.getSetting(HIDE_STUDIO_SETTINGS_KEY).then((v) => {
      if (typeof v === 'boolean') setHideStudio(v)
    })
    return () => {
      cleanup?.()
    }
  }, [initStudioV2])

  const handleStartModeChange = (val: string) => {
    setStartMode(val)
    window.electronAPI.setSetting(START_MODE_SETTINGS_KEY, val)
  }

  const handleHideStudioChange = (val: boolean) => {
    setHideStudio(val)
    window.electronAPI.setSetting(HIDE_STUDIO_SETTINGS_KEY, val)
  }

  const handleRerunSetup = () => {
    void dispatchStudio({ type: 'setup/reset' })
  }

  const { mode, toggleMode, autoSaveEnabled, autoSaveIntervalSec, setAutoSaveEnabled, setAutoSaveIntervalSec } =
    useEditorStore(
      useShallow((state) => ({
        mode: state.mode,
        toggleMode: state.toggleMode,
        autoSaveEnabled: state.autoSaveEnabled,
        autoSaveIntervalSec: state.autoSaveIntervalSec,
        setAutoSaveEnabled: state.setAutoSaveEnabled,
        setAutoSaveIntervalSec: state.setAutoSaveIntervalSec,
      })),
    )

  return (
    <div className="flex h-full flex-col">
      <PanelHeader title="General" subtitle="Appearance" />
      <div className="min-h-0 flex-1 overflow-y-auto stable-scrollbar">
        <Section first label="Appearance">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-ui text-fg">Theme</div>
              <p className="text-sm text-muted">Switch between light and dark mode.</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Sun size={ICON_SIZE} strokeWidth={ICON_STROKE} className="text-muted" />
              <Switch checked={mode === 'dark'} onCheckedChange={toggleMode} />
              <Moon size={ICON_SIZE} strokeWidth={ICON_STROKE} className="text-muted" />
            </div>
          </div>
        </Section>

        <Section label="Auto-save">
          <div className="space-y-3.5">
            <ToggleRow
              id="auto-save-enabled"
              label="Auto-save while editing"
              description="Saves in the background. Unsaved projects are written to a recovery copy."
              checked={autoSaveEnabled}
              onCheckedChange={setAutoSaveEnabled}
            />
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-ui text-fg">Interval</div>
                <p className="text-sm text-muted">How often to save while there are unsaved changes.</p>
              </div>
              <Select
                value={String(autoSaveIntervalSec)}
                onValueChange={(value) => setAutoSaveIntervalSec(Number(value))}
                disabled={!autoSaveEnabled}
              >
                <SelectTrigger variant="minimal" className="w-[170px]" aria-label="Auto-save interval">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {AUTO_SAVE_INTERVALS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </Section>

        {featureFlags.virtualStudioV2 && (
          <Section label="Virtual Studio">
            <div className="space-y-3.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-ui text-fg">Default Start Mode</div>
                  <p className="text-sm text-muted">Which workspace opens when DemoThat starts.</p>
                </div>
                <Select value={startMode} onValueChange={handleStartModeChange}>
                  <SelectTrigger variant="minimal" className="w-[140px]" aria-label="Default start mode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    <SelectItem value="dock">Dock</SelectItem>
                    <SelectItem value="edit">Edit</SelectItem>
                    <SelectItem value="studio">Studio</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <ToggleRow
                id="hide-studio-toggle"
                label="Hide Studio workspace"
                description="Hides Studio controls from the header and Dock (for edit-only users)."
                checked={hideStudio}
                onCheckedChange={handleHideStudioChange}
              />

              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="min-w-0">
                  <div className="text-ui text-fg">Driver Setup</div>
                  <p className="text-sm text-muted">Re-run the initial 3-step setup walkthrough.</p>
                </div>
                <button
                  onClick={handleRerunSetup}
                  className="rounded-ctl border border-line bg-ctl px-3 py-1.5 text-xs font-medium text-fg hover:bg-ctl-hover transition-colors"
                >
                  Reset setup
                </button>
              </div>
            </div>
          </Section>
        )}
      </div>
    </div>
  )
}
