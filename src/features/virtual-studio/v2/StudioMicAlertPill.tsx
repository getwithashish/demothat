import * as React from 'react'
import { StatusPill } from '../../../components/ui/status-pill'
import { MicrophoneOff } from 'tabler-icons-react'
import { useStudioV2Store } from '../../../store/slices/studioV2Slice'
import { ICON_STROKE } from '../../../components/ui/icons'

const COOLDOWN_MS = 60000
const SPEECH_TRIGGER_MS = 800

export interface StudioMicAlertPillProps {
  className?: string
  compact?: boolean
}

export const StudioMicAlertPill: React.FC<StudioMicAlertPillProps> = ({ className, compact = false }) => {
  const { state, micLevel, dispatch } = useStudioV2Store()
  const [dismissedUntil, setDismissedUntil] = React.useState<number>(0)
  const [sustainedSpeaking, setSustainedSpeaking] = React.useState(false)
  const speechStartRef = React.useRef<number | null>(null)

  // VAD condition:
  // 1. Virtual camera is live
  // 2. A recording is currently PLAYING (so audience hears clip audio, not speaker mic)
  // 3. User is actively speaking (micLevel.speaking === true) for >= 800ms while micLive is false
  // 4. Cooldown has elapsed
  const isPlayingRecording = state.playback.status === 'playing' && state.playback.currentId !== null
  const isSpeakingNow =
    state.output.cameraOn && micLevel.speaking && !micLevel.micLive && (compact || isPlayingRecording)
  const isCoolingDown = Date.now() < dismissedUntil

  React.useEffect(() => {
    if (!isSpeakingNow || isCoolingDown) {
      speechStartRef.current = null
      setSustainedSpeaking(false)
      return
    }

    if (speechStartRef.current === null) {
      speechStartRef.current = Date.now()
    }

    const elapsed = Date.now() - speechStartRef.current
    if (elapsed >= SPEECH_TRIGGER_MS) {
      setSustainedSpeaking(true)
      return
    }

    const remaining = SPEECH_TRIGGER_MS - elapsed
    const timer = window.setTimeout(() => {
      setSustainedSpeaking(true)
    }, remaining)

    return () => {
      window.clearTimeout(timer)
    }
  }, [isSpeakingNow, isCoolingDown, micLevel])

  const shouldShow = sustainedSpeaking && isSpeakingNow && !isCoolingDown

  const handleDismiss = React.useCallback(() => {
    speechStartRef.current = null
    setSustainedSpeaking(false)
    setDismissedUntil(Date.now() + COOLDOWN_MS)
  }, [])

  const handlePause = React.useCallback(() => {
    void dispatch({ type: 'playback/pause' })
    handleDismiss()
  }, [dispatch, handleDismiss])

  if (!shouldShow) return null

  return (
    <div className={className} data-testid="studio-mic-alert-pill">
      <StatusPill
        open={shouldShow}
        message={
          compact
            ? "Audience can't hear you — mic off during clip"
            : "Your audience can't hear you while a recording plays"
        }
        icon={<MicrophoneOff size={16} strokeWidth={ICON_STROKE} className="text-warning" />}
        actionLabel={compact ? undefined : 'Pause recording'}
        onAction={compact ? undefined : handlePause}
        onDismiss={handleDismiss}
        durationMs={10000}
        dismissLabel="Dismiss"
      />
    </div>
  )
}
