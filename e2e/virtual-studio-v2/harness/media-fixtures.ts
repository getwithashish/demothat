import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { open as openZipFile, type Entry, type ZipFile as YauzlZipFile } from 'yauzl'
import { ZipFile } from 'yazl'

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(__dirname, '../../..')

export interface MediaProbeInfo {
  filePath: string
  durationMs: number
  width: number
  height: number
  fps: number
  hasAudio: boolean
  videoCodec: string | null
  audioCodec: string | null
}

export interface DthatArchiveOptions {
  videoPath: string
  metadataJson?: Record<string, unknown>
  thumbnailPath?: string
  extraEntries?: Array<{ name: string; data: Buffer | string }>
  extraProjectFields?: Record<string, unknown>
  manifestOverrides?: Record<string, unknown>
}

export interface DthatArchiveContents {
  entries: string[]
  manifest: Record<string, unknown> | null
  project: Record<string, unknown> | null
  files: Map<string, Buffer>
}

function ensureExtension(name: string, ext: string): string {
  const normalizedExt = ext.startsWith('.') ? ext : `.${ext}`
  return name.toLowerCase().endsWith(normalizedExt.toLowerCase()) ? name : `${name}${normalizedExt}`
}

export function resolveFfmpegBinary(repoRoot = REPO_ROOT): string {
  const platform = process.platform
  const candidates: string[] = []
  if (platform === 'linux') {
    candidates.push(path.join(repoRoot, 'binaries', 'linux', 'ffmpeg'))
  } else if (platform === 'win32') {
    candidates.push(path.join(repoRoot, 'binaries', 'win32', 'ffmpeg.exe'))
  } else if (platform === 'darwin') {
    candidates.push(
      path.join(repoRoot, 'binaries', 'darwin', `ffmpeg-${process.arch}`),
      path.join(repoRoot, 'binaries', 'darwin', 'ffmpeg'),
    )
  }

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
      return candidate
    } catch {
      // Try next candidate or PATH fallback.
    }
  }
  return platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
}

export async function resolveFfprobeBinary(repoRoot = REPO_ROOT): Promise<string | null> {
  const platform = process.platform
  const exeName = platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
  const bundled = path.join(repoRoot, 'binaries', platform, exeName)
  try {
    await fsp.access(bundled, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
    return bundled
  } catch {
    // Bundled ffprobe is omitted on Linux; check PATH next.
  }

  try {
    await execFileAsync(exeName, ['-version'], { timeout: 5000 })
    return exeName
  } catch {
    return null
  }
}

export async function runFfmpeg(args: string[], repoRoot = REPO_ROOT): Promise<{ stdout: string; stderr: string }> {
  const bin = resolveFfmpegBinary(repoRoot)
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code === 0) {
        resolve({ stdout, stderr })
      } else {
        reject(new Error(`ffmpeg exited with code ${String(code)}: ${stderr.slice(-800)}`))
      }
    })
  })
}

export async function createVideoWithAudio(
  dir: string,
  name: string,
  durationSec = 2,
  color = 'royalblue',
): Promise<string> {
  await fsp.mkdir(dir, { recursive: true })
  const outPath = path.join(dir, ensureExtension(name, '.mp4'))
  const dur = Math.max(0.2, durationSec)
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=640x360:r=30:d=${dur}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=${dur}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-shortest',
    '-movflags',
    '+faststart',
    outPath,
  ])
  return outPath
}

export async function createSilentVideo(dir: string, name: string, durationSec = 2): Promise<string> {
  await fsp.mkdir(dir, { recursive: true })
  const outPath = path.join(dir, ensureExtension(name, '.mp4'))
  const dur = Math.max(0.2, durationSec)
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=640x360:rate=30:duration=${dur}`,
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outPath,
  ])
  return outPath
}

export async function createBlackStartVideo(dir: string, name: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true })
  const outPath = path.join(dir, ensureExtension(name, '.mp4'))
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=640x360:r=30:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=c=orange:s=640x360:r=30:d=1.5',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outPath,
  ])
  return outPath
}

export async function createWebmVideo(dir: string, name: string, durationSec = 1.5): Promise<string> {
  await fsp.mkdir(dir, { recursive: true })
  const outPath = path.join(dir, ensureExtension(name, '.webm'))
  const dur = Math.max(0.2, durationSec)
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=seagreen:s=640x360:r=30:d=${dur}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=520:sample_rate=48000:duration=${dur}`,
    '-c:v',
    'libvpx',
    '-b:v',
    '250k',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'libopus',
    '-shortest',
    outPath,
  ])
  return outPath
}

export async function createCorruptedMedia(dir: string, name: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true })
  const outPath = path.join(dir, ensureExtension(name, '.mp4'))
  await fsp.writeFile(outPath, Buffer.from('CORRUPT_DEMOTHAT_MEDIA_HEADER_0000_TRUNCATED', 'utf8'))
  return outPath
}

export async function createJpegSample(outPath: string, width = 640, height = 360, color = 'crimson'): Promise<Buffer> {
  await fsp.mkdir(path.dirname(outPath), { recursive: true })
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:s=${width}x${height}:d=0.1`,
    '-frames:v',
    '1',
    '-q:v',
    '5',
    outPath,
  ])
  return fsp.readFile(outPath)
}

function parseFractionFps(raw?: string): number {
  if (!raw) return 0
  const parts = raw.split('/')
  if (parts.length === 2) {
    const num = Number(parts[0])
    const den = Number(parts[1])
    return den > 0 && Number.isFinite(num / den) ? Math.round((num / den) * 100) / 100 : 0
  }
  const n = Number(raw)
  return Number.isFinite(n) ? n : 0
}

function parseFfmpegBanner(filePath: string, stderr: string): MediaProbeInfo {
  const durMatch = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/)
  let durationMs = 0
  if (durMatch) {
    const hours = Number(durMatch[1])
    const mins = Number(durMatch[2])
    const secs = Number(durMatch[3])
    durationMs = Math.round((hours * 3600 + mins * 60 + secs) * 1000)
  }

  const videoLine = stderr.match(/Stream #\d+:\d+[^:\n]*:\s*Video:\s*([^\n]+)/)
  if (!videoLine && !durMatch) {
    throw new Error(`Unable to probe media file "${filePath}": ${stderr.slice(-400)}`)
  }

  const videoDesc = videoLine?.[1] ?? ''
  const sizeMatch = videoDesc.match(/\b(\d{2,5})x(\d{2,5})\b/)
  const fpsMatch = videoDesc.match(/(\d+(?:\.\d+)?)\s*(?:fps|tbr)/)
  const codecMatch = videoDesc.match(/^([a-zA-Z0-9_]+)/)

  const audioLine = stderr.match(/Stream #\d+:\d+[^:\n]*:\s*Audio:\s*([^\n]+)/)
  const audioCodec = audioLine?.[1]?.match(/^([a-zA-Z0-9_]+)/)?.[1] ?? null

  return {
    filePath,
    durationMs,
    width: sizeMatch ? Number(sizeMatch[1]) : 0,
    height: sizeMatch ? Number(sizeMatch[2]) : 0,
    fps: fpsMatch ? Number(fpsMatch[1]) : 0,
    hasAudio: Boolean(audioLine),
    videoCodec: codecMatch?.[1] ?? null,
    audioCodec,
  }
}

export async function probeMedia(filePath: string, repoRoot = REPO_ROOT): Promise<MediaProbeInfo> {
  const ffprobeBin = await resolveFfprobeBinary(repoRoot)
  if (ffprobeBin) {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
      { timeout: 10000 },
    )
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string }
      streams?: Array<{
        codec_type?: string
        codec_name?: string
        width?: number
        height?: number
        r_frame_rate?: string
        avg_frame_rate?: string
      }>
    }
    const streams = parsed.streams ?? []
    const video = streams.find((s) => s.codec_type === 'video')
    const audio = streams.find((s) => s.codec_type === 'audio')
    if (!video && !audio) {
      throw new Error(`No media streams found in "${filePath}"`)
    }
    const durationSec = Number(parsed.format?.duration ?? 0)
    return {
      filePath,
      durationMs: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : 0,
      width: video?.width ?? 0,
      height: video?.height ?? 0,
      fps: parseFractionFps(video?.avg_frame_rate ?? video?.r_frame_rate),
      hasAudio: Boolean(audio),
      videoCodec: video?.codec_name ?? null,
      audioCodec: audio?.codec_name ?? null,
    }
  }

  const bin = resolveFfmpegBinary(repoRoot)
  const stderr = await new Promise<string>((resolve, reject) => {
    const child = spawn(bin, ['-hide_banner', '-i', filePath], { stdio: ['ignore', 'ignore', 'pipe'] })
    const chunks: Buffer[] = []
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.on('error', reject)
    child.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
  return parseFfmpegBanner(filePath, stderr)
}

export async function createDthatArchive(outPath: string, opts: DthatArchiveOptions): Promise<string> {
  const info = await probeMedia(opts.videoPath)
  await fsp.mkdir(path.dirname(outPath), { recursive: true })

  const manifest: Record<string, unknown> = {
    format: 1,
    appVersion: '1.0.0-e2e',
    createdAt: new Date().toISOString(),
    platform: process.platform,
    source: {
      width: info.width || 640,
      height: info.height || 360,
      fps: info.fps || 30,
      durationSec: info.durationMs / 1000,
    },
    ...(opts.manifestOverrides ?? {}),
  }

  const project: Record<string, unknown> = {
    videoPath: 'media/screen.mp4',
    metadataPath: 'media/meta.json',
    frameStyles: {
      padding: 0,
      borderRadius: 0,
      background: { type: 'color', color: 'default' },
    },
    zoomRegions: {},
    cutRegions: {},
    speedRegions: {},
    videoClips: [],
    audioClips: [],
    webcamPosition: { x: 0.8, y: 0.8 },
    webcamStyles: { size: 0.2 },
    ...(opts.extraProjectFields ?? {}),
  }

  const metadataBuffer = Buffer.from(JSON.stringify(opts.metadataJson ?? { events: [], version: 1 }), 'utf8')

  await new Promise<void>((resolve, reject) => {
    const zip = new ZipFile()
    const out = fs.createWriteStream(outPath)
    const fail = (err: Error) => {
      out.destroy()
      reject(err)
    }

    zip.outputStream.on('error', fail)
    out.on('error', fail)
    out.on('close', resolve)
    zip.outputStream.pipe(out)

    zip.addBuffer(Buffer.from(JSON.stringify(manifest), 'utf8'), 'manifest.json')
    zip.addBuffer(Buffer.from(JSON.stringify(project), 'utf8'), 'project.json')
    zip.addFile(opts.videoPath, 'media/screen.mp4', { compress: false })
    zip.addBuffer(metadataBuffer, 'media/meta.json')

    if (opts.thumbnailPath) {
      zip.addFile(opts.thumbnailPath, 'thumbnail.jpg', { compress: false })
    }
    for (const extra of opts.extraEntries ?? []) {
      const buf = typeof extra.data === 'string' ? Buffer.from(extra.data, 'utf8') : extra.data
      zip.addBuffer(buf, extra.name)
    }
    zip.end()
  })

  return outPath
}

function openZip(zipPath: string): Promise<YauzlZipFile> {
  return new Promise((resolve, reject) => {
    openZipFile(zipPath, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err ?? new Error(`Failed to open archive: ${zipPath}`))
        return
      }
      resolve(zipfile)
    })
  })
}

function readZipEntry(zipfile: YauzlZipFile, entry: Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error(`Failed to read zip entry: ${entry.fileName}`))
        return
      }
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve(Buffer.concat(chunks)))
    })
  })
}

export async function readDthatArchive(dthatPath: string): Promise<DthatArchiveContents> {
  const zipfile = await openZip(dthatPath)
  const entries: string[] = []
  const files = new Map<string, Buffer>()

  await new Promise<void>((resolve, reject) => {
    zipfile.on('entry', (entry: Entry) => {
      entries.push(entry.fileName)
      readZipEntry(zipfile, entry).then(
        (buf) => {
          files.set(entry.fileName, buf)
          zipfile.readEntry()
        },
        (err) => reject(err),
      )
    })
    zipfile.on('error', reject)
    zipfile.on('end', () => resolve())
    zipfile.readEntry()
  })

  const manifestBuf = files.get('manifest.json')
  const projectBuf = files.get('project.json')

  return {
    entries,
    manifest: manifestBuf ? (JSON.parse(manifestBuf.toString('utf8')) as Record<string, unknown>) : null,
    project: projectBuf ? (JSON.parse(projectBuf.toString('utf8')) as Record<string, unknown>) : null,
    files,
  }
}
