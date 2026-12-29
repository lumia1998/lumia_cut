import { contextBridge, ipcRenderer, webUtils } from 'electron'
import './render'
import { request, type Desktop, type Job } from '@lumia/core-schema'

function invoke(name: keyof typeof request, ...params: unknown[]) {
  const args = request[name].parse(params)
  return ipcRenderer.invoke('lumia:' + name, ...args)
}
function listen<T>(name: string, listener: (payload: T) => void) {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload)
  ipcRenderer.on(name, handler)
  return () => ipcRenderer.off(name, handler)
}
const api: Desktop = {
  localVoices: () => invoke('localVoices'),
  speechMouths: (id) => invoke('speechMouths', id),
  cacheInfo: (clean) => invoke('cacheInfo', clean),
  relinkFolder: (project) => invoke('relinkFolder', project),
  checkpoint: (project) => invoke('checkpoint', project),
  restoreRecovery: (projectId, revision) => invoke('restoreRecovery', projectId, revision),
  discardRecovery: () => invoke('discardRecovery'),
  snapshots: () => invoke('snapshots'),
  restoreSnapshot: (name, draft) => invoke('restoreSnapshot', name, draft),
  diskSpace: (folder) => invoke('diskSpace', folder),
  exportFolder: () => invoke('exportFolder'),
  exportScene: (folder, project, options, layers) => invoke('exportScene', folder, project, options, layers),
  saveExportQueue: (queue) => invoke('saveExportQueue', queue),
  loadTemplates: (mode) => invoke('loadTemplates', mode),
  saveTemplates: (templates, mode) => invoke('saveTemplates', templates, mode),
  revealExport: (itemId) => invoke('revealExport', itemId),
  compound: (project, layers) => invoke('compound', project, layers),
  planStyle: (project, skill, selected, strength, tuning) => invoke('planStyle', project, skill, selected, strength, tuning),
  exportTimeline: (id, p, format) => invoke('exportTimeline', id, p, format),
  studio: (id, command) => invoke('studio', id, command),
  studioFile: (id, file, kind) => invoke('studioFile', id, webUtils.getPathForFile(file), kind),
  stopStudio: (id) => invoke('stopStudio', id),
  onStudio: (listener) => listen('lumia:studio', listener),
  alpha: (p, id, tick, format, layer) => invoke('alpha', p, id, tick, format, layer),
  sticker: (height) => invoke('sticker', height),
  ai: (input) => invoke('ai', input),
  stopAi: (id) => invoke('stopAi', id),
  aiStatus: (start) => invoke('aiStatus', start),
  memoryFeedback: (event) => invoke('memoryFeedback', event),
  onCaptureFrame: (listener) => listen('lumia:captureFrame', listener),
  captureFrameReady: (requestId, rect, error) => ipcRenderer.send('lumia:captureFrameReady', requestId, rect, error),
  onCaptureFrameDone: (listener) => listen('lumia:captureFrameDone', listener),
  manageModel: (action, name) => invoke('manageModel', action, name),
  stopModel: () => invoke('stopModel'),
  onModelProgress: (listener) => listen('lumia:modelProgress', listener),
  preferences: (config) => invoke('preferences', config),
  subtitles: (format, project, id) => invoke('subtitles', format, project, id),
  context: (project, context) => invoke('context', project, context),
  mcpPlayhead: (projectId, revision, tick) => invoke('mcpPlayhead', projectId, revision, tick),
  serviceKey: (provider) => invoke('serviceKey', provider),
  setServiceKey: (provider, key) => invoke('setServiceKey', provider, key),
  probeProvider: (provider, endpoint) => invoke('probeProvider', provider, endpoint),
  online: (provider, query) => invoke('online', provider, query),
  cacheMedia: (id, resolution) => invoke('cacheMedia', id, resolution),
  cutout: (id, tick, resolution) => invoke('cutout', id, tick, resolution),
  fx: (clip, image, size) => invoke('fx', clip, image, size),
  releaseFx: (id) => invoke('releaseFx', id),
  generateImage: (provider, prompt, resolution, options) =>
    invoke('generateImage', provider, prompt, resolution, options),
  thumbnail: (rect) => invoke('thumbnail', rect),
  onAi: (listener) => listen('lumia:ai', listener),
  onProposal: (listener) => listen('lumia:proposal', listener),
  onVoice: (listener) => listen('lumia:voice', listener),
  open: () => invoke('open'),
  listProjects: () => invoke('listProjects'),
  createProject: (name, size) => invoke('createProject', name, size),
  switchProject: (id) => invoke('switchProject', id),
  deleteProject: (id) => invoke('deleteProject', id),
  builtinSfx: () => invoke('builtinSfx'),
  useBuiltinSfx: (id, height) => invoke('useBuiltinSfx', id, height),
  freezeFrame: (assetId, tick, height) => invoke('freezeFrame', assetId, tick, height),
  pickLut: () => invoke('pickLut'),
  readLut: (file) => invoke('readLut', file),
  trackFace: (assetId, start, end) => invoke('trackFace', assetId, start, end),
  suggestStickers: (frames) => invoke('suggestStickers', frames),
  pickSubtitles: () => invoke('pickSubtitles'),
  detectScenes: (assetId, threshold) => invoke('detectScenes', assetId, threshold),
  stabilizeAsset: (assetId, level, height) => invoke('stabilizeAsset', assetId, level, height),
  translateSubtitles: (lines, targetLanguage) => invoke('translateSubtitles', lines, targetLanguage),
  smartRoughCut: (transcript) => invoke('smartRoughCut', transcript),
  saveVoiceover: (projectId, takeId, webm, height) => invoke('saveVoiceover', projectId, takeId, webm, height),
  finishVoiceover: (takeId, committed) => invoke('finishVoiceover', takeId, committed),
  synthesizeSpeech: (text, options, height) => invoke('synthesizeSpeech', text, options, height),
  generateStoryboard: (script, styleHint) => invoke('generateStoryboard', script, styleHint),
  autoReframe: (assetId, startTick, endTick, targetCanvas) =>
    invoke('autoReframe', assetId, startTick, endTick, targetCanvas),
  trackObject: (assetId, startTick, endTick, box) => invoke('trackObject', assetId, startTick, endTick, box),
  videoMatting: (...args) => invoke('videoMatting', ...args),
  upscaleAsset: (assetId, scale, height) => invoke('upscaleAsset', assetId, scale, height),
  interpolateAsset: (assetId, factor, height) => invoke('interpolateAsset', assetId, factor, height),
  fonts: () => invoke('fonts'),
  licenses: () => invoke('licenses'),
  updateState: () => invoke('updateState'),
  checkUpdate: () => invoke('checkUpdate'),
  downloadUpdate: () => invoke('downloadUpdate'),
  cancelUpdate: () => invoke('cancelUpdate'),
  installUpdate: () => invoke('installUpdate'),
  openReleasePage: () => invoke('openReleasePage'),
  onUpdate: (listener) => listen('lumia:update', listener),
  ready: () => invoke('ready'),
  restoreMedia: (ids) => invoke('restoreMedia', ids),
  relink: (id, height) => invoke('relink', id, height),
  save: (project, important) => invoke('save', project, important),
  importMedia: (files, resolution) =>
    invoke(
      'importMedia',
      files.map((file) => webUtils.getPathForFile(file)),
      resolution,
    ),
  exportVideo: (project, options, layers) => invoke('exportVideo', project, options, layers),
  cancel: (id) => invoke('cancel', id),
  errors: () => invoke('errors'),
  closeReady: (ok, token) => (token !== undefined ? invoke('closeReady', ok, token) : invoke('closeReady', ok)),
  onClose(listener) {
    const handler = (_event: Electron.IpcRendererEvent, token?: string) => listener(token)
    ipcRenderer.on('lumia:closing', handler)
    return () => ipcRenderer.off('lumia:closing', handler)
  },
  onJob(listener) {
    const handler = (_event: Electron.IpcRendererEvent, job: Job) => listener(job)
    ipcRenderer.on('lumia:job', handler)
    return () => ipcRenderer.off('lumia:job', handler)
  },
}
contextBridge.exposeInMainWorld('lumia', api)
contextBridge.exposeInMainWorld('lumiaMemory', {
  inspect: (filter?: unknown, offset?: number) => invoke('memoryInspect', filter, offset),
  change: (change: unknown) => invoke('memoryChange', change),
  clear: () => invoke('memoryClear'),
})
