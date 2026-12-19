import {
  Boxes,
  Check,
  CircleAlert,
  Copy,
  Cpu,
  Eye,
  Filter,
  Gauge,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  TestTube2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type { MobileModel, MobileSummary } from '../types'
import type { ModelTestResult } from '../../types'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  IconButton,
  SectionHeader,
  Sheet,
  Skeleton,
  cx,
  haptic,
} from '../ui'
import type { ModelFilter } from './helpers'
import {
  channelLabel,
  compactNumber,
  copyText,
  formatContext,
  formatDuration,
  laneOf,
  LANE_META,
  matchesModelFilter,
  modelAvailability,
} from './helpers'

interface ModelsProps {
  summary?: MobileSummary
  loading: boolean
  refreshing: boolean
  error: string
  hardError: string
  onRefresh(): void
  onSummaryUpdated(value: MobileSummary): void
}

type TestState = { modelId: string; state: 'pending' | 'done' | 'error'; result?: ModelTestResult; message?: string }

const FILTERS: { value: ModelFilter; zh: string; en: string }[] = [
  { value: 'all', zh: '全部', en: 'All' },
  { value: 'available', zh: '可用', en: 'Available' },
  { value: 'reasoning', zh: '推理', en: 'Reasoning' },
  { value: 'vision', zh: '视觉', en: 'Vision' },
  { value: 'unavailable', zh: '不可用', en: 'Unavailable' },
]

function ModelBadges({ model, lang }: { model: MobileModel; lang: 'zh' | 'en' }) {
  return (
    <span className="ofm-model-badges">
      {model.reasoning ? <Badge tone="violet"><Sparkles size={11} />{lang === 'zh' ? '推理' : 'Reasoning'}</Badge> : null}
      {model.vision ? <Badge tone="accent"><Eye size={11} />{lang === 'zh' ? '视觉' : 'Vision'}</Badge> : null}
      {model.hiddenByUser || model.hiddenByLane ? <Badge tone="warning">{lang === 'zh' ? '已隐藏' : 'Hidden'}</Badge> : null}
    </span>
  )
}

export function ModelsView({ summary, loading, refreshing, error, hardError, onRefresh, onSummaryUpdated }: ModelsProps) {
  const runtime = useMobileRuntime()
  const lang = runtime.lang
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ModelFilter>('all')
  const [selected, setSelected] = useState<MobileModel | null>(null)
  const [test, setTest] = useState<TestState | null>(null)
  const [copiedId, setCopiedId] = useState('')
  const [busyDefault, setBusyDefault] = useState('')
  const [notice, setNotice] = useState('')
  const [localError, setLocalError] = useState('')
  const testOwner = useRef<AbortController | null>(null)

  useEffect(() => () => testOwner.current?.abort(), [])

  const catalog = summary?.catalog ?? []
  const defaultModel = runtime.settings?.defaultModel ?? ''
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return catalog
      .filter(model => matchesModelFilter(model, filter))
      .filter(model => !needle || `${model.name} ${model.id} ${model.channel}`.toLocaleLowerCase().includes(needle))
      .sort((left, right) => {
        if (left.routable !== right.routable) return left.routable ? -1 : 1
        return left.name.localeCompare(right.name, lang === 'zh' ? 'zh-CN' : 'en-US')
      })
  }, [catalog, filter, lang, query])

  const refreshCatalog = async () => {
    setLocalError('')
    try {
      const next = await mobileApi.refreshModels(false)
      if (next && Array.isArray(next.catalog)) onSummaryUpdated(next)
      else onRefresh()
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : (lang === 'zh' ? '刷新模型目录失败' : 'Could not refresh the catalog'))
    }
  }

  const copyId = async (model: MobileModel) => {
    try {
      await copyText(model.id)
      setCopiedId(model.id)
      window.setTimeout(() => setCopiedId(current => current === model.id ? '' : current), 1600)
    } catch {
      setLocalError(lang === 'zh' ? '复制失败，请长按 ID 手动复制' : 'Copy failed; press and hold the ID to copy it')
    }
  }

  const setDefault = async (model: MobileModel) => {
    if (busyDefault) return
    setBusyDefault(model.id)
    setLocalError('')
    setNotice('')
    try {
      await runtime.saveMobileSettings({ defaultModel: model.id })
      setNotice(lang === 'zh' ? `已将 ${model.name} 设为对话默认模型` : `${model.name} is now the default chat model`)
      haptic(10)
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : (lang === 'zh' ? '设置默认模型失败' : 'Could not set the default model'))
    } finally {
      setBusyDefault('')
    }
  }

  const runTest = async (model: MobileModel) => {
    if (test?.state === 'pending' && test.modelId === model.id) return
    testOwner.current?.abort()
    const controller = new AbortController()
    testOwner.current = controller
    setTest({ modelId: model.id, state: 'pending' })
    setLocalError('')
    try {
      const result = await mobileApi.testModel(model.testModelId ?? model.id, undefined, controller.signal)
      if (controller.signal.aborted) return
      setTest({ modelId: model.id, state: 'done', result })
    } catch (reason) {
      if (controller.signal.aborted) return
      setTest({ modelId: model.id, state: 'error', message: reason instanceof Error ? reason.message : (lang === 'zh' ? '测试失败' : 'Test failed') })
    }
  }

  if (loading && !summary) {
    return (
      <div className="m-stack ofm-view" aria-busy="true">
        <Skeleton height={44} radius={14} />
        <Skeleton height={36} radius={12} />
        {[0, 1, 2, 3].map(index => <Skeleton key={index} height={116} radius={20} />)}
      </div>
    )
  }

  if (hardError && !summary) return <ErrorState message={hardError} onRetry={onRefresh} />

  return (
    <div className="m-stack ofm-view">
      <div className="ofm-models-toolbar">
        <label className="ofm-search">
          <Search size={18} aria-hidden="true" />
          <span className="ofm-sr-only">{lang === 'zh' ? '搜索模型' : 'Search models'}</span>
          <input
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={lang === 'zh' ? '搜索名称、ID 或渠道' : 'Search name, ID, or channel'}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          {query ? (
            <button type="button" aria-label={lang === 'zh' ? '清空搜索' : 'Clear search'} onClick={() => setQuery('')}>
              <X size={16} />
            </button>
          ) : null}
        </label>
        <IconButton
          label={lang === 'zh' ? '刷新模型目录' : 'Refresh model catalog'}
          tone="glass"
          disabled={refreshing}
          onClick={() => { void refreshCatalog() }}
        >
          <RefreshCw size={18} className={refreshing ? 'ofm-spin' : undefined} />
        </IconButton>
      </div>

      <div className="ofm-filter-chips" role="group" aria-label={lang === 'zh' ? '模型筛选' : 'Model filters'}>
        {FILTERS.map(item => (
          <button
            type="button"
            key={item.value}
            className={cx('ofm-filter-chip', filter === item.value && 'is-selected')}
            aria-pressed={filter === item.value}
            onClick={() => { haptic(4); setFilter(item.value) }}
          >
            {item.value === 'all' ? <Filter size={14} /> : null}
            {lang === 'zh' ? item.zh : item.en}
            {item.value === 'all' ? <span>{catalog.length}</span> : null}
          </button>
        ))}
      </div>

      {notice ? <div className="ofm-inline-banner is-success" role="status"><Check size={16} /><span>{notice}</span></div> : null}
      {localError || error ? (
        <div className="ofm-inline-banner is-danger" role="alert">
          <CircleAlert size={16} />
          <span>{localError || error}</span>
        </div>
      ) : null}

      <div className="ofm-result-copy">
        <span>{lang === 'zh' ? `显示 ${filtered.length} / ${catalog.length} 个模型` : `Showing ${filtered.length} of ${catalog.length} models`}</span>
        <span>{lang === 'zh' ? `可路由 ${catalog.filter(model => model.routable).length}` : `${catalog.filter(model => model.routable).length} routable`}</span>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<Boxes size={24} />}
          title={catalog.length === 0
            ? (lang === 'zh' ? '目录里还没有模型' : 'No models in the catalog yet')
            : (lang === 'zh' ? '没有匹配的模型' : 'No matching models')}
          description={catalog.length === 0
            ? (lang === 'zh' ? '刷新模型目录，或到控制台检查渠道与供应商。' : 'Refresh the catalog or check channels and providers in the console.')
            : (lang === 'zh' ? '换一个关键词或清除筛选条件。' : 'Try another keyword or clear the filters.')}
          action={catalog.length === 0
            ? <Button variant="secondary" icon={<RefreshCw size={15} />} onClick={() => { void refreshCatalog() }}>{lang === 'zh' ? '刷新目录' : 'Refresh catalog'}</Button>
            : <Button variant="ghost" onClick={() => { setQuery(''); setFilter('all') }}>{lang === 'zh' ? '清除筛选' : 'Clear filters'}</Button>}
        />
      ) : (
        <div className="ofm-model-list">
          {filtered.map(model => {
            const availability = modelAvailability(model, lang)
            const lane = laneOf(model)
            const activeTest = test?.modelId === model.id ? test : null
            const defaultId = model.testModelId ?? model.id
            const isDefault = defaultModel === defaultId
            return (
              <Card key={`${model.channel}:${model.id}`} className="ofm-model-row" tone="elevated">
                <button type="button" className="ofm-model-main" onClick={() => { setSelected(model); setTest(null) }}>
                  <span className="ofm-model-avatar" aria-hidden="true">
                    <span className={cx('ofm-source-dot', `is-${lane}`)} />
                  </span>
                  <span className="ofm-model-copy">
                    <span className="ofm-model-name">
                      <strong>{model.name}</strong>
                      {isDefault ? <Badge tone="accent"><Star size={11} />{lang === 'zh' ? '默认' : 'Default'}</Badge> : null}
                    </span>
                    <code>{model.id}</code>
                    <span className="ofm-model-meta">
                      <span>{channelLabel(model.channel, lang)}</span>
                      <span>{formatContext(model.contextWindow, lang)} {lang === 'zh' ? '上下文' : 'ctx'}</span>
                      {model.maxOutput ? <span>{formatContext(model.maxOutput, lang)} {lang === 'zh' ? '输出' : 'out'}</span> : null}
                    </span>
                    <ModelBadges model={model} lang={lang} />
                  </span>
                  <span className="ofm-model-state">
                    <span className={cx('ofm-availability-dot', `is-${availability.tone}`)} aria-hidden="true" />
                    <small>{availability.label}</small>
                  </span>
                </button>

                <div className="ofm-model-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={activeTest?.state === 'pending'}
                    icon={<TestTube2 size={14} />}
                    onClick={() => { void runTest(model) }}
                  >
                    {lang === 'zh' ? '测试连接' : 'Test'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={copiedId === model.id ? <Check size={14} /> : <Copy size={14} />}
                    onClick={() => { void copyId(model) }}
                  >
                    {copiedId === model.id ? (lang === 'zh' ? '已复制' : 'Copied') : (lang === 'zh' ? '复制 ID' : 'Copy ID')}
                  </Button>
                  <Button
                    variant={isDefault ? 'ghost' : 'ghost'}
                    size="sm"
                    busy={busyDefault === model.id}
                    icon={isDefault ? <Star size={14} fill="currentColor" /> : <Star size={14} />}
                    disabled={isDefault}
                    onClick={() => { void setDefault(model) }}
                  >
                    {isDefault ? (lang === 'zh' ? '当前默认' : 'Default') : (lang === 'zh' ? '设为默认' : 'Make default')}
                  </Button>
                </div>

                {activeTest?.state === 'done' && activeTest.result ? (
                  <div className={cx('ofm-test-result', activeTest.result.ok ? 'is-success' : 'is-danger')} role="status">
                    {activeTest.result.ok ? <Check size={15} /> : <CircleAlert size={15} />}
                    <span className="m-grow">
                      <strong>{activeTest.result.ok ? (lang === 'zh' ? '连接成功' : 'Connection passed') : (lang === 'zh' ? '连接失败' : 'Connection failed')}</strong>
                      <small>{activeTest.result.text || formatDuration(activeTest.result.latencyMs)}</small>
                    </span>
                    <small>{formatDuration(activeTest.result.latencyMs)}</small>
                  </div>
                ) : activeTest?.state === 'error' ? (
                  <div className="ofm-test-result is-danger" role="alert">
                    <CircleAlert size={15} />
                    <span>{activeTest.message}</span>
                  </div>
                ) : null}
              </Card>
            )
          })}
        </div>
      )}

      <Sheet
        open={Boolean(selected)}
        onClose={() => { setSelected(null); setTest(null) }}
        title={selected?.name}
        subtitle={selected ? channelLabel(selected.channel, lang) : undefined}
        size="large"
        footer={selected ? (
          <div className="ofm-sheet-actions">
            <Button
              variant="secondary"
              full
              icon={<TestTube2 size={16} />}
              busy={test?.modelId === selected.id && test.state === 'pending'}
              onClick={() => { void runTest(selected) }}
            >
              {lang === 'zh' ? '测试连接' : 'Test connection'}
            </Button>
            <Button
              variant="primary"
              full
              icon={<Star size={16} />}
              busy={busyDefault === selected.id}
              disabled={defaultModel === (selected.testModelId ?? selected.id)}
              onClick={() => { void setDefault(selected) }}
            >
              {defaultModel === (selected.testModelId ?? selected.id) ? (lang === 'zh' ? '当前默认模型' : 'Current default') : (lang === 'zh' ? '设为对话默认' : 'Set as chat default')}
            </Button>
          </div>
        ) : undefined}
      >
        {selected ? (
          <div className="ofm-model-detail">
            <div className="ofm-detail-id">
              <span>{lang === 'zh' ? '模型 ID' : 'Model ID'}</span>
              <code>{selected.id}</code>
              <Button variant="ghost" size="sm" icon={copiedId === selected.id ? <Check size={14} /> : <Copy size={14} />} onClick={() => { void copyId(selected) }}>
                {copiedId === selected.id ? (lang === 'zh' ? '已复制' : 'Copied') : (lang === 'zh' ? '复制 ID' : 'Copy ID')}
              </Button>
            </div>
            <div className="ofm-detail-grid">
              <div><span>{lang === 'zh' ? '来源渠道' : 'Channel'}</span><strong>{channelLabel(selected.channel, lang)}</strong></div>
              <div><span>{lang === 'zh' ? '路由类别' : 'Lane'}</span><strong>{lang === 'zh' ? LANE_META[laneOf(selected)].zh : LANE_META[laneOf(selected)].en}</strong></div>
              <div><span>{lang === 'zh' ? '上下文' : 'Context'}</span><strong>{formatContext(selected.contextWindow, lang)}</strong></div>
              <div><span>{lang === 'zh' ? '最大输出' : 'Max output'}</span><strong>{formatContext(selected.maxOutput, lang)}</strong></div>
              <div><span>{lang === 'zh' ? '可用状态' : 'Availability'}</span><strong>{modelAvailability(selected, lang).label}</strong></div>
              <div><span>{lang === 'zh' ? '延迟' : 'Latency'}</span><strong>{formatDuration(selected.latencyMs)}</strong></div>
            </div>
            <div className="ofm-detail-flags">
              <span className={cx('ofm-flag', selected.routable && 'is-on')}><Gauge size={15} />{selected.routable ? (lang === 'zh' ? '可路由' : 'Routable') : (lang === 'zh' ? '不可路由' : 'Not routable')}</span>
              <span className={cx('ofm-flag', selected.reasoning && 'is-on')}><Sparkles size={15} />{lang === 'zh' ? '推理能力' : 'Reasoning'}</span>
              <span className={cx('ofm-flag', selected.vision && 'is-on')}><Eye size={15} />{lang === 'zh' ? '视觉能力' : 'Vision'}</span>
            </div>
            {selected.detail ? (
              <div className="ofm-detail-note">
                <CircleAlert size={15} />
                <p>{selected.detail}</p>
              </div>
            ) : null}
            {test?.modelId === selected.id && test.state === 'pending' ? (
              <div className="ofm-test-result is-pending" role="status"><RefreshCw size={15} className="ofm-spin" /><span>{lang === 'zh' ? '正在发送测试请求，最多可能需要数分钟…' : 'Sending a test request; this can take a few minutes…'}</span></div>
            ) : test?.modelId === selected.id && test.state === 'done' && test.result ? (
              <div className={cx('ofm-test-result', test.result.ok ? 'is-success' : 'is-danger')} role="status">
                {test.result.ok ? <Check size={16} /> : <CircleAlert size={16} />}
                <span className="m-grow"><strong>{test.result.ok ? (lang === 'zh' ? '连接成功' : 'Connection passed') : (lang === 'zh' ? '连接失败' : 'Connection failed')}</strong><small>{test.result.text || '—'}</small></span>
                <small>{formatDuration(test.result.latencyMs)}</small>
              </div>
            ) : test?.modelId === selected.id && test.state === 'error' ? (
              <div className="ofm-test-result is-danger" role="alert"><CircleAlert size={16} /><span>{test.message}</span></div>
            ) : null}
            <p className="ofm-detail-footnote">
              <Cpu size={14} />
              {lang === 'zh' ? '测试会发起一次真实模型调用；默认模型仅影响手机端对话。' : 'Testing sends a real model request. The default model only affects mobile chat.'}
            </p>
          </div>
        ) : null}
      </Sheet>
    </div>
  )
}
