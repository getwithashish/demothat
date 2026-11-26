import * as React from 'react'
import { createPortal } from 'react-dom'
import { Slot } from '@radix-ui/react-slot'
import { cn } from '../../lib/utils'

interface PopoverContextValue {
  open: boolean
  setOpen: (next: boolean) => void
  triggerRef: React.MutableRefObject<HTMLElement | null>
  contentId: string
  returnFocusOnClose: boolean
}

const PopoverContext = React.createContext<PopoverContextValue | null>(null)

function usePopoverContext(componentName: string): PopoverContextValue {
  const ctx = React.useContext(PopoverContext)
  if (!ctx) {
    throw new Error(`${componentName} must be used within a <Popover>`)
  }
  return ctx
}

function composeRefs<T>(...refs: Array<React.Ref<T> | undefined>): React.RefCallback<T> {
  return (node: T) => {
    for (const ref of refs) {
      if (!ref) continue
      if (typeof ref === 'function') {
        ref(node)
      } else {
        ;(ref as React.MutableRefObject<T | null>).current = node
      }
    }
  }
}

export interface PopoverProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  returnFocusOnClose?: boolean
  children: React.ReactNode
}

export const Popover: React.FC<PopoverProps> = ({
  open,
  defaultOpen = false,
  onOpenChange,
  returnFocusOnClose = true,
  children,
}) => {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const triggerRef = React.useRef<HTMLElement | null>(null)
  const contentId = React.useId()
  const isOpen = open !== undefined ? open : uncontrolledOpen

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (open === undefined) {
        setUncontrolledOpen(next)
      }
      onOpenChange?.(next)
    },
    [open, onOpenChange],
  )

  const value = React.useMemo<PopoverContextValue>(
    () => ({
      open: isOpen,
      setOpen,
      triggerRef,
      contentId,
      returnFocusOnClose,
    }),
    [isOpen, setOpen, contentId, returnFocusOnClose],
  )

  return <PopoverContext.Provider value={value}>{children}</PopoverContext.Provider>
}

Popover.displayName = 'Popover'

export interface PopoverTriggerProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  asChild?: boolean
}

export const PopoverTrigger = React.forwardRef<HTMLButtonElement, PopoverTriggerProps>(
  ({ asChild = false, onClick, type, ...props }, ref) => {
    const { open, setOpen, triggerRef, contentId } = usePopoverContext('PopoverTrigger')
    const Comp = asChild ? Slot : 'button'

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      onClick?.(e)
      if (!e.defaultPrevented) {
        setOpen(!open)
      }
    }

    return (
      <Comp
        ref={composeRefs(triggerRef as React.MutableRefObject<HTMLButtonElement | null>, ref)}
        type={asChild ? undefined : (type ?? 'button')}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? contentId : undefined}
        data-state={open ? 'open' : 'closed'}
        onClick={handleClick}
        {...props}
      />
    )
  },
)

PopoverTrigger.displayName = 'PopoverTrigger'

export interface PopoverCloseProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  asChild?: boolean
}

export const PopoverClose = React.forwardRef<HTMLButtonElement, PopoverCloseProps>(
  ({ asChild = false, onClick, type, ...props }, ref) => {
    const { setOpen, triggerRef, returnFocusOnClose } = usePopoverContext('PopoverClose')
    const Comp = asChild ? Slot : 'button'

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      onClick?.(e)
      if (!e.defaultPrevented) {
        setOpen(false)
        if (returnFocusOnClose) {
          requestAnimationFrame(() => triggerRef.current?.focus())
        }
      }
    }

    return <Comp ref={ref} type={asChild ? undefined : (type ?? 'button')} onClick={handleClick} {...props} />
  },
)

PopoverClose.displayName = 'PopoverClose'

export interface PopoverContentProps extends React.HTMLAttributes<HTMLDivElement> {
  side?: 'bottom' | 'top'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  variant?: 'default' | 'warning'
  anchorRef?: React.RefObject<HTMLElement | null>
  onEscapeKeyDown?: (event: KeyboardEvent) => void
  onInteractOutside?: (event: PointerEvent) => void
}

const VIEWPORT_MARGIN = 8

function findFocusableElement(root: HTMLElement): HTMLElement | null {
  const autoFocus = root.querySelector<HTMLElement>('[autofocus]')
  if (autoFocus && !autoFocus.hasAttribute('disabled')) return autoFocus

  const focusables = root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )
  return focusables[0] ?? null
}

export const PopoverContent = React.forwardRef<HTMLDivElement, PopoverContentProps>(
  (
    {
      side = 'bottom',
      align = 'end',
      sideOffset = 8,
      variant = 'default',
      anchorRef,
      onEscapeKeyDown,
      onInteractOutside,
      className,
      style,
      children,
      ...props
    },
    ref,
  ) => {
    const { open, setOpen, triggerRef, contentId, returnFocusOnClose } = usePopoverContext('PopoverContent')
    const contentRef = React.useRef<HTMLDivElement | null>(null)
    const [coords, setCoords] = React.useState<{ top: number; left: number; placedSide: 'bottom' | 'top' }>({
      top: 0,
      left: 0,
      placedSide: side,
    })

    const updatePosition = React.useCallback(() => {
      const anchorEl = anchorRef?.current ?? triggerRef.current
      const contentEl = contentRef.current
      if (!anchorEl || !contentEl) return

      const anchorRect = anchorEl.getBoundingClientRect()
      const contentRect = contentEl.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight

      const contentW = contentRect.width || contentEl.offsetWidth || 240
      const contentH = contentRect.height || contentEl.offsetHeight || 120

      let placedSide: 'bottom' | 'top' = side
      const fitsBottom = anchorRect.bottom + sideOffset + contentH <= vh - VIEWPORT_MARGIN
      const fitsTop = anchorRect.top - sideOffset - contentH >= VIEWPORT_MARGIN

      if (side === 'bottom' && !fitsBottom && fitsTop) {
        placedSide = 'top'
      } else if (side === 'top' && !fitsTop && fitsBottom) {
        placedSide = 'bottom'
      }

      const rawTop = placedSide === 'bottom' ? anchorRect.bottom + sideOffset : anchorRect.top - sideOffset - contentH
      const maxTop = Math.max(VIEWPORT_MARGIN, vh - contentH - VIEWPORT_MARGIN)
      const top = Math.min(Math.max(rawTop, VIEWPORT_MARGIN), maxTop)

      let rawLeft = anchorRect.left
      if (align === 'center') {
        rawLeft = anchorRect.left + (anchorRect.width - contentW) / 2
      } else if (align === 'end') {
        rawLeft = anchorRect.right - contentW
      }
      const maxLeft = Math.max(VIEWPORT_MARGIN, vw - contentW - VIEWPORT_MARGIN)
      const left = Math.min(Math.max(rawLeft, VIEWPORT_MARGIN), maxLeft)

      setCoords({ top, left, placedSide })
    }, [anchorRef, triggerRef, side, align, sideOffset])

    React.useLayoutEffect(() => {
      if (!open) return
      updatePosition()

      window.addEventListener('resize', updatePosition)
      window.addEventListener('scroll', updatePosition, true)
      return () => {
        window.removeEventListener('resize', updatePosition)
        window.removeEventListener('scroll', updatePosition, true)
      }
    }, [open, updatePosition])

    React.useEffect(() => {
      if (!open) return
      const contentEl = contentRef.current
      if (contentEl) {
        const target = findFocusableElement(contentEl) ?? contentEl
        if (!contentEl.contains(document.activeElement)) {
          target.focus()
        }
      }
    }, [open])

    React.useEffect(() => {
      if (!open) return

      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return
        onEscapeKeyDown?.(e)
        if (!e.defaultPrevented) {
          e.preventDefault()
          e.stopPropagation()
          setOpen(false)
          if (returnFocusOnClose) {
            triggerRef.current?.focus()
          }
        }
      }

      const handlePointerDown = (e: PointerEvent) => {
        const targetNode = e.target as Node | null
        if (!targetNode) return
        if (contentRef.current?.contains(targetNode)) return
        if (triggerRef.current?.contains(targetNode)) return
        if (anchorRef?.current?.contains(targetNode)) return

        onInteractOutside?.(e)
        if (!e.defaultPrevented) {
          setOpen(false)
        }
      }

      document.addEventListener('keydown', handleKeyDown)
      document.addEventListener('pointerdown', handlePointerDown, true)
      return () => {
        document.removeEventListener('keydown', handleKeyDown)
        document.removeEventListener('pointerdown', handlePointerDown, true)
      }
    }, [open, setOpen, triggerRef, anchorRef, returnFocusOnClose, onEscapeKeyDown, onInteractOutside])

    if (!open || typeof document === 'undefined') {
      return null
    }

    return createPortal(
      <div
        ref={composeRefs(contentRef, ref)}
        id={contentId}
        role="dialog"
        tabIndex={-1}
        data-state="open"
        data-side={coords.placedSide}
        data-variant={variant}
        style={{
          position: 'fixed',
          top: `${coords.top}px`,
          left: `${coords.left}px`,
          ...style,
        }}
        className={cn(
          'animate-menu-in z-[300] rounded-ctl border bg-panel p-3 text-ui text-fg shadow-[var(--sa-popover-shadow)] outline-none',
          variant === 'warning' ? 'border-warning' : 'border-line',
          className,
        )}
        {...props}
      >
        {children}
      </div>,
      document.body,
    )
  },
)

PopoverContent.displayName = 'PopoverContent'
