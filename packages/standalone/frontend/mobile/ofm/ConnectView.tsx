import {
  Check,
  CircleAlert,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  LoaderCircle,
  LockKeyhole,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  Wifi,
} from 'lucide-react'
import QRCode from 'qrcode'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type { MobileDevice, MobileSummary, PairingCodeResult } from '../types'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  SectionHeader,
  Sheet,
  Skeleton,
  Toggle,
  cx,
  haptic,
} from '../ui'
import {
  copyText,
  countdown,
  expiryLabel,
  localMobileOrigin,
  maskKey,
  mobilePairLink,
  relativeTime,
  secondsUntil,
} from './helpers'

interface ConnectProps {
  summary?: MobileSummary
  loading: boolean
  error: string
  hardError: string
  onRefresh(): void
  onSummaryUpdated(value: MobileSummary): void
}

export function ConnectView({ summary, loading, error, hardError, onRefresh, onSummaryUpdated }: ConnectProps) {
  const runtime = useMobileRuntime()
  const lang = runtime.lang
  const gateway = summary?.mobile
  const [enabled, setEnabled] = useState(gateway?.enabled === true)
  const [port, setPort] = useState(String(gateway?.requestedPort || gateway?.port || ''))
  const [confirmEnable, setConfirmEnable] = useState(false)
  const [gatewayBusy, setGatewayBusy] = useState(false)
  const [gatewayNotice, setGatewayNotice] = useState('')
  const [gatewayError, setGatewayError] = useState('')

  const [pairing, setPairing] = useState<PairingCodeResult | null>(null)
  const [qrDataUrl, setQrDataUrl] = useState('')
  const [pairingBusy, setPairingBusy] = useState(false)
  const [pairingError, setPairingError] = useState('')
  const [now, setNow] = useState(Date.now())
  const [pairTarget, setPairTarget] = useState('')
  const [copied, setCopied] = useState('')

  const [devices, setDevices] = useState<MobileDevice[]>([])
  const [devicesLoading, setDevicesLoading] = useState(true)
  const [devicesError, setDevicesError] = useState('')
  const [revoking, setRevoking] = useState('')
  const [confirmRevoke, setConfirmRevoke] = useState<MobileDevice | null>(null)

  const [apiKey, setApiKey] = useState('')
  const [keyVisible, setKeyVisible] = useState(false)
  const [keyBusy, setKeyBusy] = useState(false)
  const [keyError, setKeyError] = useState('')
  const [confirmRotate, setConfirmRotate] = useState(false)
  const keyOwner = useRef<AbortController | null>(null)

  useEffect(() => {
    setEnabled(gateway?.enabled === true)
    setPort(String(gateway?.requestedPort || gateway?.port || ''))
  }, [gateway?.enabled, gateway?.port, gateway?.requestedPort])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => () => keyOwner.current?.abort(), [])

  const loadDevices = useCallback(async (quiet = false) => {
    if (!quiet) setDevicesLoading(true)
    try {
      const value = await mobileApi.devices()
      setDevices(value.devices)
      setDevicesError('')
    } catch (reason) {
      setDevicesError(reason instanceof Error ? reason.message : (lang === 'zh' ? '无法读取已连接设备' : 'Could not load connected devices'))
    } finally {
      setDevicesLoading(false)
    }
  }, [lang])

  useEffect(() => {
    void loadDevices()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadDevices(true)
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [loadDevices])

  const addresses = useMemo(() => {
    const raw = [...(gateway?.addresses ?? [])]
    if (raw.length === 0) return []
    const basePort = gateway?.port ?? gateway?.requestedPort ?? (port ? Number(port) : 0)
    return raw.map(address => address.includes(':') && !address.startsWith('[') ? `[${address}]` : address)
      .map(address => basePort ? `${address}:${basePort}` : address)
  }, [gateway?.addresses, gateway?.port, gateway?.requestedPort, port])

  const pairingUrls = useMemo(() => {
    if (!pairing) return []
    const live = gateway?.baseUrls?.length ? gateway.baseUrls : []
    const paired = pairing.urls.length > 0 ? pairing.urls : []
    const bases = live.length > 0 ? live : paired.length > 0 ? paired : [localMobileOrigin()]
    return bases.map(base => mobilePairLink(base, pairing.code))
  }, [gateway?.baseUrls, pairing])

  useEffect(() => {
    if (!pairing || pairingUrls.length === 0) {
      setQrDataUrl('')
      return
    }
    const target = pairTarget && pairingUrls.includes(pairTarget) ? pairTarget : pairingUrls[0]
    setPairTarget(target)
    let cancelled = false
    QRCode.toDataURL(target, {
      width: 280,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#111318ff', light: '#ffffffff' },
    }).then(url => {
      if (!cancelled) setQrDataUrl(url)
    }).catch(() => {
      if (!cancelled) setQrDataUrl('')
    })
    return () => { cancelled = true }
  }, [pairing, pairTarget, pairingUrls])

  const pairingRemaining = secondsUntil(pairing?.expiresAt, now)
  const pairingExpired = Boolean(pairing) && pairingRemaining <= 0
  const usingFallbackAddress = pairing !== null && pairing.urls.length === 0 && (gateway?.baseUrls?.length ?? 0) === 0

  const copy = async (id: string, value: string, label?: string) => {
    try {
      await copyText(value)
      setCopied(id)
      window.setTimeout(() => setCopied(current => current === id ? '' : current), 1600)
      if (label) setGatewayNotice(label)
    } catch {
      setGatewayError(lang === 'zh' ? '复制失败，请长按文本手动复制' : 'Copy failed; press and hold the text to copy it')
    }
  }

  const saveGateway = async (nextEnabled: boolean, nextPort = port, confirmed = false) => {
    if (gatewayBusy) return
    const numericPort = nextPort.trim() === '' ? 0 : Number(nextPort)
    if (!Number.isInteger(numericPort) || numericPort < 0 || numericPort > 65535) {
      setGatewayError(lang === 'zh' ? '端口必须是 0–65535 的整数（0 表示自动分配）。' : 'Port must be an integer from 0 to 65535 (0 picks one automatically).')
      return
    }
    if (nextEnabled && !enabled && !confirmed) {
      setConfirmEnable(true)
      return
    }
    setGatewayBusy(true)
    setGatewayError('')
    setGatewayNotice('')
    try {
      await runtime.saveServiceSettings({
        standaloneMobileEnabled: nextEnabled,
        standaloneMobilePort: numericPort,
      })
      setEnabled(nextEnabled)
      setGatewayNotice(nextEnabled
        ? (lang === 'zh' ? '手机网关设置已保存，正在应用。' : 'Phone gateway settings saved and applying.')
        : (lang === 'zh' ? '手机网关已关闭。' : 'Phone gateway turned off.'))
      haptic(10)
      window.setTimeout(() => { void mobileApi.summary().then(onSummaryUpdated).catch(() => onRefresh()) }, 500)
    } catch (reason) {
      setGatewayError(reason instanceof Error ? reason.message : (lang === 'zh' ? '保存手机网关设置失败' : 'Could not save phone gateway settings'))
    } finally {
      setGatewayBusy(false)
    }
  }

  const createPairing = async () => {
    if (pairingBusy) return
    setPairingBusy(true)
    setPairingError('')
    setPairTarget('')
    try {
      const value = await mobileApi.pairingCode()
      setPairing(value)
      setNow(Date.now())
      haptic(8)
    } catch (reason) {
      setPairingError(reason instanceof Error ? reason.message : (lang === 'zh' ? '生成配对码失败' : 'Could not create a pairing code'))
    } finally {
      setPairingBusy(false)
    }
  }

  const revoke = async (device: MobileDevice) => {
    setRevoking(device.id)
    setDevicesError('')
    try {
      await mobileApi.revokeDevice(device.id)
      setDevices(current => current.filter(item => item.id !== device.id))
      setConfirmRevoke(null)
      haptic(10)
    } catch (reason) {
      setDevicesError(reason instanceof Error ? reason.message : (lang === 'zh' ? '吊销设备失败' : 'Could not revoke the device'))
    } finally {
      setRevoking('')
    }
  }

  const revealKey = async () => {
    if (keyVisible) {
      setKeyVisible(false)
      return
    }
    if (apiKey) {
      setKeyVisible(true)
      return
    }
    keyOwner.current?.abort()
    const controller = new AbortController()
    keyOwner.current = controller
    setKeyBusy(true)
    setKeyError('')
    try {
      const value = await mobileApi.apiKey(controller.signal)
      if (controller.signal.aborted) return
      setApiKey(value.key)
      setKeyVisible(true)
    } catch (reason) {
      if (!controller.signal.aborted) setKeyError(reason instanceof Error ? reason.message : (lang === 'zh' ? '无法读取 API Key' : 'Could not read the API key'))
    } finally {
      if (!controller.signal.aborted) setKeyBusy(false)
    }
  }

  const copyKey = async () => {
    if (!apiKey) return
    if (!keyVisible) {
      const message = lang === 'zh'
        ? 'API Key 当前处于掩码状态。复制会读取明文 Key 到剪贴板，确认继续？'
        : 'The API key is masked. Copying places the clear-text key on the clipboard. Continue?'
      if (!window.confirm(message)) return
    }
    await copy('key', apiKey, lang === 'zh' ? '已复制 API Key' : 'API key copied')
  }

  const rotateKey = async () => {
    if (keyBusy) return
    setKeyBusy(true)
    setKeyError('')
    try {
      const value = await mobileApi.rotateKey()
      setApiKey(value.key)
      setKeyVisible(true)
      setConfirmRotate(false)
      setGatewayNotice(lang === 'zh' ? 'API Key 已轮换，旧 Key 立即失效。' : 'API key rotated; the old key no longer works.')
      haptic(12)
    } catch (reason) {
      setKeyError(reason instanceof Error ? reason.message : (lang === 'zh' ? '轮换 API Key 失败' : 'Could not rotate the API key'))
    } finally {
      setKeyBusy(false)
    }
  }

  if (loading && !summary) {
    return (
      <div className="m-stack ofm-view" aria-busy="true">
        <Skeleton height={154} radius={22} />
        <Skeleton height={220} radius={22} />
        <Skeleton height={170} radius={22} />
      </div>
    )
  }

  if (hardError && !summary) return <ErrorState message={hardError} onRetry={onRefresh} />

  const running = gateway?.running === true
  const currentPort = gateway?.port
  const baseUrl = `${summary?.baseUrl ?? localMobileOrigin()}/v1`
  const gatewayTone = gateway?.error ? 'danger' : running ? 'success' : enabled ? 'warning' : 'neutral'
  const gatewayLabel = gateway?.error
    ? (lang === 'zh' ? '启动失败' : 'Failed')
    : running ? (lang === 'zh' ? '运行中' : 'Running') : enabled ? (lang === 'zh' ? '等待启动' : 'Starting') : (lang === 'zh' ? '已关闭' : 'Off')

  return (
    <div className="m-stack ofm-view">
      {gatewayNotice ? <div className="ofm-inline-banner is-success" role="status"><Check size={16} /><span>{gatewayNotice}</span></div> : null}
      {gatewayError || error ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={16} /><span>{gatewayError || error}</span></div> : null}

      <Card className="ofm-connect-card" tone="elevated">
        <div className="ofm-connect-heading">
          <span className={cx('ofm-connect-icon', running && 'is-on')}><Smartphone size={22} /></span>
          <div className="m-grow">
            <div className="ofm-service-title">
              <strong>{lang === 'zh' ? '局域网手机网关' : 'LAN phone gateway'}</strong>
              <Badge tone={gatewayTone} dot>{gatewayLabel}</Badge>
            </div>
            <p>{lang === 'zh' ? '让同一 Wi‑Fi 下的手机打开完整 OFM 手机端。网关只绑定局域网，不经过云端。' : 'Open the full OFM mobile app on a phone on the same Wi-Fi. The gateway stays on your LAN and never uses a cloud relay.'}</p>
          </div>
          <Toggle
            checked={enabled}
            disabled={gatewayBusy}
            label={lang === 'zh' ? '开启局域网手机网关' : 'Enable the LAN phone gateway'}
            onChange={next => { void saveGateway(next) }}
          />
        </div>

        <div className="ofm-port-row">
          <label htmlFor="ofm-mobile-port">
            <span>{lang === 'zh' ? '监听端口' : 'Listen port'}</span>
            <input
              id="ofm-mobile-port"
              type="number"
              inputMode="numeric"
              min={0}
              max={65535}
              step={1}
              value={port}
              disabled={gatewayBusy}
              placeholder={lang === 'zh' ? '0 = 自动' : '0 = auto'}
              onChange={event => setPort(event.target.value.replace(/[^\d]/g, '').slice(0, 5))}
            />
          </label>
          <Button
            variant="secondary"
            busy={gatewayBusy}
            onClick={() => { void saveGateway(enabled) }}
          >
            {lang === 'zh' ? '保存端口' : 'Save port'}
          </Button>
        </div>
        <p className="ofm-detail-footnote">
          <Wifi size={14} />
          {lang === 'zh' ? '端口 0 由系统自动选择。修改端口会短暂重启网关，已配对设备无需重新配对。' : 'Port 0 lets the system choose one. Changing the port restarts the gateway briefly; paired devices stay paired.'}
        </p>

        {gateway?.error ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={15} /><span>{gateway.error}</span></div> : null}

        <div className="ofm-address-block">
          <div className="ofm-address-head">
            <strong>{lang === 'zh' ? '局域网访问地址' : 'LAN addresses'}</strong>
            <span>{running ? (currentPort ? `:${currentPort}` : '') : (lang === 'zh' ? '网关未运行' : 'Gateway is not running')}</span>
          </div>
          {running && gateway?.baseUrls?.length ? (
            <div className="ofm-address-list">
              {gateway.baseUrls.map(url => (
                <div className="ofm-address-row" key={url}>
                  <Link2 size={15} />
                  <code>{url}</code>
                  <button type="button" aria-label={lang === 'zh' ? '复制地址' : 'Copy address'} onClick={() => { void copy(`url:${url}`, url) }}>
                    {copied === `url:${url}` ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                </div>
              ))}
            </div>
          ) : enabled && addresses.length > 0 ? (
            <div className="ofm-address-list">
              {addresses.map(address => (
                <div className="ofm-address-row is-pending" key={address}>
                  <Link2 size={15} />
                  <code>{address}</code>
                  <span className="ofm-pending-tag">{lang === 'zh' ? '待启动' : 'Pending'}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="ofm-muted-copy">
              {enabled
                ? (lang === 'zh' ? '正在等待网关就绪。若端口被占用，请更换端口后重试。' : 'Waiting for the gateway. If the port is busy, choose another one and retry.')
                : (lang === 'zh' ? '开启网关后，这里会列出可用的局域网地址。' : 'Enable the gateway to list reachable LAN addresses.')}
            </p>
          )}
        </div>
      </Card>

      <Card className="ofm-pairing-card" tone="elevated">
        <div className="ofm-pairing-head">
          <span className="ofm-connect-icon is-violet"><QrCode size={22} /></span>
          <div className="m-grow">
            <strong>{lang === 'zh' ? '一次性配对码' : 'One-time pairing code'}</strong>
            <p>{lang === 'zh' ? '配对码 5 分钟内有效且只能使用一次。请只在自己信任的设备上扫描。' : 'Codes last five minutes and work once. Only scan on a device you trust.'}</p>
          </div>
        </div>

        {pairing ? (
          <div className={cx('ofm-pairing-live', pairingExpired && 'is-expired')}>
            <div className="ofm-qr-frame">
              {qrDataUrl ? (
                <img src={qrDataUrl} alt={lang === 'zh' ? '手机配对二维码' : 'Phone pairing QR code'} width={220} height={220} />
              ) : (
                <div className="ofm-qr-placeholder" role="status"><LoaderCircle size={24} className="ofm-spin" /><span>{lang === 'zh' ? '正在生成二维码…' : 'Generating QR code…'}</span></div>
              )}
              {pairingExpired ? <div className="ofm-qr-expired"><span>{lang === 'zh' ? '配对码已过期' : 'Code expired'}</span></div> : null}
            </div>
            <div className="ofm-pairing-details">
              <span className="ofm-pairing-label">{lang === 'zh' ? '配对码' : 'Pairing code'}</span>
              <button type="button" className="ofm-pair-code" onClick={() => { void copy('code', pairing.code, lang === 'zh' ? '已复制配对码' : 'Pairing code copied') }}>
                <strong>{pairing.code}</strong>
                {copied === 'code' ? <Check size={18} /> : <Copy size={18} />}
              </button>
              <div className="ofm-countdown">
                <span>{pairingExpired ? (lang === 'zh' ? '已过期' : 'Expired') : (lang === 'zh' ? '剩余有效时间' : 'Expires in')}</span>
                <strong>{countdown(pairingRemaining)}</strong>
                <small>{expiryLabel(pairing.expiresAt)}</small>
              </div>
              {usingFallbackAddress ? (
                <div className="ofm-inline-banner is-warning" role="note">
                  <CircleAlert size={15} />
                  <span>{lang === 'zh' ? '当前没有可用的局域网地址，二维码已回退为当前页面地址；手机可能无法访问，请先开启网关。' : 'No LAN address is available, so the QR falls back to this page’s address. The phone may not reach it until the gateway is running.'}</span>
                </div>
              ) : null}
              {pairingUrls.length > 1 ? (
                <label className="ofm-select-field">
                  <span>{lang === 'zh' ? '二维码使用的地址' : 'QR address'}</span>
                  <select value={pairTarget} onChange={event => setPairTarget(event.target.value)}>
                    {pairingUrls.map(url => <option key={url} value={url}>{url.replace(/#pair=.*/, '')}</option>)}
                  </select>
                </label>
              ) : pairingUrls.length === 1 ? (
                <div className="ofm-pair-link">
                  <span>{lang === 'zh' ? '配对链接' : 'Pairing link'}</span>
                  <code>{pairingUrls[0]}</code>
                  <button type="button" aria-label={lang === 'zh' ? '复制配对链接' : 'Copy pairing link'} onClick={() => { void copy('link', pairingUrls[0], lang === 'zh' ? '已复制配对链接' : 'Pairing link copied') }}>
                    {copied === 'link' ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="ofm-pairing-empty">
            <p>{lang === 'zh' ? '生成后会同时显示配对码与二维码，不会写入浏览器存储。' : 'Generating shows a code and QR together; neither is written to browser storage.'}</p>
            <Button
              variant="primary"
              full
              busy={pairingBusy}
              icon={<QrCode size={17} />}
              onClick={() => { void createPairing() }}
            >
              {lang === 'zh' ? '生成一次性配对码' : 'Create one-time code'}
            </Button>
          </div>
        )}

        {pairingError ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={15} /><span>{pairingError}</span></div> : null}
        {pairing ? (
          <Button
            variant="secondary"
            full
            busy={pairingBusy}
            icon={<RefreshCw size={15} />}
            onClick={() => { void createPairing() }}
          >
            {lang === 'zh' ? '重新生成配对码' : 'Generate a new code'}
          </Button>
        ) : null}
        <div className="ofm-security-note">
          <ShieldCheck size={16} />
          <p>{lang === 'zh' ? '配对成功后，设备凭据只保存在这台手机和服务端；可在下方随时吊销。请勿通过聊天或截图把配对码发给他人。' : 'After pairing, the device credential stays on this phone and the server; revoke it below at any time. Never share a pairing code in chat or a screenshot.'}</p>
        </div>
      </Card>

      <section>
        <SectionHeader
          title={lang === 'zh' ? '已连接设备' : 'Connected devices'}
          subtitle={devices.length > 0
            ? (lang === 'zh' ? `${devices.length} 台设备` : `${devices.length} devices`)
            : (lang === 'zh' ? '暂无已配对设备' : 'No paired devices')}
          action={<Button variant="ghost" size="sm" busy={devicesLoading} icon={<RefreshCw size={14} />} onClick={() => { void loadDevices() }}>{lang === 'zh' ? '刷新' : 'Refresh'}</Button>}
        />
        <Card className="ofm-devices-card" tone="elevated">
          {devicesError ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={15} /><span>{devicesError}</span></div> : null}
          {devicesLoading && devices.length === 0 ? (
            <div className="ofm-stack-sm"><Skeleton height={62} radius={14} /><Skeleton height={62} radius={14} /></div>
          ) : devices.length === 0 ? (
            <EmptyState
              icon={<Smartphone size={22} />}
              title={lang === 'zh' ? '还没有设备连接' : 'No connected devices'}
              description={lang === 'zh' ? '生成配对码并在手机上打开链接，完成配对后会出现在这里。' : 'Create a pairing code and open the link on a phone; the device appears here after pairing.'}
            />
          ) : (
            <div className="ofm-device-list">
              {devices.map(device => (
                <div className="ofm-device-row" key={device.id}>
                  <span className="ofm-device-icon"><Smartphone size={18} /></span>
                  <div className="m-grow">
                    <strong>{device.name}</strong>
                    <span>{lang === 'zh' ? `最近活动 ${relativeTime(device.lastSeenAt, lang)}` : `Last seen ${relativeTime(device.lastSeenAt, lang)}`}</span>
                    <small>{lang === 'zh' ? `配对于 ${relativeTime(device.createdAt, lang)} · 凭据到期 ${relativeTime(device.expiresAt, lang)}` : `Paired ${relativeTime(device.createdAt, lang)} · credential expires ${relativeTime(device.expiresAt, lang)}`}</small>
                  </div>
                  <button
                    type="button"
                    className="ofm-danger-icon"
                    aria-label={lang === 'zh' ? `吊销 ${device.name}` : `Revoke ${device.name}`}
                    onClick={() => setConfirmRevoke(device)}
                  >
                    <Trash2 size={17} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </Card>
      </section>

      <Card className="ofm-keys-card" tone="elevated">
        <div className="ofm-connect-heading">
          <span className="ofm-connect-icon is-blue"><KeyRound size={22} /></span>
          <div className="m-grow">
            <strong>{lang === 'zh' ? 'API 接入' : 'API access'}</strong>
            <p>{lang === 'zh' ? '给桌面客户端、脚本或智能体连接 OFM 的本地接口。' : 'Connect desktop clients, scripts, or agents to the local OFM endpoint.'}</p>
          </div>
        </div>

        <div className="ofm-copy-field">
          <div>
            <span>API Base URL</span>
            <code>{baseUrl}</code>
          </div>
          <Button variant="secondary" size="sm" icon={copied === 'base' ? <Check size={14} /> : <Copy size={14} />} onClick={() => { void copy('base', baseUrl, lang === 'zh' ? '已复制 API 地址' : 'API base URL copied') }}>
            {copied === 'base' ? (lang === 'zh' ? '已复制' : 'Copied') : (lang === 'zh' ? '复制' : 'Copy')}
          </Button>
        </div>

        <div className="ofm-key-field">
          <span>{lang === 'zh' ? 'API Key（默认掩码）' : 'API key (masked by default)'}</span>
          <div className="ofm-key-row">
            <code>{keyVisible && apiKey ? apiKey : apiKey ? maskKey(apiKey) : (lang === 'zh' ? '点击查看以读取本机 Key' : 'Reveal to read the local key')}</code>
            <button type="button" aria-label={keyVisible ? (lang === 'zh' ? '隐藏 API Key' : 'Hide API key') : (lang === 'zh' ? '查看 API Key' : 'Reveal API key')} disabled={keyBusy} onClick={() => { void revealKey() }}>
              {keyBusy ? <LoaderCircle size={17} className="ofm-spin" /> : keyVisible ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
            <button
              type="button"
              aria-label={lang === 'zh' ? '复制 API Key' : 'Copy API key'}
              disabled={!apiKey || keyBusy}
              onClick={() => { void copyKey() }}
            >
              {copied === 'key' ? <Check size={17} /> : <Copy size={17} />}
            </button>
          </div>
        </div>

        {keyError ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={15} /><span>{keyError}</span></div> : null}

        <Button
          variant="secondary"
          full
          icon={<RotateCcw size={15} />}
          onClick={() => setConfirmRotate(true)}
        >
          {lang === 'zh' ? '轮换 API Key' : 'Rotate API key'}
        </Button>
        <div className="ofm-security-note is-danger">
          <ShieldAlert size={16} />
          <p>{lang === 'zh' ? '轮换后旧 Key 会立即失效，所有使用旧 Key 的客户端都需要更新。管理令牌与手机配对凭据不会显示在这里。' : 'Rotating invalidates the old key immediately; every client using it must be updated. Management tokens and phone credentials never appear here.'}</p>
        </div>
      </Card>

      <Sheet
        open={confirmEnable}
        onClose={() => setConfirmEnable(false)}
        title={lang === 'zh' ? '开启局域网手机网关？' : 'Enable the LAN phone gateway?'}
        size="auto"
        footer={
          <div className="ofm-sheet-actions">
            <Button variant="secondary" full onClick={() => setConfirmEnable(false)}>{lang === 'zh' ? '取消' : 'Cancel'}</Button>
            <Button
              variant="primary"
              full
              busy={gatewayBusy}
              icon={<Wifi size={15} />}
              onClick={() => { setConfirmEnable(false); void saveGateway(true, port, true) }}
            >
              {lang === 'zh' ? '确认开启' : 'Enable gateway'}
            </Button>
          </div>
        }
      >
        <p className="ofm-confirm-copy">
          {lang === 'zh'
            ? '同一局域网内的设备可以访问 OFM 手机登录页；仍需一次性配对码才能控制服务。请仅在可信的 Wi‑Fi 网络中开启。'
            : 'Devices on the same network can reach the OFM mobile sign-in page, but still need a one-time pairing code to control the service. Enable this only on trusted Wi-Fi.'}
        </p>
      </Sheet>

      <Sheet
        open={Boolean(confirmRevoke)}
        onClose={() => setConfirmRevoke(null)}
        title={lang === 'zh' ? '吊销这台设备？' : 'Revoke this device?'}
        size="auto"
        footer={
          <div className="ofm-sheet-actions">
            <Button variant="secondary" full onClick={() => setConfirmRevoke(null)}>{lang === 'zh' ? '取消' : 'Cancel'}</Button>
            <Button
              variant="danger"
              full
              busy={Boolean(confirmRevoke && revoking === confirmRevoke.id)}
              icon={<Trash2 size={15} />}
              onClick={() => { if (confirmRevoke) void revoke(confirmRevoke) }}
            >
              {lang === 'zh' ? '确认吊销' : 'Revoke device'}
            </Button>
          </div>
        }
      >
        <p className="ofm-confirm-copy">
          {lang === 'zh'
            ? `“${confirmRevoke?.name ?? ''}”会立即退出登录，之后必须重新输入新的配对码。此操作不可撤销。`
            : `“${confirmRevoke?.name ?? ''}” will be signed out immediately and must pair again with a new code. This cannot be undone.`}
        </p>
      </Sheet>

      <Sheet
        open={confirmRotate}
        onClose={() => setConfirmRotate(false)}
        title={lang === 'zh' ? '轮换 API Key？' : 'Rotate API key?'}
        size="auto"
        footer={
          <div className="ofm-sheet-actions">
            <Button variant="secondary" full onClick={() => setConfirmRotate(false)}>{lang === 'zh' ? '取消' : 'Cancel'}</Button>
            <Button variant="danger" full busy={keyBusy} icon={<RotateCcw size={15} />} onClick={() => { void rotateKey() }}>
              {lang === 'zh' ? '确认轮换' : 'Rotate key'}
            </Button>
          </div>
        }
      >
        <p className="ofm-confirm-copy">
          {lang === 'zh'
            ? '旧 API Key 会立即失效，正在使用它的客户端、脚本与智能体将无法继续调用，直到更新为新 Key。'
            : 'The old API key stops working immediately. Clients, scripts, and agents using it cannot call OFM until updated.'}
        </p>
      </Sheet>
    </div>
  )
}
