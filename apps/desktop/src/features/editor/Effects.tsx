import '@hyperframes/player'
import type { HyperframesPlayer } from '@hyperframes/player'
import { memo, useEffect, useRef, useState } from 'react'
import { Scissors, ImagePlus, Layers3 } from 'lucide-react'
import { SECOND, allClips, fxCatalog, fxTemplate, type Clip, type Effect } from '@lumia/core-schema'
import { sourceTick,insert } from '@lumia/editor-core'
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
  const { id, text, fontSize, bold, color, align, out, start, in: clipIn } = clip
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
    paint(canvas, current)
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
        key = await window.lumia.fx(current, {
          id: current.id,
          png: new Uint8Array(await blob.arrayBuffer()),
        })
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
    align,
    template,
    seed,
    out,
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
  const services = status?.configured.filter((k) => k === 'openai' || k === 'gemini') ?? []
  const [chosen, select] = useState<'openai' | 'gemini'>()
  const service = chosen && services.includes(chosen) ? chosen : services[0]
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
        <>
          {services.length > 1 && (
            <select
              aria-label="绘图模型"
              value={service}
              onChange={(e) => select(e.target.value as typeof service)}
            >
              {services.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          )}
          <textarea
            placeholder="描述贴纸、漫画元素或封面图"
            value={prompt}
            onChange={(e) => edit(e.target.value)}
          />
          <Button
            disabled={!prompt.trim()}
            onClick={() =>
              window.lumia.generateImage(service, prompt, project.settings.proxy).catch(notify)
            }
          >
            <Layers3 />
            生成图片
          </Button>
        </>
      )}
    </>
  )
}
