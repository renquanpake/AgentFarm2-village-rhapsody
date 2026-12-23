// cognition/llm.ts —— C 轨 LLM 编排层（M4 编排走 M7 路由）：
// chat/embedding 调用（OpenAI 兼容）+ 玩家 Key 路由 + 结果缓存 + 无 Key 优雅降级。
// 服务端零池化密钥：Key 仅存内存（RoutedCall），禁落日志/事件；计量走 llm_usage。
import type { App } from '../app.ts';
import { routeForAgent, ResultCache, meteredRoute, hashStr, estimateTokens, concurrencyConfig, acquireLlmSlot, releaseLlmSlot } from './router.ts';
import { pseudoEmbed } from './memory.ts';
import { keyvaultAvailable, readLlmKey } from '../persistence/keyvault.ts';
import { log } from '../logging.ts';

void routeForAgent;

const moduleCache = new ResultCache({ ttlMs: 10 * 60 * 1000, maxEntries: 1024 });

export interface LlmOps {
  available: boolean;
  chat(agent: string, system: string, user: string, taskType?: string): Promise<string | null>;
  embed(agent: string, text: string): Promise<number[] | null>;
}

/** 构造 LLM 操作集（无 Key -> 全部降级：chat null / embed 伪向量） */
export function createLlmOps(app: App, agentUid: string, accountUid?: string): LlmOps {
  const accounts = app.accounts;
  const owner = accountUid ?? (accounts?.findAccountByUid ? (accounts.findAccountByUid(agentUid)?.uid ?? agentUid) : agentUid);
  // 房间 provider 必须在【每次调用时】现读：orchestrator 会按 agent 长期缓存 ops 实例，
  // 若在创建时闭包捕获 app.provider，玩家在引导面板「测试连接/保存」换模型后，
  // 旧引用（空配置）会一直被用到重启——表现为配好模型 NPC 对话仍走 tagline 兜底。
  const roomProvider = () => {
    const p = app.provider ?? { url: '', key: '', model: '' };
    return { url: p.url ?? '', key: p.key ?? '', model: p.model ?? '' };
  };
  const hasKey = () => {
    const g = roomProvider();
    return !!(g.url && g.key) || (keyvaultAvailable() && !!readLlmKey(app.db, owner)?.hasCipher);
  };
  return {
    available: hasKey(),
    chat: async (agent, system, user, taskType = 'write') => {
      // P2-2 并发闸：先占在途位（超限排队、超时降级），再走预检预留——计数按账号维度，
      // 同账号排队、跨账号并行。finally 释放，绝不泄漏在途位（否则该账号被自己永久锁死）。
      const cfg = concurrencyConfig();
      if (!(await acquireLlmSlot(owner, cfg))) {
        log.write('info', 'llm', `[concurrency] 账号 ${owner} 在途调用已达上限 ${cfg.maxConcurrency}，排队超时降级（规则兜底）`);
        return null;
      }
      try {
        const global = roomProvider();
        const m = meteredRoute(app.db, global, owner, agent, taskType, `${system}|${user}`, moduleCache);
        if (m.hit) return String(moduleCache.get(m.cacheKey).value ?? '');
        // N12 硬熔断：当日预算用尽 -> 规则兜底，不再消耗玩家自备 Key（缓存命中不受影响）
        if (m.blocked) return null;
        if (m.call.source === 'none' || !m.call.key) return null; // 降级
        try {
          const res = await fetch(`${m.call.baseUrl.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${m.call.key}` },
            body: JSON.stringify({
              model: m.call.model,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
              ],
              temperature: 0.4,
              max_tokens: 512,
            }),
            signal: AbortSignal.timeout(60_000),
          });
          if (!res.ok) return null;
          const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
          const text = j.choices?.[0]?.message?.content ?? null;
          // P1-2：content 空串归一为 null —— ws.ts `?? fallback` 只在 null 时回 tagline，
          // '' 会原样透传成空白对话气泡（reasoning 模型常把答案放 reasoning_content）
          const norm = text === null || String(text).trim() === '' ? null : String(text);
          // provider 不回 usage 时按 completion 文本长度估算兜底计量 —— 否则预算永不累计，闸永不触发
          const usageIn = j.usage?.prompt_tokens;
          const usageOut = j.usage?.completion_tokens ?? (norm ? Math.ceil(norm.length / 2) : 0);
          m.record(usageIn, usageOut);
          if (norm) moduleCache.set(m.cacheKey, norm);
          return norm;
        } catch { return null; } // 网络/超时 -> 降级（规则兜底）
      } finally {
        releaseLlmSlot(owner);
      }
    },
    embed: async (agent, text) => {
      const cfg = concurrencyConfig();
      if (!(await acquireLlmSlot(owner, cfg))) {
        log.write('info', 'llm', `[concurrency] 账号 ${owner} embed 在途调用已达上限 ${cfg.maxConcurrency}，排队超时降级（伪向量）`);
        return pseudoEmbed(text);
      }
      try {
        const global = roomProvider();
        const m = meteredRoute(app.db, global, owner, agent, 'embed', text, moduleCache);
        if (m.hit) return moduleCache.get(m.cacheKey).value as number[] | null;
        if (m.blocked) return pseudoEmbed(text); // 熔断 -> 伪向量（记忆链路不依赖真 embedding）
        if (m.call.source === 'none' || !m.call.key) return pseudoEmbed(text); // 无 Key -> 伪向量
        try {
          const res = await fetch(`${m.call.baseUrl.replace(/\/$/, '')}/embeddings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${m.call.key}` },
            body: JSON.stringify({ model: m.call.model, input: [text] }),
            signal: AbortSignal.timeout(60_000),
          });
          if (!res.ok) return pseudoEmbed(text); // embeddings 不支持 -> 伪向量兜底
          const j = (await res.json()) as { data?: Array<{ embedding?: number[] }>; usage?: { prompt_tokens?: number } };
          // 同 chat：provider 不回 usage 时估算兜底，防止 embed 调用永不计量
          m.record(j.usage?.prompt_tokens ?? estimateTokens(text), 0);
          const v = j.data?.[0]?.embedding;
          if (Array.isArray(v) && v.length) { moduleCache.set(m.cacheKey, v); return v; }
          return pseudoEmbed(text);
        } catch { return pseudoEmbed(text); }
      } finally {
        releaseLlmSlot(owner);
      }
    },
  };
}

/** 记忆条目 embedding（LLM 优先，回落伪向量） */
export async function embedMemory(llm: LlmOps, agent: string, content: string, modelTag?: string): Promise<number[]> {
  const v = await llm.embed(agent, content);
  void modelTag;
  return v ?? pseudoEmbed(content);
}

/** 取文本里第一个可解析的 JSON 数组（括号深度扫描，容忍前后废话与转义引号）
 *  旧实现用贪婪正则 /\[[\s\S]*\]/：多段 JSON 时会吞到最后一段导致整体解析失败。 */
export function firstJsonArray(text: string): unknown[] | null {
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '[') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '[') depth++;
      else if (c === ']') {
        depth--;
        if (depth === 0) {
          try {
            const v = JSON.parse(s.slice(i, j + 1));
            if (Array.isArray(v)) return v;
          } catch { /* 继续找下一个起点 */ }
          break;
        }
      }
    }
  }
  return null;
}

/** 三元组清洗：只收对象 + s/p/o 非空字符串，拒 String(undefined) 脏值，conf 夹 [0,1]，最多 3 条 */
export function toTriples(arr: unknown[]): Array<{ s: string; p: string; o: string; conf: number }> | null {
  const out: Array<{ s: string; p: string; o: string; conf: number }> = [];
  for (const t of arr) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) continue;
    const r = t as Record<string, unknown>;
    const s = typeof r.s === 'string' ? r.s.trim() : '';
    const p = typeof r.p === 'string' ? r.p.trim() : '';
    const o = typeof r.o === 'string' ? r.o.trim() : '';
    if (!s || !p || !o) continue;
    if (s === 'undefined' || p === 'undefined' || o === 'undefined') continue;
    const raw = typeof r.conf === 'number' && Number.isFinite(r.conf) ? r.conf : 0.7;
    out.push({ s, p, o, conf: Math.min(1, Math.max(0, raw)) });
    if (out.length >= 3) break;
  }
  return out.length ? out : null;
}

/** LLM 三元组抽取（compact 档；失败回落规则）：返回 <=3 条 */
export async function llmExtract(llm: LlmOps, agent: string, eventJson: string): Promise<Array<{ s: string; p: string; o: string; conf: number }> | null> {
  const text = await llm.chat(agent,
    '你是游戏世界知识抽取器。从事件 JSON 抽取最多 3 条 (subject,predicate,object) 三元组，置信度 0-1。只输出 JSON 数组。',
    `${eventJson}`, 'extract');
  if (!text) return null;
  const arr = firstJsonArray(text);
  return arr ? toTriples(arr) : null;
}

/** 次日计划请求体的字段级上限（user 消息 < 4000 字符，避免 provider 侧截断/超限） */
export const PLAN_CLIP = { persona: 1200, short: 60, rules: 1200, habits: 400, memoryItem: 200, memoryItems: 8, actions: 20, actionLen: 200 } as const;

/** 计划请求体压缩：字段级截断而不是整串 slice，保证 JSON 结构完整 */
export function clipPlanCtx(ctx: { persona: string; weather: string; festival: string | null; memorySummary: string[]; topActions: string[]; rules?: string; habits?: string }): string {
  const cut = (v: unknown, n: number) => {
    const s = typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
    return s.length > n ? s.slice(0, n) : s;
  };
  const slim = {
    persona: cut(ctx.persona, PLAN_CLIP.persona),
    weather: cut(ctx.weather, PLAN_CLIP.short),
    festival: ctx.festival === null || ctx.festival === undefined ? null : cut(ctx.festival, PLAN_CLIP.short),
    memorySummary: (ctx.memorySummary ?? []).slice(0, PLAN_CLIP.memoryItems).map(m => cut(m, PLAN_CLIP.memoryItem)),
    topActions: (ctx.topActions ?? []).slice(0, PLAN_CLIP.actions).map(a => cut(a, PLAN_CLIP.actionLen)),
    habits: cut(ctx.habits ?? '', PLAN_CLIP.habits),
    rules: cut(ctx.rules ?? '', PLAN_CLIP.rules),
  };
  return JSON.stringify(slim);
}

/** LLM 次日计划（flagship 档；失败回落规则 planDaily）
 *  rules：P3 规则上下文（精简档 ≤300 token），由调用方用 plannerSystemPrompt 装配后传入 */
export async function llmDailyPlan(llm: LlmOps, agent: string, ctx: { persona: string; weather: string; festival: string | null; memorySummary: string[]; topActions: string[]; rules?: string; habits?: string }): Promise<string[] | null> {
  const head = '你是像素农场游戏的角色规划器。根据人设/习惯倾向/天气/节日/记忆/倾向动作，输出明日 3-5 条可执行计划（简短中文，每行一条，不要编号前缀以外的内容）。';
  const system = ctx.rules ? `${head}\n计划里的动作名、价格、坐标必须用下面【规则】里的写法，别自己编。\n\n${ctx.rules}` : head;
  const user = clipPlanCtx(ctx);
  const text = await llm.chat(agent, system, user, 'plan');
  if (!text) return null;
  // 剥编号前缀：阿拉伯数字/中文序号/圆圈序号都算（LLM 常带 ① ②）
  const lines = text.split('\n').map(s => s.replace(/^[\s\d\.、\-—①②③④⑤⑥⑦⑧⑨⑩第]+/, '').trim()).filter(Boolean);
  return lines.length ? lines.slice(0, 5) : null;
}

export function cacheKeyOf(task: string, text: string): string { return hashStr(`${task}|${text}`); }
