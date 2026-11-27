// 编译进程序，在实际服务页面的每次文档加载时挂载。
(function() {
  if (document.getElementById('ofm-titlebar')) return;
  const api = window.__TAURI__?.window;
  if (!api?.getCurrentWindow) return;
  const win = api.getCurrentWindow();
  const isEn = (localStorage.getItem('ofm-lang') === 'en') || (navigator.language || '').toLowerCase().startsWith('en');
  const L = (zh, en) => isEn ? en : zh;
  const titlebar = document.createElement('div');
  titlebar.id = 'ofm-titlebar';
  titlebar.innerHTML = `
    <div class="ofm-tb-title">OUR FREE MODEL</div>
    <div class="ofm-tb-actions">
      <button class="ofm-tb-btn lightweight" title="${L('轻量模式','Lightweight mode')}" aria-label="${L('轻量模式','Lightweight mode')}"><svg viewBox="0 0 12 12"><path d="M2.5,9.5 C2.5,5 6,2 9.5,2.5 C9.5,6.5 6,9.5 2.5,9.5 Z" fill="none" stroke="currentColor" stroke-width="1"/><path d="M2.5,9.5 L6.5,5.5" stroke="currentColor" stroke-width="1"/></svg></button>
      <button class="ofm-tb-btn minimize" title="${L('最小化','Minimize')}" aria-label="${L('最小化','Minimize')}"><svg viewBox="0 0 12 12"><rect x="2" y="5.5" width="8" height="1" fill="currentColor"/></svg></button>
      <button class="ofm-tb-btn maximize" title="${L('最大化','Maximize')}" aria-label="${L('最大化','Maximize')}"><svg viewBox="0 0 12 12"><rect x="2" y="2" width="8" height="8" fill="none" stroke="currentColor" stroke-width="1"/></svg></button>
      <button class="ofm-tb-btn close" title="${L('隐藏到托盘','Hide to tray')}" aria-label="${L('隐藏到托盘','Hide to tray')}"><svg viewBox="0 0 12 12"><path d="M3,3 L9,9 M9,3 L3,9" stroke="currentColor" stroke-width="1"/></svg></button>
    </div>`;
  document.body.prepend(titlebar);
  const run = action => { void action().catch(() => { titlebar.title = L('窗口操作失败，请使用系统托盘菜单','Window action failed; use the system tray menu'); }); };
  titlebar.querySelector('.minimize').addEventListener('click', () => run(() => win.minimize()));
  titlebar.querySelector('.maximize').addEventListener('click', () => run(async () => {
    if (await win.isMaximized()) await win.unmaximize(); else await win.maximize();
  }));
  // The shell destroys this window to release WebView2; a failed command must
  // stay visible here because the panel is already gone by then.
  titlebar.querySelector('.lightweight').addEventListener('click', () => run(() => window.__TAURI__.core.invoke('enter_lightweight_mode')));
  // Ask the shell to close the window. Rust answers with CloseRequested, which
  // hides both the WebView2 and the window; calling win.hide() here would skip
  // that handler and leave the WebView2 compositing in the background.
  titlebar.querySelector('.close').addEventListener('click', () => run(() => win.close()));
  titlebar.addEventListener('mousedown', event => {
    if (event.button === 0 && !event.target.closest('button')) run(() => win.startDragging());
  });
  titlebar.addEventListener('dblclick', event => {
    if (!event.target.closest('button')) titlebar.querySelector('.maximize').click();
  });
})();
