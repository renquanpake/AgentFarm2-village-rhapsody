// world/metrics.ts —— N8 里程碑度量基建（留存 / 漏斗 / 时长）
//
// 事故背景：战略门是「100 陌生人中 30 个玩满 2h、10 个留存」，但 events 表里
// 全是玩法事件，没有任何注册/会话/时长/漏斗记录 —— 这个门在结构上无法判定。
// 现在补最小可判定集：
//   会话：注册（首登）、每次上线、每次下线（累计在线时长、会话数）
//   漏斗：新手引导 10 环节（world/onboarding.ts 产出的 doneSteps）
//   留存：按游戏日记录「当日是否上线过」，D1/D7 留存可算
//   行为：act 动作计数（哪种玩法被用/被弃）
//
// 存储：世界桶 metricData（已登记 WORLD_KEYS，参与回放哈希；纯事件派生，重放可还原）。
// 出口：/af/metrics（token）—— 面向运营的聚合视图，不含个人明细。
import type { App } from '../app.ts';
import type { WorldState } from '../persistence/state.ts';
import { onboardingFunnel } from './onboarding.ts';
import { llmConcurrencySnapshot } from '../cognition/router.ts';

export const METRIC_KEY = 'metricData';

export interface PlayerMetric {
  firstSeenAt: number;
  lastSeenAt: number;
  sessions: number;
  /** 非首次上线（重连）次数：异常断线后重连风暴的可观测信号（P0-5） */
  reconnects: number;
  totalPlayMs: number;
  /** 上线过的游戏日（去重升序） */
  days: number[];
  /** act 动作计数 */
  actions: Record<string, number>;
  /** act 失败计数（按动作名；失败码观测：哪种玩法在被反复撞墙） */
  actionFailures: Record<string, number>;
  /** 已完成的新手引导环节 */
  funnel: string[];
  /** 任务链完成阶段数（快照，便于看内容消耗） */
  taskStages: number;
}

export interface MetricData {
  players: Record<string, PlayerMetric>;
  updatedAt: number;
}

function data(state: WorldState): MetricData {
  let d = state.world.get(METRIC_KEY) as MetricData | undefined;
  if (!d || !d.players) { d = { players: {}, updatedAt: Date.now() }; state.world.set(METRIC_KEY, d); }
  return d;
}

function rec(state: WorldState, uid: string, now = Date.now()): PlayerMetric {
  const d = data(state);
  let r = d.players[uid];
  if (!r) {
    r = { firstSeenAt: now, lastSeenAt: now, sessions: 0, reconnects: 0, totalPlayMs: 0, days: [], actions: {}, actionFailures: {}, funnel: [], taskStages: 0 };
    d.players[uid] = r;
  }
  return r;
}

/** 会话开始（join / agent 握手）：记首登、会话数、当日活跃 */
export function metricsSessionStart(app: App, uid: string, now = Date.now()): void {
  const state = app.state;
  const r = rec(state, uid, now);
  const isReconnect = r.sessions > 0; // 之前有过会话 = 这次是重连
  r.sessions += 1;
  if (isReconnect) r.reconnects += 1;
  r.lastSeenAt = now;
  const day = gameDayOf(app);
  if (day >= 0 && !r.days.includes(day)) r.days.push(day);
  // 引导漏斗同步（引导状态存在玩家桶，这里做快照）
  r.funnel = onboardingFunnel(state, uid);
  data(state).updatedAt = now;
  state.schedulePersist();
}

/** 会话结束（close）：累计在线时长 */
export function metricsSessionEnd(app: App, uid: string, now = Date.now()): void {
  const state = app.state;
  const d = data(state);
  const r = d.players[uid];
  if (!r) return;
  // 单次会话上限 6 小时：防止挂机连接把时长指标刷爆
  const delta = Math.max(0, Math.min(6 * 3600_000, now - r.lastSeenAt));
  r.totalPlayMs += delta;
  r.lastSeenAt = now;
  d.updatedAt = now;
  state.schedulePersist();
}

/** 动作计数（act 成功时调） */
export function metricsAction(app: App, uid: string, action: string): void {
  const state = app.state;
  const r = rec(state, uid);
  r.actions[action] = (r.actions[action] || 0) + 1;
  const ob = state.playersDb.get(uid)?.get('afOnboarding') as { done?: string[] } | undefined;
  if (ob?.done) r.funnel = ob.done;
  const t = state.playersDb.get(uid)?.get('afTasks') as { chains?: Record<string, { doneStages: string[] }> } | undefined;
  if (t?.chains) r.taskStages = Object.values(t.chains).reduce((s, c) => s + (c.doneStages?.length || 0), 0);
  data(state).updatedAt = Date.now();
  state.schedulePersist();
}

/** 动作失败码计数（act 失败时调，P0-5 观测：哪种玩法在被反复撞墙） */
export function metricsActionFailure(app: App, uid: string, action: string): void {
  const state = app.state;
  const r = rec(state, uid);
  r.actionFailures[action] = (r.actionFailures[action] || 0) + 1;
  data(state).updatedAt = Date.now();
  state.schedulePersist();
}

function gameDayOf(app: App): number {
  const anchor = app.state.globals.get('afDayAnchor') as { val?: number } | undefined;
  if (anchor?.val === undefined) return -1;
  return Math.max(0, Math.floor((Date.now() - anchor.val) / app.state.growDayMsValue()));
}

// ---------- P2-2 队列与 WS 流量观测 ----------
// 热路径纪律（规划书 §4.3）：只在 ws.ts 的 send/sendTo/广播处累加计数——
// 字节数取**已经 stringify 那一次**的长度（raw.length），绝不为统计做二次序列化。

const wsCountByType = new Map<string, number>();
const wsBytesByType = new Map<string, number>();
let wsTotalMsgs = 0;
let wsTotalBytes = 0;
let wsMaxBytes = 0;

/** WS 发送计数（ws.ts 调用；t = 消息类型，byteLen = 已序列化 payload 的长度） */
export function noteWsMessage(t: string, byteLen: number): void {
  wsTotalMsgs++;
  wsTotalBytes += byteLen;
  if (byteLen > wsMaxBytes) wsMaxBytes = byteLen;
  wsCountByType.set(t, (wsCountByType.get(t) ?? 0) + 1);
  wsBytesByType.set(t, (wsBytesByType.get(t) ?? 0) + byteLen);
}

export interface WsTrafficSnapshot {
  topType: string;
  topTypeCount: number;
  avgBytes: number;
  maxBytes: number;
  totalMsgs: number;
  totalBytes: number;
  /** top5 类型（条数降序）—— 定位「谁在堵」用 */
  topTypes: Array<{ type: string; count: number; bytes: number }>;
}

/** WS 流量快照（/af/metrics；O(类型数)，不在热路径） */
export function wsTrafficSnapshot(): WsTrafficSnapshot {
  let topType = '-';
  let topTypeCount = 0;
  for (const [t, n] of wsCountByType) if (n > topTypeCount) { topType = t; topTypeCount = n; }
  const topTypes = [...wsCountByType.entries()]
    .map(([t, count]) => ({ type: t, count, bytes: wsBytesByType.get(t) ?? 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
  return {
    topType, topTypeCount,
    avgBytes: wsTotalMsgs ? Math.round(wsTotalBytes / wsTotalMsgs) : 0,
    maxBytes: wsMaxBytes,
    totalMsgs: wsTotalMsgs,
    totalBytes: wsTotalBytes,
    topTypes,
  };
}

/** 每租户 inbox 积压（notes.inboxOf 直读；username->uid 映射由 accounts 提供） */
function inboxBacklogOf(app: App, now = Date.now()): {
  backlog: number; oldestAgeMs: number; tenants: number;
  perTenant: Array<{ uid: string; username: string; backlog: number; oldestAgeMs: number }>;
} {
  let backlog = 0;
  let oldestAgeMs = 0;
  const perTenant: Array<{ uid: string; username: string; backlog: number; oldestAgeMs: number }> = [];
  // 防御式：accounts/notes 缺失（如测试假 app）时跳过，不拖垮整份 /af/metrics
  const accountsStore = app.accounts as { accounts?: Record<string, unknown>; usernameOf?: (a: unknown) => string } | undefined;
  const accList = (accountsStore?.accounts ? Object.values(accountsStore.accounts) : []) as Array<Record<string, unknown>>;
  for (const acc of accList) {
    const username = typeof accountsStore?.usernameOf === 'function' ? accountsStore.usernameOf(acc) : String((acc as { uid?: string }).uid ?? '');
    let arr: Array<{ at: number }> = [];
    try { arr = app.notes?.inboxOf?.(username).arr ?? []; } catch { arr = []; } // 单租户读取失败不拖垮整份报告
    if (!arr.length) continue;
    let oldest = Infinity;
    for (const m of arr) if (m.at < oldest) oldest = m.at;
    const age = Math.max(0, now - oldest);
    perTenant.push({ uid: String((acc as { uid?: string }).uid ?? ''), username, backlog: arr.length, oldestAgeMs: age });
    backlog += arr.length;
    if (oldestAgeMs === 0 || age < oldestAgeMs) oldestAgeMs = age;
  }
  perTenant.sort((a, b) => b.backlog - a.backlog);
  return { backlog, oldestAgeMs, tenants: perTenant.length, perTenant: perTenant.slice(0, 20) };
}

/** 事件队列写延迟（events.db 最后事件时间 vs now；log.since 直读，只取末条） */
function eventsLagOf(app: App, now = Date.now()): { lastEventAt: number | null; lagMs: number | null } {
  try {
    const last = app.log.since(Math.max(0, app.log.lastEventSeq - 1), 1)[0];
    if (!last) return { lastEventAt: null, lagMs: null };
    return { lastEventAt: last.ts, lagMs: Math.max(0, now - last.ts) };
  } catch { return { lastEventAt: null, lagMs: null }; }
}

export interface MetricsReport {
  players: {
    total: number;
    activeToday: number;
    played2h: number;      // 累计在线 >= 2h（对应「玩满 2h」）
    retainedD1: number;    // 首登后第 2 个游戏日仍上线
    retainedD7: number;
    medianPlayMs: number;
    totalPlayHours: number;
  };
  /** 非首次上线（重连）汇总：重连风暴的可观测信号（P0-5） */
  reconnects: { total: number; players: number };
  funnel: Array<{ step: string; reached: number; rate: number }>;   // 引导漏斗（10 环节）
  actions: Record<string, number>;                                  // 动作使用分布
  /** 动作失败码分布（按动作名）：哪种玩法在被反复撞墙（P0-5） */
  actionFailures: Record<string, number>;
  content: { taskStagesDone: number; avgTaskStages: number; onboardingDone: Record<string, number> };
  headline: { canJudge100_30_10: boolean; note: string };
  /** P2-2 队列观测：每租户 inbox 积压 + 最老消息年龄（谁的信箱在堵） */
  queues: {
    inbox: {
      backlog: number;
      oldestAgeMs: number;
      tenants: number;
      perTenant: Array<{ uid: string; username: string; backlog: number; oldestAgeMs: number }>;
    };
    /** 事件队列写延迟（events.db 最后事件时间 vs now；null = 尚无事件） */
    events: { lastEventAt: number | null; lagMs: number | null };
    /** WS 消息字节数/条数按 t 分桶（热路径只累加计数） */
    ws: WsTrafficSnapshot;
  };
  /** 进程内存（十租户内存增长门的采样口径） */
  proc: { rssMb: number; heapUsedMb: number; uptimeSec: number };
  /** P2-2 LLM 并发闸快照（谁的在途调用在堵） */
  llm: { maxConcurrency: number; inFlightTotal: number; waitingTotal: number; inFlight: Record<string, number> };
}

/** 聚合视图（/af/metrics）：里程碑门「100/30/10」的可判定性自检 */
export function metricsReport(app: App): MetricsReport {
  const state = app.state;
  const d = data(state);
  const players = Object.values(d.players);
  const today = gameDayOf(app);
  const total = players.length;
  const activeToday = players.filter(r => r.days.includes(today)).length;
  const played2h = players.filter(r => r.totalPlayMs >= 2 * 3600_000).length;
  // 留存：首登日 +1 / +7 是否出现在 days（dayOf 用日锚折算，锚缺失按 0 计）
  const anchor = (state.globals.get('afDayAnchor') as { val?: number } | undefined)?.val ?? 0;
  const dayOf = (ms: number): number => (anchor ? Math.max(0, Math.floor((ms - anchor) / state.growDayMsValue())) : 0);
  const retainedD1 = players.filter(r => r.days.some(x => x >= dayOf(r.firstSeenAt) + 1)).length;
  const retainedD7 = players.filter(r => r.days.some(x => x >= dayOf(r.firstSeenAt) + 7)).length;
  const sorted = players.map(r => r.totalPlayMs).sort((a, b) => a - b);
  const medianPlayMs = sorted.length ? sorted[sorted.length >> 1] : 0;

  // 引导漏斗：按环节统计「完成过该环节」的人数（环节可跳着做，故不做顺序假设）
  const stepIds = (app.tables as unknown as { onboarding?: { steps?: Array<{ id: string }> } }).onboarding?.steps || [];
  const funnel = stepIds.map((s) => {
    const reached = players.filter(r => r.funnel.includes(s.id)).length;
    return { step: s.id, reached, rate: total ? Number((reached / total).toFixed(3)) : 0 };
  });

  const actions: Record<string, number> = {};
  for (const r of players) for (const [k, v] of Object.entries(r.actions)) actions[k] = (actions[k] || 0) + v;

  // P0-5 观测：重连汇总 + 动作失败码分布
  const actionFailures: Record<string, number> = {};
  let reconnectsTotal = 0;
  let reconnectPlayers = 0;
  for (const r of players) {
    for (const [k, v] of Object.entries(r.actionFailures)) actionFailures[k] = (actionFailures[k] || 0) + v;
    if (r.reconnects > 0) { reconnectsTotal += r.reconnects; reconnectPlayers++; }
  }

  const onboardingDone: Record<string, number> = {};
  for (const r of players) for (const f of r.funnel) onboardingDone[f] = (onboardingDone[f] || 0) + 1;
  const taskStagesDone = players.reduce((s, r) => s + r.taskStages, 0);

  return {
    players: {
      total, activeToday, played2h, retainedD1, retainedD7,
      medianPlayMs,
      totalPlayHours: Number((players.reduce((s, r) => s + r.totalPlayMs, 0) / 3600_000).toFixed(1)),
    },
    reconnects: { total: reconnectsTotal, players: reconnectPlayers },
    funnel,
    actions,
    actionFailures,
    content: {
      taskStagesDone,
      avgTaskStages: total ? Number((taskStagesDone / total).toFixed(2)) : 0,
      onboardingDone,
    },
    headline: {
      canJudge100_30_10: total >= 100,
      note: total >= 100
        ? '样本已达 100，可判「30 人玩满 2h / 10 人留存」'
        : `样本 ${total}/100 —— 上线后随真实用户累积；当前只作趋势观察`,
    },
    // P2-2 队列观测（谁在堵一目了然）
    queues: {
      inbox: inboxBacklogOf(app),
      events: eventsLagOf(app),
      ws: wsTrafficSnapshot(),
    },
    proc: (() => {
      const mu = process.memoryUsage();
      return {
        rssMb: Math.round(mu.rss / 1048576),
        heapUsedMb: Math.round(mu.heapUsed / 1048576),
        uptimeSec: Math.round(process.uptime()),
      };
    })(),
    llm: llmConcurrencySnapshot(),
  };
}