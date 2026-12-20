/* Скрывает упоминания онлайна: известные селекторы (hide.css) + поиск по тексту. */
(() => {
  'use strict';
  if (window.top !== window) return;

  const api = globalThis.browser ?? globalThis.chrome;
  const CLS = 'tvs-hide-online';
  const ATTR = 'data-tvs-hidden';

  const WORDS = String.raw`viewers?|watching|watchers?|kijkers|зрител\p{L}*|смотр\p{L}*|глядач\p{L}*|zuschauer|espectadores?|spectateurs?|spettatori|widz\p{L}*|izleyici|視聴者|시청자|观众|觀眾`;
  const NUM = String.raw`\d[\d\s.,\u00a0\u202f]*(?:[kKmMкКмМ]|тыс\.?|тис\.?|млн\.?)?`;
  const RE = new RegExp(`^\\s*(?:${NUM}\\s*(?:${WORDS})|(?:${WORDS})\\s*[:：]?\\s*${NUM})\\s*$`, 'iu');
  const NUM_ONLY = new RegExp(`^\\s*${NUM}\\s*$`, 'u');

  // чат и поля ввода не трогаем: там пишут люди
  const SKIP = '.chat-room__content, textarea, input, [contenteditable="true"]';
  // в боковой панели число рядом с красной точкой стоит без слова «зрителей»
  const SIDE = '[data-test-selector="side-nav-card"], [data-a-target="side-nav-card"], .side-nav-card';

  let enabled = false;
  let observer = null;
  const pending = new Set();
  let scheduled = false;

  function processText(node) {
    const t = node.nodeValue;
    if (!t || t.length > 40) return;
    let el = node.parentElement;
    if (!el || el.hasAttribute(ATTR)) return;
    if (/^(SCRIPT|STYLE|TEXTAREA|NOSCRIPT)$/.test(el.tagName) || el.closest(SKIP)) return;

    if (NUM_ONLY.test(t) && el.closest(SIDE)) {
      el.setAttribute(ATTR, '');
      return;
    }
    for (let i = 0; i < 3 && el && el !== document.body && el !== document.documentElement; i++) {
      const tx = el.textContent;
      if (tx.length > 60) break;
      if (RE.test(tx)) {
        el.setAttribute(ATTR, '');
        return;
      }
      el = el.parentElement;
    }
  }

  function scanTree(root) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) processText(n);
  }

  function flush() {
    scheduled = false;
    const items = [...pending];
    pending.clear();
    for (const n of items) {
      if (!n.isConnected) continue;
      if (n.nodeType === 3) processText(n);
      else scanTree(n);
    }
  }

  function enable() {
    if (enabled) return;
    enabled = true;
    document.documentElement.classList.add(CLS);
    observer = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'characterData') pending.add(m.target);
        else for (const n of m.addedNodes) if (n.nodeType === 1 || n.nodeType === 3) pending.add(n);
      }
      if (pending.size && !scheduled) {
        scheduled = true;
        setTimeout(flush, 150);
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    if (document.body) scanTree(document.body);
    else document.addEventListener('DOMContentLoaded', () => enabled && scanTree(document.body), { once: true });
  }

  function disable() {
    if (!enabled) return;
    enabled = false;
    document.documentElement.classList.remove(CLS);
    observer?.disconnect();
    observer = null;
    pending.clear();
    document.querySelectorAll(`[${ATTR}]`).forEach((e) => e.removeAttribute(ATTR));
  }

  const apply = (v) => (v ? enable() : disable());

  api.storage.local.get({ hideOnline: false }).then((s) => apply(!!s.hideOnline));
  api.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.hideOnline) apply(!!ch.hideOnline.newValue);
  });
})();
