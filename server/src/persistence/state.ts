// persistence/state.ts —— 世界状态容器 + 存档桶路由 + 存档位（slot）管理
// 等价 legacy afserver.mjs 的 world/globals/playersDb/bucketOf/persist/switch-slot 段。
// P0-5 存档安全：加载前严格校验（坏档隔离取证 + 备份恢复，绝不静默覆盖）、
// 原子写（tmp+rename + .bak 留底）、单实例锁（同目录第二进程拒绝启动）。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type WebSocket from 'ws';
import type {
  BucketKind, OnlinePlayer, AgentPos, SaveDoc, SpawnDef, SocialPair,
} from '../types.ts';
import { slotPaths, DATA_DIR } from '../config.ts';
import { log } from '../logging.ts';
import { runMigrations, saveVersionOf, SAVE_VERSION, SAVE_VERSION_KEY } from './save-version.ts';
import { acquireSlotLock } from './instance-lock.ts';
export { SAVE_VERSION, SAVE_VERSION_KEY, saveVersionOf };

// livestockData/sprinklerData 是 world 桶（farm.ts:57、livestock.ts:3 明示），
// 却常年不在集合里，导致这些键在客户端回写时被当作未知键静默丢弃、状态永久丢失。
// 第二批（2026-10-03 存档键审计门发现）：fitnessData/staminaData/facilityData/afStalls/gossipData
// 同为 world 桶，globals 侧的 afDayAnchor/afLastGameDay/afLastStorm 同理 —— 未注册则
// importSave 把它们判成玩家私有键，落进 uid='' 的幽灵桶，每次重启静默丢失（实测存档已中招）。
// 门禁：tools/save-key-audit.mjs 扫源码字面量对照本注册表，有未注册键即判死。
export const WORLD_KEYS = new Set([
  'mapData', 'plantData', 'farmData', 'npcData', 'shopData', 'plotData', 'makeData', 'castingData',
  'socialData', 'livestockData', 'sprinklerData', 'claimsData', 'leaseData', 'delegatedData', 'noticeData',
  'fitnessData', 'staminaData', 'facilityData', 'afStalls', 'gossipData',
  'metricData', 'afSeasonEventFired', 'agentLogData',
  // 2026-12-16 审计补登：festival.ts 把赛事分数写进 world 桶，但键名常量叫 BUCKET 而非 *_KEY，
  // tools/save-key-audit.mjs 的 RE_KEY_CONST 扫不到它，因此一直未登记。未登记的后果是
  // bucketOf() 把它判成玩家私有键 → uid='' 幽灵桶 → importSave 写日志丢弃 → 重启丢赛事分数。
  'afFestivalContest',
]);
export const PLAYER_KEYS = new Set(['playerData', 'knapData', 'taskData', 'attributeData', 'settingData', 'buffData', 'achvData', 'storage', 'afTasks', 'afOnboarding', 'afAgentMail', 'afAgentAsk', 'afTutorial']);
export const GLOBAL_KEYS = new Set([
  'audioData', 'gameData', 'afSpawnCount', 'afCoordMigrated', 'afPlantBucketVillage', 'afStrayBucketRepaired',
  'afDayAnchor', 'afLastGameDay', 'afLastStorm', 'afSaveVersion', 'afPlayerIdx', 'afCardAssign',
  'afPersonaDrift', 'afOwnerBackfilled',
  // P2-3 自主生活（orchestrator 写入的计划/社交/行为计数，globals 侧单值）
  'afAgentPlanDay', 'afAgentPlan', 'afSocialDone', 'afActCount', 'afSocialPulse',
  // P0-5：坐标迁移的内容标记（{by: farmLeft}）—— 让 migrateWorldCoords 对「标志被回退」
  // 也幂等：重放不得二次位移（见 KNOWN-BUGS B5）。客户端 save 拒写（save-guard 黑名单）。
  'afCoordShift',
]);

const SEED_PLAYER_UID = '100001';
const MIGRATED_KEY = 'afCoordMigrated';
const PLANT_BUCKET_KEY = 'afPlantBucketVillage';
const STRAY_BUCKET_KEY = 'afStrayBucketRepaired';
/** 坐标迁移的内容幂等标记（P0-5/B5）：{by: farmLeft}，重放不得二次位移 */
const COORD_SHIFT_KEY = 'afCoordShift';

export function loadJson<T>(p: string, fallback: T): T {
  try { return JSON.parse(readFileSync(p, 'utf8')) as T; } catch { return fallback; }
}

// ============================================================
// P0-5 存档安全：严格加载 / 隔离取证 / 备份恢复 / 原子写 / 坏数值清洗
// ============================================================

export type SaveLoadReason = 'missing' | 'empty' | 'invalid-json' | 'bad-structure';

/** 严格加载存档：区分「无档」与「坏档」（后者绝不能当无档覆盖） */
export function loadSaveDocStrict(p: string): { ok: true; doc: SaveDoc } | { ok: false; reason: SaveLoadReason } {
  if (!existsSync(p)) return { ok: false, reason: 'missing' };
  let raw: string;
  try { raw = readFileSync(p, 'utf8'); } catch { return { ok: false, reason: 'invalid-json' }; }
  if (!raw.trim()) return { ok: false, reason: 'empty' };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, reason: 'invalid-json' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'bad-structure' };
  const doc = parsed as SaveDoc;
  if (!Array.isArray(doc.datas)) return { ok: false, reason: 'bad-structure' };
  for (const d of doc.datas) {
    if (!d || typeof d !== 'object' || typeof (d as { key?: unknown }).key !== 'string') return { ok: false, reason: 'bad-structure' };
  }
  return { ok: true, doc };
}

/** 坏档隔离：复制一份取证副本（原文件保持原位供恢复决策），返回副本路径 */
export function quarantineSave(file: string): string | null {
  try {
    const dest = `${file}.corrupt-${Date.now()}`;
    copyFileSync(file, dest);
    return dest;
  } catch { return null; }
}

/** 从 backups 根目录恢复最近一份该 slot 的世界存档（每日备份 slotN-<stamp>/world.json） */
export function recoverFromBackupDirs(slot: number, backupsRoot: string): SaveDoc | null {
  if (!existsSync(backupsRoot)) return null;
  const prefix = `slot${slot}-`;
  let newest = 0; let newestDir = '';
  for (const e of readdirSync(backupsRoot)) {
    if (!e.startsWith(prefix)) continue;
    try {
      const m = statSync(path.join(backupsRoot, e)).mtimeMs;
      if (m > newest) { newest = m; newestDir = path.join(backupsRoot, e); }
    } catch { /* ignore */ }
  }
  if (!newestDir) return null;
  const r = loadSaveDocStrict(path.join(newestDir, 'world.json'));
  return r.ok ? r.doc : null;
}

/** 玩家键 uid 段转义：'_' -> '__'，使 `${name}_${uid}` 对 uid 含下划线仍是单射（A4） */
export function encodeUidPart(uid: string): string { return uid.replaceAll('_', '__'); }
/** 转义还原（与 encodeUidPart 互逆） */
export function decodeUidPart(uid: string): string { return uid.replace(/__/g, '_'); }

/**
 * 坏数值清洗（NaN/Infinity）：JSON.stringify 会把它们静默写成 null，读回来变 0 ——
 * 坏坐标/坏时间被洗成占位符且无人知晓。落盘前归零并显式告警（P0-5）。
 * 返回清洗掉的坏值个数。
 */
export function sanitizeSaveValue(value: unknown, where: string): number {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return 0;
    log.write('warn', 'state', `[save] 坏数值归零：${where} = ${String(value)}（JSON 会写成 null，读回变 0）`);
    return 1;
  }
  if (Array.isArray(value)) {
    let bad = 0;
    for (let i = 0; i < value.length; i++) {
      const v = value[i];
      if (typeof v === 'number' && !Number.isFinite(v)) { value[i] = 0; bad++; log.write('warn', 'state', `[save] 坏数值归零：${where}[${i}] = ${String(v)}`); }
      else bad += sanitizeSaveValue(v, `${where}[${i}]`);
    }
    return bad;
  }
  if (value && typeof value === 'object') {
    let bad = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        (value as Record<string, unknown>)[k] = 0; bad++;
        log.write('warn', 'state', `[save] 坏数值归零：${where}.${k} = ${String(v)}`);
      } else bad += sanitizeSaveValue(v, `${where}.${k}`);
    }
    return bad;
  }
  return 0;
}

/** 原子写：tmp 落盘后 rename 覆盖（崩溃中途不留半写 JSON）；旧档 rename 成 .bak 留底 */
export function writeAtomic(file: string, content: string): void {
  const tmp = file + '.tmp';
  writeFileSync(tmp, content);
  if (existsSync(file)) renameSync(file, file + '.bak');
  renameSync(tmp, file);
}

/** key 形如 "name_12345" 或 "name" -> 桶路由；未注册的 key 按玩家私有处理（文档既定语义）。
 *  曾因未知 key 返回 null，导致客户端回写的未注册键进不了任何桶、被静默丢弃。
 *  P0-5（A4）：玩家键编码改单射（uid 的 '_' 转义为 '__'，persist 侧 encodeUidPart）；
 *  路由从右往左跳过转义序列找注册名 —— uid 含下划线时整份玩家数据不再挂到别人桶上，
 *  旧档里未转义的历史键也按「注册名 + 余下 uid」正确归位。 */
export function bucketOf(key: string): [BucketKind, string] {
  const i = key.lastIndexOf('_');
  if (i > 0) {
    for (let j = i; j > 0;) {
      const cand = key.slice(0, j);
      if (WORLD_KEYS.has(cand)) return ['world', cand];
      if (PLAYER_KEYS.has(cand)) return ['player', cand];
      if (GLOBAL_KEYS.has(cand)) return ['global', cand];
      const k = key.lastIndexOf('_', j - 1);
      if (k < 0) break;
      j = k;
    }
  }
  const name = i > 0 ? key.slice(0, i) : key;
  if (WORLD_KEYS.has(name)) return ['world', name];
  if (PLAYER_KEYS.has(name)) return ['player', name];
  if (GLOBAL_KEYS.has(name)) return ['global', name];
  return ['player', name];
}

export interface StateOpts {
  savesDir: string;
  seedFile: string;
  slot: number;
  farmLeft: number;      // MAP_OFFSET：原版存档格 -> 世界格 偏移
  spawns: SpawnDef | null;
  growDayMs: number;
  /** 完整初始化（读存档/seed、主角模板、坐标迁移）；快照重建时为 false */
  init?: boolean;
  /** 禁止落盘（回放/校验用的重建态：persist/schedulePersist 为 no-op，防止重建态写进生产存档） */
  noPersist?: boolean;
  /** 备份根目录（恢复演练用；缺省 = savesDir 同级的 backups/，与 backup.ts 的落点一致） */
  backupsDir?: string;
}

/** D1 执行确认闭环：活动路线（航点抽稀 + 盲推兜底指针 + 实际位置跟踪） */
export interface AgentRoute {
  waypoints: Array<{ scene: number; x: number; y: number; cellI: number }>; // cellI = 该航点在 path 中的格序
  i: number;
  misses: number;
  totalMisses: number;
  target: { scene: number; x: number; y: number };
  actual: { scene: number; x: number; y: number };
  path: Array<[number, number]> | null; // 逐格路径（跨场景路线为 null：盲推段粗步）
  pathI: number;
}

/** D4 打断硬停：移动任务句柄（AbortController 模式） */
export interface AgentMoveTask {
  promise: Promise<unknown>;
  abort: () => void;
}

export class WorldState {
  world = new Map<string, unknown>();      // 世界共享桶
  globals = new Map<string, unknown>();    // 全局桶
  playersDb = new Map<string, Map<string, unknown>>(); // uid -> 玩家私有桶（含在线/离线）
  online = new Map<string, OnlinePlayer>();

  // P0-2b：权威状态版本号（每次成功动作 +1；player_delta 与 act_result.stateRev 同源，单调递增）
  stateRev = 0;
  /** 权威状态版本号 +1 并返回新值（成功动作提交前调用） */
  bumpStateRev(): number { return ++this.stateRev; }

  // 出生/宅地
  spawnCount = 0;
  houseAssign = new Map<string, number>(); // uid -> house id
  /** 加入序号（uid -> 1..N）：场景 1 槽位归属（B4）与出生序号复用 */
  playerIdx = new Map<string, number>();
  heroTemplate: Map<string, unknown> | null = null;

  // 社交/DM 运行时（slot 级：switch-slot 时重置）
  sceneTogether = new Map<string, Map<string, { scene: number; since: number }>>();
  lastMeetBroadcast = new Map<string, number>();
  playerOps = new Map<string, Array<{ at: number; kind: string; text: string }>>();
  lastOpPush = new Map<string, number>();
  actState = new Map<string, { at: number; text: string }>();

  // 托管 agent 运行时（slot 级）
  agentMoves = new Map<string, AgentMoveTask>();
  agentPos = new Map<string, AgentPos>();
  // D1 执行确认闭环运行时（slot 级）：uid -> 活动路线（航点 + 进度 + 偏差计数 + 实际位置）
  agentRoutes = new Map<string, AgentRoute>();
  // D1：uid -> 待确认 arrive 消费者（客户端/agent 上报实际落点）
  agentArrives = new Map<string, (v: { index: number; x: number; y: number }) => void>();
  // CI 旁路观察者（slot 级）：uid -> 观察连接集合。验收工具以同 uid 直连 /ws 旁观自己的 agent，
  // 走旁路可跳过单点登录踢人、不写 online、不广播 player_join，只收 agent 自身视角消息。
  ciObs = new Map<string, Set<WebSocket>>();
  // B7 NPC 日程运行时（slot 级）：npcId -> 最近一次广播位置（幂等去重用；NPC 位置可重算，不落盘）
  npcSched = new Map<string, { x: number; y: number; scene: number; activity: string }>();

  // slot 文件
  currentSlot: number;
  slotDir: string;
  saveFile: string;
  slotMetaFile: string;
  dataDir: string;                       // 数据目录常量（DATA_DIR）；人设库等读卡用，不落盘
  backupsDir: string;                    // 备份根目录（坏档恢复用）
  /** 高于本进程支持版本的存档：拒绝降级迁移，persist 按原版本写回（B1） */
  futureVersion: number | null = null;
  /** 启动时什么都没加载到（无档且无备份）：首次落盘前不覆盖任何文件（A1） */
  private suppressBootPersist = false;
  private farmLeft: number;
  private spawns: SpawnDef | null;
  private growDayMs: number;

  // save 广播合并（500ms 窗口同 key 取最新）
  private savePending = new Map<string, Map<string, unknown>>();
  private savePendingBy = new Map<string, string>();
  private saveFlushTimer: NodeJS.Timeout | null = null;
  // 防抖落盘
  private persistTimer: NodeJS.Timeout | null = null;
  // 回放/校验用重建态：persist/schedulePersist 全部 no-op（绝不写生产存档）
  private noPersist = false;

  constructor(opts: StateOpts) {
    this.currentSlot = opts.slot;
    this.farmLeft = opts.farmLeft;
    this.spawns = opts.spawns;
    this.growDayMs = opts.growDayMs;
    const p = slotPaths(opts.savesDir, opts.slot);
    this.slotDir = p.slotDir;
    this.saveFile = p.saveFile;
    this.slotMetaFile = p.metaFile;
    this.dataDir = DATA_DIR;
    this.backupsDir = opts.backupsDir || path.join(path.dirname(opts.savesDir), 'backups');
    this.noPersist = opts.noPersist === true;

    if (opts.init === false) return; // 快照重建：字段由调用方填充，不碰文件/迁移

    // P0-5 单实例锁：同一数据目录第二个进程直接拒绝启动（后写覆盖前写 = 静默丢档）
    acquireSlotLock(this.slotDir, opts.slot);

    // 初始化：优先本 slot 存档，否则 seed（原版存档格式，拆桶）。
    // 坏档（截断/空/乱码/结构错）绝不当「无档」：隔离取证 -> 从 .bak / 最近备份恢复。
    let doc: SaveDoc | null = null;
    let source = 'save';
    let loadError: string | null = null;
    let quarantined: string | null = null;
    const primary = loadSaveDocStrict(this.saveFile);
    const primaryReason = primary.ok ? null : primary.reason;
    let seedBroken = false;
    if (primary.ok) {
      doc = primary.doc;
    } else if (primary.reason === 'missing') {
      const seed = loadSaveDocStrict(opts.seedFile);
      if (seed.ok) { doc = seed.doc; source = 'seed'; }
      else if (existsSync(opts.seedFile)) { loadError = `seed 档损坏（${seed.reason}）`; seedBroken = true; }
      else loadError = `无存档（${primary.reason}）`;
    } else {
      quarantined = quarantineSave(this.saveFile);
      loadError = `存档损坏（${primary.reason}）`;
      const bak = loadSaveDocStrict(this.saveFile + '.bak');
      if (bak.ok) { doc = bak.doc; source = 'backup-bak'; }
      else {
        const fromBackup = recoverFromBackupDirs(opts.slot, this.backupsDir);
        if (fromBackup) { doc = fromBackup; source = 'backup-dir'; }
      }
    }
    // 只有「主档/seed 损坏且恢复不到」才冻结首次落盘 —— 全新目录（无档无 seed）
    // 是合法首启，正常写盘；坏档无备份时新档暂存 .boot-new，原坏档保持原位。
    if (!doc && (loadError && (primaryReason !== 'missing' || seedBroken))) {
      this.suppressBootPersist = true;
      log.write('error', 'state', `[load] ${loadError}，且 .bak / backups 均无可用副本 —— 原文件保持原位，新档暂存 ${this.saveFile}.boot-new（运维需人工处置坏档）`);
    } else if (loadError) {
      log.write('error', 'state', `[load] ${loadError}，已从${source === 'backup-bak' ? '上一版 .bak' : '最近备份'}恢复；坏档取证副本：${quarantined || '（复制失败，原文件保持原位）'}`);
    }

    // 高版本档：拒绝降级打开（B1）—— 迁移整体重放会二次位移坐标、未知桶会被删；
    // 原样保留，persist 按原版本号写回，等运维升级进程再打开。
    // 必须在 importSave 之前判定：未知无主键要在「知道自己高版本」时才原样保留。
    if (doc && typeof doc.version === 'number' && doc.version > SAVE_VERSION) {
      this.futureVersion = doc.version;
      this.globals.set(SAVE_VERSION_KEY, { val: this.futureVersion });
    }
    if (doc) this.importSave(doc);
    if (this.futureVersion) {
      log.write('error', 'state', `[load] 存档版本 v${this.futureVersion} 高于本进程支持的 v${SAVE_VERSION}：拒绝降级迁移，未知桶原样保留（persist 按 v${this.futureVersion} 写回）`);
    }

    // 主角初始档模板：seed 里 uid=100001 的玩家私有数据（新玩家继承主角初始状态）
    if (this.playersDb.has(SEED_PLAYER_UID)) {
      this.heroTemplate = new Map();
      for (const [name, val] of this.playersDb.get(SEED_PLAYER_UID)!) {
        this.heroTemplate.set(name, structuredClone(val));
      }
    }

    // N11 迁移注册表：按存档版本有序补齐（含历史上的坐标/作物桶/幽灵桶三条），
    // 幂等由各迁移自己的 global 标志保证；版本号回写 globals.afSaveVersion。
    // 高版本档（futureVersion）与「什么都没加载到」（suppressBootPersist）不跑迁移。
    if (!this.futureVersion && !this.suppressBootPersist) {
      runMigrations(this, saveVersionOf(this, doc?.version));
    }

    this.spawnCount = Number((this.globals.get('afSpawnCount') as { val?: number } | undefined)?.val || 0);
    const idxMap = (this.globals.get('afPlayerIdx') as { val?: Record<string, number> } | undefined)?.val || {};
    for (const [k, v] of Object.entries(idxMap)) if (Number.isFinite(Number(v))) this.playerIdx.set(k, Number(v));
  }

  importSave(s: SaveDoc | null | undefined): void {
    for (const d of (s?.datas || [])) {
      if (!d || typeof d !== 'object' || typeof (d as { key?: unknown }).key !== 'string') continue; // 结构异常条目跳过
      const b = bucketOf(d.key);
      if (!b) continue;
      const [kind, name] = b;
      if (kind === 'world') this.world.set(name, d.val);
      else if (kind === 'global') this.globals.set(name, d.val);
      else {
        const uid = decodeUidPart(d.key.slice(name.length + 1));
        // 无 uid 后缀的键不可能是玩家私有键（persist 对私有键一律写 `${name}_${uid}`）：
        // 按注册表归位 world/global；两边都没有 = 未登记的服务端桶，打日志丢弃，
        // 杜绝落进 uid='' 幽灵桶（那会让每次重启静默丢数据且多一个假玩家）。
        // 高版本档例外：未知无主键原样留在 world（降级打开不得删新版本数据）。
        if (!uid) {
          if (WORLD_KEYS.has(name)) this.world.set(name, d.val);
          else if (GLOBAL_KEYS.has(name)) this.globals.set(name, d.val);
          else if (this.futureVersion) this.world.set(name, d.val);
          else log.write('warn', 'state', `[import] 未注册的无主键 ${name}，已丢弃（登记 WORLD_KEYS/GLOBAL_KEYS 或补迁移）`);
          continue;
        }
        if (!this.playersDb.has(uid)) this.playersDb.set(uid, new Map());
        this.playersDb.get(uid)!.set(name, d.val);
      }
    }
  }

  migrateWorldCoords(): void {
    // P0-5（B5）内容幂等标记：迁移本身没有「已位移」的内容标记，flag/版本号一旦被回退
    // （或丢失），重放就会对同一批坐标再 +farmLeft。标记按 farmLeft 记账，重放直接跳过。
    const marker = this.globals.get(COORD_SHIFT_KEY) as { val?: { by?: number } } | undefined;
    if (marker?.val?.by === this.farmLeft) {
      log.write('info', 'state', '[migrate] 世界坐标已迁移过（内容标记 afCoordShift），跳过重放');
      return;
    }
    const pd = this.world.get('plantData') as { datas?: Array<{ sceneType: number; plants?: Array<{ x: number; y: number }> }> } | undefined;
    if (pd) for (const sc of (pd.datas || [])) for (const p of (sc.plants || [])) { p.x += this.farmLeft; p.y += this.farmLeft; }
    const fd = this.world.get('farmData') as { plotDatas?: Array<{ sceneType: number; plots?: Array<{ x: number; y: number }> }> } | undefined;
    if (fd) for (const sc of (fd.plotDatas || [])) for (const pl of (sc.plots || [])) { pl.x += this.farmLeft; pl.y += this.farmLeft; }
    this.globals.set(MIGRATED_KEY, { val: 1 });
    this.globals.set(COORD_SHIFT_KEY, { val: { by: this.farmLeft, at: Date.now() } });
    this.persist();
    log.write('info', 'state', `[migrate] 世界坐标已迁移（植物/农田 +${this.farmLeft} 格）`);
  }

  /**
   * 世界植物桶归位：原版 HOME_MAP(1) 桶 -> VILLAGE_MAP(2) 桶。
   * 只搬玩家作物（farmType=1）；场景装饰（farmType=2）留在原桶不动。
   * 搬运会重发 uId：旧桶 uId 与村庄桶数值域重叠（slot94 实测 1365 两桶皆有），
   * 直接搬会造成同 uId 两株，地块 plantUID 引用随之改写。
   */
  migratePlantBucket(): void {
    const pd = this.world.get('plantData') as { datas?: Array<{ sceneType: number; plants?: Array<{ uId: number; farmType: number }> }> } | undefined;
    let moved = 0;
    let vilExisted = false;
    if (pd) {
      vilExisted = (pd.datas || []).some(d => d.sceneType === 2);
      const datas = pd.datas || [];
      const home = datas.find(d => d.sceneType === 1);
      let vil = datas.find(d => d.sceneType === 2);
      // P0-5（B3）：新建档/卖空档可能只有 sceneType 1 —— 村庄桶缺失时先创建，
      // 否则一株都不搬却照样置幂等标志，作物永久搁浅在旧桶。
      if (!vil) { vil = { sceneType: 2, plants: [] }; datas.push(vil); }
      if (home && home.plants && vil.plants) {
        const crops = home.plants.filter(p => p.farmType === 1);
        if (crops.length) {
          const used = new Set(vil.plants.map(p => p.uId));
          let next = vil.plants.reduce((m, p) => Math.max(m, p.uId), 0);
          const fd = this.world.get('farmData') as { plotDatas?: Array<{ plots?: Array<{ plantUID?: number }> }> } | undefined;
          for (const c of crops) {
            next++;
            while (used.has(next)) next++;
            used.add(next);
            const old = c.uId;
            c.uId = next;
            for (const sc of (fd?.plotDatas || [])) for (const pl of (sc.plots || [])) if (pl.plantUID === old) pl.plantUID = next;
          }
          vil.plants.push(...crops);
          home.plants = home.plants.filter(p => p.farmType !== 1);
          moved = crops.length;
        }
      }
      // 幂等标志只在「真实历史档」上置位：村庄桶原本就存在且确实搬了作物才置。
      // 桶是我们新建的（新建档路径）不置 —— 重跑是无害 no-op，不冒「永久搁浅」风险。
      if (moved > 0 && vilExisted) this.globals.set(PLANT_BUCKET_KEY, { val: 1 });
      if (moved > 0) this.persist();
      if (moved) log.write('info', 'state', `[migrate] 玩家作物桶归位 VILLAGE_MAP：${moved} 株${vilExisted ? '' : '（村庄桶为本次新建，不置幂等标志）'}`);
    }
  }

  /**
   * 归属回填：老存档里的植株/田块没有 `owner`，导致两条规则失效 ——
   *   - 「不能给别人种地」判不出来（田块无主 = 谁都能种）
   *   - 风暴保险不赔（calendar.ts 里 `if (v.owner)` 恒为假）
   *
   * 用存档里已有的关联关系反推，两趟收敛：
   *   趟 1：田块无主、但上面那株作物有主 -> 田块归该主
   *   趟 2：植株无主、但它站的地有主       -> 植株归该主
   * 推断不出来（既无主又无关联）的一律保持无主 —— 不瞎猜，宁可留公共地。
   * 幂等（afOwnerBackfilled 标志），可重复调用。
   */
  backfillOwner(): void {
    type P = { uId: number; x: number; y: number; owner?: string };
    type L = { x: number; y: number; plantUID?: number; owner?: string };
    const pd = this.world.get('plantData') as { datas?: Array<{ sceneType: number; plants?: P[] }> } | undefined;
    const fd = this.world.get('farmData') as { plotDatas?: Array<{ sceneType: number; plots?: L[] }> } | undefined;
    const plants: P[] = [];
    for (const sc of pd?.datas ?? []) for (const p of sc?.plants ?? []) if (p && typeof p === 'object') plants.push(p);
    const plots: L[] = [];
    for (const sc of fd?.plotDatas ?? []) for (const pl of sc?.plots ?? []) if (pl && typeof pl === 'object') plots.push(pl);
    if (!plants.length && !plots.length) return;

    const byUid = new Map<number, P>();
    for (const p of plants) if (Number.isFinite(p.uId)) byUid.set(p.uId, p);

    let plotsFixed = 0;
    for (const pl of plots) {
      if (pl.owner) continue;
      const plant = pl.plantUID ? byUid.get(pl.plantUID) : undefined;
      const owner = String(plant?.owner ?? '');
      if (owner) { pl.owner = owner; plotsFixed++; }
    }

    const plotOwnerAt = new Map<string, string>();
    for (const pl of plots) {
      const owner = String(pl.owner ?? '');
      if (owner) plotOwnerAt.set(`${pl.x},${pl.y}`, owner);
    }
    let plantsFixed = 0;
    for (const p of plants) {
      if (p.owner) continue;
      const owner = plotOwnerAt.get(`${p.x},${p.y}`);
      if (owner) { p.owner = owner; plantsFixed++; }
    }

    if (plotsFixed || plantsFixed) this.persist();
    log.write('info', 'state', `[migrate] 归属回填：田块 ${plotsFixed} 块 / 植株 ${plantsFixed} 株`);
  }

  /**
   * 幽灵桶修复：未注册键（afDayAnchor/fitnessData/staminaData/facilityData/afStalls/gossipData
   * /afLastGameDay/afLastStorm）曾被 importSave 判成玩家私有键，uid 被切成空串，
   * 于是这些世界级数据每次重启都从 world/globals 消失（slot94/96/97/98/99 实测中招）。
   * 按注册表搬回正确桶，幂等（afStrayBucketRepaired 标志），修完即删幽灵桶。
   */
  repairStrayBuckets(): void {
    const stray = this.playersDb.get('');
    if (!stray || stray.size === 0) {
      if (!stray) this.playersDb.delete('');
      if (!(this.globals.get(STRAY_BUCKET_KEY) as { val?: number } | undefined)?.val) this.globals.set(STRAY_BUCKET_KEY, { val: 1 });
      return;
    }
    let moved = 0;
    for (const [name, val] of [...stray]) {
      // P0-5（B4）：幽灵桶是历史残留，绝不用旧值覆盖 world/globals 里已修复的新值
      if (WORLD_KEYS.has(name) && !this.world.has(name)) { this.world.set(name, val); moved++; }
      else if (GLOBAL_KEYS.has(name) && !this.globals.has(name)) { this.globals.set(name, val); moved++; }
    }
    this.playersDb.delete('');
    this.globals.set(STRAY_BUCKET_KEY, { val: 1 });
    this.persist();
    if (moved) log.write('info', 'state', `[migrate] 幽灵桶数据归位 ${moved} 项（未注册键曾致重启丢失）`);
  }

  /** 出生点表：新玩家按加入顺序分配到村扩展区宅基地 */
  private assignHouse(uid: string, idx: number): number | null {
    if (!this.spawns || !this.spawns.houses || !this.spawns.houses.length) return null;
    const h = this.spawns.houses[(idx - 2) % this.spawns.houses.length]; // 第 2 个玩家 -> houses[0]
    if (!h) return null;
    this.houseAssign.set(uid, h.id);
    const pm = this.playersDb.get(uid);
    if (pm) {
      const pd = pm.get('playerData') as { houseId?: number } | undefined;
      if (pd) pd.houseId = h.id;
    }
    return h.id;
  }

  ensurePlayerData(uid: string): Map<string, unknown> {
    if (!this.playersDb.has(uid)) this.playersDb.set(uid, new Map());
    const pm = this.playersDb.get(uid)!;
    if (pm.size === 0 && this.heroTemplate) {
      for (const [name, val] of this.heroTemplate) pm.set(name, structuredClone(val));
      const pd = pm.get('playerData') as { uID?: unknown; nickName?: string; sceneType?: number; posSceneType?: number; playerPos?: unknown; playerPlace?: number; houseId?: number } | undefined;
      if (pd) {
        pd.uID = uid;
        pd.nickName = pd.nickName || ('玩家' + String(uid).slice(-4));
      }
      if (this.spawnCount === 0) {
        this.spawnCount = 1;
        this.globals.set('afSpawnCount', { val: 1 });
        this.playerIdx.set(uid, 1);
        log.write('info', 'state', '[spawn] 首位玩家保留原版家门口 (scene1)');
      } else {
        this.spawnCount++;
        this.globals.set('afSpawnCount', { val: this.spawnCount });
        const houseId = this.assignHouse(uid, this.spawnCount);
        if (houseId && this.spawns && pd) {
          const h = this.spawns.houses.find(x => x.id === houseId);
          if (h) {
            pd.sceneType = this.spawns.scene || 2;
            pd.posSceneType = this.spawns.scene || 2;
            pd.playerPos = { x: h.door.x, y: h.door.y, z: 0 };
            pd.playerPlace = 1;
            log.write('info', 'state', `[spawn] 玩家 ${uid} (#${this.spawnCount}) 出生在 ${h.type} 门口 (${h.door.x},${h.door.y})`);
          }
        }
      }
      // 出生落盘走防抖（2026-10-03）：同步 persist 会把整份 world.json（>1MB）写进事件循环，
      // 批量注册（灰度/压测）时表现为客户端 ECONNRESET —— 实测 30 并发必现、12 并发正常
      this.schedulePersist();
      log.write('info', 'state', `[hero] 新玩家 ${uid} 继承主角初始档`);
    }
    const pd = pm.get('playerData') as { houseId?: number } | undefined;
    if (pd && pd.houseId && !this.houseAssign.has(uid)) this.houseAssign.set(uid, pd.houseId);
    // 加入序号（B4 槽位归属用；持久化到 globals.afPlayerIdx，重启不丢）
    if (!this.playerIdx.has(uid)) {
      const nextIdx = Math.max(0, ...this.playerIdx.values()) + 1;
      this.playerIdx.set(uid, nextIdx);
      this.globals.set('afPlayerIdx', { val: Object.fromEntries(this.playerIdx) });
      this.schedulePersist();
    }
    return pm;
  }

  // ---------- 落盘 ----------
  persist(): void {
    if (this.noPersist) return; // 重建态绝不写盘
    // P0-5：坏档无备份被冻结启动 —— 新档暂存 .boot-new，原坏档保持原位，
    // 绝不静默覆盖（首次落盘即销毁现场是 A1 的事故链）
    if (this.suppressBootPersist) {
      this.suppressBootPersist = false;
      const datas: Array<{ key: string; val: unknown }> = [];
      for (const [name, val] of this.world) datas.push({ key: name, val });
      for (const [name, val] of this.globals) datas.push({ key: name, val });
      for (const [uid, m] of this.playersDb) for (const [name, val] of m) datas.push({ key: `${name}_${encodeUidPart(uid)}`, val });
      writeAtomic(this.saveFile + '.boot-new', JSON.stringify({ version: SAVE_VERSION, datas }, null, 1));
      log.write('error', 'state', `[save] 坏档未处置：本次状态已暂存 ${this.saveFile}.boot-new（原文件未动；人工比对后替换 world.json 再重启）`);
      return;
    }
    mkdirSync(this.slotDir, { recursive: true });
    const datas: Array<{ key: string; val: unknown }> = [];
    for (const [name, val] of this.world) datas.push({ key: name, val });
    for (const [name, val] of this.globals) datas.push({ key: name, val });
    for (const [uid, m] of this.playersDb) for (const [name, val] of m) datas.push({ key: `${name}_${encodeUidPart(uid)}`, val });
    // 坏数值（NaN/Infinity）清洗：JSON 会静默写成 null，读回变 0 —— 落盘前归零并告警
    let bad = 0;
    for (const d of datas) bad += sanitizeSaveValue(d.val, d.key);
    if (bad) log.write('warn', 'state', `[save] 本次落盘清洗了 ${bad} 个坏数值（NaN/Infinity 归零）`);
    // 原子写：tmp 落盘 -> 旧档留 .bak -> rename 覆盖（崩溃中途不留半写 JSON，P0-5）
    // 版本号：高版本档（futureVersion）按原版本写回，绝不降级（B1）
    writeAtomic(this.saveFile, JSON.stringify({ version: this.futureVersion ?? SAVE_VERSION, datas }, null, 1));
    const meta = loadJson<{ lastPlayed?: number; createdAt?: number }>(this.slotMetaFile, {});
    meta.lastPlayed = Date.now();
    meta.createdAt = meta.createdAt || Date.now();
    writeAtomic(this.slotMetaFile, JSON.stringify(meta, null, 1));
  }

  /** save 等高频写操作走 500ms 防抖合并落盘 */
  schedulePersist(): void {
    if (this.noPersist) return;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try { this.persist(); } catch (e) { log.write('info', 'state', '[persist] 落盘失败', { err: (e as Error)?.message }); }
    }, 500);
  }

  /** 进程退出时刷盘未落的防抖存档 */
  flushPendingPersist(): void {
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null; try { this.persist(); } catch { /* ignore */ } }
  }

  // ---------- save 广播合并（500ms 窗口，同 key 取最新值） ----------
  /** E 包：广播队列深度（管理端点可观测） */
  broadcastQueueDepth(): number { return this.savePending.size; }

  queueSaveBroadcast(targetUid: string, kvPairs: Array<[string, unknown]>, byUid: string): void {
    let m = this.savePending.get(targetUid);
    if (!m) { m = new Map(); this.savePending.set(targetUid, m); }
    for (const [key, value] of kvPairs) m.set(key, value);
    this.savePendingBy.set(targetUid, byUid);
    if (!this.saveFlushTimer) this.saveFlushTimer = setTimeout(() => this.flushSavePending(), 500);
  }

  flushSavePending(): void {
    this.saveFlushTimer = null;
    for (const k of [...this.savePending.keys()]) {
      const m = this.savePending.get(k)!;
      const p = this.online.get(k);
      if (p) {
        // 与 legacy 一致：kv 为原始 [key, 字符串值] 对（客户端存档回推的原文），直接透传
        p.ws.send(JSON.stringify({ t: 'save_broadcast', kv: [...m.entries()], by: this.savePendingBy.get(k) }));
      }
      this.savePending.delete(k);
      this.savePendingBy.delete(k);
    }
  }

  // 社交数据（world 桶 socialData）
  socialDataObj(): { pairs: Record<string, SocialPair> } {
    let s = this.world.get('socialData') as { pairs: Record<string, SocialPair> } | undefined;
    if (!s) { s = { pairs: {} }; this.world.set('socialData', s); return s; }
    if (!s.pairs) s.pairs = {};
    return s;
  }

  growDayMsValue(): number { return this.growDayMs; }

  // ---------- 快照序列化（事件溯源：快照 + 其后事件 = 完整状态） ----------
  serialize(): string {
    const m2a = (m: Map<string, unknown>): Array<[string, unknown]> => [...m.entries()];
    const p2a = (m: Map<string, Map<string, unknown>>): Array<[string, Array<[string, unknown]>]> =>
      [...m.entries()].map(([uid, inner]) => [uid, m2a(inner)] as [string, Array<[string, unknown]>]);
    return JSON.stringify({
      world: m2a(this.world),
      globals: m2a(this.globals),
      playersDb: p2a(this.playersDb),
      agentPos: [...this.agentPos.entries()],
      spawnCount: this.spawnCount,
    });
  }

  /** 从快照重建（不读存档文件；结构化域随后由事件重放补齐） */
  static fromSnapshot(json: string, opts: StateOpts): WorldState {
    const s = JSON.parse(json) as {
      world: Array<[string, unknown]>;
      globals: Array<[string, unknown]>;
      playersDb: Array<[string, Array<[string, unknown]>]>;
      agentPos: Array<[string, AgentPos]>;
      spawnCount: number;
    };
    // 空 state（init=false：不读文件、不迁移、不建主角模板；noPersist=true：绝不写生产存档）
    const st = new WorldState({ ...opts, init: false, noPersist: true });
    st.world = new Map(s.world);
    st.globals = new Map(s.globals);
    st.playersDb = new Map(s.playersDb.map(([uid, arr]) => [uid, new Map(arr)] as [string, Map<string, unknown>]));
    st.agentPos = new Map(s.agentPos);
    st.spawnCount = s.spawnCount;
    return st;
  }
}
