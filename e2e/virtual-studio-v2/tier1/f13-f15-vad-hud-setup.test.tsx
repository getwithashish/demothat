// @vitest-environment jsdom
import { act, type ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HIDE_STUDIO_SETTINGS_KEY } from '../../../shared/virtual-studio-types'
import {
  assertNoExcludedStudioControls,
  assertValidRecording,
  type DriverAuditStatus,
  type Recording,
  type StudioAction,
  type StudioOS,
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
    } else if (action.type === 'playlist/toggle-loop') {
      next = {
        ...next,
        playlist: next.playlist.map((p) =>
          p.recordingId === action.recordingId ? { ...p, loop: action.loop ?? !p.loop } : p,
        ),
      }
      patch.playlist = next.playlist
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

describe('F13: Audio & Mic VAD Bottom Alert', () => {
  it('triggers a single non-modal role="status" pill after ~0.8s continuous speech while a recording plays', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-1', name: 'Demo Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 1000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 400, false)
    expect(mounted.queryByText(/audience can't hear you/i)).toBeNull()

    await emitSpeechBurst(stub, 600, false)
    const alerts = mounted.getAllByRole('status', /audience can't hear you/i)
    expect(alerts).toHaveLength(1)
    expect(alerts[0].textContent).toContain("Your audience can't hear you while a recording plays")
    expect(mounted.getByRole('button', /Pause recording/i)).toBeDefined()

    // Additional speech while open must NOT spawn a second instance
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.getAllByRole('status', /audience can't hear you/i)).toHaveLength(1)
  })

  it('clicking Pause recording dispatches playback/pause and dismisses the VAD pill', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-2', name: 'Demo Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 2000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 1000, false)
    const pauseBtn = mounted.getByRole('button', /Pause recording/i)
    await clickElement(pauseBtn)

    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/pause' })
    expect(mounted.queryByText(/audience can't hear you/i)).toBeNull()
  })

  it('auto-dismisses after 10s and pauses countdown timer while hovered', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-3', name: 'Demo Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 2000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 1000, false)
    const pill = mounted.getByRole('status', /audience can't hear you/i)

    await pointerEnter(pill)
    await act(async () => {
      vi.advanceTimersByTime(12000)
    })
    expect(mounted.queryByText(/audience can't hear you/i)).not.toBeNull()

    await pointerLeave(pill)
    await act(async () => {
      vi.advanceTimersByTime(10500)
    })
    expect(mounted.queryByText(/audience can't hear you/i)).toBeNull()
  })

  it('enforces ~60s cooldown after dismiss before re-triggering on local speech', async () => {
    vi.useFakeTimers()
    const rec = makeRecording({ id: 'vad-4', name: 'Demo Clip' })
    const stub = await setupStub({
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      playback: { currentId: rec.id, positionMs: 2000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 1000, false)
    const dismissBtn = mounted.getByRole('button', /Dismiss/i)
    await clickElement(dismissBtn)
    expect(mounted.queryByText(/audience can't hear you/i)).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(10000)
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.queryByText(/audience can't hear you/i)).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(60000)
    })
    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.getByRole('status', /audience can't hear you/i)).toBeDefined()
  })

  it('does NOT alert when live webcam is active and contains zero excluded Mix mic in controls', async () => {
    vi.useFakeTimers()
    const stub = await setupStub({
      recordings: [],
      playlist: [],
      idleSource: { type: 'webcam' },
      playback: { currentId: null, positionMs: 0, status: 'idle', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true },
    })

    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const mounted = await mountComponent(<StudioWorkspace />)

    await emitSpeechBurst(stub, 1500, true)
    expect(mounted.queryByText(/audience can't hear you/i)).toBeNull()
    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
  })
})

describe('F14: Extended Floating HUD', () => {
  it('renders always-visible top bar with ON AIR, current recording name, RollingNumber times, Next in / Looping, and chevron', async () => {
    const r1 = makeRecording({ id: 'h1', name: 'Hero Walkthrough', durationMs: 42000 })
    const r2 = makeRecording({ id: 'h2', name: 'Pricing Slide', durationMs: 30000 })
    const stub = await setupStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: r1.id, loop: false },
        { recordingId: r2.id, loop: false },
      ],
      playback: { currentId: r1.id, positionMs: 12000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: false },
    })

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    expect(mounted.getByText(/ON AIR/i)).toBeDefined()
    expect(mounted.getByText(/Hero Walkthrough/i)).toBeDefined()
    expect(mounted.container.textContent).toContain('0:12')
    expect(mounted.container.textContent).toContain('0:42')
    expect(mounted.getByText(/Next in 0:30/i)).toBeDefined()

    const chevron = mounted.getByRole('button', /expand|playlist|drawer/i)
    expect(chevron.getAttribute('aria-expanded')).toBe('false')

    stub.emitStateDiff({
      revision: 2,
      patch: {
        playlist: [
          { recordingId: r1.id, loop: true },
          { recordingId: r2.id, loop: false },
        ],
      },
    })
    expect(mounted.getByText(/Looping/i)).toBeDefined()
  })

  it('removes legacy source chips and Queue button and renders loopback hudUrl preview', async () => {
    await setupStub({
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true },
    })
    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    assertNoExcludedStudioControls(mounted.container.textContent ?? '')
    expect(mounted.queryByRole('button', /Queue/i)).toBeNull()
    expect(mounted.queryByText(/LIVE WEBCAM|CANVAS STREAM/i)).toBeNull()

    const previewImg = mounted.container.querySelector('img')
    expect(previewImg?.getAttribute('src')).toContain('/hud.mjpg')
  })

  it('toggles drawer via top bar chevron synced with hudExpanded and setHudExpanded', async () => {
    const r1 = makeRecording({ id: 'h1', name: 'Drawer Clip' })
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

    const chevron = mounted.getByRole('button', /expand|playlist|drawer/i)
    await clickElement(chevron)

    const expandedTriggered =
      setHudSpy.mock.calls.some((args) => args[0] === true) ||
      stub.dispatchedActions.some((a) => a.type === 'ui/set-hud-expanded' && a.expanded === true)
    expect(expandedTriggered).toBe(true)
    expect(mounted.getByText(/When idle/i)).toBeDefined()

    await clickElement(mounted.getByRole('button', /collapse|expand|playlist|drawer/i))
    const collapsedTriggered =
      setHudSpy.mock.calls.some((args) => args[0] === false) ||
      stub.dispatchedActions.some((a) => a.type === 'ui/set-hud-expanded' && a.expanded === false)
    expect(collapsedTriggered).toBe(true)
  })

  it('supports compact playlist Play, Loop, and Idle moon + sound warning popover inside expanded HUD drawer', async () => {
    const r1 = makeRecording({ id: 'h1', name: 'First HUD Clip', hasAudio: false })
    const r2 = makeRecording({ id: 'h2', name: 'Loud HUD Clip', hasAudio: true })
    const stub = await setupStub({
      recordings: [r1, r2],
      playlist: [
        { recordingId: r1.id, loop: false },
        { recordingId: r2.id, loop: false },
      ],
      playback: { currentId: r1.id, positionMs: 2000, status: 'playing', playedIds: [] },
      ui: { mode: 'studio', hudExpanded: true },
    })

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    await clickElement(mounted.getByRole('button', /Play Loud HUD Clip/i))
    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/play-card', recordingId: r2.id })

    await clickElement(mounted.getByRole('button', /Loop Loud HUD Clip/i))
    expect(stub.dispatchedActions.some((a) => a.type === 'playlist/toggle-loop' && a.recordingId === r2.id)).toBe(true)

    await clickElement(mounted.getByRole('button', /Idle.*Loud HUD Clip|Set.*idle/i))
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('Loud HUD Clip has sound')
  })

  it('keeps footer Resume/Pause, Mic On/Off, Monitor controls and displays one-line mic-off alert on speech', async () => {
    vi.useFakeTimers()
    const r1 = makeRecording({ id: 'h1', name: 'Active Clip' })
    const stub = await setupStub({
      recordings: [r1],
      playlist: [{ recordingId: r1.id, loop: false }],
      playback: { currentId: r1.id, positionMs: 2000, status: 'playing', playedIds: [] },
      output: { ...createDefaultStudioStateFixture().output, cameraOn: true, micOn: true, monitor: true },
    })

    const { MiniHudPage } = await importAppModule<{ MiniHudPage: ComponentType }>(APP_MODULES.M4.miniHudPage, 'M4')
    const mounted = await mountComponent(<MiniHudPage />)

    await clickElement(mounted.getByRole('button', /Pause/i))
    await clickElement(mounted.getByRole('button', /Mic/i))
    await clickElement(mounted.getByRole('button', /Monitor/i))

    expect(stub.dispatchedActions).toContainEqual({ type: 'playback/pause' })
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-mic', enabled: false })
    expect(stub.dispatchedActions).toContainEqual({ type: 'output/set-monitor', enabled: false })

    await emitSpeechBurst(stub, 1000, false)
    expect(mounted.getByRole('status', /audience can't hear you|mic off/i)).toBeDefined()
  })
})

describe('F15: One-Time OS-Aware Setup Flow', () => {
  it('opens setup tray only on first Studio open (never in Edit mode or when hideStudio is true) with 3 segmented steps', async () => {
    setReducedMotion(true)
    const stub = await setupStub({ ui: { mode: 'edit', hudExpanded: false } }, false)
    const mod = await importAppModule<{
      useEditorStore: { getState: () => { reset: () => void }; setState: (p: Record<string, unknown>) => void }
    }>('src/store/editorStore.ts', 'M1')
    resetEditorStoreFn = () => mod.useEditorStore.getState().reset()

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    await loadSetupTrayComponent()

    const mounted = await mountComponent(<EditorPage />)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    await clickElement(mounted.getByRole('button', /^Studio$/i))
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    const text = dialog?.textContent ?? ''
    expect(text).toMatch(/Install virtual camera driver/i)
    expect(text).toMatch(/Allow camera and microphone/i)
    expect(text).toMatch(/Test in your meeting app/i)
    expect(stub.getStudioState().ui.mode).toBe('studio')

    // Second-open suppression once skipped/seen
    await mounted.unmount()
    stub.setStudioState(
      makeStudioState(
        {
          ui: { mode: 'studio', hudExpanded: false },
          setup: { steps: { driver: false, permissions: false, tested: false }, skipped: true, os: 'linux' },
        },
        false,
      ),
    )
    const secondMount = await mountComponent(<EditorPage />)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await secondMount.unmount()

    // Never auto-opens when hideStudio is true
    stub.settings.set(HIDE_STUDIO_SETTINGS_KEY, true)
    stub.setStudioState(
      makeStudioState(
        {
          ui: { mode: 'edit', hudExpanded: false },
          setup: { steps: { driver: false, permissions: false, tested: false }, skipped: false, os: 'linux' },
        },
        false,
      ),
    )
    const hideStudioMount = await mountComponent(<EditorPage />)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await hideStudioMount.unmount()
  })

  it('adapts Step 1 instructions per OS (linux, win32, darwin) and auto-detects installed drivers', async () => {
    setReducedMotion(true)
    const osExpectations: Array<{ os: StudioOS; pattern: RegExp }> = [
      { os: 'linux', pattern: /v4l2loopback|Linux/i },
      { os: 'win32', pattern: /Windows|DirectShow/i },
      { os: 'darwin', pattern: /macOS|System Settings|Camera Extension/i },
    ]

    for (const { os, pattern } of osExpectations) {
      const stub = await setupStub(
        {
          setup: { steps: { driver: false, permissions: false, tested: false }, skipped: false, os },
        },
        false,
      )
      const verifySpy = vi.fn(async (step: 'driver' | 'permissions' | 'tested') => ({
        ...stub.getStudioState().setup,
        steps: { ...stub.getStudioState().setup.steps, [step]: true },
      }))
      ;(stub.api.studioV2 as StudioV2Bridge).checkDrivers = async (): Promise<DriverAuditStatus> => ({
        os,
        cameraDriverInstalled: true,
        micDriverInstalled: os === 'linux',
      })
      ;(stub.api.studioV2 as StudioV2Bridge).verifySetupStep = verifySpy

      const StudioSetupTray = await loadSetupTrayComponent()
      const mounted = await mountComponent(<StudioSetupTray isOpen={true} onClose={() => {}} />)
      expect(mounted.container.textContent).toMatch(pattern)
      expect(verifySpy).toHaveBeenCalledWith('driver')

      await mounted.unmount()
      resetElectronAPIStub()
      await cleanupDomHarness()
      restorePolyfills?.()
      restorePolyfills = null
    }
  })

  it('completes Steps 2 and 3, displays Ready pill, and triggers ConfettiOverlay respecting reduced motion', async () => {
    setReducedMotion(true)
    const stub = await setupStub(
      {
        setup: { steps: { driver: true, permissions: false, tested: false }, skipped: false, os: 'linux' },
      },
      false,
    )
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        enumerateDevices: async () => [{ deviceId: 'cam-1', kind: 'videoinput', label: 'Cam', groupId: 'g1' }],
        getUserMedia: async () => ({ getTracks: () => [{ stop: () => {} }] }),
      },
    })

    const StudioSetupTray = await loadSetupTrayComponent()
    const mounted = await mountComponent(<StudioSetupTray isOpen={true} onClose={() => {}} />)

    const permBtn = mounted.getByRole('button', /Allow|Grant|Continue|Check permissions/i)
    await clickElement(permBtn)

    const finishBtn = mounted.getByRole('button', /Finish|Done|Complete|Tested/i)
    await clickElement(finishBtn)

    expect(stub.getStudioState().setup.steps.tested).toBe(true)
    expect(mounted.getByText(/Ready/i)).toBeDefined()
    // Under prefers-reduced-motion: reduce, ConfettiOverlay skips canvas particle burst
    expect(document.body.querySelector('canvas')).toBeNull()
  })

  it('supports Back and Skip for now, showing Finish setup, n/3 amber pill and locking live toggles', async () => {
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

    const backBtn = mounted.getByRole('button', /Back/i)
    await clickElement(backBtn)

    const skipBtn = mounted.getByRole('button', /Skip for now/i)
    await clickElement(skipBtn)

    expect(stub.dispatchedActions).toContainEqual({ type: 'setup/skip', skipped: true })
    expect(onClose).toHaveBeenCalled()

    await mounted.unmount()
    stub.setStudioState(
      makeStudioState(
        {
          setup: { steps: { driver: true, permissions: false, tested: false }, skipped: true, os: 'linux' },
        },
        false,
      ),
    )

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    const mod = await importAppModule<{
      useEditorStore: { getState: () => { reset: () => void } }
    }>('src/store/editorStore.ts', 'M1')
    resetEditorStoreFn = () => mod.useEditorStore.getState().reset()

    const editorMounted = await mountComponent(<EditorPage />)
    expect(editorMounted.getByText(/Finish setup,\s*1\/3/i)).toBeDefined()
    expect(editorMounted.getByText(/Finish setup to go live/i)).toBeDefined()
  })

  it('reopens setup tray from header Finish setup pill, locked output toggles, and SettingsModal', async () => {
    setReducedMotion(true)
    const stub = await setupStub(
      {
        setup: { steps: { driver: true, permissions: false, tested: false }, skipped: true, os: 'linux' },
      },
      false,
    )
    const mod = await importAppModule<{
      useEditorStore: { getState: () => { reset: () => void } }
    }>('src/store/editorStore.ts', 'M1')
    resetEditorStoreFn = () => mod.useEditorStore.getState().reset()

    const { EditorPage } = await importAppModule<{ EditorPage: ComponentType }>(APP_MODULES.M3.editorPage, 'M3')
    await loadSetupTrayComponent()

    // 1. Reopen from header Finish setup pill
    const editorMounted = await mountComponent(<EditorPage />)
    const finishPill = editorMounted.getByRole('button', /Finish setup,\s*1\/3/i)
    await clickElement(finishPill)
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    await editorMounted.unmount()

    // 2. Reopen from locked output toggles CTA in StudioWorkspace
    const onOpenSetupSpy = vi.fn()
    const StudioWorkspace = await loadStudioWorkspaceComponent()
    const wsMounted = await mountComponent(<StudioWorkspace onOpenSetupTray={onOpenSetupSpy} />)
    const lockedTrigger =
      wsMounted.queryByRole('button', /Finish setup to go live|Finish setup/i) ??
      wsMounted.getByText(/Finish setup to go live/i).closest('button')
    expect(lockedTrigger).not.toBeNull()
    await clickElement(lockedTrigger!)
    expect(onOpenSetupSpy.mock.calls.length > 0 || document.body.querySelector('[role="dialog"]') !== null).toBe(true)
    await wsMounted.unmount()

    // 3. Reopen from SettingsModal
    const settingsSetupSpy = vi.fn()
    const { SettingsModal } = await importAppModule<{
      SettingsModal: ComponentType<{ isOpen: boolean; onClose: () => void; onOpenSetup?: () => void }>
    }>(APP_MODULES.M3.settingsModal, 'M3')
    const settingsMounted = await mountComponent(
      <SettingsModal isOpen={true} onClose={() => {}} onOpenSetup={settingsSetupSpy} />,
    )
    const setupBtn = settingsMounted.getByRole('button', /setup|configure virtual studio/i)
    await clickElement(setupBtn)
    const settingsTriggered =
      settingsSetupSpy.mock.calls.length > 0 ||
      stub.dispatchedActions.some((a) => a.type === 'setup/reset' || a.type === 'ui/set-mode') ||
      document.body.querySelector('[role="dialog"]') !== null
    expect(settingsTriggered).toBe(true)
  })
})
