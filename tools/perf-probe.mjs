#!/usr/bin/env node
// tools/perf-probe.mjs —— 客户端性能采集探针（P2-1 测量优先）
//
// 六项采集：
//   1) 冷启动可操作（HTML ready → 首帧 → 玩家节点可控，分阶段打点）
//   2) 进村时间（点开始 → 玩家节点出现）
//   3) FPS（游戏中采样 10s，P50/P5/最低）
//   4) JS heap used（进村前后）
//   5) 主线程长任务（PerformanceObserver longtask 累计+最长）
//   6) WS 消息（hook WebSocket 按 t 分桶 top5 条数/字节）
//
// 用法：
//   node tools/perf-probe.mjs --url http://127.0.0.1:18160 --runs 3
//   node tools/perf-probe.mjs --url ... --account perfA --fps-s 10 --timeout 90
//
// 引擎：优先 playwright（自动探测本地/全局/mcp 嵌套安装）；不可用则 CDP 直连
// （headless Chrome --remote-debugging-port，参考 tools/cdp.mjs 写法）。
// 输出：结构化表格到 stdout；JSON 明细落 --out 目录（默认 tools/.perf-out）。

import { execSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// ---------------- 参数 ----------------
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const URL_ = opt('url', 'http://127.0.0.1:18160/');
const RUNS = Math.max(1, Number(opt('runs', '3')));
const ACC = opt('account', 'perf' + process.pid);
const FPS_S = Math.max(3, Number(opt('fps-s', '10')));
const TIMEOUT_MS = Math.max(20, Number(opt('timeout', '90'))) * 1000;
const OUTDIR = path.resolve(opt('out', path.join(HERE, '.perf-out')));
mkdirSync(OUTDIR, { recursive: true });

// ---------------- playwright 探测 ----------------
async function loadPlaywright() {
  const tries = [];
  try { tries.push(() => require('playwright')); } catch (e) { /* ignore */ }
  // 全局 npm root（本机：D:\npm-global\node_modules）
  try {
    const g = String(execSync('npm root -g', { encoding: 'utf8' }).trim()).replace(/[\\/]+$/, '');
    const mcpNested = path.join(g, '@playwright', 'mcp', 'node_modules', 'playwright');
    if (existsSync(mcpNested)) tries.push(() => require(mcpNested));
  } catch (e) { /* ignore */ }
  for (const t of tries) {
    try { const mod = t(); if (mod && mod.chromium) return mod; } catch (e) { /* next */ }
  }
  return null;
}

// ---------------- 页面内 init 脚本（WS hook / 长任务 / paint / 导航打点） ----------------
const INIT_SCRIPT = `
(() => {
  if (window.__AF_PROBE_INIT__) return; window.__AF_PROBE_INIT__ = true;
  // ---- WS hook（按 t 分桶；in=收 / out=发） ----
  window.__AF_WS_LOG__ = [];
  const enc = new TextEncoder();
  const byteLen = (d) => d instanceof Blob ? d.size
    : (typeof d === 'string' ? enc.encode(d).length
    : (d && d.byteLength) || (d && d.length) || 0);
  const extractT = (d) => { try { const j = typeof d === 'string' ? JSON.parse(d) : (d && d.__afJson); if (j && j.t != null) return String(j.t); } catch (e) {} return '(no-t)'; };
  const rec = (t, bytes, dir) => {
    const L = window.__AF_WS_LOG__;
    if (L.length > 60000) L.shift();
    L.push({ t, bytes: bytes || 0, dir: dir || 'in', at: performance.now() });
  };
  const origAEL = WebSocket.prototype.addEventListener;
  WebSocket.prototype.addEventListener = function (type, cb, opts) {
    if (type === 'message' && typeof cb === 'function') {
      const wrapped = (ev) => { try { rec(extractT(ev.data), byteLen(ev.data), 'in'); } catch (e) {} return cb.apply(this, arguments); };
      return origAEL.call(this, type, wrapped, opts);
    }
    return origAEL.call(this, type, cb, opts);
  };
  const origSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    try { rec(extractT(data), byteLen(data), 'out'); } catch (e) {}
    return origSend.call(this, data);
  };
  // onmessage 赋值拦截：实例级 accessor 记录后经 addEventListener 旁路转发（语义等价分发）
  try {
    Object.defineProperty(WebSocket.prototype, 'onmessage', {
      configurable: true,
      get() { return this.__afOnMsg || null; },
      set(fn) {
        this.__afOnMsg = typeof fn === 'function' ? fn : null;
        try { this.removeEventListener('message', this.__afFwd); } catch (e) {}
        if (fn) this.__afFwd = (ev) => { try { rec(extractT(ev.data), byteLen(ev.data), 'in'); } catch (e) {} return fn.apply(this, arguments); };
        if (fn) this.addEventListener('message', this.__afFwd);
      },
    });
  } catch (e) {}
  // ---- 长任务 + paint + 导航 ----
  window.__AF_LONGTASKS__ = [];
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__AF_LONGTASKS__.push({ dur: e.duration, at: e.startTime }); })
      .observe({ type: 'longtask', buffered: true });
  } catch (e) {}
  window.__AF_PAINT__ = [];
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__AF_PAINT__.push({ name: e.name, at: e.startTime }); })
      .observe({ type: 'paint', buffered: true });
  } catch (e) {}
})();
`;

const VILLAGE_READY = `(() => {
  // 玩家节点可控：世界 UI 注入（afEnterWorldUIForce 只在玩家节点 activeInHierarchy 后跑）
  if (document.getElementById('af-hud')) return true;
  try {
    const mods = window.__AF_MODS__ || {};
    const App = mods['Application'] && mods['Application'].exports;
    const inst = App && App.default && App.default.getIns && App.default.getIns();
    if (inst && inst.playerNode && inst.playerNode.isValid && inst.playerNode.activeInHierarchy) return true;
  } catch (e) {}
  return false;
})()`;

const FPS_SCRIPT = `new Promise((resolve) => {
  // 优先游戏循环帧（cc.director EVENT_AFTER_UPDATE）—— headless 下 rAF 无上限，不代表游戏 FPS
  if (window.cc && window.cc.director && window.cc.Director) {
    const d = window.cc.director;
    const DE = window.cc.Director.EVENT_AFTER_UPDATE;
    const samples = []; let last = performance.now(); let n = 0;
    const tick = () => {
      const now = performance.now();
      samples.push(now - last); last = now; n++;
      if (n >= ${FPS_S * 120}) { d.off(DE, tick); resolve(samples); return; }
    };
    d.on(DE, tick);
    setTimeout(() => { d.off(DE, tick); resolve(samples); }, ${FPS_S * 1000} + 2000);
    return;
  }
  const samples = [];
  let last = performance.now();
  let n = 0;
  function tick(now) {
    samples.push(now - last); last = now; n++;
    if (n >= ${FPS_S * 60}) { resolve(samples); return; }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})`;

// ---------------- 引擎封装：playwright / CDP ----------------
async function openPlaywrightPage(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(INIT_SCRIPT);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  return {
    kind: 'playwright',
    async goto() { await page.goto(URL_, { waitUntil: 'commit', timeout: TIMEOUT_MS }); },
    async eval(js, timeoutMs) {
      const r = await page.evaluate(js, { timeout: timeoutMs || 8000 });
      if (r && r.__err) throw new Error(r.__err);
      return r;
    },
    async click(sel) { await page.click(sel, { timeout: 8000 }); },
    async fill(sel, v) { await page.fill(sel, v, { timeout: 8000 }); },
    async waitFor(predJs, timeoutMs) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const ok = await page.evaluate(predJs);
        if (ok) return Date.now() - t0;
        await page.waitForTimeout(200);
      }
      return -1;
    },
    errors,
    async close() { await ctx.close().catch(() => {}); },
  };
}

async function openCdpPage() {
  // CDP 直连兜底：headless Chrome + --remote-debugging-port
  const WebSocket = (await import('ws')).default;
  const PORT = 19222 + Math.floor(Math.random() * 500);
  const profileDir = path.join(OUTDIR, 'chrome-profile-' + process.pid);
  const chromeBin = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
  if (!chromeBin) throw new Error('CDP 兜底失败：找不到 Chrome/Edge 可执行文件');
  const proc = spawn(chromeBin, [
    '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-dev-shm-usage', '--window-size=1280,800', '--remote-allow-origins=*',
    'about:blank',
  ], { stdio: 'ignore', detached: false });
  // 等 DevTools 端口就绪
  let wsUrl = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page0 = list.find((p) => p.type === 'page');
      if (page0) { wsUrl = page0.webSocketDebuggerUrl; break; }
    } catch (e) { /* retry */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!wsUrl) { proc.kill(); throw new Error('CDP 端口未就绪'); }
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method) events.push(m);
  });
  const send = (method, params) => new Promise((res) => {
    const mid = ++id; pending.set(mid, (m) => res(m.result || m));
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evalJs = async (expression, timeoutMs) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, timeout: timeoutMs || 8000 });
    if (r && r.exceptionDetails) throw new Error((r.exceptionDetails.exception || {}).description || 'js error');
    return r && r.result ? r.result.value : undefined;
  };
  await send('Page.enable', {});
  await send('Runtime.enable', {});
  await send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_SCRIPT });
  await send('Page.navigate', { url: URL_ });
  return {
    kind: 'cdp',
    async goto() { /* navigate 已发出，等 load 事件 */ },
    async eval(js, timeoutMs) { return await evalJs(js, timeoutMs); },
    async click(sel) {
      const r = await evalJs(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`);
      if (!r) throw new Error('click 未命中: ' + sel);
    },
    async fill(sel, v) {
      const r = await evalJs(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return false;
        el.value = ${JSON.stringify(v)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      if (!r) throw new Error('fill 未命中: ' + sel);
    },
    async waitFor(predJs, timeoutMs) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        try { const ok = await evalJs(predJs); if (ok) return Date.now() - t0; } catch (e) { /* retry */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      return -1;
    },
    errors: [],
    async close() { try { await send('Browser.close', {}); } catch (e) {} try { ws.close(); } catch (e) {} proc.kill(); },
  };
}

// ---------------- 采集 ----------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function registerAccount(base) {
  const uname = ACC + '-' + Math.floor(Math.random() * 100000);
  const post = (path, body) => fetch(base.replace(/\/+$/, '') + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // 与原版客户端一致：login 401（不存在）→ 自动 register
  let r = await post('/af/login', { username: uname, password: '1234' });
  if (r.status === 401) r = await post('/af/register', { username: uname, password: '1234' });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.token) throw new Error('注册失败 HTTP ' + r.status + ' ' + JSON.stringify(j || {}).slice(0, 200));
  return uname;
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

async function collectRun(runIdx, uname) {
  let page;
  let exitNote = '';
  try {
    const pw = await loadPlaywright();
    if (pw) {
      let browser = null;
      for (const chan of ['msedge', 'chrome']) {
        try { browser = await pw.chromium.launch({ channel: chan, headless: true }); break; }
        catch (e) { /* 下一 channel */ }
      }
      if (!browser) browser = await pw.chromium.launch({ headless: true });
      page = await openPlaywrightPage(browser);
      page.__browser = browser;
      exitNote = 'playwright';
    } else {
      page = await openCdpPage();
      exitNote = 'cdp';
    }
  } catch (ePW) {
    // playwright 不可用/启动失败 → CDP 直连兜底
    try {
      page = await openCdpPage();
      exitNote = 'cdp';
    } catch (eCDP) {
      throw ePW;
    }
  }
  const T = {};
  try {
    // 1) 冷启动：goto（commit） → 登录外壳就绪（先点「进入村庄」再输账号）
    const t0 = Date.now();
    await page.goto();
    const shellWait = await page.waitFor(`!!document.getElementById('af-enter-btn')`, TIMEOUT_MS);
    if (shellWait < 0) throw new Error('登录外壳未出现（超时）');
    const tShell = Date.now();
    await page.click('#af-enter-btn');
    const loginWait = await page.waitFor(`!!(document.getElementById('af-login-btn') && document.getElementById('af-user'))`, TIMEOUT_MS);
    if (loginWait < 0) throw new Error('登录表单未出现（超时）');
    T.tNavStartToLoginShown = tShell - t0 + loginWait;
    T.heapBefore = await page.eval(`(() => (performance.memory ? performance.memory.usedJSHeapSize : null))()`) || 0;

    // 2) 点开始（登录/注册）→ 玩家节点出现
    await page.fill('#af-user', uname);
    await page.fill('#af-pass', '1234');
    const tClick = Date.now();
    await page.click('#af-login-btn');
    T.atLoginClick = await page.eval(`performance.now()`);
    // 2.5) 原版进村链：标题页「开始游戏」→ 存档面板 → 点槽（新号弹改名 → 确定）
    //     （agent-vis-assert.mjs 实测食谱：ClickEvent.emit + 组件 onClick/onBtnSure 直调）
    const dismissOverlays = `(() => {
      const texts = ['稍后再说', '✕', '关闭'];
      for (const t of texts) {
        const el = [...document.querySelectorAll('button, .x, [data-act="back"]')].find(e => (e.innerText || '').trim() === t && e.offsetParent !== null);
        if (el) { el.click(); return t; }
      }
      return null;
    })()`;
    await page.eval(dismissOverlays).catch(() => {});
    const fireStart = `(() => {
      try {
        const scene = cc.director.getRunningScene ? cc.director.getRunningScene() : cc.director.getScene();
        if (!scene) return 'no-scene';
        let hit = null;
        scene.walk(n => { if (hit || !n.activeInHierarchy) return; const lb = n.getComponent && n.getComponent(cc.Label); if (lb && /开始游戏/.test(lb.string || '')) hit = n; });
        if (!hit) return 'label-not-found';
        let node = hit;
        for (let i = 0; i < 5 && node; i++) {
          const btn = node.getComponent && node.getComponent(cc.Button);
          if (btn) {
            const evs = btn.clickEvents || [];
            if (!evs.length) return 'no-click-events';
            let n = 0;
            for (const ce of evs) { try { ce.emit([btn]); n++; } catch (e) { return 'emit-err'; } }
            return 'fired=' + n + '/' + evs.length;
          }
          node = node.parent;
        }
        return 'no-button-ancestor';
      } catch (e) { return 'err ' + String(e.message).slice(0, 50); }
    })()`;
    let startFired = null;
    const tTitle = Date.now();
    for (let i = 0; i < 60 && !startFired; i++) {
      await sleep(2000);
      await page.eval(dismissOverlays).catch(() => {});
      startFired = await page.eval(fireStart).catch(() => 'eval-err');
      if (String(startFired).startsWith('fired')) break;
    }
    if (!String(startFired).startsWith('fired')) throw new Error('标题页「开始游戏」未触发: ' + startFired);
    T.tClickToTitle = Date.now() - tClick;
    // 2.6) 存档槽：组件 onClick 直调（新号弹 UiRename → onBtnSure）
    let enterState = 'no-slot';
    for (let i = 0; i < 90 && enterState !== 'started'; i++) {
      await sleep(2000);
      enterState = await page.eval(`(() => {
        try {
          const scene = cc.director.getRunningScene ? cc.director.getRunningScene() : cc.director.getScene();
          if (!scene) return 'no-scene';
          let slot = null;
          scene.walk(n => { if (!slot && n.activeInHierarchy && /^storageItem1$/.test(n.name)) slot = n; });
          if (!slot) return 'no-slot';
          for (const c of (slot.getComponents(cc.Component) || [])) {
            if (c && typeof c.onClick === 'function' && typeof c.storageKey === 'number') {
              c.onClick({ getButton: () => cc.Event.EventMouse.BUTTON_LEFT });
              let rn = null;
              scene.walk(n => { if (!rn && n.name === 'UiRename' && n.activeInHierarchy) rn = n; });
              if (rn) {
                for (const c2 of (rn.getComponents(cc.Component) || [])) {
                  if (c2 && typeof c2.onBtnSure === 'function') {
                    try { if (c2.editBoxName && !c2.editBoxName.string) c2.editBoxName.string = 'perf'; } catch (e) {}
                    c2.onBtnSure();
                    return 'started';
                  }
                }
                return 'rename-open';
              }
              return 'started';
            }
          }
          return 'no-slot-comp';
        } catch (e) { return 'err ' + String(e.message).slice(0, 50); }
      })()`).catch(() => 'err');
      if (enterState === 'started') break;
      // 面板未出现时重发「开始游戏」（原版处理器依赖异步资源，首发可能空打）
      if (enterState === 'no-slot' || enterState === 'no-slot-comp') {
        await page.eval(dismissOverlays).catch(() => {});
        await page.eval(fireStart).catch(() => {});
      }
    }
    if (enterState !== 'started') throw new Error('存档槽进入失败: ' + enterState);
    const enterWait = await page.waitFor(VILLAGE_READY, TIMEOUT_MS);
    if (enterWait < 0) throw new Error('进村超时：玩家节点未就绪');
    T.atVillage = await page.eval(`performance.now()`);
    T.tClickToVillage = enterWait;
    T.tNavStartToVillage = tClick - t0 + enterWait;

    // 等 HUD 完整 + 加载覆盖层收起（再给 1.5s 稳定）
    await page.waitFor(`(() => {
      const l = document.getElementById('af-load');
      return !l || l.style.display === 'none';
    })()`, 8000);
    await sleep(1500);

    // 3) FPS 采样
    const samples = await page.eval(FPS_SCRIPT, FPS_S * 1000 + 8000);
    const fpsArr = samples.map((d) => 1000 / d).sort((a, b) => a - b);
    T.fps = { p50: Math.round(pct(fpsArr, 50)), p5: Math.round(pct(fpsArr, 5)), min: Math.round(fpsArr[0]), n: fpsArr.length };

    // 4) heap after
    T.heapAfter = await page.eval(`(() => (performance.memory ? performance.memory.usedJSHeapSize : null))()`) || 0;

    // 5) longtask
    const lt = await page.eval(`(() => window.__AF_LONGTASKS__ || [])()`);
    T.longTask = {
      count: lt.length,
      totalMs: Math.round(lt.reduce((a, b) => a + b.dur, 0)),
      maxMs: lt.length ? Math.round(Math.max(...lt.map((x) => x.dur))) : 0,
      atsMs: lt.map((x) => Math.round(x.at)),
    };

    // 6) WS 分桶
    const wsDiag = await page.eval(`(() => ({
      initFlag: !!window.__AF_PROBE_INIT__,
      rawLen: (window.__AF_WS_LOG__ || []).length,
      sendHooked: WebSocket.prototype.send.toString().includes('__AF_WS_LOG__'),
      aelHooked: WebSocket.prototype.addEventListener.toString().includes('__AF_WS_LOG__'),
    }))()`).catch(() => null);
    const wsLog = await page.eval(`(() => window.__AF_WS_LOG__ || [])()`);
    const inbound = wsLog.filter((m) => m.dir === 'in');
    const bucketCnt = new Map(), bucketBytes = new Map();
    for (const m of inbound) {
      bucketCnt.set(m.t, (bucketCnt.get(m.t) || 0) + 1);
      bucketBytes.set(m.t, (bucketBytes.get(m.t) || 0) + m.bytes);
    }
    const topCnt = [...bucketCnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const topBytes = [...bucketBytes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const maxSingle = inbound.length ? Math.max(...inbound.map((m) => m.bytes)) : 0;
    T.ws = {
      inboundCount: inbound.length,
      outboundCount: wsLog.filter((m) => m.dir === 'out').length,
      topCount: topCnt,
      topBytes: topBytes,
      maxSingleBytes: maxSingle,
    };
    T.wsDiag = wsDiag;

    // 分阶段打点（navigation/paint 条目）
    const nav = await page.eval(`(() => { const n = performance.getEntriesByType('navigation')[0]; if (!n) return null; return { domContentLoaded: n.domContentLoadedEventEnd, load: n.loadEventEnd, responseEnd: n.responseEnd, start: n.startTime }; })()`);
    const paint = await page.eval(`(() => window.__AF_PAINT__ || [])()`);
    T.timing = {
      htmlReadyMs: nav ? Math.round(nav.domContentLoaded) : null,
      loadMs: nav ? Math.round(nav.load) : null,
      firstPaintMs: paint.find((p) => p.name === 'first-contentful-paint') ? Math.round(paint.find((p) => p.name === 'first-contentful-paint').at) : (paint[0] ? Math.round(paint[0].at) : null),
      firstPaintName: paint[0] ? paint[0].name : null,
    };
    T.pageErrors = page.errors.slice(0, 10);
    T.engine = exitNote;
    return T;
  } finally {
    if (page) { await page.close().catch(() => {}); if (page.__browser) await page.__browser.close().catch(() => {}); }
  }
}

function fmtBytes(n) {
  if (n == null) return '-';
  if (n < 1024) return n + 'B';
  if (n < 1048576) return (n / 1024).toFixed(1) + 'KB';
  return (n / 1048576).toFixed(2) + 'MB';
}

function renderReport(runs) {
  const lines = [];
  lines.push('==============================================================');
  lines.push(` perf-probe @ ${URL_}  ·  ${runs.length} run(s)  ·  account=${ACC}  ·  engine=${runs[0] ? runs[0].engine : '?'}`);
  lines.push('==============================================================');
  const med = (k, f) => { const vals = runs.map((r) => f(r[k])).filter((v) => v != null); return vals.length ? vals.sort((a, b) => a - b)[Math.floor((vals.length - 1) / 2)] : null; };
  const all = [];
  for (const r of runs) {
    lines.push('--------------------------------------------------------------');
    lines.push(` run ${runs.indexOf(r) + 1}（引擎 ${r.engine}）`);
    lines.push(` 冷启动: HTML ready(DCL) ${r.timing.htmlReadyMs ?? '-'}ms · 首帧(first-contentful-paint) ${r.timing.firstPaintMs ?? '-'}ms(${r.timing.firstPaintName || '-'}) · navStart→登录页 ${Math.round(r.tNavStartToLoginShown)}ms`);
    lines.push(` 冷启动可操作(navStart→玩家节点可控): ${Math.round(r.tNavStartToVillage)}ms  [目标 ≤15000ms]`);
    lines.push(` 进村(点开始→玩家节点出现): ${Math.round(r.tClickToVillage)}ms  [目标 ≤5000ms]  (登录→标题页 ${Math.round(r.tClickToTitle)}ms)`);
    lines.push(` FPS(${r.fps.n}帧/${FPS_S}s): P50 ${r.fps.p50} · P5 ${r.fps.p5} · 最低 ${r.fps.min}  [目标 P50≥55]`);
    lines.push(` Heap: 登录前 ${(r.heapBefore / 1048576).toFixed(1)}MB → 进村后 ${(r.heapAfter / 1048576).toFixed(1)}MB  [目标 ≤200MB]`);
    lines.push(` LongTask: ${r.longTask.count}条 / 累计 ${r.longTask.totalMs}ms / 最长 ${r.longTask.maxMs}ms  [目标最长 ≤200ms]`);
    const w = r.ws;
    lines.push(` WS(in ${w.inboundCount}条/out ${w.outboundCount}条): 单条最大 ${fmtBytes(w.maxSingleBytes)} [目标 ≤64KB]`);
    lines.push(`   top5(条数): ${w.topCount.map(([t, c]) => `${t}×${c}`).join('  ') || '-'}`);
    lines.push(`   top5(字节): ${w.topBytes.map(([t, b]) => `${t}:${(b / 1024).toFixed(1)}KB`).join('  ') || '-'}`);
    if (r.pageErrors && r.pageErrors.length) lines.push(` 页面错误(前10): ${r.pageErrors.join(' | ').slice(0, 400)}`);
    all.push(r);
  }
  lines.push('--------------------------------------------------------------');
  lines.push(' 中位数(多 run): ');
  lines.push(` 冷启动可操作: ${Math.round(med('tNavStartToVillage', (v) => v))}ms`);
  lines.push(` 进村: ${Math.round(med('tClickToVillage', (v) => v))}ms`);
  lines.push(` FPS P50/P5/min: ${med('fps', (f) => f.p50)} / ${med('fps', (f) => f.p5)} / ${med('fps', (f) => f.min)}`);
  lines.push(` Heap 进村后: ${med('heapAfter', (v) => (v / 1048576).toFixed(1) + 'MB')}`);
  lines.push(` LongTask 最长: ${med('longTask', (l) => l.maxMs)}ms`);
  lines.push(` WS 单条最大: ${fmtBytes(med('ws', (w) => w.maxSingleBytes))}`);
  lines.push('==============================================================');
  return lines.join('\n');
}

// ---------------- main ----------------
const base = URL_.replace(/\/+$/, '');
const uname = await registerAccount(base);
const runs = [];
for (let i = 0; i < RUNS; i++) {
  const t = Date.now();
  try {
    runs.push(await collectRun(i + 1, uname));
    console.log(`[perf-probe] run ${i + 1}/${RUNS} 完成（${Date.now() - t}ms）`);
  } catch (e) {
    console.error(`[perf-probe] run ${i + 1} 失败：${e && e.message}`);
    if (i === 0) { console.error('[perf-probe] 首 run 即失败，中止（服务端未就绪或页面异常）'); process.exit(1); }
  }
}
if (!runs.length) process.exit(1);
console.log(renderReport(runs));
writeFileSync(path.join(OUTDIR, `perf-probe-${Date.now()}.json`), JSON.stringify({ url: URL_, account: uname, runs, generatedAt: new Date().toISOString() }, null, 2));
console.log(`[perf-probe] JSON 明细: ${path.join(OUTDIR, `perf-probe-${Date.now()}.json`)}`);
