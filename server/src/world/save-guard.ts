// world/save-guard.ts —— D17 客户端直写防护（save 字段白名单 + 经济/成长字段服务端权威化）
//
// 事故模型（单机血统的信任模型在共享经济下即作弊面）：save 消息可整体覆写任何
// 玩家私有桶（knapData 金币/物品/仓库、attributeData 技能、buffData、playerData 位置），
// 改版客户端一次 save 即可铸币/满技能；bucketOf 对未注册 key 还默认落玩家私有桶，
// 客户端可自造任意新 key 塞进存档。
//
// 本模块是**纯函数**（无 IO、无 env 依赖除开关），ws.ts save 分支逐键调用：
//   服务端专属桶 -> 拒写（claims/lease/委托/公告/八卦/摊位/体能/设施/任务…）
//   knapData     -> 幅度封顶（金币与物品的增量上限；减少不设限）
//   未注册键      -> 拒写（字段白名单，杜绝自造键）
// 其余客户端自有键（playerData/taskData/achvData/settingData）放行 —— 原版客户端
// 本地存档形态是设计内权威，硬拒会打断人类玩家游玩。
//
// 逃生阀：AF_TRUST_CLIENT_SAVE=1 全放行（单机旧档调试）；默认护栏开。
import type { WorldState } from '../persistence/state.ts';
import { PLAYER_KEYS, WORLD_KEYS, GLOBAL_KEYS } from '../persistence/state.ts';

export interface SaveGuardLimits {
  /** 金币（道具 id=1）单次 save 允许的净增上限 */
  goldStep: number;
  /** 其他物品单次 save 允许的净增上限（原版拾取/掉落都是个位数） */
  itemStep: number;
  /** 客户端可见的放行上限（防脏数据把存档撑爆） */
  maxValueBytes: number;
}

export const DEFAULT_LIMITS: SaveGuardLimits = { goldStep: 500, itemStep: 20, maxValueBytes: 512 * 1024 };

/**
 * 客户端 save 里 plantData 允许「新增」的植株上限（服务端从未见过的 uId）。
 *
 * 菜地是全村共享桶，客户端 save 原先是整桶覆盖：任一玩家一次 save 就能清空/改写
 * 所有人的作物（真实存档 slot3 里能看到客户端推的是 plantData_<uid>）。
 * 改成按归属合并后，新增仍要限量 —— 否则一次 save 塞一万株就是另一种刷法。
 */
export const PLANT_SAVE_MAX_NEW = 20;

/** 服务端专属世界桶：客户端 save 一律拒写（这些桶只由服务端逻辑/事件维护） */
export const SERVER_OWNED_WORLD_KEYS = new Set([
  'socialData', 'claimsData', 'leaseData', 'delegatedData', 'noticeData', 'gossipData',
  'afStalls', 'fitnessData', 'staminaData', 'facilityData', 'livestockData',
  // 2026-12-16 审计补登：这四项都是纯服务端事实源，客户端写它们等于篡改全服状态
  // （agentLogData = 「他刚才干了什么」的全服分片流水；metricData = 指标；
  // afSeasonEventFired = 季节事件去重标记；afFestivalContest = 赛事分数）。
  'agentLogData', 'metricData', 'afSeasonEventFired', 'afFestivalContest',
]);

/**
 * 服务端专属全局桶：客户端 save 一律拒写。
 *
 * 此前 save-guard 对 global 桶只判「是否已登记」（`!GLOBAL_KEYS.has(name)`），登记过即放行。
 * 于是客户端一次 save 就能改 afPlayerIdx（宅基地序号）、afCardAssign（人设卡归属）、
 * afSaveVersion（存档版本号，会诱发迁移整体重放）、afLastGameDay（日历推进锚点）。
 * 这些键服务端一律直接写 state.globals，不走 save-guard，所以拦掉客户端写入零风险。
 * 仍允许客户端写的只有 audioData / gameData（原版客户端的本地设置与全局游戏数据）。
 */
export const SERVER_OWNED_GLOBAL_KEYS = new Set([
  'afSpawnCount', 'afCoordMigrated', 'afPlantBucketVillage', 'afStrayBucketRepaired',
  'afDayAnchor', 'afLastGameDay', 'afLastStorm', 'afSaveVersion', 'afPlayerIdx',
  'afCardAssign', 'afPersonaDrift',
  // P0-5：坐标迁移的内容幂等标记 —— 客户端可写它即可让下次启动重放迁移（二次位移）
  'afCoordShift',
]);

/** 服务端专属玩家桶：客户端 save 一律拒写（afTasks 此前已豁免，此处补齐成长/新桶） */
export const SERVER_OWNED_PLAYER_KEYS = new Set(['afTasks', 'afOnboarding', 'afAgentMail', 'afAgentAsk', 'attributeData', 'buffData', 'storage']);

/** 客户端自有玩家键（原版客户端本地形态，设计内权威） */
export const CLIENT_OWNED_PLAYER_KEYS = new Set(['playerData', 'taskData', 'knapData', 'achvData', 'settingData']);

export type SaveRejectReason =
  | 'server-owned-world' | 'server-owned-player' | 'unknown-key'
  | 'oversized' | 'gold-step' | 'item-step' | 'teleport' | 'trusted-mode';

interface PlantLike { uId?: number; owner?: string; [k: string]: unknown }
interface PlantScene { sceneType?: number; plants?: PlantLike[]; [k: string]: unknown }
interface PlantsDoc { datas?: PlantScene[]; [k: string]: unknown }

export interface PlantMergeStats {
  kept: number; accepted: number; dropped: number; capped: number;
  /**
   * 被「不能给别人种地」规则丢弃的新增植株明细（地块归属 + 格坐标）。
   *
   * 只有 `dropped` 总数是看不到根因的：玩家客户端本地播种后整份同步上来，服务端静默
   * 丢弃，回广播又只发给其他玩家（ws.ts `if (k !== uid)`）—— 播种者本人永远不知道
   * 自己的苗没落进世界，画面里还长着那株作物。这份明细是给 ws.ts 回执本人用的
   * （契约 §7：`{t:'act_result',action:'plant',ok:false,...}`）。
   */
  droppedSow: Array<{ gx: number; gy: number; owner: string }>;
}

/** 菜地合并的外部依赖（保持 save-guard 纯函数，不反向 import farm/tables） */
export interface PlantMergeCtx {
  /** 某格田地的主人（没犁过/无主 -> null）。用于「不能给别人种地」 */
  plotOwnerOf?: (gx: number, gy: number) => string | null;
  /** 作物成熟所需天数（未知 -> 视为无穷，即不可偷收） */
  cropDaysOf?: (plantId: number) => number;
  /** 单次 save 允许「收走别人成熟作物」的株数上限（偷菜限量，防一次清空） */
  maxStealPerSave?: number;
}

/** 单次 save 最多偷收别人多少株成熟作物 */
export const PLANT_SAVE_MAX_STEAL = 5;

/**
 * 给没有归属的田块打上「第一个保存它的人」。
 *
 * 为什么需要：原版客户端犁地也在本地完成（mod 不发 act till），所以人类玩家犁出来的
 * plot 没有 `owner` 字段。而「不能给别人种地」要靠 `owner` 判定 —— 不补这一层，
 * 这条规则对人类玩家的主路径等于不存在。
 *
 * 只补空、绝不覆盖已有归属；`AF_PLOT_OWNER_STAMP=0` 可关闭。
 */
export function stampPlotOwners(value: unknown, uid: string): unknown {
  const fd = value as { plotDatas?: Array<{ plots?: Array<Record<string, unknown>> }> } | null;
  if (!fd || typeof fd !== 'object' || !Array.isArray(fd.plotDatas)) return value;
  for (const sc of fd.plotDatas) {
    if (!sc || typeof sc !== 'object' || !Array.isArray(sc.plots)) continue;
    for (const pl of sc.plots) {
      if (pl && typeof pl === 'object' && !pl.owner) pl.owner = uid;
    }
  }
  return fd;
}

/**
 * 菜地清单按归属合并（替代整桶覆盖）。
 *
 * 设计口径（2026-12-16 与作者确认）：**偷菜允许，替别人种地不允许。**
 *
 * 为什么不能简单地「别人的一律不许动」：原版 Cocos 客户端才是 plantData 的作者
 * （`client/mod/agentfarm.js` 里 plantData 出现 0 次，mod 也不发 act plant），
 * 人类玩家的播种/收获全在原版客户端本地完成再整份同步。所以「偷菜」在协议上就是
 * 「B 的存档里少了 A 那株」—— 一律禁删等于把偷菜堵死。
 *
 * 最终规则：
 *  1. 别人的植株**不能被改**（改 growDay 抢熟、改坐标搬走都不行）。
 *  2. 别人的植株**只能被「收」**：只有当它已成熟（growDay >= crop.days）时，
 *     发送者的存档才有权让它消失，且单次 save 最多 `maxStealPerSave` 株。
 *     拔别人没熟的苗 = 破坏，原样保留。
 *  3. 自己种的：可改可删（原版收获/铲除流程正常）。
 *  4. 新增（服务端没见过的 uId）：强制 `owner = 发送者`；但若该格田地已被别人犁过，
 *     则拒收 —— 这就是「不能给别人种地」。
 *  5. 携带**别人** owner 的「新增」不是新增，是客户端残留的旧拷贝（典型：刚偷收完），
 *     直接丢弃，否则偷完还能复活再收一次。
 *  6. 入参结构异常（datas 非数组 / plants 非数组）保留服务端现状 —— 畸形字段不构成删除授权。
 */
export function mergePlantDataSave(
  current: unknown,
  incoming: unknown,
  senderUid: string,
  ctx: PlantMergeCtx = {},
  maxNew: number = PLANT_SAVE_MAX_NEW,
): { value: unknown; stats: PlantMergeStats & { stolen: number } } {
  const stats: PlantMergeStats & { stolen: number } = { kept: 0, accepted: 0, dropped: 0, capped: 0, stolen: 0, droppedSow: [] };
  const maxSteal = ctx.maxStealPerSave ?? PLANT_SAVE_MAX_STEAL;
  const daysOf = (plantId: number): number => {
    const d = ctx.cropDaysOf?.(plantId);
    return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : Number.POSITIVE_INFINITY;
  };
  const isMature = (p: PlantLike): boolean => Number(p.growDay ?? 0) >= daysOf(Number(p.plantId));
  const cur = (current && typeof current === 'object' ? current : {}) as PlantsDoc;
  const inc = (incoming && typeof incoming === 'object' ? incoming : {}) as PlantsDoc;
  // 结构异常：保留服务端现值（fail-closed，绝不让一次畸形 save 清空全村菜地）
  if (!Array.isArray(inc.datas)) return { value: current, stats };

  const incByScene = new Map<number, PlantLike[]>();
  for (const d of inc.datas) {
    if (!d || typeof d !== 'object') continue;
    const plants = (d as PlantScene).plants;
    // 结构异常（plants 存在但不是数组）视为「没提这个场景」：保留服务端现状。
    // 不能当成空清单 —— 那等于一个畸形字段就授权了删除。
    if (plants !== undefined && !Array.isArray(plants)) continue;
    incByScene.set(Number(d.sceneType ?? 0), Array.isArray(plants) ? plants : []);
  }

  let added = 0;
  const takeNew = (p: PlantLike, id: number): PlantLike | null => {
    if (added >= maxNew) { stats.capped++; return null; }
    added++; stats.accepted++;
    return { ...p, uId: id, owner: senderUid };
  };

  const mergeScene = (scene: PlantScene, incPlants: PlantLike[]): PlantScene => {
    const curPlants = Array.isArray(scene.plants) ? scene.plants : [];
    const incById = new Map<number, PlantLike>();
    for (const p of incPlants) {
      const id = Number(p?.uId);
      if (Number.isFinite(id)) incById.set(id, p);
    }
    const merged: PlantLike[] = [];
    for (const p of curPlants) {
      const id = Number(p.uId);
      const fromClient = incById.get(id);
      incById.delete(id);
      const owner = String(p.owner ?? '');
      if (!fromClient) {
        // 删除请求
        if (!owner || owner === senderUid) { stats.dropped++; continue; }   // 规则 3：自己的/无主的可删
        if (isMature(p) && stats.stolen < maxSteal) {                        // 规则 2：偷菜 = 只能收熟的，且限量
          stats.stolen++; stats.dropped++; continue;
        }
        // 别人的未熟作物 / 超出偷收额度 -> 原样保留（拔苗不算偷菜）
        merged.push(p); stats.kept++; continue;
      }
      if (owner && owner !== senderUid) { merged.push(p); stats.kept++; continue; } // 规则 1：别人的植株原样保留
      merged.push({ ...fromClient, uId: id, owner: owner || senderUid });          // 规则 2：自己的/无主的允许改
      stats.accepted++;
    }
    for (const [id, p] of incById) {
      // 规则 3b：带着**别人** owner 的「新增」不是新增，是客户端残留的旧拷贝。
      // 典型场景：B 偷收了 A 的作物，服务端已删除该植株，但 B 的本地 plantData 还留着它，
      // 下次 save 就把这株当新作物提交上来 —— 若不拦，等于偷完之后还能把它变成自己的
      // 再收一次。只有无主（兼容老档）或自己的，才允许作为新增接收。
      const incOwner = String((p as PlantLike).owner ?? '');
      if (incOwner && incOwner !== senderUid) { stats.dropped++; continue; }
      // 规则 4「不能给别人种地」：该格田地已被别人犁过 -> 拒收这株新作物
      const plotOwner = ctx.plotOwnerOf?.(Number(p.x), Number(p.y));
      if (plotOwner && plotOwner !== senderUid) {
        stats.dropped++;
        stats.droppedSow.push({ gx: Number(p.x), gy: Number(p.y), owner: plotOwner });
        continue;
      }
      // 规则 3：新增限量 + 强制归属
      const rec = takeNew(p, id);
      if (rec) merged.push(rec);
    }
    return { ...scene, plants: merged };
  };

  const outDatas: PlantScene[] = (Array.isArray(cur.datas) ? cur.datas : []).map((scene) => {
    if (!scene || typeof scene !== 'object') return scene;
    const key = Number(scene.sceneType ?? 0);
    const incPlants = incByScene.get(key);
    if (!incPlants) return scene;                                        // 客户端没提这个场景 -> 原样保留
    incByScene.delete(key);
    return mergeScene(scene, incPlants);
  });

  // 客户端独有场景：按新增处理
  for (const [sceneType, incPlants] of incByScene) {
    outDatas.push(mergeScene({ sceneType, plants: [] }, incPlants));
  }

  return { value: { ...cur, datas: outDatas }, stats };
}

/** 瞬移判定阈值（像素）：同场景相邻两次 save 位移超过此值视为改版客户端瞬移 */
export const MAX_TELEPORT_DISTANCE_PX = 3000;

/** 瞬移检测所需的会话坐标（**纯内存**，不落盘：见 playerPosCache 注释） */
interface PosSample { x: number; y: number; scene: number; ts: number }

/**
 * uid -> 上一次 save 的坐标/时间戳。
 * 纯内存态（不写 state.ts、不入 SQLite）：重启后重建首个样本即可，防瞬移只需
 * 会话内相邻两次上报的位移连续性判断，无需持久化。
 */
const playerPosCache = new Map<string, PosSample>();

/** 清空瞬移样本（单测/压测隔离用） */
export function resetPosCache(): void {
  playerPosCache.clear();
}

export interface SaveGuardVerdict {
  /** 是否允许写入（false = 保持服务端现值） */
  allow: boolean;
  /** allow=false 时的落盘/回广播取值：null = 该键不进 kvOut */
  value: unknown;
  reason?: SaveRejectReason;
  detail?: string;
  /**
   * 被「不能给别人种地」规则丢弃的植株（仅 plantData 合并会填）。
   * 调用方必须给发送者本人回执，否则客户端本地还长着那株作物，玩家永远看不到拒绝。
   */
  plantDroppedSow?: Array<{ gx: number; gy: number; owner: string }>;
}

export interface GuardStats {
  checked: number;
  rejected: number;
  byReason: Record<string, number>;
  trustedMode: boolean;
}

const stats: GuardStats = { checked: 0, rejected: 0, byReason: {}, trustedMode: false };

export function saveGuardStats(): GuardStats {
  return { ...stats, byReason: { ...stats.byReason } };
}

export function resetSaveGuardStats(): void {
  stats.checked = 0; stats.rejected = 0; stats.byReason = {}; stats.trustedMode = false;
}

/** 道具数组 -> id -> num */
function propsOf(val: unknown): Map<number, number> {
  const m = new Map<number, number>();
  const props = (val as { props?: Array<{ id?: unknown; num?: unknown }> } | undefined)?.props;
  if (!Array.isArray(props)) return m;
  for (const p of props) {
    const id = Number(p?.id), num = Number(p?.num);
    if (Number.isFinite(id) && Number.isFinite(num)) m.set(id, num);
  }
  return m;
}

/** 背包幅度封顶：净增超上限的道具沿用服务端现值（净减不拦），返回过滤后的背包 */
function boundKnap(incoming: unknown, current: unknown, limits: SaveGuardLimits): { value: unknown; rejected: SaveRejectReason[] } {
  const inc = propsOf(incoming);
  const cur = propsOf(current);
  const rejected: SaveRejectReason[] = [];
  const props = Array.from(inc.entries()).map(([id, num]) => ({ id, num }));
  for (const p of props) {
    const cap = p.id === 1 ? limits.goldStep : limits.itemStep;
    const before = cur.get(p.id) ?? 0;
    const delta = p.num - before;
    if (delta > cap) {
      p.num = before;
      rejected.push(p.id === 1 ? 'gold-step' : 'item-step');
    }
    if (p.num < 0) p.num = 0;
  }
  // 服务端有、客户端没带的道具（背包减产）保留服务端值，避免被整体清空
  for (const [id, num] of cur.entries()) if (!inc.has(id)) props.push({ id, num });
  const clone = (incoming && typeof incoming === 'object') ? { ...(incoming as object), props } : { props };
  return { value: clone, rejected };
}

/**
 * 逐键裁决。bucket 由 state.bucketOf 给出；state 传入用于取服务端现值。
 * 环境：env 仅用于 AF_TRUST_CLIENT_SAVE 逃生阀。
 */
export function guardSaveKey(
  name: string,
  bucket: 'world' | 'global' | 'player',
  incoming: unknown,
  current: unknown,
  limits: SaveGuardLimits = DEFAULT_LIMITS,
  env: Record<string, string | undefined> = process.env,
  senderUid?: string,
  mergeCtx?: PlantMergeCtx,
): SaveGuardVerdict {
  stats.checked++;
  const trusted = env.AF_TRUST_CLIENT_SAVE === '1' || env.AF_TRUST_CLIENT_SAVE === 'true';
  stats.trustedMode = trusted;
  if (trusted) return { allow: true, value: incoming, reason: 'trusted-mode' };

  // P0-5（C3）：按 UTF-8 字节数判定（此前 string.length 是 UTF-16 码元数，
  // 900KB 中文只算 300K「字符」就通过了 512KB「字节」上限）
  const size = Buffer.byteLength(JSON.stringify(incoming ?? null), 'utf8');
  if (size > limits.maxValueBytes) {
    stats.rejected++; stats.byReason.oversized = (stats.byReason.oversized || 0) + 1;
    return { allow: false, value: null, reason: 'oversized', detail: `${size}B` };
  }

  if (bucket === 'world' && SERVER_OWNED_WORLD_KEYS.has(name)) {
    stats.rejected++; stats.byReason['server-owned-world'] = (stats.byReason['server-owned-world'] || 0) + 1;
    return { allow: false, value: null, reason: 'server-owned-world' };
  }

  // 菜地清单：全村共享桶，改为按归属合并，禁止整桶覆盖。
  // 真实存档 slot3 里能看到客户端推的就是 plantData_<uid>（整份清单），原先是 this.world.set 直接替换。
  // 回滚开关：AF_PLANT_SAVE_MERGE=0 立刻退回旧的整桶覆盖行为。
  if (bucket === 'world' && name === 'plantData' && senderUid
      && !(env.AF_PLANT_SAVE_MERGE === '0' || env.AF_PLANT_SAVE_MERGE === 'false')) {
    const merged = mergePlantDataSave(current, incoming, senderUid, mergeCtx);
    stats.byReason['plant-merged'] = (stats.byReason['plant-merged'] || 0) + 1;
    return {
      allow: true,
      value: merged.value,
      detail: `plant-merge kept=${merged.stats.kept} accepted=${merged.stats.accepted}`
        + ` stolen=${merged.stats.stolen} capped=${merged.stats.capped} dropped=${merged.stats.dropped}`,
      ...(merged.stats.droppedSow.length ? { plantDroppedSow: merged.stats.droppedSow } : {}),
    };
  }

  // 田块归属打标：人类玩家犁的地是客户端造的，没有 owner；不补这一层，
  // 「不能给别人种地」对主路径就是空规则。只补空，不覆盖已有归属。
  if (bucket === 'world' && name === 'farmData' && senderUid
      && !(env.AF_PLOT_OWNER_STAMP === '0' || env.AF_PLOT_OWNER_STAMP === 'false')) {
    return { allow: true, value: stampPlotOwners(incoming, senderUid), detail: 'plot-owner-stamp' };
  }
  if (bucket === 'player' && SERVER_OWNED_PLAYER_KEYS.has(name)) {
    stats.rejected++; stats.byReason['server-owned-player'] = (stats.byReason['server-owned-player'] || 0) + 1;
    return { allow: false, value: null, reason: 'server-owned-player' };
  }
  if (bucket === 'player' && !CLIENT_OWNED_PLAYER_KEYS.has(name) && !PLAYER_KEYS.has(name)) {
    stats.rejected++; stats.byReason['unknown-key'] = (stats.byReason['unknown-key'] || 0) + 1;
    return { allow: false, value: null, reason: 'unknown-key' };
  }
  if (bucket === 'global' && SERVER_OWNED_GLOBAL_KEYS.has(name)) {
    stats.rejected++; stats.byReason['server-owned-world'] = (stats.byReason['server-owned-world'] || 0) + 1;
    return { allow: false, value: null, reason: 'server-owned-world' };
  }
  if (bucket === 'global' && !GLOBAL_KEYS.has(name)) {
    stats.rejected++; stats.byReason['unknown-key'] = (stats.byReason['unknown-key'] || 0) + 1;
    return { allow: false, value: null, reason: 'unknown-key' };
  }
  if (bucket === 'player' && name === 'knapData') {
    const { value, rejected } = boundKnap(incoming, current, limits);
    if (rejected.length) {
      stats.rejected++; stats.byReason[rejected[0]] = (stats.byReason[rejected[0]] || 0) + 1;
      return { allow: false, value, reason: rejected[0], detail: `超限道具 ${rejected.length} 项已回落服务端现值` };
    }
    return { allow: true, value };
  }
  return { allow: true, value: incoming };
}

/** 便捷：取玩家桶某键现值 */
export function currentPlayerValue(state: WorldState, uid: string, name: string): unknown {
  return state.playersDb.get(uid)?.get(name);
}

/** playerData 里位置的最小形态（其余字段原样透传） */
type PlayerDataLike = { playerPos?: { x?: unknown; y?: unknown }; sceneType?: unknown };

/**
 * D17 瞬移检测：同场景相邻两次 save 的位移不得超过 MAX_TELEPORT_DISTANCE_PX。
 * 命中即回落到上一次权威坐标（与 gold/item-step 同语义：保持服务端值），并计入 stats.byReason.teleport。
 * 跨场景、首个样本、坐标非法、trusted-mode 一律放行。
 */
export function guardTeleport(
  uid: string,
  incoming: unknown,
  now = Date.now(),
  env: Record<string, string | undefined> = process.env,
): SaveGuardVerdict {
  const allow: SaveGuardVerdict = { allow: true, value: incoming };
  if (env.AF_TRUST_CLIENT_SAVE === '1' || env.AF_TRUST_CLIENT_SAVE === 'true') return allow;
  const pd = incoming as PlayerDataLike | null;
  if (!pd || typeof pd !== 'object' || !pd.playerPos) return allow;
  const x = Number(pd.playerPos.x), y = Number(pd.playerPos.y), scene = Number(pd.sceneType ?? 0);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return allow;

  const prev = playerPosCache.get(uid);
  if (!prev || prev.scene !== scene) { playerPosCache.set(uid, { x, y, scene, ts: now }); return allow; } // 首个样本 / 跨场景（门户切换不判瞬移）

  const dist = Math.hypot(x - prev.x, y - prev.y);
  const elapsedSec = Math.max(0.2, (now - prev.ts) / 1000);
  // 时间归一化：正常移动速度随上报间隔线性放宽，防止高频自动分片误伤
  const budget = MAX_TELEPORT_DISTANCE_PX + Math.max(0, elapsedSec - 1) * 200;
  if (dist <= budget) {
    playerPosCache.set(uid, { x, y, scene, ts: now });
    return allow;
  }
  // P0-5（C4）：被拒的坐标绝不进缓存 —— 否则「发一次 4000px（拒）→ 再发同一坐标
  // （距 0，放行）」两步即可绕过瞬移拦截。缓存只记放行的权威坐标。
  stats.rejected++;
  stats.byReason.teleport = (stats.byReason.teleport || 0) + 1;
  return {
    allow: false,
    value: { ...pd, playerPos: { x: prev.x, y: prev.y } },
    reason: 'teleport',
    detail: `同场景位移 ${Math.round(dist)}px / ${elapsedSec.toFixed(1)}s（阈值 ${Math.round(budget)}px）`,
  };
}