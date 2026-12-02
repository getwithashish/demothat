import * as React from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { X } from 'tabler-icons-react'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { cn } from '../../lib/utils'
import { ICON_STROKE } from './icons'

export interface StatusPillProps {
  open: boolean
  message: React.ReactNode
  icon?: React.ReactNode
  actionLabel?: string
  onAction?: () => void
  onDismiss: () => void
  durationMs?: number
  dismissLabel?: string
  instanceKey?: string | number
  className?: string
}

export const StatusPill: React.FC<StatusPillProps> = ({
  open,
  message,
  icon,
  actionLabel,
  onAction,
  onDismiss,
  durationMs = 10000,
  dismissLabel = 'Dismiss',
  instanceKey,
  className,
}) => {
  const reduced = useReducedMotion()
  const [isHovered, setIsHovered] = useState(false)
  const [isFocusedWithin, setIsFocusedWithin] = useState(false)
  const [cycleId, setCycleId] = useState(0)

  const remainingMsRef = useRef(durationMs)
  const resetSeqRef = useRef(0)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss

  const isPaused = isHovered || isFocusedWithin

  useLayoutEffect(() => {
    resetSeqRef.current += 1
    if (!open) {
      setIsHovered(false)
      setIsFocusedWithin(false)
      remainingMsRef.current = durationMs
      return
    }
    remainingMsRef.current = durationMs
    setCycleId((c) => c + 1)
  }, [open, instanceKey, durationMs])

  useEffect(() => {
    if (!open || !Number.isFinite(durationMs) || durationMs <= 0 || isPaused) {
      return
    }

    const effectSeq = resetSeqRef.current
    const delay = Math.max(0, remainingMsRef.current)
    const startedAt = Date.now()
    let fired = false
    const timer = window.setTimeout(() => {
      fired = true
      remainingMsRef.current = 0
      onDismissRef.current()
    }, delay)

    return () => {
      window.clearTimeout(timer)
      if (fired || resetSeqRef.current !== effectSeq) {
        return
      }
      const elapsed = Date.now() - startedAt
      remainingMsRef.current = Math.max(0, remainingMsRef.current - elapsed)
    }
  }, [open, isPaused, durationMs, instanceKey, cycleId])

  const handleMouseEnter = useCallback(() => setIsHovered(true), [])
  const handleMouseLeave = useCallback(() => setIsHovered(false), [])

  const handleFocus = useCallback(() => setIsFocusedWithin(true), [])
  const handleBlur = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsFocusedWithin(false)
    }
  }, [])

  return (
    <div className="pointer-events-none fixed bottom-5 left-1/2 z-[300] -translate-x-1/2">
      <AnimatePresence>
        {open && (
          <motion.div
            key="status-pill"
            role="status"
            aria-live="polite"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.96 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.97 }}
            transition={reduced ? { duration: 0 } : { duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onFocus={handleFocus}
            onBlur={handleBlur}
            className={cn(
              'pointer-events-auto relative flex max-w-[calc(100vw-2rem)] items-center gap-2.5 overflow-hidden rounded-full border border-line bg-panel px-3.5 py-2 text-ui text-fg shadow-[var(--sa-popover-shadow)]',
              className,
            )}
          >
            {icon ? <span className="shrink-0 text-muted">{icon}</span> : null}
            <span className="min-w-0 truncate">{message}</span>
            {actionLabel && onAction ? (
              <button
                type="button"
                onClick={onAction}
                className="shrink-0 rounded-full bg-ctl px-2.5 py-1 text-sm font-medium text-fg transition-colors hover:bg-ctl-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                {actionLabel}
              </button>
            ) : null}
            <button
              type="button"
              aria-label={dismissLabel}
              onClick={onDismiss}
              className="shrink-0 rounded-full p-0.5 text-muted transition-colors hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <X size={14} strokeWidth={ICON_STROKE} />
            </button>
            {Number.isFinite(durationMs) && durationMs > 0 && (
              <span
                key={`${cycleId}-${durationMs}`}
                aria-hidden="true"
                className="animate-countdown pointer-events-none absolute right-4 bottom-0 left-4 h-[2px] origin-left bg-muted/50"
                style={{
                  animationDuration: `${durationMs}ms`,
                  animationPlayState: isPaused ? 'paused' : 'running',
                }}
              />
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

StatusPill.displayName = 'StatusPill'
