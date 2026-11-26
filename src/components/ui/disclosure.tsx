import * as React from 'react'
import * as CollapsiblePrimitive from '@radix-ui/react-collapsible'
import { ChevronDown } from 'tabler-icons-react'
import { cn } from '../../lib/utils'
import { ICON_STROKE } from './icons'

interface DisclosureContextValue {
  open: boolean
}

const DisclosureContext = React.createContext<DisclosureContextValue>({ open: false })

export interface DisclosureProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
  className?: string
  children: React.ReactNode
}

export const Disclosure: React.FC<DisclosureProps> = ({
  open,
  defaultOpen = false,
  onOpenChange,
  disabled = false,
  className,
  children,
}) => {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const isOpen = open !== undefined ? open : uncontrolledOpen

  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      if (open === undefined) {
        setUncontrolledOpen(next)
      }
      onOpenChange?.(next)
    },
    [open, onOpenChange],
  )

  return (
    <DisclosureContext.Provider value={{ open: isOpen }}>
      <CollapsiblePrimitive.Root
        open={isOpen}
        onOpenChange={handleOpenChange}
        disabled={disabled}
        className={className}
      >
        {children}
      </CollapsiblePrimitive.Root>
    </DisclosureContext.Provider>
  )
}

Disclosure.displayName = 'Disclosure'

export interface DisclosureTriggerProps extends React.ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Trigger> {
  showChevron?: boolean
}

export const DisclosureTrigger = React.forwardRef<
  React.ElementRef<typeof CollapsiblePrimitive.Trigger>,
  DisclosureTriggerProps
>(({ className, children, showChevron = true, ...props }, ref) => (
  <CollapsiblePrimitive.Trigger
    ref={ref}
    className={cn(
      'group flex w-full items-center justify-between gap-2 rounded-ctl px-2 py-1.5 text-left text-ui text-fg transition-colors',
      'hover:bg-ctl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
      'disabled:cursor-not-allowed disabled:opacity-45',
      className,
    )}
    {...props}
  >
    <span className="min-w-0 flex-1">{children}</span>
    {showChevron && (
      <ChevronDown
        size={16}
        strokeWidth={ICON_STROKE}
        aria-hidden="true"
        className="shrink-0 text-muted transition-transform duration-200 ease-golden group-data-[state=open]:rotate-180 motion-reduce:transition-none"
      />
    )}
  </CollapsiblePrimitive.Trigger>
))

DisclosureTrigger.displayName = 'DisclosureTrigger'

export type DisclosureContentProps = Omit<
  React.ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Content>,
  'forceMount'
>

export const DisclosureContent = React.forwardRef<
  React.ElementRef<typeof CollapsiblePrimitive.Content>,
  DisclosureContentProps
>(({ className, children, ...props }, ref) => {
  const { open } = React.useContext(DisclosureContext)
  const innerRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const el = innerRef.current as (HTMLDivElement & { inert?: boolean }) | null
    if (!el) return
    el.inert = !open
    if (open) {
      el.removeAttribute('inert')
    } else {
      el.setAttribute('inert', '')
    }
  }, [open])

  return (
    <CollapsiblePrimitive.Content ref={ref} forceMount className={cn('accordion-content', className)} {...props}>
      <div ref={innerRef} className="min-h-0 overflow-hidden" aria-hidden={!open}>
        {children}
      </div>
    </CollapsiblePrimitive.Content>
  )
})

DisclosureContent.displayName = 'DisclosureContent'
