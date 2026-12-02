/**
 * LoopbackPreviewServer — M2-C
 *
 * Serves MJPEG preview taps on 127.0.0.1 with an ephemeral port and
 * per-session auth token. Zero video frames cross Electron IPC.
 *
 * Endpoints:
 *   GET /preview.mjpg?token=<TOKEN>  — 1080p full-quality tap
 *   GET /hud.mjpg?token=<TOKEN>      — low-res ~360p tap for the HUD
 *
 * Both taps pause when no windows are connected (saves CPU).
 * The auth token is regenerated on each start() call.
 */

import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import log from 'electron-log/main'
import { getFFmpegPath } from '../../lib/utils'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

type FramePusher = (jpegBuf: Buffer) => void

interface StreamClient {
  res: http.ServerResponse
  alive: boolean
}

const BOUNDARY = 'studioframe'
const CONTENT_TYPE_MULTIPART = `multipart/x-mixed-replace;boundary=${BOUNDARY}`
const HUD_WIDTH = 640
const HUD_HEIGHT = 360
const JPEG_QUALITY_PREVIEW = 85
const JPEG_QUALITY_HUD = 70

export class LoopbackPreviewServer extends EventEmitter {
  private server: http.Server | null = null
  private token = ''
  private port = 0

  // Frame buffers (last JPEG for each tap)
  private lastPreviewJpeg: Buffer | null = null
  private lastHudJpeg: Buffer | null = null

  // Connected clients
  private previewClients: Set<StreamClient> = new Set()
  private hudClients: Set<StreamClient> = new Set()
  private previewTapActive = true
  private hudTapActive = true

  // FFmpeg RGBA→JPEG converter for preview
  private previewConverterProcess: ChildProcessWithoutNullStreams | null = null
  private hudConverterProcess: ChildProcessWithoutNullStreams | null = null

  private rawWidth = 1920
  private rawHeight = 1080

  public setPreviewTapActive(active: boolean): void {
    this.previewTapActive = active
  }

  public setHudTapActive(active: boolean): void {
    this.hudTapActive = active
  }

  public isPreviewTapActive(): boolean {
    return this.previewTapActive
  }

  public isHudTapActive(): boolean {
    return this.hudTapActive
  }

  public getPreviewUrl(): string {
    return `http://127.0.0.1:${this.port}/preview.mjpg?token=${this.token}`
  }

  public getHudUrl(): string {
    return `http://127.0.0.1:${this.port}/hud.mjpg?token=${this.token}`
  }

  public getToken(): string {
    return this.token
  }

  public getPort(): number {
    return this.port
  }

  /**
   * Start the HTTP server on an ephemeral port.
   * Rotates the auth token on each call.
   */
  public async start(opts?: { width?: number; height?: number }): Promise<{ previewUrl: string; hudUrl: string }> {
    if (this.server) {
      return { previewUrl: this.getPreviewUrl(), hudUrl: this.getHudUrl() }
    }

    this.rawWidth = opts?.width ?? 1920
    this.rawHeight = opts?.height ?? 1080
    this.token = randomBytes(24).toString('hex')

    this.server = http.createServer((req, res) => this._handleRequest(req, res))

    await new Promise<void>((resolve, reject) => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address()
        if (addr && typeof addr === 'object') {
          this.port = addr.port
          log.info(`[LoopbackPreviewServer] Listening on 127.0.0.1:${this.port}`)
          resolve()
        } else {
          reject(new Error('Could not bind loopback server'))
        }
      })
      this.server!.on('error', reject)
    })

    return { previewUrl: this.getPreviewUrl(), hudUrl: this.getHudUrl() }
  }

  public async stop(): Promise<void> {
    this._teardownConverters()
    if (this.server) {
      for (const client of [...this.previewClients, ...this.hudClients]) {
        try {
          client.alive = false
          client.res.destroy()
        } catch {
          // ignore
        }
      }
      this.previewClients.clear()
      this.hudClients.clear()
      if (typeof this.server.closeAllConnections === 'function') {
        this.server.closeAllConnections()
      }
      await new Promise<void>((resolve) => this.server!.close(() => resolve()))
      this.server = null
      this.port = 0
      log.info('[LoopbackPreviewServer] Server stopped')
    }
  }

  /**
   * Push a raw RGBA frame into both tap streams.
   * Called by StudioPipeline on every rendered frame.
   * This runs entirely in the main process — no IPC.
   */
  public pushRawFrame(rgbaBuffer: Buffer, width: number, height: number): void {
    const hasPreviewClients = this.previewTapActive && this.previewClients.size > 0
    const hasHudClients = this.hudTapActive && this.hudClients.size > 0

    if (!hasPreviewClients && !hasHudClients) return

    // Convert RGBA → JPEG via FFmpeg pipe (lazy-init)
    if (hasPreviewClients) {
      const proc = this._getOrCreatePreviewConverter(width, height)
      if (proc.stdin.writable) {
        proc.stdin.write(rgbaBuffer)
      }
    }

    if (hasHudClients) {
      const proc = this._getOrCreateHudConverter(width, height)
      if (proc.stdin.writable) {
        proc.stdin.write(rgbaBuffer)
      }
    }
  }

  // ─── Private: HTTP handler ───────────────────────────────────────────────

  private _handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' })
      res.end('Method Not Allowed')
      return
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`)
    const reqToken = url.searchParams.get('token')

    // Validate auth token (constant-time compare not needed for local-only endpoint)
    if (!reqToken || reqToken !== this.token) {
      res.writeHead(401, { 'Content-Type': 'text/plain' })
      res.end('Unauthorized')
      return
    }

    if (url.pathname === '/preview.mjpg') {
      this._startMjpegStream(res, this.previewClients, this.previewTapActive ? this.lastPreviewJpeg : null)
    } else if (url.pathname === '/hud.mjpg') {
      this._startMjpegStream(res, this.hudClients, this.hudTapActive ? this.lastHudJpeg : null)
    } else {
      res.writeHead(404)
      res.end()
    }
  }

  private _startMjpegStream(res: http.ServerResponse, clients: Set<StreamClient>, lastFrame: Buffer | null): void {
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPE_MULTIPART,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'keep-alive',
    })
    res.flushHeaders()

    const client: StreamClient = { res, alive: true }
    clients.add(client)

    // Send last known frame immediately so the client doesn't see a blank image
    if (lastFrame) {
      this._writeJpegToClient(client, lastFrame)
    }

    res.on('close', () => {
      client.alive = false
      clients.delete(client)
      log.debug(`[LoopbackPreviewServer] Client disconnected (${clients.size} remaining)`)
    })
  }

  private _writeJpegToClient(client: StreamClient, jpegBuf: Buffer): void {
    if (!client.alive) return
    try {
      const header =
        `--${BOUNDARY}\r\n` + `Content-Type: image/jpeg\r\n` + `Content-Length: ${jpegBuf.length}\r\n` + `\r\n`
      client.res.write(header)
      client.res.write(jpegBuf)
      client.res.write('\r\n')
    } catch {
      client.alive = false
    }
  }

  private _broadcastJpeg(clients: Set<StreamClient>, jpegBuf: Buffer): void {
    for (const client of clients) {
      this._writeJpegToClient(client, jpegBuf)
    }
    // Prune dead clients
    for (const client of clients) {
      if (!client.alive) clients.delete(client)
    }
  }

  // ─── Private: FFmpeg RGBA→JPEG converters ───────────────────────────────

  private _getOrCreatePreviewConverter(width: number, height: number): ChildProcessWithoutNullStreams {
    if (this.previewConverterProcess) return this.previewConverterProcess
    const proc = this._spawnConverter(width, height, width, height, JPEG_QUALITY_PREVIEW)
    this.previewConverterProcess = proc
    this._wireConverterOutput(proc, (jpeg) => {
      this.lastPreviewJpeg = jpeg
      this._broadcastJpeg(this.previewClients, jpeg)
    })
    return proc
  }

  private _getOrCreateHudConverter(width: number, height: number): ChildProcessWithoutNullStreams {
    if (this.hudConverterProcess) return this.hudConverterProcess
    const proc = this._spawnConverter(width, height, HUD_WIDTH, HUD_HEIGHT, JPEG_QUALITY_HUD)
    this.hudConverterProcess = proc
    this._wireConverterOutput(proc, (jpeg) => {
      this.lastHudJpeg = jpeg
      this._broadcastJpeg(this.hudClients, jpeg)
    })
    return proc
  }

  private _spawnConverter(
    inW: number,
    inH: number,
    outW: number,
    outH: number,
    quality: number,
  ): ChildProcessWithoutNullStreams {
    const ffmpeg = getFFmpegPath()
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-pixel_format',
      'rgba',
      '-video_size',
      `${inW}x${inH}`,
      '-framerate',
      '30',
      '-i',
      'pipe:0',
      '-vf',
      `scale=${outW}:${outH}`,
      '-vcodec',
      'mjpeg',
      '-q:v',
      String(Math.round(31 - (quality / 100) * 30)), // FFmpeg q scale is inverted
      '-f',
      'mjpeg',
      'pipe:1',
    ]
    const proc = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    proc.on('error', (err) => log.error(`[LoopbackPreviewServer] Converter error: ${err.message}`))
    proc.on('close', (code) => {
      if (code !== 0) log.warn(`[LoopbackPreviewServer] Converter exited code=${code}`)
    })
    return proc
  }

  private _wireConverterOutput(proc: ChildProcessWithoutNullStreams, onJpeg: FramePusher): void {
    // MJPEG frames are delimited by JPEG SOI (FFD8) and EOI (FFD9)
    let pending = Buffer.alloc(0)

    proc.stdout.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      // Extract complete JPEG frames
      let start = 0
      for (;;) {
        // Find SOI
        const soi = pending.indexOf(Buffer.from([0xff, 0xd8]), start)
        if (soi === -1) break
        // Find EOI after SOI
        const eoi = pending.indexOf(Buffer.from([0xff, 0xd9]), soi + 2)
        if (eoi === -1) break
        const frame = pending.subarray(soi, eoi + 2)
        onJpeg(frame)
        start = eoi + 2
      }
      // Keep only the remaining partial data
      if (start > 0) {
        pending = pending.subarray(start)
      }
      // Guard against buffer growing unboundedly (> 2 frames worth)
      const maxBuf = this.rawWidth * this.rawHeight * 4 * 2
      if (pending.length > maxBuf) {
        pending = pending.subarray(pending.length - maxBuf)
      }
    })

    proc.stderr.on('data', (d: Buffer) => {
      log.debug(`[LoopbackPreviewServer][ffmpeg] ${d.toString().trim()}`)
    })
  }

  private _teardownConverters(): void {
    for (const proc of [this.previewConverterProcess, this.hudConverterProcess]) {
      if (proc) {
        proc.stdout.destroy()
        proc.stdin.destroy()
        proc.kill('SIGTERM')
      }
    }
    this.previewConverterProcess = null
    this.hudConverterProcess = null
  }
}

// Singleton
export const loopbackPreviewServer = new LoopbackPreviewServer()
