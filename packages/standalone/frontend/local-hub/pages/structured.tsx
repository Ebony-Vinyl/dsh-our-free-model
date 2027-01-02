import { useMemo, useState } from 'react'
import { Braces, ClipboardCheck, Table2 } from '../../system/icons'
import { Badge, Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Empty, Field, Heading, Notice, ResourceState } from '../components'
import { hubFailure } from '../api'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import { useHub, useHubResource } from '../state'
import type { StructuredModel, StructuredPrediction, StructuredValidation } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

const initialEnvelope = JSON.stringify({
  model: 'kumo-tabular', task: { kind: 'regression', target: { column_name: 'units', dtype: 'float64' } },
  schema: { instance_table: { columns: { hours: { dtype: 'int64', stype: 'numerical' }, units: { dtype: 'float64', stype: 'numerical' } } } },
  context: { instance_table: { format: 'arrays', columns: ['hours', 'units'], rows: [[1, 21], [2, 43], [3, 62], [4, 85], [5, 104]] } },
  predict: { instance_table: { format: 'arrays', columns: ['hours'], rows: [[6]] } },
  output: { fields: ['prediction'] },
}, null, 2)
function structuredFailure(reason: unknown) {
  const failure = reason as { code?: string; details?: { reason?: string } }
  if (failure?.code === 'LH_NOT_READY') return t('lh.structured.unavailable')
  if (failure?.details?.reason === 'EAC_MODELS_ACCESS') return t('lh.structured.denied')
  return hubFailure(reason)
}
function parseEnvelope(source: string): Record<string, unknown> {
  const value: unknown = JSON.parse(source)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('lh.structured.objectRequired'))
  return value as Record<string, unknown>
}
function display(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '—'
}

export default function Structured(_props: StudioProps) {
  const action = useCapabilityAction(structuredFailure)
  const capability = useHub().capability('tabular.predict')
  const predict = !action.locked && capability
  const models = useHubResource<{ models: StructuredModel[] }>(predict ? '/structured/models' : null)
  const [source, setSource] = useState(initialEnvelope), [validation, setValidation] = useState<StructuredValidation>(), [validatedSource, setValidatedSource] = useState(''), [prediction, setPrediction] = useState<StructuredPrediction>()
  const [editorError, setEditorError] = useState('')
  const envelope = useMemo(() => { try { return parseEnvelope(source) } catch { return null } }, [source])
  const modelId = typeof envelope?.model === 'string' ? envelope.model : ''
  const selectModel = (model: StructuredModel) => {
    try { setSource(JSON.stringify({ ...parseEnvelope(source), model: model.id }, null, 2)); setEditorError('') } catch { setEditorError(t('lh.structured.objectRequired')) }
    setValidation(undefined); setValidatedSource(''); setPrediction(undefined)
  }
  const changed = (value: string) => { setSource(value); setValidation(undefined); setValidatedSource(''); setPrediction(undefined); setEditorError(''); action.clearError() }
  const request = (what: 'validate' | 'predict') => {
    let body: Record<string, unknown>
    try { body = parseEnvelope(source) } catch (reason) { setEditorError(reason instanceof Error ? reason.message : t('lh.structured.jsonInvalid')); setValidation(undefined); return }
    setEditorError('')
    if (what === 'validate') {
      setPrediction(undefined)
      void action.run('validate', signal => capabilityApi.structured.validate(body, signal), value => { setValidation(value); setValidatedSource(source) })
    } else if (predict && sdkRequest && validation?.valid && validatedSource === source) {
      setPrediction(undefined)
      void action.run('predict', signal => capabilityApi.structured.predict(body, signal), setPrediction)
    }
  }
  const sdkRequest = !!envelope?.task && typeof envelope.task === 'object'
  return <div className="lh-capability"><Heading page="structured" />
    <div className="lh-cap-model"><Table2 size={18} aria-hidden="true" /><div><span>{t('lh.structured.currentModel')}</span><strong><bdi>{modelId || t('lh.structured.modelUnknown')}</bdi></strong><p>{t('lh.structured.modelReason')}</p></div></div>
    <Notice warning>{t(!predict ? 'lh.structured.verifiedHelp' : !sdkRequest ? 'lh.structured.legacy' : 'lh.structured.remote')}</Notice>
    <Card className="lh-card"><div className="lh-section-title"><div className="lh-title-icon"><Table2 size={18} /><h2>{t('lh.structured.models')}</h2></div><Badge>{t('lh.structured.verifiedFalse')}</Badge></div><ResourceState resource={models} />
      {models.data?.models.length ? <ul className="lh-structured-models">{models.data.models.map(model => <li key={model.id} className={model.id === modelId ? 'is-selected' : ''}><div><strong><bdi>{model.id}</bdi></strong><span className="lh-help">{t('lh.structured.tasks')}: {model.tasks.join(', ')}</span></div><Button size="sm" variant="outline" disabled={Boolean(action.busy)} onClick={() => selectModel(model)}>{t('lh.structured.useModel')}</Button></li>)}</ul> : !models.loading && !models.error ? <Empty>{t('lh.structured.noModels')}</Empty> : null}
    </Card>
    <Card className="lh-card"><div className="lh-title-icon lh-cap-card-title"><Braces size={18} /><h2>{t('lh.structured.envelope')}</h2></div>
      <Field label={t('lh.structured.envelopeHelp')} help={t('lh.structured.jsonHelp')}><textarea className="lh-structured-editor" rows={22} spellCheck={false} value={source} disabled={Boolean(action.busy)} aria-invalid={Boolean(editorError)} onChange={event => changed(event.target.value)} /></Field>
      {editorError && <Notice error>{editorError}</Notice>}
      <div className="lh-actions"><Button variant="outline" busy={action.busy === 'validate'} disabled={!source.trim() || Boolean(action.busy)} onClick={() => request('validate')}><ClipboardCheck size={15} />{t('lh.structured.validate')}</Button><Button busy={action.busy === 'predict'} disabled={action.locked || !predict || !sdkRequest || !validation?.valid || validatedSource !== source || Boolean(action.busy)} onClick={() => request('predict')}><Table2 size={15} />{t('lh.structured.predict')}</Button></div>
    </Card>
    {action.error && <Notice error><strong>{t('lh.structured.fixedError')}</strong><p>{action.error}</p></Notice>}
    {action.busy && <ResourceState resource={{ loading: true, error: '', reload: () => request(action.busy === 'validate' ? 'validate' : 'predict') }} />}
    <div className="lh-cap-grid lh-structured-results">
      <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.structured.validationResult')}</h2>{validation && <Badge tone={validation.valid ? 'success' : 'warning'}>{t(validation.valid ? 'lh.structured.valid' : 'lh.structured.invalid')}</Badge>}</div>
        {!validation ? <Empty>{t('lh.structured.validationEmpty')}</Empty> : validation.valid ? <><Notice>{t('lh.structured.validationSuccess')}</Notice>{validation.normalized && <details className="lh-cap-details"><summary>{t('lh.structured.normalized')}</summary><pre className="lh-cap-json">{JSON.stringify(validation.normalized, null, 2)}</pre></details>}</> : <ul className="lh-structured-errors">{validation.errors.map((error, index) => <li key={`${error.path}:${index}`}><code>{error.path}</code><Badge>{error.code}</Badge><p>{error.message}</p></li>)}</ul>}
      </Card>
      <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.structured.predictionResult')}</h2>{prediction && <Badge tone="warning">{t('lh.structured.verifiedFalse')}</Badge>}</div>
        {!prediction ? <Empty>{t(predict ? 'lh.structured.predictionEmpty' : 'lh.structured.verifiedHelp')}</Empty> : <><Notice warning><strong>{t('lh.structured.verifiedFalse')}</strong> {t('lh.structured.predictionUnverified')}</Notice>{prediction.warnings.length > 0 && <ul>{prediction.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}<div className="lh-table-scroll"><table><thead><tr>{Object.keys(prediction.rows[0] ?? {}).map(column => <th key={column}>{column}</th>)}</tr></thead><tbody>{prediction.rows.map((row, index) => <tr key={index}>{Object.keys(row).map(column => <td key={column}><bdi>{display(row[column])}</bdi></td>)}</tr>)}</tbody></table></div><p className="lh-help"><bdi>{prediction.modelInfo.id}</bdi></p></>}
      </Card>
    </div>
  </div>
}
