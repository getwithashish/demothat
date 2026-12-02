import * as React from 'react'
import { useLayoutEffect, useRef } from 'react'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { roll } from '../../lib/roll'
import { cn } from '../../lib/utils'

export interface RollingNumberProps {
  value: string | number
  className?: string
  accessibleText?: string | false
  align?: 'left' | 'right'
  'aria-live'?: 'off' | 'polite'
}

interface RollContainerElement extends HTMLSpanElement {
  _c?: unknown
}

export const RollingNumber: React.FC<RollingNumberProps> = ({
  value,
  className,
  accessibleText,
  align = 'right',
  'aria-live': ariaLive = 'off',
}) => {
  const reduced = useReducedMotion()
  const rollRef = useRef<RollContainerElement>(null)
  const str = String(value)

  useLayoutEffect(() => {
    const el = rollRef.current
    if (!el) return
    if (reduced) {
      delete el._c
      el.replaceChildren()
      return
    }
    roll(el, str)
  }, [reduced, str])

  if (reduced) {
    return (
      <span
        className={cn('inline-block tabular-nums', className)}
        aria-live={ariaLive}
        aria-label={typeof accessibleText === 'string' ? accessibleText : undefined}
      >
        {str}
      </span>
    )
  }

  return (
    <span className="inline-flex items-center">
      <span ref={rollRef} className={cn('roll', align === 'left' && '!justify-start', className)} aria-hidden="true" />
      {accessibleText !== false && (
        <span className="sr-only" aria-live={ariaLive}>
          {accessibleText ?? str}
        </span>
      )}
    </span>
  )
}

RollingNumber.displayName = 'RollingNumber'
