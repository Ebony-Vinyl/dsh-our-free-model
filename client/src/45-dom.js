    function copy(text, done) {
      const finish = ok => done(ok)
      if (navigator?.clipboard?.writeText !== undefined) {
        navigator.clipboard.writeText(text).then(() => finish(true), () => finish(legacy(text)))
        return
      }
      finish(legacy(text))
    }
    function legacy(text) {
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(area)
        return ok
      } catch { return false }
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

    function installClientInteractions() {
      const root = document.documentElement
      const scope = '.ofm_root,.ofm_scrim,.ofm_toasts,[data-ofm-announcement-root],[data-ofm-extension-detail-root]'
      const dialogSelector = '.ofm_scrim [aria-modal="true"],.ofm_cmdscrim[aria-modal="true"],.ofm_engineoverlay[aria-modal="true"]'
      const tablistSelector = '.ofm_root :is(.ofm_tabs,.ofm_navgroups,.ofm_workspacetabs)'
      const focusSelector = 'button:not(:disabled),a[href],input:not(:disabled):not([type="hidden"]),select:not(:disabled),textarea:not(:disabled),iframe,[tabindex]:not([tabindex="-1"])'
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')
      const dialogs = new Map()
      const tablists = new Set()
      const observedTabs = new Map()
      const tabsToMeasure = new Set()
      const inertNodes = new Map()
      const listeners = []
      let frame = 0
      let focusFrame = 0
      let gestureFrame = 0
      let gesture
      let suppressedClick
      let scrollLock
      let lastFocus = document.activeElement
      let composing = false
      let compositionEnded = 0
      const previousQuality = root.getAttribute('data-ofm-quality')
      const previousVisibility = root.getAttribute('data-ofm-visible')
      const listen = (target, type, callback, options) => {
        target.addEventListener(type, callback, options)
        listeners.push(() => target.removeEventListener(type, callback, options))
      }
      const scoped = target => target instanceof Element && target.closest(scope)
      const focusable = dialog => [...dialog.querySelectorAll(focusSelector)].filter(node =>
        node.tabIndex >= 0 && !node.matches(':disabled') && !node.closest('[hidden],[inert],[aria-hidden="true"]') && node.getClientRects().length > 0)
      const topDialog = () => [...dialogs.keys()].at(-1)
      const focusInside = dialog => {
        const targets = focusable(dialog)
        const target = targets.find(node => node.hasAttribute('autofocus')) ?? targets.find(node => node.matches('input')) ?? targets[0] ?? dialog
        target.focus({ preventScroll: true })
      }
      const restoreAttribute = (node, name, value) => value === null ? node.removeAttribute(name) : node.setAttribute(name, value)
      const setAttribute = (node, name, value) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value) }
      const syncMotion = () => {
        const quality = root.dataset.quality ?? root.dataset.ofmQuality
        setAttribute(root, 'data-ofm-quality', ['low', 'balanced', 'high'].includes(quality) ? quality : 'balanced')
        setAttribute(root, 'data-ofm-visible', document.hidden ? 'false' : 'true')
      }
      const restoreInert = () => {
        for (const [node, wasInert] of inertNodes) node.inert = wasInert
        inertNodes.clear()
      }
      const syncScrollLock = dialog => {
        restoreInert()
        if (!dialog) {
          if (!scrollLock) return
          for (const [node, saved] of scrollLock) {
            for (const [name, value, priority] of saved) value === '' ? node.style.removeProperty(name) : node.style.setProperty(name, value, priority)
          }
          scrollLock = undefined
          return
        }
        if (!scrollLock) scrollLock = []
        const viewportBar = Math.max(0, window.innerWidth - root.clientWidth)
        const targets = new Set([root, document.body])
        for (let node = dialog.parentElement; node && node !== document.body; node = node.parentElement) targets.add(node)
        const locks = []
        for (const node of targets) {
          if (scrollLock.some(([locked]) => locked === node)) continue
          const computed = window.getComputedStyle(node)
          if (node !== root && node !== document.body && !/(auto|scroll)/.test(`${computed.overflowX} ${computed.overflowY}`)) continue
          const width = node === document.body ? viewportBar : node === root ? 0
            : Math.max(0, node.offsetWidth - node.clientWidth - (parseFloat(computed.borderLeftWidth) || 0) - (parseFloat(computed.borderRightWidth) || 0))
          locks.push({ node, width, padding: parseFloat(computed.paddingRight) || 0 })
          scrollLock.push([node, ['overflow', 'padding-right'].map(name =>
            [name, node.style.getPropertyValue(name), node.style.getPropertyPriority(name)])])
        }
        for (const { node, width, padding } of locks) {
          node.style.setProperty('overflow', 'hidden', 'important')
          if (width > 0) node.style.setProperty('padding-right', `${padding + width}px`, 'important')
        }
        // Inert siblings along the portal path, never an ancestor of the dialog.
        for (let node = dialog; node?.parentElement; node = node.parentElement) {
          for (const sibling of node.parentElement.children) {
            if (sibling === node || !(sibling instanceof HTMLElement)) continue
            inertNodes.set(sibling, sibling.inert)
            sibling.inert = true
          }
          if (node.parentElement === document.body) break
        }
      }
      const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
        for (const entry of entries) {
          const list = entry.target.matches(tablistSelector) ? entry.target : entry.target.closest(tablistSelector)
          if (list) tabsToMeasure.add(list)
        }
        schedule()
      }) : null
      const syncDialogs = () => {
        const current = [...document.querySelectorAll(dialogSelector)].filter(node => !node.closest('[hidden]'))
        let changed = false
        let restoreFocus
        for (const [dialog, state] of dialogs) {
          if (current.includes(dialog)) continue
          dialogs.delete(dialog)
          restoreAttribute(dialog, 'tabindex', state.tabindex)
          if (state.focus?.isConnected) restoreFocus = state.focus
          changed = true
        }
        for (const dialog of current) {
          if (dialogs.has(dialog)) continue
          const previous = topDialog()
          const focused = previous?.contains(document.activeElement) ? document.activeElement : lastFocus
          dialogs.set(dialog, { focus: focused, tabindex: dialog.getAttribute('tabindex') })
          if (!dialog.hasAttribute('tabindex')) dialog.tabIndex = -1
          changed = true
        }
        if (!changed) return
        const top = topDialog()
        syncScrollLock(top)
        cancelAnimationFrame(focusFrame)
        focusFrame = requestAnimationFrame(() => {
          focusFrame = 0
          if (top && dialogs.has(top)) {
            if (restoreFocus?.isConnected && top.contains(restoreFocus)) restoreFocus.focus?.({ preventScroll: true })
            else if (!top.contains(document.activeElement)) focusInside(top)
          } else if (restoreFocus?.isConnected && !restoreFocus.closest?.('[inert]')) restoreFocus.focus?.({ preventScroll: true })
        })
      }
      const syncTabs = () => {
        for (const list of tablists) {
          if (list.isConnected) continue
          resize?.unobserve(list)
          for (const tab of observedTabs.get(list) ?? []) resize?.unobserve(tab)
          observedTabs.delete(list)
          tablists.delete(list)
        }
        for (const list of document.querySelectorAll(tablistSelector)) {
          if (tablists.has(list)) continue
          tablists.add(list)
          resize?.observe(list)
          tabsToMeasure.add(list)
        }
        const writes = []
        for (const list of tabsToMeasure) {
          if (!list.isConnected) continue
          const tabs = [...list.querySelectorAll('[role="tab"]')]
          for (const tab of observedTabs.get(list) ?? []) if (!tabs.includes(tab)) resize?.unobserve(tab)
          for (const tab of tabs) resize?.observe(tab)
          observedTabs.set(list, tabs)
          const active = tabs.find(tab => tab.getAttribute('aria-selected') === 'true')
          const glider = list.querySelector('.ofm_tabglider,.ofm_groupglider')
          const geometry = active && glider ? [active.offsetLeft, active.offsetTop, active.offsetWidth, active.offsetHeight] : [0, 0, 0, 0]
          const scroll = active && list.dataset.ofmSelected !== active.id
            ? [active.offsetLeft, active.offsetWidth, list.clientWidth, list.scrollLeft] : undefined
          writes.push(() => {
            for (const tab of tabs) tab.tabIndex = tab === active ? 0 : -1
            if (glider) {
              for (const [index, name] of ['x', 'y', 'width', 'height'].entries()) glider.style.setProperty(`--ofm-glider-${name}`, `${geometry[index]}px`)
              glider.style.setProperty('--ofm-glider-opacity', geometry[2] > 0 ? '1' : '0')
              glider.setAttribute('data-ofm-positioned', 'true')
            }
            if (scroll) {
              const [left, width, viewport, offset] = scroll
              if (left < offset || left + width > offset + viewport) list.scrollTo({ left: Math.max(0, left - (viewport - width) / 2), behavior: reduced?.matches || root.dataset.ofmQuality === 'low' ? 'instant' : 'smooth' })
            }
            list.dataset.ofmSelected = active?.id ?? ''
          })
        }
        tabsToMeasure.clear()
        for (const write of writes) write()
      }
      const flush = () => { frame = 0; syncDialogs(); syncTabs() }
      function schedule() { if (!frame) frame = requestAnimationFrame(flush) }
      const mutations = new MutationObserver(records => {
        let relevant = false
        for (const record of records) {
          const target = record.target instanceof Element ? record.target : record.target.parentElement
          if (!target) continue
          if (target === root) { syncMotion(); continue }
          if (scoped(target) || [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element && (node.matches(scope) || node.querySelector(scope)))) relevant = true
          const list = target.closest(tablistSelector)
          if (list) { tabsToMeasure.add(list); relevant = true }
        }
        if (relevant) schedule()
      })
      mutations.observe(root, { subtree: true, childList: true, attributes: true,
        attributeFilter: ['aria-selected', 'aria-modal', 'hidden', 'data-dock', 'data-quality', 'data-ofm-quality'] })
      const keydown = event => {
        const dialog = topDialog()
        const inScope = scoped(event.target)
        if (!inScope && !dialog) return
        const buffered = composing || event.isComposing || event.keyCode === 229 || performance.now() - compositionEnded < 40
        if (buffered) { event.stopImmediatePropagation(); return }
        const editing = event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')
        if (editing && ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' || event.key === '/' && !event.target.closest('.ofm_cmdscrim'))) {
          event.stopImmediatePropagation()
          return
        }
        if (event.repeat && ['Enter', ' '].includes(event.key) && event.target.closest?.('button,[role="tab"]')) {
          event.preventDefault()
          event.stopImmediatePropagation()
          return
        }
        if (dialog && event.key === 'Tab') {
          const targets = focusable(dialog)
          const index = targets.indexOf(document.activeElement)
          if (targets.length === 0 || index < 0 || event.shiftKey && index === 0 || !event.shiftKey && index === targets.length - 1) {
            event.preventDefault()
            event.stopImmediatePropagation()
            const next = (event.shiftKey ? targets.at(-1) : targets[0]) ?? dialog
            next.focus({ preventScroll: true })
          }
          return
        }
        if (dialog && event.key === 'Escape') {
          event.preventDefault()
          event.stopImmediatePropagation()
          if (dialog.matches('.ofm_cmdscrim')) dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
          else if (dialog.matches('.ofm_extdetail') || dialog.querySelector('.ofm_loginbody')) {
            dialog.querySelector('.ofm_annfoot button:last-child,.ofm_modalfoot button:last-child')?.click()
          } else if (dialog.matches('.ofm_engineoverlay')) dialog.dispatchEvent(new Event('cancel', { bubbles: false, cancelable: true }))
          else if (dialog.closest('[data-ofm-urgent]')) dialog.querySelector('.ofm_modalfoot button:not(:disabled)')?.click()
          return
        }
        const tab = event.target instanceof Element ? event.target.closest('[role="tab"]') : null
        const list = tab?.closest(tablistSelector)
        if (!list || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        event.stopImmediatePropagation()
        const tabs = [...list.querySelectorAll('[role="tab"]')].filter(node => !node.disabled)
        const index = tabs.indexOf(tab)
        const backwards = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[(index + (backwards ? -1 : 1) + tabs.length) % tabs.length]
        next?.click()
        next?.focus({ preventScroll: true })
      }
      const endGesture = cancelled => {
        if (!gesture) return
        const current = gesture
        gesture = undefined
        cancelAnimationFrame(gestureFrame)
        gestureFrame = 0
        if (current.dragging) {
          current.list.scrollLeft = cancelled ? current.startScroll : current.nextScroll
          suppressedClick = { target: current.list, expires: performance.now() + 500 }
        }
        current.list.removeAttribute('data-ofm-dragging')
        if (current.list.hasPointerCapture?.(current.id)) current.list.releasePointerCapture(current.id)
      }
      listen(document, 'pointerdown', event => {
        if (!scoped(event.target)) return
        lastFocus = document.activeElement
        suppressedClick = undefined
        const list = event.target.closest(tablistSelector)
        if (!list || event.isPrimary === false || event.button !== 0) return
        endGesture(true)
        gesture = { list, id: event.pointerId, x: event.clientX, y: event.clientY, startScroll: list.scrollLeft,
          nextScroll: list.scrollLeft, maxScroll: Math.max(0, list.scrollWidth - list.clientWidth), dragging: false }
      }, true)
      listen(document, 'pointermove', event => {
        if (!gesture || gesture.id !== event.pointerId) return
        const dx = event.clientX - gesture.x
        const dy = event.clientY - gesture.y
        if (!gesture.dragging) {
          if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) { endGesture(true); return }
          if (Math.abs(dx) < 8 || Math.abs(dx) <= Math.abs(dy)) return
          gesture.dragging = true
          gesture.list.setPointerCapture?.(gesture.id)
          gesture.list.setAttribute('data-ofm-dragging', 'true')
        }
        event.preventDefault()
        gesture.nextScroll = Math.max(0, Math.min(gesture.maxScroll, gesture.startScroll - dx))
        if (!gestureFrame) gestureFrame = requestAnimationFrame(() => {
          gestureFrame = 0
          if (gesture) gesture.list.scrollLeft = gesture.nextScroll
        })
      }, { capture: true, passive: false })
      listen(document, 'pointerup', event => { if (gesture?.id === event.pointerId) endGesture(false) }, true)
      listen(document, 'pointercancel', event => { if (gesture?.id === event.pointerId) endGesture(true) }, true)
      listen(document, 'lostpointercapture', event => { if (gesture?.id === event.pointerId) endGesture(true) }, true)
      listen(window, 'blur', () => endGesture(true))
      listen(document, 'click', event => {
        if (!scoped(event.target)) return
        const control = event.target.closest('button,[role="tab"]')
        const dragged = suppressedClick && suppressedClick.expires >= performance.now() && suppressedClick.target.contains(event.target)
        if (dragged || control?.getAttribute('aria-busy') === 'true' || control && event.detail > 1) {
          event.preventDefault()
          event.stopImmediatePropagation()
        }
      }, true)
      // The island's page handler reads its bounds on every emulated mousemove.
      listen(document, 'mousemove', event => { if (event.target instanceof Element && event.target.closest('.ofm_root .ofm_island')) event.stopImmediatePropagation() }, true)
      listen(document, 'mouseover', event => { if (gesture?.dragging) event.stopImmediatePropagation() }, true)
      listen(document, 'keydown', keydown, true)
      listen(document, 'compositionstart', () => { composing = true }, true)
      listen(document, 'compositionend', () => { composing = false; compositionEnded = performance.now() }, true)
      listen(document, 'focusin', event => {
        const dialog = topDialog()
        if (dialog && !dialog.contains(event.target)) { focusInside(dialog); return }
        if (!dialog && !event.target.closest?.(dialogSelector)) lastFocus = event.target
      }, true)
      listen(document, 'visibilitychange', () => { syncMotion(); if (document.hidden) endGesture(true); else schedule() })
      listen(window, 'resize', () => { for (const list of tablists) tabsToMeasure.add(list); schedule() })
      reduced?.addEventListener?.('change', syncMotion)
      syncMotion()
      schedule()
      return () => {
        mutations.disconnect()
        resize?.disconnect()
        for (const remove of listeners) remove()
        reduced?.removeEventListener?.('change', syncMotion)
        cancelAnimationFrame(frame)
        cancelAnimationFrame(focusFrame)
        endGesture(true)
        syncScrollLock(undefined)
        for (const [dialog, state] of dialogs) restoreAttribute(dialog, 'tabindex', state.tabindex)
        for (const list of tablists) {
          delete list.dataset.ofmSelected
          list.querySelectorAll('[data-ofm-positioned]').forEach(glider => glider.removeAttribute('data-ofm-positioned'))
        }
        restoreAttribute(root, 'data-ofm-quality', previousQuality)
        restoreAttribute(root, 'data-ofm-visible', previousVisibility)
      }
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
        host.className = 'ofm_toasts'
        document.body.appendChild(host)
      }
      return host
    }

    function releaseUrl(version) {
      return 'https://github.com/Ebony-Vinyl/dsh-our-free-model/releases/tag/v' + encodeURIComponent(version)
    }

    function showUpdateToast(data, t) {
      const body = t('toast.updateBody').replace('{latest}', data.latest ?? '').replace('{current}', data.current ?? '')
      const card = showToast({ title: t('toast.updateTitle'), body, tone: 'update', holdMs: 0 })
      if (!card) return
      const timer = setTimeout(() => card.remove(), 14000)
      timer.unref?.()
      const notes = parseSafeHtml(data.notes)
      if (notes.length === 0) {
        const link = document.createElement('a')
        link.href = releaseUrl(data.latest)
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        link.textContent = t('upgrade.release')
        card.appendChild(link)
        return
      }
      const details = document.createElement('details')
      const summary = document.createElement('summary')
      const area = document.createElement('div')
      summary.textContent = t('upgrade.expand')
      area.className = 'ofm_toastbody'
      details.appendChild(summary)
      details.appendChild(area)
      details.addEventListener('toggle', () => {
        summary.textContent = t(details.open ? 'upgrade.less' : 'upgrade.expand')
        if (!details.open) return
        clearTimeout(timer)
        if (!area.firstChild) for (const node of htmlToDom(notes)) area.appendChild(node)
      })
      card.appendChild(details)
    }

    function showToast({ title, body, html, tone, actions = [], holdMs = 10000 }) {
      try {
        const host = toastHost()
        const card = document.createElement('div')
        card.className = 'ofm_toast' + (tone === undefined ? '' : ` ${tone}`)
        card.setAttribute('role', tone === 'urgent' || tone === 'warn' ? 'alert' : 'status')
        const head = document.createElement('div')
        head.className = 'ofm_toasttitle'
        head.appendChild(document.createTextNode(title ?? ''))
        const close = document.createElement('button')
        close.type = 'button'
        close.className = 'ofm_toastclose'
        // No locale lookup in here on purpose: showToast also runs from the
        // push subscription before any `t` binding is in scope, and a throw
        // inside this try/catch would silently swallow the whole toast.
        close.setAttribute('aria-label', 'close')
        close.title = '✕'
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
            let pending = false
            btn.addEventListener('click', async () => {
              if (pending) return
              pending = true
              btn.disabled = true
              btn.setAttribute('aria-busy', 'true')
              try { await action.onClick?.(); card.remove() }
              catch (error) { showToast({ title, body: String(error?.message ?? error), tone: 'warn' }) }
              finally { pending = false; btn.disabled = false; btn.removeAttribute('aria-busy') }
            })
            row.appendChild(btn)
          }
          card.appendChild(row)
        }
        host.appendChild(card)
        while (host.children.length > 4) host.firstElementChild?.remove()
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
    let clearUrgentModal

    /** Modal surface for `urgent` announcements; dismiss runs the ack callback.
     *
     *  `holdMs` keeps the close control locked for that long with a visible
     *  countdown: an announcement that must be read should not be dismissible
     *  by reflex. The timer is one-shot and cleared with the modal. The hint
     *  text travels in from the caller like `confirmLabel` — this function
     *  predates any `t` binding and must not grow one (same rule as
     *  showToast's comment below). */
    function showUrgentModal({ title, html, confirmLabel, onClose, holdMs = 0, holdHint = '' }) {
      try {
        clearUrgentModal?.()
        const scrim = document.createElement('div')
        scrim.className = 'ofm_scrim'
        scrim.setAttribute('data-ofm-urgent', 'true')
        const modal = document.createElement('div')
        modal.className = 'ofm_modal'
        modal.setAttribute('role', 'alertdialog')
        modal.setAttribute('aria-modal', 'true')
        const head = document.createElement('div')
        head.className = 'ofm_modalhead'
        head.id = 'ofm-urgent-title'
        head.textContent = title ?? ''
        modal.setAttribute('aria-labelledby', head.id)
        const body = document.createElement('div')
        body.className = 'ofm_modalbody'
        for (const node of htmlToDom(parseSafeHtml(html ?? ''))) body.appendChild(node)
        const foot = document.createElement('div')
        foot.className = 'ofm_modalfoot'
        const ok = document.createElement('button')
        ok.type = 'button'
        ok.className = 'ofm_btn primary'
        ok.textContent = confirmLabel ?? 'OK'
        let pending = false
        ok.addEventListener('click', async () => {
          if (ok.disabled === true || pending) return
          pending = true
          ok.disabled = true
          ok.setAttribute('aria-busy', 'true')
          try { await onClose?.(); dispose() }
          catch (error) { showToast({ title, body: String(error?.message ?? error), tone: 'warn' }) }
          finally { pending = false; ok.disabled = false; ok.removeAttribute('aria-busy') }
        })
        foot.appendChild(ok)
        let remaining = Math.max(0, Math.round(Number(holdMs) || 0))
        let holdTimer
        const dispose = () => {
          if (holdTimer !== undefined) { clearTimeout(holdTimer); holdTimer = undefined }
          scrim.remove()
          if (clearUrgentModal === dispose) clearUrgentModal = undefined
        }
        clearUrgentModal = dispose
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

