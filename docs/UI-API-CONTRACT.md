# UI 第二轮修复 · 前后端接口契约（2026-12-16）

> 六个并行子 agent 的共享约定。**服务端按此实现，客户端按此调用**；任一方要改形状，先改本文件。

## 通用

- HTTP 一律 `GET`（除已存在的 POST），鉴权沿用 `?token=<af_token>`；失效返 `401 {ok:false,msg:'bad token'}`。
- 所有响应顶层 `{ ok: true, ... }`；失败 `{ ok:false, msg:string }`，HTTP 状态码 4xx/5xx 与 ok 保持一致。
- 客户端对任何新端点必须**优雅降级**：404/401/网络失败 → 面板显示「此功能需要更新的服务端」并隐藏入口，不许白屏或永久「加载中…」。
- 数值单位：金币整数；时间戳毫秒；天数游戏日。

## 1. `GET /af/items`

物品权威表（客户端禁止再硬编码 id→名称）。

```json
{ "ok": true, "items": [ { "id": 36, "name": "小麦种子", "type": 2, "quality": 1,
  "sellPrice": 25, "icon": "zjm_xmzz" } ] }
```

数据源 `data/items.json`（启动时读一次并缓存）。`type`/`sellPrice` 缺失按 0。

## 2. `GET /af/farm?token=`

农田视图（含 owner 语义，服务端拼装，客户端不再猜）。

```json
{ "ok": true, "me": "u_xxx",
  "plots": [ { "x": 12, "y": 30, "owner": "u_xxx", "ownerNick": "郭一岩",
               "cropId": 36, "cropName": "小麦", "sownAt": 1734000000000,
               "growDay": 2, "days": 4, "ripe": false, "watered": true,
               "mine": true } ],
  "sprinklers": [ { "x": 12, "y": 30, "owner": "u_xxx", "range": 3 } ],
  "summary": { "minePlots": 6, "ripeMine": 2, "ripeOthers": 3, "stealable": 3 } }
```

- 上限 500 条，超出按 `sownAt` 倒序截断并置 `truncated:true`。
- `ripeOthers`/`stealable` 只统计**已成熟且非我**的植株（对应「偷菜允许」口径：单次最多 5 株，由服务端 act harvest 判定，本接口仅提示）。

## 3. `GET /af/market/mine?token=&item=<可选>`

玩家自己的挂单（对应 shift+点击/面板「我的挂单」）。

```json
{ "ok": true, "orders": [ { "id": 8123, "item": 36, "itemName": "小麦种子",
  "side": "buy", "price": 30, "qty": 50, "filled": 20, "remain": 30,
  "ts": 1734000000000 } ], "feeRate": 0.1 }
```

- `orders` 只含 `owner === uid` 的 `openOrders()`，按 `ts` 倒序，上限 200。
- 不含 `mm` / `npc:*` 的做市单。

## 4. `GET /af/festival?token=`

节日赛事（进行中计分 + 排名 + 最近结算）。

```json
{ "ok": true, "today": { "id": "spring-flower", "name": "春花会",
    "day": 12, "endsAt": 1734099999000, "rule": "采花计分，每朵 1 分",
    "score": [ { "uid": "u_x", "nick": "郭一岩", "score": 42, "rank": 1, "mine": true } ],
    "myRank": 1, "myScore": 42 },
  "lastResult": { "day": 11, "name": "夏钓赛",
    "champion": { "nick": "阿七", "score": 30 }, "runnerUp": { "nick": "小满", "score": 24 },
    "myPlace": 3, "myPrize": 0 } }
```

- 今日无节日 → `today: null`；无历史结算 → `lastResult: null`。
- `score` 按分数倒序，同分按 uid 稳定排序，上限 20；`mine` 标记本人。

## 5. `GET /af/stamina?token=`

```json
{ "ok": true, "fish": { "cdMs": 60000, "readyAt": 1734000060000, "ready": false },
  "mine": { "cdMs": 90000, "readyAt": 0, "ready": true } }
```

## 6. WebSocket `act trade` 兜底（资损级）

现状 `ws.ts:1404` 把非法 `side` 静默当 `buy`、`qty` 静默纠成 1。改为：

- `side` 必须 `buy|sell`，否则 `{ok:false,msg:'side 必须是 buy 或 sell'}`，**不成交**；
- `qty` 必须正整数，`0/-5/NaN/1.5` 一律 `{ok:false,msg:'qty 需为正整数'}`；
- `price` 必须正整数，否则 `{ok:false,msg:'price 需为正整数'}`；
- `item` 必须是已知物品 id，否则 `{ok:false,msg:'没有这个物品'}`；
- 成交回执带逐笔 `fills: [{price,qty,taker,maker}]`（保留原 `fills` 计数的兼容字段 `fillCount`）。

## 7. 事件可见性

- `act plant`、`act mine` 补 `publish(...)`（与 till/water/harvest/chop/fish 对齐）。
- 播种被服务端丢弃（落在别人地里）时，**必须给发送者本人**回执：`{t:'act_result', action:'plant', ok:false, msg:'这块地是 <昵称> 的，不能替他种'}`，并单独 `sendTo` 本人（不要只靠 `if (k !== uid)` 的 save_broadcast 排除自己）。
