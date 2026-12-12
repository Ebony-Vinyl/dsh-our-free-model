// 编译进程序，在实际服务页面的每次文档加载时挂载。
(function() {
  if (document.getElementById('ofm-titlebar')) return;
  const api = window.__TAURI__?.window;
  if (!api?.getCurrentWindow) return;
  const win = api.getCurrentWindow();
  const L = (zh, en) => document.documentElement.lang.toLowerCase().startsWith('en') ? en : zh;
  const titlebar = document.createElement('div');
  titlebar.id = 'ofm-titlebar';
  titlebar.innerHTML = `
    <div class="ofm-tb-title">OUR FREE MODEL</div>
    <div class="ofm-tb-actions">
      <button type="button" class="ofm-tb-btn minimize" title="${L('最小化','Minimize')}" aria-label="${L('最小化','Minimize')}"><svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><rect x="2" y="5.5" width="8" height="1" fill="currentColor"/></svg></button>
      <button type="button" class="ofm-tb-btn maximize" title="${L('最大化','Maximize')}" aria-label="${L('最大化','Maximize')}"><svg class="ofm-tb-maximize" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><rect x="2" y="2" width="8" height="8" fill="none" stroke="currentColor" stroke-width="1"/></svg><svg class="ofm-tb-restore" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M4 3V1.5H10.5V8H9M1.5 4.5H8V11H1.5Z" fill="none" stroke="currentColor" stroke-width="1"/></svg></button>
      <button type="button" class="ofm-tb-btn close" title="${L('隐藏到托盘','Hide to tray')}" aria-label="${L('隐藏到托盘','Hide to tray')}"><svg viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M3,3 L9,9 M9,3 L3,9" stroke="currentColor" stroke-width="1"/></svg></button>
    </div>`;
  document.body.prepend(titlebar);
  const maximize = titlebar.querySelector('.maximize');
  const syncLabels = () => {
    for (const [selector, label] of [
      ['.minimize', L('最小化', 'Minimize')],
      ['.maximize', maximize.dataset.maximized === 'true' ? L('还原窗口', 'Restore window') : L('最大化', 'Maximize')],
      ['.close', L('隐藏到托盘', 'Hide to tray')],
    ]) {
      const button = titlebar.querySelector(selector);
      button.title = label;
      button.setAttribute('aria-label', label);
    }
  };
  const run = action => {
    void Promise.resolve().then(action).catch(() => {
      titlebar.title = L('窗口操作失败，请使用系统托盘菜单', 'Window action failed; use the system tray menu');
    });
  };
  let readingMaximized = false;
  const syncMaximized = async () => {
    if (readingMaximized) return;
    readingMaximized = true;
    try {
      maximize.dataset.maximized = String(await win.isMaximized());
      syncLabels();
    } finally {
      readingMaximized = false;
    }
  };
  let togglingMaximized = false;
  const toggleMaximized = async () => {
    if (togglingMaximized) return;
    togglingMaximized = true;
    try {
      if (await win.isMaximized()) await win.unmaximize(); else await win.maximize();
      await syncMaximized();
    } finally {
      togglingMaximized = false;
    }
  };
  const syncHairline = () => {
    titlebar.style.setProperty('--ofm-tb-hairline', `${1 / (window.devicePixelRatio || 1)}px`);
  };
  syncHairline();
  run(syncMaximized);
  new MutationObserver(syncLabels).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  window.addEventListener('resize', () => {
    syncHairline();
    run(syncMaximized);
  });
  titlebar.querySelector('.minimize').addEventListener('click', () => run(() => win.minimize()));
  maximize.addEventListener('click', () => run(toggleMaximized));
  // Ask the shell to close the window. Rust answers with CloseRequested, which
  // hides both the WebView2 and the window; calling win.hide() here would skip
  // that handler and leave the WebView2 compositing in the background.
  titlebar.querySelector('.close').addEventListener('click', () => run(() => win.close()));
  let drag = null;
  const releaseDrag = () => {
    if (!drag) return;
    const { pointerId } = drag;
    drag = null;
    if (titlebar.hasPointerCapture(pointerId)) titlebar.releasePointerCapture(pointerId);
  };
  titlebar.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || event.target.closest('.ofm-tb-actions')) return;
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    titlebar.setPointerCapture(event.pointerId);
  });
  titlebar.addEventListener('pointermove', event => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
    // Transfer capture to the native move loop only after the drag threshold.
    releaseDrag();
    run(() => win.startDragging());
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    titlebar.addEventListener(type, event => {
      if (drag?.pointerId === event.pointerId) releaseDrag();
    });
  }
  titlebar.addEventListener('dblclick', event => {
    if (!event.target.closest('.ofm-tb-actions')) run(toggleMaximized);
  });
})();
