# UI 第二轮修复 · 台账（docs/UI-FIX-ROUND2.md）

> 用途：把 `docs/UI-AUDIT-2026-12-16.md` 的 **117 条问题**逐条落到「谁负责 / 现在到哪一步 / 拿什么证据收工」。
> 合并后复验只认两种证据：**`node tools/ui-verify.mjs` 的 PASS**，或 **`docs/ui-shots/before-*.png` 的截图**。
> 状态一栏本轮**全部为「待验证」** —— 这是复验起点，不是结论；修复分支自测通过后改成「待复验」，由验证方改「已收」。

## 0. 三个工具（复验只用这三条命令）

| 命令 | 作用 | 通过标准 |
|---|---|---|
| `node tools/ui-verify.mjs` | 18 条 blocker 的可复跑断言（静态解析 + 端点存在性 + token 定义 + 固定定位坐标计算） | 退出码 0，18/18 PASS |
| `node tools/ui-verify.mjs --base http://127.0.0.1:8097` | 上面 + 端点活体探测（404 = 路由真缺，401 = 存在但需 token） | 6 个契约端点全部「存在」 |
| `node tools/shot-ui-panels.mjs` | 串行截 8 个关键面板 → `docs/ui-shots/before-*.png`（自动起临时服务端、自动登录） | 8 张图 + `before-report.json`，无「面板不可见」 |

环境注记（影响判读）：本机**没有 emoji 字体**，截图里 emoji 一律是豆腐块 ▯；无头 Chromium 用 SwiftShader 软渲染，**只判 DOM 叠加层的布局/文案/层级**，不判画面明暗。

## 1. 18 条 blocker ↔ 断言映射

| 断言 | 分区 | 断言内容 | 对应审计条目 |
|---|---|---|---|
| `T1` | 交易与生产 | 挂单入参兜底（价格/数量/方向） | T-01 |
| `A1` | 账号与协作 | 存档位选择 | A-01 |
| `A2` | 账号与协作 | 玩家聊天频道 | A-02 |
| `A3` | 账号与协作 | 键盘接管与「双击任意键取消托管」 | A-03 |
| `A4` | 账号与协作 | 私聊（微信式浮层 af-wxdm-*） | A-04 |
| `F1` | 农业与物资 | 偷菜（收别人成熟的菜） | F-01 |
| `F2` | 农业与物资 | 「不能给别人种地」规则的 UI 可见性（本次重点） | F-02 |
| `F3` | 农业与物资 | 洒水器购买 | F-03 |
| `F4` | 农业与物资 | 洒水器放置与覆盖范围可视化 | F-04 |
| `F5` | 农业与物资 | 回炉回收（recycle） | F-05 |
| `S1` | 社交与进程 | 节日赛事 · 进行中计分与排名 | S-01 |
| `S2` | 社交与进程 | 公告通道（节日/季节/夜间活动/租约的唯一人类可读来源） | S-02 |
| `D1` | UI 设计系统 | 未定义 token 引用（kit.js 5 个幽灵变量） | D-01 |
| `D2` | UI 设计系统 | 可访问性语义（aria/role/tabindex） | D-02 |
| `D3` | UI 设计系统 | 托管态键盘拦截破坏输入 | D-03 |
| `D4` | UI 设计系统 | 私聊面板定位越界 | D-04 |
| `D5` | UI 设计系统 | 常驻 DOM 预算门的有效性 | D-05 |
| `D6` | UI 设计系统 | z-index 分层（HUD 压模态 / 教程条压按钮） | D-06 |

## 1. 交易与生产（19 条）

严重度分布：blocker 1 · major 10 · minor 8 · ok 0　｜　负责分区：**A · 交易与生产**

| 编号 | 严重度 | 功能 | 负责分区 | 状态 | 验证证据 |
|---|---|---|---|---|---|
| T-01 | blocker | 挂单入参兜底（价格/数量/方向） | A · 交易与生产 | 待验证 | `node tools/ui-verify.mjs` → T1 |
| T-02 | major | 市场挂单（place）玩家端入口 | A · 交易与生产 | 待验证 | shot before-market.png |
| T-03 | major | 撤单（cancel） | A · 交易与生产 | 待验证 | shot before-market.png |
| T-04 | major | 订单簿展示（物品选择 + 档位） | A · 交易与生产 | 待验证 | shot before-market.png |
| T-05 | major | 成交历史 | A · 交易与生产 | 待验证 | shot before-market.png |
| T-06 | major | OHLC / 价格走势 | A · 交易与生产 | 待验证 | shot before-market.png |
| T-07 | major | 手续费展示与「卖方实收 90%」口径 | A · 交易与生产 | 待验证 | shot before-market.png |
| T-08 | major | 部分成交 / 滑价展示 | A · 交易与生产 | 待验证 | shot before-market.png |
| T-09 | major | 制作 craft：开始（start） | A · 交易与生产 | 待验证 | shot before-craft.png |
| T-10 | major | 制作 craft：队列与倒计时 | A · 交易与生产 | 待验证 | shot before-craft.png |
| T-11 | major | 端点基址一致性（行情/加工/公告取数） | A · 交易与生产 | 待验证 | shot before-market.png |
| T-12 | minor | 改价（modify） | A · 交易与生产 | 待验证 | shot before-market.png |
| T-13 | minor | 空订单簿 / 冷启动流动性 | A · 交易与生产 | 待验证 | shot before-market.png |
| T-14 | minor | 熔断状态（circuitBreak） | A · 交易与生产 | 待验证 | shot before-market.png |
| T-15 | minor | 制作 craft：收取（collect） | A · 交易与生产 | 待验证 | shot before-craft.png |
| T-16 | minor | 经济面板 / 通胀 | A · 交易与生产 | 待验证 | — |
| T-17 | minor | 商人动量（merchants） | A · 交易与生产 | 待验证 | — |
| T-18 | minor | 影子市场（shadow） | A · 交易与生产 | 待验证 | — |
| T-19 | minor | 面板交互与设计系统一致性（行情/加工） | A · 交易与生产 | 待验证 | shot before-market.png |

## 2. 账号与协作（24 条）

严重度分布：blocker 4 · major 13 · minor 7 · ok 0　｜　负责分区：**B · 账号与协作**

| 编号 | 严重度 | 功能 | 负责分区 | 状态 | 验证证据 |
|---|---|---|---|---|---|
| A-01 | blocker | 存档位选择 | B · 账号与协作 | 待验证 | `node tools/ui-verify.mjs` → A1 |
| A-02 | blocker | 玩家聊天频道 | B · 账号与协作 | 待验证 | `node tools/ui-verify.mjs` → A2 |
| A-03 | blocker | 键盘接管与「双击任意键取消托管」 | B · 账号与协作 | 待验证 | `node tools/ui-verify.mjs` → A3 |
| A-04 | blocker | 私聊（微信式浮层 af-wxdm-*） | B · 账号与协作 | 待验证 | `node tools/ui-verify.mjs` → A4 |
| A-05 | major | 登录 / 注册 | B · 账号与协作 | 待验证 | — |
| A-06 | major | 加入房间（房间码 / 地址） | B · 账号与协作 | 待验证 | — |
| A-07 | major | 存档位重命名 | B · 账号与协作 | 待验证 | — |
| A-08 | major | 账号登出 / 切换账号 | B · 账号与协作 | 待验证 | — |
| A-09 | major | 设置面板 | B · 账号与协作 | 待验证 | — |
| A-10 | major | 新手教程步骤条 | B · 账号与协作 | 待验证 | shot before-market.png |
| A-11 | major | 指挥 Agent（发消息） | B · 账号与协作 | 待验证 | — |
| A-12 | major | 打断 / 恢复 | B · 账号与协作 | 待验证 | — |
| A-13 | major | 人设卡（personality card） | B · 账号与协作 | 待验证 | shot before-card.png |
| A-14 | major | 每日日报 | B · 账号与协作 | 待验证 | — |
| A-15 | major | 信件 / 收件箱（letter、DM 之外的玩家信） | B · 账号与协作 | 待验证 | — |
| A-16 | major | 私聊（旧面板 af-dm-*） | B · 账号与协作 | 待验证 | shot before-wxdm.png |
| A-17 | major | 全局反馈件（AFUI.toast / AFUI.dialog）与规范门盲 | B · 账号与协作 | 待验证 | ui-lint |
| A-18 | minor | 邀请码 / 邀请链接 | B · 账号与协作 | 待验证 | ui-lint |
| A-19 | minor | 接入引导 onboarding | B · 账号与协作 | 待验证 | — |
| A-20 | minor | 斜杠命令 / /help | B · 账号与协作 | 待验证 | shot before-chat.png |
| A-21 | minor | Agent 托管状态条 | B · 账号与协作 | 待验证 | — |
| A-22 | minor | Agent 日记（只读） | B · 账号与协作 | 待验证 | shot before-craft.png |
| A-23 | minor | 行为回顾 recap / Agent 回话 | B · 账号与协作 | 待验证 | — |
| A-24 | minor | 帮助面板 | B · 账号与协作 | 待验证 | shot before-card.png |

## 3. 农业与物资（22 条）

严重度分布：blocker 5 · major 15 · minor 2 · ok 0　｜　负责分区：**C · 农业与物资**

| 编号 | 严重度 | 功能 | 负责分区 | 状态 | 验证证据 |
|---|---|---|---|---|---|
| F-01 | blocker | 偷菜（收别人成熟的菜） | C · 农业与物资 | 待验证 | `node tools/ui-verify.mjs` → F1 |
| F-02 | blocker | 「不能给别人种地」规则的 UI 可见性（本次重点） | C · 农业与物资 | 待验证 | `node tools/ui-verify.mjs` → F2 |
| F-03 | blocker | 洒水器购买 | C · 农业与物资 | 待验证 | `node tools/ui-verify.mjs` → F3 |
| F-04 | blocker | 洒水器放置与覆盖范围可视化 | C · 农业与物资 | 待验证 | `node tools/ui-verify.mjs` → F4 |
| F-05 | blocker | 回炉回收（recycle） | C · 农业与物资 | 待验证 | `node tools/ui-verify.mjs` → F5 |
| F-06 | major | 犁地（till） | C · 农业与物资 | 待验证 | shot before-market.png |
| F-07 | major | 播种（plant） | C · 农业与物资 | 待验证 | — |
| F-08 | major | 浇水（water） | C · 农业与物资 | 待验证 | — |
| F-09 | major | 收获 + 成熟/可收反馈 | C · 农业与物资 | 待验证 | — |
| F-10 | major | 砍树（chop） | C · 农业与物资 | 待验证 | — |
| F-11 | major | 钓鱼（fish） | C · 农业与物资 | 待验证 | — |
| F-12 | major | 挖矿（mine） | C · 农业与物资 | 待验证 | — |
| F-13 | major | 背包与物品 | C · 农业与物资 | 待验证 | shot before-chat.png |
| F-14 | major | NPC 商店价格面 | C · 农业与物资 | 待验证 | shot before-hud.png |
| F-15 | major | 买不到 / 钱不够 的错误反馈 | C · 农业与物资 | 待验证 | ui-lint |
| F-16 | major | 任务书里的农业任务进度 | C · 农业与物资 | 待验证 | shot before-task.png |
| F-17 | major | 新手教程第 4 步「种一块地」 | C · 农业与物资 | 待验证 | — |
| F-18 | major | 农田/作物状态总览（我的地、几天后熟、谁的地） | C · 农业与物资 | 待验证 | — |
| F-19 | major | 资源认领（树/地块/矿点）UI | C · 农业与物资 | 待验证 | — |
| F-20 | major | 金币 HUD（唯一的农业/经济常驻数字） | C · 农业与物资 | 待验证 | shot before-hud.png |
| F-21 | minor | 洒水器自动浇水反馈 | C · 农业与物资 | 待验证 | — |
| F-22 | minor | 作物品质展示 | C · 农业与物资 | 待验证 | — |

## 4. 社交与进程（18 条）

严重度分布：blocker 2 · major 11 · minor 5 · ok 0　｜　负责分区：**D · 社交与进程**

| 编号 | 严重度 | 功能 | 负责分区 | 状态 | 验证证据 |
|---|---|---|---|---|---|
| S-01 | blocker | 节日赛事 · 进行中计分与排名 | D · 社交与进程 | 待验证 | `node tools/ui-verify.mjs` → S1 |
| S-02 | blocker | 公告通道（节日/季节/夜间活动/租约的唯一人类可读来源） | D · 社交与进程 | 待验证 | `node tools/ui-verify.mjs` → S2 |
| S-03 | major | 任务链进度与「下一步」指引（📜 任务书） | D · 社交与进程 | 待验证 | shot before-task.png |
| S-04 | major | 任务进度实时反馈与面板刷新 | D · 社交与进程 | 待验证 | shot before-task.png |
| S-05 | major | 新手教程步骤条（含任务/NPC 步骤） | D · 社交与进程 | 待验证 | shot before-task.png |
| S-06 | major | NPC 对话 / 询价入口（玩家侧） | D · 社交与进程 | 待验证 | shot before-chat.png |
| S-07 | major | 玩家间好感 / 关系（❤️查询、绑定、人物志） | D · 社交与进程 | 待验证 | shot before-chat.png |
| S-08 | major | 玩家间 1:1 私聊（DM） | D · 社交与进程 | 待验证 | shot before-wxdm.png |
| S-09 | major | 信件 / 邮局收件箱 | D · 社交与进程 | 待验证 | — |
| S-10 | major | 节日赛事 · 开始阶段（今日是节日） | D · 社交与进程 | 待验证 | shot before-hud.png |
| S-11 | major | 节日赛事 · 结算与颁奖 | D · 社交与进程 | 待验证 | shot before-hud.png |
| S-12 | major | 日历 / 季节 / 天气 | D · 社交与进程 | 待验证 | — |
| S-13 | major | 体力（钓鱼/挖矿冷却）展示与耗尽提示 | D · 社交与进程 | 待验证 | shot before-hud.png |
| S-14 | minor | 任务奖励发放与「领取」入口 | D · 社交与进程 | 待验证 | shot before-task.png |
| S-15 | minor | NPC 好感度 / 亲密度 | D · 社交与进程 | 待验证 | — |
| S-16 | minor | 八卦系统（村口传闻） | D · 社交与进程 | 待验证 | — |
| S-17 | minor | 节日集市 / 开摊（摊位费·议价） | D · 社交与进程 | 待验证 | — |
| S-18 | minor | 习惯（今日倾向）与人格漂移可见性 | D · 社交与进程 | 待验证 | — |

## 5. UI 设计系统（34 条）

严重度分布：blocker 6 · major 17 · minor 10 · ok 1　｜　负责分区：**E · UI 设计系统**

| 编号 | 严重度 | 功能 | 负责分区 | 状态 | 验证证据 |
|---|---|---|---|---|---|
| D-01 | blocker | 未定义 token 引用（kit.js 5 个幽灵变量） | E · UI 设计系统 | 待验证 | `node tools/ui-verify.mjs` → D1 |
| D-02 | blocker | 可访问性语义（aria/role/tabindex） | E · UI 设计系统 | 待验证 | `node tools/ui-verify.mjs` → D2 |
| D-03 | blocker | 托管态键盘拦截破坏输入 | E · UI 设计系统 | 待验证 | `node tools/ui-verify.mjs` → D3 |
| D-04 | blocker | 私聊面板定位越界 | E · UI 设计系统 | 待验证 | `node tools/ui-verify.mjs` → D4 |
| D-05 | blocker | 常驻 DOM 预算门的有效性 | E · UI 设计系统 | 待验证 | `node tools/ui-verify.mjs` → D5 |
| D-06 | blocker | z-index 分层（HUD 压模态 / 教程条压按钮） | E · UI 设计系统 | 待验证 | `node tools/ui-verify.mjs` → D6 |
| D-07 | major | tokens.css 变量清单与结构 | E · UI 设计系统 | 待验证 | ui-lint |
| D-08 | major | ui-lint 覆盖维度 | E · UI 设计系统 | 待验证 | ui-lint |
| D-09 | major | 字号/圆角/间距刻度漂移 | E · UI 设计系统 | 待验证 | ui-lint |
| D-10 | major | 两套视觉语言并存 | E · UI 设计系统 | 待验证 | shot before-wxdm.png |
| D-11 | major | 异步面板加载态（超时/重试） | E · UI 设计系统 | 待验证 | — |
| D-12 | major | 固定高度面板（小屏溢出） | E · UI 设计系统 | 待验证 | — |
| D-13 | major | 焦点可见性与 outline | E · UI 设计系统 | 待验证 | ui-lint |
| D-14 | major | Esc 关闭面板的一致性 | E · UI 设计系统 | 待验证 | shot before-diary.png |
| D-15 | major | 焦点管理与模态语义 | E · UI 设计系统 | 待验证 | shot before-diary.png |
| D-16 | major | 色彩对比度 | E · UI 设计系统 | 待验证 | ui-lint |
| D-17 | major | 响应式断点 | E · UI 设计系统 | 待验证 | shot before-chat.png |
| D-18 | major | 聊天窗宽度 | E · UI 设计系统 | 待验证 | shot before-chat.png |
| D-19 | major | 右侧 18 按钮栈与触控尺寸 | E · UI 设计系统 | 待验证 | — |
| D-20 | major | 面板销毁 vs 隐藏 / 节点生命周期 | E · UI 设计系统 | 待验证 | shot before-wxdm.png |
| D-21 | major | 固定定位元素正面冲撞 | E · UI 设计系统 | 待验证 | shot before-notice.png |
| D-22 | major | 模态管理（互斥/叠开） | E · UI 设计系统 | 待验证 | shot before-market.png |
| D-23 | major | 功能重复入口（双私聊） | E · UI 设计系统 | 待验证 | shot before-wxdm.png |
| D-24 | minor | 面板样式复用（.af-pop 未被采纳） | E · UI 设计系统 | 待验证 | — |
| D-25 | minor | token 复用率（死 token） | E · UI 设计系统 | 待验证 | ui-lint |
| D-26 | minor | 错误提示通道（alert vs toast） | E · UI 设计系统 | 待验证 | shot before-card.png |
| D-27 | minor | 占位型面板（未接后端） | E · UI 设计系统 | 待验证 | — |
| D-28 | minor | 长列表边界 | E · UI 设计系统 | 待验证 | — |
| D-29 | minor | 内存态无界增长 | E · UI 设计系统 | 待验证 | shot before-wxdm.png |
| D-30 | minor | 长文本截断/展开 | E · UI 设计系统 | 待验证 | shot before-diary.png |
| D-31 | minor | 动效可访问性 | E · UI 设计系统 | 待验证 | ui-lint |
| D-32 | minor | 安全区适配 | E · UI 设计系统 | 待验证 | shot before-chat.png |
| D-33 | minor | 全局定时器与监听器 | E · UI 设计系统 | 待验证 | — |
| D-34 | ok | 空态覆盖 | E · UI 设计系统 | 待验证 | 审计已判 ok（复验时保留，不要回归） |

## 6. 复验流程（合并后按这个顺序走）

1. `node tools/ui-verify.mjs` → 记下 FAIL 清单（当前基线：18 条里 5 PASS / 13 FAIL，见下节）。
2. 逐条把 FAIL 归到分区负责人；修完后重跑，**断言不许放宽**（放宽等于把审计结论抹掉）。
3. `node tools/shot-ui-panels.mjs` → 8 张 `before-*.png` 换成 `after-*.png` 再对比（同一 1280×800、同一账号流程）。
4. 台账状态：待验证 → 待复验（修复方）→ 已收（验证方，附断言 id 或图名）。
5. 最后跑一次 `node tools/ui-lint.mjs` + `node tools/ui-smoke.mjs`，确认门没有被绕过。

## 7. 当前基线（2026-12-16 23:0x，本轮验证方实测）

_下表由 `node tools/ui-verify.mjs` 直接产出，见执行报告；合并后请贴新的表覆盖，不要手改。_

## 8. 合并后实测（2026-12-17 00:1x，本轮收工证据）

**`node tools/ui-verify.mjs` → 17/18 PASS，唯一 FAIL 是 D5（常驻 DOM 预算），属已登记存量欠账。**

| # | 分区 | 断言 | 结果 | 关键证据 |
|---|---|---|---|---|
| T1 | 交易 | 挂单入参兜底 | PASS | `side=SELL/qty=0/-5/1.5/price=0/未知物品` 全部拒单（旧代码会真实成交） |
| A1 | 账号 | 存档位选择 / 重命名 | PASS | 3 档列表 + 房主改名 + `POST /af/switch-slot` 二次确认 |
| A2 | 账号 | 聊天不双发 | PASS | `onChat()` 按 `_selfEcho` 队列消掉自身回显 |
| A3 | 账号 | 取消托管不吞输入框按键 | PASS | 监听加了 `INPUT/TEXTAREA/contentEditable` 豁免 + 组合键豁免（**本轮补的，之前只豁免了 WASD 拦截那一处**） |
| A4 | 账号 | 私聊浮层挂在活 socket | PASS | `afOnSocketOpen(wxdmWrap)` + `ws.onopen` 里 `afRunSocketOpenHooks(ws)`，重连自动重挂 |
| F1 | 农业 | 偷菜可见 | PASS | `/af/farm.summary.stealable` + 入口角标 |
| F2 | 农业 | 不能给别人种地可见 | PASS | 服务端 `act_result` 回执给本人 + 客户端 toast |
| F3 | 农业 | 洒水器可买到 | PASS | 农田面板内购买入口（77/78/79） |
| F4 | 农业 | 放置有播报 + 覆盖范围可见 | PASS | **本轮补的**：`act place` 加 `publish(...)`；面板渲染 `sprinklers[].x/y/覆盖` |
| F5 | 农业 | 回炉入口 | PASS | 农田面板 recycle 入口 + 回收价展示 |
| S1 | 社交 | 节日计分/排名/结算 | PASS | `/af/festival` + 赛事面板 |
| S2 | 社交 | 公告按钮不被压住 | PASS | `elementFromPoint` 三档视口命中 |
| D1 | 设计 | 未定义 token 归零 | PASS | 111 个 `var(--af-*)` 全有定义 |
| D2 | 设计 | aria/role/tabindex + 焦点管理 | PASS | `AFUI.on` 统一注入 + 面板注册表 |
| D3 | 设计 | 托管态不吞输入 | PASS | WASD 拦截豁免 |
| D4 | 设计 | 私聊浮层不出屏 | PASS | 800×600 / 手机竖屏均在视口内 |
| D5 | 设计 | **常驻 DOM ≤10** | **FAIL** | 真实计数 50（`body` 直接子元素）/ 22（fixed 面板）→ 需专项回收：面板懒创建 + rail 容器化 |
| D6 | 设计 | z-index 分层 | PASS | hud 99900 < rail 99990 ≤ panel 100000 < modal 100200 < toast 100300 |

### 门禁状态（本地全绿，除 D5 这类「存量欠账」由工具显式报账）

```
cd server && npx tsc --noEmit                 → 0
cd server && npx vitest run                   → 782 passed (65 files)
node tools/security-check.mjs --all           → PASS
node tools/hash-manifest.mjs --check          → 5138 文件通过
node tools/check-roads.mjs                    → 悬空0/相交0/双源0
node tools/nav-audit.mjs --check              → 违规 0
node tools/nav-replay.mjs --smoke             → 48 pass / 0 fail
node tools/eval-roleplay.mjs                  → 自主 0.9 / 熵 0.742 PASS
node tools/ui-lint.mjs                        → 通过（存量违规 261 → 42，常驻根节点 53 → 52，aria 29/97）
node tools/ui-smoke.mjs                       → 26 pass / 0 fail · 真机预算门 PASS（50 ≤ 基线 51）
node tools/surface-audit.mjs                  → PASS
node tools/save-key-audit.mjs                 → PASS
node tools/auth-matrix.mjs --check            → 64 路由 / 未授权 0
门3（起服 ws-test.mjs）                        → 13/13 通过
门9（replay-consistency --fail-on-mismatch）   → CONSISTENT
```

### 截图

`docs/ui-shots/after-*.png`（10 张：entry/hud/chat/agent/market/craft/notice/diary/task/card/wxdm）。
页面报错三条（401、404、`_compressed`）与 `before-*` **完全一致** → 环境/Cocos 既有噪声，非本轮回归。

### 剩余欠账（不在本轮范围，已量化）

1. **D5 常驻 DOM**：50 个 body 根节点，回收需「面板懒创建 + 关闭即销毁 + rail 单容器」，属结构性重构。
2. **ui-lint 存量 42 处**：字号 16 / 圆角 2 / z-index 6 / 动效 7 / 字体族 11（合计 42） —— 全部在基线内，新增即红。
3. 洒水器「两套存储」（服务端 `world.sprinklerData` vs 原版 `Sprinklers` 建筑桶）未统一：Agent 装的洒水器现在**有播报、能在面板看到、自动浇水生效**，但画面里仍不出现原版贴图。
4. `/af/letter` 无已读字段，已读状态存本地。
