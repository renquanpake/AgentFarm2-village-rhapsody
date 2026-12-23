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
import { gameHourOf, registerAgentAutonomy } from '../world/schedule.ts';
import { asksOf } from '../world/agent-mail.ts';
import { agentGreet } from '../world/social-actions.ts';
import { favBetween } from '../world/social.ts';
import { decideNextAction, scoreActivities, PERSONALITY_PRESETS, ENERGY_MAX, calculateSleepRecovery, type PersonalityPreset, type PersonalityDimensions } from './personality.ts';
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
    // P2-3 B：把自主层挂到 world 的小时 tick 上（schedule.runNpcSchedules 尾部回调）
    registerAgentAutonomy((a, now) => this.tickAutonomy(a, now));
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
    // B4 性格只通过长期记忆 + 偏好体现：动作偏好由 OCC 情感推出，缺数据时回落基线
    const preferredActions = this.topActions(agent);
    const topActions = preferredActions.length ? preferredActions : ['move', 'talk'];
    // 人设习惯倾向：抽卡档 -> 今日习惯语（按游戏日确定性可回放）
    const wrap = app.state.globals.get('afCardAssign') as { val?: Record<string, number> } | null | undefined;
    const cardId = wrap?.val?.[agent];
    let habitSentence = '';
    if (cardId) {
      const card = loadPersonas(app.dataDir).find(c => c.id === cardId);
      if (card) habitSentence = buildDailyHabits(card, gameDay).sentence;
    }
    log.write('info', 'autonomy', `[plan] ${agent} 次日计划输入：长期记忆 ${memorySummary.length} 条 / 情感偏好动作 ${topActions.join('、')}${habitSentence ? ' / 人设习惯语已注入' : ''}`);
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
      // 未初始化（NaN）时按满精力处理，避免把"从未记账"误判成"精力耗尽"
      const rawEnergy = Number(pd.afEnergy);
      const energy = Math.min(ENERGY_MAX, Math.max(0, Number.isFinite(rawEnergy) ? rawEnergy : ENERGY_MAX));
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

  /** P2-3 B：自主生活层（每游戏小时 tick）——日程自主 / 关系自主 / 节日自主 / 计划vs实际日记 */
  tickAutonomy(app: App, now: number): number {
    const state = app.state;
    const { day, hour } = gameHourOf(state, now);
    const weather = weatherOf(day);
    const festival = festivalOf(day);
    const plans = (state.globals.get('afAgentPlan') as { val?: Record<string, AgentPlanRec> } | undefined)?.val ?? {};
    const actCount = (state.globals.get('afActCount') as { val?: Record<string, number> } | undefined)?.val ?? {};
    const lastDay = Number((state.globals.get('afAgentPlanDay') as { val?: number } | undefined)?.val ?? -1);
    let wrote = 0;

    // 日切：补上一游戏日的日记（计划 vs 实际）
    if (lastDay < 0) state.globals.set('afAgentPlanDay', { val: day });
    else if (day > lastDay) {
      for (const uid of state.playersDb.keys()) {
        const prev = plans[uid];
        if (!prev || prev.day !== lastDay) continue;
        const acted = actCount[`${lastDay}:${uid}`] ?? 0;
        app.log.append('agent.diary', uid, {
          day: lastDay, plannedSlots: prev.slots.length, actedEvents: acted, persona: prev.persona,
          summary: `计划 ${prev.slots.length} 段日程，实际记录 ${acted} 个动作`,
        });
        log.write('info', 'autonomy', `[diary] ${uid} 日${lastDay} 日记：计划 ${prev.slots.length} 段 / 实际 ${acted} 个动作`);
        wrote++;
      }
      state.globals.set('afAgentPlanDay', { val: day });
    }

    for (const uid of state.playersDb.keys()) {
      const pd = state.playersDb.get(uid)?.get('playerData') as Record<string, unknown> | undefined;
      if (!pd) continue; // 未完成角色创建，不参与自主生活
      const personaName = String(pd.personality || '').trim();
      const preset = (PERSONALITY_PRESETS as Record<string, PersonalityPreset>)[personaName] ?? PERSONALITY_PRESETS['自定义'];
      const dims = preset.dimensions;
      const prevRec = plans[uid];
      let rec = prevRec;
      if (!rec || rec.day !== day) {
        // B3 节日自主：按人设决定参加/不参加
        const join = festival ? decideFestivalJoin(dims, day) : false;
        rec = { day, persona: preset.name, festivalJoin: join, slots: buildAgentDaySlots(dims, weather, festival, join), lastHour: -1 };
        plans[uid] = rec;
        app.log.append('agent.plan', uid, { day, persona: preset.name, weather, festival, festivalJoin: join, slots: rec.slots.length });
        log.write('info', 'autonomy', `[sched] ${uid} 生成日${day}日程（${preset.name}·社交${dims.social}/勤劳${dims.diligence}，${rec.slots.length} 段，天气 ${weather}）`);
        wrote++;
        // P2-3 修复：睡眠恢复精力。calculateSleepRecovery 此前零调用点，精力只减不增，
        // 一旦撞到 0 就永久「强制休眠」，夜间 LLM 计划永久跳过。按上一日计划里的睡觉时长回满。
        try {
          const pmE = state.playersDb.get(uid);
          const pdE = pmE?.get('playerData') as Record<string, unknown> | undefined;
          if (pmE && pdE) {
            const sleepH = prevRec
              ? prevRec.slots.filter(s => String(s.act).includes('睡觉')).reduce((n, s) => n + Math.max(0, s.to - s.from), 0)
              : 8;
            const hours = Math.max(1, Math.min(24, sleepH || 8));
            pdE.afEnergy = calculateSleepRecovery(hours);
            pmE.set('playerData', pdE);
            log.write('info', 'autonomy', `[energy] ${uid} 睡 ${hours}h → 精力 ${pdE.afEnergy}/${ENERGY_MAX}`);
          }
        } catch { /* 精力恢复失败不影响日程生成 */ }
        // B4：夜间睡眠周期（次日计划 = 长期记忆 + 人设习惯 + 情感偏好）。此前 runNightlySleep 无生产
        // 调用点，等于死代码；这里在每个新游戏日触发一次（内部 lastSleepDay 幂等，异步不阻塞 tick）。
        void this.runNightlySleep(uid, day).catch(() => { /* 规则兜底已落盘，LLM 失败静默 */ });
        if (festival) {
          app.log.append('agent.festival', uid, {
            day, festival, join, at: join ? 'banquet-hall' : 'home', persona: preset.name,
            reason: join ? `社交欲 ${dims.social}→参加` : `社交欲 ${dims.social}→不参加`,
          });
          log.write('info', 'autonomy', `[festival] ${uid} 日${day}「${festival}」${join ? '决定参加（去宴会厅）' : '决定不参加（在家）'}：社交欲 ${dims.social}`);
          wrote++;
        }
      }
      // B1 日程自主：时段推进（同小时只写一次）
      if (rec.lastHour !== hour) {
        rec.lastHour = hour;
        const slot = slotAt(rec.slots, hour);
        if (slot) {
          app.log.append('agent.schedule', uid, { day, hour, activity: slot.act, poi: slot.poi, persona: rec.persona });
          log.write('info', 'autonomy', `[sched] ${uid} 日${day} ${hour}时 → ${slot.act}（${slot.poi}）`);
          wrote++;
        }
      }
      // B2 关系自主
      wrote += this.autonomySocial(app, uid, day);
    }
    state.globals.set('afAgentPlan', { val: plans });
    return wrote;
  }

  /** B2：好感变化后的主动互动（搭话 / 疏远）。八卦传播在 onEvent→triggerGossipOnFavChange。 */
  private autonomySocial(app: App, uid: string, day: number): number {
    const state = app.state;
    const pulses = (state.globals.get('afSocialPulse') as { val?: SocialPulse[] } | undefined)?.val ?? [];
    const done = (state.globals.get('afSocialDone') as { val?: Record<string, string[]> } | undefined)?.val ?? {};
    const mine = done[uid] ?? [];
    let n = 0;
    for (const p of pulses) {
      if (p.day !== day) continue;
      const other = p.uid === uid ? p.other : p.other === uid ? p.uid : null;
      if (!other || other === uid) continue;
      const key = `${day}:${other}`;
      if (mine.includes(key)) continue;
      const f = favBetween(state, uid, other);
      if (p.delta > 0 && f.aToB >= 30) {
        const r = agentGreet(state, uid, displayNameOf(state, uid), other, displayNameOf(state, other));
        if (r.ok) {
          mine.push(key);
          app.log.append('agent.social', uid, { day, to: other, kind: 'greet', fav: f.aToB, auto: true });
          log.write('info', 'autonomy', `[social] ${uid} 对 ${other} 好感 ${f.aToB} → 主动搭话（好感 +1）`);
          n++;
        }
      } else if (p.delta <= -5 && f.aToB <= 10) {
        mine.push(key);
        app.log.append('agent.social', uid, { day, to: other, kind: 'distance', fav: f.aToB, auto: true });
        log.write('info', 'autonomy', `[social] ${uid} 与 ${other} 好感降至 ${f.aToB} → 主动疏远（不再主动来往）`);
        n++;
      }
    }
    done[uid] = mine.slice(-40);
    state.globals.set('afSocialDone', { val: done });
    return n;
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
    // P2-3 B：自主层观测桶——当日动作计数（计划 vs 实际）+ 关系脉冲（主动互动触发源）
    const gd = gameHourOf(app.state, now).day;
    if (owner && owner !== 'system' && owner !== 'world') {
      const m = (app.state.globals.get('afActCount') as { val?: Record<string, number> } | undefined)?.val ?? {};
      const k = `${gd}:${owner}`;
      m[k] = (m[k] ?? 0) + 1;
      app.state.globals.set('afActCount', { val: m });
    }
    // C5 八卦：好感突变
    if (ev.type === 'social.fav') {
      const p = ev.payload;
      triggerGossipOnFavChange(app.db, this.memory, app.state, String(p.a), String(p.b), Number(p.delta ?? 0), ev.ts);
      const pulses = (app.state.globals.get('afSocialPulse') as { val?: SocialPulse[] } | undefined)?.val ?? [];
      pulses.push({ day: gd, uid: String(p.a), other: String(p.b), delta: Number(p.delta ?? 0) });
      app.state.globals.set('afSocialPulse', { val: pulses.slice(-60) });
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

// ---------- P2-3 B：自主生活层（日程/节日）辅助 ----------

export interface AgentSlot { from: number; to: number; act: string; poi: string }
export interface AgentPlanRec { day: number; persona: string; festivalJoin: boolean; slots: AgentSlot[]; lastHour: number }
export interface SocialPulse { day: number; uid: string; other: string; delta: number }

/** B1：性格维度 → 一日时段表（起床/干活/吃饭/社交/睡觉），风暴与节日覆盖 */
export function buildAgentDaySlots(dims: PersonalityDimensions, weather: string, festival: string | null, joinFestival: boolean): AgentSlot[] {
  if (weather === 'storm') return [{ from: 0, to: 24, act: '风暴避险（全天在家）', poi: 'home' }];
  const wake = dims.diligence >= 70 ? 5 : dims.diligence >= 40 ? 6 : 8;
  const bed = dims.diligence >= 70 ? 22 : dims.diligence >= 40 ? 23 : 24;
  const slots: AgentSlot[] = [];
  if (wake > 0) slots.push({ from: 0, to: wake, act: '睡觉', poi: 'home' });
  slots.push({ from: wake, to: wake + 1, act: '起床洗漱', poi: 'home' });
  if (dims.commerce >= 60) slots.push({ from: wake + 1, to: 12, act: '去村中心看行情、张罗生意', poi: 'village-center' });
  else if (dims.diligence >= 60) slots.push({ from: wake + 1, to: 12, act: '上午下地干活（浇水/砍树）', poi: 'farm' });
  else slots.push({ from: wake + 1, to: 12, act: '上午在院子里晃悠', poi: 'home' });
  slots.push({ from: 12, to: 13, act: '午饭', poi: 'home' });
  if (dims.adventure >= 60) slots.push({ from: 13, to: 16, act: '外出探险（河边/矿点）', poi: 'mine' });
  else if (dims.creativity >= 60) slots.push({ from: 13, to: 16, act: '下午在家创作（写作/手作）', poi: 'home' });
  else slots.push({ from: 13, to: 16, act: '下午劳作', poi: 'farm' });
  if (dims.social >= 60) slots.push({ from: 16, to: 18, act: '去村中心找人聊天', poi: 'village-center' });
  else slots.push({ from: 16, to: 18, act: '在家收拾院子', poi: 'home' });
  slots.push({ from: 18, to: 19, act: dims.social >= 30 ? '傍晚河边散步' : '在门口坐坐', poi: dims.social >= 30 ? 'river' : 'home' });
  slots.push({ from: 19, to: 20, act: '晚饭', poi: 'home' });
  slots.push({ from: 20, to: Math.max(20, bed), act: dims.creativity >= 60 ? '夜里写日记 / 画图' : '发呆、整理一天的心事', poi: 'home' });
  if (bed < 24) slots.push({ from: bed, to: 24, act: '睡觉', poi: 'home' });
  if (festival && joinFestival) {
    // B3：参加节日 → 10-20 时在宴会厅（覆盖原时段）
    const kept = slots.filter(s => s.to <= 10 || s.from >= 20);
    return [...kept, { from: 10, to: 20, act: `节日：${festival}（宴会厅）`, poi: 'banquet-hall' }].sort((a, b) => a.from - b.from);
  }
  return slots;
}

/** B3：节日参加意愿由社交欲决定（确定性，可回放：0 社交 15%，95 社交 95%） */
export function decideFestivalJoin(dims: PersonalityDimensions, day: number): boolean {
  const seed = Math.abs(((day + 1) * 7919) % 100);
  return seed < Math.min(95, dims.social + 15);
}

/** 当前小时落在哪个时段 */
export function slotAt(slots: AgentSlot[], hour: number): AgentSlot | null {
  for (const s of slots) if (hour >= s.from && hour < s.to) return s;
  return null;
}

function displayNameOf(state: { playersDb: Map<string, Map<string, unknown>> }, uid: string): string {
  const pd = state.playersDb.get(uid)?.get('playerData') as Record<string, unknown> | undefined;
  const n = pd ? String(pd.nickname || pd.name || '') : '';
  return (n || uid).slice(0, 16);
}
