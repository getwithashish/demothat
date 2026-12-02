import fsp from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import log from 'electron-log/main'
import {
  DEFAULT_VIRTUAL_STUDIO_RESOLUTION,
  type PlaylistItem,
  type Recording,
  type StudioAction,
  type StudioClockSnapshot,
  type StudioOS,
  type StudioOutputState,
  type StudioPlaybackState,
  type StudioPlaybackStatus,
  type StudioResolution,
  type StudioSetupState,
  type StudioSetupSteps,
  type StudioState,
  type StudioStateDiff,
  type StudioUIState,
} from '../../../../shared/virtual-studio-types'
import {
  clampAvSyncMs,
  clampVolume,
  createDefaultStudioState,
  normalizeStudioOS,
} from '../../../../shared/virtual-studio-utils'
import { detectSetupSteps } from './driver-setup'

const SESSION_FILENAME = 'virtual-studio-session.json'
const DEFAULT_PERSIST_DEBOUNCE_MS = 50
const DEFAULT_DIFF_THROTTLE_MS = 1000

const CONTINUOUS_DEBOUNCE_TYPES = new Set<StudioAction['type']>([
  'playback/seek',
  'output/set-av-sync',
  'output/set-clip-volume',
  'output/set-mic-volume',
])

const DISCRETE_TOGGLE_DEBOUNCE_TYPES = new Set<StudioAction['type']>([
  'playback/play-card',
  'output/set-camera',
  'output/set-mic',
  'output/set-monitor',
  'output/set-mirror',
  'playlist/toggle-loop',
])

export interface StudioStoreOptions {
  sessionFilePath?: string
  persistDebounceMs?: number
  actionDebounceMs?: number
  diffThrottleMs?: number
  nowMonotonicMs?: () => number
}

interface PendingDebouncedAction {
  action: StudioAction
  timer: ReturnType<typeof setTimeout>
  resolvers: Array<(state: StudioState) => void>
  rejecters: Array<(err: unknown) => void>
}

export function collectProtectedPathsFromStudioState(state: StudioState): string[] {
  const paths: string[] = []
  for (const rec of state.recordings) {
    if (!rec) continue
    if (typeof rec.filePath === 'string' && rec.filePath.length > 0) paths.push(rec.filePath)
    if (typeof rec.thumbnailPath === 'string' && rec.thumbnailPath.length > 0) paths.push(rec.thumbnailPath)
    if (typeof rec.proxyPath === 'string' && rec.proxyPath.length > 0) paths.push(rec.proxyPath)
    if (typeof rec.projectMetaPath === 'string' && rec.projectMetaPath.length > 0) paths.push(rec.projectMetaPath)
    if (typeof rec.webcamVideoPath === 'string' && rec.webcamVideoPath.length > 0) paths.push(rec.webcamVideoPath)
    if (typeof rec.effectsCachePath === 'string' && rec.effectsCachePath.length > 0) paths.push(rec.effectsCachePath)
  }
  return paths
}

function normalizeProtectedPathKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeDurationMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function sanitizeRecording(raw: unknown): Recording | null {
  if (!isPlainRecord(raw)) return null
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null
  if (typeof raw.filePath !== 'string') return null

  const statusRaw = raw.effectsCacheStatus
  const effectsCacheStatus =
    statusRaw === 'ready' || statusRaw === 'failed' || statusRaw === 'idle'
      ? statusRaw
      : statusRaw === 'rendering'
        ? 'idle'
        : undefined

  const rec: Recording = {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : 'Untitled Recording',
    filePath: raw.filePath,
    durationMs: sanitizeDurationMs(raw.durationMs),
    hasAudio: Boolean(raw.hasAudio),
    thumbnailPath: typeof raw.thumbnailPath === 'string' ? raw.thumbnailPath : '',
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  }

  if (typeof raw.proxyPath === 'string' && raw.proxyPath.length > 0) rec.proxyPath = raw.proxyPath
  if (typeof raw.missing === 'boolean') rec.missing = raw.missing
  if (typeof raw.projectMetaPath === 'string' && raw.projectMetaPath.length > 0) {
    rec.projectMetaPath = raw.projectMetaPath
  }
  if (typeof raw.webcamVideoPath === 'string' && raw.webcamVideoPath.length > 0) {
    rec.webcamVideoPath = raw.webcamVideoPath
  }
  if (typeof raw.effectsCachePath === 'string' && raw.effectsCachePath.length > 0) {
    rec.effectsCachePath = raw.effectsCachePath
  }
  if (effectsCacheStatus !== undefined) rec.effectsCacheStatus = effectsCacheStatus
  if (typeof raw.effectsFallbackNotice === 'boolean') rec.effectsFallbackNotice = raw.effectsFallbackNotice

  return rec
}

function areRecordingsEqual(a: Recording, b: Recording): boolean {
  return (
    Object.is(a.id, b.id) &&
    Object.is(a.name, b.name) &&
    Object.is(a.filePath, b.filePath) &&
    Object.is(a.durationMs, b.durationMs) &&
    Object.is(a.hasAudio, b.hasAudio) &&
    Object.is(a.thumbnailPath, b.thumbnailPath) &&
    Object.is(a.proxyPath, b.proxyPath) &&
    Object.is(a.createdAt, b.createdAt) &&
    Object.is(a.missing, b.missing) &&
    Object.is(a.projectMetaPath, b.projectMetaPath) &&
    Object.is(a.webcamVideoPath, b.webcamVideoPath) &&
    Object.is(a.effectsCachePath, b.effectsCachePath) &&
    Object.is(a.effectsCacheStatus, b.effectsCacheStatus) &&
    Object.is(a.effectsFallbackNotice, b.effectsFallbackNotice)
  )
}

function sanitizeResolution(raw: unknown, fallback: StudioResolution): StudioResolution {
  if (!isPlainRecord(raw)) return { ...fallback }
  const width = typeof raw.width === 'number' && Number.isFinite(raw.width) && raw.width > 0 ? Math.round(raw.width) : 0
  const height =
    typeof raw.height === 'number' && Number.isFinite(raw.height) && raw.height > 0 ? Math.round(raw.height) : 0
  const fps = typeof raw.fps === 'number' && Number.isFinite(raw.fps) && raw.fps > 0 ? Math.round(raw.fps) : 0
  if (width > 0 && height > 0 && fps > 0) {
    return { width, height, fps }
  }
  return { ...fallback }
}

export function sanitizeStudioState(
  raw: unknown,
  fallbackOs: StudioOS = normalizeStudioOS(process.platform),
): StudioState {
  const defaults = createDefaultStudioState(fallbackOs)
  if (!isPlainRecord(raw)) return defaults

  const recordings: Recording[] = []
  const recordingsById = new Map<string, Recording>()
  if (Array.isArray(raw.recordings)) {
    for (const item of raw.recordings) {
      const sanitized = sanitizeRecording(item)
      if (!sanitized || recordingsById.has(sanitized.id)) continue
      recordings.push(sanitized)
      recordingsById.set(sanitized.id, sanitized)
    }
  }

  const playlist: PlaylistItem[] = []
  const playlistIds = new Set<string>()
  if (Array.isArray(raw.playlist)) {
    for (const entry of raw.playlist) {
      if (!isPlainRecord(entry) || typeof entry.recordingId !== 'string') continue
      if (!recordingsById.has(entry.recordingId) || playlistIds.has(entry.recordingId)) continue
      playlist.push({ recordingId: entry.recordingId, loop: Boolean(entry.loop) })
      playlistIds.add(entry.recordingId)
    }
  }

  let idleSource: StudioState['idleSource'] = { type: 'webcam' }
  if (
    isPlainRecord(raw.idleSource) &&
    raw.idleSource.type === 'recording' &&
    typeof raw.idleSource.recordingId === 'string' &&
    recordingsById.has(raw.idleSource.recordingId)
  ) {
    idleSource = {
      type: 'recording',
      recordingId: raw.idleSource.recordingId,
      muted: Boolean(raw.idleSource.muted),
    }
  }

  const rawPlayback = isPlainRecord(raw.playback) ? raw.playback : {}
  const playedIds: string[] = []
  const seenPlayed = new Set<string>()
  if (Array.isArray(rawPlayback.playedIds)) {
    for (const id of rawPlayback.playedIds) {
      if (typeof id === 'string' && playlistIds.has(id) && !seenPlayed.has(id)) {
        playedIds.push(id)
        seenPlayed.add(id)
      }
    }
  }

  const candidateCurrentId =
    typeof rawPlayback.currentId === 'string' && playlistIds.has(rawPlayback.currentId) ? rawPlayback.currentId : null
  const candidateRec = candidateCurrentId ? recordingsById.get(candidateCurrentId) : undefined
  const currentId = candidateRec && !candidateRec.missing ? candidateCurrentId : null

  let status: StudioPlaybackStatus = 'idle'
  if (currentId !== null) {
    if (rawPlayback.status === 'playing' || rawPlayback.status === 'paused') {
      // Never auto-resume active playback on restore/hydrate
      status = 'paused'
    }
  }

  const rawPosition =
    typeof rawPlayback.positionMs === 'number' && Number.isFinite(rawPlayback.positionMs) && rawPlayback.positionMs >= 0
      ? rawPlayback.positionMs
      : 0
  const maxDur = candidateRec ? candidateRec.durationMs : 0
  const positionMs = currentId !== null ? (maxDur > 0 ? Math.min(rawPosition, maxDur) : rawPosition) : 0

  const playback: StudioPlaybackState = {
    currentId,
    positionMs,
    status,
    playedIds,
  }

  const rawOutput = isPlainRecord(raw.output) ? raw.output : {}
  const output: StudioOutputState = {
    // Never auto-go live on restore/hydrate
    cameraOn: false,
    micOn: false,
    monitor: typeof rawOutput.monitor === 'boolean' ? rawOutput.monitor : defaults.output.monitor,
    mirror: Boolean(rawOutput.mirror),
    avSyncMs: clampAvSyncMs(typeof rawOutput.avSyncMs === 'number' ? rawOutput.avSyncMs : defaults.output.avSyncMs),
    content: rawOutput.content === 'effects' ? 'effects' : 'raw',
    resolution: sanitizeResolution(rawOutput.resolution, DEFAULT_VIRTUAL_STUDIO_RESOLUTION),
    webcamDeviceId: typeof rawOutput.webcamDeviceId === 'string' ? rawOutput.webcamDeviceId : null,
    micDeviceId: typeof rawOutput.micDeviceId === 'string' ? rawOutput.micDeviceId : null,
    clipVolume: clampVolume(typeof rawOutput.clipVolume === 'number' ? rawOutput.clipVolume : 1, 1),
    micVolume: clampVolume(typeof rawOutput.micVolume === 'number' ? rawOutput.micVolume : 1, 1),
  }

  const rawSetup = isPlainRecord(raw.setup) ? raw.setup : {}
  const rawSteps = isPlainRecord(rawSetup.steps) ? rawSetup.steps : {}
  const setup: StudioSetupState = {
    steps: {
      driver: Boolean(rawSteps.driver),
      permissions: Boolean(rawSteps.permissions),
      tested: Boolean(rawSteps.tested),
    },
    skipped: Boolean(rawSetup.skipped),
    os: normalizeStudioOS(typeof rawSetup.os === 'string' ? rawSetup.os : fallbackOs),
  }

  const rawUi = isPlainRecord(raw.ui) ? raw.ui : {}
  const ui: StudioUIState = {
    mode: rawUi.mode === 'studio' ? 'studio' : 'edit',
    hudExpanded: Boolean(rawUi.hudExpanded),
  }

  return {
    recordings,
    playlist,
    idleSource,
    playback,
    output,
    setup,
    ui,
  }
}

function clampPositionForRecording(positionMs: number, rec?: Recording): number {
  if (!Number.isFinite(positionMs) || positionMs <= 0) return 0
  if (!rec || rec.durationMs <= 0) return positionMs
  return Math.min(positionMs, rec.durationMs)
}

function findNextPlayableIndex(
  playlist: readonly PlaylistItem[],
  recordingsById: ReadonlyMap<string, Recording>,
  startIndex: number,
): number {
  for (let i = Math.max(0, startIndex); i < playlist.length; i++) {
    const rec = recordingsById.get(playlist[i].recordingId)
    if (rec && !rec.missing) {
      return i
    }
  }
  return -1
}

function findPrevPlayableIndex(
  playlist: readonly PlaylistItem[],
  recordingsById: ReadonlyMap<string, Recording>,
  startIndex: number,
): number {
  for (let i = Math.min(startIndex, playlist.length - 1); i >= 0; i--) {
    const rec = recordingsById.get(playlist[i].recordingId)
    if (rec && !rec.missing) {
      return i
    }
  }
  return -1
}

function addUniqueId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? [...ids] : [...ids, id]
}

function removeId(ids: readonly string[], id: string): string[] {
  return ids.filter((entry) => entry !== id)
}

function advanceAfterRemovedOrMissingCurrent(
  playlist: readonly PlaylistItem[],
  recordingsById: ReadonlyMap<string, Recording>,
  searchStartIndex: number,
  wasPlaying: boolean,
  playedIds: readonly string[],
): StudioPlaybackState {
  if (wasPlaying) {
    const nextIdx = findNextPlayableIndex(playlist, recordingsById, searchStartIndex)
    if (nextIdx >= 0) {
      const nextId = playlist[nextIdx].recordingId
      return {
        currentId: nextId,
        positionMs: 0,
        status: 'playing',
        playedIds: removeId(playedIds, nextId),
      }
    }
  }
  return {
    currentId: null,
    positionMs: 0,
    status: 'idle',
    playedIds: [...playedIds],
  }
}

export function reduceStudioState(state: StudioState, action: StudioAction): StudioState {
  const recordingsById = new Map(state.recordings.map((r) => [r.id, r]))

  switch (action.type) {
    case 'recording/add': {
      const sanitized = sanitizeRecording(action.recording)
      if (!sanitized) return state
      const existingIdx = state.recordings.findIndex((r) => r.id === sanitized.id)
      const nextRecordings =
        existingIdx >= 0
          ? state.recordings.map((r, idx) => (idx === existingIdx ? sanitized : r))
          : [...state.recordings, sanitized]

      let nextPlaylist = state.playlist
      if (action.addToPlaylist && !state.playlist.some((p) => p.recordingId === sanitized.id)) {
        nextPlaylist = [...state.playlist, { recordingId: sanitized.id, loop: false }]
      }

      return {
        ...state,
        recordings: nextRecordings,
        playlist: nextPlaylist,
      }
    }

    case 'recording/update': {
      const idx = state.recordings.findIndex((r) => r.id === action.id)
      if (idx < 0) return state
      const current = state.recordings[idx]
      const nextName = typeof action.patch.name === 'string' ? action.patch.name.trim() || current.name : current.name
      const merged: Recording = {
        ...current,
        ...action.patch,
        id: current.id,
        name: nextName,
        durationMs:
          action.patch.durationMs !== undefined ? sanitizeDurationMs(action.patch.durationMs) : current.durationMs,
      }
      if (areRecordingsEqual(current, merged)) {
        return state
      }
      const nextRecordings = state.recordings.map((r, i) => (i === idx ? merged : r))
      return {
        ...state,
        recordings: nextRecordings,
      }
    }

    case 'recording/rename': {
      const trimmed = action.name.trim()
      if (!trimmed) return state
      const idx = state.recordings.findIndex((r) => r.id === action.id)
      if (idx < 0 || state.recordings[idx].name === trimmed) return state
      const nextRecordings = state.recordings.map((r, i) => (i === idx ? { ...r, name: trimmed } : r))
      return {
        ...state,
        recordings: nextRecordings,
      }
    }

    case 'recording/remove': {
      if (!recordingsById.has(action.id)) return state
      const nextRecordings = state.recordings.filter((r) => r.id !== action.id)
      const nextRecMap = new Map(nextRecordings.map((r) => [r.id, r]))
      const priorPlaylistIdx = state.playlist.findIndex((p) => p.recordingId === action.id)
      const nextPlaylist = state.playlist.filter((p) => p.recordingId !== action.id)
      const nextPlayedIds = removeId(state.playback.playedIds, action.id)

      const nextIdleSource =
        state.idleSource.type === 'recording' && state.idleSource.recordingId === action.id
          ? ({ type: 'webcam' } as const)
          : state.idleSource

      let nextPlayback = state.playback
      if (state.playback.currentId === action.id) {
        nextPlayback = advanceAfterRemovedOrMissingCurrent(
          nextPlaylist,
          nextRecMap,
          priorPlaylistIdx >= 0 ? priorPlaylistIdx : 0,
          state.playback.status === 'playing',
          nextPlayedIds,
        )
      } else if (nextPlayedIds.length !== state.playback.playedIds.length) {
        nextPlayback = { ...state.playback, playedIds: nextPlayedIds }
      }

      return {
        ...state,
        recordings: nextRecordings,
        playlist: nextPlaylist,
        idleSource: nextIdleSource,
        playback: nextPlayback,
      }
    }

    case 'recording/mark-missing': {
      const idx = state.recordings.findIndex((r) => r.id === action.id)
      if (idx < 0) return state
      const nextRecordings = state.recordings.map((r, i) => (i === idx ? { ...r, missing: action.missing } : r))
      const nextRecMap = new Map(nextRecordings.map((r) => [r.id, r]))

      let nextPlayback = state.playback
      if (action.missing && state.playback.currentId === action.id) {
        const currentPlaylistIdx = state.playlist.findIndex((p) => p.recordingId === action.id)
        const nextPlayed = addUniqueId(state.playback.playedIds, action.id)
        nextPlayback = advanceAfterRemovedOrMissingCurrent(
          state.playlist,
          nextRecMap,
          currentPlaylistIdx >= 0 ? currentPlaylistIdx + 1 : 0,
          state.playback.status === 'playing',
          nextPlayed,
        )
      }

      return {
        ...state,
        recordings: nextRecordings,
        playback: nextPlayback,
      }
    }

    case 'recording/relocate': {
      const idx = state.recordings.findIndex((r) => r.id === action.id)
      if (idx < 0) return state
      const current = state.recordings[idx]
      const updated: Recording = {
        ...current,
        filePath: action.filePath,
        missing: false,
        ...(action.durationMs !== undefined ? { durationMs: sanitizeDurationMs(action.durationMs) } : {}),
        ...(action.hasAudio !== undefined ? { hasAudio: action.hasAudio } : {}),
        ...(action.thumbnailPath !== undefined ? { thumbnailPath: action.thumbnailPath } : {}),
        ...(action.proxyPath !== undefined ? { proxyPath: action.proxyPath } : {}),
      }
      return {
        ...state,
        recordings: state.recordings.map((r, i) => (i === idx ? updated : r)),
      }
    }

    case 'recording/set-effects-cache': {
      const idx = state.recordings.findIndex((r) => r.id === action.id)
      if (idx < 0) return state
      const current = state.recordings[idx]
      const updated: Recording = {
        ...current,
        effectsCacheStatus: action.status,
        ...(action.cachePath !== undefined ? { effectsCachePath: action.cachePath } : {}),
        ...(action.fallbackNotice !== undefined ? { effectsFallbackNotice: action.fallbackNotice } : {}),
      }
      return {
        ...state,
        recordings: state.recordings.map((r, i) => (i === idx ? updated : r)),
      }
    }

    case 'playlist/add': {
      const rec = recordingsById.get(action.recordingId)
      if (!rec) return state

      const existingIdx = state.playlist.findIndex((p) => p.recordingId === action.recordingId)
      const shouldPlayNow = Boolean(action.playNow && !rec.missing)
      const validIndex = typeof action.index === 'number' && Number.isFinite(action.index) ? action.index : undefined

      let nextPlaylist = state.playlist
      if (existingIdx >= 0) {
        if (validIndex !== undefined) {
          const targetIdx = Math.max(0, Math.min(state.playlist.length - 1, Math.round(validIndex)))
          if (targetIdx !== existingIdx) {
            nextPlaylist = [...state.playlist]
            const [item] = nextPlaylist.splice(existingIdx, 1)
            nextPlaylist.splice(targetIdx, 0, item)
          }
        }
      } else {
        const targetIdx =
          validIndex !== undefined
            ? Math.max(0, Math.min(state.playlist.length, Math.round(validIndex)))
            : state.playlist.length
        nextPlaylist = [...state.playlist]
        nextPlaylist.splice(targetIdx, 0, { recordingId: action.recordingId, loop: false })
      }

      if (nextPlaylist === state.playlist && !shouldPlayNow) {
        return state
      }

      const nextPlayback = shouldPlayNow
        ? {
            currentId: action.recordingId,
            positionMs: 0,
            status: 'playing' as const,
            playedIds: removeId(state.playback.playedIds, action.recordingId),
          }
        : state.playback

      return {
        ...state,
        playlist: nextPlaylist,
        playback: nextPlayback,
      }
    }

    case 'playlist/remove': {
      const removedIdx = state.playlist.findIndex((p) => p.recordingId === action.recordingId)
      if (removedIdx < 0) return state
      const nextPlaylist = state.playlist.filter((p) => p.recordingId !== action.recordingId)
      const nextPlayedIds = removeId(state.playback.playedIds, action.recordingId)

      let nextPlayback = state.playback
      if (state.playback.currentId === action.recordingId) {
        nextPlayback = advanceAfterRemovedOrMissingCurrent(
          nextPlaylist,
          recordingsById,
          removedIdx,
          state.playback.status === 'playing',
          nextPlayedIds,
        )
      } else if (nextPlayedIds.length !== state.playback.playedIds.length) {
        nextPlayback = { ...state.playback, playedIds: nextPlayedIds }
      }

      return {
        ...state,
        playlist: nextPlaylist,
        playback: nextPlayback,
      }
    }

    case 'playlist/reorder': {
      const { fromIndex, toIndex } = action
      if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= state.playlist.length ||
        toIndex >= state.playlist.length ||
        fromIndex === toIndex
      ) {
        return state
      }
      const nextPlaylist = [...state.playlist]
      const [moved] = nextPlaylist.splice(fromIndex, 1)
      nextPlaylist.splice(toIndex, 0, moved)
      return {
        ...state,
        playlist: nextPlaylist,
      }
    }

    case 'playlist/toggle-loop': {
      const idx = state.playlist.findIndex((p) => p.recordingId === action.recordingId)
      if (idx < 0) return state
      const current = state.playlist[idx]
      const nextLoop = action.loop !== undefined ? action.loop : !current.loop
      if (nextLoop === current.loop) return state
      return {
        ...state,
        playlist: state.playlist.map((p, i) => (i === idx ? { ...p, loop: nextLoop } : p)),
      }
    }

    case 'playlist/clear': {
      return {
        ...state,
        playlist: [],
        playback: {
          currentId: null,
          positionMs: 0,
          status: 'idle',
          playedIds: [],
        },
      }
    }

    case 'idle/set-webcam': {
      if (state.idleSource.type === 'webcam') return state
      return {
        ...state,
        idleSource: { type: 'webcam' },
      }
    }

    case 'idle/set-recording': {
      if (!recordingsById.has(action.recordingId)) return state
      return {
        ...state,
        idleSource: { type: 'recording', recordingId: action.recordingId, muted: action.muted },
      }
    }

    case 'idle/set-muted': {
      if (state.idleSource.type !== 'recording' || state.idleSource.muted === action.muted) return state
      return {
        ...state,
        idleSource: { ...state.idleSource, muted: action.muted },
      }
    }

    case 'playback/play-card': {
      const rec = recordingsById.get(action.recordingId)
      if (!rec || rec.missing) return state
      if (!state.playlist.some((p) => p.recordingId === action.recordingId)) return state

      if (state.playback.currentId === action.recordingId) {
        if (state.playback.status === 'playing') {
          return {
            ...state,
            playback: {
              ...state.playback,
              status: 'paused',
            },
          }
        }
        if (state.playback.status === 'paused') {
          return {
            ...state,
            playback: {
              ...state.playback,
              status: 'playing',
            },
          }
        }
      }

      return {
        ...state,
        playback: {
          currentId: action.recordingId,
          positionMs: 0,
          status: 'playing',
          playedIds: removeId(state.playback.playedIds, action.recordingId),
        },
      }
    }

    case 'playback/play-main': {
      if (state.playback.status === 'playing') return state

      if (state.playback.status === 'paused' && state.playback.currentId !== null) {
        const currentRec = recordingsById.get(state.playback.currentId)
        if (
          currentRec &&
          !currentRec.missing &&
          state.playlist.some((p) => p.recordingId === state.playback.currentId)
        ) {
          return {
            ...state,
            playback: {
              ...state.playback,
              status: 'playing',
            },
          }
        }
      }

      // First unplayed, non-missing item in playlist
      const unplayedIdx = state.playlist.findIndex((p) => {
        const rec = recordingsById.get(p.recordingId)
        return Boolean(rec && !rec.missing && !state.playback.playedIds.includes(p.recordingId))
      })
      if (unplayedIdx >= 0) {
        const targetId = state.playlist[unplayedIdx].recordingId
        return {
          ...state,
          playback: {
            currentId: targetId,
            positionMs: 0,
            status: 'playing',
            playedIds: [...state.playback.playedIds],
          },
        }
      }

      // Restart list from first playable item
      const firstPlayableIdx = findNextPlayableIndex(state.playlist, recordingsById, 0)
      if (firstPlayableIdx >= 0) {
        const targetId = state.playlist[firstPlayableIdx].recordingId
        return {
          ...state,
          playback: {
            currentId: targetId,
            positionMs: 0,
            status: 'playing',
            playedIds: [],
          },
        }
      }

      return state
    }

    case 'playback/pause': {
      if (state.playback.status !== 'playing') return state
      return {
        ...state,
        playback: {
          ...state.playback,
          status: 'paused',
        },
      }
    }

    case 'playback/next': {
      const currentIdx =
        state.playback.currentId !== null
          ? state.playlist.findIndex((p) => p.recordingId === state.playback.currentId)
          : -1
      const nextPlayed =
        state.playback.currentId !== null && currentIdx >= 0
          ? addUniqueId(state.playback.playedIds, state.playback.currentId)
          : [...state.playback.playedIds]

      const nextIdx = findNextPlayableIndex(state.playlist, recordingsById, currentIdx >= 0 ? currentIdx + 1 : 0)
      if (nextIdx >= 0) {
        const nextId = state.playlist[nextIdx].recordingId
        return {
          ...state,
          playback: {
            currentId: nextId,
            positionMs: 0,
            status: 'playing',
            playedIds: removeId(nextPlayed, nextId),
          },
        }
      }

      return {
        ...state,
        playback: {
          currentId: null,
          positionMs: 0,
          status: 'idle',
          playedIds: nextPlayed,
        },
      }
    }

    case 'playback/prev': {
      if (state.playback.currentId === null) return state
      const currentIdx = state.playlist.findIndex((p) => p.recordingId === state.playback.currentId)
      if (currentIdx > 0) {
        const prevIdx = findPrevPlayableIndex(state.playlist, recordingsById, currentIdx - 1)
        if (prevIdx >= 0) {
          const prevId = state.playlist[prevIdx].recordingId
          return {
            ...state,
            playback: {
              currentId: prevId,
              positionMs: 0,
              status: 'playing',
              playedIds: removeId(state.playback.playedIds, prevId),
            },
          }
        }
      }

      const currentRec = recordingsById.get(state.playback.currentId)
      if (currentRec && !currentRec.missing) {
        return {
          ...state,
          playback: {
            ...state.playback,
            positionMs: 0,
          },
        }
      }
      return state
    }

    case 'playback/seek': {
      if (state.playback.currentId === null) return state
      const rec = recordingsById.get(state.playback.currentId)
      const clamped = clampPositionForRecording(action.positionMs, rec)
      if (clamped === state.playback.positionMs) return state
      return {
        ...state,
        playback: {
          ...state.playback,
          positionMs: clamped,
        },
      }
    }

    case 'playback/tick': {
      if (state.playback.currentId === null || state.playback.status !== 'playing') return state
      const rec = recordingsById.get(state.playback.currentId)
      const clamped = clampPositionForRecording(action.positionMs, rec)
      if (clamped === state.playback.positionMs) return state
      return {
        ...state,
        playback: {
          ...state.playback,
          positionMs: clamped,
        },
      }
    }

    case 'playback/complete-current': {
      if (state.playback.currentId === null) return state
      const currentIdx = state.playlist.findIndex((p) => p.recordingId === state.playback.currentId)
      const currentItem = currentIdx >= 0 ? state.playlist[currentIdx] : undefined
      const currentRec = recordingsById.get(state.playback.currentId)

      if (currentItem?.loop && currentRec && !currentRec.missing) {
        return {
          ...state,
          playback: {
            ...state.playback,
            positionMs: 0,
            status: 'playing',
          },
        }
      }

      const nextPlayed =
        currentIdx >= 0
          ? addUniqueId(state.playback.playedIds, state.playback.currentId)
          : [...state.playback.playedIds]
      const nextIdx = findNextPlayableIndex(state.playlist, recordingsById, currentIdx >= 0 ? currentIdx + 1 : 0)
      if (nextIdx >= 0) {
        const nextId = state.playlist[nextIdx].recordingId
        return {
          ...state,
          playback: {
            currentId: nextId,
            positionMs: 0,
            status: 'playing',
            playedIds: removeId(nextPlayed, nextId),
          },
        }
      }

      return {
        ...state,
        playback: {
          currentId: null,
          positionMs: 0,
          status: 'idle',
          playedIds: nextPlayed,
        },
      }
    }

    case 'playback/stop': {
      return {
        ...state,
        playback: {
          currentId: null,
          positionMs: 0,
          status: 'idle',
          playedIds: [],
        },
      }
    }

    case 'output/set-camera': {
      if (state.output.cameraOn === action.enabled) return state
      return { ...state, output: { ...state.output, cameraOn: action.enabled } }
    }

    case 'output/set-mic': {
      if (state.output.micOn === action.enabled) return state
      return { ...state, output: { ...state.output, micOn: action.enabled } }
    }

    case 'output/set-monitor': {
      if (state.output.monitor === action.enabled) return state
      return { ...state, output: { ...state.output, monitor: action.enabled } }
    }

    case 'output/set-mirror': {
      if (state.output.mirror === action.mirrored) return state
      return { ...state, output: { ...state.output, mirror: action.mirrored } }
    }

    case 'output/set-av-sync': {
      const clamped = clampAvSyncMs(action.avSyncMs)
      if (state.output.avSyncMs === clamped) return state
      return { ...state, output: { ...state.output, avSyncMs: clamped } }
    }

    case 'output/set-content': {
      if (state.output.content === action.content) return state
      return { ...state, output: { ...state.output, content: action.content } }
    }

    case 'output/set-resolution': {
      // Disallow changing resolution or FPS while live camera output is active
      if (state.output.cameraOn) return state
      const { width, height, fps } = action.resolution
      if (
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        !Number.isFinite(fps) ||
        width <= 0 ||
        height <= 0 ||
        fps <= 0
      ) {
        return state
      }
      const nextRes: StudioResolution = {
        width: Math.round(width),
        height: Math.round(height),
        fps: Math.round(fps),
      }
      return { ...state, output: { ...state.output, resolution: nextRes } }
    }

    case 'output/set-webcam-device': {
      if (state.output.webcamDeviceId === action.deviceId) return state
      return { ...state, output: { ...state.output, webcamDeviceId: action.deviceId } }
    }

    case 'output/set-mic-device': {
      if (state.output.micDeviceId === action.deviceId) return state
      return { ...state, output: { ...state.output, micDeviceId: action.deviceId } }
    }

    case 'output/set-clip-volume': {
      const clamped = clampVolume(action.volume, state.output.clipVolume)
      if (state.output.clipVolume === clamped) return state
      return { ...state, output: { ...state.output, clipVolume: clamped } }
    }

    case 'output/set-mic-volume': {
      const clamped = clampVolume(action.volume, state.output.micVolume)
      if (state.output.micVolume === clamped) return state
      return { ...state, output: { ...state.output, micVolume: clamped } }
    }

    case 'setup/set-step': {
      if (state.setup.steps[action.step] === action.completed) return state
      return {
        ...state,
        setup: {
          ...state.setup,
          steps: {
            ...state.setup.steps,
            [action.step]: action.completed,
          },
        },
      }
    }

    case 'setup/set-steps': {
      const nextSteps: StudioSetupSteps = {
        ...state.setup.steps,
        ...action.steps,
      }
      if (
        nextSteps.driver === state.setup.steps.driver &&
        nextSteps.permissions === state.setup.steps.permissions &&
        nextSteps.tested === state.setup.steps.tested
      ) {
        return state
      }
      return {
        ...state,
        setup: {
          ...state.setup,
          steps: nextSteps,
        },
      }
    }

    case 'setup/skip': {
      if (state.setup.skipped === action.skipped) return state
      return {
        ...state,
        setup: {
          ...state.setup,
          skipped: action.skipped,
        },
      }
    }

    case 'setup/reset': {
      return {
        ...state,
        setup: {
          ...state.setup,
          steps: { driver: false, permissions: false, tested: false },
          skipped: false,
        },
      }
    }

    case 'setup/set-os': {
      const nextOs = normalizeStudioOS(action.os)
      if (state.setup.os === nextOs) return state
      return {
        ...state,
        setup: {
          ...state.setup,
          os: nextOs,
        },
      }
    }

    case 'ui/set-mode': {
      if (state.ui.mode === action.mode) return state
      return { ...state, ui: { ...state.ui, mode: action.mode } }
    }

    case 'ui/set-hud-expanded': {
      if (state.ui.hudExpanded === action.expanded) return state
      return { ...state, ui: { ...state.ui, hudExpanded: action.expanded } }
    }

    case 'session/hydrate': {
      return sanitizeStudioState(action.state, state.setup.os)
    }

    default: {
      const _exhaustive: never = action
      return _exhaustive
    }
  }
}

function buildStatePatch(prev: StudioState, next: StudioState): Partial<StudioState> {
  const patch: Partial<StudioState> = {}
  if (prev.recordings !== next.recordings) patch.recordings = structuredClone(next.recordings)
  if (prev.playlist !== next.playlist) patch.playlist = structuredClone(next.playlist)
  if (prev.idleSource !== next.idleSource) patch.idleSource = structuredClone(next.idleSource)
  if (prev.playback !== next.playback) patch.playback = structuredClone(next.playback)
  if (prev.output !== next.output) patch.output = structuredClone(next.output)
  if (prev.setup !== next.setup) patch.setup = structuredClone(next.setup)
  if (prev.ui !== next.ui) patch.ui = structuredClone(next.ui)
  return patch
}

function getDebounceKey(action: StudioAction): string | null {
  if (CONTINUOUS_DEBOUNCE_TYPES.has(action.type)) {
    return action.type
  }
  if (DISCRETE_TOGGLE_DEBOUNCE_TYPES.has(action.type)) {
    if (action.type === 'playback/play-card' || action.type === 'playlist/toggle-loop') {
      return `${action.type}:${action.recordingId}`
    }
    return action.type
  }
  return null
}

export class StudioStore {
  private state: StudioState
  private revision = 0
  private loaded = false
  private hasInMemoryMutations = false
  private loadPromise: Promise<StudioState> | null = null
  private dispatchQueue: Promise<unknown> = Promise.resolve()
  private writeChain: Promise<void> = Promise.resolve()
  private writeSeq = 0
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private lastTickDiffAtMs = -Infinity
  private lastClockCapturedAtMs: number
  private diffListeners = new Set<(diff: StudioStateDiff) => void>()
  private clockListeners = new Set<(clock: StudioClockSnapshot) => void>()
  private pendingDebounced = new Map<string, PendingDebouncedAction>()

  private readonly sessionFilePathOverride?: string
  private readonly persistDebounceMs: number
  private readonly actionDebounceMs: number
  private readonly diffThrottleMs: number
  private readonly nowMonotonicMs: () => number

  constructor(options: StudioStoreOptions = {}) {
    this.sessionFilePathOverride = options.sessionFilePath
    this.persistDebounceMs = options.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS
    this.actionDebounceMs = options.actionDebounceMs ?? 0
    this.diffThrottleMs = options.diffThrottleMs ?? DEFAULT_DIFF_THROTTLE_MS
    this.nowMonotonicMs = options.nowMonotonicMs ?? (() => performance.now())
    this.state = createDefaultStudioState(process.platform)
    this.lastClockCapturedAtMs = this.nowMonotonicMs()
  }

  private getSessionFilePath(): string {
    return this.sessionFilePathOverride ?? path.join(app.getPath('userData'), SESSION_FILENAME)
  }

  public getState(): StudioState {
    return structuredClone(this.state)
  }

  public getClockSnapshot(): StudioClockSnapshot {
    return {
      currentId: this.state.playback.currentId,
      status: this.state.playback.status,
      positionMs: this.state.playback.positionMs,
      capturedAtMonotonicMs: this.lastClockCapturedAtMs,
      playbackRate: 1,
    }
  }

  public subscribeDiff(cb: (diff: StudioStateDiff) => void): () => void {
    this.diffListeners.add(cb)
    return () => {
      this.diffListeners.delete(cb)
    }
  }

  public subscribeClock(cb: (clock: StudioClockSnapshot) => void): () => void {
    this.clockListeners.add(cb)
    return () => {
      this.clockListeners.delete(cb)
    }
  }

  private emitDiff(patch: Partial<StudioState>, full = false): void {
    if (Object.keys(patch).length === 0 && !full) return
    this.revision += 1
    const diff: StudioStateDiff = {
      revision: this.revision,
      patch,
      ...(full ? { full: true } : {}),
    }
    for (const listener of this.diffListeners) {
      try {
        listener(diff)
      } catch (err) {
        log.warn('[StudioStore] Diff listener error:', err)
      }
    }
  }

  private emitClock(): void {
    const snapshot = this.getClockSnapshot()
    for (const listener of this.clockListeners) {
      try {
        listener(snapshot)
      } catch (err) {
        log.warn('[StudioStore] Clock listener error:', err)
      }
    }
  }

  private enqueueOperation<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.dispatchQueue.then(() => fn())
    this.dispatchQueue = next.catch(() => {})
    return next
  }

  private enqueueDispatch(action: StudioAction): Promise<StudioState> {
    return this.enqueueOperation(() => this.applyActionNow(action))
  }

  private executePendingDebounced(entry: PendingDebouncedAction): void {
    this.enqueueDispatch(entry.action).then(
      (state) => {
        for (const r of entry.resolvers) r(state)
      },
      (err) => {
        for (const rj of entry.rejecters) rj(err)
      },
    )
  }

  private flushPendingDebounced(): void {
    if (this.pendingDebounced.size === 0) return
    const entries = Array.from(this.pendingDebounced.values())
    this.pendingDebounced.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      this.executePendingDebounced(entry)
    }
  }

  private applyActionNow(action: StudioAction): StudioState {
    const prev = this.state
    const next = reduceStudioState(prev, action)
    this.state = next

    const patch = buildStatePatch(prev, next)
    if (Object.keys(patch).length === 0) {
      return this.getState()
    }
    this.hasInMemoryMutations = true

    if (patch.playback !== undefined) {
      this.lastClockCapturedAtMs = this.nowMonotonicMs()
      this.emitClock()
    }

    if (action.type === 'playback/tick') {
      const now = this.nowMonotonicMs()
      if (now - this.lastTickDiffAtMs >= this.diffThrottleMs) {
        this.lastTickDiffAtMs = now
        this.emitDiff(patch)
      }
      return this.getState()
    }

    if (patch.playback !== undefined) {
      this.lastTickDiffAtMs = this.nowMonotonicMs()
    }
    this.emitDiff(patch)
    this.schedulePersist()
    return this.getState()
  }

  public dispatch(action: StudioAction): Promise<StudioState> {
    if (this.actionDebounceMs > 0) {
      const debounceKey = getDebounceKey(action)
      if (debounceKey) {
        const existing = this.pendingDebounced.get(debounceKey)
        const resolvers = existing ? [...existing.resolvers] : []
        const rejecters = existing ? [...existing.rejecters] : []
        if (existing) {
          clearTimeout(existing.timer)
          this.pendingDebounced.delete(debounceKey)
        }

        return new Promise<StudioState>((resolve, reject) => {
          resolvers.push(resolve)
          rejecters.push(reject)
          const entry: PendingDebouncedAction = {
            action,
            resolvers,
            rejecters,
            timer: setTimeout(() => {
              if (this.pendingDebounced.get(debounceKey) !== entry) return
              this.pendingDebounced.delete(debounceKey)
              this.executePendingDebounced(entry)
            }, this.actionDebounceMs),
          }
          this.pendingDebounced.set(debounceKey, entry)
        })
      }
      this.flushPendingDebounced()
    }

    return this.enqueueDispatch(action)
  }

  public setClockPosition(currentId: string | null, positionMs: number, status: StudioPlaybackStatus): void {
    const prev = this.state
    const rec = currentId ? prev.recordings.find((r) => r.id === currentId) : undefined
    const clampedPos = currentId ? clampPositionForRecording(positionMs, rec) : 0
    const discreteChanged = prev.playback.currentId !== currentId || prev.playback.status !== status
    const positionChanged = prev.playback.positionMs !== clampedPos

    if (!discreteChanged && !positionChanged) return

    const nextPlayback: StudioPlaybackState = {
      ...prev.playback,
      currentId,
      positionMs: clampedPos,
      status,
    }
    this.state = {
      ...prev,
      playback: nextPlayback,
    }
    this.hasInMemoryMutations = true
    this.lastClockCapturedAtMs = this.nowMonotonicMs()
    this.emitClock()

    const now = this.nowMonotonicMs()
    if (discreteChanged) {
      this.lastTickDiffAtMs = now
      this.emitDiff({ playback: structuredClone(nextPlayback) })
      this.schedulePersist()
    } else if (now - this.lastTickDiffAtMs >= this.diffThrottleMs) {
      this.lastTickDiffAtMs = now
      this.emitDiff({ playback: structuredClone(nextPlayback) })
    }
  }

  public applyEffectsFallbackSync(recordingId?: string | null): void {
    this.applyActionNow({ type: 'output/set-content', content: 'raw' })
    if (recordingId) {
      this.applyActionNow({
        type: 'recording/set-effects-cache',
        id: recordingId,
        status: 'failed',
        fallbackNotice: true,
      })
    }
  }

  public addOrUpdateRecording(rec: Recording, addToPlaylist = false): Promise<StudioState> {
    return this.dispatch({ type: 'recording/add', recording: rec, addToPlaylist })
  }

  public updateRecordingIngest(id: string, patch: Partial<Omit<Recording, 'id'>>): Promise<StudioState> {
    return this.dispatch({ type: 'recording/update', id, patch })
  }

  public getProtectedFilePaths(): Set<string> {
    const result = new Set<string>()
    for (const filePath of collectProtectedPathsFromStudioState(this.state)) {
      result.add(normalizeProtectedPathKey(filePath))
    }
    return result
  }

  public async getProtectedFilePathsSafe(): Promise<Set<string>> {
    if (!this.loaded && !this.hasInMemoryMutations) {
      try {
        await this.ensureLoaded()
      } catch (err) {
        log.warn('[StudioStore] Failed to ensure session loaded for orphan protection:', err)
      }
      return this.getProtectedFilePaths()
    }

    const result = this.getProtectedFilePaths()
    if (!this.loaded) {
      try {
        const rawText = await fsp.readFile(this.getSessionFilePath(), 'utf8')
        const parsed: unknown = JSON.parse(rawText)
        const diskState = sanitizeStudioState(parsed, normalizeStudioOS(process.platform))
        for (const p of collectProtectedPathsFromStudioState(diskState)) {
          result.add(normalizeProtectedPathKey(p))
        }
      } catch {
        // Ignore ENOENT/corrupt disk file when combining with in-memory state
      }
    }
    return result
  }

  public ensureLoaded(): Promise<StudioState> {
    if (this.loaded) {
      return Promise.resolve(this.getState())
    }
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk().finally(() => {
        this.loadPromise = null
      })
    }
    return this.loadPromise
  }

  public loadFromDisk(): Promise<StudioState> {
    this.flushPendingDebounced()
    return this.enqueueOperation(async () => {
      if (this.hasInMemoryMutations) {
        this.loaded = true
        return this.getState()
      }
      if (this.persistTimer !== null) {
        clearTimeout(this.persistTimer)
        this.persistTimer = null
      }
      const filePath = this.getSessionFilePath()
      let nextState = createDefaultStudioState(process.platform)

      try {
        const rawText = await fsp.readFile(filePath, 'utf8')
        const parsed: unknown = JSON.parse(rawText)
        nextState = sanitizeStudioState(parsed, normalizeStudioOS(process.platform))
      } catch (err: unknown) {
        const code = err && typeof err === 'object' && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined
        if (code !== 'ENOENT') {
          log.warn(`[StudioStore] Failed to load session from ${filePath}; falling back to defaults:`, err)
        }
        nextState = createDefaultStudioState(process.platform)
      }

      this.state = nextState
      this.loaded = true
      this.hasInMemoryMutations = false
      this.lastClockCapturedAtMs = this.nowMonotonicMs()
      this.emitClock()
      this.emitDiff(this.getState(), true)
      return this.getState()
    })
  }

  private schedulePersist(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.enqueueWriteSnapshot(this.getState()).catch((err) => {
        log.warn('[StudioStore] Debounced session write failed:', err)
      })
    }, this.persistDebounceMs)
  }

  private enqueueWriteSnapshot(snapshot: StudioState): Promise<void> {
    const filePath = this.getSessionFilePath()
    const writeOperation = async () => {
      await fsp.mkdir(path.dirname(filePath), { recursive: true })
      const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${++this.writeSeq}`
      try {
        await fsp.writeFile(tmpPath, JSON.stringify(snapshot), 'utf8')
        await fsp.rename(tmpPath, filePath)
      } catch (err) {
        await fsp.unlink(tmpPath).catch(() => {})
        throw err
      }
    }

    const nextWrite = this.writeChain.then(writeOperation)
    this.writeChain = nextWrite.catch(() => {})
    return nextWrite
  }

  public async saveToDisk(): Promise<void> {
    this.flushPendingDebounced()
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    await this.dispatchQueue
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    await this.enqueueWriteSnapshot(this.getState())
  }

  public async flushPersistence(): Promise<void> {
    this.flushPendingDebounced()
    await this.dispatchQueue
    if (this.persistTimer !== null) {
      await this.saveToDisk()
      return
    }
    await this.writeChain
  }

  public applySetupSteps(steps: Partial<StudioSetupSteps>): Promise<StudioState> {
    return this.dispatch({ type: 'setup/set-steps', steps })
  }

  public async reverifySetup(): Promise<StudioState> {
    await this.ensureLoaded()
    const os = normalizeStudioOS(process.platform)
    const initialSteps = await this.enqueueOperation(() => ({ ...this.state.setup.steps }))
    const detected = await detectSetupSteps({
      platform: os,
      existingSteps: initialSteps,
    })

    const result = await this.enqueueOperation(() => {
      const prev = this.state
      const currentSteps = prev.setup.steps
      const mergedSteps: StudioSetupSteps = {
        driver: currentSteps.driver !== initialSteps.driver ? currentSteps.driver : detected.driver,
        permissions:
          currentSteps.permissions !== initialSteps.permissions ? currentSteps.permissions : detected.permissions,
        tested: currentSteps.tested !== initialSteps.tested ? currentSteps.tested : detected.tested,
      }

      let next = reduceStudioState(prev, { type: 'setup/set-os', os })
      next = reduceStudioState(next, { type: 'setup/set-steps', steps: mergedSteps })

      if (next !== prev) {
        this.state = next
        this.hasInMemoryMutations = true
        this.emitDiff(buildStatePatch(prev, next))
      }

      if (next === prev && this.persistTimer === null) {
        return { state: this.getState(), writePromise: null as Promise<void> | null }
      }

      if (this.persistTimer !== null) {
        clearTimeout(this.persistTimer)
        this.persistTimer = null
      }
      const writePromise = this.enqueueWriteSnapshot(this.getState())
      return { state: this.getState(), writePromise }
    })

    if (result.writePromise) {
      await result.writePromise
    }
    return result.state
  }

  public async reverifyMediaPresence(): Promise<StudioState> {
    const targets = await this.enqueueOperation(() =>
      this.state.recordings.map((rec) => ({ id: rec.id, filePath: rec.filePath })),
    )

    const probedById = new Map<string, { filePath: string; missing: boolean }>()
    for (const target of targets) {
      let isMissing = false
      if (!target.filePath) {
        isMissing = true
      } else {
        try {
          await fsp.access(target.filePath)
          isMissing = false
        } catch {
          isMissing = true
        }
      }
      probedById.set(target.id, { filePath: target.filePath, missing: isMissing })
    }

    const result = await this.enqueueOperation(() => {
      const prev = this.state
      let anyChanged = false
      const updatedRecordings = prev.recordings.map((rec) => {
        const probed = probedById.get(rec.id)
        if (probed && probed.filePath === rec.filePath && Boolean(rec.missing) !== probed.missing) {
          anyChanged = true
          return { ...rec, missing: probed.missing }
        }
        return rec
      })

      if (!anyChanged) {
        return { state: this.getState(), writePromise: null as Promise<void> | null }
      }

      const nextRecMap = new Map(updatedRecordings.map((r) => [r.id, r]))
      let nextPlayback = prev.playback
      if (prev.playback.currentId !== null) {
        const activeRec = nextRecMap.get(prev.playback.currentId)
        if (!activeRec || activeRec.missing) {
          const currentIdx = prev.playlist.findIndex((p) => p.recordingId === prev.playback.currentId)
          const nextPlayed = addUniqueId(prev.playback.playedIds, prev.playback.currentId)
          nextPlayback = advanceAfterRemovedOrMissingCurrent(
            prev.playlist,
            nextRecMap,
            currentIdx >= 0 ? currentIdx + 1 : 0,
            prev.playback.status === 'playing',
            nextPlayed,
          )
        }
      }

      const nextState: StudioState = {
        ...prev,
        recordings: updatedRecordings,
        playback: nextPlayback,
      }
      this.state = nextState
      this.hasInMemoryMutations = true
      const patch = buildStatePatch(prev, nextState)
      if (patch.playback !== undefined) {
        this.lastClockCapturedAtMs = this.nowMonotonicMs()
        this.emitClock()
      }
      this.emitDiff(patch)

      if (this.persistTimer !== null) {
        clearTimeout(this.persistTimer)
        this.persistTimer = null
      }
      const writePromise = this.enqueueWriteSnapshot(this.getState())
      return { state: this.getState(), writePromise }
    })

    if (result.writePromise) {
      await result.writePromise
    }
    return result.state
  }

  public getProjectSnapshot(): StudioState {
    const clone = this.getState()
    clone.output.cameraOn = false
    clone.output.micOn = false
    if (clone.playback.status === 'playing') {
      clone.playback.status = 'paused'
    }
    clone.recordings = clone.recordings.map((rec) => {
      const nextRec: Recording = {
        ...rec,
        effectsCacheStatus: 'idle',
        effectsFallbackNotice: false,
      }
      delete nextRec.effectsCachePath
      return nextRec
    })
    return clone
  }

  public dispose(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    for (const pending of this.pendingDebounced.values()) {
      clearTimeout(pending.timer)
      const snapshot = this.getState()
      for (const resolve of pending.resolvers) {
        resolve(snapshot)
      }
    }
    this.pendingDebounced.clear()
    this.diffListeners.clear()
    this.clockListeners.clear()
  }
}

export const studioStore = new StudioStore()

export function createStudioStore(options?: StudioStoreOptions): StudioStore {
  return new StudioStore(options)
}
