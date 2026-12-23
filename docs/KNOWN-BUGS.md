# 已知缺陷台账（KNOWN-BUGS）

> 建立于 2026-12-16。来源：对 7 个高风险区做了一次系统化边界审计，把「预想会出问题」的
> 行为全部写成可执行测试。**缺陷不是记在文档里靠人记，而是被测试钉住**。

## 怎么用这份台账

`server/test/unit/edge-*.test.ts` 里有 66 条用例写成 `it.fails(...)`：

- `npx vitest run` 时它们**预期失败**，所以套件整体保持绿；
- 一旦有人真的把某个缺陷修好，那条例用会变成 **unexpected pass**，CI 变红 ——
  逼你回来把 `it.fails` 改成 `it` 并断言修复后的正确行为。
- 换句话说：**这些缺陷不会再悄悄复发，也不会被遗忘。**

修完一条的正确动作：
1. 改 `src/`，让用例断言成立；
2. 把该用例的 `it.fails(` 改成 `it(`，标题去掉「BUG」字样；
3. 在本文件「已修复」区加一行。

## 统计

| 区 | 测试文件 | 已修复 | 仍钉住 |
|---|---|---|---|
| 鉴权与沙箱 | `edge-auth.test.ts` | 8 | 0 |
| 协议与输入校验 | `edge-protocol.test.ts` | 0 | 0 |
| 经济与市场 | `edge-market.test.ts` | 10 | 9 |
| 存档与持久化 | `edge-persistence.test.ts` | 19 | 0 |
| 时间/日程/农业 | `edge-timefarm.test.ts` | 3 | 13 |
| 导航与碰撞 | `edge-navigation.test.ts` | 0 | 13 |
| 认知与 LLM | `edge-cognition.test.ts` | 15 | 0 |
| **合计** | 9 个测试文件 / 244 条用例 | **55** | **35** |

---

## 已修复（55 条用例 + 第八批实测暴露 3 条代码缺陷）

### 第一批：网关鉴权与输入（`src/gateway/http.ts`）

1. **静态服务路径穿越**（高危）：`filePath.startsWith(clientRoot)` 是纯字符串前缀判断，
   没有目录分隔符边界，`/%2e%2e/public-secret/x` 能读 clientRoot 的**同前缀兄弟目录**。
   → 改为 `path.resolve` 后按 `root + path.sep` 判定，且只放行普通文件。
2. **畸形百分号编码挂起连接**：`decodeURIComponent` 抛 `URIError` 无人接，async handler
   抛出后 `res` 永不响应，连接挂到超时（生产被 watchdog 吞成 unhandledRejection）。
   → 加 try/catch → 400。
3. **管理后台认 agentToken**（高危）：`adminOk` 接受 `host.agentToken`，等于把「发给外部
   Agent 进程/URL 的凭证」升格为管理员凭证。→ 抽出 `hostTokenOk()`，只认
   `AF_ADMIN_TOKEN` 或首个注册账号的**玩家会话 token**。
4. **任意玩家可覆写全房间 LLM provider**：`PROVIDER_FILE` 是全房间唯一模型配置，此前任何
   登录玩家都能改，等于把全服 Agent 的大脑指向任意端点或直接掐断托管。→ 房主专属。
5. **任意玩家可切存档位**：`/af/switch-slot` 会 persist + 踢掉全部在线玩家，此前只校验
   token 有效性。→ 房主专属。
6. **切换存档位接受分数槽位**：只判区间不判整数，`1.5` 会拼出 `slot1.5` 目录并让全服进空档。
   → `Number.isInteger`。
7. **改存档位名无房主校验 + slot 非整数**：同上。→ 房主专属 + 整数校验。
8. **dev 端点默认开启**（高危）：仅当 `AF_DEV_ENDPOINTS === '0'` 才关，意味着任何正常部署
   都带着「任意玩家无限铸币」接口，且绕过 save-guard 的单次 500 金币护栏。
   → 改为默认关闭（需显式 `=1`），并补金额有限性/正负校验。
9. **房间码只校验长度不校验数字**：文案写「6位数字」但 `'abcdef'` 能进查码阶段。→ `/^\d{6}$/`。

### 第二批：经济与市场（`src/market/`）

10. **撤单不校验 owner**（高危）：按 `orderId` 直接撤单并退还预留，任何人拿到别人的 orderId
    就能把对方预留的现金/物品提进自己钱包。→ 先查 owner 再撤。
11. **做市冷启动双边同价自成交**（高危）：`bid=round(base*0.95)`、`ask=round(base*1.05)`，
    `base∈[1..9]` 时相等 → 冷启动第一笔就 mm↔mm 自成交，吃光双边流动性并留下幽灵成交，
    木材(18)/牧草(16)/绒毛草(15) 出生即空簿且永不再补挂。
    → `if (ask <= bid) ask = bid + 1`（`shadow.ts:80` 的镜像实现早就有这行）。
12. **`doBuy` 数量无正整数校验**（高危）：`Math.max(1, NaN)` 仍是 `NaN` → `total=NaN`、
    `coins < NaN` 为 false → 金币被写成 `NaN` 并传染货币总量/通胀报告；负数则凭空生钱。
    → 函数内校验正整数。
13. **`place` 接受非整数 price/qty**：`10.5` 扣出分数余额、`0.5` 手发出半件货。→ 正整数。
14. **`place` 不查物品表**：`place(item:9999)` 能成交并凭空多出 9999 号物品。
    → 存在性校验（物品表为空时不判，兼容单测/headless 的空 `Tables`）。

### 第三批：存档桶与农业（`src/persistence/`, `src/world/`）

15. **客户端可写服务端专属世界桶**：`agentLogData`（全服行为流水）、`metricData`、
    `afSeasonEventFired`（季节事件幂等键）都不在 `SERVER_OWNED_WORLD_KEYS`，客户端一次 save
    即可清空/伪造。→ 补登为服务端专属。
16. **客户端可写服务端权威全局键**：save-guard 对 global 桶只判「是否已登记」，登记过即放行，
    于是 `afPlayerIdx`（宅基地序号）、`afCardAssign`（人设卡归属）、`afSaveVersion`（会诱发
    迁移整体重放）、`afLastGameDay` 等全部可被客户端改。→ 新增 `SERVER_OWNED_GLOBAL_KEYS`。
17. **`afFestivalContest` 未登记世界桶**：`bucketOf()` 判成玩家私有键 → 幽灵桶 → 重启丢赛事
    分数。根因是常量名写成 `BUCKET` 而非 `*_KEY`，`save-key-audit` 的正则扫不到。
    → 补登 `WORLD_KEYS`（已用真实 persist→reload 验证读回成功）。
18. **洒水器对同一株重复结算**：内层循环无去重，被 k 台采水器覆盖就一次推进 k 天。
    → 按植株引用去重。

### 第四批：菜地清单与风暴保险

19. **菜地清单被整桶覆盖**（高危）：`plantData` 是全村共享桶，而客户端推的就是
    `plantData_<uid>`（真实存档 `slot3` 里可见），服务端 `this.world.set(name, val)` 直接替换。
    任一玩家一次 save 就能清空或改写全村作物。
    → `save-guard` 新增 `mergePlantDataSave()`：按 `owner` 判定权限（别人的植株改不动也删不掉）、
    新增限量 20 株且强制打归属、畸形 payload 保留服务端现状。
    回滚开关：`AF_PLANT_SAVE_MERGE=0`。广播也改为下发合并后的权威值，避免客户端画面与服务端不一致。
    测试：`edge-plant-merge.test.ts`（22 条）。
    **设计口径（与作者确认）：偷菜允许，替别人种地不允许。** 详见下节。
20. **播种不写 `owner` → 风暴保险是死代码**：`ws.ts` 与 `apply.ts` 建植株时都不带归属，
    而 `calendar.ts:133` 的 `if (v.owner)` 永远为假，作物被风暴毁掉后永不赔付。
    → 播种、事件 `plant.sown`、事件重放三处都带上 `owner`；保险开始生效（有专门用例验证真赔付）。
    残留：历史无 owner 的老作物仍不赔付，已单独用 `it.fails` 钉住。

### 农业玩法口径：偷菜允许，替别人种地不允许

这是 2026-12-16 与作者确认的设计规则，已落到代码里，容易被人“顺手改错”，特此记录：

先看清一个事实：**原版 Cocos 客户端才是 `plantData` / `farmData` 的作者**
（`client/mod/agentfarm.js` 里两个键都出现 0 次，mod 也不发 `act plant`/`act till`）。
人类玩家的播种、梨地、收获全在原版客户端本地完成，再整份同步给服务端。
所以“偷菜”在协议上的形态就是“B 的存档里少了 A 那株”——一律禁删等于把偷菜堵死。

最终规则（`save-guard.mergePlantDataSave`）：

| 行为 | 结果 | 理由 |
|---|---|---|
| 改别人的作物（growDay/坐标） | **拒** | 改 growDay 就能抢熟 |
| 收走别人**已成熟**的作物 | **允许**，单次最多 5 株 | 这就是偷菜 |
| 拔别人**没成熟**的苗 | **拒** | 拔苗不算偷菜，是破坏 |
| 删/改自己的作物 | 允许 | 原版收获/铲除流程 |
| 新作物种在**别人梨过的地**上 | **拒** | 不能给别人种地 |
| 新作物种在无主土/自己地上 | 允许（限 20 株/次） | 正常玩法 |
| 新植株携带别人的 `owner` | **丢弃** | 偷收后的客户端残留，否则偷完还能复活再收一次 |
| `datas`/`plants` 结构异常 | 保留服务端现状 | 畸形字段不构成删除授权 |

另外两处配套：
- **田块归属打标**（`stampPlotOwners`）：人类玩家梨的地是客户端造的、没 owner，
  不补这一层“不能给别人种地”就等于不存在。只补空，不覆盖已有；`AF_PLOT_OWNER_STAMP=0` 可关。
- **Agent 路径**另有一道同名检查 `sowBlockedByOtherOwner()`（`act plant` 分支），两边口径一致。

关掉整个方案的开关：`AF_PLANT_SAVE_MERGE=0`。

### 工具层：门 9 从「永远不报警」改成会报警

原判定只有 `events === 0 && MISMATCH` 才 FAIL —— 有事件时无论服务端权威域怎么漂，
都只打一行「自由桶漂移可接受」，门实际是瞎的。
→ 新增 `structuredHashParts()`（逐域摘要）+ `/af/replay-status.drifted`，门 9 改为按域判定：
- 服务端权威域（`claimsData`/`leaseData`/`socialData`/`afTasks`/`agentPos`/`sprinklerData`）漂移 → **FAIL**，与 events 无关；
- 客户端本来有写权的域默认容忍，`AF_REPLAY_ALLOW_DRIFT` 可覆盖（设空串即任何漂移都 FAIL）；
- 哈希不一致但无任何域漂移（无法归因）= 分域实现漏域 → **FAIL**。
判定矩阵已实测：5 种输入 5 种预期退出码，见提交记录。

> 说明：#17 的原始测试本身有缺陷（重载时误传 `init: false`，构造器直接 return 根本没读盘），
> 属于假阳性。缺陷（登记缺失）是真的，测试已修正并改为真实读盘验证。

### 第五批：存档安全与发布工程止血（P0-5，2026-12-22，`edge-persistence.test.ts` 16 条 it.fails 全部转绿）

21. **截断/空/乱码/结构异常存档被当成「无档」直接覆盖**（高危，现场销毁无备份）：`loadJson` 把解析异常吞成 fallback，构造走「无档」分支，随后迁移的 persist 立刻把空白档写回同一路径。→ 加载前严格校验（`loadSaveDocStrict` 区分 missing/empty/invalid-json/bad-structure）；坏档隔离取证（`world.json.corrupt-<ts>` 副本）后从 `.bak` → backups 目录恢复；无备份时新档暂存 `world.json.boot-new`，原坏档保持原位；`persist` 原子写（tmp+rename，旧档留 `.bak`）。
22. **`datas` 非数组/含 null 项构造直接抛异常**：结构异常与非法 JSON 的降级路径不一致。→ 严格校验统一走隔离恢复，结构异常条目跳过不崩。
23. **NaN/Infinity 经 JSON 往返洗成 null**：坏坐标/坏时间落盘变 null、读回变 0，无人知晓。→ `sanitizeSaveValue` 落盘前递归归零并告警。
24. **uid 含下划线时存档键编码不是单射**：`knapData_a_b` 读回切成 name='knapData_a' + uid='b'，整份玩家数据挂到别人桶。→ persist 侧 `encodeUidPart`（`_`→`__`），`bucketOf` 从右往左跳过转义序列找注册名，`importSave` 侧 `decodeUidPart` 还原（旧历史键也正确归位）。
25. **高版本存档被降级打开**：一次 persist 永久删掉未知桶并把版本号写回旧版。→ `doc.version > SAVE_VERSION` 时拒绝迁移（`futureVersion`），未知无主键原样留 world，persist 按原版本写回。
26. **迁移全被 flag 跳过时版本号永不落盘**：文档承诺「只回写版本号」但实现只在 applied 时 persist。→ `runMigrations` 无条件 persist。
27. **`migratePlantBucket` 缺村庄桶时一株不搬却置幂等标志**：作物永久搁浅旧桶。→ 村庄桶缺失时先创建再搬（不再短路）。
28. **`repairStrayBuckets` 用幽灵桶旧值覆盖 world 已修复的新值**：历史残留顶掉现行数据。→ 只填空（`!this.world.has(name)` 才搬）。
29. **版本号被回退时迁移整体重放（坐标二次位移）**：幂等只靠 globals flag。→ `migrateWorldCoords` 记内容标记 `afCoordShift{by: farmLeft}`，重放直接跳过（save-guard 同步把该键列入服务端专属黑名单）。
30. **超大值按字符数而非字节判定**：900KB 中文通过 512KB「字节」上限。→ `Buffer.byteLength(...,'utf8')`。
31. **瞬移拦截后缓存被写入作弊坐标**：被拒坐标成了下一次比较基准，「发一次 4000px（拒）→ 再发同一坐标（放行）」两步绕过。→ 缓存只记放行的权威坐标。
32. **同库两个 EventLog 实例事件重号**：seq 由内存 lastSeq+1 推算，与落库 AUTOINCREMENT 不一致。→ append 后 `SELECT seq ... WHERE rowid = ?` 回读，返回值与落库一致。
33. **EventSchemas 从未接入 append**：畸形事件静默入库，回放把字段洗成 null/NaN 覆盖既有值。→ append 接 schema 校验（不合 schema 告警留痕），applyEvent 的 crop.watered/autowatered 改部分更新（缺字段不覆盖）。
34. **structuredHash 对 Map 插入顺序敏感**：线上 join 序 vs 回放事件序产生假警报。→ players/agentPos 域按 key 排序。
35. **入村克隆的空壳 afTasks 入哈希致回放永久漂移**：afTasks 只有「有内容」的才进结构化哈希，空壳（{list:{},done:{}}）不入。
36. **同一 slot 双进程无单写者互斥**：后写覆盖前写，静默丢档。→ slot 目录内 `.af-instance.lock`（pid/host/startedAt），跨进程活锁拒绝启动（陈旧锁 reclaim 前留取证副本）；同进程重建允许（测试模拟重启模式）。live 演练实测：第二进程被拒 + 第一进程档完好。

配套观测（P0-5 尾）：`/af/metrics` 接入 save-guard 拒写计数（按原因分类）、动作失败码分布（`actionFailures`）、WS 重连计数（`reconnects`）——不新增面板。

### 第六批：Agent 可观测性/回执/身份 + 托管可靠性（P1-1/P1-2，2026-12-22，`edge-cognition.test.ts` 6 条 it.fails 转绿）

37. **托管子进程完全绕过每日预算熔断**（认知区）：托管拿明文 Key 直连 provider，服务端预算闸不可见、用量不落 `llm_usage`。→ `ManagedAgentManager.start()` spawn 前先 `budgetStatus` 判闸（`AF_LLM_DAILY_TOKENS` 已熔断则拒绝启动，跨天自动恢复；db 异常 fail-open 与闸口径一致）。
38. **并发窗口内预算闸全量放行**（认知区）：旧「预检 + 后扣」同一 tick 100 个并发请求全过（剩 10 token 放行 100 个）。→ `meteredRoute` 改为**预检即预留**（`RESERVE_TOKENS=2500`，真实 usage 回来多退少补，60s TTL 兜底回收；缓存命中不预留）——超发压到 ceil(limit/预留)。
39. **provider 不返回 usage 时预算永不累计**（认知区）：→ chat/embed 按 completion 文本长度估算兜底计量（`estimateTokens`），闸对这类 provider 重新生效。
40. **LLM 返回空串不降级**（认知区）：`content` trim 后为空归一为 `null`，调用方 `?? fallback` 回落 tagline，空白对话气泡不再透传。
41. **密文解不开时 chat 抛异常**（认知区）：`AF_AES_KEY` 轮换/密文损坏时 `decryptKey` 的 GCM 错会穿透「LLM 层永不抛、只降级」契约。→ `meteredRoute` 把 `routeForAgent` 包进 try，解密失败降级 `source='none'` + 告警留痕。
42. **provider 错误响应体原样回显 → Key 抖给前端**（认知区）：探针 detail 把 401 报错体前 160~300 字原样透传（`Incorrect API key provided: sk-xxx`）。→ `redactBody()` 先打码（sk-/Bearer/`key=`/32+ 位裸 token）再进 detail。

同批 P1-1 契约改动（不是缺陷登记，是冻结契约落地）：

- **契约 1 observe 投影统一**：`plantsNear`/`plotsNear` 改走 `allWorldCrops()`（世界 plantData 桶**全部场景**的 farmType=1 作物，按 uId 去重——Agent act plant 与玩家/原版播种合并后的产物都在内，含 HOME_MAP 老作物），每条统一 `{gx,gy,cname,stage,growthDay,growDays,watered?,owner,ready,availableActions}`；`farm.plots` 只留位置引用 `{gx,gy,px,py,owner}`（去掉 plantUID，消除双源不一致）；动作回执后下一轮 observe 立即可见（无缓存层）。
- **契约 2 回执分层**：`result`/`act_result` 统一 `{ok,action,code?,message,data?,stateRev}`（`message` 纯人话；`msg` 保留为兼容别名）；流水 detail 走 `buildOpDetail()`（结果人话 + 关键格坐标「种了什么/哪格」+ `taskRewardsOf()` 任务奖励「奖励多少」），`humanizeDetail()` 剥 `id=/uId=/growDay=` 实现细节。
- **契约 3 身份一致**：`agentDisplayName()`（habits.ts）= 人设卡名（`afCardAssign` → personalities.json 卡面称呼）> agent.md 自定义名 > 账号昵称 > 用户名 > uid；observe / agent_status / agent_reply / recap 条目与 `/af/agent-recap`、`/af/diary` 统一携带，替换署名账号名。
- **精力/自主决策引擎接线（最小闭环）**：`consumeEnergy` 接进 act-service 成功动作（按 `ENERGY_COST` 扣，夹 [0,100]，落 `playerData.afEnergy`）；`decideNextAction`/`scoreActivities` 接进 `runNightlySleep`（精力耗尽强制休眠并跳过夜间 LLM 计划省 Key；决策结果落 daily 目标可回放，打分 Top3 进日志）。死代码清零（it.fails「无生产调用点」转绿）。

---

### 第七批：认知缺陷收口（P2-3，2026-12-23，`edge-cognition.test.ts` 9 条 it.fails 全部转绿）

43. **八卦播给任意玩家（含陌生人）**：`triggerGossipOnFavChange` 的 spreaders 只过滤 a/b 自己，玩家表前 5 人全收——与「好感≥60 的共同好友」设计不符，零好感陌生人也会被灌 gossip 记忆。→ 加 `favBetween(state, a, uid) >= GOSSIP_FRIEND_FAV || favBetween(state, b, uid) >= GOSSIP_FRIEND_FAV` 双门槛，`GOSSIP_FRIEND_FAV=60` 提为常量（`cognition/gossip.ts`）。
44. **八卦可信度随敌意上升**：`credibility = (fav >= 0 ? fav : 100 - |fav|) / 100`，好感 -20 得 0.8、+20 得 0.2，仇人比朋友更可信。→ 改 `clamp(fav/100, 0, 1)`：敌意/陌生一律 0 起步，importance 随可信度单调不回弹。
45. **三元组抽取：多段 JSON 因贪婪正则整批丢失**：`text.match(/\[[\s\S]*\]/)` 把两段 JSON 拼成一个非法整体，`JSON.parse` 全崩 → 返回 null，一条都留不下。→ `firstJsonArray()` 逐字符扫括号深度（含字符串转义处理），取第一个能解析的数组。
46. **三元组抽取：非对象数组产出 `"undefined"` 脏三元组**：`[1,2,3]` 经 `String(t.s)` 变成 `s="undefined"` 直接写进时序图谱。→ `toTriples()` 只收「对象 + s/p/o 均为非空字符串」的条目，全脏则回落 `null`（规则抽取兜底）。
47. **次日计划 user 消息无长度上限**：`JSON.stringify(ctx)` 把 20 万字符人设原样塞进 user 消息。→ `clipPlanCtx()` 字段级截断（persona 1200 / rules 1200 / habits 400 / 记忆每条 200×8 / 动作 200×20），整条 user ≤ 4000。
48. **`clip` 只清 `\r\n`，U+2028/U+2029/U+0085 可伪造独立指令行**：这三个字符在多数 tokenizer 里等价换行，能自起一行冒充系统指令。→ `world/dialogue-prompt.ts` 的 `clip()` 正则扩到 `[\r\n\u2028\u2029\u0085]`。
49. **`consumeEnergy` 只夹下界**：负 cost 造出 105 点精力（`Math.max(0, 100-(-5))`）。→ 双端夹紧 `min(ENERGY_MAX, max(0, ...))`。
50. **画报日报窗口参数越界反向放大**：`events.slice(-limit)` 在 `limit=0` 时退化成 `slice(0)` 全量、`limit=-3` 变成 `slice(3)`。→ `limit` 先 `Math.max(0, Math.floor(...))` 再夹 `MAX_REPORT_EVENTS`，且 `limit>0` 才切片；`maxHighlights` 同步夹紧。
51. **精力/自主决策引擎无生产调用点**：第六批已接线（`world/act-service.ts:142` `consumeEnergy`、`cognition/orchestrator.ts:122-124` `scoreActivities`/`decideNextAction`），本条正式转绿并把 `it.fails` 换回 `it`。

### 第八批：精力闭环实测断链（P2-3 C 段隔离实测暴露，2026-12-23）

52. **精力从未初始化，扣减永不生效**：`finalizeActorAction` 用 `Number.isFinite(cur)` 当写入门槛，而首次动作时 `playerData.afEnergy` 根本不存在（`NaN`），门槛永假 → `afEnergy` 永远不落盘、`consumeEnergy` 等于零调用。→ `NaN` 视为 `ENERGY_MAX` 初始化，写入不再被门槛拦住（`world/act-service.ts`）。
53. **「从未记账」被误判成「精力耗尽」**：`orchestrator` 睡眠周期 `Number(pd.afEnergy) || 0`，`NaN` 直接变 0 → 每个游戏夜都走「强制休眠，跳过夜间 LLM 计划」。实测日 0 首次触发即命中。→ 未初始化按满精力处理，只有真实记账到 0 才强制休眠（`cognition/orchestrator.ts`）。
54. **睡眠恢复函数零调用点，精力只减不增**：`calculateSleepRecovery` 全仓无生产者，一旦精力见底就永久「强制休眠」，性格驱动决策整条线退化为纯模板日程。→ 每个新游戏日按上一日计划的睡觉时长回满并写日志 `[energy] … 睡 Nh → 精力 X/100`（`cognition/orchestrator.ts` `tickAutonomy`）。

> 实测对照：修前 `[sleep] 精力耗尽（0/100），强制休眠，跳过夜间 LLM 计划`；修后 `[energy] 睡 7h → 精力 88/100` + `[sleep] 精力 88/100 自主决策：fishing（性格驱动，得分最高(60)：冒险心50 + 雨天鱼情大好）`。

---

## 仍钉住（35）

以下每条在对应测试文件里都是 `it.fails`，标题即缺陷描述，测试体带 `file:line` 与触发条件。

### 存档与持久化（0）— P0-5 已全部收口（见上方第五批 21-36）

（2026-12-22：16 条高风险 it.fails 全部转绿 —— 截断/空档现场销毁、NaN/Infinity、
uid 下划线碰撞、双进程无锁、事件重号、哈希顺序敏感等。）

### 导航与碰撞（13）— 穿墙/卡死

- `blockedAt` 对 NaN/小数坐标静默判成可走（应 fail-closed）
- `cellKindOf` 把 NaN 当成 open；界外判定
- 起点在墙里时从吸附点悄悄起步 → 客户端坐标被改成 `path[0]` 穿墙瞬移
- 越界起点/终点靠行主序索引**回绕成另一格**
- 同一场景 + 地图外目标：规划「成功」到回绕后的另一格
- 跨场景末航点未吸附到目标场景可站格
- 槽 2..8 的玩家到不了场景 14（唯一入口在槽 1，不退让到绕行）
- 从场景 14 回槽 8 的家无法规划
- 单步 `move` 不用碰撞网格判墙：交易大厅内部格可穿墙
- 单步 `move` 没有上界：可走出地图东/北边界
- 场景 1（家门口）单步 move 完全没有墙体碰撞
- 第 9 名玩家与第 8 名共用同一出生像素（叠身 + 串门）
- `spawnSlotFor(1)` 实测偏移 40px，与注释「无偏移」不符

### 认知与 LLM（0）— P2-3 已全部收口（见上方第七批 43-51）

（2026-12-23：`edge-cognition.test.ts` 9 条 it.fails 全部转绿，`npx tsc --noEmit` exit 0；
2026-12-22：托管预算闸 / 并发预留 / usage 估算 / 空串降级 / 密文降级 / Key 脱敏 / 精力引擎接线 7 条已转绿，见上方第六批 37-42 + 契约改动）

### 时间/日程/农业（13）

- 时钟回拨后日历永久冻结（`afLastGameDay` 锁死，无重新锚定路径）
- `growDayMs <= 0` 无保护：天数变 Infinity、生长天数变 NaN（收获门对 NaN 放行）
- 雪天把 `sownAt` 推到未来 → 负生长天数
- 洒水器单次调用推进「整整一天」与经过时间无关（10 分钟游戏日下变成 2 倍生长）
- `sownAt = 0` 的植株被当成「未播种」，永不生长、永远收不了（死格）
- **玩家真实播种的作物没有 `owner` 字段 → 风暴保险永不赔付**（死代码）
- 连续两个风暴日：前一日受损作物的保险被覆盖丢弃
- 季节事件季内日序号错位一天（季首日被当成第 10 天）
- 区间 8-10 的事件同季触发两次，季末日（节日当天）被去重吞
- 装饰赛「幂等快照取最大」实为无界累加（每次 tick 翻倍）
- 停服跨过节日次日：奖励永不发放，赛事桶永久残留
- 人设漂移钳制只回滚一次：饱和后累积器无界增长，反向事件失效
- NPC 日程去重只比坐标，activity 变化被吞（每天 18:00 换场不广播）

### 经济与市场（9）

- 手续费整数四舍五入：成交额 <5 时 0 费，拆单可完全绕过 10% 烧币（UI 仍宣称「实收 90%」）
- 无自成交防护：单账号对敲即可污染 OHLC/中位价/通胀指数
- 成交异常熔断守卫是死代码（`knapAdd` 永不返回假值）
- `doRecycle` 接受非整数 qty → 分数金币
- 过期的自有认领返回 `fresh=false` 不落事件 → 认领只活在内存
- `openLease` 跨 uid 无条件覆盖他人租约（抢田）
- 枯萎后 `care` 复活租约 → `regrowAt` 到期也不释放（永久占田）
- 通胀指数把不同物品成交价混算（组合变化即可伪造通胀）
- 货币总量漏计挂单预留现金（通胀监控盲区）

---

## 刻意未改动（需要产品决策，不是纯 bug）

1. **`farmData` / `npcData` / `shopData` 仍允许客户端整桶写。**
   `plantData` 已改为按归属合并（见上文 19），但这几个桶仍是整桶覆盖。
   原版客户端会回写它们，而 README 又称「服务器权威模拟」—— 两种口径冲突，
   拦掉可能直接破坏原版农田/商店流程。**建议**：先盯 `save.guarded` 计数与线上表现，
   确认原版到底写不写这些桶，再决定是否照 `plantData` 的路子逐个合并。
2. **`findAccountByToken` 同时匹配 `agentToken`（等价于玩家会话 token）。**
   具体越权面（管理后台）已通过 `hostTokenOk()` 关闭；彻底拆开需改 42 处调用点，
   回归风险高于收益，暂按已知设计债处理。
3. **手续费下限。** 改 `Math.round` 为 `Math.ceil` 或加「最小 1」会影响经济曲线，
   且现有 `market.test.ts` / `economy.test.ts` 用同一公式算期望值 —— 需要一次明确的经济
   调参决策，而不是悄悄改。
