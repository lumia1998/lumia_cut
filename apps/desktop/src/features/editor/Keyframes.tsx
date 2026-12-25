import { Diamond, ChevronLeft, ChevronRight, Trash2 } from 'lucide-react'
import { timecode, type Clip, type Keyframe } from '@lumia/core-schema'
import { setKey, sourceTick, transformAt } from '@lumia/editor-core'
import { Tool } from '../../components/ui'
import { seek, update, useEditor } from './state'

const names = {
  linear: '线性',
  'ease-in': '缓入',
  'ease-out': '缓出',
  'ease-in-out': '缓入缓出',
  hold: '保持',
}
export function Keyframes({ item }: { item: Clip }) {
  const at = useEditor((s) => s.tick)
  const fps = useEditor((s) => s.project.fps)
  const time = sourceTick(item, at)
  const keys = item.keyframes ?? []
  const visible = keys.filter((k) => k.at >= item.in && k.at < item.out)
  const current = visible.find((k) => k.at === time)
  const before = visible.findLast((k) => k.at < time)
  const after = visible.find((k) => k.at > time)
  const remove = () => {
    const rest = keys.filter((k) => k.at !== time)
    update({
      ...item,
      keyframes: rest.length ? rest : undefined,
      transform: rest.length ? item.transform : transformAt(item, at),
    })
  }
  const go = (key: Keyframe) => seek(item.start + key.at - item.in)
  return (
    <div className="keys">
      <div className="flex items-center gap-1">
        <span className="grow">关键帧</span>
        <Tool
          icon={ChevronLeft}
          label="上一关键帧"
          disabled={!before}
          onClick={() => before && go(before)}
        />
        <Tool
          icon={Diamond}
          label={current ? '移除关键帧' : '添加关键帧'}
          aria-pressed={!!current}
          disabled={at < item.start || at >= item.end}
          onClick={() => (current ? remove() : update(setKey(item, at, transformAt(item, at))))}
        />
        <Tool icon={ChevronRight} label="下一关键帧" disabled={!after} onClick={() => after && go(after)} />
        {!!keys.length && (
          <Tool
            icon={Trash2}
            label="清除关键帧"
            onClick={() => update({ ...item, transform: transformAt(item, at), keyframes: undefined })}
          />
        )}
      </div>
      {!!keys.length && (
        <>
          <div className="key-ruler">
            {visible.map((k) => (
              <button
                key={k.at}
                title={timecode(item.start + k.at - item.in, fps)}
                aria-label={'定位 ' + timecode(item.start + k.at - item.in, fps)}
                aria-pressed={k === current}
                style={{ left: (100 * (k.at - item.in)) / (item.out - item.in) + '%' }}
                onClick={() => go(k)}
              >
                <Diamond size={12} fill="currentColor" />
              </button>
            ))}
          </div>
          {current && (
            <label className="flex items-center justify-between">
              出帧曲线
              <select
                aria-label="出帧曲线"
                value={current.easing}
                onChange={(e) =>
                  update(setKey(item, at, transformAt(item, at), e.target.value as Keyframe['easing']))
                }
              >
                {Object.entries(names).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
    </div>
  )
}
