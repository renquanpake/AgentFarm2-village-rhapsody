// test/unit/ui-api-endpoints.test.ts —— UI 第二轮数据面（docs/UI-API-CONTRACT.md §1-§5）HTTP 形状与鉴权
//
// 被审计判定为 blocker 的那几条（农田无数据面 / 我的挂单不可见 / 节日计分不可见 / 体力不可见）
// 都靠这五个端点上桌。这里走**真实 HTTP 往返**（createHttpHandler + 随机端口），断言：
//  - 无 token -> 401 {ok:false,msg:'bad token'}（契约通用条，不是裸文本）；
//  - 带 token -> 顶层 {ok:true,...} 且字段与契约逐条对齐（客户端按此渲染，不能各说各话）。
import { describe, it, expect, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { App } from '../../src/app.ts';
import { createHttpHandler } from '../../src/gateway/http.ts';
import { WorldState, type StateOpts } from '../../src/persistence/state.ts';
import { openDb } from '../../src/persistence/db.ts';
import { EventLog } from '../../src/persistence/events.ts';
import { AccountStore } from '../../src/persistence/accounts.ts';
import { Tables } from '../../src/world/tables.ts';
import { MarketService } from '../../src/market/service.ts';
import { worldPlots, worldPlants } from '../../src/world/farm.ts';
import { ensureDayAnchor } from '../../src/world/calendar.ts';
import { recordFestivalScore } from '../../src/world/festival.ts';
import { gate } from '../../src/world/stamina.ts';

const DATA_DIR = path.dirname(fileURLToPath(new URL('../../../data/items.json', import.meta.url)));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

interface H {
  app: App; state: WorldState; market: MarketService; db: import('node:sqlite').DatabaseSync;
  log: EventLog; tables: Tables; base: string; close: () => Promise<void>;
}

function addAccount(accounts: AccountStore, uid: string, nick: string, token: string): void {
  accounts.accounts[nick] = { salt: 's', hash: 'h', uid, nick, token, createdAt: 0 };
}

async function harness(opts?: { growDayMs?: number }): Promise<H> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-uiapi-'));
  dirs.push(dir);
  const tables = new Tables(DATA_DIR);
  const stateOpts: StateOpts = {
    savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 14, spawns: null,
    growDayMs: opts?.growDayMs ?? 1000, init: false,
  };
  const state = new WorldState(stateOpts);
  const db = openDb(path.join(dir, 'events.db'));
  const log = new EventLog(db, { snapshotEvery: 0, getState: () => state, stateOpts });
  log.init();
  const accounts = new AccountStore(path.join(dir, 'accounts.json'));
  addAccount(accounts, 'u_alice', '郭一岩', 'tok-alice');
  addAccount(accounts, 'u_bob', '阿七', 'tok-bob');
  const app = { state, tables, db, log, accounts, dataDir: dir, clientRoot: dir } as unknown as App;
  const market = new MarketService(app);
  market.load();
  (app as unknown as { market: MarketService }).market = market;

  const server = http.createServer(createHttpHandler(app));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    app, state, market, db, log, tables, base,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); db.close(); }),
  };
}

/** GET 并解析 JSON（保持 HTTP 状态码，便于断言 4xx 与 ok 一致） */
async function get(base: string, p: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(base + p);
  const body = await r.json() as Record<string, unknown>;
  return { status: r.status, body };
}

const plant = (uId: number, x: number, y: number, owner: string, growDay: number) => ({
  uId, plantId: 1, x, y, hp: 10, farmType: 1, growDay, sownAt: 1000, owner,
});

describe('§1 GET /af/items', () => {
  it('无 token -> 401 {ok:false,msg:"bad token"}', async () => {
    const h = await harness();
    const r = await get(h.base, '/af/items');
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ ok: false, msg: 'bad token' });
    await h.close();
  });

  it('带 token -> 物品权威表（名称/类型/品质/售价/图标，且与 data/items.json 一致）', async () => {
    const h = await harness();
    const r = await get(h.base, '/af/items?token=tok-alice');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const items = r.body.items as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThan(100); // 真实物品表，不是空数组
    const wheat = items.find(i => i.id === 36)!;
    expect(wheat.name).toBe('小麦种子');
    expect(wheat.sellPrice).toBe(25);
    expect(typeof wheat.type).toBe('number');
    expect(typeof wheat.quality).toBe('number');
    expect(typeof wheat.icon).toBe('string');
    // 客户端此前那些错配 id 必须能在这里查对：28=小麦（不是猪肉）、19=杂鱼（不是鱼肉）
    expect(items.find(i => i.id === 28)!.name).toBe('小麦');
    await h.close();
  });
});

describe('§2 GET /af/farm', () => {
  it('无 token -> 401', async () => {
    const h = await harness();
    const r = await get(h.base, '/af/farm');
    expect(r.status).toBe(401);
    expect(r.body.ok).toBe(false);
    await h.close();
  });

  it('归属/成熟/我的地：owner 语义与 summary 服务端拼好', async () => {
    const h = await harness();
    worldPlots(h.state).push(
      { x: 10, y: 20, plantUID: 1, farmType: 1, owner: 'u_alice' },
      { x: 11, y: 20, plantUID: 2, farmType: 1, owner: 'u_bob' },
      { x: 12, y: 20, plantUID: 0, farmType: 1, owner: 'u_alice' }, // 空着的自家地
    );
    worldPlants(h.state).push(
      plant(1, 10, 20, 'u_alice', 2), // 我的，小麦 2 天熟 -> 已熟
      plant(2, 11, 20, 'u_bob', 0),   // 别人的，没熟
    );
    const r = await get(h.base, '/af/farm?token=tok-alice');
    expect(r.status).toBe(200);
    const body = r.body as {
      ok: boolean; me: string;
      plots: Array<Record<string, unknown>>;
      sprinklers: unknown[];
      summary: Record<string, number>;
    };
    expect(body.ok).toBe(true);
    expect(body.me).toBe('u_alice');
    expect(Array.isArray(body.sprinklers)).toBe(true);

    const mine = body.plots.find(p => p.x === 10 && p.y === 20)!;
    expect(mine.owner).toBe('u_alice');
    expect(mine.ownerNick).toBe('郭一岩');       // 昵称而不是裸 uid
    expect(mine.mine).toBe(true);
    expect(mine.cropId).toBe(36);               // 种子 id（契约示例口径）
    expect(mine.cropName).toBe('小麦');
    expect(mine.growDay).toBe(2);
    expect(mine.days).toBe(2);
    expect(mine.ripe).toBe(true);
    expect(mine.sownAt).toBe(1000);

    const other = body.plots.find(p => p.x === 11 && p.y === 20)!;
    expect(other.ownerNick).toBe('阿七');
    expect(other.mine).toBe(false);
    expect(other.ripe).toBe(false);

    const empty = body.plots.find(p => p.x === 12 && p.y === 20)!;
    expect(empty.cropId).toBeNull();            // 空地块给 null，不给 undefined
    expect(empty.ripe).toBe(false);

    expect(body.summary.minePlots).toBe(2);
    expect(body.summary.ripeMine).toBe(1);
    expect(body.summary.ripeOthers).toBe(0);    // 别人的那株没熟
    expect(body.summary.stealable).toBe(0);
    await h.close();
  });

  it('ripeOthers/stealable 只算「已成熟且非我」；被别人认领的地块不算可偷', async () => {
    const h = await harness();
    worldPlots(h.state).push({ x: 30, y: 30, plantUID: 3, farmType: 1, owner: 'u_bob' });
    worldPlants(h.state).push(
      plant(3, 30, 30, 'u_bob', 2),   // 熟 + 别人 + 被 bob 认领 -> 不可偷但计 ripeOthers
      plant(4, 31, 30, 'u_bob', 2),   // 熟 + 别人 + 无认领 -> 可偷
    );
    h.state.world.set('claimsData', { claims: { 'plot:plot@30,30': { kind: 'plot', ref: 'plot@30,30', owner: 'u_bob', since: 1, expiresAt: null } } });
    const r = await get(h.base, '/af/farm?token=tok-alice');
    const summary = (r.body as { summary: Record<string, number> }).summary;
    expect(summary.ripeOthers).toBe(2);
    expect(summary.stealable).toBe(1);
    await h.close();
  });

  it('超过 500 条按 sownAt 倒序截断并置 truncated', async () => {
    const h = await harness();
    const plots: Array<{ x: number; y: number; plantUID: number; farmType: number; owner: string }> = [];
    const plants: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 505; i++) {
      plots.push({ x: i % 100, y: Math.floor(i / 100), plantUID: 1000 + i, farmType: 1, owner: 'u_alice' });
      plants.push({ uId: 1000 + i, plantId: 1, x: i % 100, y: Math.floor(i / 100), hp: 10, farmType: 1, growDay: 0, sownAt: 1000 + i, owner: 'u_alice' });
    }
    worldPlots(h.state).push(...plots);
    worldPlants(h.state).push(...(plants as never[]));
    const r = await get(h.base, '/af/farm?token=tok-alice');
    const body = r.body as { plots: Array<{ sownAt: number }>; truncated?: boolean };
    expect(body.plots.length).toBe(500);
    expect(body.truncated).toBe(true);
    expect(body.plots[0].sownAt).toBe(1000 + 504); // 最新播的在前
    await h.close();
  });
});

describe('§3 GET /af/market/mine', () => {
  it('无 token -> 401', async () => {
    const h = await harness();
    const r = await get(h.base, '/af/market/mine');
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ ok: false, msg: 'bad token' });
    await h.close();
  });

  it('只含自己的活单（不含 mm 做市单），形状含 filled/remain/feeRate', async () => {
    const h = await harness();
    // 备货：alice 卖 10 个物品 12；bob 买
    const pm = (uid: string) => {
      if (!h.state.playersDb.has(uid)) h.state.playersDb.set(uid, new Map());
      return h.state.playersDb.get(uid)!;
    };
    pm('u_alice').set('knapData', { props: [{ id: 12, num: 50 }] });
    pm('u_bob').set('knapData', { props: [{ id: 1, num: 100000 }] });
    const ask = h.market.marketView(12).book.asks[0].price; // mm 做市卖一
    h.market.marketView(19);                                  // 再给别的物品造一本纯 mm 簿
    const sell = h.market.place('u_alice', 12, 'sell', ask + 5, 10);
    expect(sell.ok).toBe(true);
    expect(sell.resting).toBe(10);
    const buy = h.market.place('u_bob', 12, 'buy', ask, 3); // 吃 mm 的卖盘，不碰 alice 的单
    expect(buy.ok).toBe(true);

    const r = await get(h.base, '/af/market/mine?token=tok-alice');
    expect(r.status).toBe(200);
    const body = r.body as { ok: boolean; orders: Array<Record<string, unknown>>; feeRate: number };
    expect(body.ok).toBe(true);
    expect(body.feeRate).toBeCloseTo(0.1, 6);
    expect(body.orders.length).toBe(1);
    const o = body.orders[0];
    expect(o.item).toBe(12);
    expect(o.itemName).toBe('野猪腿');
    expect(o.side).toBe('sell');
    expect(o.price).toBe(ask + 5);
    expect(o.remain).toBe(10);
    expect(o.filled).toBe(0);
    expect(o.qty).toBe(10);
    expect(typeof o.id).toBe('number');
    expect(typeof o.ts).toBe('number');
    // 不含 mm 的做市单：item 19 那本簿的 mm 双边单（owner='mm'）不应出现
    expect(body.orders.every(x => x.item === 12)).toBe(true);

    // bob 视角：他的买单已经全成交（吃 mm 卖盘），所以没有活单
    const rb = await get(h.base, '/af/market/mine?token=tok-bob');
    expect((rb.body as { orders: unknown[] }).orders.length).toBe(0);
    await h.close();
  });

  it('item 参数非正整数 -> 400', async () => {
    const h = await harness();
    const r = await get(h.base, '/af/market/mine?token=tok-alice&item=abc');
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    await h.close();
  });
});

describe('§4 GET /af/festival', () => {
  it('无 token -> 401', async () => {
    const h = await harness();
    const r = await get(h.base, '/af/festival');
    expect(r.status).toBe(401);
    await h.close();
  });

  it('非节日日 -> today:null；无结算历史 -> lastResult:null', async () => {
    const h = await harness({ growDayMs: 1e12 }); // 锚点 0 + 极长游戏日 -> 恒为 day 0（非节日）
    ensureDayAnchor(h.state, 0);
    const r = await get(h.base, '/af/festival?token=tok-alice');
    expect(r.status).toBe(200);
    const body = r.body as { ok: boolean; today: unknown; lastResult: unknown };
    expect(body.ok).toBe(true);
    expect(body.today).toBeNull();
    expect(body.lastResult).toBeNull();
    await h.close();
  });

  it('节日日 -> 进行中排名（同分按 uid 稳定排序 + mine 标记 + endsAt）', async () => {
    const h = await harness({ growDayMs: 1000 });
    ensureDayAnchor(h.state, 0);
    const now = 9 * 1000 + 100; // day 9 = 春花会
    recordFestivalScore(h.app, 'u_alice', 42, 'decor', now);
    recordFestivalScore(h.app, 'u_bob', 24, 'decor', now);
    recordFestivalScore(h.app, 'u_zed', 24, 'decor', now);
    const { festivalView } = await import('../../src/gateway/ui-api.ts');
    const v = festivalView(h.app, 'u_alice', now) as {
      today: {
        id: string; name: string; day: number; endsAt: number; rule: string;
        score: Array<{ uid: string; nick: string; score: number; rank: number; mine: boolean }>;
        myRank: number; myScore: number;
      };
    };
    expect(v.today.name).toBe('春花会');
    expect(v.today.id).toBe('spring-flower');
    expect(v.today.day).toBe(9);
    expect(v.today.endsAt).toBe(10000);           // 锚点 0 + (9+1) 个游戏日
    expect(v.today.rule).toContain('庭院');
    expect(v.today.score.map(s => s.score)).toEqual([42, 24, 24]);
    expect(v.today.score[0].nick).toBe('郭一岩');
    expect(v.today.score[0].mine).toBe(true);
    expect(v.today.score[1].rank).toBe(2);
    // 同分 24：u_bob < u_zed（uid 字典序稳定）
    expect(v.today.score[1].uid).toBe('u_bob');
    expect(v.today.score[2].uid).toBe('u_zed');
    expect(v.today.myRank).toBe(1);
    expect(v.today.myScore).toBe(42);
    h.db.close();
  });

  it('lastResult 取最近一次 festival.result 事件（冠军/亚军/我的名次与奖金）', async () => {
    const h = await harness({ growDayMs: 1000 });
    ensureDayAnchor(h.state, 0);
    h.log.append('festival.result', 'u_bob', {
      festival: '夏钓赛', winner: 'u_bob', score: 30, prize: 800,
      top: [{ uid: 'u_bob', score: 30 }, { uid: 'u_amy', score: 24 }, { uid: 'u_alice', score: 10 }],
    });
    const { festivalView } = await import('../../src/gateway/ui-api.ts');
    const v = festivalView(h.app, 'u_alice', 1000) as {
      lastResult: {
        name: string; champion: { nick: string; score: number };
        runnerUp: { nick: string; score: number } | null; myPlace: number | null; myPrize: number;
      };
    };
    expect(v.lastResult.name).toBe('夏钓赛');
    expect(v.lastResult.champion.nick).toBe('阿七');
    expect(v.lastResult.champion.score).toBe(30);
    expect(v.lastResult.runnerUp!.nick).toBe('u_amy');   // 账号表查不到 -> uid 前 6 位
    expect(v.lastResult.myPlace).toBe(3);
    expect(v.lastResult.myPrize).toBe(0);
    h.db.close();
  });
});

describe('§5 GET /af/stamina', () => {
  it('无 token -> 401', async () => {
    const h = await harness();
    const r = await get(h.base, '/af/stamina');
    expect(r.status).toBe(401);
    await h.close();
  });

  it('冷却中 ready=false 且 readyAt=上次动作+cd；未用过 ready=true', async () => {
    const h = await harness();
    const now = Date.now();
    expect(gate(h.state, 'u_alice', 'fish', 60_000, now).ok).toBe(true);
    const r = await get(h.base, '/af/stamina?token=tok-alice');
    expect(r.status).toBe(200);
    const body = r.body as { ok: boolean; fish: { cdMs: number; readyAt: number; ready: boolean }; mine: { cdMs: number; readyAt: number; ready: boolean } };
    expect(body.ok).toBe(true);
    expect(body.fish.cdMs).toBe(60_000);
    expect(body.fish.ready).toBe(false);
    expect(body.fish.readyAt).toBe(now + 60_000);
    expect(body.mine.cdMs).toBe(90_000);
    expect(body.mine.ready).toBe(true);
    expect(body.mine.readyAt).toBe(0);
    await h.close();
  });
});
