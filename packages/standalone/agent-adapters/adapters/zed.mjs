/**
 * Zed, ported from Magpie's internal/agent/zed.go (revision 3bf298e7, MIT).
 *
 * Go writes its own OpenAI-compatible provider into Zed's settings.json
 * (`language_models.openai_compatible.magpie`: api_url + available_models),
 * picks it through `agent.default_model` {provider, model}, and keeps the
 * gateway key where Zed looks for it: the OS credential store, by API URL
 * (CredWriteW of "zed:url=<url>" on Windows, an Internet Password whose
 * server is the URL on macOS, a Secret Service item on Linux). The key never
 * goes into settings.json, so a connect whose credential cannot be written
 * must not leave a settings file behind that Zed cannot authenticate.
 *
 * Node has no credential-store client, so the key goes through the platform's
 * own tool: advapi32's CredWriteW driven by Windows PowerShell, and
 * /usr/bin/security on macOS. Linux needs the Secret Service over D-Bus,
 * which this runtime cannot speak; connect is refused there with
 * ADAPTER_UNSUPPORTED rather than writing a settings.json that cannot work.
 *
 * Zed's per-model metadata (context window, images, thinking levels) comes
 * from Magpie's catalog, which this port does not carry: the model is written
 * with the fallback window Go uses for a model it knows no window of, no
 * image support and no reasoning_effort, so Zed offers no thinking switch
 * instead of one for a level the model may not take.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }

const PROVIDER = 'magpie'
const WINDOW = 128000
const MAC_SECURITY = '/usr/bin/security'
const PROVIDER_PATH = ['language_models', 'openai_compatible', PROVIDER]

export function zedPath(ctx) {
  const custom = absoluteEnv(ctx, 'MAGPIE_ZED_CONFIG_DIR')
  if (custom !== '') return path.join(custom, 'settings.json')
  if (ctx.platform === 'darwin') return path.join(ctx.home, '.config', 'zed', 'settings.json')
  if (ctx.platform === 'win32') {
    const roaming = absoluteEnv(ctx, 'APPDATA') || path.join(ctx.home, 'AppData', 'Roaming')
    return path.join(roaming, 'Zed', 'settings.json')
  }
  const config = absoluteEnv(ctx, 'XDG_CONFIG_HOME') || path.join(ctx.home, '.config')
  return path.join(config, 'zed', 'settings.json')
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_INVALID')
  return model
}

function onPath(ctx, names) {
  const dirs = String(ctx.env?.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = ctx.platform === 'win32'
    ? String(ctx.env?.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const name of names) {
      for (const extension of extensions) {
        try { if (fs.statSync(path.join(dir, name + extension)).isFile()) return true } catch {}
      }
    }
  }
  return false
}

function modelEntry(model) {
  // Go's entry for a model whose catalog row this port does not have: the
  // fallback window, Chat Completions, and no reasoning_effort.
  return {
    name: model,
    display_name: model,
    max_tokens: WINDOW,
    capabilities: {
      tools: true, images: false,
      parallel_tool_calls: false, prompt_cache_key: false,
      chat_completions: true,
    },
  }
}

function availableModels(value, entry) {
  const prior = value?.language_models?.openai_compatible?.[PROVIDER]?.available_models
  const list = Array.isArray(prior) ? prior : []
  const out = []
  let replaced = false
  for (const item of list) {
    if (item && typeof item === 'object' && !Array.isArray(item) && item.name === entry.name) {
      const kept = { ...item, ...entry }
      // a level the user picked on the model stays, as Go keeps it
      if (item.reasoning_effort !== undefined && item.reasoning_effort !== null) kept.reasoning_effort = item.reasoning_effort
      out.push(kept)
      replaced = true
      continue
    }
    out.push(item)
  }
  if (!replaced) out.push(entry)
  return out
}

export const zed = {
  id: 'zed',
  name: 'Zed',
  format: 'jsonc',
  path: zedPath,
  detect(ctx) {
    try { if (fs.existsSync(zedPath(ctx))) return true } catch {}
    return onPath(ctx, ['zed', 'zeditor', 'zed-editor'])
  },
  apply(ctx) {
    const file = zedPath(ctx)
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    const url = `${base}/v1`
    const before = snapshotFile(file)
    const current = readConfig(file, 'jsonc')
    // The credential goes first: a settings file naming a provider Zed cannot
    // authenticate leaves the editor broken, while a credential written for a
    // settings file that is not is only an unused entry in the store.
    writeCredential(ctx, url, key)
    let text = current.exists ? current.text : '{}\n'
    text = editConfig(text, 'jsonc', [...PROVIDER_PATH, 'api_url'], url)
    text = editConfig(text, 'jsonc', [...PROVIDER_PATH, 'available_models'], availableModels(current.value, modelEntry(model)))
    text = editConfig(text, 'jsonc', ['agent', 'default_model'], { provider: PROVIDER, model })
    writeConfigText(file, text)
    return [{ file, format: 'jsonc', before }]
  },
}

function writeCredential(ctx, url, key) {
  // The seam keeps the tests off the real credential store.
  if (typeof ctx.keychain === 'function') {
    ctx.keychain({ platform: ctx.platform, url, key })
    return
  }
  if (ctx.platform === 'darwin') return macCredential(ctx, url, key)
  if (ctx.platform === 'win32') return windowsCredential(url, key)
  fail('ADAPTER_UNSUPPORTED')
}

function macCredential(ctx, url, key) {
  const args = ['add-internet-password', '-U']
  for (const app of zedApps(ctx)) args.push('-T', app)
  args.push('-T', MAC_SECURITY, '-s', url, '-a', 'Bearer', '-w', key)
  try {
    execFileSync(MAC_SECURITY, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, timeout: 60000 })
  } catch {
    fail('ADAPTER_KEYCHAIN_FAILED')
  }
}

function zedApps(ctx) {
  const candidates = [
    path.join(ctx.home, 'Applications', 'Zed.app'),
    path.join(ctx.home, 'Applications', 'Zed Preview.app'),
    '/Applications/Zed.app',
    '/Applications/Zed Preview.app',
  ]
  const found = []
  for (const candidate of candidates) {
    try { if (fs.statSync(candidate).isDirectory()) found.push(candidate) } catch {}
  }
  return found
}

function windowsCredential(url, key) {
  let directory
  try {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-zed-'))
    const script = path.join(directory, 'credential.ps1')
    fs.writeFileSync(script, WINDOWS_CREDENTIAL, { mode: 0o600, flag: 'wx' })
    const payload = JSON.stringify({
      target: `zed:url=${url}`,
      user: 'Bearer',
      blob: Buffer.from(key, 'utf8').toString('base64'),
    })
    execFileSync(powerShell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      input: payload, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 60000,
    })
  } catch {
    fail('ADAPTER_KEYCHAIN_FAILED')
  } finally {
    if (directory) {
      try { fs.rmSync(directory, { recursive: true, force: true }) } catch {}
    }
  }
}

function powerShell() {
  const system = process.env.SystemRoot ?? 'C:\\Windows'
  const candidate = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
  return 'powershell.exe'
}

// CREDENTIALW as advapi32 lays it out, Type CRED_TYPE_GENERIC (1) and Persist
// CRED_PERSIST_LOCAL_MACHINE (2), the blob the gateway key in UTF-8 as Zed
// reads it (zed_credential_windows.go). The payload arrives on stdin, never
// on a command line, and nothing here prints it.
const WINDOWS_CREDENTIAL = `$ErrorActionPreference = 'Stop'
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class OfmZedCredential
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIALW
    {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref CREDENTIALW credential, uint flags);

    public static bool Write(string target, string user, byte[] secret)
    {
        IntPtr name = Marshal.StringToHGlobalUni(target);
        IntPtr owner = Marshal.StringToHGlobalUni(user);
        IntPtr value = Marshal.AllocHGlobal(secret.Length == 0 ? 1 : secret.Length);
        try
        {
            if (secret.Length > 0)
            {
                Marshal.Copy(secret, 0, value, secret.Length);
            }
            CREDENTIALW credential = new CREDENTIALW();
            credential.Type = 1;
            credential.TargetName = name;
            credential.UserName = owner;
            credential.CredentialBlobSize = (uint)secret.Length;
            credential.CredentialBlob = value;
            credential.Persist = 2;
            return CredWrite(ref credential, 0);
        }
        finally
        {
            Marshal.FreeHGlobal(name);
            Marshal.FreeHGlobal(owner);
            Marshal.FreeHGlobal(value);
        }
    }
}
'@
$written = [OfmZedCredential]::Write($payload.target, $payload.user, [Convert]::FromBase64String($payload.blob))
if (-not $written) {
    throw ('CredWriteW failed with ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
}
`
