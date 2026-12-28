import { useLayoutEffect } from 'react'
import { Mic, Square, X } from 'lucide-react'
import { create } from 'zustand'
import { duration, frame, maxVoiceoverSeconds, SECOND, snapFrame } from '@lumia/core-schema'
import { insert, timelineRows } from '@lumia/editor-core'
import { Tool } from '../../components/ui'
import { useAI } from './assistantState'
import { commit, isBusy, notify, set, state, useEditor } from './state'
import './voiceover.css'

type Phase = 'request' | 'countdown' | 'recording' | 'saving'
type Status = { phase: Phase; seconds: number; level: number }

function previewBusy() {
  const { project } = state()
  const { recording, preview, pending, capture } = useAI.getState()
  return recording ||
    (preview?.id === project.id && (!pending || pending.baseRevision === project.revision)) ||
    (capture?.id === project.id && capture.sceneId === project.sceneId)
}

function createTake(report: (status?: Status) => void) {
  const { project, tick } = state()
  const start = snapFrame(tick, project.fps)
  const step = frame(project.fps)
  const end = duration(project.tracks)
  const available = Math.min(86400 * SECOND - start, maxVoiceoverSeconds * SECOND)
  const chunks: Blob[] = []
  let phase: Phase = 'request'
  let released = false
  let stream: MediaStream | undefined
  let context: AudioContext | undefined
  let recorder: MediaRecorder | undefined
  let timer: number | undefined
  let deadline: number | undefined
  let savingId: string | undefined
  let updating = false

  function position(at: number, playing = false) {
    updating = true
    set({ tick: at, playing })
    updating = false
  }

  function releaseMic() {
    clearInterval(timer)
    clearTimeout(deadline)
    stream?.getTracks().forEach((track) => {
      track.onended = null
      track.stop()
    })
    stream = undefined
    void context?.close().catch(() => {})
    context = undefined
  }

  function release(message?: string) {
    if (released) return
    released = true
    offEditor()
    offAI()
    offClose()
    window.removeEventListener('pagehide', cancel)
    if (recorder) {
      recorder.ondataavailable = recorder.onerror = recorder.onstop = null
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop()
        } catch {
          // A disconnected device may have stopped the recorder already.
        }
      }
    }
    releaseMic()
    chunks.length = 0
    if (savingId) void window.lumia.finishVoiceover(savingId, false).catch(() => {})
    if (phase === 'recording' && state().project === project) position(start)
    report()
    if (message) notify(message)
  }

  const offEditor = useEditor.subscribe((next, previous) => {
    if (phase === 'saving') {
      if (next.project.id !== project.id || next.project.sceneId !== project.sceneId)
        release('工程或场景已切换，已取消旁白保存')
      return
    }
    if (next.project !== project || next.modal) return release('已取消旁白录制')
    if (updating || (next.tick === previous.tick && next.playing === previous.playing)) return
    if (phase === 'recording') {
      // The preview clock pauses at the last frame. Narration can extend past it.
      if (previous.playing && (next.playing || next.tick === end)) return
      stop()
    } else release('播放位置已改变，已取消旁白录制')
  })
  const offAI = useAI.subscribe(() => {
    if (phase !== 'saving' && previewBusy()) release('预览或麦克风已被占用，已取消旁白录制')
  })
  const cancel = () => release()
  const offClose = window.lumia.onClose(cancel)
  window.addEventListener('pagehide', cancel)

  async function save() {
    if (released) return
    if (phase !== 'saving' || !chunks.length) return release('未收到有效录音，请检查麦克风')
    try {
      const data = await new Blob(chunks).arrayBuffer()
      chunks.length = 0
      if (released) return
      const takeId = crypto.randomUUID()
      savingId = takeId
      const asset = await window.lumia.saveVoiceover(project.id, takeId, new Uint8Array(data), project.settings.proxy)
      if (released) return
      savingId = undefined
      let committed = false
      try {
        // Other edits may have changed the track layout while the take was encoding.
        const current = state().project
        if (current.id !== project.id || current.sceneId !== project.sceneId) return release()
        const at = snapFrame(start, current.fps)
        const length = Math.min(available, asset.durationTicks, 86400 * SECOND - at)
        if (length < frame(current.fps)) return release('旁白不足一帧，请重新录制')
        const spot = { boundary: timelineRows(current.tracks).length }
        const ops = insert(current, asset, at, spot, length)
        const selected = ops.flatMap((op) => op.type === 'insert' ? [op.clip.id] : [])
        // Detach before publishing our own change, including its undo/redo entry.
        release()
        committed = commit('录制旁白', [{ type: 'addAsset', asset }, ...ops], selected)
        if (committed) notify('旁白已添加到独立音轨', 'ok')
      } finally {
        await window.lumia.finishVoiceover(takeId, committed)
      }
    } catch (error) {
      if (released) return
      savingId = undefined
      release()
      notify(error)
    }
  }

  function stop() {
    if (released || phase !== 'recording' || !recorder) return
    phase = 'saving'
    report({ phase, seconds: 0, level: 0 })
    position(start)
    // Keep the data and stop handlers until the final MediaRecorder chunk arrives.
    try {
      recorder.stop()
    } catch {
      return release('录音已中断，请检查麦克风')
    }
    releaseMic()
  }

  async function begin() {
    if (available < step) return release('播放头已到时间线上限，请向前移动')
    position(start)
    report({ phase, seconds: 0, level: 0 })
    try {
      const input = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      })
      if (released) return input.getTracks().forEach((track) => track.stop())
      stream = input
      const mic = input.getAudioTracks()[0]
      if (mic?.readyState !== 'live') return release('未找到可用的麦克风')
      mic.onended = () => release('麦克风已断开，已取消旁白录制')
      const capture = new MediaRecorder(input, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 128000 })
      recorder = capture
      capture.ondataavailable = ({ data }) => {
        if (data.size) chunks.push(data)
      }
      capture.onerror = () => release('麦克风录制失败，请检查设备')
      capture.onstop = () => void save()

      context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 1024
      context.createMediaStreamSource(input).connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      await context.resume()
      if (released) return
      phase = 'countdown'
      let origin = performance.now() + 3000
      const update = () => {
        if (released || phase === 'saving') return
        const now = performance.now()
        if (phase === 'countdown' && now >= origin) {
          try {
            capture.start(1000)
          } catch {
            return release('无法开始录制，请检查麦克风')
          }
          phase = 'recording'
          origin = now
          deadline = window.setTimeout(stop, available * 1000 / SECOND)
          position(start, start < end)
        }
        const elapsed = (now - origin) / 1000
        if (phase === 'recording' && !state().playing) {
          const offset = Math.floor(Math.min(available, elapsed * SECOND) / step) * step
          if (start + offset > state().tick) position(start + offset)
        }
        analyser.getFloatTimeDomainData(samples)
        let peak = 0
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
        report({ phase, seconds: Math.abs(Math.floor(elapsed)), level: Math.min(1, Math.sqrt(peak)) })
      }
      update()
      timer = window.setInterval(update, 50)
    } catch (error) {
      if (released) return
      release(error instanceof DOMException && error.name === 'NotAllowedError'
        ? '麦克风权限被拒绝，请允许麦克风访问后重试'
        : '无法使用麦克风，请检查设备和录音权限')
    }
  }
  return { begin, stop, cancel }
}

// A stopped take belongs to the editor until it is committed or explicitly cancelled.
const useVoiceover = create<{ take?: ReturnType<typeof createTake>; status?: Status }>(() => ({}))

export function Voiceover() {
  const { take, status } = useVoiceover()
  const busy = useEditor((s) => isBusy(s.job) || !!s.queueActive)
  useLayoutEffect(() => () => {
    const active = useVoiceover.getState()
    if (active.status?.phase !== 'saving') active.take?.cancel()
  }, [])
  function begin() {
    if (useVoiceover.getState().take || state().modal) return
    if (previewBusy()) return notify('请先结束 AI 录音或预览')
    const recording = createTake((next) => {
      useVoiceover.setState({ take: next ? recording : undefined, status: next })
    })
    void recording.begin()
  }
  if (!status) return (
    <Tool icon={Mic} size={14} label="录制旁白" disabled={busy} onClick={begin}
      title={`录制旁白 · 3 秒后从播放头开始，最长 ${maxVoiceoverSeconds / 60} 分钟`} />
  )
  const { phase, seconds, level } = status
  const elapsed = [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':')
  return (
    <div className="voiceover" role="group" aria-label="旁白录制">
      <span role="status">
        {phase === 'request' && '等待麦克风'}
        {phase === 'countdown' && `倒计时 ${seconds}`}
        {phase === 'recording' && <><i />{elapsed}</>}
        {phase === 'saving' && '正在保存旁白'}
      </span>
      {(phase === 'countdown' || phase === 'recording') && <meter aria-label="麦克风音量" value={level} />}
      {phase === 'recording' && (
        <Tool icon={Square} size={12} label="停止录制" onClick={() => take?.stop()}><span>停止</span></Tool>
      )}
      <Tool icon={X} label="取消录制" onClick={() => take?.cancel()} />
    </div>
  )
}
