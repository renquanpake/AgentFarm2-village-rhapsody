// persistence/instance-lock.ts —— 同数据目录单实例锁（P0-5）
//
// 事故模型：persist() 全量重建 datas 后整文件覆盖，没有任何互斥 ——
// 同一 slot 被第二个进程（误起的第二个实例、脚本、手动 node src/index.ts）打开时，
// 两边都以为自己独占，后写覆盖前写，先前的玩家数据静默消失（KNOWN-BUGS E2）。
//
// 语义：
//   - 锁文件落在 slot 目录内：`<slotDir>/.af-instance.lock`，内容 JSON {slot, pid, host, startedAt}
//   - 同进程内同一 slotDir 二次获取 -> 直接抛错（WorldState 单例被破坏本身就是 bug）
//   - 跨进程：锁存在 -> 解析 pid；进程仍存活 -> 拒绝启动（明确日志）；
//     进程已死 / 锁超过 STALE_MS 未更新 -> 视为陈旧锁， reclaim 并告警
//   - 正常退出由 releaseAllInstanceLocks() 释放（index.ts exit 钩子）
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { log } from '../logging.ts';

const LOCK_FILE = '.af-instance.lock';
/** 锁超过这么久没更新就视为陈旧（崩溃残留），允许 reclaim */
const STALE_MS = 2 * 3600_000;

interface LockInfo { slot: number; pid: number; host: string; startedAt: number }

/** slotDir -> 已持有的锁（同进程互斥：同一 slot 只能有一个 WorldState） */
const held = new Map<string, string>();

function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * 获取 slot 锁。已被**别的活进程**持有时抛错 —— 调用方必须让进程退出，
 * 绝不静默继续（继续 = 双写覆盖）。
 * 同一进程内重新获取（测试里模拟重启的常见模式）允许：真正的事故场景是
 * 两个 OS 进程写同一 slot，同进程双 WorldState 是编程错误而不是部署事故。
 */
export function acquireSlotLock(slotDir: string, slot: number): string {
  mkdirSync(slotDir, { recursive: true });
  const lockFile = path.join(slotDir, LOCK_FILE);
  if (existsSync(lockFile)) {
    let info: LockInfo | null = null;
    try { info = JSON.parse(readFileSync(lockFile, 'utf8')) as LockInfo; } catch { info = null; }
    const fresh = info && typeof info.startedAt === 'number' && Date.now() - info.startedAt < STALE_MS;
    if (info && fresh && info.pid !== process.pid && pidAlive(info.pid)) {
      throw new Error(`slot${slot} 已被另一进程占用（pid ${info.pid}，${info.host}，起于 ${new Date(info.startedAt).toISOString()}）—— 同目录单实例，拒绝启动`);
    }
    // 陈旧锁（进程已死/超时）：reclaim 前留取证副本
    if (info) {
      try { copyFileSync(lockFile, lockFile + '.stale-' + Date.now()); } catch { /* ignore */ }
      log.write('warn', 'lock', `[lock] slot${slot} 发现陈旧锁（pid ${info.pid}），已回收并接管`);
    }
  }
  const first = !held.has(slotDir);
  const info: LockInfo = { slot, pid: process.pid, host: process.env.COMPUTERNAME || process.env.HOSTNAME || 'unknown', startedAt: Date.now() };
  writeFileSync(lockFile, JSON.stringify(info, null, 1));
  held.set(slotDir, lockFile);
  if (first) log.write('info', 'lock', `[lock] slot${slot} 单实例锁已获取（pid ${process.pid}）`);
  else log.write('warn', 'lock', `[lock] slot${slot} 同进程重新获取锁（模拟重启/重建）`);
  return lockFile;
}

/** 释放某个 slot 的锁（正常退出路径） */
export function releaseSlotLock(slotDir: string): void {
  const lockFile = held.get(slotDir);
  if (!lockFile) return;
  held.delete(slotDir);
  try { rmSync(lockFile, { force: true }); } catch { /* ignore */ }
  log.write('info', 'lock', `[lock] slot 单实例锁已释放`);
}

/** 释放全部持有的锁（进程退出钩子用） */
export function releaseAllInstanceLocks(): void {
  for (const slotDir of [...held.keys()]) releaseSlotLock(slotDir);
}

/** 当前 slot 是否已被本进程持有锁（诊断用） */
export function heldSlotDirs(): string[] { return [...held.keys()]; }


