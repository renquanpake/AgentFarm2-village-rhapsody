// test/unit/edge-isolation.test.ts —— P2-2 多租户隔离（串台=0 硬门的单元级钉死）
// 定位：inbox/DM/agent-notes 按 username 隔离的结构性断言；chatLog 全员广播是设计（不测）。
// 约束：不起服务器、不发网络；纯文件面 + 源码级接线断言。
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AgentNotes } from '../../src/persistence/notes.ts';
import { DmLogStore } from '../../src/world/social.ts';

const dirs: string[] = [];
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
function tmp(tag: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `af-iso-${tag}-`));
  dirs.push(d);
  return d;
}
afterAll(() => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('P2-2 多租户隔离（串台=0）', () => {
  let notes: AgentNotes;
  let dm: DmLogStore;
  beforeEach(() => {
    const dir = tmp('h');
    notes = new AgentNotes(dir);
    dm = new DmLogStore(dir);
  });

  it('收件箱：A 推的消息绝不出现在 B 的 drain（A/B 双向断言）', () => {
    notes.pushInbox('玩家甲', '系统', '甲的委托：买两颗土豆种子');
    notes.pushInbox('玩家甲', '系统', '甲的委托：浇好水');
    notes.pushInbox('玩家乙', '系统', '乙的委托：去问价');
    const a = notes.drainInbox('玩家甲');
    const b = notes.drainInbox('玩家乙');
    expect(a.map(m => m.text)).toEqual(['甲的委托：买两颗土豆种子', '甲的委托：浇好水']);
    expect(b.map(m => m.text)).toEqual(['乙的委托：去问价']);
    // drain 后清空：再拉一次都为空（不会重复投递给别的租户）
    expect(notes.drainInbox('玩家甲')).toEqual([]);
    expect(notes.drainInbox('玩家乙')).toEqual([]);
  });

  it('收件箱物理隔离：A 的消息不写进 B 的 inbox.json（文件级断言）', () => {
    notes.pushInbox('玩家甲', '系统', '只给甲的消息');
    const bFile = path.join((notes as unknown as { notesDir: (u: string) => string }).notesDir('玩家乙'), 'inbox.json');
    const raw = fs.existsSync(bFile) ? fs.readFileSync(bFile, 'utf8') : '';
    expect(raw).not.toContain('只给甲的消息');
    const aFile = path.join((notes as unknown as { notesDir: (u: string) => string }).notesDir('玩家甲'), 'inbox.json');
    expect(fs.readFileSync(aFile, 'utf8')).toContain('只给甲的消息');
  });

  it('DM 日志按对隔离：A↔B 的私聊不出现在 A↔C', () => {
    dm.push('玩家甲', '玩家乙', { from: '玩家甲', nick: '玩家甲', text: '给乙的私聊', at: 1 });
    dm.push('玩家甲', '玩家乙', { from: '玩家乙', nick: '玩家乙', text: '乙的回复', at: 2 });
    dm.push('玩家甲', '玩家丙', { from: '玩家甲', nick: '玩家甲', text: '给丙的私聊', at: 3 });
    const ab = dm.logOf('玩家甲', '玩家乙').arr;
    const ac = dm.logOf('玩家甲', '玩家丙').arr;
    expect(ab.map(m => m.text)).toEqual(['给乙的私聊', '乙的回复']);
    expect(ac.map(m => m.text)).toEqual(['给丙的私聊']);
  });

  it('agent-notes 目录按 username 隔离（写甲的笔记不落乙的目录）', () => {
    notes.noteWrite('玩家甲', '笔记甲.md', '甲的长期记忆');
    const bDir = (notes as unknown as { notesDir: (u: string) => string }).notesDir('玩家乙');
    const bNotes = fs.existsSync(path.join(bDir, '笔记甲.md')) ? fs.readFileSync(path.join(bDir, '笔记甲.md'), 'utf8') : '';
    expect(bNotes).toBe('');
    const aNote = notes.noteRead('玩家甲', '笔记甲.md');
    expect(aNote).toContain('甲的长期记忆');
  });

  it('ws.ts 广播路径不串台：player_delta / agent_status 只发给目标 uid 的连接（源码级）', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server/src/gateway/ws.ts'), 'utf8');
    // broadcastPlayerDelta 按 uid 取 online + ciObs（目标集合），不是全服广播
    expect(src).toContain('const p = state.online.get(uid)');
    expect(src).toContain('ciSet = state.ciObs.get(uid)');
    // agent_status 同理：按 k === uid 发给本人
    expect(src).toContain("if (k === uid) sendTo(p, { t: 'agent_status'");
  });
});
