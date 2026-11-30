export const STUDIO_DEFAULT_WIDTH = 1920
export const STUDIO_DEFAULT_HEIGHT = 1080
export const STUDIO_DEFAULT_FPS = 30
export const STUDIO_MIN_AV_SYNC_MS = -2000
export const STUDIO_MAX_AV_SYNC_MS = 3000
export const SUPPORTED_STUDIO_VIDEO_EXTENSIONS = ['mp4', 'mov', 'mkv', 'webm'] as const

export const EXCLUDED_STUDIO_CONTROL_LABELS = [
  'Send to camera',
  'Edit this clip',
  'When clip ends',
  'Quick switch',
  'Mix mic in',
] as const

export interface FeatureFlags {
  virtualStudioV2: boolean
}

export type StartModePreference = 'dock' | 'edit' | 'studio'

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

export interface StudioLoopbackUrls {
  previewUrl: string
  hudUrl: string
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

export interface StudioV2Bridge {
  getState: () => Promise<StudioState>
  dispatch: (action: StudioAction) => Promise<StudioState>
  onStateDiff: (cb: (diff: StudioStateDiff) => void) => () => void
  onClockSync: (cb: (clock: StudioClockSnapshot) => void) => () => void
  onMicLevel: (cb: (meter: StudioMicLevel) => void) => () => void
  getLoopbackUrls: () => Promise<StudioLoopbackUrls>
  importMedia: (filePaths?: string[]) => Promise<MediaIngestResult[]>
  locateMedia: (recordingId: string) => Promise<Recording | null>
  startStudioRecording: () => Promise<void>
  setHudExpanded: (expanded: boolean, heightPx?: number) => Promise<void>
  checkDrivers: () => Promise<DriverAuditStatus>
  installDriver: () => Promise<DriverInstallResult>
  verifySetupStep: (step: StudioSetupStep) => Promise<StudioSetupState>
  getFeatureFlags: () => Promise<FeatureFlags>
  setFeatureFlag: (key: keyof FeatureFlags, value: boolean) => Promise<FeatureFlags>
}

const VALID_CACHE_STATUSES = new Set<string>(['idle', 'rendering', 'ready', 'failed'])
const VALID_PLAYBACK_STATUSES = new Set<string>(['idle', 'playing', 'paused'])
const VALID_CONTENT_MODES = new Set<string>(['raw', 'effects'])
const VALID_OS = new Set<string>(['linux', 'win32', 'darwin'])
const VALID_MODES = new Set<string>(['edit', 'studio'])
const VALID_STATE_KEYS = new Set<string>(['recordings', 'playlist', 'idleSource', 'playback', 'output', 'setup', 'ui'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertNonEmptyString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid contract value: ${field} must be a non-empty string`)
  }
}

function assertFiniteNonNegative(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid contract value: ${field} must be a finite non-negative number`)
  }
}

function assertBoolean(value: unknown, field: string): asserts value is boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid contract value: ${field} must be a boolean`)
  }
}

export function assertValidRecording(value: unknown): asserts value is Recording {
  if (!isRecord(value)) {
    throw new Error('Invalid Recording: expected object')
  }
  assertNonEmptyString(value.id, 'recording.id')
  assertNonEmptyString(value.name, 'recording.name')
  assertNonEmptyString(value.filePath, 'recording.filePath')
  assertFiniteNonNegative(value.durationMs, 'recording.durationMs')
  assertBoolean(value.hasAudio, 'recording.hasAudio')
  if (typeof value.thumbnailPath !== 'string') {
    throw new Error('Invalid Recording: recording.thumbnailPath must be a string')
  }
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) || value.createdAt <= 0) {
    throw new Error('Invalid Recording: recording.createdAt must be a positive finite number')
  }
  if (value.proxyPath !== undefined && typeof value.proxyPath !== 'string') {
    throw new Error('Invalid Recording: recording.proxyPath must be a string when present')
  }
  if (value.missing !== undefined && typeof value.missing !== 'boolean') {
    throw new Error('Invalid Recording: recording.missing must be a boolean when present')
  }
  if (value.projectMetaPath !== undefined && typeof value.projectMetaPath !== 'string') {
    throw new Error('Invalid Recording: recording.projectMetaPath must be a string when present')
  }
  if (value.effectsCachePath !== undefined && typeof value.effectsCachePath !== 'string') {
    throw new Error('Invalid Recording: recording.effectsCachePath must be a string when present')
  }
  if (
    value.effectsCacheStatus !== undefined &&
    (typeof value.effectsCacheStatus !== 'string' || !VALID_CACHE_STATUSES.has(value.effectsCacheStatus))
  ) {
    throw new Error(`Invalid Recording: unexpected effectsCacheStatus "${String(value.effectsCacheStatus)}"`)
  }
  if (value.effectsFallbackNotice !== undefined && typeof value.effectsFallbackNotice !== 'boolean') {
    throw new Error('Invalid Recording: recording.effectsFallbackNotice must be a boolean when present')
  }
}

function assertValidIdleSourceShape(value: unknown, recordingIds?: Set<string>): asserts value is IdleSource {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioState: idleSource must be an object')
  }
  if (value.type === 'webcam') {
    return
  }
  if (value.type === 'recording') {
    assertNonEmptyString(value.recordingId, 'idleSource.recordingId')
    if (recordingIds && !recordingIds.has(value.recordingId)) {
      throw new Error(`Invalid StudioState: idleSource.recordingId "${value.recordingId}" not found in recordings`)
    }
    assertBoolean(value.muted, 'idleSource.muted')
    return
  }
  throw new Error(`Invalid StudioState: unsupported idleSource.type "${String(value.type)}"`)
}

function assertValidPlaybackShape(value: unknown, recordingIds?: Set<string>): asserts value is StudioPlaybackState {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioState: playback must be an object')
  }
  if (value.currentId !== null) {
    assertNonEmptyString(value.currentId, 'playback.currentId')
    if (recordingIds && !recordingIds.has(value.currentId)) {
      throw new Error(`Invalid StudioState: playback.currentId "${value.currentId}" not found in recordings`)
    }
  }
  assertFiniteNonNegative(value.positionMs, 'playback.positionMs')
  if (typeof value.status !== 'string' || !VALID_PLAYBACK_STATUSES.has(value.status)) {
    throw new Error(`Invalid StudioState: playback.status "${String(value.status)}" is invalid`)
  }
  if (!Array.isArray(value.playedIds) || value.playedIds.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new Error('Invalid StudioState: playback.playedIds must be an array of non-empty strings')
  }
}

function assertValidOutputState(value: unknown): asserts value is StudioOutputState {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioState: output must be an object')
  }
  assertBoolean(value.cameraOn, 'output.cameraOn')
  assertBoolean(value.micOn, 'output.micOn')
  assertBoolean(value.monitor, 'output.monitor')
  assertBoolean(value.mirror, 'output.mirror')
  if (
    typeof value.avSyncMs !== 'number' ||
    !Number.isFinite(value.avSyncMs) ||
    value.avSyncMs < STUDIO_MIN_AV_SYNC_MS ||
    value.avSyncMs > STUDIO_MAX_AV_SYNC_MS
  ) {
    throw new Error(
      `Invalid StudioState: output.avSyncMs (${String(value.avSyncMs)}) must be within [${STUDIO_MIN_AV_SYNC_MS}, ${STUDIO_MAX_AV_SYNC_MS}]`,
    )
  }
  if (typeof value.content !== 'string' || !VALID_CONTENT_MODES.has(value.content)) {
    throw new Error(`Invalid StudioState: output.content "${String(value.content)}" is invalid`)
  }
  if (!isRecord(value.resolution)) {
    throw new Error('Invalid StudioState: output.resolution must be an object')
  }
  for (const dim of ['width', 'height', 'fps'] as const) {
    const v = value.resolution[dim]
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
      throw new Error(`Invalid StudioState: output.resolution.${dim} must be a positive integer`)
    }
  }
  if (value.webcamDeviceId !== null && typeof value.webcamDeviceId !== 'string') {
    throw new Error('Invalid StudioState: output.webcamDeviceId must be string | null')
  }
  if (value.micDeviceId !== null && typeof value.micDeviceId !== 'string') {
    throw new Error('Invalid StudioState: output.micDeviceId must be string | null')
  }
  for (const volKey of ['clipVolume', 'micVolume'] as const) {
    const vol = value[volKey]
    if (typeof vol !== 'number' || !Number.isFinite(vol) || vol < 0 || vol > 1) {
      throw new Error(`Invalid StudioState: output.${volKey} (${String(vol)}) must be in [0, 1]`)
    }
  }
}

function assertValidSetupState(value: unknown): asserts value is StudioSetupState {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioState: setup must be an object')
  }
  if (!isRecord(value.steps)) {
    throw new Error('Invalid StudioState: setup.steps must be an object')
  }
  assertBoolean(value.steps.driver, 'setup.steps.driver')
  assertBoolean(value.steps.permissions, 'setup.steps.permissions')
  assertBoolean(value.steps.tested, 'setup.steps.tested')
  assertBoolean(value.skipped, 'setup.skipped')
  if (typeof value.os !== 'string' || !VALID_OS.has(value.os)) {
    throw new Error(`Invalid StudioState: setup.os "${String(value.os)}" is invalid`)
  }
}

function assertValidUIState(value: unknown): asserts value is StudioUIState {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioState: ui must be an object')
  }
  if (typeof value.mode !== 'string' || !VALID_MODES.has(value.mode)) {
    throw new Error(`Invalid StudioState: ui.mode "${String(value.mode)}" is invalid`)
  }
  assertBoolean(value.hudExpanded, 'ui.hudExpanded')
}

export function assertValidStudioState(value: unknown): asserts value is StudioState {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioState: expected object')
  }
  for (const key of VALID_STATE_KEYS) {
    if (!(key in value)) {
      throw new Error(`Invalid StudioState: missing required key "${key}"`)
    }
  }
  if (!Array.isArray(value.recordings)) {
    throw new Error('Invalid StudioState: recordings must be an array')
  }
  const recordingIds = new Set<string>()
  for (const rec of value.recordings) {
    assertValidRecording(rec)
    if (recordingIds.has(rec.id)) {
      throw new Error(`Invalid StudioState: duplicate recording id "${rec.id}"`)
    }
    recordingIds.add(rec.id)
  }

  if (!Array.isArray(value.playlist)) {
    throw new Error('Invalid StudioState: playlist must be an array')
  }
  for (const item of value.playlist) {
    if (!isRecord(item)) {
      throw new Error('Invalid StudioState: playlist item must be an object')
    }
    assertNonEmptyString(item.recordingId, 'playlist[].recordingId')
    if (!recordingIds.has(item.recordingId)) {
      throw new Error(`Invalid StudioState: playlist references unknown recordingId "${item.recordingId}"`)
    }
    assertBoolean(item.loop, 'playlist[].loop')
  }

  assertValidIdleSourceShape(value.idleSource, recordingIds)
  assertValidPlaybackShape(value.playback, recordingIds)
  assertValidOutputState(value.output)
  assertValidSetupState(value.setup)
  assertValidUIState(value.ui)
}

export function assertValidDiff(value: unknown): asserts value is StudioStateDiff {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioStateDiff: expected object')
  }
  if (typeof value.revision !== 'number' || !Number.isInteger(value.revision) || value.revision < 0) {
    throw new Error('Invalid StudioStateDiff: revision must be a non-negative integer')
  }
  if (!isRecord(value.patch)) {
    throw new Error('Invalid StudioStateDiff: patch must be an object')
  }
  for (const key of Object.keys(value.patch)) {
    if (!VALID_STATE_KEYS.has(key)) {
      throw new Error(`Invalid StudioStateDiff: unexpected patch key "${key}"`)
    }
  }
  if (value.patch.recordings !== undefined) {
    if (!Array.isArray(value.patch.recordings)) {
      throw new Error('Invalid StudioStateDiff: patch.recordings must be an array')
    }
    const seenIds = new Set<string>()
    for (const rec of value.patch.recordings) {
      assertValidRecording(rec)
      if (seenIds.has(rec.id)) {
        throw new Error(`Invalid StudioStateDiff: duplicate recording id "${rec.id}" in patch.recordings`)
      }
      seenIds.add(rec.id)
    }
  }
  if (value.patch.playlist !== undefined) {
    if (!Array.isArray(value.patch.playlist)) {
      throw new Error('Invalid StudioStateDiff: patch.playlist must be an array')
    }
    for (const item of value.patch.playlist) {
      if (!isRecord(item)) {
        throw new Error('Invalid StudioStateDiff: patch.playlist item must be an object')
      }
      assertNonEmptyString(item.recordingId, 'patch.playlist[].recordingId')
      assertBoolean(item.loop, 'patch.playlist[].loop')
    }
  }
  if (value.patch.idleSource !== undefined) {
    assertValidIdleSourceShape(value.patch.idleSource)
  }
  if (value.patch.playback !== undefined) {
    assertValidPlaybackShape(value.patch.playback)
  }
  if (value.patch.output !== undefined) {
    assertValidOutputState(value.patch.output)
  }
  if (value.patch.setup !== undefined) {
    assertValidSetupState(value.patch.setup)
  }
  if (value.patch.ui !== undefined) {
    assertValidUIState(value.patch.ui)
  }
  if (value.full !== undefined && typeof value.full !== 'boolean') {
    throw new Error('Invalid StudioStateDiff: full must be boolean when present')
  }
}

export function assertValidClockSnapshot(value: unknown): asserts value is StudioClockSnapshot {
  if (!isRecord(value)) {
    throw new Error('Invalid StudioClockSnapshot: expected object')
  }
  if (value.currentId !== null && (typeof value.currentId !== 'string' || value.currentId.length === 0)) {
    throw new Error('Invalid StudioClockSnapshot: currentId must be null or a non-empty string')
  }
  if (typeof value.status !== 'string' || !VALID_PLAYBACK_STATUSES.has(value.status)) {
    throw new Error(`Invalid StudioClockSnapshot: invalid status "${String(value.status)}"`)
  }
  assertFiniteNonNegative(value.positionMs, 'clock.positionMs')
  assertFiniteNonNegative(value.capturedAtMonotonicMs, 'clock.capturedAtMonotonicMs')
  assertFiniteNonNegative(value.playbackRate, 'clock.playbackRate')
}

export function assertValidDriverAuditStatus(value: unknown): asserts value is DriverAuditStatus {
  if (!isRecord(value)) {
    throw new Error('Invalid DriverAuditStatus: expected object')
  }
  if (typeof value.os !== 'string' || !VALID_OS.has(value.os)) {
    throw new Error(`Invalid DriverAuditStatus: os "${String(value.os)}" is invalid`)
  }
  assertBoolean(value.cameraDriverInstalled, 'driverStatus.cameraDriverInstalled')
  assertBoolean(value.micDriverInstalled, 'driverStatus.micDriverInstalled')
  if (value.cameraDevicePath !== undefined && typeof value.cameraDevicePath !== 'string') {
    throw new Error('Invalid DriverAuditStatus: cameraDevicePath must be a string when present')
  }
  if (value.details !== undefined && typeof value.details !== 'string') {
    throw new Error('Invalid DriverAuditStatus: details must be a string when present')
  }
  if (
    value.limitations !== undefined &&
    (!Array.isArray(value.limitations) || value.limitations.some((entry) => typeof entry !== 'string'))
  ) {
    throw new Error('Invalid DriverAuditStatus: limitations must be string[] when present')
  }
}

export function assertNoColorLiteralsInSource(source: string, label = 'source'): void {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const hits = stripped.match(/#[0-9a-fA-F]{3,8}\b|(?:rgb|hsl)a?\(\s*(?:\d+|\.\d+)/gi) ?? []
  if (hits.length > 0) {
    throw new Error(`Disallowed color literals in ${label}: ${[...new Set(hits)].join(', ')}`)
  }
}

export function assertMinFontSizeInSource(source: string, label = 'source'): void {
  const violations: string[] = []
  for (const match of source.matchAll(/text-\[([\d.]+)(px|rem)\]/g)) {
    const px = match[2] === 'px' ? Number(match[1]) : Number(match[1]) * 16
    if (px < 11) {
      violations.push(match[0])
    }
  }
  for (const match of source.matchAll(/font-size:\s*([\d.]+)(px|rem)/g)) {
    const px = match[2] === 'px' ? Number(match[1]) : Number(match[1]) * 16
    if (px < 11 && Number(match[1]) !== 0) {
      violations.push(match[0])
    }
  }
  for (const match of source.matchAll(/fontSize\s*:\s*(?:(['"])([\d.]+)(px|rem)?\1|([\d.]+))/g)) {
    const numStr = match[2] ?? match[4]
    const unit = match[3] ?? 'px'
    const num = Number(numStr)
    const px = unit === 'rem' ? num * 16 : num
    if (px < 11 && num !== 0) {
      violations.push(match[0])
    }
  }
  if (violations.length > 0) {
    throw new Error(`Font size below 11px floor in ${label}: ${violations.join(', ')}`)
  }
}

export function assertNoFontFamilyInSource(source: string, label = 'source'): void {
  if (/font-family|fontFamily/.test(source)) {
    throw new Error(`Disallowed font-family declaration in ${label}`)
  }
}

export function assertNoExcludedStudioControls(renderedText: string): void {
  const normalized = renderedText.replace(/\s+/g, ' ').toLowerCase()
  const found = EXCLUDED_STUDIO_CONTROL_LABELS.filter((label) => normalized.includes(label.toLowerCase()))
  if (found.length > 0) {
    throw new Error(`Excluded Studio control(s) detected: ${found.join(', ')}`)
  }
}
