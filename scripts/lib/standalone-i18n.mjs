import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const frontendRoot = fileURLToPath(new URL('../../packages/standalone/frontend/', import.meta.url))
const localeRoot = path.join(frontendRoot, 'locales')
const CJK = /[\u3400-\u9fff]/

function loadLocale(name) {
  const file = path.join(localeRoot, `${name}.json`)
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
}

function normalized(value) {
  return value.replace(/\s+/g, ' ').trim()
}

/** 把打包结果中的中文字面量接到运行时词典，源码保持中文作为词典键。 */
export function translateBundle(code, file = 'bundle.js') {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const edits = []
  const visit = node => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const text = node.text
      if (CJK.test(text) && text.length < 400) {
        edits.push({ start: node.getStart(source), end: node.getEnd(), text: `globalThis.__OFM_T(${node.getText(source)})` })
      }
      return
    }
    if (ts.isTemplateExpression(node)) {
      let key = node.head.text
      for (const [index, span] of node.templateSpans.entries()) key += `{${index}}` + span.literal.text
      if (CJK.test(key) && key.length < 400) {
        const values = node.templateSpans.map(span => span.expression.getText(source)).join(', ')
        edits.push({ start: node.getStart(source), end: node.getEnd(),
          text: `globalThis.__OFM_TF(${JSON.stringify(normalized(key))}, [${values}])` })
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  edits.sort((left, right) => right.start - left.start)
  let output = code
  for (const edit of edits) output = output.slice(0, edit.start) + edit.text + output.slice(edit.end)
  return output
}

/** 生成先于应用模块执行的 i18n 运行时与语言切换器。 */
export function i18nRuntime() {
  const dictionaries = { en: loadLocale('en'), fa: loadLocale('fa') }
  const titles = {
    zh: 'Our Free Model · 本地控制台',
    en: 'Our Free Model · Local console',
    fa: 'Our Free Model · کنسول محلی',
  }
  return `/* 由 scripts/build-standalone-ui.mjs 生成；词典来自 frontend/locales。 */
(function () {
  var DICTS = ${JSON.stringify(dictionaries)};
  var TITLES = ${JSON.stringify(titles)};
  var LOCALES = ['zh', 'en', 'fa'];
  var saved;
  try { saved = localStorage.getItem('ofm.locale'); } catch (error) {}
  var detected = (navigator.languages || [navigator.language || '']).map(function (value) {
    return String(value).toLowerCase();
  }).find(function (value) { return /^(fa|en|zh)/.test(value); });
  var locale = LOCALES.indexOf(saved) >= 0 ? saved
    : detected ? detected.slice(0, 2) === 'fa' ? 'fa' : detected.slice(0, 2) === 'zh' ? 'zh' : 'en' : 'zh';
  var dictionary = DICTS[locale] || {};
  function lookup(text) {
    if (locale === 'zh') return undefined;
    var value = dictionary[text];
    if (value !== undefined) return value;
    var key = text.replace(/\\s+/g, ' ').trim();
    value = dictionary[key];
    return value !== undefined ? value : undefined;
  }
  globalThis.__OFM_LOCALE = locale;
  globalThis.__OFM_T = function (text) {
    var value = lookup(text);
    return value === undefined ? text : value;
  };
  globalThis.__OFM_TF = function (key, values) {
    var value = lookup(key);
    if (value === undefined) value = key;
    return value.replace(/\\{(\\d+)\\}/g, function (match, index) {
      var replacement = values[Number(index)];
      return replacement === undefined ? match : String(replacement);
    });
  };
  function applyDocument() {
    var root = document.documentElement;
    root.lang = locale === 'zh' ? 'zh-CN' : locale;
    root.dir = locale === 'fa' ? 'rtl' : 'ltr';
    root.dataset.ofmLocale = locale;
    document.title = TITLES[locale] || TITLES.zh;
  }
  applyDocument();
  function switcher() {
    if (document.querySelector('.ofm-lang-switch')) return;
    var style = document.createElement('style');
    style.textContent = '.ofm-lang-switch{position:fixed;inset-inline-end:10px;bottom:10px;z-index:2147483000;display:flex;gap:3px;padding:3px;border-radius:999px;background:color-mix(in srgb,var(--surface,#fff) 82%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2,#bbb) 80%,transparent);box-shadow:0 4px 16px rgb(0 0 0 / 12%);backdrop-filter:blur(10px);font:600 11px/1 system-ui,sans-serif}.ofm-lang-switch button{border:0;border-radius:999px;background:transparent;color:inherit;padding:6px 8px;cursor:pointer;opacity:.62}.ofm-lang-switch button[aria-pressed="true"]{background:color-mix(in srgb,var(--green,#2f7d5b) 16%,transparent);opacity:1}'
    document.head.appendChild(style);
    var wrap = document.createElement('div');
    wrap.className = 'ofm-lang-switch';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Language');
    [['en', 'EN'], ['fa', 'فا'], ['zh', '中']].forEach(function (entry) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = entry[1];
      button.setAttribute('aria-pressed', String(locale === entry[0]));
      button.setAttribute('aria-label', entry[0] === 'en' ? 'English' : entry[0] === 'fa' ? 'فارسی' : '中文');
      button.addEventListener('click', function () {
        try { localStorage.setItem('ofm.locale', entry[0]); } catch (error) {}
        location.reload();
      });
      wrap.appendChild(button);
    });
    document.body.appendChild(wrap);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', switcher);
  else switcher();
})();
`
}
