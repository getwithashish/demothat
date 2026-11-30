import * as React from 'react'
import {
  PlayerPlay,
  PlayerPause,
  Repeat,
  Moon,
  Trash,
  GripVertical,
  Camera,
  AlertTriangle,
  VolumeOff,
} from 'tabler-icons-react'
import { useStudioV2Store } from '../../../../store/slices/studioV2Slice'
import { ProgressFill } from '../../../../components/ui/progress-fill'
import { Popover, PopoverTrigger, PopoverContent } from '../../../../components/ui/popover'
import { useFlipReorder } from '../../../../hooks/useFlipReorder'
import { formatStudioTime, interpolateClockMs } from '../../../../../shared/virtual-studio-utils'
import { ICON_STROKE } from '../../../../components/ui/icons'
import { cn } from '../../../../lib/utils'

export interface StudioPlaylistPanelProps {
  className?: string
}

export const StudioPlaylistPanel: React.FC<StudioPlaylistPanelProps> = ({ className }) => {
  const { state, clock, dispatch, locateMedia } = useStudioV2Store()
  const [draggedIndex, setDraggedIndex] = React.useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = React.useState<number | null>(null)
  const [nowMs, setNowMs] = React.useState(Date.now())

  // Keep a 30Hz monotonic interpolation tick for smooth progress bar
  React.useEffect(() => {
    if (clock.status !== 'playing') return
    const id = setInterval(() => setNowMs(Date.now()), 33)
    return () => clearInterval(id)
  }, [clock.status])

  const orderKey = React.useMemo(
    () => state.playlist.map((p) => p.recordingId).join(','),
    [state.playlist],
  )
  const { registerItem, liveRegionProps, announcement } = useFlipReorder({ orderKey })

  // ── Handlers ─────────────────────────────────────────────────────────────

  const handlePlayCard = (recordingId: string) => {
    if (state.playback.currentId === recordingId && state.playback.status === 'playing') {
      void dispatch({ type: 'playback/pause' })
    } else {
      void dispatch({ type: 'playback/play-card', recordingId })
    }
  }

  const handleToggleLoop = (recordingId: string, currentLoop: boolean) => {
    void dispatch({ type: 'playlist/toggle-loop', recordingId, loop: !currentLoop })
  }

  const handleSetIdleRecording = (recordingId: string) => {
    const isAlreadyIdle =
      state.idleSource.type === 'recording' && state.idleSource.recordingId === recordingId
    if (isAlreadyIdle) {
      void dispatch({ type: 'idle/set-webcam' })
    } else {
      void dispatch({ type: 'idle/set-recording', recordingId, muted: true })
    }
  }

  const handleSetIdleWebcam = () => {
    void dispatch({ type: 'idle/set-webcam' })
  }

  const handleRemove = (recordingId: string) => {
    void dispatch({ type: 'playlist/remove', recordingId })
  }

  // Drop from library
  const handleDragOverContainer = (e: React.DragEvent) => {
    e.preventDefault()
  }

  const handleDropOnContainer = (e: React.DragEvent) => {
    e.preventDefault()
    const recordingId = e.dataTransfer.getData('application/x-studio-recording-id')
    if (recordingId) {
      void dispatch({ type: 'playlist/add', recordingId })
    }
  }

  // FLIP Drag & Drop inside list
  const handleItemDragStart = (e: React.DragEvent, index: number) => {
    setDraggedIndex(index)
    e.dataTransfer.effectAllowed = 'move'
  }

  const handleItemDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault()
    setDragOverIndex(index)
  }

  const handleItemDrop = (e: React.DragEvent, targetIndex: number) => {
    e.preventDefault()
    if (draggedIndex !== null && draggedIndex !== targetIndex) {
      void dispatch({ type: 'playlist/reorder', fromIndex: draggedIndex, toIndex: targetIndex })
    }
    setDraggedIndex(null)
    setDragOverIndex(null)
  }

  return (
    <div
      className={cn(
        'w-[370px] shrink-0 border-l border-line bg-panel flex flex-col justify-between overflow-hidden select-none',
        className,
      )}
      onDragOver={handleDragOverContainer}
      onDrop={handleDropOnContainer}
      data-testid="studio-playlist-panel"
    >
      {/* Screen reader live region for reorder announcements */}
      <span {...liveRegionProps}>{announcement}</span>

      {/* Top Header */}
      <div className="p-4 border-b border-line flex items-center justify-between">
        <div className="flex flex-col">
          <span className="text-xs font-semibold text-fg">Playlist</span>
          <span className="text-[11px] text-muted">
            {state.playlist.length} {state.playlist.length === 1 ? 'item' : 'items'}
          </span>
        </div>

        {state.playlist.length > 0 && (
          <button
            onClick={() => void dispatch({ type: 'playlist/clear' })}
            className="text-[11px] text-muted hover:text-danger transition-colors"
          >
            Clear all
          </button>
        )}
      </div>

      {/* Playlist Item Cards */}
      <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2">
        {state.playlist.length === 0 ? (
          <div className="flex-1 border-2 border-dashed border-line/60 rounded-panel p-6 flex flex-col items-center justify-center text-center text-muted gap-2 my-auto">
            <span className="text-xs font-medium text-fg">Playlist is empty</span>
            <span className="text-[11px] text-muted">
              Drag recordings from the bottom strip or click "+ Add" to populate your queue
            </span>
          </div>
        ) : (
          state.playlist.map((item, index) => {
            const recording = state.recordings.find((r) => r.id === item.recordingId)
            if (!recording) return null

            const isCurrent = state.playback.currentId === item.recordingId
            const isPlaying = isCurrent && state.playback.status === 'playing'
            const isIdleSource =
              state.idleSource.type === 'recording' && state.idleSource.recordingId === item.recordingId
            const isMissing = recording.missing

            const curMs = isCurrent ? interpolateClockMs(clock, nowMs, recording.durationMs) : 0
            const progressRatio = recording.durationMs > 0 ? curMs / recording.durationMs : 0

            return (
              <div
                key={item.recordingId}
                ref={registerItem(item.recordingId)}
                draggable
                onDragStart={(e) => handleItemDragStart(e, index)}
                onDragOver={(e) => handleItemDragOver(e, index)}
                onDrop={(e) => handleItemDrop(e, index)}
                className={cn(
                  'group relative rounded-panel border p-2 flex flex-col gap-1.5 transition-all bg-ctl/50',
                  isCurrent ? 'border-accent bg-accent/5' : 'border-line hover:border-line/80',
                  isMissing && 'border-danger/60 bg-danger/5',
                  dragOverIndex === index && 'border-t-2 border-t-accent',
                )}
                data-testid={`playlist-card-${item.recordingId}`}
              >
                <div className="flex items-center gap-2">
                  {/* Drag Handle */}
                  <div className="cursor-grab active:cursor-grabbing text-muted opacity-40 group-hover:opacity-100 p-0.5">
                    <GripVertical size={14} strokeWidth={ICON_STROKE} />
                  </div>

                  {/* Play Button (~28px circle) */}
                  <button
                    onClick={() => handlePlayCard(item.recordingId)}
                    disabled={isMissing}
                    aria-label={isPlaying ? 'Pause' : 'Play'}
                    className={cn(
                      'h-7 w-7 rounded-full flex items-center justify-center shrink-0 transition-transform active:scale-95',
                      isPlaying
                        ? 'bg-accent text-on-accent'
                        : 'border border-line bg-panel text-fg hover:bg-ctl',
                      isMissing && 'opacity-40 cursor-not-allowed',
                    )}
                  >
                    {isPlaying ? (
                      <PlayerPause size={14} strokeWidth={ICON_STROKE} />
                    ) : (
                      <PlayerPlay size={14} strokeWidth={ICON_STROKE} className="translate-x-0.5" />
                    )}
                  </button>

                  {/* Thumbnail */}
                  <div className="relative h-10 w-16 rounded-ctl bg-panel overflow-hidden shrink-0 border border-line/60">
                    <img
                      src={`media://${recording.thumbnailPath}`}
                      alt={recording.name}
                      className="h-full w-full object-cover"
                      onError={(e) => {
                        ;(e.target as HTMLElement).style.display = 'none'
                      }}
                    />
                    {isIdleSource && (
                      <div className="absolute inset-0 bg-panel/75 flex items-center justify-center text-ok">
                        <Moon size={14} strokeWidth={ICON_STROKE} />
                      </div>
                    )}
                  </div>

                  {/* Card Title & Duration */}
                  <div className="flex-1 min-w-0 flex flex-col">
                    <span className="text-xs font-medium text-fg truncate" title={recording.name}>
                      {recording.name}
                    </span>
                    <span className="text-[11px] font-mono text-muted">
                      {isCurrent ? formatStudioTime(curMs) : formatStudioTime(recording.durationMs)}
                    </span>
                  </div>

                  {/* Quick Card Action Toggles */}
                  <div className="flex items-center gap-1 shrink-0">
                    {/* Loop Toggle */}
                    <button
                      onClick={() => handleToggleLoop(item.recordingId, item.loop)}
                      aria-label="Toggle loop"
                      title={item.loop ? 'Looping enabled' : 'Loop disabled'}
                      className={cn(
                        'p-1 rounded text-muted hover:text-fg transition-colors',
                        item.loop && 'text-accent bg-accent/15',
                      )}
                    >
                      <Repeat size={14} strokeWidth={ICON_STROKE} />
                    </button>

                    {/* Idle Moon Icon with Sound Popover */}
                    <Popover>
                      <PopoverTrigger asChild>
                        <button
                          aria-label="Set as idle source"
                          title={isIdleSource ? 'Current idle source' : 'Set as idle source'}
                          className={cn(
                            'p-1 rounded text-muted hover:text-fg transition-colors',
                            isIdleSource && 'text-ok bg-ok/15',
                          )}
                        >
                          <Moon size={14} strokeWidth={ICON_STROKE} />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent className="w-56 p-3 text-xs flex flex-col gap-2">
                        <div className="flex items-center gap-1.5 font-medium text-fg">
                          <VolumeOff size={14} strokeWidth={ICON_STROKE} className="text-muted" />
                          <span>Idle source audio warning</span>
                        </div>
                        <p className="text-muted text-[11px]">
                          When set as idle source, this recording loops silently when no other clip is playing.
                        </p>
                        <button
                          onClick={() => handleSetIdleRecording(item.recordingId)}
                          className={cn(
                            'mt-1 w-full rounded-ctl py-1 text-xs font-medium transition-colors',
                            isIdleSource
                              ? 'bg-line/40 text-fg hover:bg-line/60'
                              : 'bg-accent text-on-accent hover:opacity-90',
                          )}
                        >
                          {isIdleSource ? 'Unset idle source' : 'Set as idle source'}
                        </button>
                      </PopoverContent>
                    </Popover>

                    {/* Remove from playlist */}
                    <button
                      onClick={() => handleRemove(item.recordingId)}
                      aria-label="Remove from playlist"
                      className="p-1 rounded text-muted opacity-0 group-hover:opacity-100 hover:text-danger transition-all"
                    >
                      <Trash size={14} strokeWidth={ICON_STROKE} />
                    </button>
                  </div>
                </div>

                {/* Progress bar on playing card */}
                {isCurrent && (
                  <ProgressFill progress={progressRatio} className="h-1 mt-1" showTrack />
                )}

                {/* Missing media callout */}
                {isMissing && (
                  <div className="mt-1 flex items-center justify-between rounded bg-danger/10 px-2 py-1 text-[11px] text-danger">
                    <span className="flex items-center gap-1">
                      <AlertTriangle size={12} strokeWidth={ICON_STROKE} />
                      File missing from disk
                    </span>
                    <button
                      onClick={() => void locateMedia(item.recordingId)}
                      className="font-medium underline hover:opacity-80"
                    >
                      Locate
                    </button>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* Footer: Idle Source State */}
      <div className="p-3 border-t border-line bg-panel/80 flex items-center justify-between text-xs text-muted">
        <div className="flex items-center gap-1.5 truncate">
          <Camera size={14} strokeWidth={ICON_STROKE} className="shrink-0 text-muted" />
          <span className="truncate">
            Idle: {state.idleSource.type === 'webcam' ? 'Live Webcam' : 'Recording'}
          </span>
        </div>

        {state.idleSource.type !== 'webcam' && (
          <button
            onClick={handleSetIdleWebcam}
            className="text-[11px] text-accent underline hover:opacity-80 shrink-0"
          >
            Use webcam
          </button>
        )}
      </div>
    </div>
  )
}
