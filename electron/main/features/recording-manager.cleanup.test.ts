import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDefaultStudioState } from '../../../shared/virtual-studio-utils'

const testPaths = vi.hoisted(() => ({
  userDataDir: '/tmp',
}))

vi.mock('electron', () => ({
  app: {
    getAppPath: vi.fn(() => '/mock/app'),
    getPath: vi.fn((name: string) => (name === 'userData' ? testPaths.userDataDir : '/tmp')),
    isPackaged: false,
  },
  Menu: { buildFromTemplate: vi.fn() },
  Tray: vi.fn(),
  nativeImage: { createFromPath: vi.fn() },
  screen: {
    getPrimaryDisplay: vi.fn(() => ({
      id: 1,
      size: { width: 1920, height: 1080 },
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
    })),
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showMessageBox: vi.fn(), showErrorBox: vi.fn() },
  systemPreferences: { getMediaAccessStatus: vi.fn(() => 'granted'), askForMediaAccess: vi.fn() },
  desktopCapturer: { getSources: vi.fn() },
  shell: { openExternal: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}))

vi.mock('electron-log/main', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}))

vi.mock('../lib/utils', () => ({
  getFFmpegPath: vi.fn(() => '/mock/bin/ffmpeg'),
  ensureDirectoryExists: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../windows/editor-window', () => ({
  createEditorWindow: vi.fn(),
  cleanupEditorFiles: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../windows/temporary-windows', () => ({
  createSavingWindow: vi.fn(),
  createSelectionWindow: vi.fn(),
}))

import { appState } from '../state'
import { cleanupOrphanedRecordings } from './recording-manager'

describe('cleanupOrphanedRecordings (Virtual Studio V2 protection)', () => {
  let tempRoot: string
  let realHome: string
  let symlinkHome: string
  let demothatDir: string
  let prevHome: string | undefined

  beforeEach(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'rm-cleanup-test-'))
    testPaths.userDataDir = path.join(tempRoot, 'userData')
    realHome = path.join(tempRoot, 'real-home')
    symlinkHome = path.join(tempRoot, 'symlink-home')
    demothatDir = path.join(realHome, '.demothat')
    await fsp.mkdir(testPaths.userDataDir, { recursive: true })
    await fsp.mkdir(demothatDir, { recursive: true })
    await fsp.symlink(realHome, symlinkHome)

    prevHome = process.env.HOME
    process.env.HOME = symlinkHome
    appState.currentEditorSessionFiles = null
    appState.currentRecordingSession = null
  })

  afterEach(async () => {
    process.env.HOME = prevHome
    appState.currentEditorSessionFiles = null
    appState.currentRecordingSession = null
    await fsp.rm(tempRoot, { recursive: true, force: true })
  })

  it('protects Studio-referenced files from persisted session across symlinks while deleting true orphans', async () => {
    const protectedVideo = path.join(demothatDir, 'DemoThat-recording-1000-screen.mp4')
    const protectedWebcam = path.join(demothatDir, 'DemoThat-recording-1000-webcam.mp4')
    const protectedMeta = path.join(demothatDir, 'DemoThat-recording-1000.json')
    const editorVideo = path.join(demothatDir, 'DemoThat-recording-2000-screen.mp4')
    const orphanVideo = path.join(demothatDir, 'DemoThat-recording-9999-screen.mp4')
    const orphanWebcam = path.join(demothatDir, 'DemoThat-recording-9999-webcam.mp4')
    const orphanMeta = path.join(demothatDir, 'DemoThat-recording-9999.json')

    await fsp.writeFile(protectedVideo, 'studio-video')
    await fsp.writeFile(protectedWebcam, 'studio-webcam')
    await fsp.writeFile(protectedMeta, '{}')
    await fsp.writeFile(editorVideo, 'editor-video')
    await fsp.writeFile(orphanVideo, 'orphan-video')
    await fsp.writeFile(orphanWebcam, 'orphan-webcam')
    await fsp.writeFile(orphanMeta, '{}')

    // Persist studio session to userData without pre-loading studioStore in memory
    const studioState = createDefaultStudioState('linux')
    studioState.recordings = [
      {
        id: 'studio-1',
        name: 'Studio Recording',
        filePath: protectedVideo,
        durationMs: 10_000,
        hasAudio: true,
        thumbnailPath: path.join(tempRoot, 'thumb.jpg'),
        projectMetaPath: protectedMeta,
        webcamVideoPath: protectedWebcam,
        createdAt: 1000,
      },
    ]
    await fsp.writeFile(
      path.join(testPaths.userDataDir, 'virtual-studio-session.json'),
      JSON.stringify(studioState),
      'utf8',
    )

    appState.currentEditorSessionFiles = {
      screenVideoPath: editorVideo,
      metadataPath: path.join(demothatDir, 'DemoThat-recording-2000.json'),
      recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
    }

    await cleanupOrphanedRecordings()

    // Protected files remain intact even across HOME symlink vs realpath
    await expect(fsp.access(protectedVideo)).resolves.toBeUndefined()
    await expect(fsp.access(protectedWebcam)).resolves.toBeUndefined()
    await expect(fsp.access(protectedMeta)).resolves.toBeUndefined()
    await expect(fsp.access(editorVideo)).resolves.toBeUndefined()

    // Truly orphaned files are deleted
    await expect(fsp.access(orphanVideo)).rejects.toThrow()
    await expect(fsp.access(orphanWebcam)).rejects.toThrow()
    await expect(fsp.access(orphanMeta)).rejects.toThrow()
  })
})
