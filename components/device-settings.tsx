"use client"

import { useState } from "react"
import { useAdmin } from "@/contexts/admin-context"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { KioskDeviceSettingsRead, KioskDeviceSettingsValues } from "@/types/electron"

export default function DeviceSettings() {
  const { password } = useAdmin()
  const [current, setCurrent] = useState<KioskDeviceSettingsRead | null>(null)
  const [values, setValues] = useState<KioskDeviceSettingsValues | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")

  const open = async () => {
    const api = window.electronAPI?.deviceSettings
    setBusy(true); setMessage("")
    try {
      if (!api) throw new Error("설치형 키오스크에서만 장비를 등록할 수 있습니다.")
      const result = await api.read(password)
      if (!result.success || !result.values) throw new Error(result.error || "장비 설정을 읽지 못했습니다.")
      setCurrent(result)
      setValues(result.values)
    } catch (error) { setMessage(error instanceof Error ? error.message : "장비 설정을 읽지 못했습니다.") }
    finally { setBusy(false) }
  }

  const set = (key: keyof KioskDeviceSettingsValues, value: string) => {
    setValues(previous => previous ? { ...previous, [key]: value } : previous)
    setMessage("")
  }

  const save = async () => {
    if (!values || !password) return
    setBusy(true)
    setMessage("")
    try {
      const result = await window.electronAPI!.deviceSettings.save({ password, values })
      if (!result.success) { setMessage(result.error || "장비 설정을 저장하지 못했습니다."); return }
      setCurrent(null)
      setValues(null)
      setMessage("장비 설정을 저장했습니다. 진행 중인 거래가 끝난 뒤 설치형 앱을 정상 종료하고 다시 실행하면 적용됩니다.")
      const changed = (Object.keys(values) as (keyof KioskDeviceSettingsValues)[]).filter(key => values[key] !== current?.values?.[key])
      if (changed.length === 1 && changed[0] === "soundVolume") setMessage("안내 음성 볼륨을 저장하고 바로 적용했습니다.")
      if (values.guideOrigin !== current?.values?.guideOrigin) setMessage("객실 안내 출발 위치를 저장했습니다. 키오스크가 다시 시작됩니다.")
      if (values.building !== current?.building) setMessage("판매 동을 저장했습니다. 키오스크가 다시 시작됩니다.")
    } catch {
      setMessage("프로그램 업데이트나 다른 장비 작업 중입니다. 완료 후 다시 시도해주세요.")
    } finally { setBusy(false) }
  }

  const portInput = (key: keyof KioskDeviceSettingsValues, label: string, detail: string) => (
    <label className="block space-y-1" key={key}>
      <span className="font-medium">{label}</span>
      <Input list="kiosk-device-serial-ports" value={values?.[key] || ""} onChange={event => set(key, event.target.value)} placeholder="COM3" autoComplete="off" />
      <span className="block text-sm text-gray-600">{detail}</span>
    </label>
  )

  return <section className="max-w-4xl space-y-5 p-4">
    <h2 className="text-2xl font-bold">외부기기 등록</h2>
    <p>이 PC에 연결한 장비의 포트와 프린터를 지정합니다. 저장한 값은 이 설치형 앱의 암호화된 장비 설정에 보관됩니다.</p>
    {!values && <Button disabled={busy || !password} onClick={open}>장비 설정 열기</Button>}
    {message && <p role="status" aria-live="polite" className="rounded border p-3">{message}</p>}
    {values && current && <>
      <div className="flex items-center justify-between gap-3">
        <p className="font-medium">등록 숙소: {current.property}</p>
        <Button variant="outline" disabled={busy} onClick={() => { setValues(null); setCurrent(null) }}>설정 닫기</Button>
      </div>
      {(current.property === "property1" || current.property === "property3") && <label className="block space-y-1">
        <span className="font-medium">판매 동</span>
        <select className="flex h-10 w-full rounded-md border px-3" value={values.building} disabled={busy}
          onChange={event => {
            const next = event.target.value
            set("building", next)
            if (next && values.guideOrigin && values.guideOrigin[0] !== next) set("guideOrigin", "")
          }}>
          {current.property === "property1" ? <>
            <option value="">C·D동 전체</option><option value="C">C동</option><option value="D">D동</option>
          </> : <><option value="A">A동</option><option value="B">B동</option></>}
        </select>
        <span className="block text-sm text-gray-600">변경하면 키오스크가 다시 시작됩니다.</span>
      </label>}
      {current.property === "property1" && <label className="block space-y-1">
        <span className="font-medium">객실 안내 출발 위치</span>
        <select className="flex h-10 w-full rounded-md border px-3" value={values.guideOrigin || ""} disabled={busy}
          onChange={event => set("guideOrigin", event.target.value)}>
          <option value="">{values.building === "D" ? "D동 1층 자동 선택" : "체크인 완료 화면에서 선택"}</option>
          {values.building !== "D" && <>
            <option value="C1">C동 필로티</option>
            <option value="C2">C동 로비 (승강기 1층)</option>
          </>}
          {values.building !== "C" && <option value="D1">D동 1층</option>}
        </select>
        <span className="block text-sm text-gray-600">판매 범위는 그대로 유지됩니다. 변경하면 키오스크가 다시 시작됩니다.</span>
      </label>}
      <label className="block space-y-1">
        <span className="font-medium">안내 음성 볼륨</span>
        <select className="flex h-10 w-full rounded-md border px-3" value={values.soundVolume || "off"} disabled={busy}
          onChange={event => set("soundVolume", event.target.value)}>
          <option value="off">Windows 설정 그대로</option>
          {[30, 40, 50, 60, 70, 80, 90, 100].map(volume => <option key={volume} value={String(volume)}>{volume}%</option>)}
        </select>
        <span className="block text-sm text-gray-600">볼륨을 고르면 Windows 음소거를 풀고 이 크기를 계속 유지합니다. 저장하면 바로 적용됩니다.</span>
      </label>
      <datalist id="kiosk-device-serial-ports">
        {current.serialPorts?.map(port => <option key={port.path} value={port.path}>{port.manufacturer}</option>)}
      </datalist>
      <div className="rounded border p-4 space-y-4">
        <h3 className="text-xl font-semibold">토스 프론트</h3>
        <label className="block space-y-1">연결 방식
          <select className="flex h-10 w-full rounded-md border px-3" value={values.tossTransport}
            onChange={event => set("tossTransport", event.target.value)}>
            <option value="auto">자동 선택</option>
            <option value="serial">RS-232 시리얼</option>
            <option value="websocket">Wi-Fi / WebSocket</option>
          </select>
        </label>
        {portInput("tossSerialPath", "시리얼 COM 포트", "시리얼 연결 시 토스 프론트가 연결된 COM 번호를 지정합니다.")}
        <label className="block space-y-1">시리얼 통신 속도
          <Input type="number" min={1200} max={921600} value={values.tossSerialBaudRate}
            onChange={event => set("tossSerialBaudRate", event.target.value)} />
          <span className="block text-sm text-gray-600">프론트 플러그인 설정과 같아야 합니다. 기본값은 115200입니다.</span>
        </label>
        <label className="block space-y-1">WebSocket 주소
          <Input value={values.tossWsUrl} onChange={event => set("tossWsUrl", event.target.value)} placeholder="ws://192.168.0.10:9000/kiosk" autoComplete="off" />
        </label>
        <label className="block space-y-1">페어링 키
          <Input type="password" value={values.tossPairingKey} onChange={event => set("tossPairingKey", event.target.value)}
            placeholder={current.pairingKeySet ? "기존 키 유지 (변경할 때만 입력)" : "프론트 플러그인과 동일한 키 입력"} autoComplete="new-password" />
          <span className="block text-sm text-gray-600">기존 키는 화면에 표시하지 않습니다. 새 키를 입력하면 저장 시 교체됩니다.</span>
        </label>
      </div>
      {current.hardwareProfile === "camp" || current.hardwareProfile === "beach-b" ? <div className="rounded border p-4 space-y-4">
        <h3 className="text-xl font-semibold">현금 통합 보드 · {current.hardwareProfile === "camp" ? "SAM4S" : "WOOSIM"} 프린터</h3>
        {portInput("bac2400Port", "BAC-2400 / 3400 통합 보드", "지폐 인식기와 방출기가 공유하는 보드 COM 포트입니다. 기본값은 COM5입니다.")}
        <label className="block space-y-1">Windows에 설치된 {current.hardwareProfile === "camp" ? "SAM4S" : "WOOSIM WSP-CP383"} 프린터 이름
          <Input list="kiosk-device-printers" value={current.hardwareProfile === "camp" ? values.sam4sPrinterName : values.woosimPrinterName}
            onChange={event => set(current.hardwareProfile === "camp" ? "sam4sPrinterName" : "woosimPrinterName", event.target.value)}
            placeholder={current.hardwareProfile === "camp" ? "비우면 SAM4S GCUBE·GIANT 자동 검색" : "비우면 WSP-CP383 자동 검색"} autoComplete="off" />
          <span className="block text-sm text-gray-600">프린터의 COM 포트는 Windows 프린터 속성에서 설정합니다.</span>
        </label>
        <datalist id="kiosk-device-printers">
          {current.printers?.map(printer => <option key={printer.name} value={printer.name}>{printer.displayName}</option>)}
        </datalist>
      </div> : current.property === "property2" ? <p className="rounded border p-4">
        이 숙소는 현재 현금 장비와 영수증 프린터를 사용하지 않습니다. 토스 프론트 연결 설정만 등록할 수 있습니다.
      </p> : current.hardwareProfile === null ? <p role="alert">KIOSK_HARDWARE 장비 설정을 확인해주세요.</p> : <div className="rounded border p-4 space-y-4">
        <h3 className="text-xl font-semibold">지폐 장비 · Bixolon 프린터</h3>
        {portInput("printerPort", "Bixolon 프린터", "Hardware Server와 Electron 인쇄 경로에 같은 COM 포트를 적용합니다.")}
        {portInput("acceptorPort", "지폐 인식기", "지폐 인식기 COM 포트입니다.")}
        {portInput("dispenserPort", "지폐 방출기", "지폐 방출기 COM 포트입니다.")}
      </div>}
      {current.cardKeySupported && <div className="rounded border p-4 space-y-4">
        <h3 className="text-xl font-semibold">SNR-K750L 카드키 발급기</h3>
        {portInput("cardDispenserPort", "카드키 발급기 COM 포트", "장치 관리자에서 확인한 카드 발급기 포트를 입력하세요. 제조사 데모 프로그램은 종료해야 합니다.")}
        <label className="block space-y-2">장비 주소 (Device Number)
          <Input value={values.cardDispenserAddress} onChange={event => set("cardDispenserAddress", event.target.value)}
            inputMode="numeric" maxLength={2} placeholder="00" autoComplete="off" />
          <span className="block text-sm text-gray-600">제조사 데모의 Device Number와 같은 값을 입력하세요. 범위는 00~15이며 통신 속도는 9600bps입니다.</span>
        </label>
        <label className="flex gap-3 items-center"><input type="checkbox" checked={values.cardDispenserEnabled === "true"}
          onChange={event => set("cardDispenserEnabled", String(event.target.checked))} />체크인 카드키 자동 발급 사용</label>
        <p className="text-sm">저장 후 앱을 다시 실행하고 ‘객실 정보’에서 객실별 원본 카드를 등록하세요. 사용 중에는 원본이 등록된 객실만 체크인할 수 있습니다. 기능을 끄면 기존 영수증 안내로 운영됩니다.</p>
      </div>}
      <p className="text-sm text-gray-700">감지된 COM 포트: {current.serialPorts?.map(port => port.path).join(", ") || "없음"}. 목록에 없는 포트도 직접 입력할 수 있습니다. 하나의 COM 포트를 여러 장비에 지정할 수 없습니다.</p>
      <p className="text-sm text-gray-700">저장만으로 실행 중인 연결은 바뀌지 않습니다. 거래가 없는 때에 앱을 정상 종료하고 다시 실행한 뒤 ‘기기 연결 상태’와 실제 테스트 출력을 확인하세요.</p>
      <Button onClick={save} disabled={busy || !password}>{busy ? "저장 중..." : "장비 설정 저장"}</Button>
    </>}
  </section>
}
