import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import ts from "typescript"
import * as scope from "../lib/kiosk-scope.ts"
import * as properties from "../lib/property-utils.ts"
import * as dates from "../lib/date-utils.ts"
import * as sales from "../lib/kiosk-sales-config.ts"
import * as firebaseTransaction from "../lib/firebase-transaction.ts"
import cardProof from "../electron/card-issue-proof.js"

// Real handlers with in-memory dependencies. No customer data, payment,
// Firebase writes, PC commands, or printers are contacted by these tests.
function load(path: string, dependencies: Record<string, any>, env: NodeJS.ProcessEnv = {}, globals = {}) {
  const exports: Record<string, any> = {}
  const compiled = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  })
  vm.runInNewContext(compiled.outputText, {
    exports, require(name: string) {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`)
      return dependencies[name]
    },
    process: { env }, console: { log() {}, warn() {}, error() {} }, Date, URL, ...globals,
  })
  return exports
}

const columns = load("../lib/google-sheets.ts", { googleapis: { google: {} } }).SHEET_COLUMNS
const room = (code: string) => ({
  matchingRoomNumber: code, roomNumber: code.slice(1), category: `Beach ${code[0]}`,
  roomType: "Test", password: "test-password", status: "공실", floor: "1F",
})
const reservation = (code: string) => ["비치 A,B동", "Test Guest", `id-${code}`, "test", "Test", "100", "000",
  "26.09.06/15:00", "26.09.07/11:00", code, "test-password", "", "", "1F"]
class ScopeTestDate extends Date {
  constructor(value?: string | number) { super(value ?? "2026-09-06T06:00:00Z") }
  static now() { return new ScopeTestDate().getTime() }
}

function harness(building: string | undefined = "A", property = "property3") {
  const env = { KIOSK_PROPERTY_ID: property, ...(building === undefined ? {} : { KIOSK_BUILDING: building }),
    GOOGLE_SHEETS_SPREADSHEET_ID: "test-sheet" }
  const effects: string[] = []
  const bookingRecords = new Map<string, any>()
  const rows = [reservation("A131"), reservation("B121"), reservation("D211"), reservation("")]
  const rooms = [room("A131"), room("B121"), room("D211")]
  const values = {
    get: async (request: { range: string }) => {
      const singleRow = /^Reservations!A(\d+):N\1$/.exec(request.range)
      return { data: { values: structuredClone(singleRow ? rows.slice(Number(singleRow[1]) - 2, Number(singleRow[1]) - 1) : rows) } }
    },
    batchUpdate: async () => { effects.push("check-in") },
    append: async () => { effects.push("booking") },
  }
  const dependencies: Record<string, any> = {
    "@/electron/card-issue-proof": { issueTicket: (data: any) => cardProof.issueTicket(data, env) },
    "@/lib/firebase-transaction": firebaseTransaction,
    "next/server": { NextResponse: Response },
    "next/headers": { headers: async () => new Headers() },
    "@/lib/kiosk-scope": { ...scope, getKioskScope: () => scope.getKioskScope(env) },
    "@/lib/property-utils": properties,
    "@/lib/google-sheets": { SHEET_COLUMNS: columns, createSheetsClient: () => ({ spreadsheets: { values } }) },
    "@/lib/date-utils": { ...dates,
      getReservationCheckInEligibility: (value: string) => dates.getReservationCheckInEligibility(value, new Date("2026-09-06T06:00:00Z")),
      getReservationStayEligibility: (start: string, end: string) => dates.getReservationStayEligibility(start, end, new Date("2026-09-06T06:00:00Z")) },
    "@/lib/firebase-admin": {
      getPaymentClaim: async () => null,
      addToPMSQueue: async () => { effects.push("queue") },
      claimPayment: async () => { effects.push("claim"); return true },
      releasePaymentClaim: async () => { effects.push("release") },
    },
    "@/lib/check-in-operation": { completeReservationCheckIn: async (input: any) => {
      await input.writeCheckIn("2026-09-06T06:00:00Z")
      effects.push("queue")
      return { success: true, data: { roomNumber: input.roomNumber } }
    } },
    // Scope tests stop at the workflow boundary; real-store concurrency/fault
    // contracts are exercised separately in on-site-booking.test.cjs.
    "@/lib/on-site-bookings": {
      bookingRoomKey: (value: string) => value.replace(/[\s-]+/g, "").toUpperCase(),
      bookingHash: (value: string) => value,
      readOnSiteBooking: async () => null, beginOnSiteBooking: async () => true,
      claimOnSiteRoom: async () => true, rejectOnSiteBooking: async () => {},
      bookingRecordRef: (key: string) => ({
        on: () => {}, off: () => {},
        once: async () => ({ val: () => bookingRecords.get(key) }),
        set: async (value: any) => { bookingRecords.set(key, structuredClone(value)) },
        transaction: async (callback: (current: any) => any) => {
          const next = callback(bookingRecords.get(key))
          if (next !== undefined) bookingRecords.set(key, next)
          return { committed: next !== undefined, snapshot: { val: () => bookingRecords.get(key) } }
        },
      }),
      reservationTimestamp: () => Date.now() + 86400000,
      roomScheduleConflicts: () => false,
      resumeOnSiteBooking: async (record: any) => {
        effects.push("room-status", "queue")
        return { ...record, state: "complete" }
      },
    },
    "@/lib/firebase-beach-rooms": {
      // Deliberately return mixed buildings: the endpoint must still filter.
      getAvailableRooms: async () => rooms,
      getRoomInfoByMatchingNumber: async (code: string) => rooms.find((item) => item.matchingRoomNumber === code),
      updateRoomStatusInFirebase: async () => { effects.push("room-status"); return true },
    },
    "@/lib/kiosk-sales-config": { ...sales, getKioskSalesConfig: async () => null },
    "@/lib/pms-rates": {
      getPmsRateProperties: async () => [], getPmsRateAmount: async () => 100,
      findPmsRateRoom: () => ({ rates: { overnight: { card: 100, cash: 100 }, shortStay: { card: 100, cash: 100 } } }),
    },
    "@/lib/short-stay-policy": { isShortStayRestrictedProperty: () => false },
    "@/lib/aligo-sms": {},
    "@/lib/toss-pay": { verifyCompletedCardPayment: async () => { effects.push("verify-payment") },
      createTossPayment: async () => { effects.push("create-payment"); return {} } },
    "@/lib/toss-front": { verifyTossFrontPaymentProof: () => { effects.push("verify-front") } },
    "@/lib/on-site-pricing": { getOnSiteRate: () => 100 },
    crypto: { randomUUID: () => "test-order" },
  }
  return {
    env, effects, rows, rooms, dependencies,
    get: (name: string, query = "") => load(`../app/api/${name}/route.ts`, dependencies, env).GET(new Request(`http://test.local/api/${name}?${query}`)),
    post: (name: string, body: unknown) => load(`../app/api/${name}/route.ts`, dependencies, env, { Date: ScopeTestDate }).POST(new Request(`http://test.local/api/${name}`, {
      method: "POST", body: JSON.stringify(body),
    })),
  }
}

test("device scope is runtime-only, mandatory for property3, and optional C/D for property1", () => {
  for (const building of ["A", "B"]) {
    assert.equal(scope.getKioskScope({ KIOSK_PROPERTY_ID: "property3", KIOSK_BUILDING: building }).building, building)
    assert.equal(scope.getKioskScope({ NEXT_PUBLIC_KIOSK_PROPERTY_ID: "property3", KIOSK_BUILDING: building }).building, building)
  }
  for (const building of [undefined, "", "C", "AB", "ALL", "a", " A "]) {
    assert.throws(() => scope.getKioskScope({ KIOSK_PROPERTY_ID: "property3", KIOSK_BUILDING: building }), /KIOSK_BUILDING/)
  }
  assert.throws(() => scope.getKioskScope({ KIOSK_PROPERTY_ID: "bad", KIOSK_BUILDING: "A" }))
  for (const property of ["property1", "property2", "property4"]) {
    assert.equal(scope.getKioskScope({ KIOSK_PROPERTY_ID: property }).building, null)
  }
  assert.equal(scope.getKioskScope({ KIOSK_PROPERTY_ID: "property3", NEXT_PUBLIC_KIOSK_PROPERTY_ID: "property1", KIOSK_BUILDING: "B" }).building, "B")
  for (const value of ["A131", " a131 ", "A 131", "A-131"]) assert.equal(scope.isRoomInBuilding(value, "A"), true)
  for (const value of ["B131", "131", "A동", "A131,B131", "A131-extra", "", null, 131]) assert.equal(scope.isRoomInBuilding(value, "A"), false)
})

test("property1 defaults to both C/D and validates a single building using room codes", () => {
  for (const building of [undefined, '']) assert.equal(scope.getKioskScope({ KIOSK_PROPERTY_ID: 'property1', KIOSK_BUILDING: building }).building, null)
  for (const building of ['C', 'D'] as const) {
    assert.equal(scope.getKioskScope({ KIOSK_PROPERTY_ID: 'property1', KIOSK_BUILDING: building }).building, building)
    for (const code of [`${building}213`, ` ${building.toLowerCase()}213 `, `${building} 213`, `${building}-213`]) {
      assert.equal(scope.isRoomInBuilding(code, building), true)
    }
    assert.equal(scope.isRoomInBuilding(building === 'C' ? 'D213' : 'C105', building), false)
  }
  for (const building of ['A', 'B', 'c', 'CD', ' ']) assert.throws(() => scope.getKioskScope({ KIOSK_PROPERTY_ID: 'property1', KIOSK_BUILDING: building }), /KIOSK_BUILDING/)
})

test("C/D single-building sale, lookup, check-in and payment cannot be widened by URLs or request bodies", async () => {
  for (const building of ['C', 'D']) {
    const api = harness(building, 'property1')
    api.rooms.splice(0, api.rooms.length, room('C105'), room('D213'))
    api.rows.splice(0, api.rows.length, reservation('C105'), reservation('D213'), reservation(''))
    const code = building === 'C' ? 'C105' : 'D213', other = building === 'C' ? 'D213' : 'C105'
    assert.deepEqual(await (await api.get('kiosk-config')).json(), { property: 'property1', building })
    for (const query of ['', 'location=ALL', 'location=A', `location=${other[0]}`]) {
      const data = await (await api.get('available-rooms', query)).json()
      assert.deepEqual(data.availableRooms.map((item: any) => item.roomCode), [code])
      assert.equal(data.location, building)
    }
    for (const query of ['name=Test%20Guest', 'searchAll=true', 'kioskProperty=property3&searchAll=true']) {
      assert.deepEqual((await (await api.get('reservations', query)).json()).reservations.map((item: any) => item.roomNumber), [code])
    }
    assert.deepEqual((await (await api.get('reservations', `reservationId=id-${other}&searchAll=true`)).json()).reservations, [])
    for (const foreign of [other, '']) {
      const response = await api.post('check-in', { reservationId: `id-${foreign}`, roomNumber: code, kioskProperty: 'property1', adminOverride: true })
      assert.equal(response.status, 403)
      assert.equal((await response.json()).message, scope.buildingRestrictionMessage(building as scope.KioskBuilding))
      assert.equal((await api.post('on-site-booking', { roomCode: foreign, payment: { method: 'CASH' } })).status, 403)
    }
    assert.equal((await api.post('toss-payments/create', { building: `Beach ${other[0]}`, roomType: 'Test', stayType: 'overnight' })).status, 403)
    assert.deepEqual(api.effects, [])
    assert.equal((await api.post('check-in', { reservationId: `id-${code}`, kioskProperty: 'property1' })).status, 200)
    assert.deepEqual(api.effects, ['check-in', 'queue'])
    api.effects.splice(0)
    assert.equal((await api.post('on-site-booking', { requestId: 'qa-cd-building-sale', roomNumber: code, roomCode: code,
      guestName: 'Test Guest', phoneNumber: '000', roomType: 'Test', building: `Beach ${building}`, price: 100,
      checkInDate: '2026-09-06', checkOutDate: '2026-09-07', stayType: 'overnight', payment: { method: 'CASH' } })).status, 200)
    assert.deepEqual(api.effects, ['booking', 'room-status', 'queue'])
  }
})

test("unpartitioned C/D keeps selling both buildings despite a saved map location", async () => {
  const api = harness('', 'property1')
  api.rooms.splice(0, api.rooms.length, room('C105'), room('D213'))
  for (const query of ['', 'location=C', 'location=D']) {
    const data = await (await api.get('available-rooms', query)).json()
    assert.deepEqual(data.availableRooms.map((item: any) => item.roomCode), ['C105', 'D213'])
    assert.equal(data.location, 'ALL')
  }
})

test("Kariv name lookup tolerates spacing and Unicode composition but not partial or already checked-in names", async () => {
  const api = harness(undefined, "property2")
  api.rows.splice(0, api.rows.length, ["경주 카리브", "권다은", "synthetic-607", "test", "Standard", "50000", "",
    "26.10.09/15:00", "26.10.10/11:00", "Kariv 607", "", "", "", "6"])
  for (const name of ["권다은", " 권다은 ", "권 다은", "권다은".normalize("NFD"), "권다은\u200B"]) {
    const data = await (await api.get("reservations", `kioskProperty=property2&name=${encodeURIComponent(name)}`)).json()
    assert.equal(data.reservations.length, 1, name)
    assert.equal(data.reservations[0].password, "")
  }
  for (const name of ["권다", "권다인", " ", "\u200B"]) {
    assert.equal((await (await api.get("reservations", `name=${encodeURIComponent(name)}`)).json()).reservations.length, 0)
  }
  api.rows[0][11] = "Checked In"
  assert.equal((await (await api.get("reservations", "name=" + encodeURIComponent("권다은"))).json()).reservations.length, 0)
})

test("public config contains only property/building; missing scope fails closed before any effects", async () => {
  assert.deepEqual(await (await harness("B").get("kiosk-config")).json(), { property: "property3", building: "B" })
  const api = harness("")
  assert.equal((await api.get("kiosk-config")).status, 503)
  for (const name of ["available-rooms", "reservations"]) assert.equal((await api.get(name)).status, 500)
  for (const name of ["check-in", "on-site-booking", "toss-payments/create"]) {
    assert.ok((await api.post(name, { reservationId: "id-A131" })).status >= 500)
  }
  assert.deepEqual(api.effects, [])
})

test("A/B room listing ignores conflicting URLs and category labels; vacant/sale exclusions survive", async () => {
  for (const building of ["A", "B"]) {
    const api = harness(building)
    for (const query of ["", "location=ALL", "location=D", "location=A", "location=B"]) {
      const response = await api.get("available-rooms", query)
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.total, 1)
      assert.equal(body.availableRooms[0].roomCode[0], building)
      assert.equal(body.location, building)
    }
  }
  const api = harness()
  const blocked = ["A132", "A133", "A135"].map(room)
  const mixed = [...api.rooms, { ...room("B122"), category: "Beach A" },
    { ...blocked[0], status: "사용 중" }, { ...blocked[1], unavailable: "X" }, { ...blocked[2], vendingAvailable: false }]
  const firebase = load("../lib/firebase-beach-rooms.ts", {
    "@/lib/kiosk-scope": scope,
    "@/lib/property-utils": properties,
    "@/lib/on-site-bookings": {
      bookingRoomKey: (value: string) => value.replace(/[\s-]+/g, "").toUpperCase(),
      getBlockedOnSiteRooms: async () => new Set(),
    },
    "@/lib/firebase-admin": { getDB: () => ({ ref: () => ({ once: async () => ({ val: () => mixed }) }) }) },
  })
  assert.deepEqual(Array.from(await firebase.getAvailableRooms("A"), (item: any) => item.matchingRoomNumber), ["A131"])
  assert.deepEqual(Array.from(await firebase.getAvailableRooms("B"), (item: any) => item.matchingRoomNumber), ["B121", "B122"])
  assert.deepEqual(Array.from(await firebase.getAvailableRooms("D"), (item: any) => item.matchingRoomNumber), ["D211"])
})

test("name and QR lookups cannot bypass A/B scope with searchAll or a forged property", async () => {
  for (const building of ["A", "B"]) {
    const api = harness(building)
    for (const query of ["name=Test%20Guest", "searchAll=true", "kioskProperty=property1&searchAll=true"]) {
      const body = await (await api.get("reservations", query)).json()
      assert.equal(body.reservations.length, 1)
      assert.equal(body.reservations[0].roomNumber[0], building)
      assert.equal(body.reservations[0].password, "")
    }
    const otherId = building === "A" ? "id-B121" : "id-A131"
    assert.deepEqual((await (await api.get("reservations", `reservationId=${otherId}&searchAll=true`)).json()).reservations, [])
  }
})

test("a wrong-kiosk lookup names only the one kiosk holding the guest's stay, without its details", async () => {
  const guest = (code: string, name: string, { place = "비치", from = "26.09.06", to = "26.09.07", status = "" } = {}) => {
    const row = reservation(code); row[0] = place; row[1] = name
    row[columns.CHECK_IN_DATE] = `${from}/15:00`; row[columns.CHECK_OUT_DATE] = `${to}/11:00`; row[columns.CHECK_IN_STATUS] = status
    return row
  }
  const lookup = async (api: ReturnType<typeof harness>, query: string, today = "2026-09-06") => {
    api.dependencies["@/lib/date-utils"] = { ...api.dependencies["@/lib/date-utils"], getCurrentDateKST: () => today }
    return (await api.get("reservations", query)).json()
  }
  const rows = [guest("A131", "A Guest"), guest("D211", "D Guest"), guest("B121", "Twin"), guest("C105", "Twin"),
    guest("", "Unassigned", { place: "비치 A,B동" }), guest("Camp101", "Camp Guest", { place: "더 캠프스테이" }),
    guest("Kariv301", "Kariv Guest", { place: "Kariv" }), guest("C105", "Done", { status: "Checked In" }),
    guest("D211", "Kim"), guest("B121", "Kim", { from: "26.09.20", to: "26.09.21" }), guest("C105", "Old", { from: "26.08.01", to: "26.08.02" }),
    guest("C105", "Later", { from: "26.09.20", to: "26.09.21" }), guest("D211", "Repeat"), guest("D211", "Repeat", { from: "26.09.20", to: "26.09.21" }),
    guest("C105", "Broken", { to: "bad" }), guest("D211", "Broken"), guest("C105", "Unreadable", { from: "bad" }),
    guest("A131", "Staying", { from: "26.09.05", status: " checked-in " }), guest("D211", "Staying"),
    guest("A131", "Left", { from: "26.09.01", to: "26.09.02", status: "Checked In" }), guest("D211", "Left"),
    guest("B121", "Rebooked", { status: "Cancelled" }), guest("D211", "Rebooked"),
    guest("", "Pending CD", { place: "비치 C,D동" }), guest("미정", "Pending Beach", { place: "더비치스테이" }),
    guest("", "Pending Twin", { place: "비치 A,B동" }), guest("D211", "Pending Twin"),
    guest("", "Pending Broken", { place: "비치 A,B동", from: "bad" }), guest("", "Mystery", { place: "기타" }),
    guest("", "Pending Done", { place: "비치 A,B동", status: "Checked In" }),
    guest("A101호", "Odd Room", { place: "비치 A,B동" }), guest("101", "Digits Only", { place: "비치 A,B동" }),
    guest("", "Pending Pair", { place: "비치 A,B동" }), guest("", "Pending Pair", { place: "비치 C,D동", from: "26.09.20", to: "26.09.21" })]

  const beachA = harness("A")
  beachA.rows.splice(0, beachA.rows.length, ...rows)
  assert.deepEqual(await lookup(beachA, "name=D%20Guest"), { reservations: [], redirect: { property: "property1", building: "D" }, roomPending: false })
  assert.deepEqual((await lookup(beachA, "reservationId=id-B121")).redirect, { property: "property3", building: "B" })
  assert.deepEqual((await lookup(beachA, "name=Camp%20Guest")).redirect, { property: "property4", building: null })
  assert.deepEqual((await lookup(beachA, "name=Kariv%20Guest")).redirect, { property: "property2", building: null })
  // Arriving a day early or on checkout day still finds the right building.
  for (const today of ["2026-09-05", "2026-09-07"]) assert.deepEqual((await lookup(beachA, "name=D%20Guest", today)).redirect, { property: "property1", building: "D" }, today)
  assert.deepEqual((await lookup(beachA, "name=Repeat")).redirect, { property: "property1", building: "D" })
  // Only a checked-in stay that has not ended blocks guidance; past stays and other statuses do not.
  for (const name of ["Left", "Rebooked"]) assert.deepEqual((await lookup(beachA, `name=${name}`)).redirect, { property: "property1", building: "D" }, name)
  // Same name at two kiosks (even on another day), only a later stay, unreadable dates, unassigned,
  // checked in, ended, or no query: no guess.
  for (const query of ["name=Twin", "name=Kim", "name=Later", "name=Broken", "name=Unreadable", "name=Staying", "name=Unassigned", "name=Done",
    "name=Old", "name=Nobody", ""]) {
    assert.equal((await lookup(beachA, query)).redirect, null, query)
  }
  assert.equal((await lookup(beachA, "name=D%20Guest", "2026-09-08")).redirect, null)
  // A beach booking with no room yet that starts today (or already started): "room pending", no details.
  for (const name of ["Unassigned", "Pending%20CD", "Pending%20Beach"]) {
    assert.deepEqual(await lookup(beachA, `name=${name}`), { reservations: [], redirect: null, roomPending: true }, name)
  }
  // Arriving a day early, checkout day (a no-show row), gone, ambiguous (incl. two unassigned stays), unreadable,
  // checked in, a room entered in another format, not a beach stay, assigned, or no query: no claim.
  for (const today of ["2026-09-05", "2026-09-07", "2026-09-08"]) assert.equal((await lookup(beachA, "name=Unassigned", today)).roomPending, false, today)
  for (const query of ["name=Pending%20Twin", "name=Pending%20Pair", "name=Pending%20Broken", "name=Mystery", "name=Pending%20Done",
    "name=Odd%20Room", "name=Digits%20Only", "name=D%20Guest", "name=A%20Guest", "name=Nobody", "", "name=Camp%20Guest"]) {
    assert.equal((await lookup(beachA, query)).roomPending, false, query)
  }
  const here = await lookup(beachA, "name=A%20Guest")
  assert.equal(here.reservations[0].roomNumber, "A131"); assert.equal(here.redirect, null)

  const camp = harness("", "property4")
  camp.rows.splice(0, camp.rows.length, ...rows)
  assert.deepEqual((await lookup(camp, "name=D%20Guest")).redirect, { property: "property1", building: "D" })
  assert.equal((await lookup(camp, "name=Camp%20Guest")).reservations.length, 1)
  // The PC's own property decides; a forged kioskProperty or searchAll widens nothing.
  for (const query of ["name=D%20Guest&kioskProperty=property1", "name=D%20Guest&searchAll=true", "name=D%20Guest&kioskProperty="]) {
    assert.deepEqual((await lookup(camp, query)).reservations, [], query)
  }

  const beachCD = harness("", "property1")
  beachCD.rows.splice(0, beachCD.rows.length, ...rows)
  assert.deepEqual((await lookup(beachCD, "name=A%20Guest")).redirect, { property: "property3", building: "A" })
  assert.equal((await lookup(beachCD, "name=D%20Guest")).reservations[0].roomNumber, "D211")
  const both = await lookup(beachCD, "name=Twin") // C105 here, B121 elsewhere
  assert.equal(both.reservations[0].roomNumber, "C105"); assert.equal(both.redirect, null)

  const beachC = harness("C", "property1")
  beachC.rows.splice(0, beachC.rows.length, ...rows)
  assert.deepEqual((await lookup(beachC, "name=D%20Guest")).redirect, { property: "property1", building: "D" })
  assert.equal((await lookup(beachC, "name=Unassigned")).roomPending, true) // A/B booking, unassigned: same answer at a C/D kiosk
  // Camp/Kariv kiosks never say "room pending": the guest would wait at the wrong property.
  assert.equal((await lookup(camp, "name=Unassigned")).roomPending, false)

  const kariv = harness("", "property2")
  kariv.rows.splice(0, kariv.rows.length, ...rows)
  assert.deepEqual((await lookup(kariv, "name=A%20Guest")).redirect, { property: "property3", building: "A" })
  assert.equal((await lookup(kariv, "name=Unassigned")).roomPending, false)
  assert.equal((await lookup(beachCD, "name=Unassigned")).roomPending, true) // A/B booking at the C/D kiosk with no building set
  const karivHere = await lookup(kariv, "name=Kariv%20Guest")
  assert.equal(karivHere.reservations.length, 1); assert.equal(karivHere.redirect, null)
})

test("check-in rechecks assigned room; missing/forged property and adminOverride cannot cross buildings", async () => {
  for (const building of ["A", "B"]) {
    const api = harness(building)
    for (const code of building === "A" ? ["B121", "D211", ""] : ["A131", "D211", ""]) {
      for (const extra of [{}, { kioskProperty: "property3", adminOverride: true }, { kioskProperty: "property1", kioskBuilding: building }]) {
        const response = await api.post("check-in", { reservationId: `id-${code}`, ...extra })
        assert.equal(response.status, 403)
        assert.equal((await response.json()).error, "KIOSK_BUILDING_MISMATCH")
      }
    }
    assert.deepEqual(api.effects, [])
    const code = building === "A" ? "A131" : "B121"
    assert.equal((await api.post("check-in", { reservationId: `id-${code}`, kioskProperty: "property3" })).status, 200)
    assert.deepEqual(api.effects, ["check-in", "queue"])
  }
  const api = harness("A")
  await api.get("reservations", "reservationId=id-A131")
  api.rows[0][columns.ROOM_NUMBER] = "B121"
  assert.equal((await api.post("check-in", { reservationId: "id-A131", roomNumber: "A131" })).status, 403)
  assert.deepEqual(api.effects, [])
})

test("on-site sale rejects foreign/unassigned rooms before payment checks or writes; own-room cash works", async () => {
  for (const building of ["A", "B"]) {
    const api = harness(building)
    const code = building === "A" ? "A131" : "B121"
    const body = { requestId: "qa-building-scope-request", roomNumber: code, roomCode: code, guestName: "Test Guest", phoneNumber: "000",
      roomType: "Test", building: `Beach ${building}`, price: 100,
      checkInDate: "2026-09-06", checkOutDate: "2026-09-07", stayType: "overnight", payment: { method: "CASH" } }
    for (const roomCode of [building === "A" ? "B121" : "A131", "D211", "", null]) {
      for (const method of ["CASH", "CARD"]) {
        assert.equal((await api.post("on-site-booking", { ...body, roomCode, payment: { method }, adminOverride: true })).status, 403)
      }
    }
    assert.deepEqual(api.effects, [])
    assert.equal((await api.post("on-site-booking", body)).status, 200)
    assert.deepEqual(api.effects, ["booking", "room-status", "queue"])
  }
})

test("foreign-building online payment is rejected before contacting the provider", async () => {
  const api = harness("A")
  for (const building of ["Beach B", "B동", "B", "Camp", "", null]) {
    assert.equal((await api.post("toss-payments/create", { building, roomType: "Test", stayType: "overnight" })).status, 403)
  }
  assert.deepEqual(api.effects, [])
})

test("print listeners use only their property and building and do not duplicate in-flight jobs", async () => {
  for (const building of ["A", "B"]) {
    let callback: any, cleanup: any, finishPrint: any
    const paths: string[] = [], printed: string[] = [], updated: string[] = []
    const { PrintQueueListener } = load("../components/print-queue-listener.tsx", {
      react: { useState: (value: any) => [value, () => {}], useEffect: (effect: any) => { cleanup = effect() } },
      "react/jsx-runtime": {}, "@/lib/kiosk-scope": scope,
      "@/lib/firebase-client": { getFirebaseDatabase: () => ({}) },
      "@/lib/printer-utils": { isPrinterConnected: () => true, autoConnectPrinter: async () => true,
        printRoomInfoReceipt: (data: any) => { printed.push(data.roomNumber); return new Promise((resolve) => { finishPrint = resolve }) } },
      "firebase/database": {
        ref: (_db: any, path: string) => path,
        onValue: (path: string, cb: any) => { paths.push(path); callback = cb; return () => { paths.push("unsubscribed") } },
        update: async (path: string) => { updated.push(path) },
      },
    })
    PrintQueueListener({ scope: { property: 'property3', building } })
    const snapshot = { val: () => Object.fromEntries(["A131", "B121", "Camp211"].map((code) => [code,
      { status: "pending", action: "remote-print", roomNumber: code, password: "test" }])) }
    callback(snapshot)
    callback(snapshot)
    assert.deepEqual(paths, ['print_queue/property3'])
    assert.deepEqual(printed, [building === 'A' ? 'A131' : 'B121'])
    finishPrint(true)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(updated, [`print_queue/property3/${printed[0]}`])
    cleanup()
    assert.equal(paths.at(-1), "unsubscribed")
  }
})

test("kiosk UI waits for PC config, overrides a conflicting URL/location, and blocks on config failure", async () => {
  for (const configuredBuilding of ["A", "B", "C", "D", null]) {
    const state: any[] = [], effects: any[] = []
    let cursor = 0
    const element = (type: any, props: any) => ({ type, props })
    const dependencies: Record<string, any> = {
      "@/components/check-in-card-progress": { default: "CardProgress" },
      "@/lib/check-in-card": { checkCardBeforePayment: async () => {}, issueCheckInCard: async () => undefined },
      "@/components/payment-screen": { default: "PaymentScreen" },
      "@/lib/reservation-collection": {},
      "@/lib/hardware-timeout": {},
      "@/hooks/use-idle-timer": { useIdleTimer() {} },
      react: {
        useState: (initial: any) => {
          const index = cursor++
          if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial
          return [state[index], (value: any) => { state[index] = typeof value === "function" ? value(state[index]) : value }]
        },
        useEffect: (effect: any) => { effects.push(effect) }, useRef: (value: any) => ({ current: value }),
      },
      "react/jsx-runtime": { jsx: element, jsxs: element },
      "lucide-react": { Loader2: "Spinner" },
      "next/navigation": { useRouter: () => ({}) },
      "@/lib/kiosk-scope": scope,
      "@/lib/kiosk-operator-shortcuts": { kioskOperatorShortcut: () => null },
      "@/lib/property-utils": { ...properties, getKioskPropertyId: () => "property3" },
      "@/lib/location-utils": { getKioskLocation: () => "A" },
      "@/lib/audio-utils": { stopAllAudio() {}, pauseBGM() {}, resumeBGM() {} },
      "@/lib/reservation-qr": {},
      "@/contexts/payment-context": { usePayment: () => ({ paymentSession: { isActive: false } }) },
      "@/contexts/admin-context": { useAdmin: () => ({ authenticating: false, authenticate: async () => false, lock() {} }) },
      "@/components/print-queue-listener": { PrintQueueListener: "PrintQueueListener" },
      "@/components/remote-key-listener": { RemoteKeyListener: "RemoteKeyListener" },
      "@/components/kiosk-progress": {},
    }
    for (const name of ["standby-screen", "idle-screen", "reservation-confirm", "current-location", "on-site-reservation",
      "reservation-details", "check-in-complete", "reservation-not-found", "reservation-list", "admin-keypad",
      "property-mismatch-dialog", "property-redirect-dialog", "kiosk-ai-assistant"]) dependencies[`@/components/${name}`] = { default: name }
    const { default: Layout } = load("../components/kiosk-layout.tsx", dependencies, {}, {
      window: { location: { search: "?location=B", reload() {} }, electronAPI: {}, addEventListener() {}, removeEventListener() {} },
      document: { body: { classList: { add() {}, remove() {} } } },
      URLSearchParams,
      fetch: async () => Response.json(configuredBuilding ? { property: ['C', 'D'].includes(configuredBuilding) ? 'property1' : "property3", building: configuredBuilding } : { error: "Missing building" },
        { status: configuredBuilding ? 200 : 503 }),
    })
    const props = { initialLocation: configuredBuilding === "A" ? "B" : "A", onChangeMode() {} }
    const find = (node: any, type: string): any => {
      if (!node || typeof node !== "object") return null
      if (node.type === type) return node
      const children = node.props?.children
      for (const child of Array.isArray(children) ? children : [children]) {
        const match = find(child, type)
        if (match) return match
      }
      return null
    }
    assert.equal(find(Layout(props), "on-site-reservation"), null)
    for (const effect of effects.splice(0)) effect()
    await new Promise((resolve) => setImmediate(resolve))
    cursor = 0
    const rendered = Layout(props)
    if (configuredBuilding) {
      assert.equal(find(rendered, "on-site-reservation").props.location, configuredBuilding)
      assert.equal(find(rendered, "on-site-reservation").props.building, configuredBuilding)
      assert.equal(find(rendered, "PrintQueueListener").props.scope.building, configuredBuilding)
    } else {
      assert.equal(find(rendered, "on-site-reservation"), null)
      assert.equal(find(rendered, "PrintQueueListener"), null)
      assert.match(JSON.stringify(rendered), /Missing building/)
    }
  }
})
