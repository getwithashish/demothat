import fsp from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertValidDriverAuditStatus,
  assertValidRecording,
  STUDIO_DEFAULT_FPS,
  STUDIO_DEFAULT_HEIGHT,
  STUDIO_DEFAULT_WIDTH,
  STUDIO_MAX_AV_SYNC_MS,
  STUDIO_MIN_AV_SYNC_MS,
  type DriverAuditStatus,
  type DriverInstallResult,
  type MediaIngestResult,
  type Recording,
  type StudioMicLevel,
  type StudioOS,
  type StudioSetupSteps,
  type StudioState,
  type StudioV2Bridge,
} from '../contracts/studio-v2-contract'
import { APP_MODULES, importAppModule } from '../harness/app-adapter'
import { createIsolatedEnv, type IsolatedTestEnv } from '../harness/env-isolation'
import { checkLoopbackAuth, parseJpegDimensions, readMjpegFrames } from '../harness/loopback-client'
import {
  createBlackStartVideo,
  createCorruptedMedia,
  createJpegSample,
  createSilentVideo,
  createVideoWithAudio,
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
  onMicLevel?: (cb: (meter: StudioMicLevel) => void) => () => void
  getLoopbackUrls?: () => Promise<{ previewUrl: string; hudUrl: string }> | { previewUrl: string; hudUrl: string }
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
  loadFromDisk?: () => Promise<StudioState>
  flushPersistence?: () => Promise<void>
  dispose?: () => Promise<void> | void
  destroy?: () => Promise<void> | void
  close?: () => Promise<void> | void
}

async function resetStudioStoreSingleton(singleton: StudioStoreLike, userDataDir: string): Promise<void> {
  await singleton.flushPersistence?.()
  await fsp.rm(path.join(userDataDir, 'virtual-studio-session.json'), { force: true })
  await singleton.loadFromDisk?.()
  await (singleton.dispose?.() ?? singleton.destroy?.() ?? singleton.close?.())
}

interface MediaIngestAdapter {
  ingest: (paths: string[], opts?: Record<string, unknown>) => Promise<MediaIngestResult[]>
  locate?: (recordingId: string, newPath: string) => Promise<Recording | null>
  dispose?: () => Promise<void> | void
}

async function _createIsolatedStore(env: IsolatedTestEnv): Promise<StudioStoreLike> {
  const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
  const options = {
    userDataDir: env.userDataDir,
    sessionFilePath: path.join(env.userDataDir, 'virtual-studio-session.json'),
  }
  const createStore = storeMod.createStudioStore as
    ((opts?: Record<string, unknown>) => StudioStoreLike | Promise<StudioStoreLike>) | undefined
  const StoreCtor = storeMod.StudioStore as (new (opts?: Record<string, unknown>) => StudioStoreLike) | undefined
  const store = createStore
    ? await createStore(options)
    : StoreCtor
      ? new StoreCtor(options)
      : (storeMod.studioStore as StudioStoreLike)

  if (!store || typeof store.getState !== 'function') {
    throw new Error('studio-store.ts must export createStudioStore, StudioStore, or studioStore')
  }
  activeCleanups.push(async () => {
    await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
  })
  return store
}

function resolveMediaIngestAdapter(
  mediaMod: Record<string, unknown>,
  opts: { store?: StudioStoreLike; userDataDir?: string; demothatDir?: string } = {},
): MediaIngestAdapter {
  const serviceDeps: Record<string, unknown> = {
    ...(opts.store ? { store: opts.store } : {}),
    ...(opts.userDataDir
      ? { userDataDir: opts.userDataDir, mediaDir: path.join(opts.userDataDir, 'studio-media') }
      : {}),
    ...(opts.demothatDir ? { demothatDir: opts.demothatDir } : {}),
  }
  const createFn = mediaMod.createMediaIngest as ((o?: Record<string, unknown>) => Record<string, unknown>) | undefined
  const Ctor =
    (mediaMod.MediaIngest as (new (o?: Record<string, unknown>) => Record<string, unknown>) | undefined) ??
    (mediaMod.MediaIngestService as (new (o?: Record<string, unknown>) => Record<string, unknown>) | undefined)
  const instance =
    (typeof createFn === 'function' ? createFn(serviceDeps) : undefined) ??
    (typeof Ctor === 'function' ? new Ctor(serviceDeps) : undefined) ??
    (mediaMod.mediaIngest as Record<string, unknown> | undefined)

  const rawIngest =
    (instance?.ingestMedia as MediaIngestAdapter['ingest'] | undefined) ??
    (instance?.importMedia as MediaIngestAdapter['ingest'] | undefined) ??
    (instance?.ingest as MediaIngestAdapter['ingest'] | undefined) ??
    (mediaMod.ingestMedia as MediaIngestAdapter['ingest'] | undefined) ??
    (mediaMod.importMedia as MediaIngestAdapter['ingest'] | undefined)

  if (typeof rawIngest !== 'function') {
    throw new Error('media-ingest.ts must export ingestMedia/importMedia or MediaIngest/MediaIngestService/mediaIngest')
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

  const waitForIdle =
    (instance?.waitForIdle as (() => Promise<void>) | undefined) ??
    (mediaMod.waitForIngestIdle as (() => Promise<void>) | undefined)

  return {
    ingest: (paths, extraOpts) => rawIngest.call(targetThis, paths, { awaitCompletion: true, ...extraOpts }),
    locate: typeof rawLocate === 'function' ? (id, newPath) => rawLocate.call(locateThis, id, newPath) : undefined,
    dispose: async () => {
      if (typeof waitForIdle === 'function') {
        await waitForIdle.call(instance)
      }
      await (instance?.dispose as (() => Promise<void> | void) | undefined)?.()
    },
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

function sendHttpRequest(url: string, method: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      const status = res.statusCode ?? 0
      res.destroy()
      req.destroy()
      resolve(status)
    })
    req.on('error', reject)
    req.end()
  })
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

describe('F5: Single Output Pipeline (1080p30) — Boundary, Corner & Negative Cases', () => {
  it('disallows resolution and FPS changes while live and rejects invalid non-positive or NaN resolution payloads even when offline', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f5-res-edge-')
    await pipeline.start?.()
    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })

    // Invalid offline resolutions must be rejected
    for (const bad of [
      { width: 0, height: 1080, fps: 30 },
      { width: 1280, height: -720, fps: 30 },
      { width: 1280, height: 720, fps: Number.NaN },
    ]) {
      const resState = await store.dispatch({ type: 'output/set-resolution', resolution: bad })
      expect(resState.output.resolution).toEqual({
        width: STUDIO_DEFAULT_WIDTH,
        height: STUDIO_DEFAULT_HEIGHT,
        fps: STUDIO_DEFAULT_FPS,
      })
    }

    // Valid offline change succeeds, then reset to 1080p30 and lock while live
    const offline720 = await store.dispatch({
      type: 'output/set-resolution',
      resolution: { width: 1280, height: 720, fps: 60 },
    })
    expect(offline720.output.resolution).toEqual({ width: 1280, height: 720, fps: 60 })

    await store.dispatch({
      type: 'output/set-resolution',
      resolution: { width: STUDIO_DEFAULT_WIDTH, height: STUDIO_DEFAULT_HEIGHT, fps: STUDIO_DEFAULT_FPS },
    })
    await store.dispatch({ type: 'output/set-camera', enabled: true })

    const lockedState = await store.dispatch({
      type: 'output/set-resolution',
      resolution: { width: 1280, height: 720, fps: 60 },
    })
    expect(lockedState.output.cameraOn).toBe(true)
    expect(lockedState.output.resolution).toEqual({
      width: STUDIO_DEFAULT_WIDTH,
      height: STUDIO_DEFAULT_HEIGHT,
      fps: STUDIO_DEFAULT_FPS,
    })
  })

  it('triggers single quiet Raw fallback notice on >10% frame drops over 3s in effects mode, ignores <=10% drops, and avoids duplicate notices', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f5-drop-edge-')
    const videoPath = await createVideoWithAudio(env.projectDir, 'fx-drop', 1.5, 'purple')
    const rec: Recording = {
      id: 'rec-fx-edge',
      name: 'Effects Drop Clip',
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
    expect(typeof dropReporter).toBe('function')

    // <= 10% late frames (9/90 = 10%) must keep effects mode
    dropReporter!.call(pipeline, 9, 90)
    expect(store.getState().output.content).toBe('effects')

    // > 10% late frames (15/90 = 16.7%) flips to raw with single notice
    dropReporter!.call(pipeline, 15, 90)
    const afterFallback = store.getState()
    expect(afterFallback.output.content).toBe('raw')
    expect(afterFallback.recordings.find((r) => r.id === rec.id)?.effectsFallbackNotice).toBe(true)

    // Subsequent drops while already in raw do not error or re-emit duplicate notice
    expect(() => dropReporter!.call(pipeline, 20, 90)).not.toThrow()
    expect(store.getState().output.content).toBe('raw')
  })

  it('handles unplugged or missing camera and microphone device IDs gracefully without throwing or hanging pipeline lifecycle', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f5-devices-edge-')
    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'output/set-webcam-device', deviceId: '/dev/video99-missing' })
    await store.dispatch({ type: 'output/set-mic-device', deviceId: 'missing-mic-device' })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await store.dispatch({ type: 'output/set-mic', enabled: true })

    await expect(Promise.resolve(pipeline.start?.())).resolves.toBeUndefined()
    await expect(Promise.resolve(pipeline.stop?.())).resolves.toBeUndefined()
  })

  it('mutes virtual mic whenever a recording plays or recording idle source is active, and restores micLive when webcam idle resumes', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f5-mic-edge-')
    const videoPath = await createVideoWithAudio(env.projectDir, 'mic-gate', 1.2, 'teal')
    const rec: Recording = {
      id: 'rec-mic-gate',
      name: 'Mic Gate Clip',
      filePath: videoPath,
      durationMs: 1200,
      hasAudio: true,
      thumbnailPath: path.join(env.projectDir, 'mic.jpg'),
      createdAt: Date.now(),
    }

    const events: StudioMicLevel[] = []
    const unsub = pipeline.onMicLevel?.((m) => events.push(m))
    if (unsub) activeCleanups.push(unsub)

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await store.dispatch({ type: 'output/set-mic', enabled: true })
    await pipeline.start?.()
    await new Promise((resolve) => setTimeout(resolve, 120))

    expect(events.some((m) => m.micLive === true)).toBe(true)

    const beforePlayIdx = events.length
    await store.dispatch({ type: 'playback/play-card', recordingId: rec.id })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(events.slice(beforePlayIdx).every((m) => m.micLive === false)).toBe(true)

    const beforeIdleRecIdx = events.length
    await store.dispatch({ type: 'idle/set-recording', recordingId: rec.id, muted: true })
    await store.dispatch({ type: 'playback/pause' })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(events.slice(beforeIdleRecIdx).every((m) => m.micLive === false)).toBe(true)

    const beforeWebcamIdx = events.length
    await store.dispatch({ type: 'idle/set-webcam' })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(events.slice(beforeWebcamIdx).some((m) => m.micLive === true)).toBe(true)

    const beforeMicOffIdx = events.length
    await store.dispatch({ type: 'output/set-mic', enabled: false })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(events.slice(beforeMicOffIdx).every((m) => m.micLive === false)).toBe(true)
  })

  it('clamps avSyncMs at [-2000, 3000] and volumes at [0, 1] during live pipeline operation', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f5-clamp-edge-')
    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()

    expect((await store.dispatch({ type: 'output/set-av-sync', avSyncMs: -5000 })).output.avSyncMs).toBe(
      STUDIO_MIN_AV_SYNC_MS,
    )
    expect((await store.dispatch({ type: 'output/set-av-sync', avSyncMs: 9000 })).output.avSyncMs).toBe(
      STUDIO_MAX_AV_SYNC_MS,
    )
    expect((await store.dispatch({ type: 'output/set-av-sync', avSyncMs: Number.NaN })).output.avSyncMs).toBe(0)

    expect((await store.dispatch({ type: 'output/set-clip-volume', volume: -0.5 })).output.clipVolume).toBe(0)
    expect((await store.dispatch({ type: 'output/set-clip-volume', volume: 1.5 })).output.clipVolume).toBe(1)
    expect((await store.dispatch({ type: 'output/set-mic-volume', volume: -0.2 })).output.micVolume).toBe(0)
    expect((await store.dispatch({ type: 'output/set-mic-volume', volume: 2.2 })).output.micVolume).toBe(1)
  })

  it('handles missing or deleted source file during live playback without stalling loopback stream or crashing pipeline', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f5-missing-edge-')
    const rec: Recording = {
      id: 'rec-missing-live',
      name: 'Deleted Live Clip',
      filePath: path.join(env.projectDir, 'does-not-exist.mp4'),
      durationMs: 2000,
      hasAudio: true,
      thumbnailPath: path.join(env.projectDir, 'thumb.jpg'),
      createdAt: Date.now(),
    }

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()
    await store.dispatch({ type: 'playback/play-card', recordingId: rec.id })

    const urls = await pipeline.getLoopbackUrls?.()
    expect(urls?.previewUrl).toBeTruthy()
    const capture = await readMjpegFrames(urls!.previewUrl, { maxFrames: 2, timeoutMs: 4000 })
    expect(capture.frames.length).toBeGreaterThanOrEqual(1)
  })
})

describe('F6: Zero-IPC-Frame Loopback Taps & Metering — Boundary, Corner & Negative Cases', () => {
  it('rejects missing, wrong, or malformed ephemeral tokens with 401/403 on both /preview.mjpg and /hud.mjpg, and rejects unknown routes/methods', async () => {
    const { pipeline } = await setupEnvAndStore('vs2-f6-auth-edge-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    expect(urls).toBeDefined()

    for (const rawUrl of [urls!.previewUrl, urls!.hudUrl]) {
      const parsed = new URL(rawUrl)
      const base = `${parsed.origin}${parsed.pathname}`
      expect([401, 403]).toContain((await checkLoopbackAuth(base)).statusCode)
      expect([401, 403]).toContain((await checkLoopbackAuth(`${base}?token=wrong`)).statusCode)
      expect([401, 403]).toContain((await checkLoopbackAuth(`${base}?token=`)).statusCode)
    }

    const previewParsed = new URL(urls!.previewUrl)
    const token = previewParsed.searchParams.get('token') ?? ''
    const unknownStatus = (await checkLoopbackAuth(`${previewParsed.origin}/unknown.mjpg?token=${token}`)).statusCode
    expect(unknownStatus).toBe(404)

    const postStatus = await sendHttpRequest(urls!.previewUrl, 'POST')
    expect([401, 403, 405]).toContain(postStatus)
  })

  it('cleans up disconnected and aborted MJPEG clients without disrupting concurrent tap readers or pipeline.stop()', async () => {
    const { pipeline } = await setupEnvAndStore('vs2-f6-abort-edge-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    const abortCtrl = new AbortController()

    const client1 = readMjpegFrames(urls!.previewUrl, {
      maxFrames: 100,
      timeoutMs: 4000,
      signal: abortCtrl.signal,
    })
    setTimeout(() => abortCtrl.abort(), 80)

    const client2 = readMjpegFrames(urls!.previewUrl, {
      maxFrames: 3,
      timeoutMs: 4000,
    })

    const [res1, res2] = await Promise.all([client1, client2])
    expect(res1.aborted).toBe(true)
    expect(res2.frames).toHaveLength(3)

    await expect(Promise.resolve(pipeline.stop?.())).resolves.toBeUndefined()
  })

  it('pauses preview and HUD taps independently when hidden/minimized while keeping camera live, and resumes on show', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f6-vis-edge-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    expect(
      typeof pipeline.setWindowVisibility === 'function' || typeof pipeline.setPreviewTapActive === 'function',
    ).toBe(true)

    if (typeof pipeline.setWindowVisibility === 'function') {
      pipeline.setWindowVisibility('preview', false)
    } else {
      pipeline.setPreviewTapActive?.(false)
    }

    await expect(readMjpegFrames(urls!.previewUrl, { maxFrames: 1, timeoutMs: 500 })).rejects.toThrow(
      /0 complete frames|Timed out/i,
    )
    const hudWhilePreviewHidden = await readMjpegFrames(urls!.hudUrl, { maxFrames: 1, timeoutMs: 2500 })
    expect(hudWhilePreviewHidden.frames.length).toBeGreaterThanOrEqual(1)
    expect(store.getState().output.cameraOn).toBe(true)

    if (typeof pipeline.setWindowVisibility === 'function') {
      pipeline.setWindowVisibility('hud', false)
    } else {
      pipeline.setHudTapActive?.(false)
    }
    await expect(readMjpegFrames(urls!.hudUrl, { maxFrames: 1, timeoutMs: 500 })).rejects.toThrow(
      /0 complete frames|Timed out/i,
    )

    if (typeof pipeline.setWindowVisibility === 'function') {
      pipeline.setWindowVisibility('preview', true)
      pipeline.setWindowVisibility('hud', true)
    } else {
      pipeline.setPreviewTapActive?.(true)
      pipeline.setHudTapActive?.(true)
    }
    const [resumedPreview, resumedHud] = await Promise.all([
      readMjpegFrames(urls!.previewUrl, { maxFrames: 1, timeoutMs: 3000 }),
      readMjpegFrames(urls!.hudUrl, { maxFrames: 1, timeoutMs: 3000 }),
    ])
    expect(resumedPreview.frames.length).toBeGreaterThanOrEqual(1)
    expect(resumedHud.frames.length).toBeGreaterThanOrEqual(1)
  })

  it('clamps RMS mic meter scalars strictly within [0, 1] on silence and active states with throttled emission rate', async () => {
    const { store, pipeline } = await setupEnvAndStore('vs2-f6-rms-edge-')
    const meters: StudioMicLevel[] = []
    const unsub = pipeline.onMicLevel?.((m) => meters.push(m))
    if (unsub) activeCleanups.push(unsub)

    await pipeline.start?.()
    await store.dispatch({ type: 'output/set-mic', enabled: false })
    await new Promise((resolve) => setTimeout(resolve, 150))
    await store.dispatch({ type: 'output/set-mic', enabled: true })
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(meters.length).toBeGreaterThan(0)
    expect(meters.length).toBeLessThan(200)
    for (const m of meters) {
      expect(Number.isFinite(m.rms)).toBe(true)
      expect(m.rms).toBeGreaterThanOrEqual(0)
      expect(m.rms).toBeLessThanOrEqual(1)
      expect(typeof m.speaking).toBe('boolean')
      if (m.rms === 0 || !m.micLive) {
        expect(m.speaking).toBe(false)
      }
    }
  })

  it('preserves strictly lower HUD resolution than Preview across both idle webcam and active recording playback', async () => {
    const { env, store, pipeline } = await setupEnvAndStore('vs2-f6-res-ratio-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    const videoPath = await createVideoWithAudio(env.projectDir, 'hud-res', 1.5, 'navy')
    const rec: Recording = {
      id: 'rec-hud-res',
      name: 'HUD Res Clip',
      filePath: videoPath,
      durationMs: 1500,
      hasAudio: true,
      thumbnailPath: path.join(env.projectDir, 'hr.jpg'),
      createdAt: Date.now(),
    }

    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    const [idlePrev, idleHud] = await Promise.all([
      readMjpegFrames(urls!.previewUrl, { maxFrames: 1, timeoutMs: 3000 }),
      readMjpegFrames(urls!.hudUrl, { maxFrames: 1, timeoutMs: 3000 }),
    ])
    expect(idleHud.frames[0].width).toBeLessThan(idlePrev.frames[0].width)
    expect(idleHud.frames[0].height).toBeLessThan(idlePrev.frames[0].height)

    await store.dispatch({ type: 'playback/play-card', recordingId: rec.id })
    const [playPrev, playHud] = await Promise.all([
      readMjpegFrames(urls!.previewUrl, { maxFrames: 1, timeoutMs: 3000 }),
      readMjpegFrames(urls!.hudUrl, { maxFrames: 1, timeoutMs: 3000 }),
    ])
    expect(playHud.frames[0].width).toBeLessThan(playPrev.frames[0].width)
    expect(playHud.frames[0].height).toBeLessThan(playPrev.frames[0].height)
  })

  it('tears down loopback HTTP server on pipeline.stop()/dispose() so subsequent connections fail cleanly', async () => {
    const { pipeline } = await setupEnvAndStore('vs2-f6-teardown-')
    await importAppModule(APP_MODULES.M2.loopbackServer, 'M2')
    await pipeline.start?.()

    const urls = await pipeline.getLoopbackUrls?.()
    expect(urls?.previewUrl).toBeTruthy()

    await (pipeline.stop?.() ?? pipeline.dispose?.())
    await expect(checkLoopbackAuth(urls!.previewUrl)).rejects.toThrow()
  })
})

describe('F7: Media Ingest, Probing, Thumbnails, Proxies — Boundary, Corner & Negative Cases', () => {
  it('rejects corrupt, zero-byte, and unsupported format files (.txt, .png, 0B .mp4, truncated .mp4) with structured retryable error', async () => {
    const env = await trackEnv('vs2-f7-bad-files-')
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

    const zeroByteMp4 = path.join(env.projectDir, 'empty.mp4')
    await fsp.writeFile(zeroByteMp4, Buffer.alloc(0))
    const txtFile = path.join(env.projectDir, 'notes.txt')
    await fsp.writeFile(txtFile, 'not a video', 'utf8')
    const pngFile = path.join(env.projectDir, 'image.png')
    await createJpegSample(pngFile, 160, 90, 'blue')
    const corruptMp4 = await createCorruptedMedia(env.projectDir, 'corrupt')
    const validMp4 = await createVideoWithAudio(env.projectDir, 'valid', 1.0, 'green')

    const results = await ingestAdapter.ingest([zeroByteMp4, txtFile, pngFile, corruptMp4, validMp4], {
      userDataDir: env.userDataDir,
    })
    expect(results).toHaveLength(5)
    for (let i = 0; i < 4; i++) {
      expect(results[i].ok).toBe(false)
      expect(typeof results[i].error).toBe('string')
      expect((results[i].error ?? '').length).toBeGreaterThan(0)
    }
    expect(results[4].ok).toBe(true)
    assertValidRecording(results[4].recording)
  })

  it('rejects nonexistent file paths (ENOENT) and directory paths passed to importMedia cleanly', async () => {
    const env = await trackEnv('vs2-f7-enoent-')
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

    const missingPath = path.join(env.projectDir, 'does-not-exist.mp4')
    const results = await ingestAdapter.ingest([missingPath, env.projectDir], { userDataDir: env.userDataDir })
    expect(results).toHaveLength(2)
    expect(results[0].ok).toBe(false)
    expect(results[0].error).toBeTruthy()
    expect(results[1].ok).toBe(false)
    expect(results[1].error).toBeTruthy()
  })

  it('ingests silent video (hasAudio: false) generating valid non-empty thumbnail and silent/valid hover proxy', async () => {
    const env = await trackEnv('vs2-f7-silent-edge-')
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

    const silentPath = await createSilentVideo(env.projectDir, 'silent-edge', 1.0)
    const srcProbe = await probeMedia(silentPath)
    const [res] = await ingestAdapter.ingest([silentPath], { userDataDir: env.userDataDir })

    expect(res.ok).toBe(true)
    assertValidRecording(res.recording)
    expect(res.recording.hasAudio).toBe(false)
    expect(res.recording.durationMs).toBeGreaterThanOrEqual(700)

    const thumbBytes = await fsp.readFile(res.recording.thumbnailPath)
    expect(parseJpegDimensions(thumbBytes).width).toBeGreaterThan(0)
    expect(res.recording.proxyPath).toBeTruthy()
    const proxyProbe = await probeMedia(res.recording.proxyPath!)
    expect(proxyProbe.width).toBeLessThan(srcProbe.width)
    expect(proxyProbe.hasAudio).toBe(false)
  })

  it('extracts non-black thumbnail on black-leading-frame video and handles ultra-short (0.25s) clips without seek-past-EOF failure', async () => {
    const env = await trackEnv('vs2-f7-short-black-')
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

    const blackPath = await createBlackStartVideo(env.projectDir, 'black-edge')
    const shortPath = await createVideoWithAudio(env.projectDir, 'ultra-short', 0.25, 'orange')

    const [blackRes, shortRes] = await ingestAdapter.ingest([blackPath, shortPath], { userDataDir: env.userDataDir })
    expect(blackRes.ok).toBe(true)
    assertValidRecording(blackRes.recording)

    const rawRgbPath = path.join(env.tmpDir, 'black-thumb.rgb')
    await runFfmpeg([
      '-y',
      '-i',
      blackRes.recording.thumbnailPath,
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
    expect(sum / rgb.length).toBeGreaterThan(20)

    expect(shortRes.ok).toBe(true)
    assertValidRecording(shortRes.recording)
    expect(parseJpegDimensions(await fsp.readFile(shortRes.recording.thumbnailPath)).width).toBeGreaterThan(0)
    expect(shortRes.recording.proxyPath).toBeTruthy()
  })

  it('rejects corrupt replacement in locateMedia (retaining missing: true) and recovers cleanly on valid replacement', async () => {
    const env = await trackEnv('vs2-f7-locate-edge-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const mediaMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.mediaIngest, 'M2')
    const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
    const createStore = storeMod.createStudioStore as (opts?: Record<string, unknown>) => StudioStoreLike
    const store = createStore({ userDataDir: env.userDataDir })
    activeCleanups.push(() => store.dispose?.())

    await store.dispatch({
      type: 'recording/add',
      recording: {
        id: 'missing-edge',
        name: 'Lost Clip',
        filePath: path.join(env.projectDir, 'gone.mp4'),
        durationMs: 1000,
        hasAudio: true,
        thumbnailPath: '',
        createdAt: Date.now(),
        missing: true,
      },
      addToPlaylist: true,
    })

    const ingestAdapter = resolveMediaIngestAdapter(mediaMod, { store, userDataDir: env.userDataDir })
    activeCleanups.push(() => ingestAdapter.dispose?.())
    expect(typeof ingestAdapter.locate).toBe('function')

    const corruptReplacement = await createCorruptedMedia(env.projectDir, 'bad-replacement')
    let corruptResult: Recording | null = null
    try {
      corruptResult = await ingestAdapter.locate!('missing-edge', corruptReplacement)
    } catch {
      corruptResult = null
    }
    expect(corruptResult).toBeNull()
    expect(store.getState().recordings.find((r) => r.id === 'missing-edge')?.missing).toBe(true)

    const validReplacement = await createVideoWithAudio(env.projectDir, 'good-replacement', 1.2, 'cyan')
    const relocated = await ingestAdapter.locate!('missing-edge', validReplacement)
    expect(relocated).not.toBeNull()
    assertValidRecording(relocated)
    expect(relocated!.missing).toBe(false)
    expect(relocated!.filePath).toBe(validReplacement)
    expect(relocated!.hasAudio).toBe(true)
    expect(parseJpegDimensions(await fsp.readFile(relocated!.thumbnailPath)).width).toBeGreaterThan(0)
  })

  it('generates unique Recording.ids for duplicate filenames in separate folders and handles long/special-character filenames', async () => {
    const env = await trackEnv('vs2-f7-dup-names-')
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

    const pathA = await createVideoWithAudio(path.join(env.projectDir, 'dirA'), 'demo', 0.8, 'red')
    const pathB = await createVideoWithAudio(path.join(env.projectDir, 'dirB'), 'demo', 0.8, 'blue')
    const specialName = `clip [v2] (final) #1 — ${'x'.repeat(80)}`
    const pathSpecial = await createVideoWithAudio(path.join(env.projectDir, 'special'), specialName, 0.8, 'gold')

    const results = await ingestAdapter.ingest([pathA, pathB, pathSpecial], { userDataDir: env.userDataDir })
    expect(results).toHaveLength(3)
    for (const r of results) {
      expect(r.ok).toBe(true)
      assertValidRecording(r.recording)
    }

    const ids = new Set(results.map((r) => r.recording!.id))
    const thumbs = new Set(results.map((r) => r.recording!.thumbnailPath))
    const proxies = new Set(results.map((r) => r.recording!.proxyPath))
    expect(ids.size).toBe(3)
    expect(thumbs.size).toBe(3)
    expect(proxies.size).toBe(3)
  })
})

describe('F8: Window Lifecycle, Tray & Honest OS Drivers — Boundary, Corner & Negative Cases', () => {
  it('auditDrivers never fakes micDriverInstalled: true and reports Linux EACCES/ENOENT device permission failures honestly', async () => {
    const driverMod = await importAppModule<{
      auditDrivers: (platform?: NodeJS.Platform) => Promise<DriverAuditStatus>
    }>(APP_MODULES.M2.driverSetup, 'M2')

    const winStatus = await driverMod.auditDrivers('win32')
    assertValidDriverAuditStatus(winStatus)
    expect(winStatus.os).toBe('win32')
    expect(Array.isArray(winStatus.limitations) && winStatus.limitations.length > 0).toBe(true)
    if (process.platform === 'linux') {
      expect(winStatus.micDriverInstalled).toBe(false)
    }

    const macStatus = await driverMod.auditDrivers('darwin')
    assertValidDriverAuditStatus(macStatus)
    expect(macStatus.os).toBe('darwin')
    expect(Array.isArray(macStatus.limitations) && macStatus.limitations.length > 0).toBe(true)
    if (process.platform === 'linux') {
      expect(macStatus.micDriverInstalled).toBe(false)
    }

    const freebsdStatus = await driverMod.auditDrivers('freebsd' as NodeJS.Platform)
    assertValidDriverAuditStatus(freebsdStatus)
    expect(freebsdStatus.cameraDriverInstalled).toBe(false)
    expect(freebsdStatus.micDriverInstalled).toBe(false)
    expect(freebsdStatus.limitations?.some((l) => l.includes('freebsd'))).toBe(true)

    // Simulate Linux v4l2loopback loaded + /dev/video10 EACCES, then ENOENT
    vi.spyOn(fsp, 'readdir').mockImplementation(async (target) => {
      if (String(target) === '/sys/class/video4linux') return []
      return []
    })
    const accessSpy = vi.spyOn(fsp, 'access').mockImplementation(async (target, mode) => {
      const targetStr = String(target)
      if (targetStr === '/sys/module/v4l2loopback') return
      if (targetStr === '/dev/video10' && mode === undefined) return
      if (targetStr === '/dev/video10' && typeof mode === 'number') {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
      }
      throw Object.assign(new Error('Not found'), { code: 'ENOENT' })
    })

    const eaccesStatus = await driverMod.auditDrivers('linux')
    assertValidDriverAuditStatus(eaccesStatus)
    expect(eaccesStatus.cameraDriverInstalled).toBe(false)
    expect(eaccesStatus.details).toMatch(/Permission denied|R_OK\|W_OK/i)
    expect(eaccesStatus.limitations?.length).toBeGreaterThan(0)

    accessSpy.mockImplementation(async (target, mode) => {
      const targetStr = String(target)
      if (targetStr === '/sys/module/v4l2loopback') return
      if (targetStr === '/dev/video10' && mode === undefined) return
      if (targetStr === '/dev/video10' && typeof mode === 'number') {
        throw Object.assign(new Error('No such device'), { code: 'ENOENT' })
      }
      throw Object.assign(new Error('Not found'), { code: 'ENOENT' })
    })

    const enoentStatus = await driverMod.auditDrivers('linux')
    assertValidDriverAuditStatus(enoentStatus)
    expect(enoentStatus.cameraDriverInstalled).toBe(false)
    expect(enoentStatus.details).toMatch(/ENOENT|not found/i)
  })

  it('exercises OS-specific Step 1 installDriver and detectSetupSteps branches for linux, win32, darwin, and unsupported OS', async () => {
    const electronStub = await import('electron')
    const driverMod = await importAppModule<{
      installDriver: (platform?: NodeJS.Platform) => Promise<DriverInstallResult>
      detectSetupSteps: (options?: {
        platform?: StudioOS
        existingSteps?: Partial<StudioSetupSteps>
      }) => Promise<StudioSetupSteps>
    }>(APP_MODULES.M2.driverSetup, 'M2')

    const winInstall = await driverMod.installDriver('win32')
    if (process.platform === 'linux') {
      expect(winInstall.success).toBe(false)
      expect(winInstall.requiresManualApproval).toBe(true)
      expect(winInstall.instructions).toBeTruthy()
    } else if (!winInstall.success) {
      expect(winInstall.requiresManualApproval).toBe(true)
      expect(winInstall.instructions).toBeTruthy()
    }

    const macInstall = await driverMod.installDriver('darwin')
    if (process.platform === 'linux') {
      expect(macInstall.success).toBe(false)
      expect(macInstall.requiresManualApproval).toBe(true)
      expect(macInstall.instructions).toBeTruthy()
    } else if (!macInstall.success) {
      expect(macInstall.requiresManualApproval).toBe(true)
      expect(macInstall.instructions).toBeTruthy()
    }

    const aixInstall = await driverMod.installDriver('aix' as NodeJS.Platform)
    expect(aixInstall.success).toBe(false)
    expect(aixInstall.error).toContain('Unsupported platform')

    const permSpy = vi.spyOn(electronStub.systemPreferences, 'getMediaAccessStatus').mockReturnValue('denied')
    const deniedSteps = await driverMod.detectSetupSteps({
      platform: 'darwin',
      existingSteps: { driver: true, permissions: true, tested: true },
    })
    expect(deniedSteps.permissions).toBe(false)
    expect(deniedSteps.tested).toBe(false)

    permSpy.mockReturnValue('granted')
    const grantedSteps = await driverMod.detectSetupSteps({
      platform: 'darwin',
      existingSteps: { driver: false, permissions: false, tested: true },
    })
    expect(grantedSteps.permissions).toBe(true)
  })

  it('quit-while-live guard aborts quit on Cancel, allows quit on Confirm, and skips live prompt when not live', async () => {
    const env = await trackEnv('vs2-f8-quit-edge-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
    const pipelineMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioPipeline, 'M2')
    const singletonStore = storeMod.studioStore as StudioStoreLike
    activeCleanups.push(() => resetStudioStoreSingleton(singletonStore, env.userDataDir))
    await singletonStore.loadFromDisk?.()
    const createPipeline = pipelineMod.createStudioPipeline as (opts?: Record<string, unknown>) => StudioPipelineLike
    const pipeline = createPipeline({ store: singletonStore, userDataDir: env.userDataDir })
    activeCleanups.push(async () => {
      await singletonStore.dispatch({ type: 'output/set-camera', enabled: false })
      await (pipeline.stop?.() ?? pipeline.dispose?.())
    })

    await singletonStore.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await singletonStore.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()

    const sessionGuardMod = await importAppModule<{
      shouldConfirmQuitWhileStudioLive?: () => boolean
      confirmQuitWhileStudioLive?: () => Promise<boolean>
    }>('electron/main/features/session-guard.ts', 'M2')

    expect(typeof sessionGuardMod.shouldConfirmQuitWhileStudioLive).toBe('function')
    expect(typeof sessionGuardMod.confirmQuitWhileStudioLive).toBe('function')
    expect(sessionGuardMod.shouldConfirmQuitWhileStudioLive!()).toBe(true)

    const msgSpy = vi.spyOn(electronStub.dialog, 'showMessageBox').mockResolvedValue({
      response: 1,
      checkboxChecked: false,
    })
    expect(await sessionGuardMod.confirmQuitWhileStudioLive!()).toBe(false)
    expect(msgSpy).toHaveBeenCalled()

    msgSpy.mockResolvedValue({ response: 0, checkboxChecked: false })
    expect(await sessionGuardMod.confirmQuitWhileStudioLive!()).toBe(true)

    await singletonStore.dispatch({ type: 'output/set-camera', enabled: false })
    expect(sessionGuardMod.shouldConfirmQuitWhileStudioLive!()).toBe(false)
  })

  it('closing or minimizing createEditorWindowForStudio while live keeps pipeline streaming, surfaces HUD/Tray, and protects Studio files', async () => {
    const env = await trackEnv('vs2-f8-close-edge-')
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
    const singletonStore = storeMod.studioStore as StudioStoreLike
    activeCleanups.push(() => resetStudioStoreSingleton(singletonStore, env.userDataDir))
    await singletonStore.loadFromDisk?.()
    const createPipeline = pipelineMod.createStudioPipeline as (opts?: Record<string, unknown>) => StudioPipelineLike
    const pipeline = createPipeline({ store: singletonStore, userDataDir: env.userDataDir })
    activeCleanups.push(async () => {
      await singletonStore.dispatch({ type: 'output/set-camera', enabled: false })
      await (pipeline.stop?.() ?? pipeline.dispose?.())
    })

    const protectedClip = await createVideoWithAudio(env.demothatDir, 'DemoThat-recording-3333333333333-screen', 0.4)
    await singletonStore.dispatch({
      type: 'recording/add',
      recording: {
        id: 'stay-live-rec',
        name: 'Protected Clip',
        filePath: protectedClip,
        durationMs: 400,
        hasAudio: true,
        thumbnailPath: path.join(env.projectDir, 'p.jpg'),
        createdAt: Date.now(),
      },
      addToPlaylist: true,
    })
    await singletonStore.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await singletonStore.dispatch({ type: 'output/set-camera', enabled: true })
    await pipeline.start?.()

    const win = editorWinMod.createEditorWindowForStudio!() as {
      minimize?: () => void
      close?: () => void
    }
    win.minimize?.()
    expect(singletonStore.getState().output.cameraOn).toBe(true)

    win.close?.()
    expect(singletonStore.getState().output.cameraOn).toBe(true)
    await expect(fsp.access(protectedClip)).resolves.toBeUndefined()
  })

  it('VirtualStudioTray reflects V2 StudioState (on-air clip vs idle webcam vs mic muted) and handles missing window/callbacks safely', async () => {
    const electronStub = await import('electron')
    const trayMod = await importAppModule<{
      virtualStudioTray?: {
        updateFromStudioState?: (state: StudioState) => void
        updateV2State?: (state: StudioState) => void
        bindStudioStore?: (store: StudioStoreLike) => void
        destroy?: () => void
      }
    }>(APP_MODULES.M2.virtualStudioTray, 'M2')

    const { createDefaultStudioState } = await importAppModule<{
      createDefaultStudioState: (os?: string) => StudioState
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const tray = trayMod.virtualStudioTray
    const v2Updater = tray?.updateFromStudioState ?? tray?.updateV2State
    expect(typeof v2Updater).toBe('function')

    const menuSpy = vi.spyOn(electronStub.Menu, 'buildFromTemplate')
    const state = createDefaultStudioState('linux')
    state.recordings = [
      {
        id: 'tray-rec',
        name: 'Keynote Clip',
        filePath: '/tmp/keynote.mp4',
        durationMs: 10000,
        hasAudio: true,
        thumbnailPath: '/tmp/keynote.jpg',
        createdAt: Date.now(),
      },
    ]
    state.playlist = [{ recordingId: 'tray-rec', loop: false }]
    state.output.cameraOn = true
    state.output.micOn = false
    state.playback = { currentId: 'tray-rec', positionMs: 1000, status: 'playing', playedIds: [] }

    expect(() => v2Updater!.call(tray, state)).not.toThrow()
    expect(menuSpy).toHaveBeenCalled()

    state.playback = { currentId: null, positionMs: 0, status: 'idle', playedIds: ['tray-rec'] }
    expect(() => v2Updater!.call(tray, state)).not.toThrow()

    expect(() => tray?.destroy?.()).not.toThrow()
    expect(() => v2Updater!.call(tray, state)).not.toThrow()
  })

  it('validates electronAPI.studioV2 IPC bridge surface and rejects malformed action or setHudExpanded payloads safely', async () => {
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

    const electronStub = await import('electron')
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>()
    vi.spyOn(electronStub.ipcMain, 'handle').mockImplementation((ch, fn) => {
      handlers.set(ch, fn as (...args: unknown[]) => Promise<unknown> | unknown)
    })

    const studioIpcMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioIpc, 'M2')
    const registerFn =
      (studioIpcMod.registerVirtualStudioHandlers as (() => void) | undefined) ??
      (studioIpcMod.registerStudioV2Handlers as (() => void) | undefined)
    registerFn?.()

    const dispatchHandler = handlers.get('studio-v2:dispatch')
    const hudHandler = handlers.get('studio-v2:set-hud-expanded')
    expect(typeof dispatchHandler).toBe('function')
    expect(typeof hudHandler).toBe('function')

    const storeMod = await importAppModule<Record<string, unknown>>(APP_MODULES.M2.studioStore, 'M2')
    const singletonStore = storeMod.studioStore as StudioStoreLike
    const beforeState = singletonStore.getState()

    const assertRejectedOrSafeNoop = async (invoke: () => unknown, allowVoidReturn: boolean): Promise<void> => {
      let rejected = false
      let result: unknown
      try {
        result = await Promise.resolve(invoke())
      } catch (err) {
        rejected = true
        expect(err).toBeInstanceOf(Error)
      }
      if (!rejected) {
        if (allowVoidReturn && result === undefined) {
          // Valid void no-op when state remains unchanged
        } else if (result !== null && typeof result === 'object' && 'ok' in result) {
          expect((result as { ok: unknown }).ok).toBe(false)
        } else {
          expect(result).toEqual(beforeState)
        }
      }
      expect(singletonStore.getState()).toEqual(beforeState)
    }

    await assertRejectedOrSafeNoop(() => dispatchHandler!({}, null), false)
    await assertRejectedOrSafeNoop(() => hudHandler!({}, 'not-a-boolean', -500), true)
  })
})
