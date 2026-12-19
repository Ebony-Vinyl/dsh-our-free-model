import {
  Brain,
  Check,
  ChevronDown,
  CircleAlert,
  FileText,
  Globe,
  LoaderCircle,
  Mic,
  MicOff,
  Paperclip,
  Search,
  Send,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import type { MobileModel } from '../types'
import { Sheet, cx, haptic } from '../ui'
import {
  acceptedFileTypes,
  capabilityLabel,
  compressImage,
  createSpeechRecognition,
  fileToDataUrl,
  isImageFile,
  modelAvailable,
  speechRecognitionAvailable,
  textFileToDataUrl,
} from './chatUtils'
import type { SpeechRecognitionLike } from './chatUtils'

export interface ComposerAttachment {
  id: string
  name: string
  mime: string
  size: number
  dataUrl: string
  previewUrl?: string
}

interface ComposerProps {
  models: MobileModel[]
  model: string
  reasoningEffort: string
  search: boolean
  streaming: boolean
  online: boolean
  characterName?: string
  onModelChange(model: string): void
  onReasoningEffortChange(effort: string): void
  onSearchChange(value: boolean): void
  onSend(text: string, attachments: ComposerAttachment[]): void
  onStop(): void
  onToast(message: string): void
  placeholder: string
}

const EFFORTS = [
  { value: 'off', zh: '关闭', en: 'Off' },
  { value: 'minimal', zh: '极简', en: 'Minimal' },
  { value: 'low', zh: '低', en: 'Low' },
  { value: 'medium', zh: '中', en: 'Medium' },
  { value: 'high', zh: '高', en: 'High' },
  { value: 'xhigh', zh: '很高', en: 'XHigh' },
  { value: 'max', zh: '最大', en: 'Max' },
]

type ModelFilter = 'all' | 'available' | 'reasoning' | 'vision'

function ModelSheet({
  open,
  onClose,
  models,
  selected,
  effort,
  onSelect,
  onEffort,
  lang,
}: {
  open: boolean
  onClose(): void
  models: MobileModel[]
  selected: string
  effort: string
  onSelect(model: string): void
  onEffort(effort: string): void
  lang: 'zh' | 'en'
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ModelFilter>('all')
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return models.filter(model => {
      if (needle && !`${model.name} ${model.id} ${model.channel}`.toLowerCase().includes(needle)) return false
      if (filter === 'available' && !modelAvailable(model)) return false
      if (filter === 'reasoning' && !model.reasoning) return false
      if (filter === 'vision' && !model.vision) return false
      return true
    })
  }, [filter, models, query])
  const tr = (zh: string, en: string) => lang === 'en' ? en : zh

  return (
    <Sheet open={open} onClose={onClose} title={tr('选择模型', 'Choose model')} size="large">
      <div className="mc-model-sheet">
        <label className="mc-search-field">
          <Search size={17} aria-hidden="true" />
          <input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={tr('搜索模型或渠道', 'Search models or channels')}
            aria-label={tr('搜索模型', 'Search models')}
          />
          {query ? <button type="button" aria-label={tr('清空搜索', 'Clear search')} onClick={() => setQuery('')}><X size={15} /></button> : null}
        </label>
        <div className="mc-filter-row" role="radiogroup" aria-label={tr('筛选模型', 'Filter models')}>
          {([
            ['all', tr('全部', 'All')],
            ['available', tr('可用', 'Available')],
            ['reasoning', tr('推理', 'Reasoning')],
            ['vision', tr('视觉', 'Vision')],
          ] as [ModelFilter, string][]).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={filter === value}
              className={filter === value ? 'is-selected' : undefined}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="mc-effort-section">
          <div className="mc-sheet-label">{tr('思考强度', 'Reasoning effort')}</div>
          <div className="mc-effort-row" role="radiogroup" aria-label={tr('思考强度', 'Reasoning effort')}>
            {EFFORTS.map(item => (
              <button
                key={item.value}
                type="button"
                role="radio"
                aria-checked={effort === item.value}
                className={effort === item.value ? 'is-selected' : undefined}
                onClick={() => onEffort(item.value)}
              >
                {lang === 'en' ? item.en : item.zh}
              </button>
            ))}
          </div>
        </div>
        <div className="mc-model-list" role="listbox" aria-label={tr('模型', 'Models')}>
          {rows.map(model => {
            const active = model.id === selected
            const available = modelAvailable(model)
            const context = capabilityLabel(model.contextWindow)
            return (
              <button
                key={model.id}
                type="button"
                role="option"
                aria-selected={active}
                className={cx('mc-model-row', active && 'is-selected')}
                onClick={() => {
                  haptic(6)
                  onSelect(model.id)
                  onClose()
                }}
              >
                <span className="mc-model-main">
                  <strong>{model.name || model.id}</strong>
                  <small>{model.channel || model.id}</small>
                  <span className="mc-model-badges">
                    {model.reasoning ? <em>推理</em> : null}
                    {model.vision ? <em>视觉</em> : null}
                    {context ? <em>{context} ctx</em> : null}
                    {model.maxOutput ? <em>{capabilityLabel(model.maxOutput)} out</em> : null}
                    {!available ? <em className="is-muted">不可用</em> : null}
                  </span>
                </span>
                {active ? <Check size={19} /> : null}
              </button>
            )
          })}
          {!rows.length ? (
            <div className="mc-model-empty">
              <Search size={26} />
              <strong>{tr('没有匹配的模型', 'No matching models')}</strong>
              <span>{tr('调整搜索或筛选条件', 'Adjust search or filters')}</span>
            </div>
          ) : null}
        </div>
      </div>
    </Sheet>
  )
}

export function Composer({
  models,
  model,
  reasoningEffort,
  search,
  streaming,
  online,
  characterName,
  onModelChange,
  onReasoningEffortChange,
  onSearchChange,
  onSend,
  onStop,
  onToast,
  placeholder,
}: ComposerProps) {
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [modelOpen, setModelOpen] = useState(false)
  const [fileError, setFileError] = useState('')
  const [voiceError, setVoiceError] = useState('')
  const [voiceStatus, setVoiceStatus] = useState<'idle' | 'listening'>('idle')
  const [voiceSeconds, setVoiceSeconds] = useState(0)
  const [uploading, setUploading] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const baseTextRef = useRef('')
  const voiceBaseRef = useRef('')
  const composingRef = useRef(false)
  const hadResultRef = useRef(false)
  const addFilesRef = useRef<(files: File[]) => Promise<void>>(async () => {})
  const latest = useRef({ text, attachments, online, streaming, onSend })
  latest.current = { text, attachments, online, streaming, onSend }
  const sendHandledByPointer = useRef(false)
  const voiceAvailable = speechRecognitionAvailable()
  const selectedModel = models.find(item => item.id === model)
  const thinking = reasoningEffort !== 'off'
  const canSend = online && !streaming && (text.trim().length > 0 || attachments.length > 0)
  const lang = document.documentElement.lang?.startsWith('en') ? 'en' : 'zh'

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    const limit = Math.min(336, Math.max(120, window.innerHeight - 190))
    textarea.style.height = `${Math.min(textarea.scrollHeight, limit)}px`
    textarea.style.overflowY = textarea.scrollHeight > limit ? 'auto' : 'hidden'
  }, [text])

  useEffect(() => {
    const node = togglesRef.current
    if (!node) return
    const update = () => {
      node.classList.remove('is-collapsed')
      const shouldCollapse = node.scrollWidth > node.clientWidth + 1
      node.classList.toggle('is-collapsed', shouldCollapse)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [characterName, model, reasoningEffort, search, models.length])

  useEffect(() => () => {
    try { recognitionRef.current?.abort() } catch { /* already stopped */ }
    recognitionRef.current = null
  }, [])

  useEffect(() => {
    if (voiceStatus !== 'listening') {
      setVoiceSeconds(0)
      return
    }
    const started = Date.now()
    const timer = window.setInterval(() => {
      setVoiceSeconds(Math.floor((Date.now() - started) / 1000))
    }, 500)
    return () => window.clearInterval(timer)
  }, [voiceStatus])

  const stopVoice = useCallback(() => {
    try { recognitionRef.current?.abort() } catch { /* already stopped */ }
    recognitionRef.current = null
    voiceBaseRef.current = ''
    composingRef.current = false
    setVoiceStatus('idle')
  }, [])

  const toggleVoice = () => {
    if (!voiceAvailable) {
      setVoiceError(lang === 'en' ? 'Speech recognition is unavailable in this browser. Use your keyboard microphone instead.' : '当前浏览器不支持 Web Speech 语音识别，请使用系统输入法语音输入。')
      onToast('当前浏览器不支持语音识别')
      return
    }
    if (voiceStatus === 'listening') {
      stopVoice()
      return
    }
    setVoiceError('')
    const recognition = createSpeechRecognition()
    if (!recognition) return
    recognitionRef.current = recognition
    baseTextRef.current = ''
    voiceBaseRef.current = text
    composingRef.current = true
    hadResultRef.current = false
    recognition.onresult = event => {
      hadResultRef.current = true
      let finalText = ''
      let interim = ''
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index]
        if (result.isFinal) finalText += result[0].transcript
        else interim += result[0].transcript
      }
      setText(`${voiceBaseRef.current}${baseTextRef.current}${finalText}${interim}`)
      if (finalText) baseTextRef.current = `${baseTextRef.current}${finalText}`
    }
    recognition.onerror = event => {
      const code = event.error ?? ''
      if (!hadResultRef.current) setText(voiceBaseRef.current)
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceError(lang === 'en' ? 'Microphone permission was denied. Allow microphone access in browser settings.' : '麦克风权限被拒绝，请在浏览器设置中允许麦克风访问。')
      } else if (code === 'no-speech') {
        setVoiceError(lang === 'en' ? 'No speech detected. Please try again.' : '没有听到语音，请再试一次。')
      } else if (code !== 'aborted') {
        setVoiceError(lang === 'en' ? 'Voice recognition stopped unexpectedly. Please retry.' : '语音识别中断，请重试。')
      }
      setVoiceStatus('idle')
      recognitionRef.current = null
    }
    recognition.onend = () => {
      composingRef.current = false
      if (!hadResultRef.current) {
        setText(voiceBaseRef.current)
        setVoiceError(lang === 'en' ? 'No speech was recognized. Check microphone permission and retry.' : '没有识别到语音，请检查麦克风权限后重试。')
      }
      setVoiceStatus('idle')
      recognitionRef.current = null
    }
    try {
      recognition.start()
      baseTextRef.current = ''
      voiceBaseRef.current = text
      setVoiceStatus('listening')
      textareaRef.current?.blur()
      haptic(10)
    } catch {
      setVoiceError(lang === 'en' ? 'Unable to start speech recognition. Check microphone permission.' : '无法启动语音识别，请检查麦克风权限。')
      setVoiceStatus('idle')
      recognitionRef.current = null
    }
  }

  const addFiles = async (files: File[]) => {
    setFileError('')
    if (!files.length) return
    setUploading(true)
    const next: ComposerAttachment[] = []
    for (const file of files.slice(0, Math.max(0, 8 - attachments.length))) {
      try {
        const uniqueId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        if (isImageFile(file)) {
          if (file.size > 12 * 1024 * 1024) throw new Error('图片不能超过 12MB / Image exceeds 12MB')
          const compressed = await compressImage(file)
          if (compressed.size > 8 * 1024 * 1024) throw new Error('压缩后图片仍超过 8MB / Image exceeds 8MB')
          next.push({
            id: uniqueId,
            name: file.name || 'image',
            mime: compressed.mime,
            size: compressed.size,
            dataUrl: compressed.dataUrl,
            previewUrl: compressed.dataUrl,
          })
        } else if (file.type === 'application/pdf') {
          if (file.size > 8 * 1024 * 1024) throw new Error('PDF 不能超过 8MB / PDF exceeds 8MB')
          next.push({
            id: uniqueId,
            name: file.name,
            mime: file.type,
            size: file.size,
            dataUrl: await fileToDataUrl(file),
          })
        } else if (file.type === 'text/plain' || /\.(txt|md|csv|json|log)$/i.test(file.name)) {
          if (file.size > 512 * 1024) throw new Error('文本文件不能超过 512KB / Text file exceeds 512KB')
          const dataUrl = await textFileToDataUrl(file)
          next.push({
            id: uniqueId,
            name: file.name,
            mime: 'text/plain',
            size: file.size,
            dataUrl,
          })
        } else if (/\.(docx|xlsx|pptx)$/i.test(file.name)) {
          if (file.size > 8 * 1024 * 1024) throw new Error('Office 文件不能超过 8MB / Office file exceeds 8MB')
          next.push({
            id: uniqueId,
            name: file.name,
            mime: 'application/octet-stream',
            size: file.size,
            dataUrl: await fileToDataUrl(file),
          })
        } else {
          throw new Error('仅支持图片、PDF、DOCX、XLSX、PPTX 与文本文件 / Supports images, PDF, DOCX, XLSX, PPTX, and text files')
        }
      } catch (reason) {
        setFileError(reason instanceof Error ? reason.message : '无法读取附件')
      }
    }
    if (next.length) setAttachments(current => [...current, ...next].slice(0, 8))
    setUploading(false)
  }

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    void addFiles(Array.from(event.target.files ?? []))
    event.target.value = ''
  }
  addFilesRef.current = addFiles

  const submit = useCallback(() => {
    const snapshot = latest.current
    const message = snapshot.text.trim()
    const files = snapshot.attachments
    if (sendHandledByPointer.current) return
    if (!snapshot.online || snapshot.streaming || (!message && files.length === 0)) return
    sendHandledByPointer.current = true
    window.setTimeout(() => { sendHandledByPointer.current = false }, 0)
    setText('')
    setAttachments([])
    setFileError('')
    stopVoice()
    haptic(8)
    snapshot.onSend(message, files)
    textareaRef.current?.blur()
  }, [stopVoice])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return
    const composing = event.nativeEvent.isComposing || event.keyCode === 229
    if (composing) return
    if (event.shiftKey) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    submit()
  }, [submit])

  return (
    <div className={cx('mc-composer', streaming && 'is-streaming')}>
      {characterName ? <div className="mc-composer-character"><span>角色</span><strong>{characterName}</strong></div> : null}
      {attachments.length ? (
        <div className="mc-draft-attachments" aria-label="Attachments">
          {attachments.map(file => (
            <div key={file.id} className="mc-draft-attachment">
              {file.previewUrl ? (
                <img src={file.previewUrl} alt={file.name} />
              ) : (
                <div className="mc-draft-doc">
                  <FileText size={22} />
                  <span>{file.name.split('.').pop()?.slice(0, 4).toUpperCase() || 'FILE'}</span>
                </div>
              )}
              <button
                type="button"
                aria-label={`Remove ${file.name}`}
                onClick={() => setAttachments(current => current.filter(item => item.id !== file.id))}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="mc-composer-input-wrap">
        <textarea
          ref={textareaRef}
          className={cx('mc-composer-input', voiceStatus === 'listening' && 'is-listening')}
          value={text}
          onChange={event => setText(event.target.value)}
          onKeyDown={onKeyDown}
          onPointerDown={event => {
            if (document.activeElement === event.currentTarget) return
            event.preventDefault()
            event.currentTarget.focus({ preventScroll: true })
          }}
          onPaste={event => {
            const files = Array.from(event.clipboardData.files)
            if (!files.length) return
            event.preventDefault()
            void addFilesRef.current(files)
          }}
          placeholder={placeholder}
          rows={1}
          aria-label={placeholder}
          enterKeyHint="send"
        />
        {voiceStatus === 'listening' ? (
          <div className="mc-voice-live" role="status" aria-live="polite">
            <span className="mc-spectrum" aria-hidden="true">
              {Array.from({ length: 9 }).map((_, index) => <i key={index} style={{ animationDelay: `${index * 70}ms` }} />)}
            </span>
            <span>{lang === 'en' ? `Listening… ${voiceSeconds}s · Tap mic to stop` : `正在聆听… ${voiceSeconds}s · 再次点击麦克风结束`}</span>
          </div>
        ) : null}
      </div>
      {fileError ? <div className="mc-composer-error" role="alert"><CircleAlert size={14} /><span>{fileError}</span></div> : null}
      {voiceError ? (
        <div className="mc-composer-error" role="alert">
          <MicOff size={14} />
          <span>{voiceError}</span>
          <button type="button" onClick={() => setVoiceError('')}>关闭</button>
        </div>
      ) : null}
      {!online ? <div className="mc-composer-error"><CircleAlert size={14} /><span>当前离线，联网后发送 / Offline — reconnect to send</span></div> : null}
      <div className="mc-composer-toolbar">
        <div ref={togglesRef} className="mc-composer-toggles">
          <button type="button" className="mc-model-button" onClick={() => setModelOpen(true)} aria-label="选择模型" title={selectedModel?.name || model || '模型'}>
            <SlidersHorizontal size={14} />
            <span className="mc-model-label">{selectedModel?.name || model || '模型'}</span>
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className={cx('mc-toggle-pill', thinking && 'is-selected')}
            aria-pressed={thinking}
            aria-label="深度思考"
            title="先思考后回答"
            onClick={() => onReasoningEffortChange(thinking ? 'off' : (reasoningEffort === 'off' ? 'medium' : reasoningEffort))}
          >
            <Brain size={14} />
            <span>DeepThink</span>
          </button>
          <button
            type="button"
            className={cx('mc-toggle-pill', search && 'is-selected')}
            aria-pressed={search}
            aria-label="联网搜索"
            title="联网搜索后回答"
            onClick={() => onSearchChange(!search)}
          >
            <Globe size={14} />
            <span>联网搜索</span>
          </button>
        </div>
        <div className="mc-composer-actions">
          <button
            type="button"
            className={cx('mc-composer-icon', voiceStatus === 'listening' && 'is-recording', !voiceAvailable && 'is-unavailable')}
            aria-label={voiceStatus === 'listening' ? '停止语音输入' : '语音输入'}
            aria-pressed={voiceStatus === 'listening'}
            onPointerDown={event => { event.preventDefault(); toggleVoice() }}
          >
            {voiceAvailable ? <Mic size={19} /> : <MicOff size={19} />}
          </button>
          <button type="button" className="mc-composer-icon" aria-label="添加附件" disabled={uploading} onPointerDown={event => { event.preventDefault(); fileInputRef.current?.click() }}>
            {uploading ? <LoaderCircle size={18} className="m-spin" /> : <Paperclip size={19} />}
          </button>
          <input ref={fileInputRef} type="file" multiple hidden accept={acceptedFileTypes} onChange={onFileChange} />
          {streaming ? (
            <button type="button" className="mc-send-button is-stop" aria-label="停止生成" disabled={!online} onPointerDown={event => { event.preventDefault(); onStop() }}>
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              className={cx('mc-send-button', !canSend && 'is-disabled')}
              aria-label="发送消息"
              aria-disabled={!canSend}
              disabled={!canSend || uploading}
              onClick={submit}
            >
              <Send size={16} />
            </button>
          )}
        </div>
      </div>
      <ModelSheet
        open={modelOpen}
        onClose={() => setModelOpen(false)}
        models={models}
        selected={model}
        effort={reasoningEffort}
        onSelect={onModelChange}
        onEffort={onReasoningEffortChange}
        lang={lang}
      />
    </div>
  )
}
