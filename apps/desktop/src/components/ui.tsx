import * as Dialog from '@radix-ui/react-dialog'
import { Slot } from '@radix-ui/react-slot'
import { Check, CircleX, X, type LucideIcon } from 'lucide-react'
import { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react'
import { set, useEditor } from '../features/editor/state'

export function Button({
  asChild = false,
  className = '',
  ...props
}: ComponentProps<'button'> & { asChild?: boolean }) {
  const Root = asChild ? Slot : 'button'
  return <Root className={'button ' + className} {...props} />
}
export function Tool({
  icon: Icon,
  label,
  size = 16,
  children,
  className = '',
  ...props
}: ComponentProps<'button'> & {
  icon: LucideIcon
  label: string
  size?: number
}) {
  const iconOnly = children === undefined || children === null || children === false
  return (
    <Button
      type="button"
      title={label}
      aria-label={label}
      className={(className ? className + ' ' : '') + (iconOnly ? 'icon-only' : '')}
      {...props}
    >
      <Icon size={size} />
      {children}
    </Button>
  )
}
export function ContextMenu({
  label,
  position,
  onClose,
  children,
}: {
  label: string
  position: { x: number; y: number } | null
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu || !position) return
    if (!menu.matches(':popover-open')) menu.showPopover()
    const place = () => {
      menu.style.left = '8px'
      menu.style.top = '8px'
      const { width, height } = menu.getBoundingClientRect()
      menu.style.left = Math.max(8, Math.min(innerWidth - width - 8, position.x)) + 'px'
      menu.style.top = Math.max(8, Math.min(innerHeight - height - 8, position.y)) + 'px'
    }
    place()
    menu.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [position])
  if (!position) return null
  return (
    <div
      ref={ref}
      popover="auto"
      className="context-menu"
      role="menu"
      aria-label={label}
      onToggle={(event) => {
        if (!event.currentTarget.matches(':popover-open')) onClose()
      }}
      onKeyDown={(event) => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const current = items.indexOf(document.activeElement as HTMLButtonElement)
        const step = event.key === 'ArrowUp' ? -1 : 1
        let next = (current + step + items.length) % items.length
        if (event.key === 'Home') next = 0
        if (event.key === 'End') next = items.length - 1
        items[next]?.focus()
      }}
    >
      {children}
    </div>
  )
}
export function MessageToast() {
  const message = useEditor((s) => s.message)
  const tone = useEditor((s) => s.messageTone)
  if (!message) return null
  return (
    <div className="toast" role="status">
      {tone === 'ok' ? <Check size={16} /> : <CircleX size={16} />}
      <span>{message}</span>
      <Tool icon={X} label="忽略" onClick={() => set({ message: undefined, messageTone: undefined })} />
    </div>
  )
}
export function Modal({
  title,
  className = '',
  closeDisabled = false,
  children,
}: {
  title: string
  className?: string
  closeDisabled?: boolean
  children: ReactNode
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !closeDisabled) set({ modal: null })
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content className={className ? 'modal ' + className : 'modal'} aria-describedby={undefined}>
          <div className="flex items-center justify-between">
            <Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close asChild>
              <Tool label="关闭" icon={X} disabled={closeDisabled} />
            </Dialog.Close>
          </div>
          <MessageToast />
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
export function Waveform({ peaks }: { peaks: number[] }) {
  const points = peaks.map((p, i) => 'M' + i + ' ' + (25 - p * 24) + 'v' + Math.max(1, p * 48)).join(' ')
  return (
    <svg
      className="waveform"
      viewBox={'0 0 ' + peaks.length + ' 50'}
      preserveAspectRatio="none"
      aria-hidden
    >
      <path d={points} stroke="currentColor" strokeWidth="0.8" />
    </svg>
  )
}
export function Logo({ large = false }: { large?: boolean }) {
  return (
    <svg className={large ? 'logo large' : 'logo'} viewBox="0 0 40 40" fill="none" aria-hidden>
      <defs>
        <linearGradient
          id={large ? 'large-mint' : 'mint'}
          x1="5"
          y1="4"
          x2="31"
          y2="37"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="var(--mint-12)" />
          <stop offset=".52" stopColor="var(--mint-9)" />
          <stop offset="1" stopColor="var(--teal-10)" />
        </linearGradient>
      </defs>
      <path
        fill={'url(#' + (large ? 'large-mint' : 'mint') + ')'}
        d="M15 3h10L13 25h15l-6 11H6c-3.5 0-5-3-3.4-6L15 3Z"
      />
      <path fill="var(--teal-9)" d="M28 5h9L27 22H18z" />
      <path fill="var(--mint-11)" d="M30.8 25H39L33 36h-8.5z" />
    </svg>
  )
}
export function MediaArt() {
  return (
    <svg viewBox="0 0 152 102" width="146" height="98" fill="none" aria-hidden>
      <rect
        x="11"
        y="28"
        width="72"
        height="53"
        rx="6"
        transform="rotate(-14 11 28)"
        fill="var(--violet-4)"
        stroke="var(--violet-8)"
      />
      <path
        d="M24 59l8-17 12 10 5-7 13 10"
        stroke="var(--violet-11)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <circle cx="28" cy="36" r="4" fill="var(--violet-11)" />
      <g transform="rotate(14 94 38)">
        <rect x="74" y="16" width="63" height="54" rx="6" fill="var(--blue-4)" stroke="var(--blue-8)" />
        <path
          d="M112 38v7m4-12v17m4-22v26m4-20v14m4-9v5"
          stroke="var(--blue-11)"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </g>
      <rect x="39" y="32" width="75" height="55" rx="6" fill="var(--teal-3)" stroke="var(--teal-8)" />
      <path d="M69 49q0-3 3-1l16 10q2 1.5 0 3L72 71q-3 2-3-1Z" fill="var(--mint-9)" />
      {[45, 55, 65, 75, 85, 95, 105].map((x) => (
        <path key={x} d={'M' + x + ' 38h4m-4 43h4'} stroke="var(--teal-8)" strokeWidth="2.5" />
      ))}
    </svg>
  )
}
