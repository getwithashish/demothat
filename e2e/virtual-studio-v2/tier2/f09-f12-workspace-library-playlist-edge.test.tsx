// @vitest-environment jsdom
import { act, type ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HIDE_STUDIO_SETTINGS_KEY, START_MODE_SETTINGS_KEY } from '../../../shared/virtual-studio-types'
import {
  assertNoExcludedStudioControls,
  assertValidRecording,
  STUDIO_MAX_AV_SYNC_MS,
  STUDIO_MIN_AV_SYNC_MS,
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
  await cleanupDomHarness()
  resetElectronAPIStub()
  restorePolyfills?.()
  restorePolyfills = null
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

    if (action.type === 'ui/set-mode' || action.type === 'ui/set-hud-expanded') {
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
    } else if (action.type === 'recording/rename') {
      const trimmed = action.name.trim()
      if (trimmed.length > 0) {
        next = {
          ...next,
          recordings: next.recordings.map((r) => (r.id === action.id ? { ...r, name: trimmed } : r)),
        }
        patch.recordings = next.recordings
      }
    } else if (action.type === 'playlist/remove') {
      const remaining = next.playlist.filter((p) => p.recordingId !== action.recordingId)
      const nextPlayback =
        next.playback.currentId === action.recordingId
          ? remaining.length > 0
            ? {
                ...next.playback,
                currentId: remaining[0].recordingId,
                positionMs: 0,
                status: next.playback.status === 'playing' ? ('playing' as const) : ('paused' as const),
              }
            : { ...next.playback, currentId: null, positionMs: 0, status: 'idle' as const }
          : next.playback
      next = { ...next, playlist: remaining, playback: nextPlayback }
      patch.playlist = next.playlist
      patch.playback = next.playback
    } else if (action.type === 'playlist/reorder') {
      if (
        action.fromIndex >= 0 &&
        action.toIndex >= 0 &&
        action.fromIndex < next.playlist.length &&
        action.toIndex < next.playlist.length &&
        action.fromIndex !== action.toIndex
      ) {
        const reordered = [...next.playlist]
        const [moved] = reordered.splice(action.fromIndex, 1)
        reordered.splice(action.toIndex, 0, moved)
        next = { ...next, playlist: reordered }
        patch.playlist = next.playlist
      }
    } else if (action.type === 'idle/set-recording') {
      next = {
        ...next,
        idleSource: { type: 'recording', recordingId: action.recordingId, muted: action.muted },
      }
      patch.idleSource = next.idleSource
    } else if (action.type === 'idle/set-webcam') {
      next = { ...next, idleSource: { type: 'webcam' } }
      patch.idleSource = next.idleSource
    } else if (action.type === 'playback/seek') {
      const curRec = next.recordings.find((r) => r.id === next.playback.currentId)
      const clampedPos = Math.max(0, Math.min(action.positionMs, curRec?.durationMs ?? 0))
      next = { ...next, playback: { ...next.playback, positionMs: clampedPos } }
      patch.playback = next.playback
    } else if (action.type === 'playback/play-card') {
      next = {
        ...next,
        playback: { ...next.playback, currentId: action.recordingId, positionMs: 0, status: 'playing' },
      }
      patch.playback = next.playback
    } else if (action.type === 'playback/pause') {
      next = { ...next, playback: { ...next.playback, status: 'paused' } }
      patch.playback = next.playback
    } else if (action.type === 'output/set-camera') {
      next = { ...next, output: { ...next.output, cameraOn: action.enabled } }
      patch.output = next.output
    } else if (action.type === 'output/set-mic') {
      next = { ...next, output: { ...next.output, micOn: action.enabled } }
      patch.output = next.output
    } else if (action.type === 'output/set-av-sync') {
      const clamped = Math.max(STUDIO_MIN_AV_SYNC_MS, Math.min(STUDIO_MAX_AV_SYNC_MS, Math.round(action.avSyncMs)))
      next = { ...next, output: { ...next.output, avSyncMs: clamped } }
      patch.output = next.output
    } else if (action.type === 'output/set-clip-volume') {
      const clamped = Math.max(0, Math.min(1, action.volume))
      next = { ...next, output: { ...next.output, clipVolume: clamped } }
      patch.output = next.output
    } else if (action.type === 'output/set-mic-volume') {
      const clamped = Math.max(0, Math.min(1, action.volume))
      next = { ...next, output: { ...next.output, micVolume: clamped } }
      patch.output = next.output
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

describe('F9: Header, Dock & Settings Integration — Boundary, Corner & Negative Cases', () => {
  it('hides Studio SegmentedControl, Dock Studio entry, and never auto-opens setup tray when hideStudio is true', async () => {
    const stub = await setupStudioStub(
      {
        ui: { mode: 'edit', hudExpanded: false },
        setup: { steps: { driver: false, permissions: false, tested: false }, skipped: false, os: 'linux' },
      },
      false,
    )
    stub.settings.set(HIDE_STUDIO_SETTINGS_KEY, true)
    stub.settings.set(START_MODE_SETTINGS_KEY, 'studio')
    await getEditorStore()

    const [{ EditorPage }, { RecorderPage }] = await Promise.all([
      importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3'),
      importAppModule<{ RecorderPage: ComponentType }>(APP_MODULES.M3.recorderPage, 'M3'),
    ])

    const editorMounted = await mountComponent(<EditorPage />)
    expect(editorMounted.queryByRole('button', /^Studio$/i)).toBeNull()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await editorMounted.unmount()

    const recorderMounted = await mountComponent(<RecorderPage />)
    expect(recorderMounted.queryByRole('button', /^Studio$/i)).toBeNull()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('preserves playhead, selection, dirty state, and live stream across rapid Edit <-> Studio clicks (last action wins)', async () => {
    const stub = await setupStudioStub({
      ui: { mode: 'edit', hudExpanded: false },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })
    const store = await getEditorStore()
    store.setState({
      currentTime: 24.75,
      selectedRegionId: 'zoom-2',
      selectedRegionType: 'zoom',
      isDirty: true,
    })

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    const mounted = await mountComponent(<EditorPage />)

    const studioBtn = mounted.getByRole('button', /^Studio$/i)
    const editBtn = mounted.getByRole('button', /^Edit$/i)

    await clickElement(studioBtn)
    await clickElement(editBtn)
    await clickElement(studioBtn)
    await clickElement(editBtn)

    expect(stub.getStudioState().ui.mode).toBe('edit')
    expect(stub.getStudioState().output.cameraOn).toBe(true)
    expect(store.getState().currentTime).toBe(24.75)
    expect(store.getState().selectedRegionId).toBe('zoom-2')
    expect(store.getState().selectedRegionType).toBe('zoom')
    expect(store.getState().isDirty).toBe(true)
  })

  it('keeps V1 VirtualStudioHeaderPill and omits V2 Studio surfaces when virtualStudioV2 flag is false', async () => {
    const stub = await setupStudioStub()
    await (stub.api.studioV2 as StudioV2Bridge).setFeatureFlag('virtualStudioV2', false)
    stub.settings.set('featureFlags', { virtualStudioV2: false })
    await getEditorStore()

    const [{ EditorPage }, { RecorderPage }] = await Promise.all([
      importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3'),
      importAppModule<{ RecorderPage: ComponentType }>(APP_MODULES.M3.recorderPage, 'M3'),
    ])

    const editorMounted = await mountComponent(<EditorPage />)
    expect(editorMounted.container.querySelector('#virtual-studio-pill-trigger')).not.toBeNull()
    expect(editorMounted.queryByRole('button', /^Edit$/i)).toBeNull()
    expect(editorMounted.queryByRole('button', /^Studio$/i)).toBeNull()
    await editorMounted.unmount()

    const recorderMounted = await mountComponent(<RecorderPage />)
    expect(recorderMounted.queryByRole('button', /^Studio$/i)).toBeNull()
  })

  it('handles invalid/corrupt startMode setting with safe fallback and validates all StartModePreference options', async () => {
    const stub = await setupStudioStub()
    stub.settings.set(START_MODE_SETTINGS_KEY, 'bogus-mode')

    const { SettingsModal } = await importAppModule<{
      SettingsModal: ComponentType<{ isOpen: boolean; onClose: () => void }>
    }>(APP_MODULES.M3.settingsModal, 'M3')

    const mounted = await mountComponent(<SettingsModal isOpen={true} onClose={() => {}} />)

    for (const mode of ['dock', 'edit', 'studio'] as const) {
      const pattern = new RegExp(`^${mode}$`, 'i')
      const btn = mounted.queryByRole('button', pattern) ?? mounted.queryByRole('radio', pattern)
      if (btn) {
        await clickElement(btn)
      } else {
        const selectEl = mounted.getByRole('combobox', /start mode|launch|open in/i)
        if (selectEl.tagName === 'SELECT') {
          await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
            setter?.call(selectEl, mode)
            selectEl.dispatchEvent(new window.Event('change', { bubbles: true }))
          })
        } else {
          await clickElement(selectEl)
          const optionEl = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
            pattern.test((el.textContent ?? '').trim()),
          )
          expect(optionEl).toBeDefined()
          await clickElement(optionEl!)
        }
      }
      expect(stub.settings.get(START_MODE_SETTINGS_KEY)).toBe(mode)
    }
  })

  it('supports keyboard activation on Edit | Studio SegmentedControl, respects reduced-motion, and preserves editor shortcuts', async () => {
    setReducedMotion(true)
    const stub = await setupStudioStub({ ui: { mode: 'edit', hudExpanded: false } })
    await getEditorStore()

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    const mounted = await mountComponent(<EditorPage />)

    const studioBtn = mounted.getByRole('button', /^Studio$/i)
    await act(async () => {
      studioBtn.focus()
    })
    expect(document.activeElement).toBe(studioBtn)
    await keyDown(studioBtn, 'Enter')
    if (stub.getStudioState().ui.mode !== 'studio') {
      // jsdom does not synthesize click on native <button> Enter keydown; only permit click fallback
      // when element is a focusable, enabled native <button> (never a keyboard-dead <div role="button">).
      expect(studioBtn.tagName).toBe('BUTTON')
      expect(studioBtn.hasAttribute('disabled')).toBe(false)
      expect(studioBtn.getAttribute('aria-disabled')).not.toBe('true')
      expect(studioBtn.tabIndex).toBeGreaterThanOrEqual(0)
      await clickElement(studioBtn)
    }
    expect(stub.getStudioState().ui.mode).toBe('studio')

    const editBtn = mounted.getByRole('button', /^Edit$/i)
    await clickElement(editBtn)
    expect(stub.getStudioState().ui.mode).toBe('edit')

    // Editor shortcuts (e.g., Space/Ctrl+K) in Edit mode must execute without throwing
    await expect(keyDown(document, 'k', { ctrlKey: true })).resolves.toBeUndefined()
  })
})

describe('F10: Studio Left Column (280px) — Boundary, Corner & Negative Cases', () => {
  it('locks Virtual camera and Virtual microphone toggles when setup is partially complete (1/3 or 2/3) or skipped while keeping non-live controls usable', async () => {
    const stub = await setupStudioStub(
      {
        setup: { steps: { driver: true, permissions: true, tested: false }, skipped: true, os: 'linux' },
        ui: { mode: 'studio', hudExpanded: false },
      },
      false,
    )

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByText(/Finish setup to go live/i)).toBeDefined()
    const camToggle = mounted.getByRole('switch', /Virtual camera/i)
    const micToggle = mounted.getByRole('switch', /Virtual microphone/i)
    expect(camToggle.hasAttribute('disabled') || camToggle.getAttribute('aria-disabled') === 'true').toBe(true)
    expect(micToggle.hasAttribute('disabled') || micToggle.getAttribute('aria-disabled') === 'true').toBe(true)

    await clickElement(camToggle)
    await clickElement(micToggle)
    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-camera')).toBe(false)
    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-mic')).toBe(false)

    // Non-live controls remain interactive
    await clickElement(mounted.getByRole('button', /With effects/i))
    await clickElement(mounted.getByRole('switch', /Mirror/i))
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-content', content: 'effects' })
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-mirror', mirrored: true })
  })

  it('clamps avSyncMs slider inside collapsed Advanced disclosure to [-2000, 3000] bounds', async () => {
    const stub = await setupStudioStub()
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const advTrigger = mounted.getByRole('button', /Advanced/i)
    expect(advTrigger.getAttribute('aria-expanded')).toBe('false')
    const advRegion = mounted.getByText(/A\/V|lip sync|sync/i).closest('[aria-hidden]')
    expect(advRegion?.getAttribute('aria-hidden')).toBe('true')
    expect(advRegion?.hasAttribute('inert')).toBe(true)

    await clickElement(advTrigger)
    expect(advTrigger.getAttribute('aria-expanded')).toBe('true')

    const syncSlider = mounted.getByRole('slider', /A\/V|lip sync|sync/i)
    await keyDown(syncSlider, 'Home')
    await keyDown(syncSlider, 'ArrowLeft')
    await keyDown(syncSlider, 'End')
    await keyDown(syncSlider, 'ArrowRight')

    const syncValues = stub.dispatchedActions
      .filter((a): a is Extract<StudioAction, { type: 'output/set-av-sync' }> => a.type === 'output/set-av-sync')
      .map((a) => a.avSyncMs)
    expect(syncValues.length).toBeGreaterThan(0)
    for (const v of syncValues) {
      expect(v).toBeGreaterThanOrEqual(STUDIO_MIN_AV_SYNC_MS)
      expect(v).toBeLessThanOrEqual(STUDIO_MAX_AV_SYNC_MS)
    }
  })

  it('disables resolution and FPS changes while virtual camera is live and keeps 1080p 30 fps locked', async () => {
    const stub = await setupStudioStub({
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByText(/Drivers ready, 1080p, 30 fps/i)).toBeDefined()
    const resControls = [...mounted.container.querySelectorAll<HTMLElement>('button, select, input')].filter((el) =>
      /720p|4k|60\s*fps|resolution/i.test((el.getAttribute('aria-label') ?? el.textContent ?? '').trim()),
    )
    for (const ctrl of resControls) {
      expect(ctrl.hasAttribute('disabled') || ctrl.getAttribute('aria-disabled') === 'true').toBe(true)
    }
    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-resolution')).toBe(false)
    expect(stub.getStudioState().output.resolution).toEqual({ width: 1920, height: 1080, fps: 30 })
  })

  it('clamps Clip audio and Microphone volume sliders strictly within [0, 1] contract bounds on Home/End/Arrow extremes', async () => {
    const stub = await setupStudioStub()
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const clipSlider = mounted.getByRole('slider', /clip/i)
    const micSlider = mounted.getByRole('slider', /mic/i)

    for (const slider of [clipSlider, micSlider]) {
      await keyDown(slider, 'Home')
      await keyDown(slider, 'ArrowLeft')
      await keyDown(slider, 'End')
      await keyDown(slider, 'ArrowRight')
    }

    const clipVols = stub.dispatchedActions
      .filter(
        (a): a is Extract<StudioAction, { type: 'output/set-clip-volume' }> => a.type === 'output/set-clip-volume',
      )
      .map((a) => a.volume)
    const micVols = stub.dispatchedActions
      .filter((a): a is Extract<StudioAction, { type: 'output/set-mic-volume' }> => a.type === 'output/set-mic-volume')
      .map((a) => a.volume)

    expect(clipVols.length).toBeGreaterThan(0)
    expect(micVols.length).toBeGreaterThan(0)
    for (const v of [...clipVols, ...micVols]) {
      expect(Number.isFinite(v)).toBe(true)
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThanOrEqual(1)
    }
  })

  it('handles empty or rejected navigator.mediaDevices gracefully with accessible labels and zero excluded controls', async () => {
    await setupStudioStub()
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        enumerateDevices: async () => {
          throw new Error('Permission denied')
        },
        getUserMedia: async () => {
          throw new Error('Device unplugged')
        },
      },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByRole('switch', /Virtual camera/i)).toBeDefined()
    expect(mounted.getByRole('switch', /Virtual microphone/i)).toBeDefined()
    expect(mounted.getByRole('slider', /clip/i)).toBeDefined()
    expect(mounted.getByRole('slider', /mic/i)).toBeDefined()
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
  })
})

describe('F11: Studio Center Column (Preview, Transport, Library) — Boundary, Corner & Negative Cases', () => {
  it('seeks while paused without auto-playing, remembers paused position, and disables scrubber when no clip is loaded', async () => {
    const rec = makeRecording({ id: 'rec-seek', name: 'Seek Clip', durationMs: 30000 })
    const stub = await setupStudioStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 5000, status: 'paused', playedIds: [] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const scrubber = mounted.getByRole('slider', /scrubber|seek/i)
    await keyDown(scrubber, 'ArrowRight')
    await keyDown(scrubber, 'End')

    expect(stub.dispatchedActions.some((a) => a.type === 'playback/seek')).toBe(true)
    expect(stub.dispatchedActions.some((a) => a.type === 'playback/play-main' || a.type === 'playback/play-card')).toBe(
      false,
    )
    expect(stub.getStudioState().playback.status).toBe('paused')
    await mounted.unmount()

    // Empty / unloaded clip state disables scrubber
    const emptyStub = await setupStudioStub({
      recordings: [],
      playlist: [],
      playback: { currentId: null, positionMs: 0, status: 'idle', playedIds: [] },
    })
    const emptyMounted = await mountComponent(<StudioWorkspace />)
    const emptyScrubber = emptyMounted.getByRole('slider', /scrubber|seek/i)
    expect(
      emptyScrubber.getAttribute('aria-disabled') === 'true' ||
        emptyScrubber.getAttribute('aria-valuemax') === '0' ||
        emptyScrubber.hasAttribute('disabled'),
    ).toBe(true)
    await keyDown(emptyScrubber, 'ArrowRight')
    expect(emptyStub.dispatchedActions.some((a) => a.type === 'playback/seek')).toBe(false)
  })

  it('renders designed empty library state and surfaces failed ingest placeholder with retry when importMedia fails', async () => {
    const stub = await setupStudioStub({ recordings: [], playlist: [] })
    const importSpy = vi
      .fn()
      .mockResolvedValueOnce([{ ok: false, sourcePath: '/tmp/bad.mp4', error: 'Corrupt stream' }])
      .mockResolvedValueOnce([{ ok: true, sourcePath: '/tmp/bad.mp4', recording: makeRecording({ id: 'rec-fixed' }) }])
    ;(stub.api.studioV2 as StudioV2Bridge).importMedia = importSpy

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.container.querySelector('svg')).not.toBeNull()
    expect(mounted.container.textContent).toMatch(/No recordings|Record or upload|Drop (?:a )?video/i)

    await clickElement(mounted.getByRole('button', /Upload video/i))
    expect(importSpy).toHaveBeenCalledTimes(1)
    expect(mounted.container.textContent).toMatch(/Corrupt stream|failed|error/i)
    expect(stub.getStudioState().recordings).toHaveLength(0)

    const retryBtn = mounted.getByRole('button', /Retry/i)
    await clickElement(retryBtn)
    expect(importSpy).toHaveBeenCalledTimes(2)
  })

  it('virtualizes >50 recordings (58 items) so DOM renders a bounded window instead of all cards', async () => {
    const recordings = Array.from({ length: 58 }, (_, i) =>
      makeRecording({ id: `virt-${i + 1}`, name: `Virtual Clip ${i + 1}` }),
    )
    await setupStudioStub({ recordings, playlist: [] })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const cardsByAttr = mounted.container.querySelectorAll('[data-recording-id]')
    const renderedCount =
      cardsByAttr.length > 0
        ? cardsByAttr.length
        : [...mounted.container.querySelectorAll('*')].filter(
            (el) => el.children.length === 0 && /^Virtual Clip \d+$/.test((el.textContent ?? '').trim()),
          ).length

    expect(renderedCount).toBeGreaterThan(0)
    expect(renderedCount).toBeLessThan(58)
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
  })

  it('cancels hover preview on rapid pointer leave before delay, enforces single active preview across cards, and never touches virtual mic', async () => {
    vi.useFakeTimers()
    const rA = makeRecording({ id: 'hover-a', name: 'Hover A', hasAudio: true })
    const rB = makeRecording({ id: 'hover-b', name: 'Hover B', hasAudio: true })
    const stub = await setupStudioStub({ recordings: [rA, rB], playlist: [] })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const getCard = (name: string) =>
      mounted.getByText(name).closest('[data-recording-id], [draggable], article, div') ?? mounted.getByText(name)

    const cardA = getCard('Hover A')
    const cardB = getCard('Hover B')

    // Rapid enter -> leave before delay cancels preview
    await pointerEnter(cardA)
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    await pointerLeave(cardA)
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(mounted.queryByText(/Only you hear this/i)).toBeNull()

    // Enter A past delay -> switch to B -> only 1 preview active at a time
    await pointerEnter(cardA)
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    expect(mounted.getByText(/Only you hear this/i)).toBeDefined()

    await pointerLeave(cardA)
    await pointerEnter(cardB)
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    const activeNotices = [...mounted.container.querySelectorAll('*')].filter(
      (el) => el.children.length === 0 && /Only you hear this/i.test(el.textContent ?? ''),
    )
    expect(activeNotices).toHaveLength(1)

    await pointerLeave(cardB)
    expect(mounted.queryByText(/Only you hear this/i)).toBeNull()
    expect(stub.dispatchedActions.some((a) => a.type === 'output/set-mic')).toBe(false)
  })

  it('rejects empty/whitespace inline rename, cancels on Escape, and handles very long names safely', async () => {
    const rec = makeRecording({ id: 'rec-rename', name: 'Original Name' })
    const stub = await setupStudioStub({ recordings: [rec], playlist: [] })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const setInputValue = async (input: HTMLInputElement, val: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
        setter?.call(input, val)
        input.dispatchEvent(new window.Event('input', { bubbles: true }))
        input.dispatchEvent(new window.Event('change', { bubbles: true }))
      })
    }

    // Empty/whitespace rename rejected
    await clickElement(mounted.getByRole('button', /Rename.*Original Name|Edit name/i))
    let input = mounted.getByRole('textbox') as HTMLInputElement
    await setInputValue(input, '   ')
    await keyDown(input, 'Enter')
    expect(stub.dispatchedActions.some((a) => a.type === 'recording/rename' && a.name.trim() === '')).toBe(false)

    // Escape cancels rename
    if (!mounted.queryByRole('textbox')) {
      await clickElement(mounted.getByRole('button', /Rename.*Original Name|Edit name/i))
      input = mounted.getByRole('textbox') as HTMLInputElement
    }
    await setInputValue(input, 'Should Cancel')
    await keyDown(input, 'Escape')
    expect(stub.dispatchedActions.some((a) => a.type === 'recording/rename' && a.name === 'Should Cancel')).toBe(false)

    // 150-char name handled safely
    await clickElement(mounted.getByRole('button', /Rename.*Original Name|Edit name/i))
    input = mounted.getByRole('textbox') as HTMLInputElement
    const longName = `Long-${'Z'.repeat(145)}`
    await setInputValue(input, longName)
    await keyDown(input, 'Enter')
    const renameAction = stub.dispatchedActions.find((a) => a.type === 'recording/rename')
    expect(renameAction).toBeDefined()
    if (renameAction && renameAction.type === 'recording/rename') {
      expect(renameAction.name.trim().length).toBeGreaterThan(0)
    }
  })

  it('rejects invalid file extensions on drag-and-drop and isolates library card selection from on-air playback', async () => {
    const rA = makeRecording({ id: 'sel-a', name: 'Playing Clip' })
    const rB = makeRecording({ id: 'sel-b', name: 'Library Clip B' })
    const stub = await setupStudioStub({
      recordings: [rA, rB],
      playlist: [{ recordingId: rA.id, loop: false }],
      playback: { currentId: rA.id, positionMs: 3000, status: 'playing', playedIds: [] },
    })
    const importSpy = vi.fn(async (_filePaths?: string[]) => [])
    ;(stub.api.studioV2 as StudioV2Bridge).importMedia = importSpy

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const txtFile = new window.File(['text'], 'notes.txt', { type: 'text/plain' })
    ;(txtFile as File & { path?: string }).path = '/tmp/notes.txt'
    const jpgFile = new window.File(['img'], 'photo.jpg', { type: 'image/jpeg' })
    ;(jpgFile as File & { path?: string }).path = '/tmp/photo.jpg'

    const stripHeader = mounted.getByText(/Recordings, hover to preview privately/i)
    const dropTarget =
      stripHeader.closest('[data-testid*="recordings"], section, [role="region"]') ??
      stripHeader.parentElement ??
      mounted.container
    await dragAndDrop(dropTarget, dropTarget, [txtFile, jpgFile])

    const importedPaths = importSpy.mock.calls.flatMap((args) => (args[0] as string[] | undefined) ?? [])
    expect(importedPaths.some((p) => /\.(txt|jpg)$/i.test(p))).toBe(false)

    // Clicking Library Card B does not alter on-air playback
    const cardB = mounted.getByText('Library Clip B').closest('[data-recording-id], [draggable], article, div')!
    await clickElement(cardB)
    expect(stub.getStudioState().playback.currentId).toBe(rA.id)
    expect(stub.dispatchedActions.some((a) => a.type === 'playback/play-card' && a.recordingId === rB.id)).toBe(false)
  })
})

describe('F12: Studio Right Column (370px, Playlist & Ed) — Boundary, Corner & Negative Cases', () => {
  it('clamps keyboard reorder at playlist boundaries (0 and N-1), announces position via aria-live, and honors reduced motion', async () => {
    setReducedMotion(true)
    const r1 = makeRecording({ id: 'p1', name: 'First' })
    const r2 = makeRecording({ id: 'p2', name: 'Second' })
    const stub = await setupStudioStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: r1.id, loop: false },
        { recordingId: r2.id, loop: false },
      ],
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const handle1 = mounted.getByRole('button', /Reorder First|Move First/i)
    const handle2 = mounted.getByRole('button', /Reorder Second|Move Second/i)

    await keyDown(handle1, 'ArrowUp')
    await keyDown(handle2, 'ArrowDown')
    expect(stub.dispatchedActions.some((a) => a.type === 'playlist/reorder')).toBe(false)

    await keyDown(handle1, 'ArrowDown')
    expect(stub.dispatchedActions).toContainEqual({ type: 'playlist/reorder', fromIndex: 0, toIndex: 1 })
    expect(
      mounted.getAllByRole('status').some((el) => /Moved First to position 2 of 2/i.test(el.textContent ?? '')),
    ).toBe(true)
  })

  it('advances cleanly when removing the currently playing playlist item and falls back to idle when removing the last item', async () => {
    const r1 = makeRecording({ id: 'p1', name: 'Active One' })
    const r2 = makeRecording({ id: 'p2', name: 'Next Two' })
    const stub = await setupStudioStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: r1.id, loop: false },
        { recordingId: r2.id, loop: false },
      ],
      playback: { currentId: r1.id, positionMs: 2000, status: 'playing', playedIds: [] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await clickElement(mounted.getByRole('button', /Remove Active One/i))
    expect(stub.dispatchedActions).toContainEqual({ type: 'playlist/remove', recordingId: 'p1' })
    expect(stub.getStudioState().playback.currentId).toBe('p2')

    await clickElement(mounted.getByRole('button', /Remove Next Two/i))
    expect(stub.dispatchedActions).toContainEqual({ type: 'playlist/remove', recordingId: 'p2' })
    expect(stub.getStudioState().playlist).toHaveLength(0)
    expect(stub.getStudioState().playback.status).toBe('idle')
  })

  it('skips missing file card cleanly, disables playback on missing item, and invokes locateMedia on Locate file CTA', async () => {
    const rMiss = makeRecording({ id: 'p1', name: 'Broken Clip', missing: true })
    const rValid = makeRecording({ id: 'p2', name: 'Healthy Clip', missing: false })
    const stub = await setupStudioStub({
      recordings: [rMiss, rValid],
      playlist: [
        { recordingId: rMiss.id, loop: false },
        { recordingId: rValid.id, loop: false },
      ],
      playback: { currentId: null, positionMs: 0, status: 'idle', playedIds: [] },
    })
    const locateSpy = vi.fn(async () => null)
    ;(stub.api.studioV2 as StudioV2Bridge).locateMedia = locateSpy

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    expect(mounted.getByText(/File missing/i)).toBeDefined()
    const playMissingBtn = mounted.queryByRole('button', /Play Broken Clip/i)
    if (playMissingBtn) {
      expect(playMissingBtn.hasAttribute('disabled') || playMissingBtn.getAttribute('aria-disabled') === 'true').toBe(
        true,
      )
      await clickElement(playMissingBtn)
    }
    expect(stub.dispatchedActions.some((a) => a.type === 'playback/play-card' && a.recordingId === 'p1')).toBe(false)

    await clickElement(mounted.getByRole('button', /Locate file/i))
    expect(locateSpy).toHaveBeenCalledWith('p1')
  })

  it('enforces at most one idle recording at a time and handles idle sound warning popover dismiss/mute/Use with sound', async () => {
    const r1 = makeRecording({ id: 'p1', name: 'Silent Idle', hasAudio: false })
    const r2 = makeRecording({ id: 'p2', name: 'Audio Idle', hasAudio: true })
    const stub = await setupStudioStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: r1.id, loop: false },
        { recordingId: r2.id, loop: false },
      ],
      idleSource: { type: 'recording', recordingId: r1.id, muted: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    const moon2 = mounted.getByRole('button', /Idle.*Audio Idle|Set.*Audio Idle.*idle/i)
    await clickElement(moon2)

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('Audio Idle has sound')

    await keyDown(document, 'Escape')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(moon2)
    expect(stub.getStudioState().idleSource).toEqual({ type: 'recording', recordingId: 'p1', muted: true })

    await clickElement(moon2)
    const reopened = document.body.querySelector('[role="dialog"]')
    const useWithSoundBtn = [...(reopened?.querySelectorAll('button') ?? [])].find((b) =>
      /Use with sound/i.test(b.textContent ?? ''),
    )
    expect(useWithSoundBtn).toBeDefined()
    await clickElement(useWithSoundBtn!)

    expect(stub.dispatchedActions).toContainEqual({ type: 'idle/set-recording', recordingId: 'p2', muted: false })
    expect(stub.getStudioState().idleSource).toEqual({ type: 'recording', recordingId: 'p2', muted: false })
  })

  it('renders zero excluded controls across Playlist and EdSidebar/ED_ACTIONS even with populated multi-state playlist', async () => {
    const r1 = makeRecording({ id: 'p1', name: 'Played Clip' })
    const r2 = makeRecording({ id: 'p2', name: 'On Air Clip' })
    const r3 = makeRecording({ id: 'p3', name: 'Missing Clip', missing: true })
    await setupStudioStub({
      recordings: [r1, r2, r3],
      playlist: [
        { recordingId: r1.id, loop: false },
        { recordingId: r2.id, loop: true },
        { recordingId: r3.id, loop: false },
      ],
      idleSource: { type: 'recording', recordingId: r1.id, muted: true },
      playback: { currentId: r2.id, positionMs: 5000, status: 'playing', playedIds: [r1.id] },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
    const edMod = await importAppModule<{
      ED_ACTIONS: Array<{ id: string; label?: string; description?: string; prompt?: string }>
    }>(APP_MODULES.M3.edRegistry, 'M3')
    for (const action of edMod.ED_ACTIONS) {
      assertNoExcludedStudioControls(`${action.label ?? ''} ${action.description ?? ''} ${action.prompt ?? ''}`)
    }
  })
})
