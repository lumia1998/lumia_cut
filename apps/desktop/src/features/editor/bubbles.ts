import { bubbleCatalog, defaultTail, type TextBubble } from '@lumia/core-schema'

// All dimensions are relative to the type size. The outer gutters hold tails and shadows.
export function bubbleBounds(width: number, height: number, em: number) {
  return { width: Math.ceil(width + 2.6 * em), height: Math.ceil(height + 2.25 * em) }
}

// Images use a central text area with room for an illustrated border on all sides.
export function imageBounds(width: number, height: number, em: number) {
  return { width: Math.ceil(width * 1.45 + em), height: Math.ceil(height * 1.9 + em) }
}

const css = `
  .frame { position:relative; width:100%; height:100%; color:var(--accent) }
  .right { transform:scaleX(-1) }
  .box { position:absolute; inset:.7em .48em .85em; background:var(--fill); border-radius:.48em }
  .box::before, .box::after, i, b { content:""; display:block; position:absolute }
  .tail { bottom:-.34em; left:18%; width:.68em; height:.54em; background:var(--fill);
          clip-path:polygon(0 0,100% 0,0 100%,14% 30%) }
  .none .tail { display:none }
  .comic .box { border:.078em solid #1b1724; border-radius:.58em;
                filter:drop-shadow(.09em .1em 0 var(--accent)) drop-shadow(.04em .04em 0 #1b1724) }
  .comic .tail { background:#1b1724; bottom:-.48em }
  .comic .tail::before { content:""; position:absolute; background:var(--fill); inset:0 .12em .14em .09em;
                         clip-path:polygon(0 0,100% 0,0 100%,14% 30%) }
  .comic .box::after, .neon .box::after { width:.65em; height:.76em; right:.01em; top:-.45em;
    background:var(--accent); transform:rotate(12deg);
    clip-path:polygon(50% 0,62% 36%,100% 48%,63% 60%,50% 100%,38% 61%,0 48%,38% 37%) }
  .comic .box::before { width:.07em; height:.3em; left:.05em; top:-.38em; background:#1b1724;
                        transform:rotate(-25deg); border-radius:1em; box-shadow:-.18em .06em #1b1724 }
  .chat .box { border-radius:.72em .72em .72em .24em; box-shadow:inset 0 .055em #ffffff80;
               filter:drop-shadow(0 .075em 0 var(--accent)) drop-shadow(0 .09em .08em #022d2a44) }
  .chat .tail { left:0; bottom:-.24em; transform:skew(-12deg) }
  .chat.none .box { border-radius:.72em }
  .chat .box::before { left:.33em; top:.17em; width:.51em; height:.08em; background:#ffffffaa; border-radius:1em }
  .chat .box::after { right:.28em; bottom:.24em; width:.23em; height:.12em;
                      border:solid var(--accent); border-width:0 0 .055em .055em; transform:rotate(-45deg) }
  .cloud .box { border-radius:1.5em; filter:drop-shadow(0 .09em 0 var(--accent)) drop-shadow(0 .07em .08em #652a4144) }
  .cloud .box::before, .cloud .box::after { background:var(--fill); border-radius:50%; width:1.25em; height:.84em;
    left:18%; top:-.2em; box-shadow:.88em -.13em 0 .04em var(--fill), 1.75em 0 0 .02em var(--fill) }
  .cloud .box::after { top:auto; bottom:-.06em; height:.46em; left:25% }
  .cloud .tail { clip-path:none; left:18%; bottom:-.37em; width:.34em; height:.32em; border-radius:50%;
                 box-shadow:-.34em .2em 0 -.06em var(--fill) }
  .cloud b { top:.25em; right:.38em; width:.25em; height:.23em; background:var(--accent);
             clip-path:polygon(50% 100%,0 40%,7% 10%,32% 0,50% 18%,69% 0,93% 10%,100% 40%) }
  .neon .box { border:.045em solid var(--accent); border-radius:.28em;
               box-shadow:inset 0 0 .24em var(--accent), 0 0 .16em var(--accent); }
  .neon .tail { background:var(--accent); bottom:-.41em }
  .neon .box::before { top:-.1em; left:.39em; width:.15em; height:.19em; background:var(--accent);
                       transform:skew(-27deg); box-shadow:.23em 0 var(--accent),.46em 0 var(--accent) }
  .neon .box::after { right:.17em; top:-.38em; background:#f9f5ff }
  .memo .box { border-radius:.05em; box-shadow:0 .095em 0 #30200740;
               background:linear-gradient(-45deg,transparent .29em,var(--fill) .3em) }
  .memo .box::before { width:1.66em; height:.41em; left:50%; top:-.25em;
                       transform:translateX(-50%) rotate(-6deg); background:var(--accent); opacity:.9;
                       clip-path:polygon(0 0,100% 0,96% 50%,100% 100%,0 100%,4% 50%) }
  .memo .box::after { bottom:0; right:0; width:.43em; height:.43em; background:var(--accent);
                      clip-path:polygon(0 0,100% 0,0 100%) }
  .memo .tail { background:var(--accent); transform:rotate(-9deg); bottom:-.39em }
  .ticket .box { background:transparent }
  .ticket .box::before { inset:0; border-radius:.22em; border:.045em solid var(--accent); background:var(--fill);
                 mask:radial-gradient(circle at left center,transparent .14em,black .15em) left/51% 100% no-repeat,
                      radial-gradient(circle at right center,transparent .14em,black .15em) right/51% 100% no-repeat }
  .ticket b { inset:.14em .38em; border-inline:.045em dashed var(--accent) }
  .ticket .box::after { bottom:.10em; left:38%; right:38%; height:.065em;
                        background:repeating-linear-gradient(90deg,var(--accent) 0 .04em,transparent .04em .09em) }
  .ticket .tail { background:var(--accent) }
  .fox .box { border:.055em solid var(--accent); border-radius:.66em; box-shadow:0 .08em var(--accent) }
  .fox .box::before, .fox .box::after { top:-.44em; width:.94em; height:.59em; background:var(--accent);
    clip-path:polygon(0 86%,15% 0,100% 73%,78% 100%,24% 73%) }
  .fox .box::before { left:.12em } .fox .box::after { right:.12em; transform:scaleX(-1) }
  .fox .tail { background:var(--accent); bottom:-.46em }
  .fox b { left:.33em; top:45%; width:.25em; height:.043em; background:var(--accent); box-shadow:0 .13em var(--accent) }
  .plum .box { border-radius:.6em .1em .6em .1em; border:.045em solid var(--accent); box-shadow:.1em .1em #fff }
  .plum .box::after, .plum .box::before { width:.25em; height:.25em; border-radius:50%; background:#ffe69a;
    box-shadow:0 -.19em var(--accent),.18em -.06em var(--accent),.11em .16em var(--accent),-.11em .16em var(--accent),-.18em -.06em var(--accent) }
  .plum .box::before { left:.01em; bottom:.08em } .plum .box::after { top:-.12em; right:.13em }
  .tape .box { border-radius:.08em; box-shadow:.05em .08em #0007 }
  .tape .box::before, .tape .box::after { left:.08em; right:.08em; height:.13em;
    background:repeating-linear-gradient(90deg,var(--accent) 0 .2em,transparent .2em .29em) }
  .tape .box::before { top:.08em } .tape .box::after { bottom:.08em }
  .terminal .box { border-radius:.18em; border:.04em solid var(--accent); box-shadow:0 -.22em var(--accent) }
  .terminal .box::before { width:.095em; height:.095em; top:-.198em; left:.11em; border-radius:50%;
    background:var(--fill); box-shadow:.16em 0 var(--fill),.32em 0 var(--fill) }
  .terminal .box::after { bottom:.29em; right:.23em; width:.22em; height:.09em; background:var(--accent) }
  .pixel .box { border-radius:0; box-shadow:0 .18em var(--accent), 0 -.09em var(--accent), .09em 0 var(--accent), -.09em 0 var(--accent) }
  .pixel .box::before { inset:.1em; border-top:.055em solid #fff9; border-left:.055em solid #fff9 }
  .pixel .tail { bottom:-.54em; background:var(--accent); clip-path:polygon(0 0,100% 0,100% 33%,60% 33%,60% 66%,30% 66%,30% 100%,0 100%) }
  .box { box-sizing:border-box }
  .viewfinder .box { border-radius:0 }
  .viewfinder .box::before { inset:-.08em; border:.06em solid var(--accent);
    mask:linear-gradient(#000 0 0) left top,linear-gradient(#000 0 0) right top,
      linear-gradient(#000 0 0) right bottom,linear-gradient(#000 0 0) left bottom;
    mask-size:.49em .49em; mask-repeat:no-repeat }
  .viewfinder .box::after { left:.19em; top:.18em; width:.14em; height:.14em; border-radius:50%; background:#ff414d }
  .stitch .box { border-radius:.35em; box-shadow:0 .08em .06em #0005 }
  .stitch .box::before { inset:.105em; border:.036em dashed var(--accent); border-radius:.26em }
  .warning .box { border-radius:.06em }
  .warning .box::before, .warning .box::after { left:0; right:0; height:.16em;
    background:repeating-linear-gradient(-52deg,var(--accent) 0 .16em, transparent .16em .34em) }
  .warning .box::before { top:0 } .warning .box::after { bottom:0 }
  .wave .box { border:.045em solid var(--accent); border-radius:.72em .35em; box-shadow:0 .075em var(--accent) }
  .wave .box::before { bottom:.02em; left:23%; right:14%; height:.18em;
    background:radial-gradient(circle at 50% -.05em,transparent .13em,var(--accent) .14em .18em,transparent .19em) 0 0 / .32em .2em }
  .wave .tail { background:var(--accent); bottom:-.43em }
  .frost .box { border:.035em solid var(--accent); background:linear-gradient(135deg,#ffffff55, transparent 50%, #8effed49),var(--fill);
    box-shadow:inset .07em .06em .08em #ffffff38,0 .08em .18em #1717345e; border-radius:.55em }
  .soda .box { border-radius:1.2em; box-shadow:0 .1em 0 var(--accent),inset .075em .075em #fffc }
  .soda .box::after { right:.09em; top:-.07em; width:.39em; height:.39em; border-radius:50%;
    background:var(--fill); border:.04em solid var(--accent); box-shadow:-.53em -.18em 0 -.055em var(--accent),.24em .4em 0 -.1em var(--accent) }
  .seal .box { border-radius:.12em; outline:.065em solid var(--fill); border:.04em solid var(--accent) }
  .seal .box::before { inset:.075em; border:.025em solid var(--accent); border-radius:.055em }
  .seal .box::after { width:.16em; height:.16em; top:46%; right:.21em; transform:rotate(45deg); background:var(--accent) }
`

// Rasterize just the decorative HTML. User text stays on the editor's font-loaded canvas.
const cache = new Map<string, Promise<HTMLImageElement>>()
function loadImage(key: string, src: string) {
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.src = src
  const ready = image.decode().then(() => image).catch(() => {
    cache.delete(key)
    throw Error('无法载入气泡底图，请检查图片素材')
  })
  if (cache.size >= 24) cache.delete(cache.keys().next().value!)
  cache.set(key, ready)
  return ready
}

export function imageBubble(assetId: string) {
  const url = 'lumia://preview/' + assetId
  return cache.get(url) ?? loadImage(url, url)
}

export function bubbleImage(bubble: TextBubble, width: number, height: number, em: number) {
  const preset = bubbleCatalog[bubble.template]
  const fill = bubble.fill ?? preset.fill
  const accent = bubble.accent ?? preset.accent
  const tail = bubble.tail ?? defaultTail(bubble.template)
  const key = [bubble.template, tail, fill, accent, width, height, em].join(':')
  const cached = cache.get(key)
  if (cached) return cached
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <foreignObject width="100%" height="100%">
      <div xmlns="http://www.w3.org/1999/xhtml" class="frame ${bubble.template === 'frame' ? 'viewfinder' : bubble.template} ${tail}"
           style="font-size:${em}px;--fill:${fill};--accent:${accent}">
        <style>${css}</style><div class="box"><i class="tail"></i><b></b></div>
      </div>
    </foreignObject>
  </svg>`
  return loadImage(key, 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup))
}
