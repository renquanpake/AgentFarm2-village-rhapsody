// gateway/trade-guard.ts —— `act trade` 下单入参兜底（docs/UI-API-CONTRACT.md §6，资损级）
//
// 事故模型：旧实现是
//   const side = msg.side === 'sell' ? 'sell' : 'buy';      // 任何非法 side 静默变 buy
//   const qty  = Math.max(1, Number(msg.qty || 1));        // 0 / -5 / NaN 静默变 1
// 于是 `{side:'SELL'}` 会被当成**买**、`{qty:0}` 会被当成**买 1 手**，两者都会真实成交并
// 动到金币/物品（买=扣现金预留、卖=扣库存）。玩家或 Agent 拿到的是一句「已挂单 1 手」，
// 根本看不出自己的参数被改写成了什么。qty 半件/负价更是直接进了撮合。
//
// 现在改成**显式拒绝**：每个字段独立校验，任一不过就返回中文原因且**不成交**。
// 校验顺序按契约（side -> qty -> price -> item），第一个错的原因即为回执原因，
// 这样"{side:'x', qty:0}" 报的是 side 而不是 qty（一次只报一个，免得玩家改一处再来一次）。
import type { Fill, Side } from '../market/orderbook.ts';

export interface TradePlaceInput {
  item: number;
  side: Side;
  price: number;
  qty: number;
}

export type TradePlaceValidation =
  | ({ ok: true } & TradePlaceInput)
  | { ok: false; msg: string };

/** 正整数判定：0 / -5 / NaN / Infinity / 1.5 / '3abc' 一律不算（金币与物品都不可分） */
function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0;
}

/**
 * `act trade op=place` 入参校验。
 *
 * @param msg          Agent 发来的原始消息
 * @param knownItems   权威物品表（`app.tables.items`）。空表（单测/headless 未加载）时跳过
 *                     物品存在性判定 —— 与 MarketService.place 的口径保持一致。
 */
export function validateTradePlace(
  msg: Record<string, unknown>,
  knownItems: ReadonlyArray<{ id: number }> = [],
): TradePlaceValidation {
  const sideRaw = msg.side;
  if (sideRaw !== 'buy' && sideRaw !== 'sell') return { ok: false, msg: 'side 必须是 buy 或 sell' };
  const side = sideRaw as Side;

  // 不做 `|| 1` 之类兜底：缺省即 NaN -> 拒绝。挂单数量由调用方显式给。
  const qty = Number(msg.qty);
  if (!isPosInt(qty)) return { ok: false, msg: 'qty 需为正整数' };

  const price = Number(msg.price);
  if (!isPosInt(price)) return { ok: false, msg: 'price 需为正整数' };

  // itemId 优先，回落 item；用 ?? 而不是 ||（id=0 不该被当成"没给"）
  const itemRaw = msg.itemId ?? msg.item;
  const item = Number(itemRaw);
  if (!Number.isFinite(item) || !Number.isInteger(item)) return { ok: false, msg: '没有这个物品' };
  if (knownItems.length && !knownItems.some(x => x.id === item)) return { ok: false, msg: '没有这个物品' };

  return { ok: true, item, side, price, qty };
}

/** MarketService.place 的形状子集（只取回执需要的字段，便于单测注入） */
export interface PlaceLike {
  ok: boolean;
  msg?: string;
  orderId?: number;
  resting?: number;
  fills?: Fill[];
}

/**
 * 下单回执（契约 §6 末条）。
 *
 * `fills` 是**逐笔数组**（price/qty/taker/maker），不再是原来的笔数 —— 旧写法
 * `fills: pr.fills?.length` 把整份成交明细压成一个数字，Agent 连「我这 50 手挂买
 * 结果 30 手成交、均价多少」都答不出来。原计数字段保留为 `fillCount`，老客户端不受影响。
 */
export function tradeReceipt(pr: PlaceLike, side: Side): Record<string, unknown> {
  if (!pr.ok) return { ok: false, msg: pr.msg || '挂单失败' };
  const fills = (pr.fills ?? []).map(f => ({ price: f.price, qty: f.qty, taker: f.taker, maker: f.maker }));
  const resting = pr.resting ?? 0;
  const sideCn = side === 'buy' ? '买入' : '卖出';
  return {
    ok: true,
    side,
    orderId: pr.orderId,
    resting: pr.resting,
    fills,
    fillCount: fills.length,
    msg: fills.length
      ? `${sideCn}成交 ${fills.length} 笔（价取挂单方）${resting ? `，余 ${resting} 挂簿` : ''}`
      : `已挂单 ${resting} 手（订单号 ${pr.orderId}）`,
  };
}
