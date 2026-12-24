if (!require("electron").app.isPackaged) {
  require("dotenv").config({ path: require("path").join(__dirname, "..", ".env.local") })
}

const { app, BrowserWindow, ipcMain, Menu } = require("electron")
if (!app.isPackaged) {
  ipcMain.on("kiosk:public-config", (event) => { event.returnValue = null })
}
const { spawn } = require("child_process")
const http = require("http")
const { allowLocalRequest } = require("./local-http-policy")
const path = require("path")
const { SerialPort } = require("serialport")
const overlayButtonModule = require("./overlay-button")
const bixolonPrinter = require("./bixolon-printer")
const hardwareBridge = require("./hardware-server-bridge")
const tossFrontBridge = require("./toss-front-bridge")
const { createPaymentRecovery } = require("./payment-recovery")
const { createOperationsReporter, verifyRecoveryCommand } = require("./kiosk-operations")
const { deviceFiles } = require("./device-setup")
const { createDeviceSettings } = require("./device-settings")
const { createSoundGuard } = require("./sound-guard")
const { hardwareProfile, cashBackend, cashPayoutUnit } = require("./cash-device-profile")
const { createCardKeyStore } = require("./card-key-store")
const { createCardKeyService, enabled: cardDispenserEnabled } = require("./card-key-service")
const { createDeviceRecovery, runRemoteReset } = require("./device-recovery")
const { attachRendererRecovery } = require("./renderer-recovery")
const { createCashIncidentDelivery } = require("./cash-incidents")
const { createCashTrace, createCashDiagnostics, responsePacket } = require("./cash-diagnostics")
const { buildSam4sPrintLines, findSam4sPrinter, findWoosimPrinter } = require("./sam4s-receipt")

let mainWindow
let billAcceptorPort = null // Now handled by hardware server bridge
let billDispenserPort = null // Now handled by hardware server bridge
let printerPort = null

let printerConnecting = false
let billAcceptorConnecting = false
let billDispenserConnecting = false
let hardwareServerProcess = null
let nextServer = null
let lastAcceptorCommand = 0
const cashTrace = createCashTrace(path.join(app.getPath('userData'), 'logs'))
const operationsIdentity = () => ({ deviceId: process.env.KIOSK_DEVICE_ID, property: process.env.KIOSK_PROPERTY_ID,
  building: ['property1', 'property3'].includes(process.env.KIOSK_PROPERTY_ID) ? process.env.KIOSK_BUILDING || '' : '', version: app.getVersion() })
let lastPrinterResult = null
let cashBoardInfo = null
let lastOperationsSnapshot = null
const pendingOperations = new Map()
function getOperationsWindow() {
  const window = OVERLAY_MODE ? overlayButtonModule.getKioskPopup() : mainWindow
  return window && !window.isDestroyed() ? window : null
}
function askOperationsRenderer(kind, command) {
  return new Promise((resolve, reject) => {
    const window = getOperationsWindow()
    if (!window) { reject(Error('키오스크 화면이 응답하지 않습니다.')); return }
    const sender = window.webContents, id = require('node:crypto').randomUUID()
    const timer = setTimeout(() => { pendingOperations.delete(id); reject(Error('키오스크 화면 응답을 확인하지 못했습니다.')); }, 10000)
    pendingOperations.set(id, { sender, resolve: value => { clearTimeout(timer); resolve(value) } })
    sender.send('operations:request', { id, kind, command })
  })
}
ipcMain.on('operations:response', (event, input) => {
  const pending = pendingOperations.get(input?.id)
  if (!pending || event.sender !== pending.sender || event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== 'http://localhost:3000') return
  pendingOperations.delete(input.id); pending.resolve(input.result)
})
ipcMain.handle('printer:report-result', (event, input) => {
  if (event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== 'http://localhost:3000' ||
    !['sent', 'failed'].includes(input?.status) || typeof input?.error !== 'string' || typeof input?.roomNumber !== 'string') return
  lastPrinterResult = { status: input.status, error: input.error.slice(0, 500), roomNumber: input.roomNumber.slice(0, 40), at: Date.now() }
  if (input.status === 'failed') deviceRecovery?.fault('printer',
    ['printer_not_installed', 'printer_unavailable', 'printer_failed'].includes(input.error) ? input.error : 'printer_failed')
})
ipcMain.on('device-recovery:fault', (event, key) => {
  try {
    if (event.senderFrame === event.sender.mainFrame && new URL(event.senderFrame.url).origin === 'http://localhost:3000' &&
      ['acceptor', 'dispenser', 'cardTerminal', 'printer', 'cardDispenser'].includes(key)) deviceRecovery?.fault(key)
  } catch { /* Ignore foreign frames. */ }
})

const paymentRecovery = createPaymentRecovery({
  app, safeStorage: require("electron").safeStorage,
  authorizeRemote: (command, raw, memory) => verifyRecoveryCommand(command, raw, operationsIdentity(), Date.now(), undefined, memory),
  isIdle: () => tossFrontBridge.pending.size === 0 && !global.kioskHttpActive &&
    (global.kioskActiveOperations?.() || 1) === 1 && Date.now() - lastAcceptorCommand > 3500,
  setBusy: value => { global.kioskPaymentRecoveryActive = value },
  stopCash: () => new Promise(resolve => {
    if (!hardwareBridge.isConnected) { resolve(false); return }
    let timer, settled = false, unsubscribe = () => {}
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); unsubscribe(); resolve(result) }
    unsubscribe = hardwareBridge.subscribeMessage(message => {
      if (message.type === "acceptor_ok" && Number.isInteger(message.data) && message.data >= 0 && message.data <= 255) finish(true)
      else if (message.type === "acceptor_ng") finish(false)
      else if (message.type === "acceptor_raw") {
        const p = message.packet
        if (Array.isArray(p) && p.length === 5 && p[0] === 0x24 && p[4] === ((p[1] + p[2] + p[3]) & 0xff)) {
          if (p[1] === 0x4f && p[2] === 0x4b) finish(true)
          else if (p[1] === 0x4e && p[2] === 0x47) finish(false)
        }
      }
    })
    timer = setTimeout(() => finish(false), 3000)
    lastAcceptorCommand = Date.now()
    try { if (!hardwareBridge.send({ type: "raw_acceptor", data: [0x24, 0x53, 0x43, 0x1c, 0xb2] })) finish(false) }
    catch { finish(false) }
  }),
})
ipcMain.handle("payment-recovery:authorize", (event, password) => paymentRecovery.authorize(event, password))
ipcMain.handle("payment-recovery:archive", (event, input) => paymentRecovery.archive(event, input))
ipcMain.handle('payment-recovery:archive-remote', (event, input) => paymentRecovery.archive(event, input, 'remote'))
const deliverCashIncidents = createCashIncidentDelivery({ app, safeStorage: require("electron").safeStorage })
ipcMain.handle('payment-recovery:report-change-owed', (event, input) => {
  const result = paymentRecovery.reportChangeOwed(event, input)
  if (result.success) void deliverCashIncidents()
  return result
})
ipcMain.handle("payment-recovery:report-cash", async (event, input) => {
  const result = await paymentRecovery.archive(event, input, true)
  if (result.success) {
    if (result.cashStopped === false) {
      global.kioskCashBlocked = true
      if (deviceRecovery?.hardware.acceptor) deviceRecovery.hardware.acceptor = {
        ...deviceRecovery.hardware.acceptor, state: 'needs_attention', reason: 'acceptor_stop_unconfirmed' }
    }
    await deliverCashIncidents()
    const receipt = path.join(app.getPath('userData'), 'payment-recovery-archive', result.archiveId + '.bin.sent')
    if (!require('node:fs').existsSync(receipt)) return { success: false, error: 'PMS 사고 기록을 확인 중입니다.' }
  }
  return result
})
ipcMain.handle('cash:available', () => !!hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env) && !global.kioskCashBlocked)

const cashDiagnostics = createCashDiagnostics({
  authorize: (event, password) => paymentRecovery.authorize(event, password),
  isIdle: () => !global.kioskPaymentRecoveryActive && !global.kioskMaintenance && !global.kioskHttpActive &&
    tossFrontBridge.pending.size === 0 && (global.kioskActiveOperations?.() || 1) === 1 && Date.now() - lastAcceptorCommand > 8000,
  setBusy: value => { global.kioskPaymentRecoveryActive = value },
  readPayment: event => event.sender.executeJavaScript("localStorage.getItem('kiosk-payment-recovery-v1')"),
  bridge: { get isConnected() { return hardwareBridge.isConnected }, subscribeMessage: hardwareBridge.subscribeMessage,
    send: message => { lastAcceptorCommand = Date.now(); return hardwareBridge.send(message) } },
  trace: cashTrace,
  hardwareInfo: () => ({ cashBackend: cashBackend(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env),
    cashPayoutUnit: cashPayoutUnit(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env), cashBoard: cashBoardInfo }),
})
ipcMain.handle('cash-diagnostics:read', (event, password) => cashDiagnostics.read(event, password))
ipcMain.handle('cash-diagnostics:run', (event, input) => cashDiagnostics.run(event, input))
ipcMain.on('cash-diagnostics:trace', (event, input) => {
  try {
    if (event.senderFrame === event.sender.mainFrame && new URL(event.senderFrame.url).origin === 'http://localhost:3000') cashTrace.write('renderer', input)
  } catch { /* Diagnostics must not interrupt a payment. */ }
})
app.whenReady().then(() => {
  paymentRecovery.retryChangeOwed()
  void deliverCashIncidents()
  setInterval(() => {
    paymentRecovery.retryChangeOwed()
    void deliverCashIncidents()
  }, 30000).unref()
})

tossFrontBridge.on("status", (status) => {
  if (status.configured && !status.authenticated) deviceRecovery?.fault('cardTerminal', 'terminal_unavailable')
  else if (status.authenticated) deviceRecovery?.ready('cardTerminal')
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("toss-front:status", status)
  }
})

const registeredDevice = app.isPackaged ? deviceFiles(app, require("electron").safeStorage) : null
const deviceSettings = createDeviceSettings({
  enabled: () => app.isPackaged,
  authorize: (event, password) => paymentRecovery.authorize(event, password),
  readConfig: () => registeredDevice.read(),
  writeConfig: config => registeredDevice.write(config),
  listPorts: () => SerialPort.list(),
  listPrinters: event => event.sender.getPrintersAsync(),
  isIdle: () => !paymentDeviceRecoveryBlocked && !global.kioskMaintenance && !global.kioskPaymentRecoveryActive &&
    !global.kioskHttpActive && !global.kioskDeviceRecoveryActive && !global.kioskCardBusy &&
    !cardKey.needsRecovery() && !cardKey.isBusy() && tossFrontBridge.pending.size === 0 &&
    (global.kioskActiveOperations?.() || 1) === 1 && Date.now() - lastAcceptorCommand > 8000,
  restart: () => {
    global.kioskMaintenance = true
    global.kioskPaymentRecoveryActive = true
    setTimeout(async () => {
      try { await global.shutdownKiosk(); app.relaunch(); app.quit() }
      catch (error) {
        console.error('[DEVICE_SETTINGS] Restart failed; saved settings apply on next launch:', error)
        global.kioskPaymentRecoveryActive = false
        global.kioskMaintenance = false
      }
    }, 100)
  },
})
ipcMain.handle("device-settings:read", (event, password) => deviceSettings.read(event, password))
ipcMain.handle("device-settings:save", (event, input) => {
  const result = deviceSettings.save(event, input)
  if (result.success && input.values.soundVolume) {
    process.env.KIOSK_SOUND_VOLUME = input.values.soundVolume
    soundGuard.ensure()
  }
  return result
})

process.env.CARD_BRIDGE_TOKEN = require('node:crypto').randomBytes(32).toString('hex')
let cardRendererIdle = false
// Unknown until PaymentProvider reads the journal; retain this guard when its renderer dies.
let paymentDeviceRecoveryBlocked = true
let deviceRecovery
const deviceCommandsIdle = () => !paymentDeviceRecoveryBlocked && !global.kioskMaintenance && !global.kioskPaymentRecoveryActive && !global.kioskHttpActive &&
  tossFrontBridge.pending.size === 0 && !cardKey.isBusy() && (global.kioskActiveOperations?.() || 0) === 0 && Date.now() - lastAcceptorCommand > 8000
const cardAutoIdle = () => (OVERLAY_MODE ? !getOperationsWindow() : cardRendererIdle && getOperationsWindow()) && deviceCommandsIdle()
const canRestartServer = () => deviceCommandsIdle() && !global.kioskCardBusy && !cardKey.status().recoveryRequired &&
  !['card_present', 'moving'].includes(cardKey.status().reason)
ipcMain.on('payment-recovery:device-blocked', (event, blocked) => {
  event.returnValue = false
  try {
    if (event.sender !== getOperationsWindow()?.webContents || event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== 'http://localhost:3000' || typeof blocked !== 'boolean') return
    paymentDeviceRecoveryBlocked = blocked
    event.returnValue = !global.kioskDeviceRecoveryActive
  } catch { /* An unverified frame cannot release the transaction guard. */ }
})
const cardStore = createCardKeyStore({ directory: path.join(app.getPath('userData'), 'card-keys'), safeStorage: require('electron').safeStorage })
const cardKey = createCardKeyService({
  env: process.env, token: process.env.CARD_BRIDGE_TOKEN, bridge: hardwareBridge,
  store: cardStore,
  authorize: (event, password) => paymentRecovery.authorize(event, password),
  isIdle: () => !global.kioskMaintenance && !global.kioskPaymentRecoveryActive && !global.kioskHttpActive &&
    !global.kioskDeviceRecoveryActive && tossFrontBridge.pending.size === 0 && (global.kioskActiveOperations?.() || 1) === 1 && Date.now() - lastAcceptorCommand > 8000,
  isAutoIdle: cardAutoIdle, onStatus: status => {
    if (status.state === 'needs_attention') deviceRecovery?.fault('cardDispenser', status.reason)
    else if (status.state === 'ok' && hardwareBridge.isConnected) deviceRecovery?.ready('cardDispenser')
  },
  setBusy: value => { global.kioskCardBusy = value },
})
ipcMain.on('card-key:idle', (event, value) => {
  try {
    if (event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== 'http://localhost:3000') return
    cardRendererIdle = value === true
  } catch { /* Wait for a valid local renderer. */ }
})
app.whenReady().then(() => {
  cardKey.initialize()
  global.kioskCardBusy = cardKey.needsRecovery()
})
ipcMain.handle('card-key:available', event => cardKey.available(event))
ipcMain.handle('card-key:run', (event, command, input) => cardKey.run(event, command, input))
ipcMain.handle('card-key:checkin-required', event => cardKey.checkInRequired(event))
ipcMain.handle('card-key:ready', (event, room, reservationId) => global.kioskDeviceRecoveryActive ? { success: false, reason: 'busy' } : cardKey.run(event, 'ready', { room, reservationId }))
ipcMain.handle('card-key:issue-checkin', (event, ticket) => global.kioskDeviceRecoveryActive ? { success: false, reason: 'busy' } : cardKey.run(event, 'checkin_issue', { ticket }))
ipcMain.handle('card-key:issue-remote', (event, envelope) => global.kioskDeviceRecoveryActive ? { success: false, reason: 'busy' } : cardKey.run(event, 'remote_issue', { envelope }))

const OVERLAY_MODE = process.env.OVERLAY_MODE === "true"
const KIOSK_PROPERTY_ID = process.env.KIOSK_PROPERTY_ID || "property3"
const KIOSK_START_LOCATION = (['property1', 'property3'].includes(KIOSK_PROPERTY_ID) && process.env.KIOSK_BUILDING) || process.env.KIOSK_START_LOCATION || ""
if (!hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env)) {
  console.error('[HARDWARE] Invalid KIOSK_HARDWARE; cash, printer and card devices disabled')
}
let bridgeDevices = []
// An unconfigured development PC falls back to property3; leave its volume alone.
const soundGuard = createSoundGuard({ property: process.env.KIOSK_PROPERTY_ID, env: process.env, bridge: hardwareBridge })
ipcMain.on('sound:ensure', event => {
  try {
    if (event.senderFrame === event.sender.mainFrame && new URL(event.senderFrame.url).origin === 'http://localhost:3000') soundGuard.ensure()
  } catch { /* Ignore foreign frames. */ }
})
setInterval(() => soundGuard.ensure(), 30000).unref()
const KIOSK_WINDOW_MODE = process.env.KIOSK_WINDOW_MODE === "true"
const isDev = !app.isPackaged && process.env.NODE_ENV !== "production"
const useKioskChrome = KIOSK_WINDOW_MODE || !isDev

if (isDev) {
  console.log(`[v0] Starting in ${OVERLAY_MODE ? "OVERLAY" : "FULLSCREEN"} mode for ${KIOSK_PROPERTY_ID}`)
}

// CONFIG for hardware devices now managed by hardware server

function getAppDir() {
  return app.isPackaged ? path.join(process.resourcesPath, "app") : path.join(__dirname, "..")
}

function getKioskStartUrl(baseUrl) {
  if (!KIOSK_START_LOCATION) {
    return baseUrl
  }

  const normalizedLocation = KIOSK_START_LOCATION.toUpperCase()
  return `${baseUrl.replace(/\/$/, "")}/kiosk/${encodeURIComponent(normalizedLocation)}`
}

async function startNextServer() {
  if (!app.isPackaged || nextServer) {
    return
  }

  const appDir = getAppDir()
  console.log("[NEXT_SERVER] Starting packaged Next server from:", appDir)

  const next = require("next")
  const nextApp = next({
    dev: false,
    dir: appDir,
    hostname: "localhost",
    port: 3000,
  })
  const handle = nextApp.getRequestHandler()

  await nextApp.prepare()

  nextServer = http.createServer((req, res) => {
    if (!allowLocalRequest(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("허용되지 않은 키오스크 요청입니다.")
      return
    }
    if (global.kioskMaintenance) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("키오스크 프로그램을 업데이트하고 있습니다.")
      return
    }
    if (global.kioskPaymentRecoveryActive && !["GET", "HEAD"].includes(req.method)) {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" })
      res.end(JSON.stringify({ error: "관리자 결제 복구 중입니다. 잠시 후 다시 확인해주세요." }))
      return
    }
    global.kioskHttpActive = (global.kioskHttpActive || 0) + 1
    let finished = false
    const release = () => {
      if (!finished) { finished = true; global.kioskHttpActive-- }
    }
    res.once("finish", release)
    res.once("close", release)
    handle(req, res)
  })

  await new Promise((resolve, reject) => {
    nextServer.once("error", (error) => {
      if (error && error.code === "EADDRINUSE") {
        console.error("[NEXT_SERVER] Port 3000 is in use; refusing an unknown or old kiosk server")
        nextServer = null
        reject(new Error("기존 키오스크 프로그램이 실행 중입니다. 기존 프로그램을 정상 종료한 뒤 다시 실행해 주세요."))
        return
      }
      reject(error)
    })
    nextServer.listen(3000, "localhost", () => {
      nextServer.off("error", reject)
      console.log("[NEXT_SERVER] Listening on http://localhost:3000")
      resolve()
    })
  })
}

function getHardwareServerDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "hardware")
    : path.join(__dirname, "..", "hardware_server")
}

function startHardwareServer() {
  if (hardwareServerProcess && !hardwareServerProcess.killed) {
    return
  }

  const hardwareServerDir = getHardwareServerDir()
  const mainPy = path.join(hardwareServerDir, app.isPackaged ? "KioskHardware.exe" : "main.py")

  if (!require("fs").existsSync(mainPy)) {
    console.error("[HARDWARE_SERVER] main.py not found:", mainPy)
    return
  }

  console.log("[HARDWARE_SERVER] Starting:", mainPy)

  hardwareServerProcess = spawn(app.isPackaged ? mainPy : "python", app.isPackaged ? [] : ["-u", mainPy], {
    cwd: hardwareServerDir,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  cashTrace.capture(hardwareServerProcess.stdout)
  cashTrace.capture(hardwareServerProcess.stderr)
  if (isDev) {
    hardwareServerProcess.stdout.on('data', data => process.stdout.write(data))
    hardwareServerProcess.stderr.on('data', data => process.stderr.write(data))
  }

  hardwareServerProcess.on("exit", (code) => {
    console.log("[HARDWARE_SERVER] Exited:", code)
    hardwareServerProcess = null
  })

  hardwareServerProcess.on("error", (error) => {
    console.error("[HARDWARE_SERVER] Failed to start:", error)
  })
}

const PRINTER_CONFIG = {
  path: process.env.PRINTER_PATH || "COM2",
  baudRate: Number.parseInt(process.env.PRINTER_BAUD_RATE) || 115200, // Changed from 9600 to 115200 (working version setting)
  dataBits: Number.parseInt(process.env.PRINTER_DATA_BITS) || 8,
  stopBits: Number.parseInt(process.env.PRINTER_STOP_BITS) || 1,
  parity: process.env.PRINTER_PARITY || "none",
  model: process.env.PRINTER_MODEL || "BK3-3",
  rtscts: false, // Disabled hardware flow control (not needed for RS232)
  xon: false,
  xoff: false,
  xany: false,
}

const BIXOLON_VID = "0419" // BIXOLON vendor ID
const BK3_PID = "2011" // BK3-3 product ID

function createWindow() {
  if (!OVERLAY_MODE) {
    mainWindow = new BrowserWindow({
      width: 1920,
      height: 1080,
      fullscreen: true,
      kiosk: useKioskChrome,
      frame: !useKioskChrome,
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        nodeIntegration: false,
        contextIsolation: true,
        devTools: isDev && !KIOSK_WINDOW_MODE,
        autoplayPolicy: "no-user-gesture-required",
      },
    })

    if (useKioskChrome) {
      Menu.setApplicationMenu(null)
      mainWindow.setMenuBarVisibility(false)
    }

    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      let isLocalApp = false
      try {
        const hostname = new URL(details.url).hostname
        isLocalApp = hostname === "localhost" || hostname === "127.0.0.1"
      } catch {
        isLocalApp = false
      }

      if (!isLocalApp) {
        callback({ responseHeaders: details.responseHeaders })
        return
      }

      callback({
        responseHeaders: {
          ...details.responseHeaders,
          "Content-Security-Policy": [
            "default-src 'self'; " +
            "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://*.firebasedatabase.app https://*.firebaseio.com; " +
            "style-src 'self' 'unsafe-inline'; " +
            "img-src 'self' data: https: blob:; " +
            "font-src 'self' data:; " +
            "connect-src 'self' http://localhost:* https://* wss://*; " +
            "media-src 'self' https://jdpd8txarrh2yidl.public.blob.vercel-storage.com https://*.blob.vercel-storage.com blob: data:; " +
            "frame-src 'self';",
          ],
        },
      })
    })

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("https://pay.toss.im/") || url.startsWith("https://toss.im/")) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 520,
            height: 760,
            parent: mainWindow,
            modal: true,
            autoHideMenuBar: true,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
            },
          },
        }
      }
      return { action: "deny" }
    })

    const startUrl = getKioskStartUrl("http://localhost:3000") + "?mode=kiosk&home=true"
    attachRendererRecovery(mainWindow, { startUrl })

    if (isDev) {
      console.log("[v0] Loading URL:", startUrl)
    }

    mainWindow.loadURL(startUrl)

    mainWindow.once("ready-to-show", () => {
      mainWindow.show()
    })

    mainWindow.webContents.on("did-finish-load", () => {
      if (app.isPackaged) return // supplied synchronously by preload before React starts
      mainWindow.webContents.executeJavaScript(`
        window.__KIOSK_PROPERTY_ID__ = "${KIOSK_PROPERTY_ID}";
        window.__OVERLAY_MODE__ = ${OVERLAY_MODE};
        console.log("[v0] 🔧 Injected KIOSK_PROPERTY_ID:", "${KIOSK_PROPERTY_ID}");
      `)
    })

    setTimeout(() => {
      startHardwareServer()
      tossFrontBridge.reconnect()

      // Hardware Server Bridge initialization
      hardwareBridge.onStatus((status) => {
        if (status.connected) {
          deviceRecovery?.reconnected(bridgeDevices)
          const cardStatus = cardKey.status()
          if (deviceRecovery?.hardware.cardDispenser?.state === 'ok' && cardStatus.state === 'needs_attention')
            deviceRecovery.fault('cardDispenser', cardStatus.reason)
        } else for (const key of bridgeDevices) deviceRecovery?.fault(key, 'bridge_disconnected')
        cashTrace.write('bridge', { event: status.connected ? 'connected' : 'disconnected' })
        if (mainWindow && mainWindow.webContents) {
          mainWindow.webContents.send("bill-acceptor-status", { connected: status.connected })
          mainWindow.webContents.send("bill-dispenser-status", { connected: status.connected })
        }
      })

      hardwareBridge.onMessage((msg) => {
        if (msg.type === 'cash_board_info') {
          cashBoardInfo = msg
          cashTrace.write('bridge', { ...msg, event: 'board_info' })
        }
        const cashPacket = responsePacket(msg)
        if (cashPacket) cashTrace.write('bridge', { event: 'receive', bytes: cashPacket })
        if (!mainWindow || !mainWindow.webContents) return

        if (msg.type === "acceptor_event") {
          // Reconstruct Event packet: $ E S [event] [check]
          const event = msg.event
          const check = (0x45 + 0x53 + event) & 0xFF
          mainWindow.webContents.send("bill-acceptor-data", { data: [0x24, 0x45, 0x53, event, check] })
        } else if (msg.type === "acceptor_bill_data") {
          // Reconstruct Bill Data packet: $ g b [value] [check]
          const value = msg.value
          const check = (0x67 + 0x62 + value) & 0xFF
          mainWindow.webContents.send("bill-acceptor-data", { data: [0x24, 0x67, 0x62, value, check] })
        } else if (msg.type === "dispenser_data") {
          mainWindow.webContents.send("bill-dispenser-data", { data: msg.data })
        } else if (msg.type === "acceptor_raw") {
          mainWindow.webContents.send("bill-acceptor-data", { data: msg.packet })
        } else if (msg.type === "acceptor_ok") {
          // Reconstruct OK packet: $ O K [data] [check]
          // $ = 0x24, O = 0x4F, K = 0x4B
          const data = msg.data
          const check = (0x4F + 0x4B + data) & 0xFF
          mainWindow.webContents.send("bill-acceptor-data", { data: [0x24, 0x4F, 0x4B, data, check] })
        } else if (msg.type === "acceptor_ng") {
          // Reconstruct NG packet: $ N G [data] [check]
          // $ = 0x24, N = 0x4E, G = 0x47
          const data = msg.data
          const check = (0x4E + 0x47 + data) & 0xFF
          mainWindow.webContents.send("bill-acceptor-data", { data: [0x24, 0x4E, 0x47, data, check] })
        }
      })

      setTimeout(() => {
        hardwareBridge.connect()
      }, 3000)
      // connectPrinter() // Disabled: Printer is now managed by hardware_server
    }, 2000)
  } else {
    if (isDev) {
      console.log("[v0] Creating overlay button for Property1/2")
    }
    startHardwareServer()
    hardwareBridge.connect()
    overlayButtonModule.createOverlayButton()
  }
}

async function detectPrinterPort() {
  try {
    const ports = await SerialPort.list()

    // First, try to find BIXOLON BK3-3 by VID/PID
    const bixolonPort = ports.find(
      (port) =>
        port.vendorId?.toLowerCase() === BIXOLON_VID.toLowerCase() &&
        port.productId?.toLowerCase() === BK3_PID.toLowerCase(),
    )

    if (bixolonPort) {
      if (isDev) {
        console.log("[PRINTER] Detected BIXOLON BK3-3 at:", bixolonPort.path)
        console.log("[PRINTER] VID:", bixolonPort.vendorId, "PID:", bixolonPort.productId)
      }
      return {
        path: bixolonPort.path,
        model: "BK3-3",
        vendorId: bixolonPort.vendorId,
        productId: bixolonPort.productId,
      }
    }

    // Fallback to configured COM port with manual model setting
    if (isDev) {
      console.log("[PRINTER] Using configured port:", PRINTER_CONFIG.path)
      console.log("[PRINTER] Using configured model:", PRINTER_CONFIG.model)
    }
    return {
      path: PRINTER_CONFIG.path,
      model: PRINTER_CONFIG.model,
    }
  } catch (error) {
    if (isDev) {
      console.error("[PRINTER] Failed to detect printer:", error)
    }
    return {
      path: PRINTER_CONFIG.path,
      model: PRINTER_CONFIG.model,
    }
  }
}

// Printer connection logic remains

async function connectPrinter() {
  if (hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env) !== 'oneplus') return
  if (printerConnecting) {
    if (isDev) {
      console.log("[PRINTER] Connection attempt already in progress, waiting...")
    }
    return
  }

  if (printerPort && printerPort.isOpen) {
    if (isDev) {
      console.log("[PRINTER] Already connected and port is open")
    }
    return
  }

  printerConnecting = true

  try {
    if (printerPort && printerPort.isOpen) {
      await new Promise((resolve) => {
        printerPort.close((err) => {
          if (err && isDev) {
            console.error("[PRINTER] Error closing port:", err.message)
          }
          resolve()
        })
      })
      await new Promise((resolve) => setTimeout(resolve, 500))
    }

    const detectedPrinter = await detectPrinterPort()
    const printerPath = detectedPrinter.path

    if (isDev) {
      console.log(`[PRINTER] Attempting to connect to ${printerPath}...`)
      if (detectedPrinter.model === "BK3-3") {
        console.log(
          `[PRINTER] Detected model: BK3-3 (VID: ${detectedPrinter.vendorId}, PID: ${detectedPrinter.productId})`,
        )
      }
      console.log(`[PRINTER] Config:`, {
        baudRate: PRINTER_CONFIG.baudRate,
        dataBits: PRINTER_CONFIG.dataBits,
        stopBits: PRINTER_CONFIG.stopBits,
        parity: PRINTER_CONFIG.parity,
        flowControl: "RTS/CTS",
      })
    }

    printerPort = new SerialPort({
      path: printerPath,
      baudRate: PRINTER_CONFIG.baudRate,
      dataBits: PRINTER_CONFIG.dataBits,
      stopBits: PRINTER_CONFIG.stopBits,
      parity: PRINTER_CONFIG.parity,
      rtscts: PRINTER_CONFIG.rtscts,
      xon: PRINTER_CONFIG.xon,
      xoff: PRINTER_CONFIG.xoff,
      xany: PRINTER_CONFIG.xany,
      autoOpen: false,
    })

    let errorBeforeClose = null

    printerPort.on("error", (err) => {
      errorBeforeClose = err
      if (isDev) {
        console.error("[PRINTER] ❌ Error event:", err.message)
        console.error("[PRINTER] Error code:", err.code || "N/A")
        console.error("[PRINTER] Error stack:", err.stack)
      }
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send("printer-status", {
          connected: false,
          error: err.message,
        })
      }
    })

    printerPort.on("close", (hadError) => {
      if (isDev) {
        console.log("[PRINTER] 🔌 Connection closed")
        console.log("[PRINTER] Close event details:")
        console.log("  - Had error flag:", hadError)
        console.log("  - Error before close:", errorBeforeClose ? errorBeforeClose.message : "None")
        console.log("  - Port was open:", printerPort ? "Yes" : "No")

        if (!errorBeforeClose && !hadError) {
          console.log("[PRINTER] ⚠️  Port closed without error - possible causes:")
          console.log("  1. Hardware disconnected (cable unplugged)")
          console.log("  2. Printer powered off")
          console.log("  3. Wrong serial port settings (baud rate, parity, etc.)")
          console.log("  4. Printer doesn't support these settings")
        }
      }

      errorBeforeClose = null

      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send("printer-status", {
          connected: false,
        })
      }
      setTimeout(connectPrinter, 5000)
    })

    printerPort.on("data", (data) => {
      if (isDev) {
        console.log("[PRINTER] Received response from printer:")
        console.log("[PRINTER] Raw bytes:", Array.from(data))
        console.log(
          "[PRINTER] Hex:",
          Array.from(data)
            .map((b) => b.toString(16).padStart(2, "0"))
            .join(" "),
        )
        console.log("[PRINTER] ASCII:", data.toString("ascii").replace(/[^\x20-\x7E]/g, "."))
      }
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send("printer-data", {
          data: Array.from(data),
          timestamp: new Date().toISOString(),
        })
      }
    })

    printerPort.open((err) => {
      printerConnecting = false

      if (err) {
        if (isDev) {
          console.error("[PRINTER] Failed to connect:", err.message)
          if (err.message.includes("Access denied")) {
            console.log("[PRINTER] Port may still be in use. Will retry in 10 seconds...")
          }
        }
        if (mainWindow && mainWindow.webContents) {
          mainWindow.webContents.send("printer-status", {
            connected: false,
            error: err.message,
          })
        }
        setTimeout(connectPrinter, 10000)
        return
      }

      if (isDev) {
        console.log(`[PRINTER] Successfully connected to ${printerPath}`)
        console.log(
          `[PRINTER] Status update: {connected: true, port: "${printerPath}", model: "${detectedPrinter.model}"}`,
        )
      }

      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send("printer-status", {
          connected: true,
          port: printerPath,
          model: detectedPrinter.model,
          vendorId: detectedPrinter.vendorId,
          productId: detectedPrinter.productId,
        })
      }
    })
  } catch (error) {
    printerConnecting = false
    if (isDev) {
      console.error("[PRINTER] Initialization failed:", error)
    }
    setTimeout(connectPrinter, 10000)
  }
}

ipcMain.handle("send-to-bill-acceptor", async (event, command) => {
  if (global.kioskDeviceRecoveryActive) return { success: false }
  lastAcceptorCommand = Date.now()
  cashTrace.write('bridge', { event: 'send', bytes: Array.from(command) })
  const success = hardwareBridge.send({ type: "raw_acceptor", data: Array.from(command) })
  return { success }
})

ipcMain.handle("send-to-bill-dispenser", async (event, command) => {
  if (global.kioskDeviceRecoveryActive) return { success: false }
  const success = hardwareBridge.send({ type: "raw_dispenser", data: Array.from(command) })
  return { success }
})

ipcMain.handle("list-serial-ports", async () => {
  try {
    const ports = await SerialPort.list()
    if (isDev) {
      console.log("[PRINTER] Available serial ports:")
      ports.forEach((port) => {
        console.log(`  - ${port.path}`)
        console.log(`    Manufacturer: ${port.manufacturer || "N/A"}`)
        console.log(`    VID: ${port.vendorId || "N/A"}, PID: ${port.productId || "N/A"}`)
      })
    }
    return { success: true, ports }
  } catch (error) {
    return { success: false, error: error.message }
  }
})

ipcMain.handle("reconnect-bill-acceptor", async () => {
  startHardwareServer()
  hardwareBridge.connect()
  return { success: true }
})

ipcMain.handle("reconnect-bill-dispenser", async () => {
  startHardwareServer()
  hardwareBridge.connect()
  return { success: true }
})

ipcMain.handle("get-property-id", async () => {
  return KIOSK_PROPERTY_ID
})

ipcMain.handle("get-overlay-mode", async () => {
  return OVERLAY_MODE
})

ipcMain.handle("toss-front:get-status", async () => tossFrontBridge.status)

ipcMain.handle("toss-front:reconnect", async () => {
  tossFrontBridge.reconnect()
  return tossFrontBridge.status
})

ipcMain.handle("toss-front:scan-reservation-qr", async () => {
  try {
    const value = await tossFrontBridge.requestQrScan()
    return { success: true, value }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle("toss-front:request-payment", async (_event, payload) => {
  if (global.kioskDeviceRecoveryActive) return { success: false, notApproved: true, error: '장비 연결을 확인하고 있습니다.' }
  try {
    const payment = await tossFrontBridge.requestPayment(payload)
    return { success: true, payment }
  } catch (error) {
    return { success: false, notApproved: error?.code === "PAYMENT_NOT_APPROVED", error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle("toss-front:recover-payment", async (_event, payload) => {
  try {
    const payment = await tossFrontBridge.recoverPayment(payload)
    return { success: true, payment }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle("toss-front:cancel-payment", async (_event, payment) => {
  try {
    const cancel = await tossFrontBridge.cancelPayment(payment)
    return { success: true, cancel }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle("send-to-printer", async (event, data) => {
  // Legacy handler (keep for now or redirect?)
  // For consistency with hardware server, we might want to use that instead.
  // But let's just add the new ones for now.
  return { success: hardwareBridge.send({ type: "printer_raw", data: Array.from(Buffer.from(data)) }) }
})

// New handlers for Hardware Server Printer
ipcMain.handle("print-to-bixolon", async (event, text, options = {}) => {
  return hardwareBridge.send({
    type: "printer_print",
    text,
    alignment: options.alignment,
    attribute: options.attribute,
    text_size: options.textSize,
    code_page: options.codePage,
  })
})

ipcMain.handle("cut-bixolon-paper", async () => {
  return hardwareBridge.send({ type: "printer_cut" })
})

ipcMain.handle("send-raw-to-bixolon", async (event, data) => {
  return hardwareBridge.send({ type: "printer_raw", data })
})

function printSam4sWithWindows(printerName, lines, backend = 'sam4s') {
  const powershell = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe"
  const script = path.join(__dirname, backend === 'woosim' ? "woosim-print.ps1" : "sam4s-print.ps1")
  const payload = Buffer.from(JSON.stringify(lines), "utf8").toString("base64")

  return new Promise((resolve, reject) => {
    const child = spawn(
      powershell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-PrinterName", printerName],
      { windowsHide: true },
    )
    let stdout = ""
    let stderr = ""
    let settled = false
    let timeout

    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (error) reject(error)
      else resolve(stdout.trim())
    }

    child.stdout.on("data", (data) => { stdout += data.toString() })
    child.stderr.on("data", (data) => { stderr += data.toString() })
    child.on("error", finish)
    child.on("close", (code) => {
      finish(code === 0 ? null : new Error(stderr.trim() || stdout.trim() || `Windows 인쇄 프로세스가 ${code} 코드로 종료되었습니다.`))
    })
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") finish(error)
    })
    child.stdin.end(payload)
    timeout = setTimeout(() => {
      child.kill()
      finish(new Error("Windows 인쇄가 30초 안에 완료되지 않았습니다."))
    }, 30_000)
  })
}

const usesWoosim = () => hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env) === 'beach-b'
const usesSam4s = () => hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env) === 'camp'

function printerFailure(reason, roomNumber = '') {
  lastPrinterResult = { status: 'failed', error: reason, roomNumber: String(roomNumber).slice(0, 40), at: Date.now() }
  deviceRecovery?.fault('printer', reason)
  return { success: false, error: reason }
}

ipcMain.handle("receipt-printer-status", async (event) => {
  if (!hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env)) return { backend: 'disabled', connected: false, error: 'invalid_hardware_profile' }
  if (!usesSam4s() && !usesWoosim()) return { backend: "bixolon" }
  const backend = usesWoosim() ? "woosim" : "sam4s"
  try {
    const printers = await event.sender.getPrintersAsync()
    const printer = usesWoosim()
      ? findWoosimPrinter(printers, process.env.WOOSIM_PRINTER_NAME || "")
      : findSam4sPrinter(printers, process.env.SAM4S_PRINTER_NAME || "")
    return { backend, connected: !!printer, ...(printer ? { error: '' } : printerFailure('printer_not_installed')) }
  } catch (error) {
    console.error('[PRINTER] Status failed:', error)
    return { backend, connected: false, ...printerFailure('printer_unavailable') }
  }
})

ipcMain.handle("print-to-woosim", async (event, receipt) => {
  if (!usesWoosim()) return { success: false, error: "WOOSIM 장비 구성에서만 사용할 수 있습니다." }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return { success: false, error: "영수증 데이터가 올바르지 않습니다." }
  const roomBuilding = String(receipt.roomNumber || '').trim().toUpperCase().match(/^([A-D])[\s-]?\d{3}$/)?.[1]
  const buildings = KIOSK_PROPERTY_ID === 'property1' ? ['C', 'D'] : KIOSK_PROPERTY_ID === 'property3' ? ['A', 'B'] : []
  if (!buildings.includes(roomBuilding) || process.env.KIOSK_BUILDING && roomBuilding !== process.env.KIOSK_BUILDING) {
    return { success: false, error: `${process.env.KIOSK_BUILDING || buildings.join('·')}동 객실 영수증만 출력할 수 있습니다.` }
  }
  try {
    const lines = buildSam4sPrintLines(receipt)
    if (!lines.length || Buffer.byteLength(JSON.stringify(lines), "utf8") > 100_000) throw new Error("영수증 내용이 올바르지 않습니다.")
    const printers = await event.sender.getPrintersAsync()
    const printer = findWoosimPrinter(printers, process.env.WOOSIM_PRINTER_NAME || "")
    if (!printer) return printerFailure('printer_not_installed', receipt.roomNumber)
    await printSam4sWithWindows(printer.name, lines, 'woosim')
    return { success: true, printer: printer.displayName || printer.name }
  } catch (error) {
    console.error("[WOOSIM] Print failed:", error)
    return printerFailure('printer_failed', receipt.roomNumber)
  }
})

ipcMain.handle("print-to-sam4s", async (event, receipt) => {
  if (!usesSam4s()) {
    return { success: false, error: "SAM4S 인쇄는 camp 장비 구성에서만 사용할 수 있습니다." }
  }

  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { success: false, error: "인쇄할 SAM4S 영수증 데이터가 올바르지 않습니다." }
  }

  try {
    const lines = buildSam4sPrintLines(receipt)
    const payloadSize = Buffer.byteLength(JSON.stringify(lines), "utf8")
    if (!lines.length || payloadSize > 100_000) throw new Error("SAM4S 영수증 내용이 올바르지 않습니다.")

    console.log(`[SAM4S] Native Windows print requested (${lines.length} lines, ${payloadSize} bytes)`)
    const printers = await event.sender.getPrintersAsync()
    const printer = findSam4sPrinter(printers, process.env.SAM4S_PRINTER_NAME || "")
    if (!printer) {
      return printerFailure('printer_not_installed', receipt.roomNumber)
    }
    const printerLabel = printer.displayName || printer.name
    const output = await printSam4sWithWindows(printer.name, lines)
    console.log(`[SAM4S] Native Windows print sent to ${printerLabel}: ${output || "OK"}`)
    return { success: true, printer: printerLabel }
  } catch (error) {
    console.error("[SAM4S] Print failed:", error)
    return printerFailure('printer_failed', receipt.roomNumber)
  }
})

ipcMain.handle("reconnect-printer", async () => {
  await connectPrinter()
  return {
    success: printerPort && printerPort.isOpen,
    port: printerPort && printerPort.isOpen ? PRINTER_CONFIG.path : null,
  }
})

ipcMain.handle("get-hardware-status", async () => {
  return {
    connected: !!hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env) && hardwareBridge.isConnected,
    cashBackend: cashBackend(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env),
    cashPayoutUnit: cashPayoutUnit(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env),
    cashBoard: cashBoardInfo,
  }
})

ipcMain.handle("disconnect-printer", async () => {
  try {
    if (printerPort && printerPort.isOpen) {
      printerPort.close()
      if (isDev) {
        console.log("[PRINTER] Disconnected by user request")
      }
    }
    return { success: true }
  } catch (error) {
    return { success: false, error: error.message }
  }
})

ipcMain.handle("get-printer-status", async () => {
  const isConnected = printerPort && printerPort.isOpen
  const detectedPrinter = await detectPrinterPort()

  return {
    connected: isConnected,
    port: isConnected ? detectedPrinter.path : null,
    model: detectedPrinter.model,
    vendorId: detectedPrinter.vendorId,
    productId: detectedPrinter.productId,
  }
})

ipcMain.handle("connect-printer", async () => {
  await connectPrinter()
  return {
    success: printerPort && printerPort.isOpen,
    port: printerPort && printerPort.isOpen ? PRINTER_CONFIG.path : null,
  }
})

ipcMain.handle("query-printer-status", async () => {
  if (!printerPort || !printerPort.isOpen) {
    return { success: false, error: "프린터가 연결되지 않았습니다" }
  }

  try {
    // DLE EOT n - Real-time status transmission
    // DLE = 0x10, EOT = 0x04, n = 1 (printer status)
    const statusQuery = Buffer.from([0x10, 0x04, 0x01])

    if (isDev) {
      console.log("[PRINTER] Sending real-time status query: DLE EOT 1")
      console.log("[PRINTER] Hex: 10 04 01")
    }

    await new Promise((resolve, reject) => {
      printerPort.write(statusQuery, (err) => {
        if (err) {
          if (isDev) {
            console.error("[PRINTER] Status query write error:", err.message)
          }
          reject(err)
        } else {
          if (isDev) {
            console.log("[PRINTER] Status query sent successfully")
            console.log("[PRINTER] Waiting for printer response...")
          }
          resolve()
        }
      })
    })

    return { success: true }
  } catch (error) {
    if (isDev) {
      console.error("[PRINTER] Status query exception:", error.message)
    }
    return { success: false, error: error.message }
  }
})

ipcMain.handle("printer:list-ports", async () => {
  try {
    const ports = await SerialPort.list()
    if (isDev) {
      console.log("[PRINTER] 📋 Available serial ports:")
      ports.forEach((port) => {
        console.log(`  - ${port.path}`)
        if (port.manufacturer) console.log(`    Manufacturer: ${port.manufacturer}`)
        if (port.vendorId) console.log(`    VID: ${port.vendorId}, PID: ${port.productId}`)
      })
    }
    return { success: true, ports }
  } catch (error) {
    if (isDev) {
      console.error("[PRINTER] ❌ Failed to list ports:", error.message)
    }
    return { success: false, error: error.message }
  }
})

ipcMain.handle("printer:connect", async (event, portPath) => {
  try {
    // Close existing connection if any
    if (printerPort && printerPort.isOpen) {
      await new Promise((resolve) => {
        printerPort.close(() => resolve())
      })
      await new Promise((resolve) => setTimeout(resolve, 500))
    }

    if (isDev) {
      console.log(`[PRINTER] 🔌 Connecting to ${portPath}...`)
    }

    printerPort = new SerialPort({
      path: portPath,
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      autoOpen: false,
    })

    await new Promise((resolve, reject) => {
      printerPort.open((err) => {
        if (err) reject(err)
        else resolve()
      })
    })

    if (isDev) {
      console.log("[PRINTER] ✅ Connected successfully")
    }

    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send("printer-status", {
        connected: true,
        port: portPath,
      })
    }

    return { success: true }
  } catch (error) {
    if (isDev) {
      console.error("[PRINTER] ❌ Connection failed:", error.message)
    }
    return { success: false, error: error.message }
  }
})

ipcMain.handle("printer:disconnect", async () => {
  try {
    if (printerPort && printerPort.isOpen) {
      await new Promise((resolve) => {
        printerPort.close(() => resolve())
      })
      if (isDev) {
        console.log("[PRINTER] 🔌 Disconnected")
      }
    }
    return { success: true }
  } catch (error) {
    if (isDev) {
      console.error("[PRINTER] ❌ Disconnect failed:", error.message)
    }
    return { success: false, error: error.message }
  }
})

ipcMain.handle("printer:is-connected", async () => {
  const connected = printerPort && printerPort.isOpen
  return { connected }
})

ipcMain.handle("printer:print-receipt", async (event, receiptData) => {
  if (!printerPort || !printerPort.isOpen) {
    return { success: false, error: "프린터가 연결되지 않았습니다" }
  }

  try {
    const commands = []

    // Initialize printer
    commands.push(0x1b, 0x40) // ESC @ - Initialize
    commands.push(0x1b, 0x74, 0x00) // ESC t 0 - Set codepage PC437

    // Print property name
    if (receiptData.propertyName) {
      commands.push(0x1b, 0x21, 0x30) // ESC ! 48 - Double height + bold
      commands.push(...Buffer.from(receiptData.propertyName, "utf-8"))
      commands.push(0x0d, 0x0a) // CR LF
      commands.push(0x0d, 0x0a) // CR LF
    }

    // Print separator
    commands.push(0x1b, 0x21, 0x00) // ESC ! 0 - Normal mode
    commands.push(...Buffer.from("-".repeat(37), "utf-8"))
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x0d, 0x0a) // CR LF

    // Print building
    if (receiptData.building) {
      commands.push(...Buffer.from(receiptData.building, "utf-8"))
      commands.push(0x0d, 0x0a) // CR LF
      commands.push(0x0d, 0x0a) // CR LF
    }

    // Print room
    if (receiptData.room) {
      commands.push(...Buffer.from(`ROOM: ${receiptData.room}`, "utf-8"))
      commands.push(0x0d, 0x0a) // CR LF
      commands.push(0x0d, 0x0a) // CR LF
    }

    // Print password
    if (receiptData.password) {
      commands.push(...Buffer.from(`DOOR PASSWORD: ${receiptData.password}`, "utf-8"))
      commands.push(0x0d, 0x0a) // CR LF
      commands.push(0x0d, 0x0a) // CR LF
    }

    // Print separator
    commands.push(...Buffer.from("-".repeat(37), "utf-8"))
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x0d, 0x0a) // CR LF

    // Print dates
    if (receiptData.checkIn) {
      commands.push(...Buffer.from(`Check-in: ${receiptData.checkIn}`, "utf-8"))
      commands.push(0x0d, 0x0a) // CR LF
    }
    if (receiptData.checkOut) {
      commands.push(...Buffer.from(`Check-out: ${receiptData.checkOut}`, "utf-8"))
      commands.push(0x0d, 0x0a) // CR LF
    }

    // Feed and cut
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x1d, 0x56, 0x01) // GS V 1 - Cut paper

    const buffer = Buffer.from(commands)

    if (isDev) {
      console.log("[PRINTER] 📄 Printing receipt...")
      console.log("[PRINTER] Buffer length:", buffer.length)
    }

    await new Promise((resolve, reject) => {
      printerPort.write(buffer, (err) => {
        if (err) reject(err)
        else {
          printerPort.drain((drainErr) => {
            if (drainErr) reject(drainErr)
            else resolve()
          })
        }
      })
    })

    if (isDev) {
      console.log("[PRINTER] ✅ Receipt printed successfully")
    }

    return { success: true }
  } catch (error) {
    if (isDev) {
      console.error("[PRINTER] ❌ Print failed:", error.message)
    }
    return { success: false, error: error.message }
  }
})

ipcMain.handle("printer:print-test", async () => {
  if (!printerPort || !printerPort.isOpen) {
    return { success: false, error: "프린터가 연결되지 않았습니다" }
  }

  try {
    const commands = []

    // Initialize
    commands.push(0x1b, 0x40) // ESC @ - Initialize
    commands.push(0x1b, 0x74, 0x00) // ESC t 0 - Set codepage

    // Print test header
    commands.push(0x1b, 0x21, 0x30) // ESC ! 48 - Double height + bold
    commands.push(...Buffer.from("PRINTER TEST", "utf-8"))
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x0d, 0x0a) // CR LF

    // Print normal text
    commands.push(0x1b, 0x21, 0x00) // ESC ! 0 - Normal
    commands.push(...Buffer.from("This is a test print.", "utf-8"))
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(...Buffer.from("If you can read this,", "utf-8"))
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(...Buffer.from("the printer is working!", "utf-8"))
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x0d, 0x0a) // CR LF

    // Print timestamp
    const now = new Date().toISOString()
    commands.push(...Buffer.from(`Time: ${now}`, "utf-8"))
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x0d, 0x0a) // CR LF

    // Feed and cut
    commands.push(0x0d, 0x0a) // CR LF
    commands.push(0x1d, 0x56, 0x01) // GS V 1 - Cut

    const buffer = Buffer.from(commands)

    if (isDev) {
      console.log("[PRINTER] 📄 Printing test page...")
    }

    await new Promise((resolve, reject) => {
      printerPort.write(buffer, (err) => {
        if (err) reject(err)
        else {
          printerPort.drain((drainErr) => {
            if (drainErr) reject(drainErr)
            else resolve()
          })
        }
      })
    })

    if (isDev) {
      console.log("[PRINTER] ✅ Test page printed successfully")
    }

    return { success: true }
  } catch (error) {
    if (isDev) {
      console.error("[PRINTER] ❌ Test print failed:", error.message)
    }
    return { success: false, error: error.message }
  }
})

// Terminal authentication gates payments, not an otherwise idle software update.
// Unresolved payments remain blocked by the renderer journal and active IPC;
// outstanding terminal requests and the owned hardware process must still drain.
global.kioskHardwareReady = () => hardwareBridge.isConnected && !!hardwareServerProcess &&
  tossFrontBridge.pending.size === 0

global.shutdownKiosk = async () => {
  overlayButtonModule.destroyOverlayButton()
  tossFrontBridge.close()
  if (hardwareServerProcess && !hardwareServerProcess.killed) {
    const child = hardwareServerProcess
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("장비 제어 프로그램 종료를 확인하지 못했습니다.")), 10000)
      child.once("exit", () => { clearTimeout(timer); resolve() })
      child.kill()
    })
  }
  if (nextServer) {
    await new Promise((resolve, reject) => nextServer.close((error) => error ? reject(error) : resolve()))
    nextServer = null
  }
}

app.on('before-quit', () => overlayButtonModule.destroyOverlayButton())

app.whenReady().then(async () => {
  const karivOverlay = OVERLAY_MODE && KIOSK_PROPERTY_ID === 'property2'
  const profile = hardwareProfile(KIOSK_PROPERTY_ID, process.env.KIOSK_BUILDING, process.env)
  const configured = karivOverlay || !profile ? [] : ['acceptor', 'dispenser', 'printer']
  if (!karivOverlay && tossFrontBridge.configured) configured.push('cardTerminal')
  if (cardDispenserEnabled(process.env)) configured.push('cardDispenser')
  bridgeDevices = configured.filter(key => key !== 'cardTerminal' && (key !== 'printer' || profile === 'oneplus'))
  deviceRecovery = createDeviceRecovery({ configured, property: KIOSK_PROPERTY_ID, building: process.env.KIOSK_BUILDING, env: process.env,
    bridge: hardwareBridge, cardKey, terminal: tossFrontBridge,
    isIdle: cardAutoIdle, canRestartServer, onBusy: value => { global.kioskDeviceRecoveryActive = value },
    onRecovered: key => { if (key === 'acceptor') global.kioskCashBlocked = false },
    printer: async () => {
      if (usesWoosim() || usesSam4s()) {
        if (!mainWindow || mainWindow.isDestroyed()) throw Error('printer_unavailable')
        const printers = await mainWindow.webContents.getPrintersAsync()
        const found = usesWoosim() ? findWoosimPrinter(printers, process.env.WOOSIM_PRINTER_NAME || '')
          : findSam4sPrinter(printers, process.env.SAM4S_PRINTER_NAME || '')
        if (!found) throw Error('printer_not_installed')
        return
      }
      await new Promise((resolve, reject) => {
        let unsubscribe = () => {}, done = false
        const finish = error => { if (done) return; done = true; clearTimeout(timer); unsubscribe(); error ? reject(Error(error)) : resolve() }
        const timer = setTimeout(() => finish('printer_timeout'), 3000)
        unsubscribe = hardwareBridge.subscribeMessage(message => {
          if (message.type === 'printer_status') finish(message.ready ? null : 'printer_unavailable')
        })
        if (!hardwareBridge.send({ type: 'printer_status' })) finish('bridge_disconnected')
      })
    },
    restartServer: async () => {
      if (hardwareServerProcess && !hardwareServerProcess.killed) {
        const child = hardwareServerProcess
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('server_stop_timeout')), 10000)
          const fallback = setTimeout(() => child.kill(), 5000)
          child.once('exit', () => { clearTimeout(timer); clearTimeout(fallback); resolve() })
          if (hardwareBridge.isConnected && process.env.CARD_BRIDGE_TOKEN) {
            if (!hardwareBridge.send({ type: 'shutdown', token: process.env.CARD_BRIDGE_TOKEN })) child.kill()
          } else child.kill()
        })
      }
      startHardwareServer()
      hardwareBridge.retryConnection()
      const until = Date.now() + 10000
      while (!hardwareBridge.isConnected && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 250))
      if (!hardwareBridge.isConnected) throw Error('server_reconnect_failed')
    },
  })
  const operations = createOperationsReporter({ identity: operationsIdentity(), key: process.env.FIREBASE_PRIVATE_KEY,
    read: async () => {
      if (global.kioskMaintenance) throw Error('화면 연결 대기')
      // The idle overlay has no journal; retain any evidence from its last popup.
      let snapshot = lastOperationsSnapshot || { raw: null, memory: 'null' }
      if (!OVERLAY_MODE || getOperationsWindow()) {
        try {
          snapshot = await askOperationsRenderer('snapshot')
          if (!snapshot || !(snapshot.raw === null || typeof snapshot.raw === 'string') || typeof snapshot.memory !== 'string') throw Error('invalid_snapshot')
        } catch {
          snapshot = { ...(lastOperationsSnapshot || { raw: null, memory: 'null' }),
            storageError: '결제 상태를 확인하지 못했습니다.', paymentUnavailable: true }
        }
        lastOperationsSnapshot = snapshot
      }
      const hardware = { ...deviceRecovery.hardware }
      if (hardware.cardDispenser) {
        const status = cardKey.status()
        hardware.cardDispenser = { ...hardware.cardDispenser,
          state: hardware.cardDispenser.state === 'ok' ? status.state : hardware.cardDispenser.state,
          reason: hardware.cardDispenser.state === 'ok' ? status.reason : hardware.cardDispenser.reason,
          empty: status.empty, low: status.low, captureFull: status.captureFull, hopperFull: status.hopperFull }
      }
      // Kariv has no on-site admin; ship the popup diagnostics with the report when they change.
      const overlayLog = karivOverlay ? overlayButtonModule.readPopupLogUpdate() : null
      return { ...snapshot, printer: lastPrinterResult, hardware, overlayLog }
    },
    recover: async command => {
      if (command.request.action === 'reset_device') {
        return runRemoteReset(command.request, cardStore, deviceRecovery,
          command.request.device === 'hardwareServer' ? canRestartServer : cardAutoIdle)
      }
      const window = getOperationsWindow()
      if (!window || global.kioskMaintenance || (global.kioskActiveOperations?.() || 0) > 0)
        throw Error('진행 중인 장비 작업이 있습니다. 완료 후 다시 요청해 주세요.')
      const sender = window.webContents
      const result = await askOperationsRenderer('recover', command)
      if (!result.success) throw Error(result.error)
      sender.reload()
    },
  })
  setInterval(() => void operations.tick(), 15000).unref()
  const { desktopCapturer, screen } = require("electron")
  const screenReporter = require("./kiosk-screen").createKioskScreenReporter({
    identity: operationsIdentity(),
    key: process.env.FIREBASE_PRIVATE_KEY,
    capture: async () => {
      const display = OVERLAY_MODE ? screen.getPrimaryDisplay()
        : mainWindow && !mainWindow.isDestroyed() ? screen.getDisplayMatching(mainWindow.getBounds()) : null
      if (!display) throw Error("Kiosk window unavailable")
      const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1280, height: 1280 } })
      const source = sources.find(item => item.display_id === String(display.id))
      if (!source || source.thumbnail.isEmpty()) throw Error("Kiosk screen unavailable")
      return source.thumbnail.toJPEG(60).toString("base64")
    },
  })
  setInterval(() => void screenReporter.tick(), 5000).unref()
  await startNextServer()
  createWindow()
}).catch((error) => {
  require("electron").dialog.showErrorBox("키오스크 실행 오류", error.message)
  app.quit()
})

app.on("window-all-closed", () => {
  // Update shutdown destroys the last banner before quitAndInstall is invoked.
  if (global.kioskMaintenance) return
  tossFrontBridge.close()

  if (nextServer) {
    nextServer.close()
    nextServer = null
  }

  if (hardwareServerProcess && !hardwareServerProcess.killed) {
    hardwareServerProcess.kill()
  }

  if (billAcceptorPort && billAcceptorPort.isOpen) {
    billAcceptorPort.close()
  }
  if (billDispenserPort && billDispenserPort.isOpen) {
    billDispenserPort.close()
  }
  if (printerPort && printerPort.isOpen) {
    printerPort.close()
  }

  if (process.platform !== "darwin") {
    app.quit()
  }
})

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})
