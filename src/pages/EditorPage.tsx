import { useEffect, useRef, useState, useCallback, type MouseEvent as ReactMouseEvent } from 'react'
import { useEditorStore } from '../store/editorStore'
import { Preview } from '../components/editor/Preview'
import { SidePanel } from '../components/editor/SidePanel'
import { Timeline } from '../components/editor/Timeline'
import { PreviewControls } from '../components/editor/PreviewControls'
import { UpdateNotification, type UpdateState } from '../components/editor/UpdateNotification'
import { ExportButton } from '../components/editor/ExportButton'
import { UnifiedExportPublishModal } from '../components/editor/export-publish/UnifiedExportPublishModal'
import { EditorTitlebar } from '../components/editor/EditorTitlebar'
import { resolveWindowControlsConfig } from '../../shared/window-controls'
import { SaveStatusIndicator } from '../components/editor/SaveStatusIndicator'
import { ProjectMenu } from '../components/editor/ProjectMenu'
import { ToastViewport } from '../components/ui/toast'
import { PresetModal } from '../components/editor/PresetModal'
import { SettingsModal } from '../components/settings/SettingsModal'
import { CreditCapsule } from '../components/editor/cloud/CreditCapsule'
import { ActivationDialog } from '../components/editor/cloud/ActivationDialog'
import { DevicesDialog } from '../components/editor/cloud/DevicesDialog'
import { BuyCreditsDialog } from '../components/editor/cloud/BuyCreditsDialog'
import { WaitingForPaymentDialog } from '../components/editor/cloud/WaitingForPaymentDialog'
import { firstPurchaseProductId } from '../../shared/pricing'
import { mediaUrl } from '../../shared/media-url'
import { Stack3, Loader2, Check, Settings } from 'tabler-icons-react'
import { ICON_SIZE, ICON_STROKE } from '../components/ui/icons'
import { cn, formatTime } from '../lib/utils'
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts'
import { useAutoSave } from '../hooks/useAutoSave'
import { useSessionGuard } from '../hooks/useSessionGuard'
import { useExportProcess } from '../hooks/useExportProcess'
import { usePublish } from '../hooks/usePublish'
import { useLicenseSync } from '../hooks/useLicenseSync'
import { usePurchaseFlow } from '../hooks/usePurchaseFlow'
import { Button } from '../components/ui/button'
import { useShallow } from 'zustand/react/shallow'
import { useAIToolDispatcher } from '../components/ai/useAIToolDispatcher'
import { EdCommandPalette } from '../features/ed/palette/EdCommandPalette'
import { EdSidebar } from '../features/ed/sidebar/EdSidebar'
import { VirtualStudioHeaderPill, virtualStudioStreamer } from '../features/virtual-studio'
import { useStudioV2Store } from '../store/slices/studioV2Slice'
import { StudioWorkspace } from '../features/virtual-studio/v2/workspace/StudioWorkspace'
import { StudioSetupTray } from '../features/virtual-studio/v2/setup/StudioSetupTray'
import { SegmentedControl } from '../components/ui/segmented-control'
import { HIDE_STUDIO_SETTINGS_KEY } from '../../shared/virtual-studio-types'
import { isStudioSetupComplete } from '../../shared/virtual-studio-utils'
import { usePageLifecycle } from '../hooks/usePageLifecycle'

export function EditorPage() {
  usePageLifecycle('EditorPage')
  const {
    loadProject,
    rippleInsertRecording,
    setCurrentTime,
    addVideoClip,
    addWebcamClip,
    initializePresets,
    initializeSettings,
    initializeRecentProjects,
    rememberRecentProject,
    forgetRecentProject,
    pushToast,
    applyOpenedProject,
    saveProject,
    saveProjectCopy,
    renameCurrentProject,
    openRecoveryCopy,
    togglePlay,
    togglePreviewFullScreen,
    seekToNextFrame,
    seekToPreviousFrame,
    seekBackward,
    seekForward,
  } = useEditorStore.getState()
  const {
    presetSaveStatus,
    duration,
    isPreviewFullScreen,
    videoDimensions,
    currentProjectPath,
    buyCreditsOpen,
    buyCreditsShortfall,
    waitingForPayment,
    mode,
    windowControls,
  } = useEditorStore(
    useShallow((state) => ({
      presetSaveStatus: state.presetSaveStatus,
      duration: state.duration,
      isPreviewFullScreen: state.isPreviewFullScreen,
      videoDimensions: state.videoDimensions,
      currentProjectPath: state.currentProjectPath,
      buyCreditsOpen: state.buyCreditsOpen,
      buyCreditsShortfall: state.buyCreditsShortfall,
      waitingForPayment: state.waitingForPayment,
      mode: state.mode,
      windowControls: state.windowControls,
    })),
  )
  // Top-bar meta (DESIGN_SPEC §5 shows "project | timecode · resolution"). Display only.
  const metaLabel =
    duration > 0 && videoDimensions.width > 0
      ? `${formatTime(duration, true)} · ${videoDimensions.width}\u00d7${videoDimensions.height}`
      : null
  const { undo, redo } = useEditorStore.temporal.getState()
  const { state: studioState, featureFlags, dispatch: dispatchStudio, init: initStudioV2 } = useStudioV2Store()
  const [setupTrayOpen, setSetupTrayOpen] = useState(false)
  const [hideStudio, setHideStudio] = useState(false)
  const [hasSyncedStudio, setHasSyncedStudio] = useState(false)
  const autoOpenedSetupRef = useRef(false)
  const isStudioMode = Boolean(featureFlags.virtualStudioV2 && !hideStudio && studioState.ui.mode === 'studio')

  useEffect(() => {
    let mounted = true
    let cleanup: (() => void) | undefined
    void initStudioV2().then((c) => {
      cleanup = c
      if (mounted) setHasSyncedStudio(true)
      // Re-verify driver readiness on launch if setup was previously completed
      const st = useStudioV2Store.getState().state
      if (isStudioSetupComplete(st.setup)) {
        void window.electronAPI?.studioV2?.checkDrivers?.().then((audit) => {
          if (audit && (!audit.cameraDriverInstalled || !audit.micDriverInstalled)) {
            void dispatchStudio({ type: 'setup/set-step', step: 'driver', completed: false })
          }
        })
      }
    })
    void window.electronAPI?.getSetting?.(HIDE_STUDIO_SETTINGS_KEY).then((val) => {
      if (mounted) setHideStudio(Boolean(val))
    })
    return () => {
      mounted = false
      cleanup?.()
    }
  }, [initStudioV2, dispatchStudio])

  // Auto-open setup tray once on first Studio open if setup is incomplete and not skipped
  useEffect(() => {
    if (!hasSyncedStudio || !isStudioMode || hideStudio || autoOpenedSetupRef.current) return
    if (!isStudioSetupComplete(studioState.setup) && !studioState.setup.skipped) {
      autoOpenedSetupRef.current = true
      setSetupTrayOpen(true)
    }
  }, [hasSyncedStudio, isStudioMode, hideStudio, studioState.setup])
  const {
    isExporting,
    progress: exportProgress,
    stage: exportStage,
    cloudProgress: exportCloudProgress,
    result: exportResult,
    isAutoResumed,
    recoveredJobError,
    startExport,
    cancelExport,
    retryCloud,
    clearResult: clearExportResult,
  } = useExportProcess()

  // Auto-resumed background jobs have isExportMinimized = true so the circular progress capsule appears
  useEffect(() => {
    if (isAutoResumed && isExporting) {
      setExportMinimized(true)
    }
  }, [isAutoResumed, isExporting])

  // If a recovered job failed or was rejected on the server, open UnifiedExportPublishModal in error state
  useEffect(() => {
    if (recoveredJobError || (isAutoResumed && exportResult && !exportResult.success)) {
      setExportMinimized(false)
      setUnifiedModalInitialTab('export')
      setUnifiedModalOpen(true)
    }
  }, [recoveredJobError, isAutoResumed, exportResult])

  // Publishing: the library, the run in flight, and the terms the server offers.
  const {
    status: publishStatus,
    isPublishing,
    progress: publishProgress,
    publications,
    isLoadingList,
    start: startPublish,
    cancel: cancelPublish,
    loadList: loadPublications,
    remove: removePublication,
    analytics: publicationAnalytics,
    renderAndPublish,
    saveRenderedCopy,
  } = usePublish()

  // Saves in the background while the project has unsaved changes.
  useAutoSave()
  // Answers the main process before a session is replaced (open / close / quit).
  useSessionGuard()
  // Plan, balance and devices: refreshed on start and whenever the window regains focus.
  useLicenseSync()
  // Purchases: resumes a pending one, settles the dialogs, counts the credits in.
  usePurchaseFlow({ onDeviceLimitReached: () => setDevicesOpen(true) })

  const videoRef = useRef<HTMLVideoElement>(null)
  const [isExportMinimized, setExportMinimized] = useState(false)
  // Inspector width, draggable like the timeline's height (local state so the
  // two panels keep the same behaviour: it starts at the default each session).
  const [sidebarWidth, setSidebarWidth] = useState(312)
  const beginSidebarResize = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault()
      const startX = event.clientX
      const initialWidth = sidebarWidth
      const move = (moveEvent: MouseEvent) => {
        setSidebarWidth(Math.max(240, Math.min(560, initialWidth + (moveEvent.clientX - startX))))
      }
      const up = () => {
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)
      }
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
    },
    [sidebarWidth],
  )
  const [isPresetModalOpen, setPresetModalOpen] = useState(false)
  const [isSettingsModalOpen, setSettingsModalOpen] = useState(false)
  const [isActivateOpen, setActivateOpen] = useState(false)
  const [isDevicesOpen, setDevicesOpen] = useState(false)
  const [isCommandBarOpen, setIsCommandBarOpen] = useState(false)
  const [updateState, setUpdateState] = useState<UpdateState | null>(null)
  const [platform, setPlatform] = useState<NodeJS.Platform | null>(null)

  // Unified Export & Publish modal state
  const [isUnifiedModalOpen, setUnifiedModalOpen] = useState(false)
  const [unifiedModalInitialTab, setUnifiedModalInitialTab] = useState<'export' | 'publish' | 'analytics'>('export')
  const [unifiedModalTrigger, setUnifiedModalTrigger] = useState<string>('#export-trigger-btn')

  const isOperationRunning = isExporting || isPublishing

  const handleOpenExport = useCallback(() => {
    if (!isOperationRunning) {
      clearExportResult()
    }
    setExportMinimized(false)
    setUnifiedModalTrigger('#export-trigger-btn')
    setUnifiedModalInitialTab(isPublishing ? 'publish' : 'export')
    setUnifiedModalOpen(true)
  }, [clearExportResult, isOperationRunning, isPublishing])

  const handleOpenAnalytics = useCallback(() => {
    if (!isOperationRunning) {
      clearExportResult()
    }
    setExportMinimized(false)
    setUnifiedModalTrigger('#export-trigger-btn')
    setUnifiedModalInitialTab(isExporting ? 'export' : isPublishing ? 'publish' : 'analytics')
    setUnifiedModalOpen(true)
  }, [clearExportResult, isExporting, isOperationRunning, isPublishing])

  // Listen to AI tool executions from the main process
  useAIToolDispatcher()
  useEffect(() => {
    if (!isOperationRunning) setExportMinimized(false)
  }, [isOperationRunning])

  const handleDeleteSelectedRegion = useCallback(() => {
    if (useEditorStore.getState().selectedRegionId) {
      useEditorStore.getState().deleteSelected()
    }
  }, [])

  const handleSeekFrame = useCallback(
    (direction: 'next' | 'prev') => {
      if (direction === 'next') {
        seekToNextFrame()
      } else {
        seekToPreviousFrame()
      }
      if (videoRef.current) {
        videoRef.current.currentTime = useEditorStore.getState().currentTime
      }
    },
    [seekToNextFrame, seekToPreviousFrame],
  )

  const handleSeekByTime = useCallback(
    (seconds: number) => {
      if (seconds > 0) {
        seekForward(seconds)
      } else {
        seekBackward(Math.abs(seconds))
      }
      if (videoRef.current) {
        videoRef.current.currentTime = useEditorStore.getState().currentTime
      }
    },
    [seekForward, seekBackward],
  )

  /** Opens a project, optionally one the user picked from Open recent. */
  const openProject = useCallback(
    async (path?: string) => {
      const result = await window.electronAPI.openProjectFile(path ? { path, quiet: true } : undefined)
      if (result.canceled) {
        if (path && result.missing) {
          // The remembered file has gone: say so quietly and forget it.
          forgetRecentProject(path)
          pushToast({ message: "That project can't be found" })
        }
        return
      }
      if (!result.project) return
      await applyOpenedProject(result.project as Record<string, unknown>, result.projectPath ?? '')
      useEditorStore.temporal.getState().clear()
    },
    [applyOpenedProject, forgetRecentProject, pushToast],
  )

  const handleSaveNow = useCallback(async () => {
    await saveProject()
  }, [saveProject])

  /** Writes a snapshot elsewhere; the edited project stays where it is. */
  const handleSaveCopy = useCallback(async () => {
    const result = await saveProjectCopy()
    if (result.canceled || !result.path) {
      if (result.error) pushToast({ message: `Couldn't save the copy: ${result.error}` })
      return
    }
    const fileName = result.path.split(/[\\/]/).pop() ?? result.path
    pushToast({ message: `Copy saved as ${fileName}`, actionLabel: 'Open', revealPath: result.path })
  }, [saveProjectCopy, pushToast])

  const handleRename = useCallback(
    async (newName: string) => {
      const previousPath = useEditorStore.getState().currentProjectPath
      const result = await renameCurrentProject(newName)
      // The remembered entry still points at the old file name; the path effect
      // adds the new one, so drop the stale entry rather than leaving a dead row.
      if (result.ok && previousPath) forgetRecentProject(previousPath)
      return result
    },
    [renameCurrentProject, forgetRecentProject],
  )

  /**
   * Commands from the native File menu. Both the menu and the keyboard route
   * through the same handlers as the project menu's items.
   */
  const handleMenuCommand = useCallback(
    async (command: 'save' | 'save-copy' | 'open') => {
      if (command === 'open') {
        await openProject()
        return
      }
      if (command === 'save') {
        await handleSaveNow()
        return
      }
      await handleSaveCopy()
    },
    [openProject, handleSaveNow, handleSaveCopy],
  )

  const handleShowInFolder = useCallback(() => {
    const path = useEditorStore.getState().currentProjectPath
    if (path) window.electronAPI.showItemInFolder(path)
  }, [])

  const handleNewRecording = useCallback(() => {
    window.electronAPI.showRecorderWindow()
  }, [])

  const handleRecordClip = useCallback(() => {
    const playhead = useEditorStore.getState().currentTime ?? 0
    window.electronAPI.requestClipRecording(playhead)
  }, [])

  /** Opens the crash copy as an unsaved project, so the first save asks where. */
  const handleOpenRecovery = useCallback(async () => {
    const opened = await openRecoveryCopy()
    if (!opened) {
      pushToast({ message: "That project can't be found" })
      return
    }
    useEditorStore.temporal.getState().clear()
  }, [openRecoveryCopy, pushToast])

  // Every project that gets a path (opened, saved, renamed) is remembered.
  useEffect(() => {
    if (currentProjectPath) rememberRecentProject(currentProjectPath)
  }, [currentProjectPath, rememberRecentProject])

  // Synchronize Virtual Studio streamer with store changes and System Tray events
  useEffect(() => {
    const cleanup = virtualStudioStreamer.syncWithStore()
    return () => {
      cleanup()
    }
  }, [])

  useKeyboardShortcuts(
    {
      delete: handleDeleteSelectedRegion,
      backspace: handleDeleteSelectedRegion,
      ' ': (e) => {
        e.preventDefault()
        togglePlay()
      },
      j: () => handleSeekFrame('prev'),
      k: () => handleSeekFrame('next'),
      arrowleft: () => handleSeekByTime(-1),
      arrowright: () => handleSeekByTime(1),
      f: () => togglePreviewFullScreen(),
      'ctrl+k': () => setIsCommandBarOpen((open) => !open),
      'ctrl+s': (e) => {
        e.preventDefault()
        void handleMenuCommand('save')
      },
      'ctrl+z': (e) => {
        e.preventDefault()
        undo()
      },
      'ctrl+y': (e) => {
        e.preventDefault()
        redo()
      },
      'ctrl+shift+z': (e) => {
        e.preventDefault()
        redo()
      },
      'ctrl+alt+r': () => handleRecordClip(),
    },
    [
      handleDeleteSelectedRegion,
      undo,
      redo,
      togglePlay,
      handleSeekFrame,
      togglePreviewFullScreen,
      handleMenuCommand,
      handleRecordClip,
    ],
  )

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isPreviewFullScreen) {
        togglePreviewFullScreen()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isPreviewFullScreen, togglePreviewFullScreen])

  useEffect(() => {
    // Fallback: deb/rpm/macOS — electron-updater not supported; renderer opens GitHub.
    const cleanupAvailable = window.electronAPI.onUpdateAvailable((info) => {
      setUpdateState({ phase: 'available', version: info.version, url: info.url })
    })
    // electron-updater: download in progress (AppImage / Windows).
    const cleanupProgress = window.electronAPI.onUpdateProgress?.((info) => {
      setUpdateState((prev) => ({
        phase: 'downloading',
        // Keep the version from the 'checking' event if we have it.
        version: prev && 'version' in prev ? prev.version : '',
        percent: info.percent,
      }))
    })
    // electron-updater: download complete — ready to install.
    const cleanupReady = window.electronAPI.onUpdateReady?.((info) => {
      setUpdateState({ phase: 'ready', version: info.version })
    })
    return () => {
      cleanupAvailable()
      cleanupProgress?.()
      cleanupReady?.()
    }
  }, [])

  useEffect(() => {
    window.electronAPI?.getPlatform?.().then(setPlatform)
    initializeSettings()
    void initializeRecentProjects()
    const cleanupControls = window.electronAPI?.onWindowControlsChange?.((config) => {
      useEditorStore.getState().setWindowControls(config)
    })
    const cleanup = window.electronAPI.onProjectOpen(async (payload) => {
      await initializePresets()
      await loadProject(payload)
      useEditorStore.temporal.getState().clear()
    })
    const cleanupClip = window.electronAPI.onRecordingClipRecorded(async (payload) => {
      try {
        const video = document.createElement('video')
        video.preload = 'metadata'
        video.src = mediaUrl(payload.screenVideoPath)
        await new Promise<void>((resolve, reject) => {
          video.onloadedmetadata = () => resolve()
          video.onerror = () => reject(new Error('Could not read recording metadata'))
          video.load()
        })
        const sourceDuration = Number.isFinite(video.duration) ? video.duration : 0
        if (sourceDuration <= 0) return

        const currentClips = useEditorStore.getState().videoClips
        const clipName = `Recording ${currentClips.length + 1}`

        addVideoClip({
          name: clipName,
          filePath: payload.screenVideoPath,
          metadataPath: payload.metadataPath,
          webcamVideoPath: payload.webcamVideoPath,
          startTime: payload.insertTime,
          duration: sourceDuration,
          sourceDuration,
          hasAudio: true,
        })

        if (payload.webcamVideoPath) {
          addWebcamClip({
            name: `${clipName} (Webcam)`,
            filePath: payload.webcamVideoPath,
            startTime: payload.insertTime,
            duration: sourceDuration,
            sourceStart: 0,
            sourceDuration,
            audioClipId: null,
          })
        }

        pushToast({
          message: `${clipName} added to timeline at ${formatTime(payload.insertTime, true)}`,
        })
      } catch (err) {
        console.error('[EditorPage] Failed to add recorded clip to timeline:', err)
        pushToast({
          message: err instanceof Error ? err.message : 'Could not add recording to timeline',
        })
      }
    })
    const cleanupRipple = window.electronAPI.onRecordingRippleInserted(async (payload) => {
      try {
        await rippleInsertRecording({
          videoPath: payload.screenVideoPath,
          metadataPath: payload.metadataPath,
          webcamVideoPath: payload.webcamVideoPath,
          insertTime: payload.insertTime,
          addedDuration: payload.addedDuration,
          rawNewVideoPath: payload.rawNewVideoPath,
          rawNewMetadataPath: payload.rawNewMetadataPath,
          rawNewWebcamPath: payload.rawNewWebcamPath,
        })
        setCurrentTime(payload.insertTime)
        pushToast({
          message: `Recording spliced into timeline at ${formatTime(payload.insertTime, true)} (+${payload.addedDuration.toFixed(1)}s)`,
        })
      } catch (err) {
        console.error('[EditorPage] Failed to splice recording into timeline:', err)
        pushToast({
          message: err instanceof Error ? err.message : 'Could not splice recording into timeline',
        })
      }
    })
    return () => {
      cleanupControls?.()
      cleanup()
      cleanupClip()
      cleanupRipple()
    }
  }, [
    loadProject,
    rippleInsertRecording,
    setCurrentTime,
    initializePresets,
    initializeSettings,
    initializeRecentProjects,
    addVideoClip,
    addWebcamClip,
    pushToast,
  ])

  useEffect(() => {
    const cleanupMenu = window.electronAPI.onMenuCommand((command) => {
      void handleMenuCommand(command)
    })
    // Projects opened from the OS (file association / CLI) arrive here.
    const cleanupApply = window.electronAPI.onProjectApply(async (payload) => {
      await applyOpenedProject(payload.project as Record<string, unknown>, payload.projectPath)
      useEditorStore.temporal.getState().clear()
    })
    return () => {
      cleanupMenu()
      cleanupApply()
    }
  }, [handleMenuCommand, applyOpenedProject])

  const getPresetButtonContent = () => {
    switch (presetSaveStatus) {
      case 'saving':
        return (
          <>
            <Loader2 className="mr-2 animate-spin" size={ICON_SIZE} strokeWidth={ICON_STROKE} /> Saving...
          </>
        )
      case 'saved':
        return (
          <>
            <Check className="mr-2" size={ICON_SIZE} strokeWidth={ICON_STROKE} /> Saved!
          </>
        )
      default:
        return (
          <>
            <Stack3 className="mr-2" size={ICON_SIZE} strokeWidth={ICON_STROKE} /> Presets
          </>
        )
    }
  }

  /**
   * Opens the purchase page: the Pro pack for a first purchase, which activates
   * this computer automatically when the payment settles (design §4).
   */
  const startFirstPurchase = useCallback(async () => {
    // No hardcoded pack: the API is the only source. If it is down there is
    // nothing to buy, so surface that instead of guessing an id.
    const catalogue = (await window.electronAPI.listProducts?.())?.products ?? null
    const productId = firstPurchaseProductId(catalogue)
    if (!productId) {
      useEditorStore.setState({
        purchaseError: 'The credit packs could not be loaded. Check your connection and try again.',
        buyCreditsOpen: false,
        waitingForPayment: true,
        checkoutUserInitiated: false,
      })
      return
    }
    await useEditorStore.getState().startPurchase(productId)
  }, [])

  const effectiveControls = windowControls
    ? { ...windowControls, appearance: mode }
    : resolveWindowControlsConfig({
        platform: platform ?? 'linux',
        appearance: mode,
      })

  const renderHeaderActions = () => {
    const actions = [
      <CreditCapsule
        key="credits"
        onBuyCredits={() => useEditorStore.getState().openBuyCredits()}
        onGetPro={() => void startFirstPurchase()}
        onEnterKey={() => setActivateOpen(true)}
      />,
      updateState && <UpdateNotification key="update" state={updateState} onDismiss={() => setUpdateState(null)} />,
      <Button
        key="settings"
        id="settings-trigger-btn"
        variant="ghost"
        size="icon"
        onClick={() => setSettingsModalOpen(true)}
        aria-label="Open Settings"
        className={cn('h-8 w-8 rounded-ctl text-muted hover:bg-ctl hover:text-fg')}
      >
        <Settings size={ICON_SIZE} strokeWidth={ICON_STROKE} />
      </Button>,
      <Button
        key="presets"
        id="presets-trigger-btn"
        variant="secondary"
        size="sm"
        onClick={() => setPresetModalOpen(true)}
        disabled={presetSaveStatus === 'saving'}
        className={cn(
          'transition-all duration-300 w-[110px] h-8 font-medium shadow-sm',
          presetSaveStatus === 'saved' && 'bg-accent/15 border border-accent/30',
          'text-accent shadow-accent/10',
        )}
      >
        {getPresetButtonContent()}
      </Button>,
      <ExportButton
        key="export"
        isExporting={isExporting}
        isPublishing={isPublishing}
        onClick={handleOpenExport}
        disabled={duration <= 0 && !isOperationRunning}
      />,
      featureFlags.virtualStudioV2 && !hideStudio ? (
        <SegmentedControl<'edit' | 'studio'>
          key="workspace-mode"
          size="sm"
          value={studioState.ui.mode}
          onChange={(mode) => void dispatchStudio({ type: 'ui/set-mode', mode })}
          options={[
            { value: 'edit', label: 'Edit' },
            { value: 'studio', label: 'Studio' },
          ]}
        />
      ) : (
        <VirtualStudioHeaderPill key="virtual-studio" />
      ),
      <Button
        key="ask-ed"
        id="ed-command-trigger-btn"
        variant="secondary"
        size="sm"
        onClick={() => setIsCommandBarOpen(true)}
        className="h-8 gap-1.5 border-line bg-ctl text-fg hover:bg-ctl-hover shadow-sm"
        title={platform === 'darwin' ? 'Command Ed (⌘K)' : 'Command Ed (Ctrl+K)'}
      >
        <img src="./demothat-mascot-ed-neutral.svg" alt="Ed" className="h-4 w-4 object-contain" />
        <span>Ed</span>
        <kbd className="hidden sm:inline-block rounded bg-panel px-1 py-0.5 font-mono text-[11px] text-muted">
          {platform === 'darwin' ? '⌘K' : 'Ctrl+K'}
        </kbd>
      </Button>,
    ].filter(Boolean)

    return actions
  }

  return (
    <main className="flex h-screen w-screen flex-col overflow-hidden bg-app select-none">
      <div className="flex h-full w-full flex-col overflow-hidden">
        {/*
          Instead of conditionally rendering the entire layout, we now render it once
          and use CSS classes to hide/show elements and expand the preview for fullscreen.
          This prevents components like SidePanel from unmounting, preserving their internal state.
        */}
        <EditorTitlebar
          controlsConfig={effectiveControls}
          isHidden={isPreviewFullScreen}
          projectCluster={
            <>
              <ProjectMenu
                onOpenProject={() => void openProject()}
                onOpenRecent={(path) => void openProject(path)}
                onSave={() => void handleSaveNow()}
                onSaveCopy={() => void handleSaveCopy()}
                onRename={handleRename}
                onOpenRecovery={() => void handleOpenRecovery()}
                onShowInFolder={handleShowInFolder}
                onNewRecording={handleNewRecording}
                onRecordClip={handleRecordClip}
                onOpenPublishedVideos={handleOpenAnalytics}
              />
              {metaLabel && <span className="truncate font-mono text-sm text-muted">{metaLabel}</span>}
              <SaveStatusIndicator />
            </>
          }
          actions={renderHeaderActions()}
        />

        {/* Studio Workspace (kept mounted to preserve live streaming and clock) */}
        {featureFlags.virtualStudioV2 && !hideStudio && (
          <StudioWorkspace className={cn(!isStudioMode && 'hidden')} onOpenSetupTray={() => setSetupTrayOpen(true)} />
        )}

        <div className={cn('flex flex-1 overflow-hidden', (isPreviewFullScreen || isStudioMode) && 'hidden')}>
          <div
            className={cn('flex-shrink-0 overflow-hidden bg-panel', isPreviewFullScreen && 'hidden')}
            style={isPreviewFullScreen ? undefined : { width: sidebarWidth }}
          >
            <SidePanel />
          </div>
          {/* Drag handle to resize the inspector, mirroring the timeline's height handle. */}
          {!isPreviewFullScreen && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize inspector panel"
              title="Drag to resize the inspector"
              onMouseDown={beginSidebarResize}
              className="group/inspector-resize relative z-10 w-1.5 shrink-0 cursor-ew-resize border-r border-line bg-panel
              after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent
              hover:after:bg-accent active:after:bg-accent"
            />
          )}
          <div className="flex flex-1 flex-col overflow-hidden bg-stage">
            <div
              className={cn(
                'flex min-h-0 flex-1 items-center justify-center overflow-hidden p-6',
                // Make the preview container expand to fill the screen in fullscreen mode
                isPreviewFullScreen && 'fixed inset-0 z-50 bg-black p-0',
              )}
            >
              <Preview videoRef={videoRef} onSeekFrame={handleSeekFrame} />
            </div>
            <div className={cn('flex-shrink-0', isPreviewFullScreen && 'hidden')}>
              <PreviewControls />
            </div>
            <div
              className={cn(
                'flex-shrink-0 overflow-hidden border-t border-line bg-panel',
                isPreviewFullScreen && 'hidden', // Hide Timeline in fullscreen
              )}
            >
              <Timeline videoRef={videoRef} />
            </div>
          </div>

          {/* Ed Assistant on the right */}
          {!isPreviewFullScreen && (
            <div className="w-80 shrink-0 border-l border-line bg-panel overflow-hidden">
              <EdSidebar />
            </div>
          )}
        </div>
      </div>

      {isOperationRunning &&
        isExportMinimized &&
        (() => {
          const activePercent = Math.min(
            100,
            Math.max(0, isPublishing ? (publishProgress?.stagePercent ?? 0) : exportProgress),
          )
          const roundedPercent = Math.round(activePercent)
          return (
            <button
              type="button"
              onClick={() => {
                setExportMinimized(false)
                setUnifiedModalTrigger('#export-trigger-btn')
                setUnifiedModalInitialTab(isPublishing ? 'publish' : 'export')
                setUnifiedModalOpen(true)
              }}
              title={
                isPublishing
                  ? `Publishing progress: ${roundedPercent}% — click to expand`
                  : `Export progress: ${roundedPercent}% — click to expand`
              }
              aria-label={
                isPublishing
                  ? `Publishing progress: ${roundedPercent}%, click to expand`
                  : `Export progress: ${roundedPercent}%, click to expand`
              }
              className="fixed bottom-5 right-5 z-[60] flex h-12 w-12 items-center justify-center rounded-full border border-line bg-panel text-fg shadow-[var(--sa-popover-shadow)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              {/* Accent progress stroke on a ctl track (DESIGN_SPEC §5). */}
              <svg className="absolute inset-0 h-12 w-12 -rotate-90" viewBox="0 0 56 56" aria-hidden="true">
                <circle cx="28" cy="28" r="24" fill="none" stroke="var(--sa-ctl)" strokeWidth="4" />
                <circle
                  cx="28"
                  cy="28"
                  r="24"
                  fill="none"
                  stroke="var(--sa-accent)"
                  strokeWidth="4"
                  strokeLinecap="round"
                  strokeDasharray={2 * Math.PI * 24}
                  strokeDashoffset={2 * Math.PI * 24 * (1 - activePercent / 100)}
                />
              </svg>
              <span className="relative font-mono text-sm">{roundedPercent}%</span>
            </button>
          )
        })()}
      <UnifiedExportPublishModal
        isOpen={isUnifiedModalOpen && !isExportMinimized}
        onClose={() => {
          if (isOperationRunning) {
            setExportMinimized(true)
          } else {
            setUnifiedModalOpen(false)
            setExportMinimized(false)
            clearExportResult()
          }
        }}
        initialTab={unifiedModalInitialTab}
        triggerSelector={unifiedModalTrigger}
        isExporting={isExporting}
        exportProgress={exportProgress}
        exportStage={exportStage}
        cloudProgress={exportCloudProgress}
        exportResult={exportResult}
        onStartExport={startExport}
        onCancelExport={cancelExport}
        onMinimize={() => setExportMinimized(true)}
        onRetryCloud={(req) => void retryCloud(req)}
        publishStatus={publishStatus}
        isPublishing={isPublishing}
        publishProgress={publishProgress}
        publications={publications}
        isLoadingList={isLoadingList}
        onRenderAndPublish={renderAndPublish}
        onPublish={startPublish}
        onCancelPublish={cancelPublish}
        onLoadPublications={loadPublications}
        onDeletePublication={removePublication}
        onAnalytics={publicationAnalytics}
        onSaveRenderedCopy={saveRenderedCopy}
        onCopied={(label) => pushToast({ message: `${label} copied to the clipboard` })}
      />
      <PresetModal isOpen={isPresetModalOpen} onClose={() => setPresetModalOpen(false)} />
      <SettingsModal isOpen={isSettingsModalOpen} onClose={() => setSettingsModalOpen(false)} />
      <ActivationDialog
        isOpen={isActivateOpen}
        onClose={() => setActivateOpen(false)}
        onGetPro={() => void startFirstPurchase()}
      />
      <DevicesDialog isOpen={isDevicesOpen} onClose={() => setDevicesOpen(false)} />
      <BuyCreditsDialog
        isOpen={buyCreditsOpen}
        shortfall={buyCreditsShortfall}
        onClose={() => useEditorStore.getState().closeBuyCredits()}
      />
      <WaitingForPaymentDialog
        isOpen={waitingForPayment}
        onClose={() => useEditorStore.getState().cancelWaiting()}
        onEnterKey={() => {
          useEditorStore.getState().cancelWaiting()
          setActivateOpen(true)
        }}
        onTryAgain={() => {
          useEditorStore.getState().cancelWaiting()
          useEditorStore.getState().openBuyCredits()
        }}
      />
      {/* Kept clear of the minimised-export bubble in the same corner. */}
      <ToastViewport className={isOperationRunning && isExportMinimized ? 'bottom-20' : 'bottom-5'} />

      {/* Floating AI Command Palette (Cmd+K / Ctrl+K) */}
      <EdCommandPalette isOpen={isCommandBarOpen} onClose={() => setIsCommandBarOpen(false)} />

      {/* Virtual Studio V2 Setup Tray */}
      {featureFlags.virtualStudioV2 && <StudioSetupTray open={setupTrayOpen} onClose={() => setSetupTrayOpen(false)} />}
    </main>
  )
}
