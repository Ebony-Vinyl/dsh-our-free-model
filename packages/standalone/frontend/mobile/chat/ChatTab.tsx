import './../chat.css'
import {
  Menu,
  MessageCirclePlus,
  Settings2,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { mobileApi, streamChat } from '../api'
import { useMobileRuntime } from '../state'
import type { ChatRecord, ChatStreamInput, MessageNode } from '../types'
import { Button, IconButton, cx, useToast } from '../ui'
import { Composer } from './Composer'
import type { ComposerAttachment } from './Composer'
import { HistoryDrawer } from './HistoryDrawer'
import { MessageList } from './MessageList'
import { SessionSettingsSheet } from './SessionSettingsSheet'
import {
  activePath,
  copyText,
  deepestLeaf,
  downloadText,
  exportChatText,
  fileToDataUrl,
  shareChat,
} from './chatUtils'

const STREAM_PHASE: Record<string, [string, string]> = {
  searching: ['正在联网搜索…', 'Searching the web…'],
  reading: ['正在阅读来源…', 'Reading sources…'],
  thinking: ['正在思考…', 'Thinking…'],
  composing: ['正在整理回答…', 'Composing answer…'],
  saving: ['正在保存…', 'Saving…'],
  search_failed: ['搜索失败，继续生成回答…', 'Search failed — continuing…'],
}

export function ChatTab() {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const { text, library, summary, online, chatIntent } = runtime
  const [chat, setChat] = useState<ChatRecord | null>(null)
  const [loadingChat, setLoadingChat] = useState(false)
  const [chatError, setChatError] = useState('')
  const [model, setModel] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState('off')
  const [search, setSearch] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [statusPhase, setStatusPhase] = useState('')
  const [statusMessage, setStatusMessage] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [historyKey, setHistoryKey] = useState(0)
  const [scrollSignal, setScrollSignal] = useState(0)
  const [intentBusy, setIntentBusy] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const streamBufferRef = useRef<{ nodeId: string; content: string; reasoning: string; timer: number | null }>({
    nodeId: '',
    content: '',
    reasoning: '',
    timer: null,
  })
  const activeChatRef = useRef<string | null>(null)
  const activeNodeRef = useRef('')

  const models = useMemo(() => {
    const catalog = summary?.catalog ?? []
    return [...catalog].sort((left, right) => {
      const leftAvailable = left.routable !== false ? 0 : 1
      const rightAvailable = right.routable !== false ? 0 : 1
      return leftAvailable - rightAvailable || (left.name || left.id).localeCompare(right.name || right.id)
    })
  }, [summary?.catalog])
  const defaultModel = library?.settings?.defaultModel || models.find(item => item.routable)?.id || models[0]?.id || ''
  const activeModel = model || chat?.model || defaultModel
  const path = useMemo(() => chat ? activePath(chat) : [], [chat])
  const characterName = useMemo(() => {
    const id = chat?.characterId ?? chat?.characterIds?.[0]
    return library?.characters.find(item => item.id === id)?.name
  }, [chat?.characterId, chat?.characterIds, library?.characters])

  const clearStreamBuffer = useCallback(() => {
    if (streamBufferRef.current.timer) window.clearTimeout(streamBufferRef.current.timer)
    streamBufferRef.current = { nodeId: '', content: '', reasoning: '', timer: null }
  }, [])

  const flushStreamBuffer = useCallback(() => {
    const buffer = streamBufferRef.current
    if (buffer.timer) window.clearTimeout(buffer.timer)
    const content = buffer.content
    const reasoning = buffer.reasoning
    const nodeId = buffer.nodeId
    streamBufferRef.current = { nodeId, content: '', reasoning: '', timer: null }
    if (!nodeId || (!content && !reasoning)) return
    setChat(current => current ? {
      ...current,
      nodes: current.nodes.map(node => node.id === nodeId
        ? { ...node, content: node.content + content, reasoning: node.reasoning + reasoning }
        : node),
    } : current)
  }, [])

  const refreshHistory = useCallback(() => {
    setHistoryKey(value => value + 1)
    void runtime.refreshLibrary().catch(() => {})
  }, [runtime])

  const loadChat = useCallback(async (id: string, options: { quiet?: boolean; signal?: AbortSignal } = {}) => {
    if (!options.quiet) setLoadingChat(true)
    setChatError('')
    try {
      const value = await mobileApi.chat(id, options.signal)
      if (options.signal?.aborted) return null
      activeChatRef.current = value.id
      setChat(value)
      setModel(value.model || defaultModel)
      return value
    } catch (reason) {
      if (options.signal?.aborted) return null
      setChatError(reason instanceof Error ? reason.message : text('无法加载会话', 'Unable to load chat'))
      return null
    } finally {
      if (!options.quiet) setLoadingChat(false)
    }
  }, [defaultModel, text])

  useEffect(() => {
    setModel(current => current || defaultModel)
  }, [defaultModel])

  useEffect(() => {
    if (chat) setReasoningEffort(chat.reasoningEffort ?? 'off')
  }, [chat?.id, chat?.reasoningEffort])

  useEffect(() => () => {
    abortRef.current?.abort()
    clearStreamBuffer()
  }, [clearStreamBuffer])

  useEffect(() => {
    if (!chatIntent) return
    let cancelled = false
    setIntentBusy(true)
    void (async () => {
      try {
        if (chatIntent.chatId) {
          const loaded = await loadChat(chatIntent.chatId)
          if (!cancelled && loaded) runtime.consumeChatIntent()
        } else if (chatIntent.characterId || chatIntent.create) {
          const created = await mobileApi.createChat({
            model: activeModel || defaultModel || null,
            characterId: chatIntent.characterId ?? null,
            initialGreeting: true,
        personaId: library?.settings?.defaultPersonaId ?? null,
        presetId: library?.settings?.defaultPresetId ?? null,
        authorNote: library?.settings?.authorNote ?? '',
          })
          if (cancelled) return
          setChat(created)
          activeChatRef.current = created.id
          setModel(created.model || activeModel || defaultModel)
          setScrollSignal(value => value + 1)
          runtime.consumeChatIntent()
          refreshHistory()
        } else {
          setChat(null)
          activeChatRef.current = null
          runtime.consumeChatIntent()
        }
      } catch (reason) {
        if (!cancelled) {
          toast.show(reason instanceof Error ? reason.message : text('无法开始对话', 'Unable to start chat'), 'danger')
          runtime.consumeChatIntent()
        }
      } finally {
        if (!cancelled) setIntentBusy(false)
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatIntent?.nonce])

  const updateNodeLocal = (nodeId: string, patch: Partial<MessageNode>) => {
    setChat(current => current ? {
      ...current,
      nodes: current.nodes.map(node => node.id === nodeId ? { ...node, ...patch } : node),
    } : current)
  }

  const runStream = useCallback(async (
    input: ChatStreamInput,
    optimistic?: { userText: string; attachments?: { name: string; mime: string; size: number }[] },
  ) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    clearStreamBuffer()
    setStreaming(true)
    setStatusPhase('')
    setStatusMessage('')
    setChatError('')
    let streamChatId = input.chatId
    let assistantId = ''
    let finished = false
    let streamError = false
    const optimisticUserId = optimistic ? `temp-user-${Date.now()}` : ''
    const optimisticAssistantId = optimistic ? `temp-assistant-${Date.now()}` : ''
    const optimisticRefs = { user: optimisticUserId, assistant: optimisticAssistantId }
    if (optimistic && input.chatId) {
      const timestamp = new Date().toISOString()
      setChat(current => current && current.id === input.chatId ? {
        ...current,
        activeLeafId: optimisticAssistantId,
        updatedAt: timestamp,
        lastMessageAt: timestamp,
        nodes: [
          ...current.nodes,
          {
            id: optimisticUserId,
            parentId: input.parentId,
            role: 'user',
            content: optimistic.userText,
            reasoning: '',
            attachments: [],
            sources: [],
            state: 'done',
            model: input.model,
            characterId: current.characterId,
            reasoningEffort: input.options?.reasoningEffort ?? null,
            error: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          {
            id: optimisticAssistantId,
            parentId: optimisticUserId,
            role: 'assistant',
            content: '',
            reasoning: '',
            attachments: [],
            sources: [],
            state: 'streaming',
            model: input.model,
            characterId: current.characterId,
            reasoningEffort: input.options?.reasoningEffort ?? null,
            error: null,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
      } : current)
      activeNodeRef.current = optimisticAssistantId
    }
    const ensureChat = (eventChatId: string, title?: string) => {
      streamChatId = eventChatId
      if (!activeChatRef.current) {
        activeChatRef.current = eventChatId
        setChat(current => current ?? {
          schemaVersion: 1,
          id: eventChatId,
          title: title || text('新对话', 'New chat'),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastMessageAt: new Date().toISOString(),
          model: input.model,
          characterId: input.overrides?.characterId ?? null,
          characterIds: input.overrides?.characterIds ?? [],
          personaId: input.overrides?.personaId ?? null,
          lorebookIds: input.overrides?.lorebookIds ?? [],
          presetId: input.overrides?.presetId ?? null,
          regexScriptIds: input.overrides?.regexScriptIds ?? [],
          activeLeafId: null,
          nodes: [],
          pinned: false,
          archived: false,
          folderId: null,
          tags: [],
          summary: '',
          summaryUpdatedAt: null,
          authorNote: input.overrides?.authorNote ?? '',
          meta: {},
        })
      }
    }
    try {
      await streamChat(input, controller.signal, event => {
        if (controller.signal.aborted) return
        if (event.type === 'start') {
          ensureChat(event.chatId, event.title)
          assistantId = event.assistantNode.id
          activeNodeRef.current = assistantId
          streamBufferRef.current = { nodeId: assistantId, content: '', reasoning: '', timer: null }
          setChat(current => {
            if (!current) return current
            const cleaned = current.nodes.filter(node => node.id !== optimisticUserId && node.id !== optimisticAssistantId)
            const existing = cleaned.some(node => node.id === event.assistantNode.id)
            const assistantNode = { ...event.assistantNode, content: '', reasoning: '', state: 'streaming' as const }
            const nodes = existing
              ? cleaned.map(node => node.id === event.assistantNode.id ? assistantNode : node)
              : [...cleaned, ...(event.userNode ? [event.userNode] : []), assistantNode]
            return {
              ...current,
              id: event.chatId,
              title: event.title || current.title,
              model: input.model,
              activeLeafId: event.assistantNode.id,
              nodes,
              updatedAt: new Date().toISOString(),
            }
          })
        } else if (event.type === 'status') {
          setStatusPhase(event.phase)
          const pair = STREAM_PHASE[event.phase]
          setStatusMessage(event.message || (pair ? text(pair[0], pair[1]) : ''))
        } else if (event.type === 'sources' && assistantId) {
          updateNodeLocal(assistantId, { sources: event.sources })
        } else if (event.type === 'delta') {
          if (event.content) streamBufferRef.current.content += event.content
          if (event.reasoning) streamBufferRef.current.reasoning += event.reasoning
          if (!streamBufferRef.current.timer) {
            streamBufferRef.current.timer = window.setTimeout(() => {
              flushStreamBuffer()
            }, 60)
          }
        } else if (event.type === 'usage' && assistantId) {
          setChat(current => current ? {
            ...current,
            nodes: current.nodes.map(node => node.id === assistantId
              ? { ...node, usage: { ...node.usage, ...event } }
              : node),
          } : current)
        } else if (event.type === 'error') {
          streamError = true
          const nodeId = event.nodeId || assistantId
          flushStreamBuffer()
          if (nodeId) {
            setChat(current => current ? {
              ...current,
              nodes: current.nodes.map(node => node.id === nodeId
                ? { ...node, state: event.code === 'MOBILE_CANCELLED' ? 'cancelled' : 'error', error: event.code === 'MOBILE_CANCELLED' ? null : { code: event.code, message: event.message } }
                : node),
            } : current)
          } else {
            setChatError(event.message)
          }
        } else if (event.type === 'done') {
          finished = true
          const nodeId = event.nodeId || assistantId
          flushStreamBuffer()
          setChat(current => current ? {
            ...current,
            id: event.chatId || current.id,
            title: event.title || current.title,
            activeLeafId: event.activeLeafId || event.nodeId || current.activeLeafId,
            updatedAt: event.updatedAt || current.updatedAt,
            nodes: current.nodes.map(node => node.id === nodeId
              ? {
                  ...node,
                  state: node.state === 'error' || streamError ? 'error' : 'done',
                  error: null,
                }
              : node),
          } : current)
          refreshHistory()
        }
      })
      if (!finished && streamChatId) {
        await loadChat(streamChatId, { quiet: true })
      }
    } catch (reason) {
      flushStreamBuffer()
      if (!controller.signal.aborted) {
        const message = reason instanceof Error ? reason.message : text('生成失败', 'Generation failed')
        if (assistantId) {
          setChat(current => current ? {
            ...current,
            nodes: current.nodes.map(node => node.id === assistantId
              ? { ...node, state: 'error', error: { code: 'STREAM_FAILED', message } }
              : node),
          } : current)
        } else {
          setChatError(message)
        }
      }
      if (optimistic && !assistantId) {
        setChat(current => current ? {
          ...current,
          nodes: current.nodes.map(node => node.id === optimisticRefs.assistant
            ? { ...node, state: 'error', error: { code: 'STREAM_FAILED', message: reason instanceof Error ? reason.message : text('生成失败', 'Generation failed') } }
            : node),
        } : current)
      }
    } finally {
      flushStreamBuffer()
      if (abortRef.current === controller) abortRef.current = null
      activeNodeRef.current = ''
      setStreaming(false)
      setStatusPhase('')
      setStatusMessage('')
    }
  }, [clearStreamBuffer, flushStreamBuffer, loadChat, refreshHistory, text])

  const buildOverrides = (current: ChatRecord | null): ChatStreamInput['overrides'] => ({
    characterId: current?.characterId ?? null,
    characterIds: current?.characterIds ?? [],
    personaId: current?.personaId ?? null,
    lorebookIds: current?.lorebookIds ?? [],
    presetId: current?.presetId ?? library?.settings?.defaultPresetId ?? null,
    regexScriptIds: current?.regexScriptIds ?? [],
    authorNote: current?.authorNote ?? library?.settings?.authorNote ?? '',
    reasoningEffort: reasoningEffort === 'off' ? null : reasoningEffort,
  })

  const handleSend = (message: string, attachments: ComposerAttachment[]) => {
    if (!online) {
      toast.show(text('当前离线，联网后发送', 'Offline — reconnect to send'), 'danger')
      return
    }
    if (!activeModel) {
      toast.show(text('请先选择模型', 'Choose a model first'), 'danger')
      return
    }
    const current = chat
    const selectedPreset = library?.presets.find(item => item.id === (current?.presetId ?? library?.settings?.defaultPresetId))
    const parentId = current?.activeLeafId ?? null
    const input: ChatStreamInput = {
      chatId: current?.id ?? null,
      parentId,
      action: 'send',
      model: activeModel,
      userText: message,
      attachments: attachments.map(file => ({ name: file.name, mime: file.mime, size: file.size, dataUrl: file.dataUrl })),
      options: {
        thinking: reasoningEffort !== 'off',
        reasoningEffort,
        search,
        temperature: selectedPreset?.temperature,
        maxTokens: selectedPreset?.maxTokens,
      },
      overrides: buildOverrides(current),
    }
    void runStream(input, {
      userText: message,
      attachments: attachments.map(file => ({ name: file.name, mime: file.mime, size: file.size })),
    })
  }

  const stopStream = () => {
    abortRef.current?.abort()
    flushStreamBuffer()
    if (activeNodeRef.current) {
      const nodeId = activeNodeRef.current
      setChat(current => current ? {
        ...current,
        nodes: current.nodes.map(node => node.id === nodeId
          ? { ...node, state: 'cancelled', error: null }
          : node),
      } : current)
    }
    setStreaming(false)
  }

  const regenerate = (node: MessageNode) => {
    if (!chat || streaming) return
    const target = node.role === 'assistant'
      ? node
      : chat.nodes.filter(item => item.parentId === node.id && item.role === 'assistant').at(-1)
    if (!target) return
    const selectedPreset = library?.presets.find(item => item.id === (chat.presetId ?? library?.settings?.defaultPresetId))
    void runStream({
      chatId: chat.id,
      parentId: target.id,
      action: 'regenerate',
      model: activeModel,
      options: { thinking: reasoningEffort !== 'off', reasoningEffort, search, temperature: selectedPreset?.temperature, maxTokens: selectedPreset?.maxTokens },
      overrides: buildOverrides(chat),
    })
  }

  const continueReply = (node: MessageNode) => {
    if (!chat || streaming) return
    const selectedPreset = library?.presets.find(item => item.id === (chat.presetId ?? library?.settings?.defaultPresetId))
    void runStream({
      chatId: chat.id,
      parentId: node.id,
      action: 'continue',
      model: activeModel,
      options: { thinking: reasoningEffort !== 'off', reasoningEffort, search, temperature: selectedPreset?.temperature, maxTokens: selectedPreset?.maxTokens },
      overrides: buildOverrides(chat),
    })
  }

  const editUser = async (node: MessageNode, content: string) => {
    if (!chat || streaming) return
    const parentId = node.parentId
    const attachments: NonNullable<ChatStreamInput['attachments']> = []
    for (const file of node.attachments) {
      try {
        const response = await fetch(mobileApi.blobUrl(file.id), { credentials: 'same-origin', cache: 'no-store' })
        if (!response.ok) continue
        const blob = await response.blob()
        attachments.push({
          name: file.name,
          mime: file.mime || blob.type || 'application/octet-stream',
          size: file.size || blob.size,
          dataUrl: await fileToDataUrl(blob),
        })
      } catch { /* An edited message can still be sent without a missing attachment. */ }
    }
    void runStream({
      chatId: chat.id,
      parentId,
      action: 'send',
      model: activeModel,
      userText: content,
      attachments,
      options: { thinking: reasoningEffort !== 'off', reasoningEffort, search },
      overrides: buildOverrides(chat),
    })
  }

  const deleteNode = async (node: MessageNode) => {
    if (!chat || streaming) return
    try {
      const updated = await mobileApi.deleteNode(chat.id, node.id)
      setChat(updated)
      refreshHistory()
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : text('删除失败', 'Delete failed'), 'danger')
    }
  }

  const selectBranch = async (nodeId: string) => {
    if (!chat || streaming) return
    try {
      const leaf = deepestLeaf(chat, nodeId)
      const updated = await mobileApi.patchChat(chat.id, { activeLeafId: leaf })
      setChat(updated)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : text('切换分支失败', 'Branch switch failed'), 'danger')
    }
  }

  const startNewChat = () => {
    abortRef.current?.abort()
    setStreaming(false)
    setChat(null)
    activeChatRef.current = null
    setChatError('')
    setModel(defaultModel)
    setReasoningEffort('off')
    setSearch(false)
    setScrollSignal(value => value + 1)
  }

  const exportCurrent = () => {
    if (!chat) return
    const textValue = exportChatText(chat, path)
    downloadText(`${(chat.title || 'ofm-chat').replace(/[^\w\u4e00-\u9fff-]+/g, '-')}.md`, textValue, 'text/markdown;charset=utf-8')
    toast.show(text('已导出 Markdown', 'Exported Markdown'), 'success')
  }

  const shareCurrent = async () => {
    if (!chat) return
    try {
      const result = await shareChat(chat, path, exportChatText(chat, path))
      toast.show(result === 'shared' ? text('已打开分享', 'Share opened') : result === 'copied' ? text('对话已复制', 'Chat copied') : text('分享失败', 'Share failed'), result === 'failed' ? 'danger' : 'success')
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      toast.show(text('分享失败', 'Share failed'), 'danger')
    }
  }

  const summarize = async () => {
    if (!chat) return
    const result = await mobileApi.summarizeChat(chat.id)
    setChat(result.chat)
  }

  const copyConversation = async () => {
    if (!chat) return
    const ok = await copyText(exportChatText(chat, path))
    toast.show(ok ? text('已复制对话', 'Chat copied') : text('复制失败', 'Copy failed'), ok ? 'success' : 'danger')
  }

  const showWelcome = !chat && !loadingChat && !intentBusy
  const title = chat?.title || text('对话', 'Chat')
  const streamStatus = statusMessage || (statusPhase ? text(STREAM_PHASE[statusPhase]?.[0] ?? '', STREAM_PHASE[statusPhase]?.[1] ?? '') : '')

  return (
    <div className={cx('mc-root', showWelcome && 'is-welcome')}>
      <header className="mc-header">
        <IconButton label={text('打开历史', 'Open history')} onClick={() => setDrawerOpen(true)}>
          <Menu size={23} />
        </IconButton>
        {showWelcome ? (
          <div className="mc-header-spacer mc-header-spacer--flex" aria-hidden="true" />
        ) : (
          <>
            <div className="mc-header-title" title={title}>{title}</div>
            <div className="mc-header-actions">
              <IconButton label={text('会话设置', 'Chat settings')} onClick={() => setSettingsOpen(true)}>
                <Settings2 size={20} />
              </IconButton>
              <IconButton label={text('新建对话', 'New chat')} onClick={startNewChat}>
                <MessageCirclePlus size={21} />
              </IconButton>
            </div>
          </>
        )}
      </header>

      {showWelcome ? (
        <main className="mc-welcome">
          <div className="mc-welcome-copy">
            <div className="mc-welcome-wordmark">OFM</div>
            <h1>{text('今天想聊点什么？', 'What would you like to talk about today?')}</h1>
          </div>
          <div className="mc-welcome-composer">
            <Composer
              models={models}
              model={activeModel}
              reasoningEffort={reasoningEffort}
              search={search}
              streaming={streaming}
              online={online}
              onModelChange={setModel}
              onReasoningEffortChange={setReasoningEffort}
              onSearchChange={setSearch}
              onSend={handleSend}
              onStop={stopStream}
              onToast={message => toast.show(message)}
              placeholder={text('请输入消息', 'Type a message')}
            />
            <p className="mc-ai-caveat">{text('内容由 AI 生成，请仔细甄别', 'AI-generated content may be inaccurate — verify important information')}</p>
          </div>
        </main>
      ) : (
        <main className="mc-session">
          {loadingChat ? (
            <div className="mc-chat-loading" aria-label={text('加载会话', 'Loading chat')}>
              <span /><span /><span /><span />
            </div>
          ) : chatError && !chat ? (
            <div className="mc-chat-error" role="alert">
              <strong>{text('无法加载会话', 'Unable to load chat')}</strong>
              <p>{chatError}</p>
              <Button variant="secondary" size="sm" onClick={() => { setChatError(''); startNewChat() }}>{text('开始新对话', 'Start a new chat')}</Button>
            </div>
          ) : chat ? (
            <>
              <MessageList
                chat={chat}
                path={path}
                streaming={streaming}
                statusMessage={streamStatus}
                onSelectBranch={nodeId => void selectBranch(nodeId)}
                onEdit={editUser}
                onRegenerate={regenerate}
                onContinue={continueReply}
                onDelete={node => void deleteNode(node)}
                onToast={message => toast.show(message)}
                onStickyChange={() => {}}
                scrollToBottomSignal={scrollSignal}
              />
              <div className="mc-composer-dock">
                <Composer
                  models={models}
                  model={activeModel}
                  reasoningEffort={reasoningEffort}
                  search={search}
                  streaming={streaming}
                  online={online}
                  characterName={characterName}
                  onModelChange={setModel}
                  onReasoningEffortChange={setReasoningEffort}
                  onSearchChange={setSearch}
                  onSend={handleSend}
                  onStop={stopStream}
                  onToast={message => toast.show(message)}
                  placeholder={text('请输入消息', 'Type a message')}
                />
                <p className="mc-ai-caveat mc-ai-caveat--session">{text('内容由 AI 生成，请仔细甄别', 'AI-generated — verify important information')}</p>
              </div>
            </>
          ) : null}
        </main>
      )}

      <HistoryDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        activeId={chat?.id ?? null}
        refreshKey={historyKey}
        online={online}
        text={text}
        onSelect={id => { abortRef.current?.abort(); void loadChat(id) }}
        onNew={startNewChat}
        onChanged={refreshHistory}
        onToast={(message, tone) => toast.show(message, tone)}
      />
      <SessionSettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        chat={chat}
        library={library}
        text={text}
        onUpdated={updated => setChat(updated)}
        onToast={(message, tone) => toast.show(message, tone)}
        onExport={() => { exportCurrent(); setSettingsOpen(false) }}
        onShare={() => { setSettingsOpen(false); void shareCurrent() }}
        onDeleteChat={() => {
          if (!chat) return
          setSettingsOpen(false)
          void mobileApi.deleteChat(chat.id).then(() => {
            toast.show(text('会话已删除', 'Chat deleted'), 'success')
            refreshHistory()
            startNewChat()
          }).catch(reason => toast.show(reason instanceof Error ? reason.message : text('删除失败', 'Delete failed'), 'danger'))
        }}
        onSummarize={summarize}
      />
    </div>
  )
}
