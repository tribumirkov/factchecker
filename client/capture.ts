export async function keepScreenAwake(signal: AbortSignal) {
  try {
    const lock = await navigator.wakeLock?.request('screen')
    if (!lock) return
    const release = () => { void lock.release().catch(() => {}) }
    if (signal.aborted) release()
    else signal.addEventListener('abort', release, { once: true })
  } catch {
    // Listening can continue when the browser can't keep the screen awake.
  }
}

export async function openMicrophone(
  signal: AbortSignal,
  sendFrame: (frame: ArrayBuffer) => void,
  onEnded: () => void
) {
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
    throw new Error('Microphone access needs a supported browser and HTTPS or localhost.')
  }
  const context = new AudioContext()
  let stream: MediaStream | undefined
  let worker: AudioWorkletNode | undefined
  let source: MediaStreamAudioSourceNode | undefined
  function stop() {
    signal.removeEventListener('abort', stop)
    stream?.getTracks().forEach(track => track.stop())
    source?.disconnect()
    worker?.port.close()
    worker?.disconnect()
    if (context.state !== 'closed') void context.close().catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })

  try {
    const ready = context.resume()
    void ready.catch(() => {}) // Permission can stay open while the context is cancelled.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true }
    })
    signal.throwIfAborted()
    await ready
    await context.audioWorklet.addModule('/pcm.js')
    signal.throwIfAborted()
    worker = new AudioWorkletNode(context, 'pcm-capture')
    source = context.createMediaStreamSource(stream)
    worker.port.onmessage = (event: MessageEvent<ArrayBuffer>) => sendFrame(event.data)
    source.connect(worker).connect(context.destination)
    stream.getAudioTracks().forEach(track => track.addEventListener('ended', onEnded, { once: true }))
    context.addEventListener('statechange', () => {
      if (!signal.aborted && String(context.state) === 'interrupted') onEnded()
    })
  } catch (error) {
    stop()
    throw error
  }
}
