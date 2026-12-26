import { useMemo, useState } from 'react'
import { Check, Eye, Sparkles, Wand2 } from 'lucide-react'
import { planStyleCompare, type StyleCompareVariant } from '@lumia/editor-core'
import { Button, Modal } from '../../components/ui'
import { notify, set, useEditor } from './state'
import { aiSet, applyProposalWithMedia, useAI } from './assistantState'
import { useStudio } from '../style-skills/client'

export function StyleCompareModal() {
  const project = useEditor((s) => s.project)
  const mounted = useStudio((s) => s.active)
  const preview = useAI((s) => s.preview)
  const [previewId, setPreviewId] = useState<string>('')
  const [applying, setApplying] = useState(false)

  const { variants, error } = useMemo(() => {
    try {
      return { variants: planStyleCompare(project, mounted), error: '' }
    } catch (err) {
      return { variants: [] as StyleCompareVariant[], error: err instanceof Error ? err.message : String(err) }
    }
  }, [project, mounted])

  const previewVariant = (variant: StyleCompareVariant) => {
    if (previewId === variant.id && preview) {
      aiSet({ preview: undefined })
      setPreviewId('')
      return
    }
    aiSet({ preview: variant.previewProject })
    setPreviewId(variant.id)
    notify(`已在主画布加载「方案 ${variant.code} · ${variant.name}」实时预览，可关闭弹窗拖动时间线试看`, 'ok')
  }

  const adoptVariant = async (variant: StyleCompareVariant) => {
    setApplying(true)
    try {
      await applyProposalWithMedia(variant.proposal)
      set({ modal: null, panel: 'ai' })
      notify(`已生成「方案 ${variant.code} · ${variant.name}」完整剪辑提案，请审核后一键应用`, 'ok')
    } catch (err) {
      notify(err)
    } finally {
      setApplying(false)
    }
  }

  return (
    <Modal title="三方案风格对比预览（选好再剪完整视频）" className="modal-wide">
      <p className="text-xs text-[var(--muted)]">
        无需调整复杂参数：系统已针对当前时间线素材生成三套差异化剪辑方案，可直接对比节奏、镜头、字幕和音效统计，选中最喜欢的版本再执行全片剪辑。
      </p>
      {error && (
        <div className="problem" role="alert">
          <span>{error}</span>
        </div>
      )}
      <div className="grid grid-cols-3 gap-3 max-h-[62vh] overflow-auto">
        {variants.map((v) => {
          const isPreviewing = previewId === v.id && !!preview
          return (
            <div
              key={v.id}
              className="flex flex-col gap-2 p-3 rounded-lg border"
              style={{
                borderColor: isPreviewing ? 'var(--mint-9)' : 'var(--slate-6)',
                background: 'var(--base)',
              }}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="ai-chip">方案 {v.code}</span>
                <span className="text-xs text-[var(--muted)]">{v.stats.colorPreset}</span>
              </div>
              <strong className="text-sm">{v.name}</strong>
              <p className="text-xs text-[var(--muted)]">{v.tagline}</p>
              <ul className="text-xs flex flex-col gap-1 pl-4 list-disc text-[var(--ink)]">
                {v.bullets.map((b, idx) => (
                  <li key={idx}>{b}</li>
                ))}
              </ul>
              <div className="grid grid-cols-2 gap-1 text-xs p-2 rounded bg-[var(--slate-2)] border border-[var(--slate-4)] mt-auto">
                <span>镜头数：{v.stats.shots}</span>
                <span>推近：{v.stats.zooms} 次</span>
                <span>转场：{v.stats.transitions} 处</span>
                <span>音效：{v.stats.sounds} 个</span>
                <span>字幕：{v.stats.captions} 条</span>
                <span>溯源：{v.stats.decisions} 项</span>
              </div>
              <div className="flex gap-1.5 pt-1">
                <Button
                  className="secondary small grow"
                  aria-pressed={isPreviewing}
                  onClick={() => previewVariant(v)}
                >
                  <Eye size={13} />
                  {isPreviewing ? '恢复原片' : '预览效果'}
                </Button>
                <Button
                  className="primary small grow"
                  disabled={applying}
                  onClick={() => void adoptVariant(v)}
                >
                  {isPreviewing ? <Check size={13} /> : <Wand2 size={13} />}
                  采用此版
                </Button>
              </div>
            </div>
          )
        })}
      </div>
      <footer>
        <span className="text-xs text-[var(--muted)] flex items-center gap-1">
          <Sparkles size={13} />
          所有方案均支持逐步溯源、画布试看、一键撤销与继续手动微调
        </span>
        {preview && (
          <Button
            onClick={() => {
              aiSet({ preview: undefined })
              setPreviewId('')
            }}
          >
            退出对比预览
          </Button>
        )}
      </footer>
    </Modal>
  )
}
