// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from './popover'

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

describe('Popover', () => {
  it('opens a portal dialog with ARIA wiring, closes on Escape and outside pointerdown, and restores focus', () => {
    const el = render(
      <div>
        <Popover>
          <PopoverTrigger asChild>
            <button type="button">Idle loop</button>
          </PopoverTrigger>
          <PopoverContent variant="warning" aria-label="Idle sound warning">
            <p>Clip has sound</p>
            <PopoverClose asChild>
              <button type="button">Mute this loop</button>
            </PopoverClose>
          </PopoverContent>
        </Popover>
        <button type="button" data-outside>
          Outside
        </button>
      </div>,
    )

    const trigger = el.querySelector('button') as HTMLButtonElement
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    act(() => trigger.click())

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLDivElement
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('data-variant')).toBe('warning')
    expect(dialog.className).toContain('border-warning')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(trigger.getAttribute('aria-controls')).toBe(dialog.id)

    // Clicking inside dialog keeps it open
    act(() => {
      dialog.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    // Escape closes and returns focus to trigger
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Re-open and close via outside pointerdown
    act(() => trigger.click())
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    const outside = el.querySelector('[data-outside]') as HTMLButtonElement
    act(() => {
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it('supports controlled open state and flips placement when clipped by viewport', () => {
    const onOpenChange = vi.fn()
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 200 })
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 320 })

    const el = render(
      <Popover open onOpenChange={onOpenChange}>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent side="bottom" align="end">
          <PopoverClose>Close</PopoverClose>
        </PopoverContent>
      </Popover>,
    )

    const trigger = el.querySelector('button') as HTMLButtonElement
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 260,
      right: 300,
      top: 160,
      bottom: 190,
      width: 40,
      height: 30,
      x: 260,
      y: 160,
      toJSON: () => ({}),
    })

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLDivElement
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 180,
      top: 0,
      bottom: 100,
      width: 180,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    expect(dialog.getAttribute('data-side')).toBe('top')
    expect(parseFloat(dialog.style.top)).toBeGreaterThanOrEqual(8)
    expect(parseFloat(dialog.style.left)).toBeGreaterThanOrEqual(8)

    const closeBtn = dialog.querySelector('button') as HTMLButtonElement
    act(() => closeBtn.click())
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('stops Escape propagation so nested popovers do not dismiss outer window Escape surfaces', () => {
    const windowEscape = vi.fn()
    window.addEventListener('keydown', windowEscape)

    try {
      const el = render(
        <Popover>
          <PopoverTrigger>Open</PopoverTrigger>
          <PopoverContent>
            <button type="button">Action</button>
          </PopoverContent>
        </Popover>,
      )

      const trigger = el.querySelector('button') as HTMLButtonElement
      act(() => trigger.click())
      const dialog = document.body.querySelector('[role="dialog"]') as HTMLDivElement
      expect(dialog).not.toBeNull()

      act(() => {
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })

      expect(document.body.querySelector('[role="dialog"]')).toBeNull()
      expect(windowEscape).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', windowEscape)
    }
  })
})
