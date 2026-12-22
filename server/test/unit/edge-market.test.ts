// test/unit/edge-market.test.ts —— 经济与市场边界扫描（bug hunt，不改 src/）
//
// 覆盖区：src/market/*（service/orderbook/economy/shop）、src/world/claims.ts、src/world/lease.ts。
// 每个用例表述一个具体风险；失败用例在报告里给出 src file:line 证据。
//
// 注意：这里**刻意用仓库真实 data/ 目录**（与 afserver 启动同源，见 src/config.ts DATA_DIR），
// 因为做市冷启动的价格档位依赖 data/economy-tables.json 的 basePrice 覆盖值；
// market.test.ts 用临时空 data 目录 -> 所有物品回落 basePrice=50，正好绕开低价物品的档位问题。
import { describe, it, expect, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { App } from '../../src/app.ts';
import { WorldState, type StateOpts } from '../../src/persistence/state.ts';
import { openDb } from '../../src/persistence/db.ts';
import { EventLog } from '../../src/persistence/events.ts';
import { Tables } from '../../src/world/tables.ts';
import { knapAdd, knapHas } from '../../src/world/farm.ts';
import { MarketService } from '../../src/market/service.ts';
import { doBuy, doRecycle, shopTable, RECYCLE_RATE } from '../../src/market/shop.ts';
import { TRADE_FEE_RATE, moneySupplyOf, computeInflation } from '../../src/market/economy.ts';
import { tryClaim, holderOf, claimsOf } from '../../src/world/claims.ts';
import { openLease, care, tickLease, regrow, leaseOf } from '../../src/world/lease.ts';

const REPO_DATA = path.join(fileURLToPath(new URL('../../..', import.meta.url)), 'data');
const DAY_MS = 86_400_000;

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

interface H {
  dir: string; app: App; market: MarketService; state: WorldState;
  db: import('node:sqlite').DatabaseSync; log: EventLog; tables: Tables;
}

function harness(): H {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-edge-mkt-'));
  dirs.push(dir);
  const tables = new Tables(REPO_DATA);
  const opts: StateOpts = { savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 14, spawns: null, growDayMs: 600000, init: false };
  const state = new WorldState(opts);
  const db = openDb(path.join(dir, 'events.db'));
  const log = new EventLog(db, { snapshotEvery: 5000, getState: () => state, stateOpts: opts });
  log.init();
  log.takeSnapshot();
  const app = { state, tables, db, log } as unknown as App;
  const market = new MarketService(app);
  market.load();
  return { dir, app, market, state, db, log, tables };
}

function mkWorld(): WorldState {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-edge-ws-'));
  dirs.push(dir);
  return new WorldState({ savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 0, spawns: null, growDayMs: 600000, init: false, noPersist: true } as StateOpts);
}

const pm = (h: H, uid: string) => h.state.playersDb.get(uid)!;
function give(h: H, uid: string, itemId: number, n: number) {
  if (!h.state.playersDb.has(uid)) h.state.playersDb.set(uid, new Map());
  knapAdd(pm(h, uid), itemId, n);
}
function props(h: H, uid: string): Array<{ id: number; num?: number }> {
  return ((pm(h, uid).get('knapData') as { props?: Array<{ id: number; num?: number }> } | undefined)?.props) ?? [];
}
/** 原始数值（故意不用 || 0，NaN 要能被看见） */
function coins(h: H, uid: string): number {
  const p = props(h, uid).find(x => x.id === 1);
  return p ? Number(p.num ?? 0) : 0;
}
function itemNum(h: H, uid: string, itemId: number): number {
  const p = props(h, uid).find(x => x.id === itemId);
  return p ? Number(p.num ?? 0) : 0;
}
const feeEvents = (h: H) => h.log.since(0).filter(e => e.type === 'trade.fee').length;

// ---------------------------------------------------------------- 做市冷启动档位
describe('做市冷启动：低基价物品双边报价同价 -> 自成交把双边流动性吃光', () => {
  // orderbook.seedMarketMaker: bid=round(base*0.95), ask=round(base*1.05)，
  // base<=9 时两者相等（1..9 全部撞档），注释声称「买价 < 卖价，做市双边不会自成交」不成立。
  it('木材(18) 基价 6：冷启动后买卖盘全空，还留一笔幽灵成交', () => {
    const h = harness();
    expect(h.market.basePrice(18)).toBe(6); // data/economy-tables.json basePrice["18"]=6
    const v = h.market.marketView(18);
    expect(v.book.bids.length).toBe(1);   // 做市买盘
    expect(v.book.asks.length).toBe(1);   // 做市卖盘
    expect(v.book.last).toBeNull();       // 冷启动不产生成交
    h.db.close();
  });

  it('牧草(16) 基价 4 / 绒毛草(15) 基价 8：同样冷启动即空簿', () => {
    const h = harness();
    for (const id of [16, 15]) {
      const v = h.market.marketView(id);
      expect(v.book.bids.length, `item ${id} 买盘`).toBe(1);
      expect(v.book.asks.length, `item ${id} 卖盘`).toBe(1);
    }
    h.db.close();
  });

  it('幽灵成交后不再补挂（recentFills 非空挡住 ensureMaker）-> 该物品永无做市盘', () => {
    const h = harness();
    h.market.marketView(18); // 冷启动一次
    const again = h.market.marketView(18); // 再来一次（玩家 book 查询）
    // 若冷启动正常，做市盘应仍在（或被成交后再补），至少不该是 0/0
    expect(again.book.bids.length + again.book.asks.length).toBeGreaterThan(0);
    h.db.close();
  });
});

// ---------------------------------------------------------------- 撤单越权
describe('撤单越权：cancel 不校验 owner，等于允许任何人取走别人的预留', () => {
  it('他人撤我的买单 -> 预留现金进了对方钱包', () => {
    const h = harness();
    give(h, 'u1', 1, 20000);
    const px = h.market.basePrice(12);
    const r = h.market.place('u1', 12, 'buy', px, 10); // 挂在做市盘中间，不穿越
    expect(r.ok).toBe(true);
    expect(r.resting).toBe(10);
    expect(coins(h, 'u1')).toBe(20000 - px * 10); // 已预留

    give(h, 'u2', 1, 0); // 让 u2 有玩家档，避免取值时抛异常掩盖断言
    const c = h.market.cancel('u2', 12, r.orderId!); // u2 不是挂单人
    expect({ ok: c.ok, u2: coins(h, 'u2'), u1: coins(h, 'u1') })
      .toEqual({ ok: false, u2: 0, u1: 20000 - px * 10 });
    h.db.close();
  });

  it('他人撤我的卖单 -> 预留物品进了对方背包', () => {
    const h = harness();
    give(h, 'u1', 12, 5);
    const px = h.market.basePrice(12) * 3; // 高价挂卖，不穿越做市买盘
    const r = h.market.place('u1', 12, 'sell', px, 3);
    expect(r.ok).toBe(true);
    expect(itemNum(h, 'u1', 12)).toBe(2);

    give(h, 'u2', 1, 0);
    const c = h.market.cancel('u2', 12, r.orderId!);
    expect({ ok: c.ok, u2: itemNum(h, 'u2', 12), u1: itemNum(h, 'u1', 12) })
      .toEqual({ ok: false, u2: 0, u1: 2 });
    h.db.close();
  });
});

// ---------------------------------------------------------------- 数量/金额护栏
describe('挂单参数护栏', () => {
  it('非整数 qty/price 被接受 -> 半件物品、分数金币', () => {
    const h = harness();
    give(h, 'u1', 1, 1000);
    const r1 = h.market.place('u1', 12, 'buy', 10, 0.5);
    expect(r1.ok).toBe(false); // 0.5 手不是合法数量
    const r2 = h.market.place('u1', 12, 'buy', 10.5, 2);
    expect(r2.ok).toBe(false); // 10.5 不是合法价格
    expect(coins(h, 'u1')).toBe(1000); // 两次都该被拒，不能扣钱
    h.db.close();
  });

  it('不存在的物品 id 也能挂牌成交 -> 凭空铸造物品', () => {
    const h = harness();
    give(h, 'u1', 1, 10000);
    const r = h.market.place('u1', 9999, 'buy', 100, 1); // 9999 不在 items.json
    expect(r.ok).toBe(false);
    expect(itemNum(h, 'u1', 9999)).toBe(0); // 不能凭空获得不存在的物品
    h.db.close();
  });

  it('NaN / ±Infinity / 0 / 负数 price、qty 一律拒绝（现有护栏，应通过）', () => {
    const h = harness();
    give(h, 'u1', 1, 1000);
    give(h, 'u1', 12, 10);
    for (const bad of [Number.NaN, Infinity, -Infinity, 0, -1]) {
      expect(h.market.place('u1', 12, 'buy', bad, 1).ok, `price=${bad}`).toBe(false);
      expect(h.market.place('u1', 12, 'buy', 10, bad).ok, `qty=${bad}`).toBe(false);
    }
    expect(coins(h, 'u1')).toBe(1000);
    expect(itemNum(h, 'u1', 12)).toBe(10);
    h.db.close();
  });

  it('price*qty 溢出为 Infinity 时拒单，不产生 Infinity 预留', () => {
    const h = harness();
    give(h, 'u1', 1, 1000);
    const r = h.market.place('u1', 12, 'buy', 1e300, 1e10);
    expect(r.ok).toBe(false);
    expect(coins(h, 'u1')).toBe(1000);
    h.db.close();
  });

  it('卖出超过持有量 -> 拒单（不产生负库存）', () => {
    const h = harness();
    give(h, 'u1', 12, 2);
    expect(h.market.place('u1', 12, 'sell', 1000, 3).ok).toBe(false);
    expect(itemNum(h, 'u1', 12)).toBe(2);
    h.db.close();
  });
});

// ---------------------------------------------------------------- 手续费
describe('手续费舍入', () => {
  it.fails('成交额 4 金币时 10% 手续费被四舍五入成 0：卖方实收 100%（可拆单逃掉烧币）', () => {
    const h = harness();
    // 先吃光做市买盘，才能让别人把卖单挂在 2 这种低价位成为 maker
    const mv = h.market.marketView(12);
    const mmBid = mv.book.bids[0];
    give(h, 'u3', 12, mmBid.qty);
    expect(h.market.place('u3', 12, 'sell', mmBid.price, mmBid.qty).fills!.length).toBe(1);

    give(h, 'u1', 12, 5);
    const rs = h.market.place('u1', 12, 'sell', 2, 2); // 低价 makers，落簿
    expect(rs.resting).toBe(2);
    give(h, 'u2', 1, 100);
    const before = coins(h, 'u1');
    const rb = h.market.place('u2', 12, 'buy', 2, 2);
    expect(rb.fills!.length).toBe(1);
    const gross = 2 * 2;
    expect(gross * TRADE_FEE_RATE).toBeLessThan(1); // 前提：这个成交额确实不足 1 金币手续费
    expect(feeEvents(h)).toBe(1);                    // 期望：仍记一笔 trade.fee（哪怕 0）
    expect(coins(h, 'u1') - before).toBeLessThan(gross); // 期望：卖方实收必须 < 成交额
    h.db.close();
  });
});

// ---------------------------------------------------------------- 自成交
describe('自成交（wash trade）', () => {
  it.fails('同一 uid 的买卖单互相撮合，成交明细 maker===taker，并写入 market_fills', () => {
    const h = harness();
    give(h, 'u1', 1, 10000);
    give(h, 'u1', 12, 10);
    const px = h.market.basePrice(12); // 做市买盘 < px < 做市卖盘
    const rb = h.market.place('u1', 12, 'buy', px, 2);
    expect(rb.fills!.length).toBe(0);
    const before = coins(h, 'u1');
    const rs = h.market.place('u1', 12, 'sell', px, 2); // 自己吃自己的买单
    const selfRows = h.db.prepare('SELECT COUNT(*) AS n FROM market_fills WHERE maker = taker').get() as { n: number };
    expect({ fills: rs.fills!.length, selfRows: selfRows.n })
      .toEqual({ fills: 0, selfRows: 0 }); // 期望：不撮合、库里没有自成交记录污染行情
    void before;
    h.db.close();
  });
});

// ---------------------------------------------------------------- 幂等 / 守恒
describe('幂等与守恒', () => {
  it('重复撤单只退一次预留', () => {
    const h = harness();
    give(h, 'u1', 1, 20000);
    const px = h.market.basePrice(12);
    const r = h.market.place('u1', 12, 'buy', px, 10);
    expect(h.market.cancel('u1', 12, r.orderId!).ok).toBe(true);
    expect(coins(h, 'u1')).toBe(20000);
    expect(h.market.cancel('u1', 12, r.orderId!).ok).toBe(false); // 第二次必须失败
    expect(coins(h, 'u1')).toBe(20000);                            // 且不再退钱
    h.db.close();
  });

  it('部分成交后撤单只退剩余量（不双花）', () => {
    const h = harness();
    give(h, 'u1', 1, 20000);
    const px = h.market.basePrice(12);
    const rb = h.market.place('u1', 12, 'buy', px, 10); // 预留 10*px
    expect(rb.resting).toBe(10);
    give(h, 'u2', 12, 4);
    const rs = h.market.place('u2', 12, 'sell', px, 4); // 吃 u1 的买单 4 手
    expect(rs.fills!.length).toBe(1);
    expect(rs.fills![0].price).toBe(px); // 成交价取挂单方（u1）
    expect(itemNum(h, 'u1', 12)).toBe(4);
    expect(h.market.cancel('u1', 12, rb.orderId!).ok).toBe(true);
    // 净支出 = 已成交 4*px；预留 10*px 里剩下的 6*px 必须退回
    expect(coins(h, 'u1')).toBe(20000 - 4 * px);
    h.db.close();
  });

  it('与做市商成交是唯一允许的投放：玩家 +net，商人台账不动', () => {
    const h = harness();
    h.db.prepare("INSERT INTO merchants (id,name,home_scene,risk_appetite,cash,inventory,item_id,last_cycle,updated_at) VALUES (4,'屠夫',2,0.3,500,30,19,0,0)").run();
    give(h, 'u1', 12, 5);
    const mv = h.market.marketView(12);
    const mmBid = mv.book.bids[0];
    const s0 = coins(h, 'u1');
    const supply0 = moneySupplyOf(h.state, h.db);
    const r = h.market.place('u1', 12, 'sell', mmBid.price, 2);
    expect(r.fills!.length).toBe(1);
    expect(r.fills![0].maker).toBe('mm');
    const gross = 2 * mmBid.price;
    const fee = Math.round(gross * TRADE_FEE_RATE);
    expect(coins(h, 'u1') - s0).toBe(gross - fee);
    expect(moneySupplyOf(h.state, h.db) - supply0).toBe(gross - fee); // mm 不入账：净投放
    const m = h.db.prepare('SELECT cash FROM merchants WHERE id = 4').get() as { cash: number };
    expect(m.cash).toBe(500);
    h.db.close();
  });

  it.fails('熔断守卫不可达：knapAdd 失败才熔断，但 knapAdd 永不返回假值', () => {
    const map = new Map<string, unknown>();
    // service.ts:「if (!knapAdd(...)) anomaly = true」——只有 knapAdd 返回假值才可能成立
    expect(Boolean(knapAdd(map, 1, Number.NaN))).toBe(false);
    expect(Boolean(knapAdd(map, 1, -100))).toBe(false);
  });
});

// ---------------------------------------------------------------- doBuy
describe('NPC 商店 doBuy 入参', () => {
  it('count=NaN：钱包被写成 NaN（金币永久损坏）', () => {
    const h = harness();
    give(h, 'u1', 1, 1000);
    const r = doBuy(h.state, h.tables, 'u1', 18, Number.NaN, shopTable(h.tables));
    expect(r.ok).toBe(false);
    expect(Number.isFinite(coins(h, 'u1'))).toBe(true); // 期望：钱包仍是有限数
    h.db.close();
  });

  it('count 为负数：金币凭空增加、背包出现负库存', () => {
    const h = harness();
    give(h, 'u1', 1, 100);
    const r = doBuy(h.state, h.tables, 'u1', 18, -10, shopTable(h.tables));
    expect(r.ok).toBe(false);
    expect(coins(h, 'u1')).toBe(100);
    expect(itemNum(h, 'u1', 18)).toBe(0); // 不能出现 -10 件木材
    h.db.close();
  });

  it('count 非整数：半件物品 + 分数金币（现有实现允许）', () => {
    const h = harness();
    give(h, 'u1', 1, 1000);
    const before = coins(h, 'u1');
    const r = doBuy(h.state, h.tables, 'u1', 18, 1.5, shopTable(h.tables));
    expect(r.ok).toBe(false);
    expect({ coins: coins(h, 'u1'), wood: itemNum(h, 'u1', 18) }).toEqual({ coins: before, wood: 0 });
    h.db.close();
  });
});

// ---------------------------------------------------------------- doRecycle
describe('打铁炉回炉 doRecycle 入参', () => {
  it.fails('qty 非整数：产出分数金币', () => {
    const h = harness();
    give(h, 'u1', 18, 3);
    const r = doRecycle(h.state, h.tables, 'u1', 18, 1.5);
    expect(r.ok).toBe(false); // 1.5 根木材不是合法数量
    expect(coins(h, 'u1')).toBe(0);
    expect(itemNum(h, 'u1', 18)).toBe(3);
    h.db.close();
  });

  it('白名单外 / 0 / 负数 / NaN 一律拒绝且无副作用（应通过）', () => {
    const h = harness();
    give(h, 'u1', 18, 3);
    give(h, 'u1', 12, 2);
    for (const q of [0, -1, Number.NaN, Infinity]) {
      expect(doRecycle(h.state, h.tables, 'u1', 18, q).ok, `qty=${q}`).toBe(false);
    }
    expect(doRecycle(h.state, h.tables, 'u1', 12, 1).ok).toBe(false);
    expect(coins(h, 'u1')).toBe(0);
    expect(itemNum(h, 'u1', 18)).toBe(3);
    const one = doRecycle(h.state, h.tables, 'u1', 18, 1);
    expect(one.coins).toBe(Math.round(h.tables.basePriceOf(18) * RECYCLE_RATE));
    h.db.close();
  });
});

// ---------------------------------------------------------------- claims
describe('资源抢占过期语义', () => {
  it.fails('过期后自己重新认领返回 fresh=false -> 不落 claim.granted 事件（认领只活在内存里）', () => {
    const ws = mkWorld();
    const a = tryClaim(ws, 'u1', 'tree', 'tree@1', 100, 200);
    expect(a).toMatchObject({ ok: true, fresh: true });
    // 过期后：别人可以抢（同一函数里 delete 过期记录），说明 u1 已经不占有了
    const steal = tryClaim(ws, 'u2', 'tree', 'tree@1', 201, 400);
    expect(steal.ok).toBe(true);
    // 换成 u1 自己重新认领一笔（另一棵树，同语义）
    tryClaim(ws, 'u1', 'tree', 'tree@2', 100, 200);
    const again = tryClaim(ws, 'u1', 'tree', 'tree@2', 201, 400) as { ok: boolean; fresh: boolean };
    expect(again.fresh).toBe(true); // 期望：过期后的重新认领应视为新认领（要发事件/落盘）
    expect(holderOf(ws, 'tree', 'tree@2')).toBe('u1');
  });

  it('过期认领被他人接管后会从原主清单里消失（应通过）', () => {
    const ws = mkWorld();
    tryClaim(ws, 'u1', 'mine', 'mine@1', 100, 200);
    expect(claimsOf(ws, 'u1').length).toBe(1);
    tryClaim(ws, 'u2', 'mine', 'mine@1', 1000, 2000); // 过期后他人接管
    expect(holderOf(ws, 'mine', 'mine@1')).toBe('u2');
    expect(claimsOf(ws, 'u1').length).toBe(0);
  });
});

// ---------------------------------------------------------------- lease
describe('租约（公共田块）', () => {
  it.fails('他人 openLease 直接覆盖我的租约 -> 跨 uid 抢田，且我的照料立刻失效', () => {
    const ws = mkWorld();
    openLease(ws, 'plot@1', 'u1', 1000, 60_000);
    expect(leaseOf(ws, 'plot@1')!.owner).toBe('u1');
    openLease(ws, 'plot@1', 'u2', 2000, 60_000); // u2 直接开租
    expect(leaseOf(ws, 'plot@1')!.owner).toBe('u1'); // 期望：先到先得，u2 不能覆盖
    expect(care(ws, 'plot@1', 'u1', 2500, 60_000)).not.toBeNull(); // u1 仍应是持有者
  });

  it.fails('枯萎后照料会复活租约 -> regrowAt 到期也不释放（永久占田）', () => {
    const ws = mkWorld();
    openLease(ws, 'p1', 'u1', 0, 100);
    expect(tickLease(ws, 101)).toEqual(['p1']);         // 枯萎，regrowAt = 401
    const r = care(ws, 'p1', 'u1', 150, 100);           // 枯萎后照料
    expect(r).not.toBeNull();
    expect(leaseOf(ws, 'p1')!.withered).toBe(true);     // 期望：枯萎不可被照料直接抹掉
    expect(regrow(ws, 401)).toEqual(['p1']);            // 期望：再生点到了必须释放田块
  });

  it('照料延长达上限后不再无限续租（应通过）', () => {
    const ws = mkWorld();
    openLease(ws, 'p1', 'u1', 0, 100);
    for (let i = 0; i < 9; i++) care(ws, 'p1', 'u1', i * 10, 1000);
    expect(tickLease(ws, 5201)).toEqual(['p1']);
  });
});

// ---------------------------------------------------------------- economy
describe('通胀指数口径', () => {
  it.fails('各物品成交价都没变、只是当日成交的物品组合变了 -> 指数应为 1', () => {
    const h = harness();
    const now = Date.now();
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    // 昨天：只有木材 @6；今天：只有迷幻花 @520（两者各自价格都没变）
    h.db.prepare('INSERT INTO market_fills (item_id,price,qty,maker,taker,ts) VALUES (?,?,?,?,?,?)')
      .run(18, 6, 10, 'mm', 'u1', dayStart - 3_600_000);
    h.db.prepare('INSERT INTO market_fills (item_id,price,qty,maker,taker,ts) VALUES (?,?,?,?,?,?)')
      .run(35, 520, 1, 'u1', 'u2', now);
    const inf = computeInflation(h.app);
    expect(inf.todayMedian).toBe(520);
    expect(inf.weekMedian).toBe(6);
    expect(inf.index).toBe(1); // 期望：价格水平没变，指数不该被物品组合放大
    h.db.close();
  });

  it.fails('挂单预留的现金从货币总量里消失（通胀监控盲区）', () => {
    const h = harness();
    give(h, 'u1', 1, 20000);
    expect(moneySupplyOf(h.state, h.db)).toBe(20000);
    const px = h.market.basePrice(12);
    const r = h.market.place('u1', 12, 'buy', px, 10);
    expect(r.ok).toBe(true);
    // 钱没被烧掉，只是变成了簿上的买单：总量口径应仍然看得见
    expect(moneySupplyOf(h.state, h.db)).toBe(20000);
    h.db.close();
  });
});
