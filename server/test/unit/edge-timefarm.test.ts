// test/unit/edge-timefarm.test.ts —— 时间/日程/体力/农业 边界猎虫（跨天补算、重复结算、作物刷收益）
//
// 关注面：src/world/{calendar,schedule,stamina,farm,festival,season-events,persona-drift}.ts
// 时间控制全部走「显式时间戳参数」或「把 afDayAnchor 平移到目标日」，不依赖真实时钟推进。
// 每个用例都写清「期望的物理事实」，断言失败即代表线上可复现的行为缺陷（file:line 见用例注释）。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { App } from '../../src/app.ts';
import type { NpcDef } from '../../src/types.ts';
import { WorldState, bucketOf, type StateOpts } from '../../src/persistence/state.ts';
import { openDb } from '../../src/persistence/db.ts';
import { EventLog } from '../../src/persistence/events.ts';
import { Tables, CROP_BY_PLANT_ID } from '../../src/world/tables.ts';
import { worldPlants, growPlants, sprinklerAutoWater } from '../../src/world/farm.ts';
import {
  weatherOf, seasonOf, ensureDayAnchor, currentGameDay, advanceGameDay,
  lastGameDaySeen, isStormVictim,
} from '../../src/world/calendar.ts';
import { activeSeasonEvents, seasonDayIndex, triggerSeasonEvents } from '../../src/world/season-events.ts';
import { recordFestivalScore, settleFestival, snapshotFestivalDecor } from '../../src/world/festival.ts';
import { applyDrift } from '../../src/world/persona-drift.ts';
import { loadPersonas } from '../../src/world/habits.ts';
import { gate, waitSecOf, FISH_COOLDOWN_MS } from '../../src/world/stamina.ts';
import { gameHourOf, runNpcSchedules, npcDecision, villagePois } from '../../src/world/schedule.ts';

const dirs: string[] = [];
function harness(growDayMs = 1000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-edgetf-'));
  dirs.push(dir);
  const tables = new Tables(path.join(dir, 'data'));
  const opts: StateOpts = { savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 14, spawns: null, growDayMs, init: false };
  const state = new WorldState(opts);
  const db = openDb(path.join(dir, 'events.db'));
  const log = new EventLog(db, { snapshotEvery: 5000, getState: () => state, stateOpts: opts });
  log.init();
  log.takeSnapshot();
  const app = { state, tables, db, log } as unknown as App;
  return { dir, app, state, db, log, tables, opts };
}
afterAll(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

const pm = (state: WorldState, uid: string) => {
  if (!state.playersDb.has(uid)) state.playersDb.set(uid, new Map());
  return state.playersDb.get(uid)!;
};
/** 背包里的某物品数量（id=1 是金币） */
function knapNum(state: WorldState, uid: string, itemId = 1): number {
  const kn = state.playersDb.get(uid)?.get('knapData') as { props?: Array<{ id: number; num?: number }> } | undefined;
  return kn?.props?.find(p => p.id === itemId)?.num ?? 0;
}
/** 一株玩家作物（字段与 ws.ts:1488 / apply.ts:64 的实际播种记录一致：没有 owner） */
function crop(state: WorldState, o: { uId: number; plantId: number; x: number; y: number; sownAt: number; growDay?: number; owner?: string }) {
  const rec: Record<string, unknown> = { uId: o.uId, plantId: o.plantId, x: o.x, y: o.y, hp: 10, farmType: 1, growDay: o.growDay ?? 0, sownAt: o.sownAt };
  if (o.owner !== undefined) rec.owner = o.owner;
  worldPlants(state).push(rec as never);
  return rec;
}
const REAL_SEASON_EVENTS = path.resolve(process.cwd(), '../data/season-events.json');

// ---------------------------------------------------------------- 历法日推进
describe('历法：跨天补算', () => {
  it('停服 3 天上线：只为 3 个新日各结算一次，作物按真实年龄成长（不多算、不只算一天）', () => {
    const g = 1000;
    const h = harness(g);
    // 第 5/6/7 天都是 clear（weatherOf 已核实），排除雨雪的生长修正干扰
    expect([5, 6, 7].map(weatherOf)).toEqual(['clear', 'clear', 'clear']);
    h.state.globals.set('afDayAnchor', { val: 0 });
    h.state.globals.set('afLastGameDay', { val: 4 });
    // 两株 4 天作物：一株在「上次在线」那天(4)种下，一株在停机期间(6)种下
    crop(h.state, { uId: 1, plantId: 8, x: 5, y: 5, sownAt: 4 * g });
    crop(h.state, { uId: 2, plantId: 8, x: 6, y: 5, sownAt: 6 * g });

    const r = advanceGameDay(h.app, 7 * g);
    expect(r.advanced).toBe(true);
    expect(r.day).toBe(7);
    // 日效应按日逐个结算，不缺不多
    const days = h.log.since(0).filter(e => e.type === 'calendar.day').map(e => (e.payload as { day: number }).day);
    expect(days).toEqual([5, 6, 7]);
    expect(lastGameDaySeen(h.state)).toBe(7);

    const plants = growPlants(h.state, 7 * g);
    const byId = new Map(plants.map(p => [p.uId, p]));
    expect(byId.get(1)!.growDay).toBe(3); // 4->7 正好 3 天，未被按日重复累加
    expect(byId.get(2)!.growDay).toBe(1);
    // 同刻再推进幂等
    expect(advanceGameDay(h.app, 7 * g).advanced).toBe(false);
    expect(h.log.since(0).filter(e => e.type === 'calendar.day').length).toBe(3);
    h.db.close();
  });
});

describe('历法：系统时间回拨/跳前', () => {
  it.fails('时钟回拨后日历不再推进（seen 锁死），追不回被跳过的日效应', () => {
    const g = 1000;
    const t0 = 1_000_000;
    const h = harness(g);
    ensureDayAnchor(h.state, t0);
    expect(advanceGameDay(h.app, t0 + 30 * g).day).toBe(30);
    // 时间回拨（NTP 校正 / 虚机时钟跳变）
    const back = advanceGameDay(h.app, t0);
    expect(back.advanced).toBe(false);
    // 回拨后真实时间又走了一周，日历仍应继续推进（重新锚定），实际永远落后于 afLastGameDay
    const after = advanceGameDay(h.app, t0 + 7 * g);
    expect(after.advanced).toBe(true); // calendar.ts:113 `if (cur <= seen) return` 把日历永久冻在 30
    expect(after.day).toBe(7);
    h.db.close();
  });

  it.fails('growDayMs=0 时天数/生长天数退化为 Infinity/NaN（除零无保护）', () => {
    const h = harness(0);
    ensureDayAnchor(h.state, 1000);
    const day = currentGameDay(h.state, 999_999);
    expect(Number.isFinite(day)).toBe(true); // calendar.ts:82 除以 growDayMsValue()，0 时得 Infinity
    // 生长：0/0 得 NaN，>0/0 得 Infinity -> Math.min(days, ...) 直接成熟
    crop(h.state, { uId: 1, plantId: 8, x: 5, y: 5, sownAt: 999_999 });
    const p = growPlants(h.state, 999_999)[0];
    expect(Number.isFinite(p.growDay)).toBe(true); // farm.ts:102 无 gday>0 校验 -> NaN
    h.db.close();
  });
});

// ---------------------------------------------------------------- 作物生长周期
describe('作物生长：雪天/洒水器的时间修正', () => {
  it.fails('雪天把 sownAt 推到未来，growPlants 算出负生长天数（-1 天）', () => {
    const g = 1000;
    const h = harness(g);
    // day 30 是冬季雪天；小麦(plantId 1)在冬季白名单内 -> 走「减速」分支
    expect(seasonOf(30)).toBe('winter');
    expect(weatherOf(30)).toBe('snow');
    h.state.globals.set('afDayAnchor', { val: 0 });
    h.state.globals.set('afLastGameDay', { val: 29 });
    crop(h.state, { uId: 1, plantId: 1, x: 5, y: 5, sownAt: 30 * g });
    advanceGameDay(h.app, 30 * g);
    const p = worldPlants(h.state)[0];
    expect(p.sownAt).toBe(30 * g + g * 0.5); // calendar.ts:153 直接把播种时刻往后推 0.5 天
    // 收获门（ws.ts:1510）读的是 growPlants 的重算值：负数天
    expect(growPlants(h.state, 30 * g)[0].growDay).toBeGreaterThanOrEqual(0); // 实际 -1（farm.ts:102 未钳下界）
    h.db.close();
  });

  it.fails('洒水器单次调用推进整整 1 天，与经过时间无关；同刻连续两次即 2 天', () => {
    const g = 1000;
    const h = harness(g);
    h.state.world.set('sprinklerData', [{ x: 5, y: 5, level: 1 }]);
    crop(h.state, { uId: 1, plantId: 2, x: 5, y: 5, sownAt: Date.now() }); // 玉米 3 天
    const r1 = sprinklerAutoWater(h.state, h.tables);
    expect(r1.watered).toBe(1);
    expect(worldPlants(h.state)[0].growDay).toBe(1);
    // 同一毫秒再调一次（index.ts:84-90 每 5 分钟一次，growDayMs=10min 时每个游戏日两次）
    sprinklerAutoWater(h.state, h.tables);
    expect(worldPlants(h.state)[0].growDay).toBeLessThanOrEqual(1); // 实际 2（farm.ts:125 无条件 -1 天）
    h.db.close();
  });

  it('同一株被两台洒水器覆盖时只结算一次（已修复：按植株去重）', () => {
    const g = 1000;
    const h = harness(g);
    // 两台不同格子的洒水器（place 只挡同格重复，ws.ts:1617）覆盖面重叠到同一株
    h.state.world.set('sprinklerData', [{ x: 5, y: 5, level: 1 }, { x: 6, y: 5, level: 1 }]);
    crop(h.state, { uId: 1, plantId: 2, x: 5, y: 5, sownAt: Date.now() });
    const r = sprinklerAutoWater(h.state, h.tables);
    expect(r.watered).toBe(1); // 明细里同一株只记一次
    expect(worldPlants(h.state)[0].growDay).toBe(1); // 两台重叠覆盖也只推进 1 天，不是 2
    h.db.close();
  });

  it('成熟天数有上限：超龄作物不会继续累加 growDay', () => {
    const g = 1000;
    const h = harness(g);
    crop(h.state, { uId: 1, plantId: 1, x: 5, y: 5, sownAt: 1 }); // 小麦 2 天
    const p = growPlants(h.state, 100 * g)[0];
    expect(p.growDay).toBe(CROP_BY_PLANT_ID.get(1)!.days);
    h.db.close();
  });

  it.fails('sownAt 为 0 的植株被当成「未播种」静默跳过：永不生长、永远收不了', () => {
    const g = 1000;
    const h = harness(g);
    crop(h.state, { uId: 1, plantId: 1, x: 5, y: 5, sownAt: 0 });
    const p = growPlants(h.state, 100 * g)[0];
    expect(p.growDay).toBe(CROP_BY_PLANT_ID.get(1)!.days); // farm.ts:99 `!p.sownAt` 把 0 当作未播种
    h.db.close();
  });
});

// ---------------------------------------------------------------- 风暴损毁与保险
describe('风暴损毁 / 次日保险', () => {
    it('播种带 owner：风暴毁掉的作物次日能拿到保险赔付（已修复）', () => {
    const g = 1000;
    const nowBase = 50_000_000;
    const h = harness(g);
    // 找一个风暴日 S 且 S+1 非风暴；取该日的必毁 uId
    let S = 0;
    for (let d = 1; d < 400; d++) if (weatherOf(d) === 'storm' && weatherOf(d + 1) !== 'storm') { S = d; break; }
    let victim = 0;
    for (let u = 1; u < 500 && !victim; u++) if (isStormVictim(S, u)) victim = u;
    h.state.globals.set('afDayAnchor', { val: nowBase - (S - 1) * g });
    h.state.globals.set('afLastGameDay', { val: S - 1 });
    pm(h.state, 'u1');
    // 真实播种路径（ws.ts 的 act plant / apply.ts 的 plant.sown 重放）现在都会写 owner
    const p = crop(h.state, { uId: victim, plantId: 8, x: 5, y: 5, sownAt: nowBase + g, owner: 'u1' });
    expect(p.owner).toBe('u1');

    advanceGameDay(h.app, nowBase + g); // S：损毁
    expect(worldPlants(h.state).length).toBe(0);
    const rec = h.state.globals.get('afLastStorm') as { val: { day: number; victims: Array<{ uId: number; owner: string }> } };
    expect(rec.val.victims[0].owner, '损毁名单必须带得上归属').toBe('u1');

    advanceGameDay(h.app, nowBase + 2 * g); // S+1：赔付日
    expect(h.log.since(0).filter(e => e.type === 'crop.insurance').length, '保险不再是死代码').toBe(1);
    expect(knapNum(h.state, 'u1')).toBe(10);
    h.db.close();
  });

  it.fails('历史无 owner 的老作物被风暴毁掉后仍不会赔付（向后兼容的已知缺口）', () => {
    const g = 1000;
    const nowBase = 50_000_000;
    const h = harness(g);
    let S = 0;
    for (let d = 1; d < 400; d++) if (weatherOf(d) === 'storm' && weatherOf(d + 1) !== 'storm') { S = d; break; }
    let victim = 0;
    for (let u = 1; u < 500 && !victim; u++) if (isStormVictim(S, u)) victim = u;
    h.state.globals.set('afDayAnchor', { val: nowBase - (S - 1) * g });
    h.state.globals.set('afLastGameDay', { val: S - 1 });
    pm(h.state, 'u1');
    crop(h.state, { uId: victim, plantId: 8, x: 5, y: 5, sownAt: nowBase + g }); // 老存档形态：无 owner
    advanceGameDay(h.app, nowBase + g);
    advanceGameDay(h.app, nowBase + 2 * g);
    // calendar.ts:133 `if (v.owner)` 为假 -> 不赔付。要补只能靠启动时按位置/时间回填归属。
    expect(h.log.since(0).filter(e => e.type === 'crop.insurance').length).toBe(1);
    h.db.close();
  });

  it('对照组：植株带 owner 时次日保险正常赔付（证明缺陷只在 owner 缺失）', () => {
    const g = 1000;
    const nowBase = 60_000_000;
    const h = harness(g);
    let S = 0;
    for (let d = 1; d < 400; d++) if (weatherOf(d) === 'storm' && weatherOf(d + 1) !== 'storm') { S = d; break; }
    let victim = 0;
    for (let u = 1; u < 500 && !victim; u++) if (isStormVictim(S, u)) victim = u;
    h.state.globals.set('afDayAnchor', { val: nowBase - (S - 1) * g });
    h.state.globals.set('afLastGameDay', { val: S - 1 });
    pm(h.state, 'u1');
    crop(h.state, { uId: victim, plantId: 8, x: 5, y: 5, sownAt: nowBase + g, owner: 'u1' });
    advanceGameDay(h.app, nowBase + g);
    advanceGameDay(h.app, nowBase + 2 * g);
    expect(knapNum(h.state, 'u1')).toBe(10);
    h.db.close();
  });

  it.fails('连续两个风暴日：第 1 天的受损作物保险被覆盖丢弃（注释承诺的「顺延」未实现）', () => {
    const g = 1000;
    const nowBase = 80_000_000;
    const h = harness(g);
    // day 674 / 675 是连续风暴日，676 不是风暴（= 赔付日）
    const S = 674;
    expect(weatherOf(S)).toBe('storm');
    expect(weatherOf(S + 1)).toBe('storm');
    expect(weatherOf(S + 2)).not.toBe('storm');
    const v674: number[] = [];
    const v675: number[] = [];
    for (let u = 1; u <= 200; u++) { if (isStormVictim(S, u)) v674.push(u); if (isStormVictim(S + 1, u)) v675.push(u); }
    const u1 = v674.find(u => !v675.includes(u))!;
    const u2 = v675.find(u => !v674.includes(u))!;
    expect(u1).toBeGreaterThan(0);
    expect(u2).toBeGreaterThan(0);

    h.state.globals.set('afDayAnchor', { val: nowBase - (S - 1) * g });
    h.state.globals.set('afLastGameDay', { val: S - 1 });
    pm(h.state, 'uA'); pm(h.state, 'uB');
    crop(h.state, { uId: u1, plantId: 8, x: 5, y: 5, sownAt: nowBase + g, owner: 'uA' });
    crop(h.state, { uId: u2, plantId: 8, x: 6, y: 5, sownAt: nowBase + g, owner: 'uB' });

    advanceGameDay(h.app, nowBase + g);      // S：u1 被毁，记 {day:S}
    advanceGameDay(h.app, nowBase + 2 * g);  // S+1：又是风暴 -> 不赔，记录被覆盖为 {day:S+1}
    const rec = h.state.globals.get('afLastStorm') as { val: { day: number; victims: Array<{ owner: string }> } };
    expect(rec.val.day).toBe(S + 1);
    advanceGameDay(h.app, nowBase + 3 * g);  // S+2：只赔 S+1 的受害者
    expect(knapNum(h.state, 'uB')).toBe(10);
    expect(knapNum(h.state, 'uA')).toBe(10); // 实际 0：S 日受害者被静默吞掉（calendar.ts:129-157）
    h.db.close();
  });
});

// ---------------------------------------------------------------- 季节事件线
describe('季节事件线：季内日序号与去重', () => {
  it.fails('季首日被算成「季内第 10 天」：春播(1-3) 在春季第一天不触发', () => {
    const doc = JSON.parse(fs.readFileSync(REAL_SEASON_EVENTS, 'utf8')) as { events: Array<{ id: string; season: string; dayFrom: number; dayTo: number; weather: string | null }> };
    const tables = { seasonEvents: doc } as unknown as Tables;
    // 历法：spring 覆盖 day 0..9（day%10==0 起季，day%10==9 为季末日/节日）
    expect(seasonOf(0)).toBe('spring');
    // 季首日应当看得到「春播」（季内第 1-3 天）
    const first = activeSeasonEvents(tables, 0, weatherOf(0)).map(e => e.id);
    expect(first).toContain('sp-plant');
    expect(first).not.toContain('sp-fair'); // 「春花会前夜」(8-10) 不该在季首日出现
    expect(seasonDayIndex(0)).toBe(1); // season-events.ts:55 ((day-1)%10)+1 -> 实际 10
  });

  it.fails('区间 8-10 的事件在同一季触发两次，而季末日（节日当天）被去重吞掉', () => {
    const h = harness(1000);
    const doc = JSON.parse(fs.readFileSync(REAL_SEASON_EVENTS, 'utf8')) as { events: unknown[] };
    const tables = { seasonEvents: doc } as unknown as Tables;
    const fired: Array<{ day: number; ids: string[] }> = [];
    for (let d = 40; d <= 49; d++) { // 第二个春季：day 40..49
      const out = triggerSeasonEvents(h.state, tables, d, weatherOf(d), d * 1000);
      if (out.length) fired.push({ day: d, ids: out.map(e => e.id) });
    }
    const spFairDays = fired.filter(f => f.ids.includes('sp-fair')).map(f => f.day);
    // 「同一事件一个赛季只触发一次」(season-events.ts:78) 且应落在季末日（节日当天，day 49）
    expect(spFairDays.length).toBe(1); // 实际两次（40 与 48：季节序号 floor((day-1)/10) 跨档）
    expect(spFairDays[0]).toBe(49);
    h.db.close();
  });
});

// ---------------------------------------------------------------- 节日集市
describe('节日集市：赛事状态与结算', () => {
    it('afFestivalContest 已登记世界桶：落盘/回读不变（重启不再丢赛事分数）', () => {
    const h = harness(1000);
    h.state.globals.set('afDayAnchor', { val: 0 });
    recordFestivalScore(h.app, 'u1', 10, 'decor', 9 * 1000); // day 9 = 春花会（装饰赛）
    expect(h.state.world.get('afFestivalContest')).toBeTruthy();
    // 根因已修：WORLD_KEYS 补登 afFestivalContest（festival.ts:52 用 const BUCKET = … 绕过审计门）
    expect(bucketOf('afFestivalContest')[0]).toBe('world');
    h.state.persist();
    // 重启读盘。注意：harness 首建用 init:false（不碰文件），重载必须显式 init:true，
    // 否则构造器直接 return，world 恒为空 —— 那是测试自身的假阳性。
    const reloaded = new WorldState({ ...h.opts, savesDir: h.opts.savesDir, init: true });
    expect(reloaded.world.get('afFestivalContest'), '重启后赛事分数必须还在').toBeTruthy();
    h.db.close();
  });

  it.fails('装饰赛快照不是幂等（注释称「取最大」，实为累加）：两次快照分数翻倍', () => {
    const h = harness(1000);
    h.state.globals.set('afDayAnchor', { val: Date.now() - 9 * 1000 }); // 落在 day 9（春花会）
    pm(h.state, 'u1');
    h.tables.decor.push({ id: 5, name: '测试椅', category: 'furniture', price: 10, points: 10 });
    h.state.world.set('decorData', [{ owner: 'u1', decorId: 5, x: 10, y: 10, house: 2 }]);
    snapshotFestivalDecor(h.app);
    snapshotFestivalDecor(h.app);
    const c = h.state.world.get('afFestivalContest') as { scores: Record<string, number> };
    expect(c.scores['u1']).toBe(10); // 实际 20（festival.ts:80 每次快照都 += 庭院分）
    h.db.close();
  });

  it('正常结算：节日次日发奖（冠军 500 + 亚军 20%），二次结算 no-op', () => {
    const h = harness(1000);
    h.state.globals.set('afDayAnchor', { val: 0 });
    pm(h.state, 'u1'); pm(h.state, 'u2');
    recordFestivalScore(h.app, 'u1', 10, 'decor', 9 * 1000);
    recordFestivalScore(h.app, 'u2', 4, 'decor', 9 * 1000);
    expect(settleFestival(h.app, 9 * 1000)).toBeNull(); // 当天不结算
    const r = settleFestival(h.app, 10 * 1000);
    expect(r?.winner).toBe('u1');
    expect(knapNum(h.state, 'u1')).toBe(500);
    expect(knapNum(h.state, 'u2')).toBe(100);
    expect(settleFestival(h.app, 10 * 1000)).toBeNull(); // 幂等
    expect(knapNum(h.state, 'u1')).toBe(500);
    h.db.close();
  });

  it.fails('停服跨过节日次日：奖励永不发放，赛事桶永久残留', () => {
    const h = harness(1000);
    h.state.globals.set('afDayAnchor', { val: 0 });
    pm(h.state, 'u1');
    recordFestivalScore(h.app, 'u1', 10, 'decor', 9 * 1000);
    // 停机两天后一次补算（advanceGameDay 会把 10/11 一次跑完，随后才调 settleFestival）
    expect(settleFestival(h.app, 11 * 1000)).not.toBeNull(); // festival.ts:90 `c.day !== prevDay` 直接丢弃
    expect(h.state.world.get('afFestivalContest')).toBeNull();
    expect(knapNum(h.state, 'u1')).toBe(500);
    h.db.close();
  });
});

// ---------------------------------------------------------------- 人设漂移
describe('人设分值漂移：边界钳制', () => {
  it.fails('钳制只回滚一次：饱和后累积器无限增长，反向事件对分值无效', () => {
    const h = harness(1000);
    const cards = loadPersonas(h.state.dataDir || '');
    const card = cards.find(c => (c.scores['善'] ?? 99) < 10 && (c.scores['善'] ?? -99) > -10)!;
    expect(card).toBeTruthy();
    const base = card.scores['善'];
    h.state.globals.set('afCardAssign', { val: { u1: card.id } });
    for (let i = 0; i < 25; i++) applyDrift(h.state, 'social.gift', 'u1', { num: 10 });
    const accum = (h.state.globals.get('afPersonaDrift') as { val: Record<string, Record<string, number>> }).val['u1']['善'];
    // 到顶后增量应被丢弃（persona-drift.ts:259-263 自述「回滚累积器」），故上界是 10-base
    expect(accum).toBeLessThanOrEqual(10 - base); // 实际 25：一路涨到无界
    // 于是单次反向事件也毫无效果（有效值仍被钳在 10）
    applyDrift(h.state, 'malice.steal', 'u1', {});
    const after = (h.state.globals.get('afPersonaDrift') as { val: Record<string, Record<string, number>> }).val['u1']['善'];
    expect(Math.min(10, base + after)).toBe(9); // 期望：饱和后的第一次反向事件必须让分值降到 9
    h.db.close();
  });
});

// ---------------------------------------------------------------- 日程
describe('NPC 日程', () => {
  // id=2：偶数且非 4 的倍数 -> 13-17 时「劳作」在河边，18-20 时「傍晚闲逛」也在河边
  const npc: NpcDef = { id: 2, name: '乙' } as NpcDef;

  it.fails('只变 activity 不变坐标时不广播：每天 18:00 的「劳作->傍晚闲逛」被吞，标签停在劳作', () => {
    const g = 240_000;
    const t0 = 5_000_000;
    const h = harness(g);
    (h.app as unknown as { dataDir?: string }).dataDir = undefined;
    h.state.globals.set('afDayAnchor', { val: t0 });
    h.tables.npcs = [npc];
    expect(weatherOf(5)).toBe('clear');
    const t17 = t0 + 5 * g + 17 * 10_000; // day5 17:00 劳作（河边）
    const t18 = t0 + 5 * g + 18 * 10_000; // day5 18:00 傍晚闲逛（河边，同一格）
    expect(gameHourOf(h.state, t17)).toEqual({ day: 5, hour: 17 });
    expect(gameHourOf(h.state, t18)).toEqual({ day: 5, hour: 18 });
    const pois = villagePois(h.app);
    const d17 = npcDecision(npc, { day: 5, hour: 17, weather: 'clear', festival: null }, pois);
    const d18 = npcDecision(npc, { day: 5, hour: 18, weather: 'clear', festival: null }, pois);
    expect([d17.x, d17.y]).toEqual([d18.x, d18.y]);
    expect(d17.activity).not.toBe(d18.activity);
    expect(runNpcSchedules(h.app, t17)).toBe(1);
    // 坐标没变但活动变了：应当照着 broadcast/落事件（客户端与 observe 都只认这个字段）
    expect(runNpcSchedules(h.app, t18)).toBe(1); // 实际 0（schedule.ts:119 只比 x/y/scene）
    expect(h.state.npcSched.get(String(npc.id))!.activity).toBe(d18.activity);
    h.db.close();
  });

  it('23:59→00:00：跨日交界 hour 归零、day 进位，hour 恒在 0..23', () => {
    const g = 240_000;
    const t0 = 2_000_000;
    const h = harness(g);
    h.state.globals.set('afDayAnchor', { val: t0 });
    const last = gameHourOf(h.state, t0 + g - 1);
    const next = gameHourOf(h.state, t0 + g);
    expect(last).toEqual({ day: 0, hour: 23 });
    expect(next).toEqual({ day: 1, hour: 0 });
    for (let i = 0; i <= 24; i++) {
      const hh = gameHourOf(h.state, t0 + Math.round(i * g / 24));
      expect(hh.hour).toBeGreaterThanOrEqual(0);
      expect(hh.hour).toBeLessThanOrEqual(23);
    }
    h.db.close();
  });
});

// ---------------------------------------------------------------- 体力（采集冷却门）
describe('体力门：时间回拨与重复尝试', () => {
  it('冷却内反复尝试既不放行也不刷新计时器（不能靠重试刷产出）', () => {
    const h = harness(1000);
    const t0 = 10_000_000;
    expect(gate(h.state, 'u1', 'fish', FISH_COOLDOWN_MS, t0).ok).toBe(true);
    for (let i = 1; i <= 5; i++) expect(gate(h.state, 'u1', 'fish', FISH_COOLDOWN_MS, t0 + i * 1000).ok).toBe(false);
    // 计时器仍是第一次的时间
    expect(waitSecOf(h.state, 'u1', 'fish', FISH_COOLDOWN_MS, t0 + 5000)).toBe(Math.ceil((FISH_COOLDOWN_MS - 5000) / 1000));
    expect(gate(h.state, 'u1', 'fish', FISH_COOLDOWN_MS, t0 + FISH_COOLDOWN_MS).ok).toBe(true);
    h.db.close();
  });

  it('时钟回拨到上次记录之前：剩余秒数超过冷却上限（门锁死到真实时间追上）', () => {
    const h = harness(1000);
    const t0 = 10_000_000;
    gate(h.state, 'u1', 'mine', 90_000, t0);
    // 时间回拨 1 小时：wait 变成 90s + 3600s，且记录不会被清理
    const w = waitSecOf(h.state, 'u1', 'mine', 90_000, t0 - 3_600_000);
    expect(w).toBe(Math.ceil((90_000 + 3_600_000) / 1000));
    expect(gate(h.state, 'u1', 'mine', 90_000, t0 - 3_600_000).ok).toBe(false);
    h.db.close();
  });
});
