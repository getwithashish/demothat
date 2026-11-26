// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RollingNumber } from './rolling-number'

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

describe('RollingNumber', () => {
  it('updates only changed digits without recreating unchanged digit or symbol DOM nodes', () => {
    mockReducedMotion(false)
    const el = render(<RollingNumber value="0:12" align="left" />)

    const rollEl = el.querySelector('.roll') as HTMLSpanElement
    const srOnly = el.querySelector('.sr-only') as HTMLSpanElement
    expect(rollEl).not.toBeNull()
    expect(rollEl.className).toContain('!justify-start')
    expect(srOnly.textContent).toBe('0:12')

    const initialSlots = [...rollEl.children] as HTMLElement[]
    expect(initialSlots).toHaveLength(4)
    const zeroSlot = initialSlots[0]
    const colonSlot = initialSlots[1]
    const tensSlot = initialSlots[2]
    const onesSlot = initialSlots[3]
    const onesStrip = onesSlot.querySelector('.roll-strip') as HTMLElement
    expect(onesStrip.style.transform).toBe('translateY(-2.2em)')

    act(() => root!.render(<RollingNumber value="0:13" align="left" />))

    const nextSlots = [...rollEl.children] as HTMLElement[]
    expect(nextSlots[0]).toBe(zeroSlot)
    expect(nextSlots[1]).toBe(colonSlot)
    expect(nextSlots[2]).toBe(tensSlot)
    expect(nextSlots[3]).toBe(onesSlot)
    expect((nextSlots[3].querySelector('.roll-strip') as HTMLElement).style.transform).toBe(`translateY(${-3 * 1.1}em)`)
    expect(srOnly.textContent).toBe('0:13')
  })

  it('renders plain tabular-nums text without roll strips when prefers-reduced-motion is true', () => {
    mockReducedMotion(true)
    const el = render(<RollingNumber value="0:42" accessibleText="42 seconds" />)

    expect(el.querySelector('.roll-strip')).toBeNull()
    expect(el.textContent).toBe('0:42')
    const span = el.firstElementChild as HTMLSpanElement
    expect(span.className).toContain('tabular-nums')
    expect(span.getAttribute('aria-label')).toBe('42 seconds')
  })
})
