import type { KioskScope } from "./kiosk-scope"

// The scene IDs are plan indices. In particular B4 is button 5 and C2 is button 1.
export const origins = {
  A1: "A동 1층", B1: "B동 1층", C1: "C동 필로티", C2: "C동 로비", D1: "D동 1층",
}
export type Origin = keyof typeof origins
export type Point = [number, number]
export type Scene = Origin | "A2" | "A3" | "B2" | "B3" | "B4" | "C3" | "C4" | "D2" | "D3" | "CD"
export interface Leg {
  scene: Scene
  place: string
  instruction: string
  start: string
  end: string
  path: Point[]
}

export const rooms = {
  A: [131,132,133,135,231,232,233,235,331,332,333],
  B: [223,225,226,321,322,323,325,326,521,522,523,525,526],
  C: [103,105,201,202,203,205,206,301,302,303,305],
  D: [111,112,113,115,211,212,213,215,216,311,312],
}

export function normalizeRoom(value: string) {
  if (typeof value !== "string") return ""
  const parts = /^([A-D])[\s-]?(\d{3})$/.exec(value.trim().toUpperCase())
  if (!parts || !rooms[parts[1] as keyof typeof rooms].includes(Number(parts[2]))) return ""
  return parts[1] + parts[2]
}

// Location affects the walking directions only. Never use it to filter bookings or allow sales.
export function guideOrigins(scope: KioskScope | null | undefined, value: string): Origin[] {
  const wing = normalizeRoom(value)[0]
  if (!scope || !wing || (scope.building && scope.building !== wing)) return []
  if (scope.property === "property3" && scope.building === wing) {
    if (wing === "A") return ["A1"]
    if (wing === "B") return ["B1"]
  }
  if (scope.property !== "property1" || (wing !== "C" && wing !== "D")) return []
  if (scope.building === "D") return ["D1"]
  const options: Origin[] = scope.building === "C" ? ["C1","C2"] : ["C1","C2","D1"]
  return scope.guideOrigin && options.includes(scope.guideOrigin) ? [scope.guideOrigin] : options
}

const kiosk = "키오스크"
const stairs = "내부 계단"
const lift = "승강기"
const piloti = origins.C1
const lobby = "C동 1층 로비"
const yard = "C·D동 마당"
const dEntry = "D동 2층 입구"
// Paths use local plan coordinates in metres. Endpoints stand in front of doors.
const aStart: Point[] = [[4.76,15.32],[4.79,14.9]]
const bLift: Point[] = [[7.64,1.94],[8.45,1.94],[8.45,6.48],[7.9,7.13],[7.9,7.61]]
const cParking: Point[] = [[11.75,7.03],[11.75,6.18],[8.5,6.18]]
const cLobby: Point[] = [[10.85,7.46],[11,7.46],[11,6.16],[8.5,6.16]]
const cLift: Point = [8.5,6.44]
const cExit: Point = [8.5,.15]
const across: Point[] = [cExit,[8.5,-2.05],[2.075,-2.05],[2.075,-4.965]]
const dEntrance: Point[] = [[5.705,12.91],[5.705,9.14],[5.705,8.043],[5.705,7.348],[4.45,7.348]]
const dRise: Point = [4.45,7.58]
const dLanding: Point = [3.60,7.355]
const dFirst: Point[] = [[5.237,2.71],[4.56,2.71],[4.56,6.015]]
const dStairs: Point[] = [...dFirst,[4.45,7.355],dRise]
const dDoors: Record<number,Point> = {
  115:[4.223,6.17],113:[8.07,5.79],112:[11.77,5.79],111:[14.27,6.17],
  216:[4.22,6.17],215:[4.68,5.787],213:[7.94,5.794],212:[11.64,5.794],211:[14.34,6.17],
  312:[4.208,6.17],311:[6.64,5.798],
}
const cDoors: Record<number,Point> = {
  105:[3.68,6.17],103:[5.9,5.87],206:[3.68,6.17],205:[5.9,5.87],203:[9.25,5.87],
  202:[13.1,7.07],201:[15.33,7.33],305:[3.68,6.17],303:[5.9,5.87],302:[9.25,5.87],301:[12.03,7.33],
}

export function planGuide(origin: Origin, value: string): Leg[] {
  const code = normalizeRoom(value)
  const wing = code[0]
  if (!code || !Object.hasOwn(origins,origin) || (origin[0] !== wing && !("CD".includes(wing) && "CD".includes(origin[0])))) return []
  const room = Number(code.slice(1))
  const floor = Number(code[1])
  const target = code.slice(1) + "호"
  const level = floor + "층"
  const steps: Leg[] = []
  function add(scene: Scene, place: string, instruction: string, start: string, end: string, path: Point[]) {
    steps.push({ scene, place, instruction, start, end, path })
  }
  function arrive(scene: Scene, start: string, path: Point[]) {
    add(scene, wing + "동 " + level, "복도를 따라 " + target + " 앞까지 가세요", start, target, path)
  }
  const up = "내부 계단으로 " + level + "까지 올라가세요"
  const press = "승강기에서 " + level + " 버튼을 누르세요"
  if (wing === "A") {
    if (floor > 1) add("A1", origins.A1, up, kiosk, stairs, [...aStart,[4.615,14.36],[4.088,14.36]])
    const path: Point[] = floor === 1 ? [...aStart] : [[4.09,15.65],[4.79,15.65]]
    const x = ({ 32:floor === 3 ? 4.64 : 2.8, 33:floor === 3 ? 5.84 : 4.15, 35:7.85 } as Record<number,number>)[room % 100]
    if (room % 100 === 31) path.push([4.79,7.61],[4.43,7.61])
    else path.push([4.79,6.34],[x,6.34],[x,6.0])
    arrive(floor === 1 ? "A1" : floor === 2 ? "A2" : "A3", floor === 1 ? kiosk : stairs, path)
  } else if (wing === "B") {
    add("B1", origins.B1, press, kiosk, lift, bLift)
    const exit: Point = [7.9,7.61]
    const ends: Record<number,Point[]> = {
      21:[[7.9,7.32],[3.60,7.32],[3.60,7.4]], 22:[[7.9,7.32],[6.04,7.32],[6.04,6.97]],
      23:[[7.9,6.17],[9.74,6.17],[9.74,5.86]], 25:[[7.9,6.17],[12.95,6.17],[12.95,5.86]],
      26:[[7.9,6.17],[15.4,6.17],[15.4,6.14]],
    }
    arrive(floor === 5 ? "B4" : floor === 3 ? "B3" : "B2", lift, [exit,...ends[room%100]])
  } else if (wing === "C") {
    if (origin === "D1") {
      add("D1", origins.D1, "내부 계단으로 2층까지 올라가세요", kiosk, stairs, dStairs)
      add("D2", "D동 2층", "외부 출입문을 지나 마당으로 나가세요", stairs, yard, [dLanding,...dEntrance.slice().reverse()])
      add("CD", yard, "마당 건너 C동 필로티로 가세요", "D동", "C동", across.slice().reverse())
      add("C1", piloti, press, yard, lift, [cExit,cLift])
    } else if (origin === "C1") {
      add("C1", piloti, press, kiosk, lift, [...cParking,cLift])
    } else if (floor !== 1) {
      add("C2", lobby, press, kiosk, lift, [...cLobby,cLift])
    }
    const same = origin === "C2" && floor === 1
    const path: Point[] = same ? [...cLobby] : [cLift,[8.5,6.16]]
    const end = cDoors[room]
    if (end[0] > 11) path.push([11.56,6.16],[11.56,7.33])
    if (end[1] < 7.33) path.push([end[0],end[0] > 11 ? 7.33 : 6.16])
    arrive(floor === 1 ? "C2" : floor === 2 ? "C3" : "C4", same ? kiosk : lift, [...path,end])
  } else {
    const local = origin === "D1"
    const path: Point[] = []
    let start = stairs
    if (local) {
      if (floor === 1) { start = kiosk; path.push(...dFirst) }
      else add("D1", origins.D1, up, kiosk, stairs, dStairs)
    } else {
      if (origin === "C2") add("C2", lobby, "승강기를 타고 필로티로 내려가세요", kiosk, lift, [...cLobby,cLift])
      const exit: Point[] = origin === "C1" ? cParking : [cLift]
      add("C1", piloti, "필로티를 지나 마당으로 나가세요", origin === "C1" ? kiosk : lift, yard, [...exit,cExit])
      add("CD", yard, "마당을 건너 D동 2층 입구로 가세요", "C동", "D동", across)
      if (floor === 2) { start = dEntry; path.push(...dEntrance) }
      else add("D2", "D동 2층", floor === 1 ? "내부 계단으로 1층까지 내려가세요" : up,
        dEntry, stairs, [...dEntrance, floor === 1 ? dLanding : dRise])
    }
    if (!path.length) path.push(floor === 1 ? dRise : dLanding,[4.45,7.355])
    if (floor !== 1 || !local) path.push([4.45,6.06])
    const end = dDoors[room]
    path.push([end[0],path[path.length-1][1]],end)
    arrive(floor === 1 ? "D1" : floor === 2 ? "D2" : "D3", start, path)
  }
  return steps
}
