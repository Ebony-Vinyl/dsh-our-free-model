import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Clipboard, Terminal } from './system/icons'
import { Badge, Button } from './components/ui'
import { WorkbenchDialog } from './components/workbench-dialog'
import { c10Request, useManagementAction } from './management'
import { t } from './i18n.mjs'
import type { MultimodalView } from './multimodal-types'
import './multimodal-studio.css'

type Example = 'models' | 'chat' | 'vision' | 'tts' | 'asr'
type Shell = 'bash' | 'powershell'
type Syntax = Shell | 'python' | 'env'
const examples: Example[] = ['models', 'chat', 'vision', 'tts', 'asr']
const syntaxes: Syntax[] = ['bash', 'powershell', 'python', 'env']
const paths: Record<Example, string> = {
  models: '/models', chat: '/chat/completions', vision: '/chat/completions',
  tts: '/audio/speech', asr: '/audio/transcriptions',
}
const shellSingle = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
const psSingle = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const IMAGE_MARKER = '<OFM_INLINE_IMAGE>'

function exampleBody(example: Example, model: string) {
  if (example === 'tts') return { model, input: t('access.say'), response_format: 'wav' }
  const content = example === 'vision' ? [
    { type: 'text', text: t('studio.imageSamplePrompt') },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + IMAGE_MARKER } },
  ] : t('access.chatPrompt')
  return { model, messages: [{ role: 'user', content }] }
}

function snippets(base: string, example: Example, model: string, syntax: Syntax, shell: Shell) {
  const url = base + paths[example]
  const body = JSON.stringify(exampleBody(example, model))
  const modelJson = JSON.stringify(model)
  if (syntax === 'env') return (shell === 'powershell' ? [
    '$env:OFM_API_KEY = "REPLACE_WITH_YOUR_OFM_API_KEY"',
    '$env:OPENAI_API_KEY = $env:OFM_API_KEY',
    '$env:OPENAI_BASE_URL = ' + psSingle(base),
    '$env:OFM_MODEL_ID = ' + psSingle(model),
  ] : [
    "export OFM_API_KEY='REPLACE_WITH_YOUR_OFM_API_KEY'",
    'export OPENAI_API_KEY="$OFM_API_KEY"',
    'export OPENAI_BASE_URL=' + shellSingle(base),
    'export OFM_MODEL_ID=' + shellSingle(model),
  ]).join('\n')
  if (syntax === 'python') {
    const header = 'import os\nfrom openai import OpenAI\n\nclient = OpenAI(base_url=' + JSON.stringify(base) +
      ', api_key=os.environ["OFM_API_KEY"])\n'
    if (example === 'models') return header + 'for model in client.models.list():\n    print(model.id)'
    if (example === 'tts') return header + 'with client.audio.speech.with_streaming_response.create(\n' +
      '    model=' + modelJson + ', input=' + JSON.stringify(t('access.say')) + ', voice="alloy", response_format="wav"\n' +
      ') as response:\n    response.stream_to_file("speech.wav")'
    if (example === 'asr') return header + 'with open("sample.wav", "rb") as audio:\n' +
      '    result = client.audio.transcriptions.create(model=' + modelJson + ', file=audio)\n    print(result.text)'
    const messages = JSON.stringify(exampleBody(example, model).messages, null, 4)
    const setup = example === 'vision'
      ? '\nfrom base64 import b64encode\nwith open("sample.png", "rb") as image:\n    image_b64 = b64encode(image.read()).decode("ascii")\n'
      : ''
    return header + setup + '\nresult = client.chat.completions.create(\n    model=' + modelJson +
      ',\n    messages=' + messages.replace(IMAGE_MARKER + '"', '" + image_b64') + '\n)\nprint(result.choices[0].message.content)'
  }
  if (syntax === 'bash') {
    const curl = 'curl -fsS ' + shellSingle(url) + ' -H "Authorization: Bearer $OFM_API_KEY"'
    if (example === 'models') return curl
    if (example === 'asr') return curl + " -F 'file=@sample.wav;type=audio/wav' --form-string " + shellSingle('model=' + model)
    if (example === 'vision') {
      const [start, end] = body.split(IMAGE_MARKER)
      return 'image_b64=$(base64 < sample.png | tr -d \'\\r\\n\')\n' +
        'printf \'%s\\n\' ' + shellSingle(start) + '"$image_b64"' + shellSingle(end) + ' | ' + curl + ' --json @-'
    }
    return curl + ' --json ' + shellSingle(body) + (example === 'tts' ? ' -o speech.wav' : '')
  }
  const curl = 'curl.exe -fsS ' + psSingle(url) + ' -H "Authorization: Bearer $env:OFM_API_KEY"'
  if (example === 'models') return curl
  if (example === 'asr') return curl + " -F 'file=@sample.wav;type=audio/wav' --form-string " + psSingle('model=' + model)
  const image = example === 'vision'
    ? "\n$image = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path (Get-Location) 'sample.png')))\n" +
      "$body = $body.Replace('" + IMAGE_MARKER + "', $image)"
    : ''
  return '$body = ' + psSingle(body) + image +
    "\n$request = [IO.Path]::GetTempFileName()\ntry {\n  [IO.File]::WriteAllText($request, $body)\n  " +
    curl + ' --json ("@" + $request)' + (example === 'tts' ? ' -o speech.wav' : '') +
    '\n} finally {\n  Remove-Item -LiteralPath $request\n}'
}

function FieldShell({ value, onChange }: { value: Shell; onChange(value: Shell): void }) {
  return <label className="c10-field">{t('access.shell')}
    <span className="c10-select"><select value={value} onChange={event => onChange(event.target.value as Shell)}>
      <option value="bash">Bash</option>
      <option value="powershell">PowerShell</option>
    </select><ChevronDown size={15} aria-hidden="true" /></span>
  </label>
}

export default function AgentAccessDrawer({ view, chatId, visionId, speechId, asrId, copy, onClose }: {
  view?: MultimodalView
  chatId?: string
  visionId?: string
  speechId?: string
  asrId?: string
  copy(value: string): Promise<void>
  onClose(): void
}) {
  const [remote, setRemote] = useState<MultimodalView>()
  const { pending, error, run } = useManagementAction()
  const load = () => run('view', signal => c10Request<MultimodalView>('/multimodal', undefined, signal), setRemote)
  useEffect(() => { if (!view) void load() }, [view, run])
  const [example, setExample] = useState<Example>('chat')
  const [syntax, setSyntax] = useState<Syntax>('bash')
  const [shell, setShell] = useState<Shell>('bash')
  const [copyState, setCopyState] = useState('')
  const surface = useRef<HTMLDivElement>(null)
  const code = useRef<HTMLTextAreaElement>(null)
  const data = view ?? remote
  const models = {
    chat: chatId || data?.chatModels[0]?.id,
    vision: visionId || data?.chatModels.find(row => row.vision === true)?.id,
    tts: speechId || data?.speechModels[0]?.id,
    asr: asrId || data?.asrModels[0]?.id,
  }
  const model = (example === 'models' ? models.chat : models[example]) || 'MODEL_ID'
  const template = data && snippets(data.gatewayBaseUrl, example, model, syntax, shell)
  const copyTemplate = async () => {
    if (!template) return
    try {
      await copy(template)
      setCopyState(t('access.copied'))
    } catch {
      code.current?.focus()
      code.current?.select()
      setCopyState(t('access.copyFailed'))
    }
  }

  return <WorkbenchDialog title={t('access.heading')} onClose={() => {
    surface.current?.closest('dialog')?.close()
    onClose()
  }}>
    <div className="c10-access" ref={surface}>
      {pending && <p role="status">{t('ui.loading')}</p>}
      {error && <div><p className="c10-error" role="alert">{error}</p><Button variant="outline" onClick={() => void load()}>{t('action.retry')}</Button></div>}
      {data && <>
        <div className="c10-access-address">
          <Terminal size={20} aria-hidden="true" />
          <div><span>{t('access.base')}</span><code>{data.gatewayBaseUrl}</code></div>
          {data.mode === 'demo' && <Badge tone="warning">{t('c10.demo')}</Badge>}
        </div>
        <p>{t(data.mode === 'demo' ? 'access.demoHint' : 'access.addressHint')}</p>
        {!data.forwardEnabled && <p className="c10-error" role="status">{t('studio.forwardOff')}</p>}
        <div className="c10-access-routes">
          {examples.map(value => <button type="button" key={value} aria-pressed={value === example} onClick={() => { setExample(value); setCopyState('') }}>
            <strong>{t('access.example.' + value)}</strong><code>{value === 'models' ? 'GET' : 'POST'} /v1{paths[value]}</code>
          </button>)}
        </div>
        <div className="c10-segments" role="group" aria-label={t('access.format')}>
          {syntaxes.map(value => <button type="button" key={value} aria-pressed={value === syntax} onClick={() => { setSyntax(value); setCopyState('') }}>{t('access.syntax.' + value)}</button>)}
        </div>
        {syntax === 'env' && <FieldShell value={shell} onChange={value => { setShell(value); setCopyState('') }} />}
        <p>{t('access.keyHint')}</p>
        <textarea ref={code} aria-label={t('access.template')} className="c10-access-code" readOnly spellCheck={false} value={template} rows={syntax === 'env' ? 5 : 9} />
        <div className="c10-actions"><Button onClick={() => void copyTemplate()}>{copyState === t('access.copied') ? <Check size={16} /> : <Clipboard size={16} />}{t('access.copy')}</Button><span role="status">{copyState}</span></div>
      </>}
    </div>
  </WorkbenchDialog>
}
