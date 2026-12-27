import { useState } from 'react'
import { Sparkles } from 'lucide-react'
import { decorationMoments, planDecorations, stickerFrames } from '@lumia/editor-core'
import { Button } from '../../components/ui'
import { applyProposalWithMedia, useAI } from './assistantState'
import { ImageConnection } from './ImageConnection'
import { setImagePref, useImageStudio } from './imageQueue'
import { notify, state, useEditor } from './state'

export function SmartDecorations() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const { status, pending, planning } = useAI()
  const persistedModel = useImageStudio((s) => s.model)
  const [busy, setBusy] = useState(false)
  const [vision, setVision] = useState(false)
  const [words, setWords] = useState(true)
  const [sound, setSound] = useState(true)
  const [light, setLight] = useState(true)
  const [limit, setLimit] = useState(3)
  const [source, setSource] = useState<'emoji' | 'asset' | 'magpie'>('emoji')
  const [selectedAsset, setAsset] = useState('')
  const images = project.assets.filter((asset) => asset.kind === 'image')
  const models = (status?.magpieImage ?? status?.magpie)?.imageModels ?? []
  const configured = status?.settings.imageProvider === 'magpie' ? status.settings.imageModel : undefined
  const model = persistedModel || configured || models[0]?.id
  const canAnalyze = status?.settings.provider === 'magpie' && status.settings.shareFrames && !!status.settings.model
  const create = async () => {
    setBusy(true)
    try {
      const moments = decorationMoments(project, selected, limit)
      if (vision && canAnalyze) {
        const frames = stickerFrames(moments)
        if (!frames.length) throw Error('所选时段缺少可供分析的画面')
        const hints = await window.lumia.suggestStickers(frames.map(({ assetId, at }) => ({ assetId, at })))
        for (const hint of hints) {
          const moment = moments[frames[hint.index].index]
          moment.cue = hint.cue
          moment.subject = hint.subject
        }
      }
      if (project !== state().project || pending || useAI.getState().pending) throw Error('工程或提案已变化，请重试')
      const plan = planDecorations(project, moments, {
        source, model, assetId: selectedAsset || images[0]?.id, words, light, sound,
      })
      await applyProposalWithMedia(plan)
    } catch (error) { notify(error) } finally { setBusy(false) }
  }
  return (
    <div className="decorations">
      <p>{selected.length ? '在所选片段的时段内' : '在当前场景中'}按字幕、书签和音频峰值匹配表情与特效。</p>
      <label>素材来源
        <select aria-label="包装素材来源" value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
          <option value="emoji">本地表情</option>
          <option value="asset" disabled={!images.length}>素材库贴纸</option>
          <option value="magpie">Magpie 透明贴纸</option>
        </select>
      </label>
      {source === 'asset' && <select aria-label="包装贴纸图片" value={selectedAsset || images[0]?.id} onChange={(e) => setAsset(e.target.value)}>
        {images.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>}
      {source === 'magpie' && <>
        <ImageConnection />
        <select aria-label="包装生图模型" value={model ?? ''} onChange={(e) => setImagePref({ model: e.target.value })}>
          {model && !models.some((m) => m.id === model) && <option value={model}>{model}（目录外）</option>}
          {!model && <option value="">请先配置 Magpie 绘图模型</option>}
          {models.map((m) => <option key={m.id} value={m.id}>{m.magpieLabel || m.displayName || m.id}</option>)}
        </select>
        <p>确认提案后调用生图接口，每个落点一张，费用按所选线路计。</p>
      </>}
      <label>最多添加
        <select aria-label="包装数量" value={limit} onChange={(e) => setLimit(+e.target.value)}>
          {[1, 2, 3, 5, 8, 12].map((n) => <option key={n} value={n}>{n} 处</option>)}
        </select>
      </label>
      <label><input type="checkbox" checked={words} onChange={(e) => setWords(e.target.checked)}/> 重点字幕跟读</label>
      <label><input type="checkbox" checked={light} onChange={(e) => setLight(e.target.checked)}/> 匹配画面特效</label>
      <label><input type="checkbox" checked={sound} onChange={(e) => setSound(e.target.checked)}/> 搭配提示音效</label>
      <label title={canAnalyze ? '生成提案时发送采样帧给当前 Magpie 视觉模型' : '请先在 AI 设置选择 Magpie 视觉模型并允许共享画面'}>
        <input type="checkbox" checked={!!canAnalyze && vision} disabled={!canAnalyze} onChange={(e) => setVision(e.target.checked)}/>
        Magpie 看图选表情
      </label>
      {vision && canAnalyze && <p>生成提案时最多发送 {limit} 张采样帧到 {status.settings.model}。</p>}
      <Button className="primary" onClick={() => void create()} disabled={busy || !!pending || planning || (source === 'magpie' && !model)}>
        <Sparkles size={15}/>{busy ? '正在分析…' : pending ? '请先处理提案' : '生成包装提案'}
      </Button>
    </div>
  )
}
