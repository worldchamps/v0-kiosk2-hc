import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { guideOrigins, normalizeRoom, origins, planGuide, rooms, type Origin } from "../lib/beach-guide.ts"
import { getKioskScope } from "../lib/kiosk-scope.ts"

test("five physical origins serve the 46 mapped doors on 90 paths", () => {
  const atlas = JSON.parse(readFileSync("lib/beach-guide-atlas.json","utf8"))
  assert.equal(Object.values(rooms).flat().length,46)
  const destinations = new Map()
  for (const origin of Object.keys(origins) as Origin[]) {
    const served = []
    for (const [wing,numbers] of Object.entries(rooms)) for (const n of numbers) {
      const room = wing+n
      const legs = planGuide(origin,room)
      const allowed = origin[0] === wing || ("CD".includes(origin[0]) && "CD".includes(wing))
      assert.equal(!!legs.length, allowed)
      if (!allowed) continue
      served.push(room)
      assert.equal(legs[0].scene,origin)
      assert.equal(legs[0].start,"키오스크")
      assert.equal(legs.at(-1)?.end,n+"호")
      assert.equal(legs.at(-1)?.place,wing+"동 "+room[1]+"층")
      assert.equal(legs.filter(l => l.scene === "CD").length,origin[0] === wing ? 0 : 1)
      const endpoint = [legs.at(-1)?.scene,legs.at(-1)?.path.at(-1)]
      if (destinations.has(room)) assert.deepEqual(endpoint,destinations.get(room))
      destinations.set(room,endpoint)
      for (const leg of legs) {
        const {width,height,matrix:[x,y,u,v,s,t]} = atlas[leg.scene]
        assert(leg.path.length>=2)
        leg.path.forEach(([a,b],i) => {
          const X = x+u*a+s*b, Y = y+v*a+t*b
          assert(X>0 && X<width && Y>0 && Y<height)
          if (i) assert.notDeepEqual(leg.path[i-1],[a,b])
        })
      }
    }
    assert.equal(served.length, origin === "A1" ? 11 : origin === "B1" ? 13 : 22)
  }
  assert.equal(new Set([...destinations.values()].map(p => JSON.stringify(p))).size,46)
  assert.equal(Object.keys(atlas).length,15)
  for (const scene in atlas) {
    const bytes = readFileSync("public/beach-guide/"+scene+".webp")
    assert.equal(bytes.toString("ascii",8,12),"WEBP")
    assert(bytes.length>1024)
  }
})

test("lift buttons, same-floor lobby and internal stairs match the field corrections", () => {
  for (const n of rooms.B) assert.match(planGuide("B1","B"+n)[0].instruction,new RegExp(String(n)[0]+"층 버튼"))
  for (const n of rooms.C) {
    assert.match(planGuide("C1","C"+n)[0].instruction,new RegExp(String(n)[0]+"층 버튼"))
    assert.equal(planGuide("C2","C"+n).length,n<200 ? 1 : 2)
  }
  for (const n of rooms.D) {
    const route = planGuide("D1","D"+n)
    if (n>200) assert.equal(route[0].end,"내부 계단")
    assert.doesNotMatch(JSON.stringify(route),/외부|마당|주차장/)
  }
  assert.deepEqual(planGuide("C2","D311").map(l=>l.scene),["C2","C1","CD","D2","D3"])
  assert.deepEqual(planGuide("D1","C206").map(l=>l.scene),["D1","D2","CD","C1","C3"])
})

test("unknown assignments keep the existing map and missing origin never silently guesses", () => {
  for (const room of ["C104","B421","D214","Camp101","Kariv201","A1310","A1",""]) {
    assert.deepEqual(guideOrigins({property:"property1",building:null},room),[])
    assert.equal(normalizeRoom(room),"")
  }
  assert.equal(normalizeRoom(" b-521 "),"B521")
  assert.deepEqual(guideOrigins({property:"property3",building:"A"},"B523"),[])
  assert.deepEqual(guideOrigins({property:"property4",building:null},"C105"),[])
  assert.deepEqual(guideOrigins(null,"A131"),[])
  const scope = (building:string, origin:string) => getKioskScope({
    KIOSK_PROPERTY_ID:"property1", KIOSK_BUILDING:building, KIOSK_GUIDE_ORIGIN:origin,
  })
  assert.deepEqual(scope("C","D1"),{property:"property1",building:"C"})
  assert.deepEqual(guideOrigins(scope("","unknown"),"D211"),["C1","C2","D1"])
  assert.deepEqual(guideOrigins(scope("","C2"),"D211"),["C2"])
  assert.deepEqual(guideOrigins(scope("C",""),"C105"),["C1","C2"])
  assert.deepEqual(guideOrigins(scope("D",""),"D211"),["D1"])
  assert.deepEqual(guideOrigins(scope("C","C2"),"D211"),[])
})
