import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { cn } from '../../lib/utils'

export interface ConfettiOverlayProps {
  trigger: number | boolean
  origin?: { x: number; y: number }
  particleCount?: number
  colors?: string[]
  onComplete?: () => void
  className?: string
}

interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  size: number
  rotation: number
  vr: number
  alpha: number
  decay: number
  color: string
}

const TOKEN_NAMES = ['--sa-accent', '--sa-success', '--sa-warning', '--sa-danger', '--sa-text'] as const

function resolveThemePalette(customColors?: string[]): string[] {
  if (customColors && customColors.length > 0) {
    return customColors.filter((c) => c.trim().length > 0)
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return []
  }
  const styles = window.getComputedStyle(document.documentElement)
  const resolved: string[] = []
  for (const token of TOKEN_NAMES) {
    const val = styles.getPropertyValue(token).trim()
    if (val) {
      resolved.push(val)
    }
  }
  return resolved
}

export const ConfettiOverlay: React.FC<ConfettiOverlayProps> = ({
  trigger,
  origin,
  particleCount = 96,
  colors,
  onComplete,
  className,
}) => {
  const reduced = useReducedMotion()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [burstId, setBurstId] = useState(0)
  const active = burstId > 0
  const prevTriggerRef = useRef<number | boolean>(false)
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete
  const colorsRef = useRef(colors)
  colorsRef.current = colors
  const originRef = useRef(origin)
  originRef.current = origin
  const countRef = useRef(particleCount)
  countRef.current = particleCount

  useEffect(() => {
    const isTruthy = Boolean(trigger)
    const changed = trigger !== prevTriggerRef.current
    prevTriggerRef.current = trigger

    if (!isTruthy || !changed) return

    if (reduced) {
      setBurstId(0)
      onCompleteRef.current?.()
      return
    }

    const palette = resolveThemePalette(colorsRef.current)
    if (palette.length === 0) {
      setBurstId(0)
      onCompleteRef.current?.()
      return
    }

    setBurstId((id) => id + 1)
  }, [trigger, reduced])

  useEffect(() => {
    if (burstId === 0 || reduced) return

    const canvas = canvasRef.current
    if (!canvas) return

    const ctx = canvas.getContext('2d')
    if (!ctx) {
      setBurstId(0)
      onCompleteRef.current?.()
      return
    }

    const palette = resolveThemePalette(colorsRef.current)
    if (palette.length === 0) {
      setBurstId(0)
      onCompleteRef.current?.()
      return
    }

    const width = window.innerWidth || 800
    const height = window.innerHeight || 600
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const ox = (originRef.current?.x ?? 0.5) * width
    const oy = (originRef.current?.y ?? 0.32) * height
    const total = Math.max(1, countRef.current)

    const particles: Particle[] = Array.from({ length: total }, (_, index) => {
      const angle = Math.random() * Math.PI * 1.4 - Math.PI * 1.2
      const speed = 3.5 + Math.random() * 8.5
      return {
        x: ox + (Math.random() - 0.5) * 40,
        y: oy + (Math.random() - 0.5) * 20,
        vx: Math.cos(angle) * speed + (Math.random() - 0.5) * 3,
        vy: Math.sin(angle) * speed - Math.random() * 2,
        size: 4 + Math.random() * 4,
        rotation: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 0.25,
        alpha: 1,
        decay: 0.011 + Math.random() * 0.01,
        color: palette[index % palette.length],
      }
    })

    let rafId = 0
    let cancelled = false

    const tick = () => {
      if (cancelled) return
      ctx.clearRect(0, 0, width, height)

      let alive = 0
      for (const p of particles) {
        if (p.alpha <= 0) continue
        p.vx *= 0.985
        p.vy += 0.24
        p.x += p.vx
        p.y += p.vy
        p.rotation += p.vr
        p.alpha = Math.max(0, p.alpha - p.decay)

        if (p.alpha <= 0) continue
        alive += 1

        ctx.save()
        ctx.globalAlpha = p.alpha
        ctx.translate(p.x, p.y)
        ctx.rotate(p.rotation)
        ctx.fillStyle = p.color
        ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size * 0.6)
        ctx.restore()
      }

      if (alive > 0) {
        rafId = window.requestAnimationFrame(tick)
      } else {
        ctx.clearRect(0, 0, width, height)
        setBurstId(0)
        onCompleteRef.current?.()
      }
    }

    rafId = window.requestAnimationFrame(tick)

    return () => {
      cancelled = true
      if (rafId) {
        window.cancelAnimationFrame(rafId)
      }
      ctx.clearRect(0, 0, width, height)
    }
  }, [burstId, reduced])

  if (!active || reduced) {
    return null
  }

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={cn('pointer-events-none fixed inset-0 z-[350] h-full w-full', className)}
    />
  )
}

ConfettiOverlay.displayName = 'ConfettiOverlay'
