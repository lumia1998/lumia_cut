import type { CanvasSize, Clip, PresenterExpression, PresenterStyle } from '@lumia/core-schema'

const customImages = new Map<string, Promise<HTMLImageElement>>()

export function loadPresenterAsset(assetId: string): Promise<HTMLImageElement> {
  let cached = customImages.get(assetId)
  if (!cached) {
    cached = new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => resolve(img)
      img.onerror = () => {
        customImages.delete(assetId)
        reject(new Error('无法加载自定义数字人图片素材'))
      }
      img.src = 'lumia://preview/' + assetId
    })
    customImages.set(assetId, cached)
  }
  return cached
}

function drawMouth(
  ctx: CanvasRenderingContext2D,
  style: PresenterStyle,
  mouth: number,
  k: number,
  x: number,
  y: number,
) {
  ctx.save()
  ctx.translate(x, y)
  const level = Math.max(0, Math.min(4, Math.round(mouth)))

  if (style === 'robot') {
    const bars = 5
    const w = 10 * k
    const gap = 6 * k
    const total = bars * w + (bars - 1) * gap
    const heights = [
      [4, 4, 4, 4, 4],
      [6, 12, 16, 12, 6],
      [10, 22, 30, 22, 10],
      [18, 34, 44, 34, 18],
      [14, 28, 36, 28, 14],
    ][level]
    ctx.fillStyle = level === 0 ? '#5eead4' : '#2dd4bf'
    for (let i = 0; i < bars; i++) {
      const h = heights[i] * k
      ctx.beginPath()
      ctx.roundRect(-total / 2 + i * (w + gap), -h / 2, w, h, 4 * k)
      ctx.fill()
    }
    ctx.restore()
    return
  }

  ctx.strokeStyle = style === 'cat' ? '#5b3727' : '#5e2330'
  ctx.lineWidth = 4.5 * k
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (level === 0) {
    // Closed peaceful smile
    ctx.beginPath()
    if (style === 'cat') {
      ctx.moveTo(-24 * k, -2 * k)
      ctx.quadraticCurveTo(-12 * k, 12 * k, 0, 2 * k)
      ctx.quadraticCurveTo(12 * k, 12 * k, 24 * k, -2 * k)
    } else {
      ctx.moveTo(-26 * k, 0)
      ctx.quadraticCurveTo(0, 14 * k, 26 * k, 0)
    }
    ctx.stroke()
    ctx.restore()
    return
  }

  const shapes = [
    { rx: 22, ry: 4 },
    { rx: 24, ry: 11 },
    { rx: 28, ry: 20 },
    { rx: 32, ry: 29 },
    { rx: 20, ry: 26 },
  ][level]

  ctx.fillStyle = '#7f1d2d'
  ctx.beginPath()
  ctx.ellipse(0, 6 * k, shapes.rx * k, shapes.ry * k, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.stroke()

  // Upper teeth highlight on levels 2-3
  if (level === 2 || level === 3) {
    ctx.fillStyle = '#fffaf5'
    ctx.beginPath()
    ctx.roundRect(-shapes.rx * 0.62 * k, (6 - shapes.ry * 0.85) * k, shapes.rx * 1.24 * k, 9 * k, 3 * k)
    ctx.fill()
  }
  // Tongue hint on levels 2-4
  if (level >= 2) {
    ctx.fillStyle = '#f47286'
    ctx.beginPath()
    ctx.ellipse(0, (6 + shapes.ry * 0.45) * k, shapes.rx * 0.56 * k, shapes.ry * 0.36 * k, 0, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

function drawEyes(
  ctx: CanvasRenderingContext2D,
  style: PresenterStyle,
  expression: PresenterExpression,
  k: number,
  y: number,
) {
  const spread = style === 'cat' ? 58 * k : 50 * k
  const drawOne = (side: -1 | 1) => {
    const cx = side * spread
    ctx.save()
    ctx.translate(cx, y)
    if (style === 'robot') {
      ctx.fillStyle = expression === 'surprised' ? '#fef08a' : '#5eead4'
      ctx.strokeStyle = '#5eead4'
      ctx.lineWidth = 6 * k
      ctx.lineCap = 'round'
      if (expression === 'happy' || (expression === 'wink' && side === 1)) {
        ctx.beginPath()
        ctx.arc(0, 4 * k, 18 * k, Math.PI * 1.1, Math.PI * 1.9)
        ctx.stroke()
      } else if (expression === 'serious') {
        ctx.beginPath()
        ctx.roundRect(-20 * k, -6 * k, 40 * k, 14 * k, 4 * k)
        ctx.fill()
      } else {
        const r = expression === 'surprised' ? 20 * k : 15 * k
        ctx.beginPath()
        ctx.arc(0, 0, r, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()
      return
    }

    // Eyebrows
    ctx.strokeStyle = style === 'cat' ? '#7c4d35' : '#2f2538'
    ctx.lineWidth = 5 * k
    ctx.lineCap = 'round'
    ctx.beginPath()
    if (expression === 'serious') {
      ctx.moveTo(-22 * k, (-26 - side * 5) * k)
      ctx.lineTo(20 * k, (-26 + side * 5) * k)
    } else if (expression === 'surprised') {
      ctx.moveTo(-20 * k, -34 * k)
      ctx.quadraticCurveTo(0, -44 * k, 20 * k, -34 * k)
    } else {
      ctx.moveTo(-20 * k, -28 * k)
      ctx.quadraticCurveTo(0, -35 * k, 20 * k, -28 * k)
    }
    ctx.stroke()

    if (expression === 'happy' || (expression === 'wink' && side === 1)) {
      ctx.strokeStyle = '#241b2c'
      ctx.lineWidth = 5.5 * k
      ctx.beginPath()
      ctx.arc(0, 4 * k, 16 * k, Math.PI * 1.15, Math.PI * 1.85)
      ctx.stroke()
    } else {
      const rx = expression === 'surprised' ? 18 * k : 15 * k
      const ry = expression === 'surprised' ? 21 * k : 17 * k
      ctx.fillStyle = '#ffffff'
      ctx.beginPath()
      ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = style === 'cat' ? '#1f2937' : '#241c35'
      ctx.beginPath()
      ctx.ellipse(0, 1 * k, rx * 0.68, ry * 0.72, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#ffffff'
      ctx.beginPath()
      ctx.arc(-5 * k, -5 * k, 4.5 * k, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(5 * k, 4 * k, 2.2 * k, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }
  drawOne(-1)
  drawOne(1)
}

export async function paintPresenter(
  ctx: CanvasRenderingContext2D,
  clip: Extract<Clip, { kind: 'shape' }>,
  size: CanvasSize,
  mouthState: number,
  signal?: AbortSignal,
) {
  const info = clip.presenter
  if (!info) return
  const k = Math.min(size.width, size.height) / 1080
  const expression: PresenterExpression = info.expression ?? 'neutral'
  const bob = mouthState > 0 ? -Math.min(4, mouthState) * 1.6 * k : 0

  if (info.customAssetId) {
    const img = await loadPresenterAsset(info.customAssetId)
    if (signal?.aborted) return
    const maxW = 500 * k
    const maxH = 620 * k
    const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight)
    const w = img.naturalWidth * scale
    const h = img.naturalHeight * scale
    ctx.save()
    ctx.translate(0, bob)
    ctx.drawImage(img, -w / 2, -h / 2, w, h)
    // Overlay subtle lip-sync mouth indicator on lower-center face area
    drawMouth(ctx, 'host', mouthState, k * 0.85, 0, h * 0.08)
    ctx.restore()
    return
  }

  ctx.save()
  ctx.translate(0, bob)

  if (info.style === 'host') {
    // Shoulders & blazer
    ctx.fillStyle = '#1e293b'
    ctx.beginPath()
    ctx.roundRect(-165 * k, 115 * k, 330 * k, 175 * k, [120 * k, 120 * k, 24 * k, 24 * k])
    ctx.fill()
    // Shirt collar V-neck
    ctx.fillStyle = '#f8fafc'
    ctx.beginPath()
    ctx.moveTo(-42 * k, 115 * k)
    ctx.lineTo(0, 195 * k)
    ctx.lineTo(42 * k, 115 * k)
    ctx.closePath()
    ctx.fill()
    // Accent tie/pendant
    ctx.fillStyle = '#2dd4bf'
    ctx.beginPath()
    ctx.moveTo(-12 * k, 130 * k)
    ctx.lineTo(12 * k, 130 * k)
    ctx.lineTo(18 * k, 220 * k)
    ctx.lineTo(0, 244 * k)
    ctx.lineTo(-18 * k, 220 * k)
    ctx.closePath()
    ctx.fill()
    // Neck
    ctx.fillStyle = '#f5cba7'
    ctx.beginPath()
    ctx.roundRect(-28 * k, 72 * k, 56 * k, 64 * k, 16 * k)
    ctx.fill()
    // Back hair
    ctx.fillStyle = '#2d2438'
    ctx.beginPath()
    ctx.ellipse(0, -42 * k, 152 * k, 166 * k, 0, 0, Math.PI * 2)
    ctx.fill()
    // Face
    ctx.fillStyle = '#fde2c8'
    ctx.beginPath()
    ctx.ellipse(0, -28 * k, 124 * k, 136 * k, 0, 0, Math.PI * 2)
    ctx.fill()
    // Cheek blush
    ctx.fillStyle = 'rgba(244, 114, 134, 0.25)'
    ctx.beginPath()
    ctx.ellipse(-74 * k, 2 * k, 22 * k, 12 * k, 0, 0, Math.PI * 2)
    ctx.ellipse(74 * k, 2 * k, 22 * k, 12 * k, 0, 0, Math.PI * 2)
    ctx.fill()
    // Front bangs
    ctx.fillStyle = '#2d2438'
    ctx.beginPath()
    ctx.moveTo(-130 * k, -66 * k)
    ctx.quadraticCurveTo(-50 * k, -195 * k, 50 * k, -182 * k)
    ctx.quadraticCurveTo(132 * k, -150 * k, 130 * k, -60 * k)
    ctx.quadraticCurveTo(50 * k, -125 * k, -18 * k, -92 * k)
    ctx.quadraticCurveTo(-82 * k, -110 * k, -130 * k, -66 * k)
    ctx.fill()
    // Studio headset mic
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 5 * k
    ctx.beginPath()
    ctx.moveTo(122 * k, -12 * k)
    ctx.quadraticCurveTo(116 * k, 46 * k, 54 * k, 54 * k)
    ctx.stroke()
    ctx.fillStyle = '#0f172a'
    ctx.beginPath()
    ctx.ellipse(48 * k, 54 * k, 9 * k, 6 * k, 0, 0, Math.PI * 2)
    ctx.fill()
    drawEyes(ctx, 'host', expression, k, -36 * k)
    drawMouth(ctx, 'host', mouthState, k, 0, 38 * k)
  } else if (info.style === 'cat') {
    // Body & scarf
    ctx.fillStyle = '#fb923c'
    ctx.beginPath()
    ctx.roundRect(-145 * k, 118 * k, 290 * k, 165 * k, [110 * k, 110 * k, 28 * k, 28 * k])
    ctx.fill()
    ctx.fillStyle = '#2dd4bf'
    ctx.beginPath()
    ctx.roundRect(-102 * k, 102 * k, 204 * k, 42 * k, 21 * k)
    ctx.fill()
    // Ears
    for (const side of [-1, 1] as const) {
      ctx.fillStyle = '#fdba74'
      ctx.beginPath()
      ctx.moveTo(side * 42 * k, -128 * k)
      ctx.lineTo(side * 124 * k, -210 * k)
      ctx.lineTo(side * 134 * k, -74 * k)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = '#fda4af'
      ctx.beginPath()
      ctx.moveTo(side * 60 * k, -126 * k)
      ctx.lineTo(side * 112 * k, -184 * k)
      ctx.lineTo(side * 116 * k, -92 * k)
      ctx.closePath()
      ctx.fill()
    }
    // Head
    ctx.fillStyle = '#fed7aa'
    ctx.beginPath()
    ctx.ellipse(0, -24 * k, 142 * k, 128 * k, 0, 0, Math.PI * 2)
    ctx.fill()
    // Forehead stripes
    ctx.fillStyle = '#ea580c'
    for (const dx of [-24, 0, 24]) {
      ctx.beginPath()
      ctx.roundRect((dx - 6) * k, -142 * k, 12 * k, 32 * k, 6 * k)
      ctx.fill()
    }
    // Whiskers
    ctx.strokeStyle = '#7c4d35'
    ctx.lineWidth = 3.5 * k
    for (const side of [-1, 1] as const) {
      for (const dy of [-10, 6, 22]) {
        ctx.beginPath()
        ctx.moveTo(side * 86 * k, dy * k)
        ctx.lineTo(side * 144 * k, (dy - 4) * k)
        ctx.stroke()
      }
    }
    // Nose
    ctx.fillStyle = '#fb7185'
    ctx.beginPath()
    ctx.moveTo(-10 * k, 4 * k)
    ctx.lineTo(10 * k, 4 * k)
    ctx.lineTo(0, 16 * k)
    ctx.closePath()
    ctx.fill()
    drawEyes(ctx, 'cat', expression, k, -36 * k)
    drawMouth(ctx, 'cat', mouthState, k, 0, 38 * k)
  } else {
    // Robot torso
    ctx.fillStyle = '#334155'
    ctx.beginPath()
    ctx.roundRect(-146 * k, 118 * k, 292 * k, 165 * k, [88 * k, 88 * k, 26 * k, 26 * k])
    ctx.fill()
    ctx.fillStyle = '#0f172a'
    ctx.beginPath()
    ctx.roundRect(-62 * k, 152 * k, 124 * k, 68 * k, 14 * k)
    ctx.fill()
    ctx.fillStyle = '#2dd4bf'
    ctx.beginPath()
    ctx.arc(0, 186 * k, 16 * k, 0, Math.PI * 2)
    ctx.fill()
    // Antenna
    ctx.strokeStyle = '#94a3b8'
    ctx.lineWidth = 8 * k
    ctx.beginPath()
    ctx.moveTo(0, -156 * k)
    ctx.lineTo(0, -214 * k)
    ctx.stroke()
    ctx.fillStyle = '#2dd4bf'
    ctx.beginPath()
    ctx.arc(0, -222 * k, 16 * k, 0, Math.PI * 2)
    ctx.fill()
    // Head shell
    ctx.fillStyle = '#475569'
    ctx.strokeStyle = '#94a3b8'
    ctx.lineWidth = 5 * k
    ctx.beginPath()
    ctx.roundRect(-142 * k, -158 * k, 284 * k, 250 * k, 64 * k)
    ctx.fill()
    ctx.stroke()
    // Visor screen
    ctx.fillStyle = '#0b1220'
    ctx.beginPath()
    ctx.roundRect(-114 * k, -120 * k, 228 * k, 184 * k, 38 * k)
    ctx.fill()
    drawEyes(ctx, 'robot', expression, k, -52 * k)
    drawMouth(ctx, 'robot', mouthState, k, 0, 18 * k)
  }

  ctx.restore()
}
