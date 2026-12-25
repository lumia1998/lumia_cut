import { useState } from 'react'
import {
  duration,
  type ExchangeFormat,
  type TimelinePreview,
  type TimelineOperation,
} from '@lumia/core-schema'
import { Button, Modal } from '../../components/ui'
import { commit, state, useEditor, set, notify } from '../editor/state'
import { invokeStudio, useStudio } from '../style-skills/client'
import { TaskLine } from '../style-skills/Workshop'
export function ExchangeDialog() {
  const [format, choose] = useState<ExchangeFormat>('otio')
  const [preview, show] = useState<TimelinePreview>()
  const [message, report] = useState('')
  const busy = useStudio((s) => !!s.task)
  const p = useEditor((s) => s.project)
  const run = async (command: Parameters<typeof invokeStudio>[0]) => {
    report('')
    try {
      const result = await invokeStudio(command)
      if (result.preview) show(result.preview)
      if (result.output) report([result.output, ...(result.warnings ?? [])].join('\n'))
      if (result.imported) {
        const { assets, scene, fps, canvas } = result.imported
        const current = state().project
        const ops: TimelineOperation[] = assets.map((asset) => ({ type: 'addAsset', asset }))
        if (!duration(current.tracks) && !current.otherScenes.length)
          ops.push({ type: 'format', fps, canvas })
        ops.push({ type: 'importScene', scene })
        if (commit('导入时间线', ops, [])) {
          set({ modal: null })
          notify('已导入新场景', 'ok')
        } else report(state().message ?? '导入失败')
      }
    } catch (error) {
      report(error instanceof Error ? error.message : String(error))
    }
  }
  return (
    <Modal title="时间线互导">
      <Button className="secondary" disabled={busy} onClick={() => run({ action: 'readTimeline' })}>
        选择时间线文件
      </Button>
      {preview && (
        <>
          <h3>
            {preview.name} / {preview.trackCount} 轨 / {preview.clipCount} 个片段
          </h3>
          <div style={{ maxHeight: '32vh', overflow: 'auto' }}>
            {preview.sources.map((s, index) => (
              <div className="field" key={index}>
                <span className="truncate" title={s.path}>
                  {s.missing ? '缺失 / ' : ''}
                  {s.name}
                </span>
                <Button
                  disabled={busy}
                  onClick={() => run({ action: 'locateSource', token: preview.token, index })}
                >
                  重新链接
                </Button>
              </div>
            ))}
          </div>
          <p>{preview.warnings.join('。')}</p>
          <Button
            className="primary"
            disabled={busy || preview.sources.some((s) => s.missing)}
            onClick={() => run({ action: 'importTimeline', token: preview.token, proxy: p.settings.proxy })}
          >
            导入为新场景
          </Button>
        </>
      )}
      <label className="field">
        导出当前场景
        <select
          aria-label="时间线格式"
          value={format}
          onChange={(e) => choose(e.target.value as ExchangeFormat)}
        >
          <option value="otio">OpenTimelineIO</option>
          <option value="fcpxml">Final Cut Pro XML</option>
          <option value="jianying">剪映明文草稿</option>
        </select>
      </label>
      <p>引用本地原片，导出视频、图片和音频轨道。</p>
      <Button
        disabled={busy || !duration(p.tracks)}
        className="secondary"
        onClick={() => run({ action: 'writeTimeline', format })}
      >
        导出时间线
      </Button>
      <TaskLine />
      {message && (
        <p role="status" style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
          {message}
        </p>
      )}
    </Modal>
  )
}
