// cognition/orchestrator.ts —— C 轨编排：游戏事件 -> 认知栈（M4）
// 事件 -> 情节记忆（C1）+ 知识图谱抽取（C2）+ OCC 情感（C3）+ 八卦（C5）。
// LLM 抽取/计划走 M7 路由（玩家 Key）；无 Key 全规则兜底（本段默认路径，确定性可测）。
import type { App } from '../app.ts';
import type { GameEvent } from '../persistence/events.ts';
import { MemoryStore, pseudoEmbed } from './memory.ts';
import { FactStore } from './facts.ts';
import { affectDelta, decayAffect, saveAffect, loadAffect, emptyAffect, actionPreference, EMOTIONS } from './occ.ts';
import { triggerGossipOnFavChange } from './gossip.ts';
import { GoalStore, runSleepCycle } from './goals.ts';
import { createLlmOps, type LlmOps, llmExtract, llmDailyPlan } from './llm.ts';
import { rulesPrompt } from '../world/rules-prompt.ts';
import { plannerSystemPrompt } from '../world/dialogue-prompt.ts';
import { weatherOf, festivalOf } from '../world/calendar.ts';
import { loadPersonas, buildDailyHabits } from '../world/habits.ts';
import { gameHourOf } from '../world/schedule.ts';
import { asksOf } from '../world/agent-mail.ts';
import { decideNextAction, scoreActivities, PERSONALITY_PRESETS, ENERGY_MAX, type PersonalityPreset } from './personality.ts';
import { log } from '../logging.ts';

export class CognitionService {
  memory: MemoryStore;
  facts: FactStore;
  private app: App;
  private llmOpsCache = new Map<string, LlmOps>();
  constructor(app: App) {
    this.app = app;
    this.memory = new MemoryStore(app.db);
    this.facts = new FactStore(app.db);
  }

  llm(agentUid: string): LlmOps {
    if (!this.llmOpsCache.has(agentUid)) this.llmOpsCache.set(agentUid, createLlmOps(this.app, agentUid));
    return this.llmOpsCache.get(agentUid)!;
  }

  /** LLM 增强记忆入库：embedding（LLM 优先，伪向量兜底） */
  async rememberWithEmbed(agent: string, content: string, opts: { kind?: string; importance?: number } = {}): Promise<void> {
    const llm = this.llm(agent);
    let vector: number[];
    try { vector = (await llm.embed(agent, content)) ?? pseudoEmbed(content); } catch { vector = pseudoEmbed(content); }
    this.memory.add(agent, content, { kind: opts.kind ?? 'llm', importance: opts.importance ?? 0.6, vector });
  }

  /** LLM 三元组抽取（失败回落规则抽取） */
  async extractLlm(ev: GameEvent): Promise<number> {
    const trs = await llmExtract(this.llm(ev.actor ?? 'system'), ev.actor ?? 'system', JSON.stringify({ type: ev.type, payload: ev.payload }));
    if (trs) {
      for (const t of trs) this.facts.add(t.s, t.p, t.o, ev.ts, t.conf, 'llm:' + ev.type);
      return trs.length;
    }
    return this.facts.commitExtraction(ev); // 规则兜底
  }

  /** LLM 次日计划（失败回落规则 planDaily；返回计划条数）
   *  P3：system 注入精简版规则上下文（lite ≤300 token），计划里的动作名/价格/坐标不许自编 */
  async planDailyLlm(agent: string, ctx: { persona: string; weather: string; festival: string | null; memorySummary: string[]; topActions: string[]; habits?: string }): Promise<number> {
    const plans = await llmDailyPlan(this.llm(agent), agent, {
      ...ctx,
      rules: plannerSystemPrompt(rulesPrompt(this.app, { budget: 'lite', uid: agent })),
    });
    const goals = new GoalStore(this.app.db);
    if (plans) {
      for (const p of plans) goals.add(agent, 'daily', p);
      return plans.length;
    }
    return goals.planDaily(agent, ctx).length; // 规则兜底
  }

  /** 睡眠周期触发（每游戏日 1 次；由外部定时器/日历事件调用） */
  async runNightlySleep(agent: string, gameDay: number): Promise<void> {
    const app = this.app;
    if (!app.state.playersDb.has(agent)) app.state.playersDb.set(agent, new Map());
    const pm = app.state.playersDb.get(agent)!;
    let pd = pm.get('playerData') as Record<string, unknown> | undefined;
    if (!pd) { pd = {}; pm.set('playerData', pd); }
    const weather = weatherOf(gameDay);
    const festival = festivalOf(gameDay);
    const memorySummary = this.memory.summarize(agent, 5).map(m => m.content.slice(0, 80));
    const topActions = ['move', 'talk'];
    // 人设习惯倾向：抽卡档 -> 今日习惯语（按游戏日确定性可回放）
    const wrap = app.state.globals.get('afCardAssign') as { val?: Record<string, number> } | null | undefined;
    const cardId = wrap?.val?.[agent];
    let habitSentence = '';
    if (cardId) {
      const card = loadPersonas(app.dataDir).find(c => c.id === cardId);
      if (card) habitSentence = buildDailyHabits(card, gameDay).sentence;
    }
    const res = runSleepCycle(app.db, agent, {
      persona: String(pd.personality || ''),
      weather,
      festival,
      memorySummary,
      facts: this.facts,
      goals: new GoalStore(app.db),
      topActions,
      lastSleepDay: Number(pd.lastSleepDay || 0),
      currentDay: gameDay,
      habits: habitSentence,
    });
    if (!res) return; // 本游戏日已睡过（限每日 1 次）
    pd.lastSleepDay = gameDay; // 落档防重入，否则 guard 恒不触发
    app.state.persist();
    // P1-2 精力/自主决策引擎接线（最小闭环）：此前 decideNextAction/scoreActivities/consumeEnergy
    // 只在测试里被调用（死代码，理念正确行为为零）。接进睡眠周期：
    //   - 精力耗尽（afEnergy<=0）→ 强制休眠，本夜不再请求 LLM 计划（省玩家 Key）；
    //   - 性格拒绝规则 + 自主打分 → 决策结果作为 daily 目标落盘（可回放、可观测）
    let energyExhausted = false;
    try {
      const personaName = String(pd.personality || '').trim();
      const preset = (PERSONALITY_PRESETS as Record<string, PersonalityPreset>)[personaName] ?? PERSONALITY_PRESETS['自定义'];
      const energy = Math.min(ENERGY_MAX, Math.max(0, Number(pd.afEnergy) || 0));
      const gh = gameHourOf(app.state);
      const unread = asksOf(app.state, agent).some(a => !a.answered);
      const pendingGoals = new GoalStore(app.db).active(agent, 'daily').length;
      const ctx = {
        energy, hour: gh.hour, day: gameDay,
        hasUnreadInbox: unread, pendingTasksCount: pendingGoals,
        isRaining: weather === 'rain',
      };
      // 打分结果落日志（可观测：为什么今天想干这个）
      const top3 = scoreActivities(preset.dimensions, ctx).slice(0, 3).map(r => `${r.activity}(${r.score})`);
      log.write('info', 'cognition', `[sleep] ${agent} 活动打分 Top3：${top3.join(' > ')}`);
      const decision = decideNextAction(preset, ctx);
      if (decision.chosenActivity === 'resting' && energy <= 0) {
        energyExhausted = true;
        log.write('info', 'cognition', `[sleep] ${agent} 精力耗尽（${energy}/${ENERGY_MAX}），强制休眠，跳过夜间 LLM 计划`);
      } else {
        new GoalStore(app.db).add(agent, 'daily', `自主决策：${decision.actionPrompt}`, undefined, Date.now());
        log.write('info', 'cognition', `[sleep] ${agent} 精力 ${energy}/${ENERGY_MAX} 自主决策：${decision.chosenActivity}（${decision.reason}）`);
      }
    } catch (e) {
      log.write('warn', 'cognition', '[sleep] 自主决策接线失败（不影响规则兜底）', { err: e instanceof Error ? e.message : String(e) });
    }
    // LLM 次日计划（与规则路径叠加；失败静默——规则兜底已成功落盘）
    if (!energyExhausted) try {
      const llmCount = await this.planDailyLlm(agent, {
        persona: String(pd.personality || ''),
        weather,
        festival,
        memorySummary,
        topActions,
        habits: habitSentence,
      });
      if (llmCount > 0) log.write('info', 'cognition', `[sleep] ${agent} LLM 计划 ${llmCount} 条`);
    } catch { /* 规则兜底已成功，LLM 失败静默 */ }
  }

  /** 每事件认知更新（log.listen 钩子；幂等、轻量） */
  onEvent(ev: GameEvent): void {
    const app = this.app;
    const now = ev.ts || Date.now();
    // C1 情节记忆：有叙事价值的事件入记忆（kind=事件类型；重要性按类型）
    const imp = EVENT_IMPORTANCE[ev.type] ?? 0.2;
    const content = describeEvent(ev);
    if (content) this.memory.add(ev.actor ?? 'world', content, { kind: ev.type, importance: imp, participants: participantsOf(ev), ts: ev.ts });
    // C2 图谱抽取（<=3 三元组/事件）
    this.facts.commitExtraction(ev);
    // C3 情感：owner（actor 或 payload 主角）的情感分量 += 事件增量（衰减由下次加载时算）
    const owner = ev.actor ?? (ev.payload.uid as string | undefined);
    if (owner && owner !== 'system') {
      const base = loadAffect(app.db, owner) ?? emptyAffect();
      const d = affectDelta(ev.type);
      for (const em of EMOTIONS) base[em] = Math.min(1, Math.max(0, base[em] + d[em]));
      saveAffect(app.db, owner, base, now);
    }
    // C5 八卦：好感突变
    if (ev.type === 'social.fav') {
      const p = ev.payload;
      triggerGossipOnFavChange(app.db, this.memory, app.state, String(p.a), String(p.b), Number(p.delta ?? 0), ev.ts);
    }
  }

  /** 当前情感（含时间衰减） */
  currentAffect(agent: string, now = Date.now()): Record<(typeof EMOTIONS)[number], number> {
    const a = loadAffect(this.app.db, agent);
    if (!a) return emptyAffect();
    const ts = this.app.db.prepare('SELECT ts FROM agent_mood WHERE agent = ?').get(agent) as { ts: number } | undefined;
    return decayAffect(a, Math.max(0, now - (ts?.ts ?? now)), 86_400_000);
  }

  /** 行为偏好（情感 -> 动作） */
  topActions(agent: string, now = Date.now()): string[] {
    return actionPreference(this.currentAffect(agent, now)).slice(0, 3).map(a => actionLabel(a));
  }
}

const EVENT_IMPORTANCE: Record<string, number> = {
  'crop.stormDamaged': 0.9, 'crop.insurance': 0.6, 'social.fav': 0.5, 'dm.unlocked': 0.8,
  'trade.filled': 0.4, 'festival.result': 0.8, 'npc.schedule': 0.3, 'calendar.day': 0.3,
};

function participantsOf(ev: GameEvent): string[] | undefined {
  const p = ev.payload;
  const out: string[] = [];
  if (ev.actor) out.push(ev.actor);
  for (const k of ['a', 'b', 'uid', 'maker', 'taker']) if (typeof p[k] === 'string' && p[k]) out.push(p[k] as string);
  return out.length ? [...new Set(out)].slice(0, 6) : undefined;
}

function describeEvent(ev: GameEvent): string | null {
  const p = ev.payload;
  switch (ev.type) {
    case 'crop.harvested': return `收获了作物 #${p.uId}`;
    case 'crop.stormDamaged': return `风暴损毁了我的一株作物（#${p.uId}）`;
    case 'crop.insurance': return `风暴损失获得保险赔付 ${p.amount} 金币`;
    case 'social.fav': return `${p.a} 对 ${p.b} 的好感变化 ${Number(p.delta) > 0 ? '+' : ''}${p.delta}`;
    case 'dm.unlocked': return `${p.a} 与 ${p.b} 成为深交`;
    case 'trade.filled': return `与 ${p.maker} 成交：${p.qty} 件物品 @${p.price}`;
    case 'fish.caught': return `钓到了一件渔获（id ${p.itemId}）`;
    case 'festival.result': return `节日比赛：${p.winner} 夺冠（${p.festival}）`;
    case 'calendar.day': return `新的一天（${p.weather}${p.festival ? '，' + p.festival : ''}）`;
    case 'npc.schedule': return null;
    default: return null; // 低叙事价值事件不入记忆（防噪声）
  }
}

function actionLabel(a: string): string {
  const m: Record<string, string> = { chop_tree: '砍树泄愤', gift: '送礼社交', water: '浇地耕作', rest: '回屋休息', talk: '找人聊天', fish: '去河边钓鱼' };
  return m[a] ?? a;
}
