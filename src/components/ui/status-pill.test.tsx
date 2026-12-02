// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { StatusPill } from './status-pill'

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
  vi.useRealTimers()
  act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  vi.restoreAllMocks()
})

describe('StatusPill', () => {
  it('renders single role=status pill, auto-dismisses after 10s, and pauses on hover and focus-within', () => {
    vi.useFakeTimers()
    mockReducedMotion(false)
    const onDismiss = vi.fn()
    const onAction = vi.fn()

    const el = render(
      <StatusPill
        open
        message="Your audience can't hear you while a recording plays"
        actionLabel="Pause recording"
        onAction={onAction}
        onDismiss={onDismiss}
      />,
    )

    const pill = el.querySelector('[role="status"]') as HTMLDivElement
    expect(pill).not.toBeNull()
    expect(pill.textContent).toContain("Your audience can't hear you while a recording plays")

    const bar = pill.querySelector('.animate-countdown') as HTMLSpanElement
    expect(bar.style.animationPlayState).toBe('running')
    expect(bar.style.animationDuration).toBe('10000ms')

    // Advance 4s, then hover (pauses timer and CSS bar)
    act(() => {
      vi.advanceTimersByTime(4000)
      pill.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(bar.style.animationPlayState).toBe('paused')

    act(() => {
      vi.advanceTimersByTime(12000)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    // Focus inside, then mouseout -> still paused because of focus-within
    const actionBtn = pill.querySelector('button') as HTMLButtonElement
    act(() => {
      actionBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      pill.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
    })
    expect(bar.style.animationPlayState).toBe('paused')

    act(() => {
      vi.advanceTimersByTime(10000)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    // Blur out -> resumes remaining 6000ms
    act(() => {
      actionBtn.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
    })
    expect(bar.style.animationPlayState).toBe('running')

    act(() => {
      vi.advanceTimersByTime(5999)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)

    act(() => {
      actionBtn.click()
    })
    expect(onAction).toHaveBeenCalledTimes(1)
  })

  it('auto-dismisses reliably under prefers-reduced-motion and supports manual dismiss', () => {
    vi.useFakeTimers()
    mockReducedMotion(true)
    const onDismiss = vi.fn()

    const el = render(
      <StatusPill open message="Your audience can't hear you" onDismiss={onDismiss} durationMs={10000} />,
    )

    const dismissBtn = el.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement
    act(() => dismissBtn.click())
    expect(onDismiss).toHaveBeenCalledTimes(1)

    act(() => root!.render(<StatusPill open instanceKey={2} message="Notice 2" onDismiss={onDismiss} />))
    act(() => {
      vi.advanceTimersByTime(10000)
    })
    expect(onDismiss).toHaveBeenCalledTimes(2)
  })

  it('resets full durationMs when instanceKey or durationMs changes while open', () => {
    vi.useFakeTimers()
    mockReducedMotion(false)
    const onDismiss = vi.fn()

    render(<StatusPill open instanceKey={1} durationMs={10000} message="First notice" onDismiss={onDismiss} />)

    act(() => {
      vi.advanceTimersByTime(4000)
    })

    // Changing instanceKey while open must grant a full fresh 10000ms, not 10000 - 4000 = 6000ms
    act(() => {
      root!.render(<StatusPill open instanceKey={2} durationMs={10000} message="Second notice" onDismiss={onDismiss} />)
    })

    act(() => {
      vi.advanceTimersByTime(6000)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(3999)
    })
    expect(onDismiss).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // Changing durationMs while open also grants the full new durationMs
    act(() => {
      root!.render(<StatusPill open instanceKey={2} durationMs={5000} message="Third notice" onDismiss={onDismiss} />)
    })

    act(() => {
      vi.advanceTimersByTime(4999)
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(onDismiss).toHaveBeenCalledTimes(2)
  })
})
