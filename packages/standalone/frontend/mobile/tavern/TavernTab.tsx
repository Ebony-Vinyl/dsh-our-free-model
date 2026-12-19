import './tavern.css'

import {
  BookOpen,
  BrainCircuit,
  Download,
  Ellipsis,
  FileUp,
  ImagePlus,
  Regex as RegexIcon,
  Search,
  SlidersHorizontal,
  UserRound,
  UsersRound,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useMobileRuntime } from '../state'
import type {
  CharacterCard,
  GenerationPreset,
  LoreEntry,
  Lorebook,
  MemoryItem,
  Persona,
  RegexScript,
} from '../types'
import {
  ActionSheet,
  Button,
  ErrorState,
  IconButton,
  Segmented,
  Sheet,
  Skeleton,
  useToast,
} from '../ui'
import {
  CharacterDetailView,
  CharacterEditorView,
  CharacterListView,
  importCharacterFiles,
} from './CharacterViews'
import {
  LorebookDetailView,
  LorebookEditorView,
  LorebookListView,
  importLorebookFiles,
} from './LorebookViews'
import {
  MemoryEditorView,
  MemoryListView,
} from './MemoryViews'
import {
  MoreHubView,
  PersonaEditorView,
  PresetEditorView,
  RegexEditorView,
} from './MoreViews'

type TavernSection = 'characters' | 'lorebooks' | 'memories'
type MorePage = 'personas' | 'presets' | 'regex' | 'group' | 'backup'

type View =
  | { kind: 'root' }
  | { kind: 'character-detail'; id: string }
  | { kind: 'character-editor'; id?: string }
  | { kind: 'lorebook-detail'; id: string }
  | { kind: 'lorebook-editor'; id?: string; entryIndex?: number; entry?: LoreEntry }
  | { kind: 'memory-editor'; id?: string }
  | { kind: 'more'; page: MorePage }
  | { kind: 'persona-editor'; id?: string }
  | { kind: 'preset-editor'; id?: string }
  | { kind: 'regex-editor'; id?: string }

export function TavernTab() {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [section, setSection] = useState<TavernSection>('characters')
  const [view, setView] = useState<View>({ kind: 'root' })
  const [moreOpen, setMoreOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importTarget, setImportTarget] = useState<'characters' | 'lorebooks' | null>(null)
  const [importing, setImporting] = useState(false)
  const [importSummary, setImportSummary] = useState<{ added: number; skipped: number; errors: string[] } | null>(null)
  const characterInputRef = useRef<HTMLInputElement>(null)
  const lorebookInputRef = useRef<HTMLInputElement>(null)
  const library = runtime.library
  const characters = library?.characters ?? []
  const lorebooks = library?.lorebooks ?? []
  const memories = library?.memories ?? []
  const personas = library?.personas ?? []
  const presets = library?.presets ?? []
  const regexScripts = library?.regexScripts ?? []

  const refresh = async () => {
    try {
      await runtime.refreshLibrary()
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '无法刷新酒馆数据', 'danger')
    }
  }

  const backToRoot = () => {
    setView({ kind: 'root' })
    setImportSummary(null)
  }

  useEffect(() => {
    if (view.kind === 'root') return
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !moreOpen && !importOpen) backToRoot()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [importOpen, moreOpen, view.kind])

  const currentCharacter = view.kind === 'character-detail' || view.kind === 'character-editor'
    ? characters.find(card => card.id === view.id)
    : undefined
  const currentLorebook = view.kind === 'lorebook-detail' || view.kind === 'lorebook-editor'
    ? lorebooks.find(book => book.id === view.id)
    : undefined
  const currentMemory = view.kind === 'memory-editor'
    ? memories.find(memory => memory.id === view.id)
    : undefined
  const currentPersona = view.kind === 'persona-editor'
    ? personas.find(persona => persona.id === view.id)
    : undefined
  const currentPreset = view.kind === 'preset-editor'
    ? presets.find(preset => preset.id === view.id)
    : undefined
  const currentRegex = view.kind === 'regex-editor'
    ? regexScripts.find(script => script.id === view.id)
    : undefined

  const handleImportFiles = async (files: File[]) => {
    if (!files.length || !importTarget) return
    setImporting(true)
    try {
      const summary = importTarget === 'characters'
        ? await importCharacterFiles(files, characters)
        : await importLorebookFiles(files)
      await runtime.refreshLibrary()
      setImportSummary(summary)
      if (summary.added) toast.show(`已导入 ${summary.added} 项`, 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '导入失败', 'danger')
    } finally {
      setImporting(false)
    }
  }

  if (view.kind === 'character-detail' && currentCharacter) {
    return (
      <CharacterDetailView
        card={currentCharacter}
        lorebooks={lorebooks}
        onBack={backToRoot}
        onEdit={() => setView({ kind: 'character-editor', id: currentCharacter.id })}
        onDeleted={backToRoot}
      />
    )
  }
  if (view.kind === 'character-editor') {
    return (
      <CharacterEditorView
        card={currentCharacter}
        lorebooks={lorebooks}
        onBack={backToRoot}
        onSaved={card => {
          if (card.id) setView({ kind: 'character-detail', id: card.id })
          else backToRoot()
          void refresh()
        }}
      />
    )
  }
  if (view.kind === 'lorebook-detail' && currentLorebook) {
    return (
      <LorebookDetailView
        book={currentLorebook}
        characters={characters}
        onBack={backToRoot}
        onEdit={() => setView({ kind: 'lorebook-editor', id: currentLorebook.id })}
        onEditEntry={(entry, index) => setView({
          kind: 'lorebook-editor',
          id: currentLorebook.id,
          entry: entry ?? undefined,
          entryIndex: index,
        })}
        onChanged={refresh}
      />
    )
  }
  if (view.kind === 'lorebook-editor') {
    return (
      <LorebookEditorView
        book={currentLorebook}
        initialEntry={view.entry}
        initialEntryIndex={view.entryIndex}
        onBack={() => {
          if (view.id) setView({ kind: 'lorebook-detail', id: view.id })
          else backToRoot()
        }}
        onSaved={book => {
          if (book.id) setView({ kind: 'lorebook-detail', id: book.id })
          else backToRoot()
          void refresh()
        }}
      />
    )
  }
  if (view.kind === 'memory-editor') {
    return (
      <MemoryEditorView
        memory={currentMemory}
        onBack={backToRoot}
        onSaved={() => {
          backToRoot()
          setSection('memories')
          void refresh()
        }}
      />
    )
  }
  if (view.kind === 'persona-editor') {
    return (
      <PersonaEditorView
        persona={currentPersona}
        onBack={() => setView({ kind: 'more', page: 'personas' })}
        onSaved={() => {
          setView({ kind: 'more', page: 'personas' })
          void refresh()
        }}
      />
    )
  }
  if (view.kind === 'preset-editor') {
    return (
      <PresetEditorView
        preset={currentPreset}
        onBack={() => setView({ kind: 'more', page: 'presets' })}
        onSaved={() => {
          setView({ kind: 'more', page: 'presets' })
          void refresh()
        }}
      />
    )
  }
  if (view.kind === 'regex-editor') {
    return (
      <RegexEditorView
        script={currentRegex}
        onBack={() => setView({ kind: 'more', page: 'regex' })}
        onSaved={() => {
          setView({ kind: 'more', page: 'regex' })
          void refresh()
        }}
      />
    )
  }
  if (view.kind === 'more') {
    return (
      <MoreHubView
        page={view.page}
        personas={personas}
        presets={presets}
        regexScripts={regexScripts}
        characters={characters}
        onBack={backToRoot}
        onOpenPage={page => setView({ kind: 'more', page })}
        onEditPersona={persona => setView({ kind: 'persona-editor', id: persona?.id })}
        onEditPreset={preset => setView({ kind: 'preset-editor', id: preset?.id })}
        onEditRegex={script => setView({ kind: 'regex-editor', id: script?.id })}
      />
    )
  }

  const loading = runtime.libraryLoading && !library
  const error = runtime.libraryError
  const currentItems = section === 'characters'
    ? characters
    : section === 'lorebooks'
      ? lorebooks
      : memories

  return (
    <div className="m-page tavern-page" data-tab-scroll>
      <header className="tavern-root-header">
        <div>
          <h1>酒馆</h1>
          <p>角色、世界书与长期记忆</p>
        </div>
        <div className="tavern-root-actions">
          <IconButton
            label="搜索当前分段"
            onClick={() => {
              const input = document.querySelector<HTMLInputElement>('.tavern-section .tavern-search input')
              input?.focus()
            }}
          >
            <Search size={21} />
          </IconButton>
          <IconButton label="更多酒馆功能" onClick={() => setMoreOpen(true)}>
            <Ellipsis size={22} />
          </IconButton>
        </div>
      </header>

      <div className="tavern-sticky-nav">
        <Segmented
          value={section}
          values={[
            { value: 'characters', label: '角色' },
            { value: 'lorebooks', label: '世界书' },
            { value: 'memories', label: '记忆' },
          ]}
          onChange={next => setSection(next as TavernSection)}
          label="酒馆分段"
        />
      </div>

      {loading ? (
        <div className="tavern-root-loading" aria-label="正在加载酒馆">
          <Skeleton height={46} radius={14} />
          <div className="tavern-character-grid">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index} className="tavern-character-card">
                <Skeleton height={180} radius={16} />
                <Skeleton width="65%" height={18} />
              </div>
            ))}
          </div>
        </div>
      ) : error && !currentItems.length ? (
        <ErrorState message={error} onRetry={() => void refresh()} />
      ) : section === 'characters' ? (
        <CharacterListView
          characters={characters}
          loading={runtime.libraryLoading}
          error={error}
          onRetry={() => void refresh()}
          onOpen={card => setView({ kind: 'character-detail', id: card.id })}
          onCreate={() => setView({ kind: 'character-editor' })}
          onImport={() => { setImportTarget('characters'); setImportOpen(true) }}
        />
      ) : section === 'lorebooks' ? (
        <LorebookListView
          lorebooks={lorebooks}
          characters={characters}
          loading={runtime.libraryLoading}
          error={error}
          onRetry={() => void refresh()}
          onOpen={book => setView({ kind: 'lorebook-detail', id: book.id })}
          onCreate={() => setView({ kind: 'lorebook-editor' })}
          onImport={() => { setImportTarget('lorebooks'); setImportOpen(true) }}
        />
      ) : (
        <MemoryListView
          memories={memories}
          loading={runtime.libraryLoading}
          error={error}
          onRetry={() => void refresh()}
          onCreate={() => setView({ kind: 'memory-editor' })}
          onEdit={memory => setView({ kind: 'memory-editor', id: memory.id })}
        />
      )}

      <ActionSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        title="更多酒馆功能"
        items={[
          { label: '人格 Persona', icon: <UserRound size={19} />, onSelect: () => setView({ kind: 'more', page: 'personas' }) },
          { label: '预设 Preset', icon: <SlidersHorizontal size={19} />, onSelect: () => setView({ kind: 'more', page: 'presets' }) },
          { label: '正则 Regex', icon: <RegexIcon size={19} />, onSelect: () => setView({ kind: 'more', page: 'regex' }) },
          { label: '创建群聊', icon: <UsersRound size={19} />, onSelect: () => setView({ kind: 'more', page: 'group' }) },
          { label: '备份与导入导出', icon: <Download size={19} />, onSelect: () => setView({ kind: 'more', page: 'backup' }) },
        ]}
      />

      <Sheet
        open={importOpen}
        onClose={() => { if (!importing) { setImportOpen(false); setImportSummary(null) } }}
        title={importTarget === 'characters' ? '导入角色卡' : '导入世界书'}
        subtitle={importTarget === 'characters'
          ? '支持 Character Card JSON 与 PNG（chara / ccv3）'
          : '支持 OFM 世界书 JSON'}
        size="medium"
        dismissible={!importing}
        footer={(
          <div className="tavern-sheet-actions">
            <Button variant="secondary" full onClick={() => { setImportOpen(false); setImportSummary(null) }} disabled={importing}>关闭</Button>
            <Button
              variant="primary"
              full
              busy={importing}
              icon={importTarget === 'characters' ? <ImagePlus size={16} /> : <FileUp size={16} />}
              onClick={() => (importTarget === 'characters' ? characterInputRef.current : lorebookInputRef.current)?.click()}
            >
              选择文件
            </Button>
          </div>
        )}
      >
        <div className="tavern-import-copy">
          <p>
            {importTarget === 'characters'
              ? '一次可选择多个 JSON / PNG 文件。同名且同作者的角色会被跳过，其余会作为新角色加入。'
              : '一次可选择多个世界书 JSON 文件，每个文件会创建一本新的世界书。'}
          </p>
          {importSummary ? (
            <div className="tavern-import-summary" role="status">
              <strong>导入完成</strong>
              <p>新增 {importSummary.added} 项，跳过 {importSummary.skipped} 项。</p>
              {importSummary.errors.length ? (
                <ul>
                  {importSummary.errors.slice(0, 8).map(error => <li key={error}>{error}</li>)}
                </ul>
              ) : null}
            </div>
          ) : null}
          <input
            ref={characterInputRef}
            type="file"
            accept=".json,.png,application/json,image/png"
            multiple
            className="tavern-file-input"
            onChange={event => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              void handleImportFiles(files)
            }}
          />
          <input
            ref={lorebookInputRef}
            type="file"
            accept=".json,application/json"
            multiple
            className="tavern-file-input"
            onChange={event => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              void handleImportFiles(files)
            }}
          />
        </div>
      </Sheet>
    </div>
  )
}
