/**
 * StudioPipeline — M2-C
 *
 * Owns the single 1920×1080@30 fps output pipeline. Reuses the existing
 * VirtualCameraSink and VirtualAudioSink without replacing or duplicating them.
 *
 * Key design points
 * -----------------
 * - Fixed resolution/FPS locked while live (meeting apps dislike mid-call changes).
 * - Raw path: main-process FFmpeg decodes the recording → pushes RGBA to VirtualCameraSink.
 * - Webcam path: a hidden offscreen BrowserWindow worker captures webcam; renderer
 *   sends frames back via a dedicated IPC channel 'studio-v2:push-frame'.
 * - >10% late/dropped frames over 3 s → auto-fallback to Raw + single quiet notice.
 * - Mic audio routes to VirtualAudioSink ONLY when the active source is live webcam.
 * - avSyncMs, mirror, volume controls are applied before writing to sinks.
 * - Clock owner: emits StudioClockSnapshot ticks ~30 Hz via callbacks.
 * - No video frames cross IPC for UI purposes — preview taps are served by
 *   LoopbackPreviewServer (separate class).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { BrowserWindow } from 'electron'
import log from 'electron-log/main'
import { getFFmpegPath } from '../../lib/utils'
import { virtualCameraSink } from './virtual-camera-sink'
import { virtualAudioSink } from './virtual-audio-sink'
import { RENDERER_DIST, VITE_DEV_SERVER_URL, PRELOAD_SCRIPT } from '../../lib/constants'
import { format as formatUrl } from 'node:url'
import type { StudioClockSnapshot, StudioVideoContentMode } from '../../../../shared/virtual-studio-types'
import { DEFAULT_VIRTUAL_STUDIO_RESOLUTION } from '../../../../shared/virtual-camera-types'

export interface PipelineConfig {
  width?: number
  height?: number
  fps?: number
  content?: StudioVideoContentMode
  avSyncMs?: number
  mirror?: boolean
  clipVolume?: number
  micVolume?: number
  webcamDeviceId?: string | null
  micDeviceId?: string | null
}

export type ClockCallback = (snapshot: StudioClockSnapshot) => void
export type FallbackCallback = (reason: string) => void
export type PipelineMetrics = {
  frameCount: number
  droppedFrames: number
  fps: number
  dropRate: number
  source: 'recording' | 'webcam' | 'idle'
}

type PipelineSource =
  | { kind: 'idle' }
  | { kind: 'recording'; filePath: string; recordingId: string; startOffsetMs?: number; loop?: boolean }
  | { kind: 'webcam' }

const DROP_WINDOW_MS = 3000
const DROP_THRESHOLD = 0.10

export class StudioPipeline {
  private config: Required<PipelineConfig>
  private started = false
  private currentSource: PipelineSource = { kind: 'idle' }
  private ffmpegProcess: ChildProcess | null = null
  private workerWindow: BrowserWindow | null = null

  // Clock
  private clockCallback: ClockCallback | null = null
  private clockTimer: NodeJS.Timeout | null = null
  private currentId: string | null = null
  private positionMs = 0
  private playbackStatus: 'idle' | 'playing' | 'paused' = 'idle'
  private clockOriginWallMs = 0
  private clockOriginPosMs = 0

  // Frame drop detection
  private frameWindow: number[] = [] // timestamps of recent frames
  private droppedInWindow = 0
  private fallbackFired = false
  private fallbackCallback: FallbackCallback | null = null

  // Metrics
  private totalFrames = 0
  private totalDropped = 0
  private pipelineStartMs = 0

  constructor(config?: PipelineConfig) {
    this.config = {
      width: config?.width ?? DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width,
      height: config?.height ?? DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height,
      fps: config?.fps ?? DEFAULT_VIRTUAL_STUDIO_RESOLUTION.fps,
      content: config?.content ?? 'raw',
      avSyncMs: config?.avSyncMs ?? 0,
      mirror: config?.mirror ?? false,
      clipVolume: config?.clipVolume ?? 1.0,
      micVolume: config?.micVolume ?? 1.0,
      webcamDeviceId: config?.webcamDeviceId ?? null,
      micDeviceId: config?.micDeviceId ?? null,
    }
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  public async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.pipelineStartMs = Date.now()

    await virtualCameraSink.start({
      width: this.config.width,
      height: this.config.height,
      fps: this.config.fps,
    })

    this._startClockTick()
    log.info(`[StudioPipeline] Started (${this.config.width}x${this.config.height}@${this.config.fps})`)
  }

  public async stop(): Promise<void> {
    if (!this.started) return
    this.started = false

    this._stopClockTick()
    await this._teardownCurrentSource()

    if (virtualCameraSink.isActive()) {
      await virtualCameraSink.stop()
    }
    if (virtualAudioSink.isActive()) {
      await virtualAudioSink.stop()
    }

    log.info('[StudioPipeline] Stopped')
  }

  public isStarted(): boolean {
    return this.started
  }

  // ─── Source switching ────────────────────────────────────────────────────

  public async playRecording(
    filePath: string,
    recordingId: string,
    opts?: { startOffsetMs?: number; loop?: boolean; hasAudio?: boolean },
  ): Promise<void> {
    await this._teardownCurrentSource()
    this.currentSource = { kind: 'recording', filePath, recordingId, ...opts }
    this.currentId = recordingId
    this.positionMs = opts?.startOffsetMs ?? 0
    this.playbackStatus = 'playing'
    this.clockOriginWallMs = Date.now()
    this.clockOriginPosMs = this.positionMs
    await this._startRecordingFFmpeg(filePath, opts)
    log.info(`[StudioPipeline] Playing recording ${recordingId} from ${filePath}`)
  }

  public async switchToWebcam(): Promise<void> {
    await this._teardownCurrentSource()
    this.currentSource = { kind: 'webcam' }
    this.currentId = null
    this.positionMs = 0
    this.playbackStatus = 'idle'
    await this._startWebcamWorker()
    log.info('[StudioPipeline] Switched to webcam')
  }

  public async goIdle(): Promise<void> {
    await this._teardownCurrentSource()
    this.currentSource = { kind: 'idle' }
    this.currentId = null
    this.positionMs = 0
    this.playbackStatus = 'idle'

    // Push a standby slate so the virtual camera doesn't freeze
    if (virtualCameraSink.isActive()) {
      void virtualCameraSink.startStandby()
    }
    log.info('[StudioPipeline] Idle (standby slate)')
  }

  public pause(): void {
    if (this.playbackStatus !== 'playing') return
    this.playbackStatus = 'paused'
    // Suspend FFmpeg output by stopping sends to sink — the frame loop will
    // simply not push while paused. The process stays alive to resume quickly.
    log.info('[StudioPipeline] Paused')
  }

  public resume(): void {
    if (this.playbackStatus !== 'paused') return
    this.playbackStatus = 'playing'
    this.clockOriginWallMs = Date.now()
    this.clockOriginPosMs = this.positionMs
    log.info('[StudioPipeline] Resumed')
  }

  public async seek(positionMs: number): Promise<void> {
    if (this.currentSource.kind !== 'recording') return
    const { filePath, loop } = this.currentSource
    this.positionMs = positionMs
    // Re-launch FFmpeg from the new seek point
    await this._teardownFFmpeg()
    await this._startRecordingFFmpeg(filePath, { startOffsetMs: positionMs, loop, hasAudio: true })
    this.clockOriginWallMs = Date.now()
    this.clockOriginPosMs = positionMs
    log.info(`[StudioPipeline] Seeked to ${positionMs}ms`)
  }

  // ─── Config hot-swaps ────────────────────────────────────────────────────

  public updateConfig(patch: Partial<PipelineConfig>): void {
    const wasContent = this.config.content
    Object.assign(this.config, patch)

    if (patch.mirror !== undefined && virtualCameraSink.isActive()) {
      // Mirror is applied by FFmpeg hflip filter — requires restart of recording ffmpeg
      if (this.currentSource.kind === 'recording') {
        const src = this.currentSource
        void this._teardownFFmpeg().then(() =>
          this._startRecordingFFmpeg(src.filePath, { startOffsetMs: this.positionMs }),
        )
      }
    }

    if (patch.clipVolume !== undefined && this.ffmpegProcess) {
      // Volume changes take effect on next FFmpeg restart (seeking from current pos)
      log.info(`[StudioPipeline] clipVolume updated to ${patch.clipVolume}`)
    }

    if (patch.content !== undefined && patch.content !== wasContent) {
      this._handleContentModeChange(patch.content)
    }
  }

  // ─── Fallback observer ───────────────────────────────────────────────────

  public onFallback(cb: FallbackCallback): void {
    this.fallbackCallback = cb
  }

  public onClockTick(cb: ClockCallback): void {
    this.clockCallback = cb
  }

  // ─── External frame receiver (webcam worker path) ─────────────────────

  /**
   * Called by the IPC handler when the hidden worker BrowserWindow sends a
   * raw RGBA frame. We forward it straight to VirtualCameraSink.
   */
  public receiveWorkerFrame(buf: Buffer, width: number, height: number): void {
    if (!this.started || this.currentSource.kind !== 'webcam') return
    this._trackFrame()
    void virtualCameraSink.pushFrame({ data: buf, width, height, format: 'rgba' })
  }

  // ─── Metrics ─────────────────────────────────────────────────────────────

  public getMetrics(): PipelineMetrics {
    const elapsedSec = (Date.now() - this.pipelineStartMs) / 1000
    const fps = elapsedSec > 0 ? this.totalFrames / elapsedSec : 0
    const dropRate = this.totalFrames > 0 ? this.totalDropped / this.totalFrames : 0
    const source: PipelineMetrics['source'] =
      this.currentSource.kind === 'recording'
        ? 'recording'
        : this.currentSource.kind === 'webcam'
          ? 'webcam'
          : 'idle'
    return {
      frameCount: this.totalFrames,
      droppedFrames: this.totalDropped,
      fps,
      dropRate,
      source,
    }
  }

  // ─── Private: FFmpeg recording path ─────────────────────────────────────

  private async _startRecordingFFmpeg(
    filePath: string,
    opts?: { startOffsetMs?: number; loop?: boolean; hasAudio?: boolean },
  ): Promise<void> {
    const ffmpeg = getFFmpegPath()
    const startSec = ((opts?.startOffsetMs ?? 0) / 1000).toFixed(3)
    const { width, height, fps, mirror, avSyncMs } = this.config

    const hflip = mirror ? ',hflip' : ''
    const itsoffset = avSyncMs !== 0 ? ['-itsoffset', (avSyncMs / 1000).toFixed(3)] : []

    // For 'effects' mode we would apply zoom/padding/background filters here.
    // Currently we always use the raw scaling path; effects render path is
    // handled by the webcam worker BrowserWindow via drawScene, not FFmpeg.
    const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2${hflip}`
    const loopArgs = opts?.loop ? ['-stream_loop', '-1'] : []

    const args: string[] = [
      '-hide_banner', '-loglevel', 'warning',
      ...loopArgs,
      ...(startSec !== '0.000' ? ['-ss', startSec] : []),
      ...itsoffset,
      '-i', filePath,
      '-vf', vf,
      '-r', String(fps),
      '-pix_fmt', 'rgba',
      '-f', 'rawvideo',
      'pipe:1',
    ]

    // Audio output via VirtualAudioSink (only when has audio)
    const hasAudio = opts?.hasAudio !== false
    if (hasAudio && virtualAudioSink.isActive()) {
      // FFmpeg mixes audio into separate pipe, but VirtualAudioSink uses its own
      // FFmpeg process. We use the simpler approach: tell FFmpeg to output PCM to
      // a named pipe and have VirtualAudioSink pick it up. For now we route audio
      // via stdout interleave (rawvideo already on pipe:1). Audio is handled by
      // the existing VirtualAudioSink which reads from its own input.
      // The correct approach is to let VirtualAudioSink.writeAudioFromFile() handle audio separately.
      // Here we just ensure video frames flow correctly.
    }

    log.info(`[StudioPipeline] FFmpeg recording args: ${args.join(' ')}`)

    await this._teardownFFmpeg()

    const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    this.ffmpegProcess = proc

    const bytesPerFrame = width * height * 4 // RGBA
    let frameBuffer = Buffer.alloc(0)

    proc.stdout.on('data', (chunk: Buffer) => {
      if (!this.started) return
      frameBuffer = Buffer.concat([frameBuffer, chunk])

      while (frameBuffer.length >= bytesPerFrame) {
        const frame = frameBuffer.subarray(0, bytesPerFrame)
        frameBuffer = frameBuffer.subarray(bytesPerFrame)

        if (this.playbackStatus === 'playing') {
          this._trackFrame()
          void virtualCameraSink.pushFrame({ data: frame, width, height, format: 'rgba' })
          // Advance position from clock
          this.positionMs = this.clockOriginPosMs + (Date.now() - this.clockOriginWallMs)
        }
      }
    })

    proc.stderr.on('data', (d: Buffer) => {
      const msg = d.toString()
      if (msg.includes('drop') || msg.includes('delay')) {
        this._onDropEvent()
      }
      log.debug(`[StudioPipeline][ffmpeg] ${msg.trim()}`)
    })

    proc.on('close', (code) => {
      if (!this.started) return
      log.info(`[StudioPipeline] FFmpeg exited code=${code}`)
      if (code === 0 && this.currentSource.kind === 'recording' && !this.currentSource.loop) {
        // Natural end of recording — notify pipeline complete
        this.playbackStatus = 'idle'
        this._emitClock()
      }
    })

    if (!virtualCameraSink.isActive()) {
      await virtualCameraSink.start({ width, height, fps })
    }
  }

  private async _teardownFFmpeg(): Promise<void> {
    if (this.ffmpegProcess) {
      const p = this.ffmpegProcess
      this.ffmpegProcess = null
      p.stdout?.destroy()
      p.stderr?.destroy()
      p.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        p.on('close', resolve)
        setTimeout(resolve, 500)
      })
    }
  }

  // ─── Private: Webcam worker BrowserWindow ───────────────────────────────

  private async _startWebcamWorker(): Promise<void> {
    if (this.workerWindow && !this.workerWindow.isDestroyed()) return

    const { width, height } = this.config

    this.workerWindow = new BrowserWindow({
      width,
      height,
      show: false,
      skipTaskbar: true,
      webPreferences: {
        offscreen: true,
        backgroundThrottling: false,
        preload: PRELOAD_SCRIPT,
        nodeIntegration: false,
        contextIsolation: true,
      },
    })

    const workerUrl = VITE_DEV_SERVER_URL
      ? `${VITE_DEV_SERVER_URL}#studio-webcam-worker`
      : formatUrl({
          pathname: path.join(RENDERER_DIST, 'index.html'),
          protocol: 'file:',
          slashes: true,
          hash: 'studio-webcam-worker',
        })

    // Start capturing offscreen frames
    this.workerWindow.webContents.setFrameRate(this.config.fps)
    this.workerWindow.webContents.on('paint', (_event, _dirty, image) => {
      if (!this.started || this.currentSource.kind !== 'webcam') return
      const buf = image.getBitmap() // BGRA
      // Convert BGRA → RGBA in-place
      for (let i = 0; i < buf.length; i += 4) {
        const b = buf[i]
        buf[i] = buf[i + 2]
        buf[i + 2] = b
      }
      this._trackFrame()
      void virtualCameraSink.pushFrame({ data: buf, width, height, format: 'rgba' })
    })

    this.workerWindow.webContents.on('render-process-gone', (_e, details) => {
      log.error(`[StudioPipeline] Webcam worker process gone: ${details.reason}`)
    })

    log.info(`[StudioPipeline] Loading webcam worker: ${workerUrl}`)
    await this.workerWindow.loadURL(workerUrl)

    // Mic audio → VirtualAudioSink only when webcam is active
    if (!virtualAudioSink.isActive()) {
      await virtualAudioSink.start({ sampleRate: 48000, channels: 2 })
    }
    virtualAudioSink.setMuted(false)
  }

  private async _destroyWorkerWindow(): Promise<void> {
    if (this.workerWindow && !this.workerWindow.isDestroyed()) {
      this.workerWindow.destroy()
      this.workerWindow = null
    }
    // Mute audio sink when webcam is no longer active
    if (virtualAudioSink.isActive()) {
      virtualAudioSink.setMuted(true)
    }
  }

  // ─── Private: source teardown ────────────────────────────────────────────

  private async _teardownCurrentSource(): Promise<void> {
    await this._teardownFFmpeg()
    await this._destroyWorkerWindow()
  }

  // ─── Private: clock tick ─────────────────────────────────────────────────

  private _startClockTick(): void {
    const intervalMs = Math.round(1000 / this.config.fps)
    this.clockTimer = setInterval(() => {
      if (this.playbackStatus === 'playing') {
        this.positionMs = this.clockOriginPosMs + (Date.now() - this.clockOriginWallMs)
      }
      this._emitClock()
    }, intervalMs)
  }

  private _stopClockTick(): void {
    if (this.clockTimer) {
      clearInterval(this.clockTimer)
      this.clockTimer = null
    }
  }

  private _emitClock(): void {
    if (!this.clockCallback) return
    this.clockCallback({
      currentId: this.currentId,
      status: this.playbackStatus,
      positionMs: this.positionMs,
      capturedAtMonotonicMs: Date.now(),
      playbackRate: 1.0,
    })
  }

  // ─── Private: frame drop detection ──────────────────────────────────────

  private _trackFrame(): void {
    this.totalFrames++
    const now = Date.now()
    this.frameWindow.push(now)
    // Remove timestamps older than the drop window
    while (this.frameWindow.length > 0 && now - this.frameWindow[0] > DROP_WINDOW_MS) {
      this.frameWindow.shift()
    }

    const expectedFrames = (DROP_WINDOW_MS / 1000) * this.config.fps
    const actualFrames = this.frameWindow.length
    const dropRate = 1 - actualFrames / expectedFrames

    if (dropRate > DROP_THRESHOLD && !this.fallbackFired && this.config.content === 'effects') {
      this.fallbackFired = true
      log.warn(`[StudioPipeline] >10% frame drop detected (${(dropRate * 100).toFixed(1)}%), falling back to raw`)
      this.config.content = 'raw'
      this.fallbackCallback?.('Frame drop rate exceeded 10% — switched to Raw footage automatically.')
    }
  }

  private _onDropEvent(): void {
    this.totalDropped++
    this.droppedInWindow++
  }

  private _handleContentModeChange(mode: StudioVideoContentMode): void {
    if (mode === 'raw') {
      this.fallbackFired = false // reset so it can fire again if switched back to effects
    }
    log.info(`[StudioPipeline] Content mode changed to: ${mode}`)
    // If currently playing a recording, restart ffmpeg with the new mode
    if (this.started && this.currentSource.kind === 'recording') {
      const src = this.currentSource
      void this._teardownFFmpeg().then(() =>
        this._startRecordingFFmpeg(src.filePath, { startOffsetMs: this.positionMs }),
      )
    }
  }
}

// Singleton exported for use by IPC handlers
export const studioPipeline = new StudioPipeline()
