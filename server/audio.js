export const sampleRate = 24000
export const frameMs = 100
export const frameSamples = sampleRate * frameMs / 1000
export const frameBytes = frameSamples * 2

const maxFrames = 80
const quietFrames = 7
const earlyPauseFrames = 2
const minPhraseMs = 3000
export const quietMs = quietFrames * frameMs
export const pauseMs = 2500
const prefixFrames = 3
const windowSamples = frameSamples / 6 // about 17 ms
const normalLevel = 0.008
const softLevel = 0.0008

// Listen for variation within a quiet frame. Lowering the threshold alone
// would turn a steady fan or low hiss into a stream of paid transcriptions.
function voiceLevel(frame) {
  let energy = 0
  let previous = frame.readInt16LE(0)
  let filtered = 0
  let minimum = Infinity
  let maximum = 0
  for (let start = 0; start < frameBytes; start += windowSamples * 2) {
    let sum = 0
    for (let i = start; i < start + windowSamples * 2; i += 2) {
      const sample = frame.readInt16LE(i)
      energy += sample * sample
      // Suppress low rumble only when measuring variation. The recording
      // and the usual full-band level check retain the original signal.
      filtered = sample - previous + 0.84 * filtered
      previous = sample
      sum += filtered * filtered
    }
    minimum = Math.min(minimum, sum)
    maximum = Math.max(maximum, sum)
  }
  const level = Math.sqrt(energy / frameSamples) / 32768
  if (level >= normalLevel) return level
  return level >= softLevel && maximum > minimum * 1.5 ** 2 ? level : 0
}

export class SpeechBuffer {
  #frames = []
  #prefix = []
  #voiced = 0
  #minLevel = Infinity
  #maxLevel = 0
  #quiet = 0
  #start = 0
  #framesSeen = 0

  get active() { return this.#frames.length > 0 }
  get activeSinceMs() { return this.active ? this.#start : undefined }

  push(frame) {
    const atMs = this.#framesSeen++ * frameMs
    const level = voiceLevel(frame)
    const voiced = level > 0
    if (voiced) {
      this.#minLevel = Math.min(this.#minLevel, level)
      this.#maxLevel = Math.max(this.#maxLevel, level)
    }

    if (!this.#frames.length) {
      if (!voiced) {
        this.#prefix.push(frame)
        if (this.#prefix.length > prefixFrames) this.#prefix.shift()
        return
      }
      this.#start = atMs
      this.#frames = this.#prefix
      this.#prefix = []
    }

    this.#frames.push(frame)
    this.#voiced += Number(voiced)
    this.#quiet = voiced ? 0 : this.#quiet + 1
    // A short breath in a longer passage is a good place to transcribe. It
    // doesn't establish that the final claim is complete.
    const spanMs = (this.#framesSeen - this.#quiet) * frameMs - this.#start
    const cut = this.#frames.length >= maxFrames || (spanMs >= minPhraseMs && this.#quiet >= earlyPauseFrames)
    if (this.#quiet < quietFrames && !cut) return
    return this.finish(cut)
  }

  finish(cut = false) {
    // Let the session decide whether a short burst interrupted pending speech.
    const segment = this.#voiced >= 3 ? {
      atMs: this.#start,
      endMs: (this.#framesSeen - this.#quiet) * frameMs,
      durationMs: this.#frames.length * frameMs,
      cut,
      soft: this.#maxLevel < 0.025,
      // Only retry sustained, varying sound. A steady tone alone is insufficient.
      canRetry: this.#voiced * frameMs >= 1200 && this.#maxLevel >= 2 * this.#minLevel,
      wav: encodeWav(this.#frames)
    } : this.#voiced ? { atMs: this.#start, missing: true } : undefined
    this.clear()
    return segment
  }

  clear() {
    this.#frames = []
    this.#prefix = []
    this.#voiced = 0
    this.#minLevel = Infinity
    this.#maxLevel = 0
    this.#quiet = 0
  }
}

const headerBytes = 44

// Apply gain to a copy of the original PCM, preserving timing and peak headroom.
export function normalizeWav(wav, maxGain = 4) {
  let peak = 0
  for (let i = headerBytes; i < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)))
  const gain = Math.min(maxGain, 0.9 * 32767 / Math.max(1, peak))
  const copy = Buffer.from(wav)
  for (let i = headerBytes; i < copy.length; i += 2) {
    copy.writeInt16LE(Math.round(wav.readInt16LE(i) * gain), i)
  }
  return copy
}

function encodeWav(frames) {
  const length = frames.length * frameBytes
  const header = Buffer.alloc(headerBytes)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(length, 40)
  return Buffer.concat([header, ...frames], length + header.length)
}
