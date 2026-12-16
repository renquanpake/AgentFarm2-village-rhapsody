// test/unit/edge-owner-backfill.test.ts —— 归属回填迁移（v5 -> v6）
//
// 背景：老存档里的植株/田块没有 owner，导致两条规则失效 ——
//   「不能给别人种地」判不出来（田块无主 = 谁都能种）、风暴保险不赔（if (v.owner) 恒假）。
// 回填用存档里已有的关联关系反推，不瞎猜；推不出来的一律保持无主。
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { WorldState, type StateOpts } from '../../src/persistence/state.ts';

type Plant = { uId: number; plantId?: number; x: number; y: number; owner?: string };
type Plot = { x: number; y: number; plantUID?: number; owner?: string };

function mk(plants: Plant[], plots: Plot[]): WorldState {
  const dir = path.join(os.tmpdir(), 'af-backfill-' + Math.random().toString(36).slice(2));
  const opts: StateOpts = {
    savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 14,
    spawns: null, growDayMs: 600000, init: false,
  };
  const st = new WorldState(opts);
  st.world.set('plantData', { datas: [{ sceneType: 2, plants }] });
  st.world.set('farmData', { plotDatas: [{ sceneType: 2, plots }] });
  return st;
}
const plantsOf = (st: WorldState) =>
  (st.world.get('plantData') as { datas: Array<{ plants: Plant[] }> }).datas[0].plants;
const plotsOf = (st: WorldState) =>
  (st.world.get('farmData') as { plotDatas: Array<{ plots: Plot[] }> }).plotDatas[0].plots;

describe('归属回填：趟 1 —— 田块从它上面的作物取主', () => {
  it('无主田块 + 有主作物 -> 田块归该主', () => {
    const st = mk([{ uId: 1, x: 5, y: 5, owner: 'alice' }], [{ x: 5, y: 5, plantUID: 1 }]);
    st.backfillOwner();
    expect(plotsOf(st)[0].owner).toBe('alice');
  });

  it('田块已有主 -> 绝不覆盖', () => {
    const st = mk([{ uId: 1, x: 5, y: 5, owner: 'alice' }], [{ x: 5, y: 5, plantUID: 1, owner: 'bob' }]);
    st.backfillOwner();
    expect(plotsOf(st)[0].owner, '已有归属是更高可信度的信息').toBe('bob');
  });

  it('田块上没有作物（plantUID=0）-> 保持无主，不瞎猜', () => {
    const st = mk([], [{ x: 9, y: 9, plantUID: 0 }]);
    st.backfillOwner();
    expect(plotsOf(st)[0].owner).toBeUndefined();
  });
});

describe('归属回填：趟 2 —— 作物从它脚下的地取主', () => {
  it('无主作物 + 有主田块 -> 作物归该主', () => {
    const st = mk([{ uId: 2, x: 6, y: 6 }], [{ x: 6, y: 6, plantUID: 2, owner: 'bob' }]);
    st.backfillOwner();
    expect(plantsOf(st)[0].owner).toBe('bob');
  });

  it('两趟收敛：作物有主 -> 田块得主 -> 同格另一株无主作物也得主', () => {
    const st = mk(
      [{ uId: 1, x: 7, y: 7, owner: 'carol' }, { uId: 2, x: 7, y: 7 }],
      [{ x: 7, y: 7, plantUID: 1 }],
    );
    st.backfillOwner();
    expect(plotsOf(st)[0].owner).toBe('carol');
    expect(plantsOf(st)[1].owner, '趟 2 用趟 1 刚补出来的田块归属').toBe('carol');
  });

  it('既无主又无关联 -> 保持无主（公共地/野生植物不硬塞给谁）', () => {
    const st = mk([{ uId: 3, x: 1, y: 1 }], []);
    st.backfillOwner();
    expect(plantsOf(st)[0].owner).toBeUndefined();
  });
});

describe('归属回填：幂等与健壮性', () => {
  it('重复调用不改变结果', () => {
    const st = mk([{ uId: 1, x: 5, y: 5, owner: 'alice' }], [{ x: 5, y: 5, plantUID: 1 }]);
    st.backfillOwner();
    const first = JSON.stringify([plantsOf(st), plotsOf(st)]);
    st.backfillOwner();
    expect(JSON.stringify([plantsOf(st), plotsOf(st)])).toBe(first);
  });

  it('没有 plantData/farmData 时安全返回', () => {
    const dir = path.join(os.tmpdir(), 'af-backfill-empty-' + Math.random().toString(36).slice(2));
    const st = new WorldState({ savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 14, spawns: null, growDayMs: 600000, init: false });
    expect(() => st.backfillOwner()).not.toThrow();
  });

  it('结构异常（datas 非数组 / 元素为 null）不抛错', () => {
    const st = mk([], []);
    st.world.set('plantData', { datas: [null, { sceneType: 2, plants: [null, { uId: 1, x: 5, y: 5, owner: 'x' }] }] } as never);
    st.world.set('farmData', { plotDatas: 'nope' } as never);
    expect(() => st.backfillOwner()).not.toThrow();
  });
});
