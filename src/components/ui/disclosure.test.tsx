// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Disclosure, DisclosureContent, DisclosureTrigger } from './disclosure'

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
})

describe('Disclosure', () => {
  it('toggles open state, aria-expanded, and inert/aria-hidden on content', () => {
    const el = render(
      <Disclosure>
        <DisclosureTrigger>Advanced</DisclosureTrigger>
        <DisclosureContent>
          <button type="button">Sync control</button>
        </DisclosureContent>
      </Disclosure>,
    )

    const trigger = el.querySelector('button[aria-expanded]') as HTMLButtonElement
    const content = el.querySelector('.accordion-content') as HTMLDivElement
    const inner = content.firstElementChild as HTMLDivElement

    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(content.getAttribute('data-state')).toBe('closed')
    expect(inner.getAttribute('aria-hidden')).toBe('true')
    expect(inner.hasAttribute('inert')).toBe(true)

    act(() => trigger.click())

    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(content.getAttribute('data-state')).toBe('open')
    expect(inner.getAttribute('aria-hidden')).toBe('false')
    expect(inner.hasAttribute('inert')).toBe(false)
  })

  it('supports controlled mode and prevents toggling when disabled', () => {
    const onOpenChange = vi.fn()
    const el = render(
      <Disclosure open={false} onOpenChange={onOpenChange} disabled>
        <DisclosureTrigger>Advanced</DisclosureTrigger>
        <DisclosureContent>
          <span>Body</span>
        </DisclosureContent>
      </Disclosure>,
    )

    const trigger = el.querySelector('button') as HTMLButtonElement
    expect(trigger.disabled).toBe(true)

    act(() => trigger.click())
    expect(onOpenChange).not.toHaveBeenCalled()

    act(() =>
      root!.render(
        <Disclosure open={false} onOpenChange={onOpenChange}>
          <DisclosureTrigger>Advanced</DisclosureTrigger>
          <DisclosureContent>
            <span>Body</span>
          </DisclosureContent>
        </Disclosure>,
      ),
    )

    act(() => trigger.click())
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })
})
