/**
 * Our Free Model — browser half.
 *
 * Contributes three things to the web shell:
 *   1. a settings section (`settings.section` id `our-free-model`) holding the
 *      model roster with live availability, the usage dashboard, the OpenAI
 *      forward listener and the plugin's own switches;
 *   2. a first-run announcement (`settings.onboarding`) that is versioned, so
 *      bumping the copy re-announces once and never nags again;
 *   3. nothing else — no shadowing of the stock model picker, whose grouping by
 *      provider route is exactly the mechanism this plugin uses for its tag.
 *
 * Data is read over the plugin's own same-origin `/api/our-free-model/*` routes
 * rather than a typed Remote binding, because those routes are served by the same
 * host process on every kernel line this plugin targets.
 *
 * Hand-written ModuleLoader bundle: no build step, no dependency beyond the
 * `react` the shell already provides. Atlas tokens are scoped to this panel
 * and its own overlays and follow the host colour scheme.
 */
window.__ModuleLoader__.load({
  id: 'dsh-our-free-model',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const ReactDOM = require('react-dom')
    const { createElement: h, Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } = React

    const NS = 'settings.ourFreeModel'
    const inject = ['slots', 'locale']
    const SPONSOR_CARD_URL = 'https://beichenapi.com/register?aff=DL49WAC2DQNG'
    // Sponsor artwork, scaled proportionally for the existing 56px tile.
    const SPONSOR_LOGO = 'data:image/webp;base64,UklGRlYnAABXRUJQVlA4TEknAAAvX8AXAAGHkaSGzfwjeASo/4IlJy1E9H8C9gbAiAh/skr3Q0pJD/d8eGwgL+9zjt8P3wAkaYZ1u2eV3CN0+wz8R7l7ROhe8497SHufmbW+3rZkZiTWok3mB4d2rxWxully56N7zCwivBmItYpuZui2thkxOLEXWfRthsPTM5OcmQizXSTNrDnXEzDbm1xmNTPd3eQMgNrXORE454VpmO0t8gQw55iz8+R0g8wkz5qhsHd3ZswGzCwJIICIULcUuMOO4VvdDVS9+OEloLF3SYpMfHkBXVUFSZn+W90mST8sd9xVVZLkXpWJvdwDQOJjILG2tWOP9sqyn/j3/8S2MWYF038JKWD8KSVAbm1bdbPMbF95DEkN6b8MHDHzlRmeviBHkqRI8qrqYdhjhsXv6S/WidD/CUBdjqjkyBHhWENATe64Q7kUcIe6HIGgDCjkA+fKwBH1W8w6BCnLpAY9U8iU+4WipJw7jiX3idpV+XefS7lUq7gGjtHNUTOvnTKGQy7vcmmSLHr7x6SK5EG3jsWkAEOvech91/Myq7EsDeUbfjTfkiqsFeOMMlrXmcoH6Jhm4Taq36868jwqLZktU+F0Gz2J66BpdlmzVQEAM0+4H8I9n/c2v9YsABw/ub+VcvetPT8RwBGZlpbAH43XSVbEJdzl+m7NCAA9M2O2230THQDF9NY2vPH2UxtomVPmLKysAQiSJXO+GYBR+Odll1mm2ZbzSzTaJLmuXOc19wHFSTW7XHdvQUCw/xKtMrSqNipGxTgj7LMUa8pTUNpiwOldTvKbkZn3vGf/0ubagBYAxo+NZ1TzTcxynh65TKG755ln9hPwwqjBxVBxCHH+4SNIklNOwXd+pBdOCQI0POctLb7znXOAAE33AYIAzQMAaBEAHJuUBwA4cnyN1xUaEBi0bSQpSfmj3r0HQkRMAIgoIPJaFUDltSgvfMFNLfnTav6yGl89qhDxyeFarWnpxc5VrXNcd6x0rVUdO2s6tpw1MLWYxejqUW2XjR0gVGNuVauWxzrXda0SQI/aZVZcWG1b21a1Qz3avXH38YYeClxA+aoicPOdb17/I3/LiiTJkSyPUwCOP70HQYvOj57jwKBtG0HO3fMH+wCukNpIEiQ5W7eEjj+re562IiaAUm3brm2lj3Xu+wZoKMAAAqjiX0cq/hzetIGgbds4P5jzJ/hSbCTJkSSZRx1/pr+Gr8PfT0b4urbtkKRt21e0H4yIVKXKdtVo27a7py7btq+p65q2bdtW27bKylJmZzjigCXb2hNJkt73y2Tm4elZ3hmUpzyzqZinzUyznvWU9tBD3BKugJmZk9kTAs1M0mcN/z9DkqTf7/+PiETVTg0f1aq1tu2zbdu2bd+95Cvbtm1b3eOZrsqqysyI+Ef4rm1LkUTbtnofZuaQnDmZmUGAWebn1GBKMgWaOswpBPP8Y2ZaK5LcPcxsjK4G7di2VdtK62s9d/97QP4JUWTg7oez16QjSbZrW6nqfc5VaK3B/oHP8BgD42ESeHi4Wosv3n/3rI74vL81YhkxIClCMCBBIwBULFTbJZoywRYy0guwOS5hI6YAcxltaUbSMIpZEGxJdhaXmYXEswKAOaxrhiWrCVszECA1UIabCggmQBTIOADIBBBhAUUEIbCQBA5ST0ytaBtoC2o1kczSBDYmIQBlgQGBoVGzGGPMTMgoBgsQoDIZQAJAFQAEUBoIHicFQOy0WoZaYUAAiKQZgqYVKExIGQHLAA0Co8hwW2AVmcJAOsMAGCggJYyMjUBtBEYASgjVAJCqKWsNQQYhtACgkBYgAATQEFNhAApxxBEwDd5cU41QCQQDkGDKiGWEYAhA2xrKrgxEikxgNNpimLZtR1GAQqQBQI2ZAAFsJplmZIMswMoUw1gABcA4UIIkIBGhNgKyAWBWsBkA3NIoNCq1iESEUqGQABiYbbKEMSY0gk0MVYx1IExkSGhrAsTCFm2hxgFpZAUAciMyEQDYgBg2hQFAEMGqEgCQiAhjRmCkRhgSMAhMYDQJEQADGnEWgQMkNCE0QgBFRdtVoGAABoMA0AxUsJQ1WhAMCHo2waBsViYUYiKSFQPQJlbWEhDDMgIIg6gadgJUACgEBAKCBDAZgEFB3ABAIySgeC3MtVGVCBgCBuIoqYWIYVBgFAUm3BbNEjAZDAQwAihAhQFhI4ECYiUAS7ABAg0xDBIQUILFwCXSkhFlmAAAgQkQWcwQEAHaCDEBWaaiDII1iQTjKrJoaqhZrCrjJk5DkTFMYAyCBgbAxsJSNr1jap3lpshiBgaIfeZDAcwRMkJGLGioDGCZEQUBAFUzc4IgYBBBgqjaLiEwbFAQEIVgEIuptDLWdh57fKH2CPlMom2NYi0AuNoWCQBDU0yBAGAEJBvZAJgsATIJAIFBCokAihGMwIgBCJoDIVkhhAQIkYQVjZdHLVdF2VMFhOdJQpSaAKUmAmgYiArQJAMgoU2l1AgAaEzICgE1FQmKYq6lCKGZgcQmtJEASBmdZaNJCxhU9PGrXzlpwzsaETg1xp9lVIOWWVJkYjKKFClMQcOXpQg41GqTUZSFMAAxBqCMUIAo2AQaGVA0BnAUVh41ws4AwYgkrHlxtPWVmrKVMiQuUy2lscUgyECRdBZBCAIAZDARY4gAELKFCRUAAhGDwFAFw4SMTCCGbEgQLFCyicljRMCIKel9ebTqpVyfxsxbOUNGVUyZBqbCUC2jgRgUbASYBiUEATKM2BARAQVGwGICpRmxbCKq0SojUJsSMMqmCEoaYim2YTtKKC1svUaQeiPhbd956f//dTSTjmahxYSVZRUAkaGoFiAgiMAwCiOEwoSIAtA0JYlRLBIyApsQAdCIahsQQwi2ML0YQC0MFRKhEcQqttYduw8NfggNbv9UPvO9fP3WgcXJyYEQJExgUcMAAQBjGjYEEEhGARgjAJYBMgDIZASrxShAhscRABiIsUBhAFjYknXYuMf1FxU/l+OfMfo3daa+JeFDvf4vvPLBi4crMiDIiC0oDIRHRii4GQoKMBEwEZFGAEChbUIDVYyRUcgmgIGIQFnGkBNOQ0Bjx3jU6lbcbcVPAkyGBhPHvnyk97eb67W1Us+EcqgIikXUQAxGgNFacuagkGYZEAxMiLamUQAGRkAAWhFeAEuAGCMQAwO2WNgmGGL8nR93/sn9w1+6Pr3yCPYYQHxwPvrDdmhw5J0fX/3rn8YMYiJOWTYBhJmhCBACQCqmCQQNgLCJVVNIBpvGABYMALTARmAyDVuhAVkDZCkhcQTHPLysU4mhlrSthqbsr0+rVrcD2NxDblChhFig0RQT7hFCTLRilWiGmAgBCjALYYSCO4BZYhosmRWUiVAjM6oZAmYukZZkZKgCGsXgxP4qLTT0j0HJYq2acVViqjEGjYWhGSQxcJSMACAw0gCADQAotJVEIUYGDAMNCAImlA0yIjalQbBlCgQDQqQAjKNd1OaO1SooFDyFVmWQtA4ZAKwxBoAgIBDRNDACYMAmMAERBICGISoWaZQGNKIwEEIBgkAMgdgGbgxw09AAiRgNtEmxVu+zNblXp465ZFwakP/nwAq9JmlRY2pwc0gUAkwII8iIJRBKoIaMsgRg4K5pjMBIRZHQZArASAbYSsAgGHI0beUjWCrJgY40+NwlPkdRopj9pv5UDotffuOkRsEvGNwgAmEjkZFFG0mJgEyjSpkJELKwoCxZBpBtxbJMiE1JExEImEzIprZMtjKAOCaxwU0ENWBCTThhvR8+oPvc0pXD3WqRctbZGpqerQ9uTU5E2HhoB9+P4pIuNC852pAgEUIRKmQZWCRKWVZtBBAIIqAFgBrAAJZlABECLAACQCMDgAG5/LBv9Pm6nXoGZcdkQggtIJVjU5tqoimdj+Adu2zpD27yug3+8WMSkhiSGYCkwNhbn2xKCWAo2FQFJQZKbUIQsikYBI+ECBAAwBmNCQkEhQmAEovUZNndx3X33J7kSOtxsiiOSngA1EkiLgYT6EQefThVPe6RES2i04tSTlWhKYI4jNGOAkMwyztizaAiBgABggviSCRpIVMWoDxNCgIj2AMYJQiYWpYUuJsgBw7VYNDNRYNcl3RQM4xTzuAGNazBcB+VTc/Q59Aj0ojBYUHP+t3H2NZAhNuJBY3UZKDB4czOAsieCA/Jtr1GkQg2TINLiYChMoCBBYMIAGQPlKg9iln1DKxXb4YZCLDaWeOe1aW+sYElEIhtPA4YOIUhMCO7gNFFlTJO1OdAE2wi8BDbuEk4asdROnKCp99xy/1AzAPFNN7du1vhLe/tR/lHpUyy4wXogHBGQKUgJCCyQUAEEQHIAFAajCLlVa++9pMmd7x717ffh2EDSk/fakzuL9ieC2aiZiY04RBjjJyoiRmQ21+3+0NlcfbQzNJFp5x3NGoE8JTIGN2iaEqvvpvXPq+jh9xM3sJtnwE8+ut1Qhj5njt9d21Fh5e8ld/3hS6/8krStmGMEShDMMaIAZEhw5cELQAg9gFItS1vqfc7OF41uzi68vKZZRowEQQZiFImsDYtr9ZlObZrWBzTZIgRPGB1YMoWkuqbJor1u5BzKp+6nS9jcB86CzmHmAkFMENjDJR9KGlONVV4yr+AQrokLgGHSJETU14ynfFou53stPyi4LCrO1D3bt12fG6cuqFFZRphFBgAArMAIEawixAbgEQaiWs3l76PB4zcxuW/YlVb/sVX3/iprz6ILlQrIZJEkuIaui6fiQCo50ZBGQZMwQGV5XdC13uwsFovG1KwKpJAyeatN6JA74FlE7OqJhqVSu2osMAJNy2y+8jhyfX9boNxRqsYr5Bk0oV7PD+ZNeTVh3I/4Q8n9T0gBFaraZ1EBsfaigIZgBBsFYZAMGIMw4ggACgSV/OA6xmPN4uOi04vbJiife9hLburQqThKOyxy7EZCwQykYblyDFs8xpT0rwPdnj46vi1u2dUchhIqAGyAbh3Pf1xl9Pvg7XbIosTFEO0oBolCEHK1r+ykP94+gfHgatkVCynrKxynv9yFxMbMyNlO+LOe4tpWJDcYsuCjE0JhkwqCQaAEsNGirIYWDWkds7Z4s5pgSe3+hXctH3z56Mrd6HJGKsIw4C0CPRMpGFEYGHDJm/y4s63q7CHIf3k9K1vlI8niUIk0RKAgABA0qThzvaPJmeuUm2Ef2T5RxBUQBpKVBJvDOKsePzQ5qeYVwo4ApEMH2m6LfnJSmtakUx5Kln6nzue/PVLH3v0apt1bQ9571OOL2UL2CAW+LpWDBPBJAFSQqg26meFvlq4hb/9gOgAuYNZdmOpfrvAFzTaqOucIEOj6oEWCGokM+oPknth4/Q1Pry2nROMwK8JSikVyQXj3/+RXrjyyt5al/4zVVW10DRG3CEzZ0fs15UdGi+dRzvP7c2fn/XUM+tYstHSQuTiv7fmg2Nb6RHWTOXOqo1d8wLGUk9EmAbcAhZAdhEDKCAYEAwTDBd1IKlqqZcWQLBDr/S4Z2oPemm07Ehzelsa1cQIRNJRYeACkV+bubYHj3D+X38OC5NQATDTcXVGKTIFWbCwemLL9q7s3nNotLZU4IBL1QRgsgya2V2rGtbvUPYBUsHzjv/z1VsnB+0mBhrJZvM0kWYHObZB3Sv2i7YBoaAEsLAUa4M1ERhAgDCCJdkX/0XqjsS9P6KX3n3ypam28fLNQ8jCRz2D9sfff/ddozf+FDb0cjYOkI6kR4oYx8fc9YHZKT3895r78FIOaFA1AsAws6qz86JeQgARRYRn2ZPLBn3HwqXZxQOYAbuLChUCVTESqQidFUsCNSX+f+78gxhlUoVQaFicLH7YvjTtXh8+vBf7VwpYTjajiHDAFgEMswDMJt76+5n91Rt5bT0rX+GNP6nvJicH589/c/TwYfGjnz+4/mVRo0VlM9PqSQfSZzKAi/MX3eKtr4+nN5peP6eOS2JPAAFBCxpGXl7e9ZYMWmKKCgot6rR0yC8Inrofv+DsmQcUoAJmwAwtQKHUDh3ACMUhFNuUBAFAtMiwKPlmpHMNkUP9Ek5L3NyWygKC0LClUAAmkmg54GmB7d3580dPR/cjDcfqfzroSM5DyoAgIRm4h7kw0mziCZ/fpZgx8XxVKx2WpWbshgggQqGAsrnBcKLjDT/Ffzk5Hv8H7qBsqgIagamAUIA5MPgfASQgBBEu5UyzmSGfbNW4N7dZapTagDCaJIshAxXD/ah5MP882w9azASvXgkTVQEzMSTAAKY7sxaIc3661coRa+yTQreXtdsWRPukjE2PmEYoGhhCsCA0jWk76nxfcTGMcSYaEAta+SYPBgEFmRNygQFCDGLV+2QWK5s31EsCz7ximyQhCbWJCDBSAKMGmuwn5q+8zUkj1DAAKSoGKCARoRrjPX3wj1vgZhpyPMXSZHpieVhwmd8D2ePxhWgEOcIxQEFalkemRTkdrTkSrl1DANHCtOzX/v/mpcfMSp1oAREEwFEJUFgL7soa5Jp3oNnNjwwhABqgcQSI0Qpmkn3zf1oJhUmMCkBRaRQgpgACNFBACuK1h6yOSIoMchwVw5qemLYUmd9zdB7vaa99ldW90BxyrOY4jZIepDyqTWy1yIB5cM9teAuVfSf3/z3P/ffj/+8f9p5u/u0ecvujjIILDNiMP/v5l3ZnC5I3k5U7/eWPDAgAFCmaYCFiJYx4oC/ER7h8BmDWMwTuhBENhBiTaW6mC8uTJjr8nVpHZ31lQl5RPD0T+YIQgmBrTgGMMo0ixcQVIQNTDGkA9vY3JlYBMqVw79vBhCLnteu8vu6ybq01M+ZRBcwDoBEuMyKFXc/tXRpIoBlu57tkHyrufz601YmYTBpoADiLgQRdHYbMH75mMKu6RHhc9r35AGH1YbUeN8Q9F/A0QAJrp057+ZAjygC2KEsIxwGmbBkaHhw+g6AT9AwIMHMM7ZbtrUIDBNxsuv+v6/+U6sYiB50yLbUNSSykvXVeS1GKiL7FZmcLO9rZDQAZKBjLH8E6xZvVGqMIokEWVePl67TZPCCd6cFXGGJGx6vwufe9+02r02R19FQ7n7la0G99dRCQwtlCUxYlbKkSiZ1HIQtljbVXGtpz9n8hjBi2PmhokBR5oyVOV/aoRMCkaDoQe4YDLGSqBEfTEhsVDhsuk96nu3D4nS+tmNZggqzQBlTLtNieLOj4Ji6hVijbMkzTAelewao9Z3WU6FuyRNmr/bKPoj/6/O2fP/+vqXn853F8h15woMofY0QYMZzk4EKkSAOQl7I8DAhaQ8euiO4MXUNFDJyO/+Ob6+CE1KP6I5r4D7QMGrVBZARoqAHBM3lTJaFyRCew5b0/+/THT/rIR18ZFMiSSSEDdiU0UwKAdUCgpgUEIMJE0OTSqwCgFAUUIwxRopPmRlTbfN07l3jlgiTNzuV/vH/7oGKK0YZz209bdQheD+PEwlYgQWcZxhG5rJ3cB+5o3OU8KrAOOQRMlQg1ETgZNQ4RcSi7BABkIkA/xE/My+8L/6asm4akc/AcdEFSHoRb2398+/+SGgEIpQpZBpNSPL0X7Zjq58vWF8XAxGM8Qf1Qg2qfbnwjDznV3S49bPxfk0vaDIVDLw9ABPp5ub/w8NXtiTVC24VfUOYY7xFGDLs08A8kDs08MqcUMXRxDYGhiaHBHvZIK1sqlv107sTIUqhKIuU262GVL428JgeUaOcKdcyoZcLQ1v7w75+Nbo98wE1jnS5IrMBiQUjkFNP949GHX//2gzJ5p1KBKEWElYmv6u+5N11TE5jK/7qu5AWTOIw4BAqNTvZjq001a2Qttxv+/zISgWGEhUvsmJchK9MgPi28ShEqg0HRp82kzUn1su3CNCIuuQ5gzik2JBxbFAcre7KppNXO805yecFzejz4L/7tfQvX7tDiW0Cz7YfImEGiG1qBgNnBvO+TYfTb2x+dnH7z/c+8ORhKTrHdsg1YIYHAE6sxpTgOAdMiFAqlBrehRkMa2Qtd1xv9Xso752gOwWRXsYt99cxks/SOkLPgT1xREAJA47AF97ykZ8fwZYNdfc6THaq2dII7HR9PjHKp+pTqcq5rosxrg/x8SH8y/njyVMThl6UPCrcTC4TAJgJjGUAMBhIFTPaSW8bvfPmHPYyKzpFcZAwOqSN7RZhUEIBJ2iY/NCZqtVxbtvPVbRkjgBFChqQocztMLBA1CsRYMrXMObYQiZJDiJYQKGdxTylgTNsKhjFyRrNYK791fI4VDvcQXUok5PPEXPRTYacb3v6Ld/5g4Yki2hLNWooFp++OdFNoErACmhAZYRpAZCI0msulbAVDtIxBKvPjm9KixA6AQACxmV5bDPUSezDhCh+Dtr122MgA3IzrnmGUXyewRjN1RTBK7W5m1J1CKCCIEA1FNW+klJTJ+XAXz4MKL8gzkpIprNkuJfvsaHonmn9j55uMNQOOtdROhE0S10tjxe/KQRRQRDIEYzQbI5BJkFBhyVKmj8AmsBF2cxuWOP0CUIxiBqMkgMSMgEAfAVO8+7TnaJsNDgBKNH24R4lrPWD5VKGZHlF6yo5d7zM3mhsI8aVKyilprVJz1+TFIVNzs+f/4QAFSICA2fnoKH+7xs+ult8PyUnBIhmiaacqiOA8tiNxnvjTGIiBZUAlAEAhZ7SFCxWK1x8ssnMnKsnIcNI65O7V6ZfelWgMd6ikmAQjy9EMDSCtpWHbXp1U44Lnlmfzip9RH8XIFngyMmHyqSWaq11hWHUBvwvP8A4WmtAyMlHJPHDwZXOySezc8m3n5i/NsxmTTAoDYpmCWlCkCBoiSLC9ml+3nSOdHYlkEGMGGaYNU2MRaa33bmFJGKIRN4qCaAaeAcXjlmKyZ3OBogUM4yQTytDUudrQWECIBkChYaO2MpyNtIetEy+15cMdw6NygkDOMzlL0/blo7pv1WP8vfb7yHytnnBS91zB2XViE3lwVOzif1alAVlyzUx+8hdOXOju0EGNAuBAIYFUSdLyT6HS0e2Cg758g8KyNSeCNFlbMAAMGTjyyof/fC+qvqJftZs6trggLoiaCbt0Sz12g0avbMT/LHnjBUfL/J+ooIywDQsFKQfmADmQU5WLzJZRHkHOMwa1fXMYOhlWMtBxxs9gD/bsad1exZQxBrf46b/5Ujfn7W0Pr8pfjPb/wyoxq7SapMVgJhG1YWGoqylAJOVIJYFl6d7kOAUAi5psiYMGVBinFMAAYEmjCJKhORBCKfhq+YlkcEqr9bXWRQK7AIagWiq7DFSRNOI3hMAT3JZrtZ3akqglN9qSBemjh3dFaj0Z162m+Bs7ZlRvS21iqs4Dv4/6GfUTiKG/f+b3Dejq9rpsJqiH9fsv8OIfpvePyy3g1+48jmUoQqJFaZOOoahUEaNK6mSsWrn3faB98PUDX/8SjMOW1SYLJYIAZwsSjQFopMxIbQSaEYAxQaSftl//j/W0KmiFUQZGEVogWgBL2KpqG4QgwGJDiGAHAkAEmYkFMwAwdW/VnSta/zF1oDIHO8F8KZ+mVDMgPlLeAac4jI1PdY9PN5EgGpPawk3wsxKtKUdHz4400YI2QIZMEVPAQuPMQd5+lS9h7D7ctcZ73vchvuFrf/voF7/OLxAgEgCAiGGLaMACFKFFQXOntx7+XSlca1iXrBddAsCLJHOTCtziqghRmEYAAWUkxQbGGEAyMPx0zk2fPU0V4npkzo6Px1Ai8OjdJy0LMPVz4MmkUEZB0wqNJCqAMcSao/o/L9bsBS3MeGjIeijufHE1HfDl26eHOScjp6RwluxgdN96X3jAsudv7XEcy5MUMABggBFgQCZSwQWllwAX4SRBkIs+pX5YiLqZKgMcfzJk1JG6K/E3xT0XKUocqYi2UA1A4nS6yEjLkiRpw+Fyj4m5DLfgEynRfkZG5DUGdGMVUS2kBx4xpjXwIQdQLHJcBjZt6cmkxphHAm2HIJzLv38MWNvay9JzWR4Y/y7xVz9CZCCyttEGRWAgUiPBNDWwhAuugPLehXAMDQkUPfoee+3Lbmza8eW/9LceRI4REkJt/uXxryz3ZNqr3ZqJDbmsSaZ0wGIWwBg0c6/StTpNGzHRqK19okzRsEnyjHuJDxwotUujAEZn/WWESNN6HVVGLQ3QjDDcgnEkS3aXU0/MsMALdm1thiy9n1XqNRkwVmEQmBgrTTCICWJpCQCdAuMlsuJ5vP6l4fIL6paByAO9dJ6Ofvu3X144agnEDBy+XOXTOV1Xl67LBlz98sz8xheIIEpyAI6djp26dWur0GrACqrngShzq6arMlcwgIqCUozyN0qQpDm+8Jtvlr4rnc25naewOUpg0Ac/AnV+7goZhXVSc3i+Z6UXkR6iuSfGMigykpFtgOGWAcmYZgEcEYcA3MvZ66+//vrzw+nXoqxkRt7Vrjfvv/OdB7ockerdHU57f/7n23vXlwf86fywZ7Jg3AEtXrkROa+I1XMK6qrShNXuV3qsXBnON67FFeIOkS7uZfVv7nzsE8441gLsMFBqCUFjPouGOP2dFz42sLnndKMzc/QCJvdD3SFf/urLJz7dVs+trAtAkxGiKTIwCA2KOEJghMzU+ctv8sW3XYNuXsEb8Lvovv+z7I4DQ6owGBg6mVPzQiyuSeAeKgyuq2wSsjoARwBQL2Ia+3mjOFyquvPqvNhGZ6gUBgbinrkXTXpgPXdzWMdqgewz1XC7bnMiP/9Me/9ZfeDI4Ws26g5Dl8LQuzFz+uH//yXFSSILbAstK2RlREIDBAIIAyHEHEdPs/2+3SRXeg7v2ZKHzCwlTNOAlqmUEWAAIylCoNLiVq0rVucN7gCE4wP8onpMR8eknaEbwn5j3ztPrrKgQMCK6nB9S+zjikDZpbABXbo/Hgge/KE+f4ifWNQhk01xVeel253js5Pbb1HZiAAGCoCB0CAgRty0qQQgipBJcrwuvsuL3RzJF+jD2BLt+fQiJ1V0kJpstCgSqEFCk926taBqx+aRRqozPfBAHAvqNJ3pSt1Ms29Oi4RMdmgAQHAKpAl/zGB3v+6zMR6Y5+T/tU/+xR+w2GJxglLUmBtTYEHwnBMApgjAIhjERDATMM0lAsiAAIKy4I2n+4MxCeZS9+g5pnd97gWD6x9L/PEHz2PHYr+1u0IxQggIIuTUF2e+oI2gufJrcyfgKC7X9m6AUYuTQLiH7mn2WmcFpXCljIuDa1s91zRzC6H72V/fz+HWsc7NaHoxWbZAAEGwBQaCRgYAMoBgcQQCIQy4iK39A+x+280DhMs/Pnzwg+G7/6yRDZJPyxmG9CJYSOaalGDpyCfJEgr3nq7+IYIJdL6yyQAZ5pTgHgD3P8RMtaoQFZUHeneT4hShwzPta4v8RhhbNjiDDQInDFMAMNggGJgFEEAIAsEQOAKobl1Zg7pox/LRd5Z/f/DkfWFNBk5CH/vTbecV2o/tKVYM7U5qxWQfIY9Qc2z+CQcZ7rNLt11DIIiEgdU/QnjsPaUlo2pSMHSeU7Xq3/isE2pCAVXBHCCtIWiaIbMmCWvAYsEYiE0bAghGJY7BTnFIBLPA0xTIBMPUVE47AyQgmy5X3KHK/xVkbMMMBrfiVbOHh/AICHLP9o1uCJCareJ060eKjHpQyyw4AlVvZGd2IARMIWk1EQAA1E0BsDXKRixhBKIBwgCwsQCQqUAGyoB0ZB5f5njcfDKAHl/Zu986tPfyM3k1e82c3IMowMDQvmkoKaFmG23QUBhQNEvqOMyxlC9cKZRqiRQj2nAYygiAFYxl5sAgMh4kEUCABRSLlAkGaK3sPM2WEYSAAu5OBxwUyQaqhApQJJROqlIjAQp0NHGgJLVUJYUJE8EoskaNYJIooKj5WAaPlgoyqIgjMhCbmCwpShbVDMsotAQKCYrZ7qwGpAoENFkJUjImdJegaBzcxHGBpFOkJhCwRUKjNcSSTQtVpYxgWDRRAKAEiyTAACRrVLZCViLUrJFHISAkSBWKrTsECAEFpYmwRIEOEQoNi2YTNwLEieIjjMgaQoQNJxsAZALQZaJgslHAkI0gC6AKSJuaVVkQW1AtAkgswHHn+/k+EohFpmhuzIFQwBAsoBCMBQkEACrBqpQCDUkYYqBsJANsZSCDVbYKARnIEsJ5mwJUxBHNYaR8IUocZkEZb/4xiYHKIuYQwEiCJBMKbRWMDCqxDTBJxAQzAGAWYEAiCkJLBiUyKmxCDQghNQjyyQiEwIyIcdNA2YAICMIgQIkAYqlQAAgDoggCzAHpYoRtxaqzR5IQg6yCbSUxI6zQqCHWEtNVg2KKGEASzHIDBFVpVAsFGUmGpRiB1hpdECYYIKdowR1sU0YwgGClaiSCBcm2ahltiqolEVFS0ZhLaZabwAigKooiUFFQFXSBhDkyIqKRANiUUIoEBtNWYUaADHgIIrQUpTlgk12bABSxSFkKjCgL0EQZm7LBiawBSq2UlJqkSOAAS0YEABQ2MDZDw0KEPMWukY0AQImCcQwAZilYS7ZWIUIoNeGytI62KGM4SrMtDkoxjhSQQOAwwsgW0aolhClhKwpZQlTDQAAMyDASklkSgdKmsNEoClZKqdGqCCqAo2JNqGGDwRegoZQSmcgSEABMBCiDaiMAFE0QKYBVbChmVpBhjoIIaQSlkcgIUTDEhLArqwIqFqeIkE06UCGpQQMhQZMnAgFagkABFAJNYMFOUGwCsGyg3cKCEuYSAbZCoCDAKiQLkUJtKqBkFkNpUtCtRCkaW4phJIYBgE1Ko6WEIkY0yxhAixxeWhEGMCCb0qYQCAAlgAUhYSgBJWtSlZSKYBQZDUIQZWRDUqRCCoLRYZBGMgIxgRENRgDBoDAKRuwaMYJAHAhEQcEAgCgNrVLIgEYRYAnDKAtmVGlKmlpgMGCiBGLaCigDIDBmCQFGERkUWOslxiwtwKbEjI7sCKBUmSUR7hTgIAomkdCWMDPHuCUIAG3VYEktoUCkKoLCMQAgxQCIjTYQwIYCBjAAVgGR0VmoQAQDAgOBKIjjLKqIAKLBCCAQ24KIkqUUBQEAEWCKgQQ2ZwoGiLRGgGxTnrJhUIjsFAAriEQAAiPEQI0jEDEC4QINwAhDMmJTMiswAjISAwmwg8RGZGKSQRiAsIk1q6G1Do1mFAdDxIESYrJjmBSYVTgyOnvrMjAOwAQLGmFCKaVAipZklWgqw0AZoQGQRlsAggQ2lQlqqMUQAJoQDBMIYiUxQFSwKRITYjECsikwAiyZBmgCSGoSBbXQpCCKAhQYoBEYKIEggAa5UBNhQtoMNYCkWA22SARaCALIBgHYKowYAauJ0uAYGBhQE4ZaFtiqATIiBGIAoFLrQhOBAAgGEIGsQdAMgQAZJICJxaw2NVDaGhkmVma5LSYRGVYZiNkmBSiaS2whsSAmjUwtBoSJQwkxgwUEGh6FRCAGEAYBYjBaCQDQkC0QA2pTa4hNESCgDRVFEINsgNUMYRQ1Y9wAgVEAAA=='


    // ── copy ──────────────────────────────────────────────────────────────────
    const DICT = {
      zh: {
        'section.dashHint': '数据只写入本机，不会上传。',
        'news.lastFetch': '最近拉取',
        'ext.countByType': '渠道 {c} · 增强 {e}',
        'dash.title': '数据看板',
        'dash.sub': '渠道模型的 Token 消耗与推理指标：输入/输出/思考/缓存逐项统计，账号与模型双维度透视。',
        'nativePages.open': '打开设置页',
        'meta.title': 'Our Free Model',
        'meta.description': '在 DeepSeek Harness 内直连免密免费模型：清单随上游更新、地区可用性按需探测、思考强度真实生效，并附 Token 看板与 OpenAI 兼容转发端口。',
        'ann.pitch': '你只需在 dsh 里装上这个插件，无需登录、注册、填 API Key 或任何其它操作，就能用上包括 Muse Spark 1.3、MiMo V2.6 在内的前沿模型——完全免费，不限量。',
        nav: 'Our Free Model',
        title: 'Our Free Model',
        refresh: '刷新清单',
        reprobe: '重新探测可用性',
        probing: '探测中…',
        loading: '正在加载…',
        loadFailed: '无法连接插件后端',
        retry: '重试',
        'effects.enabled': '视觉特效',
        'effects.hint': '控制部分页面的装饰性效果。界面过渡可以单独关闭。',
        'atlas.observe': '观察',
        'atlas.connect': '连接',
        'atlas.catalog': '目录',
        'atlas.extend': '扩展',
        'atlas.system': '系统',
        'atlas.overview': '概览',
        'atlas.accounts': '订阅账号',
        'connect.native': '原生账户',
        'connect.nativeHint': '管理此设备上已安装渠道的登录与额度。',
        'connect.noAccounts': '还没有本机原生账户',
        'connect.noChannels': '此设备未安装原生渠道',
        'connect.signIn': '开始登录',
        'connect.methods': '登录方式',
        'connect.pat': '使用个人访问令牌登录',
        'connect.sessionJson': '导入会话 JSON',
        'connect.signInFile': '从文件导入登录信息',
        'connect.manualLogin': '导入登录凭据',
        'connect.browserLogin': '浏览器授权',
        'connect.deviceLogin': '设备授权',
        'connect.smsLogin': '短信验证码登录',
        'connect.visitorLogin': '访客访问',
        'connect.planKey': '套餐密钥',
        'connect.defaultKey': '默认密钥',
        'connect.enterpriseLogin': '企业账户',
        'connect.personalLogin': '个人账户',
        'connect.authentication': '登录与授权',
        'connect.noMethod': '当前渠道没有可用的登录方式。',
        'connect.authorize': '打开授权页面',
        'connect.verify': '继续或检查授权',
        'connect.pending': '正在等待授权',
        'connect.complete': '登录完成',
        'connect.expired': '账号或授权已过期',
        'connect.cancelled': '本次授权已取消',
        'connect.inputInvalid': '请检查授权表单与必填内容。',
        'connect.importInvalid': '请选择不超过 192 KiB 的非空 JSON 对象文件。',
        'connect.quota': '账户额度',
        'connect.readQuota': '读取额度',
        'connect.quotaUnknown': '额度未知',
        'connect.providerDisabled': '提供方已停用。启用后可查询额度、模型或续期。',
        'connect.middleware': '中间件状态',
        'connect.middlewareEmpty': '此设备尚未安装中间件。',
        'connect.sectionError': '读取失败',
        'connect.actionError': '操作未完成',
        'connect.readCheckinError': '无法读取自动签到状态',
        'connect.writeCheckinError': '自动签到设置未确认',
        'connect.retryRead': '重读状态',
        'connect.retryWrite': '重试保存',
        'connect.pool': '协付号池',
        'connect.lastReading': '上次读数',
        'connect.poolReading': '最近读数',
        'connect.poolReceived': '接收时间',
        'atlas.resources': '资源库与可选工作台',
        'atlas.nativePages': '原生扩展页面',
        'atlas.nativePermissionTitle': '当前会话无权查看原生扩展页面',
        'atlas.nativePermissionHint': '请在宿主应用切换到有权限的账号，再检查会话。也可返回插件中心。',
        'atlas.nativeUnsupportedTitle': '宿主未开放原生扩展页面',
        'atlas.nativeUnsupportedHint': '当前 DSH 版本或运行方式不支持此页面。可返回插件中心查看扩展状态。',
        'atlas.nativeDisabledTitle': '宿主未启用原生运行环境',
        'atlas.nativeDisabledHint': '请在 DSH 的 OFM 插件配置中设置 nativeCandidate: auto，重启 DSH 后重试。',
        'atlas.nativeSetup': '查看启用步骤并复制配置',
        'atlas.nativeCopy': '复制配置',
        'atlas.nativeConfigSteps': '退出 DSH 后，打开桌面配置目录下的 cordis.patch.yml。已有标识为 our-free-model 的条目时，在其 config 下添加这一行并保留其他字段。没有条目时，把下方配置加入列表。根目录的同名配置如果覆盖此插件，也要在最终生效的条目中启用。',
        'atlas.catalogUnconfirmed': '宿主未返回模型源校验结果',
        'atlas.catalogFailed': '模型源刷新失败',
        'atlas.catalogLast': '当前显示上次读数。免费目录最近成功时间 {time}。',
        'atlas.nativeRequestFailedTitle': '无法打开原生扩展页面',
        'atlas.nativeRequestFailedHint': '宿主没有返回可用页面。可以重试，或返回插件中心查看扩展状态。',
        'atlas.nativeRetry': '重新检查',
        'atlas.nativeSessionReload': '重新检查会话',
        'atlas.nativeCode': '底层状态',
        'atlas.legacyPage': '当前宿主无法直接打开此扩展页面',
        'atlas.legacyPageHint': '可在插件中心管理该扩展。页面的可用性取决于扩展与宿主提供的能力。',
        'atlas.nativePageFrame': '扩展页面 · {name}',
        'atlas.settings': '设置',
        'atlas.sponsor': '赞助',
        'atlas.license': '使用须知与免责声明',
        'atlas.spaces': '管理空间',
        'atlas.pages': '{space}页面',
        'atlas.navigation': '打开导航',
        'atlas.closeNavigation': '收起导航',
        'atlas.close': '关闭',
        'atlas.skip': '跳到主内容',
        'atlas.commands': '快速跳转',
        'atlas.searchLabel': '搜索页面或操作',
        'atlas.noMatch': '没有匹配的页面或操作',
        'atlas.clear': '清除搜索',
        'atlas.commandResults': '搜索结果',
        'atlas.actions': '快捷操作',
        'atlas.refresh': '重新同步面板',
        'atlas.copyEndpoint': '复制 API 地址',
        'atlas.copyDone': '已复制 API 地址',
        'atlas.copyFailed': '复制失败，请在 API 接入页手动复制',
        'atlas.connected': '已连接',
        'atlas.connecting': '正在连接本地服务',
        'atlas.connectingHint': '正在读取面板数据。连接超时后可重试。',
        'atlas.connectionFailed': '无法读取本地服务',
        'atlas.connectionFailedHint': '请确认插件已启动，再重新连接。',
        'atlas.sessionExpired': '会话已过期',
        'atlas.sessionHint': '请在宿主应用重新登录，再回到此处检查会话。',
        'atlas.sessionReload': '重新检查会话',
        'atlas.permissionRetry': '重新检查权限',
        'atlas.checkingAccess': '正在验证当前会话…',
        'atlas.accessCheckFailed': '未能完成检查。请确认本地服务正在运行，再重试。',
        'atlas.stillNoPermission': '重新检查后，当前会话仍没有访问权限。',
        'atlas.noPermission': '当前会话没有访问权限',
        'atlas.permissionHint': '请在宿主应用切换到有权限的账号，再回到此处检查。',
        'atlas.unavailable': '当前环境未开放 EAC',
        'atlas.unavailableHint': '可继续使用模型目录中的其他来源。',
        'atlas.offline': '当前离线',
        'atlas.offlineHint': '连接已断开。可继续查看上次同步的数据。',
        'atlas.offlineStart': '网络已断开。恢复网络后可以重新连接。',
        'atlas.localLost': '本地服务连接已中断',
        'atlas.localLostHint': '可以查看上次同步的数据。确认插件已启动后重连。',
        'atlas.reconnect': '重新连接',
        'atlas.reconnected': '本地服务已重新连接',
        'atlas.retrying': '正在重连',
        'atlas.synced': '最后同步',
        'atlas.unknown': '未知',
        'atlas.models': '目录模型',
        'atlas.accountStatus': 'EAC 授权',
        'atlas.paused': '免费车道已暂停',
        'atlas.overviewHint': '查看连接状态、目录与本机用量。',
        'atlas.usage': '近期用量',
        'atlas.localUsage': '本机用量明细',
        'atlas.channelUsage': '渠道用量明细',
        'atlas.channelUsageUnavailable': '当前无法读取渠道账本，仍可查看已获取的本机用量。',
        'atlas.usageRange': '用量时间范围',
        'atlas.usageHint': '最近七天记录的输入与输出 Token。',
        'atlas.noHistory': '还没有用量记录',
        'atlas.noHistoryHint': '通过插件调用模型后，用量会记录在本机。',
        'atlas.usageFailed': '无法读取用量',
        'atlas.usageLoading': '正在读取用量',
        'atlas.tokenUnit': '个 Token',
        'atlas.tokenLabel': '单位：Token',
        'atlas.noUsageDay': "未记录",
        'atlas.usageDayKey': "— 表示当天没有记录",
        'atlas.usageDateRange': "{from} 至 {through} · 含今天",
        'atlas.usageLedgerHint': "通过 API 接入调用模型后，这里会显示所选时段内记录的用量。",
        'atlas.modelsEmpty': "暂无免费模型",
        'atlas.modelsEmptyHint': "最近一次读取没有返回免费模型。可以刷新清单，查看来源是否已更新。",
        'atlas.modelsUnknown': "暂时无法确认免费模型清单",
        'atlas.modelsReading': "正在读取免费模型清单",
        'atlas.usageRecords': '查看用量',
        'atlas.usageRetryHint': '本次读取没有完成。请重新读取用量。',
        'atlas.localAccess': '本机接入',
        'atlas.localGateway': '本机网关',
        'atlas.clientGuide': '本机客户端接入说明',
        'atlas.connectionPath': '查看连接路径',
        'atlas.returnOverview': '返回概览',
        'atlas.noChanges': '没有待保存的更改',
        'atlas.unsaved': '有未保存的更改',
        'atlas.saving': '正在保存设置',
        'atlas.saved': '设置已保存',
        'atlas.saveChanges': '保存更改',
        'atlas.revert': '撤销更改',
        'atlas.discardTitle': '放弃未保存的设置？',
        'atlas.discardDetail': '离开后，本次更改将丢失。',
        'atlas.discard': '放弃并离开',
        'atlas.positiveInteger': '请输入大于零的整数。',
        'atlas.returnList': '返回列表',
        'atlas.inspect': '环境检查',
        'atlas.diagnostics': '技术诊断',
        'atlas.rangeSeven': '最近 7 天',
        'atlas.total': '合计',
        'atlas.settingsPageHint': '语言、主题和界面动效只影响此面板。免费模型和出口等设置会写入宿主。',
        'atlas.commandHint': '↑↓ 选择 · Enter 打开 · Esc 关闭',
        'atlas.resourceHint': '可选工作台就绪后，可在其中打开资源库。',
        'atlas.navigationSettings': '面板外观',
        'atlas.language': '界面语言',
        'atlas.languageEnglish': '英语',
        'atlas.languageHint': '此设置仅应用于 OFM 面板。',
        'atlas.theme': '界面主题',
        'atlas.themeAuto': '跟随宿主',
        'atlas.themeLight': '浅色',
        'atlas.themeDark': '深色',
        'atlas.motion': '界面过渡',
        'atlas.motionHint': '关闭后立即切换页面和弹层。系统减少动态效果时也会立即切换。',
        'atlas.cancel': '取消',
        'atlas.progressUnknown': '进度尚未确定',
        'atlas.downloading': '正在下载工作台',
        'atlas.verifying': '正在校验工作台',
        'atlas.installing': '正在安装工作台',
        'atlas.installProgressHint': '插件当前的配置与用量记录仍可使用。',
        'atlas.upgradeProgressHint': '更新完成后继续使用现有插件配置。',
        'atlas.nativePageGone': '扩展页面已不可用',
        'atlas.returnExtensions': '返回插件中心',
        'state.available': '可用',
        'state.region-blocked': '地区受限',
        'state.unavailable': '暂不可用',
        'state.throttled': '限流',
        'state.unknown': '未探测',
        'state.listed': '已列出 · 未实测',
        'roster.selectable': '可选模型',
        'hint.listed': '来自渠道目录，未做逐模型推理测试；不代表对话或工具调用成功。',
        'hint.region': '该模型按出口地区放行。开启网络代理后，插件会在下一次探测自动把它移入可用分组。',
        'hint.unknown': '尚未探测，默认保持可达。',
        'hint.transportUnavailable': '本机传输未就绪；这不等于上游模型拒绝。安装或修复本机传输后重新测试。',
        'hint.hidden': '探测显示网关点名了它却不路由它，因此已从模型选择器中移除；某一次探测重新通过，它会自己回来。',
        'hint.sharedBudget': '该模型思考不可关闭：思考与可见回答共用同一份额度，档位越低留给正文的越少。',
        'tag.vision': '视觉',
        'tag.text': '纯文本',
        'tag.thinking': '可调思考',
        'tag.thinkingShared': '思考不可关',
        'tag.rung': '默认档上限',
        'tag.rungTitle': '各档位实际发出的输出上限：{ladder}。档位是思考与回答共用的额度，且不会超过上面的最长输出与设置里的单次上限。',
        'tag.levels': '思考档',
        'tag.levelsTitle': '该模型自己声明的思考档位，选中后按原值下发到上游的 reasoning_effort 字段；档位之外的取值会被上游拒绝。',
        'tag.longContext': '长文本',
        'tag.longContextTitle': '上下文窗口 ≥ 200K：能装下整个仓库或一本书。',
        'tag.longOutput': '长输出',
        'tag.longOutputTitle': '单次最长输出 ≥ 64K：适合整文件重写与长文生成。',
        'tag.thinkingLevels': '多档思考',
        'tag.thinkingLevelsTitle': '声明了 4 档以上思考强度，可以在延迟与深度之间按请求切换。',
        'tag.fast': '快',
        'tag.fastTitle': '实测首字与吞吐明显优于同类。',
        'tag.eac': 'EAC',
        'tag.eacTitle': '走 EAC 协付车道。',
        'tag.capabilities': '擅长',
        'tag.visionTitle': '支持图片输入。',
        'tag.thinkingTitle': '可以开关或调节思考强度。',
        'effort.off': '关闭',
        'effort.minimal': '最小',
        'effort.low': '低',
        'effort.medium': '中',
        'effort.high': '高',
        'effort.xhigh': '极高',
        'effort.max': '最大',
        'tag.context': '上下文',
        'tag.output': '最长输出',
        'tag.latency': '首字',
        'perf.more': '详情',
        'perf.less': '收起',
        'perf.rate': '状态',
        'perf.rateTitle': '成功率排除业务拒绝，统计包含当前尚未结束的小时。',
        'perf.barsTitle': '近期成功率采样；灰色条表示暂无数据。',
        'perf.latency': '延迟',
        'perf.speed': '吞吐',
        'perf.windowNote': '最近 {h} 小时的性能指标，来自本站统计。',
        'perf.latencyTrend': '延迟趋势（最近 24 小时）',
        'perf.latencySub': '平均 Token 延迟',
        'perf.rateTrend': '可用率（最近 24 小时）',
        'perf.rateSub': '成功率排除业务拒绝，统计包含当前尚未结束的小时。',
        'perf.loading': '正在读取性能数据…',
        'perf.noSeries': '本站暂无该模型的逐小时数据。',
        'tag.eacChannel': 'EAC 渠道 · 协付',
        'tag.new': '新品',
        'tag.newTitle': '新上线的模型，经 EAC 渠道转发自 OpenCode 免费车道。',
        'tag.hot': '爆',
        'tag.hotTitle': '当前最热门的免费模型之一。',
        'tag.fast': '高速',
        'tag.fastTitle': '响应快、吞吐高，适合长对话与连续调用。',
        'tag.kiloChannel': 'Kilo 渠道 · 免费池（prompt 可能被上游记录用于改进服务，勿发送敏感内容）',
        'roster.noLane': 'EAC 协付模型在当前运行环境不可用：宿主未提供可识别的桌面 / Web 配置，因此不加载该渠道。',
        'section.models': '模型清单',
        'section.modelsHint': '名称与能力来自上游清单与公开能力表，可用性由本机出口实测得出。',
        'section.dash': '用量看板',
        'pool.level': '负载等级',
        'pool.levelRecent': '最近读数等级',
        'pool.levelLast': '上次读数等级',
        'pool.levelOk': '畅通',
        'pool.levelBusy': '繁忙',
        'pool.levelOver': '过载',
        'pool.capacity': '号池容量',
        'pool.reach': '容量占用',
        'pool.formula': '星标数 {stars} × 1.5',
        'pool.configured': '按实际配号数',
        'pool.active': '24h 活跃',
        'pool.live': '进行中',
        'pool.unavailable': '号池数据暂不可用 · {reason}',
        'pool.reasonNoLane': '当前运行环境未解锁协付车道',
        'pool.reasonGateway': '网关应答异常',
        'pool.reasonMalformed': '网关数据异常',
        'pool.reasonUnreachable': '网关暂不可达',
        'pool.reasonUnknown': '原因未知',
        'pool.capacityUnknown': '暂时无法读取仓库加星数',
        'section.eac': 'EAC 渠道授权',
        'section.eacHint': 'EAC（协付）模型需要 GitHub 登录并为仓库加星；免费车道的模型不受影响。',
        'eac.pillOk': '已授权',
        'eac.pillLocked': '未授权',
        'eac.starAction': "为仓库加星",
        'eac.pillRequired': '已开启强制',
        'eac.pillCompat': '兼容期',
        'eac.pillUnknown': '授权策略未确认',
        'eac.pollFailed': '领取授权失败：{reason}。正在自动重试，无需重新发起。',
        'eac.saveFailed': '授权已完成，但本机无法保存登录记录。请检查 DSH_HOME 目录权限；修复后将自动重试。',
        'eac.cancel': '取消此次登录',
        'eac.cancelled': '已取消此次登录',
        'eac.cancelFailed': '无法确认取消登录，请稍后重试。',
        'eac.pillUnverified': '暂时无法核验',
        'eac.stateLoading': '正在读取授权状态…',
        'eac.stateFailedTitle': '无法读取 EAC 授权状态',
        'eac.stateFailedDetail': '本地服务没有返回授权状态。请检查连接后重试。',
        'eac.retryStatus': '重新读取授权状态',
        'eac.stateUnknown': 'EAC 授权状态未知',
        'eac.stateUnknownDetail': '授权状态尚未确认。请重新读取后再操作。',
        'eac.stateUnavailable': '宿主未开放',
        'eac.startFailedTitle': '无法发起 GitHub 授权',
        'eac.startFailedNext': '请检查网络或本地服务后重试；仍失败时展开技术信息。',
        'eac.diagnostics': '技术信息',
        'eac.reasonEndpointMissing': '授权服务没有提供可用的登录入口',
        'eac.reasonDenied': '授权服务拒绝了当前请求',
        'eac.reasonGateway': '授权服务返回异常状态 {code}',
        'eac.reasonUnreachable': '无法连接授权服务',
        'eac.reasonMalformed': '授权服务返回了无法识别的结果',
        'eac.reasonNotWritable': '无法保存本机登录记录',
        'eac.reasonNoLane': '当前运行环境未提供 EAC 车道',
        'eac.reasonBadLink': '授权链接无效或已过期',
        'eac.reasonTimeout': '授权服务响应超时',
        'eac.reasonCancelled': '登录请求已取消',
        'eac.reasonUnknown': '授权服务暂时不可用',
        'eac.intro': 'EAC 渠道的对话在服务器侧校验授权：用 GitHub 登录，并给 {repo} 点一个 Star，即可解锁。登录在浏览器里完成，无需复制粘贴；取消 Star 后授权会自动失效。',
        'eac.login': '使用 GitHub 登录',
        'eac.starting': '正在打开浏览器…',
        'eac.waiting': '浏览器正在等待授权，完成后本页会自动确认。',
        'eac.copy': '复制链接',
        'eac.copied': '已复制',
        'eac.done': '授权成功：@{login}，现在可以使用 EAC 模型了。',
        'eac.needStar': '已用 @{login} 登录，仍无模型读取权限。请为仓库加星，再选择「我已加星，重新检查」。',
        'eac.checkAfterStar': '我已加星，重新检查',
        'eac.expired': '这次登录等待超时了，请重新发起。',
        'eac.sessionExpired': '登录链接已失效（服务器不再认识它），请重新发起 GitHub 登录。',
        'eac.openManually': '浏览器没有自动打开，请打开授权页面继续。',
        'eac.loggedIn': '已授权：@{login} · 上次复查 {when}',
        'eac.recheck': '重新检查',
        'eac.logout': '退出登录',
        'eac.noLane': '当前运行环境未解锁 EAC 协付车道，无法进行 GitHub 授权。',
        'eac.lockedTitle': '需要 GitHub 授权并为仓库加星后使用',
        'eac.lockedNote': '请在本页的「EAC 渠道授权」区完成登录和加星。',
        'eac.modelEmpty': '暂无协付模型',
        'section.forward': '本地转发（OpenAI 兼容）',
        'section.forwardHint': '让其它本地工具用一个 base URL 调用这些模型。',
        'section.egress': '出口代理（订阅分流）',
        'section.egressHint': '把推理与探测请求从代理出口发出，缓解按 IP 的频率限制。',
        'section.laneExits': '免费车道专属出口',
        'section.laneExitsHint': '只让 OpenCode 免费车道走这些出口，其它流量不受影响。免费额度按出口 IP 计数——一个出口被限流时，车道会在同一回合里换下一个。',
        'laneLock.title': '免费车道被本地锁住',
        'laneLock.quota': '这个出口在 {since} 收到过一次 429，插件正在本地拒绝所有免费车道请求，直到 {until}。',
        'laneLock.locked': '这个出口在 {since} 收到过一次客户端闸门拒绝（403），插件会一直本地拒绝，直到出口改变或你手动解除。',
        'laneLock.stale': '上游可能早就恢复了。上面那次判定只代表当时那一刻——解除后下一回合会重新真实请求，若墙还在会立刻重新锁上，不会白烧配额。',
        'laneLock.release': '解除车道锁定',
        'laneLock.releasing': '解除中…',
        'laneLock.released': '已解除。下一次请求会重新真实打向上游。',
        'laneLock.failed': '解除失败：{message}',
        'laneLock.hint': '这一层是本插件自己的保护，不是上游返回的错误。它存在的理由是：真的撞墙时不必每回合都等一轮超时。',
        'laneExits.list': '出口地址（一行一条）',
        'laneExits.placeholder': 'http://127.0.0.1:7890\nsocks5://127.0.0.1:1080\nhttp://127.0.0.1:7891#pool',
        'laneExits.hint': '支持 http / https / socks5 / socks5h。地址后加 #pool（或前缀 pool+）表示轮换池端点：每次连接都换 IP，因此不会被冷却。留空则依次回落到全局出口、系统 HTTP(S)_PROXY、直连。',
        'laneExits.maxTries': '每回合最多换几个出口',
        'laneExits.maxTriesHint': '1–8。只在出口被限流（429）或 IP 被标记滥用（403）时才换——请求本身有问题时不会白跑其它出口。',
        'laneExits.apply': '应用出口',
        'laneExits.none': '未配置专属出口',
        'laneExits.status': '状态',
        'laneExits.ok': '可用',
        'laneExits.cooling': '冷却中（{seconds}s）',
        'laneExits.pool': '轮换池',
        'laneExits.test': '测试',
        'laneExits.testing': '测试中…',
        'laneExits.testOk': '出口 IP：{ip}',
        'laneExits.testFail': '测试失败：{message}',
        'laneExits.clear': '清除冷却',
        'laneExits.cleared': '已清除 {count} 个出口的冷却',
        'laneExits.never': '地址按凭据对待：只存在本机设置里，面板不回显已保存的值，改动请整段重新粘贴。',
        'egress.enabled': '启用出口',
        'egress.modeSubscription': '订阅模式（本地 mihomo 自动测速分流）',
        'egress.url': '订阅 / 代理 URL',
        'egress.urlNew': '替换订阅地址',
        'egress.urlPlaceholder': '粘贴新的订阅 / 代理地址（留空则保持当前不变）',
        'egress.urlNone': '未设置',
        'egress.urlClear': '清除',
        'egress.urlClearWarn': '清除本机保存的订阅 / 代理地址，并关闭出口',
        'egress.mihomoPath': 'mihomo 路径',
        'egress.mihomoHint': '订阅模式留空则自动查找本机 mihomo（如 Clash Verge）。',
        'egress.subscriptionInterval': '订阅刷新间隔（秒）',
        'egress.subscriptionIntervalHint': '60–604800 秒，默认 86400 秒（24 小时）；不改变节点健康检查间隔。',
        'egress.apply': '应用',
        'egress.active': '出口生效中',
        'egress.inactive': '未启用',
        'egress.outlet': '当前出口',
        'egress.node': '当前最佳节点',
        'egress.latency': '访问 opencode',
        'egress.measuring': '测量中…',
        'egress.direct': '关闭时请求直连发出；订阅地址按密钥对待——只存在本机设置里，不随常规接口数据下发，仅点「显示」时读取，面板默认打码。',
        'egress.error': '出口启动失败：{message}',
        'section.prefs': '插件设置',
        'section.prefsHint': '改动在下一次加载完全生效。',
        'heat.title': 'Token 热力图',
        'heat.legend': '少',
        'heat.legendMore': '多',
        'heat.empty': '还没有用量记录。用一次对话后回来看看。',
        'curve.title': '总量曲线',
        'curve.tokens': 'Token 用量',
        'curve.requests': '请求数',
        'curve.total': '总计',
        'stat.output': '输出 Token',
        'stat.reasoning': '推理 Token',
        'col.reason': '推理',
        'col.output': '输出',
        'last.title': '最近一回合',
        'last.justNow': '刚刚',
        'last.minAgo': '{n} 分钟前',
        'last.hourAgo': '{n} 小时前',
        'last.dayAgo': '{n} 天前',
        'last.input': '输入',
        'last.originChat': '对话',
        'last.originHarness': '桌面',
        'last.originForward': '转发',
        'last.originBench': '测速',
        'speed.title': '速度',
        'speed.tps': '输出速度',
        'speed.ttft': '首帧延迟',
        'speed.model': '模型',
        'speed.calls': '上游请求',
        'speed.failed': '请求失败',
        'speed.turns': '对话回合',
        'speed.turnFailed': '回合失败',
        'speed.recovered': '已恢复',
        'speed.estimated': '升级前历史按上游请求估算；升级后回合按最终结果精确记录。',
        'speed.scope': '请求、回合和 Token 为累计；速度和首帧按最近 40 次调用计算，热力图按天汇总。',
        'speed.none': '暂无样本',
        'speed.note': '输出速度只统计 {n}/{total} 次可测的调用：那些没流式送出的思考 token 不计入分子，解码窗口短到测不出的也不算。',
        'unit.tokPerSec': 'tok/s',
        'unit.ms': 'ms',
        'forward.enabled': '启用转发端口',
        'forward.host': '监听地址',
        'forward.port': '端口',
        'forward.apply': '应用',
        'settings.failed': '设置未保存',
        'forward.running': '正在监听',
        'forward.stopped': '未启用',
        'forward.baseUrl': 'API 基础地址',
        'forward.key': 'API 密钥',
        'forward.show': '显示',
        'forward.hide': '隐藏',
        'forward.rotate': '重新生成',
        'forward.rotateWarn': '重新生成后，所有使用旧 Key 的工具都会失效。',
        'forward.copy': '复制',
        'forward.copied': '已复制',
        'forward.example': '调用示例',
        'forward.error': '启动失败：{message}',
        'forward.notice': '端口提示：{message}',
        'forward.lanTitle': '局域网访问',
        'forward.lanHint': '让同一网络里的其它设备也用这个转发端口。默认关闭；开启后中继需要一把单独的 Key。',
        'forward.lanEnabled': '允许局域网访问',
        'forward.lanPort': '局域网端口',
        'forward.lanAuto': '0 = 自动分配',
        'forward.lanApply': '应用局域网设置',
        'forward.lanRunning': '局域网中继已监听',
        'forward.lanStopped': '局域网中继未启用',
        'forward.lanError': '局域网中继启动失败：{message}',
        'forward.lanKey': '局域网 Key',
        'forward.lanRotateWarn': '重新生成后，局域网里的设备都要换新 Key；本机工具不受影响。',
        'forward.lanWarn': '开启后，能连到这台机器的任何人都可以用这个 Key 花掉本机的免费额度。请只在信任的网络里开启，必要时用防火墙限制来源。',
        'forward.lanUrl': '局域网地址',
        'forward.lanNoAddress': '没有检测到局域网 IPv4 地址',
        'forward.lanAlso': '其它地址：{list}',
        'pref.enabled': '启用免费模型',
        'pref.exposeRegion': '展示地区受限模型',
        'pref.hideFreeModels': '隐藏匿名与 Kilo 免费模型',
        'pref.hideEacModels': '隐藏 EAC 模型',
        'visibility.showModel': '在模型选择器中显示',
        'visibility.hidden': '已隐藏',
        'visibility.unlisted': '未公开模型',
        'visibility.groupHidden': '整组已隐藏，请先关闭上方的整组隐藏开关。',
        'visibility.hint': '隐藏仅影响模型选择器和网关清单，不影响历史会话；仍可在这里恢复显示。',
        'visibility.policyTitle': '批量可见性',
        'visibility.policySummary': '{hidden} 个车道被隐藏；白名单模式只展示已选模型。',
        'visibility.blocklist': '全部展示，仅排除已隐藏项',
        'visibility.allowlist': '只展示已选模型',
        'visibility.allowlistConfirm': '把当前可见的 {n} 个模型设为白名单？之后新发现的模型会保持隐藏，直到你在卡片上主动选中。',
        'visibility.allowlistOn': '已切换到白名单：当前可见的 {n} 个模型将成为初始白名单。',
        'visibility.allowlistLimit': '当前目录超过 1000 项，不能安全创建白名单。请先使用车道隐藏缩小范围。',
        'visibility.onlyLane': '只展示此车道',
        'visibility.onlyLaneConfirm': '只展示“{lane}”的 {n} 个模型，并隐藏其它车道？历史精确隐藏项仍会保持隐藏。',
        'visibility.hideLane': '隐藏此车道',
        'visibility.showLane': '恢复此车道',
        'visibility.laneHidden': '按车道隐藏',
        'visibility.notSelected': '不在白名单',
        'visibility.selectedBlocked': '已选入白名单，但仍被精确隐藏或其它规则阻止。',
        'visibility.lane.free': '匿名免费',
        'visibility.lane.kilo': 'Kilo',
        'visibility.lane.eac': 'EAC',
        'visibility.lane.aggregate': '聚合',
        'visibility.lane.subscription': '订阅账号',
        'visibility.lane.combo': '组合链',
        'visibility.lane.account': '渠道账号',
        'visibility.lane.extension': '扩展',
        'effect.live': '即时',
        'effect.live.hint': '保存后立即刷新模型目录和选择器。',
        'effect.nextRequest': '下一次请求',
        'effect.nextRequest.hint': '从下一次推理或探测开始使用；正在进行的请求保持旧值。',
        'effect.nextCycle': '下一周期',
        'effect.nextCycle.hint': '现有定时器在下一次运行时读取新值。',
        'effect.reconnect': '需重新连接',
        'effect.reconnect.hint': '保存后会重建监听器；已连接客户端可能需要重新连接。',
        'effect.nextConnection': '新连接生效',
        'effect.nextConnection.hint': '新建连接会使用新线路；已经建立的流不会被迁移。',
        'effect.futureAction': '后续操作生效',
        'effect.futureAction.hint': '影响之后的安装、检查或自动处理；当前已运行内容保持不变。',
        'effect.hostDefined': '由宿主决定',
        'effect.hostDefined.hint': '宿主会说明更新可热重载还是必须重启；以页面当前提示为准。',
        'routing.capacity': '链路能力交集',
        'routing.capacityUnavailable': '暂时无法读取链路能力交集，请重试。',
        'pref.interval': '自动刷新间隔（分钟）',
        'pref.maxTokens': '单次输出上限（token）',
        'pref.egress': '当前出口',
        'pref.probedAt': '最近探测',
        'pref.measuredAt': '最近测量',
        'bench.run': '测一次',
        'bench.running': '测量中…',
        'bench.notSaved': '结果未能保存，请检查数据目录；刷新后可能丢失。',
        'bench.result': '文本响应通过 · 首帧 {ttft}ms · 输出 {tps} tok/s · 推理 {reasoning} tok',
        'bench.failed': '测速没有完成',
        'bench.diagnostic': '技术诊断',
        'bench.reason.bun': '本机未安装 Bun，无法发起测速。',
        'bench.reason.network': '无法连接上游服务，请检查本机网络或代理设置。',
        'bench.reason.timeout': '测速超时，请稍后重试。',
        'bench.reason.model': '模型不存在或已下线，请刷新清单后重试。',
        'bench.reason.rate': '上游限流，请稍后重试。',
        'bench.reason.generic': '测速失败，请稍后重试。',
        'ann.preamble': '前言',
        'ann.models': '模型清单',
        'ann.newlane': '新模型上线',
        'ann.steps': '使用步骤',
        'ann.features': '功能介绍',
        'ann.later': '稍后再说',
        'ann.page': '第 {n} / {total} 页',
        'ann.openSettings': '打开设置页',
        'disclaimer.version': '免责声明版本 v{n}',
        'disclaimer.saving': '保存中…',
        'disclaimer.reopen': '阅读完整原文',
        'ann.p1': '免密：安装即可用，不需要注册、不需要填任何 API Key。',
        'ann.p2': '清单跟随上游：模型集合、上下文长度与能力每次刷新都重新拉取。',
        'ann.p3': '诚实的能力声明：探测不出来的能力不会显示，思考强度档位是真实生效的输出上限。',
        'ann.n1': '两个新模型已通过 EAC 渠道上线，由 OpenCode 免费车道转发：DeepSeek V4.1 Flash Free 与 GLM 5.3 Flash Free。',
        'ann.n2': '它们排在 EAC 模型页最前面，带红色 NEW / 爆 徽标和「高速」标签，一眼就能找到。',
        'ann.n3': '两个模型都真实支持思考档位（低 / 高 / 最大），DeepSeek 还能关闭思考；档位直接下发到上游，不是提示词。',
        'ann.s1': '在输入框的模型选择器里选 “Our Free Model” 分组下的任意模型。',
        'ann.s2': '需要更强推理时点开 Effort 档位；它是真实下发的输出预算，不是提示词。',
        'ann.s3': '想被其它本地工具调用：设置页 → 本地转发 → 启用，填写 API 基础地址和密钥。',
        'ann.s4': '地区受限模型会在你切换网络出口后自动重新归类，无需手动操作。',
        'ann.f1': '模型清单：可用性、上下文长度、是否支持视觉、是否可调思考。',
        'ann.f2': 'Token 热力图与总量曲线，支持总计与按模型分别查看。',
        'ann.f3': '输出速度（tok/s）与首字延迟（TTFT）逐次采样。',
        'ann.f4': 'OpenAI 兼容转发端口 + 可生成的 API Key。',
        'ann.f5': '全部数据留在本机，不上传任何遥测。',
        'ann.updates': '公告与升级',
        'ann.u1': '公告中心：仓库主人推送的新公告会实时到达，支持图文排版（HTML）。',
        'ann.u2': '系统通知：开启后，新公告与插件更新会弹出系统级通知。',
        'ann.u3': '应用内升级：自主管理的安装可在设置页升级；宿主管理的安装请通过原安装方式更新。',
        'ann.u4': '自主管理的安装可尝试应用内升级与热重载；宿主管理的安装请通过原安装方式更新，按宿主提示重新加载。',
        'section.news': '公告中心',
        'section.newsHint': '公告由仓库主人推送，本页实时接收。',
        'section.upgrade': '插件升级',
        'section.upgradeHint': '更新方式取决于安装来源；由宿主管理的安装请通过原安装方式更新。',
        'upgrade.managed': '此安装由安装它的宿主管理，请通过原安装方式更新；插件内检查、升级和热重载不可用。',
        'news.unread': '{n} 条未读',
        'news.allRead': '全部已读',
        'news.markRead': '标记已读',
        'news.refresh': '检查新公告',
        'news.refreshing': '检查中…',
        'news.empty': '暂无公告。仓库主人推送的新公告会出现在这里。',
        'news.emptyHint': '公告内容支持图文排版，由仓库主人在插件仓库中编辑发布。',
        'news.osEnable': '开启系统通知',
        'news.osOn': '系统通知已开启',
        'news.osOff': '系统通知未开启',
        'news.osDenied': '浏览器拒绝了通知权限；需要在系统/浏览器设置里手动恢复。',
        'news.link': '查看详情',
        'news.urgentTitle': '重要公告',
        'news.holdHint': '为确保读完，{s} 秒后可关闭',
        'news.gotIt': '知道了',
        'news.expand': '展开公告',
        'news.collapse': '收起公告',
        'news.fetchFailed': '无法读取公告',
        'news.loading': '正在读取公告',
        'news.cacheFailed': '公告检查失败，已保留上次结果',
        'news.refreshFailed': '未能检查新公告',
        'news.cacheHint': '这里显示上次成功检查的结果。可以再次检查。',
        'news.errorHint': '目前没有可用的公告记录。请检查连接后重试。',
        'news.ackFailed': '未能标记为已读，请重试。',
        'news.unchecked': '尚未检查公告',
        'news.uncheckedHint': '点击“检查新公告”从发布源获取最新内容。',
        'news.checkedAt': '上次成功检查',
        'level.info': '通知',
        'level.update': '更新',
        'level.warn': '注意',
        'level.urgent': '紧急',
        'upgrade.current': '运行版本',
        'upgrade.installed': '磁盘版本',
        'upgrade.mismatch': '运行版本与磁盘版本不一致，请先确认安装状态，再重载或重启。',
        'upgrade.restartHint': '当前宿主不能安全地热重载插件。升级文件会先安全安装，之后需要重启宿主应用才能生效。',
        'upgrade.recovery': '上次升级未完整恢复。请关闭应用，使用保留的备份恢复安装目录，重新启动后检查更新。',
        'upgrade.backup': '恢复备份',
        'upgrade.latest': '最新版本',
        'upgrade.checkedAt': '上次检查',
        'upgrade.never': '从未检查',
        'upgrade.check': '检查更新',
        'upgrade.star': '在 GitHub 为项目加星',
        'upgrade.checking': '检查中…',
        'upgrade.upToDate': '已是最新版本',
        'upgrade.release': "插件发布更新",
        'upgrade.readFailed': '无法读取更新状态',
        'upgrade.managedTitle': "由宿主管理更新",
        'upgrade.targetVersion': "目标版本 {version}",
        'upgrade.development': "开发热重载",
        'upgrade.available': '可升级到 {version}',
        'upgrade.apply': '立即升级',
        'upgrade.applying': '升级中…',
        'upgrade.phase.download': '正在下载新版本…',
        'upgrade.phase.install': '正在安装文件…',
        'upgrade.phase.reload': '正在热重载…',
        'upgrade.done': '已升级到 {version}，插件已热重载生效。',
        'upgrade.doneRefresh': '已升级到 {version}。点击刷新页面加载新界面。',
        'upgrade.restart': '已升级到 {version}。文件已安全安装，请重启宿主应用后生效。',
        'upgrade.failed': '升级失败：{message}',
        'upgrade.history': '最近一次升级',
        'upgrade.from': '由 {from} 升级',
        'upgrade.notes': '更新说明',
        'upgrade.auto': '自动检查：每 {n} 小时',
        'upgrade.autoOff': '自动检查已关闭',
        'reload.now': '热重载插件',
        'reload.reloading': '重载中…',
        'reload.done': '插件已热重载（第 {n} 次）。',
        'reload.refresh': '刷新页面',
        'reload.auto': '文件变化自动热重载',
        'toast.annTitle': '新公告',
        'toast.updateTitle': '插件可升级',
        'toast.updateBody': '发现新版本 {latest}（当前 {current}），可到设置页升级。',
        'nav.tab.free': '免费模型',
        'nav.tab.eac': 'EAC 模型',
        'nav.tab.channels': '账号渠道',
        'nav.tab.picks': '推荐项目',
        'star.cta': '给项目加星',
        'star.title': '在 GitHub 为这个仓库加星',
        'picks.title': '推荐项目',
        'picks.sub': '同一作者的一组开源项目：把 Agent 装进原生桌面、让上百个插件和谐共存、把视频和设计留在这台机器上。用得上，就顺手给项目加星。',
        'picks.foot': 'Star 是开源项目唯一的「工资条」——它决定作者还能投入多少时间。这里的项目都免费、开源、无广告，点一下就是最实在的支持。',
        // ── 反馈与许愿 ────────────────────────────────────────────────────────
        'nav.tab.feedback': '反馈与许愿',
        'fb.title': '反馈与许愿',
        'fb.sub': '报告一个问题，或告诉我们你想要什么功能',
        'fb.disabledTitle': '反馈功能当前未启用',
        'fb.disabledHint': '此构建关闭了反馈提交。页面不会请求 GitHub 授权，也不会发送任何内容；你仍可通过项目仓库的 Issue 反馈问题。',
        'fb.signIn': '使用 GitHub 登录',
        'fb.signOut': '退出 {login}',
        'fb.gateTitle': '先登录再提交',
        'fb.gateBody': '登录只用来确认这条反馈来自谁，方便我们在修好后回来找你。只索取 GitHub 的公开身份，不请求任何仓库权限，也不会发布到公开的 issue 列表。',
        'fb.code': '在 GitHub 页面输入这串验证码',
        'fb.openVerify': '打开 github.com/login/device',
        'fb.waiting': '正在等待授权完成…',
        'fb.opened': '已打开 GitHub 授权页。输入上面的验证码后回到这里。',
        'fb.signedIn': '已登录 GitHub，可以提交反馈了。',
        'fb.signedOut': '已退出反馈登录。',
        'fb.kind.bug': '报告问题',
        'fb.kind.wish': '功能许愿',
        'fb.titleField': '标题',
        'fb.titlePlaceholderBug': '一句话说明出了什么问题',
        'fb.titlePlaceholderWish': '一句话说明你希望有什么',
        'fb.detailField': '详细描述',
        'fb.detailPlaceholderBug': '复现步骤、你期望的结果、实际发生了什么。有报错原文请一并贴上。',
        'fb.detailPlaceholderWish': '你现在的做法是什么、卡在哪里、希望这个功能怎么用。',
        'fb.submit': '提交反馈',
        'fb.sent': '已提交，单号 {id}',
        'fb.submitted': '反馈已提交，谢谢。',
        'fb.expired': '验证码已过期，请重新发起登录。',
        'fb.denied': 'GitHub 授权未完成。',
        'fb.stale': '反馈登录已失效，请重新用 GitHub 登录后再次提交（正文已保留）。',
        'fb.version': '版本',
        'fb.note': '提交的内容会带上你的插件版本与操作系统，方便定位问题。除此之外不会读取本机的任何数据。',
        'picks.stars': '星标',
        'picks.forks': '派生仓库',
        'picks.fork': '派生仓库',
        'picks.totalStars': '{c} 个推荐项目共 {n} 个 Star',
        'picks.updated': '最近更新',
        'picks.stale': '缓存数据',
        'picks.liveFailed': '暂时读不到 GitHub 数据，数字稍后自动补上——不影响下面的链接。',
        'picks.getDesktop': '下载安装',
        'picks.getPack': '安装说明',
        'picks.getDesign': '安装说明',
        'picks.star': '给项目加星',
        'picks.starHint': '在 GitHub 打开项目并加星',
        'picks.desktop.badge': '桌面工作台',
        'picks.desktop.tagline': '把 Agent 的能力，组织成一张真正能工作的桌面。',
        'picks.desktop.body': '基于 DeepSeek Harness 的开源桌面工作台：Tauri 原生窗口、随包 Node 运行时，双击即进入工作。项目文件、会话变更、插件目录与皮肤市场都在一处，Windows / Linux / macOS 都有安装包。',
        'picks.desktop.tag1': 'Tauri 原生窗口',
        'picks.desktop.tag2': '随包运行时',
        'picks.desktop.tag3': '文件协作与还原',
        'picks.desktop.tag4': '插件市场与皮肤',
        'picks.pack.badge': '插件整合包',
        'picks.pack.tagline': '揽尽万象：让数百个 DSH 插件和谐共存。',
        'picks.pack.body': '为 DSH Desktop 提供插件目录、批量安装、更新与移除管理，内置 72 个基线子插件、皮肤预览与 Prompt 合集；固定摘要清单逐字节校验，装出来的环境完整可信。',
        'picks.pack.tag1': '72 个基线插件',
        'picks.pack.tag2': '批量安装 / 更新',
        'picks.pack.tag3': '皮肤预览',
        'picks.pack.tag4': '摘要校验',
        'picks.design.badge': '设计工作台',
        'picks.design.tagline': '在本地把视频和设计做完，不把素材交给别人。',
        'picks.design.body': 'DeepSeek Harness 的本地视频制作与设计插件：多轨剪辑、模板与设计体系、原生预览画布，成品导出为真实文件。全流程在本机完成，素材与工程留在自己硬盘上。',
        'picks.design.tag1': '多轨剪辑',
        'picks.design.tag2': '模板与设计体系',
        'picks.design.tag3': '原生预览画布',
        'picks.design.tag4': '真实文件导出',
        'free.title': '免费模型',
        'free.sub': '匿名免费与 Kilo 模型统一展示：水位表示可选比例，实测状态单独显示。',
        'nav.tab.extensions': '插件中心',
        'ext.search': '搜索扩展',
        'ext.all': '全部',
        'ext.title': 'OFM 渠道扩展',
        'ext.bunMissing': 'Bun 未安装',
        'ext.changelog': '更新内容',
        'ext.viewSource': '查看源码',
        'ext.indexFresh': '签名索引生成于 {at}',
        'ext.bunHint': 'OpenCode 免费车道推理需要本机 Bun：安装 Bun（bun.sh 或 npm i -g bun）后重启，或把可执行文件路径写入 OUR_FREE_MODEL_BUN。',
        'ext.sub': '渠道与增强模块的市场：签名索引、沙箱运行、与本体解耦；装一个渠道，模型立即出现在免费页。',
        'ext.tabDiscover': '发现',
        'ext.tabInstalled': '已安装',
        'ext.tabSecurity': '安全',
        'ext.install': '安装',
        'ext.installing': '安装中…',
        'ext.updating': '更新中…',
        'ext.marketModelFilter': '模型筛选',
        'ext.marketModelFilterSummary': '按模型名称或 ID 的关键词筛选目录。',
        'ext.marketOutputCleanerSummary': '清理工具输出中的 ANSI 控制字符。',
        'ext.marketSearchSummary': '搜索网页和新闻，并抓取网页内容。',
        'ext.marketNoSummary': '暂无中文简介，可在详情核对权限。',
        'ext.marketMaintainers': 'OFM 扩展维护团队',
        'ext.installReadFailure': '未收到安装结果。请重试。',
        'ext.installVerifyFailure': '安装包完整性校验失败，请刷新索引后重试。',
        'ext.installNetworkFailure': '无法下载安装包，请检查网络后重试。',
        'ext.uninstalled': '未安装',
        'ext.management': '管理',
        'ext.installed': '已安装',
        'ext.update': '更新',
        'ext.updateAvailable': '有更新',
        'ext.enable': '启用',
        'ext.disable': '停用',
        'ext.uninstall': '卸载',
        'ext.channel': '渠道',
        'ext.enhancement': '增强',
        'ext.verified': '已签名',
        'ext.verifiedTitle': '该扩展来自 Ed25519 签名的官方索引',
        'ext.refresh': '刷新索引',
        'ext.empty': '暂时无法读取扩展索引',
        'ext.indexHint': '请刷新索引以重新检查。',
        'ext.indexSignature': '索引签名校验失败',
        'ext.indexUnconfirmed': '未能确认索引校验结果',
        'ext.indexCached': '当前使用旧缓存。',
        'ext.indexBundled': '当前使用随包缓存。',
        'ext.failed': '操作失败',
        'ext.security': '安全模型',
        'ext.securityBody': '扩展是可执行代码——只安装这份签名索引里的扩展。安装时会校验 Ed25519 签名与 SHA-256 摘要，做静态扫描（拒绝 node:*、process、eval、动态 import 与压缩产物）；运行在独立 Worker 的 VM 沙箱里，唯一的 import 是受控的 ofm:sdk；网络只能访问 manifest 里声明过的域名，密钥只进不出，每个 hook 都有超时熔断。',
        'ext.securityBody2': '这套防御针对的是意外与草率，不是蓄意作者——真正的门是签名、人工审核与这份索引的提交历史。发现可疑扩展请通过 ofm-extensions 仓库的 SECURITY.md 举报。',
        'ext.openRepo': '打开 ofm-extensions 仓库',
        'ext.detail': '详情',
        'ext.confirmRemove': '卸载 {name}？它的配置与密钥会一并删除。',
        'ext.notRunning': '未运行',
        'ext.count': '索引 {n} 个扩展',
        'ext.discoverEmpty': '没有匹配的扩展',
        'ext.discoverEmptyHint': "当前搜索词或筛选条件没有匹配结果。",
        'ext.marketEmpty': "市场暂无扩展",
        'ext.marketEmptyHint': "扩展索引读取成功，当前没有发布到此索引的扩展。",
        'ext.marketError': "无法读取插件中心",
        'ext.marketErrorHint': "请重新读取插件中心。读取恢复后，已安装的扩展仍在原处。",
        'ext.installedEmpty': '还没有安装任何扩展。去「发现」页挑一个。',
        'ext.permissions': '权限',
        'ext.permNetwork': '网络：可访问 {n} 个已声明的域名',
        'ext.permSecrets': '密钥：{n} 项（只写不读回）',
        'ext.openHomepage': '打开主页',
        'ext.secretPlaceholder': '输入后保存，仅显示尾 4 位',
        'ext.close': '关闭',
        'ext.sort': '排序',
        'ext.sortCurated': '默认',
        'ext.sortNewest': '最新',
        'ext.sortName': '名称',
        'ext.searchHint': '按 / 聚焦',
        'ext.clearSearch': '清除筛选',
        'ext.updateAll': '全部更新',
        'ext.updateProgress': '更新中 {i}/{n}',
        'ext.updateCount': '{n} 个可更新',
        'ext.modelCount': '模型 {n}',
        'ext.requiresHost': '需宿主 ≥ {v}',
        'ext.selfTest': '自检',
        'ext.selfTestOk': '自检通过',
        'ext.selfTestFail': '自检失败',
        'ext.replaces': '接管内置 {name} 渠道',
        'ext.filterTag': '标签',
        'ext.hooks': '钩子',
        'ext.type': '类型',
        'ext.license': '许可证',
        'ext.published': '发布于',
        'ext.models': '模型',
        'ext.repository': '仓库',
        'ext.openRepository': '打开仓库',
        'ext.storage': '本地存储',
        'ext.storageOn': '可读写本地存储文件',
        'ext.storageOff': '不读写本地文件',
        'ext.originEmpty': '无网络访问',
        'ext.notInstalledHint': '尚未安装，详情仅供参考。',
        'ext.autoUpdate': '自动更新',
        'ext.autoUpdateHint': '索引刷新时，自动安装已过观察窗口且处于启用状态的扩展更新；新版本先沉淀 {h} 小时再自动安装，防供应链投毒。',
        'ext.source': '索引来源',
        'ext.sourceBundled': '内置快照',
        'ext.soakReady': '已过观察窗口，可立即更新',
        'ext.soakWaiting': '观察窗口约剩 {h} 小时（新版本先沉淀再自动装，防供应链投毒）；也可手动立即更新',
        'ext.auditTitle': '最近操作',
        'ext.auditEmpty': '暂无记录。',
        'ext.auditInstall': '安装',
        'ext.auditInstallLocal': '本地安装',
        'ext.auditUninstall': '卸载',
        'ext.auditEnabled': '启停',
        'ext.auditConfig': '配置',
        'ext.auditSecret': '密钥',
        'ext.auditAutoUpdate': '自动更新',
        'ext.auditRegistry': '刷新市场',
        'ext.exportShelf': '导出清单',
        'ext.importShelf': '导入清单',
        'ext.exportDone': '扩展清单已导出（JSON，不含密钥）',
        'ext.importDone': '已恢复 {ok} 个扩展{fail}',
        'ext.importFail': '，{n} 个失败（可能已下架或不兼容）',
        'ext.importInvalid': '清单文件不是有效的 JSON，或没有可安装的扩展',
        'ext.shelfTitle': '迁移助手：清单只含 id、版本、启停与配置，密钥永不导出',
        'sponsor.bannerTag': '中转站',
        'sponsor.bannerTitle': '北辰 API 中转站',
        'sponsor.bannerDescription': 'OFM 官方合作中转站，为用户提供稳定、开放、高性价比的大模型 API 接入服务。支持 Claude、ChatGPT、Grok、Gemini、智谱 GLM、Kimi、DeepSeek 等主流模型，适合在 Codex、Gemini CLI、Claude Code 及其他开发工具中统一配置使用。邀请可获百分之十的返现。',
        'sponsor.bannerCta': '立即查看',
        'free.tankLabel': '免费池可选占比',
        'free.tankNote': '水位 = 未受限可选模型 / 总数（{selectable}/{total}）；未探测计为候选，不代表实测成功率。',
        'free.tankEmpty': '免费池暂未发现模型。',
        'free.statHint': '当前展示 {total} 个匿名免费与 Kilo 模型；已探测 {known} 个，未探测 {unknown} 个。未探测不等于不可用。',
        'free.sources': '匿名免费 {anonymous} · Kilo {kilo}',
        'eac.title': 'EAC 模型',
        'eac.sub': '桌面端协付渠道：GitHub 登录并为本仓库加星后解锁，与免费车道互不影响。',
        'eac.tankLabel': '协付池压力',
        'chan.title': '账号渠道',
        'chan.sub': '连接、导入或备份本机账号渠道；登录状态与额度都只保存在本机。',
        'chan.backup.title': '账号备份',
        'chan.backup.export': '导出账号备份',
        'chan.backup.import': '导入账号备份',
        'chan.backup.note': '备份 JSON 含明文登录凭据，可用于迁移账号、模型开关和积分锁定设置。请仅保存在可信位置，勿上传、分享或提交到代码仓库。文件上限 8 MiB。',
        'chan.backup.confirm': '导入会整体替换当前渠道账号、模型开关和备份中的积分锁定设置，不会合并。仅导入可信的备份；其中包含明文登录凭据。继续？',
        'chan.backup.tooBig': '备份文件超过 8 MiB，未导入或导出。',
        'chan.backup.invalidJson': '无法读取备份 JSON，请检查文件内容和格式。',
        'chan.backup.exportFailed': '账号备份导出失败，请检查渠道连接后重试。',
        'chan.backup.importFailed': '账号备份导入失败，请检查备份格式、版本和渠道连接后重试。',
        'chan.backup.oldHost': '当前宿主不支持安全导入。请更新 OFM 插件后重试，仍可导出备份。',
        'chan.backup.invalidAccount': '备份第 {line} 个账号无效或重复，原账号和设置已保留。',
        'chan.backup.busy': '另一个备份操作正在进行，请稍后重试。',
        'chan.backup.unlinked': '备份含未关联账号的旧凭据。请使用包含相应账号的备份文件。',
        'chan.backup.preserved': '宿主写入失败，原账号和设置已保留。',
        'chan.backup.recovery': '宿主存储恢复失败，请检查存储状态后再导入。',
        'chan.backup.exported': '已开始下载账号备份。',
        'chan.backup.exportWarnings': '{count} 条凭据未能导出，对应账号可能需要重新登录。',
        'chan.backup.imported': '已导入 {accounts} 个账号、{credentials} 条凭据。',
        'chan.backup.importWarnings': '过期账号 {expired} 个，缺失凭据账号 {missing} 个，跳过凭据 {skipped} 条；部分账号可能需要重新登录。',
        'chan.name.qodercn': 'Qoder 中国版',
        'chan.org.youdao': '有道',
        'chan.org.alibaba': '阿里系',
        'chan.org.bytedance': '字节',
        'chan.org.iflytek': '讯飞',
        'chan.org.sensetime': '商汤',
        'chan.org.zhipu': '智谱',
        'chan.note.lobsterai': '龙虾 · 每日签到积分',
        'chan.note.qoder': '每日 100 Credits，加密推理端点',
        'chan.note.qodercn': '中国版端点与模型池',
        'chan.note.trae': '手机号登录',
        'chan.note.cline': 'Cline 账号免费额度',
        'chan.note.loomy': '微信扫码，或短信验证码备用',
        'chan.note.raccoon': '手机号登录',
        'chan.note.minimax': '设备码 + PKCE，每日签到',
        'chan.note.zcode': '浏览器登录（需本机可开浏览器）',
        'chan.note.gemini': '本地回调 OAuth 免费线',
        'chan.search': '搜索渠道、厂商或 ID',
        'chan.filterStatus': '连接状态',
        'chan.filterAll': '全部',
        'chan.filterEmpty': '没有符合筛选条件的渠道。',
        'chan.details': '渠道详情',
        'chan.showing': '{shown} / {total} 个渠道',
        'chan.connect': '连接',
        'chan.manage': '管理',
        'chan.collapse': '收起',
        'chan.state.loading': '读取中',
        'chan.pack.failed': '渠道包未挂载：{reason}（免费车道与 EAC 不受影响）',
        'chan.pack.hint': '渠道包由本插件内置（vendor/channel-pack），随插件一起升级。',
        'chan.state.on': '已连接',
        'chan.state.off': '未连接',
        'chan.state.closed': '已关闭',
        'chan.meta.accounts': '账号',
        'chan.meta.models': '模型',
        'chan.act.add': '添加账号',
        'chan.zcode.provider': '登录渠道',
        'chan.zcode.bigmodel': 'bigmodel.cn',
        'chan.zcode.zai': 'z.ai 国际版',
        'chan.act.refresh': '续期',
        'chan.act.test': '测试',
        'chan.act.delete': '移除',
        'chan.act.claim': '一键领取',
        'chan.fold.accounts': '账号',
        'chan.fold.models': '模型',
        'chan.noAccount': '还没有账号——点「添加账号」开始登录。',
        'chan.enabled': '已启用',
        'chan.act.enable': '启用',
        'chan.act.disable': '停用',
        'chan.act.moveUp': '上移',
        'chan.act.moveDown': '下移',
        'chan.act.moveUpHint': '上移，提高该账号的使用优先级',
        'chan.act.moveDownHint': '下移，降低该账号的使用优先级',
        'chan.expires.never': '长效',
        'chan.disabled': '已停用',
        'chan.login.title': '登录 {name}',
        'chan.login.step1': '在浏览器中完成登录（若没有自动打开，点下面的按钮）。',
        'chan.login.step2': '登录成功后本页会自动完成，无需复制任何东西。',
        'chan.login.open': '打开登录页',
        'chan.login.cancel': '取消',
        'chan.login.waiting': '已打开登录页，等待授权…（最长等待 10 分钟）',
        'chan.login.expired': '等待超时，请重新发起登录。',
        'chan.login.done': '已接入：{login}',
        'chan.login.failed': '登录未完成：{reason}',
        'chan.login.manualHint': '如果浏览器跳转后显示「无法访问 localhost」：把地址栏里那条完整链接粘贴到这里，点提交即可完成登录（云端/容器部署用）。',
        'chan.login.manualSubmit': '提交回调链接',
        'chan.test.ok': '连接正常（{ms} ms）',
        'chan.test.failed': '测试失败：{reason}',
        'chan.claim.result': '已领取 {count} 个账号，共 {credit} 积分。',
        'chan.claim.none': '今天没有可领取的积分。',
        'chan.claim.already': '{count} 个账号今天已签到。',
        'chan.credit.today': '今日已领 {credit}',
        'chan.model.free': '免费额度',
        'chan.model.dead': '已下架',
        'chan.model.hidden': '已隐藏',
        'chan.model.restore': '恢复显示',
        'chan.model.off': '关闭',
        'chan.model.on': '开启',
        'chan.model.enableAll': '全部开启',
        'chan.model.disableAll': '全部关闭',
        'chan.model.enabledCount': '已开启 {enabled}/{total}',
        'chan.model.allScope': '仅操作当前渠道的全部模型',
        'chan.model.snapshot': '模型来源：静态目录快照（{date}）。模型、倍率及免费状态可能已过期，仅供参考，不代表当前价格或实际扣费。',
        'chan.model.refreshUnavailable': '远端目录刷新暂不可用：尚无已验证且获授权的目录请求契约。刷新账号、余额或签到不会更新此快照。请在 Qoder 官方客户端核对当前模型和价格。',
        'chan.model.snapshotPrice': '快照参考：{name}',
        'chan.error': '操作失败：{reason}',
        'chan.confirm.delete': '移除账号 {name}？该账号的凭据会一并删除。',
        'chan.rpc.unavailable': '宿主未提供 connection 服务，渠道操作暂不可用。',
        'nav.tab.ledger': '用量',
        'nav.tab.logs': '运行日志',
        'nav.tab.gateway': 'API 接入',
        'nav.tab.upgrade': '升级',
        'chan.titleSingle': '渠道',
        'dash.today': '今日数据',
        'dash.all': '全部历史',
        'dash.refresh': '刷新',
        'dash.kpiToday': '今日消耗 Token',
        'dash.kpiScopeAll': '范围内消耗 Token',
        'dash.kpiCumulative': '累计消耗 Token',
        'dash.kpiSpeed': '平均生成速度',
        'dash.kpiCache': '上下文缓存命中率',
        'dash.kpiRequests': '请求数 & 成功率',
        'dash.input': '输入',
        'dash.output': '输出',
        'dash.reasoning': '思考',
        'dash.ttft': '首字',
        'dash.cacheTokens': '缓存命中',
        'dash.successRate': '成功率',
        'dash.failed': '失败',
        'dash.recentTitle': '总览 · 最近请求',
        'dash.recentHint': '来自渠道包的逐请求账本：时间、账号、首字延迟、生成速度与 Token 细分。',
        'dash.empty': '暂无数据——通过渠道模型发起一次对话后，这里就会开始记录。',
        'dash.accountsTitle': '各账号用量透视与模型消耗分布',
        'dash.accountsHint': '按账号汇总请求数与 Token 细分，附调用量最高的模型。',
        'dash.modelsTitle': '模型性能指标与用量一览',
        'dash.modelsHint': '融合首字延迟、生成速度与 Token 统计 · 用量占比按消耗 Token 计算。',
        'log.time': '时间',
        'log.model': '模型',
        'log.account': '账号',
        'log.via': '通道',
        'log.viaDirect': '对话',
        'log.viaGateway': '网关',
        'log.result': '结果',
        'log.ok': '成功',
        'log.failed': '失败',
        'log.duration': '耗时',
        'log.ttft': '首字',
        'log.speed': '速度',
        'log.input': '输入',
        'log.output': '输出',
        'log.reasoning': '思考',
        'log.cache': '缓存',
        'log.total': '总 token',
        'log.requests': '请求数',
        'log.inputSlash': '输入 / 输出 / 思考',
        'log.cacheHit': '缓存命中率',
        'log.share': '用量占比',
        'log.modelMix': '调用的模型分布',
        'log.unattributed': '未归属',
        'logs.title': '渠道请求日志',
        'logs.sub': '此处记录账号渠道的请求。免费车道的用量可在概览查看。',
        'logs.auto': '每 10 秒自动刷新',
        'logs.count': '共 {total} 条 · 本页 {shown} 条',
        'logs.empty': '还没有渠道请求记录',
        'logs.emptyHint': "模型请求到达后，可在这里查看运行结果和明细。",
        'logs.loadFailed': "无法读取运行日志",
        'logs.pageSize': "每页条数",
        'logs.page': '第 {page} 页 / 共 {pages} 页',
        'logs.windowNote': '逐条日志保留最近窗口；历史只保留按日聚合（约 90 天），数据看板的「全部历史」即来源于此。',
        'gw.title': '网关设置',
        'gw.sub': '把渠道模型以 OpenAI 兼容接口发给本机与局域网工具：端点、密钥与转发端口都在这里。',
        'gw.gatewayTitle': '渠道模型网关（OpenAI 兼容）',
        'gw.readFailed': '无法读取网关状态',
        'gw.gatewayHint': '覆盖全部已接入渠道；Chat Completions 与 Responses 两套接口同时可用。',
        'gw.running': '运行中',
        'gw.stopped': '未运行',
        'gw.envBlocked': '已被环境变量停用',
        'gw.switch': '启用网关',
        'gw.endpoint': '端点',
        'gw.key': 'API 密钥',
        'gw.show': '显示',
        'gw.hide': '隐藏',
        'gw.keyNote': '明文凭据：只用于客户端配置，请勿外发。',
        'gw.keyNone': '尚未生成',
        'gw.keyNoneHint': '启用一次网关即会自动生成密钥。',
        'gw.models': '可转发模型',
        'gw.portNote': '端口可用环境变量 DSH_OPENAI_GATEWAY_PORT 调整。',
        'gw.relayTitle': '局域网转发（本插件中继）',
        'gw.relayHint': '把网关再暴露到一个可选的地址与端口：调用方用下面的中继密钥，网关自身只监听本机。',
        'gw.relaySwitch': '启用局域网转发',
        'gw.relayBind': '监听地址',
        'gw.bindLocal': '仅本机（127.0.0.1）',
        'gw.bindLan': '局域网（0.0.0.0）',
        'gw.relayPort': '端口',
        'gw.relayUrl': 'API 基础地址',
        'gw.relayKey': '中继密钥',
        'gw.rotate': '轮换',
        'gw.relayNote': '中继只放行模型接口（/v1/*），并要求携带中继密钥；局域网绑定意味着同网段的设备都能访问到这个端口。',
        'gw.freeLaneNote': '免费车道（Our Free Model）自己的转发端口在「免费模型」页的「本地转发」分区。',
        'chan.credits.left': '剩余积分',
        'chan.credits.tokens': '剩余 Token',
        'chan.credits.dollars': '剩余余额（USD）',
        'chan.credits.quota': '剩余配额',
        'chan.credits.loaded': '已查询 {count} 个账号',
        'chan.credits.refresh': '刷新余额',
        'chan.credits.full': '显示完整余额',
        'chan.credits.loading': '余额查询中…',
        'chan.credits.failed': '余额查询失败：{reason}',
        'chan.credits.partial': '{count} 个账号未能查询余额，请展开账号查看原因并重试。',
        'chan.credits.unavailable': '未返回余额数据',
        'chan.claim.failed': '领取失败：{reason}',
        'chan.auto.title': '每日自动签到',
        'chan.auto.running': '签到进行中…',
        'chan.auto.ran': '今日已自动签到',
        'chan.auto.off': '今日尚未签到',
        'chan.auto.last': '上次结果：{result}',
        'nav.tab.aggregate': '供应商',
        'nav.tab.workspace': '客户端工作台',
        'engine.start': '打开工作台',
        'engine.starting': '正在启动工作台…',
        'engine.failed': '工作台启动失败',
        'engine.title': '模型工作台',
        'engine.tools': '工作台',
        'engine.refresh': '刷新模型',
        'engine.expand': '展开工作台',
        'engine.close': '收起工作台',
        'engine.settings': '工作台设置',
        'engine.optional': '可选工作台',
        'engine.installation': "安装与版本",
        'engine.toolsLabel': "工作台操作",
        'engine.optionalHint': 'Magpie 按需单独安装；未安装、停用或删除不影响 OFM 原生渠道与扩展市场。',
        'nativePages.title': '原生扩展设置页',
        'nativePages.hint': '设置页由隔离窗口运行，只能调用该包声明的操作；凭据保存在宿主中。',
        'nativePages.loading': '正在读取已安装的扩展页面…',
        'nativePages.empty': '当前没有已授权的原生扩展页面。',
        'nativePages.emptyHint': '在插件中心确认扩展已启用并授予页面权限后，这里会列出可用页面。',
        'nativePages.refresh': '刷新扩展页面',
        'nativePages.close': '关闭设置页',
        'nativePages.connecting': '正在连接隔离设置页…',
        'nativePages.connected': '隔离设置页已连接。',
        'nativePages.expired': '本次编辑授权已过期，请重新打开设置页。未保存的内容不会自动提交。',
        'nativePages.reopen': '重新打开设置页',
        'engine.loading': '正在读取本地工作台状态…',
        'engine.status': '工作台状态',
        'engine.check': '检查官方稳定版',
        'engine.checkHint': '检查只读取官方版本信息，不下载或启动工作台。',
        'engine.source': '官方来源',
        'engine.plan': '下载计划',
        'engine.version': '版本',
        'engine.platform': '平台',
        'engine.size': '计划下载大小',
        'engine.signaturePresent': '官方清单与签名文件已声明；下载后校验，当前尚未验证。',
        'engine.signatureMissing': '官方版本未提供完整清单或签名；即使下载完成也不能启动。',
        'engine.confirmDownload': '确认下载',
        'engine.dismissPlan': '取消下载计划',
        'engine.retryDownload': '重试此下载',
        'engine.cancelOperation': '取消当前操作',
        'engine.downloaded': '已下载',
        'engine.versions': '已安装版本',
        'engine.noVersions': '尚未安装工作台。',
        'engine.enable': '启动此版本',
        'engine.disable': '停用工作台',
        'engine.rollback': '回滚到此版本',
        'engine.remove': '删除版本',
        'engine.removeHint': '确认删除此版本？默认保留该版本的工作台数据。',
        'engine.purgeData': '同时删除此版本的工作台数据（无法撤销）',
        'engine.confirmRemove': '确认删除版本',
        'engine.cancel': '取消',
        'engine.refreshStatus': '刷新状态',
        'engine.active': '当前版本',
        'engine.previous': '可回滚版本',
        'engine.trustVerified': '签名已由受信密钥验证',
        'engine.trustMissing': '当前宿主尚未配置经审核的官方受信签名密钥；下载文件不会被运行。',
        'engine.launcherMissing': '当前宿主尚未配置经审核的工作台运行器，暂时无法启动。',
        'engine.notReady': '工作台尚不可运行',
        'engine.bytesOnly': '安装文件已就绪，工作台尚未运行',
        'engine.ready': '工作台已运行',
        'engine.hostMissing': '当前宿主尚未提供可选工作台接口，请更新 OFM 后重试。',
        'engine.requestFailed': '工作台操作失败',
        'engine.readFailed': '无法读取客户端工作台',
        'engine.readFailedHint': '暂时无法确认已安装版本和运行状态。请重试读取。',
        'sub.title': '订阅账号',
        'sub.tabAccounts': '账号',
        'sub.add': '导入账号',
        'sub.discover': '查找本机账号',
        'sub.candidates': '本机登录记录',
        'sub.noCandidates': '没有找到可导入的本机登录记录。',
        'sub.review': '选择导入',
        'sub.empty': '尚未导入订阅账号。',
        'sub.emptyHint': '导入后可以查看额度、启用状态与最近刷新；凭据只保存在本机。',
        'sub.provider': '服务商',
        'sub.label': '账号名称',
        'sub.models': '模型 ID',
        'sub.credentials': '凭据 JSON',
        'sub.file': '凭据文件',
        'sub.paste': '粘贴 JSON',
        'sub.upload': '选择文件',
        'sub.key': 'API 密钥',
        'sub.baseUrl': 'API 基础地址',
        'sub.format': '接口协议',
        'sub.import': '确认导入',
        'sub.cancel': '取消',
        'sub.working': '处理中…',
        'sub.invalidJson': '凭据必须是有效的 JSON 对象。',
        'sub.fileTooLarge': '凭据文件不能超过 1 MB。',
        'sub.fileFailed': '无法读取凭据文件。',
        'sub.invalidEndpoint': '请输入 HTTP(S) 地址，不含登录信息、查询参数或片段。',
        'sub.keyRequired': '请输入 API Key。',
        'sub.invalidModels': '请输入有效的模型 ID，以逗号或换行分隔。',
        'sub.loadFailed': '无法读取订阅账号',
        'sub.operationFailed': '操作未完成，请重试。',
        'sub.enabled': '启用账号',
        'sub.refreshQuota': '刷新额度',
        'sub.remove': '移除',
        'sub.confirmRemove': '确认移除',
        'sub.removeQuestion': '移除此账号及保存的凭据？',
        'sub.unknown': '未知',
        'sub.quotaFailed': '额度查询失败',
        'sub.fiveHour': '5 小时',
        'sub.weekly': '每周',
        'sub.used': '已用 {n}%',
        'sub.remaining': '剩余 {n}%',
        'sub.resets': '重置时间',
        'sub.checked': '查询时间',
        'sub.plan': '订阅方案',
        'sub.balance': '余额',
        'sub.credits': '积分',
        'sub.unlimited': '不限量',
        'sub.noModels': '未指定模型',
        'sub.accounts': '{n} 个账号',
        'nav.tab.saver': '省 Token',
        'nav.tab.routing': '路由',
        'agg.title': '聚合渠道',
        'agg.sub': '第三方提供商',
        'agg.registryCount': '注册表 {n} 家',
        'agg.configuredCount': '已配置 {n} 家',
        'agg.addProvider': '添加提供商',
        'agg.addTitle': '选择提供商',
        'agg.addHint': '可按分类、协议与认证方式筛选。标了「不可驱动」的提供商需要交互式登录或云侧凭据，本车道不会调用它们。',
        'agg.search': '搜索名称或 ID',
        'agg.filterCategory': '分类',
        'agg.filterFormat': '协议',
        'agg.filterAuth': '认证',
        'agg.filterAll': '全部',
        'agg.showing': '显示 {shown} / {total} 家',
        'agg.noMatch': '没有匹配的提供商。',
        'agg.notUsable': '不可驱动',
        'agg.notUsableWhy': '本车道不会调用它：认证方式是「{kind}」，需要交互式登录或云侧凭据，只能由宿主自己接管。',
        'agg.credential': '获取 Key',
        'agg.modelCount': '{n} 个模型',
        'agg.select': '配置',
        'agg.configuredTitle': '提供商目录',
        'agg.configuredHint': '保存后立即生效：清单与模型选择器一起更新。',
        'agg.configured': '已配置',
        'agg.unconfigured': '未连接',
        'agg.connect': '连接',
        'agg.manage': '管理',
        'agg.empty': '还没有接入任何聚合提供商',
        'agg.emptyHint': '这一页把第三方端点接进模型清单：聚合站、免费额度池、本机推理服务都行。填入 Key 与可选的 API 基础地址，它们的模型就会出现在模型选择器里，也能成为降级链的一环。',
        'agg.filterEmpty': '没有符合筛选条件的提供商。',
        'agg.contributes': '当前贡献 {n} 个模型',
        'agg.contributesNone': '当前未贡献任何模型',
        'agg.hasKey': '已存 Key {hint}',
        'agg.noKey': '未存 Key',
        'agg.enabled': '启用',
        'agg.disabled': '已停用',
        'agg.key': 'API 密钥',
        'agg.keyPlaceholder': '粘贴新的 API Key（留空则保持不变）',
        'agg.keyKeep': '留空保持当前 Key 不变；要删除请用下面的清除按钮。',
        'agg.keyClear': '清除已保存的 Key',
        'agg.keyClearWarn': '清除后该提供商立即停止贡献模型，直到重新填入 Key。',
        'agg.baseUrl': 'API 基础地址',
        'agg.baseUrlHint': '留空则使用注册表默认值。',
        'agg.baseUrlDefault': '注册表默认：{url}',
        'agg.baseUrlEnv': '也可用环境变量 {env} 覆盖',
        'agg.models': '模型覆盖',
        'agg.modelsHint': '逗号或换行分隔的模型 ID；留空则用它自己声明的清单。',
        'agg.modelsPlaceholder': '使用逗号分隔模型标识',
        'agg.test': '测试',
        'agg.testing': '测试中…',
        'agg.testOk': '验证通过',
        'agg.testFailed': '验证失败',
        'agg.testUnverified': '无法验证',
        'agg.testUnverifiedWhy': '该提供商不提供模型列表接口，验证它要花掉一次真实生成——这里不做。',
        'agg.testAt': '最近测试 {when}',
        'agg.neverTested': '尚未测试',
        'agg.discover': '发现模型',
        'agg.discovering': '发现中…',
        'agg.discovered': '发现 {n} 个模型',
        'agg.discoveredNone': '该提供商不提供模型列表。',
        'agg.discoveredUse': '填入模型覆盖',
        'agg.save': '保存',
        'agg.saving': '保存中…',
        'agg.add': '添加',
        'agg.remove': '移除',
        'agg.removeConfirm': '确认移除',
        'agg.removeWarn': '移除后它贡献的模型立即从清单消失，已保存的 Key 一并删除。',
        'agg.cancel': '取消',
        'agg.saved': '已保存',
        'agg.savedBody': '{name} 的配置已保存。',
        'agg.removedBody': '{name} 已移除。',
        'agg.failed': '操作失败',
        'agg.loadFailed': '无法读取提供商注册表',
        'agg.category.apikey': '密钥认证',
        'agg.category.free': '完全免费',
        'agg.category.freeTier': '免费额度',
        'agg.category.local': '本机',
        'agg.category.oauth': 'OAuth',
        'agg.auth.apiKey': 'API 密钥',
        'agg.auth.none': '免认证',
        'agg.auth.oauth': 'OAuth 登录',
        'agg.auth.adc': '云侧凭据',
        'saver.title': '省 Token',
        'saver.sub': '在请求离开本机之前压缩它：工具输出重编码、提示词瘦身，以及五个不占用上游请求的本地应答。',
        'saver.master': '启用 Token 压缩',
        'saver.masterHint': '关掉后所有压缩立即停止，请求按原样发出；下面的设置保留。',
        'saver.rtk': 'RTK 工具输出压缩',
        'saver.rtkWhat': '压缩的是工具结果：git diff / status / log、grep、find、ls、tree、构建日志、带行号的文件转储，以及重复的日志行。',
        'saver.rtkSafety': '安全边界：报错的工具结果原样保留，小体积内容不碰，替换只在新文本更小且非空时发生——压缩结果永远不会比原文更大。',
        'saver.promptTitle': '提示词压缩',
        'saver.promptHint': '在系统提示里追加一条写作指令。这是唯一能减少输出 Token 的压缩，因为它改变的是模型怎么写。',
        'saver.caveman': 'Caveman',
        'saver.cavemanWhat': '电报体回复：去掉客套与重复解释，只留结论与代码。',
        'saver.ponytail': 'Ponytail',
        'saver.ponytailWhat': 'YAGNI 最小实现：只写被要求的那一件事，不主动加抽象、配置与兜底。',
        'saver.voiceWarn': '注意：这两族会改变助手的说话方式，并且会留在你的对话记录里。默认关闭。',
        'saver.localTitle': '本地应答',
        'saver.localHint': '这五类请求的答案就在请求体里，转发出去只是白花一次上游额度与一个来回。',
        'saver.local.enabled': '启用本地应答',
        'saver.local.quota': '额度探测',
        'saver.local.quotaHint': '回答「额度检查」这类探针，返回一句固定答复。',
        'saver.local.prefix': '命令前缀',
        'saver.local.prefixHint': '回答权限提示要的命令前缀，从 shell 命令里解析。',
        'saver.local.title': '会话标题',
        'saver.local.titleHint': '回答标题生成请求，返回固定标题。',
        'saver.local.suggestion': '建议模式',
        'saver.local.suggestionHint': '回答建议模式的空转回合，不产生上游请求。',
        'saver.local.filepath': '文件路径提取',
        'saver.local.filepathHint': '从命令与输出里解析出文件路径，返回结构化结果。',
        'saver.dashTitle': '节省统计',
        'saver.dashHint': '按字节统计本机实际发生的压缩，只写入本机。',
        'saver.bytesBefore': '压缩前',
        'saver.bytesAfter': '压缩后',
        'saver.bytesSaved': '节省字节',
        'saver.percent': '节省比例',
        'saver.blocks': '压缩块数',
        'saver.calls': '统计调用',
        'saver.promptCalls': '提示词注入',
        'saver.noData': '还没有可统计的请求。发起一次对话后，这里显示的是真实压缩字节数，不是估算。',
        'saver.report': '统计口径',
        'saver.headroomTitle': '压缩上下文',
        'saver.headroomHint': '把整段上下文交给外部服务整体重编码。这是四个节省器里唯一不在本机跑的一个。',
        'saver.headroom': '启用 Headroom',
        'saver.headroomWhat': '上下文整体压缩走外部服务（headroom，默认 http://localhost:8787）；本插件不内置它，默认关闭；服务不可用时自动放行，不影响请求。',
        'saver.headroomTest': '连接测试',
        'saver.headroomTesting': '测试中…',
        'saver.headroomUntested': '未连接',
        'saver.headroomOk': '已连接',
        'saver.headroomFailed': '连接失败',
        'saver.headroomUrl': '服务地址',
        'saver.headroomUrlPlaceholder': 'http://localhost:8787',
        'saver.headroomTimeout': '超时（毫秒）',
        'saver.headroomUsers': '压缩用户消息',
        'saver.headroomUsersHint': '开启后，用户轮次也会参与压缩；默认只压工具输出一侧。',
        'saver.headroomProbed': '已探测，结果见状态。',
        'saver.saved': '已保存',
        'saver.savedBody': 'Token 压缩设置已保存。',
        'saver.failed': '保存失败',
        'saver.localUnconfirmed': '本地应答保存结果未知，当前仍显示上次读取的设置。',
        'saver.loadFailed': '无法读取 Token 压缩设置',
        'saver.level.off': '关闭',
        'saver.level.lite': '轻',
        'saver.level.full': '全',
        'saver.level.ultra': '极',
        'saver.level.wenyanLite': '文言·轻',
        'saver.level.wenyan': '文言',
        'saver.level.wenyanUltra': '文言·极',
        'routing.title': '路由',
        'routing.sub': '把若干模型串成一条降级链：链上第一个失败就换下一个，对调用方始终只有一个模型 ID。',
        'routing.chains': '已存链路',
        'routing.chainsHint': '链路按输入顺序保存；引用当前不可用模型的链路会原样保留，车道恢复后自己回来。',
        'routing.empty': '还没有降级链',
        'routing.emptyHint': '一条链就是一个虚拟模型：在模型选择器里选它，请求按顺序尝试链上的每个真实模型。用来兜住某个车道临时不可用的时段。',
        'routing.newChain': '新建链路',
        'routing.fileActions': '导入与导出',
        'routing.name': '名称',
        'routing.namePlaceholder': '例如：先免费后协付',
        'routing.strategy': '策略',
        'routing.strategy.fallback': '顺序降级',
        'routing.strategy.roundRobin': '轮询',
        'routing.strategy.smart': '额度优先',
        'routing.strategy.usage': '最少使用',
        'routing.strategy.pace': '每周额度节奏',
        'routing.stickyLimit': '轮询粘滞次数',
        'routing.stickyHint': '轮询时同一个模型连续用多少次再换下一个。',
        'routing.members': '成员（按顺序）',
        'routing.addMember': '添加成员',
        'routing.memberEmpty': '还没有成员——点「添加成员」从清单里挑一个。',
        'routing.moveUp': '上移',
        'routing.moveDown': '下移',
        'routing.removeMember': '移除',
        'routing.pickModel': '选择模型',
        'routing.searchModel': '搜索模型 ID 或名称',
        'routing.noModel': '没有匹配的模型。',
        'routing.usable': '可用',
        'routing.notUsable': '当前不可用',
        'routing.missing': '不在清单中的成员：{ids}',
        'routing.notUsableWhy': '链路原样保存，不会因为某条车道今天关闭而被改写；这些 ID 回到清单里它就自己恢复。如果是拼写错误，编辑链路改正即可。',
        'routing.resolved': '解析为',
        'routing.memberCount': '{n} 个成员',
        'routing.save': '保存链路',
        'routing.saved': '已保存',
        'routing.savedBody': '链路已保存。',
        'routing.failed': '保存失败',
        'routing.loadFailed': '无法读取链路设置',
        'routing.ioExport': '导出 JSON',
        'routing.ioImport': '导入 JSON',
        'routing.ioNote': '组合链 JSON 只包含链路定义，不含账号、密钥或其它设置。导入会整体替换当前链路，不会合并；导入后可在列表中检查实际解析结果。',
        'routing.ioInvalid': '无法导入：文件不是有效的组合链 JSON，或格式不符合要求。',
        'routing.ioTooBig': '组合链 JSON 超过 2 MiB，未导入。',
        'routing.ioExported': '已开始下载组合链 JSON。',
        'routing.ioImported': '已导入 {n} 条组合链。',
        'routing.ioConfirm': '导入会整体替换当前的 {n} 条组合链，不会合并，也不会改动账号、密钥或其它设置。继续？',
        'routing.ioExportFailed': '导出组合链 JSON 失败。',
        'routing.ioImportFailed': '导入组合链失败：{reason}',
        'routing.cancel': '取消',
        'routing.edit': '编辑',
        'routing.delete': '删除',
        'routing.deleteConfirm': '确认删除',
        'routing.deleteWarn': '删除后这个模型 ID 立即从清单消失，正在引用它的客户端会拿到 404。',
        'routing.enabled': '启用',
        'routing.channel.free': '免费车道',
        'routing.channel.eac': 'EAC 协付',
        'routing.channel.kilo': 'Kilo',
        'routing.channel.aggregate': '聚合',
        'routing.channel.combo': '链路',
        'gw.clientsTitle': '接入客户端',
        'gw.clientsHint': '免费车道转发端口（在「免费模型」页的「本地转发」里开关）的接入配方：地址与 Key 按实际绑定的端口与真实密钥生成。',
        'gw.clientsOff': '转发端口未启用',
        'gw.clientsOffHint': '先到「免费模型」页的「本地转发」打开端口，这里才会给出可用的地址与配方。',
        'gw.clientsModels': '可转发模型 {n} 个',
      },
      en: {
        'section.dashHint': 'Written to this machine only; nothing is uploaded.',
        'news.lastFetch': 'Last fetch',
        'ext.countByType': '{c} channels · {e} enhancements',
        'dash.title': 'Usage dashboard',
        'dash.sub': 'Token spend and inference metrics for the channel models: input/output/reasoning/cache, pivoted by account and by model.',
        'nativePages.open': 'Open settings page',
        'meta.title': 'Our Free Model',
        'meta.description': 'Free no-key models inside DeepSeek Harness: a roster that follows upstream, on-demand regional availability, genuinely enforced thinking levels, a token dashboard and an OpenAI-compatible local forward port.',
        'ann.pitch': 'All you do is install this plugin in dsh — no login, no sign-up, no API key, no other step of any kind. The frontier models are simply there, Muse Spark 1.3 and MiMo V2.6 among them. Completely free, with no usage cap.',
        nav: 'Our Free Model',
        title: 'Our Free Model',
        refresh: 'Refresh roster',
        reprobe: 'Re-probe availability',
        probing: 'Probing…',
        loading: 'Loading…',
        loadFailed: 'Cannot reach the plugin backend',
        retry: 'Retry',
        'effects.enabled': 'Visual effects',
        'effects.hint': 'Toggle decorative effects on supported pages. Interface transitions have a separate setting.',
        'atlas.observe': 'Observe',
        'atlas.connect': 'Connect',
        'atlas.catalog': 'Catalog',
        'atlas.extend': 'Extensions',
        'atlas.system': 'System',
        'atlas.overview': 'Overview',
        'atlas.accounts': 'Subscription accounts',
        'connect.native': 'Native accounts',
        'connect.nativeHint': 'Manage sign-in and usage for channels installed on this device.',
        'connect.noAccounts': 'No local native accounts yet',
        'connect.noChannels': 'No native channels are installed',
        'connect.signIn': 'Start sign-in',
        'connect.methods': 'Sign-in method',
        'connect.pat': 'Sign in with a personal access token',
        'connect.sessionJson': 'Import session JSON',
        'connect.signInFile': 'Import sign-in from a file',
        'connect.manualLogin': 'Import sign-in credentials',
        'connect.browserLogin': 'Browser authorization',
        'connect.deviceLogin': 'Device authorization',
        'connect.smsLogin': 'Sign in with an SMS code',
        'connect.visitorLogin': 'Guest access',
        'connect.planKey': 'Plan key',
        'connect.defaultKey': 'Default key',
        'connect.enterpriseLogin': 'Enterprise account',
        'connect.personalLogin': 'Personal account',
        'connect.authentication': 'Sign-in and authorization',
        'connect.noMethod': 'No sign-in method is available for this channel.',
        'connect.authorize': 'Open authorization page',
        'connect.verify': 'Continue or check authorization',
        'connect.pending': 'Waiting for authorization',
        'connect.complete': 'Signed in',
        'connect.expired': 'Account or authorization expired',
        'connect.cancelled': 'Authorization cancelled',
        'connect.inputInvalid': 'Check the authorization form and required fields.',
        'connect.importInvalid': 'Choose a nonempty JSON object file up to 192 KiB.',
        'connect.quota': 'Account usage',
        'connect.readQuota': 'Read usage',
        'connect.quotaUnknown': 'Usage unknown',
        'connect.providerDisabled': 'Enable the provider to read usage, list models or renew an account.',
        'connect.middleware': 'Middleware status',
        'connect.middlewareEmpty': 'No middleware is installed on this device.',
        'connect.sectionError': 'Could not read data',
        'connect.actionError': 'The action did not complete',
        'connect.readCheckinError': 'Could not read the auto check-in status',
        'connect.writeCheckinError': 'Auto check-in setting was not confirmed',
        'connect.retryRead': 'Read status again',
        'connect.retryWrite': 'Retry save',
        'connect.pool': 'Co-paid pool',
        'connect.lastReading': 'Last reading',
        'connect.poolReading': 'Recent reading',
        'connect.poolReceived': 'Received at',
        'atlas.resources': 'Library and optional workspace',
        'atlas.nativePages': 'Native extension pages',
        'atlas.nativePermissionTitle': 'This session cannot view native extension pages',
        'atlas.nativePermissionHint': 'Reload a host session with access, or return to the plugin center to manage the extension.',
        'atlas.nativeUnsupportedTitle': 'Native extension pages are unavailable on this host',
        'atlas.nativeUnsupportedHint': 'This DSH version or runtime does not support the page. Return to the plugin center to inspect the extension.',
        'atlas.nativeDisabledTitle': 'Native runtime is disabled on this host',
        'atlas.nativeDisabledHint': 'Set nativeCandidate: auto in the OFM plugin configuration in DSH, then restart DSH and retry.',
        'atlas.nativeSetup': 'Show setup steps and copy configuration',
        'atlas.nativeCopy': 'Copy configuration',
        'atlas.nativeConfigSteps': 'Exit DSH and open cordis.patch.yml in the desktop profile. Add the line to config under the existing our-free-model entry and keep its other fields. Add the entry below if it is missing. If the root patch overrides this plugin, enable it in the effective entry too.',
        'atlas.catalogUnconfirmed': 'The host returned no model-source verdict',
        'atlas.catalogFailed': 'Could not refresh model sources',
        'atlas.catalogLast': 'Showing the last reading. Last successful free catalog refresh {time}.',
        'atlas.nativeRequestFailedTitle': 'Could not open the native extension page',
        'atlas.nativeRequestFailedHint': 'The host did not return a usable page. Retry, or return to the plugin center to inspect the extension.',
        'atlas.nativeRetry': 'Check again',
        'atlas.nativeSessionReload': 'Reload session',
        'atlas.nativeCode': 'Underlying status',
        'atlas.legacyPage': 'This host cannot open the extension page directly',
        'atlas.legacyPageHint': 'Manage the extension in the plugin center. Page availability depends on the extension and host capabilities.',
        'atlas.nativePageFrame': 'Extension page · {name}',
        'atlas.settings': 'Settings',
        'atlas.sponsor': 'Sponsorship',
        'atlas.license': 'Terms of use and disclaimer',
        'atlas.spaces': 'Management spaces',
        'atlas.pages': '{space} pages',
        'atlas.navigation': 'Open navigation',
        'atlas.closeNavigation': 'Collapse navigation',
        'atlas.close': 'Close',
        'atlas.skip': 'Skip to main content',
        'atlas.commands': 'Quick navigation',
        'atlas.searchLabel': 'Search pages or actions',
        'atlas.noMatch': 'No matching pages or actions',
        'atlas.clear': 'Clear search',
        'atlas.commandResults': 'Search results',
        'atlas.actions': 'Quick actions',
        'atlas.refresh': 'Sync panel',
        'atlas.copyEndpoint': 'Copy API address',
        'atlas.copyDone': 'API address copied',
        'atlas.copyFailed': 'Could not copy. Select the address on the API access page.',
        'atlas.connected': 'Connected',
        'atlas.connecting': 'Connecting to the local service',
        'atlas.connectingHint': 'Reading panel data. You can retry if the connection times out.',
        'atlas.connectionFailed': 'Could not read from the local service',
        'atlas.connectionFailedHint': 'Make sure the plugin is running, then reconnect.',
        'atlas.sessionExpired': 'Session expired',
        'atlas.sessionHint': 'Sign in to the host and reopen this panel.',
        'atlas.sessionReload': 'Check session again',
        'atlas.permissionRetry': 'Check access again',
        'atlas.checkingAccess': 'Verifying the current session…',
        'atlas.accessCheckFailed': 'The check did not complete. Make sure the local service is running and try again.',
        'atlas.stillNoPermission': 'The current session still has no access after checking again.',
        'atlas.noPermission': 'This session does not have access',
        'atlas.permissionHint': 'Open the panel with a host account that has access.',
        'atlas.unavailable': 'EAC is unavailable in this environment',
        'atlas.unavailableHint': 'Other sources in the model catalog are still available.',
        'atlas.offline': 'Offline',
        'atlas.offlineHint': 'The connection was lost. You can view the last synced data.',
        'atlas.offlineStart': 'The network is offline. Reconnect when it is available.',
        'atlas.localLost': 'Connection to the local service was lost',
        'atlas.localLostHint': 'The last synced data remains available. Start the plugin and reconnect.',
        'atlas.reconnect': 'Reconnect',
        'atlas.reconnected': 'Local service reconnected',
        'atlas.retrying': 'Reconnecting',
        'atlas.synced': 'Last synced',
        'atlas.unknown': 'Unknown',
        'atlas.models': 'Catalog models',
        'atlas.accountStatus': 'EAC authorization',
        'atlas.paused': 'Free lane paused',
        'atlas.overviewHint': 'See connection status, the model catalog, and local usage.',
        'atlas.usage': 'Recent usage',
        'atlas.localUsage': 'Local usage details',
        'atlas.channelUsage': 'Channel usage details',
        'atlas.channelUsageUnavailable': 'The channel ledger is unavailable. Local usage already received remains visible.',
        'atlas.usageRange': 'Usage period',
        'atlas.usageHint': 'Input and output tokens recorded over the last seven days.',
        'atlas.noHistory': 'No usage recorded yet',
        'atlas.noHistoryHint': 'Usage is recorded locally when you call a model through the plugin.',
        'atlas.usageFailed': 'Could not read usage',
        'atlas.usageLoading': 'Reading usage',
        'atlas.tokenUnit': "tokens",
        'atlas.tokenLabel': 'Unit: tokens',
        'atlas.noUsageDay': "No record",
        'atlas.usageDayKey': "— means no record for the day",
        'atlas.usageDateRange': "{from}–{through} · includes today",
        'atlas.usageLedgerHint': "Call a model through API access to see the usage recorded in this period.",
        'atlas.modelsEmpty': "No free models yet",
        'atlas.modelsEmptyHint': "The last request returned no free models. Refresh to check for source updates.",
        'atlas.modelsUnknown': "Could not confirm the free model list",
        'atlas.modelsReading': "Reading the free model list",
        'atlas.usageRecords': 'View usage',
        'atlas.usageRetryHint': 'The read did not complete. Try reading usage again.',
        'atlas.localAccess': 'Local access',
        'atlas.localGateway': 'Local gateway',
        'atlas.clientGuide': 'Local client setup guide',
        'atlas.connectionPath': 'View connection path',
        'atlas.returnOverview': 'Back to overview',
        'atlas.noChanges': 'No changes to save',
        'atlas.unsaved': 'Unsaved changes',
        'atlas.saving': 'Saving settings',
        'atlas.saved': 'Settings saved',
        'atlas.saveChanges': 'Save changes',
        'atlas.revert': 'Revert changes',
        'atlas.discardTitle': 'Discard unsaved settings?',
        'atlas.discardDetail': 'Your current changes will be lost if you leave.',
        'atlas.discard': 'Discard and leave',
        'atlas.positiveInteger': 'Enter a whole number greater than zero.',
        'atlas.returnList': 'Back to list',
        'atlas.inspect': 'Environment check',
        'atlas.diagnostics': 'Technical diagnostics',
        'atlas.rangeSeven': 'Last 7 days',
        'atlas.total': 'Total',
        'atlas.settingsPageHint': 'Language, appearance, and motion apply to this panel. Free-model and outbound settings are saved to the host.',
        'atlas.commandHint': '↑↓ select · Enter open · Esc close',
        'atlas.resourceHint': 'Open the resource library once the optional workspace is ready.',
        'atlas.navigationSettings': 'Panel appearance',
        'atlas.language': 'Interface language',
        'atlas.languageEnglish': 'English',
        'atlas.languageHint': 'This setting applies to the OFM panel.',
        'atlas.theme': 'Interface theme',
        'atlas.themeAuto': 'Follow host',
        'atlas.themeLight': 'Light',
        'atlas.themeDark': 'Dark',
        'atlas.motion': 'Interface transitions',
        'atlas.motionHint': 'Page and dialog changes are immediate when this is off or reduced motion is enabled.',
        'atlas.cancel': 'Cancel',
        'atlas.progressUnknown': 'Progress is not yet available',
        'atlas.downloading': 'Downloading the workspace',
        'atlas.verifying': 'Verifying the workspace',
        'atlas.installing': 'Installing the workspace',
        'atlas.installProgressHint': 'Plugin settings and usage records remain available.',
        'atlas.upgradeProgressHint': 'The existing plugin configuration remains available after the update.',
        'atlas.nativePageGone': 'Extension page is unavailable',
        'atlas.returnExtensions': 'Return to plugin center',
        'state.available': 'Available',
        'state.region-blocked': 'Region-limited',
        'state.unavailable': 'Unavailable',
        'state.throttled': 'Throttled',
        'state.unknown': 'Not probed',
        'state.listed': 'Listed · not tested',
        'roster.selectable': 'Selectable models',
        'hint.listed': 'Listed by the channel; inference has not been tested. This does not confirm chat or tool use.',
        'hint.region': 'This model is gated by egress country. Once a proxy changes your egress, the next probe moves it into the available group by itself.',
        'hint.unknown': 'Not probed yet, so it stays reachable.',
        'hint.transportUnavailable': 'The local transport is unavailable. This is not an upstream model verdict; repair the local transport and test again.',
        'hint.hidden': 'The gateway names it but refuses to route it, so it is out of the model picker. It returns by itself as soon as a probe gets through.',
        'hint.sharedBudget': 'Thinking cannot be switched off on this model, so thinking and the visible answer share one ceiling — a lower rung leaves the answer less room.',
        'tag.vision': 'Vision',
        'tag.text': 'Text only',
        'tag.thinking': 'Tunable thinking',
        'tag.thinkingShared': 'Thinking always on',
        'tag.rung': 'Default ceiling',
        'tag.rungTitle': 'What each rung actually sends: {ladder}. A rung is one ceiling shared by thinking and the answer, and it never exceeds the max output above or the per-call ceiling in settings.',
        'tag.levels': 'Thinking levels',
        'tag.levelsTitle': 'The levels this model declares itself; the selected one is sent as-is in the upstream reasoning_effort field, and a value outside the set is rejected upstream.',
        'tag.longContext': 'Long context',
        'tag.longContextTitle': 'A context window of 200K or more: fits a whole repository or a book.',
        'tag.longOutput': 'Long output',
        'tag.longOutputTitle': 'A per-call output ceiling of 64K or more: suits whole-file rewrites and long-form generation.',
        'tag.thinkingLevels': 'Multi-level thinking',
        'tag.thinkingLevelsTitle': 'Declares four or more thinking levels, so a request can trade latency for depth.',
        'tag.fast': 'Fast',
        'tag.fastTitle': 'Measured time-to-first-token and throughput are clearly better than its peers.',
        'tag.eac': 'EAC',
        'tag.eacTitle': 'Served through the EAC co-paid lane.',
        'tag.capabilities': 'Good at',
        'tag.visionTitle': 'Accepts image input.',
        'tag.thinkingTitle': 'Thinking can be toggled or tuned.',
        'effort.off': 'Off',
        'effort.minimal': 'Minimal',
        'effort.low': 'Low',
        'effort.medium': 'Medium',
        'effort.high': 'High',
        'effort.xhigh': 'Extra high',
        'effort.max': 'Max',
        'tag.context': 'Context',
        'tag.output': 'Max output',
        'tag.latency': 'First token',
        'perf.more': 'Details',
        'perf.less': 'Hide',
        'perf.rate': 'Status',
        'perf.rateTitle': 'Success rate excludes business rejections; the current unfinished hour is included.',
        'perf.barsTitle': 'Recent success-rate samples; a grey tick means no data.',
        'perf.latency': 'Latency',
        'perf.speed': 'Throughput',
        'perf.windowNote': 'Performance over the last {h} hours, from this site\u2019s own metrics.',
        'perf.latencyTrend': 'Latency trend (last 24h)',
        'perf.latencySub': 'Average token latency',
        'perf.rateTrend': 'Availability (last 24h)',
        'perf.rateSub': 'Success rate excludes business rejections; the current unfinished hour is included.',
        'perf.loading': 'Reading performance data\u2026',
        'perf.noSeries': 'This site has no hourly data for this model.',
        'tag.eacChannel': 'EAC lane · co-paid',
        'tag.new': 'NEW',
        'tag.newTitle': 'Just added: relayed to the EAC lane from OpenCode’s free tier.',
        'tag.hot': 'HOT',
        'tag.hotTitle': 'One of the most requested free models right now.',
        'tag.fast': 'Fast',
        'tag.fastTitle': 'Quick first token and high throughput — good for long or back-to-back turns.',
        'tag.kiloChannel': 'Kilo channel · free pool (prompts may be logged by the upstream provider — never send sensitive content)',
        'roster.noLane': 'The co-paid EAC models are unavailable in this composition: the host did not present a recognized desktop or web profile, so the lane is not loaded.',
        'section.models': 'Model roster',
        'section.modelsHint': 'Names and capacities come from the upstream roster and published capability tables; availability is measured from this machine.',
        'section.dash': 'Usage dashboard',
        'section.forward': 'Local forward (OpenAI compatible)',
        'section.forwardHint': 'Let other local tools reach these models through one base URL.',
        'section.egress': 'Egress outlet (subscription routing)',
        'section.egressHint': 'Send inference and probe traffic through a proxy outlet to ease per-IP rate limits.',
        'section.laneExits': 'Free-lane exits',
        'section.laneExitsHint': 'Route only the OpenCode free lane through these exits; everything else is unaffected. The free allowance is counted per exit IP, so when one is rate-limited the lane moves to the next within the same turn.',
        'laneLock.title': 'The free lane is held shut locally',
        'laneLock.quota': 'This exit answered one 429 at {since}, so the plugin is refusing free-lane requests locally until {until}.',
        'laneLock.locked': 'This exit answered one client-gate refusal (403) at {since}, so the plugin keeps refusing locally until the exit changes or you release it.',
        'laneLock.stale': 'The upstream may well have recovered already. That verdict describes one moment; releasing sends the next turn upstream for real, and if the wall is still there it re-locks immediately at no quota cost.',
        'laneLock.release': 'Release the lane lock',
        'laneLock.releasing': 'Releasing…',
        'laneLock.released': 'Released. The next request goes upstream for real.',
        'laneLock.failed': 'Release failed: {message}',
        'laneLock.hint': 'This layer is the plugin\'s own protection, not an error the upstream returned. It exists so a real wall costs one timed-out turn instead of every turn.',
        'laneExits.list': 'Exit addresses (one per line)',
        'laneExits.placeholder': 'http://127.0.0.1:7890\nsocks5://127.0.0.1:1080\nhttp://127.0.0.1:7891#pool',
        'laneExits.hint': 'Accepts http / https / socks5 / socks5h. Add #pool (or the pool+ prefix) to mark a rotating pool endpoint: every connection exits from a different IP, so it is never cooled. Leave empty to fall back to the global outlet, then the system HTTP(S)_PROXY, then direct.',
        'laneExits.maxTries': 'Exits to try per turn',
        'laneExits.maxTriesHint': '1–8. Another exit is only tried when one is rate-limited (429) or its IP is flagged for abuse (403) — a request-level failure does not spend the rest of the pool.',
        'laneExits.apply': 'Apply exits',
        'laneExits.none': 'No dedicated exit configured',
        'laneExits.status': 'Status',
        'laneExits.ok': 'available',
        'laneExits.cooling': 'cooling down ({seconds}s)',
        'laneExits.pool': 'rotating pool',
        'laneExits.test': 'Test',
        'laneExits.testing': 'testing…',
        'laneExits.testOk': 'Exit IP: {ip}',
        'laneExits.testFail': 'Test failed: {message}',
        'laneExits.clear': 'Clear cooldowns',
        'laneExits.cleared': 'Cleared the cooldown on {count} exit(s)',
        'laneExits.never': 'An address is treated as a credential: it lives in this machine\'s settings only, the panel never echoes a saved value, and a change means pasting the whole list again.',
        'egress.enabled': 'Enable outlet',
        'egress.modeSubscription': 'Subscription mode (local mihomo picks the fastest node)',
        'egress.url': 'Subscription / proxy URL',
        'egress.urlNew': 'Replace the address',
        'egress.urlPlaceholder': 'Paste a new subscription / proxy URL (leave empty to keep the current one)',
        'egress.urlNone': 'not set',
        'egress.urlClear': 'Clear',
        'egress.urlClearWarn': 'Clear the stored subscription / proxy address and turn the outlet off',
        'egress.mihomoPath': 'mihomo path',
        'egress.mihomoHint': 'Leave empty in subscription mode to auto-locate a local mihomo (e.g. Clash Verge).',
        'egress.subscriptionInterval': 'Subscription refresh interval (seconds)',
        'egress.subscriptionIntervalHint': '60–604800 seconds; default 86400 (24 hours). Node health checks keep their own interval.',
        'egress.apply': 'Apply',
        'egress.active': 'Outlet active',
        'egress.inactive': 'Not enabled',
        'egress.outlet': 'Current outlet',
        'egress.node': 'Best node',
        'egress.latency': 'opencode access',
        'egress.measuring': 'measuring…',
        'egress.direct': 'While off, requests go direct; the address is treated as a credential — kept in this machine\'s settings only, never sent down with the regular API payloads, readable only through the reveal button, masked here by default.',
        'egress.error': 'The outlet failed to start: {message}',
        'section.prefs': 'Plugin settings',
        'section.prefsHint': 'Changes take full effect on the next load.',
        'pool.level': 'Load level',
        'pool.levelRecent': 'Recent reading level',
        'pool.levelLast': 'Last reading level',
        'pool.levelOk': 'Healthy',
        'pool.levelBusy': 'Busy',
        'pool.levelOver': 'Overloaded',
        'pool.capacity': 'Pool capacity',
        'pool.reach': 'Capacity in use',
        'pool.formula': '{stars} stars × 1.5',
        'pool.configured': 'configured count',
        'pool.active': '24h active',
        'pool.live': 'in flight',
        'pool.unavailable': 'Pool data unavailable · {reason}',
        'pool.reasonNoLane': 'no co-paid lane in this composition',
        'pool.reasonGateway': 'gateway answered an error',
        'pool.reasonMalformed': 'gateway data malformed',
        'pool.reasonUnreachable': 'gateway unreachable',
        'pool.reasonUnknown': 'unknown cause',
        'pool.capacityUnknown': 'star data unavailable',
        'section.eac': 'EAC lane authorization',
        'section.eacHint': 'EAC (co-paid) models need a GitHub login and a star; the free lane is unaffected.',
        'eac.pillOk': 'authorized',
        'eac.pillLocked': 'not authorized',
        'eac.starAction': "Star the repository",
        'eac.pillRequired': 'enforced',
        'eac.pillCompat': 'grace period',
        'eac.pillUnknown': 'authorization policy unverified',
        'eac.pollFailed': 'Could not collect authorization ({reason}); retrying automatically. No new sign-in is needed.',
        'eac.saveFailed': 'Authorization completed, but this machine could not save it. Check DSH_HOME permissions; collection will retry automatically.',
        'eac.cancel': 'Cancel this sign-in',
        'eac.cancelled': 'Sign-in cancelled',
        'eac.cancelFailed': 'Could not confirm cancellation. Please try again.',
        'eac.pillUnverified': 'Temporarily unable to verify',
        'eac.stateLoading': 'Reading authorization status…',
        'eac.stateFailedTitle': 'Could not read EAC authorization status',
        'eac.stateFailedDetail': 'The local service did not return a status. Check the connection and try again.',
        'eac.retryStatus': 'Read status again',
        'eac.stateUnknown': 'EAC authorization status unknown',
        'eac.stateUnknownDetail': 'The status is not confirmed yet. Read it again before continuing.',
        'eac.stateUnavailable': 'Host unavailable',
        'eac.startFailedTitle': 'Could not start GitHub authorization',
        'eac.startFailedNext': 'Check the network or local service and retry; expand technical details if it still fails.',
        'eac.diagnostics': 'Technical details',
        'eac.reasonEndpointMissing': 'The authorization service has no login endpoint',
        'eac.reasonDenied': 'The authorization service refused this request',
        'eac.reasonGateway': 'The authorization service returned abnormal status {code}',
        'eac.reasonUnreachable': 'Could not reach the authorization service',
        'eac.reasonMalformed': 'The authorization service returned an unrecognized result',
        'eac.reasonNotWritable': 'Could not save the local sign-in record',
        'eac.reasonNoLane': 'This composition provides no EAC lane',
        'eac.reasonBadLink': 'The authorization link is invalid or expired',
        'eac.reasonTimeout': 'The authorization service timed out',
        'eac.reasonCancelled': 'The sign-in request was cancelled',
        'eac.reasonUnknown': 'The authorization service is temporarily unavailable',
        'eac.intro': 'EAC turns are checked server-side: sign in with GitHub and star {repo} to unlock them. The browser does the work — nothing to paste — and removing the star revokes access automatically.',
        'eac.login': 'Sign in with GitHub',
        'eac.starting': 'Opening the browser…',
        'eac.waiting': 'Finish authorizing in the browser. This page confirms automatically.',
        'eac.copy': 'Copy link',
        'eac.copied': 'Copied',
        'eac.done': 'Authorized as @{login} — EAC models are unlocked.',
        'eac.needStar': 'Signed in as @{login}. Model access is still blocked. Star the repository, then select "I starred it, check again".',
        'eac.checkAfterStar': 'I starred it, check again',
        'eac.expired': 'This login attempt timed out; please start again.',
        'eac.sessionExpired': 'The login link is no longer valid (the server does not know it) — please start the GitHub login again.',
        'eac.openManually': 'The browser did not open automatically. Open the authorization page to continue.',
        'eac.loggedIn': 'Authorized: @{login} · last checked {when}',
        'eac.recheck': 'Check again',
        'eac.logout': 'Sign out',
        'eac.noLane': 'The EAC co-paid lane is not unlocked in this composition, so GitHub authorization is unavailable.',
        'eac.lockedTitle': 'Needs GitHub authorization and a star',
        'eac.lockedNote': 'Sign in and star the repository from the EAC authorization section on this page.',
        'eac.modelEmpty': 'No co-paid models',
        'heat.title': 'Token heatmap',
        'heat.legend': 'Less',
        'heat.legendMore': 'More',
        'heat.empty': 'No usage yet. Have one conversation and come back.',
        'curve.title': 'Cumulative tokens',
        'curve.tokens': 'Tokens',
        'curve.requests': 'Requests',
        'curve.total': 'Total',
        'stat.output': 'Output tokens',
        'stat.reasoning': 'Reasoning tokens',
        'col.reason': 'reason',
        'col.output': 'output',
        'last.title': 'Last turn',
        'last.justNow': 'just now',
        'last.minAgo': '{n} min ago',
        'last.hourAgo': '{n} h ago',
        'last.dayAgo': '{n} d ago',
        'last.input': 'input',
        'last.originChat': 'chat',
        'last.originHarness': 'desktop',
        'last.originForward': 'forward',
        'last.originBench': 'bench',
        'speed.title': 'Speed',
        'speed.tps': 'Output speed',
        'speed.ttft': 'First frame',
        'speed.model': 'Model',
        'speed.calls': 'Upstream requests',
        'speed.failed': 'Request failures',
        'speed.turns': 'Conversation turns',
        'speed.turnFailed': 'Turn failures',
        'speed.recovered': 'Recovered',
        'speed.estimated': 'Pre-upgrade history is estimated from upstream requests; turns are exact after upgrade.',
        'speed.scope': 'Requests, turns and tokens are lifetime totals; speed and first frame use the last 40 calls, the heatmap is daily.',
        'speed.none': 'No samples yet',
        'speed.note': 'Output speed covers the {n}/{total} calls it could measure: tokens never streamed out are left out of the numerator, and windows too short to time are dropped.',
        'unit.tokPerSec': 'tok/s',
        'unit.ms': 'ms',
        'forward.enabled': 'Enable the forward port',
        'forward.host': 'Bind address',
        'forward.port': 'Port',
        'forward.apply': 'Apply',
        'settings.failed': 'Settings not saved',
        'forward.running': 'Listening',
        'forward.stopped': 'Off',
        'forward.baseUrl': 'Base URL',
        'forward.key': 'API key',
        'forward.show': 'Show',
        'forward.hide': 'Hide',
        'forward.rotate': 'Regenerate',
        'forward.rotateWarn': 'Regenerating invalidates the old key for every tool using it.',
        'forward.copy': 'Copy',
        'forward.copied': 'Copied',
        'forward.example': 'Example',
        'forward.error': 'Could not start: {message}',
        'forward.notice': 'Port notice: {message}',
        'forward.lanTitle': 'Network access',
        'forward.lanHint': 'Let other devices on the same network use this forward port too. Off by default; the relay demands a key of its own.',
        'forward.lanEnabled': 'Allow network access',
        'forward.lanPort': 'Network port',
        'forward.lanAuto': '0 = pick one automatically',
        'forward.lanApply': 'Apply network settings',
        'forward.lanRunning': 'Network relay listening',
        'forward.lanStopped': 'Network relay off',
        'forward.lanError': 'Could not start the network relay: {message}',
        'forward.lanKey': 'Network key',
        'forward.lanRotateWarn': 'Regenerating makes every device on the network switch keys; tools on this machine are unaffected.',
        'forward.lanWarn': 'While this is on, anyone who can reach this machine can spend its free quota with that key. Enable it only on a network you trust, and narrow the sources with a firewall if you can.',
        'forward.lanUrl': 'Network URL',
        'forward.lanNoAddress': 'No network IPv4 address was detected',
        'forward.lanAlso': 'Also reachable at {list}',
        'pref.enabled': 'Enable free models',
        'pref.exposeRegion': 'Show region-limited models',
        'pref.hideFreeModels': 'Hide anonymous and Kilo free models',
        'pref.hideEacModels': 'Hide EAC models',
        'visibility.showModel': 'Show in model picker',
        'visibility.hidden': 'Hidden',
        'visibility.unlisted': 'Unlisted models',
        'visibility.groupHidden': 'This group is hidden. Turn off the group switch above first.',
        'visibility.hint': 'Hiding affects the model picker and gateway listing only. Existing sessions keep working; restore visibility here.',
        'visibility.policyTitle': 'Bulk visibility',
        'visibility.policySummary': '{hidden} lane(s) hidden; allowlist mode advertises only selected models.',
        'visibility.blocklist': 'Show everything except hidden items',
        'visibility.allowlist': 'Show only selected models',
        'visibility.allowlistConfirm': 'Use the {n} currently visible models as the allowlist? New discoveries stay hidden until you select them on a card.',
        'visibility.allowlistOn': 'Allowlist enabled: the {n} models currently visible become the initial allowlist.',
        'visibility.allowlistLimit': 'The current directory exceeds 1000 entries, so a complete allowlist cannot be created safely. Hide lanes first to reduce the scope.',
        'visibility.onlyLane': 'Only this lane',
        'visibility.onlyLaneConfirm': 'Show only the {n} models in “{lane}” and hide the other lanes? Exact hidden items stay hidden.',
        'visibility.hideLane': 'Hide this lane',
        'visibility.showLane': 'Show this lane',
        'visibility.laneHidden': 'Hidden by lane',
        'visibility.notSelected': 'Not on the allowlist',
        'visibility.selectedBlocked': 'Selected for the allowlist, but still blocked by an exact or group rule.',
        'visibility.lane.free': 'Anonymous free',
        'visibility.lane.kilo': 'Kilo',
        'visibility.lane.eac': 'EAC',
        'visibility.lane.aggregate': 'Aggregate',
        'visibility.lane.subscription': 'Subscriptions',
        'visibility.lane.combo': 'Chains',
        'visibility.lane.account': 'Channel accounts',
        'visibility.lane.extension': 'Extensions',
        'effect.live': 'Live',
        'effect.live.hint': 'Saving immediately refreshes the model directory and selector.',
        'effect.nextRequest': 'Next request',
        'effect.nextRequest.hint': 'The next inference or probe uses the new value; in-flight requests keep the old one.',
        'effect.nextCycle': 'Next cycle',
        'effect.nextCycle.hint': 'The existing timer reads the new value on its next run.',
        'effect.reconnect': 'Reconnect',
        'effect.reconnect.hint': 'Saving rebuilds the listener; connected clients may need to reconnect.',
        'effect.nextConnection': 'New connections',
        'effect.nextConnection.hint': 'New connections use the new route; established streams are not moved.',
        'effect.futureAction': 'Future actions',
        'effect.futureAction.hint': 'Affects later installs, checks or automatic work; already-running content is unchanged.',
        'effect.hostDefined': 'Host-defined',
        'effect.hostDefined.hint': 'The host reports whether an update can hot reload or requires a restart; follow the current notice.',
        'routing.capacity': 'Chain capability intersection',
        'routing.capacityUnavailable': 'Cannot load chain capacities right now. Please retry.',
        'pref.interval': 'Auto-refresh interval (minutes)',
        'pref.maxTokens': 'Output ceiling per call (tokens)',
        'pref.egress': 'Current egress',
        'pref.probedAt': 'Last probe',
        'pref.measuredAt': 'Last measurement',
        'bench.run': 'Run once',
        'bench.running': 'Measuring…',
        'bench.notSaved': 'The result could not be saved. Check the data directory; it may be lost after refresh.',
        'bench.result': 'Text response passed · first frame {ttft}ms · {tps} tok/s · {reasoning} reasoning tokens',
        'bench.failed': 'The benchmark did not finish',
        'bench.diagnostic': 'Technical details',
        'bench.reason.bun': 'Bun is not installed, so the benchmark cannot run.',
        'bench.reason.network': "Cannot reach the upstream service. Check this machine's network or proxy settings.",
        'bench.reason.timeout': 'The benchmark timed out. Try again later.',
        'bench.reason.model': 'The model is missing or retired. Refresh the roster and retry.',
        'bench.reason.rate': 'The upstream is rate limiting requests. Try again later.',
        'bench.reason.generic': 'The benchmark failed. Try again later.',
        'ann.preamble': 'Preamble',
        'ann.models': 'Model roster',
        'ann.newlane': 'New models',
        'ann.steps': 'How to use',
        'ann.features': 'What it does',
        'ann.later': 'Later',
        'ann.page': 'Page {n} of {total}',
        'ann.openSettings': 'Open settings',
        'disclaimer.version': 'Disclaimer v{n}',
        'disclaimer.saving': 'Saving…',
        'disclaimer.reopen': 'Read the full text',
        'ann.p1': 'No credentials: install and use it — no sign-up, no API key to paste.',
        'ann.p2': 'The roster follows upstream: models, context lengths and capabilities are re-fetched on every refresh.',
        'ann.p3': 'Honest capability claims: anything a probe cannot confirm stays hidden, and each effort level is a real output budget.',
        'ann.n1': 'Two new models are live on the EAC lane, relayed from OpenCode’s free tier: DeepSeek V4.1 Flash Free and GLM 5.3 Flash Free.',
        'ann.n2': 'They lead the EAC models page, marked with a red NEW / HOT badge and a “Fast” tag.',
        'ann.n3': 'Both expose real thinking levels (Low / High / Max), and DeepSeek can also switch thinking off; the level goes to the upstream as-is, not as a prompt hint.',
        'ann.s1': 'Pick any model under the “Our Free Model” group in the composer’s model selector.',
        'ann.s2': 'For harder reasoning, open the Effort menu — it sends a real budget, not a prompt hint.',
        'ann.s3': 'To serve other local tools: Settings → Local forward → enable, then copy the base URL and key.',
        'ann.s4': 'Region-limited models reclassify themselves once your network egress changes.',
        'ann.f1': 'Model roster: availability, context length, vision, tunable thinking.',
        'ann.f2': 'Token heatmap and cumulative curve, per total or per model.',
        'ann.f3': 'Per-call samples of output speed (tok/s) and time to first token.',
        'ann.f4': 'OpenAI-compatible forward port with a generated API key.',
        'ann.f5': 'Everything stays on this machine — no telemetry.',
        'ann.updates': 'News & upgrades',
        'ann.u1': 'Announcement center: pushes from the repository owner arrive live, with rich (HTML) layout.',
        'ann.u2': 'OS notifications: once enabled, new announcements and plugin updates raise system-level toasts.',
        'ann.u3': 'In-app upgrades: self-managed installs can update from settings; host-managed installs use their original installation method.',
        'ann.u4': 'Self-managed installs can use in-app upgrades and hot reload. For host-managed installs, update through the original installation method and reload as instructed by the host.',
        'section.news': 'Announcement center',
        'section.newsHint': 'Published by the repository owner; this page receives them live.',
        'section.upgrade': 'Plugin upgrade',
        'section.upgradeHint': 'Update according to the installation source; host-managed installs use their original installation method.',
        'upgrade.managed': 'This installation is managed by the host that installed it. Update through the original installation method; in-plugin checks, upgrades and hot reload are unavailable.',
        'news.unread': '{n} unread',
        'news.allRead': 'Mark all read',
        'news.markRead': 'Mark read',
        'news.refresh': 'Check for new announcements',
        'news.refreshing': 'Checking…',
        'news.empty': 'No announcements yet. Anything the owner pushes will appear here.',
        'news.emptyHint': 'Announcements support rich layout and are published by editing the plugin repository.',
        'news.osEnable': 'Enable OS notifications',
        'news.osOn': 'OS notifications on',
        'news.osOff': 'OS notifications off',
        'news.osDenied': 'Notification permission was denied; restore it in your system or browser settings.',
        'news.link': 'Read more',
        'news.urgentTitle': 'Important announcement',
        'news.holdHint': 'Read on — this dialog can close in {s}s',
        'news.gotIt': 'Got it',
        'news.expand': 'Show announcements',
        'news.collapse': 'Hide announcements',
        'news.fetchFailed': 'Announcements could not be read',
        'news.loading': 'Reading announcements',
        'news.cacheFailed': 'The check failed; the previous result is still available',
        'news.refreshFailed': 'Could not check for new announcements',
        'news.cacheHint': 'This is the last successful result. You can check again.',
        'news.errorHint': 'There is no saved result. Check the connection and try again.',
        'news.ackFailed': 'Could not mark as read. Try again.',
        'news.unchecked': 'Announcements not checked yet',
        'news.uncheckedHint': 'Choose “Check for new announcements” to fetch the latest.',
        'news.checkedAt': 'Last successful check',
        'level.info': 'Notice',
        'level.update': 'Update',
        'level.warn': 'Heads-up',
        'level.urgent': 'Urgent',
        'upgrade.current': 'Running',
        'upgrade.installed': 'On disk',
        'upgrade.mismatch': 'The running and on-disk versions differ. Check the installation before reloading or restarting.',
        'upgrade.restartHint': 'This host cannot safely hot-reload the plugin. Updates are installed safely and take effect after restarting the host application.',
        'upgrade.restart': 'Upgraded to {version}. The files are installed safely; restart the host application to activate them.',
        'upgrade.recovery': 'The last upgrade was not fully restored. Close the app, restore the installation from the retained backup, restart, then check for updates.',
        'upgrade.backup': 'Recovery backup',
        'upgrade.latest': 'Latest',
        'upgrade.checkedAt': 'Last check',
        'upgrade.never': 'never',
        'upgrade.check': 'Check for updates',
        'upgrade.star': 'Star on GitHub',
        'upgrade.checking': 'Checking…',
        'upgrade.upToDate': 'Up to date',
        'upgrade.release': "Plugin releases",
        'upgrade.readFailed': 'Cannot read update status',
        'upgrade.managedTitle': "Updates managed by the host",
        'upgrade.targetVersion': "Target version {version}",
        'upgrade.development': "Development hot reload",
        'upgrade.available': 'Upgrade to {version} available',
        'upgrade.apply': 'Upgrade now',
        'upgrade.applying': 'Upgrading…',
        'upgrade.phase.download': 'Downloading the new version…',
        'upgrade.phase.install': 'Installing files…',
        'upgrade.phase.reload': 'Hot-reloading…',
        'upgrade.done': 'Upgraded to {version}; the plugin hot-reloaded into place.',
        'upgrade.doneRefresh': 'Upgraded to {version}. Reload the page to load the new UI.',
        'upgrade.failed': 'Upgrade failed: {message}',
        'upgrade.history': 'Last upgrade',
        'upgrade.from': 'from {from}',
        'upgrade.notes': 'Release notes',
        'upgrade.auto': 'Auto-check: every {n} h',
        'upgrade.autoOff': 'Auto-check off',
        'reload.now': 'Hot-reload plugin',
        'reload.reloading': 'Reloading…',
        'reload.done': 'Plugin hot-reloaded (#{n}).',
        'reload.refresh': 'Reload page',
        'reload.auto': 'Hot-reload on file change',
        'toast.annTitle': 'New announcement',
        'toast.updateTitle': 'Plugin update available',
        'toast.updateBody': 'Version {latest} is out (installed {current}). Upgrade from the settings page.',
        'nav.tab.free': 'Free models',
        'nav.tab.eac': 'EAC models',
        'nav.tab.channels': 'Account channels',
        'nav.tab.picks': 'Picks',
        'star.cta': 'Star',
        'star.title': 'Star this repository on GitHub',
        'picks.title': 'Recommended projects',
        'picks.sub': 'A set of open-source projects by the same author: bringing the agent to a native desktop, keeping hundreds of plugins working together, and keeping video and design work on this machine. If they are useful, a star is the thanks they understand.',
        'picks.foot': 'A star is the only payslip an open-source project gets — it decides how much more time the author can spend. Every project here is free, open source and ad-free; one click is the most concrete support there is.',
        'nav.tab.feedback': 'Feedback',
        'fb.title': 'Feedback & wishes',
        'fb.sub': 'Report a problem, or tell us what you want to see',
        'fb.disabledTitle': 'Feedback is not enabled in this build',
        'fb.disabledHint': 'This build has feedback submission turned off. The page will not request GitHub authorization or send anything; use the project repository issues to report a problem.',
        'fb.signIn': 'Sign in with GitHub',
        'fb.signOut': 'Sign out {login}',
        'fb.gateTitle': 'Sign in to submit',
        'fb.gateBody': 'Signing in only tells us who a report came from, so we can come back to you once it is fixed. It asks for your public GitHub identity only — no repository permissions, and nothing is posted to a public issue list.',
        'fb.code': 'Enter this code on the GitHub page',
        'fb.openVerify': 'Open github.com/login/device',
        'fb.waiting': 'Waiting for authorization…',
        'fb.opened': 'The GitHub page is open. Enter the code above, then come back here.',
        'fb.signedIn': 'Signed in to GitHub — you can submit now.',
        'fb.signedOut': 'Signed out of feedback.',
        'fb.kind.bug': 'Report a problem',
        'fb.kind.wish': 'Feature wish',
        'fb.titleField': 'Title',
        'fb.titlePlaceholderBug': 'One line on what went wrong',
        'fb.titlePlaceholderWish': 'One line on what you would like to have',
        'fb.detailField': 'Details',
        'fb.detailPlaceholderBug': 'Steps to reproduce, what you expected, what actually happened. Paste the error text if you have it.',
        'fb.detailPlaceholderWish': 'What you do today, where it breaks down, and how you would like this to work.',
        'fb.submit': 'Submit',
        'fb.sent': 'Submitted, reference {id}',
        'fb.submitted': 'Feedback submitted — thank you.',
        'fb.expired': 'The code expired. Please start the sign-in again.',
        'fb.denied': 'GitHub authorization was not completed.',
        'fb.stale': 'Your feedback sign-in has lapsed. Sign in with GitHub again to resubmit — your text is still here.',
        'fb.version': 'Version',
        'fb.note': 'A submission carries your plugin version and operating system so the report can be placed. Nothing else is read from this machine.',
        'picks.stars': 'Stars',
        'picks.forks': 'Forks',
        'picks.fork': 'Fork',
        'picks.totalStars': '{n} stars across {c} projects',
        'picks.updated': 'Last push',
        'picks.stale': 'cached',
        'picks.liveFailed': 'GitHub numbers are unreachable right now; they will fill in later — the links below are unaffected.',
        'picks.getDesktop': 'Download',
        'picks.getPack': 'Install guide',
        'picks.getDesign': 'Install guide',
        'picks.star': 'Star it',
        'picks.starHint': 'Open GitHub and star',
        'picks.desktop.badge': 'Desktop workbench',
        'picks.desktop.tagline': 'Agent capability, organized into a desktop that actually works.',
        'picks.desktop.body': 'An open-source desktop workbench built on DeepSeek Harness: a Tauri native window with Node bundled in, so a double-click lands you in the work. Project files, session changes, a plugin catalog and a skin market in one place — with installers for Windows, Linux and macOS.',
        'picks.desktop.tag1': 'Tauri native window',
        'picks.desktop.tag2': 'Bundled runtime',
        'picks.desktop.tag3': 'File changes & revert',
        'picks.desktop.tag4': 'Plugin market & skins',
        'picks.pack.badge': 'Plugin suite',
        'picks.pack.tagline': 'Embracing all creation: hundreds of DSH plugins, living together.',
        'picks.pack.body': 'A catalog, batch install, update and removal manager for DSH Desktop, carrying 72 baseline sub-plugins, skin previews and prompt sets; a pinned digest manifest verifies every byte, so an install is complete and trustworthy.',
        'picks.pack.tag1': '72 baseline plugins',
        'picks.pack.tag2': 'Batch install / update',
        'picks.pack.tag3': 'Skin previews',
        'picks.pack.tag4': 'Digest verification',
        'picks.design.badge': 'Design workbench',
        'picks.design.tagline': 'Finish video and design work locally, without handing your footage to anyone.',
        'picks.design.body': 'A local video-production and design plugin for DeepSeek Harness: multi-track editing, templates and a design system, a native preview canvas, and exports that are real files. The whole pipeline runs on this machine, so footage and projects stay on your own disk.',
        'picks.design.tag1': 'Multi-track editing',
        'picks.design.tag2': 'Templates & design system',
        'picks.design.tag3': 'Native preview canvas',
        'picks.design.tag4': 'Real file export',
        'free.title': 'Free models',
        'free.sub': 'Anonymous free and Kilo models share this pool. Water shows the selectable share; measured availability is shown separately.',
        'nav.tab.extensions': 'Plugin center',
        'ext.search': 'Search extensions',
        'ext.all': 'All',
        'ext.title': 'OFM channel extensions',
        'ext.bunMissing': 'Bun not installed',
        'ext.changelog': "What's new",
        'ext.viewSource': 'View source',
        'ext.indexFresh': 'Signed index generated {at}',
        'ext.bunHint': 'OpenCode free-lane inference needs a local Bun. Install Bun (bun.sh or npm i -g bun) and restart, or point OUR_FREE_MODEL_BUN at its executable.',
        'ext.sub': 'A marketplace for channel and enhancement modules: signed index, sandboxed runs, decoupled from the core — install a channel and its models appear on the free page.',
        'ext.tabDiscover': 'Discover',
        'ext.tabInstalled': 'Installed',
        'ext.tabSecurity': 'Safety',
        'ext.install': 'Install',
        'ext.installing': 'Installing…',
        'ext.updating': 'Updating…',
        'ext.marketModelFilter': 'Model Filter',
        'ext.marketModelFilterSummary': 'Filter the catalog by keywords in model names or IDs.',
        'ext.marketOutputCleanerSummary': 'Remove ANSI control characters from tool output.',
        'ext.marketSearchSummary': 'Search the web and news, and retrieve page content.',
        'ext.marketNoSummary': 'No description is available. See details for permissions.',
        'ext.marketMaintainers': 'OFM Extensions maintainers',
        'ext.installReadFailure': 'Installation did not complete. Try again.',
        'ext.installVerifyFailure': 'Package integrity verification failed. Refresh the index and try again.',
        'ext.installNetworkFailure': 'The package could not be downloaded. Check your connection and try again.',
        'ext.uninstalled': 'Not installed',
        'ext.management': 'Manage',
        'ext.installed': 'Installed',
        'ext.update': 'Update',
        'ext.updateAvailable': 'Update ready',
        'ext.enable': 'Enable',
        'ext.disable': 'Disable',
        'ext.uninstall': 'Uninstall',
        'ext.channel': 'Channel',
        'ext.enhancement': 'Enhancement',
        'ext.verified': 'Signed',
        'ext.verifiedTitle': 'This extension comes from the Ed25519-signed index',
        'ext.refresh': 'Refresh index',
        'ext.empty': 'The extension index is unavailable',
        'ext.indexHint': 'Refresh the index to check again.',
        'ext.indexSignature': 'Index signature verification failed',
        'ext.indexUnconfirmed': 'Index verification could not be confirmed',
        'ext.indexCached': 'Showing the previously cached index.',
        'ext.indexBundled': 'Showing the index shipped with the plugin.',
        'ext.failed': 'The action failed',
        'ext.security': 'The safety model',
        'ext.securityBody': 'Extensions are executable code — install only what this signed index carries. An install verifies the Ed25519 signature and the SHA-256 digest and runs a static scan (node:*, process, eval, dynamic import and minified bundles are refused); the code runs inside a Worker VM sandbox whose only import is the controlled ofm:sdk; the network is limited to the domains the manifest declares, secrets go in and never come out, and every hook has a timeout breaker.',
        'ext.securityBody2': "These defenses target accidents and carelessness, not a determined author — the real gates are the signature, human review, and this index's commit history. Report anything suspicious through SECURITY.md in the ofm-extensions repository.",
        'ext.openRepo': 'Open the ofm-extensions repository',
        'ext.detail': 'Details',
        'ext.confirmRemove': 'Uninstall {name}? Its configuration and secrets are removed too.',
        'ext.notRunning': 'Not running',
        'ext.count': '{n} extensions in the index',
        'ext.discoverEmpty': 'No matching extensions',
        'ext.discoverEmptyHint': "No extensions match the current search or filters.",
        'ext.marketEmpty': "No extensions in the market yet",
        'ext.marketEmptyHint': "The extension index loaded successfully. Nothing is published in this index yet.",
        'ext.marketError': "Could not read the extension center",
        'ext.marketErrorHint': "Retry loading the extension center. Installed extensions stay in place.",
        'ext.installedEmpty': 'Nothing installed yet — pick something on the Discover tab.',
        'ext.permissions': 'Permissions',
        'ext.permNetwork': 'Network: {n} declared host(s)',
        'ext.permSecrets': 'Secrets: {n} (write-only)',
        'ext.openHomepage': 'Open homepage',
        'ext.secretPlaceholder': 'Type to save; only the last 4 are shown',
        'ext.close': 'Close',
        'ext.sort': 'Sort',
        'ext.sortCurated': 'Curated',
        'ext.sortNewest': 'Newest',
        'ext.sortName': 'Name',
        'ext.searchHint': 'Press / to search',
        'ext.clearSearch': 'Clear filters',
        'ext.updateAll': 'Update all',
        'ext.updateProgress': 'Updating {i}/{n}',
        'ext.updateCount': '{n} update(s) ready',
        'ext.modelCount': '{n} models',
        'ext.requiresHost': 'needs host ≥ {v}',
        'ext.selfTest': 'Self-test',
        'ext.selfTestOk': 'Self-test passed',
        'ext.selfTestFail': 'Self-test failed',
        'ext.replaces': 'takes over the built-in {name} lane',
        'ext.filterTag': 'Tag',
        'ext.hooks': 'Hooks',
        'ext.type': 'Type',
        'ext.license': 'License',
        'ext.published': 'Published',
        'ext.models': 'Models',
        'ext.repository': 'Repository',
        'ext.openRepository': 'Open repository',
        'ext.storage': 'Local storage',
        'ext.storageOn': 'May read and write a local storage file',
        'ext.storageOff': 'Reads and writes no local files',
        'ext.originEmpty': 'No network access',
        'ext.notInstalledHint': 'Not installed yet — details are for reference.',
        'ext.autoUpdate': 'Auto-update',
        'ext.autoUpdateHint': 'On each registry refresh, install enabled updates that have cleared the observation window; a new version soaks {h} hours before it auto-installs, blunting supply-chain attacks.',
        'ext.source': 'Index source',
        'ext.sourceBundled': 'bundled snapshot',
        'ext.soakReady': 'Cleared the observation window — update now',
        'ext.soakWaiting': 'About {h}h left in the observation window (new versions soak before auto-install, blunting supply-chain attacks); manual update is always available',
        'ext.auditTitle': 'Recent actions',
        'ext.auditEmpty': 'Nothing yet.',
        'ext.auditInstall': 'Install',
        'ext.auditInstallLocal': 'Local install',
        'ext.auditUninstall': 'Uninstall',
        'ext.auditEnabled': 'Enable/disable',
        'ext.auditConfig': 'Config',
        'ext.auditSecret': 'Secret',
        'ext.auditAutoUpdate': 'Auto-update',
        'ext.auditRegistry': 'Refresh index',
        'ext.exportShelf': 'Export list',
        'ext.importShelf': 'Import list',
        'ext.exportDone': 'Extension list exported (JSON, no secrets)',
        'ext.importDone': 'Restored {ok} extension(s){fail}',
        'ext.importFail': ', {n} failed (delisted or incompatible)',
        'ext.importInvalid': 'The file is not valid JSON, or carries no installable extensions',
        'ext.shelfTitle': 'Migration: the list carries ids, versions, toggles and config — never secrets',
        'sponsor.bannerTag': 'Relay',
        'sponsor.bannerTitle': 'Beichen API relay',
        'sponsor.bannerDescription': 'OFM’s official relay partner provides stable, open and cost-effective model API access. Claude, ChatGPT, Grok, Gemini, GLM, Kimi and DeepSeek are supported for one consistent setup in Codex, Gemini CLI, Claude Code and other developer tools. Invite others to receive 10% cashback.',
        'sponsor.bannerCta': 'View now',
        'free.tankLabel': 'Selectable free-pool models',
        'free.tankNote': 'Water = unblocked candidates / total ({selectable}/{total}); untested models remain candidates, not verified successes.',
        'free.tankEmpty': 'No models have been discovered in this free pool.',
        'free.statHint': 'Showing {total} anonymous free and Kilo models: {known} probed and {unknown} not probed. Not probed does not mean unavailable.',
        'free.sources': 'Anonymous free {anonymous} · Kilo {kilo}',
        'eac.title': 'EAC models',
        'eac.sub': 'The desktop co-paid lane: unlocked by a GitHub login plus a star, independent of the free lane.',
        'eac.tankLabel': 'Co-paid pool pressure',
        'chan.title': 'EAC router',
        'chan.sub': 'Connect, import, or back up local account channels; sign-in state and balances stay on this machine.',
        'chan.backup.title': 'Account backup',
        'chan.backup.export': 'Export account backup',
        'chan.backup.import': 'Import account backup',
        'chan.backup.note': 'The backup JSON contains plaintext sign-in credentials and can migrate accounts, model switches and credit lock settings. Keep it in a trusted location; do not upload, share or commit it to a repository. Maximum file size: 8 MiB.',
        'chan.backup.confirm': 'Import replaces the current channel accounts, model switches and any credit lock settings in the backup; it does not merge them. Only import a trusted backup, which contains plaintext sign-in credentials. Continue?',
        'chan.backup.tooBig': 'The backup exceeds 8 MiB. No backup was imported or exported.',
        'chan.backup.invalidJson': 'Unable to read the backup JSON. Check the file contents and format.',
        'chan.backup.exportFailed': 'Account backup export failed. Check the channel connection and try again.',
        'chan.backup.importFailed': 'Account backup import failed. Check the backup format, version and channel connection, then try again.',
        'chan.backup.oldHost': 'This host cannot import safely. Update the OFM plugin to import. Export is available.',
        'chan.backup.invalidAccount': 'Backup account {line} is invalid or duplicated. Existing accounts and settings were kept.',
        'chan.backup.busy': 'Another backup operation is running. Try again shortly.',
        'chan.backup.unlinked': 'This backup contains credentials without an account. Use a backup that includes those accounts.',
        'chan.backup.preserved': 'The host could not save the backup. Existing accounts and settings were kept.',
        'chan.backup.recovery': 'Host storage recovery failed. Check storage before retrying the import.',
        'chan.backup.exported': 'Account backup download started.',
        'chan.backup.exportWarnings': '{count} credential(s) could not be exported; the affected accounts may need to sign in again.',
        'chan.backup.imported': 'Imported {accounts} account(s) and {credentials} credential(s).',
        'chan.backup.importWarnings': 'Expired accounts: {expired}; accounts missing credentials: {missing}; skipped credentials: {skipped}. Some accounts may need to sign in again.',
        'chan.name.qodercn': 'Qoder China',
        'chan.org.youdao': 'Youdao',
        'chan.org.alibaba': 'Alibaba',
        'chan.org.bytedance': 'ByteDance',
        'chan.org.iflytek': 'iFlytek',
        'chan.org.sensetime': 'SenseTime',
        'chan.org.zhipu': 'Zhipu',
        'chan.note.lobsterai': 'Lobster · daily check-in credits',
        'chan.note.qoder': '100 Credits daily, encrypted inference endpoint',
        'chan.note.qodercn': 'China endpoints and model pool',
        'chan.note.trae': 'Phone number sign-in',
        'chan.note.cline': 'Free quota with a Cline account',
        'chan.note.loomy': 'Scan with WeChat, or use an SMS code',
        'chan.note.raccoon': 'Phone number sign-in',
        'chan.note.minimax': 'Device code + PKCE, daily check-in',
        'chan.note.zcode': 'Browser sign-in (requires a local browser)',
        'chan.note.gemini': 'Free OAuth lane with a local callback',
        'chan.search': 'Search channel, vendor or ID',
        'chan.filterStatus': 'Connection status',
        'chan.filterAll': 'All',
        'chan.filterEmpty': 'No channel matches the filters.',
        'chan.details': 'Channel details',
        'chan.showing': '{shown} / {total} channels',
        'chan.connect': 'Connect',
        'chan.manage': 'Manage',
        'chan.collapse': 'Collapse',
        'chan.state.loading': 'Loading',
        'chan.pack.failed': 'Channel pack not mounted: {reason} (the free and EAC lanes are unaffected)',
        'chan.pack.hint': 'The pack ships inside this plugin (vendor/channel-pack) and upgrades with it.',
        'chan.state.on': 'Connected',
        'chan.state.off': 'Not connected',
        'chan.state.closed': 'Turned off',
        'chan.meta.accounts': 'Accounts',
        'chan.meta.models': 'Models',
        'chan.act.add': 'Add account',
        'chan.zcode.provider': 'Sign-in route',
        'chan.zcode.bigmodel': 'bigmodel.cn',
        'chan.zcode.zai': 'z.ai international',
        'chan.act.refresh': 'Refresh',
        'chan.act.test': 'Test',
        'chan.act.delete': 'Remove',
        'chan.act.claim': 'Claim daily',
        'chan.fold.accounts': 'Accounts',
        'chan.fold.models': 'Models',
        'chan.noAccount': 'No account yet — press “Add account” to sign in.',
        'chan.enabled': 'Enabled',
        'chan.act.enable': 'Enable',
        'chan.act.disable': 'Disable',
        'chan.act.moveUp': 'Up',
        'chan.act.moveDown': 'Down',
        'chan.act.moveUpHint': 'Move up: raise this account’s priority',
        'chan.act.moveDownHint': 'Move down: lower this account’s priority',
        'chan.expires.never': 'Long-lived',
        'chan.disabled': 'Disabled',
        'chan.login.title': 'Sign in to {name}',
        'chan.login.step1': 'Finish the sign-in in your browser (if it did not open, use the button below).',
        'chan.login.step2': 'This page completes by itself once the browser flow does — nothing to copy.',
        'chan.login.open': 'Open sign-in page',
        'chan.login.cancel': 'Cancel',
        'chan.login.waiting': 'Sign-in page opened; waiting for authorization… (up to 10 minutes)',
        'chan.login.expired': 'Timed out — please start the sign-in again.',
        'chan.login.done': 'Connected: {login}',
        'chan.login.failed': 'Sign-in did not complete: {reason}',
        'chan.login.manualHint': 'If the browser says it cannot reach localhost: paste the full callback URL from the address bar here and submit (for remote/container deployments).',
        'chan.login.manualSubmit': 'Submit callback URL',
        'chan.test.ok': 'Connection healthy ({ms} ms)',
        'chan.test.failed': 'Test failed: {reason}',
        'chan.claim.result': 'Claimed for {count} account(s), {credit} credits in total.',
        'chan.claim.none': 'Nothing to claim today.',
        'chan.claim.already': '{count} account(s) already checked in today.',
        'chan.credit.today': '{credit} claimed today',
        'chan.model.free': 'Free quota',
        'chan.model.dead': 'Retired',
        'chan.model.hidden': 'Hidden',
        'chan.model.restore': 'Restore visibility',
        'chan.model.off': 'Hide',
        'chan.model.on': 'Show',
        'chan.model.enableAll': 'Show all',
        'chan.model.disableAll': 'Hide all',
        'chan.model.enabledCount': 'Shown {enabled}/{total}',
        'chan.model.allScope': 'Apply to all models in this channel only',
        'chan.model.snapshot': 'Model source: static catalog snapshot ({date}). Models, multipliers and free status may be outdated; reference only, not current prices or actual charges.',
        'chan.model.refreshUnavailable': 'Remote catalog refresh is unavailable: a verified, authorized catalog request contract is missing. Refreshing accounts, balances or check-in does not update this snapshot. Check current models and prices in the official Qoder client.',
        'chan.model.snapshotPrice': 'Snapshot reference: {name}',
        'chan.error': 'Action failed: {reason}',
        'chan.confirm.delete': 'Remove account {name}? Its credential is deleted with it.',
        'chan.rpc.unavailable': 'This host exposes no connection service, so channel actions are unavailable.',
        'nav.tab.ledger': 'Usage',
        'nav.tab.logs': 'Request log',
        'nav.tab.gateway': 'API access',
        'nav.tab.upgrade': 'Updates',
        'chan.titleSingle': 'Channel',
        'dash.today': 'Today',
        'dash.all': 'All time',
        'dash.refresh': 'Refresh',
        'dash.kpiToday': 'Tokens today',
        'dash.kpiScopeAll': 'Tokens in scope',
        'dash.kpiCumulative': 'Tokens all time',
        'dash.kpiSpeed': 'Average speed',
        'dash.kpiCache': 'Context cache hit rate',
        'dash.kpiRequests': 'Requests & success rate',
        'dash.input': 'Input',
        'dash.output': 'Output',
        'dash.reasoning': 'Reasoning',
        'dash.ttft': 'TTFT',
        'dash.cacheTokens': 'Cache hits',
        'dash.successRate': 'Success',
        'dash.failed': 'Failed',
        'dash.recentTitle': 'Overview · Recent requests',
        'dash.recentHint': 'From the pack\'s per-request ledger: time, account, TTFT, speed and the token breakdown.',
        'dash.empty': 'Nothing yet — one conversation through a channel model starts the record.',
        'dash.accountsTitle': 'Per-account usage & model mix',
        'dash.accountsHint': 'Requests and token breakdown per account, with the most-used models.',
        'dash.modelsTitle': 'Model performance & usage',
        'dash.modelsHint': 'TTFT, speed and token statistics per model · usage share is by tokens spent.',
        'log.time': 'Time',
        'log.model': 'Model',
        'log.account': 'Account',
        'log.via': 'Via',
        'log.viaDirect': 'Chat',
        'log.viaGateway': 'Gateway',
        'log.result': 'Result',
        'log.ok': 'OK',
        'log.failed': 'Failed',
        'log.duration': 'Duration',
        'log.ttft': 'TTFT',
        'log.speed': 'Speed',
        'log.input': 'Input',
        'log.output': 'Output',
        'log.reasoning': 'Reasoning',
        'log.cache': 'Cache',
        'log.total': 'Total tok',
        'log.requests': 'Requests',
        'log.inputSlash': 'Input / Output / Reasoning',
        'log.cacheHit': 'Cache hit',
        'log.share': 'Share',
        'log.modelMix': 'Model mix',
        'log.unattributed': 'Unattributed',
        'logs.title': 'Channel request log',
        'logs.sub': 'Requests from account channels appear here. See Overview for free-lane usage.',
        'logs.auto': 'Refresh every 10 s',
        'logs.count': '{total} entries · {shown} on this page',
        'logs.empty': 'No channel requests yet',
        'logs.emptyHint': "Request results and details will appear here once a model request arrives.",
        'logs.loadFailed': "Could not read request logs",
        'logs.pageSize': "Entries per page",
        'logs.page': 'Page {page} of {pages}',
        'logs.windowNote': 'Per-request rows cover a recent window only; history is kept as daily aggregates (~90 days) — the dashboard\'s "All time" reads those.',
        'gw.title': 'Gateway settings',
        'gw.sub': 'Serve the channel models over an OpenAI-compatible API to this machine and the LAN: endpoint, key and relay port live here.',
        'gw.gatewayTitle': 'Channel gateway (OpenAI compatible)',
        'gw.readFailed': 'Cannot read gateway status',
        'gw.gatewayHint': 'Covers every connected channel; Chat Completions and Responses are both served.',
        'gw.running': 'Running',
        'gw.stopped': 'Not running',
        'gw.envBlocked': 'Disabled by environment',
        'gw.switch': 'Enable gateway',
        'gw.endpoint': 'Endpoint',
        'gw.key': 'API Key',
        'gw.show': 'Show',
        'gw.hide': 'Hide',
        'gw.keyNote': 'A plaintext credential for client configuration — handle with care.',
        'gw.keyNone': 'Not generated yet',
        'gw.keyNoneHint': 'Enabling the gateway once mints a key automatically.',
        'gw.models': 'Servable models',
        'gw.portNote': 'The port can be moved with the DSH_OPENAI_GATEWAY_PORT environment variable.',
        'gw.relayTitle': 'LAN relay (this plugin\'s)',
        'gw.relayHint': 'Re-expose the gateway on an address and port you choose: callers use the relay key below, and the gateway itself stays on the loopback.',
        'gw.relaySwitch': 'Enable LAN relay',
        'gw.relayBind': 'Bind address',
        'gw.bindLocal': 'This machine only (127.0.0.1)',
        'gw.bindLan': 'LAN (0.0.0.0)',
        'gw.relayPort': 'Port',
        'gw.relayUrl': 'Base URL',
        'gw.relayKey': 'Relay key',
        'gw.rotate': 'Rotate',
        'gw.relayNote': 'The relay forwards only the model routes (/v1/*) and demands the relay key; binding to the LAN means every device on the network can reach that port.',
        'gw.freeLaneNote': 'The free lane (Our Free Model) has its own forward port under "Local forward" on the Free models page.',
        'chan.credits.left': 'Credits left',
        'chan.credits.tokens': 'Tokens left',
        'chan.credits.dollars': 'Balance left (USD)',
        'chan.credits.quota': 'Quota left',
        'chan.credits.loaded': '{count} accounts queried',
        'chan.credits.refresh': 'Refresh balance',
        'chan.credits.full': 'Show full balance',
        'chan.credits.loading': 'Querying balance…',
        'chan.credits.failed': 'Balance query failed: {reason}',
        'chan.credits.partial': 'Could not query {count} accounts. Expand accounts to see the reasons and retry.',
        'chan.credits.unavailable': 'No balance data returned',
        'chan.claim.failed': 'Claim failed: {reason}',
        'chan.auto.title': 'Daily auto check-in',
        'chan.auto.running': 'Check-in running…',
        'chan.auto.ran': 'Checked in today',
        'chan.auto.off': 'Not checked in today',
        'chan.auto.last': 'Last result: {result}',
        'nav.tab.aggregate': 'Providers',
        'nav.tab.workspace': 'Client workspace',
        'engine.start': 'Open workspace',
        'engine.starting': 'Starting workspace…',
        'engine.failed': 'Workspace could not start',
        'engine.title': 'Model workspace',
        'engine.tools': 'Workbench',
        'engine.refresh': 'Refresh models',
        'engine.expand': 'Expand workspace',
        'engine.close': 'Collapse workspace',
        'engine.settings': 'Workspace settings',
        'engine.optional': 'Optional workbench',
        'engine.installation': "Installation and versions",
        'engine.toolsLabel': "Workbench actions",
        'engine.optionalHint': 'Install Magpie separately on demand. OFM native channels and the extension market remain available when it is absent, disabled or removed.',
        'nativePages.title': 'Native extension settings',
        'nativePages.hint': 'Pages run in an isolated frame and can call only this package’s declared operations. Credentials stay in the host.',
        'nativePages.loading': 'Loading installed extension pages…',
        'nativePages.empty': 'No authorized native extension pages are available.',
        'nativePages.emptyHint': 'Enable the extension and grant page access in the plugin center; authorized pages will appear here.',
        'nativePages.refresh': 'Refresh extension pages',
        'nativePages.close': 'Close settings page',
        'nativePages.connecting': 'Connecting the isolated settings page…',
        'nativePages.connected': 'Isolated settings page connected.',
        'nativePages.expired': 'This editing authorization expired. Reopen the settings page. Unsaved changes are never submitted automatically.',
        'nativePages.reopen': 'Reopen settings page',
        'engine.loading': 'Reading local workbench status…',
        'engine.status': 'Workbench status',
        'engine.check': 'Check official stable release',
        'engine.checkHint': 'Checking reads official release metadata without downloading or starting the workbench.',
        'engine.source': 'Official source',
        'engine.plan': 'Download plan',
        'engine.version': 'Version',
        'engine.platform': 'Platform',
        'engine.size': 'Planned download size',
        'engine.signaturePresent': 'The official release declares checksum and signature files. They will be checked after download and are not yet verified.',
        'engine.signatureMissing': 'The official release lacks a complete checksum or signature file. Downloaded files cannot be started.',
        'engine.confirmDownload': 'Confirm download',
        'engine.dismissPlan': 'Dismiss download plan',
        'engine.retryDownload': 'Retry this download',
        'engine.cancelOperation': 'Cancel current operation',
        'engine.downloaded': 'Downloaded',
        'engine.versions': 'Installed versions',
        'engine.noVersions': 'The workbench is not installed.',
        'engine.enable': 'Start this version',
        'engine.disable': 'Disable workbench',
        'engine.rollback': 'Roll back to this version',
        'engine.remove': 'Remove version',
        'engine.removeHint': 'Remove this version? Its workbench data is retained by default.',
        'engine.purgeData': 'Also delete this version’s workbench data (cannot be undone)',
        'engine.confirmRemove': 'Confirm removal',
        'engine.cancel': 'Cancel',
        'engine.refreshStatus': 'Refresh status',
        'engine.active': 'Current version',
        'engine.previous': 'Rollback version',
        'engine.trustVerified': 'Signature verified with a trusted key',
        'engine.trustMissing': 'This host has no reviewed official signing key configured. Downloaded files will not be run.',
        'engine.launcherMissing': 'This host has no reviewed workbench launcher configured and cannot start it yet.',
        'engine.notReady': 'Workbench is not ready to run',
        'engine.bytesOnly': 'Installed files are ready; workbench is not running',
        'engine.ready': 'Workbench is running',
        'engine.hostMissing': 'This host does not provide the optional workbench API. Update OFM and try again.',
        'engine.requestFailed': 'Workbench operation failed',
        'engine.readFailed': 'Could not read the client workbench',
        'engine.readFailedHint': 'Installed versions and runtime status could not be verified. Try reading again.',
        'sub.title': 'Subscriptions',
        'sub.tabAccounts': 'Accounts',
        'sub.add': 'Import account',
        'sub.discover': 'Find local accounts',
        'sub.candidates': 'Local sign-ins',
        'sub.noCandidates': 'No local sign-ins available to import.',
        'sub.review': 'Select for import',
        'sub.empty': 'No subscription accounts imported.',
        'sub.emptyHint': 'Imported accounts show quota, enablement, and the last refresh; credentials stay on this machine.',
        'sub.provider': 'Provider',
        'sub.label': 'Account label',
        'sub.models': 'Model IDs',
        'sub.credentials': 'Credentials JSON',
        'sub.file': 'Credentials file',
        'sub.paste': 'Paste JSON',
        'sub.upload': 'Choose file',
        'sub.key': 'API Key',
        'sub.baseUrl': 'Base URL',
        'sub.format': 'API format',
        'sub.import': 'Confirm import',
        'sub.cancel': 'Cancel',
        'sub.working': 'Working…',
        'sub.invalidJson': 'Credentials must be a valid JSON object.',
        'sub.fileTooLarge': 'Credentials file must be 1 MB or smaller.',
        'sub.fileFailed': 'Could not read credentials file.',
        'sub.invalidEndpoint': 'Enter an HTTP(S) address without userinfo, query parameters or a fragment.',
        'sub.keyRequired': 'Enter an API key.',
        'sub.invalidModels': 'Enter valid model IDs separated by commas or newlines.',
        'sub.loadFailed': 'Could not load subscription accounts',
        'sub.operationFailed': 'Operation failed. Please retry.',
        'sub.enabled': 'Enable account',
        'sub.refreshQuota': 'Refresh quotas',
        'sub.remove': 'Remove',
        'sub.confirmRemove': 'Confirm removal',
        'sub.removeQuestion': 'Remove this account and its saved credentials?',
        'sub.unknown': 'Unknown',
        'sub.quotaFailed': 'Quota query failed',
        'sub.fiveHour': '5 hours',
        'sub.weekly': 'Weekly',
        'sub.used': '{n}% used',
        'sub.remaining': '{n}% remaining',
        'sub.resets': 'Resets',
        'sub.checked': 'Checked',
        'sub.plan': 'Plan',
        'sub.balance': 'Balance',
        'sub.credits': 'credits',
        'sub.unlimited': 'Unlimited',
        'sub.noModels': 'No models specified',
        'sub.accounts': '{n} accounts',
        'nav.tab.saver': 'Token savers',
        'nav.tab.routing': 'Routing',
        'agg.title': 'Aggregate providers',
        'agg.sub': 'Third-party providers',
        'agg.registryCount': '{n} in the registry',
        'agg.configuredCount': '{n} configured',
        'agg.addProvider': 'Add provider',
        'agg.addTitle': 'Choose a provider',
        'agg.addHint': 'Filter by category, wire format and auth kind. A provider marked "not drivable" needs an interactive login or cloud credentials, and this lane never calls it.',
        'agg.search': 'Search name or id',
        'agg.filterCategory': 'Category',
        'agg.filterFormat': 'Format',
        'agg.filterAuth': 'Auth',
        'agg.filterAll': 'All',
        'agg.showing': 'Showing {shown} of {total}',
        'agg.noMatch': 'No provider matches.',
        'agg.notUsable': 'Not drivable',
        'agg.notUsableWhy': 'This lane never calls it: its auth kind is "{kind}", which needs an interactive login or cloud-side credentials, so only the host can take it over.',
        'agg.credential': 'Get a key',
        'agg.modelCount': '{n} models',
        'agg.select': 'Configure',
        'agg.configuredTitle': 'Provider directory',
        'agg.configuredHint': 'Changes take effect immediately: saving updates the roster and the model picker together.',
        'agg.configured': 'Configured',
        'agg.unconfigured': 'Not connected',
        'agg.connect': 'Connect',
        'agg.manage': 'Manage',
        'agg.empty': 'No aggregate provider is connected yet',
        'agg.emptyHint': 'This page brings third-party endpoints into the model roster: an aggregator, a free-tier pool, a local inference server. Fill in a key and an optional base URL and their models appear in the model picker — and can become a link in a fallback chain.',
        'agg.filterEmpty': 'No provider matches the filters.',
        'agg.contributes': 'Contributes {n} models',
        'agg.contributesNone': 'Contributes no model right now',
        'agg.hasKey': 'Key {hint}',
        'agg.noKey': 'No key stored',
        'agg.enabled': 'Enabled',
        'agg.disabled': 'Disabled',
        'agg.key': 'API key',
        'agg.keyPlaceholder': 'Paste a new API key (leave empty to keep the current one)',
        'agg.keyKeep': 'Empty keeps the stored key; use the clear button below to delete it.',
        'agg.keyClear': 'Clear the stored key',
        'agg.keyClearWarn': 'Clearing it stops this provider from contributing models until a key is entered again.',
        'agg.baseUrl': 'Base URL',
        'agg.baseUrlHint': 'Empty uses the registry default.',
        'agg.baseUrlDefault': 'Registry default: {url}',
        'agg.baseUrlEnv': 'Can also be overridden by the {env} environment variable',
        'agg.models': 'Model override',
        'agg.modelsHint': 'Model ids separated by commas or newlines; empty uses the list the provider declares.',
        'agg.modelsPlaceholder': 'model-a, model-b',
        'agg.test': 'Test',
        'agg.testing': 'Testing…',
        'agg.testOk': 'Verified',
        'agg.testFailed': 'Failed',
        'agg.testUnverified': 'Not verifiable',
        'agg.testUnverifiedWhy': 'This provider declares no model listing, so verifying it would cost one real generation — not done here.',
        'agg.testAt': 'Last test {when}',
        'agg.neverTested': 'Not tested yet',
        'agg.discover': 'Discover models',
        'agg.discovering': 'Discovering…',
        'agg.discovered': 'Found {n} models',
        'agg.discoveredNone': 'This provider declares no model listing.',
        'agg.discoveredUse': 'Use these as the override',
        'agg.save': 'Save',
        'agg.saving': 'Saving…',
        'agg.add': 'Add',
        'agg.remove': 'Remove',
        'agg.removeConfirm': 'Confirm removal',
        'agg.removeWarn': 'Removing it drops its models from the roster immediately and deletes the stored key.',
        'agg.cancel': 'Cancel',
        'agg.saved': 'Saved',
        'agg.savedBody': 'The configuration for {name} is saved.',
        'agg.removedBody': '{name} was removed.',
        'agg.failed': 'Action failed',
        'agg.loadFailed': 'Cannot read the provider registry',
        'agg.category.apikey': 'API key',
        'agg.category.free': 'Fully free',
        'agg.category.freeTier': 'Free tier',
        'agg.category.local': 'Local',
        'agg.category.oauth': 'OAuth',
        'agg.auth.apiKey': 'API key',
        'agg.auth.none': 'No auth',
        'agg.auth.oauth': 'OAuth login',
        'agg.auth.adc': 'Cloud credentials',
        'saver.title': 'Token savers',
        'saver.sub': 'Compact a request before it leaves this machine: tool output re-encoded, the prompt slimmed, and five answers produced locally without an upstream call.',
        'saver.master': 'Enable token compaction',
        'saver.masterHint': 'Turning this off stops every saver at once and sends requests as written; the settings below are kept.',
        'saver.rtk': 'RTK tool-output compaction',
        'saver.rtkWhat': 'What it compacts: tool results — git diff / status / log, grep, find, ls, tree, build logs, numbered file dumps and duplicate log lines.',
        'saver.rtkSafety': 'Safety rules: an error result is left untouched, small bodies are not touched, and a blob is replaced only when the new text is non-empty and strictly smaller — a compacted result is never larger than the original.',
        'saver.promptTitle': 'Prompt shaping',
        'saver.promptHint': 'Appends a writing instruction to the system prompt. It is the only saver that can cut output tokens, because it changes what the model writes.',
        'saver.caveman': 'Caveman',
        'saver.cavemanWhat': 'Terse replies: pleasantries and repeated explanation dropped, conclusions and code kept.',
        'saver.ponytail': 'Ponytail',
        'saver.ponytailWhat': 'YAGNI-minimal replies: only the one thing that was asked for, no unrequested abstraction, config or fallback.',
        'saver.voiceWarn': 'Heads-up: both families change how the assistant talks, and that lands in your transcript. Off by default.',
        'saver.localTitle': 'Local answers',
        'saver.localHint': 'The answer to these five requests is already in the request body; forwarding one spends a round trip and upstream quota on a question with one right answer.',
        'saver.local.enabled': 'Enable local answers',
        'saver.local.quota': 'Quota probe',
        'saver.local.quotaHint': 'Answers a "quota check" probe with a fixed line.',
        'saver.local.prefix': 'Command prefix',
        'saver.local.prefixHint': 'Answers the command prefix behind a permission prompt, parsed from the shell command.',
        'saver.local.title': 'Session title',
        'saver.local.titleHint': 'Answers a title-generation request with a fixed title.',
        'saver.local.suggestion': 'Suggestion mode',
        'saver.local.suggestionHint': 'Answers a suggestion-mode turn without producing an upstream request.',
        'saver.local.filepath': 'Filepath extraction',
        'saver.local.filepathHint': 'Parses the file paths out of a command and its output, and returns them structured.',
        'saver.dashTitle': 'Savings',
        'saver.dashHint': 'Bytes actually compacted on this machine, written locally only.',
        'saver.bytesBefore': 'Before',
        'saver.bytesAfter': 'After',
        'saver.bytesSaved': 'Bytes saved',
        'saver.percent': 'Saved',
        'saver.blocks': 'Blocks compacted',
        'saver.calls': 'Calls measured',
        'saver.promptCalls': 'Prompts shaped',
        'saver.noData': 'No request measured yet. One conversation later, this shows real compacted bytes rather than an estimate.',
        'saver.report': 'Reported as',
        'saver.headroomTitle': 'Compress context',
        'saver.headroomHint': 'Hands the whole transcript to an external service for re-encoding. The one saver of the four that does not run in-process.',
        'saver.headroom': 'Enable Headroom',
        'saver.headroomWhat': 'Context-wide compression through an external service (headroom, default http://localhost:8787); this plugin does not bundle it, it ships off, and an unavailable proxy is bypassed without affecting the request.',
        'saver.headroomTest': 'Test connection',
        'saver.headroomTesting': 'Testing…',
        'saver.headroomUntested': 'Not connected',
        'saver.headroomOk': 'Connected',
        'saver.headroomFailed': 'Failed',
        'saver.headroomUrl': 'Service URL',
        'saver.headroomUrlPlaceholder': 'http://localhost:8787',
        'saver.headroomTimeout': 'Timeout (ms)',
        'saver.headroomUsers': 'Compress user messages',
        'saver.headroomUsersHint': 'When on, user turns are compressed too; by default only the tool-output side is.',
        'saver.headroomProbed': 'Probed; see the status.',
        'saver.saved': 'Saved',
        'saver.savedBody': 'The token-saver settings are saved.',
        'saver.failed': 'Not saved',
        'saver.localUnconfirmed': 'The local answer settings could not be confirmed. The last known settings are shown.',
        'saver.loadFailed': 'Cannot read the token-saver settings',
        'saver.level.off': 'Off',
        'saver.level.lite': 'Lite',
        'saver.level.full': 'Full',
        'saver.level.ultra': 'Ultra',
        'saver.level.wenyanLite': 'Classical · lite',
        'saver.level.wenyan': 'Classical',
        'saver.level.wenyanUltra': 'Classical · ultra',
        'routing.title': 'Routing',
        'routing.sub': 'Chain several models into one fallback chain: when a link refuses, the next one answers, and the caller still sees a single model id.',
        'routing.chains': 'Stored chains',
        'routing.chainsHint': 'Chains are stored in the order you entered them; a chain that references a model which is unavailable right now is kept as written and comes back by itself when the lane does.',
        'routing.empty': 'No fallback chain yet',
        'routing.emptyHint': 'A chain is a virtual model: pick it in the model picker and the request tries each real model on the chain in order. Use one to cover the hours when a lane is down.',
        'routing.newChain': 'New chain',
        'routing.fileActions': 'Import and export',
        'routing.name': 'Name',
        'routing.namePlaceholder': 'e.g. free first, co-paid second',
        'routing.strategy': 'Strategy',
        'routing.strategy.fallback': 'Fallback',
        'routing.strategy.roundRobin': 'Round-robin',
        'routing.strategy.smart': 'Quota reset priority',
        'routing.strategy.usage': 'Least used',
        'routing.strategy.pace': 'Weekly quota pace',
        'routing.stickyLimit': 'Round-robin sticky limit',
        'routing.stickyHint': 'How many calls in a row one model serves before the rotation moves on.',
        'routing.members': 'Members (in order)',
        'routing.addMember': 'Add member',
        'routing.memberEmpty': 'No member yet — press "Add member" to pick one from the roster.',
        'routing.moveUp': 'Move up',
        'routing.moveDown': 'Move down',
        'routing.removeMember': 'Remove',
        'routing.pickModel': 'Pick a model',
        'routing.searchModel': 'Search model id or name',
        'routing.noModel': 'No model matches.',
        'routing.usable': 'Usable',
        'routing.notUsable': 'Not usable now',
        'routing.missing': 'Members not in the roster: {ids}',
        'routing.notUsableWhy': 'The chain is stored as written and is never rewritten because a lane is closed today; it comes back by itself once those ids are in the roster again. If an id is a typo, edit the chain and fix it.',
        'routing.resolved': 'Resolves to',
        'routing.memberCount': '{n} members',
        'routing.save': 'Save chain',
        'routing.saved': 'Saved',
        'routing.savedBody': 'The chain is saved.',
        'routing.failed': 'Not saved',
        'routing.loadFailed': 'Cannot read the chain settings',
        'routing.ioExport': 'Export JSON',
        'routing.ioImport': 'Import JSON',
        'routing.ioNote': 'The chain JSON contains only chain definitions, with no accounts, secrets or other settings. Import replaces every current chain rather than merging them; review the resolved models in the list afterwards.',
        'routing.ioInvalid': 'Cannot import: the file is not valid chain JSON or does not match the required shape.',
        'routing.ioTooBig': 'The chain JSON exceeds 2 MiB and was not imported.',
        'routing.ioExported': 'Chain JSON download started.',
        'routing.ioImported': 'Imported {n} chain(s).',
        'routing.ioConfirm': 'Import will replace all {n} current chain(s) rather than merging them. Accounts, secrets and other settings are not changed. Continue?',
        'routing.ioExportFailed': 'Could not export the chain JSON.',
        'routing.ioImportFailed': 'Could not import the chains: {reason}',
        'routing.cancel': 'Cancel',
        'routing.edit': 'Edit',
        'routing.delete': 'Delete',
        'routing.deleteConfirm': 'Confirm delete',
        'routing.deleteWarn': 'Deleting it drops this model id from the roster immediately; a client still pointing at it gets a 404.',
        'routing.enabled': 'Enabled',
        'routing.channel.free': 'Free lane',
        'routing.channel.eac': 'EAC co-paid',
        'routing.channel.kilo': 'Kilo',
        'routing.channel.aggregate': 'Aggregate',
        'routing.channel.combo': 'Chain',
        'gw.clientsTitle': 'Connect a client',
        'gw.clientsHint': 'How the free lane\'s forward port (enabled under "Local forward" on the Free models page) plugs into each client: addresses and keys below are generated from the port that actually bound and the real key.',
        'gw.clientsOff': 'The forward port is off',
        'gw.clientsOffHint': 'Enable it under "Local forward" on the Free models page first; only then does this section have a usable address and recipes.',
        'gw.clientsModels': '{n} servable models',
      },
    }

    // ── styles ────────────────────────────────────────────────────────────────
    // Two theme variables are not defined by every shell — measured in the web
    // shell this plugin ships against, `--dsw-alias-state-warning-primary` and
    // `--dsw-alias-label-on-accent` resolve to nothing. A declaration whose
    // var() is invalid at computed-value time is dropped *whole*, so without a
    // fallback every warning-coloured surface disappears: the pool tank's water
    // (level "busy") rendered as an empty box, the region-limited badge lost its
    // colour, callouts lost their border. Every use of those two names carries a
    // fallback for exactly that reason.
    const CSS = `
/* ═══════════════════════════════════════════════════════════════════════
   Our Free Model — visual system
   统一令牌：所有色值取自宿主 --dsw-alias-* 变量，昼夜由宿主切换。
   层级约定：layer-3 凹槽/页面底 · layer-2 面板 · layer-1 浮起元素。
   动效约定：transform/opacity 优先；常规 150–300ms、覆盖层 300–400ms。
   ═══════════════════════════════════════════════════════════════════════ */
.ofm_root{--ease-instrument:cubic-bezier(.16,1,.3,1);--ease-settle:cubic-bezier(.34,1.4,.4,1);--gap:14px;display:flex;flex-direction:column;gap:calc(var(--gap)*1.4);max-width:1080px;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary);-webkit-font-smoothing:antialiased}
.ofm_root::before{content:"";position:fixed;inset:0;z-index:0;pointer-events:none;opacity:.022;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='180'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='180' height='180' filter='url(%23n)'/%3E%3C/svg%3E")}
.ofm_root>*{position:relative;z-index:1}
.ofm_root *{box-sizing:border-box}
.ofm_root ::-webkit-scrollbar{width:10px;height:10px}
.ofm_root ::-webkit-scrollbar-track{background:transparent}
.ofm_root ::-webkit-scrollbar-thumb{border-radius:99px;border:2.5px solid transparent;background-clip:padding-box}
.ofm_root ::-webkit-scrollbar-thumb:hover{background-clip:padding-box;border:2.5px solid transparent}
.ofm_root{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-tertiary) 32%,transparent) transparent}
/* 键盘焦点环只在 focus-visible 时显示。 */
.ofm_hero{position:relative;display:flex;flex-direction:column;gap:14px;padding:22px 24px;border-radius:20px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 78%,transparent);background:linear-gradient(165deg,color-mix(in srgb,var(--dsw-alias-bg-layer-3) 88%,transparent),color-mix(in srgb,var(--dsw-alias-bg-layer-1) 82%,transparent));overflow:hidden}
.ofm_hero::before{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(120% 150% at 12% -20%,color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent),transparent 58%),radial-gradient(90% 120% at 88% 130%,color-mix(in srgb,var(--dsw-alias-state-success-primary) 7%,transparent),transparent 60%)}
.ofm_hero>*{position:relative}
.ofm_pagehead{display:flex;align-items:flex-end;gap:14px;flex-wrap:wrap}
.ofm_pagetitle{display:flex;flex-direction:column;gap:6px;min-width:0}
.ofm_pagetitle h2{margin:0;font-size:23px;font-weight:760;letter-spacing:-.6px;line-height:1.2;background:linear-gradient(120deg,var(--dsw-alias-label-primary) 20%,color-mix(in srgb,var(--dsw-alias-label-primary) 55%,var(--dsw-alias-state-business-primary)));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.ofm_pagesub{margin:0;font-size:12.5px;color:var(--dsw-alias-label-secondary);max-width:70ch}
.ofm_pagehead .ofm_pills{margin-left:auto}
.ofm_pills{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}
.ofm_pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 78%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;transition:border-color .16s ease,color .16s ease}
.ofm_pill.strong{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.ofm_dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary);flex:none}
@keyframes ofm-dot-breathe{0%,100%{opacity:1}50%{opacity:.55}}
.ofm_dot.ok{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 18%,transparent);animation:ofm-dot-breathe 2.6s ease-in-out infinite}
.ofm_dot.warn{background:var(--dsw-alias-state-warning-primary,#f0a441);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 18%,transparent)}
.ofm_dot.err{background:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-error-primary) 18%,transparent)}
.ofm_sec{display:flex;flex-direction:column;gap:10px}
.ofm_sechead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;padding-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ofm_sec_title{font-size:14px;font-weight:680;letter-spacing:-.2px}
.ofm_sec_hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary);margin-left:auto}
.ofm_grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(252px,1fr));gap:10px;align-items:start}
.ofm_card{position:relative;display:flex;flex-direction:column;gap:8px;padding:12px 13px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 80%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 6%),0 1px 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,transparent),0 3px 10px color-mix(in srgb,var(--dsw-alias-state-business-primary) 4%,transparent);transition:transform .2s cubic-bezier(.32,.72,0,1),box-shadow .24s ease,border-color .18s ease}
.ofm_card:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 66%,var(--dsw-alias-border-l2));box-shadow:inset 0 1px 0 rgb(255 255 255 / 9%),0 16px 34px color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)}
.ofm_card.dim{opacity:.68}
.ofm_cardhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ofm_cardname{font-size:13.5px;font-weight:650;letter-spacing:-.1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_badge{margin-left:auto;font-size:10.5px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 60%,transparent);white-space:nowrap}
.ofm_badge.available{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent)}
.ofm_badge.region-blocked{color:var(--dsw-alias-state-warning-primary,#f0a441);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 10%,transparent)}
.ofm_badge.throttled,.ofm_badge.unavailable{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.ofm_badge.unknown{color:var(--dsw-alias-label-tertiary)}
.ofm_id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_tags{display:flex;gap:5px;flex-wrap:wrap}
.ofm_tag{font-size:10.5px;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 70%,transparent);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
/* 能力标签：与上面的规格标签分开一行，颜色更实一点，表示「擅长什么」而不是「多大」 */
.ofm_captags{align-items:center;margin-top:2px}
.ofm_caplabel{font-size:10px;font-weight:600;color:var(--dsw-alias-label-tertiary);letter-spacing:.3px}
.ofm_tag.cap{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 38%,transparent);color:var(--dsw-alias-state-business-primary);font-weight:600}
.ofm_tag.cap.fast{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 38%,transparent);color:var(--dsw-alias-state-success-primary)}
.ofm_chantag{font-size:10px;font-weight:650;padding:2px 8px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,transparent);color:var(--dsw-alias-state-business-primary);white-space:nowrap}
.ofm_newtag{flex:none;font-size:9.5px;font-weight:750;letter-spacing:.4px;padding:2px 7px;border-radius:999px;color:#fff;background:var(--dsw-alias-state-error-primary);box-shadow:0 1px 4px color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);white-space:nowrap;text-transform:uppercase}
.ofm_hottag{flex:none;font-size:10px;font-weight:700;line-height:1;padding:2px 6px;border-radius:999px;color:#fff;background:var(--dsw-alias-state-error-primary);box-shadow:0 1px 4px color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);white-space:nowrap}
.ofm_tag.fast{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);font-weight:650}
.ofm_card.pinned{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--dsw-alias-border-l2));box-shadow:inset 0 1px 0 rgb(255 255 255 / 6%),0 2px 6px color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent),0 6px 18px color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
.ofm_card.pinned:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 62%,var(--dsw-alias-border-l2))}
.ofm_metrics{display:flex;gap:12px;font-size:11px;color:var(--dsw-alias-label-tertiary);flex-wrap:wrap}
.ofm_metrics b{color:var(--dsw-alias-label-secondary);font-weight:600;font-variant-numeric:tabular-nums}
/* Narrow cards put the success strip first and keep both readings in their own row. */
.ofm_perf{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;width:100%;min-width:0;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}
.ofm_perfstats{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px 14px;flex:1 1 auto;min-width:0;margin:0;font-size:12px;font-variant-numeric:tabular-nums}
.ofm_perfcol{min-width:0}
.ofm_perfcol.status{width:96px;flex:0 0 100%}
.ofm_perfcol.value{flex:1 1 60px;min-width:52px}
.ofm_perflabel{display:flex;align-items:center;justify-content:space-between;gap:4px;margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;min-width:0}
.ofm_perfnum{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-secondary)}
.ofm_perflabel .ofm_perfnum{font-size:11px}
/* Clip oversized values inside the metric column. */
.ofm_perfnum.wide{display:block;margin-top:4px;font-size:12px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary)}
.ofm_perfbars{display:flex;align-items:center;gap:1px;height:12px;width:96px;max-width:100%;margin:4px 0 0;overflow:hidden}
.ofm_perfbar{flex:0 1 3px;min-width:0;height:100%;border-radius:2px;background:var(--dsw-alias-border-l1)}
.ofm_perfbar.good{background:#34d399}
.ofm_perfbar.fair{background:#f59e0b}
.ofm_perfbar.poor{background:#ef4444}
.ofm_perfbar.none{background:color-mix(in srgb,var(--dsw-alias-border-l1) 70%,transparent)}
.ofm_perfmore{display:inline-flex;align-items:center;gap:4px;flex:none;height:26px;padding:0 10px;border-radius:13px;border:1px solid var(--dsw-alias-border-l1);background:transparent;font:inherit;font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary);cursor:pointer;transition:background .15s ease,border-color .15s ease;margin-left:auto}
.ofm_perfmore:hover{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 70%,transparent);border-color:var(--dsw-alias-border-l2)}
.ofm_benchfailure{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s-1) var(--s-2);min-width:0;max-width:100%}
.ofm_benchfailure>summary{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s-1) var(--s-2);min-width:0;cursor:pointer}
.ofm_benchfailure .ofm_benchmore{color:var(--fg-2);font:var(--type-label)}
.ofm_benchfailure>p{flex-basis:100%;margin:var(--s-1) 0 0;overflow-wrap:anywhere;color:var(--fg-2);font:var(--type-label)}
.ofm_perfchev{font-size:9px;color:var(--dsw-alias-label-tertiary);line-height:1}
.ofm_perfnote{flex-basis:100%;margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.ofm_charts{flex-basis:100%;display:flex;flex-direction:column;gap:12px;margin-top:2px}
.ofm_chartblock{display:flex;flex-direction:column;gap:4px}
.ofm_charthead{display:flex;flex-direction:column;gap:1px}
.ofm_charttitle{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.ofm_chartsub{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.ofm_chart{width:100%;height:auto;display:block;overflow:visible}
.ofm_chartgrid{stroke:var(--dsw-alias-border-l1);stroke-width:.6}
.ofm_chartaxis{font-size:6.4px;fill:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ofm_chartdot{stroke:#fff;stroke-width:.6}
.ofm_note{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.5}
.ofm_panel{padding:16px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 82%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 2px 6px rgb(0 0 0 / 4%);display:flex;flex-direction:column;gap:12px}
.ofm_paneltitle{font-size:12px;font-weight:680;letter-spacing:.2px;color:var(--dsw-alias-label-secondary);display:flex;align-items:center;gap:8px}
.ofm_paneltitle .ofm_sec_hint{font-weight:400;letter-spacing:0}
.ofm_row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.ofm_heat{display:grid;grid-auto-flow:column;grid-auto-columns:12px;grid-template-rows:repeat(7,12px);justify-content:start;gap:2px;overflow-x:auto;padding:2px 0 6px}
.ofm_cell{width:12px;height:12px;border-radius:3.5px;background:var(--dsw-alias-bg-layer-1);outline:1px solid var(--dsw-alias-border-l1);outline-offset:-1px;transition:transform .14s ease,background .3s ease}
.ofm_cell:hover{transform:scale(1.25)}
.ofm_cell.l1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,transparent);outline-color:transparent}
.ofm_cell.l2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);outline-color:transparent}
.ofm_cell.l3{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 68%,transparent);outline-color:transparent}
.ofm_cell.l4{background:var(--dsw-alias-state-business-primary);outline-color:transparent}
.ofm_scale{display:flex;align-items:center;gap:4px;font-size:10.5px;color:var(--dsw-alias-label-tertiary);margin-left:auto}
.ofm_scale .ofm_cell{width:10px;height:10px}
.ofm_seg{display:inline-flex;flex-wrap:wrap;max-width:100%;padding:3px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);gap:2px;box-shadow:inset 0 1px 2px rgb(0 0 0 / 5%)}
.ofm_seg button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:550;padding:3px 11px;border-radius:8px;cursor:pointer;transition:color .16s ease,background .16s ease,box-shadow .16s ease}
.ofm_seg button:hover{color:var(--dsw-alias-label-primary)}
.ofm_seg button[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);box-shadow:0 1px 3px rgb(0 0 0 / 12%),inset 0 1px 0 rgb(255 255 255 / 6%)}
.ofm_svg{display:block;width:100%;height:auto;overflow:visible}
.ofm_chips{display:flex;gap:6px;flex-wrap:wrap}
.ofm_chip{display:inline-flex;align-items:center;gap:6px;font-size:11px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent);cursor:pointer;color:var(--dsw-alias-label-secondary);transition:border-color .16s ease,color .16s ease,background .16s ease}
.ofm_chip:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.ofm_chip[aria-pressed="true"]{border-color:color-mix(in srgb,currentColor 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 70%,transparent)}
.ofm_swatch{width:8px;height:8px;border-radius:3px;flex:none}
.ofm_table{width:100%;min-width:760px;border-collapse:collapse;font-size:11.5px}
.ofm_tablewrap{overflow-x:auto;max-width:100%}
.ofm_table th{text-align:left;font-weight:560;font-size:10.5px;letter-spacing:.4px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);padding:0 10px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}
.ofm_table td{padding:7px 10px;border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 62%,transparent);font-variant-numeric:tabular-nums}
.ofm_table td:first-child{font-weight:600}
.ofm_table tbody tr:hover td{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,transparent)}
.ofm_table tr:last-child td{border-bottom:0}
.ofm_num{text-align:right}
.ofm_btn{font:inherit;font-size:12px;font-weight:580;padding:6px 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 84%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 1px 2px rgb(0 0 0 / 6%);color:var(--dsw-alias-label-primary);cursor:pointer;transition:transform .18s var(--ease-instrument),border-color .2s var(--ease-instrument),background .2s var(--ease-instrument),box-shadow .22s var(--ease-instrument),opacity .16s ease}
.ofm_btn:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-3));transform:translateY(-1px);box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 3px 8px rgb(0 0 0 / 9%)}
.ofm_btn:active:not(:disabled){transform:scale(.985);transition-duration:.1s;box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%)}
.ofm_btn:disabled{opacity:.45;cursor:default;box-shadow:none;transform:none}
.ofm_btn.primary{background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 88%,#fff),var(--dsw-alias-state-business-primary));border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 82%,#000);color:var(--dsw-alias-label-on-accent,#fff);box-shadow:inset 0 1px 0 rgb(255 255 255 / 18%),0 2px 8px color-mix(in srgb,var(--dsw-alias-state-business-primary) 32%,transparent)}
.ofm_btn.primary:hover:not(:disabled){background:linear-gradient(180deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 88%,#000));border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 1px 0 rgb(255 255 255 / 20%),0 4px 14px color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,transparent)}
.ofm_btn.ghost{background:transparent;box-shadow:none;border-color:transparent;color:var(--dsw-alias-label-secondary)}
.ofm_btn.ghost:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 80%,transparent);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.ofm_minibtn{font:inherit;font-size:11px;font-weight:540;padding:3px 9px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 85%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 70%,transparent);color:var(--dsw-alias-label-secondary);cursor:pointer}
.ofm_minibtn:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 60%,transparent);color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,transparent);transform:translateY(-1px)}
.ofm_minibtn:disabled{opacity:.45;cursor:default;transform:none}
.ofm_minibtn.danger:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 60%,transparent);color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}
.ofm_field{display:flex;flex-direction:column;gap:4px;min-width:120px}
.ofm_field>span{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.ofm_input{font:inherit;font-size:12px;padding:6px 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:inset 0 1px 2px rgb(0 0 0 / 5%);color:var(--dsw-alias-label-primary);min-width:0;width:100%;transition:border-color .16s ease,box-shadow .16s ease}
.ofm_input::placeholder{color:var(--dsw-alias-label-tertiary)}
.ofm_input:hover{border-color:color-mix(in srgb,var(--dsw-alias-border-l2) 60%,var(--dsw-alias-label-tertiary))}
.ofm_input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,transparent)}
.ofm_switch{display:inline-flex;align-items:center;gap:9px;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent;appearance:none;background:transparent;border:0;padding:0;font:inherit;color:inherit}
.ofm_switch i{width:36px;height:20px;position:relative;flex:none}
.ofm_switch:hover i{filter:brightness(1.05)}
.ofm_switch[aria-checked="true"]:hover i{filter:brightness(1.08)}
.ofm_switch i::after{content:"";position:absolute;width:14px;height:14px;border-radius:50%}
.ofm_switch:active i::after{width:17px}
.ofm_switch[aria-checked="true"] i{background:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 85%,#000);box-shadow:inset 0 1px 3px rgb(0 0 0 / 12%)}
.ofm_switch[aria-checked="true"] i::after{transform:translateX(16px);background:#fff}
.ofm_switch[aria-checked="true"]:active i::after{transform:translateX(13px)}
.ofm_switch:focus-visible i{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent)}
.ofm_mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;padding:7px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);overflow-x:auto;white-space:pre;color:var(--dsw-alias-label-secondary)}
.ofm_callout{display:flex;gap:9px;padding:10px 12px;border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 9%,transparent);font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.ofm_error{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent)}
.ofm_stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:8px}
.ofm_stat{padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 78%,transparent);border:1px solid var(--dsw-alias-border-l1);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%)}
.ofm_stat b{display:block;font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.3px}
.ofm_stat span{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
    /* Portal announcements to body so a host stacking context cannot clip a fixed dialog. */
.ofm_scrim{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:var(--dsw-alias-bg-mask-1, rgb(0 0 0 / 32%));backdrop-filter:var(--dsw-mask-blur, blur(8px)) saturate(140%);-webkit-backdrop-filter:var(--dsw-mask-blur, blur(8px)) saturate(140%);animation:ofm-fadein .24s ease}
@keyframes ofm-fadein{from{opacity:0}to{opacity:1}}
.ofm_ann{width:min(620px,92vw);max-height:min(86vh,640px);border-radius:18px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 94%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 8%),0 28px 80px rgb(0 0 0 / 40%);overflow:hidden;display:flex;flex-direction:column;animation:ofm-popin .36s cubic-bezier(.16,1,.3,1)}
@keyframes ofm-popin{from{opacity:0;transform:translateY(16px) scale(.965)}to{opacity:1;transform:none}}
.ofm_annhead{padding:18px 22px 12px;display:flex;flex-direction:column;gap:8px;background:linear-gradient(150deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 8%,transparent),transparent 75%)}
.ofm_anntitle{margin:0;font-size:18px;font-weight:730;letter-spacing:-.4px}
.ofm_annsub{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.ofm_steps{display:flex;gap:6px;padding:0 22px 14px}
.ofm_step{height:3px;flex:1;border-radius:99px;background:var(--dsw-alias-border-l2);transition:background .3s ease}
.ofm_step[data-on="true"]{background:var(--dsw-alias-state-business-primary);box-shadow:0 0 6px color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent)}
.ofm_annbody{padding:2px 22px 18px;max-height:min(48vh,420px);overflow:auto;display:flex;flex-direction:column;gap:12px}
.ofm_annbody h3{margin:0;font-size:13.5px;font-weight:660}
.ofm_annbody p,.ofm_annbody li{font-size:12.5px;line-height:1.72;color:var(--dsw-alias-label-secondary);margin:0}
.ofm_annbody ul{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:5px}
.ofm_annfoot{padding:13px 22px;border-top:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent)}
.ofm_annfoot .spacer{margin-left:auto}
.ofm_disclaimersec{flex-direction:column;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}
.ofm_disclaimersec:first-of-type{border-top:0;padding-top:0}
.ofm_disclaimersec h3{font-size:13px;color:var(--dsw-alias-label-primary)}
.ofm_disclaimer{width:min(640px,92vw)}
.ofm_linkbtn{appearance:none;background:none;border:0;padding:2px 6px;font:inherit;font-size:11.5px;color:var(--dsw-alias-label-tertiary);cursor:pointer;border-radius:6px;text-decoration:underline;text-underline-offset:3px;text-decoration-color:color-mix(in srgb,currentColor 40%,transparent)}
.ofm_linkbtn:hover{color:var(--dsw-alias-label-secondary)}
.ofm_kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.ofm_kvc{padding:9px 12px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 74%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);display:flex;flex-direction:column;gap:3px}
.ofm_kvc b{font-size:12.5px;font-variant-numeric:tabular-nums}
.ofm_kvc span{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.ofm_two{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}
.ofm_news{display:flex;flex-direction:column;gap:10px}
.ofm_newsitem{display:flex;flex-direction:column;gap:7px;padding:13px 15px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 80%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);position:relative;transition:border-color .18s ease,transform .2s cubic-bezier(.32,.72,0,1),box-shadow .22s ease}
.ofm_newsitem:hover{transform:translateY(-1px);box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 8px 22px rgb(0 0 0 / 10%)}
.ofm_newsitem.unread{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent)}
.ofm_newsdot{position:absolute;top:14px;right:14px;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}
.ofm_newshead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-right:16px}
.ofm_newstitle{font-size:13px;font-weight:650;letter-spacing:-.1px}
.ofm_level{font-size:10.5px;font-weight:600;padding:2px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ofm_level.info{color:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,transparent)}
.ofm_level.update{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,transparent)}
.ofm_level.warn{color:var(--dsw-alias-state-warning-primary,#f0a441);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 9%,transparent)}
.ofm_level.urgent{color:#fff;background:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 85%,#000)}
.ofm_newsmeta{display:flex;gap:10px;font-size:11px;color:var(--dsw-alias-label-tertiary);flex-wrap:wrap}
.ofm_newsbody{font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.ofm_newsbody p{margin:0 0 6px}
.ofm_newsbody p:last-child{margin-bottom:0}
.ofm_newsbody h1,.ofm_newsbody h2,.ofm_newsbody h3,.ofm_newsbody h4{margin:6px 0 4px;font-size:13px;line-height:1.4}
.ofm_newsbody ul,.ofm_newsbody ol{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:3px}
.ofm_newsbody code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:1px 5px}
.ofm_newsbody pre{margin:4px 0;padding:8px 10px;border-radius:10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);overflow-x:auto}
.ofm_newsbody pre code{background:transparent;border:0;padding:0}
.ofm_newsbody blockquote{margin:4px 0;padding:2px 10px;border-left:3px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);color:var(--dsw-alias-label-tertiary)}
.ofm_newsbody img{max-width:100%;border-radius:8px}
.ofm_newsbody a{color:var(--dsw-alias-state-business-primary);text-decoration:none}
.ofm_newsbody a:hover{text-decoration:underline}
.ofm_newsbody table{border-collapse:collapse;font-size:12px}
.ofm_newsbody th,.ofm_newsbody td{border:1px solid var(--dsw-alias-border-l1);padding:3px 8px}
.ofm_newsbody hr{border:0;border-top:1px solid var(--dsw-alias-border-l1);margin:8px 0}
.ofm_newsbody mark{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 30%,transparent);border-radius:2px;padding:0 2px}
.ofm_upnotes{max-height:220px;overflow:auto;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.ofm_toasts{position:fixed;right:18px;bottom:18px;z-index:1200;display:flex;flex-direction:column;gap:10px;max-width:min(380px,calc(100vw - 36px));font-family:inherit}
.ofm_toast{position:relative;display:flex;flex-direction:column;gap:6px;padding:12px 14px 12px 16px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 94%,transparent);backdrop-filter:blur(14px) saturate(150%);-webkit-backdrop-filter:blur(14px) saturate(150%);box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 14px 40px rgb(0 0 0 / 26%);font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-primary);animation:ofm-toast-rise .32s cubic-bezier(.16,1,.3,1);overflow:hidden}
.ofm_toast{transform-origin:bottom right;will-change:transform}
.ofm_toast::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--dsw-alias-state-business-primary)}
.ofm_toast.warn::before{background:var(--dsw-alias-state-warning-primary,#f0a441)}
.ofm_toast.urgent::before{background:var(--dsw-alias-state-error-primary)}
.ofm_toast.warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 42%,var(--dsw-alias-border-l2))}
/* urgent 弹层的关闭倒计时提示：弱化、右对齐到按钮旁 */
.ofm_holdhint{font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ofm_toast.urgent{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--dsw-alias-border-l2))}
.ofm_toast .ofm_toasttitle{font-weight:660;font-size:12.5px;display:flex;align-items:center;gap:7px}
.ofm_toast .ofm_toastbody{color:var(--dsw-alias-label-secondary);max-height:180px;overflow:auto;overflow-wrap:anywhere}
.ofm_toast .ofm_toastbody p{margin:0 0 5px}
.ofm_toast .ofm_toastbody p:last-child{margin-bottom:0}
.ofm_toast .ofm_toastbody img{max-width:100%}
.ofm_toastactions{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}
.ofm_toastclose{margin-left:auto;background:transparent;border:0;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit;font-size:13px;padding:0 2px;transition:color .14s ease}
.ofm_toastclose:hover{color:var(--dsw-alias-label-primary)}
@keyframes ofm-toast-rise{from{opacity:0;transform:translateY(14px) scale(.97)}to{opacity:1;transform:none}}
.ofm_modal{width:min(520px,92vw);max-height:min(80vh,600px);border-radius:18px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 95%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 8%),0 28px 80px rgb(0 0 0 / 42%);display:flex;flex-direction:column;overflow:hidden;animation:ofm-popin .34s cubic-bezier(.16,1,.3,1)}
.ofm_modalhead{padding:17px 20px 11px;display:flex;align-items:center;gap:10px;font-size:15px;font-weight:720;letter-spacing:-.2px}
.ofm_modalbody{padding:4px 20px 16px;overflow:auto;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary)}
.ofm_modalbody p{margin:0 0 6px}
.ofm_modalfoot{display:flex;justify-content:flex-end;gap:8px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent)}
@media (max-width:720px){.ofm_sec_hint{margin-left:0;width:100%}.ofm_pills{margin-left:0;width:100%}}
/* 北辰 API 赞助横幅与桌面端分开布局。 */
.ofm_sponsor_banner{position:relative;display:grid;grid-template-columns:56px minmax(0,1fr) auto;align-items:center;gap:14px;padding:13px 16px;border:1px solid rgb(121 151 204 / 42%);border-radius:14px;overflow:hidden;background:linear-gradient(115deg,#0b1425 0%,#17253d 54%,#263654 100%);color:#f3f7ff;box-shadow:0 9px 20px rgb(12 24 49 / 20%),inset 0 1px 0 rgb(255 255 255 / 13%)}
.ofm_sponsor_banner::before{content:"";position:absolute;inset:0;pointer-events:none;opacity:.36;background-image:linear-gradient(rgb(126 164 225 / 15%) 1px,transparent 1px),linear-gradient(90deg,rgb(126 164 225 / 15%) 1px,transparent 1px);background-size:32px 32px;mask-image:linear-gradient(90deg,black,transparent 85%)}
.ofm_sponsor_banner::after{content:"";position:absolute;inset:auto -12% -80% 35%;height:180%;pointer-events:none;background:radial-gradient(ellipse,rgb(96 137 222 / 22%),transparent 68%);transform:rotate(-7deg)}
.ofm_sponsor_banner>*{position:relative;z-index:1}
.ofm_sponsor_logo{display:flex;flex-direction:column;align-items:center;justify-content:center;width:56px;height:56px;border-radius:14px;background:#f8fbff;color:#c8470b;box-shadow:0 5px 11px rgb(0 0 0 / 22%),inset 0 0 0 1px rgb(255 255 255 / 80%);transform:rotate(4deg);font-weight:800;letter-spacing:-1px;line-height:1}
.ofm_sponsor_logo span{font-size:16px}
.ofm_sponsor_logo small{margin-top:4px;padding-top:3px;border-top:1px solid currentColor;font-size:7px;letter-spacing:1px}
.ofm_sponsor_bannerbody{min-width:0}
.ofm_sponsor_kicker{display:inline-flex;align-items:center;padding:2px 8px;border:1px solid rgb(0 194 232 / 55%);border-radius:999px;background:rgb(0 144 186 / 18%);color:#38d9f4;font-size:10px;font-weight:700;letter-spacing:.2px}
.ofm_sponsor_banner h3{margin:4px 0 3px;color:#f6f8ff;font-size:clamp(17px,2vw,22px);font-weight:780;letter-spacing:-.45px;line-height:1.15}
.ofm_sponsor_banner p{max-width:75ch;margin:0;color:rgb(220 229 246 / 82%);font-size:10.5px;line-height:1.45}
.ofm_sponsor_cta{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-width:92px;padding:8px 12px;border:1px solid rgb(255 255 255 / 72%);border-radius:10px;background:linear-gradient(180deg,#f9fbff,#dfe8f7);box-shadow:0 4px 10px rgb(0 0 0 / 18%),inset 0 1px 0 #fff;color:#253651;font-size:11px;font-weight:750;text-decoration:none;white-space:nowrap;transition:transform .18s var(--ease-instrument),box-shadow .18s ease,filter .18s ease}
.ofm_sponsor_cta:hover{transform:translateY(-2px);filter:brightness(1.04);box-shadow:0 9px 20px rgb(0 0 0 / 24%),inset 0 1px 0 #fff}
.ofm_sponsor_cta:active{transform:translateY(0)}
.ofm_starbtn{position:relative;display:inline-flex;gap:7px;align-items:center;padding:7px 15px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);background:linear-gradient(140deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent),transparent 70%);color:var(--dsw-alias-state-business-primary);text-decoration:none;font-weight:650;font-size:12.5px;transition:transform .18s ease,box-shadow .22s ease,color .22s ease,background .22s ease;white-space:nowrap;overflow:hidden}
.ofm_starbtn:active svg{transform:rotate(72deg) scale(.94)}
.ofm_starbtn svg{width:14px;height:14px;fill:currentColor;transition:transform .3s cubic-bezier(.34,1.56,.64,1)}
.ofm_starbtn:hover{transform:translateY(-1px);box-shadow:0 8px 22px color-mix(in srgb,var(--dsw-alias-state-business-primary) 34%,transparent);background:linear-gradient(140deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 72%,#3ECFA0));color:#fff}
.ofm_starbtn:active{transform:scale(.97)}
.ofm_starbtn:hover svg{transform:rotate(-72deg) scale(1.12)}
.ofm_starbtn::after{content:"";position:absolute;top:0;bottom:0;width:38%;left:-45%;background:linear-gradient(100deg,transparent,rgb(255 255 255 / 34%),transparent);transform:skewX(-18deg);transition:left .55s ease}
.ofm_starbtn:hover::after{left:112%}
.ofm_starlink{display:inline-flex;align-items:center;gap:6px;text-decoration:none}
.ofm_tank{position:relative;width:206px;height:128px;border-radius:16px;overflow:hidden;flex:none;background:linear-gradient(180deg,rgba(127,166,255,.10),rgba(127,166,255,.03));box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l1)}
.ofm_tankwater{position:absolute;left:0;right:0;bottom:0;height:var(--lvl,0%);transition:height 1.4s cubic-bezier(.22,.61,.36,1)}
.ofm_tank.ok .ofm_tankwater{background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 72%,transparent),var(--dsw-alias-state-business-primary))}
.ofm_tank.busy .ofm_tankwater{background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 72%,transparent),var(--dsw-alias-state-warning-primary,#f0a441))}
.ofm_tank.over .ofm_tankwater{background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-state-error-primary) 72%,transparent),var(--dsw-alias-state-error-primary))}
.ofm_tankdeep{position:absolute;inset:0;overflow:hidden}
.ofm_wave{position:absolute;left:0;top:-6px;width:200%;height:7px;background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 8' preserveAspectRatio='none'%3E%3Cpath d='M0 4 Q15 0 30 4 T60 4 T90 4 T120 4 V8 H0Z' fill='rgba(255,255,255,.45)'/%3E%3C/svg%3E") repeat-x;background-size:60px 7px;animation:ofmwave 5.5s linear infinite}
.ofm_wave.w2{top:-4px;opacity:.45;animation-duration:8.5s;animation-direction:reverse}
@keyframes ofmwave{to{transform:translateX(60px)}}
.ofm_bubble{position:absolute;bottom:-8px;width:5px;height:5px;border-radius:50%;background:rgba(255,255,255,.5);opacity:0;animation:ofmbub 7s ease-in infinite}
.ofm_bubble.b1{left:14%;animation-delay:0s}
.ofm_bubble.b2{left:32%;width:3px;height:3px;animation-delay:2.2s;animation-duration:9s}
.ofm_bubble.b3{left:55%;animation-delay:4.1s}
.ofm_bubble.b4{left:71%;width:7px;height:7px;animation-delay:1.3s;animation-duration:8s}
.ofm_bubble.b5{left:86%;width:4px;height:4px;animation-delay:5.4s;animation-duration:10s}
@keyframes ofmbub{0%{transform:translateY(0);opacity:0}12%{opacity:.75}100%{transform:translateY(-136px);opacity:0}}
.ofm_fish{position:absolute;left:-34px;width:26px;height:13px;animation:ofmswim 12s linear infinite;will-change:transform;filter:drop-shadow(0 1px 2px rgb(0 0 0 / 18%))}
.ofm_fish.f1{bottom:14px}
.ofm_fish.f1 svg,.ofm_fish.f3 svg{transform:scaleX(-1)}
.ofm_fish.f2{bottom:44px;animation-duration:16s;animation-delay:-7s;animation-name:ofmswimrev}
.ofm_fish.f3{bottom:68px;width:19px;height:10px;animation-duration:9.5s;animation-delay:-3.5s}
.ofm_fish svg{display:block;width:100%;height:100%;fill:rgba(255,255,255,.82)}
@keyframes ofmswim{0%{transform:translateX(0)}100%{transform:translateX(270px)}}
@keyframes ofmswimrev{0%{transform:translateX(270px)}100%{transform:translateX(0)}}
.ofm_tankglass{position:absolute;inset:0;pointer-events:none;border-radius:16px;box-shadow:inset 0 0 0 1px rgba(255,255,255,.16),inset 0 18px 32px rgba(255,255,255,.06),inset 0 -12px 24px rgba(0,0,0,.10)}
.ofm_tankrays{position:absolute;inset:-30% -12%;pointer-events:none;opacity:.5;background:repeating-linear-gradient(104deg,rgb(255 255 255 / 7%) 0 9px,transparent 9px 30px);mix-blend-mode:soft-light;animation:ofmrays 11s ease-in-out infinite alternate}
@keyframes ofmrays{from{transform:translateX(-14px) rotate(-.4deg)}to{transform:translateX(14px) rotate(.4deg)}}
.ofm_tankshine{position:absolute;inset:0;pointer-events:none;background:linear-gradient(196deg,rgb(255 255 255 / 13%) 0%,transparent 32%)}
@media (prefers-reduced-motion:reduce){.ofm_wave,.ofm_bubble,.ofm_fish,.ofm_tankrays{animation:none}}
/* Decorative backdrop stays inside the plugin stacking context. */
@keyframes ofmdrift{0%{transform:translate3d(0,0,0) scale(1)}50%{transform:translate3d(3vw,2vh,0) scale(1.09)}100%{transform:translate3d(-3vw,-2vh,0) scale(.96)}}
.ofm_effect{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-size:10px;font-weight:650;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ofm_policy{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px}
.ofm_lane{display:grid;grid-template-columns:minmax(100px,1fr) auto auto;align-items:center;gap:6px;padding:7px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.ofm_lane[data-hidden="true"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 48%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 7%,var(--dsw-alias-bg-layer-1))}
.ofm_lane[data-selected="true"]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary) 48%,transparent)}
.ofm_lanename{display:flex;align-items:center;gap:6px;min-width:0;font-size:11.5px;font-weight:650}
.ofm_lanecount{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);font-weight:600}
.ofm_laneactions{display:flex;gap:5px;grid-column:1/-1}
.ofm_page{display:flex;flex-direction:column;gap:20px;animation:ofmpagein .4s cubic-bezier(.16,1,.3,1)}
@keyframes ofmpagein{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
/* 仅大块面使用背景模糊，小卡片使用半透明叠层。 */
.ofm_glass{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 68%,transparent);backdrop-filter:blur(16px) saturate(150%);-webkit-backdrop-filter:blur(16px) saturate(150%);border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 78%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 6%),0 12px 34px rgb(0 0 0 / 9%)}
.ofm_root .ofm_hero,.ofm_root .ofm_panel,.ofm_root .ofm_ann,.ofm_root .ofm_modal{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 70%,transparent);backdrop-filter:blur(18px) saturate(155%);-webkit-backdrop-filter:blur(18px) saturate(155%);box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 14px 40px rgb(0 0 0 / 10%)}
.ofm_tankrow{display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.ofm_tankside{flex:1;min-width:236px;display:flex;flex-direction:column;gap:11px;justify-content:center}
.ofm_tank.xl{width:264px;height:148px;border-radius:20px;box-shadow:inset 0 0 0 1px rgb(255 255 255 / 12%),0 16px 40px rgb(0 0 0 / 14%)}
.ofm_tank.xl .ofm_tankglass{border-radius:20px}
.ofm_chan{position:relative;display:flex;flex-direction:column;gap:12px;padding:16px 17px 15px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 78%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 1px 2px rgb(0 0 0 / 5%);overflow:hidden;transition:transform .22s cubic-bezier(.32,.72,0,1),box-shadow .24s ease,border-color .2s ease}
.ofm_chan::before{content:"";position:absolute;left:0;right:0;top:0;height:2px;background:linear-gradient(90deg,var(--chan-accent,var(--dsw-alias-state-business-primary)),transparent 78%);opacity:.95}
.ofm_chan:hover{transform:translateY(-3px);box-shadow:inset 0 1px 0 rgb(255 255 255 / 8%),0 18px 40px rgb(0 0 0 / 15%);border-color:color-mix(in srgb,var(--chan-accent,var(--dsw-alias-state-business-primary)) 55%,transparent)}
.ofm_chan.off{opacity:.62}
.ofm_chanhead{display:flex;align-items:center;gap:11px}
.ofm_chanlogo{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;flex:none;font-weight:800;font-size:13px;color:#fff;letter-spacing:-.3px;background:linear-gradient(150deg,var(--chan-accent,var(--dsw-alias-state-business-primary)),color-mix(in srgb,var(--chan-accent,var(--dsw-alias-state-business-primary)) 45%,#101828));box-shadow:0 6px 16px color-mix(in srgb,var(--chan-accent,var(--dsw-alias-state-business-primary)) 34%,transparent),inset 0 1px 0 rgb(255 255 255 / 22%)}
.ofm_chan:hover .ofm_chanlogo{transform:scale(1.06) rotate(-3deg);transition:transform .35s cubic-bezier(.34,1.56,.64,1)}
.ofm_chanlogo{transition:transform .35s cubic-bezier(.34,1.56,.64,1)}
.ofm_chanid{display:flex;flex-direction:column;gap:2px;min-width:0}
.ofm_chanid b{font-size:14px;font-weight:700;letter-spacing:-.2px}
.ofm_chanid span{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.ofm_chanstate{margin-left:auto;display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary);padding:3px 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 90%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 70%,transparent);white-space:nowrap}
.ofm_chanmeta{display:flex;gap:14px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.ofm_chanmeta b{color:var(--dsw-alias-label-secondary);font-weight:650;font-variant-numeric:tabular-nums}
.ofm_chanacts{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.ofm_acctlist{display:flex;flex-direction:column;gap:6px}
.ofm_acct{display:flex;align-items:center;flex-wrap:wrap;gap:9px;padding:7px 10px;border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 82%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 62%,transparent);font-size:12px;transition:border-color .16s ease,background .16s ease}
.ofm_acct:hover{border-color:var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 88%,transparent)}
.ofm_acct.pending{border-style:dashed}
.ofm_acctname{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px}
.ofm_acctmeta{font-size:10.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ofm_balanceerror{flex-basis:100%;overflow-wrap:anywhere;color:var(--dsw-alias-state-error-primary);font-size:11px}
.ofm_acctacts{margin-left:auto;display:flex;gap:5px;flex-wrap:wrap}
.ofm_modellist{display:flex;flex-direction:column;gap:4px;max-height:238px;overflow:auto;padding-right:2px}
.ofm_modelrow{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent);font-size:11.5px;transition:background .15s ease}
.ofm_modelrow:hover{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 85%,transparent)}
.ofm_modelrow.off{opacity:.5}
.ofm_modelrow .ofm_id{flex:1;min-width:0}
.ofm_tagpill{font-size:10px;font-weight:560;padding:1px 8px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 90%,transparent);color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ofm_tagpill.free{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent)}
.ofm_tagpill.dead{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
.ofm_chanfold{border-top:1px dashed color-mix(in srgb,var(--dsw-alias-border-l1) 85%,transparent);padding-top:10px;display:flex;flex-direction:column;gap:8px}
.ofm_foldtoggle{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary);background:transparent;border:0;cursor:pointer;font-family:inherit;padding:0;transition:color .15s ease}
.ofm_foldtoggle:hover svg{transform:translateY(1px)}
.ofm_foldtoggle:hover{color:var(--dsw-alias-label-primary)}
.ofm_foldtoggle svg{width:10px;height:10px;fill:currentColor;transition:transform .22s ease}
.ofm_foldtoggle[data-open="true"] svg{transform:rotate(90deg)}
/* Compact account and provider directories. */
.ofm_directoryhero{display:flex;flex-direction:column;gap:12px;padding:4px 0 16px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.ofm_directoryhero>.ofm_btn{align-self:flex-start}
.ofm_directoryhero h2{font-size:20px;letter-spacing:0;background:none;-webkit-text-fill-color:currentColor}
.ofm_directorytools{display:flex;align-items:end;flex-wrap:wrap;gap:10px}
.ofm_directorytools label{display:flex;flex-direction:column;gap:5px;font-size:11px;color:var(--dsw-alias-label-secondary);min-width:0;flex:1 1 140px}
.ofm_directorytools label:first-child{flex:3 1 220px}
.ofm_directorytools .ofm_input{width:100%;min-width:0;box-sizing:border-box}
.ofm_directory{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,310px),1fr));align-items:start;gap:10px}
.ofm_directorycount{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ofm_chan.compact{min-width:0;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);box-shadow:none;display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}
.ofm_chan.compact::before{display:none}
.ofm_chan.compact:hover{transform:none;box-shadow:none}
.ofm_chan.compact .ofm_chanhead{gap:8px;flex-wrap:wrap}
.ofm_chan.compact .ofm_chanid{flex:1;min-width:100px}
.ofm_chan.compact .ofm_chanlogo{width:32px;height:32px;border-radius:6px;letter-spacing:0;box-shadow:none;transform:none}
.ofm_chan.compact .ofm_chanid b{letter-spacing:0}
.ofm_chan.compact .ofm_chanmeta{gap:10px}
.ofm_directoryactions{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.ofm_directorydetail{display:flex;flex-direction:column;gap:10px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1);min-width:0}
.ofm_directorydetail .ofm_duo{grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr))}
.ofm_directorydetail .ofm_input{min-width:0;width:100%;box-sizing:border-box}
.ofm_subform{display:flex;flex-direction:column;gap:14px;padding:16px 0;border-block:1px solid var(--dsw-alias-border-l1);min-width:0}
.ofm_subform label{display:flex;flex-direction:column;gap:6px;min-width:0;font-size:12px}
.ofm_subform .ofm_input{box-sizing:border-box;border-radius:6px;width:100%;max-width:100%}
.ofm_subform textarea{resize:vertical;min-height:84px}
.ofm_subform .ofm_duo{grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr))}
.ofm_subscriptions .ofm_row{flex-wrap:wrap;min-width:0}
.ofm_subscriptions .ofm_btn{border-radius:6px;max-width:100%;white-space:normal;overflow-wrap:anywhere}
.ofm_subaccount{display:flex;flex-direction:column;gap:12px;padding:16px 0;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0;overflow-wrap:anywhere}
.ofm_subaccount h3{font-size:14px;font-weight:600;margin:0;letter-spacing:0}
.ofm_submeta{display:flex;flex-wrap:wrap;gap:8px 18px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.ofm_subwindows{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:14px}
.ofm_subwindow{display:flex;flex-direction:column;gap:5px;min-width:0;font-size:12px}
.ofm_subwindow strong{font-size:13px;font-variant-numeric:tabular-nums}
.ofm_subwindow progress{appearance:none;width:100%;height:5px;border:0;border-radius:2px;background:var(--dsw-alias-border-l1);accent-color:var(--dsw-alias-state-business-primary)}
.ofm_subwindow progress::-webkit-progress-bar{background:var(--dsw-alias-border-l1);border-radius:2px}
.ofm_subwindow progress::-webkit-progress-value{background:var(--dsw-alias-state-business-primary);border-radius:2px}
.ofm_submodels{display:flex;flex-wrap:wrap;gap:5px;margin:0;padding:0;list-style:none;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ofm_submodels li{max-width:100%;overflow-wrap:anywhere}
.ofm_submodels li+li::before{content:"/";padding-right:5px;color:var(--dsw-alias-label-tertiary)}
.ofm_subcandidates{padding:10px 0;display:flex;flex-direction:column;gap:10px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ofm_skel{position:relative;overflow:hidden;border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 60%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent);min-height:96px;animation:ofmpulse 1.8s ease-in-out infinite}
.ofm_skel::after{pointer-events:none;transform:translateX(-100%)}
@keyframes ofm-skel-shine{0%{transform:translateX(-100%)}60%,100%{transform:translateX(100%)}}
.ofm_skel::after{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent,rgb(255 255 255 / 8%) 42%,transparent 74%);animation:ofmshine 1.5s ease-in-out infinite}
@keyframes ofmshine{from{transform:translateX(-100%)}to{transform:translateX(100%)}}
@keyframes ofmpulse{0%,100%{opacity:1}50%{opacity:.55}}
.ofm_loginbody{display:flex;flex-direction:column;gap:14px}
.ofm_loginstep{display:flex;gap:11px;align-items:flex-start;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.ofm_loginstep b{flex:none;width:21px;height:21px;border-radius:50%;display:grid;place-items:center;font-size:11px;font-weight:650;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);color:var(--dsw-alias-state-business-primary)}
.ofm_scanline{animation:ofmscan 2.2s ease-in-out infinite}
@keyframes ofmscan{0%,100%{opacity:.35}50%{opacity:.85}}
.ofm_kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.ofm_kpi{display:flex;flex-direction:column;gap:6px;padding:15px 17px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 78%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 1px 2px rgb(0 0 0 / 5%)}
.ofm_kpi:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l2));box-shadow:inset 0 1px 0 rgb(255 255 255 / 8%),0 16px 36px rgb(0 0 0 / 13%)}
.ofm_kpilabel{font-size:11px;font-weight:560;letter-spacing:.4px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary)}
.ofm_kpivalue{font-size:25px;font-weight:760;letter-spacing:-.7px;line-height:1.15;font-variant-numeric:tabular-nums;background:linear-gradient(120deg,var(--dsw-alias-label-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-label-primary)));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.ofm_kpi:hover .ofm_kpivalue{transition:transform .3s cubic-bezier(.34,1.56,.64,1)}
.ofm_kpisub{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ofm_kpi.warn .ofm_kpivalue{-webkit-text-fill-color:var(--dsw-alias-state-warning-primary,#f0a441);background:none}
.ofm_chanlogo{padding:0;overflow:hidden}
.ofm_credittotal b{color:var(--dsw-alias-state-success-primary);font-variant-numeric:tabular-nums}
.ofm_creditbadge{display:inline-flex;align-items:center;gap:5px;font-size:10.5px;font-weight:600;padding:2px 9px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 9%,transparent);color:var(--dsw-alias-state-warning-primary,#f0a441);white-space:nowrap}
.ofm_creditbadge.strong{max-width:100%;white-space:normal;overflow-wrap:anywhere;color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,transparent)}
@media (max-width:760px){.ofm_tank.xl{width:100%;max-width:340px}}
/* 跟随系统减少动态效果设置。 */
/* —— 交互锚点增强：激活态 / 状态色 / 加载态（additive，不改既有规则） —— */
/* 渠道卡：随接入状态着色顶部 hairline 与外发光（已接入=品牌色、关闭=灰、待接入=琥珀弱化） */
.ofm_chan[data-state="on"]::before{background:linear-gradient(90deg,var(--chan-accent,var(--dsw-alias-state-business-primary)),color-mix(in srgb,var(--chan-accent,var(--dsw-alias-state-business-primary)) 30%,transparent));opacity:1}
.ofm_chan[data-state="on"]{border-color:color-mix(in srgb,var(--chan-accent,var(--dsw-alias-state-business-primary)) 34%,var(--dsw-alias-border-l2))}
.ofm_chan[data-state="idle"]::before{background:linear-gradient(90deg,var(--dsw-alias-state-warning-primary,#f0a441),transparent);opacity:.6}
.ofm_chan[data-state="off"]::before{background:linear-gradient(90deg,var(--dsw-alias-label-tertiary),transparent);opacity:.5}
/* 按钮：异步进行中显示内联 spinner（aria-busy 锚点，文字仍保留占位避免布局跳动） */
.ofm_btn[aria-busy="true"]{position:relative;color:transparent !important;pointer-events:none}
.ofm_btn[aria-busy="true"]::after{content:"";position:absolute;left:50%;top:50%;width:13px;height:13px;margin:-6.5px 0 0 -6.5px;border-radius:50%;border:2px solid color-mix(in srgb,currentColor 30%,var(--dsw-alias-label-secondary));border-top-color:var(--dsw-alias-label-primary);animation:ofm-btn-spin .7s linear infinite}
@keyframes ofm-btn-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ofm_root *,.ofm_root *::before,.ofm_root *::after{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important}}
.ofm_glass{transition:border-color .22s var(--ease-instrument),box-shadow .26s var(--ease-instrument),transform .22s var(--ease-instrument),background .22s var(--ease-instrument)}
.ofm_glass:hover{border-color:color-mix(in srgb,var(--dsw-alias-border-l2) 92%,var(--dsw-alias-state-business-primary));box-shadow:0 1px 2px rgb(0 0 0 / 5%),0 10px 28px -14px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}
.ofm_kpi{transition:border-color .22s var(--ease-instrument),transform .22s var(--ease-instrument),box-shadow .26s var(--ease-instrument)}
.ofm_kpi:hover{transform:translateY(-1px)}
.ofm_kpivalue{transition:transform .3s var(--ease-settle),color .2s var(--ease-instrument);display:inline-block}
.ofm_kpi:hover .ofm_kpivalue{transform:translateY(-1px) scale(1.015);color:var(--dsw-alias-label-primary)}
.ofm_table tbody tr{transition:background .14s var(--ease-instrument)}
.ofm_seg button,.ofm_chip{transition:background .2s var(--ease-instrument),color .2s var(--ease-instrument),border-color .2s var(--ease-instrument),box-shadow .22s var(--ease-settle)}
.ofm_minibtn{transition:transform .14s var(--ease-instrument),border-color .18s var(--ease-instrument),color .18s var(--ease-instrument),background .18s var(--ease-instrument)}
.ofm_minibtn:active:not(:disabled){transform:scale(.98);transition-duration:.09s}
.ofm_root input,.ofm_root select,.ofm_root textarea{transition:border-color .18s var(--ease-instrument),box-shadow .2s var(--ease-instrument),background .18s var(--ease-instrument)}
@media (prefers-reduced-motion:reduce){.ofm_glass,.ofm_kpi,.ofm_kpivalue,.ofm_minibtn{transition:none!important}.ofm_kpi:hover,.ofm_kpi:hover .ofm_kpivalue{transform:none}}

/* 旧版控件使用宿主令牌，预留暗色和亮色的不同对比度。 */

/* 面板和卡片的边缘纹理。 */

.ofm_root .ofm_panel{
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%), inset 0 -14px 28px -18px rgb(0 0 0 / 16%) !important;
  transition: border-color .22s var(--ease-instrument), box-shadow .26s var(--ease-instrument), transform .22s var(--ease-instrument) !important;
}
.ofm_root .ofm_card{
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%), inset 0 -12px 24px -16px rgb(0 0 0 / 14%) !important;
  transition: transform .22s var(--ease-instrument), box-shadow .26s var(--ease-instrument), border-color .2s var(--ease-instrument) !important;
}

.ofm_root .ofm_card:hover{
  transform: translateY(-1px) !important;
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 58%, var(--dsw-alias-border-l2)) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 11%), inset 0 -12px 24px -16px rgb(0 0 0 / 10%) !important;
}

/* 按钮按下快于释放。 */

.ofm_root .ofm_btn{
  position: relative !important;
  overflow: hidden !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%) !important;
  transition: transform .16s var(--ease-settle), border-color .2s var(--ease-instrument), background .2s var(--ease-instrument), box-shadow .2s var(--ease-instrument), opacity .16s var(--ease-instrument) !important;
}
.ofm_root .ofm_btn::after{
  content: "" !important;
  position: absolute !important;
  top: 0 !important; bottom: 0 !important;
  left: -60% !important; width: 42% !important;
  background: linear-gradient(100deg, transparent, rgb(255 255 255 / 14%), transparent) !important;
  transform: skewX(-18deg) !important;
  transition: left .5s var(--ease-instrument) !important;
  pointer-events: none !important;
}

.ofm_root .ofm_btn:hover:not(:disabled){
  transform: translateY(-1px) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%) !important;
}
.ofm_root .ofm_btn:hover:not(:disabled)::after{
  left: 118% !important;
}

.ofm_root .ofm_btn:active:not(:disabled){
  transform: scale(.985) !important;
  transition-duration: .09s !important;
  box-shadow: inset 0 2px 5px rgb(0 0 0 / 14%), inset 0 1px 0 rgb(255 255 255 / 3%) !important;
}

.ofm_root .ofm_btn.primary{
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 22%), inset 0 -10px 18px -12px rgb(0 0 0 / 24%) !important;
}
.ofm_root .ofm_btn.primary:hover:not(:disabled){
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%), inset 0 -10px 18px -12px rgb(0 0 0 / 18%) !important;
}

/* 仅数据表格展示行首状态线。 */

.ofm_root .ofm_table tbody tr{
  transition: background .16s var(--ease-instrument) !important;
}
.ofm_root .ofm_table tbody tr td:first-child{
  position: relative !important;
}
.ofm_root .ofm_table tbody tr td:first-child::before{
  content: "" !important;
  position: absolute !important;
  left: 0 !important; top: 6px !important; bottom: 6px !important;
  width: 2px !important; border-radius: 2px !important;
  background: var(--dsw-alias-state-business-primary) !important;
  transform: scaleY(0) !important;
  transform-origin: center !important;
  opacity: 0 !important;
  transition: transform .16s var(--ease-instrument), opacity .12s var(--ease-instrument) !important;
  pointer-events: none !important;
}
.ofm_root .ofm_table tbody tr:hover td:first-child::before{
  transform: scaleY(1) !important;
  opacity: 1 !important;
}
/* 表格数字采用等宽数字，避免数值变化时跳动。 */
.ofm_root .ofm_table td{
  font-variant-numeric: tabular-nums !important;
}
/* 离散关键帧模拟分步变化。 */
@keyframes pl5-tick{
  0%,24%{ transform: translateY(0); }
  25%,54%{ transform: translateY(-1.5px); }
  55%,79%{ transform: translateY(-.75px); }
  80%,100%{ transform: translateY(0); }
}

/* 亮色模式减弱高光。 */

/* 减少动态效果时保留状态反馈。 */
@media (prefers-reduced-motion: reduce){

  .ofm_root .ofm_card,
  .ofm_root .ofm_panel,
  .ofm_root .ofm_btn,
  .ofm_root .ofm_table tbody tr,
  .ofm_root .ofm_table tbody tr td:first-child::before,
  .ofm_root .ofm_switch i,
  .ofm_root .ofm_switch i::after,
  .ofm_root .ofm_seg button,
  .ofm_root .ofm_stat,
  .ofm_root .ofm_kvc,
  .ofm_root .ofm_input,
  .ofm_root .ofm_starbtn,
  .ofm_root .ofm_chanlogo{
    transition: border-color .12s ease, background .12s ease, box-shadow .12s ease, opacity .12s ease, color .12s ease !important;
  }

  .ofm_root .ofm_card:hover,
  .ofm_root .ofm_btn:hover:not(:disabled),
  .ofm_root .ofm_btn:active:not(:disabled),
  .ofm_root .ofm_stat:hover,
  .ofm_root .ofm_kvc:hover,
  .ofm_root .ofm_seg button:active:not([aria-pressed="true"]),
  .ofm_root .ofm_starbtn:active,
  .ofm_root .ofm_chan:hover .ofm_chanlogo{
    transform: none !important;
  }

  .ofm_root .ofm_switch:active i::after{
    width: 14px !important;
  }

  .ofm_root .ofm_btn::after,
  .ofm_root .ofm_starbtn::after{
    content: none !important;
  }

  .ofm_root .ofm_dot.ok{
    animation: none !important;
    opacity: 1 !important;
  }

  .ofm_root .ofm_kpi:hover .ofm_kpivalue,
  .ofm_root .ofm_stat:hover b{
    animation: none !important;
  }
}

/* 输入控件与状态徽章。 */

.ofm_root .ofm_input{
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 6%), inset 0 2px 6px -2px rgb(0 0 0 / 10%) !important;
  transition: border-color .18s var(--ease-instrument), box-shadow .2s var(--ease-instrument), background .18s var(--ease-instrument) !important;
}
.ofm_root .ofm_input:hover{
  border-color: color-mix(in srgb, var(--dsw-alias-border-l2) 55%, var(--dsw-alias-state-business-primary)) !important;
}
.ofm_root .ofm_input:focus{
  border-color: var(--dsw-alias-state-business-primary) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 6%), inset 0 2px 6px -2px rgb(0 0 0 / 8%), 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent) !important;
}

.ofm_root .ofm_switch i{
  box-shadow: inset 0 1px 3px rgb(0 0 0 / 10%), inset 0 -1px 0 rgb(255 255 255 / 4%) !important;
  transition: background .22s var(--ease-instrument), border-color .22s var(--ease-instrument), box-shadow .22s var(--ease-instrument) !important;
}
.ofm_root .ofm_switch i::after{
  background: var(--dsw-alias-label-primary) !important;
  box-shadow: 0 1px 3px rgb(0 0 0 / 28%), inset 0 1px 0 rgb(255 255 255 / 20%) !important;
  transition: transform .28s var(--ease-settle), background .2s var(--ease-instrument), width .14s var(--ease-instrument) !important;
}
.ofm_root .ofm_switch[aria-checked="true"] i{
  box-shadow: inset 0 1px 3px rgb(0 0 0 / 14%), inset 0 -1px 0 rgb(255 255 255 / 8%) !important;
}
.ofm_root .ofm_switch[aria-checked="true"] i::after{
  background: var(--dsw-alias-label-on-accent, #fff) !important;
}
.ofm_root .ofm_switch:active i::after{
  width: 17px !important;
}

.ofm_root .ofm_pill,
.ofm_root .ofm_tag,
.ofm_root .ofm_chip,
.ofm_root .ofm_chantag{
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 5%) !important;
  transition: border-color .2s var(--ease-instrument), color .2s var(--ease-instrument), background .2s var(--ease-instrument), transform .18s var(--ease-settle) !important;
}
.ofm_root .ofm_badge{
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 6%) !important;
  transition: border-color .2s var(--ease-instrument), color .2s var(--ease-instrument), background .2s var(--ease-instrument) !important;
}

@keyframes pl5-dot-breathe{
  0%,100%{ opacity:1; }
  50%{ opacity:.45; }
}
.ofm_root .ofm_dot.ok{
  animation: pl5-dot-breathe 2.4s cubic-bezier(.4,0,.6,1) infinite !important;
}

.ofm_root .ofm_seg button[aria-pressed="true"]{
  box-shadow: 0 1px 3px rgb(0 0 0 / 10%), inset 0 1px 0 rgb(255 255 255 / 8%) !important;
  transition: color .18s var(--ease-instrument), background .18s var(--ease-instrument), box-shadow .2s var(--ease-settle) !important;
}
.ofm_root .ofm_seg button:active:not([aria-pressed="true"]){
  transform: scale(.97) !important;
}

/* 原生滚动条、选区、光标和焦点。 */

.ofm_root ::-webkit-scrollbar-thumb{
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 30%, transparent) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%), inset 0 -1px 0 rgb(0 0 0 / 10%) !important;
  transition: background .2s var(--ease-instrument) !important;
}
.ofm_root ::-webkit-scrollbar-thumb:hover{
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 48%, transparent) !important;
}

.ofm_root ::selection{
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent) !important;
}

.ofm_root input, .ofm_root textarea{
  caret-color: var(--dsw-alias-state-business-primary) !important;
}

.ofm_root :focus-visible{
  outline: 2px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 72%, transparent) !important;
  outline-offset: 2px !important;
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent) !important;
  transition: none !important;
}

/* 面板纹理与亮色高光。 */

.ofm_root .ofm_panel{
  background:
    repeating-linear-gradient(115deg, rgb(255 255 255 / 4.5%) 0 1px, transparent 1px 2.5px) padding-box,
    color-mix(in srgb, var(--dsw-alias-bg-layer-2) 86%, transparent) !important;
}
.ofm_root .ofm_card{
  background:
    repeating-linear-gradient(115deg, rgb(255 255 255 / 4.5%) 0 1px, transparent 1px 2.5px) padding-box,
    color-mix(in srgb, var(--dsw-alias-bg-layer-3) 84%, transparent) !important;
}
@media not (prefers-color-scheme: dark){
  .ofm_root .ofm_panel,
  .ofm_root .ofm_card{
    background:
      repeating-linear-gradient(115deg, rgb(255 255 255 / 4%) 0 1px, transparent 1px 2.5px) padding-box,
      color-mix(in srgb, var(--dsw-alias-bg-layer-2) 90%, transparent) !important;
  }
  .ofm_root .ofm_card{
    background:
      repeating-linear-gradient(115deg, rgb(255 255 255 / 4%) 0 1px, transparent 1px 2.5px) padding-box,
      color-mix(in srgb, var(--dsw-alias-bg-layer-3) 88%, transparent) !important;
  }
}

@media not (prefers-color-scheme: dark){
  .ofm_root .ofm_panel{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 34%), inset 0 -14px 28px -18px rgb(0 0 0 / 6%) !important;
  }
  .ofm_root .ofm_card{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 38%), inset 0 -12px 24px -16px rgb(0 0 0 / 5%) !important;
  }
  .ofm_root .ofm_card:hover{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 42%), inset 0 -12px 24px -16px rgb(0 0 0 / 4%) !important;
  }
  .ofm_root .ofm_btn{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 36%) !important;
  }
  .ofm_root .ofm_btn:hover:not(:disabled){
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 44%) !important;
  }
  .ofm_root .ofm_pill,
  .ofm_root .ofm_tag,
  .ofm_root .ofm_chip,
  .ofm_root .ofm_chantag,
  .ofm_root .ofm_badge{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 30%) !important;
  }
  .ofm_root .ofm_input{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 34%), inset 0 2px 6px -2px rgb(0 0 0 / 6%) !important;
  }
}

/* 只装饰数据表，不影响公告正文中的表格。 */
.ofm_root .ofm_stat,
.ofm_root .ofm_kvc{
  transition: border-color .2s var(--ease-instrument), box-shadow .22s var(--ease-instrument), transform .2s var(--ease-settle) !important;
}
.ofm_root .ofm_stat:hover,
.ofm_root .ofm_kvc:hover{
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 38%, var(--dsw-alias-border-l1)) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%) !important;
  transform: translateY(-1px) !important;
}

/* 独立按钮和渠道标记沿用宿主色。 */
.ofm_root .ofm_starbtn{
  transition: transform .16s var(--ease-settle), box-shadow .2s var(--ease-instrument), color .2s var(--ease-instrument), background .2s var(--ease-instrument) !important;
}
.ofm_root .ofm_starbtn:hover{
  background: linear-gradient(140deg, var(--dsw-alias-state-business-primary), color-mix(in srgb, var(--dsw-alias-state-business-primary) 76%, var(--dsw-alias-label-primary))) !important;
  color: var(--dsw-alias-label-on-accent, #fff) !important;
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent), 0 6px 16px color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent) !important;
}
.ofm_root .ofm_starbtn:active{
  transform: scale(.97) !important;
}

.ofm_root .ofm_starbtn::after{
  transition: left .5s var(--ease-instrument) !important;
}

.ofm_root .ofm_chanlogo{
  color: var(--dsw-alias-label-on-accent, #fff) !important;
  background: linear-gradient(150deg, var(--chan-accent, var(--dsw-alias-state-business-primary)), color-mix(in srgb, var(--chan-accent, var(--dsw-alias-state-business-primary)) 52%, var(--dsw-alias-bg-layer-3))) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 24%), inset 0 -8px 14px -10px rgb(0 0 0 / 22%) !important;
  transition: transform .3s var(--ease-settle) !important;
}
.ofm_root .ofm_chan:hover .ofm_chanlogo{
  transform: scale(1.05) rotate(-2deg) !important;
}

/* 色板由 SEASON 写入，选中态在此覆盖。 */
.ofm_root .ofm_swatch{
  border-radius: 3px !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 30%), inset 0 -1px 0 rgb(0 0 0 / 16%) !important;
}

.ofm_root .ofm_chip[aria-pressed="true"]{
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent) !important;
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent) !important;
  color: var(--dsw-alias-state-business-primary) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%) !important;
}

.ofm_root .ofm_chan::before{
  height: 2px !important;
  box-shadow: 0 1px 0 rgb(255 255 255 / 6%) !important;
}
.ofm_root .ofm_chan[data-state="on"]{
  border-color: color-mix(in srgb, var(--chan-accent, var(--dsw-alias-state-business-primary)) 30%, var(--dsw-alias-border-l2)) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%) !important;
}

/* KPI 和统计值复用数字动画。 */

.ofm_root .ofm_kpivalue,
.ofm_root .ofm_stat b{
  display: inline-block !important;
}
.ofm_root .ofm_kpi:hover .ofm_kpivalue,
.ofm_root .ofm_stat:hover b{
  animation: pl5-tick .34s var(--ease-instrument) 1 !important;
}
/* Directory and routing surfaces. Backwards fill keeps hover transforms available. */
.ofm_rise{animation:ofmrisein .22s cubic-bezier(.22,.61,.36,1) backwards}
@keyframes ofmrisein{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.ofm_duo{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(272px,100%),1fr));gap:12px;align-items:start}
.ofm_duo>*{min-width:0}
.ofm_picklist{display:grid;grid-template-columns:repeat(auto-fill,minmax(228px,1fr));gap:8px;max-height:330px;overflow:auto;padding:2px}
.ofm_pickrow{display:flex;flex-direction:column;gap:5px;align-items:stretch;text-align:left;font:inherit;padding:9px 11px;border-radius:11px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 62%,transparent);color:var(--dsw-alias-label-primary);cursor:pointer;transition:border-color .16s ease,background .16s ease,transform .16s ease}
.ofm_pickrow:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary);transform:translateY(-1px)}
.ofm_pickrow[aria-pressed="true"]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)}
.ofm_pickrow:disabled{opacity:.55;cursor:default}
.ofm_pickhead{display:flex;align-items:center;gap:7px;min-width:0}
.ofm_pickhead b{font-size:12.5px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_pickmeta{display:flex;gap:7px;flex-wrap:wrap;font-size:10.5px;color:var(--dsw-alias-label-tertiary);min-width:0}
.ofm_picknote{font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.ofm_meter{height:9px;border-radius:99px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);overflow:hidden}
.ofm_meter i{display:block;height:100%;border-radius:99px;background:linear-gradient(90deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,transparent),var(--dsw-alias-state-business-primary));transition:width .55s cubic-bezier(.22,.61,.36,1)}
.ofm_member{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 82%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 58%,transparent);font-size:11.5px;transition:border-color .16s ease,background .16s ease}
.ofm_member .ofm_id{flex:1;min-width:0}
.ofm_snippet{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.6;padding:9px 11px;border-radius:10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:pre;overflow:auto;max-height:230px}
@media (max-width:600px){.ofm_duo{grid-template-columns:1fr}.ofm_picklist{grid-template-columns:1fr}.ofm_member{flex-wrap:wrap}}
@media (prefers-reduced-motion:reduce){.ofm_rise,.ofm_page{animation:none}.ofm_pickrow,.ofm_member,.ofm_meter i,.ofm_card,.ofm_kpi,.ofm_chan{transition:none}.ofm_root .ofm_card:hover,.ofm_pickrow:hover:not(:disabled){transform:none}}

/* Recommendation cards. Reduced motion uses the shared fallback. */
.ofm_recogrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:14px;align-items:stretch}
.ofm_recocard{position:relative;display:flex;flex-direction:column;gap:12px;padding:18px;border-radius:18px;border:1px solid var(--dsw-alias-border-l2);background:linear-gradient(168deg,color-mix(in srgb,var(--dsw-alias-bg-layer-3) 86%,transparent),color-mix(in srgb,var(--dsw-alias-bg-layer-2) 80%,transparent));box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 2px 8px rgb(0 0 0 / 5%),0 14px 34px color-mix(in srgb,var(--dsw-alias-state-business-primary) 6%,transparent);overflow:hidden;animation:ofm-reco-in .5s var(--ease-instrument) backwards;animation-delay:calc(var(--i,0)*90ms);transition:transform .24s var(--ease-instrument),box-shadow .28s ease,border-color .2s ease}
.ofm_recocard::before{content:"";position:absolute;inset:-45% 45% 50% -35%;pointer-events:none;opacity:0;background:radial-gradient(58% 58% at 32% 32%,color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent),transparent 72%);transition:opacity .4s ease}
.ofm_recocard:hover::before{opacity:1}
.ofm_recocard:hover{transform:translateY(-3px);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-border-l2));box-shadow:inset 0 1px 0 rgb(255 255 255 / 10%),0 18px 44px color-mix(in srgb,var(--dsw-alias-state-business-primary) 15%,transparent)}
@keyframes ofm-reco-in{from{opacity:0;transform:translateY(16px) scale(.985)}to{opacity:1;transform:none}}
.ofm_recotop{display:flex;align-items:center;gap:11px;min-width:0}
.ofm_recomark{display:flex;align-items:center;justify-content:center;width:42px;height:42px;flex:none;border-radius:13px;color:var(--dsw-alias-label-on-accent,#fff);background:linear-gradient(145deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-label-primary)));box-shadow:inset 0 1px 0 rgb(255 255 255 / 28%),0 4px 12px color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,transparent);transition:transform .3s var(--ease-settle)}
.ofm_recomark svg{width:22px;height:22px;fill:currentColor}
.ofm_recocard:hover .ofm_recomark{transform:rotate(-4deg) scale(1.06)}
.ofm_recoid{display:flex;flex-direction:column;gap:2px;min-width:0}
.ofm_reconame{font-size:15px;font-weight:700;letter-spacing:-.2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_recorepo{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_recobadge{margin-left:auto;flex:none;font-size:10.5px;font-weight:650;padding:3px 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);color:var(--dsw-alias-state-business-primary);white-space:nowrap}
.ofm_recotagline{margin:0;font-size:13.5px;font-weight:650;line-height:1.5;letter-spacing:-.1px}
.ofm_recobody{margin:0;flex:1;font-size:12px;line-height:1.75;color:var(--dsw-alias-label-secondary)}
.ofm_recochips{display:flex;gap:6px;flex-wrap:wrap}
.ofm_recochip{font-size:10.5px;padding:3px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 66%,transparent);color:var(--dsw-alias-label-secondary);transition:border-color .16s ease,color .16s ease,transform .16s ease}
.ofm_recochip:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l1));color:var(--dsw-alias-label-primary);transform:translateY(-1px)}
.ofm_recofoot{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:auto;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1)}
.ofm_recofacts{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.ofm_recofact{display:flex;align-items:baseline;gap:5px}
.ofm_recofact b{font-size:13.5px;font-weight:700;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.ofm_recoacts{display:flex;gap:8px;align-items:center;margin-left:auto}
.ofm_recogo{display:inline-flex;align-items:center;gap:6px;padding:9px 14px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 58%,transparent);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600;text-decoration:none;white-space:nowrap;transition:border-color .16s ease,color .16s ease,transform .16s ease,background .16s ease}
.ofm_recogo:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 50%,var(--dsw-alias-border-l2));color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 82%,transparent);transform:translateY(-1px)}
.ofm_recogo svg{width:12px;height:12px;fill:currentColor;opacity:.7;transition:transform .2s var(--ease-instrument)}
.ofm_recogo:hover svg{transform:translateX(2px)}
.ofm_recostar{position:relative;display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;overflow:hidden;font-size:13px;font-weight:700;letter-spacing:.1px;text-decoration:none;white-space:nowrap;color:var(--dsw-alias-label-on-accent,#fff);background:linear-gradient(135deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 58%,var(--dsw-alias-label-primary)));box-shadow:inset 0 1px 0 rgb(255 255 255 / 26%),0 6px 18px color-mix(in srgb,var(--dsw-alias-state-business-primary) 28%,transparent);transition:transform .18s var(--ease-settle),box-shadow .24s var(--ease-instrument),filter .2s ease}
.ofm_recostar:hover{transform:translateY(-2px) scale(1.02);filter:saturate(1.06);box-shadow:inset 0 1px 0 rgb(255 255 255 / 32%),0 12px 28px color-mix(in srgb,var(--dsw-alias-state-business-primary) 34%,transparent)}
.ofm_recostar:active{transform:scale(.97)}
.ofm_recostar svg{width:16px;height:16px;fill:currentColor;transition:transform .5s var(--ease-settle)}
.ofm_recostar:hover svg{transform:rotate(72deg) scale(1.15)}
.ofm_recostar::after{content:"";position:absolute;top:0;bottom:0;width:36%;left:-45%;pointer-events:none;background:linear-gradient(100deg,transparent,rgb(255 255 255 / 38%),transparent);transform:skewX(-18deg);transition:left .6s var(--ease-instrument)}
.ofm_recostar:hover::after{left:115%}
.ofm_recostarring{position:absolute;inset:0;border-radius:inherit;pointer-events:none;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,transparent);animation:ofm-reco-ring 2.8s var(--ease-instrument) infinite}
@keyframes ofm-reco-ring{0%{opacity:.6;transform:scale(1)}70%,100%{opacity:0;transform:scale(1.22)}}
.ofm_recoglow{position:absolute;inset:-50% -12% auto;height:175%;z-index:0;pointer-events:none;background:radial-gradient(42% 52% at 24% 62%,color-mix(in srgb,var(--dsw-alias-state-business-primary) 15%,transparent),transparent 70%),radial-gradient(38% 46% at 78% 38%,color-mix(in srgb,var(--dsw-alias-state-success-primary) 11%,transparent),transparent 72%);filter:blur(10px);animation:ofm-reco-aurora 18s ease-in-out infinite alternate}
@keyframes ofm-reco-aurora{from{transform:translate3d(-3%,1%,0) scale(1)}to{transform:translate3d(3%,-2%,0) scale(1.08)}}
.ofm_reconote{margin:0;font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary)}
@media (max-width:600px){.ofm_recogrid{grid-template-columns:1fr}.ofm_recoacts{width:100%;margin-left:0}}
@media (prefers-reduced-motion:reduce){.ofm_recocard,.ofm_recostar,.ofm_recogo,.ofm_recochip,.ofm_recomark{animation:none;transition:border-color .12s ease,background .12s ease,box-shadow .12s ease,opacity .12s ease,color .12s ease}.ofm_recocard:hover,.ofm_recostar:hover,.ofm_recostar:active,.ofm_recogo:hover,.ofm_recochip:hover,.ofm_recocard:hover .ofm_recomark{transform:none}.ofm_recostar::after,.ofm_recostarring,.ofm_recoglow{display:none}}

/* 装饰特效默认关闭；鱼缸独立保留。布局用的 transform 不受影响。 */
.ofm_root[data-ofm-effects="off"]::before{content:none}
.ofm_root[data-ofm-effects="off"],
.ofm_root[data-ofm-effects="off"] :not(.ofm_tank):not(.ofm_tank *){
 backdrop-filter:none!important;-webkit-backdrop-filter:none!important;filter:none!important;will-change:auto!important;
}
.ofm_root[data-ofm-effects="off"] :not(.ofm_tank):not(.ofm_tank *)::before,
.ofm_root[data-ofm-effects="off"] :not(.ofm_tank):not(.ofm_tank *)::after{
 filter:none!important;
}
.ofm_root[data-ofm-effects="off"] :is(.ofm_panel,.ofm_hero,.ofm_glass){background:var(--dsw-alias-bg-layer-2)!important}
.ofm_root[data-ofm-effects="off"] :is(.ofm_recoglow,.ofm_recostarring){display:none!important}
.ofm_root[data-ofm-effects="off"] :is(.ofm_directory>*,.ofm_extgrid>.ofm_extcard,.ofm_recocard,.ofm_recostar,.ofm_recogo,.ofm_recochip,.ofm_recomark,.ofm_newsitem,.ofm_subaccount){animation:none!important}
.ofm_root[data-ofm-effects="off"] :is(.ofm_btn,.ofm_starbtn)::after{content:none!important}
.ofm_tank[data-ofm-motion="off"] *{animation-play-state:paused!important}
.ofm_root[data-ofm-active="false"] *,
.ofm_root[data-ofm-active="false"] *::before,
.ofm_root[data-ofm-active="false"] *::after{animation-play-state:paused!important}
@media(prefers-reduced-motion:reduce){
 .ofm_root *,.ofm_root *::before,.ofm_root *::after{animation:none!important;transition:none!important}
}

.ofm_root.ofm_shell{letter-spacing:0}
.ofm_modelworkspace{min-width:0;gap:12px}
.ofm_workspaceview{min-width:0;animation:ofm_workspaceview_in .28s ease}
.ofm_workspaceview[hidden]{display:none}
.ofm_workspacetabs{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ofm_workspacetab{position:relative;display:inline-flex;align-items:center;min-block-size:40px;font:inherit;font-size:12px;font-weight:600;letter-spacing:0;cursor:pointer;padding:8px 14px;border:1px solid transparent;border-radius:8px;color:var(--dsw-alias-label-secondary);background:transparent;transition:color .18s ease,background-color .18s ease,border-color .18s ease}
.ofm_workspacetab::after{content:"";position:absolute;left:14px;right:14px;bottom:-9px;height:2px;border-radius:2px 2px 0 0;background:var(--dsw-alias-state-business-primary);transform:scaleX(0);transform-origin:center;transition:transform .24s cubic-bezier(.3,.7,.3,1)}
.ofm_workspacetab:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.ofm_workspacetab[aria-selected="true"]{background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.ofm_workspacetab[aria-selected="true"]::after{transform:scaleX(1)}
.ofm_workspacetab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
@keyframes ofm_workspaceview_in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.ofm_enginebar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;min-height:32px;margin-bottom:0}
.ofm_enginebar h2{display:flex;align-items:center;gap:9px;margin:0;font-size:18px;font-weight:650}
.ofm_enginebar h2::before{content:"";width:9px;height:9px;border-radius:3px;flex:none;background:linear-gradient(135deg,var(--dsw-alias-state-business-primary),var(--dsw-alias-state-success-primary))}
.ofm_engineworkspace{gap:8px}
.ofm_enginepanel{position:static;display:flex;flex-direction:column;gap:8px;box-sizing:border-box;width:100%;max-width:none;max-height:none;min-width:0;margin:0;padding:0;border:0;background:transparent;color:inherit}
.ofm_enginetools{display:flex;align-items:center;gap:4px;flex:none}
.ofm_engineicon{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none;transition:color .16s ease,background-color .16s ease,border-color .16s ease,transform .12s ease,box-shadow .16s ease}
.ofm_engineicon:hover{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);transform:translateY(-1px)}
.ofm_engineicon:active{transform:translateY(0) scale(.96)}
.ofm_engineicon:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.ofm_engineicon svg{display:block;width:16px;height:16px;transition:transform .3s ease}
.ofm_engineicon:hover svg{transform:rotate(12deg)}
.ofm_engineframe{display:block;width:100%;height:min(65dvh,clamp(420px,calc(100dvh - 340px),900px));border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color-scheme:normal;animation:ofm_engineframe_in .4s ease}
@keyframes ofm_engineframe_in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.ofm_engineempty{display:flex;flex-direction:column;align-items:flex-start;gap:14px;padding:34px 26px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;animation:ofm_workspaceview_in .3s ease}
.ofm_enginestarting{display:inline-flex;align-items:center;gap:9px}
.ofm_enginestarting::before{content:"";width:13px;height:13px;border-radius:50%;flex:none;border:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 32%,transparent);border-top-color:var(--dsw-alias-state-business-primary);animation:ofm_engine_spin .9s linear infinite}
@keyframes ofm_engine_spin{to{transform:rotate(360deg)}}
.ofm_engineoverlay{position:fixed!important;inset:0;z-index:1900!important;display:flex!important;flex-direction:column;box-sizing:border-box;width:100%!important;height:100dvh;max-width:none!important;min-height:0;padding:12px 16px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);gap:10px;animation:ofm_engineoverlay_in .26s cubic-bezier(.2,.9,.3,1)}
@keyframes ofm_engineoverlay_in{from{opacity:0;transform:scale(.985)}to{opacity:1;transform:none}}
.ofm_engineoverlay .ofm_enginebar{flex:none}
.ofm_engineoverlay .ofm_engineframe{height:100%;min-height:0;flex:1}
.ofm_optionalbody{display:flex;flex-direction:column;gap:12px;min-width:0}
.ofm_optionalcontrols{display:flex;flex-direction:column;gap:12px;min-width:0}
.ofm_optionalcontrols p{margin:0;overflow-wrap:anywhere}
.ofm_optionalcontrols a{color:var(--dsw-alias-state-business-primary);overflow-wrap:anywhere}
.ofm_optionalmanage>summary{cursor:pointer;font-weight:600;padding:8px 0}
.ofm_optionalstatus{align-items:baseline;justify-content:space-between}
.ofm_optionalreason,.ofm_optionaldigest{overflow-wrap:anywhere;word-break:break-word}
.ofm_optionalheading{font-size:14px;margin:4px 0 0}
.ofm_optionalversions{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));gap:10px;min-width:0}
.ofm_optionalversions>.ofm_panel{display:flex;flex-direction:column;gap:10px;min-width:0}
.ofm_engineoverlay .ofm_optionalbody{flex:1;min-height:0;overflow:auto;padding:1px}
.ofm_engineoverlay .ofm_optionalbody .ofm_engineframe{flex:none;height:70dvh;min-height:300px}
.ofm_directory>*{animation:ofmrisein .3s ease backwards}
.ofm_directory>*:nth-child(2){animation-delay:.03s}
.ofm_directory>*:nth-child(3){animation-delay:.06s}
.ofm_directory>*:nth-child(4){animation-delay:.09s}
.ofm_directory>*:nth-child(5){animation-delay:.12s}
.ofm_directory>*:nth-child(6){animation-delay:.15s}
.ofm_directory>*:nth-child(n+7){animation-delay:.18s}
.ofm_directory .ofm_chan.compact{transition:border-color .18s ease,box-shadow .18s ease,transform .18s ease}
.ofm_directory .ofm_chan.compact:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,var(--dsw-alias-border-l2));box-shadow:0 4px 16px rgb(0 0 0 / 7%);transform:translateY(-1px)}
.ofm_subaccount{animation:ofmrisein .3s ease backwards}
.ofm_subaccount:nth-child(2){animation-delay:.04s}
.ofm_subaccount:nth-child(3){animation-delay:.08s}
.ofm_subaccount:nth-child(n+4){animation-delay:.12s}
.ofm_subwindow progress{transition:opacity .3s ease}
.ofm_shell .ofm_grid{grid-template-columns:repeat(auto-fill,minmax(min(252px,100%),1fr))}
.ofm_shell :is(input,textarea,select){max-width:100%}
/* 扩展市场复用宿主主题令牌。 */
.ofm_shell .ofm_grid.ofm_extgrid{grid-template-columns:minmax(0,1fr);gap:var(--s-2)}
.ofm_extcard{border:1px solid var(--line-1);border-radius:var(--r-3);background:var(--bg-2);padding:var(--s-1) var(--s-3)}
.ofm_exthead{display:flex;align-items:center;gap:var(--s-3);min-width:0}
.ofm_extcard .ofm_exthead{display:grid;grid-template-columns:2rem minmax(0,1fr) 6rem}
.ofm_exttitle{flex:1;min-width:0}
.ofm_exttitle .ofm_cardhead{display:grid;grid-template-columns:minmax(0,1fr) 7rem;gap:0 var(--s-2)}
.ofm_extavatar{flex:none;display:grid;place-items:center;inline-size:32px;block-size:32px;border-radius:var(--r-2);background:var(--bg-3);color:var(--fg-1)}
.ofm_shell .ofm_extcard .ofm_extname{justify-self:start;min-inline-size:0;max-inline-size:100%;padding:0 var(--s-1);margin-inline-start:calc(-1 * var(--s-1));font:var(--type-h3);text-align:start}
.ofm_extcard :is(.ofm_extname>span,.ofm_extmeta,.ofm_extblurb){white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ofm_extcard .ofm_extblurb{margin:0;color:var(--fg-1)}
@container ofm (width < 560px){
  .ofm_extcard .ofm_exthead{gap:var(--s-2)}
  .ofm_exttitle .ofm_cardhead{grid-template-columns:minmax(0,1fr)}
}
.ofm_extdetail .ofm_annbody{max-height:none;padding-inline:0}
.ofm_extdetail .ofm_dialogsurface{scroll-padding-block:var(--s-3)}
.ofm_extfoot{display:grid;justify-items:end;gap:var(--s-1);flex:none;text-align:end;font:var(--type-label)}
.ofm_extfoot [data-tone=err]{color:var(--err)}
.ofm_shell .ofm_extfoot .ofm_atlasbutton[data-variant=primary]{background:var(--accent-soft);color:var(--accent)}
.ofm_shell .ofm_extfoot .ofm_atlasbutton[data-variant=primary]:hover:not([aria-busy]){background:color-mix(in srgb,var(--accent) 16%,transparent)}
.ofm_extmeta{margin:0;color:var(--fg-2);font:var(--type-label)}
.ofm_extcard>details{margin-block-start:var(--s-2)}
.ofm_extcard [role=alert]{margin:var(--s-1) 0 0;color:var(--err);font:var(--type-compact)}
/* 工具行：搜索框内嵌 / 快捷键角标 */
.ofm_exttoolbar{flex-wrap:wrap}
.ofm_extsearch{position:relative;display:inline-flex;align-items:center}
.ofm_extsearch .ofm_input{padding-right:30px}
.ofm_kbd{position:absolute;right:9px;pointer-events:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;line-height:1;padding:3px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-1);box-shadow:inset 0 -1px 0 var(--dsw-alias-border-l1)}
/* 空态与详情弹层 */
.ofm_extorigins{display:flex;flex-wrap:wrap;gap:6px}
.ofm_extorigins code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;padding:3px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 74%,transparent);color:var(--dsw-alias-label-secondary)}
/* 更新内容：详情弹层里的 newest-first 发布说明列表 */
.ofm_changelog{list-style:none;margin:2px 0 0;padding:0;display:flex;flex-direction:column;gap:5px}
.ofm_changelog li{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);padding:6px 9px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 78%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent);overflow-wrap:anywhere}
.ofm_changelog li:first-child{color:var(--dsw-alias-label-primary)}
.ofm_replacetag{flex:none;font-size:10px;font-weight:700;line-height:1;padding:2px 8px;border-radius:999px;white-space:nowrap;color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f2a65a) 80%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f2a65a) 22%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f2a65a) 52%,transparent)}
/* 2.10 增补：soak 说明行、索引来源徽标、最近操作行、模型货架、清单导入标签 */
.ofm_extsource{flex:none;font-size:10.5px;line-height:1;padding:4px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 74%,transparent);white-space:nowrap}
.ofm_importlabel{display:inline-flex;align-items:center}
.ofm_audrows{display:flex;flex-direction:column;gap:4px}
.ofm_audrow{display:flex;align-items:baseline;gap:10px;font-size:12px;flex-wrap:wrap}
.ofm_audrow code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ofm_audat{flex:none;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ofm_inlinehint{display:inline-flex;align-items:center;cursor:help}
.ofm_modelshelf{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ofm_modelchip{font-size:10.5px;line-height:1;padding:4px 9px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 82%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 62%,transparent);color:var(--dsw-alias-label-secondary);white-space:nowrap;max-width:210px;overflow:hidden;text-overflow:ellipsis}
/* 设备码：等宽大字号 + 字距，用户要照着念到另一个窗口里 */
.ofm_fbcode{display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.ofm_fbcodeval{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:26px;font-weight:700;letter-spacing:.16em;line-height:1.2;padding:10px 16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 70%,transparent);color:var(--dsw-alias-label-primary);user-select:all}
.ofm_fbgate{display:flex;flex-direction:column;gap:10px;align-items:flex-start}
.ofm_fbgate h3{margin:0;font-size:15px;font-weight:650;color:var(--dsw-alias-label-primary)}
.ofm_fbform{display:flex;flex-direction:column;gap:12px}
.ofm_fbfield{display:flex;flex-direction:column;gap:6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.ofm_fbtext{resize:vertical;min-height:150px;line-height:1.6;font-weight:400}
.ofm_fbfoot{align-items:center}
.ofm_fbfoot .ofm_note{margin-left:auto;font-variant-numeric:tabular-nums}
.ofm_fbreceipt{margin:0;font-size:12px;color:var(--dsw-alias-state-success-primary)}
/* 类型切换：两枚等宽按钮，选中态用底色而不是描边，和导航的滑片语言一致 */
.ofm_fbsegments{display:inline-flex;gap:4px;padding:3px;border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 82%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 58%,transparent);align-self:flex-start}
.ofm_fbseg{font:inherit;font-size:12px;font-weight:600;padding:6px 14px;border-radius:8px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:color .18s ease,background .18s ease}
.ofm_fbseg[data-on="true"]{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent)}
.ofm_fbseg:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.ofm_fbseg:disabled{cursor:default;opacity:.6}
.ofm_fbseg:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}

/* Atlas / Signal Desk · tokens */
.ofm_shell,.ofm_portal{
  color-scheme:light dark;
  --bg-0:light-dark(#F3F2EE,#070809);--bg-1:light-dark(#FBFBF9,#0D0F12);
  --bg-2:light-dark(#FFFFFF,#14171C);--bg-3:light-dark(#EAE9E4,#1C2025);--bg-4:light-dark(#DDDCD6,#252A30);
  --fg-0:light-dark(#101216,#F5F6F8);--fg-1:light-dark(#3F4650,#B9C0CA);
  --fg-2:light-dark(#5F6772,#84909F);--fg-3:light-dark(#68717E,#76818F);
  --accent:light-dark(#2457D6,#8FADFF);--accent-ink:light-dark(#FFFFFF,#071018);
  --ok:light-dark(#0B6B4F,#57D3A0);--warn:light-dark(#8A5A12,#E0B062);--err:light-dark(#B42335,#EF6B7A);
  --control-line:light-dark(#8C8C8C,#7D7D7D);
  --line-ink:light-dark(black,white);
  --line-1:color-mix(in srgb,var(--line-ink) 7%,transparent);
  --line-2:color-mix(in srgb,var(--line-ink) 16%,transparent);
  --line-3:color-mix(in srgb,var(--line-ink) 28%,transparent);
  --rail-surface:light-dark(color-mix(in srgb,var(--bg-0) 55%,var(--bg-3)),var(--bg-1));
  --navigation-surface:light-dark(var(--bg-0),var(--bg-2));
  --canvas-surface:light-dark(var(--bg-1),var(--bg-3));
  --inset-surface:light-dark(color-mix(in srgb,var(--bg-0) 86%,var(--bg-1)),var(--bg-4));
  --floating-surface:light-dark(var(--bg-2),var(--bg-4));
  --accent-soft:color-mix(in srgb,var(--accent) 10%,transparent);
  --ok-soft:color-mix(in srgb,var(--ok) 10%,transparent);
  --warn-soft:color-mix(in srgb,var(--warn) 10%,transparent);
  --err-soft:color-mix(in srgb,var(--err) 10%,transparent);
  --ink:var(--fg-0);--muted:var(--fg-2);--paper:var(--bg-0);--surface:var(--bg-1);--line:var(--line-1);--green:var(--ok);
  --dsw-alias-bg-layer-1:var(--bg-1);--dsw-alias-bg-layer-2:var(--bg-2);--dsw-alias-bg-layer-3:var(--bg-3);
  --dsw-alias-label-primary:var(--fg-0);--dsw-alias-label-secondary:var(--fg-1);--dsw-alias-label-tertiary:var(--fg-2);
  --dsw-alias-label-on-accent:var(--accent-ink);--dsw-alias-border-l1:var(--line-1);--dsw-alias-border-l2:var(--line-2);
  --dsw-alias-state-business-primary:var(--accent);--dsw-alias-state-success-primary:var(--ok);
  --dsw-alias-state-warning-primary:var(--warn);--dsw-alias-state-error-primary:var(--err);
  --font-ui:"Inter var","Segoe UI","Microsoft YaHei UI","Microsoft YaHei",system-ui,-apple-system,sans-serif;
  --font-mono:ui-monospace,SFMono-Regular,Menlo,monospace;
  --type-display:650 2.125rem/1.1765 var(--font-ui);--type-h1:650 1.75rem/1.2143 var(--font-ui);
  --type-h1-compact:650 1.5rem/1.25 var(--font-ui);--type-h2:620 1.125rem/1.3333 var(--font-ui);
  --type-h3:600 .9375rem/1.4667 var(--font-ui);--type-body:400 .875rem/1.5714 var(--font-ui);
  --type-compact:400 .8125rem/1.5385 var(--font-ui);--type-label:550 .75rem/1.5 var(--font-ui);
  --type-meta:550 .6875rem/1.4545 var(--font-mono);--type-code:400 .75rem/1.5 var(--font-mono);
  --s-1:4px;--s-2:8px;--s-3:12px;--s-4:16px;--s-5:24px;--s-6:32px;--s-7:48px;--s-8:64px;
  --r-1:4px;--r-2:8px;--r-3:12px;--r-4:16px;
  --shadow-1:0 2px 8px rgb(0 0 0 / 9%);--shadow-2:0 16px 48px rgb(0 0 0 / 25%);
  --z-content:1;--z-sticky:10;--z-overlay:100;--z-dialog:110;--z-toast:120;
  --dur-1:120ms;--dur-2:180ms;--dur-3:240ms;--dur-4:320ms;
  --ease-ofm:cubic-bezier(.2,.75,.25,1);
  --tap:40px;--focus:2px;--topbar-size:56px;--rail-size:56px;--context-size:200px;
  --scrim:rgb(0 0 0 / 48%);--tooltip-delay:300ms;
}
.ofm_shell,.ofm_portal{font:var(--type-body);color:var(--fg-0)}
.ofm_shell[data-theme=light],.ofm_portal[data-theme=light],
:is([data-theme=light],.light) :is(.ofm_shell,.ofm_portal):not([data-theme]){color-scheme:light}
.ofm_shell[data-theme=dark],.ofm_portal[data-theme=dark],
:is([data-theme=dark],.dark) :is(.ofm_shell,.ofm_portal):not([data-theme]){color-scheme:dark}
:is(.ofm_shell,.ofm_portal)[data-ofm-motion=off]{--dur-1:0ms;--dur-2:0ms;--dur-3:0ms;--dur-4:0ms}
:is(.ofm_shell,.ofm_portal)[data-ofm-motion=off] *,
:is(.ofm_shell,.ofm_portal)[data-ofm-motion=off] *::before,
:is(.ofm_shell,.ofm_portal)[data-ofm-motion=off] *::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}

/* Atlas / Signal Desk · components */
.ofm_root.ofm_shell{
  container:ofm / inline-size;display:grid;grid-template-columns:auto auto minmax(0,1fr);
  gap:0;isolation:isolate;width:100%;min-width:0;max-width:none;box-sizing:border-box;
  background:var(--bg-0);outline:1px solid var(--line-2);outline-offset:-1px;border-radius:var(--r-3);
}
.ofm_shell::before{content:none}
.ofm_shell>*{z-index:auto}
:is(.ofm_shell,.ofm_portal) :focus-visible{outline:var(--focus) solid var(--accent);outline-offset:var(--focus);box-shadow:none}
:is(.ofm_shell,.ofm_portal) ::selection{background:var(--accent);color:var(--accent-ink)}
:is(.ofm_shell,.ofm_portal) :is(input,textarea){caret-color:var(--accent)}
/* Windows rasterizes these reading anchors in grayscale on their own layer. */
.ofm_overview :is(h1,h2,h3,strong),.ofm_shell .ofm_pageheader h1,.ofm_dialoghead h2,
.ofm_commandoptions [role=option]>span{font-synthesis:none;opacity:.999;will-change:opacity}
.ofm_commandoptions [role=option]>span{font-weight:400;color:var(--fg-0)}
.ofm_toptrail :is(span,strong),.ofm_connstatus,.ofm_contextlabel,
.ofm_workspace :is(h1,h2,h3,summary),.ofm_extcard :is(.ofm_extname,.ofm_extmeta,.ofm_extblurb),
.ofm_logwork :is(strong,time,p),.ofm_logtools .ofm_stablelabel>span,
.ofm_marketnav .ofm_atlasbutton>span,.ofm_extfoot>[role=status]{transform:translateZ(0)}
.ofm_shell .ofm_skip{position:absolute;inset:var(--s-2) auto auto var(--s-2);z-index:var(--z-sticky);min-height:var(--tap);padding:var(--s-2) var(--s-4);background:var(--bg-1);color:var(--accent);opacity:0;pointer-events:none}
.ofm_shell .ofm_skip:focus{opacity:1;pointer-events:auto}
.ofm_shellhead{grid-area:1 / 1 / 2 / -1;min-width:0;position:sticky;inset-block-start:0;z-index:calc(var(--z-sticky) + 1)}
.ofm_topbar{
  display:flex;align-items:center;gap:var(--s-3);min-block-size:var(--topbar-size);
  padding:var(--s-2) var(--s-4);background:var(--bg-1);border-block-end:1px solid var(--line-2);
  border-radius:var(--r-3) var(--r-3) 0 0;
}
.ofm_brand{display:inline-flex;align-items:center}
.ofm_brand svg{border-radius:var(--r-2)}
.ofm_toptrail{min-width:0;display:flex;flex-wrap:wrap;align-items:baseline;gap:0 var(--s-2);overflow-wrap:anywhere}
.ofm_toptools{display:flex;align-items:center;margin-inline-start:auto}
.ofm_effectcontrol{color:var(--fg-2)}
.ofm_navtoggle{display:contents}
.ofm_shell .ofm_navigationbutton{padding-inline:var(--s-2)}
.ofm_shell .ofm_navigationbutton[aria-expanded=true]{background:var(--accent-soft);color:var(--accent)}
.ofm_rail,.ofm_context{grid-row:4;border-inline-end:1px solid var(--line-1)}
.ofm_rail{grid-column:1;inline-size:var(--rail-size);padding:var(--s-4) var(--s-2);background:var(--rail-surface)}
.ofm_context{grid-column:2;inline-size:var(--context-size);padding:var(--s-5) var(--s-3);background:var(--navigation-surface)}
.ofm_navlist{display:grid;gap:var(--s-1);margin:0;padding:0;list-style:none}
.ofm_shell .ofm_rail .ofm_atlasbutton{display:grid;justify-items:center;gap:0;padding:var(--s-1)}
.ofm_rail .ofm_atlasbutton span{white-space:nowrap}
.ofm_shell .ofm_navlist .ofm_navitem,.ofm_shell .ofm_commandoptions .ofm_navitem{display:flex;inline-size:100%;justify-content:space-between;text-align:start}
.ofm_navitem[aria-current=page]::after{content:"";block-size:var(--s-4);inline-size:3px;border-radius:var(--r-1);background:currentColor;flex:none}
.ofm_workspace{
  --gutter:var(--s-4);grid-column:3;grid-row:4;min-width:0;max-width:100%;
  min-block-size:clamp(440px,65vh,740px);padding:var(--s-5) var(--gutter) var(--s-7);
  border-end-end-radius:var(--r-3);overflow-wrap:anywhere;
}
.ofm_workspace>.ofm_page{min-width:0;width:100%}
.ofm_workspace :focus-visible{scroll-margin-block:var(--s-8) var(--s-4)}
.ofm_shell .ofm_page{animation:none}
.ofm_shell :is(.ofm_panel,.ofm_hero,.ofm_glass){
  background:var(--bg-2);backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:none;
}
.ofm_shell .ofm_hero::before{content:none}
.ofm_shell .ofm_pagetitle h2{background:none;-webkit-text-fill-color:currentColor}
.ofm_shell :is(.ofm_card,.ofm_kpi,.ofm_chan){box-shadow:none}
.ofm_shell .ofm_two{grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr))}
.ofm_shell :is(.ofm_row,.ofm_enginetools){flex-wrap:wrap;min-width:0}
.ofm_shell :is(.ofm_btn,.ofm_starbtn,.ofm_switch,.ofm_engineicon,.ofm_minibtn,.ofm_perfmore){min-block-size:var(--tap);min-inline-size:var(--tap)}
.ofm_shell :is(.ofm_mono,.ofm_id,code){overflow-wrap:anywhere}
.ofm_shell .ofm_tablewrap{overflow-x:visible}
.ofm_shell .ofm_table{min-width:0;table-layout:fixed}
.ofm_shell .ofm_table :is(th,td){overflow-wrap:anywhere}
.ofm_catalogpool{padding-block-start:var(--s-2);border-block-start:1px solid var(--line-2)}
.ofm_catalogpool>summary{min-block-size:var(--tap);padding-block:var(--s-2);color:var(--fg-1);cursor:pointer}
.ofm_catalogpool h2{margin:0;font:var(--type-h2)}
.ofm_pageheader{display:flex;flex-wrap:wrap;justify-content:space-between}
.ofm_pageheader h1{margin:0;text-wrap:balance}
.ofm_overview{display:grid}
.ofm_overview>.ofm_pageheader{margin-block-end:var(--s-2)}
@keyframes ofm_atlas_in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.ofm_statusband{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));margin:0}
.ofm_statusband>div{min-width:0;border-inline-start:1px solid var(--line-1)}
.ofm_statusband>div:first-child{border-inline-start:0;padding-inline-start:0}
.ofm_usageview{display:grid}
.ofm_usageview h2,.ofm_pagestate h2{margin:0;font:var(--type-h2)}
.ofm_usageview header p,.ofm_pagestate p,.ofm_notice p,.ofm_progress p{margin:var(--s-2) 0 0;color:var(--fg-1);max-width:60ch}
.ofm_usageplot{display:grid;grid-template-columns:repeat(auto-fit,minmax(40px,1fr));gap:var(--s-2);margin:0;padding:0;list-style:none;font-variant-numeric:tabular-nums}
.ofm_usageplot li{display:grid;grid-template-rows:auto 104px auto;align-items:end;justify-items:center;min-width:0;text-align:center;font:var(--type-label)}
.ofm_usageplot i{display:block;width:min(24px,70%);height:100%;transform:scaleY(var(--ofm-value));transform-origin:bottom;background:var(--accent);border-radius:var(--r-1) var(--r-1) 0 0}
.ofm_usageplot time{width:100%;padding-block-start:var(--s-2);border-block-start:1px solid var(--line-2);color:var(--fg-2)}
.ofm_pagestate{display:grid;justify-items:start}
.ofm_pagestate>.ofm_atlasicon{color:var(--notice-ink,var(--accent));margin-block-end:var(--s-1)}
.ofm_pagestate .ofm_atlasbutton{margin-block-start:var(--s-2)}
[data-ofm-skeleton=false]{visibility:hidden}
.ofm_notice{display:flex;flex-wrap:wrap;align-items:flex-start;gap:var(--s-2) var(--s-3);padding:var(--s-3) var(--s-4);background:var(--notice-bg,var(--bg-3));color:var(--fg-0);border-radius:var(--r-2)}
.ofm_notice>div{flex:1 1 180px;min-width:0}
.ofm_notice>svg{color:var(--notice-ink,var(--fg-1));margin-block-start:2px}
.ofm_notice p{margin:0}
.ofm_shell>.ofm_notice{grid-column:1/-1;grid-row:3;border-block-end:1px solid var(--line-2);border-radius:0}
.ofm_shell [data-ofm-tone=ok]{--notice-ink:var(--ok);--notice-bg:var(--ok-soft)}
.ofm_shell [data-ofm-tone=warn]{--notice-ink:var(--warn);--notice-bg:var(--warn-soft)}
.ofm_shell [data-ofm-tone=err]{--notice-ink:var(--err);--notice-bg:var(--err-soft)}
.ofm_shell .ofm_badgestate{display:inline-flex;align-items:center;gap:var(--s-2);color:var(--notice-ink,var(--fg-2));font:var(--type-label)}
.ofm_atlasicon{display:block;inline-size:1.125rem;block-size:1.125rem;flex:none}
.ofm_shell .ofm_atlasbutton,.ofm_portal .ofm_atlasbutton{
  appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:var(--s-2);
  min-block-size:var(--tap);min-inline-size:var(--tap);max-inline-size:100%;padding:var(--s-2) var(--s-3);
  border:1px solid transparent;background:transparent;color:var(--fg-0);font:var(--type-body);font-weight:550;
  border-radius:var(--r-2);cursor:pointer;overflow-wrap:anywhere;
}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton[data-variant=danger]{background:var(--err-soft);color:var(--err)}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton:hover:not(:disabled){background:var(--bg-3)}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton:is([aria-current=page],[aria-pressed=true]):hover{background:var(--accent-soft)}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton:disabled{cursor:default;opacity:.65}
.ofm_atlasbutton .ofm_atlasicon{transition:transform var(--dur-1) var(--ease-ofm)}
.ofm_atlasbutton:active:not(:disabled) .ofm_atlasicon{transform:translateY(1px)}
.ofm_shell .ofm_atlasbutton.ofm_iconbutton{padding:var(--s-1);inline-size:var(--tap);block-size:var(--tap);flex:none}
.ofm_iconwrap{position:relative;display:inline-flex;flex:none}
.ofm_tooltip{position:absolute;z-index:var(--z-sticky);inset:calc(100% + var(--s-1)) 0 auto auto;width:max-content;max-width:20ch;padding:var(--s-1) var(--s-2);border:1px solid var(--line-2);border-radius:var(--r-1);background:var(--bg-2);color:var(--fg-0);font:var(--type-label);opacity:0;visibility:hidden;transition:opacity var(--dur-1) var(--ease-ofm)}
.ofm_iconwrap:not([data-dismissed=true]):focus-within>.ofm_tooltip{opacity:1;visibility:visible}
@media(hover:hover){
  .ofm_iconwrap:not([data-dismissed=true]):hover>.ofm_tooltip{opacity:1;visibility:visible;transition-delay:var(--tooltip-delay)}
  .ofm_iconwrap:not([data-dismissed=true]):focus-within>.ofm_tooltip{transition-delay:0ms}
}
.ofm_shell .ofm_keycap{font:var(--type-meta);border-radius:var(--r-1);white-space:nowrap}
.ofm_atlasfield{display:grid;justify-items:start;gap:var(--s-2);min-width:0;font:var(--type-label);color:var(--fg-1)}
.ofm_atlasfield p{max-width:60ch;margin:0;color:var(--fg-2);font:var(--type-compact)}
.ofm_atlasfield p[data-ofm-tone=err]{color:var(--err)}
.ofm_shell .ofm_atlascontrol{
  width:100%;min-width:0;min-height:var(--tap);padding:var(--s-2) var(--s-3);box-sizing:border-box;
  font:var(--type-body);color:var(--fg-0);border:1px solid var(--control-line);border-radius:var(--r-2);
  transition:none;
}
.ofm_atlascontrol[aria-invalid=true]{border-color:var(--err)}
.ofm_progress{--ofm-progress-gap:var(--s-2,8px);--ofm-progress-pad:var(--s-4,16px);--ofm-progress-line:12px;
  box-sizing:border-box;display:grid;justify-items:start;gap:var(--ofm-progress-gap);width:100%;min-width:0;
  padding:var(--ofm-progress-pad);border-block:1px solid var(--line-2,currentColor)}
.ofm_progress progress{display:block;box-sizing:border-box;inline-size:100%;block-size:max(var(--s-2,8px),var(--ofm-progress-line));
  min-block-size:var(--ofm-progress-line);height:var(--ofm-progress-line);appearance:none;border:0;border-radius:var(--r-1,4px);
  overflow:hidden;background:color-mix(in srgb,currentColor 18%,transparent);color:var(--accent,currentColor)}
.ofm_progress progress::-webkit-progress-bar{background:color-mix(in srgb,currentColor 18%,transparent)}
.ofm_progress progress::-webkit-progress-value{background:var(--accent,currentColor)}
.ofm_progress progress::-moz-progress-bar{background:var(--accent,currentColor)}
.ofm_progress .ofm_prog{inline-size:100%}
.ofm_progress[data-known=false]{grid-template-columns:auto minmax(0,1fr)}
.ofm_progress[data-known=false] > :not(.ofm_prog){grid-column:2}
.ofm_progress[data-known=false] .ofm_prog{grid-column:1;grid-row:1;align-self:center}
.ofm_progress progress:indeterminate{
  inline-size:12px;block-size:12px;min-block-size:12px;border:2px solid currentColor;border-radius:50%;background:none
}
.ofm_progress progress:indeterminate::-webkit-progress-bar,
.ofm_progress progress:indeterminate::-webkit-progress-value{background:transparent;animation:none}
.ofm_progress progress:indeterminate::-moz-progress-bar{background:transparent;animation:none}
.ofm_progress>span{font:var(--type-label);color:var(--fg-2,currentColor);font-variant-numeric:tabular-nums}
.ofm_shell .ofm_dialog{
  --ofm-dialog-max:calc(var(--ofm-dialog-height,100dvh) * .76);--ofm-dialog-width:560px;
  box-sizing:border-box;position:fixed;inset:0;margin:0;padding:0;
  inline-size:100%;block-size:100%;max-inline-size:none;max-block-size:none;
  border:0;background:transparent;color:var(--fg-0);overflow:hidden;opacity:1;
}
.ofm_shell .ofm_dialog::backdrop{background:transparent}
.ofm_dialogframe{position:absolute;inset:var(--ofm-dialog-frame,0);overflow:clip}
.ofm_shell .ofm_dialogscrim{position:absolute;inset:0;background:var(--scrim);opacity:0}
.ofm_shell .ofm_dialog[data-ofm-scrim=true] .ofm_dialogscrim{opacity:1}
.ofm_shell .ofm_dialogclip{
  position:absolute;inset:12% auto auto 50%;translate:-50% 0;
  inline-size:min(var(--ofm-dialog-width),calc(100% - var(--s-6)));
  max-block-size:var(--ofm-dialog-max);overflow:clip;pointer-events:none;
}
.ofm_shell .ofm_dialogslide{overflow:clip;max-block-size:inherit}
.ofm_shell .ofm_dialogsurface{
  box-sizing:border-box;max-block-size:inherit;padding:var(--s-5);pointer-events:auto;
  overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;
  border:1px solid var(--line-2);border-radius:var(--r-3);background:var(--bg-1);
}
.ofm_shell .ofm_dialog[data-ofm-revealed=false] .ofm_dialogslide{transform:translateY(100%)}
.ofm_shell .ofm_dialog[data-ofm-revealed=false] .ofm_dialogsurface{transform:translateY(calc(-100% + var(--s-2)))}
.ofm_shell .ofm_drawer .ofm_dialogclip{
  inset:0 0 0 auto;inline-size:min(var(--context-size) * 2,100%);
  max-block-size:none;block-size:100%;translate:none;
}
.ofm_shell .ofm_drawer :is(.ofm_dialogslide,.ofm_dialogsurface){block-size:100%}
.ofm_shell .ofm_drawer .ofm_dialogsurface{border-radius:var(--r-3) 0 0 var(--r-3)}
.ofm_shell .ofm_drawer[data-ofm-revealed=false] .ofm_dialogslide{transform:translateX(100%)}
.ofm_shell .ofm_drawer[data-ofm-revealed=false] .ofm_dialogsurface{transform:translateX(calc(-100% + var(--s-5)))}
.ofm_dialoghead{display:flex;align-items:center;justify-content:space-between;gap:var(--s-4);margin-block-end:var(--s-4)}
.ofm_dialoghead h2{margin:0;font:var(--type-h2)}
.ofm_dialog .ofm_navlist{margin-block-start:var(--s-2)}
.ofm_commandoptions{display:grid;gap:var(--s-1);list-style:none;padding:0;margin:var(--s-4) 0 0}
.ofm_commandoptions small{font:var(--type-label);color:var(--fg-2)}
.ofm_commandoptions .ofm_navitem[data-focused=true]{background:var(--accent-soft);color:var(--accent)}
.ofm_portal.ofm_toasts{z-index:var(--z-toast)}
.ofm_portal.ofm_scrim,.ofm_portal .ofm_scrim{z-index:var(--z-overlay);background:var(--scrim)}
.ofm_portal :is(.ofm_ann,.ofm_modal){color:var(--fg-0);background:var(--bg-1);border-color:var(--line-2);border-radius:var(--r-3);box-shadow:var(--shadow-2);backdrop-filter:none;-webkit-backdrop-filter:none}
.ofm_portal .ofm_toast{backdrop-filter:none;-webkit-backdrop-filter:none;background:var(--bg-2);border-radius:var(--r-3);box-shadow:var(--shadow-2);animation:ofm_atlas_in var(--dur-2) var(--ease-ofm)}
.ofm_portal .ofm_toastclose{min-width:var(--tap);min-height:var(--tap)}
.ofm_live{position:absolute!important;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@container ofm (width < 840px){.ofm_shell :is(.ofm_rail,.ofm_context){display:none}}
@container ofm (width >= 840px){
  .ofm_shell :is(.ofm_navtoggle,.ofm_compactclip){display:none}
  .ofm_shell .ofm_workspace{--gutter:var(--s-5)}
.ofm_tabs[hidden]{display:none}
}
@container ofm (width >= 1100px){.ofm_shell .ofm_workspace{--gutter:var(--s-6)}}
@container ofm (width < 720px){
  .ofm_shell .ofm_leadingSpace,.ofm_shell .ofm_toptools .ofm_badgestate{display:none}
}
@container ofm (width < 840px){.ofm_toptools .ofm_effectcontrol{display:none}}
@container ofm (width < 600px){
  .ofm_toptools>.ofm_commandbutton kbd{display:none}
  .ofm_shell .ofm_topbar{gap:var(--s-2)}
  .ofm_toptrail .ofm_atlasicon{display:none}
  .ofm_shell .ofm_pageheader h1{font:var(--type-h1-compact)}
  .ofm_shell .ofm_usageview{padding:var(--s-4)}
  .ofm_shell .ofm_drawer .ofm_dialogclip{inline-size:100%}
  .ofm_shell .ofm_drawer .ofm_dialogsurface{border-radius:0}
  .ofm_shell .ofm_dialog:not(.ofm_drawer) .ofm_dialogclip{inset:auto 0 0;inline-size:100%;translate:none}
  .ofm_shell .ofm_dialog:not(.ofm_drawer) .ofm_dialogsurface{border-radius:var(--r-3) var(--r-3) 0 0}
  .ofm_shell .ofm_table :is(thead,tbody,tr,td){display:block}
  .ofm_shell .ofm_table thead{position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%)}
  .ofm_shell .ofm_table tbody tr{display:grid;padding-block:var(--s-2);border-block-end:1px solid var(--line-2)}
  .ofm_shell .ofm_table td{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);gap:var(--s-2);border:0;text-align:start}
  .ofm_shell .ofm_table td[data-label]::before{content:attr(data-label);color:var(--fg-2)}
}
@media(prefers-reduced-motion:reduce){
  .ofm_shell,.ofm_portal{--dur-1:0ms;--dur-2:0ms;--dur-3:0ms;--dur-4:0ms}
}
/* Atlas layout and surface primitives. */
.ofm_shell{background:var(--bg-0)}
.ofm_brand{gap:var(--s-2);font:600 .875rem/1.4 var(--font-ui);letter-spacing:-.01em}
.ofm_brand svg{box-sizing:border-box;padding:0;background:transparent;color:var(--fg-0);inline-size:18px;block-size:18px}
.ofm_toptrail{font:var(--type-label);color:var(--fg-2)}
.ofm_toptrail strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--fg-0)}
.ofm_toptrail .ofm_atlasicon{inline-size:12px;block-size:12px;opacity:.65}
.ofm_toptools{gap:var(--s-1)}
.ofm_connstatus{display:inline-flex;align-items:center;gap:var(--s-2);min-block-size:var(--tap);padding-inline:var(--s-2);font:var(--type-label);color:var(--fg-1);white-space:nowrap}
.ofm_connstatus i{inline-size:7px;block-size:7px;border-radius:50%;background:var(--fg-2);flex:none}
.ofm_connstatus[data-tone=ok] i{background:var(--ok)}
.ofm_connstatus[data-tone=warn] i{background:var(--warn)}
.ofm_utility{display:inline-flex;align-items:center;gap:var(--s-2);min-block-size:var(--tap);color:var(--fg-2);font:var(--type-label);white-space:nowrap}
.ofm_shell .ofm_commandbutton{gap:var(--s-2);border:1px solid var(--line-2);background:var(--bg-2);padding-inline:var(--s-2)}
.ofm_shell .ofm_keycap{border:0;background:transparent;color:var(--fg-2);padding:0}
.ofm_shell .ofm_rail .ofm_atlasbutton{inline-size:var(--tap);min-block-size:52px;border-radius:var(--r-2);color:var(--fg-2);font:550 .625rem/1.25 var(--font-ui);letter-spacing:.01em}
.ofm_shell .ofm_rail .ofm_atlasbutton:hover{background:var(--bg-2);color:var(--fg-0)}
.ofm_shell .ofm_rail .ofm_atlasbutton[aria-pressed=true]{background:var(--accent-soft);color:var(--accent);box-shadow:inset 2px 0 0 var(--accent)}
.ofm_contextlabel{margin:0 0 var(--s-2);padding-inline:var(--s-2);font:600 .6875rem/1.4 var(--font-ui);color:var(--fg-2);letter-spacing:.04em}
.ofm_rail>.ofm_navlist,.ofm_contextbody{position:sticky;inset-block-start:calc(var(--topbar-size) + var(--s-4))}
.ofm_context .ofm_navlist{gap:2px}
.ofm_navcaption{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
.ofm_shell .ofm_context .ofm_navitem{position:relative;min-block-size:var(--tap);padding:0 var(--s-2);border-radius:var(--r-2);color:var(--fg-1);font:500 .8125rem/1.4 var(--font-ui)}
.ofm_shell .ofm_context .ofm_navitem:hover{background:var(--bg-2);color:var(--fg-0)}
.ofm_context .ofm_navitem[aria-current=page]{background:var(--accent-soft);color:var(--accent);font-weight:600}
.ofm_navitem[aria-current=page]::after{display:none}
.ofm_context .ofm_navitem[aria-current=page]::before{content:"";position:absolute;inset-block:10px;inset-inline-start:0;inline-size:2px;border-radius:1px;background:var(--accent)}
.ofm_workspace{background:var(--canvas-surface);padding-block:var(--s-5) var(--s-6)}
.ofm_shell .ofm_page{gap:var(--s-5)}
.ofm_pageheader{align-items:flex-start;gap:var(--s-4);margin-block-end:var(--s-5)}
.ofm_pageheader h1{font:var(--type-h1);letter-spacing:-.022em;color:var(--fg-0)}
.ofm_pageheader p{max-inline-size:56ch;margin:var(--s-1) 0 0;font:var(--type-body);color:var(--fg-2)}
.ofm_statusband{border-block:1px solid var(--line-2)}
.ofm_statusband>div{padding:var(--s-4)}
.ofm_statusband dt{font:var(--type-label);color:var(--fg-2)}
.ofm_statusband dd{margin:var(--s-1) 0 0;font:600 1.375rem/1.25 var(--font-ui);letter-spacing:-.01em;font-variant-numeric:tabular-nums;color:var(--fg-0)}
.ofm_statusband>div:last-child dd{font-size:1rem;line-height:1.4}
.ofm_statusband dd .ofm_badgestate{font:inherit;color:inherit}
.ofm_badgestate{gap:var(--s-2);font:var(--type-label);color:var(--fg-1)}
.ofm_statusdot{inline-size:7px;block-size:7px;border-radius:50%;background:currentColor;flex:none}
.ofm_shell [data-ofm-tone=ok] .ofm_statusdot{color:var(--ok)}
.ofm_shell [data-ofm-tone=warn] .ofm_statusdot{color:var(--warn)}
.ofm_shell [data-ofm-tone=err] .ofm_statusdot{color:var(--err)}
.ofm_overviewgrid{display:grid;min-width:0}
.ofm_usageview{gap:var(--s-4);padding:var(--s-4);background:var(--bg-2);border:1px solid var(--line-1);border-radius:var(--r-3);min-width:0}
.ofm_usageview>header{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--s-1) var(--s-3)}
.ofm_usageview h2{margin:0;font:var(--type-h2);letter-spacing:-.01em}
.ofm_pagestate h2{margin:0;font:600 1.0625rem/1.4 var(--font-ui);letter-spacing:-.01em}
.ofm_usageview header p{margin:0;font:var(--type-label);color:var(--fg-2)}
.ofm_usagemeta{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--s-2) var(--s-4);margin:0;color:var(--fg-2);font:var(--type-label)}
.ofm_usagetotal{color:var(--fg-0);font:600 1.5rem/1.2 var(--font-ui);font-variant-numeric:tabular-nums}
.ofm_inspect{display:grid;gap:var(--s-3);min-width:0}
.ofm_inspect>header{display:flex;align-items:baseline;justify-content:space-between;gap:var(--s-2)}
.ofm_inspect h2{margin:0;font:var(--type-h3);font-weight:600}
.ofm_inspectlist{margin:0;padding:0}
.ofm_inspectrow{display:grid;gap:var(--s-1) var(--s-2);padding-block:var(--s-3);border-block-start:1px solid var(--line-1)}
.ofm_inspectrow:first-child{border-block-start:0}
.ofm_inspecticon{color:var(--fg-2);margin-block-start:2px}
.ofm_inspecticon[data-tone=ok]{color:var(--ok)}
.ofm_inspecticon[data-tone=warn]{color:var(--warn)}
.ofm_inspecttext{display:grid;gap:2px;min-width:0}
.ofm_inspectvalue{font:var(--type-body);font-weight:550;color:var(--fg-0);overflow-wrap:anywhere}
.ofm_inspectdetail{margin:0;font:var(--type-compact);color:var(--fg-2)}
.ofm_optionaldiag{min-width:0;color:var(--fg-2);font:var(--type-compact)}
.ofm_optionaldiag summary{display:flex;align-items:center;min-block-size:var(--tap);cursor:pointer;color:var(--fg-2)}
.ofm_optionaldiag code{overflow-wrap:anywhere}
.ofm_pagestate{align-content:start;gap:var(--s-2);min-block-size:0;max-inline-size:560px;padding-block:var(--s-1)}
.ofm_pagestate>.ofm_stateicon{display:grid;place-items:center;inline-size:40px;block-size:40px;border-radius:var(--r-2);background:var(--bg-3);color:var(--notice-ink,var(--fg-1));margin-block-end:var(--s-2)}
.ofm_pagestate p{margin:0;font:var(--type-body);color:var(--fg-2);max-inline-size:52ch}
.ofm_pagestate .ofm_atlasbutton+.ofm_atlasbutton{margin-inline-start:0}
.ofm_skeleton{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));inline-size:min(100%,560px);gap:var(--s-2);margin-block-start:var(--s-3)}
.ofm_skeleton i{block-size:56px;border-radius:var(--r-2);background:var(--bg-3)}
.ofm_skeleton i:last-child{grid-column:1/-1;block-size:88px}
.ofm_pagebar{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:var(--s-3);padding-block-end:var(--s-3);border-block-end:1px solid var(--line-1)}
.ofm_pagebar h2{margin:0;font:var(--type-h2);letter-spacing:-.01em}
.ofm_pagebar p{margin:var(--s-1) 0 0;font:var(--type-compact);color:var(--fg-2);max-inline-size:66ch}
.ofm_pagebaractions{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2)}
.ofm_settings{display:grid;gap:var(--s-5);max-inline-size:720px;min-width:0}
.ofm_settingsgroup{display:grid;gap:var(--s-2);min-width:0}
.ofm_grouplabel{margin:0;padding-inline:var(--s-4);font:var(--type-h3);color:var(--fg-0)}
.ofm_groupcard{background:var(--bg-2);border:1px solid var(--line-1);border-radius:var(--r-3);min-width:0}
.ofm_settingsbody{display:grid;gap:var(--s-3);padding:var(--s-4);min-width:0}
.ofm_setrow{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:var(--s-2) var(--s-4);min-block-size:56px;padding:var(--s-2) var(--s-4);border-block-start:1px solid var(--line-1);min-width:0}
.ofm_setrow:first-child{border-block-start:0}
.ofm_setrowmain{display:grid;gap:2px;min-width:0}
.ofm_setrowlabel{font:var(--type-body);font-weight:500;color:var(--fg-0)}
.ofm_setrowhint{margin:0;font:var(--type-compact);color:var(--fg-2);max-inline-size:52ch}
.ofm_setrowtail{display:flex;align-items:center;gap:var(--s-2);justify-self:end;min-width:0}
.ofm_setrowtail .ofm_atlascontrol{inline-size:200px;max-inline-size:44vw}
.ofm_setrowtail .ofm_switch{justify-content:flex-end}
.ofm_groupfoot{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2) var(--s-4);padding:var(--s-3) var(--s-4);border-block-start:1px solid var(--line-1);font:var(--type-compact);color:var(--fg-2)}
.ofm_groupfoot .ofm_atlasbutton{margin-inline-start:auto}
.ofm_settingsactions:has([data-pending=true]){position:sticky;inset-block-end:0;z-index:var(--z-sticky)}
.ofm_groupfoot.ofm_preferencesactions{background:var(--bg-2);border:1px solid var(--line-2);border-radius:var(--r-2);padding:var(--s-2) var(--s-3)}
.ofm_preferencesactions>span{margin-inline-end:auto}
.ofm_preferencesactions .ofm_atlasbutton{margin-inline-start:0}
.ofm_preferror{font:var(--type-label);color:var(--err)}
.ofm_commandfoot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s-2);margin-block-start:var(--s-4);padding-block-start:var(--s-3);border-block-start:1px solid var(--line-1);font:var(--type-label);color:var(--fg-2)}
.ofm_newsbar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2) var(--s-4);padding-block-end:var(--s-3);border-block-end:1px solid var(--line-1)}
.ofm_newsstate{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2) var(--s-4);margin-block-start:var(--s-3)}
.ofm_newsnotify{margin-block-start:var(--s-4);padding:var(--s-3) var(--s-4);border:1px solid var(--line-1);border-radius:var(--r-3);background:var(--bg-2)}
.ofm_about{display:grid;gap:var(--s-5);max-inline-size:720px;min-width:0}
.ofm_aboutindex{display:grid;gap:0;margin:0;padding:0;list-style:none;max-inline-size:520px;background:var(--bg-2);border:1px solid var(--line-1);border-radius:var(--r-3);overflow:hidden}
.ofm_aboutindex li+li a{border-block-start:1px solid var(--line-1)}
.ofm_aboutindex a{display:flex;min-block-size:var(--tap);align-items:center;justify-content:space-between;gap:var(--s-3);padding:0 var(--s-4);color:var(--fg-1);text-decoration:none}
.ofm_aboutindex a::after{content:"›";color:var(--fg-2)}
.ofm_aboutindex a:hover{background:var(--bg-3);color:var(--fg-0)}
.ofm_aboutsection{display:grid;gap:var(--s-2);padding-block-start:var(--s-4);border-block-start:1px solid var(--line-1);scroll-margin-block-start:var(--s-8)}
.ofm_aboutsection h2{margin:0;font:var(--type-h2);letter-spacing:-.01em}
.ofm_aboutsection p{margin:0;color:var(--fg-1);max-inline-size:70ch;line-height:1.7}
.ofm_aboutmeta{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2) var(--s-4);font:var(--type-label);color:var(--fg-2)}
.ofm_portal .ofm_disclaimer{display:grid;grid-template-rows:auto minmax(0,1fr) auto;overflow:hidden;padding:0}
.ofm_portal.ofm_scrim{backdrop-filter:none;-webkit-backdrop-filter:none}
.ofm_disclaimer .ofm_annhead{padding:var(--s-4) var(--s-5) var(--s-3);border-block-end:1px solid var(--line-1)}
.ofm_disclaimer .ofm_annbody{padding:var(--s-4) var(--s-5);overflow:auto;scrollbar-gutter:stable}
.ofm_disclaimer .ofm_annfoot{padding:var(--s-3) var(--s-5);border-block-start:1px solid var(--line-1);background:var(--bg-1)}
.ofm_annfoot{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2) var(--s-3)}
.ofm_annfoot .spacer{flex:1 1 auto}
.ofm_disclaimersec{display:grid;gap:var(--s-1);padding-block:var(--s-3);border-block-start:1px solid var(--line-1)}
.ofm_disclaimersec:first-of-type{border-block-start:0}
.ofm_disclaimersec h3{margin:0;font:var(--type-h3);font-weight:600}
.ofm_disclaimersec p{margin:0;color:var(--fg-1);line-height:1.7}
.ofm_stablelabel{display:inline-grid;align-items:center;justify-items:center}
.ofm_stablelabel>span{grid-area:1/1;white-space:nowrap}
.ofm_stablelabel>span[data-active=false]{visibility:hidden}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton{transition:transform var(--dur-1) var(--ease-ofm),opacity var(--dur-1) var(--ease-ofm)}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton:active:not(:disabled){box-shadow:inset 0 0 0 1px var(--line-3)}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton[data-variant=primary]{background:var(--accent);border-color:transparent;color:var(--accent-ink);font-weight:600}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton[data-variant=primary]:hover:not(:disabled){background:color-mix(in srgb,var(--accent) 92%,var(--fg-0))}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton[data-variant=secondary]{background:var(--bg-2);border-color:var(--line-2)}
:is(.ofm_shell,.ofm_portal) .ofm_atlasbutton:is([aria-current=page],[aria-pressed=true]){background:var(--accent-soft);color:var(--accent)}
.ofm_shell .ofm_btn{min-block-size:var(--tap);padding:var(--s-2) var(--s-3);border-radius:var(--r-2);border:1px solid var(--line-2);background:var(--bg-2);box-shadow:none;font:550 var(--type-body);font-family:var(--font-ui);color:var(--fg-0)}
.ofm_shell .ofm_btn:hover:not(:disabled){background:var(--bg-3);border-color:var(--line-3);transform:none;box-shadow:none}
.ofm_shell .ofm_btn:active:not(:disabled){transform:none}
.ofm_shell .ofm_btn.primary{background:var(--accent);border-color:transparent;color:var(--accent-ink)}
.ofm_shell .ofm_btn.primary:hover:not(:disabled){background:color-mix(in srgb,var(--accent) 92%,var(--fg-0));border-color:transparent;box-shadow:none}
.ofm_shell .ofm_btn.ghost{background:transparent;border-color:transparent;color:var(--fg-1)}
.ofm_shell .ofm_btn:disabled{opacity:.5}
.ofm_shell .ofm_switch{min-block-size:var(--tap);gap:var(--s-2);font:var(--type-label);color:var(--fg-1)}
.ofm_switch i{inline-size:40px;block-size:24px;border-radius:12px;background:var(--bg-4);border:1px solid var(--line-3);box-shadow:none;transition:none}
.ofm_switch i::after{top:2px;left:2px;inline-size:18px;block-size:18px;background:var(--bg-1);box-shadow:0 1px 2px rgb(0 0 0 / 28%);transition:transform var(--dur-2) var(--ease-ofm)}
.ofm_switch:active i::after{inline-size:18px}
.ofm_switch[aria-checked=true] i{background:var(--accent);border-color:var(--accent);box-shadow:none}
.ofm_switch[aria-checked=true] i::after{transform:translateX(16px);background:var(--accent-ink)}
.ofm_switch[aria-checked=true]:active i::after{transform:translateX(16px)}
.ofm_shell label:has(>input[type=checkbox]){min-block-size:var(--tap)}
.ofm_shell input[type=checkbox],.ofm_shell input[type=radio]{inline-size:18px;block-size:18px;accent-color:var(--accent)}
.ofm_shell .ofm_input{min-block-size:var(--tap);padding:var(--s-2) var(--s-3);border-radius:var(--r-2);border:1px solid var(--control-line);background:var(--bg-1);box-shadow:none;font:var(--type-body)}
.ofm_shell .ofm_input:hover{border-color:var(--line-3)}
.ofm_shell .ofm_input:focus{outline:2px solid var(--accent);outline-offset:0;border-color:var(--accent);box-shadow:none}
.ofm_shell .ofm_atlascontrol{background:var(--bg-1)}
.ofm_shell :is(.ofm_hero,.ofm_directoryhero){padding:0 0 var(--s-4);background:transparent;border:0;border-block-end:1px solid var(--line-1);border-radius:0;box-shadow:none;backdrop-filter:none;gap:var(--s-3)}
.ofm_shell .ofm_pagetitle{gap:var(--s-1)}
.ofm_shell .ofm_pagetitle h2{font:var(--type-h2);letter-spacing:-.01em;color:var(--fg-0)}
.ofm_shell .ofm_pagesub{margin:0;font:var(--type-body);color:var(--fg-2)}
.ofm_shell:is([data-page=eac],[data-page=channels],[data-page=workspace],[data-page=accounts],[data-page=logs],[data-page=saver],[data-page=routing],[data-page=picks],[data-page=upgrade],[data-page=ledger]) .ofm_pagetitle h2{display:none}
.ofm_shell :is(.ofm_panel,.ofm_card,.ofm_kpi,.ofm_chan){background:var(--bg-2);border:1px solid var(--line-1);border-radius:var(--r-3);box-shadow:none;backdrop-filter:none}
.ofm_shell :is(.ofm_card,.ofm_kpi,.ofm_chan):hover{transform:none;box-shadow:none;border-color:var(--line-2)}
.ofm_shell .ofm_panel{padding:var(--s-4)}
.ofm_shell .ofm_paneltitle{font:var(--type-label);color:var(--fg-2)}
.ofm_shell .ofm_sec{gap:var(--s-3)}
.ofm_shell .ofm_sechead{border:0;padding:0}
.ofm_shell .ofm_sec_title{font:var(--type-h3);font-weight:600;color:var(--fg-0)}
.ofm_shell .ofm_sec_hint{font:var(--type-compact);color:var(--fg-2)}
.ofm_shell .ofm_kpivalue{background:none;-webkit-text-fill-color:currentColor;font:600 1.5rem/1.2 var(--font-ui)}
.ofm_shell .ofm_kpi:hover .ofm_kpivalue{transform:none}
.ofm_shell .ofm_modelrow{min-block-size:var(--tap);padding:var(--s-2) var(--s-3);border-radius:var(--r-2);background:transparent;border-block-start:1px solid var(--line-1);font:var(--type-compact)}
.ofm_shell .ofm_modelrow:first-child{border-block-start:0}
.ofm_shell .ofm_modelrow:hover{background:var(--bg-3)}
.ofm_shell .ofm_engineempty{padding:var(--s-3) var(--s-4);border:1px solid var(--line-1);border-radius:var(--r-2);animation:none;gap:0}
.ofm_shell .ofm_sponsor_banner{grid-template-columns:48px minmax(0,1fr) auto;align-items:start;gap:var(--s-4);padding:var(--s-4);border:1px solid var(--line-1);border-radius:var(--r-3);background:var(--bg-2);color:var(--fg-0);box-shadow:none;overflow:visible}
.ofm_shell .ofm_sponsor_banner::before,.ofm_shell .ofm_sponsor_banner::after{content:none}
.ofm_shell .ofm_sponsor_logo{inline-size:48px;block-size:48px;border-radius:var(--r-2);background:var(--bg-1);border:1px solid var(--line-1);box-shadow:none;transform:none;margin-block-start:2px}
.ofm_shell .ofm_sponsor_kicker{padding:2px var(--s-2);border:1px solid var(--line-2);border-radius:var(--r-1);background:var(--bg-3);color:var(--fg-2);font:var(--type-label);letter-spacing:0}
.ofm_shell .ofm_sponsor_banner h3{margin:var(--s-1) 0 0;font:var(--type-h2);color:var(--fg-0);letter-spacing:-.01em}
.ofm_shell .ofm_sponsor_banner p{max-inline-size:70ch;margin:var(--s-1) 0 0;font:var(--type-compact);color:var(--fg-2)}
.ofm_shell .ofm_sponsor_cta{min-block-size:var(--tap);padding:var(--s-2) var(--s-3);border:1px solid var(--line-2);border-radius:var(--r-2);background:var(--bg-1);color:var(--fg-0);font:var(--type-label);box-shadow:none;white-space:nowrap}
.ofm_shell .ofm_sponsor_cta:hover{transform:none;filter:none;background:var(--bg-3)}
.ofm_shell .ofm_starbtn{display:inline-flex;align-items:center;gap:var(--s-2);min-block-size:var(--tap);padding:var(--s-2) var(--s-3);border:1px solid var(--line-2)!important;border-radius:var(--r-2)!important;background:var(--bg-2)!important;color:var(--fg-0)!important;box-shadow:none!important;font:550 .8125rem/1.4 var(--font-ui)}
.ofm_shell .ofm_starbtn:hover{transform:none!important;box-shadow:none!important;background:var(--bg-3)!important;color:var(--fg-0)!important}
.ofm_shell .ofm_progress{padding:var(--s-4);border:1px solid var(--line-1);border-radius:var(--r-3);background:var(--bg-2);gap:var(--s-2)}
.ofm_shell .ofm_progress progress[value]{block-size:6px;min-block-size:6px;border-radius:var(--r-1);background:var(--bg-3);color:var(--accent)}
.ofm_shell .ofm_upgradegroups{display:grid;gap:var(--s-5);max-inline-size:720px}
.ofm_shell :is(.ofm_releasegroup,.ofm_reloadgroup){display:grid;gap:var(--s-3);min-inline-size:0}
.ofm_shell :is(.ofm_releasegroup,.ofm_reloadgroup) h2{font:var(--type-h2);margin:0}
.ofm_shell :is(.ofm_releasegroup,.ofm_reloadgroup) p{margin:0}
.ofm_shell .ofm_releasecard{
  display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s-3) var(--s-4);
  padding:var(--s-4);border-radius:var(--r-3);background:var(--bg-2);border:1px solid var(--line-1)
}
.ofm_shell .ofm_releasecontent{flex:1 1 200px;min-width:0;display:grid;gap:var(--s-1)}
.ofm_shell .ofm_releasecontent strong{font:var(--type-h3)}
.ofm_shell .ofm_releaseversions{display:flex;flex-wrap:wrap;gap:var(--s-1) var(--s-3);font:var(--type-compact);color:var(--fg-2);font-variant-numeric:tabular-nums}
.ofm_shell .ofm_releasegroup .ofm_progress{background:none}
.ofm_shell .ofm_reloadgroup{border-block-start:1px solid var(--line-2);padding-block-start:var(--s-4)}
.ofm_shell .ofm_upnotes{font:var(--type-body);background:var(--bg-2)}
.ofm_shell .ofm_releaseextras{align-items:center;justify-content:space-between}
.ofm_shell .ofm_progress>span{font:var(--type-label);color:var(--fg-2)}
.ofm_shell .ofm_commandoptions .ofm_navitem{min-block-size:44px;border-radius:0;border-block-start:1px solid var(--line-1);padding-inline:var(--s-3);font:var(--type-body);color:var(--fg-1)}
.ofm_shell .ofm_commandoptions li:first-child.ofm_navitem{border-block-start:0}
.ofm_shell .ofm_commandoptions .ofm_navitem:hover{background:var(--bg-2);color:var(--fg-0)}
.ofm_shell .ofm_commandoptions .ofm_navitem[data-focused=true]{background:var(--accent-soft);color:var(--accent)}
@container ofm (width < 720px){
  .ofm_statusband>div{padding:var(--s-3)}
}
@container ofm (width < 600px){
  .ofm_shell .ofm_pageheader{gap:var(--s-3)}
  .ofm_shell .ofm_pageheader>.ofm_atlasbutton{inline-size:100%}
  .ofm_shell .ofm_workspace{padding:var(--s-4) var(--s-4) var(--s-6)}
  .ofm_shell .ofm_setrow,.ofm_shell .ofm_grouplabel{padding-inline:var(--s-3)}
  .ofm_shell .ofm_setrow{gap:var(--s-1) var(--s-2)}
  .ofm_shell .ofm_setrowtail .ofm_atlascontrol{inline-size:min(10rem,100%)}
  .ofm_shell .ofm_sponsor_banner{grid-template-columns:40px minmax(0,1fr)}
  .ofm_shell .ofm_sponsor_cta{grid-column:1/-1;justify-content:center}
  .ofm_shell .ofm_disclaimer .ofm_annhead,.ofm_shell .ofm_disclaimer .ofm_annbody,.ofm_shell .ofm_disclaimer .ofm_annfoot{padding-inline:var(--s-4)}
  .ofm_shell .ofm_commandfoot{font-size:.6875rem}
}
@container ofm (width < 340px){
  .ofm_shell .ofm_topbar{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--s-1);padding-inline:var(--s-3)}
  .ofm_shell .ofm_toptools{grid-column:2;grid-row:1;gap:0}
  .ofm_shell .ofm_toptrail{grid-column:1/-1;padding-block:var(--s-1);border-block-start:1px solid var(--line-1)}
}
.ofm_portal .ofm_disclaimer{max-block-size:86dvh}

.ofm_shell .ofm_dialog:not([open]){display:none}
.ofm_shell .ofm_dialoghead h2{font:var(--type-h2);letter-spacing:-.015em}
.ofm_shell .ofm_dialoghead p{margin:var(--s-1) 0 0;font:var(--type-compact);color:var(--fg-2)}
.ofm_shell .ofm_dialoghead{gap:var(--s-2);margin-block-end:var(--s-3)}
.ofm_commandlayout{display:grid;grid-template-rows:auto minmax(0,1fr) auto;gap:var(--s-3)}
.ofm_shell .ofm_commanddialog .ofm_commandresults{
  block-size:min(32dvh,calc(var(--tap) * 4 + 2px));min-block-size:0;overflow:auto;overscroll-behavior:contain;
}
.ofm_shell .ofm_commandoptions{margin:0;gap:0}
.ofm_shell .ofm_commanddialog .ofm_dialogsurface{background:var(--floating-surface)}
.ofm_shell .ofm_commandoptions:not(:empty),.ofm_shell .ofm_commandempty{
  border:1px solid var(--line-2);border-radius:var(--r-2);background:var(--bg-1);
}
.ofm_shell .ofm_commandoptions .ofm_navitem{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:var(--s-2)}
.ofm_commandsearch{position:relative;display:block}
.ofm_commandsearch svg{position:absolute;inset:50% auto auto var(--s-3);translate:0 -50%;color:var(--fg-2);pointer-events:none}
.ofm_shell .ofm_commandsearch input{padding-inline-start:var(--s-6)}
.ofm_choiceactions{display:flex;flex-wrap:wrap;justify-content:end;gap:var(--s-2)}
.ofm_commandempty{display:grid;align-content:center;justify-items:start;gap:var(--s-2);padding:var(--s-4)}
.ofm_commandempty p{margin:0;font:var(--type-body);color:var(--fg-2)}
.ofm_shell .ofm_commandfoot{margin:0;padding-block-start:var(--s-2);font:var(--type-label);color:var(--fg-2)}
.ofm_compactclip{overflow:clip}
.ofm_compactinner{
  min-inline-size:0;display:grid;gap:var(--s-1);padding:var(--s-2) var(--s-4);
  background:var(--navigation-surface);border-block-end:1px solid var(--line-2);
}
.ofm_compactnav[hidden]{display:none}
@container ofm (width < 840px){
  .ofm_compactclip[data-ofm-closing]{position:absolute;inset:100% 0 auto;pointer-events:none}
  .ofm_compactclip[data-ofm-closing]>.ofm_compactnav[hidden]{display:block}
}
.ofm_compactspaces{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--s-1)}
.ofm_shell .ofm_compactspaces button{min-inline-size:0;padding-inline:var(--s-1);gap:var(--s-1);font:var(--type-label);scroll-margin-block-start:var(--s-8)}
.ofm_compactpages .ofm_navlist{
  display:flex;flex-wrap:wrap;gap:var(--s-1);padding:var(--s-1);max-block-size:calc(var(--tap) * 2 + var(--s-3));
  overflow:auto;overscroll-behavior:contain;
}
.ofm_compactpages li{min-inline-size:0;max-inline-size:100%}
.ofm_shell .ofm_compactpages .ofm_navitem{padding-inline:var(--s-2);font:var(--type-label);white-space:normal;overflow-wrap:anywhere}
.ofm_compactpages .ofm_navitem:focus-visible{outline-offset:-2px}
.ofm_compactpages .ofm_navitem[aria-current=page]::after{content:none}
.ofm_shell .ofm_dialog.ofm_disclaimer{--ofm-dialog-width:640px;--ofm-dialog-max:calc(var(--ofm-dialog-height,100dvh) * .82)}
.ofm_shell .ofm_disclaimer .ofm_dialogsurface{
  display:grid;grid-template-rows:auto minmax(0,1fr) auto;overflow:hidden;padding:0;
}
.ofm_shell .ofm_disclaimer .ofm_dialoghead{
  padding:var(--s-4) var(--s-5);margin:0;align-items:start;border-block-end:1px solid var(--line-1);
}
.ofm_shell .ofm_disclaimer .ofm_annbody{
  display:block;max-block-size:none;min-block-size:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;
  padding:var(--s-4) var(--s-5);background:var(--bg-2);
}
.ofm_shell .ofm_disclaimer .ofm_annbody:focus-visible{outline-offset:-3px}
.ofm_shell .ofm_disclaimer .ofm_annbody > p{margin-block-end:var(--s-4)}
.ofm_shell .ofm_disclaimer .ofm_annbody p{font:var(--type-body);color:var(--fg-1)}
.ofm_shell .ofm_disclaimer .ofm_annfoot{justify-content:space-between;padding:var(--s-3) var(--s-5)}
.ofm_shell .ofm_disclaimer .ofm_annfoot span{font:var(--type-label)}
.ofm_shell .ofm_rail .ofm_atlasbutton,.ofm_shell .ofm_contextlabel{font:var(--type-label);letter-spacing:0}
.ofm_shell .ofm_touchlabel{display:none}
@media (hover:none),(pointer:coarse){
  .ofm_shell .ofm_atlasbutton.ofm_iconbutton{inline-size:auto;block-size:auto;padding-inline:var(--s-2)}
  .ofm_shell .ofm_touchlabel{display:inline;font:var(--type-label)}
  .ofm_shell .ofm_iconwrap > .ofm_tooltip{display:none}
}
.ofm_shell .ofm_btn,.ofm_shell .ofm_input,.ofm_shell .ofm_atlascontrol{transition:none}
.ofm_shell .ofm_atlasbutton[aria-busy=true]{cursor:progress;color:var(--fg-2)}
.ofm_shell :is(button,.ofm_workspacetab,.ofm_recostar,.ofm_recogo,.ofm_recochip,.ofm_linkbtn,.ofm_importlabel){
  min-block-size:var(--tap);min-inline-size:var(--tap);box-sizing:border-box;
}
.ofm_shell :is(a.ofm_sourceanchor,a.ofm_starlink,a.ofm_mono){
  display:inline-flex;align-items:center;min-block-size:var(--tap);min-inline-size:var(--tap);
}
.ofm_shell :is(.ofm_seg button,.ofm_workspacetab){font:var(--type-label);box-shadow:none;transition:none}
.ofm_shell .ofm_seg{display:inline-flex;flex-wrap:wrap;background:var(--bg-3);border:1px solid var(--line-2);border-radius:var(--r-2);padding:2px}
.ofm_shell .ofm_seg button{padding-inline:var(--s-2);color:var(--fg-1);border-radius:var(--r-1)}
.ofm_shell .ofm_seg button[aria-pressed=true]{background:var(--bg-2);color:var(--accent);box-shadow:0 1px 2px var(--line-2)}
.ofm_shell .ofm_seg button:active{background:var(--accent-soft)}
.ofm_shell summary{
  min-block-size:var(--tap);box-sizing:border-box;align-content:center;font:var(--type-compact);cursor:pointer;
}
.ofm_shell .ofm_diagnostics{justify-self:start;color:var(--fg-2)}
.ofm_shell .ofm_diagnostics code{display:block;white-space:normal}
.ofm_shell :is(select.ofm_atlascontrol,select.ofm_input){
  appearance:none;min-block-size:var(--tap);padding-inline-end:2.2em;transition:none;cursor:pointer;color:var(--fg-0);
  background-image:linear-gradient(45deg,transparent 50%,var(--fg-2) 50%),linear-gradient(135deg,var(--fg-2) 50%,transparent 50%);
  background-position:right 1em center,right calc(1em - 4px) center;background-size:4px 4px;background-repeat:no-repeat;
}
.ofm_shell select:is(.ofm_atlascontrol,.ofm_input):hover:not(:disabled){border-color:var(--fg-2)}
.ofm_shell :is(.ofm_atlascontrol,.ofm_input):active:not(:disabled){border-color:var(--accent)}
.ofm_shell :is(.ofm_atlascontrol,.ofm_input):disabled{cursor:default;opacity:.6}
.ofm_shell .ofm_atlasbutton[aria-busy=true]{opacity:.75}
.ofm_shell :is(.ofm_extfoot,.ofm_extdetail) .ofm_atlasbutton[data-variant=primary][aria-busy=true]{
  background:var(--bg-3);color:var(--fg-0);opacity:1
}
.ofm_shell .ofm_seg button:hover:not(:disabled):not([aria-pressed=true]){background:var(--bg-2);color:var(--fg-0)}
.ofm_shell .ofm_seg button:disabled{cursor:default;opacity:.6}
.ofm_shell .ofm_setrow .ofm_setrowhint{font:var(--type-compact)}
.ofm_shell .ofm_setrow:has(:is(select,input)) .ofm_setrowtail{inline-size:min(12rem,100%)}
.ofm_shell .ofm_setrowtail :is(select.ofm_atlascontrol,input.ofm_input){inline-size:100%;min-inline-size:0;max-inline-size:none;box-sizing:border-box}
.ofm_shell[data-page=settings] .ofm_input{min-inline-size:0;max-inline-size:100%;box-sizing:border-box}
.ofm_shell[data-page=settings] .ofm_settingsbody .ofm_field{flex:1 1 min(260px,100%);min-inline-size:0;max-inline-size:100%}
.ofm_shell[data-page=settings] .ofm_settingsbody .ofm_field>.ofm_input{inline-size:100%}
.ofm_shell .ofm_switch i{border-color:var(--control-line);transition:none}
.ofm_shell .ofm_switch:hover:not(:disabled) i{background:var(--bg-3);border-color:var(--fg-2)}
.ofm_shell .ofm_switch[aria-checked=true]:hover:not(:disabled) i{background:color-mix(in srgb,var(--accent) 90%,var(--fg-0));border-color:var(--accent)}
.ofm_shell .ofm_switch:active:not(:disabled) i::after{transform:translateX(2px)}
.ofm_shell .ofm_switch[aria-checked=true]:active:not(:disabled) i::after{transform:translateX(14px)}
.ofm_shell .ofm_switch:disabled{cursor:default;opacity:.6}
.ofm_shell .ofm_switch i::after{transition:transform var(--dur-2) var(--ease-ofm)}
.ofm_shell .ofm_switch:active i::after,
.ofm_shell .ofm_switch[aria-checked=true]:active i::after{inline-size:18px}
.ofm_shell .ofm_note{font:var(--type-compact)}
.ofm_shell[data-page=settings] .ofm_pageheader{margin-block-end:var(--s-4)}
.ofm_shell .ofm_pageheader>div{min-inline-size:0}
.ofm_shell .ofm_setrowlabel{font-weight:600}
.ofm_shell :is(.ofm_nativework,.ofm_logwork){display:grid;gap:var(--s-4);min-inline-size:0}
.ofm_shell .ofm_nativehead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s-3)}
.ofm_shell .ofm_nativehead>div{flex:1 1 224px}
.ofm_shell :is(.ofm_nativehead,.ofm_loghead) p{max-inline-size:60ch;margin:0}
.ofm_shell .ofm_loghead,.ofm_shell .ofm_logrecords{display:grid;gap:var(--s-2)}
.ofm_logintro{display:flex;flex-wrap:wrap;justify-content:space-between;gap:var(--s-1) var(--s-3)}
.ofm_shell .ofm_logtools{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2)}
.ofm_loglist{border-block-start:1px solid var(--line-1)}
.ofm_logentry{border-block-end:1px solid var(--line-1)}
.ofm_logentry>summary{
  display:grid;grid-template-columns:minmax(0,1fr) minmax(5ch,auto) minmax(6ch,auto) auto;align-items:center;
  box-sizing:border-box;min-block-size:56px;gap:var(--s-2);padding:var(--s-2);cursor:pointer;list-style:none;
}
.ofm_logentry>summary:hover,.ofm_logentry[open]>summary{background:var(--bg-2)}
.ofm_logentry>summary:focus-visible{outline-offset:-2px}
.ofm_logentry strong{display:block;overflow-wrap:anywhere;font:var(--type-h3)}
.ofm_logentry time,.ofm_logentry .ofm_note{color:var(--fg-2);font:var(--type-label);font-variant-numeric:tabular-nums}
.ofm_logentry>summary .ofm_note{text-align:end;white-space:nowrap}
.ofm_logoutcome{display:block}
.ofm_logfailed .ofm_logoutcome{color:var(--err)}
.ofm_logentry>summary svg{transition:transform var(--dur-2) var(--ease-ofm)}
.ofm_logentry[open]>summary svg{transform:rotate(90deg)}
.ofm_logentry dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,120px),1fr));gap:var(--s-3);margin:0;padding:var(--s-3) var(--s-2)}
.ofm_logentry dt{font:var(--type-label);color:var(--fg-2)}
.ofm_logentry dd{margin:0;overflow-wrap:anywhere}
.ofm_logerror{margin:0;padding:0 var(--s-2) var(--s-3);overflow-wrap:anywhere}
.ofm_shell .ofm_enginebar h2{font:var(--type-h3);letter-spacing:-.01em}
.ofm_shell .ofm_enginebar h2::before{content:none}
.ofm_shell .ofm_optionalmanage>summary{font:var(--type-compact);color:var(--fg-1)}
.ofm_shell .ofm_optionalcontrols .ofm_optionaldiag code{display:block}
.ofm_shell .ofm_optionalcontrols .ofm_optionalheading{font:var(--type-h3);margin:var(--s-2) 0 0}
.ofm_shell .ofm_optionalcontrols .ofm_engineempty{border:0;background:none;padding:0}
.ofm_shell :is(.ofm_eacauth,.ofm_eacpool){padding:var(--s-4);border-radius:var(--r-3);background:var(--bg-2);border:1px solid var(--line-1)}
.ofm_shell .ofm_eacauth .ofm_note{margin:0;max-inline-size:60ch}
.ofm_eacstatus{display:grid;align-items:start;gap:var(--s-4)}
.ofm_eacstatus>*{min-inline-size:0}
.ofm_eacstatus .ofm_row>.ofm_note{margin:0}
.ofm_shell .ofm_restricted{opacity:1;background:var(--bg-2)!important;box-shadow:none!important}
.ofm_restricted .ofm_switch i{--accent:var(--bg-4);--accent-ink:var(--fg-1)}
.ofm_shell .ofm_eacsteps{align-items:center}
.ofm_eacsteps:empty{display:none}
.ofm_shell .ofm_workspace{min-block-size:0}
.ofm_shell[data-ofm-availability=ready]:is([data-page=accounts],[data-page=channels],[data-page=aggregate],[data-page=routing],[data-page=eac],[data-page=gateway],[data-page=news],[data-page=picks],[data-page=sponsor],[data-page=saver]) .ofm_workspace{min-block-size:min(540px,68dvh)}
.ofm_overview{gap:var(--s-4);animation:none}
.ofm_overview>.ofm_pageheader{margin:0}
.ofm_shell .ofm_statusband{grid-template-columns:repeat(2,minmax(0,1fr));background:var(--bg-1)}
.ofm_shell .ofm_statusband>div{
  display:grid;place-content:start;gap:var(--s-1);min-inline-size:0;padding:var(--s-2) var(--s-3);
}
.ofm_shell .ofm_statusband dd{
  display:flex;align-items:center;min-block-size:1.54em;margin:0;font:var(--type-compact);font-weight:650;
}
.ofm_overviewgrid{align-items:start;gap:var(--s-3)}
.ofm_usageview,.ofm_inspect{gap:var(--s-2);align-content:start}
.ofm_usageslot{display:grid;gap:var(--s-2);min-block-size:calc(1.8rem + 9.3125rem + var(--s-2));min-inline-size:0}
.ofm_usageslot>p,.ofm_ledgerview>p{margin:0}
.ofm_usageslot>.ofm_usagemeta{min-block-size:1.8rem}
.ofm_usageactionplaceholder{min-block-size:var(--tap);align-items:center}
.ofm_usageslot:has(>[data-ofm-state=empty]){align-content:center}
.ofm_overview .ofm_usageview:not(:has(.ofm_usageplot)){padding:0;border:0;background:none}
.ofm_overview .ofm_usageview:not(:has(.ofm_usageplot)) .ofm_usageslot{
  min-block-size:6rem;padding:var(--s-3) var(--s-4);box-sizing:border-box;
  background:var(--inset-surface);border-radius:var(--r-2);
}
.ofm_overview .ofm_usageview:not(:has(.ofm_usageplot)) .ofm_chartskeleton{min-block-size:0}
.ofm_overviewaccess{display:grid;gap:var(--s-2)}
.ofm_overviewaccess h2{font:var(--type-h2);margin:0}
.ofm_overviewaccessgroup{background:var(--inset-surface);border-radius:var(--r-2);padding-inline:var(--s-4)}
.ofm_overviewgateway{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s-2);padding-block:var(--s-2)}
.ofm_overviewgateway>strong{margin-inline-end:auto}
.ofm_overviewgateway .ofm_badgestate{margin-inline-end:var(--s-2)}
.ofm_overviewaccessgroup details{border-block-start:1px solid var(--line-2)}
.ofm_overviewaccessgroup details ol{margin:0 0 var(--s-3);padding-inline-start:var(--s-5);color:var(--fg-1)}
.ofm_overviewguide{border-block-start:1px solid var(--line-2);padding-block-start:var(--s-2)}
.ofm_providerlayout{display:grid;gap:var(--s-4);min-inline-size:0;align-items:start}
.ofm_providerlayout[data-mode=split][data-selected=true]{grid-template-columns:minmax(0,1.12fr) minmax(0,1fr)}
.ofm_providerlayout[data-mode=page][data-selected=true]>.ofm_providerlist{display:none}
.ofm_supplierpage[data-full-detail=true]>.ofm_directoryhero,
.ofm_supplierpage[data-full-detail=true]>.ofm_sec>:not(.ofm_providerlayout),
.ofm_supplierpage>.ofm_sec>.ofm_sechead{display:none}
.ofm_shell .ofm_supplierpage{gap:var(--s-3)}
.ofm_shell .ofm_supplierpage>.ofm_directoryhero{flex-flow:row wrap;align-items:center;justify-content:space-between;padding-block-end:var(--s-2)}
.ofm_suppliermeta{display:grid;gap:var(--s-1);font:var(--type-compact);color:var(--fg-1)}
.ofm_suppliermeta small{font:var(--type-label);color:var(--fg-2)}
.ofm_supplierpage .ofm_directorytools{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--s-2);inline-size:min(100%,40rem)}
.ofm_supplierpage .ofm_directorytools label:first-child{grid-column:1/-1}
@container ofm (width >= 840px){
  .ofm_supplierpage .ofm_directorytools{grid-template-columns:minmax(0,1fr) minmax(0,9rem) minmax(0,9rem)}
  .ofm_supplierpage .ofm_directorytools label:first-child{grid-column:auto}
}
.ofm_providerremove{display:grid;gap:var(--s-2);border-block-start:1px solid var(--line-2);padding-block-start:var(--s-3);margin-block-start:var(--s-2)}
.ofm_providerremove p{margin:0}
.ofm_providerlist{border-block:1px solid var(--line-2);min-inline-size:0}
.ofm_shell .ofm_providerrow{
  display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;inline-size:100%;padding:var(--s-2) var(--s-3);
  min-block-size:56px;text-align:start;align-items:center;border-radius:0;
}
.ofm_providerrow + .ofm_providerrow{border-block-start:1px solid var(--line-1)}
.ofm_providerrow strong,.ofm_providerrow small{display:block;overflow-wrap:anywhere}
.ofm_providerrow small,.ofm_providerrow .ofm_providertag{font:var(--type-label);color:var(--fg-2)}
.ofm_providerrow .ofm_providertag{justify-self:end;text-align:end;white-space:nowrap}
.ofm_providerdetail{min-inline-size:0;display:grid;gap:var(--s-3);justify-items:start}
.ofm_providerdetail h3{font:var(--type-h2);margin:0;overflow-wrap:anywhere}
.ofm_providerdetail .ofm_directorydetail{inline-size:100%;min-inline-size:0}
.ofm_providerlayout[data-mode=split] .ofm_providerdetail{border-inline-start:1px solid var(--line-2);padding-inline-start:var(--s-4)}
.ofm_usageslot .ofm_pagestate{margin:0;padding:0;background:none;border:0;gap:var(--s-1)}
.ofm_usageslot .ofm_pagestate h2{font:var(--type-h3)}
.ofm_usageslot .ofm_stateicon{inline-size:28px;block-size:28px}
.ofm_inspect{
  background:none;border:0;border-block-start:1px solid var(--line-2);border-radius:0;padding:var(--s-2) 0 0;
}
.ofm_inspectrow{grid-template-columns:24px minmax(0,1fr) auto;align-items:center;padding:var(--s-2) 0}
.ofm_inspectrow:first-child{padding-block-start:var(--s-2)}
.ofm_inspectrow .ofm_inspecticon{align-self:start;margin-block-start:var(--s-1)}
.ofm_inspectrow button{justify-self:end}
.ofm_usageview .ofm_notice{align-items:center;border-inline-start:2px solid var(--notice-ink);padding-block:var(--s-2)}
.ofm_usageview .ofm_notice>svg{margin:0}
.ofm_usageview .ofm_notice>div{flex:1 1 120px}
.ofm_usagenumber{display:inline-flex;align-items:baseline;gap:var(--s-2)}
.ofm_usageplot[data-week]{grid-template-columns:repeat(7,minmax(0,1fr));gap:var(--s-1)}
.ofm_usageplot[data-week] li{grid-template-rows:auto 88px auto}
.ofm_usageplot [data-recorded=false]{color:var(--fg-2)}
.ofm_usageplot i{max-inline-size:var(--s-6);inline-size:65%}
.ofm_usageplot time{white-space:nowrap}
.ofm_usagekey{margin:0;color:var(--fg-2);font:var(--type-label)}
.ofm_shimmerline,.ofm_chartskeleton i{display:block;border-radius:var(--r-1);background:var(--bg-4)}
.ofm_shimmerline{block-size:.75rem;inline-size:5em}
.ofm_chartskeleton{display:grid;align-content:center;gap:var(--s-3);min-block-size:64px}
.ofm_usageview .ofm_chartskeleton{min-block-size:calc(105px + 2.25rem + var(--s-2))}
.ofm_chartskeleton i{block-size:var(--s-2);inline-size:min(45%,14rem)}
.ofm_chartskeleton i:nth-child(2){inline-size:min(65%,20rem)}
.ofm_overviewproblem{
  inline-size:min(100%,560px);box-sizing:border-box;padding:var(--s-4);border:1px solid var(--line-2);border-radius:var(--r-3);background:var(--bg-2);
}
.ofm_overviewproblem .ofm_pagestate,.ofm_shell .ofm_resultstate{
  display:grid;grid-template-columns:auto minmax(0,1fr);align-items:start;justify-items:start;gap:var(--s-2) var(--s-3);
}
.ofm_overviewproblem .ofm_pagestate .ofm_stateicon,.ofm_resultstate .ofm_stateicon{grid-row:1 / span 2;margin:0}
.ofm_overviewproblem .ofm_pagestate p,.ofm_resultstate p{margin-block-start:var(--s-1)}
.ofm_overviewproblem .ofm_pagestate .ofm_atlasbutton,.ofm_resultstate :is(button,a){grid-column:2;margin-block-start:0}
.ofm_shell .ofm_resultstate>.ofm_diagnostics{grid-column:2}
.ofm_accesscheck{display:block;margin-block-start:var(--s-1);color:var(--fg-2);font:var(--type-compact)}
.ofm_ledgermain{
  display:grid;gap:var(--s-3);min-inline-size:0;padding:var(--s-3);
  border:1px solid var(--line-2);border-radius:var(--r-3);background:var(--bg-2);
}
.ofm_ledgertools,.ofm_marketnav{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--s-2)}
.ofm_ledgerview{padding:var(--s-3) var(--s-1) var(--s-1);border-block-start:1px solid var(--line-1);min-inline-size:0}
.ofm_ledgerview .ofm_pagestate{padding:0;border:0;background:none}
.ofm_usagefold{padding:0 var(--s-3);border:1px solid var(--line-2);border-radius:var(--r-2)}
.ofm_usagefold:not([open]) > :not(summary){display:none}
.ofm_usagefold[open] > :not(summary){margin-block-end:var(--s-3)}
.ofm_markettools{display:grid;gap:var(--s-2)}
.ofm_shell[data-page=extensions] .ofm_page:has(>.ofm_markettools){gap:var(--s-3)}
.ofm_marketwork{display:grid;gap:var(--s-2);min-inline-size:0}
.ofm_marketwork .ofm_exttoolbar{margin:0;gap:var(--s-2)}
.ofm_marketwork .ofm_extsearch{flex:1 1 200px;min-inline-size:0}
.ofm_marketwork select.ofm_atlascontrol{width:auto;max-inline-size:100%}
.ofm_shell .ofm_nativelist{display:grid;background:var(--bg-2);border:1px solid var(--line-2);border-radius:var(--r-2)}
.ofm_shell .ofm_nativerow{
  display:grid;grid-template-columns:minmax(0,1fr) auto;justify-content:stretch;text-align:start;
  gap:2px var(--s-2);padding:var(--s-2) var(--s-3);border-radius:0;
}
.ofm_nativerow + .ofm_nativerow{border-block-start:1px solid var(--line-1)}
.ofm_nativerow small{grid-column:1;color:var(--fg-2);font:var(--type-label)}
.ofm_nativerow svg{grid-column:2;grid-row:1 / span 2;color:var(--fg-2)}
.ofm_shell .ofm_recogrid{grid-template-columns:repeat(auto-fit,minmax(min(272px,100%),1fr));gap:var(--s-3)}
.ofm_connectlist,.ofm_connectdetail,.ofm_connectgroup{min-inline-size:0;display:grid;gap:var(--s-3)}
.ofm_connectlist .ofm_providerrow{padding-inline:var(--s-2)}
.ofm_connectlist .ofm_providerrow strong{font-weight:600}
.ofm_connectlist .ofm_providerrow .ofm_atlasicon{color:var(--fg-2)}
.ofm_connectpage :is(h2,h3,.ofm_pageheader p,.ofm_directorycount,.ofm_providerrow strong,.ofm_providerrow small,.ofm_providertag,dt,dd,.ofm_note,.ofm_notice strong),
:is(.ofm_connectpage,.ofm_connectdialog) :is(.ofm_atlasfield label,.ofm_atlasbutton,.ofm_atlascontrol,.ofm_btn,.ofm_notice p),
.ofm_connectdialog :is(h2,h3,.ofm_chanfold b){font-synthesis:none;backface-visibility:hidden}
/* Keep the opaque canvas on the workspace so Chromium composites its content in grayscale. */
.ofm_shell:is([data-page=native-accounts],[data-page=channels],[data-page=aggregate],[data-page=eac],[data-page=ledger],[data-page=gateway],[data-page=upgrade])
>.ofm_workspace>:is(.ofm_pageheader,.ofm_page,.ofm_pagestate){transform:translateZ(0)}
.ofm_shell[data-page=gateway] .ofm_hero{overflow:visible}
.ofm_connectpage>.ofm_pageheader{margin-block-end:0;padding-block-end:var(--s-3);border-block-end:1px solid var(--line-2)}
.ofm_shell[data-page=native-accounts] .ofm_connectpage>.ofm_pageheader{padding-block-end:0;border-block-end:0}
.ofm_shell[data-page=native-accounts] .ofm_connectpage .ofm_providerlist{border-block-end:0}
.ofm_directoryloading>p{margin:0;padding:var(--s-2);font:var(--type-compact);color:var(--fg-2)}
.ofm_directoryplaceholder{display:grid;grid-template-columns:16px 40% 48px;justify-content:space-between;align-items:center;min-block-size:48px;padding-inline:var(--s-2);border-block-start:1px solid var(--line-1)}
.ofm_directoryplaceholder i{block-size:var(--s-2);border-radius:var(--r-1);background:var(--bg-3)}
.ofm_providerlayout[data-mode=split][data-tools=true]{grid-template-columns:minmax(0,1.12fr) minmax(0,1fr)}
.ofm_connectsummary{min-inline-size:0;display:grid;gap:var(--s-4)}
.ofm_connectsummary[hidden]{display:none}
.ofm_providerlayout[data-mode=split] .ofm_connectsummary{padding-inline-start:var(--s-4);border-inline-start:1px solid var(--line-2)}
.ofm_connectlist .ofm_providerrow:focus-visible{outline-offset:-4px}
.ofm_providerlayout[data-mode=page][data-selected=true]>.ofm_connectlist,
.ofm_connectpage:has(.ofm_providerlayout[data-mode=page][data-selected=true])>.ofm_connectgroup{display:none}
.ofm_connectdetail>div{inline-size:100%;min-inline-size:0}
.ofm_connectdetail .ofm_chan{padding:0;background:none;border:0;border-radius:0;box-shadow:none}
.ofm_connectdetail .ofm_chan::before{content:none}
.ofm_connectdetail :is(.ofm_btn,.ofm_minibtn,.ofm_foldtoggle,summary),.ofm_connectgroup :is(.ofm_btn,.ofm_switch){min-block-size:40px;min-inline-size:40px}
.ofm_connectdetail .ofm_chanmeta{flex-wrap:wrap}
.ofm_connectdetail h2,.ofm_connectgroup h2,.ofm_connectgroup h3{font:var(--type-h2);margin:0;overflow-wrap:anywhere}
.ofm_connectdialog .ofm_connectdetail{padding:0 var(--s-4) var(--s-4);overflow:auto;overscroll-behavior:contain}
.ofm_connectgroup{border-block-start:1px solid var(--line-2);padding-block-start:var(--s-3)}
.ofm_connectgroup form.ofm_connectgroup{border:0;padding-block-start:0}
.ofm_connectgroup .ofm_note{margin:0;overflow-wrap:anywhere}
.ofm_connectgroup .ofm_atlascontrol{max-inline-size:100%}
.ofm_connectgroup dl{display:flex;flex-wrap:wrap;gap:var(--s-3) var(--s-5);margin:0;font-variant-numeric:tabular-nums}
.ofm_connectgroup dt{color:var(--fg-2);font:var(--type-label)}
.ofm_connectgroup dd{margin:var(--s-1) 0 0;font:var(--type-h2)}
.ofm_connectgroup .ofm_notice{min-block-size:40px}
.ofm_middlewaregroup{gap:0}
.ofm_middlewaregroup>.ofm_row{padding-block-end:var(--s-2)}
[data-ofm-middleware]{gap:var(--s-2);padding-block:var(--s-3)}
.ofm_middlewarehead{display:grid;grid-template-columns:minmax(0,1fr) 6ch 5.5rem;gap:var(--s-2);align-items:center}
.ofm_middlewarehead h3{font:var(--type-h3)}
.ofm_packagestate{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--s-2);align-items:center;justify-items:start;min-block-size:calc(var(--tap) + 2px)}
.ofm_packagestate .ofm_nativelist{display:flex;flex-wrap:wrap;max-inline-size:100%;border:0;outline:1px solid var(--line-2);outline-offset:-1px}
.ofm_packagestate .ofm_nativerow>span{overflow-wrap:anywhere}
.ofm_packagestate[data-ofm-state=error]>.ofm_note{color:var(--err);font-weight:600}
.ofm_shell .ofm_channelinfo{border-block-start:1px solid var(--line-1);color:var(--fg-2)}
.ofm_shell .ofm_channelinfo>summary{padding-inline:var(--s-1);color:var(--fg-1)}
.ofm_shell .ofm_channelinfofacts{display:grid;gap:var(--s-2);padding-block-end:var(--s-2)}
.ofm_shell .ofm_recocard{padding:var(--s-4);gap:var(--s-2);background:var(--bg-2)}
.ofm_shell .ofm_recocard:hover{transform:none;box-shadow:none}
.ofm_shell .ofm_recocard::before,.ofm_shell .ofm_recostar::after{content:none}
.ofm_shell :is(.ofm_recostar,.ofm_recogo,.ofm_recochip):hover{transform:none;box-shadow:none}
@container ofm (width < 24rem){
  .ofm_shell .ofm_setrow:has(:is(select,input)){grid-template-columns:minmax(0,1fr);gap:var(--s-2);padding-block:var(--s-3)}
  .ofm_shell .ofm_setrow:has(:is(select,input)) .ofm_setrowtail{justify-self:stretch;inline-size:100%}
  .ofm_compactspaces svg{display:none}
}
@container ofm (width < 600px){
  .ofm_shell .ofm_disclaimer :is(.ofm_dialoghead,.ofm_annbody,.ofm_annfoot){padding-inline:var(--s-4)}
}
.ofm_shell[data-ofm-motion=off] .ofm_atlasbutton:active .ofm_atlasicon{transform:none}
@media(prefers-reduced-motion:reduce){
  .ofm_root.ofm_shell *, .ofm_root.ofm_shell *::before, .ofm_root.ofm_shell *::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}
  .ofm_shell .ofm_atlasbutton:active .ofm_atlasicon{transform:none}
}
`

    // ── helpers ───────────────────────────────────────────────────────────────
    // Resolve against the page base to preserve reverse-proxy prefixes (#54).
    const API = (() => {
      try { return new URL('api/our-free-model', document.baseURI).pathname } catch { return '/api/our-free-model' }
    })()
    const SEASON = ['#4C8DFF', '#3ECFA0', '#F2A65A', '#E36AA6', '#8B7BF0', '#39B8C4', '#D9743E', '#7BB24A']

    async function api(path, options) {
      // Abort stalled requests so they cannot block onboarding.
      // Benchmarks, upgrades and probes can override the default timeout.
      const { timeout = 8000, ...fetchOptions } = options ?? {}
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeout)
      try {
        const response = await fetch(`${API}${path}`, { ...fetchOptions, redirect: 'error', signal: ctrl.signal })
        const text = await response.text()
        let payload
        try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { error: text.slice(0, 200) } }
        if (!response.ok) throw Object.assign(new Error(payload?.error ?? `HTTP ${response.status}`), { status: response.status })
        return payload
      } finally {
        clearTimeout(timer)
      }
    }

    const post = (path, body, timeout) => api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
      ...timeout === undefined ? {} : { timeout },
    })

    function useAsync(loader, deps, retainSnapshot = false, session) {
      const [state, setState] = useState({ status: 'loading', data: undefined, error: '' })
      const owner = useRef(null)
      const latest = useRef(null)
      const generation = useRef(0)
      const run = useCallback(async () => {
        if (owner.current !== run) return false
        const request = { generation: ++generation.current, session: session?.generation.current }
        latest.current = request
        const isCurrent = () => latest.current === request && generation.current === request.generation &&
          request.session === session?.generation.current
        setState(current => ({ ...current, status: 'loading' }))
        try {
          const data = await loader()
          if (!isCurrent()) return false
          setState({ status: 'ready', data, error: '', ...(retainSnapshot ? { syncedAt: Date.now() } : {}) })
          return true
        } catch (error) {
          if (!isCurrent()) return false
          const httpStatus = error?.status
          const denied = httpStatus === 401 || httpStatus === 403
          if (session && denied) { session.block(httpStatus); return false }
          const keep = retainSnapshot && !denied
          setState(current => ({
            status: 'error', data: keep ? current.data : undefined, error: String(error?.message ?? error),
            ...(retainSnapshot ? { httpStatus, syncedAt: keep ? current.syncedAt : undefined } : {}),
          }))
          return false
        }
      }, deps)
      const invalidate = useCallback(() => {
        if (owner.current === null) return
        generation.current += 1
        latest.current = null
        setState({ status: 'loading', data: undefined, error: '' })
      }, [])
      useEffect(() => {
        owner.current = run
        void run()
        // Cleanup owns manual reloads too, including callbacks retained by an old dependency set.
        return () => { owner.current = null; latest.current = null; generation.current += 1 }
      }, [run])
      const patch = updater => setState(current => current.data ? { ...current, data: updater(current.data) } : current)
      return { ...state, reload: run, invalidate, patch }
    }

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
    function money(value, locale) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      const digits = Math.abs(n) >= 100 ? 0 : 2
      try {
        return n.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US',
          { minimumFractionDigits: digits, maximumFractionDigits: digits })
      } catch { return n.toFixed(digits) }
    }

    /** Format a balance with the formatter its declared unit calls for. */
    function balanceText(value, capability, locale, full = false) {
      if (capability?.unit === 'dollars') return money(value, locale)
      if (full) {
        const number = Number(value)
        if (!Number.isFinite(number)) return '—'
        return number.toLocaleString(String(locale).toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US', { maximumFractionDigits: 6 })
      }
      return kilo(value)
    }

    function ago(ts, locale) {
      if (!ts) return '—'
      const zh = String(locale ?? '').toLowerCase().startsWith('zh')
      // A future timestamp is a deadline, not an age: the lane breaker's
      // `retryAt` is in the future by definition, and reading it through the
      // past-tense branch printed "1 秒前" for a window still nineteen hours
      // out. `until(…)` below is the honest reading of the same instant.
      if (ts > Date.now()) return until(ts, locale)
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
      if (seconds < 60) return zh ? `${seconds} 秒后` : `in ${seconds}s`
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return zh ? `${minutes} 分钟后` : `in ${minutes}m`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return zh ? `${hours} 小时后` : `in ${hours}h`
      return zh ? `${Math.floor(hours / 24)} 天后` : `in ${Math.floor(hours / 24)}d`
    }

    function copy(text, done) {
      const finish = ok => done(ok)
      if (navigator?.clipboard?.writeText !== undefined) {
        navigator.clipboard.writeText(text).then(() => finish(true), () => finish(legacy(text)))
        return
      }
      finish(legacy(text))
    }
    function legacy(text) {
      let area, active
      try {
        active = document.activeElement
        // A modal dialog makes the rest of the document inert. Put the
        // off-screen copy field in the active top layer (or the document when
        // no dialog is open), select that field directly, and restore focus.
        const host = active?.closest?.('dialog[open]') ?? document.querySelector('dialog[open]:modal') ?? document.body
        area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.left = '0'
        area.style.top = '0'
        area.style.width = '1px'
        area.style.height = '1px'
        area.style.opacity = '0'
        area.style.pointerEvents = 'none'
        area.setAttribute('aria-label', pluginTranslator()('atlas.copyEndpoint'))
        host.appendChild(area)
        area.focus({ preventScroll: true })
        area.select()
        area.setSelectionRange(0, text.length)
        const ok = document.execCommand('copy')
        return ok
      } catch { return false } finally {
        area?.remove()
        if (active?.isConnected) active.focus?.({ preventScroll: true })
      }
    }

    // ── announcement HTML: strict allowlist, no innerHTML sink ───────────────
    // The feed is authored by the repository owner, but rendering is a trust
    // boundary of its own: the feed URL can be pointed anywhere, and a
    // compromised repository must never become script execution. Nothing here
    // hands a string to the HTML engine — the tokenizer walks the text, drops
    // everything off the allowlist, and builds a virtual tree that both React
    // and plain DOM can materialize. The same parser is exercised headlessly
    // by scripts/sanitize-test.mjs.
    const ALLOWED_TAGS = new Set(['a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul'])
    /** Everything these elements contain is dropped, closing tag included. */
    const DROP_CONTENT_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'textarea', 'title', 'svg', 'math', 'form', 'input', 'button', 'select', 'option', 'video', 'audio', 'canvas', 'link', 'meta', 'base'])
    const VOID_TAGS = new Set(['br', 'hr', 'img'])
    const MAX_HTML_NODES = 4000
    const ALLOWED_STYLE_PROPS = new Set(['color', 'background-color', 'text-align', 'font-weight', 'font-style', 'text-decoration'])
    const STYLE_CAMEL = { 'background-color': 'backgroundColor', 'text-align': 'textAlign', 'font-weight': 'fontWeight', 'font-style': 'fontStyle', 'text-decoration': 'textDecoration', color: 'color' }

    /** http(s), mailto and in-page fragments only; images additionally accept inline PNG/JPEG/GIF/WebP. */
    function safeUrl(raw, isImage) {
      const value = String(raw ?? '').trim()
      if (value === '' || value.length > 2000) return undefined
      const lower = value.toLowerCase()
      if (/^https?:\/\//.test(lower)) return value
      if (lower.startsWith('mailto:') && /^[^@\s]+@[^@\s]+$/.test(value.slice(7))) return value
      if (lower.startsWith('#')) return value
      if (isImage && /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)) return value
      return undefined
    }

    function sanitizeStyle(raw) {
      const out = {}
      for (const decl of String(raw ?? '').split(';')) {
        const idx = decl.indexOf(':')
        if (idx === -1) continue
        const prop = decl.slice(0, idx).trim().toLowerCase()
        const value = decl.slice(idx + 1).trim()
        if (!ALLOWED_STYLE_PROPS.has(prop) || value === '' || value.length > 120) continue
        if (/url\(|expression|javascript:|@|<|>/.test(value.toLowerCase())) continue
        out[STYLE_CAMEL[prop]] = value
      }
      return out
    }

    function sanitizeAttrs(tag, attrText) {
      const props = {}
      const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
      let match
      while ((match = attrRe.exec(attrText ?? '')) !== null) {
        const key = match[1].toLowerCase()
        const value = match[3] ?? match[4] ?? match[5] ?? ''
        if (key === 'style') {
          const style = sanitizeStyle(value)
          if (Object.keys(style).length > 0) props.style = style
          continue
        }
        if (tag === 'a' && key === 'href') {
          const url = safeUrl(value)
          if (url !== undefined) {
            props.href = url
            props.target = '_blank'
            props.rel = 'noopener noreferrer'
          }
          continue
        }
        if (tag === 'img' && key === 'src') {
          const url = safeUrl(value, true)
          if (url !== undefined) props.src = url
          continue
        }
        if ((tag === 'img' || tag === 'a') && key === 'title') { props.title = value.slice(0, 300); continue }
        if (tag === 'img' && key === 'alt') { props.alt = value.slice(0, 300); continue }
        if ((key === 'width' || key === 'height') && /^\d{1,4}$/.test(value)) { props[key] = Number(value); continue }
      }
      return props
    }

    /**
     * Tokenize announcement HTML into a virtual tree of
     * `{type:'el', tag, props, children}` and `{type:'text', text}` nodes.
     * Disallowed elements are unwrapped (their children survive); the content
     * of raw-text elements such as `<script>` is dropped entirely.
     */
    function parseSafeHtml(html) {
      if (typeof html !== 'string' || html.trim() === '') return []
      const root = { type: 'root', children: [] }
      const stack = [root]
      const top = () => stack[stack.length - 1]
      let nodes = 0
      let skipUntil = null
      const tokenRe = /<!--[\s\S]*?-->|<\/\s*([a-zA-Z][a-zA-Z0-9-]*)\s*>|<\s*([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/g
      let match
      while ((match = tokenRe.exec(html)) !== null) {
        if (nodes >= MAX_HTML_NODES) break
        if (match[0].startsWith('<!--')) continue
        if (match[4] !== undefined) {
          if (skipUntil === null) {
            const text = match[4]
            if (text.trim() !== '' || (top().children.length > 0 && typeof top().children[top().children.length - 1] !== 'string')) {
              top().children.push(text)
            }
          }
          continue
        }
        const name = (match[1] ?? match[2] ?? '').toLowerCase()
        if (name === '') continue
        if (match[1] !== undefined) {
          // closing tag
          if (skipUntil !== null) {
            if (name === skipUntil) skipUntil = null
            continue
          }
          if (!ALLOWED_TAGS.has(name)) continue
          let depth = stack.length - 1
          while (depth > 0 && stack[depth].tag !== name) depth -= 1
          if (depth === 0) continue
          while (stack.length - 1 > depth) {
            const dropped = stack.pop()
            top().children.push(...dropped.children)
          }
          const frame = stack.pop()
          top().children.push({ type: 'el', tag: frame.tag, props: frame.props, children: frame.children })
          nodes += 1
          continue
        }
        // opening tag
        if (skipUntil !== null) continue
        if (DROP_CONTENT_TAGS.has(name)) { skipUntil = name; continue }
        if (!ALLOWED_TAGS.has(name)) continue
        const props = sanitizeAttrs(name, match[3])
        if (name === 'img' && props.src === undefined) continue
        if (VOID_TAGS.has(name)) {
          top().children.push({ type: 'el', tag: name, props, children: [] })
          nodes += 1
          continue
        }
        stack.push({ tag: name, props, children: [] })
      }
      while (stack.length > 1) {
        const frame = stack.pop()
        top().children.push(...frame.children)
      }
      return root.children
    }

    /** Materialize the virtual tree as React elements (keys are positional). */
    function htmlToReact(nodes) {
      return nodes.map((node, index) => typeof node === 'string'
        ? node
        : h(node.tag, { key: index, ...node.props }, ...htmlToReact(node.children ?? [])))
    }

    /** Materialize the virtual tree as DOM nodes (for toasts and modals). */
    function htmlToDom(nodes) {
      return nodes.map(node => {
        if (typeof node === 'string') return document.createTextNode(node)
        const el = document.createElement(node.tag)
        for (const [key, value] of Object.entries(node.props ?? {})) {
          if (key === 'style') { Object.assign(el.style, value); continue }
          el.setAttribute(key, String(value))
        }
        for (const child of htmlToDom(node.children ?? [])) el.appendChild(child)
        return el
      })
    }

    // ── toasts: a vanilla-DOM host so pushes surface on every page ───────────
    // Slot content only exists where the shell mounts it; a toast that lived
    // inside the settings section would be invisible everywhere else. This
    // host attaches to document.body, outside the app root, and needs no
    // react-dom — the body renders through the same allowlist parser.
    function toastHost() {
      let host = document.querySelector('.ofm_toasts')
      if (host === null) {
        host = document.createElement('div')
        host.className = 'ofm_toasts ofm_portal'
        for (const role of ['status', 'alert']) {
          const live = document.createElement('span')
          live.className = 'ofm_live'
          live.setAttribute('role', role)
          live.setAttribute('aria-atomic', 'true')
          host.appendChild(live)
        }
        document.body.appendChild(host)
      }
      applyPortalAppearance(host)
      return host
    }

    function showToast({ title, body, html, tone, actions = [], holdMs = 10000 }) {
      try {
        const host = toastHost()
        const card = document.createElement('div')
        card.className = 'ofm_toast' + (tone === undefined ? '' : ` ${tone}`)
        const t = pluginTranslator()
        card.lang = languageTag(t)
        const head = document.createElement('div')
        head.className = 'ofm_toasttitle'
        head.appendChild(document.createTextNode(title ?? ''))
        const close = document.createElement('button')
        close.type = 'button'
        close.className = 'ofm_toastclose'
        close.setAttribute('aria-label', t('atlas.close'))
        close.title = t('atlas.close')
        close.textContent = '✕'
        close.addEventListener('click', () => card.remove())
        head.appendChild(close)
        card.appendChild(head)
        if (body !== undefined && body !== '') {
          const area = document.createElement('div')
          area.className = 'ofm_toastbody'
          area.textContent = String(body)
          card.appendChild(area)
        } else if (html !== undefined) {
          const area = document.createElement('div')
          area.className = 'ofm_toastbody'
          for (const node of htmlToDom(parseSafeHtml(html))) area.appendChild(node)
          card.appendChild(area)
        }
        if (actions.length > 0) {
          const row = document.createElement('div')
          row.className = 'ofm_toastactions'
          for (const action of actions) {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'ofm_btn'
            btn.textContent = action.label
            btn.addEventListener('click', () => { card.remove(); action.onClick?.() })
            row.appendChild(btn)
          }
          card.appendChild(row)
        }
        host.appendChild(card)
        while (host.children.length > 6) host.children[2]?.remove()
        const live = host.querySelector(tone === 'urgent' || tone === 'error' || tone === 'warn' ? '[role=alert]' : '[role=status]')
        if (live) {
          live.lang = card.lang
          live.textContent = ''
          setTimeout(() => { live.textContent = [title, card.querySelector('.ofm_toastbody')?.textContent].filter(Boolean).join('。') }, 0)
        }
        if (holdMs > 0) {
          const timer = setTimeout(() => card.remove(), holdMs)
          timer.unref?.()
        }
        return card
      } catch { /* a toast must never break its caller */ }
      return undefined
    }

    /** Urgent announcement ids already shown on this page. Both the arrival
     *  push and the boot re-check consult it, so one announcement opens one
     *  modal per page load — a replace, never a stack. */
    const urgentShownIds = new Set()

    /** Modal surface for `urgent` announcements; dismiss runs the ack callback.
     *
     *  `holdMs` keeps the close control locked for that long with a visible
     *  countdown: an announcement that must be read should not be dismissible
     *  by reflex. The timer is one-shot and cleared with the modal. The hint
     *  text travels in from the caller like `confirmLabel`. */
    function showUrgentModal({ title, html, confirmLabel, onClose, holdMs = 0, holdHint = '' }) {
      try {
        document.querySelector('.ofm_scrim[data-ofm-urgent]')?.remove()
        const scrim = document.createElement('div')
        scrim.className = 'ofm_scrim ofm_portal'
        const t = pluginTranslator()
        applyPortalAppearance(scrim, t)
        scrim.setAttribute('data-ofm-urgent', 'true')
        const modal = document.createElement('div')
        modal.className = 'ofm_modal'
        modal.setAttribute('role', 'alertdialog')
        modal.setAttribute('aria-modal', 'true')
        const head = document.createElement('div')
        head.className = 'ofm_modalhead'
        head.textContent = title ?? ''
        const body = document.createElement('div')
        body.className = 'ofm_modalbody'
        for (const node of htmlToDom(parseSafeHtml(html ?? ''))) body.appendChild(node)
        const foot = document.createElement('div')
        foot.className = 'ofm_modalfoot'
        const ok = document.createElement('button')
        ok.type = 'button'
        ok.className = 'ofm_btn primary'
        ok.textContent = confirmLabel ?? t('news.gotIt')
        ok.addEventListener('click', () => {
          if (ok.disabled === true) return
          scrim.remove()
          if (holdTimer !== undefined) { clearTimeout(holdTimer); holdTimer = undefined }
          onClose?.()
        })
        foot.appendChild(ok)
        let remaining = Math.max(0, Math.round(Number(holdMs) || 0))
        let holdTimer
        const settle = () => {
          ok.disabled = false
          ok.textContent = confirmLabel ?? 'OK'
          hint?.remove()
          hint = undefined
        }
        // 倒计时提示行：告诉用户这不是坏的按钮，是刻意的三秒。
        let hint = remaining > 0 ? document.createElement('span') : undefined
        if (hint !== undefined) {
          hint.className = 'ofm_holdhint'
          hint.setAttribute('aria-live', 'polite')
          foot.appendChild(hint)
        }
        const tick = () => {
          if (remaining <= 0) { settle(); return }
          ok.disabled = true
          hint.textContent = String(holdHint ?? '').replace('{s}', String(Math.ceil(remaining / 1000)))
          holdTimer = setTimeout(() => { remaining = Math.max(0, remaining - 250); tick() }, 250)
        }
        tick()
        modal.appendChild(head)
        modal.appendChild(body)
        modal.appendChild(foot)
        scrim.appendChild(modal)
        document.body.appendChild(scrim)
      } catch { /* a modal must never break its caller */ }
    }

    /** OS-level notification, only when the user both opted in and granted. */
    function osNotify(title, body) {
      try {
        if (typeof Notification !== 'function' || Notification.permission !== 'granted') return
        new Notification(title, { body: String(body ?? '').slice(0, 200) })
      } catch { /* the in-app toast still fires */ }
    }

    const Switch = (props) => h('button', {
      type: 'button',
      className: 'ofm_switch',
      role: 'switch',
      'aria-label': props.ariaLabel ?? props.label,
      'aria-describedby': props.hintId,
      'aria-checked': props.checked ? 'true' : 'false',
      // Several call sites already pass `disabled` (the gateway switch does, while
      // its RPC is in flight) and it was silently dropped, so a switch stayed
      // clickable through a write it could not survive. Passing it through is what
      // those call sites meant.
      disabled: props.disabled === true,
      onClick: props.onChange,
    }, h('i'), props.hideLabel || props.label === undefined ? null : h('span', null, props.label))

    const Pill = (props) => h('span', { className: `ofm_pill${props.strong ? ' strong' : ''}` },
      props.tone === undefined ? null : h('span', { className: `ofm_dot ${props.tone}` }),
      props.children)

    const Button = props => h('button', {
      type: 'button',
      className: 'ofm_btn' + (props.kind === undefined ? '' : ' ' + props.kind),
      disabled: props.disabled,
      onClick: props.onClick,
      title: props.title,
      'aria-label': props['aria-label'],
      'aria-busy': props.busy === true ? 'true' : props['aria-busy'],
    }, props.children)

    function Section(props) {
      return h('section', { className: 'ofm_sec' },
        h('div', { className: 'ofm_sechead' },
          h('span', { className: 'ofm_sec_title' }, props.title),
          props.hint === undefined ? null : h('span', { className: 'ofm_sec_hint' }, props.hint)),
        props.children)
    }

    const EFFECT_LABEL = t => ({
      live: t('effect.live'),
      nextRequest: t('effect.nextRequest'),
      nextCycle: t('effect.nextCycle'),
      reconnect: t('effect.reconnect'),
      nextConnection: t('effect.nextConnection'),
      futureAction: t('effect.futureAction'),
      hostDefined: t('effect.hostDefined'),
    })
    const EFFECT_HINT = t => ({
      live: t('effect.live.hint'),
      nextRequest: t('effect.nextRequest.hint'),
      nextCycle: t('effect.nextCycle.hint'),
      reconnect: t('effect.reconnect.hint'),
      nextConnection: t('effect.nextConnection.hint'),
      futureAction: t('effect.futureAction.hint'),
      hostDefined: t('effect.hostDefined.hint'),
    })
    const EffectBadge = ({ t, kind }) => h('span', {
      className: 'ofm_effect',
      title: EFFECT_HINT(t)[kind] ?? '',
      'aria-label': `${EFFECT_LABEL(t)[kind] ?? kind}: ${EFFECT_HINT(t)[kind] ?? ''}`,
    }, EFFECT_LABEL(t)[kind] ?? kind)

    function Panel(props) {
      return h('div', { className: 'ofm_panel' },
        props.title === undefined ? null : h('div', { className: 'ofm_paneltitle' }, props.title, props.hint === undefined ? null : h('span', { className: 'ofm_sec_hint' }, props.hint)),
        props.children)
    }

    // ── charts (hand-drawn SVG; the shell ships no plotting primitive) ────────
    function Heatmap(props) {
      const { days, t } = props
      const cells = useMemo(() => buildHeatCells(days), [days])
      const peak = cells.reduce((max, cell) => Math.max(max, cell.total), 0)
      if (cells.length === 0) return h('p', { className: 'ofm_note' }, t('heat.empty'))
      const level = value => value === 0 ? '' : peak === 0 ? '' : value / peak > 0.66 ? 'l4' : value / peak > 0.4 ? 'l3' : value / peak > 0.16 ? 'l2' : 'l1'
      return h(Fragment, null,
        h('div', { className: 'ofm_heat', role: 'img', 'aria-label': t('heat.title') },
          cells.map((cell, index) => h('div', {
            key: `${cell.day}-${index}`,
            className: 'ofm_cell ' + level(cell.total),
            title: `${cell.day} · ${cell.total.toLocaleString()} tokens${cell.models.length ? ` · ${cell.models.join(', ')}` : ''}`,
          }))),
        h('div', { className: 'ofm_scale' }, t('heat.legend'),
          ['l1', 'l2', 'l3', 'l4'].map(cls => h('span', { key: cls, className: `ofm_cell ${cls}` })),
          t('heat.legendMore')))
    }

    /** Column-major local-calendar weeks, from Sunday through today (17 weeks by default). */
    function buildHeatCells(days, span = 119) {
      if (days.length === 0) return []
      const byDay = new Map(days.map(row => [row.day, row]))
      const end = new Date()
      // Noon avoids midnight DST transitions shifting subsequent dates to 01:00.
      end.setHours(12, 0, 0, 0)
      const cells = []
      const start = new Date(end)
      start.setDate(start.getDate() - end.getDay() - (Math.ceil(span / 7) - 1) * 7)
      for (let cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
        const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`
        const row = byDay.get(key)
        cells.push({ day: key, total: row?.total ?? 0, models: (row?.models ?? []).filter(m => m.output > 0).map(m => m.model) })
      }
      return cells
    }

    function TrendChart(props) {
      const { series, metric, mode } = props
      const width = 900
      const height = 168
      const pad = { top: 12, right: 8, bottom: 18, left: 40 }
      const rows = series.length === 0 ? [{ day: '', total: 0 }] : series
      const valueOf = row => mode === 'requests'
        ? (row.models ?? []).reduce((sum, m) => sum + m.calls, 0)
        : metric === 'total' ? row.total : (row.models?.find(m => m.model === metric)?.output ?? 0)
      const points = rows.map((row, index) => ({ x: rows.length === 1 ? width / 2 : pad.left + (index / (rows.length - 1)) * (width - pad.left - pad.right), y: 0, value: valueOf(row), day: row.day }))
      const peak = Math.max(1, ...points.map(p => p.value))
      for (const point of points) point.y = pad.top + (1 - point.value / peak) * (height - pad.top - pad.bottom)
      const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
      const area = `${line} L${points[points.length - 1].x.toFixed(1)},${height - pad.bottom} L${points[0].x.toFixed(1)},${height - pad.bottom} Z`
      const color = metric === 'total' ? 'var(--dsw-alias-state-business-primary)' : (props.color ?? 'var(--dsw-alias-state-business-primary)')
      const ticks = [0, 0.5, 1].map(frac => ({ y: pad.top + frac * (height - pad.top - pad.bottom), label: kilo(peak * (1 - frac)) }))
      return h('svg', { className: 'ofm_svg', viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': props.label },
        h('defs', null, h('linearGradient', { id: 'ofmFill', x1: '0', y1: '0', x2: '0', y2: '1' },
          h('stop', { offset: '0%', 'stop-color': color, 'stopOpacity': '0.32' }),
          h('stop', { offset: '100%', 'stop-color': color, 'stopOpacity': '0.02' }))),
        ticks.map(tick => h('g', { key: tick.y },
          h('line', { x1: pad.left, x2: width - pad.right, y1: tick.y, y2: tick.y, stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1, strokeDasharray: tick.label === '0' ? undefined : '3 4' }),
          h('text', { x: pad.left - 6, y: tick.y + 3.5, textAnchor: 'end', fontSize: 9.5, fill: 'var(--dsw-alias-label-tertiary)' }, tick.label))),
        h('path', { d: area, fill: 'url(#ofmFill)' }),
        h('path', { d: line, fill: 'none', stroke: color, strokeWidth: 1.9, strokeLinejoin: 'round', strokeLinecap: 'round', vectorEffect: 'non-scaling-stroke' }),
        rows.length > 1 ? [rows[0], rows[Math.floor(rows.length / 2)], rows[rows.length - 1]].map((row, i) => h('text', {
          key: `x${i}`,
          x: points[Math.min(points.length - 1, Math.round((i === 0 ? 0 : i === 1 ? (rows.length - 1) / 2 : rows.length - 1)))].x,
          y: height - 4, textAnchor: i === 0 ? 'start' : i === 2 ? 'end' : 'middle', fontSize: 9.5, fill: 'var(--dsw-alias-label-tertiary)',
        }, row.day.slice(5))) : null)
    }

    function Sparkline(props) {
      const values = props.values
      if (values.length < 2) return h('span', { className: 'ofm_note' }, props.t('speed.none'))
      const width = 150
      const height = 30
      const peak = Math.max(...values, 1)
      const floor = Math.min(...values, 0)
      const span = Math.max(1e-6, peak - floor)
      const line = values.map((value, index) => `${index === 0 ? 'M' : 'L'}${(index / (values.length - 1) * width).toFixed(1)},${(height - ((value - floor) / span) * (height - 4) - 2).toFixed(1)}`).join(' ')
      return h('svg', { className: 'ofm_svg', viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', style: { height } },
        h('path', { d: line, fill: 'none', stroke: props.color ?? 'var(--dsw-alias-state-business-primary)', strokeWidth: 1.6, strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke' }))
    }

    // ── model roster ──────────────────────────────────────────────────────────
    function ModelCard(props) {
      const { model: m, t, onBench, bench, locked, eacLogin, onVisibility, busy, perf, groupedAccess } = props
      const restricted = groupedAccess && locked === true
      const [perfOpen, setPerfOpen] = useState(false)
      const listed = m.availabilitySource === 'listing'
      const manual = m.availabilitySource === 'manual'
      const stateKey = `state.${m.availability}`
      const dim = !listed && m.availability !== 'available'
      const blockedByBroadRule = m.hiddenByGroup === true || m.hiddenByLane === true
      const visibleChoice = m.hiddenByUser !== true && m.hiddenByAllowlist !== true && !blockedByBroadRule
      const rung = (m.budgets ?? []).find(row => row.isDefault === true)
      // A model that declares its own thinking levels shows them beside the
      // ceiling tag, so the card names what the composer's Effort menu offers.
      // Each id is looked up with a literal call so the dictionary lint can see
      // the key, and an id with no translation falls back to the id itself.
      const levelName = id => id === 'disabled' || id === 'none' ? t('effort.off')
        : id === 'minimal' ? t('effort.minimal')
          : id === 'low' ? t('effort.low')
            : id === 'medium' ? t('effort.medium')
              : id === 'high' ? t('effort.high')
                : id === 'xhigh' ? t('effort.xhigh')
                  : id === 'max' ? t('effort.max') : id
      const levels = Array.isArray(m.efforts) && m.efforts.length > 0
        ? m.efforts.map(levelName).join(' / ')
        : undefined
      // Capability tags, translated from the ids the catalog derives. Every id
      // is looked up with a literal call so the dictionary lint can see the key
      // (an id with no entry is skipped rather than rendered raw).
      const CAPABILITY_TAGS = {
        'long-context': { label: () => t('tag.longContext'), title: () => t('tag.longContextTitle') },
        'long-output': { label: () => t('tag.longOutput'), title: () => t('tag.longOutputTitle') },
        vision: { label: () => t('tag.vision'), title: () => t('tag.visionTitle') },
        reasoning: { label: () => t('tag.thinking'), title: () => t('tag.thinkingTitle') },
        'thinking-levels': { label: () => t('tag.thinkingLevels'), title: () => t('tag.thinkingLevelsTitle') },
        fast: { label: () => t('tag.fast'), title: () => t('tag.fastTitle') },
        eac: { label: () => t('tag.eac'), title: () => t('tag.eacTitle') },
      }
      const capabilityTags = Array.isArray(m.tags) && m.tags.length > 0
        ? m.tags.map(id => CAPABILITY_TAGS[id] === undefined ? null : {
          id, label: CAPABILITY_TAGS[id].label(), title: CAPABILITY_TAGS[id].title(),
        }).filter(tag => tag !== null)
        : undefined
      return h('article', { className: 'ofm_card' + (dim ? ' dim' : '') + (m.pinned === true ? ' pinned' : '') + (restricted ? ' ofm_restricted' : '') },
        // Two rows, not one: the chips row carries the channel tag and the
        // badges, and the model name gets a full-width row of its own. They
        // used to share one flex line, where the name was the only child that
        // could shrink — so a card with EAC + NEW + 爆 + a status badge left it
        // about seven pixels and the name rendered as "EA…". A name is the one
        // thing on the card that must never be the thing that gives way.
        h('div', { className: 'ofm_cardhead' },
          m.channel === 'eac' ? h('span', { className: 'ofm_chantag', title: t('tag.eacChannel') }, 'EAC') : null,
          m.channel === 'eac' && locked === true && !restricted ? h('span', { className: 'ofm_chantag', title: t('eac.lockedTitle') }, '🔒') : null,
          m.channel === 'kilo' ? h('span', { className: 'ofm_chantag', title: t('tag.kiloChannel') }, 'Kilo') : null,
          m.isNew === true ? h('span', { className: 'ofm_newtag', title: t('tag.newTitle') }, t('tag.new')) : null,
          m.hot === true ? h('span', { className: 'ofm_hottag', title: t('tag.hotTitle') }, t('tag.hot')) : null,
          h('span', { className: 'ofm_badge ' + (listed ? 'unknown' : m.availability), title: listed ? t('hint.listed') : undefined }, listed ? t('state.listed') : t(stateKey))),
        h('div', { className: 'ofm_cardname', title: m.name }, m.name),
        h('div', { className: 'ofm_id', title: m.id }, m.label ?? m.id),
        h('div', { className: 'ofm_tags' },
          m.hiddenByUser === true ? h('span', { className: 'ofm_tag' }, t('visibility.hidden')) : null,
          m.hiddenByAllowlist === true ? h('span', { className: 'ofm_tag' }, t('visibility.notSelected')) : null,
          m.hiddenByLane === true ? h('span', { className: 'ofm_tag' }, t('visibility.laneHidden')) : null,
          m.fast === true ? h('span', { className: 'ofm_tag fast', title: t('tag.fastTitle') }, t('tag.fast')) : null,
          h('span', { className: 'ofm_tag' }, m.vision ? t('tag.vision') : t('tag.text')),
          m.reasoning ? h('span', { className: 'ofm_tag' }, m.canDisableThinking === false ? t('tag.thinkingShared') : t('tag.thinking')) : null,
          h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(m.contextWindow)}`),
          h('span', { className: 'ofm_tag' }, `${t('tag.output')} ${kilo(m.maxOutput)}`),
          rung === undefined ? null
            : h('span', { className: 'ofm_tag', title: t('tag.rungTitle').replace('{ladder}', m.budgets.map(row => `${row.name} ${kilo(row.tokens)}`).join(' · ')) },
              `${t('tag.rung')} ${kilo(rung.tokens)}`),
          levels === undefined ? null
            : h('span', { className: 'ofm_tag', title: t('tag.levelsTitle') }, `${t('tag.levels')} ${levels}`)),
        // Capability tags answer a different question from the spec tags above:
        // those say "how big are its limits", these say "what is it good at"
        // (issue #869). Derived from the entry's own fields by
        // `capabilityTagsOf`, so a model with no declared facts gets no claim.
        capabilityTags === undefined ? null : h('div', { className: 'ofm_tags ofm_captags' },
          h('span', { className: 'ofm_caplabel' }, t('tag.capabilities')),
          capabilityTags.map(tag => h('span', {
            className: `ofm_tag cap ${tag.id}`,
            key: tag.id,
            title: tag.title,
          }, tag.label))),
        m.channel === 'eac' && locked === true && !restricted
          ? h(Fragment, null,
            h('p', { className: 'ofm_note' }, t('eac.lockedNote')),
            eacLogin === undefined ? null : h('div', { className: 'ofm_row' },
              h(Button, { kind: 'primary', disabled: eacLogin.busy || eacLogin.pending !== null, onClick: eacLogin.login,
                'aria-label': eacLogin.busy ? t('eac.starting') : t('eac.login') },
                h(StableButtonLabel, { active: eacLogin.busy, idle: t('eac.login'), busy: t('eac.starting') }))))
          : null,
        listed ? h('p', { className: 'ofm_note' }, t('hint.listed'))
          : manual && m.availability !== 'available' ? h('p', { className: 'ofm_note' }, m.detail || t(stateKey))
          : m.availability === 'region-blocked' ? h('p', { className: 'ofm_note' }, t('hint.region'))
          : m.availabilityState === 'transport-unavailable'
            ? h('p', { className: 'ofm_note' }, m.detail || t('hint.transportUnavailable'))
          : m.availability === 'unknown' ? h('p', { className: 'ofm_note' }, t('hint.unknown'))
            : m.availability === 'unavailable' ? h('p', { className: 'ofm_note', title: m.detail ?? '' }, t('hint.hidden'))
              : h('div', { className: 'ofm_metrics' },
                m.ttftMs === undefined || m.ttftMs === 0 ? null : h('span', null, t('tag.latency'), ' ', h('b', null, Math.round(m.ttftMs)), ' ms'),
                h('span', null, manual ? t('pref.measuredAt') : t('pref.probedAt'), ' ', h('b', null, ago(m.probedAt, t.locale)))),
        m.canDisableThinking === false ? h('p', { className: 'ofm_note' }, t('hint.sharedBudget')) : null,
        perf === undefined || perf.settling === true ? null : h(Fragment, null,
          // The site's own performance strip, reproduced: a 24-tick success bar
          // under its rate, then latency and throughput, then 详情. The bar is
          // the whole point — it shows the shape of the day, not just its
          // average, so a model that was fine this morning and is failing now
          // cannot hide behind a healthy-looking mean.
          h('div', { className: 'ofm_perf' },
            h('dl', { className: 'ofm_perfstats' },
              h('div', { className: 'ofm_perfcol status' },
                h('dt', { className: 'ofm_perflabel', title: t('perf.rateTitle') },
                  h('span', null, t('perf.rate')),
                  h('span', { className: 'ofm_perfnum' }, `${perf.rate.toFixed(2)}%`)),
                h('dd', { className: 'ofm_perfbars', title: t('perf.barsTitle'), role: 'img',
                  'aria-label': t('perf.barsTitle') },
                  (perf.ticks ?? []).map((tick, i) => h('span', {
                    key: i, className: 'ofm_perfbar ' + perfTone(tick),
                  })))),
              h('div', { className: 'ofm_perfcol value' },
                h('dt', { className: 'ofm_perflabel' }, t('perf.latency')),
                h('dd', { className: 'ofm_perfnum wide' }, formatLatency(perf.latencyMs))),
              h('div', { className: 'ofm_perfcol value' },
                h('dt', { className: 'ofm_perflabel' }, t('perf.speed')),
                h('dd', { className: 'ofm_perfnum wide' }, formatSpeed(perf.speed)))),
            h('button', {
              type: 'button', className: 'ofm_perfmore', 'aria-expanded': perfOpen ? 'true' : 'false',
              onClick: () => setPerfOpen(open => !open),
            }, perfOpen ? t('perf.less') : t('perf.more'), h('span', { className: 'ofm_perfchev' }, perfOpen ? '▴' : '▾')),
            // The window the figures describe. Without it a reader has to guess
            // whether "92%" is this hour or the whole day — and the bar's shape
            // is only meaningful once you know how far back it reaches.
            h('p', { className: 'ofm_perfnote' },
              t('perf.windowNote').replace('{h}', String(perf.windowHours ?? 24)))),
          perfOpen ? h(PerfCharts, { modelId: m.id, t }) : null),
        onVisibility === undefined ? null : h('div', { className: 'ofm_sec' },
          h(Switch, { checked: visibleChoice, label: t('visibility.showModel'),
            disabled: busy || blockedByBroadRule, onChange: () => onVisibility(m) }),
          m.hiddenByGroup === true ? h('p', { className: 'ofm_note' }, t('visibility.groupHidden')) : null,
          m.hiddenByLane === true ? h('p', { className: 'ofm_note' }, t('visibility.laneHidden')) : null,
          m.hiddenByUser === true && (m.visibleIds ?? []).length > 0 ? h('p', { className: 'ofm_note' }, t('visibility.selectedBlocked')) : null),
        onBench === undefined ? null : h('div', { className: 'ofm_row' },
          h(Button, { disabled: bench?.running === true, onClick: () => onBench(m) }, bench?.running === true ? t('bench.running') : t('bench.run')),
          bench?.failure ? h('details', { className: 'ofm_benchfailure' },
            h('summary', null,
              h('span', { role: 'status' }, `${t('bench.failed')} · ${bench.failure.reason}`),
              h('span', { className: 'ofm_benchmore' }, t('bench.diagnostic'))),
            h('p', { className: 'ofm_note' }, bench.failure.detail))
            : bench?.result === undefined ? null : h('span', { className: 'ofm_note' }, bench.result)))
    }

    // Read optional performance data through the host because the upstream lacks CORS.
    function usePerfFigures() {
      const [figures, setFigures] = useState({})
      useEffect(() => {
        let alive = true
        api('/perf').then(payload => {
          if (!alive) return
          const models = payload?.models
          setFigures(models !== null && typeof models === 'object' ? models : {})
        }).catch(() => { /* no figures: every card renders without a capsule */ })
        return () => { alive = false }
      }, [])
      return figures
    }

    /**
     * The panel 详情 opens: the site's two trend charts.
     *
     * Latency over time (blue) and availability over time (green, with the
     * sub-band samples marked red). Both read one hourly series; when the site
     * has none, a single line says so rather than an empty box.
     */
    function PerfCharts(props) {
      const { modelId, t } = props
      const { status, series } = usePerfSeries(modelId, true)
      if (status === 'loading') return h('p', { className: 'ofm_perfnote' }, t('perf.loading'))
      if (series === null) return h('p', { className: 'ofm_perfnote' }, t('perf.noSeries'))
      return h('div', { className: 'ofm_charts' },
        h('div', { className: 'ofm_chartblock' },
          h('div', { className: 'ofm_charthead' },
            h('span', { className: 'ofm_charttitle' }, t('perf.latencyTrend')),
            h('span', { className: 'ofm_chartsub' }, t('perf.latencySub'))),
          h(PerfTrendChart, {
            points: series, pick: point => point.latencyMs, min: 0, unit: ' ms',
            color: '#2563eb', t, label: t('perf.latencyTrend'),
          })),
        h('div', { className: 'ofm_chartblock' },
          h('div', { className: 'ofm_charthead' },
            h('span', { className: 'ofm_charttitle' }, t('perf.rateTrend')),
            h('span', { className: 'ofm_chartsub' }, t('perf.rateSub'))),
          h(PerfTrendChart, {
            points: series, pick: point => point.rate, min: 0, max: 100, unit: '%',
            color: '#10b981', t, label: t('perf.rateTrend'),
            // The site marks a sub-band sample in the error colour; a dip is
            // the whole reason this chart exists beside the average.
            tone: point => (point.rate !== null && point.rate < 90 ? '#ef4444' : '#10b981'),
          })))
    }

    /**
     * One model's hourly series, fetched when its 详情 is opened.
     *
     * Lazy on purpose: the roster shows twelve strips, and the charts behind
     * them would cost twelve extra requests to draw something nobody has asked
     * to see. `enabled` is false until the card expands.
     */
    function usePerfSeries(modelId, enabled) {
      const [state, setState] = useState({ status: 'idle', series: null })
      useEffect(() => {
        if (enabled !== true || typeof modelId !== 'string' || modelId === '') return undefined
        let alive = true
        setState({ status: 'loading', series: null })
        api(`/perf/series?model=${encodeURIComponent(modelId)}`, { timeout: 12000 }).then(payload => {
          if (!alive) return
          const series = Array.isArray(payload?.series) ? payload.series : null
          setState({ status: series === null ? 'none' : 'ready', series })
        }).catch(() => { if (alive) setState({ status: 'none', series: null }) })
        return () => { alive = false }
      }, [modelId, enabled])
      return state
    }

    // SVG keeps the trend charts readable at each device scale and theme.
    function PerfTrendChart(props) {
      const { points, pick, min, max, unit, color, t, tone } = props
      const W = 300
      const H = 116
      const pad = { left: 34, right: 6, top: 8, bottom: 18 }
      const rows = points.filter(point => pick(point) !== null && pick(point) !== undefined)
      if (rows.length < 2) return h('p', { className: 'ofm_perfnote' }, t('perf.noSeries'))
      const lo = min === undefined ? 0 : min
      const hi = max === undefined ? Math.max(...rows.map(pick)) : max
      // Five gridlines on a round ladder, the way the site labels its axis
      // (0 / 60k / 120k / 180k / 240k / 300k) — not the raw peak, which would
      // print 20303 and 60908. The line scales to the same top the axis shows,
      // so a point never floats above its own gridline.
      const top = max === undefined ? niceCeil(hi) : hi
      const span = top - lo || 1
      const x = i => pad.left + (i / (rows.length - 1)) * (W - pad.left - pad.right)
      const y = v => pad.top + (1 - (v - lo) / span) * (H - pad.top - pad.bottom)
      const path = rows.map((point, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(pick(point)).toFixed(1)}`).join(' ')
      const ticks = Array.from({ length: 5 }, (_, i) => lo + (span * i) / 4)
      const tickLabel = value => unit === '%'
        ? `${Math.round(value)}%`
        : value >= 1000 ? `${Math.round(value / 1000)}k ms` : `${Math.round(value)} ms`
      const hourLabel = ts => {
        const d = new Date(ts * 1000)
        return `${String(d.getHours()).padStart(2, '0')}:00`
      }
      return h('svg', { className: 'ofm_chart', viewBox: `0 0 ${W} ${H}`, role: 'img',
        'aria-label': props.label },
        ticks.map((tick, i) => h('g', { key: i },
          h('line', { x1: pad.left, x2: W - pad.right, y1: y(tick), y2: y(tick),
            className: 'ofm_chartgrid', strokeDasharray: i === 0 ? undefined : '3 3' }),
          h('text', { x: pad.left - 5, y: y(tick) + 3, className: 'ofm_chartaxis', textAnchor: 'end' },
            tickLabel(tick)))),
        h('path', { d: path, fill: 'none', stroke: color, strokeWidth: 1.6,
          strokeLinejoin: 'round', strokeLinecap: 'round' }),
        rows.map((point, i) => h('circle', {
          key: i, cx: x(i), cy: y(pick(point)), r: 1.9,
          fill: tone === undefined ? color : tone(point),
          className: 'ofm_chartdot',
        })),
        // Four hour labels across the window, as the site spaces them.
        [0, Math.floor(rows.length / 3), Math.floor((rows.length * 2) / 3), rows.length - 1].map((idx, i) => h('text', {
          key: `x${i}`, x: x(idx), y: H - 5, className: 'ofm_chartaxis',
          textAnchor: i === 0 ? 'start' : i === 3 ? 'end' : 'middle',
        }, hourLabel(rows[idx].ts))))
    }

    /**
     * One bar's colour, using the site's own thresholds.
     *
     * The model square colours each hourly tick emerald at 99 and above, amber
     * from 90, red below — and grey for an hour with no sample. Copying those
     * cut-offs is the point: the same day must look the same in both places.
     */
    function perfTone(rate) {
      if (rate === null || rate === undefined) return 'none'
      const n = Number(rate)
      if (!Number.isFinite(n)) return 'none'
      if (n >= 99) return 'good'
      if (n >= 90) return 'fair'
      return 'poor'
    }

    /**
     * The next round number at or above `value`, for an axis top.
     *
     * 60908 → 70000, 300000 → 300000, 96 → 100. One significant-figure step
     * above the data, so the top gridline is always a number a reader can hold
     * in their head rather than the exact peak of the sample.
     */
    function niceCeil(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return 1
      const magnitude = 10 ** Math.floor(Math.log10(n))
      for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
        const candidate = step * magnitude
        if (candidate >= n) return candidate
      }
      return 10 * magnitude
    }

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

    function isFreePoolModel(model) {
      return !model.channel || model.channel === 'anonymous' || model.channel === 'kilo' || model.channel === 'extension'
    }

    function freePoolView(data) {
      const rows = (data.catalog ?? []).filter(isFreePoolModel)
      const counts = { available: 0, 'region-blocked': 0, unavailable: 0, throttled: 0, unknown: 0 }
      for (const model of rows) {
        const state = model.availabilitySource === 'listing' ? 'unknown' : model.availability
        counts[Object.hasOwn(counts, state) ? state : 'unknown']++
      }
      // 选择器可能保留暂时限流的模型；这些已知受阻模型不应抬高水位。
      const blocked = new Set(['throttled', 'unavailable', 'region-blocked'])
      const selectable = data.settings?.enabled === false ? 0 : rows.filter(model => {
        const state = model.availabilitySource === 'listing' ? 'unknown' : model.availability
        return !blocked.has(state) && !model.hiddenByUser && !model.hiddenByGroup && !model.hiddenByLane && !model.hiddenByAllowlist &&
          (model.route === 'our-free-model' ||
            (model.route === 'our-free-model-region' && data.settings?.exposeRegionModels !== false))
      }).length
      return { rows, counts, total: rows.length, selectable,
        anonymous: rows.filter(model => model.channel !== 'kilo').length,
        kilo: rows.filter(model => model.channel === 'kilo').length }
    }

    function Roster(props) {
      const { summary, t, onBench, benches = {}, auth, eacLogin, only, onApply, busy, onAccess } = props
      const perfFigures = usePerfFigures()
      // 免费页与水位采用相同范围：匿名免费模型和 Kilo；其他付费来源留在各自页面。
      const roster = only === undefined ? summary.catalog
        : only === 'eac' ? summary.catalog.filter(m => m.channel === 'eac')
          : summary.catalog.filter(isFreePoolModel)
      // Featured rows lead their group: the pinned flag rides the catalog row, so
      // the order is the same on the EAC page and in the onboarding roster, and a
      // row that is not featured keeps its upstream order.
      const lead = list => [...list].sort((a, b) => (b.pinned === true ? 1 : 0) - (a.pinned === true ? 1 : 0))
      const available = lead(roster.filter(m => m.route === 'our-free-model'))
      const limited = lead(roster.filter(m => m.route === 'our-free-model-region'))
      const unlisted = lead(roster.filter(m => m.route !== 'our-free-model' && m.route !== 'our-free-model-region'))
      const policy = summary.settings.visibilityPolicy ?? { mode: 'blocklist', hiddenLanes: [], visibleIds: [] }
      const hiddenLanes = new Set(Array.isArray(policy.hiddenLanes) ? policy.hiddenLanes : [])
      const policyVisibleIds = new Set(Array.isArray(policy.visibleIds) ? policy.visibleIds : [])
      const laneRows = VISIBILITY_LANES.map(lane => ({
        lane,
        rows: summary.catalog.filter(model => model.visibilityLane === lane),
      })).filter(group => group.rows.length > 0)
      const savePolicy = patch => {
        const next = { ...policy, ...patch }
        if (Array.isArray(next.visibleIds) && next.visibleIds.length > 1000) {
          showToast({ title: t('visibility.policyTitle'), body: t('visibility.allowlistLimit'), tone: 'warn', holdMs: 7000 })
          return
        }
        onApply?.({ visibilityPolicy: next })
      }
      const toggleModel = onApply === undefined ? undefined : model => {
        const ids = summary.settings.hiddenModelIds ?? []
        if (model.hiddenByUser === true) {
          const hidden = new Set(Array.isArray(model.hiddenIds) && model.hiddenIds.length > 0 ? model.hiddenIds : [model.id])
          return onApply({ hiddenModelIds: ids.filter(id => !hidden.has(id)) })
        }
        if (policy.mode === 'allowlist') {
          const selected = new Set(Array.isArray(policy.visibleIds) ? policy.visibleIds : [])
          if (model.hiddenByAllowlist === true) {
            for (const id of Array.isArray(model.visibleIds) && model.visibleIds.length > 0 ? model.visibleIds : [model.id]) selected.add(id)
          } else {
            for (const id of Array.isArray(model.visibleIds) && model.visibleIds.length > 0 ? model.visibleIds : [model.id]) selected.delete(id)
          }
          return savePolicy({ visibleIds: [...selected] })
        }
        return onApply({ hiddenModelIds: ids.includes(model.id) ? ids : [...ids, model.id] })
      }
      const safeVisibilityConfirm = message => typeof window.confirm !== 'function' || window.confirm(message)
      const enterAllowlist = () => {
        const ids = [...new Set(summary.catalog.filter(model => model.route !== null).map(model => model.id))]
        if (ids.length > 1000) {
          showToast({ title: t('visibility.policyTitle'), body: t('visibility.allowlistLimit'), tone: 'warn', holdMs: 7000 })
          return
        }
        if (!safeVisibilityConfirm(t('visibility.allowlistConfirm').replace('{n}', String(ids.length)))) return
        savePolicy({ mode: 'allowlist', visibleIds: ids })
        showToast({ title: t('visibility.allowlist'), body: t('visibility.allowlistOn').replace('{n}', String(ids.length)), holdMs: 4800 })
      }
      const onlyLane = group => {
        const ids = group.rows.map(model => model.id)
        if (ids.length > 1000) {
          showToast({ title: t('visibility.policyTitle'), body: t('visibility.allowlistLimit'), tone: 'warn', holdMs: 7000 })
          return
        }
        const label = VISIBILITY_LANE_LABEL(t)[group.lane]
        if (!safeVisibilityConfirm(t('visibility.onlyLaneConfirm').replace('{lane}', label).replace('{n}', String(ids.length)))) return
        onApply?.({
          visibilityPolicy: {
            ...policy,
            mode: 'allowlist',
            hiddenLanes: [...hiddenLanes].filter(lane => lane !== group.lane),
            visibleIds: ids,
          },
          ...(group.lane === 'free' || group.lane === 'kilo'
            ? (summary.settings.hideFreeModels === true ? { hideFreeModels: false } : {}) : {}),
          ...(group.lane === 'eac'
            ? (summary.settings.hideEacModels === true ? { hideEacModels: false } : {}) : {}),
        })
      }
      const setLaneHidden = group => {
        const hide = !hiddenLanes.has(group.lane)
        const nextHidden = new Set(hiddenLanes)
        if (hide) nextHidden.add(group.lane)
        else nextHidden.delete(group.lane)
        const laneIds = new Set(group.rows.map(model => model.id))
        const nextVisible = new Set(policyVisibleIds)
        if (hide) for (const id of laneIds) nextVisible.delete(id)
        else if (policy.mode === 'allowlist') for (const id of laneIds) nextVisible.add(id)
        onApply?.({
          visibilityPolicy: { ...policy, hiddenLanes: [...nextHidden], visibleIds: [...nextVisible] },
          ...(group.lane === 'free' || group.lane === 'kilo'
            ? (summary.settings.hideFreeModels === true ? { hideFreeModels: false } : {}) : {}),
          ...(group.lane === 'eac'
            ? (summary.settings.hideEacModels === true ? { hideEacModels: false } : {}) : {}),
        })
      }
      // 只有拿到过明确判定（网关答过 /eac/status）且未授权时才上锁：状态未知
      // 不该显示一把凭空的锁，网关不可达时本地记录仍算已授权。
      const locked = auth?.available === true && auth.authorized === false
      const group = (title, list, hint) => list.length === 0 ? null
        : h('div', { className: 'ofm_sec', style: { gap: 8 } },
          h('div', { className: 'ofm_row' }, h('span', { className: 'ofm_sec_title', style: { fontSize: 12.5 } }, title),
            hint === undefined ? null : h('span', { className: 'ofm_sec_hint' }, hint)),
          h('div', { className: 'ofm_grid' }, list.map(m => h(ModelCard, {
            key: m.id, model: m, t, onBench, locked: m.channel === 'eac' && locked, eacLogin,
            onVisibility: toggleModel, busy, groupedAccess: only === 'eac',
            perf: perfFigures[m.id],
            bench: { running: benches[m.id]?.running === true,
              ...benches[m.id]?.result === undefined ? {} : { result: benches[m.id].result },
              ...benches[m.id]?.failure === undefined ? {} : { failure: benches[m.id].failure } },
          }))))
      // The lane closed at the gate is the one "no EAC models" case the page can
      // explain without a log (issue #60): on a host the kernel gave no profile,
      // the group never renders and nothing else on the page names the reason.
      const laneNote = only === undefined && summary.laneAvailable === false && !summary.catalog.some(m => m.channel === 'eac')
        ? h('p', { className: 'ofm_note' }, t('roster.noLane')) : null
      return h(Fragment, null,
        laneNote,
        only === 'eac' && roster.length === 0 ? h(PageState, { kind: 'empty', compact: true, title: t('eac.modelEmpty'),
          detail: summary.laneAvailable === false ? t('roster.noLane') : undefined }) : null,
        only === 'eac' && roster.length > 0 && locked ? h('div', { className: 'ofm_row' },
          h('p', { className: 'ofm_note', role: 'status' }, t('eac.lockedTitle')),
          h(AtlasButton, { onClick: onAccess }, t('section.eac'))) : null,
        group(t('roster.selectable'), available),
        group(t('state.region-blocked'), limited, t('hint.region')),
        group(t('visibility.unlisted'), unlisted),
        onApply === undefined ? null : h('details', { className: 'ofm_catalogpool' },
          h('summary', null, t('visibility.policyTitle')),
          h('div', { className: 'ofm_sec' },
            h('p', { className: 'ofm_note' }, t('visibility.hint')),
            h('div', { className: 'ofm_row' },
              h(EffectBadge, { t, kind: 'live' }),
              h('span', { className: 'ofm_sec_hint' }, t('visibility.policySummary').replace('{hidden}', String(hiddenLanes.size)))),
          h(Switch, {
            checked: policy.mode === 'allowlist', disabled: busy,
            label: policy.mode === 'allowlist' ? t('visibility.allowlist') : t('visibility.blocklist'),
            onChange: () => policy.mode === 'allowlist'
              ? savePolicy({ mode: 'blocklist' })
              : enterAllowlist(),
          }),
          laneRows.length === 0 ? null : h('div', { className: 'ofm_policy', role: 'group', 'aria-label': t('visibility.policyTitle') },
            laneRows.map(group => {
              const selected = policy.mode === 'allowlist'
                && group.rows.length > 0
                && group.rows.every(model => policyVisibleIds.has(model.id))
              return h('div', {
                key: group.lane, className: 'ofm_lane',
                'data-hidden': hiddenLanes.has(group.lane) ? 'true' : 'false',
                'data-selected': selected ? 'true' : 'false',
              },
              h('span', { className: 'ofm_lanename' },
                h('span', null, VISIBILITY_LANE_LABEL(t)[group.lane]),
                h('span', { className: 'ofm_lanecount' }, String(group.rows.length)),
                hiddenLanes.has(group.lane) ? h('span', { className: 'ofm_tag' }, t('visibility.laneHidden')) : null),
              h('div', { className: 'ofm_laneactions' },
                h(Button, {
                  kind: 'ghost', disabled: busy,
                  'aria-pressed': hiddenLanes.has(group.lane) ? 'true' : 'false',
                  onClick: () => setLaneHidden(group),
                }, hiddenLanes.has(group.lane) ? t('visibility.showLane') : t('visibility.hideLane')),
                h(Button, { kind: 'ghost', disabled: busy, onClick: () => onlyLane(group) }, t('visibility.onlyLane'))))
            })),
          h(Switch, { checked: summary.settings.hideFreeModels === true, disabled: busy,
            label: t('pref.hideFreeModels'), onChange: () => onApply({ hideFreeModels: summary.settings.hideFreeModels !== true }) }),
          h(Switch, { checked: summary.settings.hideEacModels === true, disabled: busy,
            label: t('pref.hideEacModels'), onChange: () => onApply({ hideEacModels: summary.settings.hideEacModels !== true }) }))))
    }

    // ── dashboard ─────────────────────────────────────────────────────────────
    // ── pool panel (co-paid lane capacity & live pressure) ────────────────────
    // Numbers come from the gateway through the plugin backend (/pool), which
    // is the only place the sealed gateway URL exists. All of them are real:
    // capacity is the operator's actual provisioning rule (stars × 1.5, or a
    // configured count), and the load verdict — 畅通 / 繁忙 / 过载 — is computed
    // by the gateway process itself from its in-flight streams and event-loop
    // saturation, so the panel and the server can never disagree about the
    // color. The panel renders nothing at all when the host has no lane or the
    // gateway is dark — a gauge that lies would be worse than no gauge.
    const POOL_REPO_URL = 'https://github.com/Ebony-Vinyl/dsh-our-free-model'
    const FISH_PATH = 'M1 7c2.5-3.5 7-5 11-3.2L18.5 1v12L12 10.2C8 12 3.5 10.5 1 7zm16.4 0l5.1-3.4v6.8L17.4 7zM8.4 5.6a1 1 0 11-2 0 1 1 0 012 0z'

    // The caller supplies the metric and its label for this visualization.
    function Tank(props) {
      const { pct, level = 'ok', size, label } = props
      const filled = Number(pct) > 0
      const tankRef = useRef(null)
      const [visible, setVisible] = useState(true)
      useEffect(() => {
        if (!filled || typeof IntersectionObserver !== 'function' || !tankRef.current) return undefined
        const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)))
        observer.observe(tankRef.current)
        return () => observer.disconnect()
      }, [filled])
      const fish = ['f1', 'f2', 'f3'].map(name => h('i', { className: `ofm_fish ${name}`, key: name },
        h('svg', { viewBox: '0 0 24 14' }, h('path', { d: FISH_PATH }))))
      const bubbles = ['b1', 'b2', 'b3', 'b4', 'b5'].map(name => h('i', { className: `ofm_bubble ${name}`, key: name }))
      if (pct === null || pct === undefined) return null
      return h('div', {
        className: `ofm_tank ${level}${size === 'xl' ? ' xl' : ''}`,
        ref: tankRef,
        'data-ofm-motion': filled && visible ? 'on' : 'off',
        role: 'img',
        'aria-label': label ?? `${pct}%`,
        style: { '--lvl': `${Math.max(0, Math.min(100, pct))}%` },
      },
        h('div', { className: 'ofm_tankwater' },
          h('div', { className: 'ofm_tankdeep' }, ...bubbles, ...fish),
          h('i', { className: 'ofm_wave w1' }),
          h('i', { className: 'ofm_wave w2' })),
        h('i', { className: 'ofm_tankrays' }),
        h('i', { className: 'ofm_tankshine' }),
        h('div', { className: 'ofm_tankglass' }))
    }

    function usePool(keepSnapshot = false) {
      const read = useAsync(() => api('/pool', { timeout: 25_000 }), [], true)
      useEffect(() => {
        const timer = setInterval(read.reload, 30_000)
        return () => clearInterval(timer)
      }, [read.reload])
      const hasCounts = read.data?.pool != null || keepSnapshot && [read.data?.inflight, read.data?.active24h].some(Number.isFinite)
      const pool = read.status === 'error' && !keepSnapshot ? null
        : hasCounts ? read.data : read.status === 'loading' ? undefined : null
      const poolError = /\(([^)]+)\)\s*$/.exec(read.error)?.[1] ?? ''
      return { pool, poolError, read }
    }

    /** The pool's load verdict and the numbers behind it, from one snapshot. */
    function poolReading(pool) {
      const active = Number.isFinite(pool.active24h) ? pool.active24h : null
      const capacityKnown = Number.isFinite(pool.pool) && pool.pool > 0
      // Two readings, on purpose: the tank cannot hold more than full, but the
      // page must not round a pool running at 147% of its provisioned capacity
      // down to "100%" — that reads as "exactly at capacity", which is a
      // different, calmer sentence than what the gateway is saying.
      const rawPct = capacityKnown && active !== null ? Math.round(100 * active / pool.pool) : null
      const pct = rawPct === null ? null : Math.max(0, Math.min(100, rawPct))
      // A gateway build that predates the level verdict answers without one.
      // The plugin then applies the same default thresholds locally, so an
      // upgraded panel never reads a calm color off an unupgraded server —
      // and once the gateway does send its verdict, that one wins.
      const level = pool.level === 'over' || (pool.level === undefined && pool.inflight >= 80) ? 'over'
        : pool.level === 'busy' || (pool.level === undefined && pool.inflight >= 30) ? 'busy' : 'ok'
      return { active, capacityKnown, pct, rawPct, level }
    }

    /** The GitHub star every call to action on this page carries. */
    const STAR_GLYPH = 'M8 .25a.75.75 0 01.673.418l1.882 3.815 4.21.612a.75.75 0 01.416 1.279l-3.046 2.97.719 4.192a.75.75 0 01-1.088.791L8 12.347l-3.766 1.98a.75.75 0 01-1.088-.79l.72-4.194L.818 6.374a.75.75 0 01.416-1.28l4.21-.611L7.327.668A.75.75 0 018 .25z'

    /** The repository every page's star button points at, opened in a new tab. */
    function StarButton(props) {
      const { t, repo = POOL_REPO_URL, label = t('star.cta') } = props
      return h('a', {
        className: 'ofm_starbtn',
        href: `https://github.com/${repo.replace(/^https?:\/\/github\.com\//, '')}`,
        target: '_blank',
        rel: 'noreferrer noopener',
        title: `${t('star.title')} · ${repo}`,
      }, h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('path', { d: STAR_GLYPH })),
        label)
    }
    /** Where the pool's capacity number comes from, in one sentence. */
    function capacityText(pool, t) {
      if (pool.poolSource === 'formula') return t('pool.formula').replace('{stars}', String(pool.stars ?? '—'))
      if (pool.poolSource === 'configured') return t('pool.configured')
      return t('pool.capacityUnknown')
    }

    // ── EAC 渠道授权（GitHub 登录 + Star） ────────────────────────────────────
    // 授权入口共用一次轮询；宿主保管令牌，页面只接收授权结果。
    const EAC_LOGIN_TTL = 10 * 60_000
    const EAC_LOGIN_KEY = `ofm.eac.pending:${API}`
    function rememberEacLogin(pending) {
      try {
        if (pending === null) sessionStorage.removeItem(EAC_LOGIN_KEY)
        else sessionStorage.setItem(EAC_LOGIN_KEY, JSON.stringify(pending))
      } catch { /* restricted browser storage: this mounted page can still log in */ }
    }
    function restoreEacLogin() {
      try {
        const value = JSON.parse(sessionStorage.getItem(EAC_LOGIN_KEY))
        if (value !== null && /^[A-Za-z0-9_-]{16,64}$/.test(value.link)
          && typeof value.url === 'string' && /^https?:\/\//.test(value.url)
          && Number.isFinite(value.startedAt) && value.startedAt <= Date.now()
          && Date.now() - value.startedAt < EAC_LOGIN_TTL) return value
      } catch { /* absent or malformed */ }
      rememberEacLogin(null)
      return null
    }
    function eacReason(t, code, status) {
      if (status === 404) return t('eac.reasonEndpointMissing')
      if (status === 401) return t('atlas.sessionHint')
      if (status === 403) return t('eac.reasonDenied')
      const reason = String(code ?? '')
      if (/^gateway-http-\d{3}$/.test(reason)) return t('eac.reasonGateway').replace('{code}', reason.slice(-3))
      return ({
        unreachable: t('eac.reasonUnreachable'), malformed: t('eac.reasonMalformed'),
        'not-writable': t('eac.reasonNotWritable'), 'no-lane': t('eac.reasonNoLane'),
        'bad-link': t('eac.reasonBadLink'), timeout: t('eac.reasonTimeout'),
        cancelled: t('eac.reasonCancelled'),
      })[reason] ?? t('eac.reasonUnknown')
    }
    function eacDiagnostic(code, status) {
      const value = String(code ?? '')
      const safe = /^[a-z][a-z0-9-]{0,48}$/i.test(value) ? value : 'unexpected-response'
      return [safe, Number.isInteger(status) ? 'HTTP ' + status : ''].filter(Boolean).join(' · ')
    }
    function eacStatusView(t, auth, state) {
      if (state?.status === 'loading') return { kind: 'loading', label: t('eac.stateLoading'), tone: 'warn', icon: 'pulse' }
      if (state?.status === 'error') return { kind: 'error', label: t('eac.stateFailedTitle'), tone: 'err', icon: 'alert' }
      if (!auth) return { kind: 'unknown', label: t('eac.stateUnknown'), tone: 'warn', icon: 'alert' }
      if (auth.available === false && auth.unverified !== true) return { kind: 'unavailable', label: t('eac.stateUnavailable'), tone: 'warn', icon: 'lock' }
      if (auth.authorized === true) return { kind: 'authorized', label: t('eac.pillOk'), tone: 'ok', icon: 'check' }
      if (auth.available === true || auth.unverified === true) return { kind: 'unauthorized', label: t('eac.pillLocked'), tone: 'warn', icon: 'lock' }
      return { kind: 'unknown', label: t('eac.stateUnknown'), tone: 'warn', icon: 'alert' }
    }
    function StableButtonLabel({ active, idle, busy }) {
      return h('span', { className: 'ofm_stablelabel' },
        h('span', { 'aria-hidden': active ? 'true' : undefined, 'data-active': active ? 'false' : 'true' }, idle),
        h('span', { 'aria-hidden': active ? undefined : 'true', 'data-active': active ? 'true' : 'false' }, busy))
    }
    function useEacLogin({ t, summary, onAuth, refreshStatus, generation, suspended }) {
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [actionError, setActionError] = useState(null)
      const [noticeMeta, setNoticeMeta] = useState(null)
      const [pending, setPending] = useState(restoreEacLogin)
      const [copied, setCopied] = useState(false)
      const operation = useRef(null)
      const pollAgain = useRef(null)
      const attempt = useRef(0)
      const pendingRef = useRef(pending)
      const loginGeneration = useRef(generation?.current)
      pendingRef.current = pending
      const updatePending = value => {
        pendingRef.current = value
        rememberEacLogin(value)
        setPending(value)
      }
      const currentEpoch = () => generation?.current
      const operationCurrent = op => operation.current === op && op.epoch === currentEpoch()
      const begin = action => {
        if (operation.current?.epoch !== currentEpoch()) operation.current = null
        if (operation.current) return null
        const op = { action, epoch: currentEpoch() }
        operation.current = op
        setBusy(true)
        return op
      }
      const finish = op => {
        if (operation.current !== op) return
        operation.current = null
        setBusy(false)
      }
      const fail = (error, fallback = 'unreachable') => {
        const raw = String(error?.message ?? error ?? '').trim()
        setActionError({ code: raw === '' ? fallback : raw, status: Number.isInteger(error?.status) ? error.status : undefined,
          logout: operation.current?.action === 'logout' })
      }
      const statusRequest = useRef(0)
      const refresh = useCallback(async () => {
        if (suspended) return
        if (refreshStatus) { void refreshStatus(); return }
        if (typeof onAuth !== 'function') return
        const request = ++statusRequest.current
        let data
        try { data = await api('/eac/status', { timeout: 20_000 }) } catch { /* keep the last verdict */ }
        if (request !== statusRequest.current || suspended) return
        if (typeof data?.authorized === 'boolean' && !data.unverified) onAuth(data)
        else onAuth(previous => ({ ...data, ...previous, authorized: previous?.authorized, unverified: true }))
      }, [onAuth, refreshStatus, suspended])
      useEffect(() => {
        if (refreshStatus || typeof onAuth !== 'function') return undefined
        void refresh()
        const timer = setInterval(refresh, 60_000)
        return () => { statusRequest.current++; clearInterval(timer) }
      }, [onAuth, refresh, refreshStatus])
      const latest = useRef(summary)
      latest.current = summary
      const latestT = useRef(t)
      latestT.current = t
      const loginSaved = result => {
        onAuth?.({ available: true, authorized: true, local: true, login: result.login ?? '' })
        void refresh()
        latest.current?.reload?.()
      }
      useEffect(() => {
        if (loginGeneration.current === currentEpoch()) return
        loginGeneration.current = currentEpoch()
        attempt.current += 1
        operation.current = null
        setBusy(false)
        setActionError(null)
        setNoticeMeta(null)
        updatePending(null)
        setNotice('')
      }, [generation?.current, suspended])
      useEffect(() => {
        if (pending === null || suspended) return undefined
        const epoch = currentEpoch()
        let alive = true
        let timer
        let checking = false
        const poll = async () => {
          const t = latestT.current
          if (!alive || checking || epoch !== currentEpoch()) return
          if (Date.now() - pending.startedAt >= EAC_LOGIN_TTL) {
            updatePending(null); setNoticeMeta(null); setNotice(t('eac.expired')); return
          }
          clearTimeout(timer)
          checking = true
          try {
            const result = await api('/eac/login/poll?link=' + encodeURIComponent(pending.link), { timeout: 22_000 })
            if (!alive || epoch !== currentEpoch() || pendingRef.current?.link !== pending.link) return
            if (result.status === 'ok') {
              updatePending(null)
              setActionError(null); setNoticeMeta(null)
              setNotice(t('eac.done').replace('{login}', result.login ?? ''))
              loginSaved(result)
              return
            }
            if (result.status === 'expired') {
              updatePending(null); setNoticeMeta(null); setNotice(t('eac.sessionExpired')); return
            }
            setNoticeMeta(result.status === 'unstarred' ? { kind: 'unstarred' } : null)
            if (result.status === 'unstarred') setNotice(t('eac.needStar').replace('{login}', result.login ?? ''))
            else setNotice('')
          } catch (error) {
            if (!alive || epoch !== currentEpoch() || pendingRef.current?.link !== pending.link) return
            const reason = String(error?.message ?? '')
            if (reason === 'cancelled') { updatePending(null); setNotice(''); return }
            const safe = /^gateway-http-\d{3}$/.test(reason) ? reason
              : ['unreachable', 'malformed', 'not-writable', 'cancelled', 'no-lane', 'bad-link', 'timeout'].includes(reason) ? reason : 'unreachable'
            if (reason === 'not-writable') {
              setNoticeMeta(null)
              setNotice(t('eac.saveFailed'))
            } else {
              setNoticeMeta({ kind: 'pollFailed', code: safe, status: error?.status })
              setNotice(t('eac.pollFailed').replace('{reason}', /^gateway-http-/.test(safe) ? 'HTTP ' + safe.slice(-3) : safe))
            }
          } finally {
            checking = false
            if (alive && epoch === currentEpoch() && pendingRef.current?.link === pending.link) timer = setTimeout(poll, 2500)
          }
        }
        pollAgain.current = async () => {
          if (checking) return
          const op = begin('check')
          if (!op) return
          try { await poll() } finally { finish(op) }
        }
        timer = setTimeout(poll, 2500)
        return () => { alive = false; clearTimeout(timer); pollAgain.current = null }
      }, [pending, refresh, suspended, generation?.current])
      const cancel = async () => {
        const currentPending = pendingRef.current
        if (currentPending === null) return
        const op = begin('cancel')
        if (op === null) return
        const request = ++attempt.current
        const t = latestT.current
        setActionError(null); setNoticeMeta(null)
        try {
          const result = await post('/eac/login/cancel?link=' + encodeURIComponent(currentPending.link))
          if (!operationCurrent(op) || request !== attempt.current) return
          if (result.ok !== true && result.status !== 'ok') throw new Error('cancelled-unconfirmed')
          updatePending(null)
          if (result.status === 'ok') {
            setNotice(t('eac.done').replace('{login}', result.login ?? ''))
            loginSaved(result)
          } else setNotice(t('eac.cancelled'))
        } catch (error) {
          if (!operationCurrent(op) || request !== attempt.current) return
          setNotice(t('eac.cancelFailed'))
          setActionError({ code: String(error?.message ?? 'cancelled-unconfirmed'), status: error?.status, cancelled: true })
          updatePending({ ...currentPending })
        } finally { finish(op) }
      }
      const login = async () => {
        if (pendingRef.current !== null) return
        const op = begin('login')
        if (op === null) return
        const request = ++attempt.current
        const t = latestT.current
        setNotice(''); setActionError(null); setNoticeMeta(null)
        try {
          const started = await post('/eac/login/start', undefined, 30_000)
          if (!operationCurrent(op) || request !== attempt.current) return
          if (started?.error !== undefined) { setActionError({ code: String(started.error), status: 200 }); return }
          if (!/^[A-Za-z0-9_-]{16,64}$/.test(started?.link ?? '') || typeof started?.url !== 'string' || !/^https?:\/\//.test(started.url)) {
            setActionError({ code: 'malformed', status: 200 }); return
          }
          updatePending({ link: started.link, url: started.url, startedAt: Date.now(), opened: started.opened === true })
          if (started.opened !== true) setNotice(t('eac.openManually'))
        } catch (error) {
          if (operationCurrent(op) && request === attempt.current) fail(error)
        } finally { finish(op) }
      }
      const logout = async () => {
        const op = begin('logout')
        if (op === null) return
        const request = ++attempt.current
        updatePending(null); setActionError(null); setNoticeMeta(null)
        try {
          const result = await post('/eac/logout')
          if (!operationCurrent(op) || request !== attempt.current) return
          if (result.ok !== true) throw new Error('logout unconfirmed')
          onAuth?.({ available: true, authorized: false, local: false, login: '' })
          void refresh()
          latest.current?.reload?.()
        } catch (error) {
          if (operationCurrent(op) && request === attempt.current) fail(error)
        } finally { finish(op) }
      }
      return { busy, notice, noticeMeta, actionError, pending, copied, setCopied, refresh, login, logout, cancel,
        check: () => pollAgain.current?.() }
    }

    function EacAuth(props) {
      const { t, auth, state, eacLogin, disconnected } = props
      const { busy, notice, noticeMeta, actionError, pending, copied, setCopied, refresh, login, logout, cancel, check } = eacLogin
      const needsStar = pending !== null && noticeMeta?.kind === 'unstarred'
      const receipt = React.useId()
      const view = eacStatusView(t, auth, state)
      const retry = h(Button, { disabled: disconnected || state?.status === 'loading', busy: state?.status === 'loading', onClick: refresh },
        state?.status === 'loading' ? t('eac.stateLoading') : t('eac.retryStatus'))
      if (view.kind === 'loading') return h('p', { className: 'ofm_note', role: 'status' }, t('eac.stateLoading'))
      if (view.kind === 'error') {
        return h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
          h('div', null,
            h('h3', null, t('eac.stateFailedTitle')),
            h('p', null, t('eac.stateFailedDetail')),
            h('div', { className: 'ofm_row' }, retry)))
      }
      if (view.kind === 'unknown') {
        return h('div', { className: 'ofm_callout', role: 'alert' },
          h('div', null,
            h('h3', null, t('eac.stateUnknown')),
            h('p', null, t('eac.stateUnknownDetail')),
            h('div', { className: 'ofm_row' }, retry)))
      }
      if (view.kind === 'unavailable') return h('p', { className: 'ofm_note' }, t('eac.noLane'))
      const repo = auth.repo !== undefined && auth.repo !== '' ? auth.repo : 'Ebony-Vinyl/dsh-our-free-model'
      const loginButton = h(AtlasButton, { variant: 'primary', disabled: disconnected || pending !== null, busy, onClick: login,
        'data-ofm-eac-start': '', 'aria-label': busy ? t('eac.starting') : t('eac.login') },
        h(StableButtonLabel, { active: busy, idle: t('eac.login'), busy: t('eac.starting') }))
      return h(Fragment, null,
        h('div', { className: 'ofm_row' },
          typeof auth.authorized === 'boolean'
            ? auth.authorized === true
              ? h(Pill, { strong: true, tone: 'ok' }, t('eac.pillOk'))
              : h(Pill, { strong: true, tone: 'warn' }, t('eac.pillLocked'))
            : null,
          auth.required === true ? h(Pill, { tone: 'err' }, t('eac.pillRequired')) : h(Pill, null, auth.required === false ? t('eac.pillCompat') : t('eac.pillUnknown')),
          auth.unverified === true ? h(Pill, { tone: 'warn' }, t('eac.pillUnverified')) : null),
        auth.authorized === true
          ? h('div', { className: 'ofm_row' },
            h('span', { className: 'ofm_note' }, t('eac.loggedIn').replace('{login}', auth.login !== '' && auth.login !== undefined ? auth.login : '—').replace('{when}', ago(auth.lastCheck, t.locale))),
            h(Button, { disabled: disconnected || busy, onClick: refresh }, t('eac.recheck')),
            h(Button, { disabled: disconnected || busy, onClick: logout }, t('eac.logout')))
          : h('div', { className: 'ofm_row ofm_eacsteps' },
            needsStar ? h('a', { className: 'ofm_atlasbutton', 'data-variant': 'primary', 'aria-current': 'step',
              href: 'https://github.com/' + repo.replace(/^https?:\/\/github\.com\//, ''), target: '_blank', rel: 'noreferrer noopener' }, t('eac.starAction')) : auth.available === true && pending === null ? loginButton : null,
            auth.unverified === true ? h(Button, { disabled: disconnected || busy, onClick: refresh }, t('eac.recheck')) : null,
            needsStar ? h(AtlasButton, { variant: 'secondary', busy, disabled: disconnected, onClick: check, 'aria-describedby': receipt }, t('eac.checkAfterStar'))
              : null),
        pending !== null
          ? h('div', { className: 'ofm_callout' },
            h('div', null,
              h('p', { role: 'status' }, pending.opened ? t('eac.waiting') : t('eac.openManually')),
              h('div', { className: 'ofm_row' },
                h('a', { href: pending.url, target: '_blank', rel: 'noreferrer noopener',
                  className: 'ofm_atlasbutton', 'data-variant': 'secondary', 'data-ofm-eac-resume': '' }, t('connect.authorize')),
                h(AtlasButton, { onClick: () => copy(pending.url, ok => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1600) } }) },
                  copied ? t('eac.copied') : t('eac.copy')),
                h(AtlasButton, { busy, disabled: disconnected, onClick: cancel }, t('eac.cancel')))))
          : null,
        actionError !== null ? h('div', { className: 'ofm_callout ofm_error', role: 'alert', 'aria-live': 'assertive' },
          h('div', null,
            h('h3', null, actionError.cancelled ? t('eac.cancelFailed') : actionError.logout ? t('connect.actionError') : t('eac.startFailedTitle')),
            h('p', null, eacReason(t, actionError.code, actionError.status) + (actionError.cancelled || actionError.logout ? '' : '。' + t('eac.startFailedNext'))),
            h('details', { className: 'ofm_diagnostics' },
              h('summary', null, t('eac.diagnostics')),
              h('code', { 'data-ofm-code': eacDiagnostic(actionError.code, actionError.status) }, eacDiagnostic(actionError.code, actionError.status))))) : null,
        notice !== '' && !actionError?.cancelled && !(pending && notice === t('eac.openManually')) ? h('p', { id: receipt, className: 'ofm_note', role: 'status' },
          noticeMeta?.kind === 'pollFailed' ? t('eac.pollFailed').replace('{reason}', eacReason(t, noticeMeta.code, noticeMeta.status)) : notice) : null)
    }

    function Dashboard(props) {
      const { stats, t } = props
      const days = useMemo(() => [...(stats.days ?? [])].sort((a, b) => a.day.localeCompare(b.day)), [stats.days])
      const recent = [...(stats.samples ?? [])].slice(-40)
      // The host already dropped the windows it could not measure and took out of
      // the numerator the tokens it never streamed. Averaging per-call rates
      // instead let one 1 ms window publish 63 000 tok/s and carry the whole card
      // to 2 493.
      const streamed = recent.filter(sample => sample.decodeMs > 0 && sample.tps !== null)
      const streamMs = streamed.reduce((sum, sample) => sum + sample.decodeMs, 0)
      const weightedTps = streamMs > 0
        ? streamed.reduce((sum, sample) => sum + (sample.decodeTokens ?? 0), 0) / (streamMs / 1000)
        : null
      const latencies = recent.filter(sample => sample.ttftMs !== null && sample.ttftMs !== undefined)
      const models = stats.models ?? []
      const [mode, setMode] = useState('tokens')
      const [metric, setMetric] = useState('total')

      const cumulative = useMemo(() => {
        let tokenRun = 0
        let requestRun = 0
        return days.map(row => {
          tokenRun += row.total
          requestRun += (row.models ?? []).reduce((sum, m) => sum + m.calls, 0)
          return { ...row, total: mode === 'requests' ? requestRun : tokenRun }
        })
      }, [days, mode])

      const active = metric === 'total' ? undefined : models.find(m => m.model === metric)
      const color = metric === 'total'
        ? 'var(--dsw-alias-state-business-primary)'
        : SEASON[Math.max(0, models.findIndex(m => m.model === metric)) % SEASON.length]

      const headline = h('div', { className: 'ofm_stats' },
        stat(kilo(stats.grand.input + stats.grand.output), t('curve.tokens')),
        stat(kilo(stats.grand.output), t('stat.output')),
        stat(kilo(stats.grand.reasoning), t('stat.reasoning')),
        stat(String(stats.requests ?? 0), t('speed.calls')),
        stat(String(stats.requestFailures ?? stats.grand.failed ?? 0), t('speed.failed')),
        stat(String(stats.turns ?? stats.grand.turns ?? 0), t('speed.turns')),
        stat(String(stats.failedTurns ?? stats.grand.failedTurns ?? 0), t('speed.turnFailed')),
        stat(String(stats.recoveredTurns ?? stats.grand.recoveredTurns ?? 0), t('speed.recovered')))

      const heatmap = h(Panel, { title: t('heat.title') }, h(Heatmap, { days, t }))

      const legend = h('div', { className: 'ofm_chips' },
        chip(t('curve.total'), metric === 'total', SEASON[0], () => setMetric('total')),
        models.map((m, index) => chip(m.name, metric === m.model, SEASON[index % SEASON.length], () => setMetric(m.model))))

      const curve = h(Panel, { title: t('curve.title') },
        h('div', { className: 'ofm_row' },
          h('div', { className: 'ofm_seg' },
            segButton(t('curve.tokens'), mode === 'tokens', () => setMode('tokens')),
            segButton(t('curve.requests'), mode === 'requests', () => setMode('requests'))),
          legend),
        h(TrendChart, { series: cumulative, mode, metric, color }),
        active === undefined ? null : h('p', { className: 'ofm_note' },
          active.name, ' · ', String(active.calls), ' ', t('speed.calls'),
          active.tps === null || active.tps === undefined ? null : ' · ',
          active.tps === null || active.tps === undefined ? null : `${active.tps} ${t('unit.tokPerSec')}`))

      // 最近一回合（#26）：取最新一条调用样本，输入/输出 token、首帧、速度，
      // 失败的调用也如实标出。数据源优先用轮询到的新快照，退回页面加载时的。
      const lastSample = (stats.samples ?? []).slice(-1)[0] ?? null
      const nameOfModel = id => models.find(m => m.model === id)?.name ?? id
      const agoOf = at => {
        const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
        if (seconds < 60) return t('last.justNow')
        if (seconds < 3600) return t('last.minAgo').replace('{n}', String(Math.floor(seconds / 60)))
        if (seconds < 86400) return t('last.hourAgo').replace('{n}', String(Math.floor(seconds / 3600)))
        return t('last.dayAgo').replace('{n}', String(Math.floor(seconds / 86400)))
      }
      const originOf = value => ({ chat: t('last.originChat'), harness: t('last.originHarness'), forward: t('last.originForward'), bench: t('last.originBench') })[value] ?? String(value ?? '')
      const lastTurnStrip = lastSample === null ? null : h('div',
        { className: 'ofm_row', style: { flexWrap: 'wrap', gap: 14, alignItems: 'baseline', paddingBottom: 10, marginBottom: 12, borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
        h('b', { style: { fontSize: 13 } }, t('last.title')),
        h('b', { style: { fontSize: 13 } }, nameOfModel(lastSample.model)),
        h('span', { className: 'ofm_note' },
          `${originOf(lastSample.origin)} · ${t('last.input')} ${kilo(lastSample.input)} · ${t('col.output')} ${kilo(lastSample.output)} tok`
          + (lastSample.ttftMs != null ? ` · ${t('speed.ttft')} ${Math.round(lastSample.ttftMs)} ${t('unit.ms')}` : '')
          + (lastSample.tps != null ? ` · ${t('speed.tps')} ${Math.round(lastSample.tps)} ${t('unit.tokPerSec')}` : '')
          + (lastSample.ok === false ? ` · ${t('speed.failed')}` : '')),
        h('span', { className: 'ofm_note', style: { marginLeft: 'auto' } }, agoOf(lastSample.at)))

      const speed = h(Panel, { title: t('speed.title'), hint: recent.length + ' ' + t('speed.calls') },
        recent.length === 0
          ? h('p', { className: 'ofm_note' }, t('speed.none'))
          : h(Fragment, null,
            lastTurnStrip,
            h('div', { className: 'ofm_row', style: { gap: 24 } },
              sparkCell(t('speed.tps'), streamed.map(s => s.tps), SEASON[0], value => Math.round(value) + ' ' + t('unit.tokPerSec'), t, weightedTps),
              sparkCell(t('speed.ttft'), latencies.map(s => s.ttftMs), SEASON[2], value => Math.round(value) + ' ' + t('unit.ms'), t),
              sparkCell(t('stat.output'), recent.map(s => s.output), SEASON[1], value => kilo(value) + ' tok', t)),
            h('p', { className: 'ofm_note' }, t('speed.note')
              .replace('{n}', String(streamed.length))
              .replace('{total}', String(recent.length)))))

      const table = models.length === 0 ? null : h(Panel, { title: t('speed.model') },
        h('div', { className: 'ofm_tablewrap' }, h('table', { className: 'ofm_table' },
          h('thead', null, h('tr', null,
            h('th', null, t('speed.model')),
            num(t('speed.calls')), num(t('speed.turns')), num(t('speed.recovered')),
            num(t('speed.tps')), num(t('speed.ttft')), num(t('col.reason')),
            num(t('col.output')), num(t('speed.failed')), num(t('speed.turnFailed')))),
          h('tbody', null, [...models].sort((a, b) => b.output - a.output).map(m => h('tr', { key: m.model },
            h('td', { title: m.model, 'data-label': t('speed.model') }, m.name),
            numTd(t('speed.calls'), m.calls),
            numTd(t('speed.turns'), m.turns),
            numTd(t('speed.recovered'), m.recoveredTurns === 0 ? '—' : m.recoveredTurns),
            numTd(t('speed.tps'), m.tps),
            numTd(t('speed.ttft'), m.avgTtftMs === null || m.avgTtftMs === undefined ? null : Math.round(m.avgTtftMs)),
            numTd(t('col.reason'), kilo(m.reasoning)),
            numTd(t('col.output'), kilo(m.output)),
            numTd(t('speed.failed'), m.failed === 0 ? '—' : m.failed),
            numTd(t('speed.turnFailed'), m.failedTurns === 0 ? '—' : m.failedTurns)))))))

      const historyNote = stats.logicalEstimated || stats.requestFailuresEstimated
        ? h('p', { className: 'ofm_note' }, t('speed.estimated'))
        : null
      return h(Fragment, null, headline, h('p', { className: 'ofm_note' }, t('speed.scope')), historyNote,
        h('div', { className: 'ofm_two' }, heatmap, curve), speed, table)
    }

    const sparkCell = (label, values, color, format, t, summary) => {
      const shown = summary !== undefined ? summary : values.length < 2 ? null : avg(values)
      return h('div', { className: 'ofm_sec', style: { gap: 2 } },
        h('span', { className: 'ofm_note' }, label),
        h(Sparkline, { values, color, t }),
        h('b', { style: { fontSize: 15 } }, shown === null ? '—' : format(shown)))
    }

    const stat = (value, label) => h('div', { className: 'ofm_stat' }, h('b', null, value), h('span', null, label))
    const num = label => h('th', { className: 'ofm_num' }, label)
    const numTd = (label, value) => h('td', { className: 'ofm_num', 'data-label': label }, value === null || value === undefined ? '—' : value)
    const avg = list => list.length === 0 ? 0 : list.reduce((a, b) => a + b, 0) / list.length
    const segButton = (label, on, onClick) => h('button', { type: 'button', 'aria-pressed': on ? 'true' : 'false', onClick }, label)
    const chip = (label, on, color, onClick) => h('button', { type: 'button', className: 'ofm_chip', 'aria-pressed': on ? 'true' : 'false', onClick, style: on ? { color } : undefined },
      h('span', { className: 'ofm_swatch', style: { background: color } }), label)

    // ── forward listener ──────────────────────────────────────────────────────
    function Forward(props) {
      const { settings, t, onApply, busy } = props
      const [draft, setDraft] = useState(settings.forward)
      useEffect(() => setDraft(settings.forward), [settings.forward?.enabled, settings.forward?.host, settings.forward?.port, settings.forward?.lan?.enabled, settings.forward?.lan?.port, settings.forward?.lan?.running])
      const [key, setKey] = useState('')
      const [shown, setShown] = useState(false)
      const [copied, setCopied] = useState('')
      useEffect(() => {
        if (draft?.running !== true) return
        let alive = true
        api('/forward/key').then(payload => { if (alive) setKey(payload.key ?? '') }).catch(() => {})
        return () => { alive = false }
      }, [draft?.running])
      const port = draft?.actualPort ?? draft?.port ?? 0
      const base = `http://${draft?.host || '127.0.0.1'}:${port}/v1`
      const doCopy = (label, value) => copy(value, ok => {
        if (!ok) return
        setCopied(label)
        setTimeout(() => setCopied(''), 1600)
      })
      const curl = `curl ${base}/chat/completions \\\n  -H "authorization: Bearer ${shown && key !== '' ? key : '<API KEY>'}" \\\n  -H "content-type: application/json" \\\n  -d '{"model":"<model id>","messages":[{"role":"user","content":"hi"}]}'`

      // The relay is a door of its own: its own key, its own liveness, and an
      // address that only exists while it is listening.
      const lan = draft?.lan
      const [lanKey, setLanKey] = useState('')
      const [lanShown, setLanShown] = useState(false)
      useEffect(() => {
        if (lan?.running !== true) return
        let alive = true
        api('/forward/lan/key').then(payload => { if (alive) setLanKey(payload.key ?? '') }).catch(() => {})
        return () => { alive = false }
      }, [lan?.running])
      const lanPort = lan?.actualPort ?? lan?.port ?? 0
      // Refresh LAN addresses while the relay runs so copied URLs follow network changes.
      const lanLive = useAsync(() => api('/forward/lan/addresses'), [lan?.running])
      const reloadLanAddresses = lanLive.reload
      useEffect(() => {
        if (lan?.running !== true) return undefined
        const timer = setInterval(() => reloadLanAddresses(), 15_000)
        return () => clearInterval(timer)
      }, [lan?.running, reloadLanAddresses])
      const lanHosts = lanLive.data?.addresses ?? lan?.addresses ?? []
      const lanHost = lanHosts[0] ?? ''
      const lanUrl = lanHost === '' ? t('forward.lanNoAddress') : `http://${lanHost}:${lanPort}/v1`
      const lanToggle = current => ({ ...current, lan: { ...(current?.lan ?? {}), enabled: !(current?.lan?.enabled === true) } })

      return h(Panel, null,
        h('div', { className: 'ofm_row' }, h(EffectBadge, { t, kind: 'reconnect' })),
        h('div', { className: 'ofm_row' },
          h(Switch, { checked: draft?.enabled === true, label: t('forward.enabled'), onChange: () => setDraft(current => ({ ...current, enabled: !(current?.enabled === true) })) }),
          h('span', { className: 'ofm_pill' }, h('span', { className: `ofm_dot ${draft?.running === true ? 'ok' : draft?.error ? 'err' : ''}` }), draft?.running === true ? t('forward.running') : t('forward.stopped'))),
        h('div', { className: 'ofm_row' },
          field(t('forward.host'), h('input', { className: 'ofm_input', style: { maxWidth: 150 }, value: draft?.host ?? '127.0.0.1', onChange: e => setDraft(c => ({ ...c, host: e.target.value })) })),
          field(t('forward.port'), h('input', { className: 'ofm_input', style: { maxWidth: 110 }, inputMode: 'numeric', value: draft?.port ?? '', onChange: e => setDraft(c => ({ ...c, port: Number(e.target.value.replace(/\D/g, '')) || 0 })) })),
          h(Button, { kind: 'primary', disabled: busy || draft?.enabled === undefined, onClick: () => onApply({ forward: { enabled: draft.enabled === true, host: draft.host, port: draft.port } }) }, t('forward.apply'))),
        draft?.error ? h('div', { className: 'ofm_callout ofm_error' }, t('forward.error').replace('{message}', draft.error)) : null,
        draft?.notice ? h('div', { className: 'ofm_callout' }, t('forward.notice').replace('{message}', draft.notice)) : null,
        draft?.running === true ? h(Fragment, null,
          h('div', { className: 'ofm_row' },
            h('span', { className: 'ofm_note' }, t('forward.baseUrl')),
            h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 200 } }, base),
            h(Button, { kind: 'ghost', onClick: () => doCopy('base', base) }, copied === 'base' ? t('forward.copied') : t('forward.copy'))),
          h('div', { className: 'ofm_row' },
            h('span', { className: 'ofm_note' }, t('forward.key')),
            h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 200, letterSpacing: shown ? 0 : 1 } }, key === '' ? '…' : shown ? key : '•'.repeat(24)),
            h(Button, { kind: 'ghost', onClick: () => setShown(value => !value) }, shown ? t('forward.hide') : t('forward.show')),
            h(Button, { kind: 'ghost', onClick: () => doCopy('key', key) }, copied === 'key' ? t('forward.copied') : t('forward.copy')),
            h(Button, { kind: 'ghost', title: t('forward.rotateWarn'), onClick: async () => { const payload = await post('/forward/rotate'); setKey(payload.key ?? ''); setShown(true) } }, t('forward.rotate'))),
          h('div', { className: 'ofm_sec', style: { gap: 4 } }, h('span', { className: 'ofm_note' }, t('forward.example')),
            h('pre', { className: 'ofm_mono' }, curl),
            h('div', null, h(Button, { kind: 'ghost', onClick: () => doCopy('curl', curl) }, copied === 'curl' ? t('forward.copied') : t('forward.copy'))))) : null,
        h('div', { className: 'ofm_sec', style: { gap: 6, marginTop: 12 } },
          h('div', { className: 'ofm_note' }, t('forward.lanTitle')),
          h('div', { className: 'ofm_row' },
            h(Switch, { checked: lan?.enabled === true, label: t('forward.lanEnabled'), onChange: () => setDraft(lanToggle) }),
            h('span', { className: 'ofm_pill' }, h('span', { className: `ofm_dot ${lan?.running === true ? 'ok' : lan?.error ? 'err' : ''}` }), lan?.running === true ? t('forward.lanRunning') : t('forward.lanStopped'))),
          h('div', { className: 'ofm_row' },
            field(t('forward.lanPort'), h('input', { className: 'ofm_input', style: { maxWidth: 110 }, inputMode: 'numeric', value: lan?.port ?? 0, onChange: e => setDraft(c => ({ ...c, lan: { ...(c?.lan ?? {}), port: Number(e.target.value.replace(/\D/g, '')) || 0 } })) })),
            h('span', { className: 'ofm_note' }, t('forward.lanAuto')),
            h(Button, { kind: 'primary', disabled: busy, onClick: () => onApply({ forward: { enabled: draft?.enabled === true, host: draft?.host, port: draft?.port, lan: { enabled: lan?.enabled === true, port: lan?.port ?? 0 } } }) }, t('forward.lanApply'))),
          h('div', { className: 'ofm_callout' }, t('forward.lanWarn')),
          h('div', { className: 'ofm_note' }, t('forward.lanHint')),
          lan?.error ? h('div', { className: 'ofm_callout ofm_error' }, t('forward.lanError').replace('{message}', lan.error)) : null,
          lan?.running === true ? h(Fragment, null,
            h('div', { className: 'ofm_row' },
              h('span', { className: 'ofm_note' }, t('forward.lanUrl')),
              h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 200 } }, lanUrl),
              h(Button, { kind: 'ghost', onClick: () => doCopy('lanUrl', lanUrl) }, copied === 'lanUrl' ? t('forward.copied') : t('forward.copy'))),
            lanHosts.length > 1 ? h('div', { className: 'ofm_note' }, t('forward.lanAlso').replace('{list}', lanHosts.slice(1).join('    '))) : null,
            h('div', { className: 'ofm_row' },
              h('span', { className: 'ofm_note' }, t('forward.lanKey')),
              h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 200, letterSpacing: lanShown ? 0 : 1 } }, lanKey === '' ? '…' : lanShown ? lanKey : '•'.repeat(24)),
              h(Button, { kind: 'ghost', onClick: () => setLanShown(value => !value) }, lanShown ? t('forward.hide') : t('forward.show')),
              h(Button, { kind: 'ghost', onClick: () => doCopy('lanKey', lanKey) }, copied === 'lanKey' ? t('forward.copied') : t('forward.copy')),
              h(Button, { kind: 'ghost', title: t('forward.lanRotateWarn'), onClick: async () => { const payload = await post('/forward/lan/rotate'); setLanKey(payload.key ?? ''); setLanShown(true) } }, t('forward.rotate')))) : null))
    }

    // ── egress outlet ─────────────────────────────────────────────────────────
    // Requests stay direct until the egress listener starts.
    // Fetch the secret URL only on reveal or copy. Settings carry the masked host.
    function Egress(props) {
      const { settings, t, onApply, busy } = props
      const [draft, setDraft] = useState(settings.egress ?? {})
      useEffect(() => setDraft(settings.egress ?? {}), [settings.egress?.enabled, settings.egress?.mode, settings.egress?.urlLabel, settings.egress?.hasUrl, settings.egress?.active, settings.egress?.error, settings.egress?.subscriptionIntervalSeconds])
      const [urlShown, setUrlShown] = useState(false)
      const [urlValue, setUrlValue] = useState('')
      const [copied, setCopied] = useState('')
      const readUrl = () => api('/egress/url').then(payload => String(payload?.url ?? '')).catch(() => '')
      // Which node url-test is carrying traffic on, and what the last gateway
      // round trip cost. mihomo re-ranks on its own schedule, so while the outlet
      // is on this polls instead of trusting the snapshot that shipped with the
      // settings. `/outlet` reads the controller, so it is only worth calling
      // when an outlet is actually running.
      const live = useAsync(() => api('/outlet'), [settings.egress?.enabled, settings.egress?.active])
      const reloadOutlet = live.reload
      const running = settings.egress?.active === true
      useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(() => reloadOutlet(), 15_000)
        return () => clearInterval(timer)
      }, [running, reloadOutlet])
      const status = running && live.data ? live.data : draft
      const node = typeof status?.node === 'string' ? status.node : ''
      const nodeDelayMs = Number(status?.nodeDelayMs ?? 0)
      const latencyMs = Number(status?.latencyMs ?? 0)
      const subscription = draft?.mode !== 'client'
      const statusLine = text => h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 200 } }, text)
      // The stored address is never in the payload this panel was rendered
      // from, so "see it" and "copy it" both cost one on-demand fetch, and the
      // masked form is all this page holds the rest of the time.
      const revealUrl = async () => {
        if (urlShown) { setUrlShown(false); return }
        setUrlValue(await readUrl())
        setUrlShown(true)
      }
      const copyUrl = async () => {
        const value = await readUrl()
        if (value === '') return
        copy(value, ok => {
          if (!ok) return
          setCopied('egressUrl')
          setTimeout(() => setCopied(''), 1600)
        })
      }
      const urlMask = draft?.hasUrl === true ? `${draft?.urlLabel ?? ''}/…` : t('egress.urlNone')
      const apply = () => {
        const patch = { enabled: draft?.enabled === true, mode: subscription ? 'subscription' : 'client', mihomoPath: String(draft?.mihomoPath ?? '') }
        if (subscription) patch.subscriptionIntervalSeconds = Number(draft?.subscriptionIntervalSeconds ?? 86400)
        // Empty means "keep the stored address": this panel never received it,
        // so it has nothing to send back, and an empty string would read as
        // "clear it" on the receiving end.
        if (String(draft?.url ?? '') !== '') patch.url = String(draft.url)
        onApply({ egress: patch })
      }
      return h('div', { className: 'ofm_settingsbody' },
        h('div', { className: 'ofm_row' }, h(EffectBadge, { t, kind: 'nextConnection' })),
        h('div', { className: 'ofm_row' },
          h(Switch, { checked: draft?.enabled === true, label: t('egress.enabled'), onChange: () => setDraft(c => ({ ...c, enabled: !(c?.enabled === true) })) }),
          h('span', { className: 'ofm_pill' }, h('span', { className: `ofm_dot ${draft?.active === true ? 'ok' : draft?.error ? 'err' : ''}` }), draft?.active === true ? t('egress.active') : t('egress.inactive'))),
        h('div', { className: 'ofm_row' },
          h(Switch, { checked: subscription, label: t('egress.modeSubscription'), onChange: () => setDraft(c => ({ ...c, mode: subscription ? 'client' : 'subscription' })) })),
        h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('egress.url')),
          h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 200, letterSpacing: urlShown ? 0 : 1 } },
            urlShown ? (urlValue === '' ? t('egress.urlNone') : urlValue) : urlMask),
          h(Button, { kind: 'ghost', onClick: revealUrl }, urlShown ? t('forward.hide') : t('forward.show')),
          h(Button, { kind: 'ghost', onClick: copyUrl }, copied === 'egressUrl' ? t('forward.copied') : t('forward.copy')),
          // Deleting the address is still a thing the owner may want, and the
          // panel cannot express it by sending back a field it never held — so
          // it says so outright, and the outlet goes down with the credential.
          h(Button, { kind: 'ghost', title: t('egress.urlClearWarn'), disabled: draft?.hasUrl !== true || busy, onClick: () => {
            setUrlShown(false)
            setUrlValue('')
            onApply({ egress: { enabled: false, mode: subscription ? 'subscription' : 'client', mihomoPath: String(draft?.mihomoPath ?? ''), url: '' } })
          } }, t('egress.urlClear'))),
        h('div', { className: 'ofm_row' },
          field(t('egress.urlNew'), h('input', { className: 'ofm_input', value: draft?.url ?? '', placeholder: t('egress.urlPlaceholder'), onChange: e => setDraft(c => ({ ...c, url: e.target.value })) })),
          h(Button, { kind: 'primary', disabled: busy, onClick: apply }, t('egress.apply'))),
        subscription ? h('div', { className: 'ofm_row' },
          field(t('egress.mihomoPath'), h('input', { className: 'ofm_input', value: draft?.mihomoPath ?? '', onChange: e => setDraft(c => ({ ...c, mihomoPath: e.target.value })) })),
          h('span', { className: 'ofm_note' }, t('egress.mihomoHint'))) : null,
        subscription ? h('div', { className: 'ofm_row' },
          field(t('egress.subscriptionInterval'), h('input', { className: 'ofm_input', type: 'number', min: 60, max: 604800, step: 1,
            value: draft?.subscriptionIntervalSeconds ?? 86400, onChange: e => setDraft(c => ({ ...c, subscriptionIntervalSeconds: e.target.value })) })),
          h('span', { className: 'ofm_note' }, t('egress.subscriptionIntervalHint'))) : null,
        draft?.error ? h('div', { className: 'ofm_callout ofm_error' }, t('egress.error').replace('{message}', draft.error)) : null,
        h('div', { className: 'ofm_note' }, t('egress.direct')),
        running ? h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('egress.outlet')),
          statusLine(`${draft.outlet ?? ''} · ${draft.mode ?? ''}`)) : null,
        running ? h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('egress.node')),
          statusLine(node === '' ? t('egress.measuring') : nodeDelayMs > 0 ? `${node} · ${nodeDelayMs}ms` : node)) : null,
        running ? h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('egress.latency')),
          statusLine(latencyMs > 0 ? `${(latencyMs / 1000).toFixed(2)}s` : t('egress.measuring'))) : null)
    }

    /**
     * The free lane's own exit pool.
     *
     * The free tier counts its allowance per egress IP, so a burned address
     * answers every request with a multi-hour `Retry-After`. This panel is how
     * the owner gives the lane somewhere else to go: a list of exits, each with
     * its live cooldown, a per-exit "test" that reports the public IP the lane
     * would leave from, and a "clear cooldowns" button for when the upstream has
     * lifted a block.
     *
     * Addresses are credentials — a proxy URL routinely carries userinfo — so the
     * panel never renders a saved value. Editing means pasting the whole list
     * again, which is the same trade the global outlet makes.
     */
    function LaneExits(props) {
      const { summary, t, onApply, busy } = props
      const freeLane = summary?.freeLane ?? {}
      const exits = Array.isArray(freeLane.exits) ? freeLane.exits : []
      const configured = freeLane.proxyConfigured === true
      const [draft, setDraft] = useState('')
      const [maxTries, setMaxTries] = useState(Number(freeLane.maxTries) || 3)
      const [pending, setPending] = useState('')
      const [note, setNote] = useState('')
      const [ipByExit, setIpByExit] = useState({})
      const locked = busy === true || pending !== ''

      useEffect(() => { setMaxTries(Number(freeLane.maxTries) || 3) }, [freeLane.maxTries])

      const lines = () => draft.split('\n').map(line => line.trim()).filter(line => line !== '')

      const apply = () => {
        // An empty box with exits already saved would otherwise read as "clear
        // them", so an empty draft keeps the stored list untouched.
        const patch = { maxTries: Number(maxTries) || 3 }
        const next = lines()
        if (next.length > 0) patch.proxies = next
        onApply({ freeLane: patch })
        setDraft('')
        setNote('')
      }

      const test = async index => {
        setPending(`test:${index}`)
        setNote('')
        try {
          const payload = await post('/lane/echo', { proxy: exits[index].label })
          setIpByExit(current => ({ ...current, [index]: String(payload?.ip ?? '') }))
        } catch (error) {
          setIpByExit(current => ({ ...current, [index]: '' }))
          setNote(t('laneExits.testFail').replace('{message}', String(error?.message ?? error).slice(0, 120)))
        } finally {
          setPending('')
        }
      }

      const clearAll = async () => {
        setPending('clear')
        try {
          const payload = await post('/lane/clear')
          // `/lane/clear` answers both halves: `exits` is how many exit
          // cooldowns went away, `cleared` whether the lane breaker itself was
          // released. Reporting only the exit count said "cleared 0 exit(s)"
          // while doing the one thing the user asked for.
          const released = payload?.cleared === true
          setNote(released
            ? t('laneLock.released')
            : t('laneExits.cleared').replace('{count}', String(payload?.exits ?? 0)))
          summary.reload?.()
        } catch (error) {
          setNote(t('laneExits.testFail').replace('{message}', String(error?.message ?? error).slice(0, 120)))
        } finally {
          setPending('')
        }
      }

      const stateOf = exit => {
        if (exit.coolingMs > 0) return t('laneExits.cooling').replace('{seconds}', String(Math.ceil(exit.coolingMs / 1000)))
        if (exit.pool === true) return t('laneExits.pool')
        return t('laneExits.ok')
      }

      return h('div', { className: 'ofm_settingsbody' },
        h('div', { className: 'ofm_row' }, h(EffectBadge, { t, kind: 'nextConnection' })),
        configured && exits.length > 0
          ? h('div', { className: 'ofm_sec', style: { gap: 6 } },
            ...exits.map((exit, index) => h('div', { className: 'ofm_row', key: `${exit.label}:${index}` },
              h('span', { className: 'ofm_note', style: { minWidth: 200 } }, t('laneExits.status')),
              h('code', { className: 'ofm_mono', style: { padding: '4px 8px', flex: 1, minWidth: 180 } }, exit.label),
              h('span', { className: 'ofm_pill' },
                h('span', { className: `ofm_dot ${exit.coolingMs > 0 ? 'err' : 'ok'}` }),
                stateOf(exit)),
              h(Button, { kind: 'ghost', disabled: locked, onClick: () => test(index) },
                pending === `test:${index}` ? t('laneExits.testing') : t('laneExits.test')),
              ipByExit[index]
                ? h('span', { className: 'ofm_note' }, t('laneExits.testOk').replace('{ip}', ipByExit[index]))
                : null,
              exit.lastError ? h('span', { className: 'ofm_note' }, exit.lastError) : null)))
          : h('div', { className: 'ofm_note' }, t('laneExits.none')),
        field(t('laneExits.list'), h('textarea', {
          className: 'ofm_input',
          style: { flex: 1, minWidth: 0, minHeight: 76, fontFamily: 'monospace' },
          value: draft,
          placeholder: t('laneExits.placeholder'),
          disabled: locked,
          onChange: event => setDraft(event.target.value),
        })),
        h('div', { className: 'ofm_note' }, t('laneExits.hint')),
        h('div', { className: 'ofm_row' },
          field(t('laneExits.maxTries'), h('input', {
            className: 'ofm_input',
            style: { maxWidth: 90 },
            inputMode: 'numeric',
            value: maxTries,
            disabled: locked,
            onChange: event => setMaxTries(Number(String(event.target.value).replace(/\D/g, '')) || 1),
          })),
          h('span', { className: 'ofm_note' }, t('laneExits.maxTriesHint'))),
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'primary', disabled: locked || lines().length === 0, onClick: apply }, t('laneExits.apply')),
          // The breaker can be active even with an empty exit list.
          h(Button, {
            kind: 'ghost',
            disabled: locked || (exits.every(exit => exit.coolingMs === 0) && (summary?.data ?? summary)?.laneGate?.ok !== false),
            onClick: clearAll,
          }, t('laneExits.clear'))),
        note ? h('div', { className: 'ofm_note', role: 'status' }, note) : null,
        h('div', { className: 'ofm_note' }, t('laneExits.never')))
    }

    const field = (label, control) => h('label', { className: 'ofm_field' }, h('span', null, label), control)

    function SettingsRow(props) {
      return h('div', { className: 'ofm_setrow' },
        h('div', { className: 'ofm_setrowmain' },
          h('span', { className: 'ofm_setrowlabel' }, props.title),
          props.hint ? h('p', { id: props.hintId, className: 'ofm_setrowhint' }, props.hint) : null),
        h('div', { className: 'ofm_setrowtail' }, props.children))
    }

    function SettingsGroup(props) {
      return h('section', { className: 'ofm_settingsgroup' },
        h('h2', { className: 'ofm_grouplabel' }, props.label),
        h('div', { className: 'ofm_groupcard' }, props.children))
    }

    // ── preferences ───────────────────────────────────────────────────────────
    function Preferences(props) {
      const { summary, t, onApply, busy, dirtyRef, actionsHost } = props
      const settings = summary.settings
      const [draft, setDraft] = useState({})
      const [receipt, setReceipt] = useState('')
      const [invalid, setInvalid] = useState(false)
      const firstField = useRef(null)
      const secondField = useRef(null)
      const errorId = React.useId()
      const savedFields = { probeIntervalMinutes: settings.probeIntervalMinutes ?? 15, defaultMaxTokens: settings.defaultMaxTokens ?? 32768 }
      const { probeIntervalMinutes: interval, defaultMaxTokens: tokens } = { ...savedFields, ...draft }
      const changes = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== savedFields[key]))
      const dirty = Object.keys(changes).length > 0
      useLayoutEffect(() => {
        if (!dirtyRef) return
        dirtyRef.current.preferences = dirty
        return () => { dirtyRef.current.preferences = false }
      }, [dirtyRef, dirty])
      const intervalInvalid = invalid && (!Number.isSafeInteger(interval) || interval < 1)
      const tokensInvalid = invalid && (!Number.isSafeInteger(tokens) || tokens < 1)
      const edit = (key, value) => {
        setReceipt('')
        setDraft(current => ({ ...current, [key]: value === '' ? '' : Number(value) }))
      }
      const applyDraft = async () => {
        if (!dirty || busy) return
        if (!Number.isSafeInteger(interval) || interval < 1 || !Number.isSafeInteger(tokens) || tokens < 1) {
          setInvalid(true)
          const field = !Number.isSafeInteger(interval) || interval < 1 ? firstField : secondField
          field.current?.scrollIntoView({ block: 'center', behavior: 'instant' })
          field.current?.focus({ preventScroll: true })
          return
        }
        setInvalid(false)
        setReceipt('saving')
        const saved = await onApply(changes, { syncFields: true })
        if (saved) setDraft(current => Object.fromEntries(Object.entries(current).filter(([key, value]) => value !== changes[key])))
        setReceipt(saved ? 'saved' : 'error')
      }
      const pending = dirty || busy || receipt === 'saving' || receipt === 'error'
      const actions = h('div', { className: 'ofm_groupfoot ofm_preferencesactions', 'data-pending': pending },
        h('span', { role: 'status' }, receipt === 'saving' ? t('atlas.saving') : receipt === 'saved' && !dirty ? t('atlas.saved')
          : receipt === 'error' ? t('settings.failed') : dirty ? t('atlas.unsaved') : t('atlas.noChanges')),
        intervalInvalid || tokensInvalid ? h('p', { id: errorId, className: 'ofm_preferror', role: 'alert' }, t('atlas.positiveInteger')) : null,
        h(AtlasButton, { disabled: !dirty || busy, onClick: () => { setDraft({}); setInvalid(false); setReceipt('') } }, t('atlas.revert')),
        h(AtlasButton, { variant: dirty || busy ? 'primary' : 'ghost', disabled: !dirty && !busy, busy, onClick: applyDraft }, t('atlas.saveChanges')))
      return h(Fragment, null,
        h(SettingsRow, { title: t('pref.enabled') },
          h(Switch, { checked: settings.enabled !== false, label: t('pref.enabled'), hideLabel: true,
            onChange: () => onApply({ enabled: !(settings.enabled !== false) }) })),
        h(SettingsRow, { title: t('pref.exposeRegion') },
          h(Switch, { checked: settings.exposeRegionModels !== false, label: t('pref.exposeRegion'), hideLabel: true,
            onChange: () => onApply({ exposeRegionModels: !(settings.exposeRegionModels !== false) }) })),
        h(SettingsRow, { title: t('pref.hideFreeModels') },
          h(Switch, { checked: settings.hideFreeModels === true, disabled: busy, label: t('pref.hideFreeModels'), hideLabel: true,
            onChange: () => onApply({ hideFreeModels: settings.hideFreeModels !== true }) })),
        h(SettingsRow, { title: t('pref.hideEacModels') },
          h(Switch, { checked: settings.hideEacModels === true, disabled: busy, label: t('pref.hideEacModels'), hideLabel: true,
            onChange: () => onApply({ hideEacModels: settings.hideEacModels !== true }) })),
        h(SettingsRow, { title: t('pref.interval') },
          h('input', { className: 'ofm_input', ref: firstField, type: 'number', min: 1, 'aria-label': t('pref.interval'),
            value: interval, 'aria-invalid': intervalInvalid || undefined, 'aria-describedby': intervalInvalid ? errorId : undefined,
            onChange: event => edit('probeIntervalMinutes', event.target.value) })),
        h(SettingsRow, { title: t('pref.maxTokens') },
          h('input', { className: 'ofm_input', ref: secondField, type: 'number', min: 1, 'aria-label': t('pref.maxTokens'),
            value: tokens, 'aria-invalid': tokensInvalid || undefined, 'aria-describedby': tokensInvalid ? errorId : undefined,
            onChange: event => edit('defaultMaxTokens', event.target.value) })),
        h(SettingsRow, { title: t('pref.egress'), hint: summary.egress?.country ?? undefined },
          h('span', { className: 'ofm_inspectvalue' }, summary.egress?.ip ?? '—')),
        h(SettingsRow, { title: t('pref.probedAt') },
          h('span', { className: 'ofm_inspectvalue' }, ago(summary.probedAt, t.locale))),
        h('div', { className: 'ofm_groupfoot' }, t('section.prefsHint')),
        actionsHost && ReactDOM?.createPortal ? ReactDOM.createPortal(actions, actionsHost) : actions)
    }

    // ── announcement center ──────────────────────────────────────────────────
    const LEVEL_KEY = { info: 'level.info', update: 'level.update', warn: 'level.warn', urgent: 'level.urgent' }

    function NewsPanel(props) {
      const { t } = props
      const news = useAsync(() => api('/announcements'), [], true)
      const [refreshError, setRefreshError] = useState(false)
      const [busy, setBusy] = useState(false)
      const [osError, setOsError] = useState('')
      const [open, setOpen] = useState(false)
      const items = news.data?.items ?? []
      const unread = news.data?.unread ?? 0
      const checked = Number.isFinite(news.data?.fetchedAt) && news.data.fetchedAt > 0
      useEffect(() => { if (items.length > 0) setOpen(true) }, [items.length])
      // Live refresh: the push subscription broadcasts to window on arrival.
      useEffect(() => {
        const handler = () => { setRefreshError(false); void news.reload() }
        window.addEventListener('ofm:announcements', handler)
        return () => window.removeEventListener('ofm:announcements', handler)
      }, [news.reload])
      const notifyOs = news.data?.notifyOs === true
      const ack = async payload => {
        setBusy(true)
        try { await post('/announcements/ack', payload); void news.reload() }
        catch { setOsError(t('news.ackFailed')) }
        finally { setBusy(false) }
      }
      const refresh = async () => {
        setBusy(true)
        setRefreshError(false)
        try {
          const result = await post('/announcements/refresh', undefined, 60_000)
          const read = await news.reload()
          setRefreshError(Boolean(result?.view?.error) || !read)
        } catch { setRefreshError(true) }
        finally { setBusy(false) }
      }
      const enableOs = async () => {
        setOsError('')
        if (typeof Notification === 'undefined') { setOsError(t('news.osDenied')); return }
        let permission = 'default'
        try { permission = await Notification.requestPermission() } catch { permission = Notification.permission }
        if (permission !== 'granted') { setOsError(t('news.osDenied')); return }
        try { await post('/settings', { notifyOs: true }) } catch { /* server state lags; permission is the gate */ }
        news.reload()
      }
      const readError = news.status === 'error' || Boolean(news.data?.error)
      const loading = news.status === 'loading' && !news.data
      const problem = refreshError ? t('news.refreshFailed')
        : readError ? t(checked ? 'news.cacheFailed' : 'news.fetchFailed') : null
      const refreshBusy = busy || news.status === 'loading'
      const refreshAction = h(AtlasButton, {
        variant: 'secondary', busy: refreshBusy, onClick: refresh,
        'aria-label': refreshBusy ? t('news.refreshing') : t('news.refresh'),
      }, h(StableButtonLabel, { active: refreshBusy, idle: t('news.refresh'), busy: t('news.refreshing') }))
      return h('div', { className: 'ofm_page' },
        h('div', { className: 'ofm_newsbar' },
          unread > 0 ? h(Pill, { strong: true }, t('news.unread').replace('{n}', String(unread))) : null,
          checked ? h('span', { className: 'ofm_note', title: t('news.lastFetch') },
            t('news.checkedAt') + ' · ' + ago(news.data.fetchedAt, t.locale)) : null,
          items.length > 0 ? h(AtlasButton, { onClick: () => setOpen(value => !value) },
            t(open ? 'news.collapse' : 'news.expand')) : null,
          refreshAction),
        h('div', { className: 'ofm_newsstate' },
          loading ? h(Loading, { t, title: t('news.loading') })
            : problem ? h(PageState, { kind: 'error', title: problem,
              detail: t(checked ? 'news.cacheHint' : 'news.errorHint') })
              : items.length === 0 ? h(PageState, { kind: 'empty',
                title: t(checked ? 'news.empty' : 'news.unchecked'),
                detail: t(checked ? 'news.emptyHint' : 'news.uncheckedHint'),
              }) : null),
        open ? h('div', { className: 'ofm_news' }, items.map(item => h(NewsItem, {
          key: item.id, item, t, locale: t.locale, busy,
          onAck: () => ack({ id: item.id }),
        }))) : null,
        h('div', { className: 'ofm_newsstate ofm_newsnotify' },
          notifyOs ? h(Pill, { tone: 'ok' }, t('news.osOn')) : h(AtlasButton, { onClick: enableOs }, t('news.osEnable')),
          notifyOs ? null : h('span', { className: 'ofm_note' }, t('news.osOff')),
          osError !== '' ? h('span', { className: 'ofm_note', role: 'status' }, osError) : null,
          unread > 0 ? h(AtlasButton, { disabled: busy, onClick: () => ack({ all: true }) }, t('news.allRead')) : null))
    }

    function NewsItem(props) {
      const { item, t, locale, busy, onAck } = props
      const body = useMemo(() => parseSafeHtml(item.html ?? ''), [item.html])
      const acknowledged = item.acked === true
      return h('article', { className: 'ofm_newsitem' + (acknowledged ? '' : ' unread') },
        acknowledged ? null : h('span', { className: 'ofm_newsdot', 'aria-hidden': 'true' }),
        h('div', { className: 'ofm_newshead' },
          h('span', { className: 'ofm_level ' + item.level }, t(LEVEL_KEY[item.level] ?? 'level.info')),
          h('span', { className: 'ofm_newstitle' }, item.title),
          acknowledged ? null : h(Button, { kind: 'ghost', disabled: busy, onClick: onAck }, t('news.markRead'))),
        h('div', { className: 'ofm_newsmeta' },
          h('span', null, item.createdAt > 0 ? new Date(item.createdAt).toLocaleDateString() : ''),
          h('span', null, ago(item.createdAt, locale)),
          item.pinned === true ? h('span', null, '📌') : null),
        h('div', { className: 'ofm_newsbody' }, ...htmlToReact(body)),
        item.link?.url ? h('div', null, h('a', { className: 'ofm_linkbtn', href: item.link.url, target: '_blank', rel: 'noopener noreferrer' }, item.link.label || t('news.link'))) : null)
    }

    // ── in-app upgrade ───────────────────────────────────────────────────────
    function syncUpgradeOwner(control, data) {
      const managed = data?.managed === true
      if (control.current.managed !== managed) {
        control.current.managed = managed
        control.current.generation += 1
        control.current.phase = ''
      }
    }
    // Status requests may overlap (SSE, an action, or a remount). Only the newest
    // mounted request may publish an installation owner or an error.
    function useUpgradeStatus(control) {
      const [state, setState] = useState({ status: 'loading', data: undefined })
      const sequence = useRef(0)
      const mounted = useRef(true)
      const reload = useCallback(async () => {
        const request = ++sequence.current
        control.current.ready = false
        setState(current => ({ ...current, status: 'loading' }))
        try {
          const data = await api('/update/status')
          if (!mounted.current || request !== sequence.current) return
          syncUpgradeOwner(control, data)
          control.current.data = data
          control.current.ready = true
          setState({ status: 'ready', data })
          return data
        } catch {
          if (!mounted.current || request !== sequence.current) return
          setState(current => ({ ...current, status: 'error' }))
        }
      }, [])
      useEffect(() => {
        mounted.current = true
        void reload()
        return () => { mounted.current = false; sequence.current += 1; control.current.generation += 1 }
      }, [reload])
      return { ...state, reload }
    }
    function UpgradePanel(props) {
      const { t, settings, onApply, busy } = props
      const control = useRef({ managed: false, generation: 0, phase: '', ready: false })
      const status = useUpgradeStatus(control)
      const [phase, setPhase] = useState('')
      const [message, setMessage] = useState('')
      const [failed, setFailed] = useState(false)
      const data = status.data
      const managed = data?.managed === true
      syncUpgradeOwner(control, data)
      control.current.data = data
      control.current.ready = status.status === 'ready'
      useEffect(() => {
        setPhase(''); setMessage(''); setFailed(false)
      }, [managed])
      useEffect(() => {
        const handler = event => {
          control.current.generation += 1
          control.current.phase = ''
          const version = event.detail?.version ?? ''
          setPhase(''); setFailed(false)
          setMessage(control.current.managed || version === '' ? '' : event.detail?.restartRequired === true
           ? t('upgrade.restart').replace('{version}', version) : t('upgrade.done').replace('{version}', version))
          void status.reload()
        }
        window.addEventListener('ofm:upgraded', handler)
        return () => window.removeEventListener('ofm:upgraded', handler)
      }, [status.reload, t])
      const begin = next => {
        const snapshot = control.current.data
        if (control.current.managed || !control.current.ready || control.current.phase !== '' || snapshot?.applying === true) return null
        if (next !== 'checking' && snapshot?.recoveryRequired === true) return null
        if (next === 'applying' && snapshot?.available !== true) return null
        control.current.phase = next
        const token = ++control.current.generation
        setPhase(next); setFailed(false); setMessage('')
        return token
      }
      const current = token => token === control.current.generation && !control.current.managed
      const finish = token => {
        if (!current(token)) return false
        control.current.phase = ''; setPhase('')
        return true
      }
      const check = async () => {
        const token = begin('checking')
        if (token === null) return
        try {
          await post('/update/check', undefined, 60_000)
          if (finish(token)) void status.reload()
        } catch {
          if (!finish(token)) return
          await status.reload()
          if (current(token)) setFailed(true)
        }
      }
      const applyUpgrade = async () => {
        const token = begin('applying')
        if (token === null) return
        setMessage(t('upgrade.phase.download'))
        try {
          const result = await post('/update/apply', {}, 600_000)
          // The response releases controls even when hot reload closes SSE.
          if (!finish(token)) return
          setMessage(result?.version === undefined ? t('upgrade.phase.install') : result.restartRequired === true
            ? t('upgrade.restart').replace('{version}', result.version) : t('upgrade.doneRefresh').replace('{version}', result.version))
          void status.reload()
        } catch {
          if (!finish(token)) return
          setMessage('')
          await status.reload()
          if (current(token)) setFailed(true)
        }
      }
      const reload = async () => {
        const token = begin('reloading')
        if (token === null) return
        setMessage(t('upgrade.phase.reload'))
        try { await post('/reload') } catch {
          if (!current(token)) return
          setMessage('')
          await status.reload()
          if (current(token)) setFailed(true)
        } finally { finish(token) }
      }
      const notes = useMemo(() => parseSafeHtml(data?.notes ?? ''), [data?.notes])
      const installing = !managed && (phase === 'applying' || data?.applying === true)
      const upToDate = !managed && status.status === 'ready' && data !== undefined && data.latest !== '' && data.available === false
        && data.applying !== true && data.recoveryRequired !== true && data.versionMismatch !== true
      const reportedStage = ({ downloading: t('upgrade.phase.download'), download: t('upgrade.phase.download'),
        installing: t('upgrade.phase.install'), install: t('upgrade.phase.install'),
        reloading: t('upgrade.phase.reload'), reload: t('upgrade.phase.reload') })[data?.phase]
      const releaseTitle = managed ? t('upgrade.managedTitle')
        : upToDate ? t('upgrade.upToDate')
          : installing ? t('upgrade.applying')
            : data?.available === true ? t('upgrade.available').replace('{version}', data.latest) : t('upgrade.release')
      const checking = !managed && phase === 'checking'
      const reloading = !managed && phase === 'reloading'
      const controlsLocked = managed || status.status !== 'ready' || phase !== '' || data?.applying === true
      return h('div', { className: 'ofm_upgradegroups' },
        h('section', { className: 'ofm_releasegroup', 'aria-label': t('upgrade.release') },
          status.status === 'error' ? h(ReadFailure, { t, title: t('upgrade.readFailed'), read: status })
            : data === undefined ? h(DirectoryLoading, { title: t('loading') })
            : h('div', { className: 'ofm_releasecard' },
            h('div', { className: 'ofm_releasecontent' },
              h('h2', null, releaseTitle),
              h('div', { className: 'ofm_releaseversions' },
                h('span', null, `${t('upgrade.current')}: ${data?.current || '—'}`),
                data?.installedVersion !== undefined ? h('span', null, `${t('upgrade.installed')}: ${data.installedVersion || '—'}`) : null,
                data?.latest ? h('span', null, `${t('upgrade.latest')}: ${data.latest}`) : null),
              h('p', { className: 'ofm_note' }, `${t('upgrade.checkedAt')}: ${data?.checkedAt ? ago(data.checkedAt, t.locale) : t('upgrade.never')}`)),
            h('div', { className: 'ofm_row' },
              h(Button, { disabled: controlsLocked, busy: checking, onClick: check, 'aria-label': checking ? t('upgrade.checking') : undefined },
                checking ? h(StableButtonLabel, { active: true, idle: t('upgrade.check'), busy: t('upgrade.checking') }) : t('upgrade.check')),
              data?.available === true ? h(Button, { kind: 'primary', disabled: controlsLocked || data.recoveryRequired === true, onClick: applyUpgrade }, t('upgrade.apply')) : null)),
          data?.hotReloadAvailable === false || data?.restartRequired === true ? h('div', { className: 'ofm_callout', role: 'status' }, t('upgrade.restartHint')) : null,
          managed ? h('p', { className: 'ofm_note', role: 'status' }, t('upgrade.managed')) : null,
          installing ? InstallUpdateProgress({
            t, label: t('upgrade.applying'), stage: reportedStage || message || t('upgrade.applying'),
            version: data?.latest ? t('upgrade.targetVersion').replace('{version}', data.latest) : undefined,
            detail: t('atlas.upgradeProgressHint'),
          }) : null,
          !managed && data?.recoveryRequired === true ? h('div', { className: 'ofm_callout ofm_error' },
            h('div', null, t('upgrade.recovery'),
              data.recoveryBackup ? h('p', { className: 'ofm_note' }, `${t('upgrade.backup')}: ${data.recoveryBackup}`) : null)) : null,
          !managed && data?.versionMismatch === true ? h('div', { className: 'ofm_callout' }, t('upgrade.mismatch')) : null,
          !managed && !installing && !reloading && message !== '' && message !== t('upgrade.phase.reload')
            ? h('p', { className: 'ofm_note', role: 'status' }, message) : null,
          !managed && (failed || data?.error) ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, t('upgrade.failed').replace('{message}', t('atlas.accessCheckFailed'))) : null,
          notes.length ? h('div', { className: 'ofm_sec' },
            h('strong', null, t('upgrade.notes')),
            h('div', { className: 'ofm_upnotes ofm_newsbody' }, ...htmlToReact(notes))) : null,
          data?.lastApplied !== undefined ? h('p', { className: 'ofm_note' },
            `${t('upgrade.history')}: ${data.lastApplied.ok === true ? '✓' : '✗'} `,
            t('upgrade.from').replace('{from}', data.lastApplied.from ?? '?'),
            ` → ${data.lastApplied.to ?? '?'} · ${ago(data.lastApplied.at, t.locale)}`,
            data.lastApplied.ok === false ? ` · ${t('loadFailed')}` : '') : null,
          h('div', { className: 'ofm_row ofm_releaseextras' },
            !managed ? h('p', { className: 'ofm_note' }, (settings.updateCheckHours ?? 0) > 0 ? t('upgrade.auto').replace('{n}', String(settings.updateCheckHours)) : t('upgrade.autoOff')) : null,
            h('a', { className: 'ofm_btn ofm_starlink', href: POOL_REPO_URL, target: '_blank', rel: 'noopener noreferrer' },
              h('span', { 'aria-hidden': 'true' }, '☆'), t('upgrade.star')))),
        h('section', { className: 'ofm_reloadgroup', 'aria-label': t('upgrade.development') },
          h('h2', null, t('upgrade.development')),
          h('div', { className: 'ofm_row' },
            h(Button, { disabled: controlsLocked || data?.hotReloadAvailable === false || data?.restartRequired === true || data?.recoveryRequired === true,
              busy: reloading, onClick: reload }, reloading ? t('reload.reloading') : t('reload.now')),
            h(Switch, { checked: !managed && data?.autoReloadWatch === true, disabled: managed || data?.hotReloadAvailable === false || status.status !== 'ready' || phase !== '' || busy,
              label: t('reload.auto'), onChange: () => { if (!control.current.managed && control.current.ready && control.current.data?.hotReloadAvailable !== false && control.current.phase === '' && !busy) onApply({ autoReloadWatch: !(control.current.data?.autoReloadWatch === true) }) } }),
            managed ? null : h('span', { className: 'ofm_note' }, t('reload.done').replace('{n}', String(settings.reloadCount ?? 0))))))
    }

    function UpgradePage(props) {
      const { t, settings, onApply, busy } = props
      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('section.upgrade'), sub: t('section.upgradeHint') }),
        h(UpgradePanel, { t, settings, onApply, busy }))
    }

    // ── 推荐项目页 ────────────────────────────────────────────────────────────
    // 这一页只有一个任务：让人点开仓库、点下 Star。所以文案是「说清它解决什么
    // 问题」，动作是「一眼能看到的星按钮」，数字是宿主 /picks 取回的真实 Star /
    // Fork / 最近提交——拿不到就整块不显示，绝不用占位数字凑版面（这块页面的
    // 全部说服力都在数字是真的）。每张卡片的文案按语言直写 t('字面量')，字典
    // 保持可 grep；各仓库的地址与「第二个动作」在这里各写一份。
    const RECO_LINKS = {
      desktop: { repo: 'https://github.com/Ebony-Vinyl/EAC-Desktop', extra: 'https://github.com/Ebony-Vinyl/EAC-Desktop/releases' },
      pack: { repo: 'https://github.com/Ebony-Vinyl/EAC-Pack', extra: 'https://github.com/Ebony-Vinyl/EAC-Pack#git-安装' },
      designWorld: { repo: 'https://github.com/Ebony-Vinyl/EAC-design-world', extra: 'https://github.com/Ebony-Vinyl/EAC-design-world#安装' },
    }
    const RECO_DESKTOP_MARK = 'M1.4 3.1h13.2a.7.7 0 01.7.7v6a.7.7 0 01-.7.7H1.4a.7.7 0 01-.7-.7v-6a.7.7 0 01.7-.7zM5.6 12h4.8v1.4H5.6z'
    const RECO_PACK_MARK = 'M8 1.2l6.3 3.2L8 7.6 1.7 4.4 8 1.2zM12.9 7.3l1.4.7L8 11.2 1.7 8l1.4-.7L8 9.8l4.9-2.5zM12.9 10.6l1.4.7L8 14.5 1.7 11.3l1.4-.7L8 13.1l4.9-2.5z'
    const RECO_DESIGN_MARK = 'M2.6 1.6h7.1l3.7 3.7v7.1a2 2 0 01-2 2H2.6a2 2 0 01-2-2V3.6a2 2 0 012-2zm.9 1.9v7.6h9V6.1h-2.5a1 1 0 01-1-1V3.5H3.5zm8.7 2.1h.6v-1.4l-.6-.6v2zM4.2 7.1h7.6a.7.7 0 010 1.4H4.2a.7.7 0 010-1.4zm0 3h5.2a.7.7 0 010 1.4H4.2a.7.7 0 010-1.4z'
    const RECO_EXT_MARK = 'M3.75 2A1.75 1.75 0 002 3.75v8.5C2 13.216 2.784 14 3.75 14h8.5A1.75 1.75 0 0014 12.25v-4.5a.75.75 0 00-1.5 0v4.5a.25.25 0 01-.25.25h-8.5a.25.25 0 01-.25-.25v-8.5a.25.25 0 01.25-.25h4.5a.75.75 0 000-1.5h-4.5zM9.5 2a.75.75 0 000 1.5h2.19L7.22 7.97a.75.75 0 101.06 1.06l4.47-4.47v2.19a.75.75 0 001.5 0v-4a.75.75 0 00-.75-.75h-4z'

    /** 2,034 — a star count is read, not computed, so it keeps its separators. */
    const grouped = value => String(Math.max(0, Math.round(Number(value) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

    /**
     * 0 → n in about a second, once per arrival.
     *
     * The page's whole argument is that these numbers are real and moving, and a
     * number that counts up reads as a live reading rather than a printed one.
     * Reduced motion skips straight to the value — the number is the point, the
     * motion is not.
     */
    function useCountUp(target, effects = false) {
      const [value, setValue] = useState(target ?? null)
      useEffect(() => {
        if (typeof target !== 'number') return
        const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches
        if (reduced || !effects) { setValue(target); return }
        const started = Date.now()
        let raf = 0
        const tick = () => {
          const progress = Math.min(1, (Date.now() - started) / 900)
          setValue(Math.round(target * (1 - Math.pow(1 - progress, 3))))
          if (progress < 1) raf = requestAnimationFrame(tick)
        }
        raf = requestAnimationFrame(tick)
        return () => cancelAnimationFrame(raf)
      }, [target, effects])
      return value
    }

    function RecoCard(props) {
      const { t, index, stat, mark, name, repo, badge, tagline, body, chips, repoUrl, extraUrl, extraLabel } = props
      const stars = stat !== null && typeof stat.stars === 'number' ? stat.stars : null
      const shown = useCountUp(stars, props.effects)
      const forks = stat !== null && typeof stat.forks === 'number' ? stat.forks : null
      const pushedAt = stat !== null && typeof stat.pushedAt === 'number' ? stat.pushedAt : null
      const stale = stat !== null && stat.stale === true
      // One fork is one fork; the label is the only place the page can tell.
      const forkLabel = forks === 1 ? t('picks.fork') : t('picks.forks')
      return h('article', { className: 'ofm_recocard', style: { '--i': String(index) } },
        h('div', { className: 'ofm_recotop' },
          h('span', { className: 'ofm_recomark', 'aria-hidden': 'true' }, h('svg', { viewBox: '0 0 16 16' }, h('path', { d: mark }))),
          h('div', { className: 'ofm_recoid' },
            h('span', { className: 'ofm_reconame' }, name),
            h('span', { className: 'ofm_recorepo' }, repo)),
          h('span', { className: 'ofm_recobadge' }, badge)),
        h('p', { className: 'ofm_recotagline' }, tagline),
        h('p', { className: 'ofm_recobody' }, body),
        h('div', { className: 'ofm_recochips' }, chips.map(chip => h('span', { key: chip, className: 'ofm_recochip' }, chip))),
        h('div', { className: 'ofm_recofoot' },
          h('div', { className: 'ofm_recofacts' },
            stars === null ? null : h('span', { className: 'ofm_recofact' },
              h('b', null, grouped(shown ?? stars)),
              h('span', null, t('picks.stars')),
              stale ? h('span', { className: 'ofm_reconote' }, t('picks.stale')) : null),
            forks === null ? null : h('span', { className: 'ofm_recofact' }, h('b', null, grouped(forks)), h('span', null, forkLabel)),
            pushedAt === null ? null : h('span', { className: 'ofm_recofact' }, h('b', null, ago(pushedAt, t.locale)), h('span', null, t('picks.updated')))),
          h('div', { className: 'ofm_recoacts' },
            h('a', { className: 'ofm_recogo', href: extraUrl, target: '_blank', rel: 'noreferrer noopener' },
              extraLabel,
              h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, h('path', { d: RECO_EXT_MARK }))),
            h('a', {
              className: 'ofm_recostar', href: repoUrl, target: '_blank', rel: 'noreferrer noopener',
              title: `${t('picks.starHint')} · ${repo}`,
            },
              h('span', { className: 'ofm_recostarring', 'aria-hidden': 'true' }),
              h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, h('path', { d: STAR_GLYPH })),
              t('picks.star')))))
    }

    function PicksPage(props) {
      const { t } = props
      const picks = useAsync(() => api('/picks'), [])
      const repos = picks.data?.repos ?? []
      const statOf = id => repos.find(row => row.id === id) ?? null
      // A cold read gives the host four seconds to reach GitHub, so a slow first
      // answer can land after the page is already on screen. One delayed re-read
      // fills the numbers in; the flag makes sure it is one, not a poll.
      const [retried, setRetried] = useState(false)
      const numbers = repos.some(row => typeof row.stars === 'number')
      useEffect(() => {
        if (retried || numbers || picks.status !== 'ready') return undefined
        const timer = setTimeout(() => { setRetried(true); picks.reload() }, 6000)
        return () => clearTimeout(timer)
      }, [retried, numbers, picks.status, picks.reload])
      // The project count and star total cover the same successfully read rows.
      const counted = repos.filter(row => Number.isFinite(row.stars))
      const total = counted.reduce((sum, row) => sum + row.stars, 0)
      return h('div', { className: 'ofm_page' },
        h('header', { className: 'ofm_hero ofm_glass' },
          h('span', { className: 'ofm_recoglow', 'aria-hidden': 'true' }),
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' },
              h('h2', null, t('picks.title')),
              h('p', { className: 'ofm_pagesub' }, t('picks.sub'))),
            h('div', { className: 'ofm_pills' },
              total > 0 ? h(Pill, { strong: true }, t('picks.totalStars').replace('{n}', grouped(total)).replace('{c}', grouped(counted.length))) : null,
              h(StarButton, { t })))),
        h('div', { className: 'ofm_recogrid' },
          h(RecoCard, {
            t, effects: props.effects, index: 0, stat: statOf('eac-desktop'), mark: RECO_DESKTOP_MARK,
            name: 'EAC-Desktop', repo: 'Ebony-Vinyl/EAC-Desktop',
            badge: t('picks.desktop.badge'),
            tagline: t('picks.desktop.tagline'),
            body: t('picks.desktop.body'),
            chips: [t('picks.desktop.tag1'), t('picks.desktop.tag2'), t('picks.desktop.tag3'), t('picks.desktop.tag4')],
            repoUrl: RECO_LINKS.desktop.repo, extraUrl: RECO_LINKS.desktop.extra, extraLabel: t('picks.getDesktop'),
          }),
          h(RecoCard, {
            t, effects: props.effects, index: 1, stat: statOf('eac-pack'), mark: RECO_PACK_MARK,
            name: 'EAC-Pack', repo: 'Ebony-Vinyl/EAC-Pack',
            badge: t('picks.pack.badge'),
            tagline: t('picks.pack.tagline'),
            body: t('picks.pack.body'),
            chips: [t('picks.pack.tag1'), t('picks.pack.tag2'), t('picks.pack.tag3'), t('picks.pack.tag4')],
            repoUrl: RECO_LINKS.pack.repo, extraUrl: RECO_LINKS.pack.extra, extraLabel: t('picks.getPack'),
          }),
          h(RecoCard, {
            t, effects: props.effects, index: 2, stat: statOf('eac-design-world'), mark: RECO_DESIGN_MARK,
            name: 'EAC-design-world', repo: 'Ebony-Vinyl/EAC-design-world',
            badge: t('picks.design.badge'),
            tagline: t('picks.design.tagline'),
            body: t('picks.design.body'),
            chips: [t('picks.design.tag1'), t('picks.design.tag2'), t('picks.design.tag3'), t('picks.design.tag4')],
            repoUrl: RECO_LINKS.designWorld.repo, extraUrl: RECO_LINKS.designWorld.extra, extraLabel: t('picks.getDesign'),
          })),
        picks.status === 'error' ? h('p', { className: 'ofm_reconote' }, t('picks.liveFailed')) : null,
        h('p', { className: 'ofm_reconote' }, t('picks.foot')))
    }

    // ── 反馈与许愿 ────────────────────────────────────────────────────────────
    /**
     * Sign in with GitHub, then file one problem report or feature wish.
     *
     * Sign-in is required rather than optional: an anonymous report cannot be
     * followed up when the fix lands, and there is no way to tell one person's
     * complaint from the same complaint arriving ten times.
     *
     * The token never reaches this page — every call goes through the host's
     * `/feedback/*` routes, which keep it in the settings file on this machine
     * and answer only `{signedIn, login}`. So even a script injected into the
     * page cannot steal a credential that submits as the user.
     */
    function FeedbackUnavailable({ t }) {
      return h('div', { className: 'ofm_page' },
        h(PageState, { kind: 'empty', title: t('fb.disabledTitle'), detail: t('fb.disabledHint') }))
    }

    function FeedbackPage(props) {
      const { t } = props
      const [auth, setAuth] = useState({ signedIn: false, login: '' })
      const [login, setLogin] = useState(undefined)
      const [kind, setKind] = useState('bug')
      const [title, setTitle] = useState('')
      const [detail, setDetail] = useState('')
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [status, setStatus] = useState('')
      const [sent, setSent] = useState('')
      // 轮询定时器与"还挂在页面上吗"的标记：设备码轮询会跨越多秒，页面切走
      // 之后 setState 属于泄漏的更新，清理函数必须把它们都停掉。
      const pollTimer = useRef(undefined)
      const live = useRef(true)
      useEffect(() => () => { live.current = false; clearTimeout(pollTimer.current) }, [])

      const readAuth = useCallback(async () => {
        try {
          const value = await api('/feedback')
          if (live.current) setAuth(value)
        } catch { /* 状态读取失败不该挡住表单；登录按钮会再报一次 */ }
      }, [])
      useEffect(() => { void readAuth() }, [readAuth])

      const signIn = async () => {
        if (busy) return
        setBusy('signin'); setError(''); setStatus('')
        try {
          const value = await post('/feedback/start', undefined, 30_000)
          if (!live.current) return
          setLogin(value)
          setStatus(t('fb.opened'))
          // 授权页在新标签打开：本页要保持可见，验证码还要照着输。
          try { window.open(value.verifyUrl, '_blank', 'noopener,noreferrer') } catch { /* 弹窗被拦，页面里还有链接 */ }
        } catch (reason) { if (live.current) setError(String(reason?.message ?? reason)) }
        finally { if (live.current) setBusy('') }
      }

      // 只在登录流程进行中轮询，成功后立刻停 —— 常驻轮询会让一台已经登录的机器
      // 每隔几秒向外部服务发一次毫无意义的请求。
      useEffect(() => {
        if (login === undefined) return undefined
        let cancelled = false
        const tick = async () => {
          try {
            const value = await post('/feedback/poll', { session: login.session }, 30_000)
            if (cancelled || !live.current) return
            if (value.status === 'ok') {
              setLogin(undefined); setAuth({ signedIn: true, login: value.login ?? '' })
              setStatus(t('fb.signedIn')); return
            }
            if (value.status === 'expired') { setLogin(undefined); setError(t('fb.expired')); return }
            if (value.status === 'denied') { setLogin(undefined); setError(t('fb.denied')); return }
            pollTimer.current = setTimeout(() => { void tick() }, 3000)
          } catch (reason) {
            if (cancelled || !live.current) return
            setLogin(undefined); setError(String(reason?.message ?? reason))
          }
        }
        pollTimer.current = setTimeout(() => { void tick() }, 3000)
        return () => { cancelled = true; clearTimeout(pollTimer.current) }
      }, [login, t])

      const signOut = async () => {
        setBusy('signout'); setError(''); setStatus('')
        try {
          const value = await post('/feedback/signout')
          if (live.current) { setAuth(value); setStatus(t('fb.signedOut')); setSent('') }
        } catch (reason) { if (live.current) setError(String(reason?.message ?? reason)) }
        finally { if (live.current) setBusy('') }
      }

      const submit = async () => {
        if (busy) return
        setBusy('submit'); setError(''); setStatus(''); setSent('')
        try {
          const result = await post('/feedback/submit', {
            kind, title, detail, platform: navigator.platform, page: 'feedback',
          }, 30_000)
          if (!live.current) return
          setTitle(''); setDetail(''); setSent(result.id)
          setStatus(t('fb.submitted'))
        } catch (reason) {
          if (!live.current) return
          // 401 是反馈令牌失效（收集端重启丢了内存会话，或到期），不是管理会话
          // 失效：留在本页、把登录态重置，正文留在输入框里，不必重打一遍。
          const stale = /登录已失效|sign-in has lapsed/.test(String(reason?.message ?? ''))
          if (stale) {
            setAuth({ signedIn: false, login: '' })
            setError(t('fb.stale'))
            return
          }
          setError(String(reason?.message ?? reason))
        }
        finally { if (live.current) setBusy('') }
      }

      const canSubmit = title.trim() !== '' && detail.trim() !== '' && busy === ''
      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('fb.title'), sub: t('fb.sub') },
          auth.signedIn
            ? h(Button, { onClick: () => void signOut(), disabled: busy !== '' },
              t('fb.signOut').replace('{login}', auth.login))
            : h(Button, { onClick: () => void signIn(), disabled: busy !== '' },
              t('fb.signIn'))),

        error !== '' ? h('div', { className: 'ofm_callout ofm_error' }, h('div', null, error)) : null,
        status !== '' ? h('div', { className: 'ofm_callout' }, h('div', null, status)) : null,

        login !== undefined ? h('div', { className: 'ofm_panel ofm_fbcode' },
          h('div', { className: 'ofm_fbcodeval' }, login.userCode),
          h('p', { className: 'ofm_note' }, t('fb.code')),
          h('a', { className: 'ofm_linkbtn', href: login.verifyUrl, target: '_blank', rel: 'noopener noreferrer' },
            t('fb.openVerify')),
          h('p', { className: 'ofm_note' }, t('fb.waiting'))) : null,

        !auth.signedIn && login === undefined ? h('div', { className: 'ofm_panel ofm_fbgate' },
          h('h3', null, t('fb.gateTitle')),
          h('p', { className: 'ofm_note' }, t('fb.gateBody')),
          h(Button, { onClick: () => void signIn(), disabled: busy !== '' }, t('fb.signIn'))) : null,

        auth.signedIn ? h(Section, { title: t('fb.title'), hint: t('fb.note') },
          h('div', { className: 'ofm_panel ofm_fbform' },
            h('div', { className: 'ofm_row ofm_fbsegments', role: 'group', 'aria-label': t('fb.title') },
              h('button', {
                type: 'button', className: 'ofm_fbseg', 'data-on': kind === 'bug' ? 'true' : 'false',
                'aria-pressed': kind === 'bug' ? 'true' : 'false', disabled: busy !== '',
                onClick: () => setKind('bug'),
              }, t('fb.kind.bug')),
              h('button', {
                type: 'button', className: 'ofm_fbseg', 'data-on': kind === 'wish' ? 'true' : 'false',
                'aria-pressed': kind === 'wish' ? 'true' : 'false', disabled: busy !== '',
                onClick: () => setKind('wish'),
              }, t('fb.kind.wish'))),
            h('label', { className: 'ofm_fbfield' },
              h('span', null, t('fb.titleField')),
              h('input', {
                className: 'ofm_input', value: title, maxLength: 120, disabled: busy !== '',
                placeholder: t(kind === 'bug' ? 'fb.titlePlaceholderBug' : 'fb.titlePlaceholderWish'),
                onChange: event => setTitle(event.target.value),
              })),
            h('label', { className: 'ofm_fbfield' },
              h('span', null, t('fb.detailField')),
              h('textarea', {
                className: 'ofm_input ofm_fbtext', rows: 9, value: detail, maxLength: 8000, disabled: busy !== '',
                placeholder: t(kind === 'bug' ? 'fb.detailPlaceholderBug' : 'fb.detailPlaceholderWish'),
                onChange: event => setDetail(event.target.value),
              })),
            h('div', { className: 'ofm_row ofm_fbfoot' },
              h(Pill, null, `${t('fb.version')} v${props.version ?? ''}`),
              h('span', { className: 'ofm_note' }, `${detail.length} / 8000`)),
            sent !== '' ? h('p', { className: 'ofm_fbreceipt', role: 'status' },
              t('fb.sent').replace('{id}', sent)) : null,
            h('div', { className: 'ofm_row' },
              h(Button, { onClick: () => void submit(), disabled: !canSubmit },
                busy === 'submit' ? '…' : t('fb.submit'))))) : null)
    }

    // ── EAC router ────────────────────────────────────────────────────────
    // Real channel logos carried over from the upstream Channel Pack client (see
    // vendor/channel-pack/NOTICE.md) — the same artwork users know from those
    // products, embedded so no network fetch is involved. Channels without an
    // entry fall back to their two-letter tile.

    /** The plugin's own brand mark (user-supplied artwork, 128px JPEG). */

    /**
     * The current account channels enabled by OFM. Identity is static (it is
     * the product, not a reading), so the grid renders instantly and only the
     * *state* comes from the pack over RPC. `accent` drives each card's stripe
     * and logo tile; `login` picks the flow the card offers.
     */
    const CHANNEL_PROVIDERS = [
      { id: 'lobsterai', name: 'LobsterAI', org: '有道', accent: '#FF6A00', note: '龙虾 · 每日签到积分', login: 'browser' },
      { id: 'qoder', name: 'Qoder', org: '阿里系', accent: '#615CED', note: '每日 100 Credits，加密推理端点', login: 'browser' },
      { id: 'qodercn', name: 'Qoder 中国版', org: '阿里系', accent: '#7A6CF0', note: '中国版端点与模型池', login: 'browser' },
      { id: 'trae', name: 'TRAE', org: '字节', accent: '#00BFA6', note: '手机号登录', login: 'browser' },
      { id: 'cline', name: 'Cline', org: 'Cline', accent: '#5B5BD6', note: 'Cline 账号免费额度', login: 'browser' },
      { id: 'loomy', name: 'Loomy', org: '讯飞', accent: '#2F6BFF', note: '微信扫码，或短信验证码备用', login: 'browser+sms' },
      { id: 'raccoon', name: 'Raccoon', org: '商汤', accent: '#00A6A6', note: '手机号登录', login: 'browser' },
      { id: 'minimax', name: 'MiniMax Code', org: 'MiniMax', accent: '#E4007F', note: '设备码 + PKCE，每日签到', login: 'browser' },
      { id: 'zcode', name: 'ZCode', org: '智谱', accent: '#3B6EF6', note: '浏览器登录（需本机可开浏览器）', login: 'browser' },
      { id: 'gemini', name: 'Gemini', org: 'Google Code Assist', accent: '#4285F4', note: '本地回调 OAuth 免费线', login: 'browser' },
    ]

    // Keep the shared provider records unchanged; translate only their display copy.
    function channelDisplay(channel, t) {
      switch (channel.id) {
        case 'lobsterai': return { ...channel, org: t('chan.org.youdao'), note: t('chan.note.lobsterai') }
        case 'qoder': return { ...channel, org: t('chan.org.alibaba'), note: t('chan.note.qoder') }
        case 'qodercn': return { ...channel, name: t('chan.name.qodercn'), org: t('chan.org.alibaba'), note: t('chan.note.qodercn') }
        case 'trae': return { ...channel, org: t('chan.org.bytedance'), note: t('chan.note.trae') }
        case 'cline': return { ...channel, note: t('chan.note.cline') }
        case 'loomy': return { ...channel, org: t('chan.org.iflytek'), note: t('chan.note.loomy') }
        case 'raccoon': return { ...channel, org: t('chan.org.sensetime'), note: t('chan.note.raccoon') }
        case 'minimax': return { ...channel, note: t('chan.note.minimax') }
        case 'zcode': return { ...channel, org: t('chan.org.zhipu'), note: t('chan.note.zcode') }
        case 'gemini': return { ...channel, note: t('chan.note.gemini') }
        default: return channel
      }
    }

    /** 与现有 RPC 的能力对应：余额、每日领取及独立签到状态分别判断。 */
    const CHANNEL_CREDITS = {
      lobsterai: { claim: true },
      qoder: { claim: true },
      qodercn: { claim: true },
      trae: { claim: true },
      cline: { unit: 'dollars' },
      loomy: { claim: true },
      raccoon: {},
      minimax: { claim: true, status: true },
      zcode: { claim: true, unit: 'tokens' },
      gemini: { unit: 'quota', quota: true },
    }

    // The connection service owns admission for the channel pack RPC.
    const CHANNEL_CONNECTION_CHANGED = 'CHANNEL_CONNECTION_CHANGED'

    function sameChannelTransport(left, right) {
      return left === right || (left !== null && right !== null
        && typeof left === 'object' && typeof right === 'object'
        && left.connection === right.connection && left.call === right.call)
    }

    function channelTransport(rpc) {
      return typeof rpc?.transport === 'function' ? rpc.transport() : rpc
    }

    function useChannelRpc(ctx) {
      const ctxRef = useRef(ctx)
      ctxRef.current = ctx
      const readTransport = useCallback(() => {
        const current = ctxRef.current
        let connection
        try { connection = current?.connection } catch { /* service not provided yet */ }
        if (connection === undefined || connection === null) {
          try { connection = current?.get?.('connection') } catch { /* service not provided yet */ }
        }
        try {
          const call = connection?.rpc?.call
          return typeof call === 'function' ? { connection, call } : null
        } catch { return null }
      }, [])
      const [transport, setTransport] = useState(readTransport)
      useEffect(() => {
        let alive = true
        const check = () => {
          if (!alive) return
          const next = readTransport()
          setTransport(previous => sameChannelTransport(previous, next) ? previous : next)
        }
        check()
        const timer = setInterval(check, 500)
        return () => { alive = false; clearInterval(timer) }
      }, [readTransport])
      // Context wrappers do not invalidate readers; actual transport replacement does.
      const rpc = useCallback(async (method, payload, timeoutMs = 60_000, expectedTransport) => {
        const latest = readTransport()
        const checkTransport = (actual = expectedTransport && readTransport()) => {
          if (expectedTransport && !sameChannelTransport(expectedTransport, actual)) throw new Error(CHANNEL_CONNECTION_CHANGED)
        }
        checkTransport(latest)
        if (latest === null) throw new Error('no-connection')
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        let result
        try {
          result = await latest.call.call(latest.connection.rpc, '/api', 'channel-pack', { method, payload }, controller.signal)
        } catch (error) {
          checkTransport()
          throw error
        } finally { clearTimeout(timer) }
        checkTransport()
        if (result?.ok === true) return result.value
        if (result?.ok === false) throw Object.assign(new Error(result.error?.message ?? result.error?.code ?? 'rpc-failed'),
          { status: result.error?.status, code: result.error?.code })
        return result
      }, [readTransport, transport])
      rpc.transport = readTransport
      return { available: transport !== null, rpc }
    }

    const ZCODE_PROVIDER_KEY = 'ofm:zcode:login-provider'
    function closeLoginPopup(popup) {
      try { if (popup && !popup.closed) popup.close() } catch { /* best effort */ }
    }

    /** Human text for a millisecond timestamp, or the long-lived marker. */
    function expiryText(entry, t) {
      if (!Number.isFinite(entry?.expiresAt) || entry.expiresAt <= 0) return t('chan.expires.never')
      return ago(entry.expiresAt, t.locale)
    }

    function ChannelCard(props) {
      const { channel, status, rpc, t, onError, onChanged, compact = false, pending = false, connectionDetail } = props
      const display = channelDisplay(channel, t)
      const [open, setOpen] = useState(connectionDetail && status?.accounts?.total > 0 ? 'accounts' : null)
      const [accounts, setAccounts] = useState(undefined)
      const [models, setModels] = useState(undefined)
      const [accountError, setAccountError] = useState(null)
      const [accountReading, setAccountReading] = useState(false)
      const [modelError, setModelError] = useState(null)
      const accountDenied = connectionDenied(accountError)
      const accountLocked = Boolean(connectionDetail) && (accounts === undefined || accountDenied)
      const accountRequest = useRef(0)
      const [credits, setCredits] = useState(undefined)
      // 实时积分：每个账号的剩余余额（credits.balances），卡片汇总 + 账号行
      // 逐条展示；随账号列表与领积分动作刷新，另有一个慢轮询兜底。
      const [balances, setBalances] = useState(undefined)
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState('')
      const [login, setLogin] = useState(null)
      const loginHeading = useRef(null), loginTrigger = useRef(null), returnFromLogin = useRef(false)
      const [manualUrl, setManualUrl] = useState('')
      const [manualBusy, setManualBusy] = useState(false)
      const [manualError, setManualError] = useState('')
      const [modelCatalog, setModelCatalog] = useState(undefined)
      const modelBatchPending = useRef(false)
      const modelRequest = useRef(null)
      if (modelRequest.current?.provider !== channel.id || modelRequest.current?.rpc !== rpc) {
        modelRequest.current = { provider: channel.id, rpc, generation: 0 }
      }
      // These dates also cover an older backend without catalog provenance.
      // They are collection dates, never the time a panel was opened/refreshed.
      const snapshotDate = modelCatalog?.provider === channel.id && modelCatalog.value?.source === 'static-snapshot'
        ? modelCatalog.value.snapshotDate
        : ({ qoder: '2026-09-21', qodercn: '2026-09-27' })[channel.id]
      const [balanceError, setBalanceError] = useState('')
      const [balanceLoading, setBalanceLoading] = useState(false)
      const balancePending = useRef(null)
      const balanceGeneration = useRef(0)
      const claimPending = useRef(false)
      const creditCapability = CHANNEL_CREDITS[channel.id]
      const [zcodeProvider, setZcodeProvider] = useState(() => {
        try { return window.localStorage?.getItem(ZCODE_PROVIDER_KEY) === 'zai' ? 'zai' : 'bigmodel' } catch { return 'bigmodel' }
      })
      const loginAttempt = useRef(null)
      const chooseZcodeProvider = value => {
        if (value !== 'bigmodel' && value !== 'zai') return
        setZcodeProvider(value)
        try { window.localStorage?.setItem(ZCODE_PROVIDER_KEY, value) } catch { /* preference still applies this session */ }
      }
      const balanceLabel = creditCapability?.unit === 'tokens' ? t('chan.credits.tokens')
        : creditCapability?.unit === 'dollars' ? t('chan.credits.dollars')
          : creditCapability?.quota ? t('chan.credits.quota') : t('chan.credits.left')

      const accountsCount = status?.accounts?.total ?? 0
      const enabledCount = status?.accounts?.enabled ?? 0
      const modelsTotal = status?.models?.total ?? 0
      const modelsOff = status?.models?.disabled ?? 0
      const connected = status?.closed !== true && enabledCount > 0
      const chanState = status?.closed === true ? 'off' : connected ? 'on' : 'idle'
      const stateText = pending ? t('chan.state.loading') : status?.closed === true ? t('chan.state.closed')
        : connected ? t('chan.state.on') : status?.accounts?.pending > 0 ? t('connect.pending') : t('chan.state.off')

      const loadAccounts = useCallback(async () => {
        const request = ++accountRequest.current
        const current = () => request === accountRequest.current && rpc?.isCurrent?.() !== false
        if (connectionDetail) setAccountReading(true)
        setAccountError(previous => connectionDenied(previous) ? previous : null)
        try {
          const value = await rpc('account.list', { provider: channel.id })
          if (!current()) return
          if (connectionDetail && !Array.isArray(value?.accounts)) throw new Error('CHANNEL_SNAPSHOT_INVALID')
          setAccounts(value?.accounts ?? [])
          setAccountError(null)
        } catch (error) {
          if (!current() || error?.message === CHANNEL_CONNECTION_CHANGED) return
          if (connectionDetail) {
            if (connectionDenied(error)) {
              setAccounts(undefined)
            }
            // A retry cannot restore access until the host accepts the read.
            setAccountError(previous => connectionDenied(previous) && !connectionDenied(error) ? previous : error)
          } else { setAccounts([]); onError(channel, error) }
        } finally {
          if (connectionDetail && current()) setAccountReading(false)
        }
      }, [rpc, channel.id, onError, connectionDetail])
      const loadModels = useCallback(async () => {
        const owner = modelRequest.current
        if (!owner || owner.provider !== channel.id || owner.rpc !== rpc) return
        const generation = ++owner.generation
        const current = () => modelRequest.current === owner && owner.generation === generation && rpc?.isCurrent?.() !== false
        setModelError(null)
        try {
          const value = await rpc('model.list', { provider: channel.id })
          if (!current()) return
          setModels(value?.models ?? [])
          setModelCatalog({ provider: channel.id, value: value?.catalog })
        } catch (error) {
          if (!current() || error?.message === CHANNEL_CONNECTION_CHANGED) return
          if (connectionDetail) {
            if (connectionDenied(error)) {
              setModels(undefined); setModelCatalog(undefined)
            }
            setModelError(error)
          } else { setModels([]); onError(channel, error) }
        }
      }, [rpc, channel.id, onError, connectionDetail])
      const loadCredits = useCallback(async () => {
        if (!CHANNEL_CREDITS[channel.id]?.status) return
        try {
          const value = await rpc('credits.status', { provider: channel.id })
          setCredits(value?.accounts ?? [])
        } catch { setCredits([]) }
      }, [rpc, channel.id])
      const loadBalances = useCallback((afterWrite = false) => {
        if (!CHANNEL_CREDITS[channel.id] || !rpc) return Promise.resolve()
        const pending = balancePending.current
        if (!afterWrite && pending?.provider === channel.id && pending.rpc === rpc) return pending.promise
        const generation = ++balanceGeneration.current
        const request = { provider: channel.id, rpc }
        balancePending.current = request
        setBalanceLoading(true); setBalanceError('')
        request.promise = (async () => {
          try {
            const value = await rpc('credits.balances', { provider: channel.id, ...afterWrite ? { force: true } : {} }, 90_000)
            if (generation === balanceGeneration.current) setBalances(value?.accounts ?? [])
          } catch (error) {
            if (generation === balanceGeneration.current) {
              setBalances([])
              setBalanceError(String(error?.message ?? error))
            }
          } finally {
            if (generation === balanceGeneration.current) setBalanceLoading(false)
            if (balancePending.current === request) balancePending.current = null
          }
        })()
        return request.promise
      }, [rpc, channel.id])
      useEffect(() => {
        setBalances(undefined); setBalanceError('')
        void loadBalances()
        return () => { balanceGeneration.current++; balancePending.current = null }
      }, [loadBalances])
      // A slow heartbeat keeps the numbers honest while the page sits open:
      // balances move whenever a model is used elsewhere, and a stale credit
      // count reads as "I have more quota than I do".
      useEffect(() => {
        if (!rpc || !CHANNEL_CREDITS[channel.id]) return undefined
        const timer = setInterval(() => { void loadBalances() }, 90_000)
        return () => clearInterval(timer)
      }, [rpc, channel.id, loadBalances])
      const balanceOf = accountId => {
        const row = (balances ?? []).find(entry => entry.accountId === accountId)
        return row?.balance === null || row?.balance === undefined ? null : row.balance
      }
      const balancesTotal = (balances ?? []).reduce((sum, row) => sum + (Number.isFinite(row.balance?.total) ? row.balance.total : 0), 0)
      const balancesKnown = (balances ?? []).some(row => Number.isFinite(row.balance?.total))
      const balanceFailures = (balances ?? []).filter(row => row.error || !Number.isFinite(row.balance?.total)).length

      // Refetch what is on screen whenever the pack reports a change for this
      // channel: an account added in another tab, a completed background login,
      // a claim that moved the numbers.
      useEffect(() => {
        if (!rpc) return
        const onEvent = () => {
          if (open === 'accounts') { void loadAccounts(); void loadCredits() }
          if (open === 'models') void loadModels()
          void loadBalances()
        }
        window.addEventListener('ofm:channels', onEvent)
        return () => window.removeEventListener('ofm:channels', onEvent)
      }, [rpc, open, loadAccounts, loadModels, loadCredits, loadBalances])
      useEffect(() => {
        if (connectionDetail && rpc) { void loadAccounts(); void loadCredits() }
        return () => { accountRequest.current++ }
      }, [rpc, connectionDetail, loadAccounts, loadCredits])
      useEffect(() => {
        const owner = modelRequest.current ??= { provider: channel.id, rpc, generation: 0 }
        return () => { if (modelRequest.current === owner) modelRequest.current = null }
      }, [channel.id, rpc])

      const toggle = async fold => {
        if (open === fold) { setOpen(null); return }
        setOpen(fold)
        if (fold === 'accounts') { setAccounts(undefined); await loadAccounts(); void loadCredits(); void loadBalances() }
        if (fold === 'models') { setModels(undefined); await loadModels() }
      }

      // The pack's login is two-phase: `account.create` returns the URL to open
      // *immediately* (a popup opened after a 30-second await is blocked), then
      // the browser flow finishes in the background and `login.poll` sees the
      // credential appear. The placeholder account is real from the first
      // moment, so the card can poll against it.
      useEffect(() => {
        if (loginAttempt.current?.cancelled) {
          loginAttempt.current = null
          setBusy(value => value === 'add' ? '' : value)
        }
        return () => {
          const attempt = loginAttempt.current
          if (attempt) { attempt.cancelled = true; closeLoginPopup(attempt.popup) }
        }
      }, [channel.id])
      useEffect(() => {
        const attempt = loginAttempt.current
        if (!attempt || sameChannelTransport(attempt.transport, channelTransport(rpc))) return
        attempt.cancelled = true
        closeLoginPopup(attempt.popup)
        loginAttempt.current = null
        setBusy(value => value === 'add' ? '' : value)
      }, [rpc])
      const startLogin = async () => {
        if (loginAttempt.current && !loginAttempt.current.cancelled) return
        const attempt = { popup: null, cancelled: false, transport: channelTransport(rpc) }
        const current = () => !attempt.cancelled && sameChannelTransport(attempt.transport, channelTransport(rpc))
        loginAttempt.current = attempt
        setBusy('add'); setNotice('')
        // Reserve inside the click; a delayed RPC would lose transient activation.
        try {
          attempt.popup = window.open('about:blank', '_blank')
          if (attempt.popup) attempt.popup.opener = null
        } catch { closeLoginPopup(attempt.popup); attempt.popup = null }
        try {
          const value = await rpc('account.create', {
            provider: channel.id,
            ...channel.id === 'zcode' ? { zcodeProvider } : {},
          }, 90_000)
          if (!current()) { attempt.cancelled = true; closeLoginPopup(attempt.popup); return }
          const accountId = value?.accountId
          const url = value?.loginUrl
          if (typeof accountId !== 'string' || accountId === '') throw new Error('bad-answer')
          if (typeof url === 'string' && url !== '') {
            const target = new URL(url)
            if (url.length > 2048 || !['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('bad-login-url')
            let opened = false
            try {
              if (attempt.popup && !attempt.popup.closed) {
                attempt.popup.location.replace(url)
                opened = true
                attempt.popup = null
              }
            } catch { /* the host can open it instead */ }
            closeLoginPopup(attempt.popup); attempt.popup = null
            if (!opened) {
              try { opened = (await post('/open-external', { url }, 15_000))?.opened === true } catch { /* manual link remains available */ }
            }
            if (!current()) { attempt.cancelled = true; return }
            if (!opened) {
              try { window.open(url, '_blank', 'noopener') } catch { /* the modal offers the link too */ }
            }
          } else { closeLoginPopup(attempt.popup); attempt.popup = null }
          setLogin({ accountId, url: typeof url === 'string' ? url : '', startedAt: Date.now() })
          setOpen('accounts')
        } catch (error) {
          closeLoginPopup(attempt.popup)
          if (current()) onError(channel, error)
        } finally {
          if (loginAttempt.current === attempt && !attempt.cancelled) {
            loginAttempt.current = null
            setBusy('')
          }
        }
      }

      const launchLogin = event => {
        loginTrigger.current = event?.currentTarget
        return startLogin()
      }
      useEffect(() => {
        if (!connectionDetail) return
        if (login) {
          returnFromLogin.current = true
          loginHeading.current?.focus()
        } else if (returnFromLogin.current) {
          returnFromLogin.current = false
          loginTrigger.current?.focus()
        }
      }, [connectionDetail, Boolean(login)])

      const submitManualCallback = async () => {
        if (channel.id !== 'gemini' || !rpc || login === null || manualUrl.trim() === '' || manualPending.current) return
        const owner = manualOwner.current
        const request = {}
        manualPending.current = request
        const current = () => manualOwner.current === owner && manualPending.current === request
        setManualBusy(true); setManualError('')
        try {
          await rpc('account.completeLogin', { accountId: login.accountId, url: manualUrl.trim() })
          if (current()) setManualUrl('')
        } catch (error) {
          if (current()) setManualError(String(error?.message ?? error))
        } finally { if (current()) { manualPending.current = null; setManualBusy(false) } }
      }
      const manualOwner = useRef(null)
      const manualPending = useRef(null)
      useEffect(() => {
        manualOwner.current = {}
        manualPending.current = null
        setManualUrl(''); setManualError(''); setManualBusy(false)
        return () => { manualOwner.current = null; manualPending.current = null }
      }, [login?.accountId, rpc])
      const cancelLogin = () => {
        const accountId = login?.accountId
        manualOwner.current = null; manualPending.current = null
        setManualUrl(''); setLogin(null)
        if (rpc && channel.id === 'gemini' && accountId) void rpc('account.delete', { accountId }).catch(() => {})
      }

      // Poll the placeholder until its credential lands. Ten minutes matches the
      // window the pack keeps a pending login link alive for.
      useEffect(() => {
        if (login === null) return undefined
        let alive = true
        const timer = setInterval(async () => {
          if (Date.now() - login.startedAt > 10 * 60_000) {
            if (alive) { setLogin(null); setNotice(t('chan.login.expired')) }
            return
          }
          try {
            const value = await rpc('login.poll', { accountId: login.accountId, provider: channel.id })
            if (!alive) return
            if (value?.done === true) {
              setLogin(null)
              if (value.success === false) {
                setNotice(t('chan.login.failed').replace('{reason}', value.error ?? '未知原因'))
              } else {
                setNotice(t('chan.login.done').replace('{login}', value.login ?? ''))
                onChanged()
                void loadAccounts()
                void loadCredits()
                void loadBalances(true)
              }
            } else if (typeof value?.error === 'string' && value.error !== '') {
              setLogin(null)
              setNotice(t('chan.login.failed').replace('{reason}', value.error))
            }
          } catch { /* the link may still complete; keep polling */ }
        }, 3000)
        return () => { alive = false; clearInterval(timer) }
      }, [login, rpc, channel.id, t, onChanged, loadAccounts, loadCredits, loadBalances])

      const accountAction = async (key, accountId, fn) => {
        setBusy(key); setNotice('')
        try { await fn() } catch (error) { onError(channel, error) } finally { setBusy('') }
      }

      const setAllModels = async disabled => {
        if (busy !== '' || modelBatchPending.current || !rpc || !models?.length) return
        modelBatchPending.current = true
        try {
          await accountAction(disabled ? 'models:hide' : 'models:show', '', async () => {
            await rpc('model.setAllDisabled', { provider: channel.id, disabled })
            await loadModels()
            onChanged()
          })
        } finally { modelBatchPending.current = false }
      }

      const removeAccount = async accountId => {
        const entry = (accounts ?? []).find(row => row.id === accountId)
        if (typeof window !== 'undefined' && typeof window.confirm === 'function'
          && !window.confirm(t('chan.confirm.delete').replace('{name}', entry?.nickname ?? accountId))) return
        await accountAction('del:' + accountId, accountId, async () => {
          await rpc('account.delete', { accountId })
          onChanged(); await loadAccounts(); void loadBalances(true)
        })
      }

      const claim = async () => {
        if (!creditCapability?.claim || busy !== '' || claimPending.current) return
        claimPending.current = true
        setBusy('claim'); setNotice('')
        try {
          const value = await rpc('credits.claimAll', { provider: channel.id }, 180_000)
          const summary = value?.summary ?? value
          const claimed = Number(summary?.claimed ?? 0)
          const already = Number(summary?.alreadyClaimed ?? 0)
          const credit = Number(summary?.totalCredit ?? 0)
          const failed = (value?.results ?? []).filter(row => row.outcome?.kind === 'failed')
          const successText = t('chan.claim.result').replace('{count}', String(claimed)).replace('{credit}', String(credit))
          const failureText = t('chan.claim.failed').replace('{reason}', failed.map(row => row.outcome.message).join('；'))
          setNotice([claimed > 0 && successText, already > 0 && t('chan.claim.already').replace('{count}', String(already)),
            failed.length > 0 && failureText].filter(Boolean).join(' ') || t('chan.claim.none'))
          void loadCredits(); void loadBalances(true)
        } catch (error) { onError(channel, error) } finally { claimPending.current = false; setBusy('') }
      }

      const creditFor = accountId => (credits ?? []).find(row => row.accountId === accountId)?.status ?? null
      const [expanded, setExpanded] = useState(false)
      const [fullBalances, setFullBalances] = useState(() => {
        try { return window.localStorage?.getItem('ofm.credits.full') === 'true' } catch { return false }
      })
      const toggleFullBalances = () => {
        const next = !fullBalances
        setFullBalances(next)
        try { window.localStorage?.setItem('ofm.credits.full', String(next)) } catch { /* keep the preference for this card */ }
        window.dispatchEvent?.(new Event('ofm:credits-display'))
      }
      useEffect(() => {
        const sync = () => {
          try { setFullBalances(window.localStorage?.getItem('ofm.credits.full') === 'true') } catch { /* retain the active choice */ }
        }
        window.addEventListener('ofm:credits-display', sync)
        window.addEventListener('storage', sync)
        return () => { window.removeEventListener('ofm:credits-display', sync); window.removeEventListener('storage', sync) }
      }, [])

      const readIssue = (error, retry, reading) => {
        const issue = connectionIssue(t, error)
        return h(InlineNotice, { title: issue.title, detail: issue.detail, icon: issue.kind === 'permission' ? 'lock' : 'alert', tone: 'err', role: 'alert',
          action: h(AtlasButton, { onClick: retry, busy: reading, disabled: !rpc }, t('retry')) })
      }

      const facts = h(Fragment, null,
        compact ? h('p', { className: 'ofm_note' }, display.org, ' · ', channel.id) : null,
        h('p', { className: 'ofm_note' }, display.note),
        snapshotDate ? h('p', { className: 'ofm_note', 'data-model-catalog': 'static-snapshot' },
          t('chan.model.snapshot').replace('{date}', snapshotDate)) : null,
        h('div', { className: 'ofm_chanmeta' },
          h('span', null, `${t('chan.meta.accounts')} `, h('b', null, status ? `${enabledCount}/${accountsCount}` : t('atlas.unknown'))),
          h('span', null, `${t('chan.meta.models')} `, h('b', null, modelsTotal === 0 ? '—' : `${modelsTotal - modelsOff}/${modelsTotal}`)),
          creditCapability && !accountDenied ? h('span', { className: 'ofm_credittotal' },
            `${balanceLabel} `,
            h('b', null, balanceLoading ? '…' : balancesKnown
              ? creditCapability.quota ? t('chan.credits.loaded').replace('{count}', String((balances ?? []).filter(row => Number.isFinite(row.balance?.total)).length)) : balanceText(balancesTotal, creditCapability, t.locale, fullBalances)
              : balances === undefined ? '…' : '—')) : null,
          creditCapability && !creditCapability.quota && creditCapability.unit !== 'dollars' ? h('button', {
            type: 'button', className: 'ofm_minibtn', disabled: busy !== '', 'aria-pressed': fullBalances, onClick: toggleFullBalances,
          }, t('chan.credits.full')) : null))
      const card = h('article', {
        className: `ofm_chan ${compact ? 'compact' : 'ofm_glass'}${status?.closed === true ? ' off' : ''}`,
        'data-state': chanState,
        'data-channel': channel.id,
        style: { '--chan-accent': channel.accent },
      },
        connectionDetail ? null : h('div', { className: 'ofm_chanhead' },
          h('span', { className: 'ofm_chanlogo', 'aria-hidden': 'true' },
            display.name.slice(0, 2).toUpperCase()),
          h('span', { className: 'ofm_chanid' },
            h('b', null, display.name),
            compact ? null : h('span', null, display.org)),
          h('span', { className: 'ofm_chanstate' },
            h('span', { className: `ofm_dot ${connected ? 'ok' : status?.closed === true ? 'err' : ''}` }),
            stateText)),
        compact ? h('div', { className: 'ofm_directoryactions' },
          h('button', {
            type: 'button', className: `ofm_btn ${accountsCount > 0 || expanded ? 'ghost' : 'primary'}`,
            disabled: !rpc || busy !== '', 'aria-expanded': expanded,
            'aria-controls': `ofm-channel-${channel.id}`,
            onClick: () => {
              if (expanded) { setExpanded(false); return }
              setExpanded(true)
              if (accountsCount > 0) { if (open !== 'accounts') void toggle('accounts') }
              else void startLogin()
            },
          }, expanded ? t('chan.collapse') : accountsCount > 0 ? t('chan.manage') : t('chan.connect'))) : null,
        compact ? h('details', { className: 'ofm_channelinfo' },
          h('summary', null, t('chan.details')),
          h('div', { className: 'ofm_channelinfofacts' }, facts)) : facts,
        !compact || expanded ? h('div', {
          className: compact ? 'ofm_directorydetail' : undefined, id: `ofm-channel-${channel.id}`,
        },
        h('div', { className: 'ofm_chanacts' },
          channel.id === 'zcode' ? h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('chan.zcode.provider') },
            h('button', {
              type: 'button', disabled: busy !== '' || !rpc,
              'aria-pressed': zcodeProvider === 'bigmodel',
              onClick: () => chooseZcodeProvider('bigmodel'),
            }, t('chan.zcode.bigmodel')),
            h('button', {
              type: 'button', disabled: busy !== '' || !rpc,
              'aria-pressed': zcodeProvider === 'zai',
              onClick: () => chooseZcodeProvider('zai'),
            }, t('chan.zcode.zai'))) : null,
          h('button', { type: 'button', className: 'ofm_btn', disabled: busy !== '' || !rpc || accountLocked, 'aria-busy': busy === 'add' ? 'true' : undefined, onClick: launchLogin }, busy === 'add' ? '…' : t('chan.act.add')),
          accountsCount > 0 ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc || accountLocked, 'aria-busy': busy === 'refreshAll' ? 'true' : undefined,
            onClick: () => accountAction('refreshAll', '', async () => {
              for (const row of accounts ?? await rpc('account.list', { provider: channel.id }).then(v => v?.accounts ?? [])) {
                try { await rpc('account.refresh', { accountId: row.id }, 90_000) } catch (error) { onError(channel, error) }
              }
              onChanged(); await loadAccounts(); void loadBalances(true)
            }),
          }, busy === 'refreshAll' ? '…' : t('chan.act.refresh')) : null,
          creditCapability ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: balanceLoading || busy !== '' || !rpc || accountLocked,
            'aria-busy': balanceLoading ? 'true' : undefined, onClick: () => void loadBalances(true),
          }, balanceLoading ? t('chan.credits.loading') : t('chan.credits.refresh')) : null,
          creditCapability?.claim ? h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc || accountLocked, 'aria-busy': busy === 'claim' ? 'true' : undefined,
            onClick: claim,
          }, busy === 'claim' ? '…' : t('chan.act.claim')) : null,
          h('button', { type: 'button', className: 'ofm_foldtoggle', disabled: !rpc, 'data-open': open === 'accounts' ? 'true' : 'false', onClick: () => void toggle('accounts') },
            h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' }, h('path', { d: 'M3 1.5l6 4.5-6 4.5z' })),
            t('chan.fold.accounts'), accounts === undefined ? null : ` (${accounts.length})`),
          h('button', { type: 'button', className: 'ofm_foldtoggle', disabled: !rpc, 'data-open': open === 'models' ? 'true' : 'false', onClick: () => void toggle('models') },
            h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' }, h('path', { d: 'M3 1.5l6 4.5-6 4.5z' })),
            t('chan.fold.models'), models === undefined ? null : ` (${models.length})`)),
        notice !== '' && !accountDenied ? h('p', { className: 'ofm_note' }, notice) : null,
        accountDenied ? null : balanceError !== '' ? h('p', { className: 'ofm_balanceerror', role: 'alert' },
          t('chan.credits.failed').replace('{reason}', balanceError))
          : balanceFailures > 0 ? h('p', { className: 'ofm_balanceerror', role: 'status' },
            t('chan.credits.partial').replace('{count}', String(balanceFailures))) : null,
        accountError ? readIssue(accountError, loadAccounts, accountReading) : null,
        open === 'accounts' ? h('div', { className: 'ofm_chanfold' },
          accounts === undefined ? accountError ? null : h('div', { className: 'ofm_skel', 'aria-label': t('loading'), 'aria-busy': 'true', style: { minHeight: 44 } })
            : accounts.length === 0 ? h('p', { className: 'ofm_note' }, t('chan.noAccount'))
              : h('div', { className: 'ofm_acctlist' }, accounts.map((row, index) => {
                const credit = creditFor(row.id)
                const pending = row.refreshable !== true && !Number.isFinite(row.expiresAt)
                // 账号顺序就是自动选号与限流换号的候选优先级（见 account-pool.ts 的
                // reorderAccounts）。面板给一对上/下按钮把这件事暴露出来：后端
                // account.reorder 早就实现了，只是一直没有入口。
                const moveAccount = to => accountAction(`move:${row.id}`, row.id, async () => {
                  const ids = accounts.map(account => account.id)
                  const from = ids.indexOf(row.id)
                  if (from < 0 || to < 0 || to >= ids.length || to === from) return
                  ids.splice(to, 0, ids.splice(from, 1)[0])
                  await rpc('account.reorder', { provider: channel.id, orderedIds: ids })
                  onChanged()
                  await loadAccounts()
                })
                return h('div', { className: 'ofm_acct' + (pending ? ' pending' : ''), key: row.id },
                  h('span', { className: 'ofm_acctname', title: row.nickname ?? row.id }, row.nickname ?? row.id),
                  h('span', { className: 'ofm_acctmeta' }, row.enabled === false ? t('chan.disabled') : t('chan.enabled'), ' · ', expiryText(row, t)),
                  credit?.todayCheckedIn === true && Number.isFinite(credit.todayCredit) ? h('span', { className: 'ofm_creditbadge' },
                    t('chan.credit.today').replace('{credit}', String(credit.todayCredit))) : null,
                  (() => {
                    const balance = balanceOf(row.id)
                    if (!creditCapability) return null
                    if (balanceLoading) return h('span', { className: 'ofm_note' }, t('chan.credits.loading'))
                    const result = (balances ?? []).find(entry => entry.accountId === row.id)
                    if (balance === null || !Number.isFinite(balance.total)) return h('span', { className: 'ofm_balanceerror' },
                      balanceError ? t('chan.credits.failed').replace('{reason}', balanceError)
                        : result?.error || t('chan.credits.unavailable'))
                    const reading = creditCapability.quota
                      ? (balance.packages ?? []).map(pkg => `${pkg.name} ${pkg.remaining}%`).join(' · ') || '—'
                      : balanceText(balance.total, creditCapability, t.locale, fullBalances)
                    return h('span', { className: 'ofm_creditbadge strong', title: balanceLabel },
                      `${balanceLabel} ${reading}`)
                  })(),
                  h('span', { className: 'ofm_acctacts' },
                    index > 0 ? h('button', {
                      type: 'button', className: 'ofm_minibtn',
                      disabled: busy !== '' || !rpc, title: t('chan.act.moveUpHint'),
                      'aria-label': t('chan.act.moveUpHint'),
                      onClick: () => void moveAccount(index - 1),
                    }, t('chan.act.moveUp')) : null,
                    index < accounts.length - 1 ? h('button', {
                      type: 'button', className: 'ofm_minibtn',
                      disabled: busy !== '' || !rpc, title: t('chan.act.moveDownHint'),
                      'aria-label': t('chan.act.moveDownHint'),
                      onClick: () => void moveAccount(index + 1),
                    }, t('chan.act.moveDown')) : null,
                    h('button', {
                      type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                      onClick: () => accountAction('test:' + row.id, row.id, async () => {
                        const value = await rpc('account.test', { accountId: row.id }, 90_000)
                        // The probe reports its own outcome inside the RPC value.
                        setNotice(value?.ok === false
                          ? t('chan.test.failed').replace('{reason}', value?.error ?? value?.message ?? '')
                          : t('chan.test.ok').replace('{ms}', String(value?.ms ?? value?.latencyMs ?? '—')))
                      }),
                    }, t('chan.act.test')),
                    h('button', {
                      type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                      onClick: () => accountAction('refresh:' + row.id, row.id, async () => {
                        await rpc('account.refresh', { accountId: row.id }, 90_000)
                        onChanged(); await loadAccounts(); void loadBalances(true)
                      }),
                    }, t('chan.act.refresh')),
                    h('button', {
                      type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                      onClick: () => accountAction('toggle:' + row.id, row.id, async () => {
                        await rpc('account.update', { accountId: row.id, patch: { enabled: row.enabled === false } })
                        onChanged(); await loadAccounts()
                      }),
                    }, row.enabled === false ? t('chan.act.enable') : t('chan.act.disable')),
                    h('button', {
                      type: 'button', className: 'ofm_minibtn danger', disabled: busy !== '' || !rpc,
                      onClick: () => void removeAccount(row.id),
                    }, t('chan.act.delete'))))
              }))) : null,
        open === 'models' ? h('div', { className: 'ofm_chanfold' },
          snapshotDate ? h('p', { className: 'ofm_note', role: 'status' }, t('chan.model.refreshUnavailable')) : null,
          modelError ? readIssue(modelError, loadModels) : null,
          models === undefined ? modelError ? null : h('div', { className: 'ofm_skel', 'aria-label': t('loading'), 'aria-busy': 'true', style: { minHeight: 44 } })
            : models.length === 0 ? h('p', { className: 'ofm_note' }, '—')
              : h(Fragment, null,
                h('div', { className: 'ofm_row' },
                  h('span', { className: 'ofm_note' }, t('chan.model.enabledCount')
                    .replace('{enabled}', String(models.filter(model => model.disabled !== true).length))
                    .replace('{total}', String(models.length))),
                  h('button', {
                    type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc,
                    title: t('chan.model.allScope'), 'aria-busy': busy === 'models:show' ? 'true' : undefined,
                    onClick: () => void setAllModels(false),
                  }, t('chan.model.enableAll')),
                  h('button', {
                    type: 'button', className: 'ofm_btn ghost', disabled: busy !== '' || !rpc,
                    title: t('chan.model.allScope'), 'aria-busy': busy === 'models:hide' ? 'true' : undefined,
                    onClick: () => void setAllModels(true),
                  }, t('chan.model.disableAll'))),
                h('div', { className: 'ofm_modellist' }, models.map(model => h('div', {
                className: 'ofm_modelrow' + (model.disabled === true ? ' off' : ''),
                key: model.id,
              },
                h('span', { className: 'ofm_id', title: model.id }, snapshotDate
                  ? t('chan.model.snapshotPrice').replace('{name}', model.name ?? model.id)
                  : model.name ?? model.id),
                model.isFree === true && !snapshotDate ? h('span', { className: 'ofm_tagpill free' }, t('chan.model.free')) : null,
                model.dead === true ? h('span', { className: 'ofm_tagpill dead' }, t('chan.model.dead')) : null,
                model.disabled === true ? h('span', { className: 'ofm_tagpill' }, t('chan.model.hidden')) : null,
                h('button', {
                  type: 'button', className: 'ofm_minibtn', disabled: busy !== '' || !rpc,
                  onClick: () => accountAction('model:' + model.id, '', async () => {
                    if (model.dead === true) await rpc('model.clearDead', { provider: channel.id, modelId: model.id })
                    else await rpc('model.setDisabled', { provider: channel.id, modelId: model.id, disabled: model.disabled !== true })
                    await loadModels(); onChanged()
                  }),
                }, model.dead === true ? t('chan.model.restore') : model.disabled === true ? t('chan.model.on') : t('chan.model.off'))))))) : null) : null)

      const loginTitle = t('chan.login.title').replace('{name}', display.name)
      const loginBody = login && h('div', { className: connectionDetail ? 'ofm_connectlist' : 'ofm_modalbody ofm_loginbody' },
            h('div', { className: 'ofm_loginstep' }, h('b', null, '1'), h('span', null, t('chan.login.step1'))),
            h('div', { className: 'ofm_loginstep' }, h('b', null, '2'), h('span', null, t('chan.login.step2'))),
            channel.id === 'gemini' ? h('div', { style: { display: 'grid', gap: 8, margin: '4px 0 10px' } },
              h('p', { className: 'ofm_note' }, t('chan.login.manualHint')),
              h('input', {
                className: 'ofm_input',
                type: 'password', autoComplete: 'off', maxLength: 16384,
                'aria-label': t('chan.login.manualSubmit'),
                value: manualUrl,
                placeholder: 'http://localhost:42749/oauth-callback?code=...&state=...',
                spellCheck: false,
                onChange: e => setManualUrl(e.target.value),
              }),
              h('button', {
                type: 'button', className: 'ofm_btn ghost',
                disabled: manualBusy || manualUrl.trim() === '',
                'aria-busy': manualBusy ? 'true' : undefined,
                onClick: () => void submitManualCallback(),
              }, manualBusy ? '…' : t('chan.login.manualSubmit')),
              manualError === '' ? null : h('p', { className: 'ofm_note', role: 'alert' }, manualError),
            ) : null,
            login.url === '' ? null : h('code', { className: 'ofm_mono', style: { wordBreak: 'break-all', whiteSpace: 'pre-wrap' } }, login.url),
            h('p', { className: 'ofm_note ofm_scanline', role: 'status' }, t('chan.login.waiting')))
      const loginActions = login && h('div', { className: connectionDetail ? 'ofm_row' : 'ofm_modalfoot' },
            login.url === '' ? null : h('a', { className: 'ofm_btn primary', href: login.url, target: '_blank', rel: 'noreferrer noopener' }, t('chan.login.open')),
            h('button', { type: 'button', className: 'ofm_btn ghost', onClick: cancelLogin }, t('chan.login.cancel')))
      return h(Fragment, null,
        connectionDetail && login ? h('section', { className: 'ofm_connectgroup', 'aria-label': loginTitle,
          onKeyDown: event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.stopPropagation()
            event.preventDefault()
            cancelLogin()
          },
        }, h('h3', { tabIndex: -1, ref: loginHeading }, loginTitle), loginBody, loginActions) : null,
        card, !connectionDetail && login ? h('div', { className: 'ofm_scrim' },
          h('div', { className: 'ofm_modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': loginTitle },
            h('div', { className: 'ofm_modalhead' }, loginTitle), loginBody, loginActions)) : null)
    }

    const CHANNEL_BACKUP_MAX_BYTES = 8 * 1024 * 1024

    function ChannelBackupTools({ t, rpc, enabled, onChanged }) {
      const [busy, setBusy] = useState('')
      const [notice, setNotice] = useState(null)
      const input = useRef(null)
      const pending = useRef(null)
      const downloads = useRef(new Map())
      useEffect(() => {
        setBusy(''); setNotice(null)
        return () => {
          if (pending.current) pending.current.cancelled = true
          pending.current = null
          for (const [url, timer] of downloads.current) { clearTimeout(timer); URL.revokeObjectURL(url) }
          downloads.current.clear()
        }
      }, [rpc])
      // Guard before React's next render as well as while buttons are disabled.
      // Payloads stay local to the operation; only fixed copy and counts reach UI.
      const run = async (kind, action) => {
        if (!enabled || !rpc || pending.current) return
        const request = { transport: channelTransport(rpc), cancelled: false }
        const current = () => pending.current === request && !request.cancelled
          && sameChannelTransport(request.transport, channelTransport(rpc))
        pending.current = request
        setBusy(kind); setNotice(null)
        const report = (key, values = {}, error = false) => {
          if (current()) setNotice({ key, values, error })
        }
        try { await action({ current, report, transport: request.transport }) }
        catch (error) {
          const issues = { 'backup-recovery-needed': 'chan.backup.recovery', 'backup-busy': 'chan.backup.busy',
            'backup-write-failed': 'chan.backup.preserved', 'backup-unlinked-credential': 'chan.backup.unlinked' }
          report(issues[error?.code] ?? `chan.backup.${kind}Failed`, {}, true)
        }
        finally {
          if (pending.current === request) {
            pending.current = null
            if (!request.cancelled) setBusy('')
          }
        }
      }
      const exportFile = () => run('export', async ({ current, report }) => {
        const value = await rpc('backup.export', {})
        if (!current()) return
        if (!value?.payload || typeof value.payload !== 'object') throw new Error('invalid-backup-response')
        const blob = new Blob([JSON.stringify(value.payload, null, 2)], { type: 'application/json' })
        if (blob.size > CHANNEL_BACKUP_MAX_BYTES) { report('chan.backup.tooBig', {}, true); return }
        const url = URL.createObjectURL(blob)
        try {
          const link = document.createElement('a')
          link.href = url
          link.download = `ofm-channels-${new Date().toISOString().slice(0, 10)}.json`
          link.click()
          const timer = setTimeout(() => { URL.revokeObjectURL(url); downloads.current.delete(url) }, 60_000)
          downloads.current.set(url, timer)
        } catch (error) { URL.revokeObjectURL(url); throw error }
        report('chan.backup.exported', { warnings: Array.isArray(value.warnings) ? value.warnings.length : 0 })
      })
      const importFile = event => {
        const selected = event.target.files?.[0]
        event.target.value = ''
        if (!selected) return
        return run('import', async ({ current, report, transport }) => {
          if (selected.size > CHANNEL_BACKUP_MAX_BYTES) { report('chan.backup.tooBig', {}, true); return }
          let payload
          try { payload = JSON.parse(await selected.text()) }
          catch { report('chan.backup.invalidJson', {}, true); return }
          const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
          if (!object(payload) || typeof payload.format !== 'string' || !/^[a-z][a-z0-9-]*\/backup$/i.test(payload.format)
            || payload.version !== 1 || typeof payload.exportedAt !== 'string' || !Array.isArray(payload.accounts)
            || !object(payload.credentials) || !object(payload.disabledModels)) {
            report('chan.backup.importFailed', {}, true); return
          }
          const ids = new Set()
          const invalid = payload.accounts.findIndex(row => {
            if (!object(row) || ![row.id, row.provider, row.credentialRef].every(value => typeof value === 'string' && value.trim())
              || ids.has(row.id) || row.expiresAt != null && !Number.isFinite(row.expiresAt)
              || ['enabled', 'refreshable'].some(key => row[key] !== undefined && typeof row[key] !== 'boolean')) return true
            ids.add(row.id)
            return false
          })
          if (invalid >= 0) { report('chan.backup.invalidAccount', { line: invalid + 1 }, true); return }
          if (!current() || !window.confirm(t('chan.backup.confirm'))) return
          const capabilities = await rpc('backup.status', {}, 30_000, transport)
          if (!current()) return
          if (capabilities?.atomicImport !== true) { report('chan.backup.oldHost', {}, true); return }
          const value = await rpc('backup.import', { payload }, 60_000, transport)
          if (!current()) return
          const count = value => Number.isInteger(value) && value >= 0 ? value : 0
          report('chan.backup.imported', {
            accounts: count(value?.accountsImported), credentials: count(value?.credentialsImported),
            expired: count(value?.expiredAccounts), missing: count(value?.missingCredentials),
            skipped: Array.isArray(value?.skipped) ? value.skipped.length : 0,
          })
          onChanged()
        })
      }
      const message = notice ? Object.entries(notice.values).reduce((text, [key, value]) => text.replace(`{${key}}`, String(value)), t(notice.key)) : ''
      const warning = notice?.key === 'chan.backup.exported' && notice.values.warnings > 0
        ? t('chan.backup.exportWarnings').replace('{count}', String(notice.values.warnings))
        : notice?.key === 'chan.backup.imported' && (notice.values.expired + notice.values.missing + notice.values.skipped) > 0
          ? Object.entries(notice.values).reduce((text, [key, value]) => text.replace(`{${key}}`, String(value)), t('chan.backup.importWarnings')) : ''
      return h('section', { 'aria-label': t('chan.backup.title') },
        h('h2', null, t('chan.backup.title')),
        h('div', { className: 'ofm_row' },
          h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: !enabled || busy !== '',
            'aria-busy': busy === 'export' ? 'true' : undefined, 'aria-describedby': 'ofm-channel-backup-note', onClick: exportFile,
          }, t('chan.backup.export')),
          h('button', {
            type: 'button', className: 'ofm_btn ghost', disabled: !enabled || busy !== '',
            'aria-busy': busy === 'import' ? 'true' : undefined, 'aria-describedby': 'ofm-channel-backup-note',
            onClick: () => { if (enabled && !pending.current) input.current?.click() },
          }, t('chan.backup.import')),
          h('input', { ref: input, type: 'file', hidden: true, disabled: !enabled || busy !== '', accept: '.json,application/json', onChange: importFile })),
        h('p', { className: 'ofm_note', id: 'ofm-channel-backup-note' }, t('chan.backup.note')),
        notice ? h('p', { className: 'ofm_note', role: notice.error ? 'alert' : 'status' }, message, warning ? ` ${warning}` : '') : null)
    }

    function ChannelCheckin({ t, rpc, disabled }) {
      const read = async (payload = {}, timeout = 30_000) => {
        const value = await rpc('usage.autoCheckin', payload, timeout)
        if (typeof value?.autoCheckin?.enabled !== 'boolean') throw new Error('CHECKIN_SNAPSHOT_INVALID')
        return value.autoCheckin
      }
      const auto = useAsync(async () => ({ rpc, value: await read() }), [rpc], true)
      const [write, setWrite] = useState(null)
      const pending = useRef(null)
      useEffect(() => {
        setWrite(null)
        return () => { pending.current = null }
      }, [rpc])
      const save = async enabled => {
        if (pending.current || disabled) return
        const transport = channelTransport(rpc)
        const request = { enabled }
        pending.current = request
        setWrite(request)
        const current = () => pending.current === request && sameChannelTransport(transport, channelTransport(rpc))
        try {
          const result = await read({ enabled }, 60_000)
          if (result.enabled !== enabled) throw new Error('CHECKIN_WRITE_UNCONFIRMED')
          if (current()) { auto.patch(() => ({ rpc, value: result })); setWrite(null) }
        } catch (error) { if (current()) setWrite({ enabled, error }) }
        finally { if (pending.current === request) pending.current = null }
      }
      const data = auto.data?.rpc === rpc ? auto.data.value : undefined
      const busy = write !== null && !write.error
      const reading = auto.status === 'loading'
      const readIssue = connectionIssue(t, { status: auto.httpStatus }, t('connect.readCheckinError'))
      const writeIssue = connectionIssue(t, write?.error, t('connect.writeCheckinError'))
      return h('section', { className: 'ofm_connectgroup', 'aria-label': t('chan.auto.title') },
        h('h2', null, t('chan.auto.title')),
        h('div', { className: 'ofm_row', 'aria-busy': busy || reading || undefined },
          h(Switch, { checked: data?.enabled === true, label: t('chan.auto.title'), hideLabel: true, disabled: disabled || !data || reading || busy || Boolean(write?.error),
            onChange: () => void save(!data.enabled) }),
          busy || reading ? h('span', { role: 'status', className: 'ofm_note' }, t(busy ? 'atlas.saving' : 'loading'))
            : data ? h(Badge, { tone: data.ranToday ? 'ok' : undefined }, data.running === true ? t('chan.auto.running')
              : data.ranToday === true ? t('chan.auto.ran') : t('chan.auto.off')) : null),
        auto.status === 'error' ? h(InlineNotice, { ...readIssue, icon: 'alert', tone: 'err', role: 'alert',
          action: h(AtlasButton, { onClick: auto.reload, disabled }, t('connect.retryRead')) }) : null,
        write?.error ? h(InlineNotice, { ...writeIssue, icon: 'alert', tone: 'err', role: 'alert',
          action: h(AtlasButton, { onClick: () => void save(write.enabled), disabled }, t('connect.retryWrite')) }) : null,
        typeof data?.lastResult === 'string' && data.lastResult ? h('p', { className: 'ofm_note' }, t('chan.auto.last').replace('{result}', data.lastResult.slice(0, 120))) : null)
    }

    function ChannelsPage(props) {
      const { t, ctx, summary, motion, scrollContainer, disconnected, onSessionExpired } = props
      const { available, rpc } = useChannelRpc(ctx)
      const [query, setQuery] = useState('')
      const [filter, setFilter] = useState('')
      const control = useConnectionSelection(scrollContainer)
      const [snapshot, setSnapshot] = useState(null)
      const liveTransport = channelTransport(rpc)
      const currentSnapshot = snapshot && sameChannelTransport(snapshot.transport, liveTransport)
      const readable = snapshot && (!liveTransport || currentSnapshot)
      const verifiedTransport = snapshot?.transport
      const scopedRpc = useMemo(() => {
        const call = (method, payload, timeout) => rpc(method, payload, timeout, verifiedTransport)
        call.transport = rpc.transport
        call.isCurrent = () => sameChannelTransport(verifiedTransport, channelTransport(rpc))
        return call
      }, [rpc, verifiedTransport])
      // A channel RPC that answers 401 means the host session itself is gone.
      // Escalate once per mounted page so status, accounts, models, credits,
      // backup and check-in all reach the same recovery screen instead of
      // leaving a local "could not read" notice behind.
      const sessionEscalated = useRef(false)
      const guardSession = useCallback(error => {
        if (error?.status !== 401 || sessionEscalated.current) return error
        if (typeof rpc?.isCurrent === 'function' && rpc.isCurrent() === false) return error
        sessionEscalated.current = true
        onSessionExpired?.(401)
        return error
      }, [rpc, onSessionExpired])
      const guardedRpc = useMemo(() => {
        const call = (method, payload, timeout) => scopedRpc(method, payload, timeout).catch(error => { throw guardSession(error) })
        call.transport = scopedRpc.transport
        call.isCurrent = scopedRpc.isCurrent
        return call
      }, [scopedRpc, guardSession])
      const statuses = readable ? snapshot.statuses : undefined
      const syncedAt = readable ? snapshot.syncedAt : 0
      const [error, setError] = useState(null)
      const pack = props.data?.channels ?? summary?.channels ?? { state: 'pending', error: '' }
      // A channel-pack reply determines readiness after the initial summary.
      const [ready, setReady] = useState(pack.state === 'ready')

      const statusGeneration = useRef(0)
      const statusRetry = useRef(null)
      const statusRequest = useRef(0)
      const statusApplied = useRef(0)
      const loadStatus = useCallback(async (attempt = 0, generation = statusGeneration.current) => {
        if (attempt === 0) { clearTimeout(statusRetry.current); statusRetry.current = null }
        if (!available || disconnected) return
        const request = ++statusRequest.current
        const transport = channelTransport(rpc)
        const current = () => generation === statusGeneration.current && request >= statusApplied.current
          && sameChannelTransport(transport, channelTransport(rpc))
        try {
          const value = await rpc('provider.status', { providers: CHANNEL_PROVIDERS.map(row => row.id) }, 60_000, transport)
          if (!current()) return
          if (!value?.statuses || typeof value.statuses !== 'object') throw new Error('CHANNEL_SNAPSHOT_INVALID')
          const gemini = value.statuses.gemini
          if (gemini?.accounts?.enabled > 0 && gemini.accounts.pending === undefined) {
            try {
              const result = await rpc('account.list', { provider: 'gemini' }, 30_000, transport)
              if (!Array.isArray(result?.accounts)) throw new Error('CHANNEL_SNAPSHOT_INVALID')
              const enabled = result.accounts.filter(account => account.enabled !== false && account.source && account.source !== 'missing').length
              value.statuses.gemini = { ...gemini, accounts: { ...gemini.accounts, enabled, pending: Math.max(0, gemini.accounts.enabled - enabled) } }
            } catch (reason) {
              if (connectionDenied(reason)) throw reason
              delete value.statuses.gemini
            }
            if (!current()) return
          }
          statusApplied.current = request
          setSnapshot(previous => {
            const owner = sameChannelTransport(previous?.transport, transport) ? previous : null
            return { statuses: value.statuses, syncedAt: Date.now(), transport: owner?.transport ?? transport, revision: owner?.revision ?? request }
          })
          setReady(true)
          setError(null)
        } catch (err) {
          if (!current()) return
          // The pack imports asynchronously on a cold start; retry a bounded
          // few times before believing the failure and surfacing the reason.
          guardSession(err)
          const denied = connectionDenied(err)
          if (!denied && statusApplied.current === 0 && pack.state !== 'ready' && attempt < 4) {
            clearTimeout(statusRetry.current)
            statusRetry.current = setTimeout(() => { if (current()) void loadStatus(attempt + 1, generation) }, 4000)
            return
          }
          statusApplied.current = request
          if (denied) setSnapshot(null)
          setError(previous => !denied && connectionDenied(previous) ? previous : err)
        }
      }, [available, rpc, disconnected, guardSession, pack.state])

      useEffect(() => {
        void loadStatus()
        return () => { statusGeneration.current++; clearTimeout(statusRetry.current); statusRetry.current = null }
      }, [loadStatus])
      // A second poll loop, slow: the pack pushes nothing for accounts changed
      // in another window, and a stale count on this page is the kind of quiet
      // wrongness that reads as a bug. Local actions refresh immediately.
      useEffect(() => {
        if (!available) return undefined
        const timer = setInterval(() => { void loadStatus() }, 45_000)
        return () => clearInterval(timer)
      }, [available, loadStatus])

      const onChanged = useCallback(() => {
        void loadStatus()
        try { window.dispatchEvent(new CustomEvent('ofm:channels')) } catch { /* no window */ }
      }, [loadStatus])

      const onError = useCallback((channel, err) => {
        if (err?.message === CHANNEL_CONNECTION_CHANGED) return
        const reason = String(err?.message ?? err)
        showToast({ title: t('chan.error').replace('{reason}', reason).slice(0, 120), body: channelDisplay(channel, t).name, tone: 'warn' })
      }, [t])

      const stateOf = channel => !statuses?.[channel.id] ? 'unknown' : statuses[channel.id].closed === true ? 'closed'
        : statuses[channel.id].accounts?.enabled > 0 ? 'connected' : statuses[channel.id].accounts?.pending > 0 ? 'pending' : 'disconnected'
      const stateLabel = { connected: t('chan.state.on'), pending: t('connect.pending'), disconnected: t('chan.state.off'),
        closed: t('chan.state.closed'), unknown: t('atlas.unknown') }
      const connected = CHANNEL_PROVIDERS.filter(row => stateOf(row) === 'connected').length
      const needle = query.trim().toLowerCase()
      const rows = CHANNEL_PROVIDERS.filter(channel => {
        const display = channelDisplay(channel, t)
        return (filter === '' || stateOf(channel) === filter)
          && (needle === '' || `${channel.id} ${channel.name} ${channel.org} ${display.name} ${display.org}`.toLowerCase().includes(needle))
      })
        .sort((left, right) => Number(stateOf(right) === 'connected') - Number(stateOf(left) === 'connected'))
      const failed = !ready && pack.state === 'failed'
      const denied = connectionDenied(error)
      const reachable = available && Boolean(liveTransport) && !disconnected
      const online = reachable && !denied
      const writable = online && Boolean(currentSnapshot)
      const selected = rows.find(channel => channel.id === control.selection)
      const issue = connectionIssue(t, error)
      const retry = h(AtlasButton, { variant: 'secondary', onClick: () => void loadStatus(), disabled: !reachable }, t('retry'))
      const loading = !statuses && online && !failed && !error
      const resultState = failed ? h(PageState, { kind: 'error', compact: true, title: t('chan.pack.failed').replace('{reason}', t('atlas.unknown')), detail: t('chan.pack.hint'), action: retry })
        : error ? h(PageState, { ...issue, compact: true, action: retry })
          : !available ? h(PageState, { kind: 'permission', compact: true, title: t('chan.rpc.unavailable') })
            : loading ? h(DirectoryLoading, { title: t('chan.state.loading') })
              : rows.length === 0 ? h(PageState, { kind: 'empty', compact: true, title: t('chan.filterEmpty'),
                action: h(AtlasButton, { onClick: () => { setFilter(''); setQuery('') } }, t('ext.clearSearch')) }) : null

      const toolbar = h(Fragment, null,
        h('div', { className: 'ofm_directorytools' },
          h('label', null, t('chan.search'),
            h('input', {
              className: 'ofm_atlascontrol', type: 'search', value: query,
              onChange: event => setQuery(event.target.value),
            })),
          h('label', null, t('chan.filterStatus'),
            h('select', { className: 'ofm_atlascontrol', value: filter, onChange: event => setFilter(event.target.value) },
              h('option', { value: '' }, t('chan.filterAll')),
              Object.entries(stateLabel).map(([id, label]) => h('option', { key: id, value: id }, label))))),
        h('div', { className: 'ofm_directorycount', role: 'status' },
          t('chan.showing').replace('{shown}', String(rows.length)).replace('{total}', String(CHANNEL_PROVIDERS.length)),
          statuses ? ` · ${connected} ${stateLabel.connected}` : '', syncedAt && (!online || error) ? ` · ${connectionTime(syncedAt, t)}` : ''))
      const tools = h(Fragment, null, writable ? h(ChannelCheckin, { t, rpc: guardedRpc }) : null,
        h('div', { className: 'ofm_connectgroup' }, h(ChannelBackupTools, { key: snapshot?.revision, t, rpc: guardedRpc, enabled: writable, onChanged })))
      return h('div', { className: 'ofm_page ofm_connectpage' },
        h(PageHeader, { title: t('chan.title'), description: t('chan.sub') }),
        scrollContainer ? h(ConnectionList, { t, motion, control, toolbar, tools, title: selected ? channelDisplay(selected, t).name : '',
          detail: selected && !denied ? readable ? h(ChannelCard, { key: selected.id + ':' + snapshot.revision,
            channel: selected, status: statuses?.[selected.id], rpc: writable ? guardedRpc : null,
            t, onError, onChanged, connectionDetail: true })
            : h(PageState, { ...error ? issue : { kind: 'loading', title: t('chan.state.loading') },
              compact: true, action: error ? retry : null }) : null,
        }, resultState, !loading && rows.map(channel => {
          const display = channelDisplay(channel, t)
          const count = statuses?.[channel.id]?.accounts?.total
          return h(ConnectionRow, { key: channel.id, id: channel.id, title: display.name,
            subtitle: Number.isInteger(count) ? display.org + ' · ' + t('chan.meta.accounts') + ' ' + count : display.org,
            status: stateLabel[stateOf(channel)], selected: control.selection === channel.id, onSelect: control.choose })
        }))
          : h(Fragment, null, toolbar, resultState, h('div', { className: 'ofm_directory' }, !loading && rows.map(channel => h(ChannelCard, {
            key: channel.id + ':' + (readable ? snapshot.revision : ''), channel, t, status: statuses?.[channel.id],
            rpc: writable ? guardedRpc : null,
            onError, onChanged, compact: true, pending: online && !statuses && !error,
          }))), tools))
    }

    // ── 数据看板 / 运行日志 / 网关设置 ────────────────────────────────────────
    // The channel pack supplies both the aggregate ledger and recent requests.
    const LEDGER_EMPTY = () => ({ requests: 0, reportedRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, errors: 0 })

    /** Weighted merge of tree rows: averages are re-weighted by request count
     *  so a cross-day or cross-account merge never pretends a heavy day and a
     *  light day average to their mean. */
    function mergeLedgerRows(rows) {
      const out = LEDGER_EMPTY()
      let ttftSum = 0; let ttftN = 0; let tpsSum = 0; let tpsN = 0
      for (const row of rows) {
        out.requests += row.requests ?? 0
        out.reportedRequests += row.reportedRequests ?? 0
        out.inputTokens += row.inputTokens ?? 0
        out.outputTokens += row.outputTokens ?? 0
        out.cacheReadTokens += row.cacheReadTokens ?? 0
        out.cacheWriteTokens += row.cacheWriteTokens ?? 0
        out.reasoningTokens += row.reasoningTokens ?? 0
        out.errors += row.errors ?? 0
        if (Number.isFinite(row.avgTtftMs) && (row.requests ?? 0) > 0) { ttftSum += row.avgTtftMs * row.requests; ttftN += row.requests }
        if (Number.isFinite(row.avgTps) && (row.requests ?? 0) > 0) { tpsSum += row.avgTps * row.requests; tpsN += row.requests }
      }
      out.avgTtftMs = ttftN > 0 ? Math.round(ttftSum / ttftN) : null
      out.avgTps = tpsN > 0 ? Math.round((tpsSum / tpsN) * 10) / 10 : null
      return out
    }

    /** Flatten the channel→provider→account tree into account rows. */
    function ledgerAccountRows(channels) {
      const rows = []
      for (const ch of channels ?? []) {
        for (const provider of ch.providers ?? []) {
          for (const account of provider.accounts ?? []) {
            rows.push({ channel: ch.channel, provider: provider.provider, accountId: account.accountId, ...mergeLedgerRows([account.totals ?? {}]), models: account.models ?? [] })
          }
        }
      }
      return rows
    }

    /** Aggregate the same tree into per-model rows (across accounts). */
    function ledgerModelRows(channels) {
      const map = new Map()
      for (const ch of channels ?? []) {
        for (const provider of ch.providers ?? []) {
          for (const account of provider.accounts ?? []) {
            for (const model of account.models ?? []) {
              const key = model.model
              const row = map.get(key) ?? { model: key, providers: new Set(), rows: [] }
              row.providers.add(provider.provider)
              row.rows.push(model)
              map.set(key, row)
            }
          }
        }
      }
      return [...map.values()].map(row => ({ model: row.model, providers: [...row.providers], ...mergeLedgerRows(row.rows) }))
    }

    /** Flatten history days into one merged tree (the 全部历史 view). */
    function mergedHistoryChannels(days) {
      const map = new Map()
      for (const day of days ?? []) {
        for (const ch of day.channels ?? []) {
          const slot = map.get(ch.channel) ?? { channel: ch.channel, providers: [] }
          for (const provider of ch.providers ?? []) {
            let pslot = slot.providers.find(row => row.provider === provider.provider)
            if (pslot === undefined) { pslot = { provider: provider.provider, accounts: [] }; slot.providers.push(pslot) }
            for (const account of provider.accounts ?? []) {
              let aslot = pslot.accounts.find(row => row.accountId === account.accountId)
              if (aslot === undefined) { aslot = { accountId: account.accountId, models: [] }; pslot.accounts.push(aslot) }
              aslot.models.push(...(account.models ?? []))
            }
          }
          map.set(ch.channel, slot)
        }
      }
      // Re-aggregate the piled-up model lists into proper totals per account.
      for (const ch of map.values()) {
        for (const provider of ch.providers) {
          for (const account of provider.accounts) {
            const byModel = new Map()
            for (const model of account.models) {
              const row = byModel.get(model.model) ?? { model: model.model, rows: [] }
              row.rows.push(model); byModel.set(model.model, row)
            }
            account.models = [...byModel.values()].map(row => ({ model: row.model, ...mergeLedgerRows(row.rows) }))
            account.totals = mergeLedgerRows(account.models)
          }
        }
      }
      return [...map.values()]
    }

    function todayKey(now = new Date()) {
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    }

    const fmtInt = value => Number.isFinite(value) ? value.toLocaleString() : '—'
    const fmtPct = (part, whole) => whole > 0 ? `${Math.round(100 * part / whole)}%` : '—'
    const fmtMs = value => Number.isFinite(value) && value > 0 ? `${value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`}` : '—'
    const fmtTps = value => Number.isFinite(value) && value > 0 ? `${value.toFixed(1)} tok/s` : '—'

    function useLedger(props) {
      const { available, rpc } = useChannelRpc(props.ctx)
      const [state, setState] = useState({ status: 'loading', history: [], snapshot: null })
      const load = useCallback(async () => {
        if (!available) { setState(current => ({ ...current, status: 'unavailable' })); return }
        try {
          const [ledger, history] = await Promise.all([
            rpc('usage.tokenLedger', { limit: 400 }, 60_000),
            rpc('usage.tokenLedgerHistory', { sinceDays: 90 }, 60_000),
          ])
          setState({ status: 'ready', snapshot: ledger?.snapshot ?? null, history: history?.history ?? [], totals: history?.totals ?? null })
          return true
        } catch { setState(current => ({ ...current, status: 'error' })); return false }
      }, [available, rpc])
      useEffect(() => { void load() }, [load])
      return { ...state, reload: load }
    }

    /** KPI cards: one reading per card, exactly like the gateway consoles. */
    function KpiCard(props) {
      const { label, value, sub, tone } = props
      return h('div', { className: `ofm_kpi ofm_glass${tone ? ` ${tone}` : ''}` },
        h('span', { className: 'ofm_kpilabel' }, label),
        h('b', { className: 'ofm_kpivalue' }, value),
        sub === undefined ? null : h('span', { className: 'ofm_kpisub' }, sub))
    }

    function LedgerPage(props) {
      const { t, stats, navigate } = props
      const ledger = useLedger(props)
      const [scope, setScope] = useState('today')
      const loaded = ledger.status === 'ready'
      // 今日 = the pack's live snapshot (its in-memory day tree); 全部 = the
      // persisted day aggregation, merged back into one tree. The grand
      // cumulative number always reads the history total — even on 今日 —
      // because "累计" that resets at midnight is a lie.
      const channels = scope === 'today'
        ? (ledger.snapshot?.channels ?? [])
        : mergedHistoryChannels(ledger.history)
      const totals = scope === 'today'
        ? mergeLedgerRows([ledger.snapshot?.totals ?? {}])
        : mergeLedgerRows((ledger.history ?? []).map(day => day.totals ?? {}))
      const cumulative = ledger.totals ?? ledger.snapshot?.totals ?? {}
      const accounts = ledgerAccountRows(channels)
      const models = ledgerModelRows(channels).sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens))
      // The pack's ring is already newest-first (`token-ledger.ts`: "最近明细
      // （最新在前）", built with `unshift`), so it is used as served. Reversing it
      // here put the oldest request at the top of the table — and, behind the log
      // page's pagination, the request the user just made on the last page.
      const entries = ledger.snapshot?.entries ?? []
      const tokenTotal = totals.inputTokens + totals.outputTokens
      const cacheBase = totals.inputTokens + totals.cacheReadTokens

      const today = todayKey()
      const localDays = (stats?.data?.days ?? []).filter(row => Number.isFinite(row.total) && (scope === 'all' || row.day === today))
        .slice().sort((a, b) => a.day.localeCompare(b.day))
      const hasLocal = (stats?.data?.days?.length ?? 0) > 0 || (stats?.data?.samples?.length ?? 0) > 0
      const hasLedger = tokenTotal > 0 || totals.requests > 0 || accounts.length > 0 || models.length > 0
      const ledgerDays = scope === 'today' ? hasLedger ? [{ day: today, total: tokenTotal }] : []
        : ledger.history.filter(day => day.day && day.totals).map(day => ({
          day: day.day, total: (day.totals.inputTokens ?? 0) + (day.totals.outputTokens ?? 0),
        })).sort((a, b) => a.day.localeCompare(b.day))
      const displayed = localDays.length > 0 ? localDays : ledgerDays
      const failed = stats?.status === 'error' || ledger.status === 'error'
      const failureTitle = stats?.status === 'error' ? t('atlas.usageFailed') : t('atlas.channelUsageUnavailable')
      const [refreshing, setRefreshing] = useState(false)
      const waiting = !displayed.length && (refreshing || !failed && (ledger.status === 'loading' || stats?.status === 'loading'))
      const refresh = async () => {
        setRefreshing(true)
        try { await Promise.all([stats?.reload?.(), ledger.reload()]) } finally { setRefreshing(false) }
      }
      const range = h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('atlas.usageRange') },
        ['today', 'all'].map(key => h('button', {
          key, type: 'button', 'aria-pressed': scope === key, onClick: () => setScope(key),
        }, key === 'today' ? t('dash.today') : t('dash.all'))))
      const refreshButton = h(Button, { busy: refreshing, disabled: refreshing, onClick: refresh }, t('dash.refresh'))
      const retry = h(AtlasButton, { variant: 'secondary', busy: refreshing, onClick: refresh }, t('retry'))
      const failure = failed ? h(PageState, { kind: 'error', compact: true, title: failureTitle,
        detail: t('atlas.usageRetryHint'), action: retry }) : null
      if (!stats && ledger.status === 'unavailable') {
        return h('div', { className: 'ofm_page' },
          h(PageHero, { title: t('dash.title'), sub: t('dash.sub') }),
          h('div', { className: 'ofm_callout' }, t('chan.rpc.unavailable')))
      }
      return h('div', { className: 'ofm_page' },
        stats ? h('section', { className: 'ofm_ledgermain', 'aria-label': t('dash.title'), 'aria-description': t('dash.sub') },
          h('div', { className: 'ofm_ledgertools' }, range, refreshButton),
          h('div', { className: 'ofm_ledgerview', 'aria-busy': waiting || refreshing || undefined },
            displayed.length ? h(Fragment, null,
              h('p', { className: 'ofm_usagemeta' }, localDays.length ? t('section.dash') : t('atlas.channelUsage'), ' · ', t('atlas.tokenLabel')),
              displayed.length <= 7 ? h(UsageBars, { t, days: displayed })
                : h(TrendChart, { series: displayed, mode: 'tokens', metric: 'total', label: t('curve.title') }))
              : waiting ? h(Fragment, null, h('p', { role: 'status' }, t('atlas.usageLoading')), h(ChartSkeleton))
                : failure ?? h(PageState, { kind: 'empty', compact: true, title: t('atlas.noHistory'), detail: t('atlas.usageLedgerHint'),
                  action: navigate ? h(AtlasButton, { variant: 'secondary', onClick: () => navigate('gateway', true) }, t('nav.tab.gateway')) : null,
                })))
          : h(PageHero, { t, titleKey: 'dash.title', subKey: 'dash.sub' },
            range, refreshButton),
        !stats && !loaded ? failure ?? h(PanelSkeleton) : null,
        stats && failed && displayed.length > 0 ? h(InlineNotice, { icon: 'alert', role: 'alert', tone: 'err',
          title: failureTitle, detail: t('atlas.usageRetryHint'), action: retry }) : null,
        stats && ledger.status === 'unavailable'
          ? h('p', { className: 'ofm_note', role: 'status' }, t('atlas.channelUsageUnavailable')) : null,
        hasLocal ? h('details', { className: 'ofm_usagefold' },
          h('summary', null, t('atlas.localUsage')), h('p', { className: 'ofm_note' }, t('section.dashHint')),
          h(Dashboard, { t, stats: stats.data })) : null,
        loaded && (!stats || hasLedger) ? h('div', { className: 'ofm_kpis' },
          h(KpiCard, { label: scope === 'today' ? t('dash.kpiToday') : t('dash.kpiScopeAll'), value: fmtInt(tokenTotal), sub: `${t('dash.input')} ${fmtInt(totals.inputTokens)} · ${t('dash.output')} ${fmtInt(totals.outputTokens)} · ${t('dash.reasoning')} ${fmtInt(totals.reasoningTokens)}` }),
          h(KpiCard, { label: t('dash.kpiCumulative'), value: fmtInt((cumulative.inputTokens ?? 0) + (cumulative.outputTokens ?? 0)), sub: `${t('dash.input')} ${fmtInt(cumulative.inputTokens)} · ${t('dash.output')} ${fmtInt(cumulative.outputTokens)} · ${t('dash.reasoning')} ${fmtInt(cumulative.reasoningTokens)}` }),
          h(KpiCard, { label: t('dash.kpiSpeed'), value: fmtTps(totals.avgTps), sub: `${t('dash.ttft')} ${fmtMs(totals.avgTtftMs)}` }),
          h(KpiCard, { label: t('dash.kpiCache'), value: fmtPct(totals.cacheReadTokens, cacheBase), sub: `${t('dash.cacheTokens')} ${fmtInt(totals.cacheReadTokens)}` }),
          h(KpiCard, { label: t('dash.kpiRequests'), value: fmtInt(totals.requests), sub: `${t('dash.successRate')} ${fmtPct(totals.requests - totals.errors, totals.requests)} · ${t('dash.failed')} ${fmtInt(totals.errors)}`, tone: totals.errors > 0 ? 'warn' : '' })) : null,
        loaded && (!stats || entries.length > 0) ? h(Section, { title: t('dash.recentTitle'), hint: t('dash.recentHint') },
          entries.length === 0 ? h('p', { className: 'ofm_note' }, t('dash.empty'))
            : h(LogEntries, { t, rows: entries.slice(0, 12) })) : null,
        loaded && hasLedger ? h(Section, { title: t('dash.accountsTitle'), hint: t('dash.accountsHint') },
          accounts.length === 0 ? h('p', { className: 'ofm_note' }, t('dash.empty'))
            : h('div', { className: 'ofm_tablewrap' }, h('table', { className: 'ofm_table' },
              h('thead', null, h('tr', null,
                h('th', { key: 'account' }, t('log.account')),
                h('th', { key: 'chan' }, t('chan.titleSingle')),
                h('th', { key: 'requests' }, t('log.requests')),
                h('th', { key: 'total' }, t('log.total')),
                h('th', { key: 'input' }, t('log.input')),
                h('th', { key: 'output' }, t('log.output')),
                h('th', { key: 'reasoning' }, t('log.reasoning')),
                h('th', { key: 'cache' }, t('log.cache')),
                h('th', { key: 'mix' }, t('log.modelMix')))),
              h('tbody', null, accounts.sort((a, b) => b.requests - a.requests).map((row, index) => h('tr', { key: index },
                h('td', { 'data-label': t('log.account') }, h('b', null, row.accountId || t('log.unattributed'))),
                h('td', { 'data-label': t('chan.titleSingle') }, row.provider),
                h('td', { 'data-label': t('log.requests'), className: 'ofm_num' }, fmtInt(row.requests)),
                h('td', { 'data-label': t('log.total'), className: 'ofm_num' }, fmtInt(row.inputTokens + row.outputTokens)),
                h('td', { 'data-label': t('log.input'), className: 'ofm_num' }, fmtInt(row.inputTokens)),
                h('td', { 'data-label': t('log.output'), className: 'ofm_num' }, fmtInt(row.outputTokens)),
                h('td', { 'data-label': t('log.reasoning'), className: 'ofm_num' }, fmtInt(row.reasoningTokens)),
                h('td', { 'data-label': t('log.cache'), className: 'ofm_num' }, fmtInt(row.cacheReadTokens)),
                h('td', { 'data-label': t('log.modelMix') }, (row.models ?? []).slice().sort((a, b) => ((b.inputTokens ?? 0) + (b.outputTokens ?? 0)) - ((a.inputTokens ?? 0) + (a.outputTokens ?? 0))).slice(0, 2).map(model => `${model.model} · ${fmtInt((model.inputTokens ?? 0) + (model.outputTokens ?? 0))}`).join('，') || '—'))))))) : null,
        loaded && hasLedger ? h(Section, { title: t('dash.modelsTitle'), hint: t('dash.modelsHint') },
          models.length === 0 ? h('p', { className: 'ofm_note' }, t('dash.empty'))
            : h('div', { className: 'ofm_tablewrap' }, h('table', { className: 'ofm_table' },
              h('thead', null, h('tr', null,
                h('th', { key: 'model' }, t('log.model')),
                h('th', { key: 'chan' }, t('chan.titleSingle')),
                h('th', { key: 'requests' }, t('log.requests')),
                h('th', { key: 'failed' }, t('log.failed')),
                h('th', { key: 'total' }, t('log.total')),
                h('th', { key: 'slash' }, t('log.inputSlash')),
                h('th', { key: 'ttft' }, t('log.ttft')),
                h('th', { key: 'speed' }, t('log.speed')),
                h('th', { key: 'hit' }, t('log.cacheHit')),
                h('th', { key: 'share' }, t('log.share')))),
              h('tbody', null, models.map(row => h('tr', { key: row.model },
                h('td', { 'data-label': t('log.model') }, h('b', null, row.model)),
                h('td', { 'data-label': t('chan.titleSingle') }, row.providers.join('，')),
                h('td', { 'data-label': t('log.requests'), className: 'ofm_num' }, fmtInt(row.requests)),
                h('td', { 'data-label': t('log.failed'), className: 'ofm_num' }, row.errors > 0 ? h('span', { className: 'ofm_badge unavailable' }, fmtInt(row.errors)) : fmtInt(0)),
                h('td', { 'data-label': t('log.total'), className: 'ofm_num' }, fmtInt(row.inputTokens + row.outputTokens)),
                h('td', { 'data-label': t('log.inputSlash'), className: 'ofm_num' }, `${fmtInt(row.inputTokens)} / ${fmtInt(row.outputTokens)} / ${fmtInt(row.reasoningTokens)}`),
                h('td', { 'data-label': t('log.ttft'), className: 'ofm_num' }, fmtMs(row.avgTtftMs)),
                h('td', { 'data-label': t('log.speed'), className: 'ofm_num' }, fmtTps(row.avgTps)),
                h('td', { 'data-label': t('log.cacheHit'), className: 'ofm_num' }, fmtPct(row.cacheReadTokens, row.inputTokens + row.cacheReadTokens)),
                h('td', { 'data-label': t('log.share'), className: 'ofm_num' }, `${fmtPct(row.inputTokens + row.outputTokens, tokenTotal)}`))))))) : null)
    }

    function LogEntry({ t, entry }) {
      const time = new Date(entry.ts)
      const stamp = Number.isFinite(time.getTime()) ? time.toLocaleString(languageTag(t)) : t('atlas.unknown')
      const scalar = (key, value) => [t(key), value]
      const total = fmtInt(entry.inputTokens + entry.outputTokens)
      const outcome = entry.error ? t('log.failed') : t('log.ok')
      const fields = [
        scalar('chan.titleSingle', entry.provider), scalar('log.account', entry.accountId || '—'),
        [t('log.via'), entry.channel === 'gateway' ? t('log.viaGateway') : t('log.viaDirect')],
        [t('log.result'), outcome],
        scalar('log.ttft', fmtMs(entry.ttftMs)), scalar('log.speed', fmtTps(entry.tps)),
        scalar('log.input', fmtInt(entry.inputTokens)), scalar('log.output', fmtInt(entry.outputTokens)),
        scalar('log.reasoning', fmtInt(entry.reasoningTokens)), scalar('log.cache', fmtInt(entry.cacheReadTokens)),
      ]
      return h('details', { className: 'ofm_logentry' + (entry.error ? ' ofm_logfailed' : '') },
        h('summary', null,
          h('span', null, h('strong', null, entry.model), h('time', null, h('span', { className: 'ofm_live' }, t('log.time')), stamp)),
          h('span', { className: 'ofm_note' },
            h('span', { className: 'ofm_logoutcome' }, outcome),
            h('span', { className: 'ofm_live' }, t('log.duration')), fmtMs(entry.durationMs)),
          h('span', { className: 'ofm_note' }, total, ' ', t('atlas.tokenUnit')),
          h(AtlasIcon, { name: 'chevron' })),
        h('dl', null, fields.map(([name, value]) => h('div', { key: name }, h('dt', null, name), h('dd', null, value)))),
        entry.error ? h('p', { className: 'ofm_logerror', role: 'note' }, entry.error) : null)
    }

    function LogEntries({ t, rows }) {
      return h('div', { className: 'ofm_loglist' }, rows.map((entry, index) =>
        h(LogEntry, { key: [entry.ts, entry.provider, entry.model, entry.accountId, index].join(':'), t, entry })))
    }

    function LogsPage(props) {
      const { t, navigate } = props
      const ledger = useLedger(props)
      const [pageSize, setPageSize] = useState(20)
      const [auto, setAuto] = useState(false)
      const [refreshing, setRefreshing] = useState(false)
      const [lastRefresh, setLastRefresh] = useState(null)
      const refresh = async () => {
        setRefreshing(true)
        try { if (await ledger.reload()) setLastRefresh(Date.now()) } finally { setRefreshing(false) }
      }
      const reload = ledger.reload
      useEffect(() => {
        if (auto !== true) return undefined
        const timer = setInterval(() => { void reload() }, 10_000)
        return () => clearInterval(timer)
      }, [auto, reload])
      // Newest first, as the pack serves it — see the note in LedgerPage.
      const entries = ledger.snapshot?.entries ?? []
      const pages = Math.max(1, Math.ceil(entries.length / pageSize))
      const [page, setPage] = useState(1)
      const safePage = Math.min(page, pages)
      const rows = entries.slice((safePage - 1) * pageSize, safePage * pageSize)
      return h('section', { className: 'ofm_logwork', 'aria-label': t('logs.title'), 'aria-busy': refreshing || undefined },
        h('header', { className: 'ofm_loghead' },
          h('div', { className: 'ofm_logintro' },
            h('p', { className: 'ofm_note' }, t('logs.sub')),
            ledger.status === 'ready' && entries.length ? h('p', { className: 'ofm_note' },
              t('logs.count').replace('{shown}', String(rows.length)).replace('{total}', String(entries.length))) : null),
          h('div', { className: 'ofm_logtools' },
            h('span', { className: 'ofm_note', 'aria-hidden': 'true' }, t('logs.pageSize')),
            h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('logs.pageSize') }, [10, 20, 50, 100].map(size => h('button', {
              key: size, type: 'button', 'aria-pressed': pageSize === size ? 'true' : 'false',
              onClick: () => { setPageSize(size); setPage(1) },
            }, String(size)))),
            h(AtlasButton, { variant: 'secondary', busy: refreshing, onClick: refresh },
              h(StableButtonLabel, { active: refreshing, idle: t('dash.refresh'), busy: t('loading') })),
            h(Switch, { checked: auto, label: t('logs.auto'), onChange: () => setAuto(value => !value) })),
          lastRefresh && ledger.status === 'ready' && !refreshing ? h('p', { className: 'ofm_note', role: 'status' },
            t('atlas.synced') + ' · ' + new Date(lastRefresh).toLocaleTimeString(languageTag(t))) : null),
        ledger.status === 'unavailable' ? h(PageState, { kind: 'error', compact: true, title: t('logs.loadFailed'), detail: t('chan.rpc.unavailable') }) : null,
        ledger.status === 'error' ? h(PageState, { kind: 'error', compact: true, title: t('logs.loadFailed'),
          action: h(AtlasButton, { variant: 'secondary', busy: refreshing, onClick: refresh }, t('retry')) }) : null,
        ledger.status === 'loading' ? h(Loading, { t, title: t('loading') }) : null,
        ledger.status === 'ready' ? h('div', { className: 'ofm_logrecords' },
          entries.length === 0 ? h(PageState, { kind: 'empty', compact: true, symbol: 'list', title: t('logs.empty'), detail: t('logs.emptyHint'),
            action: h(AtlasButton, { variant: 'secondary', onClick: () => navigate('gateway', true) }, t('nav.tab.gateway')) }) : null,
          rows.length ? h(LogEntries, { t, rows }) : null,
          pages > 1 ? h('div', { className: 'ofm_row' },
            h(Button, { kind: 'ghost', disabled: safePage <= 1, onClick: () => setPage(value => Math.max(1, value - 1)) }, '‹'),
            h('span', { className: 'ofm_note' }, t('logs.page').replace('{page}', String(safePage)).replace('{pages}', String(pages))),
            h(Button, { kind: 'ghost', disabled: safePage >= pages, onClick: () => setPage(value => Math.min(pages, value + 1)) }, '›')) : null,
          entries.length ? h('p', { className: 'ofm_note' }, t('logs.windowNote')) : null) : null)
    }

    /** The gateway page: the pack's OpenAI endpoint plus this plugin's relay. */
    function GatewayPage(props) {
      const { t, ctx } = props
      const { rpc } = useChannelRpc(ctx)
      const gateway = useAsync(async () => {
        const transport = channelTransport(rpc)
        if (!transport) return null
        return rpc('gateway.getEnabled', {}, 30_000, transport)
      }, [rpc], true)
      const relayStatus = useAsync(() => api('/chan-gateway'), [], true)
      const status = gateway.data
      const relay = relayStatus.data
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(false)
      const [keyShown, setKeyShown] = useState(false)
      const [relayKey, setRelayKey] = useState('')
      const [relayBusy, setRelayBusy] = useState(false)
      // 免费车道转发端口的接入配方。它和上面这块网关是两条独立监听：这里的地址与
      // 密钥由宿主按实际绑定的端口生成，端口没开就只给一句说明而不是一堆会骗人的
      // 配方（未启用时 /clients 回的是占位端口与占位 Key）。
      const clients = usePanel(() => api('/clients'), [])

      const refresh = () => {
        setNotice(false)
        void gateway.reload()
        void relayStatus.reload()
      }
      const toggleGateway = async enabled => {
        setBusy(true); setNotice(false)
        const transport = channelTransport(rpc)
        try {
          const next = await rpc('gateway.setEnabled', { enabled }, 60_000, transport)
          if (sameChannelTransport(transport, channelTransport(rpc))) gateway.patch(() => next)
        } catch (error) { if (error?.message !== CHANNEL_CONNECTION_CHANGED) setNotice(true) }
        finally { setBusy(false) }
      }
      const applyRelay = async patch => {
        setRelayBusy(true); setNotice(false)
        try {
          const next = await post('/chan-gateway/apply', patch)
          relayStatus.patch(() => next)
        } catch { setNotice(true) } finally { setRelayBusy(false) }
      }
      const showRelayKey = async () => {
        try { setRelayKey((await api('/chan-gateway/key')).key ?? '') }
        catch { setRelayKey(''); setNotice(true) }
      }

      // The RPC returns structured values, not strings: `address` is
      // { host, port } and `apiKey` is { value, fromEnv, path } — rendering
      // either directly hands React an object, which is a crash (#31), not a
      // wrong sentence.
      const address = status?.address ?? null
      const gatewayUrl = address !== null && typeof address === 'object'
        ? `http://${address.host}:${address.port}/v1`
        : ''
      const apiKeyInfo = typeof status?.apiKey === 'object' && status?.apiKey !== null ? status.apiKey : null
      const apiKeyValue = apiKeyInfo?.value ?? ''
      const models = status?.models ?? []
      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('gw.title'), sub: t('gw.sub') },
          h(AtlasButton, { variant: 'secondary', onClick: refresh, busy: gateway.status === 'loading' || relayStatus.status === 'loading' }, t('dash.refresh'))),
        notice ? h(InlineNotice, { icon: 'alert', tone: 'err', role: 'alert', title: t('atlas.accessCheckFailed') }) : null,
        h(Section, { title: t('gw.gatewayTitle'), hint: t('gw.gatewayHint') },
          gateway.status === 'error' ? h(ReadFailure, { t, title: t('gw.readFailed'), read: gateway })
            : gateway.status === 'loading' ? h(DirectoryLoading, { title: t('loading') })
            : status == null ? h(PageState, { kind: 'permission', compact: true, title: t('chan.rpc.unavailable') })
            : h('div', { className: 'ofm_panel' },
              h('div', { className: 'ofm_row' },
                h(Pill, { strong: true, tone: status.running === true ? 'ok' : 'warn' }, status.running === true ? t('gw.running') : t('gw.stopped')),
                status.blockedByEnv === true ? h(Pill, { tone: 'err' }, t('gw.envBlocked')) : null,
                h(Switch, { checked: status.enabled === true, label: t('gw.switch'), onChange: () => void toggleGateway(status.enabled !== true), disabled: busy })),
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.endpoint')),
                gatewayUrl === '' ? h('span', { className: 'ofm_note' }, '—')
                  : h(Fragment, null, h('code', { className: 'ofm_mono' }, gatewayUrl), h(Button, { kind: 'ghost', onClick: () => copy(gatewayUrl, () => {}) }, t('eac.copy')))),
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.key')),
                apiKeyValue === '' ? h('span', { className: 'ofm_note' }, t('gw.keyNone'))
                  : h(Fragment, null,
                    h('code', { className: 'ofm_mono' }, keyShown ? apiKeyValue : '••••••••••••••••'),
                    h(Button, { kind: 'ghost', onClick: () => setKeyShown(value => !value) }, keyShown ? t('gw.hide') : t('gw.show')),
                    h(Button, { kind: 'ghost', onClick: () => copy(apiKeyValue, () => {}) }, t('eac.copy'))),
                h('span', { className: 'ofm_note' }, apiKeyInfo === null ? t('gw.keyNoneHint') : t('gw.keyNote'))),
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, `${t('gw.models')} ${models.length}`),
                h('span', { className: 'ofm_note' }, t('gw.portNote'))))),
        h(Section, { title: t('gw.relayTitle'), hint: t('gw.relayHint') },
          relayStatus.status === 'error' ? h(ReadFailure, { t, title: t('loadFailed'), read: relayStatus })
            : relay == null ? h(DirectoryLoading, { title: t('loading') })
            : h('div', { className: 'ofm_panel' },
              h('div', { className: 'ofm_row' },
                h(Pill, { strong: true, tone: relay.relay?.running === true ? 'ok' : 'warn' }, relay.relay?.running === true ? t('gw.running') : t('gw.stopped')),
                h(Switch, {
                  checked: relay.relay?.enabled === true, label: t('gw.relaySwitch'), disabled: relayBusy,
                  onChange: () => void applyRelay({ enabled: relay.relay?.enabled !== true }),
                })),
              relay.relay?.error ? h(InlineNotice, { icon: 'alert', tone: 'err', role: 'alert', title: t('loadFailed') }) : null,
              h('div', { className: 'ofm_row' },
                h('div', { className: 'ofm_field' }, h('span', null, t('gw.relayBind')),
                  h('select', {
                    className: 'ofm_input', value: relay.relay?.host ?? '127.0.0.1',
                    onChange: event => void applyRelay({ host: event.target.value }),
                  },
                  h('option', { value: '127.0.0.1' }, t('gw.bindLocal')),
                  h('option', { value: '0.0.0.0' }, t('gw.bindLan')))),
                h('div', { className: 'ofm_field' }, h('span', null, t('gw.relayPort')),
                  h('input', {
                    className: 'ofm_input', type: 'number', min: 0, max: 65535, style: { width: 120 },
                    defaultValue: relay.relay?.port ?? 18326,
                    onBlur: event => { const port = Number(event.target.value); if (Number.isInteger(port) && port >= 0 && port <= 65535 && port !== (relay.relay?.port ?? 0)) void applyRelay({ port }) },
                  }))),
              relay.relay?.running === true ? h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.relayUrl')),
                h('code', { className: 'ofm_mono' }, `http://${relay.relay.host === '0.0.0.0' || relay.relay.host === '::' ? '<lan-ip>' : relay.relay.host}:${relay.relay.port}/v1`),
                h(Button, { kind: 'ghost', onClick: () => copy(`http://${relay.relay.host}:${relay.relay.port}/v1`, () => {}) }, t('eac.copy'))) : null,
              h('div', { className: 'ofm_row' },
                h('span', { className: 'ofm_note' }, t('gw.relayKey')),
                h('code', { className: 'ofm_mono' }, relayKey === '' ? '••••••••••••••••' : relayKey),
                h(Button, { kind: 'ghost', onClick: () => void showRelayKey() }, t('gw.show')),
                relayKey === '' ? null : h(Button, { kind: 'ghost', onClick: () => copy(relayKey, () => {}) }, t('eac.copy')),
                h(Button, {
                  kind: 'ghost', disabled: relayBusy,
                  onClick: async () => { try { setRelayKey((await post('/chan-gateway/rotate')).key ?? '') } catch { setNotice(true) } },
                }, t('gw.rotate'))),
              h('p', { className: 'ofm_note' }, t('gw.relayNote')),
              h('p', { className: 'ofm_note' }, t('gw.freeLaneNote')))),
        h(Section, { title: t('gw.clientsTitle'), hint: t('gw.clientsHint') },
          clients.status === 'loading' ? h('div', { className: 'ofm_skel', style: { minHeight: 96 } })
            : clients.status === 'error'
              ? h(ReadFailure, { t, title: t('loadFailed'), read: clients })
              // The recipes are generated from the port that actually bound, so a
              // listener that is off has nothing honest to print: the route answers
              // with a placeholder port and a placeholder key, and a pasted
              // placeholder is a client that silently fails to connect.
              : clients.data?.running !== true
                ? h('div', { className: 'ofm_callout ofm_rise' },
                  h('div', null, h('b', null, t('gw.clientsOff')), h('div', null, t('gw.clientsOffHint'))))
                : h('div', { className: 'ofm_panel ofm_rise' },
                  h('div', { className: 'ofm_row' },
                    h('span', { className: 'ofm_note' }, t('forward.baseUrl')),
                    h('code', { className: 'ofm_mono' }, clients.data.baseUrl),
                    h(CopyButton, { t, text: clients.data.baseUrl }),
                    h('span', { className: 'ofm_note' }, t('gw.clientsModels').replace('{n}', String((clients.data.models ?? []).length)))),
                  clients.data.lanUrl === '' ? null
                    : h('div', { className: 'ofm_row' },
                      h('span', { className: 'ofm_note' }, t('forward.lanUrl')),
                      h('code', { className: 'ofm_mono' }, clients.data.lanUrl),
                      h(CopyButton, { t, text: clients.data.lanUrl })),
                  h('div', { className: 'ofm_duo' }, (clients.data.snippets ?? []).map((snippet, index) => h('div', {
                    key: snippet.id, className: 'ofm_card ofm_rise',
                    style: { animationDelay: `${Math.min(index, 8) * 22}ms` },
                  },
                  h('div', { className: 'ofm_cardhead' },
                    h('span', { className: 'ofm_cardname' }, snippet.name),
                    h('span', { className: 'ofm_tag' }, snippet.language)),
                  h('pre', { className: 'ofm_snippet' }, snippet.body),
                  h('div', { className: 'ofm_row' }, h(CopyButton, { t, text: snippet.body }))))))))
    }

    /** Shared page hero for the three gateway-console pages. The caller
     *  renders the copy: literal t() calls stay visible to the copy lint. */
    function PageHero(props) {
      const { title, sub, children } = props
      return h('header', { className: 'ofm_hero ofm_glass' },
        h('div', { className: 'ofm_pagehead' },
          h('div', { className: 'ofm_pagetitle' },
            h('h2', null, title),
            h('p', { className: 'ofm_pagesub' }, sub)),
          children))
    }

    // ── 聚合渠道 / 省 Token / 路由 ─────────────────────────────────────────────
    // Patch the host's write receipt into the panel and retain it during later reads.
    function usePanel(loader, deps) {
      const [state, setState] = useState({ status: 'loading', data: undefined, error: '' })
      const run = useCallback(() => {
        let alive = true
        setState(current => ({ status: current.data === undefined ? 'loading' : 'ready', data: current.data, error: '' }))
        loader()
          .then(data => { if (alive) setState({ status: 'ready', data, error: '' }) })
          .catch(error => {
            if (!alive) return
            setState(current => current.data === undefined
              ? { status: 'error', data: undefined, error: String(error?.message ?? error) }
              : { status: 'ready', data: current.data, error: String(error?.message ?? error) })
          })
        return () => { alive = false }
      }, deps)
      useEffect(() => run(), [run])
      const patch = useCallback(update => setState(current => current.data === undefined
        ? current
        : { ...current, data: typeof update === 'function' ? update(current.data) : { ...current.data, ...update } }), [])
      return { ...state, reload: run, patch }
    }

    /** First-fetch placeholder: three shimmering cards, not one grey line. */
    function PanelSkeleton() {
      return h('div', { className: 'ofm_grid', 'aria-hidden': 'true' },
        h('div', { className: 'ofm_skel' }), h('div', { className: 'ofm_skel' }), h('div', { className: 'ofm_skel' }))
    }

    function PanelError(props) {
      const { t, title, message, onRetry } = props
      return h('div', { className: 'ofm_callout ofm_error ofm_rise' },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('b', null, title),
          h('div', null, message)),
        h(Button, { kind: 'ghost', onClick: onRetry }, t('retry')))
    }

    /** Copy-to-clipboard that answers the click, so a copy is never silent. */
    function CopyButton(props) {
      const { t, text, label } = props
      const [done, setDone] = useState(false)
      useEffect(() => {
        if (!done) return
        const timer = setTimeout(() => setDone(false), 1400)
        return () => clearTimeout(timer)
      }, [done])
      return h(Button, {
        kind: 'ghost',
        onClick: () => copy(text, ok => { if (ok) setDone(true) }),
      }, done ? t('eac.copied') : label ?? t('eac.copy'))
    }

    /** A switch with its one-line explanation underneath. */
    function ToggleRow(props) {
      const { label, hint, checked, disabled, onChange } = props
      return h('div', { className: 'ofm_field' },
        h(Switch, { checked, label, disabled, onChange }),
        hint === undefined ? null : h('span', null, hint))
    }

    // Labels for the ids the host serves. Literal t() calls inside an object
    // literal rather than a key table, because a key the copy lint cannot see is
    // a key it reports as unused (the same shape the pool-reason table uses).
    const AGG_CATEGORY = t => ({
      apikey: t('agg.category.apikey'),
      free: t('agg.category.free'),
      'free-tier': t('agg.category.freeTier'),
      local: t('agg.category.local'),
      oauth: t('agg.category.oauth'),
    })
    const AGG_AUTH = t => ({
      apiKey: t('agg.auth.apiKey'),
      none: t('agg.auth.none'),
      oauth: t('agg.auth.oauth'),
      adc: t('agg.auth.adc'),
    })
    const SAVER_LEVEL = t => ({
      off: t('saver.level.off'),
      lite: t('saver.level.lite'),
      full: t('saver.level.full'),
      ultra: t('saver.level.ultra'),
      'wenyan-lite': t('saver.level.wenyanLite'),
      wenyan: t('saver.level.wenyan'),
      'wenyan-ultra': t('saver.level.wenyanUltra'),
    })
    const LANE_LABEL = t => ({
      free: t('routing.channel.free'),
      eac: t('routing.channel.eac'),
      kilo: t('routing.channel.kilo'),
      aggregate: t('routing.channel.aggregate'),
      combo: t('routing.channel.combo'),
    })
    const VISIBILITY_LANES = ['free', 'kilo', 'eac', 'aggregate', 'subscription', 'combo', 'account', 'extension']
    const VISIBILITY_LANE_LABEL = t => ({
      free: t('visibility.lane.free'),
      kilo: t('visibility.lane.kilo'),
      eac: t('visibility.lane.eac'),
      aggregate: t('visibility.lane.aggregate'),
      subscription: t('visibility.lane.subscription'),
      combo: t('visibility.lane.combo'),
      account: t('visibility.lane.account'),
      extension: t('visibility.lane.extension'),
    })

    // OAuth and ADC require a credential flow outside this provider editor.
    const AGG_UNUSABLE = new Set(['oauth', 'adc'])

    /** `a, b` / `a\nb` -> `['a','b']`, the shape POST /providers stores. */
    const parseModelIds = value => String(value ?? '').split(/[\n,]+/).map(part => part.trim()).filter(part => part !== '')

    /** How many catalog rows one provider contributes right now, read from
     *  /summary: "configured" must never imply "in the model picker". */
    const contributedBy = (catalog, providerId) => (catalog ?? [])
      .filter(row => row.channel === 'aggregate' && row.providerId === providerId).length

    const miniBtn = (label, onClick, options = {}) => h('button', {
      type: 'button',
      className: 'ofm_minibtn' + (options.danger === true ? ' danger' : ''),
      disabled: options.disabled === true,
      title: options.title,
      onClick,
    }, label)

    function ProviderPicker(props) {
      const { t, registry, onPick } = props
      const [query, setQuery] = useState('')
      const [category, setCategory] = useState('')
      const [format, setFormat] = useState('')
      const [auth, setAuth] = useState('')
      const categories = AGG_CATEGORY(t)
      const auths = AGG_AUTH(t)
      const needle = query.trim().toLowerCase()
      const matched = registry.filter(row => {
        if (category !== '' && row.category !== category) return false
        if (format !== '' && row.format !== format) return false
        if (auth !== '' && row.authKind !== auth) return false
        if (needle === '') return true
        return `${row.id} ${row.name}`.toLowerCase().includes(needle)
      })
      const shown = matched.slice(0, 48)
      const formats = [...new Set(registry.map(row => row.format))].sort()
      return h('div', { className: 'ofm_panel ofm_rise' },
        h('div', { className: 'ofm_paneltitle' }, t('agg.addTitle'),
          h('span', { className: 'ofm_sec_hint' }, t('agg.showing').replace('{shown}', String(shown.length)).replace('{total}', String(matched.length)))),
        h('div', { className: 'ofm_row' },
          h('div', { className: 'ofm_field', style: { flex: '1 1 180px' } },
            h('span', null, t('agg.search')),
            h('input', { className: 'ofm_input', value: query, placeholder: t('agg.search'), onChange: event => setQuery(event.target.value) })),
          h('div', { className: 'ofm_field' }, h('span', null, t('agg.filterCategory')),
            h('select', { className: 'ofm_input', value: category, onChange: event => setCategory(event.target.value) },
              h('option', { value: '' }, t('agg.filterAll')),
              Object.keys(categories).map(id => h('option', { key: id, value: id }, categories[id])))),
          h('div', { className: 'ofm_field' }, h('span', null, t('agg.filterFormat')),
            h('select', { className: 'ofm_input', value: format, onChange: event => setFormat(event.target.value) },
              h('option', { value: '' }, t('agg.filterAll')),
              formats.map(id => h('option', { key: id, value: id }, id)))),
          h('div', { className: 'ofm_field' }, h('span', null, t('agg.filterAuth')),
            h('select', { className: 'ofm_input', value: auth, onChange: event => setAuth(event.target.value) },
              h('option', { value: '' }, t('agg.filterAll')),
              Object.keys(auths).map(id => h('option', { key: id, value: id }, auths[id]))))),
        h('p', { className: 'ofm_note' }, t('agg.addHint')),
        shown.length === 0
          ? h('p', { className: 'ofm_note' }, t('agg.noMatch'))
          : h('div', { className: 'ofm_picklist' }, shown.map((row, index) => {
            const blocked = AGG_UNUSABLE.has(row.authKind)
            return h('div', {
              key: row.id, className: 'ofm_pickrow ofm_rise',
              style: { animationDelay: `${Math.min(index, 12) * 18}ms` },
            },
            h('span', { className: 'ofm_pickhead' },
              h('b', { title: row.name }, row.name),
              blocked ? h('span', { className: 'ofm_tagpill dead' }, t('agg.notUsable')) : null),
            h('span', { className: 'ofm_pickmeta' },
              h('span', { className: 'ofm_tag' }, categories[row.category] ?? row.category),
              h('span', { className: 'ofm_tag' }, row.format),
              h('span', { className: 'ofm_tag' }, auths[row.authKind] ?? row.authKind),
              h('span', null, t('agg.modelCount').replace('{n}', String(row.modelCount)))),
            blocked
              ? h('span', { className: 'ofm_picknote' }, t('agg.notUsableWhy').replace('{kind}', auths[row.authKind] ?? row.authKind))
              : h('span', { className: 'ofm_row' },
                row.credentialUrl === '' ? null
                  : h('a', { className: 'ofm_starlink', href: row.credentialUrl, target: '_blank', rel: 'noreferrer' }, t('agg.credential')),
                miniBtn(t('agg.select'), () => onPick(row))),
            row.notes === '' ? null : h('span', { className: 'ofm_picknote' }, row.notes))
          })))
    }

    // A blank key field retains the saved key; removal has its own action.
    function ProviderEditor(props) {
      const { t, provider, state, contributions, onSaved, onRemoved, onChanged, draftRef } = props
      const fresh = state === undefined
      const [enabled, setEnabled] = useState(() => draftRef?.current?.enabled ?? state?.enabled !== false)
      const [baseUrl, setBaseUrl] = useState(() => draftRef?.current?.baseUrl ?? state?.baseUrl ?? '')
      const [key, setKey] = useState(() => draftRef?.current?.key ?? '')
      const [models, setModels] = useState(() => draftRef?.current?.models ?? (state?.models ?? []).join(', '))
      const [verdict, setVerdict] = useState(state?.lastTest ?? null)
      const [found, setFound] = useState(null)
      const [confirm, setConfirm] = useState(false)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      useLayoutEffect(() => {
        if (draftRef) draftRef.current = { enabled, baseUrl, key, models }
      }, [draftRef, enabled, baseUrl, key, models])

      const run = async (kind, action) => {
        setBusy(kind)
        setError('')
        try { await action() } catch (failure) { setError(String(failure?.message ?? failure)) } finally { setBusy('') }
      }
      const save = () => run('save', async () => {
        const body = { providerId: provider.id, enabled, baseUrl, models: parseModelIds(models) }
        if (key !== '') body.apiKey = key
        const answer = await post('/providers', body)
        setKey('')
        onSaved(answer.aggregate, provider, fresh)
      })
      const clearKey = () => run('clear', async () => {
        const answer = await post('/providers', { providerId: provider.id, apiKey: '' })
        setKey('')
        onSaved(answer.aggregate, provider, false)
      })
      const test = () => run('test', async () => {
        // A listing probe, not a generation: the host verifies the key by asking
        // for the model list, so this costs no tokens. `status: 0` with ok:false
        // is its own verdict — "cannot be verified without spending a
        // generation" — and reads as a warning, not as a rejected key.
        const answer = await post('/providers/test', { providerId: provider.id }, 60_000)
        setVerdict({ at: Date.now(), ok: answer.ok === true, status: Number(answer.status) || 0, message: String(answer.message ?? '') })
      })
      const discover = () => run('discover', async () => {
        const answer = await post('/providers/discover', { providerId: provider.id }, 60_000)
        setFound(Array.isArray(answer.models) ? answer.models : null)
        // The host persisted the ids and rebuilt the catalog; re-read both views
        // so the contribution counts and the key fingerprint stay true.
        onChanged?.()
      })

      return h('div', { className: 'ofm_rise', style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { className: 'ofm_pickmeta' },
          h('span', { className: 'ofm_tag' }, AGG_CATEGORY(t)[provider.category] ?? provider.category),
          h('span', { className: 'ofm_tag' }, provider.format),
          h('span', { className: 'ofm_tag' }, AGG_AUTH(t)[provider.authKind] ?? provider.authKind),
          h('span', null, contributions > 0 ? t('agg.contributes').replace('{n}', String(contributions)) : t('agg.contributesNone'))),
        h('div', { className: 'ofm_duo' },
          ToggleRow({
            label: t('agg.enabled'), checked: enabled, disabled: busy !== '',
            onChange: () => { if (busy === '') setEnabled(value => !value) },
          }),
          field(t('agg.key'),
            h('input', {
              className: 'ofm_input', type: 'password', value: key, placeholder: t('agg.keyPlaceholder'),
              autoComplete: 'off', disabled: busy !== '',
              onChange: event => setKey(event.target.value),
            })),
          field(t('agg.baseUrl'),
            h('input', {
              className: 'ofm_input', value: baseUrl, placeholder: provider.baseUrl, disabled: busy !== '',
              onChange: event => setBaseUrl(event.target.value),
            })),
          field(t('agg.models'),
            h('textarea', {
              className: 'ofm_input', rows: 2, value: models, placeholder: t('agg.modelsPlaceholder'),
              disabled: busy !== '',
              onChange: event => setModels(event.target.value),
            }))),
        h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('agg.keyKeep')),
          state?.hasKey === true ? h('span', { className: 'ofm_note' }, t('agg.hasKey').replace('{hint}', state.keyHint ?? '—')) : h('span', { className: 'ofm_note' }, t('agg.noKey')),
          state?.hasKey === true ? miniBtn(t('agg.keyClear'), clearKey, { danger: true, disabled: busy !== '', title: t('agg.keyClearWarn') }) : null),
        h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('agg.baseUrlHint')),
          provider.baseUrl ? h('span', { className: 'ofm_note' }, t('agg.baseUrlDefault').replace('{url}', provider.baseUrl)) : null,
          provider.baseUrlOverrideEnv ? h('span', { className: 'ofm_note' }, t('agg.baseUrlEnv').replace('{env}', provider.baseUrlOverrideEnv)) : null),
        h('p', { className: 'ofm_note' }, t('agg.modelsHint')),
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'primary', disabled: busy !== '', onClick: save }, busy === 'save' ? t('agg.saving') : fresh ? t('agg.add') : t('agg.save')),
          miniBtn(t('agg.test'), test, { disabled: busy !== '' }),
          miniBtn(t('agg.discover'), discover, { disabled: busy !== '' })),
        fresh ? null : h('div', { className: 'ofm_providerremove' },
          h('p', { className: 'ofm_note' }, t('agg.removeWarn')),
          h('div', { className: 'ofm_row' }, confirm
            ? h(Fragment, null,
              miniBtn(t('agg.removeConfirm'), () => run('remove', async () => {
                const answer = await post('/providers/remove', { providerId: provider.id })
                onRemoved(answer.aggregate, provider)
              }), { danger: true, disabled: busy !== '' }),
              miniBtn(t('agg.cancel'), () => setConfirm(false), { disabled: busy !== '' }))
            : miniBtn(t('agg.remove'), () => setConfirm(true), { danger: true, disabled: busy !== '' }))),
        h('div', { className: 'ofm_row' },
          verdict === null ? h('span', { className: 'ofm_note' }, t('agg.neverTested'))
            : h(Fragment, null,
              h(Pill, { tone: verdict.ok === true ? 'ok' : verdict.status === 0 ? 'warn' : 'err' },
                verdict.ok === true ? t('agg.testOk') : verdict.status === 0 ? t('agg.testUnverified') : t('agg.testFailed')),
              h('span', { className: 'ofm_note' }, t('agg.testAt').replace('{when}', ago(verdict.at, t.locale)))),
          busy === 'test' ? h('span', { className: 'ofm_note' }, t('agg.testing')) : null,
          busy === 'discover' ? h('span', { className: 'ofm_note' }, t('agg.discovering')) : null),
        verdict !== null && verdict.ok !== true && verdict.status === 0
          ? h('p', { className: 'ofm_note' }, t('agg.testUnverifiedWhy')) : null,
        verdict !== null && verdict.message !== '' ? h('p', { className: 'ofm_note' }, verdict.message) : null,
        found === null
          ? null
          : h('div', { className: 'ofm_row' },
            h('span', { className: 'ofm_note' }, found.length === 0 ? t('agg.discoveredNone') : t('agg.discovered').replace('{n}', String(found.length))),
            found.length === 0 ? null : miniBtn(t('agg.discoveredUse'), () => setModels(found.join(', ')))),
        error === '' ? null : h('div', { className: 'ofm_callout ofm_error' },
          h('div', null, h('b', null, t('agg.failed')), h('div', null, error))))
    }

    /**
     * 聚合渠道: the registry, the configured providers and their editors.
     *
     * The catalog is read from the summary the shell already holds, so the
     * "contributes N models" line is the picker's own view rather than a second
     * derivation — and every write asks the shell to re-read it, because saving a
     * provider changes what the model picker offers.
     */
    function AggregatePage(props) {
      const { t, summary, motion, scrollContainer } = props
      const panel = usePanel(() => api('/providers'), [])
      const [adding, setAdding] = useState(false)
      const [draft, setDraft] = useState(null)
      const [query, setQuery] = useState('')
      const [category, setCategory] = useState('')
      const [filter, setFilter] = useState('')
      const [selected, setSelected] = useState(null)
      const [drawerOpen, setDrawerOpen] = useState(false)
      const [mode, setMode] = useState('page')
      const layout = useRef(null)
      const detailHeading = useRef(null)
      const providerSearch = useRef(null)
      const editorDraft = useRef(null)
      const origin = useRef(null)
      const returnFocus = useRef(false)
      const listPosition = useRef(null)
      const catalog = summary?.data?.catalog ?? []
      const registry = panel.data?.registry ?? []
      const configured = panel.data?.configured?.providers ?? {}
      const categories = AGG_CATEGORY(t)
      useLayoutEffect(() => {
        const node = layout.current
        if (!node) return
        const resize = width => setMode(width >= 720 ? 'split' : width >= 500 ? 'drawer' : 'page')
        resize(node.clientWidth)
        if (typeof ResizeObserver !== 'function') return
        const observer = new ResizeObserver(([entry]) => resize(entry.contentRect.width))
        observer.observe(node)
        return () => observer.disconnect()
      }, [panel.status, registry.length, query, category, filter])
      useLayoutEffect(() => {
        if (selected && mode !== 'drawer') detailHeading.current?.focus()
        else if (returnFocus.current) {
          returnFocus.current = false
          const position = listPosition.current
          position?.container.scrollTo({ top: position.top, behavior: 'instant' })
          if (origin.current?.isConnected) origin.current.focus({ preventScroll: true })
          else providerSearch.current?.focus()
        }
      }, [selected, mode])
      const closeDetail = () => {
        if (mode === 'drawer') { setDrawerOpen(false); return }
        returnFocus.current = true
        editorDraft.current = null
        setSelected(null)
      }

      const afterWrite = (aggregate, provider, isNew) => {
        if (aggregate !== undefined && aggregate !== null) panel.patch({ configured: aggregate })
        if (isNew) { setAdding(false); setDraft(null) }
        summary?.reload?.()
        showToast({ title: t('agg.saved'), body: t('agg.savedBody').replace('{name}', provider.name), holdMs: 3600 })
      }
      const afterRemove = (aggregate, provider) => {
        if (aggregate !== undefined && aggregate !== null) panel.patch({ configured: aggregate })
        if (draft?.id === provider.id) setDraft(null)
        summary?.reload?.()
        showToast({ title: t('agg.saved'), body: t('agg.removedBody').replace('{name}', provider.name), holdMs: 3600 })
      }
      const afterDiscover = () => { panel.reload(); summary?.reload?.() }

      const needle = query.trim().toLowerCase()
      const configuredCount = registry.filter(provider => configured[provider.id] !== undefined).length
      const activeProvider = registry.find(provider => provider.id === selected)
      const rows = registry
        .map(provider => ({ id: provider.id, provider, state: configured[provider.id] }))
        .filter(row => category === '' || row.provider.category === category)
        .filter(row => filter === '' || (filter === 'unconfigured' ? row.state === undefined
          : filter === 'disabled' ? row.state?.enabled === false : row.state !== undefined))
        .filter(row => needle === '' || `${row.id} ${row.provider.name}`.toLowerCase().includes(needle))

      const activeState = activeProvider ? configured[activeProvider.id] : undefined
      const editor = activeProvider ? h('div', { className: 'ofm_directorydetail' },
        activeProvider.credentialUrl ? h('a', { className: 'ofm_starlink', href: activeProvider.credentialUrl,
          target: '_blank', rel: 'noreferrer noopener' }, t('agg.credential')) : null,
        !activeState && AGG_UNUSABLE.has(activeProvider.authKind)
          ? h('p', { className: 'ofm_note' }, t('agg.notUsableWhy').replace('{kind}', AGG_AUTH(t)[activeProvider.authKind] ?? activeProvider.authKind))
          : h(ProviderEditor, {
            key: activeProvider.id, t, provider: activeProvider, state: activeState, draftRef: editorDraft,
            contributions: contributedBy(catalog, activeProvider.id), onSaved: afterWrite, onChanged: afterDiscover,
            onRemoved: (aggregate, provider) => { afterRemove(aggregate, provider); closeDetail() },
          })) : null
      const addAction = h(AtlasButton, {
        variant: adding ? 'secondary' : 'primary',
        onClick: () => { setAdding(value => !value); setDraft(null) },
      }, adding ? t('agg.cancel') : t('agg.addProvider'))
      const readError = panel.error ? h(ReadFailure, { t, title: t('agg.loadFailed'), read: panel }) : null
      return h('section', { className: 'ofm_page ofm_supplierpage', 'aria-label': t('agg.title'), 'aria-description': t('agg.sub'),
        'data-full-detail': mode === 'page' && Boolean(activeProvider) },
        panel.status === 'loading' ? h('div', { className: 'ofm_providerlist' }, h(DirectoryLoading, { title: `${t('agg.title')} · ${t('loading')}` })) : null,
        readError,
        panel.status === 'ready' && (registry.length > 0 || adding) ? h('header', { className: 'ofm_directoryhero' },
          h('div', { className: 'ofm_suppliermeta' },
            h('span', null, t('agg.registryCount').replace('{n}', String(registry.length)), ' · ',
              t('agg.configuredCount').replace('{n}', String(configuredCount))),
            h('small', null, t('effect.nextRequest'))), addAction) : null,
        panel.status === 'ready'
          ? h(Fragment, null,
            draft !== null
              ? h('div', { className: 'ofm_panel ofm_rise' },
                h('div', { className: 'ofm_paneltitle' }, draft.name, h('span', { className: 'ofm_sec_hint' }, draft.id)),
                h(ProviderEditor, {
                  key: draft.id, t, provider: draft, state: configured[draft.id], contributions: contributedBy(catalog, draft.id),
                  onSaved: afterWrite, onRemoved: afterRemove, onChanged: afterDiscover,
                }))
              : adding
                ? h(ProviderPicker, { t, registry, onPick: setDraft })
                : null,
            h(Section, { title: t('agg.configuredTitle'), hint: t('agg.configuredHint') },
              registry.length > 0 ? h('div', { className: 'ofm_directorytools' },
                h('label', null, h('span', { className: 'ofm_live' }, t('agg.search')),
                  h('input', { className: 'ofm_input', ref: providerSearch, type: 'search', value: query, placeholder: t('agg.search'), onChange: event => setQuery(event.target.value) })),
                h('label', null, t('agg.filterCategory'),
                  h('select', { className: 'ofm_input', 'aria-label': t('agg.filterCategory'), value: category, onChange: event => setCategory(event.target.value) },
                    h('option', { value: '' }, t('agg.filterAll')),
                    Object.keys(categories).map(id => h('option', { key: id, value: id }, categories[id])))),
                h('label', null, t('chan.filterStatus'),
                  h('select', { className: 'ofm_input', 'aria-label': t('chan.filterStatus'), value: filter, onChange: event => setFilter(event.target.value) },
                    h('option', { value: '' }, t('agg.filterAll')),
                    h('option', { value: 'configured' }, t('agg.configured')),
                    h('option', { value: 'unconfigured' }, t('agg.unconfigured')),
                    h('option', { value: 'disabled' }, t('agg.disabled'))))) : null,
              registry.length > 0 ? h('div', { className: 'ofm_directorycount', role: 'status' },
                t('agg.showing').replace('{shown}', String(rows.length)).replace('{total}', String(registry.length))) : null,
              registry.length === 0
                ? h(PageState, { kind: 'empty', compact: true, title: t('agg.empty'), detail: t('agg.emptyHint'), action: adding ? null : addAction })
                : rows.length === 0 && !activeProvider
                  ? h(PageState, { kind: 'empty', compact: true, title: t('agg.filterEmpty'),
                    action: h(AtlasButton, { onClick: () => { setQuery(''); setCategory(''); setFilter('') } }, t('ext.clearSearch')) })
                  : h('div', { ref: layout, className: 'ofm_providerlayout', 'data-mode': mode, 'data-selected': Boolean(activeProvider) },
                    h('div', { className: 'ofm_providerlist' }, rows.map(({ id, provider, state }) => h(AtlasButton, {
                      key: id, className: 'ofm_providerrow', 'aria-pressed': selected === id, 'data-provider': id,
                      'aria-label': `${provider.name} · ${state ? t('agg.manage') : t('agg.connect')}`,
                      onClick: event => {
                        if (selected !== id) editorDraft.current = null
                        origin.current = event.currentTarget
                        const container = scrollContainer?.()
                        listPosition.current = container ? { container, top: container.scrollTop } : null
                        setSelected(id)
                        setDrawerOpen(true)
                      },
                    }, h(AtlasIcon, { name: 'link' }), h('span', null, h('strong', null, provider.name),
                      h('small', null, id, ' · ', t('agg.modelCount').replace('{n}', String(provider.modelCount)))),
                    h('span', { className: 'ofm_providertag' }, !state ? t('agg.unconfigured') : state.enabled === false ? t('agg.disabled') : t('agg.configured')),
                    h(AtlasIcon, { name: 'chevron' })))),
                    mode === 'drawer' ? h(Dialog, { t, title: activeProvider?.name, open: Boolean(activeProvider && drawerOpen),
                      drawer: true, motion, trigger: origin, fallback: providerSearch,
                      onClose: closeDetail, onExited: () => { editorDraft.current = null; setSelected(null) } }, editor)
                      : activeProvider ? h('aside', { className: 'ofm_providerdetail' },
                        h(AtlasButton, { icon: 'chevron', onClick: closeDetail }, t('atlas.returnList')),
                        h('h3', { ref: detailHeading, tabIndex: -1 }, activeProvider.name), editor) : null)))
          : null)
    }

    const SUBSCRIPTION_PROVIDERS = {
      codex: 'Codex / ChatGPT', claude: 'Claude', gemini: 'Gemini', api: 'API',
    }

    function SubscriptionImport(props) {
      const { t, localProvider, busy, onImport, onCancel } = props
      const [provider, setProvider] = useState(localProvider ?? 'codex')
      const [label, setLabel] = useState('')
      const [modelText, setModelText] = useState('')
      const [mode, setMode] = useState('paste')
      const [json, setJson] = useState('')
      const [apiKey, setApiKey] = useState('')
      const [baseUrl, setBaseUrl] = useState('')
      const [format, setFormat] = useState('openai-chat')
      const [error, setError] = useState('')
      const [reading, setReading] = useState(false)
      const fileRef = useRef(null)
      const providerRef = useRef(null)
      const readEpoch = useRef(0)
      useEffect(() => { providerRef.current?.focus() }, [])
      useEffect(() => () => { readEpoch.current++ }, [])
      const clearCredentials = () => {
        readEpoch.current++
        setJson(''); setApiKey(''); setError(''); setReading(false)
        if (fileRef.current) fileRef.current.value = ''
      }
      const readFile = async event => {
        const file = event.target.files?.[0]
        const epoch = ++readEpoch.current
        setError(''); setJson(''); setReading(false)
        if (!file) return
        if (file.size > 1024 * 1024) { setError(t('sub.fileTooLarge')); return }
        setReading(true)
        try {
          const contents = await file.text()
          if (epoch === readEpoch.current) setJson(contents)
        } catch {
          if (epoch === readEpoch.current) setError(t('sub.fileFailed'))
        } finally {
          if (epoch === readEpoch.current) setReading(false)
        }
      }
      const submit = async event => {
        event.preventDefault()
        if (busy || reading) return
        setError('')
        const models = [...new Set(parseModelIds(modelText))]
        if (models.length === 0 || models.length > 200 || models.some(id =>
          id.length > 240 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id) || id.startsWith('subscription:'))) {
          setError(t('sub.invalidModels')); return
        }
        const body = { provider, models, ...(label.trim() ? { label: label.trim() } : {}) }
        if (!localProvider && provider === 'api') {
          if (!apiKey.trim()) { setError(t('sub.keyRequired')); return }
          let endpoint
          try { endpoint = new URL(baseUrl) } catch { setError(t('sub.invalidEndpoint')); return }
          if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
            setError(t('sub.invalidEndpoint')); return
          }
          body.credentials = { apiKey: apiKey.trim() }
          body.baseUrl = endpoint.href.replace(/\/$/, '')
          body.format = format
        } else if (!localProvider) {
          let credentials
          try { credentials = JSON.parse(json.replace(/^\uFEFF/, '')) } catch { setError(t('sub.invalidJson')); return }
          if (credentials === null || typeof credentials !== 'object' || Array.isArray(credentials)) {
            setError(t('sub.invalidJson')); return
          }
          body.credentials = credentials
        }
        if (await onImport(localProvider ? 'import-local' : 'import', body)) {
          clearCredentials()
          onCancel()
        }
      }
      const disabled = busy || reading
      return h('form', { className: 'ofm_subform', onSubmit: submit, 'aria-label': t('sub.add'), 'aria-busy': disabled },
        h('div', { className: 'ofm_duo' },
          h('label', null, t('sub.provider'),
            h('select', { ref: providerRef,
              className: 'ofm_input', 'aria-label': t('sub.provider'), value: provider, disabled: disabled || !!localProvider,
              onChange: event => { clearCredentials(); setProvider(event.target.value) },
            }, Object.entries(SUBSCRIPTION_PROVIDERS).map(([id, name]) => h('option', { key: id, value: id }, name)))),
          h('label', null, t('sub.label'),
            h('input', { className: 'ofm_input', value: label, maxLength: 120, disabled,
              onChange: event => setLabel(event.target.value), autoComplete: 'off' }))),
        h('label', null, t('sub.models'),
          h('textarea', { className: 'ofm_input', value: modelText, rows: 3, disabled, spellCheck: false,
            onChange: event => setModelText(event.target.value) })),
        localProvider ? null : provider === 'api'
          ? h(Fragment, null,
            h('div', { className: 'ofm_duo' },
              h('label', null, t('sub.baseUrl'),
                h('input', { className: 'ofm_input', value: baseUrl, disabled, inputMode: 'url', autoComplete: 'off',
                  onChange: event => setBaseUrl(event.target.value) })),
              h('label', null, t('sub.format'),
                h('select', { className: 'ofm_input', 'aria-label': t('sub.format'), value: format, disabled, onChange: event => setFormat(event.target.value) },
                  ['openai-chat', 'openai-responses', 'anthropic-messages'].map(id => h('option', { key: id, value: id }, id))))),
            h('label', null, t('sub.key'),
              h('input', { className: 'ofm_input', type: 'password', value: apiKey, disabled, autoComplete: 'new-password',
                spellCheck: false, onChange: event => setApiKey(event.target.value) })))
          : h(Fragment, null,
            h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('sub.credentials') },
              h('button', { type: 'button', disabled, 'aria-pressed': mode === 'paste',
                onClick: () => { clearCredentials(); setMode('paste') } }, t('sub.paste')),
              h('button', { type: 'button', disabled, 'aria-pressed': mode === 'file',
                onClick: () => { clearCredentials(); setMode('file') } }, t('sub.upload'))),
            mode === 'paste'
              ? h('label', null, t('sub.credentials'),
                h('textarea', { className: 'ofm_input', value: json, rows: 5, disabled, autoComplete: 'off', spellCheck: false,
                  onChange: event => setJson(event.target.value) }))
              : h('label', null, t('sub.file'),
                h('input', { className: 'ofm_input', ref: fileRef, type: 'file', accept: '.json,application/json',
                  disabled: busy, onChange: readFile }))),
        error ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, error) : null,
        h('div', { className: 'ofm_row' },
          h('button', { type: 'submit', className: 'ofm_btn primary', disabled }, disabled ? t('sub.working') : t('sub.import')),
          h(Button, { kind: 'ghost', disabled: busy, onClick: () => { clearCredentials(); onCancel() } }, t('sub.cancel'))))
    }

    function SubscriptionWindow({ t, window, fallback }) {
      const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
      const used = numeric(window?.usedPercent) ? window.usedPercent : null
      const remaining = numeric(window?.remainingPercent) ? window.remainingPercent : null
      const id = window?.id ?? window?.name ?? ''
      const label = fallback ?? (window?.kind === 'five_hour' || id === 'five_hour' ? t('sub.fiveHour')
        : window?.kind === 'weekly' || id === 'weekly' || id.startsWith('seven_day')
          ? t('sub.weekly') + (id.startsWith('seven_day_') ? ` · ${id.slice(10)}` : '')
          : window?.model ?? window?.name ?? id)
      const reset = typeof window?.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN
      return h('div', { className: 'ofm_subwindow' },
        h('span', null, label),
        h('strong', null, used !== null ? t('sub.used').replace('{n}', String(Math.round(used * 10) / 10))
          : remaining !== null ? t('sub.remaining').replace('{n}', String(Math.round(remaining * 10) / 10)) : t('sub.unknown')),
        used === null && remaining === null ? null : h('progress', {
          max: 100, value: used ?? 100 - remaining, 'aria-label': label,
        }),
        Number.isFinite(reset) ? h('span', { className: 'ofm_note' }, `${t('sub.resets')} `,
          h('time', { dateTime: window.resetsAt }, new Date(reset).toLocaleString(t.locale === 'zh' ? 'zh-CN' : 'en-US'))) : null)
    }

    function SubscriptionAccount({ t, account, busy, mutate }) {
      const [confirm, setConfirm] = useState(false)
      const quota = account.quota ?? {}
      const windows = Array.isArray(quota.windows) ? quota.windows : []
      const fiveHour = quota.fiveHour ?? windows.find(row => row.kind === 'five_hour' || row.id === 'five_hour' || row.name === 'five_hour')
      const weekly = quota.weekly ?? windows.find(row => row.id === 'seven_day' || row.id === 'weekly'
        || row.name === 'seven_day' || row.name === 'weekly')
      const sameWindow = (row, other) => other && (row === other || (row.id ?? row.name) === (other.id ?? other.name))
      const extra = windows.filter(row => row !== fiveHour && row !== weekly
        && !sameWindow(row, fiveHour) && !sameWindow(row, weekly))
      const checked = typeof quota.checkedAt === 'string' ? Date.parse(quota.checkedAt) : NaN
      const modelIds = (Array.isArray(account.models) ? account.models : []).map(model => typeof model === 'string' ? model : model.id)
      return h('article', { className: 'ofm_subaccount', 'data-subscription': account.id },
        h('div', { className: 'ofm_directoryactions' },
          h('div', null,
            h('h3', null, account.label ?? SUBSCRIPTION_PROVIDERS[account.provider]),
            h('span', { className: 'ofm_note' }, SUBSCRIPTION_PROVIDERS[account.provider] ?? account.provider)),
          h(Switch, { checked: account.enabled !== false, label: t('sub.enabled'), disabled: !!busy,
            onChange: () => mutate('enabled', { id: account.id, enabled: account.enabled === false }) })),
        h('div', { className: 'ofm_submeta' },
          h('span', null, `${t('sub.plan')}: ${quota.plan ?? t('sub.unknown')}`),
          h('span', null, `${t('sub.balance')}: `, quota.balance?.unlimited === true ? t('sub.unlimited')
            : typeof quota.balance?.amount === 'number' && Number.isFinite(quota.balance.amount)
              ? `${quota.balance.amount} ${quota.balance.unit === 'credits' ? t('sub.credits') : quota.balance.unit ?? ''}`
              : t('sub.unknown')),
          Number.isFinite(checked) ? h('span', null, `${t('sub.checked')}: `,
            h('time', { dateTime: quota.checkedAt }, new Date(checked).toLocaleString(t.locale === 'zh' ? 'zh-CN' : 'en-US'))) : null),
        quota.status === 'error' ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
          h('b', null, t('sub.quotaFailed')), quota.error?.message ? h('span', null, quota.error.message) : null) : null,
        h('div', { className: 'ofm_subwindows' },
          h(SubscriptionWindow, { t, window: fiveHour, fallback: t('sub.fiveHour') }),
          h(SubscriptionWindow, { t, window: weekly, fallback: t('sub.weekly') }),
          extra.map((window, index) => h(SubscriptionWindow, { key: window.id ?? index, t, window }))),
        modelIds.length ? h('ul', { className: 'ofm_submodels', 'aria-label': t('sub.models') },
          modelIds.map(id => h('li', { key: id }, id))) : h('span', { className: 'ofm_note' }, t('sub.noModels')),
        h('div', { className: 'ofm_row' },
          h(Button, { disabled: !!busy, onClick: () => mutate('quota', { id: account.id }) },
            busy === `quota:${account.id}` ? t('sub.working') : t('sub.refreshQuota')),
          h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => setConfirm(value => !value) }, confirm ? t('sub.cancel') : t('sub.remove'))),
        confirm ? h('div', { className: 'ofm_row' },
          h('span', null, t('sub.removeQuestion')),
          h(Button, { disabled: !!busy, onClick: () => mutate('remove', { id: account.id }) }, t('sub.confirmRemove'))) : null)
    }

    function SubscriptionsPage({ t, summary }) {
      const panel = usePanel(() => api('/subscriptions'), [])
      const [editor, setEditor] = useState(null)
      const [candidates, setCandidates] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const pending = useRef(false)
      const mutate = async (action, body) => {
        if (pending.current) return false
        pending.current = true
        setBusy(`${action}:${body.id ?? ''}`); setError('')
        try {
          const result = await post(`/subscriptions/${action}`, body, action === 'quota' ? 120_000 : 15_000)
          if (!Array.isArray(result.accounts)) throw new Error()
          panel.patch({ accounts: result.accounts })
          if (action !== 'quota') summary?.reload?.()
          return true
        } catch {
          // Never render a parse or transport error that might quote an import.
          setError(t('sub.operationFailed'))
          return false
        } finally { pending.current = false; setBusy('') }
      }
      const discover = async () => {
        if (pending.current) return
        pending.current = true
        setBusy('discover'); setError('')
        try {
          const result = await api('/subscriptions/discover', { timeout: 15_000 })
          const rows = result.accounts ?? result.candidates
          if (!Array.isArray(rows)) throw new Error()
          setCandidates(rows.filter(row => ['codex', 'claude', 'gemini'].includes(row.provider))
            .map(row => ({ id: row.id, provider: row.provider })))
        } catch { setError(t('sub.operationFailed')) }
        finally { pending.current = false; setBusy('') }
      }
      const accounts = panel.data?.accounts ?? []
      const empty = panel.status === 'ready' && accounts.length === 0
      return h('div', { className: 'ofm_page ofm_subscriptions' },
        h('header', { className: 'ofm_directoryhero' },
          h('div', { className: 'ofm_pagehead' },
            h('div', { className: 'ofm_pagetitle' }, h('h2', null, t('sub.title'))),
            h(Pill, null, t('sub.accounts').replace('{n}', String(accounts.length)))),
          empty ? null : h('div', { className: 'ofm_row' },
            h(AtlasButton, { variant: 'primary', disabled: !!busy || panel.status !== 'ready',
              onClick: () => { setEditor({}); setError('') } }, t('sub.add')),
            h(AtlasButton, { variant: 'secondary', disabled: !!busy || panel.status !== 'ready', busy: busy === 'discover', onClick: discover },
              busy === 'discover' ? t('sub.working') : t('sub.discover')))),
        panel.status === 'loading' ? h(PanelSkeleton) : null,
        panel.error ? h(PanelError, { t, title: t('sub.loadFailed'), message: t('sub.operationFailed'), onRetry: panel.reload }) : null,
        error ? h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, error) : null,
        editor ? h(SubscriptionImport, {
          key: editor.provider ?? 'manual', t, localProvider: editor.provider, busy: !!busy,
          onImport: mutate, onCancel: () => setEditor(null),
        }) : null,
        candidates !== null ? h('section', { className: 'ofm_subcandidates', 'aria-label': t('sub.candidates') },
          h('b', null, t('sub.candidates')),
          candidates.length === 0 ? h('span', { className: 'ofm_note' }, t('sub.noCandidates'))
            : candidates.map(row => h('div', { key: row.id, className: 'ofm_directoryactions' },
              h('span', null, SUBSCRIPTION_PROVIDERS[row.provider]),
              h(Button, { disabled: !!busy, onClick: () => { setEditor({ provider: row.provider }); setError('') } }, t('sub.review'))))) : null,
        panel.status === 'ready' ? accounts.length
          ? accounts.map(account => h(SubscriptionAccount, { key: account.id, t, account, busy, mutate }))
          : editor ? null : h(PageState, { kind: 'empty', title: t('sub.empty'), detail: t('sub.emptyHint'),
            action: h('div', { className: 'ofm_pagebaractions' },
              h(AtlasButton, { variant: 'primary', disabled: !!busy, onClick: () => { setEditor({}); setError('') } }, t('sub.add')),
              h(AtlasButton, { variant: 'secondary', disabled: !!busy, busy: busy === 'discover', onClick: discover },
                busy === 'discover' ? t('sub.working') : t('sub.discover'))) }) : null)
    }

    /** The segmented level picker the two prompt savers share. */
    function LevelPicker(props) {
      const { t, levels, value, disabled, onChange } = props
      const labels = SAVER_LEVEL(t)
      return h('div', { className: 'ofm_seg', role: 'group' },
        levels.map(level => h('button', {
          key: level, type: 'button', disabled, 'aria-pressed': level === value ? 'true' : 'false',
          onClick: () => { if (!disabled && level !== value) onChange(level) },
        }, labels[level] ?? level)))
    }

    /** The savings bar: it grows into place once the first measurement lands, so
     *  the number reads as a measurement rather than as decoration. */
    function SavingsMeter(props) {
      const { t, percent } = props
      const [live, setLive] = useState(0)
      useEffect(() => {
        const timer = setTimeout(() => setLive(Math.max(0, Math.min(100, percent))), 60)
        return () => clearTimeout(timer)
      }, [percent])
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
        h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('saver.percent')),
          h('b', { className: 'ofm_kpivalue', style: { fontSize: 20 } }, `${percent}%`)),
        h('div', {
          className: 'ofm_meter', role: 'progressbar',
          'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': t('saver.percent'),
        }, h('i', { style: { width: `${live}%` } })))
    }

    /**
     * 省 Token: the three savers and what they have actually saved.
     *
     * Every control posts and then renders the host's own answer; nothing here
     * shows a switch state the settings file does not have. The dashboard reads
     * the measurement the host keeps, and says so explicitly when there is none —
     * an empty meter is not a claim that nothing was saved, it is the absence of a
     * measurement.
     */
    /**
     * 压缩上下文 (Headroom) — the one saver backed by an external service.
     *
     * Draft state on purpose: the URL and timeout are edited as a pair and
     * committed by one save, so inputs bound straight to the panel would fire a
     * POST per keystroke. The draft re-syncs whenever the server's answer
     * changes, which keeps a second tab from leaving stale text in the field.
     */
    function HeadroomCard({ t, saver, busy, onBusy, onError, onSaved }) {
      const stored = saver?.headroom ?? {}
      const fallback = { enabled: stored.enabled === true, url: stored.url ?? '', compressUserMessages: stored.compressUserMessages === true, timeoutMs: stored.timeoutMs ?? 3000 }
      const [draft, setDraft] = useState(null)
      useEffect(() => { setDraft({ ...fallback }) }, [stored.enabled, stored.url, stored.compressUserMessages, stored.timeoutMs])
      const value = draft ?? fallback
      const [probe, setProbe] = useState(null)
      const [probing, setProbing] = useState(false)

      const save = async patch => {
        onBusy('headroom')
        onError('')
        try {
          const answer = await post('/token-saver', patch)
          onSaved(answer.tokenSaver)
        } catch (failure) {
          onError(String(failure?.message ?? failure))
          showToast({ title: t('saver.failed'), body: String(failure?.message ?? failure), tone: 'warn', holdMs: 6000 })
        } finally { onBusy('') }
      }

      const test = async () => {
        setProbing(true)
        try {
          // The URL on the form, not the stored one: the page is asking whether
          // *this* address answers, and the stored value may not exist yet.
          const answer = await post('/token-saver/headroom-test', { url: value.url })
          setProbe(answer)
          showToast({ title: t('saver.headroomTest'), body: t('saver.headroomProbed'), holdMs: 2800 })
        } catch (failure) {
          setProbe({ ok: false, message: String(failure?.message ?? failure) })
        } finally { setProbing(false) }
      }

      const tone = probe === null ? '' : probe.ok === true ? 'ok' : 'err'
      const badge = probe === null ? t('saver.headroomUntested')
        : probe.ok === true ? t('saver.headroomOk') : t('saver.headroomFailed')

      return h('div', { className: 'ofm_panel ofm_rise' },
        h('div', { className: 'ofm_row' },
          h(Switch, {
            checked: value.enabled, label: t('saver.headroom'), disabled: busy !== '',
            onChange: () => { if (busy === '') { setDraft(current => ({ ...current, enabled: !current.enabled })); save({ headroom: { enabled: !value.enabled } }) } },
          }),
          h('span', { className: 'ofm_pill' },
            h('span', { className: 'ofm_dot ' + tone }),
            probe !== null && probing === true ? t('saver.headroomTesting') : badge),
          h(Button, { kind: 'ghost', disabled: busy !== '' || probing === true, onClick: test }, t('saver.headroomTest'))),
        h('p', { className: 'ofm_note' }, t('saver.headroomWhat')),
        probe !== null && typeof probe.message === 'string' && probe.message !== ''
          ? h('p', { className: 'ofm_note' }, probe.message)
          : null,
        h('div', { className: 'ofm_duo' },
          h('div', { className: 'ofm_field' },
            h('span', null, t('saver.headroomUrl')),
            h('input', {
              className: 'ofm_input', placeholder: t('saver.headroomUrlPlaceholder'), value: value.url,
              onChange: e => setDraft(current => ({ ...current, url: e.target.value })),
              onBlur: () => { if (busy === '' && value.url !== (stored.url ?? '')) save({ headroom: { url: value.url } }) },
            })),
          h('div', { className: 'ofm_field' },
            h('span', null, t('saver.headroomTimeout')),
            h('input', {
              className: 'ofm_input', inputMode: 'numeric', value: String(value.timeoutMs ?? 3000),
              onChange: e => setDraft(current => ({ ...current, timeoutMs: Number(e.target.value.replace(/\D/g, '')) || 0 })),
              onBlur: () => { if (busy === '' && value.timeoutMs !== (stored.timeoutMs ?? 3000)) save({ headroom: { timeoutMs: value.timeoutMs } }) },
            }))),
        h('div', { className: 'ofm_field' },
          h(Switch, {
            checked: value.compressUserMessages, label: t('saver.headroomUsers'), disabled: busy !== '',
            onChange: () => { if (busy === '') { setDraft(current => ({ ...current, compressUserMessages: !current.compressUserMessages })); save({ headroom: { compressUserMessages: !value.compressUserMessages } }) } },
          }),
          h('span', null, t('saver.headroomUsersHint'))))
    }

    function SaverPage(props) {
      const { t } = props
      const panel = usePanel(() => Promise.all([api('/token-saver'), api('/local-optimize')])
        .then(([saver, local]) => ({ saver, local })), [])
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [localUnconfirmed, setLocalUnconfirmed] = useState(false)
      const saver = panel.data?.saver
      const local = panel.data?.local
      const savings = saver?.savings ?? null

      const write = async (kind, action) => {
        setBusy(kind)
        setError('')
        try { await action() } catch (failure) {
          // The route refuses an unknown level with a 400 and a sentence naming
          // the legal ones; showing it is more useful than swallowing it.
          setError(String(failure?.message ?? failure))
          showToast({ title: t('saver.failed'), body: String(failure?.message ?? failure), tone: 'warn', holdMs: 6000 })
        } finally { setBusy('') }
      }
      const saveSaver = patch => write('saver', async () => {
        const answer = await post('/token-saver', patch)
        // The POST answer carries the stored switches; the measurement is the
        // host's own tally and is only served by the GET, so it is kept as-is.
        panel.patch(current => ({ ...current, saver: { ...answer.tokenSaver, savings: current.saver?.savings } }))
        showToast({ title: t('saver.saved'), body: t('saver.savedBody'), holdMs: 3200 })
      })
      const saveLocal = patch => write('local', async () => {
        setLocalUnconfirmed(false)
        const answer = await post('/local-optimize', patch)
        const next = answer?.localOptimize
        const switches = ['enabled', 'quota', 'prefix', 'title', 'suggestion', 'filepath']
        if (answer?.ok !== true || switches.some(key => typeof next?.[key] !== 'boolean')
          || Object.entries(patch).some(([key, value]) => next[key] !== value)) {
          setLocalUnconfirmed(true)
          return
        }
        panel.patch({ local: next })
        showToast({ title: t('saver.saved'), body: t('saver.savedBody'), holdMs: 3200 })
      })

      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('saver.title'), sub: t('saver.sub') },
          h('div', { className: 'ofm_pills' },
            h(EffectBadge, { t, kind: 'nextRequest' }),
            h(Pill, { strong: true, tone: saver?.enabled === false ? 'warn' : 'ok' },
              saver?.enabled === false ? t('agg.disabled') : t('agg.enabled')))),
        panel.status === 'loading' ? h(PanelSkeleton) : null,
        panel.status === 'error'
          ? h(PanelError, { t, title: t('saver.loadFailed'), message: panel.error, onRetry: panel.reload })
          : null,
        error === '' ? null : h('div', { className: 'ofm_callout ofm_error ofm_rise' }, h('div', null, error)),
        panel.status === 'ready'
          ? h(Fragment, null,
            // The master switch governs all three savers, so it stands on its own
            // above them: inside the prompt-shaping section it read as that
            // section's switch, which is the one thing it is not.
            h('div', { className: 'ofm_panel ofm_rise' },
              h('div', { className: 'ofm_row' },
                h(Switch, {
                  checked: saver.enabled !== false, label: t('saver.master'), disabled: busy !== '',
                  onChange: () => { if (busy === '') saveSaver({ enabled: saver.enabled === false }) },
                }),
                h('span', { className: 'ofm_note' }, t('saver.masterHint')))),
            h(Section, { title: t('saver.dashTitle'), hint: t('saver.dashHint') },
              savings === null
                ? h('p', { className: 'ofm_note' }, t('saver.noData'))
                : h('div', { className: 'ofm_panel ofm_rise' },
                  h('div', { className: 'ofm_stats' },
                    stat(`${fmtInt(savings.bytesBefore)} B`, t('saver.bytesBefore')),
                    stat(`${fmtInt(savings.bytesAfter)} B`, t('saver.bytesAfter')),
                    stat(`${fmtInt(savings.saved)} B`, t('saver.bytesSaved')),
                    stat(String(savings.blocks), t('saver.blocks')),
                    stat(String(savings.calls), t('saver.calls')),
                    stat(String(savings.promptCalls), t('saver.promptCalls'))),
                  savings.bytesBefore > 0
                    ? h(SavingsMeter, { t, percent: savings.percent })
                    : h('p', { className: 'ofm_note' }, t('saver.noData')),
                  savings.summary === undefined || savings.summary === ''
                    ? null
                    : h('p', { className: 'ofm_note' }, `${t('saver.report')} · ${savings.summary}`))),
            h(Section, { title: t('saver.promptTitle'), hint: t('saver.promptHint') },
              h('div', { className: 'ofm_panel ofm_rise' },
                h('div', { className: 'ofm_duo' },
                  h('div', { className: 'ofm_field' },
                    h('span', null, t('saver.caveman')),
                    h(LevelPicker, {
                      t, levels: saver.cavemanLevels ?? [], value: saver.prompts?.caveman, disabled: busy !== '',
                      onChange: level => saveSaver({ prompts: { caveman: level } }),
                    }),
                    h('span', null, t('saver.cavemanWhat'))),
                  h('div', { className: 'ofm_field' },
                    h('span', null, t('saver.ponytail')),
                    h(LevelPicker, {
                      t, levels: saver.ponytailLevels ?? [], value: saver.prompts?.ponytail, disabled: busy !== '',
                      onChange: level => saveSaver({ prompts: { ponytail: level } }),
                    }),
                    h('span', null, t('saver.ponytailWhat')))),
                h('p', { className: 'ofm_note' }, t('saver.voiceWarn')))),
            h(Section, { title: t('saver.rtk'), hint: t('saver.rtkWhat') },
              h('div', { className: 'ofm_panel ofm_rise' },
                h('div', { className: 'ofm_row' },
                  h(Switch, {
                    checked: saver.rtk === true, label: t('saver.rtk'), disabled: busy !== '',
                    onChange: () => { if (busy === '') saveSaver({ rtk: saver.rtk !== true }) },
                  })),
                h('p', { className: 'ofm_note' }, t('saver.rtkSafety')))),
            h(Section, { title: t('saver.headroomTitle'), hint: t('saver.headroomHint') },
              h(HeadroomCard, { t, saver, busy, onBusy: setBusy, onError: setError, onSaved: patched => {
                // The POST answer carries the stored switches; the measurement is
                // the GET's alone, exactly like the sibling saves.
                panel.patch(current => ({ ...current, saver: { ...patched, savings: current.saver?.savings } }))
                showToast({ title: t('saver.saved'), body: t('saver.savedBody'), holdMs: 3200 })
              } })),
            h(Section, { title: t('saver.localTitle'), hint: t('saver.localHint') },
              localUnconfirmed ? h('p', { className: 'ofm_note', role: 'status' }, t('saver.localUnconfirmed')) : null,
              h('div', { className: 'ofm_panel ofm_rise' },
                h('div', { className: 'ofm_row' },
                  h(Switch, {
                    checked: local.enabled !== false, label: t('saver.local.enabled'), disabled: busy !== '',
                    onChange: () => { if (busy === '') saveLocal({ enabled: local.enabled === false }) },
                  })),
                h('div', { className: 'ofm_duo' },
                  h('div', { className: 'ofm_field' },
                    h(Switch, {
                      checked: local.quota !== false, label: t('saver.local.quota'), disabled: busy !== '',
                      onChange: () => { if (busy === '') saveLocal({ quota: local.quota === false }) },
                    }),
                    h('span', null, t('saver.local.quotaHint'))),
                  h('div', { className: 'ofm_field' },
                    h(Switch, {
                      checked: local.prefix !== false, label: t('saver.local.prefix'), disabled: busy !== '',
                      onChange: () => { if (busy === '') saveLocal({ prefix: local.prefix === false }) },
                    }),
                    h('span', null, t('saver.local.prefixHint'))),
                  h('div', { className: 'ofm_field' },
                    h(Switch, {
                      checked: local.title !== false, label: t('saver.local.title'), disabled: busy !== '',
                      onChange: () => { if (busy === '') saveLocal({ title: local.title === false }) },
                    }),
                    h('span', null, t('saver.local.titleHint'))),
                  h('div', { className: 'ofm_field' },
                    h(Switch, {
                      checked: local.suggestion !== false, label: t('saver.local.suggestion'), disabled: busy !== '',
                      onChange: () => { if (busy === '') saveLocal({ suggestion: local.suggestion === false }) },
                    }),
                    h('span', null, t('saver.local.suggestionHint'))),
                  h('div', { className: 'ofm_field' },
                    h(Switch, {
                      checked: local.filepath !== false, label: t('saver.local.filepath'), disabled: busy !== '',
                      onChange: () => { if (busy === '') saveLocal({ filepath: local.filepath === false }) },
                    }),
                    h('span', null, t('saver.local.filepathHint')))))))
          : null)
    }

    /** The chain editor's member picker: searchable, and it shows the lane and
     *  the vision flag, because those are what decide a chain's order. */
    function ModelPicker(props) {
      const { t, models, chosen, onPick } = props
      const [query, setQuery] = useState('')
      const lanes = LANE_LABEL(t)
      const needle = query.trim().toLowerCase()
      const rows = models
        .filter(row => needle === '' || `${row.id} ${row.name}`.toLowerCase().includes(needle))
        .slice(0, 60)
      return h('div', { className: 'ofm_panel' },
        h('div', { className: 'ofm_paneltitle' }, t('routing.pickModel')),
        h('div', { className: 'ofm_row' },
          h('div', { className: 'ofm_field', style: { flex: '1 1 200px' } },
            h('span', null, t('routing.pickModel')),
            h('input', { className: 'ofm_input', value: query, placeholder: t('routing.searchModel'), onChange: event => setQuery(event.target.value) }))),
        rows.length === 0
          ? h('p', { className: 'ofm_note' }, t('routing.noModel'))
          : h('div', { className: 'ofm_picklist' }, rows.map(row => h('button', {
            key: row.id, type: 'button', className: 'ofm_pickrow',
            'aria-pressed': chosen.includes(row.id) ? 'true' : 'false',
            onClick: () => onPick(row.id),
          },
          h('span', { className: 'ofm_pickhead' }, h('b', { title: row.name }, row.name ?? row.id)),
          h('span', { className: 'ofm_pickmeta' },
            h('span', { className: 'ofm_id' }, row.id),
            h('span', { className: 'ofm_tag' }, lanes[row.channel] ?? row.channel),
            row.contextWindow > 0 ? h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(row.contextWindow)}`) : null,
            row.maxOutput > 0 ? h('span', { className: 'ofm_tag' }, `${t('tag.output')} ${kilo(row.maxOutput)}`) : null,
            row.vision === true ? h('span', { className: 'ofm_tag' }, t('tag.vision')) : null)))))
    }

    function ChainCapacity({ capacity, t }) {
      if (!capacity) return null
      return h('div', { className: 'ofm_tags', 'aria-label': t('routing.capacity') },
        h('span', { className: 'ofm_note' }, t('routing.capacity')),
        h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(capacity.contextWindow)}`),
        h('span', { className: 'ofm_tag' }, `${t('tag.output')} ${kilo(capacity.maxOutput)}`),
        h('span', { className: 'ofm_tag' }, capacity.vision ? t('tag.vision') : t('tag.text')))
    }

    /**
     * The chain editor.
     *
     * The member list is ordered and the order is the chain, so it is edited in
     * place (add / remove / move) rather than through a free-text field: a typo in
     * a text field is a link that silently never resolves, and the host has no way
     * to tell "you meant this model" from "this model is gone".
     */
    const strategyLabels = t => ({
      fallback: t('routing.strategy.fallback'),
      'round-robin': t('routing.strategy.roundRobin'),
      smart: t('routing.strategy.smart'),
      usage: t('routing.strategy.usage'),
      pace: t('routing.strategy.pace'),
    })
    function ChainEditor(props) {
      const { t, chain, models, onSave, onCancel } = props
      const [name, setName] = useState(chain.name ?? '')
      const [strategy, setStrategy] = useState(['fallback', 'round-robin', 'smart', 'usage', 'pace'].includes(chain.strategy) ? chain.strategy : 'fallback')
      const [stickyLimit, setStickyLimit] = useState(String(chain.stickyLimit ?? 1))
      const [enabled, setEnabled] = useState(chain.enabled !== false)
      const [members, setMembers] = useState(Array.isArray(chain.models) ? chain.models : [])
      const [picking, setPicking] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const nameField = useRef(null)
      useLayoutEffect(() => { nameField.current?.focus() }, [])
      const byId = new Map(models.map(row => [row.id, row]))
      const lanes = LANE_LABEL(t)
      const preview = useAsync(() => members.length
        ? post('/combos/preview', { models: members })
        : Promise.resolve({ capacity: null }), [members, models])

      const move = (index, delta) => setMembers(current => {
        const next = [...current]
        const target = index + delta
        if (target < 0 || target >= next.length) return current
        const [row] = next.splice(index, 1)
        next.splice(target, 0, row)
        return next
      })
      const submit = async () => {
        setBusy(true)
        setError('')
        try {
          const limit = Number(stickyLimit)
          await onSave({
            ...chain.id === undefined ? {} : { id: chain.id },
            name,
            models: members,
            strategy,
            stickyLimit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1,
            enabled,
          })
        } catch (failure) { setError(String(failure?.message ?? failure)) } finally { setBusy(false) }
      }

      return h('div', { className: 'ofm_panel ofm_rise' },
        h('div', { className: 'ofm_row' },
          h('div', { className: 'ofm_field', style: { flex: '1 1 180px' } },
            h('span', null, t('routing.name')),
            h('input', {
              ref: nameField, className: 'ofm_input', 'aria-label': t('routing.name'), value: name,
              placeholder: t('routing.namePlaceholder'), disabled: busy,
              onChange: event => setName(event.target.value),
            })),
          h('div', { className: 'ofm_field' },
            h('span', null, t('routing.strategy')),
            h('select', {
              className: 'ofm_input', value: strategy, disabled: busy,
              onChange: event => { if (!busy) setStrategy(event.target.value) },
            }, Object.entries(strategyLabels(t))
              .map(([value, label]) => h('option', { key: value, value }, label)))),
          strategy === 'round-robin'
            ? h('div', { className: 'ofm_field' },
              h('span', null, t('routing.stickyLimit')),
              h('input', {
                className: 'ofm_input', type: 'number', min: 1, max: 100, style: { width: 96 },
                value: stickyLimit, disabled: busy,
                onChange: event => setStickyLimit(event.target.value),
              }))
            : null,
          h(Switch, {
            checked: enabled, label: t('routing.enabled'), disabled: busy,
            onChange: () => { if (!busy) setEnabled(value => !value) },
          })),
        strategy === 'round-robin' ? h('p', { className: 'ofm_note' }, t('routing.stickyHint')) : null,
        h('div', { className: 'ofm_paneltitle' }, t('routing.members'),
          h('span', { className: 'ofm_sec_hint' }, t('routing.memberCount').replace('{n}', String(members.length)))),
        members.length === 0
          ? h('p', { className: 'ofm_note' }, t('routing.memberEmpty'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, members.map((id, index) => {
            const row = byId.get(id)
            return h('div', { key: `${id}#${index}`, className: 'ofm_member' },
              h('span', { className: 'ofm_id', title: id }, row?.name ?? id),
              h('span', { className: 'ofm_tag' }, lanes[row?.channel] ?? ''),
              row?.contextWindow > 0 ? h('span', { className: 'ofm_tag' }, `${t('tag.context')} ${kilo(row.contextWindow)}`) : null,
              miniBtn('↑', () => move(index, -1), { disabled: busy || index === 0, title: t('routing.moveUp') }),
              miniBtn('↓', () => move(index, 1), { disabled: busy || index === members.length - 1, title: t('routing.moveDown') }),
              miniBtn(t('routing.removeMember'), () => setMembers(current => current.filter((_, at) => at !== index)), { danger: true, disabled: busy }))
          })),
        preview.status === 'error'
          ? h('p', { className: 'ofm_note' }, t('routing.capacityUnavailable'))
          : preview.status === 'loading' && members.length ? h('p', { className: 'ofm_note' }, t('loading'))
            : h(ChainCapacity, { capacity: preview.data?.capacity, t }),
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'ghost', disabled: busy, onClick: () => setPicking(value => !value) }, picking ? t('routing.cancel') : t('routing.addMember'))),
        picking ? h(ModelPicker, { t, models, chosen: members, onPick: id => setMembers(current => [...current, id]) }) : null,
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'primary', disabled: busy || name.trim() === '' || members.length === 0, onClick: submit }, t('routing.save')),
          h(Button, { kind: 'ghost', disabled: busy, onClick: onCancel }, t('routing.cancel'))),
        error === '' ? null : h('div', { className: 'ofm_callout ofm_error' },
          h('div', null, h('b', null, t('routing.failed')), h('div', null, error))))
    }

    /**
     * One stored chain.
     *
     * A chain that resolves to nothing right now is *not* an error state: the host
     * keeps such a chain on purpose, because a link that reaches an EAC model is
     * still correct on a day that lane is closed, and rewriting the user's chain
     * for them is worse than showing it as unavailable. So the card names the
     * members that are not in the roster and says the chain is kept as written —
     * which is the difference between "your chain is fine" and "your chain is
     * broken", and the user is the only one who can tell which one it is.
     */
    function ChainCard(props) {
      const { t, chain, resolved, missing, lookup, onEdit, onDelete, confirming, index, capacity } = props
      const lanes = LANE_LABEL(t)
      const usable = chain.enabled !== false && resolved.length > 0
      return h('div', { className: 'ofm_card ofm_rise', style: { animationDelay: `${Math.min(index, 8) * 22}ms` } },
        h('div', { className: 'ofm_cardhead' },
          h('span', { className: 'ofm_cardname', title: chain.name }, chain.name),
          h(Pill, { tone: usable ? 'ok' : 'warn' }, usable ? t('routing.usable') : t('routing.notUsable'))),
        h('div', { className: 'ofm_metrics' },
          h('span', null, chain.id),
          h('span', null, strategyLabels(t)[chain.strategy] ?? strategyLabels(t).fallback),
          h('span', null, t('routing.memberCount').replace('{n}', String((chain.models ?? []).length)))),
        h(ChainCapacity, { capacity, t }),
        h('div', { className: 'ofm_row' },
          h('span', { className: 'ofm_note' }, t('routing.resolved')),
          resolved.length === 0
            ? h('span', { className: 'ofm_note' }, '—')
            : resolved.map(id => h('span', { key: id, className: 'ofm_tag' }, `${lookup.get(id)?.name ?? id} · ${lanes[lookup.get(id)?.channel] ?? ''}`))),
        missing.length === 0
          ? null
          : h(Fragment, null,
            h('p', { className: 'ofm_note' }, t('routing.missing').replace('{ids}', missing.join(', '))),
            h('p', { className: 'ofm_note' }, t('routing.notUsableWhy'))),
        h('div', { className: 'ofm_row' },
          miniBtn(t('routing.edit'), onEdit),
          onDelete === undefined ? null : miniBtn(confirming === true ? t('routing.deleteConfirm') : t('routing.delete'), onDelete, { danger: true })))
    }

    /**
     * 路由: the stored fallback chains and their editor.
     *
     * The resolution shown per chain is derived from the model list this page
     * already holds — the same intersection the host uses to build the virtual
     * catalog row — so it survives a reload, and the `usable` array a save answers
     * with is preferred when it is there.
     */
    function RoutingPage(props) {
      const { t } = props
      const panel = usePanel(() => api('/combos'), [])
      const [editing, setEditing] = useState(null)
      const [confirm, setConfirm] = useState('')
      const [ioBusy, setIoBusy] = useState('')
      const [ioError, setIoError] = useState('')
      const importInput = useRef(null)
      const createTrigger = useRef(null)
      const editorTrigger = useRef(null)
      const closeEditor = () => setEditing(null)
      useLayoutEffect(() => {
        if (editing || !editorTrigger.current) return
        const previous = editorTrigger.current
        editorTrigger.current = null
        const target = previous.isConnected ? previous : createTrigger.current
        target?.focus({ preventScroll: true })
      }, [editing])
      const downloads = useRef(new Map())
      const chains = panel.data?.combos ?? []
      const models = panel.data?.models ?? []
      const lookup = useMemo(() => new Map(models.map(row => [row.id, row])), [models])

      useEffect(() => () => {
        for (const [url, timer] of downloads.current) {
          clearTimeout(timer)
          URL.revokeObjectURL(url)
        }
        downloads.current.clear()
      }, [])

      const resolvedOf = chain => {
        const answered = (panel.data?.usable ?? []).find(row => row.id === chain.id)
        if (answered !== undefined) return answered.models
        return (chain.models ?? []).filter(id => lookup.has(id))
      }
      const missingOf = chain => (chain.models ?? []).filter(id => !lookup.has(id))
      const save = async row => {
        // The whole list is written back, because that is the route's shape: it
        // normalizes and replaces. An edit keeps its id, so a rename never changes
        // the model id a client may already be pinned to.
        const known = chains.some(chain => chain.id === row.id)
        const rows = known ? chains.map(chain => chain.id === row.id ? row : chain) : [...chains, row]
        const answer = await post('/combos', { combos: rows })
        panel.patch({ combos: answer.combos, usable: answer.usable })
        panel.reload()
        closeEditor()
        showToast({ title: t('routing.saved'), body: t('routing.savedBody'), holdMs: 3200 })
      }
      const remove = async id => {
        const answer = await post('/combos', { combos: chains.filter(chain => chain.id !== id) })
        panel.patch({ combos: answer.combos, usable: answer.usable })
        panel.reload()
        setConfirm('')
        showToast({ title: t('routing.saved'), body: t('routing.savedBody'), holdMs: 3200 })
      }
      const exportFile = () => {
        if (ioBusy !== '') return
        setIoBusy('export'); setIoError('')
        try {
          const blob = new Blob([JSON.stringify({ format: 'ofm-combos/v1', combos: chains }, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          try {
            const link = document.createElement('a')
            link.href = url
            link.download = `ofm-combos-${new Date().toISOString().slice(0, 10)}.json`
            link.click()
            const timer = setTimeout(() => { URL.revokeObjectURL(url); downloads.current.delete(url) }, 60_000)
            downloads.current.set(url, timer)
          } catch (error) {
            URL.revokeObjectURL(url)
            throw error
          }
          showToast({ title: t('routing.ioExport'), body: t('routing.ioExported'), holdMs: 3200 })
        } catch (error) {
          setIoError(t('routing.ioExportFailed'))
        } finally {
          setIoBusy('')
        }
      }
      const importFile = event => {
        const selected = event.target.files?.[0]
        event.target.value = ''
        if (!selected || ioBusy !== '') return
        setIoBusy('import'); setIoError('')
        return (async () => {
          try {
            if (selected.size > 2 * 1024 * 1024) { setIoError(t('routing.ioTooBig')); return }
            let payload
            try { payload = JSON.parse((await selected.text()).replace(/^\uFEFF/, '')) } catch {
              setIoError(t('routing.ioInvalid')); return
            }
            const rows = payload?.format === 'ofm-combos/v1' && Array.isArray(payload.combos)
              ? payload.combos
              : Array.isArray(payload) ? payload : null
            if (rows === null || rows.some(row => row === null || typeof row !== 'object'
              || typeof row.name !== 'string' || row.name.trim() === ''
              || !Array.isArray(row.models) || row.models.length === 0
              || row.models.length > 1000
              || row.models.some(id => typeof id !== 'string' || id.trim() === '' || id.length > 300))) {
              setIoError(t('routing.ioInvalid')); return
            }
            if (!window.confirm(t('routing.ioConfirm').replace('{n}', String(chains.length)))) return
            const answer = await post('/combos', { combos: rows })
            panel.patch({ combos: answer.combos, usable: answer.usable })
            panel.reload()
            showToast({ title: t('routing.ioImport'), body: t('routing.ioImported').replace('{n}', String(answer.combos.length)), holdMs: 3200 })
          } catch (error) {
            setIoError(t('routing.ioImportFailed').replace('{reason}', String(error?.message ?? error)))
          } finally {
            setIoBusy('')
          }
        })()
      }
      // A fresh chain is the same editor with an empty draft: the fields, the
      // member list and the validation are identical, only the id is absent.
      const blank = { name: '', models: [], strategy: 'fallback', stickyLimit: 1, enabled: true }

      return h('div', { className: 'ofm_page' },
        h('div', { className: 'ofm_pagebar' }, h('p', null, t('routing.sub')),
          panel.status === 'ready' ? h('button', { ref: createTrigger, type: 'button', className: 'ofm_atlasbutton',
            'data-variant': 'primary', disabled: editing !== null, onClick: event => {
              editorTrigger.current = event.currentTarget
              setEditing({ chain: blank })
            } }, t('routing.newChain')) : null),
        panel.status === 'loading' ? h(PanelSkeleton) : null,
        panel.status === 'error'
          ? h(PanelError, { t, title: t('routing.loadFailed'), message: panel.error, onRetry: panel.reload })
          : null,
        panel.status === 'ready'
          ? h(Section, { title: t('routing.title'), hint: t('routing.chainsHint') },
            h('div', { className: 'ofm_row' },
              h(EffectBadge, { t, kind: 'live' }), h('span', { className: 'ofm_note' }, t('routing.chains') + ' ' + chains.length)),
            ioError === '' ? null : h('div', { className: 'ofm_callout ofm_error', role: 'alert' }, ioError),
            // The editor renders full width above the list rather than inside a
            // grid cell: a chain's member list and its picker need the room, and a
            // form squeezed into a 252 px column is a form nobody can order.
            editing !== null
              ? h(ChainEditor, {
                t, models, chain: editing.chain,
                onSave: save, onCancel: closeEditor,
              })
              : chains.length === 0 ? h(PageState, { kind: 'empty', compact: true, title: t('routing.empty'), detail: t('routing.emptyHint') }) : null,
            chains.length === 0 ? null : h('div', { className: 'ofm_grid' }, chains.map((chain, index) => h(ChainCard, {
              key: chain.id, t, index, chain, lookup,
              resolved: resolvedOf(chain), missing: missingOf(chain),
              capacity: (panel.data?.usable ?? []).find(row => row.id === chain.id),
              confirming: confirm === chain.id,
              onEdit: event => { editorTrigger.current = event.currentTarget; setEditing({ chain }) },
              onDelete: () => { if (confirm === chain.id) void remove(chain.id); else setConfirm(chain.id) },
            }))),
            confirm === '' ? null : h('p', { className: 'ofm_note' }, t('routing.deleteWarn')),
            h('details', { className: 'ofm_catalogpool' },
              h('summary', null, t('routing.fileActions')),
              h('p', { className: 'ofm_note' }, t('routing.ioNote')),
              h('div', { className: 'ofm_row' },
                h(Button, { kind: 'ghost', disabled: ioBusy !== '', busy: ioBusy === 'export', onClick: exportFile }, t('routing.ioExport')),
                h(Button, { kind: 'ghost', disabled: ioBusy !== '', busy: ioBusy === 'import', onClick: () => importInput.current?.click() }, t('routing.ioImport')),
                h('input', { ref: importInput, type: 'file', hidden: true, disabled: ioBusy !== '', accept: '.json,application/json', onChange: importFile }))))
          : null)
    }

    // ── settings page ─────────────────────────────────────────────────────────
    function usePanelSession() {
      const generation = useRef(0)
      const permission = useRef(null)
      const invalidateAll = useRef(null)
      const [blocked, setBlocked] = useState(null)
      const block = useCallback(status => {
        generation.current += 1
        invalidateAll.current()
        permission.current = { status, recovering: false, denied: permission.current?.recovering === true }
        setBlocked(permission.current)
      }, [])
      const session = { generation, block }
      const summary = useAsync(() => api('/summary'), [], true, session)
      const stats = useAsync(() => api('/stats'), [], true, session)
      const eac = useAsync(() => api('/eac/status', { timeout: 20_000 }), [], false, session)
      invalidateAll.current = () => { summary.invalidate(); stats.invalidate(); eac.invalidate() }

      const reconnect = useCallback(async () => {
        if (permission.current?.recovering) return
        const recovery = permission.current
        if (recovery) {
          generation.current += 1
          invalidateAll.current()
          permission.current = { status: recovery.status, recovering: true }
          setBlocked(permission.current)
        }
        const epoch = generation.current
        const [ready] = await Promise.all([summary.reload(), stats.reload(), eac.reload()])
        if (!recovery || epoch !== generation.current) return
        permission.current = ready ? null : { status: recovery.status, recovering: false, failed: true }
        setBlocked(permission.current)
      }, [summary.reload, stats.reload, eac.reload])
      useEffect(() => {
        if (blocked) return
        const timer = setInterval(() => { if (!permission.current) void eac.reload() }, 60_000)
        return () => clearInterval(timer)
      }, [blocked, eac.reload])
      const reloadSummary = useCallback(() => permission.current ? false : summary.reload(), [summary.reload])
      const reloadStats = useCallback(() => permission.current ? false : stats.reload(), [stats.reload])
      const reloadEac = useCallback(() => permission.current ? false : eac.reload(), [eac.reload])
      return {
        summary: { ...summary, reload: reloadSummary }, stats: { ...stats, reload: reloadStats },
        eac: { ...eac, reload: reloadEac }, blocked, reconnect, generation, block,
      }
    }

    function SettingsPage(props) {
      const [language, setLanguage] = useState(pluginLanguage)
      const t = props.t ?? pluginTranslator(language)
      const selectLanguage = value => {
        writePreference(LANGUAGE_KEY, value)
        setLanguage(value)
      }
      const [busy, setBusy] = useState(false)
      const [benches, setBenches] = useState({})
      const { summary, stats, eac, blocked, reconnect, generation, block } = usePanelSession()
      const disclaimer = useAsync(() => api('/disclaimer'), [])
      const eacAuth = eac.data
      const eacState = { status: eac.status, httpStatus: eac.httpStatus, reload: eac.reload }
      const eacLogin = useEacLogin({ t, summary, refreshStatus: eac.reload, generation, suspended: Boolean(blocked) })

      const apply = async (patch, options) => {
        const epoch = generation.current
        setBusy(true)
        try {
          const result = await post('/settings', patch)
          if (epoch !== generation.current) return false
          if (options?.syncFields) {
            summary.patch(snapshot => {
              const confirmed = Object.fromEntries(Object.keys(patch).map(key => [key, result?.settings?.[key] ??
                (key === 'forward' ? { ...snapshot.settings?.forward, ...patch.forward } : patch[key])]))
              return { ...snapshot, settings: { ...snapshot.settings, ...confirmed } }
            })
          }
          summary.reload(); stats.reload()
          return true
        } catch (error) {
          // The route can refuse a patch — a routable forward bind, for one — and a
          // rejection nobody shows is a button that appears to do nothing.
          if (!options?.syncFields) showToast({ title: t('settings.failed'), body: String(error?.message ?? error), tone: 'warn' })
          return false
        } finally { setBusy(false) }
      }
      const bench = async model => {
        setBenches(current => ({ ...current, [model.id]: { running: true } }))
        try {
          // 默认档（balanced）而不是 deep：测速要回答的是“这个模型日常多快”，
          // 默认档就是日常档；deep 每次最多烧 32K 输出 token，且经常把固定
          // bench 会话自己打到 429。
          // The backend owns the 300s total budget; leave 30s for its final response.
          const result = await post('/bench', { model: model.id }, 330_000)
          setBenches(current => ({ ...current, [model.id]: { running: false, result: t('bench.result').replace('{ttft}', result.ttftMs).replace('{tps}', result.tokensPerSecond ?? '—').replace('{reasoning}', result.reasoningTokens ?? '—') + (result.persisted === false ? ' · ' + t('bench.notSaved') : '') } }))
          summary.reload()
        } catch (error) {
          const detail = String(error?.message ?? error)
          const status = Number(error?.status)
          const reason = summary.data?.bun === false ? t('bench.reason.bun')
            : status === 429 ? t('bench.reason.rate')
              : status === 404 || /unknown model/i.test(detail) ? t('bench.reason.model')
                : /timeout|timed out|abort/i.test(detail) ? t('bench.reason.timeout')
                  : /fetch failed|econn|enotfound|eai_again|network|socket|connect/i.test(detail) ? t('bench.reason.network')
                    : t('bench.reason.generic')
          setBenches(current => ({ ...current, [model.id]: { running: false, failure: { reason, detail } } }))
          summary.reload()
        }
      }

      const data = summary.data
      return h(Shell, {
        t, data, summary, stats, generation, authStatus: blocked?.status, recovering: blocked?.recovering,
        recoveryFailed: blocked?.failed, recoveryDenied: blocked?.denied, reconnect,
        eacAuth, eacState, eacLogin, language, selectLanguage, disclaimer, onSessionExpired: block,
        busy, setBusy, apply, bench, benches, ctx: props.ctx,
      })
    }

    const WORKSPACE_CSS = `
      .who{min-width:0}
      .who .name,.nm .n,.lib-path{white-space:normal!important;overflow-wrap:anywhere;overflow:visible!important;text-overflow:clip!important}
      .lib-path{height:auto!important;max-width:100%;text-align:left}
      .sheet .grid{grid-template-columns:repeat(auto-fill,minmax(min(220px,100%),1fr))!important}
      .sheet .tile{height:auto;min-height:34px;padding-top:6px;padding-bottom:6px}
      .sheet .kind,.row-head{flex-wrap:wrap}
      .row-head .label{min-width:0;white-space:normal;overflow-wrap:anywhere}
      input,select,textarea{min-width:0;max-width:100%;box-sizing:border-box}
      :root[data-ofm-external-controls] body:not(.side-nav) #nav button{min-height:40px!important;min-width:40px!important}
      @media(max-width:650px){
        :root[data-ofm-external-controls] body:not(.side-nav) > .top > .brand{display:none!important}
        :root[data-ofm-external-controls] body:not(.side-nav) #nav{
          display:grid!important;grid-template-columns:repeat(auto-fit,minmax(40px,1fr));align-items:stretch;
        }
        :root[data-ofm-external-controls] body:not(.side-nav) #nav button{
          min-width:40px;max-width:100%;height:auto!important;min-height:40px;padding-inline:2px!important;
          white-space:normal;overflow-wrap:anywhere;
        }
      }
      @media(max-width:440px){
        .row{flex-wrap:wrap;align-items:flex-start}
        button.text{white-space:normal;overflow-wrap:anywhere;max-width:100%}
        #view-sessions .who{flex:1 1 140px}
      }
    `

    function WorkspaceIcon({ name }) {
      const paths = {
        expand: ['M8 3H5a2 2 0 0 0-2 2v3', 'M16 3h3a2 2 0 0 1 2 2v3', 'M21 16v3a2 2 0 0 1-2 2h-3', 'M8 21H5a2 2 0 0 1-2-2v-3'],
        close: ['M18 6 6 18', 'm6 6 12 12'],
        refresh: ['M3 12a9 9 0 0 1 15.36-6.36L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-15.36 6.36L3 16', 'M8 16H3v5'],
        settings: ['M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z'],
      }
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        (paths[name] ?? []).map((d, i) => h('path', { key: i, d })),
        name === 'settings' ? h('circle', { cx: 12, cy: 12, r: 3 }) : null)
    }

    const optionalWorkbenchRequest = (path, body, timeout = 30_000) => body === undefined
      ? api(path, { timeout, cache: 'no-store' }) : post(path, body, timeout)

    const nativePageFailure = reason => /^[A-Z][A-Z0-9_]{1,100}$/.test(reason?.message) ? reason.message : 'PAGE_REQUEST_FAILED'
    const nativePagesRequest = async (path, body, signal, timeoutMs = 35_000) => {
      const timeout = AbortSignal.timeout(timeoutMs)
      const response = await fetch(API + path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      const value = await response.json().catch(() => {
        if (response.ok) throw new Error('PAGE_RESPONSE_INVALID')
        return null
      })
      if (!response.ok) {
        const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(value?.error) ? value.error
          : response.status === 401 ? 'PAGE_UNAUTHORIZED'
            : response.status === 403 ? 'PAGE_FORBIDDEN'
              : 'PAGE_REQUEST_FAILED'
        throw Object.assign(new Error(code), { status: response.status })
      }
      return value
    }

    const nativeOpen = session => ['pending', 'waiting'].includes(session?.state)
    const nativeSession = ({ transactionId, nonce, callbackUri }) => ({ transactionId, nonce, ...callbackUri ? { callbackUri } : {} })
    const nativeKey = row => row.packageId + ':' + row.providerId
    const nativeCall = (channel, method, params = {}, signal) => nativePagesRequest('/native/rpc', {
      ...channel ? { packageId: channel.packageId, providerId: channel.providerId } : {}, method, params,
    }, signal, method === 'auth.begin' || method === 'auth.step' ? 660_000 : 60_000)

    function nativeState(t, state) {
      return ({
        ready: t('chan.state.on'), disabled: t('chan.state.closed'), 'logged-out': t('chan.state.off'),
        pending: t('chan.state.off'), waiting: t('connect.pending'), expired: t('connect.expired'),
        completed: t('connect.complete'), cancelled: t('connect.cancelled'), failed: t('connect.actionError'),
      })[state] ?? t('atlas.unknown')
    }

    function nativeMethodName(t, { id, kind, label, inputSchema }) {
      if (t.locale?.startsWith('en') || /[\u3400-\u9fff]/.test(label)) return label
      if (id.endsWith('-pat')) return t('connect.pat')
      if (id === 'api-key' || kind === 'api-key') return t('agg.auth.apiKey')
      if (id === 'session-json') return t('connect.sessionJson')
      if (inputSchema?.properties?.selection) return t('connect.signInFile')
      if (id === 'sms') return t('connect.smsLogin')
      if (id === 'public' || id === 'visitor') return t('connect.visitorLogin')
      if (kind === 'device-code') return t('connect.deviceLogin')
      if (kind === 'browser' || kind === 'oauth-pkce') {
        const profile = {
          __proto__: null,
          'browser-plan': t('connect.planKey'),
          'browser-default': t('connect.defaultKey'),
          'browser-enterprise': t('connect.enterpriseLogin'),
          'google-oauth': 'Google',
          'zai-oauth': 'z.ai',
          'builder-id': 'AWS Builder ID',
          'identity-center': 'IAM Identity Center',
          portal: 'Google / GitHub',
        }[id] ?? (id.endsWith('-enterprise-browser') ? t('connect.enterpriseLogin') : /^trae-.+-browser$/.test(id) ? t('connect.personalLogin') : '')
        return profile ? t('connect.browserLogin') + ' · ' + profile : t('connect.browserLogin')
      }
      return t('connect.manualLogin')
    }

    function nativeSecretField(methodId, id, field) {
      const name = id.replace(/[^a-z0-9]/gi, '').toLowerCase()
      return field.type === 'string' && (field.writeOnly === true ||
        /^(password|secret|token|credential)$/i.test(field.format ?? '') ||
        /^(key|apikey|accesskey|privatekey|ptkey|pat|psid(ts)?|devicerefresh|session(json|id)?|authorization|code|otp|pin|verificationcode|authorizationcode|oauthcode)$/.test(name) ||
        /(password|passphrase|secret|token|cookie|credential)$/.test(name) ||
        name === 'value' && methodId === 'manual-callback-or-token')
    }

    function nativeInput(methodId, fields, form) {
      const input = {}
      for (const [id, field] of fields) {
        const value = form.get(id)
        if (id === 'selection') continue
        if (field.type === 'string' && value) input[id] = value
        else if (field.type === 'boolean' && value) input[id] = value === 'true'
        else if (['number', 'integer'].includes(field.type) && value) {
          const number = Number(value)
          if (!Number.isFinite(number) || field.type === 'integer' && !Number.isInteger(number)) throw new Error('INPUT_INVALID')
          input[id] = number
        } else if (field.default !== undefined && !nativeSecretField(methodId, id, field)) input[id] = field.default
      }
      return input
    }

    function NativeSignIn({ t, channel, account, disabled, onChanged, onDenied }) {
      const methods = channel.authMethods ?? []
      const [methodId, setMethodId] = useState(() => methods.find(row => row.available)?.method.id ?? '')
      const [session, setSession] = useState(null)
      const [presentation, setPresentation] = useState(null)
      const [busy, setBusy] = useState(false)
      const [problem, setProblem] = useState(null)
      const ticket = useRef(null), request = useRef(null), form = useRef(null)
      const authSection = useRef(null), focusIntent = useRef(null)
      const active = nativeOpen(session)
      const method = methods.find(row => row.method.id === methodId && row.available)?.method
      const schema = session ? presentation?.inputSchema : method?.inputSchema
      const fields = Object.entries(schema?.properties ?? {})
      const unsupported = fields.some(([, field]) => !['string', 'boolean', 'integer', 'number'].includes(field.type))
      const latestDenied = useRef(onDenied)
      latestDenied.current = onDenied
      const cancelSession = value => nativeCall(channel, 'auth.cancel', nativeSession(value)).catch(() => {})
      useEffect(() => {
        const releaseFocus = event => {
          if (event.type === 'focusin' && event.target === document.body) return
          if (!focusIntent.current?.origin.contains(event.target)) focusIntent.current = null
        }
        document.addEventListener('focusin', releaseFocus)
        document.addEventListener('pointerdown', releaseFocus, true)
        return () => {
          document.removeEventListener('focusin', releaseFocus)
          document.removeEventListener('pointerdown', releaseFocus, true)
          request.current?.abort()
          request.current = null
          if (nativeOpen(ticket.current)) void cancelSession(ticket.current)
        }
      }, [])

      const run = async (op, input = {}) => {
        if (disabled || request.current || op === 'begin' && !method || op !== 'begin' && !nativeOpen(ticket.current)) return
        const controller = new AbortController()
        request.current = controller
        setBusy(true); setProblem(null)
        const current = () => request.current === controller && !controller.signal.aborted
        try {
          const params = op === 'begin'
            ? { methodId, input, ...account ? { accountRef: account.accountRef, expectedRevision: account.revision } : {} }
            : { ...nativeSession(ticket.current), ...op === 'step' ? { input } : {} }
          const next = op === 'presentation' ? ticket.current : await nativeCall(channel, 'auth.' + op, params, controller.signal)
          if (!current()) { if (nativeOpen(next)) void cancelSession(next); return }
          ticket.current = next
          setSession(next)
          setPresentation(null)
          if (nativeOpen(next)) {
            const value = await nativeCall(channel, 'auth.presentation', nativeSession(next), controller.signal)
            if (current()) setPresentation(value)
          } else if (next.state === 'completed') onChanged()
        } catch (error) {
          if (!current()) return
          setProblem(connectionIssue(t, error, t('connect.actionError')))
          if (error.status === 401) { latestDenied.current(error); return }
          if (!nativeOpen(ticket.current)) return
          try {
            const actual = await nativeCall(channel, 'auth.get', nativeSession(ticket.current), controller.signal)
            if (current() && !nativeOpen(actual)) {
              ticket.current = actual; setSession(actual); setPresentation(null)
              if (actual.state === 'completed') { setProblem(null); onChanged() }
            }
          } catch { /* Keep the authorization error visible. */ }
        } finally {
          if (current()) { request.current = null; setBusy(false) }
        }
      }
      useEffect(() => {
        if (disabled || !active || busy || problem || !presentation?.pollIntervalMs || schema?.required?.length) return
        const timer = setTimeout(() => void run('step'), Math.max(1000, Math.min(presentation.pollIntervalMs, 30_000)))
        return () => clearTimeout(timer)
      }, [session, busy, problem, presentation, disabled])

      const submit = async event => {
        event.preventDefault()
        if (request.current || unsupported || disabled) return
        if (active && !presentation) { void run('presentation'); return }
        const formData = new FormData(event.currentTarget)
        const selection = formData.get('selection')
        let input
        try { input = nativeInput(methodId, fields, formData) }
        catch { setProblem({ title: t('connect.inputInvalid') }); return }
        if (!active && form.current?.contains(document.activeElement)) {
          focusIntent.current = { origin: document.activeElement, stage: 'authorize' }
        }
        event.currentTarget.reset()
        if (selection instanceof File && selection.size > 0) {
          const controller = new AbortController()
          request.current = controller; setBusy(true); setProblem(null)
          try {
            if (selection.size > 192 * 1024) throw new Error('IMPORT_SIZE')
            const value = JSON.parse(await selection.text())
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('IMPORT_SCHEMA')
            if (controller.signal.aborted) return
            const kind = (schema?.properties?.selection?.['x-ofm-importKind'] ?? method?.extensions?.importKind) === 'cli' ? 'cli' : 'desktop'
            const result = await nativeCall(channel, 'imports.select', { kind, value }, controller.signal)
            if (request.current !== controller) return
            if (typeof result?.selection !== 'string' || !result.selection) throw new Error('IMPORT_SELECTION')
            input.selection = result.selection
          } catch (error) {
            if (!controller.signal.aborted) {
              if (error.status === 401) latestDenied.current(error)
              setProblem(error.status ? connectionIssue(t, error, t('connect.actionError')) : { title: t('connect.importInvalid') })
            }
            return
          } finally {
            if (request.current === controller) { request.current = null; setBusy(false) }
          }
        }
        void run(active ? 'step' : 'begin', input)
      }

      const cancel = event => {
        const origin = event.currentTarget
        focusIntent.current = document.activeElement === origin ? { origin, stage: 'restart' } : null
        request.current?.abort()
        request.current = null
        form.current?.reset()
        if (nativeOpen(ticket.current)) { void run('cancel'); return }
        setBusy(false); setSession({ state: 'cancelled' }); setProblem(null)
      }
      const restart = () => { ticket.current = null; setSession(null); setPresentation(null); setProblem(null) }
      let url
      try {
        const parsed = new URL(presentation?.url)
        if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) url = parsed.href
      } catch { /* The current stage may have no link. */ }
      useLayoutEffect(() => {
        const intent = focusIntent.current
        if (!intent) return
        const ready = intent.stage === 'authorize' ? Boolean(url) : session?.state === 'cancelled'
        const target = ready && authSection.current?.querySelector('[data-ofm-auth-focus="' + intent.stage + '"]')
        if (!disabled && !target && (busy || !session && !problem)) return
        focusIntent.current = null
        const focused = document.activeElement
        // Replacing the form can leave focus on the body before the next control mounts.
        if (!disabled && target && (focused === intent.origin || focused === document.body)) target.focus()
      }, [busy, disabled, problem, session, url])
      return h('section', { ref: authSection, className: 'ofm_connectgroup', 'aria-busy': busy || undefined },
        h('h3', null, t('connect.authentication')),
        !methods.some(row => row.available) ? h('p', { className: 'ofm_note' }, t('connect.noMethod')) : null,
        session ? h('p', { className: 'ofm_note', role: session.state === 'failed' ? 'alert' : 'status' },
          nativeState(t, session.state), active && Number.isFinite(session.expiresAt) ? ' · ' + until(session.expiresAt, t.locale) : '') : null,
        problem ? h(InlineNotice, { ...problem, icon: 'alert', tone: 'err', role: 'alert' }) : null,
        url ? h('a', { className: 'ofm_atlasbutton', 'data-variant': 'secondary', 'data-ofm-auth-focus': 'authorize',
          href: url, target: '_blank', rel: 'noreferrer noopener' }, t('connect.authorize')) : null,
        presentation?.userCode ? h('code', { className: 'ofm_mono' }, presentation.userCode) : null,
        !session || active ? h('form', { key: session ? 'step' : methodId, ref: form, className: 'ofm_connectgroup', onSubmit: submit },
          !session && methods.length ? h(Field, { label: t('connect.methods') }, attrs => h(Select, {
            ...attrs, value: methodId, disabled: busy || disabled, onChange: event => { setMethodId(event.target.value); setProblem(null) },
          }, !methodId ? h('option', { value: '', disabled: true }, t('atlas.unknown')) : null,
          methods.map(row => h('option', { key: row.method.id, value: row.method.id, disabled: !row.available }, nativeMethodName(t, row.method))))) : null,
          fields.map(([id, field]) => {
            const required = schema.required?.includes(id)
            const secret = nativeSecretField(methodId, id, field)
            const props = { name: id, required, disabled: busy || disabled, defaultValue: secret ? '' : field.default ?? '' }
            const select = secret ? null : field.enum ?? (field.type === 'boolean' ? [true, false] : null)
            return h(Field, { key: id, label: field.title ?? id }, attrs =>
              select ? h(Select, { ...props, ...attrs },
                h('option', { value: '' }, t('atlas.unknown')),
                select.map(value => h('option', { key: String(value), value }, typeof value === 'boolean' ? value ? t('chan.act.enable') : t('chan.act.disable') : value)))
                : h(Input, { ...props, ...attrs,
                  defaultValue: id === 'selection' ? undefined : props.defaultValue,
                  accept: id === 'selection' ? '.json,application/json' : undefined,
                  autoComplete: 'off', spellCheck: secret ? false : undefined,
                  min: field.minimum, max: field.maximum, maxLength: field.maxLength, step: field.type === 'number' ? 'any' : undefined,
                  type: id === 'selection' ? 'file' : secret ? 'password'
                    : ['number', 'integer'].includes(field.type) ? 'number' : 'text',
                }))
          }),
          h('div', { className: 'ofm_row' },
            h('button', { type: 'submit', className: 'ofm_atlasbutton', 'data-variant': 'primary',
              disabled: disabled || unsupported || !method, 'aria-disabled': busy || undefined },
              busy ? t('loading') : !active ? t('connect.signIn') : presentation ? t('connect.verify') : t('connect.retryRead')),
            active || busy ? h(AtlasButton, { onClick: cancel, disabled }, t('atlas.cancel')) : null))
          : h(AtlasButton, { onClick: restart, disabled, 'data-ofm-auth-focus': 'restart' }, t('connect.signIn')))
    }

    function NativeUsage({ t, channel, account, disabled, onChanged, onDenied }) {
      const [snapshot, setSnapshot] = useState(null)
      const [models, setModels] = useState(null)
      const [busy, setBusy] = useState('')
      const [issue, setIssue] = useState(null)
      const request = useRef(null)
      const reasonId = React.useId()
      const providerDisabled = channel.state === 'disabled'
      const needsProvider = method => method !== 'accounts.logout' && !(method === 'accounts.update' && account.enabled)
      useEffect(() => () => { request.current?.abort(); request.current = null }, [])
      const run = async method => {
        if (request.current || disabled || providerDisabled && needsProvider(method)) return
        const controller = new AbortController()
        request.current = controller
        setBusy(method); setIssue(null)
        try {
          const { accountRef, revision: expectedRevision } = account
          const params = { accountRef, ...method.startsWith('accounts.') ? { expectedRevision } : {} }
          if (method === 'accounts.update') params.patch = { expectedRevision, enabled: !account.enabled }
          const value = await nativeCall(channel, method, params, controller.signal)
          if (controller.signal.aborted) return
          if (method === 'usage.read') setSnapshot(value)
          else if (method === 'models.list') setModels(value)
          else if (method !== 'accounts.update') { setSnapshot(null); setModels(null); onChanged() }
          else onChanged()
        } catch (error) {
          if (!controller.signal.aborted) {
            if (error.status === 401) onDenied(error)
            if (error.status === 401 || error.status === 403) {
              if (method === 'usage.read') setSnapshot(null)
              if (method === 'models.list') setModels(null)
            }
            setIssue({ method, ...connectionIssue(t, error) })
          }
        } finally { if (request.current === controller) { request.current = null; setBusy('') } }
      }
      const readOnly = disabled || !account.enabled || account.state !== 'ready'
      const action = (method, label, inactive = disabled) => {
        const blocked = providerDisabled && needsProvider(method)
        return h(AtlasButton, { variant: 'secondary', disabled: blocked || inactive || Boolean(busy && busy !== method),
          busy: busy === method, 'aria-describedby': blocked ? reasonId : undefined, onClick: () => void run(method) }, label)
      }
      const known = snapshot?.state === 'known'
      const measure = value => Number.isFinite(value) ? String(value) : t('atlas.unknown')
      return h('section', { className: 'ofm_connectgroup' },
        h('h3', null, t('connect.quota')),
        providerDisabled ? h('p', { id: reasonId, className: 'ofm_note' }, t('connect.providerDisabled')) : null,
        h('div', { className: 'ofm_row' }, action('usage.read', t('connect.readQuota'), readOnly),
          action('models.list', t('chan.fold.models'), readOnly)),
        snapshot ? h('div', { role: 'status' },
          h('p', { className: 'ofm_note' }, known ? t('connect.quota') + ' · ' + measure(snapshot.credits)
            : snapshot.state === 'error' ? t('connect.sectionError') : t('connect.quotaUnknown')),
          (snapshot.windows ?? []).map(row => h('p', { key: row.id, className: 'ofm_note' },
            row.id, ' · ', row.state === 'known' ? measure(row.remaining) + ' / ' + measure(row.limit) + ' ' + row.unit
              : row.state === 'error' ? t('connect.sectionError') : t('atlas.unknown'))),
          Number.isFinite(snapshot.fetchedAt) ? h('p', { className: 'ofm_note' }, connectionTime(snapshot.fetchedAt, t)) : null) : null,
        models ? h('ul', null, models.map(model => h('li', { key: model.id }, model.name ?? model.id))) : null,
        issue ? h(InlineNotice, { ...issue, icon: 'alert', tone: 'err', role: 'alert', action: action(issue.method, t('retry')) }) : null,
        h('div', { className: 'ofm_row' }, action('accounts.refresh', t('chan.act.refresh'), disabled || !account.enabled),
          action('accounts.update', account.enabled ? t('chan.act.disable') : t('chan.act.enable')),
          action('accounts.logout', t('eac.logout'))))
    }

    function NativeAccountDetail({ t, channel, disabled, onChanged, onDenied }) {
      const [selected, select] = useState(null)
      const account = selected === '' ? undefined : channel.accounts.find(row => row.accountRef.accountId === selected) ?? channel.accounts[0]
      const accountId = account?.accountRef.accountId ?? ''
      const blocked = disabled || channel.state === 'disabled'
      return h('div', { className: 'ofm_connectdetail' },
        h('p', { className: 'ofm_note' }, channel.packageId, ' · ', channel.packageVersion, ' · ', nativeState(t, channel.state)),
        channel.accounts.length ? h(Field, { label: t('chan.meta.accounts') }, attrs => h(Select, { ...attrs, value: accountId,
          onChange: event => select(event.target.value) },
        h('option', { value: '' }, t('chan.act.add')),
        channel.accounts.map(row => h('option', { key: row.accountRef.accountId, value: row.accountRef.accountId },
          row.label, ' · ', nativeState(t, row.state))))) : h('p', { className: 'ofm_note' }, t('connect.noAccounts')),
        h(NativeSignIn, { key: 'sign-in:' + accountId, t, channel, account, disabled: blocked, onChanged, onDenied }),
        account ? h(NativeUsage, { key: 'usage:' + accountId + ':' + account.revision, t, channel, account, disabled, onChanged, onDenied }) : null)
    }

    function NativeAccounts({ t, motion, scrollContainer, navigate, disconnected, onSessionExpired }) {
      const onDenied = () => onSessionExpired(401)
      const directory = useAsync(async () => {
        const value = await nativeCall(null, 'channels.list')
        if (!Array.isArray(value?.channels)) throw new Error('PAGE_RESPONSE_INVALID')
        return value.channels
      }, [], true)
      useEffect(() => { if (directory.httpStatus === 401) onDenied() }, [directory.httpStatus])
      const control = useConnectionSelection(scrollContainer)
      const disabled = directory.error === 'NATIVE_CANDIDATE_NOT_ENABLED'
      const rows = disabled ? [] : directory.data ?? []
      const selected = rows.find(row => nativeKey(row) === control.selection)
      const issue = disabled ? nativePageProblem({ code: directory.error }, t) : connectionIssue(t, { status: directory.httpStatus })
      return h('div', { className: 'ofm_page ofm_connectpage' },
        h(PageHeader, { title: t('connect.native'), description: t('connect.nativeHint'),
          action: h(AtlasButton, { variant: 'secondary', onClick: directory.reload, busy: directory.status === 'loading', disabled: disconnected }, t('refresh')) }),
        directory.status === 'error' && (disabled || directory.data === undefined) ? h(PageState, { ...issue, compact: true,
          action: h(Fragment, null, h(AtlasButton, { variant: 'secondary', onClick: directory.reload, disabled: disconnected }, t('retry')),
            disabled ? h(NativeSetup, { t }) : null) }) : null,
        directory.status === 'error' && !disabled && directory.data !== undefined ? h(InlineNotice, { title: t('connect.sectionError'),
          detail: connectionTime(directory.syncedAt, t), icon: 'alert', tone: 'warn', role: 'alert' }) : null,
        directory.status === 'loading' && directory.data === undefined
          ? h('div', { className: 'ofm_providerlist' }, h(DirectoryLoading, { title: `${t('connect.native')} · ${t('loading')}` })) : null,
        directory.status === 'ready' && !rows.length ? h(PageState, { kind: 'empty', compact: true, title: t('connect.noChannels'),
          action: h(AtlasButton, { onClick: () => navigate('extensions', true) }, t('atlas.returnExtensions')) }) : null,
        rows.length ? h(ConnectionList, { t, motion, control, title: selected?.name,
          detail: selected ? h(NativeAccountDetail, { key: nativeKey(selected), t, channel: selected,
            disabled: disconnected, onChanged: directory.reload, onDenied }) : null,
        }, rows.map(row => h(ConnectionRow, { key: nativeKey(row), id: nativeKey(row), title: row.name,
          subtitle: row.packageVersion, status: nativeState(t, row.state),
          selected: control.selection === nativeKey(row), onSelect: control.choose }))) : null,
        h(NativeMiddlewareStatus, { t, disconnected, navigate, onDenied }))
    }

    function NativeMiddlewareStatus({ t, disconnected, navigate, onDenied }) {
      const host = useAsync(async () => {
        const value = await nativePagesRequest('/native/status')
        if (!Array.isArray(value?.packages)) throw new Error('PAGE_RESPONSE_INVALID')
        return value
      }, [], true)
      useEffect(() => { if (host.httpStatus === 401) onDenied() }, [host.httpStatus])
      const managed = host.data?.packagesManager
      const disabled = host.error === 'NATIVE_CANDIDATE_NOT_ENABLED'
      const rows = disabled ? [] : (host.data?.packages ?? []).filter(row => row.id.startsWith('middleware-'))
      const problem = disabled ? nativePageProblem({ code: host.error }, t) : {
        ...connectionIssue(t, { status: host.httpStatus }), detail: host.syncedAt ? connectionTime(host.syncedAt, t) : undefined,
      }
      return h('section', { className: 'ofm_connectgroup ofm_middlewaregroup', 'aria-label': t('connect.middleware') },
        h('div', { className: 'ofm_row' }, h('h2', null, t('connect.middleware')),
          h(AtlasButton, { onClick: host.reload, busy: host.status === 'loading', disabled: disconnected }, t('connect.retryRead'))),
        host.status === 'error' ? h(InlineNotice, { ...problem, icon: 'alert', tone: 'warn', role: 'alert' }) : null,
        disabled ? h(NativeSetup, { t }) : null,
        host.status === 'loading' && host.data === undefined ? h(DirectoryLoading, { title: t('nativePages.loading') }) : null,
        host.status === 'ready' && !rows.length ? h(PageState, { kind: 'empty', compact: true, title: t('connect.middlewareEmpty'),
          action: h(AtlasButton, { onClick: () => navigate('extensions', true) }, t('atlas.returnExtensions')) }) : null,
        rows.map(row => {
          const record = managed?.enabled ? managed.packages?.find(pkg => pkg.id === row.id) : null
          const disabled = row.state === 'disabled' || record?.enabled === false
          const state = disabled ? 'chan.state.closed' : row.state === 'active' ? 'gw.running'
            : row.state === 'installed' || record?.enabled === true ? 'ext.installed' : 'atlas.unknown'
          return h('section', { key: row.id, className: 'ofm_connectgroup', 'data-ofm-middleware': row.id },
            h('div', { className: 'ofm_middlewarehead' }, h('h3', null, row.id), h('span', { className: 'ofm_note' }, record?.version ?? row.version),
              h(Badge, { tone: disabled ? 'warn' : row.state === 'active' ? 'ok' : undefined }, t(state))),
            !disabled ? h(NativeExtensionPagesPanel, { t, packageId: row.id, disconnected, onDenied }) : null)
        }))
    }

    function nativePageProblem({ code, status }, t) {
      if (status === 401) return { kind: 'permission', title: t('atlas.sessionExpired'), detail: t('atlas.sessionHint'), retry: t('atlas.sessionReload') }
      if (status === 403 || /OWNER_|SESSION|UNAUTHORIZED|FORBIDDEN|PERMISSION/.test(code)) {
        return { kind: 'permission', title: t('atlas.nativePermissionTitle'), detail: t('atlas.nativePermissionHint'), retry: t('atlas.nativeSessionReload') }
      }
      if (code === 'NATIVE_CANDIDATE_NOT_ENABLED') {
        return { kind: 'permission', title: t('atlas.nativeDisabledTitle'), detail: t('atlas.nativeDisabledHint'), retry: t('atlas.nativeRetry') }
      }
      if (/NATIVE_CANDIDATE|NOT_ENABLED|UNAVAILABLE|UNSUPPORTED|HOST_MISSING/.test(code)) {
        return { kind: 'permission', title: t('atlas.nativeUnsupportedTitle'), detail: t('atlas.nativeUnsupportedHint') }
      }
      return { kind: 'error', title: t('atlas.nativeRequestFailedTitle'), detail: t('atlas.nativeRequestFailedHint'), retry: t('atlas.nativeRetry') }
    }

    function NativeSetup({ t }) {
      const config = '- id: our-free-model\n  name: dsh-our-free-model\n  config:\n    nativeCandidate: auto'
      return h('details', { className: 'ofm_diagnostics' }, h('summary', null, t('atlas.nativeSetup')),
        h('p', null, t('atlas.nativeConfigSteps')),
        h('code', null, '%USERPROFILE%\\.dsh\\profiles\\desktop\\cordis.patch.yml'),
        h('pre', null, config), h(CopyButton, { text: config, label: t('atlas.nativeCopy'), t }))
    }

    function NativePageFailure({ t, failure, onRetry, onReturn }) {
      const problem = nativePageProblem(failure, t)
      const { code, status } = failure
      return h(PageState, {
        kind: problem.kind, title: problem.title,
        detail: problem.detail,
        diagnostic: h('details', { className: 'ofm_diagnostics' },
          h('summary', null, t('atlas.nativeCode')),
          h('code', { className: 'ofm_mono', 'data-ofm-code': code }, [status ? 'HTTP ' + status : '', code].filter(Boolean).join(' · '))),
        action: h('div', { className: 'ofm_row' },
          problem.retry ? h(AtlasButton, { variant: 'secondary', onClick: onRetry }, problem.retry) : null,
          onReturn ? h(AtlasButton, { onClick: onReturn }, t('atlas.returnExtensions')) : null,
          code === 'NATIVE_CANDIDATE_NOT_ENABLED' ? h(NativeSetup, { t }) : null),
      })
    }

    async function discoverNativePackagePages(request, packageId, signal, accountRef) {
      const ref = accountRef?.packageId === packageId ? accountRef : undefined
      const rows = await request('/native/rpc', { packageId, method: 'pages.list', params: ref ? { accountRef: ref } : {} }, signal)
      if (!Array.isArray(rows)) throw new Error('PAGE_RESPONSE_INVALID')
      return rows.filter(row => ['pages', 'panels'].includes(row.kind) && row.packageId === packageId && row.descriptor?.entry && typeof row.descriptor.title === 'string')
        .map(row => ref ? { ...row, accountRef: ref } : row)
    }

    async function discoverNativePages(request, signal, accountRef) {
      const status = await request('/native/status', undefined, signal)
      if (!Array.isArray(status?.packages)) throw new Error('PAGE_RESPONSE_INVALID')
      const found = []
      for (const pkg of status.packages.filter(row => row.state !== 'disabled'))
        found.push(...await discoverNativePackagePages(request, pkg.id, signal, accountRef))
      return found
    }

    /** One shared owner controller. Only the private MessagePort crosses the
     * opaque frame boundary; view tokens never enter iframe URLs or messages. */
    function NativeExtensionPagesPanel({ t, active = true, request = nativePagesRequest, uiBase = API, accountRef, onPages, route, onNavigate, packageId, disconnected, onDenied }) {
      const [pages, setPages] = useState([]), [loading, setLoading] = useState(true), [error, setError] = useState('')
      const [discovered, setDiscovered] = useState(false)
      const [view, setView] = useState(null), [connecting, setConnecting] = useState(false), [expired, setExpired] = useState(false), [selected, setSelected] = useState(null)
      const frame = useRef(null), owned = useRef(null), alive = useRef(false), discovery = useRef(null), opening = useRef(null), serial = useRef(0)
      const pageTrigger = useRef(null)
      const requested = useRef(request); requested.current = request
      const denied = useRef(onDenied); denied.current = onDenied
      const referenceKey = JSON.stringify(accountRef ?? null)
      const drop = useCallback(() => {
        serial.current++; opening.current?.controller.abort(); opening.current = null
        const current = owned.current; owned.current = null
        if (!current) return
        current.controller.abort(); clearTimeout(current.timer); current.port?.close()
        void requested.current('/native/pages/close', { viewId: current.view.viewId, token: current.view.token }).catch(() => {})
      }, [])
      const reload = useCallback(async () => {
        discovery.current?.abort(); const controller = new AbortController(); discovery.current = controller
        setLoading(true); setError('')
        try {
          const found = packageId ? await discoverNativePackagePages(requested.current, packageId, controller.signal, accountRef)
            : await discoverNativePages(requested.current, controller.signal, accountRef)
          if (alive.current && !controller.signal.aborted) { setPages(found); setDiscovered(true); onPages?.(found) }
        } catch (reason) {
          if (alive.current && !controller.signal.aborted) {
            if (reason?.status === 401) denied.current?.()
            if (reason?.status === 401 || reason?.status === 403) { drop(); setView(null); setPages([]); setSelected(null); setConnecting(false) }
            setError({ code: nativePageFailure(reason), status: reason?.status })
          }
        }
        finally { if (alive.current && !controller.signal.aborted) setLoading(false) }
      }, [referenceKey, onPages, packageId, drop])
      const openPage = useCallback(async page => {
        const id = nativeRoute(page)
        if (opening.current?.id === id) return
        drop()
        const generation = serial.current, controller = new AbortController()
        opening.current = { id, controller }
        setView(null); setSelected(page); setConnecting(true); setExpired(false); setError('')
        let opened
        try {
          opened = await requested.current('/native/pages/open', { packageId: page.packageId, id: page.id, kind: page.kind, ...(page.accountRef ? { accountRef: page.accountRef } : {}) }, controller.signal)
          if (!opened || opened.packageId !== page.packageId || opened.id !== page.id || !/^[a-f0-9]{64}$/.test(opened.resourceTicket) || typeof opened.viewId !== 'string' || typeof opened.token !== 'string' || !Array.isArray(opened.rpcMethods) || !Number.isSafeInteger(opened.expiresAt) || opened.expiresAt <= Date.now() || !/^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(opened.entry) || opened.entry.split('/').some(part => part === '.' || part === '..')) throw new Error('PAGE_RESPONSE_INVALID')
          if (!alive.current || controller.signal.aborted || serial.current !== generation) { void requested.current('/native/pages/close', { viewId: opened.viewId, token: opened.token }).catch(() => {}); return }
          const current = { view: opened, controller, port: null, pending: new Set(), timer: null }
          owned.current = current
          current.timer = setTimeout(() => { if (owned.current !== current) return; drop(); if (alive.current) { setView(null); setConnecting(false); setExpired(true) } }, opened.expiresAt - Date.now())
          setView(opened)
        } catch (reason) {
          if (alive.current && !controller.signal.aborted && serial.current === generation) {
            opening.current = null
            setError({ code: nativePageFailure(reason), status: reason?.status }); setConnecting(false)
          }
        }
      }, [drop])
      useEffect(() => {
        if (!active || !onNavigate) return
        if (route === null && selected) { drop(); setView(null); setSelected(null); setConnecting(false); return }
        if (!route || !discovered || loading || error) return
        const next = pages.find(page => nativeRoute(page) === route)
        if (next && nativeRoute(selected ?? {}) !== route) void openPage(next)
        if (!next && selected) { drop(); setView(null); setSelected(null); setConnecting(false) }
      }, [route, pages, discovered, loading, error, active, selected, openPage, drop, onNavigate])
      useEffect(() => {
        alive.current = active
        if (active) void reload()
        return () => { alive.current = false; discovery.current?.abort(); drop() }
      }, [active, reload, drop])
      useEffect(() => {
        const connect = event => {
          const current = owned.current, value = event.data
          if (!current || current.port || event.source !== frame.current?.contentWindow || event.origin !== 'null' || value?.type !== 'ofm:page:ready' || value.packageId !== current.view.packageId || value.pageId !== current.view.id || event.ports.length) return
          const channel = new MessageChannel(); current.port = channel.port1
          channel.port1.onmessage = async message => {
            const input = message.data, validId = typeof input?.id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(input.id)
            if (!validId || owned.current !== current || current.controller.signal.aborted) return
            const answer = value => { if (owned.current === current && !current.controller.signal.aborted) channel.port1.postMessage({ id: input.id, ...value }) }
            let length
            try { length = new TextEncoder().encode(JSON.stringify(input)).length } catch { return answer({ error: 'PAGE_RPC_DENIED' }) }
            if (!input || Object.keys(input).some(key => !['id', 'method', 'input'].includes(key)) || length > 256 * 1024 || !current.view.rpcMethods.includes(input.method) || current.pending.has(input.id) || current.pending.size >= 8) return answer({ error: 'PAGE_RPC_DENIED' })
            current.pending.add(input.id)
            try { const result = await requested.current('/native/pages/rpc', { viewId: current.view.viewId, token: current.view.token, method: input.method, input: input.input ?? {} }, current.controller.signal); answer({ result }) }
            catch (reason) { answer({ error: nativePageFailure(reason) }) }
            finally { current.pending.delete(input.id) }
          }
          channel.port1.start()
          event.source.postMessage({ type: 'ofm:page:connect' }, '*', [channel.port2])
          opening.current = null
          if (alive.current) setConnecting(false)
        }
        window.addEventListener('message', connect)
        return () => window.removeEventListener('message', connect)
      }, [])
      if (!active) return null
      const list = !route && pages.length ? h('div', { className: 'ofm_nativelist' }, pages.map(page => h(AtlasButton, {
        key: nativeRoute(page), className: 'ofm_nativerow', 'data-ofm-native-row': nativeRoute(page),
        'aria-label': t('nativePages.open') + ' · ' + page.descriptor.title + ' · ' + page.packageId,
        busy: connecting && nativeRoute(selected ?? {}) === nativeRoute(page), disabled: disconnected,
        onClick: event => { pageTrigger.current = event.currentTarget; if (onNavigate) onNavigate(nativeRoute(page), true); else void openPage(page) },
      }, h('span', null, page.descriptor.title), packageId ? null : h('small', null, page.packageId), h(AtlasIcon, { name: 'chevron' })))) : null
      return h('section', { className: 'ofm_nativework', 'aria-label': t('nativePages.title'), 'data-testid': 'native-extension-pages' },
        packageId ? h('div', { className: 'ofm_packagestate', 'aria-busy': loading || undefined,
          'data-ofm-state': error ? 'error' : loading ? 'loading' : undefined },
          error ? h('p', { className: 'ofm_note', role: 'alert' }, nativePageProblem(error, t).title)
            : list ?? h('p', { className: 'ofm_note', role: loading ? 'status' : undefined }, loading ? t('nativePages.loading') : t('nativePages.empty')),
          h(AtlasButton, { busy: loading, disabled: disconnected, onClick: error && selected ? () => openPage(selected) : reload }, t('atlas.nativeRetry')))
          : h('header', { className: 'ofm_nativehead' },
          h('div', null, onNavigate ? null : h('h2', null, t('nativePages.title')),
            h('p', { className: 'ofm_note' }, t('nativePages.hint'))),
          h(AtlasButton, { variant: 'secondary', busy: loading, onClick: reload }, t('nativePages.refresh'))),
        !packageId && error ? h(NativePageFailure, { t, failure: error,
          onRetry: disconnected ? undefined : () => {
            const known = route ? pages.find(page => nativeRoute(page) === route) : null
            if (known) void openPage(known)
            else void reload()
          },
          onReturn: onNavigate ? () => onNavigate('extensions', true) : undefined,
        }) : null,
        !packageId && loading ? h('p', { className: 'ofm_note', role: 'status' }, t('nativePages.loading')) : null,
        !packageId && !loading && !error && pages.length === 0 && !route ? h(PageState, { kind: 'empty', compact: true, symbol: 'puzzle', title: t('nativePages.empty'),
          detail: t('nativePages.emptyHint'),
          action: onNavigate ? h(AtlasButton, { variant: 'secondary', onClick: () => onNavigate('extensions', true) }, t('atlas.returnExtensions')) : null,
        }) : null,
        packageId ? null : list,
        route && discovered && !loading && !pages.some(page => nativeRoute(page) === route) ? h(PageState, {
          kind: 'permission', title: t('atlas.nativePageGone'),
          action: h(AtlasButton, { onClick: () => onNavigate?.('extensions', true) }, t('atlas.returnExtensions')),
        }) : null,
        view ? h('div', null,
          h('div', { className: 'ofm_row' }, h('p', { className: 'ofm_note', role: 'status' }, connecting ? t('nativePages.connecting') : t('nativePages.connected')),
            h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => {
              if (route && onNavigate) { onNavigate('native-pages', true); return }
              drop(); setView(null); setConnecting(false); setSelected(null)
              pageTrigger.current?.focus({ preventScroll: true })
            } }, t('nativePages.close'))),
          h('iframe', { key: view.viewId, ref: frame, className: 'ofm_engineframe',
            'data-ofm-native-package': view.packageId,
            title: t('atlas.nativePageFrame').replace('{name}', selected?.descriptor?.title ?? view.id),
            sandbox: 'allow-scripts allow-forms', referrerPolicy: 'no-referrer', src: `${uiBase}/native/pages/assets/${view.resourceTicket}/${view.entry}` })) : null,
        expired ? h('p', { className: 'ofm_note', role: 'alert' }, t('nativePages.expired')) : null,
        expired && selected ? h('button', { type: 'button', className: 'ofm_btn ghost', onClick: () => void openPage(selected) }, t('nativePages.reopen')) : null)
    }

    function OptionalWorkbenchPanel({ t, summary, active = true, request = optionalWorkbenchRequest, uiBase = API, library = false }) {
      const [snapshot, setSnapshot] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [cancelling, setCancelling] = useState(false)
      const [plan, setPlan] = useState(null)
      const [removing, setRemoving] = useState(null)
      const [purgeData, setPurgeData] = useState(false)
      const alive = useRef(false)
      const pending = useRef(false)
      const running = useRef('')
      const revision = useRef(0)
      const changed = useRef(summary?.reload)
      changed.current = summary?.reload
      const status = snapshot?.status
      const readiness = snapshot?.readiness
      const versions = snapshot?.versions ?? []
      const ready = status?.ready === true && readiness?.state === 'READY'
      const state = ready ? 'ready' : 'idle'
      const working = busy !== '' || ['checking', 'downloading', 'verifying', 'installing', 'starting', 'rolling-back', 'stopping'].includes(status?.state)
      const accept = value => {
        if (!value || !value.status || typeof value.status !== 'object' || !Array.isArray(value.versions) || !value.readiness || typeof value.readiness !== 'object') throw new Error('MAGPIE_RESPONSE_INVALID')
        setSnapshot(value)
      }
      const report = (cause, source = 'operation') => setError({ key: cause?.status === 404 || cause?.status === 405 || /\b40[45]\b|not found/i.test(String(cause?.message)) ? 'engine.hostMissing' : 'engine.requestFailed', detail: String(cause?.message ?? cause).slice(0, 240), source })
      const reload = useCallback(async () => {
        if (!alive.current || pending.current) return
        pending.current = true
        const current = revision.current
        try {
          const value = await request('/engine/optional')
          if (alive.current && current === revision.current) { accept(value); setError(previous => previous?.source === 'status' ? null : previous) }
        } catch (cause) {
          if (alive.current && current === revision.current) { setSnapshot(null); report(cause, 'status') }
        } finally {
          pending.current = false
          if (alive.current) setLoading(false)
        }
      }, [request])
      useEffect(() => {
        alive.current = active
        if (active) { setLoading(true); void reload() }
        return () => { alive.current = false; revision.current++ }
      }, [active, reload])
      useEffect(() => {
        if (!active) return
        const timer = setInterval(() => { if (!document.hidden || working) void reload() }, working ? 1000 : 5000)
        return () => clearInterval(timer)
      }, [active, working, reload])
      const dispatch = async (action, input = {}) => {
        if (running.current) return
        running.current = action; revision.current++
        setBusy(action); setError(null)
        try {
          const value = await request(`/engine/optional/${action}`, input, 660_000)
          if (!alive.current) return
          revision.current++; accept(value)
          if (action === 'check') setPlan(value.plan ?? value.result)
          if (action === 'download' || action === 'retry') setPlan(null)
          if (action === 'remove') { setRemoving(null); setPurgeData(false) }
          changed.current?.()
        } catch (cause) { if (alive.current) report(cause) }
        finally {
          running.current = ''
          if (alive.current) { setBusy(''); void reload() }
        }
      }
      const cancelOperation = async () => {
        if (cancelling) return
        setCancelling(true)
        try { await request('/engine/optional/cancel', {}, 30_000) }
        catch (cause) { if (alive.current) report(cause) }
        finally { if (alive.current) { setCancelling(false); void reload() } }
      }
      const frame = useRef(null)
      const anchor = useRef(null)
      const panel = useRef(null)
      const closeButton = useRef(null)
      const [expanded, setExpanded] = useState(false)
      const syncTheme = () => {
        const root = anchor.current?.closest('.ofm_root') ?? document.documentElement
        const style = window.getComputedStyle(root)
        const variables = {}
        for (const token of ['label-primary', 'label-secondary', 'label-tertiary', 'label-on-accent', 'bg-layer-1', 'bg-layer-2',
          'bg-layer-3', 'border-l1', 'border-l2', 'state-business-primary', 'state-success-primary', 'state-error-primary', 'state-warning-primary']) {
          const name = `--dsw-alias-${token}`
          const value = style.getPropertyValue(name).trim()
          if (value) variables[name] = value
        }
        const themed = root.closest('[data-theme]')
          ?? document.querySelector('[data-theme]')
        const colorScheme = themed?.getAttribute('data-theme')
          ?? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        frame.current?.contentWindow?.postMessage({
          type: 'ofm:engine-theme', variables, fontFamily: style.fontFamily,
          colorScheme: colorScheme === 'dark' ? 'dark' : 'light', externalControls: true,
        }, window.location.origin)
      }
      useEffect(() => {
        if (state !== 'ready') return
        const observer = new MutationObserver(syncTheme)
        const root = anchor.current?.closest('.ofm_root') ?? document.documentElement
        for (let node = root; node; node = node.parentElement) {
          observer.observe(node, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
        }
        const media = window.matchMedia?.('(prefers-color-scheme: dark)')
        media?.addEventListener?.('change', syncTheme)
        return () => { observer.disconnect(); media?.removeEventListener?.('change', syncTheme) }
      }, [state, expanded])
      useEffect(() => {
        if (!expanded || !panel.current) return
        const host = panel.current
        const focused = document.activeElement
        // A modal dialog enters the browser's top layer without moving its DOM.
        // Moving the React content to a portal remounted the iframe and lost
        // every unsaved field inside it (#724).
        host.close()
        host.showModal()
        closeButton.current?.focus()
        return () => {
          host.close()
          host.show()
          if (focused?.isConnected) focused.focus?.()
        }
      }, [expanded])
      useEffect(() => {
        if (!expanded || state !== 'ready' || !frame.current) return
        const iframe = frame.current
        let doc = null
        const escape = event => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          // The iframe owns Escape while its own editor is modal.
          if ([...doc.querySelectorAll('dialog[open],[role="dialog"][aria-modal="true"]')].some(dialog => dialog.getClientRects().length)) return
          setExpanded(false)
        }
        const bind = () => {
          try {
            doc?.removeEventListener('keydown', escape)
            doc = iframe.contentDocument
            doc?.addEventListener('keydown', escape)
          } catch { /* cross-origin frames keep their own keyboard handling */ }
        }
        bind()
        iframe.addEventListener('load', bind)
        return () => { iframe.removeEventListener('load', bind); doc?.removeEventListener('keydown', escape) }
      }, [expanded, state])
      useEffect(() => {
        const changed = event => {
          if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow
            || event.data?.type !== 'ofm:engine-changed') return
          void request('/engine/refresh', {}, 30_000).then(() => changed.current?.()).catch(() => {})
        }
        window.addEventListener('message', changed)
        return () => window.removeEventListener('message', changed)
      }, [request])
      const refresh = async () => {
        try { await request('/engine/refresh', {}, 30_000); summary?.reload?.() }
        catch (cause) { setError({ key: 'engine.failed', detail: String(cause?.message ?? cause) }) }
      }
      const engineAction = action => frame.current?.contentWindow?.postMessage({
        type: 'ofm:engine-action', action,
      }, window.location.origin)
      const toolbar = h('header', { className: 'ofm_enginebar' },
          h('h2', null, t(expanded ? 'engine.title' : 'engine.optional')),
          h('div', { className: 'ofm_enginetools', role: 'group', 'aria-label': t('engine.toolsLabel') },
            h('button', { ref: closeButton, type: 'button', className: 'ofm_engineicon',
              title: expanded ? t('engine.close') : t('engine.expand'),
              'aria-label': expanded ? t('engine.close') : t('engine.expand'),
              onClick: () => setExpanded(value => !value) }, h(WorkspaceIcon, { name: expanded ? 'close' : 'expand' })),
            state === 'ready' ? h('button', { type: 'button', className: 'ofm_engineicon',
              title: t('engine.refresh'), 'aria-label': t('engine.refresh'),
              onClick: () => { engineAction('refresh'); void refresh() } }, h(WorkspaceIcon, { name: 'refresh' })) : null,
            state === 'ready' ? h('button', { type: 'button', className: 'ofm_engineicon',
              title: t('engine.settings'), 'aria-label': t('engine.settings'),
              onClick: () => engineAction('settings') }, h(WorkspaceIcon, { name: 'settings' })) : null))
      const bytes = value => Number.isFinite(value) && value >= 0
        ? value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MiB` : value >= 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${value} B` : '—'
      const official = 'https://github.com/yetone/magpie-releases'
      const validPlan = plan?.repository === official && /^[a-f0-9]{64}$/.test(plan?.planId ?? '') && typeof plan?.tag === 'string' && Number.isSafeInteger(plan?.asset?.size)
      const progress = status?.progress
      const fraction = progress?.total > 0 && Number.isFinite(progress.downloaded) ? progress.downloaded / progress.total
        : progress?.fraction > 0 && Number.isFinite(progress.fraction) ? progress.fraction : undefined
      const progressStage = status?.state === 'verifying' ? t('atlas.verifying')
        : status?.state === 'installing' ? t('atlas.installing')
          : status?.state === 'downloading' ? t('atlas.downloading') : undefined
      const controls = h('section', { className: 'ofm_panel ofm_optionalcontrols', 'aria-label': t('engine.optional') },
        progressStage ? h(InstallUpdateProgress, { t, label: t('engine.downloaded'), stage: progressStage,
          detail: t('atlas.installProgressHint'), value: fraction,
          version: progress?.version ? t('upgrade.targetVersion').replace('{version}', progress.version) : undefined,
          amount: progress?.total > 0 ? `${bytes(progress.downloaded)} / ${bytes(progress.total)}`
            : progress?.downloaded > 0 ? bytes(progress.downloaded) : undefined,
          onCancel: () => void cancelOperation(), busy: cancelling, cancelLabel: t('engine.cancelOperation'),
        }) : h('div', { className: 'ofm_row ofm_optionalstatus', role: 'status', 'aria-label': t('engine.status') },
          h('strong', { className: busy === 'enable' || busy === 'rollback' ? 'ofm_enginestarting' : undefined }, busy === 'enable' || busy === 'rollback' ? t('engine.starting') : ready ? t('engine.ready') : readiness?.bytesReady ? t('engine.bytesOnly') : t('engine.notReady'))),
        h('p', { className: 'ofm_note' }, t('engine.optionalHint')),
        h('p', { className: 'ofm_note' }, t('engine.source'), ': ', h('a', { className: 'ofm_sourceanchor', href: official, target: '_blank', rel: 'noopener noreferrer' }, official)),
        !progressStage && (status?.state || readiness?.reason || status?.error) ? h('details', { className: 'ofm_optionaldiag' },
          h('summary', null, t('atlas.diagnostics')),
          h('div', null, [...new Set([status?.state, readiness?.reason, status?.error].filter(Boolean))].map(code => h('code', { key: code }, code)))) : null,
        !progressStage && readiness?.reason === 'MAGPIE_SIGNATURE_TRUST_MISSING' ? h('p', { className: 'ofm_note' }, t('engine.trustMissing'))
          : !progressStage && readiness?.reason === 'MAGPIE_LAUNCHER_MISSING' ? h('p', { className: 'ofm_note' }, t('engine.launcherMissing')) : null,
        h('div', { className: 'ofm_row' },
          h(Button, { kind: 'primary', disabled: working || !snapshot, busy: busy === 'check', onClick: () => void dispatch('check', { action: 'download' }) }, t('engine.check')),
          h(Button, { disabled: loading, onClick: () => void reload() }, t('engine.refreshStatus')),
          status?.enabled ? h(Button, { disabled: working, busy: busy === 'disable', onClick: () => void dispatch('disable') }, t('engine.disable')) : null,
          working && !progressStage ? h(Button, { disabled: cancelling, busy: cancelling, onClick: () => void cancelOperation() }, t('engine.cancelOperation')) : null),
        !progressStage ? h('p', { className: 'ofm_note' }, t('engine.checkHint')) : null,
        validPlan ? h('section', { className: 'ofm_panel', 'aria-label': t('engine.plan') },
          h('strong', null, t('engine.plan')),
          h('p', { className: 'ofm_note' }, t('engine.version'), ': ', plan.tag, ' · ', t('engine.platform'), ': ', plan.platform),
          h('p', { className: 'ofm_note' }, t('engine.size'), ': ', bytes(plan.asset.size + (plan.checksum?.size ?? 0) + (plan.signature?.size ?? 0))),
          h('p', { className: 'ofm_note' }, plan.asset.name),
          h('p', { className: 'ofm_note ofm_optionaldigest' }, 'SHA-256: ', plan.asset.sha256),
          h('p', { className: 'ofm_note' }, plan.checksum && plan.signature ? t('engine.signaturePresent') : t('engine.signatureMissing')),
          h('div', { className: 'ofm_row' },
            h(Button, { kind: 'primary', disabled: working, busy: busy === 'download' || busy === 'retry', onClick: () => void dispatch(status?.state === 'error' || status?.state === 'cancelled' ? 'retry' : 'download', { action: 'download', planId: plan.planId }) }, status?.state === 'error' || status?.state === 'cancelled' ? t('engine.retryDownload') : t('engine.confirmDownload')),
            h(Button, { disabled: working, onClick: () => setPlan(null) }, t('engine.dismissPlan')))) : null,
        h('h3', { className: 'ofm_optionalheading' }, t('engine.versions')),
        versions.length === 0 ? h('div', { className: 'ofm_engineempty' }, h('p', { className: 'ofm_note' }, t('engine.noVersions'))) : h('div', { className: 'ofm_optionalversions' }, versions.map(version => h('article', { className: 'ofm_panel', key: version.id, 'aria-label': version.version },
          h('div', { className: 'ofm_row' }, h('strong', null, version.version), version.id === status.active ? h(Pill, null, t('engine.active')) : null, version.id === status.previous ? h(Pill, null, t('engine.previous')) : null),
          h('p', { className: 'ofm_note' }, version.platform, version.size ? ' · ' + bytes(version.size) : ''),
          h('div', { className: 'ofm_note ofm_optionalreason' },
            version.signature?.state === 'VERIFIED' ? t('engine.trustVerified')
              : h('details', { className: 'ofm_optionaldiag' }, h('summary', null, t('atlas.diagnostics')),
                h('code', null, version.error ?? version.signature?.reason ?? version.readiness))),
          h('div', { className: 'ofm_row' },
            h(Button, { title: t('engine.start'), disabled: working || version.bytesReady !== true || version.signature?.state !== 'VERIFIED' || readiness?.reason === 'MAGPIE_LAUNCHER_MISSING' || (ready && version.id === status.active), busy: busy === 'enable', onClick: () => void dispatch('enable', { version: version.id }) }, t('engine.enable')),
            version.id === status.previous ? h(Button, { disabled: working || version.bytesReady !== true || version.signature?.state !== 'VERIFIED' || readiness?.reason === 'MAGPIE_LAUNCHER_MISSING', onClick: () => void dispatch('rollback', { version: version.id }) }, t('engine.rollback')) : null,
            h(Button, { disabled: working, onClick: () => { setRemoving(version.id); setPurgeData(false) } }, t('engine.remove'))),
          removing === version.id ? h('div', { className: 'ofm_callout', role: 'group', 'aria-label': t('engine.removeHint') },
            h('p', null, t('engine.removeHint')),
            h('label', { className: 'ofm_row' }, h('input', { type: 'checkbox', checked: purgeData, disabled: working, onChange: event => setPurgeData(event.target.checked) }), t('engine.purgeData')),
            h('div', { className: 'ofm_row' },
              h(Button, { disabled: working, busy: busy === 'remove', onClick: () => void dispatch('remove', { version: version.id, purgeData }) }, t('engine.confirmRemove')),
              h(Button, { disabled: working, onClick: () => setRemoving(null) }, t('engine.cancel')))) : null))))
      const recovery = error ? h(Fragment, null,
        h(InlineNotice, { icon: 'alert', role: 'alert', tone: 'err',
          title: error.key === 'engine.hostMissing' ? t('engine.hostMissing') : error.source === 'status' ? t('engine.readFailed')
            : error.key === 'engine.failed' ? t('engine.failed') : t('engine.requestFailed'),
          detail: t('engine.readFailedHint'),
          action: h(AtlasButton, { variant: 'secondary', onClick: reload }, t('retry')),
        }),
        error.detail ? h('details', { className: 'ofm_optionaldiag' },
          h('summary', null, t('atlas.diagnostics')), h('code', null, error.detail)) : null) : null
      const content = h(Fragment, null,
        toolbar,
        error?.source === 'status' ? null : recovery,
        h('div', { className: 'ofm_optionalbody' },
        loading && !snapshot ? h('p', { className: 'ofm_note', role: 'status' }, t('engine.loading')) : null,
        h('details', { className: 'ofm_optionalmanage', open: !ready || working || validPlan || Boolean(removing) },
          h('summary', null, t('engine.installation')), error?.source === 'status' ? recovery : controls),
        ready
          ? h('iframe', { ref: frame, className: 'ofm_engineframe', src: `${uiBase}/engine/ui/?mode=window&view=${library ? 'library' : 'providers'}`, title: t('engine.title'),
            allow: 'clipboard-write', referrerPolicy: 'same-origin', onLoad: event => {
              syncTheme()
              const doc = event.currentTarget.contentDocument
              if (!doc || doc.getElementById('ofm-workspace-layout')) return
              const style = doc.createElement('style')
              style.id = 'ofm-workspace-layout'
              style.textContent = WORKSPACE_CSS
              doc.head.appendChild(style)
            } })
          : null))
      return h('div', { className: 'ofm_page ofm_engineworkspace', ref: anchor },
        h('dialog', { ref: panel, open: true,
          className: expanded ? 'ofm_enginepanel ofm_root ofm_engineoverlay' : 'ofm_enginepanel',
          role: expanded ? 'dialog' : 'region', 'aria-modal': expanded ? 'true' : undefined,
          'aria-label': t('engine.title'), 'data-ofm-effects': expanded ? 'off' : undefined,
          onCancel: event => { event.preventDefault(); setExpanded(false) } }, content))
    }

    function ModelWorkspace({ t, summary, library }) {
      return h(OptionalWorkbenchPanel, { t, summary, library })
    }

    function WorkspacePage({ t, summary, section, onSelect, page }) {
      const [visited, setVisited] = useState(() => new Set([section]))
      const library = useRef(false)
      if (section === 'tools') library.current = page?.id === 'resources'
      useEffect(() => {
        writePreference('ofm.workspace.section', section)
        setVisited(previous => previous.has(section) ? previous : new Set([...previous, section]))
      }, [section])
      const sections = [['tools', t('engine.tools')], ['accounts', t('sub.tabAccounts')]]
      const select = onSelect
      return h('div', { className: 'ofm_page ofm_modelworkspace' },
        h('div', { className: 'ofm_workspacetabs', role: 'tablist', 'aria-label': t('engine.title'),
          onKeyDown: event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const next = event.key === 'Home' ? 'tools' : event.key === 'End' ? 'accounts'
              : section === 'tools' ? 'accounts' : 'tools'
            select(next)
            event.currentTarget.querySelector(`#ofm-workspace-tab-${next}`)?.focus()
          } },
          sections.map(([id, label]) => h('button', { key: id, type: 'button',
            className: 'ofm_workspacetab', role: 'tab', id: `ofm-workspace-tab-${id}`,
            'aria-label': id === 'accounts' ? `${t('sub.title')} · ${label}` : undefined,
            'aria-controls': `ofm-workspace-view-${id}`, 'aria-selected': section === id ? 'true' : 'false',
            tabIndex: section === id ? 0 : -1, onClick: () => select(id) }, label))),
        sections.filter(([id]) => section === id || visited.has(id)).map(([id]) => h('div', {
          key: id, className: 'ofm_workspaceview', hidden: section !== id, role: 'tabpanel',
          id: `ofm-workspace-view-${id}`, 'aria-labelledby': `ofm-workspace-tab-${id}`,
        }, id === 'tools' ? h(ModelWorkspace, { t, summary, library: library.current }) : h(SubscriptionsPage, { t, summary }))))
    }

    const TAB_KEY = 'ofm.tab'
    const LANGUAGE_KEY = 'ofm.language'
    const EFFECTS_KEY = 'ofm.visualEffects'
    const MOTION_KEY = 'ofm.interfaceMotion'
    const THEME_KEY = 'ofm.panelTheme'
    const MAIN_ID = 'ofm-workspace'
    const FEEDBACK_ENABLED = false

    function readPreference(key) {
      try { return window.localStorage?.getItem(key) ?? null } catch { return null }
    }
    function writePreference(key, value) {
      try { window.localStorage?.setItem(key, value) } catch { /* session state still works */ }
    }
    const pluginLanguage = () => readPreference(LANGUAGE_KEY) === 'en' ? 'en' : 'zh'
    const languageTag = t => t.locale?.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
    function translate(key, language) {
      const dictionary = DICT[language === 'en' ? 'en' : 'zh']
      return Object.hasOwn(dictionary, key) ? dictionary[key] : dictionary['atlas.unknown']
    }
    function pluginTranslator(language = pluginLanguage()) {
      return Object.assign(key => translate(key, language), { locale: language })
    }
    function portalTheme() {
      const theme = readPreference(THEME_KEY)
      return theme === 'light' || theme === 'dark' ? theme : undefined
    }
    function applyPortalAppearance(node, t = pluginTranslator()) {
      node.lang = languageTag(t)
      const theme = portalTheme()
      if (theme) node.setAttribute('data-theme', theme)
      else node.removeAttribute?.('data-theme')
    }

    // Rendering, labels, key navigation and command search all use these definitions.
    const SPACES = [
      { id: 'observe', label: 'atlas.observe', icon: 'pulse', pages: [
        { id: 'free', label: 'atlas.overview', render: props => h(FreePage, props) },
        { id: 'ledger', label: 'nav.tab.ledger', render: props => h(UsagePage, props) },
        { id: 'workspace', label: 'nav.tab.workspace', render: renderWorkspace },
        { id: 'logs', label: 'nav.tab.logs', render: props => h(LogsPage, props) },
      ] },
      { id: 'connect', label: 'atlas.connect', icon: 'link', pages: [
        { id: 'accounts', label: 'atlas.accounts', render: renderWorkspace },
        { id: 'native-accounts', label: 'connect.native', render: props => h(NativeAccounts, props) },
        { id: 'channels', label: 'nav.tab.channels', render: props => h(ChannelsPage, props) },
        { id: 'aggregate', label: 'nav.tab.aggregate', render: props => h(AggregatePage, props) },
        { id: 'routing', label: 'nav.tab.routing', render: props => h(RoutingPage, props) },
        { id: 'eac', label: 'nav.tab.eac', render: props => h(EacPage, props) },
        { id: 'gateway', label: 'nav.tab.gateway', render: props => h(ApiAccessPage, props) },
      ] },
      { id: 'catalog', label: 'atlas.catalog', icon: 'books', pages: [
        { id: 'models', label: 'nav.tab.free', render: props => h(ModelDirectory, props) },
        { id: 'resources', label: 'atlas.resources', render: renderWorkspace },
      ] },
      { id: 'extend', label: 'atlas.extend', icon: 'puzzle', pages: [
        { id: 'extensions', label: 'nav.tab.extensions', render: props => h(ExtensionsPage, { ...props, onChanged: props.onExtensionsChanged }) },
        { id: 'native-pages', label: 'atlas.nativePages', render: renderNativePage },
      ] },
      { id: 'system', label: 'atlas.system', icon: 'sliders', pages: [
        { id: 'settings', label: 'atlas.settings', render: props => h(AtlasSettings, props) },
        { id: 'upgrade', label: 'nav.tab.upgrade', render: props => h(UpgradePage, { ...props, settings: props.data.settings, onApply: props.apply }) },
        { id: 'picks', label: 'nav.tab.picks', render: props => h(PicksPage, props) },
        { id: 'news', label: 'section.news', render: props => h(NewsPanel, props) },
        { id: 'sponsor', label: 'atlas.sponsor', render: props => h(SponsorBanner, props) },
        { id: 'about', label: 'atlas.license', render: props => h(AboutPage, props) },
        { id: 'saver', label: 'nav.tab.saver', render: props => h(SaverPage, props) },
        { id: 'feedback', label: 'nav.tab.feedback', navHidden: !FEEDBACK_ENABLED,
          render: props => FEEDBACK_ENABLED ? h(FeedbackPage, { ...props, version: props.data.version }) : h(FeedbackUnavailable, props) },
      ] },
    ]
    const LEGACY_ROUTE_IDS = ['free', 'eac', 'channels', 'aggregate', 'workspace', 'extensions', 'saver', 'routing', 'ledger', 'logs', 'gateway', 'upgrade', 'picks']
    const nativeRoute = page => `plugin:${page.packageId}:${page.kind}:${page.id}`
    function spacesFor(summary, nativePages) {
      // Legacy summary descriptors name installed pages, but only the native
      // bridge can issue a DSH view ticket. A legacy entry can explain that
      // restriction without treating a manifest URL as executable UI.
      const legacy = (summary?.extensions?.installed ?? []).flatMap(plugin => plugin.enabled !== true ? [] :
        (plugin.pages ?? []).map(page => ({
          id: `plugin:${plugin.id}:${page.id}`, name: page.title, source: plugin.name ?? plugin.id, render: renderLegacyPage,
        })))
      const native = nativePages.map(page => ({
        id: nativeRoute(page), name: page.descriptor.title, source: page.packageId, render: renderNativePage,
      }))
      const dynamic = new Map()
      for (const page of [...legacy, ...native]) {
        if (/^plugin(?::[a-z0-9._@+/-]+){2,3}$/i.test(page.id) && typeof page.name === 'string' && page.name.trim()) dynamic.set(page.id, page)
      }
      const titles = new Map()
      for (const page of dynamic.values()) titles.set(page.name, (titles.get(page.name) ?? 0) + 1)
      for (const page of dynamic.values()) if (titles.get(page.name) > 1) page.navName = page.name + ' · ' + page.source
      return SPACES.map(space => space.id === 'extend' ? { ...space, pages: [...space.pages, ...dynamic.values()] } : space)
    }
    function pageIdsFor(spaces = SPACES) {
      return new Map(spaces.flatMap(space => space.pages.map(page => [page.id, { page, space }])))
    }
    function migrateRoute(saved, workspaceSection) {
      if (saved === 'subscriptions' || saved === 'workspace' && workspaceSection === 'accounts') return 'accounts'
      return typeof saved === 'string' && /^plugin(?::[a-z0-9._@+/-]+){2,3}$/i.test(saved) ? saved
        : pageIdsFor().has(saved) ? saved : 'free'
    }
    const pageLabel = (t, page) => page.name ?? t(page.label)

    const ATLAS_ICONS = {
      pulse: ['M3 12h4l3-8 4 16 3-8h4'],
      list: ['M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01'],
      link: ['M10 13a4 4 0 0 0 6 .5l4-4a4 4 0 0 0-5.7-5.7L12 6', 'M14 11a4 4 0 0 0-6-.5l-4 4a4 4 0 0 0 5.7 5.7L12 18'],
      books: ['M4 4h4v16H4z', 'M8 4h4v16H8z', 'm15 5 3.8-1 4 15-3.8 1z'],
      puzzle: ['M19 13h2v6a2 2 0 0 1-2 2h-6v-2a2 2 0 1 0-4 0v2H5a2 2 0 0 1-2-2v-6h2a2 2 0 1 0 0-4H3V5a2 2 0 0 1 2-2h4v2a2 2 0 1 0 4 0V3h6a2 2 0 0 1 2 2v4h-2a2 2 0 1 0 0 4Z'],
      sliders: ['M4 6h5m4 0h7M4 12h9m4 0h3M4 18h3m4 0h9M9 4v4m4 2v4M7 16v4'],
      brand: ['M3 5h18v14H3z', 'm6.5 9 3 3-3 3m6.5 0h4'],
      menu: ['M4 6h16M4 12h16M4 18h16'],
      search: ['M20 20 16 16', 'M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z'],
      arrow: ['M4 12h15m-6-6 6 6-6 6'],
      chevron: ['m9 18 6-6-6-6'],
      close: ['m6 6 12 12M18 6 6 18'],
      check: ['m5 12 4 4L19 6'],
      alert: ['M10.3 4.8 2.8 18a1.5 1.5 0 0 0 1.3 2.2h15.8a1.5 1.5 0 0 0 1.3-2.2L13.7 4.8a2 2 0 0 0-3.4 0Z', 'M12 9v4m0 3v.2'],
      lock: ['M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Zm2 0V7a4 4 0 1 1 8 0v4'],
      empty: ['M4 19V5m0 14h16M8 15v-3m4 3V8m4 7v-5'],
      offline: ['m3 3 18 18M3 9a14 14 0 0 1 2-1.6M8 6a14 14 0 0 1 13 3m-15 4a9 9 0 0 1 3-1.7m5-.2a9 9 0 0 1 4 1.9M9 17a4.5 4.5 0 0 1 6 0m-3 3h.01'],
    }
    function AtlasIcon({ name }) {
      return h('svg', { className: 'ofm_atlasicon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      }, ATLAS_ICONS[name]?.map(d => h('path', { key: d, d })))
    }

    function AtlasButton({ variant = 'ghost', icon, iconOnly, busy, disabled, className = '', children, onClick, ...attrs }) {
      return h('button', {
        ...attrs, type: 'button', className: `ofm_atlasbutton ${className}`, 'data-variant': variant,
        disabled, 'aria-disabled': busy || undefined, 'aria-busy': busy || undefined,
        onClick: busy ? undefined : onClick,
      }, icon ? h(AtlasIcon, { name: icon }) : null, iconOnly ? null : children)
    }
    function IconButton({ label, ...props }) {
      const [dismissed, setDismissed] = useState(false)
      const tooltipId = React.useId()
      const describedBy = [props['aria-describedby'], tooltipId].filter(Boolean).join(' ')
      return h('span', { className: 'ofm_iconwrap', 'data-dismissed': dismissed,
        onBlur: () => setDismissed(false), onPointerLeave: () => setDismissed(false),
        onKeyDown: event => { if (event.key === 'Escape') setDismissed(true) },
      },
        h(AtlasButton, { ...props, className: 'ofm_iconbutton', 'aria-label': label, 'aria-describedby': describedBy },
          h('span', { className: 'ofm_touchlabel', 'aria-hidden': 'true' }, label)),
        h('span', { id: tooltipId, className: 'ofm_tooltip', role: 'tooltip' }, label))
    }
    const Input = ({ inputRef, ...props }) => h('input', { ...props, ref: inputRef, className: 'ofm_atlascontrol' })
    const Select = props => h('select', { ...props, className: 'ofm_atlascontrol' })
    function Field({ label, hint, error, children }) {
      const id = React.useId()
      const helpId = hint ? id + '-hint' : undefined
      const errorId = error ? id + '-error' : undefined
      return h('div', { className: 'ofm_atlasfield' },
        h('label', { htmlFor: id }, label),
        children({ id, 'aria-describedby': [helpId, errorId].filter(Boolean).join(' ') || undefined, 'aria-invalid': error ? true : undefined }),
        hint ? h('p', { id: helpId }, hint) : null,
        error ? h('p', { id: errorId, 'data-ofm-tone': 'err' }, error) : null)
    }
    function Badge({ tone, icon = 'check', children }) {
      return h('span', { className: 'ofm_badgestate', 'data-ofm-tone': tone },
        h('i', { className: 'ofm_statusdot', 'aria-hidden': 'true' }), children)
    }
    function InlineNotice({ tone, icon, title, detail, action, role }) {
      return h('aside', { className: 'ofm_notice', 'data-ofm-tone': tone, 'data-ofm-notice': icon },
        h(AtlasIcon, { name: icon }),
        h('div', { role }, h('strong', null, title), detail ? h('p', null, detail) : null),
        action)
    }
    function useSkeletonDelay(pending = true) {
      const [visible, setVisible] = useState(false)
      useEffect(() => {
        if (!pending) { setVisible(false); return }
        const timer = setTimeout(() => setVisible(true), 300)
        return () => clearTimeout(timer)
      }, [pending])
      return pending && visible
    }
    function PageState({ kind, title, detail, action, diagnostic, compact = false, symbol }) {
      const skeleton = useSkeletonDelay(kind === 'loading')
      const icon = symbol ?? { loading: 'pulse', empty: 'empty', error: 'alert', permission: 'lock' }[kind]
      const tone = kind === 'error' ? 'err' : kind === 'permission' ? 'warn' : undefined
      return h('section', { className: compact ? 'ofm_pagestate ofm_resultstate' : 'ofm_pagestate',
        'data-ofm-state': kind, 'data-ofm-tone': tone, 'aria-busy': kind === 'loading' || undefined },
        h('span', { className: 'ofm_stateicon', 'aria-hidden': 'true' }, h(AtlasIcon, { name: icon })),
        h('div', { role: kind === 'error' || kind === 'permission' ? 'alert' : kind === 'loading' ? 'status' : undefined },
          h('h2', null, title), detail ? h('p', null, detail) : null),
        kind === 'loading' ? h('span', { className: 'ofm_skeleton', 'aria-hidden': 'true', 'data-ofm-skeleton': skeleton }, h('i'), h('i'), h('i')) : null,
        action, diagnostic)
    }
    function Loading({ t, title, detail }) {
      return h(PageState, { kind: 'loading', title: title ?? t('atlas.connecting'), detail })
    }
    function ReadFailure({ t, title, read }) {
      const issue = connectionIssue(t, { status: read.httpStatus }, title)
      return h(PageState, { ...issue, compact: true, detail: issue.detail ?? t('atlas.accessCheckFailed'),
        action: h(AtlasButton, { variant: 'secondary', onClick: read.reload }, t('retry')) })
    }
    function DirectoryLoading({ title }) {
      const skeleton = useSkeletonDelay()
      return h('div', { className: 'ofm_directoryloading', 'data-ofm-state': 'loading' },
        h('p', { role: 'status' }, title),
        h('div', { 'aria-hidden': 'true', 'data-ofm-skeleton': skeleton },
          [0, 1].map(row => h('div', { key: row, className: 'ofm_directoryplaceholder' }, h('i'), h('i'), h('i')))))
    }
    function InstallUpdateProgress({ t, label, stage, detail, value, amount, version, onCancel, onRetry, busy, cancelled, cancelLabel }) {
      const known = Number.isFinite(value)
      const fraction = known ? Math.min(1, Math.max(0, value)) : undefined
      const unknown = t('atlas.progressUnknown')
      return h('div', { className: 'ofm_progress', 'data-ofm-state': 'progress', 'data-known': known },
        h('strong', { role: 'status', 'aria-live': 'polite' }, stage ?? label),
        h('div', { className: 'ofm_prog' },
          h('progress', { 'aria-label': label, max: 1, value: fraction, 'aria-valuetext': known ? undefined : unknown })),
        h('span', null, [version, amount, known ? `${Math.round(fraction * 100)}%` : unknown].filter(Boolean).join(' · ')),
        detail ? h('p', null, detail) : null,
        onCancel && !cancelled ? h(AtlasButton, { onClick: onCancel, busy }, cancelLabel ?? t('atlas.cancel')) : null,
        onRetry ? h(AtlasButton, { variant: 'secondary', onClick: onRetry, busy }, t('retry')) : null)
    }
    function PageHeader({ title, description, action }) {
      return h('header', { className: 'ofm_pageheader' },
        h('div', null,
          h('h1', null, title),
          description ? h('p', null, description) : null),
        action)
    }

    const connectionDenied = error => error?.status === 401 || error?.status === 403

    function connectionIssue(t, error, title = t('connect.sectionError')) {
      const session = error?.status === 401
      const denied = error?.status === 403
      return {
        kind: session || denied ? 'permission' : 'error',
        title: session ? t('atlas.sessionExpired') : denied ? t('atlas.noPermission') : title,
        detail: session || denied ? t(session ? 'atlas.sessionHint' : 'atlas.permissionHint') : undefined,
      }
    }
    const connectionTime = (time, t, label = t('atlas.synced')) => `${label} · ${new Date(time).toLocaleTimeString(t.locale, { hour: '2-digit', minute: '2-digit' })}`

    function ConnectionRow({ id, title, subtitle, status, selected, onSelect }) {
      return h(AtlasButton, { className: 'ofm_providerrow', 'data-ofm-connection-row': id,
        'aria-pressed': selected, onClick: () => onSelect(id) },
        h(AtlasIcon, { name: 'link' }), h('span', null, h('strong', null, title), subtitle ? h('small', null, subtitle) : null),
        h('span', { className: 'ofm_providertag' }, status), h(AtlasIcon, { name: 'chevron' }))
    }

    function useConnectionSelection(scrollContainer) {
      const [selection, setSelection] = useState(null)
      const position = useRef(null)
      const choose = id => {
        if (id === selection) return
        const container = scrollContainer?.()
        position.current = { id, container, top: container?.scrollTop }
        setSelection(id)
      }
      return { selection, choose, clear: () => setSelection(null), position }
    }

    function ConnectionList({ t, motion, control, title, toolbar, children, detail, tools }) {
      const { selection, clear, position } = control
      const [mode, setMode] = useState('page')
      const [leaving, setLeaving] = useState(false)
      const [body] = useState(() => document.createElement('div'))
      const root = useRef(null), inline = useRef(null), overlay = useRef(null), heading = useRef(null)
      const active = selection !== null && Boolean(title)
      useLayoutEffect(() => {
        const node = root.current
        const shell = node.closest('.ofm_shell') ?? node
        const resize = () => setMode(shell.clientWidth < 600 ? 'page' : node.clientWidth < 760 ? 'drawer' : 'split')
        resize()
        if (typeof ResizeObserver !== 'function') return
        const observer = new ResizeObserver(resize)
        observer.observe(node)
        if (node !== shell) observer.observe(shell)
        return () => observer.disconnect()
      }, [])
      const finish = () => { setLeaving(false); clear(); return true }
      useLayoutEffect(() => {
        if (leaving && mode !== 'drawer') { finish(); return }
        if (active) {
          const host = (mode === 'drawer' ? overlay : inline).current
          if (host && body.parentElement !== host) host.append(body)
          if (mode !== 'drawer') heading.current?.focus()
          if (position.current?.mode === undefined && position.current) position.current.mode = mode
        } else if (position.current) {
          const { id, container, top, mode: previous } = position.current
          position.current = null
          if (selection !== null) clear()
          const row = Array.from(root.current.querySelectorAll('[data-ofm-connection-row]')).find(node => node.dataset.ofmConnectionRow === id)
            ?? root.current.querySelector('input, .ofm_providerrow')
          if (previous === mode) container?.scrollTo({ top, behavior: 'instant' })
          else row?.scrollIntoView({ block: 'center', behavior: 'instant' })
          row?.focus({ preventScroll: true })
        }
      }, [selection, active, mode, leaving])
      return h('div', { className: 'ofm_providerlayout', ref: root, 'data-mode': mode, 'data-selected': active, 'data-tools': Boolean(tools) },
        h('div', { className: 'ofm_connectlist' }, toolbar,
          h('div', { className: 'ofm_providerlist' }, children)),
        active ? mode === 'drawer' ? h(Dialog, { t, title, drawer: true, open: !leaving, motion, className: 'ofm_connectdialog',
          onClose: () => setLeaving(true), onExited: finish }, h('div', { ref: overlay, className: 'ofm_connectdetail' }))
          : h('aside', { className: 'ofm_providerdetail ofm_connectdetail' },
            h(AtlasButton, { onClick: finish }, t('atlas.returnList')),
            h('h2', { tabIndex: -1, ref: heading }, title), h('div', { ref: inline })) : null,
        active ? ReactDOM.createPortal(h('div', { onKeyDown: event => {
          const dialog = event.currentTarget.closest('dialog:modal')
          if (dialog) dialogKeys(event, dialog, () => setLeaving(true))
        } }, detail), body) : null,
        tools ? h('aside', { className: 'ofm_connectsummary', hidden: active && mode !== 'drawer' }, tools) : null)
    }

    function navKeys(event, selector, select) {
      const buttons = Array.from(event.currentTarget.querySelectorAll(selector))
      const current = buttons.indexOf(event.target.closest(selector))
      const step = { ArrowDown: 1, ArrowUp: -1, ArrowLeft: -1, ArrowRight: 1 }[event.key]
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : step && current >= 0 ? (current + step + buttons.length) % buttons.length : -1
      if (index < 0 || !buttons[index]) return
      event.preventDefault()
      buttons[index].focus()
      if (select) buttons[index].click()
    }
    function IconRail({ t, spaces, current, onSelect }) {
      return h('nav', { className: 'ofm_rail', 'aria-label': t('atlas.spaces'),
        onKeyDown: event => navKeys(event, '[data-ofm-space]', true),
      }, h('ul', { className: 'ofm_navlist' }, spaces.map(space => h('li', { key: space.id },
        h(AtlasButton, { icon: space.icon, 'data-ofm-space': space.id, 'aria-pressed': current.id === space.id,
          tabIndex: current.id === space.id ? 0 : -1, onClick: () => onSelect(space) }, h('span', null, t(space.label)))))))
    }
    function ContextNav({ t, space, activePage, onNavigate, compact = false }) {
      const list = h('ul', { className: 'ofm_navlist' }, space.pages.filter(page => page.navHidden !== true).map(page => h('li', { key: page.id },
        h(AtlasButton, { className: 'ofm_navitem', 'data-ofm-destination': page.id,
          'aria-current': activePage === page.id ? 'page' : undefined,
          onClick: () => onNavigate(page.id),
        }, page.source ? h('span', { className: 'ofm_navcaption', title: page.navName ?? page.name }, page.navName ?? page.name)
          : pageLabel(t, page)))))
      return h('nav', { className: compact ? 'ofm_compactpages' : 'ofm_context',
        'aria-label': t('atlas.pages').replace('{space}', t(space.label)),
        onKeyDown: event => navKeys(event, '[data-ofm-destination]', false),
      }, compact ? list : h('div', { className: 'ofm_contextbody' },
        h('p', { className: 'ofm_contextlabel' }, t(space.label)), list))
    }
    function LegacyRouteCompatibility({ t, activePage, onNavigate }) {
      const definitions = pageIdsFor()
      return h('div', { className: 'ofm_tabs', hidden: true,
        'aria-hidden': 'true', 'data-ofm-compat': 'legacy-routes' },
        LEGACY_ROUTE_IDS.map(id => {
          const found = definitions.get(id)
          const selected = id === activePage || id === 'workspace' && activePage === 'accounts'
          return h('button', { key: id, type: 'button', role: 'tab', tabIndex: -1,
            id: 'ofm-tab-' + id,
            'aria-selected': selected ? 'true' : 'false',
            'data-ofm-legacy-route': id, onClick: () => onNavigate(id) }, found ? pageLabel(t, found.page) : id)
        }))
    }
    function SkipLink({ t, mainRef }) {
      return h('a', { className: 'ofm_skip', href: '#' + MAIN_ID, onClick: event => {
        event.preventDefault()
        mainRef.current?.focus()
      } }, t('atlas.skip'))
    }
    function Topbar({ t, space, page, status, showOverlay, overlay, overlayId, navigationId, navigationOpen, onNavigation, children }) {
      const navigationLabel = t(navigationOpen ? 'atlas.closeNavigation' : 'atlas.navigation')
      return h('header', { className: 'ofm_topbar' },
        h('div', { className: 'ofm_brand' }, h(AtlasIcon, { name: 'brand' }), 'OFM'),
        h('div', { className: 'ofm_toptrail' },
          h('span', { className: 'ofm_leadingSpace' }, t(space.label)),
          h(AtlasIcon, { name: 'chevron' }),
          h('strong', { title: pageLabel(t, page) }, page.navName ?? pageLabel(t, page))),
        h('div', { className: 'ofm_toptools' },
          status.hidden ? null : h('span', { className: 'ofm_connstatus', 'data-tone': status.tone }, h('i', { 'aria-hidden': 'true' }), status.label),
          children,
          h(AtlasButton, { className: 'ofm_commandbutton', icon: 'search', 'aria-label': t('atlas.commands'),
            'aria-keyshortcuts': 'Control+K Meta+K', 'aria-haspopup': 'dialog', 'aria-controls': overlayId,
            'aria-expanded': overlay === 'commands',
            onClick: event => showOverlay('commands', event.currentTarget),
          }, h('kbd', { className: 'ofm_keycap', 'aria-hidden': 'true' }, commandShortcut())),
          h('span', { className: 'ofm_navtoggle' },
            h(AtlasButton, { className: 'ofm_navigationbutton', icon: navigationOpen ? 'close' : 'menu',
              'aria-controls': navigationId, 'aria-expanded': navigationOpen, onClick: onNavigation },
            navigationLabel))))
    }
    function commandShortcut() {
      return typeof navigator !== 'undefined' && /Mac/.test(navigator.platform ?? '') ? '⌘ K' : 'Ctrl K'
    }

    const scrollLocks = new WeakMap()
    const isScrollContainer = node => /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)

    function observeDialogFrame(dialog) {
      const panel = dialog.closest('.ofm_shell')
      const clips = []
      for (let node = panel.parentElement; node && node !== document.body; node = node.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(node)
        if (overflowX !== 'visible' || overflowY !== 'visible') clips.push({ node, overflowX, overflowY })
      }
      const fit = () => {
        const { clientWidth: width, clientHeight: height } = document.documentElement
        let { left, top, right, bottom } = panel.getBoundingClientRect()
        left = Math.max(0, left)
        top = Math.max(0, top)
        right = Math.min(width, right)
        bottom = Math.min(height, bottom)
        for (const { node, overflowX, overflowY } of clips) {
          const bounds = node.getBoundingClientRect()
          if (overflowX !== 'visible') {
            const x = bounds.left + node.clientLeft
            left = Math.max(left, x)
            right = Math.min(right, x + node.clientWidth)
          }
          if (overflowY !== 'visible') {
            const y = bounds.top + node.clientTop
            top = Math.max(top, y)
            bottom = Math.min(bottom, y + node.clientHeight)
          }
        }
        dialog.style.setProperty('--ofm-dialog-frame', [top, width - right, height - bottom, left].map(value => value + 'px').join(' '))
        dialog.style.setProperty('--ofm-dialog-height', Math.max(0, bottom - top) + 'px')
      }
      fit()
      const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null
      resize?.observe(panel)
      for (const { node } of clips) resize?.observe(node)
      window.addEventListener('scroll', fit, true)
      window.addEventListener('resize', fit)
      return () => {
        resize?.disconnect()
        window.removeEventListener('scroll', fit, true)
        window.removeEventListener('resize', fit)
      }
    }

    function lockDialogScroll(dialog) {
      const nodes = new Set([document.scrollingElement ?? document.documentElement])
      for (let node = dialog.parentElement; node && node !== document.body; node = node.parentElement) {
        if (isScrollContainer(node) || scrollLocks.has(node)) nodes.add(node)
      }
      const capturePosition = () => {
        const positions = Array.from(nodes, node => [node, node.scrollTop, node.scrollLeft])
        return () => {
          for (const [node, top, left] of positions) node.scrollTo({ top, left, behavior: 'instant' })
        }
      }
      const restorePosition = capturePosition()
      const release = []
      for (const node of nodes) {
        let lock = scrollLocks.get(node)
        if (!lock) {
          const { style } = node
          lock = { count: 0, overflow: style.overflowY, priority: style.getPropertyPriority('overflow-y'),
            gutter: style.scrollbarGutter, anchor: style.overflowAnchor }
          scrollLocks.set(node, lock)
          const computed = getComputedStyle(node)
          const gutter = node === document.scrollingElement ? window.innerWidth - node.clientWidth
            : node.offsetWidth - node.clientWidth - Number.parseFloat(computed.borderLeftWidth) - Number.parseFloat(computed.borderRightWidth)
          if (gutter > 0) style.scrollbarGutter = 'stable'
          style.overflowAnchor = 'none'
          style.setProperty('overflow-y', 'hidden', 'important')
        }
        lock.count++
        release.push(() => {
          if (--lock.count !== 0) return
          node.style.setProperty('overflow-y', lock.overflow, lock.priority)
          node.style.scrollbarGutter = lock.gutter
          node.style.overflowAnchor = lock.anchor
          scrollLocks.delete(node)
        })
      }
      // A short sheet has no scroll range for CSS overscroll containment.
      // Keep wheel and touch movement inside the top-layer sheet in that case.
      let touchY
      const canScroll = (target, delta) => {
        if (!(target instanceof Element) || !dialog.contains(target)) return false
        for (let node = target; node; node = node.parentElement) {
          if (isScrollContainer(node) && (delta < 0 ? node.scrollTop > 0
            : node.scrollTop + node.clientHeight < node.scrollHeight - 1)) return true
          if (node === dialog) break
        }
        return false
      }
      const wheel = event => {
        if (!event.ctrlKey && event.deltaY && !canScroll(event.target, event.deltaY)) event.preventDefault()
      }
      const startTouch = event => { touchY = event.touches[0]?.clientY }
      const moveTouch = event => {
        const y = event.touches[0]?.clientY
        if (event.touches.length === 1 && touchY !== undefined && y !== undefined && !canScroll(event.target, touchY - y)) {
          event.preventDefault()
        }
        touchY = y
      }
      dialog.addEventListener('wheel', wheel, { passive: false })
      dialog.addEventListener('touchstart', startTouch, { passive: true })
      dialog.addEventListener('touchmove', moveTouch, { passive: false })
      const stopFrame = observeDialogFrame(dialog)
      return {
        capturePosition, restorePosition,
        release: () => {
          stopFrame()
          dialog.removeEventListener('wheel', wheel)
          dialog.removeEventListener('touchstart', startTouch)
          dialog.removeEventListener('touchmove', moveTouch)
          release.forEach(unlock => unlock())
        },
      }
    }

    function dialogPose({ scrim, slide, surface }) {
      return [
        getComputedStyle(scrim).opacity,
        getComputedStyle(slide).transform,
        getComputedStyle(surface).transform,
      ]
    }

    function dialogKeys(event, dialog, dismiss) {
      if (event.key === 'Escape') {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        event.preventDefault()
        dismiss(event)
        return
      }
      if (event.key !== 'Tab') return
      const nodes = Array.from(dialog.querySelectorAll('button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]'))
        .filter(node => node.tabIndex >= 0 && node.getClientRects().length && !node.closest('[inert]'))
      if (nodes.length === 0) { event.preventDefault(); return }
      const index = nodes.indexOf(document.activeElement)
      if (index < 0 || (event.shiftKey ? index === 0 : index === nodes.length - 1)) {
        event.preventDefault()
        nodes[event.shiftKey ? nodes.length - 1 : 0].focus()
      }
    }

    function Dialog({ t, id, title, subtitle, open, onClose, trigger, fallback, drawer, busy, children,
      className = '', motion, handoff = false, onHandoff, onExited }) {
      const ref = useRef(null)
      const curtain = useRef(null)
      const clip = useRef(null)
      const moving = useRef(null)
      const paper = useRef(null)
      const scrollLock = useRef(null)
      const flight = useRef(null)
      const pointer = useRef(null)
      const revealingAfterHandoff = useRef(false)
      const handlers = useRef(null)
      handlers.current = { onHandoff, onExited, fallback }

      useLayoutEffect(() => {
        const dialog = ref.current
        if (!dialog || !open && !dialog.open) return
        const layers = { scrim: curtain.current, slide: moving.current, surface: paper.current }
        const newSession = open && !dialog.open
        const followingHandoff = open && revealingAfterHandoff.current
        revealingAfterHandoff.current = false
        if (newSession) {
          dialog.dataset.ofmRevealed = 'false'
          dialog.dataset.ofmScrim = 'false'
          scrollLock.current = lockDialogScroll(dialog)
          // Native modal ownership also makes the rest of the DSH window inert.
          dialog.showModal()
        }
        if (newSession || followingHandoff) {
          dialog.querySelector('[data-ofm-autofocus]')?.focus({ preventScroll: true })
          if (newSession) scrollLock.current?.restorePosition()
        }

        // Sample the actual frame before cancelling an interrupted trip. Both
        // translated boxes then take the same eased path from that frame.
        const from = dialogPose(layers)
        const previous = flight.current
        flight.current = null
        previous?.cancel()
        dialog.dataset.ofmRevealed = String(open)
        dialog.dataset.ofmScrim = String(open || handoff)

        const complete = () => {
          if (open) return
          if (handoff) {
            revealingAfterHandoff.current = true
            handlers.current.onHandoff?.()
            return
          }
          const restorePosition = scrollLock.current?.capturePosition()
          dialog.close()
          scrollLock.current?.release()
          scrollLock.current = null
          restorePosition?.()
          if (handlers.current.onExited?.() || document.querySelector('dialog:modal')) return
          const previousTrigger = trigger?.current
          const fallbackTarget = handlers.current.fallback
          const target = previousTrigger?.isConnected && previousTrigger.getClientRects().length ? previousTrigger
            : typeof fallbackTarget === 'function' ? fallbackTarget() : fallbackTarget?.current
          target?.focus({ preventScroll: true })
        }

        const style = getComputedStyle(dialog)
        const minimum = parseFloat(style.getPropertyValue('--dur-1'))
        const full = parseFloat(style.getPropertyValue('--dur-3'))
        const to = dialogPose(layers)
        if (!full || typeof layers.slide.animate !== 'function' || from.every((value, i) => value === to[i])) {
          complete()
          return
        }
        const extent = drawer ? clip.current.offsetWidth : clip.current.offsetHeight
        const matrix = new DOMMatrixReadOnly(from[1] === 'none' ? undefined : from[1])
        const hidden = extent > 0 ? Math.min(1, Math.abs(drawer ? matrix.m41 : matrix.m42) / extent) : 0
        const remaining = Math.max(open ? hidden : 1 - hidden, Math.abs(Number(from[0]) - Number(to[0])))
        const duration = handoff || followingHandoff ? minimum : Math.min(full, Math.max(minimum, full * remaining))
        const animations = Object.values(layers).flatMap((node, i) => {
          const property = i === 0 ? 'opacity' : 'transform'
          return from[i] === to[i] ? [] : [node.animate([{ [property]: from[i] }, { [property]: to[i] }], {
            duration, easing: style.getPropertyValue('--ease-ofm').trim(), fill: 'both',
          })]
        })
        const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
        const onPreference = () => { if (preference.matches) settle() }
        const frame = clip.current
        const width = frame.offsetWidth
        const height = frame.offsetHeight
        const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
          if (frame.offsetWidth !== width || frame.offsetHeight !== height) settle()
        }) : null
        const active = {
          cancel() {
            preference.removeEventListener('change', onPreference)
            resize?.disconnect()
            animations.forEach(animation => animation.cancel())
          },
        }
        const settle = () => {
          if (flight.current !== active) return
          flight.current = null
          active.cancel()
          complete()
        }
        flight.current = active
        preference.addEventListener('change', onPreference)
        resize?.observe(frame)
        void Promise.allSettled(animations.map(animation => animation.finished)).then(settle)
      }, [open, drawer, handoff, motion, trigger])

      useLayoutEffect(() => () => {
        const current = flight.current
        flight.current = null
        current?.cancel()
        scrollLock.current?.release()
        scrollLock.current = null
      }, [])

      function dismiss(event) {
        event?.preventDefault()
        if (!busy && open) onClose?.()
      }
      const onKeyDown = event => dialogKeys(event, event.currentTarget, () => {
        if (!busy && handoff) onClose?.()
        else dismiss(event)
      })
      const titleId = React.useId()
      return h('dialog', { id, ref, className: ['ofm_dialog', drawer ? 'ofm_drawer' : '', className].filter(Boolean).join(' '),
        'aria-modal': true, 'aria-labelledby': titleId,
        'data-open': open, onCancel: dismiss, onKeyDown,
        onPointerDown: event => {
          const { target } = event
          if (event.button === 0 && (target === ref.current || target === curtain.current)) {
            pointer.current = { id: event.pointerId, target }
          }
        },
        onPointerCancel: () => { pointer.current = null },
        onPointerUp: event => {
          const start = pointer.current
          pointer.current = null
          if (start?.id === event.pointerId && start.target === document.elementFromPoint(event.clientX, event.clientY)) dismiss(event)
        },
        onPointerLeave: () => { pointer.current = null },
      },
        h('div', { className: 'ofm_dialogframe' },
          h('div', { ref: curtain, className: 'ofm_dialogscrim', 'aria-hidden': 'true' }),
          h('div', { className: 'ofm_dialogclip', ref: clip },
            h('div', { className: 'ofm_dialogslide', ref: moving },
              h('div', { className: 'ofm_dialogsurface', ref: paper },
                h('header', { className: 'ofm_dialoghead' },
                  h('div', null,
                    h('h2', { id: titleId, tabIndex: -1, 'data-ofm-autofocus': drawer ? '' : undefined }, title),
                    subtitle ? h('p', null, subtitle) : null),
                  onClose ? h(IconButton, { icon: 'close', label: t('atlas.close'), disabled: busy, onClick: dismiss }) : null),
                children)))))
    }
    function CompactNavigation({ t, spaces, space, activePage, onNavigate, open }) {
      const [selection, setSelection] = useState(space.id)
      const selected = spaces.find(item => item.id === selection) ?? space
      const group = useRef(null)
      useLayoutEffect(() => {
        if (!open) return
        setSelection(space.id)
        group.current?.querySelector('[data-ofm-drawer-space=' + space.id + ']')?.focus({ preventScroll: true })
      }, [open])
      return h(Fragment, null,
        h('div', { ref: group, className: 'ofm_compactspaces', role: 'group', 'aria-label': t('atlas.spaces'),
          onKeyDown: event => navKeys(event, '[data-ofm-drawer-space]', true) },
          spaces.map(item => h(AtlasButton, { key: item.id, icon: item.icon,
            'data-ofm-drawer-space': item.id, 'aria-pressed': item.id === selected.id, tabIndex: item.id === selected.id ? 0 : -1,
            onClick: () => setSelection(item.id) },
          t(item.label)))),
        h(ContextNav, { t, space: selected, activePage, onNavigate, compact: true }))
    }
    function CommandPalette({ t, entries, onRun, instance }) {
      const listId = React.useId()
      const input = useRef(null)
      const results = useRef(null)
      const composing = useRef(false)
      const [query, setQuery] = useState('')
      const [index, setIndex] = useState(0)
      useLayoutEffect(() => {
        setQuery('')
        setIndex(0)
        composing.current = false
        if (results.current) results.current.scrollTop = 0
      }, [instance])
      const needle = query.trim().toLowerCase()
      const matches = entries.filter(entry => `${entry.label} ${entry.group} ${entry.id} ${entry.keywords ?? ''}`.toLowerCase().includes(needle))
      const active = Math.min(index, matches.length - 1)
      const activeId = active >= 0 ? `${listId}-${active}` : undefined
      const choose = next => {
        setIndex(next)
        document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' })
      }
      return h('div', { className: 'ofm_commandlayout' },
        h('div', { className: 'ofm_commandsearch' }, h(AtlasIcon, { name: 'search' }), h(Input, {
          inputRef: input, type: 'search', value: query, 'data-ofm-autofocus': '',
          'aria-label': t('atlas.searchLabel'), placeholder: t('atlas.searchLabel'),
          role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': matches.length > 0, 'aria-controls': listId,
          'aria-activedescendant': activeId,
          onChange: event => { setQuery(event.target.value); setIndex(0) },
          onCompositionStart: () => { composing.current = true },
          onCompositionEnd: () => { composing.current = false },
          onKeyDown: event => {
            if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || matches.length === 0) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              choose((active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              onRun(matches[active])
            }
          },
        })),
        h('div', { className: 'ofm_commandresults', ref: results },
          h('ul', { id: listId, className: 'ofm_commandoptions', role: 'listbox', 'aria-label': t('atlas.commandResults') },
            matches.map(({ id, label, group, icon }, position) => h('li', { key: id, id: listId + '-' + position,
              className: 'ofm_atlasbutton ofm_navitem', role: 'option', 'aria-selected': active === position,
              'data-focused': active === position, onMouseDown: event => event.preventDefault(), onClick: () => onRun(matches[position]),
            }, h(AtlasIcon, { name: icon }), h('span', null, label), h('small', null, group)))),
          matches.length === 0 ? h('div', { className: 'ofm_commandempty' },
            h('p', { role: 'status' }, t('atlas.noMatch')),
            h(AtlasButton, { onClick: () => { setQuery(''); setIndex(0); input.current?.focus() } }, t('atlas.clear')),
          ) : null),
        h('div', { className: 'ofm_commandfoot' }, h('span', null, t('atlas.commandHint'))))
    }

    function Shell(props) {
      const { t, data, summary, stats, authStatus, recovering, recoveryFailed, recoveryDenied, reconnect: reconnectSession, language } = props
      const disclaimer = props.disclaimer ?? { status: 'loading' }
      const [route, setRoute] = useState(() => migrateRoute(readPreference(TAB_KEY), readPreference('ofm.workspace.section')))
      const [effects, setEffects] = useState(() => readPreference(EFFECTS_KEY) === 'on')
      const [motion, setMotion] = useState(() => readPreference(MOTION_KEY) !== 'off')
      const [theme, setTheme] = useState(() => readPreference(THEME_KEY) ?? 'auto')
      const [nativeCache, setNativeCache] = useState(null)
      const nativeFlight = useRef(null)
      const nativeScope = JSON.stringify([props.generation?.current, data?.extensions?.installed ?? []])
      const nativePages = !authStatus && nativeCache?.scope === nativeScope ? nativeCache.pages : null
      const abortNativeDiscovery = useCallback(() => {
        nativeFlight.current?.controller.abort()
        nativeFlight.current = null
      }, [])
      const invalidateNativePages = useCallback(() => {
        abortNativeDiscovery()
        setNativeCache(previous => previous ? { ...previous, fresh: false } : null)
      }, [abortNativeDiscovery])
      const setNativePages = useCallback(found => {
        abortNativeDiscovery()
        setNativeCache({ scope: nativeScope, pages: found, fresh: true })
      }, [nativeScope, abortNativeDiscovery])
      const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false)
      const [navigationOpen, setNavigationOpen] = useState(false)
      const navigationId = React.useId()
      const [overlay, setOverlay] = useState(null)
      const overlayId = React.useId()
      const dirtyPreferences = useRef({ preferences: false, gateway: false })
      const discardDestination = useRef(null)
      const overlayIntent = useRef(null)
      const overlayDestination = useRef(null)
      const [dialogKind, setDialogKind] = useState('commands')
      const [commandInstance, setCommandInstance] = useState(0)
      const [active, setActive] = useState(true)
      const [catalogBusy, setCatalogBusy] = useState(false)
      const [catalogIssue, setCatalogIssue] = useState(null)
      const catalogPending = useRef(false)
      const shellRef = useRef(null)
      const mainRef = useRef(null)
      const compactRef = useRef(null), navFrom = useRef(null), endNavMotion = useRef(null)
      const trigger = useRef(null)
      const lastBySpace = useRef({})
      const focusCanvas = useRef(false)
      const nativeReturn = useRef(null)
      const pendingScroll = useRef(null)
      const settingsPosition = useRef(null)
      const disclaimerTrigger = useRef(null)
      const mountedRoute = useRef(false)
      const initialPluginRoute = useRef(route.startsWith('plugin:') ? route : null)
      const initialPluginSeen = useRef(false)

      const [disclaimerOpen, setDisclaimerOpen] = useState(null)
      useEffect(() => {
        if (disclaimer.status === 'ready' && disclaimer.data?.acknowledged === false) setDisclaimerOpen('first')
      }, [disclaimer.status, disclaimer.data])

      const spaces = useMemo(() => spacesFor(data, data ? nativePages ?? [] : []), [data, nativePages])
      const pages = useMemo(() => pageIdsFor(spaces), [spaces])
      const initialRouteKnown = pages.has(route) && initialPluginRoute.current === route
      if (initialRouteKnown) initialPluginSeen.current = true
      const unresolvedInitialPlugin = initialPluginRoute.current === route && !pages.has(route) && !initialPluginSeen.current
      const pendingNativeRoute = unresolvedInitialPlugin && nativePages === null ? route : null
      const { page, space } = pages.get(route) ?? pages.get(route.startsWith('plugin:')
        ? pendingNativeRoute ? 'native-pages' : unresolvedInitialPlugin ? 'free' : 'extensions'
        : 'free')
      useEffect(() => abortNativeDiscovery, [nativeScope, abortNativeDiscovery])
      const wantDiscovery = Boolean(data && !authStatus && (navigationOpen || overlay === 'commands' || page.id === 'extensions') &&
        page.id !== 'native-pages' && !page.id.startsWith('plugin:'))
      useEffect(() => {
        if (!wantDiscovery || nativeCache?.scope === nativeScope && nativeCache.fresh || nativeFlight.current) return
        const controller = new AbortController()
        const request = { controller }
        nativeFlight.current = request
        void discoverNativePages(nativePagesRequest, controller.signal).then(found => {
          if (!controller.signal.aborted) setNativeCache({ scope: nativeScope, pages: found, fresh: true })
        }).catch(() => { /* the native pages panel handles permission and retries */ }).finally(() => {
          if (nativeFlight.current === request) nativeFlight.current = null
        })
      }, [wantDiscovery, nativeScope, nativeCache])
      const reconnect = useCallback(() => {
        invalidateNativePages()
        if (reconnectSession) return reconnectSession()
        summary.reload?.()
        stats.reload?.()
      }, [reconnectSession, summary.reload, stats.reload, invalidateNativePages])
      useEffect(() => {
        let attempt = 0
        const goOffline = () => { attempt++; setOffline(true) }
        const goOnline = async () => {
          const current = ++attempt
          await reconnect()
          if (current === attempt && navigator.onLine !== false) setOffline(false)
        }
        window.addEventListener?.('offline', goOffline)
        window.addEventListener?.('online', goOnline)
        return () => {
          attempt++
          window.removeEventListener?.('offline', goOffline)
          window.removeEventListener?.('online', goOnline)
        }
      }, [reconnect])
      useEffect(() => {
        let inViewport = true
        const update = () => setActive(inViewport && document.hidden !== true)
        update()
        document.addEventListener?.('visibilitychange', update)
        const observer = typeof IntersectionObserver === 'function' && shellRef.current
          ? new IntersectionObserver(entries => { inViewport = entries.some(entry => entry.isIntersecting); update() }) : null
        if (observer) observer.observe(shellRef.current)
        return () => { document.removeEventListener?.('visibilitychange', update); observer?.disconnect() }
      }, [])
      useEffect(() => {
        if (route !== page.id) {
          if (pendingNativeRoute) return
          if (data) setRoute(page.id)
          return
        }
        lastBySpace.current[space.id] = page.id
        // Keep the historical storage value for the former subscriptions
        // workspace. Loading it still migrates to the new accounts route.
        writePreference(TAB_KEY, page.id === 'accounts' ? 'workspace' : page.id)
      }, [data, route, page.id, space.id, pendingNativeRoute])
      const previousPermission = useRef(null)
      useEffect(() => {
        const before = previousPermission.current
        previousPermission.current = authStatus
        if (!(before === 401 || before === 403) || authStatus || !data) return
        const frame = requestAnimationFrame(() => mainRef.current?.focus({ preventScroll: true }))
        return () => cancelAnimationFrame(frame)
      }, [authStatus, data])
      const scrollContainer = () => {
        let node = shellRef.current?.parentElement
        while (node && node !== document.body) {
          if (isScrollContainer(node) || scrollLocks.has(node)) return node
          node = node.parentElement
        }
        return document.scrollingElement ?? document.documentElement
      }
      useEffect(() => {
        if (!mountedRoute.current) { mountedRoute.current = true; return }
        const destination = pendingScroll.current
        pendingScroll.current = null
        let frame, attempt = 0
        const restore = () => {
          const scroller = destination?.container?.isConnected ? destination.container : scrollContainer()
          const top = destination?.top ?? 0
          scroller.scrollTo({ top, left: 0, behavior: 'instant' })
          const row = destination?.route
            ? Array.from(mainRef.current?.querySelectorAll('[data-ofm-native-row],[data-ofm-return]') ?? [])
              .find(button => (button.dataset.ofmNativeRow ?? button.dataset.ofmReturn) === destination.route)
            : null
          if (destination && (Math.abs(scroller.scrollTop - top) > 2 || destination.route && !row) && attempt++ < 8) {
            frame = requestAnimationFrame(restore)
            return
          }
          if (focusCanvas.current || destination?.route) {
            focusCanvas.current = false
            const target = row ?? mainRef.current
            target?.focus({ preventScroll: true })
          }
        }
        frame = requestAnimationFrame(restore)
        return () => cancelAnimationFrame(frame)
      }, [route])
      const moveNavigation = open => {
        const panel = compactRef.current
        navFrom.current = {
          top: mainRef.current.getBoundingClientRect().top,
          shown: panel.getBoundingClientRect().bottom - panel.parentElement.getBoundingClientRect().top,
        }
        setNavigationOpen(open)
      }
      useLayoutEffect(() => {
        const from = navFrom.current
        navFrom.current = null
        endNavMotion.current?.()
        const panel = compactRef.current, main = mainRef.current
        if (!from || !motion || !panel.animate) return
        const preference = window.matchMedia('(prefers-reduced-motion: reduce)')
        if (preference.matches) return
        const clip = panel.parentElement
        if (!navigationOpen) clip.dataset.ofmClosing = ''
        const height = panel.getBoundingClientRect().height
        const style = getComputedStyle(panel)
        const duration = parseFloat(style.getPropertyValue('--dur-2'))
        if (!height || !duration) { delete clip.dataset.ofmClosing; return }

        // Slide the navigation box itself so its bounds end at the moving content edge.
        const shift = from.top - main.getBoundingClientRect().top
        const options = { duration, easing: style.getPropertyValue('--ease-ofm').trim(), fill: 'both' }
        const slide = (node, a, b) => node.animate([{ transform: 'translateY(' + a + 'px)' }, { transform: 'translateY(' + b + 'px)' }], options)
        const animations = [slide(panel, Math.min(height, Math.max(0, from.shown)) - height, navigationOpen ? 0 : -height)]
        if (shift) {
          animations.push(slide(main, shift, 0))
          const notice = shellRef.current.querySelector(':scope > [data-ofm-notice=offline]')
          if (notice) animations.push(slide(notice, shift, 0))
        }
        const onPreference = () => { if (preference.matches) settle() }
        const settle = () => {
          endNavMotion.current = null
          delete clip.dataset.ofmClosing
          preference.removeEventListener('change', onPreference)
          animations.forEach(animation => animation.cancel())
        }
        endNavMotion.current = settle
        preference.addEventListener('change', onPreference)
        void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
          if (endNavMotion.current === settle) settle()
        })
      }, [navigationOpen, route, motion])
      useLayoutEffect(() => () => endNavMotion.current?.(), [])
      const navigationTrigger = () => shellRef.current?.querySelector('.ofm_navtoggle button')
      const navigationKeys = event => {
        if (!navigationOpen || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || overlay) return
        event.preventDefault()
        event.stopPropagation()
        moveNavigation(false)
        navigationTrigger()?.focus({ preventScroll: true })
      }
      const rememberSettings = () => {
        const container = scrollContainer()
        settingsPosition.current = { container, top: container.scrollTop }
      }
      const navigate = (id, focus = false) => {
        if (!pages.has(id)) return
        if (id === route) {
          if (navigationOpen) {
            moveNavigation(false)
            if (focus) mainRef.current?.focus({ preventScroll: true })
          }
          return
        }
        if (route === 'settings' && Object.values(dirtyPreferences.current).some(Boolean)) {
          discardDestination.current = id
          showOverlay('discard', document.activeElement)
          return
        }
        if (route === 'settings' && !navigationOpen) rememberSettings()
        if (id === 'settings') pendingScroll.current = settingsPosition.current
        if (page.id === 'native-pages' && id.startsWith('plugin:') && focus) {
          const container = scrollContainer()
          nativeReturn.current = { container, top: container.scrollTop, route: id }
        }
        if (route.startsWith('plugin:') && id === 'native-pages') {
          pendingScroll.current = nativeReturn.current?.route === route ? nativeReturn.current : null
          nativeReturn.current = null
        }
        if (route === 'free' && id === 'ledger' && focus) {
          const container = scrollContainer()
          nativeReturn.current = { container, top: container.scrollTop, route: id }
        }
        if (route === 'ledger' && id === 'free') {
          pendingScroll.current = nativeReturn.current?.route === route ? nativeReturn.current : null
          nativeReturn.current = null
        }
        setNavigationOpen(false)
        focusCanvas.current = focus
        setRoute(id)
      }
      useEffect(() => {
        const root = shellRef.current
        if (typeof ResizeObserver !== 'function' || !root) return
        const navSelector = '.ofm_context button,.ofm_rail button,.ofm_navtoggle button,.ofm_compactnav button,.ofm_commandbutton'
        let compact = root.getBoundingClientRect().width < 840
        let focused = document.activeElement?.closest(navSelector)
        const track = event => {
          if (event.target !== document.body) focused = event.target.closest?.(navSelector) ?? null
        }
        const release = event => { if (!focused?.contains(event.target)) focused = null }
        document.addEventListener('focusin', track)
        document.addEventListener('pointerdown', release)
        const observer = new ResizeObserver(entries => {
          const next = entries[0].contentRect.width < 840
          if (next === compact) return
          compact = next
          if (!compact) setNavigationOpen(false)
          if (!focused || !root.contains(focused) || root.querySelector('dialog:modal')) return
          const actual = document.activeElement
          if (actual !== focused && actual !== document.body || focused.closest('.ofm_commandbutton')) return
          const to = compact ? '.ofm_navtoggle button' : '.ofm_context [aria-current=page]'
          root.querySelector(to)?.focus({ preventScroll: true })
        })
        observer.observe(root)
        return () => {
          observer.disconnect()
          document.removeEventListener('focusin', track)
          document.removeEventListener('pointerdown', release)
        }
      }, [])
      const dialogFallback = useCallback(() => {
        const root = shellRef.current
        const contextPage = root?.querySelector('.ofm_context [aria-current=page]')
        if (contextPage?.getClientRects().length) return contextPage
        const menu = root?.querySelector('.ofm_navtoggle button')
        if (menu?.getClientRects().length) return menu
        return mainRef.current
      }, [])
      const showOverlay = (kind, source) => {
        if (overlayIntent.current === kind) return
        overlayIntent.current = kind
        overlayDestination.current = null
        if (kind === 'commands') {
          setNavigationOpen(false)
          setCommandInstance(instance => instance + 1)
        }
        if (!shellRef.current?.querySelector('.ofm_dialog[open]')) {
          trigger.current = source
          setDialogKind(kind)
        }
        setOverlay(kind)
      }
      const closeOverlay = (destination = null) => {
        if (overlayIntent.current === null) return
        overlayIntent.current = null
        overlayDestination.current = destination
        setOverlay(null)
      }
      const handoffOverlay = () => {
        const next = overlayIntent.current
        if (!next) return
        setDialogKind(next)
      }
      const navigateAfterOverlay = () => {
        const destination = overlayDestination.current
        overlayDestination.current = null
        if (!destination || route === destination || !pages.has(destination)) return false
        navigate(destination, true)
        return true
      }
      useEffect(() => {
        const shortcut = event => {
          if (!active || !shellRef.current || event.defaultPrevented || event.isComposing ||
            !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return
          const target = document.activeElement
          if (!shellRef.current.contains(target) && target !== document.body) return
          const modal = shellRef.current.querySelector('dialog:modal')
          if (modal && modal.id !== overlayId) return
          if (disclaimerOpen || overlayIntent.current === 'discard' || document.querySelector('dialog:modal:not(.ofm_dialog),:not(dialog)[aria-modal=true]:not([hidden])')) return
          event.preventDefault()
          if (overlayIntent.current === 'commands') closeOverlay()
          else showOverlay('commands', target === document.body
            ? shellRef.current.querySelector('.ofm_commandbutton:not([hidden])') : target)
        }
        window.addEventListener?.('keydown', shortcut)
        return () => window.removeEventListener?.('keydown', shortcut)
      }, [active, overlay, disclaimerOpen])

      const toggleEffects = () => setEffects(current => {
        const next = !current
        writePreference(EFFECTS_KEY, next ? 'on' : 'off')
        return next
      })
      const toggleMotion = () => setMotion(current => {
        const next = !current
        writePreference(MOTION_KEY, next ? 'on' : 'off')
        return next
      })
      const selectTheme = next => {
        writePreference(THEME_KEY, next)
        setTheme(next)
        document.querySelectorAll('.ofm_portal').forEach(node => applyPortalAppearance(node, t))
      }
      const runCatalog = async path => {
        if (catalogPending.current) return
        catalogPending.current = true
        const refresh = path === '/refresh'
        const epoch = props.generation?.current
        setCatalogBusy(true)
        try {
          const result = await post(path, undefined, 600_000)
          if (epoch !== props.generation?.current) return
          if (refresh) {
            const sources = result?.sources
            const failed = ['free', 'sealed', 'kilo'].filter(id => sources?.[id]?.ok === false && sources[id].skipped !== true)
            setCatalogIssue(failed.length ? { failed } : typeof sources?.free?.ok === 'boolean' ? null : { unconfirmed: true })
          }
          reconnect()
        } catch (error) {
          if (epoch !== props.generation?.current) return
          if (refresh) setCatalogIssue({ failed: [] })
          else showToast({ title: t('settings.failed'), body: String(error?.message ?? error), tone: 'warn' })
        } finally {
          catalogPending.current = false
          setCatalogBusy(false)
        }
      }
      const effectsControl = h('div', { className: 'ofm_effectcontrol ofm_utility', title: t('effects.hint') },
        h(Switch, { checked: effects, label: t('effects.enabled'), onChange: toggleEffects }))

      const transportLost = offline || Boolean(!authStatus && data && summary.httpStatus !== 401 && summary.httpStatus !== 403 &&
        (summary.status === 'error' || summary.error))
      const disconnected = useRef(false)
      const [reconnectReceipt, setReconnectReceipt] = useState(false)
      useEffect(() => {
        if (transportLost) { disconnected.current = true; setReconnectReceipt(false) }
        else if (authStatus) disconnected.current = false
        else if (disconnected.current && summary.status === 'ready') {
          disconnected.current = false
          setReconnectReceipt(true)
        }
      }, [transportLost, authStatus, summary.status])
      const synced = Number.isFinite(summary.syncedAt) ? new Date(summary.syncedAt).toLocaleString(languageTag(t)) : t('atlas.unknown')
      const reconnectAction = h(AtlasButton, { variant: 'secondary', busy: summary.status === 'loading', onClick: reconnect },
        summary.status === 'loading' ? t('atlas.retrying') : t('atlas.reconnect'))
      const status = {
        label: offline ? t('atlas.offline') : transportLost ? t('atlas.localLost') : data && !authStatus ? t('atlas.connected') : t('atlas.unknown'),
        tone: offline || transportLost ? 'warn' : data && !authStatus ? 'ok' : undefined,
        icon: offline || transportLost ? 'offline' : data && !authStatus ? 'check' : 'pulse',
        hidden: page.id === 'free' && Boolean(authStatus || transportLost || !data),
      }
      const commands = Array.from(pages.values()).filter(({ page: dest }) => dest.navHidden !== true).map(({ page: dest, space: group }) => ({
        id: dest.id, label: dest.navName ?? pageLabel(t, dest), group: t(group.label), icon: group.icon, destination: dest.id,
        keywords: ({ logs: '请求 request', eac: '协付 GitHub 授权', 'native-accounts': '账号 account' })[dest.id],
      }))
      commands.push({ id: 'sync', label: t('atlas.refresh'), group: t('atlas.actions'), icon: 'pulse', run: reconnect })
      const forward = data?.settings?.forward
      const port = forward?.actualPort
      if (forward?.running === true && Number.isSafeInteger(port) && port > 0) {
        const host = forward.host || '127.0.0.1'
        const address = `http://${host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host}:${port}/v1`
        commands.push({ id: 'copy-endpoint', label: t('atlas.copyEndpoint'), group: t('atlas.actions'), icon: 'link',
          run: () => copy(address, ok => showToast(ok ? { title: t('atlas.copyDone') } : { title: t('atlas.copyFailed'), tone: 'warn' })),
        })
      }
      const layoutProps = {
        ...props, page, space, navigate, status, synced, disconnected: transportLost, effects, motion, theme, toggleMotion, toggleEffects, effectsControl, selectTheme,
        catalogBusy, catalogIssue, reconnectAction, refresh: () => runCatalog('/refresh'), reprobe: () => runCatalog('/reprobe'),
        onExtensionsChanged: () => { invalidateNativePages(); summary.reload() },
        dirtyPreferences, scrollContainer, disclaimer, showDisclaimer: event => {
          disclaimerTrigger.current = event.currentTarget
          setDisclaimerOpen('read')
        }, setNativePages, pendingNativeRoute,
      }

      let content
      if (data && !authStatus) content = page.render(layoutProps)
      else if (authStatus === 401 || authStatus === 403) {
        const expired = authStatus === 401
        content = h(PageState, { kind: 'permission', title: t(expired ? 'atlas.sessionExpired' : 'atlas.noPermission'),
          detail: h(Fragment, null, t(expired ? 'atlas.sessionHint' : 'atlas.permissionHint'),
            recovering || recoveryFailed || recoveryDenied ? h('span', { className: 'ofm_accesscheck', role: 'status' },
              recoveryDenied ? t('atlas.stillNoPermission') : t(recovering ? 'atlas.checkingAccess' : 'atlas.accessCheckFailed')) : null),
          action: h(AtlasButton, { variant: 'secondary', busy: recovering, onClick: reconnect }, t(expired ? 'atlas.sessionReload' : 'atlas.permissionRetry')),
        })
      } else if (offline) {
        content = h(PageState, { kind: 'error', title: t('atlas.offline'), detail: t('atlas.offlineStart'), action: reconnectAction })
      } else if (summary.status === 'error') {
        content = h(PageState, { kind: 'error', title: t('atlas.connectionFailed'), detail: t('atlas.connectionFailedHint'), action: reconnectAction })
      } else {
        content = h(Loading, { t, detail: t('atlas.connectingHint') })
      }

      const ready = Boolean(data && !authStatus)
      const ownHeader = page.id === 'free' || ready && ['channels', 'eac', 'native-accounts'].includes(page.id)
      if (page.id === 'free' && !ready) {
        const waiting = !authStatus && !offline && summary.status === 'loading'
        content = h('div', { className: 'ofm_overview', 'data-overview-state': waiting ? 'loading' : 'blocked' },
          h(PageHeader, { title: t('atlas.overview'), description: t('atlas.overviewHint') }),
          waiting ? h(OverviewSkeleton, { t }) : h('div', { className: 'ofm_overviewproblem' }, content))
      }

      return h('div', { className: 'ofm_root ofm_shell', ref: shellRef, lang: languageTag(t), 'data-page': page.id,
        'data-ofm-availability': ready ? 'ready' : authStatus || offline || summary.status === 'error' ? 'blocked' : 'loading',
        'data-ofm-effects': effects ? 'on' : 'off', 'data-ofm-motion': motion ? 'on' : 'off',
        'data-theme': theme === 'light' || theme === 'dark' ? theme : undefined, 'data-ofm-active': active ? 'true' : 'false',
        onKeyDown: navigationKeys,
      },
        h(SkipLink, { t, mainRef }),
        h('span', { className: 'ofm_live', role: 'status' }, reconnectReceipt && !authStatus ? t('atlas.reconnected') : ''),
        h('div', { className: 'ofm_shellhead' },
          h(Topbar, { t, space, page, status, showOverlay, overlay, overlayId, navigationId, navigationOpen,
            onNavigation: () => {
              // The inline menu can shift the host scroll position as it opens.
              if (!navigationOpen && route === 'settings') rememberSettings()
              if (navigationOpen) navigationTrigger()?.focus({ preventScroll: true })
              moveNavigation(!navigationOpen)
            } },
            page.id !== 'settings' ? effectsControl : null),
          h('div', { className: 'ofm_compactclip' },
            h('div', { ref: compactRef, className: 'ofm_compactnav', id: navigationId, hidden: !navigationOpen, inert: !navigationOpen },
              h('div', { className: 'ofm_compactinner' },
                h(CompactNavigation, { t, spaces, space, activePage: page.id, open: navigationOpen,
                  onNavigate: id => navigate(id, true) }))))),
        transportLost && data && !authStatus && page.id !== 'free' ? h(InlineNotice, { icon: 'offline', tone: 'warn', role: 'status', title: status.label,
          detail: `${t(offline ? 'atlas.offlineHint' : 'atlas.localLostHint')} ${t('atlas.synced')} · ${synced}`, action: reconnectAction,
        }) : null,
        h(IconRail, { t, spaces, current: space, onSelect: next => {
          const last = lastBySpace.current[next.id]
          navigate(pages.has(last) ? last : next.pages[0].id)
        } }),
        h(ContextNav, { t, space, activePage: page.id, onNavigate: navigate }),
        h(LegacyRouteCompatibility, { t, activePage: page.id, onNavigate: navigate }),
        // Overview owns its header. Keep the canvas and the shared workspace
        // mounted while navigation, theme, language and connection state change.
        h('main', { className: 'ofm_workspace', id: MAIN_ID, ref: mainRef, tabIndex: -1, 'aria-label': pageLabel(t, page) },
          ownHeader ? content : [
            h(PageHeader, { key: 'page-title', title: pageLabel(t, page),
              description: page.source ?? (page.id === 'settings' ? t('atlas.settingsPageHint') : page.id === 'resources' ? t('atlas.resourceHint') : undefined) }),
            h(Fragment, { key: 'page-content' }, content),
          ]),
        h(Dialog, { t, id: overlayId, title: dialogKind === 'discard' ? t('atlas.discardTitle') : t('atlas.commands'),
          subtitle: dialogKind === 'discard' ? t('atlas.discardDetail') : undefined,
          className: dialogKind === 'commands' ? 'ofm_commanddialog' : '', open: overlay === dialogKind,
          handoff: overlay !== null && overlay !== dialogKind, motion,
          onClose: () => closeOverlay(), onHandoff: handoffOverlay, onExited: navigateAfterOverlay, trigger, fallback: dialogFallback,
        },
          dialogKind === 'discard' ? h('div', { className: 'ofm_choiceactions' },
            h(AtlasButton, { variant: 'secondary', 'data-ofm-autofocus': '', onClick: () => closeOverlay() }, t('atlas.cancel')),
            h(AtlasButton, { variant: 'danger', onClick: () => {
              dirtyPreferences.current = { preferences: false, gateway: false }
              closeOverlay(discardDestination.current)
            } }, t('atlas.discard')))
          : h(CommandPalette, { instance: commandInstance, t, entries: commands, onRun: entry => {
            if (overlayIntent.current !== 'commands') return
            closeOverlay(entry.destination)
            // Copy relies on the browser's user gesture, so run it in this stack.
            entry.run?.()
          } })),
        disclaimer.data?.sections
          ? h(Disclaimer, { t, copy: disclaimer.data, open: disclaimerOpen !== null, motion,
            firstRead: disclaimerOpen === 'first', trigger: disclaimerTrigger, fallback: mainRef,
            onClose: () => setDisclaimerOpen(null) }) : null)
    }

    /** Surface an active local lane lock and its release action even without a configured exit.
     * The countdown follows summary refreshes. */
    function LaneLockBanner(props) {
      const { t, summary, busy } = props
      // Accept the useAsync result or a raw summary payload.
      const payload = summary?.data ?? summary
      const gate = payload?.laneGate
      const [pending, setPending] = useState(false)
      const [note, setNote] = useState('')
      if (gate === undefined || gate.ok !== false) return null
      // Show elapsed and remaining time relative to the current read.
      const since = Number.isFinite(gate.since) ? ago(gate.since, t.locale) : '—'
      const until = Number.isFinite(gate.retryAt) ? ago(gate.retryAt, t.locale) : '—'
      // Preserve the upstream reason beside the local summary.
      const said = typeof gate.message === 'string' && gate.message.trim() !== '' ? gate.message.trim() : ''
      const release = async () => {
        setPending(true)
        setNote('')
        try {
          await post('/lane/clear')
          setNote(t('laneLock.released'))
          summary.reload?.()
        } catch (error) {
          setNote(t('laneLock.failed').replace('{message}', String(error?.message ?? error).slice(0, 140)))
        } finally {
          setPending(false)
        }
      }
      return h('div', { className: 'ofm_callout ofm_error', role: 'alert' },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 } },
          h('strong', null, t('laneLock.title')),
          h('span', null, (gate.state === 'locked' ? t('laneLock.locked') : t('laneLock.quota'))
            .replace('{since}', since).replace('{until}', until)),
          said === '' ? null : h('span', { className: 'ofm_mono', style: { opacity: 0.85, wordBreak: 'break-word' } }, said),
          h('span', { className: 'ofm_note' }, t('laneLock.stale')),
          h('span', { className: 'ofm_note' }, t('laneLock.hint')),
          note === '' ? null : h('span', { className: 'ofm_note', role: 'status' }, note)),
        h(Button, { kind: 'primary', busy: pending, disabled: busy || pending, onClick: release },
          pending ? t('laneLock.releasing') : t('laneLock.release')))
    }

    function SponsorBanner({ t }) {
      return h('aside', { className: 'ofm_sponsor_banner', 'aria-label': t('sponsor.bannerTitle') },
        h('div', { className: 'ofm_sponsor_logo', 'aria-hidden': 'true' },
          h('img', { src: SPONSOR_LOGO, alt: '', width: 56, height: 56, style: { display: 'block', objectFit: 'contain', borderRadius: 'inherit' } })),
        h('div', { className: 'ofm_sponsor_bannerbody' },
          h('span', { className: 'ofm_sponsor_kicker' }, t('sponsor.bannerTag')),
          h('h3', null, t('sponsor.bannerTitle')),
          h('p', null, t('sponsor.bannerDescription'))),
        h('a', { className: 'ofm_sponsor_cta', href: SPONSOR_CARD_URL, target: '_blank', rel: 'noopener noreferrer' },
          h('span', null, t('sponsor.bannerCta')), h('span', { 'aria-hidden': 'true' }, '↗')))
    }

    function OverviewSummary({ t, models, synced, loading, skeleton, disconnected }) {
      const metrics = [[t('atlas.models'), models]]
      if (!disconnected) metrics.push([t('atlas.synced'), synced])
      return h('dl', { className: 'ofm_statusband', 'aria-hidden': loading || undefined },
        metrics.map(([label, value]) => h('div', { key: label },
          h('dt', null, label),
          h('dd', null, loading ? h('i', { className: 'ofm_shimmerline', 'data-ofm-skeleton': skeleton }) : value))))
    }
    function OverviewSkeleton({ t }) {
      const visible = useSkeletonDelay()
      return h(Fragment, null,
        h(OverviewSummary, { t, loading: true, skeleton: visible }),
        h(OverviewAccess, { t, loading: true }),
        h('div', { className: 'ofm_overviewgrid' },
          h('section', { className: 'ofm_usageview', 'data-ofm-state': 'loading' },
            h('header', null, h('h2', null, t('atlas.usage')), h('p', null, t('atlas.rangeSeven'))),
            h('div', { className: 'ofm_usageslot', role: 'status' },
              h('p', { className: 'ofm_usagemeta' }, t('atlas.connecting')),
              h(ChartSkeleton, { visible })),
            h('div', { className: 'ofm_pagebaractions ofm_usageactionplaceholder', 'aria-hidden': 'true' },
              h('i', { className: 'ofm_shimmerline', 'data-ofm-skeleton': visible })))))
    }
    function ChartSkeleton({ visible }) {
      const delayed = useSkeletonDelay(visible === undefined)
      return h('div', { className: 'ofm_chartskeleton', 'aria-hidden': 'true', 'data-ofm-skeleton': visible ?? delayed }, h('i'), h('i'))
    }
    function OverviewAccess({ t, forward, navigate, loading, disconnected }) {
      const state = loading || disconnected ? t('atlas.unknown')
        : forward?.running === true ? t('forward.running') : t('forward.stopped')
      return h('section', { className: 'ofm_overviewaccess' },
        h('h2', null, t('atlas.localAccess')),
        h('div', { className: 'ofm_overviewaccessgroup' },
          h('div', { className: 'ofm_overviewgateway' }, h(AtlasIcon, { name: 'link' }), h('strong', null, t('atlas.localGateway')),
            h('span', { className: 'ofm_badgestate', 'data-ofm-tone': forward?.running === true && !disconnected ? 'ok' : undefined },
              h('i', { className: 'ofm_statusdot', 'aria-hidden': 'true' }), state),
            h(AtlasButton, { variant: 'primary', disabled: loading || disconnected, onClick: () => navigate('gateway', true) }, t('nav.tab.gateway'))),
          h('details', null, h('summary', null, t('atlas.connectionPath')),
            h('ol', null, h('li', null, t('atlas.localGateway')), h('li', null, t('nav.tab.gateway')), h('li', null, t('nav.tab.workspace'))))))
    }
    function FreePage({ t, data, summary, stats, eacAuth, eacState, status, synced, navigate, busy, disconnected, reconnectAction }) {
      const authorization = eacAuth
      const authorizationView = eacStatusView(t, authorization, eacState)
      const account = authorizationView.label
      const laneUnavailable = data.laneAvailable === false
      const disabled = data.settings?.enabled === false
      const inspection = [
        authorizationView.kind !== 'unavailable' ? { key: 'eac', icon: authorizationView.icon,
          title: t('atlas.accountStatus'), detail: account, destination: 'eac', action: t('nav.tab.eac') }
          : laneUnavailable ? { key: 'lane', icon: 'lock', title: t('atlas.unavailable'), detail: t('atlas.unavailableHint'),
            destination: 'models', action: t('nav.tab.free') } : null,
        disabled ? { key: 'paused', icon: 'alert', title: t('atlas.paused'), destination: 'settings', action: t('atlas.settings') } : null,
      ].filter(Boolean)
      const catalogCount = Array.isArray(data.catalog) ? data.catalog.length.toLocaleString(languageTag(t)) : t('atlas.unknown')
      const syncTime = Number.isFinite(summary.syncedAt) ? new Date(summary.syncedAt) : null
      const displaySyncTime = syncTime ? h('time', { dateTime: syncTime.toISOString(), title: synced },
        syncTime.toLocaleString(languageTag(t), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })) : synced
      return h('div', { className: 'ofm_overview', 'data-overview-state': disconnected ? 'offline' : 'ready' },
        h(PageHeader, { title: t('atlas.overview'), description: t('atlas.overviewHint') }),
        disconnected ? h(InlineNotice, { icon: 'offline', tone: 'warn', role: 'status', title: status.label,
          detail: t(status.label === t('atlas.offline') ? 'atlas.offlineHint' : 'atlas.localLostHint') + ' ' +
            t('atlas.synced') + ' · ' + synced, action: reconnectAction }) : null,
        h(OverviewSummary, { t, models: catalogCount, synced: displaySyncTime, disconnected }),
        h(OverviewAccess, { t, forward: data.settings?.forward, navigate, disconnected }),
        h('div', { className: 'ofm_overviewgrid' },
          h(UsageBrief, { t, stats, navigate, disconnected }),
          inspection.length ? h('aside', { className: 'ofm_inspect', 'aria-label': t('atlas.inspect') },
            inspection.length > 1 ? h('h2', null, t('atlas.inspect')) : null,
            h('ul', { className: 'ofm_inspectlist' }, inspection.map(row => h('li', { className: 'ofm_inspectrow', key: row.key },
              h('span', { className: 'ofm_inspecticon', 'aria-hidden': 'true' }, h(AtlasIcon, { name: row.icon })),
              h('div', { className: 'ofm_inspecttext' }, h('strong', { className: 'ofm_inspectvalue' }, row.title),
                row.detail ? h('p', { className: 'ofm_inspectdetail' }, row.detail) : null),
              row.destination ? h(AtlasButton, { onClick: () => navigate(row.destination, true) }, row.action) : null)))) : null),
        h(LaneLockBanner, { t, summary, busy }),
        h('div', { className: 'ofm_overviewguide' },
          h(AtlasButton, { icon: 'link', onClick: () => navigate('workspace', true) }, t('atlas.clientGuide'))),
        data.update?.applying === true && data.update?.managed !== true ? h(InstallUpdateProgress, {
          t, label: t('upgrade.applying'), detail: t('atlas.upgradeProgressHint'),
        }) : null)
    }
    function UsageBars({ t, days, week = false }) {
      const max = Math.max(1, ...days.map(row => row.total ?? 0))
      const locale = languageTag(t)
      const shortNumber = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 })
      const shortDate = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' })
      const fullDate = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long', day: 'numeric' })
      return h('ol', { className: 'ofm_usageplot', 'data-week': week ? '' : undefined, 'aria-label': t('atlas.usage') },
        days.map(row => {
          const recorded = Number.isFinite(row.total)
          const date = new Date(row.day + 'T00:00:00')
          const exact = recorded ? row.total.toLocaleString(locale) + ' ' + t('atlas.tokenUnit') : t('atlas.noUsageDay')
          const validDate = Number.isFinite(date.getTime())
          return h('li', { key: row.day, 'data-recorded': recorded, title: exact },
            h('strong', null, h('span', { 'aria-hidden': 'true' }, recorded ? shortNumber.format(row.total) : '—'),
              h('span', { className: 'ofm_live' }, exact)),
            h('i', { 'aria-hidden': 'true', style: { '--ofm-value': recorded ? row.total / max : 0 } }),
            h('time', { dateTime: row.day, 'aria-label': validDate ? fullDate.format(date) : undefined },
              validDate ? shortDate.format(date) : row.day))
        }))
    }
    function UsageBrief({ t, stats, navigate, disconnected }) {
      const today = new Date()
      const dates = Array.from({ length: 7 }, (_unused, index) =>
        new Date(today.getFullYear(), today.getMonth(), today.getDate() + index - 6))
      const reported = new Map((stats.data?.days ?? []).filter(row => Number.isFinite(row.total)).map(row => [row.day, row.total]))
      const days = dates.map(date => {
        const day = todayKey(date)
        return { day, total: reported.get(day) }
      })
      const recorded = days.filter(row => Number.isFinite(row.total))
      const total = recorded.reduce((sum, row) => sum + row.total, 0)
      const format = new Intl.DateTimeFormat(languageTag(t), { month: 'numeric', day: 'numeric' })
      const dateRange = t('atlas.usageDateRange').replace('{from}', format.format(dates[0])).replace('{through}', format.format(today))
      return h('section', { className: 'ofm_usageview', 'aria-busy': stats.status === 'loading' || undefined, 'aria-label': t('atlas.usage') },
        h('header', null, h('h2', null, t('atlas.usage')), h('p', null, recorded.length ? dateRange : t('atlas.rangeSeven'))),
        h('div', { className: 'ofm_usageslot' },
          stats.status === 'error' ? h(InlineNotice, { icon: 'alert', role: 'alert', tone: 'err', title: t('atlas.usageFailed'),
            action: h(AtlasButton, { variant: 'secondary', onClick: stats.reload }, t('retry')),
          }) : null,
          recorded.length ? h(Fragment, null,
            h('p', { className: 'ofm_usagemeta', title: t('atlas.usageHint') }, h('span', null, t('atlas.total')),
              h('span', { className: 'ofm_usagenumber' },
                h('strong', { className: 'ofm_usagetotal' }, total.toLocaleString(languageTag(t))), h('span', null, t('atlas.tokenUnit')))),
            h(UsageBars, { t, days, week: true }),
            recorded.length < days.length ? h('p', { className: 'ofm_usagekey' }, t('atlas.usageDayKey')) : null)
            : stats.status === 'loading' && !stats.data ? h(Fragment, null, h('p', { role: 'status' }, t('atlas.usageLoading')), h(ChartSkeleton))
              : stats.status === 'error' ? null
                : h(PageState, { kind: 'empty', compact: true, title: t('atlas.noHistory'), detail: t('atlas.noHistoryHint') })),
        h('div', { className: 'ofm_pagebaractions' },
          h(AtlasButton, { icon: 'chevron', 'data-ofm-return': 'ledger', onClick: () => navigate('ledger', true) }, t('atlas.usageRecords'))))
    }
    function UsagePage({ t, stats, ctx, navigate }) {
      useEffect(() => {
        const timer = setInterval(stats.reload, 60_000)
        return () => clearInterval(timer)
      }, [stats.reload])
      return h(Fragment, null,
        h(AtlasButton, { icon: 'chevron', onClick: () => navigate('free', true) }, t('atlas.returnOverview')),
        h(LedgerPage, { t, ctx, stats, navigate }))
    }
    function CatalogRefreshNotice({ t, data, catalogIssue, catalogBusy, refresh }) {
      if (!catalogIssue) return null
      const names = { free: t('free.title'), sealed: 'EAC', kilo: 'Kilo' }
      const title = catalogIssue.unconfirmed ? t('atlas.catalogUnconfirmed')
        : [t('atlas.catalogFailed'), ...catalogIssue.failed.map(id => names[id])].join(' · ')
      const at = data.catalogSyncedAt
      return h(InlineNotice, { icon: 'alert', tone: 'warn', role: 'alert', title,
        detail: data.catalog?.length ? t('atlas.catalogLast').replace('{time}', at > 0 ? new Date(at).toLocaleString(languageTag(t)) : t('atlas.unknown')) : undefined,
        action: h(AtlasButton, { busy: catalogBusy, onClick: refresh }, t('retry')) })
    }
    function ModelDirectory(props) {
      const { t, data, summary, eacAuth, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe, disconnected } = props
      const { total, selectable, anonymous, kilo: kiloCount, counts } = freePoolView(data)
      const unknown = counts.unknown ?? 0
      const known = Math.max(0, total - unknown)
      const pct = total > 0 ? Math.round(100 * selectable / total) : null
      return h('div', { className: 'ofm_page' },
        h(LaneLockBanner, { t, summary, busy }),
        data.bun === false ? h(InlineNotice, { icon: 'alert', tone: 'warn', title: t('ext.bunMissing'), detail: t('ext.bunHint') }) : null,
        h('div', { className: 'ofm_pagebar' },
          h('p', null, t('section.modelsHint')),
          h('div', { className: 'ofm_pagebaractions' },
            h(AtlasButton, { variant: total ? 'primary' : 'secondary', disabled: busy, busy: catalogBusy, onClick: refresh }, t('refresh')),
            h(AtlasButton, { variant: 'secondary', disabled: busy, busy: catalogBusy, onClick: reprobe }, t('reprobe')),
            catalogBusy || summary.status === 'loading' ? h('span', { role: 'status' }, t('probing')) : null)),
        h(CatalogRefreshNotice, props),
        total === 0 ? h(PageState, {
          kind: disconnected ? 'error' : catalogBusy ? 'loading' : 'empty', compact: true, symbol: 'books',
          title: disconnected ? t('atlas.modelsUnknown') : catalogBusy ? t('atlas.modelsReading') : t('atlas.modelsEmpty'),
          detail: disconnected || catalogBusy ? undefined : t('atlas.modelsEmptyHint'),
        }) : null,
        h(Roster, { summary: data, t, onBench: bench, benches, auth: eacAuth, eacLogin, only: 'free', onApply: apply, busy }),
        h('details', { className: 'ofm_catalogpool' },
          h('summary', null, t('free.tankLabel')),
          h('div', { className: 'ofm_tankrow' },
            h(Tank, { pct, label: pct === null ? t('free.tankEmpty') : `${t('free.tankLabel')} ${pct}%`, size: 'xl',
              level: pct >= 60 ? 'ok' : pct >= 30 ? 'busy' : 'over' }),
            h('div', { className: 'ofm_tankside' },
              h('h2', null, t('free.title')),
              h('p', { className: 'ofm_note' }, t('free.sub')),
              h('p', { className: 'ofm_note' }, total > 0
                ? t('free.tankNote').replace('{selectable}', String(selectable)).replace('{total}', String(total))
                : t('free.tankEmpty')),
              h('p', { className: 'ofm_note' }, t('free.statHint')
                .replace('{total}', String(total)).replace('{known}', String(known)).replace('{unknown}', String(unknown))),
              h('p', { className: 'ofm_note' }, t('free.sources').replace('{anonymous}', String(anonymous)).replace('{kilo}', String(kiloCount))),
              h('div', { className: 'ofm_stats' }, Object.entries(counts).map(([kind, count]) =>
                h(Fragment, { key: kind }, stat(String(count), t('state.' + kind)))))))))
    }
    function ApiAccessPage({ t, data, ctx, apply, busy }) {
      return h('div', { className: 'ofm_page' },
        h(GatewayPage, { t, ctx }),
        h(Section, { title: t('section.forward'), hint: t('section.forwardHint') },
          h(Forward, { settings: data.settings, t, onApply: apply, busy })))
    }
    function LocalGatewaySettings({ t, forward, apply, busy, navigate, dirtyPreferences }) {
      const [draft, setDraft] = useState({})
      const [saved, setSaved] = useState(null)
      const values = { enabled: forward?.enabled === true, host: forward?.host ?? '127.0.0.1', port: forward?.port ?? 0, ...draft }
      const dirty = Object.keys(draft).length > 0
      useLayoutEffect(() => {
        dirtyPreferences.current.gateway = dirty
        return () => { dirtyPreferences.current.gateway = false }
      }, [dirty, dirtyPreferences])
      const edit = (key, value) => { setSaved(null); setDraft(current => ({ ...current, [key]: value })) }
      const save = async () => {
        const success = await apply({ forward: draft }, { syncFields: true })
        setSaved(success)
        if (success) setDraft(current => Object.fromEntries(Object.entries(current).filter(([key, value]) => value !== draft[key])))
      }
      return h(SettingsGroup, { label: t('atlas.localAccess') },
        h(SettingsRow, { title: t('forward.enabled'), hint: forward?.running ? t('forward.running') : t('forward.stopped') },
          h(Switch, { checked: values.enabled, label: t('forward.enabled'), hideLabel: true, disabled: busy,
            onChange: () => edit('enabled', !values.enabled) })),
        h(SettingsRow, { title: t('forward.host') }, h('input', { className: 'ofm_input', 'aria-label': t('forward.host'),
          value: values.host, onChange: event => edit('host', event.target.value) })),
        h(SettingsRow, { title: t('forward.port'), hint: t('effect.reconnect.hint') }, h('input', { className: 'ofm_input',
          type: 'number', min: 0, max: 65535, 'aria-label': t('forward.port'), value: values.port,
          onChange: event => edit('port', Number(event.target.value)) })),
        h(SettingsRow, { title: t('atlas.localGateway') },
          h(AtlasButton, { onClick: () => navigate('gateway', true) }, t('nav.tab.gateway'))),
        dirty || saved !== null ? h('div', { className: 'ofm_groupfoot' },
          h('span', { role: 'status' }, saved === false ? t('settings.failed') : dirty ? t('atlas.unsaved') : t('atlas.saved')),
          dirty ? h(AtlasButton, { variant: 'secondary', disabled: busy || !values.host.trim() || !Number.isInteger(values.port) ||
            values.port < 0 || values.port > 65535, onClick: save }, t('forward.apply')) : null) : null)
    }
    function AtlasSettings({ t, data, apply, busy, language, selectLanguage, theme, selectTheme, motion, toggleMotion, effects, toggleEffects, dirtyPreferences, navigate }) {
      const languageHint = React.useId()
      const motionHint = React.useId()
      const [actionsHost, setActionsHost] = useState(null)
      return h('div', { className: 'ofm_page' },
        h('div', { className: 'ofm_settings' },
          h(LocalGatewaySettings, { t, forward: data.settings?.forward, apply, busy, navigate, dirtyPreferences }),
          h(SettingsGroup, { label: t('atlas.navigationSettings') },
            selectLanguage ? h(SettingsRow, { title: t('atlas.language'), hint: t('atlas.languageHint'), hintId: languageHint },
              h(Select, { 'aria-label': t('atlas.language'), 'aria-describedby': languageHint, value: language, onChange: event => selectLanguage(event.target.value) },
                h('option', { value: 'zh', lang: 'zh-CN' }, '简体中文'),
                h('option', { value: 'en', lang: t.locale === 'en' ? 'en' : 'zh-CN' }, t.locale === 'en' ? 'English' : t('atlas.languageEnglish')))) : null,
            h(SettingsRow, { title: t('atlas.theme') },
              h(Select, { 'aria-label': t('atlas.theme'), value: theme, onChange: event => selectTheme(event.target.value) },
                h('option', { value: 'auto' }, t('atlas.themeAuto')), h('option', { value: 'light' }, t('atlas.themeLight')),
                h('option', { value: 'dark' }, t('atlas.themeDark')))),
            h(SettingsRow, { title: t('atlas.motion'), hint: t('atlas.motionHint'), hintId: motionHint },
              h(Switch, { checked: motion, ariaLabel: t('atlas.motion'), hintId: motionHint, onChange: toggleMotion })),
            h(SettingsRow, { title: t('effects.enabled') },
              h(Switch, { checked: effects, ariaLabel: t('effects.enabled'), onChange: toggleEffects }))),
          h(SettingsGroup, { label: t('section.prefs') }, h(Preferences, { summary: data, t, onApply: apply, busy, dirtyRef: dirtyPreferences, actionsHost })),
          h(SettingsGroup, { label: t('section.egress') },
            h(Egress, { settings: data.settings, t, onApply: apply, busy }),
            h('div', { className: 'ofm_groupfoot' }, h('span', null, t('section.egressHint')))),
          h(SettingsGroup, { label: t('section.laneExits') },
            h(LaneExits, { summary: data, t, onApply: apply, busy }),
            h('div', { className: 'ofm_groupfoot' }, h('span', null, t('section.laneExitsHint')))),
          h('div', { className: 'ofm_settingsactions', ref: setActionsHost })))
    }
    function AboutPage({ t, disclaimer, showDisclaimer }) {
      if (disclaimer.status === 'error') return h(PageState, { kind: 'error', title: t('loadFailed'),
        action: h(AtlasButton, { variant: 'secondary', onClick: disclaimer.reload }, t('retry')),
      })
      if (!disclaimer.data?.sections) return h(Loading, { t })
      const copy = disclaimer.data
      return h('div', { className: 'ofm_page' },
        h('div', { className: 'ofm_about' },
          h('p', { className: 'ofm_pagesub' }, copy.intro),
          h('div', { className: 'ofm_aboutmeta' },
            h('span', null, t('disclaimer.version').replace('{n}', copy.version)),
            h(AtlasButton, { onClick: showDisclaimer, variant: 'secondary' }, t('disclaimer.reopen'))),
          h('nav', { className: 'ofm_aboutindex', 'aria-label': copy.title },
            copy.sections.map(section => h('a', { key: section.id, href: '#disclaimer-' + section.id }, section.heading))),
          copy.sections.map(section => h('section', { key: section.id, id: 'disclaimer-' + section.id, className: 'ofm_aboutsection' },
            h('h2', null, section.heading),
            h('p', null, section.body)))))
    }
    function renderWorkspace(props) {
      return h(WorkspacePage, { ...props,
        section: props.page.id === 'accounts' ? 'accounts' : 'tools',
        onSelect: section => props.navigate(section === 'accounts' ? 'accounts' : props.page.id === 'resources' ? 'resources' : 'workspace'),
      })
    }
    function renderLegacyPage({ t, navigate }) {
      return h(PageState, { kind: 'permission', title: t('atlas.legacyPage'), detail: t('atlas.legacyPageHint'),
        action: h(AtlasButton, { onClick: () => navigate('extensions', true) }, t('atlas.returnExtensions')),
      })
    }
    function renderNativePage({ t, page, setNativePages, navigate, pendingNativeRoute }) {
      return h(NativeExtensionPagesPanel, { t, onPages: setNativePages,
        route: page.id.startsWith('plugin:') ? page.id : pendingNativeRoute, onNavigate: navigate,
      })
    }

    const readExtensionIndex = () => api('/extensions', { timeout: 20_000, cache: 'no-store' })

    function ExtensionsPage({ t, onChanged, motion }) {
      const [state, setState] = useState({ status: 'loading' })
      const [busyId, setBusyId] = useState('')
      const busyAction = useRef(null)
      const indexRead = useRef(0)
      const [installIssues, setInstallIssues] = useState({})
      const [detail, setDetail] = useState(undefined)
      const [detailOpen, setDetailOpen] = useState(false)
      const detailTrigger = useRef(null)
      const market = useRef(null)
      const installFocus = useRef(null)
      useLayoutEffect(() => {
        if (busyId || !installFocus.current) return
        const { id, source } = installFocus.current
        installFocus.current = null
        if (source?.isConnected || document.activeElement !== document.body) return
        const row = Array.from(market.current?.querySelectorAll('[data-ofm-extension-id]') ?? [])
          .find(node => node.dataset.ofmExtensionId === id)
        const target = market.current?.querySelector('dialog:modal h2') ?? row?.querySelector('.ofm_extname')
        target?.focus({ preventScroll: true })
      }, [busyId])
      const closeDetail = () => setDetailOpen(false)
      const [tab, setTab] = useState('discover')
      const [query, setQuery] = useState('')
      const [typeFilter, setTypeFilter] = useState('all')
      const [sortKey, setSortKey] = useState('curated')
      const [updatingAll, setUpdatingAll] = useState(false)
      const [autoUpdateBusy, setAutoUpdateBusy] = useState(false)
      const [tagFilter, setTagFilter] = useState('')
      const [updateProgress, setUpdateProgress] = useState(null)
      const [selfTests, setSelfTests] = useState({})
      const searchRef = useRef(null)
      const refreshPath = '/extensions/registry/refresh'
      const load = useCallback(async refresh => {
        const read = ++indexRead.current
        // Keep the displayed index while reading its replacement.
        setState(current => ({ ...current, status: 'loading' }))
        try {
          const payload = await readExtensionIndex()
          if (read !== indexRead.current) return
          // Older hosts can return 200 after falling back to a previously verified index.
          const unconfirmed = refresh && !(payload.registryMeta?.fetchedAt > refresh.fetchedAt)
          const registryError = refresh?.error || payload.registryError || (unconfirmed ? 'REGISTRY_REFRESH_UNCONFIRMED' : '')
          setState({ ...payload, status: 'ready', registryError })
        } catch (error) {
          if (read === indexRead.current) setState(current => ({ ...current, status: 'error', error: String(error?.message ?? error) }))
        }
      }, [])
      useEffect(() => { void load(); return () => { indexRead.current++ } }, [load])
      useEffect(() => {
        const onKey = event => {
          if (event.key !== '/' || event.defaultPrevented === true) return
          const target = event.target
          const tag = target !== null && typeof target === 'object' ? String(target.tagName ?? '').toLowerCase() : ''
          if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable === true) return
          const input = searchRef.current
          if (input === null || input === undefined) return
          event.preventDefault()
          input.focus()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [])
      // Registry rows duplicate the install and update state from the installed list.
      const patchRegistryRow = (id, patch) => setState(current => {
        const registry = current.registry
        if (registry === null || registry === undefined) return current
        return { ...current, registry: { ...registry, plugins: registry.plugins.map(row => row.id === id ? { ...row, ...patch } : row) } }
      })
      const act = async (path, body) => {
        if (busyAction.current) return null
        busyAction.current = path
        setBusyId(body?.id ?? path)
        if (path === '/extensions/install') {
          installFocus.current = { id: body.id, source: document.activeElement }
          setInstallIssues(current => ({ ...current, [body.id]: null }))
        }
        try {
          // A background read may have advanced the host's cache since the last render.
          const before = path === refreshPath ? await readExtensionIndex().catch(() => null) : null
          const payload = await post(path, body, 120_000)
          if (path === '/extensions/install' && payload?.record?.id !== body.id) throw new Error('EXT_NO_INSTALL_RECORD')
          if (path === refreshPath) {
            await load({ fetchedAt: before?.registryMeta?.fetchedAt, error: payload.registryError })
          } else {
            indexRead.current++
            setState(current => ({ ...current, ...payload, status: 'ready' }))
          }
          if (path === '/extensions/install' && payload?.record !== undefined) {
            patchRegistryRow(payload.record.id, {
              installed: true, installedVersion: payload.record.version, updateAvailable: false,
              enabled: payload.record.enabled === true, state: payload.record.state,
            })
          } else if (path === '/extensions/uninstall' && typeof body?.id === 'string') {
            patchRegistryRow(body.id, { installed: false, enabled: false, updateAvailable: false, state: 'stopped' })
          } else if (path === '/extensions/toggle' && payload?.record !== undefined) {
            patchRegistryRow(payload.record.id, { enabled: payload.record.enabled === true, state: payload.record.state })
          }
          onChanged?.()
          return payload
        } catch (error) {
          if (path === '/extensions/install') setInstallIssues(current => ({ ...current, [body.id]: extensionInstallIssue(t, error) }))
          else if (path === refreshPath) {
            indexRead.current++
            setState(current => ({ ...current, status: 'ready', registryError: String(error?.message ?? error) }))
          } else showToast({ title: t('ext.failed'), body: String(error?.message ?? error), tone: 'warn' })
          return null
        } finally { busyAction.current = null; setBusyId('') }
      }
      const installed = state.installed ?? []
      const installedById = new Map(installed.map(record => [record.id, record]))
      const registry = state.registry
      const registryById = new Map((registry?.plugins ?? []).map(plugin => [plugin.id, plugin]))
      const needle = query.trim().toLowerCase()
      const discover = (registry?.plugins ?? []).filter(plugin => {
        if (typeFilter !== 'all' && plugin.type !== typeFilter) return false
        if (needle !== '' && !`${extensionName(t, plugin)} ${plugin.name} ${plugin.id} ${extensionSummary(t, plugin)} ${(plugin.tags ?? []).join(' ')}`.toLowerCase().includes(needle)) return false
        if (tagFilter !== '' && !(plugin.tags ?? []).includes(tagFilter)) return false
        return true
      })
      if (sortKey === 'newest') discover.sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')))
      else if (sortKey === 'name') discover.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')))
      const indexRows = registry?.plugins ?? []
      const filtered = needle !== '' || typeFilter !== 'all' || tagFilter !== ''
      const resetFilters = () => {
        setQuery(''); setTypeFilter('all'); setTagFilter('')
        searchRef.current?.focus()
      }
      const indexRefreshing = busyId === refreshPath
      const refreshIndex = () => { void act(refreshPath) }
      const bundledIndex = state.registryMeta?.source === 'bundled'
      const indexReadAt = state.registryMeta?.fetchedAt
      const signatureFailed = /failed its signature check|REGISTRY_SIGNATURE_(?:INVALID|FAILED)/i.test(state.registryError ?? '')
      const indexIssue = state.registryError || bundledIndex || indexReadAt > 0 && Date.now() - indexReadAt >= 6 * 60 * 60_000
      const channelCount = indexRows.filter(plugin => plugin.type === 'channel').length
      const updates = installed.filter(record => registryById.get(record.id)?.updateAvailable === true)
      const installedSorted = [...installed].sort((a, b) => {
        const ua = registryById.get(a.id)?.updateAvailable === true ? 0 : 1
        const ub = registryById.get(b.id)?.updateAvailable === true ? 0 : 1
        if (ua !== ub) return ua - ub
        return String(b.installedAt ?? '').localeCompare(String(a.installedAt ?? ''))
      })
      const updatesById = new Map((state.updates ?? []).map(update => [update.id, update]))
      const soakHint = plugin => {
        const update = updatesById.get(plugin.id)
        if (update === undefined) return ''
        if (update.ready === true) return t('ext.soakReady')
        return t('ext.soakWaiting').replace('{h}', String(Math.max(1, Math.ceil(update.soakRemainingMs / 3_600_000))))
      }
      const auditLabel = action => ({ install: t('ext.auditInstall'), 'install-local': t('ext.auditInstallLocal'), uninstall: t('ext.auditUninstall'), 'set-enabled': t('ext.auditEnabled'), config: t('ext.auditConfig'), secret: t('ext.auditSecret'), 'self-test': t('ext.selfTest'), 'auto-update': t('ext.auditAutoUpdate'), 'registry-refresh': t('ext.auditRegistry') })[action] ?? action
      const sourceLabel = meta => {
        if (meta?.source === 'bundled') return t('ext.sourceBundled')
        const source = String(meta?.source ?? '')
        if (source === '') return ''
        try { return `${new URL(source).hostname}（缓存）` } catch { return source }
      }

      const updateAll = async () => {
        if (busyAction.current || updatingAll || updates.length === 0) return
        setUpdatingAll(true)
        setUpdateProgress({ done: 0, total: updates.length })
        try {
          let done = 0
          for (const record of updates) {
            await act('/extensions/install', { id: record.id })
            done += 1
            setUpdateProgress({ done, total: updates.length })
          }
        } finally { setUpdatingAll(false); setUpdateProgress(null) }
      }
      const toggleAutoUpdate = async () => {
        if (autoUpdateBusy === true) return
        setAutoUpdateBusy(true)
        try {
          const next = state.autoUpdate !== true
          await post('/settings', { autoUpdateExtensions: next }, 15_000)
          setState(current => ({ ...current, autoUpdate: next }))
        } catch (error) {
          showToast({ title: t('ext.failed'), body: String(error?.message ?? error), tone: 'warn' })
        } finally { setAutoUpdateBusy(false) }
      }
      // Saved configuration values exclude secrets.
      const exportShelf = () => {
        const rows = state.installed ?? []
        if (rows.length === 0) return
        const shelf = {
          version: 1, exportedAt: new Date().toISOString(),
          plugins: rows.map(record => ({ id: record.id, version: record.version, enabled: record.enabled === true, config: record.values ?? {} })),
        }
        const blob = new Blob([JSON.stringify(shelf, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = `ofm-extensions-${new Date().toISOString().slice(0, 10)}.json`
        link.click()
        URL.revokeObjectURL(url)
        showToast({ title: t('ext.exportDone'), holdMs: 6000 })
      }
      const importShelf = async file => {
        let shelf
        try { shelf = JSON.parse(await file.text()) } catch { shelf = null }
        const entries = shelf !== null && typeof shelf === 'object' && Array.isArray(shelf?.plugins)
          ? shelf.plugins.filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string')
          : []
        if (entries.length === 0) { showToast({ title: t('ext.importInvalid'), tone: 'warn' }); return }
        let restored = 0
        let failed = 0
        for (const entry of entries) {
          try {
            await post('/extensions/install', { id: entry.id }, 120_000)
            if (entry.config !== null && typeof entry.config === 'object' && !Array.isArray(entry.config)) {
              await post('/extensions/config', { id: entry.id, values: entry.config }, 30_000)
            }
            if (entry.enabled === true) await post('/extensions/toggle', { id: entry.id, enabled: true }, 60_000)
            restored += 1
          } catch { failed += 1 }
        }
        await load()
        showToast({ title: t('ext.importDone').replace('{ok}', String(restored)).replace('{fail}', failed > 0 ? t('ext.importFail').replace('{n}', String(failed)) : ''), tone: failed > 0 ? 'warn' : undefined, holdMs: 8000 })
      }

      const runSelfTest = async id => {
        setSelfTests(current => ({ ...current, [id]: { busy: true } }))
        try {
          const verdict = await post('/extensions/self-test', { id }, 20_000)
          setSelfTests(current => ({ ...current, [id]: { ok: verdict?.ok === true, message: verdict?.message ?? '' } }))
        } catch (error) {
          setSelfTests(current => ({ ...current, [id]: { ok: false, message: String(error?.message ?? error) } }))
        }
      }
      const cardFor = plugin => {
        const record = installedById.get(plugin.id)
        const pending = busyId === plugin.id && busyAction.current === '/extensions/install'
        const issue = installIssues[plugin.id]
        const update = record !== undefined && plugin.updateAvailable === true
        const waiting = pending ? update ? t('ext.updating') : t('ext.installing') : ''
        const hostHint = plugin.installable === false ? t('ext.requiresHost').replace('{v}', plugin.minHost ?? '') : ''
        const canInstall = hostHint === '' && (record === undefined || update)
        const state = pending ? 'pending' : issue ? 'failed' : update ? 'update' : record ? 'installed' : 'available'
        const status = waiting || (issue ? t('ext.failed') : hostHint || (update ? t('ext.updateAvailable')
          : record ? record.enabled && record.state !== 'ready' ? t('ext.notRunning') : t('ext.installed') : t('ext.uninstalled')))
        const name = extensionName(t, plugin)
        const summary = extensionSummary(t, plugin)
        const row = h('div', { className: 'ofm_exthead' },
          extensionAvatar(plugin),
          h('div', { className: 'ofm_exttitle' },
            h('div', { className: 'ofm_cardhead' },
              h(AtlasButton, { className: 'ofm_extname', title: name, 'aria-label': name + ' · ' + t('ext.detail'), 'aria-haspopup': 'dialog',
                onClick: event => { detailTrigger.current = event.currentTarget; setDetail(plugin); setDetailOpen(true) } }, h('span', null, name)),
              h('p', { className: 'ofm_extmeta' }, (record ?? plugin).version, ' · ',
                plugin.type === 'channel' ? t('ext.channel') : t('ext.enhancement'))),
            h('p', { className: 'ofm_note ofm_extblurb', title: summary }, summary)),
          h('div', { className: 'ofm_extfoot' },
            h('span', { className: pending || !record && !issue && !hostHint ? 'ofm_live' : undefined,
              role: 'status', 'data-tone': issue ? 'err' : undefined }, status),
            canInstall ? h(AtlasButton, { variant: 'primary', busy: pending,
              disabled: busyId !== '' && !pending || updatingAll && !pending,
              onClick: () => void act('/extensions/install', { id: plugin.id }) },
              waiting || (issue ? t('retry') : update ? t('ext.update') : t('ext.install'))) : null))
        const shell = {
          key: plugin.id, className: 'ofm_extcard', 'data-ofm-extension-id': plugin.id,
          'data-ofm-install-state': state, 'aria-busy': pending || undefined,
        }
        const failure = issue ? h('p', { role: 'alert' }, issue) : null
        const replacement = plugin.replaces ? h('span', { className: 'ofm_replacetag' },
          t('ext.replaces').replace('{name}', plugin.replaces)) : null
        if (!record || tab !== 'installed') return h('article', shell, row, replacement, failure)
        const busy = busyId === plugin.id
        const unavailable = busyId !== '' || updatingAll
        const fields = []
        for (const field of record.config ?? []) {
          if (field.type === 'toggle') {
            fields.push(h('div', { className: 'ofm_row', key: field.key, style: { gap: 8 } },
              h('span', { className: 'ofm_note', style: { minWidth: 90 } }, field.label),
              h(Switch, {
                checked: record.values?.[field.key] === true, label: field.label, disabled: unavailable,
                onChange: () => act('/extensions/config', { id: plugin.id, values: { [field.key]: !(record.values?.[field.key] === true) } }),
              })))
          } else if (field.type === 'select') {
            // The manifest's option list is the whole truth: render it, save the
            // pick the moment it changes.
            const options = field.options ?? []
            const current = String(record.values?.[field.key] ?? (options.includes(String(field.default)) ? field.default : options[0] ?? ''))
            fields.push(h('div', { className: 'ofm_row', key: field.key, style: { gap: 8 } },
              h('span', { className: 'ofm_note', style: { minWidth: 90 } }, field.label),
              h('select', {
                className: 'ofm_input', value: current, style: { minWidth: 140 }, disabled: unavailable,
                onChange: event => {
                  if (event.target.value !== current) act('/extensions/config', { id: plugin.id, values: { [field.key]: event.target.value } })
                },
              }, options.map(option => h('option', { key: option, value: option }, option)))))
          } else {
            const numeric = field.type === 'number'
            fields.push(h('div', { className: 'ofm_row', key: field.key, style: { gap: 8 } },
              h('span', { className: 'ofm_note', style: { minWidth: 90 } }, field.label),
              h('input', {
                className: 'ofm_input', type: field.type === 'password' ? 'password' : numeric ? 'number' : 'text', style: { minWidth: 140 }, disabled: unavailable,
                defaultValue: record.values?.[field.key] ?? '', placeholder: field.type === 'password' ? t('ext.secretPlaceholder') : '',
                onBlur: event => {
                  const raw = event.target.value
                  if (numeric && raw === '') return // untouched, not a zero
                  const next = numeric ? Number(raw) : raw
                  if (next !== (record.values?.[field.key] ?? '')) {
                    act('/extensions/config', { id: plugin.id, values: { [field.key]: next } })
                  }
                },
              })))
          }
        }
        for (const key of record.permissions?.secrets ?? []) {
          const hint = record.secrets?.find(row => row.key === key)?.hint ?? ''
          fields.push(h('div', { className: 'ofm_row', key, style: { gap: 8 } },
            h('span', { className: 'ofm_note', style: { minWidth: 90 } }, key),
            h('input', {
              className: 'ofm_input', type: 'password', style: { minWidth: 140 }, placeholder: t('ext.secretPlaceholder'), disabled: unavailable,
              onBlur: event => {
                if (event.target.value !== '') {
                  act('/extensions/secret', { id: plugin.id, key, value: event.target.value })
                  event.target.value = ''
                }
              },
            }),
            h('span', { className: 'ofm_note' }, hint)))
        }
        const selfTest = selfTests[plugin.id]
        const controls = h('div', { className: 'ofm_row' },
          record.selfTestAvailable === true
            ? h(Button, { disabled: unavailable || selfTest?.busy === true, busy: selfTest?.busy === true, onClick: () => runSelfTest(plugin.id) }, t('ext.selfTest'))
            : null,
          h(Button, { disabled: unavailable, busy, onClick: () => act('/extensions/toggle', { id: plugin.id, enabled: !(record.enabled === true) }) },
            record.enabled === true ? t('ext.disable') : t('ext.enable')),
          h(Button, {
            danger: true, disabled: unavailable, busy,
            onClick: () => { if (window.confirm(t('ext.confirmRemove').replace('{name}', plugin.name))) act('/extensions/uninstall', { id: plugin.id }) },
          }, t('ext.uninstall')),
          record.state !== 'ready' && record.enabled === true
            ? h('span', { className: 'ofm_badge throttled', title: record.error }, t('ext.notRunning'))
            : null,
          selfTest !== undefined && selfTest.busy !== true
            ? selfTest.ok === true
              ? h('span', { className: 'ofm_badge ok', title: selfTest.message }, t('ext.selfTestOk'))
              : h('span', { className: 'ofm_badge throttled', title: selfTest.message }, t('ext.selfTestFail'))
            : null)
        return h('article', shell, row, replacement, failure,
          h('details', { className: 'ofm_catalogpool' },
            h('summary', null, t('ext.management')),
            fields.length ? h('div', { className: 'ofm_sec' }, fields) : null, controls))
      }
      return h('div', { className: 'ofm_page', ref: market },
        h('div', { className: 'ofm_markettools' },
          h('div', { className: 'ofm_row ofm_marketnav' },
            h('div', { className: 'ofm_seg', role: 'group', 'aria-label': t('ext.title') },
              [['discover', t('ext.tabDiscover')], ['installed', t('ext.tabInstalled')], ['security', t('ext.tabSecurity')]].map(([key, label]) =>
                h('button', { key, type: 'button', 'aria-pressed': tab === key, onClick: () => setTab(key) }, label))),
            h('div', { className: 'ofm_pagebaractions' },
              h('span', { className: 'ofm_inlinehint', title: t('ext.autoUpdateHint').replace('{h}', String(state.registryMeta?.soakHours ?? 2)) },
                h(Switch, { label: t('ext.autoUpdate'), checked: state.autoUpdate === true, disabled: autoUpdateBusy,
                  onChange: () => { void toggleAutoUpdate() } })),
              h(AtlasButton, { variant: 'secondary', disabled: busyId !== '' && !indexRefreshing, busy: indexRefreshing, onClick: refreshIndex },
                h('span', null, t('ext.refresh')))))),
        state.status === 'error' ? h(PageState, {
          kind: 'error', compact: true, title: t('ext.marketError'), detail: t('ext.marketErrorHint'),
          action: h(AtlasButton, { variant: 'secondary', onClick: () => load() }, t('retry')),
          diagnostic: state.error ? h('details', { className: 'ofm_diagnostics' },
            h('summary', null, t('atlas.diagnostics')), h('code', null, state.error)) : null,
        }) : null,
        indexIssue ? h(InlineNotice, { icon: 'alert', tone: 'warn', role: 'alert',
          title: t(signatureFailed ? 'ext.indexSignature' : 'ext.indexUnconfirmed'),
          detail: bundledIndex ? t('ext.indexBundled') : registry ? t('ext.indexCached') + (indexReadAt > 0 ? ' ' + connectionTime(indexReadAt, t) : '') : t('ext.indexHint'),
          action: h(AtlasButton, { disabled: busyId !== '' && !indexRefreshing, busy: indexRefreshing, onClick: refreshIndex }, t('retry')),
        }) : null,
        tab === 'discover' ? h(Fragment, null,
          h('div', { className: 'ofm_marketwork' },
            h('div', { className: 'ofm_row ofm_exttoolbar' },
              h('div', { className: 'ofm_extsearch' },
                h('input', {
                  ref: searchRef, className: 'ofm_input', type: 'search', placeholder: t('ext.search'),
                  value: query, 'aria-label': t('ext.search'), 'aria-keyshortcuts': '/', onChange: event => setQuery(event.target.value),
                }),
                h('kbd', { className: 'ofm_kbd', title: t('ext.searchHint'), 'aria-hidden': 'true' }, '/')),
              h(Select, { 'aria-label': t('ext.type'), value: typeFilter, onChange: event => setTypeFilter(event.target.value) },
                [['all', t('ext.all'), indexRows.length], ['channel', t('ext.channel'), channelCount], ['enhancement', t('ext.enhancement'), indexRows.length - channelCount]]
                  .map(([key, label, count]) => h('option', { key, value: key }, label + ' (' + count + ')'))),
              h(Select, { 'aria-label': t('ext.sort'), value: sortKey, onChange: event => setSortKey(event.target.value) },
                [['curated', t('ext.sortCurated')], ['newest', t('ext.sortNewest')], ['name', t('ext.sortName')]]
                  .map(([key, label]) => h('option', { key, value: key }, label)))),
            tagFilter !== '' ? h('div', { className: 'ofm_row' },
              h('span', { className: 'ofm_tag' }, t('ext.filterTag') + ' · ' + tagFilter),
              h(AtlasButton, { onClick: () => setTagFilter('') }, t('ext.clearSearch'))) : null),
          state.status === 'loading' && !registry ? h(Loading, { t, title: t('loading') }) : null,
          discover.length ? h('div', { className: 'ofm_grid ofm_extgrid' }, discover.map(cardFor)) : null,
          state.status === 'ready' && discover.length === 0 && (!indexIssue || filtered && registry) ? (!registry
            ? h(PageState, {
              kind: 'error', compact: true, title: t('ext.empty'), detail: t('ext.indexHint'),
              action: h(AtlasButton, { variant: 'secondary', busy: indexRefreshing, onClick: refreshIndex }, t('ext.refresh')),
            })
            : h(PageState, {
              kind: 'empty', compact: true, symbol: 'puzzle',
              title: filtered ? t('ext.discoverEmpty') : t('ext.marketEmpty'),
              detail: t(filtered ? 'ext.discoverEmptyHint' : 'ext.marketEmptyHint'),
              action: filtered
                ? h(AtlasButton, { variant: 'secondary', onClick: resetFilters }, t('ext.clearSearch'))
                : h('a', { className: 'ofm_linkbtn', href: 'https://github.com/Ebony-Vinyl/ofm-extensions', target: '_blank', rel: 'noopener noreferrer' }, t('ext.openRepo')),
            })) : null)
        : tab === 'installed' ? h(Fragment, null,
          h('div', { className: 'ofm_row ofm_exttoolbar' },
            h('span', { className: 'ofm_note' }, t('ext.count').replace('{n}', String(installed.length))),
            updates.length > 0 ? h('span', { className: 'ofm_badge region-blocked' }, t('ext.updateCount').replace('{n}', String(updates.length))) : null,
            updates.length > 0 ? h(Button, { kind: 'primary', disabled: updatingAll || busyId !== '', busy: updatingAll, onClick: updateAll },
              updatingAll && updateProgress !== null
                ? t('ext.updateProgress').replace('{i}', String(updateProgress.done)).replace('{n}', String(updateProgress.total))
                : t('ext.updateAll')) : null,
            h(Button, { onClick: exportShelf, disabled: installed.length === 0, title: t('ext.shelfTitle') }, t('ext.exportShelf')),
            h('label', { className: 'ofm_importlabel', title: t('ext.shelfTitle') },
              h('input', {
                type: 'file', accept: 'application/json,.json', hidden: true,
                onChange: event => { const file = event.target.files?.[0]; if (file !== undefined) void importShelf(file); event.target.value = '' },
              }),
              h(Button, { disabled: busyId !== '' }, t('ext.importShelf')))),
          installed.length === 0 ? h('p', { className: 'ofm_note' }, t('ext.installedEmpty'))
            : h('div', { className: 'ofm_grid ofm_extgrid' }, installedSorted.map(record => cardFor({
              ...record, summary: record.description,
              tags: registryById.get(record.id)?.tags ?? [],
              publishedAt: registryById.get(record.id)?.publishedAt ?? record.installedAt,
              updateAvailable: registryById.get(record.id)?.updateAvailable === true,
              changelog: registryById.get(record.id)?.changelog ?? [],
              installed: true,
            }))),
          installed.length > 0 ? h(Section, { title: t('ext.auditTitle') },
            (state.audit ?? []).length > 0
              ? h('div', { className: 'ofm_audrows' },
                state.audit.slice().reverse().slice(0, 12).map((entry, index) => h('div', { className: 'ofm_audrow', key: `${entry.at}-${index}` },
                  h('span', { className: 'ofm_audat' }, new Date(entry.at).toLocaleString(t.locale)),
                  h('b', null, auditLabel(entry.action)),
                  h('code', null, entry.id),
                  entry.version !== undefined ? h('span', { className: 'ofm_note' }, `v${entry.version}`) : null,
                  entry.enabled !== undefined ? h('span', { className: 'ofm_note' }, entry.enabled === true ? t('ext.enable') : t('ext.disable')) : null)))
              : h('p', { className: 'ofm_note' }, t('ext.auditEmpty'))) : null)
        : h('div', { className: 'ofm_panel' },
          h('div', { className: 'ofm_paneltitle' }, t('ext.security')),
          h('p', { className: 'ofm_note' }, t('ext.sub')),
          h('p', { className: 'ofm_note' }, t('ext.countByType').replace('{c}', String(channelCount)).replace('{e}', String(indexRows.length - channelCount))),
          sourceLabel(state.registryMeta) ? h('span', { className: 'ofm_extsource' }, t('ext.source') + ' · ' + sourceLabel(state.registryMeta)) : null,
          h('p', { className: 'ofm_note', style: { lineHeight: 1.7 } }, t('ext.securityBody')),
          h('p', { className: 'ofm_note', style: { lineHeight: 1.7 } }, t('ext.securityBody2')),
          typeof state.registry?.generatedAt === 'string' && state.registry.generatedAt !== ''
            ? h('p', { className: 'ofm_note', style: { lineHeight: 1.7 } }, t('ext.indexFresh').replace('{at}', new Date(state.registry.generatedAt).toLocaleString(t.locale)))
            : null,
          h('div', { className: 'ofm_row' },
            h('a', { className: 'ofm_linkbtn', href: `https://github.com/${'Ebony-Vinyl'}/ofm-extensions`, target: '_blank', rel: 'noopener noreferrer' }, t('ext.openRepo')))),
        detail !== undefined ? h(ExtensionDetail, {
          t, detail: { ...detail, ...registryById.get(detail.id), installed: installedById.has(detail.id) },
          signed: registryById.has(detail.id) || detail.verified === true,
          open: detailOpen, motion, trigger: detailTrigger, busy: busyId === detail.id, issue: installIssues[detail.id], soak: soakHint(detail),
          onInstall: id => act('/extensions/install', { id }), onClose: closeDetail, onExited: () => { setDetail(undefined) },
          onTag: tag => { setTab('discover'); setTagFilter(tag); closeDetail() },
        }) : null)
    }

    const extensionName = (t, plugin) => plugin.id === 'model-filter' ? t('ext.marketModelFilter') : plugin.name
    function extensionSummary(t, plugin) {
      if (plugin.id === 'model-filter') return t('ext.marketModelFilterSummary')
      if (plugin.id === 'output-cleaner') return t('ext.marketOutputCleanerSummary')
      if (plugin.id === 'tools-search1api') return t('ext.marketSearchSummary')
      return [plugin.summary, plugin.description].find(text => typeof text === 'string' && text.trim() &&
        (t.locale === 'en' || /\p{Script=Han}/u.test(text))) ?? t('ext.marketNoSummary')
    }
    function extensionInstallIssue(t, error) {
      const detail = String(error?.message ?? error)
      if (error?.status === 401) return t('atlas.sessionHint')
      if (error?.status === 403) return t('atlas.permissionHint')
      if (/signature|digest|integrity|sha256|registry signed/i.test(detail)) return t('ext.installVerifyFailure')
      if (/timeout|network|fetch|HTTP/i.test(detail)) return t('ext.installNetworkFailure')
      return t('ext.installReadFailure')
    }
    function extensionAvatar(plugin) {
      return h('span', { className: 'ofm_extavatar', 'aria-hidden': 'true' }, h(AtlasIcon, { name: plugin.type === 'channel' ? 'link' : 'puzzle' }))
    }

    function ExtensionDetail({ t, detail, open, motion, trigger, busy, issue, signed, soak, onInstall, onClose, onExited, onTag }) {
      const origins = detail.permissions?.network ?? []
      const modelCount = detail.models?.length ?? detail.modelCount
      const repositoryHost = (() => {
        try { return new URL(detail.repository).host } catch { return '' }
      })()
      const meta = [
        [t('ext.type'), detail.type === 'channel' ? t('ext.channel') : t('ext.enhancement')],
        [t('ext.license'), detail.license || '—'],
        [t('ext.published'), String(detail.publishedAt ?? '').slice(0, 10) || '—'],
        [t('ext.models'), typeof modelCount === 'number' && modelCount > 0 ? t('ext.modelCount').replace('{n}', String(modelCount)) : '—'],
        ...(repositoryHost !== '' ? [[t('ext.repository'), repositoryHost]] : []),
      ]
      const canAcquire = (detail.installed !== true || detail.updateAvailable === true) && detail.installable !== false
      const action = busy ? detail.installed ? t('ext.updating') : t('ext.installing')
        : issue ? t('retry') : detail.installed ? t('ext.update') : t('ext.install')
      const author = detail.author === 'OFM Extensions maintainers' ? t('ext.marketMaintainers') : detail.author
      return h('div', { 'data-ofm-extension-detail-root': 'true', style: { display: 'contents' } },
        h(Dialog, { t, title: extensionName(t, detail), className: 'ofm_extdetail', motion, trigger, open, onClose, onExited, busy },
          h('div', { className: 'ofm_exthead' }, extensionAvatar(detail),
            h('div', { className: 'ofm_exttitle' },
              h('p', { className: 'ofm_extmeta' }, detail.id, ' · ', detail.version, author ? ' · ' + author : ''),
              signed ? h('span', { className: 'ofm_badge ok', title: t('ext.verifiedTitle') }, t('ext.verified')) : null)),
          h('div', { className: 'ofm_annbody' },
            h('p', null, extensionSummary(t, detail)),
            (detail.tags ?? []).length > 0 ? h('div', { className: 'ofm_row' },
              detail.tags.map(tag => h(AtlasButton, { key: tag, onClick: () => onTag(tag) }, tag))) : null,
            detail.replaces ? h('div', { className: 'ofm_tags' }, h('span', { className: 'ofm_replacetag' }, t('ext.replaces').replace('{name}', detail.replaces))) : null,
            detail.installed !== true ? h('p', { className: 'ofm_note' }, t('ext.notInstalledHint')) : null,
            detail.installable === false ? h('p', { className: 'ofm_note' }, t('ext.requiresHost').replace('{v}', detail.minHost ?? '')) : null,
            (detail.hooks ?? []).length > 0 ? h('div', { className: 'ofm_row', style: { gap: 6, alignItems: 'center' } },
              h('span', { className: 'ofm_note' }, t('ext.hooks')),
              detail.hooks.map(hookName => h('code', { key: hookName }, hookName))) : null,
            h('div', { className: 'ofm_kv' }, meta.map(([label, value]) => h('div', { className: 'ofm_kvc', key: label },
              h('b', null, value), h('span', null, label)))),
            /* 渠道插件的模型货架：装之前就知道它接进哪些模型，而不只是个数。 */
            (detail.models ?? []).length > 0 ? h('div', { className: 'ofm_modelshelf' },
              detail.models.slice(0, 14).map(model => h('span', {
                className: 'ofm_modelchip', key: model.id, title: `${model.id}${model.wire ? ` · ${model.wire}` : ''}`,
              }, model.name ?? model.id)),
              detail.models.length > 14 ? h('span', { className: 'ofm_note' }, `+${detail.models.length - 14}`) : null) : null,
            soak ? h('p', { className: 'ofm_note' }, soak) : null,
            (detail.changelog ?? []).length > 0 ? h('div', { className: 'ofm_sec' },
              h('b', { style: { fontSize: 12.5 } }, t('ext.changelog')),
              h('ul', { className: 'ofm_changelog' }, detail.changelog.map((row, index) =>
                h('li', { key: index }, row)))) : null,
            h('div', { className: 'ofm_sec' },
              h('b', { style: { fontSize: 12.5 } }, t('ext.permissions')),
              h('p', { className: 'ofm_note' }, t('ext.permNetwork').replace('{n}', String(origins.length))),
              origins.length > 0
                ? h('div', { className: 'ofm_extorigins' }, origins.map(origin => h('code', { key: origin }, origin)))
                : h('p', { className: 'ofm_note' }, t('ext.originEmpty')),
              h('p', { className: 'ofm_note' }, t('ext.permSecrets').replace('{n}', String(detail.permissions?.secrets?.length ?? 0))),
              h('p', { className: 'ofm_note' }, `${t('ext.storage')}: ${detail.permissions?.storage === true ? t('ext.storageOn') : t('ext.storageOff')}`))),
          h('div', { className: 'ofm_annfoot' },
            detail.installed === true && detail.updateAvailable !== true ? h('span', { className: 'ofm_badge available' }, t('ext.installed')) : null,
            h('span', { className: 'spacer' }),
            typeof detail.sourceUrl === 'string' && detail.sourceUrl !== '' ? h('a', { className: 'ofm_linkbtn', href: detail.sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, t('ext.viewSource')) : null,
            detail.homepage ? h('a', { className: 'ofm_linkbtn', href: detail.homepage, target: '_blank', rel: 'noopener noreferrer' }, t('ext.openHomepage')) : null,
            detail.repository && detail.repository !== detail.homepage ? h('a', { className: 'ofm_linkbtn', href: detail.repository, target: '_blank', rel: 'noopener noreferrer' }, t('ext.openRepository')) : null,
            issue ? h('p', { role: 'alert' }, issue) : null,
            canAcquire ? h(AtlasButton, { variant: 'primary', busy, onClick: () => onInstall(detail.id) },
              action) : null,
            h(AtlasButton, { onClick: onClose }, t('ext.close')))))
    }

    function EacPage(props) {
      const { t, data, eacAuth, eacState, eacLogin, busy, catalogBusy, apply, bench, benches, refresh, reprobe, disconnected } = props
      const { pool, poolError, read } = usePool(true)
      const access = useRef(null)
      const pending = Boolean(eacLogin.pending)
      const priorPending = useRef(pending)
      useLayoutEffect(() => {
        const changed = priorPending.current !== pending
        priorPending.current = pending
        const region = access.current
        if (!changed || !region || document.activeElement !== document.body && !region.contains(document.activeElement)) return
        const target = region.querySelector(pending ? '[data-ofm-eac-resume]' : '[data-ofm-eac-start]:not(:disabled)')
        ;(target ?? region).focus({ preventScroll: true })
      }, [pending])
      const reading = pool ? poolReading(pool) : null
      const [levelText, levelTone] = reading?.level === 'over' ? [t('pool.levelOver'), 'err']
        : reading?.level === 'busy' ? [t('pool.levelBusy'), 'warn'] : [t('pool.levelOk'), 'ok']
      const reasons = { 'no-lane': t('pool.reasonNoLane'), 'gateway-status': t('pool.reasonGateway'), malformed: t('pool.reasonMalformed'), unreachable: t('pool.reasonUnreachable') }
      const problem = connectionIssue(t, { status: read.httpStatus }, t('pool.unavailable').replace('{reason}', reasons[poolError] ?? t('pool.reasonUnknown')))
      const refreshing = read.status === 'loading'
      const lastReading = read.status !== 'ready' || disconnected
      const readingLabel = lastReading ? t('connect.lastReading') : t('connect.poolReading')
      const refreshPool = h(AtlasButton, { variant: 'secondary', onClick: read.reload, busy: refreshing, disabled: disconnected }, t('connect.retryRead'))
      return h('div', { className: 'ofm_page ofm_connectpage' },
        h(PageHeader, { title: t('eac.title'), description: t('eac.sub') }),
        h('div', { className: 'ofm_eacstatus' },
          h('section', { className: 'ofm_eacauth ofm_connectgroup', ref: access, tabIndex: -1, 'aria-label': t('section.eac') },
            h(Section, { title: t('section.eac'), hint: !eacAuth?.available ? t('section.eacHint') : undefined },
              h(EacAuth, { t, auth: eacAuth, state: eacState, eacLogin, disconnected }))),
          h('section', { className: 'ofm_sec', 'aria-label': t('section.models') },
            h('div', { className: 'ofm_pagebar' },
              h('h2', null, t('section.models')),
              h('div', { className: 'ofm_pagebaractions' },
                h(AtlasButton, { disabled: busy || disconnected, busy: catalogBusy, onClick: refresh }, t('refresh')),
                h(AtlasButton, { disabled: busy || disconnected, busy: catalogBusy, onClick: reprobe }, t('reprobe')))),
            h(CatalogRefreshNotice, props),
            h(Roster, { summary: data, t, onBench: bench, benches, auth: eacAuth, only: 'eac', onApply: apply,
              busy: busy || disconnected, onAccess: () => access.current?.focus() })),
          h('section', { className: 'ofm_eacpool ofm_connectgroup', 'aria-label': t('connect.pool'), 'aria-busy': refreshing || undefined },
            h('div', { className: 'ofm_row' }, h('h2', null, t('connect.pool')),
              reading ? h(Badge, null, readingLabel) : null,
              h('span', { className: 'ofm_note' }, t('pref.egress'), ' · ', data.egress?.country ?? data.egress?.ip ?? t('atlas.unknown')), refreshPool),
            reading ? h('dl', { 'aria-label': t('eac.tankLabel') }, [
              [t('pool.live'), pool.inflight], [t('pool.active'), reading.active], [t('pool.capacity'), Number.isFinite(pool.pool) ? pool.pool : null],
            ].map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value ?? t('atlas.unknown')))),
            h('div', null,
              h('dt', null,
                h('span', { 'aria-hidden': 'true' }, lastReading ? t('pool.levelLast') : t('pool.levelRecent')),
                h('span', { className: 'ofm_live' }, `${readingLabel} · ${t('pool.level')}`)),
              h('dd', null, h(Badge, { tone: lastReading ? undefined : levelTone }, levelText)))) : null,
            reading ? h('p', { className: 'ofm_note' },
              reading.rawPct !== null ? t('pool.reach') + ' ' + reading.rawPct + '% · ' : '', capacityText(pool, t)) : null,
            reading ? h('p', { className: 'ofm_note' }, connectionTime(read.syncedAt, t, t('connect.poolReceived'))) : null,
            refreshing && !reading ? h(Loading, { t, title: t('loading') }) : null,
            read.status === 'error' || !refreshing && !reading ? h(InlineNotice, { ...problem, icon: problem.kind === 'permission' ? 'lock' : 'alert',
              tone: 'warn', role: 'alert' }) : null)),
        eacAuth?.available && !pending ? h('div', { className: 'ofm_pagebar' },
          h('p', null, t('eac.intro').replace('{repo}', eacAuth.repo || 'Ebony-Vinyl/dsh-our-free-model')),
          h(StarButton, { t, repo: eacAuth.repo || 'Ebony-Vinyl/dsh-our-free-model', label: t('eac.starAction') })) : null,
        h(Section, { title: t('section.news'), hint: t('section.newsHint') }, h(NewsPanel, { t })))
    }

    // ── announcement ──────────────────────────────────────────────────────────
    const PAGES = ['ann.preamble', 'ann.newlane', 'ann.models', 'ann.steps', 'ann.features', 'ann.updates']

    function announcementPortalHost() {
      let host = document.querySelector('[data-ofm-announcement-root]')
      if (host === null) {
        host = document.createElement('div')
        host.className = 'ofm_portal'
        host.setAttribute('data-ofm-announcement-root', 'true')
        document.body.appendChild(host)
      }
      applyPortalAppearance(host)
      return host
    }

    /**
     * The disclaimer: what this build does not offer, and whose responsibility
     * a third-party channel is.
     *
     * Shown once on the first settings visit (and whenever the copy version
     * moves), then reopenable from the footer link so a user who dismissed it
     * can read it again. It never blocks the model lanes — acknowledging is a
     * settings write, not a gate on inference.
     */
    function Disclaimer({ t, copy, open = true, firstRead, trigger, fallback, motion, onClose }) {
      const [busy, setBusy] = useState(false)
      const readingMode = useRef(firstRead)
      if (open) readingMode.current = firstRead
      const acknowledge = async () => {
        if (busy || !open) return
        setBusy(true)
        try { await post('/disclaimer/ack') } catch { /* acknowledgement is best effort */ }
        finally { setBusy(false) }
        onClose()
      }
      return h(Dialog, { t, title: copy.title, subtitle: copy.subtitle, open, trigger, fallback, motion,
        className: 'ofm_disclaimer', busy, onClose: readingMode.current ? undefined : onClose,
      },
        h('div', { className: 'ofm_annbody', tabIndex: -1, 'data-ofm-autofocus': '' },
          h('p', null, copy.intro),
          copy.sections.map(section => h('section', { key: section.id, className: 'ofm_disclaimersec' },
            h('h3', null, section.heading),
            h('p', null, section.body)))),
        h('footer', { className: 'ofm_annfoot' },
          h('span', { className: 'ofm_note' }, t('disclaimer.version').replace('{n}', copy.version)),
          h(AtlasButton, { variant: 'primary', disabled: busy, onClick: acknowledge }, busy ? t('disclaimer.saving') : copy.accept)))
    }

    function Announcement(props) {
      const { t, complete, openSection, page, setPage, summary, acknowledged } = props
      useEffect(() => { if (acknowledged) complete() }, [acknowledged, complete])
      /* Not `#root.inert`, even though the shell does that for its own onboarding
         modals: those portal out of `#root`, while a slot-mounted step stays
         inside it, and inert has no opt-out for descendants. Measured with it on,
         `document.elementFromPoint` over the next-page button returned BODY — the
         dialog could not be clicked at all. The full-viewport scrim already
         swallows every pointer event aimed at the app behind it. */
      const host = acknowledged ? null : announcementPortalHost()
      useEffect(() => () => {
        if (host && host.parentNode !== null) host.parentNode.removeChild(host)
      }, [host])
      if (acknowledged) return null
      const last = page === PAGES.length - 1
      const finish = async () => {
        try { await post(`/announcement/ack?version=${encodeURIComponent(summary?.announcementVersion ?? '')}`) } catch { /* ack is best effort */ }
        complete()
      }
      return ReactDOM.createPortal(h('div', { className: 'ofm_scrim' },
        h('div', { className: 'ofm_ann', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('title') },
          h('div', { className: 'ofm_annhead' },
            h('h2', { className: 'ofm_anntitle' }, t('title')),
            h('p', { className: 'ofm_annsub' }, t(PAGES[page]))),
          h('div', { className: 'ofm_steps', 'aria-hidden': 'true' },
            PAGES.map((key, index) => h('span', { key, className: 'ofm_step', 'data-on': index <= page ? 'true' : 'false' }))),
          h('div', { className: 'ofm_annbody' }, h(PageBody, { page, t, summary })),
          h('div', { className: 'ofm_annfoot' },
            h('span', { className: 'ofm_note' }, t('ann.page').replace('{n}', page + 1).replace('{total}', PAGES.length)),
            h('span', { className: 'spacer' }),
            page === 0 ? h(Button, { kind: 'ghost', onClick: finish }, t('ann.later')) : h(Button, { kind: 'ghost', onClick: () => setPage(p => Math.max(0, p - 1)) }, '‹'),
            last
              ? h(Button, { kind: 'primary', onClick: async () => { await finish(); openSection?.('our-free-model') } }, t('ann.openSettings'))
              : h(Button, { kind: 'primary', onClick: () => setPage(p => Math.min(PAGES.length - 1, p + 1)) }, '›')))), host)
    }

    const list = (t, keys) => keys.map(key => h('li', { key }, t(key)))

    function PageBody(props) {
      const { page, t, summary } = props
      if (page === 0) return h(Fragment, null,
        h('h3', null, t('ann.preamble')),
        h('p', null, t('ann.pitch')),
        h('ul', null, list(t, ['ann.p1', 'ann.p2', 'ann.p3'])))
      if (page === 1) return h(Fragment, null,
        h('h3', null, t('ann.newlane')),
        h('ul', null, list(t, ['ann.n1', 'ann.n2', 'ann.n3'])))
      if (page === 2) {
        // Advertised models first: this page is the tour a new user reads before
        // they pick anything, and a refused id at the top of it is a bad first
        // impression of a lane that is actually working.
        const rows = (summary?.catalog ?? []).slice().sort((a, b) => (a.route === null ? 1 : 0) - (b.route === null ? 1 : 0))
        if (rows.length === 0) return h('p', null, t('loading'))
        return h(Fragment, null,
          h('h3', null, t('ann.models')),
          h('div', { className: 'ofm_kv' }, rows.slice(0, 8).map(m => h('div', { key: m.id, className: 'ofm_kvc' },
            h('b', null, m.name),
            h('span', null, `${t(`state.${m.availability}`)} · ${m.vision ? t('tag.vision') : t('tag.text')} · ${kilo(m.contextWindow)}`)))),
          rows.some(m => m.availability === 'region-blocked') ? h('p', { className: 'ofm_note' }, t('hint.region')) : null)
      }
      if (page === 3) return h(Fragment, null,
        h('h3', null, t('ann.steps')),
        h('ul', null, list(t, ['ann.s1', 'ann.s2', 'ann.s3', 'ann.s4'])))
      if (page === 4) return h(Fragment, null,
        h('h3', null, t('ann.features')),
        h('ul', null, list(t, ['ann.f1', 'ann.f2', 'ann.f3', 'ann.f4', 'ann.f5'])))
      return h(Fragment, null,
        h('h3', null, t('ann.updates')),
        h('ul', null, list(t, ['ann.u1', 'ann.u2', 'ann.u3', 'ann.u4'])))
    }

    // ── registration ──────────────────────────────────────────────────────────
    // Compatibility seam for host locale readers and channel cards.
    function localeTag(ctx) {
      try {
        const snapshot = typeof ctx.locale?.getLocale === 'function' ? ctx.locale.getLocale() : ctx.locale?.getSnapshot?.()
        const value = snapshot?.active ?? ctx.locale?.locale
        return typeof value === 'string' ? value : document.documentElement?.lang || 'en'
      } catch { return 'en' }
    }


    /**
     * Decide whether this page announces the last hot reload.
     *
     * The server acknowledgement is authoritative because it survives a new
     * origin: another port, another hostname, or the desktop shell's random
     * port all have an empty localStorage. The cache only suppresses a repeat
     * toast in the same origin; an unconfirmed server acknowledgement must
     * still be retried if its previous write failed or has not landed yet.
     */
    function reloadNoticePlan(meta, cached) {
      const at = Number(meta?.reloadedAt ?? 0)
      if (!Number.isFinite(at) || at <= 0) return { at: 0, show: false }
      const seen = Number(meta?.reloadNoticeSeen ?? 0)
      if (seen === at) return { at, show: false }
      if (cached !== undefined && cached !== null && String(at) === String(cached)) return { at, show: false }
      return { at, show: true }
    }

    /** Show the toast at most once, and retry any missing server acknowledgement. */
    async function announceReloadNotice(meta, cached, { show, ack, remember }) {
      const plan = reloadNoticePlan(meta, cached)
      if (plan.at <= 0) return { ...plan, shown: false }
      remember(plan.at)
      if (plan.show) show(plan)
      if (Number(meta?.reloadNoticeSeen ?? 0) !== plan.at) {
        try { await ack(plan.at) } catch { /* retry on the next check without repeating the toast */ }
      }
      return { ...plan, shown: plan.show }
    }

    function apply(ctx) {
      const t = key => translate(key, pluginLanguage())
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'our-free-model: dictionaries')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-our-free-model')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'our-free-model: styles')

      // ── push subscription ───────────────────────────────────────────────────
      // One EventSource for the whole app surface: new announcements become
      // toasts (and OS notifications when opted in), urgent ones open a modal,
      // update availability and completed upgrades broadcast onto window so
      // whichever panel is mounted can refresh itself. EventSource reconnects
      // by itself; the hot reload closes every stream server-side, so a swap
      // simply shows up as a fresh `hello` a second later.
      ctx.effect(() => {
        if (typeof EventSource !== 'function') return
        let osEnabled = false
        let disposed = false
        let source
        let retryTimer
        // 重连轮次必须活在 open() 之外：open() 每次重连都会重入，计数器若在里面
        // 会被清零，退避就永远是第一档而不是 30s 翻倍到 5 分钟。
        let retries = 0
        api('/announcements').then(payload => { osEnabled = payload?.notifyOs === true }).catch(() => {})
        const open = () => {
          if (disposed) return
          source = new EventSource(`${API}/events`)
          // 断连保护：服务端不可达时 EventSource 默认无限自动重连（持续占连接池）。
          // 连续失败达到上限先关闭让出连接，但按退避（30s 翻倍、封顶 5 分钟）定时
          // 重新打开——永久关闭让公告/更新/升级推送在宿主重启或休眠后整体静默失效，
          // 只有刷新页面才能恢复；退避重连在恢复连接性的同时保住连接池。
          let errCount = 0
          source.onopen = () => { errCount = 0; retries = 0 }
          source.onerror = () => {
            errCount += 1
            if (errCount < 5) return
            try { source.close() } catch { /* 已关闭 */ }
            if (disposed || retryTimer !== undefined) return
            retryTimer = setTimeout(() => {
              retryTimer = undefined
              open()
            }, Math.min(30_000 * 2 ** retries, 300_000))
            retries += 1
          }
          source.addEventListener('announcements', event => {
            errCount = 0
            let data
            try { data = JSON.parse(event.data) } catch { return }
            for (const item of data.items ?? []) {
              // `muted` means the host is holding a stale copy of the feed: it
              // may still list the item, but it may not open a full-screen
              // modal on the strength of a snapshot that could be out of date.
              // That is how a retracted urgent announcement (one whose
              // expiresAt was added after this install cached it) stops
              // interrupting people. The list entry stays; only the
              // interruption is withheld.
              if (item.muted === true) continue
              osNotify(t('toast.annTitle'), item.title)
              if (item.level === 'urgent') {
                if (urgentShownIds.has(item.id)) continue
                urgentShownIds.add(item.id)
                showUrgentModal({
                  title: `${t('news.urgentTitle')} · ${item.title}`,
                  html: item.html ?? '',
                  confirmLabel: t('news.gotIt'),
                  holdMs: (item.holdSeconds ?? 0) * 1000,
                  holdHint: t('news.holdHint'),
                  onClose: () => { void post('/announcements/ack', { id: item.id }).catch(() => {}) },
                })
              } else {
                showToast({ title: t('toast.annTitle'), body: item.title, tone: item.level === 'warn' ? 'warn' : undefined })
              }
            }
            window.dispatchEvent(new CustomEvent('ofm:announcements', { detail: data }))
          })
          source.addEventListener('update', event => {
            let data
            try { data = JSON.parse(event.data) } catch { return }
            osNotify(t('toast.updateTitle'), t('toast.updateBody').replace('{latest}', data.latest ?? '').replace('{current}', data.current ?? ''))
            showToast({
              title: t('toast.updateTitle'),
              body: t('toast.updateBody').replace('{latest}', data.latest ?? '').replace('{current}', data.current ?? ''),
              tone: 'warn', holdMs: 14000,
            })
            window.dispatchEvent(new CustomEvent('ofm:update', { detail: data }))
          })
          source.addEventListener('upgraded', event => {
            let data
            try { data = JSON.parse(event.data) } catch { data = {} }
            window.dispatchEvent(new CustomEvent('ofm:upgraded', { detail: data }))
          })
          source.addEventListener('hello', event => {
            let data
            try { data = JSON.parse(event.data) } catch { data = {} }
            window.dispatchEvent(new CustomEvent('ofm:hello', { detail: data }))
          })
        }
        // 升级场景：公告在页面关闭期间到达（插件重启后的首轮轮询），到达推送
        // 没有任何观看者。打开流之前补一次已读检查——最新一条未确认的 urgent
        // 照样弹层，关闭即 ack。显示过的一律不重复（本次页面生命周期内）。
        void (async () => {
          try {
            const view = await api('/announcements')
            // `muted` 与上面那条到达推送同义：宿主手里是过期快照，可以继续列
            // 出条目，但不能凭它弹全屏层。撤销公告正是走这条路生效的。
            const candidates = (view?.items ?? []).filter(item => item.level === 'urgent' && item.muted !== true && item.acked !== true && urgentShownIds.has(item.id) === false)
            const item = candidates.sort((left, right) => Number(right.createdAt ?? 0) - Number(left.createdAt ?? 0))[0]
            if (item === undefined || disposed === true) return
            urgentShownIds.add(item.id)
            showUrgentModal({
              title: `${t('news.urgentTitle')} · ${item.title}`,
              html: item.html ?? '',
              confirmLabel: t('news.gotIt'),
              holdMs: (item.holdSeconds ?? 0) * 1000,
              holdHint: t('news.holdHint'),
              onClose: () => { void post('/announcements/ack', { id: item.id }).catch(() => {}) },
            })
          } catch { /* the modal is best effort; the center still lists it */ }
        })()
        open()
        return () => {
          disposed = true
          if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
          try { source?.close() } catch { /* already closed */ }
        }
      }, 'our-free-model: push subscription')

      // A hot reload or in-app upgrade swaps this bundle while the page stays
      // open. The server records the acknowledgement, so the successor
      // announces what happened exactly once across every origin.
      ctx.effect(() => {
        void (async () => {
          try {
            const meta = await api('/meta')
            let cached = ''
            try { cached = window.localStorage?.getItem('ofm.reloadedAt') ?? '' } catch { /* storage unavailable */ }
            await announceReloadNotice(meta, cached, {
              show: () => showToast({
                title: meta.version !== '' ? `Our Free Model ${meta.version}` : 'Our Free Model',
                body: t('reload.done').replace('{n}', String(meta.reloadCount ?? 0)),
                actions: [{ label: t('reload.refresh'), onClick: () => { try { window.location.reload() } catch { /* top-level navigation refused */ } } }],
                holdMs: 12000,
              }),
              ack: at => post('/reload-notice/ack', { at }),
              remember: at => { try { window.localStorage?.setItem('ofm.reloadedAt', String(at)) } catch { /* ignore */ } },
            })
          } catch { /* backend absent */ }
        })()
        return () => {}
      }, 'our-free-model: reload notice')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'our-free-model',
        order: 35,
        label: () => t('nav'),
        locale: NS,
      }, props => h(SettingsPage, { ...props, t: undefined, ctx })))

      ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
        name: 'settings.onboarding',
        id: 'our-free-model-announcement',
        order: -50,
        locale: NS,
      }, props => h(AnnouncementGate, { ...props, t: pluginTranslator() })))
    }
    /**
     * Owns the announcement's readiness.
     *
     * The onboarding coordinator mounts one ordered step at a time and waits for
     * the registrant to either show something or call `complete`. This renders
     * null until the ack state is known — a step that paints a skeleton then
     * removes it is worse than one that waits — and completes immediately when
     * the user already acknowledged the current copy version.
     */
    function AnnouncementGate(props) {
      const { t, complete, openSection, explicit } = props
      const [ack, setAck] = useState(undefined)
      const [summary, setSummary] = useState(undefined)
      const [page, setPage] = useState(0)
      useEffect(() => {
        let alive = true
        api('/announcement')
          .then(payload => { if (alive) setAck(payload) })
          .catch(() => { if (alive) setAck({ acknowledged: true, version: '' }) })
        api('/summary').then(payload => { if (alive) setSummary(payload) }).catch(() => {})
        // 超时兜底：3 秒拿不到 ack（后端挂起/超时/异常）→ 当作已 ack 主动放行——
        // 本组件是 settings.onboarding 协调器最先执行的 step（order:-50），complete 依赖 ack；
        // ack 永远 undefined 会永久卡住 onboarding 流程（连带阻塞后续 step 与主题启动画面）。
        const timer = setTimeout(() => {
          if (alive) setAck(current => current ?? { acknowledged: true, version: '' })
        }, 3000)
        return () => { alive = false; clearTimeout(timer) }
      }, [])
      const acknowledged = ack?.acknowledged === true && explicit !== true
      useEffect(() => {
        if (ack === undefined) return
        if (acknowledged) complete?.()
      }, [ack, acknowledged, complete])
      if (ack === undefined || acknowledged) return null
      return h(Announcement, { t, complete, openSection, page, setPage, summary, acknowledged: false })
    }
    exports.apply = apply
    exports.inject = inject
    exports.name = 'our-free-model'
    // Headless test seams use the same stub React as scripts/client-lint.mjs.
    exports.__test = { parseSafeHtml, safeUrl, sanitizeStyle, htmlToDom, buildHeatCells, Heatmap, ChannelsPage, UpgradePanel, useEacLogin, EacAuth, PicksPage, RecoCard, FeedbackPage, DICT, useChannelRpc, Shell, SubscriptionsPage, Disclaimer, OptionalWorkbenchPanel, NativeExtensionPagesPanel, CSS, reloadNoticePlan, announceReloadNotice, LaneLockBanner, ago, until,
      SPACES, spacesFor, pageIdsFor, migrateRoute, pluginTranslator, PageState, InstallUpdateProgress }
    return module.exports
  },
})
