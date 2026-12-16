// test/unit/edge-plant-merge.test.ts —— 菜地清单按归属合并（防止客户端整桶覆盖全村作物）
//
// 背景：plantData 是全村共享桶。真实存档 slot3 里能看到客户端推的是 plantData_<uid>
// （整份清单），而服务端原本是 this.world.set(name, val) 直接替换 —— 任一玩家一次
// save 就能清空或改写所有人的作物。
// 修复：save-guard 对 plantData 走 mergePlantDataSave（按 owner 判定权限 + 新增限量）。
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import {
  guardSaveKey, mergePlantDataSave, PLANT_SAVE_MAX_NEW, DEFAULT_LIMITS,
} from '../../src/world/save-guard.ts';
import { WorldState } from '../../src/persistence/state.ts';
import { worldPlots, sowBlockedByOtherOwner } from '../../src/world/farm.ts';

const plant = (uId: number, owner?: string, growDay = 0) => ({
  uId, plantId: 2, x: uId, y: 1, hp: 10, farmType: 1, growDay, sownAt: 1000,
  ...(owner ? { owner } : {}),
});
const doc = (...scenes: Array<{ sceneType: number; plants: unknown[] }>) => ({ datas: scenes });

// 服务端现状：场景 2 有两株别人的 + 一株自己的；场景 3 有一株别人的
const serverState = () => doc(
  { sceneType: 2, plants: [plant(1, 'alice', 1), plant(2, 'bob', 2), plant(3, 'me', 0)] },
  { sceneType: 3, plants: [plant(9, 'bob', 4)] },
);
const plantsOf = (v: unknown, scene: number) =>
  (v as { datas: Array<{ sceneType: number; plants: Array<{ uId: number; growDay: number; owner?: string }> }> })
    .datas.find(d => d.sceneType === scene)!.plants;

describe('菜地合并：删不掉别人的植株', () => {
  it('攻击者提交空清单 -> 全村作物一株不少（原实现会被清空）', () => {
    const { value, stats } = mergePlantDataSave(serverState(), doc({ sceneType: 2, plants: [] }), 'attacker');
    expect(plantsOf(value, 2).map(p => p.uId)).toEqual([1, 2, 3]);
    expect(plantsOf(value, 3).map(p => p.uId)).toEqual([9]); // 客户端没提的场景也得留着
    expect(stats.kept).toBe(3); // 场景 2 的三株全部保留（场景 3 客户端未提交，整场景直接留着）
    expect(stats.accepted).toBe(0);
  });

  it('攻击者只提交自己那株 -> 别人的仍在（只删了有权限删的）', () => {
    const { value } = mergePlantDataSave(serverState(), doc({ sceneType: 2, plants: [] }), 'attacker');
    // attacker 不是 3 号的主人，所以 3 号也留着
    expect(plantsOf(value, 2).map(p => p.uId)).toEqual([1, 2, 3]);
  });

  it('自己的植株允许被删（原版收获流程不能卡死）', () => {
    const { value } = mergePlantDataSave(serverState(), doc({ sceneType: 2, plants: [] }), 'me');
    expect(plantsOf(value, 2).map(p => p.uId)).toEqual([1, 2]); // 3 号是我的，删掉了
  });
});

describe('菜地合并：改不动别人的植株', () => {
  it('攻击者把别人作物的 growDay 改成成熟 -> 服务端值原样保留', () => {
    const inc = doc({ sceneType: 2, plants: [plant(1, 'alice', 99), plant(2, 'bob', 99)] });
    const { value } = mergePlantDataSave(serverState(), inc, 'attacker');
    const plants = plantsOf(value, 2);
    expect(plants.find(p => p.uId === 1)!.growDay, 'alice 的作物不得被改成熟').toBe(1);
    expect(plants.find(p => p.uId === 2)!.growDay, 'bob 的作物不得被改成熟').toBe(2);
  });

  it('主人改自己的作物 -> 允许（客户端本地同步的正常路径）', () => {
    const inc = doc({ sceneType: 2, plants: [plant(3, 'me', 5)] });
    const { value } = mergePlantDataSave(serverState(), inc, 'me');
    expect(plantsOf(value, 2).find(p => p.uId === 3)!.growDay).toBe(5);
  });

  it('攻击者冒充 owner 字段也没用：以服务端记录的 owner 为准', () => {
    const inc = doc({ sceneType: 2, plants: [{ ...plant(1, 'attacker', 99) }] });
    const { value } = mergePlantDataSave(serverState(), inc, 'attacker');
    expect(plantsOf(value, 2).find(p => p.uId === 1)!.growDay).toBe(1);
  });
});

describe('菜地合并：新增限量与归属打标', () => {
  it('新增植株强制打上发送者 owner', () => {
    const inc = doc({ sceneType: 2, plants: [plant(1, 'alice', 1), plant(2, 'bob', 2), plant(3, 'me', 0), plant(77)] });
    const { value } = mergePlantDataSave(serverState(), inc, 'me');
    expect(plantsOf(value, 2).find(p => p.uId === 77)!.owner).toBe('me');
  });

  it(`一次 save 最多新增 ${PLANT_SAVE_MAX_NEW} 株（防批量刷地）`, () => {
    const many = Array.from({ length: 200 }, (_, i) => plant(1000 + i));
    // 带上自己的 3 号（否则它作为「主人缺席」会被合法删掉，干扰计数）
    const { value, stats } = mergePlantDataSave(serverState(), doc({ sceneType: 2, plants: [plant(3, 'me'), ...many] }), 'me');
    expect(stats.accepted).toBe(PLANT_SAVE_MAX_NEW + 1); // +1 = 自己那株的正常同步（不算新增）
    expect(stats.capped).toBe(200 - PLANT_SAVE_MAX_NEW);
    expect(plantsOf(value, 2)).toHaveLength(3 + PLANT_SAVE_MAX_NEW);
  });

  it('客户端独有场景按新增处理，同样限量', () => {
    const inc = doc({ sceneType: 99, plants: [plant(500)] });
    const { value } = mergePlantDataSave(serverState(), inc, 'me');
    expect(plantsOf(value, 99).map(p => p.uId)).toEqual([500]);
  });
});

// 设计口径（2026-12-16 与作者确认）：偷菜允许，替别人种地不允许。
describe('偷菜与「不能给别人种地」', () => {
  it('偷收后客户端残留的别人植株不得被复活成自己的作物', () => {
    // 场景：B 偷收了 A 的 1 号作物，服务端已删掉它，但 B 的本地清单还留着。
    const serverAfterSteal = doc({ sceneType: 2, plants: [plant(2, 'bob', 2)] }); // 1 号已被收走
    const thiefPayload = doc({ sceneType: 2, plants: [plant(1, 'alice', 3), plant(2, 'bob', 2)] });
    const { value, stats } = mergePlantDataSave(serverAfterSteal, thiefPayload, 'thief');
    expect(plantsOf(value, 2).map(p => p.uId), '别人的残留不能变成我的作物').toEqual([2]);
    expect(stats.dropped).toBe(1);
  });

  it('无主的老植株被客户端当作新增提交时仍可接收（兼容旧存档）', () => {
    const { value } = mergePlantDataSave(doc({ sceneType: 2, plants: [] }), doc({ sceneType: 2, plants: [plant(7)] }), 'me');
    expect(plantsOf(value, 2).find(p => p.uId === 7)!.owner).toBe('me');
  });

  it('自己植株的残留照常接收（正常的本地同步）', () => {
    const { value, stats } = mergePlantDataSave(doc({ sceneType: 2, plants: [] }), doc({ sceneType: 2, plants: [plant(8, 'me')] }), 'me');
    expect(plantsOf(value, 2).map(p => p.uId)).toEqual([8]);
    expect(stats.dropped).toBe(0);
  });

  it('播种归属规则：别人的地不能种，自己的/无主的可以', () => {
    // 用真实 WorldState 构建一块「alice 犁过的地」
    const dir = path.join(os.tmpdir(), 'af-sow-' + Math.random().toString(36).slice(2));
    const st = new WorldState({ savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 14, spawns: null, growDayMs: 600000, init: false });
    worldPlots(st).push({ x: 5, y: 5, plantUID: 0, farmType: 1, owner: 'alice' });
    expect(sowBlockedByOtherOwner(st, 5, 5, 'alice'), '自己的地可以种').toBeNull();
    expect(sowBlockedByOtherOwner(st, 5, 5, 'bob'), '别人的地不能替他种').toContain('alice');
    expect(sowBlockedByOtherOwner(st, 9, 9, 'bob'), '没犁过的公共土谁都能种').toBeNull();
    // 老存档里没有 owner 的 plot 视为无主
    worldPlots(st).push({ x: 6, y: 6, plantUID: 0, farmType: 1 });
    expect(sowBlockedByOtherOwner(st, 6, 6, 'bob'), '无主地谁都能种').toBeNull();
  });

  it('偷菜：别人的**成熟**作物可以被收走（这正是偷菜在协议上的形态）', () => {
    const cur = doc({ sceneType: 2, plants: [plant(1, 'alice', 2), plant(2, 'alice', 1)] });
    // 作物 2 号两天成熟：1 号熟了、2 号没熟
    const ctx = { cropDaysOf: () => 2 };
    const { value, stats } = mergePlantDataSave(cur, doc({ sceneType: 2, plants: [] }), 'thief', ctx);
    expect(plantsOf(value, 2).map(p => p.uId), '熟了能偷，没熟不能拔').toEqual([2]);
    expect(stats.stolen).toBe(1);
  });

  it('偷菜限量：一次 save 最多收 5 株别人的成熟作物，超出的原样保留', () => {
    const plants = Array.from({ length: 8 }, (_, i) => plant(10 + i, 'alice', 9));
    const { value, stats } = mergePlantDataSave(doc({ sceneType: 2, plants }), doc({ sceneType: 2, plants: [] }), 'thief', { cropDaysOf: () => 2 });
    expect(stats.stolen).toBe(5);
    expect(plantsOf(value, 2)).toHaveLength(3); // 8 - 5 = 3 株没被收走
  });

  it('不能给别人种地：新作物落在别人犁过的地上会被拒收', () => {
    const cur = doc({ sceneType: 2, plants: [] });
    const incoming = doc({ sceneType: 2, plants: [plant(30)] }); // 无主新株，但坐标落在 alice 的地上
    const { value, stats } = mergePlantDataSave(cur, incoming, 'bob', { plotOwnerOf: () => 'alice' });
    expect(plantsOf(value, 2)).toHaveLength(0);
    expect(stats.dropped).toBe(1);
    // 对照：种在自己的地上就没事
    const ok = mergePlantDataSave(cur, incoming, 'bob', { plotOwnerOf: () => 'bob' });
    expect(plantsOf(ok.value, 2).map(p => p.uId)).toEqual([30]);
  });

  it('人类玩家犁的地（客户端造的、无 owner）会被打上归属，规则才真正生效', () => {
    const farm = { plotDatas: [{ sceneType: 2, plots: [{ x: 5, y: 5, plantUID: 0 }, { x: 6, y: 6, owner: 'alice' }] }] };
    const v = guardSaveKey('farmData', 'world', farm, undefined, DEFAULT_LIMITS, {}, 'bob');
    const plots = (v.value as { plotDatas: Array<{ plots: Array<Record<string, unknown>> }> }).plotDatas[0].plots;
    expect(plots[0].owner, '无主的田块被犁的人认领').toBe('bob');
    expect(plots[1].owner, '已有归属绝不覆盖').toBe('alice');
    // 关掉打标
    const off = guardSaveKey('farmData', 'world', { plotDatas: [{ plots: [{ x: 1, y: 1 }] }] }, undefined, DEFAULT_LIMITS, { AF_PLOT_OWNER_STAMP: '0' }, 'bob');
    expect((off.value as { plotDatas: Array<{ plots: Array<Record<string, unknown>> }> }).plotDatas[0].plots[0].owner).toBeUndefined();
  });
});

describe('菜地合并：异常输入 fail-closed', () => {
  it('datas 不是数组 -> 原样保留服务端（畸形 save 不能清空全村）', () => {
    const cur = serverState();
    for (const bad of [{ datas: 'nope' }, { datas: null }, null, 'str', 42, []]) {
      const { value } = mergePlantDataSave(cur, bad, 'attacker') as { value: unknown };
      // [] 是合法空清单但没有任何场景 -> 服务端场景全部保留
      expect(plantsOf(value, 2).map(p => p.uId), `payload=${JSON.stringify(bad)}`).toEqual([1, 2, 3]);
    }
  });

  it('场景对象为 null / plants 非数组时不炸', () => {
    const { value } = mergePlantDataSave(serverState(), { datas: [null, { sceneType: 2, plants: 'x' }] }, 'me');
    expect(plantsOf(value, 2).map(p => p.uId)).toEqual([1, 2, 3]);
  });
});

describe('guardSaveKey 端到端：plantData 走合并而不是覆盖', () => {
  const cur = serverState();
  it('攻击者走 guard 仍被合并保护（allow=true 但 value 是合并结果）', () => {
    const v = guardSaveKey('plantData', 'world', doc({ sceneType: 2, plants: [] }), cur,
      DEFAULT_LIMITS, {}, 'attacker');
    expect(v.allow).toBe(true); // 不是「拒写」，是「合并」
    expect(plantsOf(v.value, 2).map(p => p.uId)).toEqual([1, 2, 3]);
    expect(v.detail).toContain('plant-merge');
  });

  it('回滚开关 AF_PLANT_SAVE_MERGE=0 -> 退回旧的整桶覆盖行为', () => {
    const payload = doc({ sceneType: 2, plants: [] });
    const v = guardSaveKey('plantData', 'world', payload, cur, DEFAULT_LIMITS, { AF_PLANT_SAVE_MERGE: '0' }, 'attacker');
    expect(v.allow).toBe(true);
    expect(v.value).toEqual(payload); // 旧行为：原样放行（说明开关真的能回滚）
  });

  it('不传 senderUid 时不做合并（保持对纯函数调用方的兼容）', () => {
    const payload = doc({ sceneType: 2, plants: [] });
    const v = guardSaveKey('plantData', 'world', payload, cur);
    expect(v.value).toEqual(payload);
  });

  it('可信模式 AF_TRUST_CLIENT_SAVE=1 优先于合并', () => {
    const payload = doc({ sceneType: 2, plants: [] });
    const v = guardSaveKey('plantData', 'world', payload, cur, DEFAULT_LIMITS, { AF_TRUST_CLIENT_SAVE: '1' }, 'attacker');
    expect(v.reason).toBe('trusted-mode');
    expect(v.value).toEqual(payload);
  });
});
