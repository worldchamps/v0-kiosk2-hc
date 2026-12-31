import assert from "node:assert/strict"
import test from "node:test"
import { roomUsesPassword } from "../lib/property-utils.ts"

test("only Kariv rooms replace the door password with the dispensed key", () => {
  for (const room of ["Kariv 207", "kariv601", "KARIV-302"]) assert.equal(roomUsesPassword(room), false, room)
  for (const room of ["C101", "D 201", "A101", "B-521", "Camp 101", "CAMP205", "", "207"]) assert.equal(roomUsesPassword(room), true, room)
  assert.equal(roomUsesPassword("207", "카리브 호텔"), false, "place identifies an unprefixed room")
  assert.equal(roomUsesPassword("A101", "카리브 호텔"), true, "the room number wins over the place")
})
