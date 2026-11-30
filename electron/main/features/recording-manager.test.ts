import { describe, expect, it, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'

const mockSavingWin = {
  close: vi.fn(),
}

const mockEditorWin = {
  isDestroyed: vi.fn(() => false),
  isMinimized: vi.fn(() => false),
  restore: vi.fn(),
  show: vi.fn(),
  focus: vi.fn(),
  webContents: {
    send: vi.fn(),
  },
}

const mockRecorderWin = {
  isDestroyed: vi.fn(() => false),
  minimize: vi.fn(),
  show: vi.fn(),
  close: vi.fn(),
  webContents: {
    send: vi.fn((channel: string) => {
      if (channel === 'recorder:stop-system-audio') {
        markSystemAudioStopped()
      }
      if (channel === 'recorder:stop-screen-capture') {
        markScreenCaptureStopped()
      }
    }),
  },
}

const mockTray = {
  destroy: vi.fn(),
}

vi.mock('electron', () => ({
  app: {
    getAppPath: vi.fn(() => '/mock/app'),
    getPath: vi.fn(() => '/mock/path'),
    isPackaged: false,
  },
  Menu: {
    buildFromTemplate: vi.fn(),
  },
  Tray: vi.fn(),
  nativeImage: {
    createFromPath: vi.fn(),
  },
  screen: {
    getPrimaryDisplay: vi.fn(() => ({
      id: 1,
      size: { width: 1920, height: 1080 },
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
    })),
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
  },
  dialog: {
    showMessageBox: vi.fn(),
    showErrorBox: vi.fn(),
  },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(),
    askForMediaAccess: vi.fn(),
  },
  desktopCapturer: {
    getSources: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
}))

vi.mock('electron-log/main', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}))

const callOrder: string[] = []

vi.mock('node:fs/promises', () => ({
  default: {
    stat: vi.fn().mockResolvedValue({ size: 1024, birthtimeMs: Date.now() }),
    writeFile: vi.fn().mockImplementation(async () => {
      callOrder.push('writeFile:metadata')
    }),
    unlink: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    mkdir: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
  },
}))

vi.mock('node:child_process', () => ({
  spawn: vi.fn((_cmd: string, args: string[]) => {
    callOrder.push(`spawn:${args[0] || 'ffmpeg'}`)
    const proc = Object.assign(new EventEmitter(), {
      stdin: { write: vi.fn(), end: vi.fn() },
      stderr: new EventEmitter(),
      stdout: new EventEmitter(),
      kill: vi.fn(),
    })
    setTimeout(() => {
      if (args.includes('-hide_banner')) {
        proc.stderr.emit('data', 'Duration: 00:00:10.00, start: 0.000000, bitrate: 500 kb/s')
      }
      proc.emit('close', 0)
    }, 5)
    return proc
  }),
}))

vi.mock('./cursor-manager', () => ({
  getCursorScale: vi.fn(() => 1),
  restoreOriginalCursorScale: vi.fn(),
  resetCursorScale: vi.fn(),
}))

vi.mock('./clean-demo-mode', () => ({
  applyCleanDemoMode: vi.fn().mockResolvedValue(undefined),
  restoreCleanDemoMode: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../windows/editor-window', () => ({
  createEditorWindow: vi.fn(),
  cleanupEditorFiles: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../windows/recorder-window', () => ({
  createRecorderWindow: vi.fn(),
  showRecorderWindow: vi.fn(),
}))

vi.mock('./virtual-studio/media-ingest', () => ({
  mediaIngest: {
    ingestRecordedSession: vi.fn().mockResolvedValue({
      ok: true,
      sourcePath: '/tmp/studio-screen.mp4',
      recording: {
        id: 'rec-studio-1',
        name: 'Studio Clip',
        filePath: '/tmp/studio-screen.mp4',
        durationMs: 0,
        hasAudio: false,
        thumbnailPath: '',
        createdAt: 1000,
      },
    }),
  },
}))

vi.mock('../windows/temporary-windows', () => ({
  createSavingWindow: vi.fn(),
  createSelectionWindow: vi.fn(),
}))

vi.mock('./mouse-tracker', () => ({
  createMouseTracker: vi.fn(),
}))

vi.mock('./cursor-helper', () => ({
  isCursorHelperAvailable: vi.fn().mockResolvedValue(false),
  startCursorHelper: vi.fn().mockResolvedValue(null),
  stopCursorHelper: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./cursor-helper-preference', () => ({
  isEmbeddedOnlyDesktop: vi.fn().mockReturnValue(false),
  rememberEmbeddedOnlyDesktop: vi.fn(),
}))

vi.mock('../lib/utils', () => ({
  getFFmpegPath: vi.fn(() => '/mock/ffmpeg'),
  ensureDirectoryExists: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./audio-tracks', () => ({
  probeAudioTracks: vi.fn().mockImplementation(async (filePath: string) => {
    callOrder.push(`probeAudioTracks:${filePath}`)
    return [
      { index: 0, kind: 'mic', name: 'mic', codec: 'aac', channels: 1, sampleRate: 48000 },
      { index: 1, kind: 'system', name: 'system', codec: 'aac', channels: 2, sampleRate: 48000 },
    ]
  }),
}))

vi.mock('./recording-splice', () => ({
  spliceRecordingIntoProject: vi.fn().mockResolvedValue({
    screenVideoPath: '/tmp/spliced-screen.mp4',
    metadataPath: '/tmp/spliced.json',
    webcamVideoPath: undefined,
    addedDuration: 3.5,
  }),
}))

import {
  stopRecording,
  cancelRecording,
  cleanupAndDiscard,
  startStudioRecording,
  markSystemAudioStopped,
  markScreenCaptureStopped,
  getVideoStartTime,
} from './recording-manager'
import { appState } from '../state'
import { dialog } from 'electron'
import { probeAudioTracks } from './audio-tracks'
import { createEditorWindow, cleanupEditorFiles } from '../windows/editor-window'
import { showRecorderWindow } from '../windows/recorder-window'
import { mediaIngest } from './virtual-studio/media-ingest'
import fsPromises from 'node:fs/promises'
import type { Stats } from 'node:fs'

describe('recording-manager', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    callOrder.length = 0
    vi.mocked(fsPromises.stat).mockResolvedValue({ size: 1024, birthtimeMs: Date.now() } as unknown as Stats)
    mockEditorWin.isDestroyed.mockReturnValue(false)
    mockEditorWin.isMinimized.mockReturnValue(false)
    mockRecorderWin.isDestroyed.mockReturnValue(false)
    appState.recordingTarget = 'new-project'
    appState.pendingClipInsertTime = null
    appState.currentRecordingSession = null
    appState.currentEditorSessionFiles = null
    appState.editorWin = null
    appState.recorderWin = null
    appState.savingWin = null
    appState.selectionWin = null
    appState.tray = null
    appState.ffmpegProcess = null
    appState.editorProjectDirty = false
  })

  describe('stopRecording', () => {
    it('executes muxSystemAudio BEFORE processAndSaveMetadata so probeAudioTracks reads muxed audio tracks', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.tray = mockTray as any
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/test-screen.mp4',
        metadataPath: '/tmp/test.json',
        systemAudioPath: '/tmp/test-system.webm',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
        hasMicAudio: true,
      }
      appState.recordedMouseEvents = []
      appState.ffmpegProcess = null

      await stopRecording()

      // Verify probeAudioTracks was called with the screenVideoPath
      expect(probeAudioTracks).toHaveBeenCalledWith('/tmp/test-screen.mp4')

      // Find indices of mux spawn, probeAudioTracks, and metadata file write
      const muxIndex = callOrder.findIndex((entry) => entry.startsWith('spawn:'))
      const probeIndex = callOrder.findIndex((entry) => entry.startsWith('probeAudioTracks:'))
      const writeMetaIndex = callOrder.findIndex((entry) => entry === 'writeFile:metadata')

      expect(muxIndex).toBeGreaterThanOrEqual(0)
      expect(probeIndex).toBeGreaterThan(muxIndex)
      expect(writeMetaIndex).toBeGreaterThan(probeIndex)
    })

    it('preserves pristine videoStartTime before mux and shifts mouse events correctly when systemAudioPath is present', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.tray = mockTray as any

      const T = Date.now() - 10000
      appState.recordingStartTime = T
      appState.cursorSamplesAreVideoTimed = false
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/test-screen.mp4',
        metadataPath: '/tmp/test.json',
        systemAudioPath: '/tmp/test-system.webm',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
        recordingStartTime: T,
        hasMicAudio: true,
      }
      appState.recordedMouseEvents = [
        { type: 'mousedown', x: 50, y: 50, timestamp: T - 1000 },
        { type: 'mouseup', x: 100, y: 100, timestamp: T + 2000 },
        { type: 'click', x: 200, y: 200, timestamp: T + 5000 },
      ]
      appState.ffmpegProcess = null

      let statCalls = 0
      vi.mocked(fsPromises.stat).mockImplementation(async () => {
        statCalls++
        if (statCalls === 1) {
          // Pristine raw video file stat before any post-recording mux
          return { size: 1024, birthtimeMs: T } as unknown as Stats
        }
        // Subsequent stats simulate post-mux modified file stats (e.g. muxSystemAudio rewrote the file)
        return { size: 2048, birthtimeMs: T + 8000 } as unknown as Stats
      })

      await stopRecording()

      // Verify pristine videoStartTime (T) was preserved on the session
      expect(mockRecorderWin.webContents.send).toHaveBeenCalledWith(
        'recording-finished',
        expect.objectContaining({
          videoStartTime: T,
        }),
      )

      // Verify processAndSaveMetadata wrote correct relative timestamps
      const metadataCall = vi.mocked(fsPromises.writeFile).mock.calls.find((call) => call[0] === '/tmp/test.json')
      expect(metadataCall).toBeDefined()
      const metadata = JSON.parse(metadataCall![1] as string)

      // Mouse events occurring at T + 2000 and T + 5000 retain positive relative timestamps (2000, 5000),
      // while pre-recording events (< videoStartTime) are filtered out.
      expect(metadata.events).toHaveLength(2)
      expect(metadata.events[0]).toMatchObject({
        type: 'mouseup',
        x: 100,
        y: 100,
        timestamp: 2000,
      })
      expect(metadata.events[1]).toMatchObject({
        type: 'click',
        x: 200,
        y: 200,
        timestamp: 5000,
      })
    })

    it('splices recording and sends recording:ripple-inserted when recordingTarget is editor-clip and session exists', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.editorWin = mockEditorWin as any
      appState.recordingTarget = 'editor-clip'
      appState.pendingClipInsertTime = 5.25
      appState.currentEditorSessionFiles = {
        screenVideoPath: '/tmp/base-screen.mp4',
        metadataPath: '/tmp/base.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/clip-screen.mp4',
        metadataPath: '/tmp/clip.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
        hasMicAudio: true,
      }
      appState.recordedMouseEvents = []
      appState.ffmpegProcess = null

      await stopRecording()

      expect(mockEditorWin.webContents.send).toHaveBeenCalledWith('recording:ripple-inserted', {
        screenVideoPath: '/tmp/spliced-screen.mp4',
        metadataPath: '/tmp/spliced.json',
        webcamVideoPath: undefined,
        insertTime: 5.25,
        addedDuration: 3.5,
        rawNewVideoPath: '/tmp/clip-screen.mp4',
        rawNewMetadataPath: '/tmp/clip.json',
        rawNewWebcamPath: undefined,
      })
      expect(mockEditorWin.show).toHaveBeenCalled()
      expect(mockEditorWin.focus).toHaveBeenCalled()
      expect(appState.recordingTarget).toBe('new-project')
      expect(appState.pendingClipInsertTime).toBeNull()
    })

    it('falls back to delivering clip recording to existing editorWin when currentEditorSessionFiles is missing', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.editorWin = mockEditorWin as any
      appState.recordingTarget = 'editor-clip'
      appState.pendingClipInsertTime = 5.25
      appState.currentEditorSessionFiles = null
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/clip-screen.mp4',
        metadataPath: '/tmp/clip.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
        hasMicAudio: true,
      }
      appState.recordedMouseEvents = []
      appState.ffmpegProcess = null

      await stopRecording()

      expect(mockEditorWin.webContents.send).toHaveBeenCalledWith('recording:clip-recorded', {
        screenVideoPath: '/tmp/clip-screen.mp4',
        webcamVideoPath: undefined,
        metadataPath: '/tmp/clip.json',
        insertTime: 5.25,
      })
      expect(mockEditorWin.show).toHaveBeenCalled()
      expect(mockEditorWin.focus).toHaveBeenCalled()
      expect(appState.recordingTarget).toBe('new-project')
      expect(appState.pendingClipInsertTime).toBeNull()
    })

    it('creates a new editor window when recordingTarget is new-project (regression)', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      appState.recordingTarget = 'new-project'
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/new-screen.mp4',
        webcamVideoPath: '/tmp/new-webcam.mp4',
        metadataPath: '/tmp/new.json',
        recordingGeometry: { x: 10, y: 20, width: 1280, height: 720 },
      }

      await stopRecording()

      expect(createEditorWindow).toHaveBeenCalledWith(
        '/tmp/new-screen.mp4',
        '/tmp/new.json',
        { x: 10, y: 20, width: 1280, height: 720 },
        '/tmp/new-webcam.mp4',
      )
      expect(mediaIngest.ingestRecordedSession).not.toHaveBeenCalled()
      expect(appState.recordingTarget).toBe('new-project')
      expect(mockRecorderWin.close).toHaveBeenCalled()
    })

    it('routes studio-recording to mediaIngest.ingestRecordedSession without clobbering editorWin or session state', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.editorWin = mockEditorWin as any
      mockEditorWin.isMinimized.mockReturnValue(true)

      const existingEditorFiles = {
        screenVideoPath: '/tmp/existing-editor-screen.mp4',
        metadataPath: '/tmp/existing-editor.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }
      appState.currentEditorSessionFiles = existingEditorFiles
      appState.editorProjectDirty = true
      appState.recordingTarget = 'studio-recording'
      appState.pendingClipInsertTime = null
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/studio-screen.mp4',
        webcamVideoPath: '/tmp/studio-webcam.mp4',
        metadataPath: '/tmp/studio.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
        recordingStartTime: 1_700_000_000_000,
      }

      await stopRecording()

      expect(mediaIngest.ingestRecordedSession).toHaveBeenCalledWith({
        screenVideoPath: '/tmp/studio-screen.mp4',
        metadataPath: '/tmp/studio.json',
        webcamVideoPath: '/tmp/studio-webcam.mp4',
        recordingStartTime: 1_700_000_000_000,
      })
      expect(createEditorWindow).not.toHaveBeenCalled()
      expect(mockEditorWin.webContents.send).not.toHaveBeenCalled()
      expect(appState.currentEditorSessionFiles).toBe(existingEditorFiles)
      expect(appState.editorProjectDirty).toBe(true)
      expect(mockEditorWin.restore).toHaveBeenCalled()
      expect(mockEditorWin.show).toHaveBeenCalled()
      expect(mockEditorWin.focus).toHaveBeenCalled()
      expect(appState.recordingTarget).toBe('new-project')
      expect(appState.pendingClipInsertTime).toBeNull()
      expect(mockRecorderWin.close).toHaveBeenCalled()
    })

    it('completes studio-recording cleanly when editorWin is null or destroyed and resets target even if ingest throws', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      appState.editorWin = null
      appState.recordingTarget = 'studio-recording'
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/studio-screen.mp4',
        metadataPath: '/tmp/studio.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }

      await stopRecording()
      expect(mediaIngest.ingestRecordedSession).toHaveBeenCalledTimes(1)
      expect(createEditorWindow).not.toHaveBeenCalled()
      expect(appState.recordingTarget).toBe('new-project')

      // Error path: ingest throws -> finally still resets recordingTarget
      vi.mocked(mediaIngest.ingestRecordedSession).mockRejectedValueOnce(new Error('Ingest boom'))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.editorWin = mockEditorWin as any
      mockEditorWin.isDestroyed.mockReturnValue(true)
      appState.recordingTarget = 'studio-recording'
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/studio-screen.mp4',
        metadataPath: '/tmp/studio.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }

      await expect(stopRecording()).rejects.toThrow('Ingest boom')
      expect(appState.recordingTarget).toBe('new-project')
      expect(appState.pendingClipInsertTime).toBeNull()
    })

    it('handles validation failure during studio-recording cleanly', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.savingWin = mockSavingWin as any
      appState.recordingTarget = 'studio-recording'
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/empty-screen.mp4',
        metadataPath: '/tmp/empty.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }

      // First stat (videoStartTime) returns 0 size, validation stat also returns 0 size -> fails validation
      vi.mocked(fsPromises.stat).mockResolvedValue({ size: 0, birthtimeMs: 0 } as unknown as Stats)

      await stopRecording()

      expect(dialog.showErrorBox).toHaveBeenCalled()
      expect(cleanupEditorFiles).toHaveBeenCalled()
      expect(mediaIngest.ingestRecordedSession).not.toHaveBeenCalled()
      expect(mockRecorderWin.show).toHaveBeenCalled()
      // Recorder stays open for immediate retry
      expect(appState.recordingTarget).toBe('studio-recording')

      // When recorderWin is destroyed/missing on validation failure, target resets to new-project
      mockRecorderWin.isDestroyed.mockReturnValue(true)
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/empty-screen.mp4',
        metadataPath: '/tmp/empty.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }
      await stopRecording()
      expect(appState.recordingTarget).toBe('new-project')
    })
  })

  describe('startStudioRecording and cancel/discard', () => {
    it('arms studio-recording target and shows recorder window when idle', () => {
      appState.pendingClipInsertTime = 12
      startStudioRecording()

      expect(appState.recordingTarget).toBe('studio-recording')
      expect(appState.pendingClipInsertTime).toBeNull()
      expect(showRecorderWindow).toHaveBeenCalledTimes(1)
    })

    it('ignores startStudioRecording while a recording or selection window is active', () => {
      appState.recordingTarget = 'new-project'
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/active.mp4',
        metadataPath: '/tmp/active.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }

      startStudioRecording()
      expect(appState.recordingTarget).toBe('new-project')
      expect(showRecorderWindow).not.toHaveBeenCalled()

      appState.currentRecordingSession = null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.selectionWin = {} as any
      startStudioRecording()
      expect(appState.recordingTarget).toBe('new-project')
      expect(showRecorderWindow).not.toHaveBeenCalled()
    })

    it('resets studio-recording target on cancelRecording and cleanupAndDiscard without ingesting', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState.recorderWin = mockRecorderWin as any
      appState.recordingTarget = 'studio-recording'
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/canceled.mp4',
        metadataPath: '/tmp/canceled.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }

      await cancelRecording()

      expect(appState.recordingTarget).toBe('new-project')
      expect(appState.pendingClipInsertTime).toBeNull()
      expect(mediaIngest.ingestRecordedSession).not.toHaveBeenCalled()
      expect(mockRecorderWin.webContents.send).toHaveBeenCalledWith('recording-finished', { canceled: true })

      appState.recordingTarget = 'studio-recording'
      appState.currentRecordingSession = {
        screenVideoPath: '/tmp/aborted.mp4',
        metadataPath: '/tmp/aborted.json',
        recordingGeometry: { x: 0, y: 0, width: 1920, height: 1080 },
      }
      await cleanupAndDiscard()
      expect(appState.recordingTarget).toBe('new-project')
      expect(mediaIngest.ingestRecordedSession).not.toHaveBeenCalled()
    })
  })

  describe('getVideoStartTime', () => {
    it('returns stats.birthtimeMs when valid and positive', async () => {
      const birthtimeMs = 1700000005000
      vi.mocked(fsPromises.stat).mockResolvedValueOnce({
        size: 1024,
        birthtimeMs,
      } as unknown as Stats)

      const result = await getVideoStartTime('/tmp/video.mp4')
      expect(result).toBe(birthtimeMs)
    })

    it('falls back gracefully to appState.recordingStartTime when birthtimeMs is 0 or invalid', async () => {
      appState.recordingStartTime = 1700000000000
      vi.mocked(fsPromises.stat).mockResolvedValueOnce({
        size: 1024,
        birthtimeMs: 0,
      } as unknown as Stats)

      const result = await getVideoStartTime('/tmp/video.mp4')
      expect(result).toBe(1700000000000)
    })

    it('falls back gracefully on fs stat error', async () => {
      appState.recordingStartTime = 1700000001234
      vi.mocked(fsPromises.stat).mockRejectedValueOnce(new Error('ENOENT: no such file or directory'))

      const result = await getVideoStartTime('/tmp/missing.mp4')
      expect(result).toBe(1700000001234)
    })
  })
})
