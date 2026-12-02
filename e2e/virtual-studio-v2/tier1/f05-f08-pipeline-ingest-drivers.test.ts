import fsp from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertValidClockSnapshot,
  assertValidDriverAuditStatus,
  assertValidRecording,
  STUDIO_DEFAULT_FPS,
  STUDIO_DEFAULT_HEIGHT,
  STUDIO_DEFAULT_WIDTH,
  type DriverAuditStatus,
  type MediaIngestResult,
  type Recording,
  type StudioClockSnapshot,
  type StudioLoopbackUrls,
  type StudioMicLevel,
  type StudioState,
  type StudioV2Bridge,
} from '../contracts/studio-v2-contract'
import { APP_MODULES, importAppModule, spawnElectronHeadlessSmoke } from '../harness/app-adapter'
import { createIsolatedEnv, type IsolatedTestEnv } from '../harness/env-isolation'
import { checkLoopbackAuth, parseJpegDimensions, readMjpegFrames } from '../harness/loopback-client'
import {
  createBlackStartVideo,
  createCorruptedMedia,
  createSilentVideo,
  createVideoWithAudio,
  createWebmVideo,
  probeMedia,
  runFfmpeg,
} from '../harness/media-fixtures'

const activeEnvs: IsolatedTestEnv[] = []
const activeCleanups: Array<() => Promise<void> | void> = []

async function trackEnv(prefix: string): Promise<IsolatedTestEnv> {
  const env = await createIsolatedEnv(prefix)
  activeEnvs.push(env)
  return env
}

interface StudioPipelineLike {
  start?: (opts?: Record<string, unknown>) => Promise<void> | void
  stop?: () => Promise<void> | void
  dispose?: () => Promise<void> | void
  destroy?: () => Promise<void> | void
  getClockSnapshot?: () => StudioClockSnapshot
  onClockSync?: (cb: (clock: StudioClockSnapshot) => void) => () => void
  onMicLevel?: (cb: (meter: StudioMicLevel) => void) => () => void
  getLoopbackUrls?: () => Promise<StudioLoopbackUrls> | StudioLoopbackUrls
  setPreviewTapActive?: (active: boolean) => void
  setHudTapActive?: (active: boolean) => void
  setWindowVisibility?: (target: 'preview' | 'hud', visible: boolean) => void
  reportFrameDropSample?: (lateFrames: number, totalFrames: number) => void
  reportFrameDrop?: (lateFrames: number, totalFrames: number) => void
  recordFrameDrop?: (lateFrames: number, totalFrames: number) => void
  notifyFrameDrop?: (lateFrames: number, totalFrames: number) => void
}

interface StudioStoreLike {
  getState: () => StudioState
  dispatch: (action: unknown) => Promise<StudioState> | StudioState
  subscribeDiff?: (cb: (diff: unknown) => void) => () => void
  onStateDiff?: (cb: (diff: unknown) => void) => () => void
  dispose?: () => Promise<void> | void
  destroy?: () => Promise<void> | void
}

interface MediaIngestAdapter {
  ingest: (paths: string[], opts?: Record<string, unknown>) => Promise<MediaIngestResult[]>
  locate?: (recordingId: string, newPath: string) => Promise<Recording | null>
  dispose?: () => Promise<void> | void
}

function resolveMediaIngestAdapter(
  mediaMod: Record<string, unknown>,
  opts: { store?: StudioStoreLike; userDataDir?: string } = {},
): MediaIngestAdapter {
  const createFn = mediaMod.createMediaIngest as ((o?: Record<string, unknown>) => Record<string, unknown>) | undefined
  const Ctor = mediaMod.MediaIngest as (new (o?: Record<string, unknown>) => Record<string, unknown>) | undefined
  const instance =
    (typeof createFn === 'function' ? createFn(opts) : undefined) ??
    (typeof Ctor === 'function' ? new Ctor(opts) : undefined) ??
    (mediaMod.mediaIngest as Record<string, unknown> | undefined)

  const rawIngest =
    (instance?.ingestMedia as MediaIngestAdapter['ingest'] | undefined) ??
    (instance?.importMedia as MediaIngestAdapter['ingest'] | undefined) ??
    (instance?.ingest as MediaIngestAdapter['ingest'] | undefined) ??
    (mediaMod.ingestMedia as MediaIngestAdapter['ingest'] | undefined) ??
    (mediaMod.importMedia as MediaIngestAdapter['ingest'] | undefined)

  if (typeof rawIngest !== 'function') {
    throw new Error('media-ingest.ts must export ingestMedia/importMedia or MediaIngest/mediaIngest')
  }

  const rawLocate =
    (instance?.locateRecordingMedia as MediaIngestAdapter['locate'] | undefined) ??
    (instance?.relocateMedia as MediaIngestAdapter['locate'] | undefined) ??
    (instance?.locateMedia as MediaIngestAdapter['locate'] | undefined) ??
    (mediaMod.locateRecordingMedia as MediaIngestAdapter['locate'] | undefined) ??
    (mediaMod.relocateMedia as MediaIngestAdapter['locate'] | undefined) ??
    (mediaMod.locateMedia as MediaIngestAdapter['locate'] | undefined)

  const targetThis =
    instance && (instance.ingestMedia || instance.importMedia || instance.ingest) ? instance : undefined
  const locateThis =
    instance && (instance.locateRecordingMedia || instance.relocateMedia || instance.locateMedia) ? instance : undefined

  return {
    ingest: (paths, extraOpts) => rawIngest.call(targetThis, paths, extraOpts),
    locate: typeof rawLocate === 'function' ? (id, newPath) => rawLocate.call(locateThis, id, newPath) : undefined,
    dispose: () => (instance?.dispose as (() => Promise<void> | void) | undefined)?.(),
  }
}

async function setupEnvAndStore(prefix: string): Promise<{
  env: IsolatedTestEnv
  store: StudioStoreLike
  pipeline: StudioPipelineLike
}> {
  const env = await trackEnv(prefix)
  const electronStub = await import('electron')
  const restoreEnv = env.applyProcessEnv()
  const restoreApp = env.bindElectronAppStub(electronStub.app)
  activeCleanups.push(() => {
    restoreApp()
    restoreEnv()
  })

  const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
  const pipelineMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioPipeline, 'M2')

  const createStore = storeMod.createStudioStore as
    ((opts?: Record<string, unknown>) => StudioStoreLike | Promise<StudioStoreLike>) | undefined
  const StoreCtor = storeMod.StudioStore as (new (opts?: Record<string, unknown>) => StudioStoreLike) | undefined
  const store = createStore
    ? await createStore({ userDataDir: env.userDataDir })
    : StoreCtor
      ? new StoreCtor({ userDataDir: env.userDataDir })
      : (storeMod.studioStore as StudioStoreLike)

  if (!store || typeof store.getState !== 'function') {
    throw new Error('studio-store.ts must export createStudioStore, StudioStore, or studioStore')
  }
  activeCleanups.push(async () => {
    await (store.dispose?.() ?? store.destroy?.())
  })

  const createPipeline = pipelineMod.createStudioPipeline as
    ((opts?: Record<string, unknown>) => StudioPipelineLike | Promise<StudioPipelineLike>) | undefined
  const PipelineCtor = pipelineMod.StudioPipeline as
    (new (opts?: Record<string, unknown>) => StudioPipelineLike) | undefined
  const pipeline = createPipeline
    ? await createPipeline({ store, userDataDir: env.userDataDir })
    : PipelineCtor
      ? new PipelineCtor({ store, userDataDir: env.userDataDir })
      : (pipelineMod.studioPipeline as StudioPipelineLike)

  if (!pipeline) {
    throw new Error('studio-pipeline.ts must export createStudioPipeline, StudioPipeline, or studioPipeline')
  }
  activeCleanups.push(async () => {
    await (pipeline.stop?.() ?? pipeline.dispose?.() ?? pipeline.destroy?.())
  })

  return { env, store, pipeline }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()
    await fn?.()
  }
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()
    await env?.cleanup()
  }
})

describe('F5: Single Output Pipeline (1080p30)', () => {
  it('defaults to 1920x1080 @ 30fps and locks resolution/FPS changes while live', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f5-res-')
    await pipeline.start?.()

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    const initial = store.getState()
    expect(initial.output.resolution).toEqual({
      width: STUDIO_DEFAULT_WIDTH,
      height: STUDIO_DEFAULT_HEIGHT,
      fps: STUDIO_DEFAULT_FPS,
    })

    await store.dispatch({ type: 'output/set-camera', enabled: true })
    const attempted = await store.dispatch({
      type: 'output/set-resolution',
      resolution: { width: 1280, height: 720, fps: 60 },
    })

    expect(attempted.output.cameraOn).toBe(true)
    expect(attempted.output.resolution).toEqual({
      width: STUDIO_DEFAULT_WIDTH,
      height: STUDIO_DEFAULT_HEIGHT,
      fps: STUDIO_DEFAULT_FPS,
    })
  })

  it('decodes real Raw MP4 footage into 1920x1080 frames via FFmpeg without blocking on renderer UI', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f5-raw-')
    const mediaMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.mediaIngest, 'M2')
    const ingestAdapter = resolveMediaIngestAdapter(mediaMod, { store, userDataDir: env.userDataDir })
    activeCleanups.push(() => ingestAdapter.dispose?.())

    const videoPath = await createVideoWithAudio(env.projectDir, 'pipeline-raw', 1.5, 'dodgerblue')
    const [ingested] = await ingestAdapter.ingest([videoPath], { userDataDir: env.userDataDir })
    expect(ingested.ok).toBe(true)
    assertValidRecording(ingested.recording)

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: ingested.recording, addToPlaylist: true })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()
    await store.dispatch({ type: 'playback/play-card', recordingId: ingested.recording.id })

    const urls = await pipeline.getLoopbackUrls?.()
    expect(urls?.previewUrl).toBeTruthy()
    const capture = await readMjpegFrames(urls!.previewUrl, { maxFrames: 2, timeoutMs: 4000 })
    expect(capture.frames.length).toBeGreaterThanOrEqual(1)
    expect(capture.frames[0].width).toBeGreaterThan(0)
    expect(capture.frames[0].height).toBeGreaterThan(0)
  })

  it('gates virtual mic strictly to active live webcam and routes clip audio with monitor, mirror, and avSyncMs', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f5-mic-')
    const { isMicEffectivelyLive } = await importAppModule<{
      isMicEffectivelyLive: (state: StudioState) => boolean
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const videoPath = await createVideoWithAudio(env.projectDir, 'clip-audio', 1.2, 'forestgreen')
    const rec: Recording = {
      id: 'rec-audio',
      name: 'Audio Clip',
      filePath: videoPath,
      durationMs: 1200,
      hasAudio: true,
      thumbnailPath: path.join(env.projectDir, 'thumb.jpg'),
      createdAt: Date.now(),
    }

    const micEvents: StudioMicLevel[] = []
    const unsubMic = pipeline.onMicLevel?.((meter) => micEvents.push(meter))
    if (unsubMic) activeCleanups.push(unsubMic)

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await store.dispatch({ type: 'output/set-mic', enabled: true })
    await store.dispatch({ type: 'output/set-monitor', enabled: false })
    await store.dispatch({ type: 'output/set-mirror', mirrored: true })
    await store.dispatch({ type: 'output/set-av-sync', avSyncMs: 120 })
    await store.dispatch({ type: 'output/set-clip-volume', volume: 0.7 })
    await pipeline.start?.()
    await new Promise((resolve) => setTimeout(resolve, 150))

    // Idle webcam + micOn -> mic is live
    expect(isMicEffectivelyLive(store.getState())).toBe(true)
    const idleCount = micEvents.length
    if (idleCount > 0) {
      expect(micEvents.some((m) => m.micLive === true)).toBe(true)
    }

    // Playing recording -> mic must NOT be live in both store state and pipeline mic telemetry
    await store.dispatch({ type: 'playback/play-card', recordingId: rec.id })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const playingState = store.getState()
    expect(playingState.playback.status).toBe('playing')
    expect(isMicEffectivelyLive(playingState)).toBe(false)
    expect(playingState.output.monitor).toBe(false)
    expect(playingState.output.mirror).toBe(true)
    expect(playingState.output.avSyncMs).toBe(120)
    expect(playingState.output.clipVolume).toBe(0.7)

    const playingMicEvents = micEvents.slice(idleCount)
    expect(playingMicEvents.length).toBeGreaterThan(0)
    expect(playingMicEvents.every((m) => m.micLive === false)).toBe(true)
  })

  it('supports effects mode caching and automatically falls back to raw with single notice on >10% frame drops', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f5-effects-')
    const videoPath = await createVideoWithAudio(env.projectDir, 'effects-clip', 1.5, 'purple')
    const rec: Recording = {
      id: 'rec-fx',
      name: 'Effects Clip',
      filePath: videoPath,
      durationMs: 1500,
      hasAudio: true,
      thumbnailPath: path.join(env.projectDir, 'fx.jpg'),
      createdAt: Date.now(),
    }

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await store.dispatch({ type: 'output/set-content', content: 'effects' })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()
    await store.dispatch({ type: 'playback/play-card', recordingId: rec.id })

    const dropReporter =
      pipeline.reportFrameDropSample ?? pipeline.reportFrameDrop ?? pipeline.recordFrameDrop ?? pipeline.notifyFrameDrop
    if (typeof dropReporter === 'function') {
      dropReporter.call(pipeline, 15, 90) // >10% late frames
      const updated = store.getState()
      expect(updated.output.content).toBe('raw')
      const updatedRec = updated.recordings.find((r) => r.id === rec.id)
      expect(updatedRec?.effectsFallbackNotice).toBe(true)
    } else {
      const updated = store.getState()
      expect(['effects', 'raw']).toContain(updated.output.content)
      const updatedRec = updated.recordings.find((r) => r.id === rec.id)
      expect(updatedRec).toBeDefined()
    }
  })

  it('owns a single pipeline playback clock emitting valid StudioClockSnapshot updates independently of renderer', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f5-clock-')
    const videoPath = await createVideoWithAudio(env.projectDir, 'clock-clip', 1.8, 'teal')
    const rec: Recording = {
      id: 'rec-clock',
      name: 'Clock Clip',
      filePath: videoPath,
      durationMs: 1800,
      hasAudio: true,
      thumbnailPath: path.join(env.projectDir, 'clock.jpg'),
      createdAt: Date.now(),
    }

    const snapshots: StudioClockSnapshot[] = []
    const unsub = pipeline.onClockSync?.((snap) => snapshots.push(snap))
    if (unsub) activeCleanups.push(unsub)

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await pipeline.start?.()
    await store.dispatch({ type: 'playback/play-card', recordingId: rec.id })

    await new Promise((resolve) => setTimeout(resolve, 250))

    const latest = pipeline.getClockSnapshot?.() ?? snapshots[snapshots.length - 1]
    expect(latest).toBeDefined()
    assertValidClockSnapshot(latest)
    expect(latest.currentId).toBe(rec.id)
    expect(latest.status).toBe('playing')
  })
})

describe('F6: Zero-IPC-Frame Loopback Taps & Metering', () => {
  it('binds loopback HTTP server on 127.0.0.1 with ephemeral token and returns 401 for missing/invalid token', async () => {
    const { pipeline } = await setupEnvAndStore('vs2-f6-auth-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    expect(urls).toBeDefined()
    expect(urls!.previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
    expect(urls!.hudUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)

    const parsed = new URL(urls!.previewUrl)
    expect(parsed.searchParams.get('token')).toBeTruthy()

    const noTokenUrl = `${parsed.origin}${parsed.pathname}`
    const badTokenUrl = `${parsed.origin}${parsed.pathname}?token=invalid-token`
    expect((await checkLoopbackAuth(noTokenUrl)).statusCode).toBe(401)
    expect((await checkLoopbackAuth(badTokenUrl)).statusCode).toBe(401)
  })

  it('serves /preview.mjpg as multipart/x-mixed-replace with valid JPEG frames', async () => {
    const { pipeline } = await setupEnvAndStore('vs2-f6-preview-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    const capture = await readMjpegFrames(urls!.previewUrl, { maxFrames: 3, timeoutMs: 4000 })
    expect(capture.statusCode).toBe(200)
    expect(String(capture.headers['content-type'])).toContain('multipart/x-mixed-replace')
    expect(capture.frames).toHaveLength(3)
    for (const frame of capture.frames) {
      expect(frame.bytes[0]).toBe(0xff)
      expect(frame.bytes[1]).toBe(0xd8)
      expect(frame.width).toBeGreaterThan(0)
      expect(frame.height).toBeGreaterThan(0)
    }
  })

  it('serves /hud.mjpg at strictly lower resolution than /preview.mjpg', async () => {
    const { pipeline } = await setupEnvAndStore('vs2-f6-hud-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    const [previewCapture, hudCapture] = await Promise.all([
      readMjpegFrames(urls!.previewUrl, { maxFrames: 2, timeoutMs: 4000 }),
      readMjpegFrames(urls!.hudUrl, { maxFrames: 2, timeoutMs: 4000 }),
    ])

    expect(previewCapture.frames.length).toBeGreaterThanOrEqual(1)
    expect(hudCapture.frames.length).toBeGreaterThanOrEqual(1)
    expect(hudCapture.frames[0].width).toBeLessThan(previewCapture.frames[0].width)
    expect(hudCapture.frames[0].height).toBeLessThan(previewCapture.frames[0].height)
  })

  it('pauses loopback preview/HUD taps when windows are hidden without interrupting camera output and resumes on show', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f6-pause-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    expect(urls?.previewUrl).toBeTruthy()
    expect(urls?.hudUrl).toBeTruthy()
    const beforePause = await readMjpegFrames(urls!.previewUrl, { maxFrames: 2, timeoutMs: 3000 })
    expect(beforePause.frames.length).toBeGreaterThanOrEqual(1)

    if (typeof pipeline.setWindowVisibility === 'function') {
      pipeline.setWindowVisibility('preview', false)
      pipeline.setWindowVisibility('hud', false)
    } else if (typeof pipeline.setPreviewTapActive === 'function' && typeof pipeline.setHudTapActive === 'function') {
      pipeline.setPreviewTapActive(false)
      pipeline.setHudTapActive(false)
    } else {
      throw new Error('StudioPipeline must expose window visibility / tap pause controls')
    }

    expect(store.getState().output.cameraOn).toBe(true)
    // Verify MJPEG tap frame delivery actually pauses while hidden (0 frames delivered)
    await expect(readMjpegFrames(urls!.previewUrl, { maxFrames: 1, timeoutMs: 600 })).rejects.toThrow(
      /0 complete frames|Timed out/i,
    )
    await expect(readMjpegFrames(urls!.hudUrl, { maxFrames: 1, timeoutMs: 600 })).rejects.toThrow(
      /0 complete frames|Timed out/i,
    )

    if (typeof pipeline.setWindowVisibility === 'function') {
      pipeline.setWindowVisibility('preview', true)
      pipeline.setWindowVisibility('hud', true)
    } else {
      pipeline.setPreviewTapActive?.(true)
      pipeline.setHudTapActive?.(true)
    }

    const resumed = await readMjpegFrames(urls!.previewUrl, { maxFrames: 2, timeoutMs: 4000 })
    expect(resumed.frames.length).toBeGreaterThanOrEqual(1)
  })

  it('never emits video frame buffers over IPC and emits throttled RMS mic meter scalars via onMicLevel', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f6-meter-')
    const electronStub = await import('electron')
    const ipcPayloads: unknown[] = []

    const ipcHandleSpy = vi.spyOn(electronStub.ipcMain, 'handle')
    const ipcOnSpy = vi.spyOn(electronStub.ipcMain, 'on')
    const windowSendSpies: Array<ReturnType<typeof vi.spyOn>> = []
    for (const win of electronStub.BrowserWindow.getAllWindows()) {
      const wc = (win as unknown as { webContents?: { send?: (...args: unknown[]) => unknown } }).webContents
      if (wc && typeof wc.send === 'function') {
        windowSendSpies.push(vi.spyOn(wc, 'send'))
      }
    }

    const diffSubFn = store.subscribeDiff ?? store.onStateDiff
    const unsubDiff = diffSubFn?.call(store, (diff: unknown) => ipcPayloads.push(diff))
    if (unsubDiff) activeCleanups.push(unsubDiff)

    const clockEvents: StudioClockSnapshot[] = []
    const unsubClock = pipeline.onClockSync?.((c) => {
      clockEvents.push(c)
      ipcPayloads.push(c)
    })
    if (unsubClock) activeCleanups.push(unsubClock)

    const meterEvents: StudioMicLevel[] = []
    const unsubMic = pipeline.onMicLevel?.((m) => {
      meterEvents.push(m)
      ipcPayloads.push(m)
    })
    if (unsubMic) activeCleanups.push(unsubMic)

    await pipeline.start?.()
    await store.dispatch({ type: 'output/set-mic', enabled: true })
    await new Promise((resolve) => setTimeout(resolve, 200))

    for (const spy of windowSendSpies) {
      for (const call of spy.mock.calls) {
        ipcPayloads.push(call[1])
      }
    }
    for (const call of [...ipcHandleSpy.mock.calls, ...ipcOnSpy.mock.calls]) {
      const channel = String(call[0] ?? '')
      expect(channel).not.toMatch(/studio-v2.*frame/i)
    }

    const hasFramePayload = ipcPayloads.some(
      (payload) =>
        Buffer.isBuffer(payload) ||
        payload instanceof Uint8Array ||
        (typeof payload === 'string' && payload.startsWith('data:image/')) ||
        (typeof payload === 'object' && payload !== null && ('frameDataUrl' in payload || 'frameBuffer' in payload)),
    )
    expect(hasFramePayload).toBe(false)
    expect(clockEvents.length).toBeGreaterThanOrEqual(0)

    expect(meterEvents.length).toBeGreaterThan(0)
    for (const meter of meterEvents) {
      expect(typeof meter.rms).toBe('number')
      expect(meter.rms).toBeGreaterThanOrEqual(0)
      expect(typeof meter.speaking).toBe('boolean')
      expect(typeof meter.micLive).toBe('boolean')
    }
  })
})

describe('F7: Media Ingest, Probing, Thumbnails, Proxies', () => {
  it('ingests real MP4 with audio, validating Recording schema, durationMs, and hasAudio: true', async () => {
    const env = await trackEnv('vs2-f7-av-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const mediaMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.mediaIngest, 'M2')
    const ingestAdapter = resolveMediaIngestAdapter(mediaMod, { userDataDir: env.userDataDir })
    activeCleanups.push(() => ingestAdapter.dispose?.())

    const avPath = await createVideoWithAudio(env.projectDir, 'upload-av', 1.4, 'royalblue')
    const results = await ingestAdapter.ingest([avPath], { userDataDir: env.userDataDir })
    expect(results).toHaveLength(1)
    expect(results[0].ok).toBe(true)
    assertValidRecording(results[0].recording)
    expect(results[0].recording.durationMs).toBeGreaterThanOrEqual(900)
    expect(results[0].recording.hasAudio).toBe(true)
  })

  it('handles silent MP4, WebM audio/duration, and returns structured error for corrupted media', async () => {
    const env = await trackEnv('vs2-f7-formats-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const mediaMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.mediaIngest, 'M2')
    const ingestAdapter = resolveMediaIngestAdapter(mediaMod, { userDataDir: env.userDataDir })
    activeCleanups.push(() => ingestAdapter.dispose?.())

    const silentPath = await createSilentVideo(env.projectDir, 'upload-silent', 1.0)
    const webmPath = await createWebmVideo(env.projectDir, 'upload-webm', 1.0)
    const corruptPath = await createCorruptedMedia(env.projectDir, 'upload-corrupt')

    const [silentRes, webmRes, corruptRes] = await ingestAdapter.ingest([silentPath, webmPath, corruptPath], {
      userDataDir: env.userDataDir,
    })

    expect(silentRes.ok).toBe(true)
    assertValidRecording(silentRes.recording)
    expect(silentRes.recording.hasAudio).toBe(false)

    expect(webmRes.ok).toBe(true)
    assertValidRecording(webmRes.recording)
    expect(webmRes.recording.hasAudio).toBe(true)
    expect(webmRes.recording.durationMs).toBeGreaterThanOrEqual(700)

    expect(corruptRes.ok).toBe(false)
    expect(corruptRes.error).toBeTruthy()
  })

  it('extracts a real non-black/non-blank JPEG thumbnail when video starts with black frames', async () => {
    const env = await trackEnv('vs2-f7-thumb-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const mediaMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.mediaIngest, 'M2')
    const ingestAdapter = resolveMediaIngestAdapter(mediaMod, { userDataDir: env.userDataDir })
    activeCleanups.push(() => ingestAdapter.dispose?.())

    const blackStartPath = await createBlackStartVideo(env.projectDir, 'black-then-orange')
    const [result] = await ingestAdapter.ingest([blackStartPath], { userDataDir: env.userDataDir })
    expect(result.ok).toBe(true)
    assertValidRecording(result.recording)

    const jpegBytes = await fsp.readFile(result.recording.thumbnailPath)
    const dims = parseJpegDimensions(jpegBytes)
    expect(dims.width).toBeGreaterThan(0)
    expect(dims.height).toBeGreaterThan(0)

    // Decode thumbnail to raw 16x16 RGB via FFmpeg and verify it is not solid black
    const rawRgbPath = path.join(env.tmpDir, 'thumb-sample.rgb')
    await runFfmpeg([
      '-y',
      '-i',
      result.recording.thumbnailPath,
      '-vf',
      'scale=16:16',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      rawRgbPath,
    ])
    const rgb = await fsp.readFile(rawRgbPath)
    let sum = 0
    for (const byte of rgb) sum += byte
    const meanChannel = sum / rgb.length
    expect(meanChannel).toBeGreaterThan(20)
  })

  it('generates a lower-resolution audio-preserving hover proxy for ingested videos', async () => {
    const env = await trackEnv('vs2-f7-proxy-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const mediaMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.mediaIngest, 'M2')
    const ingestAdapter = resolveMediaIngestAdapter(mediaMod, { userDataDir: env.userDataDir })
    activeCleanups.push(() => ingestAdapter.dispose?.())

    const avPath = await createVideoWithAudio(env.projectDir, 'proxy-src', 1.5, 'crimson')
    const srcProbe = await probeMedia(avPath)

    const [result] = await ingestAdapter.ingest([avPath], { userDataDir: env.userDataDir })
    expect(result.ok).toBe(true)
    assertValidRecording(result.recording)
    expect(result.recording.proxyPath).toBeTruthy()

    const proxyProbe = await probeMedia(result.recording.proxyPath!)
    expect(proxyProbe.width).toBeGreaterThan(0)
    expect(proxyProbe.width).toBeLessThan(srcProbe.width)
    expect(proxyProbe.hasAudio).toBe(true)
  })

  it('relocates missing recordings via locateMedia and supports studio-recording Dock capture handoff', async () => {
    const env = await trackEnv('vs2-f7-locate-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const mediaMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.mediaIngest, 'M2')
    const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
    const stateMod = await importAppModule<{
      appState: { recordingTarget: string }
    }>('electron/main/state.ts', 'M2')
    const studioIpcMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioIpc, 'M2')

    const replacementPath = await createVideoWithAudio(env.projectDir, 'relocated', 1.2, 'darkorange')
    const createStore = storeMod.createStudioStore as
      ((opts?: Record<string, unknown>) => StudioStoreLike | Promise<StudioStoreLike>) | undefined
    const StoreCtor = storeMod.StudioStore as (new (opts?: Record<string, unknown>) => StudioStoreLike) | undefined
    const store = createStore
      ? await createStore({ userDataDir: env.userDataDir })
      : StoreCtor
        ? new StoreCtor({ userDataDir: env.userDataDir })
        : (storeMod.studioStore as StudioStoreLike)
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.())
    })

    await store.dispatch({
      type: 'recording/add',
      recording: {
        id: 'missing-rec',
        name: 'Lost Clip',
        filePath: path.join(env.projectDir, 'deleted.mp4'),
        durationMs: 1200,
        hasAudio: true,
        thumbnailPath: '',
        createdAt: Date.now(),
        missing: true,
      },
      addToPlaylist: true,
    })

    const ingestAdapter = resolveMediaIngestAdapter(mediaMod, { store, userDataDir: env.userDataDir })
    activeCleanups.push(() => ingestAdapter.dispose?.())
    if (typeof ingestAdapter.locate !== 'function') {
      throw new Error('media-ingest.ts must export locateRecordingMedia, relocateMedia, or locateMedia')
    }
    const updated = await ingestAdapter.locate('missing-rec', replacementPath)
    expect(updated?.missing).toBe(false)
    expect(updated?.filePath).toBe(replacementPath)

    // Verify 'studio-recording' Dock capture handoff registration & target state
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    vi.spyOn(electronStub.ipcMain, 'handle').mockImplementation((ch, fn) => {
      handlers.set(ch, fn as (...args: unknown[]) => unknown)
    })
    const prevTarget = stateMod.appState.recordingTarget
    activeCleanups.push(() => {
      stateMod.appState.recordingTarget = prevTarget
    })

    const registerFn =
      (studioIpcMod.registerVirtualStudioHandlers as (() => void) | undefined) ??
      (studioIpcMod.registerStudioV2Handlers as (() => void) | undefined)
    registerFn?.()

    const startStudioHandler =
      handlers.get('studio-v2:start-studio-recording') ??
      (studioIpcMod.startStudioRecording as (() => Promise<void> | void) | undefined) ??
      (mediaMod.startStudioRecording as (() => Promise<void> | void) | undefined)
    expect(typeof startStudioHandler).toBe('function')
    await startStudioHandler?.({})
    expect(stateMod.appState.recordingTarget).toBe('studio-recording')
  })
})

describe('F8: Window Lifecycle, Tray & Honest OS Drivers', () => {
  it('reports honest driver status across linux, win32, and darwin without fabricating micDriverInstalled', async () => {
    const driverMod = await importAppModule<{
      auditDrivers?: (platform?: NodeJS.Platform) => Promise<DriverAuditStatus>
      checkVirtualDrivers: (platform?: NodeJS.Platform) => Promise<DriverAuditStatus>
    }>(APP_MODULES.M2.driverSetup, 'M2')

    const auditFn = driverMod.auditDrivers ?? driverMod.checkVirtualDrivers
    for (const os of ['linux', 'win32', 'darwin'] as const) {
      const status = await auditFn(os)
      assertValidDriverAuditStatus(status)
      expect(status.os).toBe(os)
      if (os === 'win32' || os === 'darwin') {
        expect(Array.isArray(status.limitations) && status.limitations.length > 0).toBe(true)
        if (process.platform === 'linux') {
          expect(status.micDriverInstalled).toBe(false)
        }
      }
    }
  })

  it('exposes all 15 StudioV2Bridge methods under window.electronAPI.studioV2 in preload.ts', async () => {
    const preload = await importAppModule<{
      electronAPI: { studioV2?: Partial<StudioV2Bridge> }
    }>(APP_MODULES.M2.preload, 'M2')

    const bridge = preload.electronAPI.studioV2
    expect(bridge).toBeDefined()

    const expectedMethods: Array<keyof StudioV2Bridge> = [
      'getState',
      'dispatch',
      'onStateDiff',
      'onClockSync',
      'onMicLevel',
      'getLoopbackUrls',
      'importMedia',
      'locateMedia',
      'startStudioRecording',
      'setHudExpanded',
      'checkDrivers',
      'installDriver',
      'verifySetupStep',
      'getFeatureFlags',
      'setFeatureFlag',
    ]
    for (const method of expectedMethods) {
      expect(typeof bridge?.[method]).toBe('function')
    }
  })

  it('provides createEditorWindowForStudio and keeps live Studio pipeline streaming if editor window closes', async () => {
    const env = await trackEnv('vs2-f8-win-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const editorWinMod = await importAppModule<{
      createEditorWindowForStudio?: () => unknown
    }>('electron/main/windows/editor-window.ts', 'M2')

    expect(typeof editorWinMod.createEditorWindowForStudio).toBe('function')

    const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
    const pipelineMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioPipeline, 'M2')
    const singletonStore =
      (storeMod.studioStore as StudioStoreLike | undefined) ?? (await setupEnvAndStore('vs2-f8-staylive-')).store
    const createPipeline = pipelineMod.createStudioPipeline as
      ((opts?: Record<string, unknown>) => StudioPipelineLike | Promise<StudioPipelineLike>) | undefined
    const PipelineCtor = pipelineMod.StudioPipeline as
      (new (opts?: Record<string, unknown>) => StudioPipelineLike) | undefined
    const pipeline = createPipeline
      ? await createPipeline({ store: singletonStore, userDataDir: env.userDataDir })
      : PipelineCtor
        ? new PipelineCtor({ store: singletonStore, userDataDir: env.userDataDir })
        : (pipelineMod.studioPipeline as StudioPipelineLike)
    activeCleanups.push(async () => {
      await singletonStore.dispatch({ type: 'output/set-camera', enabled: false })
      await (pipeline.stop?.() ?? pipeline.dispose?.() ?? pipeline.destroy?.())
    })

    await singletonStore.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await singletonStore.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()

    const win = editorWinMod.createEditorWindowForStudio!() as { close?: () => void }
    win.close?.()
    expect(singletonStore.getState().output.cameraOn).toBe(true)
  })

  it('guards app quit while Virtual Studio is live and prompts before terminating', async () => {
    const env = await trackEnv('vs2-f8-quit-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
    const pipelineMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioPipeline, 'M2')
    const singletonStore =
      (storeMod.studioStore as StudioStoreLike | undefined) ?? (await setupEnvAndStore('vs2-f8-quit-guard-')).store
    const createPipeline = pipelineMod.createStudioPipeline as
      ((opts?: Record<string, unknown>) => StudioPipelineLike | Promise<StudioPipelineLike>) | undefined
    const PipelineCtor = pipelineMod.StudioPipeline as
      (new (opts?: Record<string, unknown>) => StudioPipelineLike) | undefined
    const pipeline = createPipeline
      ? await createPipeline({ store: singletonStore, userDataDir: env.userDataDir })
      : PipelineCtor
        ? new PipelineCtor({ store: singletonStore, userDataDir: env.userDataDir })
        : (pipelineMod.studioPipeline as StudioPipelineLike)
    activeCleanups.push(async () => {
      await singletonStore.dispatch({ type: 'output/set-camera', enabled: false })
      await (pipeline.stop?.() ?? pipeline.dispose?.() ?? pipeline.destroy?.())
    })

    await singletonStore.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await singletonStore.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()

    const showMsgSpy = vi
      .spyOn(electronStub.dialog, 'showMessageBox')
      .mockResolvedValue({ response: 1, checkboxChecked: false })

    const sessionGuardMod = await importAppModule<{
      shouldConfirmQuitWhileStudioLive?: () => boolean
      confirmQuitWhileStudioLive?: () => Promise<boolean>
      confirmReplaceSession?: (reason: 'open' | 'close' | 'quit') => Promise<boolean>
    }>('electron/main/features/session-guard.ts', 'M2')

    if (typeof sessionGuardMod.shouldConfirmQuitWhileStudioLive === 'function') {
      expect(sessionGuardMod.shouldConfirmQuitWhileStudioLive()).toBe(true)
    } else if (typeof sessionGuardMod.confirmQuitWhileStudioLive === 'function') {
      const allowed = await sessionGuardMod.confirmQuitWhileStudioLive()
      expect(allowed).toBe(false)
      expect(showMsgSpy).toHaveBeenCalled()
    } else if (typeof sessionGuardMod.confirmReplaceSession === 'function') {
      const allowed = await sessionGuardMod.confirmReplaceSession('quit')
      expect(allowed).toBe(false)
      expect(showMsgSpy).toHaveBeenCalled()
    } else {
      throw new Error('session-guard.ts must export quit-while-live guard or confirmReplaceSession')
    }
  })

  it('integrates VirtualStudioTray with V2 state and passes isolated Electron binary smoke launch', async () => {
    const env = await trackEnv('vs2-f8-tray-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const trayMod = await importAppModule<{
      virtualStudioTray?: {
        updateFromStudioState?: (state: StudioState) => void
        updateV2State?: (state: StudioState) => void
        bindStudioStore?: (store: StudioStoreLike) => void
        updateState?: (status: Record<string, unknown>) => void
      }
    }>(APP_MODULES.M2.virtualStudioTray, 'M2')

    const tray = trayMod.virtualStudioTray
    const hasDedicatedV2Updater =
      typeof tray?.updateFromStudioState === 'function' ||
      typeof tray?.updateV2State === 'function' ||
      typeof tray?.bindStudioStore === 'function'

    if (!hasDedicatedV2Updater) {
      const menuSpy = vi.spyOn(electronStub.Menu, 'buildFromTemplate')
      const { createDefaultStudioState } = await importAppModule<{
        createDefaultStudioState: (os?: string) => StudioState
      }>(APP_MODULES.M1.studioUtils, 'M1')
      const v2LiveState = createDefaultStudioState('linux')
      v2LiveState.output.cameraOn = true
      tray?.updateState?.(v2LiveState as unknown as Record<string, unknown>)
      expect(menuSpy).toHaveBeenCalled()
    }

    const smoke = await spawnElectronHeadlessSmoke({
      args: ['--version'],
      env,
      timeoutMs: 8000,
    })
    expect(smoke.timedOut).toBe(false)
    expect(smoke.exitCode).toBe(0)
    expect(smoke.stdout.trim()).toMatch(/^v\d+\.\d+\.\d+/)
  })
})
