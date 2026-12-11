import path from 'node:path'
import { mediaFail } from '../../media/errors.mjs'

export function mediaEnvironment(data, platform = process.platform) {
  // No inherited PATH, proxy, token, PYTHONPATH or provider environment.
  const env = {
    HOME: data, USERPROFILE: data, APPDATA: path.join(data, 'user'), LOCALAPPDATA: path.join(data, 'cache'),
    TEMP: path.join(data, 'temp'), TMP: path.join(data, 'temp'), XDG_CACHE_HOME: path.join(data, 'cache'),
    HF_HOME: path.join(data, 'cache/hf'), TORCH_HOME: path.join(data, 'cache/torch'),
    HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', COMFYUI_DISABLE_PRODUCT_TIPS: '1',
  }
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    env.SystemRoot = systemRoot
    env.PATH = path.join(systemRoot, 'System32')
  } else env.PATH = '/usr/bin:/bin'
  return env
}
export function mediaArgv(entry, versionRoot, data, port, keyFile) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) mediaFail('INVALID_INPUT')
  const executable = path.join(versionRoot, ...entry.executable.split('/'))
  if (entry.engineId === 'sdcpp') return [executable, '--listen-ip', '127.0.0.1', '--listen-port', String(port),
    '--model-dir', path.join(data, 'models'), '--output-dir', path.join(data, 'output'), '--autodl', 'off', '--no-media-view', '--api-key-file', keyFile]
  return [executable, '-s', path.join(versionRoot, ...entry.main.split('/')),
    '--listen', '127.0.0.1', '--port', String(port), '--disable-auto-launch', '--disable-all-custom-nodes',
    '--offline', '--disable-partner-nodes', '--disable-metadata', '--disable-product-tips', '--disable-assets',
    '--base-directory', data, '--input-directory', path.join(data, 'input'), '--output-directory', path.join(data, 'output'),
    '--temp-directory', path.join(data, 'temp'), '--user-directory', path.join(data, 'user'), '--models-directory', path.join(data, 'models'),
    '--force-fp16', '--fp16-text-enc', '--fp32-vae', '--disable-xformers', '--use-pytorch-cross-attention', '--cache-none', '--reserve-vram', '1']
}
