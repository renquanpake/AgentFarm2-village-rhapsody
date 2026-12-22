// af-ui/kit.js —— AgentFarm2 旗舰 UI 组件层（R2/R3/R4；window.AFUNI）
// 常驻 DOM 预算：#af-ui-root + HUD 四分区容器 ≤10 节点（R10.1；toast/dialog 为瞬时节点）
// 全部样式读 tokens.css 的 var(--af-*)；本文件零裸色值。
(function () {
  'use strict';
  if (window.AFUNI) return;
  const AFUI = {};
  window.AFUNI = AFUI;
  // R10.1 常驻 DOM 预算（ui-lint 门读取）：#af-ui-root + #af-hud + 3 分区 + toast 容器 = 9 ≤ 10
  // P4 教程步骤条属**条件面板**（同 toast/dialog 定位）：完成或跳过后 display:none，不占常驻预算；
  // 它的真实节点成本（实测 16）由门8 ui-smoke 的「常驻 DOM 预算（含教程条）」断言守住。
  AFUI.RESIDENT_NODES = 10;

  // ---------- 根节点（唯一常驻挂载点） ----------
  let root = null;
  function ensureRoot() {
    if (root && document.body.contains(root)) return root;
root = document.getElementById('af-ui-root');
if (!root) {
      root = document.createElement('div');
      root.id = 'af-ui-root';
      // 绝对置顶 + 事件穿透：Cocos canvas 为全屏接管容器，根节点必须 fixed/最高层，
      // 但自身不吃点击（交互由子级 .af-hud-zone 与 .af-btn 各自开洞），
      // 否则会遮挡原版底层点击（SPEC-VISUAL-001 §3 方案3）
      root.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;z-index:var(--af-z-hud-root,99900);pointer-events:none;';
      document.body.appendChild(root);
    }
    return root;
  }
  AFUI.root = ensureRoot;

  // ============================================================
  // 可访问性（A11y）基线：role / tabindex / aria-label / Enter·Space 激活
  // 审计条目「可访问性语义（aria/role/tabindex）」：此前全仓 aria-* 0 命中，
  // 右侧 rail 18 个入口、所有 ✕ 关闭都不在 Tab 序列里，键盘用户开不了任何面板。
  // 做法：只改 AFUI.on 这一个入口（全仓点击绑定 100% 走它），不动 agentfarm.js。
  // ============================================================
  const NATIVE_CTL = /^(BUTTON|A|INPUT|SELECT|TEXTAREA|SUMMARY|LABEL|OPTION)$/;
  const CLOSE_GLYPHS = /^[\u2715\u2716\u00d7\u2573\u2717\u2571\u21a9xX\s]+$/;
  function isNativeCtl(el) { return NATIVE_CTL.test(String(el.tagName || '').toUpperCase()); }

  function prefersReducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
  }
  AFUI.prefersReducedMotion = prefersReducedMotion;

  function labelFromContent(el) {
    const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!t) return el.id ? el.id.replace(/^af-|-btn$/g, '').replace(/-/g, ' ') : '按钮';
    if (CLOSE_GLYPHS.test(t)) return '关闭';
    return t.length > 40 ? t.slice(0, 40) + '…' : t;
  }

  /** 把 <div>/<span> 补成键盘可达按钮；原生控件只打标记不覆盖语义 */
  function a11yify(el, opts = {}) {
    if (!el || !el.setAttribute || opts.a11y === false) return;
    el.setAttribute('data-af-ctl', '1');
    if (isNativeCtl(el)) {
      // 原生控件自带 role/tabindex/键盘行为，不覆盖；但要补「没有可读名字」的情况：
      // 纯符号按钮（✕ / × / 图标字符）读屏只会念「按钮」，这里补成「关闭」。
      const tag = String(el.tagName).toUpperCase();
      const t = String(el.textContent || '').trim();
      if (opts.label) el.setAttribute('aria-label', String(opts.label));
      else if ((tag === 'BUTTON' || tag === 'A') && !el.getAttribute('aria-label')
        && !el.getAttribute('aria-labelledby') && (!t || CLOSE_GLYPHS.test(t))) {
        el.setAttribute('aria-label', labelFromContent(el));
      }
      return;
    }
    if (!el.getAttribute('role')) el.setAttribute('role', 'button');
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
    if (opts.label) el.setAttribute('aria-label', String(opts.label));
    else if (!el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) el.setAttribute('aria-label', labelFromContent(el));
  }

  // ---------- 可点元素统一绑定（三态覆盖：hover/active 由 .af-btn 提供；结果反馈 class 由此注入） ----------
  const FOCUS_SEL = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),area[href],iframe';
  // 可见性判据：display / visibility / hidden / 无盒子。
  // **故意不看 opacity**：入场动画期间 transition 还没起步，getComputedStyle 会短暂返回
  // "0"，若把它当「已关闭」，栈与焦点就永远等不到下一次样式变化（dialog 实测踩过）。
  // 需要「透明但存在 = 未打开」的场景，调用方用 opts.isOpen 自带判据。
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    if (el === document.body) return true;
    let cs;
    try { cs = window.getComputedStyle(el); } catch (e) { return true; }
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    try { return el.getClientRects().length > 0; } catch (e) { return true; }
  }
  function focusablesIn(el) {
    if (!el || !el.querySelectorAll) return [];
    return Array.prototype.filter.call(el.querySelectorAll(FOCUS_SEL), (n) => isVisible(n) && n.getAttribute('aria-hidden') !== 'true');
  }
  AFUI.isVisible = isVisible;

  // ============================================================
  // 面板注册表：焦点管理 + Esc 栈 + 点外关闭 + 模态互斥
  // 设计约束（向后兼容）：**不要求调用方改开关函数名**。registerPanel 挂一个
  // MutationObserver 看真实可见性（display/class/hidden 任一变化都算），所以
  // 现有 `panel.style.display='flex' | 'none'` 写法原样可用，焦点与栈自动跟进。
  // ============================================================
  const panels = new Map();   // id -> entry
  const openStack = [];       // 打开顺序（末尾 = 最顶层）
  let lastTrigger = null;     // 最近一次通过 AFUI.on 激活的元素（焦点还原兜底）
  let panelSeq = 0, dialogSeq = 0, globalsInstalled = false;

  function panelOf(node) {
    if (!node) return null;
    for (const e of panels.values()) { if (e.el && e.el.contains && e.el.contains(node)) return e; }
    return null;
  }

  function focusInto(entry) {
    const el = entry.el;
    let target = null;
    const fi = entry.opts.initialFocus;
    if (typeof fi === 'string') target = el.querySelector(fi);
    else if (fi && typeof fi.focus === 'function') target = fi;
    if (!target) target = focusablesIn(el)[0] || null;
    if (!target) {
      // 面板本身没有可聚焦子节点：给它一个 -1 的 tabindex 作为焦点落点（不进 Tab 序列）
      if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
      target = el;
    }
    try { target.focus({ preventScroll: true }); } catch (e) { try { target.focus(); } catch (e2) { /* ignore */ } }
  }

  function restoreFocus(entry) {
    if (entry.opts.restore === false) return;
    const active = document.activeElement;
    const stillInside = active === null || active === document.body || entry.el.contains(active);
    if (!stillInside) return; // 用户已经点到别处，不抢焦点
    const t = entry.trigger || lastTrigger;
    if (t && t.isConnected && typeof t.focus === 'function') {
      try { t.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
  }

  function unmountMask(entry) {
    if (entry.mask && entry.mask.parentNode) entry.mask.parentNode.removeChild(entry.mask);
    entry.mask = null;
  }

  function mountMask(entry) {
    if (entry.opts.mask === false) return null;
    if (entry.mask && entry.mask.parentNode) return entry.mask;
    const m = document.createElement('div');
    m.className = 'af-modal-mask';
    // 遮罩必须在面板之下、其它面板之上：取面板自身 z-index 的下一档
    const z = parseInt(window.getComputedStyle(entry.el).zIndex, 10);
    m.style.cssText = 'position:fixed;inset:0;background:var(--af-c-overlay);pointer-events:auto;z-index:'
      + (isFinite(z) ? String(z - 1) : 'var(--af-z-mask,100150)') + ';';
    const host = (entry.el.parentNode && entry.el.parentNode.nodeType === 1) ? entry.el.parentNode : document.body;
    host.insertBefore(m, entry.el);
    entry.mask = m;
    return m;
  }

  function markOpen(entry) {
    entry.suppressed = false;
    if (entry.opts.closeOthers) AFUI.closeOthers(entry.id);
    const active = document.activeElement;
    if (active && active !== document.body && !entry.el.contains(active) && active.focus) entry.trigger = active;
    else if (lastTrigger && !entry.el.contains(lastTrigger)) entry.trigger = lastTrigger;
    // 语义：只有当面板能取到「名字」时才标 dialog（无名的 dialog 对读屏是噪音，宁可不动）。
    // 名字来源优先级：opts.label → 面板标题（.hd b / .hd / h1-h4）→ 已存在的 aria-label。
    if (entry.opts.role !== false && !entry.el.getAttribute('role')) {
      const heading = entry.el.querySelector('.hd b, .hd, h1, h2, h3, h4');
      const name = entry.opts.label || (heading && heading.textContent ? heading.textContent.trim().slice(0, 30) : '')
        || entry.el.getAttribute('aria-label') || '';
      // 模态兜底用 id 命名（无名 dialog 更糟）；非模态没有名字就完全不标 role，避免噪音
      const finalName = name || (entry.opts.modal !== false ? entry.el.id : '');
      if (finalName) {
        entry.el.setAttribute('role', 'dialog');
        entry.el.setAttribute('aria-label', finalName);
      }
      if (entry.opts.modal !== false) entry.el.setAttribute('aria-modal', 'true');
    }
    if (entry.opts.modal !== false) mountMask(entry);
    const i = openStack.indexOf(entry);
    if (i >= 0) openStack.splice(i, 1);
    openStack.push(entry);
    if (entry.opts.focus !== false) focusInto(entry);
    if (typeof entry.opts.onOpen === 'function') { try { entry.opts.onOpen(entry); } catch (e) { /* ignore */ } }
  }

  function markClosed(entry) {
    unmountMask(entry);
    const i = openStack.indexOf(entry);
    if (i >= 0) openStack.splice(i, 1);
    restoreFocus(entry);
    if (typeof entry.opts.onClose === 'function') { try { entry.opts.onClose(entry); } catch (e) { /* ignore */ } }
  }

  function syncEntry(entry) {
    const now = isVisible(entry.el);
    if (entry.suppressed) {
      if (!now) { entry.suppressed = false; entry.open = false; }
      return;
    }
    if (now === entry.open) return;
    entry.open = now;
    if (now) markOpen(entry);
    else markClosed(entry);
  }

  function doClose(entry) {
    if (!entry) return 0;
    entry.suppressed = true;
    entry.open = false;
    try { if (typeof entry.opts.close === 'function') entry.opts.close(); } catch (e) { console.warn('[AFUI.close]', e && e.message); }
    unmountMask(entry);
    const i = openStack.indexOf(entry);
    if (i >= 0) openStack.splice(i, 1);
    restoreFocus(entry);
    if (typeof entry.opts.onClose === 'function') { try { entry.opts.onClose(entry); } catch (e) { /* ignore */ } }
    return 1;
  }

  function handleOf(entry) {
    const h = {
      id: entry.id,
      el: entry.el,
      get isOpen() { return entry.open; },
      open(trigger) { if (trigger) entry.trigger = trigger; entry.suppressed = false; if (typeof entry.opts.open === 'function') entry.opts.open(); syncEntry(entry); return h; },
      close() { doClose(entry); return h; },
      toggle() { if (entry.open) h.close(); else h.open(); return h; },
      focus() { focusInto(entry); return h; },
      unregister() {
        try { if (entry.observer) entry.observer.disconnect(); } catch (e) { /* ignore */ }
        unmountMask(entry);
        const i = openStack.indexOf(entry); if (i >= 0) openStack.splice(i, 1);
        panels.delete(entry.id);
      },
    };
    return h;
  }

  function ensureEntry(target, opts = {}) {
    if (target && typeof target === 'object' && target.nodeType === 1) {
      const h = AFUI.registerPanel(target, opts);
      return h ? h._entry : null;
    }
    if (target && typeof target === 'object' && target.el) { // 已注册的 handle
      return panels.get(target.id) || null;
    }
    if (typeof target === 'string') {
      const e = panels.get(target);
      if (e) return e;
      const el = document.getElementById(target);
      if (!el) return null;
      const h = AFUI.registerPanel(el, Object.assign({ id: target }, opts));
      return h ? h._entry : null;
    }
    return null;
  }

  /**
   * 注册面板（只做加法；不改变现有开关函数名）
   * @param {Element|string} el 面板根节点或 id
   * @param {object} opts
   *   close/open      已有开关函数（缺省 display:none / display:flex）
   *   modal           模态（默认 false；模态 = 遮罩 + Tab 循环 + 默认互斥）
   *   esc             参与全局 Esc 栈（默认 true）
   *   outside         点面板外即关（默认 true，模态下的「遮罩点击关闭」同源）
   *   closeOthers     打开时关掉其它面板（模态默认 true）
   *   focus           打开时把焦点移入（默认 true）
   *   restore         关闭时把焦点还给触发元素（默认 true）
   *   trap            Tab 循环（默认 = modal）
   *   label/role      可访问性覆盖
   */
  AFUI.registerPanel = function (el, opts = {}) {
    if (typeof el === 'string') el = document.getElementById(el);
    if (!el || el.nodeType !== 1) return null;
    const id = opts.id || el.id || ('af-panel-' + (++panelSeq));
    let entry = panels.get(id);
    if (entry) { entry.opts = Object.assign({}, entry.opts, opts); return handleOf(entry); }
    entry = {
      id,
      el,
      opts: Object.assign({ modal: false, esc: true, outside: true, focus: true, restore: true }, opts),
      open: false,
      trigger: null,
      mask: null,
      suppressed: false,
      observer: null,
    };
    if (entry.opts.trap === undefined) entry.opts.trap = entry.opts.modal !== false;
    if (!entry.opts.close) entry.opts.close = () => { el.style.display = 'none'; };
    if (!entry.opts.open) entry.opts.open = () => { el.style.display = entry.opts.openDisplay || 'flex'; };
    if (!entry.el.getAttribute('role') && !isNativeCtl(entry.el)) entry.el.setAttribute('data-af-panel', '1');
    panels.set(id, entry);
    const h = handleOf(entry);
    h._entry = entry;
    entry._handle = h;
    try {
      entry.observer = new MutationObserver(() => syncEntry(entry));
      entry.observer.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    } catch (e) { /* 无 MutationObserver：退化为显式 open()/close() */ }
    syncEntry(entry);
    // 首帧兜底：元素刚插入时可能还没算出盒子（字体/布局未完成），下一帧再核一次
    if (!entry.open) requestAnimationFrame(() => syncEntry(entry));
    return h;
  };
  AFUI.panel = function (id) { const e = panels.get(id); return e ? (e._handle || handleOf(e)) : null; };
  AFUI.panels = function () { return Array.from(panels.keys()); };

  /** 打开模态（遮罩 + 焦点 + Tab 循环 + Esc + 互斥）：target 可为元素 / 已注册 id / 新建元素 */
  AFUI.openModal = function (target, opts = {}) {
    const o = Object.assign({ modal: true, closeOthers: true, trap: true, esc: true, outside: true }, opts);
    const entry = ensureEntry(target, o);
    if (!entry) return null;
    entry.opts = Object.assign(entry.opts, o);
    if (entry.opts.closeOthers) AFUI.closeOthers(entry.id);
    entry.suppressed = false;
    if (typeof entry.opts.open === 'function') entry.opts.open();
    if (entry.open) markOpen(entry); else syncEntry(entry);
    if (!entry.open) requestAnimationFrame(() => syncEntry(entry)); // 异步/带动画的 open 兜底
    return entry._handle || handleOf(entry);
  };

  /** 关闭模态：target 省略时关最顶层 */
  AFUI.closeModal = function (target) {
    let entry = null;
    if (target && target.nodeType === 1) entry = panelOf(target);
    else if (typeof target === 'string') entry = panels.get(target);
    else if (target && target.id && panels.get(target.id)) entry = panels.get(target.id);
    if (!entry) entry = openStack[openStack.length - 1] || null;
    if (!entry) return 0;
    return doClose(entry);
  };

  /** 模态互斥：关掉除 id 之外的所有已注册面板（返回关闭数量） */
  let inSyncAll = false;
  function syncAll() {
    if (inSyncAll) return;
    inSyncAll = true;
    try { for (const e of panels.values()) syncEntry(e); } finally { inSyncAll = false; }
  }

  AFUI.closeOthers = function (id) {
    const keep = (id && typeof id === 'object') ? id.id : id;
    syncAll(); // MutationObserver 是微任务：同一 tick 内刚 show 出来的面板也要算进栈
    let n = 0;
    for (const e of openStack.slice()) {
      if (e.id === keep) continue;
      if (e.opts.exclusive === false) continue;
      doClose(e); n++;
    }
    return n;
  };
  AFUI.closeAll = function () { return AFUI.closeOthers(null); };
  AFUI.openPanels = function () { return openStack.map((e) => e.id); };

  /** 批量接管：把页面上现有的 [data-af-panel] 元素注册进 AFUI（不改它们的开关代码） */
  AFUI.adoptPanels = function (selector = '[data-af-panel]', baseOpts = {}) {
    const out = [];
    Array.prototype.forEach.call(document.querySelectorAll(selector), (el) => {
      out.push(AFUI.registerPanel(el, baseOpts));
    });
    return out;
  };

  // ---------- 全局键盘/指针（单一入口，避免每个面板各挂一份） ----------
  function onGlobalKeyDown(e) {
    if (e.key === 'Tab') {
      const top = openStack[openStack.length - 1];
      if (!top || !top.opts.trap) return;
      const list = focusablesIn(top.el);
      if (!list.length) { e.preventDefault(); focusInto(top); return; }
      const first = list[0], last = list[list.length - 1], cur = document.activeElement;
      if (!top.el.contains(cur)) { e.preventDefault(); try { first.focus(); } catch (err) { /* ignore */ } return; }
      if (!e.shiftKey && cur === last) { e.preventDefault(); try { first.focus(); } catch (err) { /* ignore */ } }
      else if (e.shiftKey && (cur === first || cur === top.el)) { e.preventDefault(); try { last.focus(); } catch (err) { /* ignore */ } }
      return;
    }
    if (e.key !== 'Escape' && e.key !== 'Esc') return;
    if (e.defaultPrevented) return;
    const top = openStack[openStack.length - 1];
    if (!top || top.opts.esc === false) return; // 栈为空 → 完全不干预（保留 agentfarm 既有 Esc 处理器）
    e.preventDefault();
    e.stopPropagation();                          // 防止调用方自己的 Esc 处理器二次关闭别的面板
    doClose(top);
  }

  function onGlobalPointerDown(e) {
    if (!openStack.length) return;
    const top = openStack[openStack.length - 1];
    if (!top || top.opts.outside === false) return;
    const t = e.target;
    if (!t || top.el.contains(t)) return;
    doClose(top);
  }

  function installGlobals() {
    if (globalsInstalled) return;
    globalsInstalled = true;
    document.addEventListener('keydown', onGlobalKeyDown, true);
    document.addEventListener('pointerdown', onGlobalPointerDown, true);
  }

  AFUI.on = function (el, handler, opts = {}) {
    if (!el || !el.addEventListener) return;
    if (opts.cls !== false && el.classList && !el.classList.contains('af-btn')) el.classList.add('af-btn');
    a11yify(el, opts);
    installGlobals();

    function activate(e) {
      // 触发元素用于焦点还原：面板内部的控件不算「触发元素」
      if (!panelOf(el)) lastTrigger = el;
      try {
        const out = handler(e);
        if (out && typeof out === 'object' && (out.ok === true || out.ok === false) && el.classList) {
          el.classList.remove('af-res-ok', 'af-res-err');
          el.classList.add(out.ok ? 'af-res-ok' : 'af-res-err');
          setTimeout(() => el.classList.remove('af-res-ok', 'af-res-err'), opts.resultMs ?? 400);
        }
      } catch (err) { console.warn('[AFUI.on]', err && err.message); }
    }

    el.addEventListener('click', activate);
    // 非原生控件补 Enter/Space 激活（原生 button 浏览器已自带，重复绑定会双触发）
    if (!isNativeCtl(el) && opts.keys !== false) {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault();
          if (e.repeat) return;
          activate(e);
        }
      });
    }
  };

  // ---------- 数值滚动（R2.2：300-600ms tween） ----------
  let numEls = new Map();
  AFUI.bindNumber = function (el, initial = 0) {
    if (!el) return;
    const wrap = el.closest('.af-num') || el;
    let shown = null;
    let target = initial;
    function render(v) { el.textContent = String(Math.round(v)); }
    render(initial); shown = initial;
    const api = {
      set(v) {
        target = v;
        if (shown === v) return;
        if (prefersReducedMotion()) { shown = v; render(v); return; } // 前庭敏感：不做滚动，直接落值
        if (!numEls.has(el)) {
          numEls.set(el, { cancel: null });
          wrap.classList.add('af-num');
        }
        if (wrap.classList) {
          wrap.classList.remove('af-rolling');
          void wrap.offsetWidth;
          wrap.classList.add('af-rolling');
        }
        const from = shown, dur = 450;
        const t0 = performance.now();
        const tick = (t) => {
          const k = Math.min(1, (t - t0) / dur);
          const e = 1 - Math.pow(1 - k, 3);
          shown = from + (target - from) * e;
          render(shown);
          if (k < 1) numEls.get(el).cancel = requestAnimationFrame(tick);
          else numEls.delete(el);
        };
        if (numEls.get(el) && numEls.get(el).cancel) cancelAnimationFrame(numEls.get(el).cancel);
        numEls.set(el, { cancel: requestAnimationFrame(tick) });
      },
    };
    return api;
  };

  // ---------- toast（R3.1：默认 2.5s，同屏 ≤3） ----------
  let toastBox = null;
  AFUI.toast = function (msg, type = 'info', ttl = 2500) {
    const r = ensureRoot();
    if (!toastBox || !r.contains(toastBox)) {
      toastBox = document.createElement('div');
      toastBox.className = 'af-toast-box';
      toastBox.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);display:flex;flex-direction:column;gap:6px;z-index:var(--af-z-toast,100300);pointer-events:none;';
      r.appendChild(toastBox);
    }
    while (toastBox.children.length >= 3) toastBox.removeChild(toastBox.firstChild);
    const t = document.createElement('div');
    t.className = 'af-toast af-toast-' + type;
    t.style.cssText = 'background:var(--af-c-parchment);border:2px solid var(--af-c-wood);border-radius:var(--af-r-2);box-shadow:var(--af-shadow-panel);color:var(--af-c-ink);padding:6px 12px;font:600 14px var(--af-font-px);opacity:0;transform:translateY(-8px);transition:all var(--af-d-mid) var(--af-m-slide);';
    if (type === 'ok') t.style.borderLeft = '4px solid var(--af-c-success)';
    if (type === 'err') t.style.borderLeft = '4px solid var(--af-c-danger)';
    if (type === 'coin') t.style.borderLeft = '4px solid var(--af-c-gold)';
    t.textContent = msg;
    toastBox.appendChild(t);
    if (prefersReducedMotion()) { t.style.opacity = '1'; t.style.transform = 'none'; } // 动效分级：只保留淡出
    else requestAnimationFrame(() => { t.style.opacity = '1'; t.style.transform = 'translateY(0)'; });
    setTimeout(() => {
      t.style.opacity = '0';
      t.style.transform = prefersReducedMotion() ? 'none' : 'translateY(-8px)';
      setTimeout(() => { if (t.parentNode) t.parentNode.removeChild(t); }, 300);
    }, ttl);
  };

  // ---------- dialog（R3.2/R3.3：羊皮纸+木框，scale 0.92→1 overshoot） ----------
  // 2026-12-16 二轮：dialog 以前没有 Esc、没有点遮罩以外区域的关闭、没有焦点管理、
  // 也不进 Tab 序列。现在改成 AFUI.registerPanel 的模态登记（遮罩 + 焦点 + Tab 循环 + Esc），
  // 对外签名 AFUI.dialog(title, body, actions) 一字未改。
  AFUI.dialog = function (title, body, actions) {
    const r = ensureRoot();
    const box = document.createElement('div');
    box.className = 'af-dialog af-modal-mask';
    box.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:var(--af-c-overlay);z-index:var(--af-z-modal,100200);pointer-events:auto;';
    const card = document.createElement('div');
    card.className = 'af-panel';
    card.style.cssText = 'min-width:280px;max-width:min(420px, calc(100vw - 24px));transform:scale(0.92);opacity:0;transition:transform var(--af-d-fast) var(--af-m-pop),opacity var(--af-d-fast) var(--af-m-in);';
    const h = document.createElement('div');
    h.textContent = title || '';
    h.style.cssText = 'font:600 var(--af-font-size-lg) var(--af-font-px);color:var(--af-c-ink);margin-bottom:var(--af-s-2);';
    const b = document.createElement('div');
    b.style.cssText = 'color:var(--af-c-ink-soft);line-height:1.5;white-space:pre-line;';
    b.textContent = String(body || '');
    card.appendChild(h); card.appendChild(b);
    let handle = null;
    function close() {
      if (handle) handle.close(); else if (box.parentNode) box.parentNode.removeChild(box);
    }
    function closeAnim() {
      if (prefersReducedMotion()) { if (box.parentNode) box.parentNode.removeChild(box); return; }
      card.style.transform = 'scale(0.94)';
      card.style.opacity = '0';
      setTimeout(() => { if (box.parentNode) box.parentNode.removeChild(box); }, 220);
    }
    if (actions && actions.length) {
      const row = document.createElement('div');
      row.className = 'af-dialog-row';
      row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:var(--af-s-3);';
      for (const a of actions) {
        const btn = document.createElement('button');
        AFUI.on(btn, () => { close(); if (a.fn) a.fn(); }, a);
        btn.textContent = a.label || '好';
        if (a.primary) btn.style.boxShadow = '0 0 0 2px var(--af-c-gold), var(--af-shadow-chip)';
        row.appendChild(btn);
      }
      card.appendChild(row);
    }
    box.appendChild(card);
    r.appendChild(box);
    // 语义先行：不等入场动画的 rAF，dialog 一出现就应该能被读屏/键盘识别
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', String(title || '提示'));
    // 遮罩点击关闭由 registerPanel 的 outside 统一处理；这里把遮罩动作收敛到同一个 close
    handle = AFUI.registerPanel(card, {
      id: 'af-dialog-' + (++dialogSeq),
      modal: true,
      label: title || '提示',
      close: closeAnim,
      onClose: () => { try { if (handle && handle.unregister) handle.unregister(); } catch (e) { /* ignore */ } },
    });
    if (prefersReducedMotion()) { card.style.transform = 'scale(1)'; card.style.opacity = '1'; }
    else requestAnimationFrame(() => { card.style.transform = 'scale(1)'; card.style.opacity = '1'; });
    box.addEventListener('click', (e) => { if (e.target === box) close(); });
    return { close, el: card };
  };

  // ---------- stagger（R4.5：30-60ms 逐项入场） ----------
  AFUI.stagger = function (el, stepMs = 45) {
    if (!el) return;
    const items = Array.from(el.children);
    if (prefersReducedMotion()) {
      items.forEach((c) => { c.style.opacity = '1'; c.style.transform = 'none'; c.style.transition = 'none'; });
      return;
    }
    items.forEach((c, i) => {
      c.style.opacity = '0';
      c.style.transform = 'translateY(6px)';
      c.style.transition = 'opacity var(--af-d-fast) var(--af-m-slide), transform var(--af-d-fast) var(--af-m-slide)';
      setTimeout(() => { c.style.opacity = '1'; c.style.transform = 'translateY(0)'; }, i * stepMs);
    });
  };

  // ---------- HUD 四分区（R2.1：左上状态/右上时辰/右下指挥台/底部聊天） ----------
  // 常驻容器：hudRoot + 4 区 = 5 节点（≤10 预算）
  let hudRoot = null, hudCoinsEl = null, hudCoinsApi = null;
  AFUI.hud = {
    ensure() {
      if (hudRoot && document.body.contains(hudRoot)) return hudRoot;
      const r = ensureRoot();
      hudRoot = document.createElement('div');
      hudRoot.id = 'af-hud';
      hudRoot.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:var(--af-z-hud-root,99900);';
      const zone = (css) => { const z = document.createElement('div'); z.className = 'af-hud-zone'; z.style.cssText = css + ';pointer-events:auto;'; return z; };
      const tl = zone('position:absolute;top:8px;left:8px;');
      tl.className = 'af-hud-zone af-hud-tl';
      const chip = document.createElement('div');
      chip.className = 'af-panel';
      chip.style.cssText = 'display:flex;gap:10px;align-items:center;padding:6px 10px;';
      const coinBox = document.createElement('div');
      coinBox.style.cssText = 'display:flex;gap:4px;align-items:center;color:var(--af-c-ink);';
      coinBox.textContent = '金币 ';
      const coinNum = document.createElement('span');
      coinNum.className = 'af-num';
      coinBox.appendChild(coinNum);
      chip.appendChild(coinBox);
      tl.appendChild(chip);
      const tr = zone('position:absolute;top:8px;right:8px;');
      tr.className = 'af-hud-zone af-hud-tr';
      const trChip = document.createElement('div');
      trChip.className = 'af-panel';
      trChip.id = 'af-hud-clock';
      trChip.style.cssText = 'padding:6px 10px;color:var(--af-c-ink);font-size:var(--af-font-size-xs);';
// 零延迟占位：接口未返回前也渲染完整文案，避免截图断言呈现「空白 / 单点省略号」
// （SPEC-VISUAL-001 §3 方案3）。setClock 到位后由其接管滚动更新。
trChip.textContent = '📅 第1日 · 春 · 晴';
tr.appendChild(trChip);
const br = zone('position:absolute;bottom:50px;right:8px;');
br.className = 'af-hud-zone af-hud-br';
// 右下角托管状态胶囊：零延迟占位「🤖 Agent 未连接」，setAgent 到位后接管
const agChip = document.createElement('div');
agChip.className = 'af-panel';
agChip.id = 'af-hud-agent';
agChip.style.cssText = 'padding:6px 10px;color:var(--af-c-ink);font-size:var(--af-font-size-xs);';
agChip.textContent = '🤖 Agent 未连接';
br.appendChild(agChip);
hudRoot.appendChild(tl); hudRoot.appendChild(tr); hudRoot.appendChild(br);
      r.appendChild(hudRoot);
      hudCoinsEl = coinNum;
      hudCoinsApi = AFUI.bindNumber(coinNum, 0);
      AFUI.stagger(hudRoot, 60);
      return hudRoot;
    },
    setCoins(v) { if (hudCoinsApi) hudCoinsApi.set(v); },
    setClock(text) {
      const el = hudRoot && document.getElementById('af-hud-clock');
      if (el && text !== undefined && el.textContent !== String(text)) {
        el.textContent = String(text);
        el.classList.remove('af-num');
        void el.offsetWidth;
        el.style.animation = 'af-num-pop var(--af-d-mid) var(--af-m-bounce)';
        setTimeout(() => { el.style.animation = ''; }, 650);
      }
    },
    setAgent(text) {
      const el = hudRoot && document.getElementById('af-hud-agent');
      if (el && text !== undefined && el.textContent !== String(text)) {
        el.textContent = String(text);
        el.classList.remove('af-num');
        void el.offsetWidth;
        el.style.animation = 'af-num-pop var(--af-d-mid) var(--af-m-bounce)';
        setTimeout(() => { el.style.animation = ''; }, 650);
      }
    },
    zone(name) {
      this.ensure();
      const map = { tl: 'af-hud-tl', tr: 'af-hud-tr', br: 'af-hud-br', bottom: 'af-hud-bottom' };
      let z = hudRoot.querySelector('.' + (map[name] || 'af-hud-br'));
      if (!z) {
        z = document.createElement('div');
        z.className = 'af-hud-zone ' + (map[name] || 'af-hud-br');
        z.style.cssText = 'position:absolute;bottom:8px;left:8px;pointer-events:auto;';
        hudRoot.appendChild(z);
      }
      return z;
    },
  };

  // ---------- P4 新手教程步骤条（非阻断常驻卡；文案全部来自 GET /af/tutorial，组件内零硬编码） ----------
  // 规格 §4.2：可跳过 / 可重放 / 老账号（skip 标记）不再弹 / 不用遮罩阻断游戏画面
  const TUT_SKIP_KEY = 'af.tutorial.skip';
  let tutBar = null, tutCssInjected = false, tutClick = null;
  const tutState = { steps: [], done: [], active: null };

  function injectTutorialCss() {
    if (tutCssInjected) return;
    tutCssInjected = true;
    const st = document.createElement('style');
    st.textContent = `
      #af-tut-bar { position: fixed; left: 50%; transform: translateX(-50%); top: 64px; width: 300px; max-width: 60vw; z-index: var(--af-z-panel,100000);
        background: var(--af-c-panel-deep); border: 1px solid var(--af-c-wood); border-radius: var(--af-r-5);
        box-shadow: 0 6px 22px var(--af-c-black-70); color: var(--af-c-text); pointer-events: auto;
        font: var(--af-font-size-xs)/1.5 var(--af-font-px); padding: 9px 10px; }
      #af-tut-bar .hd { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 7px; }
      #af-tut-bar .hd b { color: var(--af-c-gold); font-size: 13px; }
      #af-tut-bar .hd .acts { display: flex; gap: 5px; }
      #af-tut-bar .mini { font-size: 11px; padding: 2px 7px; border-radius: 5px; cursor: pointer;
        background: var(--af-c-bg); color: var(--af-c-text-dim); border: 1px solid var(--af-c-panel); }
      #af-tut-bar .mini:hover { color: var(--af-c-text); border-color: var(--af-c-wood); }
      #af-tut-bar .steps { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 7px; }
      #af-tut-bar .af-tut-step { font-size: 11px; padding: 3px 7px; border-radius: 9px; cursor: pointer;
        background: var(--af-c-bg); color: var(--af-c-text-dim); border: 1px solid var(--af-c-panel); }
      #af-tut-bar .af-tut-step.cur { background: var(--af-c-glass-moss); color: var(--af-c-gold);
        border-color: var(--af-c-moss); font-weight: bold; }
      #af-tut-bar .af-tut-step.done { color: var(--af-c-success); border-color: var(--af-c-moss); }
      #af-tut-bar .af-tut-step:hover { color: var(--af-c-text); }
      #af-tut-bar .hint { line-height: 1.6; color: var(--af-c-light-soft); }
      #af-tut-bar .hint .t { color: var(--af-c-text); font-weight: bold; margin-bottom: 2px; }
      #af-tut-bar .fin { color: var(--af-c-success); line-height: 1.6; }
      `;
    document.head.appendChild(st);
  }

  const tutorial = {
    SKIP_KEY: TUT_SKIP_KEY,
    state() { return { steps: tutState.steps.slice(), done: tutState.done.slice(), active: tutState.active }; },
    skipped() { try { return localStorage.getItem(TUT_SKIP_KEY) === '1'; } catch (e) { return false; } },
    onStepClick(fn) { tutClick = typeof fn === 'function' ? fn : null; },
    /** 挂载（幂等）：常驻 +1 节点，在 #af-ui-root 下 */
    ensure() {
      injectTutorialCss();
      ensureRoot();
      if (tutBar && document.body.contains(tutBar)) return tutBar;
      tutBar = document.getElementById('af-tut-bar');
      if (!tutBar) {
        tutBar = document.createElement('div');
        tutBar.id = 'af-tut-bar';
        root.appendChild(tutBar);
      }
      return tutBar;
    },
    /** 渲染（数据驱动：steps/progress 全部来自服务端 /af/tutorial） */
    render(steps, progress) {
      const bar = this.ensure();
      const list = Array.isArray(steps) ? steps : [];
      const done = new Set((progress && progress.done) || []);
      const active = (progress && progress.active) || null;
      tutState.steps = list; tutState.done = [...done]; tutState.active = active;
      // 收拢条件：已跳过 / 无数据 / 7 步全完成（active=null）——完成后不再打扰，重看引导可拉回
      bar.style.display = (this.skipped() || !list.length || !active) ? 'none' : 'block';
      // 显式清子节点：不依赖 textContent='' 的清空语义（重渲染不得累积节点）
      while (bar.firstChild) bar.removeChild(bar.firstChild);
      const hd = document.createElement('div'); hd.className = 'hd';
      const b = document.createElement('b'); b.textContent = '新手引导';
      const acts = document.createElement('div'); acts.className = 'acts';
      const replay = document.createElement('button'); replay.className = 'mini'; replay.textContent = '重看引导';
      AFUI.on(replay, () => tutorial.replay(), { cls: false });
      const skip = document.createElement('button'); skip.className = 'mini'; skip.textContent = '跳过';
      AFUI.on(skip, () => tutorial.skip(), { cls: false });
      acts.appendChild(replay); acts.appendChild(skip);
      hd.appendChild(b); hd.appendChild(acts);
      bar.appendChild(hd);
      const chips = document.createElement('div'); chips.className = 'steps';
      for (const st of list) {
        const chip = document.createElement('span');
        chip.className = 'af-tut-step' + (done.has(st.id) ? ' done' : '') + (st.id === active ? ' cur' : '');
        chip.textContent = st.title || st.id;
        AFUI.on(chip, () => { if (tutClick) tutClick(st.id); }, { cls: false });
        chips.appendChild(chip);
      }
      bar.appendChild(chips);
      const cur = list.find((st) => st.id === active);
      if (!cur) {
        const fin = document.createElement('div'); fin.className = 'fin';
        fin.textContent = '✓ 七步引导已全部完成，去委托板接活或让 Agent 干活吧。';
        bar.appendChild(fin);
      } else {
        const hint = document.createElement('div'); hint.className = 'hint';
        const t = document.createElement('div'); t.className = 't'; t.textContent = `${list.indexOf(cur) + 1}/${list.length} ${cur.title || cur.id}`;
        hint.appendChild(t);
        const body = document.createElement('div');
        body.textContent = cur.hint || '';
        hint.appendChild(body);
        bar.appendChild(hint);
      }
      return bar;
    },
    skip() { try { localStorage.setItem(TUT_SKIP_KEY, '1'); } catch (e) { /* 隐私模式 */ } if (tutBar) tutBar.style.display = 'none'; },
    replay() { try { localStorage.removeItem(TUT_SKIP_KEY); } catch (e) { /* ignore */ } if (tutBar) tutBar.style.display = 'block'; },
  };
  AFUI.tutorial = tutorial;

  // ============================================================
  // 右侧按钮列自适应（审计：右侧 18 个按钮从 top:46 排到 top:590，600px 高视口上
  // 最后一个 590+26=616 已出屏，玩家看到的入口随分辨率随机缺失；且这些按钮的 top
  // 是内联样式，@media 无法覆盖 → 只能由 JS 在窄视口把内联定位清掉、收拢成可滚动竖列）。
  // 宽屏自动还原。窄屏判据：innerHeight < 660 或 innerWidth < 720。
  // 关掉：localStorage['af.rail.auto']='0' 或 AFUI.rail.enabled = false
  // ============================================================
  const RAIL_IDS = [
    'af-agent-btn', 'af-task-btn', 'af-farm-btn', 'af-chat-btn', 'af-more-btn',
    'af-interrupt-btn', 'af-resume-btn', 'af-diary-btn', 'af-card-btn',
    'af-market-btn', 'af-roster-btn', 'af-craft-btn', 'af-notice-btn', 'af-npc-btn',
    'af-delegate-btn', 'af-claim-btn', 'af-report-btn', 'af-help-btn', 'af-settings-btn',
    'af-poi-btn', 'af-bigmap-btn', 'af-relay-btn', 'af-wxdm-btn',
  ];
  const RAIL_GROUPS = ['af-map-layers'];
  const railState = { col: null, saved: new Map(), compacted: false, timer: 0, auto: true };

  function railCompact() {
    if (railState.compacted && railState.col && railState.col.isConnected) return railState.col;
    const els = [];
    for (const id of RAIL_IDS.concat(RAIL_GROUPS)) {
      const el = document.getElementById(id);
      if (el) els.push(el);
    }
    if (els.length < 4) return null; // 面板还没注入：下一轮 sync 再说
    const col = document.createElement('div');
    col.id = 'af-rail-col';
    col.className = 'af-rail';
    col.setAttribute('role', 'toolbar');
    col.setAttribute('aria-label', '功能入口');
    col.style.cssText = 'position:fixed;right:8px;top:44px;z-index:var(--af-z-rail,99990);display:flex;flex-direction:column;'
      + 'gap:6px;max-height:calc(100vh - 120px);overflow-y:auto;overscroll-behavior:contain;pointer-events:auto;padding:2px;';
    document.body.appendChild(col);
    for (const el of els) {
      railState.saved.set(el, el.style.cssText || '');
      el.style.position = 'static';
      el.style.top = 'auto';
      el.style.right = 'auto';
      el.style.left = 'auto';
      el.style.bottom = 'auto';
      el.style.marginLeft = 'auto';
      el.style.flex = '0 0 auto';
      col.appendChild(el);
    }
    railState.col = col;
    railState.compacted = true;
    return col;
  }

  function railExpand() {
    if (!railState.compacted) return;
    for (const el of railState.saved.keys()) {
      const css = railState.saved.get(el);
      el.style.cssText = css;               // 原样还原内联定位
      if (el.parentNode !== document.body) document.body.appendChild(el);
    }
    railState.saved.clear();
    if (railState.col && railState.col.parentNode) railState.col.parentNode.removeChild(railState.col);
    railState.col = null;
    railState.compacted = false;
  }

  function railSync() {
    if (!railState.auto) return;
    try {
      const narrow = window.innerHeight < 660 || window.innerWidth < 720;
      if (narrow) railCompact(); else railExpand();
    } catch (e) { console.warn('[AFUI.rail]', e && e.message); }
  }

  AFUI.rail = {
    ids: RAIL_IDS,
    groups: RAIL_GROUPS,
    get compacted() { return railState.compacted; },
    get enabled() { return railState.auto; },
    set enabled(v) { railState.auto = !!v; if (!v) railExpand(); },
    compact: railCompact,
    expand: railExpand,
    sync: railSync,
  };

  // ============================================================
  // P1-3：统一线性图标体系（16px / stroke / currentColor；替代各面板的 emoji，
  // 缺字体环境下 emoji 会变豆腐块，且各面板 emoji 风格不一）。一套图标走 AFUI.icon(name)。
  // ============================================================
  const AF_ICONS = {
    agent: '<circle cx="8" cy="5" r="2.4"/><path d="M3.2 13.2c.7-1.6 2.4-2.6 4.8-2.6s4.1 1 4.8 2.6"/>',
    task: '<path d="M3.5 2.5h6.5a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-6.5a1.5 1.5 0 0 1-1.5-1.5v-10a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M9.5 2.5V13"/><path d="M5.5 6h3M5.5 8.5h3"/>',
    farm: '<path d="M8 13.5v-4.5"/><path d="M8 9c0-2.6-2-4.2-4.4-4.4 0 2.4 1.8 4.4 4.4 4.4z"/><path d="M8 7.2c0-2.4 2-3.9 4.2-3.9 0 2.2-1.8 3.9-4.2 3.9z"/>',
    chat: '<path d="M2.5 3.2h11v6.6H6.4L3 13.2v-2.2H2.5z"/>',
    more: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>',
    market: '<path d="M2 12.2l3.8-3.8 2.7 2.7 5.5-6.2"/><path d="M10.6 3.2h2.6v2.6"/>',
    craft: '<path d="M4.2 9.2h7.6"/><path d="M5.2 9.2a2.8 2.8 0 1 0 5.6 0"/><path d="M13 9.2h1.4"/><path d="M6.4 6.2l1-1.9h1.2l1 1.9"/>',
    book: '<path d="M3 2.8h5.2a1.8 1.8 0 0 1 1.8 1.8v8.6a1.8 1.8 0 0 0-1.8-1.8H3z"/><path d="M13 2.8H7.8a1.8 1.8 0 0 0-1.8 1.8v8.6a1.8 1.8 0 0 0 1.8-1.8H13z"/>',
    map: '<path d="M1.8 4.6l4.6-2 4.6 2 4.4-1.6v9.6l-4.4 1.6-4.6-2-4.6 2z"/><path d="M6.4 2.6v10M11 4.2v10"/>',
    relay: '<path d="M4 13.5V2.5"/><path d="M4 3.2h7.6L10.6 6.2 13 9.2H4"/>',
    dm: '<path d="M2.5 3h6.8v5.8H2.5z"/><path d="M10.8 6.4h3.2v5.2L10.8 12v-4.6z"/>',
    calendar: '<rect x="2.5" y="3.5" width="11" height="9.5" rx="1"/><path d="M2.5 6.5h11M5.5 2v2.4M10.5 2v2.4"/>',
    notice: '<path d="M13.2 4.2L4 7v3.6L13.2 10.8c-1.4 1.4-2.9 2-4.4 2.5 1.5-.5 3-1.1 4.4-2.7z"/><path d="M3.2 7v3.6"/>',
    users: '<circle cx="5.6" cy="5" r="1.9"/><path d="M2.6 12.4c.6-1.4 2-2.4 3.8-2.4s3.2 1 3.8 2.4"/><circle cx="11.4" cy="6.4" r="1.5"/><path d="M12.9 10.9c-.2 1-1.1 1.7-2.3 1.7s-2.1-.7-2.3-1.7"/>',
    card: '<rect x="2.5" y="3" width="11" height="10" rx="1.2"/><circle cx="6.3" cy="6.4" r="1.3"/><path d="M9.8 6h3M5.2 10.5h5.6"/>',
    diary: '<path d="M3.5 2.5h5.6a1.6 1.6 0 0 1 1.6 1.6v8.8a1.6 1.6 0 0 1-1.6 1.6h-5.6a1.6 1.6 0 0 1-1.6-1.6v-10A1.6 1.6 0 0 1 3.5 2.5z"/><path d="M9.1 4.6H12v2.6H9.1"/><path d="M11.4 4.2L14 1.8v3.4"/>',
    delegate: '<rect x="2.5" y="3.2" width="11" height="8" rx="1"/><path d="M2.5 6.2h4.2l1.2 1.6h4.6"/>',
    claim: '<path d="M4 13.5V2.5"/><path d="M4 3.2h8l-1.6 3 2.4 3H4"/>',
    report: '<circle cx="8" cy="8" r="4.6"/><path d="M8 5.4v2.6l1.7 1.2"/>',
    economy: '<circle cx="8" cy="8" r="4.6"/><path d="M6.9 10.5l1.3-2.4 1.5 1.1-1 2.6h-1.8z"/>',
    help: '<circle cx="8" cy="8" r="4.6"/><path d="M6.6 6.6a1.4 1.4 0 1 0 2.8 0 1.4 1.4 0 0 0-2.8 0z"/><path d="M8 10.4v.01"/>',
    settings: '<circle cx="8" cy="8" r="2.2"/><path d="M8 3.4v1.6M8 11v1.6M3.4 8h1.6M11 8h1.6M4.9 4.9l1.1 1.1M10 9l1.1 1.1M11.1 4.9L10 6M6.9 10l-1.1 1.1"/>',
    layers: '<path d="M8 2.5l5 3.4-5 3.4-5-3.4z"/><path d="M3 9.3l5 3.4 5-3.4"/>',
  };
  /** 线性图标：AFUI.icon('farm') -> <svg class="af-ico">…（16px 描边，随 currentColor 着色） */
  AFUI.icon = function (name, cls) {
    const d = AF_ICONS[name];
    if (!d) return '';
    return '<svg class="af-ico ' + (cls || '') + '" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
      'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  };
  AFUI.icons = AF_ICONS;

  // ---------- 统一表单字段（P1-3：标签 + 控件 + 错误位；错误带图标+文字，不只靠颜色） ----------
  AFUI.field = function (label, control, extraStyle) {
    const wrap = document.createElement('div');
    wrap.className = 'af-field';
    if (extraStyle) wrap.style.cssText = extraStyle;
    if (label) {
      const l = document.createElement('label');
      l.className = 'af-field-label';
      l.textContent = label;
      wrap.appendChild(l);
    }
    if (control) wrap.appendChild(control);
    const err = document.createElement('div');
    err.className = 'af-field-err';
    wrap.appendChild(err);
    wrap.setError = (msg) => {
      err.textContent = msg || '';
      err.classList.toggle('show', !!msg);
    };
    return wrap;
  };

  // P1-3：统一模态别名（AFUI.modal ≡ AFUI.openModal，全仓统一走这一个名字）
  AFUI.modal = function (target, opts) { return AFUI.openModal(target, opts); };

  // ---------- 统一确认框（P1-3：AFUI.confirm 走 AFUI.dialog 模态） ----------
  AFUI.confirm = function (opts) {
    const o = opts || {};
    const d = AFUI.dialog(o.title || '请确认', o.body || '', [
      { label: o.cancelText || '取消' },
      { label: o.okText || '确定', primary: !o.danger, fn: () => { if (typeof o.onOk === 'function') o.onOk(); } },
    ]);
    if (o.danger && d && d.el) {
      const row = d.el.querySelector('.af-dialog-row');
      const btns = row ? row.querySelectorAll('.af-btn') : [];
      const ok = btns[btns.length - 1];
      if (ok) ok.style.background = 'var(--af-c-danger)';
    }
    return d;
  };

  // ---------- 陪伴反馈分级（P1-5）：
  //   small → 左下状态行（Hover/状态行，轻提示，不弹层）
  //   mid   → toast（可连播、同屏 ≤3、不阻塞输入）
  //   big   → 插画式总结卡（无遮罩不阻塞、可关闭、可「不再自动弹出」）
  // 全部不阻塞输入；HUD 绿/灰状态与打断「已让位」不受影响（另行走 renderAgentStatus）。 ----------
  const NB_KEY = 'af.notify.bigOff';
  let statusEl = null, statusTimer = null, bigEl = null, bigTimer = null;
  function nbIllustration() {
    return '<svg viewBox="0 0 120 64" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">' +
      '<circle cx="22" cy="16" r="7"/><path d="M22 4v3M22 25v3M10 16h2.4M31.6 16H34M13.7 7.3l1.9 1.9M30.4 22.7l1.9-1.9M13.7 24.7l1.9-1.9M30.4 9.3l1.9 1.9"/>' +
      '<path d="M0 46Q18 36 36 46t36 0 36 0"/>' +
      '<path d="M60 46v-11M60 35c0-4-3-6.4-6.4-6.4 0 3.2 2.4 6.4 6.4 6.4zM60 31c0-3.4 2.6-5.6 5.8-5.6 0 2.8-2.2 5.6-5.8 5.6z"/>' +
      '<circle cx="97" cy="42" r="5"/><path d="M97 39.6v4.8M95.2 41.4c.5-.9 2-.9 2.6-.2"/>' +
      '</svg>';
  }
  function statusLine(text) {
    try {
      const r = ensureRoot();
      if (!statusEl || !r.contains(statusEl)) {
        statusEl = document.createElement('div');
        statusEl.id = 'af-status-line';
        r.appendChild(statusEl);
      }
      statusEl.textContent = String(text);
      statusEl.classList.add('show');
      if (statusTimer) clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { if (statusEl) statusEl.classList.remove('show'); }, 4200);
    } catch (e) { /* 隔离 */ }
  }
  function bigNotify(title, text) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(NB_KEY) === '1') return;
      const r = ensureRoot();
      if (!bigEl || !r.contains(bigEl)) {
        bigEl = document.createElement('div');
        bigEl.id = 'af-notify-big';
        bigEl.innerHTML = '<div class="af-nb-art" style="color:var(--af-c-wood)">' + nbIllustration() + '</div>' +
          '<div class="af-nb-body"><div class="af-nb-title"></div><div class="af-nb-text"></div>' +
          '<div class="af-nb-row"><button type="button" class="af-btn" data-nb-ok>好</button>' +
          '<label class="af-nb-dont"><input type="checkbox" data-nb-dont> 不再自动弹出</label></div></div>';
        r.appendChild(bigEl);
        AFUI.on(bigEl.querySelector('[data-nb-ok]'), () => hideBig(), { cls: false });
        const dont = bigEl.querySelector('[data-nb-dont]');
        dont.addEventListener('change', () => {
          try { localStorage.setItem(NB_KEY, dont.checked ? '1' : '0'); } catch (e) {}
          if (dont.checked) hideBig();
        });
      }
      bigEl.querySelector('.af-nb-title').textContent = String(title || '值得记一笔');
      bigEl.querySelector('.af-nb-text').textContent = String(text || '');
      bigEl.style.display = 'block';
      if (bigTimer) clearTimeout(bigTimer);
      bigTimer = setTimeout(hideBig, 6000);
    } catch (e) { /* 隔离 */ }
  }
  function hideBig() {
    if (bigEl) bigEl.style.display = 'none';
    if (bigTimer) { clearTimeout(bigTimer); bigTimer = null; }
  }
  hideBig._af = true;
  /** level: 'small' | 'mid' | 'big'；mid 复用 toast（同屏 ≤3、瞬时节点不占常驻预算） */
  AFUI.notify = function (level, msg, opts) {
    if (!msg) return;
    const text = String(msg);
    try {
      if (level === 'small') { statusLine(text); return; }
      if (level === 'big') { bigNotify((opts && opts.title) || '值得记一笔', text); return; }
      toast(text, (opts && opts.type) || 'info');
    } catch (e) { /* 隔离：反馈层失败不影响游戏 */ }
  };

  // ---------- 引导：全局监听立即安装；rail 自动收拢等 body 就绪 ----------
  try {
    installGlobals();
    const bootRail = () => {
      // 面板由 agentfarm 在游戏初始化后才注入 —— 用 body 的 childList 变化等它们出现，
      // 出现即同步一次并解绑（不轮询、不常驻定时器）。之后只靠 resize 触发。
      let mo = null;
      const resolved = () => !!document.getElementById('af-agent-btn');
      const trySync = () => {
        railSync();
        if (resolved()) { try { if (mo) mo.disconnect(); } catch (e) { /* ignore */ } }
      };
      trySync();
      try {
        mo = new MutationObserver(trySync);
        mo.observe(document.body, { childList: true });
      } catch (e) { /* 无 MutationObserver：只用 resize */ }
      window.addEventListener('resize', () => {
        clearTimeout(railState.timer);
        railState.timer = setTimeout(railSync, 120);
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootRail, { once: true });
    else bootRail();
  } catch (e) { /* 隔离：AFUI 初始化失败不影响游戏 */ }
})();
