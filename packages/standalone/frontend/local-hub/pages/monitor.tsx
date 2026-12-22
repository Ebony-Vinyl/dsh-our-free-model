import { useEffect, useRef, useState } from 'react'
import { Activity, RefreshCw } from '../../system/icons'
import { Badge, Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { bytes, Empty, Heading, JobQueue, Notice, number, ResourceState, Time } from '../components'
import { useHub, useHubResource } from '../state'
import type { Metric, StudioProps } from '../types'

type Samples = { samples: { name: string; value: number }[]; loadMs: number | null }
type Point = { at: string; value: number | null }
const names = { decode: ['llamacpp:predicted_tokens_seconds', 'llamacpp:tokens_predicted_per_second'], prefill: ['llamacpp:prompt_tokens_seconds', 'llamacpp:tokens_evaluated_per_second'] }
export default function Monitor(_props: StudioProps) {
  const hub = useHub(), metrics = useHubResource<Samples>(hub.module('llm') ? '/llm/metrics' : null)
  const [paused, setPaused] = useState(false), [hidden, setHidden] = useState(document.hidden), [points, setPoints] = useState<{ decode: Point[]; prefill: Point[] }>({ decode: [], prefill: [] })
  const received = useRef<string | null>(null), last = useRef(0)
  useEffect(() => { const listener = () => setHidden(document.hidden); document.addEventListener('visibilitychange', listener); return () => document.removeEventListener('visibilitychange', listener) }, [])
  const valueFor = (kind: 'decode' | 'prefill') => metrics.data?.samples.find(row => names[kind].includes(row.name))?.value ?? null
  useEffect(() => {
    if (!metrics.data || paused || hidden || performance.now() - last.current < 1000) return
    last.current = performance.now(); const at = new Date().toISOString(); received.current = at
    setPoints(state => ({ decode: [...state.decode, { at, value: valueFor('decode') }].slice(-60), prefill: [...state.prefill, { at, value: valueFor('prefill') }].slice(-60) }))
  }, [metrics.data, paused, hidden])
  return <><Heading page="monitor" action={<><Button variant="outline" onClick={() => setPaused(value => !value)}>{t(paused ? 'lh.monitor.resume' : 'lh.monitor.pause')}</Button><Button variant="outline" onClick={metrics.reload}><RefreshCw size={15} />{t('lh.action.retry')}</Button></>} /><ResourceState resource={metrics} />{paused && <Notice>{t('lh.monitor.pauseHelp')}</Notice>}
    <div className="lh-metric-grid">{(['decode', 'prefill', 'vram', 'queue'] as const).map(kind => { const value = kind === 'queue' ? hub.status ? hub.jobs.filter(job => job.state === 'queued').length : null : kind === 'vram' ? null : valueFor(kind)
      return <Card className="lh-card lh-metric" key={kind}><span>{t(`lh.monitor.${kind}`)}</span><strong>{number(value)} <small>{['decode', 'prefill'].includes(kind) ? 'tok/s' : kind === 'vram' ? 'GiB' : ''}</small></strong><div className="lh-section-title"><Badge>{t(value === null ? 'lh.monitor.unavailable' : 'lh.monitor.measured')}</Badge>{received.current && <Time at={received.current} />}</div>{value === null && <p className="lh-help">{t('lh.monitor.sensorReason')}</p>}</Card> })}</div>
    <div className="lh-monitor-layout"><Card className="lh-card"><h2>{t('lh.monitor.decode')} / {t('lh.monitor.prefill')}</h2>{points.decode.some(point => point.value !== null) ? <Sparkline series={points} /> : <Empty>{t('lh.monitor.noSamples')}</Empty>}<p className="lh-help">{t('lh.monitor.description')}</p></Card><Card className="lh-card"><h2>{t('lh.chat.context')}</h2><p className="lh-latency">—</p><p className="lh-help">{t('lh.monitor.sensorReason')}</p></Card></div>
    {metrics.data?.samples.length ? <details className="lh-card"><summary>{t('lh.monitor.samples')}</summary><div className="lh-table-scroll"><table><thead><tr><th>{t('lh.monitor.samples')}</th><th>{t('lh.job.state')}</th></tr></thead><tbody>{metrics.data.samples.slice(0, 100).map((sample, index) => <tr key={`${sample.name}:${index}`}><th><bdi>{sample.name}</bdi></th><td>{number(sample.value, 3)}</td></tr>)}</tbody></table></div></details> : null}
    <JobQueue />
  </>
}
export function chartPaths(points: Point[], max: number): string[] {
  const paths: string[] = []; let path = ''
  points.slice(-60).forEach((point, index, all) => { if (point.value === null || !Number.isFinite(point.value)) { if (path) paths.push(path); path = ''; return }
    const x = 8 + index / Math.max(1, all.length - 1) * 584, y = 170 - Math.max(0, point.value) / Math.max(1, max) * 150
    path += `${path ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `
  }); if (path) paths.push(path); return paths
}
function Sparkline({ series }: { series: { decode: Point[]; prefill: Point[] } }) {
  const max = Math.max(1, ...[...series.decode, ...series.prefill].map(point => point.value ?? 0))
  return <svg className="lh-chart" viewBox="0 0 600 190" role="img" aria-label={`${t('lh.monitor.decode')} / ${t('lh.monitor.prefill')} · tok/s`}><title>{t('lh.monitor.samples')}</title>{[20, 70, 120, 170].map(y => <line key={y} x1="8" x2="592" y1={y} y2={y} className="lh-chart-grid" />)}{(['decode', 'prefill'] as const).flatMap(key => chartPaths(series[key], max).map((path, index) => <path key={`${key}:${index}`} d={path} fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray={key === 'prefill' ? '5 4' : undefined} />))}</svg>
}
