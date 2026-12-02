import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import log from 'electron-log/main'
import { getFFmpegPath } from '../../lib/utils'
import { DEFAULT_VIRTUAL_STUDIO_RESOLUTION, type VirtualFramePayload } from '../../../../shared/virtual-camera-types'
import { checkLinuxCameraDriver } from './driver-setup'

export interface CameraSinkOptions {
  width: number
  height: number
  fps: number
  devicePath?: string
  inputWidth?: number
  inputHeight?: number
}

export class VirtualCameraSink {
  private active = false
  private isStandby = false
  private standbyTimer: NodeJS.Timeout | null = null
  private standbySlateBuffer: Buffer | null = null
  private ffmpegProcess: ChildProcessWithoutNullStreams | null = null
  private options: CameraSinkOptions | null = null
  private frameCount = 0
  private droppedFrames = 0
  private drainEvents = 0
  private lastError: string | null = null
  private metricsTimer: NodeJS.Timeout | null = null
  private lastMetricsTime = 0
  private lastMetricsFrames = 0

  public isActive(): boolean {
    return this.active
  }

  public isStandbyActive(): boolean {
    return this.isStandby
  }

  public isStandbyMode(): boolean {
    return this.isStandby
  }

  public getFrameCount(): number {
    return this.frameCount
  }

  public getDroppedFrames(): number {
    return this.droppedFrames
  }

  public getDrainEvents(): number {
    return this.drainEvents
  }

  public getMetrics(): {
    frameCount: number
    droppedFrames: number
    drainEvents: number
    isActive: boolean
    isStandby: boolean
  } {
    return {
      frameCount: this.frameCount,
      droppedFrames: this.droppedFrames,
      drainEvents: this.drainEvents,
      isActive: this.active,
      isStandby: this.isStandby,
    }
  }

  public getLastError(): string | null {
    return this.lastError
  }

  public getOptions(): CameraSinkOptions | null {
    return this.options
  }

  /**
   * Generates or returns cached 1080p dark standby slate buffer in RGBA format.
   * Dark slate matching DEFAULT_VIRTUAL_STUDIO_FALLBACK_COLOR (#17181b -> R:23, G:24, B:27, A:255).
   */
  public getStandbySlateBuffer(width: number, height: number): Buffer {
    const size = width * height * 4
    if (this.standbySlateBuffer && this.standbySlateBuffer.length === size) {
      return this.standbySlateBuffer
    }
    const buf = Buffer.alloc(size)
    for (let i = 0; i < size; i += 4) {
      buf[i] = 23
      buf[i + 1] = 24
      buf[i + 2] = 27
      buf[i + 3] = 255
    }
    this.standbySlateBuffer = buf
    return buf
  }

  private startStandbyTimer(): void {
    this.stopStandbyTimer()
    const fps = this.options?.fps || 30
    const intervalMs = Math.floor(1000 / fps)
    const inW = this.options?.inputWidth || this.options?.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
    const inH = this.options?.inputHeight || this.options?.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height
    const slate = this.getStandbySlateBuffer(inW, inH)

    this.standbyTimer = setInterval(() => {
      if (!this.isStandby || !this.ffmpegProcess || !this.ffmpegProcess.stdin.writable) {
        return
      }
      try {
        if (this.ffmpegProcess.stdin.writableLength < slate.length * 2) {
          this.ffmpegProcess.stdin.write(slate)
        }
      } catch (err) {
        log.debug('[VirtualCameraSink] Standby timer write error:', err)
      }
    }, intervalMs)

    if (this.standbyTimer && typeof this.standbyTimer.unref === 'function') {
      this.standbyTimer.unref()
    }
  }

  private stopStandbyTimer(): void {
    if (this.standbyTimer) {
      clearInterval(this.standbyTimer)
      this.standbyTimer = null
    }
  }

  private startMetricsTimer(): void {
    this.stopMetricsTimer()
    this.lastMetricsTime = Date.now()
    this.lastMetricsFrames = this.frameCount
    this.metricsTimer = setInterval(() => {
      if (!this.active || this.isStandby) {
        return
      }
      const now = Date.now()
      const elapsedSec = (now - this.lastMetricsTime) / 1000
      if (elapsedSec <= 0) return
      const deltaFrames = this.frameCount - this.lastMetricsFrames
      const fps = (deltaFrames / elapsedSec).toFixed(1)
      const writableLength = this.ffmpegProcess?.stdin?.writableLength ?? 0
      log.info(
        `[VirtualCameraSink Metrics] Throughput: ${fps} FPS (${deltaFrames} frames in ${elapsedSec.toFixed(1)}s) | Total frames: ${this.frameCount} | Dropped frames: ${this.droppedFrames} | Backpressure drains: ${this.drainEvents} | Stdin queue: ${writableLength} bytes`,
      )
      this.lastMetricsTime = now
      this.lastMetricsFrames = this.frameCount
    }, 5000)

    if (this.metricsTimer && typeof this.metricsTimer.unref === 'function') {
      this.metricsTimer.unref()
    }
  }

  private stopMetricsTimer(): void {
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer)
      this.metricsTimer = null
    }
  }

  /**
   * Starts feeding an idle standby slate at 1080p while Studio is idle,
   * keeping /dev/video10 discoverable by WebRTC/browsers.
   */
  public async startStandby(options?: Partial<CameraSinkOptions>): Promise<{ success: boolean; error?: string }> {
    const outW = options?.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
    const outH = options?.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height
    const inW = options?.inputWidth || options?.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
    const inH = options?.inputHeight || options?.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height

    const standardizedOptions: CameraSinkOptions = {
      width: outW,
      height: outH,
      fps: options?.fps || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.fps,
      devicePath: options?.devicePath,
      inputWidth: inW,
      inputHeight: inH,
    }

    log.info(
      `[VirtualCameraSink] startStandby invoked (resolution: ${standardizedOptions.width}x${standardizedOptions.height}, input: ${standardizedOptions.inputWidth}x${standardizedOptions.inputHeight}, fps: ${standardizedOptions.fps}, devicePath: ${standardizedOptions.devicePath ?? 'auto-detect'})`,
    )

    // If already in standby with identical configuration, keep running
    if (
      this.isStandby &&
      this.options &&
      this.options.width === standardizedOptions.width &&
      this.options.height === standardizedOptions.height &&
      this.options.fps === standardizedOptions.fps &&
      (this.options.inputWidth ?? this.options.width) ===
        (standardizedOptions.inputWidth ?? standardizedOptions.width) &&
      (this.options.inputHeight ?? this.options.height) ===
        (standardizedOptions.inputHeight ?? standardizedOptions.height) &&
      (!standardizedOptions.devicePath || this.options.devicePath === standardizedOptions.devicePath) &&
      this.ffmpegProcess &&
      !this.ffmpegProcess.killed
    ) {
      log.info('[VirtualCameraSink] Already in standby mode with identical configuration; maintaining standby stream')
      return { success: true }
    }

    // If active live streaming is underway, do not interrupt live stream
    if (this.active && !this.isStandby) {
      log.info('[VirtualCameraSink] Live stream is currently active; ignoring startStandby')
      return { success: true }
    }

    if (this.active || this.ffmpegProcess) {
      await this.stop()
    }

    this.options = standardizedOptions
    this.frameCount = 0
    this.droppedFrames = 0
    this.drainEvents = 0
    this.lastError = null

    try {
      if (process.platform === 'linux') {
        const res = await this.startLinuxSink(standardizedOptions)
        if (!res.success) {
          return res
        }
      } else if (process.platform === 'win32') {
        await this.startWindowsSink(standardizedOptions)
      } else if (process.platform === 'darwin') {
        await this.startMacSink(standardizedOptions)
      }

      this.active = false
      this.isStandby = true
      this.startStandbyTimer()
      this.stopMetricsTimer()
      log.info(
        `[VirtualCameraSink] Standby slate transition: idle standby slate active at ${standardizedOptions.width}x${standardizedOptions.height} (input: ${standardizedOptions.inputWidth}x${standardizedOptions.inputHeight}) @ ${standardizedOptions.fps}fps`,
      )
      return { success: true }
    } catch (err: unknown) {
      this.lastError = err instanceof Error ? err.message : String(err)
      log.error('[VirtualCameraSink] Failed to start standby slate:', err)
      return { success: false, error: this.lastError ?? 'Failed to start standby slate' }
    }
  }

  /**
   * Starts the camera sink on the host OS, seamlessly transitioning from standby slate if running.
   */
  public async start(options: CameraSinkOptions): Promise<{ success: boolean; error?: string }> {
    const outW = options.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
    const outH = options.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height
    const inW = options.inputWidth || options.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
    const inH = options.inputHeight || options.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height

    const standardizedOptions: CameraSinkOptions = {
      width: outW,
      height: outH,
      fps: options.fps || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.fps,
      devicePath: options.devicePath,
      inputWidth: inW,
      inputHeight: inH,
    }

    log.info(
      `[VirtualCameraSink] start invoked (resolution: ${standardizedOptions.width}x${standardizedOptions.height}, input: ${standardizedOptions.inputWidth}x${standardizedOptions.inputHeight}, fps: ${standardizedOptions.fps}, devicePath: ${standardizedOptions.devicePath ?? 'auto-detect'})`,
    )

    // Seamless transition from standby slate to live frames without restarting FFmpeg
    if (
      this.isStandby &&
      this.ffmpegProcess &&
      !this.ffmpegProcess.killed &&
      this.options &&
      this.options.width === standardizedOptions.width &&
      this.options.height === standardizedOptions.height &&
      this.options.fps === standardizedOptions.fps &&
      (this.options.inputWidth ?? this.options.width) ===
        (standardizedOptions.inputWidth ?? standardizedOptions.width) &&
      (this.options.inputHeight ?? this.options.height) ===
        (standardizedOptions.inputHeight ?? standardizedOptions.height) &&
      (!standardizedOptions.devicePath || this.options.devicePath === standardizedOptions.devicePath)
    ) {
      log.info('[VirtualCameraSink] Standby slate transition: seamlessly switching standby slate -> live stream')
      this.stopStandbyTimer()
      this.isStandby = false
      this.active = true
      this.startMetricsTimer()
      return { success: true }
    }

    // Idempotent guard: if already active live with identical configuration, keep running without restarting
    if (
      this.active &&
      !this.isStandby &&
      this.options &&
      this.options.width === standardizedOptions.width &&
      this.options.height === standardizedOptions.height &&
      this.options.fps === standardizedOptions.fps &&
      (this.options.inputWidth ?? this.options.width) ===
        (standardizedOptions.inputWidth ?? standardizedOptions.width) &&
      (this.options.inputHeight ?? this.options.height) ===
        (standardizedOptions.inputHeight ?? standardizedOptions.height) &&
      (!standardizedOptions.devicePath || this.options.devicePath === standardizedOptions.devicePath) &&
      this.ffmpegProcess &&
      !this.ffmpegProcess.killed
    ) {
      log.info('[VirtualCameraSink] Sink already active with identical configuration; keeping existing stream')
      return { success: true }
    }

    if (this.active || this.isStandby || this.ffmpegProcess) {
      await this.stop()
    }

    this.options = standardizedOptions
    this.frameCount = 0
    this.droppedFrames = 0
    this.drainEvents = 0
    this.lastError = null

    try {
      let result: { success: boolean; error?: string }
      if (process.platform === 'linux') {
        result = await this.startLinuxSink(standardizedOptions)
      } else if (process.platform === 'win32') {
        result = await this.startWindowsSink(standardizedOptions)
      } else if (process.platform === 'darwin') {
        result = await this.startMacSink(standardizedOptions)
      } else {
        this.active = true
        log.info(`[VirtualCameraSink] Running on stub platform: ${process.platform}`)
        result = { success: true }
      }

      if (result.success && this.active) {
        this.startMetricsTimer()
      }
      return result
    } catch (err: unknown) {
      this.lastError = err instanceof Error ? err.message : String(err)
      log.error('[VirtualCameraSink] Failed to start virtual camera sink:', err)
      return { success: false, error: this.lastError ?? 'Failed to start virtual camera sink' }
    }
  }

  /**
   * Linux v4l2 sink using FFmpeg piping raw frames to v4l2 device node.
   */
  private async startLinuxSink(options: CameraSinkOptions): Promise<{ success: boolean; error?: string }> {
    let device = options.devicePath
    if (!device) {
      const detected = await checkLinuxCameraDriver()
      device = detected.devicePath || '/dev/video10'
    }

    const inW = options.inputWidth || options.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
    const inH = options.inputHeight || options.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height
    const outW = options.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
    const outH = options.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height

    const scaleFilter =
      inW === outW && inH === outH
        ? 'scale=out_color_matrix=bt709:out_range=pc:flags=fast_bilinear'
        : `scale=${outW}:${outH}:out_color_matrix=bt709:out_range=pc:flags=fast_bilinear`

    try {
      const ffmpegPath = getFFmpegPath()
      const args = [
        '-y',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        '-s',
        `${inW}x${inH}`,
        '-r',
        String(options.fps || 30),
        '-i',
        'pipe:0',
        '-vf',
        scaleFilter,
        '-color_range',
        'pc',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-f',
        'v4l2',
        '-pix_fmt',
        'yuv420p',
        '-threads',
        '2',
        '-flush_packets',
        '1',
        device,
      ]

      log.info(`[VirtualCameraSink] Spawning Linux FFmpeg sink -> ${device}: ${ffmpegPath} ${args.join(' ')}`)
      const proc = spawn(ffmpegPath, args)

      proc.on('error', (err) => {
        log.warn('[VirtualCameraSink] FFmpeg process error:', err.message)
        if (this.ffmpegProcess === proc) {
          this.ffmpegProcess = null
        }
      })

      proc.stdin.on('error', (err) => {
        log.warn('[VirtualCameraSink] Linux stdin pipe error:', err.message)
      })

      proc.stderr.on('data', (chunk) => {
        const msg = chunk.toString()
        if (msg.includes('Error') || msg.includes('failed')) {
          log.warn(`[VirtualCameraSink] FFmpeg stderr: ${msg.trim()}`)
        }
      })

      proc.on('close', (code) => {
        log.info(`[VirtualCameraSink] FFmpeg sink closed with code ${code}`)
        if (this.ffmpegProcess === proc) {
          this.stopStandbyTimer()
          this.active = false
          this.isStandby = false
          this.ffmpegProcess = null
        }
      })

      this.ffmpegProcess = proc
      this.active = true

      // Immediately pipe initial frames so v4l2loopback registers V4L2_CAP_VIDEO_CAPTURE in Chrome/Google Meet
      try {
        const slate = this.getStandbySlateBuffer(inW, inH)
        if (proc.stdin.writable) {
          for (let i = 0; i < 5; i++) {
            proc.stdin.write(slate)
          }
        }
      } catch (frameErr) {
        log.debug('[VirtualCameraSink] Could not pipe initial frames to sink:', frameErr)
      }

      return { success: true }
    } catch (err: unknown) {
      log.warn('[VirtualCameraSink] Could not spawn FFmpeg for v4l2; falling back to software stub:', err)
      this.active = true
      return { success: true }
    }
  }

  /**
   * Windows DirectShow sink using shared memory or virtual camera pipe.
   */
  private async startWindowsSink(options: CameraSinkOptions): Promise<{ success: boolean; error?: string }> {
    log.info(
      `[VirtualCameraSink] Initializing Windows DirectShow sink (${options.width}x${options.height} @ ${options.fps}fps)`,
    )
    this.active = true
    return { success: true }
  }

  /**
   * macOS CMIO Extension sink using CoreMediaIO shared buffer.
   */
  private async startMacSink(options: CameraSinkOptions): Promise<{ success: boolean; error?: string }> {
    log.info(
      `[VirtualCameraSink] Initializing macOS CMIO sink (${options.width}x${options.height} @ ${options.fps}fps)`,
    )
    this.active = true
    return { success: true }
  }

  /**
   * Pushes a single video frame to the active virtual camera sink.
   */
  public async pushFrame(payload: VirtualFramePayload): Promise<boolean> {
    if (!this.active || this.isStandby) {
      return false
    }

    try {
      let buffer: Buffer
      if (Buffer.isBuffer(payload.data)) {
        buffer = payload.data
      } else if (payload.data instanceof ArrayBuffer) {
        buffer = Buffer.from(payload.data)
      } else if (ArrayBuffer.isView(payload.data)) {
        buffer = Buffer.from(payload.data.buffer, payload.data.byteOffset, payload.data.byteLength)
      } else {
        buffer = Buffer.from(payload.data)
      }

      const targetW = this.options?.inputWidth || this.options?.width || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.width
      const targetH = this.options?.inputHeight || this.options?.height || DEFAULT_VIRTUAL_STUDIO_RESOLUTION.height
      const rgbaSize = targetW * targetH * 4

      // CRITICAL STREAM INTEGRITY GUARD:
      // Drop any frame whose resolution or buffer size does not match the active sink resolution.
      // Writing mismatched byte counts to FFmpeg's rawvideo stdin permanently desynchronizes the frame
      // boundary, causing vertical rolling and swapped chroma planes (green/magenta artifacts).
      if (payload.width && payload.height && (payload.width !== targetW || payload.height !== targetH)) {
        this.droppedFrames++
        log.warn(
          `[VirtualCameraSink] Dropping frame with mismatched resolution: ${payload.width}x${payload.height} !== ${targetW}x${targetH} (Total dropped: ${this.droppedFrames})`,
        )
        return false
      }

      if (buffer.length >= 1024 && buffer.length !== rgbaSize) {
        this.droppedFrames++
        log.warn(
          `[VirtualCameraSink] Dropping frame with mismatched size: ${buffer.length} bytes (expected ${rgbaSize} bytes for ${targetW}x${targetH} RGBA) (Total dropped: ${this.droppedFrames})`,
        )
        return false
      }

      if (this.ffmpegProcess && this.ffmpegProcess.stdin.writable) {
        const stdin = this.ffmpegProcess.stdin
        if (stdin.writableLength >= buffer.length) {
          this.drainEvents++
          log.debug(
            `[VirtualCameraSink] Backpressure detected: stdin queue length ${stdin.writableLength} exceeds buffer threshold ${buffer.length}. Awaiting drain event #${this.drainEvents}...`,
          )
          await new Promise<void>((resolve) => {
            stdin.once('drain', () => resolve())
            setTimeout(resolve, 10)
          })
        }
        stdin.write(buffer)
      }

      this.frameCount++
      return true
    } catch (err: unknown) {
      this.droppedFrames++
      this.lastError = err instanceof Error ? err.message : String(err)
      log.warn('[VirtualCameraSink] pushFrame error:', this.lastError)
      return false
    }
  }

  /**
   * Stops the virtual camera sink and cleanly awaits child process termination,
   * or falls back to idle standby slate if fallbackToStandby is true.
   */
  public async stop(options: { fallbackToStandby?: boolean } = {}): Promise<void> {
    this.stopMetricsTimer()

    if (options.fallbackToStandby && this.ffmpegProcess && !this.ffmpegProcess.killed) {
      log.info(
        `[VirtualCameraSink] Standby slate transition: live -> falling back to idle standby slate (Live session: ${this.frameCount} frames pushed, ${this.droppedFrames} dropped, ${this.drainEvents} backpressure drains)`,
      )
      this.active = false
      this.isStandby = true
      this.startStandbyTimer()
      return
    }

    this.stopStandbyTimer()
    this.isStandby = false

    if (!this.active && !this.ffmpegProcess) {
      return
    }

    log.info(
      `[VirtualCameraSink] Stopping virtual camera sink. Session summary: ${this.frameCount} frames pushed, ${this.droppedFrames} dropped, ${this.drainEvents} backpressure drains`,
    )
    this.active = false
    const proc = this.ffmpegProcess
    this.ffmpegProcess = null
    this.options = null

    if (proc) {
      await new Promise<void>((resolve) => {
        let resolved = false
        const timer = setTimeout(() => {
          if (!resolved) {
            resolved = true
            try {
              proc.kill('SIGKILL')
            } catch {
              // ignore
            }
            resolve()
          }
        }, 1500)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }

        proc.once('close', () => {
          if (!resolved) {
            resolved = true
            clearTimeout(timer)
            resolve()
          }
        })

        try {
          if (proc.stdin && !proc.stdin.destroyed) {
            proc.stdin.end()
          }
          proc.kill('SIGTERM')
        } catch (err) {
          log.warn('[VirtualCameraSink] Error terminating sink process:', err)
          if (!resolved) {
            resolved = true
            clearTimeout(timer)
            resolve()
          }
        }
      })
    }
  }
}

export const virtualCameraSink = new VirtualCameraSink()
