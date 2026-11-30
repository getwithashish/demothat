import * as React from 'react'
import { StatusPill } from '../../../components/ui/status-pill'
import { MicrophoneOff } from 'tabler-icons-react'
import { useStudioV2Store } from '../../../store/slices/studioV2Slice'
import { ICON_STROKE } from '../../../components/ui/icons'

const COOLDOWN_MS = 60000

export interface StudioMicAlertPillProps {
  className?: string
}

export const StudioMicAlertPill: React.FC<StudioMicAlertPillProps> = ({ className }) => {
  const { state, micLevel, dispatch } = useStudioV2Store()
  const [dismissedUntil, setDismissedUntil] = React.useState<number>(0)

  // VAD condition:
  // 1. Output mic is toggled ON
  // 2. A recording is currently PLAYING (so audience hears clip audio, not speaker mic)
  // 3. User is actively speaking (micLevel.speaking === true)
  // 4. Cooldown has elapsed
  const isPlayingRecording = state.playback.status === 'playing' && state.playback.currentId !== null
  const isSpeakingWhilePlaying = state.output.micOn && isPlayingRecording && micLevel.speaking
  const isCoolingDown = Date.now() < dismissedUntil

  const shouldShow = isSpeakingWhilePlaying && !isCoolingDown

  const handleDismiss = React.useCallback(() => {
    setDismissedUntil(Date.now() + COOLDOWN_MS)
  }, [])

  const handlePause = React.useCallback(() => {
    void dispatch({ type: 'playback/pause' })
    handleDismiss()
  }, [dispatch, handleDismiss])

  return (
    <div className={className} data-testid="studio-mic-alert-pill">
      <StatusPill
        open={shouldShow}
        message="Your audience can't hear you while a recording plays"
        icon={<MicrophoneOff size={16} strokeWidth={ICON_STROKE} className="text-warning" />}
        actionLabel="Pause recording"
        onAction={handlePause}
        onDismiss={handleDismiss}
        durationMs={10000}
        dismissLabel="Dismiss"
      />
    </div>
  )
}
