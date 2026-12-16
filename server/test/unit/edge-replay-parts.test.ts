// test/unit/edge-replay-parts.test.ts —— 分域哈希（门9 精确判定的基础）
//
// 背景：门9 原先只在 events=0 时报错，有事件时无论服务端权威域怎么漂都只打日志，
// 实际是瞎的。修法是把哈希拆成逐域摘要，让门9 能只对服务端自己管的域报警。
// 拆域的前提是「分域集合必须与总哈希的域集合一致」，否则会出现
// 「总哈希不一致但没有任何域漂移」这种无法归因的状态。本文件就是守这条不变量。
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { WorldState, type StateOpts } from '../../src/persistence/state.ts';
import { structuredHash, structuredHashParts } from '../../src/world/apply.ts';

function mk(opts: Partial<StateOpts> = {}): WorldState {
  const dir = path.join(os.tmpdir(), 'af-parts-' + Math.random().toString(36).slice(2));
  return new WorldState({
    savesDir: path.join(dir, 'saves'), seedFile: '', slot: 1, farmLeft: 14,
    spawns: null, growDayMs: 600000, init: false, ...opts,
  });
}

describe('structuredHashParts：域集合与总哈希一致', () => {
  it('恰好覆盖 structuredHash 用到的 8 个域（多一个或少一个都会让门9 失去归因能力）', () => {
    const parts = structuredHashParts(mk());
    expect(Object.keys(parts).sort()).toEqual([
      'afTasks', 'agentPos', 'claimsData', 'farmData', 'leaseData', 'plantData', 'socialData', 'sprinklerData',
    ]);
  });

  it('总哈希不一致 <=> 至少有一个域不一致（双向）', () => {
    const a = mk();
    const b = mk();
    expect(structuredHash(a)).toBe(structuredHash(b));
    expect(Object.entries(structuredHashParts(a)).filter(([k, v]) => v !== structuredHashParts(b)[k])).toHaveLength(0);

    // 只改一个服务端权威域
    a.world.set('claimsData', { datas: [{ id: 1 }] });
    expect(structuredHash(a)).not.toBe(structuredHash(b));
    const drift = Object.keys(structuredHashParts(a)).filter(k => structuredHashParts(a)[k] !== structuredHashParts(b)[k]);
    expect(drift).toEqual(['claimsData']);
  });

  it('未参与结构化哈希的键（如 knapData）漂移不会污染任何域', () => {
    const a = mk();
    const b = mk();
    a.playersDb.set('u1', new Map([['knapData', { props: [{ id: 1, num: 999 }] }]]));
    b.playersDb.set('u1', new Map([['knapData', { props: [{ id: 1, num: 1 }] }]]));
    expect(Object.keys(structuredHashParts(a)).filter(k => structuredHashParts(a)[k] !== structuredHashParts(b)[k])).toHaveLength(0);
  });
});

describe('structuredHashParts：afTasks 对 Map 插入顺序不敏感', () => {
  it('同一逻辑状态、不同插入顺序 -> 同一个 afTasks 域哈希', () => {
    const a = mk();
    const b = mk();
    a.playersDb.set('u2', new Map([['afTasks', { chains: [] }]]));
    a.playersDb.set('u1', new Map([['afTasks', { chains: [] }]]));
    b.playersDb.set('u1', new Map([['afTasks', { chains: [] }]]));
    b.playersDb.set('u2', new Map([['afTasks', { chains: [] }]]));
    expect(structuredHashParts(a).afTasks).toBe(structuredHashParts(b).afTasks);
  });

  it('没有 afTasks 的玩家不参与该域（背包漂移不制造持久漂移）', () => {
    const a = mk();
    const b = mk();
    a.playersDb.set('u9', new Map([['knapData', { props: [] }]]));
    expect(structuredHashParts(a).afTasks).toBe(structuredHashParts(b).afTasks);
  });
});

describe('structuredHashParts：逐域可定位', () => {
  it('同时漂两个域 -> 两个域都被点名（门9 能报出具体责任域）', () => {
    const a = mk();
    const b = mk();
    a.world.set('socialData', { pairs: { 'u1|u2': 10 } });
    a.world.set('leaseData', { leases: [{ uid: 'u1' }] });
    const drift = Object.keys(structuredHashParts(a)).filter(k => structuredHashParts(a)[k] !== structuredHashParts(b)[k]).sort();
    expect(drift).toEqual(['leaseData', 'socialData']);
  });

  it('agentPos 参与哈希（托管移动不可被回放静默丢失）', () => {
    const a = mk();
    const b = mk();
    a.agentPos.set('u1', { scene: 2, x: 100, y: 200 });
    const drift = Object.keys(structuredHashParts(a)).filter(k => structuredHashParts(a)[k] !== structuredHashParts(b)[k]);
    expect(drift).toEqual(['agentPos']);
  });
});
