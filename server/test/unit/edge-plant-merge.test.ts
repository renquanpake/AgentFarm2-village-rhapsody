// test/unit/edge-plant-merge.test.ts —— 菜地清单按归属合并（防止客户端整桶覆盖全村作物）
//
// 背景：plantData 是全村共享桶。真实存档 slot3 里能看到客户端推的是 plantData_<uid>
// （整份清单），而服务端原本是 this.world.set(name, val) 直接替换 —— 任一玩家一次
// save 就能清空或改写所有人的作物。
// 修复：save-guard 对 plantData 走 mergePlantDataSave（按 owner 判定权限 + 新增限量）。
import { describe, it, expect } from 'vitest';
import {
  guardSaveKey, mergePlantDataSave, PLANT_SAVE_MAX_NEW, DEFAULT_LIMITS,
} from '../../src/world/save-guard.ts';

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
