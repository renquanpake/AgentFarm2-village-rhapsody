#!/usr/bin/env node
// tools/stress-multi-agent.mjs —— P2-2 十人灰度压测（隔离实例，串台=0 硬门）
//
// 流程：复制仓库 data/ -> 隔离数据目录 -> 起隔离实例（端口 18140）-> 10 租户并发
//   注册 -> join（玩家 /ws）-> Agent 通道（/agent?token=）-> 各自农事动作（buy/till/plant/water）
//   -> 跨租户互寄信（act letter）-> 全员 inbox drain 断言 A 的消息绝不出现在 B 的 inbox。
// 指标：连接成功率 / 动作成功率 / P50/P95 动作延迟 / WS 消息量（/af/metrics.queues.ws）
//      / 内存增长（/af/metrics.proc.rssMb）/ 跨租户串台（断言级，0 才是过）。
//
// 用法：node tools/stress-multi-agent.mjs [租户数=10] [轮数=3]
// 退出码：0 = 全门绿；1 = 有门未过（详见输出表）。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(__dirname, '..');
const SERVER_DIR = join(REPO, 'server');
const require = createRequire(join(SERVER_DIR, 'package.json'));
const WebSocket = require('ws');

const TENANTS = Number(process.argv[2]) || 10;
const ROUNDS = Number(process.argv[3]) || 3;
const PORT = 18140;
const DATA_DIR = process.env.AF_STRESS_DATA_DIR || 'D:\\temp\\af-stress-data';
const HOST = `http://127.0.0.1:${PORT}`;
const RUN_ID = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

// ---------- 数据准备：复制仓库 data/ 到隔离目录 ----------
function prepDataDir() {
  if (existsSync(DATA_DIR)) rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  const src = join(REPO, 'data');
  let files = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      // saves/ backups/ 不复制：仓库旧档自带犁过的地/植物，会污染「干净世界」压测；服务端缺档按 seed 重建
      if (e.isDirectory() && (e.name === 'saves' || e.name === 'backups')) continue;
      const s = join(d, e.name), t = join(DATA_DIR, e.name);
      if (e.isDirectory()) { mkdirSync(t, { recursive: true }); walk(s); }
      else if (e.name !== 'accounts.json' && e.name !== 'agent-provider.json') { copyFileSync(s, t); files++; }
      // 账号/模型配置不复制：压测实例从零注册，避免污染仓库数据
    }
  };
  walk(src);
  return files;
}

// ---------- 隔离实例 ----------
function startServer() {
  const child = spawn(process.execPath, ['src/index.ts'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      AF_DATA_DIR: DATA_DIR,
      AF_NO_TUNNEL: '1',      // 不内网穿透
      AF_NO_GIT: '1',         // 不自动备份 commit
      AF_NO_MERCHANTS: '1',   // 关掉商人/经济周期，减少无关写放大
      AF_NO_NPC_SCHED: '1',   // 关掉 NPC 日程，降低噪声
      AF_LLM_DAILY_TOKENS: '0', // 压测不测 LLM（农事动作全走规则路径）
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {}); // 静默；错误走 stderr 聚合
  const errBuf = [];
  child.stderr.on('data', (b) => { if (errBuf.length < 4000) errBuf.push(b); });
  return { child, errTail: () => Buffer.concat(errBuf).toString('utf8').slice(-3000) };
}

async function waitHealthy(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`${HOST}/healthz`);
      if (res.ok) return true;
    } catch { /* 未就绪 */ }
    await sleep(300);
  }
  return false;
}

// ---------- HTTP ----------
async function httpJSON(pathname, opts = {}) {
  const res = await fetch(`${HOST}${pathname}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, ok: res.ok, j, text };
}

// ---------- WS 客户端 ----------
function openWS(pathname) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${pathname}`);
    const t = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } reject(new Error('ws connect timeout')); }, 10000);
    ws.on('open', () => { clearTimeout(t); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}
function recv(ws, match, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { clear(); reject(new Error(`recv timeout waiting ${JSON.stringify(match)}`)); }, timeoutMs);
    const onMsg = (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      let hit = true;
      for (const [k, v] of Object.entries(match)) if (m[k] !== v) { hit = false; break; }
      if (hit) { clear(); resolve(m); }
    };
    const clear = () => { clearTimeout(t); ws.off('message', onMsg); };
    ws.on('message', onMsg);
  });
}
function send(ws, obj) { ws.send(JSON.stringify(obj)); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);

// ---------- 主流程 ----------
const results = {
  runId: RUN_ID, tenants: TENANTS, rounds: ROUNDS,
  connections: { players: 0, agents: 0, playerFail: [], agentFail: [] },
  actions: { total: 0, ok: 0, fail: [], latencies: [] },
  letters: { sent: 0, delivered: 0, missing: [], leaked: [] },
  ws: { msgs: 0, bytes: 0, topTypes: [] },
  mem: { startMb: 0, endMb: 0, deltaMb: 0, peakMb: 0 },
  inbox: { backlog: 0, tenants: 0 },
  metricsSample: [],
  gates: {},
};

// 各自一条横向连续耕地带（读 village-farm.json 的 plantSoils + village-collision.json 的 blocked，
// 排除建筑/障碍格）——每轮向右挪一格，步行距离 1 格，绝无越界/穿房
function ownPlotRuns(n) {
  const f = JSON.parse(readFileSync(join(REPO, 'data', 'village-farm.json'), 'utf8'));
  const c = JSON.parse(readFileSync(join(REPO, 'data', 'village-collision.json'), 'utf8'));
  const blocked = new Set();
  for (let i = 0; i < c.blocked.length; i++) if (c.blocked[i]) blocked.add(i); // 扁平网格：index = gy*width+gx
  const runs = [];
  let lastX0 = -100;
  outer: for (let y = 0; y < f.soilH; y++)
    for (let x = 0; x + 3 < f.soilW; x++) {
      // runs 之间留 3 格空隙：租户 i 的 round r 用 (x0_i + r-1)，相邻 run 的轮次不得互相踩地
      if (x < lastX0 + 4) continue;
      let ok = true;
      for (let k = 0; k < 4; k++) {
        if (f.plantSoils[y * f.soilW + x + k] !== 1 || blocked.has(y * c.width + x + k)) { ok = false; break; }
      }
      if (ok) { runs.push({ x0: x, y }); lastX0 = x; if (runs.length >= n) break outer; }
    }
  return runs;
}

async function main() {
  console.log(`[stress] P2-2 十人灰度压测 run=${RUN_ID} 租户=${TENANTS} 轮=${ROUNDS}`);
  const dataFiles = prepDataDir();
  console.log(`[stress] 隔离数据目录就绪: ${DATA_DIR}（${dataFiles} 文件，仓库 data/ 已复制）`);
  serverRef = startServer();
  try {
    if (!(await waitHealthy())) throw new Error(`隔离实例 ${HOST} 未就绪\n${serverRef.errTail()}`);
    console.log(`[stress] 隔离实例就绪: ${HOST}`);

    // ---------- 1) 注册（顺序 + 间隔：服务端注册限流 5/秒，全并发会 429） ----------
    const tenants = [];
    for (let i = 0; i < TENANTS; i++) {
      const r = await httpJSON('/af/register', { method: 'POST', body: { username: `stress${String(i + 1).padStart(2, '0')}`, password: 'pass1234' } });
      if (r.status !== 200 || !r.j?.token) throw new Error(`注册失败 ${r.status}: ${r.text?.slice(0, 80)}`);
      const at = await httpJSON('/af/agent-token', { method: 'POST', body: { token: r.j.token } });
      if (at.status !== 200 || !at.j?.agentToken) throw new Error(`agent-token 失败 status=${at.status}`);
      tenants.push({ i, username: `stress${String(i + 1).padStart(2, '0')}`, token: r.j.token, uid: r.j.uid, agentToken: at.j.agentToken });
      if (i === 0) {
        // 基线内存（首个账号注册后采样；/af/metrics 需有效 token）
        const m0 = (await httpJSON(`/af/metrics?token=${r.j.token}`)).j;
        results.mem.startMb = m0?.proc?.rssMb ?? 0;
        console.log(`[stress] 基线 RSS=${results.mem.startMb}MB`);
      }
      await sleep(220); // 注册限流 5/秒：220ms 间隔稳妥
    }
    console.log(`[stress] ${tenants.length}/${TENANTS} 租户注册完成`);

    // 并发 join（玩家 /ws）+ Agent 通道 /agent?token=（失败重试一轮：瞬时欢迎超时多为事件循环被并发压住）
    const runs = ownPlotRuns(TENANTS);
    if (runs.length < TENANTS) throw new Error(`可耕地带不足：${runs.length}/${TENANTS}`);
    const connectTenant = async (t) => {
      const run = runs[t.i];
      const px = run.x0 * 100 + 50, py = run.y * 100 + 50;
      // 玩家通道
      try {
        const ws = await openWS('/ws');
        send(ws, { t: 'join', uid: t.uid, token: t.token, nick: t.username, scene: 2, x: px, y: py });
        await recv(ws, { t: 'welcome' }, 8000);
        t.ws = ws;
        t.pos = { x: px, y: py }; // Agent 通道 actorPos 以在线位置为准（join 落点）
        results.connections.players++;
      } catch (e) { results.connections.playerFail.push(`${t.username}: ${e.message}`); }
      // Agent 通道
      try {
        const as = await openWS(`/agent?token=${t.agentToken}`);
        await recv(as, { t: 'welcome' }, 8000);
        t.as = as;
        results.connections.agents++;
      } catch (e) { results.connections.agentFail.push(`${t.username}: ${e.message}`); }
    };
    await Promise.all(tenants.map(connectTenant));
    // 重试一轮：只有 Agent 通道失败的租户重连（玩家通道失败不重试——避免顶号）
    const retryList = tenants.filter((t) => !t.as);
    if (retryList.length) {
      console.log(`[stress] ${retryList.length} 个 Agent 连接失败，重试一轮`);
      await Promise.all(retryList.map(async (t) => {
        try {
          const as = await openWS(`/agent?token=${t.agentToken}`);
          await recv(as, { t: 'welcome' }, 8000);
          t.as = as;
          results.connections.agents++;
          results.connections.agentFail = results.connections.agentFail.filter((s) => !s.startsWith(`${t.username}:`));
        } catch { /* 保持失败记录 */ }
      }));
    }
    console.log(`[stress] 连接: 玩家 ${results.connections.players}/${TENANTS}，Agent ${results.connections.agents}/${TENANTS}`);

    // ---------- 2) 并发动作（buy -> till -> plant -> water，Agent 通道计时） ----------
    // 每轮每租户用不同的地格（round*TENANTS+i）；「已犁过/障碍」自动顺延换格重试
    let seqCounter = 0; // 全局唯一 seq：并发 recv 按 seq 精确配对，撞号会错配
    const act = async (t, action, x, y, extra = {}) => {
      const seq = ++seqCounter;
      const t0 = performance.now();
      try {
        send(t.as, { t: 'act', action, seq, ...(action === 'buy' ? { itemId: 36, count: 1 } : { x, y }), ...extra });
        const r = await recv(t.as, { t: 'result', seq }, 8000);
        const ms = performance.now() - t0;
        results.actions.total++;
        if (r.ok) results.actions.ok++;
        else {
          results.actions.fail.push(`${t.username} ${action}: ${String(r.msg || '').slice(0, 60)}`);
          console.log(`[stress] 动作失败 ${t.username} ${action}: ${String(r.msg || '').slice(0, 90)}`);
        }
        results.actions.latencies.push(ms);
        return r;
      } catch (e) {
        results.actions.total++;
        results.actions.fail.push(`${t.username} ${action}: recv ${e.message}`);
        console.log(`[stress] 动作异常 ${t.username} ${action}: ${e.message}`);
        return null;
      }
    };
    // Agent 步进移动（每步 100px；只朝目标方向走，>50px 才步进；遇「地图边界/障碍」即止）
    const moveActor = async (t, tx, ty) => {
      for (let step = 0; step < 120; step++) {
        const p = t.pos || { x: 0, y: 0 };
        const dx = tx - p.x, dy = ty - p.y;
        if (Math.abs(dx) <= 50 && Math.abs(dy) <= 50) return true;
        const dir = Math.abs(dx) > 50 ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
        const r = await act(t, 'move', 0, 0, { dir });
        if (!r?.ok) return false; // 地图边界/障碍：停止，别硬撞
        t.pos = { x: r.pos.x, y: r.pos.y };
      }
      return false;
    };
    for (let round = 1; round <= ROUNDS; round++) {
      await Promise.all(tenants.map(async (t) => {
        if (!t.as) return;
        const run = runs[t.i];
        // 本轮地格：耕地带向右挪 (round-1) 格（join 落在 x0，往右每轮一格，步行 1 步）
        const gx = run.x0 + (round - 1), gy = run.y;
        const px = gx * 100 + 50, py = gy * 100 + 50;
        // 先买种子（坐标无关）
        await act(t, 'buy', 0, 0);
        // 挪一格（人不动的话 till/plant/water 全部「离目标太远」）；走不到则本轮跳过农事，不级联
        if (t.pos && (Math.abs(t.pos.x - px) > 50 || Math.abs(t.pos.y - py) > 50)) {
          const moved = await moveActor(t, px, py);
          if (!moved) return;
        }
        // 犁 / 播种 / 浇水（actor 实际站位格；floor 而非 round——像素中心 N*100+50 除以 100 恰为 .5，round 会进位错格）
        const cur = t.pos || { x: px, y: py };
        const cx = Math.floor(cur.x / 100) * 100 + 50, cy = Math.floor(cur.y / 100) * 100 + 50;
        const rTill = await act(t, 'till', cx, cy);
        if (!rTill?.ok) return; // 本轮农事失败已计入，不级联 plant/water
        await act(t, 'plant', cx, cy, { itemId: 36 });
        await act(t, 'water', cx, cy);
        t.pos = { x: cx, y: cy };
      }));
      // 每轮采一次 metrics（谁在堵）
      const snap = await sampleMetrics(tenants[0].token);
      if (snap) results.metricsSample.push(snap);
      await sleep(150);
    }
    const lat = results.actions.latencies.sort((a, b) => a - b);
    console.log(`[stress] 动作 ${results.actions.ok}/${results.actions.total} 成功；P50=${pct(lat, 50).toFixed(0)}ms P95=${pct(lat, 95).toFixed(0)}ms max=${lat[lat.length - 1]?.toFixed(0)}ms`);

    // ---------- 3) 跨租户互寄信（串台断言） ----------
    // 每个租户的 Agent 给「下一个租户」寄一封带唯一标记的信；drain 全员 inbox，
    // 断言：标记只出现在收件人 inbox（精确投递），且任意两人 inbox 两两不相交（A 的消息绝不出现在 B 的 inbox）。
    const markers = tenants.map((t, i) => `stress-letter-${t.username}-${RUN_ID}`);
    await Promise.all(tenants.map(async (t, i) => {
      if (!t.as) return;
      const to = tenants[(i + 1) % tenants.length];
      try {
        send(t.as, { t: 'act', action: 'letter', seq: 9000 + i, to: to.username, body: markers[i] });
        const r = await recv(t.as, { t: 'result', seq: 9000 + i }, 8000);
        results.letters.sent++;
        if (!r.ok) { results.letters.missing.push(`${t.username} -> ${to.username}: ${String(r.msg || '').slice(0, 60)}`); console.log(`[stress] 信失败 ${t.username} -> ${to.username}: ${String(r.msg || '').slice(0, 90)}`); }
      } catch (e) { results.letters.missing.push(`${t.username} -> ${tenants[(i + 1) % tenants.length].username}: ${e.message}`); console.log(`[stress] 信异常 ${t.username}: ${e.message}`); }
    }));
    await sleep(500); // 落盘 + inbox_push 广播到达
    // 读全员收件箱：走 HTTP /af/letter（玩家 token），不依赖 agent 通道——
    // agent 瞬断时仍能断言「A 的消息绝不出现在 B 的 inbox」
    const inboxes = await Promise.all(tenants.map(async (t) => {
      try {
        const r = await httpJSON(`/af/letter?token=${t.token}`);
        const arr = r.status === 200 && r.j?.inbox ? r.j.inbox : [];
        return { username: t.username, texts: arr.map((m) => m.text) };
      } catch (e) { return { username: t.username, texts: [`__http_error__${e.message}`] }; }
    }));
    // 精确投递：每封信只出现在收件人 inbox
    for (let i = 0; i < tenants.length; i++) {
      const recipient = tenants[(i + 1) % tenants.length];
      const got = inboxes.find((b) => b.username === recipient.username);
      if (got && got.texts.some((tx) => tx.includes(markers[i]))) results.letters.delivered++;
      else {
        results.letters.missing.push(`标记 ${markers[i]} 未精确投递到 ${recipient.username}`);
        console.log(`[stress] 投递缺失: ${markers[i]} -> ${recipient.username}；其 inbox 实收 [${got?.texts.join(' | ') || '空'}]`);
      }
    }
    // 两两不相交（串台=0 硬门）
    for (let a = 0; a < tenants.length; a++) {
      for (let b = a + 1; b < tenants.length; b++) {
        const A = new Set(inboxes[a]?.texts || []), B = new Set(inboxes[b]?.texts || []);
        for (const txt of A) if (B.has(txt) && txt.startsWith('stress-letter-')) {
          results.letters.leaked.push(`串台: ${inboxes[a].username} 与 ${inboxes[b].username} 同时持有 ${txt}`);
        }
      }
    }
    console.log(`[stress] 跨租户信: 投递 ${results.letters.delivered}/${results.letters.sent}，串台=${results.letters.leaked.length}`);

    // ---------- 4) 收尾指标（容错：metrics 失败不致命，标注即可） ----------
    let mEnd = null;
    try { mEnd = await sampleMetrics(tenants[0].token); } catch (e) { console.log(`[stress] 收尾 metrics 失败: ${e.message}`); }
    if (mEnd) {
      results.mem.endMb = mEnd.proc.rssMb;
      results.mem.peakMb = Math.max(...results.metricsSample.map((s) => s.proc.rssMb), mEnd.proc.rssMb);
      results.mem.deltaMb = results.mem.endMb - results.mem.startMb;
      results.ws = { msgs: mEnd.queues.ws.totalMsgs, bytes: mEnd.queues.ws.totalBytes, topTypes: mEnd.queues.ws.topTypes };
      results.inbox = { backlog: mEnd.queues.inbox.backlog, tenants: mEnd.queues.inbox.tenants };
    }

    // ---------- 5) 门判定 ----------
    const actionRate = results.actions.total ? results.actions.ok / results.actions.total : 0;
    const p95 = pct(lat, 95);
    results.gates = {
      connections: results.connections.players === TENANTS && results.connections.agents === TENANTS,
      actionSuccess: actionRate >= 0.95,
      p95: p95 <= 2000,
      memDelta: results.mem.deltaMb < 150,
      noLeak: results.letters.leaked.length === 0,
      exactDelivery: results.letters.missing.length === 0,
    };
    printTable();
    const allGreen = Object.values(results.gates).every(Boolean);
    console.log(allGreen ? '\n[stress] 全部门绿 ✅' : '\n[stress] 有门未过 ❌（见上表）');
    process.exitCode = allGreen ? 0 : 1;
  } finally {
    try { serverRef?.child.kill(); } catch { /* ignore */ }
    await sleep(500);
    try { spawn('taskkill', ['/F', '/T', '/PID', String(serverRef?.child?.pid ?? 0)], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

async function sampleMetrics(token) {
  try {
    const r = await httpJSON(`/af/metrics?token=${token}`);
    if (r.status === 200 && r.j?.queues) {
      return {
        queues: r.j.queues,
        proc: r.j.proc,
        llm: r.j.llm,
      };
    }
    console.log(`[stress] metrics 采样失败 status=${r.status} body=${(r.text || '').slice(0, 120)}`);
  } catch (e) { console.log(`[stress] metrics 采样异常: ${e.message}`); }
  return null;
}

function printTable() {
  const lat = results.actions.latencies.sort((a, b) => a - b);
  const rate = results.actions.total ? (100 * results.actions.ok / results.actions.total).toFixed(1) : '0.0';
  console.log('\n================ P2-2 十人灰度压测数据表 ================');
  console.log(`runId=${RUN_ID}  租户=${TENANTS}  轮=${ROUNDS}  数据目录=${DATA_DIR}  端口=${PORT}`);
  console.log('---------------------------------------------------------------');
  console.log('指标                     实测值                       门槛');
  console.log('---------------------------------------------------------------');
  console.log(`连接成功率(玩家)          ${results.connections.players}/${TENANTS}                        100%`);
  console.log(`连接成功率(Agent)         ${results.connections.agents}/${TENANTS}                        100%`);
  console.log(`动作成功率               ${rate}% (${results.actions.ok}/${results.actions.total})              >=95%`);
  console.log(`动作 P50 / P95 / max     ${pct(lat, 50).toFixed(0)} / ${pct(lat, 95).toFixed(0)} / ${lat[lat.length - 1]?.toFixed(0)} ms   P95<=2000ms`);
  console.log(`WS 消息总量 / 字节       ${results.ws.msgs} 条 / ${results.ws.bytes} B          (观测项)`);
  console.log(`WS top 类型              ${(results.ws.topTypes || []).slice(0, 3).map((t) => `${t.type}×${t.count}`).join(', ') || '-'}`);
  console.log(`内存 RSS 起/止/峰值      ${results.mem.startMb} / ${results.mem.endMb} / ${results.mem.peakMb} MB  增量<150MB`);
  console.log(`inbox 积压 / 租户数       ${results.inbox.backlog} / ${results.inbox.tenants}             (观测项)`);
  console.log(`跨租户串台               ${results.letters.leaked.length}                          0 (硬门)`);
  console.log(`精确投递                 ${results.letters.delivered}/${results.letters.sent}                        全部送达`);
  if (results.letters.missing.length) console.log(`缺失明细: ${results.letters.missing.slice(0, 5).join(' | ')}`);
  if (results.actions.fail.length) console.log(`动作失败明细: ${results.actions.fail.slice(0, 5).join(' | ')}`);
  if (results.connections.playerFail.length) console.log(`玩家连接失败: ${results.connections.playerFail.join(' | ')}`);
  if (results.connections.agentFail.length) console.log(`Agent 连接失败: ${results.connections.agentFail.join(' | ')}`);
  console.log('---------------------------------------------------------------');
  const last = results.metricsSample[results.metricsSample.length - 1];
  if (last) console.log(`末次采样: ws=${last.queues?.ws?.totalMsgs}条 inbox积压=${last.queues?.inbox?.backlog} llm并发(在途/等待/上限)=${last.llm?.inFlightTotal}/${last.llm?.waitingTotal}/${last.llm?.maxConcurrency}`);
  console.log('===============================================================');
}

let serverRef = null;
main().catch((e) => {
  console.error('[stress] 致命错误:', e?.stack || e);
  console.error('[stress] ---- 服务端 stderr 尾部 ----\n' + (serverRef?.errTail?.() || '(未捕获)'));
  process.exitCode = 1;
});
