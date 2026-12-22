// test/unit/edge-navigation.test.ts —— 导航与碰撞「边界猎虫」回归
// 覆盖方向：坐标越界/负数/NaN/Infinity/浮点、BFS/A* 起终点病态输入、对角切角、
//           碰撞网格索引越界、单步移动穿墙、场景切换门户、宅基地/出生点分配。
// 约定：断言的是「正确行为」，失败即缺陷；每条失败测试都在注释里写明 file:line 证据。
import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Tables } from '../../src/world/tables.ts';
import { blockedAt, blockedHouse, bfsPath } from '../../src/navigation/grid.ts';
import {
  buildNavGrid, navGridFromTables, snapToWalkable, type NavGrid, type Portal,
} from '../../src/navigation/navgen.ts';
import { astarClearance, planRoute, snapInteraction } from '../../src/navigation/hpath.ts';
import { cellKindOf, actionPrecheck } from '../../src/navigation/reloc.ts';
import { applyRoads, type RoadLine } from '../../src/navigation/roads.ts';
import {
  loadHomeSlots, homeSpawnPx, slotOfPlayer, spawnSlotFor, type HomeSlotDoc,
} from '../../src/world/spawn-slots.ts';

const DATA = path.resolve(fileURLToPath(new URL('../../../data', import.meta.url)));

/** 只填 grid.ts/blockedHouse 用得到的字段的 Tables 替身（不读盘） */
function stubTables(w: number, h: number, blocked: number[]): Tables {
  return {
    gridW: w, gridH: h,
    collision: { width: w, height: h, blocked },
    spawns: null, farm: null,
  } as unknown as Tables;
}

const RT = new Tables(DATA);

// ---------- 真实导航数据（只读，不生成/不修改） ----------
const REG = JSON.parse(readFileSync(path.join(DATA, 'nav/scenes.json'), 'utf8')) as {
  scenes: Array<{ scene: number; name: string }>;
};
const NAME_BY_SCENE = new Map<number, string>(REG.scenes.map(e => [e.scene, e.name]));
const navMemo = new Map<number, NavGrid | null>();

/** 与 ws.ts:112 navOf 同口径：scene 2 = 运行时碰撞 + 市政路；scene 1 = 槽位化拼接网格 */
function realNav(scene: number): NavGrid | null {
  if (navMemo.has(scene)) return navMemo.get(scene)!;
  let nav: NavGrid | null = null;
  if (scene === 2) {
    nav = navGridFromTables(RT);
    const rdDoc = JSON.parse(readFileSync(path.join(DATA, 'roads.json'), 'utf8')) as Record<string, { roads?: RoadLine[] }>;
    const roads = rdDoc['2']?.roads ?? [];
    if (roads.length) applyRoads(nav, roads);
  } else {
    const file = scene === 1
      ? 'nav-zhujuejia-slots.json'
      : NAME_BY_SCENE.has(scene) ? `nav-${NAME_BY_SCENE.get(scene)}.json` : null;
    if (file) {
      try {
        const d = JSON.parse(readFileSync(path.join(DATA, 'nav', file), 'utf8')) as NavGrid;
        if (d && d.width && Array.isArray(d.blocked) && d.blocked.length === d.width * d.height) {
          nav = { ...d, scene } as NavGrid;
        }
      } catch { nav = null; }
    }
  }
  navMemo.set(scene, nav);
  return nav;
}

const PORTALS: Portal[] = (() => {
  const doc = JSON.parse(readFileSync(path.join(DATA, 'nav/portals.json'), 'utf8')) as Record<string, unknown>;
  const out: Portal[] = [];
  for (const [k, v] of Object.entries(doc)) {
    if (k === 'note' || !Array.isArray(v)) continue;
    for (const p of v as Portal[]) if (typeof p?.scene === 'number' && typeof p?.toScene === 'number') out.push(p);
  }
  return out;
})();

const HS: HomeSlotDoc | null = loadHomeSlots(DATA);

/** 6x6 全开网格 */
const open6 = () => buildNavGrid(2, new Array(36).fill(0), 6, 6);

/**
 * 照抄 ws.ts:999-1010 单步 move（dir 走一格）的全部守卫：
 *   1005 `if (blockedHouse(...)) 前方有障碍`
 *   1006 `if (nx < 0 || ny < 0) 地图边界`      <- 只有下界，没有上界
 *   1007-1009 场景 1 的槽位归属校验
 * 除这三条外没有任何碰撞网格判定 —— 这正是本组测试要盯的口子。
 */
function stepMoveAllows(
  tables: Tables, scene: number, fromPx: { x: number; y: number },
  dir: 'up' | 'down' | 'left' | 'right', step = 100, doc: HomeSlotDoc | null = null, playerIdx = 1,
): boolean {
  let nx = fromPx.x, ny = fromPx.y;
  if (dir === 'up') ny += step;
  else if (dir === 'down') ny -= step;
  else if (dir === 'left') nx -= step;
  else nx += step;
  if (blockedHouse(tables, scene, nx, ny)) return false;
  if (nx < 0 || ny < 0) return false;
  if (scene === 1 && doc) {
    const mine = slotOfPlayer(doc, playerIdx);
    if (mine && !(nx >= mine.rect.x * 100 && nx < (mine.rect.x + mine.rect.w) * 100
      && ny >= mine.rect.y * 100 && ny < (mine.rect.y + mine.rect.h) * 100)) return false;
  }
  return true;
}

/** 连通域尺寸（8 邻；用于确认没有「走不出去的口袋」） */
function componentSizes(nav: NavGrid): number[] {
  const w = nav.width, h = nav.height, N = w * h;
  const comp = new Int32Array(N).fill(-1);
  const sizes: number[] = [];
  for (let i = 0; i < N; i++) {
    if (comp[i] !== -1 || nav.blocked[i] === 1 || nav.cost[i] <= 0) continue;
    const cid = sizes.length;
    const stack = [i];
    comp[i] = cid;
    let n = 0;
    while (stack.length) {
      const c = stack.pop()!;
      n++;
      const x = c % w, y = (c / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (comp[ni] !== -1 || nav.blocked[ni] === 1 || nav.cost[ni] <= 0) continue;
        comp[ni] = cid;
        stack.push(ni);
      }
    }
    sizes.push(n);
  }
  return sizes.sort((a, b) => b - a);
}

// =====================================================================
describe('坐标越界 / 非法数值（碰撞查询层）', () => {
  const blocked = new Array(20 * 20).fill(0);
  blocked[5 * 20 + 5] = 1;
  const T = stubTables(20, 20, blocked);

  it('blockedAt：负/上界/界外一律视为障碍（含边界那一格）', () => {
    expect(blockedAt(T, -1, 0)).toBe(true);
    expect(blockedAt(T, 0, -1)).toBe(true);
    expect(blockedAt(T, 20, 0)).toBe(true);   // gridW 本身已越界
    expect(blockedAt(T, 0, 20)).toBe(true);
    expect(blockedAt(T, 19, 19)).toBe(false); // 最后一格合法
    expect(blockedAt(T, 5, 5)).toBe(true);
    expect(blockedAt(T, Infinity, 0)).toBe(true);
    expect(blockedAt(T, 0, Infinity)).toBe(true);
    expect(blockedAt(T, -Infinity, 0)).toBe(true);
  });

  it.fails('【B1】blockedAt：NaN / 小数坐标必须 fail-closed（当前静默判成可走）', () => {
    // grid.ts:5-8 只用 <0 / >=gridW 判越界，NaN 与小数都过不了比较；
    // 随后 blocked[NaN] / blocked[3.5] 取到 undefined，`undefined === 1` 为 false
    // -> 返回「可走」。NaN 一旦流进来（Math.floor(NaN/100)），墙就变成通路。
    expect(blockedAt(T, NaN, 3)).toBe(true);   // 现状 false
    expect(blockedAt(T, 3, NaN)).toBe(true);   // 现状 false
    expect(blockedAt(T, NaN, NaN)).toBe(true); // 现状 false
    expect(blockedAt(T, 5.5, 5)).toBe(true);   // 现状 false（5.5 不是合法格号）
  });

  it.fails('cellKindOf：界外 out；【B2】NaN 不应被当成 open', () => {
    const nav = open6();
    expect(cellKindOf(nav, 6, 0)).toBe('out');
    expect(cellKindOf(nav, -1, 0)).toBe('out');
    // reloc.ts:8 的越界比较同样挡不住 NaN；reloc.ts:9 索引取 undefined 后落到 'open'
    expect(cellKindOf(nav, NaN, NaN)).toBe('out'); // 现状 'open'
  });

  it('像素 -> 格 换算在 100px 边界上不抖动（浮点坐标）', () => {
    // 1 格 = 100px（AGENT_MOVE_STEP / grid 注释）：0.1px 的浮点误差不得跨格或跳格
    expect(Math.floor(10249.9 / 100)).toBe(102);
    expect(Math.floor(10250.1 / 100)).toBe(102);
    expect(Math.floor(10299.9 / 100)).toBe(102);
    expect(Math.floor(10300.1 / 100)).toBe(103);
    expect(Math.floor(0.5 / 100)).toBe(0);
    expect(Math.floor(-0.1 / 100)).toBe(-1); // 负数侧落到 -1 -> blockedAt 判越界（fail-closed）
  });
});

// =====================================================================
describe('BFS 寻路（grid.bfsPath）', () => {
  it('起点=终点：返回单格路径', () => {
    const T = stubTables(6, 6, new Array(36).fill(0));
    expect(bfsPath(T, 2, 2, 2, 2)).toEqual([[2, 2]]);
  });

  it('密封小室：里外都返回 null，绝不「穿墙」给出一条通向外部的路径', () => {
    const w = 7, h = 7;
    const blocked = new Array(w * h).fill(0);
    for (let x = 1; x <= 5; x++) { blocked[1 * w + x] = 1; blocked[5 * w + x] = 1; }
    for (let y = 1; y <= 5; y++) { blocked[y * w + 1] = 1; blocked[y * w + 5] = 1; }
    const T = stubTables(w, h, blocked);
    expect(bfsPath(T, 3, 3, 0, 0)).toBeNull(); // 室内 -> 室外
    expect(bfsPath(T, 0, 0, 3, 3)).toBeNull(); // 室外 -> 室内
    expect(bfsPath(T, 3, 3, 3, 4)).not.toBeNull(); // 室内互通
  });

  it('同一点重复入队防护：返回路径无重复格', () => {
    const w = 9, h = 9;
    const blocked = new Array(w * h).fill(0);
    for (let y = 0; y < h - 1; y++) blocked[y * w + 4] = 1; // 竖墙，底部留缺口
    const T = stubTables(w, h, blocked);
    const p = bfsPath(T, 0, 0, 8, 8)!;
    expect(p).not.toBeNull();
    expect(p[p.length - 1]).toEqual([8, 8]);
    const keys = new Set(p.map(([x, y]) => `${x},${y}`));
    expect(keys.size).toBe(p.length);
    // 相邻格必须 4 邻相接（BFS 单步）
    for (let k = 1; k < p.length; k++) {
      const d = Math.abs(p[k][0] - p[k - 1][0]) + Math.abs(p[k][1] - p[k - 1][1]);
      expect(d).toBe(1);
    }
  });

  it.fails('【B3】起点在墙里：不得从吸附点悄悄起步（ws 会把玩家坐标改成 path[0] -> 穿墙瞬移）', () => {
    // grid.ts:28-33：bfsPath 对起点调 nearestReachable（grid.ts:11-25，方形环扫描，
    // 不判连通、只看 blockedAt），返回值被当成「从起点出发的路径」。
    // ws.ts:1221 `apos.x = path[0][0]*100+50` 直接把玩家搬到 path[0] —— 中间隔着的墙被跳过。
    const w = 9, h = 5;
    const blocked = new Array(w * h).fill(0);
    for (let y = 0; y < h; y++) blocked[y * w + 4] = 1; // 整列墙 x=4
    const T = stubTables(w, h, blocked);
    const p = bfsPath(T, 4, 2, 0, 2);
    expect(p).not.toBeNull();
    // 文档契约是「含起点」；现状 path[0] = [3,1]（墙外另一格），起点 (4,2) 根本不在路径里
    expect(p![0]).toEqual([4, 2]);
  });
});

// =====================================================================
describe('A* 寻路（hpath.astarClearance）', () => {
  it('起点=终点：单格路径', () => {
    expect(astarClearance(open6(), 3, 3, 3, 3)).toEqual([[3, 3]]);
  });

  it.fails('【B4】越界起点/终点必须 null，不得靠行主序索引回绕成另一格', () => {
    // hpath.ts:84 `idx(sx,sy) = sy*w + sx`，hpath.ts:85 的 walk() 只查 0<=i<N，
    // 于是 x 越界会顺延成下一行的第 (x - w) 列：(12,0) 在 6x6 上 == (0,2)。
    const nav = open6();
    expect(astarClearance(nav, 0, 0, 12, 0)).toBeNull(); // 现状：[[0,0],[0,1],[0,2]]
    expect(astarClearance(nav, 6, 0, 5, 5)).toBeNull();  // 现状：从 (0,1) 起步的路径
    expect(astarClearance(nav, 0, 0, -1, 0)).toBeNull(); // 负值恰好被 walk() 挡住（对照）
  });

  it('对角步不切墙角：每一步正交邻格都必须可走', () => {
    const w = 4, h = 4;
    const blocked = new Array(w * h).fill(0);
    blocked[2 * w + 1] = 1; // (1,2)
    blocked[1 * w + 2] = 1; // (2,1)
    const nav = buildNavGrid(2, blocked, w, h);
    const p = astarClearance(nav, 1, 1, 2, 2)!;
    expect(p).not.toBeNull();
    const walk = (x: number, y: number) =>
      x >= 0 && y >= 0 && x < w && y < h && nav.blocked[y * w + x] !== 1 && nav.cost[y * w + x] > 0;
    for (let k = 1; k < p.length; k++) {
      const [px, py] = p[k - 1];
      const [cx, cy] = p[k];
      if (Math.abs(cx - px) === 1 && Math.abs(cy - py) === 1) {
        expect(walk(cx, py), `对角 ${px},${py}->${cx},${cy} 切了墙角`).toBe(true);
        expect(walk(px, cy), `对角 ${px},${py}->${cx},${cy} 切了墙角`).toBe(true);
      }
    }
    // 单纯对角线 (1,1)->(2,2) 是被两个障碍夹住的夹角，必须绕路
    expect(p.length).toBeGreaterThan(3);
  });

  it('目标被完全围死：null（不抛异常、不返回半截路径）', () => {
    const w = 5, h = 5;
    const blocked = new Array(w * h).fill(0);
    for (const [x, y] of [[1, 1], [2, 1], [3, 1], [1, 2], [3, 2], [1, 3], [2, 3], [3, 3]] as Array<[number, number]>) blocked[y * w + x] = 1;
    expect(astarClearance(buildNavGrid(2, blocked, w, h), 0, 0, 2, 2)).toBeNull();
  });
});

// =====================================================================
describe('planRoute 目标校验', () => {
  it.fails('【B5】同一场景 + 地图外目标：不得「规划成功」到回绕后的另一格（真实村景）', () => {
    // planRoute 同场景分支：hpath.ts:240 snapCell 吸附（hpath.ts:234-235 吸附失败回落 `?? [cx,cy]`）
    // -> hpath.ts:241 把越界格喂给 A* -> 索引回绕（B4）-> ok:true + 一个远在北边的航点。
    const nav = realNav(2)!;
    expect(blockedAt(RT, Math.floor(1050 / 100), Math.floor(5050 / 100))).toBe(false); // 起点在界内空地
    const r = planRoute({ scene: 2, x: 1050, y: 5050 }, { scene: 2, x: 19550, y: 5050 }, realNav, PORTALS);
    // 目标 x=19550 -> 格 195 >= width 189，地图内不存在该点
    expect(r.ok).toBe(false); // 现状 ok:true，末航点 (650,5150) = 格 (6,51)
  });

  it.fails('【B6】跨场景：末航点必须是目标场景里的可站格（现状直接下发未吸附的原始目标）', () => {
    // hpath.ts:290 `wps.push({ scene: to.scene, x: to.x, y: to.y })` 与同场景分支
    // hpath.ts:246-247（取 path 末格 = 吸附后可站格）口径不一致：
    // 目标落在墙里时，跨场景路线的最后一个航点仍在墙里，客户端会走进去并「到达」。
    const w = 6, h = 6;
    const nav2 = buildNavGrid(2, new Array(w * h).fill(0), w, h);
    const b3 = new Array(w * h).fill(0);
    b3[5 * w + 5] = 1; // 场景 3 的 (5,5) 是墙
    const nav3 = buildNavGrid(3, b3, w, h);
    const navOf = (sc: number) => (sc === 2 ? nav2 : sc === 3 ? nav3 : null);
    const portals: Portal[] = [
      { scene: 2, toScene: 3, x: 250, y: 250 },
      { scene: 3, toScene: 2, x: 250, y: 250 },
    ];
    const r = planRoute({ scene: 2, x: 50, y: 50 }, { scene: 3, x: 550, y: 550 }, navOf, portals);
    expect(r.ok).toBe(true);
    const last = r.waypoints[r.waypoints.length - 1];
    expect(last.scene).toBe(3);
    const cx = Math.floor(last.x / 100), cy = Math.floor(last.y / 100);
    expect(nav3.blocked[cy * nav3.width + cx], `末航点 (${last.x},${last.y}) 落在阻挡格上`).toBe(0);
    // 同场景分支把终点吸附到可站格（hpath.ts:246-247），跨场景分支没有 -> 口径不一致
  });

  it('场景 1 槽位隔离：槽 8 的玩家不能把路线终点放进槽 1（跨槽不可达）', () => {
    const s8 = homeSpawnPx(HS, 8)!;
    const s1 = homeSpawnPx(HS, 1)!;
    const r = planRoute({ scene: 1, x: s8.x, y: s8.y }, { scene: 1, x: s1.x, y: s1.y }, realNav, PORTALS);
    expect(r.ok).toBe(false); // 槽间整列阻挡，跨槽必失败
  });
});

// =====================================================================
describe('跨场景门户（真实数据）', () => {
  it('对照组：槽 1 的玩家可以走到缆车/索道场景 14', () => {
    const s1 = homeSpawnPx(HS, 1)!;
    const r = planRoute({ scene: 1, x: s1.x, y: s1.y }, { scene: 14, x: 1000, y: 1000 }, realNav, PORTALS);
    expect(r.ok).toBe(true);
  });

  it.fails('【B7】槽 2..8 的玩家必须能到场景 14（现状：唯一入口在槽 1，且不退让到绕行路线）', () => {
    // hpath.ts:252 dijkstraScenes 只在「场景图」上取代价最短的场景序列（hpath.ts:163-171，
    // portalGraph 每条边固定 cost=100），完全不看「本场景内这扇门能不能走到」；
    // portals.json 里 1->14 只有一条门位 (2591,1206)，位于槽 1；
    // 一旦 hpath.ts:287 的段内 A* 失败，hpath.ts:288 直接 return ok:false，
    // 不会退回去试 1->2->7->10->8->9->12->11->13->14 这条同样存在的通路。
    const s8 = homeSpawnPx(HS, 8)!;
    const out = planRoute({ scene: 1, x: s8.x, y: s8.y }, { scene: 14, x: 1000, y: 1000 }, realNav, PORTALS);
    expect(out.ok, `槽 8 -> 场景 14 失败：${out.msg}`).toBe(true); // 现状 false「场景1 内不可达」
  });

  it.fails('【B8】从场景 14 回槽 8 的家：必须能规划（同上，末段门位只在槽 1）', () => {
    const s8 = homeSpawnPx(HS, 8)!;
    const back = planRoute({ scene: 14, x: 3000, y: 3000 }, { scene: 1, x: s8.x, y: s8.y }, realNav, PORTALS);
    expect(back.ok, `场景 14 -> 槽 8 回家失败：${back.msg}`).toBe(true); // 现状 false「场景1 内不可达」
  });

  it('门户表自身往返一致：每条门的反向都存在且门位可站（数据层）', () => {
    const pairs = new Set(PORTALS.map(p => `${p.scene}->${p.toScene}`));
    const missing: string[] = [];
    for (const key of pairs) {
      const [a, b] = key.split('->');
      if (!pairs.has(`${b}->${a}`)) missing.push(key);
    }
    expect(missing).toEqual([]);
    const unlandable: string[] = [];
    for (const p of PORTALS) {
      const nav = realNav(p.scene);
      if (!nav) { unlandable.push(`${p.scene}->${p.toScene} 无 nav`); continue; }
      if (!snapToWalkable(nav, p.x, p.y, 8)) unlandable.push(`${p.scene}->${p.toScene} @${p.x},${p.y}`);
    }
    expect(unlandable).toEqual([]);
  });
});

// =====================================================================
describe('碰撞网格完整性（真实村景）', () => {
  it('村景可走格全在同一连通域（没有「走不出去的口袋」）', () => {
    const nav = realNav(2)!;
    const sizes = componentSizes(nav);
    expect(sizes.length).toBe(1);
    expect(sizes[0]).toBeGreaterThan(20000);
  });

  it.fails('【B9】单步 move 必须用碰撞网格判墙：交易大厅内部格现在被放行（穿墙）', () => {
    // ws.ts:1005-1010 是 agent 单步 move 的全部守卫：blockedHouse（只覆盖 spawn-points 的
    // 8 栋宅基地矩形，grid.ts:73-83） + 非负 + 槽位；没有任何 blockedAt / nav 判定。
    // 于是 agent 一步一步能走进交易大厅（rect 76,71,10,9 全实体）。
    expect(blockedAt(RT, 80, 75)).toBe(true); // 交易大厅内部确为墙
    const allows = stepMoveAllows(RT, 2, { x: 8050, y: 7550 }, 'right');
    expect(allows, '单步 move 允许走进交易大厅内部').toBe(false);
  });

  it.fails('【B10】单步 move 没有上界：可以走出地图东/北边界', () => {
    // ws.ts:1006 只有 `nx < 0 || ny < 0`，没有 nx >= gridW*100 / ny >= gridH*100
    expect(RT.gridW).toBe(189);
    expect(RT.gridH).toBe(173);
    expect(stepMoveAllows(RT, 2, { x: 18850, y: 5000 }, 'right'), '单步 move 允许越过东边界').toBe(false);
    expect(stepMoveAllows(RT, 2, { x: 5000, y: 17250 }, 'up'), '单步 move 允许越过北边界').toBe(false);
  });

  it.fails('【B11】场景 1（家门口）单步 move 完全没有墙体碰撞：可直接穿过自家房子', () => {
    // grid.ts:75 `if (!SPAWNS || scene !== (SPAWNS.scene || 2)) return false;`
    // 场景 1 恒返回 false；homeSlotViolation 只管「别串门」，不管墙。
    // nav-zhujuejia-slots.json 槽 1 的房子在 x=20..26 / y=23..27。
    const homeNav = realNav(1)!;
    expect(homeNav.blocked[24 * homeNav.width + 22]).toBe(1); // (22,24) 是墙
    expect(blockedHouse(RT, 1, 2250, 2450)).toBe(false);      // 但宅基地碰撞不认场景 1
    const allows = stepMoveAllows(RT, 1, { x: 2150, y: 2450 }, 'right', 100, HS, 1);
    expect(allows, '场景 1 单步 move 允许穿自家房子墙').toBe(false);
  });
});

// =====================================================================
describe('宅基地 / 出生点分配', () => {
  it.fails('【B12】第 9 名玩家不应与第 8 名共用同一槽（同一出生像素 = 叠身 + 串门）', () => {
    // spawn-slots.ts:72-76 `Math.min(i, slots.length-1)`：序号超出槽数全部压到最后一槽，
    // 注释说的「回绕并给出警告位」并没有任何告警；state.ts:319-321 的 playerIdx 无上限递增。
    expect(HS).not.toBeNull();
    const n = HS!.slots.length;
    expect(n).toBe(8);
    const last = slotOfPlayer(HS, n)!;
    const over = slotOfPlayer(HS, n + 1);
    if (over) {
      expect(over.slot, '超员玩家被静默塞进最后一槽').not.toBe(last.slot);
    }
    expect(homeSpawnPx(HS, n + 1)).not.toEqual(homeSpawnPx(HS, n));
  });

  it.fails('【B13】spawnSlotFor(1)：注释承诺「保留原版家门口、无偏移」，实测偏移 40px 且房子错位', () => {
    // spawn-slots.ts:27-38：house = houses[(idx-2+len)%len] -> 第 1 名玩家拿到最后一栋房
    // （houses[7] 果农家，门 1200,10400），角度公式又给出 (40,0) 的偏移。
    // 结果 (1240,10400) 落进宅基地矩形（400..1200 x 10000..10800）的 60px 体宽里 ->
    // blockedHouse 判真 -> 上/左/下三个方向第一步就「前方有障碍」，只能往东逃。
    const sp = RT.spawns!;
    const s = spawnSlotFor(sp, 1)!;
    expect(s.offset).toEqual({ x: 0, y: 0 });              // 现状 { x: 40, y: 0 }
    expect(s.houseId).toBe(sp.houses[0].id);               // 现状 houses[7].id
    expect(blockedHouse(RT, sp.scene ?? 2, s.finalPos.x, s.finalPos.y)).toBe(false); // 现状 true
  });

  it('前 16 名玩家的出生点互不重合（回放确定性边界）', () => {
    const sp = RT.spawns!;
    const seen = new Map<string, number[]>();
    for (let i = 1; i <= 16; i++) {
      const s = spawnSlotFor(sp, i)!;
      const key = `${s.finalPos.x},${s.finalPos.y}`;
      seen.set(key, [...(seen.get(key) ?? []), i]);
    }
    expect([...seen.values()].filter(v => v.length > 1)).toEqual([]);
  });

  it('槽位表本身：8 槽互不重叠，每槽出生点在槽内且可走', () => {
    const doc = HS!;
    const keys = new Set<string>();
    for (const s of doc.slots) {
      const k = `${s.rect.x},${s.rect.y},${s.rect.w},${s.rect.h}`;
      expect(keys.has(k)).toBe(false);
      keys.add(k);
      const gx = s.spawnCell.x, gy = s.rect.y + s.spawnCell.y;
      expect(gx).toBeGreaterThanOrEqual(s.rect.x);
      expect(gx).toBeLessThan(s.rect.x + s.rect.w);
      expect(gy).toBeGreaterThanOrEqual(s.rect.y);
      expect(gy).toBeLessThan(s.rect.y + s.rect.h);
    }
  });
});

// =====================================================================
describe('交互环 / 动作预检的异常输入', () => {
  it('snapInteraction：NaN 目标返回 null（不会被当成可站格）', () => {
    const nav = open6();
    expect(snapInteraction(nav, NaN, NaN)).toBeNull();
    expect(snapInteraction(nav, Infinity, 0)).toBeNull();
  });

  it('actionPrecheck：越界目标报 out/越界，而不是「四周无相邻可站立格」（误导性诊断）', () => {
    const nav = open6();
    const far = actionPrecheck(nav, [99, 0], [0, 0]);
    expect(far.ok).toBe(false);
    expect(far.reason).toBe('far');
    const out = actionPrecheck(nav, [6, 0], [5, 0]); // 目标越界（width=6）
    expect(out.ok).toBe(false);
    expect(out.msg).toMatch(/越界|边界/);
  });
});
