// cognition/router.ts —— LLM 双档路由 + 缓存原语（设计 M7）
// tier_map 由玩家定义：把自己的可用模型映射到 compact/flagship 两档；未配置则单模型全任务。
// 路由表按任务类型查表：perceive/score/extract/embed -> compact；plan/dialogue/write/draw-prompt -> flagship。
// 缓存：相同请求 10 分钟结果缓存（前缀稳定化：系统提示 + 记忆注入段排序后哈希）。

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getDecryptedKey, recordUsage } from '../persistence/keyvault.ts';
import { budgetStatus, budgetTripMessage, invalidateBudgetCache, type BudgetStatus } from './llm-budget.ts';
import { log } from '../logging.ts';

export type TaskType = 'perceive' | 'score' | 'extract' | 'embed' | 'plan' | 'dialogue' | 'write' | 'draw-prompt' | (string & {});

export const TIER_BY_TASK: Record<string, 'compact' | 'flagship'> = {
  perceive: 'compact',
  score: 'compact',
  extract: 'compact',
  embed: 'compact',
  plan: 'flagship',
  dialogue: 'flagship',
  write: 'flagship',
  'draw-prompt': 'flagship',
};

export interface RoutedCall {
  baseUrl: string;
  model: string;
  key: string; // 仅存于内存，调用后立即丢弃；禁止落日志/事件
  tier: 'compact' | 'flagship';
  source: 'player-key' | 'global-provider' | 'none';
}

/** 为玩家路由一次 LLM 调用（查其 tier_map；未配 Key 回落全局 provider；再缺省则 none=降级运行） */
export function routeForAgent(db: DatabaseSync, globalProvider: { url: string; key: string; model: string }, accountUid: string, taskType: string): RoutedCall {
  const tier = TIER_BY_TASK[taskType] || 'flagship';
  const v = getDecryptedKey(db, accountUid);
  if (v && v.key) {
    const model = v.tierMap?.[tier] || v.model;
    return { baseUrl: v.baseUrl, model, key: v.key, tier, source: 'player-key' };
  }
  if (globalProvider.url && globalProvider.key) {
    return { baseUrl: globalProvider.url, model: globalProvider.model, key: globalProvider.key, tier, source: 'global-provider' };
  }
  return { baseUrl: '', model: '', key: '', tier, source: 'none' };
}

// ---------- 前缀稳定化 + 结果缓存 ----------

/** 记忆注入段排序稳定化（数组按内容哈希排序，消除注入顺序抖动） */
export function stabilizePrefix(system: string, memorySegments: string[]): string {
  const sorted = [...memorySegments].sort((a, b) => hashStr(a) < hashStr(b) ? -1 : 1);
  return system + '\n' + sorted.join('\n');
}

export function hashStr(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export interface CacheOpts { ttlMs?: number; maxEntries?: number; }

/** 相同请求 10 分钟结果缓存（直接节省玩家 Key 额度） */
export class ResultCache {
  private m = new Map<string, { at: number; value: unknown; size: number }>();
  private ttlMs: number;
  private maxEntries: number;

  constructor(opts: CacheOpts = {}) {
    this.ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
    this.maxEntries = opts.maxEntries ?? 512;
  }

  get(reqKey: string): { hit: boolean; value?: unknown } {
    const e = this.m.get(reqKey);
    if (!e) return { hit: false };
    if (Date.now() - e.at > this.ttlMs) { this.m.delete(reqKey); return { hit: false }; }
    return { hit: true, value: e.value };
  }

  set(reqKey: string, value: unknown): void {
    if (this.m.size >= this.maxEntries) {
      const first = this.m.keys().next().value as string | undefined;
      if (first !== undefined) this.m.delete(first);
    }
    this.m.set(reqKey, { at: Date.now(), value, size: JSON.stringify(value).length });
  }

  clear(): void { this.m.clear(); }
  get size(): number { return this.m.size; }
}

/** 一次带缓存 + 计量的路由调用元数据（编排层使用） */
export interface MeteredRoute {
  call: RoutedCall;
  cacheKey: string;
  hit: boolean;
  /** N12 预算状态（缺省 limit=0 = 不限） */
  budget: BudgetStatus;
  /** 非 null = 已熔断，编排层应降级（不再消耗玩家 Key） */
  blocked: string | null;
  record(tokensIn?: number, tokensOut?: number): void;
}

// ---------- P1-2 并发窗口预留 ----------
// 旧实现「预检 + 后扣」：同一 tick 的 N 个并发请求全部看到旧用量（record 在响应回来之后），
// 剩 10 token 也能放行 100 个请求。改为预检即预留：每次未命中调用预留 RESERVE_TOKENS，
// 后续预检把预留算进已用量，真实 usage 回来时释放（多退少补）——超发被压到 ceil(limit/预留)。
/** 单次调用的预留 token（completion 上限 512 + prompt 估算；真实 usage 回来多退少补） */
const RESERVE_TOKENS = 2500;
const RESERVE_TTL_MS = 60_000; // 预留最长存活（请求悬挂/异常未 record 时的兜底回收）
const inflightReserve = new Map<string, { tokens: number; at: number }>();

function pendingReserve(uid: string): number {
  const e = inflightReserve.get(uid);
  if (!e) return 0;
  if (Date.now() - e.at > RESERVE_TTL_MS) { inflightReserve.delete(uid); return 0; }
  return e.tokens;
}

/** provider 不回 usage 时的 token 估算（completion 文本长度 -> token；闸的兜底计量口径） */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(String(text || '').length / 2));
}

// ---------- P2-2 并发显式上限（AF_LLM_MAX_CONCURRENCY） ----------
// 预算预留压住「超发」，但压不住「同时在途」：同一账号 N 个并发调用各自预留 2500，
// 预算没满时全部穿透去打 provider（玩家 Key 被瞬时并发打爆 / provider 429）。
// 这里按 accountUid 维度的在途计数 Map：超过上限的调用**排队**（等待空位），
// 而不是穿透；排队带超时（AF_LLM_QUEUE_TIMEOUT_MS），超时降级为规则兜底——
// 绝不永久排队（请求悬挂 = 玩家侧假死，比降级更糟）。
export interface ConcurrencyConfig {
  /** 每账号在途 LLM 调用上限（AF_LLM_MAX_CONCURRENCY，默认 8）；<=0 = 不限（0/负不得反向放大窗口） */
  maxConcurrency: number;
  /** 超限排队等待上限（ms），超时降级（默认 10s） */
  queueTimeoutMs: number;
}

export function concurrencyConfig(env: Record<string, string | undefined> = process.env): ConcurrencyConfig {
  const max = Number(env.AF_LLM_MAX_CONCURRENCY);
  const qto = Number(env.AF_LLM_QUEUE_TIMEOUT_MS);
  return {
    maxConcurrency: Number.isFinite(max) && max >= 0 ? Math.floor(max) : 8,
    queueTimeoutMs: Number.isFinite(qto) && qto > 0 ? qto : 10_000,
  };
}

/** accountUid -> 在途调用数（P2-2 并发闸的计数维度） */
const inflightCalls = new Map<string, number>();
/** accountUid -> 排队唤醒队列（释放空位时唤醒队首） */
const waiters = new Map<string, Array<() => void>>();

/**
 * 占一个 LLM 在途位（llm.ts 在 meteredRoute 之前调用）。
 * 未满上限立即占用返回 true；已满则排队等待，**超时返回 false（调用方降级）**。
 * 计数按 accountUid 维度——同账号排队、跨账号并行（多租户互不阻塞）。
 */
export async function acquireLlmSlot(accountUid: string, cfg: ConcurrencyConfig = concurrencyConfig()): Promise<boolean> {
  const max = cfg.maxConcurrency;
  if (max <= 0) return true; // 不限（0/负 = 关闸，绝不当作更大窗口）
  const cur = inflightCalls.get(accountUid) ?? 0;
  if (cur < max) { inflightCalls.set(accountUid, cur + 1); return true; }
  return new Promise<boolean>((resolve) => {
    const list = waiters.get(accountUid) ?? [];
    let settled = false;
    const removeSelf = () => {
      const l = waiters.get(accountUid);
      if (!l) return;
      const i = l.indexOf(wake);
      if (i >= 0) l.splice(i, 1);
      if (!l.length) waiters.delete(accountUid);
    };
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeSelf();
      resolve(ok);
    };
    const wake = () => {
      const c = inflightCalls.get(accountUid) ?? 0;
      if (c < max) { inflightCalls.set(accountUid, c + 1); finish(true); }
    };
    list.push(wake);
    waiters.set(accountUid, list);
    const timer = setTimeout(() => finish(false), cfg.queueTimeoutMs); // 超时降级：不永久排队
    wake(); // 占位与入队之间可能有并发释放，立即再抢一次
  });
}

/** 释放一个 LLM 在途位（llm.ts 在调用结束后调用；释放即唤醒队首排队者） */
export function releaseLlmSlot(accountUid: string): void {
  const c = (inflightCalls.get(accountUid) ?? 0) - 1;
  if (c <= 0) inflightCalls.delete(accountUid); else inflightCalls.set(accountUid, c);
  const list = waiters.get(accountUid);
  if (list && list.length) {
    const w = list.shift()!;
    if (!list.length) waiters.delete(accountUid);
    w(); // 唤醒队首抢空位（其内部再判一次上限）
  }
}

/** 并发闸快照（/af/metrics.llm：谁在堵一目了然） */
export function llmConcurrencySnapshot(cfg: ConcurrencyConfig = concurrencyConfig()): {
  maxConcurrency: number;
  inFlightTotal: number;
  waitingTotal: number;
  inFlight: Record<string, number>;
} {
  let inFlightTotal = 0;
  let waitingTotal = 0;
  const inFlight: Record<string, number> = {};
  for (const [uid, n] of inflightCalls) { inFlightTotal += n; if (n > 0) inFlight[uid] = n; }
  for (const [, list] of waiters) waitingTotal += list.length;
  return { maxConcurrency: cfg.maxConcurrency, inFlightTotal, waitingTotal, inFlight };
}

export function meteredRoute(
  db: DatabaseSync,
  globalProvider: { url: string; key: string; model: string },
  accountUid: string,
  agentUid: string | undefined,
  taskType: string,
  stableRequestText: string,
  cache: ResultCache,
): MeteredRoute {
  // 密文失效（AF_AES_KEY 轮换/密文损坏）会在 routeForAgent 里抛 GCM 校验错 ——
  // 旧实现在 try 之外，异常穿透「LLM 层永不抛、只降级」契约；这里吞成 none=降级
  let call: RoutedCall;
  try {
    call = routeForAgent(db, globalProvider, accountUid, taskType);
  } catch (e) {
    log.write('warn', 'llm', `[route] 账号 ${accountUid} Key 解密失败，本次调用降级：${e instanceof Error ? e.message : String(e)}`);
    call = { baseUrl: '', model: '', key: '', tier: TIER_BY_TASK[taskType] || 'flagship', source: 'none' };
  }
  const cacheKey = `${accountUid}|${taskType}|${call.model}|${hashStr(stableRequestText)}`;
  const hit = cache.get(cacheKey).hit;
  // N12：预算检查放在缓存命中之后 —— 命中缓存不花钱，不该被熔断拦（否则降级质量无谓下降）
  const budget = hit ? { ...budgetStatus(db, accountUid), tripped: false, warn: false, justWarned: false } : budgetStatus(db, accountUid);
  if (budget.justWarned) {
    log.write('warn', 'llm', `[llm-budget] 账号 ${accountUid} 今日用量已达软提醒线：${budget.used}/${budget.limit} tokens（${Math.round(budget.ratio * 100)}%）`);
  }
  // P1-2：并发窗口预留 —— 未命中调用先占 RESERVE_TOKENS，后续预检把预留算进已用量
  //（缓存命中不花钱，不预留）
  let blocked = budgetTripMessage(budget);
  if (!blocked && budget.limit > 0 && !hit) {
    const avail = budget.limit - budget.used - pendingReserve(accountUid);
    if (avail <= 0) {
      blocked = budget.tripped
        ? budgetTripMessage(budget)!
        : `Agent 每日 token 预算已被并发请求预留占满（${budget.used}/${budget.limit}）——已降级为规则兜底，不再消耗你的 Key`;
    } else {
      inflightReserve.set(accountUid, { tokens: pendingReserve(accountUid) + RESERVE_TOKENS, at: Date.now() });
    }
  }
  return {
    call,
    cacheKey,
    hit,
    budget,
    blocked,
    record: (tokensIn?: number, tokensOut?: number) => {
      inflightReserve.delete(accountUid); // 释放预留（真实 usage 覆盖估算）
      recordUsage(db, {
        accountUid, agentUid, taskType, tier: call.tier,
        tokensIn, tokensOut, cached: hit,
      });
      // 计量已落库：该账号的预算缓存失效，下一次调用立刻按新用量判闸
      invalidateBudgetCache(accountUid);
    },
  };
}
