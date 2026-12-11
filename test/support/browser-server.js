import { setTimeout } from 'node:timers/promises'
import { createApp } from '../../server/index.js'

const excerpt = 'The House has 435 seats.'
const explanation = 'Federal law sets 435 full-voting seats.'
const provider = {
  async transcribe(wav) {
    if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.readUInt32LE(24) !== 24000) {
      throw new Error('Expected 24 kHz WAV')
    }
    return excerpt
  },

  async select(text) {
    return [{ claim: text, excerpt: text }]
  },

  async verify(_claim, signal) {
    await setTimeout(1700, undefined, { signal })
    return {
      status: 'supported',
      explanation,
      sources: [{
        title: 'U.S. House of Representatives',
        url: 'https://www.house.gov/the-house-explained',
        offset: explanation.length
      }]
    }
  }
}

createApp().listen(4174, '127.0.0.1')
createApp({ provider }).listen(4175, '127.0.0.1')
