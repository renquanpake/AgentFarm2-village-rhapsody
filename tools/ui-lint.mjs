#!/usr/bin/env node
// tools/ui-lint.mjs —— 旗舰视觉静态门（spec P4/R1.3/R4.4/R10.1）
//
// 门清单：
//  1) 裸色值：tokens 外裸 hex/rgba = 0（tokens.css 豁免；行内 /* af-color-allow */ 豁免）
//  2) 三态覆盖：af-* 面板点击绑定必须走 AFUI.on（direct onclick/addEventListener 计数 = 0）
//  3) 幽灵 token：var(--af-*) 引用必须在 tokens.css 里有定义（未定义 = 整条声明静默失效）
//  4) 刻度 token 化（本轮新增，带基线）：
//       font-size / border-radius / z-index / 动效时长(ms|s) / font-family
//     一律必须取 var(--af-*) 刻度，不许写字面值。
//  5) aria/role 覆盖率统计（带基线，只许升不许降）
//  6) 常驻 DOM 预算：**静态解析 agentfarm.js + kit.js 里真正 appendChild 到 body 的根节点**
//     （不再比对 kit.js 里手写常量 RESIDENT_NODES —— 那是自证式门）
//
// 存量基线：client/mod 里历史代码必然大量违规（2026-12-16 首次登记实测：字面字号 138 处 /
// 裸圆角 60 处 / 裸 z-index 37 处 / 字面动效时长 11 处 / 字面字体族 15 处 / 常驻根节点 51~53 个），
// 所以 4)5)6) 走**指纹基线**：
//   tools/ui-lint.baseline.json 记录当前每条违规的 {文件|规则|片段} 指纹与条数，
//   新出现的违规才红；老违规修掉后运行 --update-baseline 收紧基线（基线只许变小）。
//
// 用法：
//   node tools/ui-lint.mjs                    # 门（失败 exit 1）
//   node tools/ui-lint.mjs --update-baseline  # 重写存量基线（修完存量后跑一次）
//   node tools/ui-lint.mjs --src <mod 目录>    # 自测用：扫指定目录（默认 client/mod）
//   node tools/ui-lint.mjs --baseline <文件>   # 自测用：指定基线文件
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes('--' + f);
const opt = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const SRC = path.resolve(opt('src', path.join(ROOT, 'client', 'mod')));
const BASELINE_PATH = path.resolve(opt('baseline', path.join(HERE, 'ui-lint.baseline.json')));
const UPDATE = hasFlag('update-baseline');
const TOKENS = path.join(SRC, 'af-ui', 'tokens.css');

if (!existsSync(SRC)) {
  console.error(`[ui-lint] 扫描目录不存在：${SRC}`);
  process.exit(2);
}

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(css|js)$/.test(f)) out.push(p);
  }
  return out;
}
const rel = (f) => path.relative(SRC, f).split(path.sep).join('/');
const FILES = walk(SRC).sort();
const read = (f) => readFileSync(f, 'utf8');
/** 去掉 /* *\/ 块注释（保留行列：注释字符换成空格、换行保留）——注释里的示例不算真样式 */
const stripBlockComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
/** 是否可扫描的代码行（排除纯注释行与显式豁免行） */
const isCodeLine = (ln) => {
  const t = ln.trim();
  return !!t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*') && !ln.includes('af-token-allow');
};

let fails = 0;
const fail = (msg) => { fails++; console.error(msg); };

// ============================================================
// 基线读写
// ============================================================
let baseline = { version: 2, rules: {}, aria: {}, residentDom: {} };
if (existsSync(BASELINE_PATH)) {
  try { baseline = JSON.parse(read(BASELINE_PATH)); } catch (e) {
    console.error(`[ui-lint] 基线文件解析失败（按空基线跑）：${e.message}`);
  }
}
baseline.version = 2;
baseline.rules = baseline.rules || {};
baseline.aria = baseline.aria || {};
baseline.residentDom = baseline.residentDom || {};

// ============================================================
// 1) 裸色值扫描（硬门，存量 = 0）
// ============================================================
const COLOR_HEX = /#[0-9a-fA-F]{3,8}\b/;
const COLOR_RGB = /rgba?\(\s*\d/;
let bareColors = 0;
for (const file of FILES) {
  if (path.resolve(file) === path.resolve(TOKENS)) continue; // R1.3：tokens 是唯一切入点
  const lines = read(file).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.includes('af-color-allow')) continue;
    if (COLOR_HEX.test(ln) || COLOR_RGB.test(ln)) {
      bareColors++;
      if (bareColors <= 12) console.error(`[ui-lint] 裸色值 ${rel(file)}:${i + 1}  ${ln.trim().slice(0, 90)}`);
    }
  }
}
if (bareColors) fail(`[ui-lint] FAIL：tokens 外裸色值 ${bareColors} 处（R1.3 要求 0；确需字面量加 /* af-color-allow */ 并说明）`);
else console.log('[ui-lint] OK：tokens 外裸色值 = 0');

// ============================================================
// 2) 三态覆盖：af-* 面板点击绑定走 AFUI.on（硬门，存量 = 0）
// ============================================================
let directClicks = 0;
for (const file of FILES) {
  if (path.basename(file) === 'kit.js') continue; // AFUI.on 本体
  const lines = read(file).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/\.onclick\s*=/.test(ln) || /addEventListener\(\s*['"]click['"]/.test(ln)) {
      if (/document\s*\.addEventListener|window\s*\.addEventListener/.test(ln)) continue;
      directClicks++;
      if (directClicks <= 10) console.error(`[ui-lint] 直接点击绑定 ${rel(file)}:${i + 1}  ${ln.trim().slice(0, 90)}`);
    }
  }
}
if (directClicks) fail(`[ui-lint] FAIL：af-* 面板存在 ${directClicks} 处直接点击绑定（R4.4 要求 100% 三态覆盖 -> 统一 AFUI.on）`);
else console.log('[ui-lint] OK：af-* 面板点击绑定 100% 走 AFUI.on（三态覆盖）');

// ============================================================
// 3) 未定义的 CSS 变量（幽灵 var，硬门）
//    变量定义缺失时整条 CSS 声明会被浏览器丢弃 —— 静默失效，必须进门。
// ============================================================
const tokenSrc = read(TOKENS);
const definedVars = new Set([...tokenSrc.matchAll(/(--af-[a-z0-9-]+)\s*:/gi)].map((x) => x[1]));
const ghostUse = new Map();
for (const file of FILES) {
  const lines = stripBlockComments(read(file)).split('\n');
  for (const ln of lines) {
    if (!isCodeLine(ln)) continue;
    const mm = [...ln.matchAll(/var\(\s*(--af-[a-z0-9-]+)/gi)];
    for (const m2 of mm) {
      const name = m2[1];
      if (definedVars.has(name)) continue;
      if (!ghostUse.has(name)) ghostUse.set(name, new Set());
      ghostUse.get(name).add(rel(file));
    }
  }
}
if (ghostUse.size) {
  fail(`[ui-lint] FAIL：${ghostUse.size} 个 var() 引用了 tokens.css 里不存在的变量（静默失效）`);
  for (const [name, files] of [...ghostUse.entries()].sort()) console.error(`  ${name} <- ${[...files].join(', ')}`);
} else {
  console.log(`[ui-lint] OK：var(--af-*) 引用全部有定义（已定义 ${definedVars.size} 个）`);
}

// ============================================================
// 4) 刻度 token 化（指纹基线门）
// ============================================================
/** 去掉 var(--af-*, fallback) 后剩下的字面值 */
const stripVars = (v) => String(v).replace(/var\(\s*--[a-z0-9-]+\s*(?:,[^()]*(?:\([^()]*\))?[^()]*)?\)/gi, '');
const normSnippet = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 60);

/** 一条规则 = 一个抽取器：返回 [{snippet}] */
const TOKEN_RULES = {
  'font-size': {
    label: '字号必须取 var(--af-font-size-*)',
    scan(ln) {
      const out = [];
      for (const m of ln.matchAll(/font-size\s*:\s*([^;}'"`]+)/gi)) {
        const v = m[1].trim();
        if (/^var\(--af-font-size-/.test(v)) continue;
        const rest = stripVars(v).trim();
        if (!rest || /^(inherit|unset|initial|normal)$/i.test(rest)) continue;
        if (!/\d+(?:\.\d+)?(?:px|rem|em|pt)\b/i.test(rest)) continue;
        out.push({ snippet: normSnippet(`font-size:${v}`) });
      }
      // font 简写里的字面字号：font: 600 14px var(--af-font-px)
      for (const m of ln.matchAll(/(?<![-\w])font\s*:\s*([^;}]+)/gi)) {
        const v = m[1].trim();
        if (/var\(--af-font-size-/.test(v)) continue;
        const rest = stripVars(v).trim();
        const sizeM = rest.match(/\d+(?:\.\d+)?(?:px|rem|em|pt)\b/i);
        if (!sizeM) continue;
        out.push({ snippet: normSnippet(`font:${v}`) });
      }
      return out;
    },
  },
  'border-radius': {
    label: '圆角必须取 var(--af-r-*) / var(--af-msg-radius)',
    scan(ln) {
      const out = [];
      for (const m of ln.matchAll(/border-radius\s*:\s*([^;}'"`]+)/gi)) {
        const v = m[1].trim();
        const rest = stripVars(v).trim();
        if (!rest || /^(0|0px|0%|none)$/i.test(rest)) continue;
        if (!/[0-9%]/.test(rest)) continue;
        out.push({ snippet: normSnippet(`border-radius:${v}`) });
      }
      return out;
    },
  },
  'z-index': {
    label: '层级必须取 var(--af-z-*)',
    scan(ln) {
      const out = [];
      for (const m of ln.matchAll(/(?:z-index|zIndex)\s*[:=]\s*['"]?([^;}'"`,]+)/gi)) {
        const v = m[1].trim();
        if (/^var\(--af-z-/.test(v)) continue;
        if (/^(auto|inherit|unset|initial|0)$/i.test(v)) continue;
        if (!/^-?\d+$/.test(v)) continue;
        out.push({ snippet: normSnippet(`z-index:${v}`) });
      }
      return out;
    },
  },
  'motion-duration': {
    label: '动效时长必须取 var(--af-d-*) / var(--af-stagger-step)',
    scan(ln) {
      const out = [];
      for (const m of ln.matchAll(/(?:animation|transition)(?:-duration)?\s*[:=]\s*['"]?([^;}'"`]+)/gi)) {
        const v = m[1].trim();
        const rest = stripVars(v);
        const d = rest.match(/\d+(?:\.\d+)?(?:ms|s)\b/gi);
        if (!d) continue;
        if (d.every((x) => /^0(?:ms|s)?$/i.test(x) || /^\.?0+s$/i.test(x))) continue;
        out.push({ snippet: normSnippet(`${m[0].split(/[:=]/)[0].trim().toLowerCase()}:${d.join('+')}`) });
      }
      return out;
    },
  },
  'font-family': {
    label: '字体族必须取 var(--af-font-px)',
    scan(ln) {
      const out = [];
      for (const m of ln.matchAll(/(?:font-family|fontFamily)\s*:\s*([^;}]+)/gi)) {
        const v = m[1].trim();
        if (/var\(--af-font-px/.test(v)) continue;
        if (/^(inherit|unset|initial)$/i.test(v)) continue;
        if (!v) continue;
        out.push({ snippet: normSnippet(`font-family:${v}`) });
      }
      // font 简写里的字面字体族：font: 12px "Microsoft YaHei", sans-serif
      for (const m of ln.matchAll(/(?<![-\w])font\s*:\s*([^;}]+)/gi)) {
        const v = m[1].trim();
        if (/var\(--af-font-px/.test(v)) continue;
        const rest = stripVars(v).replace(/\d+(?:\.\d+)?(?:px|rem|em|pt)(?:\s*\/\s*[\d.]+)?/gi, '').trim();
        const fam = rest.replace(/\b(?:italic|oblique|bold|bolder|lighter|normal|small-caps|[1-9]00)\b/gi, '').trim();
        if (!/['"a-z]/i.test(fam)) continue;
        if (/^\/?[\d.\s]*$/.test(fam)) continue;
        out.push({ snippet: normSnippet(`font-family(font):${fam || v}`) });
      }
      return out;
    },
  },
};

const tokenViolations = {}; // rule -> Map(key -> count)
for (const rule of Object.keys(TOKEN_RULES)) tokenViolations[rule] = new Map();
for (const file of FILES) {
  if (path.resolve(file) === path.resolve(TOKENS)) continue; // token 定义处豁免
  const lines = stripBlockComments(read(file)).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!isCodeLine(ln)) continue;
    for (const rule of Object.keys(TOKEN_RULES)) {
      for (const hit of TOKEN_RULES[rule].scan(ln)) {
        const key = `${rel(file)}|${hit.snippet}`;
        const m = tokenViolations[rule];
        m.set(key, (m.get(key) || 0) + 1);
      }
    }
  }
}

// ============================================================
// 5) aria / role 覆盖率
// ============================================================
let interactiveCount = 0;
let ariaCount = 0;
const ariaFiles = new Set();
for (const file of FILES) {
  if (/\.css$/i.test(file)) continue; // CSS 里的 [role="button"] 是选择器，不是可访问性覆盖
  const src = stripBlockComments(read(file)); // 注释里提到 aria-label 不算覆盖
  interactiveCount += (src.match(/\b(?:aOn|AFUI\.on|AFUNI\.on)\s*\(/g) || []).length
    + (src.match(/(?<!document\s*)(?<!window\s*)addEventListener\(\s*['"]click['"]/g) || []).length;
  const ariaHits = (src.match(/aria-[a-z]+/g) || []).length
    + (src.match(/\brole\s*[:=]\s*['"][a-z]+['"]/g) || []).length
    + (src.match(/setAttribute\(\s*['"]role['"]/g) || []).length;
  ariaCount += ariaHits;
  if (ariaHits) ariaFiles.add(rel(file));
}
const ariaRatio = interactiveCount ? ariaCount / interactiveCount : 0;
const ariaPct = (ariaRatio * 100).toFixed(1);

// ============================================================
// 6) 常驻 DOM 预算：静态解析 body.appendChild 根节点
// ============================================================
const DOM_SOURCES = ['agentfarm.js', 'af-ui/kit.js'];
// 显式非驻留白名单（必须有理由；只放「生命周期明确短暂」的节点）
const DOM_WHITELIST = {
  '#af-login': '登录/大厅层：startGame 成功后 loginEl.remove()',
};

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 从第 lineIdx 行往上找包的最近的函数声明（要求函数体覆盖 lineIdx） */
function enclosingFunction(lines, lineIdx) {
  for (let i = lineIdx; i >= 0 && lineIdx - i < 500; i--) {
    const m = lines[i].match(/^\s*function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/);
    if (!m) continue;
    let depth = 0;
    for (let j = i; j <= lineIdx; j++) {
      for (const ch of lines[j]) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth <= 0 && j < lineIdx) break;
    }
    if (depth > 0) return { name: m[1], params: m[2].split(',').map((s) => s.trim()).filter(Boolean), line: i };
  }
  return null;
}

/** 在 append 之前找 `<var>.id = '...'`，解析出选择器（或动态 id 参数名） */
function resolveSelector(lines, lineIdx, varName) {
  // 第一轮：只看 id（id 才是可点名的稳定标识），优先于 className
  for (let i = lineIdx - 1; i >= 0 && lineIdx - i < 160; i--) {
    const ln = lines[i];
    const lit = ln.match(new RegExp('\\b' + escRe(varName) + '\\s*\\.\\s*id\\s*=\\s*[\'"]([^\'"]+)[\'"]'));
    if (lit) return { sel: '#' + lit[1], line: i + 1 };
    const sa = ln.match(new RegExp('\\b' + escRe(varName) + '\\s*\\.\\s*setAttribute\\(\\s*[\'"]id[\'"]\\s*,\\s*[\'"]([^\'"]+)'));
    if (sa) return { sel: '#' + sa[1], line: i + 1 };
    const dyn = ln.match(new RegExp('\\b' + escRe(varName) + '\\s*\\.\\s*id\\s*=\\s*([A-Za-z_$][\\w$]*)'));
    if (dyn) return { param: dyn[1], line: i + 1 };
    if (new RegExp('\\b(?:const|let|var)\\s+' + escRe(varName) + '\\s*=').test(ln)) break;
  }
  // 第二轮：无 id 时退到 className
  for (let i = lineIdx - 1; i >= 0 && lineIdx - i < 160; i--) {
    const ln = lines[i];
    const cls = ln.match(new RegExp('\\b' + escRe(varName) + '\\s*\\.\\s*className\\s*=\\s*[\'"]([^\'"]+)'));
    if (cls) return { sel: '.' + cls[1].split(/\s+/)[0], line: i + 1 };
    if (new RegExp('\\b(?:const|let|var)\\s+' + escRe(varName) + '\\s*=').test(ln)) break;
  }
  return null;
}

/** 行首花括号深度表（用于把「辅助构造器」的调用点限定在同一作用域内，避免同名函数互相污染） */
function braceDepths(lines) {
  const depthBefore = new Array(lines.length);
  let d = 0;
  for (let i = 0; i < lines.length; i++) {
    depthBefore[i] = d;
    for (const ch of lines[i]) {
      if (ch === '{') d++;
      else if (ch === '}') d--;
    }
  }
  return depthBefore;
}

/** 辅助构造器模式：p.id = id（id 是形参）→ 用同一作用域内调用点的字面首参还原节点 */
function selectorFromParamCalls(lines, fnName, paramName, fnParams, declLine) {
  const idx = (fnParams || []).indexOf(paramName);
  if (idx < 0) return [];
  const depthBefore = braceDepths(lines);
  const d = declLine >= 0 ? depthBefore[declLine] : 0;
  let lo = 0; let hi = lines.length - 1;
  if (declLine >= 0) {
    for (let i = declLine; i >= 0; i--) if (depthBefore[i] < d) { lo = i + 1; break; }
    for (let i = declLine; i < lines.length; i++) if (depthBefore[i] < d) { hi = i - 1; break; }
  }
  const out = [];
  for (let i = lo; i <= hi; i++) {
    const ln = lines[i];
    if (new RegExp('function\\s+' + escRe(fnName) + '\\s*\\(').test(ln)) continue;
    if (depthBefore[i] !== d) continue; // 只在同层作用域找调用点
    const re = new RegExp('\\b' + escRe(fnName) + '\\s*\\(');
    const m = ln.match(re);
    if (!m) continue;
    // 取首个实参（字面量则用）
    let start = m.index + m[0].length;
    let depth = 0; let arg = '';
    for (let j = start; j < ln.length; j++) {
      const ch = ln[j];
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') { if (depth === 0) break; depth--; }
      if (ch === ',' && depth === 0) break;
      arg += ch;
    }
    const a = arg.trim();
    const s = a.match(/^['"]([^'"]+)['"]$/);
    if (s) out.push({ sel: '#' + s[1], line: i + 1, via: fnName });
  }
  return out;
}

const domNodes = new Map(); // sel -> {firstLine, via, source}
const domUnresolved = [];
const domDuplicates = [];
for (const relSrc of DOM_SOURCES) {
  const file = path.join(SRC, relSrc);
  if (!existsSync(file)) continue;
  const lines = read(file).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const appends = [...ln.matchAll(/(?:document\s*\.\s*body|document\.body)\s*\.\s*appendChild\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)];
    const htmlIns = [...ln.matchAll(/(?:document\s*\.\s*body)\s*\.\s*insertAdjacentHTML\s*\([^,]+,\s*['"`]([^'"`]+)/g)];
    for (const a of appends) {
      const varName = a[1];
      // 自反瞬态：append 后 3 行内就被 removeChild / remove() —— 不计入常驻
      const tail = lines.slice(i + 1, i + 4).join('\n');
      const selfRemoved = new RegExp('(?:removeChild\\(\\s*' + escRe(varName) + '\\s*\\)|\\b' + escRe(varName) + '\\.remove\\(\\))').test(tail);
      const r = resolveSelector(lines, i, varName);
      let sels = [];
      if (r && r.sel) sels = [{ sel: r.sel, line: r.line }];
      else if (r && r.param) {
        const fn = enclosingFunction(lines, i);
        sels = fn ? selectorFromParamCalls(lines, fn.name, r.param, fn.params, fn.line) : [];
        if (!sels.length) sels = [{ sel: `?${r.param}(via ${fn ? fn.name : '?'})`, line: i + 1 }];
      } else {
        // 重新挂载既有节点（getElementById 取回 / for..of 循环里的既有元素）不是新根节点
        const reParent = new RegExp('(?:getElementById|for\\s*\\(\\s*(?:const|let|var)\\s+' + escRe(varName) + '\\s+of)');
        if (reParent.test(lines.slice(Math.max(0, i - 40), i).join('\n'))) {
          domUnresolved.push({ sel: `?${varName}`, line: i + 1, at: i + 1, source: relSrc, why: '重新挂载既有节点（非新增常驻根）' });
          continue;
        }
        sels = [{ sel: `?${varName}(${relSrc})`, line: i + 1 }];
      }
      for (const s of sels) {
        const node = { sel: s.sel, line: s.line, at: i + 1, source: relSrc, transient: selfRemoved };
        if (selfRemoved) { domUnresolved.push({ ...node, why: '自反瞬态（append 后即刻 remove）' }); continue; }
        if (DOM_WHITELIST[s.sel]) { domUnresolved.push({ ...node, why: DOM_WHITELIST[s.sel] }); continue; }
        if (domNodes.has(s.sel)) { domDuplicates.push({ ...node, first: domNodes.get(s.sel).at }); continue; }
        domNodes.set(s.sel, node);
      }
    }
    for (const h of htmlIns) {
      const idm = h[1].match(/id\s*=\s*["']([^"']+)["']/);
      const sel = idm ? '#' + idm[1] : `?insertAdjacentHTML@L${i + 1}`;
      if (!domNodes.has(sel)) domNodes.set(sel, { sel, line: i + 1, at: i + 1, source: relSrc, transient: false });
    }
  }
}
const residentSelectors = [...domNodes.keys()].sort();
const staticCount = residentSelectors.length;
const staticBaseline = (baseline.residentDom.selectors || []).slice().sort();
const newSelectors = residentSelectors.filter((s) => !staticBaseline.includes(s));
const removedSelectors = staticBaseline.filter((s) => !residentSelectors.includes(s));
const unresolvedList = residentSelectors.filter((s) => s.startsWith('?'));

console.log(`[ui-lint] 常驻 DOM（静态解析 ${DOM_SOURCES.join(' + ')}）：当前实际常驻根节点数 = ${staticCount}`);
console.log(`          目标 R10.1 预算 ≤ 10；基线登记 ${staticBaseline.length} 个${staticCount > 10 ? `，距目标还差 ${staticCount - 10} 个（存量，需逐个回收）` : ''}`);
if (domUnresolved.length) {
  console.log(`          白名单豁免 ${domUnresolved.length} 处：`);
  for (const u of domUnresolved) console.log(`            - ${u.sel}（${u.source}:${u.at}）${u.why}`);
}
if (domDuplicates.length) {
  console.log(`          重复 append（同一节点二次挂载，实际不增节点）${domDuplicates.length} 处：`);
  for (const d of domDuplicates.slice(0, 6)) console.log(`            - ${d.sel}（${d.source}:${d.at} vs :${d.first}）`);
}
if (unresolvedList.length) {
  console.log(`          !! ${unresolvedList.length} 个根节点无法静态解析成选择器（新增时必须能点名，请写成 id 字面量）：`);
  for (const s of unresolvedList.slice(0, 12)) console.log(`            - ${s}（${domNodes.get(s).source}:${domNodes.get(s).at}）`);
}

// ============================================================
// 基线比对 + 报告
// ============================================================
const ruleStats = [];
let baselineTotal = 0;
for (const rule of Object.keys(TOKEN_RULES)) {
  const cur = tokenViolations[rule];
  const base = (baseline.rules[rule] && baseline.rules[rule].items) || {};
  let baseCount = 0;
  for (const v of Object.values(base)) baseCount += v;
  baselineTotal += baseCount;
  const newOnes = [];
  for (const [key, count] of cur) {
    const b = base[key] || 0;
    if (count > b) newOnes.push({ key, count, base: b });
  }
  let fixed = 0;
  for (const [key, b] of Object.entries(base)) {
    const c = cur.get(key) || 0;
    if (c < b) fixed += b - c;
  }
  ruleStats.push({ rule, label: TOKEN_RULES[rule].label, current: [...cur.values()].reduce((a, b) => a + b, 0), baseCount, fixed, newOnes });
}

const ariaBase = baseline.aria || {};
// 基线曾以 4 位小数存 ratio（29/97 → 0.299），实际比值 0.29896… 会小于它 → 假阳性。
// 现改为容忍 1e-4（比 4 位小数的粒度还粗一档），并优先用 covered 计数判定。
const ariaRegressed = ariaBase.ratio !== undefined && ariaRatio + 1e-4 < Number(ariaBase.ratio)
  || (ariaBase.covered !== undefined && ariaCount < Number(ariaBase.covered));

// ---------- 输出 ----------
for (const s of ruleStats) {
  const cur = `${s.current} 处（基线 ${s.baseCount}）`;
  if (UPDATE) { console.log(`[ui-lint] 登记 ${s.rule}：${s.current} 处（原基线 ${s.baseCount}）`); continue; }
  if (s.newOnes.length) {
    fail(`[ui-lint] FAIL：${s.rule} 新增违规 ${s.newOnes.length} 处 —— ${s.label}`);
    for (const n of s.newOnes.slice(0, 12)) {
      const [f, snippet] = n.key.split('|');
      console.error(`    + ${f}  「${snippet}」  ${n.base} -> ${n.count}`);
    }
  } else {
    console.log(`[ui-lint] OK：${s.rule} 无新增违规 · ${cur}${s.fixed ? ` · 存量已修复 ${s.fixed} 处（跑 --update-baseline 收紧）` : ''}`);
  }
}

if (UPDATE) {
  console.log(`[ui-lint] 登记 aria/role 覆盖：${ariaCount}/${interactiveCount} = ${ariaPct}%`);
} else if (ariaRegressed) {
  fail(`[ui-lint] FAIL：aria/role 覆盖率下降（当前 ${ariaCount}/${interactiveCount} = ${ariaPct}%，基线 ${ariaBase.covered}/${ariaBase.interactive} = ${((Number(ariaBase.ratio) || 0) * 100).toFixed(1)}%）`);
} else {
  console.log(`[ui-lint] OK：aria/role 覆盖 ${ariaCount}/${interactiveCount} = ${ariaPct}%（基线 ${((Number(ariaBase.ratio) || 0) * 100).toFixed(1)}%；只许升不许降${ariaCount === 0 ? ' —— 0% 意味着键盘用户无法触达任何入口，属审计 blocker，需专项排期' : ''}）`);
}

if (UPDATE) {
  console.log(`[ui-lint] 登记常驻根节点：${staticCount} 个（静态清单见基线 selectors）`);
} else if (newSelectors.length) {
  fail(`[ui-lint] FAIL：新增常驻根节点 ${newSelectors.length} 个（R10.1 预算 ≤10，当前 ${staticCount}）：`);
  for (const s of newSelectors) {
    const n = domNodes.get(s);
    console.error(`    + ${s}（${n.source}:${n.at}）`);
  }
}
if (UPDATE) {
  // 更新模式下不判定棘轮，只登记
} else if (staticCount > Number(baseline.residentDom.staticCount || 0)) {
  fail(`[ui-lint] FAIL：常驻根节点数 ${staticCount} > 基线 ${Number(baseline.residentDom.staticCount || 0)}（只许降不许升）`);
} else if (staticCount < Number(baseline.residentDom.staticCount || 0)) {
  console.log(`[ui-lint] 常驻根节点数已下降 ${baseline.residentDom.staticCount} -> ${staticCount}（跑 --update-baseline 收紧）`);
}
if (removedSelectors.length && !newSelectors.length) {
  console.log(`[ui-lint] 基线里 ${removedSelectors.length} 个常驻节点已不存在：${removedSelectors.slice(0, 8).join(', ')}${removedSelectors.length > 8 ? ' …' : ''}`);
}

// ---------- 写基线 ----------
if (UPDATE) {
  const out = {
    version: 2,
    generatedAt: new Date().toISOString().slice(0, 10),
    note: '存量违规指纹基线：门只对「新出现」的违规变红；修掉存量后跑 node tools/ui-lint.mjs --update-baseline 收紧（基线只许变小）。键 = 文件|片段，值 = 该片段出现次数。',
    rules: {},
    aria: { interactive: interactiveCount, covered: ariaCount, ratio: ariaRatio, files: [...ariaFiles] },
    residentDom: {
      budget: 10,
      note: '静态解析 agentfarm.js + kit.js 里 appendChild 到 body 的常驻根节点；selectors 为当前清单，staticCount 为当前实际数（棘轮：只许降）。liveCount/liveSelectors 由 ui-smoke 真机统计写入。',
      staticCount,
      whitelist: Object.keys(DOM_WHITELIST),
      transient: domUnresolved.map((u) => ({ sel: u.sel, source: u.source, at: u.at, why: u.why })),
      selectors: residentSelectors,
      liveCount: baseline.residentDom.liveCount ?? null,
      liveSelectors: baseline.residentDom.liveSelectors || [],
    },
  };
  for (const rule of Object.keys(TOKEN_RULES)) {
    const items = {};
    for (const [k, v] of tokenViolations[rule]) items[k] = v;
    out.rules[rule] = { label: TOKEN_RULES[rule].label, count: [...tokenViolations[rule].values()].reduce((a, b) => a + b, 0), items };
  }
  writeFileSync(BASELINE_PATH, JSON.stringify(out, null, 2) + '\n');
  const sum = Object.values(out.rules).reduce((a, r) => a + r.count, 0);
  console.log(`[ui-lint] 基线已写入 ${path.relative(ROOT, BASELINE_PATH)}：存量违规 ${sum} 处 / 常驻根节点 ${staticCount} 个 / aria ${ariaCount}/${interactiveCount}`);
  process.exit(0);
}

if (fails) {
  console.error(`[ui-lint] ${fails} 项未过`);
  process.exit(1);
}
console.log(`[ui-lint] 全部通过（存量违规 ${baselineTotal} 处仍在基线内，未新增）`);
