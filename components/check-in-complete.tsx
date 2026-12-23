"use client"

import { Check, ReceiptText, MapPin } from "lucide-react"
import { useEffect, useState, useRef } from "react"
import { printReceipt, getPrinterModel } from "@/lib/printer-utils-unified"
import Image from "next/image"
import BeachRoomGuide from "@/components/beach-room-guide"
import type { KioskScope } from "@/lib/kiosk-scope"
import { getBuildingZoomImagePath } from "@/lib/location-utils"
import type { KioskLocation } from "@/lib/location-utils"
import { playCheckInGuide, stopAllAudio } from "@/lib/audio-utils"
import { useIdleTimer } from "@/hooks/use-idle-timer"
import { getKioskPropertyId, propertyUsesElectron } from "@/lib/property-utils"
import { cardFailure } from "@/lib/check-in-card"

interface CheckInCompleteProps {
  reservation?: any
  revealedInfo?: {
    roomNumber: string
    password: string
    floor: string
  }
  guideScope?: KioskScope
  kioskLocation?: KioskLocation
  onNavigate?: (screen: string) => void
  isPopupMode?: boolean
  assistantOpen?: boolean
}

export default function CheckInComplete({
  reservation,
  revealedInfo,
  kioskLocation,
  guideScope,
  onNavigate,
  isPopupMode = false,
  assistantOpen = false,
}: CheckInCompleteProps) {
  const [countdown, setCountdown] = useState<number | null>(null)
  const [autoPrintAttempted, setAutoPrintAttempted] = useState(false)
  const [printStatus, setPrintStatus] = useState<"idle" | "printing" | "success" | "error">("idle")
  const printing = useRef(false)
  const [simpleMode, setSimpleMode] = useState(false)
  const [printerModel, setPrinterModel] = useState<string>("UNKNOWN")
  const [audioPlayed, setAudioPlayed] = useState(false)

  const printTimerRef = useRef<NodeJS.Timeout | null>(null)
  const countdownTimerRef = useRef<NodeJS.Timeout | null>(null)
  const redirectTimerRef = useRef<NodeJS.Timeout | null>(null)
  const audioTimerRef = useRef<NodeJS.Timeout | null>(null)
  const assistantOpenRef = useRef(assistantOpen)
  const assistantPausedRedirectRef = useRef(false)
  assistantOpenRef.current = assistantOpen

  const logDebug = (message: string) => {
    console.log(`[CheckInComplete] ${message}`)
  }

  const roomNumber = String(revealedInfo?.roomNumber || reservation?.roomNumber || "")
  const cardDelivery = reservation?.cardDelivery
  const changeOwed = reservation?.payment?.changeOwed
  // The D photo directions begin at the upper car park, even for ground-floor rooms.
  const beachCD = guideScope?.property === "property1"
  const buildingZoomImagePath = beachCD && /^D[ -]?\d{3}$/i.test(roomNumber.trim())
    ? "/building-d-zoom.png" : getBuildingZoomImagePath(roomNumber)

  const getBuildingType = (): string => {
    if (!roomNumber || roomNumber.length === 0) return ""

    if (roomNumber.startsWith("Camp")) return "CAMP"
    if (roomNumber.startsWith("Kariv")) return "KARIV"

    return roomNumber.charAt(0).toUpperCase()
  }

  const receiptData = reservation
    ? {
        guestName: reservation.guestName || "",
        roomNumber: revealedInfo?.roomNumber || reservation.roomNumber || "",
        roomType: reservation.roomType || "",
        checkInDate: reservation.checkInDate || "",
        checkOutDate: reservation.checkOutDate || "",
        price: reservation.price || "",
        reservationId: reservation.reservationId || "",
        password: revealedInfo?.password || reservation.password || "",
        floor: revealedInfo?.floor || reservation.floor || "",
        paymentReceipt: reservation.paymentReceipt || null,
        ...(changeOwed ? { changeOwed } : {}),
        timestamp: new Date().toLocaleString("en-US"),
      }
    : {
        guestName: "Guest",
        roomNumber: revealedInfo?.roomNumber || "000",
        roomType: "Room",
        checkInDate: new Date().toLocaleDateString("en-US"),
        checkOutDate: new Date().toLocaleDateString("en-US"),
        reservationId: "R00000",
        password: revealedInfo?.password || "",
        floor: revealedInfo?.floor || "",
        paymentReceipt: null,
      }

  useEffect(() => {
    logDebug("Component mounted with new reservation data")
    logDebug(`Popup mode: ${isPopupMode}`)

    setPrintStatus("idle")
    setAutoPrintAttempted(false)
    setAudioPlayed(false)

    const forceSimple = process.env.NEXT_PUBLIC_FORCE_SIMPLE_MODE === "true"
    const currentSimpleMode = forceSimple || true // Changed to true for default simple mode
    setSimpleMode(currentSimpleMode)
    setPrinterModel(getPrinterModel())

    logDebug(`Force simple mode from env: ${forceSimple}`)
    logDebug(`Final simple mode setting: ${currentSimpleMode}`)

    const buildingType = getBuildingType()
    if (buildingType) {
      logDebug(`Building type detected: ${buildingType}`)

      audioTimerRef.current = setTimeout(() => {
        logDebug(`Playing check-in guide audio for ${roomNumber || buildingType}`)
        playCheckInGuide(roomNumber, buildingType,
          beachCD && (buildingType === "D" || buildingType === "C"))
        setAudioPlayed(true)
      }, 1000)
    } else {
      logDebug("No building type detected")
    }

    return () => {
      logDebug("Component unmounting: clearing all timers")
      clearAllTimers()
      stopAllAudio()
    }
  }, [reservation?.reservationId, revealedInfo?.roomNumber, isPopupMode])

  const clearAllTimers = () => {
    if (printTimerRef.current) {
      logDebug(`Clearing print timer: ${printTimerRef.current}`)
      clearTimeout(printTimerRef.current)
      printTimerRef.current = null
    }

    if (countdownTimerRef.current) {
      logDebug(`Clearing countdown timer: ${countdownTimerRef.current}`)
      clearInterval(countdownTimerRef.current)
      countdownTimerRef.current = null
    }

    if (redirectTimerRef.current) {
      logDebug(`Clearing redirect timer: ${redirectTimerRef.current}`)
      clearTimeout(redirectTimerRef.current)
      redirectTimerRef.current = null
    }

    if (audioTimerRef.current) {
      logDebug(`Clearing audio timer: ${audioTimerRef.current}`)
      clearTimeout(audioTimerRef.current)
      audioTimerRef.current = null
    }
  }

  useEffect(() => {
    if (isPopupMode) {
      logDebug("Popup mode: skipping auto print")
      setAutoPrintAttempted(true)
      setPrintStatus("idle")
      startRedirectCountdown()
      return
    }

    if (autoPrintAttempted) return

    logDebug("Setting up auto print timer (1 second)")

    if (printTimerRef.current) {
      clearTimeout(printTimerRef.current)
    }

    printTimerRef.current = setTimeout(() => {
      logDebug("Starting auto print")
      autoPrintReceipt()
    }, 1000)

    return () => {
      if (printTimerRef.current) {
        logDebug("Clearing print timer")
        clearTimeout(printTimerRef.current)
        printTimerRef.current = null
      }
    }
  }, [autoPrintAttempted, isPopupMode])

  const autoPrintReceipt = async () => {
    if (printing.current) return
    printing.current = true
    setAutoPrintAttempted(true)
    setPrintStatus("printing")
    logDebug("Print status: printing")
    logDebug(`Print mode: ${simpleMode ? "simple mode" : "normal mode"}`)
    logDebug(`Printer model: ${printerModel}`)

    try {
      logDebug("Calling printReceipt function...")
      const success = await printReceipt(receiptData)
      logDebug(`printReceipt result: ${success}`)

      if (success) {
        setPrintStatus("success")
        logDebug(`Print status: success (${simpleMode ? "simple mode" : "normal mode"})`)

      } else {
        setPrintStatus("error")
        logDebug("Print status: error (print failed)")
      }
    } catch (error) {
      console.error("Auto print receipt error:", error)
      setPrintStatus("error")
      logDebug(`Print status: error (${error})`)
    } finally { printing.current = false; startRedirectCountdown() }
  }

  const startRedirectCountdown = () => {
    clearAllTimers()
    if (assistantOpenRef.current) {
      assistantPausedRedirectRef.current = true
      setCountdown(null)
      return
    }

    const countdownSeconds = isPopupMode ? 10 : 25
    setCountdown(countdownSeconds)
    logDebug(`Starting ${countdownSeconds}-second countdown (popup mode: ${isPopupMode})`)

    countdownTimerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev === null || prev <= 0) return 0
        return prev - 1
      })
    }, 1000)

    redirectTimerRef.current = setTimeout(() => {
      logDebug("Executing redirect")
      handleRedirect()
    }, countdownSeconds * 1000)
  }

  useEffect(() => {
    if (assistantOpen) {
      stopAllAudio()
      if (redirectTimerRef.current || countdownTimerRef.current) assistantPausedRedirectRef.current = true
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current)
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current)
      redirectTimerRef.current = null
      countdownTimerRef.current = null
      setCountdown(null)
    } else if (assistantPausedRedirectRef.current) {
      assistantPausedRedirectRef.current = false
      startRedirectCountdown()
    }
  }, [assistantOpen])

  const handleRedirect = () => {
    if (isPopupMode) {
      const property = getKioskPropertyId()
      if (propertyUsesElectron(property)) {
        logDebug("Popup mode: notifying Electron to close popup")
        if (typeof window !== "undefined" && (window as any).electronAPI) {
          ;(window as any).electronAPI.send("checkin-complete")
        }
      } else {
        logDebug("Property3,4: closing window directly")
        window.close()
      }
    } else {
      if (onNavigate) {
        onNavigate("standby")
      } else {
        window.location.href = "/loading?redirect=/"
      }
    }
  }

  useEffect(() => {
    if (!cardDelivery || cardDelivery.success) return
    const timer = setTimeout(() => handleRedirect(), 30000)
    return () => clearTimeout(timer)
  }, [cardDelivery])

  useEffect(() => {
    if (countdown !== null) {
      logDebug(`Countdown: ${countdown} seconds`)
    }
  }, [countdown])

  const buildingName = roomNumber && roomNumber.length > 0 ? `${roomNumber.charAt(0)}동` : ""

  useIdleTimer({
    onIdle: () => {
      console.log("[v0] Check-in complete idle, navigating to idle screen")
      clearAllTimers()
      stopAllAudio()
      if (onNavigate) {
        onNavigate("idle")
      }
    },
    idleTime: 60000,
    enabled: !isPopupMode,
  })

  return (
    <main className="kiosk-complete-screen">
      <header className="kiosk-complete-header">
        <span><Check /></span>
        <p>결제와 체크인이 완료되었습니다</p>
        <h1>객실 정보를 확인해주세요</h1>
      </header>

      {changeOwed > 0 && <p role="alert" className="rounded-xl border p-6 text-center text-2xl">
        {`미지급 거스름돈 ${changeOwed.toLocaleString("ko-KR")}원 · 문의 010-5126-4644`}
      </p>}

      {cardDelivery && <section role="status" className="rounded-xl border p-6 text-center text-2xl">
        <h2 className="text-3xl font-bold">{cardDelivery.success ? "객실 카드키를 수령했습니다" : "카드키 발급 확인이 필요합니다"}</h2>
        <p>{cardDelivery.success ? "받으신 카드키를 객실 도어락에 대주세요." : `${cardFailure(cardDelivery)} 결제와 체크인은 완료되었습니다. 다시 결제하지 마세요. 관리자 문의 010-5126-4644`}</p>
      </section>}

      {revealedInfo && (
        <section className="kiosk-complete-room">
          <div>
            <span>객실번호</span>
            <strong>{revealedInfo.roomNumber}호</strong>
          </div>
          <div>
            <span>객실 비밀번호</span>
            <strong>{revealedInfo.password || "관리자에게 문의해주세요"}</strong>
          </div>
        </section>
      )}

      <section className="kiosk-complete-notice" role="alert">
        <ReceiptText aria-hidden="true" />
        <div>
          <h2>객실 안내지를 꼭 가져가세요</h2>
          <p>{revealedInfo?.password ? "객실번호와 비밀번호가 적혀 있습니다." : "객실번호를 확인하고 입실 방법은 관리자에게 문의해주세요."}</p>
        </div>
      </section>

      <BeachRoomGuide scope={cardDelivery && !cardDelivery.success ? undefined : guideScope}
        room={roomNumber} compact={isPopupMode} paused={assistantOpen}>
        <section className="kiosk-complete-map">
          <div>
            <MapPin aria-hidden="true" />
            <h2>{buildingName} 위치</h2>
          </div>
          <div className="kiosk-complete-map-image">
            <Image
              src={buildingZoomImagePath || "/placeholder.svg"}
              alt={`${buildingName} 건물 위치`}
              fill
              className="object-contain"
              priority
            />
          </div>
        </section>
      </BeachRoomGuide>

      <div className={`kiosk-complete-print-status is-${printStatus}`}>
        {printStatus === "printing" && "객실 안내지를 인쇄하고 있습니다."}
        {printStatus === "success" && "인쇄 요청을 전달했습니다. 출력된 안내지를 가져가세요."}
        {printStatus === "error" && <><p>안내지를 인쇄하지 못했습니다. 결제와 체크인은 완료되어 다시 체크인할 필요가 없습니다.</p><p>안내지 출력이 안 되면 화면의 객실 정보를 확인해 주세요.</p></>}
      </div>

      <div className="kiosk-complete-actions">
        {printStatus === 'error' && <button type="button" onClick={() => void autoPrintReceipt()}>안내지만 다시 인쇄</button>}
        <button
          type="button"
          className="is-primary"
          onClick={() => {
            logDebug("Back button clicked: clearing all timers")
            clearAllTimers()
            stopAllAudio()
            handleRedirect()
          }}
        >
          {isPopupMode ? "닫기" : "처음 화면으로"}
        </button>
      </div>

      {countdown !== null && (printStatus === "success" || printStatus === "error") && (
        <p className="kiosk-complete-countdown">
          {isPopupMode
            ? `${countdown}초 후 자동으로 창이 닫힙니다.`
            : `${countdown}초 후 자동으로 처음 화면으로 돌아갑니다.`}
        </p>
      )}

    </main>
  )
}
