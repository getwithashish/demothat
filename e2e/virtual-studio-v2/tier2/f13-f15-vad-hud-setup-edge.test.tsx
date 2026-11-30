// @vitest-environment jsdom
import { act, type ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HIDE_STUDIO_SETTINGS_KEY } from '../../../shared/virtual-studio-types'
import {
  assertNoExcludedStudioControls,
  assertValidRecording,
  type DriverAuditStatus,
  type DriverInstallResult,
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
    name: overrides.name ?? 'Walkthrough Clip',
    filePath: overrides.filePath ?? `/tmp/${id}.mp4`,
    durationMs: overrides.durationMs ?? 42000,
    hasAudio: overrides.hasAudio ?? true,
    thumbnailPath: overrides.thumbnailPath ?? `/tmp/${id}.jpg`,
    proxyPath: overrides.proxyPath ?? `/tmp/${id}-proxy.mp4`,
    createdAt: overrides.createdAt ?? 1700000000000,
    ...overrides,
  }
  assertValidRecording(rec)
  return rec
}

function makeStudioState(overrides: Partial<StudioState> = {}, completeSetup = true): StudioState {
  const base = createDefaultStudioStateFixture()
  return {
    ...base,
    setup: {
      steps: completeSetup
        ? { driver: true, permissions: true, tested: true }
        : { driver: false, permissions: false, tested: false },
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

async function setupStub(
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
  stub.setStudioState(makeStudioState(stateOverrides, completeSetup))

  let rev = 1
  const rawDispatch = bridge.dispatch.bind(bridge)
  const rawSetHudExpanded = bridge.setHudExpanded.bind(bridge)
  const rawVerifySetupStep = bridge.verifySetupStep.bind(bridge)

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
    } else if (action.type === 'output/set-camera') {
      next = { ...next, output: { ...next.output, cameraOn: action.enabled } }
      patch.output = next.output
    } else if (action.type === 'output/set-mic') {
      next = { ...next, output: { ...next.output, micOn: action.enabled } }
      patch.output = next.output
    } else if (action.type === 'output/set-monitor') {
      next = { ...next, output: { ...next.output, monitor: action.enabled } }
      patch.output = next.output
    } else if (action.type === 'playback/pause') {
      next = { ...next, playback: { ...next.playback, status: 'paused' } }
      patch.playback = next.playback
    } else if (action.type === 'playback/play-card') {
      next = {
        ...next,
        playback: { ...next.playback, currentId: action.recordingId, status: 'playing', positionMs: 0 },
      }
      patch.playback = next.playback
    } else if (action.type === 'idle/set-recording') {
      next = {
        ...next,
        idleSource: { type: 'recording', recordingId: action.recordingId, muted: action.muted },
      }
      patch.idleSource = next.idleSource
    }
    if (Object.keys(patch).length > 0) {
      stub.setStudioState(next)
      stub.emitStateDiff({ revision: ++rev, patch })
    }
    return next
  }

  bridge.setHudExpanded = async (expanded: boolean, heightPx?: number) => {
    await rawSetHudExpanded(expanded, heightPx)
    const next = stub.getStudioState()
    stub.emitStateDiff({ revision: ++rev, patch: { ui: next.ui } })
  }

  bridge.verifySetupStep = async (step) => {
    const setup = await rawVerifySetupStep(step)
    stub.emitStateDiff({ revision: ++rev, patch: { setup } })
    return setup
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

async function loadSetupTrayComponent(): Promise<ComponentType<Record<string, unknown>>> {
  const mod = await importAppModule<{
    StudioSetupTray?: ComponentType<Record<string, unknown>>
    default?: ComponentType<Record<string, unknown>>
  }>(APP_MODULES.M4.setupTray, 'M4')
  const Comp = mod.StudioSetupTray ?? mod.default
  if (!Comp) {
    throw new Error('StudioSetupTray.tsx must export StudioSetupTray or default component')
  }
  return Comp
}

async function getEditorStore() {
  const mod = await importAppModule<{
    useEditorStore: {
      getState: () => { reset: () => void }
      setState: (patch: Record<string, unknown>) => void
    }
  }>('src/store/editorStore.ts', 'M1')
  resetEditorStoreFn = () => mod.useEditorStore.getState().reset()
  return mod.useEditorStore
}

async function emitSpeechBurst(stub: ElectronAPIStubController, durationMs: number, micLive = false): Promise<void> {
  const stepMs = 200
  const steps = Math.ceil(durationMs / stepMs)
  for (let i = 0; i < steps; i++) {
    stub.emitMicLevel({ rms: 0.28, speaking: true, micLive })
    await act(async () => {
      vi.advanceTimersByTime(stepMs)
    })
  }
}

async function emitSilence(stub: ElectronAPIStubController, durationMs: number, micLive = false): Promise<void> {
  const stepMs = 200
  const steps = Math.ceil(durationMs / stepMs)
  for (let i = 0; i < steps; i++) {
    stub.emitMicLevel({ rms: 0.01, speaking: false, micLive })
    await act(async () => {
      vi.advanceTimersByTime(stepMs)
    })
  }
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

describe('F13: Audio & Mic VAD Bottom Alert — Boundary, Corner & Negative Cases', () => {
  it('does NOT trigger VAD pill for short (<0.8s) or fragmented speech bursts', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-frag', name: 'Frag Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 1000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 400, false)
    await emitSilence(stub, 400, false)
    await emitSpeechBurst(stub, 500, false)
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()
  })

  it('enforces ~60s cooldown after auto-dismiss and manual dismiss before allowing repeat alert', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-cool', name: 'Cooldown Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 1000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    // Trigger -> auto-dismiss after 10s
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.getByRole('status', /audience can't hear you/i)).toBeDefined()
    await act(async () => {
      vi.advanceTimersByTime(10500)
    })
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()

    // Within 60s cooldown (+30s, +55s) -> suppressed
    await act(async () => {
      vi.advanceTimersByTime(20000)
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(25000)
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()

    // Past 60s -> allowed again
    await act(async () => {
      vi.advanceTimersByTime(20000)
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.getByRole('status', /audience can't hear you/i)).toBeDefined()

    // Manual dismiss -> also enforces ~60s cooldown before allowing repeat alert
    await clickElement(mounted.getByRole('button', /Dismiss/i))
    await act(async () => {
      vi.advanceTimersByTime(350)
    })
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()

    // Within 60s cooldown after manual dismiss -> suppressed
    await act(async () => {
      vi.advanceTimersByTime(30000)
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()

    // Past 60s after manual dismiss -> allowed again
    await act(async () => {
      vi.advanceTimersByTime(35000)
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.getByRole('status', /audience can't hear you/i)).toBeDefined()
  })

  it('enforces single-instance pill and suppresses/clears alert when camera is off, playback is paused, or mic goes live', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-sup', name: 'Suppress Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 1000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 3000, false)
    expect(mounted.getAllByRole('status', /audience can't hear you/i)).toHaveLength(1)

    // Switching playback to paused clears/suppresses alert
    stub.emitStateDiff({
      revision: 2,
      patch: { playback: { currentId: rec.id, positionMs: 1000, status: 'paused', playedIds: [] } },
    })
    await emitSpeechBurst(stub, 1000, true)
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()

    // Camera off also suppresses
    stub.emitStateDiff({
      revision: 3,
      patch: {
        playback: { currentId: rec.id, positionMs: 1000, status: 'playing', playedIds: [] },
        output: { ...stub.getStudioState().output, cameraOn: false },
      },
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()
  })

  it('pauses 10s auto-dismiss timer on pointer hover and resumes remaining time on pointer leave', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-hover', name: 'Hover Timer Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 1000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 1000, false)
    const pill = mounted.getByRole('status', /audience can't hear you/i)

    await act(async () => {
      vi.advanceTimersByTime(4000)
    })
    expect(mounted.queryByRole('status', /audience can't hear you/i)).not.toBeNull()

    await pointerEnter(pill)
    await act(async () => {
      vi.advanceTimersByTime(15000)
    })
    expect(mounted.queryByRole('status', /audience can't hear you/i)).not.toBeNull()

    await pointerLeave(pill)
    await act(async () => {
      vi.advanceTimersByTime(3000)
    })
    expect(mounted.queryByRole('status', /audience can't hear you/i)).not.toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(4000)
    })
    expect(mounted.queryByRole('status', /audience can't hear you/i)).toBeNull()
  })

  it('strictly excludes Mix mic in action on VAD pill and workspace', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-excl', name: 'Excluded Check Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 1000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 1000, false)
    const pill = mounted.getByRole('status', /audience can't hear you/i)
    assertNoExcludedStudioControls(pill.textContent ?? '')
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
    expect(mounted.getByRole('button', /Pause recording/i)).toBeDefined()
    expect(mounted.getByRole('button', /Dismiss/i)).toBeDefined()
  })
})

describe('F14: Extended Floating HUD — Boundary, Corner & Negative Cases', () => {
  it('debounces and syncs rapid expand/collapse clicks on HUD top bar chevron with hudExpanded and setHudExpanded', async () => {
    const r1 = makeRecording({ id: 'h1', name: 'HUD Rapid Clip' })
    const stub = await setupStub({
      recordings: [r1],
      playlist: [{ recordingId: r1.id, loop: false }],
      ui: { mode: 'studio', hudExpanded: false },
    })
    const origSetHud = (stub.api.studioV2 as StudioV2Bridge).setHudExpanded
    const setHudSpy = vi.fn(async (expanded: boolean, heightPx?: number) => {
      await origSetHud(expanded, heightPx)
    })
    ;(stub.api.studioV2 as StudioV2Bridge).setHudExpanded = setHudSpy

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    const getChevron = () => mounted.getByRole('button', /expand|collapse|playlist|drawer/i)
    await clickElement(getChevron())
    await clickElement(getChevron())
    await clickElement(getChevron())

    expect(stub.getStudioState().ui.hudExpanded).toBe(true)
    expect(getChevron().getAttribute('aria-expanded')).toBe('true')
    expect(
      setHudSpy.mock.calls.length > 0 || stub.dispatchedActions.some((a) => a.type === 'ui/set-hud-expanded'),
    ).toBe(true)
  })

  it('renders missing recording Error card and Not live / unplugged idle state cleanly in HUD', async () => {
    const rMiss = makeRecording({ id: 'h-miss', name: 'Missing HUD Clip', missing: true })
    const stub = await setupStub({
      recordings: [rMiss],
      playlist: [{ recordingId: rMiss.id, loop: false }],
      playback: { currentId: null, positionMs: 0, status: 'idle', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: false, micOn: false },
      ui: { mode: 'studio', hudExpanded: true },
    })

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    expect(mounted.getByText(/Not live/i)).toBeDefined()
    expect(mounted.getByText(/File missing/i)).toBeDefined()

    const playMissing = mounted.queryByRole('button', /Play Missing HUD Clip/i)
    if (playMissing) {
      expect(playMissing.hasAttribute('disabled') || playMissing.getAttribute('aria-disabled') === 'true').toBe(true)
      await clickElement(playMissing)
    }
    expect(stub.dispatchedActions.some((a) => a.type === 'playback/play-card' && a.recordingId === rMiss.id)).toBe(
      false,
    )
  })

  it('shows one-line mic-off alert on HUD during speech while recording plays and honors cooldown', async () => {
    vi.useFakeTimers()
    const r1 = makeRecording({ id: 'h-vad', name: 'HUD VAD Clip' })
    const stub = await setupStub({
      recordings: [r1],
      playlist: [{ recordingId: r1.id, loop: false }],
      playback: { currentId: r1.id, positionMs: 1000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    // <0.8s burst does not trigger
    await emitSpeechBurst(stub, 400, false)
    expect(mounted.queryByRole('status', /audience can't hear you|mic off/i)).toBeNull()

    // >=0.8s triggers compact alert
    await emitSpeechBurst(stub, 600, false)
    const alert = mounted.getByRole('status', /audience can't hear you|mic off/i)
    expect(alert).toBeDefined()
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')

    const dismissBtn = mounted.queryByRole('button', /Dismiss/i)
    if (dismissBtn) {
      await clickElement(dismissBtn)
      await emitSpeechBurst(stub, 1000, false)
      expect(mounted.queryByRole('status', /audience can't hear you|mic off/i)).toBeNull()
    }
  })

  it('strictly omits legacy source chips, Queue button, and all excluded Studio controls on MiniHudPage', async () => {
    const r1 = makeRecording({ id: 'h-clean', name: 'Clean HUD Clip' })
    await setupStub({
      recordings: [r1],
      playlist: [{ recordingId: r1.id, loop: false }],
      ui: { mode: 'studio', hudExpanded: true },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true },
    })

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    expect(mounted.queryByRole('button', /Queue/i)).toBeNull()
    expect(mounted.queryByText(/LIVE WEBCAM|CANVAS STREAM/i)).toBeNull()
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
  })

  it('provides accessible HUD controls, RollingNumber reduced-motion fallback, and Escape-closes idle popover', async () => {
    setReducedMotion(true)
    const r1 = makeRecording({ id: 'h-a11y', name: 'Accessible Clip', hasAudio: true })
    await setupStub({
      recordings: [r1],
      playlist: [{ recordingId: r1.id, loop: false }],
      playback: { currentId: r1.id, positionMs: 12000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
      ui: { mode: 'studio', hudExpanded: true },
    })

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    expect(mounted.container.querySelector('.roll')).toBeNull()
    expect(mounted.container.querySelector('.tabular-nums')).not.toBeNull()

    const chevron = mounted.getByRole('button', /expand|collapse|playlist|drawer/i)
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    expect(mounted.getByRole('button', /Pause|Resume/i)).toBeDefined()
    expect(mounted.getByRole('button', /Mic/i)).toBeDefined()
    expect(mounted.getByRole('button', /Monitor/i)).toBeDefined()

    const moonBtn = mounted.getByRole('button', /Idle.*Accessible Clip|Set.*idle/i)
    await clickElement(moonBtn)
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    await keyDown(document, 'Escape')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(moonBtn)
  })
})

describe('F15: One-Time OS-Aware Setup Flow — Boundary, Corner & Negative Cases', () => {
  it('keeps non-live Studio usable when setup is skipped with Finish setup n/3 pill and locked live toggles', async () => {
    setReducedMotion(true)
    const rec = makeRecording({ id: 'skip-rec', name: 'Local Preview Clip' })
    const stub = await setupStub(
      {
        recordings: [rec],
        playlist: [{ recordingId: rec.id, loop: false }],
        setup: { steps: { driver: true, permissions: true, tested: false }, skipped: true, os: 'linux' },
        ui: { mode: 'studio', hudExpanded: false },
      },
      false,
    )
    await getEditorStore()

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    await loadSetupTrayComponent()
    const mounted = await mountComponent(<EditorPage />)

    expect(mounted.getByText(/Finish setup,\s*2\/3/i)).toBeDefined()
    const camToggle = mounted.getByRole('switch', /Virtual camera/i)
    expect(camToggle.hasAttribute('disabled') || camToggle.getAttribute('aria-disabled') === 'true').toBe(true)

    await clickElement(mounted.getByRole('button', /Play Local Preview Clip/i))
    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/play-card', recordingId: rec.id })
  })

  it('reopens setup tray from Finish setup header pill, locked toggle trigger, and Settings even after skip', async () => {
    setReducedMotion(true)
    const stub = await setupStub(
      {
        setup: { steps: { driver: true, permissions: false, tested: false }, skipped: true, os: 'linux' },
        ui: { mode: 'studio', hudExpanded: false },
      },
      false,
    )
    await getEditorStore()

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    await loadSetupTrayComponent()

    // 1. Header Finish setup pill
    const editorMounted = await mountComponent(<EditorPage />)
    const headerPill =
      editorMounted.container.querySelector<HTMLElement>('#studio-setup-pill-trigger') ??
      editorMounted.getByRole('button', /Finish setup,\s*1\/3/i)
    await clickElement(headerPill)
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    await editorMounted.unmount()

    // 2. Locked toggle CTA in StudioWorkspace
    const onOpenSetupSpy = vi.fn()
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const wsMounted = await mountComponent(<StudioWorkspace onOpenSetupTray={onOpenSetupSpy} />)
    const lockedBtn =
      wsMounted.queryByRole('button', /Finish setup to go live|Finish setup/i) ??
      wsMounted.getByText(/Finish setup to go live/i).closest('button')
    expect(lockedBtn).not.toBeNull()
    await clickElement(lockedBtn!)
    expect(onOpenSetupSpy.mock.calls.length > 0 || document.body.querySelector('[role="dialog"]') !== null).toBe(true)
    await wsMounted.unmount()

    // 3. SettingsModal Setup re-entry
    const settingsSpy = vi.fn()
    const { SettingsModal } = await importAppModule<{
      SettingsModal: ComponentType<{ isOpen: boolean; onClose: () => void; onOpenSetup?: () => void }>
    }>(APP_MODULES.M3.settingsModal, 'M3')
    const settingsMounted = await mountComponent(
      <SettingsModal isOpen={true} onClose={() => {}} onOpenSetup={settingsSpy} />,
    )
    await clickElement(settingsMounted.getByRole('button', /setup|configure virtual studio/i))
    expect(
      settingsSpy.mock.calls.length > 0 ||
        stub.dispatchedActions.some((a) => a.type === 'setup/reset' || a.type === 'ui/set-mode') ||
        document.body.querySelector('[role="dialog"]') !== null,
    ).toBe(true)
  })

  it('re-verifies setup on launch and reverts completed state to incomplete if driver audit fails', async () => {
    setReducedMotion(true)
    const stub = await setupStub(
      {
        setup: { steps: { driver: true, permissions: true, tested: true }, skipped: false, os: 'linux' },
        ui: { mode: 'studio', hudExpanded: false },
      },
      true,
    )
    await getEditorStore()

    ;(stub.api.studioV2 as StudioV2Bridge).checkDrivers = async (): Promise<DriverAuditStatus> => ({
      os: 'linux',
      cameraDriverInstalled: false,
      micDriverInstalled: false,
    })
    ;(stub.api.studioV2 as StudioV2Bridge).verifySetupStep = async () => ({
      steps: { driver: false, permissions: true, tested: false },
      skipped: false,
      os: 'linux',
    })

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    await loadSetupTrayComponent()
    const mounted = await mountComponent(<EditorPage />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(mounted.getByText(/Finish setup/i)).toBeDefined()
    const camToggle = mounted.getByRole('switch', /Virtual camera/i)
    expect(camToggle.hasAttribute('disabled') || camToggle.getAttribute('aria-disabled') === 'true').toBe(true)
  })

  it('never displays setup tray to edit-only users (hideStudio: true) or while in Edit mode', async () => {
    setReducedMotion(true)
    const stub = await setupStub(
      {
        setup: { steps: { driver: false, permissions: false, tested: false }, skipped: false, os: 'linux' },
        ui: { mode: 'edit', hudExpanded: false },
      },
      false,
    )
    await getEditorStore()

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    await loadSetupTrayComponent()

    // In Edit mode -> no tray
    const editMount = await mountComponent(<EditorPage />)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await editMount.unmount()

    // With hideStudio: true -> no tray and no Studio button/pill
    stub.settings.set(HIDE_STUDIO_SETTINGS_KEY, true)
    const hiddenMount = await mountComponent(<EditorPage />)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(hiddenMount.queryByRole('button', /^Studio$/i)).toBeNull()
    expect(hiddenMount.container.querySelector('#studio-setup-pill-trigger')).toBeNull()
  })

  it('manages role="dialog", Escape dismissal, Back step navigation, and keyboard focus without trapping or losing progress', async () => {
    setReducedMotion(true)
    const stub = await setupStub(
      {
        setup: { steps: { driver: true, permissions: false, tested: false }, skipped: false, os: 'linux' },
      },
      false,
    )
    const onClose = vi.fn()
    const StudioSetupTray = await loadSetupTrayComponent()
    const mounted = await mountComponent(<StudioSetupTray isOpen={true} onClose={onClose} />)

    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()

    await clickElement(mounted.getByRole('button', /Back/i))
    expect(mounted.getByText(/Install virtual camera driver/i)).toBeDefined()
    expect(stub.getStudioState().setup.steps.driver).toBe(true)

    expect(mounted.getByRole('button', /Skip for now/i)).toBeDefined()
    await keyDown(document, 'Escape')
    expect(onClose).toHaveBeenCalled()
  })

  it('surfaces OS-specific manual approval or pkexec failure without completing Step 1 and skips confetti canvas under reduced motion', async () => {
    setReducedMotion(true)
    const stub = await setupStub(
      {
        setup: { steps: { driver: false, permissions: false, tested: false }, skipped: false, os: 'darwin' },
      },
      false,
    )
    ;(stub.api.studioV2 as StudioV2Bridge).installDriver = async (): Promise<DriverInstallResult> => ({
      success: false,
      requiresManualApproval: true,
      instructions: 'Approve in System Settings > Privacy & Security',
    })

    const StudioSetupTray = await loadSetupTrayComponent()
    const mounted = await mountComponent(<StudioSetupTray isOpen={true} onClose={() => {}} />)

    const installBtn = mounted.getByRole('button', /Install|Enable|Check/i)
    await clickElement(installBtn)
    expect(mounted.container.textContent).toContain('Approve in System Settings')
    expect(stub.getStudioState().setup.steps.driver).toBe(false)
    await mounted.unmount()

    // On 3/3 completion under reduced motion, Ready shown and zero <canvas> confetti spawned
    await setupStub(
      {
        setup: { steps: { driver: true, permissions: true, tested: false }, skipped: false, os: 'linux' },
      },
      false,
    )
    setReducedMotion(true)
    const readyMounted = await mountComponent(<StudioSetupTray isOpen={true} onClose={() => {}} />)
    await clickElement(readyMounted.getByRole('button', /Finish|Done|Complete|Tested/i))
    expect(readyMounted.getByText(/Ready/i)).toBeDefined()
    expect(document.body.querySelector('canvas')).toBeNull()
  })
})
