// ============================================================
// af-state.js —— P0-3 客户端单一状态源（轻量 store）
// 契约（服务端并行实现中）：
//   welcome.capabilities = {playerAct:true, actions:["till","plant","water","harvest","buy"]}
//     —— 客户端同时兼容 true（放开）与 false/缺失（置灰+委托）
//   动作成功后广播 player_delta：{t, rev, coins, items, plots, tasks,
//     agentPresence:{online, nick}} —— 按 rev 去重（旧 rev 丢弃）
//   全量仍走既有 state/save_broadcast 消息（本 store 只镜像，不替代网络层）
// 对外：subscribe(selector, fn) -> unsubscribe；getState()
//   selector 支持函数（s => ...）或点路径字符串（'coins' / 'agentPresence.online'）
// 挂 window.__AF_STATE__（注意与既有 window._afState.players 单下划线变量无关）
// ============================================================
(function () {
  if (window.__AF_STATE_STORE__) return;
  window.__AF_STATE_STORE__ = true;

  const state = {
    phase: 'login',            // login | loading | in-world（P0-4 登录态/游戏态分离）
    loadStep: '',              // 首启分阶段文案
    rev: 0,                    // 最近一次应用的 player_delta rev（旧 rev 一律丢弃）
    serverSnapshot: null,      // 全量快照（welcome + save_broadcast 合并镜像）
    coins: null,               // 金币（HUD 唯一来源，替代本地轮询第二事实源）
    items: null,               // 背包增量（player_delta.items）
    plots: null,               // 地块增量（player_delta.plots）
    tasks: null,               // 任务增量（player_delta.tasks）
    today: null,               // {day, season, weather, festival}（HUD 日期）
    agentPresence: { online: false, nick: null }, // Agent 状态（player_delta.agentPresence / agent_status）
    playerAct: false,          // 能力协商（welcome.capabilities.playerAct）
    actions: [],               // 能力协商动作清单
    pending: new Map(),        // requestId -> {action, extra, at}（只认 requestId 回执更新）
  };

  const subs = new Set();      // { selector, fn }
  let emitDepth = 0;

  function pathGet(obj, path) {
    const parts = String(path).split('.');
    let cur = obj;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = cur[p];
    }
    return cur;
  }

  function emit(patch) {
    if (!emitDepth) {
      emitDepth++;
      try {
        for (const s of subs) {
          try {
            let sel = s.selector;
            let key = null;
            if (typeof sel === 'string') { key = sel; sel = null; }
            const v = sel ? s.selector(state) : pathGet(state, key);
            if (v !== s._last) { s._last = v; s.fn(v, state); }
          } catch (e) { /* 单个订阅者失败不影响其它 */ }
        }
      } finally { emitDepth--; }
    }
  }

  /** 浅合并顶层字段并通知匹配的订阅者 */
  function setState(patch) {
    if (!patch || typeof patch !== 'object') return state;
    let changed = false;
    for (const k of Object.keys(patch)) {
      if (state[k] === patch[k]) continue;
      state[k] = patch[k];
      changed = true;
    }
    if (changed) emit(null);
    return state;
  }

  // ---------- 全量快照（welcome / save_broadcast） ----------
  function applyWelcome(msg) {
    if (!msg || typeof msg !== 'object') return;
    const snap = state.serverSnapshot || {};
    if (Array.isArray(msg.players)) snap.players = msg.players.map(p => ({
      uid: p.uid, nick: p.nick, scene: p.scene, x: p.x, y: p.y,
    }));
    if (msg.capabilities && typeof msg.capabilities === 'object') {
      const caps = msg.capabilities;
      const nextAct = caps.playerAct === true;
      const nextActions = Array.isArray(caps.actions) ? caps.actions.slice() : [];
      const changed = state.playerAct !== nextAct || String(state.actions.join(',')) !== String(nextActions.join(','));
      state.playerAct = nextAct;
      state.actions = nextActions;
      if (changed) emit(null);
    }
    state.serverSnapshot = snap;
    return state;
  }

  /** save_broadcast 的 kv 镜像：合并进快照；从 knapData 派生金币（HUD 唯一来源） */
  function applySaveBroadcast(kv) {
    if (!Array.isArray(kv) || !kv.length) return false;
    const snap = state.serverSnapshot || {};
    let touched = false;
    for (const [sk, v] of kv) {
      if (!sk) continue;
      snap[sk] = v == null ? '' : String(v);
      touched = true;
      if (/\bknapData($|_)/.test(String(sk)) && v) {
        const coins = deriveCoins(v);
        if (coins != null && coins !== state.coins) { state.coins = coins; emit(null); }
      }
    }
    if (touched) { state.serverSnapshot = snap; emit(null); }
    return touched;
  }

  function deriveCoins(raw) {
    try {
      const kn = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const p = (kn && kn.props || []).find(x => x && Number(x.id) === 1);
      return p && Number.isFinite(Number(p.num)) ? Math.round(Number(p.num)) : null;
    } catch (e) { return null; }
  }

  /** 本地 knapData 初始镜像（登录前 HUD 也能显示上次的金币） */
  function initCoinsFromLocal() {
    try {
      const raw = localStorage.getItem('knapData_100001');
      if (!raw) return;
      const coins = deriveCoins(raw);
      if (coins != null && coins !== state.coins) { state.coins = coins; emit(null); }
    } catch (e) { /* 隐私模式等 */ }
  }

  // ---------- player_delta（按 rev 去重） ----------
  /** 返回 true=已应用；rev 缺失或 <= 当前 rev 一律丢弃（乱序/重复广播） */
  function applyPlayerDelta(msg) {
    if (!msg || typeof msg !== 'object') return false;
    const rev = Number(msg.rev);
    if (!Number.isFinite(rev) || rev <= state.rev) return false;
    state.rev = rev;
    if (msg.coins != null) {
      const c = Number(msg.coins);
      if (Number.isFinite(c) && c !== state.coins) { state.coins = Math.round(c); }
    }
    if (msg.items != null) state.items = msg.items;
    if (msg.plots != null) state.plots = msg.plots;
    if (msg.tasks != null) state.tasks = msg.tasks;
    if (msg.agentPresence && typeof msg.agentPresence === 'object') {
      const next = { online: !!msg.agentPresence.online, nick: msg.agentPresence.nick != null ? String(msg.agentPresence.nick) : null };
      const cur = state.agentPresence || { online: false, nick: null };
      if (cur.online !== next.online || cur.nick !== next.nick) state.agentPresence = next;
    }
    emit(null);
    return true;
  }

  // ---------- 杂项写入 ----------
  function setAgentPresence(online, nick) {
    const next = { online: !!online, nick: nick != null ? String(nick) : (state.agentPresence && state.agentPresence.nick) || null };
    if (state.agentPresence.online === next.online && state.agentPresence.nick === next.nick) return;
    state.agentPresence = next;
    emit(null);
  }
  function setToday(today) {
    if (!today) return;
    if (state.today && state.today.day === today.day && state.today.season === today.season &&
      state.today.weather === today.weather && state.today.festival === (today.festival || '')) return;
    state.today = today;
    emit(null);
  }
  function setPhase(phase) {
    if (state.phase === phase) return;
    state.phase = phase;
    emit(null);
  }
  function setLoadStep(step) { state.loadStep = step || ''; }

  // ---------- pending（requestId 三态） ----------
  function beginAct(requestId, action, extra) {
    if (!requestId) return;
    state.pending.set(requestId, { action: String(action || ''), extra: extra || {}, at: Date.now() });
  }
  /** 回执到达（成功/失败都算）即清除；返回该 pending 记录（没有则 null） */
  function endAct(requestId) {
    if (!requestId) return null;
    const rec = state.pending.get(requestId) || null;
    state.pending.delete(requestId);
    return rec;
  }
  /** 旧服务端不带 requestId 时的兜底：按 action 清最早一条 */
  function endActByAction(action) {
    const key = String(action || '');
    for (const [rid, rec] of state.pending) {
      if (rec.action === key) { state.pending.delete(rid); return rec; }
    }
    return null;
  }
  function pendingCount() { return state.pending.size; }

  // ---------- 对外 ----------
  const STORE = {
    getState,
    setState,
    subscribe(selector, fn) {
      if (typeof selector !== 'function' && typeof selector !== 'string') return function () {};
      if (typeof fn !== 'function') return function () {};
      const s = { selector, fn, _last: undefined };
      subs.add(s);
      try { fn(typeof selector === 'function' ? selector(state) : pathGet(state, selector), state); } catch (e) {}
      return function unsubscribe() { subs.delete(s); };
    },
    applyWelcome,
    applySaveBroadcast,
    initCoinsFromLocal,
    applyPlayerDelta,
    setAgentPresence,
    setToday,
    setPhase,
    setLoadStep,
    beginAct,
    endAct,
    endActByAction,
    pendingCount,
    /** 调试/测试用：重置到登录前状态（不删订阅） */
    _resetForTest() {
      state.phase = 'login'; state.loadStep = ''; state.rev = 0; state.serverSnapshot = null;
      state.coins = null; state.items = null; state.plots = null; state.tasks = null;
      state.today = null; state.agentPresence = { online: false, nick: null };
      state.playerAct = false; state.actions = []; state.pending = new Map();
      emit(null);
    },
  };
  function getState() { return state; }

  // 启动即镜像本地金币（登录页/HUD 首帧都有数，不再靠 30s 轮询第二事实源）
  try { initCoinsFromLocal(); } catch (e) {}

  window.__AF_STATE__ = STORE;
})();
