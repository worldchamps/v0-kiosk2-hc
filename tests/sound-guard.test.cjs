const test = require('node:test')
const assert = require('node:assert/strict')
const { soundVolume, createSoundGuard } = require('../electron/sound-guard')
const { view, updatedConfig } = require('../electron/device-settings')

const config = (property, env = {}) => ({ registered: true, property,
  env: { KIOSK_PROPERTY_ID: property, KIOSK_BUILDING: property === 'property3' ? 'B' : '', ...env } })

test('Beach kiosks keep the speaker on by default; other properties keep their Windows volume', () => {
  assert.deepEqual(['property1', 'property2', 'property3', 'property4'].map(property => soundVolume(property)), ['70', 'off', '70', 'off'])
  assert.equal(soundVolume('property1', { KIOSK_SOUND_VOLUME: 'off' }), 'off')
  assert.equal(soundVolume('property4', { KIOSK_SOUND_VOLUME: '50' }), '50')
  assert.equal(soundVolume('property1', { KIOSK_SOUND_VOLUME: 'loud' }), '70')
})

test('guard sends the current volume, and nothing when Windows keeps control', () => {
  const sent = [], env = {}
  const guard = createSoundGuard({ property: 'property1', env, bridge: { send: message => { sent.push(message); return true } } })
  assert.equal(guard.ensure(), true)
  env.KIOSK_SOUND_VOLUME = '100'
  guard.ensure()
  env.KIOSK_SOUND_VOLUME = 'off'
  assert.equal(guard.ensure(), false)
  assert.deepEqual(sent, [{ type: 'sound_ensure', volume: 70 }, { type: 'sound_ensure', volume: 100 }])
})

test('volume is validated, saved per kiosk and preserved for older settings screens', () => {
  const original = config('property1', { KIOSK_SOUND_VOLUME: '40' })
  const values = view(original).values
  assert.equal(values.soundVolume, '40')
  assert.equal(updatedConfig(original, { ...values, soundVolume: '90' }).env.KIOSK_SOUND_VOLUME, '90')
  const { soundVolume: _, ...older } = values
  assert.equal(updatedConfig(original, older).env.KIOSK_SOUND_VOLUME, '40')
  for (const invalid of ['', '0', '101', '70%']) assert.throws(() => updatedConfig(original, { ...values, soundVolume: invalid }), /볼륨/)
})
