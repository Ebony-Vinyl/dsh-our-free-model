    function kilo(value) {
      const n = Math.round(Number(value) || 0)
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
      if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}K`
      return String(n)
    }

    /**
     * A money balance, in the currency's own units.
     *
     * `kilo()` is a *token* formatter: it rounds to an integer and appends K/M.
     * Running a dollar balance through it turned $5.00 into "5" and $1234.56
     * into "1.2K", which reads as a token count, not a balance (issue #821).
     * Cline is the channel that declares `unit: 'dollars'`.
     */
    /**
     * Normalize a locale tag to the canonical ICU tags this UI needs. This is
     * what keeps `id`, `id-ID`, `zh-CN`, and `ru-RU` consistent: previously
     * `money()` special-cased only the bare `id`, so `id-ID` fell through to
     * `en-US` and printed `2.50` while `id` printed `2,50`.
     */
    function localeTag(locale) {
      const tag = String(locale ?? '').toLowerCase()
      if (tag.startsWith('zh')) return 'zh-CN'
      if (tag.startsWith('ru')) return 'ru-RU'
      if (tag.startsWith('id')) return 'id-ID'
      return 'en-US'
    }

    function money(value, locale) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      const digits = Math.abs(n) >= 100 ? 0 : 2
      try {
        return n.toLocaleString(localeTag(locale),
          { minimumFractionDigits: digits, maximumFractionDigits: digits })
      } catch { return n.toFixed(digits) }
    }

    /** Format a balance with the formatter its declared unit calls for. */
    function balanceText(value, capability, locale, full = false) {
      if (capability?.unit === 'dollars') return money(value, locale)
      if (full) {
        const number = Number(value)
        if (!Number.isFinite(number)) return '—'
        return number.toLocaleString(localeTag(locale), { maximumFractionDigits: 6 })
      }
      return kilo(value)
    }

    /** Russian relative time through Intl, so "5 минут назад" stays grammatical. */
    function ruRelative(seconds, future, round = Math.round) {
      const rtf = new Intl.RelativeTimeFormat('ru', { numeric: 'auto' })
      const sign = future ? 1 : -1
      if (seconds < 60) return rtf.format(sign * seconds, 'second')
      if (seconds < 3600) return rtf.format(sign * round(seconds / 60), 'minute')
      if (seconds < 86400) return rtf.format(sign * round(seconds / 3600), 'hour')
      return rtf.format(sign * round(seconds / 86400), 'day')
    }
    /** Indonesian relative time through Intl, so "5 menit lalu" stays grammatical. */
    function idRelative(seconds, future, round = Math.round) {
      const rtf = new Intl.RelativeTimeFormat('id', { numeric: 'auto' })
      const sign = future ? 1 : -1
      if (seconds < 60) return rtf.format(sign * seconds, 'second')
      if (seconds < 3600) return rtf.format(sign * round(seconds / 60), 'minute')
      if (seconds < 86400) return rtf.format(sign * round(seconds / 3600), 'hour')
      return rtf.format(sign * round(seconds / 86400), 'day')
    }
    function ago(ts, locale) {
      if (!ts) return '—'
      const zh = String(locale ?? '').toLowerCase().startsWith('zh')
      // A future timestamp is a deadline, not an age: the lane breaker's
      // `retryAt` is in the future by definition, and reading it through the
      // past-tense branch printed "1 秒前" for a window still nineteen hours
      // out. `until(…)` below is the honest reading of the same instant.
      if (ts > Date.now()) return until(ts, locale)
      if (String(locale ?? '').toLowerCase().startsWith('ru')) return ruRelative(Math.max(1, Math.round((Date.now() - ts) / 1000)), false)
      if (String(locale ?? '').toLowerCase().startsWith('id')) return idRelative(Math.max(1, Math.round((Date.now() - ts) / 1000)), false)
      const seconds = Math.max(1, Math.round((Date.now() - ts) / 1000))
      if (seconds < 60) return zh ? `${seconds} 秒前` : `${seconds}s ago`
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes}m ago`
      const hours = Math.round(minutes / 60)
      if (hours < 24) return zh ? `${hours} 小时前` : `${hours}h ago`
      return zh ? `${Math.round(hours / 24)} 天前` : `${Math.round(hours / 24)}d ago`
    }

    /** Count forward to a deadline: "还有 19 小时" / "in 19h". */
    function until(ts, locale) {
      if (!ts) return '—'
      const zh = String(locale ?? '').toLowerCase().startsWith('zh')
      // Floor, not round: a deadline 90 minutes out is "1 小时后", and rounding
      // it up to "2 小时后" would overstate the wait by up to half a unit. `ago`
      // rounds because an age is a summary; a countdown is a promise.
      const seconds = Math.max(1, Math.floor((ts - Date.now()) / 1000))
      if (String(locale ?? '').toLowerCase().startsWith('ru')) return ruRelative(seconds, true, Math.floor)
      if (String(locale ?? '').toLowerCase().startsWith('id')) return idRelative(seconds, true, Math.floor)
      if (seconds < 60) return zh ? `${seconds} 秒后` : `in ${seconds}s`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return zh ? `${minutes} 分钟后` : `in ${minutes}m`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return zh ? `${hours} 小时后` : `in ${hours}h`
      return zh ? `${Math.floor(hours / 24)} 天后` : `in ${Math.floor(hours / 24)}d`
    }

