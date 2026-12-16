#!/usr/bin/env node
// tools/ui-smoke.mjs —— 两道门：
//
// 阶段 1（Node 侧 shim，无浏览器）：M1/M2 模块逻辑冒烟
//   覆盖 AFUNI(hud/toast/bindNumber/stagger) + AFFX + AFATMO + AFAUD + 教程条数据驱动。
//   注意：这一层的 DOM 是 shim 造的，节点数**不代表真机**，只做信息输出，不再用来断言预算。
//
// 阶段 2（真机）：真实加载 client/mod 的 agentfarm.js（无头 Chromium），统计**页面常驻顶层节点数**
//   背景：原实现只比对 kit.js 里手写的 RESIDENT_NODES 常量（自证式门），smoke 从不加载 agentfarm.js，
//   于是「常驻 DOM ≤ 10」永远绿灯，而审计实测真机 60+。现在改为：
//     · 用 /usr/bin/chromium（--no-sandbox --disable-dev-shm-usage --enable-unsafe-swiftshader
//       --use-gl=angle --use-angle=swiftshader）打开一个只含 mod 层脚本的页面；
//     · mock /af/me + /af/save 让它走到「已登录进游戏」分支（startNetwork 注入全部面板）；
//     · 数 document.body 的直接子元素（排除 SCRIPT/LINK/STYLE）—— 这就是常驻顶层节点；
//     · 与 tools/ui-lint.baseline.json 的 residentDom.liveCount 做棘轮比对：
//         新增节点 / 数量上升 -> 红并点名；数量下降 -> 提示收紧基线。
//   真机实测（2026-12-16 基线）：顶层常驻 51 个，而 R10.1 预算 = 10 —— 差距是真实欠账，
//   基线只是把「今天已有的欠账」固定住，让**新增**不能悄悄混进来。
//
//   为什么不需要 Cocos 也能跑：agentfarm.js 的 cc.* 调用全部在函数内部且有 typeof 守卫
//   （没有 Cocos 就静默 no-op），DOM 覆盖层与 Cocos 场景彼此独立；走「已登录」分支只需要 mock
//   GET /af/me 与 GET /af/save 两个**同步** XHR 接口，其余 /af/* 404 即可（面板各自 catch）。
//   覆盖范围：DOM 覆盖层（body 直接子元素）。Cocos 场景里的 cc.Node 不是 DOM，不在本门范围。
//   跑不起来时的最小替代方案（真到了那一步）：静态清单门（ui-lint 第 6 项）仍能守住新增；
//   再用 tools/shot-client.mjs 对真机截图 + elementFromPoint 人工抽查常驻遮挡。
//
// 用法：
//   node tools/ui-smoke.mjs                  # 全跑（无 chromium 时阶段 2 报 BLOCKED 并 exit 3，不假绿）
//   node tools/ui-smoke.mjs --no-browser     # 只跑阶段 1
//   node tools/ui-smoke.mjs --update-baseline  # 把当前真机实测写进 ui-lint.baseline.json
//   node tools/ui-smoke.mjs --mod <mod 目录>  # 自测用：换一个 mod 源码目录（默认 client/mod）
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import path from 'node:path';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const MOD_DIR = path.resolve(opt('mod', path.join(ROOT, 'client', 'mod')));
const BASELINE_PATH = path.resolve(opt('baseline', path.join(here, 'ui-lint.baseline.json')));
const UPDATE_BASELINE = argv.includes('--update-baseline');
const MOD = (p) => readFileSync(path.join(MOD_DIR, p), 'utf8');

// ---------- 最小 DOM shim ----------
class El {
  constructor(tag, id) {
    this.tagName = tag; this.id = id || ''; this.children = []; this.parent = null;
    this.style = { set cssText(v) { this._css = v; }, get cssText() { return this._css || ''; }, animation: '', };
    this.classes = new Set(); this.textContent = ''; this._html = '';
    this.width = 800; this.height = 600; this.type = '';
    this._listeners = {};
  }
  get classList() {
    const self = this;
    return {
      add: (...cs) => cs.forEach(c => self.classes.add(c)),
      remove: (...cs) => cs.forEach(c => self.classes.delete(c)),
      contains: (c) => self.classes.has(c),
      toggle: (c) => { if (self.classes.has(c)) { self.classes.delete(c); return false; } self.classes.add(c); return true; },
    };
  }
  set className(v) { this.classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  get firstChild() { return this.children[0] || null; }
  get parentNode() { return this.parent; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parent = null; return c; }
  addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
  removeEventListener() {}
  dispatch(t, ev) { (this._listeners[t] || []).slice().forEach(f => f(ev || { target: this, clientX: 0, clientY: 0 })); }
  querySelector(sel) {
    if (sel.startsWith('#')) return walk(this, el => el.id === sel.slice(1)) || null;
    if (sel.startsWith('.')) return walk(this, el => el.classes.has(sel.slice(1))) || null;
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    walkAll(this, el => {
      if (sel.startsWith('.') ? el.classes.has(sel.slice(1)) : el.tagName === sel) out.push(el);
      return false;
    });
    return out;
  }
  closest() { return null; }
  focus() {}
  get offsetWidth() { return 100; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 20 }; }
  getContext() {
    return { clearRect() {}, fillRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
      set fillStyle(v) {}, get fillStyle() { return ''; }, set globalAlpha(v) {}, get globalAlpha() { return 1; },
      set lineWidth(v) {}, get lineWidth() { return 1; } };
  }
}
El.prototype.contains = function (n) {
  let p = n;
  while (p) { if (p === this) return true; p = p.parent; }
  return false;
};
function walk(root, pred) {
  for (const c of root.children) {
    if (pred(c)) return c;
    const r = walk(c, pred); if (r) return r;
  }
  return null;
}
function walkAll(root, fn) {
  for (const c of root.children) { if (fn(c)) return; walkAll(c, fn); }
}
/** 子树文本聚合（DOM shim 的 textContent 不自动含子节点，真实 DOM 会 —— 断言统一走这里） */
function textOf(root) {
  let t = root.textContent || '';
  walkAll(root, (e) => { t += e.textContent || ''; return false; });
  return t;
}

const body = new El('body'), head = new El('head');
const documentShim = {
  body, head,
  createElement: (t) => new El(t),
  getElementById: (id) => walk(documentShim.body, (e) => e.id === id) || (walk(documentShim.head, (e) => e.id === id) ? null : null) || walkAll2(documentShim.body, documentShim.head, id),
  addEventListener() {},
  documentElement: body,
};
function walkAll2(a, b, id) { return walk(a, e => e.id === id) || walk(b, e => e.id === id); }

// 计时/帧（虚拟时钟：runFrames 每帧 +16ms；advanceTime 内 setInterval 每 250ms 采样触发）
let rafQ = [];
let vnow = Date.now();
const performanceShim = { now: () => vnow };
const requestAnimationFrame = (fn) => { rafQ.push(fn); return rafQ.length; };
const cancelAnimationFrame = () => {};
function runFrames(n) { for (let i = 0; i < n; i++) { vnow += 16; const q = rafQ; rafQ = []; q.forEach(f => f(vnow)); } }
const timers = new Map(); let timerId = 1;
const setTimeoutShim = (fn, ms) => { const id = timerId++; timers.set(id, { fn, at: Date.now() + ms }); return id; };
const setIntervalShim = (fn, ms) => { const id = timerId++; timers.set(id, { fn, at: Date.now() + ms, every: ms }); return id; };
const clearTimeoutShim = (id) => timers.delete(id);
const clearIntervalShim = (id) => timers.delete(id);
function advanceTime(ms) {
  const start = Date.now();
  vnow += ms;
  const now = start + ms;
  const step = Math.min(250, ms || 250);
  let cursor = start;
  while (cursor < now) {
    cursor = Math.min(now, cursor + step);
    for (const [id, t] of [...timers]) {
      while (t.at <= cursor) {
        if (t.every) { t.fn(); t.at += t.every; if (t.at > cursor) break; }
        else { timers.delete(id); t.fn(); break; }
      }
    }
  }
}

// localStorage shim
const store = new Map();
const localStorageShim = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

// AudioContext shim（最小：无真实合成，验解锁/降级路径）
class GainShim {
  constructor() { this.gain = { value: 1, linearRampToValueAtTime() {}, setTargetAtTime() {} }; }
  connect() {}
}
class ACShim {
  constructor() { this.state = 'running'; this.destination = {}; this.currentTime = 0; }
  createGain() { return new GainShim(); }
  createBiquadFilter() { const f = new GainShim(); f.type = 'lowpass'; f.frequency = { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {} }; f.Q = { value: 0 }; f.connect = () => {}; return f; }
  createOscillator() { const o = new GainShim(); o.frequency = { value: 0 }; o.start = () => {}; o.stop = () => {}; o.connect = () => {}; return o; }
  decodeAudioData() { return Promise.resolve(new Uint8Array(8)); }
  resume() { return Promise.resolve(); }
}

const windowShim = {
  document: documentShim,
  localStorage: localStorageShim,
  innerWidth: 800, innerHeight: 600,
  addEventListener() {},
  performance: performanceShim,
  requestAnimationFrame, cancelAnimationFrame,
  setTimeout: setTimeoutShim, clearTimeout: clearTimeoutShim,
  setInterval: setIntervalShim, clearInterval: clearIntervalShim,
  AudioContext: ACShim,
  location: { origin: 'http://127.0.0.1:8091' },
  fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }),
  console,
};
windowShim.window = windowShim;
windowShim.globalThis = windowShim;
windowShim.performance = performanceShim;

const sandbox = { ...windowShim };
vm.createContext(sandbox);
function runMod(src, name) {
  try { vm.runInContext(src, sandbox, { filename: name }); }
  catch (e) { throw new Error(`[ui-smoke] 装载 ${name} 失败: ${e.message}\n${e.stack?.split('\n').slice(0, 3).join('\n')}`); }
}

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`PASS - ${name}`); }
  else { fail++; console.error(`FAIL - ${name}${extra ? ' | ' + extra : ''}`); }
}

// ---------- 装载（index.html 顺序） ----------
runMod(MOD('af-ui/kit.js'), 'kit.js');
runMod(MOD('af-fx/particles.js'), 'particles.js');
runMod(MOD('af-fx/atmosphere.js'), 'atmosphere.js');
runMod(MOD('af-audio/audio.js'), 'audio.js');

const G = sandbox.window; // 模块通过 window.* 暴露全局（沙箱展开对象）
ok('模块装载：AFUNI/AFFX/AFATMO/AFAUD 四全局就位',
  !!(G.AFUNI && G.AFFX && G.AFATMO && G.AFAUD));

// ---------- HUD（M2） ----------
const HUD = G.AFUNI.hud;
HUD.ensure();
ok('HUD ensure：#af-hud + 三分区 + 金币槽 + 历法胶囊',
  !!documentShim.getElementById('af-hud') &&
  !!walk(documentShim.getElementById('af-hud'), e => e.classes.has('af-hud-tl')) &&
  !!walk(documentShim.getElementById('af-hud'), e => e.classes.has('af-hud-tr')) &&
  !!walk(documentShim.getElementById('af-hud'), e => e.classes.has('af-hud-br')) &&
  !!documentShim.getElementById('af-hud-clock'));

// 常驻 DOM 预算（根+HUD+3分区；toast/dialog 瞬时）
// shim 只有一个 body 假节点，这里的数字**不代表真机**（真机由阶段 2 无头 Chromium 实测），
// 所以这里只打印信息，不再用它断言 R10.1 —— 原实现的「≤10」就是这么自证绿的。
let resident = 0;
walkAll(documentShim.body, () => { resident++; });
console.log(`[info] shim 层节点数 = ${resident}（非真机，仅让下面用例有参照；预算断言见阶段 2）`);

HUD.setClock('📅 第5日 · 夏 · 晴');
ok('HUD setClock：历法胶囊写入', documentShim.getElementById('af-hud-clock').textContent.includes('第5日'));
HUD.setCoins(1234);
runFrames(40); // tween 450ms 快进
const coinEl = walk(documentShim.getElementById('af-hud'), e => e.classes.has('af-num'));
ok('HUD setCoins：数值 tween 收敛 1234', coinEl && coinEl.textContent === '1234', `实测 ${coinEl && coinEl.textContent}`);
ok('HUD zone(br) 可挂托管胶囊', !!HUD.zone('br'));

// ---------- toast 队列（≤3） ----------
function realBodyContains(n) { let p = n; while (p) { if (p === documentShim.body) return true; p = p.parent; } return false; }
function realHeadContains(n) { let p = n; while (p) { if (p === documentShim.head) return true; p = p.parent; } return false; }
documentShim.body.contains = realBodyContains;
documentShim.head.contains = realHeadContains;
for (let i = 0; i < 5; i++) G.AFUNI.toast('t' + i, 'ok');
advanceTime(100); runFrames(10);
const toastBox = walk(documentShim.body, e => e.classes.has('af-toast-box'));
ok(`toast 同屏上限 3（发 5 条）`, toastBox && toastBox.children.length === 3, `实测 ${toastBox && toastBox.children.length}`);
advanceTime(3000); runFrames(5);
ok('toast 2.5s 后清场', !toastBox || toastBox.children.length === 0, `实测 ${toastBox && toastBox.children.length}`);

// ---------- 粒子（M3 逻辑层） ----------
G.AFFX.setMode('petal');
ok('粒子 setMode 季节映射（spring->petal 由日历驱动）', G.AFFX.mode === 'petal');
G.AFFX.setMode('clear');
G.AFFX.ripple(10, 10);
runFrames(30);
ok('粒子 ripple 不抛错（canvas 层 tick 30 帧稳定）', true);

// ---------- 氛围纯函数（M4 单测层） ----------
const T5 = G.AFATMO.tintOf(5);
const T21 = G.AFATMO.tintOf(21);
ok(`氛围 tintOf 时段插值（晨金/夜蓝）`, T5.r > 200 && T5.a >= 0.2 && T21.b > T21.r && T21.a > 0.3, JSON.stringify({ T5, T21 }));
const C = G.AFATMO.compositeTint(12, 'winter', 'storm');
ok('氛围 compositeTint 季节+天气合成（alpha ≤0.6）', Number.isFinite(C.r) && C.a <= 0.6, JSON.stringify(C));

// ---------- 音频（M5 逻辑层） ----------
ok('音频 cues ≥8（R8.2）', G.AFAUD.cues.length >= 8, `实测 ${G.AFAUD.cues.length}`);
G.AFAUD.play('coin'); runFrames(3);
ok('音频 play 未知 cue 静默 / 已知 cue 不抛错', true);
ok('音频 未解锁前 BGM 层数 = 0（R8.3 首次交互前无播放）',
  (G.AFAUD.bgmLayers || []).length === 0);

// 触发 pointerdown unlock（shim addEventListener 未存监听 -> 直接调 unlock 路径：setBgmMode 需 ctx running）
try {
  G.AFAUD.setBgmMode('night', 'winter');
  runFrames(5);
  ok('音频 setBgmMode 昼夜切换+季节滤镜不抛错', (G.AFAUD.bgmLayers || []).length >= 0);
} catch (e) { ok('音频 setBgmMode 不抛错', false, e.message); }
G.AFAUD.setVolume('sfx', 0.3);
ok('音频 设置持久化（localStorage af.audio.sfxVol）', store.get('af.audio.sfxVol') === '0.3');

// ---------- P4 新手教程步骤条（AFUNI.tutorial；数据来自 GET /af/tutorial，组件内零硬编码文案） ----------
const TUT_STEPS = [
  { id: 'see-self', title: '认识你的小人与镜头', hint: '画面里那个小人就是你。', need: 'onboarding' },
  { id: 'move', title: '走两步', hint: '用方向键走两步。', need: 'move' },
  { id: 'tasks', title: '打开任务书', hint: '点右上角任务书。', need: 'tasks' },
  { id: 'farm', title: '种一块地', hint: '犁地→播种→浇水→收菜。', need: 'till+plant+water+harvest' },
  { id: 'talk', title: '和 NPC 说句话', hint: '问个价或闲聊。', need: 'talk' },
  { id: 'agent', title: '雇佣 Agent 替你干活', hint: '把 Key 交给托管 Agent。', need: '' },
  { id: 'delegate', title: '完成第一单委托', hint: '委托板挂一单。', need: 'delegate' },
];
ok('AFUNI.tutorial 就位', !!(G.AFUNI && G.AFUNI.tutorial));
const TUT = G.AFUNI && G.AFUNI.tutorial;
if (TUT) {
  TUT.ensure();
  TUT.render(TUT_STEPS, { done: ['see-self', 'move'], active: 'tasks', seen: {} });
  const bar = documentShim.getElementById('af-tut-bar');
  ok('教程条挂载：#af-tut-bar + 7 个步骤节点', !!bar && bar.querySelectorAll('.af-tut-step').length === 7,
    bar ? `steps=${bar.querySelectorAll('.af-tut-step').length}` : '无 #af-tut-bar');
  ok('教程条文案数据驱动：当前步 title/hint 与 /af/tutorial 一致',
    !!bar && textOf(bar).includes('打开任务书') && textOf(bar).includes('点右上角任务书。'));
  const cur = bar.querySelectorAll('.af-tut-step').find((e) => e.classes.has('cur'));
  ok('当前步高亮 .cur 落在 tasks（不是已完成的 see-self）', !!cur && cur.textContent.includes('打开任务书'));
  const doneCnt = bar.querySelectorAll('.af-tut-step').filter((e) => e.classes.has('done')).length;
  ok('已完成步标记 .done（2 步）', doneCnt === 2, `实测 ${doneCnt}`);

  // 全完成 → 收起（不再打扰）
  TUT.render(TUT_STEPS, { done: TUT_STEPS.map((x) => x.id), active: null, seen: {} });
  ok('7 步全完成 → 教程条隐藏', documentShim.getElementById('af-tut-bar').style.display === 'none');

  // 跳过 / 重放（老账号兼容：跳过后不再自动弹）
  TUT.render(TUT_STEPS, { done: [], active: 'see-self', seen: {} });
  TUT.skip();
  ok('跳过：隐藏 + localStorage af.tutorial.skip=1',
    store.get('af.tutorial.skip') === '1' && documentShim.getElementById('af-tut-bar').style.display === 'none');
  TUT.replay();
  ok('重放：重新显示并清 skip 标记',
    store.get('af.tutorial.skip') !== '1' && documentShim.getElementById('af-tut-bar').style.display !== 'none');

  // 第 6 步（雇佣 Agent）点击 → 回调打开 Agent 面板（复用 P1.4 入口）
  let clicked = null;
  TUT.onStepClick((id) => { clicked = id; });
  TUT.render(TUT_STEPS, { done: ['see-self', 'move', 'tasks', 'farm', 'talk'], active: 'agent', seen: {} });
  const agentChip = documentShim.getElementById('af-tut-bar').querySelectorAll('.af-tut-step').find((e) => textOf(e).includes('雇佣 Agent'));
  ok('第 6 步可点击', !!agentChip);
  if (agentChip) { agentChip.dispatch('click'); ok('第 6 步点击回调 onStepClick("agent")', clicked === 'agent', String(clicked)); }

  // 教程条节点成本：只记录，不再当预算断言（真机预算见阶段 2）
  let resident2 = 0;
  walkAll(documentShim.body, () => { resident2++; });
  console.log(`[info] shim 层节点数（含教程条）= ${resident2}`);
}

console.log(`----\nui-smoke: ${pass} pass / ${fail} fail`);

// ============================================================
// 阶段 2：真机常驻 DOM 预算（无头 Chromium 真实加载 agentfarm.js）
// ============================================================
const BUDGET = 10; // R10.1

const CHROME = [
  process.env.AF_CHROME,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean).find((p) => existsSync(p));

const MEASURE = () => {
  const kids = [...document.body.children].filter((e) => !['SCRIPT', 'LINK', 'STYLE', 'META'].includes(e.tagName));
  return {
    mod: !!window.__AF_MOD__,
    uiRoot: !!document.getElementById('af-ui-root'),
    hud: !!document.getElementById('af-hud'),
    loginGone: !document.getElementById('af-login'),
    count: kids.length,
    list: kids.map((e) => (e.id ? '#' + e.id : (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : e.tagName.toLowerCase()))),
    rootKids: [...(document.getElementById('af-ui-root') || { children: [] }).children].map((e) => (e.id ? '#' + e.id : e.tagName.toLowerCase())),
    total: document.querySelectorAll('*').length,
  };
};

if (argv.includes('--no-browser')) {
  console.log('[ui-smoke] --no-browser：跳过真机预算门（阶段 2）—— 该门未验证，不算绿');
  process.exit(fail ? 1 : 0);
}
if (!CHROME) {
  console.error('[ui-smoke] BLOCKED：找不到 Chromium（试过 $AF_CHROME / /usr/bin/chromium）');
  console.error('  真机常驻 DOM 预算门跑不了 = 这条门没有结论（不是通过）。装 chromium 或设 AF_CHROME 后重跑。');
  process.exit(3);
}

let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch (e) {
  console.error('[ui-smoke] BLOCKED：tools/node_modules 里没有 puppeteer-core（该脚本必须放 tools/ 下才能解析）');
  console.error('  ' + (e && e.message));
  process.exit(3);
}

const HTML = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/mod/af-ui/tokens.css"/>
</head><body>
<script src="/mod/af-ui/kit.js"></script>
<script src="/mod/af-fx/particles.js"></script>
<script src="/mod/af-fx/atmosphere.js"></script>
<script src="/mod/af-audio/audio.js"></script>
<script src="/mod/agentfarm.js"></script>
</body></html>`;

// mock 服务：静态托管 mod 层 + 只实现让它「登录进游戏」的两个同步接口
const server = createServer((req, res) => {
  const u = req.url.split('?')[0];
  const json = (o) => { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
  if (u === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(HTML); return; }
  if (u === '/af/me') return json({ uid: 'ui-smoke', nick: 'ui-smoke' });
  if (u === '/af/save') return json({ datas: [], _af: {} });
  if (u.startsWith('/mod/')) {
    try {
      const body = readFileSync(path.join(MOD_DIR, u.slice('/mod/'.length)));
      const ct = u.endsWith('.css') ? 'text/css' : u.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': ct + '; charset=utf-8' });
      res.end(body);
      return;
    } catch (e) { res.writeHead(404); res.end('nf'); return; }
  }
  res.writeHead(404); res.end('nf');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;


let browser = null;
let liveFail = 0;
try {
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message).slice(0, 200)));
  await page.evaluateOnNewDocument(() => {
    localStorage.setItem('af_token', 'ui-smoke-token');
    localStorage.setItem('af_uid', 'ui-smoke');
    localStorage.setItem('af_nick', 'ui-smoke');
  });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load', timeout: 30000 });

  // 等「进游戏」→ 再等 onboarding 定时弹层（1.5s）落定 → 等节点数连续 3 次不变
  let snap = null;
  for (let i = 0; i < 60; i++) {
    snap = await page.evaluate(MEASURE);
    if (snap.mod && snap.uiRoot && snap.loginGone) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await new Promise((r) => setTimeout(r, 2500));
  let stable = 0, lastCount = -1;
  for (let i = 0; i < 24; i++) {
    snap = await page.evaluate(MEASURE);
    if (snap.count === lastCount) stable++; else { stable = 0; lastCount = snap.count; }
    if (stable >= 3) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const booted = !!(snap && snap.mod && snap.uiRoot && snap.hud && snap.loginGone);
  if (!booted) {
    liveFail++;
    console.error('[ui-smoke] FAIL（阶段 2）：没能真实进入游戏态，常驻节点统计无意义');
    console.error('  实测：' + JSON.stringify(snap));
    if (pageErrors.length) console.error('  pageerror: ' + pageErrors.slice(0, 3).join(' | '));
  } else {
    const liveList = snap.list;
    console.log(`[ui-smoke] 真机常驻顶层节点（body 直接子元素，排除 script/style）= ${liveList.length} · 全页元素 ${snap.total}`);
    console.log(`           目标 R10.1 预算 ≤ ${BUDGET}；#af-ui-root 子节点：${snap.rootKids.join(', ') || '（空）'}`);
    console.log(`           清单：${liveList.join(' ')}`);

    // 基线（棘轮）：只许降不许升
    let baseline = { residentDom: {} };
    if (existsSync(BASELINE_PATH)) {
      try { baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')); } catch (e) { /* 坏基线下面会报 */ }
    }
    const rd = baseline.residentDom || {};
    const baseLive = rd.liveCount;
    const baseList = rd.liveSelectors || [];

    if (UPDATE_BASELINE) {
      rd.liveCount = liveList.length;
      rd.liveSelectors = liveList.slice().sort();
      rd.liveUpdatedAt = new Date().toISOString().slice(0, 10);
      rd.liveBudget = BUDGET;
      rd.liveViewport = '1440x900';
      baseline.residentDom = rd;
      writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n');
      console.log(`[ui-smoke] 基线已更新：residentDom.liveCount = ${liveList.length}（${path.relative(ROOT, BASELINE_PATH)}）`);
    } else if (baseLive == null) {
      liveFail++;
      console.error('[ui-smoke] FAIL（阶段 2）：基线里没有 residentDom.liveCount —— 无法判断是否新增，先跑 --update-baseline 登记一次');
    } else {
      const newLive = baseList.length ? liveList.filter((x) => !baseList.includes(x)) : [];
      const gone = baseList.length ? baseList.filter((x) => !liveList.includes(x)) : [];
      if (liveList.length > baseLive) {
        liveFail++;
        console.error(`[ui-smoke] FAIL（阶段 2）：常驻顶层节点 ${liveList.length} > 基线 ${baseLive}（R10.1 预算 ${BUDGET}；只许降不许升）`);
        if (newLive.length) for (const x of newLive) console.error(`    + 新增 ${x}`);
      } else {
        console.log(`[ui-smoke] OK（阶段 2）：常驻顶层节点 ${liveList.length} ≤ 基线 ${baseLive}（距 R10.1 预算 ${BUDGET} 还差 ${liveList.length - BUDGET} 个存量）`);
      }
      if (gone.length) console.log(`           基线里 ${gone.length} 个节点已消失：${gone.slice(0, 8).join(' ')}${gone.length > 8 ? ' …' : ''}（可 --update-baseline 收紧）`);
      if (liveList.length <= baseLive && liveList.length > BUDGET) {
        console.log(`           注：超出预算的 ${liveList.length - BUDGET} 个节点是已登记的存量欠账，需要专项回收（拆面板/懒注入）`);
      }
    }

    // 与 ui-lint 的静态清单交叉核对（只报差异，不判定：静态解析看不到动态创建）
    const staticList = rd.selectors || [];
    if (staticList.length) {
      const liveSet = new Set(liveList);
      const staticSet = new Set(staticList);
      const liveOnly = liveList.filter((x) => !staticSet.has(x));
      const staticOnly = staticList.filter((x) => !liveSet.has(x));
      console.log(`[ui-smoke] 静态/真机交叉核对：lint 静态 ${staticList.length} 个 · 真机 ${liveList.length} 个`);
      if (liveOnly.length) console.log(`           真机有、静态没解析到（${liveOnly.length}）：${liveOnly.slice(0, 10).join(' ')}${liveOnly.length > 10 ? ' …' : ''}`);
      if (staticOnly.length) console.log(`           静态有、真机没有（${staticOnly.length}，通常是条件注入/已登录态才有）：${staticOnly.slice(0, 10).join(' ')}${staticOnly.length > 10 ? ' …' : ''}`);
    }
  }
  if (pageErrors.length) console.log(`[ui-smoke] WARN：页面抛了 ${pageErrors.length} 个未捕获异常（不归本门判红，但请人看）：${[...new Set(pageErrors)].slice(0, 3).join(' | ')}`);
} catch (e) {
  liveFail++;
  console.error('[ui-smoke] FAIL（阶段 2）：真机预算门执行异常 —— ' + (e && e.message));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(`----\nui-smoke: 逻辑 ${pass} pass / ${fail} fail · 真机预算门 ${liveFail ? 'FAIL' : 'PASS'}`);
process.exit(fail || liveFail ? 1 : 0);
