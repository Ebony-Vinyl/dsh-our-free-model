import { ArrowRight, KeyRound, Laptop, Link2, ShieldCheck, Smartphone } from 'lucide-react'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { useMobileRuntime } from './state'
import { Button, Card, LogoMark, Spinner, TextField } from './ui'

export function LoadingScreen() {
  const runtime = useMobileRuntime()
  return (
    <div className="m-splash" role="status" aria-live="polite">
      <div className="m-splash-orbit"><LogoMark size={58} /></div>
      <strong>Our Free Model</strong>
      <p>{runtime.text('正在连接你的本地服务…', 'Connecting to your local service…')}</p>
    </div>
  )
}

export function ConnectScreen() {
  const runtime = useMobileRuntime()
  const gateway = runtime.connectMode === 'gateway'
  const [code, setCode] = useState(runtime.pairCode)
  const [deviceName, setDeviceName] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState('')

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setLocalError('')
    try {
      if (gateway) await runtime.connectWithCode(code, deviceName)
      else await runtime.connectWithKey(key)
      setKey('')
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : runtime.text('连接失败，请重试', 'Connection failed. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="m-connect-state">
      <div className="m-connect-hero">
        <LogoMark size={72} />
        <div>
          <h1>{runtime.text('连接 Our Free Model', 'Connect to Our Free Model')}</h1>
          <p>
            {gateway
              ? runtime.text('输入电脑上生成的配对码，安全连接你的模型、角色与全部本地功能。', 'Enter the pairing code from your computer to connect models, characters and all local tools.')
              : runtime.text('使用本机管理令牌登录；也可以从电脑打开 /mobile 生成手机配对码。', 'Sign in with the local management token, or open /mobile on your computer to create a phone pairing code.')}
          </p>
        </div>
      </div>

      <div className="m-stack">
        <div className="m-connect-origin">
          {gateway ? <Smartphone size={17} /> : <Laptop size={17} />}
          <span>{gateway ? runtime.text('手机网关', 'Mobile gateway') : runtime.text('当前服务', 'Current service')}</span>
          <code>{location.origin}</code>
        </div>

        <Card tone="elevated">
          <form className="m-stack" onSubmit={event => { void submit(event) }}>
            {gateway ? (
              <>
                <TextField
                  id="mobile-pair-code"
                  label={runtime.text('配对码', 'Pairing code')}
                  className="m-code-input"
                  placeholder="ABCD-EFGH"
                  inputMode="text"
                  autoCapitalize="characters"
                  autoComplete="one-time-code"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={12}
                  value={code}
                  onChange={event => setCode(event.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12))}
                />
                <TextField
                  id="mobile-device-name"
                  label={runtime.text('这台设备的名称', 'Device name')}
                  placeholder={runtime.text('例如：我的 iPhone', 'e.g. My iPhone')}
                  maxLength={48}
                  value={deviceName}
                  onChange={event => setDeviceName(event.target.value)}
                  hint={runtime.text('只用于在“已连接设备”里识别，可随时在电脑上撤销。', 'Used only to identify this device. You can revoke it from your computer at any time.')}
                />
              </>
            ) : (
              <TextField
                id="mobile-management-key"
                label={runtime.text('管理令牌', 'Management token')}
                type="password"
                placeholder="ofm-…"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={key}
                onChange={event => setKey(event.target.value)}
                hint={runtime.text('位于服务数据目录的 settings.json → managementKey，不会上传到任何第三方。', 'Stored in settings.json → managementKey in the service data directory. It never goes to a third party.')}
              />
            )}
            {localError ? <div className="m-inline-error" role="alert">{localError}</div> : null}
            <Button type="submit" size="lg" full busy={busy} icon={busy ? undefined : gateway ? <Link2 size={19} /> : <KeyRound size={19} />}>
              {busy ? runtime.text('正在验证…', 'Verifying…') : gateway ? runtime.text('连接这台设备', 'Connect this device') : runtime.text('登录本地控制台', 'Sign in to the console')}
            </Button>
          </form>
        </Card>

        <div className="m-connect-help">
          <ShieldCheck size={16} />
          <p>
            {gateway
              ? runtime.text('在电脑上打开手机控制台 → OFM → 连接手机，生成一次性配对码。配对码 5 分钟内有效，设备凭据只保存在这台设备和服务端。', 'On your computer, open the mobile console → OFM → Connect phone and create a one-time code. Codes expire in 5 minutes; device credentials stay on this device and your server.')
              : runtime.text('如果你正在手机浏览器中访问电脑的局域网地址，请确认电脑已开启“局域网手机访问”，然后从二维码链接重新打开本页。', 'If you are opening a LAN address from a phone, make sure “Mobile LAN access” is enabled on the computer, then reopen this page from the QR link.')}
          </p>
        </div>

        <div className="m-row m-row-between">
          <button
            type="button"
            className="m-text-link"
            onClick={() => runtime.setLang(runtime.lang === 'zh' ? 'en' : 'zh')}
          >
            {runtime.lang === 'zh' ? 'English' : '简体中文'}
          </button>
          <button
            type="button"
            className="m-text-link"
            onClick={() => runtime.setTheme(runtime.theme === 'dark' ? 'light' : 'dark')}
          >
            {runtime.theme === 'dark' ? runtime.text('浅色外观', 'Light appearance') : runtime.text('深色外观', 'Dark appearance')}
          </button>
        </div>
      </div>
    </main>
  )
}
