const { app, BrowserWindow, ipcMain, screen } = require("electron")
const { execFile } = require("node:child_process")
const fs = require("node:fs")
const path = require("path")
const { attachRendererRecovery } = require("./renderer-recovery")

let overlayButton = null
let kioskPopup = null
let aggressiveCheckInterval = null
let popupOpenedAt = 0
let reportedLogMtime = 0

const LOG_TAIL = 4000
const logFile = () => path.join(app.getPath("userData"), "overlay-popup.log")

function logPopup(message) {
  const line = `[${new Date().toISOString()}] ${message}`
  console.log(line)
  try { fs.appendFileSync(logFile(), line + "\n", { mode: 0o600 }) }
  catch (error) { console.error("[OVERLAY_POPUP] diagnostic log unavailable:", error.message) }
}

// 운영 보고(PMS)에 붙일 로그 끝부분. 지난번 이후 바뀌었을 때만 돌려준다.
function readPopupLogUpdate() {
  try {
    const file = logFile(), { mtimeMs, size } = fs.statSync(file)
    if (mtimeMs === reportedLogMtime) return null
    const length = Math.min(size, LOG_TAIL), buffer = Buffer.alloc(length), fd = fs.openSync(file, "r")
    try { fs.readSync(fd, buffer, 0, length, size - length) } finally { fs.closeSync(fd) }
    reportedLogMtime = mtimeMs
    return buffer.toString("utf8")
  } catch { return null }
}

// 타사 키오스크 창을 식별하려고 시작 시 한 번, 창이 있는 프로세스 이름을 기록한다.
// 창 제목은 다른 프로그램의 개인정보가 섞일 수 있어 PMS로 보내지 않는다.
function logVisibleWindows() {
  const command = "Get-Process | Where-Object MainWindowTitle | ForEach-Object { $_.ProcessName }"
  try {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 20000 },
      (error, stdout) => logPopup(error ? `[OVERLAY_WINDOWS] unavailable: ${String(error.message).slice(0, 100)}`
        : `[OVERLAY_WINDOWS] ${String(stdout).trim().split(/\r?\n/).slice(0, 20).map(line => line.slice(0, 60)).join(" ; ")}`))
  } catch (error) {
    // 정책 차단 등으로 즉시 예외가 나도 배너와 키오스크 시작은 계속한다.
    logPopup(`[OVERLAY_WINDOWS] unavailable: ${String(error.message).slice(0, 100)}`)
  }
}

// 카리브 타사 프로그램(SeeReal)이 약 2초마다 자기 창을 맨 위로 올린다(2026-10-30 현장 영상).
// 가려지는 시간 = 이 주기이므로 짧게 둔다. 2초로 늘린 1.3.57은 버튼이 대부분 가려졌다.
// ponytail: 주기 폴링이라 최대 100ms는 가려진다. 완전히 없애려면 타사 창 소유 관계(owner)로 묶어야 한다.
const CHECK_INTERVAL = 100
// 팝업이 이 시간 안에 뜨지 않으면 닫고 상시 버튼으로 돌아간다(관리자 없이 복귀).
const POPUP_LOAD_LIMIT = 45000
const topmostSet = new WeakSet()
// 닫기로 정한 창은 순서를 건드리지 않고 원격 복구 대상으로도 내주지 않는다.
const closingWindows = new WeakSet()

/**
 * Electron 고급 메서드로 최상위 유지
 * screen-saver 레벨은 대부분의 키오스크 프로그램보다 높은 우선순위
 */
function keepOnTopAggressive(window) {
  if (!window || window.isDestroyed() || closingWindows.has(window)) return

  // 레벨 설정은 창마다 한 번만 하고, 순서 복구는 moveTop으로 한다.
  if (!topmostSet.has(window)) {
    topmostSet.add(window)
    window.setAlwaysOnTop(true, "screen-saver", 1)
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }
  window.moveTop()
  // Keep the button visible without taking input focus from the third-party kiosk.
}

/**
 * 최상위 유지 시작
 * 타사 프로그램의 입력 포커스를 바꾸지 않고 표시 순서만 복구한다.
 */
function startTopmostKeeper(window) {
  stopTopmostKeeper()

  // 초기 설정
  keepOnTopAggressive(window)

  aggressiveCheckInterval = setInterval(() => {
    if (window && !window.isDestroyed()) {
      // 상시 버튼이 팝업 없이 숨겨진 채 남으면 다시 보인다(초기 로딩 전에는 호출되지 않는 주기 작업).
      if (window === overlayButton && !kioskPopup && !window.isVisible() && !window.webContents.isLoading()) {
        window.showInactive()
        window.webContents.send("kiosk:overlay-idle", true)
      }
      keepOnTopAggressive(window)
    }
  }, CHECK_INTERVAL)

}

/**
 * 최상위 유지 중지
 */
function stopTopmostKeeper() {
  if (aggressiveCheckInterval) {
    clearInterval(aggressiveCheckInterval)
    aggressiveCheckInterval = null
  }
}

function destroyOverlayButton() {
  stopTopmostKeeper()
  const button = overlayButton
  overlayButton = null
  // 팝업이 열린 채 종료하면 app.quit()이 close()를 불러 closeKioskPopup과 같은 충돌이 난다.
  if (kioskPopup && !kioskPopup.isDestroyed()) kioskPopup.destroy()
  // close() on a non-closable Windows window cancels app.quit().
  if (button && !button.isDestroyed()) button.destroy()
}

/**
 * 오버레이 버튼 창 생성 (Property1, Property2 전용)
 */
function createOverlayButton() {
  console.log("[v0] createOverlayButton called")

  destroyOverlayButton()

  const primaryDisplay = screen.getPrimaryDisplay()
  const { x, y, width, height } = primaryDisplay.bounds
  const kariv = process.env.KIOSK_PROPERTY_ID === "property2"
  const inset = Math.round(height * 0.01)
  // Kariv's room tabs start below the top 14% of the supplied screen.
  const bounds = kariv
    ? { x: x + inset, y: y + inset, width: width - inset * 2, height: Math.floor(height * 0.12) }
    : { x: x + 9, y: y + 14, width: 200, height: 125 }

  overlayButton = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    focusable: false,
    show: false,
    type: "toolbar",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      autoplayPolicy: "no-user-gesture-required", // Allow autoplay for audio without user gesture
    },
  })

  overlayButton.loadFile(path.join(__dirname, "overlay-button.html"), { query: { layout: kariv ? "banner" : "compact" } })

  overlayButton.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [
          "default-src 'self'; " +
          "script-src 'self' 'unsafe-inline'; " +
          "style-src 'self' 'unsafe-inline'; " +
          "img-src 'self' data:;",
        ],
      },
    })
  })

  overlayButton.webContents.on("did-finish-load", () => {
    console.log("[v0] Overlay button page loaded")
    overlayButton.webContents.send("kiosk:overlay-idle", true)
    overlayButton.showInactive()
    keepOnTopAggressive(overlayButton)
  })

  if (process.env.NODE_ENV !== "production") {
    overlayButton.webContents.openDevTools({ mode: "detach" })
  }

  overlayButton.setIgnoreMouseEvents(false)

  startTopmostKeeper(overlayButton)
  if (kariv) logVisibleWindows()

  return overlayButton
}

/**
 * 키오스크 팝업 창 생성
 */
function createKioskPopup() {
  console.log("[v0] createKioskPopup called")

  if (kioskPopup && !kioskPopup.isDestroyed()) return kioskPopup

  const primaryDisplay = screen.getPrimaryDisplay()
  const { x, y, width: screenWidth, height: screenHeight } = primaryDisplay.bounds
  const popupWidth = Math.round(screenWidth * 1.0)
  const popupHeight = Math.round(screenHeight * 1.0)
  const popupX = x
  const popupY = y

  console.log(
    `[v0] Screen: ${screenWidth}x${screenHeight}, Popup: ${popupWidth}x${popupHeight} at (${popupX}, ${popupY})`,
  )

  kioskPopup = new BrowserWindow({
    width: popupWidth,
    height: popupHeight,
    x: popupX,
    y: popupY,
    frame: false,
    alwaysOnTop: true,
    fullscreen: false,
    focusable: true,
    type: "toolbar",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      autoplayPolicy: "no-user-gesture-required",
      zoomFactor: 0.7,
    },
  })

  const popup = kioskPopup
  const loadWatchdog = setTimeout(() => {
    logPopup("[OVERLAY_POPUP] load timeout, returning to idle button")
    if (!popup.isDestroyed()) popup.destroy()
  }, POPUP_LOAD_LIMIT)
  loadWatchdog.unref?.()
  popup.once("closed", () => clearTimeout(loadWatchdog))
  popup.webContents.once("did-finish-load", () => clearTimeout(loadWatchdog))

  kioskPopup.webContents.on("did-finish-load", () => {
    if (closingWindows.has(popup)) return
    kioskPopup.webContents.setZoomFactor(0.7)
    kioskPopup.focus()
    keepOnTopAggressive(kioskPopup)
    startTopmostKeeper(kioskPopup)
  })

  kioskPopup.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [
          "default-src 'self'; " +
          "script-src 'self' 'unsafe-inline' 'unsafe-eval'; " +
          "style-src 'self' 'unsafe-inline'; " +
          "img-src 'self' data: https: blob:; " +
          "font-src 'self' data:; " +
          "connect-src 'self' http://localhost:* https://*; " +
          "media-src 'self' https://jdpd8txarrh2yidl.public.blob.vercel-storage.com https://*.blob.vercel-storage.com blob: data:; " +
          "frame-src 'self';",
        ],
      },
    })
  })

  popupOpenedAt = Date.now()
  const since = () => `+${Date.now() - popupOpenedAt}ms`
  const startUrl = "http://localhost:3000?mode=kiosk&popup=true&direct=reservationConfirm"
  attachRendererRecovery(kioskPopup, { startUrl, onFault: code => logPopup(`[UI_RECOVERY] ${code}`) })

  logPopup(`[OVERLAY_POPUP] loading ${startUrl}`)
  kioskPopup.webContents.on("did-finish-load", () => logPopup(`[OVERLAY_POPUP] page loaded ${since()}`))
  kioskPopup.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) logPopup(`[OVERLAY_POPUP] load failed: ${code} ${description} ${url}`)
  })
  kioskPopup.webContents.on("render-process-gone", (_event, details) => {
    logPopup(`[OVERLAY_POPUP] renderer stopped: ${details.reason}`)
  })
  kioskPopup.webContents.on("console-message", (_event, level, message) => {
    if (level >= 3) logPopup(`[OVERLAY_POPUP] script error: ${String(message).replace(/https?:\/\/\S+/g, "[URL]").slice(0, 300)}`)
    // 흰 화면 구간을 재려고 예약 화면 초기화 완료 시점을 남긴다.
    else if (String(message).startsWith("[v0] Kiosk initialized")) logPopup(`[OVERLAY_POPUP] app ready ${since()}`)
  })
  kioskPopup.loadURL(startUrl).catch(error => logPopup(`[OVERLAY_POPUP] loadURL failed: ${error.message}`))

  // Alt+F4 등 다른 경로의 닫기도 안전한 파기로 돌린다.
  popup.on("close", event => { event.preventDefault(); closeKioskPopup() })
  kioskPopup.on("closed", () => {
    logPopup(`[OVERLAY_POPUP] closed ${since()}`)
    stopTopmostKeeper()
    kioskPopup = null
    if (overlayButton) {
      overlayButton.showInactive()
      overlayButton.webContents.send("kiosk:overlay-idle", true)
      keepOnTopAggressive(overlayButton)
      startTopmostKeeper(overlayButton)
    }
    console.log("[v0] Kiosk popup closed")
  })

  console.log("[v0] Kiosk popup created with lightweight topmost")

  return kioskPopup
}

function isWindowEvent(event, window) {
  return !!window && !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame
}

// IPC 핸들러 등록
console.log("[v0] Registering overlay button IPC handlers")

ipcMain.on("overlay-button-clicked", event => {
  if (!isWindowEvent(event, overlayButton) || !overlayButton.isVisible() || kioskPopup || global.kioskMaintenance) return
  console.log("[v0] IPC: overlay-button-clicked received")

  stopTopmostKeeper()

  if (overlayButton) {
    overlayButton.webContents.send("kiosk:overlay-idle", false)
    overlayButton.hide()
    console.log("[v0] Overlay button hidden")
  }

  createKioskPopup()
})

for (const channel of ["checkin-complete", "close-popup"]) {
  ipcMain.on(channel, event => {
    if (!isWindowEvent(event, kioskPopup)) return
    logPopup(`[OVERLAY_POPUP] ${channel}`)
    closeKioskPopup()
  })
}

// close()를 쓰지 않는다. Electron 28의 close()는 뷰를 먼저 파기해, 그 사이 터치 위치 판정(WM_NCHITTEST)이
// 들어오면 View::GetTransformRelativeTo에서 0xc000041d로 앱 전체가 죽는다(electron/electron#50042와 같은 종류).
// 카리브 '돌아가기' 때 난 충돌이며 2026-12-31 재현했다. 1.3.60의 moveTop 수정으로는 막지 못했고
// 1.3.63까지 close()가 남아 있었다. destroy()로는 같은 조건에서 재현되지 않았다.
function closeKioskPopup() {
  const popup = kioskPopup
  if (!popup || popup.isDestroyed() || closingWindows.has(popup)) return
  closingWindows.add(popup)
  stopTopmostKeeper()
  // 이 함수를 부른 팝업의 IPC 처리가 끝난 다음 파기한다.
  setImmediate(() => { if (!popup.isDestroyed()) popup.destroy() })
}

module.exports = {
  createOverlayButton,
  createKioskPopup,
  destroyOverlayButton,
  readPopupLogUpdate,
  // 닫히는 중인 팝업은 원격 복구·상태 조회 대상으로 내주지 않는다.
  getKioskPopup: () => kioskPopup && !kioskPopup.isDestroyed() && !closingWindows.has(kioskPopup) ? kioskPopup : null,
  isIdleButtonSender: sender => !!overlayButton && !overlayButton.isDestroyed() &&
    overlayButton.isVisible() && !kioskPopup && overlayButton.webContents === sender,
}
