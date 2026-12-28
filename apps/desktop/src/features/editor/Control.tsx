import { useEffect, useRef, useState } from 'react'
import { uid } from '@lumia/editor-core'

function clampStep(value: number, min: number, max: number, step: number) {
  const clamped = Math.max(min, Math.min(max, value))
  const decimals = Math.max(0, (String(step).split('.')[1] ?? '').length)
  return Number(clamped.toFixed(Math.max(decimals, 2)))
}

export function Control({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  defaultValue,
  disabled = false,
  commitOnRelease = false,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  unit?: string
  defaultValue?: number
  disabled?: boolean
  commitOnRelease?: boolean
  onChange: (n: number, group?: string) => void
}) {
  const gesture = useRef<string | undefined>(undefined)
  const nudgeTimer = useRef<number | undefined>(undefined)
  const clickTimer = useRef<number | undefined>(undefined)
  const rangeRef = useRef<HTMLInputElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const outRef = useRef<HTMLOutputElement>(null)
  const dragging = useRef<number | undefined>(undefined)
  const draftRef = useRef<number | undefined>(undefined)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const [draft, setDraft] = useState<number>()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const rounded = Math.round(value * 100) / 100
  const shown = disabled ? rounded : (draft ?? rounded)
  const nudgeRef = useRef<(direction: number, large: boolean) => void>(() => {})

  useEffect(() => {
    const clear = (event: PointerEvent | FocusEvent) => {
      if (dragging.current === undefined || ('pointerId' in event && dragging.current !== event.pointerId)) return
      const active = gesture.current
      const pending = draftRef.current
      dragging.current = undefined
      draftRef.current = undefined
      if (pending !== undefined) {
        setDraft(undefined)
        if (event.type === 'pointerup' && !disabledRef.current) onChangeRef.current(pending, active)
      }
      if (!active) return
      window.setTimeout(() => {
        if (gesture.current === active) gesture.current = undefined
      }, 0)
    }
    window.addEventListener('pointerup', clear)
    window.addEventListener('pointercancel', clear)
    window.addEventListener('blur', clear)
    return () => {
      window.clearTimeout(nudgeTimer.current)
      window.clearTimeout(clickTimer.current)
      window.removeEventListener('pointerup', clear)
      window.removeEventListener('pointercancel', clear)
      window.removeEventListener('blur', clear)
    }
  }, [])

  const nudge = (direction: number, large: boolean) => {
    if (disabled) return
    const delta = direction * step * (large ? 10 : 1)
    if (editing) {
      setText((draftText) => {
        const parsed = Number(draftText)
        const base = draftText.trim() && Number.isFinite(parsed) ? parsed : shown
        return String(clampStep(base + delta, min, max, step))
      })
      return
    }
    const next = clampStep(shown + delta, min, max, step)
    if (next === shown) return
    if (!gesture.current) gesture.current = label + ':nudge:' + uid()
    window.clearTimeout(nudgeTimer.current)
    nudgeTimer.current = window.setTimeout(() => {
      gesture.current = undefined
    }, 450)
    onChange(next, gesture.current)
  }
  nudgeRef.current = nudge

  useEffect(() => {
    const rangeEl = rangeRef.current
    const outEl = outRef.current
    const onRangeWheel = (e: WheelEvent) => {
      if (disabledRef.current || !e.deltaY || document.activeElement !== rangeEl) return
      e.preventDefault()
      nudgeRef.current(e.deltaY < 0 ? 1 : -1, e.shiftKey)
    }
    const onOutWheel = (e: WheelEvent) => {
      if (disabledRef.current || !e.deltaY) return
      e.preventDefault()
      nudgeRef.current(e.deltaY < 0 ? 1 : -1, e.shiftKey)
    }
    rangeEl?.addEventListener('wheel', onRangeWheel, { passive: false })
    outEl?.addEventListener('wheel', onOutWheel, { passive: false })
    const input = inputRef.current
    input?.addEventListener('wheel', onOutWheel, { passive: false })
    return () => {
      rangeEl?.removeEventListener('wheel', onRangeWheel)
      outEl?.removeEventListener('wheel', onOutWheel)
      input?.removeEventListener('wheel', onOutWheel)
    }
  }, [editing])

  const resetDefault = () => {
    window.clearTimeout(clickTimer.current)
    if (disabled || defaultValue === undefined) return
    const next = clampStep(defaultValue, min, max, step)
    setDraft(undefined)
    setEditing(false)
    if (next !== rounded) onChange(next)
  }

  const commitText = () => {
    setEditing(false)
    if (disabled || !text.trim()) return
    const parsed = Number(text.trim())
    if (!Number.isFinite(parsed)) return
    const next = clampStep(parsed, min, max, step)
    if (next !== rounded) onChange(next)
  }

  const displayValue = step < 0.1 ? shown : Math.round(shown * 10) / 10

  return (
    <div
      className="control"
      title={
        defaultValue !== undefined
          ? `${label}（双击恢复默认 ${defaultValue}${unit}，滚轮/方向键微调，Shift 大幅调整）`
          : `${label}（滚轮/方向键微调，Shift 大幅调整）`
      }
    >
      <span onDoubleClick={(e) => { e.preventDefault(); resetDefault() }}>{label}</span>
      <input
        ref={rangeRef}
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={shown}
        onDoubleClick={(e) => {
          e.preventDefault()
          resetDefault()
        }}
        onPointerDown={(e) => {
          if (disabled || e.button !== 0 || !e.isPrimary) return
          window.clearTimeout(nudgeTimer.current)
          gesture.current = label + ':' + uid()
          dragging.current = e.pointerId
          draftRef.current = undefined
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault()
            nudge(1, e.shiftKey)
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault()
            nudge(-1, e.shiftKey)
          }
        }}
        onChange={(e) => {
          const next = +e.target.value
          if (commitOnRelease && dragging.current !== undefined) {
            draftRef.current = next
            setDraft(next)
            return
          }
          onChange(next, gesture.current)
        }}
      />
      {editing && !disabled ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          className="control-input"
          data-control-input={label}
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={commitText}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              commitText()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setEditing(false)
            } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault()
              nudge(e.key === 'ArrowUp' ? 1 : -1, e.shiftKey)
            }
          }}
        />
      ) : (
        <output
          ref={outRef}
          tabIndex={disabled ? -1 : 0}
          role="spinbutton"
          aria-disabled={disabled}
          data-control-value={label}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={displayValue}
          onClick={(e) => {
            if (disabled) return
            e.preventDefault()
            e.currentTarget.focus()
            window.clearTimeout(clickTimer.current)
            if (e.detail >= 2) {
              resetDefault()
              return
            }
            clickTimer.current = window.setTimeout(() => {
              if (document.activeElement !== outRef.current || disabledRef.current) return
              setText(String(shown))
              setEditing(true)
            }, 220)
          }}
          onDoubleClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            resetDefault()
          }}
          onKeyDown={(e) => {
            if (disabled) return
            if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
              e.preventDefault()
              nudge(1, e.shiftKey)
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
              e.preventDefault()
              nudge(-1, e.shiftKey)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              setText(String(shown))
              setEditing(true)
            }
          }}
        >
          {displayValue}
          {unit}
        </output>
      )}
    </div>
  )
}
