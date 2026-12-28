import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createProject } from '@lumia/editor-core'
import type { Desktop, Job, MediaAsset, StudioEvent } from '@lumia/core-schema'
import { invokeStudio, studioState } from '../style-skills/client'
import {
  commit, importLink, importMedia, initialize, isBusy, restoreSnapshot, set, state, switchProject,
} from './state'

vi.mock('./graphics', () => ({ renderLayers: vi.fn() }))

const media: MediaAsset = {
  id: 'video', kind: 'video', name: 'video.mp4', sourcePath: 'media/video.mp4',
  hash: 'a'.repeat(64), width: 640, height: 360, durationTicks: 360000, hasAudio: false,
}

const api = {
  open: async () => ({ project: createProject(), missing: [] }),
  ready: async () => {},
  onJob: vi.fn<Desktop['onJob']>(() => () => {}),
  onClose: vi.fn<Desktop['onClose']>(() => () => {}),
  onStudio: vi.fn<Desktop['onStudio']>(() => () => {}),
  studio: vi.fn<Desktop['studio']>(async () => {}),
  save: vi.fn<Desktop['save']>(async () => {}),
  checkpoint: vi.fn<Desktop['checkpoint']>(async () => {}),
  closeReady: vi.fn<Desktop['closeReady']>(async () => {}),
  restoreSnapshot: vi.fn<Desktop['restoreSnapshot']>(),
  importMedia: vi.fn<Desktop['importMedia']>(),
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { lumia: api, setTimeout, addEventListener: vi.fn() })
  vi.stubGlobal('document', { activeElement: null })
  vi.stubGlobal('HTMLElement', class {})
  await initialize()
  set({ modal: 'import', job: undefined })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function start() {
  return importLink(() => invokeStudio({ action: 'importFull', cookies: false, url: 'https://example.invalid/v' }))
}

function job(status: Job['status'], projectId = state().project.id) {
  api.onJob.mock.calls[0][0]({
    id: 'import', kind: 'import', projectId, status, progress: status === 'succeeded' ? 1 : 0, stage: '',
    assets: status === 'succeeded' ? [media] : undefined,
  })
}

function panel(status: StudioEvent['status']) {
  api.onStudio.mock.calls.at(-1)![0]({
    id: studioState().task!.id, status, progress: 1, stage: '',
    result: status === 'succeeded' ? { media } : undefined,
  })
}

test('a background link import blocks switching and recovery from submission through completion', async () => {
  const open = vi.fn(api.open)
  const pending = start()
  await expect(switchProject(open)).rejects.toThrow('请等待')
  set({ modal: 'storage' })
  await restoreSnapshot('old.json')
  expect(api.restoreSnapshot).not.toHaveBeenCalled()
  job('running')
  await importMedia()
  expect(api.importMedia).not.toHaveBeenCalled()
  expect(isBusy(state().job)).toBe(true)
  expect(commit('重命名', [{ type: 'rename', name: '下载期间的编辑' }])).toBe(true)
  await expect(switchProject(open)).rejects.toThrow('请等待')
  expect(open).not.toHaveBeenCalled()
  job('succeeded')
  panel('succeeded')
  await expect(pending).resolves.toBe(true)
  expect(state().modal).toBe('storage')
  expect(state().project).toMatchObject({ name: '下载期间的编辑', assets: [media] })
  expect(isBusy(state().job)).toBe(false)
  await switchProject(open)
  expect(state().project.assets).toEqual([])
})

test('close saves a completed link once and retries the same revision after a failed save', async () => {
  const close = api.onClose.mock.calls[0][0]
  api.save.mockRejectedValueOnce(Error('写入失败'))
  const pending = start()
  job('running')
  job('succeeded')
  const closing = close()
  await vi.advanceTimersByTimeAsync(0)
  expect(api.closeReady).not.toHaveBeenCalled()
  panel('succeeded')
  await Promise.all([pending, closing])
  const project = state().project
  expect(project.assets).toEqual([media])
  expect(api.checkpoint).toHaveBeenCalledExactlyOnceWith(project)
  expect(api.closeReady).toHaveBeenCalledExactlyOnceWith(false)
  await close()
  expect(api.save.mock.calls).toEqual([[project, true], [project, true]])
  expect(api.closeReady.mock.calls).toEqual([[false], [true]])
  expect(state().save).toBe('已保存')
})

test('cancelled links and rejected submissions release the import guard without adding media', async () => {
  api.studio.mockRejectedValueOnce(Error('链接无效'))
  await expect(start()).rejects.toThrow('链接无效')
  const pending = start()
  job('running')
  job('cancelled')
  panel('cancelled')
  await expect(pending).rejects.toThrow('任务已取消')
  expect(state().modal).toBe('import')
  expect(state().project.assets).toEqual([])
  await switchProject(api.open)
})

test('a link result owned by another project cannot be committed by the panel', async () => {
  const pending = start()
  job('succeeded', 'another-project')
  panel('succeeded')
  await expect(pending).rejects.toThrow('未能加入当前工程')
  expect(state().project.assets).toEqual([])
  expect(state().save).toBe('已保存')
})

test('a link cannot start during a project switch', async () => {
  const switching = switchProject(api.open)
  await expect(start()).rejects.toThrow('请等待')
  await switching
  expect(api.studio).not.toHaveBeenCalled()
})
