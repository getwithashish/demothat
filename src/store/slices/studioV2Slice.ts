import { create } from 'zustand'
import type {
  StudioState,
  StudioAction,
  StudioClockSnapshot,
  StudioMicLevel,
  StudioSetupStep,
  Recording,
  MediaIngestResult,
  DriverAuditStatus,
  DriverInstallResult,
  StudioSetupState,
} from '../../../shared/virtual-studio-types'
import { createDefaultStudioState } from '../../../shared/virtual-studio-utils'
import { DEFAULT_FEATURE_FLAGS, type FeatureFlags } from '../../../shared/feature-flags'

export interface StudioV2Store {
  state: StudioState
  clock: StudioClockSnapshot
  micLevel: StudioMicLevel
  loopbackUrls: { previewUrl: string; hudUrl: string } | null
  featureFlags: FeatureFlags
  isInitialized: boolean

  // Lifecycle
  init: () => Promise<() => void>

  // Actions
  dispatch: (action: StudioAction) => Promise<void>
  importMedia: (filePaths?: string[]) => Promise<MediaIngestResult[]>
  locateMedia: (recordingId: string) => Promise<Recording | null>
  startStudioRecording: () => Promise<void>
  openStudioWindow: () => Promise<void>
  setHudExpanded: (expanded: boolean, heightPx?: number) => Promise<void>
  checkDrivers: () => Promise<DriverAuditStatus>
  installDriver: () => Promise<DriverInstallResult>
  verifySetupStep: (step: StudioSetupStep) => Promise<StudioSetupState>
  setFeatureFlag: (key: string, value: boolean) => Promise<void>
}

const defaultState = createDefaultStudioState()

const defaultClock: StudioClockSnapshot = {
  currentId: null,
  status: 'idle',
  positionMs: 0,
  capturedAtMonotonicMs: 0,
  playbackRate: 1,
}

const defaultMicLevel: StudioMicLevel = {
  rms: 0,
  speaking: false,
  micLive: false,
}

export const useStudioV2Store = create<StudioV2Store>((set, get) => ({
  state: defaultState,
  clock: defaultClock,
  micLevel: defaultMicLevel,
  loopbackUrls: null,
  featureFlags: { ...DEFAULT_FEATURE_FLAGS },
  isInitialized: false,

  init: async () => {
    if (typeof window === 'undefined' || !window.electronAPI?.studioV2) {
      return () => {}
    }

    set({ isInitialized: false })
    const { studioV2 } = window.electronAPI

    try {
      const initialState = await studioV2.getState()
      set({
        state: initialState ?? defaultState,
        isInitialized: true,
      })
      const [urls, flags] = await Promise.all([
        studioV2.getLoopbackUrls().catch(() => null),
        studioV2.getFeatureFlags().catch(() => ({ ...DEFAULT_FEATURE_FLAGS })),
      ])
      set({
        loopbackUrls: urls,
        featureFlags: flags ?? { ...DEFAULT_FEATURE_FLAGS },
      })
    } catch {
      set({ isInitialized: true })
    }

    const unsubDiff = studioV2.onStateDiff((diff) => {
      set((prev) => ({
        state: diff.full && diff.patch ? (diff.patch as StudioState) : { ...prev.state, ...diff.patch },
      }))
    })

    const unsubClock = studioV2.onClockSync((clock) => {
      set({ clock })
    })

    const unsubMic = studioV2.onMicLevel((micLevel) => {
      set({ micLevel })
    })

    return () => {
      unsubDiff?.()
      unsubClock?.()
      unsubMic?.()
    }
  },

  dispatch: async (action: StudioAction) => {
    // Optimistic local update for discrete toggles
    set((prev) => {
      const nextState = { ...prev.state }
      if (action.type === 'ui/set-mode') {
        nextState.ui = { ...nextState.ui, mode: action.mode }
      } else if (action.type === 'ui/set-hud-expanded') {
        nextState.ui = { ...nextState.ui, hudExpanded: action.expanded }
      }
      return { state: nextState }
    })

    if (window.electronAPI?.studioV2) {
      try {
        const nextState = await window.electronAPI.studioV2.dispatch(action)
        if (nextState) {
          set({ state: nextState })
        }
      } catch (err) {
        console.error('[studioV2Slice] Dispatch failed:', err)
      }
    }
  },

  importMedia: async (filePaths?: string[]) => {
    if (!window.electronAPI?.studioV2) return []
    return window.electronAPI.studioV2.importMedia(filePaths)
  },

  locateMedia: async (recordingId: string) => {
    if (!window.electronAPI?.studioV2) return null
    return window.electronAPI.studioV2.locateMedia(recordingId)
  },

  startStudioRecording: async () => {
    if (!window.electronAPI?.studioV2) return
    return window.electronAPI.studioV2.startStudioRecording()
  },

  openStudioWindow: async () => {
    if (!window.electronAPI?.studioV2) return
    return window.electronAPI.studioV2.openStudioWindow()
  },

  setHudExpanded: async (expanded: boolean, heightPx?: number) => {
    set((prev) => ({
      state: {
        ...prev.state,
        ui: { ...prev.state.ui, hudExpanded: expanded },
      },
    }))
    if (window.electronAPI?.studioV2) {
      await window.electronAPI.studioV2.setHudExpanded(expanded, heightPx)
    }
  },

  checkDrivers: async () => {
    if (!window.electronAPI?.studioV2) {
      return {
        os: 'linux',
        cameraDriverInstalled: false,
        micDriverInstalled: false,
      }
    }
    return window.electronAPI.studioV2.checkDrivers()
  },

  installDriver: async () => {
    if (!window.electronAPI?.studioV2) return { success: false }
    return window.electronAPI.studioV2.installDriver()
  },

  verifySetupStep: async (step: StudioSetupStep) => {
    if (!window.electronAPI?.studioV2) return get().state.setup
    const setup = await window.electronAPI.studioV2.verifySetupStep(step)
    set((prev) => ({ state: { ...prev.state, setup } }))
    return setup
  },

  setFeatureFlag: async (key: string, value: boolean) => {
    if (!window.electronAPI?.studioV2) return
    const updated = await window.electronAPI.studioV2.setFeatureFlag(key, value)
    set({ featureFlags: updated })
  },
}))
