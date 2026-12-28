import { useLayoutEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { selectedTextRange, truncateText, type TextClip, type TextRange } from '@lumia/core-schema'
import { changeTextContent, editText, styleTextRange, type RunStyle } from '@lumia/editor-core'
import { Button } from '../../components/ui'
import { update } from './state'

// Both editors hand the selection to the inspector when focus moves to a
// control. Keep it out of project history and scope it to this exact text.
type Selection = TextRange & { id: string; text: string; draft?: TextClip; input: WeakRef<HTMLTextAreaElement> }
const useSelection = create<{ range?: Selection }>(() => ({}))

function clearSelection() {
  useSelection.setState({ range: undefined })
}

function editedClip(clip: TextClip, draft: TextClip) {
  return { ...editText(clip, draft.text), textRuns: draft.textRuns }
}

export function useTextSelection(clip?: TextClip) {
  const range = useSelection((s) => s.range)
  const id = clip?.id
  const text = clip?.text
  useLayoutEffect(() => {
    if (!id) return
    return () => {
      const active = useSelection.getState().range
      if (active?.id === id && active.text === text) clearSelection()
    }
  }, [id, text])
  const selection = range && range.id === id && range.text === text ? range : undefined
  const run = selection && (selection.draft ?? clip)?.textRuns?.find((part) => part.from <= selection.from && part.to > selection.from)
  function apply(style: RunStyle, group?: string) {
    if (!clip) return
    // A wheel nudge on the size output can fire before the editor loses focus.
    if (selection?.draft) selection.input.deref()?.blur()
    const target = selection?.draft ? editedClip(clip, selection.draft) : clip
    update(selection ? styleTextRange(target, selection, style) : { ...target, ...style }, group)
  }
  return { selection, run, apply }
}

function select(clip: TextClip, input: HTMLTextAreaElement, draft?: TextClip) {
  const text = draft?.text ?? clip.text
  // Textarea offsets count CRLF as one line break, even in legacy projects.
  const offset = (at: number) => {
    for (const match of text.matchAll(/\r\n/g)) {
      if (match.index >= at) break
      at++
    }
    return at
  }
  const range = selectedTextRange(text, offset(input.selectionStart), offset(input.selectionEnd))
  if (range) useSelection.setState({ range: { ...range, id: clip.id, text: clip.text, draft, input: new WeakRef(input) } })
  else clearSelection()
}

export function TextContent({ clip, onEnd }: { clip: TextClip; onEnd?: () => void }) {
  const [draft, setDraft] = useState<TextClip>()
  const closed = useRef(false)
  const current = draft ?? clip
  function change(input: HTMLTextAreaElement) {
    clearSelection()
    setDraft(changeTextContent(current, input.value, input.selectionEnd))
  }
  function finish(input: HTMLTextAreaElement) {
    if (closed.current) return
    select(current, input)
    // Inserting and deleting repeated characters can shift formatting without changing the string.
    if (draft && (draft.text !== clip.text || JSON.stringify(draft.textRuns) !== JSON.stringify(clip.textRuns))) {
      update(editedClip(clip, draft))
    }
    setDraft(undefined)
    if (onEnd) {
      closed.current = true
      onEnd()
    }
  }
  return (
    <textarea
      className={onEnd ? 'inline-text-editor' : undefined}
      aria-label={onEnd ? '画布内编辑文字' : '文字内容'}
      autoFocus={!!onEnd}
      value={current.text}
      maxLength={500}
      onPointerDown={onEnd ? (e) => e.stopPropagation() : undefined}
      onSelect={(e) => select(clip, e.currentTarget, draft)}
      onChange={(e) => change(e.currentTarget)}
      onPaste={(e) => {
        const input = e.currentTarget
        const pasted = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
        const available = input.maxLength - input.value.length + input.selectionEnd - input.selectionStart
        if (pasted.length <= available) return
        e.preventDefault()
        const insert = truncateText(pasted, available)
        if (!insert) return
        input.setRangeText(insert, input.selectionStart, input.selectionEnd, 'end')
        change(input)
      }}
      onKeyDown={onEnd ? (e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          closed.current = true
          clearSelection()
          onEnd()
        } else if (e.key === 'Enter' && (e.ctrlKey || !e.shiftKey)) {
          e.preventDefault()
          finish(e.currentTarget)
        }
      } : undefined}
      onBlur={(e) => finish(e.currentTarget)}
    />
  )
}

export function SelectionOptions({ clip, selection }: { clip: TextClip; selection?: Selection }) {
  const current = selection?.draft ?? clip
  const styled = current.textRuns?.some((run) => !selection || (run.from < selection.to && run.to > selection.from))
  return (
    <div className="flex h-7 items-center gap-1 text-[12px]">
      <span className="min-w-0 grow truncate" role="status">
        {selection ? '选中「' + current.text.slice(selection.from, selection.to) + '」' : '选中文字可单独设置字型和颜色'}
      </span>
      {styled && (
        <Button className="small shrink-0" onClick={() =>
          update(styleTextRange(clip, selection ?? { from: 0, to: clip.text.length }))}>
          {selection ? '清除选区样式' : '清除局部样式'}
        </Button>
      )}
      {selection && (
        <Button className="small shrink-0" onClick={() => {
          const input = selection.input.deref()
          if (input?.isConnected) input.setSelectionRange(input.selectionEnd, input.selectionEnd)
          clearSelection()
        }}>取消选区</Button>
      )}
    </div>
  )
}
