import { createRequire } from 'node:module'
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { WindowControlsConfig } from '../../../shared/window-controls'
import type {
  DriverAuditStatus,
  DriverInstallResult,
  FeatureFlags,
  MediaIngestResult,
  Recording,
  StudioAction,
  StudioClockSnapshot,
  StudioLoopbackUrls,
  StudioMicLevel,
  StudioSetupState,
  StudioSetupStep,
  StudioState,
  StudioStateDiff,
  StudioV2Bridge,
} from '../contracts/studio-v2-contract'
import { STUDIO_DEFAULT_FPS, STUDIO_DEFAULT_HEIGHT, STUDIO_DEFAULT_WIDTH } from '../contracts/studio-v2-contract'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export type MediaQueryChangeListener = (event: { matches: boolean; media: string }) => void

interface MockMediaQueryList {
  matches: boolean
  media: string
  onchange: MediaQueryChangeListener | null
  addEventListener: (type: string, listener: MediaQueryChangeListener) => void
  removeEventListener: (type: string, listener: MediaQueryChangeListener) => void
  addListener: (listener: MediaQueryChangeListener) => void
  removeListener: (listener: MediaQueryChangeListener) => void
  dispatchEvent: (event: { matches: boolean; media: string }) => boolean
}

class PolyfillDataTransfer {
  public dropEffect: 'none' | 'copy' | 'link' | 'move' = 'none'
  public effectAllowed:
    'none' | 'copy' | 'copyLink' | 'copyMove' | 'link' | 'linkMove' | 'move' | 'all' | 'uninitialized' = 'all'
  private readonly store = new Map<string, string>()
  public readonly files: File[] = []

  get types(): string[] {
    const keys = [...this.store.keys()]
    if (this.files.length > 0 && !keys.includes('Files')) {
      keys.push('Files')
    }
    return keys
  }

  setData(format: string, data: string): void {
    this.store.set(format, data)
  }

  getData(format: string): string {
    return this.store.get(format) ?? ''
  }

  clearData(format?: string): void {
    if (format === undefined) {
      this.store.clear()
    } else {
      this.store.delete(format)
    }
  }
}

class PolyfillResizeObserver implements ResizeObserver {
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
  }

  observe(_target: Element): void {
    // No-op observation in jsdom unless explicitly triggered.
    void this.callback
  }

  unobserve(_target: Element): void {}

  disconnect(): void {}
}

class PolyfillIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null
  readonly rootMargin: string = '0px'
  readonly thresholds: ReadonlyArray<number> = [0]
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
  }

  observe(_target: Element): void {
    void this.callback
  }

  unobserve(_target: Element): void {}

  disconnect(): void {}

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}

interface JsdomWindowLike {
  close: () => void
  [key: string]: unknown
}

interface JsdomInstanceLike {
  window: JsdomWindowLike
}

interface JsdomModuleLike {
  JSDOM: new (html: string, options?: Record<string, unknown>) => JsdomInstanceLike
}

let createdJsdom: JsdomInstanceLike | null = null
const populatedGlobalKeys: Array<{ key: string; hadOwn: boolean; prevValue: unknown }> = []
const pendingRafTimers = new Set<ReturnType<typeof setTimeout>>()
let reducedMotionEnabled = false
let prefersDarkScheme = false

function clearPendingAnimationFrames(): void {
  for (const timer of pendingRafTimers) {
    clearTimeout(timer)
  }
  pendingRafTimers.clear()
}
const mediaQueryRegistries = new Set<{
  query: string
  list: MockMediaQueryList
  listeners: Set<MediaQueryChangeListener>
}>()

function evaluateMediaQuery(query: string): boolean {
  if (query.includes('prefers-reduced-motion')) {
    return reducedMotionEnabled
  }
  if (query.includes('prefers-color-scheme: dark')) {
    return prefersDarkScheme
  }
  if (query.includes('prefers-color-scheme: light')) {
    return !prefersDarkScheme
  }
  return false
}

function notifyMediaQueryListeners(predicate: (query: string) => boolean): void {
  for (const entry of mediaQueryRegistries) {
    if (!predicate(entry.query)) continue
    const nextMatches = evaluateMediaQuery(entry.query)
    if (entry.list.matches === nextMatches) continue
    entry.list.matches = nextMatches
    const evt = { matches: nextMatches, media: entry.query }
    entry.list.onchange?.(evt)
    for (const listener of entry.listeners) {
      listener(evt)
    }
  }
}

export function ensureDomEnvironment(): void {
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    return
  }
  const loadModule = createRequire(import.meta.url) as (id: string) => JsdomModuleLike
  const { JSDOM } = loadModule('jsdom')
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  createdJsdom = dom

  const g = globalThis as unknown as Record<string, unknown>
  const win = dom.window
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLDivElement',
    'HTMLSpanElement',
    'HTMLParagraphElement',
    'HTMLHeadingElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'HTMLLabelElement',
    'HTMLFormElement',
    'HTMLAnchorElement',
    'HTMLImageElement',
    'HTMLCanvasElement',
    'HTMLMediaElement',
    'HTMLVideoElement',
    'HTMLUListElement',
    'HTMLLIElement',
    'SVGElement',
    'Element',
    'Node',
    'DocumentFragment',
    'Text',
    'Comment',
    'NodeList',
    'HTMLCollection',
    'NodeFilter',
    'MutationObserver',
    'Range',
    'DOMRect',
    'CSSStyleDeclaration',
    'Event',
    'CustomEvent',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'FocusEvent',
    'Image',
    'Audio',
    'Option',
    'localStorage',
    'sessionStorage',
    'DOMParser',
    'File',
    'Blob',
    'getComputedStyle',
  ]
  for (const key of keys) {
    if (win[key] !== undefined && (g[key] === undefined || key === 'Event' || key === 'CustomEvent')) {
      populatedGlobalKeys.push({
        key,
        hadOwn: Object.prototype.hasOwnProperty.call(g, key),
        prevValue: g[key],
      })
      g[key] = win[key]
    }
  }
}

export function installDomPolyfills(): () => void {
  ensureDomEnvironment()

  const g = globalThis as unknown as Record<string, unknown>
  const targetWindow = window
  const targetNavigator = typeof navigator !== 'undefined' ? navigator : undefined
  const hadMediaDevices = Boolean(targetNavigator && 'mediaDevices' in targetNavigator && targetNavigator.mediaDevices)
  const prevMediaDevices = targetNavigator
    ? (targetNavigator as unknown as Record<string, unknown>).mediaDevices
    : undefined
  const prev = {
    ResizeObserver: g.ResizeObserver,
    IntersectionObserver: g.IntersectionObserver,
    DataTransfer: g.DataTransfer,
    DragEvent: g.DragEvent,
    windowDragEvent: (targetWindow as unknown as Record<string, unknown>).DragEvent,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    matchMedia: targetWindow.matchMedia,
  }

  g.ResizeObserver = PolyfillResizeObserver
  g.IntersectionObserver = PolyfillIntersectionObserver
  g.DataTransfer = PolyfillDataTransfer

  if (typeof g.DragEvent === 'undefined') {
    const createPolyfillDragEvent = function (
      type: string,
      init?: EventInit & { dataTransfer?: PolyfillDataTransfer | null },
    ): Event {
      const evt = new targetWindow.Event(type, {
        bubbles: init?.bubbles ?? true,
        cancelable: init?.cancelable ?? true,
      })
      Object.defineProperty(evt, 'dataTransfer', {
        value: init?.dataTransfer ?? null,
        enumerable: true,
        configurable: true,
      })
      return evt
    }
    g.DragEvent = createPolyfillDragEvent
    ;(targetWindow as unknown as Record<string, unknown>).DragEvent = createPolyfillDragEvent
  }

  if (typeof g.requestAnimationFrame !== 'function') {
    g.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      const timer = setTimeout(() => {
        pendingRafTimers.delete(timer)
        if (typeof window !== 'undefined') {
          cb(performance.now())
        }
      }, 16)
      pendingRafTimers.add(timer)
      return timer as unknown as number
    }
    g.cancelAnimationFrame = (id: number): void => {
      const timer = id as unknown as ReturnType<typeof setTimeout>
      pendingRafTimers.delete(timer)
      clearTimeout(timer)
    }
  }

  if (targetNavigator && !hadMediaDevices) {
    Object.defineProperty(targetNavigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: {
        enumerateDevices: async () => [],
        getUserMedia: async () => {
          throw new Error('Stub mediaDevices.getUserMedia unavailable in jsdom')
        },
      },
    })
  }

  Object.defineProperty(targetWindow, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string): MockMediaQueryList => {
      const listeners = new Set<MediaQueryChangeListener>()
      const list: MockMediaQueryList = {
        matches: evaluateMediaQuery(query),
        media: query,
        onchange: null,
        addEventListener: (type: string, listener: MediaQueryChangeListener) => {
          if (type === 'change') listeners.add(listener)
        },
        removeEventListener: (type: string, listener: MediaQueryChangeListener) => {
          if (type === 'change') listeners.delete(listener)
        },
        addListener: (listener: MediaQueryChangeListener) => {
          listeners.add(listener)
        },
        removeListener: (listener: MediaQueryChangeListener) => {
          listeners.delete(listener)
        },
        dispatchEvent: (event: { matches: boolean; media: string }) => {
          for (const listener of listeners) {
            listener(event)
          }
          return true
        },
      }
      mediaQueryRegistries.add({ query, list, listeners })
      return list
    },
  })

  if (typeof HTMLMediaElement !== 'undefined') {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      configurable: true,
      writable: true,
      value: () => Promise.resolve(),
    })
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      configurable: true,
      writable: true,
      value: () => {},
    })
    Object.defineProperty(HTMLMediaElement.prototype, 'load', {
      configurable: true,
      writable: true,
      value: () => {},
    })
  }

  const hadScrollIntoView = typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView === 'function'
  const prevScrollIntoView = typeof Element !== 'undefined' ? Element.prototype.scrollIntoView : undefined
  if (typeof Element !== 'undefined' && !hadScrollIntoView) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: () => {},
    })
  }

  return () => {
    clearPendingAnimationFrames()
    mediaQueryRegistries.clear()
    reducedMotionEnabled = false
    prefersDarkScheme = false
    g.ResizeObserver = prev.ResizeObserver
    g.IntersectionObserver = prev.IntersectionObserver
    g.DataTransfer = prev.DataTransfer
    g.DragEvent = prev.DragEvent
    ;(targetWindow as unknown as Record<string, unknown>).DragEvent = prev.windowDragEvent
    g.requestAnimationFrame = prev.requestAnimationFrame
    g.cancelAnimationFrame = prev.cancelAnimationFrame
    if (typeof Element !== 'undefined' && !hadScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        configurable: true,
        writable: true,
        value: prevScrollIntoView,
      })
    }
    if (targetNavigator && !hadMediaDevices) {
      Object.defineProperty(targetNavigator, 'mediaDevices', {
        configurable: true,
        writable: true,
        value: prevMediaDevices,
      })
    }
    Object.defineProperty(targetWindow, 'matchMedia', {
      writable: true,
      configurable: true,
      value: prev.matchMedia,
    })
  }
}

export function setReducedMotion(enabled: boolean): void {
  reducedMotionEnabled = enabled
  act(() => {
    notifyMediaQueryListeners((q) => q.includes('prefers-reduced-motion'))
  })
}

export function setColorScheme(scheme: 'light' | 'dark'): void {
  prefersDarkScheme = scheme === 'dark'
  act(() => {
    notifyMediaQueryListeners((q) => q.includes('prefers-color-scheme'))
  })
}

export function setTheme(theme: 'light' | 'dark'): void {
  ensureDomEnvironment()
  document.documentElement.setAttribute('data-theme', theme)
}

export interface MountedComponent {
  container: HTMLDivElement
  rerender: (next: ReactElement) => Promise<void>
  unmount: () => Promise<void>
  getByRole: (role: string, name?: string | RegExp) => HTMLElement
  queryByRole: (role: string, name?: string | RegExp) => HTMLElement | null
  getAllByRole: (role: string, name?: string | RegExp) => HTMLElement[]
  getByText: (text: string | RegExp) => HTMLElement
  queryByText: (text: string | RegExp) => HTMLElement | null
  getByLabelText: (label: string | RegExp) => HTMLElement
  queryByLabelText: (label: string | RegExp) => HTMLElement | null
}

const activeRoots = new Set<{ root: Root; container: HTMLDivElement }>()

function matchesText(actual: string | null | undefined, expected: string | RegExp): boolean {
  const value = (actual ?? '').trim()
  return typeof expected === 'string' ? value.includes(expected) : expected.test(value)
}

function getAccessibleName(el: HTMLElement): string {
  const ariaLabel = el.getAttribute('aria-label')
  if (ariaLabel && ariaLabel.trim().length > 0) return ariaLabel.trim()

  const labelledBy = el.getAttribute('aria-labelledby')
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => (id ? (el.ownerDocument.getElementById(id)?.textContent?.trim() ?? '') : ''))
      .filter(Boolean)
    if (parts.length > 0) return parts.join(' ')
  }

  const isLabellableControl =
    el.tagName === 'INPUT' ||
    el.tagName === 'SELECT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'BUTTON' ||
    el.tagName === 'METER' ||
    el.tagName === 'OUTPUT' ||
    el.tagName === 'PROGRESS'
  if (isLabellableControl) {
    if (el.id) {
      const labels = [...el.ownerDocument.querySelectorAll<HTMLLabelElement>('label[for]')]
      const matching = labels.filter((label) => label.getAttribute('for') === el.id)
      if (matching.length > 0) {
        const text = matching
          .map((label) => (label.textContent ?? '').trim())
          .filter(Boolean)
          .join(' ')
        if (text.length > 0) return text
      }
    }
    const wrappingLabel = el.closest('label')
    if (wrappingLabel) {
      const text = (wrappingLabel.textContent ?? '').trim()
      if (text.length > 0) return text
    }
  }

  return (el.textContent ?? '').trim()
}

function findElementsByRole(container: HTMLElement, role: string, name?: string | RegExp): HTMLElement[] {
  const implicitSelectors: Record<string, string> = {
    button: 'button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"]',
    checkbox: 'input[type="checkbox"]:not([role]), [role="checkbox"]',
    combobox: 'select:not([multiple]), [role="combobox"]',
    dialog: 'dialog, [role="dialog"]',
    group: '[role="group"]',
    heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
    img: 'img, [role="img"]',
    link: 'a[href], [role="link"]',
    list: 'ul, ol, [role="list"]',
    listbox: 'select[multiple], [role="listbox"]',
    listitem: 'li, [role="listitem"]',
    main: 'main, [role="main"]',
    navigation: 'nav, [role="navigation"]',
    option: 'option, [role="option"]',
    progressbar: 'progress, [role="progressbar"]',
    radio: 'input[type="radio"]:not([role]), [role="radio"]',
    region: 'section[aria-label], section[aria-labelledby], [role="region"]',
    slider: 'input[type="range"], [role="slider"]',
    status: '[role="status"]',
    switch: 'input[type="checkbox"][role="switch"], [role="switch"]',
    tab: '[role="tab"]',
    tablist: '[role="tablist"]',
    textbox:
      'input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], input[type="tel"], input[type="password"], textarea, [role="textbox"]',
  }
  const selector = implicitSelectors[role] ?? `[role="${role}"]`
  const candidates = [...container.querySelectorAll<HTMLElement>(selector)].filter((el) => {
    const explicit = el.getAttribute('role')
    return explicit === null || explicit === role
  })
  if (!name) return candidates
  return candidates.filter((el) => matchesText(getAccessibleName(el), name))
}

function findElementByText(container: HTMLElement, text: string | RegExp): HTMLElement | null {
  const all = [...container.querySelectorAll<HTMLElement>('*')]
  return (
    all.find(
      (el) =>
        matchesText(el.textContent, text) && ![...el.children].some((child) => matchesText(child.textContent, text)),
    ) ?? null
  )
}

export async function mountComponent(element: ReactElement): Promise<MountedComponent> {
  ensureDomEnvironment()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const entry = { root, container }
  activeRoots.add(entry)

  await act(async () => {
    root.render(element)
  })

  const unmount = async () => {
    if (!activeRoots.has(entry)) return
    activeRoots.delete(entry)
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }

  return {
    container,
    rerender: async (next: ReactElement) => {
      await act(async () => {
        root.render(next)
      })
    },
    unmount,
    getAllByRole: (role: string, name?: string | RegExp) => findElementsByRole(container, role, name),
    queryByRole: (role: string, name?: string | RegExp) => findElementsByRole(container, role, name)[0] ?? null,
    getByRole: (role: string, name?: string | RegExp) => {
      const found = findElementsByRole(container, role, name)[0]
      if (!found) {
        throw new Error(`Element with role="${role}"${name ? ` and name="${String(name)}"` : ''} not found`)
      }
      return found
    },
    queryByText: (text: string | RegExp) => findElementByText(container, text),
    getByText: (text: string | RegExp) => {
      const found = findElementByText(container, text)
      if (!found) {
        throw new Error(`Element containing text "${String(text)}" not found`)
      }
      return found
    },
    queryByLabelText: (label: string | RegExp) => {
      const all = [
        ...container.querySelectorAll<HTMLElement>('[aria-label], [aria-labelledby], input, select, textarea, button'),
      ]
      return all.find((el) => matchesText(getAccessibleName(el), label)) ?? null
    },
    getByLabelText: (label: string | RegExp) => {
      const all = [
        ...container.querySelectorAll<HTMLElement>('[aria-label], [aria-labelledby], input, select, textarea, button'),
      ]
      const found = all.find((el) => matchesText(getAccessibleName(el), label))
      if (!found) {
        throw new Error(`Element with label "${String(label)}" not found`)
      }
      return found
    },
  }
}

export async function cleanupDomHarness(): Promise<void> {
  clearPendingAnimationFrames()
  for (const entry of [...activeRoots]) {
    activeRoots.delete(entry)
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()
  }
  if (createdJsdom) {
    createdJsdom.window.close()
    createdJsdom = null
    const g = globalThis as unknown as Record<string, unknown>
    for (let i = populatedGlobalKeys.length - 1; i >= 0; i--) {
      const entry = populatedGlobalKeys[i]
      if (entry.hadOwn) {
        g[entry.key] = entry.prevValue
      } else {
        delete g[entry.key]
      }
    }
    populatedGlobalKeys.length = 0
  }
}

export async function clickElement(el: Element): Promise<void> {
  await act(async () => {
    if (el instanceof HTMLElement) {
      el.click()
    } else {
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
    }
  })
}

export async function pointerEnter(el: Element): Promise<void> {
  await act(async () => {
    const EventCtor = typeof window.PointerEvent !== 'undefined' ? window.PointerEvent : window.MouseEvent
    el.dispatchEvent(new EventCtor('pointerover', { bubbles: true }))
    el.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }))
    el.dispatchEvent(new EventCtor('pointerenter', { bubbles: false }))
    el.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: false }))
  })
}

export async function pointerMove(el: Element, coords: { clientX?: number; clientY?: number } = {}): Promise<void> {
  await act(async () => {
    const EventCtor = typeof window.PointerEvent !== 'undefined' ? window.PointerEvent : window.MouseEvent
    el.dispatchEvent(
      new EventCtor('pointermove', {
        bubbles: true,
        clientX: coords.clientX ?? 0,
        clientY: coords.clientY ?? 0,
      }),
    )
    el.dispatchEvent(
      new window.MouseEvent('mousemove', {
        bubbles: true,
        clientX: coords.clientX ?? 0,
        clientY: coords.clientY ?? 0,
      }),
    )
  })
}

export async function pointerLeave(el: Element): Promise<void> {
  await act(async () => {
    const EventCtor = typeof window.PointerEvent !== 'undefined' ? window.PointerEvent : window.MouseEvent
    el.dispatchEvent(new EventCtor('pointerout', { bubbles: true }))
    el.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true }))
    el.dispatchEvent(new EventCtor('pointerleave', { bubbles: false }))
    el.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: false }))
  })
}

export async function keyDown(
  target: Element | Document | Window,
  key: string,
  options: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      }),
    )
  })
}

export async function dragAndDrop(source: Element, target: Element, files: File[] = []): Promise<void> {
  const dataTransfer = new PolyfillDataTransfer()
  for (const file of files) {
    dataTransfer.files.push(file)
  }

  const makeDragEvent = (type: string): Event => {
    const evt = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(evt, 'dataTransfer', {
      value: dataTransfer,
      enumerable: true,
      configurable: true,
    })
    return evt
  }

  await act(async () => {
    source.dispatchEvent(makeDragEvent('dragstart'))
    target.dispatchEvent(makeDragEvent('dragenter'))
    target.dispatchEvent(makeDragEvent('dragover'))
    target.dispatchEvent(makeDragEvent('drop'))
    source.dispatchEvent(makeDragEvent('dragend'))
  })
}

export function createDefaultStudioStateFixture(): StudioState {
  return {
    recordings: [],
    playlist: [],
    idleSource: { type: 'webcam' },
    playback: {
      currentId: null,
      positionMs: 0,
      status: 'idle',
      playedIds: [],
    },
    output: {
      cameraOn: false,
      micOn: false,
      monitor: true,
      mirror: false,
      avSyncMs: 0,
      content: 'raw',
      resolution: {
        width: STUDIO_DEFAULT_WIDTH,
        height: STUDIO_DEFAULT_HEIGHT,
        fps: STUDIO_DEFAULT_FPS,
      },
      webcamDeviceId: null,
      micDeviceId: null,
      clipVolume: 1,
      micVolume: 1,
    },
    setup: {
      steps: {
        driver: false,
        permissions: false,
        tested: false,
      },
      skipped: false,
      os: 'linux',
    },
    ui: {
      mode: 'edit',
      hudExpanded: false,
    },
  }
}

export interface ElectronAPIStubController {
  api: Record<string, unknown>
  settings: Map<string, unknown>
  dispatchedActions: StudioAction[]
  getStudioState: () => StudioState
  setStudioState: (next: StudioState) => void
  emitStateDiff: (diff: StudioStateDiff) => void
  emitClockSync: (clock: StudioClockSnapshot) => void
  emitMicLevel: (meter: StudioMicLevel) => void
  emitStatusChange: (status: Record<string, unknown>) => void
  emitTrayAction: (action: string) => void
  emitPreviewFrame: (dataUrl: string) => void
  reset: () => void
}

let activeController: ElectronAPIStubController | null = null

export function installElectronAPIStub(overrides: Record<string, unknown> = {}): ElectronAPIStubController {
  ensureDomEnvironment()

  const settings = new Map<string, unknown>()
  const dispatchedActions: StudioAction[] = []
  let studioState: StudioState = createDefaultStudioStateFixture()
  let featureFlags: FeatureFlags = { virtualStudioV2: false }

  const stateDiffListeners = new Set<(diff: StudioStateDiff) => void>()
  const clockSyncListeners = new Set<(clock: StudioClockSnapshot) => void>()
  const micLevelListeners = new Set<(meter: StudioMicLevel) => void>()
  const statusListeners = new Set<(status: Record<string, unknown>) => void>()
  const trayListeners = new Set<(action: string) => void>()
  const previewFrameListeners = new Set<(dataUrl: string) => void>()

  const subscribe = <T>(set: Set<(payload: T) => void>, cb: (payload: T) => void) => {
    set.add(cb)
    return () => {
      set.delete(cb)
    }
  }

  const studioV2: StudioV2Bridge = {
    getState: async () => structuredClone(studioState),
    dispatch: async (action: StudioAction) => {
      dispatchedActions.push(action)
      if (action.type === 'session/hydrate') {
        studioState = structuredClone(action.state)
      } else if (action.type === 'ui/set-mode') {
        studioState = { ...studioState, ui: { ...studioState.ui, mode: action.mode } }
      } else if (action.type === 'ui/set-hud-expanded') {
        studioState = { ...studioState, ui: { ...studioState.ui, hudExpanded: action.expanded } }
      }
      return structuredClone(studioState)
    },
    onStateDiff: (cb) => subscribe(stateDiffListeners, cb),
    onClockSync: (cb) => subscribe(clockSyncListeners, cb),
    onMicLevel: (cb) => subscribe(micLevelListeners, cb),
    getLoopbackUrls: async (): Promise<StudioLoopbackUrls> => ({
      previewUrl: 'http://127.0.0.1:0/preview.mjpg?token=stub',
      hudUrl: 'http://127.0.0.1:0/hud.mjpg?token=stub',
    }),
    importMedia: async (filePaths = []): Promise<MediaIngestResult[]> =>
      filePaths.map((sourcePath) => ({ ok: false, sourcePath, error: 'Stub importMedia not overridden' })),
    locateMedia: async (_recordingId: string): Promise<Recording | null> => null,
    startStudioRecording: async () => {},
    setHudExpanded: async (expanded: boolean) => {
      studioState = { ...studioState, ui: { ...studioState.ui, hudExpanded: expanded } }
    },
    checkDrivers: async (): Promise<DriverAuditStatus> => ({
      os: 'linux',
      cameraDriverInstalled: false,
      micDriverInstalled: false,
    }),
    installDriver: async (): Promise<DriverInstallResult> => ({ success: false, error: 'Stub driver install' }),
    verifySetupStep: async (step: StudioSetupStep): Promise<StudioSetupState> => {
      studioState = {
        ...studioState,
        setup: {
          ...studioState.setup,
          steps: { ...studioState.setup.steps, [step]: true },
        },
      }
      return structuredClone(studioState.setup)
    },
    getFeatureFlags: async () => ({ ...featureFlags }),
    setFeatureFlag: async (key, value) => {
      featureFlags = { ...featureFlags, [key]: value }
      return { ...featureFlags }
    },
  }

  const defaultWindowControlsConfig = (): WindowControlsConfig => {
    const isMac = process.platform === 'darwin'
    const buttons: WindowControlsConfig['buttons'] = isMac
      ? ['close', 'minimize', 'maximize']
      : ['minimize', 'maximize', 'close']
    return {
      platform: process.platform,
      desktopEnvironment: 'unknown',
      distro: null,
      variant: isMac ? 'macos' : process.platform === 'win32' ? 'windows' : 'generic',
      placement: isMac ? 'left' : 'right',
      buttons,
      leftButtons: isMac ? buttons : [],
      rightButtons: isMac ? [] : buttons,
      appearance: 'dark',
      rawLayout: null,
      themeName: null,
      iconTheme: null,
    }
  }

  const baseAPI: Record<string, unknown> = {
    // --- Recording ---
    startRecording: async () => ({ canceled: true, filePath: undefined }),
    stopRecording: () => {},
    loadVideoFromFile: async () => ({ canceled: true, filePath: undefined }),

    // --- Interface zoom ---
    zoomIn: async () => 1,
    zoomOut: async () => 1,
    zoomReset: async () => 1,
    getZoomFactor: async () => 1,

    showRecorderWindow: () => {},
    requestClipRecording: () => {},
    getCursorScale: async () => 1,
    setCursorScale: () => {},

    // --- System Audio Loopback & Renderer Screen Capture ---
    enableLoopbackAudio: async () => {},
    disableLoopbackAudio: async () => {},
    writeSystemAudioChunk: async () => 0,
    notifySystemAudioStopped: async () => {},
    onStopSystemAudio: () => () => {},
    getScreenSources: async () => [],
    writeScreenVideoChunk: async () => 0,
    notifyScreenCaptureStopped: async () => {},
    onStopScreenCapture: () => () => {},

    getDisplays: async () => [],
    setRecorderWindowSize: () => {},
    getDshowDevices: async () => ({ video: [], audio: [] }),
    onRecordingStarted: () => () => {},
    onCursorClicksOff: () => () => {},
    onCursorClicksHint: () => () => {},
    onRecordingFinished: () => () => {},
    onTriggerStart: () => () => {},
    onReleaseWebcamRequest: () => () => {},
    sendWebcamReleasedConfirmation: () => {},

    // --- Editor window ---
    onProjectOpen: () => () => {},
    onRecordingClipRecorded: () => () => {},
    onRecordingRippleInserted: () => () => {},
    reorderRecordings: async () => ({ screenVideoPath: '', metadataPath: '', addedDuration: 0 }),

    // --- Project files (.dthat) ---
    saveProject: async () => ({ canceled: true }),
    saveProjectAs: async () => ({ canceled: true }),
    saveProjectCopy: async () => ({ canceled: true }),
    renameProject: async () => ({ ok: false }),
    openProjectFile: async () => ({ canceled: true }),
    setProjectDirty: () => {},
    onBeforeReplace: () => () => {},
    settleBeforeReplace: () => {},
    onPerformSave: () => () => {},
    settlePerformSave: () => {},
    promptOpenProject: async () => ({ opened: false }),
    getRecoveryInfo: async () => ({ exists: false, modifiedAt: null }),
    openRecoveryCopy: async () => ({ canceled: true }),
    discardRecoveryCopy: async () => ({ removed: false }),
    onProjectApply: () => () => {},
    onMenuCommand: () => () => {},
    readFile: async () => '',

    // --- Export & Cloud ---
    startExport: async () => {},
    cancelExport: () => {},
    cloudStatus: async () => ({ configured: false }),
    setCloudConsent: async () => ({ ok: true }),
    cloudFallback: async () => ({ ok: false }),
    cloudRetry: async () => ({ ok: false }),
    cancelCloudRetry: () => {},
    getCloudCapabilities: async () => ({ capabilities: null, error: null }),
    getActiveCloudJob: async () => null,
    resumeCloudWatch: async () => ({ ok: false }),
    forgetCloudJob: async () => ({ forgotten: true }),
    getExportCapabilities: async () => ({ libx265: false, hevcEncoders: [] }),
    getEntitlement: async () => ({ pro: false, credits: 0 }),

    // --- License, credits, devices & purchases ---
    getLicenseSummary: async () => ({ plan: null, balance: 0, devices: [] }),
    activateLicense: async () => ({ ok: false, code: 'stub', message: 'Stub' }),
    listLicenseDevices: async () => [],
    deactivateLicenseDevice: async () => ({ ok: false, message: 'Stub' }),
    startCheckout: async () => ({ ok: false, code: 'stub', message: 'Stub' }),
    getCheckoutStatus: async () => ({ pending: false, watching: false }),
    resumeCheckout: async () => ({ pending: false }),
    forgetCheckout: async () => ({ forgotten: true }),
    cancelCheckout: () => {},
    listProducts: async () => ({ products: null, error: null }),
    onCheckoutStatus: () => () => {},
    getExportPerfSamples: async () => [],
    onExportProgress: () => () => {},
    onExportComplete: () => () => {},

    // --- Cloud transcription ---
    transcribeStatus: async () => ({ configured: false, transcription: null, error: null }),
    startTranscription: async () => ({ ok: false, reason: 'failed', error: 'Stub' }),
    cancelTranscription: () => {},
    onTranscribeProgress: () => () => {},
    onTranscribeComplete: () => () => {},

    // --- Instant publishing ---
    publishStatus: async () => ({ configured: false, pro: false, publishing: null, error: null }),
    startPublish: async () => ({ ok: false, reason: 'failed', error: 'Stub' }),
    cancelPublish: () => {},
    probePublishFile: async () => ({ ok: false, error: 'Stub' }),
    getTempPublishPath: async () => '/tmp/demothat-stub-publish.mp4',
    saveTempPublishFile: async () => ({ ok: false, error: 'Stub' }),
    cleanupTempPublishFile: async () => {},
    listPublications: async () => ({ ok: true, publications: [] }),
    deletePublication: async () => ({ ok: false, error: 'Stub' }),
    publicationAnalytics: async () => ({ ok: false, error: 'Stub' }),
    onPublishProgress: () => () => {},
    onPublishComplete: () => () => {},

    // --- Audio tracks, dialogs, updates & diagnostics ---
    extractAudioTracks: async () => ({ tracks: [] }),
    openAudioFile: async () => ({ canceled: true }),
    openVideoFiles: async () => ({ canceled: true, files: [] }),
    detectSilence: async () => [],
    detectActivity: async () => [],
    showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
    showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
    checkScreenRecordingPermission: async () => 'granted',
    showItemInFolder: () => {},
    onUpdateAvailable: () => () => {},
    onUpdateProgress: () => () => {},
    onUpdateReady: () => () => {},
    installUpdate: () => {},
    openExternal: () => {},

    // --- Render Worker ---
    onRenderStart: () => () => {},
    rendererReady: () => {},
    sendFrameToMain: async () => ({ aborted: false }),
    finishRender: () => {},

    // --- Presets & Settings ---
    loadPresets: async () => ({}),
    savePresets: async () => ({ success: true }),
    getSetting: async <T = unknown>(key: string): Promise<T | undefined> => settings.get(key) as T | undefined,
    setSetting: (key: string, value: unknown): void => {
      settings.set(key, value)
    },
    getPath: async (name: string): Promise<string> => `/tmp/demothat-stub-${name}`,
    getCursorThemes: async () => [],
    loadCursorTheme: async () => null,
    mapCursorNameToIDC: async (name: string) => name,

    // --- Window Controls & Platform ---
    minimizeWindow: () => {},
    maximizeWindow: () => {},
    closeWindow: () => {},
    recorderClickThrough: () => {},
    windowIsMaximized: async () => false,
    onWindowStateChange: () => () => {},
    getWindowControlsConfig: async () => defaultWindowControlsConfig(),
    onWindowControlsChange: () => () => {},
    setWindowTheme: () => {},
    updateTitleBarOverlay: () => {},
    getVersion: async () => '0.0.0-e2e',
    getPlatform: async (): Promise<NodeJS.Platform> => process.platform,
    getSessionInfo: async () => ({
      platform: process.platform,
      wayland: false,
      x11: process.platform === 'linux',
      desktop: 'unknown',
    }),
    getVideoFrame: async () => '',
    videoHasAudio: async () => false,
    logDiagnostic: () => {},
    captureDiagnostic: async () => null,
    gpuDiagnostic: async () => null,

    // --- AI Assistant (Ed) ---
    aiChat: async () => ({ ok: true }),
    aiCancel: () => {},
    aiApproveTool: () => {},
    aiGetProviders: async () => [],
    onAIChunk: () => () => {},
    onAIExecuteTool: () => () => {},
    aiToolExecutionResult: () => {},
    virtualStudio: {
      getStatus: async () => ({
        cameraDriverInstalled: false,
        micDriverInstalled: false,
        isStreaming: false,
        isCameraActive: false,
        isMicActive: false,
        activeSource: 'webcam',
        webcamDeviceId: null,
        micDeviceId: null,
        isMicMuted: false,
        isPlaying: false,
        isLocalAudioMonitoringEnabled: true,
        localMonitoringVolume: 1,
        isMirrored: false,
        isMiniHudVisible: false,
        avSyncOffsetMs: 0,
      }),
      installDriver: async () => ({ success: false }),
      start: async () => ({ success: false }),
      stop: async () => ({ success: true }),
      pushFrame: () => {},
      pushAudio: () => {},
      triggerAction: async () => ({ success: true }),
      updateStatus: () => {},
      onStatusChange: (cb: (status: Record<string, unknown>) => void) => subscribe(statusListeners, cb),
      onTrayAction: (cb: (action: string) => void) => subscribe(trayListeners, cb),
      pushPreviewFrame: () => {},
      onPreviewFrame: (cb: (dataUrl: string) => void) => subscribe(previewFrameListeners, cb),
      showHud: () => {},
      hideHud: () => {},
      toggleHud: () => {},
    },
    studioV2,
  }

  const mergedAPI: Record<string, unknown> = {
    ...baseAPI,
    ...overrides,
  }

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: mergedAPI,
  })

  const controller: ElectronAPIStubController = {
    api: mergedAPI,
    settings,
    dispatchedActions,
    getStudioState: () => structuredClone(studioState),
    setStudioState: (next: StudioState) => {
      studioState = structuredClone(next)
    },
    emitStateDiff: (diff: StudioStateDiff) => {
      act(() => {
        for (const cb of stateDiffListeners) cb(diff)
      })
    },
    emitClockSync: (clock: StudioClockSnapshot) => {
      act(() => {
        for (const cb of clockSyncListeners) cb(clock)
      })
    },
    emitMicLevel: (meter: StudioMicLevel) => {
      act(() => {
        for (const cb of micLevelListeners) cb(meter)
      })
    },
    emitStatusChange: (status: Record<string, unknown>) => {
      act(() => {
        for (const cb of statusListeners) cb(status)
      })
    },
    emitTrayAction: (action: string) => {
      act(() => {
        for (const cb of trayListeners) cb(action)
      })
    },
    emitPreviewFrame: (dataUrl: string) => {
      act(() => {
        for (const cb of previewFrameListeners) cb(dataUrl)
      })
    },
    reset: () => {
      settings.clear()
      dispatchedActions.length = 0
      studioState = createDefaultStudioStateFixture()
      featureFlags = { virtualStudioV2: false }
      stateDiffListeners.clear()
      clockSyncListeners.clear()
      micLevelListeners.clear()
      statusListeners.clear()
      trayListeners.clear()
      previewFrameListeners.clear()
    },
  }

  activeController = controller
  return controller
}

export function resetElectronAPIStub(): void {
  activeController?.reset()
  activeController = null
  if (typeof window !== 'undefined') {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  }
}
