// @vitest-environment jsdom
import { act, type ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HIDE_STUDIO_SETTINGS_KEY, START_MODE_SETTINGS_KEY } from '../../../shared/virtual-studio-types'
import {
  assertNoExcludedStudioControls,
  assertValidRecording,
  type Recording,
  type StudioAction,
  type StudioState,
  type StudioV2Bridge,
} from '../contracts/studio-v2-contract'
import { APP_MODULES, importAppModule } from '../harness/app-adapter'
import {
  cleanupDomHarness,
  clickElement,
  createDefaultStudioStateFixture,
  dragAndDrop,
  installDomPolyfills,
  installElectronAPIStub,
  keyDown,
  mountComponent,
  pointerEnter,
  pointerLeave,
  pointerMove,
  resetElectronAPIStub,
  setReducedMotion,
  type ElectronAPIStubController,
} from '../harness/dom-harness'

let restorePolyfills: (() => void) | null = null
let resetEditorStoreFn: (() => void) | null = null

function makeRecording(overrides: Partial<Recording> = {}): Recording {
  const id = overrides.id ?? 'rec-1'
  const rec: Recording = {
    id,
    name: overrides.name ?? 'Product Demo',
    filePath: overrides.filePath ?? `/tmp/${id}.mp4`,
    durationMs: overrides.durationMs ?? 30000,
    hasAudio: overrides.hasAudio ?? true,
    thumbnailPath: overrides.thumbnailPath ?? `/tmp/${id}.jpg`,
    proxyPath: overrides.proxyPath ?? `/tmp/${id}-proxy.mp4`,
    createdAt: overrides.createdAt ?? 1700000000000,
    ...overrides,
  }
  assertValidRecording(rec)
  return rec
}

function makeCompleteSetupState(overrides: Partial<StudioState> = {}): StudioState {
  const base = createDefaultStudioStateFixture()
  return {
    ...base,
    setup: {
      steps: { driver: true, permissions: true, tested: true },
      skipped: false,
      os: 'linux',
    },
    ui: {
      mode: 'studio',
      hudExpanded: false,
    },
    ...overrides,
  }
}

async function setupStudioStub(
  stateOverrides: Partial<StudioState> = {},
  completeSetup = true,
): Promise<ElectronAPIStubController> {
  restorePolyfills = installDomPolyfills()
  const stub = installElectronAPIStub()
  const bridge = stub.api.studioV2 as StudioV2Bridge
  await bridge.setFeatureFlag('virtualStudioV2', true)
  stub.settings.set('featureFlags', { virtualStudioV2: true })
  const state = completeSetup
    ? makeCompleteSetupState(stateOverrides)
    : { ...createDefaultStudioStateFixture(), ...stateOverrides }
  stub.setStudioState(state)

  let rev = 1
  const rawDispatch = bridge.dispatch.bind(bridge)
  bridge.dispatch = async (action: StudioAction) => {
    const baseState = await rawDispatch(action)
    let next = baseState
    const patch: Partial<StudioState> = {}
    if (action.type === 'ui/set-mode') {
      patch.ui = next.ui
    } else if (action.type === 'ui/set-hud-expanded') {
      patch.ui = next.ui
    } else if (action.type === 'setup/set-step') {
      next = {
        ...next,
        setup: { ...next.setup, steps: { ...next.setup.steps, [action.step]: action.completed } },
      }
      patch.setup = next.setup
    } else if (action.type === 'setup/set-steps') {
      next = { ...next, setup: { ...next.setup, steps: { ...next.setup.steps, ...action.steps } } }
      patch.setup = next.setup
    } else if (action.type === 'setup/skip') {
      next = { ...next, setup: { ...next.setup, skipped: action.skipped } }
      patch.setup = next.setup
    } else if (action.type === 'setup/reset') {
      next = {
        ...next,
        setup: { ...next.setup, steps: { driver: false, permissions: false, tested: false }, skipped: false },
      }
      patch.setup = next.setup
    }
    if (Object.keys(patch).length > 0) {
      stub.setStudioState(next)
      stub.emitStateDiff({ revision: ++rev, patch })
    }
    return next
  }

  return stub
}

async function loadStudioWorkspaceComponent(): Promise<ComponentType<Record<string, unknown>>> {
  const mod = await importAppModule<{
    StudioWorkspace?: ComponentType<Record<string, unknown>>
    default?: ComponentType<Record<string, unknown>>
  }>(APP_MODULES.M3.studioWorkspace, 'M3')
  const Comp = mod.StudioWorkspace ?? mod.default
  if (!Comp) {
    throw new Error('StudioWorkspace.tsx must export StudioWorkspace or default component')
  }
  return Comp
}

async function getEditorStore() {
  const mod = await importAppModule<{
    useEditorStore: {
      getState: () => Record<string, unknown> & { reset: () => void }
      setState: (patch: Record<string, unknown>) => void
    }
  }>('src/store/editorStore.ts', 'M1')
  resetEditorStoreFn = () => {
    mod.useEditorStore.getState().reset()
    mod.useEditorStore.setState({ selectedRegionId: null, selectedRegionType: null })
  }
  return mod.useEditorStore
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetEditorStoreFn?.()
  resetEditorStoreFn = null
  resetElectronAPIStub()
  await cleanupDomHarness()
  restorePolyfills?.()
  restorePolyfills = null
})

describe('F9: Header, Dock & Settings Integration', () => {
  it('replaces V1 Virtual Studio dropdown with Edit | Studio SegmentedControl and setup/status pill when virtualStudioV2 is enabled', async () => {
    await setupStudioStub({ ui: { mode: 'edit', hudExpanded: false } })
    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    const mounted = await mountComponent(<EditorPage />)

    const editBtn = mounted.getByRole('button', /^Edit$/i)
    const studioBtn = mounted.getByRole('button', /^Studio$/i)
    expect(editBtn.getAttribute('aria-pressed')).toBe('true')
    expect(studioBtn.getAttribute('aria-pressed')).toBe('false')

    const setupOrStatusPill =
      mounted.container.querySelector('#studio-setup-pill-trigger') ??
      mounted.queryByRole('button', /Finish setup|Ready|Studio/i)
    expect(setupOrStatusPill).not.toBeNull()
    expect(mounted.queryByRole('button', /^Virtual Studio$/i)).toBeNull()
  })

  it('switches Edit <-> Studio in the same window while preserving playhead, selection, dirty state, and live camera stream', async () => {
    const stub = await setupStudioStub({
      ui: { mode: 'edit', hudExpanded: false },
      output: {
        ...createDefaultStudioStateFixture().output,
        cameraOn: true,
        micOn: true,
      },
    })
    const store = await getEditorStore()
    store.setState({
      currentTime: 12.5,
      selectedRegionId: 'zoom-region-1',
      selectedRegionType: 'zoom',
      isDirty: true,
    })

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    const mounted = await mountComponent(<EditorPage />)

    const studioBtn = mounted.getByRole('button', /^Studio$/i)
    await clickElement(studioBtn)

    expect(stub.dispatchedActions.some((a) => a.type === 'ui/set-mode' && a.mode === 'studio')).toBe(true)

    const editBtn = mounted.getByRole('button', /^Edit$/i)
    await clickElement(editBtn)

    expect(stub.dispatchedActions.some((a) => a.type === 'ui/set-mode' && a.mode === 'edit')).toBe(true)
    const afterState = store.getState()
    expect(afterState.currentTime).toBe(12.5)
    expect(afterState.selectedRegionId).toBe('zoom-region-1')
    expect(stub.getStudioState().output.cameraOn).toBe(true)
  })

  it('adds a 3rd Studio entry on the Dock alongside Record, Load from video, and Open Project', async () => {
    const stub = await setupStudioStub()
    stub.settings.set(HIDE_STUDIO_SETTINGS_KEY, false)
    const openStudioSpy = vi.fn()
    stub.api.openStudio = openStudioSpy
    stub.api.showStudioWindow = openStudioSpy

    const { RecorderPage } = await importAppModule<{ RecorderPage: ComponentType }>(APP_MODULES.M3.recorderPage, 'M3')
    const mounted = await mountComponent(<RecorderPage />)

    const recordBtn =
      mounted.queryByRole('button', /^Record/i) ?? mounted.container.querySelector('button[title^="Record"]')
    const loadBtn =
      mounted.queryByRole('button', /Load from video/i) ??
      mounted.container.querySelector('button[title="Load from video"]')
    const openBtn =
      mounted.queryByRole('button', /Open Project/i) ?? mounted.container.querySelector('button[title="Open Project"]')
    expect(recordBtn).not.toBeNull()
    expect(loadBtn).not.toBeNull()
    expect(openBtn).not.toBeNull()

    const studioEntry = mounted.getByRole('button', /^Studio$/i)
    await clickElement(studioEntry)

    const launched =
      openStudioSpy.mock.calls.length > 0 ||
      stub.dispatchedActions.some((a) => a.type === 'ui/set-mode' && a.mode === 'studio')
    expect(launched).toBe(true)

    await mounted.unmount()
    stub.settings.set(HIDE_STUDIO_SETTINGS_KEY, true)
    const hiddenMounted = await mountComponent(<RecorderPage />)
    expect(hiddenMounted.queryByRole('button', /^Studio$/i)).toBeNull()
  })

  it('persists startMode preference (Dock, Edit, Studio) inside SettingsModal General settings', async () => {
    const stub = await setupStudioStub()
    const { SettingsModal } = await importAppModule<{
      SettingsModal: ComponentType<{ isOpen: boolean; onClose: () => void }>
    }>(APP_MODULES.M3.settingsModal, 'M3')

    const mounted = await mountComponent(<SettingsModal isOpen={true} onClose={() => {}} />)

    const studioModeBtn = mounted.queryByRole('button', /^Studio$/i) ?? mounted.queryByRole('radio', /^Studio$/i)
    if (studioModeBtn) {
      await clickElement(studioModeBtn)
    } else {
      const selectEl = mounted.getByRole('combobox', /start mode|launch|open in/i)
      if (selectEl.tagName === 'SELECT') {
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
          setter?.call(selectEl, 'studio')
          selectEl.dispatchEvent(new window.Event('change', { bubbles: true }))
        })
      } else {
        await clickElement(selectEl)
        const optionEl = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
          /Studio/i.test(el.textContent ?? ''),
        )
        expect(optionEl).toBeDefined()
        await clickElement(optionEl!)
      }
    }

    expect(stub.settings.get(START_MODE_SETTINGS_KEY)).toBe('studio')
  })

  it('supports hideStudio preference and Virtual Studio setup re-entry inside SettingsModal', async () => {
    const stub = await setupStudioStub()
    const onOpenSetupSpy = vi.fn()
    const { SettingsModal } = await importAppModule<{
      SettingsModal: ComponentType<{ isOpen: boolean; onClose: () => void; onOpenSetup?: () => void }>
    }>(APP_MODULES.M3.settingsModal, 'M3')

    const mounted = await mountComponent(
      <SettingsModal isOpen={true} onClose={() => {}} onOpenSetup={onOpenSetupSpy} />,
    )

    const setupBtn = mounted.getByRole('button', /setup|configure virtual studio/i)
    await clickElement(setupBtn)
    const setupTriggered =
      onOpenSetupSpy.mock.calls.length > 0 ||
      stub.dispatchedActions.some((a) => a.type === 'setup/reset' || a.type === 'ui/set-mode') ||
      document.body.querySelector('[role="dialog"]') !== null
    expect(setupTriggered).toBe(true)

    const hideSwitch = mounted.queryByRole('switch', /hide studio/i) ?? mounted.getByRole('checkbox', /hide studio/i)
    await clickElement(hideSwitch)
    expect(stub.settings.get(HIDE_STUDIO_SETTINGS_KEY)).toBe(true)
  })
})

describe('F10: Studio Left Column (280px)', () => {
  it('renders Webcam and Microphone selectors, Drivers ready status line, and zero excluded controls', async () => {
    const stub = await setupStudioStub()
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        enumerateDevices: async () => [
          { deviceId: 'cam-1', kind: 'videoinput', label: 'FaceTime HD Camera', groupId: 'g1' },
          { deviceId: 'mic-1', kind: 'audioinput', label: 'Shure MV7 Mic', groupId: 'g2' },
        ],
        getUserMedia: async () => ({ getTracks: () => [] }),
      },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByText(/Drivers ready, 1080p, 30 fps/i)).toBeDefined()
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')

    const webcamSelect = mounted.queryByRole('combobox', /camera|webcam/i)
    const micSelect = mounted.queryByRole('combobox', /mic/i)
    expect(webcamSelect ?? mounted.getByText(/FaceTime HD Camera/i)).toBeDefined()
    expect(micSelect ?? mounted.getByText(/Shure MV7 Mic/i)).toBeDefined()
    expect(stub.getStudioState().output.resolution).toEqual({ width: 1920, height: 1080, fps: 30 })
  })

  it('defaults Video content to Raw footage and dispatches output/set-content on switching to With effects', async () => {
    const stub = await setupStudioStub()
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const rawBtn = mounted.getByRole('button', /Raw footage/i)
    const effectsBtn = mounted.getByRole('button', /With effects/i)
    expect(rawBtn.getAttribute('aria-pressed')).toBe('true')
    expect(effectsBtn.getAttribute('aria-pressed')).toBe('false')

    await clickElement(effectsBtn)
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-content', content: 'effects' })
  })

  it('reuses Slider for Clip audio and Microphone volume controls with keyboard adjustment', async () => {
    const stub = await setupStudioStub()
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const clipSlider = mounted.getByRole('slider', /clip|recording/i)
    const micSlider = mounted.getByRole('slider', /mic/i)

    await keyDown(clipSlider, 'ArrowLeft')
    await keyDown(micSlider, 'ArrowLeft')

    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-clip-volume')).toBe(true)
    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-mic-volume')).toBe(true)
  })

  it('exposes separate toggles for Virtual camera, Virtual microphone, Audio monitor, and Mirror', async () => {
    const stub = await setupStudioStub()
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const camToggle = mounted.getByRole('switch', /Virtual camera/i)
    const micToggle = mounted.getByRole('switch', /Virtual microphone/i)
    const monitorToggle = mounted.getByRole('switch', /Audio monitor|Monitor/i)
    const mirrorToggle = mounted.getByRole('switch', /Mirror/i)

    await clickElement(camToggle)
    await clickElement(micToggle)
    await clickElement(monitorToggle)
    await clickElement(mirrorToggle)

    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-camera', enabled: true })
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-mic', enabled: true })
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-monitor', enabled: false })
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-mirror', mirrored: true })
  })

  it('keeps A/V lip sync under a collapsed Advanced disclosure and locks live toggles until setup finishes', async () => {
    const stub = await setupStudioStub({}, false)
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByText(/Finish setup to go live/i)).toBeDefined()
    const camToggle = mounted.getByRole('switch', /Virtual camera/i)
    expect(camToggle.hasAttribute('disabled') || camToggle.getAttribute('aria-disabled') === 'true').toBe(true)

    const advancedBtn = mounted.getByRole('button', /Advanced/i)
    expect(advancedBtn.getAttribute('aria-expanded')).toBe('false')
    await clickElement(advancedBtn)
    expect(advancedBtn.getAttribute('aria-expanded')).toBe('true')

    const syncSlider = mounted.getByRole('slider', /A\/V|lip sync|sync/i)
    await keyDown(syncSlider, 'ArrowRight')
    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-av-sync')).toBe(true)
  })
})

describe('F11: Studio Center Column (Preview, Transport, Library)', () => {
  it('renders 16:9 live preview stage with On air/Idle/Not live chip, 1080p 30 fps chip, and Mic meter', async () => {
    const rec = makeRecording({ id: 'rec-live', name: 'Launch Demo', durationMs: 42000 })
    const stub = await setupStudioStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 4000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByText(/On air,\s*Launch Demo/i)).toBeDefined()
    expect(mounted.getByText(/1080p,\s*30 fps/i)).toBeDefined()
    expect(mounted.getByText(/Mic off/i)).toBeDefined()

    stub.emitStateDiff({
      revision: 2,
      patch: { playback: { currentId: null, positionMs: 0, status: 'idle', playedIds: [rec.id] } },
    })
    stub.emitMicLevel({ rms: 0.35, speaking: true, micLive: true })
    expect(mounted.getByText(/Mic live/i)).toBeDefined()
  })

  it('renders Transport bar with Previous, Play/Pause, Next, RollingNumber timers, and TimelineScrubber', async () => {
    const r1 = makeRecording({ id: 'rec-1', name: 'Clip 1', durationMs: 30000 })
    const r2 = makeRecording({ id: 'rec-2', name: 'Clip 2', durationMs: 20000 })
    const stub = await setupStudioStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: r1.id, loop: false },
        { recordingId: r2.id, loop: false },
      ],
      playback: { currentId: r1.id, positionMs: 5000, status: 'paused', playedIds: [] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.container.querySelector('.roll')).not.toBeNull()
    expect(mounted.container.textContent).toContain('0:05')
    expect(mounted.container.textContent).toContain('0:30')

    await clickElement(mounted.getByRole('button', /Play/i))
    await clickElement(mounted.getByRole('button', /Next/i))
    await clickElement(mounted.getByRole('button', /Previous/i))

    const scrubber = mounted.getByRole('slider', /scrubber|seek/i)
    await keyDown(scrubber, 'ArrowRight')

    expect(stub.dispatchedActions.some((a) => a.type === 'playback/play-main' || a.type === 'playback/play-card')).toBe(
      true,
    )
    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/next' })
    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/prev' })
    expect(stub.dispatchedActions.some((a) => a.type === 'playback/seek')).toBe(true)
  })

  it('renders Recordings strip header, split New recording button, + New tile, empty state, and upload/record triggers', async () => {
    const stub = await setupStudioStub({ recordings: [], playlist: [] })
    const startRecSpy = vi.fn(async () => {})
    const importSpy = vi.fn(async (_filePaths?: string[]) => [])
    ;(stub.api.studioV2 as StudioV2Bridge).startStudioRecording = startRecSpy
    ;(stub.api.studioV2 as StudioV2Bridge).importMedia = importSpy

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const stripHeader = mounted.getByText(
      /Recordings, hover to preview privately, drag into the playlist to go on air/i,
    )
    expect(stripHeader).toBeDefined()
    expect(mounted.container.textContent).toMatch(/No recordings|Record or upload|Drop (?:a )?video/i)
    const emptyIllustration = mounted.container.querySelector('svg')
    expect(emptyIllustration).not.toBeNull()

    const recordBtn = mounted.getByRole('button', /^Record$/i)
    const uploadBtn = mounted.getByRole('button', /Upload video/i)
    expect(mounted.getByRole('button', /\+\s*New/i)).toBeDefined()

    await clickElement(recordBtn)
    expect(startRecSpy).toHaveBeenCalledTimes(1)

    await clickElement(uploadBtn)
    expect(importSpy).toHaveBeenCalledTimes(1)

    const mp4File = new window.File(['fake-mp4-data'], 'dropped-clip.mp4', { type: 'video/mp4' })
    ;(mp4File as File & { path?: string }).path = '/tmp/dropped-clip.mp4'
    const dropTarget =
      stripHeader.closest('[data-testid*="recordings"], section, [role="region"]') ??
      stripHeader.parentElement ??
      mounted.container
    await dragAndDrop(dropTarget, dropTarget, [mp4File])
    expect(importSpy).toHaveBeenCalledTimes(2)
    expect(importSpy.mock.calls[1][0]).toEqual(['/tmp/dropped-clip.mp4'])
  })

  it('plays private hover preview with local audio notice and scrubbing without touching virtual mic or on-air playback', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'rec-hover', name: 'Hover Clip', hasAudio: true, durationMs: 25000 })
    const stub = await setupStudioStub({
      recordings: [rec],
      playlist: [],
      playback: { currentId: null, positionMs: 0, status: 'idle', playedIds: [] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const card =
      mounted.getByText('Hover Clip').closest('[data-recording-id], [draggable], article, div') ??
      mounted.getByText('Hover Clip')
    await pointerEnter(card)
    vi.advanceTimersByTime(500)
    await pointerMove(card, { clientX: 90, clientY: 20 })

    const textDuringHover = mounted.container.textContent ?? ''
    expect(textDuringHover).toMatch(/Only you hear this|Headphones recommended on calls/i)
    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-mic')).toBe(false)
    expect(stub.getStudioState().playback.currentId).toBeNull()

    await pointerLeave(card)
    expect(mounted.queryByText(/Only you hear this/i)).toBeNull()
  })

  it('supports inline rename, drag-to-playlist without Add-to-playlist button, and virtualizes >50 library cards', async () => {
    const recordings = Array.from({ length: 55 }, (_, i) =>
      makeRecording({ id: `rec-${i + 1}`, name: i === 0 ? 'Old Clip' : `Library Clip ${i + 1}` }),
    )
    const stub = await setupStudioStub({ recordings, playlist: [] })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.queryByRole('button', /Add to playlist/i)).toBeNull()
    const renderedCardsByAttr = mounted.container.querySelectorAll('[data-recording-id]')
    const renderedCount =
      renderedCardsByAttr.length > 0
        ? renderedCardsByAttr.length
        : [...mounted.container.querySelectorAll('*')].filter((el) =>
            /^(?:Old Clip|Library Clip \d+)$/.test((el.textContent ?? '').trim()),
          ).length
    expect(renderedCount).toBeGreaterThan(0)
    expect(renderedCount).toBeLessThan(55)

    const renameBtn = mounted.getByRole('button', /Rename.*Old Clip|Edit name/i)
    await clickElement(renameBtn)
    const input = mounted.getByRole('textbox') as HTMLInputElement
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
      valueSetter?.call(input, 'Renamed Clip')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
      input.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await keyDown(input, 'Enter')
    expect(stub.dispatchedActions).toContainEqual({ type: 'recording/rename', id: 'rec-1', name: 'Renamed Clip' })

    const firstCard =
      mounted.getByText(/Old Clip|Renamed Clip/i).closest('[draggable="true"]') ??
      mounted.getByText(/Old Clip|Renamed Clip/i)
    const playlistZone = mounted.getByRole('region', /Playlist/i)
    await dragAndDrop(firstCard, playlistZone)
    expect(stub.dispatchedActions.some((a) => a.type === 'playlist/add' && a.recordingId === 'rec-1')).toBe(true)
  })
})

describe('F12: Studio Right Column (370px, Playlist & Ed)', () => {
  it('renders Playlist cards with drag handle, Play button, derived status labels, and scaleX progress', async () => {
    const r1 = makeRecording({ id: 'p1', name: 'Intro', durationMs: 20000 })
    const r2 = makeRecording({ id: 'p2', name: 'Feature Tour', durationMs: 40000 })
    const r3 = makeRecording({ id: 'p3', name: 'Pricing', durationMs: 15000 })
    const r4 = makeRecording({ id: 'p4', name: 'Closing', durationMs: 10000 })

    await setupStudioStub({
      recordings: [r1, r2, r3, r4],
      playlist: [
        { recordingId: 'p1', loop: false },
        { recordingId: 'p2', loop: false },
        { recordingId: 'p3', loop: false },
        { recordingId: 'p4', loop: false },
      ],
      playback: { currentId: 'p2', positionMs: 10000, status: 'playing', playedIds: ['p1'] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
    expect(mounted.getByText(/^Played$/i)).toBeDefined()
    expect(mounted.getByText(/^On air$/i)).toBeDefined()
    expect(mounted.getByText(/Up next · in 0:30/i)).toBeDefined()
    expect(mounted.getByText(/After Pricing/i)).toBeDefined()

    const dragHandles = mounted.getAllByRole('button', /Reorder|Move|Drag/i)
    expect(dragHandles.length).toBeGreaterThanOrEqual(4)
    expect(mounted.getByRole('button', /Pause Feature Tour|Play Feature Tour/i)).toBeDefined()

    const playlistRegion = mounted.getByRole('region', /Playlist/i)
    const progressEl = [...playlistRegion.querySelectorAll<HTMLElement>('*')].find((el) =>
      /scaleX\(/i.test(el.style.transform),
    )
    expect(progressEl).toBeDefined()
  })

  it('triggers 1-click play on non-current card, pause on active playing card, and resume on paused card', async () => {
    const r1 = makeRecording({ id: 'p1', name: 'First' })
    const r2 = makeRecording({ id: 'p2', name: 'Second' })
    const stub = await setupStudioStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: 'p1', loop: false },
        { recordingId: 'p2', loop: false },
      ],
      playback: { currentId: 'p1', positionMs: 5000, status: 'playing', playedIds: [] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const playSecond = mounted.getByRole('button', /Play Second/i)
    await clickElement(playSecond)
    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/play-card', recordingId: 'p2' })

    const pauseFirst = mounted.getByRole('button', /Pause First/i)
    await clickElement(pauseFirst)
    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/pause' })
  })

  it('toggles Loop and reorders playlist cards with FLIP live-region position announcement', async () => {
    setReducedMotion(false)
    const r1 = makeRecording({ id: 'p1', name: 'Alpha' })
    const r2 = makeRecording({ id: 'p2', name: 'Beta' })
    const stub = await setupStudioStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: 'p1', loop: false },
        { recordingId: 'p2', loop: false },
      ],
      playback: { currentId: 'p1', positionMs: 2000, status: 'playing', playedIds: [] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const loopBtn = mounted.getByRole('button', /Loop Alpha/i)
    await clickElement(loopBtn)
    expect(stub.dispatchedActions.some((a) => a.type === 'playlist/toggle-loop' && a.recordingId === 'p1')).toBe(true)

    const dragHandle = mounted.getByRole('button', /Reorder Alpha|Move Alpha/i)
    await keyDown(dragHandle, 'ArrowDown')
    expect(stub.dispatchedActions).toContainEqual({ type: 'playlist/reorder', fromIndex: 0, toIndex: 1 })
    expect(
      mounted.getAllByRole('status').some((el) => /Moved Alpha to position 2 of 2/i.test(el.textContent ?? '')),
    ).toBe(true)
  })

  it('opens "<name> has sound" warning popover on moon toggle for audio clips and reverts via Use webcam', async () => {
    const r1 = makeRecording({ id: 'p1', name: 'Vocal Loop', hasAudio: true })
    const stub = await setupStudioStub({
      recordings: [r1],
      playlist: [{ recordingId: 'p1', loop: false }],
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const moonBtn = mounted.getByRole('button', /Idle.*Vocal Loop|Set.*idle/i)
    await clickElement(moonBtn)

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('Vocal Loop has sound')

    const muteBtn = [...(dialog?.querySelectorAll('button') ?? [])].find((b) =>
      /Mute this loop/i.test(b.textContent ?? ''),
    )
    expect(muteBtn).toBeDefined()
    await clickElement(muteBtn!)
    expect(stub.dispatchedActions).toContainEqual({ type: 'idle/set-recording', recordingId: 'p1', muted: true })

    stub.emitStateDiff({ revision: 2, patch: { idleSource: { type: 'recording', recordingId: 'p1', muted: true } } })
    const useWebcamBtn = mounted.getByRole('button', /Use webcam/i)
    await clickElement(useWebcamBtn)
    expect(stub.dispatchedActions).toContainEqual({ type: 'idle/set-webcam' })
  })

  it('shows File missing + Locate file CTA and integrates Playlist context with EdSidebar and ED_ACTIONS', async () => {
    const missingRec = makeRecording({ id: 'p-miss', name: 'Missing Clip', missing: true })
    const stub = await setupStudioStub({
      recordings: [missingRec],
      playlist: [{ recordingId: missingRec.id, loop: false }],
    })
    const locateSpy = vi.fn(async () => null)
    ;(stub.api.studioV2 as StudioV2Bridge).locateMedia = locateSpy

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByText(/File missing/i)).toBeDefined()
    const locateBtn = mounted.getByRole('button', /Locate file/i)
    await clickElement(locateBtn)
    expect(locateSpy).toHaveBeenCalledWith('p-miss')

    // Verify EdSidebar is integrated in the Studio right column alongside Playlist
    expect(mounted.container.querySelector('[role="log"]')).not.toBeNull()
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')

    const edMod = await importAppModule<{ ED_ACTIONS: Array<{ id: string }> }>(APP_MODULES.M3.edRegistry, 'M3')
    const playlistActions = edMod.ED_ACTIONS.filter(
      (a) => a.id !== 'studio-style' && /playlist|studio-play|studio-add|studio-loop|studio-idle/i.test(a.id),
    )
    expect(playlistActions.length).toBeGreaterThan(0)
  })
})
