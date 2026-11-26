// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fly, morphClose, morphOpen, prefersReducedMotion } from './morph-surface'

function mockReducedMotion(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

describe('morph-surface reduced motion', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('detects prefers-reduced-motion accurately', () => {
    mockReducedMotion(false)
    expect(prefersReducedMotion()).toBe(false)

    mockReducedMotion(true)
    expect(prefersReducedMotion()).toBe(true)
  })

  it('completes fly instantly without rAF when reduced motion is enabled or duration <= 0', async () => {
    mockReducedMotion(true)
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

    const el = document.createElement('div')
    document.body.appendChild(el)
    const onStep = vi.fn()

    const ok = await fly(
      el,
      () => ({ l: 0, t: 0, w: 40, h: 20 }),
      () => ({ l: 100, t: 80, w: 400, h: 300 }),
      640,
      (t) => t,
      6,
      14,
      (e) => e,
      onStep,
    )

    expect(ok).toBe(true)
    expect(rafSpy).not.toHaveBeenCalled()
    expect(onStep).toHaveBeenCalledWith(1, 1)
    expect(el.style.left).toBe('100px')
    expect(el.style.top).toBe('80px')
    expect(el.style.width).toBe('400px')
    expect(el.style.height).toBe('300px')
    expect(el.style.borderRadius).toBe('14px')
    expect(el.style.opacity).toBe('1')
  })

  it('completes morphOpen cleanly without rAF or morph-skin under reduced motion', async () => {
    mockReducedMotion(true)
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

    const triggerEl = document.createElement('button')
    const surfaceEl = document.createElement('div')
    surfaceEl.style.display = 'none'
    surfaceEl.style.opacity = '0'
    surfaceEl.style.pointerEvents = 'none'
    document.body.append(triggerEl, surfaceEl)

    const restore = await morphOpen({ surfaceEl, triggerEl, duration: 640 })

    expect(rafSpy).not.toHaveBeenCalled()
    expect(surfaceEl.querySelector('.morph-skin')).toBeNull()
    expect(triggerEl.style.opacity).toBe('')
    expect(triggerEl.style.pointerEvents).toBe('')
    expect(surfaceEl.style.display).toBe('')
    expect(surfaceEl.style.opacity).toBe('')
    expect(surfaceEl.style.pointerEvents).toBe('')
    expect(typeof restore).toBe('function')
    restore()
  })

  it('completes morphClose cleanly, hides surface, restores trigger, and invokes onComplete under reduced motion', async () => {
    mockReducedMotion(true)
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

    const triggerEl = document.createElement('button')
    triggerEl.style.opacity = '0'
    triggerEl.style.pointerEvents = 'none'
    const surfaceEl = document.createElement('div')
    document.body.append(triggerEl, surfaceEl)

    const onComplete = vi.fn()
    await morphClose({ surfaceEl, triggerEl, duration: 480, onComplete })

    expect(rafSpy).not.toHaveBeenCalled()
    expect(surfaceEl.querySelector('.morph-skin')).toBeNull()
    expect(triggerEl.style.opacity).toBe('')
    expect(triggerEl.style.pointerEvents).toBe('')
    expect(surfaceEl.style.display).toBe('none')
    expect(surfaceEl.style.opacity).toBe('0')
    expect(surfaceEl.style.pointerEvents).toBe('none')
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('aborts morphClose hiding, cancels its WAAPI animations, and skips onComplete when interrupted by morphOpen', async () => {
    mockReducedMotion(false)
    let nowMs = 0
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    const flushRaf = async (stepMs: number) => {
      const pending = rafQueue.splice(0, rafQueue.length)
      nowMs += stepMs
      for (const cb of pending) cb(nowMs)
      await Promise.resolve()
    }

    const triggerEl = document.createElement('button')
    const surfaceEl = document.createElement('div')
    const childEl = document.createElement('span')
    surfaceEl.appendChild(childEl)
    document.body.append(triggerEl, surfaceEl)

    const cancelSpies: Array<ReturnType<typeof vi.fn>> = []
    const attachAnimateSpy = (el: HTMLElement) => {
      el.animate = vi.fn().mockImplementation(() => {
        const cancel = vi.fn()
        cancelSpies.push(cancel)
        return { cancel } as unknown as Animation
      })
    }
    attachAnimateSpy(surfaceEl)
    attachAnimateSpy(childEl)
    const origPrepend = surfaceEl.prepend.bind(surfaceEl)
    surfaceEl.prepend = (...nodes: Array<string | Node>) => {
      origPrepend(...nodes)
      nodes.forEach((n) => {
        if (n instanceof HTMLElement) attachAnimateSpy(n)
      })
    }

    const onComplete = vi.fn()
    const closePromise = morphClose({ surfaceEl, triggerEl, duration: 400, onComplete })

    await flushRaf(100)
    expect(cancelSpies.length).toBeGreaterThanOrEqual(2)

    const openPromise = morphOpen({ surfaceEl, triggerEl, duration: 400 })
    // morphClose WAAPI animations (skin + children) must have been cancelled by morphOpen
    expect(cancelSpies.some((fn) => fn.mock.calls.length > 0)).toBe(true)

    for (let i = 0; i < 6; i++) {
      await flushRaf(100)
    }

    await closePromise
    await openPromise

    expect(onComplete).not.toHaveBeenCalled()
    expect(surfaceEl.style.display).not.toBe('none')
    expect(surfaceEl.style.position).toBe('')
    expect(childEl.style.width).toBe('')
  })

  it('thaws frozen surface and child styles when morphOpen is interrupted by reduced-motion/instant morphClose', async () => {
    mockReducedMotion(false)
    let nowMs = 0
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    const triggerEl = document.createElement('button')
    const surfaceEl = document.createElement('div')
    const childEl = document.createElement('div')
    surfaceEl.appendChild(childEl)
    document.body.append(triggerEl, surfaceEl)

    vi.spyOn(surfaceEl, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 100,
      right: 500,
      bottom: 400,
      width: 400,
      height: 300,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    })

    const openPromise = morphOpen({ surfaceEl, triggerEl, duration: 400 })
    expect(surfaceEl.style.position).toBe('fixed')
    expect(childEl.style.width).toBe('400px')

    await morphClose({ surfaceEl, triggerEl, duration: 0 })
    nowMs += 16
    rafQueue.splice(0, rafQueue.length).forEach((cb) => cb(nowMs))
    await openPromise

    expect(surfaceEl.style.position).toBe('')
    expect(childEl.style.width).toBe('')
    expect(childEl.style.minWidth).toBe('')
    expect(childEl.style.flex).toBe('')
    expect(surfaceEl.style.display).toBe('none')

    await morphOpen({ surfaceEl, triggerEl, duration: 0 })
    expect(surfaceEl.style.position).toBe('')
    expect(surfaceEl.style.display).toBe('')
    expect(childEl.style.width).toBe('')
  })

  it('reopens a morphClose-hidden surface cleanly with animated morphOpen and measures real non-zero geometry', async () => {
    mockReducedMotion(false)
    let nowMs = 0
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    const flushRaf = async (stepMs: number) => {
      const pending = rafQueue.splice(0, rafQueue.length)
      nowMs += stepMs
      for (const cb of pending) cb(nowMs)
      await Promise.resolve()
    }

    const triggerEl = document.createElement('button')
    const surfaceEl = document.createElement('div')
    const childEl = document.createElement('div')
    surfaceEl.appendChild(childEl)
    document.body.append(triggerEl, surfaceEl)

    vi.spyOn(triggerEl, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      top: 10,
      right: 90,
      bottom: 42,
      width: 80,
      height: 32,
      x: 10,
      y: 10,
      toJSON: () => ({}),
    })

    // Simulate Chromium returning 0x0 while display: none and real geometry when visible
    vi.spyOn(surfaceEl, 'getBoundingClientRect').mockImplementation(() => {
      if (surfaceEl.style.display === 'none') {
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }
      }
      return { left: 100, top: 80, right: 500, bottom: 380, width: 400, height: 300, x: 100, y: 80, toJSON: () => ({}) }
    })

    const onCloseComplete = vi.fn()
    const closePromise = morphClose({ surfaceEl, triggerEl, duration: 400, onComplete: onCloseComplete })
    for (let i = 0; i < 6; i++) {
      await flushRaf(100)
    }
    await closePromise

    expect(onCloseComplete).toHaveBeenCalledTimes(1)
    expect(surfaceEl.style.display).toBe('none')
    expect(surfaceEl.style.opacity).toBe('0')
    expect(surfaceEl.style.pointerEvents).toBe('none')
    expect(surfaceEl.querySelector('.morph-skin')).toBeNull()

    const openPromise = morphOpen({ surfaceEl, triggerEl, duration: 400 })
    // Must clear display: none before measuring rc(el) and freezing child width to real 400px
    expect(childEl.style.width).toBe('400px')

    for (let i = 0; i < 6; i++) {
      await flushRaf(100)
    }
    const restore = await openPromise
    restore()

    expect(surfaceEl.style.display).toBe('')
    expect(surfaceEl.style.pointerEvents).toBe('')
    expect(surfaceEl.style.opacity).toBe('')
    expect(surfaceEl.style.position).toBe('')
    expect(childEl.style.width).toBe('')
    expect(surfaceEl.querySelector('.morph-skin')).toBeNull()
  })
})
