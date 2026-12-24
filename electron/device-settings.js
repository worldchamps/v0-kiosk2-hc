const PORT = /^COM[1-9]\d{0,2}$/i
const { supportsCardKey } = require('./card-key-service')
const { hardwareProfile, usesIntegratedCash } = require('./cash-device-profile')
const { CHOICES: SOUND_CHOICES, soundVolume } = require('./sound-guard')
const FIELDS = [
  'building', 'guideOrigin', 'soundVolume',
  'tossTransport', 'tossSerialPath', 'tossSerialBaudRate', 'tossWsUrl', 'tossPairingKey',
  'printerPort', 'acceptorPort', 'dispenserPort', 'bac2400Port', 'sam4sPrinterName', 'woosimPrinterName',
  'cardDispenserPort', 'cardDispenserAddress', 'cardDispenserEnabled',
]

function view(config) {
  const env = config.env || {}
  return {
    property: config.property,
    building: ['property1', 'property3'].includes(config.property) ? env.KIOSK_BUILDING || '' : '',
    hardwareProfile: hardwareProfile(config.property, env.KIOSK_BUILDING, env),
    cardKeySupported: supportsCardKey(config.property, env.KIOSK_BUILDING, env),
    pairingKeySet: Boolean(env.TOSS_FRONT_PAIRING_KEY),
    values: {
      building: ['property1', 'property3'].includes(config.property) ? env.KIOSK_BUILDING || '' : '',
      guideOrigin: config.property === 'property1' ? env.KIOSK_GUIDE_ORIGIN || '' : '',
      soundVolume: soundVolume(config.property, env),
      tossTransport: env.TOSS_FRONT_TRANSPORT || 'auto',
      tossSerialPath: env.TOSS_FRONT_SERIAL_PATH || '',
      tossSerialBaudRate: env.TOSS_FRONT_SERIAL_BAUD_RATE || '115200',
      tossWsUrl: env.TOSS_FRONT_WS_URL || '',
      tossPairingKey: '',
      printerPort: env.PRINTER_PORT || env.PRINTER_PATH || 'COM2',
      acceptorPort: env.ACCEPTOR_PORT || 'COM4',
      dispenserPort: env.DISPENSER_PORT || 'COM5',
      bac2400Port: env.BAC2400_PORT || env.BOARD3400_PORT || 'COM5',
      sam4sPrinterName: env.SAM4S_PRINTER_NAME || '',
      woosimPrinterName: env.WOOSIM_PRINTER_NAME || '',
      cardDispenserPort: env.CARD_DISPENSER_PORT || '',
      cardDispenserAddress: env.CARD_DISPENSER_ADDRESS || '00',
      cardDispenserEnabled: supportsCardKey(config.property, env.KIOSK_BUILDING, env) && env.CARD_DISPENSER_ENABLED === 'true' ? 'true' : 'false',
    },
  }
}

function updatedConfig(config, input) {
  if (!config?.registered || !/^property[1-4]$/.test(config.property || '')) throw new Error('등록된 키오스크 설정을 확인할 수 없습니다.')
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const { guideOrigin, soundVolume } = view(config).values
    input = { guideOrigin, soundVolume, ...input }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !FIELDS.includes(key)) || FIELDS.some(key => typeof input[key] !== 'string')) {
    throw new Error('장비 설정 형식이 올바르지 않습니다.')
  }
  const values = Object.fromEntries(FIELDS.map(key => [key, input[key].trim()]))
  const buildings = config.property === 'property3' ? ['A', 'B'] : config.property === 'property1' ? ['', 'C', 'D'] : ['']
  if (!buildings.includes(values.building)) throw new Error('이 숙소에서 사용할 수 없는 판매 동입니다.')
  if (values.guideOrigin && (config.property !== 'property1' ||
    !['C1', 'C2', 'D1'].includes(values.guideOrigin) || (values.building && values.guideOrigin[0] !== values.building))) {
    throw new Error('판매 동에 맞는 객실 안내 출발 위치를 선택해주세요.')
  }
  if (!SOUND_CHOICES.includes(values.soundVolume)) throw new Error('안내 음성 볼륨을 선택해주세요.')
  const profile = hardwareProfile(config.property, config.env?.KIOSK_BUILDING, config.env)
  if (!profile) throw new Error('KIOSK_HARDWARE 장비 설정을 확인해주세요.')
  const cardSupported = supportsCardKey(config.property, values.building, { ...config.env, KIOSK_HARDWARE: profile })
  if (!['true', 'false'].includes(values.cardDispenserEnabled) || !cardSupported && values.cardDispenserEnabled !== 'false') throw new Error('이 PC에서는 카드키 발급기를 사용할 수 없습니다.')
  if (FIELDS.some(key => values[key].length > 256 || /[\r\n\0]/.test(values[key]))) throw new Error('장비 설정 값이 너무 길거나 올바르지 않습니다.')
  if (cardSupported && !/^(?:0?[0-9]|1[0-5])$/.test(values.cardDispenserAddress)) throw new Error('카드 발급기 장비 주소는 제조사 데모의 Device Number와 같은 값(00~15)을 입력해주세요.')
  if (!['auto', 'serial', 'websocket'].includes(values.tossTransport)) throw new Error('토스 프론트 연결 방식을 확인해주세요.')
  const integratedCash = usesIntegratedCash(config.property, config.env?.KIOSK_BUILDING, config.env)
  const portKeys = integratedCash ? ['bac2400Port']
    : config.property === 'property2' ? []
    : ['printerPort', 'acceptorPort', 'dispenserPort']
  if (cardSupported && (values.cardDispenserPort || values.cardDispenserEnabled === 'true')) portKeys.push('cardDispenserPort')
  for (const key of [...portKeys, ...(values.tossSerialPath ? ['tossSerialPath'] : [])]) {
    if (!PORT.test(values[key])) throw new Error('COM 포트는 COM1부터 COM999까지 입력해주세요.')
    values[key] = values[key].toUpperCase()
  }
  const ports = [...portKeys.map(key => values[key]), ...(values.tossSerialPath ? [values.tossSerialPath] : [])]
  if (new Set(ports).size !== ports.length) throw new Error('서로 다른 장비에 동일한 COM 포트를 지정할 수 없습니다.')
  if (!/^\d{1,6}$/.test(values.tossSerialBaudRate) || !Number.isInteger(Number(values.tossSerialBaudRate)) ||
    Number(values.tossSerialBaudRate) < 1200 || Number(values.tossSerialBaudRate) > 921600) {
    throw new Error('토스 프론트 통신 속도를 확인해주세요.')
  }
  if (values.tossWsUrl) {
    let address
    try { address = new URL(values.tossWsUrl) } catch { throw new Error('토스 프론트 주소는 ws:// 또는 wss:// 형식으로 입력해주세요.') }
    if (!['ws:', 'wss:'].includes(address.protocol) || address.username || address.password) {
      throw new Error('토스 프론트 주소는 ws:// 또는 wss:// 형식으로 입력해주세요.')
    }
  }
  if (values.tossTransport === 'serial' && !values.tossSerialPath) throw new Error('토스 프론트 시리얼 COM 포트를 선택해주세요.')
  if (values.tossTransport === 'websocket' && !values.tossWsUrl) throw new Error('토스 프론트 WebSocket 주소를 입력해주세요.')
  if (values.tossPairingKey && (values.tossPairingKey.length < 16 || values.tossPairingKey.length > 128)) {
    throw new Error('새 페어링 키는 16~128자로 입력해주세요.')
  }
  const pairingKey = values.tossPairingKey || config.env?.TOSS_FRONT_PAIRING_KEY || ''
  if ((values.tossTransport === 'serial' || values.tossTransport === 'websocket' ||
    values.tossSerialPath || values.tossWsUrl) && !pairingKey) {
    throw new Error('토스 프론트 페어링 키를 입력해주세요.')
  }
  const env = { ...config.env,
    KIOSK_BUILDING: values.building,
    KIOSK_SOUND_VOLUME: values.soundVolume,
    TOSS_FRONT_TRANSPORT: values.tossTransport,
    TOSS_FRONT_SERIAL_PATH: values.tossSerialPath,
    TOSS_FRONT_SERIAL_BAUD_RATE: String(Number(values.tossSerialBaudRate)),
    TOSS_FRONT_WS_URL: values.tossWsUrl,
  }
  if (values.building !== (config.env?.KIOSK_BUILDING || '') && ['property1', 'property3'].includes(config.property)) {
    if (!env.KIOSK_HARDWARE) env.KIOSK_HARDWARE = profile
  }
  if (config.property === 'property1') env.KIOSK_GUIDE_ORIGIN = values.guideOrigin
  if (values.building) env.KIOSK_START_LOCATION = values.building
  if (values.tossPairingKey) env.TOSS_FRONT_PAIRING_KEY = values.tossPairingKey
  if (cardSupported) {
    env.CARD_DISPENSER_PORT = values.cardDispenserPort
    env.CARD_DISPENSER_ADDRESS = values.cardDispenserAddress.padStart(2, '0')
    env.CARD_DISPENSER_ENABLED = values.cardDispenserEnabled
  }
  if (integratedCash) {
    env.BAC2400_PORT = values.bac2400Port
    if (profile === 'camp') env.SAM4S_PRINTER_NAME = values.sam4sPrinterName
    else env.WOOSIM_PRINTER_NAME = values.woosimPrinterName
  } else if (config.property !== 'property2') {
    env.PRINTER_PORT = values.printerPort; env.PRINTER_PATH = values.printerPort
    env.ACCEPTOR_PORT = values.acceptorPort
    env.DISPENSER_PORT = values.dispenserPort
  }
  return { ...config, env }
}

function createDeviceSettings({ enabled, authorize, readConfig, writeConfig, listPorts, listPrinters, isIdle = () => true, restart = () => {} }) {
  const access = (event, password) => {
    if (!enabled()) throw new Error('설치형 키오스크에서만 장비를 등록할 수 있습니다.')
    const result = authorize(event, password)
    if (!result.success) throw new Error(result.error || '관리자 인증이 필요합니다.')
  }
  const failed = error => ({ success: false, error: error instanceof Error ? error.message : '장비 설정을 저장하지 못했습니다.' })
  return {
    async read(event, password) {
      try {
        access(event, password)
        const config = readConfig()
        if (!config?.registered) throw new Error('등록된 키오스크 설정을 확인할 수 없습니다.')
        const [ports, printers] = await Promise.all([
          listPorts().catch(() => []), listPrinters(event).catch(() => []),
        ])
        return { success: true, ...view(config),
          serialPorts: ports.map(port => ({ path: port.path, manufacturer: port.manufacturer || '' })),
          printers: printers.map(printer => ({ name: printer.name, displayName: printer.displayName || printer.name })),
        }
      } catch (error) { return failed(error) }
    },
    save(event, input) {
      try {
        access(event, input?.password)
        if (!isIdle()) throw new Error('진행 중인 결제·기록 또는 장비 작업이 있습니다. 완료 후 다시 시도해주세요.')
        const config = readConfig()
        const next = updatedConfig(config, input?.values)
        writeConfig(next)
        const moved = (next.env.KIOSK_GUIDE_ORIGIN || '') !== (config.env?.KIOSK_GUIDE_ORIGIN || '')
        if (['property1', 'property3'].includes(config.property) && (moved || next.env.KIOSK_BUILDING !== (config.env?.KIOSK_BUILDING || ''))) restart()
        return { success: true, restartRequired: true }
      } catch (error) { return failed(error) }
    },
  }
}

module.exports = { view, updatedConfig, createDeviceSettings }
