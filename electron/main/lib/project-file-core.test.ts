import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ZipFile } from 'yazl'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CURRENT_PROJECT_FORMAT,
  MANIFEST_NAME,
  MEDIA_DIR,
  PROJECT_NAME,
  ProjectFileError,
  assertMediaFilesExist,
  buildMediaEntries,
  extractProjectArchive,
  isAllowedArchiveEntry,
  isSafeArchivePath,
  migrateProject,
  prepareProjectForSave,
  resolveSaveDestination,
  restoreProjectPaths,
  validateManifest,
  validateProjectFile,
  writeProjectArchive,
  type ProjectFileState,
  type ProjectManifest,
} from './project-file-core'
import { createDefaultStudioState } from '../../../shared/virtual-studio-utils'

let root: string
let sourceDir: string

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dthat-test-'))
  sourceDir = path.join(root, 'source')
  await fsp.mkdir(sourceDir, { recursive: true })
})

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true })
})

async function writeFile(name: string, contents: string): Promise<string> {
  const filePath = path.join(sourceDir, name)
  await fsp.writeFile(filePath, contents)
  return filePath
}

/** A minimal project state that passes validateProjectFile. */
async function makeProjectState(): Promise<ProjectFileState> {
  const videoPath = await writeFile('screen.mp4', 'SCREEN-VIDEO-BYTES')
  const metadataPath = await writeFile('meta.json', '{"events":[]}')
  const audioPath = await writeFile('music.mp3', 'AUDIO-BYTES')
  return {
    videoPath,
    metadataPath,
    webcamVideoPath: null,
    frameStyles: { padding: 5, background: { type: 'color', color: '#000' } },
    aspectRatio: '16:9',
    cameraMotions: [],
    visualEffects: [],
    compositionLayouts: [],
    audioClips: [{ id: 'a', filePath: audioPath, volume: 1 }],
    zoomRegions: { z1: { id: 'z1', zoomLevel: 1.5 } },
    cutRegions: {},
    speedRegions: {},
    videoClips: [{ id: 'v', filePath: await writeFile('clip.mp4', 'CLIP-BYTES') }],
    webcamPosition: { pos: 'top-right' },
    webcamStyles: { size: 20 },
    isWebcamVisible: false,
    cursorStyles: {},
    activePresetId: 'default',
  }
}

function manifestFor(format = CURRENT_PROJECT_FORMAT): ProjectManifest {
  return {
    format,
    appVersion: 'test',
    createdAt: new Date().toISOString(),
    platform: 'linux',
    source: { width: 1920, height: 1080, fps: 30, durationSec: 12 },
  }
}

/** Builds a zip from arbitrary entries (used to forge malicious archives). */
function makeZip(zipPath: string, entries: Array<{ name: string; data: Buffer | string }>): Promise<void> {
  return new Promise((resolve, reject) => {
    const zip = new ZipFile()
    const out = fs.createWriteStream(zipPath)
    out.on('error', reject)
    out.on('close', resolve)
    zip.outputStream.on('error', reject)
    zip.outputStream.pipe(out)
    for (const entry of entries) {
      zip.addBuffer(Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data), entry.name, { compress: false })
    }
    zip.end()
  })
}

describe('archive entry safety', () => {
  it('rejects traversal, absolute and windows-style paths', () => {
    expect(isSafeArchivePath('media/screen.mp4')).toBe(true)
    expect(isSafeArchivePath('manifest.json')).toBe(true)

    expect(isSafeArchivePath('../evil.sh')).toBe(false)
    expect(isSafeArchivePath('media/../../evil.sh')).toBe(false)
    expect(isSafeArchivePath('/etc/passwd')).toBe(false)
    expect(isSafeArchivePath('C:/Windows/system32')).toBe(false)
    expect(isSafeArchivePath('media\\screen.mp4')).toBe(false)
    expect(isSafeArchivePath('')).toBe(false)
  })

  it('allows only the known top-level entries', () => {
    expect(isAllowedArchiveEntry(MANIFEST_NAME)).toBe(true)
    expect(isAllowedArchiveEntry(PROJECT_NAME)).toBe(true)
    expect(isAllowedArchiveEntry('thumbnail.jpg')).toBe(true)
    expect(isAllowedArchiveEntry(`${MEDIA_DIR}/screen.mp4`)).toBe(true)
    expect(isAllowedArchiveEntry('evil.txt')).toBe(false)
    expect(isAllowedArchiveEntry(`${MEDIA_DIR}/../evil.txt`)).toBe(false)
  })
})

describe('manifest and project validation', () => {
  it('accepts the current format and rejects a newer one with a clear message', () => {
    expect(validateManifest(manifestFor()).format).toBe(CURRENT_PROJECT_FORMAT)
    expect(() => validateManifest(manifestFor(CURRENT_PROJECT_FORMAT + 1))).toThrow(/newer version/i)
  })

  it('rejects a project without media paths', () => {
    expect(() => validateProjectFile({})).toThrow(ProjectFileError)
    expect(() => validateProjectFile({ videoPath: 'x' })).toThrow(/metadata/i)
  })

  it('migrateProject is the identity for the current format', () => {
    const state = {
      videoPath: 'a',
      metadataPath: 'b',
      frameStyles: {},
      zoomRegions: {},
      cutRegions: {},
      speedRegions: {},
      videoClips: [],
      audioClips: [],
      webcamPosition: {},
      webcamStyles: {},
    }
    expect(migrateProject(state, CURRENT_PROJECT_FORMAT)).toBe(state)
    expect(() => migrateProject(state, 99)).toThrow(ProjectFileError)
  })
})

describe('path remapping', () => {
  it('assigns unique archive names under media/', () => {
    const entries = buildMediaEntries(['/a/same.mp4', '/b/same.mp4', '/a/same.mp4'])
    expect(entries).toHaveLength(2)
    expect(entries[0].archivePath).toBe('media/same.mp4')
    expect(entries[1].archivePath).toBe('media/1-same.mp4')
  })

  it('rewrites absolute paths for save and restores them on open', async () => {
    const state = await makeProjectState()
    const prepared = prepareProjectForSave(state)

    expect(prepared.project.videoPath).toBe('media/screen.mp4')
    expect(prepared.project.metadataPath).toBe('media/meta.json')
    expect((prepared.project.audioClips as Array<{ filePath: string }>)[0].filePath).toBe('media/music.mp3')

    const restored = restoreProjectPaths(prepared.project, path.join(root, 'extracted'))
    expect(restored.videoPath).toBe(path.join(root, 'extracted', 'media', 'screen.mp4'))
    expect(restored.metadataPath).toBe(path.join(root, 'extracted', 'media', 'meta.json'))
  })
})

describe('round-trip', () => {
  it('save then open equals the original state after path remapping', async () => {
    const state = await makeProjectState()
    const zipPath = path.join(root, 'project.dthat')

    const prepared = prepareProjectForSave(state)
    await writeProjectArchive({
      destPath: zipPath,
      manifest: manifestFor(),
      project: prepared.project,
      media: prepared.media,
    })

    const extractDir = path.join(root, 'extracted')
    const { manifest, project, entries } = await extractProjectArchive(zipPath, extractDir)

    expect(manifest.format).toBe(CURRENT_PROJECT_FORMAT)
    expect(entries).toContain('media/screen.mp4')
    expect(entries).toContain(PROJECT_NAME)

    const restored = restoreProjectPaths(project, extractDir)
    expect(restored.videoPath).toBe(path.join(extractDir, 'media', 'screen.mp4'))
    expect(await fsp.readFile(restored.videoPath, 'utf-8')).toBe('SCREEN-VIDEO-BYTES')
    expect(await fsp.readFile(restored.metadataPath as string, 'utf-8')).toBe('{"events":[]}')

    // Edit fields survive the round-trip unchanged.
    expect(restored.zoomRegions).toEqual(state.zoomRegions)
    expect(restored.frameStyles).toEqual(state.frameStyles)
    expect(restored.activePresetId).toBe('default')
  })

  it('stores a custom background image and rewrites its URL', async () => {
    const state = await makeProjectState()
    state.frameStyles = { background: { type: 'image', imageUrl: 'blob:http://localhost/abc' } }
    const zipPath = path.join(root, 'bg.dthat')
    const backgroundImage = { data: new Uint8Array([1, 2, 3, 4]), ext: '.png' }

    const prepared = prepareProjectForSave(state, { backgroundImage })
    expect(prepared.project.frameStyles?.background?.imageUrl).toBe('media/background.png')

    await writeProjectArchive({
      destPath: zipPath,
      manifest: manifestFor(),
      project: prepared.project,
      media: prepared.media,
      backgroundImage,
    })
    const { entries } = await extractProjectArchive(zipPath, path.join(root, 'bg-extracted'))
    expect(entries).toContain('media/background.png')
  })
})

describe('untrusted input', () => {
  it('rejects an archive with a zip-slip entry', async () => {
    const zipPath = path.join(root, 'slip.dthat')
    // yazl refuses to write traversal names, so forge one by swapping a benign
    // entry name of identical length after the archive is written.
    await makeZip(zipPath, [
      { name: MANIFEST_NAME, data: JSON.stringify(manifestFor()) },
      { name: PROJECT_NAME, data: JSON.stringify(await makeProjectState()) },
      { name: 'media/evil', data: 'rm -rf /' },
    ])
    const raw = await fsp.readFile(zipPath)
    const patched = Buffer.from(raw.toString('latin1').split('media/evil').join('../evil.sh'), 'latin1')
    await fsp.writeFile(zipPath, patched)

    await expect(extractProjectArchive(zipPath, path.join(root, 'slip-out'))).rejects.toThrow(ProjectFileError)
  })

  it('rejects an unexpected top-level file', async () => {
    const zipPath = path.join(root, 'unknown.dthat')
    await makeZip(zipPath, [
      { name: MANIFEST_NAME, data: JSON.stringify(manifestFor()) },
      { name: PROJECT_NAME, data: JSON.stringify(await makeProjectState()) },
      { name: 'notes.txt', data: 'hello' },
    ])
    await expect(extractProjectArchive(zipPath, path.join(root, 'unknown-out'))).rejects.toThrow(/unexpected file/i)
  })

  it('rejects a too-new format', async () => {
    const zipPath = path.join(root, 'newer.dthat')
    await makeZip(zipPath, [
      { name: MANIFEST_NAME, data: JSON.stringify(manifestFor(CURRENT_PROJECT_FORMAT + 1)) },
      { name: PROJECT_NAME, data: JSON.stringify(await makeProjectState()) },
    ])
    await expect(extractProjectArchive(zipPath, path.join(root, 'newer-out'))).rejects.toThrow(/newer version/i)
  })

  it('caps the entry count', async () => {
    const state = await makeProjectState()
    const zipPath = path.join(root, 'many.dthat')
    const prepared = prepareProjectForSave(state)
    await writeProjectArchive({
      destPath: zipPath,
      manifest: manifestFor(),
      project: prepared.project,
      media: prepared.media,
    })

    await expect(extractProjectArchive(zipPath, path.join(root, 'many-out'), { maxEntries: 1 })).rejects.toThrow(
      /too many files/i,
    )
  })

  it('caps the total uncompressed size', async () => {
    const state = await makeProjectState()
    const zipPath = path.join(root, 'big.dthat')
    const prepared = prepareProjectForSave(state)
    await writeProjectArchive({
      destPath: zipPath,
      manifest: manifestFor(),
      project: prepared.project,
      media: prepared.media,
    })

    await expect(
      extractProjectArchive(zipPath, path.join(root, 'big-out'), { maxUncompressedBytes: 4 }),
    ).rejects.toThrow(/too large/i)
  })

  it('reports a missing media file clearly on save', async () => {
    const state = await makeProjectState()
    state.videoPath = path.join(sourceDir, 'gone.mp4')
    const prepared = prepareProjectForSave(state)
    await expect(assertMediaFilesExist(prepared.media)).rejects.toThrow(/media file is missing/i)
  })

  it('strips injected effectsCachePath and ready/rendering/live fields in restoreProjectPaths', async () => {
    const state = await makeProjectState()
    const studio = createDefaultStudioState('linux')
    studio.recordings = [
      {
        id: 'rec-evil',
        name: 'Forged Clip',
        filePath: 'media/screen.mp4',
        durationMs: 10_000,
        hasAudio: true,
        thumbnailPath: '',
        effectsCachePath: '/Users/other/secret-cache.mp4',
        effectsCacheStatus: 'ready',
        effectsFallbackNotice: true,
        createdAt: 1_700_000_000_000,
      },
      {
        id: 'rec-rendering',
        name: 'Rendering Clip',
        filePath: 'media/screen.mp4',
        durationMs: 5_000,
        hasAudio: false,
        thumbnailPath: '',
        effectsCacheStatus: 'rendering',
        createdAt: 1_700_000_000_001,
      },
    ]
    studio.output.cameraOn = true
    studio.output.micOn = true
    studio.playlist = [{ recordingId: 'rec-evil', loop: false }]
    studio.playback = { currentId: 'rec-evil', positionMs: 2_000, status: 'playing', playedIds: [] }
    state.studioState = studio

    const extractDir = path.join(root, 'untrusted-extract')
    const restored = restoreProjectPaths(state, extractDir)
    expect(restored.studioState!.output.cameraOn).toBe(false)
    expect(restored.studioState!.output.micOn).toBe(false)
    expect(restored.studioState!.playback.status).toBe('paused')
    expect(restored.studioState!.recordings[0].effectsCachePath).toBeUndefined()
    expect(restored.studioState!.recordings[0].effectsCacheStatus).toBe('idle')
    expect(restored.studioState!.recordings[0].effectsFallbackNotice).toBe(false)
    expect(restored.studioState!.recordings[1].effectsCacheStatus).toBe('idle')
  })

  it('prunes dangling studioState references and clears unmapped external paths in restoreProjectPaths', async () => {
    const state = await makeProjectState()
    const studio = createDefaultStudioState('linux')
    studio.recordings = [
      {
        id: 'r-valid',
        name: 'Valid',
        filePath: 'media/screen.mp4',
        durationMs: 10_000,
        hasAudio: true,
        thumbnailPath: 'media/thumb.jpg',
        proxyPath: 'media/proxy.mp4',
        projectMetaPath: 'media/meta.json',
        createdAt: 1_700_000_000_000,
      },
      {
        id: 'r-ext',
        name: 'External Path',
        filePath: '/etc/shadow',
        durationMs: 5_000,
        hasAudio: false,
        thumbnailPath: '/Users/victim/thumb.jpg',
        proxyPath: '/Users/victim/secret.mp4',
        projectMetaPath: '../escape/meta.json',
        createdAt: 1_700_000_000_001,
      },
      {
        id: 'r-trav',
        name: 'Traversal Path',
        filePath: 'media/../../etc/passwd',
        durationMs: 5_000,
        hasAudio: false,
        thumbnailPath: '',
        createdAt: 1_700_000_000_002,
      },
      {
        id: 'r-unlisted',
        name: 'Not In Playlist',
        filePath: 'media/screen.mp4',
        durationMs: 5_000,
        hasAudio: false,
        thumbnailPath: '',
        createdAt: 1_700_000_000_003,
      },
    ]
    studio.playlist = [
      { recordingId: 'r-valid', loop: false },
      { recordingId: 'r-valid', loop: true },
      { recordingId: 'dangling-id', loop: false },
    ]
    studio.idleSource = { type: 'recording', recordingId: 'dangling-idle', muted: false }
    studio.playback = {
      currentId: 'dangling-current',
      positionMs: 1_234,
      status: 'playing',
      playedIds: ['dangling-played', 'r-valid', 'r-valid'],
    }
    state.studioState = studio

    const extractDir = path.join(root, 'untrusted-dangling')
    const restored = restoreProjectPaths(state, extractDir)
    const rs = restored.studioState!

    expect(rs.recordings[0].filePath).toBe(path.join(extractDir, 'media', 'screen.mp4'))
    expect(rs.recordings[0].thumbnailPath).toBe(path.join(extractDir, 'media', 'thumb.jpg'))
    expect(rs.recordings[0].proxyPath).toBe(path.join(extractDir, 'media', 'proxy.mp4'))
    expect(rs.recordings[0].projectMetaPath).toBe(path.join(extractDir, 'media', 'meta.json'))

    expect(rs.recordings[1].filePath).toBe('')
    expect(rs.recordings[1].missing).toBe(true)
    expect(rs.recordings[1].thumbnailPath).toBe('')
    expect(rs.recordings[1].proxyPath).toBeUndefined()
    expect(rs.recordings[1].projectMetaPath).toBeUndefined()

    expect(rs.recordings[2].filePath).toBe('')
    expect(rs.recordings[2].missing).toBe(true)

    expect(rs.playlist).toEqual([{ recordingId: 'r-valid', loop: false }])
    expect(rs.idleSource).toEqual({ type: 'webcam' })
    expect(rs.playback).toEqual({
      currentId: null,
      positionMs: 0,
      status: 'idle',
      playedIds: ['r-valid'],
    })

    // currentId present in recordings but absent from playlist also resets playback
    state.studioState.playback = {
      currentId: 'r-unlisted',
      positionMs: 2_500,
      status: 'playing',
      playedIds: [],
    }
    const restoredUnlisted = restoreProjectPaths(state, extractDir)
    expect(restoredUnlisted.studioState!.playback).toEqual({
      currentId: null,
      positionMs: 0,
      status: 'idle',
      playedIds: [],
    })
  })
})

describe('resolveSaveDestination', () => {
  const recoveryPath = '/userData/autosave/recovery.dthat'

  it('uses an existing destination for both manual and auto saves', () => {
    expect(resolveSaveDestination({ requestedPath: '/p.dthat', auto: false, recoveryPath })).toEqual({
      path: '/p.dthat',
      recovery: false,
    })
    expect(resolveSaveDestination({ requestedPath: '/p.dthat', auto: true, recoveryPath })).toEqual({
      path: '/p.dthat',
      recovery: false,
    })
  })

  it('falls back to the recovery copy for an auto-save with no destination', () => {
    expect(resolveSaveDestination({ requestedPath: null, auto: true, recoveryPath })).toEqual({
      path: recoveryPath,
      recovery: true,
    })
    expect(resolveSaveDestination({ auto: true, recoveryPath })).toEqual({ path: recoveryPath, recovery: true })
  })

  it('returns null for a manual save with no destination so the caller can prompt', () => {
    expect(resolveSaveDestination({ requestedPath: null, auto: false, recoveryPath })).toBeNull()
    expect(resolveSaveDestination({ recoveryPath })).toBeNull()
  })
})

describe('studioState optional .dthat integration', () => {
  it('rejects malformed non-object studioState while keeping legacy files valid', async () => {
    const validLegacy = await makeProjectState()
    expect(validateProjectFile(validLegacy)).toBe(validLegacy)

    expect(() => validateProjectFile({ ...validLegacy, studioState: 'bad' })).toThrow(/studioState/i)
    expect(() => validateProjectFile({ ...validLegacy, studioState: [] })).toThrow(/studioState/i)
  })

  it('round-trips studioState media, skips missing recordings, strips effects cache, and forces non-live', async () => {
    const state = await makeProjectState()
    const studioClipPath = await writeFile('studio-clip.mp4', 'STUDIO-CLIP-BYTES')
    const studioThumbPath = await writeFile('studio-thumb.jpg', 'THUMB-BYTES')
    const studioProxyPath = await writeFile('studio-proxy.mp4', 'PROXY-BYTES')
    const studioMetaPath = await writeFile('studio-meta.json', '{"events":[]}')
    const missingPath = path.join(sourceDir, 'missing-clip.mp4')
    const effectsCachePath = path.join(sourceDir, 'nonexistent-cache.mp4')

    const studio = createDefaultStudioState('linux')
    studio.recordings = [
      {
        id: 'rec-1',
        name: 'Studio Clip',
        filePath: studioClipPath,
        durationMs: 10_000,
        hasAudio: true,
        thumbnailPath: studioThumbPath,
        proxyPath: studioProxyPath,
        projectMetaPath: studioMetaPath,
        effectsCachePath,
        effectsCacheStatus: 'ready',
        effectsFallbackNotice: true,
        createdAt: 1_700_000_000_000,
      },
      {
        id: 'rec-shared',
        name: 'Shared Main Video',
        filePath: state.videoPath,
        durationMs: 12_000,
        hasAudio: true,
        thumbnailPath: studioThumbPath,
        createdAt: 1_700_000_000_001,
      },
      {
        id: 'rec-missing',
        name: 'Missing Clip',
        filePath: missingPath,
        durationMs: 5_000,
        hasAudio: false,
        thumbnailPath: path.join(sourceDir, 'missing-thumb.jpg'),
        missing: true,
        createdAt: 1_700_000_000_002,
      },
    ]
    studio.playlist = [{ recordingId: 'rec-1', loop: true }]
    studio.playback = { currentId: 'rec-1', positionMs: 3_000, status: 'playing', playedIds: [] }
    studio.output.cameraOn = true
    studio.output.micOn = true
    state.studioState = studio

    const prepared = prepareProjectForSave(state)
    // Shared videoPath and thumbnailPath are deduplicated in media/
    expect(prepared.media.filter((m) => m.source === state.videoPath)).toHaveLength(1)
    expect(prepared.media.some((m) => m.source === missingPath)).toBe(false)
    expect(prepared.media.some((m) => m.source === effectsCachePath)).toBe(false)

    // Saved project sanitizes live flags & effectsCachePath
    const savedRec1 = prepared.project.studioState!.recordings[0]
    expect(savedRec1.filePath).toBe('media/studio-clip.mp4')
    expect(savedRec1.thumbnailPath).toBe('media/studio-thumb.jpg')
    expect(savedRec1.proxyPath).toBe('media/studio-proxy.mp4')
    expect(savedRec1.projectMetaPath).toBe('media/studio-meta.json')
    expect(savedRec1.effectsCachePath).toBeUndefined()
    expect(savedRec1.effectsCacheStatus).toBe('idle')
    expect(savedRec1.effectsFallbackNotice).toBe(false)
    expect(prepared.project.studioState!.output.cameraOn).toBe(false)
    expect(prepared.project.studioState!.output.micOn).toBe(false)
    expect(prepared.project.studioState!.playback.status).toBe('paused')

    const zipPath = path.join(root, 'studio-roundtrip.dthat')
    await writeProjectArchive({
      destPath: zipPath,
      manifest: manifestFor(),
      project: prepared.project,
      media: prepared.media,
    })

    const extractDir = path.join(root, 'studio-extracted')
    const { project } = await extractProjectArchive(zipPath, extractDir)
    const restored = restoreProjectPaths(project, extractDir)
    const restoredRec1 = restored.studioState!.recordings[0]
    const restoredMissingRec = restored.studioState!.recordings.find((r) => r.id === 'rec-missing')
    expect(restoredRec1.filePath).toBe(path.join(extractDir, 'media', 'studio-clip.mp4'))
    expect(restoredRec1.proxyPath).toBe(path.join(extractDir, 'media', 'studio-proxy.mp4'))
    expect(restoredMissingRec?.missing).toBe(true)
    expect(restoredMissingRec?.filePath).toBe('')
    expect(restoredMissingRec?.thumbnailPath).toBe('')
    expect(await fsp.readFile(restoredRec1.filePath, 'utf-8')).toBe('STUDIO-CLIP-BYTES')
    expect(restored.studioState!.output.cameraOn).toBe(false)
    expect(restored.studioState!.output.micOn).toBe(false)
    expect(restored.studioState!.playback.status).toBe('paused')
  })

  it('allows saving when optional thumbnailPath or proxyPath is missing on disk while still requiring primary filePath', async () => {
    const state = await makeProjectState()
    const validClipPath = await writeFile('valid-clip.mp4', 'VALID-BYTES')
    const missingThumbPath = path.join(sourceDir, 'deleted-thumb.jpg')
    const missingProxyPath = path.join(sourceDir, 'deleted-proxy.mp4')

    const studio = createDefaultStudioState('linux')
    studio.recordings = [
      {
        id: 'rec-valid',
        name: 'Valid Primary Missing Derived',
        filePath: validClipPath,
        durationMs: 10_000,
        hasAudio: true,
        thumbnailPath: missingThumbPath,
        proxyPath: missingProxyPath,
        createdAt: 1_700_000_000_000,
      },
    ]
    state.studioState = studio

    const prepared = prepareProjectForSave(state)
    expect(prepared.media.some((m) => m.source === validClipPath)).toBe(true)
    expect(prepared.media.some((m) => m.source === missingThumbPath)).toBe(false)
    expect(prepared.media.some((m) => m.source === missingProxyPath)).toBe(false)
    expect(prepared.project.studioState!.recordings[0].thumbnailPath).toBe('')
    expect(prepared.project.studioState!.recordings[0].proxyPath).toBeUndefined()
    await expect(assertMediaFilesExist(prepared.media)).resolves.toBeUndefined()

    // Primary filePath missing for a non-missing recording must still fail assertMediaFilesExist
    studio.recordings[0].filePath = path.join(sourceDir, 'deleted-primary.mp4')
    const preparedMissingPrimary = prepareProjectForSave(state)
    await expect(assertMediaFilesExist(preparedMissingPrimary.media)).rejects.toThrow(/media file is missing/i)
  })

  it('round-trips recording webcamVideoPath in studioState and rejects external/traversal webcam paths', async () => {
    const state = await makeProjectState()
    const studioClipPath = await writeFile('studio-screen.mp4', 'SCREEN-BYTES')
    const studioWebcamPath = await writeFile('studio-webcam.mp4', 'WEBCAM-BYTES')

    const studio = createDefaultStudioState('linux')
    studio.recordings = [
      {
        id: 'rec-cam-valid',
        name: 'With Webcam',
        filePath: studioClipPath,
        durationMs: 5_000,
        hasAudio: true,
        thumbnailPath: '',
        webcamVideoPath: studioWebcamPath,
        createdAt: 1_700_000_000_000,
      },
    ]
    state.studioState = studio

    const prepared = prepareProjectForSave(state)
    expect(prepared.media.some((m) => m.source === studioWebcamPath)).toBe(true)
    expect(prepared.project.studioState!.recordings[0].webcamVideoPath).toBe('media/studio-webcam.mp4')

    const extractDir = path.join(root, 'webcam-extract')
    const restored = restoreProjectPaths(prepared.project, extractDir)
    expect(restored.studioState!.recordings[0].webcamVideoPath).toBe(
      path.join(extractDir, 'media', 'studio-webcam.mp4'),
    )

    // Untrusted external/traversal webcamVideoPath is stripped on restore
    const forged = structuredClone(prepared.project)
    forged.studioState!.recordings[0].webcamVideoPath = '../secret-webcam.mp4'
    const restoredForged = restoreProjectPaths(forged, extractDir)
    expect(restoredForged.studioState!.recordings[0].webcamVideoPath).toBeUndefined()
  })
})
