"use client"

import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { AlertCircle, Clock } from "lucide-react"
import { getCurrentDateKST, formatDateKorean } from "@/lib/date-utils"
import { type KioskLocation, getLocationTitle } from "@/lib/location-utils"
import { playAudio } from "@/lib/audio-utils"
import { useEffect, useState, useRef } from "react"
import { getKioskPropertyId, propertyUsesElectron } from "@/lib/property-utils"

interface ReservationNotFoundProps {
  onRecheck: () => void
  onNavigate: (screen: string) => void
  kioskLocation: KioskLocation
  isPopupMode?: boolean
  lookupFailed?: boolean
  // The booking exists but the manager has not assigned a room yet.
  roomPending?: boolean
}

export default function ReservationNotFound({
  onRecheck,
  onNavigate,
  kioskLocation,
  isPopupMode = false,
  lookupFailed = false,
  roomPending = false,
}: ReservationNotFoundProps) {
  const today = getCurrentDateKST()
  const formattedDate = formatDateKorean(today)

  const locationTitle = getLocationTitle(kioskLocation)
  const pending = roomPending && !lookupFailed

  const [countdown, setCountdown] = useState(30)
  const countdownIntervalRef = useRef<NodeJS.Timeout | null>(null)
  const redirectTimeoutRef = useRef<NodeJS.Timeout | null>(null)

  useEffect(() => {
    // "Not found" audio would contradict the room-pending message.
    if (!lookupFailed && !roomPending) playAudio("RESERVATION_NOT_FOUND")

    // Start countdown
    countdownIntervalRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          return 0
        }
        return prev - 1
      })
    }, 1000)

    // Auto-close after 30 seconds
    redirectTimeoutRef.current = setTimeout(() => {
      handleBackClick()
    }, 30000)

    // Cleanup
    return () => {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current)
      }
      if (redirectTimeoutRef.current) {
        clearTimeout(redirectTimeoutRef.current)
      }
    }
  }, [])

  const handleBackClick = () => {
    // Clear timers
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current)
    }
    if (redirectTimeoutRef.current) {
      clearTimeout(redirectTimeoutRef.current)
    }

    if (isPopupMode) {
      const property = getKioskPropertyId()
      if (propertyUsesElectron(property)) {
        if (typeof window !== "undefined" && window.electronAPI) {
          window.electronAPI.send("checkin-complete")
        }
      } else {
        window.close()
      }
    } else {
      onNavigate("standby")
    }
  }

  const handleRecheck = () => {
    // Clear timers when rechecking
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current)
    }
    if (redirectTimeoutRef.current) {
      clearTimeout(redirectTimeoutRef.current)
    }
    onRecheck()
  }

  return (
    <div className="flex items-start justify-start w-full h-full">
      <div className="kiosk-content-container">
        <div>
          <h1 className="kiosk-title">{locationTitle}</h1>
          <div className="kiosk-highlight">{lookupFailed ? "예약 조회 연결 오류" : pending ? "객실 배정 대기" : "예약 확인 불가"}</div>
        </div>

        <div className="w-full mt-6">
          <Card className="w-full">
            <CardContent className="p-6 flex flex-col items-start justify-start space-y-4">
              {pending ? <Clock className="h-16 w-16 text-amber-500" /> : <AlertCircle className="h-16 w-16 text-red-500" />}

              <p className={`text-left text-lg font-medium ${pending ? "text-amber-600" : "text-red-500"}`}>
                {lookupFailed ? "예약 조회를 완료하지 못했습니다. 예약이 없는 것으로 확인된 것은 아닙니다." : pending ? "예약은 확인되었으나, 아직 객실이 배정되지 않았습니다." : `오늘(${formattedDate}) 예약이 확인되지 않았습니다.`}
              </p>

              <p className="text-left text-gray-600">{lookupFailed ? "잠시 후 다시 확인하거나 관리자에게 문의해주세요. 010-5126-4644" : pending ? "관리자가 객실을 배정하면 체크인하실 수 있습니다. 잠시 후 다시 확인하거나 관리자에게 문의해주세요. 010-5126-4644" : "다른 날짜에 예약하셨거나, 이름이 다르게 등록되었을 수 있습니다."}</p>

              <p className="text-left text-sm text-gray-500">{countdown}초 후 자동으로 처음 화면으로 돌아갑니다</p>
            </CardContent>
          </Card>
        </div>

        <div className="grid grid-cols-2 gap-8 w-full mt-auto">
          <Button
            onClick={handleRecheck}
            className="h-20 text-2xl text-black bg-[#42c0ff] hover:bg-[#3ab0e8] shadow-md font-bold rounded-xl"
          >
            다시 확인
          </Button>

          <Button
            variant="outline"
            onClick={handleBackClick}
            className="h-20 text-2xl border-3 border-gray-300 font-bold rounded-xl bg-transparent"
          >
            돌아가기
          </Button>
        </div>
      </div>
    </div>
  )
}
