import * as React from 'react'
import { cn } from '../../lib/utils'

export interface ProgressFillProps {
  progress?: number
  barRef?: React.Ref<HTMLDivElement>
  showTrack?: boolean
  className?: string
  barClassName?: string
  'aria-label'?: string
}

export const ProgressFill: React.FC<ProgressFillProps> = ({
  progress,
  barRef,
  showTrack = false,
  className,
  barClassName,
  'aria-label': ariaLabel,
}) => {
  const clamped = progress !== undefined && Number.isFinite(progress) ? Math.min(Math.max(progress, 0), 1) : undefined

  return (
    <div
      aria-label={ariaLabel}
      className={cn('relative h-[3px] w-full overflow-hidden rounded-full', showTrack && 'bg-ctl', className)}
    >
      <div
        ref={barRef}
        className={cn('h-full w-full origin-left bg-accent will-change-transform', barClassName)}
        style={clamped !== undefined ? { transform: `scaleX(${clamped})` } : undefined}
      />
    </div>
  )
}

ProgressFill.displayName = 'ProgressFill'
