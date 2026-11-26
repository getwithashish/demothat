// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ConfettiOverlay } from './confetti-overlay'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement | null = null
let root: Root | null = null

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

function render(node: React.ReactElement): HTMLDivElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(node))
  return container
}

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  vi.restoreAllMocks()
})

describe('ConfettiOverlay', () => {
  it('renders nothing when inactive or when prefers-reduced-motion is enabled', () => {
    mockReducedMotion(false)
    const el = render(<ConfettiOverlay trigger={0} colors={['currentColor']} />)
    expect(el.querySelector('canvas')).toBeNull()

    act(() => root!.unmount())
    container?.remove()

    mockReducedMotion(true)
    const onComplete = vi.fn()
    const el2 = render(<ConfettiOverlay trigger={1} colors={['currentColor']} onComplete={onComplete} />)
    expect(el2.querySelector('canvas')).toBeNull()
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('mounts canvas burst from CSS theme tokens and cancels rAF on unmount', () => {
    mockReducedMotion(false)
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(42)
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      getPropertyValue: (name: string) => (name === '--sa-accent' ? 'CanvasText' : ''),
    } as CSSStyleDeclaration)

    const ctxMock = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      fillRect: vi.fn(),
      globalAlpha: 1,
      fillStyle: '',
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctxMock as unknown as CanvasRenderingContext2D)

    const el = render(<ConfettiOverlay trigger={false} />)
    expect(el.querySelector('canvas')).toBeNull()

    act(() => root!.render(<ConfettiOverlay trigger={true} particleCount={12} />))

    const canvas = el.querySelector('canvas') as HTMLCanvasElement
    expect(canvas).not.toBeNull()
    expect(canvas.getAttribute('aria-hidden')).toBe('true')
    expect(canvas.className).toContain('pointer-events-none')
    expect(rafSpy).toHaveBeenCalled()

    act(() => root!.unmount())
    root = null
    expect(cancelSpy).toHaveBeenCalledWith(42)
  })

  it('restarts the burst cleanly when trigger increments while already active', () => {
    mockReducedMotion(false)
    let nextId = 100
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => ++nextId)
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const ctxMock = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      fillRect: vi.fn(),
      globalAlpha: 1,
      fillStyle: '',
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctxMock as unknown as CanvasRenderingContext2D)

    render(<ConfettiOverlay trigger={3} colors={['currentColor']} />)
    expect(rafSpy).toHaveBeenCalledTimes(1)

    act(() => root!.render(<ConfettiOverlay trigger={4} colors={['currentColor']} />))
    expect(cancelSpy).toHaveBeenCalledWith(101)
    expect(rafSpy).toHaveBeenCalledTimes(2)
  })
})
