import { Card, Badge } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Heading, JobQueue, Notice } from '../components'
import type { StudioProps } from '../types'

export default function Benchmarks(_props: StudioProps) {
  return <><Heading page="benchmarks" /><Notice>{t('lh.benchmarks.noRoute')}</Notice><Card className="lh-card"><h2>llama-bench / Ollama</h2><div className="lh-table-scroll"><table><caption className="lh-help">{t('lh.benchmarks.caveat')}</caption><thead><tr><th>{t('lh.voice.provider')}</th><th>{t('lh.monitor.prefill')}</th><th>{t('lh.monitor.decode')}</th><th>Δ</th><th>{t('lh.job.state')}</th></tr></thead><tbody>{['llama.cpp', 'Ollama'].map(engine => <tr key={engine}><th>{engine}</th><td>—</td><td>—</td><td>—</td><td><Badge>{t('lh.state.notRun')}</Badge></td></tr>)}</tbody></table></div></Card><JobQueue filter={job => /bench/.test(job.kind)} /></>
}
