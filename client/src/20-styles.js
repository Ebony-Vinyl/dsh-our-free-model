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
.ofm_root ::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 32%,transparent);border-radius:99px;border:2.5px solid transparent;background-clip:padding-box}
.ofm_root ::-webkit-scrollbar-thumb:hover{background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 52%,transparent);background-clip:padding-box;border:2.5px solid transparent}
.ofm_root{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-tertiary) 32%,transparent) transparent}

.ofm_root ::selection{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,transparent)}
/* ── 键盘可达性：只给键盘聚焦画聚焦环，鼠标点击不出现 ─────────────────── */
.ofm_root :focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 78%,transparent);outline-offset:2px;box-shadow:0 0 0 4px color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent)}
/* ══ 页头 hero ═════════════════════════════════════════════════════════ */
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
/* ══ 区块与分节 ════════════════════════════════════════════════════════ */
.ofm_sec{display:flex;flex-direction:column;gap:10px}
.ofm_sechead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;padding-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ofm_sec_title{font-size:14px;font-weight:680;letter-spacing:-.2px}
.ofm_sec_hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary);margin-left:auto}
.ofm_grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(252px,1fr));gap:10px;align-items:start}
/* ══ 卡片（双层 bezel：hairline 边框 + 顶部内高光 + 柔和外阴影） ═══════ */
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
/* ══ 新品/热门徽标与高速标签（置顶的 opencode 免费模型） ═════════════════ */
.ofm_newtag{flex:none;font-size:9.5px;font-weight:750;letter-spacing:.4px;padding:2px 7px;border-radius:999px;color:#fff;background:var(--dsw-alias-state-error-primary);box-shadow:0 1px 4px color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);white-space:nowrap;text-transform:uppercase}
.ofm_hottag{flex:none;font-size:10px;font-weight:700;line-height:1;padding:2px 6px;border-radius:999px;color:#fff;background:var(--dsw-alias-state-error-primary);box-shadow:0 1px 4px color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);white-space:nowrap}
.ofm_tag.fast{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);font-weight:650}
.ofm_card.pinned{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,var(--dsw-alias-border-l2));box-shadow:inset 0 1px 0 rgb(255 255 255 / 6%),0 2px 6px color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent),0 6px 18px color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
.ofm_card.pinned:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 62%,var(--dsw-alias-border-l2))}
.ofm_channel{gap:10px}
.ofm_channelhead{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.ofm_channelhead>strong{min-width:0;overflow-wrap:anywhere;font-size:13px;font-weight:600}
.ofm_chansel{flex:none;width:18px;height:18px;accent-color:var(--dsw-alias-state-business-primary)}
.ofm_chanmanage{flex-wrap:wrap;gap:8px;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.ofm_chanmanage label{display:inline-flex;align-items:center;gap:5px}
.ofm_chanhide{padding:4px 8px;min-height:24px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ofm_channel[data-hidden="true"]{opacity:.58}
.ofm_quicknav{flex-wrap:wrap;gap:6px;padding:2px 0 6px}
.ofm_quicknav .ofm_note{margin-right:4px}
.ofm_metrics{display:flex;gap:12px;font-size:11px;color:var(--dsw-alias-label-tertiary);flex-wrap:wrap}
.ofm_metrics b{color:var(--dsw-alias-label-secondary);font-weight:600;font-variant-numeric:tabular-nums}
/* ══ 性能条（复刻站点模型广场：成功率柱 + 延迟 + 吞吐 + 详情） ═════════ */
/* The site's strip is designed for a 317px card; the roster's grid is 252px.
   Two rows here rather than one: the three metrics keep the site's own gaps and
   type sizes, and the 详情 button drops beneath them instead of crushing the
   numbers it sits beside. */
/* The strip has to survive the roster's 252px card, where three metric columns
   plus a button cannot share one line: the numbers would either spill past the
   border or collapse to "1…". So it wraps into two clean rows — the status
   column (label + 24-tick bar) with the 详情 button on the first, latency and
   throughput side by side on the second. At the site's own 317px and wider the
   status column and both figures still fit one line, and the wrap never fires. */
.ofm_perf{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;width:100%;min-width:0;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}
.ofm_perfstats{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px 14px;flex:1 1 auto;min-width:0;margin:0;font-size:12px;font-variant-numeric:tabular-nums}
.ofm_perfcol{min-width:0}
/* The status column always owns its row, so the bar is never cut in half. */
.ofm_perfcol.status{width:96px;flex:0 0 100%}
/* The two figures then share the next row, each with room for a full reading
   (a value like 119.1t/s needs about 48px). */
.ofm_perfcol.value{flex:1 1 60px;min-width:52px}
.ofm_perflabel{display:flex;align-items:center;justify-content:space-between;gap:4px;margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;min-width:0}
.ofm_perfnum{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-secondary)}
.ofm_perflabel .ofm_perfnum{font-size:11px}
/* A figure that still does not fit is clipped, never allowed to run past the
   card's edge: an ellipsis reads as "too narrow here", a number hanging outside
   the border reads as a broken layout. */
.ofm_perfnum.wide{display:block;margin-top:4px;font-size:12px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary)}
.ofm_perfbars{display:flex;align-items:center;gap:1px;height:12px;width:96px;max-width:100%;margin:4px 0 0;overflow:hidden}
/* Each tick keeps the site's 3px at full width and shrinks proportionally when
   the column is narrower — the bar must never widen the card it sits in. */
.ofm_perfbar{flex:0 1 3px;min-width:0;height:100%;border-radius:2px;background:var(--dsw-alias-border-l1)}
.ofm_perfbar.good{background:#34d399}
.ofm_perfbar.fair{background:#f59e0b}
.ofm_perfbar.poor{background:#ef4444}
.ofm_perfbar.none{background:color-mix(in srgb,var(--dsw-alias-border-l1) 70%,transparent)}
.ofm_perfmore{display:inline-flex;align-items:center;gap:4px;flex:none;height:26px;padding:0 10px;border-radius:13px;border:1px solid var(--dsw-alias-border-l1);background:transparent;font:inherit;font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary);cursor:pointer;transition:background .15s ease,border-color .15s ease;margin-left:auto}
.ofm_perfmore:hover{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 70%,transparent);border-color:var(--dsw-alias-border-l2)}
.ofm_perfchev{font-size:9px;color:var(--dsw-alias-label-tertiary);line-height:1}
.ofm_perfnote{flex-basis:100%;margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
/* ══ 趋势图（详情展开：延迟趋势 + 可用率，站点同款） ═══════════════════ */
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
/* ══ 面板 ══════════════════════════════════════════════════════════════ */
.ofm_panel{padding:16px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 82%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 2px 6px rgb(0 0 0 / 4%);display:flex;flex-direction:column;gap:12px}
.ofm_paneltitle{font-size:12px;font-weight:680;letter-spacing:.2px;color:var(--dsw-alias-label-secondary);display:flex;align-items:center;gap:8px}
.ofm_paneltitle .ofm_sec_hint{font-weight:400;letter-spacing:0}
.ofm_row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
/* ══ 请求热度图 ════════════════════════════════════════════════════════ */
.ofm_heat{display:grid;grid-auto-flow:column;grid-auto-columns:12px;grid-template-rows:repeat(7,12px);justify-content:start;gap:2px;overflow-x:auto;padding:2px 0 6px}
.ofm_cell{width:12px;height:12px;border-radius:3.5px;background:var(--dsw-alias-bg-layer-1);outline:1px solid var(--dsw-alias-border-l1);outline-offset:-1px;transition:transform .14s ease,background .3s ease}
.ofm_cell:hover{transform:scale(1.25)}
.ofm_cell.l1{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 24%,transparent);outline-color:transparent}
.ofm_cell.l2{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);outline-color:transparent}
.ofm_cell.l3{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 68%,transparent);outline-color:transparent}
.ofm_cell.l4{background:var(--dsw-alias-state-business-primary);outline-color:transparent}
.ofm_scale{display:flex;align-items:center;gap:4px;font-size:10.5px;color:var(--dsw-alias-label-tertiary);margin-left:auto}
.ofm_scale .ofm_cell{width:10px;height:10px}
/* ══ 分段选择器 ════════════════════════════════════════════════════════ */
.ofm_seg{display:inline-flex;padding:3px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);gap:2px;box-shadow:inset 0 1px 2px rgb(0 0 0 / 5%)}
.ofm_seg button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:550;padding:3px 11px;border-radius:8px;cursor:pointer;transition:color .16s ease,background .16s ease,box-shadow .16s ease}
.ofm_seg button:hover{color:var(--dsw-alias-label-primary)}
.ofm_seg button[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);box-shadow:0 1px 3px rgb(0 0 0 / 12%),inset 0 1px 0 rgb(255 255 255 / 6%)}
.ofm_svg{display:block;width:100%;height:auto;overflow:visible}
/* ══ 筛选 chips ════════════════════════════════════════════════════════ */
.ofm_chips{display:flex;gap:6px;flex-wrap:wrap}
.ofm_chip{display:inline-flex;align-items:center;gap:6px;font-size:11px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent);cursor:pointer;color:var(--dsw-alias-label-secondary);transition:border-color .16s ease,color .16s ease,background .16s ease}
.ofm_chip:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.ofm_chip[aria-pressed="true"]{border-color:color-mix(in srgb,currentColor 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 70%,transparent)}
.ofm_swatch{width:8px;height:8px;border-radius:3px;flex:none}
/* ══ 数据表格 ══════════════════════════════════════════════════════════ */
.ofm_table{width:100%;min-width:760px;border-collapse:collapse;font-size:11.5px}
.ofm_tablewrap{overflow-x:auto;max-width:100%}
.ofm_table th{text-align:left;font-weight:560;font-size:10.5px;letter-spacing:.4px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);padding:0 10px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}
.ofm_table td{padding:7px 10px;border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 62%,transparent);font-variant-numeric:tabular-nums}
.ofm_table td:first-child{font-weight:600}
.ofm_table tbody tr{transition:background .15s ease}
.ofm_table tbody tr:hover td{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,transparent)}
.ofm_table tr:last-child td{border-bottom:0}
.ofm_num{text-align:right}
/* ══ 按钮（分层状态） ══════════════════════════════════════════════════ */
.ofm_btn{font:inherit;font-size:12px;font-weight:580;padding:6px 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 84%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 1px 2px rgb(0 0 0 / 6%);color:var(--dsw-alias-label-primary);cursor:pointer;transition:transform .18s var(--ease-instrument),border-color .2s var(--ease-instrument),background .2s var(--ease-instrument),box-shadow .22s var(--ease-instrument),opacity .16s ease}
.ofm_btn:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-3));transform:translateY(-1px);box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 3px 8px rgb(0 0 0 / 9%)}
.ofm_btn:active:not(:disabled){transform:scale(.985);transition-duration:.1s;box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%)}
.ofm_btn:disabled{opacity:.45;cursor:default;box-shadow:none;transform:none}
.ofm_btn.primary{background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 88%,#fff),var(--dsw-alias-state-business-primary));border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 82%,#000);color:var(--dsw-alias-label-on-accent,#fff);box-shadow:inset 0 1px 0 rgb(255 255 255 / 18%),0 2px 8px color-mix(in srgb,var(--dsw-alias-state-business-primary) 32%,transparent)}
.ofm_btn.primary:hover:not(:disabled){background:linear-gradient(180deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 88%,#000));border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 1px 0 rgb(255 255 255 / 20%),0 4px 14px color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,transparent)}
.ofm_btn.ghost{background:transparent;box-shadow:none;border-color:transparent;color:var(--dsw-alias-label-secondary)}
.ofm_btn.ghost:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 80%,transparent);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.ofm_minibtn{font:inherit;font-size:11px;font-weight:540;padding:3px 9px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 85%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 70%,transparent);color:var(--dsw-alias-label-secondary);cursor:pointer;transition:transform .12s ease,border-color .16s ease,color .16s ease,background .16s ease,opacity .16s ease}
.ofm_minibtn:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 60%,transparent);color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,transparent);transform:translateY(-1px)}
.ofm_minibtn:active:not(:disabled){transform:scale(.96)}
.ofm_minibtn:disabled{opacity:.45;cursor:default;transform:none}
.ofm_minibtn.danger:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 60%,transparent);color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}
/* ══ 表单 ══════════════════════════════════════════════════════════════ */
.ofm_field{display:flex;flex-direction:column;gap:4px;min-width:120px}
.ofm_field>span{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.ofm_input{font:inherit;font-size:12px;padding:6px 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:inset 0 1px 2px rgb(0 0 0 / 5%);color:var(--dsw-alias-label-primary);min-width:0;width:100%;transition:border-color .16s ease,box-shadow .16s ease}
.ofm_input::placeholder{color:var(--dsw-alias-label-tertiary)}
.ofm_input:hover{border-color:color-mix(in srgb,var(--dsw-alias-border-l2) 60%,var(--dsw-alias-label-tertiary))}
.ofm_input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 20%,transparent)}
/* ══ 开关（spring 滑块） ═══════════════════════════════════════════════ */
.ofm_switch{display:inline-flex;align-items:center;gap:9px;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent;appearance:none;background:transparent;border:0;padding:0;font:inherit;color:inherit}
.ofm_switch i{width:36px;height:20px;border-radius:999px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);box-shadow:inset 0 1px 3px rgb(0 0 0 / 8%);position:relative;transition:background .2s ease,border-color .2s ease,box-shadow .2s ease;flex:none}
.ofm_switch:hover i{filter:brightness(1.05)}
.ofm_switch[aria-checked="true"]:hover i{filter:brightness(1.08)}
.ofm_switch i::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary);box-shadow:0 1px 3px rgb(0 0 0 / 22%);transition:transform .26s cubic-bezier(.34,1.3,.64,1),background .2s ease,width .16s ease}
.ofm_switch:active i::after{width:17px}
.ofm_switch[aria-checked="true"] i{background:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 85%,#000);box-shadow:inset 0 1px 3px rgb(0 0 0 / 12%)}
.ofm_switch[aria-checked="true"] i::after{transform:translateX(16px);background:#fff}
.ofm_switch[aria-checked="true"]:active i::after{transform:translateX(13px)}
.ofm_switch:focus-visible i{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent)}
.ofm_switchlocked .ofm_switch{opacity:.45;cursor:not-allowed}
.ofm_mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;padding:7px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);overflow-x:auto;white-space:pre;color:var(--dsw-alias-label-secondary)}
/* ══ 提示条 ════════════════════════════════════════════════════════════ */
.ofm_callout{display:flex;gap:9px;padding:10px 12px;border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 9%,transparent);font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.ofm_error{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent)}
/* ══ EAC 网络诊断 ══════════════════════════════════════════════════════ */
.ofm_eacdiag{display:flex;flex-direction:column;gap:10px;min-width:0;padding:10px 12px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent)}
.ofm_eacdiagbody{display:flex;flex-direction:column;gap:10px;min-width:0;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}
.ofm_eacdiagreadings{display:grid;grid-template-columns:minmax(0,max-content) minmax(0,1fr);gap:6px 12px;align-items:baseline;margin:0;min-width:0}
.ofm_eacdiagreadings dt{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ofm_eacdiagreadings dd{margin:0;min-width:0;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
/* ══ 小组件统计 ════════════════════════════════════════════════════════ */
.ofm_stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:8px}
.ofm_stat{padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 78%,transparent);border:1px solid var(--dsw-alias-border-l1);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%)}
.ofm_stat b{display:block;font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.3px}
.ofm_stat span{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
/* ══ 公告（首次引导） ══════════════════════════════════════════════════ */
    /* The onboarding slot is mounted inside the shell, but Announcement portals its
       scrim into document.body so third-party sidebar stacking contexts cannot trap
       the fixed overlay. Mask colour, blur and z-index mirror the Modal layer of the
       shell so this reads as first-party. */
.ofm_scrim{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:var(--dsw-alias-bg-mask-1, rgb(0 0 0 / 32%));backdrop-filter:none;-webkit-backdrop-filter:none;animation:ofm-fadein .24s ease}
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
.ofm_perfshots{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,236px),1fr));align-items:start;gap:12px;flex:none;min-width:0}
.ofm_perfshots img{display:block;width:100%;min-width:0;height:auto;border-radius:10px}
.ofm_annbody h3{margin:0;font-size:13.5px;font-weight:660}
.ofm_annbody p,.ofm_annbody li{font-size:12.5px;line-height:1.72;color:var(--dsw-alias-label-secondary);margin:0}
.ofm_annbody ul{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:5px}
.ofm_annfoot{display:flex;align-items:center;gap:10px;padding:13px 22px;border-top:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent)}
.ofm_annfoot .spacer{margin-left:auto}
.ofm_disclaimersec{display:flex;flex-direction:column;gap:4px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}
.ofm_disclaimersec:first-of-type{border-top:0;padding-top:0}
.ofm_disclaimersec h3{margin:0;font-size:13px;font-weight:660;color:var(--dsw-alias-label-primary)}
.ofm_disclaimer{width:min(640px,92vw)}
.ofm_shellfoot{display:flex;flex-wrap:wrap;gap:6px;justify-content:center;padding:6px 0 2px}
.ofm_linkbtn{appearance:none;background:none;border:0;padding:2px 6px;font:inherit;font-size:11.5px;color:var(--dsw-alias-label-tertiary);cursor:pointer;border-radius:6px;text-decoration:underline;text-underline-offset:3px;text-decoration-color:color-mix(in srgb,currentColor 40%,transparent)}
.ofm_linkbtn:hover{color:var(--dsw-alias-label-secondary)}
.ofm_kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.ofm_kvc{padding:9px 12px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 74%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);display:flex;flex-direction:column;gap:3px}
.ofm_kvc b{font-size:12.5px;font-variant-numeric:tabular-nums}
.ofm_kvc span{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.ofm_two{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}
/* ══ 公告中心 ══════════════════════════════════════════════════════════ */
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
.ofm_upgradecards{display:flex;gap:8px;flex-wrap:wrap}
.ofm_update_issue{display:grid;gap:8px;min-width:0;overflow-wrap:anywhere}
.ofm_update_issue summary{cursor:pointer;color:var(--dsw-alias-label-secondary);width:fit-content}
.ofm_update_issue code{display:block;white-space:pre-wrap;padding:6px 0 0;font:11px/1.5 ui-monospace,monospace}
.ofm_update_issue a{width:fit-content;color:var(--dsw-alias-label-primary);text-decoration:underline;text-underline-offset:3px}
.ofm_release{display:grid;gap:8px;min-width:0;padding:14px 16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.ofm_release summary,.ofm_release a{cursor:pointer;color:var(--dsw-alias-accent-primary);font-weight:500}
.ofm_release details:not([open]) .ofm_hide,.ofm_release details[open] .ofm_show{display:none}
.ofm_upnotes{max-height:220px;overflow:auto;margin-top:10px;overflow-wrap:anywhere;white-space:pre-line;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
/* ══ 进度条 ════════════════════════════════════════════════════════════ */
.ofm_prog{height:4px;border-radius:99px;background:var(--dsw-alias-bg-layer-1);box-shadow:inset 0 1px 2px rgb(0 0 0 / 6%);overflow:hidden}
.ofm_prog i{display:block;height:100%;width:40%;border-radius:99px;background:linear-gradient(90deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent),var(--dsw-alias-state-business-primary));animation:ofm-prog-slide 1.1s ease-in-out infinite}
.ofm_prog i{position:relative;overflow:hidden}
.ofm_prog i::after{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent 30%,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 60%,transparent) 50%,transparent 70%);transform:translateX(-100%);animation:ofm-prog-shine 1.6s ease-in-out infinite}
@keyframes ofm-prog-shine{0%{transform:translateX(-100%)}60%,100%{transform:translateX(100%)}}
@media(prefers-reduced-motion:no-preference){
 .ofm_root[data-ofm-effects="off"] .ofm_prog[role="progressbar"] i{animation:ofm-prog-slide 1.1s ease-in-out infinite!important}
}
@keyframes ofm-prog-slide{0%{transform:translateX(-100%)}100%{transform:translateX(260%)}}
/* ══ Toast（fixed 到视口，浮在所有层之上） ════════════════════════════ */
.ofm_toasts{position:fixed;right:18px;bottom:18px;z-index:1200;display:flex;flex-direction:column;gap:10px;max-width:min(380px,calc(100vw - 36px));font-family:inherit}
.ofm_toast{position:relative;display:flex;flex-direction:column;gap:6px;padding:12px 14px 12px 16px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 94%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 14px 40px rgb(0 0 0 / 26%);font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-primary);animation:ofm-toast-rise .32s cubic-bezier(.16,1,.3,1);overflow:hidden}
.ofm_toast{transform-origin:bottom right}
.ofm_toast.update{width:min(348px,calc(100vw - 36px));box-sizing:border-box;background:var(--dsw-alias-bg-layer-2)}
.ofm_toast.update summary,.ofm_toast.update>a{cursor:pointer;font-weight:560;color:var(--dsw-alias-accent-primary)}
.ofm_toast.update details .ofm_toastbody{margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1);max-height:min(40vh,320px);white-space:pre-line}
.ofm_toast[data-ofm-update-toast="true"]{cursor:pointer;border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,var(--dsw-alias-border-l2));transition:border-color .18s ease,box-shadow .22s ease,transform .22s cubic-bezier(.16,1,.3,1)}
.ofm_toast[data-ofm-update-toast="true"]:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 56%,var(--dsw-alias-border-l2));box-shadow:inset 0 1px 0 rgb(255 255 255 / 9%),0 18px 46px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,rgb(0 0 0 / 22%));transform:translateY(-2px)}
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
/* ══ 模态 ══════════════════════════════════════════════════════════════ */
.ofm_modal{width:min(520px,92vw);max-height:min(80vh,600px);border-radius:18px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 95%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 8%),0 28px 80px rgb(0 0 0 / 42%);display:flex;flex-direction:column;overflow:hidden;animation:ofm-popin .34s cubic-bezier(.16,1,.3,1)}
.ofm_modalhead{padding:17px 20px 11px;display:flex;align-items:center;gap:10px;font-size:15px;font-weight:720;letter-spacing:-.2px}
.ofm_modalbody{padding:4px 20px 16px;overflow:auto;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary)}
.ofm_modalbody p{margin:0 0 6px}
.ofm_modalfoot{display:flex;justify-content:flex-end;gap:8px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent)}
/* ══ 更新弹窗（版本提示、更新说明、稍后/永不提醒） ═══════════════════════ */
.ofm_scrim[data-ofm-update-prompt="true"]{
  z-index:1300;
  padding:20px;
  background:
    radial-gradient(46% 42% at 50% 18%,color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 16%,transparent),transparent 72%),
    rgb(3 6 12 / 64%);
  backdrop-filter:blur(8px);
  -webkit-backdrop-filter:blur(8px);
  animation:ofm-update-scrim .26s ease both;
}
@keyframes ofm-update-scrim{from{opacity:0}to{opacity:1}}
.ofm_updateprompt{
  position:relative;
  isolation:isolate;
  display:flex;
  flex-direction:column;
  width:min(660px,calc(100vw - 32px));
  max-height:min(88dvh,760px);
  border-radius:24px;
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 28%,var(--dsw-alias-border-l2,rgb(255 255 255 / 16%)));
  background:linear-gradient(158deg,color-mix(in srgb,var(--dsw-alias-bg-layer-2,#202124) 97%,transparent),color-mix(in srgb,var(--dsw-alias-bg-layer-1,#18191a) 99%,transparent));
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 10%),inset 0 0 0 1px rgb(255 255 255 / 3%),0 34px 96px rgb(0 0 0 / 50%),0 0 70px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 14%,transparent);
  overflow:hidden;
  animation:ofm-update-modal .48s cubic-bezier(.16,1,.3,1) both;
}
@keyframes ofm-update-modal{
  0%{opacity:0;transform:translateY(22px) scale(.94)}
  62%{opacity:1;transform:translateY(-2px) scale(1.006)}
  100%{opacity:1;transform:none}
}
.ofm_updateprompt_glow{
  position:absolute;
  inset:-36% -12% auto;
  height:270px;
  z-index:0;
  pointer-events:none;
  background:
    radial-gradient(38% 60% at 18% 24%,color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 28%,transparent),transparent 72%),
    radial-gradient(34% 56% at 82% 8%,color-mix(in srgb,var(--dsw-alias-state-success-primary,#3ecf9a) 18%,transparent),transparent 74%);
  filter:blur(10px);
  animation:ofm-update-aurora 12s ease-in-out infinite alternate;
}
.ofm_updateprompt>:not(.ofm_updateprompt_glow){position:relative;z-index:1}
@keyframes ofm-update-aurora{
  from{transform:translate3d(-2%,-1%,0) scale(1)}
  to{transform:translate3d(2%,2%,0) scale(1.09)}
}
.ofm_updateprompt_head{position:relative;display:flex;align-items:flex-start;gap:14px;padding:22px 24px 16px}
.ofm_updateprompt_mark{
  display:grid;
  place-items:center;
  flex:none;
  width:46px;
  height:46px;
  border-radius:15px;
  font-size:20px;
  font-weight:800;
  line-height:1;
  color:var(--dsw-alias-label-on-accent,#fff);
  background:linear-gradient(145deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 92%,#fff),color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 62%,#10131a));
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 28%),0 10px 26px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 36%,transparent);
  animation:ofm-update-mark 1s cubic-bezier(.16,1,.3,1) both .1s;
}
@keyframes ofm-update-mark{
  0%{opacity:0;transform:scale(.72) rotate(-8deg)}
  100%{opacity:1;transform:none}
}
.ofm_updateprompt_heading{display:flex;flex-direction:column;gap:4px;flex:1;min-width:0}
.ofm_updateprompt_eyebrow{
  font-size:10px;
  line-height:1.2;
  font-weight:700;
  letter-spacing:.16em;
  text-transform:uppercase;
  color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 72%,var(--dsw-alias-label-tertiary,#8a8e99));
}
.ofm_updateprompt_title{margin:0;font-size:20px;line-height:1.25;font-weight:760;letter-spacing:-.4px;color:var(--dsw-alias-label-primary,#f5f6f8);overflow-wrap:anywhere}
.ofm_updateprompt_sub{margin:0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#b7bac2);text-wrap:pretty}
.ofm_updateprompt_close{
  flex:none;
  width:34px;
  height:34px;
  padding:0;
  border-radius:11px;
  border:1px solid transparent;
  background:transparent;
  color:var(--dsw-alias-label-tertiary,#8a8e99);
  font:inherit;
  font-size:15px;
  line-height:1;
  cursor:pointer;
  transition:background .18s ease,border-color .18s ease,color .18s ease,transform .22s cubic-bezier(.34,1.4,.4,1);
}
.ofm_updateprompt_close:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-bg-layer-3,#2a2b2e) 84%,transparent);border-color:var(--dsw-alias-border-l1,rgb(255 255 255 / 10%));color:var(--dsw-alias-label-primary,#f5f6f8);transform:rotate(5deg)}
.ofm_updateprompt_close:disabled{opacity:.34;cursor:default}
.ofm_updateprompt_versions{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:12px;padding:0 24px 16px}
.ofm_updateprompt_version{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  min-width:0;
  padding:11px 14px;
  border-radius:14px;
  border:1px solid var(--dsw-alias-border-l1,rgb(255 255 255 / 10%));
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#18191a) 70%,transparent);
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);
  animation:ofm-update-rise .44s cubic-bezier(.16,1,.3,1) both .12s;
}
.ofm_updateprompt_version.ofm_updateprompt_latest{
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 48%,var(--dsw-alias-border-l2,rgb(255 255 255 / 16%)));
  background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 16%,var(--dsw-alias-bg-layer-2,#202124)),color-mix(in srgb,var(--dsw-alias-state-success-primary,#3ecf9a) 8%,var(--dsw-alias-bg-layer-1,#18191a)));
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 8%),0 0 26px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 14%,transparent);
  animation-delay:.2s;
}
.ofm_updateprompt_vlabel{font-size:10.5px;font-weight:650;letter-spacing:.03em;color:var(--dsw-alias-label-tertiary,#8a8e99);white-space:nowrap}
.ofm_updateprompt_vvalue{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:16px;font-weight:700;letter-spacing:-.2px;color:var(--dsw-alias-label-primary,#f5f6f8);font-variant-numeric:tabular-nums;white-space:nowrap}
.ofm_updateprompt_newdot{
  flex:none;
  padding:3px 6px;
  border-radius:999px;
  font-size:9px;
  line-height:1;
  font-weight:800;
  letter-spacing:.08em;
  color:var(--dsw-alias-label-on-accent,#fff);
  background:linear-gradient(135deg,var(--dsw-alias-state-business-primary,#5b8cff),color-mix(in srgb,var(--dsw-alias-state-success-primary,#3ecf9a) 52%,var(--dsw-alias-state-business-primary,#5b8cff)));
  box-shadow:0 4px 12px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 32%,transparent);
}
.ofm_updateprompt_arrow{
  font-size:17px;
  font-weight:700;
  color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 76%,var(--dsw-alias-label-tertiary,#8a8e99));
  animation:ofm-update-arrow 2.2s ease-in-out infinite;
}
@keyframes ofm-update-arrow{
  0%,100%{transform:translateX(-2px);opacity:.68}
  50%{transform:translateX(2px);opacity:1}
}
.ofm_updateprompt_body{display:flex;flex-direction:column;gap:10px;flex:1 1 auto;min-height:0;padding:0 24px 18px;overflow:auto;overscroll-behavior:contain}
.ofm_updateprompt_noteshead{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;flex-wrap:wrap}
.ofm_updateprompt_notes_title{margin:0;font-size:13px;line-height:1.4;font-weight:680;color:var(--dsw-alias-label-primary,#f5f6f8)}
.ofm_updateprompt_notesmeta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:10.5px;line-height:1.4;color:var(--dsw-alias-label-tertiary,#8a8e99)}
.ofm_updateprompt_source{display:inline-flex;align-items:center;gap:5px}
.ofm_updateprompt_source::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#3ecf9a);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary,#3ecf9a) 16%,transparent)}
.ofm_updateprompt_release{color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 84%,var(--dsw-alias-label-primary,#f5f6f8));font-weight:600;text-decoration:none}
.ofm_updateprompt_release:hover{text-decoration:underline}
.ofm_updateprompt_notes{
  max-height:min(34dvh,300px);
  padding:14px 16px;
  border-radius:15px;
  border:1px solid var(--dsw-alias-border-l1,rgb(255 255 255 / 10%));
  background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-bg-layer-1,#18191a) 88%,transparent),color-mix(in srgb,var(--dsw-alias-bg-layer-1,#18191a) 66%,transparent));
  overflow:auto;
  overscroll-behavior:contain;
  animation:ofm-update-rise .46s cubic-bezier(.16,1,.3,1) both .24s;
}
.ofm_updateprompt_notes h1,.ofm_updateprompt_notes h2,.ofm_updateprompt_notes h3,.ofm_updateprompt_notes h4{margin:8px 0 5px;font-size:13.5px;line-height:1.45;color:var(--dsw-alias-label-primary,#f5f6f8)}
.ofm_updateprompt_notes h1:first-child,.ofm_updateprompt_notes h2:first-child,.ofm_updateprompt_notes h3:first-child,.ofm_updateprompt_notes h4:first-child{margin-top:0}
.ofm_updateprompt_notes p,.ofm_updateprompt_notes li{font-size:12.5px;line-height:1.72}
.ofm_updateprompt_notes ul,.ofm_updateprompt_notes ol{gap:5px}
.ofm_updateprompt_notes a{font-weight:600;text-underline-offset:3px}
.ofm_updateprompt_empty{margin:0;font-size:12px;line-height:1.7;color:var(--dsw-alias-label-tertiary,#8a8e99)}
.ofm_updateprompt_status{display:flex;flex-direction:column;gap:9px;padding:0 24px 14px;animation:ofm-update-rise .3s cubic-bezier(.16,1,.3,1) both}
.ofm_updateprompt_status[hidden]{display:none}
.ofm_updateprompt_phase{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#b7bac2)}
.ofm_updateprompt_status[data-state="success"] .ofm_updateprompt_phase{color:var(--dsw-alias-state-success-primary,#3ecf9a);font-weight:600}
.ofm_updateprompt_progress{position:relative;height:6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-3,#2a2b2e) 86%,transparent);box-shadow:inset 0 1px 2px rgb(0 0 0 / 22%);overflow:hidden}
.ofm_updateprompt_progress[hidden]{display:none}
.ofm_updateprompt_progress i{
  position:absolute;
  top:0;
  bottom:0;
  left:0;
  width:42%;
  border-radius:999px;
  background:linear-gradient(90deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 58%,transparent),var(--dsw-alias-state-business-primary,#5b8cff),color-mix(in srgb,var(--dsw-alias-state-success-primary,#3ecf9a) 68%,var(--dsw-alias-state-business-primary,#5b8cff)));
  box-shadow:0 0 14px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 46%,transparent);
  animation:ofm-update-progress 1.25s cubic-bezier(.4,0,.2,1) infinite;
  overflow:hidden;
}
.ofm_updateprompt_progress i::after{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent 20%,rgb(255 255 255 / 46%) 50%,transparent 80%);transform:translateX(-100%);animation:ofm-update-sheen 1.5s ease-in-out infinite}
@keyframes ofm-update-progress{0%{transform:translateX(-110%)}100%{transform:translateX(250%)}}
@keyframes ofm-update-sheen{0%{transform:translateX(-100%)}60%,100%{transform:translateX(100%)}}
.ofm_updateprompt_error{
  padding:9px 12px;
  border-radius:11px;
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef5b67) 38%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef5b67) 10%,transparent);
  color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef5b67) 72%,var(--dsw-alias-label-primary,#f5f6f8));
  font-size:12px;
  line-height:1.55;
}
.ofm_updateprompt_error[hidden]{display:none}
.ofm_updateprompt_foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:14px;
  flex-wrap:wrap;
  padding:14px 24px 18px;
  border-top:1px solid var(--dsw-alias-border-l1,rgb(255 255 255 / 10%));
  background:linear-gradient(180deg,transparent,color-mix(in srgb,var(--dsw-alias-bg-layer-1,#18191a) 66%,transparent));
  animation:ofm-update-rise .46s cubic-bezier(.16,1,.3,1) both .3s;
}
.ofm_updateprompt_scope{flex:1 1 210px;min-width:0;font-size:10.5px;line-height:1.55;color:var(--dsw-alias-label-tertiary,#8a8e99)}
.ofm_updateprompt_actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-left:auto}
.ofm_updateprompt_actions .ofm_btn{height:36px;padding:0 15px;border-radius:11px;font-size:12px;font-weight:620}
.ofm_updateprompt_actions .ofm_btn[hidden]{display:none}
.ofm_updateprompt_actions .ofm_btn.ghost{
  color:var(--dsw-alias-label-secondary,#b7bac2);
  border-color:var(--dsw-alias-border-l1,rgb(255 255 255 / 10%));
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-3,#2a2b2e) 46%,transparent);
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);
}
.ofm_updateprompt_actions .ofm_btn.ghost:hover:not(:disabled){
  color:var(--dsw-alias-label-primary,#f5f6f8);
  border-color:var(--dsw-alias-border-l2,rgb(255 255 255 / 16%));
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-3,#2a2b2e) 76%,transparent);
}
.ofm_updateprompt_actions .ofm_btn.primary{
  color:var(--dsw-alias-label-on-accent,#fff);
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 74%,#000);
  background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 92%,#fff),color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 70%,#0b0d12));
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 26%),0 8px 22px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 28%,transparent);
}
.ofm_updateprompt_actions .ofm_btn.primary:hover:not(:disabled){
  transform:translateY(-1px);
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 30%),0 12px 28px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b8cff) 36%,transparent);
}
@keyframes ofm-update-rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (max-width:620px){
  .ofm_scrim[data-ofm-update-prompt="true"]{padding:10px}
  .ofm_updateprompt{width:calc(100vw - 20px);max-height:calc(100dvh - 20px);border-radius:20px}
  .ofm_updateprompt_head{gap:11px;padding:18px 16px 12px}
  .ofm_updateprompt_mark{width:40px;height:40px;border-radius:13px;font-size:18px}
  .ofm_updateprompt_title{font-size:18px}
  .ofm_updateprompt_versions{gap:8px;padding:0 16px 13px}
  .ofm_updateprompt_version{flex-direction:column;align-items:flex-start;gap:3px;padding:9px 10px}
  .ofm_updateprompt_body{padding:0 16px 14px}
  .ofm_updateprompt_notes{max-height:min(38dvh,280px);padding:12px 13px}
  .ofm_updateprompt_status{padding:0 16px 12px}
  .ofm_updateprompt_foot{padding:12px 16px 15px}
  .ofm_updateprompt_scope{flex-basis:100%}
  .ofm_updateprompt_actions{width:100%;flex-direction:column-reverse;align-items:stretch}
  .ofm_updateprompt_actions .ofm_btn{width:100%}
}
@media (prefers-reduced-motion:reduce){
  .ofm_scrim[data-ofm-update-prompt="true"],
  .ofm_updateprompt,
  .ofm_updateprompt *,
  .ofm_updateprompt *::before,
  .ofm_updateprompt *::after{animation:none!important;transition:none!important}
}
html[data-ofm-quality="low"] .ofm_updateprompt,
html[data-ofm-quality="low"] .ofm_updateprompt *,
html[data-ofm-quality="low"] .ofm_updateprompt *::before,
html[data-ofm-quality="low"] .ofm_updateprompt *::after{animation:none!important;transition:none!important;backdrop-filter:none!important;filter:none!important}
@media (max-width:720px){.ofm_sec_hint{margin-left:0;width:100%}.ofm_pills{margin-left:0;width:100%}}
/* ══ 北辰 API 赞助横幅：免费模型页首屏入口，与桌面端保持独立 ═══════ */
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
/* ══ GitHub star 按钮 ══════════════════════════════════════════════════ */
.ofm_starbtn{position:relative;display:inline-flex;gap:7px;align-items:center;padding:7px 15px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);background:linear-gradient(140deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent),transparent 70%);color:var(--dsw-alias-state-business-primary);text-decoration:none;font-weight:650;font-size:12.5px;transition:transform .18s ease,box-shadow .22s ease,color .22s ease,background .22s ease;white-space:nowrap;overflow:hidden}
.ofm_starbtn svg{transition:transform .5s cubic-bezier(.34,1.56,.64,1)}
.ofm_starbtn:hover svg{transform:rotate(72deg) scale(1.12)}
.ofm_starbtn:hover{box-shadow:0 0 0 4px color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent),0 6px 16px color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,transparent)}
.ofm_starbtn:active svg{transform:rotate(72deg) scale(.94)}
.ofm_starbtn svg{width:14px;height:14px;fill:currentColor;transition:transform .3s cubic-bezier(.34,1.56,.64,1)}
.ofm_starbtn:hover{transform:translateY(-1px);box-shadow:0 8px 22px color-mix(in srgb,var(--dsw-alias-state-business-primary) 34%,transparent);background:linear-gradient(140deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 72%,#3ECFA0));color:#fff}
.ofm_starbtn:active{transform:scale(.97)}
.ofm_starbtn:hover svg{transform:rotate(-72deg) scale(1.12)}
.ofm_starbtn::after{content:"";position:absolute;top:0;bottom:0;width:38%;left:-45%;background:linear-gradient(100deg,transparent,rgb(255 255 255 / 34%),transparent);transform:skewX(-18deg);transition:left .55s ease}
.ofm_starbtn:hover::after{left:112%}
.ofm_starlink{display:inline-flex;align-items:center;gap:6px;text-decoration:none}
/* ══ 鱼缸（品牌装饰：玻璃缸 + 水位 + 波光 + 鱼群） ════════════════════ */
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
.ofm_fish{position:absolute;left:-34px;width:26px;height:13px;animation:ofmswim 12s linear infinite;filter:drop-shadow(0 1px 2px rgb(0 0 0 / 18%))}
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
/* ══ 三页外壳：极光底 · 毛玻璃导航 · 页过渡 ═════════════════════════════
   The aurora is a fixed layer *inside* our root: a flat shell background gives
   backdrop-filter nothing to sample, so every glass surface would read as a
   plain translucent box. It sits at z-index:-1 with isolation:isolate on the
   shell, which keeps it behind our content and above the app background without
   ever escaping into the shell's own stacking order. */
.ofm_shell{position:relative;display:flex;flex-direction:column;gap:18px;max-width:1120px;isolation:isolate}
.ofm_nav{position:sticky;top:6px;z-index:40;display:grid;grid-template-columns:1fr auto;align-items:center;gap:8px 12px;padding:10px 12px;border-radius:16px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 82%,transparent);background:transparent;backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:none}
.ofm_navbrand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:14px;letter-spacing:-.2px;white-space:nowrap}
.ofm_navmark{width:26px;height:26px;border-radius:9px;display:grid;place-items:center;flex:none;background:linear-gradient(145deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,#3ECFA0));box-shadow:0 4px 12px color-mix(in srgb,var(--dsw-alias-state-business-primary) 40%,transparent),inset 0 1px 0 rgb(255 255 255 / 22%)}
.ofm_navmark svg{width:16px;height:16px;fill:#fff}
.ofm_tabs{position:relative;grid-column:1 / -1;display:flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:13px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 80%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 62%,transparent);box-shadow:inset 0 1px 2px rgb(0 0 0 / 4%)}
.ofm_effect{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-size:10px;font-weight:650;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.ofm_policy{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px}
.ofm_lane{display:grid;grid-template-columns:minmax(100px,1fr) auto auto;align-items:center;gap:6px;padding:7px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.ofm_lane[data-hidden="true"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 48%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 7%,var(--dsw-alias-bg-layer-1))}
.ofm_lane[data-selected="true"]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary) 48%,transparent)}
.ofm_lanename{display:flex;align-items:center;gap:6px;min-width:0;font-size:11.5px;font-weight:650}
.ofm_lanecount{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);font-weight:600}
.ofm_laneactions{display:flex;gap:5px;grid-column:1/-1}
.ofm_tabglider{position:absolute;top:0;left:0;border-radius:10px;background:linear-gradient(150deg,color-mix(in srgb,var(--dsw-alias-bg-layer-3) 92%,transparent),color-mix(in srgb,var(--dsw-alias-bg-layer-2) 88%,transparent));box-shadow:0 3px 10px rgb(0 0 0 / 14%),inset 0 1px 0 rgb(255 255 255 / 9%);transition:transform .34s cubic-bezier(.22,.61,.36,1),width .34s cubic-bezier(.22,.61,.36,1),height .34s cubic-bezier(.22,.61,.36,1);pointer-events:none}
.ofm_tab{position:relative;z-index:1;font:inherit;font-size:12px;font-weight:600;padding:6px 13px;border-radius:10px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap;transition:color .2s ease}
.ofm_tab[data-on="true"]{color:var(--dsw-alias-label-primary)}
.ofm_tab:hover{color:var(--dsw-alias-label-primary)}
.ofm_tab .ofm_tabnum{font-variant-numeric:tabular-nums;font-weight:600;color:var(--dsw-alias-label-tertiary);margin-left:6px;font-size:11px}
/* The star belongs beside the brand: grid auto-placement would push it below
   the tabs row (they come first in the DOM) and stretch it across the row. */
.ofm_nav .ofm_starbtn{grid-column:2;grid-row:1;justify-self:end}
.ofm_page{display:flex;flex-direction:column;gap:20px;animation:ofmpagein .4s cubic-bezier(.16,1,.3,1)}
@keyframes ofmpagein{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
/* 表面使用主题底色和叠层，不采样下方滚动内容。 */
.ofm_glass{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 68%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 78%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 6%),0 12px 34px rgb(0 0 0 / 9%)}
.ofm_root .ofm_hero,.ofm_root .ofm_panel,.ofm_root .ofm_ann,.ofm_root .ofm_modal{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 70%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:inset 0 1px 0 rgb(255 255 255 / 7%),0 14px 40px rgb(0 0 0 / 10%)}
/* ══ 鱼缸加大版（页头） ════════════════════════════════════════════════ */
.ofm_tankrow{display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.ofm_tankside{flex:1;min-width:236px;display:flex;flex-direction:column;gap:11px;justify-content:center}
.ofm_tank.xl{width:264px;height:148px;border-radius:20px;box-shadow:inset 0 0 0 1px rgb(255 255 255 / 12%),0 16px 40px rgb(0 0 0 / 14%)}
.ofm_tank.xl .ofm_tankglass{border-radius:20px}
/* ══ 渠道接入页 ════════════════════════════════════════════════════════ */
.ofm_chanwrap{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px}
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
.ofm_chanmeta{display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.ofm_chanmeta b{color:var(--dsw-alias-label-secondary);font-weight:650;font-variant-numeric:tabular-nums}
.ofm_creditsummary{display:inline-flex;align-items:center;gap:6px 8px;flex-wrap:wrap;min-width:0}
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
.ofm_foldtoggle svg{transition:transform .3s cubic-bezier(.32,.72,0,1)}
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
.ofm_chan.compact,.ofm_provider{min-width:0;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);box-shadow:none;display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}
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
.ofm_provider .ofm_cardhead{flex-wrap:wrap;gap:8px}
.ofm_provider .ofm_cardname{font-size:14px;letter-spacing:0;white-space:normal;overflow-wrap:anywhere}
.ofm_provider .ofm_starlink{color:var(--dsw-alias-state-business-primary);font-size:11px;text-decoration:none}
.ofm_provider .ofm_starlink:hover{text-decoration:underline}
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
/* ══ 骨架屏 ════════════════════════════════════════════════════════════ */
.ofm_skel{position:relative;overflow:hidden;border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 60%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 60%,transparent);min-height:96px;animation:ofmpulse 1.8s ease-in-out infinite}
.ofm_skel::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(100deg,transparent 30%,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent) 50%,transparent 70%);transform:translateX(-100%);animation:ofm-skel-shine 1.8s ease-in-out infinite}
@keyframes ofm-skel-shine{0%{transform:translateX(-100%)}60%,100%{transform:translateX(100%)}}
.ofm_skel::after{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent,rgb(255 255 255 / 8%) 42%,transparent 74%);animation:ofmshine 1.5s ease-in-out infinite}
@keyframes ofmshine{from{transform:translateX(-100%)}to{transform:translateX(100%)}}
@keyframes ofmpulse{0%,100%{opacity:1}50%{opacity:.55}}
/* ══ 登录引导 ══════════════════════════════════════════════════════════ */
.ofm_loginbody{display:flex;flex-direction:column;gap:14px}
.ofm_loginstep{display:flex;gap:11px;align-items:flex-start;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.ofm_loginstep b{flex:none;width:21px;height:21px;border-radius:50%;display:grid;place-items:center;font-size:11px;font-weight:650;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);color:var(--dsw-alias-state-business-primary)}
.ofm_scanline{animation:ofmscan 2.2s ease-in-out infinite}
@keyframes ofmscan{0%,100%{opacity:.35}50%{opacity:.85}}
/* ══ 数据看板 KPI ══════════════════════════════════════════════════════ */
.ofm_kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.ofm_kpi{display:flex;flex-direction:column;gap:6px;padding:15px 17px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 78%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 1px 2px rgb(0 0 0 / 5%);transition:transform .22s cubic-bezier(.32,.72,0,1),box-shadow .24s ease,border-color .2s ease}
.ofm_kpi:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,var(--dsw-alias-border-l2));box-shadow:inset 0 1px 0 rgb(255 255 255 / 8%),0 16px 36px rgb(0 0 0 / 13%)}
.ofm_kpilabel{font-size:11px;font-weight:560;letter-spacing:.4px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary)}
.ofm_kpivalue{font-size:25px;font-weight:760;letter-spacing:-.7px;line-height:1.15;font-variant-numeric:tabular-nums;background:linear-gradient(120deg,var(--dsw-alias-label-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-label-primary)));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.ofm_kpi:hover .ofm_kpivalue{transform:translateY(-1px);transition:transform .3s cubic-bezier(.34,1.56,.64,1)}
.ofm_kpivalue{transition:transform .3s cubic-bezier(.34,1.56,.64,1);display:inline-block}
.ofm_kpisub{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ofm_kpi.warn .ofm_kpivalue{-webkit-text-fill-color:var(--dsw-alias-state-warning-primary,#f0a441);background:none}
.ofm_logfailed td{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 5%,transparent)}
/* ══ 真实图标与积分展示 ════════════════════════════════════════════════ */
.ofm_navmark img,.ofm_chanlogo img{width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block}
.ofm_chanlogo{padding:0;overflow:hidden}
.ofm_credittotal b{color:var(--dsw-alias-state-success-primary);font-variant-numeric:tabular-nums}
.ofm_creditbadge{display:inline-flex;align-items:center;gap:5px;font-size:10.5px;font-weight:600;padding:2px 9px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 9%,transparent);color:var(--dsw-alias-state-warning-primary,#f0a441);white-space:nowrap}
.ofm_creditbadge.strong{max-width:100%;white-space:normal;overflow-wrap:anywhere;color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,transparent)}
/* ══ 账号池状态 ════════════════════════════════════════════════════════ */
.ofm_pooltop{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.ofm_poolbadge{display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);font-size:12.5px;font-weight:650;white-space:nowrap}
.ofm_pooldot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
.ofm_poolbadge.ok{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent)}
.ofm_poolbadge.ok .ofm_pooldot{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 18%,transparent)}
.ofm_poolbadge.busy{color:var(--dsw-alias-state-warning-primary,#f0a441);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0a441) 40%,transparent)}
.ofm_poolbadge.busy .ofm_pooldot{background:var(--dsw-alias-state-warning-primary,#f0a441);animation:ofmpulse 1.4s ease-in-out infinite}
.ofm_poolbadge.over{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent)}
.ofm_poolbadge.over .ofm_pooldot{background:var(--dsw-alias-state-error-primary);animation:ofmpulse .8s ease-in-out infinite}
.ofm_poolstats{display:flex;gap:22px;flex-wrap:wrap}
.ofm_poolstats .ofm_stat b{font-size:19px}
.ofm_poolstats .ofm_stat.hot b{color:var(--dsw-alias-state-error-primary)}
.ofm_poolmeta{display:flex;gap:8px 18px;align-items:baseline;flex-wrap:wrap;justify-content:space-between}
@media (max-width:760px){.ofm_tank.xl{width:100%;max-width:340px}.ofm_tab{flex:1 1 auto;text-align:center}}
/* ══ 动效降级：用户系统开启"减少动态效果"时全部收敛 ═══════════════════ */
/* —— 交互锚点增强：激活态 / 状态色 / 加载态（additive，不改既有规则） —— */
/* tab：激活项在滑块底衬之上再补一道品牌下划线，选中更明确 */
.ofm_tab[aria-selected="true"]{color:var(--dsw-alias-label-primary)}
.ofm_tab[aria-selected="true"]::after{content:"";position:absolute;left:12px;right:12px;bottom:3px;height:2px;border-radius:2px;background:var(--dsw-alias-state-business-primary);opacity:.85;transition:opacity .18s cubic-bezier(.32,.72,0,1)}
/* 渠道卡：随接入状态着色顶部 hairline 与外发光（已接入=品牌色、关闭=灰、待接入=琥珀弱化） */
.ofm_chan[data-state="on"]::before{background:linear-gradient(90deg,var(--chan-accent,var(--dsw-alias-state-business-primary)),color-mix(in srgb,var(--chan-accent,var(--dsw-alias-state-business-primary)) 30%,transparent));opacity:1}
.ofm_chan[data-state="on"]{border-color:color-mix(in srgb,var(--chan-accent,var(--dsw-alias-state-business-primary)) 34%,var(--dsw-alias-border-l2))}
.ofm_chan[data-state="idle"]::before{background:linear-gradient(90deg,var(--dsw-alias-state-warning-primary,#f0a441),transparent);opacity:.6}
.ofm_chan[data-state="off"]::before{background:linear-gradient(90deg,var(--dsw-alias-label-tertiary),transparent);opacity:.5}
/* 按钮：忙碌时保留文字，左侧内边距里放一个小转圈，按钮宽度不变。
   转圈用 ::before：::after 属于扫光条，会被下面几条规则清空或强制改宽。 */
.ofm_btn[aria-busy="true"]{position:relative;pointer-events:none}
.ofm_btn[aria-busy="true"]::before{content:"";position:absolute;left:3px;top:50%;width:9px;height:9px;margin-top:-4.5px;box-sizing:border-box;border-radius:50%;border:1.5px solid currentColor;border-right-color:transparent;animation:ofm-btn-spin .8s linear infinite}
@keyframes ofm-btn-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ofm_root *,.ofm_root *::before,.ofm_root *::after{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important}}
/* ═══ 精密仪器精修层（世界观：原厂仪器手感）：颜色听宿主，质感在阻尼。曲线 --ease-instrument 冲得快落得稳，--ease-settle 极轻过冲。退场比进场快。 ═══ */
.ofm_glass{transition:border-color .22s var(--ease-instrument),box-shadow .26s var(--ease-instrument),transform .22s var(--ease-instrument),background .22s var(--ease-instrument)}
.ofm_glass:hover{border-color:color-mix(in srgb,var(--dsw-alias-border-l2) 92%,var(--dsw-alias-state-business-primary));box-shadow:0 1px 2px rgb(0 0 0 / 5%),0 10px 28px -14px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}
.ofm_kpi{transition:border-color .22s var(--ease-instrument),transform .22s var(--ease-instrument),box-shadow .26s var(--ease-instrument)}
.ofm_kpi:hover{transform:translateY(-1px)}
.ofm_kpivalue{transition:transform .3s var(--ease-settle),color .2s var(--ease-instrument);display:inline-block}
.ofm_kpi:hover .ofm_kpivalue{transform:translateY(-1px) scale(1.015);color:var(--dsw-alias-label-primary)}
.ofm_table tbody tr{transition:background .14s var(--ease-instrument)}
.ofm_seg button,.ofm_chip{transition:background .2s var(--ease-instrument),color .2s var(--ease-instrument),border-color .2s var(--ease-instrument),box-shadow .22s var(--ease-settle)}
.ofm_prog i{transition:width .5s var(--ease-instrument)}
.ofm_minibtn{transition:transform .14s var(--ease-instrument),border-color .18s var(--ease-instrument),color .18s var(--ease-instrument),background .18s var(--ease-instrument)}
.ofm_minibtn:active:not(:disabled){transform:scale(.98);transition-duration:.09s}
.ofm_root input,.ofm_root select,.ofm_root textarea{transition:border-color .18s var(--ease-instrument),box-shadow .2s var(--ease-instrument),background .18s var(--ease-instrument)}
@media (prefers-reduced-motion:reduce){.ofm_glass,.ofm_kpi,.ofm_kpivalue,.ofm_minibtn,.ofm_prog i{transition:none!important}.ofm_kpi:hover,.ofm_kpi:hover .ofm_kpivalue{transform:none}}

/* ==== V5 INSTRUMENT START ==== */
/* 精密仪器·样板间覆盖层：1px细边+内高光，无外投影；颜色全部听宿主 var(--dsw-alias-*)。
   夜(暗)高光更刃、纹理更显；昼(亮)高光收敛、纹理近乎哑。reduced-motion 去位移留状态。 */

/* ── ① 面板卡片 .ofm_panel / .ofm_card ─────────────────────────── */
/* 双基底：拉丝细纹(repeating-linear-gradient)垫底，实体色覆盖在上，从边缘隐约透出拉丝感 */
.ofm_root .ofm_panel{
  background:
    repeating-linear-gradient(115deg, rgb(255 255 255 / 4.5%) 0 1px, transparent 1px 2.5px) padding-box,
    color-mix(in srgb, var(--dsw-alias-bg-layer-2) 86%, transparent) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%), inset 0 -14px 28px -18px rgb(0 0 0 / 16%) !important;
  transition: border-color .22s var(--ease-instrument), box-shadow .26s var(--ease-instrument), transform .22s var(--ease-instrument) !important;
}
.ofm_root .ofm_card{
  background:
    repeating-linear-gradient(115deg, rgb(255 255 255 / 4.5%) 0 1px, transparent 1px 2.5px) padding-box,
    color-mix(in srgb, var(--dsw-alias-bg-layer-3) 84%, transparent) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%), inset 0 -12px 24px -16px rgb(0 0 0 / 14%) !important;
  transition: transform .22s var(--ease-instrument), box-shadow .26s var(--ease-instrument), border-color .2s var(--ease-instrument) !important;
}
/* hover：kinetic tension —— 位移压浅(-1px)，去掉外投影，靠边色提亮+高光增强传递"浮起" */
.ofm_root .ofm_card:hover{
  transform: translateY(-1px) !important;
  border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 40%, var(--dsw-alias-border-l2)) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 11%), inset 0 -12px 24px -16px rgb(0 0 0 / 10%) !important;
}

/* ── ② 按钮 .ofm_btn ─────────────────────────── */
/* kinetic tension：外壳 active 陷落(scale .985)，内部 ::after 扫光条反向滑过形成"外陷内顶" */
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
/* hover：扫光滑过（exit slower than press）；去掉原外投影，仅留顶部高光 */
.ofm_root .ofm_btn:hover:not(:disabled){
  transform: translateY(-1px) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%) !important;
}
.ofm_root .ofm_btn:hover:not(:disabled)::after{
  left: 118% !important;
}
/* active：快速陷落(.09s) + 内阴影加深=物理按压；松开靠 --ease-settle 回弹 */
.ofm_root .ofm_btn:active:not(:disabled){
  transform: scale(.985) !important;
  transition-duration: .09s !important;
  box-shadow: inset 0 2px 5px rgb(0 0 0 / 14%), inset 0 1px 0 rgb(255 255 255 / 3%) !important;
}
/* primary 按钮保留主色渐变，仅把外投影换成更克制的内高光+轻凹槽 */
.ofm_root .ofm_btn.primary{
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 22%), inset 0 -10px 18px -12px rgb(0 0 0 / 24%) !important;
}
.ofm_root .ofm_btn.primary:hover:not(:disabled){
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%), inset 0 -10px 18px -12px rgb(0 0 0 / 18%) !important;
}

/* ── ③ 表格行 hover .ofm_table tbody tr ─────────────────────────── */
/* 行首 2px 主色竖条用 transform:scaleY 展开(不触发布局)；exit(.12s) 比 entrance(.16s) 快 */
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
/* 数字列表针走格感：tabular-nums + pl5-tick 机械顿挫(steps) */
.ofm_root .ofm_table td{
  font-variant-numeric: tabular-nums !important;
}
/* 表针走格：离散百分比快照模拟 steps 顿挫——同值连帧=停格，瞬间跳格=机械感；@keyframes 里用不了 steps() 函数，用帧堆出来 */
@keyframes pl5-tick{
  0%,24%{ transform: translateY(0); }
  25%,54%{ transform: translateY(-1.5px); }
  55%,79%{ transform: translateY(-.75px); }
  80%,100%{ transform: translateY(0); }
}

/* ── 昼(not-dark)收敛：高光更哑、拉丝更隐、回弹更小 ─────────────── */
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
  .ofm_root .ofm_panel{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 45%), inset 0 -14px 28px -18px rgb(0 0 0 / 7%) !important;
  }
  .ofm_root .ofm_card{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 50%), inset 0 -12px 24px -16px rgb(0 0 0 / 6%) !important;
  }
  .ofm_root .ofm_card:hover{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 60%), inset 0 -12px 24px -16px rgb(0 0 0 / 5%) !important;
  }
  .ofm_root .ofm_btn{
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 50%) !important;
  }
  .ofm_root .ofm_btn:hover:not(:disabled){
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 62%) !important;
  }
}

/* ── reduced-motion 降级：去位移/回弹/扫光/顿挫，保留颜色与不透明度反馈 ── */
@media (prefers-reduced-motion: reduce){
  /* 统一过渡降级：所有交互件只留颜色/不透明度反馈，去位移 */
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
  /* 去位移/回弹/陷落 */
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
  /* 开关捏扁还原 */
  .ofm_root .ofm_switch:active i::after{
    width: 14px !important;
  }
  /* 扫光条砍掉 */
  .ofm_root .ofm_btn::after,
  .ofm_root .ofm_starbtn::after{
    content: none !important;
  }
  /* 呼吸灯停跳，但保留颜色状态 */
  .ofm_root .ofm_dot.ok{
    animation: none !important;
    opacity: 1 !important;
  }
  /* 表针走格动画停走，但保留数字本身 */
  .ofm_root .ofm_kpi:hover .ofm_kpivalue,
  .ofm_root .ofm_stat:hover b{
    animation: none !important;
  }
}

/* ── ④ 输入框 .ofm_input：仪器凹槽手感 ─────────────────────────── */
/* 常态凹槽(inset 顶高光+底内阴影)；focus 时凹槽不动，只换边色+外发光，像仪器被点亮 */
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

/* ── ⑤ 开关 .ofm_switch：spring 滑块阻尼 ─────────────────────────── */
/* 滑块用 --ease-settle 带回弹；按下时滑块变宽=被"捏扁"，松开回弹归位 */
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

/* ── ⑥ 徽章/药丸/标签 .ofm_badge/.ofm_pill/.ofm_tag/.ofm_chantag/.ofm_chip ── */
/* 统一加顶部发丝高光；状态色只用 color-mix 调透明度，不换色相 */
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
/* 状态点呼吸灯保留，但改成 pl5- 前缀、机械顿挫更明显的两拍节奏 */
@keyframes pl5-dot-breathe{
  0%,100%{ opacity:1; }
  50%{ opacity:.45; }
}
.ofm_root .ofm_dot.ok{
  animation: pl5-dot-breathe 2.4s cubic-bezier(.4,0,.6,1) infinite !important;
}
/* 分段控件选中块：加顶部高光，按下时微微陷落 */
.ofm_root .ofm_seg button[aria-pressed="true"]{
  box-shadow: 0 1px 3px rgb(0 0 0 / 10%), inset 0 1px 0 rgb(255 255 255 / 8%) !important;
  transition: color .18s var(--ease-instrument), background .18s var(--ease-instrument), box-shadow .2s var(--ease-settle) !important;
}
.ofm_root .ofm_seg button:active:not([aria-pressed="true"]){
  transform: scale(.97) !important;
}

/* ── ⑦ 原生件接管：滚动条 / selection / caret / 聚焦环 ─────────────── */
/* 滚动条：仪器滑轨——thumb 加顶部高光与底部凹槽，hover 时轻微增亮 */
.ofm_root ::-webkit-scrollbar-thumb{
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 30%, transparent) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%), inset 0 -1px 0 rgb(0 0 0 / 10%) !important;
  transition: background .2s var(--ease-instrument) !important;
}
.ofm_root ::-webkit-scrollbar-thumb:hover{
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 48%, transparent) !important;
}
/* 文本选择：主色薄涂，昼模式再淡一点避免刺眼 */
.ofm_root ::selection{
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent) !important;
}
/* 光标：跟随主色 */
.ofm_root input, .ofm_root textarea{
  caret-color: var(--dsw-alias-state-business-primary) !important;
}
/* 聚焦环：仪器刻度环——细环+外晕，用 --ease-instrument 淡入 */
.ofm_root :focus-visible{
  outline: 2px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 72%, transparent) !important;
  outline-offset: 2px !important;
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent) !important;
  transition: box-shadow .18s var(--ease-instrument), outline-color .18s var(--ease-instrument) !important;
}

/* ── ⑧【师傅批改①】拉丝纹理增强：金属感要真的能摸到 ─────────────── */
/* 夜模式 3% → 4.5%，昼模式 1.5% → 2.8%，纹理间隔收紧让拉丝更密 */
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

/* ── ⑧【师傅批改②】昼模式高光压暗：45-62% → 30-38%，更克制 ─────────── */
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

/* ── ⑧【师傅批改③】表格竖条语言统一：所有表格行 hover 都带主色竖条 ── */
/* .ofm_newsbody table 是内容型表格，保持朴素；仅给数据表 .ofm_table 统一竖条。
   同时把 .ofm_kvc / .ofm_stat 等"类表格"卡片也纳入 hover 微提亮，保持语言一致 */
.ofm_root .ofm_stat,
.ofm_root .ofm_kvc{
  transition: border-color .2s var(--ease-instrument), box-shadow .22s var(--ease-instrument), transform .2s var(--ease-settle) !important;
}
.ofm_root .ofm_stat:hover,
.ofm_root .ofm_kvc:hover{
  border-color: color-mix(in srgb, var(--dsw-alias-label-primary) 30%, var(--dsw-alias-border-l1)) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%) !important;
  transform: translateY(-1px) !important;
}

/* ── ⑩【返工·收编租界】星按钮/导航标/渠道标 全部听宿主变量 ─────────────── */
/* L1130 .ofm_starbtn:hover 混 #3ECFA0、L1181 .ofm_navmark 混 #3ECFA0 —— 统一改混 label-primary，零品牌色 */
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
/* 扫光条改走 --ease-instrument，与 .ofm_btn 同语言 */
.ofm_root .ofm_starbtn::after{
  transition: left .5s var(--ease-instrument) !important;
}
/* 导航标：去掉 #3ECFA0 混色，改混 label-primary；外投影换成内高光+轻凹槽 */
.ofm_root .ofm_navmark{
  background: linear-gradient(145deg, var(--dsw-alias-state-business-primary), color-mix(in srgb, var(--dsw-alias-state-business-primary) 58%, var(--dsw-alias-label-primary))) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%), inset 0 -6px 12px -8px rgb(0 0 0 / 20%) !important;
}
.ofm_root .ofm_navmark svg{
  fill: var(--dsw-alias-label-on-accent, #fff) !important;
}
/* 渠道标：--chan-accent 兜底本来就是宿主变量，收编写死的 #fff / #101828，外投影换内高光 */
.ofm_root .ofm_chanlogo{
  color: var(--dsw-alias-label-on-accent, #fff) !important;
  background: linear-gradient(150deg, var(--chan-accent, var(--dsw-alias-state-business-primary)), color-mix(in srgb, var(--chan-accent, var(--dsw-alias-state-business-primary)) 52%, var(--dsw-alias-bg-layer-3))) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 24%), inset 0 -8px 14px -10px rgb(0 0 0 / 22%) !important;
  transition: transform .3s var(--ease-settle) !important;
}
.ofm_root .ofm_chan:hover .ofm_chanlogo{
  transform: scale(1.05) rotate(-2deg) !important;
}

/* ── ⑩【返工·收编 SEASON 落地件】色板/选中 chip/渠道卡顶条 ─────────────── */
/* SEASON 数组在 JS(L1663) 里、靠内联 style 注入，CSS 改不了值；
   收编它落地的元素，让质感听宿主：色板加高光、chip 选中不再花、渠道卡顶条收敛 */
.ofm_root .ofm_swatch{
  border-radius: 3px !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 30%), inset 0 -1px 0 rgb(0 0 0 / 16%) !important;
}
/* chip 选中态：JS 注入彩色背景，这里压回宿主语言——主色薄涂+主色边，去掉杂色 */
.ofm_root .ofm_chip[aria-pressed="true"]{
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent) !important;
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent) !important;
  color: var(--dsw-alias-state-business-primary) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%) !important;
}
/* 渠道卡顶条(::before 用 --chan-accent)：收敛高度与发光，听宿主凹槽语言 */
.ofm_root .ofm_chan::before{
  height: 2px !important;
  box-shadow: 0 1px 0 rgb(255 255 255 / 6%) !important;
}
.ofm_root .ofm_chan[data-state="on"]{
  border-color: color-mix(in srgb, var(--chan-accent, var(--dsw-alias-state-business-primary)) 30%, var(--dsw-alias-border-l2)) !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%) !important;
}

/* ── ⑩【返工·接上 pl5-tick】KPI/统计数字获得表针走格感 ─────────────── */
/* 挂到 KPI 大数字与统计卡数字：hover 时数字以机械顿挫走一格，模拟仪表指针跳动 */
.ofm_root .ofm_kpivalue,
.ofm_root .ofm_stat b{
  display: inline-block !important;
}
.ofm_root .ofm_kpi:hover .ofm_kpivalue,
.ofm_root .ofm_stat:hover b{
  animation: pl5-tick .34s var(--ease-instrument) 1 !important;
}
/* ==== V5 INSTRUMENT END ==== */
/* ── 聚合渠道 / 省 Token / 路由：新页面的表面 ─────────────────────────────
   动效一律走 150–250ms 的短过渡，不弹跳；reduced-motion 下由文件末尾的
   媒体查询整体关掉。ofm_rise 用 backwards 而不是 both：动画结束后元素回到
   样式表里的 transform，卡片的 hover 抬升才不会被动画的终态钉死。 */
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

/* ── 推荐项目页：两张「去点 Star」的卡片 ─────────────────────────────────
   这一页只有一件事要促成——点开仓库、点下 Star。所以卡片比常规模型卡大一档，
   入场逐张错峰（--i 由调用方给），悬停抬升；主 CTA 是渐变星按钮，带一圈呼吸
   光环与悬停扫光；数字用 count-up 落地。全部只动 transform/opacity/颜色。
   动效降级：文件末尾的 reduced-motion 块统一关掉位移与动画。 */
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
 backdrop-filter:none!important;-webkit-backdrop-filter:none!important;filter:none!important;
 animation:none!important;transition:none!important;will-change:auto!important;
}
.ofm_root[data-ofm-effects="off"] :not(.ofm_tank):not(.ofm_tank *)::before,
.ofm_root[data-ofm-effects="off"] :not(.ofm_tank):not(.ofm_tank *)::after{
 animation:none!important;transition:none!important;filter:none!important;
}
.ofm_root[data-ofm-effects="off"] :is(.ofm_panel,.ofm_hero,.ofm_glass){background:var(--dsw-alias-bg-layer-2)!important}
.ofm_root[data-ofm-effects="off"] .ofm_nav{background:transparent!important}
.ofm_root[data-ofm-effects="off"] :is(.ofm_recoglow,.ofm_recostarring){display:none!important}
.ofm_root[data-ofm-effects="off"] :not(.ofm_tank):not(.ofm_tank *):is(:hover,:active){transform:none!important}
.ofm_root[data-ofm-effects="off"] :is(.ofm_btn,.ofm_starbtn)::after{content:none!important}
/* 关掉装饰不等于关掉操作反馈：变色、按压、开关、导航滑块和加载指示照常工作，
   统一 120–180ms、不回弹、不循环（加载除外）。系统减少动态效果或画质为 low 时不生效。 */
@media(prefers-reduced-motion:no-preference){
 :root:not([data-ofm-quality="low"]) .ofm_root[data-ofm-effects="off"] :is(button,a,input,select,textarea,summary):not(.ofm_tank *){
  transition:color .12s ease-out,background-color .12s ease-out,border-color .12s ease-out,box-shadow .12s ease-out,opacity .12s ease-out,transform .12s ease-out!important;
 }
 :root:not([data-ofm-quality="low"]) .ofm_root[data-ofm-effects="off"] :is(.ofm_btn,.ofm_minibtn,.ofm_engineicon,.ofm_navbrand,.ofm_navgroup,.ofm_tab,.ofm_cmdbtn):not(:disabled):not(.ofm_tank *):active{transform:scale(.97)!important}
 :root:not([data-ofm-quality="low"]) .ofm_root[data-ofm-effects="off"] .ofm_switch i:not(.ofm_tank *),
 :root:not([data-ofm-quality="low"]) .ofm_root[data-ofm-effects="off"] .ofm_switch i:not(.ofm_tank *)::after{
  transition:transform .16s ease-out,background-color .16s ease-out,border-color .16s ease-out!important;
 }
 :root:not([data-ofm-quality="low"]) .ofm_root[data-ofm-effects="off"] :is(.ofm_groupglider,.ofm_tabglider):not(.ofm_tank *){
  transition:transform .18s ease-out,width .18s ease-out,height .18s ease-out,opacity .12s ease-out!important;
 }
 :root:not([data-ofm-quality="low"]) .ofm_root[data-ofm-effects="off"] .ofm_nav .ofm_tabs:not(.ofm_tank *){
  transition:opacity .14s ease-out,transform .16s ease-out!important;
 }
 :root:not([data-ofm-quality="low"]) .ofm_root[data-ofm-effects="off"] :is(.ofm_btn[aria-busy="true"],.ofm_enginestarting):not(.ofm_tank *)::before{
  animation:ofm-btn-spin .8s linear infinite!important;
 }
}
.ofm_tank[data-ofm-motion="off"] *{animation-play-state:paused!important}
.ofm_root[data-ofm-active="false"] *,
.ofm_root[data-ofm-active="false"] *::before,
.ofm_root[data-ofm-active="false"] *::after{animation-play-state:paused!important}
@media(prefers-reduced-motion:reduce){
 .ofm_root *,.ofm_root *::before,.ofm_root *::after{animation:none!important;transition:none!important}
}

/* Preserve the upstream horizontal navigation within narrow settings panes. */
.ofm_root.ofm_shell{width:100%;min-width:0;letter-spacing:0}
.ofm_shell .ofm_navbrand{min-width:0;white-space:normal;letter-spacing:0}
.ofm_shell .ofm_tabs{min-width:0}
.ofm_shell .ofm_tab{letter-spacing:0}
.ofm_workspace{min-width:0;max-width:100%;overflow-wrap:anywhere}
.ofm_studio_frame{display:block;width:100%;height:clamp(460px,74vh,1080px);border:1px solid var(--dsw-alias-border-l2);border-radius:16px;box-sizing:border-box;background:var(--dsw-alias-bg-layer-2)}
.ofm_provider_discovery{min-width:0;gap:12px}
.ofm_provider_discovery>.ofm_directoryactions{justify-content:flex-start}
.ofm_directory_status{font-size:12px;line-height:1.6;margin:0;padding:9px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border-inline-start:3px solid var(--dsw-alias-state-warning-primary,#f0a441);overflow-wrap:anywhere}
.ofm_directory_status[data-status=verified],.ofm_directory_status[data-status=checking]{border-color:var(--ofm-accent)}
.ofm_provider_discovery>.ofm_input{width:100%;box-sizing:border-box;min-width:0}
.ofm_provider_discovery_card{min-width:0;transition:border-color .16s ease,background-color .16s ease}
.ofm_provider_discovery_card:focus-within{border-color:var(--ofm-accent)}
.ofm_provider_model_facts{display:flex;flex-wrap:wrap;gap:5px}
.ofm_provider_models summary{cursor:pointer;font-size:13px;font-weight:600;padding:4px 0}
.ofm_provider_discovery_card .ofm_tagpill{white-space:normal;overflow-wrap:anywhere;flex-shrink:1}
@media(prefers-reduced-motion:reduce){.ofm_provider_discovery_card{transition:none}}
.ofm_workspace>.ofm_page{min-width:0;width:100%}
.ofm_modelworkspace{min-width:0;gap:12px}
.ofm_workspacetabs{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ofm_workspacetab{position:relative;font:inherit;font-size:12px;font-weight:600;letter-spacing:0;cursor:pointer;padding:8px 14px;border:1px solid transparent;border-radius:8px;color:var(--dsw-alias-label-secondary);background:transparent;transition:color .18s ease,background-color .18s ease,border-color .18s ease}
.ofm_workspacetab::after{content:"";position:absolute;left:14px;right:14px;bottom:-9px;height:2px;border-radius:2px 2px 0 0;background:var(--dsw-alias-state-business-primary);transform:scaleX(0);transform-origin:center;transition:transform .24s cubic-bezier(.3,.7,.3,1)}
.ofm_workspacetab:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.ofm_workspacetab[aria-selected="true"]{background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.ofm_workspacetab[aria-selected="true"]::after{transform:scaleX(1)}
.ofm_workspacetab:focus-visible,.ofm_tab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.ofm_workspaceview{min-width:0}
.ofm_workspaceview[hidden]{display:none}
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
.ofm_engineframe{display:block;width:100%;height:min(65dvh,clamp(420px,calc(100dvh - 340px),900px));border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color-scheme:normal}
.ofm_engineempty{display:flex;flex-direction:column;align-items:flex-start;gap:14px;padding:var(--ofm-s5) var(--ofm-s4);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--ofm-r-l);background:var(--dsw-alias-bg-layer-2);box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%)}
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
.ofm_optionalprogress{display:flex;flex-direction:column;gap:7px;font-size:12px}
.ofm_optionalprogress progress{width:100%;height:9px;accent-color:var(--dsw-alias-state-business-primary)}
.ofm_engineoverlay .ofm_optionalbody{flex:1;min-height:0;overflow:auto;padding:1px}
.ofm_engineoverlay .ofm_optionalbody .ofm_engineframe{flex:none;height:70dvh;min-height:300px}
.ofm_directory>*{animation:ofmrisein .3s ease backwards}
.ofm_directory>*:nth-child(2){animation-delay:.03s}
.ofm_directory>*:nth-child(3){animation-delay:.06s}
.ofm_directory>*:nth-child(4){animation-delay:.09s}
.ofm_directory>*:nth-child(5){animation-delay:.12s}
.ofm_directory>*:nth-child(6){animation-delay:.15s}
.ofm_directory>*:nth-child(n+7){animation-delay:.18s}
.ofm_directory .ofm_chan.compact,.ofm_directory .ofm_provider{transition:border-color .18s ease,box-shadow .18s ease,transform .18s ease}
.ofm_directory .ofm_chan.compact:hover,.ofm_directory .ofm_provider:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,var(--dsw-alias-border-l2));box-shadow:0 4px 16px rgb(0 0 0 / 7%);transform:translateY(-1px)}
.ofm_subaccount{animation:ofmrisein .3s ease backwards}
.ofm_subaccount:nth-child(2){animation-delay:.04s}
.ofm_subaccount:nth-child(3){animation-delay:.08s}
.ofm_subaccount:nth-child(n+4){animation-delay:.12s}
.ofm_subwindow progress{transition:opacity .3s ease}
.ofm_shell .ofm_grid{grid-template-columns:repeat(auto-fill,minmax(min(252px,100%),1fr))}
.ofm_shell :is(input,textarea,select){max-width:100%}
@media(max-width:420px){
 .ofm_shell .ofm_nav{gap:8px;padding:8px}
}
/* ── 扩展市场卡片与详情抽屉（2.8.1 新增页签，其余样式全部复用既有令牌） ── */
.ofm_extcard{gap:10px;padding-left:17px}
.ofm_extcard::before{content:"";position:absolute;left:6px;top:13px;bottom:13px;width:3px;border-radius:999px;background:var(--dsw-alias-state-business-primary);opacity:.75;transition:opacity .2s var(--ease-instrument)}
.ofm_extcard.channel::before{background:linear-gradient(180deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent))}
.ofm_extcard.enhancement::before{background:linear-gradient(180deg,var(--dsw-alias-state-success-primary),color-mix(in srgb,var(--dsw-alias-state-success-primary) 30%,transparent))}
.ofm_extcard:hover::before{opacity:1}
.ofm_extgrid>.ofm_extcard{animation:ofmrisein .4s var(--ease-instrument) backwards;animation-delay:calc(var(--i,0)*45ms)}
/* 骨架与真实卡片同高同节奏：加载完成时网格不跳动 */
.ofm_extskel{position:relative;overflow:hidden;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 80%,transparent);min-height:172px;padding:16px 16px 14px 17px;display:flex;flex-direction:column;gap:9px;animation:ofmrisein .4s var(--ease-instrument) backwards;animation-delay:calc(var(--i,0)*45ms)}
.ofm_extskel::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(100deg,transparent 30%,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent) 50%,transparent 70%);transform:translateX(-100%);animation:ofm-skel-shine 1.8s ease-in-out infinite}
.ofm_extskel i{display:block;height:11px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 14%,transparent);animation:ofmpulse 1.8s ease-in-out infinite}
.ofm_extskel i:first-child{height:34px;width:34px !important;border-radius:10px}
.ofm_extdetail{width:min(560px,92vw)}
.ofm_extdetail:focus{outline:none}
.ofm_extcard .ofm_id{white-space:normal;text-overflow:clip;line-height:1.5}
/* 卡片头：字母头像 + 标题列；详情弹层头复用同一行排布（后声明覆盖弹层的纵向列） */
.ofm_exthead{display:flex;flex-direction:row;align-items:center;gap:10px;min-width:0}
.ofm_exttitle{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.ofm_extavatar{flex:none;width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:750;color:var(--dsw-alias-label-on-accent,#fff);background:linear-gradient(135deg,var(--dsw-alias-state-business-primary),color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,#000));box-shadow:inset 0 1px 0 rgb(255 255 255 / 22%),0 2px 6px color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent);transition:transform .2s var(--ease-instrument)}
.ofm_extavatar.enhancement{background:linear-gradient(135deg,var(--dsw-alias-state-success-primary),color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,#000));box-shadow:inset 0 1px 0 rgb(255 255 255 / 22%),0 2px 6px color-mix(in srgb,var(--dsw-alias-state-success-primary) 30%,transparent)}
.ofm_extcard:hover .ofm_extavatar{transform:scale(1.06)}
.ofm_extcard .ofm_cardhead{gap:6px}
/* 简介固定两行：等高网格里所有卡片的标签行落在同一水平线 */
.ofm_extblurb{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:0;height:2.9em;font-size:11.5px;line-height:1.45}
.ofm_extfoot{display:flex;gap:8px;align-items:center;padding-top:9px;margin-top:auto;border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 72%,transparent)}
.ofm_extfoot .ofm_btn+.ofm_btn,.ofm_extfoot .ofm_badge{margin-left:auto}
/* 工具行：搜索框内嵌 / 快捷键角标 */
.ofm_exttoolbar{flex-wrap:wrap}
.ofm_extsearch{position:relative;display:inline-flex;align-items:center}
.ofm_extsearch .ofm_input{padding-right:30px}
.ofm_kbd{position:absolute;right:9px;pointer-events:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;line-height:1;padding:3px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-1);box-shadow:inset 0 -1px 0 var(--dsw-alias-border-l1)}
/* 空态：与页面同语言的中性卡，不再是一圈虚线 */
.ofm_extempty{
  display:flex;flex-direction:column;align-items:center;gap:var(--ofm-s3);
  padding:var(--ofm-s6) var(--ofm-s4);
  border:1px solid var(--dsw-alias-border-l1);border-radius:var(--ofm-r-l);
  background:var(--dsw-alias-bg-layer-2);
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);
}
.ofm_extempty .ofm_note{margin:0;text-align:center;max-width:44ch}
.ofm_extorigins{display:flex;flex-wrap:wrap;gap:6px}
.ofm_extorigins code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;padding:3px 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 74%,transparent);color:var(--dsw-alias-label-secondary)}
.ofm_extdetail .ofm_anntitle{font-size:16.5px}
.ofm_extdetail .ofm_annsub{overflow-wrap:anywhere}
.ofm_extdetail .ofm_annfoot{flex-wrap:wrap;row-gap:8px}
.ofm_extdetail .ofm_annfoot .ofm_badge{margin-left:0}
/* 更新内容：详情弹层里的 newest-first 发布说明列表 */
.ofm_changelog{list-style:none;margin:2px 0 0;padding:0;display:flex;flex-direction:column;gap:5px}
.ofm_changelog li{font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);padding:6px 9px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 78%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent);overflow-wrap:anywhere}
.ofm_changelog li:first-child{color:var(--dsw-alias-label-primary)}
/* 封面横幅：负 margin 出血到卡片内缘（padding 上 12/右 13/左 17），加载失败由
   组件整块退场；详情弹层第一子元素自然贴顶，仅配内圆角 */
.ofm_extcover{position:relative;height:96px;flex:none;margin:-12px -13px 0 -17px;border-radius:12px 12px 0 0;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 55%,transparent);border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 82%,transparent)}
.ofm_extcover img{display:block;width:100%;height:100%;object-fit:cover}
.ofm_extdetail .ofm_extcover{height:150px;margin:0;border-radius:17px 17px 0 0;border-bottom:1px solid var(--dsw-alias-border-l2)}
.ofm_extdetail .ofm_annhead{position:relative}
/* 标签点选浏览 / 接管内置渠道徽标 / 分段控件计数（magpie 市场的分类手势） */
.ofm_tagbtn{cursor:pointer;font:inherit;transition:border-color .18s var(--ease-instrument),color .18s var(--ease-instrument),transform .18s var(--ease-instrument)}
.ofm_tagbtn:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 62%,transparent);color:var(--dsw-alias-state-business-primary);transform:translateY(-1px)}
.ofm_replacetag{flex:none;font-size:10px;font-weight:700;line-height:1;padding:2px 8px;border-radius:999px;white-space:nowrap;color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f2a65a) 80%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f2a65a) 22%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f2a65a) 52%,transparent)}
.ofm_segcount{margin-left:5px;font-size:9.5px;font-weight:650;color:var(--dsw-alias-label-tertiary);background:color-mix(in srgb,var(--dsw-alias-label-secondary) 10%,transparent);padding:1px 5px;border-radius:999px}
.ofm_seg button[aria-pressed="true"] .ofm_segcount{color:var(--dsw-alias-label-secondary)}
/* 2.10 增补：soak 说明行、索引来源徽标、最近操作行、模型货架、清单导入标签 */
.ofm_soakline{margin:2px 0 0;font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.ofm_extsource{flex:none;font-size:10.5px;line-height:1;padding:4px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 74%,transparent);white-space:nowrap}
.ofm_importlabel{display:inline-flex;align-items:center}
.ofm_audrows{display:flex;flex-direction:column;gap:4px}
.ofm_audrow{display:flex;align-items:baseline;gap:10px;font-size:12px;flex-wrap:wrap}
.ofm_audrow code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ofm_audat{flex:none;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.ofm_inlinehint{display:inline-flex;align-items:center;cursor:help}
.ofm_modelshelf{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ofm_modelchip{font-size:10.5px;line-height:1;padding:4px 9px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 82%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 62%,transparent);color:var(--dsw-alias-label-secondary);white-space:nowrap;max-width:210px;overflow:hidden;text-overflow:ellipsis}
/* 封面淡入：字节到位前不占住卡片顶部的视觉重量 */
.ofm_extcover img{opacity:0;transition:opacity .45s var(--ease-instrument)}
.ofm_extcover img.ofm_loaded{opacity:1}
/* ── 反馈与许愿 ──────────────────────────────────────────────────────────── */
/* 设备码：等宽大字号 + 字距，用户要照着念到另一个窗口里 */
.ofm_fbcode{display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.ofm_fbcodeval{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:26px;font-weight:700;letter-spacing:.16em;line-height:1.2;padding:10px 16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 70%,transparent);color:var(--dsw-alias-label-primary);user-select:all}
.ofm_community_card{appearance:none;display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;padding:14px 16px;font:inherit;text-align:left;cursor:pointer;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.ofm_community_card:hover{background:var(--dsw-alias-bg-layer-3)}
.ofm_community_card span:first-of-type{flex:1 1 160px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.ofm_root .ofm_community{flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;max-width:640px}
.ofm_community_info{display:flex;flex-direction:column;align-items:flex-start;gap:10px;flex:1 1 260px;min-width:0;overflow-wrap:anywhere}
.ofm_community_info strong{font-size:18px}
.ofm_community_info code{font-size:16px;user-select:all}
.ofm_community_info [role=status]{font-size:12px}
.ofm_community_info [role=status]:empty{display:none}
.ofm_community_info a.ofm_btn{text-decoration:none}
.ofm_root .ofm_community_info a.ofm_btn.primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);border-color:transparent}
.ofm_community_info a:not(.ofm_btn){color:var(--dsw-alias-state-business-primary);font-size:12px}
.ofm_community figure{margin:0 auto;text-align:center}
.ofm_community figure svg{display:block;border-radius:10px;margin-bottom:6px}
@media(max-width:560px){.ofm_community figure{display:none}}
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

/* ═══════════════════════════════════════════════════════════════════════
   黑白设计系统（2026-12-05 重做）
   思路：层级靠「三层表面 + 描边 + 顶部内高光 + 投影」读出来，不靠彩色堆叠。
   品牌蓝只出现在交互强调位（主按钮、选中态、链接、渠道卡顶线）；
   状态色（绿/橙/红）只留给可用性徽章；其余走中性灰阶。
   这里的规则写在样式表最末尾，是最后一条覆盖层：上面几千行历史样式
   仍然生效，但凡与下述令牌冲突的，一律以这里为准。
   ═══════════════════════════════════════════════════════════════════════ */
.ofm_root{
  /* 中性色阶：--ofm-ink 随宿主明暗翻转，--ofm-paper 永远是它的反面 */
  --ofm-ink:var(--dsw-alias-label-primary);
  --ofm-ink-2:var(--dsw-alias-label-secondary);
  --ofm-ink-3:var(--dsw-alias-label-tertiary);
  --ofm-paper:var(--dsw-alias-bg-layer-1);
  --ofm-well:var(--dsw-alias-bg-layer-2);
  --ofm-hair:var(--dsw-alias-border-l1);
  --ofm-line:var(--dsw-alias-border-l2);
  /* 状态色：只给可用性徽章 */
  --ofm-ok:var(--dsw-alias-state-success-primary);
  --ofm-warn:var(--dsw-alias-state-warning-primary,#f0a441);
  --ofm-bad:var(--dsw-alias-state-error-primary);
  /* 强调色：主按钮 / 选中态 / 链接。默认取宿主品牌蓝，宿主没给就退到中性墨色 */
  --ofm-accent:var(--dsw-alias-state-business-primary,var(--dsw-alias-label-primary));
  --ofm-accent-soft:color-mix(in srgb,var(--ofm-accent) 12%,transparent);
  --ofm-accent-line:color-mix(in srgb,var(--ofm-accent) 42%,transparent);
  /* 间距与圆角节奏：4 的倍数，卡片内边距全站统一 */
  --ofm-s1:4px;--ofm-s2:8px;--ofm-s3:12px;--ofm-s4:16px;--ofm-s5:20px;--ofm-s6:24px;
  --ofm-r-s:8px;--ofm-r-m:12px;--ofm-r-l:16px;--ofm-r-xl:20px;
  /* 动效：进场快、收场慢；位移只用 1–2px，靠缓动曲线给质感 */
  --ofm-out:cubic-bezier(.16,1,.3,1);
  --ofm-spring:cubic-bezier(.34,1.4,.4,1);
  --ofm-t-fast:140ms;--ofm-t:220ms;--ofm-t-slow:320ms;
  /* 三档投影：贴地 / 悬停升起 / 浮层。带一点品牌色偏，暗色下也不发灰 */
  --ofm-shadow-1:0 1px 2px rgb(0 0 0 / 6%),0 2px 6px -2px color-mix(in srgb,var(--ofm-accent) 10%,transparent);
  --ofm-shadow-2:0 10px 28px -14px rgb(0 0 0 / 26%),0 2px 6px -2px color-mix(in srgb,var(--ofm-accent) 16%,transparent);
  --ofm-shadow-3:0 24px 56px -20px rgb(0 0 0 / 38%),0 4px 12px -4px color-mix(in srgb,var(--ofm-accent) 14%,transparent);
  /* 顶部内高光：让平色块读出「被光打到」，是层次感的主要来源 */
  --ofm-sheen:inset 0 1px 0 rgb(255 255 255 / 7%);
  gap:calc(var(--ofm-s4)*1.25);
}
/* 页：整页淡入上移 6px；卡片网格错峰进场 */
.ofm_page{gap:var(--ofm-s5);animation:ofmpagein .38s var(--ofm-out) both}
@keyframes ofmpagein{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes ofmrisein{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}

/* ── 表面：面板 / 卡片 / 浮层 ─────────────────────────────────────────
   统一 1px 描边 + 顶部内高光 + 贴地投影；hover 时描边转深、阴影升起、位移 1px。
   面板比卡片「更高一层」：面板带毛玻璃，卡片是实底。 */
.ofm_root .ofm_panel,
.ofm_root .ofm_card,
.ofm_root .ofm_chan,
.ofm_root .ofm_provider{
  border:1px solid var(--ofm-line);
  border-radius:var(--ofm-r-l);
  background:var(--ofm-paper)!important;
  box-shadow:var(--ofm-shadow-1),var(--ofm-sheen)!important;
  transition:border-color var(--ofm-t) var(--ofm-out),box-shadow var(--ofm-t-slow) var(--ofm-out),transform var(--ofm-t) var(--ofm-out)!important;
}
.ofm_root .ofm_panel{
  background:color-mix(in srgb,var(--ofm-paper) 84%,transparent)!important;
  backdrop-filter:none;-webkit-backdrop-filter:none;
}
.ofm_root .ofm_card,
.ofm_root .ofm_chan,
.ofm_root .ofm_provider{border-radius:var(--ofm-r-m)}
.ofm_root :is(.ofm_card,.ofm_chan,.ofm_provider):hover{
  border-color:color-mix(in srgb,var(--ofm-accent) 46%,var(--ofm-line))!important;
  box-shadow:var(--ofm-shadow-2),var(--ofm-sheen)!important;
  transform:translateY(-1px)!important;
}
/* 渠道卡顶部那条品牌渐变线：类型一眼可辨，也是整页唯一的大面积强调 */
.ofm_root .ofm_chan::before{
  background:linear-gradient(90deg,var(--ofm-accent),color-mix(in srgb,var(--ofm-accent) 24%,transparent));
  opacity:.85;height:2px;
}
.ofm_root .ofm_chan:hover::before{opacity:1}
.ofm_root .ofm_chanlogo{
  background:var(--ofm-accent);color:#fff;
  box-shadow:0 1px 2px color-mix(in srgb,var(--ofm-accent) 40%,transparent);border-radius:var(--ofm-r-s);
}
.ofm_root .ofm_chan:hover .ofm_chanlogo{transform:none}
.ofm_root .ofm_chanstate{border-color:var(--ofm-hair);background:var(--ofm-well)}
.ofm_root .ofm_extcard::before{background:var(--ofm-accent);opacity:.5}
.ofm_root .ofm_extcard:hover::before{opacity:1}
.ofm_root .ofm_extavatar{background:var(--ofm-accent);color:#fff;box-shadow:0 1px 2px color-mix(in srgb,var(--ofm-accent) 36%,transparent)}
.ofm_root .ofm_extavatar.enhancement{
  background:var(--ofm-well);color:var(--ofm-ink-2);
  border:1px solid var(--ofm-line);box-shadow:none;
}
/* 面板标题：小字 + 字距，读作标签而不是标题 */
.ofm_root .ofm_paneltitle{font-size:11px;font-weight:650;letter-spacing:.6px;text-transform:uppercase;color:var(--ofm-ink-3)}
.ofm_root .ofm_sec{gap:var(--ofm-s3)}
.ofm_root .ofm_sechead{padding-bottom:var(--ofm-s2);border-bottom:1px solid var(--ofm-hair);gap:var(--ofm-s2) var(--ofm-s3)}
.ofm_root .ofm_sec_title{font-size:13px;font-weight:680;letter-spacing:-.1px;color:var(--ofm-ink)}
.ofm_root .ofm_sec_hint{font-size:11.5px;color:var(--ofm-ink-3)}

/* ── 页头 hero：克制的径向光晕 + 毛玻璃，比 11 月那版淡一档 ─────────── */
.ofm_root .ofm_hero{
  position:relative;overflow:hidden;
  border:1px solid var(--ofm-line);border-radius:var(--ofm-r-xl);
  background:linear-gradient(165deg,color-mix(in srgb,var(--ofm-well) 86%,transparent),color-mix(in srgb,var(--ofm-paper) 90%,transparent))!important;
  box-shadow:var(--ofm-shadow-1),var(--ofm-sheen)!important;
  backdrop-filter:none;-webkit-backdrop-filter:none;
  padding:var(--ofm-s5);gap:var(--ofm-s4);
}
.ofm_root .ofm_hero::before{
  content:"";position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(120% 150% at 10% -24%,color-mix(in srgb,var(--ofm-accent) 15%,transparent),transparent 58%),
    radial-gradient(90% 120% at 92% 128%,color-mix(in srgb,var(--ofm-ok) 8%,transparent),transparent 60%);
}
.ofm_root .ofm_hero>*{position:relative}
.ofm_root .ofm_pagetitle h2{
  font-size:20px;font-weight:700;letter-spacing:-.4px;
  color:var(--ofm-ink);
}
.ofm_root .ofm_pagesub{font-size:12px;color:var(--ofm-ink-2);max-width:64ch}
.ofm_root .ofm_glass{
  background:color-mix(in srgb,var(--ofm-well) 74%,transparent);
  backdrop-filter:none;-webkit-backdrop-filter:none;
  border-color:var(--ofm-line);
}

/* ── 卡片内部节奏：统一内边距、统一头/身/脚 ─────────────────────────── */
.ofm_root .ofm_card{gap:var(--ofm-s2);padding:var(--ofm-s4) var(--ofm-s4) var(--ofm-s3)}
.ofm_root .ofm_cardhead{gap:6px;min-height:20px}
.ofm_root .ofm_cardname{font-size:13.5px;font-weight:660;letter-spacing:-.15px;color:var(--ofm-ink)}
.ofm_root .ofm_id{font-size:10.5px;color:var(--ofm-ink-3)}
.ofm_root .ofm_tags{gap:4px}
.ofm_root .ofm_metrics{font-size:10.5px;color:var(--ofm-ink-3);gap:var(--ofm-s3)}
/* 卡片脚（开关/按钮行）贴底，等高网格里自然对齐 */
.ofm_root .ofm_card>.ofm_row:last-child,
.ofm_root .ofm_card>.ofm_sec:last-child{margin-top:auto;padding-top:var(--ofm-s2)}

/* ── 网格：等高列，卡片不再大小不均 ─────────────────────────────────── */
.ofm_root .ofm_grid{grid-template-columns:repeat(auto-fill,minmax(min(268px,100%),1fr));gap:var(--ofm-s3);align-items:stretch}
.ofm_root .ofm_grid>.ofm_card{height:100%}
.ofm_root .ofm_chanwrap{grid-template-columns:repeat(auto-fill,minmax(min(330px,100%),1fr));gap:var(--ofm-s3);align-items:stretch}
.ofm_root .ofm_chanwrap>.ofm_chan{height:100%}
.ofm_root .ofm_extgrid{align-items:stretch}

/* ── 徽章/标签：默认中性；只有状态徽章带色 ─────────────────────────── */
.ofm_root :is(.ofm_tag,.ofm_chip,.ofm_pill,.ofm_chantag,.ofm_badge){
  font-size:10.5px;font-weight:560;line-height:1;
  padding:4px 8px;border-radius:999px;
  border:1px solid var(--ofm-hair);background:var(--ofm-well);color:var(--ofm-ink-2);
  box-shadow:none;
}
.ofm_root .ofm_tag.cap,
.ofm_root .ofm_tag.cap.fast,
.ofm_root .ofm_chantag{
  border-color:var(--ofm-line);background:transparent;color:var(--ofm-ink);
  font-weight:620;
}
.ofm_root .ofm_tag.fast{color:var(--ofm-ok);border-color:color-mix(in srgb,var(--ofm-ok) 40%,transparent);background:color-mix(in srgb,var(--ofm-ok) 10%,transparent)}
.ofm_root .ofm_badge{font-weight:620}
.ofm_root .ofm_badge.available{color:var(--ofm-ok);border-color:color-mix(in srgb,var(--ofm-ok) 40%,transparent);background:color-mix(in srgb,var(--ofm-ok) 10%,transparent)}
.ofm_root .ofm_badge.region-blocked{color:var(--ofm-warn);border-color:color-mix(in srgb,var(--ofm-warn) 40%,transparent);background:color-mix(in srgb,var(--ofm-warn) 10%,transparent)}
.ofm_root .ofm_badge.throttled,
.ofm_root .ofm_badge.unavailable{color:var(--ofm-bad);border-color:color-mix(in srgb,var(--ofm-bad) 40%,transparent);background:color-mix(in srgb,var(--ofm-bad) 10%,transparent)}
.ofm_root .ofm_badge.unknown{color:var(--ofm-ink-3);border-color:var(--ofm-hair);background:var(--ofm-well)}
.ofm_root :is(.ofm_newtag,.ofm_hottag){
  background:var(--ofm-ink);color:var(--ofm-paper);box-shadow:none;
  font-size:9.5px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;padding:3px 7px;
}
.ofm_root .ofm_caplabel{font-size:10px;color:var(--ofm-ink-3);letter-spacing:.3px}

/* ── 按钮：黑底主按钮 / 描边次按钮 / 无框幽灵按钮 ────────────────────── */
.ofm_root .ofm_btn{
  font-size:12px;font-weight:600;padding:7px 14px;border-radius:var(--ofm-r-s);
  border:1px solid var(--ofm-line);background:var(--ofm-paper);color:var(--ofm-ink);
  box-shadow:var(--ofm-shadow-1);overflow:hidden;position:relative;
  transition:transform var(--ofm-t-fast) var(--ofm-out),border-color var(--ofm-t) var(--ofm-out),background var(--ofm-t) var(--ofm-out),color var(--ofm-t) var(--ofm-out),box-shadow var(--ofm-t) var(--ofm-out),opacity var(--ofm-t-fast) ease!important;
}
.ofm_root .ofm_btn:hover:not(:disabled){
  border-color:color-mix(in srgb,var(--ofm-ink) 46%,var(--ofm-line));
  background:color-mix(in srgb,var(--ofm-ink) 5%,var(--ofm-paper));
  transform:translateY(-1px);box-shadow:var(--ofm-shadow-2);
}
.ofm_root .ofm_btn:active:not(:disabled){transform:scale(.97);transition-duration:80ms;box-shadow:none}
.ofm_root .ofm_btn:focus-visible{outline:2px solid var(--ofm-ink);outline-offset:2px;box-shadow:0 0 0 4px color-mix(in srgb,var(--ofm-ink) 12%,transparent)}
.ofm_root .ofm_btn.primary{
  background:var(--ofm-accent);border-color:var(--ofm-accent);color:#fff;
  box-shadow:0 1px 2px color-mix(in srgb,var(--ofm-accent) 38%,transparent);
}
.ofm_root .ofm_btn.primary:hover:not(:disabled){
  background:color-mix(in srgb,var(--ofm-accent) 88%,#000);
  border-color:color-mix(in srgb,var(--ofm-accent) 88%,#000);
  box-shadow:0 6px 18px -8px color-mix(in srgb,var(--ofm-accent) 62%,transparent);
}
.ofm_root .ofm_btn.ghost{background:transparent;border-color:transparent;box-shadow:none;color:var(--ofm-ink-2)}
.ofm_root .ofm_btn.ghost:hover:not(:disabled){background:var(--ofm-well);border-color:var(--ofm-hair);color:var(--ofm-ink);box-shadow:none}
.ofm_root .ofm_btn:disabled{opacity:.38;cursor:default;box-shadow:none;transform:none}
/* 忙碌按钮同时是 disabled，文字要读得清 */
.ofm_root .ofm_btn[aria-busy="true"]{opacity:.72}
/* 「连接」等渠道主动作在无 connection 时是 disabled：保持主按钮形状、只降透明度，
   免得它变成一块看不出是按钮的灰块。 */
.ofm_root .ofm_chan .ofm_btn.primary:disabled{opacity:.5}
/* 按钮扫光条：原来的斜向高光在浅底上会显脏，去掉 */
.ofm_root .ofm_btn::after{content:none!important}

/* ── 输入框 ─────────────────────────────────────────────────────────── */
.ofm_root .ofm_input{
  font-size:12px;padding:7px 10px;border-radius:var(--ofm-r-s);
  border:1px solid var(--ofm-line);background:var(--ofm-well);color:var(--ofm-ink);
  box-shadow:inset 0 1px 2px rgb(0 0 0 / 4%);
  transition:border-color var(--ofm-t-fast) var(--ofm-out),background var(--ofm-t-fast) var(--ofm-out),box-shadow var(--ofm-t) var(--ofm-out);
}
.ofm_root .ofm_input:hover{border-color:color-mix(in srgb,var(--ofm-accent) 34%,var(--ofm-line))}
.ofm_root .ofm_input:focus{
  outline:none;background:var(--ofm-paper);border-color:var(--ofm-accent);
  box-shadow:0 0 0 3px var(--ofm-accent-soft);
}
.ofm_root :is(input,select,textarea):focus-visible{outline:2px solid var(--ofm-accent);outline-offset:1px}

/* ── 开关：选中态走品牌色，切换带一点回弹 ───────────────────────────── */
.ofm_root .ofm_switch{font-size:12px;color:var(--ofm-ink-2);gap:var(--ofm-s2)}
.ofm_root .ofm_switch i{width:34px;height:20px;background:var(--ofm-well);border:1px solid var(--ofm-line);box-shadow:inset 0 1px 2px rgb(0 0 0 / 6%);transition:background var(--ofm-t) var(--ofm-out),border-color var(--ofm-t) var(--ofm-out)}
.ofm_root .ofm_switch i::after{background:var(--ofm-ink-3);box-shadow:0 1px 2px rgb(0 0 0 / 26%);transition:transform var(--ofm-t) var(--ofm-spring),background var(--ofm-t) var(--ofm-out)}
.ofm_root .ofm_switch[aria-checked="true"] i{background:var(--ofm-accent);border-color:var(--ofm-accent)}
.ofm_root .ofm_switch[aria-checked="true"] i::after{background:#fff;transform:translateX(14px)}
.ofm_root .ofm_switch[aria-checked="true"]:active i::after{transform:translateX(11px)}
.ofm_root .ofm_switch:focus-visible i{box-shadow:0 0 0 3px var(--ofm-accent-soft)}
.ofm_root .ofm_switch:hover:not(:disabled) i{border-color:color-mix(in srgb,var(--ofm-accent) 46%,var(--ofm-line))}

/* ── 统计块 / 键值卡 / 表格 ─────────────────────────────────────────── */
.ofm_root :is(.ofm_stat,.ofm_kvc){
  border:1px solid var(--ofm-hair);border-radius:var(--ofm-r-m);background:var(--ofm-well);
  box-shadow:inset 0 1px 0 rgb(255 255 255 / 4%);padding:var(--ofm-s3);
  transition:border-color var(--ofm-t) var(--ofm-out),transform var(--ofm-t) var(--ofm-out),box-shadow var(--ofm-t) var(--ofm-out);
}
.ofm_root :is(.ofm_stat,.ofm_kvc):hover{
  border-color:color-mix(in srgb,var(--ofm-accent) 32%,var(--ofm-line));
  transform:translateY(-1px);box-shadow:var(--ofm-shadow-1);
}
.ofm_root .ofm_stat b{font-size:17px;font-weight:680;letter-spacing:-.4px;color:var(--ofm-ink)}
.ofm_root .ofm_stat span{font-size:10.5px;color:var(--ofm-ink-3);letter-spacing:.2px}
.ofm_root .ofm_table th{color:var(--ofm-ink-3);border-bottom:1px solid var(--ofm-line);letter-spacing:.5px}
.ofm_root .ofm_table td{border-bottom:1px solid var(--ofm-hair)}
.ofm_root .ofm_table tbody tr:hover td{background:var(--ofm-accent-soft)}
.ofm_root .ofm_table tbody tr td:first-child::before{background:var(--ofm-accent)}

/* ── 浮层（弹窗/公告/详情抽屉）：更深阴影 + 毛玻璃 ──────────────────── */
.ofm_root .ofm_scrim{background:color-mix(in srgb,var(--ofm-ink) 42%,transparent);backdrop-filter:none;-webkit-backdrop-filter:none}
.ofm_root :is(.ofm_ann,.ofm_modal){
  border:1px solid var(--ofm-line);border-radius:var(--ofm-r-xl);
  background:color-mix(in srgb,var(--ofm-paper) 92%,transparent)!important;
  box-shadow:var(--ofm-shadow-3),var(--ofm-sheen)!important;
  backdrop-filter:none;-webkit-backdrop-filter:none;
}
.ofm_root .ofm_annhead{background:transparent;border-bottom:1px solid var(--ofm-hair)}
.ofm_root .ofm_annfoot{background:var(--ofm-well);border-top:1px solid var(--ofm-hair)}
.ofm_root .ofm_anntitle{font-size:17px;font-weight:700;letter-spacing:-.3px}

/* ── 赞助横幅：品牌浅底 + 极淡光晕，不再是中性灰块 ───────────────────── */
.ofm_root .ofm_sponsor_banner{
  border:1px solid var(--ofm-line);border-radius:var(--ofm-r-l);
  background:linear-gradient(150deg,color-mix(in srgb,var(--ofm-accent) 7%,var(--ofm-well)),var(--ofm-paper));
  color:var(--ofm-ink);
  box-shadow:var(--ofm-shadow-1),var(--ofm-sheen);
}
.ofm_root .ofm_sponsor_banner::before,
.ofm_root .ofm_sponsor_banner::after{content:none}
.ofm_root .ofm_sponsor_logo{background:var(--ofm-paper);color:var(--ofm-ink);box-shadow:none;transform:none;border-radius:var(--ofm-r-m);border:1px solid var(--ofm-hair)}
.ofm_root .ofm_sponsor_kicker{border-color:var(--ofm-line);background:transparent;color:var(--ofm-ink-2)}
.ofm_root .ofm_sponsor_banner h3{color:var(--ofm-ink)}
.ofm_root .ofm_sponsor_banner p{color:var(--ofm-ink-2)}
.ofm_root .ofm_sponsor_cta{
  background:var(--ofm-accent);border-color:var(--ofm-accent);color:#fff;
  box-shadow:0 2px 6px color-mix(in srgb,var(--ofm-accent) 34%,transparent);
}
.ofm_root .ofm_sponsor_cta:hover{
  background:color-mix(in srgb,var(--ofm-accent) 88%,#000);
  box-shadow:0 6px 16px -8px color-mix(in srgb,var(--ofm-accent) 56%,transparent);
  filter:none;transform:translateY(-1px);
}

/* ── Star 按钮：描边 + 品牌色图标，hover 才铺品牌底 ────────────────── */
.ofm_root .ofm_starbtn{
  border:1px solid color-mix(in srgb,var(--ofm-accent) 40%,var(--ofm-line));
  background:transparent;color:var(--ofm-accent);
  box-shadow:none;font-size:12px;font-weight:620;padding:6px 13px;
}
.ofm_root .ofm_starbtn:hover{
  background:var(--ofm-accent-soft);color:var(--ofm-accent);
  box-shadow:0 6px 16px -8px color-mix(in srgb,var(--ofm-accent) 52%,transparent);transform:translateY(-1px);
}
.ofm_root .ofm_starbtn:focus-visible{outline:2px solid var(--ofm-accent);outline-offset:2px}

/* ── 分段控件 / 筛选 chip：选中态用品牌浅底，不铺整块实色 ───────────── */
.ofm_root .ofm_seg{border:1px solid var(--ofm-hair);background:var(--ofm-well);box-shadow:inset 0 1px 2px rgb(0 0 0 / 4%);border-radius:var(--ofm-r-s);padding:3px}
.ofm_root .ofm_seg button{border-radius:6px;font-weight:600;color:var(--ofm-ink-2)}
.ofm_root .ofm_seg button[aria-pressed="true"]{
  background:var(--ofm-paper);color:var(--ofm-accent);
  box-shadow:0 1px 2px rgb(0 0 0 / 8%),inset 0 0 0 1px var(--ofm-accent-line);
}
.ofm_root .ofm_chip[aria-pressed="true"]{
  border-color:var(--ofm-accent-line);background:var(--ofm-accent-soft);color:var(--ofm-accent);
}
.ofm_root .ofm_fbsegments{border:1px solid var(--ofm-hair);background:var(--ofm-well)}
.ofm_root .ofm_fbseg[data-on="true"]{background:var(--ofm-paper);color:var(--ofm-accent);box-shadow:inset 0 0 0 1px var(--ofm-accent-line)}

/* ── 骨架屏 / 加载 ─────────────────────────────────────────────────── */
.ofm_root .ofm_skel{border-radius:var(--ofm-r-m);border-color:var(--ofm-hair);background:var(--ofm-well)}

/* ── 鱼缸：水位是功能读数，水体恢复品牌蓝 / 橙 / 红三档 ─────────────── */
.ofm_root .ofm_tank{
  background:linear-gradient(180deg,color-mix(in srgb,var(--ofm-accent) 8%,var(--ofm-well)),var(--ofm-well));
  box-shadow:inset 0 0 0 1px var(--ofm-hair),inset 0 -14px 28px rgb(0 0 0 / 5%);
}
.ofm_root .ofm_tank.ok .ofm_tankwater{
  background:linear-gradient(180deg,color-mix(in srgb,var(--ofm-accent) 62%,transparent),var(--ofm-accent));
}
.ofm_root .ofm_tank.busy .ofm_tankwater{
  background:linear-gradient(180deg,color-mix(in srgb,var(--ofm-warn) 66%,transparent),var(--ofm-warn));
}
.ofm_root .ofm_tank.over .ofm_tankwater{
  background:linear-gradient(180deg,color-mix(in srgb,var(--ofm-bad) 66%,transparent),var(--ofm-bad));
}
.ofm_root .ofm_wave{background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 8' preserveAspectRatio='none'%3E%3Cpath d='M0 4 Q15 0 30 4 T60 4 T90 4 T120 4 V8 H0Z' fill='rgba(255,255,255,.55)'/%3E%3C/svg%3E") repeat-x;background-size:60px 7px}
.ofm_root .ofm_bubble{background:color-mix(in srgb,var(--ofm-paper) 70%,transparent)}
.ofm_root .ofm_fish svg{fill:color-mix(in srgb,var(--ofm-paper) 86%,transparent)}
.ofm_root .ofm_tankglass{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ofm-ink) 12%,transparent),inset 0 18px 32px rgb(255 255 255 / 5%),inset 0 -12px 24px rgb(0 0 0 / 6%)}
.ofm_root .ofm_tankrays{background:repeating-linear-gradient(104deg,color-mix(in srgb,var(--ofm-paper) 8%) 0 9px,transparent 9px 30px);mix-blend-mode:normal}
.ofm_root .ofm_tankshine{background:linear-gradient(196deg,color-mix(in srgb,var(--ofm-paper) 12%) 0%,transparent 32%)}
/* 水位徽章：档位仍用颜色，但底色收敛成描边 */
.ofm_root .ofm_poolbadge{border-color:var(--ofm-line);background:var(--ofm-paper);box-shadow:none;font-size:12px}
.ofm_root .ofm_poolbadge.ok{color:var(--ofm-ok);border-color:color-mix(in srgb,var(--ofm-ok) 40%,transparent)}
.ofm_root .ofm_poolbadge.busy{color:var(--ofm-warn);border-color:color-mix(in srgb,var(--ofm-warn) 40%,transparent)}
.ofm_root .ofm_poolbadge.over{color:var(--ofm-bad);border-color:color-mix(in srgb,var(--ofm-bad) 40%,transparent)}
.ofm_root .ofm_pooldot{background:currentColor}
.ofm_root .ofm_poolstats{gap:var(--ofm-s2)}
.ofm_root .ofm_poolstats .ofm_stat{flex:1 1 84px;min-width:0;padding:var(--ofm-s2) var(--ofm-s3)}
.ofm_root .ofm_poolstats .ofm_stat b{font-size:16px}

/* ── 小按钮（.ofm_minibtn）：次级动作 ─────────────────────────────────── */
.ofm_root .ofm_minibtn{
  font-size:11px;font-weight:600;padding:4px 10px;border-radius:7px;
  border:1px solid var(--ofm-line);background:var(--ofm-paper);color:var(--ofm-ink-2);
  box-shadow:var(--ofm-shadow-1);
  transition:transform var(--ofm-t-fast) var(--ofm-out),border-color var(--ofm-t) var(--ofm-out),color var(--ofm-t) var(--ofm-out),background var(--ofm-t) var(--ofm-out),box-shadow var(--ofm-t) var(--ofm-out);
}
.ofm_root .ofm_minibtn:hover:not(:disabled){
  border-color:color-mix(in srgb,var(--ofm-accent) 46%,var(--ofm-line));
  color:var(--ofm-ink);background:var(--ofm-well);transform:translateY(-1px);box-shadow:var(--ofm-shadow-1);
}
.ofm_root .ofm_minibtn:active:not(:disabled){transform:scale(.96)}
.ofm_root .ofm_minibtn.danger:hover:not(:disabled){border-color:color-mix(in srgb,var(--ofm-bad) 50%,transparent);color:var(--ofm-bad);background:color-mix(in srgb,var(--ofm-bad) 8%,transparent)}
/* 渠道卡里的「连接」是主动作，和全站 primary 一致 */
.ofm_root .ofm_chan .ofm_btn.primary{background:var(--ofm-accent);border-color:var(--ofm-accent);color:#fff}
.ofm_root .ofm_chan .ofm_btn.primary:hover:not(:disabled){background:color-mix(in srgb,var(--ofm-accent) 88%,#000);border-color:color-mix(in srgb,var(--ofm-accent) 88%,#000)}

/* ── 卡片内部：等高网格里把「内容」和「动作」分成两段 ──────────────────
   卡片高度不一的根因是每张卡的内容量不同（有的有状态说明、有的有性能条、
   有的只有一个开关）。做法：网格拉伸成等高，卡片自身 flex 纵向铺满，
   最后一行动作组用 margin-top:auto 钉在底部，于是同一行卡片的开关和按钮
   永远落在同一条基线上。
   单列布局（窄窗）里没有「同一行」这回事，钉底只会在内容与按钮之间留出
   一片死空间 —— 所以在单列断点把 margin-top 收回去，让内容自然流动。 */
.ofm_root .ofm_grid>.ofm_card,
.ofm_root .ofm_chanwrap>.ofm_chan,
.ofm_root .ofm_extgrid>.ofm_extcard{height:100%;min-width:0}
.ofm_root .ofm_card{display:flex;flex-direction:column;gap:var(--ofm-s2);padding:var(--ofm-s4)}
.ofm_root .ofm_card>.ofm_row:last-child,
.ofm_root .ofm_card>.ofm_sec:last-child,
.ofm_root .ofm_card>.ofm_perf:last-child{margin-top:auto;padding-top:var(--ofm-s3)}
/* 卡片头：徽章靠右、名称独占一行，名称永远不被徽章挤掉 */
.ofm_root .ofm_cardhead{gap:5px;row-gap:4px}
.ofm_root .ofm_cardname{font-size:14px;font-weight:660;letter-spacing:-.2px;line-height:1.3;white-space:normal;overflow:visible;text-overflow:clip}
.ofm_root .ofm_card .ofm_id{margin-top:-2px}
/* 标签区：规格标签（灰）与能力标签（描边）分成两块，不再糊成一坨 */
.ofm_root .ofm_card .ofm_tags{gap:4px}
.ofm_root .ofm_card .ofm_captags{margin-top:0;padding-top:var(--ofm-s2);border-top:1px solid var(--ofm-hair)}
.ofm_root .ofm_card .ofm_caplabel{flex-basis:100%;margin-bottom:-1px}
/* 性能条：卡片里的次要信息，降一档字重与颜色 */
.ofm_root .ofm_card .ofm_perf{border-top:1px solid var(--ofm-hair);padding-top:var(--ofm-s3);gap:6px 10px}
.ofm_root .ofm_card .ofm_perfstats{gap:6px 12px;font-size:11px}
.ofm_root .ofm_card .ofm_perflabel{font-size:10px;color:var(--ofm-ink-3)}
.ofm_root .ofm_card .ofm_perfnum{font-size:12px;font-weight:650;color:var(--ofm-ink)}
.ofm_root .ofm_card .ofm_perfnum.wide{font-size:12px}
.ofm_root .ofm_card .ofm_perfbars{gap:1px}
.ofm_root .ofm_card .ofm_perfbar{width:3px;border-radius:1px}
.ofm_root .ofm_card .ofm_perfmore{font-size:10.5px;font-weight:600;color:var(--ofm-ink-2);padding:3px 8px;border-radius:6px;border:1px solid var(--ofm-hair);background:transparent}
.ofm_root .ofm_card .ofm_perfmore:hover{background:var(--ofm-well);color:var(--ofm-ink)}
.ofm_root .ofm_card .ofm_perfnote{font-size:10px;color:var(--ofm-ink-3);margin:0}
/* 状态说明（为什么不可用）比正文更轻 */
.ofm_root .ofm_card>.ofm_note{font-size:11px;line-height:1.5;color:var(--ofm-ink-3);margin:0}
/* Speed-test results stay on one line until the user opens the detail pane.
   Collapsing that pane restores the card height so a long error cannot keep
   stretching the grid row (#1253). */
.ofm_root .ofm_card>.ofm_benchrow{margin-top:auto;padding-top:var(--ofm-s2);min-width:0}
.ofm_root .ofm_benchbrief{flex:1 1 8em;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_root .ofm_benchdetail{margin:0;max-height:9em;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap}
.ofm_root .ofm_benchmore{margin-left:auto}
/* EAC 网络诊断：嵌在授权卡片里的次级信息块，保持卡片节奏但不重复抬升层级 */
.ofm_root .ofm_eacdiag{gap:var(--ofm-s3);padding:var(--ofm-s3);border-color:var(--ofm-hair);border-radius:var(--ofm-r-m);background:color-mix(in srgb,var(--ofm-well) 54%,var(--ofm-paper));box-shadow:var(--ofm-sheen)}
.ofm_root .ofm_eacdiagbody{gap:var(--ofm-s3);padding-top:var(--ofm-s3);border-top-color:var(--ofm-hair)}
.ofm_root .ofm_eacdiagreadings{gap:var(--ofm-s2) var(--ofm-s3)}
.ofm_root .ofm_eacdiagreadings dt{color:var(--ofm-ink-3)}
.ofm_root .ofm_eacdiagreadings dd{color:var(--ofm-ink)}
/* 开关行：标签与控件对齐 */
.ofm_root .ofm_card .ofm_sec{gap:var(--ofm-s2)}
.ofm_root .ofm_card .ofm_switch{font-size:11.5px;color:var(--ofm-ink-2)}

/* ── 渠道卡：等高 + 底部动作组对齐 ───────────────────────────────────── */
.ofm_root .ofm_chan{display:flex;flex-direction:column;gap:var(--ofm-s3);padding:var(--ofm-s4)}
.ofm_root .ofm_chan>.ofm_chanacts:last-child{margin-top:auto;padding-top:var(--ofm-s2)}
.ofm_root .ofm_chanhead{gap:var(--ofm-s3)}
.ofm_root .ofm_chanid b{font-size:14px;font-weight:680;letter-spacing:-.2px;color:var(--ofm-ink)}
.ofm_root .ofm_chanid span{font-size:11px;color:var(--ofm-ink-3)}
.ofm_root .ofm_chanmeta{gap:var(--ofm-s3);font-size:11px;color:var(--ofm-ink-3)}
.ofm_root .ofm_chanmeta b{color:var(--ofm-ink-2);font-weight:620}
.ofm_root .ofm_chanstate{font-size:10.5px;font-weight:600;padding:3px 9px;border-radius:999px;border:1px solid var(--ofm-hair);background:var(--ofm-well);color:var(--ofm-ink-2)}
.ofm_root .ofm_acct{border-color:var(--ofm-hair);background:var(--ofm-well);border-radius:var(--ofm-r-s);padding:8px 10px}
.ofm_root .ofm_acct:hover{border-color:var(--ofm-accent-line);background:color-mix(in srgb,var(--ofm-accent) 5%,var(--ofm-well))}
.ofm_root .ofm_modelrow{background:transparent;border:1px solid var(--ofm-hair);border-radius:var(--ofm-r-s);padding:6px 9px}
.ofm_root .ofm_modelrow:hover{background:var(--ofm-well);border-color:var(--ofm-line)}

/* ── 列表行与可选卡：hover 过渡统一走同一条缓动，按压给一点回弹 ────────── */
.ofm_root :is(.ofm_pickrow,.ofm_member,.ofm_lane,.ofm_subaccount){
  transition:border-color var(--ofm-t) var(--ofm-out),background var(--ofm-t) var(--ofm-out),
    transform var(--ofm-t-fast) var(--ofm-out),box-shadow var(--ofm-t) var(--ofm-out);
}
.ofm_root .ofm_pickrow:hover:not(:disabled){
  border-color:var(--ofm-accent-line);background:color-mix(in srgb,var(--ofm-accent) 5%,var(--ofm-paper));
  transform:translateY(-1px);box-shadow:var(--ofm-shadow-1);
}
.ofm_root .ofm_pickrow[aria-pressed="true"]{
  border-color:var(--ofm-accent-line);background:var(--ofm-accent-soft);
}
.ofm_root .ofm_pickrow:active:not(:disabled){transform:scale(.995)}
.ofm_root .ofm_audrow{padding:2px 0;transition:background var(--ofm-t) var(--ofm-out)}
.ofm_root .ofm_audrow:hover{background:color-mix(in srgb,var(--ofm-accent) 4%,transparent)}

/* ── 页面骨架：区块之间统一间距；标题与副标题的层级拉开 ───────────────── */
.ofm_root .ofm_page{gap:var(--ofm-s5)}
.ofm_root .ofm_sechead{padding-bottom:var(--ofm-s2);margin-bottom:0}
.ofm_root .ofm_sec_title{font-size:13px;font-weight:680}
.ofm_root .ofm_sec_hint{font-size:11px}
.ofm_root .ofm_row{gap:var(--ofm-s2)}
/* 面板：统一内边距与间距 */
.ofm_root .ofm_panel{padding:var(--ofm-s4);gap:var(--ofm-s3);border-radius:var(--ofm-r-l)}
.ofm_root .ofm_paneltitle{font-size:11px;font-weight:650;letter-spacing:.6px;text-transform:uppercase;color:var(--ofm-ink-3)}

/* ═══════════════════════════════════════════════════════════════════════
   窄窗错落（2026-12-05 重做）
   DSH 插件窗常驻 360–440px。这里的每条规则都对应一个实测出来的「挤在一起」：
   · 5 个 KPI 用 flex 换行 → 3+2，第二行只剩两格、右侧空一块
   · 扩展市场的搜索 / 类型 / 排序 / 自动更新 → 四条各自左对齐的散行
   · 单列网格里卡片把动作行钉底 → 内容和按钮之间留一片死空间
   · 导航五个分组挤到换行 → 顶部撑成三行
   ═══════════════════════════════════════════════════════════════════════ */

/* ── KPI：恒定一行、等分，永不产生孤儿行 ─────────────────────────────── */
.ofm_root .ofm_poolstats{
  display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);
  gap:var(--ofm-s2);align-items:stretch;
}
.ofm_root .ofm_poolstats .ofm_stat{
  flex:none;min-width:0;padding:var(--ofm-s2) var(--ofm-s3);
  display:flex;flex-direction:column;justify-content:center;gap:2px;
}
.ofm_root .ofm_poolstats .ofm_stat b{font-size:16px;line-height:1.1}
.ofm_root .ofm_poolstats .ofm_stat span{
  font-size:10px;line-height:1.2;letter-spacing:0;
  white-space:normal;overflow-wrap:anywhere;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
}

/* ── 扩展市场工具栏：窄窗改单列，每个控件铺满整行 ───────────────────── */
.ofm_root .ofm_exttoolbar{gap:var(--ofm-s2);align-items:center}
.ofm_root .ofm_extsearch{flex:1 1 200px;min-width:0}
.ofm_root .ofm_extsearch .ofm_input{width:100%}

@media (max-width:560px){
  /* 单列网格：没有「同一行」可比，钉底只留死空间 —— 收回 margin-top */
  .ofm_root .ofm_grid>.ofm_card>.ofm_row:last-child,
  .ofm_root .ofm_grid>.ofm_card>.ofm_sec:last-child,
  .ofm_root .ofm_grid>.ofm_card>.ofm_perf:last-child,
  .ofm_root .ofm_extgrid>.ofm_extcard>.ofm_row:last-child{margin-top:0;padding-top:var(--ofm-s2)}

  .ofm_root .ofm_exttoolbar{display:grid;grid-template-columns:minmax(0,1fr);width:100%}
  .ofm_root .ofm_exttoolbar>.ofm_extsearch,
  .ofm_root .ofm_exttoolbar>.ofm_seg,
  .ofm_root .ofm_exttoolbar>.ofm_btn{width:100%}
  .ofm_root .ofm_exttoolbar .ofm_seg{display:flex;justify-content:stretch}
  .ofm_root .ofm_exttoolbar .ofm_seg>button{flex:1 1 0;min-width:0;justify-content:center;text-align:center;padding-left:6px;padding-right:6px}
  /* 来源 / 标签筛选这类元信息不再和开关抢一行，也不拉满整行 */
  .ofm_root .ofm_exttoolbar>.ofm_extsource{width:auto;justify-self:start;white-space:normal}
  .ofm_root .ofm_exttoolbar>.ofm_inlinehint{width:100%}

  /* hero：标题区与 pills 各自整行，pills 左对齐不再被 margin-left:auto 甩到右边 */
  .ofm_root .ofm_pagehead{flex-direction:column;align-items:stretch;gap:var(--ofm-s3)}
  .ofm_root .ofm_pills{margin-left:0;width:100%}
  /* 直接挂在 pagehead 上的动作按钮与开关不该被拉满整行 */
  .ofm_root .ofm_pagehead>.ofm_btn,
  .ofm_root .ofm_pagehead>.ofm_switch{align-self:flex-start}
  .ofm_root .ofm_hero{padding:var(--ofm-s4)}
  .ofm_root .ofm_pagetitle h2{font-size:18px}

  /* 赞助卡：56px 图标 + 正文 + CTA 三列在窄窗里把正文挤成六行 —— 图标与正文同排，CTA 独占一行 */
  .ofm_root .ofm_sponsor_banner{
    grid-template-columns:48px minmax(0,1fr);grid-auto-rows:auto;
    align-items:start;gap:var(--ofm-s2) var(--ofm-s3);padding:var(--ofm-s3);
  }
  .ofm_root .ofm_sponsor_logo{width:48px;height:48px;border-radius:12px}
  .ofm_root .ofm_sponsor_bannerbody{grid-column:2;grid-row:1}
  .ofm_root .ofm_sponsor_cta{grid-column:1 / -1;grid-row:2;width:100%;justify-content:center}

  .ofm_root .ofm_page{gap:var(--ofm-s4)}
  .ofm_root .ofm_card,
  .ofm_root .ofm_chan{padding:var(--ofm-s3);gap:var(--ofm-s2)}
  .ofm_root .ofm_panel{padding:var(--ofm-s3)}
  .ofm_root .ofm_grid{gap:var(--ofm-s2)}
  .ofm_root .ofm_eacdiag{gap:var(--ofm-s2);padding:var(--ofm-s3)}
  .ofm_root .ofm_eacdiagbody{gap:var(--ofm-s2);padding-top:var(--ofm-s2)}
  .ofm_root .ofm_eacdiagreadings{grid-template-columns:minmax(0,1fr);gap:3px}
  .ofm_root .ofm_eacdiagreadings dt:not(:first-child){margin-top:var(--ofm-s2)}
  /* 设置面板里的开关行：标签收一档字号，让「开关 + 说明徽章」留在同一行，
     而不是把徽章挤成一行孤儿 */
  .ofm_root .ofm_panel .ofm_switch{font-size:11px}
  .ofm_root .ofm_panel .ofm_row>.ofm_effect{margin-left:auto}
}

/* ── 更窄（DSH 插件窗实测 360px）：导航分组收一档，保持一行 ──────────── */
@media (max-width:440px){
  .ofm_root .ofm_navgroup{padding:6px 8px;font-size:11.5px}
  .ofm_root .ofm_nav .ofm_tab{padding:6px 10px;font-size:11.5px}
  .ofm_root .ofm_poolstats{gap:4px}
  .ofm_root .ofm_poolstats .ofm_stat{padding:var(--ofm-s2) 3px;align-items:center;text-align:center}
  .ofm_root .ofm_poolstats .ofm_stat b{font-size:15px}
  .ofm_root .ofm_poolstats .ofm_stat span{
    font-size:9px;letter-spacing:-.15px;white-space:nowrap;
    -webkit-line-clamp:1;overflow:hidden;
  }
}

/* ── 焦点环统一走品牌色 ─────────────────────────────────────────────── */
.ofm_root :focus-visible{outline:2px solid var(--ofm-accent);outline-offset:2px;box-shadow:0 0 0 4px var(--ofm-accent-soft)}
.ofm_root ::selection{background:color-mix(in srgb,var(--ofm-accent) 20%,transparent)}
.ofm_root ::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--ofm-ink-3) 38%,transparent)}
.ofm_root ::-webkit-scrollbar-thumb:hover{background:color-mix(in srgb,var(--ofm-ink-3) 62%,transparent)}

/* ── 动效降级：系统要求减少动态时全部收敛 ───────────────────────────── */
@media (prefers-reduced-motion:reduce){
  .ofm_root *,
  .ofm_root *::before,
  .ofm_root *::after{
    animation-duration:.01ms!important;animation-iteration-count:1!important;
    transition-duration:.01ms!important;
  }
  .ofm_root :is(.ofm_card,.ofm_chan,.ofm_extcard):hover{transform:none!important}
}


/* ── 暗色：页面底色比卡片更深，卡片改用 layer-2 才读得出「浮起来」 ─────
   投影在暗底上几乎不可见，所以暗色里靠「更亮的表面 + 更明显的内高光 +
   更亮的描边」表达层级，而不是靠阴影。 */
@media (prefers-color-scheme: dark){
  .ofm_root{
    --ofm-paper:var(--dsw-alias-bg-layer-2);
    --ofm-well:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 72%,transparent);
    --ofm-sheen:inset 0 1px 0 rgb(255 255 255 / 9%);
    --ofm-line:color-mix(in srgb,var(--dsw-alias-border-l2) 88%,transparent);
  }
  .ofm_root .ofm_panel{background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 88%,transparent)!important}
  .ofm_root .ofm_hero{
    background:linear-gradient(165deg,color-mix(in srgb,var(--dsw-alias-bg-layer-3) 82%,transparent),color-mix(in srgb,var(--dsw-alias-bg-layer-2) 90%,transparent))!important;
  }
  .ofm_root :is(.ofm_ann,.ofm_modal){background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 96%,transparent)!important}
  .ofm_root .ofm_extskel{background:color-mix(in srgb,var(--dsw-alias-bg-layer-3) 74%,transparent)}
  .ofm_root .ofm_extempty{background:var(--dsw-alias-bg-layer-2)}
}

/* ═══════════════════════════════════════════════════════════════════════
   灵动胶囊导航 + ⌘K 快捷跳页（Dynamic Island Capsule）
   平时仅占单行悬浮胶囊（~46px）：左品牌+当前页指示、中 5 大主分组、右 ⌘K 按钮；
   鼠标悬停或点击分组时，下方居中丝滑弹射出该分组的子页签气泡条（不占文档流高度）；
   默认 data-ofm-effects="off" 时，滑片、页签条展开和按压仍有不回弹的短过渡
   （见上方「操作反馈」规则）；呼吸点、扫影和回弹只在打开视觉特效后出现。
   ═══════════════════════════════════════════════════════════════════════ */
@keyframes ofm-island-pulse{
  0%,100%{transform:scale(1);box-shadow:0 0 0 0 color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 60%,transparent)}
  50%{transform:scale(1.18);box-shadow:0 0 0 4px color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 0%,transparent)}
}
@keyframes ofm-tab-stagger{
  from{opacity:0;transform:translateY(-4px) scale(.95)}
  to{opacity:1;transform:none}
}
@keyframes ofm-cmd-pop{
  from{opacity:0;transform:translateY(-10px) scale(.96)}
  to{opacity:1;transform:none}
}
@keyframes ofm-cmd-scrim{
  from{opacity:0}
  to{opacity:1}
}
@keyframes ofm-sheen-sweep{
  0%{transform:translateX(-140%) skewX(-22deg)}
  100%{transform:translateX(260%) skewX(-22deg)}
}
.ofm_root .ofm_nav{
  position:sticky;top:6px;z-index:40;
  container-type:inline-size;container-name:ofm-nav;
  display:flex;flex-direction:column;align-items:center;gap:0;
  width:100%;max-width:100%;margin-inline:0;
  padding:0;border:0;border-radius:0;
  background:transparent!important;
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
  box-shadow:none!important;overflow:visible;
  transition:height .2s cubic-bezier(.16,1,.3,1)!important;
}
.ofm_root .ofm_island{
  position:relative;z-index:2;
  display:inline-flex;align-items:center;gap:6px;
  flex:none;
  max-width:100%;min-width:0;padding:5px 7px 5px 9px;
  border-radius:999px;overflow:hidden;
  border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 86%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 86%,transparent)!important;
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
  box-shadow:
    0 10px 30px -10px rgb(0 0 0 / 28%),
    0 2px 8px -2px rgb(0 0 0 / 12%),
    inset 0 1px 0 rgb(255 255 255 / 13%);
  transition:border-color .24s cubic-bezier(.16,1,.3,1),box-shadow .28s cubic-bezier(.16,1,.3,1),transform .28s cubic-bezier(.34,1.56,.64,1)!important;
}
/* 滚动离开顶部后胶囊收起，只留 12px 全透明顶部触发条；悬停、focus-within 或展开 dock 时恢复。
   overflow:hidden 只在收起态裁剪上移的胶囊，避免遮挡下方文字；展开态与默认态保持 visible。 */
.ofm_root .ofm_nav[data-scroll-hidden="true"]:not([data-dock="open"]):not(:hover):not(:focus-within){
  height:12px;min-height:12px;overflow:hidden;
  background:transparent!important;box-shadow:none!important;border-color:transparent!important;
  pointer-events:auto;
}
.ofm_root .ofm_nav[data-scroll-hidden="true"]:not([data-dock="open"]):not(:hover):not(:focus-within) .ofm_island{
  opacity:0;transform:translateY(-120%);pointer-events:none;box-shadow:none!important;
}
.ofm_root .ofm_nav .ofm_island{
  transition:border-color .24s cubic-bezier(.16,1,.3,1),box-shadow .28s cubic-bezier(.16,1,.3,1),transform .22s cubic-bezier(.16,1,.3,1),opacity .18s ease!important;
}
.ofm_root .ofm_nav::before{
  content:none!important;background:transparent!important;box-shadow:none!important;
}
/* 胶囊顶部流光扫影 */
.ofm_root .ofm_island::after{
  content:"";position:absolute;top:0;bottom:0;left:0;width:36%;pointer-events:none;
  background:linear-gradient(90deg,transparent,rgb(255 255 255 / 8%),transparent);
  transform:translateX(-140%) skewX(-22deg);
}
.ofm_root .ofm_nav[data-dock="open"] .ofm_island::after{
  animation:ofm-sheen-sweep .75s cubic-bezier(.16,1,.3,1) 1!important;
}
.ofm_root .ofm_nav[data-dock="open"] .ofm_island,
.ofm_root .ofm_island:hover{
  border-color:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 44%,var(--dsw-alias-border-l2));
  box-shadow:
    0 14px 38px -10px rgb(0 0 0 / 34%),
    0 0 0 1px color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 16%,transparent),
    inset 0 1px 0 rgb(255 255 255 / 16%);
}
.ofm_root .ofm_navbrand{
  position:relative;z-index:1;
  display:inline-flex;align-items:center;gap:7px;flex:0 0 auto;min-width:0;
  padding:3px 9px 3px 3px;border:0;border-radius:999px;background:transparent;
  color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:660;
  cursor:pointer;white-space:nowrap;
  transition:background .18s ease,transform .18s cubic-bezier(.34,1.56,.64,1)!important;
}
.ofm_root .ofm_navbrand:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent)}
.ofm_root .ofm_navbrand:active{transform:scale(.96)!important}
.ofm_root .ofm_navmark{
  width:24px;height:24px;border-radius:999px;flex:none;
  transition:transform .32s cubic-bezier(.34,1.56,.64,1)!important;
}
.ofm_root .ofm_navbrand:hover .ofm_navmark{transform:rotate(-8deg) scale(1.08)!important}
.ofm_root .ofm_navhere{
  display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:132px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-size:12px;font-weight:620;color:var(--dsw-alias-label-primary);
}
.ofm_root .ofm_navdot{
  width:6px;height:6px;border-radius:999px;flex:none;
  background:var(--ofm-accent,var(--dsw-alias-state-business-primary));
  animation:ofm-island-pulse 2.4s ease-in-out infinite!important;
}
.ofm_root .ofm_navsep{
  position:relative;z-index:1;width:1px;height:16px;flex:none;
  background:color-mix(in srgb,var(--dsw-alias-border-l2) 78%,transparent);
}
.ofm_root .ofm_navgroups{
  position:relative;z-index:1;display:flex;flex-wrap:nowrap;align-items:center;gap:2px;
  padding:2px;max-width:100%;min-width:0;overflow-x:auto;scrollbar-width:none;
  border:0;border-radius:999px;background:transparent;box-shadow:none;
}
.ofm_root .ofm_navgroups::-webkit-scrollbar{display:none}
.ofm_root .ofm_navgroup{
  position:relative;z-index:1;flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;
  font:inherit;font-size:12px;font-weight:600;
  padding:6px 12px;border-radius:999px;border:0;background:transparent;
  color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap;
  transition:color .2s ease,transform .16s cubic-bezier(.34,1.56,.64,1)!important;
}
.ofm_root .ofm_navgroup:hover{color:var(--dsw-alias-label-primary)}
.ofm_root .ofm_navgroup:active{transform:scale(.95)!important}
.ofm_root .ofm_navgroup[data-on="true"]{color:var(--dsw-alias-label-primary)}
.ofm_root .ofm_navgroup[data-current="true"]::before{
  content:"";width:4px;height:4px;border-radius:999px;
  background:var(--ofm-accent,var(--dsw-alias-state-business-primary));
  box-shadow:0 0 6px color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 80%,transparent);
}
.ofm_root .ofm_groupglider{
  position:absolute;top:0;left:0;border-radius:999px;box-sizing:border-box;
  background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 22%,var(--dsw-alias-bg-layer-3));
  border:1px solid color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 40%,transparent);
  box-shadow:0 2px 12px color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 22%,rgb(0 0 0 / 18%)),inset 0 1px 0 rgb(255 255 255 / 16%);
  transition:transform .36s cubic-bezier(.34,1.42,.56,1),width .34s cubic-bezier(.34,1.42,.56,1),height .34s cubic-bezier(.34,1.42,.56,1)!important;
  pointer-events:none;
}
.ofm_root .ofm_cmdbtn{
  position:relative;z-index:1;
  display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;
  height:30px;padding:0 10px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 72%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 66%,transparent);
  color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:600;
  cursor:pointer;white-space:nowrap;
  transition:color .2s ease,border-color .2s ease,background .2s ease,transform .18s cubic-bezier(.34,1.56,.64,1)!important;
}
.ofm_root .ofm_cmdbtn:hover{
  color:var(--dsw-alias-label-primary);
  border-color:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 52%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 12%,var(--dsw-alias-bg-layer-2));
  transform:translateY(-1px)!important;
}
.ofm_root .ofm_cmdbtn:active{transform:scale(.94)!important}
.ofm_root .ofm_cmdbtn svg{width:13px;height:13px;flex:none;opacity:.85;transition:transform .24s cubic-bezier(.34,1.56,.64,1)!important}
.ofm_root .ofm_cmdbtn:hover svg{transform:scale(1.12) rotate(-8deg)!important}
.ofm_root .ofm_cmdkbd{
  font-family:ui-monospace,'Cascadia Mono',Consolas,SFMono-Regular,Menlo,monospace;
  font-size:10.5px;font-weight:650;
  padding:1px 5px;border-radius:5px;
  background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);
  color:var(--dsw-alias-label-secondary);letter-spacing:.15px;
}
/* 悬停/点击时从胶囊正下方居中弹簧展开的子页签气泡条
   关键：不用 translateX(-50%) 居中（避免与 hover transform:none 冲突导致右跳）；
   用全宽 flex 居中定位 + 内部气泡做 scale/translateY 弹簧动效！ */
.ofm_root .ofm_navdock{
  position:absolute;top:100%;left:0;right:0;z-index:1;
  display:flex;justify-content:center;
  padding-top:10px;
  pointer-events:none;
}
.ofm_root .ofm_nav .ofm_tabs{
  position:relative;display:inline-flex;flex-wrap:nowrap;justify-content:flex-start;align-items:center;
  gap:2px;width:fit-content;max-width:100%;min-width:0;padding:4px;
  border-radius:999px;
  border:1px solid color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 26%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 92%,transparent)!important;
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
  box-shadow:
    0 18px 42px -10px rgb(0 0 0 / 38%),
    0 4px 14px -4px rgb(0 0 0 / 18%),
    inset 0 1px 0 rgb(255 255 255 / 14%);
  overflow-x:auto;scrollbar-width:none;
  transform:translateY(-10px) scale(.94);
  transform-origin:top center;
  opacity:0;pointer-events:none;
  transition:opacity .2s cubic-bezier(.16,1,.3,1),transform .34s cubic-bezier(.34,1.45,.64,1)!important;
}
.ofm_root .ofm_nav[data-dock="open"] .ofm_navdock{
  pointer-events:auto;
}
.ofm_root .ofm_nav[data-dock="open"] .ofm_tabs{
  transform:translateY(0) scale(1)!important;
  opacity:1;pointer-events:auto;
}
.ofm_root .ofm_nav .ofm_tabs::-webkit-scrollbar{display:none}
.ofm_root .ofm_nav .ofm_tab{
  flex:0 0 auto;padding:6px 13px;border-radius:999px;
  font-size:12px;font-weight:560;
  color:var(--dsw-alias-label-secondary);
  transition:color .18s ease,background .18s ease,transform .16s cubic-bezier(.34,1.56,.64,1)!important;
}
.ofm_root .ofm_nav[data-dock="open"] .ofm_tab{
  animation:ofm-tab-stagger .26s cubic-bezier(.16,1,.3,1) backwards!important;
  animation-delay:calc(var(--ti,0) * 28ms)!important;
}
.ofm_root .ofm_nav .ofm_tab:hover{
  color:var(--dsw-alias-label-primary);
  background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);
}
.ofm_root .ofm_nav .ofm_tab:active{transform:scale(.95)!important}
.ofm_root .ofm_nav .ofm_tab[data-on="true"]{color:var(--dsw-alias-label-primary);font-weight:650;background:transparent}
.ofm_root .ofm_nav .ofm_tab[aria-selected="true"]::after{content:none}
.ofm_root .ofm_nav .ofm_tab .ofm_tabnum{
  margin-left:5px;font-size:10.5px;font-weight:620;
  padding:1px 6px;border-radius:999px;
  background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);
  color:var(--dsw-alias-label-tertiary);
  transition:background .2s ease,color .2s ease!important;
}
.ofm_root .ofm_nav .ofm_tab[data-on="true"] .ofm_tabnum{
  background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 22%,transparent);
  color:var(--dsw-alias-label-primary);
}
.ofm_root .ofm_nav .ofm_tabglider{
  position:absolute;top:0;left:0;border-radius:999px;box-sizing:border-box;
  background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 18%,var(--dsw-alias-bg-layer-3));
  border:1px solid color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 36%,transparent);
  box-shadow:0 2px 10px rgb(0 0 0 / 16%),inset 0 1px 0 rgb(255 255 255 / 14%);
  transition:transform .34s cubic-bezier(.34,1.42,.56,1),width .32s cubic-bezier(.34,1.42,.56,1),height .32s cubic-bezier(.34,1.42,.56,1),opacity .18s ease!important;
  pointer-events:none;
}
/* ⌘K 命令面板（全站 14 页毛玻璃快捷跳页） */
.ofm_root .ofm_cmdscrim{
  position:fixed;inset:0;z-index:1600;
  display:flex;align-items:flex-start;justify-content:center;
  padding:min(14vh,96px) 16px 24px;box-sizing:border-box;
  background:rgb(0 0 0 / 42%);
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
  animation:ofm-cmd-scrim .16s ease!important;
}
.ofm_root .ofm_cmdbox{
  width:min(520px,100%);max-height:min(70vh,520px);
  display:flex;flex-direction:column;overflow:hidden;
  border-radius:18px;
  border:1px solid color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 28%,var(--dsw-alias-border-l2));
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 92%,transparent)!important;
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
  box-shadow:0 28px 70px -16px rgb(0 0 0 / 50%),inset 0 1px 0 rgb(255 255 255 / 14%);
  animation:ofm-cmd-pop .24s cubic-bezier(.34,1.36,.64,1)!important;
}
.ofm_root .ofm_cmdhead{
  display:flex;align-items:center;gap:10px;
  padding:13px 16px;
  border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 82%,transparent);
}
.ofm_root .ofm_cmdhead svg{width:16px;height:16px;flex:none;color:var(--dsw-alias-label-tertiary)}
.ofm_root .ofm_cmdinput{
  flex:1;min-width:0;border:0;outline:none;background:transparent;
  color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;
}
.ofm_root .ofm_cmdinput::placeholder{color:var(--dsw-alias-label-tertiary)}
.ofm_root .ofm_cmdlist{
  flex:1;min-height:0;overflow-y:auto;padding:8px;
  display:flex;flex-direction:column;gap:2px;
}
.ofm_root .ofm_cmdsec{
  font-size:10.5px;font-weight:650;letter-spacing:.4px;
  color:var(--dsw-alias-label-tertiary);
  padding:8px 10px 4px;
}
.ofm_root .ofm_cmditem{
  width:100%;display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:9px 11px;border:0;border-radius:10px;background:transparent;
  color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:560;
  text-align:left;cursor:pointer;
  transition:background .14s ease,color .14s ease,transform .16s cubic-bezier(.34,1.56,.64,1)!important;
}
.ofm_root .ofm_cmditem:hover,
.ofm_root .ofm_cmditem[data-active="true"]{
  background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 16%,transparent);
  color:var(--dsw-alias-label-primary);
  transform:translateX(2px)!important;
}
.ofm_root .ofm_cmditem_left{display:flex;align-items:center;gap:9px;min-width:0}
.ofm_root .ofm_cmditem_dot{
  width:6px;height:6px;border-radius:999px;flex:none;
  background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 45%,transparent);
  transition:transform .2s cubic-bezier(.34,1.56,.64,1),background .2s ease!important;
}
.ofm_root .ofm_cmditem[data-current="true"] .ofm_cmditem_dot{
  background:var(--ofm-accent,var(--dsw-alias-state-business-primary));
  box-shadow:0 0 8px color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 75%,transparent);
}
.ofm_root .ofm_cmditem[data-active="true"] .ofm_cmditem_dot{transform:scale(1.3)!important}
.ofm_root .ofm_cmditem_meta{display:flex;align-items:center;gap:6px;flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.ofm_root .ofm_cmdbadge{
  font-variant-numeric:tabular-nums;padding:1px 6px;border-radius:999px;
  background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);
}
.ofm_root .ofm_cmdempty{padding:28px 16px;text-align:center;font-size:12.5px;color:var(--dsw-alias-label-tertiary)}
.ofm_root .ofm_cmdfoot{
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  padding:8px 14px;font-size:11px;color:var(--dsw-alias-label-tertiary);
  border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l1) 75%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 45%,transparent);
}
/* 窄窗/容器自适应：按导航容器真实宽度收敛（兼容 Windows 125%/150% DPI 缩放及侧栏窄窗） */
@container ofm-nav (max-width:640px){
  .ofm_root .ofm_navhere,.ofm_root .ofm_navsep{display:none}
  .ofm_root .ofm_navbrand{padding:3px}
  .ofm_root .ofm_island{gap:4px;padding:4px 6px}
  .ofm_root .ofm_navgroup{padding:5px 10px}
  .ofm_root .ofm_cmdbtn{padding:0 8px}
}
@container ofm-nav (max-width:460px){
  .ofm_root .ofm_navgroup{padding:5px 8px;font-size:11.5px}
  .ofm_root .ofm_nav .ofm_tab{padding:5px 10px;font-size:11.5px}
  .ofm_root .ofm_cmdkbd{display:none}
}
@media (max-width:680px){
  .ofm_root .ofm_navhere,.ofm_root .ofm_navsep{display:none}
  .ofm_root .ofm_navbrand{padding:3px}
  .ofm_root .ofm_island{gap:4px;padding:4px 6px}
  .ofm_root .ofm_cmdbtn{padding:0 8px}
}
@media (max-width:440px){
  .ofm_root .ofm_navgroup{padding:5px 8px;font-size:11.5px}
  .ofm_root .ofm_nav .ofm_tab{padding:5px 10px;font-size:11.5px}
  .ofm_root .ofm_cmdkbd{display:none}
}
/* Windows 关闭透明效果或无 backdrop-filter 支持时提高浮层不透明度，保证清晰可读（胶囊保持轻量半透明） */
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){
  .ofm_root .ofm_nav .ofm_tabs,
  .ofm_root .ofm_cmdbox{
    background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 97%,transparent)!important;
  }
}
@media (prefers-reduced-motion:reduce){
  .ofm_root .ofm_nav *,.ofm_root .ofm_nav *::before,.ofm_root .ofm_nav *::after,
  .ofm_root .ofm_cmdscrim,.ofm_root .ofm_cmdscrim *{
    animation:none!important;transition:none!important;
  }
}

/* ══ 任务选模指南：复用统一卡片、控件与弹层令牌 ═══════════════════════ */
.ofm_guide{
  display:grid;grid-template-columns:minmax(0,1fr);align-content:start;
  gap:var(--ofm-s5,20px);min-width:0;overflow-wrap:anywhere;
}
.ofm_guidebackdrop{padding:clamp(12px,3vw,24px);overscroll-behavior:contain}
.ofm_guidecompare{
  width:min(1040px,100%);max-width:none;
  max-height:calc(100dvh - clamp(24px,6vw,48px));
}
.ofm_guidecompare .ofm_annbody{max-height:min(72vh,720px);padding-bottom:20px}
.ofm_guidetable{
  overflow-x:auto;max-width:100%;min-width:0;
  border:1px solid var(--ofm-hair,var(--dsw-alias-border-l1));
  border-radius:var(--ofm-r-m,12px);
  background:var(--ofm-paper,var(--dsw-alias-bg-layer-1));
}
.ofm_guidetable table{
  width:100%;min-width:560px;border-collapse:collapse;table-layout:fixed;
  font-size:12px;color:var(--ofm-ink,var(--dsw-alias-label-primary));
}
.ofm_guidetable th,.ofm_guidetable td{
  padding:11px 12px;text-align:left;vertical-align:top;
  border-bottom:1px solid var(--ofm-hair,var(--dsw-alias-border-l1));
  overflow-wrap:anywhere;
}
.ofm_guidetable thead th{
  color:var(--ofm-ink-2,var(--dsw-alias-label-secondary));
  font-weight:620;background:var(--ofm-well,var(--dsw-alias-bg-layer-2));
}
.ofm_guidetable tbody th{
  width:28%;color:var(--ofm-ink-2,var(--dsw-alias-label-secondary));font-weight:520;
}
.ofm_guidetable tbody tr:last-child th,
.ofm_guidetable tbody tr:last-child td{border-bottom:0}
.ofm_guidetable tbody tr:hover>*{
  background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 5%,transparent);
}
.ofm_guideactions,.ofm_guidetasks{
  display:flex;align-items:center;gap:var(--ofm-s2,8px);flex-wrap:wrap;min-width:0;
}
.ofm_root .ofm_pagehead>.ofm_guideactions{margin-left:auto}
.ofm_guidetasks{padding:2px 0}
.ofm_guidetasks .ofm_btn,
.ofm_guidefilters>.ofm_btn{min-height:36px}
.ofm_guidetasks .ofm_btn[aria-pressed="true"],
.ofm_guidecard .ofm_btn[aria-pressed="true"]{
  border-color:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 56%,var(--ofm-line,var(--dsw-alias-border-l2)));
  background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 11%,var(--ofm-paper,var(--dsw-alias-bg-layer-1)));
  color:var(--ofm-ink,var(--dsw-alias-label-primary));box-shadow:none;
}
.ofm_guidefilters{
  display:grid;grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr));
  align-items:end;gap:var(--ofm-s3,12px);padding:var(--ofm-s4,16px);
  border:1px solid var(--ofm-line,var(--dsw-alias-border-l2));
  border-radius:var(--ofm-r-l,16px);
  background:var(--ofm-paper,var(--dsw-alias-bg-layer-1));
  box-shadow:var(--ofm-shadow-1),var(--ofm-sheen);
}
.ofm_guidefilters label{
  display:grid;gap:6px;min-width:0;font-size:11px;font-weight:620;
  color:var(--ofm-ink-2,var(--dsw-alias-label-secondary));
}
.ofm_guidefilters select,.ofm_guidefilters input{
  width:100%;min-height:36px;padding:7px 10px;
  border:1px solid var(--ofm-line,var(--dsw-alias-border-l2));
  border-radius:var(--ofm-r-s,8px);
  background:var(--ofm-well,var(--dsw-alias-bg-layer-2));
  color:var(--ofm-ink,var(--dsw-alias-label-primary));
  font:inherit;font-size:12px;box-shadow:inset 0 1px 2px rgb(0 0 0 / 4%);
}
.ofm_guidefilters select:hover,.ofm_guidefilters input:hover{
  border-color:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 34%,var(--ofm-line,var(--dsw-alias-border-l2)));
}
.ofm_guidefilters select:focus,.ofm_guidefilters input:focus{
  border-color:var(--ofm-accent,var(--dsw-alias-state-business-primary));
  box-shadow:0 0 0 3px color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 15%,transparent);
}
.ofm_guidefilters>.ofm_btn{align-self:end;justify-self:start}
.ofm_guideskeleton{
  display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));
  gap:var(--ofm-s3,12px);
}
.ofm_guideskeleton span{
  display:block;min-height:180px;border-radius:var(--ofm-r-l,16px);
  border:1px solid var(--ofm-hair,var(--dsw-alias-border-l1));
  background:var(--ofm-well,var(--dsw-alias-bg-layer-2));
  animation:ofmpulse 1.8s ease-in-out infinite;
}
.ofm_guidecards{
  display:grid;grid-template-columns:repeat(auto-fill,minmax(min(280px,100%),1fr));
  gap:var(--ofm-s3,12px);align-items:stretch;
}
.ofm_guidecard{
  position:relative;display:flex;flex-direction:column;gap:10px;min-width:0;
  padding:var(--ofm-s4,16px);
  border:1px solid var(--ofm-line,var(--dsw-alias-border-l2));
  border-radius:var(--ofm-r-l,16px);
  background:var(--ofm-paper,var(--dsw-alias-bg-layer-1));
  box-shadow:var(--ofm-shadow-1),var(--ofm-sheen);
  animation:ofmrisein .3s var(--ofm-out,cubic-bezier(.16,1,.3,1)) both;
  transition:border-color var(--ofm-t,220ms) var(--ofm-out,cubic-bezier(.16,1,.3,1)),box-shadow var(--ofm-t-slow,320ms) var(--ofm-out,cubic-bezier(.16,1,.3,1)),transform var(--ofm-t,220ms) var(--ofm-out,cubic-bezier(.16,1,.3,1));
}
.ofm_guidecard:hover{
  border-color:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 46%,var(--ofm-line,var(--dsw-alias-border-l2)));
  box-shadow:var(--ofm-shadow-2,var(--ofm-shadow-1));transform:translateY(-1px);
}
.ofm_guidecard h3{
  margin:0;font-size:14px;font-weight:680;letter-spacing:-.15px;line-height:1.35;
  color:var(--ofm-ink,var(--dsw-alias-label-primary));overflow-wrap:anywhere;
}
.ofm_guiderank{
  display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:20px;margin-right:7px;
  padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 12%,transparent);
  color:var(--ofm-ink-3,var(--dsw-alias-label-tertiary));font-size:10.5px;font-weight:650;
  font-variant-numeric:tabular-nums;vertical-align:2px;
}
.ofm_guideid{
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;
  line-height:1.45;color:var(--ofm-ink-3,var(--dsw-alias-label-tertiary));overflow-wrap:anywhere;
}
.ofm_guidereason{
  margin:0;padding-left:10px;min-height:1.65em;
  border-left:2px solid color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 38%,var(--ofm-line,var(--dsw-alias-border-l2)));
  color:var(--ofm-ink-2,var(--dsw-alias-label-secondary));font-size:11.5px;line-height:1.65;
}
.ofm_guidecard dl{display:grid;gap:7px;margin:0}
.ofm_guidecard dl>div{
  display:grid;grid-template-columns:minmax(88px,.8fr) minmax(0,1.2fr);
  align-items:start;gap:8px;font-size:11.5px;
}
.ofm_guidecard dt{min-width:0;color:var(--ofm-ink-3,var(--dsw-alias-label-tertiary))}
.ofm_guidecard dd{
  min-width:0;margin:0;overflow-wrap:anywhere;color:var(--ofm-ink,var(--dsw-alias-label-primary));
  font-variant-numeric:tabular-nums;
}
.ofm_guidecardactions{
  display:flex;align-items:center;gap:var(--ofm-s2,8px);flex-wrap:wrap;
  margin-top:auto;padding-top:var(--ofm-s3,12px);
  border-top:1px solid var(--ofm-hair,var(--dsw-alias-border-l1));
}
.ofm_guidecardactions .ofm_btn{min-height:34px}
.ofm_guidemore{display:flex;align-items:center;gap:var(--ofm-s3,12px);flex-wrap:wrap;min-width:0}
.ofm_guidemore .ofm_note{margin:0;font-variant-numeric:tabular-nums}
.ofm_guidecomparebar{min-width:0}
.ofm_guidecomparebar h3,.ofm_guideprompt h3{
  margin:0;font-size:13px;font-weight:680;color:var(--ofm-ink,var(--dsw-alias-label-primary));
}
.ofm_guidecomparebar ul{display:grid;gap:var(--ofm-s2,8px);margin:0;padding:0;list-style:none}
.ofm_guidecomparebar li{
  display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0;
  padding:8px 10px;border:1px solid var(--ofm-hair,var(--dsw-alias-border-l1));
  border-radius:var(--ofm-r-s,8px);background:var(--ofm-well,var(--dsw-alias-bg-layer-2));
}
.ofm_guidecomparebar li>span{
  min-width:0;overflow-wrap:anywhere;font-weight:620;
  color:var(--ofm-ink,var(--dsw-alias-label-primary));
}
.ofm_guidecomparebar li>code{
  min-width:0;overflow-wrap:anywhere;color:var(--ofm-ink-3,var(--dsw-alias-label-tertiary));
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;
}
.ofm_guidecomparebar li>.ofm_btn{margin-left:auto}
.ofm_guideprompt{min-width:0}
.ofm_guideprompt textarea{
  width:100%;min-height:128px;resize:vertical;padding:12px;
  border:1px solid var(--ofm-line,var(--dsw-alias-border-l2));
  border-radius:var(--ofm-r-m,12px);
  background:var(--ofm-well,var(--dsw-alias-bg-layer-2));
  color:var(--ofm-ink,var(--dsw-alias-label-primary));
  font:inherit;font-size:12px;line-height:1.75;box-shadow:inset 0 1px 2px rgb(0 0 0 / 4%);
}
.ofm_guideprompt textarea:focus{
  border-color:var(--ofm-accent,var(--dsw-alias-state-business-primary));
  box-shadow:0 0 0 3px color-mix(in srgb,var(--ofm-accent,var(--dsw-alias-state-business-primary)) 15%,transparent);
}
@media (max-width:600px){
  .ofm_guideactions,.ofm_guidetasks{width:100%}
  .ofm_root .ofm_pagehead>.ofm_guideactions{margin-left:0}
  .ofm_guideactions>.ofm_btn,.ofm_guidetasks>.ofm_btn,
  .ofm_guidecardactions>.ofm_btn,.ofm_guideprompt>.ofm_guideactions>.ofm_btn{flex:1 1 100%}
  .ofm_guidefilters{grid-template-columns:minmax(0,1fr);padding:var(--ofm-s3,12px)}
  .ofm_guidefilters>.ofm_btn{width:100%}
  .ofm_guidecard{padding:var(--ofm-s3,12px)}
  .ofm_guidecomparebar li{align-items:stretch;flex-direction:column}
  .ofm_guidecomparebar li>.ofm_btn{margin-left:0}
  .ofm_guidebackdrop{padding:12px}
  .ofm_guidecompare{max-height:calc(100dvh - 24px)}
  .ofm_guidecompare .ofm_annbody{max-height:calc(100dvh - 170px)}
}

/* Shared rules include portals mounted outside the settings root. */
.ofm_root :is(.ofm_panel,.ofm_hero,.ofm_glass,.ofm_nav .ofm_tabs),
.ofm_ann,.ofm_modal,.ofm_toast,.ofm_root .ofm_cmdbox{
  background:var(--dsw-alias-bg-layer-2,#202124)!important;
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
}
.ofm_root .ofm_island{
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 86%,transparent)!important;
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
}
.ofm_root .ofm_nav,
.ofm_root .ofm_nav::before,
.ofm_root .ofm_nav::after{
  background:transparent!important;background-image:none!important;box-shadow:none!important;
}
.ofm_root .ofm_nav[data-scroll-hidden="true"]:not([data-dock="open"]):not(:hover):not(:focus-within),
.ofm_root .ofm_nav[data-scroll-hidden="true"]:not([data-dock="open"]):not(:hover):not(:focus-within)::before,
.ofm_root .ofm_nav[data-scroll-hidden="true"]:not([data-dock="open"]):not(:hover):not(:focus-within)::after{
  background:transparent!important;background-image:none!important;box-shadow:none!important;
}
.ofm_root .ofm_nav[data-scroll-hidden="true"]:not([data-dock="open"]):not(:hover):not(:focus-within) .ofm_island{
  opacity:0!important;transform:translateY(-120%)!important;pointer-events:none!important;
}
.ofm_scrim,.ofm_root .ofm_cmdscrim{
  background:rgb(0 0 0 / 48%)!important;
  backdrop-filter:none!important;-webkit-backdrop-filter:none!important;
  overflow:auto;overscroll-behavior:contain;
}
.ofm_ann,.ofm_modal,.ofm_root .ofm_cmdbox{min-height:0;max-height:calc(100dvh - 48px)}
.ofm_annbody,.ofm_modalbody,.ofm_cmdlist,.ofm_toastbody{min-height:0;overscroll-behavior:contain}
.ofm_ann,.ofm_modal,.ofm_engineoverlay{overscroll-behavior:contain}
@supports not (backdrop-filter:blur(1px)){
  .ofm_glass,.ofm_ann,.ofm_modal,.ofm_toast,.ofm_root :is(.ofm_nav .ofm_tabs,.ofm_cmdbox){
    background:var(--dsw-alias-bg-layer-2,#202124)!important;
  }
}
.ofm_root button,.ofm_root [role="tab"],.ofm_scrim button,.ofm_toasts button,
.ofm_scrim .ofm_btn,.ofm_scrim .ofm_linkbtn,.ofm_root .ofm_btn{
  min-width:44px;box-sizing:border-box;touch-action:manipulation;
}
.ofm_root .ofm_nav .ofm_tab::before{content:"";position:absolute;inset:-6px -2px}
.ofm_root .ofm_nav .ofm_navgroup::after{content:"";position:absolute;inset:-7px -4px}
.ofm_root .ofm_cmdbtn,.ofm_root .ofm_engineicon{height:44px}
.ofm_root :is(.ofm_tabs,.ofm_navgroups,.ofm_workspacetabs){
  scroll-snap-type:x proximity;scroll-padding-inline:4px;overscroll-behavior-x:contain;touch-action:pan-y pinch-zoom;
}
.ofm_root :is(.ofm_tabs,.ofm_navgroups,.ofm_workspacetabs) [role="tab"]{scroll-snap-align:center;scroll-margin-inline:4px}
.ofm_root [data-ofm-dragging="true"]{scroll-snap-type:none;user-select:none;cursor:grabbing}
.ofm_root :is(.ofm_tabglider,.ofm_groupglider)[data-ofm-positioned="true"]{
  transform:translate(var(--ofm-glider-x,0px),var(--ofm-glider-y,0px))!important;
  width:var(--ofm-glider-width,0px)!important;height:var(--ofm-glider-height,0px)!important;
  opacity:var(--ofm-glider-opacity,0)!important;will-change:auto!important;
}
.ofm_root [aria-busy="true"],.ofm_scrim [aria-busy="true"],.ofm_toasts [aria-busy="true"]{cursor:progress}
.ofm_scrim :focus-visible,.ofm_toasts :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.ofm_scrim .ofm_btn[aria-busy="true"]{opacity:.65}
.ofm_root .ofm_directory>*,.ofm_root .ofm_extgrid>.ofm_extcard,.ofm_root .ofm_chanwrap>.ofm_chan{
  content-visibility:auto;contain-intrinsic-size:auto 260px;
}
.ofm_root .ofm_directory>*{contain-intrinsic-size:auto 96px}
.ofm_root :is(.ofm_directory>*,.ofm_chanwrap>.ofm_chan):has(.ofm_scrim){content-visibility:visible;contain-intrinsic-size:none}
.ofm_root .ofm_cmdlist>.ofm_cmditem{content-visibility:auto;contain-intrinsic-size:auto 44px}
.ofm_root .ofm_tablewrap{overscroll-behavior-x:contain}
html[data-ofm-visible="false"] :is(.ofm_root,.ofm_scrim,.ofm_toasts),
html[data-ofm-visible="false"] :is(.ofm_root,.ofm_scrim,.ofm_toasts) *,
html[data-ofm-visible="false"] :is(.ofm_root,.ofm_scrim,.ofm_toasts) *::before,
html[data-ofm-visible="false"] :is(.ofm_root,.ofm_scrim,.ofm_toasts) *::after{
  animation-play-state:paused!important;
}
html[data-ofm-visible="false"] .ofm_root :is(.ofm_dot.ok,.ofm_navdot){animation-play-state:paused!important}
html[data-ofm-quality="low"] :is(.ofm_root,.ofm_scrim,.ofm_toasts),
html[data-ofm-quality="low"] :is(.ofm_root,.ofm_scrim,.ofm_toasts) *,
html[data-ofm-quality="low"] :is(.ofm_root,.ofm_scrim,.ofm_toasts) *::before,
html[data-ofm-quality="low"] :is(.ofm_root,.ofm_scrim,.ofm_toasts) *::after{
  animation:none!important;transition:none!important;will-change:auto!important;
}
html[data-ofm-quality="low"] .ofm_root :is(.ofm_bubble,.ofm_fish,.ofm_tankrays,.ofm_recoglow,.ofm_recostarring){display:none!important}
html[data-ofm-quality="low"] .ofm_root :is(.ofm_dot.ok,.ofm_navdot),
html[data-ofm-quality="low"] .ofm_root .ofm_nav[data-dock] .ofm_tab{animation:none!important}
html[data-ofm-quality="low"] .ofm_root .ofm_nav[data-dock],
html[data-ofm-quality="low"] .ofm_root .ofm_nav[data-dock] *,
html[data-ofm-quality="low"] .ofm_root .ofm_nav[data-dock] *::before,
html[data-ofm-quality="low"] .ofm_root .ofm_nav[data-dock] *::after,
html[data-ofm-quality="low"] .ofm_root .ofm_cmdscrim,
html[data-ofm-quality="low"] .ofm_root .ofm_cmdscrim *{animation:none!important;transition:none!important}
html[data-ofm-quality="low"] .ofm_root::before{content:none!important}
@media(prefers-reduced-motion:reduce){
  .ofm_root,.ofm_root::before,.ofm_root::after,.ofm_root.ofm_root.ofm_root *,.ofm_root.ofm_root.ofm_root *::before,.ofm_root.ofm_root.ofm_root *::after,
  .ofm_scrim,.ofm_scrim *,.ofm_scrim *::before,.ofm_scrim *::after,
  .ofm_toasts,.ofm_toasts *,.ofm_toasts *::before,.ofm_toasts *::after{
    animation:none!important;transition:none!important;scroll-behavior:auto!important;will-change:auto!important;
  }
  .ofm_root .ofm_dot.ok,.ofm_root .ofm_navdot,.ofm_root .ofm_nav[data-dock] .ofm_tab{animation:none!important}
  .ofm_root .ofm_nav[data-dock],.ofm_root .ofm_nav[data-dock] *,.ofm_root .ofm_nav[data-dock] *::before,.ofm_root .ofm_nav[data-dock] *::after,
  .ofm_root .ofm_cmdscrim,.ofm_root .ofm_cmdscrim *{animation:none!important;transition:none!important}
  .ofm_root :is(.ofm_bubble,.ofm_fish,.ofm_tankrays,.ofm_recoglow,.ofm_recostarring){display:none!important}
}
.ofm_quota .ofm_quota_metrics{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;margin:16px 0}
.ofm_quota_metric{display:grid;gap:4px;padding:13px 14px;min-height:88px}
.ofm_quota_metric span,.ofm_quota_metric small{color:var(--dsw-alias-label-secondary);font-size:12px}
.ofm_quota_metric strong{font-size:20px;line-height:1.2;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.ofm_quota_alerts{display:grid;gap:8px;margin:12px 0}
.ofm_quota_sectionhead{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.ofm_quota_sectionhead h3,.ofm_quota_sectionhead h4{margin:0}
.ofm_quota_alertlist{display:flex;flex-wrap:wrap;gap:8px}
.ofm_quota_alert{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-2);font-size:12px}
.ofm_quota_layout{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;align-items:start}
.ofm_quota_layout:has(.ofm_quota_detail){grid-template-columns:minmax(0,1fr) minmax(320px,.56fr)}
.ofm_quota_grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:12px}
.ofm_quota_provider{display:grid;gap:11px;padding:16px;border-radius:16px;background:linear-gradient(180deg,var(--dsw-alias-bg-layer-2),var(--dsw-alias-bg-layer-3))}
.ofm_quota_providerhead{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.ofm_quota_providerhead h3{margin:0;font-size:16px}
.ofm_quota_providerhead>div:first-child{display:grid;gap:2px;min-width:0}
.ofm_quota_providerbadges{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.ofm_quota_worst{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-3);font-size:11px;color:var(--dsw-alias-label-secondary)}
.ofm_quota_worst strong{color:var(--dsw-alias-label-primary);font-size:13px}
.ofm_quota_accounts{display:grid;gap:9px}
.ofm_quota_accounts .ofm_quota_card{border-radius:12px;background:var(--dsw-alias-bg-layer-2)}
.ofm_quota_accounts .ofm_quota_cardbutton{padding:12px}
.ofm_quota_card{padding:0;overflow:hidden;transition:border-color .18s,box-shadow .18s}
.ofm_quota_card.is-selected{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}
.ofm_quota_cardbutton{display:grid;gap:11px;width:100%;border:0;background:transparent;color:inherit;text-align:left;padding:15px;cursor:pointer}
.ofm_quota_cardbutton:focus-visible{outline:none;box-shadow:inset 0 0 0 2px var(--dsw-alias-state-business-primary)}
.ofm_quota_cardhead{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}
.ofm_quota_cardhead>div{display:grid;gap:2px;min-width:0}
.ofm_quota_cardhead strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_quota_state,.ofm_quota_cardfoot,.ofm_quota_windowmeta{display:flex;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px}
.ofm_statusdot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#2f9e6f);margin-right:5px;display:inline-block}
.ofm_statusdot.warn{background:var(--dsw-alias-state-warning-primary,#b7791f)}
.ofm_quota_windows{display:grid;gap:10px}
.ofm_quota_window{display:grid;gap:6px;min-width:0}
.ofm_quota_windowhead{display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:600}
.ofm_quota_bar{display:grid;gap:5px}
.ofm_quota_track{height:8px;border-radius:999px;background:var(--dsw-alias-bg-layer-3);overflow:hidden}
.ofm_quota_track span{display:block;height:100%;border-radius:inherit;background:linear-gradient(90deg,var(--dsw-alias-state-business-primary),var(--dsw-alias-state-success-primary,#2f9e6f));transition:width .28s var(--ease-instrument)}
.ofm_quota_track span[data-known="false"]{width:0!important}
.ofm_quota_barlabels{display:flex;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-secondary);font-size:11px}
.ofm_quota_ring{position:relative;display:grid;place-items:center;width:92px;height:92px;margin:2px auto;border-radius:50%;background:conic-gradient(var(--dsw-alias-state-business-primary) var(--quota-pct),var(--dsw-alias-bg-layer-3) 0)}
.ofm_quota_ring::after{content:"";position:absolute;inset:7px;border-radius:50%;background:var(--dsw-alias-bg-layer-2)}
.ofm_quota_ring>span{position:relative;z-index:1;display:grid;justify-items:center;gap:1px}
.ofm_quota_ring strong{font-size:15px;font-variant-numeric:tabular-nums}
.ofm_quota_ring small{font-size:10px;color:var(--dsw-alias-label-secondary)}
.ofm_quota_detail{position:sticky;top:14px;display:grid;gap:13px;padding:18px;max-height:calc(100vh - 40px);overflow:auto}
.ofm_quota_detail h3,.ofm_quota_detail h4{margin:0}
.ofm_quota_facts{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin:0}
.ofm_quota_facts>div{display:grid;gap:2px;padding:8px 9px;border-radius:9px;background:var(--dsw-alias-bg-layer-3)}
.ofm_quota_facts dt{color:var(--dsw-alias-label-secondary);font-size:11px;margin:0}
.ofm_quota_facts dd{margin:0;font-size:13px;overflow-wrap:anywhere}
.ofm_quota_history{display:grid;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;overflow:hidden}
.ofm_quota_historyrow{display:grid;grid-template-columns:130px minmax(0,1fr) 64px;gap:8px;padding:6px 8px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary)}
.ofm_quota_historyrow:first-child{border-top:0}
.ofm_quota_foot{display:flex;justify-content:space-between;gap:12px}
@media(max-width:1180px){.ofm_quota .ofm_quota_metrics{grid-template-columns:repeat(3,minmax(0,1fr))}.ofm_quota_layout:has(.ofm_quota_detail){grid-template-columns:minmax(0,1fr)}.ofm_quota_detail{position:static;max-height:none}}
@media(max-width:720px){.ofm_quota .ofm_quota_metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.ofm_quota_grid{grid-template-columns:minmax(0,1fr)}.ofm_quota_foot{flex-wrap:wrap}}
/* ── usage leaderboard ─────────────────────────────────────────────────── */
.ofm_lb{--lb-gold:#94701a;--lb-silver:#6d7783;--lb-bronze:#a0623a}
.ofm_lb h3,.ofm_lb h4{margin:0;font-size:13px;font-weight:620}
.ofm_lb p{margin:0;overflow-wrap:anywhere}
.ofm_lb .ofm_card:hover{transform:none}
.ofm_lb .ofm_pill{font-size:11px}
.ofm_lb .ofm_callout{align-items:center}
.ofm_lb_refresh{margin-left:auto}
.ofm_lb_layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(270px,320px);gap:14px;align-items:start}
.ofm_lb_main,.ofm_lb_side,.ofm_lb_board{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;min-width:0}
.ofm_lb_side{position:sticky;top:14px}
.ofm_root .ofm_lb_gate{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,270px),1fr));gap:22px;padding:22px}
.ofm_lb_gatemain{display:grid;justify-items:start;align-content:start;gap:12px;font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary)}
.ofm_lb_gatemain h3{font-size:17px;color:var(--dsw-alias-label-primary)}
.ofm_lb_gatemain .ofm_callout{color:var(--dsw-alias-label-primary)}
.ofm_lb_scope{min-width:0;font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary)}
.ofm_lb_scope h3{color:var(--dsw-alias-label-primary)}
.ofm_lb_scope ul{display:grid;gap:8px;margin:10px 0 0;padding-left:17px}
.ofm_lb_device{display:grid;gap:10px;width:100%;box-sizing:border-box;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.ofm_lb_code{font:650 30px/1.15 var(--mono-font,ui-monospace,monospace);letter-spacing:.08em;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;user-select:all}
.ofm_lb_open{text-decoration:none}
.ofm_lb_notice{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f9e6f) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f9e6f) 9%,transparent)}
.ofm_lb_bad{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#b02a37)}
.ofm_lb_cardhead{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.ofm_lb_name{min-width:0;overflow:hidden;font-size:14px;text-overflow:ellipsis;white-space:nowrap}
.ofm_lb_rankrow{display:flex;align-items:flex-end;flex-wrap:wrap;gap:12px 34px}
.ofm_lb_bigrank{margin-right:9px;font-size:32px;line-height:1.05;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.ofm_lb_facts{display:grid;gap:4px;min-width:150px}
.ofm_lb_facts>div{display:flex;justify-content:space-between;gap:14px;min-width:0;font-size:12px}
.ofm_lb_facts span{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ofm_lb_facts b{overflow:hidden;font-weight:600;font-variant-numeric:tabular-nums;text-overflow:ellipsis;white-space:nowrap}
.ofm_lb_vizzes{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr));gap:12px}
.ofm_lb_viz{min-width:0}
.ofm_lb_viz h4{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12px}
.ofm_lb_bars{display:flex;align-items:flex-end;gap:3px;height:92px}
.ofm_lb_bars>span{display:flex;align-items:flex-end;flex:1;min-width:0;height:100%}
.ofm_lb_bars i{display:block;width:100%;border-radius:3px 3px 0 0;background:var(--dsw-alias-state-business-primary);transition:height .28s var(--ease-instrument)}
.ofm_lb_axis{display:flex;justify-content:space-between;gap:3px;margin-top:5px;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.ofm_lb_share{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:3px 10px;font-size:12px}
.ofm_lb_share>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ofm_lb_share b{font-weight:600;font-variant-numeric:tabular-nums}
.ofm_lb_track{grid-column:1/-1;height:4px;border-radius:999px;background:var(--dsw-alias-border-l1);overflow:hidden}
.ofm_lb_track i{display:block;height:100%;border-radius:inherit;background:var(--dsw-alias-state-business-primary)}
.ofm_lb_split{display:flex;gap:2px;height:8px;border-radius:999px;overflow:hidden;background:var(--dsw-alias-border-l1)}
.ofm_lb_split i{background:var(--dsw-alias-state-business-primary)}
.ofm_lb_split i+i{background:var(--dsw-alias-state-success-primary,#2f9e6f)}
.ofm_lb_podium{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:10px;margin:0;padding:0;list-style:none}
.ofm_lb_podiumcard{min-width:0;border-top:2px solid var(--lb-medal);font-size:12px}
.ofm_lb_place_1{--lb-medal:var(--lb-gold)}
.ofm_lb_place_2{--lb-medal:var(--lb-silver)}
.ofm_lb_place_3{--lb-medal:var(--lb-bronze)}
.ofm_lb_medal{font-size:13px;font-weight:680;color:color-mix(in srgb,var(--lb-medal) 78%,var(--dsw-alias-label-primary));font-variant-numeric:tabular-nums}
.ofm_lb_tokens{font-size:20px;font-variant-numeric:tabular-nums}
.ofm_lb .ofm_tablewrap{overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px}
.ofm_lb .ofm_table{width:100%;min-width:620px;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
.ofm_lb .ofm_table th{padding:7px 9px;font-size:11px;font-weight:500;text-align:right;white-space:nowrap;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.ofm_lb .ofm_table td{max-width:190px;padding:7px 9px;overflow:hidden;border-top:1px solid var(--dsw-alias-border-l1);text-align:right;text-overflow:ellipsis;white-space:nowrap}
.ofm_lb .ofm_table :is(th,td):nth-child(-n+2){text-align:left}
.ofm_lb_settings{font-size:12px}
.ofm_lb .ofm_lb_settings{gap:14px}
.ofm_lb_field{display:grid;justify-items:start;gap:7px}
.ofm_lb_field label{display:grid;gap:5px;width:100%;font-weight:600}
.ofm_lb_field input{width:100%;box-sizing:border-box;font-weight:400}
.ofm_lb_exit{display:grid;justify-items:start;gap:7px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1)}
.ofm_btn.ofm_lb_danger{border-color:transparent;background:#b02a37;color:#fff}
.ofm_btn.ofm_lb_danger:hover:not(:disabled){border-color:transparent;background:#96222e}
.ofm_btn.ofm_lb_dangerline{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b02a37) 45%,transparent);color:var(--dsw-alias-state-error-primary,#b02a37)}
@media(max-width:1120px){.ofm_lb_layout{grid-template-columns:minmax(0,1fr)}.ofm_lb_side{position:static}}
@media(prefers-reduced-motion:reduce){.ofm_lb_bars i{transition:none}}
`

