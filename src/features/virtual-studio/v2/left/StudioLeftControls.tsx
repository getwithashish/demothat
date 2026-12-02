import * as React from 'react'
import { Video, Microphone, Lock, Check, AlertTriangle } from 'tabler-icons-react'
import { useStudioV2Store } from '../../../../store/slices/studioV2Slice'
import { useDeviceManager } from '../../../../hooks/useDeviceManager'
import { SegmentedControl } from '../../../../components/ui/segmented-control'
import { Slider } from '../../../../components/ui/slider'
import { Switch } from '../../../../components/ui/switch'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '../../../../components/ui/select'
import { Disclosure, DisclosureTrigger, DisclosureContent } from '../../../../components/ui/disclosure'
import { isStudioSetupComplete } from '../../../../../shared/virtual-studio-utils'
import { ICON_STROKE } from '../../../../components/ui/icons'
import { cn } from '../../../../lib/utils'

export interface StudioLeftControlsProps {
  className?: string
  onOpenSetupTray?: () => void
}

export const StudioLeftControls: React.FC<StudioLeftControlsProps> = ({ className, onOpenSetupTray }) => {
  const { state, dispatch } = useStudioV2Store()
  const { webcams, mics, isInitializing } = useDeviceManager()

  const setupComplete = isStudioSetupComplete(state.setup)
  const isLocked = !setupComplete
  const completedSetupSteps = [
    state.setup.steps.driver,
    state.setup.steps.permissions,
    state.setup.steps.tested,
  ].filter(Boolean).length

  // ── Handlers ─────────────────────────────────────────────────────────────

  const handleContentChange = (content: 'raw' | 'effects') => {
    void dispatch({ type: 'output/set-content', content })
  }

  const handleClipVolumeChange = (v: number) => {
    void dispatch({ type: 'output/set-clip-volume', volume: v / 100 })
  }

  const handleMicVolumeChange = (v: number) => {
    void dispatch({ type: 'output/set-mic-volume', volume: v / 100 })
  }

  const handleCameraToggle = (checked: boolean) => {
    if (isLocked) {
      onOpenSetupTray?.()
      return
    }
    void dispatch({ type: 'output/set-camera', enabled: checked })
  }

  const handleMicToggle = (checked: boolean) => {
    if (isLocked) {
      onOpenSetupTray?.()
      return
    }
    void dispatch({ type: 'output/set-mic', enabled: checked })
  }

  const handleMonitorToggle = (checked: boolean) => {
    void dispatch({ type: 'output/set-monitor', enabled: checked })
  }

  const handleMirrorToggle = (checked: boolean) => {
    void dispatch({ type: 'output/set-mirror', mirrored: checked })
  }

  const handleAvSyncChange = (v: number) => {
    void dispatch({ type: 'output/set-av-sync', avSyncMs: v })
  }

  const handleWebcamSelect = (id: string) => {
    void dispatch({ type: 'output/set-webcam-device', deviceId: id === 'none' ? null : id })
  }

  const handleMicSelect = (id: string) => {
    void dispatch({ type: 'output/set-mic-device', deviceId: id === 'none' ? null : id })
  }

  return (
    <div
      className={cn(
        'w-[280px] shrink-0 border-r border-line bg-panel p-4 flex flex-col justify-between overflow-y-auto select-none',
        className,
      )}
      data-testid="studio-left-controls"
    >
      <div className="flex flex-col gap-6">
        {/* Section 1: Source Selection */}
        <div className="flex flex-col gap-2.5">
          <label className="text-xs font-medium uppercase tracking-wider text-muted">Source</label>

          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Video size={14} strokeWidth={ICON_STROKE} className="text-muted shrink-0" />
              <Select
                value={state.output.webcamDeviceId ?? 'none'}
                onValueChange={handleWebcamSelect}
                disabled={isInitializing}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Select Camera" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No Camera</SelectItem>
                  {webcams.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-2">
              <Microphone size={14} strokeWidth={ICON_STROKE} className="text-muted shrink-0" />
              <Select
                value={state.output.micDeviceId ?? 'none'}
                onValueChange={handleMicSelect}
                disabled={isInitializing}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Select Microphone" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No Microphone</SelectItem>
                  {mics.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>

        {/* Section 2: Video Content */}
        <div className="flex flex-col gap-2.5">
          <label className="text-xs font-medium uppercase tracking-wider text-muted">Video Content</label>
          <SegmentedControl<'raw' | 'effects'>
            size="sm"
            value={state.output.content}
            onChange={handleContentChange}
            options={[
              { value: 'raw', label: 'Raw footage' },
              { value: 'effects', label: 'With effects' },
            ]}
          />
        </div>

        {/* Section 3: Volume Controls */}
        <div className="flex flex-col gap-2.5">
          <label className="text-xs font-medium uppercase tracking-wider text-muted">Volume</label>

          <div className="flex flex-col gap-3">
            <Slider
              label="Clip audio"
              min={0}
              max={100}
              step={1}
              value={Math.round(state.output.clipVolume * 100)}
              onChange={handleClipVolumeChange}
              formatValue={(v) => `${v}%`}
            />
            <Slider
              label="Microphone"
              min={0}
              max={100}
              step={1}
              value={Math.round(state.output.micVolume * 100)}
              onChange={handleMicVolumeChange}
              formatValue={(v) => `${v}%`}
            />
          </div>
        </div>

        {/* Section 4: Output Toggles */}
        <div className="flex flex-col gap-2.5">
          <label className="text-xs font-medium uppercase tracking-wider text-muted">Output</label>

          <div className="flex flex-col gap-2 rounded-ctl border border-line bg-ctl/40 p-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-fg flex items-center gap-1.5">
                Virtual camera
                {isLocked && <Lock size={12} strokeWidth={ICON_STROKE} className="text-warning" />}
              </span>
              <Switch
                checked={state.output.cameraOn}
                onCheckedChange={handleCameraToggle}
                disabled={isLocked}
                aria-label="Toggle virtual camera"
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-xs text-fg flex items-center gap-1.5">
                Virtual microphone
                {isLocked && <Lock size={12} strokeWidth={ICON_STROKE} className="text-warning" />}
              </span>
              <Switch
                checked={state.output.micOn}
                onCheckedChange={handleMicToggle}
                disabled={isLocked}
                aria-label="Toggle virtual microphone"
              />
            </div>

            <div className="flex items-center justify-between pt-1 border-t border-line/50">
              <span className="text-xs text-fg">Audio monitor</span>
              <Switch
                checked={state.output.monitor}
                onCheckedChange={handleMonitorToggle}
                aria-label="Toggle audio monitor"
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-xs text-fg">Mirror video</span>
              <Switch
                checked={state.output.mirror}
                onCheckedChange={handleMirrorToggle}
                aria-label="Toggle mirror video"
              />
            </div>

            {/* Lock status button if setup incomplete */}
            {isLocked && (
              <button
                id="studio-setup-pill-trigger"
                onClick={onOpenSetupTray}
                className="mt-1 flex flex-col items-center justify-center gap-0.5 rounded-ctl bg-warning/10 py-1.5 px-2 text-xs font-medium text-warning transition-colors hover:bg-warning/20"
              >
                <span className="flex items-center gap-1.5">
                  <Lock size={12} strokeWidth={ICON_STROKE} />
                  {`Finish setup, ${completedSetupSteps}/3`}
                </span>
                <span className="text-[11px] opacity-85">Finish setup to go live</span>
              </button>
            )}
          </div>

          {/* Advanced A/V Sync Disclosure */}
          <Disclosure className="mt-1">
            <DisclosureTrigger className="text-xs text-muted hover:text-fg">Advanced</DisclosureTrigger>
            <DisclosureContent className="pt-2">
              <Slider
                label="A/V Lip Sync"
                min={-2000}
                max={3000}
                step={10}
                value={state.output.avSyncMs}
                onChange={handleAvSyncChange}
                formatValue={(v) => `${v > 0 ? `+${v}` : v}ms`}
              />
            </DisclosureContent>
          </Disclosure>
        </div>
      </div>

      {/* Footer Status Line */}
      <div className="pt-4 border-t border-line flex items-center gap-2 text-xs text-muted">
        {setupComplete ? (
          <>
            <Check size={14} strokeWidth={ICON_STROKE} className="text-ok shrink-0" />
            <span>Drivers ready, 1080p, 30 fps</span>
          </>
        ) : (
          <>
            <AlertTriangle size={14} strokeWidth={ICON_STROKE} className="text-warning shrink-0" />
            <span>Setup required, 1080p, 30 fps</span>
          </>
        )}
      </div>
    </div>
  )
}
