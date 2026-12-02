import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useReducedMotion } from './useReducedMotion'

export interface UseFlipReorderOptions {
  orderKey: string
  skipId?: string | null
  durationMs?: number
}

export interface UseFlipReorderResult {
  registerItem: (id: string) => (el: HTMLElement | null) => void
  capture: () => void
  announcement: string
  announceMove: (itemLabel: string, toIndex: number, total: number) => void
  announce: (message: string) => void
  liveRegionProps: {
    role: 'status'
    'aria-live': 'polite'
    'aria-atomic': true
    className: 'sr-only'
  }
}

export function useFlipReorder({
  orderKey,
  skipId = null,
  durationMs = 350,
}: UseFlipReorderOptions): UseFlipReorderResult {
  const reduced = useReducedMotion()
  const elementsRef = useRef<Map<string, HTMLElement>>(new Map())
  const refCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map())
  const prevRectsRef = useRef<Map<string, number>>(new Map())
  const cleanupsRef = useRef<Map<string, () => void>>(new Map())
  const skipIdRef = useRef<string | null>(skipId)
  const prevOrderKeyRef = useRef<string | null>(null)
  const [announcement, setAnnouncement] = useState('')

  const registerItem = useCallback((id: string) => {
    const existing = refCallbacksRef.current.get(id)
    if (existing) return existing

    const cb = (el: HTMLElement | null) => {
      if (el) {
        elementsRef.current.set(id, el)
      } else {
        elementsRef.current.delete(id)
        cleanupsRef.current.get(id)?.()
        cleanupsRef.current.delete(id)
      }
    }
    refCallbacksRef.current.set(id, cb)
    return cb
  }, [])

  useEffect(() => {
    const cleanups = cleanupsRef.current
    return () => {
      cleanups.forEach((cleanup) => cleanup())
      cleanups.clear()
    }
  }, [])

  const capture = useCallback(() => {
    const next = new Map<string, number>()
    elementsRef.current.forEach((el, id) => {
      next.set(id, el.getBoundingClientRect().top)
    })
    prevRectsRef.current = next
  }, [])

  useLayoutEffect(() => {
    skipIdRef.current = skipId
    if (skipId !== null) {
      cleanupsRef.current.get(skipId)?.()
    }
  }, [skipId])

  useLayoutEffect(() => {
    if (reduced) {
      cleanupsRef.current.forEach((cleanup) => cleanup())
      cleanupsRef.current.clear()
    }
    if (prevOrderKeyRef.current === orderKey) {
      return
    }
    prevOrderKeyRef.current = orderKey

    const nextRects = new Map<string, number>()
    elementsRef.current.forEach((el, id) => {
      nextRects.set(id, el.getBoundingClientRect().top)
    })

    if (!reduced && prevRectsRef.current.size > 0) {
      const currentSkipId = skipIdRef.current
      elementsRef.current.forEach((el, id) => {
        if (currentSkipId !== null && id === currentSkipId) {
          cleanupsRef.current.get(id)?.()
          return
        }
        const prevTop = prevRectsRef.current.get(id)
        const nextTop = nextRects.get(id)
        if (prevTop === undefined || nextTop === undefined) return

        const delta = prevTop - nextTop
        if (Math.abs(delta) < 0.5) return

        cleanupsRef.current.get(id)?.()

        el.style.transition = 'none'
        el.style.transform = `translateY(${delta}px)`
        void el.getBoundingClientRect()

        el.style.transition = `transform ${durationMs}ms var(--ease-golden)`
        el.style.transform = ''

        let fallbackTimer = 0
        const handleTransitionEnd = (e: TransitionEvent) => {
          if (e.target === el && e.propertyName === 'transform') {
            clearStyles()
          }
        }

        const clearStyles = () => {
          el.style.transition = ''
          el.style.transform = ''
          el.removeEventListener('transitionend', handleTransitionEnd)
          window.clearTimeout(fallbackTimer)
          if (cleanupsRef.current.get(id) === clearStyles) {
            cleanupsRef.current.delete(id)
          }
        }

        el.addEventListener('transitionend', handleTransitionEnd)
        fallbackTimer = window.setTimeout(clearStyles, durationMs + 50)
        cleanupsRef.current.set(id, clearStyles)
      })
    }

    prevRectsRef.current = nextRects
  }, [orderKey, durationMs, reduced])

  const announce = useCallback((message: string) => {
    setAnnouncement((prev) => (prev === message ? `${message}\u200B` : message))
  }, [])

  const announceMove = useCallback(
    (itemLabel: string, toIndex: number, total: number) => {
      announce(`Moved ${itemLabel} to position ${toIndex + 1} of ${total}`)
    },
    [announce],
  )

  const liveRegionProps = useMemo(
    () => ({
      role: 'status' as const,
      'aria-live': 'polite' as const,
      'aria-atomic': true as const,
      className: 'sr-only' as const,
    }),
    [],
  )

  return {
    registerItem,
    capture,
    announcement,
    announceMove,
    announce,
    liveRegionProps,
  }
}
