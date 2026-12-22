// cognition/observe.ts —— 托管 Agent 可观察世界状态（LLM 上下文；字段与 tools/game-agent.mjs 约定一致）
import type { App } from '../app.ts';
import type { WorldState } from '../persistence/state.ts';
import {
  worldPlants, worldPlots, worldSprinklers, growPlants, treeOf, allWorldCrops,
  soilAt, waterAt, WORLD_SCENE_TYPE,
} from '../world/farm.ts';
import type { PlantRec } from '../types.ts';
import { PLANT_CROPS, SPRINKLER_RANGE } from '../world/tables.ts';
import { favBetween, dmUnlockedList } from '../world/social.ts';
import { attitudeOf } from '../world/social-facts.ts';
import { fitnessOf } from '../world/fitness.ts';
import { activeFestival } from '../world/festival.ts';
import { recentNotices } from '../world/notices.ts';
import { taskView } from '../world/tasks.ts';
import { onboardingView } from '../world/onboarding.ts';
import { recapView } from '../world/agent-log.ts';
import { agentMailOf, asksOf } from '../world/agent-mail.ts';
import { seasonEventsView } from '../world/season-events.ts';
import { currentGameDay, weatherOf } from '../world/calendar.ts';
import { buildDailyHabits, loadPersonas, agentDisplayName } from '../world/habits.ts';
import { municipalOf, municipalContext, villageNavOf, buildingTargetOf, type Building } from '../navigation/municipal.ts';
import { chopReachable } from '../navigation/reloc.ts';

/** D2 区域级障碍：12 格窗口内连续水域/树丛 -> 区域名 + 格子范围 + 绕行原则（§4.2：不喂单树坐标清单给导航） */
export function obstacleRegions(app: App, state: WorldState, gx: number, gy: number, radius = 12): Array<Record<string, unknown>> {
  const W = app.tables.farm?.waterW ?? 200;
  const H = app.tables.farm?.waterH ?? 200;
  const x1 = Math.max(0, gx - radius), y1 = Math.max(0, gy - radius);
  const x2 = Math.min(W - 1, gx + radius), y2 = Math.min(H - 1, gy + radius);
  const inWin = (x: number, y: number) => x >= x1 && y >= y1 && x <= x2 && y <= y2;
  const out: Array<Record<string, unknown>> = [];
  const cluster = (isCell: (x: number, y: number) => boolean): void => {
    const seen = new Set<string>();
    for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) {
      if (!isCell(x, y) || seen.has(`${x},${y}`)) continue;
      const comp: Array<[number, number]> = [[x, y]];
      seen.add(`${x},${y}`);
      let head = 0;
      while (head < comp.length) {
        const [cx, cy] = comp[head++];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx, ny = cy + dy;
          const k = `${nx},${ny}`;
          if (inWin(nx, ny) && isCell(nx, ny) && !seen.has(k)) { seen.add(k); comp.push([nx, ny]); }
        }
      }
      const xs = comp.map(c => c[0]), ys = comp.map(c => c[1]);
      out.push({
        name: isWaterCell ? '水域' : '树丛',
        x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys),
        cells: comp.length,
        hint: isWaterCell ? '水域不可直穿：绕行该区域；要钓鱼/取水 move_to 到水边（near="water"）'
          : '树丛不可直穿：绕行该区域；砍树先 move_to 到树丛边缘再 chop 目标树',
      });
    }
  };
  let isWaterCell = true;
  cluster((x, y) => waterAt(app.tables, x, y));
  isWaterCell = false;
  const treeCells = new Set(growPlants(state).filter(p => treeOf(p)).map(p => `${p.x},${p.y}`));
  cluster((x, y) => treeCells.has(`${x},${y}`));
  return out;
}



export function observeState(app: App, uid: string, username: string, nick: string): Record<string, unknown> {
  const { state, tables, notes } = app;
  const pm = state.playersDb.get(uid) || new Map();
  const pd = (pm.get('playerData') || {}) as Record<string, unknown>;
  const kn = (pm.get('knapData') || {}) as { props?: Array<{ id: number; num?: number }> };
  const npc = (pm.get('npcData') || {}) as { npcDatas?: Array<{ npcId: number; starNum?: number; stayScene?: number }> };
  const shop = (pm.get('shopData') || {}) as { openShopItems?: unknown[] };

  const props = (kn.props || []).map(p => {
    const it = tables.items.find(x => x.id === p.id);
    return { id: p.id, name: it ? (it.name ?? '道具' + p.id) : ('道具' + p.id), num: p.num };
  });
  const coins = (kn.props || []).find(p => p.id === 1)?.num || 0;
  const npcList = (npc.npcDatas || []).map(n => ({ npcId: n.npcId, star: n.starNum, scene: n.stayScene }));

  // Agent 位置（独立于玩家存档）
  const apos = state.agentPos.get(uid) || {
    x: (pd.playerPos as { x?: number } | undefined)?.x ?? 0,
    y: (pd.playerPos as { y?: number } | undefined)?.y ?? 0,
    scene: (pd.sceneType as number | undefined) ?? 2,
  };

  const gx = Math.floor((apos.x ?? 0) / 100), gy = Math.floor((apos.y ?? 0) / 100);
  const sceneId = apos.scene ?? (pd.sceneType as number | undefined) ?? 2;

  // 植物桶只服务村景（WORLD_SCENE_TYPE=2）：玩家在其它场景（房屋 101+/河/田）时，
  // 村景 3 格内的树/作物/地块对玩家毫无操作意义，照报会把别处的东西说成眼前之物。
  // 场景过滤后置空清单并给一句说明，agent 据此先 move_to 村景。
  const inVillage = sceneId === WORLD_SCENE_TYPE;
  const notInVillageHint = inVillage ? undefined : '当前不在村景，以下村庄地块/植物/树清单为空；可 move_to {near:"村纪念碑"} 回村';

  // 村景导航格：树木可砍性判定（chopReachable）与地标指引共用一份（villageNavOf 自带 mtime 缓存）
  // 服务端过滤：chop 前置校验要求目标格 cellKind==='open' 且四周有相邻可站立格；
  // 落在阻挡/水面/树丛格上的树、四周被墙围死的树恒被 target-blocked/no-stand 拒 —— 永不可执行的假目标，不下发。
  const villageNav = inVillage ? villageNavOf(app) : null;

  // 周围作物（3 格内）：所有权威来源的作物（Agent act plant 与玩家/原版播种）+ 可砍的树，
  // 统一契约 1 形状；动作回执后下一轮 observe 立即可见（直接读世界 plantData 桶，无缓存层）
  const plantsNear: Array<Record<string, unknown>> = !inVillage ? [] : [
    ...allWorldCrops(state).filter(p => Math.abs(p.x - gx) <= 3 && Math.abs(p.y - gy) <= 3).map(p => cropEntry(app, state, p)),
    ...growPlants(state).filter(p => treeOf(p) && Math.abs(p.x - gx) <= 3 && Math.abs(p.y - gy) <= 3).map(p => cropEntry(app, state, p)),
  ];
  const mineSpots = tables.mineSpots.map(s => ({ gx: s.gx, gy: s.gy, px: s.gx * 100 + 50, py: s.gy * 100 + 50 }));

  // 附近可砍的树（默认 3 格内供 chop 定位；10 格清单仅在 AF_NAV_DEBUG_TREES=1 调试时输出——§4.2 不喂导航级树坐标清单）
  const treeRadius = process.env.AF_NAV_DEBUG_TREES === '1' ? 10 : 3;
  const treesNear = !inVillage ? [] : growPlants(state)
    .filter(p => treeOf(p) && chopReachable(villageNav, p.x, p.y) && Math.abs(p.x - gx) <= treeRadius && Math.abs(p.y - gy) <= treeRadius)
    .map(p => ({ gx: p.x, gy: p.y, px: p.x * 100 + 50, py: p.y * 100 + 50, plantId: p.plantId, hp: p.hp }));
  // D2 区域级障碍（水域/树丛：区域名 + 格子范围 + 绕行原则）
  const obstacles = obstacleRegions(app, state, gx, gy);

  // L3 市政指引（roads-landmarks §4）：当前路名 + 最近地标方位（场景级地标；村景带路名反查）
  const mu = municipalOf(app);
  const landmarksHere = mu.landmarks.get(sceneId) || []; // 场景坐标空间各自独立，不回退村景
  const munNav = sceneId === 2 ? villageNavOf(app) : null;
  const mun = municipalContext(munNav, gx, gy, landmarksHere);
  const municipal = (mun.onRoad || mun.nearest.length)
    ? { onRoad: mun.onRoad, landmarks: mun.nearest, hint: mun.onRoad ? `你正沿「${mun.onRoad}」行走` : '按地标方位 move_to；路名会随路线摘要回报' }
    : null;

  // P2 建筑功能层（buildings.json）：同场景已落成建筑（门位 + kind + move_to near 名），供 Agent 定位/写信/进出
  const buildingsHere = (mu.buildings.get(sceneId) || [])
    .filter((b): b is Building & { door: { x: number; y: number } } => !b.pending && b.door !== null)
    .map(b => ({
      id: b.id, name: b.name, kind: b.kind, mode: b.mode,
      doorPx: b.door.x, doorPy: b.door.y,
      dist: Math.max(Math.abs(Math.floor(b.door.x / 100) - gx), Math.abs(Math.floor(b.door.y / 100) - gy)),
    }))
    .sort((a, b) => a.dist - b.dist || a.id.localeCompare(b.id))
    .slice(0, 6);

  // 附近田块（3 格内；仅村景）：已犁地块 + 直接种在可种土上的作物（无犁过的地也可能有权威作物），
  // 每条统一契约 1 形状（消除「farm.plots 有 UID、作物清单空着」的双源不一致）
  const tillableNear: Array<Record<string, unknown>> = [];
  const cropsByCell = new Map<string, PlantRec>();
  for (const p of allWorldCrops(state)) cropsByCell.set(`${p.x},${p.y}`, p);
  const plotsNear: Array<Record<string, unknown>> = [];
  if (inVillage) for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const nx = gx + dx, ny = gy + dy;
      if (nx < 0 || ny < 0 || nx >= (tables.farm ? tables.farm.soilW : 999) || ny >= (tables.farm ? tables.farm.soilH : 999)) continue;
      if (waterAt(tables, nx, ny)) continue;
      const plot = worldPlots(state).find(q => q.x === nx && q.y === ny);
      const crop = cropsByCell.get(`${nx},${ny}`);
      if (!plot && !crop && soilAt(tables, nx, ny)) {
        tillableNear.push({ gx: nx, gy: ny, px: nx * 100 + 50, py: ny * 100 + 50 });
      }
      if (!plot && !crop) continue;
      if (plot) {
        // 田块条目：地块归属 + 地块上那株作物（plantUID 优先，回退按坐标——偷收/合并后两者可能脱节）
        const pp = (plot.plantUID ? allWorldCrops(state).find(p => p.uId === plot.plantUID) : undefined) ?? crop ?? undefined;
        if (pp) {
          plotsNear.push(cropEntry(app, state, pp, {
            extra: { plot: true, plotOwner: (plot.owner as string) ?? null, plantUID: plot.plantUID ?? 0 },
          }) as Record<string, unknown>);
        } else {
          // 已犁但空着的地：同样给契约 1 形状（无作物可种信息）
          plotsNear.push({
            gx: nx, gy: ny, px: nx * 100 + 50, py: ny * 100 + 50,
            cname: null, stage: '已犁·可播种', growthDay: 0, growDays: 0,
            watered: false, owner: (plot.owner as string) ?? null, ready: false,
            availableActions: [], plot: true, plotOwner: (plot.owner as string) ?? null, plantUID: plot.plantUID ?? 0,
          });
        }
      } else {
        // 无犁过的地上的作物（玩家本地播种/旧档残留）：同样进 plotsNear，保证来源齐全
        plotsNear.push(cropEntry(app, state, crop as PlantRec, { extra: { plot: false } }));
      }
    }
  }

  // 附近玩家（同场景 8 格内）
  const playersNear = Array.from(state.online.values())
    .filter(o => o.uid !== uid && o.scene === (apos.scene ?? (pd.sceneType as number | undefined) ?? 0) && Math.abs(o.x - (apos.x ?? 0)) + Math.abs(o.y - (apos.y ?? 0)) <= 800)
    .map(o => ({ nick: o.nick, dist: Math.round((Math.abs(o.x - (apos.x ?? 0)) + Math.abs(o.y - (apos.y ?? 0))) / 100) }));

  // 与所有在线玩家的好友度/关系
  const social = Array.from(state.online.values())
    .filter(o => o.uid !== uid)
    .map(o => {
      const f = favBetween(state, uid, o.uid);
      const att = attitudeOf(state, uid, o.uid);
      return { nick: o.nick, favToOther: f.aToB, favFromOther: f.bToA, relation: f.relation, attitude: att.label };
    });

  const inboxArr = notes.inboxOf(app.usernameOf(uid)).arr;
  const ops = (state.playerOps.get(uid) || []).map(o => ({ kind: o.kind, text: o.text, at: o.at }));

    // 任务清单（N9 任务链为主，委托栏为辅）：唯一出口 taskView，保证 act/observe 文本一致
    const tasks = (() => {
      const view = taskView(state, tables, uid);
      const pdTasks = state.playersDb.get(uid)?.get('afTasks') as { delegated?: Array<{ by?: string; name?: string; reward?: number }> } | undefined;
      return {
        mode: view.mode,
        summary: view.summary,
        chains: view.chains.length
          ? view.chains.map(c => ({
            id: c.id, name: c.name, unlocked: c.unlocked, unlockDay: c.unlockDay,
            finished: c.finished, total: c.total, next: c.next,
            stages: c.stages.filter(s => !s.done || c.finished < c.total).slice(0, 4)
              .map(s => ({ name: s.name, cur: s.cur, total: s.total, done: s.done, reward: s.rewardName, desc: s.desc })),
          }))
          : null,
        legacy: view.legacy ? view.legacy.filter(x => !x.done).slice(0, 6) : null,
        delegated: pdTasks?.delegated?.length ? pdTasks.delegated : undefined,
      };
    })();
    // 公告（H 包）：最近 5 条
    const notices = recentNotices(state, 5);

    // 人设习惯（village-life）：globals.afCardAssign[uid] -> 卡面；每游戏日重算，确定性可回放
    const habits = (() => {
      const wrap = state.globals.get('afCardAssign') as { val?: Record<string, number> } | null | undefined;
      const id = wrap?.val?.[uid];
      if (!id) return null;
      const day = currentGameDay(state) || Number((pd.day as number) || 0) || 1;
      const card = loadPersonas(app.dataDir).find(c => c.id === id) ?? null;
      if (!card) return null;
      const h = buildDailyHabits(card, day);
      return { sentence: h.sentence, today: h.ranked.slice(0, 3).map(r => r.label) };
    })();

    return {
      nick: app.accountNick(uid),
      // 契约 3：人设名优先、账号名为次级的显示身份（observe/agent_status/agent_reply/流水统一携带）
      displayName: agentDisplayName(app, uid),
      uid,
    scene: apos.scene ?? (pd.sceneType as number | undefined) ?? 0,
    pos: { x: apos.x ?? 0, y: apos.y ?? 0 },
    day: (pd.day as number | undefined) ?? 0, time: (pd.time as number | undefined) ?? 0, weather: (pd.weatherType as number | undefined) ?? 1,
    coins,
    backpack: props,
    npcs: npcList,
    shopItems: (shop.openShopItems || []).slice(0, 20),
    online: Array.from(state.online.values()).map(p => ({ nick: p.nick, scene: p.scene })),
    plantsNear,
    treesNear,
    tillableNear,
    plotsNear,
    sceneFilter: notInVillageHint ? { note: notInVillageHint } : null,
    playersNear,
    social,
    notices: notices.length ? notices : null,
    tasks,
    dmUnlocked: dmUnlockedList(state, uid),
    habits,
    farm: {
      // 契约 1：只留位置引用（作物数据统一走 plantsNear/plotsNear 单一权威投影，
      // 消除「一个列表有 plantUID、另一个空着」的双源不一致）
      plots: worldPlots(state).map(p => ({ gx: p.x, gy: p.y, px: p.x * 100 + 50, py: p.y * 100 + 50, owner: (p.owner as string) ?? null })).slice(0, 12),
      mineSpots,
    },
    sprinklers: worldSprinklers(state).map(s => ({ gx: s.x, gy: s.y, level: s.level, range: SPRINKLER_RANGE[s.level ?? 1] })),
    waterNear: (() => { let n = false; for (let dy = -1; dy <= 1 && !n; dy++) for (let dx = -1; dx <= 1; dx++) if (waterAt(tables, gx + dx, gy + dy)) { n = true; break; } return n; })(),
    obstacles: obstacles.length ? { regions: obstacles, note: '障碍按区域提供，move_to 服务端自动绕行；无需逐格探路' } : null,
    municipal,
    buildings: buildingsHere.length ? { here: buildingsHere, hint: '同场景建筑（dist=门位切比雪夫格数）；move_to {near:"建筑名"} 直接到门位（自动跨场景）' } : null,
    fitness: (() => {
      const r = fitnessOf(state, uid);
      const attrs = Object.entries(r.attrs).filter(([, v]) => (v ?? 0) > 0);
      if (!attrs.length) return null;
      return { attrs: Object.fromEntries(attrs), hint: '训练（力量/敏捷/亲和）在村景健身房，act train {attr}；每次 +1，5 分钟冷却' };
    })(),
    festival: (() => {
      const fest = activeFestival(app);
      if (!fest) return null;
      const hall = buildingTargetOf(municipalOf(app), 'banquet-hall');
      return { name: fest, venue: hall ? { scene: hall.scene, name: hall.name, doorPx: hall.x, doorPy: hall.y } : null, hint: '今日节日，赛事分随 act fish/harvest 自动累计；act forecast 可看明日节日预告' };
    })(),
    inbox: inboxArr.length
      ? { unread: inboxArr.length, last: { from: inboxArr[inboxArr.length - 1].from, text: inboxArr[inboxArr.length - 1].text } }
      : { unread: 0, last: null },
    // Agent 行为流水与信箱（「你刚才干了什么」的事实源；玩家与 Agent 读同一份）
    agentLog: (() => { const v = recapView(state, uid, 8, Date.now(), (u) => agentDisplayName(app, u)); return v ? { total: v.total, lines: v.lines, displayName: v.displayName } : null; })(),
    agentMail: (() => { const m = agentMailOf(state, uid, 3); return m.length ? m.map(x => ({ from: x.from, text: x.text, at: x.at, replyTo: x.replyTo })) : null; })(),
    ownerAsks: asksOf(state, uid).length ? asksOf(state, uid).map(a => ({ text: a.text, at: a.at, answered: !!a.answered })) : null,
    // N9：第一小时引导（新手该做什么，纯文本可执行）
    onboarding: onboardingView(state, tables, uid),
    // N9：季节事件线（当前活跃 + 本季预告）
    seasonEvents: (() => { const d0 = currentGameDay(state) || Number(pd.day || 0) || 1; return seasonEventsView(tables, d0, weatherOf(d0)); })(),
    playerOps: ops,
    chatRecent: app.chatLog.slice(-3),
    seeds: Object.keys(PLANT_CROPS).map(id => ({ id: Number(id), name: PLANT_CROPS[Number(id)].name + '种子' })),
  };
}

export { worldPlants };

// ---------- P1-1 契约 1：作物投影统一形状 ----------
// plantsNear / plotsNear 每条作物统一为：
//   {gx,gy,cname,stage,growthDay,growDays,watered?,owner,ready,availableActions}
// 权威来源 = allWorldCrops（世界 plantData 桶全部场景的 farmType=1 作物：
// Agent act plant 与玩家/原版播种合并后的产物都在内），动作回执后下一轮 observe 立即可见。
// px/py 保留为附加字段（move_to 需要像素坐标），不参与契约判定。

/** 洒水器覆盖判定（一次遍历建集合，避免逐格 O(sprinklers)） */
function sprinklerCovered(state: WorldState, gx: number, gy: number): boolean {
  for (const s of worldSprinklers(state)) {
    const range = SPRINKLER_RANGE[s.level ?? 1] || 1;
    if (Math.abs(s.x - gx) <= range && Math.abs(s.y - gy) <= range) return true;
  }
  return false;
}

/** 统一作物条目（契约 1 形状；tree=true 时 cname=树、availableActions=['chop']） */
function cropEntry(app: App, state: WorldState, p: PlantRec, opts: { watered?: boolean; extra?: Record<string, unknown> } = {}): Record<string, unknown> {
  const tables = app.tables;
  const isTree = treeOf(p);
  const crop = isTree ? null : tables.cropOf(p.plantId);
  const growthDay = Number(p.growDay ?? 0);
  const growDays = crop ? crop.days : 0;
  const ready = !!crop && growthDay >= growDays;
  const entry: Record<string, unknown> = {
    gx: p.x, gy: p.y, px: p.x * 100 + 50, py: p.y * 100 + 50,
    cname: crop ? crop.name : (isTree ? '树' : '植物'),
    stage: isTree ? `树(${p.hp ?? 10}HP)` : ready ? '成熟' : crop ? `${growthDay}/${growDays}天` : '植物',
    growthDay, growDays,
    watered: opts.watered ?? (sprinklerCovered(state, p.x, p.y) || p.watered === true),
    owner: (p.owner as string) ?? null,
    ready,
    availableActions: isTree ? ['chop'] : ready ? ['harvest'] : ['water'],
  };
  return { ...entry, ...(opts.extra ?? {}) };
}
