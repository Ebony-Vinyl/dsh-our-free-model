import { useEffect, useState } from 'react'
import type { MobileBackup } from '../types'

const MOTION_KEY = 'ofm-motion'
const MOTION_EVENT = 'motionchange'

export function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(value).catch(() => fallbackCopyText(value))
  }
  return fallbackCopyText(value)
}

function fallbackCopyText(value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const field = document.createElement('textarea')
    try {
      field.value = value
      field.setAttribute('readonly', '')
      field.style.position = 'fixed'
      field.style.opacity = '0'
      document.body.appendChild(field)
      field.select()
      const ok = document.execCommand('copy')
      if (ok) resolve()
      else reject(new Error('复制失败，请长按文本手动复制'))
    } catch (reason) {
      reject(reason instanceof Error ? reason : new Error('复制失败，请长按文本手动复制'))
    } finally {
      field.remove()
    }
  })
}

export async function readFileText(file: File): Promise<string> {
  return new TextDecoder('utf-8').decode(await file.arrayBuffer())
}

export function triggerDownload(filename: string, content: string, mime = 'application/json'): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

export function backupFileName(date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `ofm-mobile-backup-${year}${month}${day}.json`
}

export function formatBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value >= 100 * 1024 ? 0 : 1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(value >= 100 * 1024 * 1024 ? 0 : 1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`
}

export function formatDateTime(value: string | undefined | null): string {
  if (!value) return '—'
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(time))
}

export function formatRelativeTime(value: string | undefined | null): string {
  if (!value) return '—'
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return '—'
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000))
  if (seconds < 45) return '刚刚'
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} 分钟前`
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`
  return `${Math.round(seconds / 86400)} 天前`
}

export function maskKey(value: string): string {
  if (!value) return ''
  if (value.length <= 10) return '•'.repeat(Math.min(12, value.length))
  return `${value.slice(0, 4)}${'•'.repeat(10)}${value.slice(-4)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function validateBackup(value: unknown): MobileBackup {
  if (!isRecord(value)) throw new Error('备份根节点必须是 JSON 对象')
  if (value.schemaVersion !== 1) throw new Error('不支持的备份版本，需要 schemaVersion: 1')
  const collections = ['characters', 'personas', 'lorebooks', 'memories', 'presets', 'regexScripts', 'chats'] as const
  for (const key of collections) {
    if (value[key] !== undefined && !Array.isArray(value[key])) throw new Error(`备份字段 ${key} 必须是数组`)
  }
  if (value.blobs !== undefined && !isRecord(value.blobs)) throw new Error('备份字段 blobs 必须是对象')
  if (value.settings !== undefined && !isRecord(value.settings)) throw new Error('备份字段 settings 必须是对象')
  return value as unknown as MobileBackup
}

function readMotionPreference(): boolean {
  try {
    const saved = localStorage.getItem(MOTION_KEY)
    if (saved === 'on' || saved === 'off') return saved === 'on'
  } catch { /* fall back to the current DOM preference */ }
  return document.documentElement.dataset.motion !== 'off'
}

function systemReduced(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function useMotionPreference() {
  const initial = readMotionPreference()
  const initialReduced = systemReduced()
  const [enabled, setEnabledState] = useState(initial)
  const [reduced, setReduced] = useState(initialReduced)

  useEffect(() => {
    if (!document.documentElement.dataset.motion) {
      document.documentElement.dataset.motion = readMotionPreference() ? 'on' : 'off'
    }
    const media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : undefined
    const sync = () => {
      const preference = readMotionPreference()
      document.documentElement.dataset.motion = preference ? 'on' : 'off'
      setEnabledState(preference)
      setReduced(Boolean(media?.matches ?? systemReduced()))
    }
    const storage = (event: StorageEvent) => {
      if (event.key === MOTION_KEY || event.key === null) sync()
    }
    const mediaChange = () => {
      const nextReduced = Boolean(media?.matches ?? systemReduced())
      setReduced(nextReduced)
      const preference = readMotionPreference()
      document.documentElement.dataset.motion = preference ? 'on' : 'off'
      setEnabledState(preference)
    }
    media?.addEventListener('change', mediaChange)
    window.addEventListener('storage', storage)
    window.addEventListener(MOTION_EVENT, sync)
    document.addEventListener(MOTION_EVENT, sync)
    sync()
    return () => {
      media?.removeEventListener('change', mediaChange)
      window.removeEventListener('storage', storage)
      window.removeEventListener(MOTION_EVENT, sync)
      document.removeEventListener(MOTION_EVENT, sync)
    }
  }, [])

  const setEnabled = (next: boolean) => {
    if (systemReduced()) return
    try {
      localStorage.setItem(MOTION_KEY, next ? 'on' : 'off')
    } catch {
      // The DOM attribute still applies for this session when storage is unavailable.
    }
    document.documentElement.dataset.motion = next ? 'on' : 'off'
    setEnabledState(next)
    const event = new CustomEvent(MOTION_EVENT, { detail: { enabled: next } })
    window.dispatchEvent(event)
    document.dispatchEvent(new CustomEvent(MOTION_EVENT, { detail: { enabled: next } }))
  }

  return { enabled, systemReduced: reduced, setEnabled }
}
