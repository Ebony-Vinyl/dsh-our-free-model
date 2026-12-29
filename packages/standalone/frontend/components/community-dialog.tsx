import { useMemo, useRef, useState } from 'react'
import { COMMUNITY, communityQr } from '../../../../src/community.js'
import { buildQrMatrix } from '../../../../vendor/channel-pack/src/raccoon-qr'
import { getLocale, t } from '../i18n.mjs'
import { Copy, ExternalLink } from '../system/icons'
import { Button } from './ui'
import { WorkbenchDialog } from './workbench-dialog'
import './community-dialog.css'

export function CommunityDialog({ onClose }: { onClose(): void }) {
  const qr = useMemo(() => communityQr(buildQrMatrix), [])
  const number = useRef<HTMLElement>(null)
  const [copied, setCopied] = useState<boolean | null>(null)
  const copyNumber = async () => {
    try {
      await navigator.clipboard.writeText(COMMUNITY.number)
      setCopied(true)
    } catch {
      // Keep the fallback selection inside the modal. The rest of the page is inert.
      const selection = window.getSelection()
      if (!selection || !number.current) { setCopied(false); return }
      selection.selectAllChildren(number.current)
      try { setCopied(document.execCommand('copy')) }
      catch { setCopied(false) }
    }
  }

  return <WorkbenchDialog className="community-dialog" title={t('community.title')} onClose={onClose}>
    <div className="community-body">
      <div className="community-info">
        <small>{t('community.group')}</small>
        <strong>{COMMUNITY.name}</strong>
        <div className="community-number">
          <code ref={number}>{COMMUNITY.number}</code>
          <Button variant="outline" size="sm" onClick={copyNumber}><Copy size={14} />{t('community.copy')}</Button>
        </div>
        <span role="status">{copied === null ? '' : copied ? t('community.copied') : t('community.manual')}</span>
        <a className="ui-button ui-button-default" href={COMMUNITY.join} target="_blank" rel="noopener noreferrer">
          {t('community.open')}<ExternalLink size={14} />
        </a>
        <small>{t('community.hint')}</small>
        {getLocale() === 'en' && <a href={COMMUNITY.discussions} target="_blank" rel="noopener noreferrer">GitHub Discussions</a>}
      </div>
      <figure>
        <svg width="185" height="185" viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges" role="img" aria-label={t('community.scan')}>
          <rect width={qr.size} height={qr.size} fill="#fff" />
          <path d={qr.path} fill="#000" />
        </svg>
        <figcaption>{t('community.scan')}</figcaption>
      </figure>
    </div>
  </WorkbenchDialog>
}
