import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react'
import {
  PlayerPlay,
  PlayerPause,
  Microphone,
  MicrophoneOff,
  Minus,
  Video,
  Broadcast,
  GripHorizontal,
  FlipVertical,
  Headphones,
  HeadphonesOff,
  ChevronDown,
  ChevronUp,
  Repeat,
  Moon,
  AlertTriangle,
} from 'tabler-icons-react'
import { ICON_SIZE, ICON_STROKE } from '../components/ui/icons'
import { Button } from '../components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../components/ui/tooltip'
import { RollingNumber } from '../components/ui/rolling-number'
import { ProgressFill } from '../components/ui/progress-fill'
import { cn } from '../lib/utils'
import type { VirtualStudioStatus } from '../../shared/virtual-camera-types'
import type { Recording } from '../../shared/virtual-studio-types'
import { formatStudioTime } from '../../shared/virtual-studio-utils'
import { useStudioV2Store } from '../store/slices/studioV2Slice'
import { StudioMicAlertPill } from '../features/virtual-studio/v2/StudioMicAlertPill'
import { usePageLifecycle } from '../hooks/usePageLifecycle'

function MiniHudV2() {
  const { state, clock, loopbackUrls, dispatch, setHudExpanded, isInitialized } = useStudioV2Store()
  const [idleConfirmRec, setIdleConfirmRec] = useState<Recording | null>(null)
  const moonTriggerRef = useRef<HTMLButtonElement | null>(null)

  const currentRec = state.playback.currentId
    ? state.recordings.find((r) => r.id === state.playback.currentId) ?? null
    : null
  const currentPlaylistItem = state.playback.currentId
    ? state.playlist.find((p) => p.recordingId === state.playback.currentId) ?? null
    : null

  const isPlaying = state.playback.status === 'playing'
  const isLive = state.output.cameraOn
  const isMicOn = state.output.micOn
  const isMonitorOn = state.output.monitor
  const isMirrored = state.output.mirror
  const hudExpanded = state.ui.hudExpanded

  const positionMs = clock.currentId === state.playback.currentId ? clock.positionMs : state.playback.positionMs
  const durationMs = currentRec?.durationMs ?? 0
  const remainingMs = Math.max(0, durationMs - positionMs)
  const progress = durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0

  // Escape key closes idle audio confirmation dialog and returns focus to trigger
  useEffect(() => {
    if (!idleConfirmRec) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setIdleConfirmRec(null)
        moonTriggerRef.current?.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [idleConfirmRec])

  const handleToggleDrawer = useCallback(() => {
    const next = !hudExpanded
    void setHudExpanded(next, next ? 380 : 180)
  }, [hudExpanded, setHudExpanded])

  const handleMinimize = useCallback(async () => {
    if (window.electronAPI?.virtualStudio?.triggerAction) {
      await window.electronAPI.virtualStudio.triggerAction('toggle-hud')
    }
  }, [])

  const handleTogglePlay = useCallback(() => {
    if (isPlaying) {
      void dispatch({ type: 'playback/pause' })
    } else {
      void dispatch({ type: 'playback/play-main' })
    }
  }, [dispatch, isPlaying])

  const handleToggleMic = useCallback(() => {
    void dispatch({ type: 'output/set-mic', enabled: !isMicOn })
  }, [dispatch, isMicOn])

  const handleToggleMonitor = useCallback(() => {
    void dispatch({ type: 'output/set-monitor', enabled: !isMonitorOn })
  }, [dispatch, isMonitorOn])

  const handleToggleMirror = useCallback(() => {
    void dispatch({ type: 'output/set-mirror', mirrored: !isMirrored })
  }, [dispatch, isMirrored])

  const handleSetIdle = useCallback(
    (rec: Recording, btnEl: HTMLButtonElement | null) => {
      if (rec.hasAudio) {
        moonTriggerRef.current = btnEl
        setIdleConfirmRec(rec)
        return
      }
      void dispatch({
        type: 'idle/set-recording',
        recordingId: rec.id,
        muted: true,
      })
    },
    [dispatch],
  )

  const idleSource = state.idleSource
  const idleLabel =
    idleSource.type === 'webcam'
      ? 'Webcam'
      : state.recordings.find((r) => r.id === idleSource.recordingId)?.name ?? 'Recording'

  return (
    <main
      className="h-screen w-screen overflow-hidden p-1.5 flex flex-col justify-between bg-transparent select-none"
      data-testid="mini-hud-v2"
    >
      <div className="flex h-full w-full flex-col justify-between rounded-pv border border-line bg-panel p-2 shadow-[var(--sa-preview-shadow)] text-fg">
        {/* Draggable header bar */}
        <header
          style={{ WebkitAppRegion: 'drag' }}
          className="flex h-6 shrink-0 cursor-grab items-center justify-between pb-1.5 border-b border-line active:cursor-grabbing"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <GripHorizontal size={13} strokeWidth={ICON_STROKE} className="text-muted shrink-0" />
            {isLive ? (
              <>
                <span className="relative flex h-2 w-2 shrink-0">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-danger opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-danger" />
                </span>
                <span className="text-[11px] font-bold uppercase tracking-wider text-danger shrink-0">ON AIR</span>
              </>
            ) : (
              <>
                <span className="h-2 w-2 rounded-full bg-muted shrink-0" />
                <span className="text-[11px] font-semibold text-muted shrink-0">Not live</span>
              </>
            )}
            <span className="truncate text-[11px] font-medium text-fg">
              {currentRec ? currentRec.name : `Idle: ${idleLabel}`}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0" style={{ WebkitAppRegion: 'no-drag' }}>
            <Button
              variant="ghost"
              size="icon"
              onClick={handleToggleDrawer}
              aria-expanded={hudExpanded}
              aria-label={hudExpanded ? 'Collapse playlist drawer' : 'Expand playlist drawer'}
              title={hudExpanded ? 'Collapse playlist drawer' : 'Expand playlist drawer'}
              className="h-5 w-5 rounded text-muted hover:bg-ctl hover:text-fg"
            >
              {hudExpanded ? (
                <ChevronUp size={13} strokeWidth={ICON_STROKE} />
              ) : (
                <ChevronDown size={13} strokeWidth={ICON_STROKE} />
              )}
            </Button>

            <Button
              variant="ghost"
              size="icon"
              onClick={handleToggleMirror}
              className={cn(
                'h-5 w-5 rounded text-muted hover:bg-ctl hover:text-fg',
                isMirrored && 'text-accent bg-ctl',
              )}
              aria-label="Toggle Mirroring"
              title={isMirrored ? 'Mirroring ON' : 'Mirroring OFF'}
            >
              <FlipVertical size={13} strokeWidth={ICON_STROKE} />
            </Button>

            <Button
              variant="ghost"
              size="icon"
              onClick={handleMinimize}
              className="h-5 w-5 rounded text-muted hover:bg-ctl hover:text-fg"
              aria-label="Minimize Mini-HUD"
              title="Minimize Mini-HUD"
            >
              <Minus size={13} strokeWidth={ICON_STROKE} />
            </Button>
          </div>
        </header>

        {/* Loopback outgoing preview */}
        <div className="relative my-1 flex-1 min-h-0 w-full overflow-hidden rounded-ctl border border-line bg-stage">
          {loopbackUrls?.hudUrl ? (
            <img
              src={loopbackUrls.hudUrl}
              alt="Outgoing Studio Feed"
              className={cn('h-full w-full object-cover', isMirrored && '-scale-x-100')}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[11px] text-muted">
              {isInitialized ? 'Loopback ready' : 'Connecting…'}
            </div>
          )}

          {/* Time / countdown overlay */}
          {currentRec && (
            <div className="absolute inset-x-0 bottom-0 bg-panel/85 backdrop-blur-sm px-1.5 py-1 border-t border-line/50">
              <div className="flex items-center justify-between text-[11px] font-mono text-fg">
                <div className="flex items-center gap-1">
                  <RollingNumber value={formatStudioTime(positionMs)} />
                  <span className="text-muted">/</span>
                  <RollingNumber value={formatStudioTime(durationMs)} className="text-muted" />
                </div>
                <span className="text-[11px] text-muted">
                  {currentPlaylistItem?.loop
                    ? 'Looping'
                    : isPlaying
                      ? `Next in ${formatStudioTime(remainingMs)}`
                      : 'Paused'}
                </span>
              </div>
              <ProgressFill progress={progress} className="mt-1 h-1" />
            </div>
          )}
        </div>

        {/* One-line mic-off speech alert */}
        <StudioMicAlertPill compact className="my-0.5" />

        {/* Expandable playlist drawer */}
        {hudExpanded && (
          <section
            aria-label="HUD Playlist Drawer"
            className="my-1 max-h-40 overflow-y-auto rounded-ctl border border-line bg-stage p-1.5 flex flex-col gap-1"
            style={{ WebkitAppRegion: 'no-drag' }}
          >
            <div className="flex items-center justify-between px-1 pb-1 border-b border-line/60 text-[11px] text-muted">
              <span>Playlist ({state.playlist.length})</span>
              <span>When idle: {idleLabel}</span>
            </div>

            {state.playlist.length === 0 ? (
              <div className="py-2 text-center text-[11px] text-muted">No clips in playlist</div>
            ) : (
              state.playlist.map((item) => {
                const rec = state.recordings.find((r) => r.id === item.recordingId)
                const name = rec?.name ?? item.recordingId
                const isMissing = !rec || Boolean(rec.missing)
                const isCurrent = state.playback.currentId === item.recordingId

                return (
                  <div
                    key={item.recordingId}
                    className={cn(
                      'flex items-center justify-between gap-1 rounded px-1.5 py-1 text-[11px]',
                      isCurrent ? 'bg-accent/15 text-fg' : 'bg-panel/70 text-fg',
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{name}</div>
                      {isMissing && (
                        <div className="flex items-center gap-1 text-[11px] text-danger">
                          <AlertTriangle size={11} strokeWidth={ICON_STROKE} />
                          <span>File missing</span>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-0.5 shrink-0">
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={isMissing}
                        aria-label={`Play ${name}`}
                        title={`Play ${name}`}
                        onClick={() => void dispatch({ type: 'playback/play-card', recordingId: item.recordingId })}
                        className="h-6 w-6 rounded text-muted hover:text-fg"
                      >
                        <PlayerPlay size={12} strokeWidth={ICON_STROKE} />
                      </Button>

                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={isMissing}
                        aria-label={`Loop ${name}`}
                        title={`Loop ${name}`}
                        onClick={() => void dispatch({ type: 'playlist/toggle-loop', recordingId: item.recordingId })}
                        className={cn('h-6 w-6 rounded text-muted hover:text-fg', item.loop && 'text-accent bg-ctl')}
                      >
                        <Repeat size={12} strokeWidth={ICON_STROKE} />
                      </Button>

                      {rec && !isMissing && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Set ${name} as idle`}
                          title={`Set ${name} as idle`}
                          onClick={(e) => handleSetIdle(rec, e.currentTarget)}
                          className="h-6 w-6 rounded text-muted hover:text-fg"
                        >
                          <Moon size={12} strokeWidth={ICON_STROKE} />
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </section>
        )}

        {/* Footer controls */}
        <footer
          style={{ WebkitAppRegion: 'no-drag' }}
          className="flex h-7 shrink-0 items-center justify-between gap-1.5"
        >
          <Button
            variant={isPlaying ? 'primary' : 'secondary'}
            size="sm"
            onClick={handleTogglePlay}
            className="flex-1 h-7 gap-1 text-[11px] font-medium px-2"
            aria-label={isPlaying ? 'Pause' : 'Resume'}
          >
            {isPlaying ? (
              <>
                <PlayerPause size={13} strokeWidth={ICON_STROKE} />
                <span>Pause</span>
              </>
            ) : (
              <>
                <PlayerPlay size={13} strokeWidth={ICON_STROKE} />
                <span>Resume</span>
              </>
            )}
          </Button>

          <Button
            variant={!isMicOn ? 'destructive' : 'secondary'}
            size="sm"
            onClick={handleToggleMic}
            className={cn(
              'h-7 px-2 gap-1 text-[11px] font-medium transition-colors',
              !isMicOn && 'border border-danger/40 bg-danger/15 text-danger hover:bg-danger/25',
            )}
            aria-label={isMicOn ? 'Mic On' : 'Mic Off'}
          >
            {isMicOn ? (
              <>
                <Microphone size={13} strokeWidth={ICON_STROKE} />
                <span>Mic On</span>
              </>
            ) : (
              <>
                <MicrophoneOff size={13} strokeWidth={ICON_STROKE} />
                <span>Mic Off</span>
              </>
            )}
          </Button>

          <Button
            variant="secondary"
            size="sm"
            onClick={handleToggleMonitor}
            className={cn(
              'h-7 px-2 gap-1 text-[11px] font-medium transition-colors',
              !isMonitorOn && 'border border-warning/40 bg-warning/15 text-warning hover:bg-warning/25',
            )}
            aria-label="Toggle Monitor"
            title={isMonitorOn ? 'Monitor ON' : 'Monitor OFF'}
          >
            {isMonitorOn ? (
              <Headphones size={13} strokeWidth={ICON_STROKE} />
            ) : (
              <HeadphonesOff size={13} strokeWidth={ICON_STROKE} />
            )}
          </Button>
        </footer>
      </div>

      {/* Idle audio warning dialog */}
      {idleConfirmRec && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Idle clip audio confirmation"
          className="fixed inset-0 z-50 flex items-center justify-center bg-bg/70 p-3"
        >
          <div className="w-full max-w-xs rounded-lg border border-line bg-panel p-3 shadow-xl text-fg">
            <p className="text-[11px] leading-relaxed">
              <strong>{idleConfirmRec.name} has sound.</strong> Choose whether to keep it muted while idle.
            </p>
            <div className="mt-3 flex justify-end gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                className="text-[11px] h-7"
                onClick={() => {
                  setIdleConfirmRec(null)
                  moonTriggerRef.current?.focus()
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                className="text-[11px] h-7"
                onClick={() => {
                  void dispatch({
                    type: 'idle/set-recording',
                    recordingId: idleConfirmRec.id,
                    muted: true,
                  })
                  setIdleConfirmRec(null)
                  moonTriggerRef.current?.focus()
                }}
              >
                Use Muted
              </Button>
            </div>
          </div>
        </div>
      )}
    </main>
  )
}

export function MiniHudPage() {
  usePageLifecycle('MiniHudPage')
  const { featureFlags, init: initStudioV2 } = useStudioV2Store()
  const [status, setStatus] = useState<Partial<VirtualStudioStatus>>({
    isStreaming: true,
    activeSource: 'webcam',
    isMicMuted: false,
    isPlaying: false,
    isCameraActive: true,
    isMicActive: true,
    isMirrored: false,
    isLocalAudioMonitoringEnabled: true,
  })

  const [thumbnailDataUrl, setThumbnailDataUrl] = useState<string | null>(null)
  const webcamVideoRef = useRef<HTMLVideoElement>(null)
  const [cameraStreamError, setCameraStreamError] = useState(false)

  // Configure surface for transparency in tokens.css
  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-surface', 'mini-hud')
    return () => {
      document.documentElement.removeAttribute('data-surface')
    }
  }, [])

  // Initialize Studio V2 store if available
  useEffect(() => {
    if (!window.electronAPI?.studioV2) return
    let cleanup: (() => void) | undefined
    void initStudioV2().then((c) => {
      cleanup = c
    })
    return () => {
      cleanup?.()
    }
  }, [initStudioV2])

  // Sync studio status across windows via Electron IPC (V1 fallback)
  useEffect(() => {
    if (window.electronAPI?.virtualStudio?.getStatus) {
      window.electronAPI.virtualStudio
        .getStatus()
        .then((s) => {
          if (s) setStatus(s)
        })
        .catch(() => {})
    }

    if (window.electronAPI?.virtualStudio?.onStatusChange) {
      const unsub = window.electronAPI.virtualStudio.onStatusChange((newStatus) => {
        setStatus(newStatus)
      })
      return () => {
        unsub?.()
      }
    }
  }, [])

  // Subscribe to live outgoing thumbnail preview frames from streamer (V1 fallback)
  useEffect(() => {
    if (window.electronAPI?.virtualStudio?.onPreviewFrame) {
      const unsub = window.electronAPI.virtualStudio.onPreviewFrame((dataUrl) => {
        setThumbnailDataUrl(dataUrl)
      })
      return () => {
        unsub?.()
      }
    }
  }, [])

  const isV2 = Boolean(featureFlags.virtualStudioV2 && window.electronAPI?.studioV2)

  const isWebcam = status.activeSource === 'webcam'
  const isCameraActive = status.isCameraActive ?? true
  const webcamDeviceId = status.webcamDeviceId
  // Avoid duplicate USB camera capture if main editor window is actively streaming or providing preview frames
  const isMainEditorActive = Boolean(status.isStreaming || thumbnailDataUrl)

  // Manage physical webcam feed when source is webcam and main editor is not capturing it
  useEffect(() => {
    if (isV2) return
    let localStream: MediaStream | null = null
    const videoEl = webcamVideoRef.current

    if (isWebcam && isCameraActive && !isMainEditorActive) {
      const constraints: MediaStreamConstraints = {
        video: webcamDeviceId ? { deviceId: { exact: webcamDeviceId } } : true,
        audio: false,
      }

      navigator.mediaDevices
        ?.getUserMedia(constraints)
        .then((stream) => {
          localStream = stream
          if (videoEl) {
            videoEl.srcObject = stream
          }
          setCameraStreamError(false)
        })
        .catch(() => {
          setCameraStreamError(true)
        })
    }

    return () => {
      if (localStream) {
        localStream.getTracks().forEach((track) => track.stop())
      }
      if (videoEl) {
        videoEl.srcObject = null
      }
    }
  }, [isV2, isWebcam, isCameraActive, webcamDeviceId, isMainEditorActive])

  if (isV2) {
    return <MiniHudV2 />
  }

  // Minimize HUD window action
  const handleMinimize = async () => {
    if (window.electronAPI?.virtualStudio?.triggerAction) {
      await window.electronAPI.virtualStudio.triggerAction('toggle-hud')
    }
  }

  // Play/Pause demo action
  const handleTogglePlay = async () => {
    if (window.electronAPI?.virtualStudio?.triggerAction) {
      await window.electronAPI.virtualStudio.triggerAction('toggle-playback')
    }
  }

  // Mic mute action
  const handleToggleMicMute = async () => {
    if (window.electronAPI?.virtualStudio?.triggerAction) {
      await window.electronAPI.virtualStudio.triggerAction('toggle-mic-mute')
    }
  }

  // Mirror toggle action
  const handleToggleMirror = async () => {
    if (window.electronAPI?.virtualStudio?.triggerAction) {
      await window.electronAPI.virtualStudio.triggerAction('toggle-mirror')
    }
  }

  // Local audio monitor toggle action
  const handleToggleAudioMonitor = async () => {
    if (window.electronAPI?.virtualStudio?.triggerAction) {
      await window.electronAPI.virtualStudio.triggerAction('toggle-audio-monitor')
    }
  }

  const isPlaying = status.isPlaying ?? false
  const isMicMuted = status.isMicMuted ?? false
  const isMirrored = status.isMirrored ?? false
  const isLocalAudioMonitoringEnabled = status.isLocalAudioMonitoringEnabled ?? true

  return (
    <main className="h-screen w-screen overflow-hidden p-1.5 flex flex-col justify-between bg-transparent select-none">
      <div className="flex h-full w-full flex-col justify-between rounded-pv border border-line bg-panel p-2 shadow-[var(--sa-preview-shadow)] text-fg">
        {/* Draggable header bar using native OS window drag */}
        <header
          style={{ WebkitAppRegion: 'drag' }}
          className="flex h-6 shrink-0 cursor-grab items-center justify-between pb-1.5 border-b border-line active:cursor-grabbing"
        >
          <div className="flex items-center gap-1.5">
            <GripHorizontal size={13} strokeWidth={ICON_STROKE} className="text-muted shrink-0" />
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-danger opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-danger" />
            </span>
            <span className="text-[11px] font-bold uppercase tracking-wider text-danger">ON AIR</span>
            <span className="rounded bg-ctl px-1 py-0.2 text-[11px] text-muted font-medium">
              {isWebcam ? 'Webcam' : 'Canvas'}
            </span>
          </div>

          <div className="flex items-center gap-1" style={{ WebkitAppRegion: 'no-drag' }}>
            {/* Mirror toggle button */}
            <TooltipProvider delayDuration={200}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={handleToggleMirror}
                    className={cn(
                      'h-5 w-5 rounded text-muted hover:bg-ctl hover:text-fg',
                      isMirrored && 'text-accent bg-ctl',
                    )}
                    aria-label="Toggle Mirroring"
                    title={isMirrored ? 'Mirroring ON (Camera & HUD flipped)' : 'Mirroring OFF (Normal)'}
                  >
                    <FlipVertical size={13} strokeWidth={ICON_STROKE} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <span className="text-[11px]">
                    {isMirrored ? 'Mirroring ON (Camera & HUD flipped)' : 'Mirroring OFF (Normal)'}
                  </span>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>

            {/* Minimize button [-] */}
            <TooltipProvider delayDuration={200}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={handleMinimize}
                    className="h-5 w-5 rounded text-muted hover:bg-ctl hover:text-fg"
                    aria-label="Minimize Mini-HUD"
                    title="Minimize Mini-HUD"
                  >
                    <Minus size={13} strokeWidth={ICON_STROKE} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  <span className="text-[11px]">Minimize Mini-HUD</span>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
        </header>

        {/* Outgoing feed preview thumbnail */}
        <div className="relative my-1 flex-1 min-h-0 w-full overflow-hidden rounded-ctl border border-line bg-stage">
          {thumbnailDataUrl ? (
            <img src={thumbnailDataUrl} alt="Outgoing Feed" className="h-full w-full object-cover" />
          ) : isWebcam ? (
            <>
              <video
                ref={webcamVideoRef}
                autoPlay
                playsInline
                muted
                className={cn('h-full w-full object-cover', isMirrored && '-scale-x-100')}
              />
              {(cameraStreamError || isMainEditorActive) && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-stage text-muted">
                  <Video size={ICON_SIZE} strokeWidth={ICON_STROKE} />
                  <span className="text-[11px]">Webcam Feed</span>
                </div>
              )}
            </>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-stage p-1.5 text-center">
              <Broadcast size={20} strokeWidth={ICON_STROKE} className="text-accent animate-pulse" />
              <div className="text-[11px] font-medium text-fg">Canvas Outgoing Feed</div>
              <span className="text-[11px] text-muted">
                {isPlaying ? 'Streaming demo playback' : 'Playback paused'}
              </span>
            </div>
          )}

          {/* Source indicator chip */}
          <div className="absolute bottom-1 left-1 rounded border border-line/50 bg-panel/90 px-1 py-0.2 text-[11px] font-mono text-fg shadow-sm backdrop-blur-sm">
            {isWebcam ? 'LIVE WEBCAM' : 'CANVAS STREAM'}
          </div>
        </div>

        {/* Control Action Bar */}
        <footer
          style={{ WebkitAppRegion: 'no-drag' }}
          className="flex h-7 shrink-0 items-center justify-between gap-1.5"
        >
          <Button
            variant={isPlaying ? 'primary' : 'secondary'}
            size="sm"
            onClick={handleTogglePlay}
            className="flex-1 h-7 gap-1 text-[11px] font-medium px-2"
            title={
              isPlaying ? 'Pause Demo (Auto-return to physical webcam)' : 'Resume Demo (Auto-switch to canvas preview)'
            }
          >
            {isPlaying ? (
              <>
                <PlayerPause size={13} strokeWidth={ICON_STROKE} />
                <span>Pause Demo</span>
              </>
            ) : (
              <>
                <PlayerPlay size={13} strokeWidth={ICON_STROKE} />
                <span>Resume Demo</span>
              </>
            )}
          </Button>

          <Button
            variant={isMicMuted ? 'destructive' : 'secondary'}
            size="sm"
            onClick={handleToggleMicMute}
            className={cn(
              'h-7 px-2 gap-1 text-[11px] font-medium transition-colors',
              isMicMuted && 'border border-danger/40 bg-danger/15 text-danger hover:bg-danger/25',
            )}
            title={isMicMuted ? 'Unmute microphone' : 'Mute microphone'}
          >
            {isMicMuted ? (
              <>
                <MicrophoneOff size={13} strokeWidth={ICON_STROKE} />
                <span>Muted</span>
              </>
            ) : (
              <>
                <Microphone size={13} strokeWidth={ICON_STROKE} />
                <span>Mic On</span>
              </>
            )}
          </Button>

          {/* Local Audio Monitor toggle */}
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={handleToggleAudioMonitor}
                  className={cn(
                    'h-7 px-2 gap-1 text-[11px] font-medium transition-colors',
                    !isLocalAudioMonitoringEnabled &&
                      'border border-warning/40 bg-warning/15 text-warning hover:bg-warning/25',
                  )}
                  aria-label="Toggle Local Audio Monitoring"
                  title={
                    isLocalAudioMonitoringEnabled
                      ? 'Speaker monitoring ON (You hear playback)'
                      : 'Speaker monitoring OFF (Only meeting attendees hear playback)'
                  }
                >
                  {isLocalAudioMonitoringEnabled ? (
                    <Headphones size={13} strokeWidth={ICON_STROKE} />
                  ) : (
                    <HeadphonesOff size={13} strokeWidth={ICON_STROKE} />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                <span className="text-[11px]">
                  {isLocalAudioMonitoringEnabled
                    ? 'Speaker monitoring ON (You hear playback)'
                    : 'Speaker monitoring OFF (Only meeting attendees hear playback)'}
                </span>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </footer>
      </div>
    </main>
  )
}
