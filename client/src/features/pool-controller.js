    function createPoolController({ readPool, publish, setInterval, clearInterval }) {
      let started = false
      let disposed = false
      let timer
      const load = async () => {
        if (disposed) return
        let snapshot
        try {
          const data = await readPool()
          snapshot = { pool: data?.pool != null ? data : null, poolError: '' }
        } catch (error) {
          const code = /\(([^)]+)\)\s*$/.exec(String(error?.message ?? ''))?.[1] ?? ''
          snapshot = { pool: null, poolError: code }
        }
        if (!disposed) publish(snapshot)
      }
      return {
        start() {
          if (started || disposed) return
          started = true
          void load()
          if (!disposed) timer = setInterval(load, 30_000)
        },
        dispose() {
          if (disposed) return
          disposed = true
          if (timer !== undefined) clearInterval(timer)
        },
      }
    }
