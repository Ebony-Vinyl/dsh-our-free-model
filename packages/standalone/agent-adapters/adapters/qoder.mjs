/**
 * Qoder CLI / Qoder CN, ported from Magpie's internal/agent/qoder.go
 * (revision 3bf298e7, MIT). The Go adapter writes a custom OpenAI provider
 * and selects it as `<provider>/<model>`; this port keeps that shape and
 * restores the whole file from the journal on disconnect.
 */
import fs from 'node:fs'
import path from 'node:path'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { adapterPath, readConfig, snapshotFile, writeConfigText } from '../helpers.mjs'

function build({ id, name, env, dir, bin, aliases }) {
  return {
    id, name, format: 'json',
    path(ctx) {
      const root = ctx.env[env] || path.join(ctx.home, dir)
      return path.join(root, 'settings.json')
    },
    detect(ctx) {
      if (ctx.env[env]) return true
      return ctx.env.PATH?.split(path.delimiter).some(root => {
        for (const candidate of [bin, ...aliases]) {
          try { if (fs.existsSync(path.join(root, candidate))) return true } catch {}
        }
        return false
      }) === true
    },
    apply(ctx) {
      const file = adapterPath(this, ctx)
      const before = snapshotFile(file)
      const current = readConfig(file, 'json')
      let text = current.text || '{}\n'
      const provider = {
        displayName: 'magpie',
        protocol: 'openai',
        baseUrl: `${ctx.gateway.baseUrl.replace(/\/$/, '')}/v1`,
        apiKey: ctx.gateway.key,
        models: [{ model: ctx.model, displayName: ctx.model }],
      }
      text = editConfig(text, 'json', ['providers', 'magpie'], provider)
      text = editConfig(text, 'json', ['model', 'name'], `magpie/${ctx.model}`)
      writeConfigText(file, text)
      return [{ file, format: 'json', before }]
    },
  }
}

export const qoder = build({
  id: 'qoder',
  name: 'Qoder',
  env: 'QODER_CONFIG_DIR',
  dir: '.qoder',
  bin: 'qodercli',
  aliases: ['qoder-cli'],
})

export const qoderCN = build({
  id: 'qoder-cn',
  name: 'Qoder CN',
  env: 'QODERCN_CONFIG_DIR',
  dir: '.qoder-cn',
  bin: 'qoderclicn',
  aliases: ['qodercn', 'qodercn-cli'],
})
