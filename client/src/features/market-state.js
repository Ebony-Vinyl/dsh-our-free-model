    function createMarketRequestOwner({ fetch: fetchMarket, clock = Date.now } = {}) {
      let disposed = false
      let sequence = 0
      let generation = 0
      let pendingGet = null
      const isActive = () => !disposed
      const beginGet = () => {
        const token = Object.freeze({ sequence: ++sequence, generation, startedAt: clock() })
        pendingGet = token
        return { token, isCurrent: () => !disposed && token.sequence === sequence && token.generation === generation }
      }
      const beginMutation = () => {
        const interruptedGet = pendingGet !== null
        generation += 1
        pendingGet = null
        let finished = false
        return {
          token: Object.freeze({ generation, startedAt: clock() }),
          isCurrent: isActive,
          finish() {
            if (finished || disposed) return false
            finished = true
            const reconcile = interruptedGet || pendingGet !== null
            generation += 1
            pendingGet = null
            return reconcile
          },
        }
      }
      return {
        isActive, beginGet, beginMutation,
        get() {
          const request = beginGet()
          let promise
          try { promise = Promise.resolve(fetchMarket()) } catch (error) { promise = Promise.reject(error) }
          return {
            ...request,
            promise: promise.finally(() => { if (pendingGet === request.token) pendingGet = null }),
          }
        },
        dispose() { disposed = true; pendingGet = null },
      }
    }

    function applyMarketMutation(current, path, body, payload, refresh = true) {
      const next = refresh ? { ...current, ...payload, status: 'ready' } : current
      let id
      let patch
      if (path === '/extensions/install' && payload?.record !== undefined) {
        id = payload.record.id
        patch = {
          installed: true, installedVersion: payload.record.version, updateAvailable: false,
          enabled: payload.record.enabled === true, state: payload.record.state,
        }
      } else if (path === '/extensions/uninstall' && typeof body?.id === 'string') {
        id = body.id
        patch = { installed: false, enabled: false, updateAvailable: false, state: 'stopped' }
      } else if (path === '/extensions/toggle' && payload?.record !== undefined) {
        id = payload.record.id
        patch = { enabled: payload.record.enabled === true, state: payload.record.state }
      }
      /* A native row's card is built from the store roster, not from the VM
         install lock this patch writes. Without the roster update a card keeps
         offering 安装 after install, and keeps reading 已安装 after uninstall,
         until the next full read lands. */
      let updated = next
      if (payload?.nativeInstall === true && payload?.record !== undefined) {
        const packages = next.native?.available === true ? (next.native.packages ?? []) : []
        const row = { id: payload.record.id, version: payload.record.version, enabled: payload.record.enabled === true }
        updated = { ...next, native: { ...next.native, available: true, packages: packages.some(item => item.id === row.id)
          ? packages.map(item => item.id === row.id ? row : item)
          : [...packages, row] } }
      } else if (payload?.nativeUninstall === true && typeof id === 'string' && next.native?.available === true) {
        updated = { ...next, native: { ...next.native, packages: (next.native.packages ?? []).filter(row => row.id !== id) } }
      } else if (payload?.nativeToggle === true && payload?.record !== undefined && next.native?.available === true) {
        updated = { ...next, native: { ...next.native, packages: (next.native.packages ?? []).map(row => row.id === payload.record.id ? { ...row, enabled: payload.record.enabled === true } : row) } }
      }
      if (patch === undefined || updated.registry === null || updated.registry === undefined) return updated
      return {
        ...updated,
        registry: { ...updated.registry, plugins: updated.registry.plugins.map(row => row.id === id ? { ...row, ...patch } : row) },
      }
    }
