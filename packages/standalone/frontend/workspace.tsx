import { lazy, Suspense } from 'react'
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
  return <div className="ofm_root ws-shared">
    <Suspense fallback={<p role="status">{consoleT('ui.loadingPage')}</p>}>
      <OptionalWorkbench active={active} />
    </Suspense>
  </div>
}
