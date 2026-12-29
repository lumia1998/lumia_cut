import type { HyperframesPlayer } from '@hyperframes/player'
import { memo, useEffect, useRef, useState } from 'react'
import { Scissors, ImagePlus, Layers3, MessageCircle, RotateCcw, Star } from 'lucide-react'
import { SECOND, allClips, fxCatalog, fxTemplate, isSubtitle, type Clip, type Effect } from '@lumia/core-schema'
import { sourceTick, insert, subtitleStyle } from '@lumia/editor-core'
import { Button } from '../../components/ui'
import { commit, generateBubble, isBusy, notify, placeSticker, state, useEditor } from './state'
import { renderGraphic } from './graphics'
import { useAI } from './assistantState'
import { ImageConnection } from './ImageConnection'
import {
  clearFinishedImageTasks,
  enqueueImagePrompts,
  inCurrentScene,
  retryFailedImageTasks,
  setImagePref,
  toggleFavoritePrompt,
  useImageStudio,
  type ImageBgMode,
  type ImageDestination,
  type ImageProvider,
} from './imageQueue'

export const presets = fxCatalog
export const Motion = memo(function Motion({ clip }: { clip: Extract<Clip, { kind: 'text' }> }) {
  const box = useRef<HTMLDivElement>(null)
  const playerRef = useRef<HyperframesPlayer | null>(null)
  const clipRef = useRef(clip)
  clipRef.current = clip
  const canvasSize = useEditor((s) => s.project.canvas)
  const { id, text, out, start, in: clipIn } = clip
  const appearance = JSON.stringify([
    subtitleStyle(clip), clip.textRuns, clip.effect, clip.karaoke, isSubtitle(clip) && clip.bubble && clip.transform.y,
    clip.filter, clip.chromaKey, clip.localGrade, clip.localGrade && clip.mask,
  ])
  useEffect(() => {
    const player = playerRef.current
    const seconds = (state().tick - start + clipIn) / SECOND
    if (player?.ready && seconds >= 0) player.seek(seconds)
  }, [start, clipIn])
  useEffect(() => {
    const current = clipRef.current
    let player: HyperframesPlayer | null = null
    const canvas = document.createElement('canvas')
    const controller = new AbortController()
    const { signal } = controller
    let key = ''
    const sync = () => {
      const latest = clipRef.current
      const seconds = (state().tick - latest.start + latest.in) / SECOND
      if (player?.ready && seconds >= 0) player.seek(seconds)
    }
    const stop = useEditor.subscribe((s, prev) => {
      if (s.tick !== prev.tick) sync()
    })
    const fallback = () => {
      if (signal.aborted) return
      controller.abort()
      player?.remove()
      box.current?.replaceChildren(canvas)
      notify('动效预览加载失败，暂时显示静态文字')
    }
    const timeout = window.setTimeout(fallback, 15000)
    void Promise.all([
      import('@hyperframes/player'),
      renderGraphic(current, canvasSize, canvas, signal),
    ]).then(async ([, image]) => {
      if (signal.aborted) return
      key = await window.lumia.fx(current, image, canvasSize)
      if (signal.aborted) return void window.lumia.releaseFx(key)
      player = document.createElement('hyperframes-player') as HyperframesPlayer
      playerRef.current = player
      player.setAttribute('sandbox-origin', 'opaque')
      player.setAttribute('src-carries-runtime', '')
      player.setAttribute('disable-click-to-play', '')
      player.setAttribute('audio-locked', '')
      player.setAttribute('assets-loading-ui', 'none')
      player.addEventListener('ready', () => {
        window.clearTimeout(timeout)
        sync()
      })
      player.addEventListener('error', () => {
        window.clearTimeout(timeout)
        fallback()
      })
      player.setAttribute('src', 'lumia://fx/' + key)
      box.current?.appendChild(player)
    }).catch(() => {
      window.clearTimeout(timeout)
      fallback()
    })
    return () => {
      controller.abort()
      window.clearTimeout(timeout)
      playerRef.current = null
      stop()
      player?.remove()
      canvas.remove()
      if (key) void window.lumia.releaseFx(key)
    }
  }, [id, text, appearance, clipIn, out, canvasSize.width, canvasSize.height])
  return <div className="motion" ref={box} />
})

export function addMotion(template: Effect['template']) {
  const { project, tick } = state()
  const ops = insert(project, 'text', tick)
  const last = ops.at(-1)
  if (last?.type !== 'insert' || last.clip.kind !== 'text') return
  last.clip.effect = { template, version: 1, seed: 1 }
  last.clip.text = presets[template].label + '文字'
  last.clip.fontSize = 120
  last.clip.color = 'amber'
  commit('添加动效', ops, [last.clip.id])
}

export function EffectTools() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const [prompt, edit] = useState('')
  const [batchMode, setBatchMode] = useState(false)
  const busy = useEditor((s) => isBusy(s.job))
  const { status } = useAI()
  const imgStore = useImageStudio()
  const services: ImageProvider[] = [
    'magpie',
    ...(status?.configured.filter((k): k is 'openai' | 'gemini' => k === 'openai' || k === 'gemini') ?? []),
  ]
  const service: ImageProvider =
    imgStore.provider && services.includes(imgStore.provider)
      ? imgStore.provider
      : status?.settings.imageProvider && services.includes(status.settings.imageProvider)
        ? status.settings.imageProvider
        : services[0]
  const magpieImageModels = (status?.magpieImage ?? status?.magpie)?.imageModels ?? []
  const defaultModel = service === status?.settings.imageProvider ? status?.settings.imageModel?.trim() : ''
  const endpoint =
    (service === status?.settings.imageProvider && status?.settings.imageEndpoint) ||
    (service === status?.settings.provider && status?.settings.endpoint)
  // Always retain user's explicitly selected model even after catalog reloads
  const effectiveModel =
    imgStore.model.trim() || defaultModel || (service === 'magpie' ? magpieImageModels[0]?.id : undefined)
  const canDraw = !busy && !imgStore.running && !!prompt.trim() && (service !== 'magpie' || !!effectiveModel)
  const imageSuggestions =
    {
      magpie: magpieImageModels.map((m) => m.id),
      gemini: ['gemini-nano-banana-3', 'gemini-2.5-flash-image'],
      openai: ['gpt-image-2', 'gpt-image-1.5', 'gpt-image-1'],
    }[service] ?? []
  const target = allClips(project.tracks).find((c) => c.id === selected[0])
  const image = target && (target.kind === 'image' || target.kind === 'video') ? target : undefined
  const isStarred = !!prompt.trim() && imgStore.favorites.includes(prompt.trim())
  const tasks = imgStore.tasks.filter(inCurrentScene)
  const failedTasks = tasks.filter((t) => t.status === 'failed').length
  const finishedTasks = tasks.filter((t) => t.status === 'succeeded' || t.status === 'retained').length

  const submitGenerate = () => {
    const lines = batchMode
      ? prompt
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [prompt.trim()]
    if (!lines.length) return
    enqueueImagePrompts(lines, {
      provider: service,
      model: effectiveModel,
      backgroundMode: imgStore.backgroundMode,
      destination: imgStore.destination,
    })
  }

  return (
    <>
      <div className="preset-grid">
        {fxTemplate.options.map((template) => (
          <Button key={template} className={'fx-tile ' + template} onClick={() => addMotion(template)}>
            <span aria-hidden="true">Aa</span>
            {presets[template].label}花字
          </Button>
        ))}
      </div>
      <Button onClick={placeSticker}>
        <ImagePlus size={18} />
        导入贴纸
      </Button>
      <Button
        disabled={!image}
        title="选择图片或视频帧"
        onClick={() => {
          if (image)
            void window.lumia
              .cutout(image.assetId, sourceTick(image, state().tick), project.settings.proxy)
              .catch(notify)
        }}
      >
        <Scissors size={18} />
        主体抠图
      </Button>
      {service && (
        <div className="flex flex-col gap-2 pt-2 border-t border-[var(--slate-5)]">
          <div className="flex flex-wrap items-center gap-1.5">
            {services.length > 1 && (
              <select
                aria-label="绘图模型"
                className="grow"
                value={service}
                onChange={(e) => setImagePref({ provider: e.target.value as ImageProvider, model: '' })}
              >
                {services.map((s) => (
                  <option key={s} value={s}>
                    {s === 'gemini' ? 'Gemini (Nano Banana)' : s === 'openai' ? 'OpenAI (GPT Image)' : 'Magpie 网关'}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label="生图背景模式"
              className="grow"
              value={imgStore.backgroundMode}
              onChange={(e) => setImagePref({ backgroundMode: e.target.value as ImageBgMode })}
            >
              <option value="transparent">透明背景 PNG</option>
              <option value="cutout">生成后去背景 (抠图)</option>
              <option value="original">保留原图背景</option>
            </select>
            <select
              aria-label="生成结果去向"
              className="grow"
              value={imgStore.destination}
              onChange={(e) => setImagePref({ destination: e.target.value as ImageDestination })}
            >
              <option value="timeline">入素材库并上时间线</option>
              <option value="library">仅加入素材库</option>
            </select>
          </div>
          {service === 'magpie' && <ImageConnection />}
          {service === 'magpie' && magpieImageModels.length > 0 && (
            <select
              aria-label="选择 Magpie 生图模型"
              value={effectiveModel ?? ''}
              onChange={(e) => setImagePref({ model: e.target.value })}
            >
              <option value="">默认（{defaultModel || magpieImageModels[0].id}）</option>
              {effectiveModel && !magpieImageModels.some((m) => m.id === effectiveModel) && (
                <option value={effectiveModel}>{effectiveModel}（目录外）</option>
              )}
              {magpieImageModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.magpieLabel || m.displayName || m.id}
                  {m.ownedBy ? ` (${m.ownedBy})` : ''}
                </option>
              ))}
            </select>
          )}
          <input
            aria-label="生图模型名"
            list="lumia-image-models"
            placeholder={
              defaultModel ||
              (service === 'magpie'
                ? magpieImageModels[0]
                  ? '默认 ' + magpieImageModels[0].id
                  : '填写 Magpie 模型完整名称'
                : service === 'gemini'
                  ? '默认 gemini-2.5-flash-image / nano-banana'
                  : '默认 gpt-image-1 / gpt-image-2')
            }
            value={imgStore.model}
            onChange={(e) => setImagePref({ model: e.target.value })}
          />
          <datalist id="lumia-image-models">
            {imageSuggestions.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <div className="flex items-center justify-between gap-1 text-xs">
            <label className="flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={batchMode} onChange={(e) => setBatchMode(e.target.checked)} />
              批量模式（每行一张）
            </label>
            <Button
              className="small"
              disabled={!prompt.trim()}
              aria-pressed={isStarred}
              title={isStarred ? '取消收藏此提示词' : '收藏常用提示词'}
              onClick={() => toggleFavoritePrompt(prompt)}
            >
              <Star size={12} fill={isStarred ? 'currentColor' : 'none'} />
              {isStarred ? '已收藏' : '收藏'}
            </Button>
          </div>
          <textarea
            aria-label="特效绘图提示词"
            placeholder={batchMode ? '每行输入一个贴纸/插画提示词，按顺序批量生成…' : '描述特效元素、漫画气泡、闪光粒子或贴纸'}
            maxLength={2000}
            value={prompt}
            onChange={(e) => edit(e.target.value)}
          />
          {(imgStore.favorites.length > 0 || imgStore.history.length > 0) && (
            <details className="prompt-bank">
              <summary className="cursor-pointer text-xs text-[var(--muted)]">
                常用收藏 ({imgStore.favorites.length}) / 历史记录 ({imgStore.history.length})
              </summary>
              <div className="prompt-chips">
                {imgStore.favorites.map((fav) => (
                  <button
                    key={'fav:' + fav}
                    type="button"
                    className="prompt-chip fav"
                    title={fav}
                    onClick={() => edit(fav)}
                  >
                    ★ {fav.slice(0, 18)}
                  </button>
                ))}
                {imgStore.history
                  .filter((h) => !imgStore.favorites.includes(h))
                  .slice(0, 8)
                  .map((item) => (
                    <button
                      key={'his:' + item}
                      type="button"
                      className="prompt-chip"
                      title={item}
                      onClick={() => edit(item)}
                    >
                      {item.slice(0, 18)}
                    </button>
                  ))}
              </div>
            </details>
          )}
          {target?.kind === 'text' && !batchMode && (
            <Button
              disabled={!canDraw}
              title="生成无字透明底图，应用到当前文字"
              onClick={() => void generateBubble(service, prompt, effectiveModel, target.id).catch(notify)}
            >
              <MessageCircle size={16} /> 绘制并套用气泡
            </Button>
          )}
          <Button disabled={!canDraw} onClick={submitGenerate}>
            <Layers3 size={16} />
            {batchMode ? '批量 AI 绘制贴纸' : 'AI 绘制贴纸'}
          </Button>
          {tasks.length > 0 && (
            <div className="image-task-list" role="region" aria-label="生图任务列表">
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                <strong>生图任务 ({tasks.length})</strong>
                <div className="flex flex-wrap gap-1">
                  {failedTasks > 0 && (
                    <Button className="small" disabled={busy || imgStore.running} onClick={retryFailedImageTasks}>
                      <RotateCcw size={12} />
                      重试失败项 ({failedTasks})
                    </Button>
                  )}
                  {finishedTasks > 0 && (
                    <Button className="small" onClick={clearFinishedImageTasks}>
                      清理已完成
                    </Button>
                  )}
                </div>
              </div>
              {tasks.map((task) => (
                <div key={task.id} className="image-task-item">
                  <span className="truncate" title={task.prompt}>
                    {task.prompt}
                  </span>
                  <span className={'queue-status ' + task.status}>
                    {task.status === 'queued'
                      ? '排队中'
                      : task.status === 'running'
                        ? '生成中'
                        : task.status === 'succeeded'
                          ? '已完成'
                          : task.status === 'retained' ? '已留存文件' : '失败'}
                  </span>
                  {task.size && <small>{task.size}</small>}
                  {task.error && <small>{task.error}</small>}
                </div>
              ))}
            </div>
          )}
          <p className="text-[11px] text-[var(--muted)] leading-snug">
            <strong>{service === 'magpie' ? 'Magpie 网关' : service === 'gemini' ? 'Google Gemini' : 'OpenAI'}</strong>
            {endpoint ? ' (' + endpoint + ') ' : ' '}
            关闭面板不丢失生图状态，超时或失败不会自动重复提交扣费请求。
          </p>
        </div>
      )}
    </>
  )
}
