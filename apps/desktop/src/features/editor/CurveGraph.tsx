import { useRef, useState } from 'react'

interface CurveGraphProps {
  values: number[]
  minimum: number
  maximum: number
  color?: string
  height?: number
  onChange: (next: number[]) => void
}

export function CurveGraph({
  values,
  minimum,
  maximum,
  color = 'var(--mint-9)',
  height = 96,
  onChange,
}: CurveGraphProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [active, setActive] = useState<number | null>(null)
  const width = 220
  const pad = 10
  const innerW = width - pad * 2
  const innerH = height - pad * 2
  const count = Math.max(2, values.length)

  const xOf = (i: number) => pad + (i / (count - 1)) * innerW
  const yOf = (v: number) => {
    const norm = Math.max(0, Math.min(1, (v - minimum) / Math.max(1e-6, maximum - minimum)))
    return pad + (1 - norm) * innerH
  }

  // Smooth monotone-ish cubic spline path through control points
  const pts = values.map((v, i) => ({ x: xOf(i), y: yOf(v) }))
  const path = pts
    .map((pt, i) => {
      if (i === 0) return `M ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`
      const prev = pts[i - 1]
      const cx = ((prev.x + pt.x) / 2).toFixed(1)
      return `C ${cx} ${prev.y.toFixed(1)}, ${cx} ${pt.y.toFixed(1)}, ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`
    })
    .join(' ')

  const updatePoint = (index: number, clientY: number) => {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const relY = (clientY - rect.top) * (height / Math.max(1, rect.height))
    const norm = Math.max(0, Math.min(1, 1 - (relY - pad) / innerH))
    const raw = minimum + norm * (maximum - minimum)
    const rounded = Math.round(raw * 100) / 100
    onChange(values.map((v, i) => (i === index ? rounded : v)))
  }

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${width} ${height}`}
      className="curve-graph"
      style={{
        width: '100%',
        height,
        background: 'var(--slate-2)',
        border: '1px solid var(--slate-5)',
        borderRadius: 6,
        display: 'block',
        touchAction: 'none',
        userSelect: 'none',
      }}
      role="img"
      aria-label="曲线编辑器"
    >
      {[0.25, 0.5, 0.75].map((g) => (
        <line
          key={g}
          x1={pad}
          x2={width - pad}
          y1={pad + g * innerH}
          y2={pad + g * innerH}
          stroke="var(--slate-4)"
          strokeWidth={1}
          strokeDasharray="3 3"
        />
      ))}
      {minimum < 1 && maximum > 1 && (
        <line
          x1={pad}
          x2={width - pad}
          y1={yOf(1)}
          y2={yOf(1)}
          stroke="var(--slate-6)"
          strokeWidth={1}
        />
      )}
      <path d={path} fill="none" stroke={color} strokeWidth={2} />
      {pts.map((pt, index) => (
        <circle
          key={index}
          cx={pt.x}
          cy={pt.y}
          r={active === index ? 6 : 4.5}
          fill={active === index ? '#fff' : color}
          stroke="var(--slate-1)"
          strokeWidth={1.5}
          style={{ cursor: 'ns-resize' }}
          onPointerDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setActive(index)
            const move = (ev: PointerEvent) => updatePoint(index, ev.clientY)
            const up = () => {
              setActive(null)
              window.removeEventListener('pointermove', move)
            }
            window.addEventListener('pointermove', move)
            window.addEventListener('pointerup', up, { once: true })
          }}
        />
      ))}
    </svg>
  )
}
