import { t } from '../i18n.mjs'
import { providerCredentialUrl } from '../models-data.mjs'
import { ExternalLink } from '../system/icons'

export type ProviderCredentialSource = {
  id: string; name: string; category: string; authKind: string; credentialUrl?: string; local?: boolean
}

export function ProviderCredentialLink({ provider }: { provider: ProviderCredentialSource }) {
  const href = providerCredentialUrl(provider)
  if (!href) return null
  return <a className="pd-credential-link" href={href} target="_blank" rel="noopener noreferrer"
    aria-label={t.format('pd.getKeyFor', { name: provider.name })}>
    {t('pd.getKey')}<ExternalLink size={13} />
  </a>
}
