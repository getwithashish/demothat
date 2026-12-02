import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { app, BrowserWindow, dialog } from 'electron'
import log from 'electron-log/main'
import {
  SUPPORTED_STUDIO_VIDEO_EXTENSIONS,
  type MediaIngestJob,
  type MediaIngestResult,
  type MediaIngestStage,
  type Recording,
} from '../../../../shared/virtual-studio-types'
import { parseAudioInfo, parseDuration } from '../../lib/audio-info'
import { getFFmpegPath } from '../../lib/utils'
import { parseVideoSize } from '../../lib/video-size'
import { appState } from '../../state'
import { progressPercentFromOutTime } from '../audio-extract'
import { studioStore, type StudioStore } from './studio-store'

const PROBE_TIMEOUT_MS = 15_000
const THUMBNAIL_TIMEOUT_MS = 30_000
const PROXY_TIMEOUT_MS = 5 * 60_000
const DEFAULT_MAX_CONCURRENT_TRANSCODES = 2

const SUPPORTED_EXT_SET = new Set<string>(SUPPORTED_STUDIO_VIDEO_EXTENSIONS)

export interface MediaProbeResult {
  durationMs: number
  hasAudio: boolean
  hasVideo: boolean
  width: number | null
  height: number | null
}

export interface IngestProgressListener {
  (job: MediaIngestJob): void
}

export interface MediaIngestDependencies {
  store?: StudioStore
  ffmpegPath?: string | (() => string)
  mediaDir?: string | (() => string)
  demothatDir?: string | (() => string)
  showOpenDialog?: (options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>
  getDialogParent?: () => BrowserWindow | undefined
  nowMs?: () => number
  maxConcurrentTranscodes?: number
}

export interface ImportMediaOptions {
  /** Skip copying if already inside userData/studio-media or ~/.demothat */
  preserveManagedPath?: boolean
  /** Optional display name override (e.g., for recorded sessions) */
  name?: string
  /** Optional .json cursor/edit metadata sidecar for recorded sessions */
  projectMetaPath?: string
  /** Optional synchronized webcam recording sidecar path */
  webcamVideoPath?: string
  /** Add imported clip directly to playlist (default false per R3.3: drag-only into playlist) */
  addToPlaylist?: boolean
  /** Wait for FFmpeg probe/thumbnail/proxy completion before resolving */
  awaitCompletion?: boolean
}

export interface StudioRecordingSessionInput {
  screenVideoPath: string
  metadataPath?: string
  webcamVideoPath?: string
  recordingStartTime?: number
  name?: string
  awaitCompletion?: boolean
}

export interface SignalStatsFrame {
  ptsTime: number
  yMin: number
  yLow: number
  yAvg: number
  yHigh: number
  yMax: number
}

interface InternalJobState {
  job: MediaIngestJob
  inFlightPromise: Promise<MediaIngestResult> | null
  lastResult: MediaIngestResult | null
}

export function isSupportedStudioVideoPath(filePath: string): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) return false
  const ext = path.extname(filePath).slice(1).toLowerCase()
  return SUPPORTED_EXT_SET.has(ext)
}

export function sanitizeMediaFileName(fileName: string): string {
  const cleaned = fileName
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 64)
    .replace(/[._-]+$/, '')
  return cleaned || 'clip'
}

export function parseDurationFromProgressOutput(stderr: string): number | null {
  const matches = [...stderr.matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)]
  const last = matches[matches.length - 1]
  if (!last) return null
  const seconds = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

export function parseSignalStatsFrames(stderr: string, ptsOffsetSec = 0): SignalStatsFrame[] {
  const frames: SignalStatsFrame[] = []
  let current: Partial<SignalStatsFrame> | null = null

  const flush = () => {
    if (!current || typeof current.ptsTime !== 'number' || !Number.isFinite(current.ptsTime)) return
    const yAvg = typeof current.yAvg === 'number' && Number.isFinite(current.yAvg) ? current.yAvg : 16
    const yMin = typeof current.yMin === 'number' && Number.isFinite(current.yMin) ? current.yMin : yAvg
    const yLow = typeof current.yLow === 'number' && Number.isFinite(current.yLow) ? current.yLow : yMin
    const yMax = typeof current.yMax === 'number' && Number.isFinite(current.yMax) ? current.yMax : yAvg
    const yHigh = typeof current.yHigh === 'number' && Number.isFinite(current.yHigh) ? current.yHigh : yMax
    frames.push({
      ptsTime: Math.max(0, current.ptsTime + ptsOffsetSec),
      yMin,
      yLow,
      yAvg,
      yHigh,
      yMax,
    })
  }

  for (const line of stderr.split('\n')) {
    const ptsMatch = line.match(/pts_time:([0-9]+(?:\.[0-9]+)?)/)
    if (ptsMatch) {
      flush()
      const ptsTime = Number(ptsMatch[1])
      current = Number.isFinite(ptsTime) ? { ptsTime } : null
      continue
    }
    if (!current) continue

    const minMatch = line.match(/signalstats\.YMIN=([0-9]+(?:\.[0-9]+)?)/)
    if (minMatch) {
      current.yMin = Number(minMatch[1])
      continue
    }
    const lowMatch = line.match(/signalstats\.YLOW=([0-9]+(?:\.[0-9]+)?)/)
    if (lowMatch) {
      current.yLow = Number(lowMatch[1])
      continue
    }
    const avgMatch = line.match(/signalstats\.YAVG=([0-9]+(?:\.[0-9]+)?)/)
    if (avgMatch) {
      current.yAvg = Number(avgMatch[1])
      continue
    }
    const highMatch = line.match(/signalstats\.YHIGH=([0-9]+(?:\.[0-9]+)?)/)
    if (highMatch) {
      current.yHigh = Number(highMatch[1])
      continue
    }
    const maxMatch = line.match(/signalstats\.YMAX=([0-9]+(?:\.[0-9]+)?)/)
    if (maxMatch) {
      current.yMax = Number(maxMatch[1])
    }
  }

  flush()
  return frames
}

export function isUsableThumbnailFrame(frame: SignalStatsFrame): boolean {
  const nonBlack = frame.yMax > 24
  const nonBlank = frame.yMax - frame.yMin >= 14 || frame.yHigh - frame.yLow >= 6
  return nonBlack && nonBlank
}

export function pickBestThumbnailTimestampSec(frames: SignalStatsFrame[], durationSec: number | null): number {
  const firstUsable = frames.find(isUsableThumbnailFrame)
  if (firstUsable) {
    return firstUsable.ptsTime
  }

  if (frames.length > 0) {
    let best = frames[0]
    let bestSpread = best.yMax - best.yMin
    for (let i = 1; i < frames.length; i++) {
      const candidate = frames[i]
      const spread = candidate.yMax - candidate.yMin
      if (spread > bestSpread || (spread === bestSpread && candidate.yAvg > best.yAvg)) {
        best = candidate
        bestSpread = spread
      }
    }
    return best.ptsTime
  }

  if (durationSec && durationSec > 0.2) {
    return Math.min(0.5, Number((durationSec * 0.25).toFixed(3)))
  }
  return 0
}

export function buildThumbnailAnalyzeArgs(
  filePath: string,
  durationSec: number | null,
  options: { startSec?: number; sampleFps?: number; maxDurationSec?: number; maxFrames?: number } = {},
): string[] {
  const startSec = options.startSec ?? 0
  if (startSec > 0) {
    const fps = options.sampleFps ?? 0.5
    const maxFrames = options.maxFrames ?? 24
    return [
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-ss',
      startSec.toFixed(3),
      '-i',
      filePath,
      '-frames:v',
      String(maxFrames),
      '-vf',
      `fps=${fps.toFixed(3)},scale=160:90:flags=fast_bilinear,signalstats,metadata=print`,
      '-an',
      '-sn',
      '-dn',
      '-f',
      'null',
      '-',
    ]
  }

  if (durationSec === null || durationSec <= 2.0) {
    return [
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-i',
      filePath,
      '-frames:v',
      String(options.maxFrames ?? 45),
      '-vf',
      'scale=160:90:flags=fast_bilinear,signalstats,metadata=print',
      '-an',
      '-sn',
      '-dn',
      '-f',
      'null',
      '-',
    ]
  }

  const maxDurationSec = options.maxDurationSec ?? 12
  const sampleFps = options.sampleFps ?? 4
  return [
    '-hide_banner',
    '-loglevel',
    'info',
    '-nostdin',
    '-t',
    String(maxDurationSec),
    '-i',
    filePath,
    '-vf',
    `fps=${sampleFps},scale=160:90:flags=fast_bilinear,signalstats,metadata=print`,
    '-an',
    '-sn',
    '-dn',
    '-f',
    'null',
    '-',
  ]
}

export function buildThumbnailExtractArgs(filePath: string, timestampSec: number, outputPath: string): string[] {
  const clamped = Math.max(0, timestampSec)
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-ss',
    clamped.toFixed(3),
    '-i',
    filePath,
    '-frames:v',
    '1',
    '-vf',
    "scale='min(640,iw)':-2",
    '-q:v',
    '3',
    '-an',
    '-sn',
    '-dn',
    outputPath,
  ]
}

export function buildHoverProxyArgs(filePath: string, outputPath: string, hasAudio: boolean): string[] {
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-threads',
    '0',
    '-i',
    filePath,
    '-map',
    '0:v:0',
  ]
  if (hasAudio) {
    args.push('-map', '0:a:0?')
  }
  args.push(
    '-vf',
    "scale='min(480,iw)':-2",
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'fastdecode',
    '-profile:v',
    'main',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '15',
    '-keyint_min',
    '15',
    '-sc_threshold',
    '0',
    '-crf',
    '26',
    '-maxrate',
    '900k',
    '-bufsize',
    '1800k',
  )
  if (hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000')
  } else {
    args.push('-an')
  }
  args.push('-sn', '-dn', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outputPath)
  return args
}

function normalizeForComparison(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSubPath(targetPath: string, baseDir: string): boolean {
  const normBase = normalizeForComparison(baseDir)
  const normTarget = normalizeForComparison(targetPath)
  const rel = path.relative(normBase, normTarget)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

async function isPathInsideManagedDirectory(targetPath: string, managedDirs: string[]): Promise<boolean> {
  for (const dir of managedDirs) {
    if (isSubPath(targetPath, dir)) return true
  }
  const realTarget = await fsp.realpath(targetPath).catch(() => null)
  if (!realTarget) return false
  for (const dir of managedDirs) {
    const realDir = await fsp.realpath(dir).catch(() => null)
    if (realDir && isSubPath(realTarget, realDir)) return true
  }
  return false
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  if (!filePath) return false
  try {
    const stat = await fsp.stat(filePath)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

function extractFFmpegErrorLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return lines[lines.length - 1] ?? ''
}

function formatDisplayName(sourcePath: string, overrideName?: string): string {
  if (overrideName && overrideName.trim().length > 0) {
    return overrideName.trim()
  }
  const stem = path.parse(sourcePath).name.trim()
  return stem || 'Untitled Recording'
}

class AsyncConcurrencyQueue {
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve)
      })
    }
    this.active += 1
    try {
      return await task()
    } finally {
      this.active -= 1
      const next = this.waiting.shift()
      next?.()
    }
  }
}

export class MediaIngestService {
  private readonly storeOverride?: StudioStore
  private readonly ffmpegPathOption?: string | (() => string)
  private readonly mediaDirOption?: string | (() => string)
  private readonly demothatDirOption?: string | (() => string)
  private readonly showOpenDialogOverride?: (
    options: Electron.OpenDialogOptions,
  ) => Promise<Electron.OpenDialogReturnValue>
  private readonly getDialogParentOverride?: () => BrowserWindow | undefined
  private readonly nowMs: () => number
  private readonly queue: AsyncConcurrencyQueue
  private readonly listeners = new Set<IngestProgressListener>()
  private readonly jobsByRecordingId = new Map<string, InternalJobState>()

  constructor(deps: MediaIngestDependencies = {}) {
    this.storeOverride = deps.store
    this.ffmpegPathOption = deps.ffmpegPath
    this.mediaDirOption = deps.mediaDir
    this.demothatDirOption = deps.demothatDir
    this.showOpenDialogOverride = deps.showOpenDialog
    this.getDialogParentOverride = deps.getDialogParent
    this.nowMs = deps.nowMs ?? (() => Date.now())
    this.queue = new AsyncConcurrencyQueue(
      Math.max(1, deps.maxConcurrentTranscodes ?? DEFAULT_MAX_CONCURRENT_TRANSCODES),
    )
  }

  private getStore(): StudioStore {
    return this.storeOverride ?? studioStore
  }

  private resolveFFmpegPath(): string {
    if (typeof this.ffmpegPathOption === 'function') return this.ffmpegPathOption()
    if (typeof this.ffmpegPathOption === 'string') return this.ffmpegPathOption
    return getFFmpegPath()
  }

  private resolveMediaDir(): string {
    if (typeof this.mediaDirOption === 'function') return this.mediaDirOption()
    if (typeof this.mediaDirOption === 'string') return this.mediaDirOption
    return path.join(app.getPath('userData'), 'studio-media')
  }

  private resolveDemothatDir(): string {
    if (typeof this.demothatDirOption === 'function') return this.demothatDirOption()
    if (typeof this.demothatDirOption === 'string') return this.demothatDirOption
    return path.join(process.env.HOME || process.env.USERPROFILE || '.', '.demothat')
  }

  private async openFileDialog(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
    if (this.showOpenDialogOverride) {
      return this.showOpenDialogOverride(options)
    }
    const parent =
      this.getDialogParentOverride?.() ?? BrowserWindow.getFocusedWindow() ?? appState.editorWin ?? undefined
    return parent && !parent.isDestroyed() ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
  }

  public subscribeIngestProgress(cb: IngestProgressListener): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  public getActiveIngestJobs(): MediaIngestJob[] {
    const active: MediaIngestJob[] = []
    for (const entry of this.jobsByRecordingId.values()) {
      if (entry.job.stage !== 'ready' && entry.job.stage !== 'failed') {
        active.push({ ...entry.job })
      }
    }
    return active
  }

  public async waitForIdle(): Promise<void> {
    for (;;) {
      const pending: Array<Promise<MediaIngestResult>> = []
      for (const entry of this.jobsByRecordingId.values()) {
        if (entry.inFlightPromise) {
          pending.push(entry.inFlightPromise)
        }
      }
      if (pending.length === 0) return
      await Promise.allSettled(pending)
    }
  }

  public async waitForJob(recordingId: string): Promise<MediaIngestResult | null> {
    const entry = this.jobsByRecordingId.get(recordingId)
    if (!entry) return null
    if (entry.inFlightPromise) {
      return entry.inFlightPromise
    }
    return entry.lastResult
  }

  private emitJobUpdate(job: MediaIngestJob): void {
    const snapshot = { ...job }
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (err) {
        log.warn('[MediaIngest] Progress listener threw:', err)
      }
    }
  }

  private updateJobStage(
    recordingId: string,
    stage: MediaIngestStage,
    progress: number,
    error?: string,
  ): MediaIngestJob {
    const entry = this.jobsByRecordingId.get(recordingId)
    const nextProgress = Math.max(0, Math.min(100, Math.round(progress)))
    if (entry) {
      entry.job = {
        ...entry.job,
        stage,
        progress: stage === 'failed' ? entry.job.progress : nextProgress,
        ...(error !== undefined ? { error } : { error: undefined }),
      }
      this.emitJobUpdate(entry.job)
      return entry.job
    }

    const fallbackJob: MediaIngestJob = {
      tempId: recordingId,
      fileName: recordingId,
      sourcePath: '',
      stage,
      progress: nextProgress,
      recordingId,
      ...(error !== undefined ? { error } : {}),
    }
    this.emitJobUpdate(fallbackJob)
    return fallbackJob
  }

  private runFFmpeg(
    args: string[],
    options: {
      timeoutMs: number
      onStdout?: (chunk: string) => void
      allowNonZeroExit?: boolean
    },
  ): Promise<{ code: number | null; stderr: string; stdout: string }> {
    const ffmpegPath = this.resolveFFmpegPath()
    return new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      let timedOut = false

      let proc
      try {
        proc = spawn(ffmpegPath, args)
      } catch (err) {
        reject(new Error(`Could not start FFmpeg: ${(err as Error).message}`))
        return
      }

      const timer = setTimeout(() => {
        timedOut = true
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore kill errors on already-closed processes
        }
      }, options.timeoutMs)

      proc.stdout?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString()
        stdout += text
        options.onStdout?.(text)
      })

      proc.stderr?.on('data', (chunk: Buffer | string) => {
        stderr += chunk.toString()
      })

      proc.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`FFmpeg process error: ${err.message}`))
      })

      proc.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (timedOut) {
          reject(new Error(`FFmpeg timed out after ${options.timeoutMs}ms`))
          return
        }
        if (code !== 0 && !options.allowNonZeroExit) {
          const detail = extractFFmpegErrorLine(stderr) || `exit code ${code}`
          reject(new Error(`FFmpeg failed: ${detail}`))
          return
        }
        resolve({ code, stderr, stdout })
      })
    })
  }

  public async probeMedia(filePath: string): Promise<MediaProbeResult> {
    const { stderr } = await this.runFFmpeg(['-hide_banner', '-nostdin', '-i', filePath], {
      timeoutMs: PROBE_TIMEOUT_MS,
      allowNonZeroExit: true,
    })

    const hasVideo = stderr.split('\n').some((line) => line.includes('Stream #') && line.includes('Video:'))
    if (!hasVideo) {
      const detail = extractFFmpegErrorLine(stderr)
      throw new Error(`File does not contain a playable video stream${detail ? `: ${detail}` : '.'}`)
    }

    const audioInfo = parseAudioInfo(stderr)
    const videoSize = parseVideoSize(stderr)

    let durationSec = audioInfo.durationSec
    if (durationSec === null) {
      try {
        const fallback = await this.runFFmpeg(
          ['-hide_banner', '-nostdin', '-i', filePath, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'],
          {
            timeoutMs: PROBE_TIMEOUT_MS,
            allowNonZeroExit: true,
          },
        )
        durationSec = parseDurationFromProgressOutput(fallback.stderr) ?? parseDuration(fallback.stderr)
      } catch (err) {
        log.warn('[MediaIngest] Packet-copy duration fallback failed:', err)
      }
    }

    return {
      durationMs: durationSec !== null && durationSec > 0 ? Math.round(durationSec * 1000) : 0,
      hasAudio: audioInfo.hasAudio,
      hasVideo: true,
      width: videoSize?.width ?? null,
      height: videoSize?.height ?? null,
    }
  }

  private async extractThumbnail(filePath: string, durationMs: number, thumbPath: string): Promise<string> {
    const durationSec = durationMs > 0 ? durationMs / 1000 : null
    await fsp.mkdir(path.dirname(thumbPath), { recursive: true })

    // Pass 1: Fast scan over first 2s (all frames up to 45) or first 12s at 4 fps
    let frames: SignalStatsFrame[] = []
    try {
      const pass1 = await this.runFFmpeg(buildThumbnailAnalyzeArgs(filePath, durationSec), {
        timeoutMs: THUMBNAIL_TIMEOUT_MS,
        allowNonZeroExit: true,
      })
      frames = parseSignalStatsFrames(pass1.stderr)
    } catch (err) {
      log.warn('[MediaIngest] Thumbnail signalstats pass 1 failed, falling back:', err)
    }

    let chosenSec: number
    const firstUsable = frames.find(isUsableThumbnailFrame)
    if (firstUsable) {
      chosenSec = firstUsable.ptsTime
    } else if (durationSec !== null && durationSec > 12) {
      // Extended-intro fallback beyond 12s
      const sampleFps = Math.max(0.2, Math.min(2, 16 / Math.max(1, durationSec - 12)))
      let pass2Frames: SignalStatsFrame[] = []
      try {
        const pass2 = await this.runFFmpeg(
          buildThumbnailAnalyzeArgs(filePath, durationSec, {
            startSec: 12,
            sampleFps,
            maxFrames: 24,
          }),
          {
            timeoutMs: THUMBNAIL_TIMEOUT_MS,
            allowNonZeroExit: true,
          },
        )
        pass2Frames = parseSignalStatsFrames(pass2.stderr, 12)
      } catch (err) {
        log.warn('[MediaIngest] Thumbnail signalstats pass 2 failed, falling back:', err)
      }
      chosenSec = pickBestThumbnailTimestampSec([...frames, ...pass2Frames], durationSec)
    } else {
      chosenSec = pickBestThumbnailTimestampSec(frames, durationSec)
    }

    const tempThumbPath = `${thumbPath}.tmp-${process.pid}-${Date.now()}.jpg`
    try {
      await this.runFFmpeg(buildThumbnailExtractArgs(filePath, chosenSec, tempThumbPath), {
        timeoutMs: THUMBNAIL_TIMEOUT_MS,
      })

      let valid = await fileExistsNonEmpty(tempThumbPath)
      if (!valid && chosenSec > 0) {
        await fsp.unlink(tempThumbPath).catch(() => {})
        await this.runFFmpeg(buildThumbnailExtractArgs(filePath, 0, tempThumbPath), {
          timeoutMs: THUMBNAIL_TIMEOUT_MS,
        })
        valid = await fileExistsNonEmpty(tempThumbPath)
      }
      if (!valid) {
        throw new Error('Thumbnail extraction produced an empty file.')
      }

      await fsp.rename(tempThumbPath, thumbPath)
      return thumbPath
    } finally {
      await fsp.unlink(tempThumbPath).catch(() => {})
    }
  }

  private async generateHoverProxy(
    recordingId: string,
    filePath: string,
    durationMs: number,
    hasAudio: boolean,
    proxyPath: string,
  ): Promise<string> {
    await fsp.mkdir(path.dirname(proxyPath), { recursive: true })
    const tempProxyPath = `${proxyPath}.tmp-${process.pid}-${Date.now()}.mp4`
    const durationSec = durationMs > 0 ? durationMs / 1000 : null
    let stdoutBuffer = ''
    let lastReportedProgress = 55

    try {
      await this.runFFmpeg(buildHoverProxyArgs(filePath, tempProxyPath, hasAudio), {
        timeoutMs: PROXY_TIMEOUT_MS,
        onStdout: (chunk) => {
          stdoutBuffer += chunk
          if (stdoutBuffer.length > 16_384) {
            stdoutBuffer = stdoutBuffer.slice(-8_192)
          }
          const pct = progressPercentFromOutTime(stdoutBuffer, durationSec)
          if (pct !== null) {
            const overall = Math.min(99, 55 + Math.round(pct * 0.44))
            if (overall > lastReportedProgress) {
              lastReportedProgress = overall
              this.updateJobStage(recordingId, 'proxy', overall)
            }
          }
        },
      })

      if (!(await fileExistsNonEmpty(tempProxyPath))) {
        throw new Error('Hover proxy transcode produced an empty file.')
      }

      await fsp.rename(tempProxyPath, proxyPath)
      return proxyPath
    } finally {
      await fsp.unlink(tempProxyPath).catch(() => {})
    }
  }

  private async validateCandidateFile(rawPath: string): Promise<{ resolvedPath: string } | { error: string }> {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
      return { error: 'Invalid file path.' }
    }
    const resolvedPath = path.resolve(rawPath)
    if (!isSupportedStudioVideoPath(resolvedPath)) {
      return {
        error: `Unsupported video format. Supported formats: ${SUPPORTED_STUDIO_VIDEO_EXTENSIONS.join(', ')}.`,
      }
    }
    try {
      const stat = await fsp.stat(resolvedPath)
      if (!stat.isFile()) {
        return { error: 'Selected path is not a regular file.' }
      }
      if (stat.size <= 0) {
        return { error: 'Selected video file is empty.' }
      }
    } catch (err) {
      return { error: `File cannot be accessed: ${(err as Error).message}` }
    }
    return { resolvedPath }
  }

  private async stageIntoManagedStorage(
    recordingId: string,
    sourcePath: string,
    preserveManagedPath: boolean,
  ): Promise<string> {
    const mediaDir = this.resolveMediaDir()
    const demothatDir = this.resolveDemothatDir()
    if (preserveManagedPath && (await isPathInsideManagedDirectory(sourcePath, [mediaDir, demothatDir]))) {
      return sourcePath
    }

    await fsp.mkdir(mediaDir, { recursive: true })
    const parsed = path.parse(sourcePath)
    const ext = parsed.ext.toLowerCase()
    const safeStem = sanitizeMediaFileName(parsed.name)
    const destPath = path.join(mediaDir, `${recordingId}-${safeStem}${ext}`)

    if (normalizeForComparison(destPath) === normalizeForComparison(sourcePath)) {
      return destPath
    }

    const tempCopyPath = `${destPath}.tmp-${process.pid}-${Date.now()}`
    try {
      await fsp.copyFile(sourcePath, tempCopyPath)
      await fsp.rename(tempCopyPath, destPath)
      return destPath
    } finally {
      await fsp.unlink(tempCopyPath).catch(() => {})
    }
  }

  private enqueuePipeline(
    recordingId: string,
    sourcePath: string,
    options: { runProbe?: boolean; runThumbnail?: boolean; runProxy?: boolean } = {},
  ): Promise<MediaIngestResult> {
    const existing = this.jobsByRecordingId.get(recordingId)
    if (existing?.inFlightPromise) {
      return existing.inFlightPromise
    }

    const promise = this.queue
      .run(async (): Promise<MediaIngestResult> => {
        const store = this.getStore()
        const mediaDir = this.resolveMediaDir()
        const currentRec = store.getState().recordings.find((r) => r.id === recordingId)
        if (!currentRec) {
          const error = 'Recording was removed before ingest completed.'
          this.updateJobStage(recordingId, 'failed', 0, error)
          return { ok: false, sourcePath, error }
        }

        const filePath = currentRec.filePath
        if (!(await fileExistsNonEmpty(filePath))) {
          await store.dispatch({ type: 'recording/mark-missing', id: recordingId, missing: true })
          const error = 'Source file is missing.'
          this.updateJobStage(recordingId, 'failed', 0, error)
          return { ok: false, sourcePath: filePath, error }
        }

        let durationMs = currentRec.durationMs
        let hasAudio = currentRec.hasAudio

        const shouldProbe = options.runProbe ?? durationMs <= 0
        if (shouldProbe) {
          this.updateJobStage(recordingId, 'probing', 15)
          const probe = await this.probeMedia(filePath)
          durationMs = probe.durationMs
          hasAudio = probe.hasAudio
          await store.updateRecordingIngest(recordingId, { durationMs, hasAudio })
        }

        let thumbnailPath = currentRec.thumbnailPath
        const thumbExists = thumbnailPath ? await fileExistsNonEmpty(thumbnailPath) : false
        const shouldThumbnail = options.runThumbnail ?? !thumbExists
        if (shouldThumbnail) {
          this.updateJobStage(recordingId, 'thumbnail', 30)
          const targetThumb = path.join(mediaDir, `${recordingId}-thumb.jpg`)
          thumbnailPath = await this.extractThumbnail(filePath, durationMs, targetThumb)
          await store.updateRecordingIngest(recordingId, { thumbnailPath })
        }

        let proxyPath = currentRec.proxyPath
        const proxyExists = proxyPath ? await fileExistsNonEmpty(proxyPath) : false
        const shouldProxy = options.runProxy ?? !proxyExists
        if (shouldProxy) {
          this.updateJobStage(recordingId, 'proxy', 55)
          const targetProxy = path.join(mediaDir, `${recordingId}-proxy.mp4`)
          proxyPath = await this.generateHoverProxy(recordingId, filePath, durationMs, hasAudio, targetProxy)
          await store.updateRecordingIngest(recordingId, { proxyPath })
        }

        this.updateJobStage(recordingId, 'ready', 100)
        const updated = store.getState().recordings.find((r) => r.id === recordingId)
        return {
          ok: true,
          recording: updated ?? {
            ...currentRec,
            durationMs,
            hasAudio,
            thumbnailPath,
            ...(proxyPath ? { proxyPath } : {}),
          },
          sourcePath,
        }
      })
      .catch((err: unknown): MediaIngestResult => {
        const message = err instanceof Error ? err.message : String(err)
        log.error(`[MediaIngest] Ingest failed for ${recordingId}:`, err)
        this.updateJobStage(recordingId, 'failed', 0, message)
        return { ok: false, sourcePath, error: message }
      })
      .finally(() => {
        const entry = this.jobsByRecordingId.get(recordingId)
        if (entry) {
          entry.inFlightPromise = null
        }
      })

    const storedPromise = promise.then((result) => {
      const entry = this.jobsByRecordingId.get(recordingId)
      if (entry) {
        entry.lastResult = result
      }
      return result
    })

    if (existing) {
      existing.inFlightPromise = storedPromise
    } else {
      this.jobsByRecordingId.set(recordingId, {
        job: {
          tempId: recordingId,
          fileName: path.basename(sourcePath),
          sourcePath,
          stage: 'probing',
          progress: 5,
          recordingId,
        },
        inFlightPromise: storedPromise,
        lastResult: null,
      })
    }

    return storedPromise
  }

  public async importMedia(filePaths?: string[], options: ImportMediaOptions = {}): Promise<MediaIngestResult[]> {
    let candidates = filePaths
    if (candidates === undefined) {
      const selection = await this.openFileDialog({
        title: 'Import video to Studio',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Video', extensions: [...SUPPORTED_STUDIO_VIDEO_EXTENSIONS] }],
      })
      if (selection.canceled || selection.filePaths.length === 0) {
        return []
      }
      candidates = selection.filePaths
    }

    if (candidates.length === 0) {
      return []
    }

    const store = this.getStore()
    await store.ensureLoaded()

    const preserveManaged = options.preserveManagedPath !== false
    const addToPlaylist = Boolean(options.addToPlaylist)
    const results: MediaIngestResult[] = []
    const scheduledJobs: Array<{ index: number; promise: Promise<MediaIngestResult> }> = []

    for (const rawPath of candidates) {
      const validation = await this.validateCandidateFile(rawPath)
      if ('error' in validation) {
        const failedJob: MediaIngestJob = {
          tempId: `failed-${this.nowMs()}-${crypto.randomUUID().slice(0, 8)}`,
          fileName: typeof rawPath === 'string' && rawPath ? path.basename(rawPath) : 'invalid-file',
          sourcePath: typeof rawPath === 'string' ? rawPath : '',
          stage: 'failed',
          progress: 0,
          error: validation.error,
        }
        this.emitJobUpdate(failedJob)
        results.push({ ok: false, sourcePath: typeof rawPath === 'string' ? rawPath : '', error: validation.error })
        continue
      }

      const { resolvedPath } = validation
      const recordingId = `rec-${this.nowMs()}-${crypto.randomUUID().slice(0, 8)}`
      let managedFilePath: string
      try {
        managedFilePath = await this.stageIntoManagedStorage(recordingId, resolvedPath, preserveManaged)
      } catch (err) {
        const error = `Failed to copy video into Studio storage: ${(err as Error).message}`
        this.emitJobUpdate({
          tempId: recordingId,
          fileName: path.basename(resolvedPath),
          sourcePath: resolvedPath,
          stage: 'failed',
          progress: 0,
          error,
        })
        results.push({ ok: false, sourcePath: resolvedPath, error })
        continue
      }

      const placeholder: Recording = {
        id: recordingId,
        name: formatDisplayName(resolvedPath, options.name),
        filePath: managedFilePath,
        durationMs: 0,
        hasAudio: false,
        thumbnailPath: '',
        createdAt: this.nowMs(),
        ...(options.projectMetaPath ? { projectMetaPath: options.projectMetaPath } : {}),
        ...(options.webcamVideoPath ? { webcamVideoPath: options.webcamVideoPath } : {}),
      }

      await store.addOrUpdateRecording(placeholder, addToPlaylist)

      const initialJob: MediaIngestJob = {
        tempId: recordingId,
        fileName: path.basename(resolvedPath),
        sourcePath: resolvedPath,
        stage: 'probing',
        progress: 5,
        recordingId,
      }
      this.jobsByRecordingId.set(recordingId, {
        job: initialJob,
        inFlightPromise: null,
        lastResult: null,
      })
      this.emitJobUpdate(initialJob)

      const jobPromise = this.enqueuePipeline(recordingId, resolvedPath, {
        runProbe: true,
        runThumbnail: true,
        runProxy: true,
      })

      const resultIdx = results.length
      results.push({ ok: true, recording: placeholder, sourcePath: resolvedPath })
      scheduledJobs.push({ index: resultIdx, promise: jobPromise })
    }

    if (options.awaitCompletion && scheduledJobs.length > 0) {
      const completed = await Promise.all(scheduledJobs.map((item) => item.promise))
      for (let i = 0; i < scheduledJobs.length; i++) {
        results[scheduledJobs[i].index] = completed[i]
      }
    }

    return results
  }

  public async ingestMedia(filePaths?: string[], options: ImportMediaOptions = {}): Promise<MediaIngestResult[]> {
    return this.importMedia(filePaths, { awaitCompletion: true, ...options })
  }

  public async ingestRecordedSession(session: StudioRecordingSessionInput): Promise<MediaIngestResult> {
    const store = this.getStore()
    await store.ensureLoaded()

    const validation = await this.validateCandidateFile(session.screenVideoPath)
    if ('error' in validation) {
      return {
        ok: false,
        sourcePath: session.screenVideoPath,
        error: validation.error,
      }
    }

    const { resolvedPath } = validation
    const createdAt =
      typeof session.recordingStartTime === 'number' && Number.isFinite(session.recordingStartTime)
        ? session.recordingStartTime
        : this.nowMs()
    const recordingId = `rec-${this.nowMs()}-${crypto.randomUUID().slice(0, 8)}`
    const displayName = formatDisplayName(resolvedPath, session.name)

    const placeholder: Recording = {
      id: recordingId,
      name: displayName,
      filePath: resolvedPath,
      durationMs: 0,
      hasAudio: false,
      thumbnailPath: '',
      createdAt,
      ...(session.metadataPath ? { projectMetaPath: session.metadataPath } : {}),
      ...(session.webcamVideoPath ? { webcamVideoPath: session.webcamVideoPath } : {}),
    }

    await store.addOrUpdateRecording(placeholder, false)

    const initialJob: MediaIngestJob = {
      tempId: recordingId,
      fileName: path.basename(resolvedPath),
      sourcePath: resolvedPath,
      stage: 'probing',
      progress: 5,
      recordingId,
    }
    this.jobsByRecordingId.set(recordingId, {
      job: initialJob,
      inFlightPromise: null,
      lastResult: null,
    })
    this.emitJobUpdate(initialJob)

    const jobPromise = this.enqueuePipeline(recordingId, resolvedPath, {
      runProbe: true,
      runThumbnail: true,
      runProxy: true,
    })

    if (session.awaitCompletion) {
      return jobPromise
    }
    return { ok: true, recording: placeholder, sourcePath: resolvedPath }
  }

  public async retryIngest(recordingId: string): Promise<MediaIngestResult> {
    const store = this.getStore()
    await store.ensureLoaded()

    const rec = store.getState().recordings.find((r) => r.id === recordingId)
    if (!rec) {
      return { ok: false, sourcePath: '', error: 'Recording not found.' }
    }

    if (!(await fileExistsNonEmpty(rec.filePath))) {
      await store.dispatch({ type: 'recording/mark-missing', id: recordingId, missing: true })
      this.updateJobStage(recordingId, 'failed', 0, 'Source file is missing.')
      return { ok: false, sourcePath: rec.filePath, error: 'Source file is missing.' }
    }

    const existing = this.jobsByRecordingId.get(recordingId)
    if (existing?.inFlightPromise) {
      return existing.inFlightPromise
    }

    const needProbe = rec.durationMs <= 0
    const needThumbnail = !(await fileExistsNonEmpty(rec.thumbnailPath))
    const needProxy = !(await fileExistsNonEmpty(rec.proxyPath ?? ''))

    if (!needProbe && !needThumbnail && !needProxy) {
      this.updateJobStage(recordingId, 'ready', 100)
      return { ok: true, recording: rec, sourcePath: rec.filePath }
    }

    const initialStage: MediaIngestStage = needProbe ? 'probing' : needThumbnail ? 'thumbnail' : 'proxy'
    const initialProgress = needProbe ? 5 : needThumbnail ? 30 : 55
    const entryJob: MediaIngestJob = {
      tempId: recordingId,
      fileName: path.basename(rec.filePath),
      sourcePath: rec.filePath,
      stage: initialStage,
      progress: initialProgress,
      recordingId,
    }
    this.jobsByRecordingId.set(recordingId, {
      job: entryJob,
      inFlightPromise: null,
      lastResult: null,
    })
    this.emitJobUpdate(entryJob)

    return this.enqueuePipeline(recordingId, rec.filePath, {
      runProbe: needProbe,
      runThumbnail: needThumbnail,
      runProxy: needProxy,
    })
  }

  public async locateMedia(recordingId: string, optionalPath?: string): Promise<Recording | null> {
    const store = this.getStore()
    await store.ensureLoaded()

    const existingRec = store.getState().recordings.find((r) => r.id === recordingId)
    if (!existingRec) {
      return null
    }

    let chosenPath = optionalPath
    if (chosenPath === undefined) {
      const selection = await this.openFileDialog({
        title: 'Locate missing video',
        properties: ['openFile'],
        filters: [{ name: 'Video', extensions: [...SUPPORTED_STUDIO_VIDEO_EXTENSIONS] }],
      })
      if (selection.canceled || selection.filePaths.length === 0) {
        return null
      }
      chosenPath = selection.filePaths[0]
    }

    const validation = await this.validateCandidateFile(chosenPath)
    if ('error' in validation) {
      throw new Error(validation.error)
    }

    const { resolvedPath } = validation
    const managedFilePath =
      optionalPath !== undefined ? resolvedPath : await this.stageIntoManagedStorage(recordingId, resolvedPath, true)
    const mediaDir = this.resolveMediaDir()

    this.jobsByRecordingId.set(recordingId, {
      job: {
        tempId: recordingId,
        fileName: path.basename(resolvedPath),
        sourcePath: resolvedPath,
        stage: 'probing',
        progress: 10,
        recordingId,
      },
      inFlightPromise: null,
      lastResult: null,
    })
    this.updateJobStage(recordingId, 'probing', 15)

    try {
      const probe = await this.probeMedia(managedFilePath)
      this.updateJobStage(recordingId, 'thumbnail', 30)
      const thumbnailPath = await this.extractThumbnail(
        managedFilePath,
        probe.durationMs,
        path.join(mediaDir, `${recordingId}-thumb.jpg`),
      )
      this.updateJobStage(recordingId, 'proxy', 55)
      const proxyPath = await this.generateHoverProxy(
        recordingId,
        managedFilePath,
        probe.durationMs,
        probe.hasAudio,
        path.join(mediaDir, `${recordingId}-proxy.mp4`),
      )

      await store.dispatch({
        type: 'recording/relocate',
        id: recordingId,
        filePath: managedFilePath,
        durationMs: probe.durationMs,
        hasAudio: probe.hasAudio,
        thumbnailPath,
        proxyPath,
      })

      this.updateJobStage(recordingId, 'ready', 100)
      return store.getState().recordings.find((r) => r.id === recordingId) ?? null
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.updateJobStage(recordingId, 'failed', 0, message)
      throw err
    }
  }
}

export const mediaIngest = new MediaIngestService()
export const MediaIngest = MediaIngestService
export function createMediaIngest(deps: MediaIngestDependencies = {}): MediaIngestService {
  return new MediaIngestService(deps)
}

export function importMedia(filePaths?: string[], options?: ImportMediaOptions): Promise<MediaIngestResult[]> {
  return mediaIngest.importMedia(filePaths, options)
}

export function ingestRecordedSession(session: StudioRecordingSessionInput): Promise<MediaIngestResult> {
  return mediaIngest.ingestRecordedSession(session)
}

export function locateMedia(recordingId: string, optionalPath?: string): Promise<Recording | null> {
  return mediaIngest.locateMedia(recordingId, optionalPath)
}

export function retryIngest(recordingId: string): Promise<MediaIngestResult> {
  return mediaIngest.retryIngest(recordingId)
}

export function subscribeIngestProgress(cb: IngestProgressListener): () => void {
  return mediaIngest.subscribeIngestProgress(cb)
}

export function getActiveIngestJobs(): MediaIngestJob[] {
  return mediaIngest.getActiveIngestJobs()
}

export async function startStudioRecording(): Promise<void> {
  const mod = await import('../recording-manager')
  mod.startStudioRecording()
}

export function waitForIngestIdle(): Promise<void> {
  return mediaIngest.waitForIdle()
}

export function waitForIngestJob(recordingId: string): Promise<MediaIngestResult | null> {
  return mediaIngest.waitForJob(recordingId)
}
