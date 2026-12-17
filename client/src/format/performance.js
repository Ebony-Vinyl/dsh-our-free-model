    /** The strip's latency figure, in the site's own spelling (`144.96s`). */
    function formatLatency(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n < 0) return '—'
      return `${(n / 1000).toFixed(2)}s`
    }

    /** The strip's throughput figure, in the site's own spelling (`55.9t/s`). */
    function formatSpeed(tps) {
      const n = Number(tps)
      if (!Number.isFinite(n) || n < 0) return '—'
      return `${n.toFixed(1)}t/s`
    }

