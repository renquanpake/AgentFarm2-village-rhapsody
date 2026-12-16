// gateway/ui-api.ts —— UI 第二轮面板数据面（docs/UI-API-CONTRACT.md §1-§5）
//
// 为什么需要这一层：客户端覆盖层此前拿不到「带 owner 语义的整村农田」「我的挂单」
// 「节日进行中排名」「体力冷却」这些东西，只能靠 /af/save 整份存档自己猜，或干脆
// 没有入口（审计 2026-12-16：农业 5 个 blocker、市场撤单 blocker、节日计分 blocker）。
//
// 设计约束：
//  - 全部**只读**，不写库、不改 state（只读遍历 world 桶）；
//  - 形状由契约文件唯一决定，客户端与服务端不各自发明字段；
//  - nick 一律从账号表解析，解析不到回落 uid 前 6 位（不把裸 uid 甩给玩家）；
//  - 任何字段缺失给 null/0/false，绝不给 undefined（JSON 序列化后会被客户端当"没有"）。
import type { App } from '../app.ts';
import type { PlantRec } from '../types.ts';
import { worldPlots, worldPlants, worldSprinklers } from '../world/farm.ts';
import { PLANT_CROPS, SPRINKLER_RANGE } from '../world/tables.ts';
import { currentGameDay } from '../world/calendar.ts';
import {
  activeFestival, festivalContestOf, festivalCfg, festivalIdOf, festivalRuleText,
} from '../world/festival.ts';
import { holderOf } from '../world/claims.ts';
import { FISH_COOLDOWN_MS, MINE_COOLDOWN_MS, type StaminaRec } from '../world/stamina.ts';
import { TRADE_FEE_RATE } from '../market/economy.ts';

/** /af/farm 单次最多返回的地块条数（超出按 sownAt 倒序截断） */
export const FARM_VIEW_MAX = 500;
/** /af/market/mine 单次最多返回的挂单条数 */
export const MARKET_MINE_MAX = 200;
/** /af/festival 榜单条数上限 */
export const FESTIVAL_SCORE_MAX = 20;

/** 昵称解析：账号表 -> 昵称；查不到回落 uid 前 6 位（别把裸 uid 甩给玩家） */
export function nickOf(app: App, uid: string): string {
  if (!uid) return '';
  const acc = app.accounts?.findAccountByUid(uid);
  return (acc?.nick || '').trim() || uid.slice(0, 6);
}

/** 作物 plantId -> 种子道具 id（PLANT_CROPS 以种子 id 为键，这里建反向索引） */
const SEED_BY_PLANT_ID = new Map<number, number>(
  Object.entries(PLANT_CROPS).map(([seedId, c]) => [c.plantId, Number(seedId)]),
);

// ---------- §1 物品权威表 ----------

/**
 * `GET /af/items`：id -> 名称/类型/品质/售价/图标。
 *
 * 数据源就是 `app.tables.items`（启动时读一次 data/items.json 并缓存的权威表），
 * 客户端禁止再硬编码 id→名称（审计：行情面板 value=36 标「小麦」实为小麦种子、
 * 28 标「猪肉」实为小麦 —— 全是抄错表）。
 */
export function itemsView(app: App): Record<string, unknown> {
  const items = (app.tables.items || []).map(it => ({
    id: Number(it.id),
    name: String(it.name ?? `道具${it.id}`),
    type: Number(it.type ?? 0) || 0,
    quality: Number((it as { quality?: unknown }).quality ?? 0) || 0,
    sellPrice: Number(it.sell_price ?? 0) || 0,
    icon: String((it as { icon?: unknown }).icon ?? ''),
  }));
  return { ok: true, items };
}

// ---------- §2 农田视图 ----------

interface FarmPlotRow {
  x: number; y: number;
  owner: string; ownerNick: string;
  cropId: number | null; cropName: string | null; plantId: number | null;
  sownAt: number | null; growDay: number | null; days: number | null;
  ripe: boolean; watered: boolean; mine: boolean;
}

/**
 * `GET /af/farm`：整村农田 + 归属 + 成熟度 + 洒水器覆盖 + 汇总。
 *
 * owner 语义由服务端拼装（客户端不再猜）：田块归属取自 `farmData` 的 `owner`
 * （till 写、save-guard 给人类玩家犁的地补打），作物归属取自植株自身的 `owner`。
 *
 * `watered`：服务端没有"今天浇过水"的持久标记（浇水直接推进 sownAt/growDay），
 * 因此这里按**洒水器覆盖**判定 —— 语义是"这株现在有人替它浇水"，与 UI 要表达的
 * 「不用我手动浇」一致。若将来落了 plot.watered 标记，此`||`会自然兼容。
 */
export function farmView(app: App, uid: string): Record<string, unknown> {
  const state = app.state;
  const plots = worldPlots(state);
  const plants = worldPlants(state).filter(p => p.farmType === 1);
  const sprinklers = worldSprinklers(state);

  const plantByCell = new Map<string, PlantRec>();
  for (const p of plants) {
    const k = `${p.x},${p.y}`;
    if (!plantByCell.has(k)) plantByCell.set(k, p);
  }
  const covered = (gx: number, gy: number): boolean => sprinklers.some(s => {
    const range = SPRINKLER_RANGE[s.level ?? 1] || 1;
    return Math.abs(s.x - gx) <= range && Math.abs(s.y - gy) <= range;
  });

  const rows: FarmPlotRow[] = [];
  const seen = new Set<string>();
  const rowOf = (gx: number, gy: number, owner: string, plant: PlantRec | undefined): FarmPlotRow => {
    const crop = plant ? app.tables.cropOf(plant.plantId) : null;
    const growDay = plant?.growDay ?? null;
    return {
      x: gx, y: gy,
      owner: owner || '',
      ownerNick: owner ? nickOf(app, owner) : '',
      cropId: plant ? (SEED_BY_PLANT_ID.get(plant.plantId) ?? plant.plantId) : null,
      cropName: crop?.name ?? null,
      plantId: plant ? plant.plantId : null,
      sownAt: plant?.sownAt ?? null,
      growDay,
      days: crop?.days ?? null,
      ripe: !!(crop && growDay !== null && growDay >= crop.days),
      watered: covered(gx, gy) || (plant as { watered?: unknown } | undefined)?.watered === true,
      mine: owner === uid,
    };
  };

  // 1) 已犁地块（可能空着，也可能有作物）
  for (const pl of plots) {
    const k = `${pl.x},${pl.y}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const plant = (pl.plantUID ? plants.find(p => p.uId === pl.plantUID) : undefined) ?? plantByCell.get(k);
    rows.push(rowOf(pl.x, pl.y, String(pl.owner ?? ''), plant));
  }
  // 2) 直接种在可种土上的作物（没犁过那格 / 客户端本地播种）：补成一条，仍然给出归属
  for (const p of plants) {
    const k = `${p.x},${p.y}`;
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push(rowOf(p.x, p.y, String(p.owner ?? ''), p));
  }

  // sownAt 倒序（空地块垫底），再按坐标稳定排序 —— 截断时先丢空地块
  rows.sort((a, b) => (b.sownAt ?? -1) - (a.sownAt ?? -1) || a.y - b.y || a.x - b.x);
  const truncated = rows.length > FARM_VIEW_MAX;
  const page = truncated ? rows.slice(0, FARM_VIEW_MAX) : rows;

  let ripeMine = 0;
  let ripeOthers = 0;
  let stealable = 0;
  for (const p of plants) {
    const crop = app.tables.cropOf(p.plantId);
    if (!crop) continue;
    if ((p.growDay ?? 0) < crop.days) continue;
    const owner = String(p.owner ?? '');
    if (owner && owner === uid) { ripeMine++; continue; }
    ripeOthers++;
    // 别人认领走的地块（5 分钟抢占）此时收不了，不计入「现在能偷」
    const holder = holderOf(state, 'plot', `plot@${p.x},${p.y}`);
    if (!holder || holder === uid) stealable++;
  }

  return {
    ok: true,
    me: uid,
    plots: page,
    sprinklers: sprinklers.map(s => ({
      x: s.x, y: s.y, owner: s.owner || '',
      ownerNick: s.owner ? nickOf(app, s.owner) : '',
      range: SPRINKLER_RANGE[s.level ?? 1] || 1,
      level: s.level ?? 1,
    })),
    summary: {
      minePlots: plots.filter(pl => String(pl.owner ?? '') === uid).length,
      ripeMine,
      ripeOthers,
      stealable,
    },
    ...(truncated ? { truncated: true } : {}),
  };
}

// ---------- §3 我的挂单 ----------

/**
 * `GET /af/market/mine?item=`：只含 `owner === uid` 的活单，ts 倒序，上限 200。
 * 不含 mm / npc:* 做市单（服务端虚拟账户，不该出现在玩家面板里）。
 */
export function marketMineView(app: App, uid: string, itemFilter?: number): Record<string, unknown> {
  const orders = app.market
    .ordersOf(uid, itemFilter === undefined || !Number.isFinite(itemFilter) ? undefined : itemFilter)
    .slice(0, MARKET_MINE_MAX)
    .map(o => ({
      id: o.id,
      item: o.item,
      itemName: app.tables.nameOf(o.item),
      side: o.side,
      price: o.price,
      qty: o.qty,
      filled: o.filled,
      remain: o.remain,
      ts: o.ts,
    }));
  return { ok: true, orders, feeRate: TRADE_FEE_RATE };
}

// ---------- §4 节日赛事 ----------

/**
 * `GET /af/festival`：进行中计分 + 排名 + 最近一次结算。
 *
 * 分数桶 `afFestivalContest` 是服务端专属（save-guard 拒写），此前没有任何出口，
 * 玩家完全看不到比赛进展。扣分口径：比赛分数、排名、结算奖励都在服务端，本端点只转述。
 */
export function festivalView(app: App, uid: string, now = Date.now()): Record<string, unknown> {
  const state = app.state;
  const day = currentGameDay(state, now);
  const fest = activeFestival(app, now);

  let today: Record<string, unknown> | null = null;
  if (fest) {
    const contest = festivalContestOf(state);
    const scores = contest && contest.festival === fest && contest.day === day && !contest.settled
      ? contest.scores
      : {};
    const list = Object.entries(scores)
      .filter(([, v]) => Number.isFinite(v))
      .map(([u, v]) => ({ uid: u, score: Math.max(0, Math.round(v)) }))
      .sort((a, b) => b.score - a.score || a.uid.localeCompare(b.uid));
    const myIdx = list.findIndex(e => e.uid === uid);
    // 今日结束时刻：日锚点 + (day+1) 个游戏日；无锚点（异常档）退回 now+1 天，绝不返回 null
    const gday = state.growDayMsValue();
    const anchor = (state.globals.get('afDayAnchor') as { val?: number } | undefined)?.val;
    const endsAt = typeof anchor === 'number' && Number.isFinite(anchor) ? anchor + (day + 1) * gday : now + gday;
    today = {
      id: festivalIdOf(fest),
      name: fest,
      day,
      endsAt,
      rule: festivalRuleText(fest),
      prizeCoins: festivalCfg(fest).prizeCoins,
      score: list.slice(0, FESTIVAL_SCORE_MAX).map((e, i) => ({
        uid: e.uid,
        nick: nickOf(app, e.uid),
        score: e.score,
        rank: i + 1,
        mine: e.uid === uid,
      })),
      myRank: myIdx >= 0 ? myIdx + 1 : null,
      myScore: myIdx >= 0 ? list[myIdx].score : 0,
      totalPlayers: list.length,
    };
  }

  const ev = app.log.lastOfType('festival.result');
  let lastResult: Record<string, unknown> | null = null;
  if (ev) {
    const p = ev.payload as { festival?: string; winner?: string; score?: number; prize?: number; top?: Array<{ uid: string; score: number }> };
    const top = Array.isArray(p.top) ? p.top : [];
    const prize = Number(p.prize ?? 0) || 0;
    const myIdx = top.findIndex(t => t.uid === uid);
    const at = (i: number) => (top[i] ? { nick: nickOf(app, top[i].uid), score: top[i].score, uid: top[i].uid } : null);
    lastResult = {
      day: currentGameDay(state, ev.ts),
      name: String(p.festival ?? ''),
      champion: at(0) ?? (p.winner ? { nick: nickOf(app, p.winner), score: Number(p.score ?? 0) || 0, uid: p.winner } : null),
      runnerUp: at(1),
      third: at(2),
      // 只有前三名落在事件里；不在榜上 -> myPlace 为 null（客户端显示「未上榜」）
      myPlace: myIdx >= 0 ? myIdx + 1 : null,
      myPrize: myIdx === 0 ? prize : myIdx === 1 ? Math.round(prize * 0.2) : 0,
      settledAt: ev.ts,
    };
  }

  return { ok: true, today, lastResult };
}

// ---------- §5 体力（钓鱼/挖矿冷却） ----------

/**
 * `GET /af/stamina`：fish/mine 两条冷却的剩余时间。
 *
 * 体力语义是「采集动作的真实冷却」（stamina.ts：fish 60s / mine 90s），此前只在
 * act 失败时以一句「还需等 N 秒」出现，玩家侧没有任何常驻指示。
 */
export function staminaView(app: App, uid: string, now = Date.now()): Record<string, unknown> {
  const all = app.state.world.get('staminaData') as Record<string, StaminaRec> | undefined;
  const rec = (uid ? all?.[uid] : undefined) || {};
  const one = (lastAt: number | undefined, cdMs: number) => {
    const at = Number(lastAt ?? 0) || 0;
    const readyAt = at > 0 ? at + cdMs : 0;
    return { cdMs, readyAt, ready: at <= 0 || now - at >= cdMs };
  };
  return {
    ok: true,
    fish: one(rec.fishAt, FISH_COOLDOWN_MS),
    mine: one(rec.mineAt, MINE_COOLDOWN_MS),
  };
}
