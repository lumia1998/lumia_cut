import { useState } from 'react'
import { Film, LoaderCircle, Mic, Sparkles, Volume2, Wand2 } from 'lucide-react'
import {
  SECOND,
  filterCatalog,
  presetFilter,
  frame,
  initialTransform,
  snapFrame,
  transitionCatalog,
  type FilterPreset,
  type MediaAsset,
  type TimelineOperation as Op,
  type TransitionType,
} from '@lumia/core-schema'
import { buildProportionalKaraokeWords, insert, makeTrack, uid } from '@lumia/editor-core'
import { Button, Modal } from '../../components/ui'
import { commit, notify, set, state, useEditor } from './state'
import { useAI } from './assistantState'
import { useStudio } from '../style-skills/client'

export function TtsPanel() {
  const { status } = useAI()
  const p = useEditor((s) => s.project)
  const [text, setText] = useState('')
  const [provider, setProvider] = useState<'local' | 'magpie' | 'openai'>(
    status?.settings.provider === 'magpie' ? 'magpie' : 'local',
  )
  const [voice, setVoice] = useState('alloy')
  const [speed, setSpeed] = useState(1)
  const [busy, setBusy] = useState(false)

  const runTts = async () => {
    if (!text.trim()) return
    setBusy(true)
    try {
      const asset = await window.lumia.synthesizeSpeech(
        text.trim(),
        {
          provider,
          voice: provider === 'local' ? undefined : voice,
          speed,
        },
        p.settings.proxy,
      )
      const ops = [{ type: 'addAsset' as const, asset }, ...insert(state().project, asset, state().tick)]
      if (commit('文本朗读配音', ops)) {
        notify('已生成配音并添加到音轨', 'ok')
        setText('')
      }
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="mx-3 mb-2 p-2 rounded-md border border-[var(--slate-5)] bg-[var(--base)]">
      <summary className="cursor-pointer text-xs font-medium flex items-center gap-1 text-[var(--ink)]">
        <Volume2 size={13} />
        AI 文本朗读配音 (TTS)
      </summary>
      <div className="flex flex-col gap-2 mt-2">
        <div className="flex gap-1">
          <select
            aria-label="配音引擎"
            className="grow text-xs"
            value={provider}
            onChange={(e) => setProvider(e.target.value as typeof provider)}
          >
            <option value="local">本机免费离线配音 (Windows SAPI)</option>
            <option value="magpie">Magpie 网关 (/v1/audio/speech)</option>
            <option value="openai">OpenAI TTS (/v1/audio/speech)</option>
          </select>
          <select
            aria-label="配音语速"
            className="text-xs"
            value={speed}
            onChange={(e) => setSpeed(+e.target.value)}
          >
            {[0.8, 0.9, 1, 1.1, 1.25, 1.5].map((s) => (
              <option key={s} value={s}>
                {s}x
              </option>
            ))}
          </select>
        </div>
        {provider !== 'local' && (
          <select
            aria-label="配音音色"
            className="text-xs"
            value={voice}
            onChange={(e) => setVoice(e.target.value)}
          >
            {['alloy', 'nova', 'shimmer', 'echo', 'fable', 'onyx', 'coral', 'sage'].map((v) => (
              <option key={v} value={v}>
                音色：{v}
              </option>
            ))}
          </select>
        )}
        <textarea
          aria-label="朗读文本"
          placeholder="输入要合成为旁白配音的口播文案…"
          value={text}
          maxLength={2000}
          onChange={(e) => setText(e.target.value)}
        />
        <Button className="primary small" disabled={busy || !text.trim()} onClick={() => void runTts()}>
          {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Mic size={14} />}
          {busy ? '合成中…' : '生成配音并入轨'}
        </Button>
      </div>
    </details>
  )
}

interface StoryScene {
  narration: string
  visualPrompt: string
  durationSeconds: number
  transition?: TransitionType
  filter?: FilterPreset
}

export function ScriptToVideoModal() {
  const p = useEditor((s) => s.project)
  const { status } = useAI()
  const activeSkill = useStudio((s) => s.active)
  const [script, setScript] = useState('')
  const [scenes, setScenes] = useState<StoryScene[]>([])
  const [ttsMode, setTtsMode] = useState<'local' | 'magpie' | 'openai' | 'none'>(
    status?.settings.provider === 'magpie' ? 'magpie' : 'local',
  )
  const [karaoke, setKaraoke] = useState(true)
  const [busy, setBusy] = useState(false)
  const [stage, setStage] = useState('')

  const planStoryboard = async () => {
    if (!script.trim()) return
    setBusy(true)
    setStage('正在规划分镜脚本与转场节奏…')
    try {
      const styleHint = activeSkill ? JSON.stringify({
        name: activeSkill.name, defaults: activeSkill.defaults,
        actions: activeSkill.profile?.rules.filter((rule) => rule.enabled).map((rule) => rule.action),
      }).slice(0, 1900) : undefined
      const res = await window.lumia.generateStoryboard(script.trim(), styleHint)
      setScenes(res.scenes)
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
      setStage('')
    }
  }

  const assembleTimeline = async () => {
    if (!scenes.length) return
    setBusy(true)
    try {
      const visualAssets = state().project.assets.filter((a) => a.kind === 'video' || a.kind === 'image')
      const audioLane = makeTrack('audio')
      const captionLane = makeTrack('text')
      const ops: Op[] = []
      if (ttsMode !== 'none') ops.push({ type: 'addTrack', track: audioLane })
      ops.push({ type: 'addTrack', track: captionLane })

      let cursor = state().project.tracks.main.clips.reduce((m, c) => Math.max(m, c.end), 0)
      const fps = state().project.fps

      for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i]
        let audioAsset: MediaAsset | undefined
        let durTicks = snapFrame(Math.max(2, sc.durationSeconds) * SECOND, fps)

        if (ttsMode !== 'none' && sc.narration.trim()) {
          setStage(`合成第 ${i + 1}/${scenes.length} 镜配音…`)
          try {
            audioAsset = await window.lumia.synthesizeSpeech(
              sc.narration.trim(),
              { provider: ttsMode, speed: 1.05 },
              p.settings.proxy,
            )
            durTicks = Math.max(snapFrame(1.5 * SECOND, fps), snapFrame(audioAsset.durationTicks + Math.round(0.25 * SECOND), fps))
            const voiceTicks = Math.floor(audioAsset.durationTicks / frame(fps)) * frame(fps)
            if (!voiceTicks) throw Error('配音时长短于一帧')
            ops.push({ type: 'addAsset', asset: audioAsset })
            ops.push({
              type: 'insert',
              clip: {
                id: uid(),
                kind: 'audio',
                assetId: audioAsset.id,
                trackId: audioLane.id,
                start: cursor,
                end: cursor + voiceTicks,
                in: 0,
                out: voiceTicks,
                transform: { ...initialTransform },
              },
            })
          } catch (error) {
            throw Error('第 ' + (i + 1) + ' 镜配音失败，' + String(error))
          }
        }

        const trIn =
          i > 0 && sc.transition
            ? { type: sc.transition, durationTicks: transitionCatalog[sc.transition].defaultDuration }
            : undefined
        const fl = sc.filter ? presetFilter(sc.filter) : undefined

        // Place matching visual asset on main track, or a stylized graphic backdrop if no media imported yet
        if (visualAssets.length > 0) {
          const media = visualAssets.find((asset, position) => position >= i % visualAssets.length &&
            (asset.kind === 'image' || asset.durationTicks >= durTicks)) ??
            visualAssets.find((asset) => asset.kind === 'image' || asset.durationTicks >= durTicks) ?? visualAssets[i % visualAssets.length]
          const srcSpan = media.kind === 'video' ? Math.min(durTicks, media.durationTicks) : durTicks
          ops.push({
            type: 'insert',
            clip: {
              id: uid(),
              kind: media.kind === 'video' ? 'video' : 'image',
              assetId: media.id,
              trackId: state().project.tracks.main.id,
              start: cursor,
              end: cursor + srcSpan,
              in: 0,
              out: srcSpan,
              transform: { ...initialTransform },
              ...(trIn ? { transitionIn: trIn } : {}),
              ...(fl ? { filter: fl } : {}),
            },
          })
          let remaining = durTicks - srcSpan
          while (remaining >= frame(fps)) {
            const span = Math.min(remaining, srcSpan)
            if (span < frame(fps)) throw Error('素材时长过短')
            const start = cursor + durTicks - remaining
            ops.push({ type: 'insert', clip: {
              id: uid(), kind: 'video', assetId: media.id, trackId: p.tracks.main.id,
              start, end: start + span, in: 0, out: span, transform: { ...initialTransform }, filter: fl,
            } })
            remaining -= span
          }
        } else {
          const paletteList = ['blue', 'violet', 'amber', 'green'] as const
          ops.push({
            type: 'insert',
            clip: {
              id: uid(),
              kind: 'shape',
              version: 1,
              shape: 'rectangle',
              color: paletteList[i % paletteList.length],
              trackId: state().project.tracks.main.id,
              start: cursor,
              end: cursor + durTicks,
              in: 0,
              out: durTicks,
              transform: { ...initialTransform, scale: 3.6, opacity: 0.35 },
              ...(trIn ? { transitionIn: trIn } : {}),
            },
          })
        }

        // Synchronized stylized (optionally karaoke) subtitle on caption track
        if (sc.narration.trim()) {
          ops.push({
            type: 'insert',
            clip: {
              id: uid(),
              kind: 'text',
              version: 1,
              trackId: captionLane.id,
              start: cursor,
              end: cursor + durTicks,
              in: 0,
              out: durTicks,
              transform: { ...initialTransform, y: 0.34 },
              text: sc.narration.trim().slice(0, 500),
              color: 'white',
              hexColor: '#FFFFFF',
              strokeColor: '#000000',
              strokeWidth: 4,
              shadowBlur: 6,
              shadowColor: '#000000cc',
              bold: true,
              fontSize: 56,
              align: 'center',
              ...(karaoke
                ? {
                    karaoke: {
                      enabled: true,
                      highlightColor: '#FFE600',
                      words: buildProportionalKaraokeWords(sc.narration.trim(), durTicks),
                    },
                  }
                : {}),
            },
          })
        }

        cursor += durTicks
      }

      if (state().project !== p) throw Error('工程已变化，请重新编排')
      if (commit('AI 文案一键成片', ops)) {
        notify(`已生成 ${scenes.length} 个分镜、配音与同步字幕到时间线`, 'ok')
        set({ modal: null })
      }
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
      setStage('')
    }
  }

  return (
    <Modal title="AI 文案一键分镜成片" className="modal-wide">
      <div className="flex flex-col gap-3 max-h-[65vh] overflow-auto">
        <p className="text-xs text-[var(--muted)]">
          输入视频主题或完整口播文案，AI 将自动拆解分镜、匹配{activeSkill ? `「${activeSkill.name}」风格` : ''}转场与滤镜，并一键合成配音 + 同步字幕排上时间线。
        </p>
        <textarea
          aria-label="成片文案或主题"
          placeholder="例如：30秒科普为什么咖啡能提神，开头抓人，节奏明快，适合抖音竖屏…"
          rows={4}
          value={script}
          onChange={(e) => setScript(e.target.value)}
        />
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="flex items-center gap-1">
            配音：
            <select value={ttsMode} onChange={(e) => setTtsMode(e.target.value as typeof ttsMode)}>
              <option value="local">本机免费离线配音</option>
              <option value="magpie">Magpie TTS</option>
              <option value="openai">OpenAI TTS</option>
              <option value="none">不自动配音</option>
            </select>
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={karaoke} onChange={(e) => setKaraoke(e.target.checked)} />
            开启卡拉 OK 逐字高亮字幕
          </label>
          <div className="grow" />
          <Button className="secondary small" disabled={busy || !script.trim()} onClick={() => void planStoryboard()}>
            {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Sparkles size={14} />}
            生成分镜脚本
          </Button>
        </div>
        {stage && <p className="text-xs text-[var(--mint-11)]">{stage}</p>}
        {scenes.length > 0 && (
          <div className="flex flex-col gap-2">
            {scenes.map((sc, i) => (
              <div key={i} className="p-2 rounded-md border border-[var(--slate-6)] bg-[var(--base)] flex flex-col gap-1">
                <div className="flex items-center justify-between text-xs text-[var(--muted)]">
                  <span>第 {i + 1} 镜 / {sc.durationSeconds}s</span>
                  <span>
                    转场: {sc.transition ? transitionCatalog[sc.transition].label : '无'} / 滤镜:{' '}
                    {sc.filter ? filterCatalog[sc.filter].label : '原色'}
                  </span>
                </div>
                <input
                  aria-label={`第 ${i + 1} 镜旁白`}
                  value={sc.narration}
                  onChange={(e) =>
                    setScenes((prev) => prev.map((item, idx) => (idx === i ? { ...item, narration: e.target.value } : item)))
                  }
                />
              </div>
            ))}
          </div>
        )}
      </div>
      <footer>
        <span className="text-xs text-[var(--muted)]">
          {p.assets.some((a) => a.kind === 'video' || a.kind === 'image')
            ? `将自动复用工程内 ${p.assets.filter((a) => a.kind !== 'audio').length} 个画面素材`
            : '当前工程无画面素材，将自动铺设配色底板（后续可随时替换视频）'}
        </span>
        <Button className="primary" disabled={busy || !scenes.length} onClick={() => void assembleTimeline()}>
          <Film size={15} />
          <Wand2 size={14} />
          一键生成成片时间线
        </Button>
      </footer>
    </Modal>
  )
}
