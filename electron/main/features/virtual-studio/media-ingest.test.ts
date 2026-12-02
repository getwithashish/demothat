import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MediaIngestJob } from '../../../../shared/virtual-studio-types'
import { parseAudioInfo } from '../../lib/audio-info'
import { getFFmpegPath } from '../../lib/utils'
import { parseVideoSize } from '../../lib/video-size'

const mockState = vi.hoisted(() => ({
  useRealSpawn: false,
  spawnImpl: null as ((cmd: string, args: string[]) => EventEmitter) | null,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: vi.fn((cmd: string, args: string[], options?: unknown) => {
      if (mockState.useRealSpawn) {
        return actual.spawn(cmd, args, options as Parameters<typeof actual.spawn>[2])
      }
      if (!mockState.spawnImpl) {
        throw new Error('Unexpected spawn call in unit test without mock handler')
      }
      return mockState.spawnImpl(cmd, args)
    }),
  }
})

vi.mock('electron-log/main', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}))

vi.mock('./driver-setup', () => ({
  detectSetupSteps: vi.fn().mockResolvedValue({ driver: false, permissions: false, tested: false }),
}))

import {
  MediaIngestService,
  buildHoverProxyArgs,
  buildThumbnailAnalyzeArgs,
  buildThumbnailExtractArgs,
  isSupportedStudioVideoPath,
  isUsableThumbnailFrame,
  parseDurationFromProgressOutput,
  parseSignalStatsFrames,
  pickBestThumbnailTimestampSec,
  sanitizeMediaFileName,
} from './media-ingest'
import { StudioStore } from './studio-store'

function createFakeProcess() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write: vi.fn(), end: vi.fn() },
    kill: vi.fn(() => {
      queueMicrotask(() => proc.emit('close', null))
      return true
    }),
  })
  return proc
}

describe('media-ingest pure helpers', () => {
  it('validates supported video extensions and rejects unsafe/unsupported paths', () => {
    expect(isSupportedStudioVideoPath('/videos/demo.mp4')).toBe(true)
    expect(isSupportedStudioVideoPath('/videos/DEMO.MOV')).toBe(true)
    expect(isSupportedStudioVideoPath('/videos/clip.mkv')).toBe(true)
    expect(isSupportedStudioVideoPath('/videos/capture.webm')).toBe(true)

    expect(isSupportedStudioVideoPath('/videos/image.png')).toBe(false)
    expect(isSupportedStudioVideoPath('/videos/notes.txt')).toBe(false)
    expect(isSupportedStudioVideoPath('')).toBe(false)
    expect(isSupportedStudioVideoPath('/videos/bad\0.mp4')).toBe(false)
  })

  it('sanitizes unsafe filename characters and clamps length', () => {
    expect(sanitizeMediaFileName('My Demo #1? (final)')).toBe('My_Demo_1_final')
    expect(sanitizeMediaFileName('../../../etc/passwd')).toBe('etc_passwd')
    expect(sanitizeMediaFileName('...---')).toBe('clip')
    expect(sanitizeMediaFileName('a'.repeat(100)).length).toBeLessThanOrEqual(64)
  })

  it('parses signalstats frames and skips black & flat blank frames for first real content', () => {
    const stderr = [
      '[Parsed_metadata_3 @ 0x1] frame:0    pts:0       pts_time:0',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YMIN=16',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YLOW=16',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YAVG=16',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YHIGH=16',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YMAX=16',
      '[Parsed_metadata_3 @ 0x1] frame:1    pts:10000   pts_time:0.25',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YMIN=235',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YLOW=235',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YAVG=235',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YHIGH=235',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YMAX=235',
      '[Parsed_metadata_3 @ 0x1] frame:2    pts:20000   pts_time:0.5',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YMIN=16',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YLOW=18',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YAVG=28',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YHIGH=90',
      '[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YMAX=190',
    ].join('\n')

    const frames = parseSignalStatsFrames(stderr)
    expect(frames).toHaveLength(3)
    expect(isUsableThumbnailFrame(frames[0])).toBe(false)
    expect(isUsableThumbnailFrame(frames[1])).toBe(false)
    expect(isUsableThumbnailFrame(frames[2])).toBe(true)
    expect(pickBestThumbnailTimestampSec(frames, 5)).toBe(0.5)

    // Supports ptsOffsetSec for extended-intro pass beyond 12s
    const offsetFrames = parseSignalStatsFrames(stderr, 12)
    expect(offsetFrames[2].ptsTime).toBe(12.5)
  })

  it('falls back to highest-contrast frame on all-black or all-white videos', () => {
    const allBlank = parseSignalStatsFrames(
      [
        'pts_time:0',
        'lavfi.signalstats.YMIN=16',
        'lavfi.signalstats.YAVG=16',
        'lavfi.signalstats.YMAX=16',
        'pts_time:0.5',
        'lavfi.signalstats.YMIN=18',
        'lavfi.signalstats.YAVG=20',
        'lavfi.signalstats.YMAX=22',
      ].join('\n'),
    )
    expect(pickBestThumbnailTimestampSec(allBlank, 2)).toBe(0.5)
  })

  it('builds thumbnail analyze, thumbnail extract, and audio/silent hover proxy args accurately', () => {
    const shortAnalyze = buildThumbnailAnalyzeArgs('/tmp/short.mp4', 1.5)
    expect(shortAnalyze).toContain('-frames:v')
    expect(shortAnalyze).toContain('45')
    expect(shortAnalyze.join(' ')).toContain('signalstats,metadata=print')

    const longAnalyze = buildThumbnailAnalyzeArgs('/tmp/long.mp4', 20)
    expect(longAnalyze).toContain('-t')
    expect(longAnalyze).toContain('12')
    expect(longAnalyze.join(' ')).toContain('fps=4,scale=160:90')

    const extractArgs = buildThumbnailExtractArgs('/tmp/video.mp4', 0.75, '/tmp/thumb.jpg')
    expect(extractArgs).toContain('-ss')
    expect(extractArgs).toContain('0.750')
    expect(extractArgs).toContain("scale='min(640,iw)':-2")
    expect(extractArgs).toContain('-q:v')
    expect(extractArgs[extractArgs.length - 1]).toBe('/tmp/thumb.jpg')

    const audioProxy = buildHoverProxyArgs('/tmp/in.mp4', '/tmp/proxy.mp4', true)
    expect(audioProxy).toContain("scale='min(480,iw)':-2")
    expect(audioProxy).toContain('-g')
    expect(audioProxy).toContain('15')
    expect(audioProxy).toContain('+faststart')
    expect(audioProxy).toContain('pipe:1')
    expect(audioProxy).toContain('-c:a')
    expect(audioProxy).toContain('aac')
    expect(audioProxy).not.toContain('-an')

    const silentProxy = buildHoverProxyArgs('/tmp/silent.mp4', '/tmp/proxy.mp4', false)
    expect(silentProxy).toContain('-an')
    expect(silentProxy).not.toContain('-c:a')
  })

  it('parses packet-copy duration fallback output', () => {
    expect(parseDurationFromProgressOutput('frame=10 fps=0 time=00:00:03.45 bitrate=N/A')).toBeCloseTo(3.45, 2)
    expect(parseDurationFromProgressOutput('no time here')).toBeNull()
  })
})

describe('MediaIngestService (mocked FFmpeg)', () => {
  let tempDir: string
  let externalDir: string
  let mediaDir: string
  let demothatDir: string
  let store: StudioStore
  let showOpenDialogMock: ReturnType<typeof vi.fn>
  let service: MediaIngestService
  let clockMs: number

  beforeEach(async () => {
    mockState.useRealSpawn = false
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'media-ingest-test-'))
    externalDir = path.join(tempDir, 'downloads')
    mediaDir = path.join(tempDir, 'userData', 'studio-media')
    demothatDir = path.join(tempDir, 'home', '.demothat')
    await fsp.mkdir(externalDir, { recursive: true })
    await fsp.mkdir(mediaDir, { recursive: true })
    await fsp.mkdir(demothatDir, { recursive: true })

    clockMs = 1_700_000_000_000
    store = new StudioStore({
      sessionFilePath: path.join(tempDir, 'userData', 'virtual-studio-session.json'),
      persistDebounceMs: 10,
      actionDebounceMs: 0,
    })
    showOpenDialogMock = vi.fn()
    service = new MediaIngestService({
      store,
      ffmpegPath: '/mock/ffmpeg',
      mediaDir,
      demothatDir,
      showOpenDialog: showOpenDialogMock as unknown as NonNullable<
        ConstructorParameters<typeof MediaIngestService>[0]
      >['showOpenDialog'],
      nowMs: () => ++clockMs,
      maxConcurrentTranscodes: 2,
    })

    // Default realistic FFmpeg mock responding to probe, signalstats, extract, and proxy
    mockState.spawnImpl = (_cmd: string, args: string[]) => {
      const proc = createFakeProcess()
      setTimeout(async () => {
        if (args.includes('-i') && !args.includes('-f') && !args.includes('-frames:v') && !args.includes('-progress')) {
          proc.stderr.emit(
            'data',
            [
              "Input #0, mov,mp4,m4a, from 'video.mp4':",
              '  Duration: 00:00:08.50, start: 0.000000, bitrate: 1500 kb/s',
              '  Stream #0:0: Video: h264, yuv420p, 1920x1080, 30 fps',
              '  Stream #0:1: Audio: aac, 48000 Hz, stereo, 128 kb/s',
            ].join('\n'),
          )
          proc.emit('close', 1)
          return
        }

        if (args.some((a) => a.includes('signalstats'))) {
          proc.stderr.emit(
            'data',
            [
              'pts_time:0',
              'lavfi.signalstats.YMIN=16',
              'lavfi.signalstats.YAVG=16',
              'lavfi.signalstats.YMAX=16',
              'pts_time:0.75',
              'lavfi.signalstats.YMIN=16',
              'lavfi.signalstats.YAVG=95',
              'lavfi.signalstats.YMAX=225',
            ].join('\n'),
          )
          proc.emit('close', 0)
          return
        }

        const outPath = args[args.length - 1]
        if (args.includes('-frames:v') && outPath.endsWith('.jpg')) {
          await fsp.mkdir(path.dirname(outPath), { recursive: true })
          await fsp.writeFile(outPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
          proc.emit('close', 0)
          return
        }

        if (args.includes('-progress') && outPath.endsWith('.mp4')) {
          proc.stdout.emit('data', 'out_time_us=4250000\nprogress=continue\n')
          await fsp.mkdir(path.dirname(outPath), { recursive: true })
          await fsp.writeFile(outPath, Buffer.from('FAKE-PROXY-MP4'))
          proc.stdout.emit('data', 'out_time_us=8500000\nprogress=end\n')
          proc.emit('close', 0)
          return
        }

        proc.emit('close', 0)
      }, 5)
      return proc
    }
  })

  afterEach(async () => {
    await service.waitForIdle()
    store.dispose()
    await fsp.rm(tempDir, { recursive: true, force: true })
  })

  it('opens native picker when filePaths omitted, handles cancel, and imports valid multi-select', async () => {
    showOpenDialogMock.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await service.importMedia()).toEqual([])

    const videoA = path.join(externalDir, 'Demo One #1.mp4')
    const videoB = path.join(externalDir, 'Clip Two.webm')
    await fsp.writeFile(videoA, 'VIDEO-A')
    await fsp.writeFile(videoB, 'VIDEO-B')

    showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [videoA, videoB] })
    const results = await service.importMedia()

    expect(results).toHaveLength(2)
    expect(results[0].ok).toBe(true)
    expect(results[1].ok).toBe(true)

    // Immediate placeholders registered with addToPlaylist = false
    let state = store.getState()
    expect(state.recordings).toHaveLength(2)
    expect(state.playlist).toHaveLength(0)

    await service.waitForIdle()
    state = store.getState()
    expect(state.recordings[0].durationMs).toBe(8500)
    expect(state.recordings[0].hasAudio).toBe(true)
    expect(state.recordings[0].thumbnailPath).toContain('-thumb.jpg')
    expect(state.recordings[0].proxyPath).toContain('-proxy.mp4')
    expect(state.recordings[0].filePath.startsWith(mediaDir)).toBe(true)
    expect(path.basename(state.recordings[0].filePath)).toContain('Demo_One_1.mp4')
  })

  it('handles mixed dropped valid/invalid/missing/directory/empty paths and preserves already-managed paths', async () => {
    const validMov = path.join(externalDir, 'capture.mov')
    const managedMp4 = path.join(demothatDir, 'DemoThat-recording-555-screen.mp4')
    const invalidTxt = path.join(externalDir, 'notes.txt')
    const emptyMkv = path.join(externalDir, 'empty.mkv')
    const dirMkv = path.join(externalDir, 'folder.mkv')
    const missingMp4 = path.join(externalDir, 'missing.mp4')

    await fsp.writeFile(validMov, 'MOV-BYTES')
    await fsp.writeFile(managedMp4, 'MANAGED-BYTES')
    await fsp.writeFile(invalidTxt, 'TEXT')
    await fsp.writeFile(emptyMkv, '')
    await fsp.mkdir(dirMkv, { recursive: true })

    const events: MediaIngestJob[] = []
    const unsub = service.subscribeIngestProgress((job) => events.push(job))

    const results = await service.importMedia([validMov, managedMp4, invalidTxt, emptyMkv, dirMkv, missingMp4], {
      awaitCompletion: true,
    })
    unsub()

    expect(results[0].ok).toBe(true)
    expect(results[0].recording!.filePath.startsWith(mediaDir)).toBe(true)
    expect(results[1].ok).toBe(true)
    // Managed ~/.demothat file is registered in-place without duplication
    expect(results[1].recording!.filePath).toBe(managedMp4)

    expect(results[2]).toMatchObject({ ok: false, sourcePath: invalidTxt })
    expect(results[3]).toMatchObject({ ok: false, sourcePath: emptyMkv })
    expect(results[4]).toMatchObject({ ok: false, sourcePath: dirMkv })
    expect(results[5]).toMatchObject({ ok: false, sourcePath: missingMp4 })

    expect(events.some((e) => e.stage === 'failed' && e.sourcePath === invalidTxt)).toBe(true)
    expect(events.some((e) => e.stage === 'ready' && e.recordingId === results[0].recording!.id)).toBe(true)
    expect(store.getState().recordings).toHaveLength(2)
  })

  it('emits ordered ingest stages and throttles background FFmpeg concurrency to max 2', async () => {
    const files: string[] = []
    for (let i = 0; i < 5; i++) {
      const p = path.join(externalDir, `batch-${i}.mp4`)
      await fsp.writeFile(p, `BYTES-${i}`)
      files.push(p)
    }

    let activeSpawns = 0
    let maxActiveSpawns = 0
    const baseSpawn = mockState.spawnImpl!
    mockState.spawnImpl = (cmd: string, args: string[]) => {
      activeSpawns += 1
      maxActiveSpawns = Math.max(maxActiveSpawns, activeSpawns)
      const proc = baseSpawn(cmd, args)
      proc.once('close', () => {
        activeSpawns -= 1
      })
      return proc
    }

    const stagesByRec = new Map<string, string[]>()
    const unsub = service.subscribeIngestProgress((job) => {
      if (!job.recordingId) return
      const arr = stagesByRec.get(job.recordingId) ?? []
      if (arr[arr.length - 1] !== job.stage) {
        arr.push(job.stage)
      }
      stagesByRec.set(job.recordingId, arr)
    })

    const initial = await service.importMedia(files)
    expect(initial).toHaveLength(5)
    expect(service.getActiveIngestJobs().length).toBeGreaterThan(0)

    await service.waitForIdle()
    unsub()

    expect(service.getActiveIngestJobs()).toEqual([])
    expect(maxActiveSpawns).toBeLessThanOrEqual(2)
    for (const res of initial) {
      expect(stagesByRec.get(res.recording!.id)).toEqual(['probing', 'thumbnail', 'proxy', 'ready'])
    }
  })

  it('handles Duration: N/A WebM fallback, video-only files, and rejects non-video containers', async () => {
    const webmPath = path.join(externalDir, 'vfr.webm')
    const corruptPath = path.join(externalDir, 'audio-only.mp4')
    await fsp.writeFile(webmPath, 'WEBM-BYTES')
    await fsp.writeFile(corruptPath, 'AUDIO-ONLY')

    const baseSpawn = mockState.spawnImpl!
    mockState.spawnImpl = (cmd: string, args: string[]) => {
      const fileArg = args[args.indexOf('-i') + 1]
      // Duration: N/A video-only WebM
      if (fileArg?.endsWith('vfr.webm')) {
        if (!args.includes('-f') && !args.includes('-frames:v') && !args.includes('-progress')) {
          const proc = createFakeProcess()
          setTimeout(() => {
            proc.stderr.emit(
              'data',
              [
                "Input #0, matroska,webm, from 'vfr.webm':",
                '  Duration: N/A, start: 0.000000, bitrate: N/A',
                '  Stream #0:0: Video: vp9, yuv420p, 1280x720, 30 fps',
              ].join('\n'),
            )
            proc.emit('close', 1)
          }, 5)
          return proc
        }
        if (args.includes('-c') && args.includes('copy') && args.includes('null')) {
          const proc = createFakeProcess()
          setTimeout(() => {
            proc.stderr.emit('data', 'frame=180 fps=0 q=-1.0 Lsize=N/A time=00:00:06.25 bitrate=N/A\n')
            proc.emit('close', 0)
          }, 5)
          return proc
        }
      }

      // Non-video file renamed .mp4
      if (fileArg?.endsWith('audio-only.mp4')) {
        const proc = createFakeProcess()
        setTimeout(() => {
          proc.stderr.emit(
            'data',
            [
              "Input #0, mov,mp4,m4a, from 'audio-only.mp4':",
              '  Duration: 00:00:05.00',
              '  Stream #0:0: Audio: aac, 48000 Hz, stereo',
            ].join('\n'),
          )
          proc.emit('close', 1)
        }, 5)
        return proc
      }

      return baseSpawn(cmd, args)
    }

    const [webmRes, corruptRes] = await service.importMedia([webmPath, corruptPath], { awaitCompletion: true })
    expect(webmRes.ok).toBe(true)
    expect(webmRes.recording!.durationMs).toBe(6250)
    expect(webmRes.recording!.hasAudio).toBe(false)

    expect(corruptRes.ok).toBe(false)
    expect(corruptRes.error).toMatch(/video stream/i)
  })

  it('retries only incomplete stages without duplicating Recording and marks missing if file vanished', async () => {
    const clipPath = path.join(externalDir, 'retry-me.mp4')
    await fsp.writeFile(clipPath, 'RETRY-BYTES')

    let failProxyOnce = true
    const seenStagesOnRetry: string[] = []
    const baseSpawn = mockState.spawnImpl!
    mockState.spawnImpl = (cmd: string, args: string[]) => {
      if (failProxyOnce && args.includes('-progress')) {
        failProxyOnce = false
        const proc = createFakeProcess()
        setTimeout(() => {
          proc.stderr.emit('data', 'Simulated encoder failure\n')
          proc.emit('close', 1)
        }, 5)
        return proc
      }
      return baseSpawn(cmd, args)
    }

    const [firstRun] = await service.importMedia([clipPath], { awaitCompletion: true })
    expect(firstRun.ok).toBe(false)
    const recId = store.getState().recordings[0].id
    // Probe and thumbnail already persisted before proxy failed
    expect(store.getState().recordings[0].durationMs).toBe(8500)
    expect(store.getState().recordings[0].thumbnailPath).toContain('-thumb.jpg')
    expect(store.getState().recordings[0].proxyPath).toBeUndefined()

    const unsub = service.subscribeIngestProgress((job) => {
      if (job.recordingId === recId) seenStagesOnRetry.push(job.stage)
    })
    const retryRes = await service.retryIngest(recId)
    unsub()

    expect(retryRes.ok).toBe(true)
    expect(store.getState().recordings).toHaveLength(1)
    expect(store.getState().recordings[0].proxyPath).toContain('-proxy.mp4')
    // Did not re-run probing or thumbnail when already complete
    expect(seenStagesOnRetry[0]).toBe('proxy')
    expect(seenStagesOnRetry[seenStagesOnRetry.length - 1]).toBe('ready')

    // Missing source on retry marks missing: true
    await fsp.unlink(store.getState().recordings[0].filePath)
    const missingRetry = await service.retryIngest(recId)
    expect(missingRetry.ok).toBe(false)
    expect(store.getState().recordings[0].missing).toBe(true)
  })

  it('relocates missing media via locateMedia, clears missing flag, and regenerates thumb/proxy', async () => {
    const recId = 'rec-missing-1'
    await store.addOrUpdateRecording({
      id: recId,
      name: 'Lost Clip',
      filePath: path.join(mediaDir, 'gone.mp4'),
      durationMs: 1000,
      hasAudio: false,
      thumbnailPath: '',
      missing: true,
      createdAt: 1000,
    })

    showOpenDialogMock.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await service.locateMedia(recId)).toBeNull()

    const relocatedSource = path.join(externalDir, 'found-clip.mp4')
    await fsp.writeFile(relocatedSource, 'FOUND-VIDEO')
    showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [relocatedSource] })

    const updated = await service.locateMedia(recId)
    expect(updated).not.toBeNull()
    expect(updated!.missing).toBe(false)
    expect(updated!.durationMs).toBe(8500)
    expect(updated!.hasAudio).toBe(true)
    expect(updated!.thumbnailPath).toContain(`${recId}-thumb.jpg`)
    expect(updated!.proxyPath).toContain(`${recId}-proxy.mp4`)
    expect(updated!.filePath.startsWith(mediaDir)).toBe(true)
  })

  it('ingestRecordedSession awaits ensureLoaded() so pre-existing studio session is preserved', async () => {
    // Write a pre-existing persisted Studio session before store is loaded
    const existingStore = new StudioStore({
      sessionFilePath: path.join(tempDir, 'userData', 'virtual-studio-session.json'),
      actionDebounceMs: 0,
    })
    await existingStore.addOrUpdateRecording(
      {
        id: 'existing-1',
        name: 'Existing Clip',
        filePath: path.join(demothatDir, 'existing.mp4'),
        durationMs: 5000,
        hasAudio: true,
        thumbnailPath: '',
        createdAt: 500,
      },
      true,
    )
    await existingStore.saveToDisk()
    existingStore.dispose()

    const recordedScreen = path.join(demothatDir, 'DemoThat-recording-9000-screen.mp4')
    const recordedWebcam = path.join(demothatDir, 'DemoThat-recording-9000-webcam.mp4')
    const recordedMeta = path.join(demothatDir, 'DemoThat-recording-9000.json')
    await fsp.writeFile(recordedScreen, 'SCREEN')
    await fsp.writeFile(recordedWebcam, 'WEBCAM')
    await fsp.writeFile(recordedMeta, '{}')

    const res = await service.ingestRecordedSession({
      screenVideoPath: recordedScreen,
      webcamVideoPath: recordedWebcam,
      metadataPath: recordedMeta,
      recordingStartTime: 9000,
      awaitCompletion: true,
    })

    expect(res.ok).toBe(true)
    const state = store.getState()
    expect(state.recordings.map((r) => r.id)).toContain('existing-1')
    expect(state.recordings).toHaveLength(2)
    expect(state.playlist).toEqual([{ recordingId: 'existing-1', loop: false }])

    const added = state.recordings.find((r) => r.id === res.recording!.id)!
    expect(added.filePath).toBe(recordedScreen)
    expect(added.projectMetaPath).toBe(recordedMeta)
    expect(added.webcamVideoPath).toBe(recordedWebcam)
  })
})

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
process.env.APP_ROOT = repoRoot

const realFfmpegPath = (() => {
  try {
    const candidate = getFFmpegPath()
    return fs.existsSync(candidate) ? candidate : null
  } catch {
    return null
  }
})()

describe.skipIf(realFfmpegPath === null)('MediaIngestService (real ffmpeg)', () => {
  let tempDir: string
  let store: StudioStore
  let service: MediaIngestService

  beforeEach(async () => {
    mockState.useRealSpawn = true
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'media-ingest-real-'))
    store = new StudioStore({
      sessionFilePath: path.join(tempDir, 'userData', 'virtual-studio-session.json'),
      persistDebounceMs: 10,
      actionDebounceMs: 0,
    })
    service = new MediaIngestService({
      store,
      ffmpegPath: realFfmpegPath as string,
      mediaDir: path.join(tempDir, 'userData', 'studio-media'),
      demothatDir: path.join(tempDir, 'home', '.demothat'),
    })
  })

  afterEach(async () => {
    await service.waitForIdle()
    mockState.useRealSpawn = false
    store.dispose()
    await fsp.rm(tempDir, { recursive: true, force: true })
  })

  it('probes, skips leading black frames for thumbnail, and generates audio-bearing <=480px proxy', async () => {
    const { execFileSync, spawnSync } = await import('node:child_process')
    const sourceVideo = path.join(tempDir, 'intro-black-then-testsrc.mp4')

    // 0.5s pure black intro followed by 1.5s testsrc2 (1280x720) + 440Hz audio
    execFileSync(realFfmpegPath as string, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=1280x720:r=30:d=0.5',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=1280x720:r=30:d=1.5',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:d=2.0',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map',
      '[v]',
      '-map',
      '2:a',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      sourceVideo,
    ])

    const [result] = await service.importMedia([sourceVideo], { awaitCompletion: true })
    expect(result.ok).toBe(true)
    const rec = result.recording!
    expect(rec.durationMs).toBeGreaterThan(1500)
    expect(rec.durationMs).toBeLessThan(2600)
    expect(rec.hasAudio).toBe(true)

    // Real JPEG thumbnail exists and is non-black
    const thumbBytes = await fsp.readFile(rec.thumbnailPath)
    expect(thumbBytes[0]).toBe(0xff)
    expect(thumbBytes[1]).toBe(0xd8)

    const thumbProbe = spawnSync(
      realFfmpegPath as string,
      [
        '-hide_banner',
        '-loglevel',
        'info',
        '-i',
        rec.thumbnailPath,
        '-vf',
        'signalstats,metadata=print',
        '-f',
        'null',
        '-',
      ],
      { encoding: 'utf8' },
    )
    const thumbStats = parseSignalStatsFrames(thumbProbe.stderr ?? '')
    expect(thumbStats).toHaveLength(1)
    expect(thumbStats[0].yMax).toBeGreaterThan(24)
    expect(thumbStats[0].yMax - thumbStats[0].yMin).toBeGreaterThanOrEqual(14)

    // Real hover proxy exists, is <=480px wide, and retains AAC audio
    expect(rec.proxyPath).toBeTruthy()
    const proxyProbe = spawnSync(realFfmpegPath as string, ['-hide_banner', '-i', rec.proxyPath!], {
      encoding: 'utf8',
    })
    const proxyAudio = parseAudioInfo(proxyProbe.stderr ?? '')
    const proxySize = parseVideoSize(proxyProbe.stderr ?? '')
    expect(proxyAudio.hasAudio).toBe(true)
    expect(proxySize).toEqual({ width: 480, height: 270 })
  }, 60_000)

  it('generates silent -an hover proxy for video-only clips without hanging or failing', async () => {
    const { execFileSync, spawnSync } = await import('node:child_process')
    const silentSource = path.join(tempDir, 'silent-clip.mp4')

    execFileSync(realFfmpegPath as string, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=640x360:r=15:d=1',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-an',
      silentSource,
    ])

    const [result] = await service.importMedia([silentSource], { awaitCompletion: true })
    expect(result.ok).toBe(true)
    expect(result.recording!.hasAudio).toBe(false)
    expect(result.recording!.durationMs).toBeGreaterThan(700)
    expect(result.recording!.proxyPath).toBeTruthy()

    const proxyProbe = spawnSync(realFfmpegPath as string, ['-hide_banner', '-i', result.recording!.proxyPath!], {
      encoding: 'utf8',
    })
    expect(parseAudioInfo(proxyProbe.stderr ?? '').hasAudio).toBe(false)
    expect(parseVideoSize(proxyProbe.stderr ?? '')).toEqual({ width: 480, height: 270 })
  }, 60_000)
})
