// gateway/ws.ts —— WebSocket 双通道：/ws 游戏通道 + /agent 外部 agent 通道（协议与 legacy 逐条等价）
import type WebSocket from 'ws';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { App } from '../app.ts';
import type { WorldState } from '../persistence/state.ts';
import { bucketOf, type AgentRoute } from '../persistence/state.ts';
import { parseGameMsg, parseAgentMsg } from './protocol.ts';
import { log } from '../logging.ts';
import {
  pairOf, favBetween, addFav, socialNear, giftFavGain,
  dmUnlocked, dmUnlock, dmUnlockedList, announceDmUnlock, pushDmUnlockedLists,
  trackSceneTogether, registerScenePeer, dropScenePeer, resolveOnlineUid, resolveAnyUid,
  RELATION_DEFS,
} from '../world/social.ts';
import { TASK_DEFS, tasksOf, taskCount, taskView } from '../world/tasks.ts';
import { socialGive, socialBind, agentGreet, agentCompanionBond, agentFallout } from '../world/social-actions.ts';
import { actSteal, actClear } from '../world/malice.ts';
import { recordFact } from '../world/social-facts.ts';
import { rollQuality, QUALITY_CN } from '../world/quality.ts';
import { loadHomeSlots, homeSlotViolation, homeSpawnPx, slotOfPlayer, type HomeSlotDoc } from '../world/spawn-slots.ts';

/** FNV-1a 32 位（确定性 hash，社交选择支/品质共用口径） */
function fnvU32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

// B4 槽位表缓存（data/home-slots.json 变更极少；30s 一次足够，避免每次移动读盘）
let homeSlotsCache: { doc: HomeSlotDoc | null; at: number } = { doc: null, at: 0 };
function homeSlots(dataDir: string): HomeSlotDoc | null {
  const now = Date.now();
  if (now - homeSlotsCache.at > 30_000) homeSlotsCache = { doc: loadHomeSlots(dataDir), at: now };
  return homeSlotsCache.doc;
}
import { onboardingCount, onboardingView } from '../world/onboarding.ts';
import { seasonEventsView } from '../world/season-events.ts';
import { metricsAction, metricsSessionStart, metricsSessionEnd } from '../world/metrics.ts';
import { guardSaveKey, guardTeleport } from '../world/save-guard.ts';
import { recordAgentOp, recapView, opsOf } from '../world/agent-log.ts';
import { pushAgentMail, agentMailOf, pushAsk, asksOf, ASK_KEY } from '../world/agent-mail.ts';

// 查询类动作不写行为流水（否则「看流水」本身会污染流水，问答里出现「他刚看了流水」）
const SILENT_OPS = new Set(['recap', 'mail', 'reply', 'observe', 'inbox', 'chat_log', 'dm_log', 'agent_move_state']);
import { economyHookEnabled, economyHookFrozenMsg } from '../world/economy-gates.ts';
import { worldPlants, worldPlots, worldSprinklers, growPlants, plantAtWorld, cropAtWorld, knapAdd, knapHas, knapSub, treeOf, nextPlantUid, soilAt, waterAt, plotAt, sowBlockedByOtherOwner } from '../world/farm.ts';
import { PLANT_CROPS, pickWeighted, FISH_POOL, MINE_POOL } from '../world/tables.ts';
import { catalogNotice } from '../world/act-catalog.ts';
import { npcDialoguePrompt } from '../world/dialogue-prompt.ts';
import { tutorialAct, tutorialProgress, tutorialSteps } from '../world/tutorial.ts';
import { rulesPrompt } from '../world/rules-prompt.ts';
import { freshSeed, pickWeightedSeeded } from '../world/rng.ts';
import { WORLD_KEYS } from '../persistence/state.ts';
import { doBuy, doRecycle, shopTable } from '../market/shop.ts';
import { bfsPath, nearestReachable, blockedAt, blockedHouse, normXY } from '../navigation/grid.ts';
import { navGridFromTables } from '../navigation/navgen.ts';
import { applyRoads, roadOf, type RoadLine } from '../navigation/roads.ts';
import { municipalOf, buildingTargetOf } from '../navigation/municipal.ts';
import { astarClearance, checkArrive, snapInteraction, planRoute } from '../navigation/hpath.ts';
import { cellKindOf, bestStandCell, moveFailMsg, actionPrecheck } from '../navigation/reloc.ts';
import { feedAnimal, petAnimal, adoptAnimal, worldAnimals, ANIMALS } from '../world/livestock.ts';
import { cook, buildFacility } from '../world/cooking.ts';
import { placeDecor, removeDecor, courtyardScore, courtyardCompletion, courtyardContest } from '../world/decor.ts';
import { recordFestivalScore, stallFee, activeFestival } from '../world/festival.ts';
import { currentGameDay, calendarDay, weatherOf, STORM_INSURANCE_PER_PLANT } from '../world/calendar.ts';
import { trainAttr, fitnessOf, GYM_ATTR_NAME, GYM_ATTRS } from '../world/fitness.ts';
import { gate, FISH_COOLDOWN_MS, MINE_COOLDOWN_MS } from '../world/stamina.ts';
import { recordGossip, isSignificant, latestGossip } from '../world/gossip.ts';
import { publishNotice } from '../world/notices.ts';
import { publish as delegatePublish, accept as delegateAccept, complete as delegateComplete, listFor as delegateList } from '../world/delegate.ts';
import { openLease, care as careLease, tickLease as tickLeaseClock, regrow as regrowNow, leaseOf } from '../world/lease.ts';
import { tryClaim, release as releaseClaim, claimsOf as myClaims, holderOf as claimHolder, type ClaimKind } from '../world/claims.ts';
import type { AgentPos } from '../types.ts';
import { observeState } from '../cognition/observe.ts';
import { notePlayerOp, publishAgentActivityGlobal } from '../cognition/managed.ts';
import { validateTradePlace, tradeReceipt } from './trade-guard.ts';
import { nickOf } from './ui-api.ts';

// 模块级共享（与 legacy 等价：shop 价目表启动时算一次）
let shopCache: { tables: App['tables']; table: Record<number, Array<[number, number]>> } | null = null;
// P4 教程步骤表缓存（每次 act 都读 JSON 会把热路径拖慢；换档/换 tables 时失效）
let tutCache: { tables: App['tables']; steps: ReturnType<typeof tutorialSteps> } | null = null;
function tutStepsOf(app: App): ReturnType<typeof tutorialSteps> {
  if (!tutCache || tutCache.tables !== app.tables) tutCache = { tables: app.tables, steps: tutorialSteps(app.tables) };
  return tutCache.steps;
}
export function shopOf(app: App): Record<number, Array<[number, number]>> {
  if (!shopCache || shopCache.tables !== app.tables) shopCache = { tables: app.tables, table: shopTable(app.tables) };
  return shopCache.table;
}

// ---------- 工具 ----------

// B6/D6 导航：村景 = 运行时由 tables 构建（含水层）；其余场景 = data/nav/nav-<map>.json（build-scene-collisions 生成）
let navCache: { tables: App['tables']; roadsMtime: number; nav: ReturnType<typeof navGridFromTables> } | null = null;
let sceneNavFileCache: { file: string; mtimeMs: number; nav: ReturnType<typeof navGridFromTables> | null } | null = null;
let sceneNameCache: { file: string; mtimeMs: number; byScene: Map<number, string> } | null = null;
let portalsCache: { file: string; mtimeMs: number; portals: import('../navigation/navgen.ts').Portal[] } | null = null;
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
function navOf(app: App, scene?: number): ReturnType<typeof navGridFromTables> | null {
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
export function portalsOf(app: App): import('../navigation/navgen.ts').Portal[] {
  const file = path.join(app.dataDir, 'nav', 'portals.json');
  const r = readNavJson(file);
  if (!portalsCache || portalsCache.file !== file || portalsCache.mtimeMs !== r.mtimeMs) {
    const flat: import('../navigation/navgen.ts').Portal[] = [];
    const doc = r.data as Record<string, unknown> | null;
    if (doc) for (const [k, v] of Object.entries(doc)) {
      if (k === 'note' || !Array.isArray(v)) continue;
      for (const p of v as Array<Partial<import('../navigation/navgen.ts').Portal>>) {
        if (typeof p.scene === 'number' && typeof p.toScene === 'number') {
          flat.push({ scene: p.scene, toScene: p.toScene, x: Number(p.x ?? 0), y: Number(p.y ?? 0), passage: p.passage });
        }
      }
    }
    portalsCache = { file, mtimeMs: r.mtimeMs, portals: flat };
  }
  return portalsCache!.portals;
}
function sendTo(p: { ws: WebSocket }, obj: unknown): void {
  if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(obj));
}

// 联机预测修正：上一条合法位置（uid -> 最近一次 move 的位置与时间戳）
const lastMovePos = new Map<string, { x: number; y: number; scene: number; at: number }>();

/** 目标坐标容错：agent 可能传格子坐标（如 33,15）或像素坐标（如 3350,1550） */
export function normXYOf(app: App, x: unknown, y: unknown): { x: number; y: number } {
  return normXY(app.tables, x, y);
}

// ---------- CI 旁路观察者（验收工具与玩家同 uid 共存） ----------

/** CI 连接判定：join 载荷带 ci=1，或升级 URL 带 is_ci_bot=true（两方案等价，工具侧任选） */
export function isCiJoin(msg: Record<string, unknown>, url?: URL | null): boolean {
  if (String(msg.ci ?? '') === '1') return true;
  return url?.searchParams.get('is_ci_bot') === 'true';
}

/** 把 agent 自身视角消息补发给同 uid 的 CI 观察者（玩家侧广播照旧走 state.online） */
export function mirrorToCiObs(state: WorldState, uid: string, payload: Record<string, unknown>): void {
  const set = state.ciObs.get(uid);
  if (!set || !set.size) return;
  const raw = JSON.stringify(payload);
  for (const w of set) { if (w.readyState === 1) w.send(raw); }
}

// ---------- 托管移动广播（agent_move 给自己的客户端；move 给别人） ----------
// seg = 当前航点序号（D1 执行确认闭环：客户端按 seg 回报 agent_arrive）
// passage = 场景切换门户名（跨场景段：客户端据此走原版 changeSceneEasy）
function publishAgentMove(app: App, state: WorldState, uid: string, pos: { x: number; y: number; scene: number }, seg?: number, passage?: string): void {
  const self = state.online.get(uid);
  if (self) { self.scene = pos.scene; self.x = pos.x; self.y = pos.y; }
  for (const [otherUid, player] of state.online) {
    if (otherUid === uid) sendTo(player, { t: 'agent_move', scene: pos.scene, x: pos.x, y: pos.y, seg, passage });
    else sendTo(player, { t: 'move', uid, scene: pos.scene, x: pos.x, y: pos.y });
  }
  mirrorToCiObs(state, uid, { t: 'agent_move', scene: pos.scene, x: pos.x, y: pos.y, seg, passage });
}

function publishAgentMoveDone(app: App, state: WorldState, uid: string, pos: { x: number; y: number; scene: number }): void {
  const self = state.online.get(uid);
  if (self) { self.scene = pos.scene; self.x = pos.x; self.y = pos.y; }
  for (const [otherUid, player] of state.online) {
    if (otherUid === uid) sendTo(player, { t: 'agent_move_done', scene: pos.scene, x: pos.x, y: pos.y });
    else sendTo(player, { t: 'move', uid, scene: pos.scene, x: pos.x, y: pos.y });
  }
  mirrorToCiObs(state, uid, { t: 'agent_move_done', scene: pos.scene, x: pos.x, y: pos.y });
}

function persistAgentPosition(app: App, state: WorldState, uid: string, pos: { x: number; y: number; scene: number }): void {
  state.agentPos.set(uid, pos);
  const pd = (state.playersDb.get(uid)?.get('playerData') || null) as { playerPos?: unknown; posSceneType?: number; sceneType?: number } | null;
  if (!pd) return;
  pd.playerPos = { x: pos.x, y: pos.y };
  pd.posSceneType = pos.scene;
  pd.sceneType = pos.scene;
  state.persist();
  // 事件溯源：agent 位置变更入事件流（回放确定性）
  app.log.append('agent.pos', uid, { x: pos.x, y: pos.y, scene: pos.scene });
}

// ---------- D1 执行确认闭环（航点 -> 客户端 arrive 上报实际落点 -> 校验/重规划 -> 下一航点） ----------

type ArriveReply = { kind: 'arrive'; index: number; x: number; y: number } | { kind: 'timeout' } | { kind: 'abort' };

/** 等待 arrive 上报（客户端 mod 或外部 agent）；超时/打断/到来三态返回 */
function waitArrive(state: WorldState, uid: string, ms: number, signal: AbortSignal): Promise<ArriveReply> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => finish({ kind: 'timeout' }), ms);
    const onAbort = () => finish({ kind: 'abort' });
    function finish(v: ArriveReply): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      state.agentArrives.delete(uid);
      resolve(v);
    }
    if (signal.aborted) { finish({ kind: 'abort' }); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    state.agentArrives.set(uid, (v) => finish({ kind: 'arrive', ...v }));
  });
}

/** 可打断的 sleep（盲推兜底用） */
function sleepAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); resolve(); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** arrive 上报投递：有待确认消费者则消费，返回是否被消费 */
function deliverArrive(state: WorldState, uid: string, v: { index: number; x: number; y: number }): boolean {
  const fn = state.agentArrives.get(uid);
  if (!fn) return false;
  state.agentArrives.delete(uid);
  fn(v);
  return true;
}

/**
 * D1 主执行流：逐段「广播航点 -> 等 arrive -> 校验/从真实位置重规划」。
 * 客户端离线或 AF_NAV_DEBUG_BLIND=1 时按 legacy 120ms 逐格盲推当前段（回落分支）。
 * 打断（AbortController）立即终止并在真实位置广播 agent_move_done（D4）。
 */
function startNavTask(
  app: App, state: WorldState, uid: string, apos: { x: number; y: number; scene: number },
  route: AgentRoute,
  sendOut: (out: unknown) => void,
): void {
  const ac = new AbortController();
  const task: Promise<unknown> = (async () => {
    const out = await runNavTask(app, state, uid, apos, route, ac);
    state.agentMoves.delete(uid);
    state.agentRoutes.delete(uid); // 走完/终止即清路线
    state.agentArrives.delete(uid);
    return out;
  })().then((out) => {
    sendOut(out);
  }).catch((error: unknown) => {
    state.agentMoves.delete(uid);
    state.agentRoutes.delete(uid);
    state.agentArrives.delete(uid);
    publishAgentMoveDone(app, state, uid, apos);
    sendOut({ ok: false, msg: `移动失败：${String((error as Error)?.message || error).slice(0, 120)}` });
  });
  state.agentMoves.set(uid, {
    promise: task,
    abort: () => ac.abort(), // D4：打断硬停（200ms 内终止并广播 done）
  });
}

/**
 * D1 主执行流：逐段「广播航点 -> 等 arrive -> 校验/从真实位置重规划」。
 * 客户端离线或 AF_NAV_DEBUG_BLIND=1 时按 legacy 120ms 逐格盲推当前段（回落分支）。
 * 打断（AbortController）立即终止并在真实位置广播 agent_move_done（D4）。
 */
async function runNavTask(app: App, state: WorldState, uid: string, apos: AgentPos, route: AgentRoute, ac: AbortController): Promise<unknown> {
  const publish = (t: string) => publishAgentActivityGlobal(app, uid, t);
  const stepSegBlind = async (): Promise<void> => {
    const wpNow = route.waypoints[route.i];
    if (!route.path) {
      // 跨场景路线：无逐格路径，直接粗步到段终点（含场景切换；客户端离线时服务端侧传送）
      apos.x = wpNow.x; apos.y = wpNow.y;
      if (wpNow.scene !== (apos.scene ?? 2)) apos.scene = wpNow.scene; // 场景切换段：同步 agentPos 场景号
      await sleepAbort(300, ac.signal);
      route.actual = { scene: wpNow.scene, x: wpNow.x, y: wpNow.y };
      return;
    }
    for (; !ac.signal.aborted && route.pathI < wpNow.cellI; route.pathI++) {
      const [cx, cy] = route.path[route.pathI];
      apos.x = cx * 100 + 50; apos.y = cy * 100 + 50;
      publishAgentMove(app, state, uid, { scene: wpNow.scene, x: apos.x, y: apos.y });
      await sleepAbort(120, ac.signal);
      route.actual = { scene: wpNow.scene, x: apos.x, y: apos.y };
    }
  };
  while (!ac.signal.aborted) {
    if (route.i >= route.waypoints.length) break;
    const wp = route.waypoints[route.i];
    // 场景切换段：本段目标场景与当前位置不同（跨场景路线；客户端走原版场景传送）
    const curScene = apos.scene ?? 2;
    const sceneSwitch = wp.scene !== curScene;
    const passage = sceneSwitch
      ? portalsOf(app).find(p => p.scene === curScene && p.toScene === wp.scene)?.passage
      : undefined;
    // 发当前段：广播段目标（客户端原版动画推进；跨场景段客户端先切场景）
    apos.x = wp.x; apos.y = wp.y;
    publishAgentMove(app, state, uid, { scene: wp.scene, x: wp.x, y: wp.y }, route.i, passage);
    // 客户端在线 -> 确认环；离线/debug -> 盲推回落
    const blind = app.navDebugBlind || !state.online.has(uid);
    if (blind) {
      await stepSegBlind();
      if (ac.signal.aborted) break;
      route.actual = { scene: wp.scene, x: wp.x, y: wp.y };
      route.i++;
      continue;
    }
    const got = await waitArrive(state, uid, sceneSwitch ? Math.max(app.navArriveTimeoutMs, 15000) : app.navArriveTimeoutMs, ac.signal);
    if (got.kind === 'abort') break;
    if (got.kind === 'timeout') {
      // 客户端在线但没报（旧版 mod 无 arrive 能力 / 完成事件丢失）：盲推当前段后继续
      await stepSegBlind();
      if (ac.signal.aborted) break;
      route.actual = { scene: wp.scene, x: wp.x, y: wp.y };
      route.i++;
      continue;
    }
    const idx = Number.isFinite(got.index) && got.index >= 0 ? got.index : route.i;
    const wpNow = route.waypoints[Math.min(idx, route.waypoints.length - 1)];
    const actual = { scene: wpNow.scene, x: got.x, y: got.y };
    if (checkArrive(wpNow, actual, 120)) {
      route.misses = 0;
      route.actual = actual;
      route.pathI = wpNow.cellI;
      route.i = Math.min(idx + 1, route.waypoints.length);
      continue;
    }
    // 偏差超限 -> 自动停止 + 从真实位置重规划（D1 闭环核心；连续 3 次超限终止路线，成功确认清零）
    route.misses++;
    route.totalMisses++;
    route.actual = actual;
    if (route.misses >= 3) {
      apos.x = actual.x; apos.y = actual.y;
      publishAgentMoveDone(app, state, uid, apos);
      persistAgentPosition(app, state, uid, apos);
      publish('路线终止：连续 3 次偏差超限');
      return { ok: false, msg: `路线终止：连续 3 次偏差超限（累计 ${route.totalMisses} 次），请重新规划` };
    }
    const rAx = Math.floor(actual.x / 100), rAy = Math.floor(actual.y / 100);
    const gCx = Math.floor(route.target.x / 100), gCy = Math.floor(route.target.y / 100);
    const sameScene = actual.scene === route.target.scene;
    let newWps: Array<{ scene: number; x: number; y: number; cellI: number }> | null = null;
    let newPath: Array<[number, number]> | null = null;
    if (sameScene) {
      const nav = navOf(app, actual.scene);
      if (nav) {
        const goal = snapInteraction(nav, gCx, gCy, undefined, 4) ?? [gCx, gCy];
        newPath = astarClearance(nav, rAx, rAy, goal[0], goal[1]) ?? bfsPath(app.tables, rAx, rAy, goal[0], goal[1]);
        if (newPath && newPath.length >= 2) {
          newWps = [];
          for (let k = 1; k < newPath.length; k += 4) newWps.push({ scene: wpNow.scene, x: newPath[k][0] * 100 + 50, y: newPath[k][1] * 100 + 50, cellI: k });
          const [rfx, rfy] = newPath[newPath.length - 1];
          newWps.push({ scene: wpNow.scene, x: rfx * 100 + 50, y: rfy * 100 + 50, cellI: newPath.length - 1 });
        }
      }
    }
    // 跨场景（或同场景无数据）：一级门户 Dijkstra + 二级 A* 全量重规划
    if (!newWps?.length) {
      const pr = planRoute(
        { scene: actual.scene, x: actual.x, y: actual.y },
        { scene: route.target.scene, x: route.target.x, y: route.target.y },
        (sc) => navOf(app, sc), portalsOf(app),
      );
      if (!pr.ok) {
        apos.x = actual.x; apos.y = actual.y;
        publishAgentMoveDone(app, state, uid, apos);
        persistAgentPosition(app, state, uid, apos);
        return { ok: false, msg: `重规划失败：${pr.msg || '目标不可达'}，请分段走` };
      }
      newWps = pr.waypoints.map((w, i) => ({ scene: w.scene, x: w.x, y: w.y, cellI: i }));
      newPath = null; // 跨场景无逐格路径（盲推粗步）
    }
    route.waypoints = route.waypoints.slice(0, route.i).concat(newWps!);
    route.path = newPath;
    route.pathI = 0;
    route.misses = 0;
    continue;
  }
  if (ac.signal.aborted) {
    // D4 打断硬停：先广播 done（200ms 门只看停止响应），再落盘（同步 commit 可达秒级，不得阻塞停止链路）
    apos.x = route.actual.x; apos.y = route.actual.y;
    apos.scene = route.actual.scene;
    publishAgentMoveDone(app, state, uid, apos);
    persistAgentPosition(app, state, uid, apos);
    publish('已停下（玩家打断），等你指挥');
    return { ok: false, interrupted: true, pos: { x: apos.x, y: apos.y }, scene: apos.scene };
  }
  apos.x = route.actual.x; apos.y = route.actual.y;
  apos.scene = route.actual.scene;
  publishAgentMoveDone(app, state, uid, apos);
  persistAgentPosition(app, state, uid, apos); // 停止/完成链路先广播后落盘（同步 commit 可达秒级，不得阻塞响应）
  publish('到达目标，准备行动');
  return { ok: true, pos: { x: apos.x, y: apos.y }, scene: apos.scene, steps: route.path ? route.path.length - 1 : route.waypoints.length - 1, waypoints: route.waypoints.map(({ cellI, ...w }) => w) };
}

// ============================================================
// 游戏通道 /ws
// ============================================================
export function gameConn(app: App, ws: WebSocket, url?: URL | null): void {
  const state = app.state;
  let uid: string | null = null;
  let ciMode = false; // CI 旁路观察连接：只收不发，不占单点登录名额
  const send = (obj: unknown) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  // 协议/网络层错误（如消息超过 maxPayload）只断开该连接，绝不冒泡崩溃进程
  ws.on('error', () => { try { ws.terminate(); } catch { /* ignore */ } });

  let badMsg = 0; // 格式错误消息的提示配额：每连接最多回 5 次，避免垃圾流刷屏放大
  ws.on('message', (raw) => {
    let obj: unknown;
    try { obj = JSON.parse(String(raw)); } catch {
      // 非法 JSON 必须就地吞掉：此前未 try/catch，异常会冒泡成 uncaught exception 直接崩进程
      if (badMsg++ < 5) send({ t: 'error', code: 'bad_json', msg: '消息不是合法 JSON，已丢弃' });
      return;
    }
    const msg = parseGameMsg(obj);
    if (!msg) {
      // 校验失败不再静默丢弃：回明确 error，客户端可据此定位字段/类型不符
      if (badMsg++ < 5) send({ t: 'error', code: 'bad_msg', msg: '消息格式不合法，已丢弃' });
      return;
    }
    switch (msg.t as string) {
      case 'join': {
        uid = String(msg.uid || 'g' + Math.floor(Math.random() * 1e6));
        // 鉴权：注册账号的 uid 必须携带账号当前 token，防止冒名接管（游客 uid 放行）
        const acc = app.accounts.findAccountByUid(uid);
        if (acc && String(msg.token || '') !== acc.token) {
          send({ t: 'join_deny', msg: '账号校验失败，请刷新页面重新登录后再进入' });
          try { ws.close(4001, 'auth'); } catch { /* ignore */ }
          break;
        }
        let nick = String(msg.nick || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
        if (!nick) nick = '玩家' + uid.slice(-4);
        // CI 旁路观察：与玩家同 uid 共存（跳过踢人 / 不写 online / 不广播 player_join），
        // 只旁收 agent_move / agent_move_done / agent_activity，供画面可视化活体断言用。
        if (isCiJoin(msg, url)) {
          ciMode = true;
          if (!state.playersDb.has(uid)) state.playersDb.set(uid, new Map());
          let set = state.ciObs.get(uid);
          if (!set) { set = new Set(); state.ciObs.set(uid, set); }
          set.add(ws);
          send({ t: 'welcome', uid, ci: true, players: Array.from(state.online.values()).map(p => ({ uid: p.uid, nick: p.nick, scene: p.scene, x: p.x, y: p.y })) });
          const myAgent = app.agentSockets.has(uid);
          send({ t: 'agent_status', online: myAgent, nick: myAgent ? nick : null });
          log.write('info', 'ws', `[join:ci] ${uid} (${nick}) 旁路观察，在线:${state.online.size}`);
          break;
        }
        // 单点登录：同一 uid 重复上线时踢掉旧连接
        const old = state.online.get(uid);
        if (old && old.ws && old.ws !== ws) {
          sendTo(old, { t: 'kicked', msg: '账号在别处上线，请刷新页面重新进入' });
          const oldWs = old.ws;
          setTimeout(() => { try { oldWs.terminate(); } catch { /* ignore */ } }, 200);
        }
        if (!app.state.playersDb.has(uid)) app.state.playersDb.set(uid, new Map());
        metricsSessionStart(app, uid); // N8：会话埋点（首登/会话数/当日活跃）
        const pd0 = app.state.playersDb.get(uid)?.get('playerData') as Record<string, unknown> | undefined;
const savedPos = pd0?.playerPos as { x?: number; y?: number } | undefined;
const savedScene = (pd0?.sceneType ?? pd0?.posSceneType) as number | undefined;
const initScene = (msg.scene as number | undefined) ?? (typeof savedScene === 'number' ? savedScene : 2);
const initX = (msg.x as number | undefined) ?? (typeof savedPos?.x === 'number' ? savedPos.x : 0);
const initY = (msg.y as number | undefined) ?? (typeof savedPos?.y === 'number' ? savedPos.y : 0);
state.online.set(uid, { ws, uid, nick, scene: initScene, x: initX, y: initY });
        // 跟踪同场景共处（自动 DM 解锁）
        for (const [k, o] of state.online) if (k !== uid && o.scene === state.online.get(uid)!.scene) registerScenePeer(state, uid, k, o.scene);
        send({ t: 'welcome', uid, players: Array.from(state.online.values()).map(p => ({ uid: p.uid, nick: p.nick, scene: p.scene, x: p.x, y: p.y })) });
        const myAgent = app.agentSockets.has(uid);
        send({ t: 'agent_status', online: myAgent, nick: myAgent ? nick : null });
        for (const [k, p] of state.online) if (k !== uid) sendTo(p, { t: 'player_join', p: { uid, nick } });
        log.write('info', 'ws', `[join] ${uid} (${nick}) 在线:${state.online.size}`);
        // P4 教程第 1 步（认识你的小人与镜头）：玩家进入世界即视为已看引导（客户端同时会 act onboarding）
        tutorialAct(state, uid, 'onboarding', true, tutStepsOf(app));
        break;
      }
      case 'save': {
        if (!msg.kv || !Array.isArray(msg.kv) || !uid) break;
        // 连接身份校验：同 uid 被新连接顶掉后，旧连接的写操作全部失效
        const cur = state.online.get(uid);
        if (!cur || cur.ws !== ws) break;
        // 节流：每连接每秒最多 5 条 save，超出丢弃
        const sNow = Date.now();
        const win = (ws as { _saveWin?: number[] })._saveWin || [];
        const filtered = win.filter(t => sNow - t < 1000);
        if (filtered.length >= 5) break;
        filtered.push(sNow);
        (ws as { _saveWin?: number[] })._saveWin = filtered;
        const kvArr = msg.kv as unknown[];
        if (kvArr.length > 1000) (msg as { kv: unknown[] }).kv = kvArr.slice(0, 1000);
        const kvOut: Array<[string, unknown]> = [];
        let touchedWorld = false;
        let guarded = 0;
        for (const item of (msg.kv as unknown[])) {
          if (!Array.isArray(item) || item.length < 1) continue;
          const key = String(item[0]);
          const value = item[1];
          if (typeof value === 'string' && value.length > 512 * 1024) {
            log.write('info', 'ws', `[save] 跳过超大值 key=${key} (${value.length}B)`);
            continue;
          }
          let val: unknown;
          try { val = JSON.parse(value as string); } catch { val = value; }
          const b = bucketOf(key);
          // 未知 key 按玩家私有处理；name 剥净 uid 类后缀，防复合污染世界档
          const name = b ? b[1] : key.replace(/(_\d+|_u[0-9a-f]+)+$/g, '');
          // D17 客户端直写防护：服务端专属桶拒写 / 背包增量封顶 / 未注册键拒写（见 world/save-guard.ts）
          const verdict = guardSaveKey(name, b ? b[0] : 'player', val,
            b && b[0] === 'player' ? state.playersDb.get(uid)?.get(name) : state.world.get(name),
            undefined, process.env, uid,
            // 菜地合并需要两个外部事实：这格地是谁犁的（不能给别人种地）、
            // 这种作物几天熟（只有熟的才能被偷收）。
            {
              plotOwnerOf: (gx: number, gy: number) => {
                const pl = worldPlots(state).find(x => x.x === gx && x.y === gy);
                const o = String(pl?.owner ?? '');
                return o || null;
              },
              cropDaysOf: (plantId: number) => app.tables.cropOf(plantId)?.days ?? Number.POSITIVE_INFINITY,
            });
          if (!verdict.allow) {
            guarded++;
            log.write('info', 'ws', `[save] 拒写 ${key}（${verdict.reason}${verdict.detail ? '：' + verdict.detail : ''}）`);
            // 背包超限时保留服务端现值继续下发，保证客户端与服务端账本一致
            if (verdict.value !== null) kvOut.push([key, JSON.stringify(verdict.value)]);
            continue;
          }
          // 事件可见性（契约 §7，菜地播下的坑）：世界桶 plantData 是按归属合并的，
          // 「落在别人犁过的地里」的新增会被静默丢弃。回广播只发给其他玩家
          // （下方 `if (k !== uid)`），播种者本人永远收不到拒绝，客户端里那株苗还在长。
          // 这里单独给发送者本人一条回执，按地块主人去重（同一块地种 3 株不说 3 遍）。
          if (verdict.plantDroppedSow && verdict.plantDroppedSow.length) {
            const told = new Set<string>();
            for (const d of verdict.plantDroppedSow) {
              if (told.has(d.owner)) continue;
              told.add(d.owner);
              send({
                t: 'act_result', action: 'plant', ok: false,
                msg: `这块地是 ${nickOf(app, d.owner)} 的，不能替他种`,
                owner: d.owner, gx: d.gx, gy: d.gy,
              });
            }
            log.write('info', 'ws', `[save] 播种回执：${verdict.plantDroppedSow.length} 株落在别人的地里`);
          }
          val = verdict.value;
          // D17 瞬移检测（纯内存会话样本，不落盘）：同场景相邻两次 save 位移超阈值即回落上一次权威坐标
          if (b && b[0] === 'player' && name === 'playerData') {
            const tp = guardTeleport(uid, val);
            if (!tp.allow) {
              guarded++;
              log.write('warn', 'ws', `[save] 瞬移拦截 ${key}（${tp.detail}）`);
              val = tp.value;
            }
          }
          if (b && b[0] === 'world') {
            // socialData 是服务器权威键（玩家间好感/关系），客户端回推的旧快照会覆盖实时数据，必须忽略
            if (name !== 'socialData') { state.world.set(name, val); if (WORLD_KEYS.has(name)) touchedWorld = true; }
          } else if (b && b[0] === 'global') state.globals.set(name, val);
          else if (b && b[0] === 'player' && name !== 'afTasks') {
            if (!state.playersDb.has(uid)) state.playersDb.set(uid, new Map());
            state.playersDb.get(uid)!.set(name, val);
          }
          // 菜地清单广播合并后的权威值，而不是发送者的原始 payload ——
          // 否则别的客户端会按攻击者那份（可能已被清空）去渲染，服务端与画面不一致。
          kvOut.push([key, name === 'plantData' && b && b[0] === 'world' ? JSON.stringify(val) : value]);
        }
        state.schedulePersist();
        if (guarded) app.log.append('save.guarded', uid, { uid, guarded });
        if (touchedWorld) notePlayerOp(app, uid, 'save', '你（玩家）在游戏里活动，Agent 已让位等你');
        for (const k of state.online.keys()) if (k !== uid) state.queueSaveBroadcast(k, kvOut, uid);
        break;
      }
      case 'move': {
        const p = state.online.get(uid!);
        if (!p || p.ws !== ws) break;
        const now = Date.now();
        const win = ((ws as { _moveWin?: number[] })._moveWin || []).filter(t => now - t < 1000);
        if (win.length >= 12) { (ws as { _moveWin?: number[] })._moveWin = win; break; }
        win.push(now);
        (ws as { _moveWin?: number[] })._moveWin = win;
        const cv = (v: unknown, d: number): number => { const n = Number(v); return Number.isFinite(n) && Math.abs(n) <= 1e6 ? n : d; };
        const nextScene = msg.scene === undefined ? p.scene : Math.round(cv(msg.scene, p.scene));
        const nextX = cv(msg.x, p.x);
        const nextY = cv(msg.y, p.y);
        // 位置合法性：NaN/越界/瞬移检测（联机预测修正）
        if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) { send({ t: 'move_reject', reason: 'bad_coord' }); break; }
        const prev = lastMovePos.get(uid!);
        if (prev && prev.scene === nextScene && (Math.abs(nextX - prev.x) > 300 || Math.abs(nextY - prev.y) > 300)) {
          send({ t: 'move_reject', reason: 'teleport' }); break;
        }
        // B4 槽位隔离：场景 1（家门口）是私有槽位，跨槽移动拒收（房子真的分家了）
        if (nextScene === 1) {
          const doc = homeSlots(app.dataDir);
          const v = homeSlotViolation(doc, state.playerIdx.get(uid!) || 1, Math.floor(nextX / 100), Math.floor(nextY / 100));
          if (v) { send({ t: 'move_blocked', reason: v }); break; }
        }
        p.scene = nextScene;
        p.x = nextX;
        p.y = nextY;
        lastMovePos.set(uid!, { x: nextX, y: nextY, scene: nextScene, at: now });
        // 联机预测确认：回 seq 让客户端清理 pending
        const ackSeq = typeof msg.seq === 'number' ? msg.seq : null;
        send({ t: 'move_ack', seq: ackSeq, x: nextX, y: nextY, scene: nextScene, at: now });
        if (msg.scene !== undefined) {
          trackSceneTogether(state, uid!, p.scene);
          for (const [k, o] of state.online) if (k !== uid && o.scene === p.scene) registerScenePeer(state, uid!, k, p.scene);
        }
        for (const [k, o] of state.online) if (k !== uid) sendTo(o, { t: 'move', uid, scene: p.scene, x: p.x, y: p.y });
        if (uid) tutorialAct(state, uid, 'move', true, tutStepsOf(app)); // P4 教程第 2 步（人类玩家走动）
        break;
      }
      case 'chat': {
        const p = state.online.get(uid!);
        if (!p || p.ws !== ws) break;
        const now = Date.now();
        const win = ((ws as { _chatWin?: number[] })._chatWin || []).filter(t => now - t < 1000);
        if (win.length >= 3) {
          (ws as { _chatWin?: number[] })._chatWin = win;
          send({ t: 'chat_warn', msg: '发言太快啦，稍等一下' });
          break;
        }
        win.push(now);
        (ws as { _chatWin?: number[] })._chatWin = win;
        // 心跳：pong 回 seq + 服务端时间
        if (msg.text === '__ping__' && typeof msg.seq === 'number') {
          send({ t: 'pong', seq: msg.seq, serverTime: now });
          break;
        }
        const text = String(msg.text || '').slice(0, 200);
        log.write('info', 'ws', `[chat] ${p.nick}: ${text}`);
        app.chatLog.push({ nick: p.nick, text, at: Date.now() });
        while (app.chatLog.length > 50) app.chatLog.shift();
        // 事件溯源：聊天入事件流（M1 导演镜头 / 画报日报的数据源）
        app.log.append('chat.msg', uid, { nick: p.nick, text });
        for (const [, o] of state.online) sendTo(o, { t: 'chat', uid, nick: p.nick, text });
        break;
      }
      // ---------- 玩家间社交 ----------
      case 'social_talk': {
        const p = state.online.get(uid!);
        if (!p) break;
        const target = resolveOnlineUid(state, String(msg.target || '')) || '';
        if (!target || target === uid) break;
        const pB = state.online.get(target);
        if (!pB) { send({ t: 'social_result', social: 'talk', ok: false, msg: '对方不在线' }); break; }
        const nr = socialNear(state, uid!, target);
        if (!nr.ok) { send({ t: 'social_result', social: 'talk', ok: false, msg: nr.msg }); break; }
        const text = String(msg.text || '').slice(0, 200);
        if (text) sendTo(pB, { t: 'social_in', social: 'talk', from: uid, nick: p.nick, text });
        // M14 对话选择支：care +3 / joke 70% +2 否则 -1 / cold -2 / 无选择 = 旧行为 +2
        const choice = String(msg.choice || '');
        let delta = 2;
        let kind = 'talk';
        let note = `${p.nick} 和 ${pB.nick} 聊了聊`;
        if (choice === 'care') { delta = 3; kind = 'talk_care'; note = `${p.nick} 关心了 ${pB.nick}`; }
        else if (choice === 'joke') {
          const h = (fnvU32(`${uid}|${target}|${Date.now() >> 13}`) / 0xffffffff);
          if (h < 0.7) { delta = 2; kind = 'talk_joke'; note = `${p.nick} 讲了笑话，${pB.nick} 笑了`; }
          else { delta = -1; kind = 'talk_cold'; note = `${p.nick} 的玩笑有点冷场`; }
        } else if (choice === 'cold') { delta = -2; kind = 'talk_cold'; note = `${p.nick} 对 ${pB.nick} 爱答不理`; }
        const fav = addFav(state, uid!, target, delta);
        recordFact(state, uid!, target, kind, note);
        taskCount(state, app.tables, uid!, 'talk');
        taskCount(state, app.tables, target, 'talk');
        const firstMeet = dmUnlock(state, uid!, target);
        // 事件溯源：好感与 DM 解锁入事件流（结构化域事实源）
        app.log.append('social.fav', uid!, { a: uid!, b: target, delta, choice: choice || 'plain' });
        if (firstMeet) {
          app.log.append('dm.unlocked', uid!, { a: uid!, b: target });
          announceDmUnlock(state, uid!, target, `🤝 ${p.nick} 和 ${pB.nick} 见面了，可以开始私聊了`);
          pushDmUnlockedLists(state, uid!, target, app.agentSockets);
        }
        app.log.append('task.progress', uid!, { uid: uid!, type: 'talk', n: 1 });
        app.log.append('task.progress', uid!, { uid: target, type: 'talk', n: 1 });
        const favTxt = delta >= 0 ? `好感 +${delta}（现 ${fav}）` : `好感 ${delta}（现 ${fav}）`;
        send({ t: 'social_result', social: 'talk', ok: true, msg: firstMeet ? `首次见面，已解锁私聊！${favTxt}` : `已对话，${pB.nick} 对你的${favTxt}` });
        log.write('info', 'ws', `[social] ${p.nick} 对话 ${pB.nick}（${choice || 'plain'} ${delta >= 0 ? '+' : ''}${delta}）`);
        break;
      }
      case 'social_give': {
        const p = state.online.get(uid!);
        if (!p) break;
        // N9：送礼实现下沉 world/social-actions.ts，人类 /ws 与 Agent /act 同源
        const r = socialGive(app, state, uid!, String(msg.target ?? ''), msg.itemId, msg.num);
        send({ t: 'social_result', social: 'give', ok: r.ok, msg: r.msg });
        break;
      }
      case 'social_fav': {
        const target = resolveOnlineUid(state, String(msg.target || '')) || '';
        if (!target) { send({ t: 'social_result', social: 'fav', ok: false, msg: '缺少目标' }); break; }
        const f = favBetween(state, uid!, target);
        const pB = state.online.get(target);
        const nm = pB ? pB.nick : target;
        const rel = f.relation ? (RELATION_DEFS[f.relation]?.name || f.relation) : '无';
        send({ t: 'social_result', social: 'fav', ok: true, msg: `与 ${nm}：你对 TA ${f.aToB}，TA 对你 ${f.bToA}，关系：${rel}` });
        break;
      }
      case 'social_bind': {
        const p = state.online.get(uid!);
        if (!p) break;
        const r = socialBind(app, state, uid!, String(msg.target ?? ''), String(msg.type || 'friend'));
        send({ t: 'social_result', social: 'bind', ok: r.ok, msg: r.msg });
        break;
      }
      case 'social_unbind': {
        const p = state.online.get(uid!);
        if (!p) break;
        const target = resolveOnlineUid(state, String(msg.target || '')) || '';
        const { p: pair } = pairOf(state, uid!, target);
        if (!pair.relation) { send({ t: 'social_result', social: 'unbind', ok: false, msg: '你们没有特殊关系' }); break; }
        const relName = RELATION_DEFS[pair.relation]?.name || pair.relation;
        pair.relation = '';
        pair.relBy = '';
        state.persist();
        app.log.append('social.relation', uid!, { a: uid!, b: target, relation: '', by: uid! });
        const pB = state.online.get(target);
        for (const [, o] of state.online) sendTo(o, { t: 'chat', uid: 'sys', nick: '系统', text: `${p.nick} 解除了与 ${pB ? pB.nick : target} 的关系（${relName}）` });
        send({ t: 'social_result', social: 'unbind', ok: true, msg: `已解除「${relName}」关系` });
        break;
      }
      case 'social_tp': {
        const p = state.online.get(uid!);
        if (!p) break;
        const target = resolveOnlineUid(state, String(msg.target || '')) || '';
        const pB = state.online.get(target);
        if (!pB) { send({ t: 'social_result', social: 'tp', ok: false, msg: '对方不在线' }); break; }
        const { p: pair } = pairOf(state, uid!, target);
        if (pair.relation !== 'partner') { send({ t: 'social_result', social: 'tp', ok: false, msg: '只有「伴侣」可以传送（需要好感 ≥ 90 并绑定）' }); break; }
        if (p.scene !== pB.scene) { send({ t: 'social_result', social: 'tp', ok: false, msg: '对方不在同一场景，先到 TA 的场景再传送' }); break; }
        let tx = pB.x + 200, ty = pB.y;
        if (blockedAt(app.tables, Math.floor(tx / 100), Math.floor(ty / 100))) { tx = pB.x - 200; ty = pB.y; }
        if (blockedAt(app.tables, Math.floor(tx / 100), Math.floor(ty / 100))) { tx = pB.x; ty = pB.y + 200; }
        if (blockedAt(app.tables, Math.floor(tx / 100), Math.floor(ty / 100))) { tx = pB.x; ty = pB.y - 200; }
        p.x = tx; p.y = ty;
        for (const [k, o] of state.online) if (k !== uid) sendTo(o, { t: 'move', uid, scene: p.scene, x: tx, y: ty });
        send({ t: 'social_tp_apply', x: tx, y: ty });
        send({ t: 'social_result', social: 'tp', ok: true, msg: `✨ 传送到伴侣 ${pB.nick} 身边` });
        log.write('info', 'ws', `[social] ${p.nick} 传送到伴侣 ${pB.nick} 身边`);
        break;
      }
      case 'task_list': {
        const t = tasksOf(state, uid!);
        const out = TASK_DEFS.map(d => ({
          id: d.id, name: d.name, desc: d.desc,
          cur: t.done[d.id] ? d.count : (t.list[d.id] ? t.list[d.id].cur : 0),
          total: d.count, done: !!t.done[d.id],
          reward: d.reward ? `${taskRewardNameInline(app, d.reward.id)}×${d.reward.num}` : '',
        }));
        send({ t: 'task_list', tasks: out, view: taskView(state, app.tables, uid!) });
        if (uid) tutorialAct(state, uid, 'tasks', true, tutStepsOf(app)); // P4 教程第 3 步（打开 📜 任务书）
        break;
      }
      case 'agent_msg': {
        const p = state.online.get(uid!);
        if (!p) break;
        const text = String(msg.text || '').slice(0, 500);
        const acc = Object.values(app.accounts.accounts).find(a => a.uid === uid!);
        const s = app.agentSockets.get(uid!);
        const agentOnline = !!(s && s.size);
        if (acc) {
          app.inboxPush(uid!, p.nick, text);
          pushAsk(state, uid!, text);           // 主人提问留痕，Agent 侧可读到
          if (agentOnline) for (const w of s!) if (w.readyState === 1) w.send(JSON.stringify({ t: 'inbox_push' }));
        }
        // 回执要诚实：没托管就说没托管，并给出可执行的替代（自己看行为流水）
        send({
          t: 'agent_msg_ack',
          delivered: agentOnline,
          msg: agentOnline
            ? '已送达 Agent 收件箱（不打断它当前行动；它答完会用「回话」送到你的信箱）'
            : '你的 Agent 当前未托管，消息不会有人处理。可在指挥面板点「启动托管」，或点「他做了什么」先看它过去的行为流水（act recap）。',
        });
        break;
      }
      case 'dm_send': {
        const p = state.online.get(uid!);
        if (!p) break;
        const target = resolveOnlineUid(state, String(msg.target || '')) || '';
        if (!target || target === uid) { send({ t: 'dm_result', ok: false, msg: '无效目标' }); break; }
        if (!dmUnlocked(state, uid!, target)) { send({ t: 'dm_result', ok: false, msg: '还没和 TA 见过面，先去打招呼吧' }); break; }
        const text = String(msg.text || '').slice(0, 500);
        if (!text) { send({ t: 'dm_result', ok: false, msg: '消息为空' }); break; }
        const entry = { from: uid!, nick: p.nick, text, at: Date.now() };
        app.dm.push(uid!, target, entry);
        const pB = state.online.get(target);
        if (pB) sendTo(pB, { t: 'dm_in', from: uid, nick: p.nick, text });
        const agSock = app.agentSockets.get(target);
        if (agSock) for (const w of agSock) if (w.readyState === 1) w.send(JSON.stringify({ t: 'dm_in', from: uid, nick: p.nick, text }));
        send({ t: 'dm_result', ok: true });
        break;
      }
      case 'dm_log': {
        const p = state.online.get(uid!);
        if (!p) break;
        const target = resolveOnlineUid(state, String(msg.target || '')) || '';
        if (!target) { send({ t: 'dm_log', msgs: [] }); break; }
        const { arr } = app.dm.logOf(uid!, target);
        send({ t: 'dm_log', msgs: arr.slice(-50) });
        break;
      }
      case 'dm_unlocked': {
        const p = state.online.get(uid!);
        if (!p) break;
        send({ t: 'dm_unlocked_list', peers: dmUnlockedList(state, uid!) });
        break;
      }
      case 'agent_interrupt': {
        const p = state.online.get(uid!);
        if (!p) break;
        // D4 硬停：AbortController 立即终止进行中的移动任务（200ms 内广播 done），不再靠 Agent 自律
        const task = state.agentMoves.get(uid!);
        if (task) task.abort();
        notePlayerOp(app, uid!, 'interrupt', '你手动按了 ⏸，Agent 已停手等你指挥');
        break;
      }
      case 'agent_arrive': {
        // D1 确认环：客户端回报托管角色实际落点（托管期间本地坐标不自动回传，以此为准）
        const p = state.online.get(uid!);
        if (!p || p.ws !== ws) break;
        const x = Number(msg.x), y = Number(msg.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) break;
        p.x = x; p.y = y;
        if (msg.scene !== undefined) p.scene = Math.round(Number(msg.scene));
        for (const [k, o] of state.online) if (k !== uid) sendTo(o, { t: 'move', uid, scene: p.scene, x, y });
        if (!deliverArrive(state, uid!, { index: Number(msg.index ?? -1), x, y })) {
          const r = state.agentRoutes.get(uid!);
          if (r) r.actual = { scene: p.scene, x, y }; // 无待确认（未移动/盲推中）：仅记录真实位置
        }
        break;
      }
      case 'agent_resume': {
        const s = app.agentSockets.get(uid!);
        if (s && s.size) {
          for (const w of s) if (w.readyState === 1) w.send(JSON.stringify({ t: 'agent_resume' }));
          publishAgentActivityGlobal(app, uid!, '恢复行动，继续原计划');
          log.write('info', 'ws', `[agent-resume] 玩家 ${uid} 要求 Agent 恢复行动`);
        }
        break;
      }
      // ---------- M1 导演镜头：观战 ----------
      case 'spectate': {
        const p = state.online.get(uid!);
        if (!p) break;
        const watch = String(msg.watch || 'events');
        const target = watch === 'events' || watch.startsWith('agent:') ? watch : 'events';
        app.narrative.liveDirector.setWatch(uid!, target);
        send({ t: 'spectate_ack', watch: target });
        break;
      }
      case 'unspectate': {
        const p = state.online.get(uid!);
        if (!p) break;
        app.narrative.liveDirector.clearWatch(uid!);
        send({ t: 'unspectate_ack' });
        break;
      }
    }
  });

  ws.on('close', () => {
    // CI 旁路观察连接：从旁路集合摘除（不碰 online，玩家连接不受影响）
    if (ciMode && uid) {
      const set = state.ciObs.get(uid);
      if (set) { set.delete(ws); if (!set.size) state.ciObs.delete(uid); }
      return;
    }
    // 仅当关闭的是当前在线记录对应的连接时才移除（防双开被顶掉的旧连接误删新连接）
    if (uid && state.online.get(uid)?.ws === ws) {
      state.online.delete(uid);
      lastMovePos.delete(uid); // 联机预测修正：清理上一条合法位置
      metricsSessionEnd(app, uid); // N8：累计在线时长
      dropScenePeer(state, uid);
      app.narrative.liveDirector.clearWatch(uid); // M1：断开时清观战
      for (const [k, p] of state.online) sendTo(p, { t: 'player_leave', uid });
      log.write('info', 'ws', `[leave] ${uid} 在线:${state.online.size}`);
    }
  });
}

function taskRewardNameInline(app: App, id: number): string {
  const it = app.tables.items.find(x => x.id === id);
  return it ? (it.name ?? '物品' + id) : '物品' + id;
}

// ============================================================
// 外部 agent 通道 /agent?token=AGENT_TOKEN
// ============================================================
export function agentConn(app: App, ws: WebSocket, url: URL): void {
  const state = app.state;
  ws.on('error', () => { try { ws.terminate(); } catch { /* ignore */ } });

  const token = url.searchParams.get('token');
  const acc = app.accounts.findAccountByToken(token);
  if (!acc || !acc.agentToken || token !== acc.agentToken) {
    log.write('warn', 'ws', '[agent] 拒绝: 无效接入码');
    ws.close(4001, 'bad agent token');
    return;
  }
  const uid = acc.uid;
  const nick = acc.nick || uid;
  const username = app.accounts.usernameOf(acc);
  app.state.ensurePlayerData(uid);
  log.write('info', 'ws', `[agent] 接入: ${nick} (${uid})`);
  if (!app.agentSockets.has(uid)) app.agentSockets.set(uid, new Set());
  metricsSessionStart(app, uid); // N8：Agent 托管也算一次会话
  app.agentSockets.get(uid)!.add(ws);

  // 托管直接驱动玩家本体（相机/外观复用原版 playerNode）
  const pd0 = (state.playersDb.get(uid)?.get('playerData') || {}) as Record<string, unknown>;
  const livePos = state.online.get(uid);
  const apos0 = state.agentPos.get(uid) || (livePos
    ? { x: livePos.x, y: livePos.y, scene: livePos.scene }
    : {
      x: (pd0.playerPos as { x?: number } | undefined)?.x ?? 0,
      y: (pd0.playerPos as { y?: number } | undefined)?.y ?? 0,
      scene: (pd0.sceneType as number | undefined) ?? 2,
    });
  // 起步位置兜底：落在墙内/不可达时吸附到最近可达格（仅村景有运行时碰撞；其他场景保持存档位）
  const sg = Math.floor((apos0.x ?? 0) / 100), sh = Math.floor((apos0.y ?? 0) / 100);
  if ((apos0.scene ?? 2) === 2) {
    const sn = nearestReachable(app.tables, sg, sh, 15);
    if (!sn) { apos0.x = 3500; apos0.y = 3000; }
    else { apos0.x = sn[0] * 100 + 50; apos0.y = sn[1] * 100 + 50; }
  }
  state.agentPos.set(uid, apos0);
  for (const [k, p] of state.online) if (k === uid) sendTo(p, { t: 'agent_status', online: true, nick });

  const send = (obj: unknown) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  const pm = state.playersDb.get(uid);

  ws.on('message', (raw) => {
    const msg = parseAgentMsg(JSON.parse(String(raw)));
    if (!msg) return;
    switch (msg.t as string) {
      case 'observe': {
        send({ t: 'state', ...observeState(app, uid, username, nick) });
        break;
      }
      case 'inbox': {
        const msgs = app.inboxDrain(uid).map(m => ({ from: m.from, text: m.text, at: m.at }));
        send({ t: 'inbox', msgs });
        break;
      }
      case 'chat_log': {
        send({ t: 'chat_log', msgs: app.chatLog.slice(-20) });
        break;
      }
      case 'agent_move_state': {
        send({ t: 'agent_move_state', moving: state.agentMoves.has(uid) });
        break;
      }
      case 'dm_send': {
        const target = resolveAnyUid(state, app.accounts, String(msg.target || '')) || '';
        if (!target || target === uid) { send({ t: 'dm_result', ok: false, msg: '无效目标' }); break; }
        if (!dmUnlocked(state, uid, target)) { send({ t: 'dm_result', ok: false, msg: '还没和 TA 见过面' }); break; }
        const text = String(msg.text || '').slice(0, 500);
        if (!text) { send({ t: 'dm_result', ok: false, msg: '消息为空' }); break; }
        const entry = { from: uid, nick, text, at: Date.now(), agent: true };
        app.dm.push(uid, target, entry);
        const pB = state.online.get(target);
        if (pB) sendTo(pB, { t: 'dm_in', from: uid, nick, text });
        const agSock = app.agentSockets.get(target);
        if (agSock) for (const w of agSock) if (w.readyState === 1) w.send(JSON.stringify({ t: 'dm_in', from: uid, nick, text, agent: true }));
        send({ t: 'dm_result', ok: true, delivered: !!pB });
        break;
      }
      case 'dm_log': {
        const target = resolveOnlineUid(state, String(msg.target || '')) || '';
        if (!target) { send({ t: 'dm_log', msgs: [] }); break; }
        const { arr } = app.dm.logOf(uid, target);
        send({ t: 'dm_log', msgs: arr.slice(-50) });
        break;
      }
      case 'dm_unlocked': {
        send({ t: 'dm_unlocked_list', peers: dmUnlockedList(state, uid) });
        break;
      }
      case 'act': {
        const action = String(msg.action || '');
        const pd = (pm?.get('playerData') || {}) as Record<string, unknown>;
        const apos = state.agentPos.get(uid) || {
          x: (pd.playerPos as { x?: number } | undefined)?.x ?? 0,
          y: (pd.playerPos as { y?: number } | undefined)?.y ?? 0,
          scene: (pd.sceneType as number | undefined) ?? 2,
        };
        let result: Record<string, unknown> = { ok: false, msg: 'unknown action' };
        let responseType = 'result';
        const STEP = app.agentMoveStep;
        const CLAIM_TTL_MS = 5 * 60_000; // 抢占有效期：5 分钟未动作自动释放（过期可被别人接管）
        const publish = (text: string) => publishAgentActivityGlobal(app, uid, text);
        do {
          if (action === 'move') {
            let nx = apos.x ?? 0, ny = apos.y ?? 0;
            const dir = String(msg.dir || '');
            if (dir === 'up') ny += STEP;
            else if (dir === 'down') ny -= STEP;
            else if (dir === 'left') nx -= STEP;
            else if (dir === 'right') nx += STEP;
            else { result.msg = 'dir 需为 up/down/left/right'; continue; }
            if (blockedHouse(app.tables, apos.scene, nx, ny)) { result.msg = '前方有障碍'; continue; }
            if (nx < 0 || ny < 0) { result.msg = '地图边界'; continue; }
            if ((apos.scene ?? 2) === 1) {
              const v = homeSlotViolation(homeSlots(app.dataDir), state.playerIdx.get(uid) || 1, Math.floor(nx / 100), Math.floor(ny / 100));
              if (v) { result.msg = v; continue; }   // B4：家门口是私有槽位，不能串门
            }
            apos.x = nx; apos.y = ny;
            taskCount(state, app.tables, uid, 'move');   // 任务链「找到水边/到达某处」靠它推进
            app.log.append('task.progress', uid, { uid, type: 'move', n: 1 });
            publishAgentMove(app, state, uid, apos);
            persistAgentPosition(app, state, uid, apos);
            publish('移动中 (' + Math.round(apos.x) + ',' + Math.round(apos.y) + ')');
            result = { ok: true, pos: { x: nx, y: ny }, scene: apos.scene };
           } else if (action === 'chat') {
            const text = String(msg.text || '').slice(0, 200);
            app.chatLog.push({ nick: nick + '(托管)', text, at: Date.now(), isAgent: true });
            while (app.chatLog.length > 50) app.chatLog.shift();
            for (const [, o] of state.online) sendTo(o, { t: 'chat', uid, nick: nick + '(托管)', text, isAgent: true });
            log.write('info', 'ws', `[agent-chat] ${nick}: ${text}`);
            publish('正在说话');
            result = { ok: true, sent: text };
          } else if (action === 'tasks') {
            // N9：任务清单纯文本出口（与 observe.tasks 同一 taskView，Agent 无需解析画面）
            const view = taskView(state, app.tables, uid);
            result = { ok: true, ...view };
          } else if (action === 'recap') {
            // 「他刚才干了什么」：结构化行为流水（世界桶 agentLogData），玩家与 Agent 读同一份
            const nOps = Math.max(1, Math.min(50, Number(msg.n || 12)));
            const view = recapView(state, uid, nOps);
            result = view
              ? { ok: true, ...view }
              : { ok: true, total: 0, recent: [], lines: [], note: '还没有任何行为记录（每次 act 都会自动记一条）' };
          } else if (action === 'reply') {
            // Agent -> 主人回话：写信箱 + 推给在线主人（此前 dm_send 到自己被拒，没有回程通道）
            const text = String(msg.text || '').trim().slice(0, 500);
            if (!text) { result = { ok: false, msg: 'reply 需要 text（给主人回一句话）' }; continue; }
            const asks = asksOf(state, uid);
            const lastAsk = [...asks].reverse().find(a => !a.answered);
            if (lastAsk) {
              const arr = state.playersDb.get(uid)?.get(ASK_KEY) as Array<{ text: string; at: number; answered?: boolean }> | undefined;
              if (arr) { const hit = arr.find(a => a.at === lastAsk.at); if (hit) hit.answered = true; }
            }
            const mail = pushAgentMail(state, uid, nick || uid, text, lastAsk?.text);
            const owner = state.online.get(uid);
            if (owner && owner.ws.readyState === 1) owner.ws.send(JSON.stringify({ t: 'agent_reply', from: mail.from, text: mail.text, at: mail.at, replyTo: mail.replyTo }));
            app.log.append('agent.reply', uid, { uid, chars: text.length });
            result = { ok: true, chars: text.length, msg: '已把这句话送到主人信箱（主人在线时立刻可见；act mail 可回读）' };
          } else if (action === 'mail') {
            const list = agentMailOf(state, uid, Math.max(1, Math.min(50, Number(msg.n || 5))));
            result = { ok: true, mail: list, msg: list.length ? list.map(m => `${m.from}：${m.text}`).join(' / ') : '信箱是空的' };
          } else if (action === 'onboarding') {
            // N9：新手引导文本出口（下一步做什么 + 全部环节）
            const view = onboardingView(state, app.tables, uid);
            result = view
              ? { ok: true, ...view }
              : { ok: false, msg: '新手引导数据缺失（data/onboarding.json 未加载）' };
          } else if (action === 'season') {
            // N9：季节事件线文本出口
            const day0 = currentGameDay(state) || 1;
            result = { ok: true, day: day0, ...(seasonEventsView(app.tables, day0, weatherOf(day0)) || { active: [], upcoming: [], note: '事件线数据缺失' }) };
          } else if (action === 'give') {
            // N9：Agent 也能送礼/结关系（此前只长在 /ws 人类通道，社交任务对 Agent 恒不可完成）
            const r = socialGive(app, state, uid, String(msg.target ?? ''), msg.itemId, msg.num);
            result = { ok: r.ok, msg: r.msg, ...(r.ok ? { target: r.detail?.target, itemId: r.detail?.itemId, num: r.detail?.num, fav: r.detail?.fav } : {}) };
          } else if (action === 'bind') {
            const r = socialBind(app, state, uid, String(msg.target ?? ''), String(msg.type || 'friend'));
            result = { ok: r.ok, msg: r.msg, ...(r.ok ? { relation: r.detail?.relation, relName: r.detail?.relName } : {}) };
          } else if (action === 'letter') {
            // P2 邮局：写信给在线目标（收件箱走 notes.pushInbox 持久化；对方 observe.inbox 可见，{t:'inbox'} 拉取）
            const to = String(msg.to || '').trim();
            const body = String(msg.body || '').slice(0, 400);
            if (!to || !body) { result = { ok: false, msg: 'letter 需要 to（昵称）与 body（信文）' }; continue; }
            const target = Array.from(state.online.values()).find(o => o.nick === to || String(o.uid) === to);
            if (!target) { result = { ok: false, msg: `收信人 ${to} 不在线（在线：${Array.from(state.online.values()).map(o => o.nick).join('/') || '无'}）` }; continue; }
            app.inboxPush(String(target.uid), nick, `[letter] ${body}`);
            publish(`给${target.nick}写了封信`);
            taskCount(state, app.tables, uid, 'letter');  // 任务链「互通书信/寄信」
            result = { ok: true, to: target.nick, msg: '信已投进对方邮局（对方 observe 的 inbox 可见）' };
          } else if (action === 'forecast') {
            // P2 气象台（北环小塔）：明日天气预告（日历确定性纯函数；投保钩子随经济类 M-B1 冻结，此处只播报）
            const day = currentGameDay(state, Date.now());
            const tm = calendarDay(day + 1);
            const hints: string[] = [];
            if (tm.weather === 'storm') hints.push(`明日风暴：作物受灾（保险赔付 ${STORM_INSURANCE_PER_PLANT}/株 次日发放）`);
            if (tm.weather === 'rain') hints.push('明日有雨（生长 x1.5，钓点丰收）');
            if (tm.festival) hints.push(`明日节日「${tm.festival}」：赛事锚点在村中央宴会厅（observe 的 festival 字段有明细）`);
            taskCount(state, app.tables, uid, 'forecast'); // 任务链「看天气/赴会准备」
            result = { ok: true, day, tomorrow: { season: tm.season, weather: tm.weather, festival: tm.festival }, hints, msg: `明日（第 ${day + 1} 天）${tm.weather === 'clear' ? '晴朗' : tm.weather === 'rain' ? '有雨' : tm.weather === 'snow' ? '下雪' : '风暴'}` };
          } else if (action === 'train') {
            // P2 健身房（东环新楼）：属性训练（力量/敏捷/亲和）+ 冷却；位置门：健身房门位 6 格内
            const gym = buildingTargetOf(municipalOf(app), 'gym');
            const curScene = apos.scene ?? 2;
            if (!gym || curScene !== 2) { result = { ok: false, msg: '训练需在村景健身房（先 move_to {near:"健身房"}）' }; continue; }
            const gx = Math.floor(gym.x / 100), gy = Math.floor(gym.y / 100);
            const inGym = Math.abs(Math.floor((apos.x ?? 0) / 100) - gx) <= 6 && Math.abs(Math.floor((apos.y ?? 0) / 100) - gy) <= 6;
            if (!inGym) { result = { ok: false, msg: `离健身房太远（需 move_to {near:"健身房"} 到门位附近）` }; continue; }
            const tr = trainAttr(state, uid, String(msg.attr || ''), Date.now());
            if (tr.ok) { taskCount(state, app.tables, uid, 'train'); app.log.append('task.progress', uid, { uid, type: 'train', n: 1 }); }
            result = tr.ok
              ? { ok: true, attr: msg.attr, level: tr.level, msg: tr.msg }
              : { ok: false, waitSec: tr.waitSec, msg: tr.msg };
          } else if (action === 'report') {
            // P2 银行（102 gfujia）：资产日报——只读快照写入 agent 日报文件（存取计息钩子 M-B1 冻结）
            const curScene = apos.scene ?? 2;
            if (curScene !== 102) { result = { ok: false, msg: '资产日报在银行办理（先 move_to {near:"银行"} 跨场景到 102）' }; continue; }
            const nameOfItem = (id: number) => app.tables.nameOf(id);
            const kn = (pm?.get('knapData') as { props?: Array<{ id: number; num: number }> } | undefined)?.props || [];
            const coins = kn.find(p => p.id === 1)?.num || 0;
            const knapItems = kn.filter(p => p.id !== 1).map(p => ({ id: p.id, num: p.num, name: nameOfItem(p.id) })).slice(0, 10);
            const day = currentGameDay(state, Date.now());
            const text = `资产日报：金币 ${coins}；背包 ${knapItems.length ? knapItems.map(k => `${k.name}x${k.num}`).join('、') : '空'}`;
            app.notes.writeDailyReport(app.usernameOf(uid), text, day);
            result = { ok: true, coins, items: knapItems, day, msg: `资产日报已存档（金币 ${coins}；${knapItems.length} 类物品）` };
          } else if (action === 'move_to') {
            // D1 执行确认闭环 + D3 交互环 + D6 跨场景：目标吸附可站立环 -> 全路径 -> 逐段发航点 + arrive 确认（盲推仅离线/debug 回落）
            // P2 near 目标解析：near=water|npc（交互环）或 建筑名（buildings.json -> 场景+门位像素；跨场景自动解门户）
            const nearRaw = typeof msg.near === 'string' ? msg.near : undefined;
            const ring = nearRaw === 'water' || nearRaw === 'npc' ? (nearRaw as 'water' | 'npc') : undefined;
            const curScene = apos.scene ?? 2;
            const building = nearRaw && !ring ? buildingTargetOf(municipalOf(app), nearRaw) : null;
            const muNames = Array.from(municipalOf(app).buildings.values()).flat().filter(b => !b.pending && b.door).map(b => b.name).join(' / ');
            // 地标也可作为 near 目标（村纪念碑/路口里程碑…）—— 引导文案里出现过，不列出来 Agent 会反复撞「无法解析」
            const lmNames = Array.from(municipalOf(app).landmarks.values()).flat().filter(l => l && l.name).map(l => l.name).slice(0, 8).join(' / ');
            if (nearRaw && !ring && !building) {
              result = { ok: false, msg: `near="${nearRaw}" 无法解析（可用：water / npc / 建筑名：${muNames || '无'}${lmNames ? '；地标名：' + lmNames : ''}）` }; continue;
            }
            // 场景 1 的家是私有的（B4 槽位化）：想去「家门口」时若落点是别人那一槽，
            // 改送玩家回自己家 —— 否则「主角家门楼」这类地标会变成只有 1 号玩家能用的死目标
            let ownHome: { x: number; y: number } | null = null;
            if (building && building.scene === 1) {
              const hdoc = homeSlots(app.dataDir);
              const myIdx = state.playerIdx.get(uid) || 1;
              if (homeSlotViolation(hdoc, myIdx, Math.floor(building.x / 100), Math.floor(building.y / 100))) {
                const mine = homeSpawnPx(hdoc, myIdx);
                if (mine) ownHome = mine;
              }
            }
            let targetScene = msg.scene === undefined ? curScene : Math.round(Number(msg.scene));
            const numOf = (v: unknown) => (v === undefined || v === null || v === '' ? NaN : Number(v));
            const cx0 = numOf(msg.x), cy0 = numOf(msg.y);
            const hasXY = Number.isFinite(cx0) && Number.isFinite(cy0);
            let tx = Math.floor(cx0 / 100), ty = Math.floor(cy0 / 100);
            if (building) { targetScene = building.scene; tx = Math.floor(building.x / 100); ty = Math.floor(building.y / 100); }
            // 去别人家门口 -> 改送回自己家（上面的 ownHome 判定）
            if (ownHome) { tx = Math.floor(ownHome.x / 100); ty = Math.floor(ownHome.y / 100); }
            // B4 槽位隔离：场景 1（家门口）按玩家加入序号分槽，跨槽目标直接拒
            // 注意：这里不要再用 spawnCell 覆盖 tx/ty —— 那是槽内局部坐标，会把
            // near「建筑/地标」解析出来的全局坐标毁掉（实测：near 主角家门楼 ->
            // 坐标被改成 (14,15) -> 误判「属于别人家」）。「没给任何目标」的情况
            // 由后面的入参校验统一报错；near 到别人家由上面的 ownHome 改送自己家。
            if (targetScene === 1) {
              const hdoc = homeSlots(app.dataDir);
              if (hdoc) {
                const myIdx = state.playerIdx.get(uid) || 1;
                const v = homeSlotViolation(hdoc, myIdx, tx, ty);
                if (v) { result = { ok: false, msg: v }; continue; }
              }
            }
            // 坐标既缺又非有限（如误传 target=...）时，旧路径把 NaN 一路带到 A*/BFS，
            // 最终统一报「目标不可达（被障碍包围）」，把入参问题误诊成地形问题。
            if (!ring && !building && !hasXY) {
              const got = Object.keys(msg).filter(k => !['t', 'seq', 'action'].includes(k));
              result = {
                ok: false,
                msg: `move_to 缺少目标坐标：请给像素坐标 x/y（如 {x:3050, y:3050}），或用 near（water / npc${muNames ? ` / 建筑名：${muNames}` : ''}）。`
                  + `本次收到字段：${got.length ? got.join(',') : '无'}（坐标字段名是 x 与 y）`,
              }; continue;
            }
            log.write('info', 'ws', `[agent-move_to] ${nick} 目标 ${building ? `「${building.name}」` : `(${msg.x},${msg.y})`} 当前 (${apos.x},${apos.y}) 场景 ${curScene}->${targetScene} near=${ring || building?.name || '-'}`);
            if (state.agentMoves.has(uid)) { result = { ok: false, msg: '上一个移动还没走完，请稍等' }; continue; }
            if (targetScene === curScene) {
              // 同场景：A* 逐格路径（现状主流程）
              const sx = Math.floor((apos.x ?? 0) / 100), sy = Math.floor((apos.y ?? 0) / 100);
              const nav = navOf(app, curScene);
              // D3：目标先吸附交互环（障碍格目标不再直接不可达；near=water 吸附水边；near=npc 吸附碰撞外一格）
              // near 未给 x/y：以当前位置为圆心搜最近交互格。原实现把 NaN 传进 snapInteraction，
              // 其 walk() 因 NaN>=0 为 false 恒返回 null -> 回落 [NaN,NaN]；
              // 再经 A*/BFS 回落成"已经在目标位置"，是一次静默成功的假回报。
              let goal: [number, number];
              if (ring && !hasXY) {
                const found = nav ? snapInteraction(nav, sx, sy, ring, 60) : null;
                if (!found) {
                  const altStand = nav ? bestStandCell(nav, sx, sy, [sx, sy], 60) : null;
                  result = { ok: false, msg: (ring === 'water' ? `当前位置 (${sx},${sy}) 周边 60 格内找不到可站立的水边` : `当前位置 (${sx},${sy}) 周边 60 格内找不到可交互目标`) + (altStand ? `；建议 move_to ${altStand[0] * 100 + 50},${altStand[1] * 100 + 50}` : '') };
                  continue;
                }
                goal = found;
              } else {
                goal = (nav && snapInteraction(nav, tx, ty, ring)) ?? [tx, ty];
              }
              const gx0 = goal[0], gy0 = goal[1];
              if (sx === gx0 && sy === gy0) { result = { ok: true, msg: '已经在目标位置，无需移动' }; continue; }
              let path = (nav && astarClearance(nav, sx, sy, gx0, gy0, { wallHug: msg.wallHug === true })) ?? bfsPath(app.tables, sx, sy, gx0, gy0);
              // 目标格在阻挡上且 A*/BFS 无法直达：吸附到 8 邻可站格重寻一次（杜绝「离目标太远」式死胡同）
              let gx = gx0, gy = gy0;
              if (!path && nav) {
                const alt = bestStandCell(nav, gx0, gy0, [sx, sy], 1);
                if (alt && (alt[0] !== sx || alt[1] !== sy)) {
                  const p2 = astarClearance(nav, sx, sy, alt[0], alt[1], { wallHug: msg.wallHug === true }) ?? bfsPath(app.tables, sx, sy, alt[0], alt[1]);
                  if (p2 && p2.length >= 2) {
                    log.write('info', 'ws', `[agent-move_to] 目标 ${gx0},${gy0} 不可直达，吸附到可站格 ${alt[0]},${alt[1]}`);
                    path = p2; gx = alt[0]; gy = alt[1];
                  }
                }
              }
              if (!path) {
                if (nav) result = { ok: false, msg: moveFailMsg([sx, sy], [gx, gy], nav, nav) };
                else result = { ok: false, msg: `目标不可达（被障碍包围）：从 ${sx},${sy} 到 ${gx},${gy}（无场景导航数据）` }; continue;
              }
              if (path.length < 2) { result = { ok: true, msg: '已经在目标位置，无需移动' }; continue; }
              // 曾经的"单段 <=60 格"硬上限是还没有航点确认环时的权宜：现在 D1 段确认环
              // 已经把长路线按每 4 格一航点拆段、逐段等 arrive 确认+偏差重规划，长度不再靠拒绝兜底。
              // 硬拒绝会让 70+ 步路线整段发不出去（agent 再换中途点，选中阻挡格又循环失败）。
              // 保留一个极宽的病理上限，防止 A* 跑出天文路径。
              if (path.length > 2000) { result = { ok: false, msg: `路径异常过长(${path.length}步)，已停止规划，请换目标` }; continue; }
              publish(`赶路中：前往 (${gx},${gy}) 附近`);
              apos.x = path[0][0] * 100 + 50; apos.y = path[0][1] * 100 + 50;
              // 航点抽稀（每 4 格一航点 + 终点；cellI = 该航点在 path 中的格序，盲推回调用）
              // 终点取实际路径末格（BFS 回落可能吸附到目标旁可走格，避免终点悬在障碍上）
              const [fpx, fpy] = path[path.length - 1];
              const wpScene = curScene;
              const wps: Array<{ scene: number; x: number; y: number; cellI: number }> = [];
              for (let k = 1; k < path.length; k += 4) wps.push({ scene: wpScene, x: path[k][0] * 100 + 50, y: path[k][1] * 100 + 50, cellI: k });
              wps.push({ scene: wpScene, x: fpx * 100 + 50, y: fpy * 100 + 50, cellI: path.length - 1 });
              const route: AgentRoute = {
                waypoints: wps, i: 0, misses: 0, totalMisses: 0,
                target: { scene: wpScene, x: fpx * 100 + 50, y: fpy * 100 + 50 },
                actual: { scene: wpScene, x: apos.x, y: apos.y },
                path, pathI: 0,
              };
              state.agentRoutes.set(uid, route);
              startNavTask(app, state, uid, apos, route, (out) => {
                send({ t: 'result', action, seq: msg.seq, ...(out as Record<string, unknown>) });
                log.write('info', 'ws', `[agent-move_to] ${nick} 任务结束: ${JSON.stringify(out)}`);
              });
              // L3 市政指引（roads-landmarks §4）：路线主路名（roadOf 反查，取路径上占比最高路段）
              let road: string | null = null;
              if (nav) {
                const rc = new Map<string, number>();
                for (const [cx, cy] of path) {
                  const rn = roadOf(nav, cx, cy);
                  if (rn) rc.set(rn, (rc.get(rn) || 0) + 1);
                }
                let top = 0;
                for (const [rn, n] of rc) if (n > top) { top = n; road = rn; }
              }
              result = {
                ok: true,
                msg: `已开始移动：${path.length - 1} 步 / ${wps.length} 航点${road ? `（沿「${road}」）` : ''}（客户端将按航点回报 arrive，偏差自动重规划）`,
                waypoints: wps.map(({ cellI, ...w }) => w),
                next: { index: 0, x: wps[0].x, y: wps[0].y },
                segMs: app.navArriveTimeoutMs,
                ...(road ? { road } : {}),
              };
              taskCount(state, app.tables, uid, 'move_to');   // 任务链「到达某处」以发起寻路为准（走完还有 arrive 确认环）
responseType = 'move_started';
              continue;
            }
            // 跨场景：D6 门户图 Dijkstra + 场景内 A*（planRoute 全量重规划级）
            const toNav = navOf(app, targetScene);
            if (!toNav) { result = { ok: false, msg: `场景 ${targetScene} 无导航数据（跨场景未启用）` }; continue; }
            // near=water|npc 是「本场景内找最近交互格」，不带坐标又跨场景时无搜索圆心，直接报错
            if (ring && !hasXY) { result = { ok: false, msg: `near="${ring}" 只能用于当前场景内寻路；跨场景请给 x/y，或用建筑名` }; continue; }
            const goal = snapInteraction(toNav, tx, ty, ring) ?? [tx, ty];
            const pr = planRoute(
              { scene: curScene, x: apos.x, y: apos.y },
              { scene: targetScene, x: goal[0] * 100 + 50, y: goal[1] * 100 + 50 },
              (sc) => navOf(app, sc), portalsOf(app), { wallHug: msg.wallHug === true },
            );
            if (!pr.ok) {
              const gk: 'open' | 'block' | 'water' | 'tree' | 'out' = toNav ? cellKindOf(toNav, goal[0], goal[1]) : 'out';
              const gkCn = { open: '空地', block: '建筑/障碍', water: '水面', tree: '树丛', out: '越界' } as Record<'open' | 'block' | 'water' | 'tree' | 'out', string>;
              const altCross = toNav ? bestStandCell(toNav, goal[0], goal[1], [tx, ty], 1) : null;
              result = { ok: false, msg: `${pr.msg || '跨场景不可达'}；目标格 ${goal[0]},${goal[1]}（${gkCn[gk]}）${altCross ? `；建议改投 ${altCross[0] * 100 + 50},${altCross[1] * 100 + 50}` : ''}` }; continue;
            }
            if (pr.waypoints.length < 1) { result = { ok: true, msg: '已经在目标位置，无需移动' }; continue; }
            publish(`跨场景赶路中：${curScene} -> ${targetScene}（${pr.waypoints.length} 航点）`);
            const wps2: Array<{ scene: number; x: number; y: number; cellI: number }> = pr.waypoints.map((w, i) => ({ scene: w.scene, x: w.x, y: w.y, cellI: i }));
            const route2: AgentRoute = {
              waypoints: wps2, i: 0, misses: 0, totalMisses: 0,
              target: { scene: targetScene, x: wps2[wps2.length - 1].x, y: wps2[wps2.length - 1].y },
              actual: { scene: curScene, x: apos.x, y: apos.y },
              path: null, pathI: 0, // 跨场景无逐格路径：盲推段粗步（含场景侧传送）
            };
            state.agentRoutes.set(uid, route2);
            startNavTask(app, state, uid, apos, route2, (out) => {
              send({ t: 'result', action, seq: msg.seq, ...(out as Record<string, unknown>) });
              log.write('info', 'ws', `[agent-move_to] ${nick} 跨场景任务结束: ${JSON.stringify(out)}`);
            });
            result = {
              ok: true,
              crossScene: true,
              msg: `跨场景移动：${pr.waypoints.length} 航点（场景切换段客户端走原版传送，其余按 arrive 确认）`,
              waypoints: wps2.map(({ cellI, ...w }) => w),
              next: { index: 0, x: wps2[0].x, y: wps2[0].y },
              segMs: app.navArriveTimeoutMs,
            };
            taskCount(state, app.tables, uid, 'move_to');   // 任务链「到达某处」以发起寻路为准（走完还有 arrive 确认环）
responseType = 'move_started';
          } else if (action === 'arrive') {
            // D1 确认环：agent/客户端确认到达第 i 个航点（偏差超限由服务端自动重规划；连续 3 次超限终止路线）
            const idx = Number(msg.index ?? 0);
            const ax = Number(msg.x ?? apos.x), ay = Number(msg.y ?? apos.y);
            if (deliverArrive(state, uid, { index: idx, x: ax, y: ay })) {
              result = { ok: true, matched: true, consumed: true };
              continue;
            }
            const route = state.agentRoutes.get(uid);
            if (!route) { result = { ok: false, msg: '无活动路线（先 move_to）' }; continue; }
            // 无待确认（盲推进行中 / 非本段）：只记录真实位置
            route.actual = { scene: apos.scene ?? 2, x: ax, y: ay };
            result = { ok: true, matched: false, index: idx, recorded: true, msg: '路线推进中（盲推分支），实际位置已记录' };
          } else if (action === 'talk') {
            const npcId = Number(msg.npcId || msg.id);
            const npc = app.tables.npcs.find(n => n.id === npcId);
            if (!npc) { result = { ok: false, msg: '没有这个 NPC（id 1-26）' }; continue; }
            const shop = shopOf(app)[npcId];
            const priceLines = !shop || !shop.length ? null
              : shop.map(([itemId, price]) => {
                  const it = app.tables.items.find(x => x.id === itemId);
                  return `${it ? (it.name ?? '物品' + itemId) : '物品' + itemId}（id=${itemId}）${price} 金币/个`;
                });
            const pricePart = !priceLines ? `${npc.name}：我只是个村民，不卖东西。`
              : `${npc.name}：我这里的货：${priceLines.join('，')}。报物品 id 和数量就能买。`;
            const persona = npc.persona;
            const fallback = persona ? persona.tagline : '嗯。';
            if (persona && app.cognition?.llm) {
              const day = currentGameDay(state, Date.now());
              const tm = calendarDay(day);
              // 天气/季节给模型中文名：原始键（clear/spring）会被 LLM 原样念给玩家听
              const WX_CN: Record<string, string> = { clear: '晴', rain: '雨', snow: '雪', storm: '风暴' };
              const SEASON_CN: Record<string, string> = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' };
              // P3：规则上下文完整版一次拼装（权威源），对话与归因共用同一份 rulesHash
              const rules = rulesPrompt(app, { budget: 'full', uid });
              const system = npcDialoguePrompt({ npcName: npc.name || `NPC${npcId}`, identity: persona.identity, tagline: persona.tagline, desc: persona.desc, day, seasonCn: SEASON_CN[tm.season] ?? tm.season, weatherCn: WX_CN[tm.weather] ?? tm.weather, festival: tm.festival, gossip: (() => { const g = latestGossip(state); return g ? g.text : null; })() }, rules);
              const userMsg = String(msg.text || '你好');
              ;(async () => {
                try {
                  const reply = await app.cognition.llm(uid).chat(uid, system, userMsg, 'dialogue') ?? fallback;
                  // 归因：把本次对话依据的规则版本 hash 记进行为流水（回答质量可追责到规则版本）
                  // 归因记在同一条 talk 流水上（不另开 talk_npc：通用出口已记一条，会变双份且 actionCn 无中文名）
                  const lastOp = opsOf(state, uid, 1)[0];
                  if (lastOp && lastOp.action === 'talk') {
                    lastOp.detail = `与 ${npc.name} 对话：${String(reply).slice(0, 60)}`;
                    lastOp.rulesHash = rules.rulesHash;
                  }
                  send({ t: 'result', action: 'talk', seq: msg.seq, ok: true, npcId, dialogue: reply, msg: `${npc.name}：${reply}`, rulesHash: rules.rulesHash });
                } catch (e) { log.write('warn', 'ws', `[talk] NPC 对话失败（已降级为 tagline）`, { err: e instanceof Error ? e.message : String(e) }); }
              })();
            }
            // 无 persona / 无认知栈时同步给一句 tagline，不让玩家的搭话落空（dialogue=null 像哑巴）
            const syncReply = persona ? persona.tagline : `……（${npc.name}似乎不太想说话）`;
            taskCount(state, app.tables, uid, 'talk');   // 任务链「询价/搭话」：NPC 对话也算 talk
            app.log.append('task.progress', uid, { uid, type: 'talk', n: 1 });
            result = { ok: true, msg: `${pricePart}\n${npc.name}：${syncReply}`, priceList: priceLines, dialogue: syncReply };
          } else if (action === 'buy') {
            const itemId = Number(msg.itemId || msg.item);
            const count = Math.max(1, Number(msg.count || 1));
            const br = doBuy(state, app.tables, uid, itemId, count, shopOf(app));
            if (br.ok) {
              // 事件溯源：金币消耗 + 物品获得
              app.log.append('item.consumed', uid, { uid, itemId: 1, num: br.bought!.total });
              app.log.append('item.gained', uid, { uid, itemId, num: count });
              taskCount(state, app.tables, uid, 'buy', count);
              app.log.append('task.progress', uid, { uid, type: 'buy', n: count });
              publish('正在购买' + (br.bought?.name || ''));
              result = { ok: true, bought: br.bought, coins: br.coins };
            } else {
              result = { ok: false, msg: br.msg };
            }
          } else if (action === 'trade') {
            // B1.2 CDA 订单簿：op=place|cancel|book；place {item, side, price, qty} / cancel {item, orderId}
            const op = String(msg.op || 'place');
            const itemId = Number(msg.itemId || msg.item);
            if (op === 'book') {
              const v = app.market.marketView(itemId);
              const bk = v.book;
              result = {
                ok: true, book: bk,
                msg: `物品${itemId}订单簿 买盘[${bk.bids.map(l => `${l.price}x${l.qty}`).join('/') || '空'}] 卖盘[${bk.asks.map(l => `${l.price}x${l.qty}`).join('/') || '空'}]${bk.last ? ` 最近成交 ${bk.last.price}x${bk.last.qty}` : ''}（含 10% 系统手续费，卖方实收 90%）`,
              };
            } else if (op === 'cancel') {
              const cr = app.market.cancel(uid, itemId, Number(msg.orderId));
              publish(cr.ok ? '撤单' : '撤单失败');
              result = cr.ok ? { ok: true, msg: '已撤单（预留已退还）' } : { ok: false, msg: cr.msg };
            } else {
              // 资损兜底（契约 §6）：side/qty/price/item 逐项显式校验。
              // 旧实现把非法 side 静默当 buy、qty 静默纠成 1，两者都会真实成交 ——
              // 玩家/Agent 收到一句「已挂单 1 手」却看不出参数被改写。现在一律拒单、不成交。
              const v = validateTradePlace(msg as Record<string, unknown>, app.tables.items);
              if (!v.ok) { result = { ok: false, msg: v.msg }; continue; }
              const pr = app.market.place(uid, v.item, v.side, v.price, v.qty);
              if (pr.ok) {
                taskCount(state, app.tables, uid, 'trade', v.qty);
                app.log.append('task.progress', uid, { uid, type: 'trade', n: v.qty });
                publish(`${v.side === 'buy' ? '买入' : '卖出'}订单 ${v.qty}x 物品${v.item} @ ${v.price}`);
                // 行情广播：在线玩家收 tick；agent 端 result 带逐笔成交明细
                const last = pr.fills && pr.fills.length ? pr.fills[pr.fills.length - 1] : null;
                for (const [, p] of state.online) sendTo(p, { t: 'market.tick', item: v.item, last });
              }
              result = tradeReceipt(pr, v.side);
            }
          } else if (action === 'recycle') {
            // 批4 P2：基础资源消耗出口。木材从「挂单→被买→压背包」的死账变成可回炉的原料。
            // 回收价由 RECYCLE_RATE 唯一决定（见 shop.ts），刻意低于 NPC 收购参考六折，
            // 让订单簿仍是主卖货通道，回炉只当保底出口。
            const rc = doRecycle(state, app.tables, uid, Number(msg.itemId || msg.item), Number(msg.qty || 1));
            if (rc.ok && rc.recycled) {
              taskCount(state, app.tables, uid, 'trade', rc.recycled.qty);
              app.log.append('trade.recycle', uid, { itemId: rc.recycled.id, qty: rc.recycled.qty, coins: rc.recycled.coins });
              app.log.append('task.progress', uid, { uid, type: 'trade', n: rc.recycled.qty });
              publish('打铁炉回炉 ' + rc.recycled.qty + 'x ' + rc.recycled.name);
              result = { ...rc, msg: `打铁炉回炉 ${rc.recycled.qty}x ${rc.recycled.name}，得金币 ${rc.recycled.coins}` };
            } else {
              result = { ok: false, msg: rc.msg };
            }
          } else if (['till', 'water', 'plant', 'harvest', 'chop', 'place'].includes(action)) {
            // 近邻格动作统一入参门：缺有效 x/y 会让 normXY 产出 NaN，
            // 随后「Math.abs(NaN-px)>1」恒真 → 误报"离目标太远"，把入参问题说成位置问题。
            // 在此点名收到什么、给正确写法（与 move_to 的 hasXY 前置校验同一模式）。
            const nx = msg.x === undefined ? undefined : Number(msg.x);
            const ny = msg.y === undefined ? undefined : Number(msg.y);
            if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
              const got: string[] = [];
              if (msg.x === undefined && msg.y === undefined) got.push('x 和 y 都没传');
              else { if (!Number.isFinite(nx)) got.push(`x 收到 ${JSON.stringify(msg.x)}`); if (!Number.isFinite(ny)) got.push(`y 收到 ${JSON.stringify(msg.y)}`); }
              result = { ok: false, msg: `${action} 需要目标格像素坐标 x/y（如 {x:13350, y:5850}，站在目标相邻格）；${got.join('，')}` };
              continue;
            }
          }
          if (action === 'till') {
            const _t = normXYOf(app, msg.x, msg.y);
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            const _nav = navOf(app, apos.scene ?? 2); const _pre = _nav ? actionPrecheck(_nav, [gx, gy], [px, py]) : (Math.abs(gx - px) > 1 || Math.abs(gy - py) > 1 ? { ok: false, reason: 'far', msg: '离目标太远（需要站在目标格相邻格）' } : { ok: true }); if (!_pre.ok) { result.msg = _pre.msg; continue; }
            if (plotAt(state, gx, gy)) { result.msg = '这块地已经犁过了'; continue; }
            if (plantAtWorld(state, gx, gy)) { result.msg = '这个格子上有植物了'; continue; }
            if (waterAt(app.tables, gx, gy) || blockedAt(app.tables, gx, gy)) { result.msg = '这个格子不能犁（水面/障碍）'; continue; }
            if (!soilAt(app.tables, gx, gy)) { result.msg = `这个格子不是可耕种土地（${gx},${gy}）`; continue; }
            worldPlots(state).push({ x: gx, y: gy, plantUID: 0, farmType: 1, owner: uid });
            state.persist();
            app.log.append('plot.tilled', uid, { x: gx, y: gy, owner: uid });
            taskCount(state, app.tables, uid, 'till');
            app.log.append('task.progress', uid, { uid, type: 'till', n: 1 });
            publish(`正在犁地 (${gx},${gy})`);
            result = { ok: true, tilled: { gx, gy }, msg: `犁好了 (${gx},${gy}) 的田地，可以播种了` };
          } else if (action === 'water') {
            const _t = normXYOf(app, msg.x, msg.y);
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            const _nav = navOf(app, apos.scene ?? 2); const _pre = _nav ? actionPrecheck(_nav, [gx, gy], [px, py]) : (Math.abs(gx - px) > 1 || Math.abs(gy - py) > 1 ? { ok: false, reason: 'far', msg: '离目标太远（需要站在目标格相邻格）' } : { ok: true }); if (!_pre.ok) { result.msg = _pre.msg; continue; }
            const p = cropAtWorld(state, gx, gy);
            if (!p) { result.msg = '这个格子上没有作物可浇'; continue; }
            if (p.farmType !== 1) { result.msg = '这是场景植物，不需要浇水'; continue; }
            const crop = app.tables.cropOf(p.plantId);
            if (!crop) { result.msg = '未知作物'; continue; }
            if ((p.growDay ?? 0) >= crop.days) { result.msg = `${crop.name}已经成熟了，直接收获吧`; continue; }
            const nowT = Date.now();
            p.sownAt = Math.max(p.sownAt! - app.growDayMs, nowT - app.growDayMs * crop.days);
            p.growDay = Math.min(crop.days, Math.floor((nowT - p.sownAt) / app.growDayMs));
            state.persist();
            app.log.append('crop.watered', uid, { uId: p.uId, sownAt: p.sownAt!, growDay: p.growDay! });
            taskCount(state, app.tables, uid, 'water');
            app.log.append('task.progress', uid, { uid, type: 'water', n: 1 });
            publish(`正在给${crop.name}浇水`);
            result = { ok: true, watered: { crop: crop.name, gx, gy }, msg: `给${crop.name}浇了水，生长推进（${p.growDay}/${crop.days}天）` };
          } else if (action === 'plant') {
            const seedId = Number(msg.itemId || msg.seed);
            const crop = PLANT_CROPS[seedId];
            if (!crop) { result.msg = `没有这种种子（可用种子 id：${Object.keys(PLANT_CROPS).join('/')}，先用 buy 买）`; continue; }
            const _t = normXYOf(app, msg.x, msg.y);
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            const _nav = navOf(app, apos.scene ?? 2); const _pre = _nav ? actionPrecheck(_nav, [gx, gy], [px, py]) : (Math.abs(gx - px) > 1 || Math.abs(gy - py) > 1 ? { ok: false, reason: 'far', msg: '离目标太远（需要站在目标格相邻格）' } : { ok: true }); if (!_pre.ok) { result.msg = _pre.msg; continue; }
            if (!knapHas(pm, seedId, 1)) { result.msg = `背包里没有 ${crop.name}种子（先用 buy 买 id=${seedId}）`; continue; }
            if (!soilAt(app.tables, gx, gy) && !plotAt(state, gx, gy)) { result.msg = `这个格子不能种（${gx},${gy}）：不是可种土或农田`; continue; }
            if (plantAtWorld(state, gx, gy)) { result.msg = '这个格子已经有植物了'; continue; }
            // 不能给别人种地：犁过的地归犁它的人（偷菜仍允许，见 harvest —— 故意不判 owner）
            const _sowBlocked = sowBlockedByOtherOwner(state, gx, gy, uid);
            if (_sowBlocked) {
              // 用昵称而不是裸 uid：玩家读不懂 u1a2b3c 是谁的地
              const _plotOwner = String(worldPlots(state).find(pl => pl.x === gx && pl.y === gy)?.owner ?? '');
              const _ownerNick = _plotOwner ? nickOf(app, _plotOwner) : _plotOwner;
              result = {
                ok: false, code: 'sow-other-plot', owner: _plotOwner,
                msg: _ownerNick ? `这块地是 ${_ownerNick} 的，不能替他种` : _sowBlocked,
              };
              continue;
            }
            knapSub(pm, seedId, 1);
            // owner：植株归属。save-guard 的菜地合并靠它判定「谁能改这一株」，
            // 风暴保险（calendar.ts:133 `if (v.owner)`）也靠它 —— 此前没写，保险是死代码。
            const p = { uId: nextPlantUid(state), plantId: crop.plantId, x: gx, y: gy, hp: 10, farmType: 1, growDay: 0, sownAt: Date.now(), owner: uid };
            worldPlants(state).push(p);
            const plot = worldPlots(state).find(pl => pl.x === gx && pl.y === gy);
            if (plot) plot.plantUID = p.uId;
            state.persist();
            app.log.append('plant.sown', uid, { uId: p.uId, plantId: crop.plantId, x: gx, y: gy, sownAt: p.sownAt, owner: uid });
            app.log.append('item.consumed', uid, { uid, itemId: seedId, num: 1 });
            taskCount(state, app.tables, uid, 'plant');
            app.log.append('task.progress', uid, { uid, type: 'plant', n: 1 });
            // 事件可见性（契约 §7）：plant 是农业链路里唯一没有 publish 的写操作，
            // Agent 播种时在场玩家连一句「正在播种」都收不到
            publish('正在播种' + crop.name);
            result = { ok: true, planted: { crop: crop.name, gx, gy, uid: p.uId }, msg: `种下了${crop.name}（${crop.days} 天后成熟，growDay=${p.growDay}）` };
          } else if (action === 'harvest') {
            const _t = normXYOf(app, msg.x, msg.y);
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            const _nav = navOf(app, apos.scene ?? 2); const _pre = _nav ? actionPrecheck(_nav, [gx, gy], [px, py]) : (Math.abs(gx - px) > 1 || Math.abs(gy - py) > 1 ? { ok: false, reason: 'far', msg: '离目标太远（需要站在目标格相邻格）' } : { ok: true }); if (!_pre.ok) { result.msg = _pre.msg; continue; }
            const _holderplot = claimHolder(state, 'plot', `plot@${gx},${gy}`);
            if (_holderplot && _holderplot !== uid) { result = { ok: false, holder: _holderplot, msg: `这块地已被 ${_holderplot} 认领（5 分钟后可接管）` }; continue; }
            const p = cropAtWorld(state, gx, gy);
            if (!p) { result.msg = '这个格子上没有作物'; continue; }
            if (p.farmType !== 1) { result.msg = '这不是你种的作物（是场景植物）'; continue; }
            const crop = app.tables.cropOf(p.plantId);
            if (!crop) { result.msg = '未知作物'; continue; }
            if ((p.growDay ?? 0) < crop.days) { result.msg = `${crop.name}还没成熟（${p.growDay ?? 0}/${crop.days} 天）`; continue; }
            worldPlants(state).splice(worldPlants(state).indexOf(p), 1);
            const plot = worldPlots(state).find(pl => pl.plantUID === p.uId);
            if (plot) plot.plantUID = 0;
            // M12 品质：收获时 roll（确定性种子），金/银按 bonus 额外产出
            // rollQuality 只返回 {quality, bonus}：基础产出 1 + 品质溢额 bonus
            // （旧写法解构 qty 得到 undefined，knapAdd 判 !Number.isFinite 直接 return，作物永不入包）
            const { quality, bonus } = rollQuality(uid, p.uId);
            const qty = 1 + bonus;
            knapAdd(pm, crop.cropItemId, qty);
            state.persist();
            app.log.append('crop.harvested', uid, { uId: p.uId, quality, qty });
            app.log.append('item.gained', uid, { uid, itemId: crop.cropItemId, num: qty });
            taskCount(state, app.tables, uid, 'harvest');
            app.log.append('task.progress', uid, { uid, type: 'harvest', n: 1 });
            publish('正在收获' + crop.name);
            // B11 秋丰收：收获次数计分（仅丰收日生效）
            recordFestivalScore(app, uid, 1, 'harvest');
            const qTxt = QUALITY_CN[quality];
            result = { ok: true, harvested: { crop: crop.name, itemId: crop.cropItemId, qty, quality }, msg: `收获了${crop.name} ×${qty}（${qTxt}品质）${qty > 1 ? '（品质溢额）' : ''}，已放入背包` };
          } else if (action === 'chop') {
            const _t = normXYOf(app, msg.x, msg.y);
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            const _nav = navOf(app, apos.scene ?? 2); const _pre = _nav ? actionPrecheck(_nav, [gx, gy], [px, py]) : (Math.abs(gx - px) > 1 || Math.abs(gy - py) > 1 ? { ok: false, reason: 'far', msg: '离目标太远（需要站在目标格相邻格）' } : { ok: true }); if (!_pre.ok) { result.msg = _pre.msg; continue; }
            // 砍树关键段完全同步：查树 -> 判死 -> 扣血 -> 移除在同一同步块内连排完成，
            // 中间不得插入 await 或任何异步调用（含会落盘的 growPlants）—— 否则同帧第二个主体
            // 能在「已扣血未移除」的窗口重新找到旧对象，二次结算刷木材
            const plants = worldPlants(state);
            const p = plants.find(pl => pl.x === gx && pl.y === gy && treeOf(pl));
            if (!p) { result.msg = '这个格子上没有树'; continue; }
            const _holdertree = claimHolder(state, 'tree', `tree@${gx},${gy}`);
            if (_holdertree && _holdertree !== uid) { result = { ok: false, holder: _holdertree, msg: `这块资源已被 ${_holdertree} 认领（act claims 看清单；5 分钟后可接管）` }; continue; }

            const hp0 = p.hp ?? 10; // ?? 而非 ||：hp===0 的已倒树不能当成"没砍过"复活成 10 再发一份木材
            if (hp0 <= 0) { result = { ok: false, msg: '这棵树已经倒了（无可砍）' }; continue; }
            p.hp = hp0 - 20;
            if (p.hp <= 0) {
              plants.splice(plants.indexOf(p), 1); // 当场同步移除，彻底阻断同帧并发二次结算
              const plot = worldPlots(state).find(pl => pl.plantUID === p.uId);
              if (plot) plot.plantUID = 0;
              knapAdd(pm, 18, 3);
              state.persist();
              app.log.append('tree.chopped', uid, { uId: p.uId, hp: p.hp });
              app.log.append('item.gained', uid, { uid, itemId: 18, num: 3 });
              taskCount(state, app.tables, uid, 'chop');
              app.log.append('task.progress', uid, { uid, type: 'chop', n: 1 });
              publish('正在砍树');
              result = { ok: true, msg: '树被砍倒了！获得木材 ×3（id=18）' };
            } else {
              state.persist();
              app.log.append('tree.chopped', uid, { uId: p.uId, hp: p.hp });
              result = { ok: true, msg: `砍了一斧头，树还剩 ${p.hp} HP（再砍几斧就倒）` };
            }
          } else if (action === 'fish') {
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            let nearWater = false;
            for (let dy = -1; dy <= 1 && !nearWater; dy++)
              for (let dx = -1; dx <= 1; dx++) if (waterAt(app.tables, px + dx, py + dy)) { nearWater = true; break; }
            if (!nearWater) { result.msg = `不在水边（当前位置 (${px},${py}) 附近没有水域）。请 move_to 到河边再钓`; continue; }
            if (!knapHas(pm, 6, 1)) { result.msg = '没有鱼竿（id=6）'; continue; }
            // 采集冷却：脚本无法原地无限刷鱼（资源守恒，防通胀）
            const fg = gate(state, uid, 'fish', FISH_COOLDOWN_MS, Date.now());
            if (!fg.ok) { result.msg = `鱼还没上钩（甩竿后需等 ${fg.waitSec} 秒）`; result.waitSec = fg.waitSec; continue; }
            const fseed = freshSeed();
            const fid = pickWeightedSeeded(FISH_POOL, fseed);
              knapAdd(pm, fid, 1);
              state.persist();
              app.log.append('fish.caught', uid, { uid, itemId: fid, seed: fseed });
              taskCount(state, app.tables, uid, 'fish');
              app.log.append('task.progress', uid, { uid, type: 'fish', n: 1 });
              // B11 夏钓赛：钓鱼价值累计计分（仅钓赛日生效）
              recordFestivalScore(app, uid, app.tables.items.find(x => x.id === fid)?.sell_price ?? 0, 'fishing');
            publish('正在钓鱼');
            result = { ok: true, caught: { itemId: fid, name: nameOf(app, fid) }, msg: `钓到一条${nameOf(app, fid)}！已放入背包` };
          } else if (action === 'mine') {
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            const mineIdx = app.tables.mineSpots.findIndex(sp => Math.abs(sp.gx - px) <= 2 && Math.abs(sp.gy - py) <= 2);
            if (mineIdx < 0) { result.msg = '附近没有矿山（在村庄边缘的矿点附近才能挖矿）'; continue; }
            const _holdermine = claimHolder(state, 'mine', `mine@${mineIdx}`);
            if (_holdermine && _holdermine !== uid) { result = { ok: false, holder: _holdermine, msg: `这个矿点已被 ${_holdermine} 认领（5 分钟后可接管）` }; continue; }
            if (!knapHas(pm, 58, 1)) { result.msg = '没有镐（id=58）'; continue; }
            // 采集冷却：挖矿更耗体力，冷却更长
            const mg = gate(state, uid, 'mine', MINE_COOLDOWN_MS, Date.now());
            if (!mg.ok) { result.msg = `还没缓过劲来（挖一镐后需歇 ${mg.waitSec} 秒）`; result.waitSec = mg.waitSec; continue; }
            const mseed = freshSeed();
            const mid = pickWeightedSeeded(MINE_POOL, mseed);
            knapAdd(pm, mid, 1);
            state.persist();
            app.log.append('ore.mined', uid, { uid, itemId: mid, seed: mseed });
            taskCount(state, app.tables, uid, 'mine');
            app.log.append('task.progress', uid, { uid, type: 'mine', n: 1 });
            // 事件可见性（契约 §7）：act mine 此前同样没有 publish
            publish('正在挖矿');
            result = { ok: true, mined: { itemId: mid, name: nameOf(app, mid) }, msg: `挖到一块${nameOf(app, mid)}！已放入背包` };
          } else if (action === 'place') {
            const itemId = Number(msg.itemId || msg.item);
            const it = app.tables.items.find(x => x.id === itemId);
            if (!it || it.type !== 9) { result.msg = '这不是可放置的物品（type=9）'; continue; }
            const level = it.param1;
            // 与 legacy 等价：level 缺省（undefined）通过校验，落盘后按 1 级处理
            if (level !== undefined && (level < 1 || level > 3)) { result.msg = `${it.name}不能作为洒水器安装`; continue; }
            const _t = normXYOf(app, msg.x, msg.y);
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            const px = Math.floor((apos.x ?? 0) / 100), py = Math.floor((apos.y ?? 0) / 100);
            const _nav = navOf(app, apos.scene ?? 2); const _pre = _nav ? actionPrecheck(_nav, [gx, gy], [px, py]) : (Math.abs(gx - px) > 1 || Math.abs(gy - py) > 1 ? { ok: false, reason: 'far', msg: '离目标太远（需要站在目标格相邻格）' } : { ok: true }); if (!_pre.ok) { result.msg = _pre.msg; continue; }
            if (!knapHas(pm, itemId, 1)) { result.msg = `背包里没有 ${it.name}（先用 buy 买 id=${itemId}）`; continue; }
            if (worldSprinklers(state).find(s => s.x === gx && s.y === gy)) { result.msg = '这个格子已经安装了洒水器'; continue; }
            if (waterAt(app.tables, gx, gy) || blockedAt(app.tables, gx, gy)) { result.msg = '这个格子不能安装洒水器（水面/障碍）'; continue; }
            knapSub(pm, itemId, 1);
            worldSprinklers(state).push({ x: gx, y: gy, level, owner: uid });
            state.persist();
            app.log.append('item.consumed', uid, { uid, itemId, num: 1 });
            app.log.append('sprinkler.placed', uid, { x: gx, y: gy, level: level ?? 0, owner: uid });
            const rangeLabel: Record<number, string> = { 1: '3×3', 2: '5×5', 3: '7×7' };
            const rangeTxt = rangeLabel[level ?? 1];
            taskCount(state, app.tables, uid, 'place');   // 任务链「安装洒水器/庭院布置」
            // 玩家端可见性：此前 act place 只写世界桶、不广播，Agent 装的洒水器在画面里「凭空消失」
            publish(`正在安装${it.name}（覆盖 ${rangeTxt}）`);
            result = { ok: true, placed: { name: it.name, gx, gy, level, range: rangeTxt }, msg: `已安装${it.name}（覆盖 ${rangeTxt} 范围，每天自动浇水2次）` };
          } else if (action === 'adopt') {
            // B9 领养动物（受畜棚容量限制）
            const animalId = Number(msg.animalId || msg.itemId || 1);
            const _t = normXYOf(app, msg.x, msg.y);
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            const r = adoptAnimal(state, app.tables, uid, animalId, gx * 100 + 50, gy * 100 + 50, currentGameDay(state));
            if (r.ok) {
              app.log.append('animal.adopted', uid, { uid, animalId, uId: r.uId, x: gx, y: gy });
              publish(`领养了 ${ANIMALS[animalId]?.name || '动物'}`);
            }
            result = r;
          } else if (action === 'feed') {
            const animalUid = Number(msg.animalUid ?? msg.uId);
            const foodItemId = msg.itemId !== undefined ? Number(msg.itemId) : undefined;
            const r = feedAnimal(state, uid, animalUid, foodItemId);
            if (r.ok) app.log.append('animal.fed', uid, { uid, animalUid, itemId: foodItemId });
            result = r;
          } else if (action === 'pet') {
            const animalUid = Number(msg.animalUid ?? msg.uId);
            const r = petAnimal(state, uid, animalUid);
            result = r;
          } else if (action === 'build') {
            const type = String(msg.type || '');
            // 缺坐标时落到"自己所在格"（apos），避免 NaN 坐标落成 null 设施 + 同格防重失效（P1 刷币）
            const hasXY = Number.isFinite(Number(msg.x)) && Number.isFinite(Number(msg.y));
            const _t = hasXY
              ? normXYOf(app, msg.x, msg.y)
              : { x: Math.floor((apos.x ?? 0) / 100) * 100 + 50, y: Math.floor((apos.y ?? 0) / 100) * 100 + 50 };
            const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
            if (!Number.isFinite(gx) || !Number.isFinite(gy) || gx < 0 || gy < 0 || gx >= app.tables.gridW || gy >= app.tables.gridH) {
              result = { ok: false, msg: `建造需有效坐标（格 ${Number.isFinite(gx) ? gx : '?'},${Number.isFinite(gy) ? gy : '?'} 越界或缺 x/y），先 move 到目标格再建` };
              continue;
            }
            const r = buildFacility(state, uid, type as 'barn' | 'mill' | 'kitchen' | 'kiln' | 'forge', gx, gy);
            if (r.ok) {
              app.log.append('facility.built', uid, { uid, type, x: gx, y: gy });
              publish(`建造了 ${type}`);
            }
            result = r;
          } else if (action === 'cook') {
            const recipeId = Number(msg.recipeId || 2);
            const r = cook(app, uid, recipeId);
            if (r.ok) publish(`烹饪：${r.out?.name}`);
            result = r;
          } else if (action === 'animals') {
            const list = worldAnimals(state).map(a => ({ uId: a.uId, animal: ANIMALS[a.animalId]?.name, stage: (a.growDay ?? 0) + '/' + (ANIMALS[a.animalId]?.growDays ?? 0), satiety: a.satiety, mood: a.mood, owner: a.owner }));
            result = { ok: true, list };
          } else if (action === 'decor_place') {
            const houseId = Number(msg.houseId ?? (state.playersDb.get(uid)?.get('playerData') as { houseId?: number } | undefined)?.houseId ?? 2);
            const decorId = Number(msg.decorId ?? msg.itemId);
            const _t = normXYOf(app, msg.x, msg.y);
            const px = Math.floor(_t.x / 100) * 100 + 50, py = Math.floor(_t.y / 100) * 100 + 50;
            const r = placeDecor(state, app.tables, uid, houseId, decorId, px, py);
            if (r.ok) app.log.append('decor.placed', uid, { uid, houseId, decorId, x: px, y: py });
            result = r;
          } else if (action === 'decor_remove') {
            const _t = normXYOf(app, msg.x, msg.y);
            const px = Math.floor(_t.x / 100) * 100 + 50, py = Math.floor(_t.y / 100) * 100 + 50;
            const r = removeDecor(state, app.tables, uid, px, py);
            if (r.ok) app.log.append('decor.removed', uid, { uid, x: px, y: py });
            result = r;
          } else if (action === 'courtyard') {
            const houseId = Number(msg.houseId ?? (state.playersDb.get(uid)?.get('playerData') as { houseId?: number } | undefined)?.houseId ?? 2);
            const score = courtyardScore(state, app.tables, uid);
            const comp = courtyardCompletion(state, app.tables, uid, houseId);
            const rank = courtyardContest(app);
            taskCount(state, app.tables, uid, 'courtyard'); // 任务链「庭院竞赛/布置验收」
            result = { ok: true, score, completion: Math.round(comp * 100) + '%', rank: rank.slice(0, 10) };
          } else if (action === 'stall') {
            // B11 节日集市开摊：摊位费 = 基础 100 × B3 通胀回收系数（节日日集市开启）
            // M-B1 影子观察窗判门前冻结（economy-gates）：此前无闸，实际已向玩家收费，与 hooks 声明相反
            if (!economyHookEnabled('stall')) { result = { ok: false, msg: economyHookFrozenMsg('stall', '集市开摊') }; continue; }
            const fest = activeFestival(app);
            if (!fest) { result = { ok: false, msg: '今天不是节日，集市未开启（每季最后一天有节日）' }; continue; }
            const fee = stallFee(app);
            if (!knapSub(pm, 1, fee)) { result = { ok: false, msg: `金币不足（摊位费 ${fee}）` }; continue; }
            const stalls = (state.world.get('afStalls') as Array<{ uid: string; ts: number }> || []);
            if (!stalls.some(s => s.uid === uid)) stalls.push({ uid, ts: Date.now() });
            state.world.set('afStalls', stalls);
            state.persist();
            taskCount(state, app.tables, uid, 'stall');   // 任务链「节日开摊」
            app.log.append('market.stall', uid, { uid, fee, festival: fest });
              publish(`${nick} 在集市开了摊位（费 ${fee}）`);
              result = { ok: true, fee, festival: fest, msg: `已在${fest}集市开摊（摊位费 ${fee}，含通胀系数）` };
            } else if (action === 'delegate') {
              // F 包委托栏：publish {task,itemId,num} / accept {id} / complete {id} / list
              const op = String(msg.op || 'list');
              const tick = Date.now();
              if (op === 'publish') {
                const r = delegatePublish(state, uid, String(msg.task || '未注明任务'), Number(msg.itemId || 1), Math.max(1, Math.min(9999, Number(msg.num || 1))), tick);
                if (r.ok) {
                  taskCount(state, app.tables, uid, 'delegate');  // 任务链「挂出委托」
                  app.log.append('delegate.published', uid, { uid, id: r.id, task: String(msg.task), itemId: Number(msg.itemId || 1), num: Number(msg.num || 1) });
                  recordGossip(state, tick, 'delegate', `${nick} 挂出委托「${String(msg.task || '未注明任务')}」，报酬 ${Number(msg.num || 1)}${msg.itemId === 1 ? ' 金币' : ''}`);
                }
                result = r;
              } else if (op === 'accept') {
                const r = delegateAccept(state, String(msg.id || ''), uid, tick);
                if (r.ok) { app.log.append('delegate.accepted', uid, { uid, id: String(msg.id) }); }
                result = r;
              } else if (op === 'complete') {
                const r = delegateComplete(state, String(msg.id || ''), tick);
                if (r.ok) {
                  app.log.append('delegate.done', uid, { uid, id: String(msg.id) });
                  recordGossip(state, tick, 'delegate', `委托 ${String(msg.id)} 已完成，报酬已结算`);
                }
                result = r;
              } else {
                const filter = msg.filter === 'accepted' ? 'accepted' : (msg.filter === 'by' ? 'by' : undefined);
                result = { ok: true, list: delegateList(state, uid, filter).map(x => ({ ...x, text: x.task })) };
              }
            } else if (action === 'claim' || action === 'release' || action === 'claims') {
              // C 包抢占原子化：给玩家/Agent 的真实入口（此前只有单测，机制对玩家不可见）
              // act claim {kind:'tree'|'plot'|'mine', x,y} / act release {…} / act claims（我的认领清单）
              const tick = Date.now();
              if (action === 'claims') {
                const mine = myClaims(state, uid);
                const near = mine.map(c => {
                  const [gx, gy] = c.ref.includes('@') ? [Number(c.ref.split('@')[1]), Number(c.ref.split('@')[2] || 0)] : [NaN, NaN];
                  return { kind: c.kind, ref: c.ref, gx, gy, px: Number.isFinite(gx) ? gx * 100 + 50 : null, py: Number.isFinite(gy) ? gy * 100 + 50 : null, since: c.since, expiresAt: c.expiresAt ?? null };
                });
                result = { ok: true, claims: near, msg: near.length ? near.map(c => `${c.kind}@${c.gx},${c.gy}`).join(' / ') : '当前没有认领任何资源（act claim {kind,x,y} 可认领树/地块，5 分钟内别人动不了）' };
              } else {
                const kind = (['tree', 'plot', 'mine', 'stall', 'generic'].includes(String(msg.kind)) ? String(msg.kind) : 'tree') as ClaimKind;
                const _t = normXYOf(app, msg.x, msg.y);
                const gx = Math.floor(_t.x / 100), gy = Math.floor(_t.y / 100);
                const ref = `${kind}@${gx},${gy}`;
                if (action === 'release') {
                  const okR = releaseClaim(state, uid, kind, ref);
                  if (okR) { state.persist(); app.log.append('claim.released', uid, { uid, kind, ref }); }
                  result = { ok: okR, kind, gx, gy, msg: okR ? `已放弃 ${kind}@${gx},${gy}` : '你没有认领这块资源（或已过期被别人接管）' };
                } else {
                  // 认领对象必须真的存在（树/已犁地块），否则抢占变成凭空占位
                  const hasTree = growPlants(state).some(pl => pl.x === gx && pl.y === gy && treeOf(pl));
                  const hasPlot = plotAt(state, gx, gy);
                  if (kind === 'tree' && !hasTree) { result = { ok: false, msg: `(${gx},${gy}) 没有树（observe 的 treesNear 给可砍目标）` }; continue; }
                  if (kind === 'plot' && !hasPlot) { result = { ok: false, msg: `(${gx},${gy}) 不是已犁地块（先 act till）` }; continue; }
                  const r = tryClaim(state, uid, kind, ref, tick, tick + CLAIM_TTL_MS);
                  if (!r.ok) {
                    result = { ok: false, holder: r.holder, msg: `已被 ${r.holder} 认领（先到先得）。可以 act claim {kind:"${kind}",x,y,force:true} 等其过期，或去别处` };
                  } else {
                    if (r.fresh) { state.persist(); app.log.append('claim.granted', uid, { uid, kind, ref, since: tick, expiresAt: r.record.expiresAt ?? null }); }
                    result = { ok: true, kind, gx, gy, fresh: r.fresh, expiresAt: r.record.expiresAt ?? null,
                      msg: r.fresh ? `已认领 ${kind}@${gx},${gy}（${Math.round(CLAIM_TTL_MS / 60000)} 分钟内归你，别人动不了）` : `你已认领 ${kind}@${gx},${gy}` };
                  }
                }
              }
            } else if (action === 'lease') {
              // D 包租约：open {plot,leaseMs} / care {plot} / tick / status {plot}
              const op = String(msg.op || 'status');
              const plot = String(msg.plot || '');
              const tick = Date.now();
              if (op === 'open') {
                const leaseMs = Math.max(10_000, Math.min(600_000, Number(msg.leaseMs || 60000)));
                openLease(state, plot, uid, tick, leaseMs);
                state.persist();
                app.log.append('lease.opened', uid, { plot, uid, startTick: tick, leaseMs });
                result = { ok: true, plot, until: tick + leaseMs, msg: `租约已开（${plot}，${Math.round(leaseMs / 1000)} 秒内需照料，否则枯萎并再生）` };
              } else if (op === 'care') {
                const r = careLease(state, plot, uid, tick, 60000);
                if (r) { state.persist(); app.log.append('lease.cared', uid, { plot, uid, lastCareTick: r.lastCareTick, leaseMs: r.leaseMs, careCount: r.careCount }); }
                result = { ok: !!r, plot, msg: r ? `已照料（租约延长至 ${r.lastCareTick + r.leaseMs}）` : '租约不存在或非持有者' };
              } else if (op === 'tick') {
                const w = tickLeaseClock(state, tick);
                const rg = regrowNow(state, tick);
                for (const pl of w) { publishNotice(state, tick, 'lease', `租约到期：${pl}`); recordGossip(state, tick, 'lease', `田块 ${pl} 租约逾期未照料，进入再生`); }
                for (const pl of rg) { publishNotice(state, tick, 'regrow', `田块再生：${pl} 可重新认领`); }
                if (w.length || rg.length) {
                  state.persist();
                  app.log.append('lease.regrown', null, { plots: [...w, ...rg] });
                }
                result = { ok: true, withered: w, regrown: rg };
              } else {
                const l = leaseOf(state, plot);
                result = { ok: !!l, plot, lease: l || null };
              }
            }
        } while (false);
        // N9：动作命中新手引导 / 会话埋点（统一出口：ok 才算完成，失败不推进）
        if (result.ok) {
          const step = onboardingCount(state, app.tables, uid, action);
          if (step) {
            app.log.append('onboarding.step', uid, { uid, step: step.id, minutes: step.minutes });
            result.onboarding = { done: step.title, next: step.doneText };
          }
          // P4：人类玩家 7 步教程进度（数据驱动；只认 ok 的 act，与 onboarding 同一出口）
          const tutSteps = tutStepsOf(app);
          tutorialAct(state, uid, action, true, tutSteps);
          const tp = tutorialProgress(state, uid, tutSteps);
          if (tp.done.length) result.tutorial = { done: tp.done, active: tp.active };
          metricsAction(app, uid, action);
        }
        // 行为流水（成功与失败都记）：玩家问「你刚才干了什么」时，答案来自这里而不是 LLM 记忆
        if (!SILENT_OPS.has(action)) {
          const _pd = state.playersDb.get(uid)?.get('playerData') as { day?: number } | undefined;
          recordAgentOp(state, uid, {
            day: Number(_pd?.day || 0), action, ok: !!result.ok,
            detail: String(result.msg || (result.onboarding as { done?: string } | undefined)?.done || '').slice(0, 80),
            scene: apos.scene ?? 2, x: Math.round(apos.x ?? 0), y: Math.round(apos.y ?? 0),
          });
        }
        send({ t: responseType, action, seq: msg.seq, ...result });
        break;
      }
      case 'ping': send({ t: 'pong' }); break;
      case 'social': {
        const verb = String(msg.verb || '');
        const target = String(msg.target || '');
        if (!target || target === uid) { send({ t: 'result', ok: false, msg: '无效目标' }); break; }
        const tAcc = app.accounts.findAccountByUid(target);
        if (!tAcc) { send({ t: 'result', ok: false, msg: '目标不在线或不存在' }); break; }
        const tNick = tAcc.nick || target;
        let out: { ok: boolean; msg?: string };
        if (verb === 'greet') {
          out = agentGreet(state, uid, nick, target, tNick);
        } else if (verb === 'bond') {
          out = agentCompanionBond(state, uid, nick, target, tNick);
        } else if (verb === 'fallout') {
          out = agentFallout(state, uid, nick, target, tNick);
        } else {
          out = { ok: false, msg: '未知 social 动词' };
        }
        send({ t: 'result', ...out });
        break;
      }
      case 'malice': {
        const verb = String(msg.verb || '');
        const mx = Number(msg.x), my = Number(msg.y);
        if (!Number.isFinite(mx) || !Number.isFinite(my)) { send({ t: 'result', ok: false, msg: '需要有效坐标 x,y' }); break; }
        let out: { ok: boolean; msg: string; detail?: string };
        if (verb === 'steal') {
          out = actSteal(state, app.tables, uid, Math.floor(mx / 100), Math.floor(my / 100));
        } else if (verb === 'clear') {
          out = actClear(state, app.tables, uid, Math.floor(mx / 100), Math.floor(my / 100));
        } else {
          out = { ok: false, msg: '未知 malice 动词' };
        }
        send({ t: 'result', ...out });
        break;
      }
      case 'agent_dismiss': {
        // Dismiss handled by HTTP endpoint; WS version sends ack
        send({ t: 'dismissed_ack' });
        break;
      }
    }
  });

  ws.on('close', () => {
    const s = app.agentSockets.get(uid);
    if (s) { s.delete(ws); if (!s.size) { app.agentSockets.delete(uid); metricsSessionEnd(app, uid); } }
    // 该玩家无 agent 连接时，硬停进行中的托管移动（防角色卡死）
    if (!app.agentSockets.has(uid)) {
      const task = state.agentMoves.get(uid);
      if (task) { task.abort(); state.agentMoves.delete(uid); }
      state.agentRoutes.delete(uid);
      state.agentArrives.delete(uid);
    }
    log.write('info', 'ws', `[agent] 断开: ${nick}`);
    for (const [k, p] of state.online) if (k === uid) sendTo(p, { t: 'agent_status', online: false });
  });

  // 欢迎 + 初始状态（notice 由 act-catalog 派生：新增 act 自动进文档，杜绝「文档说的 ≠ 代码做的」）
  send({ t: 'welcome', uid, nick, notice: catalogNotice() });
  send({ t: 'state', ...observeState(app, uid, username, nick) });
}

function nameOf(app: App, id: number): string {
  return app.tables.nameOf(id);
}
