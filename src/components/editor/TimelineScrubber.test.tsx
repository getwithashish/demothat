// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ProgressFill } from '../ui/progress-fill'
import { TimelineScrubber } from './TimelineScrubber'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement | null = null
let root: Root | null = null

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

describe('TimelineScrubber (scaleX) & ProgressFill', () => {
  it('renders fill bar using GPU-composited transform: scaleX(...) instead of width percentage', () => {
    const el = render(<TimelineScrubber min={0} max={100} value={50} />)
    const slider = el.querySelector('[role="slider"]') as HTMLDivElement
    const fill = slider.firstElementChild as HTMLDivElement
    const thumb = slider.children[1] as HTMLDivElement

    expect(slider.getAttribute('aria-valuenow')).toBe('50')
    expect(fill.className).toContain('w-full')
    expect(fill.className).toContain('origin-left')
    expect(fill.style.transform).toBe('scaleX(0.5)')
    expect(fill.style.width).toBe('')
    expect(thumb.style.left).toBe('50%')
  })

  it('updates scaleX on pointer drag and keyboard navigation', () => {
    const onChange = vi.fn()
    const el = render(<TimelineScrubber min={0} max={100} value={20} onChange={onChange} />)
    const slider = el.querySelector('[role="slider"]') as HTMLDivElement
    const fill = slider.firstElementChild as HTMLDivElement
    const wrapper = slider.parentElement as HTMLDivElement

    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 200,
      bottom: 4,
      width: 200,
      height: 4,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    act(() => {
      wrapper.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 150 }))
    })
    expect(fill.style.transform).toBe('scaleX(0.75)')
    expect(onChange).toHaveBeenCalledWith(75)

    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
    })

    act(() => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    expect(onChange).toHaveBeenCalledWith(100)
  })

  it('disables pointer and keyboard interaction when disabled', () => {
    const onChange = vi.fn()
    const el = render(<TimelineScrubber min={0} max={100} value={25} disabled onChange={onChange} />)
    const slider = el.querySelector('[role="slider"]') as HTMLDivElement
    const wrapper = slider.parentElement as HTMLDivElement

    expect(slider.getAttribute('aria-disabled')).toBe('true')
    expect(slider.tabIndex).toBe(-1)

    act(() => {
      wrapper.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }))
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('ProgressFill clamps declarative progress and exposes barRef for imperative scaleX updates', () => {
    const barRef = createRef<HTMLDivElement>()
    const el = render(<ProgressFill progress={1.4} showTrack barRef={barRef} aria-label="Clip progress" />)
    const track = el.firstElementChild as HTMLDivElement
    const bar = barRef.current!

    expect(track.getAttribute('aria-label')).toBe('Clip progress')
    expect(track.className).toContain('bg-ctl')
    expect(bar.style.transform).toBe('scaleX(1)')

    act(() => root!.render(<ProgressFill progress={-0.3} barRef={barRef} />))
    expect(bar.style.transform).toBe('scaleX(0)')

    act(() => {
      bar.style.transform = 'scaleX(0.42)'
    })
    expect(bar.style.transform).toBe('scaleX(0.42)')
  })

  it('sanitizes non-finite value/min/max and inverted min > max without emitting NaN', () => {
    const el = render(<TimelineScrubber min={0} max={10} value={Number.NaN} />)
    const slider = el.querySelector('[role="slider"]') as HTMLDivElement
    const fill = slider.firstElementChild as HTMLDivElement
    const thumb = slider.children[1] as HTMLDivElement

    expect(slider.getAttribute('aria-valuenow')).toBe('0')
    expect(fill.style.transform).toBe('scaleX(0)')
    expect(thumb.style.left).toBe('0%')

    act(() => root!.render(<TimelineScrubber min={10} max={5} value={Number.POSITIVE_INFINITY} />))
    expect(slider.getAttribute('aria-valuemin')).toBe('10')
    expect(slider.getAttribute('aria-valuemax')).toBe('10')
    expect(slider.getAttribute('aria-valuenow')).toBe('10')
    expect(fill.style.transform).toBe('scaleX(0)')
    expect(thumb.style.left).toBe('0%')
  })
})
