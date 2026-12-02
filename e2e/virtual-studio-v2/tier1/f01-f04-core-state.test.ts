import fsp from 'node:fs/promises'
import path from 'node:path'
import { createElement, type ComponentType, type ReactNode, type RefObject } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertMinFontSizeInSource,
  assertNoColorLiteralsInSource,
  assertValidClockSnapshot,
  assertValidDiff,
  assertValidRecording,
  assertValidStudioState,
  STUDIO_DEFAULT_FPS,
  STUDIO_DEFAULT_HEIGHT,
  STUDIO_DEFAULT_WIDTH,
  STUDIO_MAX_AV_SYNC_MS,
  STUDIO_MIN_AV_SYNC_MS,
  type FeatureFlags,
  type PlaylistItem,
  type Recording,
  type StudioClockSnapshot,
  type StudioState,
  type StudioStateDiff,
} from '../contracts/studio-v2-contract'
import { APP_MODULES, importAppModule, REPO_ROOT } from '../harness/app-adapter'
import {
  cleanupDomHarness,
  clickElement,
  installDomPolyfills,
  keyDown,
  mountComponent,
  pointerEnter,
  pointerLeave,
  resetElectronAPIStub,
  setReducedMotion,
  setTheme,
} from '../harness/dom-harness'
import { createIsolatedEnv, type IsolatedTestEnv } from '../harness/env-isolation'
import { createDthatArchive, createJpegSample, createVideoWithAudio } from '../harness/media-fixtures'

const activeEnvs: IsolatedTestEnv[] = []
const activeCleanups: Array<() => Promise<void> | void> = []
let restorePolyfills: (() => void) | null = null

async function trackEnv(prefix: string): Promise<IsolatedTestEnv> {
  const env = await createIsolatedEnv(prefix)
  activeEnvs.push(env)
  return env
}

function makeRecording(overrides: Partial<Recording> = {}): Recording {
  const id = overrides.id ?? 'rec-1'
  return {
    id,
    name: overrides.name ?? 'Demo Clip',
    filePath: overrides.filePath ?? `/tmp/${id}.mp4`,
    durationMs: overrides.durationMs ?? 30000,
    hasAudio: overrides.hasAudio ?? true,
    thumbnailPath: overrides.thumbnailPath ?? `/tmp/${id}.jpg`,
    createdAt: overrides.createdAt ?? 1700000000000,
    ...overrides,
  }
}

interface StudioStoreLike {
  getState: () => StudioState
  dispatch: (action: unknown) => Promise<StudioState> | StudioState
  ensureLoaded?: () => Promise<StudioState>
  loadFromDisk?: () => Promise<StudioState>
  saveToDisk?: () => Promise<void>
  flushPersistence?: () => Promise<void>
  subscribeDiff?: (cb: (diff: StudioStateDiff) => void) => () => void
  onStateDiff?: (cb: (diff: StudioStateDiff) => void) => () => void
  subscribe?: (cb: (diff: StudioStateDiff) => void) => () => void
  subscribeClock?: (cb: (clock: StudioClockSnapshot) => void) => () => void
  onClockSync?: (cb: (clock: StudioClockSnapshot) => void) => () => void
  dispose?: () => Promise<void> | void
  destroy?: () => Promise<void> | void
  close?: () => Promise<void> | void
}

async function instantiateStudioStore(
  mod: Record<string, unknown>,
  env: IsolatedTestEnv,
  extraOpts: Record<string, unknown> = {},
): Promise<StudioStoreLike> {
  const options = {
    userDataDir: env.userDataDir,
    sessionFilePath: path.join(env.userDataDir, 'virtual-studio-session.json'),
    ...extraOpts,
  }
  const factory = mod.createStudioStore as
    ((opts?: Record<string, unknown>) => StudioStoreLike | Promise<StudioStoreLike>) | undefined
  if (typeof factory === 'function') {
    return await factory(options)
  }
  const Ctor = mod.StudioStore as (new (opts?: Record<string, unknown>) => StudioStoreLike) | undefined
  if (typeof Ctor === 'function') {
    return new Ctor(options)
  }
  const singleton = mod.studioStore as StudioStoreLike | undefined
  if (singleton && typeof singleton.getState === 'function' && typeof singleton.dispatch === 'function') {
    return singleton
  }
  throw new Error('studio-store.ts must export createStudioStore, StudioStore, or studioStore')
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()
    await fn?.()
  }
  resetElectronAPIStub()
  await cleanupDomHarness()
  restorePolyfills?.()
  restorePolyfills = null
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()
    await env?.cleanup()
  }
})

describe('F1: Feature Flag virtualStudioV2', () => {
  it('exposes frozen DEFAULT_FEATURE_FLAGS with virtualStudioV2 enabled by default after M5 acceptance', async () => {
    const flagsMod = await importAppModule<{
      DEFAULT_FEATURE_FLAGS: FeatureFlags
      FEATURE_FLAG_KEYS: readonly string[]
      FEATURE_FLAGS_SETTINGS_KEY: string
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(Object.isFrozen(flagsMod.DEFAULT_FEATURE_FLAGS)).toBe(true)
    expect(flagsMod.DEFAULT_FEATURE_FLAGS).toEqual({ virtualStudioV2: true })
    expect(flagsMod.FEATURE_FLAG_KEYS).toContain('virtualStudioV2')
    expect(flagsMod.FEATURE_FLAGS_SETTINGS_KEY).toBe('featureFlags')
  })

  it('validates known vs unknown feature flag keys with isFeatureFlagKey', async () => {
    const { isFeatureFlagKey } = await importAppModule<{
      isFeatureFlagKey: (v: unknown) => boolean
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(isFeatureFlagKey('virtualStudioV2')).toBe(true)
    expect(isFeatureFlagKey('unknownFlag')).toBe(false)
    expect(isFeatureFlagKey('__proto__')).toBe(false)
    expect(isFeatureFlagKey('constructor')).toBe(false)
    expect(isFeatureFlagKey('')).toBe(false)
    expect(isFeatureFlagKey(null)).toBe(false)
    expect(isFeatureFlagKey(42)).toBe(false)
  })

  it('parses valid feature flag payloads and rejects malformed or prototype-inherited payloads', async () => {
    const { parseFeatureFlags } = await importAppModule<{
      parseFeatureFlags: (raw: unknown) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(parseFeatureFlags({ virtualStudioV2: true })).toEqual({ virtualStudioV2: true })
    expect(parseFeatureFlags({ virtualStudioV2: false })).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags(null)).toEqual({ virtualStudioV2: true })
    expect(parseFeatureFlags([])).toEqual({ virtualStudioV2: true })
    expect(parseFeatureFlags({ virtualStudioV2: 'true' })).toEqual({ virtualStudioV2: true })

    const protoInherited = Object.create({ virtualStudioV2: false }) as Record<string, unknown>
    expect(parseFeatureFlags(protoInherited)).toEqual({ virtualStudioV2: true })
  })

  it('merges and toggles virtualStudioV2 immutably via mergeFeatureFlags and setFeatureFlagValue', async () => {
    const { mergeFeatureFlags, setFeatureFlagValue } = await importAppModule<{
      mergeFeatureFlags: (base?: Partial<FeatureFlags> | null, overrides?: Partial<FeatureFlags> | null) => FeatureFlags
      setFeatureFlagValue: (flags: FeatureFlags, key: keyof FeatureFlags, value: boolean) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    const base: FeatureFlags = { virtualStudioV2: false }
    const merged = mergeFeatureFlags(base, { virtualStudioV2: true })
    expect(merged).toEqual({ virtualStudioV2: true })
    expect(base.virtualStudioV2).toBe(false)

    const toggledOff = setFeatureFlagValue(merged, 'virtualStudioV2', false)
    expect(toggledOff).toEqual({ virtualStudioV2: false })
    expect(merged.virtualStudioV2).toBe(true)
  })

  it('resolves isFeatureEnabled and persists featureFlags across isolated electron-store instances', async () => {
    const env = await trackEnv('vs2-f1-store-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const {
      FEATURE_FLAGS_SETTINGS_KEY,
      isFeatureEnabled,
      parseFeatureFlags,
      setFeatureFlagValue,
      DEFAULT_FEATURE_FLAGS,
    } = await importAppModule<{
      FEATURE_FLAGS_SETTINGS_KEY: string
      DEFAULT_FEATURE_FLAGS: FeatureFlags
      isFeatureEnabled: (flags: Partial<FeatureFlags> | null | undefined, key: keyof FeatureFlags) => boolean
      parseFeatureFlags: (raw: unknown) => FeatureFlags
      setFeatureFlagValue: (flags: FeatureFlags, key: keyof FeatureFlags, value: boolean) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(isFeatureEnabled(undefined, 'virtualStudioV2')).toBe(true)
    expect(isFeatureEnabled({ virtualStudioV2: true }, 'virtualStudioV2')).toBe(true)
    expect(isFeatureEnabled({ virtualStudioV2: false }, 'virtualStudioV2')).toBe(false)

    const StoreMod = await import('electron-store')
    const StoreCtor = StoreMod.default
    const store1 = new StoreCtor({ name: 'config-e2e' })
    const updated = setFeatureFlagValue(DEFAULT_FEATURE_FLAGS, 'virtualStudioV2', true)
    store1.set(FEATURE_FLAGS_SETTINGS_KEY, updated)

    const store2 = new StoreCtor({ name: 'config-e2e' })
    const reloaded = parseFeatureFlags(store2.get(FEATURE_FLAGS_SETTINGS_KEY))
    expect(isFeatureEnabled(reloaded, 'virtualStudioV2')).toBe(true)
  })
})

describe('F2: Design Tokens & Motion Foundations', () => {
  it('defines matching light/dark --sa-* tokens, success/warning tokens, motion curves, and reduced-motion CSS', async () => {
    const tokensCss = await fsp.readFile(path.join(REPO_ROOT, APP_MODULES.M1.tokensCss), 'utf8')
    const indexCss = await fsp.readFile(path.join(REPO_ROOT, APP_MODULES.M1.indexCss), 'utf8')

    expect(tokensCss).toContain("[data-theme='light']")
    expect(tokensCss).toContain("[data-theme='dark']")
    expect(tokensCss).toContain('--sa-success:')
    expect(tokensCss).toContain('--sa-on-success:')
    expect(tokensCss).toContain('--sa-warning:')
    expect(tokensCss).toContain('--sa-on-warning:')
    expect(tokensCss).toContain('--ease-golden: cubic-bezier(0.16, 1, 0.3, 1)')
    expect(tokensCss).toContain('--ease-exit:')
    expect(tokensCss).toContain('--ease-tap:')
    expect(tokensCss).toContain(':focus-visible')

    const lightBlock = tokensCss.match(/\[data-theme='light'\]\s*\{([\s\S]*?)\}/)?.[1] ?? ''
    const darkBlock = tokensCss.match(/\[data-theme='dark'\]\s*\{([\s\S]*?)\}/)?.[1] ?? ''
    const extractVars = (block: string) => [...block.matchAll(/(--sa-[a-z0-9-]+)\s*:/g)].map((m) => m[1]).sort()
    expect(extractVars(lightBlock)).toEqual(extractVars(darkBlock))

    expect(indexCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(indexCss).toContain('.roll')
    expect(indexCss).toContain('.animate-countdown')

    for (const rel of [
      APP_MODULES.M1.rollingNumber,
      APP_MODULES.M1.disclosure,
      APP_MODULES.M1.popover,
      APP_MODULES.M1.progressFill,
      APP_MODULES.M1.statusPill,
      APP_MODULES.M1.confettiOverlay,
    ]) {
      const src = await fsp.readFile(path.join(REPO_ROOT, rel), 'utf8')
      assertNoColorLiteralsInSource(src, rel)
      assertMinFontSizeInSource(src, rel)
    }
  })

  it('RollingNumber updates only changed digit slots on tick and switches to tabular-nums under reduced motion', async () => {
    restorePolyfills = installDomPolyfills()
    const { RollingNumber } = await importAppModule<{
      RollingNumber: ComponentType<{ value: string | number; accessibleText?: string | false }>
    }>(APP_MODULES.M1.rollingNumber, 'M1')

    const mounted = await mountComponent(createElement(RollingNumber, { value: '0:12' }))
    const rollEl = mounted.container.querySelector('.roll')
    expect(rollEl).not.toBeNull()
    const digitNodesBefore = [...(rollEl?.querySelectorAll('.roll-digit') ?? [])]
    expect(digitNodesBefore).toHaveLength(3) // 0, 1, 2
    const firstDigitNode = digitNodesBefore[0]

    await mounted.rerender(createElement(RollingNumber, { value: '0:13' }))
    const digitNodesAfter = [...(rollEl?.querySelectorAll('.roll-digit') ?? [])]
    expect(digitNodesAfter[0]).toBe(firstDigitNode)
    expect(mounted.container.textContent).toContain('0:13')

    setReducedMotion(true)
    expect(mounted.container.querySelector('.roll')).toBeNull()
    expect(mounted.container.querySelector('.tabular-nums')?.textContent).toBe('0:13')
  })

  it('Disclosure toggles aria-expanded, data-state, inert, and aria-hidden cleanly', async () => {
    restorePolyfills = installDomPolyfills()
    const { Disclosure, DisclosureTrigger, DisclosureContent } = await importAppModule<{
      Disclosure: ComponentType<{ defaultOpen?: boolean; children: ReactNode }>
      DisclosureTrigger: ComponentType<{ children: ReactNode }>
      DisclosureContent: ComponentType<{ children: ReactNode }>
    }>(APP_MODULES.M1.disclosure, 'M1')

    const mounted = await mountComponent(
      createElement(
        Disclosure,
        { defaultOpen: false, children: null },
        createElement(DisclosureTrigger, null, 'Advanced'),
        createElement(DisclosureContent, null, createElement('button', { type: 'button' }, 'Sync control')),
      ),
    )

    const trigger = mounted.getByRole('button', 'Advanced')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('data-state')).toBe('closed')
    const contentWrapper = mounted.getByText('Sync control').parentElement
    expect(contentWrapper).not.toBeNull()
    expect(contentWrapper?.getAttribute('aria-hidden')).toBe('true')
    expect(contentWrapper?.hasAttribute('inert')).toBe(true)

    await clickElement(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(trigger.getAttribute('data-state')).toBe('open')
    expect(contentWrapper?.getAttribute('aria-hidden')).toBe('false')
    expect(contentWrapper?.hasAttribute('inert')).toBe(false)
  })

  it('Popover renders role="dialog" with warning variant, closes on Escape, and returns focus to trigger', async () => {
    restorePolyfills = installDomPolyfills()
    const { Popover, PopoverTrigger, PopoverContent, PopoverClose } = await importAppModule<{
      Popover: ComponentType<{ children: ReactNode }>
      PopoverTrigger: ComponentType<{ children: ReactNode }>
      PopoverContent: ComponentType<{ variant?: 'default' | 'warning'; children: ReactNode }>
      PopoverClose: ComponentType<{ children: ReactNode }>
    }>(APP_MODULES.M1.popover, 'M1')

    const mounted = await mountComponent(
      createElement(
        Popover,
        { children: null },
        createElement(PopoverTrigger, null, 'Idle Moon'),
        createElement(
          PopoverContent,
          { variant: 'warning', children: null },
          createElement('p', null, 'Clip has sound'),
          createElement(PopoverClose, null, 'Mute this loop'),
        ),
      ),
    )

    const trigger = mounted.getByRole('button', 'Idle Moon')
    await clickElement(trigger)

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('data-variant')).toBe('warning')
    expect(dialog?.className).toContain('border-warning')

    await keyDown(document, 'Escape')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('ProgressFill uses scaleX, StatusPill auto-dismisses & pauses on hover, ConfettiOverlay & useFlipReorder respect reduced motion', async () => {
    vi.useFakeTimers()
    restorePolyfills = installDomPolyfills()
    setTheme('dark')
    setReducedMotion(true)

    const [{ ProgressFill }, { StatusPill }, { ConfettiOverlay }, { useFlipReorder }, { prefersReducedMotion }] =
      await Promise.all([
        importAppModule<{ ProgressFill: ComponentType<{ progress?: number; 'aria-label'?: string }> }>(
          APP_MODULES.M1.progressFill,
          'M1',
        ),
        importAppModule<{
          StatusPill: ComponentType<{
            open: boolean
            message: string
            actionLabel?: string
            onAction?: () => void
            onDismiss: () => void
            durationMs?: number
          }>
        }>(APP_MODULES.M1.statusPill, 'M1'),
        importAppModule<{
          ConfettiOverlay: ComponentType<{ trigger: number | boolean; onComplete?: () => void }>
        }>(APP_MODULES.M1.confettiOverlay, 'M1'),
        importAppModule<{
          useFlipReorder: (opts: { orderKey: string }) => {
            registerItem: (id: string) => (el: HTMLElement | null) => void
            capture: () => void
            announcement: string
            announceMove: (label: string, toIndex: number, total: number) => void
            liveRegionProps: Record<string, unknown>
          }
        }>(APP_MODULES.M1.flipReorder, 'M1'),
        importAppModule<{ prefersReducedMotion: () => boolean }>(APP_MODULES.M1.morphSurface, 'M1'),
      ])

    expect(prefersReducedMotion()).toBe(true)

    const onDismiss = vi.fn()
    const onComplete = vi.fn()

    const FlipProbe: ComponentType<{ order: string[] }> = ({ order }) => {
      const flip = useFlipReorder({ orderKey: order.join(',') })
      return createElement(
        'div',
        null,
        createElement(ProgressFill, { progress: 0.4, 'aria-label': 'Playback progress' }),
        createElement(StatusPill, {
          open: true,
          message: "Your audience can't hear you while a recording plays",
          actionLabel: 'Pause recording',
          onAction: () => {},
          onDismiss,
          durationMs: 10000,
        }),
        createElement(ConfettiOverlay, { trigger: 1, onComplete }),
        createElement('div', flip.liveRegionProps, flip.announcement),
        createElement(
          'button',
          {
            type: 'button',
            onClick: () => flip.announceMove('Intro Clip', 0, 2),
          },
          'Announce Move',
        ),
        ...order.map((id) =>
          createElement('div', { key: id, ref: flip.registerItem(id) as unknown as RefObject<HTMLDivElement> }, id),
        ),
      )
    }

    const mounted = await mountComponent(createElement(FlipProbe, { order: ['a', 'b'] }))
    const bar = mounted.container.querySelector('[aria-label="Playback progress"] > div') as HTMLElement | null
    expect(bar?.style.transform).toBe('scaleX(0.4)')
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(mounted.container.querySelector('canvas')).toBeNull()

    await clickElement(mounted.getByRole('button', 'Announce Move'))
    const statuses = mounted.getAllByRole('status')
    expect(statuses.some((el) => el.textContent?.includes('Moved Intro Clip to position 1 of 2'))).toBe(true)

    const pill = mounted.getByRole('status', /audience can't hear you/i)
    await pointerEnter(pill)
    vi.advanceTimersByTime(12000)
    expect(onDismiss).not.toHaveBeenCalled()

    await pointerLeave(pill)
    vi.advanceTimersByTime(10000)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})

describe('F3: Exact StudioState Schema & Types', () => {
  it('createDefaultStudioState produces valid non-live 1080p30 raw state across linux, win32, and darwin', async () => {
    const { createDefaultStudioState } = await importAppModule<{
      createDefaultStudioState: (os?: string) => StudioState
    }>(APP_MODULES.M1.studioUtils, 'M1')

    for (const os of ['linux', 'win32', 'darwin'] as const) {
      const state = createDefaultStudioState(os)
      expect(() => assertValidStudioState(state)).not.toThrow()
      expect(state.setup.os).toBe(os)
      expect(state.setup.steps).toEqual({ driver: false, permissions: false, tested: false })
      expect(state.idleSource).toEqual({ type: 'webcam' })
      expect(state.output.cameraOn).toBe(false)
      expect(state.output.micOn).toBe(false)
      expect(state.output.content).toBe('raw')
      expect(state.output.resolution).toEqual({
        width: STUDIO_DEFAULT_WIDTH,
        height: STUDIO_DEFAULT_HEIGHT,
        fps: STUDIO_DEFAULT_FPS,
      })
      expect(state.ui).toEqual({ mode: 'edit', hudExpanded: false })
    }
  })

  it('derivePlaylistItemStatus computes played, on-air, paused, missing, up-next countdown/loop, and after labels', async () => {
    const { derivePlaylistItemStatus } = await importAppModule<{
      derivePlaylistItemStatus: (params: {
        item: PlaylistItem
        index: number
        playlist: readonly PlaylistItem[]
        recordingsById: ReadonlyMap<string, Recording>
        playback: StudioState['playback']
        positionMs?: number
      }) => { kind: string; label: string; startsInMs?: number; afterName?: string }
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const r1 = makeRecording({ id: 'r1', name: 'Intro', durationMs: 20000 })
    const r2 = makeRecording({ id: 'r2', name: 'Walkthrough', durationMs: 40000 })
    const r3 = makeRecording({ id: 'r3', name: 'Pricing', durationMs: 15000 })
    const r4 = makeRecording({ id: 'r4', name: 'Outro', durationMs: 10000 })
    const r5 = makeRecording({ id: 'r5', name: 'Deleted', missing: true })

    const map = new Map([r1, r2, r3, r4, r5].map((r) => [r.id, r]))
    const playlist: PlaylistItem[] = [
      { recordingId: 'r1', loop: false },
      { recordingId: 'r2', loop: false },
      { recordingId: 'r3', loop: false },
      { recordingId: 'r4', loop: false },
      { recordingId: 'r5', loop: false },
    ]
    const playback: StudioState['playback'] = {
      currentId: 'r2',
      positionMs: 10000,
      status: 'playing',
      playedIds: ['r1'],
    }

    expect(derivePlaylistItemStatus({ item: playlist[0], index: 0, playlist, recordingsById: map, playback })).toEqual({
      kind: 'played',
      label: 'Played',
    })
    expect(derivePlaylistItemStatus({ item: playlist[1], index: 1, playlist, recordingsById: map, playback })).toEqual({
      kind: 'on-air',
      label: 'On air',
    })
    expect(derivePlaylistItemStatus({ item: playlist[2], index: 2, playlist, recordingsById: map, playback })).toEqual({
      kind: 'up-next',
      label: 'Up next · in 0:30',
      startsInMs: 30000,
    })
    expect(derivePlaylistItemStatus({ item: playlist[3], index: 3, playlist, recordingsById: map, playback })).toEqual({
      kind: 'queued',
      label: 'After Pricing',
      afterName: 'Pricing',
    })
    expect(derivePlaylistItemStatus({ item: playlist[4], index: 4, playlist, recordingsById: map, playback })).toEqual({
      kind: 'missing',
      label: 'File missing',
    })

    const loopedPlaylist = playlist.map((item, i) => (i === 1 ? { ...item, loop: true } : item))
    expect(
      derivePlaylistItemStatus({
        item: loopedPlaylist[2],
        index: 2,
        playlist: loopedPlaylist,
        recordingsById: map,
        playback,
      }),
    ).toEqual({
      kind: 'up-next',
      label: 'Up next · Plays when you skip',
    })

    expect(
      derivePlaylistItemStatus({
        item: playlist[1],
        index: 1,
        playlist,
        recordingsById: map,
        playback: { ...playback, status: 'paused' },
      }),
    ).toEqual({ kind: 'paused', label: 'Paused' })
  })

  it('interpolateClockMs and formatStudioTime handle playing/paused/idle clocks and duration clamping', async () => {
    const { interpolateClockMs, formatStudioTime } = await importAppModule<{
      interpolateClockMs: (clock: StudioClockSnapshot, nowMonotonicMs: number, durationMs?: number) => number
      formatStudioTime: (ms: number) => string
    }>(APP_MODULES.M1.studioUtils, 'M1')

    expect(formatStudioTime(0)).toBe('0:00')
    expect(formatStudioTime(12500)).toBe('0:12')
    expect(formatStudioTime(3661000)).toBe('1:01:01')

    const playingClock: StudioClockSnapshot = {
      currentId: 'r1',
      status: 'playing',
      positionMs: 5000,
      capturedAtMonotonicMs: 1000,
      playbackRate: 1,
    }
    expect(interpolateClockMs(playingClock, 2500, 30000)).toBe(6500)
    expect(interpolateClockMs(playingClock, 50000, 30000)).toBe(30000)

    const pausedClock: StudioClockSnapshot = { ...playingClock, status: 'paused' }
    expect(interpolateClockMs(pausedClock, 9999, 30000)).toBe(5000)
  })

  it('clampAvSyncMs, clampVolume, and normalizeStudioOS enforce boundary invariants', async () => {
    const { clampAvSyncMs, clampVolume, normalizeStudioOS } = await importAppModule<{
      clampAvSyncMs: (ms: number) => number
      clampVolume: (vol: number, fallback?: number) => number
      normalizeStudioOS: (os?: string) => string
    }>(APP_MODULES.M1.studioUtils, 'M1')

    expect(clampAvSyncMs(-9999)).toBe(STUDIO_MIN_AV_SYNC_MS)
    expect(clampAvSyncMs(9999)).toBe(STUDIO_MAX_AV_SYNC_MS)
    expect(clampAvSyncMs(Number.NaN)).toBe(0)
    expect(clampAvSyncMs(125.6)).toBe(126)

    expect(clampVolume(-0.5)).toBe(0)
    expect(clampVolume(1.7)).toBe(1)
    expect(clampVolume(Number.NaN, 0.75)).toBe(0.75)

    expect(normalizeStudioOS('win32')).toBe('win32')
    expect(normalizeStudioOS('darwin')).toBe('darwin')
    expect(normalizeStudioOS('freebsd')).toBe('linux')
  })

  it('setup gating and isMicEffectivelyLive allow virtual mic ONLY when live webcam is active and not playing', async () => {
    const {
      createDefaultStudioState,
      getSetupCompletedCount,
      isStudioSetupComplete,
      canGoLive,
      isStudioLive,
      isMicEffectivelyLive,
    } = await importAppModule<{
      createDefaultStudioState: (os?: string) => StudioState
      getSetupCompletedCount: (setup: StudioState['setup']) => number
      isStudioSetupComplete: (setup: StudioState['setup']) => boolean
      canGoLive: (state: StudioState) => boolean
      isStudioLive: (state: StudioState) => boolean
      isMicEffectivelyLive: (state: StudioState) => boolean
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const state = createDefaultStudioState('linux')
    expect(getSetupCompletedCount(state.setup)).toBe(0)
    expect(isStudioSetupComplete(state.setup)).toBe(false)
    expect(canGoLive(state)).toBe(false)

    state.setup.steps = { driver: true, permissions: true, tested: true }
    expect(getSetupCompletedCount(state.setup)).toBe(3)
    expect(isStudioSetupComplete(state.setup)).toBe(true)
    expect(canGoLive(state)).toBe(true)

    state.output.cameraOn = true
    state.output.micOn = true
    expect(isStudioLive(state)).toBe(true)
    expect(isMicEffectivelyLive(state)).toBe(true)

    // Recording playing -> mic is NOT live
    state.playback = { currentId: 'r1', positionMs: 500, status: 'playing', playedIds: [] }
    expect(isMicEffectivelyLive(state)).toBe(false)

    // Paused with recording idle source -> mic is still NOT live
    state.playback.status = 'paused'
    state.idleSource = { type: 'recording', recordingId: 'r1', muted: true }
    expect(isMicEffectivelyLive(state)).toBe(false)

    // Paused with webcam idle source -> mic is live again
    state.idleSource = { type: 'webcam' }
    expect(isMicEffectivelyLive(state)).toBe(true)
  })
})

describe('F4: Main-Process StudioStore & Persistence', () => {
  it('initializes authoritative non-live StudioState in isolated userData passing contract validation', async () => {
    const env = await trackEnv('vs2-f4-init-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    const store = await instantiateStudioStore(storeMod, env)
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
    })

    const state = store.getState()
    assertValidStudioState(state)
    expect(state.output.cameraOn).toBe(false)
    expect(state.output.micOn).toBe(false)
    expect(state.playback.status).toBe('idle')
    expect(state.output.resolution).toEqual({ width: 1920, height: 1080, fps: 30 })
  })

  it('dispatches recording, playlist, reorder, loop, and idle actions maintaining valid StudioState', async () => {
    const env = await trackEnv('vs2-f4-actions-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    const store = await instantiateStudioStore(storeMod, env)
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
    })

    const r1 = makeRecording({ id: 'r1', name: 'First Clip' })
    const r2 = makeRecording({ id: 'r2', name: 'Second Clip' })
    assertValidRecording(r1)
    assertValidRecording(r2)

    await store.dispatch({ type: 'recording/add', recording: r1, addToPlaylist: true })
    await store.dispatch({ type: 'recording/add', recording: r2, addToPlaylist: true })
    await store.dispatch({ type: 'recording/rename', id: 'r1', name: 'Intro Renamed' })
    await store.dispatch({ type: 'playlist/reorder', fromIndex: 0, toIndex: 1 })
    await store.dispatch({ type: 'playlist/toggle-loop', recordingId: 'r1', loop: true })
    const finalState = await store.dispatch({ type: 'idle/set-recording', recordingId: 'r2', muted: true })

    assertValidStudioState(finalState)
    expect(finalState.recordings.find((r) => r.id === 'r1')?.name).toBe('Intro Renamed')
    expect(finalState.playlist.map((p) => p.recordingId)).toEqual(['r2', 'r1'])
    expect(finalState.playlist[1].loop).toBe(true)
    expect(finalState.idleSource).toEqual({ type: 'recording', recordingId: 'r2', muted: true })
  })

  it('persists virtual-studio-session.json and restores playlist, idle, setup, and position without auto-going live', async () => {
    const env = await trackEnv('vs2-f4-persist-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    const store1 = await instantiateStudioStore(storeMod, env)

    const rec = makeRecording({ id: 'rec-persist', name: 'Saved Demo', durationMs: 45000 })
    await store1.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store1.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await store1.dispatch({ type: 'idle/set-recording', recordingId: rec.id, muted: false })
    await store1.dispatch({ type: 'output/set-camera', enabled: true })
    await store1.dispatch({ type: 'playback/play-card', recordingId: rec.id })
    await store1.dispatch({ type: 'playback/seek', positionMs: 12345 })
    await (store1.flushPersistence?.() ?? store1.saveToDisk?.())
    await (store1.dispose?.() ?? store1.destroy?.() ?? store1.close?.())

    const sessionPath = path.join(env.userDataDir, 'virtual-studio-session.json')
    const rawSession = await fsp.readFile(sessionPath, 'utf8')
    expect(rawSession.length).toBeGreaterThan(2)

    const store2 = await instantiateStudioStore(storeMod, env)
    activeCleanups.push(async () => {
      await (store2.dispose?.() ?? store2.destroy?.() ?? store2.close?.())
    })
    await (store2.ensureLoaded?.() ?? store2.loadFromDisk?.())
    const restored = store2.getState()
    assertValidStudioState(restored)
    expect(restored.playlist).toHaveLength(1)
    expect(restored.idleSource).toEqual({ type: 'recording', recordingId: rec.id, muted: false })
    expect(restored.setup.steps).toEqual({ driver: true, permissions: true, tested: true })
    expect(restored.playback.positionMs).toBe(12345)
    expect(restored.output.cameraOn).toBe(false)
    expect(restored.output.micOn).toBe(false)
    expect(restored.playback.status).not.toBe('playing')
  })

  it('emits valid StudioStateDiff and StudioClockSnapshot updates while debouncing/throttling rapid actions', async () => {
    const env = await trackEnv('vs2-f4-diffs-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    let monotonicMs = 1000
    const store = await instantiateStudioStore(storeMod, env, {
      diffThrottleMs: 1000,
      nowMonotonicMs: () => monotonicMs,
    })
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
    })

    const diffs: StudioStateDiff[] = []
    const clocks: StudioClockSnapshot[] = []
    const diffSubFn = store.subscribeDiff ?? store.onStateDiff ?? store.subscribe
    const clockSubFn = store.subscribeClock ?? store.onClockSync
    const unsubDiff = diffSubFn ? diffSubFn.call(store, (d: StudioStateDiff) => diffs.push(d)) : undefined
    const unsubClock = clockSubFn ? clockSubFn.call(store, (c: StudioClockSnapshot) => clocks.push(c)) : undefined
    if (unsubDiff) activeCleanups.push(unsubDiff)
    if (unsubClock) activeCleanups.push(unsubClock)

    const rec = makeRecording({ id: 'rec-diff', durationMs: 25000 })
    await store.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    await store.dispatch({ type: 'playback/play-card', recordingId: rec.id })

    // Verify ~1 Hz diff throttling for playback/tick while clock snapshots emit on every tick
    const diffsBeforeTicks = diffs.length
    const clocksBeforeTicks = clocks.length
    monotonicMs = 1200
    await store.dispatch({ type: 'playback/tick', positionMs: 1000 })
    monotonicMs = 1500
    await store.dispatch({ type: 'playback/tick', positionMs: 1500 })
    expect(clocks.length).toBe(clocksBeforeTicks + 2)
    expect(diffs.length).toBe(diffsBeforeTicks)

    monotonicMs = 2050
    await store.dispatch({ type: 'playback/tick', positionMs: 2000 })
    expect(diffs.length).toBe(diffsBeforeTicks + 1)

    await store.dispatch({ type: 'playback/pause' })

    expect(diffs.length).toBeGreaterThan(0)
    expect(clocks.length).toBeGreaterThan(0)
    for (const diff of diffs) {
      assertValidDiff(diff)
    }
    for (const clock of clocks) {
      assertValidClockSnapshot(clock)
    }
    expect(store.getState().playback.status).toBe('paused')

    // Verify rapid-click debouncing (last action wins) via actionDebounceMs
    const debouncedStore = await instantiateStudioStore(storeMod, env, {
      sessionFilePath: path.join(env.userDataDir, 'debounced-session.json'),
      actionDebounceMs: 25,
    })
    activeCleanups.push(async () => {
      await (debouncedStore.dispose?.() ?? debouncedStore.destroy?.() ?? debouncedStore.close?.())
    })
    const debouncedDiffs: StudioStateDiff[] = []
    const debouncedDiffSub = debouncedStore.subscribeDiff ?? debouncedStore.onStateDiff ?? debouncedStore.subscribe
    const unsubDebounced = debouncedDiffSub
      ? debouncedDiffSub.call(debouncedStore, (d: StudioStateDiff) => debouncedDiffs.push(d))
      : undefined
    if (unsubDebounced) activeCleanups.push(unsubDebounced)

    await debouncedStore.dispatch({ type: 'recording/add', recording: rec, addToPlaylist: true })
    const diffsBeforeBurst = debouncedDiffs.length
    await Promise.all([
      debouncedStore.dispatch({ type: 'output/set-clip-volume', volume: 0.2 }),
      debouncedStore.dispatch({ type: 'output/set-clip-volume', volume: 0.5 }),
      debouncedStore.dispatch({ type: 'output/set-clip-volume', volume: 0.8 }),
      debouncedStore.dispatch({ type: 'playback/play-card', recordingId: rec.id }),
      debouncedStore.dispatch({ type: 'playback/play-card', recordingId: rec.id }),
    ])
    expect(debouncedStore.getState().output.clipVolume).toBe(0.8)
    expect(debouncedStore.getState().playback.status).toBe('playing')
    const volumeDiffs = debouncedDiffs.slice(diffsBeforeBurst).filter((d) => d.patch.output !== undefined)
    expect(volumeDiffs).toHaveLength(1)
  })

  it('protects Studio-referenced recordings during cleanupOrphanedRecordings and maintains .dthat compatibility', async () => {
    const env = await trackEnv('vs2-f4-orphan-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    const recordingManagerMod = await importAppModule<{
      cleanupOrphanedRecordings: () => Promise<void>
    }>(APP_MODULES.M2.recordingManager, 'M2')
    const projectCoreMod = await importAppModule<{
      extractProjectArchive: (
        zipPath: string,
        destDir: string,
      ) => Promise<{ manifest: { format: number }; project: Record<string, unknown> }>
      validateProjectFile: (value: unknown) => { videoPath: string; studioState?: StudioState }
    }>(APP_MODULES.M2.projectFileCore, 'M2')

    const store = await instantiateStudioStore(storeMod, env)
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
    })

    const protectedPath = await createVideoWithAudio(env.demothatDir, 'DemoThat-recording-1111111111111-screen', 0.5)
    const orphanPath = await createVideoWithAudio(env.demothatDir, 'DemoThat-recording-2222222222222-screen', 0.5)
    const thumbPath = path.join(env.projectDir, 'thumb.jpg')
    await createJpegSample(thumbPath, 320, 180, 'navy')

    await store.dispatch({
      type: 'recording/add',
      recording: makeRecording({ id: 'protected-rec', filePath: protectedPath, thumbnailPath: thumbPath }),
      addToPlaylist: true,
    })
    await (store.flushPersistence?.() ?? store.saveToDisk?.())
    const singleton = storeMod.studioStore as StudioStoreLike | undefined
    await singleton?.loadFromDisk?.()

    await recordingManagerMod.cleanupOrphanedRecordings()

    await expect(fsp.access(protectedPath)).resolves.toBeUndefined()
    await expect(fsp.access(orphanPath)).rejects.toThrow()

    const dthatPath = path.join(env.projectDir, 'studio-linked.dthat')
    await createDthatArchive(dthatPath, {
      videoPath: protectedPath,
      thumbnailPath: thumbPath,
      extraProjectFields: { studioState: store.getState() },
    })
    const extracted = await projectCoreMod.extractProjectArchive(dthatPath, path.join(env.tmpDir, 'out'))
    expect(extracted.manifest.format).toBe(1)
    const validated = projectCoreMod.validateProjectFile(extracted.project)
    expect(validated.studioState).toBeDefined()
    assertValidStudioState(validated.studioState)
  })
})
