// navigation/nav-of.ts —— 场景导航格缓存（村景运行时构建 + 其余场景读 data/nav/*.json）
// 从 gateway/ws.ts 抽出（P0-2b）：act-service 与 ws.ts 共用同一份导航缓存，
// 避免 world 层反向依赖 gateway（ws.ts <-> act-service 循环）。
// 行为与原 ws.ts 内实现逐行等价：mtime 缓存、村庄运行时构建 + 市政路网覆盖。
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { App } from '../app.ts';
import { navGridFromTables } from './navgen.ts';
import { applyRoads, type RoadLine } from './roads.ts';
import { loadHomeSlots, type HomeSlotDoc } from '../world/spawn-slots.ts';

// B6/D6 导航：村景 = 运行时由 tables 构建（含水层）；其余场景 = data/nav/nav-<map>.json（build-scene-collisions 生成）
let navCache: { tables: App['tables']; roadsMtime: number; nav: ReturnType<typeof navGridFromTables> } | null = null;
let sceneNavFileCache: { file: string; mtimeMs: number; nav: ReturnType<typeof navGridFromTables> | null } | null = null;
let sceneNameCache: { file: string; mtimeMs: number; byScene: Map<number, string> } | null = null;
let portalsCache: { file: string; mtimeMs: number; portals: import('./navgen.ts').Portal[] } | null = null;
// B4 槽位表缓存（data/home-slots.json 变更极少；30s 一次足够，避免每次导航读盘）
let homeSlotsCache: { doc: HomeSlotDoc | null; at: number } = { doc: null, at: 0 };
function homeSlots(dataDir: string): HomeSlotDoc | null {
  const now = Date.now();
  if (now - homeSlotsCache.at > 30_000) homeSlotsCache = { doc: loadHomeSlots(dataDir), at: now };
  return homeSlotsCache.doc;
}

function readNavJson(file: string): { mtimeMs: number; data: unknown | null } {
  try {
    const st = statSync(file);
    return { mtimeMs: st.mtimeMs, data: JSON.parse(readFileSync(file, 'utf8')) };
  } catch { return { mtimeMs: 0, data: null }; }
}

/** 村景市政路网（data/roads.json "2"）：mtime 缓存，applyRoads 写 kind=4 路格 */
function villageRoads(app: App): { roads: RoadLine[]; mtimeMs: number } {
  const file = path.join(app.dataDir, 'roads.json');
  const r = readNavJson(file);
  const doc = r.data as { '2'?: { roads?: RoadLine[] } } | null;
  return { roads: doc?.['2']?.roads ?? [], mtimeMs: r.mtimeMs };
}

/** sceneType -> 场景 nav-grid（village=运行时构建+市政路；其余读 data/nav/nav-<map>.json；无数据 null） */
export function navOf(app: App, scene?: number): ReturnType<typeof navGridFromTables> | null {
  if (scene === undefined || scene === 2) {
    const vr = villageRoads(app);
    if (!navCache || navCache.tables !== app.tables || navCache.roadsMtime !== vr.mtimeMs) {
      const nav = navGridFromTables(app.tables);
      if (vr.roads.length) applyRoads(nav, vr.roads);
      navCache = { tables: app.tables, roadsMtime: vr.mtimeMs, nav };
    }
      return navCache.nav;
  }
  const navDir = path.join(app.dataDir, 'nav');
  const regFile = path.join(navDir, 'scenes.json');
  if (!sceneNameCache || sceneNameCache.mtimeMs !== readNavJson(regFile).mtimeMs || !sceneNameCache.file.startsWith(navDir)) {
    const r = readNavJson(regFile);
    const byScene = new Map<number, string>();
    const reg = r.data as { scenes?: Array<{ scene?: number; name?: string }> } | null;
    for (const e of reg?.scenes || []) if (typeof e.scene === 'number' && e.name) byScene.set(e.scene, e.name);
    sceneNameCache = { file: regFile, mtimeMs: r.mtimeMs, byScene };
  }
  const mapName = sceneNameCache!.byScene.get(scene);
  if (!mapName) return null;
  // B4：场景 1 优先用槽位化导航（多槽纵向拼接 + 槽间阻挡），无则回落单槽
  const file = (scene === 1 && homeSlots(app.dataDir))
    ? path.join(navDir, 'nav-zhujuejia-slots.json')
    : path.join(navDir, `nav-${mapName}.json`);
  const r = readNavJson(file);
  if (!sceneNavFileCache || sceneNavFileCache.file !== file || sceneNavFileCache.mtimeMs !== r.mtimeMs) {
    sceneNavFileCache = { file, mtimeMs: r.mtimeMs, nav: r.data as ReturnType<typeof navGridFromTables> | null };
  }
  return sceneNavFileCache.nav;
}

/** D6 全量门户图（data/nav/portals.json：sceneType -> 门户数组） */
export function portalsOf(app: App): import('./navgen.ts').Portal[] {
  const file = path.join(app.dataDir, 'nav', 'portals.json');
  const r = readNavJson(file);
  if (!portalsCache || portalsCache.file !== file || portalsCache.mtimeMs !== r.mtimeMs) {
    const flat: import('./navgen.ts').Portal[] = [];
    const doc = r.data as Record<string, unknown> | null;
    if (doc) for (const [k, v] of Object.entries(doc)) {
      if (k === 'note' || !Array.isArray(v)) continue;
      for (const p of v as Array<Partial<import('./navgen.ts').Portal>>) {
        if (typeof p.scene === 'number' && typeof p.toScene === 'number') {
          flat.push({ scene: p.scene, toScene: p.toScene, x: Number(p.x ?? 0), y: Number(p.y ?? 0), passage: p.passage });
        }
      }
    }
    portalsCache = { file, mtimeMs: r.mtimeMs, portals: flat };
  }
  return portalsCache!.portals;
}
