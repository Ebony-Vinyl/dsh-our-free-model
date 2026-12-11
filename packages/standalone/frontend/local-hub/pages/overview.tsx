import { AudioLines, Bot, Boxes, Image, MessageSquare, ShieldCheck, ArrowRight } from 'lucide-react'
import { Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, HardwareCard, Heading, JobQueue, LinkAction, ResourceState } from '../components'
import { moduleRoutes } from '../module-contracts'
import { useHub, useHubResource } from '../state'
import type { HardwareView, StudioProps } from '../types'

export default function Overview({ navigate }: StudioProps) {
  const hub = useHub(), hardware = useHubResource<{ hardware: HardwareView }>(moduleRoutes.hardware)
  const tools = [
    { page: 'chat', capability: 'llm.chat', Icon: MessageSquare }, { page: 'image', capability: 'media.images.generate', Icon: Image },
    { page: 'voice', capability: 'voice.profiles', Icon: AudioLines }, { page: 'agents', capability: 'agents.configure', Icon: Bot },
  ] as const
  return <><Heading page="overview" action={<Button onClick={() => navigate('models')}><Boxes size={16} />{t('lh.action.chooseModel')}</Button>} />
    <ResourceState resource={hardware} />
    <div className="lh-overview-grid"><HardwareCard hardware={hardware.data?.hardware} /><Card className="lh-card lh-start-card"><span className="lh-overline">START SMALL. MAKE SOMETHING.</span><h2>{t('lh.overview.smallTitle')}</h2><p>{t('lh.overview.smallHelp')}</p><Button onClick={() => navigate('models')}>{t('lh.action.chooseModel')}<ArrowRight size={16} /></Button><p className="lh-help lh-icon-line"><ShieldCheck size={14} />{t('lh.overview.honesty')}</p></Card></div>
    <div className="lh-section-title"><h2>{t('lh.overview.tools')}</h2><span className="lh-help">{t('lh.overview.honesty')}</span></div>
    <div className="lh-tool-grid">{tools.filter(tool => hub.capability(tool.capability)).map(({ page, capability, Icon }) => <Card className="lh-card lh-tool" key={page}><div className="lh-section-title"><span className="lh-icon-box"><Icon size={23} /></span><CapabilityBadge capability={hub.capability(capability)} /></div><h3>{t(`lh.nav.${page}`)}</h3><p className="lh-help">{t('lh.state.noCapability')}</p><LinkAction onClick={() => navigate(page)}>{t(`lh.nav.${page}`)}</LinkAction></Card>)}</div>
    <JobQueue />
  </>
}
