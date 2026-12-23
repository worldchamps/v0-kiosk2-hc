"use client"

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { guideOrigins, normalizeRoom, origins, planGuide, type Origin } from "../lib/beach-guide"
import { drawGuide } from "../lib/beach-guide-map"
import type { KioskScope } from "../lib/kiosk-scope"

type Props = {
  scope?: KioskScope
  room: string
  children?: ReactNode
  compact?: boolean
  paused?: boolean
}

export default function BeachRoomGuide(props: Props) {
  const room = normalizeRoom(props.room)
  const choices = guideOrigins(props.scope, room)
  if (!choices.length) return props.children
  return <Journey key={room + choices.join()} {...props} room={room} choices={choices} />
}

function Journey({ room, choices, children, paused, compact }: Props & { choices: Origin[] }) {
  const [picked, pick] = useState<Origin | undefined>(choices.length === 1 ? choices[0] : undefined)
  const [map, showMap] = useState(false)
  const [failed, fail] = useState(false)
  const [images, setImages] = useState<HTMLImageElement[]>([])
  const [index, select] = useState(0)
  const [run, replay] = useState(0)
  const [finished, finish] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const progress = useRef<HTMLDivElement>(null)
  const stopped = useRef(paused)
  stopped.current = paused
  const legs = useMemo(() => picked ? planGuide(picked,room) : [],[picked,room])
  const leg = legs[index]

  function seek(next: number) {
    select(next)
    finish(false)
    replay(n => n+1)
  }

  useEffect(() => {
    if (!legs.length) return
    let alive = true
    const timeout = window.setTimeout(() => { if (alive) fail(true) }, 2200)
    async function load() {
      try {
        const loaded = await Promise.all(legs.map(async leg => {
          const image = new Image()
          image.src = "/beach-guide/" + leg.scene + ".webp"
          await image.decode()
          return image
        }))
        if (alive) setImages(loaded)
      } catch {
        if (alive) fail(true)
      } finally {
        window.clearTimeout(timeout)
      }
    }
    void load()
    return () => { alive = false; window.clearTimeout(timeout) }
  },[legs])

  useEffect(() => {
    const el = canvas.current
    if (failed || map || !el || !images[index] || !leg) return
    const duration = Math.min(6000,(compact ? 6900 : 17500)/legs.length)
    let frame = 0, elapsed = 0, previous = 0, lastDraw = 0
    let observer: ResizeObserver | undefined
    const error = () => fail(true)
    try {
      const ctx = el.getContext("2d")
      if (!ctx) return error()
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      const draw = () => {
        try {
          drawGuide(ctx,images[index],leg,reduced ? 1 : elapsed/duration)
          if (progress.current) progress.current.style.transform = "scaleX(" + (index + elapsed/duration)/legs.length + ")"
        } catch { error() }
      }
      const tick = (now: number) => {
        if (previous && !stopped.current) elapsed = Math.min(duration,elapsed + now-previous)
        previous = now
        if ((!stopped.current && now-lastDraw >= 32) || elapsed === duration) {
          lastDraw = now
          draw()
        }
        if (elapsed < duration) frame = requestAnimationFrame(tick)
        else if (index+1 === legs.length) finish(true)
        else select(index+1)
      }
      observer = new ResizeObserver(draw)
      observer.observe(el)
      el.addEventListener("contextlost",error)
      draw()
      frame = requestAnimationFrame(tick)
    } catch { error() }
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      el.removeEventListener("contextlost",error)
    }
  },[images,leg,index,run,failed,map,compact,legs.length])

  if (failed || (picked && !legs.length)) return children
  if (!picked) return <div className="beach-choice">
    <strong>지금 계신 키오스크를 선택하세요</strong>
    <div>{choices.map(id => <button type="button" key={id} onClick={() => pick(id)}>{origins[id]}</button>)}</div>
    {children}
  </div>
  if (map) return <div className="beach-choice">
    <button type="button" onClick={() => { showMap(false); seek(0) }}>객실 가는 길 다시 보기</button>
    {children}
  </div>

  return <section className="beach-guide" aria-label={room + "호 가는 길"}>
    <div className="bg-title" aria-live="polite">
      <span>{leg.place}</span>
      <strong>{finished ? room[0] + "동 " + leg.end + "에 도착했습니다" : leg.instruction}</strong>
    </div>
    <div className="bg-view">
      {images.length ? <canvas ref={canvas} role="img" aria-label={leg.start + "에서 " + leg.end + "까지"} /> : <span>안내도를 불러오고 있습니다</span>}
    </div>
    <div className="bg-track"><div ref={progress} /></div>
    <div className="bg-controls">
      {legs.length > 1 && <>
        <button type="button" aria-label="이전 구간" disabled={!index} onClick={() => seek(index-1)}>‹</button>
        <span>{index+1} / {legs.length}</span>
        <button type="button" aria-label="다음 구간" disabled={index === legs.length-1} onClick={() => seek(index+1)}>›</button>
      </>}
      <button type="button" className="bg-replay" onClick={() => seek(0)}>다시 보기</button>
      {choices.length > 1 && <button type="button" onClick={() => { pick(undefined); setImages([]); seek(0) }}>출발지 변경</button>}
      {children && <button type="button" onClick={() => showMap(true)}>건물 지도</button>}
    </div>
  </section>
}
