export interface UpdatePromptState {
  version?: string
  snoozedUntil: number
  never: boolean
  shouldPrompt: boolean
}

export interface UpdateStatus {
  currentVersion: string
  supported: boolean
  releasesURL: string
  phase: 'idle' | 'checking' | 'downloading' | 'ready' | 'error'
  source?: 'auto' | 'official' | 'mirror'
  latest: { version: string; notes: string; publishedAt: string | null; releaseURL: string; size: number } | null
  available: boolean
  checkedAt: number | null
  received: number
  total: number
  error: string
  prompt?: UpdatePromptState
}

export interface UpdateSignal {
  available: boolean
  version: string
}

export type NativeWindow = Window & { __TAURI__?: { core?: { invoke<T>(command: string): Promise<T> } } }

export const hasDesktopBridge = () => typeof window !== 'undefined' && typeof (window as NativeWindow).__TAURI__?.core?.invoke === 'function'

export const bytes = (value: number) => `${(value / 1024 / 1024).toFixed(1)} MB`

/** Prompt only for an available desktop release whose version-scoped snooze or
 *  never marker does not match. A newer version becomes eligible again. */
export function desktopUpdatePromptDue(status: UpdateStatus | null | undefined, now = Date.now()) {
  if (!status || status.available !== true || !status.latest?.version) return false
  const prompt = status.prompt
  if (prompt) {
    if (prompt.never === true) return false
    if (Number(prompt.snoozedUntil) > now) return false
    if (prompt.shouldPrompt === false) return false
  }
  return true
}
