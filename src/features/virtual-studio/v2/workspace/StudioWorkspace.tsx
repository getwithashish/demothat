import * as React from 'react'
import { StudioLeftControls } from '../left/StudioLeftControls'
import { StudioCenterStage } from '../center/StudioCenterStage'
import { StudioPlaylistPanel } from '../right/StudioPlaylistPanel'
import { StudioMicAlertPill } from '../StudioMicAlertPill'
import { useStudioV2Store } from '../../../../store/slices/studioV2Slice'
import { cn } from '../../../../lib/utils'

export interface StudioWorkspaceProps {
  className?: string
  onOpenSetupTray?: () => void
}

export const StudioWorkspace: React.FC<StudioWorkspaceProps> = ({
  className,
  onOpenSetupTray,
}) => {
  const { init, isInitialized } = useStudioV2Store()

  // Initialize store and IPC listeners on mount
  React.useEffect(() => {
    let cleanup: (() => void) | undefined
    void init().then((c) => {
      cleanup = c
    })
    return () => {
      cleanup?.()
    }
  }, [init])

  if (!isInitialized) {
    return (
      <div className="flex-1 flex items-center justify-center bg-bg text-muted text-xs">
        Loading Studio...
      </div>
    )
  }

  return (
    <div
      className={cn('relative flex-1 flex overflow-hidden bg-bg', className)}
      data-testid="studio-workspace"
    >
      {/* Column 1: Left Settings Controls */}
      <StudioLeftControls onOpenSetupTray={onOpenSetupTray} />

      {/* Column 2: Center Stage (Preview + Transport + Recordings Library) */}
      <StudioCenterStage onOpenSetupTray={onOpenSetupTray} />

      {/* Column 3: Right Playlist Panel */}
      <StudioPlaylistPanel />

      {/* Floating VAD Speaking Alert Pill */}
      <div className="absolute top-4 left-1/2 -translate-x-1/2 z-50 pointer-events-auto">
        <StudioMicAlertPill />
      </div>
    </div>
  )
}
