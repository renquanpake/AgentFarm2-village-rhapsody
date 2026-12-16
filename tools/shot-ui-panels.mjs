#!/usr/bin/env node
// tools/shot-ui-panels.mjs —— 8 个关键面板的真机截图（无头 Chromium，串行）
//
// 为什么串行：本机 8G 内存，一个 headless Chromium 常驻约 700–900MB。
// 并行开 4 个会直接把机器拖死（历史上出现过 30s 超时+孤儿进程）。所以本工具
// **只启动一个浏览器**，一个 page 依次打开 8 个面板、依次截图。
//
// 用法：
//   node tools/shot-ui-panels.mjs                 # 自动：本机有服务端就用，没有就自己起一个
//   node tools/shot-ui-panels.mjs --serve never   # 只连已有服务端（不自己起）
//   node tools/shot-ui-panels.mjs --serve always  # 强制自己起（端口被占会报错）
//   node tools/shot-ui-panels.mjs --url http://127.0.0.1:8097 --w 1280 --h 800
//   node tools/shot-ui-panels.mjs --keep-server   # 截完不停服（调试用）
//
// 产物：docs/ui-shots/before-*.png + docs/ui-shots/before-report.json
//
// 环境说明（必须如实转述给读者）：
//   * 本机**没有 emoji 字体**，截图里所有 emoji 都是豆腐块 ▯ —— 这是环境问题，
//     不是产品缺陷；判读时请只看布局/文字/层级，忽略 ▯。
//   * 本机 chromium 154（/usr/bin/chromium），puppeteer-core 从 tools/node_modules 解析。
//   * 服务端用临时数据目录（/tmp/af-ui-shots-data），不写仓库 data/，也不碰别人的存档。
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const argOf = (k, d = null) => { const i = argv.indexOf('--' + k); return i >= 0 ? (argv[i + 1] ?? true) : d; };

const URL_ = String(argOf('url', `http://127.0.0.1:${Number(argOf('port', 8097))}/`));
const W = Number(argOf('w', 1280));
const H = Number(argOf('h', 800));
const SERVE = String(argOf('serve', 'auto')); // auto | always | never
const KEEP_SERVER = argv.includes('--keep-server');
const PREFIX = String(argOf('prefix', 'before')); // 产物前缀：before=修复前基线，after=复验
const OUT = path.resolve(ROOT, String(argOf('out', 'docs/ui-shots')));
const CHROME = process.env.AF_CHROME || '/usr/bin/chromium';
const DATA_DIR = '/tmp/af-ui-shots-data';

mkdirSync(OUT, { recursive: true });

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 服务端（必要时自己起，串行一个） ----------
async function reachable(url, ms = 2500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return r.status < 500;
  } catch { return false; }
}

/** 临时数据目录：拷 data/ 的静态表（items/recipes/npcs…），但不拷 saves/accounts（干净房间） */
function prepareDataDir() {
  const skip = new Set(['saves', 'backups', 'accounts.json', 'accounts.json.bak', 'agent-provider.json', 'dm-logs', 'screenshots', 'agent-notes']);
  mkdirSync(DATA_DIR, { recursive: true });
  for (const ent of readdirSync(path.join(ROOT, 'data'), { withFileTypes: true })) {
    if (skip.has(ent.name)) continue;
    const dst = path.join(DATA_DIR, ent.name);
    if (existsSync(dst)) continue;
    try { cpSync(path.join(ROOT, 'data', ent.name), dst, { recursive: true }); } catch { /* 单文件失败不阻断 */ }
  }
}

let serverProc = null;
async function ensureServer() {
  if (await reachable(URL_, 2000)) { log(`[serve] 已有服务端：${URL_}`); return { started: false }; }
  if (SERVE === 'never') { log(`[serve] ${URL_} 不可达且 --serve never：跳过起服`); return { started: false, failed: true }; }
  const u = new URL(URL_);
  const port = u.port || '80';
  prepareDataDir();
  log(`[serve] 起临时服务端 :${port}（AF_DATA_DIR=${DATA_DIR}，AF_NO_TUNNEL=1）`);
  serverProc = spawn(process.execPath, ['server/src/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: port, AF_DATA_DIR: DATA_DIR, AF_NO_TUNNEL: '1', AF_SLOT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tail = [];
  serverProc.stdout.on('data', (d) => { tail.push(String(d)); if (tail.length > 40) tail.shift(); });
  serverProc.stderr.on('data', (d) => { tail.push('[err] ' + String(d)); if (tail.length > 40) tail.shift(); });
  for (let i = 0; i < 60; i++) {           // 最多 30s
    await sleep(500);
    if (await reachable(URL_, 1500)) { log('[serve] 就绪'); return { started: true }; }
    if (serverProc.exitCode != null) break;
  }
  log('[serve] 启动失败，服务端日志尾部：');
  for (const line of tail.slice(-12)) log('   ' + line.trim());
  return { started: false, failed: true, log: tail.slice(-20).join('') };
}

function stopServer() {
  if (!serverProc || KEEP_SERVER) return;
  try { serverProc.kill('SIGTERM'); } catch { /* ignore */ }
  serverProc = null;
}

// ---------- 页面动作 ----------

/** 点一下某个 af 按钮；AFUI.on 绑定的是 click，div 也吃 .click() */
async function clickId(page, id) {
  return page.evaluate((sel) => {
    const el = document.getElementById(sel);
    if (!el) return 'missing';
    el.click();
    return 'clicked';
  }, id).catch(() => 'error');
}

/** 面板是否真的显示（display 不为 none 且尺寸 > 0） */
async function panelShown(page, id) {
  return page.evaluate((sel) => {
    const el = document.getElementById(sel);
    if (!el) return { found: false };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { found: true, display: cs.display, w: Math.round(r.width), h: Math.round(r.height), visible: cs.display !== 'none' && r.width > 0 && r.height > 0 };
  }, id).catch(() => ({ found: false }));
}

const PANELS = [
  { key: 'chat', title: '聊天（左下气泡流 + 输入栏）', btn: 'af-chat-btn', panel: 'af-chat', wait: 1200, optional: true },
  { key: 'agent', title: '指挥 Agent（对话 + 打断/恢复）', btn: 'af-agent-btn', panel: 'af-agent', wait: 1200 },
  { key: 'market', title: '行情（订单簿 + 最近成交）', btn: 'af-market-btn', panel: 'af-market-panel', wait: 2500 },
  { key: 'craft', title: '加工（配方 + 队列倒计时）', btn: 'af-craft-btn', panel: 'af-craft-panel', wait: 2500 },
  { key: 'notice', title: '公告（节日/季节/夜间活动）', btn: 'af-notice-btn', panel: 'af-notice-panel', wait: 2500 },
  { key: 'diary', title: '日记（Agent 只读日记）', btn: 'af-diary-btn', panel: 'af-diary', wait: 2500 },
  { key: 'task', title: '任务书（任务链 + 下一步）', btn: 'af-task-btn', panel: 'af-task-panel', wait: 1500 },
  { key: 'card', title: '人设卡（七维 + 卡面）', btn: 'af-card-btn', panel: 'af-card-panel', wait: 2500 },
];

/** 关掉挡住一切的全屏叠层：接入引导(#af-onboard)、新手教程条、toast。
 *  为什么要这一步：onboarding 是 inset:0 / z 100200 的模态，它一开，
 *  后面所有「点了按钮 → 截图」出来的都是这张引导卡，等于白截。 */
async function dismissOverlays(page) {
  const r = await page.evaluate(() => {
    const done = [];
    const ob = document.getElementById('af-onboard');
    if (ob && getComputedStyle(ob).display !== 'none') {
      const skip = document.getElementById('af-ob-skip');
      if (skip) { skip.click(); done.push('click skip'); }
      if (getComputedStyle(ob).display !== 'none') { ob.style.display = 'none'; done.push('force hide onboard'); }
    }
    // 新手教程条压在顶部（会盖住公告/日记），截图时移出画面即可（不改它的行为）
    const tut = document.getElementById('af-tut-bar');
    if (tut && getComputedStyle(tut).display !== 'none') { tut.style.display = 'none'; done.push('hide tut-bar'); }
    try { localStorage.setItem('af.onboard.seen', '1'); localStorage.setItem('af.hosted.seen', '1'); } catch (e) {}
    return done;
  }).catch(() => []);
  if (r && r.length) log(`[overlay] ${r.join(' / ')}`);
  return r;
}

async function collectFacts(page) {
  return page.evaluate(() => {
    const rect = (id) => {
      const el = document.getElementById(id);
      if (!el) return null;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
        bottom: Math.round(r.bottom), right: Math.round(r.right),
        display: cs.display, zIndex: cs.zIndex, position: cs.position,
        inViewport: r.top >= -1 && r.left >= -1 && r.bottom <= innerHeight + 1 && r.right <= innerWidth + 1,
      };
    };
    const centerHit = (id) => {
      const el = document.getElementById(id);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return hit ? (hit.id || hit.className || hit.tagName) : null;
    };
    const railIds = ['af-agent-btn', 'af-diary-btn', 'af-card-btn', 'af-interrupt-btn', 'af-market-btn',
      'af-roster-btn', 'af-craft-btn', 'af-notice-btn', 'af-npc-btn', 'af-poi-btn',
      'af-bigmap-btn', 'af-relay-btn', 'af-wxdm-btn'];
    const railOut = railIds.map((id) => ({ id, rect: rect(id) })).filter((x) => x.rect && !x.rect.inViewport);
    const cs = getComputedStyle(document.documentElement);
    return {
      viewport: { w: innerWidth, h: innerHeight },
      bodyChildren: document.body.children.length,
      uiRootNodes: document.querySelectorAll('#af-ui-root *').length,
      residentPanels: [...document.querySelectorAll('body > div[id^="af-"]')].length,
      parchment: cs.getPropertyValue('--af-c-parchment').trim(),
      zHudRoot: cs.getPropertyValue('--af-z-hud-root').trim(),
      noticeCenterHit: centerHit('af-notice-btn'),
      railOutOfViewport: railOut.map((x) => ({ id: x.id, y: x.rect.y, bottom: x.rect.bottom })),
      hasEmojiFont: (() => {
        // 用 canvas 量一个 emoji 与一个未知字符的宽度，判断是否有 emoji 字体
        try {
          const c = document.createElement('canvas').getContext('2d');
          c.font = '16px sans-serif';
          const a = c.measureText('🎉').width, b = c.measureText('\uFFFF').width;
          return Math.abs(a - b) > 0.5;
        } catch { return null; }
      })(),
    };
  }).catch((e) => ({ error: String(e).slice(0, 200) }));
}

// ---------- 主流程 ----------
const started = await ensureServer();
const report = {
  when: new Date().toISOString(),
  url: URL_,
  viewport: { w: W, h: H },
  chromium: CHROME,
  serverStartedByTool: !!started.started,
  shots: [],
  pageErrors: [],
  blockers: [],
  facts: null,
  notes: [
    '本机无 emoji 字体：截图里的 emoji 一律渲染为豆腐块 ▯，属环境问题，不是 UI 缺陷。',
    '无头 Chromium + SwiftShader 软渲染：WebGL 场景/粒子可能比真机暗或缺失，判读只针对 DOM 叠加层。',
  ],
};
let browser = null;

try {
  if (started.failed) {
    report.blockers.push('服务端起不来（既没有现成实例，也启动失败）→ 只能截静态页/登录页');
  }
  if (!existsSync(CHROME)) throw new Error(`找不到 chromium：${CHROME}`);
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--enable-unsafe-swiftshader',   // 无 GPU 环境跑 WebGL（Cocos 需要）
      '--use-gl=angle',
      '--use-angle=swiftshader',
      `--window-size=${W},${H}`,
      '--hide-scrollbars',
      '--mute-audio',
      '--no-first-run',
      '--disable-extensions',
    ],
    defaultViewport: { width: W, height: H, deviceScaleFactor: 1 },
    protocolTimeout: 120000,
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e.message).slice(0, 220)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 220)); });
  page.on('requestfailed', (r) => errors.push('reqfail: ' + r.url().slice(0, 120) + ' ' + (r.failure()?.errorText || '')));

  log(`[shot] 打开 ${URL_}`);
  // 首登会 1.5s 自动弹「连接你的 Agent」引导（inset:0 的全屏模态）：
  // 预置 localStorage 标记，让它根本不弹，否则后面每张截图内容都是这张引导卡。
  await page.evaluateOnNewDocument(() => {
    try { localStorage.setItem('af.onboard.seen', '1'); localStorage.setItem('af.hosted.seen', '1'); } catch (e) {}
  });
  await page.goto(URL_, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => errors.push('goto: ' + e.message));
  await sleep(4000);

  // 1) 首屏 / 登录页（进不去游戏时这就是唯一证据）
  const entry = await page.evaluate(() => ({
    enter: !!document.querySelector('#af-enter-btn'),
    user: !!document.querySelector('#af-user'),
    canvas: !!document.querySelector('canvas'),
  })).catch(() => ({}));
  const entryPath = path.join(OUT, `${PREFIX}-entry.png`);
  await page.screenshot({ path: entryPath });
  report.shots.push({ key: 'entry', title: '首屏 / 登录页', file: path.relative(ROOT, entryPath), state: entry });
  log(`[shot] before-entry.png  ${JSON.stringify(entry)}`);

  // 2) 登录 → 进游戏
  let loggedIn = false;
  try {
    if (entry.enter) { await clickId(page, 'af-enter-btn'); await sleep(1200); }
    const hasLogin = await page.evaluate(() => !!document.querySelector('#af-user'));
    if (hasLogin) {
      const uname = 'shot' + Math.random().toString(36).slice(2, 7);
      await page.evaluate((u) => { const el = document.querySelector('#af-user'); el.value = u; el.dispatchEvent(new Event('input', { bubbles: true })); }, uname);
      await page.evaluate(() => { const el = document.querySelector('#af-pass'); el.value = 'pw123456'; el.dispatchEvent(new Event('input', { bubbles: true })); });
      await clickId(page, 'af-login-btn');
      for (let i = 0; i < 24; i++) {   // 最多 24s 等 UI 根节点出现
        await sleep(1000);
        const s = await page.evaluate(() => ({
          root: !!document.getElementById('af-ui-root'),
          login: !!document.getElementById('af-login'),
          err: (document.querySelector('#af-err') || {}).textContent || '',
          boot: !!window.__AF_READY || !!(window.cc && window.cc.director),
        })).catch(() => ({}));
        if (s.root) { loggedIn = true; if (s.boot) break; }
      }
    }
  } catch (e) {
    report.blockers.push('登录流程异常：' + String(e.message).slice(0, 160));
  }
  report.loggedIn = loggedIn;
  if (!loggedIn) {
    report.blockers.push('登录/进游戏失败：只截到首屏与登录页（叠加层断言无法在真机复核，静态断言见 tools/ui-verify.mjs）');
    await sleep(500);
    await page.screenshot({ path: path.join(OUT, `${PREFIX}-login-blocked.png`) });
    report.shots.push({ key: 'login-blocked', title: '登录被阻塞时的现场', file: path.relative(ROOT, path.join(OUT, `${PREFIX}-login-blocked.png`)) });
  }

  // 3) 进游戏后：先等 HUD 稳定，再逐个面板串行截图
  if (loggedIn) {
    await sleep(4000);
    // 原版标题页（开始游戏/回忆录/Language）是 Cocos canvas 画的，DOM 里没有按钮，只能按坐标点：
    //   ① 点「开始游戏」→ 弹出原版存档槽选择器
    //   ② 点存档槽那一行 → 真正读档进村庄（约 10–15s）
    // **不做程序化「进村判定」**：原版场景名恒为 "Game"、HUD 时钟读的是服务器日历（标题页与村庄都是「第N日」），
    // 没有可靠信号。进村与否以 before-world.png 肉眼判定（村庄里能看到角色、背包栏、体力条），
    // 工具只如实记录点击序列与等待时长，避免用假信号骗自己。
    const clockText = () => page.evaluate(() => {
      const el = document.getElementById('af-hud-clock');
      return el ? el.textContent.trim().slice(0, 40) : null;
    }).catch(() => null);
    const clockBefore = await clockText();
    const cpos = await page.evaluate(() => {
      const c = document.querySelector('canvas');
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height * 0.517) };
    }).catch(() => null);
    const path_ = [];
    if (cpos) {
      await page.mouse.click(cpos.x, cpos.y);        // 开始游戏
      path_.push(`开始游戏@${cpos.x},${cpos.y}`);
      await sleep(2500);
      await page.screenshot({ path: path.join(OUT, `${PREFIX}-slotpicker.png`) });
      report.shots.push({ key: 'slotpicker', title: '原版存档槽选择器（点开始游戏后）', file: path.relative(ROOT, path.join(OUT, `${PREFIX}-slotpicker.png`)) });
      await page.mouse.click(Math.round(cpos.x * 0.94), Math.round(cpos.y * 0.6)); // 存档槽那一行
      path_.push(`存档槽@${Math.round(cpos.x * 0.94)},${Math.round(cpos.y * 0.6)}`);
      await sleep(15000);
      await sleep(3000);   // 村庄 tilemap 贴图是流式加载的，多给 3s 免得截到黑底
    }
    const clockAfter = await clockText();
    report.enteredWorld = null; // 无可靠信号，见上方注释
    report.world = { clockBefore, clockAfter, clickPath: path_, judgedBy: 'before-world.png 肉眼判定（村庄=角色+背包栏+体力条可见）' };
    log(`[world] 点击序列 ${path_.join(' → ')}（等待 15s+3s）｜HUD 时钟 "${clockBefore}" → "${clockAfter}"`);
    if (!path_.length) report.blockers.push('canvas 上没找到可点的「开始游戏」入口（进不了村庄）');
    await page.screenshot({ path: path.join(OUT, `${PREFIX}-world.png`) });
    report.shots.push({ key: 'world', title: report.enteredWorld ? '村庄场景（已进游戏）' : '标题页/存档槽（未确认进村庄）', file: path.relative(ROOT, path.join(OUT, `${PREFIX}-world.png`)) });

    await dismissOverlays(page);   // 引导/教程条先清掉，否则截到的都是它们
    await sleep(600);
    await page.screenshot({ path: path.join(OUT, `${PREFIX}-hud.png`) });
    report.shots.push({ key: 'hud', title: '进游戏后的主界面（HUD + 按钮栈）', file: path.relative(ROOT, path.join(OUT, `${PREFIX}-hud.png`)) });
    log('[shot] before-hud.png');

    for (const p of PANELS) {
      await dismissOverlays(page);
      const clicked = await clickId(page, p.btn);
      await sleep(p.wait);
      let st = await panelShown(page, p.panel);
      if (!st.visible && p.key === 'chat') {
        // 聊天是常驻条，不靠按钮开；直接看它自己的可见性
        st = await panelShown(page, p.panel);
      }
      const file = path.join(OUT, `${PREFIX}-${p.key}.png`);
      await page.screenshot({ path: file });
      report.shots.push({
        key: p.key, title: p.title, file: path.relative(ROOT, file),
        trigger: p.btn, panel: p.panel, clicked, visible: !!st.visible,
        rect: st.found ? { w: st.w, h: st.h, display: st.display } : null,
      });
      log(`[shot] ${PREFIX}-${p.key}.png  clicked=${clicked} visible=${!!st.visible}${st.found ? ` ${st.w}x${st.h} ${st.display}` : ' (panel missing)'}`);
      if (clicked === 'missing') report.blockers.push(`入口按钮 #${p.btn} 不存在（${p.title}）`);
      else if (!st.visible) report.blockers.push(`点了 #${p.btn} 但 #${p.panel} 不可见（${p.title}）`);
      // 关掉，避免面板互相叠着影响下一张
      await page.evaluate((ids) => { for (const id of ids) { const el = document.getElementById(id); if (el) el.style.display = 'none'; } }, [p.panel]).catch(() => {});
    }

    report.facts = await collectFacts(page);

    // 4) 私聊浮层：单独量一次几何（越界 blocker 的真机复核）
    await clickId(page, 'af-wxdm-btn');
    await sleep(1200);
    const wx = await page.evaluate(() => {
      const el = document.getElementById('af-wxdm-panel');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom), display: getComputedStyle(el).display, inViewport: r.top >= -1 && r.bottom <= innerHeight + 1 };
    }).catch(() => null);
    report.wxdm = wx;
    await page.screenshot({ path: path.join(OUT, `${PREFIX}-wxdm.png`) });
    report.shots.push({ key: 'wxdm', title: '私聊浮层（微信式）', file: path.relative(ROOT, path.join(OUT, `${PREFIX}-wxdm.png`)), rect: wx });
    log(`[shot] before-wxdm.png  ${JSON.stringify(wx)}`);
  }

  report.pageErrors = [...new Set(errors)].slice(0, 40);
} catch (e) {
  report.blockers.push('截图流程异常：' + String(e && e.message || e).slice(0, 200));
  log('[shot] 异常：' + String(e && e.message || e).slice(0, 300));
} finally {
  if (browser) { try { await browser.close(); } catch { /* ignore */ } }
  stopServer();
}

// ---------- 清单 + 报告 ----------
const manifestPath = path.join(OUT, `${PREFIX}-report.json`);
writeFileSync(manifestPath, JSON.stringify(report, null, 2), 'utf8');

log('\n== 截图清单 ==');
for (const s of report.shots) log(`  ${s.file}  ${s.title}${s.visible === false ? '  ⚠ 面板不可见' : ''}`);
log(`\n== 阻塞点 ==`);
if (!report.blockers.length) log('  （无）');
else for (const b of report.blockers) log('  - ' + b);
if (report.facts && report.facts.railOutOfViewport && report.facts.railOutOfViewport.length) {
  log('\n== 真机复核：右侧按钮栈出屏 ==');
  for (const r of report.facts.railOutOfViewport) log(`  ${r.id}  y=${r.y} bottom=${r.bottom} > ${H}`);
}
log('\n== 环境注记 ==');
log('  - 本机无 emoji 字体：图里 emoji 为豆腐块 ▯（环境问题，非缺陷）');
if (report.pageErrors.length) {
  log(`  - 页面报错 ${report.pageErrors.length} 条（见 ${path.relative(ROOT, manifestPath)}）`);
}
log(`\n[shot] 清单：${path.relative(ROOT, manifestPath)}`);
log(`[shot] 注：本工具不 commit/push，仅写 docs/ui-shots/。`);
process.exit(0);
