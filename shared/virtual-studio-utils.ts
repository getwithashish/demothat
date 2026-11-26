import {
  DEFAULT_AV_SYNC_OFFSET_MS,
  DEFAULT_VIRTUAL_STUDIO_RESOLUTION,
  MAX_AV_SYNC_OFFSET_MS,
  MIN_AV_SYNC_OFFSET_MS,
} from './virtual-camera-types'
import type {
  PlaylistItem,
  Recording,
  StudioClockSnapshot,
  StudioOS,
  StudioPlaybackState,
  StudioSetupState,
  StudioState,
} from './virtual-studio-types'

export function normalizeStudioOS(os?: string): StudioOS {
  if (os === 'win32' || os === 'darwin' || os === 'linux') {
    return os
  }
  return 'linux'
}

export function createDefaultStudioState(os?: string): StudioState {
  return {
    recordings: [],
    playlist: [],
    idleSource: { type: 'webcam' },
    playback: {
      currentId: null,
      positionMs: 0,
      status: 'idle',
      playedIds: [],
    },
    output: {
      cameraOn: false,
      micOn: false,
      monitor: true,
      mirror: false,
      avSyncMs: DEFAULT_AV_SYNC_OFFSET_MS,
      content: 'raw',
      resolution: { ...DEFAULT_VIRTUAL_STUDIO_RESOLUTION },
      webcamDeviceId: null,
      micDeviceId: null,
      clipVolume: 1,
      micVolume: 1,
    },
    setup: {
      steps: {
        driver: false,
        permissions: false,
        tested: false,
      },
      skipped: false,
      os: normalizeStudioOS(os),
    },
    ui: {
      mode: 'edit',
      hudExpanded: false,
    },
  }
}

export function clampAvSyncMs(ms: number): number {
  if (!Number.isFinite(ms)) {
    return DEFAULT_AV_SYNC_OFFSET_MS
  }
  return Math.max(MIN_AV_SYNC_OFFSET_MS, Math.min(MAX_AV_SYNC_OFFSET_MS, Math.round(ms)))
}

export function clampVolume(volume: number, fallback = 1): number {
  const safeFallback = Number.isFinite(fallback) ? Math.max(0, Math.min(1, fallback)) : 1
  if (!Number.isFinite(volume)) {
    return safeFallback
  }
  return Math.max(0, Math.min(1, volume))
}

export function formatStudioTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0:00'
  }
  const totalSeconds = Math.floor(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function interpolateClockMs(clock: StudioClockSnapshot, nowMonotonicMs: number, durationMs?: number): number {
  const basePos = Number.isFinite(clock.positionMs) ? Math.max(0, clock.positionMs) : 0
  const maxMs = durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : Infinity

  if (clock.status !== 'playing') {
    return Math.min(basePos, maxMs)
  }

  const elapsedMs =
    Number.isFinite(nowMonotonicMs) && Number.isFinite(clock.capturedAtMonotonicMs)
      ? Math.max(0, nowMonotonicMs - clock.capturedAtMonotonicMs)
      : 0
  const rate = Number.isFinite(clock.playbackRate) && clock.playbackRate >= 0 ? clock.playbackRate : 1
  return Math.min(basePos + elapsedMs * rate, maxMs)
}

export type DerivedPlaylistStatusKind = 'missing' | 'on-air' | 'paused' | 'played' | 'up-next' | 'queued'

export interface DerivedPlaylistItemStatus {
  kind: DerivedPlaylistStatusKind
  label: string
  startsInMs?: number
  afterName?: string
}

export interface DerivePlaylistItemStatusParams {
  item: PlaylistItem
  index: number
  playlist: readonly PlaylistItem[]
  recordingsById: ReadonlyMap<string, Recording> | Record<string, Recording | undefined>
  playback: StudioPlaybackState
  positionMs?: number
}

function lookupRecording(
  recordingsById: ReadonlyMap<string, Recording> | Record<string, Recording | undefined>,
  id: string,
): Recording | undefined {
  if (recordingsById instanceof Map) {
    return recordingsById.get(id)
  }
  if (!Object.prototype.hasOwnProperty.call(recordingsById, id)) {
    return undefined
  }
  return (recordingsById as Record<string, Recording | undefined>)[id]
}

export function derivePlaylistItemStatus({
  item,
  index,
  playlist,
  recordingsById,
  playback,
  positionMs,
}: DerivePlaylistItemStatusParams): DerivedPlaylistItemStatus {
  const rec = lookupRecording(recordingsById, item.recordingId)
  if (!rec || rec.missing) {
    return { kind: 'missing', label: 'File missing' }
  }

  if (playback.currentId === item.recordingId && playback.status === 'playing') {
    return { kind: 'on-air', label: 'On air' }
  }

  if (playback.currentId === item.recordingId && playback.status === 'paused') {
    return { kind: 'paused', label: 'Paused' }
  }

  if (playback.playedIds.includes(item.recordingId)) {
    return { kind: 'played', label: 'Played' }
  }

  const currentIndex =
    playback.currentId !== null ? playlist.findIndex((entry) => entry.recordingId === playback.currentId) : -1
  const hasActiveCurrent = currentIndex >= 0 && (playback.status === 'playing' || playback.status === 'paused')

  const isPlayableUnplayed = (entry: PlaylistItem): boolean => {
    const candidate = lookupRecording(recordingsById, entry.recordingId)
    if (!candidate || candidate.missing) return false
    if (playback.playedIds.includes(entry.recordingId)) return false
    if (hasActiveCurrent && entry.recordingId === playback.currentId) return false
    return true
  }

  let upNextIndex = -1
  if (hasActiveCurrent) {
    for (let i = currentIndex + 1; i < playlist.length; i++) {
      if (isPlayableUnplayed(playlist[i])) {
        upNextIndex = i
        break
      }
    }
  } else {
    for (let i = 0; i < playlist.length; i++) {
      if (isPlayableUnplayed(playlist[i])) {
        upNextIndex = i
        break
      }
    }
  }

  if (index === upNextIndex) {
    if (hasActiveCurrent) {
      const currentItem = playlist[currentIndex]
      if (currentItem.loop) {
        return { kind: 'up-next', label: 'Up next · Plays when you skip' }
      }
      const currentRec = lookupRecording(recordingsById, currentItem.recordingId)
      const rawPosMs = positionMs ?? playback.positionMs
      const effectivePosMs = Number.isFinite(rawPosMs) ? Math.max(0, rawPosMs) : 0
      const rawDurationMs = currentRec?.durationMs ?? 0
      const safeDurationMs = Number.isFinite(rawDurationMs) ? Math.max(0, rawDurationMs) : 0
      const startsInMs = Math.max(0, safeDurationMs - effectivePosMs)
      return {
        kind: 'up-next',
        label: `Up next · in ${formatStudioTime(startsInMs)}`,
        startsInMs,
      }
    }
    return { kind: 'up-next', label: 'Up next' }
  }

  if (index > 0 && (!hasActiveCurrent || index > currentIndex)) {
    const searchStart = hasActiveCurrent ? currentIndex + 1 : 0
    let prevRec: Recording | undefined
    for (let i = index - 1; i >= searchStart; i--) {
      const candidateItem = playlist[i]
      if (!candidateItem) continue
      const candidateRec = lookupRecording(recordingsById, candidateItem.recordingId)
      if (candidateRec && !candidateRec.missing && !playback.playedIds.includes(candidateItem.recordingId)) {
        prevRec = candidateRec
        break
      }
    }
    const afterName = prevRec?.name ?? 'previous'
    return {
      kind: 'queued',
      label: `After ${afterName}`,
      afterName,
    }
  }

  return { kind: 'queued', label: 'Queued' }
}

export function getSetupCompletedCount(setup: StudioSetupState): number {
  let count = 0
  if (setup.steps.driver) count += 1
  if (setup.steps.permissions) count += 1
  if (setup.steps.tested) count += 1
  return count
}

export function isStudioSetupComplete(setup: StudioSetupState): boolean {
  return Boolean(setup.steps.driver && setup.steps.permissions && setup.steps.tested)
}

export function canGoLive(state: StudioState): boolean {
  return isStudioSetupComplete(state.setup)
}

export function isStudioLive(state: StudioState): boolean {
  return state.output.cameraOn && isStudioSetupComplete(state.setup)
}

export function isMicEffectivelyLive(state: StudioState): boolean {
  return (
    state.output.cameraOn &&
    state.output.micOn &&
    isStudioSetupComplete(state.setup) &&
    state.playback.status !== 'playing' &&
    state.idleSource.type === 'webcam'
  )
}
