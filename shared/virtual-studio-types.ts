import {
  DEFAULT_AV_SYNC_OFFSET_MS,
  DEFAULT_VIRTUAL_STUDIO_RESOLUTION,
  MAX_AV_SYNC_OFFSET_MS,
  MIN_AV_SYNC_OFFSET_MS,
} from './virtual-camera-types'

export { DEFAULT_AV_SYNC_OFFSET_MS, DEFAULT_VIRTUAL_STUDIO_RESOLUTION, MAX_AV_SYNC_OFFSET_MS, MIN_AV_SYNC_OFFSET_MS }

export type EffectsCacheStatus = 'idle' | 'rendering' | 'ready' | 'failed'

export interface Recording {
  id: string
  name: string
  filePath: string
  durationMs: number
  hasAudio: boolean
  thumbnailPath: string
  proxyPath?: string
  createdAt: number
  missing?: boolean
  projectMetaPath?: string
  webcamVideoPath?: string
  effectsCachePath?: string
  effectsCacheStatus?: EffectsCacheStatus
  effectsFallbackNotice?: boolean
}

export interface PlaylistItem {
  recordingId: string
  loop: boolean
}

export type IdleSource = { type: 'webcam' } | { type: 'recording'; recordingId: string; muted: boolean }

export type StudioPlaybackStatus = 'idle' | 'playing' | 'paused'

export interface StudioPlaybackState {
  currentId: string | null
  positionMs: number
  status: StudioPlaybackStatus
  playedIds: string[]
}

export type StudioVideoContentMode = 'raw' | 'effects'

export interface StudioResolution {
  width: number
  height: number
  fps: number
}

export interface StudioOutputState {
  cameraOn: boolean
  micOn: boolean
  monitor: boolean
  mirror: boolean
  avSyncMs: number
  content: StudioVideoContentMode
  resolution: StudioResolution
  webcamDeviceId: string | null
  micDeviceId: string | null
  clipVolume: number
  micVolume: number
}

export type StudioOS = 'linux' | 'win32' | 'darwin'

export interface StudioSetupSteps {
  driver: boolean
  permissions: boolean
  tested: boolean
}

export type StudioSetupStep = keyof StudioSetupSteps

export interface StudioSetupState {
  steps: StudioSetupSteps
  skipped: boolean
  os: StudioOS
}

export type StudioMode = 'edit' | 'studio'

export interface StudioUIState {
  mode: StudioMode
  hudExpanded: boolean
}

export interface StudioState {
  recordings: Recording[]
  playlist: PlaylistItem[]
  idleSource: IdleSource
  playback: StudioPlaybackState
  output: StudioOutputState
  setup: StudioSetupState
  ui: StudioUIState
}

export type StartModePreference = 'dock' | 'edit' | 'studio'

export const START_MODE_SETTINGS_KEY = 'studio.startMode' as const
export const HIDE_STUDIO_SETTINGS_KEY = 'studio.hideStudio' as const

export const SUPPORTED_STUDIO_VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv', 'webm'] as const

export interface StudioClockSnapshot {
  currentId: string | null
  status: StudioPlaybackStatus
  positionMs: number
  capturedAtMonotonicMs: number
  playbackRate: number
}

export interface StudioStateDiff {
  revision: number
  patch: Partial<StudioState>
  full?: boolean
}

export interface StudioMicLevel {
  rms: number
  speaking: boolean
  micLive: boolean
}

export interface DriverAuditStatus {
  os: StudioOS
  cameraDriverInstalled: boolean
  micDriverInstalled: boolean
  cameraDevicePath?: string
  details?: string
  limitations?: string[]
}

export interface DriverInstallResult {
  success: boolean
  error?: string
  requiresManualApproval?: boolean
  instructions?: string
}

export type MediaIngestStage = 'probing' | 'thumbnail' | 'proxy' | 'ready' | 'failed'

export interface MediaIngestJob {
  tempId: string
  fileName: string
  sourcePath: string
  stage: MediaIngestStage
  progress: number
  error?: string
  recordingId?: string
}

export interface MediaIngestResult {
  ok: boolean
  recording?: Recording
  sourcePath: string
  error?: string
}

export type StudioAction =
  | { type: 'recording/add'; recording: Recording; addToPlaylist?: boolean }
  | { type: 'recording/update'; id: string; patch: Partial<Omit<Recording, 'id'>> }
  | { type: 'recording/rename'; id: string; name: string }
  | { type: 'recording/remove'; id: string }
  | { type: 'recording/mark-missing'; id: string; missing: boolean }
  | {
      type: 'recording/relocate'
      id: string
      filePath: string
      durationMs?: number
      hasAudio?: boolean
      thumbnailPath?: string
      proxyPath?: string
    }
  | {
      type: 'recording/set-effects-cache'
      id: string
      status: EffectsCacheStatus
      cachePath?: string
      fallbackNotice?: boolean
    }
  | { type: 'playlist/add'; recordingId: string; index?: number; playNow?: boolean }
  | { type: 'playlist/remove'; recordingId: string }
  | { type: 'playlist/reorder'; fromIndex: number; toIndex: number }
  | { type: 'playlist/toggle-loop'; recordingId: string; loop?: boolean }
  | { type: 'playlist/clear' }
  | { type: 'idle/set-webcam' }
  | { type: 'idle/set-recording'; recordingId: string; muted: boolean }
  | { type: 'idle/set-muted'; muted: boolean }
  | { type: 'playback/play-card'; recordingId: string }
  | { type: 'playback/play-main' }
  | { type: 'playback/pause' }
  | { type: 'playback/next' }
  | { type: 'playback/prev' }
  | { type: 'playback/seek'; positionMs: number }
  | { type: 'playback/tick'; positionMs: number }
  | { type: 'playback/complete-current' }
  | { type: 'playback/stop' }
  | { type: 'output/set-camera'; enabled: boolean }
  | { type: 'output/set-mic'; enabled: boolean }
  | { type: 'output/set-monitor'; enabled: boolean }
  | { type: 'output/set-mirror'; mirrored: boolean }
  | { type: 'output/set-av-sync'; avSyncMs: number }
  | { type: 'output/set-content'; content: StudioVideoContentMode }
  | { type: 'output/set-resolution'; resolution: StudioResolution }
  | { type: 'output/set-webcam-device'; deviceId: string | null }
  | { type: 'output/set-mic-device'; deviceId: string | null }
  | { type: 'output/set-clip-volume'; volume: number }
  | { type: 'output/set-mic-volume'; volume: number }
  | { type: 'setup/set-step'; step: StudioSetupStep; completed: boolean }
  | { type: 'setup/set-steps'; steps: Partial<StudioSetupSteps> }
  | { type: 'setup/skip'; skipped: boolean }
  | { type: 'setup/reset' }
  | { type: 'setup/set-os'; os: StudioOS }
  | { type: 'ui/set-mode'; mode: StudioMode }
  | { type: 'ui/set-hud-expanded'; expanded: boolean }
  | { type: 'session/hydrate'; state: StudioState }
