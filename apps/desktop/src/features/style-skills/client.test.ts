import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { StudioEvent } from '@lumia/core-schema'

vi.mock('../editor/graphics', () => ({}))

import { set, state } from '../editor/state'
import { invokeStudio } from './client'

describe('studio client notification scope isolation', () => {
  let listener: ((event: StudioEvent) => void) | undefined
  const studioMock = vi.fn<(id: string, command: unknown) => Promise<void>>(async () => {})

  beforeEach(() => {
    listener = undefined
    studioMock.mockClear()
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      lumia: {
        onStudio: (fn: (event: StudioEvent) => void) => {
          listener = fn
          return () => {
            if (listener === fn) listener = undefined
          }
        },
        studio: studioMock,
      },
    })
    set({ modal: null, message: undefined, messageTone: undefined, messageScope: undefined })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('background workshop notice keeps global scope in both interleaving orders and never leaks into UpdatesModal', async () => {
    // Order 1: highlight completes in workshop -> user opens UpdatesModal
    set({ modal: null })
    const first = invokeStudio({ action: 'recommend', referenceId: 'ref-1' })
    await Promise.resolve()
    const firstId = studioMock.mock.calls[0]?.[0] as string
    listener!({
      id: firstId,
      progress: 1,
      stage: '完成',
      status: 'succeeded',
      result: { notice: '已由 gemini-3-flash-preview 原生音视频完成全片审美选段' },
    })
    await first
    set({ modal: 'updates' })
    expect(state().messageScope).toBe('global')
    expect(state().messageScope).not.toBe('updates')

    // Order 2: highlight starts in workshop -> user opens UpdatesModal BEFORE it finishes -> highlight finishes
    set({ modal: null, message: undefined, messageScope: undefined })
    const second = invokeStudio({ action: 'recommend', referenceId: 'ref-2' })
    await Promise.resolve()
    const secondId = studioMock.mock.calls[1]?.[0] as string
    set({ modal: 'updates' })
    listener!({
      id: secondId,
      progress: 1,
      stage: '完成',
      status: 'succeeded',
      result: { notice: '已由 gemini-3-flash-preview 原生音视频完成全片审美选段' },
    })
    await second
    expect(state().modal).toBe('updates')
    expect(state().messageScope).toBe('global')
    expect(state().messageScope).not.toBe('updates')
  })
})
