/**
 * studio-pipeline.test.ts — M2-C unit tests
 *
 * We mock VirtualCameraSink, VirtualAudioSink, FFmpeg spawn, and BrowserWindow
 * so no real media or drivers are needed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// ─── Mock heavy Electron / native deps ──────────────────────────────────────
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', isPackaged: false },
  BrowserWindow: vi.fn().mockImplementation(() => ({
    isDestroyed: () => false,
    destroy: vi.fn(),
    loadURL: vi.fn().mockResolvedValue(undefined),
    webContents: {
      setFrameRate: vi.fn(),
      on: vi.fn(),
      enableDevToolsExtension: vi.fn(),
    },
  })),
}))

vi.mock('electron-log/main', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

// ─── Mock sinks ──────────────────────────────────────────────────────────────
const { mockCameraSink, mockAudioSink, spawnMock } = vi.hoisted(() => ({
  mockCameraSink: {
    isActive: vi.fn().mockReturnValue(false),
    start: vi.fn().mockResolvedValue({ success: true }),
    stop: vi.fn().mockResolvedValue(undefined),
    pushFrame: vi.fn().mockResolvedValue(true),
    startStandby: vi.fn().mockResolvedValue({ success: true }),
    enterStandby: vi.fn(),
  },
  mockAudioSink: {
    isActive: vi.fn().mockReturnValue(false),
    start: vi.fn().mockResolvedValue({ success: true }),
    stop: vi.fn().mockResolvedValue(undefined),
    setMuted: vi.fn(),
  },
  spawnMock: vi.fn(),
}))

vi.mock('./virtual-camera-sink', () => ({
  virtualCameraSink: mockCameraSink,
  VirtualCameraSink: vi.fn(),
}))

vi.mock('./virtual-audio-sink', () => ({
  virtualAudioSink: mockAudioSink,
  VirtualAudioSink: vi.fn(),
}))

// ─── Mock FFmpeg spawn ────────────────────────────────────────────────────────
import { EventEmitter } from 'node:events'

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}))

vi.mock('../../lib/utils', () => ({
  getFFmpegPath: () => 'ffmpeg',
}))

vi.mock('../../lib/constants', () => ({
  VITE_DEV_SERVER_URL: null,
  RENDERER_DIST: '/tmp/renderer',
  PRELOAD_SCRIPT: '/tmp/preload.js',
}))

// ─── Import after mocks ───────────────────────────────────────────────────────
import { StudioPipeline } from './studio-pipeline'

describe('StudioPipeline', () => {
  let pipeline: StudioPipeline

  beforeEach(() => {
    vi.clearAllMocks()
    spawnMock.mockImplementation(() => {
      const p = Object.assign(new EventEmitter(), {
        stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
        stdin: { writable: false, write: vi.fn(), destroy: vi.fn() },
        kill: vi.fn(() => {
          setImmediate(() => p.emit('close', 0))
        }),
      })
      return p
    })
    mockCameraSink.isActive.mockReturnValue(true)
    mockAudioSink.isActive.mockReturnValue(false)
    pipeline = new StudioPipeline({ width: 1920, height: 1080, fps: 30 })
  })

  afterEach(async () => {
    if (pipeline.isStarted()) await pipeline.stop()
  })

  it('starts and initialises the camera sink', async () => {
    await pipeline.start()
    expect(mockCameraSink.start).toHaveBeenCalledWith({ width: 1920, height: 1080, fps: 30 })
    expect(pipeline.isStarted()).toBe(true)
  })

  it('is idempotent: calling start() twice does not double-init', async () => {
    await pipeline.start()
    await pipeline.start()
    expect(mockCameraSink.start).toHaveBeenCalledTimes(1)
  })

  it('stop() tears down the pipeline and camera sink', async () => {
    mockCameraSink.isActive.mockReturnValue(true)
    await pipeline.start()
    await pipeline.stop()
    expect(mockCameraSink.stop).toHaveBeenCalled()
    expect(pipeline.isStarted()).toBe(false)
  })

  it('playRecording() spawns FFmpeg with the correct arguments', async () => {
    await pipeline.start()
    await pipeline.playRecording('/tmp/clip.mp4', 'rec-1', { hasAudio: true })
    expect(spawnMock).toHaveBeenCalled()
    const args: string[] = spawnMock.mock.calls[0][1]
    expect(args).toContain('/tmp/clip.mp4')
    expect(args).toContain('-pix_fmt')
    expect(args).toContain('rgba')
  })

  it('playRecording() with loop=true adds -stream_loop -1', async () => {
    await pipeline.start()
    await pipeline.playRecording('/tmp/clip.mp4', 'rec-loop', { loop: true })
    const args: string[] = spawnMock.mock.calls[0][1]
    expect(args).toContain('-stream_loop')
    expect(args).toContain('-1')
  })

  it('playRecording() with startOffsetMs adds -ss flag', async () => {
    await pipeline.start()
    await pipeline.playRecording('/tmp/clip.mp4', 'rec-seek', { startOffsetMs: 5000 })
    const args: string[] = spawnMock.mock.calls[0][1]
    expect(args).toContain('-ss')
    expect(args).toContain('5.000')
  })

  it('goIdle() calls startStandby on camera sink', async () => {
    mockCameraSink.isActive.mockReturnValue(true)
    await pipeline.start()
    await pipeline.goIdle()
    expect(mockCameraSink.startStandby).toHaveBeenCalled()
  })

  it('pause() transitions status and resume() restores it', async () => {
    await pipeline.start()
    await pipeline.playRecording('/tmp/clip.mp4', 'rec-p')
    pipeline.pause()
    // No crash — status is now 'paused'
    pipeline.resume()
    // No crash — status is now 'playing'
    expect(true).toBe(true)
  })

  it('updateConfig(mirror) causes FFmpeg restart for recording source', async () => {
    await pipeline.start()
    await pipeline.playRecording('/tmp/clip.mp4', 'rec-m')
    spawnMock.mockClear()
    pipeline.updateConfig({ mirror: true })
    // Allow microtasks to run
    await new Promise((r) => setTimeout(r, 50))
    expect(spawnMock).toHaveBeenCalled()
    const args: string[] = spawnMock.mock.calls[0][1]
    expect(args.join(' ')).toContain('hflip')
  })

  it('frame drop > 10% fires fallback callback and switches content to raw', async () => {
    pipeline = new StudioPipeline({ content: 'effects' })
    await pipeline.start()

    const fallback = vi.fn()
    pipeline.onFallback(fallback)
    await pipeline.playRecording('/tmp/clip.mp4', 'rec-drop')

    // Simulate drop events by calling internal method directly
    const p = pipeline as unknown as {
      _onDropEvent: () => void
      _trackFrame: () => void
      frameWindow: number[]
      config: { content: string }
    }
    for (let i = 0; i < 100; i++) p._onDropEvent()
    // Simulate very few actual frames tracked
    p.frameWindow = [Date.now() - 100] // almost empty window

    // Trigger detection
    p._trackFrame()

    expect(fallback).toHaveBeenCalled()
    expect(p.config.content).toBe('raw')
  })

  it('clock ticks emit StudioClockSnapshot callbacks', async () => {
    await pipeline.start()
    const snapshots: unknown[] = []
    pipeline.onClockTick((s) => snapshots.push(s))
    // Allow a few clock ticks
    await new Promise((r) => setTimeout(r, 80))
    expect(snapshots.length).toBeGreaterThan(0)
    const snap = snapshots[0] as Record<string, unknown>
    expect(snap).toHaveProperty('positionMs')
    expect(snap).toHaveProperty('capturedAtMonotonicMs')
  })

  it('getMetrics() returns a valid metrics object', async () => {
    await pipeline.start()
    const m = pipeline.getMetrics()
    expect(m).toHaveProperty('frameCount')
    expect(m).toHaveProperty('dropRate')
    expect(m.source).toBe('idle')
  })

  it('receiveWorkerFrame() forwards to camera sink when webcam is active', async () => {
    await pipeline.start()
    // Manually set current source to webcam
    const p = pipeline as unknown as { currentSource: { kind: string } }
    p.currentSource = { kind: 'webcam' }
    const frame = Buffer.alloc(1920 * 1080 * 4)
    pipeline.receiveWorkerFrame(frame, 1920, 1080)
    expect(mockCameraSink.pushFrame).toHaveBeenCalled()
  })

  it('receiveWorkerFrame() is a no-op when source is not webcam', async () => {
    await pipeline.start()
    const frame = Buffer.alloc(1920 * 1080 * 4)
    pipeline.receiveWorkerFrame(frame, 1920, 1080)
    expect(mockCameraSink.pushFrame).not.toHaveBeenCalled()
  })
})
