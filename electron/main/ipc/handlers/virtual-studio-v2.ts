/**
 * virtual-studio-v2.ts — M2-D IPC handlers
 *
 * All V2 channels use the prefix `studio-v2:*`.
 * V1 channels (`virtual-studio:*`) are untouched so existing behavior is preserved.
 */

import { ipcMain, dialog, BrowserWindow } from 'electron'
import log from 'electron-log/main'
import type {
  StudioAction,
  StudioSetupStep,
  StudioStateDiff,
  StudioClockSnapshot,
  Recording,
} from '../../../../shared/virtual-studio-types'
import Store from 'electron-store'
import { studioStore } from '../../features/virtual-studio/studio-store'
import { studioPipeline } from '../../features/virtual-studio/studio-pipeline'
import { loopbackPreviewServer } from '../../features/virtual-studio/loopback-preview-server'
import { mediaIngest } from '../../features/virtual-studio/media-ingest'
import {
  checkVirtualDrivers,
  installVirtualDrivers,
  detectSetupSteps,
} from '../../features/virtual-studio/driver-setup'
import { getHudWindow, resizeHudWindow } from '../../windows/hud-window'
import { createEditorWindowForStudio } from '../../windows/editor-window'
import {
  type FeatureFlags,
  FEATURE_FLAGS_SETTINGS_KEY,
  parseFeatureFlags,
  setFeatureFlagValue,
  isFeatureFlagKey,
} from '../../../../shared/feature-flags'
import { SUPPORTED_STUDIO_VIDEO_EXTENSIONS } from '../../../../shared/virtual-studio-types'
import { startStudioRecording } from '../../features/recording-manager'

const flagStore = new Store()

function getFlags(): FeatureFlags {
  return parseFeatureFlags(flagStore.get(FEATURE_FLAGS_SETTINGS_KEY))
}

function setFlag(key: string, value: boolean): FeatureFlags {
  if (!isFeatureFlagKey(key)) return getFlags()
  const updated = setFeatureFlagValue(getFlags(), key, value)
  flagStore.set(FEATURE_FLAGS_SETTINGS_KEY, updated)
  return updated
}

export function registerVirtualStudioV2Handlers(): void {
  log.info('[StudioV2IPC] Registering studio-v2 IPC handlers...')

  // Broadcast diffs to all open windows
  studioStore.subscribeDiff((diff: StudioStateDiff) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && win.webContents) {
        win.webContents.send('studio-v2:on-state-diff', diff)
      }
    }
  })

  // Broadcast clock synchronization
  studioPipeline.onClockTick((clock: StudioClockSnapshot) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && win.webContents) {
        win.webContents.send('studio-v2:on-clock-sync', clock)
      }
    }
  })

  // Fallback notification
  studioPipeline.onFallback((_reason: string) => {
    const curId = studioStore.getState().playback.currentId
    if (curId) {
      studioStore.dispatch({
        type: 'recording/set-effects-cache',
        id: curId,
        status: 'failed',
        fallbackNotice: true,
      })
    }
  })

  // ─── Studio Window Lifecycle ──────────────────────────────────────────

  ipcMain.handle('studio-v2:open-studio-window', () => {
    studioStore.dispatch({ type: 'ui/set-mode', mode: 'studio' })
    createEditorWindowForStudio()
  })

  // ─── State ───────────────────────────────────────────────────────────────

  ipcMain.handle('studio-v2:get-state', () => {
    return studioStore.getState()
  })

  ipcMain.handle('studio-v2:dispatch', async (_event, action: StudioAction) => {
    if (!action || typeof action !== 'object' || typeof (action as { type?: unknown }).type !== 'string') {
      throw new Error('Invalid StudioAction payload')
    }
    const state = await studioStore.dispatch(action)
    // Pipeline reactions to state-changing actions
    _syncPipelineWithState(state, action)
    return state
  })

  // ─── Loopback URLs ──────────────────────────────────────────────────────

  ipcMain.handle('studio-v2:get-loopback-urls', async () => {
    if (!loopbackPreviewServer.getPort()) {
      const state = studioStore.getState()
      await loopbackPreviewServer.start({
        width: state.output.resolution.width,
        height: state.output.resolution.height,
      })
    }
    return {
      previewUrl: loopbackPreviewServer.getPreviewUrl(),
      hudUrl: loopbackPreviewServer.getHudUrl(),
    }
  })

  // ─── Media ingest ────────────────────────────────────────────────────────

  ipcMain.handle('studio-v2:import-media', async (event, filePaths?: string[]) => {
    let paths = filePaths
    if (!paths || paths.length === 0) {
      // Open native file picker
      const win = BrowserWindow.fromWebContents(event.sender)
      const result = await dialog.showOpenDialog(win!, {
        title: 'Add recordings to Studio',
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: 'Video files',
            extensions: [...SUPPORTED_STUDIO_VIDEO_EXTENSIONS],
          },
        ],
      })
      if (result.canceled || result.filePaths.length === 0) return []
      paths = result.filePaths
    }

    const results = await mediaIngest.importMedia(paths)
    for (const res of results) {
      if (res.ok && res.recording) {
        studioStore.dispatch({ type: 'recording/add', recording: res.recording })
      }
    }
    return results
  })

  ipcMain.handle('studio-v2:locate-media', async (_event, recordingId: string) => {
    const state = studioStore.getState()
    const recording = state.recordings.find((r: Recording) => r.id === recordingId)
    if (!recording) return null

    // Show file picker for the user to locate the missing file
    const result = await dialog.showOpenDialog({
      title: `Locate "${recording.name}"`,
      properties: ['openFile'],
      filters: [{ name: 'Video files', extensions: [...SUPPORTED_STUDIO_VIDEO_EXTENSIONS] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null

    const newPath = result.filePaths[0]
    try {
      const located = await mediaIngest.locateMedia(recordingId, newPath)
      if (located) {
        studioStore.dispatch({
          type: 'recording/relocate',
          id: recordingId,
          filePath: located.filePath,
          durationMs: located.durationMs,
          hasAudio: located.hasAudio,
          thumbnailPath: located.thumbnailPath,
          proxyPath: located.proxyPath,
        })
      }
      return located
    } catch (err) {
      log.error('[StudioV2IPC] locate-media error:', err)
      return null
    }
  })

  // ─── Studio recording (record into Studio library) ───────────────────────

  const handleStartStudioRecording = async () => {
    try {
      startStudioRecording()
    } catch (err) {
      log.error('[StudioV2IPC] start-recording error:', err)
    }
  }
  ipcMain.handle('studio-v2:start-recording', handleStartStudioRecording)
  ipcMain.handle('studio-v2:start-studio-recording', handleStartStudioRecording)

  // ─── HUD size ────────────────────────────────────────────────────────────

  ipcMain.handle('studio-v2:set-hud-expanded', async (_event, expanded: boolean, heightPx?: number) => {
    if (typeof expanded !== 'boolean') {
      throw new Error('Invalid set-hud-expanded expanded flag')
    }
    if (heightPx !== undefined && (typeof heightPx !== 'number' || !Number.isFinite(heightPx) || heightPx <= 0)) {
      throw new Error('Invalid set-hud-expanded heightPx')
    }
    await studioStore.dispatch({ type: 'ui/set-hud-expanded', expanded })
    const hudWin = getHudWindow()
    if (hudWin && !hudWin.isDestroyed()) {
      resizeHudWindow(expanded, heightPx)
    }
    return studioStore.getState().ui
  })

  // ─── Driver setup ────────────────────────────────────────────────────────

  ipcMain.handle('studio-v2:check-drivers', async () => {
    try {
      const result = await checkVirtualDrivers()
      return result
    } catch (err) {
      log.error('[StudioV2IPC] check-drivers error:', err)
      return { os: process.platform, cameraDriverInstalled: false, micDriverInstalled: false }
    }
  })

  ipcMain.handle('studio-v2:install-driver', async () => {
    try {
      const result = await installVirtualDrivers()
      return result
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      log.error('[StudioV2IPC] install-driver error:', err)
      return { success: false, error }
    }
  })

  ipcMain.handle('studio-v2:verify-setup-step', async (_event, step: StudioSetupStep) => {
    try {
      const steps = await detectSetupSteps()
      studioStore.dispatch({ type: 'setup/set-steps', steps })
      // If the requested step is now complete, also mark it explicitly
      if (step in steps && (steps as unknown as Record<string, boolean>)[step]) {
        studioStore.dispatch({ type: 'setup/set-step', step, completed: true })
      }
      return studioStore.getState().setup
    } catch (err) {
      log.error('[StudioV2IPC] verify-setup-step error:', err)
      return studioStore.getState().setup
    }
  })

  // ─── Feature flags ───────────────────────────────────────────────────────

  ipcMain.handle('studio-v2:get-feature-flags', () => {
    return getFlags()
  })

  ipcMain.handle('studio-v2:set-feature-flag', (_event, key: string, value: boolean) => {
    return setFlag(key, value)
  })

  log.info('[StudioV2IPC] studio-v2 handlers registered.')
}

export const registerStudioV2Handlers = registerVirtualStudioV2Handlers

// ─── Pipeline sync ───────────────────────────────────────────────────────────

function _syncPipelineWithState(state: ReturnType<typeof studioStore.getState>, action: StudioAction): void {
  if (!studioPipeline.isStarted()) return

  switch (action.type) {
    case 'playback/play-card':
    case 'playback/play-main': {
      const { currentId } = state.playback
      if (!currentId) return
      const rec = state.recordings.find((r: Recording) => r.id === currentId)
      if (!rec) return
      void studioPipeline.playRecording(rec.filePath, rec.id, { hasAudio: rec.hasAudio })
      break
    }
    case 'playback/pause':
      studioPipeline.pause()
      break
    case 'playback/seek':
      void studioPipeline.seek(action.positionMs)
      break
    case 'playback/stop':
      void studioPipeline.goIdle()
      break
    case 'output/set-camera':
      if (!action.enabled) void studioPipeline.goIdle()
      break
    case 'output/set-content':
      studioPipeline.updateConfig({ content: action.content })
      break
    case 'output/set-mirror':
      studioPipeline.updateConfig({ mirror: action.mirrored })
      break
    case 'output/set-av-sync':
      studioPipeline.updateConfig({ avSyncMs: action.avSyncMs })
      break
    case 'output/set-clip-volume':
      studioPipeline.updateConfig({ clipVolume: action.volume })
      break
    case 'output/set-mic-volume':
      studioPipeline.updateConfig({ micVolume: action.volume })
      break
    default:
      break
  }
}
