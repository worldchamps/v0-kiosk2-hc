import type { PropertyId } from "./property-utils"

export type KioskBuilding = "A" | "B" | "C" | "D"
export interface KioskScope {
  guideOrigin?: "C1" | "C2" | "D1"
  property: PropertyId
  building: KioskBuilding | null
}

// Read at request time: one installer is shared by both PCs. Never trust a
// URL, localStorage, or a request body's property/building as device identity.
export function getKioskScope(env: NodeJS.ProcessEnv = process.env): KioskScope {
  const property = env.KIOSK_PROPERTY_ID || env.NEXT_PUBLIC_KIOSK_PROPERTY_ID || "property3"
  if (!/^property[1-4]$/.test(property)) throw new Error("키오스크 숙소 설정을 확인해 주세요.")
  const building = env.KIOSK_BUILDING
  if (property === "property1") {
    const origin = env.KIOSK_GUIDE_ORIGIN
    const guide: Pick<KioskScope, "guideOrigin"> =
      (origin === "C1" || origin === "C2" || origin === "D1") && (!building || origin[0] === building)
        ? { guideOrigin: origin } : {}
    if (!building) return { property, building: null, ...guide }
    if (building !== "C" && building !== "D") throw new Error("property1 키오스크 PC 설정에 KIOSK_BUILDING은 비어 있거나 C 또는 D여야 합니다.")
    return { property, building, ...guide }
  }
  if (property !== "property3") return { property: property as PropertyId, building: null }
  if (building !== "A" && building !== "B") {
    throw new Error("property3 키오스크 PC 설정에 KIOSK_BUILDING=A 또는 B가 필요합니다. 관리자에게 문의해 주세요.")
  }
  return { property, building }
}

function roomBuilding(roomNumber: unknown): KioskBuilding | null {
  if (typeof roomNumber !== "string") return null
  return (roomNumber.trim().toUpperCase().match(/^([A-D])[\s-]?\d{3}$/)?.[1] as KioskBuilding | undefined) ?? null
}

export function isRoomInBuilding(roomNumber: unknown, building: KioskBuilding | null): boolean {
  return !building || roomBuilding(roomNumber) === building
}

// The kiosk that will find this reservation. Beach kiosks are split by
// building, so an unassigned beach booking has no answer yet.
export function kioskForReservation(property: PropertyId | null, roomNumber: unknown): KioskScope | null {
  if (property === "property2" || property === "property4") return { property, building: null }
  const building = roomBuilding(roomNumber)
  return property && building ? { property, building } : null
}

export function buildingRestrictionMessage(building: KioskBuilding): string {
  return `이 키오스크는 ${building}동 전용입니다. 다른 동 예약은 해당 동 키오스크를 이용해 주세요. 객실이 미배정된 예약은 관리자에게 문의해 주세요.`
}
