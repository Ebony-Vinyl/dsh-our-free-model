import { useEffect, useState } from 'react'
import { Badge, Button, Card } from './components/ui'
import { t } from './i18n.mjs'
import { hubRequest } from './local-hub/api'
import type { BunRuntimeStatus, Job } from './local-hub/types'

type Outcome = 'idle' | 'installing' | 'done' | 'failed'

const terminal = new Set(['succeeded', 'failed', 'cancelled'])

async function waitForJob(id: string, signal: AbortSignal): Promise<Job> {
  for (let attempt = 0; attempt < 600; attempt++) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 1000)
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
    })
    signal.throwIfAborted()
    const { job } = await hubRequest<{ job: Job }>(`/jobs/${encodeURIComponent(id)}`, undefined, signal)
    if (terminal.has(job.state)) return job
  }
  throw new Error('BUN_INSTALL_TIMEOUT')
}

/**
 * The free lane refuses to run when no native Bun is resolvable. Local Studio's
 * settings page already owns the one-click installer, but the user who hits
 * that refusal is on this page, not there. Show the same status and the same
 * installer here, through the hub's own routes; the generated archive is pinned
 * and SHA-256 verified by the hub.
 */
export function BunRuntimeCard({ active }: { active: boolean }) {
  const [status, setStatus] = useState<BunRuntimeStatus | null | undefined>(active ? undefined : null)
  const [outcome, setOutcome] = useState<Outcome>('idle')
  const [note, setNote] = useState('')

  const load = async (signal?: AbortSignal) => {
    try {
      setStatus(await hubRequest<BunRuntimeStatus>('/runtime/bun/status', undefined, signal))
    } catch {
      if (!signal?.aborted) setStatus(null)
    }
  }

  useEffect(() => {
    if (!active) return undefined
    const controller = new AbortController()
    setStatus(undefined)
    void load(controller.signal)
    return () => controller.abort()
  }, [active])

  const install = async () => {
    if (outcome === 'installing') return
    setOutcome('installing'); setNote('')
    const controller = new AbortController()
    try {
      const accepted = await hubRequest<Job | { jobId: string }>('/runtime/bun/install', { baseline: false }, controller.signal, 60_000)
      const job = 'id' in accepted
        ? accepted
        : await waitForJob(accepted.jobId, controller.signal)
      if (job.state !== 'succeeded') throw Object.assign(new Error(job.errorCode ?? 'BUN_INSTALL_FAILED'), { code: job.errorCode })
      setOutcome('done'); setNote(t('bun.installed'))
      await load()
    } catch (reason) {
      const code = (reason as { code?: string })?.code
      setOutcome('failed')
      setNote(typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(code) ? code : t('bun.installFailed'))
    }
  }

  if (status === null) {
    return <Card className="settings-card" data-testid="bun-runtime-card">
      <div className="settings-card-heading"><div><h2>{t('bun.title')}</h2><p>{t('bun.unavailable')}</p></div></div>
      <p className="settings-hint">{t('bun.unavailableHint')}</p>
    </Card>
  }
  const managed = status?.managed
  const ready = managed?.state === 'ready'
  return <Card className="settings-card" data-testid="bun-runtime-card">
    <div className="settings-card-heading">
      <div><h2>{t('bun.title')}</h2><p>{t('bun.sub')}</p></div>
      {status !== undefined && <Badge tone={ready ? 'success' : 'warning'}>{ready ? t('bun.ready') : t('bun.notInstalled')}</Badge>}
    </div>
    {status === undefined
      ? <p className="settings-hint">{t('bun.loading')}</p>
      : <>
        <p className="settings-hint">{t('bun.help')}</p>
        <dl className="settings-facts">
          <div><dt>{t('bun.managed')}</dt><dd>{ready ? `${managed?.version} · ${managed?.path}` : t('bun.notInstalled')}</dd></div>
          <div><dt>{t('bun.system')}</dt><dd>{status?.system.available ? (status.system.version ?? t('bun.systemVersionUnknown')) : t('bun.systemMissing')}</dd></div>
          {status?.asset && <div><dt>{t('bun.download')}</dt><dd>{status.asset.name}{status.asset.sizeBytes ? ` · ${Math.round(status.asset.sizeBytes / 1024 / 1024)} MB` : ''}</dd></div>}
        </dl>
        <div className="settings-actions">
          <Button type="button" disabled={outcome === 'installing' || !status?.asset} onClick={() => { void install() }}>
            {outcome === 'installing' ? t('bun.installing') : ready ? t('bun.reinstall') : t('bun.install')}
          </Button>
        </div>
        {note && <p className="settings-hint" role="status">{note}</p>}
        <p className="settings-hint">{t('bun.restartHint')}</p>
      </>}
  </Card>
}
