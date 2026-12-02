import * as React from 'react'
import {
  PlayerPlay,
  PlayerPause,
  PlayerSkipBack,
  PlayerSkipForward,
  Plus,
  Video,
  FileAlert,
  Edit,
  Check,
  Volume,
  VolumeOff,
} from 'tabler-icons-react'
import { useStudioV2Store } from '../../../../store/slices/studioV2Slice'
import { TimelineScrubber } from '../../../../components/editor/TimelineScrubber'
import { RollingNumber } from '../../../../components/ui/rolling-number'
import { formatStudioTime, interpolateClockMs, isStudioSetupComplete } from '../../../../../shared/virtual-studio-utils'
import { ICON_STROKE } from '../../../../components/ui/icons'
import { SUPPORTED_STUDIO_VIDEO_EXTENSIONS, type Recording } from '../../../../../shared/virtual-studio-types'
import { cn } from '../../../../lib/utils'

export interface StudioCenterStageProps {
  className?: string
  onOpenSetupTray?: () => void
}

export const StudioCenterStage: React.FC<StudioCenterStageProps> = ({
  className,
  onOpenSetupTray: _onOpenSetupTray,
}) => {
  const { state, clock, micLevel, loopbackUrls, dispatch, importMedia, locateMedia, startStudioRecording } =
    useStudioV2Store()

  const [hoveredCardId, setHoveredCardId] = React.useState<string | null>(null)
  const [renamingId, setRenamingId] = React.useState<string | null>(null)
  const [renameText, setRenameText] = React.useState('')
  const [nowMs, setNowMs] = React.useState(Date.now())
  const [visibleStart, setVisibleStart] = React.useState(0)
  const [ingestError, setIngestError] = React.useState<string | null>(null)
  const [lastFailedPaths, setLastFailedPaths] = React.useState<string[] | undefined>(undefined)

  // Keep a 30Hz monotonic interpolation tick for smooth position tracking
  React.useEffect(() => {
    if (clock.status !== 'playing') return
    const id = setInterval(() => setNowMs(Date.now()), 33)
    return () => clearInterval(id)
  }, [clock.status])

  // Current playing recording
  const currentRecording = React.useMemo(() => {
    if (!state.playback.currentId) return null
    return state.recordings.find((r) => r.id === state.playback.currentId) ?? null
  }, [state.playback.currentId, state.recordings])

  const durationMs = currentRecording?.durationMs ?? 0
  const effectiveClock =
    clock.currentId === state.playback.currentId
      ? clock
      : {
          ...clock,
          currentId: state.playback.currentId,
          positionMs: state.playback.positionMs,
          status: state.playback.status,
        }
  const currentPosMs = interpolateClockMs(effectiveClock, nowMs, durationMs)

  // Stream status chip
  const isCameraLive = state.output.cameraOn && (isStudioSetupComplete(state.setup) || state.setup.skipped)
  const isPlaying = state.playback.status === 'playing'

  let statusLabel = 'Not live'
  let dotColor = 'bg-muted'
  if (isCameraLive) {
    if (isPlaying && currentRecording) {
      statusLabel = `On air, ${currentRecording.name}`
      dotColor = 'bg-danger animate-pulse'
    } else {
      statusLabel = 'Idle, Webcam'
      dotColor = 'bg-ok'
    }
  }

  // ── Transport Handlers ────────────────────────────────────────────────────

  const handlePlayPause = () => {
    if (isPlaying) {
      void dispatch({ type: 'playback/pause' })
    } else {
      void dispatch({ type: 'playback/play-main' })
    }
  }

  const handlePrev = () => {
    void dispatch({ type: 'playback/prev' })
  }

  const handleNext = () => {
    void dispatch({ type: 'playback/next' })
  }

  const handleSeek = (pos: number) => {
    void dispatch({ type: 'playback/seek', positionMs: pos })
  }

  const runImport = async (paths?: string[]) => {
    setIngestError(null)
    try {
      const results = await importMedia(paths)
      const failed = results?.find((r) => !r.ok)
      if (failed) {
        setIngestError(failed.error ?? 'Failed to import video')
        setLastFailedPaths(paths)
      } else {
        setLastFailedPaths(undefined)
      }
    } catch (err) {
      setIngestError(err instanceof Error ? err.message : 'Import failed')
      setLastFailedPaths(paths)
    }
  }

  const handleImportFiles = async () => {
    await runImport()
  }

  const handleStartRename = (rec: Recording) => {
    setRenamingId(rec.id)
    setRenameText(rec.name)
  }

  const handleCommitRename = (id: string) => {
    if (renameText.trim()) {
      void dispatch({ type: 'recording/rename', id, name: renameText.trim() })
    }
    setRenamingId(null)
  }

  const handleLocate = async (id: string) => {
    await locateMedia(id)
  }

  return (
    <div
      className={cn('flex-1 flex flex-col justify-between overflow-hidden bg-bg select-none', className)}
      data-testid="studio-center-stage"
    >
      {/* ── Top Half: Live Preview & Transport ───────────────────────────── */}
      <div className="flex-1 flex flex-col items-center justify-center p-6 min-h-0">
        <div className="w-full max-w-3xl flex flex-col gap-3">
          {/* 16:9 Output Screen */}
          <div className="relative aspect-video max-h-[380px] w-full rounded-panel border border-line bg-panel overflow-hidden shadow-modal flex items-center justify-center">
            {loopbackUrls?.previewUrl && isCameraLive ? (
              <img src={loopbackUrls.previewUrl} alt="Studio output preview" className="h-full w-full object-contain" />
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 text-muted">
                <Video size={36} strokeWidth={ICON_STROKE} className="opacity-40" />
                <span className="text-xs">{isCameraLive ? 'Standby' : 'Virtual camera output is off'}</span>
              </div>
            )}

            {/* Top-left Chip: Status */}
            <div className="absolute top-3 left-3 flex items-center gap-2 rounded-full border border-line/60 bg-panel/85 backdrop-blur-md px-3 py-1 shadow-sm">
              <span className={cn('h-2 w-2 rounded-full', dotColor)} />
              <span className="text-xs font-medium text-fg max-w-[200px] truncate">{statusLabel}</span>
            </div>

            {/* Top-right Chip: Resolution & FPS */}
            <div className="absolute top-3 right-3 rounded-full border border-line/60 bg-panel/85 backdrop-blur-md px-2.5 py-1 text-xs text-muted font-mono shadow-sm">
              1080p, 30 fps
            </div>

            {/* Bottom Mic Meter */}
            <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between rounded-ctl border border-line/60 bg-panel/90 backdrop-blur-md px-3 py-1.5 text-xs shadow-sm">
              <div className="flex items-center gap-2 text-muted">
                {state.output.micOn && !isPlaying && state.idleSource.type === 'webcam' ? (
                  <Volume size={14} strokeWidth={ICON_STROKE} className="text-ok" />
                ) : (
                  <VolumeOff size={14} strokeWidth={ICON_STROKE} className="text-muted" />
                )}
                <span className="font-medium text-fg">
                  {state.output.micOn && !isPlaying && state.idleSource.type === 'webcam' ? 'Mic live' : 'Mic off'}
                </span>
              </div>

              {/* RMS Level Bar */}
              <div className="w-36 h-1.5 rounded-full bg-ctl overflow-hidden flex items-center">
                <div
                  className={cn(
                    'h-full rounded-full transition-all duration-75',
                    micLevel.speaking ? 'bg-ok' : 'bg-accent/60',
                  )}
                  style={{ width: `${Math.min(100, Math.round(micLevel.rms * 100))}%` }}
                />
              </div>
            </div>
          </div>

          {/* Transport Bar */}
          <div className="flex items-center gap-3 rounded-panel border border-line bg-panel p-2.5 shadow-sm">
            <button
              onClick={handlePrev}
              aria-label="Previous recording"
              className="p-1.5 rounded-ctl text-muted hover:text-fg hover:bg-ctl transition-colors"
            >
              <PlayerSkipBack size={16} strokeWidth={ICON_STROKE} />
            </button>

            <button
              onClick={handlePlayPause}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              className="p-2 rounded-full bg-accent text-on-accent hover:opacity-90 active:scale-95 transition-transform"
            >
              {isPlaying ? (
                <PlayerPause size={18} strokeWidth={ICON_STROKE} />
              ) : (
                <PlayerPlay size={18} strokeWidth={ICON_STROKE} />
              )}
            </button>

            <button
              onClick={handleNext}
              aria-label="Next recording"
              className="p-1.5 rounded-ctl text-muted hover:text-fg hover:bg-ctl transition-colors"
            >
              <PlayerSkipForward size={16} strokeWidth={ICON_STROKE} />
            </button>

            {/* Position Time */}
            <span className="text-xs font-mono text-fg tabular-nums min-w-[42px]">
              <RollingNumber value={formatStudioTime(currentPosMs)} />
            </span>

            {/* Scrubber */}
            <div className="flex-1">
              <TimelineScrubber
                min={0}
                max={durationMs}
                value={currentPosMs}
                onChange={handleSeek}
                disabled={!currentRecording}
              />
            </div>

            {/* Duration Time */}
            <span className="text-xs font-mono text-muted tabular-nums min-w-[42px]">
              {formatStudioTime(durationMs)}
            </span>
          </div>
        </div>
      </div>

      {/* ── Bottom Half: Media Library Strip ────────────────────────────── */}
      <div
        className="h-56 shrink-0 border-t border-line bg-panel/50 p-4 flex flex-col gap-3"
        data-testid="studio-recordings-strip"
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files') || e.dataTransfer?.files?.length) {
            e.preventDefault()
          }
        }}
        onDrop={(e) => {
          const files = e.dataTransfer?.files
          if (files && files.length > 0) {
            e.preventDefault()
            const validExts = new Set<string>(SUPPORTED_STUDIO_VIDEO_EXTENSIONS)
            const paths = Array.from(files)
              .map((f) => (f as File & { path?: string }).path ?? f.name)
              .filter((p) => {
                const ext = p.split('.').pop()?.toLowerCase() ?? ''
                return validExts.has(ext)
              })
            if (paths.length > 0) {
              void runImport(paths)
            }
          }
        }}
      >
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex flex-col">
            <span className="text-xs font-medium text-fg">
              Recordings, hover to preview privately, drag into the playlist to go on air
            </span>
            {hoveredCardId && (
              <span className="text-[11px] text-muted">Only you hear this · Headphones recommended on calls</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {ingestError && (
              <div className="flex items-center gap-1.5 rounded-ctl border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] text-danger">
                <span>{ingestError}</span>
                <button
                  type="button"
                  onClick={() => void runImport(lastFailedPaths)}
                  className="font-semibold underline hover:opacity-80"
                >
                  Retry
                </button>
              </div>
            )}
            <button
              onClick={handleImportFiles}
              className="flex items-center gap-1.5 rounded-ctl border border-line bg-ctl px-2.5 py-1.5 text-xs font-medium text-fg hover:bg-ctl-hover transition-colors"
            >
              <Plus size={14} strokeWidth={ICON_STROKE} />
              Upload video
            </button>
            <button
              onClick={() => void startStudioRecording()}
              className="flex items-center gap-1.5 rounded-ctl bg-accent px-2.5 py-1.5 text-xs font-medium text-on-accent hover:opacity-90 transition-opacity"
            >
              Record
            </button>
          </div>
        </div>

        {/* Card Strip */}
        <div
          className="flex-1 flex gap-3 overflow-x-auto pb-1 items-center"
          onScroll={(e) => {
            if (state.recordings.length > 50) {
              const nextStart = Math.max(0, Math.floor(e.currentTarget.scrollLeft / 188))
              setVisibleStart(nextStart)
            }
          }}
        >
          <button
            type="button"
            onClick={handleImportFiles}
            className="h-28 w-24 shrink-0 rounded-ctl border border-dashed border-line bg-ctl/40 flex flex-col items-center justify-center gap-1 text-xs font-medium text-muted hover:border-accent hover:text-fg transition-colors"
          >
            <Plus size={16} strokeWidth={ICON_STROKE} />
            <span>+ New</span>
          </button>
          {state.recordings.length === 0 ? (
            <div className="w-full flex flex-col items-center justify-center text-muted gap-1.5 py-6">
              <span className="text-xs">No recordings in your library yet</span>
              <button onClick={handleImportFiles} className="text-xs text-accent underline hover:opacity-80">
                Import video clips
              </button>
            </div>
          ) : (
            (state.recordings.length > 50
              ? state.recordings.slice(visibleStart, visibleStart + 24)
              : state.recordings
            ).map((rec) => {
              const isHovered = hoveredCardId === rec.id
              const isRenaming = renamingId === rec.id
              const isMissing = rec.missing

              return (
                <div
                  key={rec.id}
                  draggable={!isMissing}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/x-studio-recording-id', rec.id)
                  }}
                  onMouseEnter={() => setHoveredCardId(rec.id)}
                  onMouseLeave={() => setHoveredCardId(null)}
                  className={cn(
                    'group relative w-44 shrink-0 rounded-ctl border bg-ctl/60 overflow-hidden flex flex-col transition-all cursor-grab active:cursor-grabbing',
                    isHovered ? 'border-accent shadow-md' : 'border-line hover:border-line/80',
                    isMissing && 'border-danger/60 bg-danger/5 cursor-default',
                  )}
                >
                  {/* Card Thumbnail / Hover Preview */}
                  <div className="relative aspect-video w-full bg-panel overflow-hidden">
                    {isMissing ? (
                      <div className="h-full w-full flex flex-col items-center justify-center gap-1 text-danger">
                        <FileAlert size={22} strokeWidth={ICON_STROKE} />
                        <span className="text-[11px] font-medium">Missing file</span>
                      </div>
                    ) : isHovered && rec.proxyPath ? (
                      <video
                        src={`media://${rec.proxyPath}`}
                        autoPlay
                        loop
                        muted={false}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <img
                        src={`media://${rec.thumbnailPath}`}
                        alt={rec.name}
                        className="h-full w-full object-cover"
                        onError={(e) => {
                          // Fallback if image fails to load
                          ;(e.target as HTMLElement).style.display = 'none'
                        }}
                      />
                    )}

                    {/* Duration badge */}
                    {!isMissing && (
                      <span className="absolute bottom-1 right-1 rounded bg-panel/90 px-1 py-0.5 text-[11px] font-mono text-muted">
                        {formatStudioTime(rec.durationMs)}
                      </span>
                    )}
                  </div>

                  {/* Card Info & Inline Rename */}
                  <div className="p-2 flex items-center justify-between gap-1">
                    {isRenaming ? (
                      <div className="flex items-center gap-1 w-full">
                        <input
                          type="text"
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleCommitRename(rec.id)
                            if (e.key === 'Escape') setRenamingId(null)
                          }}
                          autoFocus
                          className="w-full text-xs bg-panel border border-accent rounded px-1 py-0.5 text-fg outline-none"
                        />
                        <button onClick={() => handleCommitRename(rec.id)} className="p-1 text-ok hover:text-ok/80">
                          <Check size={12} strokeWidth={ICON_STROKE} />
                        </button>
                      </div>
                    ) : (
                      <>
                        <span
                          className="text-xs text-fg truncate font-medium flex-1 cursor-text"
                          onDoubleClick={() => handleStartRename(rec)}
                          title={rec.name}
                        >
                          {rec.name}
                        </span>

                        {isMissing ? (
                          <button
                            onClick={() => void handleLocate(rec.id)}
                            className="rounded bg-danger/15 px-1.5 py-0.5 text-[11px] font-medium text-danger hover:bg-danger/25"
                          >
                            Locate file
                          </button>
                        ) : (
                          <button
                            onClick={() => handleStartRename(rec)}
                            aria-label={`Rename ${rec.name}`}
                            className="opacity-0 group-hover:opacity-100 text-muted hover:text-fg p-0.5"
                          >
                            <Edit size={12} strokeWidth={ICON_STROKE} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
