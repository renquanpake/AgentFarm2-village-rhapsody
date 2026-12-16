#!/usr/bin/env node
// tools/ui-verify.mjs —— UI 第二轮修复 · 18 条 blocker 的可复跑断言
//
// 为什么单独一个工具：docs/UI-AUDIT-2026-12-16.md 的 18 条 blocker 里，有一半是
// 「代码里根本没有这个东西」（缺 UI、缺端点、缺 token），另外一半是「几何/层级算错」
// （面板落到视口外、按钮互相压住、HUD 压模态）。这两类问题都能用**静态解析 + 坐标计算**
// 判死，不需要人眼、不需要起服务端。本工具就是把这 18 条写成可复跑断言，
// 供六个修复分支合并后复验（也供 CI 以后直接当门用）。
//
// 断言类型（每条都标注类型，方便定位是「没写」还是「写错」）：
//   code     —— 静态解析 client/ 或 server/ 源码，判「这个能力存在且没踩坑」
//   endpoint —— 服务端路由是否存在（src 级 grep + 可选 --base 活体探测）
//   token    —— CSS 变量定义完整性（var(--af-*) 必须有定义）
//   geom     —— 固定定位元素的坐标计算（800×600 / 375×667 / 1280×720 三档视口）
//   gate     —— 门禁本身是否有效（门必须量真实节点，不能自证）
//
// 用法：
//   node tools/ui-verify.mjs                        # 静态断言（不需要服务端）
//   node tools/ui-verify.mjs --base http://127.0.0.1:8097   # 追加端点活体探测
//   node tools/ui-verify.mjs --only T1,A2           # 只跑指定断言
//   node tools/ui-verify.mjs --json                 # 机器可读输出
//
// 退出码：0 = 全部 PASS；1 = 有 FAIL；2 = 环境异常（读不到源码）。
//
// 注意：本工具**只读**，不改任何文件；断言一律「就高不就低」——
// 宁可 FAIL 报出来，也不放宽到假绿。合并后复验时 FAIL 必须逐条修掉或改设计。
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const argOf = (k, d = null) => { const i = argv.indexOf('--' + k); return i >= 0 ? (argv[i + 1] ?? true) : d; };
const BASE = typeof argOf('base') === 'string' ? String(argOf('base')).replace(/\/+$/, '') : null;
const ONLY = (() => { const v = argOf('only'); return v && typeof v === 'string' ? new Set(v.split(',').map(s => s.trim().toUpperCase())) : null; })();
const JSON_OUT = argv.includes('--json');

// ---------- 源码读取 ----------
const FILES = {
  agent: 'client/mod/agentfarm.js',
  kit: 'client/mod/af-ui/kit.js',
  tokens: 'client/mod/af-ui/tokens.css',
  ws: 'server/src/gateway/ws.ts',
  http: 'server/src/gateway/http.ts',
  lint: 'tools/ui-lint.mjs',
  smoke: 'tools/ui-smoke.mjs',
  audit: 'docs/UI-AUDIT-2026-12-16.md',
  contract: 'docs/UI-API-CONTRACT.md',
};
const SRC = {};
for (const [k, rel] of Object.entries(FILES)) {
  const p = path.join(ROOT, rel);
  SRC[k] = existsSync(p) ? readFileSync(p, 'utf8') : '';
}
const missing = Object.entries(SRC).filter(([, v]) => !v).map(([k]) => FILES[k]);
if (missing.length) {
  console.error('[ui-verify] 读不到源码：' + missing.join('、'));
  console.error('[ui-verify] 请在仓库根运行：node tools/ui-verify.mjs');
  process.exit(2);
}

// ---------- 通用文本工具 ----------

/** 去掉 // 与 /* *\/ 注释但**保留字符串内容**（UI 文案全在字符串里，不能一起删掉） */
function stripComments(src) {
  let out = '', i = 0;
  const n = src.length;
  let state = null; // null | "'" | '"' | '`' | '//' | '/*'
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (state === null) {
      if (c === '/' && d === '/') { state = '//'; i += 2; continue; }
      if (c === '/' && d === '*') { state = '/*'; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') { state = c; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (state === '//') { if (c === '\n') { state = null; out += c; } i++; continue; }
    if (state === '/*') { if (c === '*' && d === '/') { state = null; i += 2; continue; } if (c === '\n') out += c; i++; continue; }
    if (c === '\\') { out += c + (d ?? ''); i += 2; continue; }
    if (c === state) { state = null; out += c; i++; continue; }
    out += c; i++;
  }
  return out;
}

const CODE = {
  agent: stripComments(SRC.agent),
  kit: stripComments(SRC.kit),
  ws: stripComments(SRC.ws),
  http: stripComments(SRC.http),
  lint: stripComments(SRC.lint),
  smoke: stripComments(SRC.smoke),
};
const CLIENT_ALL = CODE.agent + '\n' + CODE.kit;

// 服务端源码索引：修复过程中校验逻辑会被搬到独立模块（如 gateway/trade-guard.ts），
// 断言必须跟着「行为落在哪」走，而不是死盯 ws.ts 的某一行号 —— 否则重构一次就假绿/假红。
const SERVER_INDEX = (() => {
  const out = [];
  const walk = (dir) => {
    let ents = [];
    try { ents = readdirSync(dir); } catch { return; }
    for (const f of ents) {
      const p = path.join(dir, f);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (/\.ts$/.test(f)) {
        const rel = path.relative(ROOT, p).split(path.sep).join('/');
        out.push({ rel, text: stripComments(readFileSync(p, 'utf8')) });
      }
    }
  };
  walk(path.join(ROOT, 'server', 'src'));
  return out;
})();

/** 在服务端源码索引里找哪些文件命中（用于「校验搬走了」的情形） */
function serverHits(re) {
  const hits = [];
  for (const f of SERVER_INDEX) if (re.test(f.text)) hits.push(f.rel);
  return hits;
}

/** 花括号配对取块：从 open 位置（指向 '{'）开始，返回含括号的整段 */
function braceBlock(src, openIdx) {
  if (openIdx < 0) return '';
  let depth = 0, i = openIdx;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(openIdx, i + 1); }
  }
  return src.slice(openIdx);
}

/** 取 `case 'x': { ... }` 或 `action === 'x'` 之后的 {...} 块（找不到返回 ''） */
function caseBlock(src, key, { kind = 'case' } = {}) {
  if (kind === 'case') {
    const m = new RegExp(`case\\s+'${key}'\\s*:\\s*\\{`).exec(src);
    if (!m) return '';
    return braceBlock(src, m.index + m[0].length - 1);
  }
  const m = new RegExp(`(?:action\\s*===\\s*|action\\s*==\\s*)'${key}'\\s*\\)\\s*\\{`).exec(src);
  if (!m) return '';
  return braceBlock(src, m.index + m[0].length - 1);
}

/** 取所有 window.addEventListener('keydown' 的回调体（到 `}, true);` 或 `});` 为止） */
function keydownHandlers(src) {
  const out = [];
  const re = /window\.addEventListener\(\s*['"]keydown['"]/g;
  let m;
  while ((m = re.exec(src))) {
    const rest = src.slice(m.index, m.index + 2400);
    const endCands = [rest.indexOf('}, true);'), rest.indexOf('});')].filter(i => i > 0);
    const end = endCands.length ? Math.min(...endCands) : Math.min(rest.length, 1200);
    out.push({ at: m.index, body: rest.slice(0, end + 6) });
  }
  return out;
}

/** 有端点路由？http.ts/ws.ts 或任一 server/src 文件里出现 `'/af/xxx'`（路由可能被抽到 ui-api.ts） */
function hasRoute(route) {
  const re = new RegExp(`['"\`]${route.replace(/[/\\^$.*+?()[\]{}|]/g, '\\$&')}['"\`]`);
  if (re.test(CODE.http) || re.test(CODE.ws)) return true;
  return SERVER_INDEX.some(f => re.test(f.text));
}

// ---------- CSS / 几何 ----------

/** 收集全部 CSS 文本：tokens.css + client/mod 里的模板字符串（规则都在里面） */
const CSS_TEXT = SRC.tokens + '\n' + SRC.agent + '\n' + SRC.kit;

/** 取某选择器的所有声明块，后者覆盖前者（等价 CSS 级联的「同优先级后写赢」） */
function ruleDecls(selector) {
  const re = new RegExp(selector.replace(/[#.\-\[\]]/g, (c) => '\\' + c) + '\\s*\\{([^}]*)\\}', 'g');
  const merged = {};
  let m, found = 0;
  while ((m = re.exec(CSS_TEXT))) {
    found++;
    for (const part of m[1].split(';')) {
      const i = part.indexOf(':');
      if (i < 0) continue;
      const k = part.slice(0, i).trim().toLowerCase();
      const v = part.slice(i + 1).trim();
      if (k) merged[k] = v;
    }
  }
  return found ? merged : null;
}

/** 取某 id 元素的内联 style.cssText（`id = 'af-xxx'` 之后 1600 字符内的 cssText） */
function inlineStyle(id) {
  const re = new RegExp(`id\\s*=\\s*'${id.replace(/[#.\-]/g, '\\$&')}'`);
  const m = re.exec(SRC.agent) || re.exec(SRC.kit);
  if (!m) return null;
  const win = (SRC.agent + SRC.kit).slice(m.index, m.index + 1600);
  const s = /style\.cssText\s*=\s*'([^']*)'/.exec(win);
  if (!s) return null;
  const out = {};
  for (const part of s[1].split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

/** tokens.css 里的变量表（含 var() 别名） */
const TOKENS_RAW = SRC.tokens;
const TOKENS_NO_COMMENT = stripComments(SRC.tokens);
const TOKENS = (() => {
  const map = new Map();
  for (const m of TOKENS_NO_COMMENT.matchAll(/(--af-[a-z0-9-]+)\s*:\s*([^;]+);/gi)) map.set(m[1], m[2].trim());
  return map;
})();
function resolveVar(value, depth = 0) {
  if (typeof value !== 'string' || depth > 6) return value;
  const m = /^var\(\s*(--af-[a-z0-9-]+)\s*(?:,\s*([^)]*))?\)$/i.exec(value.trim());
  if (!m) return value;
  if (TOKENS.has(m[1])) return resolveVar(TOKENS.get(m[1]), depth + 1);
  return m[2] ? m[2].trim() : null;
}
function tokenPx(name, fallback = null) {
  const v = TOKENS.has(name) ? resolveVar(TOKENS.get(name)) : null;
  const n = v == null ? NaN : Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : fallback;
}

/** 长度表达式求值：px / % / vw / vh / em / rem / calc() / min() / max() / auto */
function parseLenTokens(s) {
  const toks = [];
  const re = /\s*([0-9]*\.?[0-9]+(?:[a-z%]*)|[a-zA-Z-]+|[-+*/(),])/g;
  let m;
  while ((m = re.exec(s))) { toks.push(m[1]); if (m[0] === '') break; }
  return toks;
}
function evalLen(expr, ctx = {}) {
  if (expr == null) return null;
  let s = String(expr).trim();
  if (!s || /^(auto|inherit|initial|unset|none)$/i.test(s)) return null;
  s = resolveVar(s) ?? s;
  // transform 之类不在本函数处理
  const tokens = parseLenTokens(s);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const unitPx = (num, unit) => {
    const vw = ctx.vw ?? 800, vh = ctx.vh ?? 600, base = ctx.base ?? vw, fs = ctx.fontSize ?? 13;
    switch ((unit || 'px').toLowerCase()) {
      case 'px': return num;
      case '': return num;
      case '%': return num / 100 * base;
      case 'vw': return num / 100 * vw;
      case 'vh': return num / 100 * vh;
      case 'vmin': return num / 100 * Math.min(vw, vh);
      case 'vmax': return num / 100 * Math.max(vw, vh);
      case 'em': return num * fs;
      case 'rem': return num * 16;
      default: return null;
    }
  };
  const exprParse = () => exprAdd();
  const exprAdd = () => {
    let v = exprMul();
    while (peek() === '+' || peek() === '-') {
      const op = next(); const r = exprMul();
      if (v == null || r == null) return null;
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };
  const exprMul = () => {
    let v = exprAtom();
    while (peek() === '*' || peek() === '/') {
      const op = next(); const r = exprAtom();
      if (v == null || r == null) return null;
      v = op === '*' ? v * r : v / r;
    }
    return v;
  };
  const exprAtom = () => {
    const t = next();
    if (t === undefined) return null;
    if (t === '(') { const v = exprParse(); if (peek() === ')') next(); return v; }
    if (t === '-') { const v = exprAtom(); return v == null ? null : -v; }
    if (/^[a-zA-Z-]+$/.test(t)) {
      const fn = t.toLowerCase();
      if (peek() === '(') {
        next();
        const args = [];
        args.push(exprParse());
        while (peek() === ',') { next(); args.push(exprParse()); }
        if (peek() === ')') next();
        if (fn === 'calc') return args[0];
        if (fn === 'min') return Math.min(...args.filter(v => v != null));
        if (fn === 'max') return Math.max(...args.filter(v => v != null));
        if (fn === 'clamp') return Math.max(args[0] ?? 0, Math.min(args[1] ?? Infinity, args[2] ?? 0));
        return null;
      }
      return null; // 未识别关键字（auto 已在上层拦掉）
    }
    const num = parseFloat(t);
    if (!Number.isFinite(num)) return null;
    const unit = t.replace(/^[0-9.]+/, '');
    if (peek() && /^[a-z%]+$/i.test(peek()) && pos === 0 && !/^[a-z%]+$/i.test(unit)) {
      // 少见写法：数字与单位被空格分开
      return unitPx(num, next());
    }
    return unitPx(num, unit);
  };
  try { return exprParse(); } catch { return null; }
}

/**
 * 计算一个 fixed 元素的盒子（像素）。返回 {x, y, w, h, top, bottom, left, right, centerX, centerY}
 * 说明：这是「按声明算」不是「按浏览器算」，用于在没有浏览器的场合判断「会不会跑出视口 / 会不会互相压住」。
 * 拿不到固定宽高的（纯文字按钮）用字号+内边距+边框估算高度。
 */
function boxOf(decls, { vw, vh, textLen = 4, fallbackWidth = null } = {}) {
  if (!decls) return null;
  const ctxX = { vw, vh, base: vw };
  const ctxY = { vw, vh, base: vh };
  const fsRaw = decls['font-size'] || (/font\s*:\s*(?:[a-z]+\s+)?([0-9.]+px)/.exec(decls.font || '') || [])[1];
  const fontSize = evalLen(fsRaw, ctxX) ?? 13;
  const pad = (side) => {
    const shorthand = decls.padding;
    let top = 0, right = 0, bottom = 0, left = 0;
    if (shorthand) {
      const parts = shorthand.split(/\s+/).map(v => evalLen(v, ctxX) ?? 0);
      if (parts.length === 1) top = right = bottom = left = parts[0];
      else if (parts.length === 2) { top = bottom = parts[0]; right = left = parts[1]; }
      else if (parts.length === 3) { top = parts[0]; right = left = parts[1]; bottom = parts[2]; }
      else { top = parts[0]; right = parts[1]; bottom = parts[2]; left = parts[3]; }
    }
    const one = evalLen(decls['padding-' + side], ctxX);
    if (side === 'top' && one != null) top = one;
    if (side === 'right' && one != null) right = one;
    if (side === 'bottom' && one != null) bottom = one;
    if (side === 'left' && one != null) left = one;
    return { top, right, bottom, left };
  };
  const P = pad();
  const borderW = (() => {
    const b = decls.border;
    if (b) { const m = /([0-9.]+px)/.exec(b); if (m) return parseFloat(m[1]); }
    const one = evalLen(decls['border-width'], ctxX);
    return one ?? (decls.border ? 1 : 0);
  })();
  let w = evalLen(decls.width, ctxX) ?? fallbackWidth
    ?? Math.max(0, Math.round(textLen * fontSize * 0.95) + P.left + P.right + borderW * 2);
  let h = evalLen(decls.height, ctxY)
    ?? Math.round(fontSize * 1.28 + P.top + P.bottom + borderW * 2);
  // max-width / max-height 必须参与计算：教程条就是 width:300px + max-width:60vw，
  // 忽略 max-* 会在 375px 窄屏上把宽度算宽 75px，凭空造出「压住按钮」的假象。
  const maxW = evalLen(decls['max-width'], ctxX);
  const maxH = evalLen(decls['max-height'], ctxY);
  if (maxW != null) w = Math.min(w, maxW);
  if (maxH != null) h = Math.min(h, maxH);
  const minW = evalLen(decls['min-width'], ctxX);
  const minH = evalLen(decls['min-height'], ctxY);
  if (minW != null) w = Math.max(w, minW);
  if (minH != null) h = Math.max(h, minH);

  const tr = String(decls.transform || '');
  const cxShift = /translateX\(\s*-50%\s*\)/.test(tr) || /translate\(\s*-50%/.test(tr);
  const cyShift = /translate\(\s*-50%\s*,\s*-50%\s*\)/.test(tr) || /translateY\(\s*-50%\s*\)/.test(tr);

  let top = evalLen(decls.top, ctxY);
  let bottom = evalLen(decls.bottom, ctxY);
  let left = evalLen(decls.left, ctxX);
  let right = evalLen(decls.right, ctxX);
  if (decls.inset && top == null) {
    const parts = decls.inset.split(/\s+/).map(v => evalLen(v, ctxY));
    if (parts.length === 1) { top = bottom = left = right = parts[0]; }
    else if (parts.length === 2) { top = bottom = parts[0]; left = right = parts[1]; }
  }
  let y;
  if (top != null) y = top;
  else if (bottom != null) y = vh - bottom - h;
  else y = 0; // 无 top/bottom：留在文档流起点（通常是 0）
  if (cyShift) y = (top != null ? top : vh / 2) - h / 2;

  let x;
  if (left != null) x = left;
  else if (right != null) x = vw - right - w;
  else x = 0;
  if (cxShift) x = (left != null ? left : vw / 2) - w / 2;

  const box = { x, y, w, h, top: y, bottom: y + h, left: x, right: x + w, centerX: x + w / 2, centerY: y + h / 2 };
  box.inViewport = y >= -1 && box.bottom <= vh + 1 && x >= -1 && box.right <= vw + 1;
  return box;
}

function overlap(a, b) {
  if (!a || !b) return null;
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (w <= 0 || h <= 0) return null;
  return { w, h, area: w * h };
}

const VIEWPORTS = {
  '800x600（原版画布）': { vw: 800, vh: 600 },
  '1280x720（桌面）': { vw: 1280, vh: 720 },
  '375x667（手机竖屏）': { vw: 375, vh: 667 },
};

// ---------- 断言注册表 ----------
const CHECKS = [];
const def = (id, partition, title, kind, fn) => CHECKS.push({ id, partition, title, kind, fn });

const ok = (detail, evidence = '') => ({ ok: true, detail, evidence });
const bad = (detail, evidence = '') => ({ ok: false, detail, evidence });

// =====================================================================
// 交易与生产
// =====================================================================
def('T1', '交易', '挂单入参兜底：side/qty/price/item 严格校验，不静默纠正', 'code', () => {
  const blk = caseBlock(CODE.ws, 'trade', { kind: 'action' });
  if (!blk) return bad('ws.ts 里找不到 action === \'trade\' 分支（结构变了，断言需同步更新）');
  // 校验可能被抽到独立模块（trade-guard.ts 等）：只搜「与挂单有关」的文件，避免误认别处的同名文案
  const guardFiles = SERVER_INDEX.filter(f => /trade|order|market|guard/i.test(f.rel));
  const guardText = guardFiles.map(f => f.text).join('\n');
  const scope = blk + '\n' + guardText;
  const silentSide = /side\s*=\s*msg\.side\s*===\s*'sell'\s*\?\s*'sell'\s*:\s*'buy'/.test(blk);
  const silentQty = /Math\.max\(\s*1\s*,\s*Number\(\s*msg\.qty/.test(blk);
  const hasSideReject = /side\s*必须|side\s*!==\s*'buy'|side\s*!==\s*'sell'|!\['buy',\s*'sell'\]\.includes|includes\(\s*side\s*\)/.test(scope);
  const hasQtyReject = /qty\s*需为正整数|qty\s*必须|Number\.isInteger\(\s*(?:qty|Number\(\s*msg\.qty)\s*\)/.test(scope);
  const hasPriceReject = /price\s*需为正整数|Number\.isInteger\(\s*(?:price|Number\(\s*msg\.price)\s*\)/.test(scope);
  const hasItemReject = /没有这个物品|未知物品|itemId\s*有效/.test(scope);
  const problems = [];
  if (silentSide) problems.push('side 仍被静默当 buy');
  if (silentQty) problems.push('qty 仍被 Math.max(1,…) 静默纠正');
  if (!hasSideReject) problems.push('缺 side 非法拒绝');
  if (!hasQtyReject) problems.push('缺 qty 正整数校验');
  if (!hasPriceReject) problems.push('缺 price 正整数校验');
  if (!hasItemReject) problems.push('缺 item 未知拒绝');
  const ev = 'ws.ts action=trade' + (guardFiles.length ? ' + ' + guardFiles.map(f => f.rel).filter(r => /trade|guard/i.test(r)).slice(0, 3).join(',') : '');
  return problems.length ? bad(problems.join('；'), ev) : ok('四项入参均有拒绝分支，无静默默认值', ev);
});

// =====================================================================
// 账号与协作
// =====================================================================
def('A1', '账号', '存档位选择 / 重命名 UI（/af/saves 列表 + 选档 + 重命名）', 'endpoint', () => {
  const clientUses = /\/af\/saves(?![a-z/-])/.test(CODE.agent);
  const clientRename = /\/af\/saves\/rename/.test(CODE.agent);
  const clientSlotPick = /af_selected_slot/.test(CODE.agent);
  const srvList = hasRoute('/af/saves');
  const srvRename = hasRoute('/af/saves/rename');
  const srvSwitch = hasRoute('/af/switch-slot');
  const problems = [];
  if (!srvList) problems.push('服务端缺 GET /af/saves');
  if (!srvRename) problems.push('服务端缺 POST /af/saves/rename');
  if (!srvSwitch) problems.push('服务端缺 /af/switch-slot');
  if (!clientUses) problems.push('客户端从不请求 /af/saves（无存档位列表）');
  if (!clientRename) problems.push('客户端无重命名入口');
  if (!clientSlotPick) problems.push('客户端无「选中存档位」状态');
  return problems.length
    ? bad(problems.join('；'), 'client/mod/agentfarm.js + http.ts')
    : ok('列表 / 选档 / 重命名 三链路齐全', '/af/saves,/af/saves/rename,/af/switch-slot');
});

def('A2', '账号', '聊天不双发（发送者只看到一条自己的消息）', 'code', () => {
  const chatCase = caseBlock(CODE.ws, 'chat');
  if (!chatCase) return bad('ws.ts 里找不到 case \'chat\'');
  const broadcast = /for\s*\([^)]*state\.online[^)]*\)\s*([\s\S]{0,220})/.exec(chatCase);
  const loopTxt = broadcast ? broadcast[0] : '';
  const serverSkipsSender = /!==\s*uid|!=\s*uid/.test(loopTxt);
  // 客户端侧兜底：收到自己发的就不插气泡（onChat 里判自己）
  const clientSkipsSelf = /onChat\s*\([\s\S]{0,400}?msg\.uid\s*!==\s*(?:uid|myUid|LS\.getItem\('af_uid'\))/.test(CODE.agent)
    || /case\s*'chat'\s*:\s*if\s*\(\s*String\(\s*msg\.uid\s*\)\s*!==\s*String\(\s*(?:uid|myUid|afUid)/.test(CODE.agent);
  // 客户端发送侧本地插泡（如果保留，必须靠上面任一条去重）
  const localEcho = /sendChat\s*\(\s*t\s*\)\s*;\s*addBubble/.test(CODE.agent);
  // 第三种等价实现：本地先插一条自己的气泡，收到服务端回显时按 _selfEcho 队列消重
  const echoQueue = /_selfEcho/.test(CODE.agent) && /findIndex\s*\([\s\S]{0,160}?_selfEcho/.test(CODE.agent);
  if (serverSkipsSender || clientSkipsSelf || echoQueue) {
    return ok(`去重生效：${serverSkipsSender ? '服务端广播排除发送者' : clientSkipsSelf ? '客户端忽略自身回显' : '_selfEcho 队列消掉自身回显'}`, 'ws.ts case chat / client onChat');
  }
  return bad(`服务端 for(state.online) 未排除 uid，客户端也不判自己${localEcho ? '，且 submit() 本地又插一条 → 必然双发' : ''}`,
    'ws.ts case chat + client submit()');
});

def('A3', '账号', '键盘接管：双击取消托管不吞输入框里的按键', 'code', () => {
  const hs = keydownHandlers(CODE.agent);
  if (!hs.length) return bad('agentfarm.js 里找不到任何 window keydown 监听（结构变了）');
  const dismiss = hs.filter(h => /_lastKeyTime|agent-dismiss|已取消托管/.test(h.body));
  if (!dismiss.length) return bad('找不到「双击取消托管」的 keydown 监听');
  const guarded = dismiss.every(h => /tagName\s*===\s*'(?:INPUT|TEXTAREA)'|isContentEditable|tagName.*INPUT|tagName.*TEXTAREA/.test(h.body));
  const which = dismiss.map((h, i) => `#${i + 1}@${h.at}`).join(',');
  return guarded
    ? ok('取消托管监听已加输入框豁免', `agentfarm.js keydown ${which}`)
    : bad('取消托管监听未判 e.target：聊天/指挥框里 1 秒敲两个字符就会取消托管', `agentfarm.js keydown ${which}`);
});

def('A4', '账号', '私聊浮层（af-wxdm）事件挂在活 socket 上（重连后仍挂）', 'code', () => {
  const wrapCalls = [...CODE.agent.matchAll(/wxdmWrap\s*\(/g)];
  const defSite = CODE.agent.indexOf('function wxdmWrap');
  if (defSite < 0) return bad('agentfarm.js 里没有 wxdmWrap（私聊浮层实现不见了）');
  // 找出 WebSocket 构造点，看它前后 1200 字符内有没有 wxdmWrap(ws) 的挂载
  const wsSites = [...CODE.agent.matchAll(/new\s+WebSocket\s*\(/g)].map(m => m.index);
  const hookedAtConnect = wsSites.some((idx) => {
    const around = CODE.agent.slice(Math.max(0, idx - 400), idx + 1400);
    return /wxdmWrap\s*\(\s*(?:ws|socket|sock|s)\s*\)/.test(around);
  });
  // 也接受「WebSocket 构造器被包了一层」的写法
  const patchedCtor = /WebSocket\s*=\s*(?:function|class)|__AfWebSocket|const\s+OrigWS/.test(CODE.agent);
  // 也接受「socket-open 钩子数组」的写法：ws.onopen 里跑钩子，钩子注册 wxdmWrap
  const hookWired = /afOnSocketOpen\s*\(\s*wxdmWrap\s*\)/.test(CODE.agent)
    && /afRunSocketOpenHooks\s*\(\s*(?:ws|socket|sock|s)\s*\)/.test(CODE.agent);
  const callsOutsideIife = wrapCalls.filter(m => !/try\s*\{\s*if\s*\(\s*ws\s*\)/.test(CODE.agent.slice(Math.max(0, m.index - 20), m.index + 4)));
  if (hookedAtConnect || patchedCtor || hookWired) return ok(`私聊事件在 socket 建立处挂载（重连后自动生效${hookWired ? '，socket-open 钩子' : ''}）`, 'agentfarm.js wxdmWrap ↔ new WebSocket');
  const onlyLoadTime = /try\s*\{\s*if\s*\(\s*ws\s*\)\s*wxdmWrap\(ws\)\s*;?\s*\}\s*catch/.test(CODE.agent);
  return bad(onlyLoadTime
    ? '仅脚本加载期 `if (ws) wxdmWrap(ws)` 挂一次：加载时 ws=null 不执行，重连也不补挂 → 私聊永远收不到消息'
    : '找不到 socket 建立时挂载 wxdmWrap 的调用点',
    `wxdmWrap 定义 ${defSite}, new WebSocket 处 ${wsSites.length} 个, 挂载点 ${callsOutsideIife.length}`);
});

// =====================================================================
// 农业与物资
// =====================================================================
def('F1', '农业', '偷菜可见：/af/farm 的 stealable + 玩家能看懂的文案', 'code', () => {
  const farmApi = /\/af\/farm(?![a-z/-])/.test(CODE.agent);
  const stealText = /偷/.test(CODE.agent);
  const stealable = /stealable/.test(CODE.agent);
  const problems = [];
  if (!farmApi) problems.push('客户端不请求 /af/farm（拿不到「谁的地/成熟了几株」）');
  if (!stealable) problems.push('客户端不消费 stealable 汇总');
  if (!stealText) problems.push('玩家可见文案里 0 处「偷」，规则不可发现');
  return problems.length ? bad(problems.join('；'), 'client/mod/agentfarm.js') : ok('农田面板展示可偷数量与说明', '/af/farm?stealable');
});

def('F2', '农业', '「不能给别人种地」可见：服务端回执给本人 + 客户端展示地块归属', 'code', () => {
  const plant = caseBlock(CODE.ws, 'plant', { kind: 'action' });
  if (!plant) return bad('ws.ts 找不到 action === \'plant\' 分支');
  const srvRejectMsg = /不能替他种|别人的地|已被|sowBlocked|sowBlockedByOtherOwner/.test(plant);
  const srvToSender = /result\s*=\s*\{\s*ok:\s*false/.test(plant);
  const clientOwner = /ownerNick|\.mine\b|mine\s*===|是\s*.{0,6}的地/.test(CODE.agent);
  const problems = [];
  if (!srvRejectMsg) problems.push('服务端无「这块地是别人的」拒绝文案');
  if (!srvToSender) problems.push('拒绝分支不是 ok:false 回执（会被静默丢弃）');
  if (!clientOwner) problems.push('客户端不展示地块归属（玩家看不出这块地是谁的）');
  return problems.length ? bad(problems.join('；'), 'ws.ts action=plant + client 农田面板')
    : ok('服务端拒绝 + 客户端归属展示齐备', 'ws.ts action=plant / /af/farm owner');
});

def('F3', '农业', '洒水器购买入口（77/78/79 在玩家端可买到）', 'code', () => {
  const shopUi = /洒水器/.test(CODE.agent);
  const ids = [77, 78, 79].filter((n) => new RegExp(`\\b${n}\\b`).test(CODE.agent));
  const buyPath = /action\s*:\s*'buy'|'act'[\s\S]{0,80}'buy'|t:\s*'act'/.test(CODE.agent);
  const problems = [];
  if (!shopUi) problems.push('客户端 0 处「洒水器」文案（无购买入口）');
  if (ids.length < 3) problems.push(`客户端只出现洒水器 id ${ids.join('/') || '无'}（需要 77/78/79 三档）`);
  if (!buyPath) problems.push('客户端无 act buy 购买通道');
  return problems.length ? bad(problems.join('；'), 'client/mod/agentfarm.js 商店/农田面板')
    : ok('洒水器三档在玩家端可购买', 'ids 77/78/79 + act buy');
});

def('F4', '农业', '洒水器放置与覆盖范围可视化（服务端 publish + 客户端渲染 sprinklers）', 'code', () => {
  const place = caseBlock(CODE.ws, 'place', { kind: 'action' });
  const srvPublish = place ? /publish\s*\(/.test(place) : false;
  const clientRender = /sprinklers/.test(CODE.agent);
  const rangeShown = /range|覆盖/.test(CODE.agent);
  const problems = [];
  if (!place) problems.push('ws.ts 找不到 action === \'place\'');
  else if (!srvPublish) problems.push('act place 无 publish（玩家端无感）');
  if (!clientRender) problems.push('客户端不渲染 /af/farm 的 sprinklers（Agent 装的洒水器在画面里不存在）');
  if (!rangeShown) problems.push('客户端不展示覆盖范围');
  return problems.length ? bad(problems.join('；'), 'ws.ts action=place + /af/farm sprinklers')
    : ok('放置有播报，客户端画覆盖范围', 'ws.ts place.publish + sprinklers[].range');
});

def('F5', '农业', '回炉回收入口（玩家端能看到木材→金币）', 'code', () => {
  const ui = /回炉/.test(CODE.agent);
  const api = /recycle/.test(CODE.agent);
  const price = /回收价|每.{0,4}得|coins/.test(CODE.agent);
  const problems = [];
  if (!ui) problems.push('客户端 0 处「回炉」（无入口）');
  if (!api) problems.push('客户端从不发 recycle 动作');
  if (!price) problems.push('客户端无回收价展示');
  return problems.length ? bad(problems.join('；'), 'client/mod/agentfarm.js')
    : ok('回炉入口 + 回收价展示', 'act recycle');
});

// =====================================================================
// 社交与进程
// =====================================================================
def('S1', '社交', '节日赛事进行中计分 / 排名 / 结算可见', 'endpoint', () => {
  const srvRoute = hasRoute('/af/festival');
  const clientApi = /\/af\/festival/.test(CODE.agent);
  const clientRank = /myRank|rank/.test(CODE.agent);
  const clientScore = /myScore|score/.test(CODE.agent);
  const problems = [];
  if (!srvRoute) problems.push('服务端无 /af/festival（分数只在世界桶里，玩家不可能拿到）');
  if (!clientApi) problems.push('客户端不请求 /af/festival');
  if (!clientRank) problems.push('客户端不渲染排名');
  if (!clientScore) problems.push('客户端不渲染分数');
  return problems.length ? bad(problems.join('；'), 'http.ts /af/festival + client')
    : ok('计分/排名/结算三面可见', '/af/festival');
});

def('S2', '社交', '公告按钮不被其它固定元素压住（几何+层级计算）', 'geom', () => {
  const notice = inlineStyle('af-notice-btn');
  if (!notice) return bad('找不到 #af-notice-btn 的内联样式');
  const zOf = (d) => {
    const raw = d['z-index'] ?? d.zIndex;
    return raw == null ? 0 : (evalLen(raw, { vw: 800, vh: 600 }) ?? Number(String(raw)) ?? 0);
  };
  const layers = ruleDecls('#af-map-layers');
  const tut = ruleDecls('#af-tut-bar');
  const results = [];
  for (const [label, vp] of Object.entries(VIEWPORTS)) {
    const nb = boxOf(notice, { ...vp, textLen: 2 });
    const covers = [];
    if (layers) {
      const lb = boxOf(layers, { ...vp, textLen: 4, fallbackWidth: 120 });
      const ov = overlap(nb, lb);
      if (ov && zOf(layers) >= zOf(notice)) covers.push(`#af-map-layers(${ov.w}×${ov.h}px)`);
    }
    if (tut) {
      const tb = boxOf(tut, { ...vp, textLen: 8, fallbackWidth: 300 });
      const ov = overlap(nb, tb);
      if (ov && zOf(tut) >= zOf(notice)) covers.push(`#af-tut-bar(${ov.w}×${ov.h}px)`);
    }
    results.push({ label, nb, covers });
  }
  const badOnes = results.filter(r => r.covers.length);
  const stuck = results.filter(r => !r.nb.inViewport);
  if (badOnes.length) {
    return bad(`公告按钮被覆盖：${badOnes.map(r => `${r.label} ← ${r.covers.join('/')}`).join('；')}`,
      `notice@top=${results[0].nb.top}px z=${zOf(notice)}`);
  }
  if (stuck.length) {
    return bad(`公告按钮跑出视口：${stuck.map(r => `${r.label}(top=${r.nb.top},bottom=${Math.round(r.nb.bottom)})`).join('；')}`,
      `notice@top=${results[0].nb.top}px`);
  }
  return ok(`三档视口均无覆盖、均在视口内（top=${Math.round(results[0].nb.top)}, bottom=${Math.round(results[0].nb.bottom)}）`,
    `#af-notice-btn vs #af-map-layers(top=${layers ? Math.round(boxOf(layers, VIEWPORTS['800x600（原版画布）']).top) : 'n/a'})`);
});

// =====================================================================
// UI 设计系统
// =====================================================================
const GHOSTS = ['--af-c-parchment', '--af-c-ink', '--af-c-ink-soft', '--af-c-overlay', '--af-c-black-50'];
def('D1', '设计', '未定义 token 引用归零（5 个幽灵变量 + 全仓 var(--af-*)）', 'token', () => {
  const defined = new Set(TOKENS.keys());
  const used = new Map();
  // tokens.css 里的 var() 引用先去掉注释再扫：注释里写 `var(--af-panel-w-*)` 会造出假名
  for (const [k, src] of Object.entries({ agent: SRC.agent, kit: SRC.kit, tokens: TOKENS_NO_COMMENT })) {
    for (const m of src.matchAll(/var\(\s*(--af-[a-z0-9-]+)/gi)) {
      if (!used.has(m[1])) used.set(m[1], new Set());
      used.get(m[1]).add(k);
    }
  }
  const dead = [...used.entries()].filter(([n]) => !defined.has(n));
  const ghostsStill = GHOSTS.filter(g => !defined.has(g));
  if (dead.length) {
    return bad(`${dead.length} 个 var() 无定义：${dead.map(([n, s]) => `${n}(${[...s].join(',')})`).join('、')}`,
      'tokens.css 定义数 ' + defined.size);
  }
  if (ghostsStill.length) return bad(`5 个幽灵变量仍缺：${ghostsStill.join('、')}`, 'tokens.css');
  return ok(`全部 ${used.size} 个 var(--af-*) 均有定义（含 5 个历史幽灵变量）`, `tokens.css 定义 ${defined.size} 个`);
});

def('D2', '设计', '可访问性语义：role / tabindex / aria-label + 焦点管理', 'code', () => {
  const all = CODE.agent + '\n' + CODE.kit;
  const roleCount = (all.match(/['"]role['"]|role="|role:\s*['"]/g) || []).length
    + (all.match(/setAttribute\(\s*['"]role['"]/g) || []).length;
  const tabCount = (all.match(/tabIndex|tabindex/gi) || []).length;
  const ariaCount = (all.match(/aria-[a-z]+/gi) || []).length;
  const focusMgmt = /focusInto|focus\(\)|focusablesIn|restoreFocus/.test(CODE.kit);
  const keyActivate = /Enter|' '|Space/.test(CODE.kit) && /keydown/.test(CODE.kit);
  const problems = [];
  if (roleCount < 1) problems.push('0 处 role（按钮不是 button 语义）');
  if (tabCount < 1) problems.push('0 处 tabindex（右侧 rail 不在 Tab 序列）');
  if (ariaCount < 1) problems.push('0 处 aria-*');
  if (!focusMgmt) problems.push('无打开面板 focus() / 关闭还原焦点');
  if (!keyActivate) problems.push('无可键盘激活（Enter/Space）');
  return problems.length ? bad(problems.join('；'), `role=${roleCount} tabindex=${tabCount} aria=${ariaCount}`)
    : ok(`role/aria/tabindex 齐备且面板有焦点管理（role=${roleCount}, tabindex=${tabCount}, aria=${ariaCount}）`,
      'af-ui/kit.js A11y 基线');
});

def('D3', '设计', '托管态键盘拦截不吞输入框（w/a/s/d 豁免）', 'code', () => {
  const hs = keydownHandlers(CODE.agent);
  const swallow = hs.filter(h => /'w'\s*,\s*'a'\s*,\s*'s'\s*,\s*'d'|'ArrowUp'[\s\S]{0,80}'d'/.test(h.body));
  if (!swallow.length) return bad('找不到托管态「吞方向键/wasd」的 keydown 监听（结构变了）');
  const guarded = swallow.filter(h => /tagName\s*===\s*'(?:INPUT|TEXTAREA)'|isContentEditable/.test(h.body));
  return guarded.length === swallow.length
    ? ok(`${swallow.length} 个拦截点均豁免 INPUT/TEXTAREA/contentEditable`, 'agentfarm.js 托管 keydown')
    : bad(`${swallow.length - guarded.length}/${swallow.length} 个拦截点未判 e.target：输入框里打不出 deepseek/sk-`,
      `拦截点 @${swallow.map(h => h.at).join(',')}`);
});

def('D4', '设计', '私聊浮层在 800×600 / 手机竖屏内（固定定位坐标计算）', 'geom', () => {
  const d = ruleDecls('#af-wxdm-panel');
  if (!d) return bad('找不到 #af-wxdm-panel 的 CSS 规则');
  const rows = [];
  const bads = [];
  for (const [label, vp] of Object.entries(VIEWPORTS)) {
    const b = boxOf(d, vp);
    rows.push(`${label}: top=${Math.round(b.top)} bottom=${Math.round(b.bottom)} h=${Math.round(b.h)}`);
    if (!b.inViewport) bads.push(label);
  }
  return bads.length
    ? bad(`越界：${bads.join('、')}（${rows.join('；')}）`, '#af-wxdm-panel')
    : ok(`三档视口均在视口内（${rows[0]}）`, '#af-wxdm-panel top:auto/bottom:10px');
});

def('D5', '设计', '常驻 DOM 预算门有效且真实节点 ≤10', 'gate', () => {
  // (a) 门禁是否量真实节点：ui-lint / ui-smoke 必须真的加载 agentfarm.js（否则只是比对手写常量）
  const lintLoads = /agentfarm/.test(CODE.lint);
  const smokeLoads = /agentfarm/.test(CODE.smoke);
  const lintCountsReal = /querySelectorAll|getElementById|childElementCount|walkAll|document\.body/.test(CODE.lint);
  const smokeCountsReal = /walkAll\(documentShim\.body|childElementCount/.test(CODE.smoke);
  // (b) 真实常驻面板：created 后 position:fixed 且默认 display:none（留在 DOM 里吃内存的那批）
  const panels = new Set();
  for (const m of CODE.agent.matchAll(/(?:\.id|\bid)\s*=\s*'(af-[a-z0-9-]+)'/g)) {
    const id = m[1];
    if (/btn$|input|scroll|log$|-x$|^af-hud/.test(id)) continue;
    const win = CODE.agent.slice(m.index, m.index + 2200);
    const fixed = /position\s*:\s*fixed/.test(win);
    const hidden = /display\s*:\s*none/.test(win) || /\.style\.display\s*=\s*'none'/.test(win);
    if (fixed && hidden) panels.add(id);
  }
  const kitResident = 6; // #af-ui-root + #af-hud + 3 分区 + toast 容器
  const realCount = panels.size + kitResident;
  // 门有效的口径：**至少一门读的是真实源码/真实 DOM**，而不是只比对手写常量。
  const gateOk = (lintLoads && lintCountsReal) || (smokeLoads && smokeCountsReal);
  const problems = [];
  if (!gateOk) {
    problems.push(`门禁仍是自证式（lint 读 agentfarm.js=${lintLoads}，lint 量真实节点=${lintCountsReal}，smoke 加载 agentfarm.js=${smokeLoads}）`);
  }
  if (realCount > 10) problems.push(`真实常驻节点 ${realCount} > 10（fixed+display:none 面板 ${panels.size} 个 + kit ${kitResident}）`);
  return problems.length
    ? bad(problems.join('；'), `panels=${[...panels].slice(0, 8).join(',')}${panels.size > 8 ? '…' : ''} (+${panels.size - 8 > 0 ? panels.size - 8 : 0})`)
    : ok(`门禁量真实节点，常驻 ${realCount} ≤ 10`, 'ui-lint + ui-smoke');
});

def('D6', '设计', 'z-index 分层：HUD 根 < 面板 < 模态；教程条不压按钮栈', 'geom', () => {
  const z = (name, fallback) => tokenPx(name, fallback);
  const hudRoot = z('--af-z-hud-root', 999999);
  const panel = z('--af-z-panel', 100000);
  const modal = z('--af-z-modal', 100200);
  const toast = z('--af-z-toast', 100300);
  const rail = z('--af-z-rail', 99990);
  const problems = [];
  if (!(hudRoot < panel)) problems.push(`HUD 根 ${hudRoot} 未低于面板 ${panel}（模态期间背后可点）`);
  if (!(panel <= modal)) problems.push(`面板 ${panel} 未低于模态 ${modal}`);
  if (!(toast > modal)) problems.push(`toast ${toast} 未压过模态 ${modal}`);
  // 教程条：判据是**几何不与右侧按钮栈重叠**（层级只要在面板级即可；
  // 单看 z 大于 rail 不算缺陷 —— 审计原条目说的是「整块重叠压住 6 个功能入口」）。
  const tut = ruleDecls('#af-tut-bar');
  const tutZ = tut ? (evalLen(tut['z-index'], { vw: 800, vh: 600 }) ?? null) : null;
  if (tut && tutZ != null && tutZ > modal) problems.push(`教程条 z=${tutZ} 高过模态 ${modal}（会盖住必须处理的面板）`);
  const RAIL = [
    ['af-agent-btn', 46], ['af-diary-btn', 78], ['af-card-btn', 110], ['af-market-btn', 174],
    ['af-roster-btn', 206], ['af-craft-btn', 238], ['af-notice-btn', 270], ['af-npc-btn', 302],
    ['af-poi-btn', 494], ['af-bigmap-btn', 526], ['af-relay-btn', 558], ['af-wxdm-btn', 590],
  ];
  const tutHits = [];
  if (tut) {
    for (const [label, vp] of Object.entries(VIEWPORTS)) {
      const tb = boxOf(tut, { ...vp, textLen: 8, fallbackWidth: 300 });
      for (const [id, top] of RAIL) {
        const decls = ruleDecls('#' + id) || inlineStyle(id);
        const b = decls ? boxOf(decls, { ...vp, textLen: 3 }, ) : { top, bottom: top + 28, left: vp.vw - 10 - 70, right: vp.vw - 10 };
        const bb = { ...b, top, bottom: top + 28, left: b.left ?? vp.vw - 80, right: b.right ?? vp.vw - 10 };
        if (overlap(tb, bb)) tutHits.push(`${vp.vw}×${vp.vh} × ${id}`);
      }
    }
  }
  if (tutHits.length) problems.push(`教程条压住入口：${tutHits.slice(0, 4).join('、')}${tutHits.length > 4 ? ` 等 ${tutHits.length} 处` : ''}`);
  return problems.length ? bad(problems.join('；'), `hud-root=${hudRoot} rail=${rail} panel=${panel} modal=${modal} toast=${toast}`)
    : ok(`分层正确（hud ${hudRoot} < rail ${rail} ≤ panel ${panel} < modal ${modal} < toast ${toast}），教程条不压入口`,
      '#af-ui-root / #af-tut-bar / tokens --af-z-*');
});

// ---------- 端点活体探测（可选，--base） ----------
const ENDPOINTS = [
  ['/af/items', 'D1 物品权威表'],
  ['/af/farm', 'F1/F2/F4 农田视图'],
  ['/af/market/mine', 'T1 我的挂单'],
  ['/af/festival', 'S1 节日赛事'],
  ['/af/stamina', 'S1 体力'],
  ['/af/saves', 'A1 存档位'],
];
async function probeEndpoints() {
  if (!BASE) return null;
  const out = [];
  for (const [ep, why] of ENDPOINTS) {
    let status = 'ERR', note = '';
    try {
      const r = await fetch(BASE + ep, { signal: AbortSignal.timeout(6000) });
      status = String(r.status);
      // 401 也证明路由存在（鉴权层在路由前）；只有 404 说明根本没有这个面
      note = r.status === 404 ? '路由不存在' : r.status === 401 ? '存在（需 token）' : r.status === 200 ? '存在' : `存在（HTTP ${r.status}）`;
    } catch (e) {
      note = String(e.message || e).slice(0, 60);
    }
    out.push({ ep, why, status, note, ok: status === '200' || status === '401' });
  }
  return out;
}

// ---------- 执行 ----------
const rows = [];
for (const c of CHECKS) {
  if (ONLY && !ONLY.has(c.id)) continue;
  let r;
  const t0 = Date.now();
  try { r = c.fn(); } catch (e) { r = bad('断言执行异常：' + String(e && e.message || e).slice(0, 120)); }
  const dt = Date.now() - t0;
  rows.push({ ...c, ...r, ms: dt });
}

const probs = await probeEndpoints();

const fails = rows.filter(r => !r.ok).length;

if (JSON_OUT) {
  console.log(JSON.stringify({
    when: new Date().toISOString(), base: BASE, total: rows.length, pass: rows.length - fails, fail: fails,
    rows: rows.map(r => ({ id: r.id, partition: r.partition, title: r.title, kind: r.kind, ok: r.ok, detail: r.detail, evidence: r.evidence })),
    endpoints: probs,
  }, null, 2));
} else {
  console.log('UI 第二轮修复 · blocker 复验（tools/ui-verify.mjs）');
  console.log(`仓库：${ROOT}　时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`);
  console.log(`断言口径：静态解析 client/ + server/ 源码；几何按 CSS 声明计算（800×600 / 1280×720 / 375×667 三档）`);
  if (BASE) console.log(`端点活体探测：${BASE}`);
  console.log('');
  const pad = (s, n) => {
    const w = [...String(s)].reduce((a, ch) => a + (ch.charCodeAt(0) > 127 ? 2 : 1), 0);
    return String(s) + ' '.repeat(Math.max(0, n - w));
  };
  // 按「显示宽度」截断（中文占 2 列），避免等宽终端里错位
  const clip = (s, n) => {
    let w = 0, out = '';
    for (const ch of String(s)) {
      const cw = ch.charCodeAt(0) > 127 ? 2 : 1;
      if (w + cw > n - 1) return out + '…';
      out += ch; w += cw;
    }
    return out;
  };
  const W_TITLE = 56;
  const LINE = 5 + 6 + W_TITLE + 10 + 6;
  console.log(pad('#', 5) + pad('分区', 6) + pad('断言', W_TITLE) + pad('类型', 10) + '结果');
  console.log('-'.repeat(LINE));
  for (const r of rows) {
    console.log(pad(r.id, 5) + pad(r.partition, 6) + pad(clip(r.title, W_TITLE), W_TITLE) + pad(r.kind, 10) + (r.ok ? 'PASS' : 'FAIL'));
  }
  console.log('-'.repeat(LINE));
  console.log(`合计 ${rows.length} 条：PASS ${rows.length - fails} / FAIL ${fails}`);
  console.log('');
  console.log('## 明细');
  for (const r of rows) {
    console.log(`\n[${r.ok ? 'PASS' : 'FAIL'}] ${r.id} ${r.title}`);
    console.log(`  结论：${r.detail}`);
    if (r.evidence) console.log(`  证据：${r.evidence}`);
  }
  if (probs) {
    console.log('\n## 端点活体探测（--base）');
    for (const p of probs) console.log(`  ${p.ok ? '[OK]  ' : '[FAIL]'} ${p.ep.padEnd(18)} ${p.status.padEnd(5)} ${p.note}  ← ${p.why}`);
  }
  console.log('\n## Markdown 表格（可直接贴报告）');
  console.log('| # | 分区 | 断言 | 结果 |');
  console.log('|---|---|---|---|');
  for (const r of rows) console.log(`| ${r.id} | ${r.partition} | ${r.title.replace(/\|/g, '\\|')} | ${r.ok ? 'PASS' : '**FAIL**'} |`);
}

process.exit(fails === 0 ? 0 : 1);
