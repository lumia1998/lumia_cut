import { useEffect, useMemo, useRef, useState } from 'react'
import { blackA } from '@radix-ui/colors'
import { Dialog, Portal, Overlay, Content, Title, Close } from '@radix-ui/react-dialog'
import { Camera, Download, ImagePlus, Scissors, Sparkles, X } from 'lucide-react'
import { allClips, frame, timecode, type MediaAsset } from '@lumia/core-schema'
import { sourceTick } from '@lumia/editor-core'
import { Button, Tool } from '../../components/ui'
import { set, state, useEditor, notify } from '../editor/state'
import { swatches, fontFamily } from '../editor/graphics'
import { Colors } from '../editor/Inspector'
import { TaskLine } from '../style-skills/Workshop'
import { studio, useStudio } from '../style-skills/client'

const styles = {
  outline: { name: '描边大字', stroke: 10, shadow: 0, box: false },
  label: { name: '色块标题', stroke: 0, shadow: 0, box: true },
  shadow: { name: '立体投影', stroke: 3, shadow: 9, box: false },
}
const imageUrl = (id: string) => 'lumia://reference/' + id
function loadImage(id: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.onload = () => resolve(image)
    image.onerror = () => reject(Error('封面素材读取失败'))
    image.src = imageUrl(id)
  })
}
function peak(asset: MediaAsset) {
  const { project } = state()
  const peaks = asset.waveform ?? []
  const transcript = project.transcripts.find((t) => t.assetId === asset.id)
  const scores = peaks.map((v, i) => {
    const at = Math.round((asset.durationTicks * (i + 0.5)) / peaks.length)
    const segment = transcript?.segments.find((s) => s.start <= at && s.end > at)
    return { at, score: v + (segment && /[？!！?哈]/.test(segment.text) ? 0.4 : 0) }
  })
  const maximum = scores.sort((a, b) => b.score - a.score)[0]
  return maximum?.score ? maximum.at : Math.floor(asset.durationTicks / 2)
}
export function Cover() {
  const p = useEditor((s) => s.project)
  const tick = useEditor((s) => s.tick)
  const selection = useEditor((s) => s.selected)
  const visuals = p.assets.filter((a) => a.kind !== 'audio')
  const clips = allClips(p.tracks).filter((c) => c.kind === 'image' || c.kind === 'video')
  const clip =
    clips.find((c) => selection.includes(c.id)) ?? clips.find((c) => tick >= c.start && tick < c.end)
  const [id, select] = useState(clip?.assetId ?? visuals[0]?.id ?? '')
  const current = visuals.find((a) => a.id === id)
  const [background, show] = useState<string>()
  const [subject, overlay] = useState<string>()
  const [usedTime, mark] = useState<number>()
  const [portrait, rotate] = useState(false)
  const [text, edit] = useState(p.name === '未命名项目' ? '' : p.name)
  const [style, template] = useState<keyof typeof styles>('outline')
  const [color, paint] = useState<keyof typeof swatches>('white')
  const [size, font] = useState(118)
  const [x, moveX] = useState(50)
  const [y, moveY] = useState(76)
  const [scale, zoom] = useState(100)
  const [subjectX, shift] = useState(50)
  const [crop, pan] = useState(50)
  const [ready, rendered] = useState(false)
  const [cutVisible, cut] = useState(true)
  const task = useStudio((s) => s.task)
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const width = portrait ? 1080 : 1920,
    height = portrait ? 1920 : 1080
  const chosen = styles[style]
  const contrast = color === 'black' ? swatches.white : swatches.black
  const face = '800 ' + size + 'px "' + fontFamily + '"'
  const lines = useMemo(() => {
    const context = document.createElement('canvas').getContext('2d')!
    context.font = face
    const rows = text.trim().split('\n')
    return rows.map((line, index) => {
      const measured = context.measureText(line).width
      const horizontalScale = Math.min(1, (width * 0.9) / Math.max(1, measured))
      return {
        line,
        measured,
        horizontalScale,
        cy: (height * y) / 100 + (index - (rows.length - 1) / 2) * size * 1.22,
      }
    })
  }, [face, text, width, height, size, y])
  const at = clip?.assetId === id && current?.kind === 'video' ? sourceTick(clip, tick) : 0
  const read = async (assetId?: string, time = 0, file?: File) => {
    const result = await studio({ action: 'frame', assetId, at: time, cutout: false }, file)
    if (result?.frame) {
      show(result.frame)
      overlay(undefined)
      mark(assetId ? time : undefined)
      pan(50)
    }
  }
  const removeBackground = async () => {
    if (!background) return
    const result = await studio({ action: 'frame', frameId: background, at: 0, cutout: true })
    if (result?.frame) {
      overlay(result.frame)
      cut(true)
      zoom(115)
    }
  }
  const photoPromise = useMemo(() => (background ? loadImage(background) : null), [background])
  const layerPromise = useMemo(() => (subject ? loadImage(subject) : null), [subject])
  useEffect(() => {
    if (!background) return
    let valid = true
    rendered(false)
    const draw = async () => {
      const [photo, layer] = await Promise.all([photoPromise, cutVisible ? layerPromise : null])
      if (!photo) return
      if (!valid || !canvas.current) return
      const ctx = canvas.current.getContext('2d')!
      ctx.clearRect(0, 0, width, height)
      const ratio = Math.max(width / photo.width, height / photo.height)
      const w = photo.width * ratio,
        h = photo.height * ratio
      const left = ((width - w) * crop) / 100,
        top = ((height - h) * crop) / 100
      ctx.drawImage(photo, left, top, w, h)
      if (layer) {
        ctx.fillStyle = blackA.blackA9
        ctx.fillRect(0, 0, width, height)
        const factor = scale / 100
        ctx.drawImage(
          layer,
          left + w / 2 - (w * factor) / 2 + (width * (subjectX - 50)) / 100,
          top + h * (1 - factor),
          w * factor,
          h * factor,
        )
      }
      ctx.font = face
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.lineJoin = 'round'
      for (const { line, measured, horizontalScale, cy } of lines) {
        if (!line) continue
        ctx.save()
        ctx.translate((width * x) / 100, cy)
        ctx.scale(horizontalScale, 1)
        if (chosen.box) {
          ctx.fillStyle = contrast
          ctx.fillRect(-measured / 2 - 25, -size * 0.6, measured + 50, size * 1.2)
        }
        if (chosen.shadow) {
          ctx.fillStyle = contrast
          ctx.fillText(line, chosen.shadow, chosen.shadow)
        }
        if (chosen.stroke) {
          ctx.lineWidth = chosen.stroke
          ctx.strokeStyle = contrast
          ctx.strokeText(line, 0, 0)
        }
        ctx.fillStyle = swatches[color]
        ctx.fillText(line, 0, 0)
        ctx.restore()
      }
      rendered(true)
    }
    void draw().catch(notify)
    return () => {
      valid = false
    }
  }, [
    width,
    height,
    background,
    photoPromise,
    layerPromise,
    cutVisible,
    crop,
    scale,
    subjectX,
    face,
    lines,
    x,
    size,
    color,
    chosen,
    contrast,
  ])
  const save = async () => {
    const output = canvas.current
    if (!output || !ready) return
    const image = await new Promise<Blob | null>((resolve) => output.toBlob(resolve, 'image/png'))
    if (image) await studio({ action: 'cover', png: new Uint8Array(await image.arrayBuffer()) })
  }
  const hot = () => {
    if (!current) return
    const marks = p.bookmarks.filter(
      (b) => clip && clip.assetId === id && b.at >= clip.start && b.at < clip.end,
    )
    const point = marks.length && clip ? sourceTick(clip, marks[0].at) : peak(current)
    // Also auto-fill punchy headline from transcript hook if title is empty
    if (!text.trim()) {
      const tr = p.transcripts.find((t) => t.assetId === current.id)
      const hook =
        tr?.segments.find((s) => /[!！?？]|核心|关键|第一|必看/.test(s.text)) ?? tr?.segments[0]
      if (hook) edit(hook.text.replace(/[，。！？、]+$/, '').slice(0, 24))
    }
    void read(id, Math.max(0, Math.min(point, current.durationTicks - frame(p.fps))))
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) set({ modal: null })
      }}
    >
      <Portal>
        <Overlay className="scrim" />
        <Content className="modal cover-modal" aria-describedby={undefined}>
          <div className="flex items-center gap-2">
            <Title>封面工坊</Title>
            <div className="grow" />
            <div className="cover-tabs">
              <Button aria-pressed={!portrait} onClick={() => rotate(false)}>
                16:9
              </Button>
              <Button aria-pressed={portrait} onClick={() => rotate(true)}>
                9:16
              </Button>
            </div>
            <Close asChild>
              <Tool icon={X} label="关闭封面工坊" />
            </Close>
          </div>
          <div className="cover-body">
            <div
              className="cover-canvas"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                if (e.dataTransfer.files.length) void read(undefined, 0, e.dataTransfer.files[0])
              }}
            >
              <canvas
                ref={canvas}
                width={width}
                height={height}
                hidden={!background}
                aria-label="封面预览"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId)
                }}
                onPointerMove={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    const box = e.currentTarget.getBoundingClientRect()
                    moveX(
                      Math.round(Math.max(0, Math.min(100, ((e.clientX - box.left) / box.width) * 100))),
                    )
                    moveY(
                      Math.round(Math.max(0, Math.min(100, ((e.clientY - box.top) / box.height) * 100))),
                    )
                  }
                }}
              />
              {!background && (
                <button className="empty" onClick={() => read()}>
                  <ImagePlus size={30} />
                  上传图片或从视频抽帧
                </button>
              )}
            </div>
            <aside className="cover-settings">
              <div className="flex items-center justify-between">
                <h3>画面</h3>
                <Button disabled={!!task} onClick={() => read()}>
                  <ImagePlus size={15} />
                  上传封面
                </Button>
              </div>
              {visuals.length > 0 && (
                <>
                  <select aria-label="封面素材" value={id} onChange={(e) => select(e.target.value)}>
                    {visuals.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                  <div className="flex gap-2">
                    <Button className="secondary grow" disabled={!!task} onClick={() => read(id, at)}>
                      <Camera size={15} />
                      {current?.kind === 'video' ? '抽取当前帧' : '使用图片'}
                    </Button>
                    <Button
                      className="secondary grow"
                      disabled={!!task || current?.kind !== 'video'}
                      onClick={hot}
                    >
                      <Sparkles size={15} />
                      高能帧
                    </Button>
                  </div>
                </>
              )}
              {usedTime !== undefined && <p className="time">素材时间 {timecode(usedTime, p.fps)}</p>}
              <label>
                裁切位置
                <input type="range" min={0} max={100} value={crop} onChange={(e) => pan(+e.target.value)} />
              </label>
              <Button
                className="secondary"
                disabled={!background || !!task}
                onClick={subject ? () => cut(!cutVisible) : removeBackground}
              >
                <Scissors size={15} />
                {subject ? (cutVisible ? '隐藏主体' : '显示主体') : '主体抠图'}
              </Button>
              {subject && cutVisible && (
                <>
                  <label>
                    主体大小
                    <input
                      type="range"
                      min={40}
                      max={200}
                      value={scale}
                      onChange={(e) => zoom(+e.target.value)}
                    />
                  </label>
                  <label>
                    主体位置
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={subjectX}
                      onChange={(e) => shift(+e.target.value)}
                    />
                  </label>
                </>
              )}
              <h3>标题</h3>
              <textarea
                aria-label="封面标题"
                placeholder="输入封面标题"
                maxLength={150}
                value={text}
                onChange={(e) => edit(e.target.value)}
              />
              <div className="cover-templates">
                {(Object.keys(styles) as (keyof typeof styles)[]).map((key) => (
                  <button
                    key={key}
                    className={'cover-' + key}
                    aria-pressed={style === key}
                    onClick={() => template(key)}
                  >
                    <strong>Aa</strong>
                    {styles[key].name}
                  </button>
                ))}
              </div>
              <Colors value={color} onChange={paint} />
              <label>
                字号
                <input
                  type="range"
                  min={32}
                  max={280}
                  value={size}
                  onChange={(e) => font(+e.target.value)}
                />
              </label>
              <label>
                水平位置
                <input type="range" min={0} max={100} value={x} onChange={(e) => moveX(+e.target.value)} />
              </label>
              <label>
                垂直位置
                <input type="range" min={0} max={100} value={y} onChange={(e) => moveY(+e.target.value)} />
              </label>
            </aside>
          </div>
          <footer>
            <span>
              {width} × {height} / PNG
            </span>
            <TaskLine />
            <Button className="primary" disabled={!ready || !!task} onClick={save}>
              <Download size={16} />
              保存封面
            </Button>
          </footer>
        </Content>
      </Portal>
    </Dialog>
  )
}
