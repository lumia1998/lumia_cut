import { useEffect, useRef, useState } from 'react'
import { Camera, Check, ChevronLeft, ChevronRight, Diamond, RotateCcw, ScanFace, Sparkles, Trash2 } from 'lucide-react'
import {
  SECOND, allClips, isAdjustmentLayer, lanes, timecode, videoEffects, videoEffectType,
  type Clip, type EffectClip, type PictureClip, type VideoEffect, type VideoEffectType,
} from '@lumia/core-schema'
import {
  cameraMotion, cameraMoves, insertEffect, linearKeyValue, replace, sourceTick, timelineTick, type CameraMove,
} from '@lumia/editor-core'
import { pictureRenderer } from '../../../shared/picture'
import { Button, Tool } from '../../components/ui'
import { Control } from './Control'
import { SmartDecorations } from './SmartDecorations'
import { effectCover } from './previewCovers'
import { commit, notify, nudgeSelection, openPasteDialog, pasteCategories, pasteClipAttributes, seek, state, update, useEditor } from './state'

function isPicture(clip: Clip): clip is PictureClip {
  return clip.kind === 'video' || clip.kind === 'image'
}

function EffectSamples({ target }: { target?: PictureClip }) {
  const container = useRef<HTMLDivElement>(null)
  const project = useEditor((s) => s.project)
  const id = target?.assetId
  const [group, setGroup] = useState('全部')
  const [search, setSearch] = useState('')
  const [seconds, setSeconds] = useState(2)
  const query = search.trim().toLowerCase()
  const matches = videoEffectType.options.filter((type) => {
    const effect = videoEffects[type]
    return (group === '全部' || effect.group === group) &&
      (effect.label.includes(query) || effect.group.includes(query) || type.includes(query))
  })
  useEffect(() => {
    if (!id || !target || !container.current) return
    const buttons = container.current.querySelectorAll<HTMLCanvasElement>('canvas[data-effect]')
    const src = new Image()
    src.crossOrigin = 'anonymous'
    src.onload = () => {
      const sheet = document.createElement('canvas')
      sheet.width = 192
      sheet.height = 108
      const ctx = sheet.getContext('2d')!
      const scale = Math.max(sheet.width / src.width, sheet.height / src.height)
      ctx.drawImage(src, (192 - src.width * scale) / 2, (108 - src.height * scale) / 2, src.width * scale, src.height * scale)
      const pixels = ctx.getImageData(0, 0, 192, 108).data
      let renderer: ReturnType<typeof pictureRenderer> | undefined
      try {
        renderer = pictureRenderer(sheet.cloneNode() as HTMLCanvasElement)
        for (const canvas of buttons) {
          const data = new Uint8Array(pixels)
          const fx: EffectClip = {
            kind: 'effect', id: 'sample', trackId: 'preview', start: 0, end: SECOND, in: 0, out: SECOND,
            transform: { ...target.transform, opacity: 1 },
            fx: { type: canvas.dataset.effect as VideoEffectType, intensity: .9, fade: 0, speed: 1 },
          }
          renderer.draw(data, { clip: { ...target, filter: undefined, portrait: undefined, transitionIn: undefined,
            transitionOut: undefined }, effects: [fx] }, 28000)
          canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data.buffer), 192, 108), 0, 0)
        }
      } catch (error) {
        notify(error)
      } finally {
        renderer?.dispose(true)
      }
    }
    src.src = 'lumia://thumbnail/' + id
    return () => { src.onload = null }
  }, [id, target])
  function addEffect(type: VideoEffectType) {
    const { tick } = state()
    const inside = target && tick >= target.start && tick < target.end
    const at = target && !inside ? target.start : tick
    const length = target ? Math.min(target.end - at, seconds * SECOND) : seconds * SECOND
    const ops = insertEffect(project, type, at, length)
    const last = ops.at(-1)
    if (last?.type === 'insert' && commit('添加' + videoEffects[type].label, ops, [last.clip.id])) seek(at)
  }
  return (
    <>
      <div className="visual-row">
        <select aria-label="特效分类" value={group} onChange={(event) => setGroup(event.target.value)}>
          {['全部', '光影', '氛围', '扭曲', '镜头'].map((category) => <option key={category}>{category}</option>)}
        </select>
        <select aria-label="特效长度" value={seconds} onChange={(e) => setSeconds(+e.target.value)}>
          {[.5, 1, 2, 3, 5, 10].map((n) => <option key={n} value={n}>{n} 秒</option>)}
        </select>
      </div>
      <input type="search" aria-label="搜索画面特效" placeholder="搜索特效名称或分类"
        value={search} onChange={(event) => setSearch(event.target.value)} />
      {matches.length === 0 ? (
        <div className="visual-row">
          <p role="status">没有匹配的特效</p>
          <Button className="small" onClick={() => {
            setSearch('')
            setGroup('全部')
          }}>清除筛选</Button>
        </div>
      ) : <p>点击添加到独立轨道，作用于下方的视频和图片。</p>}
      <div ref={container} className="effect-grid">
        {videoEffectType.options.map((type) => (
          <button type="button" className="effect-choice" key={type} hidden={!matches.includes(type)} onClick={() => addEffect(type)}
            draggable onDragStart={(event) => {
              event.dataTransfer.setData('application/x-lumia-effect', JSON.stringify({ type, seconds }))
              event.dataTransfer.effectAllowed = 'copy'
            }}>
            <span className="fx-preview">
              <img className="visual-cover" src={effectCover(type)} alt="" draggable={false} />
              {id && <canvas key={id} width={192} height={108} data-effect={type} />}
            </span>
            {videoEffects[type].label}
          </button>
        ))}
      </div>
    </>
  )
}

export function VideoEffects() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const [tab, setTab] = useState<'fx' | 'camera' | 'decor'>('fx')
  const [strength, setStrength] = useState(70)
  const media = allClips(project.tracks).filter(isPicture)
  const picked = media.filter((clip) => selected.includes(clip.id))
  const target = useEditor((s) => picked[0] ?? media.find((clip) => clip.start <= s.tick && s.tick < clip.end) ?? media[0])
  const targets = picked.length ? picked : target ? [target] : []
  const applyCamera = (move: CameraMove) => {
    try {
      const ops = targets.map((clip) => cameraMotion(project, clip, move, strength / 100))
      if (commit(cameraMoves[move], ops, targets.map((clip) => clip.id)) && target) seek(target.start)
    } catch (error) { notify(error) }
  }
  return (
    <div className="tool-library">
      <div className="text-family visual-tabs">
        <button type="button" aria-label="画面特效" aria-pressed={tab === 'fx'} onClick={() => setTab('fx')}><Sparkles size={14}/> 特效</button>
        <button type="button" aria-label="镜头运镜" aria-pressed={tab === 'camera'} onClick={() => setTab('camera')}><Camera size={14}/> 运镜</button>
        <button type="button" aria-label="智能包装" aria-pressed={tab === 'decor'} onClick={() => setTab('decor')}>包装</button>
      </div>
      {tab === 'decor' ? <SmartDecorations /> : tab === 'camera' ? (
        <>
          <Control label="运镜幅度" value={strength} min={5} max={100} unit="%" onChange={setStrength}/>
          <p>{targets.length ? `将替换 ${targets.length} 个画面片段的变换关键帧，可撤销。` : '请先添加视频或图片'}</p>
          <div className="effect-grid">
            {Object.entries(cameraMoves).map(([key, label]) => (
              <Button key={key} disabled={!target} onClick={() => applyCamera(key as CameraMove)}>{label}</Button>
            ))}
          </div>
        </>
      ) : <EffectSamples target={target} />}
    </div>
  )
}

function EffectParameter({ item, field, locked }: {
  item: EffectClip
  field: 'intensity' | 'speed'
  locked: boolean
}) {
  const tick = useEditor((s) => s.tick)
  const at = sourceTick(item, tick)
  const intensity = field === 'intensity'
  const name = intensity ? '特效强度' : '特效速度'
  const keyField = intensity ? 'intensityKeys' : 'speedKeys'
  const keys = item.fx[keyField] ?? []
  const value = linearKeyValue(keys, at, item.fx[field])
  const inside = tick >= item.start && tick < item.end
  const visible = keys.filter((key) => key.at >= item.in && key.at < item.out)
  const current = inside && visible.some((key) => key.at === at)
  const before = visible.findLast((key) => timelineTick(item, key.at) < tick)
  const after = visible.find((key) => timelineTick(item, key.at) > tick)
  const full = keys.length >= 128 && !current
  function writeKey(next: number, group?: string) {
    const changed = [...keys.filter((key) => key.at !== at), { at, value: next }].sort((a, b) => a.at - b.at)
    update({ ...item, fx: { ...item.fx, [keyField]: changed } }, group)
  }
  function removeKeys(all: boolean) {
    const rest = all ? [] : keys.filter((key) => key.at !== at)
    const fx = rest.length ? { ...item.fx, [keyField]: rest } : { ...item.fx, [keyField]: undefined, [field]: value }
    update({ ...item, fx })
  }
  return (
    <div className="keys flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <div className="grow min-w-0">
          <Control label={name} min={intensity ? 0 : .1} max={intensity ? 100 : 4}
            step={intensity ? 1 : .1} unit={intensity ? '%' : '×'} defaultValue={intensity ? 65 : 1}
            disabled={locked || (!!keys.length && (!inside || full))}
            value={intensity ? value * 100 : value}
            onChange={(n, group) => {
              const next = intensity ? n / 100 : n
              if (keys.length) writeKey(next, group)
              else update({ ...item, fx: { ...item.fx, [field]: next } }, group)
            }} />
        </div>
        <Tool icon={Diamond} label={(current ? '移除' : '添加') + name + '关键帧'} aria-pressed={current}
          disabled={locked || !inside || full} onClick={() => current ? removeKeys(false) : writeKey(value)} />
      </div>
      {!!keys.length && (
        <div className="flex items-center gap-1">
          <span className="grow">{visible.length} 个关键帧</span>
          <Tool icon={ChevronLeft} label={'上一' + name + '关键帧'} disabled={!before}
            onClick={() => before && seek(timelineTick(item, before.at))} />
          <Tool icon={ChevronRight} label={'下一' + name + '关键帧'} disabled={!after}
            onClick={() => after && seek(timelineTick(item, after.at))} />
          <Tool icon={Trash2} label={'清除' + name + '关键帧'} disabled={locked} onClick={() => removeKeys(true)} />
        </div>
      )}
    </div>
  )
}

export function FxProperties({ item }: { item: EffectClip }) {
  const fps = useEditor((s) => s.project.fps)
  const locked = useEditor((s) => !!s.project.tracks.overlay.find((track) => track.id === item.trackId)?.locked)
  function change(fx: Partial<VideoEffect>, group?: string) {
    update({ ...item, fx: { ...item.fx, ...fx } }, group)
  }
  return (
    <div className="properties"><section>
      <div className="visual-row"><h3>画面特效</h3><span>{timecode(item.end - item.start, fps)}</span></div>
      <select aria-label="特效类型" disabled={locked} value={item.fx.type} onChange={(e) => change({ type: videoEffectType.parse(e.target.value) })}>
        {videoEffectType.options.map((key) => <option key={key} value={key}>{videoEffects[key].label}</option>)}
      </select>
      <EffectParameter item={item} field="intensity" locked={locked} />
      <EffectParameter item={item} field="speed" locked={locked} />
      <Control label="淡入淡出" disabled={locked} min={0} max={3000} step={10} defaultValue={0} unit="ms" value={item.fx.fade / 120}
        onChange={(n,g) => change({ fade: n * 120 },g)} />
      <Button className="secondary" disabled={locked} onClick={() => change({
        intensity: .65, speed: 1, fade: 0, intensityKeys: undefined, speedKeys: undefined,
      })}>
        <RotateCcw size={14}/>重置特效
      </Button>
    </section></div>
  )
}

export function PortraitControls({ clip }: { clip: PictureClip }) {
  const [busy, setBusy] = useState(false)
  const portrait = clip.portrait
  async function track() {
    const project = state().project
    setBusy(true)
    try {
      const points = await window.lumia.trackFace(clip.assetId, clip.in, clip.out)
      if (state().project !== project) return notify('工程已更新，请重新追踪')
      if (!points.some((point) => point.confidence)) return notify('未检测到清晰正脸，请换一段素材')
      update({ ...clip, portrait: { smooth: .45, light: .2, slim: .15, ...portrait, points } })
    } catch (err) { notify(err) } finally { setBusy(false) }
  }
  return (
    <section>
      <div className="visual-row"><h3>人像美颜</h3>
        {portrait && <Tool icon={RotateCcw} label="移除美颜" onClick={() => update({ ...clip, portrait: undefined })} />}
      </div>
      <Button className="secondary" disabled={busy} onClick={() => void track()}>
        <ScanFace size={16}/>{busy ? '正在追踪主脸…' : portrait ? '重新追踪人脸' : '人脸追踪与美颜'}
      </Button>
      {portrait && <>
        <span className="visual-row"><Check size={13}/>已跟踪 {portrait.points.filter((p) => p.confidence).length} 个采样点</span>
        {([['smooth','磨皮'],['light','提亮'],['slim','瘦脸']] as const).map(([prop,label]) =>
          <Control key={prop} label={label} min={0} max={100} unit="%" value={portrait[prop] * 100}
            onChange={(n, g) => update({ ...clip, portrait: { ...portrait, [prop]: n / 100 } }, g)} />)}
      </>}
    </section>
  )
}

export function BatchControls() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const copied = useEditor((s) => s.copiedStyle)
  const clips = lanes(project.tracks).filter((track) => !track.locked)
    .flatMap((track) => track.clips).filter((clip) => selected.includes(clip.id))
  const gradeTargets = clips.filter((clip) => clip.kind !== 'audio' && clip.kind !== 'effect')
  const visuals = gradeTargets.filter((clip) => !isAdjustmentLayer(clip))
  const categories = new Set(clips.flatMap((clip) => pasteCategories(copied, clip)))
  const audio = clips.filter((clip) => clip.kind === 'audio' || clip.kind === 'video')
  const effects = clips.filter((clip) => clip.kind === 'effect')
  function transform(field: 'scale' | 'opacity' | 'volume' | 'rotation', value: number, group?: string) {
    const targets = field === 'volume' ? audio : visuals
    const ops = targets.map((c) => {
      const keyframes = field === 'volume' ? c.keyframes : c.keyframes?.map((key) =>
        ({ ...key, pose: { ...key.pose, [field]: value } }))
      return replace({ ...c, keyframes, transform: { ...c.transform, [field]: value } })
    })
    commit('批量修改属性', ops, undefined, group)
  }
  return (
    <div className="properties">
      <section>
        <h3>批量编辑 · {clips.length} 个片段</h3>
        {clips.length < selected.length && <p>已跳过 {selected.length - clips.length} 个锁定片段</p>}
        <div className="visual-row">
          <Button disabled={!clips.length} onClick={() => nudgeSelection(-1)}>左移一帧</Button>
          <Button disabled={!clips.length} onClick={() => nudgeSelection(1)}>右移一帧</Button>
        </div>
        {categories.size > 0 && (
          <div className="visual-row">
            <Button onClick={() => pasteClipAttributes(clips)}>
              {categories.size === 1 && categories.has('color') ? '批量粘贴调色' : '批量粘贴属性'}
            </Button>
            {categories.size > 1 && <Button onClick={() => openPasteDialog(clips)}>选择性粘贴…</Button>}
          </div>
        )}
      </section>
      {!!gradeTargets.length && <section>
        <h3>画面 · {visuals.length}{gradeTargets.length > visuals.length && '　调节图层 · ' + (gradeTargets.length - visuals.length)}</h3>
        {!!visuals.length && <>
          <Control label="统一缩放" min={5} max={400} defaultValue={100} unit="%" value={visuals[0].transform.scale * 100}
            onChange={(n, g) => transform('scale', n / 100, g)} />
          <Control label="统一透明度" min={0} max={100} defaultValue={100} unit="%" value={visuals[0].transform.opacity * 100}
            onChange={(n, g) => transform('opacity', n / 100, g)} />
          <Control label="统一旋转" min={-180} max={180} defaultValue={0} unit="°" value={visuals[0].transform.rotation}
            onChange={(n, g) => transform('rotation', n, g)} />
        </>}
        <div className="visual-row">
          {!!visuals.length && <Button onClick={() => commit('批量水平翻转', visuals.map((c) => replace({ ...c, flipH: !c.flipH })))}>水平翻转</Button>}
          <Button onClick={() => commit('批量清除调色', gradeTargets.map((c) => replace({ ...c, filter: undefined })))}>清除调色</Button>
        </div>
      </section>}
      {!!audio.length && <section>
        <Control label="统一音量" min={0} max={200} unit="%" value={audio[0].transform.volume * 100}
          onChange={(n,g) => transform('volume', n / 100, g)} />
      </section>}
      {!!effects.length && <section>
        <Control label="特效强度" min={0} max={100} unit="%" value={effects[0].fx.intensity * 100}
          onChange={(n,g) => commit('批量特效强度', effects.map((c) => replace({
            ...c, fx: { ...c.fx, intensity: n / 100, intensityKeys: c.fx.intensityKeys?.map((key) => ({ ...key, value: n / 100 })) },
          })), undefined, g)} />
      </section>}
    </div>
  )
}
