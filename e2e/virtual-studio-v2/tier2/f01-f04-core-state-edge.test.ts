import fsp from 'node:fs/promises'
import path from 'node:path'
import { act, createElement, type ComponentType, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertMinFontSizeInSource,
  assertNoColorLiteralsInSource,
  assertNoFontFamilyInSource,
  assertValidDiff,
  assertValidRecording,
  assertValidStudioState,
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
  getProtectedFilePathsSafe?: () => Promise<Set<string>>
  reverifyMediaPresence?: () => Promise<StudioState>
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

describe('F1: Feature Flag virtualStudioV2 — Boundary, Corner & Negative Cases', () => {
  it('rejects unknown, case-mismatched, and prototype key names in isFeatureFlagKey and setFeatureFlagValue', async () => {
    const { DEFAULT_FEATURE_FLAGS, isFeatureFlagKey, setFeatureFlagValue } = await importAppModule<{
      DEFAULT_FEATURE_FLAGS: FeatureFlags
      isFeatureFlagKey: (v: unknown) => boolean
      setFeatureFlagValue: (flags: FeatureFlags, key: keyof FeatureFlags, value: boolean) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(isFeatureFlagKey('VIRTUALSTUDIOV2')).toBe(false)
    expect(isFeatureFlagKey('virtualStudioV1')).toBe(false)
    expect(isFeatureFlagKey('toString')).toBe(false)
    expect(isFeatureFlagKey('valueOf')).toBe(false)
    expect(isFeatureFlagKey('hasOwnProperty')).toBe(false)
    expect(isFeatureFlagKey(' virtualStudioV2 ')).toBe(false)
    expect(isFeatureFlagKey(undefined)).toBe(false)
    expect(isFeatureFlagKey({})).toBe(false)

    const result = setFeatureFlagValue(DEFAULT_FEATURE_FLAGS, 'bogusFlag' as keyof FeatureFlags, true)
    expect(result).toEqual({ virtualStudioV2: false })
    expect(Object.prototype.hasOwnProperty.call(result, 'bogusFlag')).toBe(false)
  })

  it('falls back to default { virtualStudioV2: false } on malformed JSON or corrupt electron-store config', async () => {
    const env = await trackEnv('vs2-f1-corrupt-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const { FEATURE_FLAGS_SETTINGS_KEY, parseFeatureFlags } = await importAppModule<{
      FEATURE_FLAGS_SETTINGS_KEY: string
      parseFeatureFlags: (raw: unknown) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(parseFeatureFlags(null)).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags([1, 2, 3])).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags('virtualStudioV2')).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags(123)).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags({ virtualStudioV2: 'yes' })).toEqual({ virtualStudioV2: false })
    expect(parseFeatureFlags({ virtualStudioV2: 1 })).toEqual({ virtualStudioV2: false })

    const StoreMod = await import('electron-store')
    const StoreCtor = StoreMod.default
    const store1 = new StoreCtor({ name: 'config-e2e', cwd: env.userDataDir })
    store1.set(FEATURE_FLAGS_SETTINGS_KEY, { virtualStudioV2: true })
    const storeFilePath = store1.path

    // Corrupt with truncated JSON, then non-object array, then non-boolean flag payload
    for (const corruptPayload of ['{truncated', '[1,2,3]', '{"featureFlags":{"virtualStudioV2":"yes"}}']) {
      await fsp.writeFile(storeFilePath, corruptPayload, 'utf8')
      let parsedFromStore: FeatureFlags = { virtualStudioV2: false }
      try {
        const reopened = new StoreCtor({ name: 'config-e2e', cwd: env.userDataDir })
        parsedFromStore = parseFeatureFlags(reopened.get(FEATURE_FLAGS_SETTINGS_KEY))
      } catch {
        parsedFromStore = parseFeatureFlags(undefined)
      }
      expect(parsedFromStore).toEqual({ virtualStudioV2: false })
    }
  })

  it('persists false -> true -> false toggles cleanly across multiple simulated restarts without mutating defaults', async () => {
    const env = await trackEnv('vs2-f1-toggle-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const {
      DEFAULT_FEATURE_FLAGS,
      FEATURE_FLAGS_SETTINGS_KEY,
      isFeatureEnabled,
      parseFeatureFlags,
      setFeatureFlagValue,
    } = await importAppModule<{
      DEFAULT_FEATURE_FLAGS: FeatureFlags
      FEATURE_FLAGS_SETTINGS_KEY: string
      isFeatureEnabled: (flags: Partial<FeatureFlags> | null | undefined, key: keyof FeatureFlags) => boolean
      parseFeatureFlags: (raw: unknown) => FeatureFlags
      setFeatureFlagValue: (flags: FeatureFlags, key: keyof FeatureFlags, value: boolean) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    const StoreMod = await import('electron-store')
    const StoreCtor = StoreMod.default

    const store1 = new StoreCtor({ name: 'config-e2e', cwd: env.userDataDir })
    store1.set(FEATURE_FLAGS_SETTINGS_KEY, setFeatureFlagValue(DEFAULT_FEATURE_FLAGS, 'virtualStudioV2', true))

    const store2 = new StoreCtor({ name: 'config-e2e', cwd: env.userDataDir })
    const flags2 = parseFeatureFlags(store2.get(FEATURE_FLAGS_SETTINGS_KEY))
    expect(isFeatureEnabled(flags2, 'virtualStudioV2')).toBe(true)

    store2.set(FEATURE_FLAGS_SETTINGS_KEY, setFeatureFlagValue(flags2, 'virtualStudioV2', false))

    const store3 = new StoreCtor({ name: 'config-e2e', cwd: env.userDataDir })
    const flags3 = parseFeatureFlags(store3.get(FEATURE_FLAGS_SETTINGS_KEY))
    expect(isFeatureEnabled(flags3, 'virtualStudioV2')).toBe(false)

    expect(Object.isFrozen(DEFAULT_FEATURE_FLAGS)).toBe(true)
    expect(DEFAULT_FEATURE_FLAGS.virtualStudioV2).toBe(false)
  })

  it('enforces override precedence and ignores non-boolean or prototype-polluting keys in mergeFeatureFlags', async () => {
    const { mergeFeatureFlags } = await importAppModule<{
      mergeFeatureFlags: (base?: Partial<FeatureFlags> | null, overrides?: Partial<FeatureFlags> | null) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(mergeFeatureFlags(undefined, null)).toEqual({ virtualStudioV2: false })
    expect(mergeFeatureFlags({ virtualStudioV2: true }, { virtualStudioV2: undefined })).toEqual({
      virtualStudioV2: true,
    })
    expect(mergeFeatureFlags({ virtualStudioV2: true }, { virtualStudioV2: false })).toEqual({
      virtualStudioV2: false,
    })
    expect(
      mergeFeatureFlags({ virtualStudioV2: true }, { virtualStudioV2: 'false' } as unknown as Partial<FeatureFlags>),
    ).toEqual({ virtualStudioV2: true })

    const polluted = JSON.parse('{"__proto__":{"virtualStudioV2":true}}') as Partial<FeatureFlags>
    expect(mergeFeatureFlags(undefined, polluted)).toEqual({ virtualStudioV2: false })
  })

  it('rejects truthy non-boolean coercions and inherited properties in isFeatureEnabled', async () => {
    const { isFeatureEnabled } = await importAppModule<{
      isFeatureEnabled: (flags: Partial<FeatureFlags> | null | undefined, key: keyof FeatureFlags) => boolean
    }>(APP_MODULES.M1.featureFlags, 'M1')

    expect(isFeatureEnabled(null, 'virtualStudioV2')).toBe(false)
    expect(isFeatureEnabled([] as unknown as Partial<FeatureFlags>, 'virtualStudioV2')).toBe(false)
    expect(isFeatureEnabled({ virtualStudioV2: 1 } as unknown as Partial<FeatureFlags>, 'virtualStudioV2')).toBe(false)
    expect(isFeatureEnabled({ virtualStudioV2: 'true' } as unknown as Partial<FeatureFlags>, 'virtualStudioV2')).toBe(
      false,
    )
    const inherited = Object.create({ virtualStudioV2: true }) as Partial<FeatureFlags>
    expect(isFeatureEnabled(inherited, 'virtualStudioV2')).toBe(false)
  })

  it('strips unknown and extraneous keys from parsed payloads in parseFeatureFlags', async () => {
    const { parseFeatureFlags } = await importAppModule<{
      parseFeatureFlags: (raw: unknown) => FeatureFlags
    }>(APP_MODULES.M1.featureFlags, 'M1')

    const parsed = parseFeatureFlags({
      virtualStudioV2: true,
      extraFlag: true,
      debug: 1,
      nested: { a: 1 },
    })
    expect(Object.keys(parsed)).toEqual(['virtualStudioV2'])
    expect(parsed.virtualStudioV2).toBe(true)
  })
})

describe('F2: Design Tokens & Motion Foundations — Boundary, Corner & Negative Cases', () => {
  it('disables and collapses transitions in morphOpen, morphClose, ConfettiOverlay, and index.css under prefers-reduced-motion', async () => {
    restorePolyfills = installDomPolyfills()
    setReducedMotion(true)

    const [{ morphOpen, morphClose, prefersReducedMotion }, { ConfettiOverlay }, indexCss] = await Promise.all([
      importAppModule<{
        morphOpen: (opts: {
          surfaceEl: HTMLElement
          triggerEl: HTMLElement
          targetRadius?: number
          duration?: number
        }) => Promise<() => void>
        morphClose: (opts: {
          surfaceEl: HTMLElement
          triggerEl: HTMLElement
          targetRadius?: number
          duration?: number
          onComplete?: () => void
        }) => Promise<void>
        prefersReducedMotion: () => boolean
      }>(APP_MODULES.M1.morphSurface, 'M1'),
      importAppModule<{
        ConfettiOverlay: ComponentType<{ trigger: number | boolean; onComplete?: () => void }>
      }>(APP_MODULES.M1.confettiOverlay, 'M1'),
      fsp.readFile(path.join(REPO_ROOT, APP_MODULES.M1.indexCss), 'utf8'),
    ])

    expect(prefersReducedMotion()).toBe(true)

    const triggerEl = document.createElement('button')
    const surfaceEl = document.createElement('div')
    const staleSkin = document.createElement('div')
    staleSkin.className = 'morph-skin'
    surfaceEl.appendChild(staleSkin)
    document.body.appendChild(triggerEl)
    document.body.appendChild(surfaceEl)
    activeCleanups.push(() => {
      triggerEl.remove()
      surfaceEl.remove()
    })

    const restoreTrigger = await morphOpen({ surfaceEl, triggerEl, duration: 500 })
    expect(typeof restoreTrigger).toBe('function')
    expect(surfaceEl.querySelector('.morph-skin')).toBeNull()
    expect(triggerEl.style.opacity).toBe('')
    expect(triggerEl.style.pointerEvents).toBe('')

    const onCloseComplete = vi.fn()
    await morphClose({ surfaceEl, triggerEl, duration: 400, onComplete: onCloseComplete })
    expect(onCloseComplete).toHaveBeenCalledTimes(1)
    expect(surfaceEl.style.display).toBe('none')
    expect(surfaceEl.style.opacity).toBe('0')
    expect(surfaceEl.style.pointerEvents).toBe('none')

    const onConfettiComplete = vi.fn()
    const confettiMount = await mountComponent(
      createElement(ConfettiOverlay, { trigger: 1, onComplete: onConfettiComplete }),
    )
    expect(onConfettiComplete).toHaveBeenCalledTimes(1)
    expect(confettiMount.container.querySelector('canvas')).toBeNull()

    const reducedSection = indexCss.slice(indexCss.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(reducedSection).toContain('.roll-digit')
    expect(reducedSection).toContain('.roll-strip')
    expect(reducedSection).toContain('.animate-countdown')
    expect(reducedSection).toContain('.morph-view')
    expect(reducedSection).toContain('.pressable')
  })

  it('enforces zero #hex/rgb/hsl color literals, >=11px font floor, and no font-family across M1 primitives and tokens.css parity', async () => {
    const tokensCss = await fsp.readFile(path.join(REPO_ROOT, APP_MODULES.M1.tokensCss), 'utf8')
    const indexCss = await fsp.readFile(path.join(REPO_ROOT, APP_MODULES.M1.indexCss), 'utf8')

    const lightBlock = tokensCss.match(/\[data-theme='light'\]\s*\{([\s\S]*?)\}/)?.[1] ?? ''
    const darkBlock = tokensCss.match(/\[data-theme='dark'\]\s*\{([\s\S]*?)\}/)?.[1] ?? ''
    const extractVars = (block: string) => [...block.matchAll(/(--sa-[a-z0-9-]+)\s*:/g)].map((m) => m[1]).sort()
    const lightVars = extractVars(lightBlock)
    const darkVars = extractVars(darkBlock)

    expect(lightVars).toEqual(darkVars)
    for (const required of ['--sa-success', '--sa-on-success', '--sa-warning', '--sa-on-warning']) {
      expect(lightVars).toContain(required)
      expect(darkVars).toContain(required)
    }

    // Verify linear timing is used ONLY on .animate-countdown in index.css (outside comments)
    const strippedIndexCss = indexCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const linearLines = strippedIndexCss
      .split(/\r?\n/)
      .filter((line) => /\blinear\b/.test(line))
      .map((line) => line.trim())
    expect(linearLines).toEqual(['animation: sa-countdown 10000ms linear forwards;'])

    for (const rel of [
      APP_MODULES.M1.rollingNumber,
      APP_MODULES.M1.disclosure,
      APP_MODULES.M1.popover,
      APP_MODULES.M1.progressFill,
      APP_MODULES.M1.statusPill,
      APP_MODULES.M1.confettiOverlay,
      APP_MODULES.M1.timelineScrubber,
      APP_MODULES.M1.morphSurface,
    ]) {
      const src = await fsp.readFile(path.join(REPO_ROOT, rel), 'utf8')
      assertNoColorLiteralsInSource(src, rel)
      assertMinFontSizeInSource(src, rel)
      assertNoFontFamilyInSource(src, rel)
    }
  })

  it('RollingNumber preserves unchanged digit/symbol DOM nodes across ticks and handles length changes, zero, negative, and empty values', async () => {
    vi.useFakeTimers()
    restorePolyfills = installDomPolyfills()
    setReducedMotion(false)

    const { RollingNumber } = await importAppModule<{
      RollingNumber: ComponentType<{ value: string | number; accessibleText?: string | false }>
    }>(APP_MODULES.M1.rollingNumber, 'M1')

    const mounted = await mountComponent(createElement(RollingNumber, { value: '0:12' }))
    const rollEl = mounted.container.querySelector('.roll')
    expect(rollEl).not.toBeNull()
    const digitsBefore = [...(rollEl?.querySelectorAll('.roll-digit') ?? [])]
    const symbolBefore = rollEl?.querySelector('.roll-symbol')
    expect(digitsBefore).toHaveLength(3)
    expect(symbolBefore?.textContent).toBe(':')

    await mounted.rerender(createElement(RollingNumber, { value: '0:13' }))
    const digitsAfter = [...(rollEl?.querySelectorAll('.roll-digit') ?? [])]
    expect(digitsAfter[0]).toBe(digitsBefore[0])
    expect(digitsAfter[1]).toBe(digitsBefore[1])
    expect(rollEl?.querySelector('.roll-symbol')).toBe(symbolBefore)
    const lastStrip = digitsAfter[2]?.querySelector<HTMLElement>('.roll-strip')
    expect(lastStrip?.style.transform).toBe(`translateY(${-3 * 1.1}em)`)

    // Digit-length expansion and contraction ('0:59' -> '1:00' -> '10:00' -> '9:59')
    await mounted.rerender(createElement(RollingNumber, { value: '0:59' }))
    await mounted.rerender(createElement(RollingNumber, { value: '1:00' }))
    await mounted.rerender(createElement(RollingNumber, { value: '10:00' }))
    expect(rollEl?.querySelectorAll('.roll-digit')).toHaveLength(4)

    await mounted.rerender(createElement(RollingNumber, { value: '9:59' }))
    act(() => {
      vi.advanceTimersByTime(450)
    })
    expect(rollEl?.querySelectorAll('.roll-digit')).toHaveLength(3)

    // Zero, negative, empty, and accessibleText={false}
    await mounted.rerender(createElement(RollingNumber, { value: 0, accessibleText: false }))
    expect(mounted.container.querySelector('.sr-only')).toBeNull()
    expect(rollEl?.textContent).toContain('0')

    await mounted.rerender(createElement(RollingNumber, { value: '-0:05' }))
    expect(mounted.container.textContent).toContain('-0:05')

    await mounted.rerender(createElement(RollingNumber, { value: '' }))
    act(() => {
      vi.advanceTimersByTime(450)
    })
    expect(mounted.container.querySelectorAll('.roll-digit')).toHaveLength(0)

    // Reduced-motion toggle off -> on -> off
    await mounted.rerender(createElement(RollingNumber, { value: '4:20' }))
    setReducedMotion(true)
    expect(mounted.container.querySelector('.roll')).toBeNull()
    expect(mounted.container.querySelector('.tabular-nums')?.textContent).toBe('4:20')

    setReducedMotion(false)
    expect(mounted.container.querySelector('.roll')).not.toBeNull()
  })

  it('clamps ProgressFill scaleX strictly to [0, 1] and TimelineScrubber bounds/disabled states on invalid or zero-duration inputs', async () => {
    restorePolyfills = installDomPolyfills()

    const [{ ProgressFill }, { TimelineScrubber }] = await Promise.all([
      importAppModule<{
        ProgressFill: ComponentType<{ progress?: number; 'aria-label'?: string }>
      }>(APP_MODULES.M1.progressFill, 'M1'),
      importAppModule<{
        TimelineScrubber: ComponentType<{
          min?: number
          max?: number
          value?: number
          onChange?: (val: number) => void
          disabled?: boolean
        }>
      }>(APP_MODULES.M1.timelineScrubber, 'M1'),
    ])

    const pfMount = await mountComponent(createElement(ProgressFill, { progress: -0.5, 'aria-label': 'Clip' }))
    const getFill = () => pfMount.container.querySelector<HTMLElement>('[aria-label="Clip"] > div')
    expect(getFill()?.style.transform).toBe('scaleX(0)')

    await pfMount.rerender(createElement(ProgressFill, { progress: 0, 'aria-label': 'Clip' }))
    expect(getFill()?.style.transform).toBe('scaleX(0)')

    await pfMount.rerender(createElement(ProgressFill, { progress: 1, 'aria-label': 'Clip' }))
    expect(getFill()?.style.transform).toBe('scaleX(1)')

    await pfMount.rerender(createElement(ProgressFill, { progress: 2.5, 'aria-label': 'Clip' }))
    expect(getFill()?.style.transform).toBe('scaleX(1)')

    for (const nonFinite of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      await pfMount.rerender(createElement(ProgressFill, { progress: nonFinite, 'aria-label': 'Clip' }))
      expect(getFill()?.style.transform ?? '').toBe('')
    }

    const onScrub = vi.fn()
    const scrubMount = await mountComponent(
      createElement(TimelineScrubber, { min: 0, max: 0, value: 5, onChange: onScrub }),
    )
    const slider = scrubMount.getByRole('slider')
    expect(slider.getAttribute('aria-valuenow')).toBe('0')
    await keyDown(slider, 'ArrowRight')
    expect(onScrub).not.toHaveBeenCalled()

    await scrubMount.rerender(createElement(TimelineScrubber, { min: 0, max: 100, value: -20, onChange: onScrub }))
    expect(slider.getAttribute('aria-valuenow')).toBe('0')

    await scrubMount.rerender(createElement(TimelineScrubber, { min: 0, max: 100, value: 999, onChange: onScrub }))
    expect(slider.getAttribute('aria-valuenow')).toBe('100')

    await scrubMount.rerender(
      createElement(TimelineScrubber, { min: 0, max: 100, value: 50, disabled: true, onChange: onScrub }),
    )
    expect(slider.getAttribute('tabindex')).toBe('-1')
    expect(slider.getAttribute('aria-disabled')).toBe('true')
    await keyDown(slider, 'ArrowRight')
    expect(onScrub).not.toHaveBeenCalled()
  })

  it('StatusPill skips countdown when durationMs <= 0 or NaN and preserves remaining time across hover pause-resume cycles', async () => {
    vi.useFakeTimers()
    restorePolyfills = installDomPolyfills()

    const { StatusPill } = await importAppModule<{
      StatusPill: ComponentType<{
        open: boolean
        message: string
        onDismiss: () => void
        durationMs?: number
      }>
    }>(APP_MODULES.M1.statusPill, 'M1')

    const neverDismiss = vi.fn()
    const zeroMount = await mountComponent(
      createElement(StatusPill, {
        open: true,
        message: 'Static status',
        onDismiss: neverDismiss,
        durationMs: 0,
      }),
    )
    expect(zeroMount.container.querySelector('.animate-countdown')).toBeNull()
    act(() => {
      vi.advanceTimersByTime(25000)
    })
    expect(neverDismiss).not.toHaveBeenCalled()
    await zeroMount.rerender(
      createElement(StatusPill, {
        open: true,
        message: 'NaN status',
        onDismiss: neverDismiss,
        durationMs: Number.NaN,
      }),
    )
    expect(zeroMount.container.querySelector('.animate-countdown')).toBeNull()
    await zeroMount.unmount()

    const onDismiss = vi.fn()
    const timedMount = await mountComponent(
      createElement(StatusPill, {
        open: true,
        message: "Your audience can't hear you while a recording plays",
        onDismiss,
        durationMs: 10000,
      }),
    )
    const pill = timedMount.getByRole('status')
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    await pointerEnter(pill)
    act(() => {
      vi.advanceTimersByTime(15000)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    await pointerLeave(pill)
    act(() => {
      vi.advanceTimersByTime(5999)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('Disclosure ignores clicks when disabled and Popover outside-pointerdown dismisses without stealing focus back to trigger', async () => {
    restorePolyfills = installDomPolyfills()

    const [{ Disclosure, DisclosureTrigger, DisclosureContent }, { Popover, PopoverTrigger, PopoverContent }] =
      await Promise.all([
        importAppModule<{
          Disclosure: ComponentType<{ defaultOpen?: boolean; disabled?: boolean; children: ReactNode }>
          DisclosureTrigger: ComponentType<{ children: ReactNode }>
          DisclosureContent: ComponentType<{ children: ReactNode }>
        }>(APP_MODULES.M1.disclosure, 'M1'),
        importAppModule<{
          Popover: ComponentType<{ children: ReactNode }>
          PopoverTrigger: ComponentType<{ children: ReactNode }>
          PopoverContent: ComponentType<{ children: ReactNode }>
        }>(APP_MODULES.M1.popover, 'M1'),
      ])

    const outsideBtn = document.createElement('button')
    outsideBtn.type = 'button'
    outsideBtn.textContent = 'Outside Target'
    document.body.appendChild(outsideBtn)
    activeCleanups.push(() => outsideBtn.remove())

    const mounted = await mountComponent(
      createElement(
        'div',
        null,
        createElement(
          Disclosure,
          { defaultOpen: false, disabled: true, children: null },
          createElement(DisclosureTrigger, null, 'Advanced'),
          createElement(DisclosureContent, null, createElement('span', null, 'Hidden Sync')),
        ),
        createElement(
          Popover,
          { children: null },
          createElement(PopoverTrigger, null, 'Idle Moon'),
          createElement(PopoverContent, { children: null }, createElement('p', null, 'Clip has sound')),
        ),
      ),
    )

    const discTrigger = mounted.getByRole('button', 'Advanced')
    await clickElement(discTrigger)
    expect(discTrigger.getAttribute('aria-expanded')).toBe('false')
    const discInner = mounted.getByText('Hidden Sync').parentElement
    expect(discInner?.hasAttribute('inert')).toBe(true)
    expect(discInner?.getAttribute('aria-hidden')).toBe('true')

    const popTrigger = mounted.getByRole('button', 'Idle Moon')
    await clickElement(popTrigger)
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    await act(async () => {
      outsideBtn.focus()
      outsideBtn.dispatchEvent(new window.Event('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).not.toBe(popTrigger)
  })
})

describe('F3: Exact StudioState Schema & Types — Boundary, Corner & Negative Cases', () => {
  it('rejects missing required keys, wrong collection types, duplicate IDs, and dangling references in assertValidStudioState and assertValidDiff', async () => {
    const { createDefaultStudioState } = await importAppModule<{
      createDefaultStudioState: (os?: string) => StudioState
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const base = createDefaultStudioState('linux')
    const r1 = makeRecording({ id: 'r1' })

    for (const key of ['recordings', 'playlist', 'idleSource', 'playback', 'output', 'setup', 'ui'] as const) {
      const broken = { ...base } as Record<string, unknown>
      delete broken[key]
      expect(() => assertValidStudioState(broken)).toThrow(new RegExp(`missing required key "${key}"`))
    }

    expect(() => assertValidStudioState({ ...base, recordings: {} })).toThrow(/recordings must be an array/)
    expect(() => assertValidStudioState({ ...base, playlist: {} })).toThrow(/playlist must be an array/)
    expect(() => assertValidStudioState({ ...base, recordings: [r1, r1] })).toThrow(/duplicate recording id/)
    expect(() => assertValidStudioState({ ...base, playlist: [{ recordingId: 'dangling', loop: false }] })).toThrow(
      /unknown recordingId/,
    )
    expect(() =>
      assertValidStudioState({
        ...base,
        idleSource: { type: 'recording', recordingId: 'dangling-idle', muted: true },
      }),
    ).toThrow(/idleSource\.recordingId/)
    expect(() =>
      assertValidStudioState({
        ...base,
        playback: { currentId: 'dangling-cur', positionMs: 0, status: 'paused', playedIds: [] },
      }),
    ).toThrow(/playback\.currentId/)

    expect(() => assertValidDiff({ revision: -1, patch: {} })).toThrow(/revision/)
    expect(() => assertValidDiff({ revision: 1.5, patch: {} })).toThrow(/revision/)
    expect(() =>
      assertValidDiff({ revision: 1, patch: { bogusKey: true } as unknown as Partial<StudioState> }),
    ).toThrow(/unexpected patch key/)
  })

  it('validates and clamps boundary numeric values (avSyncMs [-2000, 3000], durationMs 0, positionMs, volume [0, 1], createdAt)', async () => {
    const { createDefaultStudioState, clampAvSyncMs, clampVolume } = await importAppModule<{
      createDefaultStudioState: (os?: string) => StudioState
      clampAvSyncMs: (ms: number) => number
      clampVolume: (vol: number, fallback?: number) => number
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const base = createDefaultStudioState('linux')
    const zeroDur = makeRecording({ id: 'r-zero', durationMs: 0 })
    expect(() => assertValidRecording(zeroDur)).not.toThrow()
    expect(() =>
      assertValidStudioState({
        ...base,
        recordings: [zeroDur],
        output: { ...base.output, avSyncMs: STUDIO_MIN_AV_SYNC_MS, clipVolume: 0, micVolume: 1 },
      }),
    ).not.toThrow()
    expect(() =>
      assertValidStudioState({
        ...base,
        output: { ...base.output, avSyncMs: STUDIO_MAX_AV_SYNC_MS, clipVolume: 1, micVolume: 0 },
      }),
    ).not.toThrow()

    expect(() => assertValidStudioState({ ...base, output: { ...base.output, avSyncMs: -2001 } })).toThrow(/avSyncMs/)
    expect(() => assertValidStudioState({ ...base, output: { ...base.output, avSyncMs: 3001 } })).toThrow(/avSyncMs/)
    expect(() => assertValidStudioState({ ...base, output: { ...base.output, avSyncMs: Number.NaN } })).toThrow(
      /avSyncMs/,
    )
    expect(() => assertValidRecording(makeRecording({ durationMs: -1 }))).toThrow(/durationMs/)
    expect(() => assertValidRecording(makeRecording({ createdAt: 0 }))).toThrow(/createdAt/)
    expect(() => assertValidStudioState({ ...base, playback: { ...base.playback, positionMs: -1 } })).toThrow(
      /positionMs/,
    )
    expect(() => assertValidStudioState({ ...base, output: { ...base.output, clipVolume: -0.01 } })).toThrow(
      /clipVolume/,
    )
    expect(() => assertValidStudioState({ ...base, output: { ...base.output, micVolume: 1.01 } })).toThrow(/micVolume/)

    expect(clampAvSyncMs(-2000)).toBe(-2000)
    expect(clampAvSyncMs(3000)).toBe(3000)
    expect(clampAvSyncMs(-2000.6)).toBe(-2000)
    expect(clampAvSyncMs(125.4)).toBe(125)
    expect(clampAvSyncMs(Number.POSITIVE_INFINITY)).toBe(0)
    expect(clampVolume(Number.NEGATIVE_INFINITY)).toBe(1)
    expect(clampVolume(-0.001)).toBe(0)
    expect(clampVolume(1.001)).toBe(1)
  })

  it('rejects invalid enum values across playback, content, OS, UI mode, idleSource, and effects cache status', async () => {
    const { createDefaultStudioState } = await importAppModule<{
      createDefaultStudioState: (os?: string) => StudioState
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const base = createDefaultStudioState('linux')

    expect(() =>
      assertValidStudioState({
        ...base,
        playback: { ...base.playback, status: 'buffering' as unknown as StudioState['playback']['status'] },
      }),
    ).toThrow(/playback\.status/)

    expect(() =>
      assertValidStudioState({
        ...base,
        output: { ...base.output, content: 'uhd' as unknown as StudioState['output']['content'] },
      }),
    ).toThrow(/output\.content/)

    expect(() =>
      assertValidStudioState({
        ...base,
        setup: { ...base.setup, os: 'freebsd' as unknown as StudioState['setup']['os'] },
      }),
    ).toThrow(/setup\.os/)

    expect(() =>
      assertValidStudioState({
        ...base,
        ui: { ...base.ui, mode: 'dock' as unknown as StudioState['ui']['mode'] },
      }),
    ).toThrow(/ui\.mode/)

    expect(() =>
      assertValidStudioState({
        ...base,
        idleSource: { type: 'screen' } as unknown as StudioState['idleSource'],
      }),
    ).toThrow(/idleSource\.type/)

    expect(() =>
      assertValidRecording(
        makeRecording({ effectsCacheStatus: 'pending' as unknown as Recording['effectsCacheStatus'] }),
      ),
    ).toThrow(/effectsCacheStatus/)
  })

  it('handles formatStudioTime and interpolateClockMs negative, NaN, Infinity, zero, clock-skew, and rate=0 edge cases', async () => {
    const { formatStudioTime, interpolateClockMs } = await importAppModule<{
      formatStudioTime: (ms: number) => string
      interpolateClockMs: (clock: StudioClockSnapshot, nowMonotonicMs: number, durationMs?: number) => number
    }>(APP_MODULES.M1.studioUtils, 'M1')

    expect(formatStudioTime(-100)).toBe('0:00')
    expect(formatStudioTime(Number.NaN)).toBe('0:00')
    expect(formatStudioTime(Number.POSITIVE_INFINITY)).toBe('0:00')
    expect(formatStudioTime(0)).toBe('0:00')
    expect(formatStudioTime(59999)).toBe('0:59')
    expect(formatStudioTime(60000)).toBe('1:00')
    expect(formatStudioTime(3600000)).toBe('1:00:00')

    const playingClock: StudioClockSnapshot = {
      currentId: 'r1',
      status: 'playing',
      positionMs: 4000,
      capturedAtMonotonicMs: 2000,
      playbackRate: 1,
    }
    expect(interpolateClockMs(playingClock, 1500, 10000)).toBe(4000)
    expect(interpolateClockMs({ ...playingClock, playbackRate: 0 }, 5000, 10000)).toBe(4000)
    expect(interpolateClockMs({ ...playingClock, playbackRate: -1 }, 3500, 10000)).toBe(5500)
    expect(interpolateClockMs(playingClock, 5000, 0)).toBe(0)
    expect(interpolateClockMs({ ...playingClock, status: 'idle' }, 9000, 10000)).toBe(4000)
  })

  it('derivePlaylistItemStatus handles zero-duration active clip, overshot position, missing neighbor items, unknown IDs, and plain Record lookups', async () => {
    const { derivePlaylistItemStatus } = await importAppModule<{
      derivePlaylistItemStatus: (params: {
        item: PlaylistItem
        index: number
        playlist: readonly PlaylistItem[]
        recordingsById: ReadonlyMap<string, Recording> | Record<string, Recording | undefined>
        playback: StudioState['playback']
        positionMs?: number
      }) => { kind: string; label: string; startsInMs?: number; afterName?: string }
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const rZero = makeRecording({ id: 'r1', name: 'Zero', durationMs: 0 })
    const rMiss = makeRecording({ id: 'r2', name: 'Missing', missing: true })
    const rThree = makeRecording({ id: 'r3', name: 'Third', durationMs: 12000 })
    const rFour = makeRecording({ id: 'r4', name: 'Fourth', durationMs: 15000 })

    const recordLookup: Record<string, Recording | undefined> = {
      r1: rZero,
      r2: rMiss,
      r3: rThree,
      r4: rFour,
    }
    const playlist: PlaylistItem[] = [
      { recordingId: 'r1', loop: false },
      { recordingId: 'r2', loop: false },
      { recordingId: 'r3', loop: false },
      { recordingId: 'r4', loop: false },
    ]
    const playback: StudioState['playback'] = {
      currentId: 'r1',
      positionMs: 5000,
      status: 'playing',
      playedIds: [],
    }

    // Skipping missing r2 -> r3 is Up next with 0:00 countdown (duration 0 / overshot position)
    expect(
      derivePlaylistItemStatus({ item: playlist[2], index: 2, playlist, recordingsById: recordLookup, playback }),
    ).toEqual({
      kind: 'up-next',
      label: 'Up next · in 0:00',
      startsInMs: 0,
    })

    // r4 is queued after r3
    expect(
      derivePlaylistItemStatus({ item: playlist[3], index: 3, playlist, recordingsById: recordLookup, playback }),
    ).toEqual({
      kind: 'queued',
      label: 'After Third',
      afterName: 'Third',
    })

    // Unknown ID & prototype-named ID ('toString') return missing safely
    expect(
      derivePlaylistItemStatus({
        item: { recordingId: 'toString', loop: false },
        index: 0,
        playlist: [{ recordingId: 'toString', loop: false }],
        recordingsById: recordLookup,
        playback: { currentId: null, positionMs: 0, status: 'idle', playedIds: [] },
      }),
    ).toEqual({ kind: 'missing', label: 'File missing' })
  })

  it('enforces isStudioLive and isMicEffectivelyLive gating across incomplete setup, camera off, and recording idle states', async () => {
    const { createDefaultStudioState, isStudioLive, isMicEffectivelyLive } = await importAppModule<{
      createDefaultStudioState: (os?: string) => StudioState
      isStudioLive: (state: StudioState) => boolean
      isMicEffectivelyLive: (state: StudioState) => boolean
    }>(APP_MODULES.M1.studioUtils, 'M1')

    const state = createDefaultStudioState('linux')
    state.output.cameraOn = true
    state.output.micOn = true
    expect(isStudioLive(state)).toBe(false)
    expect(isMicEffectivelyLive(state)).toBe(false)

    state.setup.steps = { driver: true, permissions: true, tested: true }
    state.output.cameraOn = false
    expect(isStudioLive(state)).toBe(false)
    expect(isMicEffectivelyLive(state)).toBe(false)

    state.output.cameraOn = true
    state.idleSource = { type: 'recording', recordingId: 'r1', muted: true }
    expect(isStudioLive(state)).toBe(true)
    expect(isMicEffectivelyLive(state)).toBe(false)
  })
})

describe('F4: Main-Process StudioStore & Persistence — Boundary, Corner & Negative Cases', () => {
  it('recovers cleanly from truncated/corrupt virtual-studio-session.json and poisoned out-of-range/dangling fields', async () => {
    const env = await trackEnv('vs2-f4-corrupt-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    const sessionPath = path.join(env.userDataDir, 'virtual-studio-session.json')

    const store = await instantiateStudioStore(storeMod, env, { sessionFilePath: sessionPath })
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
    })

    await fsp.writeFile(sessionPath, '{"recordings":[{"id":', 'utf8')
    const afterTruncated = await store.loadFromDisk!()
    assertValidStudioState(afterTruncated)
    expect(afterTruncated.recordings).toEqual([])

    await fsp.writeFile(sessionPath, '["not","an","object"]', 'utf8')
    const afterArray = await store.loadFromDisk!()
    assertValidStudioState(afterArray)

    const validRec = makeRecording({ id: 'r1', durationMs: 10000, effectsCacheStatus: 'rendering' })
    const poisoned = {
      recordings: [validRec, validRec],
      playlist: [
        { recordingId: 'r1', loop: false },
        { recordingId: 'dangling-item', loop: true },
      ],
      idleSource: { type: 'recording', recordingId: 'dangling-idle', muted: false },
      playback: { currentId: 'dangling-cur', positionMs: 999999, status: 'playing', playedIds: ['dangling-played'] },
      output: {
        cameraOn: true,
        micOn: true,
        monitor: true,
        mirror: false,
        avSyncMs: 99999,
        content: 'raw',
        resolution: { width: 1920, height: 1080, fps: 30 },
        webcamDeviceId: null,
        micDeviceId: null,
        clipVolume: -2,
        micVolume: 5,
      },
      setup: { steps: { driver: true, permissions: true, tested: true }, skipped: false, os: 'linux' },
      ui: { mode: 'studio', hudExpanded: false },
    }
    await fsp.writeFile(sessionPath, JSON.stringify(poisoned), 'utf8')
    const afterPoison = await store.loadFromDisk!()
    assertValidStudioState(afterPoison)
    expect(afterPoison.recordings).toHaveLength(1)
    expect(afterPoison.recordings[0].effectsCacheStatus).toBe('idle')
    expect(afterPoison.playlist).toEqual([{ recordingId: 'r1', loop: false }])
    expect(afterPoison.idleSource).toEqual({ type: 'webcam' })
    expect(afterPoison.playback.currentId).toBeNull()
    expect(afterPoison.output.avSyncMs).toBe(STUDIO_MAX_AV_SYNC_MS)
    expect(afterPoison.output.clipVolume).toBe(0)
    expect(afterPoison.output.micVolume).toBe(1)
  })

  it('restores session after restart with cameraOn: true, micOn: true, playback.status: playing WITHOUT auto-going live or auto-playing', async () => {
    const env = await trackEnv('vs2-f4-nolive-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    const projectCoreMod = await importAppModule<{
      extractProjectArchive: (zipPath: string, destDir: string) => Promise<{ project: Record<string, unknown> }>
      validateProjectFile: (value: unknown) => { studioState?: StudioState }
    }>(APP_MODULES.M2.projectFileCore, 'M2')

    const sessionPath = path.join(env.userDataDir, 'virtual-studio-session.json')
    const rec = makeRecording({ id: 'r-live', durationMs: 25000 })
    const livePlayingSnapshot: StudioState = {
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
      idleSource: { type: 'recording', recordingId: rec.id, muted: true },
      playback: { currentId: rec.id, positionMs: 14000, status: 'playing', playedIds: [] },
      output: {
        cameraOn: true,
        micOn: true,
        monitor: false,
        mirror: true,
        avSyncMs: 250,
        content: 'effects',
        resolution: { width: 1920, height: 1080, fps: 30 },
        webcamDeviceId: 'cam-1',
        micDeviceId: 'mic-1',
        clipVolume: 0.6,
        micVolume: 0.8,
      },
      setup: { steps: { driver: true, permissions: true, tested: true }, skipped: false, os: 'linux' },
      ui: { mode: 'studio', hudExpanded: true },
    }
    await fsp.writeFile(sessionPath, JSON.stringify(livePlayingSnapshot), 'utf8')

    const store = await instantiateStudioStore(storeMod, env, { sessionFilePath: sessionPath })
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
    })
    const loaded = await store.ensureLoaded!()
    assertValidStudioState(loaded)
    expect(loaded.output.cameraOn).toBe(false)
    expect(loaded.output.micOn).toBe(false)
    expect(loaded.playback.status).toBe('paused')
    expect(loaded.playback.positionMs).toBe(14000)

    const hydrated = await store.dispatch({ type: 'session/hydrate', state: livePlayingSnapshot })
    assertValidStudioState(hydrated)
    expect(hydrated.output.cameraOn).toBe(false)
    expect(hydrated.output.micOn).toBe(false)
    expect(hydrated.playback.status).toBe('paused')

    const videoPath = await createVideoWithAudio(env.projectDir, 'dthat-live', 0.5)
    const thumbPath = path.join(env.projectDir, 'thumb.jpg')
    await createJpegSample(thumbPath, 320, 180, 'navy')
    const dthatPath = path.join(env.projectDir, 'live.dthat')
    await createDthatArchive(dthatPath, {
      videoPath,
      thumbnailPath: thumbPath,
      extraProjectFields: { studioState: livePlayingSnapshot },
    })
    const extracted = await projectCoreMod.extractProjectArchive(dthatPath, path.join(env.tmpDir, 'out'))
    const validated = projectCoreMod.validateProjectFile(extracted.project)
    assertValidStudioState(validated.studioState)
  })

  it('debounces rapid toggle bursts (last action wins) and flushes pending debounced actions in order before non-debounced actions', async () => {
    const env = await trackEnv('vs2-f4-debounce-')
    const electronStub = await import('electron')
    const restoreEnv = env.applyProcessEnv()
    const restoreApp = env.bindElectronAppStub(electronStub.app)
    activeCleanups.push(() => {
      restoreApp()
      restoreEnv()
    })

    const storeMod = await importAppModule(APP_MODULES.M2.studioStore, 'M2')
    const store = await instantiateStudioStore(storeMod, env, {
      sessionFilePath: path.join(env.userDataDir, 'debounced.json'),
      actionDebounceMs: 30,
    })
    activeCleanups.push(async () => {
      await (store.dispose?.() ?? store.destroy?.() ?? store.close?.())
    })

    const diffs: StudioStateDiff[] = []
    const unsub = (store.subscribeDiff ?? store.onStateDiff)?.call(store, (d: StudioStateDiff) => diffs.push(d))
    if (unsub) activeCleanups.push(unsub)

    const r1 = makeRecording({ id: 'r1', name: 'One' })
    const r2 = makeRecording({ id: 'r2', name: 'Two' })
    await store.dispatch({ type: 'setup/set-steps', steps: { driver: true, permissions: true, tested: true } })
    await store.dispatch({ type: 'recording/add', recording: r1, addToPlaylist: true })
    await store.dispatch({ type: 'recording/add', recording: r2, addToPlaylist: true })

    const beforeCamBurst = diffs.length
    const camResults = await Promise.all([
      store.dispatch({ type: 'output/set-camera', enabled: true }),
      store.dispatch({ type: 'output/set-camera', enabled: false }),
      store.dispatch({ type: 'output/set-camera', enabled: true }),
      store.dispatch({ type: 'output/set-camera', enabled: false }),
    ])
    expect(camResults.every((s) => s.output.cameraOn === false)).toBe(true)
    expect(store.getState().output.cameraOn).toBe(false)
    expect(diffs.slice(beforeCamBurst).filter((d) => d.patch.output !== undefined).length).toBeLessThanOrEqual(1)

    // Burst distinct play-card actions followed immediately by non-debounced pause
    const p1 = store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })
    const p2 = store.dispatch({ type: 'playback/play-card', recordingId: 'r2' })
    const pPause = store.dispatch({ type: 'playback/pause' })
    await Promise.all([p1, p2, pPause])

    expect(store.getState().playback.currentId).toBe('r2')
    expect(store.getState().playback.status).toBe('paused')
  })

  it('cleanupOrphanedRecordings protects all Studio-referenced artifacts (filePath, thumbnailPath, proxyPath, projectMetaPath, effectsCachePath) even before ensureLoaded', async () => {
    const env = await trackEnv('vs2-f4-protect-')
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

    const protectedVideo = await createVideoWithAudio(env.demothatDir, 'DemoThat-recording-1111111111111-screen', 0.5)
    const protectedThumb = path.join(env.demothatDir, 'DemoThat-recording-1111111111111-thumb.jpg')
    await createJpegSample(protectedThumb, 320, 180, 'navy')
    const protectedProxy = path.join(env.demothatDir, 'DemoThat-recording-1111111111111-proxy.mp4')
    await fsp.writeFile(protectedProxy, 'proxy-data', 'utf8')
    const protectedMeta = path.join(env.demothatDir, 'DemoThat-recording-1111111111111.json')
    await fsp.writeFile(protectedMeta, '{"events":[]}', 'utf8')
    const protectedFx = path.join(env.demothatDir, 'DemoThat-recording-1111111111111-fx.mp4')
    await fsp.writeFile(protectedFx, 'fx-data', 'utf8')

    const orphanVideo = await createVideoWithAudio(env.demothatDir, 'DemoThat-recording-2222222222222-screen', 0.5)
    const orphanMeta = path.join(env.demothatDir, 'DemoThat-recording-2222222222222.json')
    await fsp.writeFile(orphanMeta, '{"events":[]}', 'utf8')

    const rec = makeRecording({
      id: 'rec-protected',
      filePath: protectedVideo,
      thumbnailPath: protectedThumb,
      proxyPath: protectedProxy,
      projectMetaPath: protectedMeta,
      effectsCachePath: protectedFx,
      effectsCacheStatus: 'ready',
    })
    const sessionPath = path.join(env.userDataDir, 'virtual-studio-session.json')
    const persistedState: StudioState = {
      ...(
        await instantiateStudioStore(storeMod, env, { sessionFilePath: path.join(env.tmpDir, 'seed.json') })
      ).getState(),
      recordings: [rec],
      playlist: [{ recordingId: rec.id, loop: false }],
    }
    await fsp.writeFile(sessionPath, JSON.stringify(persistedState), 'utf8')

    // Fresh unloaded StudioStore reads session from disk on getProtectedFilePathsSafe() before ensureLoaded()
    const freshStore = await instantiateStudioStore(storeMod, env, { sessionFilePath: sessionPath })
    activeCleanups.push(async () => {
      await (freshStore.dispose?.() ?? freshStore.destroy?.() ?? freshStore.close?.())
    })
    const protectedSet = await freshStore.getProtectedFilePathsSafe!()
    for (const p of [protectedVideo, protectedThumb, protectedProxy, protectedMeta, protectedFx]) {
      expect(protectedSet.has(path.resolve(p))).toBe(true)
    }

    const singleton = storeMod.studioStore as StudioStoreLike
    activeCleanups.push(async () => {
      await singleton.flushPersistence?.()
      await fsp.rm(sessionPath, { force: true })
      await singleton.loadFromDisk?.()
      await (singleton.dispose?.() ?? singleton.destroy?.() ?? singleton.close?.())
    })
    await singleton.loadFromDisk?.()
    await recordingManagerMod.cleanupOrphanedRecordings()

    for (const p of [protectedVideo, protectedThumb, protectedProxy, protectedMeta, protectedFx]) {
      await expect(fsp.access(p)).resolves.toBeUndefined()
    }
    await expect(fsp.access(orphanVideo)).rejects.toThrow()
    await expect(fsp.access(orphanMeta)).rejects.toThrow()
  })

  it('handles duplicate names, whitespace/long names, out-of-bounds playlist reorder, and removal of active/idle recordings', async () => {
    const env = await trackEnv('vs2-f4-edge-actions-')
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

    const r1 = makeRecording({ id: 'r1', name: 'Demo' })
    const r2 = makeRecording({ id: 'r2', name: 'Demo' })
    await store.dispatch({ type: 'recording/add', recording: r1, addToPlaylist: true })
    await store.dispatch({ type: 'recording/add', recording: r2, addToPlaylist: true })

    // Duplicate display names rename independently by ID
    await store.dispatch({ type: 'recording/rename', id: 'r1', name: 'First Demo' })
    expect(store.getState().recordings.find((r) => r.id === 'r1')?.name).toBe('First Demo')
    expect(store.getState().recordings.find((r) => r.id === 'r2')?.name).toBe('Demo')

    // Whitespace-only rename is ignored
    await store.dispatch({ type: 'recording/rename', id: 'r1', name: '   \t\n  ' })
    expect(store.getState().recordings.find((r) => r.id === 'r1')?.name).toBe('First Demo')

    // 500-char name persists cleanly
    const longName = 'A'.repeat(500)
    await store.dispatch({ type: 'recording/rename', id: 'r2', name: longName })
    expect(store.getState().recordings.find((r) => r.id === 'r2')?.name).toBe(longName)

    // Out-of-bounds and no-op playlist reorders are ignored
    await store.dispatch({ type: 'playlist/reorder', fromIndex: -1, toIndex: 0 })
    await store.dispatch({ type: 'playlist/reorder', fromIndex: 0, toIndex: 99 })
    await store.dispatch({ type: 'playlist/reorder', fromIndex: 0, toIndex: 0 })
    expect(store.getState().playlist.map((p) => p.recordingId)).toEqual(['r1', 'r2'])

    // Removing active + idle recording advances to r2 and reverts idleSource to webcam
    await store.dispatch({ type: 'idle/set-recording', recordingId: 'r1', muted: true })
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })
    const afterRemove = await store.dispatch({ type: 'recording/remove', id: 'r1' })
    assertValidStudioState(afterRemove)
    expect(afterRemove.idleSource).toEqual({ type: 'webcam' })
    expect(afterRemove.playback.currentId).toBe('r2')
    expect(afterRemove.playlist.map((p) => p.recordingId)).toEqual(['r2'])
  })

  it('reverifyMediaPresence flags deleted source files as missing: true and advances active playback without crashing', async () => {
    const env = await trackEnv('vs2-f4-missing-')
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

    const file1 = await createVideoWithAudio(env.projectDir, 'clip-1', 0.5)
    const file2 = await createVideoWithAudio(env.projectDir, 'clip-2', 0.5)
    const r1 = makeRecording({ id: 'r1', filePath: file1 })
    const r2 = makeRecording({ id: 'r2', filePath: file2 })

    await store.dispatch({ type: 'recording/add', recording: r1, addToPlaylist: true })
    await store.dispatch({ type: 'recording/add', recording: r2, addToPlaylist: true })
    await store.dispatch({ type: 'playback/play-card', recordingId: 'r1' })

    await fsp.unlink(file1)
    const updated = await store.reverifyMediaPresence!()
    assertValidStudioState(updated)
    expect(updated.recordings.find((r) => r.id === 'r1')?.missing).toBe(true)
    expect(Boolean(updated.recordings.find((r) => r.id === 'r2')?.missing)).toBe(false)
    expect(updated.playback.currentId).toBe('r2')
    expect(updated.playback.status).toBe('playing')
  })
})
