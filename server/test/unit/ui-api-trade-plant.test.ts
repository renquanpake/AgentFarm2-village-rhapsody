// test/unit/ui-api-trade-plant.test.ts —— 资损兜底（契约 §6）与播种回执（契约 §7）
//
// 两条都是「玩家看不见的静默改写」类问题：
//  §6 `act trade` 把非法 side 当 buy、把 0/-5/NaN 的 qty 纠成 1，然后**真实成交**；
//  §7 菜地 save 被归属规则丢弃后只回广播给别的玩家（`if (k !== uid)`），播种者本人
//     永远不知道自己的苗没进世界，客户端画面上那株作物还在长。
//
// 这里覆盖：四个字段的逐项拒绝 + 回执逐笔 fills（保留 fillCount）+ 合并明细 droppedSow +
// ws.ts 的接线（源码级断言：该分支必须真的给发送者发 act_result）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { validateTradePlace, tradeReceipt, type PlaceLike } from '../../src/gateway/trade-guard.ts';
import { mergePlantDataSave, guardSaveKey, DEFAULT_LIMITS } from '../../src/world/save-guard.ts';
import type { Fill } from '../../src/market/orderbook.ts';

const KNOWN = [{ id: 12 }, { id: 36 }, { id: 1 }];

describe('§6 trade place：非法入参显式拒绝（不成交）', () => {
  it('side 缺失/大小写不对/未知值一律拒绝，绝不默认 buy', () => {
    for (const side of [undefined, '', 'BUY', 'Sell', 'hold', 1, null]) {
      const r = validateTradePlace({ item: 12, side, price: 10, qty: 2 }, KNOWN);
      expect(r.ok, `side=${String(side)} 必须被拒`).toBe(false);
      expect((r as { msg: string }).msg).toBe('side 必须是 buy 或 sell');
    }
  });

  it('qty 为 0/-5/NaN/1.5/缺失/字符串一律拒绝（旧实现静默纠成 1 并成交）', () => {
    for (const qty of [0, -5, Number.NaN, 1.5, undefined, '2x', Number.POSITIVE_INFINITY]) {
      const r = validateTradePlace({ item: 12, side: 'buy', price: 10, qty }, KNOWN);
      expect(r.ok, `qty=${String(qty)} 必须被拒`).toBe(false);
      expect((r as { msg: string }).msg).toBe('qty 需为正整数');
    }
  });

  it('price 为 0/负数/小数/缺失一律拒绝', () => {
    for (const price of [0, -1, 10.5, undefined, Number.NaN]) {
      const r = validateTradePlace({ item: 12, side: 'sell', price, qty: 3 }, KNOWN);
      expect(r.ok, `price=${String(price)} 必须被拒`).toBe(false);
      expect((r as { msg: string }).msg).toBe('price 需为正整数');
    }
  });

  it('未知物品 id 拒绝；itemId 优先于 item；已知物品放行', () => {
    const bad = validateTradePlace({ item: 9999, side: 'buy', price: 10, qty: 1 }, KNOWN);
    expect(bad.ok).toBe(false);
    expect((bad as { msg: string }).msg).toBe('没有这个物品');
    const nan = validateTradePlace({ side: 'buy', price: 10, qty: 1 }, KNOWN);
    expect(nan.ok).toBe(false);
    expect((nan as { msg: string }).msg).toBe('没有这个物品');
    // itemId 优先（旧代码用 `msg.itemId || msg.item`，itemId=0 会被回落，这里显式区分）
    const pref = validateTradePlace({ itemId: 36, item: 12, side: 'buy', price: 10, qty: 1 }, KNOWN);
    expect(pref.ok).toBe(true);
    expect((pref as { item: number }).item).toBe(36);
    // 空物品表（headless/单测未加载 data/items.json）跳过存在性判定，与 MarketService.place 同口径
    const noTable = validateTradePlace({ item: 9999, side: 'buy', price: 10, qty: 1 }, []);
    expect(noTable.ok).toBe(true);
  });

  it('合法入参原样返回（不四舍五入、不夹取）', () => {
    const r = validateTradePlace({ item: 12, side: 'sell', price: 30, qty: 50 }, KNOWN);
    expect(r).toEqual({ ok: true, item: 12, side: 'sell', price: 30, qty: 50 });
  });
});

describe('§6 成交回执：逐笔 fills + fillCount 兼容字段', () => {
  const fill = (price: number, qty: number, maker: string, taker: string): Fill => ({
    taker, maker, item: 12, price, qty, makerOrder: 1, takerOrder: 2, ts: 0,
  });

  it('有成交时 fills 是逐笔数组（price/qty/taker/maker），fillCount 仍给笔数', () => {
    const pr: PlaceLike = {
      ok: true, orderId: 8123, resting: 20,
      fills: [fill(30, 30, 'mm', 'u_bob'), fill(31, 5, 'u_amy', 'u_bob')],
    };
    const r = tradeReceipt(pr, 'buy') as {
      ok: boolean; fills: Array<Record<string, unknown>>; fillCount: number; resting: number; msg: string;
    };
    expect(r.ok).toBe(true);
    expect(Array.isArray(r.fills)).toBe(true);
    expect(r.fills.length).toBe(2);
    expect(r.fills[0]).toEqual({ price: 30, qty: 30, taker: 'u_bob', maker: 'mm' });
    expect(r.fills[1].price).toBe(31);
    expect(r.fillCount).toBe(2);
    expect(r.resting).toBe(20);
    expect(r.msg).toContain('成交 2 笔');
  });

  it('零成交时 fills 为空数组、fillCount=0，msg 说明已挂单', () => {
    const r = tradeReceipt({ ok: true, orderId: 7, resting: 50, fills: [] }, 'sell') as {
      fills: unknown[]; fillCount: number; msg: string;
    };
    expect(r.fills).toEqual([]);
    expect(r.fillCount).toBe(0);
    expect(r.msg).toContain('已挂单 50 手');
  });

  it('撮合失败原样透出原因，绝不伪装成功', () => {
    const r = tradeReceipt({ ok: false, msg: '金币不足（需 300，先挂单时预留）' }, 'buy');
    expect(r).toEqual({ ok: false, msg: '金币不足（需 300，先挂单时预留）' });
  });
});

// ---------- §7 播种被丢弃：明细 + 发送者回执 ----------

const doc = (...scenes: Array<{ sceneType: number; plants: unknown[] }>) => ({ datas: scenes });
const sowPlant = (uId: number, x: number, y: number) => ({
  uId, plantId: 1, x, y, hp: 10, farmType: 1, growDay: 0, sownAt: 5000,
});

describe('§7 播种落在别人地里：合并明细与回执依据', () => {
  it('别人犁过的地 -> 新植株被丢弃，且 droppedSow 给出格坐标与地块主人', () => {
    const cur = doc({ sceneType: 2, plants: [] });
    const inc = doc({ sceneType: 2, plants: [sowPlant(101, 12, 30)] });
    const { stats } = mergePlantDataSave(cur, inc, 'u_bob', { plotOwnerOf: () => 'u_alice' });
    expect(stats.dropped).toBe(1);           // 原有计数语义不变
    expect(stats.accepted).toBe(0);
    expect(stats.droppedSow).toEqual([{ gx: 12, gy: 30, owner: 'u_alice' }]);
  });

  it('自己的地 / 无主地 -> 正常接收，droppedSow 为空', () => {
    const cur = doc({ sceneType: 2, plants: [] });
    const own = mergePlantDataSave(cur, doc({ sceneType: 2, plants: [sowPlant(1, 1, 1)] }), 'u_bob', { plotOwnerOf: () => 'u_bob' });
    expect(own.stats.accepted).toBe(1);
    expect(own.stats.droppedSow).toEqual([]);
    const free = mergePlantDataSave(cur, doc({ sceneType: 2, plants: [sowPlant(2, 2, 2)] }), 'u_bob', { plotOwnerOf: () => null });
    expect(free.stats.accepted).toBe(1);
    expect(free.stats.droppedSow).toEqual([]);
  });

  it('save-guard 把明细透传到 verdict.plantDroppedSow（ws.ts 据此回执本人）', () => {
    const cur = doc({ sceneType: 2, plants: [] });
    const inc = doc({ sceneType: 2, plants: [sowPlant(1001, 40, 41), sowPlant(1002, 40, 42)] });
    const v = guardSaveKey(
      'plantData', 'world', inc, cur, DEFAULT_LIMITS, {}, 'u_bob',
      { plotOwnerOf: (_gx, gy) => (gy === 41 ? 'u_alice' : 'u_carol'), cropDaysOf: () => 2 },
    );
    expect(v.allow).toBe(true);             // 合并策略本身仍是「放行合并」，不是整键拒写
    expect(v.plantDroppedSow).toEqual([
      { gx: 40, gy: 41, owner: 'u_alice' },
      { gx: 40, gy: 42, owner: 'u_carol' },
    ]);
  });
});

describe('§7 ws.ts + act-service.ts 接线（源码级：防止只改数据层、忘了回执出口）', () => {
  // P0-2b：农事五动作执行体（含 publish/拒绝回执文案）迁至 act-service.ts，save 分支仍在 ws.ts
  const src = fs.readFileSync(path.resolve(process.cwd(), 'src/gateway/ws.ts'), 'utf8')
    + fs.readFileSync(path.resolve(process.cwd(), 'src/world/act-service.ts'), 'utf8');

  it('save 分支给发送者本人发 act_result/plant 拒绝回执', () => {
    expect(src).toContain("t: 'act_result', action: 'plant', ok: false");
    expect(src).toContain('verdict.plantDroppedSow');
    expect(src).toContain('不能替他种');
    // 回执用的是昵称解析，不是裸 uid
    expect(src).toContain('nickOf(app, d.owner)');
  });

  it('act plant / act mine 补了 publish（此前是农业链路里唯一没有事件的两个写操作）', () => {
    expect(src).toContain("publish('正在播种' + crop.name)");
    expect(src).toContain("publish('正在挖矿')");
  });

  it('trade place 走统一校验与回执，不再有静默兜底写法', () => {
    expect(src).toContain('validateTradePlace(msg as Record<string, unknown>, app.tables.items)');
    expect(src).toContain('tradeReceipt(pr, v.side)');
    expect(src.includes("msg.side === 'sell' ? 'sell' : 'buy'")).toBe(false);
    expect(src.includes('Math.max(1, Number(msg.qty || 1))')).toBe(false);
  });
});
