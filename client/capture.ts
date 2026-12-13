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
  onEnded: (message: string) => void
) {
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
    throw new Error('Microphone access needs a supported browser and HTTPS or localhost.')
  }
  const context = new AudioContext()
  let stream: MediaStream | undefined
  let worker: AudioWorkletNode | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let stallTimer: number | undefined
  function watchFrames() {
    clearTimeout(stallTimer)
    stallTimer = window.setTimeout(() => {
      if (!signal.aborted) onEnded('No audio is reaching the app. Check your microphone input and try again.')
    }, 4000)
  }
  function stop() {
    clearTimeout(stallTimer)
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
    watchFrames()
    await ready
    signal.throwIfAborted()
    await context.audioWorklet.addModule('/pcm.js')
    signal.throwIfAborted()
    worker = new AudioWorkletNode(context, 'pcm-capture')
    source = context.createMediaStreamSource(stream)
    worker.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (signal.aborted) return
      watchFrames()
      sendFrame(event.data)
    }
    source.connect(worker).connect(context.destination)
    const interrupted = () => onEnded('Microphone access ended.')
    stream.getAudioTracks().forEach(track => track.addEventListener('ended', interrupted, { once: true }))
    context.addEventListener('statechange', () => {
      if (!signal.aborted && String(context.state) === 'interrupted') interrupted()
    })
  } catch (error) {
    stop()
    throw error
  }
}
