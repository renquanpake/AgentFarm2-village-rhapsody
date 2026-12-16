// test/unit/edge-persistence.test.ts —— 存档与持久化「静默丢数据/损坏/回放不一致」边界用例
//
// 事故模型（与 src/persistence/* 注释里的历史事故同族）：
//   1. 存档文件损坏/截断时被当成「新档」并立刻覆盖 —— 玩家数据一秒内永久消失
//   2. 存档键编码不是单射（uid 含 '_'）—— 数据重启后归到别人的桶
//   3. 版本号可被回退/降级 —— 迁移重放把坐标再位移一次；高版本档的未知桶被永久删除
//   4. save-guard 的 world 分支是黑名单、global 分支只查注册表 —— 客户端可直写权威键
//   5. 事件日志 seq 与落库不一致、事件载荷无校验 —— 回放静默产生 NaN/null
//
// 每个用例只表达一个具体风险；失败用例的对错判定见交付报告（真 bug 附源码 file:line）。
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorldState, bucketOf, WORLD_KEYS, PLAYER_KEYS, GLOBAL_KEYS } from '../../src/persistence/state.ts';
import type { StateOpts } from '../../src/persistence/state.ts';
import {
  SAVE_VERSION, SAVE_VERSION_KEY, MIGRATIONS, runMigrations, saveVersionOf,
} from '../../src/persistence/save-version.ts';
import { openDb } from '../../src/persistence/db.ts';
import { EventLog } from '../../src/persistence/events.ts';
import { applyEvent, structuredHash, rebuildState } from '../../src/world/apply.ts';
import { Tables } from '../../src/world/tables.ts';
import {
  guardSaveKey, guardTeleport, resetPosCache, resetSaveGuardStats, DEFAULT_LIMITS,
} from '../../src/world/save-guard.ts';

// ---------- harness ----------
const SLOT = 7;
const dirs: string[] = [];

/** 新建临时 saves 目录（afterAll 清理） */
function tmpDir(tag = 'edge-persist'): string {
  const d = mkdtempSync(join(tmpdir(), `af-${tag}-`));
  dirs.push(d);
  return d;
}

afterAll(() => {
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function optsFor(dir: string, farmLeft = 14): StateOpts {
  return { savesDir: dir, seedFile: '', slot: SLOT, farmLeft, spawns: null, growDayMs: 600_000 };
}

function mkState(dir: string, farmLeft = 14): WorldState {
  return new WorldState(optsFor(dir, farmLeft));
}

function saveFileOf(dir: string): string {
  return join(dir, `slot${SLOT}`, 'world.json');
}

/** 在 dir 下铺一份 world.json 存档 */
function writeSave(dir: string, doc: unknown): string {
  mkdirSync(join(dir, `slot${SLOT}`), { recursive: true });
  const f = saveFileOf(dir);
  writeFileSync(f, typeof doc === 'string' ? doc : JSON.stringify(doc));
  return f;
}

function readDoc(dir: string): { version?: number; datas: Array<{ key: string; val: unknown }> } {
  return JSON.parse(readFileSync(saveFileOf(dir), 'utf8')) as { version?: number; datas: Array<{ key: string; val: unknown }> };
}

// ============================================================
// A. 存档文件损坏 / 异常形态的降级行为
// ============================================================

describe('A. 存档文件异常形态的降级', () => {
  it.fails('A1 截断/空存档被当成「无档」：卡片都不留一张，构造期就把原文件覆盖成空白档', () => {
    // 风险链：persist() 直接 writeFileSync 目标文件（state.ts:336，无 tmp+rename），
    // 崩在写中途 / 磁盘满就留下半写 JSON；下次启动 loadJson 把解析异常吞成 fallback（state.ts:37-39），
    // 构造函数走「无存档」分支（state.ts:150-152），随后 runMigrations→migrateWorldCoords 的
    // this.persist()（state.ts:201）立刻把空白档写回同一个路径 —— 现场被销毁，无可回溯。
    // 期望：加载失败必须显式失败（或至少保留原文件 + 明确告警），不能静默重建并覆盖。
    const dirTrunc = tmpDir('truncated');
    const halfJson = '{"version":5,"datas":[{"key":"knapData_100001","val":{"props":[{"id":1,"num":999999}]}}';
    writeSave(dirTrunc, halfJson);
    mkState(dirTrunc); // 不应静默重建
    expect(readFileSync(saveFileOf(dirTrunc), 'utf8')).toBe(halfJson);

    const dirEmpty = tmpDir('empty');
    writeSave(dirEmpty, '');
    mkState(dirEmpty);
    expect(readFileSync(saveFileOf(dirEmpty), 'utf8')).toBe('');
  });

  it.fails('A2 datas 不是数组、或含 null 项时构造直接抛异常：结构异常的存档无法降级启动', () => {
    const dirBadMap = tmpDir('datas-object');
    writeSave(dirBadMap, { version: 5, datas: { mapData: { w: 1 } } });
    const dirNull = tmpDir('datas-null');
    writeSave(dirNull, { version: 5, datas: [null] });

    // 非法 JSON 走「静默降级」，结构非法却崩 —— 两条降级路径不一致
    expect(() => mkState(dirBadMap)).not.toThrow();
    expect(() => mkState(dirNull)).not.toThrow();
  });

  it.fails('A3 NaN/Infinity 经 JSON 往返变成 null：坏数值被洗成占位符且无人报错', () => {
    // state.ts:336 JSON.stringify：NaN -> null；apply.ts:65 之类 Number(undefined) 就会产生 NaN，
    // 于是「事件回放出的坏值」落盘后变成 null，再读回来 Number(null)=0 —— 坐标/时间静默归零。
    const dir = tmpDir('nan');
    const st = mkState(dir);
    st.world.set('plantData', { datas: [{ sceneType: 2, plants: [{ uId: 1, x: NaN, y: 5, growDay: 0 }] }] });
    st.persist();

    expect(readFileSync(saveFileOf(dir), 'utf8')).not.toContain('null');
    const st2 = mkState(dir);
    const plant = (st2.world.get('plantData') as { datas: Array<{ plants: Array<{ x: unknown }> }> }).datas[0].plants[0];
    expect(Number.isFinite(plant.x)).toBe(true);
  });

  it.fails('A4 uid 含下划线时存档键编码不是单射：整份玩家数据重启后挂到别人桶上', () => {
    // bucketOf 用 lastIndexOf('_')(state.ts:44)，persist 用 `${name}_${uid}` 拼键(state.ts:335)，
    // importSave 用 key.slice(name.length+1) 还原 uid(state.ts:179)。
    // uid='a_b' 时写出 'knapData_a_b'，读回被切成 name='knapData_a' + uid='b' —— 原位玩家整体丢档。
    // 可达性：游客 uid 由客户端自报且未校验（src/gateway/ws.ts:461）。
    const dir = tmpDir('uid-underscore');
    const st = mkState(dir);
    st.playersDb.set('a_b', new Map<string, unknown>([['knapData', { props: [{ id: 1, num: 31337 }] }]]));
    st.persist();

    const st2 = mkState(dir);
    expect(st2.playersDb.get('a_b')?.get('knapData')).toEqual({ props: [{ id: 1, num: 31337 }] });
  });
});

// ============================================================
// B. 版本号与迁移
// ============================================================

describe('B. 存档版本与迁移', () => {
  it.fails('B1 高版本存档被降级打开：一次 persist 就永久删掉未知桶并把版本号写回旧版', () => {
    // 场景：回滚部署 / 灰度集群里旧进程打开新档。importSave 把未注册的无主键丢弃(state.ts:186)，
    // runMigrations 无条件写 SAVE_VERSION_KEY=SAVE_VERSION(save-version.ts:89) —— 高于本版也照写。
    const dir = tmpDir('future-version');
    writeSave(dir, {
      version: 9,
      datas: [
        { key: 'mapData', val: { w: 100 } },
        { key: 'brandNewBucketData', val: { x: 1 } },   // 新版本才有的桶
        { key: 'afSomeNewFlag', val: { val: 3 } },
      ],
    });
    const st = mkState(dir);
    // 打开高版本档后版本号必须保持不变；实际被无条件改写成 SAVE_VERSION
    expect(saveVersionOf(st)).toBe(9);
    st.persist();                              // 任意一次落盘（ws save / 定时持久化）就落定丢失
    const doc = readDoc(dir);
    expect(doc.datas.some(d => d.key === 'brandNewBucketData')).toBe(true);
    expect(doc.version).toBe(9);
  });

  it.fails('B2 迁移全部被 flag 跳过时版本号永不落盘：文档承诺「只回写版本号」但实现不写', () => {
    // save-version.ts:89 设置 globals；save-version.ts:90-93 只有 applied.length 才 persist。
    // 于是「flag 齐全但没有 afSaveVersion」的历史档永远停在旧版本号，每次重启重复评估迁移。
    const dir = tmpDir('flag-only');
    writeSave(dir, { version: 4, datas: MIGRATIONS.map(m => ({ key: m.flag, val: { val: 1 } })) });
    mkState(dir);
    const doc = readDoc(dir);
    expect(doc.datas.some(d => d.key === SAVE_VERSION_KEY)).toBe(true);
    expect(doc.version).toBe(SAVE_VERSION);
  });

  it.fails('B3 migratePlantBucket 缺村庄桶时作物留在旧桶但 flag 已置位：永久无法重试', () => {
    // state.ts:218 `if (home && vil && ...)` —— 卖空/新建的档里 plantData 可能只有 sceneType 1；
    // 此时一株都不搬，却照样 state.globals.set(PLANT_BUCKET_KEY)（state.ts:238）→ 迁移永不重跑。
    const dir = tmpDir('plantbucket');
    const st = mkState(dir);
    st.world.set('plantData', { datas: [{ sceneType: 1, plants: [{ uId: 5, plantId: 1, x: 1, y: 2, farmType: 1, growDay: 0, sownAt: 1 }] }] });
    st.migratePlantBucket();

    const datas = (st.world.get('plantData') as { datas: Array<{ sceneType: number; plants: unknown[] }> }).datas;
    const village = datas.find(d => d.sceneType === 2);
    // 关键：一株都没搬成，就不该置幂等标志（置了就永远不会再试）
    expect(st.globals.get('afPlantBucketVillage')).toBeUndefined();
    expect(village?.plants.length).toBe(1);          // 玩家作物应搬到村庄桶
  });

  it.fails('B4 repairStrayBuckets 用幽灵桶里的旧值覆盖 world 已修复的新值', () => {
    // state.ts:258 `this.world.set(name, val)` 无条件覆盖：幽灵桶是历史残留，
    // 只要它在场（旧档、二次修复），就会把正在用的新数据顶掉 —— 又是一次静默回退。
    const dir = tmpDir('stray-overwrite');
    const st = mkState(dir);
    st.world.set('fitnessData', { u1: { stamina: 99 } });          // 现行权威值
    st.playersDb.set('', new Map<string, unknown>([['fitnessData', { u1: { stamina: 1 } }]])); // 历史残留
    st.repairStrayBuckets();

    expect(st.world.get('fitnessData')).toEqual({ u1: { stamina: 99 } });
  });

  it.fails('B5 版本号被回退时迁移会重放：已迁移存档的坐标再位移一次（10 -> 24）', () => {
    // 幂等只靠 globals flag（save-version.ts:82-83），迁移本身没有「已位移」的内容标记；
    // flag/版本号一旦丢失或被改写（save-guard 允许客户端写这两个键，见 C1），
    // migrateWorldCoords（state.ts:197-199）就会对同一批坐标再 +farmLeft。
    const dir = tmpDir('replay-coords');
    const st = mkState(dir);
    st.world.set('plantData', { datas: [{ sceneType: 2, plants: [{ uId: 1, x: 10, y: 20, farmType: 1 }] }] });
    const before = 10;
    // 模拟「版本号/标志位被回退」（客户端可写，见 C1）
    st.globals.set(SAVE_VERSION_KEY, { val: 1 });
    for (const m of MIGRATIONS) st.globals.set(m.flag, { val: 0 });
    runMigrations(st, 1, () => {});
    const after = (st.world.get('plantData') as { datas: Array<{ plants: Array<{ x: number }> }> }).datas[0].plants[0].x;
    expect(after).toBe(before); // 重复迁移不得再位移
  });

  it('B6 迁移注册表完整性：区间连续、终点等于 SAVE_VERSION、flag 唯一（回归基线）', () => {
    const sorted = [...MIGRATIONS].sort((a, b) => a.from - b.from);
    expect(sorted[0].from).toBe(1);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i].from).toBe(sorted[i - 1].to);
    expect(sorted[sorted.length - 1].to).toBe(SAVE_VERSION);
    expect(new Set(MIGRATIONS.map(m => m.flag)).size).toBe(MIGRATIONS.length);
  });
});

// ============================================================
// C. save-guard 写入前拦截
// ============================================================

describe('C. save-guard 拦截边界', () => {
  beforeEach(() => { resetSaveGuardStats(); resetPosCache(); });
  afterEach(() => { resetPosCache(); });

  it.fails('C1 客户端 save 可直写全局权威键（afSaveVersion/afCoordMigrated/afSpawnCount/afPlayerIdx）', () => {
    // save-guard.ts:159-162 只判 `GLOBAL_KEYS.has(name)`；而这些「服务端记账」键本身就在
    // GLOBAL_KEYS 里（state.ts:26-30），于是整条 save 白名单对全局桶失效。
    // 后果：改 afSaveVersion/afCoordMigrated 即可让下次启动重放迁移（见 B5）→ 世界坐标二次位移。
    const env = {};
    const allowed = ['afSaveVersion', 'afCoordMigrated', 'afSpawnCount', 'afPlayerIdx']
      .filter(k => guardSaveKey(k, 'global', { val: 0 }, undefined, DEFAULT_LIMITS, env).allow);
    expect(allowed).toEqual([]); // 这些键必须全部拒写
  });

  it.fails('C2 world 分支是黑名单：服务端专属世界键 afSeasonEventFired/metricData/agentLogData 可被覆写', () => {
    // save-guard.ts:147 只挡 SERVER_OWNED_WORLD_KEYS（save-guard.ts:31-34 的 11 个），
    // 而事件幂等键 afSeasonEventFired（season-events.ts:83 同一天只触发一次）、
    // 派生指标 metricData、行为流水 agentLogData 都在 WORLD_KEYS 里且不在黑名单 →
    // 客户端清空幂等键即可重复领季节事件奖励，覆写 metricData 即可伪造统计。
    const env = {};
    const allowed = ['afSeasonEventFired', 'metricData', 'agentLogData']
      .filter(k => guardSaveKey(k, 'world', { hack: 1 }, undefined, DEFAULT_LIMITS, env).allow);
    expect(allowed).toEqual([]);
  });

  it.fails('C3 超大值按字符数而非字节判定：900KB 的中文值通过 512KB「字节」上限', () => {
    // save-guard.ts:141 `JSON.stringify(incoming ?? null)?.length` —— UTF-16 码元数，
    // 与 maxValueBytes 的「字节」语义差 3 倍（CJK）。8MB 帧上限内可塞进 ~2.6MB 真字节。
    const big = '啊'.repeat(300_000);                       // 300k 字符 = 900k 字节
    expect(Buffer.byteLength(JSON.stringify(big), 'utf8')).toBeGreaterThan(DEFAULT_LIMITS.maxValueBytes);
    const v = guardSaveKey('settingData', 'player', big, undefined, DEFAULT_LIMITS, {});
    expect(v.allow).toBe(false);
  });

  it.fails('C4 瞬移拦截后缓存被写入作弊坐标：同一坐标重发即放行（两步绕过）', () => {
    // save-guard.ts:201 先 set 缓存再判距离（save-guard.ts:204-216）：被拒的坐标成了下一次的比较基准，
    // 于是「发一次 4000px（拒）→ 再发同一坐标（距 0，放行）」即可瞬移。
    const pos = (x: number) => ({ playerPos: { x, y: 0 }, sceneType: 1 });
    const t = 1_000;
    expect(guardTeleport('u9', pos(0), t, {}).allow).toBe(true);          // 首个样本
    const r1 = guardTeleport('u9', pos(4_000), t + 500, {});              // 4000px > 3000px 阈值
    expect(r1.allow).toBe(false);
    const r2 = guardTeleport('u9', pos(4_000), t + 1_000, {});            // 同一作弊坐标再来一次
    expect(r2.allow).toBe(false);
  });

  it('C5 回归基线：服务端专属桶/未注册键/金币超限拒写，trusted 逃生阀放行', () => {
    const env = {};
    expect(guardSaveKey('claimsData', 'world', {}, undefined, DEFAULT_LIMITS, env).reason).toBe('server-owned-world');
    expect(guardSaveKey('afTasks', 'player', {}, undefined, DEFAULT_LIMITS, env).reason).toBe('server-owned-player');
    expect(guardSaveKey('zzzSelfMadeKey', 'player', {}, undefined, DEFAULT_LIMITS, env).reason).toBe('unknown-key');
    const mint = guardSaveKey('knapData', 'player', { props: [{ id: 1, num: 9_999 }] }, { props: [{ id: 1, num: 10 }] }, DEFAULT_LIMITS, env);
    expect(mint.allow).toBe(false);
    expect((mint.value as { props: Array<{ id: number; num: number }> }).props).toEqual([{ id: 1, num: 10 }]);
    // 未带的道具不能被「整体清空」
    const shrink = guardSaveKey('knapData', 'player', { props: [] }, { props: [{ id: 7, num: 3 }] }, DEFAULT_LIMITS, env);
    expect((shrink.value as { props: unknown }).props).toEqual([{ id: 7, num: 3 }]);
    expect(guardSaveKey('claimsData', 'world', {}, undefined, DEFAULT_LIMITS, { AF_TRUST_CLIENT_SAVE: '1' }).allow).toBe(true);
  });
});

// ============================================================
// D. 事件溯源
// ============================================================

describe('D. 事件日志与回放', () => {
  it.fails('D1 同库两个 EventLog 实例：append 返回的 seq 与落库 seq 不一致（事件重号）', () => {
    // events.ts:124-126 seq 由内存 lastSeq+1 推算，而表是 AUTOINCREMENT（db.ts:27），
    // 返回的 seq 只是「我以为的」—— 第二个写入者拿到重号，依赖 ev.seq 的
    // 快照边界（events.ts:128）、监听器（events.ts:132）、回放游标全部错位。
    const dir = tmpDir('ev-twowriter');
    const db = openDb(join(dir, 'events.db'));
    const st = mkState(dir);
    const logOpts = { snapshotEvery: 0, getState: () => st, stateOpts: optsFor(dir) };
    const l1 = new EventLog(db, logOpts);
    const l2 = new EventLog(db, logOpts);
    l1.init(); l2.init();

    const e1 = l1.append('probe.a', null, { i: 1 });
    const e2 = l2.append('probe.b', null, { i: 2 });
    const stored = (db.prepare('SELECT seq FROM events WHERE type = ?').get('probe.b') as { seq: number }).seq;

    expect(e2.seq).toBe(stored);                        // 返回的 seq 必须等于落库 seq
    expect(new Set([e1.seq, e2.seq]).size).toBe(2);      // 不同事件不得同号
    expect(l2.since(0).map(e => e.seq)).toEqual([1, 2]); // 读取侧是连续无洞的
    db.close();
  });

  it.fails('D2 EventSchemas 从未接入 append：畸形事件入库，回放把字段洗成 null', () => {
    // events.ts:24-78 的 zod 注册表全库无引用（只定义不校验），applyEvent 又直接
    // Number(p.sownAt)（apply.ts:76）→ undefined 变 NaN → 落盘成 null（见 A4）。
    const dir = tmpDir('ev-malformed');
    const db = openDb(join(dir, 'events.db'));
    const st = mkState(dir);
    st.world.set('plantData', { datas: [{ sceneType: 2, plants: [{ uId: 7, plantId: 1, x: 1, y: 2, hp: 10, farmType: 1, growDay: 3, sownAt: 5 }] }] });
    const log = new EventLog(db, { snapshotEvery: 0, getState: () => st, stateOpts: optsFor(dir) });
    log.init();
    log.append('crop.watered', 'u1', { uId: 7 }); // 缺 sownAt / growDay —— schema 要求的字段
    const evs = log.since(0);
    const tables = new Tables(dir);
    applyEvent(st, evs[evs.length - 1], tables);
    const plant = (st.world.get('plantData') as { datas: Array<{ plants: Array<{ growDay: unknown; sownAt: unknown }> }> }).datas[0].plants[0];
    expect({ growDay: plant.growDay, sownAt: plant.sownAt }).toEqual({ growDay: 3, sownAt: 5 }); // 缺字段不得覆盖既有值
    db.close();
  });

  it('D3 同一事件 apply 两次账本翻倍：幂等性只靠 append-only，回放端没有 seq 去重（记语义）', () => {
    const dir = tmpDir('ev-idempotent');
    const st = mkState(dir);
    const tables = new Tables(dir);
    const ev = { seq: 1, ts: 1, type: 'item.gained', actor: 'u1', payload: { uid: 'u1', itemId: 1, num: 10 }, seed: null };
    applyEvent(st, ev, tables);
    const once = ((st.playersDb.get('u1')!.get('knapData') as { props: Array<{ num: number }> }).props[0]).num;
    applyEvent(st, ev, tables);
    const twice = ((st.playersDb.get('u1')!.get('knapData') as { props: Array<{ num: number }> }).props[0]).num;
    expect(once).toBe(10);
    // 断言的是「现状语义」：applyEvent 不是幂等的（apply.ts:135 knapAdd 无 seq 去重）。
    // 正确性依赖另一个不变量：since(snap.seq) 严格大于（见 D4），所以当前没有重复应用的路径。
    expect(twice).toBe(20);
  });

  it('D4 快照边界不重复应用：since(snap.seq) 严格大于，快照间隔按 seq 触发（回归基线）', () => {
    const dir = tmpDir('ev-snapshot');
    const db = openDb(join(dir, 'events.db'));
    const st = mkState(dir);
    const log = new EventLog(db, { snapshotEvery: 2, getState: () => st, stateOpts: optsFor(dir) });
    log.init();
    log.append('probe.a', null, {});
    log.append('probe.b', null, {});          // 第 2 个事件触发快照
    const snap = log.lastSnapshot();
    expect(snap?.seq).toBe(2);
    expect(log.since(snap!.seq)).toEqual([]); // 边界事件不得被重放（否则每轮快照都重复计账）
    log.append('probe.c', null, {});
    expect(log.since(snap!.seq).map(e => e.seq)).toEqual([3]);
    expect(log.totalSnapshots()).toBe(1);
    db.close();
  });

  it.fails('D5 structuredHash 对 Map 插入顺序敏感：同一逻辑状态给出不同哈希（回放误报/掩盖）', () => {
    // apply.ts:237-241 把 playersDb 拍成数组交给 canonicalJson；sortKeys 只排对象键
    // （rng.ts sortKeys 对数组只做 map，不排序）→ 数组顺序进哈希。
    // 线上：live 按 join 顺序，回放按「首个事件」顺序（apply.ts:16-20 ensurePlayer 追加）→ 会假警报。
    const dir = tmpDir('hash-order');
    const mk = (order: string[]) => {
      const s = mkState(dir);
      for (const uid of order) s.playersDb.set(uid, new Map<string, unknown>([['afTasks', { list: {}, done: {} }]]));
      return s;
    };
    expect(structuredHash(mk(['u1', 'u2']))).toBe(structuredHash(mk(['u2', 'u1'])));
  });

  it.fails('D6 玩家入村不入事件流：主角模板克隆出的 afTasks 进了结构化哈希，回放永远重建不出来', () => {
    // structuredHash 明确把 afTasks 当「事件拥有域」收进哈希（apply.ts:234-236），
    // 但新玩家入村的 afTasks 来自 heroTemplate 克隆（state.ts:284-286），
    // 这条路径既不产生事件也没有 apply 分支 → 快照之后入村的玩家会让 verifyReplay 永久漂移，
    // 一致性门退化成「只告警」（app.ts:169-170），真分歧与噪声无法区分。
    const dir = tmpDir('join-drift');
    const seed = join(dir, 'seed.json');
    writeFileSync(seed, JSON.stringify({
      version: SAVE_VERSION,
      datas: [
        { key: 'afTasks_100001', val: { list: {}, done: {} } },
        { key: 'playerData_100001', val: { uID: '100001' } },
      ],
    }));
    const live = new WorldState({ ...optsFor(dir), seedFile: seed });
    live.ensurePlayerData('u9'); // 新玩家入村（无事件）
    expect(live.playersDb.get('u9')?.has('afTasks')).toBe(true);

    const rebuilt = rebuildState(null, [], optsFor(dir), new Tables(dir));
    expect(structuredHash(rebuilt)).toBe(structuredHash(live));
  });
});

// ============================================================
// E. 落盘并发 / 耐久性 / 幽灵桶
// ============================================================

describe('E. 落盘并发与耐久性', () => {
  it('E1 save 已广播但落盘有 500ms 窗口：窗口内硬杀进程 = 客户端与存档分叉', () => {
    // ws.ts 的 save 分支只 schedulePersist()（state.ts:344-351，500ms 防抖），
    // 同一时刻就把 kv 广播给其他客户端 —— 收到广播的玩家看到的已是「新状态」，
    // 而磁盘还是旧的；SIGKILL/OOM 不走 process.on('exit')（index.ts:176-186）即永久丢。
    vi.useFakeTimers();
    try {
      const dir = tmpDir('debounce');
      const st = mkState(dir);                     // 构造期迁移已落盘一版
      const f = saveFileOf(dir);
      const before = readFileSync(f, 'utf8');
      st.globals.set('gameData', { cloudSave: 1 });
      st.schedulePersist();
      expect(readFileSync(f, 'utf8')).toBe(before); // 磁盘此刻没有本次变更（丢失窗口）
      vi.advanceTimersByTime(500);
      expect(readFileSync(f, 'utf8')).toContain('cloudSave');
      expect(existsSync(f)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.fails('E2 同一 slot 被两个进程打开：后写覆盖前写，先前的玩家数据静默消失（无单写者互斥）', () => {
    // persist() 全量重建 datas 后整文件覆盖（state.ts:329-341），没有 lockfile / 版本戳 / 合并。
    const dir = tmpDir('two-writers');
    // 两个实例必须先都完成加载（模拟两个进程并行在线），再各自写入
    const a = mkState(dir);
    const b = mkState(dir);
    a.playersDb.set('ua', new Map<string, unknown>([['knapData', { props: [{ id: 1, num: 1 }] }]]));
    a.persist();
    // b 手里是 a 落盘前的旧快照，它的整文件覆盖会连 ua 一起抹掉
    b.playersDb.set('ub', new Map<string, unknown>([['knapData', { props: [{ id: 1, num: 2 }] }]]));
    b.persist();
    const c = mkState(dir);
    expect([...c.playersDb.keys()].sort()).toEqual(['ua', 'ub']);
  });

  it('E3 幽灵桶 uid="" 能落盘但重启即被丢弃：写读不对称', () => {
    // persist 无脑写 `${name}_`（state.ts:335），importSave 对空 uid 一律丢弃（state.ts:183-187）；
    // 任何一条「往 playersDb.get('') 写」的代码路径都是重启即丢的静默数据丢失。
    const dir = tmpDir('ghost');
    const st = mkState(dir);
    st.playersDb.set('', new Map<string, unknown>([['knapData', { props: [{ id: 1, num: 5 }] }]]));
    st.persist();
    expect(readDoc(dir).datas.some(d => d.key === 'knapData_')).toBe(true); // 写出来了
    const st2 = mkState(dir);
    expect(st2.playersDb.has('')).toBe(false);                              // 读回来没了
  });

  it('E4 存档键注册表互斥：同一个键名不得同时登记到两个桶（bucketOf 优先级会静默吞掉一个）', () => {
    // bucketOf 的判定顺序 world -> player -> global（state.ts:46-49），
    // 重名键会被前一个桶吃掉，注册表里另一个桶的语义永远不生效。
    const names = (s: Set<string>) => [...s];
    const collide = (a: Set<string>, b: Set<string>) => names(a).filter(n => b.has(n));
    expect(collide(WORLD_KEYS, PLAYER_KEYS)).toEqual([]);
    expect(collide(WORLD_KEYS, GLOBAL_KEYS)).toEqual([]);
    expect(collide(PLAYER_KEYS, GLOBAL_KEYS)).toEqual([]);
    expect(bucketOf('mapData_100001')).toEqual(['world', 'mapData']);
  });
});
