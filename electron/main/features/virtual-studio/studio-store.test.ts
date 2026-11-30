import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_VIRTUAL_STUDIO_RESOLUTION,
  MAX_AV_SYNC_OFFSET_MS,
  MIN_AV_SYNC_OFFSET_MS,
  type Recording,
  type StudioState,
  type StudioStateDiff,
} from '../../../../shared/virtual-studio-types'
import { createDefaultStudioState } from '../../../../shared/virtual-studio-utils'

const mockDetectSetupSteps = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ driver: true, permissions: true, tested: false }),
)

vi.mock('./driver-setup', () => ({
  detectSetupSteps: mockDetectSetupSteps,
}))

vi.mock('electron-log/main', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}))

import { StudioStore, collectProtectedPathsFromStudioState, reduceStudioState } from './studio-store'

function makeRec(overrides: Partial<Recording> & { id: string }): Recording {
  return {
    name: `Clip ${overrides.id}`,
    filePath: `/tmp/videos/${overrides.id}.mp4`,
    durationMs: 30_000,
    hasAudio: true,
    thumbnailPath: `/tmp/thumbs/${overrides.id}.jpg`,
    createdAt: 1_700_000_000_000,
    ...overrides,
  }
}

describe('StudioStore', () => {
  let tempDir: string
  let sessionFilePath: string
  let clockMs: number
  let store: StudioStore

  beforeEach(async () => {
    vi.clearAllMocks()
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-store-test-'))
    sessionFilePath = path.join(tempDir, 'virtual-studio-session.json')
    clockMs = 1_000
    store = new StudioStore({
      sessionFilePath,
      persistDebounceMs: 10,
      actionDebounceMs: 0,
      diffThrottleMs: 1000,
      nowMonotonicMs: () => clockMs,
    })
  })

  afterEach(async () => {
    store.dispose()
    await fsp.rm(tempDir, { recursive: true, force: true })
  })

  it('handles recording CRUD, rename by ID, relocate, effects cache, and mark-missing', async () => {
    const r1 = makeRec({ id: 'r1', name: 'Intro' })
    const r2 = makeRec({ id: 'r2', name: 'Demo' })
    await store.addOrUpdateRecording(r1, true)
    await store.addOrUpdateRecording(r2, true)
    await store.dispatch({ type: 'idle/set-recording', recordingId: 'r1', muted: false })

    // Inline rename preserves playlist & idleSource references by ID
    await store.dispatch({ type: 'recording/rename', id: 'r1', name: '  Updated Intro  ' })
    let state = store.getState()
    expect(state.recordings[0].name).toBe('Updated Intro')
    expect(state.playlist[0].recordingId).toBe('r1')
    expect(state.idleSource).toEqual({ type: 'recording', recordingId: 'r1', muted: false })

    // Empty rename is ignored
    await store.dispatch({ type: 'recording/rename', id: 'r1', name: '   ' })
    expect(store.getState().recordings[0].name).toBe('Updated Intro')

    // Update ingest metadata & effects cache
    await store.updateRecordingIngest('r1', { durationMs: 45_000, proxyPath: '/tmp/proxies/r1.mp4' })
    await store.dispatch({
      type: 'recording/set-effects-cache',
      id: 'r1',
      status: 'ready',
      cachePath: '/tmp/cache/r1-fx.mp4',
      fallbackNotice: true,
    })
    state = store.getState()
    expect(state.recordings[0].durationMs).toBe(45_000)
    expect(state.recordings[0].proxyPath).toBe('/tmp/proxies/r1.mp4')
    expect(state.recordings[0].effectsCacheStatus).toBe('ready')
    expect(state.recordings[0].effectsCachePath).toBe('/tmp/cache/r1-fx.mp4')
    expect(state.recordings[0].effectsFallbackNotice).toBe(true)

    // Playing r1 then marking missing advances cleanly to r2
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })
    expect(store.getState().playback.currentId).toBe('r1')
    await store.dispatch({ type: 'recording/mark-missing', id: 'r1', missing: true })
    state = store.getState()
    expect(state.recordings[0].missing).toBe(true)
    expect(state.playback.currentId).toBe('r2')
    expect(state.playback.status).toBe('playing')

    // Relocate restores missing=false
    await store.dispatch({
      type: 'recording/relocate',
      id: 'r1',
      filePath: '/tmp/relocated/r1.mp4',
      durationMs: 50_000,
    })
    expect(store.getState().recordings[0].missing).toBe(false)
    expect(store.getState().recordings[0].filePath).toBe('/tmp/relocated/r1.mp4')

    // Remove r2 while playing advances to idle (r1 is marked played/before, wait r1 is at index 0 before r2!)
    await store.dispatch({ type: 'recording/remove', id: 'r2' })
    expect(store.getState().playback.status).toBe('idle')
    expect(store.getState().playback.currentId).toBeNull()

    // Removing r1 resets idleSource to webcam
    await store.dispatch({ type: 'recording/remove', id: 'r1' })
    expect(store.getState().idleSource).toEqual({ type: 'webcam' })
    expect(store.getState().recordings).toEqual([])
  })

  it('implements the full playlist & playback state machine accurately', async () => {
    const r1 = makeRec({ id: 'r1', durationMs: 20_000 })
    const r2 = makeRec({ id: 'r2', durationMs: 30_000, missing: true })
    const r3 = makeRec({ id: 'r3', durationMs: 40_000 })
    await store.addOrUpdateRecording(r1, true)
    await store.addOrUpdateRecording(r2, true)
    await store.addOrUpdateRecording(r3, true)

    // Play-card on missing recording is a no-op
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r2' })
    expect(store.getState().playback.currentId).toBeNull()

    // Play-main starts first unplayed non-missing (r1)
    await store.dispatch({ type: 'playback/play-main' })
    expect(store.getState().playback).toEqual({
      currentId: 'r1',
      positionMs: 0,
      status: 'playing',
      playedIds: [],
    })

    // Seek while playing clamps to durationMs
    await store.dispatch({ type: 'playback/seek', positionMs: 12_500 })
    expect(store.getState().playback.positionMs).toBe(12_500)
    await store.dispatch({ type: 'playback/seek', positionMs: 99_999 })
    expect(store.getState().playback.positionMs).toBe(20_000)

    // Play-card on current playing pauses preserving positionMs
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })
    expect(store.getState().playback.status).toBe('paused')
    expect(store.getState().playback.positionMs).toBe(20_000)

    // Seek works while paused
    await store.dispatch({ type: 'playback/seek', positionMs: 5_000 })
    expect(store.getState().playback.positionMs).toBe(5_000)
    expect(store.getState().playback.status).toBe('paused')

    // Play-card on current paused resumes preserving positionMs
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })
    expect(store.getState().playback.status).toBe('playing')
    expect(store.getState().playback.positionMs).toBe(5_000)

    // Explicit pause then play-main resumes paused position
    await store.dispatch({ type: 'playback/pause' })
    expect(store.getState().playback.status).toBe('paused')
    await store.dispatch({ type: 'playback/play-main' })
    expect(store.getState().playback.status).toBe('playing')
    expect(store.getState().playback.positionMs).toBe(5_000)

    // Enable loop on r1: complete-current repeats r1 at 0:00
    await store.dispatch({ type: 'playlist/toggle-loop', recordingId: 'r1', loop: true })
    await store.dispatch({ type: 'playback/complete-current' })
    expect(store.getState().playback.currentId).toBe('r1')
    expect(store.getState().playback.positionMs).toBe(0)
    expect(store.getState().playback.status).toBe('playing')

    // Manual next skips even when loop=true, and skips missing r2 -> lands on r3
    await store.dispatch({ type: 'playback/next' })
    expect(store.getState().playback.currentId).toBe('r3')
    expect(store.getState().playback.playedIds).toEqual(['r1'])

    // Prev skips missing r2 backwards -> lands on r1 and removes r1 from playedIds
    await store.dispatch({ type: 'playback/prev' })
    expect(store.getState().playback.currentId).toBe('r1')
    expect(store.getState().playback.playedIds).toEqual([])

    // Disable loop and complete r1 -> skips r2 -> r3 -> complete r3 -> idle
    await store.dispatch({ type: 'playlist/toggle-loop', recordingId: 'r1', loop: false })
    await store.dispatch({ type: 'playback/complete-current' })
    expect(store.getState().playback.currentId).toBe('r3')
    await store.dispatch({ type: 'playback/complete-current' })
    expect(store.getState().playback.status).toBe('idle')
    expect(store.getState().playback.currentId).toBeNull()
    expect(store.getState().playback.playedIds).toEqual(['r1', 'r3'])

    // Play-main when all played restarts list from r1
    await store.dispatch({ type: 'playback/play-main' })
    expect(store.getState().playback.currentId).toBe('r1')
    expect(store.getState().playback.playedIds).toEqual([])

    // Play-card on non-current (r3) starts r3 from 0:00 immediately
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r3' })
    expect(store.getState().playback.currentId).toBe('r3')
    expect(store.getState().playback.positionMs).toBe(0)

    // Reorder playlist does not interrupt active playback
    await store.dispatch({ type: 'playlist/reorder', fromIndex: 2, toIndex: 0 })
    expect(store.getState().playlist.map((p) => p.recordingId)).toEqual(['r3', 'r1', 'r2'])
    expect(store.getState().playback.currentId).toBe('r3')
    expect(store.getState().playback.status).toBe('playing')

    // Stop resets playback
    await store.dispatch({ type: 'playback/stop' })
    expect(store.getState().playback).toEqual({
      currentId: null,
      positionMs: 0,
      status: 'idle',
      playedIds: [],
    })

    // playlist/add with playNow & playlist/remove & playlist/clear
    await store.dispatch({ type: 'playlist/remove', recordingId: 'r3' })
    await store.dispatch({ type: 'playlist/add', recordingId: 'r3', index: 1, playNow: true })
    expect(store.getState().playlist.map((p) => p.recordingId)).toEqual(['r1', 'r3', 'r2'])
    expect(store.getState().playback.currentId).toBe('r3')
    await store.dispatch({ type: 'playlist/clear' })
    expect(store.getState().playlist).toEqual([])
    expect(store.getState().playback.status).toBe('idle')
  })

  it('handles output, idle, setup, and ui actions and locks resolution while cameraOn is true', async () => {
    const r1 = makeRec({ id: 'r1' })
    await store.addOrUpdateRecording(r1, true)

    await store.dispatch({ type: 'idle/set-recording', recordingId: 'r1', muted: false })
    await store.dispatch({ type: 'idle/set-muted', muted: true })
    expect(store.getState().idleSource).toEqual({ type: 'recording', recordingId: 'r1', muted: true })
    await store.dispatch({ type: 'idle/set-webcam' })
    expect(store.getState().idleSource).toEqual({ type: 'webcam' })

    await store.dispatch({ type: 'output/set-resolution', resolution: { width: 1280, height: 720, fps: 60 } })
    expect(store.getState().output.resolution).toEqual({ width: 1280, height: 720, fps: 60 })

    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await store.dispatch({ type: 'output/set-resolution', resolution: { width: 3840, height: 2160, fps: 60 } })
    // Locked while cameraOn === true
    expect(store.getState().output.resolution).toEqual({ width: 1280, height: 720, fps: 60 })

    await store.dispatch({ type: 'output/set-camera', enabled: false })
    await store.dispatch({ type: 'output/set-resolution', resolution: { ...DEFAULT_VIRTUAL_STUDIO_RESOLUTION } })
    expect(store.getState().output.resolution).toEqual(DEFAULT_VIRTUAL_STUDIO_RESOLUTION)

    await store.dispatch({ type: 'output/set-mic', enabled: true })
    await store.dispatch({ type: 'output/set-monitor', enabled: false })
    await store.dispatch({ type: 'output/set-mirror', mirrored: true })
    await store.dispatch({ type: 'output/set-av-sync', avSyncMs: MAX_AV_SYNC_OFFSET_MS + 999 })
    expect(store.getState().output.avSyncMs).toBe(MAX_AV_SYNC_OFFSET_MS)
    await store.dispatch({ type: 'output/set-av-sync', avSyncMs: MIN_AV_SYNC_OFFSET_MS - 999 })
    expect(store.getState().output.avSyncMs).toBe(MIN_AV_SYNC_OFFSET_MS)
    await store.dispatch({ type: 'output/set-content', content: 'effects' })
    await store.dispatch({ type: 'output/set-webcam-device', deviceId: 'cam-1' })
    await store.dispatch({ type: 'output/set-mic-device', deviceId: 'mic-1' })
    await store.dispatch({ type: 'output/set-clip-volume', volume: 2.5 })
    await store.dispatch({ type: 'output/set-mic-volume', volume: -0.5 })

    const out = store.getState().output
    expect(out.micOn).toBe(true)
    expect(out.monitor).toBe(false)
    expect(out.mirror).toBe(true)
    expect(out.content).toBe('effects')
    expect(out.webcamDeviceId).toBe('cam-1')
    expect(out.micDeviceId).toBe('mic-1')
    expect(out.clipVolume).toBe(1)
    expect(out.micVolume).toBe(0)

    await store.dispatch({ type: 'setup/set-os', os: 'win32' })
    await store.dispatch({ type: 'setup/set-step', step: 'driver', completed: true })
    await store.dispatch({ type: 'setup/set-steps', steps: { permissions: true } })
    await store.dispatch({ type: 'setup/skip', skipped: true })
    expect(store.getState().setup).toEqual({
      steps: { driver: true, permissions: true, tested: false },
      skipped: true,
      os: 'win32',
    })
    await store.dispatch({ type: 'setup/reset' })
    expect(store.getState().setup).toEqual({
      steps: { driver: false, permissions: false, tested: false },
      skipped: false,
      os: 'win32',
    })

    await store.dispatch({ type: 'ui/set-mode', mode: 'studio' })
    await store.dispatch({ type: 'ui/set-hud-expanded', expanded: true })
    expect(store.getState().ui).toEqual({ mode: 'studio', hudExpanded: true })
  })

  it('throttles tick diffs to ~1 Hz while updating StudioClockSnapshot immediately', async () => {
    const r1 = makeRec({ id: 'r1', durationMs: 30_000 })
    await store.addOrUpdateRecording(r1, true)
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })

    const diffs: StudioStateDiff[] = []
    const clocks: number[] = []
    const unsubDiff = store.subscribeDiff((d) => diffs.push(d))
    const unsubClock = store.subscribeClock((c) => clocks.push(c.positionMs))

    // Discrete play-card just ran at clockMs = 1000. Immediate ticks within 1000ms emit clock only, not diff.
    clockMs = 1200
    await store.dispatch({ type: 'playback/tick', positionMs: 200 })
    clockMs = 1500
    await store.dispatch({ type: 'playback/tick', positionMs: 500 })
    expect(clocks).toEqual([200, 500])
    expect(diffs).toHaveLength(0)

    // Crossing 1s threshold emits diff
    clockMs = 2050
    await store.dispatch({ type: 'playback/tick', positionMs: 1050 })
    expect(diffs).toHaveLength(1)
    expect(diffs[0].patch.playback?.positionMs).toBe(1050)

    // setClockPosition from pipeline follows same immediate-clock / 1Hz-diff rules
    clockMs = 2200
    store.setClockPosition('r1', 1200, 'playing')
    expect(store.getClockSnapshot().positionMs).toBe(1200)
    expect(diffs).toHaveLength(1)

    clockMs = 3100
    store.setClockPosition('r1', 2100, 'playing')
    expect(diffs).toHaveLength(2)

    // Status change emits diff immediately even within 1s window
    clockMs = 3150
    store.setClockPosition('r1', 2150, 'paused')
    expect(diffs).toHaveLength(3)
    expect(diffs[2].patch.playback?.status).toBe('paused')

    unsubDiff()
    unsubClock()
  })

  it('persists atomically, restores without auto-going live, and handles corrupt/missing files', async () => {
    // ENOENT yields clean defaults
    const emptyLoaded = await store.loadFromDisk()
    expect(emptyLoaded.recordings).toEqual([])
    expect(emptyLoaded.output.cameraOn).toBe(false)

    // Corrupt JSON falls back cleanly
    await fsp.writeFile(sessionFilePath, '{not valid json', 'utf8')
    const corruptLoaded = await store.loadFromDisk()
    expect(corruptLoaded.recordings).toEqual([])

    // Populate live state and save
    const r1 = makeRec({
      id: 'r1',
      effectsCachePath: '/tmp/cache/r1.mp4',
      effectsCacheStatus: 'rendering',
      effectsFallbackNotice: true,
    })
    await store.addOrUpdateRecording(r1, true)
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })
    await store.dispatch({ type: 'playback/seek', positionMs: 8_000 })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await store.dispatch({ type: 'output/set-mic', enabled: true })
    await store.saveToDisk()

    // Reload in a fresh store: must never auto-go live and must reset 'rendering' -> 'idle'
    const store2 = new StudioStore({ sessionFilePath })
    try {
      const restored = await store2.loadFromDisk()
      expect(restored.output.cameraOn).toBe(false)
      expect(restored.output.micOn).toBe(false)
      expect(restored.playback.status).toBe('paused')
      expect(restored.playback.positionMs).toBe(8_000)
      expect(restored.recordings[0].effectsCacheStatus).toBe('idle')
    } finally {
      store2.dispose()
    }

    // session/hydrate enforces the same non-auto-live & dangling-ref sanitization
    const dirtyState: StudioState = createDefaultStudioState('linux')
    dirtyState.recordings = [r1]
    dirtyState.playlist = [
      { recordingId: 'r1', loop: false },
      { recordingId: 'dangling', loop: true },
    ]
    dirtyState.idleSource = { type: 'recording', recordingId: 'dangling', muted: false }
    dirtyState.playback = { currentId: 'r1', positionMs: 4_000, status: 'playing', playedIds: ['dangling'] }
    dirtyState.output.cameraOn = true
    dirtyState.output.micOn = true

    const hydrated = await store.dispatch({ type: 'session/hydrate', state: dirtyState })
    expect(hydrated.output.cameraOn).toBe(false)
    expect(hydrated.output.micOn).toBe(false)
    expect(hydrated.playback.status).toBe('paused')
    expect(hydrated.playlist).toEqual([{ recordingId: 'r1', loop: false }])
    expect(hydrated.idleSource).toEqual({ type: 'webcam' })
    expect(hydrated.playback.playedIds).toEqual([])
  })

  it('serializes concurrent dispatches so last action wins and supports debounced bursts', async () => {
    await Promise.all([
      store.dispatch({ type: 'output/set-av-sync', avSyncMs: 100 }),
      store.dispatch({ type: 'output/set-av-sync', avSyncMs: 250 }),
      store.dispatch({ type: 'output/set-av-sync', avSyncMs: 500 }),
    ])
    expect(store.getState().output.avSyncMs).toBe(500)

    const debouncedStore = new StudioStore({
      sessionFilePath: path.join(tempDir, 'debounced.json'),
      actionDebounceMs: 25,
    })
    try {
      const r1 = makeRec({ id: 'r1' })
      await debouncedStore.addOrUpdateRecording(r1, true)
      // Two rapid clicks within debounce window coalesce to single toggle -> playing
      const [s1, s2] = await Promise.all([
        debouncedStore.dispatch({ type: 'playback/play-card', recordingId: 'r1' }),
        debouncedStore.dispatch({ type: 'playback/play-card', recordingId: 'r1' }),
      ])
      expect(s1.playback.status).toBe('playing')
      expect(s2.playback.status).toBe('playing')
    } finally {
      debouncedStore.dispose()
    }
  })

  it('collects protected paths, reverifies media presence & setup, and builds sanitized project snapshots', async () => {
    const existingVideo = path.join(tempDir, 'existing.mp4')
    const goneVideo = path.join(tempDir, 'gone.mp4')
    await fsp.writeFile(existingVideo, 'video-bytes')

    const r1 = makeRec({
      id: 'r1',
      filePath: existingVideo,
      thumbnailPath: path.join(tempDir, 'r1.jpg'),
      proxyPath: path.join(tempDir, 'r1-proxy.mp4'),
      projectMetaPath: path.join(tempDir, 'r1.json'),
      effectsCachePath: path.join(tempDir, 'r1-fx.mp4'),
      effectsCacheStatus: 'ready',
      effectsFallbackNotice: true,
    })
    const r2 = makeRec({ id: 'r2', filePath: goneVideo })

    await store.addOrUpdateRecording(r1, true)
    await store.addOrUpdateRecording(r2, true)
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r2' })
    await store.dispatch({ type: 'output/set-camera', enabled: true })

    expect(collectProtectedPathsFromStudioState(store.getState())).toHaveLength(7)
    const protectedSet = await store.getProtectedFilePathsSafe()
    expect(protectedSet.has(path.resolve(existingVideo))).toBe(true)
    expect(protectedSet.has(path.resolve(r1.effectsCachePath!))).toBe(true)

    // reverifyMediaPresence marks goneVideo missing=true and advances away from r2
    const checked = await store.reverifyMediaPresence()
    expect(Boolean(checked.recordings.find((r) => r.id === 'r1')?.missing)).toBe(false)
    expect(checked.recordings.find((r) => r.id === 'r2')?.missing).toBe(true)
    expect(checked.playback.status).toBe('idle')

    // Recreating goneVideo causes reverifyMediaPresence to clear missing -> false
    await fsp.writeFile(goneVideo, 'restored-bytes')
    const rechecked = await store.reverifyMediaPresence()
    expect(rechecked.recordings.find((r) => r.id === 'r2')?.missing).toBe(false)

    // getProjectSnapshot strips effects cache & forces non-live
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })
    const snapshot = store.getProjectSnapshot()
    expect(snapshot.output.cameraOn).toBe(false)
    expect(snapshot.output.micOn).toBe(false)
    expect(snapshot.playback.status).toBe('paused')
    expect(snapshot.recordings[0].effectsCachePath).toBeUndefined()
    expect(snapshot.recordings[0].effectsCacheStatus).toBe('idle')
    expect(snapshot.recordings[0].effectsFallbackNotice).toBe(false)

    // reverifySetup calls detectSetupSteps and persists
    const setupUpdated = await store.reverifySetup()
    expect(mockDetectSetupSteps).toHaveBeenCalledTimes(1)
    expect(setupUpdated.setup.steps).toEqual({ driver: true, permissions: true, tested: false })
  })

  it('serializes reverifyMediaPresence and loadFromDisk with dispatchQueue and preserves concurrent mutations', async () => {
    const existingVideo = path.join(tempDir, 'existing-conc.mp4')
    const goneVideo = path.join(tempDir, 'gone-conc.mp4')
    const addedVideo = path.join(tempDir, 'added-conc.mp4')
    const relocatedVideo = path.join(tempDir, 'relocated-conc.mp4')
    await fsp.writeFile(existingVideo, 'ok')
    await fsp.writeFile(addedVideo, 'ok')
    await fsp.writeFile(relocatedVideo, 'ok')

    const r1 = makeRec({ id: 'r1', filePath: existingVideo })
    const r2 = makeRec({ id: 'r2', filePath: goneVideo })
    const r3 = makeRec({ id: 'r3', filePath: addedVideo })

    await store.addOrUpdateRecording(r1, true)
    await store.addOrUpdateRecording(r2, true)
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r2' })

    // Run reverifyMediaPresence concurrently with adding r3 and toggling cameraOn
    const [reverified] = await Promise.all([
      store.reverifyMediaPresence(),
      store.addOrUpdateRecording(r3, true),
      store.dispatch({ type: 'output/set-camera', enabled: true }),
    ])

    const afterConcurrent = store.getState()
    expect(afterConcurrent.recordings.map((r) => r.id)).toEqual(['r1', 'r2', 'r3'])
    expect(afterConcurrent.recordings.find((r) => r.id === 'r2')?.missing).toBe(true)
    expect(afterConcurrent.recordings.find((r) => r.id === 'r3')?.missing).toBeUndefined()
    expect(afterConcurrent.output.cameraOn).toBe(true)
    // r2 was active and became missing, so playback cleanly advanced to newly added playable r3
    expect(afterConcurrent.playback.currentId).toBe('r3')
    expect(afterConcurrent.playback.status).toBe('playing')
    expect(reverified.recordings.some((r) => r.id === 'r3')).toBe(true)

    // Relocating a missing recording concurrently during reverifyMediaPresence keeps relocated missing=false
    const r4 = makeRec({ id: 'r4', filePath: goneVideo })
    await store.addOrUpdateRecording(r4, false)
    await Promise.all([
      store.reverifyMediaPresence(),
      store.dispatch({ type: 'recording/relocate', id: 'r4', filePath: relocatedVideo }),
    ])
    expect(store.getState().recordings.find((r) => r.id === 'r4')?.filePath).toBe(relocatedVideo)
    expect(store.getState().recordings.find((r) => r.id === 'r4')?.missing).toBe(false)

    // Save current session, then verify concurrent loadFromDisk + recording/add does not drop new recording
    await store.saveToDisk()
    const store2 = new StudioStore({ sessionFilePath })
    try {
      const rDiskExtra = makeRec({ id: 'r-during-load', filePath: existingVideo })
      await Promise.all([store2.loadFromDisk(), store2.addOrUpdateRecording(rDiskExtra, true)])
      const ids = store2.getState().recordings.map((r) => r.id)
      expect(ids).toContain('r1')
      expect(ids).toContain('r-during-load')
    } finally {
      store2.dispose()
    }
  })

  it('reverifySetup awaits ensureLoaded and merges concurrent setup/set-step without clobbering', async () => {
    // Persist tested: true & permissions: true on disk, then call reverifySetup on fresh unloaded store
    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.saveToDisk()

    let resolveProbe!: (steps: { driver: boolean; permissions: boolean; tested: boolean }) => void
    mockDetectSetupSteps.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve
        }),
    )

    const freshStore = new StudioStore({ sessionFilePath })
    try {
      const reverifyPromise = freshStore.reverifySetup()
      // Wait for ensureLoaded -> detectSetupSteps to be invoked with disk-loaded existingSteps
      await vi.waitFor(() => {
        expect(mockDetectSetupSteps).toHaveBeenCalledTimes(1)
      })
      expect(mockDetectSetupSteps).toHaveBeenLastCalledWith(
        expect.objectContaining({
          existingSteps: { driver: true, permissions: true, tested: true },
        }),
      )

      // Concurrently update permissions=false while detectSetupSteps is in flight
      const stepPromise = freshStore.dispatch({ type: 'setup/set-step', step: 'permissions', completed: false })
      resolveProbe({ driver: true, permissions: true, tested: true })

      await Promise.all([reverifyPromise, stepPromise])
      expect(freshStore.getState().setup.steps).toEqual({
        driver: true,
        permissions: false,
        tested: true,
      })
    } finally {
      freshStore.dispose()
    }

    // Also verify concurrent setup/set-step(tested=true) is not clobbered when detectSetupSteps resolves tested=false
    let resolveProbe2!: (steps: { driver: boolean; permissions: boolean; tested: boolean }) => void
    mockDetectSetupSteps.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe2 = resolve
        }),
    )
    const store3 = new StudioStore({ sessionFilePath: path.join(tempDir, 'setup-conc.json') })
    try {
      const reverifyP = store3.reverifySetup()
      await vi.waitFor(() => {
        expect(resolveProbe2).toBeTypeOf('function')
      })
      const pPerm = store3.dispatch({ type: 'setup/set-step', step: 'permissions', completed: true })
      const pTest = store3.dispatch({ type: 'setup/set-step', step: 'tested', completed: true })
      resolveProbe2({ driver: true, permissions: false, tested: false })
      await Promise.all([reverifyP, pPerm, pTest])
      expect(store3.getState().setup.steps).toEqual({
        driver: true,
        permissions: true,
        tested: true,
      })
    } finally {
      store3.dispose()
    }
  })

  it('preserves causal ordering between debounced and non-debounced actions when actionDebounceMs > 0', async () => {
    const debouncedStore = new StudioStore({
      sessionFilePath: path.join(tempDir, 'debounced-causal.json'),
      actionDebounceMs: 30,
    })
    try {
      const r1 = makeRec({ id: 'r1' })
      await debouncedStore.addOrUpdateRecording(r1, true)

      // output/set-camera(true) followed immediately by output/set-resolution must flush camera(true) first -> resolution stays locked
      const [, resWhileLocked] = await Promise.all([
        debouncedStore.dispatch({ type: 'output/set-camera', enabled: true }),
        debouncedStore.dispatch({
          type: 'output/set-resolution',
          resolution: { width: 1280, height: 720, fps: 60 },
        }),
      ])
      expect(resWhileLocked.output.cameraOn).toBe(true)
      expect(resWhileLocked.output.resolution).toEqual(DEFAULT_VIRTUAL_STUDIO_RESOLUTION)

      // output/set-camera(false) followed immediately by output/set-resolution must flush camera(false) first -> resolution updates
      const [, resWhileUnlocked] = await Promise.all([
        debouncedStore.dispatch({ type: 'output/set-camera', enabled: false }),
        debouncedStore.dispatch({
          type: 'output/set-resolution',
          resolution: { width: 3840, height: 2160, fps: 60 },
        }),
      ])
      expect(resWhileUnlocked.output.cameraOn).toBe(false)
      expect(resWhileUnlocked.output.resolution).toEqual({ width: 3840, height: 2160, fps: 60 })

      // playback/play-card followed immediately by playback/pause must never leapfrog
      const [, pausedState] = await Promise.all([
        debouncedStore.dispatch({ type: 'playback/play-card', recordingId: 'r1' }),
        debouncedStore.dispatch({ type: 'playback/pause' }),
      ])
      expect(pausedState.playback.currentId).toBe('r1')
      expect(pausedState.playback.status).toBe('paused')
    } finally {
      debouncedStore.dispose()
    }
  })

  it('sanitizes whitespace-only name in recording/update and guards no-op playlist/add', async () => {
    const r1 = makeRec({ id: 'r1', name: 'Original Name' })
    await store.addOrUpdateRecording(r1, true)

    await store.updateRecordingIngest('r1', { name: '   \t\n  ', durationMs: 42_000 })
    expect(store.getState().recordings[0].name).toBe('Original Name')
    expect(store.getState().recordings[0].durationMs).toBe(42_000)

    await store.updateRecordingIngest('r1', { name: '  Trimmed Update  ' })
    expect(store.getState().recordings[0].name).toBe('Trimmed Update')

    // playlist/add for already-present item without index/playNow is a strict identity no-op
    const currentState = store.getState()
    expect(reduceStudioState(currentState, { type: 'playlist/add', recordingId: 'r1' })).toBe(currentState)
    expect(reduceStudioState(currentState, { type: 'playlist/add', recordingId: 'r1', index: 0 })).toBe(currentState)

    const diffs: StudioStateDiff[] = []
    const unsub = store.subscribeDiff((d) => diffs.push(d))
    await store.dispatch({ type: 'playlist/add', recordingId: 'r1' })
    unsub()
    expect(diffs).toHaveLength(0)
  })

  it('flushes pending debounced actions in saveToDisk() and flushPersistence()', async () => {
    const debouncedPath = path.join(tempDir, 'debounced-flush.json')
    const debouncedStore = new StudioStore({
      sessionFilePath: debouncedPath,
      actionDebounceMs: 40,
      persistDebounceMs: 25,
    })
    try {
      const pCam = debouncedStore.dispatch({ type: 'output/set-camera', enabled: true })
      const pSync = debouncedStore.dispatch({ type: 'output/set-av-sync', avSyncMs: 222 })
      await debouncedStore.flushPersistence()
      await Promise.all([pCam, pSync])

      const reader1 = new StudioStore({ sessionFilePath: debouncedPath })
      try {
        const loaded1 = await reader1.loadFromDisk()
        expect(loaded1.output.cameraOn).toBe(false)
        expect(loaded1.output.avSyncMs).toBe(222)
      } finally {
        reader1.dispose()
      }

      const pSync2 = debouncedStore.dispatch({ type: 'output/set-av-sync', avSyncMs: -150 })
      await debouncedStore.saveToDisk()
      await pSync2

      const reader2 = new StudioStore({ sessionFilePath: debouncedPath })
      try {
        const loaded2 = await reader2.loadFromDisk()
        expect(loaded2.output.avSyncMs).toBe(-150)
      } finally {
        reader2.dispose()
      }
    } finally {
      debouncedStore.dispose()
    }
  })

  it('guards no-op equality in setup/set-steps, reverifySetup(), recording/update, and non-finite playlist/add index', async () => {
    const r1 = makeRec({ id: 'r1', name: 'Clip r1' })
    const r2 = makeRec({ id: 'r2', name: 'Clip r2' })
    await store.addOrUpdateRecording(r1, true)
    await store.addOrUpdateRecording(r2, true)
    await store.saveToDisk()
    await store.loadFromDisk()

    // setup/set-steps no-op preserves exact state identity & emits 0 diffs in reverifySetup()
    const baseState = store.getState()
    expect(
      reduceStudioState(baseState, {
        type: 'setup/set-steps',
        steps: { ...baseState.setup.steps },
      }),
    ).toBe(baseState)

    mockDetectSetupSteps.mockResolvedValueOnce({ ...baseState.setup.steps })
    const setupDiffs: StudioStateDiff[] = []
    const unsubSetup = store.subscribeDiff((d) => setupDiffs.push(d))
    await store.reverifySetup()
    unsubSetup()
    expect(setupDiffs).toHaveLength(0)

    // recording/update whitespace-only name / identical fields preserves state identity & emits 0 diffs
    expect(
      reduceStudioState(baseState, {
        type: 'recording/update',
        id: 'r1',
        patch: { name: '   \t  ' },
      }),
    ).toBe(baseState)

    const updateDiffs: StudioStateDiff[] = []
    const unsubUpdate = store.subscribeDiff((d) => updateDiffs.push(d))
    await store.dispatch({ type: 'recording/update', id: 'r1', patch: { name: '   ' } })
    unsubUpdate()
    expect(updateDiffs).toHaveLength(0)
    expect(store.getState().recordings[0].name).toBe('Clip r1')

    // playlist/add ignores non-finite index (NaN, Infinity, -Infinity)
    expect(
      reduceStudioState(baseState, {
        type: 'playlist/add',
        recordingId: 'r2',
        index: Number.NaN,
      }),
    ).toBe(baseState)
    expect(
      reduceStudioState(baseState, {
        type: 'playlist/add',
        recordingId: 'r2',
        index: Number.POSITIVE_INFINITY,
      }),
    ).toBe(baseState)

    const r3 = makeRec({ id: 'r3', name: 'Clip r3' })
    await store.addOrUpdateRecording(r3, false)
    await store.dispatch({ type: 'playlist/add', recordingId: 'r3', index: Number.NaN })
    expect(store.getState().playlist.map((p) => p.recordingId)).toEqual(['r1', 'r2', 'r3'])
  })

  it('preserves, compares, and protects optional webcamVideoPath on recordings', async () => {
    const webcamPath = path.join(tempDir, 'DemoThat-recording-1000-webcam.mp4')
    const rec = makeRec({
      id: 'rec-cam',
      filePath: path.join(tempDir, 'DemoThat-recording-1000-screen.mp4'),
      projectMetaPath: path.join(tempDir, 'DemoThat-recording-1000.json'),
      webcamVideoPath: webcamPath,
    })

    await store.addOrUpdateRecording(rec, false)
    expect(collectProtectedPathsFromStudioState(store.getState())).toContain(webcamPath)
    expect(store.getProtectedFilePaths().has(path.resolve(webcamPath))).toBe(true)

    const updatedWebcamPath = path.join(tempDir, 'DemoThat-recording-1000-webcam-v2.mp4')
    await store.updateRecordingIngest('rec-cam', { webcamVideoPath: updatedWebcamPath })
    expect(store.getState().recordings[0].webcamVideoPath).toBe(updatedWebcamPath)

    await store.saveToDisk()
    const reloaded = new StudioStore({ sessionFilePath, actionDebounceMs: 0 })
    try {
      const state = await reloaded.loadFromDisk()
      expect(state.recordings[0].webcamVideoPath).toBe(updatedWebcamPath)
    } finally {
      reloaded.dispose()
    }
  })
})
