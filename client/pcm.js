const targetRate = 24000
const frameLength = targetRate / 10

// Downsample using the mean over each output sample's source interval.
class PcmCapture extends AudioWorkletProcessor {
  frame = new DataView(new ArrayBuffer(frameLength * 2))
  index = 0
  total = 0
  remaining = sampleRate / targetRate

  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel) return true
    const ratio = sampleRate / targetRate
    for (const sample of channel) {
      let available = 1
      while (available > 0.000001) {
        const weight = Math.min(available, this.remaining)
        this.total += sample * weight
        this.remaining -= weight
        available -= weight
        if (this.remaining > 0.000001) continue

        const clipped = Math.max(-1, Math.min(1, this.total / ratio))
        this.frame.setInt16(this.index * 2, Math.round(clipped * 32767), true)
        this.index++
        this.total = 0
        this.remaining = ratio
        if (this.index === frameLength) {
          this.port.postMessage(this.frame.buffer, [this.frame.buffer])
          this.frame = new DataView(new ArrayBuffer(frameLength * 2))
          this.index = 0
        }
      }
    }
    return true
  }
}
registerProcessor('pcm-capture', PcmCapture)
