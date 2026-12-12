export const sampleRate = 24000
export const frameMs = 100
export const frameSamples = sampleRate * frameMs / 1000
export const frameBytes = frameSamples * 2

const maxFrames = 80
const quietFrames = 7
export const quietMs = quietFrames * frameMs
const prefixFrames = 3

export class SpeechBuffer {
  #frames = []
  #prefix = []
  #voiced = 0
  #quiet = 0
  #start = 0
  #framesSeen = 0
  #lastEnd

  get active() { return this.#frames.length > 0 }
  get activeSinceMs() { return this.active ? this.#start : undefined }

  push(frame) {
    const atMs = this.#framesSeen++ * frameMs
    let energy = 0
    for (let index = 0; index < frame.length; index += 2) {
      const sample = frame.readInt16LE(index) / 32768
      energy += sample * sample
    }
    const voiced = Math.sqrt(energy / frameSamples) >= 0.008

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
    if (this.#quiet < quietFrames && this.#frames.length < maxFrames) return

    return this.finish()
  }

  finish() {
    // A size cut can leave the end of a word in a segment too short for
    // transcription. Distinguish that loss from an isolated noise burst.
    const clipped = this.#voiced > 0 && this.#lastEnd !== undefined && this.#start - this.#lastEnd < quietMs
    const segment = this.#voiced >= 3 ? {
      atMs: this.#start,
      endMs: (this.#framesSeen - this.#quiet) * frameMs,
      durationMs: this.#frames.length * frameMs,
      wav: encodeWav(this.#frames)
    } : clipped ? { atMs: this.#start, missing: true } : undefined
    this.clear()
    this.#lastEnd = segment?.endMs
    return segment
  }

  clear() {
    this.#lastEnd = undefined
    this.#frames = []
    this.#prefix = []
    this.#voiced = 0
    this.#quiet = 0
  }
}

function encodeWav(frames) {
  const length = frames.length * frameBytes
  const header = Buffer.alloc(44)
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
