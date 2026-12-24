// Windows speaker volume per kiosk. Beach kiosks are managed by default; other
// properties keep their Windows setting unless an administrator chooses a volume.
const CHOICES = ['off', '30', '40', '50', '60', '70', '80', '90', '100']
const soundVolume = (property, env = {}) => CHOICES.includes(env.KIOSK_SOUND_VOLUME) ? env.KIOSK_SOUND_VOLUME
  : ['property1', 'property3'].includes(property) ? '70' : 'off'

function createSoundGuard({ property, env, bridge }) {
  return {
    ensure() {
      const volume = soundVolume(property, env)
      return volume !== 'off' && bridge.send({ type: 'sound_ensure', volume: Number(volume) })
    },
  }
}

module.exports = { CHOICES, soundVolume, createSoundGuard }
