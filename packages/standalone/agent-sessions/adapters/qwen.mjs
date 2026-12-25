import path from 'node:path'
import { scanChatDirectory } from './gemini.mjs'

export default {
  id: 'qwen',
  name: 'Qwen Code',
  kind: 'cli',
  agent: 'qwen',
  capability: 'sessions',
  scan(context) {
    const roots = [
      path.join(context.home, '.qwen', 'tmp'),
      context.env?.QWEN_HOME ? path.join(context.env.QWEN_HOME, 'tmp') : null,
      context.dataDir ? path.join(context.dataDir, 'clients', 'qwen', '.qwen', 'tmp') : null,
    ].filter(Boolean)
    return scanChatDirectory({ tempRoots: roots, source: 'qwen', agent: 'qwen', agentName: 'Qwen Code', context })
  },
}
