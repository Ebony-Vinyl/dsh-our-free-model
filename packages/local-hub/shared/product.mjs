import { createLocalHub } from '../index.mjs'
import { sendHubError } from '../api.mjs'
import { LocalHubError } from '../contracts.mjs'
import { createEacAudioPort } from './providers.mjs'
import { createManagedAgentPorts } from './agent-host.mjs'
import { createRuntimeHostPorts } from './runtime-ports.mjs'

/** Host-owned settings, account admission and the existing loopback listener
 * stay live across provider edits, workbench startup and listener changes. */
export function createProductLocalHub({
  dataDir, logger = console, settings, eac, eacAccess, gateway, localHubOptions,
  runtime, candidateReady, workbench, library, agentOrigin, onReady,
}) {
  const ports = localHubOptions?.ports
  const startup = new AbortController()
  let active, ready, closing, restored
  async function restore(hub) {
    if (startup.signal.aborted || !agentOrigin()) return
    restored ??= Promise.resolve(hub.restoreAgentBindings()).catch(error => {
      restored = undefined
      throw error
    })
    return restored
  }
  async function open() {
    const hub = await createLocalHub({
      ...localHubOptions, dataDir, logger, startupSignal: startup.signal,
      ports: {
        ...ports, gateway, agentOrigin,
        providers: {
          ...createRuntimeHostPorts({ runtime, candidateReady }),
          ...ports?.providers,
          eacAudio: createEacAudioPort(eac),
          eacAccess,
        },
        agents: ports?.agents ?? createManagedAgentPorts({
          dataDir, workbench, library, nativeSelection: localHubOptions?.nativeAgentSelection,
        }),
      },
    })
    try {
      await restore(hub)
      startup.signal.throwIfAborted()
      onReady?.(hub)
      active = hub
      return hub
    } catch (error) {
      await hub.close()
      throw error
    }
  }
  return Object.freeze({
    get current() { return active },
    start() {
      if (startup.signal.aborted) return Promise.reject(new LocalHubError('LH_CLOSED', 503))
      if (!ready) {
        ready = open()
        void ready.catch(() => { if (!startup.signal.aborted) logger.warn?.('LH_NOT_READY') })
      }
      return ready
    },
    async restoreAgentBindings() {
      const hub = await ready
      if (hub) await restore(hub)
    },
    handleRequest(req, res, admission) {
      if (active) return active.handleRequest(req, res, admission)
      if (!admission.authenticated) sendHubError(req, res, new LocalHubError('LH_UNAUTHORIZED', 401))
      else if (!admission.privileged) sendHubError(req, res, new LocalHubError('LH_FORBIDDEN', 403))
      else sendHubError(req, res, new LocalHubError(closing ? 'LH_CLOSED' : 'LH_NOT_READY', 503))
      return true
    },
    handleAgentRequest(req, res) {
      if (active) return active.handleAgentRequest(req, res)
      if (!new URL(req.url, 'http://127.0.0.1').pathname.startsWith('/api/local-hub-agents/')) return false
      sendHubError(req, res, new LocalHubError(closing ? 'LH_CLOSED' : 'LH_NOT_READY', 503))
      return true
    },
    close() {
      if (closing) return closing
      startup.abort()
      active = undefined
      closing = (async () => {
        const hub = await ready?.catch(() => null)
        await restored?.catch(() => {})
        if (hub) await hub.close()
        else gateway.close()
      })()
      return closing
    },
  })
}
