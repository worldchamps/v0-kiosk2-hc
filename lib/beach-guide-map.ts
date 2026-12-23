import atlas from "./beach-guide-atlas.json"
import type { Leg, Point } from "./beach-guide"

// Project onto the same orthographic plane as the rendered floor. No WebGL on the kiosk.
export function drawGuide(ctx: CanvasRenderingContext2D, image: HTMLImageElement, leg: Leg, time: number) {
  const { canvas } = ctx
  const w = canvas.clientWidth, h = canvas.clientHeight
  if (!w || !h) return
  const dpr = Math.min(1.5, window.devicePixelRatio || 1)
  if (canvas.width !== Math.round(w*dpr)) canvas.width = Math.round(w*dpr)
  if (canvas.height !== Math.round(h*dpr)) canvas.height = Math.round(h*dpr)
  const { matrix: [ox,oy,dx,dy,ex,ey], width, height } = atlas[leg.scene]
  if (image.naturalWidth !== width || image.naturalHeight !== height) throw new Error("Guide scene mismatch")
  const pts: Point[] = leg.path.map(([x,y]) => [ox+dx*x+ex*y,oy+dy*x+ey*y])
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
  const left = Math.min(...xs), top = Math.min(...ys)
  const spanX = Math.max(...xs)-left, spanY = Math.max(...ys)-top
  const lengths = pts.slice(1).map(([x,y],i) => Math.hypot(x-xs[i],y-ys[i]))
  const t = Math.max(0,Math.min(1,(time-.09)/.74))
  let remaining = lengths.reduce((a,b) => a+b,0)*t
  let index = 0
  while (index < lengths.length-1 && remaining > lengths[index]) remaining -= lengths[index++]
  const vx = xs[index+1]-xs[index], vy = ys[index+1]-ys[index]
  const fraction = remaining / lengths[index]
  const here: Point = [xs[index]+vx*fraction,ys[index]+vy*fraction]
  const unit = Math.max(.58, Math.min(1.3, w/730, h/340))
  const marginX = 60*unit, marginY = Math.min(h*.31,84*unit)
  const zoom = Math.min((w-2*marginX)/Math.max(1,spanX), (h-2*marginY)/Math.max(1,spanY),
    w/850, h/550) * (.93+.07*t)
  const cx = .7*(left+spanX/2)+.3*here[0]
  const cy = .7*(top+spanY/2)+.3*here[1]
  // Keep both the moving arrow and the door on screen, even on a long corridor.
  const tx = Math.max(marginX-left*zoom,Math.min(w-marginX-(left+spanX)*zoom,w/2-cx*zoom))
  const ty = Math.max(marginY-top*zoom,Math.min(h-marginY-(top+spanY)*zoom,h/2-cy*zoom))
  const screen = ([x,y]: Point): Point => [x*zoom+tx,y*zoom+ty]
  const path = pts.map(screen)
  const active = screen(here)
  const start = path[0], end = path[path.length-1]
  const blue = "#0754d8", ink = "#152e4c", green = "#00735e"
  ctx.setTransform(dpr,0,0,dpr,0,0)
  ctx.clearRect(0,0,w,h)
  ctx.drawImage(image,tx,ty,width*zoom,height*zoom)
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  function line(p: Point[], color: string, size: number, dash: number[] = []) {
    ctx.beginPath()
    ctx.moveTo(...p[0])
    for (const point of p.slice(1)) ctx.lineTo(...point)
    ctx.strokeStyle = color
    ctx.lineWidth = unit*size
    ctx.setLineDash(dash.map(n => n*unit))
    ctx.stroke()
    ctx.setLineDash([])
  }
  function disc([x,y]: Point, r: number, color: string) {
    ctx.beginPath()
    ctx.arc(x,y,r*unit,0,Math.PI*2)
    ctx.fillStyle = color
    ctx.fill()
  }
  function label(point: Point, text: string, color: string, above: boolean) {
    const [x,y] = point
    ctx.font = "bold " + Math.round(20*unit) + "px Pretendard, 'Malgun Gothic', sans-serif"
    const half = ctx.measureText(text).width/2+15*unit
    const x1 = Math.max(half+4, Math.min(w-half-4,x))
    const y1 = Math.max(24*unit, Math.min(h-24*unit,y+(above ? -54 : 54)*unit))
    line([point,[x1,y1]],"#fff",6)
    line([point,[x1,y1]],color,3)
    ctx.beginPath()
    ctx.roundRect(x1-half,y1-21*unit,2*half,42*unit,12*unit)
    ctx.strokeStyle = "white"
    ctx.lineWidth = 3*unit
    ctx.stroke()
    ctx.fillStyle = color
    ctx.fill()
    ctx.fillStyle = "white"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(text,x1,y1+unit)
  }
  const done = path.slice(0,index+1).concat([active])
  line(path,"rgba(255,255,255,.94)",11)
  line(path,blue,5,[3,10])
  line(done,"#fff",14)
  line(done,blue,9)
  const upper = end[1] <= start[1]
  if (start[0] >= 0 && start[0] <= w && start[1] >= 0 && start[1] <= h) {
    label(start,leg.start,ink,!upper)
    disc(start,10,"#fff")
    disc(start,6,ink)
  }
  label(end,leg.end,green,upper)
  disc(end, t === 1 ? 25 : 18, "rgba(0,124,99,.23)")
  disc(end,14,"#fff")
  disc(end,10,green)
  disc(end,4,"white")
  if (t < 1) {
    disc(active,25,"rgba(0,77,225,.18)")
    ctx.save()
    ctx.translate(...active)
    ctx.rotate(Math.atan2(vy,vx))
    ctx.scale(unit,unit)
    ctx.beginPath()
    ctx.moveTo(19,0)
    ctx.lineTo(-13,-13)
    ctx.lineTo(-8,0)
    ctx.lineTo(-13,13)
    ctx.closePath()
    ctx.lineWidth = 7
    ctx.strokeStyle = "#fff"
    ctx.stroke()
    ctx.fillStyle = blue
    ctx.fill()
    ctx.restore()
  }
}
