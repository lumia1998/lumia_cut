import '@hyperframes/player'
import type { HyperframesPlayer } from '@hyperframes/player'
import { memo, useEffect, useRef, useState } from 'react'
import { Scissors, ImagePlus, Layers3 } from 'lucide-react'
import { SECOND, allClips, fxCatalog, fxTemplate, type Clip, type Effect } from '@lumia/core-schema'
import { sourceTick, insert } from '@lumia/editor-core'
import { Button } from '../../components/ui'
import { commit, notify, placeSticker, state, useEditor } from './state'
import { paint } from './graphics'
import { useAI } from './assistantState'

export const presets = fxCatalog
export const Motion = memo(function Motion({ clip }: { clip: Extract<Clip, { kind: 'text' }> }) {
  const box = useRef<HTMLDivElement>(null)
  const playerRef = useRef<HyperframesPlayer | null>(null)
  const clipRef = useRef(clip)
  clipRef.current = clip
  const canvasSize = useEditor((s) => s.project.canvas)
  const { id, text, fontSize, bold, color, hexColor, fontFamily, strokeWidth, strokeColor, align, out, start, in: clipIn } = clip
  const template = clip.effect?.template
  const seed = clip.effect?.seed
  useEffect(() => {
    const player = playerRef.current
    const seconds = (state().tick - start + clipIn) / SECOND
    if (player?.ready && seconds >= 0) player.seek(seconds)
  }, [start, clipIn])
  useEffect(() => {
    const current = clipRef.current
    const player = document.createElement('hyperframes-player') as HyperframesPlayer
    playerRef.current = player
    const canvas = document.createElement('canvas')
    paint(canvas, current, canvasSize)
    let active = true
    let key = ''
    const sync = () => {
      const latest = clipRef.current
      const seconds = (state().tick - latest.start + latest.in) / SECOND
      if (player.ready && seconds >= 0) player.seek(seconds)
    }
    const stop = useEditor.subscribe((s, prev) => {
      if (s.tick !== prev.tick) sync()
    })
    player.setAttribute('sandbox-origin', 'opaque')
    player.setAttribute('src-carries-runtime', '')
    player.setAttribute('disable-click-to-play', '')
    player.setAttribute('audio-locked', '')
    player.setAttribute('assets-loading-ui', 'none')
    const fallback = () => {
      if (!active) return
      player.remove()
      box.current?.replaceChildren(canvas)
      notify('动效预览加载失败，暂时显示静态文字')
    }
    const timeout = window.setTimeout(fallback, 15000)
    player.addEventListener('ready', () => {
      window.clearTimeout(timeout)
      sync()
    })
    player.addEventListener('error', () => {
      window.clearTimeout(timeout)
      fallback()
    })
    canvas.toBlob(async (blob) => {
      if (!active) return
      if (!blob) return fallback()
      try {
        key = await window.lumia.fx(
          current,
          { id: current.id, png: new Uint8Array(await blob.arrayBuffer()) },
          canvasSize,
        )
        if (!active) {
          void window.lumia.releaseFx(key)
          return
        }
        player.setAttribute('src', 'lumia://fx/' + key)
        box.current?.appendChild(player)
      } catch {
        window.clearTimeout(timeout)
        fallback()
      }
    })
    return () => {
      active = false
      window.clearTimeout(timeout)
      playerRef.current = null
      stop()
      player.remove()
      canvas.remove()
      if (key) void window.lumia.releaseFx(key)
    }
  }, [
    id,
    text,
    fontSize,
    bold,
    color,
    hexColor,
    fontFamily,
    strokeWidth,
    strokeColor,
    align,
    template,
    seed,
    out,
    canvasSize.width,
    canvasSize.height,
    clip.effect?.enter,
    clip.effect?.exit,
    clip.effect?.strength,
    clip.effect?.sourceDuration,
  ])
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
  const { status } = useAI()
  const magpieAvailable = Boolean(
    status?.settings.provider === 'magpie' ||
      status?.settings.imageProvider === 'magpie' ||
      status?.magpie?.ok ||
      status?.configured.includes('magpie'),
  )
  const services: ('openai' | 'gemini' | 'magpie')[] = [
    ...(magpieAvailable ? (['magpie'] as const) : []),
    ...(status?.configured.filter((k): k is 'openai' | 'gemini' | 'magpie' =>
      k === 'openai' || k === 'gemini' || k === 'magpie',
    ) ?? []),
  ].filter((v, i, a) => a.indexOf(v) === i)
  const [chosen, select] = useState<'openai' | 'gemini' | 'magpie'>()
  const [transparent, setTransparent] = useState(true)
  const [model, setModel] = useState('')
  const service =
    chosen && services.includes(chosen)
      ? chosen
      : status?.settings.imageProvider && services.includes(status.settings.imageProvider)
        ? status.settings.imageProvider
        : services[0]
  const magpieImageModels = status?.magpie?.imageModels ?? []
  const imageSuggestions = Array.from(
    new Set([
      ...magpieImageModels.map((m) => m.id),
      'gemini-nano-banana-3',
      'gemini-2.5-flash-image',
      'gpt-image-2',
      'gpt-image-1.5',
      'gpt-image-1',
    ]),
  )
  const target = allClips(project.tracks).find((c) => selected.includes(c.id))
  const image = target && (target.kind === 'image' || target.kind === 'video') ? target : undefined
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
          <div className="flex items-center gap-2">
            {services.length > 1 && (
              <select
                aria-label="绘图模型"
                value={service}
                onChange={(e) => select(e.target.value as typeof service)}
              >
                {services.map((s) => (
                  <option key={s} value={s}>
                    {s === 'gemini' ? 'Gemini (Nano Banana)' : s === 'openai' ? 'OpenAI (GPT Image)' : 'Magpie 网关'}
                  </option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-1 text-xs">
              <input
                type="checkbox"
                checked={transparent}
                onChange={(e) => setTransparent(e.target.checked)}
              />
              透明底
            </label>
          </div>
          {service === 'magpie' && magpieImageModels.length > 0 && (
            <select
              aria-label="选择 Magpie 生图模型"
              value={magpieImageModels.some((m) => m.id === (model || status?.settings.imageModel)) ? (model || status?.settings.imageModel || '') : ''}
              onChange={(e) => setModel(e.target.value)}
            >
              <option value="">
                默认（{status?.settings.imageModel || magpieImageModels[0].id}）
              </option>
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
              status?.settings.imageModel ||
              (service === 'magpie' && magpieImageModels[0]
                ? '默认 ' + magpieImageModels[0].id
                : service === 'gemini'
                  ? '默认 gemini-2.5-flash-image / nano-banana'
                  : '默认 gpt-image-1 / gpt-image-2')
            }
            value={model}
            onChange={(e) => setModel(e.target.value)}
          />
          <datalist id="lumia-image-models">
            {imageSuggestions.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <textarea
            placeholder="描述特效元素、漫画气泡、闪光粒子或贴纸"
            value={prompt}
            onChange={(e) => edit(e.target.value)}
          />
          <Button
            disabled={!prompt.trim()}
            onClick={() => {
              const effectiveModel =
                model.trim() ||
                status?.settings.imageModel?.trim() ||
                (service === 'magpie' ? magpieImageModels[0]?.id : '')
              void window.lumia
                .generateImage(service, prompt, project.settings.proxy, {
                  transparent,
                  ...(effectiveModel ? { model: effectiveModel } : {}),
                })
                .catch(notify)
            }}
          >
            <Layers3 />
            AI 绘制透明特效/贴纸
          </Button>
          <p className="text-[11px] text-[var(--muted)] leading-snug">
            条款与计费提示：当前供应商 <strong>{service === 'magpie' ? 'Magpie 网关' : service === 'gemini' ? 'Google Gemini' : 'OpenAI'}</strong>
            {status?.settings.imageEndpoint || status?.settings.endpoint ? ` (${status?.settings.imageEndpoint || status?.settings.endpoint})` : ''}；
            仅上传上述文字提示词（不上传本地视频/音频），费用由所选账户承担，生成素材商用需遵守该供应商条款。
          </p>
        </div>
      )}
    </>
  )
}
