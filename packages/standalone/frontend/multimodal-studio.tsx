import { displayModelName } from './eac-models'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { AudioLines, Cable, ChevronDown, CircleStop, FileAudio, ImagePlus, Mic, Play, RotateCcw, Send, Upload, Volume2, X } from './system/icons'
import { Badge, Button, Card } from './components/ui'
import { c10Request, useManagementAction } from './management'
import { t } from './i18n.mjs'
import { motionAllowed } from './motion'
import AgentAccessDrawer from './agent-access-drawer'
import type { ChatModel, LocalModelsView, MultimodalView, ProbeResult, StudioReply, Transcription } from './multimodal-types'
import type { Host } from './types'
import './multimodal-studio.css'

const WAV_LIMIT = 25_000_000
const IMAGE_LIMIT = 131_072
const SAMPLE_RATE = 16_000
const RECORD_LIMIT = 120_000
const CLOUD_VISION = 'eac_models/minimaxai/minimax-m3.1-flash'
const demoAudioName = 'ofm-demo.wav'

function pcmWav(samples: Float32Array) {
  const bytes = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(bytes)
  const tag = (offset: number, label: string) => [...label].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)))
  tag(0, 'RIFF')
  view.setUint32(4, bytes.byteLength - 8, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, value * (value < 0 ? 32768 : 32767), true)
  }
  return bytes
}

async function validateWav(file: File) {
  if (file.size > WAV_LIMIT) throw new Error(t('studio.wavSize'))
  const view = new DataView(await file.arrayBuffer())
  const bad = () => new Error(t('studio.wavFormat'))
  if (view.byteLength < 44 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645
    || view.getUint32(4, true) !== view.byteLength - 8) throw bad()
  let format = false
  let data = false
  for (let at = 12; at < view.byteLength;) {
    if (at + 8 > view.byteLength) throw bad()
    const tag = view.getUint32(at)
    const length = view.getUint32(at + 4, true)
    const start = at + 8
    at = start + length + length % 2
    if (at > view.byteLength) throw bad()
    if (tag === 0x666d7420) {
      if (format || length < 16 || view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1
        || view.getUint32(start + 4, true) !== SAMPLE_RATE || view.getUint32(start + 8, true) !== SAMPLE_RATE * 2
        || view.getUint16(start + 12, true) !== 2 || view.getUint16(start + 14, true) !== 16) throw bad()
      format = true
    }
    if (tag === 0x64617461) {
      if (data || length < 2 || length % 2) throw bad()
      data = true
    }
  }
  if (!format || !data) throw bad()
}

async function recordedWav(context: AudioContext, chunks: Blob[], mimeType: string) {
  const source = await context.decodeAudioData(await new Blob(chunks, { type: mimeType }).arrayBuffer())
  const frames = Math.min(SAMPLE_RATE * RECORD_LIMIT / 1000, Math.round(source.duration * SAMPLE_RATE))
  if (frames < 1) throw new Error(t('studio.wavFormat'))
  const offline = new OfflineAudioContext(1, frames, SAMPLE_RATE)
  const input = offline.createBufferSource()
  input.buffer = source
  // The mono destination downmixes the source and Web Audio resamples it.
  input.connect(offline.destination)
  input.start()
  const result = await offline.startRendering()
  return new File([pcmWav(result.getChannelData(0))], 'recording.wav', { type: 'audio/wav' })
}

type RecordingState = 'idle' | 'permission' | 'recording' | 'encoding'
type Capture = {
  controller: AbortController
  context?: AudioContext
  stream?: MediaStream
  recorder?: MediaRecorder
  input?: MediaStreamAudioSourceNode
  analyser?: AnalyserNode
  frame?: number
  limit?: number
}

function stopCapture(capture: Capture) {
  capture.recorder && (capture.recorder.onstop = null)
  if (capture.recorder?.state === 'recording') capture.recorder.stop()
  capture.stream?.getTracks().forEach(track => track.stop())
  capture.input?.disconnect()
  capture.analyser?.disconnect()
  window.cancelAnimationFrame(capture.frame ?? 0)
  window.clearTimeout(capture.limit)
}

function disposeCapture(capture: Capture) {
  capture.controller.abort()
  stopCapture(capture)
  if (capture.context && capture.context.state !== 'closed') void capture.context.close().catch(() => {})
}

function useRecording(onFile: (file: File) => void, onError: (message: string) => void) {
  const [state, setState] = useState<RecordingState>('idle')
  const [elapsed, setElapsed] = useState(0)
  const canvas = useRef<HTMLCanvasElement>(null)
  const active = useRef<Capture | null>(null)
  const supported = typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof window.AudioContext === 'function'
    && typeof window.OfflineAudioContext === 'function' && typeof window.MediaRecorder === 'function'
  const cancel = () => {
    if (active.current) disposeCapture(active.current)
    active.current = null
    setState('idle')
    setElapsed(0)
  }
  const stop = () => {
    const recorder = active.current?.recorder
    if (recorder?.state === 'recording') {
      recorder.stop()
      active.current?.stream?.getTracks().forEach(track => track.stop())
      setState('encoding')
    } else if (!recorder) cancel()
  }
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && active.current) cancel()
    }
    const onBlur = () => { if (active.current?.recorder?.state === 'recording') cancel() }
    const onHidden = () => { if (document.hidden && active.current) cancel() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      if (active.current) disposeCapture(active.current)
      active.current = null
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [])

  const start = async () => {
    if (active.current || !supported) return
    const capture: Capture = { controller: new AbortController() }
    const { signal } = capture.controller
    active.current = capture
    const chunks: Blob[] = []
    setState('permission')
    setElapsed(0)
    onError('')
    try {
      const context = new AudioContext()
      capture.context = context
      await context.resume()
      signal.throwIfAborted()
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      capture.stream = stream
      if (signal.aborted) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      capture.input = context.createMediaStreamSource(stream)
      const analyser = context.createAnalyser()
      capture.analyser = analyser
      analyser.fftSize = 512
      capture.input.connect(analyser)
      const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find(value => MediaRecorder.isTypeSupported(value))
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      capture.recorder = recorder
      recorder.ondataavailable = event => { if (event.data.size && !signal.aborted) chunks.push(event.data) }
      recorder.onerror = () => {
        if (signal.aborted) return
        cancel()
        onError(t('studio.recordFailed'))
      }
      recorder.onstop = async () => {
        if (signal.aborted) return
        stopCapture(capture)
        setState('encoding')
        try {
          const file = await recordedWav(context, chunks, recorder.mimeType)
          if (!signal.aborted) onFile(file)
        } catch {
          if (!signal.aborted) onError(t('studio.recordFailed'))
        } finally {
          if (active.current === capture) cancel()
        }
      }
      recorder.start(250)
      capture.limit = window.setTimeout(stop, RECORD_LIMIT)
      setState('recording')
      const started = performance.now()
      const samples = new Float32Array(analyser.fftSize)
      let seconds = -1
      const draw = () => {
        if (recorder.state !== 'recording') return
        const elapsed = Math.floor((performance.now() - started) / 1000)
        if (elapsed !== seconds) { seconds = elapsed; setElapsed(elapsed) }
        const element = canvas.current
        if (element && motionAllowed()) {
          const bounds = element.getBoundingClientRect()
          const width = Math.round(bounds.width * devicePixelRatio)
          const height = Math.round(bounds.height * devicePixelRatio)
          if (width !== element.width) element.width = width
          if (height !== element.height) element.height = height
          const brush = element.getContext('2d')
          if (brush) {
            analyser.getFloatTimeDomainData(samples)
            brush.clearRect(0, 0, width, height)
            brush.fillStyle = getComputedStyle(element).color
            const bars = 64
            const step = width / bars
            for (let index = 0; index < bars; index++) {
              const start = index * samples.length / bars
              const amplitude = Math.max(...samples.subarray(start, start + samples.length / bars).map(Math.abs))
              const depth = Math.max(2 * devicePixelRatio, Math.min(height * .86, amplitude * height * 2.4))
              brush.fillRect(index * step, (height - depth) / 2, step * .46, depth)
            }
          }
        }
        capture.frame = window.requestAnimationFrame(draw)
      }
      draw()
    } catch {
      if (!signal.aborted) {
        cancel()
        onError(t('studio.recordFailed'))
      }
    }
  }
  return { state, elapsed, canvas, supported, start, stop, cancel }
}

function useAudioSource(file: Blob | undefined) {
  const element = useRef<HTMLAudioElement>(null)
  const [value, setValue] = useState<{ file: Blob; url: string }>()
  const url = value && value.file === file ? value.url : undefined
  useEffect(() => {
    if (!file) { setValue(undefined); return }
    const url = URL.createObjectURL(file)
    setValue({ file, url })
    return () => URL.revokeObjectURL(url)
  }, [file])
  useLayoutEffect(() => {
    const player = element.current
    return () => player?.pause()
  }, [url])
  return { url, element }
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="c10-field"><span>{label}</span>{children}</label>
}

function ModelSelect({ label, models, value, onChange, explicit, disabled }: {
  label: string
  models: { id: string; label: string }[]
  value: string
  onChange(value: string): void
  explicit?: boolean
  disabled?: boolean
}) {
  return <Field label={label}><span className="c10-select">
    <select value={value} disabled={disabled || models.length === 0} onChange={event => onChange(event.target.value)}>
      {(explicit || models.length === 0) && <option value="">{t(models.length ? 'studio.chooseModel' : 'studio.noModels')}</option>}
      {models.map(model => <option key={model.id} value={model.id}>{displayModelName(model.label)}</option>)}
    </select><ChevronDown size={15} aria-hidden="true" />
  </span></Field>
}

function Result({ title, reply, empty, mode }: { title: string; reply?: StudioReply; empty: string; mode: MultimodalView['mode'] }) {
  return <section className="c10-result">
    <h3>{title}</h3>
    {reply ? <><div className="c10-result-text" role="status">{reply.text || t('studio.noText')}</div>
      <div className="c10-source"><span>{reply.model}</span>{mode === 'demo' && <Badge tone="warning">{t('c10.demo')}</Badge>}</div></>
      : <p>{empty}</p>}
  </section>
}

function Player({ audio }: { audio: Blob }) {
  const { url, element } = useAudioSource(audio)
  const [state, setState] = useState<'ready' | 'playing' | 'paused' | 'ended' | 'error'>('ready')
  useEffect(() => { setState('ready') }, [url])
  if (!url) return null
  const playback = async (restart = false) => {
    const player = element.current
    if (!player) return
    try {
      if (restart) player.currentTime = 0
      if (state !== 'playing' || restart) await player.play()
      else player.pause()
    } catch {
      if (player === element.current) setState('error')
    }
  }
  return <div className="c10-player">
    <audio ref={element} src={url} preload="metadata" controls aria-label={t('studio.audioResult')}
      onPlaying={() => setState('playing')} onPause={() => setState(current => current === 'error' ? current : 'paused')}
      onEnded={() => setState('ended')} onError={() => setState('error')} />
    <div className="c10-actions">
      <Button size="sm" variant="outline" onClick={() => void playback()} disabled={state === 'error'}>{state === 'playing' ? <CircleStop size={15} /> : <Play size={15} />}
        {t(state === 'playing' ? 'studio.pause' : 'studio.play')}</Button>
      <Button size="sm" variant="ghost" onClick={() => void playback(true)} disabled={state === 'error'}><RotateCcw size={15} />{t('studio.replay')}</Button>
      <span role={state === 'error' ? 'alert' : 'status'} className={state === 'error' ? 'c10-error-inline' : ''}>{t('studio.player.' + state)}</span>
    </div>
  </div>
}

function Probe({ result }: { result?: ProbeResult }) {
  if (!result) return null
  return <p className="c10-probe" role="status">{t('studio.probe.' + result.status)}{result.latencyMs !== null && ' · ' + t.format('local.ms', { value: Math.round(result.latencyMs) })}</p>
}

type VoiceSelection = { speech: string; asr: string; voice: string; chat: string }
function VoicePanel({ view, selection, setSelection, host, update }: {
  view: MultimodalView
  selection: VoiceSelection
  setSelection(patch: Partial<VoiceSelection>): void
  host: Host
  update(view: MultimodalView): void
}) {
  const [draft, setDraft] = useState('')
  const [file, setFile] = useState<File>()
  const [transcript, setTranscript] = useState<Transcription>()
  const [reply, setReply] = useState<StudioReply>()
  const [audio, setAudio] = useState<{ blob: Blob; reply: boolean }>()
  const [probe, setProbe] = useState<ProbeResult>()
  const [saved, setSaved] = useState(false)
  const audioInput = useRef<HTMLInputElement>(null)
  const holdPointer = useRef<number | null>(null)
  const { pending, error, setError, run, cancel } = useManagementAction()
  const asr = view.asrModels.find(row => row.id === selection.asr) ?? view.asrModels[0]
  const speech = view.speechModels.find(row => row.id === selection.speech) ?? view.speechModels[0]
  const voice = speech?.voices.find(item => item.id === selection.voice)
    ?? speech?.voices.find(item => item.id === view.config.defaultVoice) ?? speech?.voices[0]
  const source = useAudioSource(file)
  const clearReply = () => {
    setReply(undefined)
    setAudio(current => current?.reply ? undefined : current)
  }
  const clearTranscript = () => {
    setTranscript(undefined)
    clearReply()
  }
  const changeFile = (audioFile?: File) => {
    setFile(audioFile)
    clearTranscript()
  }
  const capture = useRecording(changeFile, setError)
  const recording = capture.state !== 'idle'
  const working = !!pending || recording
  const canUse = (status?: string) => view.forwardEnabled && (status === 'configured' || status === 'mock')
  const canAsr = canUse(asr?.status)
  const canSpeak = canUse(speech?.status)
  const textCount = Array.from(draft).length

  const upload = (audioFile: File) => void run('upload', async () => {
    await validateWav(audioFile)
    return audioFile
  }, changeFile)

  const transcribe = () => {
    if (!file || !asr || !canAsr) return
    clearTranscript()
    const form = new FormData()
    form.append('file', file, 'audio.wav')
    form.append('model', asr.id)
    form.append('language', asr.languages[0])
    form.append('response_format', 'verbose_json')
    void run('asr', signal => c10Request<Transcription>('/multimodal/transcriptions', form, signal), setTranscript)
  }
  const sendText = () => {
    if (!transcript?.text.trim() || !selection.chat) return
    clearReply()
    void run('chat', signal => c10Request<StudioReply>('/multimodal/chat', {
      model: selection.chat, messages: [{ role: 'user', content: transcript.text }],
    }, signal), setReply)
  }
  const speak = (input: string, action: string, voiceId = voice?.id) => {
    if (!speech || !canSpeak || !input.trim() || Array.from(input).length > 1000) return
    setAudio(undefined)
    void run(action, async signal => {
      const result = await c10Request<Blob>('/multimodal/speech', {
        model: speech.id, input, voice: voiceId, speed: speech.speeds[0], response_format: speech.formats[0],
      }, signal, 'blob')
      if (!/^audio\/(?:wav|wave|x-wav)$/i.test(result.type) || result.size < 44) throw new Error(t('studio.invalidAudio'))
      return result
    }, blob => setAudio({ blob, reply: action === 'speak-reply' }))
  }
  const testCapability = (capability: 'asr' | 'tts', model: string) => {
    setProbe(undefined)
    void run('probe-' + capability, signal => c10Request<ProbeResult>('/multimodal/test', { capability, model }, signal), setProbe)
  }
  const saveSpeech = (enabled: boolean, defaultVoice = view.config.defaultVoice) => {
    setSaved(false)
    void run('config', signal => c10Request<MultimodalView>('/multimodal/config', { ...view.config, enabled, defaultVoice }, signal),
      value => { update(value); setSaved(true) })
  }
  const addDemoWav = () => {
    const samples = Float32Array.from({ length: SAMPLE_RATE }, (_, index) => Math.sin(index / SAMPLE_RATE * Math.PI * 880) * .12)
    setError('')
    changeFile(new File([pcmWav(samples)], demoAudioName, { type: 'audio/wav' }))
  }
  const elapsed = String(Math.floor(capture.elapsed / 60)).padStart(2, '0') + ':' + String(capture.elapsed % 60).padStart(2, '0')

  return <>
    {view.error?.code === 'eac_service_unavailable' ? <div className="c10-inline-notice" role="status">{t('lh.eacModels.maintenance')}</div> : !view.hasKey && <div className="c10-inline-notice" role="status"><span>{t('studio.keyMissing')}</span><Button variant="outline" size="sm" onClick={() => host.navigate('eac')}>{t('nav.eac')}</Button></div>}
    {view.hasKey && !view.eacEnabled && <div className="c10-inline-notice" role="status"><span>{t('studio.channelOff')}</span><Button variant="outline" size="sm" onClick={() => host.navigate('eac')}>{t('nav.eac')}</Button></div>}
    {error && <p className="c10-error" role="alert">{error}</p>}
    {pending && <div className="c10-inline-notice" role="status">{t('studio.working')}<Button variant="ghost" size="sm" onClick={cancel}>{t('studio.cancel')}</Button></div>}
    <div className="c10-studio-grid c10-voice-grid" aria-busy={!!pending} onPlayCapture={event => {
      if (!(event.target instanceof HTMLAudioElement)) return
      for (const player of event.currentTarget.querySelectorAll('audio')) {
        if (player !== event.target && !player.paused) player.pause()
      }
    }}>
      <Card className="c10-panel c10-record-panel">
        <header className="c10-panel-heading"><span className="c10-icon"><Mic size={20} /></span><div><h2>{t('studio.recordTitle')}</h2><p>{t('studio.recordHint')}</p></div></header>
        <div className="c10-wave" data-recording={capture.state === 'recording'} data-testid="recording-wave">
          {capture.state === 'recording' && <canvas ref={capture.canvas} aria-hidden="true" />}
          <span className="c10-wave-status" role="status">{t('studio.record.' + capture.state)}</span>
          <span className="c10-wave-time" aria-label={t('studio.elapsed')}>{elapsed}</span>
        </div>
        <div className="c10-actions">
          <Button disabled={!capture.supported || !!pending || (recording && capture.state !== 'recording')}
            onClick={() => capture.state === 'recording' ? capture.stop() : void capture.start()}>
            {capture.state === 'recording' ? <CircleStop size={16} /> : <Mic size={16} />}{t(capture.state === 'recording' ? 'studio.stop' : 'studio.start')}</Button>
          <Button variant="outline" className="c10-hold" disabled={!capture.supported || !!pending}
            onPointerDown={event => {
              if (event.pointerType !== 'mouse' || event.button !== 0 || recording) return
              event.preventDefault()
              holdPointer.current = event.pointerId
              event.currentTarget.setPointerCapture(event.pointerId)
              void capture.start()
            }}
            onPointerUp={event => {
              if (holdPointer.current !== event.pointerId) return
              holdPointer.current = null
              capture.stop()
            }}
            onLostPointerCapture={event => {
              if (holdPointer.current !== event.pointerId) return
              holdPointer.current = null
              capture.cancel()
            }}
            onClick={event => { if (event.detail === 0 && !recording) void capture.start() }}>
            {t('studio.hold')}</Button>
          {recording && <Button variant="ghost" onClick={capture.cancel}>{t('studio.cancelRecording')}</Button>}
          <Button variant="outline" disabled={working} onClick={() => audioInput.current?.click()}><Upload size={16} />{t('studio.uploadAudio')}</Button>
          <input ref={audioInput} hidden type="file" aria-label={t('studio.uploadAudio')} accept=".wav,audio/wav,audio/x-wav" onChange={event => {
            const candidate = event.target.files?.[0]
            event.target.value = ''
            if (candidate) upload(candidate)
          }} />
          {view.mode === 'demo' && <Button variant="ghost" disabled={working} onClick={addDemoWav}>{t('studio.audioSample')}</Button>}
        </div>
        {!capture.supported && <p className="c10-probe">{t('studio.micUnavailable')}</p>}
        {file && <div className="c10-file"><FileAudio size={16} aria-hidden="true" /><span>{file.name}</span>
          <Button variant="ghost" size="icon" disabled={working} aria-label={t('studio.removeAudio')} onClick={() => changeFile()}><X size={16} /></Button>
          {source.url && <audio ref={source.element} src={source.url} controls preload="metadata" aria-label={t('studio.recordedAudio')} />}
        </div>}
        <div className="c10-actions">
          <Button disabled={working || !file || !canAsr} onClick={transcribe}><AudioLines size={16} />{t('studio.transcribe')}</Button>
          {asr && <Badge tone={asr.status === 'configured' || asr.status === 'mock' ? 'blue' : 'neutral'}>{t('studio.model.' + asr.status)}</Badge>}
        </div>
      </Card>
      <Card className="c10-panel c10-results">
        <header className="c10-panel-heading"><span className="c10-icon"><AudioLines size={20} /></span><div><h2>{t('studio.voiceResult')}</h2><p>{t('studio.voiceResultHint')}</p></div></header>
        <section className="c10-result">
          <h3>{t('studio.transcript')}</h3>
          {transcript ? <><div className="c10-result-text" role="status">{transcript.text || t('studio.emptyTranscript')}</div>
            <div className="c10-source"><span>{asr?.label}{transcript.duration !== undefined ? ' · ' + transcript.duration.toFixed(1) + ' s' : ''}</span>{view.mode === 'demo' && <Badge tone="warning">{t('c10.demo')}</Badge>}</div></>
            : <p>{t('studio.transcriptEmpty')}</p>}
        </section>
        <ModelSelect label={t('studio.textModel')} models={view.chatModels} value={selection.chat} disabled={working} onChange={chat => setSelection({ chat })} />
        <Button disabled={working || !view.forwardEnabled || !transcript?.text.trim() || !selection.chat} onClick={sendText}><Send size={16} />{t('studio.sendText')}</Button>
        <Result title={t('studio.reply')} reply={reply} empty={t('studio.replyEmpty')} mode={view.mode} />
        <Button variant="outline" disabled={working || !canSpeak || !reply?.text.trim() || Array.from(reply.text).length > 1000}
          onClick={() => reply && speak(reply.text, 'speak-reply')}><Volume2 size={16} />{t('studio.speakReply')}</Button>
        {reply && Array.from(reply.text).length > 1000 && <p className="c10-probe">{t('studio.replyTooLong')}</p>}
        {audio?.reply && <Player audio={audio.blob} />}
      </Card>
      <Card className="c10-panel c10-speech-panel">
        <header className="c10-panel-heading"><span className="c10-icon"><Volume2 size={20} /></span><div><h2>{t('studio.speechTitle')}</h2><p>{t('studio.speechHint')}</p></div></header>
        <div className="c10-field-row">
          <Field label={t('studio.voice')}><span className="c10-select"><select value={voice?.id ?? ''} disabled={working || !speech?.voices.length} onChange={event => { setSelection({ voice: event.target.value }); setAudio(undefined) }}>
            {!voice && <option value="">{t('studio.noVoices')}</option>}
            {speech?.voices.map(item => <option key={item.id} value={item.id}>{item.id.split('.').at(-1)} · {t('studio.language.' + item.language)}</option>)}
          </select><ChevronDown size={15} aria-hidden="true" /></span></Field>
          <div className="c10-format"><span>{t('studio.outputFormat')}</span><strong>WAV · {speech?.speeds[0].toFixed(1) ?? '1.0'}×</strong></div>
        </div>
        <Field label={t('studio.speechText')}><textarea value={draft} rows={3} onChange={event => setDraft(event.target.value)} placeholder={t('studio.speechPlaceholder')} aria-invalid={textCount > 1000} /></Field>
        <div className="c10-actions">
          <Button disabled={working || !canSpeak || !draft.trim() || textCount > 1000} onClick={() => speak(draft, 'tts')}><Volume2 size={16} />{t('studio.speak')}</Button>
          <Button variant="outline" disabled={working || !canSpeak || !speech?.voices.some(item => item.language === 'zh-CN')} onClick={() =>
            speak(t('studio.chineseSample'), 'sample', speech?.voices.find(item => item.language === 'zh-CN')?.id)}>{t('studio.tryChinese')}</Button>
          <span className="c10-count">{textCount} / 1000</span>
        </div>
        {audio?.reply === false && <Player audio={audio.blob} />}
      </Card>
      <Card className="c10-panel c10-diagnostics">
        <details>
          <summary>{t('studio.diagnostics')}</summary>
          <div className="c10-stack">
            <ModelSelect label={t('studio.speechTitle')} models={view.speechModels} value={speech?.id ?? ''} disabled={working} onChange={id => { setSelection({ speech: id, voice: '' }); setAudio(undefined) }} />
            <ModelSelect label={t('studio.asrModel')} models={view.asrModels} value={asr?.id ?? ''} disabled={working} onChange={id => { setSelection({ asr: id }); clearTranscript() }} />
            <div className="c10-actions">
              <Button variant="outline" size="sm" disabled={working || !speech} onClick={() => speech && testCapability('tts', speech.id)}>{t('studio.probeTts')}</Button>
              <Button variant="outline" size="sm" disabled={working || !asr} onClick={() => asr && testCapability('asr', asr.id)}>{t('studio.probeAsr')}</Button>
            </div>
            <Probe result={probe} />
            <label className="c10-checkbox"><input type="checkbox" checked={view.config.enabled} disabled={working} onChange={event => saveSpeech(event.target.checked)} />{t('studio.enableAudio')}</label>
            <Button variant="outline" size="sm" disabled={working || !voice || voice.id === view.config.defaultVoice} onClick={() => saveSpeech(view.config.enabled, voice?.id)}>{t('studio.saveVoice')}</Button>
            {saved && <p role="status">{t('notice.saved')}</p>}
          </div>
        </details>
      </Card>
    </div>
  </>
}


async function imageData(file: File) {
  if (file.size > IMAGE_LIMIT) throw new Error(t('studio.imageSize'))
  const signature = new Uint8Array(await file.slice(0, 8).arrayBuffer())
  const png = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => signature[index] === byte)
  const jpeg = signature[0] === 255 && signature[1] === 216 && signature[2] === 255
  if (!((file.type === 'image/png' && png) || (file.type === 'image/jpeg' && jpeg))) throw new Error(t('studio.imageInvalid'))
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(t('studio.imageInvalid')))
    reader.onerror = () => reject(new Error(t('studio.imageInvalid')))
    reader.readAsDataURL(file)
  })
}

function sampleImage() {
  const canvas = document.createElement('canvas')
  canvas.width = 480
  canvas.height = 260
  const brush = canvas.getContext('2d')!
  brush.fillStyle = '#1b2151'
  brush.fillRect(0, 0, 480, 260)
  brush.fillStyle = '#ffd696'
  brush.beginPath()
  brush.arc(344, 94, 50, 0, Math.PI * 2)
  brush.fill()
  for (const { color, points } of [
    { color: '#879fff', points: [[0, 224], [142, 91], [270, 218], [338, 161], [480, 246]] },
    { color: '#4055a8', points: [[0, 249], [92, 212], [235, 245], [402, 191], [480, 225]] },
  ]) {
    brush.fillStyle = color
    brush.beginPath()
    for (const [x, y] of points) brush.lineTo(x, y)
    brush.lineTo(480, 260)
    brush.lineTo(0, 260)
    brush.fill()
  }
  return canvas.toDataURL('image/png')
}

function VisionPanel({ view, modelId, setModelId }: {
  view: MultimodalView; modelId: string; setModelId(id: string): void
}) {
  const [image, setImage] = useState<{ url: string; name: string }>()
  const [prompt, setPrompt] = useState('')
  const [reply, setReply] = useState<StudioReply>()
  const [probe, setProbe] = useState<ProbeResult>()
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const { pending, error, setError, cancel, run } = useManagementAction()
  const candidates = view.chatModels.filter(model => model.vision === true)
  const model = candidates.find(candidate => candidate.id === modelId)
  const accept = (files: FileList | File[]) => {
    if (pending) return
    if (files.length !== 1) { setError(t('studio.singleImage')); return }
    const file = files[0]
    void run('image', () => imageData(file), url => { setImage({ name: file.name, url }); setReply(undefined) })
  }
  const clear = () => { setImage(undefined); setReply(undefined); setError('') }
  const send = () => {
    if (!image || !prompt.trim() || !model || !view.forwardEnabled) return
    void run('vision', signal => c10Request<StudioReply>('/multimodal/vision', {
      model: model.id,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image.url, detail: 'auto' } }] }],
    }, signal), setReply)
  }
  return <>
    {error && <p className="c10-error" role="alert">{error}</p>}
    {pending && <div className="c10-inline-notice" role="status">{t('studio.working')}<Button variant="ghost" size="sm" onClick={cancel}>{t('studio.cancel')}</Button></div>}
    <div className="c10-studio-grid" aria-busy={!!pending} onPaste={event => {
      if (!event.clipboardData.files.length) return
      event.preventDefault()
      accept(event.clipboardData.files)
    }}>
      <Card className="c10-panel">
        <header className="c10-panel-heading"><span className="c10-icon"><ImagePlus size={20} /></span><div><h2>{t('studio.imageTitle')}</h2><p>{t('studio.imageHint')}</p></div></header>
        <div className="c10-image-drop" data-dragging={dragging} data-testid="image-drop"
          onDragEnter={event => { event.preventDefault(); dragDepth.current++; setDragging(true) }}
          onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = pending ? 'none' : 'copy' }}
          onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); setDragging(dragDepth.current > 0) }}
          onDrop={event => {
            event.preventDefault()
            dragDepth.current = 0
            setDragging(false)
            if (event.dataTransfer.files.length) accept(event.dataTransfer.files)
          }}>
          {image ? <><img src={image.url} alt={t('studio.previewAlt')} onError={() => { clear(); setError(t('studio.imageInvalid')) }} />
            <div className="c10-image-caption"><span>{image.name}</span><Button size="icon" variant="ghost" aria-label={t('studio.removeImage')} disabled={!!pending} onClick={clear}><X size={16} /></Button></div></>
            : <div className="c10-image-empty"><ImagePlus size={28} aria-hidden="true" /><strong>{t('studio.imageEmpty')}</strong><span>{t('studio.imageLimits')}</span></div>}
        </div>
        <div className="c10-actions">
          <Button variant="outline" disabled={!!pending} onClick={() => input.current?.click()}><Upload size={16} />{t(image ? 'studio.replaceImage' : 'studio.chooseImage')}</Button>
          <Button variant="ghost" disabled={!!pending} onClick={() => {
            setError('')
            setImage({ name: 'ofm-landscape.png', url: sampleImage() })
            setReply(undefined)
            setPrompt(previous => previous || t('studio.imageSamplePrompt'))
          }}>{t('studio.imageSample')}</Button>
          <input ref={input} hidden type="file" aria-label={t('studio.chooseImage')} accept="image/png,image/jpeg" onChange={event => {
            const files = Array.from(event.target.files ?? [])
            event.target.value = ''
            if (files.length) accept(files)
          }} />
        </div>
        <Field label={t('studio.prompt')}><textarea rows={3} maxLength={4000} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder={t('studio.imageSamplePrompt')} /></Field>
        <ModelSelect explicit label={t('studio.visionModel')} models={candidates.map(candidate => ({ ...candidate,
          label: candidate.label + ' · ' + t(candidate.local ? 'studio.local' : 'studio.cloud'),
        }))} value={model?.id ?? ''} disabled={!!pending} onChange={id => { setModelId(id); setProbe(undefined) }} />
        {!candidates.length && <p className="c10-probe">{t('studio.visionEmpty')}</p>}
        {model && <p className="c10-probe">{t(model.local ? 'studio.localImage' : 'studio.cloudImage')}</p>}
        <div className="c10-actions">
          <Button disabled={!!pending || !view.forwardEnabled || !model || !prompt.trim() || !image} onClick={send}><Send size={16} />{t('studio.analyze')}</Button>
          {model?.id === CLOUD_VISION && <Button variant="outline" size="sm" disabled={!!pending} onClick={() => {
            void run('probe-vision', signal => c10Request<ProbeResult>('/multimodal/test', { model: model.id, capability: 'vision' }, signal), setProbe)
          }}>{t('studio.probeVision')}</Button>}
        </div>
        <Probe result={probe} />
      </Card>
      <Card className="c10-panel c10-results">
        <header className="c10-panel-heading"><span className="c10-icon"><AudioLines size={20} /></span><div><h2>{t('studio.visionResult')}</h2><p>{t('studio.visionResultHint')}</p></div></header>
        <Result title={t('studio.analysis')} reply={reply} empty={t('studio.analysisEmpty')} mode={view.mode} />
      </Card>
    </div>
  </>
}

type Tab = 'voice' | 'vision'
const tabs: Tab[] = ['voice', 'vision']
const initialVoice: VoiceSelection = { asr: '', speech: '', voice: '', chat: '' }

function initialChat(models: ChatModel[], preferred: string | null) {
  return models.find(row => row.id === preferred)?.id ?? models[0]?.id ?? ''
}

export default function MultimodalStudio({ host }: { host: Host }) {
  const [view, setView] = useState<MultimodalView>()
  const [tab, setTab] = useState<Tab>('voice')
  const [selection, setSelection] = useState<VoiceSelection>(initialVoice)
  const [visionId, setVisionId] = useState('')
  const [access, setAccess] = useState(false)
  const { run, error, pending } = useManagementAction()
  const ids = useId()
  const tabsRef = useRef<Record<Tab, HTMLButtonElement | null>>({ voice: null, vision: null })
  const reload = () => run('load', async signal => {
    const [view, local] = await Promise.all([
      c10Request<MultimodalView>('/multimodal', undefined, signal),
      c10Request<LocalModelsView>('/local-models', undefined, signal).catch(() => undefined),
    ])
    return { view, local }
  }, value => {
    setView(value.view)
    setSelection(current => ({
      ...current,
      chat: value.view.chatModels.some(model => model.id === current.chat) ? current.chat
        : initialChat(value.view.chatModels, value.local?.defaultModelId ?? null),
    }))
  })
  useEffect(() => { void reload() }, [run])
  const handleKeys = (event: KeyboardEvent<HTMLButtonElement>, current: Tab) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs.find(option => option !== current)!
    event.preventDefault()
    setTab(next)
    tabsRef.current[next]?.focus()
  }

  return <div className="c10-studio" data-testid="multimodal-studio">
    <header className="c10-studio-heading">
      <div><div className="c10-studio-title"><h1>{t('nav.studio')}</h1>{view?.mode === 'demo' && <Badge dot tone="warning">{t('c10.demo')}</Badge>}</div>
        <p>{t('studio.subtitle')}</p></div>
      <Button variant="outline" disabled={!view} onClick={event => { event.currentTarget.focus(); setAccess(true) }}><Cable size={16} />{t('access.open')}</Button>
    </header>
    {pending && <p role="status">{t('ui.loading')}</p>}
    {error && <div className="c10-inline-notice"><p className="c10-error" role="alert">{error}</p><Button variant="outline" onClick={() => void reload()}>{t('action.retry')}</Button></div>}
    {view && <>
      {!view.forwardEnabled && <div className="c10-inline-notice" role="status"><span>{t('studio.forwardOff')}</span><Button size="sm" variant="outline" onClick={() => host.navigate('settings')}>{t('nav.settings')}</Button></div>}
      <div className="c10-segments c10-studio-tabs" role="tablist" aria-label={t('nav.studio')}>
        {tabs.map(id => {
          const Icon = id === 'voice' ? AudioLines : ImagePlus
          return <button type="button" role="tab" key={id} id={ids + id}
            ref={element => { tabsRef.current[id] = element }}
            aria-selected={tab === id} aria-controls={ids + id + '-panel'} tabIndex={tab === id ? 0 : -1}
            onKeyDown={event => handleKeys(event, id)} onClick={() => setTab(id)}><Icon size={16} />{t('studio.tab.' + id)}</button>
        })}
      </div>
      {tabs.map(id => <div role="tabpanel" id={ids + id + '-panel'} key={id} aria-labelledby={ids + id} hidden={id !== tab}>
        {id === tab && (id === 'voice'
          ? <VoicePanel view={view} host={host} selection={selection} setSelection={patch => setSelection(current => ({ ...current, ...patch }))} update={setView} />
          : <VisionPanel view={view} modelId={visionId} setModelId={setVisionId} />)}
      </div>)}
      {access && <AgentAccessDrawer view={view} chatId={selection.chat} visionId={visionId} speechId={selection.speech} asrId={selection.asr} copy={host.copy} onClose={() => setAccess(false)} />}
    </>}
  </div>
}
