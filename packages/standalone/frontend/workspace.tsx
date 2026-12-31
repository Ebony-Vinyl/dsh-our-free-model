import { lazy, Suspense, useEffect, useState } from 'react'
import { management } from './management'
import { bindT, getLocale, t as consoleT } from './i18n.mjs'
import 'ofm-shared-styles.css'
import './workspace.css'

// The optional workbench uses the same lifecycle UI in DSH and standalone.
// Importing the page or reading its status never starts or downloads Magpie.
const OptionalWorkbench = lazy(() => import('ofm-shared-client').then(({ shared }) => ({
  default: (props: { active: boolean }) => {
    const t = bindT((key: string) => shared.DICT[getLocale()][key] ?? key)
    return <shared.OptionalWorkbenchPanel {...props} t={t} request={request} uiBase="/api/management" />
  },
})))
const request = (path: string, body?: unknown, timeoutMs = 30000) => management(path, body, undefined, { timeoutMs })

export function Workspace({ active }: { active: boolean }) {
  const [available, setAvailable] = useState<boolean | null>(null)
  useEffect(() => {
    if (!active) return
    let alive = true
    request('/engine/status')
      .then(status => {
        const value = status as { available?: boolean; optional?: boolean }
        if (alive) setAvailable(value?.available === true || value?.optional === true)
      })
      .catch(() => { if (alive) setAvailable(false) })
    return () => { alive = false }
  }, [active])
  if (available !== true) return <div className="ofm_root ws-shared"><p role="status">{available === false ? consoleT('ws.empty') : consoleT('ui.loadingPage')}</p></div>
  return <div className="ofm_root ws-shared">
    <Suspense fallback={<p role="status">{consoleT('ui.loadingPage')}</p>}>
      <OptionalWorkbench active={active} />
    </Suspense>
  </div>
}
