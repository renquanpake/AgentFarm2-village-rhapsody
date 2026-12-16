// test/unit/edge-protocol.test.ts —— 协议与输入校验的边界/降级行为（bug hunt）
//
// 覆盖面：src/gateway/protocol.ts 全部 zod schema + readJsonBody 降级逻辑，
// 以及 ws.ts / http.ts 里「校验通过之后」被信任到什么程度（只做纯函数与假 req 测试，不起服务器、不发网络请求）。
//
// 约定：命名里带「现状」的用例是在**固定当前（可疑）行为**，注释里写明真实后果与 file:line；
// 带「应当」的用例是在断言正确行为（失败即为真 bug）。
import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import {
  GameMsg, GameJoinMsg, GameMoveMsg, GameChatMsg, GameSaveMsg,
  parseGameMsg, parseAgentMsg, AgentSocialMsg, AgentActMsg,
  RegisterBody, SwitchSlotBody, RenameSlotBody, GiveCoinsBody, GiveItemBody, AgentControlBody,
  readJsonBody,
} from '../../src/gateway/protocol.ts';
import { slotPaths } from '../../src/config.ts';

/** 假 IncomingMessage：只实现 readJsonBody 用到的 on/destroy */
function fakeReq(chunks: Array<string | Buffer>): IncomingMessage {
  const r = Readable.from(chunks);
  return r as unknown as IncomingMessage;
}

/** 一个永远不 end、也不报错的请求（模拟客户端中途断连） */
function stalledReq(): IncomingMessage {
  return new Readable({ read() { /* 永不产出 */ } }) as unknown as IncomingMessage;
}

/** 构造 depth 层嵌套对象（迭代构造，避免自己先爆栈） */
function nested(depth: number, leaf: unknown = 1): unknown {
  let o: unknown = { leaf };
  for (let i = 0; i < depth; i++) o = { a: o };
  return o;
}

// ============================================================
describe('协议校验：结构层容错', () => {
  it('未知 t / 非对象载荷一律返回 null，不抛异常（ws.ts:453 只按 null 分支处理）', () => {
    // 未知指令、原型链上的属性名、数组、标量、null、undefined 都不能让解析器炸
    for (const raw of [
      { t: 'hack' }, { t: 'CHAT' }, { t: 'toString' }, { t: '__proto__' },
      { t: 'constructor' }, { t: 'hasOwnProperty' }, { t: 123 }, { t: null },
      {}, ['chat'], 'chat', 42, null, undefined, true,
    ]) {
      expect(parseGameMsg(raw)).toBeNull();
    }
  });

  it('校验失败时不回显请求体内容（zod 只报 path/received，ws.ts:456 回固定文案）', () => {
    // 若将来有人把 error.message 直接回给客户端，token 类字段会顺着 issue 泄出去
    const r = GameMsg.safeParse({ t: 'join', x: 'abc', token: 'SECRET_TOKEN', nick: 'n' });
    expect(r.success).toBe(false);
    const blob = JSON.stringify((r as { error?: unknown }).error ?? '') + JSON.stringify((r as { error?: { message?: string } }).error?.message ?? '');
    expect(blob).not.toContain('SECRET_TOKEN');
  });

  it('__proto__ 字段不会被提升为返回对象的原型（无原型污染、无 ci 绕过）', () => {
    // 若 zod 用 obj[k]=v 复制未知键，__proto__ 会改掉结果对象的原型，
    // isCiJoin(msg) 读 msg.ci 时就会从原型链上取到攻击者的 '1'（ws.ts:178）
    const raw = JSON.parse('{"t":"chat","text":"hi","__proto__":{"ci":"1","isAdmin":true}}');
    const msg = parseGameMsg(raw);
    expect(msg).not.toBeNull();
    expect((msg as Record<string, unknown>).ci).toBeUndefined();
    expect((msg as Record<string, unknown>).isAdmin).toBeUndefined();
    expect(Object.getPrototypeOf(msg)).toBe(Object.prototype);
  });
});

// ============================================================
describe('协议校验：多余字段与缺失字段', () => {
  it('现状（风险）：passthrough 把未知字段原样带进 msg（chat 可携带任意 admin/ci 字段）', () => {
    // 全部 20 个消息 schema 都 .passthrough()（protocol.ts:17 起），
    // 意味着「客户端自造字段」对所有 handler 可见；目前只靠 handler 不读它来兜底
    const msg = parseGameMsg({ t: 'chat', text: 'hi', admin: true, ci: '1', token: 'x' });
    expect(msg).toMatchObject({ t: 'chat', text: 'hi', admin: true, ci: '1', token: 'x' });
  });

  it('对照：非 passthrough 的 HTTP schema 会剥离未知字段（RegisterBody）', () => {
    const r = RegisterBody.safeParse({ username: 'ab', password: 'xxxx', token: 'SECRET' });
    expect(r.success).toBe(true);
    expect(r.success && Object.keys(r.data)).toEqual(['username', 'password']);
  });

  it('现状（bug）：缺失字段的 join/chat 仍算合法消息——空 chat 会进日志并广播（ws.ts:634 无空判定）', () => {
    // chat 文本缺失 → txt 是 nullish → 校验通过 → handler 里 String(msg.text||'') === ''
    // 该空串被 push 进 chatLog 并广播给所有在线玩家；同文件 dm_send（ws.ts:962）有 !text 拒收，chat 没有
    expect(GameChatMsg.safeParse({ t: 'chat' }).success).toBe(true);
    expect(GameJoinMsg.safeParse({ t: 'join' }).success).toBe(true);
    const emptyText = String((GameChatMsg.parse({ t: 'chat' }) as { text?: unknown }).text || '');
    expect(emptyText).toBe('');
  });

  it('现状（bug）：move 里 null ≠ undefined——scene:null 会被算成场景 0，x:null 会被拉到原点', () => {
    // ws.ts:587 `msg.scene === undefined ? p.scene : Math.round(cv(msg.scene, p.scene))`：只认 undefined；
    // scene:null 会走到 cv()，而 cv 里 Number(null) === 0 且 0 是有限数（ws.ts:586）→ p.scene = 0（不存在的场景）。
    // 同理 x:null → nextX = 0，不是注释期望的「保持原位」（唯一拦截是同场景 300px 瞬移检查，ws.ts:593）。
    const p = GameMoveMsg.safeParse({ t: 'move', x: null, y: null, scene: null });
    expect(p.success).toBe(true);
    const data = (p as { data: { scene?: number | null } }).data;
    expect(data.scene === undefined).toBe(false); // 不走 p.scene 回退分支
    expect(Math.round(Number(data.scene))).toBe(0);
    expect(Number(data.x)).toBe(0); // cv(null) 返回 0，而不是默认值
  });
});

// ============================================================
describe('协议校验：类型混淆（txt/num 的 coerce 面）', () => {
  it('txt 会把对象/数组/布尔 toString 化后当成正文', () => {
    expect((GameChatMsg.parse({ t: 'chat', text: { a: 1 } }) as { text: string }).text).toBe('[object Object]');
    expect((GameChatMsg.parse({ t: 'chat', text: ['x', 'y'] }) as { text: string }).text).toBe('x,y');
    expect((GameChatMsg.parse({ t: 'chat', text: true }) as { text: string }).text).toBe('true');
  });

  it('txt 允许换行/控制字符/null 字符直通（昵称在 ws.ts:469 被剥，正文没有任何清洗）', () => {
    const text = '正常\n[error] ws 伪造日志行\u0000\u001b[31m';
    const msg = GameChatMsg.parse({ t: 'chat', text }) as { text: string };
    // handler 只做 slice(0,200)（ws.ts:634），随后 log.write 里整段拼进一行日志 → 日志注入
    expect(msg.text).toBe(text);
    expect(msg.text.slice(0, 200)).toContain('\n');
  });

  it('num 把布尔/单元素数组/数字字符串都转成数字（类型混淆被放行）', () => {
    const p = GameMoveMsg.parse({ t: 'move', x: [7], y: true }) as { x: number; y: number };
    expect(p.x).toBe(7);
    expect(p.y).toBe(1);
    expect((GameMoveMsg.parse({ t: 'move', x: '123' }) as { x: number }).x).toBe(123);
  });

  it('无法转型成数字的字符串会让整条消息被丢弃（不是只丢该字段）', () => {
    // protocol.ts 注释说明这是刻意行为：x:'abc' → 整条 move 被拒，客户端收到 bad_msg
    expect(GameMoveMsg.safeParse({ t: 'move', x: '12abc', y: 0 }).success).toBe(false);
    expect(parseGameMsg({ t: 'move', x: '12abc', y: 0 })).toBeNull();
  });

  it('join 的 scene 允许字符串并原样存进在线状态（move 有 cv 归一化，join 没有）', () => {
    // ws.ts:497 `const initScene = msg.scene ?? savedScene` 直接把 'farm' 塞进 state.online，
    // 之后所有 `o.scene === p.scene` / `Math.floor(x/100)` 的比较都拿字符串参与
    const p = GameJoinMsg.parse({ t: 'join', scene: 'farm' }) as { scene: unknown };
    expect(typeof p.scene).toBe('string');
    expect(p.scene).toBe('farm');
    expect(GameJoinMsg.parse({ t: 'join', scene: '1abc' }).scene).toBe('1abc');
  });
});

// ============================================================
describe('协议校验：数字有限性', () => {
  it('应当：NaN 被 zod 拒收（正确行为，回归保护）', () => {
    expect(GameMoveMsg.safeParse({ t: 'move', x: NaN, y: 0 }).success).toBe(false);
    expect(GameJoinMsg.safeParse({ t: 'join', x: NaN }).success).toBe(false);
    expect(SwitchSlotBody.safeParse({ slot: NaN }).success).toBe(false);
  });

  it('现状：Infinity 通过 num()，join 会把它写进在线状态并在广播里变成 null', () => {
    // protocol.ts:8 `z.coerce.number()` 不过滤 Infinity；move 侧有 cv() 兜底（ws.ts:604），
    // join 侧直接用 msg.x（ws.ts:498）→ state.online.x = Infinity → 其他玩家收到的 JSON 里 x 变 null
    const p = GameJoinMsg.safeParse({ t: 'join', x: Infinity, y: 0 });
    expect(p.success).toBe(true);
    const x = (p as { data: { x: number } }).data.x;
    expect(Number.isFinite(x)).toBe(false);
    expect(JSON.parse(JSON.stringify({ x })).x).toBeNull();
  });

  it('现状：join 的位置没有任何量级上限，绕过 move 的 ±1e6 钳制', () => {
    // ws.ts:604 cv() 把 move 坐标钳在 |v| <= 1e6；join（ws.ts:498）没有等价校验，
    // 1e30 会直接落进 online/存档初始位，后续 Math.floor(x/100) 得到 1e28
    const p = GameJoinMsg.safeParse({ t: 'join', x: 1e30, y: -1e12 });
    expect(p.success).toBe(true);
    const { x } = (p as { data: { x: number } }).data;
    expect(Math.abs(x)).toBeGreaterThan(1e6);
    expect(Math.floor(x / 100)).toBe(1e28);
  });

  it('现状：-0 通过校验且序列化成 0（无实际危害，仅记录语义丢失）', () => {
    const p = GameMoveMsg.parse({ t: 'move', x: -0 }) as { x: number };
    expect(Object.is(p.x, -0)).toBe(true);
    expect(JSON.stringify({ x: p.x })).toBe('{"x":0}');
  });

  it('现状：给币/给物接口接受 Infinity 与负数（dev 端点无有限性/正负校验）', () => {
    // http.ts:667 `Number(b.data.amount) || 5000`：Infinity 是 truthy，直接进背包；
    // 负数不拦，金币可被减成负值；Infinity 落盘后 JSON 变 null
    const inf = GiveCoinsBody.safeParse({ amount: Infinity });
    expect(inf.success).toBe(true);
    expect(Number.isFinite((inf as { data: { amount: number } }).data.amount)).toBe(false);
    expect(GiveCoinsBody.safeParse({ amount: -999999 }).success).toBe(true);
    expect(GiveItemBody.safeParse({ itemId: -1, amount: -5 }).success).toBe(true);
  });
});

// ============================================================
describe('协议校验：uid / 长度 / 数组上限', () => {
  it('现状（bug）：join 的 uid 是 z.any()，对象变 "[object Object]"、数组被拼成字符串', () => {
    // ws.ts:463 `String(msg.uid || ...)`：对象 → 全部玩家共用同一个 uid；数组 → 直接拼成别人的 uid
    const o = GameJoinMsg.parse({ t: 'join', uid: { a: 1 } }) as { uid: unknown };
    const a = GameJoinMsg.parse({ t: 'join', uid: ['u1'] }) as { uid: unknown };
    expect(String(o.uid)).toBe('[object Object]');
    expect(String(a.uid)).toBe('u1');
  });

  it('现状：正文长度无 schema 上限，1MB 文本也能过校验（只靠 handler slice）', () => {
    // protocol.ts 里没有任何 .max()；chat 在 ws.ts:634 slice(0,200)、dm_send 在 961 slice(0,500)，
    // 也就是说「防超长」完全押在各 handler 上，新增指令一旦忘了 slice 就是直通
    const big = 'x'.repeat(1024 * 1024);
    const p = GameChatMsg.safeParse({ t: 'chat', text: big });
    expect(p.success).toBe(true);
    expect((p as { data: { text: string } }).data.text.length).toBe(1024 * 1024);
  });

  it('现状：kv 数组无长度上限，10 万条通过校验（靠 ws.ts:525 的 slice(0,1000) 兜底）', () => {
    const kv = Array.from({ length: 100_000 }, (_, i) => [`k${i}`, 'v']);
    const p = GameSaveMsg.safeParse({ t: 'save', kv });
    expect(p.success).toBe(true);
    expect((p as { data: { kv: unknown[] } }).data.kv.length).toBe(100_000);
  });
});

// ============================================================
describe('协议校验：嵌套深度（JSON 递归炸弹）', () => {
  it('6000 层嵌套值通过协议校验，但下游 JSON.stringify 抛 RangeError（未捕获异常而非拒收）', () => {
    // JSON.parse 是迭代实现，10 万层也能吃下；JSON.stringify 是递归实现，约 5000 层就爆栈。
    // 链路：ws.ts:538 JSON.parse(value) → save-guard.ts:141 `JSON.stringify(incoming)` 崩溃
    //   → ws.on('message') 内异常 → index.ts:83 uncaughtException 兜底（进程不死但该条 save 全丢、日志被刷）
    // 同理 state.ts:336（落盘）/377（save_broadcast）也是递归 stringify
    const deepValue = nested(6000);
    const p = GameSaveMsg.safeParse({ t: 'save', kv: [['playerData', deepValue]] });
    expect(p.success).toBe(true);
    let name = 'no-throw';
    try { JSON.stringify((p as { data: { kv: Array<[string, unknown]> } }).data.kv[0]![1]); } catch (e) { name = (e as Error).constructor.name; }
    expect(name).toBe('RangeError');
    // 对照：JSON.parse 能吃下同样深度的输入，说明「解析成功」不代表「可以再序列化」
    expect(() => JSON.parse('['.repeat(50_000) + ']'.repeat(50_000))).not.toThrow();
  });
});

// ============================================================
describe('HTTP body 解析 readJsonBody 的降级', () => {
  it('合法 JSON 返回对象', async () => {
    const r = await readJsonBody(fakeReq(['{"a":1}']), 1024);
    expect(r).toEqual({ a: 1 });
  });

  it('空 body / 非 JSON / 截断 JSON 一律降级为 null（调用方回 400 bad json）', async () => {
    expect(await readJsonBody(fakeReq([]), 1024)).toBeNull();
    expect(await readJsonBody(fakeReq(['']), 1024)).toBeNull();
    expect(await readJsonBody(fakeReq(['not json']), 1024)).toBeNull();
    expect(await readJsonBody(fakeReq(['{"a":']), 1024)).toBeNull();
    expect(await readJsonBody(fakeReq(['{"a":1}']), 1024)).toEqual({ a: 1 });
  });

  it('现状：带 UTF-8 BOM 的合法 JSON 被当成非法（Windows 客户端会被判 bad json）', async () => {
    // protocol.ts:163 直接 JSON.parse(body)，JSON.parse 不认 \uFEFF 前缀 → 整个请求 400
    expect(() => JSON.parse('\uFEFF{"username":"ab","password":"xxxx"}')).toThrow();
    const r = await readJsonBody(fakeReq(['\uFEFF{"username":"ab","password":"xxxx"}']), 1024);
    expect(r).toBeNull();
  });

  it('现状：顶层标量/数组原样返回，与声明的 Record 返回类型不符', async () => {
    // protocol.ts:155 声明 Promise<Record<string,unknown>|null>，实际可能返回 number/string/array；
    // 现有调用方都写了 `(raw||{}).x` 兜底，但这层类型谎言对新调用方是陷阱
    expect(await readJsonBody(fakeReq(['13']), 1024)).toBe(13);
    expect(await readJsonBody(fakeReq(['"str"']), 1024)).toBe('str');
    expect(await readJsonBody(fakeReq(['[1,2]']), 1024)).toEqual([1, 2]);
    expect(await readJsonBody(fakeReq(['null']), 1024)).toBeNull(); // null 与「解析失败」不可区分
  });

  it('超过 sizeLimit 时返回 null 且不抛（ultra-long body 走 req.destroy）', async () => {
    const big = JSON.stringify({ a: 'x'.repeat(4000) });
    expect(await readJsonBody(fakeReq([big]), 64)).toBeNull();
    // 分多块也照旧：一旦累计超限立即销毁
    const chunks = Array.from({ length: 8 }, (_, i) => big.slice(i * 512, (i + 1) * 512));
    expect(await readJsonBody(fakeReq(chunks), 64)).toBeNull();
  });

  it('应当：sizeLimit 按「字符数」而非字节数计量，中文 body 可超限 3 倍通过', async () => {
    // protocol.ts:159-160 `body += c; body.length > sizeLimit`：c 是 Buffer，
    // body 是解码后的字符串，length 是 UTF-16 code unit 数 → 3 字节中文被算作 1
    const payload = JSON.stringify({ name: '中'.repeat(600) });
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(1024);
    const r = await readJsonBody(fakeReq([payload]), 1024);
    expect(r).not.toBeNull();
    expect((r as { name: string }).name.length).toBe(600);
  });

  it('现状（bug）：多字节字符被 chunk 边界切断时正文被替换字符污染（不报错，静默损坏）', async () => {
    // protocol.ts:159 每块单独 toString，未用 StringDecoder/Buffer 累积 → 跨块的多字节字符被切成 U+FFFD
    const buf = Buffer.from('{"name":"昵称"}', 'utf8');
    const cut = buf.indexOf(Buffer.from('昵', 'utf8')) + 1; // 切在「昵」的中间
    const r = await readJsonBody(fakeReq([buf.subarray(0, cut), buf.subarray(cut)]), 1024);
    expect(r).not.toBeNull();
    expect((r as { name: string }).name).not.toBe('昵称');
    expect((r as { name: string }).name).toContain('\uFFFD');
  });

  it('现状（bug）：客户端中途断连（无 end）时 Promise 永不 settle（handler 永久挂起）', async () => {
    // protocol.ts:156-166 只监听 data/end/error；IncomingMessage 被 abort 时只发 aborted/close，
    // 于是 /af/register 之类的 handler 一直 await 在这条 promise 上（每个断连请求泄漏一份闭包）
    const p = readJsonBody(stalledReq(), 1024);
    const outcome = await Promise.race([
      p.then(() => 'settled', () => 'settled'),
      new Promise(res => setTimeout(() => res('pending'), 40)),
    ]);
    expect(outcome).toBe('pending');
  });
});

// ============================================================
describe('HTTP body schema 边界（存档位/账号）', () => {
  it('现状（bug）：switch-slot 接受 1.5 这种非整数槽位，生成 slot1.5 目录并踢掉全部在线玩家', () => {
    // http.ts:456 `const newSlot = b.success ? Number(b.data.slot) : 0` 只做 1..3 的区间比较，
    // 1.5 / 1.0001 都能过 → config.ts:36 slotPaths 拼出 `slot1.5` → app.switchSlot(1.5) 打开一个空档
    // 后果：任意持 token 的玩家一次 POST 就能把全服切到空存档（所有在线连接被踢、世界数据变空）
    expect(SwitchSlotBody.safeParse({ slot: 1.5 }).success).toBe(true);
    expect(SwitchSlotBody.safeParse({ slot: 1.0001 }).success).toBe(true);
    const slot = (SwitchSlotBody.parse({ slot: 1.5 }) as { slot: number }).slot;
    expect(slot < 1 || slot > 3).toBe(false); // http.ts:457 的守卫拦不住
    expect(slotPaths('/tmp/saves', slot).slotDir.endsWith('slot1.5')).toBe(true);
  });

  it('现状（bug）：rename-slot 接受 slot:1.5，把 meta 写进不存在的槽位', () => {
    // http.ts:448 `b.data.slot ? Number(...) : currentSlot`：0 是 falsy → 回退当前槽（不易炸），
    // 但 1.5 照样流到 slotPaths，生成 slot1.5/meta.json
    expect(RenameSlotBody.safeParse({ slot: 0 }).success).toBe(true);
    const s = (RenameSlotBody.parse({ slot: 1.5 }) as { slot: number }).slot;
    expect(slotPaths('/tmp/saves', s).metaFile.endsWith('slot1.5/meta.json')).toBe(true);
  });

  it('现状：注册接口 username 有正则约束，但 password 只校验下限（长度无上限）', () => {
    // http.ts:111 `/^[\w\u4e00-\u9fa5-]{2,16}$/` 管住用户名；密码 `pw.length < 4` 没有上限，
    // 仅被 readJsonBody(1024) 的 body 上限间接限制住
    expect(RegisterBody.safeParse({ username: 'ab', password: 'x'.repeat(900) }).success).toBe(true);
    expect(RegisterBody.safeParse({ username: 'ab', password: 1234 }).success).toBe(false);
  });

  it('应当：agent-control 的 action 是枚举，任何拼写错误都拿不到结果', () => {
    expect(AgentControlBody.safeParse({ action: 'start' }).success).toBe(true);
    expect(AgentControlBody.safeParse({ action: 'START' }).success).toBe(false);
    expect(AgentControlBody.safeParse({ action: 'restart' }).success).toBe(false);
    expect(AgentControlBody.safeParse({}).success).toBe(false);
  });
});

// ============================================================
describe('agent 通道 schema', () => {
  it('现状（bug）：social 的 target 用 z.string() 严校验，数字被整条丢弃且不给 agent 任何回执', () => {
    // protocol.ts AgentSocialMsg 用 z.string()（不像别处用 txt()）→ {target:123} 被 parseAgentMsg 判 null，
    // ws.ts:938 `if (!msg) return` 静默丢弃，agent 侧只会看到超时
    expect(AgentSocialMsg.safeParse({ t: 'social', verb: 'greet', target: 123 }).success).toBe(false);
    expect(parseAgentMsg({ t: 'social', verb: 'greet', target: 123 })).toBeNull();
    // 对照：dm_send 用 txt()，同一个数字目标会被转成 "123"
    expect(parseAgentMsg({ t: 'dm_send', target: 123, text: 'hi' })).toMatchObject({ target: '123' });
  });

  it('应当：未知 action 通过协议校验，由 handler 回 unknown action（不泄内部堆栈）', () => {
    const p = AgentActMsg.safeParse({ t: 'act', action: 'drop_tables' });
    expect(p.success).toBe(true);
    // ws.ts:991 的默认 result result = { ok:false, msg:'unknown action' }，固定文案，无堆栈
    expect((p as { data: { action: string } }).data.action).toBe('drop_tables');
  });

  it('现状（bug）：agent 通道的非法 JSON / 未知 t 都是静默丢弃，与 /ws 的显式回包不对称', () => {
    // /ws：JSON.parse 有 try/catch + 每连接 5 次 bad_json/bad_msg 回包（ws.ts:446-457）
    // /agent：ws.ts:937 `parseAgentMsg(JSON.parse(String(raw)))`——既没有 try/catch（非法 JSON 直接抛成 uncaughtException，
    //   只被判 index.ts:83 的看门狗接住且每次刷一行 error 日志），校验失败也只是 `if (!msg) return`（ws.ts:938）零反馈
    expect(parseAgentMsg({ t: 'nope' })).toBeNull();
    expect(parseAgentMsg([])).toBeNull();
    expect(parseAgentMsg(null)).toBeNull();
    // 抛出的原语：一行非 JSON 文本（如空行心跳、BOM 开头、被截断的帧）就会在 agent 通道抛
    expect(() => JSON.parse('{bad json')).toThrow(SyntaxError);
    expect(() => JSON.parse('\uFEFF{"t":"ping"}')).toThrow(SyntaxError);
  });
});
