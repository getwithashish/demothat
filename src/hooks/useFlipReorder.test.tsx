// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useFlipReorder } from './useFlipReorder'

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

function FlipList({ items, tops, skipId }: { items: string[]; tops: Record<string, number>; skipId?: string | null }) {
  const { registerItem, announcement, announceMove, liveRegionProps } = useFlipReorder({
    orderKey: items.join(','),
    skipId,
    durationMs: 350,
  })

  return (
    <div>
      <button type="button" onClick={() => announceMove('Clip A', 1, items.length)}>
        Announce
      </button>
      <div {...liveRegionProps}>{announcement}</div>
      {items.map((id) => (
        <div
          key={id}
          data-id={id}
          ref={(el) => {
            if (el) {
              el.getBoundingClientRect = () =>
                ({
                  top: tops[id] ?? 0,
                  left: 0,
                  right: 100,
                  bottom: (tops[id] ?? 0) + 40,
                  width: 100,
                  height: 40,
                  x: 0,
                  y: tops[id] ?? 0,
                  toJSON: () => ({}),
                }) as DOMRect
            }
            registerItem(id)(el)
          }}
        >
          {id}
        </div>
      ))}
    </div>
  )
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

describe('useFlipReorder', () => {
  it('applies golden-ease transform transition on reorder, skips skipId, and announces moves', () => {
    mockReducedMotion(false)
    const el = render(<FlipList items={['a', 'b']} tops={{ a: 0, b: 50 }} skipId="a" />)

    act(() => root!.render(<FlipList items={['b', 'a']} tops={{ b: 0, a: 50 }} skipId="a" />))

    const itemA = el.querySelector('[data-id="a"]') as HTMLDivElement
    const itemB = el.querySelector('[data-id="b"]') as HTMLDivElement

    expect(itemA.style.transition).toBe('')
    expect(itemB.style.transition).toBe('transform 350ms var(--ease-golden)')
    expect(itemB.style.transform).toBe('')

    act(() => {
      el.querySelector('button')!.click()
    })
    const live = el.querySelector('[role="status"]') as HTMLDivElement
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toBe('Moved Clip A to position 2 of 2')
  })

  it('skips transform animations when prefers-reduced-motion is true', () => {
    mockReducedMotion(true)
    const el = render(<FlipList items={['a', 'b']} tops={{ a: 0, b: 50 }} />)

    act(() => root!.render(<FlipList items={['b', 'a']} tops={{ b: 0, a: 50 }} />))

    const itemA = el.querySelector('[data-id="a"]') as HTMLDivElement
    const itemB = el.querySelector('[data-id="b"]') as HTMLDivElement
    expect(itemA.style.transition).toBe('')
    expect(itemB.style.transition).toBe('')
  })

  it('cleans up prior transitionend listener and timer before starting a new FLIP transition on rapid reorder', () => {
    vi.useFakeTimers()
    mockReducedMotion(false)
    const el = render(<FlipList items={['a', 'b']} tops={{ a: 0, b: 50 }} />)

    const itemB = el.querySelector('[data-id="b"]') as HTMLDivElement
    const addListenerSpy = vi.spyOn(itemB, 'addEventListener')
    const removeListenerSpy = vi.spyOn(itemB, 'removeEventListener')

    act(() => root!.render(<FlipList items={['b', 'a']} tops={{ b: 0, a: 50 }} />))
    expect(addListenerSpy).toHaveBeenCalledTimes(1)
    const firstHandler = addListenerSpy.mock.calls[0][1]

    // Second rapid reorder before 350ms elapses must invoke prior cleanup and remove firstHandler
    act(() => root!.render(<FlipList items={['a', 'b']} tops={{ a: 0, b: 50 }} />))
    expect(removeListenerSpy).toHaveBeenCalledWith('transitionend', firstHandler)
    expect(addListenerSpy).toHaveBeenCalledTimes(2)

    vi.useRealTimers()
  })

  it('does not restart mid-flight sibling FLIP transitions when skipId resets to null without an orderKey change', () => {
    vi.useFakeTimers()
    mockReducedMotion(false)

    const tops: Record<string, number> = { a: 0, b: 50 }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const id = this.dataset.id ?? ''
      const top = tops[id] ?? 0
      return {
        top,
        left: 0,
        right: 100,
        bottom: top + 40,
        width: 100,
        height: 40,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect
    })

    function StableFlipList({ items, skipId }: { items: string[]; skipId?: string | null }) {
      const { registerItem } = useFlipReorder({
        orderKey: items.join(','),
        skipId,
        durationMs: 350,
      })

      return (
        <div>
          {items.map((id) => (
            <div key={id} data-id={id} ref={registerItem(id)}>
              {id}
            </div>
          ))}
        </div>
      )
    }

    const el = render(<StableFlipList items={['a', 'b']} skipId="a" />)
    const itemB = el.querySelector('[data-id="b"]') as HTMLDivElement
    const addListenerSpy = vi.spyOn(itemB, 'addEventListener')
    const removeListenerSpy = vi.spyOn(itemB, 'removeEventListener')

    tops.b = 0
    tops.a = 50
    act(() => root!.render(<StableFlipList items={['b', 'a']} skipId="a" />))

    expect(addListenerSpy).toHaveBeenCalledTimes(1)
    expect(itemB.style.transition).toBe('transform 350ms var(--ease-golden)')
    expect(itemB.style.transform).toBe('')

    // +100ms into flight: browser getBoundingClientRect reflects interpolated transform (0 + 20 = 20px)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    tops.b = 20

    // Releasing drag sets skipId back to null while orderKey stays 'b,a'
    act(() => root!.render(<StableFlipList items={['b', 'a']} skipId={null} />))

    expect(addListenerSpy).toHaveBeenCalledTimes(1)
    expect(removeListenerSpy).not.toHaveBeenCalled()
    expect(itemB.style.transition).toBe('transform 350ms var(--ease-golden)')
    expect(itemB.style.transform).toBe('')

    // Fallback cleanup completes cleanly at 400ms total (100ms + 300ms)
    act(() => {
      vi.advanceTimersByTime(299)
    })
    expect(removeListenerSpy).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(removeListenerSpy).toHaveBeenCalledTimes(1)
    expect(itemB.style.transition).toBe('')
    expect(itemB.style.transform).toBe('')

    vi.useRealTimers()
  })
})
