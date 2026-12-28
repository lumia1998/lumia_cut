import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  Check,
  CloudDownload,
  LoaderCircle,
  Mic,
  PlugZap,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  Wand2,
} from 'lucide-react'
import {
  allClips,
  filterCatalog,
  frame,
  snapFrame,
  timecode,
  transitionCatalog,
  videoEffects,
  type AiJob,
  type ApiProtocol,
  type AssistantSettings,
  type Clip,
  type DiscoveredModel,
  type ImageApiProtocol,
  type MemoryChange,
  type MemoryFilter,
  type MemorySnapshot,
  type OnlineMedia,
  type ProjectSummary,
  type ProviderProbe,
  type ServiceName,
  type Transcript,
  type WorkshopChatContext,
} from '@lumia/core-schema'
import {
  assistantPatch,
  autoSelectBestTakes,
  buildRoughCutProposal,
  captions,
  cut,
  editText,
  generateCutdownVersions,
  importSubtitlesOps,
  occurrenceWords,
  parseSubtitleFile,
  proposalGroups,
  proposeInsertBroll,
  removeSilenceGaps,
  removeTranscriptOccurrence,
  replace,
  splitShortCaptions,
  timelineTick,
  transcriptCues,
  transcriptOccurrences,
} from '@lumia/editor-core'
import { Button, Tool, Modal } from '../../components/ui'
import { commit, notify, seek, set, state, useEditor } from './state'
import { useStudio } from '../style-skills/client'
import {
  aiSet,
  applyStyle,
  analyze,
  ask,
  cancelJob,
  cancelPlanning,
  changes,
  clearChat,
  decide,
  decideSelected,
  enqueue,
  propose,
  record,
  recordStyleFeedback,
  refresh,
  revert,
  savePreferences,
  selectGroups,
  togglePreview,
  useAI,
} from './assistantState'

function Progress({ job }: { job: AiJob }) {
  return (
    <div className="ai-progress-card">
      <div className="ai-progress">
        <div className="grow min-w-0">
          <p className="truncate">{job.stage}</p>
          <progress value={job.progress} max={1} />
        </div>
        <Tool icon={Square} label="取消任务" size={13} onClick={() => cancelJob(job.id)} />
      </div>
      {job.trace && job.trace.length > 0 && (
        <ul className="ai-trace" aria-label="AI 执行步骤">
          {job.trace.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

function summarizeClipDiff(clip: Clip, prev?: Clip): string[] {
  const tags: string[] = []
  if (prev && !!clip.unlinked !== !!prev.unlinked) tags.push(clip.unlinked ? '取消主轨联动' : '恢复主轨联动')
  if (clip.kind === 'effect') tags.push(videoEffects[clip.fx.type].label)
  if (clip.kind === 'text') {
    tags.push(`文字「${clip.text.slice(0, 14)}${clip.text.length > 14 ? '…' : ''}」`)
    if (clip.effect) tags.push('花字动效')
  }
  if ('transitionIn' in clip && clip.transitionIn && clip.transitionIn.type !== (prev && 'transitionIn' in prev ? prev.transitionIn?.type : undefined)) {
    tags.push(`入场:${transitionCatalog[clip.transitionIn.type].label}`)
  }
  if ('transitionOut' in clip && clip.transitionOut && clip.transitionOut.type !== (prev && 'transitionOut' in prev ? prev.transitionOut?.type : undefined)) {
    tags.push(`退场:${transitionCatalog[clip.transitionOut.type].label}`)
  }
  if ('filter' in clip && clip.filter && clip.filter.preset !== 'none' && clip.filter.preset !== (prev && 'filter' in prev ? prev.filter?.preset : undefined)) {
    tags.push(`滤镜:${filterCatalog[clip.filter.preset].label}`)
  }
  if ('speed' in clip && clip.speed && clip.speed !== 1 && clip.speed !== (prev && 'speed' in prev ? prev.speed : 1)) {
    tags.push(`变速:${Number(clip.speed.toFixed(2))}x`)
  }
  if ('reversed' in clip && clip.reversed && !(prev && 'reversed' in prev && prev.reversed)) {
    tags.push('倒放')
  }
  if ('audioFade' in clip && clip.audioFade && (clip.audioFade.fadeIn || clip.audioFade.fadeOut)) {
    tags.push('音频淡入淡出')
  }
  return tags
}

export function Copilot({
  scope = 'editor',
  workshop,
  draft,
}: {
  scope?: 'editor' | 'workshop'
  workshop?: WorkshopChatContext
  draft?: { text: string; onChange: (text: string) => void }
}) {
  const { messages, workshopMessages, pending, confirmed, recording, status, undoRevision, region,
    jobs: tasks, checkedGroups, selection, remaining } = useAI()
  const jobs = tasks.filter((job) => job.scope === scope)
  const list = scope === 'workshop' ? workshopMessages : messages
  const [localText, setLocalText] = useState('')
  const text = draft?.text ?? localText
  const edit = draft?.onChange ?? setLocalText
  const bottom = useRef<HTMLDivElement>(null)
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const mountedSkill = useStudio((s) => s.active)
  const planning = useAI((store) => store.planning)
  const preview = useAI((store) => store.preview)
  const lastDecisions = useAI((store) => store.lastDecisions)
  const [strength, setStrength] = useState(1)
  const groups = useMemo(() => (pending ? proposalGroups(pending) : []), [pending])
  const allChecked = groups.length > 0 && checkedGroups.length === groups.length
  const toggleGroup = (idx: number) => {
    selectGroups(checkedGroups.includes(idx) ? checkedGroups.filter((i) => i !== idx) : [...checkedGroups, idx])
  }
  const confirming = confirmed === checkedGroups.join()
  const streamingJob = jobs.find((j) => j.kind === 'chat' && j.partial)
  const conflict = scope === 'editor' && pending && pending.baseRevision !== project.revision
  const reviewing = scope === 'editor' && (!!pending || !!planning)
  useEffect(() => {
    setLocalText('')
  }, [project.id, project.sceneId, scope, workshop?.skillId, workshop?.referenceId, workshop?.evidenceId])
  useEffect(() => {
    if (scope === 'editor' && pending) {
      bottom.current?.scrollIntoView({ block: 'end' })
      return
    }
    const listElement = bottom.current?.parentElement
    if (listElement && (list.length || streamingJob)) listElement.scrollTop = listElement.scrollHeight
  }, [scope, list, pending, streamingJob?.partial])
  const action = (index: number) => (
    <div className="review-actions">
      <Button disabled={planning} onClick={() => decide(index, false)}>{index === -1 ? '全部拒绝' : '拒绝'}</Button>
      <Button disabled={!!conflict || planning || !selection} className="primary small" onClick={() => decide(index, true)}>
        <Check size={14} />
        {confirming ? '确认修改' : index === -1 ? '全部接受' : '接受'}
      </Button>
    </div>
  )
  const suggestions =
    scope === 'workshop'
      ? [
          '查看当前参考视频的高光和切点信息',
          '把 00:00 到 00:08 这段的快切与转场技巧学下来保存为凭证',
          '结合已有凭证，帮我总结三条可直接执行的剪辑规则写入总纲',
        ]
      : ['在这里添加书签', '分割当前片段', '把当前片段后面两秒删掉', '按挂载的风格技能给当前画面加转场和滤镜']

  const settings = status?.settings
  const magpieProbe = status?.magpie
  const magpieModels = magpieProbe?.ok ? (magpieProbe.discovered ?? []) : []
  const activeDiscovered = settings
    ? magpieModels.find((m) => m.id === settings.model)
    : undefined
  const activeRouteProto: ApiProtocol | undefined = settings
    ? ((settings.model ? settings.routeProtocols?.[magpieRouteKey(settings.model)] : undefined) ??
        settings.protocol ??
        'auto')
    : undefined
  const effectiveProtoBadge =
    activeRouteProto && activeRouteProto !== 'auto'
      ? protocolShortLabels[activeRouteProto]
      : activeDiscovered?.recommendedProtocol
        ? protocolShortLabels[activeDiscovered.recommendedProtocol]
        : undefined

  const quickSwitchModel = async (nextModelId: string) => {
    if (!settings) return
    const target = magpieModels.find((m) => m.id === nextModelId)
    const routeProto = settings.routeProtocols?.[magpieRouteKey(nextModelId)] ?? 'auto'
    const nextReasoning = target?.supportedReasoningLevels?.length
      ? settings.reasoningLevel && target.supportedReasoningLevels.includes(settings.reasoningLevel)
        ? settings.reasoningLevel
        : target.defaultReasoningLevel
      : undefined
    const nextSettings: AssistantSettings = {
      ...settings,
      provider: 'magpie',
      endpoint: settings.endpoint || magpieProbe?.endpoint || 'http://127.0.0.1:3425',
      model: nextModelId,
      protocol: routeProto,
      ...(nextReasoning ? { reasoningLevel: nextReasoning } : { reasoningLevel: undefined }),
    }
    try {
      await savePreferences(nextSettings)
    } catch (error) {
      notify(error)
    }
  }

  return (
    <div className="copilot">
      {settings && (
        <div className="ai-model-bar">
          {settings.provider === 'magpie' && magpieModels.length > 0 ? (
            <>
              <span className="ai-chip magpie" title={magpieProbe?.endpoint}>
                <PlugZap size={12} />
                Magpie
              </span>
              <select
                aria-label="当前 AI 模型"
                className="ai-quick-select grow"
                value={settings.model}
                onChange={(e) => void quickSwitchModel(e.target.value)}
              >
                {!magpieModels.some((m) => m.id === settings.model) && settings.model && (
                  <option value={settings.model}>{settings.model}</option>
                )}
                {magpieModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.magpieLabel || m.displayName || m.id}
                    {m.ownedBy && !(m.magpieLabel || '').includes(m.ownedBy) ? ` (${m.ownedBy})` : ''}
                  </option>
                ))}
              </select>
              {effectiveProtoBadge && <span className="ai-chip proto">{effectiveProtoBadge}</span>}
            </>
          ) : (
            <>
              <span className="ai-chip" title={settings.model || providers[settings.provider]}>
                <span className="truncate">
                {providers[settings.provider]}
                {settings.provider !== 'local' && settings.model ? ` / ${settings.model}` : ''}
                </span>
              </span>
              {effectiveProtoBadge && settings.provider !== 'local' && (
                <span className="ai-chip proto">{effectiveProtoBadge}</span>
              )}
              {settings.provider !== 'magpie' && magpieProbe?.ok && (
                <button
                  type="button"
                  className="ai-chip magpie action"
                  onClick={() => set({ modal: 'ai' })}
                  title={`已检测到 Magpie 网关 (${magpieProbe.endpoint})，点击一键接入`}
                >
                  <Sparkles size={12} />
                  Magpie{magpieProbe.models.length > 0 ? ` (${magpieProbe.models.length})` : ''}
                </button>
              )}
            </>
          )}
          {list.length > 0 && (
            <Tool
              icon={Trash2}
              label="清空对话"
              size={13}
              onClick={() => clearChat(scope)}
            />
          )}
        </div>
      )}
      <div className="ai-scroll">
      {scope === 'editor' && (
        <div className="flex flex-wrap gap-1 shrink-0">
          {mountedSkill && (
            <select aria-label="风格强度" className="style-strength" value={strength} onChange={(event) => setStrength(Number(event.target.value))}>
              <option value={0.7}>轻柔</option>
              <option value={1}>原风格</option>
              <option value={1.25}>强烈</option>
            </select>
          )}
          {mountedSkill && (
            <Button
              className="style-apply-cta grow"
              disabled={!project.tracks.main.clips.length || !!pending || !!planning || jobs.some((j) => j.kind === 'chat')}
              onClick={() => void applyStyle(strength)}
              title={project.tracks.main.clips.length ? '调用 AI 按博主风格自动编排完整剪辑提案' : '先拖入视频素材到时间线即可使用'}
            >
              <Wand2 size={14} />
              <span className="truncate">{planning ? '正在编排…' : '按「' + mountedSkill.name + '」一键剪辑'}</span>
            </Button>
          )}
          <Button
            className="secondary small shrink-0"
            disabled={!project.tracks.main.clips.length || reviewing}
            title="同时生成方案 A（知识口播）/ B（高节奏解说）/ C（沉浸式叙事）对比预览，选好再剪全片"
            onClick={() => set({ modal: 'styleCompare', playing: false })}
          >
            三方案对比
          </Button>
          <Button
            className="secondary small shrink-0"
            title="输入主题或口播文案，AI 自动拆镜 + 配音 + 同步字幕一键生成成片"
            onClick={() => set({ modal: 'script2video', playing: false })}
          >
            <Sparkles size={13} />
            AI 文案成片
          </Button>
          <Button
            className="secondary small shrink-0"
            disabled={!project.tracks.main.clips.length || !!pending}
            title="一份素材一键生成 15s / 30s / 60s 多个时长精剪版本场景"
            onClick={() => {
              try {
                propose(generateCutdownVersions(state().project, [15, 30, 60]))
              } catch (err) {
                notify(err)
              }
            }}
          >
            多时长版本
          </Button>
          <Button
            className="secondary small shrink-0"
            disabled={!project.tracks.main.clips.length || !!pending}
            title="在口播信息密集处自动插入素材库中的补充画面（B-Roll）"
            onClick={() => {
              try {
                propose(proposeInsertBroll(state().project))
              } catch (err) {
                notify(err)
              }
            }}
          >
            智能补画面
          </Button>
          {project.transcripts.length > 0 && (
            <Button
              className="secondary small shrink-0"
              disabled={!!pending}
              title="自动筛选废片、识别重复口播并保留最佳拍摄版本"
              onClick={() => {
                try {
                  const res = autoSelectBestTakes(state().project, state().project.transcripts[0])
                  propose(res.proposal)
                  notify(res.summary, 'ok')
                } catch (err) {
                  notify(err)
                }
              }}
            >
              选最佳版本
            </Button>
          )}
        </div>
      )}
        {!list.length && !(scope === 'editor' && pending) && (
          <div className="ai-welcome">
            <h3>
              {scope === 'workshop'
                ? '自然语言风格学习（与手动打标平行）'
                : selected.length
                  ? '编辑选中片段'
                  : '常用操作'}
            </h3>
            {suggestions.map((command, i) => (
              <Button
                className="suggestion"
                key={command}
                disabled={
                  scope === 'editor' && i > 0 && i < 3 && !selected.length && !project.tracks.main.clips.length
                }
                onClick={() => ask(command, undefined, scope, workshop)}
              >
                {command}
              </Button>
            ))}
          </div>
        )}
        {list.map((m, i) => (
          <div key={i} className={'bubble ' + m.role}>
            {m.text}
            {m.source && <p>{m.source}</p>}
          </div>
        ))}
        {streamingJob?.partial && (
          <div className="bubble assistant streaming">
            {streamingJob.partial}
            <p>正在生成…</p>
          </div>
        )}
        {scope === 'editor' && pending && (
          <div className="review">
            <h3>{pending.summary}</h3>
            {!!pending.citations?.length && <p>参考凭证 {pending.citations.slice(0, 8).join('、')}</p>}
            {!!pending.decisions?.length && (
              <details className="text-xs my-1 p-2 rounded bg-[var(--slate-2)] border border-[var(--slate-4)]">
                <summary className="cursor-pointer font-medium">
                  剪辑决策溯源（{pending.decisions.length} 项规则触发记录）
                </summary>
                <div className="flex flex-col gap-1.5 mt-1.5 max-h-44 overflow-auto">
                  {pending.decisions.slice(0, 40).map((d) => (
                    <div key={d.id} className="flex flex-col gap-0.5 pb-1 border-b border-[var(--slate-4)]">
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          className="text-left font-medium text-[var(--mint-11)]"
                          onClick={() => seek(d.at)}
                        >
                          {timecode(d.at, project.fps)} · {d.ruleName}
                        </button>
                        {mountedSkill && (
                          <div className="flex gap-1">
                            <button
                              type="button"
                              className="text-[10px] underline text-[var(--muted)]"
                              onClick={() => void recordStyleFeedback(d, 'less')}
                            >
                              少用
                            </button>
                            <button
                              type="button"
                              className="text-[10px] underline text-[var(--muted)]"
                              onClick={() => void recordStyleFeedback(d, 'disable')}
                            >
                              停用
                            </button>
                          </div>
                        )}
                      </div>
                      <span className="text-[var(--ink)]">{d.summary}</span>
                      <span className="text-[var(--muted)]">
                        原因：{d.reason}
                        {d.evidenceIds.length ? `（来源凭证 ${d.evidenceIds.length} 条）` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </details>
            )}
            {!conflict && !selection?.operations.some((op) => op.type === 'generateSticker') && (
              <Button className="secondary small" disabled={!selection || planning} onClick={togglePreview}>
                {preview ? '查看原片' : groups.length > 1 && !allChecked ? `预览已选 (${checkedGroups.length}/${groups.length})` : '预览提案'}
              </Button>
            )}
            {conflict && <p className="conflict">工程已更新，请拒绝后重新提交</p>}
            {remaining && <p>剩余修改尚未应用，勾选后可继续审核。</p>}
            {groups.map((ops, i) => (
              <div className="review-op" key={i}>
                {(groups.length > 1 || remaining) && (
                  <label className="flex items-center gap-1.5 text-xs text-[var(--muted)] mb-1 cursor-pointer">
                    <input
                      type="checkbox"
                      aria-label={`选择修改项 ${i + 1}`}
                      disabled={planning || !!conflict}
                      checked={checkedGroups.includes(i)}
                      onChange={() => toggleGroup(i)}
                    />
                    <span>修改项 {i + 1}</span>
                  </label>
                )}
                {ops.map((op, n) => {
                  if (op.type === 'addTrack' || op.type === 'addAsset') return null
                  if (op.type === 'settings') {
                    const labels = { magnetic: '主轨磁吸联动', ripple: '波纹删除', snapping: '吸附' }
                    const updated = (Object.keys(labels) as (keyof typeof labels)[])
                      .filter((key) => op.settings[key] !== project.settings[key])
                      .map((key) => (op.settings[key] ? '开启' : '关闭') + labels[key])
                    return (
                      <div key={n} className="review-line">
                        <span className="review-pill">时间线</span>
                        <span>{updated.join('、') || '沿用当前开关'}</span>
                      </div>
                    )
                  }
                  if (op.type === 'generateSticker')
                    return (
                      <div key={n} className="review-line">
                        <span className="review-pill fx">AI 贴纸</span>
                        <span>
                          {op.provider}
                          {op.model ? ' / ' + op.model : ''} / {op.prompt} / {timecode(op.at, project.fps)}
                        </span>
                      </div>
                    )
                  const existing =
                    op.type === 'replace' || op.type === 'remove'
                      ? allClips(project.tracks).find(
                          (c) => c.id === (op.type === 'remove' ? op.id : op.clip.id),
                        )
                      : undefined
                  const item = op.type === 'insert' || op.type === 'replace' ? op.clip : existing
                  const tags = item && op.type !== 'remove' ? summarizeClipDiff(item, existing) : []
                  return (
                    <div key={n} className="review-line">
                      <span
                        className={
                          'review-pill ' +
                          (op.type === 'remove' ? 'del' : op.type === 'insert' ? 'add' : 'mod')
                        }
                      >
                        {op.type === 'remove' ? '− 删除' : op.type === 'replace' ? '修改' : '+ 新增'}
                      </span>
                      <span>
                        {item
                          ? timecode(item.start, project.fps) + ' → ' + timecode(item.end, project.fps)
                          : pending.intent}
                      </span>
                      {tags.map((tag, ti) => (
                        <span key={ti} className="review-tag">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )
                })}
                {groups.length === 1 && action(i)}
              </div>
            ))}
            {groups.length > 1 && (
              allChecked ? (
                action(-1)
              ) : (
                <div className="review-actions">
                  <Button disabled={planning} onClick={() => decide(-1, false)}>全部拒绝</Button>
                  <Button
                    disabled={!!conflict || planning || checkedGroups.length === 0}
                    className="primary small"
                    onClick={() => decideSelected(checkedGroups)}
                  >
                    <Check size={14} />
                    {confirming
                      ? `确认应用已选 (${checkedGroups.length}/${groups.length})`
                      : `接受已选 (${checkedGroups.length}/${groups.length})`}
                  </Button>
                </div>
              )
            )}
          </div>
        )}
        {scope === 'editor' && planning && (
          <Button className="small" onClick={cancelPlanning}>取消提案</Button>
        )}
        {scope === 'editor' && undoRevision === project.revision && (
          <Tool label="撤销本次修改" icon={RotateCcw} onClick={revert}>
            撤销本次修改
          </Tool>
        )}
        {scope === 'editor' && !pending && !!lastDecisions?.length && (
          <details className="text-xs my-1 p-2 rounded bg-[var(--slate-2)] border border-[var(--slate-4)]">
            <summary className="cursor-pointer font-medium">
              最近风格剪辑溯源与偏好优化（{lastDecisions.length} 项）
            </summary>
            <div className="flex flex-col gap-1.5 mt-1.5 max-h-44 overflow-auto">
              {lastDecisions.slice(0, 30).map((d) => (
                <div key={d.id} className="flex items-center justify-between gap-1 pb-1 border-b border-[var(--slate-4)]">
                  <button type="button" className="text-left truncate grow" onClick={() => seek(d.at)}>
                    <strong>{timecode(d.at, project.fps)}</strong> {d.ruleName} — {d.summary}
                  </button>
                  {mountedSkill && (
                    <div className="flex gap-1 shrink-0">
                      <button
                        type="button"
                        className="text-[10px] underline text-[var(--muted)]"
                        onClick={() => void recordStyleFeedback(d, 'less')}
                      >
                        少用
                      </button>
                      <button
                        type="button"
                        className="text-[10px] underline text-[var(--muted)]"
                        onClick={() => void recordStyleFeedback(d, 'disable')}
                      >
                        停用
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </details>
        )}
        <div ref={bottom} />
      </div>
      {jobs.map((job) => (
        <Progress key={job.id} job={job} />
      ))}
      <form
        className="chatbox"
        onSubmit={(e) => {
          e.preventDefault()
          if (reviewing || !text.trim()) return
          ask(text, undefined, scope, workshop)
          edit('')
        }}
      >
        {scope === 'editor' && region && (
          <Button type="button" title="移除圈选" onClick={() => aiSet({ region: undefined })}>
            <img src={region.thumbnail} height={30} width={50} alt="圈选截图" />
            {timecode(region.tick, project.fps)} ×
          </Button>
        )}
        <textarea
          aria-label={scope === 'workshop' ? '风格学习指令' : '剪辑指令'}
          placeholder={
            recording
              ? '正在听…'
              : scope === 'workshop'
                ? '用自然语言描述视频哪一段值得学，如：把 12-20 秒的闪白卡点存成凭证…'
                : '输入剪辑指令（支持多步编排与风格模仿）'
          }
          value={text}
          maxLength={5000}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              e.currentTarget.form?.requestSubmit()
            }
          }}
        />
        <div className="flex items-center gap-1">
          <Tool icon={Settings2} label="AI 设置" onClick={() => set({ modal: 'ai' })} />
          {scope === 'editor' && (
            <Tool
              icon={Mic}
              label="按住说话"
              disabled={reviewing}
              aria-pressed={recording}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId)
                void record(true)
              }}
              onLostPointerCapture={() => record(false)}
              onKeyDown={(e) => {
                if (e.key === ' ') void record(true)
              }}
              onKeyUp={(e) => {
                if (e.key === ' ') void record(false)
              }}
            >
              {recording ? '正在听' : (status?.settings.hotkey ?? 'F8')}
            </Tool>
          )}
          <div className="grow" />
          <Button
            type="submit"
            className="primary small"
            disabled={!text.trim() || reviewing}
            aria-label="发送"
          >
            <ArrowUp size={16} />
          </Button>
        </div>
      </form>
    </div>
  )
}
export function Ghost({ lane, zoom }: { lane: string; zoom: number }) {
  const pending = useAI((s) => s.selection)
  if (!pending) return null
  return changes(pending)
    .filter((c) => c.clip.trackId === lane)
    .map(({ clip, label, type }) => (
      <div
        key={clip.id}
        className={'ghost ' + type}
        style={{ left: (clip.start / 120000) * zoom, width: ((clip.end - clip.start) / 120000) * zoom }}
      >
        {label}
      </div>
    ))
}
export function GhostLanes({ side, zoom }: { side: 'overlay' | 'audio'; zoom: number }) {
  const pending = useAI((s) => s.selection)
  if (!pending) return null
  const added = pending.operations.flatMap((op) =>
    op.type === 'addTrack' && (side === 'audio') === (op.track.kind === 'audio') ? [op.track] : [],
  )
  if (!added.length) return null
  return (
    <>
      {added.map((lane) => (
        <div key={lane.id} className={'lane ghost-lane ' + lane.kind} data-ghost-lane={lane.id}>
          <div className="lane-name">
            <span className="track-label">+ 新轨</span>
          </div>
          <div className="track">
            <Ghost lane={lane.id} zoom={zoom} />
          </div>
        </div>
      ))}
    </>
  )
}
function Notes({ record, locate }: { record: Transcript; locate: (at: number) => number | undefined }) {
  const a = record.analysis
  if (!a) return null
  const update = (summary: string, tags: string[]) =>
    commit('编辑摘要', [{ type: 'transcript', record: { ...record, analysis: { ...a, summary, tags } } }])
  return (
    <details open>
      <summary>摘要和标签</summary>
      <p>{a.source}</p>
      <textarea
        key={a.summary}
        aria-label="内容摘要"
        defaultValue={a.summary}
        onBlur={(e) => {
          if (e.target.value !== a.summary) update(e.target.value, a.tags)
        }}
      />
      <input
        key={a.tags.join()}
        aria-label="标签"
        defaultValue={a.tags.join('，')}
        onBlur={(e) => {
          if (e.target.value !== a.tags.join('，'))
            update(a.summary, e.target.value.split(/[，,]/).filter(Boolean))
        }}
      />
      {a.chapters.map((c, i) => {
        const at = locate(c.at)
        return <Button key={i} disabled={at === undefined} onClick={() => at !== undefined && seek(at)}>
          {c.title}
        </Button>
      })}
    </details>
  )
}
function TranscriptWords({ group, language }: {
  group: ReturnType<typeof transcriptCues>
  language: string
}) {
  const [selection, select] = useState<number[]>([])
  const words = occurrenceWords(group)
  if (!words.length) return null
  return (
    <details>
      <summary>{language.startsWith('en') ? '单词时间' : '字级时间'}</summary>
      <div className="transcript-words">
        {words.map((word) => (
          <button key={word.index} disabled={!group[0].media}
            aria-pressed={selection.includes(word.index)}
            title={timecode(word.start, state().project.fps)}
            onClick={() => {
              seek(word.start)
              select((previous) => previous.includes(word.index)
                ? previous.filter((index) => index !== word.index)
                : [...previous, word.index])
            }}>
            {word.text}
          </button>
        ))}
      </div>
      {group[0].media && (
        <div className="flex flex-wrap gap-1 mb-1">
          <Button className="small secondary" disabled={!selection.length}
            onClick={() => {
              try {
                const p = state().project
                const first = Math.min(...words.filter((w) => selection.includes(w.index)).map((w) => w.start))
                propose(removeTranscriptOccurrence(p, group, selection))
                seek(Math.max(0, first - frame(p.fps) * 6))
              } catch (error) { notify(error) }
            }}>
            剪除所选字词
          </Button>
          <Button className="small secondary" disabled={!selection.length} onClick={() => select([])}>清空选择</Button>
        </div>
      )}
    </details>
  )
}

export function TranscriptPanel() {
  const p = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const { jobs, assetId, autoTags } = useAI()
  const [language, change] = useState<'zh' | 'en' | 'auto'>('zh')
  const [karaokeOn, setKaraokeOn] = useState(false)
  const [bilingualLang, setBilingualLang] = useState('英语')
  const [busyAiTool, setBusyAiTool] = useState(false)
  const sources = p.assets.filter((a) => a.hasAudio)
  const id = sources.find((a) => a.id === assetId)?.id ?? sources[0]?.id
  const record = p.transcripts.find((t) => t.assetId === id)
  const job = jobs.find((j) => j.kind === 'transcribe' || j.kind === 'analyze')
  const cues = useMemo(() => record ? transcriptCues(p, record, selected) : [], [p, record, selected])
  const occurrences = useMemo(() => transcriptOccurrences(cues), [cues])
  const locate = (at: number) => {
    const media = cues.find((cue) => cue.media && at >= cue.media.in && at < cue.media.out)?.media
    if (media) return Math.min(media.end - frame(p.fps), snapFrame(timelineTick(media, at), p.fps))
  }
  const checkRevision = () => {
    const current = state().project
    if (current.id !== p.id || current.revision !== p.revision) throw Error('工程已更新，请重新生成')
  }
  const save = (format: 'srt' | 'ass') =>
    window.lumia
      .subtitles(format, p, id)
      .then((ok) => {
        if (ok) notify('字幕已导出')
      })
      .catch(notify)
  const importLocalSubtitles = async () => {
    try {
      const picked = await window.lumia.pickSubtitles()
      if (!picked) return
      const entries = parseSubtitleFile(picked.content)
      const ops = importSubtitlesOps(state().project, entries)
      if (commit('导入字幕 ' + picked.name, ops)) {
        notify(`已导入 ${entries.length} 条字幕（${picked.name}）`, 'ok')
      }
    } catch (error) {
      notify(error)
    }
  }
  const splitShorts = () => {
    try {
      const ops = splitShortCaptions(state().project, 14)
      if (commit('拆分为短字幕', ops)) notify('已自动将长字幕拆分为短视频短句', 'ok')
    } catch (error) {
      notify(error)
    }
  }
  if (!id)
    return (
      <div className="empty">
        <p>选择带音频的素材，或直接导入本地 SRT/LRC 字幕</p>
        <div className="flex gap-2">
          <Button className="secondary" onClick={() => set({ modal: 'import' })}>
            导入素材
          </Button>
          <Button className="secondary" onClick={() => void importLocalSubtitles()}>
            导入 SRT/LRC
          </Button>
        </div>
      </div>
    )
  return (
    <div className="transcript">
      <div className="flex flex-wrap gap-1">
        <Button className="small secondary" onClick={() => void importLocalSubtitles()}>
          导入 SRT/LRC
        </Button>
        <Button className="small secondary" onClick={splitShorts} title="按标点与14字上限拆分长字幕">
          一键拆短句
        </Button>
      </div>
      <select aria-label="转写素材" value={id} onChange={(e) => aiSet({ assetId: e.target.value })}>
        {sources.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      <div className="flex gap-2 items-center">
        <select
          aria-label="转写语言"
          value={language}
          onChange={(e) => change(e.target.value as typeof language)}
        >
          <option value="zh">中文</option>
          <option value="en">英语</option>
          <option value="auto">自动识别</option>
        </select>
        <Button
          className="small primary"
          disabled={!!job}
          onClick={() => enqueue({ type: 'transcribe', assetId: id, language })}
        >
          {record ? '重新转写' : '开始转写'}
        </Button>
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={autoTags}
          onChange={(e) => aiSet({ autoTags: e.target.checked })}
        />
        自动生成摘要和标签
      </label>
      {job && <Progress job={job} />}
      {record && (
        <>
          <div className="flex flex-wrap gap-1">
            <label className="flex items-center gap-1 text-xs w-full">
              <input
                type="checkbox"
                checked={karaokeOn}
                onChange={(e) => setKaraokeOn(e.target.checked)}
              />
              生成卡拉 OK 逐字高亮字幕
            </label>
            <Button
              className="secondary"
              onClick={() => {
                try {
                  commit('生成字幕', captions(p, record, selected, { karaoke: karaokeOn }))
                } catch (e) {
                  notify(e)
                }
              }}
            >
              生成字幕
            </Button>
            <Button
              className="secondary"
              title="自动检测超过 0.65 秒的静音/气口停顿并生成剪辑提案"
              onClick={() => {
                try {
                  propose(removeSilenceGaps(p, record, selected))
                } catch (e) {
                  notify(e)
                }
              }}
            >
              一键去气口
            </Button>
            <Button
              className="secondary"
              disabled={busyAiTool}
              title="识别口播中重复重录的废句与口头禅，生成待审核粗剪提案"
              onClick={async () => {
                setBusyAiTool(true)
                try {
                  const res = await window.lumia.smartRoughCut(record)
                  checkRevision()
                  if (!res.removeIndices.length) {
                    notify(res.summary || '未发现明显口误或废话', 'ok')
                    return
                  }
                  propose(buildRoughCutProposal(p, record, res.removeIndices, selected, res.summary))
                } catch (e) {
                  notify(e)
                } finally {
                  setBusyAiTool(false)
                }
              }}
            >
              {busyAiTool ? '分析中…' : 'AI 删口误粗剪'}
            </Button>
            <Button onClick={() => save('srt')}>SRT</Button>
            <Button onClick={() => save('ass')}>ASS</Button>
            <Button disabled={!!job} onClick={() => analyze(record)}>
              提取摘要
            </Button>
          </div>
          <div className="flex items-center gap-1">
            <select
              aria-label="双语翻译目标语言"
              value={bilingualLang}
              onChange={(e) => setBilingualLang(e.target.value)}
            >
              {['英语', '日语', '韩语', '简体中文', '繁体中文', '西班牙语', '法语'].map((lang) => (
                <option key={lang} value={lang}>
                  译为{lang}
                </option>
              ))}
            </select>
            <Button
              className="secondary small grow"
              disabled={busyAiTool || !cues.length}
              onClick={async () => {
                setBusyAiTool(true)
                try {
                  const rawLines = cues.map((s) => s.text)
                  const translated = await window.lumia.translateSubtitles(rawLines, bilingualLang)
                  checkRevision()
                  const entries = cues.map((s, idx) => ({
                    start: s.start,
                    end: s.end,
                    text: translated[idx] || s.text,
                  }))
                  const ops = importSubtitlesOps(state().project, entries, {
                    y: 0.43,
                    fontSize: 40,
                    hexColor: '#FDE68A',
                    strokeWidth: 2,
                    strokeColor: '#000000',
                  })
                  if (commit(`AI 双语字幕 (${bilingualLang})`, ops)) {
                    notify(`已生成 ${entries.length} 条${bilingualLang}副字幕`, 'ok')
                  }
                } catch (e) {
                  notify(e)
                } finally {
                  setBusyAiTool(false)
                }
              }}
            >
              AI 双语字幕
            </Button>
          </div>
          <p>{record.source}</p>
          <Notes key={id} record={record} locate={locate} />
          {record.segments.map((s, i) => (
            <div className="utterance" key={id + '-' + i + '-' + s.text}>
              {!occurrences.has(i) && <p>选区外 · {timecode(s.start, p.fps)}</p>}
              {occurrences.get(i)?.map((group) => {
                const { start, media } = group[0]
                const end = group.at(-1)!.end
                const step = frame(p.fps)
                return (
                  <div key={(media?.id ?? 'source') + '-' + start}>
                    <button className="time" disabled={!media} onClick={() => seek(start)}>
                      {media && occurrences.get(i)!.length > 1 && (media.trackId === p.tracks.main.id
                        ? '主轨 ' : media.kind === 'audio'
                          ? '音轨 ' + (p.tracks.audio.findIndex((lane) => lane.id === media.trackId) + 1) + ' '
                          : '叠加 ' + (p.tracks.overlay.findIndex((lane) => lane.id === media.trackId) + 1) + ' ')}
                      {media ? '' : '源时间 '}{timecode(start, p.fps)} → {timecode(end, p.fps)}
                    </button>
                    {media && (
                      <div className="flex flex-wrap gap-1 mb-1">
                        <Button className="small secondary" disabled={start - media.start < step}
                          onClick={() => {
                            try {
                              const ops = allClips(p.tracks).filter((c) =>
                                c.id === media.id || (media.linkId && c.linkId === media.linkId))
                                .flatMap((c) => cut(c, start, 'split'))
                              propose(assistantPatch(p, '分割片段', ops))
                            } catch (error) { notify(error) }
                          }}>
                          在此分割
                        </Button>
                        <Button className="small secondary" title="预览剪除这段音画并前移后续片段"
                          onClick={() => {
                            try {
                              const change = removeTranscriptOccurrence(p, group)
                              propose(change)
                              seek(Math.max(0, start - step * 6))
                            } catch (error) { notify(error) }
                          }}>
                          剪除这句
                        </Button>
                      </div>
                    )}
                    <TranscriptWords key={p.revision} group={group} language={record.language} />
                  </div>
                )
              })}
              <textarea
                aria-label={'第' + (i + 1) + '段'}
                defaultValue={s.text}
                maxLength={500}
                onBlur={(e) => {
                  const text = e.target.value.trim()
                  if (!text) {
                    e.target.value = s.text
                    return
                  }
                  if (text === s.text) return
                  const segments = record.segments.map((segment, index) =>
                    index === i ? { ...segment, text, words: [] } : segment,
                  )
                  const edits = allClips(p.tracks).flatMap((c) =>
                    c.kind === 'text' && c.caption?.assetId === id && c.caption.segment === i && c.text === s.text
                      ? [replace(editText(c, text))]
                      : [],
                  )
                  commit('修订逐字稿', [{ type: 'transcript', record: { ...record, segments } }, ...edits])
                }}
              />
            </div>
          ))}
        </>
      )}
    </div>
  )
}

const providers: Record<AssistantSettings['provider'], string> = {
  local: '本地 Qwen (离线)',
  magpie: 'Magpie 聚合网关 (原生推荐)',
  ollama: 'Ollama (本地)',
  openai: 'OpenAI 兼容',
  gemini: 'Google Gemini (v1beta)',
  anthropic: 'Anthropic Claude (Messages)',
}
const protocolLabels: Record<ApiProtocol, string> = {
  auto: '自动匹配协议 (推荐)',
  responses: 'OpenAI Responses (/v1/responses)',
  'chat-completions': 'OpenAI Chat Completions (/v1/chat/completions)',
  messages: 'Anthropic Messages (/v1/messages)',
  'gemini-v1beta': 'Google Gemini v1beta (:generateContent)',
}
const protocolShortLabels: Record<Exclude<ApiProtocol, 'auto'>, string> = {
  responses: 'Responses',
  'chat-completions': 'Chat',
  messages: 'Messages',
  'gemini-v1beta': 'Gemini v1beta',
}
function magpieRouteKey(modelId: string): string {
  return JSON.stringify(['magpie-route', modelId])
}
function formatTokenPrice(raw?: string): string | undefined {
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num)) return raw
  if (num === 0) return '0'
  // Per-token price (e.g. "0.000003") -> show per-1M tokens for readability
  if (num > 0 && num < 0.01) {
    const perM = num * 1_000_000
    return `${perM >= 10 ? perM.toFixed(1) : perM.toFixed(2)}/1M`
  }
  return raw
}
const imageProtocolLabels: Record<ImageApiProtocol, string> = {
  auto: '自动（Magpie 使用 Images，Gemini 直连使用 v1beta）',
  'images-generations': 'OpenAI / Magpie Images (/v1/images/generations)',
  'gemini-v1beta': 'Google Gemini v1beta (:generateContent)',
}
const sources = { freesound: 'Freesound 音效', pixabay: 'Pixabay 图片', pexels: 'Pexels 视频' }
type Service = keyof typeof sources

function KeyEditor({ name }: { name: ServiceName }) {
  const configured = useAI((s) => s.status?.configured.includes(name))
  const [raw, setRaw] = useState('')
  const [busy, setBusy] = useState(false)
  const saveKey = async () => {
    setBusy(true)
    try {
      const next = await window.lumia.setServiceKey(name, raw)
      aiSet({ status: next })
      setRaw('')
      notify(raw.trim() ? '密钥已保存' : '已清除密钥', 'ok')
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex items-center gap-1">
      <input
        type="password"
        aria-label={name + ' API 密钥'}
        placeholder={configured ? '已加密保存（输入新密钥可覆盖）' : '直接粘贴 API Key'}
        value={raw}
        onChange={(e) => setRaw(e.target.value)}
        className="grow"
      />
      <Button className="secondary small" disabled={busy || !raw.trim()} onClick={() => void saveKey()}>
        保存密钥
      </Button>
      {configured && (
        <Button
          className="small"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              aiSet({ status: await window.lumia.setServiceKey(name, '') })
              notify('已清除密钥', 'ok')
            } catch (error) {
              notify(error)
            } finally {
              setBusy(false)
            }
          }}
        >
          清除
        </Button>
      )}
      <Button
        className="small"
        title="从单行文本文件导入"
        onClick={async () => {
          try {
            await window.lumia.serviceKey(name)
            await refresh()
          } catch (error) {
            notify(error)
          }
        }}
      >
        文件
      </Button>
    </div>
  )
}

const modelLabels: Record<string, string> = {
  modnet: '视频人像抠像 · MODNet', birefnet: '图片抠图 · BiRefNet', 'align-zh': '中文逐字对齐',
  'align-en': '英文逐字对齐', whisper: '语音转写 · Whisper', punkt: '分句词典',
  transnet: '镜头检测', demucs: '音轨分离', clap: '声音检索', yunet: '人脸检测',
  qwen: '本地对话', sensevoice: '语音指令',
}

function formatModelSize(bytes: number) {
  return bytes < 1e6 ? Math.ceil(bytes / 1000) + ' KB' : (bytes / 1e6).toFixed(1) + ' MB'
}

function LocalModels({ config, onChange }: {
  config: AssistantSettings
  onChange: (change: Partial<AssistantSettings>) => void
}) {
  const status = useAI((s) => s.status)
  const task = useAI((s) => s.modelTask)
  const devices = status?.devices ?? []
  async function manage(action: 'prepare-model' | 'verify-model' | 'move-models', name = '') {
    try {
      await window.lumia.manageModel(action, name)
    } catch (error) {
      notify(error)
    } finally {
      await refresh()
    }
  }
  if (!status?.modelDirectory) return <p>启动本地服务后可选择显卡、下载或迁移模型。</p>
  const selected = config.mattingDevice ?? 'auto'
  return (
    <>
      <h3>视频抠像 · DirectML</h3>
      <label>
        推理显卡
        <select
          value={selected}
          onChange={(e) => onChange({ mattingDevice: e.target.value === 'auto' ? 'auto' : Number(e.target.value) })}
        >
          <option value="auto">{devices.length ? '自动 · ' + devices[0].name : '未检测到可用的 DirectML 显卡'}</option>
          {selected !== 'auto' && !devices.some((d) => d.id === selected) && (
            <option value={selected}>#{selected} 显卡不可用，请重新选择</option>
          )}
          {devices.map((device) => (
            <option key={device.id} value={device.id}>
              #{device.id} {device.name} · {(device.vram / 2 ** 30).toFixed(1)} GiB
            </option>
          ))}
        </select>
      </label>
      <div className="flex items-center justify-between gap-2">
        <h3>本地模型</h3>
        <Button className="small" disabled={!!task} onClick={() => void manage('move-models')}>
          迁移模型目录
        </Button>
      </div>
      <p className="break-all">{status.modelDirectory}</p>
      {task && (
        <div className="model-progress">
          <span className="truncate" title={task.stage}>{task.stage} · {Math.floor(task.progress * 100)}%</span>
          <Button className="small" onClick={() => void window.lumia.stopModel()}>取消</Button>
          <progress max={1} value={task.progress} />
        </div>
      )}
      <div className="ai-model-list">
        {status.models.map((item) => {
          const broken = item.integrity === 'corrupt'
          const partial = !item.ready && !!item.downloaded
          return (
            <div key={item.name} className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate" title={item.name}>{modelLabels[item.name] ?? item.name}</div>
                <p>
                  {broken ? '校验失败' : item.integrity === 'valid' ? '已校验' : item.ready ? '已安装' : partial ? '下载中断' : '按需下载'}
                  {' · '}{partial && formatModelSize(item.downloaded!) + ' / '}{formatModelSize(item.bytes)}
                </p>
              </div>
              <Button
                className="small"
                disabled={!!task}
                onClick={() => void manage(item.ready ? 'verify-model' : 'prepare-model', item.name)}
              >
                {item.ready ? '校验' : broken ? '修复' : partial ? '续传' : '下载'}
              </Button>
            </div>
          )
        })}
      </div>
    </>
  )
}

declare global {
  interface Window {
    lumiaMemory: {
      inspect(filter?: MemoryFilter, offset?: number): Promise<MemorySnapshot>
      change(change: MemoryChange): Promise<void>
      clear(): Promise<void>
    }
  }
}

function LocalMemory() {
  const projectId = useEditor((s) => s.project?.id)
  const settings = useAI((s) => s.status?.settings)
  const key = [projectId, settings?.shareTranscript, settings?.shareSkill, settings?.shareFrames].join(':')
  return <MemoryList key={key} projectId={projectId} />
}

function MemoryList({ projectId }: { projectId?: string }) {
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const current: MemoryFilter = projectId ? { scope: 'project', projectId } : { scope: 'creator' }
  const [filter, setFilter] = useState<MemoryFilter>(current)
  const [offset, setOffset] = useState(0)
  const [snapshot, setSnapshot] = useState<MemorySnapshot>()
  const [busy, setBusy] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [editing, setEditing] = useState<{ version: string; content: string }>()
  const [deleting, setDeleting] = useState<string>()
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])

  function reset() {
    setConfirmClear(false)
    setEditing(undefined)
    setDeleting(undefined)
  }

  async function refreshMemory(next: MemoryFilter, start = 0, change?: MemoryChange | 'clear') {
    const id = ++request.current
    setBusy(true)
    reset()
    setSnapshot(undefined)
    setFilter(next)
    try {
      if (change) {
        if (change === 'clear') await window.lumiaMemory.clear()
        else await window.lumiaMemory.change(change)
        if (id !== request.current) return
        aiSet({ region: undefined, selecting: false })
      }
      const result = await window.lumiaMemory.inspect(next, start)
      if (id !== request.current) return
      setOffset(start)
      setSnapshot(result)
    } catch (error) {
      if (id === request.current) notify(error)
    } finally {
      if (id === request.current) setBusy(false)
    }
  }

  const scope = filter.scope === 'project' ? 'project:' + filter.projectId : filter.scope
  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? id
  const title = filter.scope === 'project' ? projectName(filter.projectId) : filter.scope === 'all' ? '全部工程' : '长期偏好'
  return (
    <details
      className="min-w-0"
      onToggle={(event) => {
        if (event.currentTarget.open) {
          void window.lumia.listProjects().then(setProjects).catch(notify)
          void refreshMemory(current)
        } else {
          request.current++
          reset()
          setSnapshot(undefined)
        }
      }}
    >
      <summary className="cursor-pointer py-1">查看与清除本地 AI 记忆</summary>
      <p>此处的修改、固定和删除仅在本地生效。外部 Hindsight 服务中的记录需单独管理。</p>
      <p>模型可按原工程和共享权限召回记忆，固定的记忆优先。三个共享选项全部开启时，长期偏好可跨工程使用。</p>
      <label>
        按工程筛选记忆
        <select disabled={busy} value={scope} onChange={(event) => {
          const value = event.target.value
          const next: MemoryFilter = value === 'all' || value === 'creator'
            ? { scope: value } : { scope: 'project', projectId: value.slice('project:'.length) }
          void refreshMemory(next)
        }}>
          {projectId && <option value={'project:' + projectId}>当前工程 · {projectName(projectId)}</option>}
          {projects.filter((p) => p.id !== projectId).map((p) =>
            <option key={p.id} value={'project:' + p.id}>{p.name} · {p.id}</option>,
          )}
          <option value="creator">长期偏好</option>
          <option value="all">全部工程和长期偏好</option>
        </select>
      </label>
      {busy && <p role="status">正在更新记忆…</p>}
      {snapshot && (
        <>
          <p>{title}共 {snapshot.count} 条有效记忆，已隔离 {snapshot.isolated} 个旧版或异常文件。</p>
          <ul aria-label="本地 AI 记忆" className="max-h-56 overflow-y-auto break-all">
            {snapshot.entries.map(({ bank, id, version, pinned, updatedAt, content }) => {
              const target = { filter, bank, id, version }
              const [, owner, room] = bank.split(':')
              const feedback = !!owner && !room
              const label = bank === 'creator' ? '长期偏好' : owner
                ? projectName(owner) + ' · ' + (feedback ? '剪辑反馈' : room === 'workshop' ? '风格工坊' : '剪辑台')
                : '风格工坊'
              return (
                <li className="py-2" key={version}>
                  <p>{pinned && '已固定 · '}{label} · {new Date(updatedAt).toLocaleString()}</p>
                  {editing?.version === version ? (
                    <>
                      {feedback && <p>修改后的剪辑反馈仅供本地查看。</p>}
                      <textarea aria-label="记忆内容" maxLength={2000} value={editing.content}
                        onChange={(e) => setEditing({ version, content: e.target.value })} />
                      <div className="flex flex-wrap gap-2">
                        <Button className="small" onClick={reset}>取消修改</Button>
                        <Button className="small" disabled={!editing.content.trim() || editing.content.trim() === content}
                          onClick={() => void refreshMemory(filter, 0, { ...target, action: 'edit', content: editing.content })}>
                          保存记忆
                        </Button>
                      </div>
                    </>
                  ) : (
                    <>
                      <p className="whitespace-pre-wrap">{content}</p>
                      <div className="flex flex-wrap gap-2">
                        {deleting === version ? (
                          <>
                            <Button className="small" onClick={reset}>取消删除</Button>
                            <Button className="small" onClick={() => void refreshMemory(filter,
                              snapshot.entries.length === 1 ? Math.max(0, offset - 50) : offset,
                              { ...target, action: 'delete' })}>确认删除这条记忆</Button>
                          </>
                        ) : (
                          <>
                            <Button className="small" onClick={() => void refreshMemory(filter, 0, { ...target, action: 'pin', pinned: !pinned })}>
                              {pinned ? '取消固定' : '固定记忆'}
                            </Button>
                            <Button className="small" onClick={() => { reset(); setEditing({ version, content }) }}>修改记忆</Button>
                            <Button className="small" onClick={() => { reset(); setDeleting(version) }}>删除记忆</Button>
                          </>
                        )}
                      </div>
                    </>
                  )}
                </li>
              )
            })}
          </ul>
          {snapshot.count > 50 && (
            <div className="flex gap-2">
              <Button className="small" disabled={!offset} onClick={() => void refreshMemory(filter, offset - 50)}>上一页</Button>
              <span>{offset + 1}–{offset + snapshot.entries.length} / {snapshot.count}</span>
              <Button className="small" disabled={offset + 50 >= snapshot.count} onClick={() => void refreshMemory(filter, offset + 50)}>下一页</Button>
            </div>
          )}
        </>
      )}
      {confirmClear && <p>将立即删除所有工程的本地记忆、长期偏好和隔离文件。外部服务中的记录需单独清除。</p>}
      <div className="flex flex-wrap gap-2">
        {confirmClear ? (
          <>
            <Button className="small" onClick={reset}>取消</Button>
            <Button className="small" onClick={() => void refreshMemory({ scope: 'all' }, 0, 'clear')}>确认清除全部本地记忆</Button>
          </>
        ) : (
          <>
            <Button className="small" disabled={busy} onClick={() => void refreshMemory(filter)}>刷新记忆</Button>
            <Button className="small" disabled={busy} onClick={() => { reset(); setConfirmClear(true) }}>清除全部本地记忆</Button>
          </>
        )}
      </div>
    </details>
  )
}

function Preferences({ initial }: { initial: AssistantSettings }) {
  const [config, change] = useState<AssistantSettings>(initial)
  const status = useAI((s) => s.status)
  const [probe, setProbe] = useState<ProviderProbe | undefined>(
    initial.provider === 'magpie' ? status?.magpie : undefined,
  )
  const [imageProbe, setImageProbe] = useState<ProviderProbe | undefined>(
    (initial.imageProvider ?? 'gemini') === 'magpie' ? (status?.magpieImage ?? status?.magpie) : undefined,
  )
  const [probing, setProbing] = useState(false)
  const [probingImage, setProbingImage] = useState(false)
  const [modelQuery, setModelQuery] = useState('')
  const [aiTab, setAiTab] = useState<'all' | 'chat' | 'image' | 'local'>('all')
  const settingsPanel = useRef<HTMLDivElement>(null)
  const tabIds = ['all', 'chat', 'image', 'local'] as const
  const tabLabels: Record<(typeof tabIds)[number], string> = {
    all: '全部概览',
    chat: '对话与 Magpie',
    image: '生图特效',
    local: '网络与本地 MCP',
  }
  const setValue = (v: Partial<AssistantSettings>) => change((prev) => ({ ...prev, ...v }))
  const { provider } = config
  const imageProvider = config.imageProvider ?? 'gemini'

  // Sync live background-detected Magpie status when modal opens or refreshes
  useEffect(() => {
    if (provider === 'magpie' && !probe && !config.endpoint.trim() && status?.magpie) {
      setProbe(status.magpie)
    }
    if (
      imageProvider === 'magpie' &&
      !imageProbe &&
      !config.imageEndpoint?.trim() &&
      !(provider === 'magpie' && (probe || config.endpoint.trim())) &&
      status?.magpie
    ) {
      setImageProbe(status.magpie)
    }
  }, [provider, probe, config.endpoint, config.imageEndpoint, imageProvider, imageProbe, status?.magpie])

  const discoveredList: DiscoveredModel[] = useMemo(() => {
    if (probe?.discovered?.length) return probe.discovered
    if (provider === 'magpie' && status?.magpie?.discovered?.length) return status.magpie.discovered
    return []
  }, [probe?.discovered, provider, status?.magpie?.discovered])

  const isMagpieCatalog = Boolean(
    probe?.isMagpie || (provider === 'magpie' && status?.magpie?.isMagpie),
  )

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase()
    if (!q) return discoveredList
    return discoveredList.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.magpieLabel ?? '').toLowerCase().includes(q) ||
        (m.displayName ?? '').toLowerCase().includes(q) ||
        (m.ownedBy ?? '').toLowerCase().includes(q),
    )
  }, [discoveredList, modelQuery])

  const selectedDiscovered = useMemo(
    () => discoveredList.find((m) => m.id === config.model),
    [discoveredList, config.model],
  )

  const currentProtocol: ApiProtocol =
    (config.model ? config.routeProtocols?.[magpieRouteKey(config.model)] : undefined) ??
    config.protocol ??
    'auto'

  const selectDiscoveredModel = (m: DiscoveredModel) => {
    const savedRouteProto = config.routeProtocols?.[magpieRouteKey(m.id)] ?? 'auto'
    const nextReasoning = m.supportedReasoningLevels?.length
      ? config.reasoningLevel && m.supportedReasoningLevels.includes(config.reasoningLevel)
        ? config.reasoningLevel
        : m.defaultReasoningLevel
      : undefined
    setValue({
      model: m.id,
      protocol: savedRouteProto,
      reasoningLevel: nextReasoning || undefined,
    })
  }

  const updateProtocol = (nextProto: ApiProtocol) => {
    const trimmedModel = config.model.trim()
    if (trimmedModel && (provider === 'magpie' || isMagpieCatalog)) {
      setValue({
        protocol: nextProto,
        routeProtocols: {
          ...(config.routeProtocols ?? {}),
          [magpieRouteKey(trimmedModel)]: nextProto,
        },
      })
    } else {
      setValue({ protocol: nextProto })
    }
  }

  const adoptDetectedMagpie = () => {
    const detected = status?.magpie
    if (!detected) return
    const first = detected.discovered?.[0]
    const firstId = first?.id ?? detected.models[0] ?? ''
    const firstImage = detected.imageModels?.[0]
    const savedRouteProto = firstId ? (config.routeProtocols?.[magpieRouteKey(firstId)] ?? 'auto') : 'auto'
    setProbe(detected)
    setImageProbe(detected)
    setModelQuery('')
    setValue({
      provider: 'magpie',
      endpoint: detected.endpoint || 'http://127.0.0.1:3425',
      model: firstId,
      protocol: savedRouteProto,
      reasoningLevel: first?.defaultReasoningLevel || undefined,
      ...(firstImage && !config.imageModel
        ? { imageProvider: 'magpie' as const, imageProtocol: 'auto' as const, imageModel: firstImage.id }
        : {}),
    })
  }

  const doProbe = async () => {
    if (provider === 'local') return
    setProbing(true)
    try {
      const res = await window.lumia.probeProvider(provider, config.endpoint || undefined)
      setProbe(res)
      if (provider === imageProvider && !config.imageEndpoint?.trim()) setImageProbe(res)
      if (res.ok) {
        const patchSettings: Partial<AssistantSettings> = {}
        if (res.endpoint && !config.endpoint) patchSettings.endpoint = res.endpoint
        if (res.models.length && !config.model) {
          const first = res.discovered?.[0]
          patchSettings.model = first?.id ?? res.models[0]
          if (first?.defaultReasoningLevel) patchSettings.reasoningLevel = first.defaultReasoningLevel
        }
        if (res.imageModels?.length && !config.imageModel && provider === imageProvider) {
          patchSettings.imageModel = res.imageModels[0].id
        }
        if (Object.keys(patchSettings).length) setValue(patchSettings)
      } else if (res.message) {
        notify(res.message)
      }
    } catch (error) {
      notify(error)
    } finally {
      setProbing(false)
    }
  }

  const doProbeImage = async () => {
    setProbingImage(true)
    try {
      const endpoint =
        config.imageEndpoint?.trim() ||
        (provider === imageProvider ? config.endpoint?.trim() : '') ||
        undefined
      const res = await window.lumia.probeProvider(imageProvider, endpoint)
      setImageProbe(res)
      if (res.ok) {
        const firstImg = res.imageModels?.[0]
        if (firstImg && !config.imageModel) setValue({ imageModel: firstImg.id })
        else if (!res.imageModels?.length && res.ok) {
          notify(
            res.magpieEmpty
              ? '已连接 Magpie，但尚未配置画图模型'
              : '已连通网关，但未发现标记为画图 (kind=image) 的模型，可直接手动输入模型路由 ID',
          )
        }
      } else if (res.message) {
        notify(res.message)
      }
    } catch (error) {
      notify(error)
    } finally {
      setProbingImage(false)
    }
  }

  const discoveredImageModels: DiscoveredModel[] = useMemo(() => {
    if (imageProbe?.imageModels?.length) return imageProbe.imageModels
    if (imageProvider === provider && !config.imageEndpoint?.trim() && probe?.imageModels?.length) {
      return probe.imageModels
    }
    if (
      imageProvider === 'magpie' &&
      !config.imageEndpoint?.trim() &&
      !(provider === 'magpie' && probe) &&
      status?.magpie?.imageModels?.length
    ) {
      return status.magpie.imageModels
    }
    return []
  }, [
    imageProbe?.imageModels,
    imageProvider,
    provider,
    config.imageEndpoint,
    probe,
    status?.magpie?.imageModels,
  ])

  const imageModelSuggestions = useMemo(() => {
    if (imageProvider === 'magpie') return discoveredImageModels.map((m) => m.id)
    const base = [
      'gemini-nano-banana-3',
      'gemini-2.5-flash-image',
      'gpt-image-2',
      'gpt-image-1.5',
      'gpt-image-1',
    ]
    const extras = [
      ...discoveredImageModels.map((m) => m.id),
      ...(probe?.discovered ?? status?.magpie?.discovered ?? []).map((m) => m.id),
    ]
    return Array.from(new Set([...base, ...extras]))
  }, [imageProvider, discoveredImageModels, probe?.discovered, status?.magpie?.discovered])

  const showChat = aiTab === 'all' || aiTab === 'chat'
  const showImage = aiTab === 'all' || aiTab === 'image'
  const showLocal = aiTab === 'all' || aiTab === 'local'
  useEffect(() => {
    settingsPanel.current?.scrollTo(0, 0)
    if (aiTab === 'local') void refresh(true)
  }, [aiTab])

  return (
    <Modal title="AI、Magpie 网关与生图设置" className="modal-ai">
      <div
        className="ai-tabs"
        role="tablist"
        aria-label="AI 设置分类"
        onKeyDown={(e) => {
          const i = tabIds.indexOf(aiTab)
          let next: number | undefined
          if (e.key === 'ArrowRight') next = (i + 1) % tabIds.length
          else if (e.key === 'ArrowLeft') next = (i - 1 + tabIds.length) % tabIds.length
          else if (e.key === 'Home') next = 0
          else if (e.key === 'End') next = tabIds.length - 1
          if (next !== undefined) {
            e.preventDefault()
            setAiTab(tabIds[next])
            const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
            buttons[next]?.focus()
          }
        }}
      >
        {tabIds.map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={aiTab === id}
            tabIndex={aiTab === id ? 0 : -1}
            className="ai-tab"
            onClick={() => setAiTab(id)}
          >
            {tabLabels[id]}
          </button>
        ))}
      </div>
      <div
        ref={settingsPanel}
        role="tabpanel"
        aria-label={tabLabels[aiTab]}
        data-provider={provider}
        className={'config-list ai-config-grid' + (aiTab === 'all' ? ' two-col' : '')}
      >
        {showChat && (
          <section className="ai-config-col ai-chat-settings">
            <h3>对话引擎与网关</h3>
            {provider === 'magpie' && probe?.ok && (
              <p>{probe.speechError ?? (probe.speechModels?.length
                ? '语音合成 · ' + probe.speechModels.length + ' 个模型'
                : '网关未启用语音合成，默认使用本机配音')}</p>
            )}
            {provider !== 'magpie' && status?.magpie?.ok && (
              <div className="magpie-banner">
                <div className="grow">
                  <strong>已检测到 Magpie 网关</strong>
                  <p>{status.magpie.endpoint}</p>
                  <p>
                    {status.magpie.magpieEmpty
                      ? '模型目录为空'
                      : `对话模型 ${status.magpie.models.length} · ` +
                        (status.magpie.imageError
                          ? '生图模型检测失败'
                          : `生图模型 ${status.magpie.imageModels?.length ?? 0}`)}
                  </p>
                </div>
                <Button className="primary small" onClick={adoptDetectedMagpie}>
                  <PlugZap size={14} />
                  一键接入 Magpie
                </Button>
              </div>
            )}
            <label>
              对话引擎
              <select
                value={provider}
                onChange={(e) => {
                  const next = e.target.value as typeof provider
                  const cachedMagpie = next === 'magpie' ? status?.magpie : undefined
                  setProbe(cachedMagpie)
                  setModelQuery('')
                  const firstMagpie = cachedMagpie?.discovered?.[0]
                  setValue({
                    provider: next,
                    model: firstMagpie?.id ?? cachedMagpie?.models[0] ?? '',
                endpoint:
                  next === 'magpie'
                    ? cachedMagpie?.endpoint || 'http://127.0.0.1:3425'
                    : '',
                protocol: 'auto',
                reasoningLevel: firstMagpie?.defaultReasoningLevel || undefined,
              })
            }}
          >
            {Object.entries(providers).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {provider !== 'local' && (
          <>
            <label>
              接口地址
              <input
                placeholder={
                  provider === 'magpie'
                    ? '支持本机/局域网 IP/HTTPS，如 http://192.168.1.10:3425 或 https://...'
                    : provider === 'ollama'
                      ? 'http://127.0.0.1:11434 或局域网/远程地址'
                      : provider === 'gemini'
                        ? 'https://generativelanguage.googleapis.com 或自建网关'
                        : provider === 'anthropic'
                          ? 'https://api.anthropic.com 或自建网关'
                          : 'https://api.openai.com/v1 或自定义 HTTP/HTTPS 网关'
                }
                value={config.endpoint}
                onChange={(e) => setValue({ endpoint: e.target.value })}
              />
            </label>
            <div className="flex items-center gap-2">
              <label className="grow">
                模型路由 ID
                <input
                  list="lumia-probe-models"
                  placeholder="选择模型或输入路由 ID"
                  value={config.model}
                  onChange={(e) => {
                    const nextModel = e.target.value
                    const routeProto = nextModel
                      ? config.routeProtocols?.[magpieRouteKey(nextModel)]
                      : undefined
                    setValue({
                      model: nextModel,
                      ...(routeProto ? { protocol: routeProto } : {}),
                    })
                  }}
                />
              </label>
              <datalist id="lumia-probe-models">
                {(probe?.models ?? []).map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              <Button className="secondary small" disabled={probing} onClick={() => void doProbe()}>
                <PlugZap size={14} />
                {probing ? '探测中' : '探测/拉模型'}
              </Button>
            </div>
            {probe && (
              <p className={probe.ok ? 'probe-status ok' : 'probe-status err'}>
                {probe.ok
                  ? probe.magpieEmpty
                    ? `已连接 Magpie（${probe.endpoint}），当前模型目录为空（已通过 /api/hello 校验）`
                    : `已连接 ${probe.isMagpie ? 'Magpie 原生网关' : (probe.name ?? provider)}（${probe.endpoint}），发现 ${probe.models.length} 个对话模型` +
                      (probe.imageModels?.length ? ` + ${probe.imageModels.length} 个画图模型` : '') +
                      (probe.isMagpie ? ' / 已启用多渠道独立路由与 Session Affinity' : '')
                  : probe.message || '连接失败'}
              </p>
            )}
            {probe?.magpieEmpty && (
              <div className="magpie-empty">
                <p>
                  本机 Magpie 已运行但尚未配置上游模型（<code>GET /v1/models</code> 返回空列表）。请先在 Magpie
                  中添加渠道或订阅后，点击右侧「探测/拉模型」刷新。
                </p>
              </div>
            )}
            {discoveredList.length > 0 && (
              <div className="model-catalog-wrap">
                <div className="model-catalog-head">
                  <span>
                    {isMagpieCatalog ? 'Magpie 本地发现模型（按完整路由 ID 区分渠道）' : '已发现模型列表'}
                  </span>
                  <span className="muted-count">
                    {filteredModels.length}/{discoveredList.length}
                  </span>
                </div>
                {discoveredList.length > 5 && (
                  <div className="model-search">
                    <Search size={13} />
                    <input
                      aria-label="筛选发现的模型"
                      placeholder="按名称、渠道或模型 ID 筛选"
                      value={modelQuery}
                      onChange={(e) => setModelQuery(e.target.value)}
                    />
                  </div>
                )}
                <div className="model-catalog" role="listbox" aria-label="发现的模型">
                  {filteredModels.map((m) => {
                    const active = config.model === m.id
                    const routeProto = config.routeProtocols?.[magpieRouteKey(m.id)]
                    const protoToShow =
                      routeProto && routeProto !== 'auto' ? routeProto : m.recommendedProtocol
                    const inPrice = formatTokenPrice(m.pricing?.prompt)
                    const outPrice = formatTokenPrice(m.pricing?.completion)
                    return (
                      <button
                        type="button"
                        key={m.id}
                        role="option"
                        aria-selected={active}
                        className={'model-item' + (active ? ' selected' : '')}
                        onClick={() => selectDiscoveredModel(m)}
                      >
                        <div className="model-item-top">
                          <span className="model-title">
                            {m.magpieLabel || m.displayName || m.id}
                          </span>
                          <span className="model-badges">
                            {m.ownedBy && <span className="model-tag channel">{m.ownedBy}</span>}
                            {protoToShow && (
                              <span className="model-tag proto">
                                {isMagpieCatalog ? '原生 ' : ''}
                                {protocolShortLabels[protoToShow]}
                              </span>
                            )}
                          </span>
                        </div>
                        <div className="model-item-sub">
                          <code className="model-id" title="完整透传路由 ID，不同渠道同名模型不会合并">
                            {m.id}
                          </code>
                          {(inPrice || outPrice) && (
                            <span className="model-meta">
                              {inPrice ? `in ${inPrice}` : ''}
                              {inPrice && outPrice ? ' / ' : ''}
                              {outPrice ? `out ${outPrice}` : ''}
                            </span>
                          )}
                          {m.supportedReasoningLevels?.length ? (
                            <span className="model-meta">
                              推理: {m.supportedReasoningLevels.join('/')}
                            </span>
                          ) : null}
                        </div>
                      </button>
                    )
                  })}
                  {filteredModels.length === 0 && <p className="model-empty">无匹配模型</p>}
                </div>
              </div>
            )}
            <label>
              {isMagpieCatalog && config.model ? '当前路由协议格式' : '接口协议格式'}
              <select
                value={currentProtocol}
                onChange={(e) => updateProtocol(e.target.value as ApiProtocol)}
              >
                {Object.entries(protocolLabels).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {currentProtocol === 'auto' && selectedDiscovered?.recommendedProtocol && (
              <p className="route-hint">
                自动路由至 {protocolLabels[selectedDiscovered.recommendedProtocol]}
                {isMagpieCatalog ? '（按当前路由 ID 独立保存协议偏好）' : ''}
              </p>
            )}
            {selectedDiscovered?.supportedReasoningLevels?.length ? (
              <label>
                推理强度 (Reasoning)
                <select
                  value={config.reasoningLevel ?? ''}
                  onChange={(e) => setValue({ reasoningLevel: e.target.value || undefined })}
                >
                  <option value="">
                    默认
                    {selectedDiscovered.defaultReasoningLevel
                      ? ` (${selectedDiscovered.defaultReasoningLevel})`
                      : ''}
                  </option>
                  {selectedDiscovered.supportedReasoningLevels.map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {lvl}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {provider !== 'ollama' && (
              <>
                <p>
                  {provider === 'magpie'
                    ? 'Magpie 本地网关默认可免密或使用 Magpie API Key（保存后以 Bearer / x-api-key 发送）：'
                    : `API 密钥（Windows safeStorage 加密保存，不落明文）：`}
                </p>
                <KeyEditor name={provider} />
              </>
            )}
              <>
                <label>
                  允许发送逐字稿
                  <input
                    type="checkbox"
                    checked={config.shareTranscript}
                    onChange={(e) => setValue({ shareTranscript: e.target.checked })}
                  />
                </label>
                <label>
                  允许发送技能总纲和命中凭证文字
                  <input
                    type="checkbox"
                    checked={config.shareSkill ?? false}
                    onChange={(e) => setValue({ shareSkill: e.target.checked })}
                  />
                </label>
                <label>
                  允许发送圈选画面和风格分析关键帧
                  <input type="checkbox" checked={config.shareFrames ?? false}
                    onChange={(event) => setValue({ shareFrames: event.target.checked })} />
                </label>
              </>
          </>
        )}
          </section>
        )}

        {showImage && (
          <section className="ai-config-col ai-image-settings">
            <h3>生图特效 API（透明背景 PNG / 支持 Magpie 画图模型）</h3>
        <label>
          默认绘图接口
          <select
            value={imageProvider}
            onChange={(e) => {
              const next = e.target.value as NonNullable<AssistantSettings['imageProvider']>
              if (next === provider && !config.imageEndpoint?.trim() && probe) {
                setImageProbe(probe)
              } else if (next === 'magpie' && !config.imageEndpoint?.trim() && !(provider === 'magpie' && config.endpoint.trim())) {
                setImageProbe(status?.magpie)
              } else {
                setImageProbe(undefined)
              }
              setValue({ imageProvider: next })
            }}
          >
            <option value="gemini">Google Gemini (Nano Banana / v1beta)</option>
            <option value="openai">OpenAI 兼容 (GPT Image 1/1.5/2)</option>
            <option value="magpie">Magpie 聚合网关（自动探测 kind=image 模型）</option>
          </select>
        </label>
        <label>
          生图协议格式
          <select
            title={imageProtocolLabels[config.imageProtocol ?? 'auto']}
            value={config.imageProtocol ?? 'auto'}
            onChange={(e) => setValue({ imageProtocol: e.target.value as ImageApiProtocol })}
          >
            {Object.entries(imageProtocolLabels).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          自定义生图网关地址（可选，支持本机/局域网 IP/HTTPS）
          <input
            placeholder="留空沿用对话地址或默认地址"
            value={config.imageEndpoint ?? ''}
            onChange={(e) => setValue({ imageEndpoint: e.target.value })}
          />
        </label>
        <div className="flex items-center gap-2">
          <label className="grow">
            生图模型名
            <input
              list="lumia-image-pref-models"
              placeholder="选择或输入模型名"
              value={config.imageModel ?? ''}
              onChange={(e) => setValue({ imageModel: e.target.value })}
            />
            <datalist id="lumia-image-pref-models">
              {imageModelSuggestions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </label>
          <Button className="secondary small" disabled={probingImage} onClick={() => void doProbeImage()}>
            <PlugZap size={14} />
            {probingImage ? '探测中' : '探测生图模型'}
          </Button>
        </div>
        {imageProbe && (
          <p className={imageProbe.ok ? 'probe-status ok' : 'probe-status err'}>
            {imageProbe.ok
              ? `生图网关 ${imageProbe.endpoint}：发现 ${imageProbe.imageModels?.length ?? 0} 个画图模型`
              : imageProbe.message || '生图网关探测失败'}
          </p>
        )}
        {discoveredImageModels.length > 0 && (
          <div className="model-catalog-wrap">
            <div className="model-catalog-head">
              <span>已发现画图模型（/v1/models?kind=image）</span>
              <span className="muted-count">{discoveredImageModels.length}</span>
            </div>
            <div className="model-catalog" role="listbox" aria-label="发现的生图模型">
              {discoveredImageModels.map((m) => {
                const active = (config.imageModel ?? '') === m.id
                const inPrice = formatTokenPrice(m.pricing?.prompt)
                const outPrice = formatTokenPrice(m.pricing?.completion)
                return (
                  <button
                    type="button"
                    key={m.id}
                    role="option"
                    aria-selected={active}
                    className={'model-item' + (active ? ' selected' : '')}
                    onClick={() => setValue({ imageModel: m.id })}
                  >
                    <div className="model-item-top">
                      <span className="model-title">
                        {m.magpieLabel || m.displayName || m.id}
                      </span>
                      <span className="model-badges">
                        {m.ownedBy && <span className="model-tag channel">{m.ownedBy}</span>}
                        <span className="model-tag proto">画图</span>
                      </span>
                    </div>
                    <div className="model-item-sub">
                      <code className="model-id">{m.id}</code>
                      {(inPrice || outPrice) && (
                        <span className="model-meta">
                          {inPrice ? `in ${inPrice}` : ''}
                          {inPrice && outPrice ? ' / ' : ''}
                          {outPrice ? `out ${outPrice}` : ''}
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        )}
        {imageProvider === 'magpie' && provider !== 'magpie' && (
          <>
            <p>Magpie 网关密钥（若远程或带鉴权网关需要 API Key，可在此保存）：</p>
            <KeyEditor name="magpie" />
          </>
        )}
        <label>
          默认生成透明背景（不支持时自动 BiRefNet 抠底）
          <input
            type="checkbox"
            checked={config.imageTransparent ?? true}
            onChange={(e) => setValue({ imageTransparent: e.target.checked })}
          />
        </label>
          </section>
        )}

        {showLocal && (
          <section className="ai-config-col ai-network-settings">
            <h3>国内网络与本地模型加速</h3>
        <div className="flex items-center gap-2">
          <label className="grow">
            HuggingFace 镜像
            <input
              placeholder="如 https://hf-mirror.com"
              value={config.hfMirror ?? ''}
              onChange={(e) => setValue({ hfMirror: e.target.value })}
            />
          </label>
          <Button
            className="small"
            onClick={() => setValue({ hfMirror: 'https://hf-mirror.com' })}
          >
            填国内镜像
          </Button>
        </div>
        <label>
          HTTP/SOCKS 代理（用于 yt-dlp 与模型下载）
          <input
            placeholder="如 http://127.0.0.1:7890"
            value={config.proxyUrl ?? ''}
            onChange={(e) => setValue({ proxyUrl: e.target.value })}
          />
        </label>

        <h3>语音与 MCP</h3>
        <label>
          按住说话
          <select
            value={config.hotkey}
            onChange={(e) => setValue({ hotkey: e.target.value as typeof config.hotkey })}
          >
            {['F8', 'F9', 'F10'].map((key) => (
              <option key={key}>{key}</option>
            ))}
          </select>
        </label>
        <label>
          最长录音（秒）
          <input
            type="number"
            min={3}
            max={60}
            value={config.maxSeconds}
            onChange={(e) => setValue({ maxSeconds: +e.target.value })}
          />
        </label>
        <label>
          Hindsight 记忆服务地址（可选，留空使用内置本地分层记忆）
          <input
            placeholder="留空即本地离线运行，如 http://127.0.0.1:8888"
            value={config.hindsightUrl ?? ''}
            onChange={(e) => setValue({ hindsightUrl: e.target.value })}
          />
        </label>
        <LocalMemory />
        <label>
          本地 MCP 服务
          <input
            type="checkbox"
            checked={config.mcp}
            onChange={(e) => setValue({ mcp: e.target.checked })}
          />
        </label>
        {status?.mcpPort && <p>127.0.0.1:{status.mcpPort} / mcp</p>}
          </section>
        )}
        {showLocal && (
          <section className="ai-config-col ai-model-settings">
            <LocalModels config={config} onChange={setValue} />
          </section>
        )}
      </div>
      <footer>
        <Button onClick={() => refresh(true)}>
          {status?.state === 'ready' ? '刷新模型状态' : '启动本地服务'}
        </Button>
        <Button
          className="primary"
          onClick={async () => {
            try {
              await savePreferences(config)
              set({ modal: null })
            } catch (error) {
              notify(error)
            }
          }}
        >
          保存设置
        </Button>
      </footer>
    </Modal>
  )
}
function Resources() {
  const [provider, change] = useState<Service>('freesound')
  const [items, show] = useState<OnlineMedia[]>([])
  const [term, search] = useState('')
  const [busy, wait] = useState(false)
  const configured = useAI((s) => s.status?.configured.includes(provider))
  return (
    <Modal title="在线素材（CC0 / 免版税）">
      <div className="flex items-center gap-1">
        {Object.entries(sources).map(([key, name]) => (
          <Button
            key={key}
            aria-pressed={provider === key}
            onClick={() => {
              change(key as Service)
              show([])
            }}
          >
            {name}
          </Button>
        ))}
      </div>
      <KeyEditor name={provider} />
      {configured && (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            wait(true)
            void window.lumia
              .online(provider, term)
              .then(show)
              .catch(notify)
              .finally(() => wait(false))
          }}
        >
          <input
            aria-label="搜索在线素材"
            className="grow"
            placeholder="搜索素材"
            value={term}
            onChange={(e) => search(e.target.value)}
          />
          <Button className="primary" disabled={busy || !term.trim()}>
            {busy ? <LoaderCircle /> : '搜索'}
          </Button>
        </form>
      )}
      <div className="config-list">
        {items.map((item) => (
          <div key={item.id}>
            <h3>{item.title}</h3>
            <p>
              {item.author} / {item.license}
            </p>
            <p className="url">{item.url}</p>
            <Tool
              label="下载并导入"
              icon={CloudDownload}
              onClick={() => {
                set({ modal: null })
                void window.lumia.cacheMedia(item.id, state().project.settings.proxy).catch(notify)
              }}
            >
              下载并导入
            </Tool>
          </div>
        ))}
      </div>
    </Modal>
  )
}
export function AssistantDialogs() {
  const modal = useEditor((s) => s.modal)
  const status = useAI((s) => s.status)
  useEffect(() => {
    if (modal === 'ai' || modal === 'online') void refresh()
  }, [modal])
  if (modal === 'ai' && status) return <Preferences initial={status.settings} />
  if (modal === 'online') return <Resources />
  return null
}
