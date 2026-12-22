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
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  it('A1 截断/空/乱码存档不再被当成「无档」覆盖：隔离取证 + 从 .bak 恢复，原坏档保留', () => {
    // P0-5 修复：加载前严格校验；坏档隔离取证后从最近备份恢复，绝无「静默重建并覆盖」。
    const dir = tmpDir('truncated');
    const st = mkState(dir);
    st.playersDb.set('ua', new Map<string, unknown>([['knapData', { props: [{ id: 1, num: 777 }] }]]));
    st.persist(); st.persist(); // 第二次 persist 把上一版留成 world.json.bak
    const good = readDoc(dir);
    expect(good.datas.some(d => d.key === 'knapData_ua')).toBe(true);

    const corruptFileNames = () => readdirSync(join(dir, `slot${SLOT}`)).filter(f => f.startsWith('world.json.corrupt-'));
    const corruptWith = (raw: string) => {
      writeSave(dir, raw);        // 故意弄坏主档
      mkState(dir);               // 重启：隔离取证 + 从 .bak 恢复
      const now = readDoc(dir);   // 主档已被恢复内容替换
      expect(now.datas.some(d => d.key === 'knapData_ua')).toBe(true);
      // 恢复后重铺 .bak（writeAtomic 会把当前主档留成 .bak），供下一次演练
      const st2 = mkState(dir);
      st2.persist(); st2.persist();
      return corruptFileNames().length;
    };

    // 演练 1：截断的 JSON
    expect(corruptWith('{"version":5,"datas":[{"key":"knapData_100001","val":{"props":[{"id":1,"num":999999}]}}')).toBe(1);
    // 演练 2：空文件
    expect(corruptWith('')).toBe(2);
    // 演练 3：乱码（非 JSON）
    expect(corruptWith('this is not json {{{')).toBe(3);
    // 演练 4：结构异常（datas 非数组）
    expect(corruptWith(JSON.stringify({ version: 5, datas: { mapData: { w: 1 } } }))).toBe(4);

    // 演练 5：无任何备份时的兜底 —— 坏档保持原位绝不静默覆盖，新档暂存 .boot-new
    const dirB = tmpDir('truncated-nobak');
    writeSave(dirB, '{"version":5,"datas":[{"key":"knapData_100001","val":');
    const stB = mkState(dirB);
    stB.persist(); // 触发首次落盘：走 .boot-new 暂存分支
    expect(readFileSync(saveFileOf(dirB), 'utf8'))
      .toBe('{"version":5,"datas":[{"key":"knapData_100001","val":'); // 原文件未被覆盖
    expect(existsSync(saveFileOf(dirB) + '.boot-new')).toBe(true);   // 新档暂存待人工处置
  });

  it('A2 datas 不是数组、或含 null 项时不再抛异常：结构异常走隔离恢复而非崩溃', () => {
    const dirBadMap = tmpDir('datas-object');
    writeSave(dirBadMap, { version: 5, datas: { mapData: { w: 1 } } });
    const dirNull = tmpDir('datas-null');
    writeSave(dirNull, { version: 5, datas: [null] });

    // 非法 JSON 走隔离恢复，结构非法同样降级 —— 两条路径一致，不再崩构造
    expect(() => mkState(dirBadMap)).not.toThrow();
    expect(() => mkState(dirNull)).not.toThrow();
    // 结构异常的档被隔离取证（而不是被当成无档重建）
    expect(readdirSync(join(dirBadMap, `slot${SLOT}`)).some(f => f.startsWith('world.json.corrupt-'))).toBe(true);
  });

  it('A3 NaN/Infinity 落盘前清洗归零并告警：不再被 JSON 洗成 null 静默归零', () => {
    const dir = tmpDir('nan');
    const st = mkState(dir);
    st.world.set('plantData', { datas: [{ sceneType: 2, plants: [{ uId: 1, x: NaN, y: 5, growDay: 0 }] }] });
    st.persist();

    expect(readFileSync(saveFileOf(dir), 'utf8')).not.toContain('null');
    const st2 = mkState(dir);
    const plant = (st2.world.get('plantData') as { datas: Array<{ plants: Array<{ x: unknown }> }> }).datas[0].plants[0];
    expect(Number.isFinite(plant.x)).toBe(true); // 读回是有限值（0），不是 NaN/null
  });

  it('A4 uid 含下划线时存档键编码单射：整份玩家数据重启后仍归原主', () => {
    const dir = tmpDir('uid-underscore');
    const st = mkState(dir);
    st.playersDb.set('a_b', new Map<string, unknown>([['knapData', { props: [{ id: 1, num: 31337 }] }]]));
    st.persist();

    const st2 = mkState(dir);
    expect(st2.playersDb.get('a_b')?.get('knapData')).toEqual({ props: [{ id: 1, num: 31337 }] });
    // 编码可读回：写出去的是转义键，读回来还原同一个 uid
    const doc = readDoc(dir);
    expect(doc.datas.some(d => d.key === 'knapData_a__b')).toBe(true);
  });
});

// ============================================================
// B. 版本号与迁移
// ============================================================

describe('B. 存档版本与迁移', () => {
  it('B1 高版本存档不被降级打开：未知桶保留、版本号不回退（一次 persist 不删数据）', () => {
    // P0-5 修复：doc.version > SAVE_VERSION 时拒绝迁移、globals 记原版本、
    // 未知无主键原样留在 world，persist 按原版本写回 —— 回滚部署/灰度旧进程
    // 打开新档不再永久删掉未知桶。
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
    expect(saveVersionOf(st)).toBe(9);                   // 状态知道自己是 v9
    st.persist();                                         // 任意一次落盘都不落定丢失
    const doc = readDoc(dir);
    expect(doc.datas.some(d => d.key === 'brandNewBucketData')).toBe(true);
    expect(doc.version).toBe(9);
  });

  it('B2 迁移全被 flag 跳过时版本号也落盘：文档承诺「只回写版本号」现已兑现', () => {
    const dir = tmpDir('flag-only');
    writeSave(dir, { version: 4, datas: MIGRATIONS.map(m => ({ key: m.flag, val: { val: 1 } })) });
    mkState(dir);
    const doc = readDoc(dir);
    expect(doc.datas.some(d => d.key === SAVE_VERSION_KEY)).toBe(true);
    expect(doc.version).toBe(SAVE_VERSION);
  });

  it('B3 缺村庄桶时先建桶再搬作物：作物不再永久搁浅在旧桶（桶自动创建）', () => {
    // P0-5 修复：migratePlantBucket 遇到「只有 HOME_MAP 桶」的档会先创建村庄桶再搬 ——
    // 旧实现因 `home && vil` 短路一株不搬，作物永久搁浅（KNOWN-BUGS B3）。
    const dir = tmpDir('plantbucket');
    const st = mkState(dir);
    st.world.set('plantData', { datas: [{ sceneType: 1, plants: [{ uId: 5, plantId: 1, x: 1, y: 2, farmType: 1, growDay: 0, sownAt: 1 }] }] });
    st.migratePlantBucket();

    const datas = (st.world.get('plantData') as { datas: Array<{ sceneType: number; plants: unknown[] }> }).datas;
    const village = datas.find(d => d.sceneType === 2);
    const home = datas.find(d => d.sceneType === 1);
    expect(village?.plants.length).toBe(1);   // 玩家作物搬进（本次新建的）村庄桶
    expect(home?.plants.length).toBe(0);      // 旧桶清空，不再搁浅
  });

  it('B4 repairStrayBuckets 不再用幽灵桶旧值覆盖 world 已修复的新值', () => {
    const dir = tmpDir('stray-overwrite');
    const st = mkState(dir);
    st.world.set('fitnessData', { u1: { stamina: 99 } });          // 现行权威值
    st.playersDb.set('', new Map<string, unknown>([['fitnessData', { u1: { stamina: 1 } }]])); // 历史残留
    st.repairStrayBuckets();

    expect(st.world.get('fitnessData')).toEqual({ u1: { stamina: 99 } });
  });

  it('B5 版本号被回退时迁移不重放：内容幂等标记挡住坐标二次位移', () => {
    // P0-5 修复：migrateWorldCoords 记内容标记 afCoordShift{by: farmLeft}，
    // flag/版本号被回退也重放不了（坐标 10 不会变 24）。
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

  it('C1 客户端 save 不得直写全局权威键（afSaveVersion/afCoordMigrated/afSpawnCount/afPlayerIdx）', () => {
    // save-guard.ts:159-162 只判 `GLOBAL_KEYS.has(name)`；而这些「服务端记账」键本身就在
    // GLOBAL_KEYS 里（state.ts:26-30），于是整条 save 白名单对全局桶失效。
    // 后果：改 afSaveVersion/afCoordMigrated 即可让下次启动重放迁移（见 B5）→ 世界坐标二次位移。
    const env = {};
    const allowed = ['afSaveVersion', 'afCoordMigrated', 'afSpawnCount', 'afPlayerIdx']
      .filter(k => guardSaveKey(k, 'global', { val: 0 }, undefined, DEFAULT_LIMITS, env).allow);
    expect(allowed).toEqual([]); // 这些键必须全部拒写
  });

  it('C2 world 分支是黑名单：服务端专属世界键 afSeasonEventFired/metricData/agentLogData 不得被覆写', () => {
    // save-guard.ts:147 只挡 SERVER_OWNED_WORLD_KEYS（save-guard.ts:31-34 的 11 个），
    // 而事件幂等键 afSeasonEventFired（season-events.ts:83 同一天只触发一次）、
    // 派生指标 metricData、行为流水 agentLogData 都在 WORLD_KEYS 里且不在黑名单 →
    // 客户端清空幂等键即可重复领季节事件奖励，覆写 metricData 即可伪造统计。
    const env = {};
    const allowed = ['afSeasonEventFired', 'metricData', 'agentLogData']
      .filter(k => guardSaveKey(k, 'world', { hack: 1 }, undefined, DEFAULT_LIMITS, env).allow);
    expect(allowed).toEqual([]);
  });

  it('C3 超大值按 UTF-8 字节判定：900KB 中文不再通过 512KB「字节」上限', () => {
    // P0-5 修复：JSON.stringify(...).length 是 UTF-16 码元数，与「字节」语义差 3 倍（CJK）。
    const big = '啊'.repeat(300_000);                       // 300k 字符 = 900k 字节
    expect(Buffer.byteLength(JSON.stringify(big), 'utf8')).toBeGreaterThan(DEFAULT_LIMITS.maxValueBytes);
    const v = guardSaveKey('settingData', 'player', big, undefined, DEFAULT_LIMITS, {});
    expect(v.allow).toBe(false);
    expect(v.reason).toBe('oversized');
  });

  it('C4 瞬移拦截后缓存不被写入作弊坐标：同一坐标重发仍然被拦', () => {
    // P0-5 修复：缓存只记放行的权威坐标；被拒的坐标不进缓存，
    // 「发一次 4000px（拒）→ 再发同一坐标（距 0，放行）」两步绕过失效。
    const pos = (x: number) => ({ playerPos: { x, y: 0 }, sceneType: 1 });
    const t = 1_000;
    expect(guardTeleport('u9', pos(0), t, {}).allow).toBe(true);          // 首个样本
    const r1 = guardTeleport('u9', pos(4_000), t + 500, {});              // 4000px > 3000px 阈值
    expect(r1.allow).toBe(false);
    const r2 = guardTeleport('u9', pos(4_000), t + 1_000, {});            // 同一作弊坐标再来一次
    expect(r2.allow).toBe(false);
    // 权威坐标仍是第一个样本：从合法坐标继续小步移动不受影响
    expect(guardTeleport('u9', pos(100), t + 1_500, {}).allow).toBe(true);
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
  it('D1 同库两个 EventLog 实例：append 返回的 seq 与落库 seq 一致且无重号', () => {
    // P0-5 修复：seq 以落库为准（SELECT ... WHERE rowid = ?），
    // 第二个写入者拿到的 seq 与落库一致，读取侧连续无洞。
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

  it('D2 事件载荷接 schema 校验 + 部分更新：畸形事件不再把既有值洗成 null', () => {
    // P0-5 修复：append 用 EventSchemas 校验（不合 schema 告警留痕），
    // applyEvent 的 crop.watered 改部分更新 —— 缺字段不覆盖既有值。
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

  it('D5 structuredHash 与玩家 Map 插入顺序无关：同一逻辑状态同一哈希', () => {
    // P0-5 修复：players 域按 uid 排序 —— 线上按 join 顺序、回放按事件顺序，
    // 不再产生假警报（也不掩盖真分歧）。每个顺序用独立目录（同进程锁只挡跨进程）。
    const dir = tmpDir('hash-order');
    const mk = (order: string[]) => {
      const d = tmpDir('hash-order');
      const s = mkState(d);
      for (const uid of order) s.playersDb.set(uid, new Map<string, unknown>([['afTasks', { list: {}, done: {} }]]));
      return s;
    };
    expect(structuredHash(mk(['u1', 'u2']))).toBe(structuredHash(mk(['u2', 'u1'])));
  });

  it('D6 入村克隆的空壳 afTasks 不入哈希：回放不再永久漂移', () => {
    // P0-5 修复：afTasks 只有「有内容」的才进结构化哈希 —— 入村克隆的空壳
    // （{list:{},done:{}}）不入，真正的内容变化全部走 task.chain/task.progress 事件。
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
    live.ensurePlayerData('u9'); // 新玩家入村（无事件，克隆出空壳 afTasks）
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

  it('E2 同一 slot 被两个进程打开：第二个进程启动被拒（单实例锁，跨进程实测）', async () => {
    // P0-5 修复：slot 目录内 .af-instance.lock —— 真实起一个子进程持有锁，
    // 父进程再构造同一 slot 必须被拒（后写覆盖前写的静默丢档路径被物理封死）。
    const dir = tmpDir('two-writers');
    const stateTs = fileURLToPath(new URL('../../src/persistence/state.ts', import.meta.url));
    const marker = join(dir, 'child-ready');
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { pathToFileURL } = await import('node:url');
      const { WorldState } = await import(pathToFileURL(${JSON.stringify(stateTs)}).href);
      new WorldState({ savesDir: ${JSON.stringify(dir)}, seedFile: '', slot: ${SLOT}, farmLeft: 14, spawns: null, growDayMs: 600000 });
      const { writeFileSync } = await import('node:fs');
      writeFileSync(${JSON.stringify(marker)}, 'ready');
      await new Promise(r => setTimeout(r, 1500));
    `], { stdio: 'ignore' });
    try {
      // 等子进程持锁
      for (let i = 0; i < 100 && !existsSync(marker); i++) await new Promise(r => setTimeout(r, 50));
      expect(existsSync(marker)).toBe(true);
      expect(() => mkState(dir)).toThrow(/另一进程占用/); // 父进程被拒
      expect(existsSync(join(dir, `slot${SLOT}`, '.af-instance.lock'))).toBe(true);
    } finally {
      child.kill();
    }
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
