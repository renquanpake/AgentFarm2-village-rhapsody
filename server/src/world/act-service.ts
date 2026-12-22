// world/act-service.ts —— P0-2b 共享 Action Service：玩家 /ws 与 Agent /agent 共用的动作执行内核
//
// 背景：农事五动作（till/plant/water/harvest/buy）此前只长在 gateway/ws.ts 的
// agentConn case 'act' 里，人类玩家通道没有动作入口 —— 玩家想自己种地只能委托 Agent。
// 本模块把动作执行从 ws.ts 抽出，两条通道同源执行同一套权威规则：
//   距离/格子/归属/种子数量/金币/任务计数/事件落库 全部复用既有实现（farm/shop/tasks/...），
//   不复制业务规则；ws.ts 旧分支委托本模块，协议保持兼容。
//
// 契约（P0-2b 冻结）：
//   - 回执携带 stateRev（state.stateRev 每次成功动作 +1，单调递增）；
//   - 成功动作后向该 uid 的所有 /ws 连接广播 player_delta（buildPlayerDelta 形状）。
import type { App } from '../app.ts';
import type { WorldState } from '../persistence/state.ts';
import { normXY, blockedAt } from '../navigation/grid.ts';
import { navOf } from '../navigation/nav-of.ts';
import { actionPrecheck } from '../navigation/reloc.ts';
import {
  worldPlants, worldPlots, plantAtWorld, cropAtWorld, knapAdd, knapHas, knapSub,
  soilAt, waterAt, plotAt, sowBlockedByOtherOwner, nextPlantUid,
} from './farm.ts';
import { PLANT_CROPS } from './tables.ts';
import { doBuy, shopTable } from '../market/shop.ts';
import { taskCount, taskView } from './tasks.ts';
import { rollQuality, QUALITY_CN } from './quality.ts';
import { recordFestivalScore } from './festival.ts';
import { holderOf as claimHolder } from './claims.ts';
import { onboardingCount } from './onboarding.ts';
import { tutorialAct, tutorialProgress, tutorialSteps } from './tutorial.ts';
import { metricsAction, metricsActionFailure } from './metrics.ts';
import { recordAgentOp, buildOpDetail } from './agent-log.ts';
import { taskRewardsOf } from './tasks.ts';
import { consumeEnergy, ENERGY_COST } from '../cognition/personality.ts';
import { publishAgentActivityGlobal } from '../cognition/managed.ts';

// 查询类动作不写行为流水（否则「看流水」本身会污染流水，问答里出现「他刚看了流水」）
export const SILENT_OPS = new Set(['recap', 'mail', 'reply', 'observe', 'inbox', 'chat_log', 'dm_log', 'agent_move_state']);

/** 玩家通道放开的动作白名单（P0-2b 第一版：五个农事/购买动作；trade/fish/chop/mine/管理类不放开） */
export const PLAYER_ACTIONS = ['till', 'plant', 'water', 'harvest', 'buy'] as const;
export type PlayerAction = (typeof PLAYER_ACTIONS)[number];

export type ActorChannel = 'player' | 'agent';

/** 动作发起者（两条通道统一身份） */
export interface Actor {
  uid: string;
  channel: ActorChannel;
  /** 客户端消息 seq（回执透传；可空） */
  requestId?: number;
}

export interface ActResult {
  ok: boolean;
  /** 失败码（客户端可分支处理；成功不带） */
  code?: string;
  /** 结果文案（与旧 result.msg 等价） */
  message?: string;
  /** 平铺附加字段（tilled/watered/planted/harvested/bought/coins/owner/onboarding/tutorial…），
   *  通道层直接展开进回执，保持旧协议形状 */
  data?: Record<string, unknown>;
  /** 权威状态版本号（每次成功动作 +1；失败不变） */
  stateRev: number;
}

// 模块级共享缓存（原 ws.ts 局部，抽出后两通道共用；换 tables/换档时失效）
let shopCache: { tables: App['tables']; table: Record<number, Array<[number, number]>> } | null = null;
// P4 教程步骤表缓存（每次 act 都读 JSON 会把热路径拖慢；换档/换 tables 时失效）
let tutCache: { tables: App['tables']; steps: ReturnType<typeof tutorialSteps> } | null = null;

export function shopOf(app: App): Record<number, Array<[number, number]>> {
  if (!shopCache || shopCache.tables !== app.tables) shopCache = { tables: app.tables, table: shopTable(app.tables) };
  return shopCache.table;
}

export function tutStepsOf(app: App): ReturnType<typeof tutorialSteps> {
  if (!tutCache || tutCache.tables !== app.tables) tutCache = { tables: app.tables, steps: tutorialSteps(app.tables) };
  return tutCache.steps;
}

/** 昵称解析（账号表 -> 昵称；查不到回落 uid 前 6 位）—— 不 import gateway/ui-api，避免 world→gateway 反向依赖 */
function nickOf(app: App, uid: string): string {
  const acc = app.accounts.findAccountByUid(uid);
  return (acc?.nick || '').trim() || uid.slice(0, 6);
}

/** 执行者站位：Agent 通道以 agentPos 为准（托管驱动本体）；玩家通道以在线位置为准（存档位兜底） */
function actorPosOf(app: App, state: WorldState, actor: Actor): { x: number; y: number; scene: number } {
  const live = state.online.get(actor.uid);
  const apos = state.agentPos.get(actor.uid);
  const pd = (state.playersDb.get(actor.uid)?.get('playerData') || {}) as Record<string, unknown>;
  const fromPd = {
    x: (pd.playerPos as { x?: number } | undefined)?.x ?? 0,
    y: (pd.playerPos as { y?: number } | undefined)?.y ?? 0,
    scene: (pd.sceneType as number | undefined) ?? 2,
  };
  if (actor.channel === 'agent') {
    if (apos) return { x: apos.x, y: apos.y, scene: apos.scene };
    if (live) return { x: live.x, y: live.y, scene: live.scene };
    return fromPd;
  }
  if (live) return { x: live.x, y: live.y, scene: live.scene };
  if (apos) return { x: apos.x, y: apos.y, scene: apos.scene };
  return fromPd;
}

/** 近邻格动作统一入参门 + 距离预检（与原 agent 分支逐行等价）：
 *  缺有效 x/y 点名收到什么；nav 可用时走 actionPrecheck，否则切比雪夫 ≤1 兜底。 */
function nearTargetOf(app: App, state: WorldState, actor: Actor, action: string, args: Record<string, unknown>): { ok: boolean; msg?: string; gx?: number; gy?: number } {
  const nx = args.x === undefined ? undefined : Number(args.x);
  const ny = args.y === undefined ? undefined : Number(args.y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
    const got: string[] = [];
    if (args.x === undefined && args.y === undefined) got.push('x 和 y 都没传');
    else { if (!Number.isFinite(nx)) got.push(`x 收到 ${JSON.stringify(args.x)}`); if (!Number.isFinite(ny)) got.push(`y 收到 ${JSON.stringify(args.y)}`); }
    return { ok: false, msg: `${action} 需要目标格像素坐标 x/y（如 {x:13350, y:5850}，站在目标相邻格）；${got.join('，')}` };
  }
  const t = normXY(app.tables, nx, ny);
  const gx = Math.floor(t.x / 100), gy = Math.floor(t.y / 100);
  const apos = actorPosOf(app, state, actor);
  const px = Math.floor(apos.x / 100), py = Math.floor(apos.y / 100);
  const nav = navOf(app, apos.scene);
  const pre = nav
    ? actionPrecheck(nav, [gx, gy], [px, py])
    : (Math.abs(gx - px) > 1 || Math.abs(gy - py) > 1
      ? { ok: false, reason: 'far', msg: '离目标太远（需要站在目标格相邻格）' }
      : { ok: true });
  if (!pre.ok) return { ok: false, msg: pre.msg };
  return { ok: true, gx, gy };
}

/** 动作收尾（原 ws.ts agent 尾段，两条通道共用）：onboarding / tutorial / metrics / 行为流水 */
function finalizeActorAction(app: App, state: WorldState, actor: Actor, action: string, res: ActResult, pos: { x: number; y: number; scene: number }): void {
  if (res.ok) {
    // 精力闭环（P1-2 接线 minimal）：成功动作按性格引擎 ENERGY_COST 扣精力，夹 [0,100]；
    // 精力落 playerData.afEnergy，自主决策引擎据此判「精力耗尽强制休眠」
    try {
      const pm = state.playersDb.get(actor.uid);
      const pd = (pm?.get('playerData') as Record<string, unknown> | undefined) || undefined;
      const cur = Number(pd?.afEnergy);
      if (pm && pd && Number.isFinite(cur)) {
      const cost = ENERGY_COST[action] ?? (action === 'move' || action === 'move_to' ? ENERGY_COST.walk500 : 0);
      const er = consumeEnergy(cur, cost);
      pd.afEnergy = er.newEnergy;
      pm.set('playerData', pd);
      }
    } catch { /* 精力记账失败不影响动作结果 */ }
    const step = onboardingCount(state, app.tables, actor.uid, action);
    if (step) {
      app.log.append('onboarding.step', actor.uid, { uid: actor.uid, step: step.id, minutes: step.minutes });
      res.data = { ...(res.data ?? {}), onboarding: { done: step.title, next: step.doneText } };
    }
    // P4：人类玩家 7 步教程进度（数据驱动；只认 ok 的 act，与 onboarding 同一出口）
    const tutSteps = tutStepsOf(app);
    tutorialAct(state, actor.uid, action, true, tutSteps);
    const tp = tutorialProgress(state, actor.uid, tutSteps);
    if (tp.done.length) res.data = { ...(res.data ?? {}), tutorial: { done: tp.done, active: tp.active } };
    metricsAction(app, actor.uid, action);
  } else {
    // P0-5：动作失败码计数（哪种玩法在被反复撞墙，/af/metrics.actionFailures 可观测）
    metricsActionFailure(app, actor.uid, action);
  }
  // 行为流水（成功与失败都记）：玩家问「你刚才干了什么」时，答案来自这里而不是 LLM 记忆
  // detail 契约 2：结果人话 + 关键格坐标（种了什么/哪格）+ 任务奖励（买了几份花多少在 message 里）
  if (!SILENT_OPS.has(action)) {
    const cell = (res.data?.planted ?? res.data?.tilled ?? res.data?.watered ?? res.data?.harvested) as { gx?: number; gy?: number } | undefined;
    const pd = state.playersDb.get(actor.uid)?.get('playerData') as { day?: number } | undefined;
    recordAgentOp(state, actor.uid, {
      day: Number(pd?.day || 0), action, ok: !!res.ok,
      detail: buildOpDetail(action, String(res.message || ''), cell && cell.gx !== undefined && cell.gy !== undefined ? { gx: cell.gx, gy: cell.gy } : undefined, taskRewardsOf(actor.uid)),
      scene: pos.scene, x: Math.round(pos.x), y: Math.round(pos.y),
    });
  }
}

/**
 * 执行一个动作（P0-2b 共享内核）。第一版迁移：till / plant / water / harvest / buy。
 * 成功：stateRev+1、player_delta 广播、onboarding/tutorial/metrics/行为流水统一收尾。
 * 失败：stateRev 不变，其余收尾（失败流水/失败计数）照旧。
 */
export function executeActorAction(
  app: App,
  state: WorldState,
  actor: Actor,
  action: string,
  args: Record<string, unknown>,
): ActResult {
  const pm = state.playersDb.get(actor.uid);
  const apos = actorPosOf(app, state, actor);
  const publish = (text: string) => publishAgentActivityGlobal(app, actor.uid, text);
  const fail = (message: string, code?: string, data?: Record<string, unknown>): ActResult =>
    ({ ok: false, message, code, data, stateRev: state.stateRev });
  const done = (data: Record<string, unknown>, message: string): ActResult => {
    const rev = state.bumpStateRev();
    broadcastPlayerDelta(app, state, actor.uid);
    return { ok: true, data, message, stateRev: rev };
  };

  let res: ActResult;
  if (action === 'till') {
    const near = nearTargetOf(app, state, actor, action, args);
    if (!near.ok || near.gx === undefined || near.gy === undefined) res = fail(near.msg || '目标无效');
    else {
      const gx = near.gx, gy = near.gy;
      if (plotAt(state, gx, gy)) res = fail('这块地已经犁过了');
      else if (plantAtWorld(state, gx, gy)) res = fail('这个格子上有植物了');
      else if (waterAt(app.tables, gx, gy) || blockedAt(app.tables, gx, gy)) res = fail('这个格子不能犁（水面/障碍）');
      else if (!soilAt(app.tables, gx, gy)) res = fail(`这个格子不是可耕种土地（${gx},${gy}）`);
      else {
        worldPlots(state).push({ x: gx, y: gy, plantUID: 0, farmType: 1, owner: actor.uid });
        state.persist();
        app.log.append('plot.tilled', actor.uid, { x: gx, y: gy, owner: actor.uid });
        taskCount(state, app.tables, actor.uid, 'till');
        app.log.append('task.progress', actor.uid, { uid: actor.uid, type: 'till', n: 1 });
        publish(`正在犁地 (${gx},${gy})`);
        res = done({ tilled: { gx, gy } }, `犁好了 (${gx},${gy}) 的田地，可以播种了`);
      }
    }
  } else if (action === 'water') {
    const near = nearTargetOf(app, state, actor, action, args);
    if (!near.ok || near.gx === undefined || near.gy === undefined) res = fail(near.msg || '目标无效');
    else {
      const gx = near.gx, gy = near.gy;
      const p = cropAtWorld(state, gx, gy);
      if (!p) res = fail('这个格子上没有作物可浇');
      else if (p.farmType !== 1) res = fail('这是场景植物，不需要浇水');
      else {
        const crop = app.tables.cropOf(p.plantId);
        if (!crop) res = fail('未知作物');
        else if ((p.growDay ?? 0) >= crop.days) res = fail(`${crop.name}已经成熟了，直接收获吧`);
        else {
          const nowT = Date.now();
          p.sownAt = Math.max(p.sownAt! - app.growDayMs, nowT - app.growDayMs * crop.days);
          p.growDay = Math.min(crop.days, Math.floor((nowT - p.sownAt) / app.growDayMs));
          state.persist();
          app.log.append('crop.watered', actor.uid, { uId: p.uId, sownAt: p.sownAt!, growDay: p.growDay! });
          taskCount(state, app.tables, actor.uid, 'water');
          app.log.append('task.progress', actor.uid, { uid: actor.uid, type: 'water', n: 1 });
          publish(`正在给${crop.name}浇水`);
          res = done({ watered: { crop: crop.name, gx, gy } }, `给${crop.name}浇了水，生长推进（${p.growDay}/${crop.days}天）`);
        }
      }
    }
  } else if (action === 'plant') {
    const seedId = Number(args.itemId || args.seed);
    const crop = PLANT_CROPS[seedId];
    if (!crop) res = fail(`没有这种种子（可用种子 id：${Object.keys(PLANT_CROPS).join('/')}，先用 buy 买）`);
    else {
      const near = nearTargetOf(app, state, actor, action, args);
      if (!near.ok || near.gx === undefined || near.gy === undefined) res = fail(near.msg || '目标无效');
      else {
        const gx = near.gx, gy = near.gy;
        if (!knapHas(pm, seedId, 1)) res = fail(`背包里没有 ${crop.name}种子（先用 buy 买 id=${seedId}）`);
        else if (!soilAt(app.tables, gx, gy) && !plotAt(state, gx, gy)) res = fail(`这个格子不能种（${gx},${gy}）：不是可种土或农田`);
        else if (plantAtWorld(state, gx, gy)) res = fail('这个格子已经有植物了');
        else {
          // 不能给别人种地：犁过的地归犁它的人（偷菜仍允许，见 harvest —— 故意不判 owner）
          const sowBlocked = sowBlockedByOtherOwner(state, gx, gy, actor.uid);
          if (sowBlocked) {
            const plotOwner = String(worldPlots(state).find(pl => pl.x === gx && pl.y === gy)?.owner ?? '');
            const ownerNick = plotOwner ? nickOf(app, plotOwner) : plotOwner;
            res = fail(ownerNick ? `这块地是 ${ownerNick} 的，不能替他种` : sowBlocked, 'sow-other-plot', { owner: plotOwner });
          } else {
            knapSub(pm, seedId, 1);
            // owner：植株归属。save-guard 的菜地合并靠它判定「谁能改这一株」，
            // 风暴保险（calendar.ts:133 `if (v.owner)`）也靠它 —— 此前没写，保险是死代码。
            const p = { uId: nextPlantUid(state), plantId: crop.plantId, x: gx, y: gy, hp: 10, farmType: 1, growDay: 0, sownAt: Date.now(), owner: actor.uid };
            worldPlants(state).push(p);
            const plot = worldPlots(state).find(pl => pl.x === gx && pl.y === gy);
            if (plot) plot.plantUID = p.uId;
            state.persist();
            app.log.append('plant.sown', actor.uid, { uId: p.uId, plantId: crop.plantId, x: gx, y: gy, sownAt: p.sownAt, owner: actor.uid });
            app.log.append('item.consumed', actor.uid, { uid: actor.uid, itemId: seedId, num: 1 });
            taskCount(state, app.tables, actor.uid, 'plant');
            app.log.append('task.progress', actor.uid, { uid: actor.uid, type: 'plant', n: 1 });
            // 事件可见性（契约 §7）：plant 是农业链路里唯一没有 publish 的写操作 —— 补上
            publish('正在播种' + crop.name);
            res = done({ planted: { crop: crop.name, gx, gy, uid: p.uId } }, `种下了${crop.name}（${crop.days} 天后成熟）`);
          }
        }
      }
    }
  } else if (action === 'harvest') {
    const near = nearTargetOf(app, state, actor, action, args);
    if (!near.ok || near.gx === undefined || near.gy === undefined) res = fail(near.msg || '目标无效');
    else {
      const gx = near.gx, gy = near.gy;
      const holder = claimHolder(state, 'plot', `plot@${gx},${gy}`);
      if (holder && holder !== actor.uid) res = fail(`这块地已被 ${holder} 认领（5 分钟后可接管）`, 'plot-claimed', { holder });
      else {
        const p = cropAtWorld(state, gx, gy);
        if (!p) res = fail('这个格子上没有作物');
        else if (p.farmType !== 1) res = fail('这不是你种的作物（是场景植物）');
        else {
          const crop = app.tables.cropOf(p.plantId);
          if (!crop) res = fail('未知作物');
          else if ((p.growDay ?? 0) < crop.days) res = fail(`${crop.name}还没成熟（${p.growDay ?? 0}/${crop.days} 天）`);
          else {
            worldPlants(state).splice(worldPlants(state).indexOf(p), 1);
            const plot = worldPlots(state).find(pl => pl.plantUID === p.uId);
            if (plot) plot.plantUID = 0;
            // M12 品质：收获时 roll（确定性种子），金/银按 bonus 额外产出
            const { quality, bonus } = rollQuality(actor.uid, p.uId);
            const qty = 1 + bonus;
            knapAdd(pm, crop.cropItemId, qty);
            state.persist();
            app.log.append('crop.harvested', actor.uid, { uId: p.uId, quality, qty });
            app.log.append('item.gained', actor.uid, { uid: actor.uid, itemId: crop.cropItemId, num: qty });
            taskCount(state, app.tables, actor.uid, 'harvest');
            app.log.append('task.progress', actor.uid, { uid: actor.uid, type: 'harvest', n: 1 });
            publish('正在收获' + crop.name);
            // B11 秋丰收：收获次数计分（仅丰收日生效）
            recordFestivalScore(app, actor.uid, 1, 'harvest');
            const qTxt = QUALITY_CN[quality];
            res = done({ harvested: { crop: crop.name, itemId: crop.cropItemId, qty, quality } }, `收获了${crop.name} ×${qty}（${qTxt}品质）${qty > 1 ? '（品质溢额）' : ''}，已放入背包`);
          }
        }
      }
    }
  } else if (action === 'buy') {
    const itemId = Number(args.itemId || args.item);
    const count = Math.max(1, Number(args.count || 1));
    const br = doBuy(state, app.tables, actor.uid, itemId, count, shopOf(app));
    if (!br.ok) res = fail(br.msg || '购买失败');
    else {
      // 事件溯源：金币消耗 + 物品获得
      app.log.append('item.consumed', actor.uid, { uid: actor.uid, itemId: 1, num: br.bought!.total });
      app.log.append('item.gained', actor.uid, { uid: actor.uid, itemId, num: count });
      taskCount(state, app.tables, actor.uid, 'buy', count);
      app.log.append('task.progress', actor.uid, { uid: actor.uid, type: 'buy', n: count });
      publish('正在购买' + (br.bought?.name || ''));
      res = done({ bought: br.bought, coins: br.coins }, `购买了${br.bought?.name} ×${count}（花费 ${br.bought?.total} 金币）`);
    }
  } else {
    res = fail('这个动作服务端还不认识，先换个动作试试', 'unknown-action');
  }

  // 统一收尾（onboarding / tutorial / metrics / 行为流水）：成功与失败都走
  finalizeActorAction(app, state, actor, action, res, apos);
  return res;
}

// ---------- P0-3 权威状态 delta 广播 ----------

export interface PlayerDelta {
  t: 'player_delta';
  rev: number;
  coins: number | null;
  items: object | null;
  plots: Array<{ gx: number; gy: number; px: number; py: number; plantUID: number; owner: string | null }> | null;
  tasks: unknown[] | null;
  agentPresence: { online: boolean; nick: string | null };
}

/**
 * 权威增量（P0-3 冻结契约形状）：coins/items 取自背包权威桶，plots 取世界田块，
 * tasks 取任务链清单（同 observe.tasks 的 chains），agentPresence 取托管连接事实。
 * 字段无变化可给 null（调用方按需）。
 */
export function buildPlayerDelta(app: App, state: WorldState, uid: string): PlayerDelta {
  const pm = state.playersDb.get(uid);
  const kn = (pm?.get('knapData') as { props?: Array<{ id: number; num?: number }> } | undefined)?.props || [];
  const coins = kn.find(p => p.id === 1)?.num || 0;
  const items = kn.filter(p => p.id !== 1).length
    ? {
        props: kn.filter(p => p.id !== 1).map(p => ({
          id: p.id,
          name: app.tables.items.find(x => x.id === p.id)?.name ?? ('道具' + p.id),
          num: p.num,
        })),
      }
    : null;
  const plots = worldPlots(state).length
    ? worldPlots(state).map(pl => ({
        gx: pl.x, gy: pl.y, px: pl.x * 100 + 50, py: pl.y * 100 + 50,
        plantUID: pl.plantUID ?? 0, owner: pl.owner ?? null,
      }))
    : null;
  const view = taskView(state, app.tables, uid);
  const tasks = view.chains.length ? view.chains : null;
  const acc = app.accounts.findAccountByUid(uid);
  const agSocks = app.agentSockets.get(uid);
  return {
    t: 'player_delta',
    rev: state.stateRev,
    coins,
    items,
    plots,
    tasks,
    agentPresence: { online: !!agSocks && agSocks.size > 0, nick: (acc?.nick || '').trim() || null },
  };
}

/** 向该 uid 的所有 /ws 连接广播 player_delta（在线玩家主连接 + CI 旁路观察者；成功动作后调用） */
export function broadcastPlayerDelta(app: App, state: WorldState, uid: string): void {
  const delta = buildPlayerDelta(app, state, uid);
  const raw = JSON.stringify(delta);
  const p = state.online.get(uid);
  if (p && p.ws && p.ws.readyState === 1) p.ws.send(raw);
  const ciSet = state.ciObs.get(uid);
  if (ciSet && ciSet.size) for (const w of ciSet) if (w.readyState === 1) w.send(raw);
}
