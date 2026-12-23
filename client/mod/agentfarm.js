// ============================================================
// AgentFarm2 注入层 v0.1 —— 原版外壳联机
// 原理：原版所有存档读写都走 localStorage（StorageUtil 已确认），
//       本脚本在游戏 boot 前包装 localStorage，把存档层换成网络层：
//       - 启动时同步拉取服务器权威存档 → 写入 localStorage（原版无感继续游戏）
//       - setItem 时本地写入 + 防抖推送到服务器（服务器按桶合并：世界共享/玩家私有）
//       - key 翻译：客户端固定用原版自己的后缀（如 _100001），
//         服务器侧用本玩家唯一 uid 后缀（如 _u1234）隔离玩家私有数据
//       - 聊天：轻量 HTML overlay
// ============================================================
(function () {
  if (window.__AF_MOD__) return;
  window.__AF_MOD__ = true;

  /* P0-3：单一状态源（af-state.js 先于本文件加载；缺失时全部走降级分支，不炸主流程） */
  const AFSTATE = window.__AF_STATE__ || null;

  /* P0-4：登录态与游戏态分离 —— 世界未就绪前隐藏全部游戏 HUD/右侧入口
     （登录页只留登录/注册/邀请；afEnterWorldUI 就绪后摘掉 af-preworld） */
  try {
    const pc = document.createElement('style');
    pc.id = 'af-preworld-css';
    pc.textContent = 'body.af-preworld #af-ui-root,body.af-preworld #af-extra-root,body.af-preworld #af-wxdm-btn,body.af-preworld #af-wxdm-panel,' +
      'body.af-preworld #af-delegate-btn,body.af-preworld #af-claim-btn,body.af-preworld #af-report-btn,body.af-preworld #af-help-btn,body.af-preworld #af-settings-btn,' +
      'body.af-preworld #af-village-today,body.af-preworld #af-npc-ticker,body.af-preworld #af-acct-stack,' +
      'body.af-preworld #af-bigmap-btn,body.af-preworld #af-relay-btn,body.af-preworld #af-poi-btn,' +
      'body.af-preworld #af-more-btn,body.af-preworld #af-village-journal{display:none !important;}' +
      'body.af-preworld.af-loading #af-extra-root{display:block !important;}';
    (document.head || document.documentElement).appendChild(pc);
    (document.body || document.documentElement).classList.add('af-preworld');
  } catch (e) {}

// 统一点击绑定入口（R4.4）：一律走 AFUI.on 拿三态 + 结果反馈。
// AFUI 缺失时只告警一次，不再偷偷回退原生 addEventListener —— 回退会让面板按钮绕过三态覆盖，规则形同虚设。
let __afOnWarned = false;
function aOn(el, fn, opts) {
  if (!el) return null;
  const U = window.AFUNI;
  if (U && typeof U.on === 'function') { U.on(el, fn, opts || { cls: false }); return el; }
  if (!__afOnWarned) { __afOnWarned = true; console.warn('[af] AFUI 未加载，面板点击绑定失效'); }
  return el;
}

function cssColor(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name);
    if (v && v.trim() !== '' && v.trim() !== 'none') return v.trim();
  } catch (e) {}
  return fallback;
}

// 统一 HTML 转义，所有向 innerHTML 写入的用户/服务端可控数据必须先 esc
function escHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  const HOST = location.hostname || '127.0.0.1';
  // 朋友打开 https://你的域名 进游戏，无感连房主服。本地开发/内网才需手动改地址。
  // 静态资源可来自任意来源（本地启动器/房主/CDN），API+WS 连这里填的房间服务器。
  let SERVER = window.__AF_SERVER__ || (typeof localStorage !== 'undefined' && localStorage.getItem('af_server'))
    || ((location.protocol === 'https:' ? 'https://' : 'http://') + (location.hostname || '127.0.0.1') + (location.port ? ':' + location.port : ''));
  SERVER = SERVER.replace(/\/+$/, '');
  const WS_URL = window.__AF_WS__ || (SERVER.replace(/^http/, 'ws') + '/ws');
  const CLIENT_SUFFIX = '100001'; // 原版浏览器 fallback 使用的 key 后缀（uid 10000 + "1"）

  /* af-trade: 端点基址统一 ----------------------------------------------------
   * 部署形态（见上两行注释）：静态资源可来自本地启动器/房主/CDN，API+WS 只认房间服务器。
   * 覆盖层此前散落相对路径（fetch('/af/market/…')），一旦静态资源不在 af_server 上就必然
   * 404/401 —— 且失败分支只写「加载失败」，玩家无从判断。此处收敛唯一基址 API_BASE：
   * SERVER 会在「加入房间/手动连接」时被改写，故用 getter 跟随，不缓存快照。 */
  const API_BASE = { get url() { return SERVER; } };
  function afApiBase() { return API_BASE.url; }
  function afApi(path) { return afApiBase() + path; }

  /* 所有新增面板统一挂到一个容器下：常驻根节点只 +1（R10.1 预算门只数 body 直接子元素）。
     容器本身不带 transform/filter/contain，子元素 position:fixed 仍相对视口定位。 */
  function afExtraRoot() {
    let r = document.getElementById('af-extra-root');
    if (!r) {
      r = document.createElement('div');
      r.id = 'af-extra-root';
      document.body.appendChild(r);
    }
    return r;
  }

  /* af-trade: 带超时的 JSON 请求。全仓 42 处 fetch 无一处 AbortController —— 服务端挂起时
   * 面板会永久停在「加载中…」。这里给 8s 上限，并把 404/401 与网络失败分开返回，
   * 让调用方能说「此功能需要更新的服务端」而不是一句「加载失败」。 */
  async function afFetchJson(path, opts) {
    const o = opts || {};
    const ms = o.timeoutMs || 8000;
    let ctl = null, timer = null;
    try {
      if (typeof AbortController === 'function') { ctl = new AbortController(); timer = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, ms); }
      const tk = LS.getItem('af_token') || '';
      const url = afApi(path) + (path.indexOf('?') < 0 ? '?' : '&') + 'token=' + encodeURIComponent(tk);
      const init = { method: o.method || 'GET', signal: ctl ? ctl.signal : undefined };
      if (o.body) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(Object.assign({ token: tk }, o.body)); }
      const r = await fetch(url, init);
      const status = r.status;
      let j = null;
      try { j = await r.json(); } catch (e) { j = null; }
      return { status, ok: !!(j && j.ok), json: j, offline: false, notFound: status === 404, auth: status === 401 || status === 403 };
    } catch (e) {
      const aborted = !!(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || ''))));
      return { status: 0, ok: false, json: null, offline: true, notFound: false, auth: false, aborted, msg: aborted ? '请求超时' : '网络不可达' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /** af-trade: 优雅降级文案（404/401 与断网分别说清，禁止永久「加载中…」） */
  function afDegradeText(r) {
    if (!r) return '读取失败（无响应）';
    if (r.aborted) return '请求超时（服务端无响应），请稍后重试';
    if (r.offline) return '连不上房间服务器（网络中断），请检查网络后重试';
    if (r.auth) return '登录凭证已失效，请重新登录';
    if (r.notFound) return '此功能需要更新的服务端（当前服务端没有这个接口）';
    return (r.json && r.json.msg) ? String(r.json.msg) : ('读取失败（HTTP ' + r.status + '）');
  }

  /* af-trade: 物品权威表（GET /af/items，contract 1）----------------------------
   * 硬编码 id→名称映射表已删除：value=36 曾标「小麦」实为小麦种子、28 标「猪肉」实为小麦、
   * 19 标「鱼肉」实为杂鱼 —— 玩家看到的是别的物品的价格。名称一律走 nameOf(id)。 */
  const afItems = { list: [], byId: new Map(), err: '', loadedAt: 0, loading: null };
  function afItemsReady() { return afItems.byId.size > 0; }
  function afLoadItems(force) {
    if (afItems.loading) return afItems.loading;
    if (!force && afItems.byId.size && Date.now() - afItems.loadedAt < 300000) return Promise.resolve(afItems.list);
    afItems.loading = afFetchJson('/af/items').then(r => {
      afItems.loading = null;
      if (!r.ok || !r.json || !Array.isArray(r.json.items)) { afItems.err = afDegradeText(r); return afItems.list; }
      afItems.err = '';
      afItems.list = r.json.items.map(it => ({
        id: Number(it.id), name: String(it.name || ('物品#' + it.id)),
        type: Number(it.type || 0), quality: Number(it.quality || 0),
        sellPrice: Number(it.sellPrice != null ? it.sellPrice : (it.sell_price || 0)),
        icon: String(it.icon || ''),
      }));
      afItems.byId = new Map(afItems.list.map(it => [it.id, it]));
      afItems.loadedAt = Date.now();
      return afItems.list;
    });
    return afItems.loading;
  }
  /** 物品 id → 名称（唯一出口）。表未就绪/未知 id 时退回「#id」，绝不猜名字。 */
  function nameOf(id) {
    const n = Number(id);
    const it = afItems.byId.get(n);
    if (it) return it.name;
    if (!afItemsReady()) { afLoadItems(); return '物品#' + (Number.isFinite(n) ? n : id); }
    return '物品#' + (Number.isFinite(n) ? n : id);
  }
  function afItemOf(id) { return afItems.byId.get(Number(id)) || null; }
  /** 本地背包持有量（knapData 镜像；服务端权威但本人客户端读本地缓存，见 HUD 金币同理） */
  function afHold(id) {
    try {
      const raw = LS.getItem('knapData_100001');
      if (!raw) return null;
      const kn = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const p = (kn && kn.props || []).find(x => x && Number(x.id) === Number(id));
      return p && Number.isFinite(Number(p.num)) ? Number(p.num) : 0;
    } catch (e) { return null; }
  }
  /** af-trade: 成交对手 uid → 昵称。'mm'→做市商、'npc:x'→NPC 名（/af/npc-schedule 缓存）、
   *  在线玩家→昵称、解析不到→uid 前 6 位。 */
  const afNpcNames = new Map();
  let afNpcNamesAt = 0, afNpcNamesLoading = false;
  function afLoadNpcNames() {
    if (afNpcNamesLoading || Date.now() - afNpcNamesAt < 600000) return;
    afNpcNamesLoading = true;
    afFetchJson('/af/npc-schedule').then(r => {
      afNpcNamesLoading = false;
      if (!r.ok || !r.json || !Array.isArray(r.json.npcs)) return;
      for (const n of r.json.npcs) if (n && n.id != null) afNpcNames.set(String(n.id), String(n.name || ('NPC' + n.id)));
      afNpcNamesAt = Date.now();
    });
  }
  function afNickOf(owner) {
    const s = String(owner == null ? '' : owner);
    if (!s) return '—';
    if (s === 'mm') return '做市商';
    if (s === uid) return '我';
    if (s.indexOf('npc:') === 0) {
      afLoadNpcNames();
      const nm = afNpcNames.get(s.slice(4));
      return nm ? (nm + '（NPC）') : ('NPC#' + s.slice(4));
    }
    const list = (window._afState && window._afState.players) || [];
    const p = list.find(x => String(x.uid) === s);
    if (p && p.nick) return String(p.nick);
    return s.slice(0, 6);
  }
  /** af-trade: act 统一出口 —— 未连接时明确回绝，不伪造成功 */
  // 现实约束（实测 2026-12-16）：玩家通道 /ws 的协议白名单（server/src/gateway/protocol.ts GameMsg）
  // 里没有 act —— act 只在 Agent 通道 /agent 上被处理。玩家 socket 发 act 会被回
  // {t:'error', code:'bad_msg'}。这里记录发送时刻，收到 bad_msg 时把「为什么没生效」说清楚，
  // 而不是让按钮点下去像什么都没发生（旧 UI 的「假成功」就是这么来的）。
  let afActSentAt = 0, afActBlocked = false, afActGapToldAt = 0;
  /* P0-2a 能力协商状态：welcome.capabilities.playerAct（缺失=false 保守置灰） */
  let afPlayerAct = false;
  /* P0-2a：能力协商到达后统一应用 —— 市场按钮置灰/恢复 + 市场警告条口径 + 农田面板重渲染 */
  function afApplyCaps(playerAct) {
    try {
      const place = document.getElementById('af-market-place');
      if (place) {
        place.classList.toggle('af-off', !playerAct);
        place.title = playerAct ? '' : '当前需由 Agent 代做（点击即委托）';
      }
      document.querySelectorAll('#af-market-bd [data-cancel]').forEach(b => {
        b.classList.toggle('af-off', !playerAct);
        b.title = playerAct ? '' : '当前需由 Agent 代做（点击即委托）';
      });
      const warn = document.getElementById('af-market-warn');
      if (warn) {
        warn.style.display = playerAct ? 'none' : 'block';
        if (!playerAct) warn.textContent = '农事和交易由你的 Agent 代做：挂单/撤单点这里即转委托（按钮已置灰）。';
      }
      if (typeof window.__AF_FARM_REFRESH__ === 'function') window.__AF_FARM_REFRESH__();
    } catch (e) { console.warn('[AF] 能力协商应用失败：', e && e.message); }
  }
  window.__AF_CAPS__ = afApplyCaps;

  /* P0-2a 玩家→Agent 委托出口：复用已验证的 {t:'agent_msg',text} 收件箱通道（L4173 同款），
     不再白发必被协议白名单拒绝的 t:'act'。文案只说结果 + 唯一下一步。 */
  function afDelegateAsk(text) {
    if (!connected || !ws || ws.readyState !== 1) { toast('还没连上服务器，委托没发出去', 'err'); return false; }
    try {
      ws.send(JSON.stringify({ t: 'agent_msg', text: String(text) }));
      toast('已把这件事交给你的 Agent，去聊天里等回话', 'ok');
      return true;
    } catch (e) { toast('委托没发出去：' + ((e && e.message) || e), 'err'); return false; }
  }
  function afActGapHint() {
    if (Date.now() - afActGapToldAt < 15000) return;
    afActGapToldAt = Date.now();
    const msg = '农事和交易现在由你的 Agent 代做：点对应按钮就会把委托发给 Agent（按钮已置灰）。';
    toast(msg, 'info');
    if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', 'ℹ️ ' + msg);
  }
  /* P0-2a：playerAct=false 时不再发送 t:'act'（服务端协议白名单必拒），
     转成一句人话委托投进 Agent 收件箱。返回 false 表示「没直发」。 */
  /* P0-3：playerAct=true 时点击进 pending 禁用态，只认 requestId 回执更新（成功刷新/失败回滚+人话原因）。
     playerAct=false 分支保留：委托 Agent（上一轮成果，不回退）。 */
  let afActSeq = 0;
  function afSendAct(action, extra) {
    if (!afPlayerAct) {
      const px = extra && (extra.x != null) ? ('（位置 ' + Math.round(extra.x) + ',' + Math.round(extra.y || 0) + '）') : '';
      const item = extra && extra.itemId != null ? ('物品 ' + extra.itemId) : '';
      const qty = extra && extra.qty != null ? (' ×' + extra.qty) : '';
      const trade = action === 'trade' && extra && extra.op
        ? ({ place: '挂单', cancel: '撤单' }[extra.op] || extra.op) : null;
      const verb = { till: '犁地', water: '浇水', harvest: '收获', plant: '播种',
        place: '安装洒水器', buy: '购买', recycle: '回炉', trade: trade || '交易' }[action] || action;
      const detail = trade ? ('：' + ({ buy: '买入', sell: '卖出' }[extra.side] || '') +
        (item ? ' ' + item : '') + (extra.price != null ? ' 单价 ' + extra.price : '') +
        (extra.qty != null ? ' 数量 ' + extra.qty : '')) : (item ? ' ' + item + qty : '');
      afDelegateAsk('（玩家委托）请帮我' + (trade ? '在市场上' : '把这块地') + verb + detail + px + '。');
      return false;
    }
    if (!connected || !ws || ws.readyState !== 1) { toast('还没连上服务器，' + action + '没发出去', 'err'); return false; }
    // requestId：客户端自增，回执只认它更新 pending（乱序/重复回执不会误开别的按钮）
    const requestId = 'afact' + (++afActSeq) + '_' + Date.now();
    try {
      ws.send(JSON.stringify(Object.assign({ t: 'act', action: action, requestId: requestId }, extra || {})));
      if (AFSTATE) { try { AFSTATE.beginAct(requestId, action, extra || {}); } catch (e) {} }
      afActSentAt = Date.now();
      return requestId;
    } catch (e) { toast('发送失败：' + ((e && e.message) || e), 'err'); return false; }
  }
  /** pending 三态：点击后禁用按钮并打 requestId 标记，回执到达由 afResolvePending 恢复 */
  function afSetPending(el, requestId) {
    if (!el || !requestId) return;
    try {
      el.disabled = true;
      el.classList.add('af-pending');
      el.setAttribute('data-af-rid', String(requestId));
      el.__afRid = requestId;
    } catch (e) {}
  }
  function afResolvePending(requestId) {
    if (!requestId) return;
    if (AFSTATE) { try { AFSTATE.endAct(requestId); } catch (e) {} }
    try {
      document.querySelectorAll('[data-af-rid]').forEach(el => {
        if (el.getAttribute('data-af-rid') === String(requestId)) {
          el.disabled = false;
          el.classList.remove('af-pending');
          el.removeAttribute('data-af-rid');
        }
      });
    } catch (e) {}
  }
  /** af-trade: 当前站立格（像素 → 格）；取不到时退回最近一次服务端权威坐标 */
  function afMyCell() {
    let p = null;
    try { p = readPlayerPos(); } catch (e) {}
    if (!p || !Number.isFinite(p.x)) p = lastServerPos;
    if (!p || !Number.isFinite(p.x)) return null;
    return { gx: Math.floor(Number(p.x) / 100), gy: Math.floor(Number(p.y) / 100), x: Number(p.x), y: Number(p.y), scene: p.scene };
  }
  /** af-trade: 单元格中心像素坐标（服务端 act 的 x/y 口径） */
  function afCellPx(gx, gy) { return { x: Math.round(gx) * 100 + 50, y: Math.round(gy) * 100 + 50 }; }

  /* af-trade: 独立样式注入（不并入任何既有 CSS 模板字符串，避免与并行改动互相覆盖） */
  function afTradeCss() {
    if (document.getElementById('af-trade-css')) return;
    const css = document.createElement('style');
    css.id = 'af-trade-css';
    css.textContent = `
      /* af-trade: 交易/农田面板通用件 */
      .af-trade-dim { color: var(--af-c-text-dim); }
      .af-trade-row { display: flex; align-items: center; gap: 6px; margin: 6px 0; flex-wrap: wrap; }
      .af-trade-input { width: 64px; padding: 3px 6px; background: var(--af-c-glass-panel); color: var(--af-c-text);
        border: 1px solid var(--af-c-edge); border-radius:var(--af-r-2); font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); }
      .af-trade-input:focus { outline: 1px solid var(--af-c-gold); }
      .af-trade-btn { cursor: pointer; padding: 3px 10px; border: 1px solid var(--af-c-moss); border-radius:var(--af-r-2);
        background: var(--af-c-glass-panel); color: var(--af-c-text); font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); transition:filter var(--af-d-instant) ease; }
      .af-trade-btn:hover { filter: brightness(1.15); }
      .af-trade-btn[disabled], .af-trade-btn.af-off { opacity: .45; cursor: not-allowed; }
      /* P0-3：pending 三态 —— 等回执期间禁用（只认 requestId 回执更新） */
      .af-trade-btn.af-pending { opacity: .45; cursor: progress; }
      .af-trade-btn.pri { border-color: var(--af-c-gold); color: var(--af-c-gold); }
      .af-trade-btn.on { background: var(--af-c-moss); color: var(--af-c-light); border-color: var(--af-c-moss); }
      .af-trade-seg { display: inline-flex; gap: 0; }
      .af-trade-seg .af-trade-btn { border-radius: 0; }
      .af-trade-seg .af-trade-btn { border-radius:var(--af-r-2); }
      .af-trade-card { border: 1px solid var(--af-c-edge); border-radius:var(--af-r-2); padding: 6px 8px; margin: 6px 0;
        background: var(--af-c-black-35); }
      .af-trade-hd { font-size:var(--af-font-size-tiny); color: var(--af-c-gold); letter-spacing: .5px; margin: 10px 0 4px; }
      .af-trade-fee { font-size:var(--af-font-size-micro); color: var(--af-c-text-dim); border-left: 2px solid var(--af-c-gold);
        padding-left: 6px; margin: 6px 0; line-height: 1.55; }
      .af-trade-badge { display: inline-block; min-width: 16px; padding: 0 5px; margin-left: 3px; border-radius:var(--af-r-4);
        background: var(--af-c-danger); color: var(--af-c-bg); font-size:var(--af-font-size-micro); text-align: center; }
      .af-trade-chart-hd { font-size:var(--af-font-size-micro); color: var(--af-c-text-dim); display: flex; gap: 6px; align-items: baseline; }
      .af-trade-list { max-height: 150px; overflow-y: auto; scrollbar-width: thin; font-size:var(--af-font-size-tiny); }
      .af-trade-line { display: flex; align-items: center; gap: 6px; padding: 2px 0; }
      .af-trade-line .nm { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .af-trade-ok { color: var(--af-c-success); }
      .af-trade-err { color: var(--af-c-danger); }
      .af-trade-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px; width: 116px; }
      .af-trade-grid .af-trade-btn { padding: 3px 0; text-align: center; font-size:var(--af-font-size-xs); letter-spacing: -1px; }
      .af-trade-grid .me { border-color: var(--af-c-gold); color: var(--af-c-gold); }
    `;
    document.head.appendChild(css);
  }

  // ---------- 账号登录（一个账号 = 一个角色/存档，无 token 则先登录） ----------
  const LS = window.localStorage;
  // 本地存储占用估算（配额提示用）：逐 key 累加 value 长度，失败返回 0
  LS.usedBytes = function () {
    try { let n = 0; for (let i = 0; i < LS.length; i++) { const k = LS.key(i); n += (k ? k.length : 0) + (LS.getItem(k) || '').length; } return n; }
    catch (e) { return 0; }
  };
  let uid = LS.getItem('af_uid') || '';
  let nick = LS.getItem('af_nick') || '';
  let token = LS.getItem('af_token') || '';
  let bootReady = false; // 登录成功且存档就绪后置 true

  // 同步拉取权威存档（登录后调用；boot 前必须完成）
  // 返回值语义（2026-10-03 修正）：
  //   { ok:true }                    存档已就绪
  //   { ok:false, reason:'auth' }    token 无效 —— 调用方应清凭证并提示重新登录
  //   { ok:false, reason:'quota' }   浏览器本地存储写不下 —— **必须保留凭证**，只提示重试/清理
  //   { ok:false, reason:'network' } 拉档失败（网络/服务异常）—— 同样保留凭证
  // 事故背景：主档 villagedb_10000 单键可达数 MB，QuotaExceeded 会抛出到外层 catch，
  // 旧实现一律 return false，tryAutoLogin 随即清掉 af_token 并弹「登录已过期」——
  // 玩家明明是存储满，却被告知登录过期，越点越进不去。
  function loadWorldFromServer() {
    let xhr;
    try {
      xhr = new XMLHttpRequest();
      xhr.open('GET', SERVER + '/af/save?uid=' + encodeURIComponent(uid) + '&token=' + encodeURIComponent(token), false);
      xhr.send();
    } catch (e) {
      console.warn('[AF] 存档拉取异常:', e);
      return { ok: false, reason: 'network', msg: '连接服务器失败：' + (e && e.message || e) };
    }
    if (xhr.status === 401 || xhr.status === 403) return { ok: false, reason: 'auth' };
    if (xhr.status !== 200) return { ok: false, reason: 'network', msg: '拉取存档失败（HTTP ' + xhr.status + '）' };

    let data;
    try { data = JSON.parse(xhr.responseText); }
    catch (e) { return { ok: false, reason: 'network', msg: '存档解析失败' }; }

    // 宅基地表（服务器下发）：新房子碰撞注入用
    if (data._af && data._af.spawns) window.__AF_SPAWNS__ = data._af.spawns;
    const datas = [];
    try {
      for (const d of (data.datas || [])) {
        const sk = serverKey(d.key);
        const ck = clientKey(d.key);
        const v = typeof d.val === 'string' ? d.val : JSON.stringify(d.val);
        serverCache.set(sk, v);
        datas.push({ key: ck, val: d.val }); // 翻译成客户端 key
      }
      // 关键：原版 Web 模式读档只认 localStorage['villagedb_10000'] 单 key（WebApi.loadStorageData）
      // 浏览器模式 uid 固定 1e4 -> storageFileName='villagedb_10000'
      let bytes = 0;
      try { bytes = LS.usedBytes ? LS.usedBytes() : 0; } catch (e) { /* ignore */ }
      LS.setItem('villagedb_10000', JSON.stringify({ version: 4, datas }));
      try {
        for (const d of (data.datas || [])) {
          const ck = clientKey(d.key);
          LS.setItem(ck, typeof d.val === 'string' ? d.val : JSON.stringify(d.val));
        }
      } catch (e) {
        console.warn('[AF] 存档镜像部分跳过（存储配额）:', e.name);
      }
    } catch (e) {
      // 主档写不下：明确告诉玩家是存储问题，别再伪装成登录过期
      const quota = e && (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 1014);
      console.warn('[AF] 存档写入失败:', e && e.name, e && e.message, 'bytes≈', bytes);
      return {
        ok: false,
        reason: quota ? 'quota' : 'network',
        msg: quota
          ? '浏览器本地存储空间不足（这个房间的存档约需 ' + (bytes ? Math.round(bytes / 1024 / 1024) + 'MB' : '数 MB') + '）。请在登录页点「清除本地凭证」后重试，或换一个浏览器/隐身窗口。'
          : '存档写入失败：' + (e && e.message || e),
      };
    }
    syncReady = true;
    console.log('[AF] 权威存档已同步:', datas.length, '条');
    return { ok: true };
  }

  // 登录成功后：记录身份 → 切换存档位（如有）→ 拉存档 → 放行 boot
  function onLoginOk(res) {
    uid = res.uid; nick = res.nick || res.uid;
    token = res.token;
    LS.setItem('af_uid', uid);
    LS.setItem('af_nick', nick);
    LS.setItem('af_token', token);
    // 房主选了存档位 → 调 switch-slot API 切换服务器存档
    const selSlot = LS.getItem('af_selected_slot');
    if (selSlot) {
      LS.removeItem('af_selected_slot'); // 用一次就清
      fetch(SERVER + '/af/switch-slot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, slot: Number(selSlot) })
      }).then(() => startGame()).catch(() => startGame());
    } else {
      startGame();
    }
    function startGame() {
      // P0-4：分阶段 loading —— 登录成功 → 正在读取存档 → 正在唤醒村庄 → 进入家门口
      afLoadOverlay('正在读取存档…');
      const r = loadWorldFromServer();
      if (!r.ok) {
        if (r.reason === 'auth') {
          LS.removeItem('af_token'); LS.removeItem('af_uid'); LS.removeItem('af_nick'); token = '';
          showLoginUI('登录已过期，请重新登录');
        } else {
          afLoadFail((r.msg || '服务器连接失败，请重试') + '（凭证已保留，可直接重试）', startGame);
        }
        return;
      }
      const loginEl = document.getElementById('af-login');
      if (loginEl) loginEl.remove();
      bootReady = true;
      if (window.__AF_ORIG_BOOT__) window.__AF_ORIG_BOOT__();  // 原版 boot（Cocos 资源加载由原版进度条承担）
      startNetwork();
      // 登录成功后立即预热小地图数据，首次打开时直接同步贴图零闪现
      if (token) prewarmVillageMap();
      toast('已进入游戏 · ' + nick, 'ok');
    }
  }

  // 登录界面（联机大厅：选模式 → 选存档/输地址 → 账号登录）
  function showLoginUI(msg) {
    if (document.getElementById('af-login')) return;
    const css = document.createElement('style');
    css.textContent = `
      #af-login { position: fixed; inset: 0; z-index:var(--af-z-login); display: flex; align-items: center; justify-content: center;
        background: var(--af-c-glass-bg-deep); font: 14px "Microsoft YaHei", sans-serif; }
      #af-login .box { width: 460px; max-width: 92vw; box-sizing: border-box; background: var(--af-c-panel-deep); border: 1px solid var(--af-c-panel);
        border-radius:var(--af-r-6); padding: 26px 26px; box-shadow: 0 12px 44px var(--af-c-black-60); }
      #af-login h2 { margin: 0 0 4px; color: var(--af-c-gold); font-size:var(--af-font-size-xl); letter-spacing: 1px; }
      #af-login p.sub, #af-login .sub { color: var(--af-c-text-dim); margin: 0 0 22px; font-size:var(--af-font-size-xs); line-height: 1.7; }
      #af-login .back { cursor: pointer; color: var(--af-c-text-dim); font-size:var(--af-font-size-xs); margin: 0 0 14px; display: inline-block; }
      #af-login .back:hover { color: var(--af-c-gold); }
      #af-login input { display: block; width: 100%; box-sizing: border-box; margin-bottom: 10px; padding: 8px 10px;
        background: var(--af-c-bg); color: var(--af-c-light-soft); border: 1px solid var(--af-c-panel); border-radius:var(--af-r-3); outline: none; font-size:var(--af-font-size-sm); }
      #af-login .btn { width: 100%; padding: 12px; border: 0; border-radius:var(--af-r-4); font-size:var(--af-font-size-sm); cursor: pointer;
        margin-bottom: 12px; box-sizing: border-box; }
      #af-login .btn:active { transform: translateY(1px); }
      #af-login .btn-host { background: linear-gradient(180deg,var(--af-c-amber),var(--af-c-amber)); color: var(--af-c-bg); font-weight: bold;
        font-size:var(--af-font-size-lg); padding: 16px; }
      #af-login .btn-host:hover { background: linear-gradient(180deg,var(--af-c-amber),var(--af-c-amber)); }
      #af-login .btn-join { background: var(--af-c-panel); color: var(--af-c-paper-hud); font-size:var(--af-font-size-lg); padding: 16px; }
      #af-login .btn-join:hover { background: var(--af-c-edge); }
      #af-login .btn-primary { background: var(--af-c-amber); color: var(--af-c-bg); font-weight: bold; }
      #af-login .btn-primary:hover { background: var(--af-c-amber); }
      #af-login .btn-ghost { background: transparent; color: var(--af-c-text-dim); border: 1px solid var(--af-c-panel); font-size:var(--af-font-size-sm); }
      #af-login .err { color: var(--af-c-danger); font-size:var(--af-font-size-xs); min-height: 16px; margin: 0 0 8px; }
      #af-login .foot-hint { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); margin-top: 4px; text-align: center; }
      #af-login .misc { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); margin-top: 14px; text-align: center; line-height: 1.7; }
      #af-login .saves { display: flex; flex-direction: column; gap: 10px; }
      #af-login .save { background: var(--af-c-bg); border: 1px solid var(--af-c-panel); border-radius:var(--af-r-4); padding: 12px 14px;
        cursor: pointer; text-align: left; }
      #af-login .save:hover { border-color: var(--af-c-gold); background: var(--af-c-panel-deep); }
      #af-login .save .sn { color: var(--af-c-gold); font-size:var(--af-font-size-sm); font-weight: bold; margin-bottom: 4px; }
      #af-login .save .sm { color: var(--af-c-text-dim); font-size:var(--af-font-size-xs); }
      #af-login .save .cur { color: var(--af-c-amber); font-size:var(--af-font-size-tiny); margin-left: 6px; }
      #af-login .save.empty { opacity: .55; cursor: default; }
      #af-login .warn { color: var(--af-c-gold); font-size:var(--af-font-size-xs); margin: 0 0 8px; }
      /* —— 浮动按钮统一 hover 效果 —— */
      #af-market-btn:hover, #af-roster-btn:hover, #af-notice-btn:hover, #af-craft-btn:hover, #af-npc-btn:hover,
      #af-poi-btn:hover, #af-bigmap-btn:hover, #af-relay-btn:hover {
        background: var(--af-c-glass-solid);
        border-color: var(--af-c-gold);
        box-shadow: 0 4px 12px var(--af-c-black-50);
        transform: translateY(-1px);
      }
      /* —— 面板淡入动画 —— */
      @keyframes afFadeIn { from { opacity: 0; transform: translate(-50%, -48%) scale(0.98); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
      #af-market-panel, #af-roster-panel, #af-notice-panel, #af-craft-panel, #af-npc-panel,
      #af-poi-panel, #af-bigmap-panel, #af-relay-panel {
        animation: afFadeIn 0.18s ease-out;
      }
    `;
    document.head.appendChild(css);

    const d = document.createElement('div'); d.id = 'af-login';
    document.body.appendChild(d);

    function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
    function fmtTime(ts) {
      try {
        const t = new Date(Number(ts));
        const p = (n) => String(n).padStart(2, '0');
        return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + p(t.getHours()) + ':' + p(t.getMinutes());
      } catch (e) { return ''; }
    }
    // 动态换内容（replace innerHTML 即清除旧元素的监听器，避免重复绑定）
    function setView(html) { d.innerHTML = html; }

    // 复制到剪贴板：非安全上下文（http 局域网）下 clipboard API 不可用，退回复选 + execCommand
    function copyText(t) {
      try {
        if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(t); return true; }
      } catch (e) {}
      try {
        const ta = document.createElement('textarea');
        ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch (e) { return false; }
    }

    // 邀请码来源优先级：URL ?invite= > localStorage > 输入框；房主发的分享链接自带 invite
    function afInvite() {
      try {
        const q = new URLSearchParams(location.search).get('invite');
        if (q && q.trim()) { const v = q.trim(); try { LS.setItem('af_invite', v); } catch (e) {} return v; }
        return (LS.getItem('af_invite') || '').trim();
      } catch (e) { return ''; }
    }

    // 房间邀请信息：房主首屏就要能拿到并复制公网地址（联机第一步就卡在这里）
    // 房间码需 token 才返回（服务端 D18 口径），未登录时只显示地址
    function renderRoomInfo(el) {
      if (!el) return;
      fetch(SERVER + '/af/room?token=' + encodeURIComponent(token || ''))
        .then(r => r.json())
        .then(data => {
          if (!data) return;
          const inviteEl = d.querySelector('#af-invite');
          if (data.needInvite && inviteEl) inviteEl.style.display = '';
          const rows = [];
          if (data.tunnelUrl) rows.push(`<div>公网地址：<span style="color:var(--af-c-gold);word-break:break-all">${esc(data.tunnelUrl)}</span></div>`);
          else rows.push(`<div>局域网地址：<span style="color:var(--af-c-text-dim)">${esc(data.localUrl || SERVER)}</span>（同一 WiFi 可用）</div>`);
          if (data.roomCode) rows.push(`<div>房间码：<span style="color:var(--af-c-text-dim);letter-spacing:2px">${esc(data.roomCode)}</span></div>`);
          if (data.maxPlayers > 0) rows.push(`<div>账号位：${data.playerCount}/${data.maxPlayers}，当前在线 ${data.online}</div>`);
          const base = data.tunnelUrl || data.localUrl || SERVER;
          const invite = afInvite();
          const share = (data.tunnelUrl && invite) ? (base + '?invite=' + encodeURIComponent(invite)) : base;
          rows.push(`<button class="btn btn-ghost" id="af-copy-invite" style="margin-top:8px;width:100%">复制邀请链接</button>`);
          el.innerHTML = rows.join('');
          const btn = d.querySelector('#af-copy-invite');
          if (btn) AFUNI.on(btn, () => {
            const ok = copyText(share);
            btn.textContent = ok ? '已复制，直接发给朋友' : ('复制失败，请手动复制：' + share);
          });
        })
        .catch(() => {});
    }

    // ---------- 第三步：账号登录（服务器地址已在前面选定） ----------
    function viewLogin(getServer) {
      const srv = getServer();
      setView(`
        <div class="box">
          <a class="back" data-act="back">← 返回</a>
          <h2>乡村狂想曲 · 联机版</h2>
          <p class="sub">一个账号一个家。输入账号密码，没有账号会自动注册。</p>
          <input id="af-user" placeholder="账号（2-16 个字符）" maxlength="16">
          <input id="af-pass" type="password" placeholder="密码（至少 4 位）" maxlength="64">
          <input id="af-invite" placeholder="邀请码（房主开启后才需要）" maxlength="32" style="display:none">
          <div class="err" id="af-err">${msg || ''}</div>
          <button class="btn btn-primary" id="af-login-btn">登录 / 注册</button>
          <button class="btn btn-ghost" id="af-clear-btn">清除本地凭证</button>
          <div class="misc">房间：${esc(srv.replace(/^https?:\/\//, ''))}<br>账号数据保存在房间服务器；同一个房间换浏览器用同一账号即可继续</div>
        </div>`);
      const doAuth = async () => {
        const uname = d.querySelector('#af-user').value.trim();
        const pw = d.querySelector('#af-pass').value;
        const err = d.querySelector('#af-err');
        if (uname.length < 2 || pw.length < 4) { err.textContent = '账号至少 2 字符，密码至少 4 位'; return; }
        const s = getServer(); // 已在前一步选定
        try {
          const r = await fetch(s + '/af/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: uname, password: pw }) });
          if (r.status === 401) {
            const inviteEl = d.querySelector('#af-invite');
            const inviteVal = (inviteEl && inviteEl.value.trim()) || afInvite();
            const r2 = await fetch(s + '/af/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: uname, password: pw, invite: inviteVal }) });
            if (r2.status === 409) { err.textContent = '该账号已被注册且密码不对，想下换个名字试试'; return; }
            if (r2.status === 400) { err.textContent = '账号需 2-16 位（中文/字母/数字/下划线/横杠），密码至少 4 位'; return; }
            if (r2.status !== 200) {
              // 403=缺邀请码 / 429=账号位满：优先显示服务端 msg，比裸状态码能指导动作
              let m = '';
              try { m = (await r2.json()).msg || ''; } catch (e) {}
              if (r2.status === 403 && inviteEl) { inviteEl.style.display = ''; inviteEl.focus(); }
              err.textContent = m || ('注册失败 (' + r2.status + ')');
              return;
            }
            onLoginOk(await r2.json()); return;
          }
          if (r.status !== 200) { err.textContent = '登录失败 (' + r.status + ')，确认房间地址正确且房主已开房'; return; }
          onLoginOk(await r.json());
        } catch (e) { err.textContent = '无法连接服务器 ' + s + '，请检查地址'; }
      };
      AFUNI.on(d.querySelector('#af-login-btn'), doAuth);
      d.querySelector('#af-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth(); });
      AFUNI.on(d.querySelector('#af-clear-btn'), () => {
        LS.removeItem('af_token'); LS.removeItem('af_uid'); LS.removeItem('af_nick');
        location.reload();
      });
      AFUNI.on(d.querySelector('[data-act="back"]'), viewMode, { cls: false });
      // 房间信息（公网地址/房间码/账号位）：带 token 才能拿到房间码，未登录只看得到地址
      const inviteBox = d.querySelector('#af-invite');
      if (inviteBox && afInvite()) inviteBox.value = afInvite();
      renderRoomInfo(d.querySelector('.misc'));
    }



    // ---------- 第二步B：加入房间 → 房间码或地址 ----------
    function viewJoin() {
      setView(`
        <div class="box">
          <a class="back" data-act="back">← 返回</a>
          <h2>🚪 加入房间</h2>
          <p class="sub">输入房主给你的6位房间码，或直接输入地址</p>
          <input id="af-roomcode" placeholder="6位房间码（如 382915）" maxlength="6" style="text-align:center;font-size:var(--af-font-size-xl);letter-spacing:8px;font-weight:bold;">
          <div style="text-align:center;color:var(--af-c-text-dim);font-size:var(--af-font-size-xs);margin:8px 0">—— 或手动输入地址 ——</div>
          <input id="af-srv" placeholder="如 http://your-server:8080" value="${esc(SERVER)}" maxlength="120">
          <div class="err" id="af-err"></div>
          <button class="btn btn-primary" id="af-join-btn">连接</button>
          <div class="foot-hint">让房主告诉你他的房间码或地址。</div>
        </div>`);
      AFUNI.on(d.querySelector('[data-act="back"]'), viewMode, { cls: false });
      const codeInput = d.querySelector('#af-roomcode');
      const srvInput = d.querySelector('#af-srv');
      const errEl = d.querySelector('#af-err');
      const doJoin = async () => {
        // 优先用房间码（打到 SERVER 即房主服查 roomCodes）
        const code = codeInput.value.trim();
        if (code.length === 6 && /^\d+$/.test(code)) {
          try {
            const r = await fetch(SERVER + '/af/join-room', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
            const data = await r.json();
            if (data.ok && data.url) {
              SERVER = data.url;
              try { localStorage.setItem('af_server', data.url); } catch (e) {}
              if (ws) { try { ws.close(); } catch (e) {} }
              viewLogin(function () { return SERVER; });
              return;
            } else {
              errEl.textContent = data.msg || '房间码无效';
              return;
            }
          } catch (e) {
            errEl.textContent = '无法查询房间码，请尝试手动输入地址';
            return;
          }
        }
        // 备选：手动输入地址
        const srv = srvInput.value.trim().replace(/\/+$/, '');
        if (!/^https?:\/\//.test(srv)) { errEl.textContent = '地址需以 http(s):// 开头'; return; }
        SERVER = srv;
        try { localStorage.setItem('af_server', srv); } catch (e) {}
        if (ws) { try { ws.close(); } catch (e) {} }
        viewLogin(function () { return SERVER; });
      };
      AFUNI.on(d.querySelector('#af-join-btn'), doJoin);
      srvInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
      codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
    }

    // ---------- 第一步：直接进登录（无感化：跟随页面域名自动连服，无需输地址）----------
    // 朋友打开 https://你的域名 → SERVER 自动 = 该域名 → API/WS 全指向它
    // 仅本地开发/内网场景才需要手动改地址（viewJoin 保留作备选）
    function viewMode() {
      // P0-4：认证后单一主按钮 —— 有凭证走「继续游戏」（自动登录直进当前存档槽，
      // 跳过重复菜单），无凭证走「进入村庄」（登录/注册/邀请）
      const hasToken = !!(LS.getItem('af_token'));
      setView(`
        <div class="box" style="text-align:center;">
          <h2>🏡 乡村狂想曲 · 联机版</h2>
          <p class="sub">${hasToken ? '欢迎回来，点一下直接回到你的村庄' : '点击下方登录或注册，直接进入游戏'}</p>
          <button class="btn btn-primary" id="af-enter-btn" style="width:100%;font-size:var(--af-font-size-md);">${hasToken ? '▶ 继续游戏' : '🏡 进入村庄'}</button>
          <a class="back" id="af-join-link" style="display:inline-block;margin-top:12px;">🚪 手动连接其他房间</a>
          <div class="misc" id="af-room-info" style="text-align:left;margin-top:14px;font-size:var(--af-font-size-xs);line-height:1.8"></div>
          <div class="foot-hint">${hasToken ? '上次玩到的存档会自动载入' : '默认连接你当前打开的地址所在服务器'}</div>
        </div>`);
      AFUNI.on(d.querySelector('#af-enter-btn'), () => {
        if (LS.getItem('af_token')) tryAutoLogin();  // 单一主按钮：有凭证直接继续（自动跳过重复菜单）
        else viewLogin(() => SERVER);
      });
      AFUNI.on(d.querySelector('#af-join-link'), viewJoin, { cls: false });
      // 房主开房后第一屏就要看到公网地址，否则只能去翻终端日志
      renderRoomInfo(d.querySelector('#af-room-info'));
    }

    // 带错误/提示消息（如登录过期、服务器重试）直接进账号登录页，用当前服务器地址
    if (msg) viewLogin(function () { return SERVER; });
    else viewMode();
  }

  // 自动登录：有 token → /af/me 换 uid → 拉存档 → boot
  function tryAutoLogin() {
    if (!token) { showLoginUI(); return; }
    // P0-4：继续游戏 = 单一主按钮的入口，分阶段 loading（读取存档 → 唤醒村庄 → 进家门口）
    afLoadOverlay('正在读取存档…');
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', SERVER + '/af/me?token=' + encodeURIComponent(token), false);
      xhr.send();
      if (xhr.status === 200) {
        const me = JSON.parse(xhr.responseText);
        uid = me.uid; nick = me.nick || uid;
        const r = loadWorldFromServer();
        if (r.ok) {
          bootReady = true;
          if (window.__AF_ORIG_BOOT__) window.__AF_ORIG_BOOT__();
          startNetwork();
          return;
        }
        // 只有「凭证无效」才清身份；存储配额/网络问题保留凭证并给出可执行提示
        if (r.reason === 'auth') {
          LS.removeItem('af_token'); LS.removeItem('af_uid'); LS.removeItem('af_nick');
          token = '';
          showLoginUI('登录已过期，请重新登录');
        } else {
          afLoadFail((r.msg || '载入存档失败') + '（凭证已保留，可直接重试）', tryAutoLogin);
        }
        return;
      }
    } catch (e) {
      // boot/开网阶段的异常绝不能被当成「登录过期」：那会把玩家永久挡在门外且原因完全误导
      console.warn('[AF] 自动登录流程异常（凭证保留，可重试）:', e && (e.stack || e.message || e));
      afLoadFail('进入游戏时出错：' + (e && e.message || e) + '（凭证已保留，可直接重试）', tryAutoLogin);
      return;
    }
    LS.removeItem('af_token'); LS.removeItem('af_uid'); LS.removeItem('af_nick');
    token = '';
    showLoginUI('登录已过期，请重新登录');
  }

  // 拦截 window.boot：登录成功前不启动游戏
  (function hookBoot() {
    if (window.boot && !window.__AF_BOOT_HOOKED__) {
      window.__AF_BOOT_HOOKED__ = true;
      window.__AF_ORIG_BOOT__ = window.boot;
      window.boot = function () {
        if (bootReady) window.__AF_ORIG_BOOT__();
        else console.log('[AF] 等待登录完成...');
      };
    } else if (!window.boot) {
      setTimeout(hookBoot, 50);
    }
  })();

  // 网络层（WS）在所有身份就绪后启动
  // ---------- 区域名接管：扩展区显示正确的地名（原版区域表只覆盖 77x61，扩展区会残留旧名"河边"） ----------
  function injectAreaName() {
    try {
      const scene = cc.director && cc.director.getScene();
      if (!scene) return;
      let lb = null;
      scene.walk((n) => { if (!lb && n.name === 'lbName' && n.parent && n.parent.name === 'pnlTime' && n.getComponent && n.getComponent(cc.Label)) lb = n; });
      const mods = window.__AF_MODS__; if (!mods || !lb) return;
      const L = lb.getComponent(cc.Label);
      const cur = L ? L.string : '';
      // 缓存原版第一次写出的标签（恢复用）
      if (!window.__AF_AREA_ORIG__ && !/村外/.test(cur)) window.__AF_AREA_ORIG__ = cur;
      const node = resolvePlayerNode();
      if (!node) return;
      const p = node.getPosition();
      const tmNode = getTiledMapNode();
      if (!tmNode) return;
      const tm = tmNode.getComponent(cc.TiledMap);
      const W = tm.getMapSize().width, H = tm.getMapSize().height;
      // 玩家本地坐标（y 向上）→ TMX 格（y 向下）
      const gx = Math.floor(p.x / 100), gy = H - 1 - Math.floor(p.y / 100);
      // 原版村庄区域（中心 77×61）：交还原版逻辑
      const LEFT = Math.round((W - 77) / 2), TOP = Math.round((H - 61) / 2);
      if (gx >= LEFT && gx < LEFT + 77 && gy >= TOP && gy < TOP + 61) {
        if (/村外/.test(cur) && window.__AF_AREA_ORIG__ && L) L.string = window.__AF_AREA_ORIG__; // 恢复原版标签
        return;
      }
      const spawns = window.__AF_SPAWNS__;
      let name = '村外田野';
      if (spawns && spawns.houses) {
        const near = spawns.houses.find(h => {
          const r = h.rect;
          return gx >= r.x - 3 && gx < r.x + r.w + 3 && gy >= r.y - 3 && gy < r.y + r.h + 3;
        });
        if (near) name = String(near.type).replace(/^[a-zA-Z]+\(/, '').replace(/\)$/, '') + '·村外';
      }
      if (L && L.string !== name) L.string = name;
    } catch (e) {}
  }

  function injectHudUI() {
    // M2：四分区 HUD（TL 金币滚动 / TR 历法胶囊 / BR 托管状态）+ toast 统一入口（P3 隔离：AFUNI 缺失静默）
    let hud = null;
    try { hud = window.AFUNI && window.AFUNI.hud ? window.AFUNI.hud : null; } catch (e) {}
    if (!hud) return;
    hud.ensure();
    // P0-3：TL 金币从单一状态源读（welcome/save_broadcast 初始化 + player_delta 增量），
    // 删除原 30s readCoins() 本地轮询 —— 那是 HUD 的第二事实源根源。
    if (AFSTATE) {
      try { hud.setCoins(AFSTATE.getState().coins || 0); } catch (e) {}
      AFSTATE.subscribe('coins', (v) => { try { hud.setCoins(v || 0); } catch (e) {} });
      // TR 历法胶囊：日期同样走状态源（pollVillageToday 写入 store.today）
      const SEASON_CN2 = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' };
      const WX2 = { clear: '☀️ 晴', rain: '🌧️ 雨', snow: '❄️ 雪', storm: '⛈️ 风暴' };
      AFSTATE.subscribe('today', (t) => {
        if (!t) return;
        try {
          hud.setClock('📅 第' + t.day + '日 · ' + (SEASON_CN2[t.season] || t.season) + ' · ' + (WX2[t.weather] || t.weather) + (t.festival ? ' · ' + t.festival : ''));
        } catch (e) {}
      });
    }
    // BR 托管状态胶囊：Agent 连接状态的唯一常驻展示入口（agent_status/player_delta 经 store 写入，renderAgentStatus 读取）
    const brZone = hud.zone('br');
    if (brZone && !document.getElementById('af-hud-agent')) {
      const chip = document.createElement('div');
      chip.id = 'af-hud-agent';
      chip.className = 'af-hud-agent off';
      chip.style.cssText = 'display:inline-block;padding:4px 10px;';
      chip.textContent = '🤖 Agent 未连接';
      brZone.appendChild(chip);
    }
    // P1-3 信息减负：主 HUD 只放 金币 / 日期天气 / 当前目标 / Agent 状态 —— 左上角补「当前目标」胶囊
    // （数据源：任务书推荐步骤 / 新手引导当前步；afSetObjective 写入）
    const tlZone = hud.zone('tl');
    if (tlZone && !document.getElementById('af-hud-objective')) {
      const obj = document.createElement('div');
      obj.id = 'af-hud-objective';
      obj.innerHTML = '<span class="af-obj-label">▶ 目标</span><span class="af-obj-text">看看任务书</span>';
      tlZone.appendChild(obj);
    }
    window.__AF_HUD__ = hud;
  }

  /* P0-4：分阶段 loading 覆盖层（登录成功 → 正在读取存档 → 正在唤醒村庄 → 进入家门口）
     失败给重试提示；Cocos 资源未就绪期间按钮点不到空（覆盖层 z-index 与登录页同级） */
  let afLoadEl = null, afLoadRetryFn = null, afLoadShownAt = 0;
  function afLoadOverlay(step, err, retryFn) {
    try {
      if (!afLoadEl) {
        afLoadEl = document.createElement('div');
        afLoadEl.id = 'af-load';
        afLoadEl.style.cssText = 'position:fixed;inset:0;z-index:var(--af-z-login);display:flex;align-items:center;justify-content:center;background:var(--af-c-glass-bg-deep);font:var(--af-font-size-sm)/1.4 var(--af-font-px);';
        afLoadEl.innerHTML = '<div style="width:340px;max-width:88vw;text-align:center;background:var(--af-c-panel-deep);border:1px solid var(--af-c-panel);border-radius:var(--af-r-6);padding:26px 22px;box-shadow:0 12px 44px var(--af-c-black-60)">' +
          '<div style="color:var(--af-c-gold);font-size:var(--af-font-size-lg);margin-bottom:10px">🏡 乡村狂想曲 · 联机版</div>' +
          '<div id="af-load-step" style="color:var(--af-c-text);font-size:var(--af-font-size-sm);line-height:1.7;min-height:20px"></div>' +
          '<div id="af-load-err" style="color:var(--af-c-danger);font-size:var(--af-font-size-xs);margin-top:8px;display:none;line-height:1.6;word-break:break-all"></div>' +
          '<button id="af-load-retry" aria-label="重新加载进入游戏" style="margin-top:14px;width:100%;padding:10px;border:0;border-radius:var(--af-r-4);background:var(--af-c-amber);color:var(--af-c-bg);font-weight:bold;cursor:pointer;display:none">重试</button>' +
          '</div>';
        afExtraRoot().appendChild(afLoadEl); // 挂既有容器（R10.1：body 级常驻根不 +1）
        aOn(afLoadEl.querySelector('#af-load-retry'), () => {
          const fn = afLoadRetryFn; afLoadRetryFn = null;
          if (typeof fn === 'function') fn();
        });
      }
      if (retryFn) afLoadRetryFn = retryFn;
      afLoadEl.querySelector('#af-load-step').textContent = step || '';
      const errEl = afLoadEl.querySelector('#af-load-err');
      if (err) {
        errEl.style.display = ''; errEl.textContent = String(err);
        afLoadEl.querySelector('#af-load-retry').style.display = '';
      } else {
        errEl.style.display = 'none';
        afLoadEl.querySelector('#af-load-retry').style.display = 'none';
      }
      afLoadEl.style.display = 'flex';
      afLoadShownAt = Date.now();
      try { document.body.classList.add('af-loading'); } catch (e) {}
      if (AFSTATE) AFSTATE.setLoadStep(step || '');
    } catch (e) {}
  }
  function afLoadDone() {
    if (afLoadEl) try { afLoadEl.style.display = 'none'; } catch (e) {}
    try { document.body.classList.remove('af-loading'); } catch (e) {}
    if (AFSTATE) AFSTATE.setLoadStep('');
  }
  function afLoadFail(err, retryFn) { afLoadOverlay('进入游戏失败', err, retryFn); }

  /* 面板正在输入时广播不覆盖草稿：activeElement 落在 af 面板输入控件里则挂起刷新，blur 后补一次 */
  let afDeferredRefresh = false;
  function afPanelTyping() {
    const el = document.activeElement;
    if (!el || !el.closest) return false;
    return !!(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') &&
      !!el.closest('#af-farm-panel, #af-market-panel, #af-agent');
  }
  function flushAfRefresh() {
    if (afPanelTyping()) { afDeferredRefresh = true; return; }
    afDeferredRefresh = false;
    try { if (window.__AF_MKT_REFRESH__) window.__AF_MKT_REFRESH__(); } catch (e) {}
    try { if (window.__AF_FARM_REFRESH__) window.__AF_FARM_REFRESH__(); } catch (e) {}
  }
  document.addEventListener('focusout', () => { if (afDeferredRefresh) flushAfRefresh(); });

  /* P0-4：世界就绪后才注入游戏 UI（HUD/聊天/指挥台/农田/行情/私聊…）。
     节点未激活时每 500ms 重试 —— 资源加载期间不露半成品，也不让玩家点空。 */
  let afWorldUIReady = false, afEnterTries = 0;
  function afEnterWorldUI() {
    if (afWorldUIReady) return;
    afEnterTries++;
    if (afEnterTries > 120) { afEnterWorldUIForce(); return; } // 60s 兜底：场景异常也把 HUD 放出来（错误态需要 UI）
    let node = null;
    try { node = resolvePlayerNode(); } catch (e) {}
    const worldReady = !!(node && node.isValid && node.activeInHierarchy);
    if (!worldReady) { setTimeout(afEnterWorldUI, 500); return; }
    afEnterWorldUIForce();
  }
  function afEnterWorldUIForce() {
    if (afWorldUIReady) return;
    afWorldUIReady = true;
    try { (document.body || document.documentElement).classList.remove('af-preworld'); } catch (e) {}
    // P2-1 长任务分片：主入口（HUD/聊天/指挥/手账/农田/私聊）同步注入保证「可操作」瞬间完整；
    // 帮助/设置/微信私聊等二级钩子让出主线程（requestIdleCallback，setTimeout 兜底），
    // 避免进村帧被一次性 9 连注入堆成长任务。
    try { injectHudUI(); } catch (e) {}
    try { injectChatUI(); } catch (e) {}
    try { injectAgentUI(); } catch (e) {}
    try { injectJournalUI(); } catch (e) {}   // P1-3：更多 → 村庄手账二级抽屉
    try { injectAfTradeUI(); } catch (e) {}
    try { injectDiaryUI(); } catch (e) {}
    try { injectSocialUI(); } catch (e) {}
    try { injectDmUI(); } catch (e) {}
    const deferSecondary = () => {
      try { if (typeof window.__AF_INJECT_HELP_SETTINGS__ === 'function') window.__AF_INJECT_HELP_SETTINGS__(); } catch (e) {}
      try { if (typeof window.__AF_ACCT_SETTINGS__ === 'function') window.__AF_ACCT_SETTINGS__(); } catch (e) {}
      try { if (typeof injectWxDmUI === 'function') injectWxDmUI(); } catch (e) {}
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(deferSecondary, { timeout: 1500 });
    else setTimeout(deferSecondary, 0);
    afLoadDone();
    if (AFSTATE) AFSTATE.setPhase('in-world');
    console.log('[AF] 世界 UI 已注入（单一状态源消费：HUD/面板全部从 store 读）');
  }

  function startNetwork() {
    connect();
    // P0-4：网络先连（welcome 是世界信号），游戏 UI 等世界就绪再注入
    if (AFSTATE) AFSTATE.setPhase('loading');
    afLoadOverlay('正在唤醒村庄…');
    if (afWelcomeTimer) clearTimeout(afWelcomeTimer);
    afWelcomeTimer = setTimeout(() => {
      if (!afWorldUIReady) afLoadFail('连接村庄超时：服务器一直没回应。检查网络后点「重试」重新连接。', startNetwork);
    }, 12000);
  }
  let afWelcomeTimer = null;

  // M2 toast 统一入口（AFUNI 缺失/异常静默降级；同屏上限 3 由 AFUNI 内建；M5：伴随 SFX）
  function toast(msg, type) {
    try {
      if (window.AFUNI && window.AFUNI.toast) window.AFUNI.toast(msg, type || 'info');
      if (window.AFAUD && window.AFAUD.play) {
        const cue = type === 'ok' ? 'ok' : type === 'err' ? 'err' : type === 'coin' ? 'coin' : 'click';
        window.AFAUD.play(cue);
      }
    } catch (e) {}
  }

  // ---------- P1-5 陪伴反馈分级与聊天去噪 ----------
  let afLastAgentChatAt = 0, afFirstTaskDone = false;
  const AF_AGENT_MILESTONE = /完成|收获|买|卖|到达|抵达|让位|停下|等你|连接|失败|错误|丰收|上交|交付|解锁/;
  const AF_AGENT_MICRO = /正在|开始|走向|前往|犁|浇|播|钓|挖|砍|安装|回炉|挂单|撤单/;
  /** Agent 动态：里程碑 → 系统气泡；连续微操作 → 只更新 Agent 动态行（HUD 胶囊）与头顶飘字，
   *  12s 内多条微操作合并为一条聊天（不让「正在购买」永久刷进玩家聊天流） */
  function afAgentFeed(activity) {
    if (!activity) return;
    const now = Date.now();
    const milestone = AF_AGENT_MILESTONE.test(activity);
    const micro = AF_AGENT_MICRO.test(activity);
    if (milestone || !micro || now - afLastAgentChatAt > 12000) {
      if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('Agent', activity);
      afLastAgentChatAt = now;
    }
  }
  /** 首个任务完成 → 大事件插画式总结卡（P1-4：第一个奖励前置到 1 分钟内的体验） */
  function afOnTaskDone(msg) {
    if (!msg || afFirstTaskDone) return;
    afFirstTaskDone = true;
    if (window.AFUNI && typeof window.AFUNI.notify === 'function') {
      window.AFUNI.notify('big', String(msg.msg || '任务完成，奖励已到手'), { title: '第一个任务完成' });
    }
  }
  /** 当前目标写入 HUD（P1-3 信息减负：主 HUD 只放 金币/日期天气/当前目标/Agent 状态） */
  function afSetObjective(text) {
    const el = document.getElementById('af-hud-objective');
    if (!el) return;
    const t = String(text || '').slice(0, 24);
    el.querySelector('.af-obj-text').textContent = t || '看看任务书';
    el.title = String(text || '');
  }
  window.__AF_SET_OBJECTIVE__ = afSetObjective;

  // ---------- key 翻译 ----------
  // 客户端 key:  mapData_100001 / playerData_100001 / audioData(无后缀)
  // 服务器 key:  mapData_u123 / playerData_u123 / audioData
  const RE_SUFFIX = /^(.+)_\d+$/;
  function serverKey(key) { const m = RE_SUFFIX.exec(key); return m ? m[1] + '_' + uid : key; }
  function clientKey(key) { const m = /^(.+)_\w+$/.exec(key); return m ? m[1] + '_' + CLIENT_SUFFIX : key; }

  // ---------- 服务器状态缓存 ----------
  const serverCache = new Map(); // serverKey -> value(string)
  let ws = null, connected = false, syncReady = false;
  // 【af-account】socket 就绪钩子：每次 new WebSocket 成功 open（含断线重连）都会回调一次。
  // 根因背景：injectWxDmUI 是加载期 IIFE，那时 ws 还是 null，`if (ws) wxdmWrap(ws)` 永不执行；
  // 全仓也没有构造器补丁 → 私聊面板的事件监听从未挂上。这里给「连接建立」一个正式挂载点。
  const afSocketOpenHooks = [];
  function afOnSocketOpen(fn) { if (typeof fn === 'function') afSocketOpenHooks.push(fn); }
  function afRunSocketOpenHooks(sock) {
    for (const fn of afSocketOpenHooks) { try { fn(sock); } catch (e) { console.warn('[AF] socket open hook 失败:', e && e.message); } }
  }

  // ---------- 包装 localStorage ----------
  const orig = {
    getItem: LS.getItem.bind(LS),
    setItem: LS.setItem.bind(LS),
    removeItem: LS.removeItem.bind(LS),
    clear: LS.clear.bind(LS),
  };

  let pending = new Map(); // serverKey -> value
  let timer = null;
  function flush() {
    timer = null;
    if (!pending.size || !connected) return;
    const kv = Array.from(pending.entries());
    pending = new Map();
    try { ws.send(JSON.stringify({ t: 'save', kv })); } catch (e) {}
  }
  function schedulePush(sk, v) {
    pending.set(sk, v);
    if (connected && !timer) timer = setTimeout(flush, 250);
  }

  LS.getItem = function (key) {
    return orig.getItem(key);
  };
  LS.setItem = function (key, value) {
    orig.setItem(key, value);
    if (key.startsWith('af_')) return; // 本地元数据（token/uid）不推送
    if (key === 'socialData' || key.startsWith('socialData_')) return; // 服务器权威键（好感/关系），回推旧快照会覆盖实时数据
    if (key === 'afTasks' || key.startsWith('afTasks_')) return;
    if (key === 'villagedb_10000') {
      // 原版全量存档：展开成逐 key 推送，服务器按桶合并
      try {
        const full = JSON.parse(value);
        const kv = [];
        for (const d of (full.datas || [])) {
          if (!d || !d.key) continue;
          kv.push([serverKey(d.key), typeof d.val === 'string' ? d.val : JSON.stringify(d.val)]);
        }
        if (kv.length) {
          if (connected && !timer) { pending = new Map(kv); flush(); }
          else for (const [k, v] of kv) schedulePush(k, v);
        }
      } catch (e) { schedulePush(serverKey(key), String(value)); }
      return;
    }
    schedulePush(serverKey(key), String(value));
  };
  LS.removeItem = function (key) {
    orig.removeItem(key);
    if (key.startsWith('af_')) return;
    schedulePush(serverKey(key), '');
  };
  LS.clear = function () {
    orig.clear();
  };

  // ---------- WebSocket ----------
  let afKicked = false; // 被服务器踢出（顶号/鉴权失败）后停止自动重连
  function connect() {
    try { ws = new WebSocket(WS_URL); } catch (e) { console.warn('[AF] ws 创建失败', e); return; }
    ws.onopen = function () {
      connected = true;
      ws.send(JSON.stringify({ t: 'join', uid, nick, token: token || '' }));
      afRunSocketOpenHooks(ws); // 先 join 再放钩子：钩子里若发消息，服务端已认这个 socket
      if (pending.size) flush();
      startPosSync();
      toast('已连接 · ' + (nick || uid), 'ok');
      // 心跳：5s 一次 ping，15s 无 pong 重连
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      lastPongAt = Date.now();
      heartbeatTimer = setInterval(() => {
        if (!connected || !ws || ws.readyState !== 1) return;
        try { ws.send(JSON.stringify({ t: 'ping', seq: ++lastMoveSeq })); } catch (e) {}
        if (Date.now() - lastPongAt > 15000) { try { ws.close(); } catch (e) {} }
      }, 5000);
    };
    ws.onmessage = function (ev) {
      let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
      switch (msg.t) {
        case 'welcome': {
          // 进村信号：天气/氛围特效只在此后显示（启动页/登录页不叠雨层）
          window.__AF_INWORLD__ = true;
          if (typeof window.__AF_REFRESH_TODAY__ === 'function') setTimeout(window.__AF_REFRESH_TODAY__, 0);
          /* P0-3：单一状态源初始化 —— welcome 落快照 + 能力协商（playerAct/actions）。
             P0-2a 兼容：playerAct===true 放开按钮；false/缺失保守置灰 + 点击转委托。 */
          if (AFSTATE) { try { AFSTATE.applyWelcome(msg); } catch (e) {} }
          afPlayerAct = !!(msg.capabilities && msg.capabilities.playerAct === true);
          if (typeof window.__AF_CAPS__ === 'function') { try { window.__AF_CAPS__(afPlayerAct, (msg.capabilities && msg.capabilities.actions) || []); } catch (e) {} }
          // 服务端权威的自身坐标（P1 断言基线：agent_move 到达前 serverPos() 也必须有值）
          (msg.players || []).forEach(p => { if (p.uid === uid) lastServerPos = { x: p.x, y: p.y, scene: p.scene }; });
          // 其他在线玩家
          (msg.players || []).forEach(p => { if (p.uid !== uid) onPlayerJoin(p); });
          // P0-3：登录态以 welcome 为准实时刷新（账号区不再固化注入时刻的字符串）
          if (typeof window.__AF_ACCT_REFRESH__ === 'function') { try { window.__AF_ACCT_REFRESH__(); } catch (e) {} }
          // P0-4：welcome = 世界信号 —— loading 进入最后一档「进入家门口」，世界 UI 就绪后收层
          if (afWelcomeTimer) { clearTimeout(afWelcomeTimer); afWelcomeTimer = null; }
          afLoadOverlay('进入家门口…');
          setTimeout(afEnterWorldUI, 800);
          break;
        }
        /* P0-3：增量广播 —— 按 rev 去重（旧 rev/乱序丢弃），金币/地块/任务/Agent 状态
           全部写单一状态源；面板刷新在输入时不覆盖草稿。 */
        case 'player_delta': {
          if (AFSTATE) {
            try {
              const applied = AFSTATE.applyPlayerDelta(msg);
              if (applied) flushAfRefresh();
            } catch (e) {}
          }
          break;
        }
        case 'player_join': onPlayerJoin(msg.p); break;
        case 'player_leave': onPlayerLeave(msg.uid); break;
        case 'save_broadcast': {
          // 服务器权威数据更新 → 写本地（原版不会自动重读，画面同步留待 v0.2）
          for (const [sk, v] of (msg.kv || [])) {
            serverCache.set(sk, v);
            if (v) LS.setItem(clientKey(sk), v);
          }
          // P0-3：全量镜像沉淀进单一状态源（金币从 knapData 派生，HUD 订阅即得）
          if (AFSTATE) { try { AFSTATE.applySaveBroadcast(msg.kv || []); } catch (e) {} }
          break;
        }
        case 'chat': onChat(msg.nick, msg.text); break;
        case 'agent_reply':
          // Agent 回话：进聊天框 + 指挥面板信箱区（此前 Agent 无回程通道，玩家永远看不到回答）
          // 冻结契约：署名人设名 displayName，账号名（from）降为次级（服务端未带时兜底）
          if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('Agent·' + (msg.displayName || msg.from || ''), msg.text);
          if (window.__AF_LOAD_RECAP__) window.__AF_LOAD_RECAP__();   // 面板内函数不在 WS 作用域，走全局钩子
          break;
        case 'agent_msg_ack':
          if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', msg.msg || (msg.delivered ? '已送达' : '未送达'));
          break;
        case 'chat_warn': if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', msg.msg || '发言太快'); break;
        case 'kicked':
        case 'join_deny': {
          // 被服务器拒绝（同账号别处上线 / 账号校验失败）：停止自动重连，提示用户
          afKicked = true; connected = false;
          try { ws.close(); } catch (e) {}
          toast(msg.msg || '连接已被服务器断开，请刷新页面重新登录', 'err', 5000);
          break;
        }
        case 'move': onRemoteMove(msg); break;
        case 'move_ack': {
          if (typeof msg.seq === 'number' && msg.seq !== lastMoveSeq) break; // 乱序/过期 ack 忽略
          lastAuthPos = { x: msg.x, y: msg.y, scene: msg.scene, at: msg.at || Date.now() };
          break;
        }
        case 'move_reject': {
          if (lastAuthPos) {
            const n = resolvePlayerNode();
            if (n && n.isValid) { try { n.setPosition(lastAuthPos.x, lastAuthPos.y, 0); } catch (e) {} }
            toast('移动被拒绝：' + (msg.reason || '非法坐标'), 'err');
          }
          break;
        }
        case 'pong': lastPongAt = Date.now(); break;
        case 'social_in': onSocialIn(msg); break;
        case 'social_result': onSocialResult(msg); break;
        case 'social_tp_apply': {
          try {
            const node = resolvePlayerNode();
            if (node && node.isValid) node.setPosition(msg.x, msg.y, 0);
          } catch (e) {}
          break;
        }
        case 'task_done':
          if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', msg.msg);
          afOnTaskDone(msg);   // P1-4/P1-5：首个任务完成 → 大事件插画式总结（奖励前置体验）
          break;
        case 'task_list': onTaskList(msg); break;
        // af-trade: act 回执（服务端 ws.ts:1845 发 t:'result'；contract 7 起「播种被丢弃」等
        // 本地可见性回执走 t:'act_result'）。此前全仓没有 result 分支 —— 犁地/播种/浇水/
        // 挂单失败的回执被静默丢掉，客户端继续显示「已种下」，就是「作物假设成功」那条 blocker。
        case 'result':
        case 'act_result': if (window.__AF_ACT_RESULT__) window.__AF_ACT_RESULT__(msg); break;
        // af-trade: 服务端协议层拒绝（如玩家通道发 act → bad_msg）。此前该消息无分支，
        // 表现为「点了没反应」；现在把原因说给玩家，并记住「玩家端 act 不可用」。
        case 'error': {
          const code = String(msg.code || '');
          if (code === 'bad_msg' && Date.now() - afActSentAt < 5000) { afActBlocked = true; afActGapHint(); }
          else if (msg.msg) toast(String(msg.msg), 'err');
          break;
        }
        case 'agent_activity': {
          if (msg.activity && window.__AF_AGENT_ACTIVITY__) {
            const waiting = msg.activity.includes('让位') || msg.activity.includes('停下') || msg.activity.includes('等你');
            window.__AF_AGENT_ACTIVITY__(msg.activity, waiting);
          }
          // P1-5 聊天/行为播报去噪：里程碑进聊天系统气泡，连续微操作合并进 Agent 动态行（HUD 胶囊+头顶飘字），
          // 不把每次「正在购买」永久刷进玩家聊天（afAgentFeed 内部节流）
          if (msg.activity) afAgentFeed(msg.activity);
          // P1.3 行为飘字：agent_activity 出现时在玩家头顶生成 cc.Label，1600ms 淡出销毁
          if (msg.activity) {
            const n = resolvePlayerNode();
            if (n && n.isValid && typeof cc !== 'undefined') {
              spawnAgentFloatText(n, msg.activity);
            }
          }
          break;
        }
        case 'agent_move': onAgentMove(msg); break;
        case 'agent_move_done': onAgentMoveDone(msg); break;
        case 'agent_status':
          // 冻结契约：displayName（人设名）为署名主口径，nick（账号名）降为次级
          if (AFSTATE) { try { AFSTATE.setAgentPresence(!!msg.online, msg.displayName || msg.nick); } catch (e) {} }
          if (window.__AF_AGENT_STATUS__) window.__AF_AGENT_STATUS__(!!msg.online, msg.displayName || msg.nick); break;
        case 'npc_move': if (window.__AF_NPC_TICK__ && msg.npc) window.__AF_NPC_TICK__(msg.npc, msg.hour); break;
        case 'camera': if (window.__AF_CAM__) window.__AF_CAM__(msg.shot, msg.watch); break;
        case 'dm_in': onDmIn(msg); break;
        case 'dm_result': onDmResult(msg); break;
        case 'dm_log': onDmLog(msg); break;
        case 'dm_unlocked_list': onDmUnlockedList(msg); break;
      }
    };
    ws.onclose = function () {
      connected = false;
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (afKicked) return; // 被踢/鉴权失败：等待用户刷新页面，避免重连循环
      setTimeout(connect, 3000);
    };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  }

  // ---------- 在线玩家渲染（v0.4：Cocos 节点 + 位置同步） ----------
  const remotePlayers = new Map(); // uid -> { nick, scene, x, y, node }
  const remotes = new Map();       // uid -> cocos node
  let posTimer = null, lastScene = null, sceneWatchTimer = null;
  let hostedAgentOnline = false, agentStopTimer = null;
  let agentPending = null, agentPendingDone = null;
  // 最近一次已应用（或已由 done 吸附）的权威坐标时间戳。
  // 黑洞解开的 pending 若比它更早，就是过期重放：done 已把节点吸附到更新的位置，
  // 再 tween 回旧目标会让画面往回退（黑洞重放断言表现为 node 停在中间格）。
  let lastAuthAt = 0;
let lastMoveSeq = 0, lastAuthPos = null, lastPongAt = 0, heartbeatTimer = null, lastSentPos = null;
  let agentMoveTweens = [], blackholeCount = 0, floatTextSeq = 0, floatTextCount = 0;
  let lastAgentMovePayload = null, agentMoveDoneCount = 0, lastServerPos = null;
  // 节点生命周期显式绑定（WP1b）：scene-launched 触发 + EVENT_AFTER_UPDATE 帧级探测 + 失效解绑，
  // 声明提前到状态区，避免闭包内 TDZ。
  let sceneBoundNode = null, sceneBoundId = null, sceneSubBound = false, sceneLaunchCb = null;
  let sceneBindFrames = 0, afterUpdateCb = null;

  // P1.1 节点获取链（实测修正）：Application.playerNode 可能指向已脱离场景树的孤儿 PlayerItem
  //（isValid=true 但 getScene()=null，位移全打在假节点上）；原版混淆构建里 PlayerMoudle._gPlayer 取不到。
  // 判据升级：必须挂在当前场景树上；再退而求其次用「唯一带 changeDir 能力」的自定义组件锁定真角色。
  let playerNodeCache = null, playerNodeCacheAt = 0;
  function nodeInScene(n) {
    // getScene() 在进村链路下 _scene 传播可能中断（实测真角色可被 scene.walk 命中却返回 null），
    // 改用祖先链上溯：根节点等于 director 当前场景即认定在树内。
    try {
      if (!n || !n.isValid) return false;
      let r = n;
      for (let i = 0; i < 32 && r.parent; i++) r = r.parent;
      const sc = (typeof cc !== 'undefined' && cc.director && cc.director.getScene()) || null;
      return !!(sc && r === sc);
    } catch (e) { return false; }
  }
  function hasWalkAbility(n) {
    try {
      const cs = n.getComponents(cc.Component) || [];
      for (const c of cs) { if (c && typeof c.changeDir === 'function') return true; }
    } catch (e) { /* ignore */ }
    return false;
  }
  function resolvePlayerNode() {
    // WP1b：显式绑定优先。scene-launched 已绑定且仍有效 → 直接返回，零回溯。
    const bound = resolveBoundPlayerNode();
    if (bound) return bound;
    if (playerNodeCache && nodeInScene(playerNodeCache) && Date.now() - playerNodeCacheAt < 1500) return playerNodeCache;
    playerNodeCache = null;
    const mods = window.__AF_MODS__;
    if (!mods) return null;
    const App = mods['Application'] && mods['Application'].exports;
    let node = null;
    if (App && App.default && App.default.getIns) {
      try { const a = App.default.getIns().playerNode; if (nodeInScene(a)) node = a; } catch (e) {}
    }
    if (!node) {
      const PM = mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
      const p = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
      if (p && p.node && nodeInScene(p.node)) node = p.node;
    }
    if (!node && typeof cc !== 'undefined' && cc.director) {
      try {
        const scene = cc.director.getScene();
        if (scene && scene.walk) {
          const remoteSet = new Set([...remotes.values()]);
          scene.walk((n) => {
            if (node || !n || !n.isValid || remoteSet.has(n)) return;
            if (n.name && n.name.indexOf('Player') >= 0 && nodeInScene(n) && hasWalkAbility(n)) node = n;
          });
          if (!node) {
            scene.walk((n) => {
              if (node || !n || !n.isValid || remoteSet.has(n)) return;
              if (nodeInScene(n) && hasWalkAbility(n)) node = n;
            });
          }
        }
      } catch (e) { /* ignore */ }
    }
    if (node) { playerNodeCache = node; playerNodeCacheAt = Date.now(); }
    return node;
  }

  // ---------- 节点生命周期显式绑定（WP1b） ----------
  // 原版 director 在场景切换时发 EVENT_AFTER_SCENE_LAUNCH（cc.director._loadScene 尾部，
  // 新场景已 _activate 之后），这是官方权威的场景就绪事件。订阅它做一次性绑定：
  // 换场景 → 绑定自动失效 → 重新走一遍解析链拿新角色节点 → 后续全部命中缓存，
  // 不再每次位移都回溯祖先链 + 遍历组件猜节点。
  // 销毁清理两条：节点被 destroy/GC 时 isValid=false 立即解绑；换场景时也解绑旧引用，
  // 避免把上个场景的孤儿节点当成当前角色继续打位置。
  // 解析链本身保留为回退：绑定未就绪或已失效时照常走，行为与改造前一致。
  const BIND_FRAME_LIMIT = 10;   // 10 帧保底：仍未解析到角色节点即放弃绑定，退回解析链
  function currentSceneId() {
    try { return (typeof cc !== 'undefined' && cc.director && cc.director.getScene()) || null; } catch (e) { return null; }
  }
  function releaseSceneBind() {
    stopFrameProbe();
    sceneBoundNode = null;
    sceneBoundId = null;
    playerNodeCache = null;   // 绑定失效时同步清掉 resolvePlayerNode 的时间缓存
  }
  // 帧级确定性绑定：EVENT_AFTER_UPDATE 在每帧 lateUpdate 之后、draw 之前触发（引擎主循环内，
  // 与场景激活同一条帧管线），用它逐帧探测角色节点。相比 setTimeout(0) 的宏任务——宏任务排在
  // 渲染帧之外，场景内节点晚挂上来时它已经跑完，绑定必然失败退回 fallback。帧探测命中即
  // 当帧完成绑定并立即注销监听，10 帧未命中记警告后同样注销，监听永不常驻。
  function stopFrameProbe() {
    if (!afterUpdateCb) return;
    try { if (cc.director) cc.director.off(cc.Director.EVENT_AFTER_UPDATE, afterUpdateCb); } catch (e) { /* ignore */ }
    afterUpdateCb = null;
  }
  function startFrameProbe(sc) {
    stopFrameProbe();
    sceneBindFrames = 0;
    afterUpdateCb = function () {
      if (!cc.director || !currentSceneId() || currentSceneId() !== sc) { stopFrameProbe(); return; }
      sceneBindFrames++;
      const n = resolvePlayerNode();
      if (n && nodeInScene(n)) {
        sceneBoundNode = n; sceneBoundId = sc;
        stopFrameProbe();
        console.log('[AF] 帧级绑定成功 ' + (n.name || 'PlayerItem') + ' @' + sceneBindFrames + ' 帧');
        return;
      }
      if (sceneBindFrames >= BIND_FRAME_LIMIT) {
        stopFrameProbe();
        console.warn('[AF] 帧级绑定 ' + BIND_FRAME_LIMIT + ' 帧未就绪，退回解析链 fallback');
      }
    };
    try { cc.director.on(cc.Director.EVENT_AFTER_UPDATE, afterUpdateCb); } catch (e) { afterUpdateCb = null; }
  }
  function bindScenePlayer() {
    const sc = currentSceneId();
    if (!sc || sc === sceneBoundId) return;
    // 场景变了：旧绑定失效（即使旧节点此刻还 isValid，它也属于上个场景）
    releaseSceneBind();
    startFrameProbe(sc);
  }
  function bindPlayerNode() {
    if (sceneSubBound || typeof cc === 'undefined' || !cc.director || !cc.Director) return;
    const ev = cc.Director.EVENT_AFTER_SCENE_LAUNCH;
    if (!ev || typeof cc.director.on !== 'function') return;
    sceneLaunchCb = function (sc) {
      // 只解绑、不写 sceneBoundId：bindScenePlayer 靠 sceneBoundId 判「已绑定」，
      // 这里先写上新场景 id 会让它直接 return，节点永远绑不上。
      if (sc) { sceneBoundNode = null; sceneBoundId = null; bindScenePlayer(); }
    };
    try {
      cc.director.on(ev, sceneLaunchCb);
      sceneSubBound = true;
      bindScenePlayer();
      console.log('[AF] 节点生命周期绑定已挂载（scene-launched + EVENT_AFTER_UPDATE 帧级绑定，' + BIND_FRAME_LIMIT + ' 帧保底）');
    } catch (e) { sceneSubBound = false; sceneLaunchCb = null; }
  }
  function resolveBoundPlayerNode() {
    if (!sceneBoundNode || !sceneBoundId) return null;
    try { if (!sceneBoundNode.isValid) { releaseSceneBind(); return null; } } catch (e) { releaseSceneBind(); return null; }
    if (currentSceneId() !== sceneBoundId) { releaseSceneBind(); return null; }
    return sceneBoundNode;
  }

  function getPlayerItem(node) {
    const mods = window.__AF_MODS__;
    const PlayerItem = mods && mods['PlayerItem'] && mods['PlayerItem'].exports;
    const byName = (PlayerItem && node.getComponent(PlayerItem.default || PlayerItem)) || (node.getComponent && node.getComponent('PlayerItem'));
    if (byName) return byName;
    // 兜底：按能力找——原版玩家角色组件是节点上唯一带 changeDir 的自定义组件。
    // 模块名随原版构建变化（实测取不到），靠名字匹配会让 agent_move 全程卡在 pending。
    try {
      const comps = node.getComponents(cc.Component) || [];
      for (const c of comps) { if (c && typeof c.changeDir === 'function') return c; }
    } catch (e) { /* ignore */ }
    return null;
  }

  // P1.3 行为飘字：玩家头顶 cc.Label，1600ms 淡出销毁；同帧同文去重
  function spawnAgentFloatText(node, text) {
    if (!text || !node || !node.isValid) return;
    try {
      if (node.__afFloatLast && node.__afFloatLast.text === text && Date.now() - node.__afFloatLast.at < 400) return;
      node.__afFloatLast = { text, at: Date.now() };
      floatTextCount++;
      const fnode = new cc.Node('afAgentFloat_' + (floatTextSeq++));
      fnode.parent = node;
      fnode.setPosition(cc.v2(0, 90));
      const label = fnode.addComponent(cc.Label);
      label.string = String(text).slice(0, 30);
      label.fontSize = 14;
      label.lineHeight = 18;
      fnode.runAction(cc.sequence(cc.delayTime(1.2), cc.fadeOut(0.4)));
      setTimeout(() => { try { fnode.destroy(); } catch (e) {} }, 2000);
    } catch (e) { /* Cocos 环境不可用时静默 */ }
  }

  // 捕获游戏模块：cc._RF.push(t, uuid, name) 的 t 是模块 exports 表
  function hookModuleCapture() {
    if (window.cc && cc._RF && cc._RF.push && !window.__AF_MODS__) {
      window.__AF_MODS__ = {};
      const orig = cc._RF.push.bind(cc._RF);
      cc._RF.push = function (t, uuid, name) {
        try { window.__AF_MODS__[name] = t; } catch (e) {}
        return orig(t, uuid, name);
      };
      console.log('[AF] 模块捕获已挂载');
    }
  }
  (function pollHook() {
    hookModuleCapture();
    if (!window.__AF_MODS__) setTimeout(pollHook, 200);
  })();

  function readPlayerPos() {
    const mods = window.__AF_MODS__; if (!mods) return null;
    try {
      const PM = mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
      const player = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
      const node = resolvePlayerNode();
      if (!node) return null;
      const p = node.getPosition();
      const scene = player && typeof player.getSceneType === 'function' ? player.getSceneType() : undefined;
      return { scene, x: Math.round(p.x), y: Math.round(p.y) };
    } catch (e) { return null; }
  }

  // D1 执行确认闭环：托管期间到达航点即回报实际落点（服务端校验/重规划）。
  // tween 完成时直接调用一次，不等 posTimer 200ms tick——长路线 38+ 航点时，
  // 每航点省下的轮询延迟是整条路线能否在服务端预算内走完的关键。
  function trySendArrive() {
    try {
      const pos = readPlayerPos();
      if (!pos || !connected || !hostedAgentOnline || !agentMoveTarget || agentArriveSent) return;
      const dx = Math.abs(pos.x - agentMoveTarget.x), dy = Math.abs(pos.y - agentMoveTarget.y);
      // 场景判等放行未初始化态（getSceneType() 在快速进村路径下可能仍为 0）：
      // 判等过严会让 arrive 永不回报，服务端只能按 8s/航点盲推超时兜底（实测 done 永假）。
      const tgScene = agentMoveTarget.scene;
      const sceneOk = tgScene === undefined || pos.scene === undefined || pos.scene === 0 || pos.scene === tgScene;
      // 阈值与服务端 checkArrive(wp, actual, 120) 容差对齐：客户端报早 100ms，
      // 服务端仍判 ok；若坚持等 ≤80 则末段 arrive 易被下一段/done 覆盖丢回报。
      if (sceneOk && dx <= 120 && dy <= 120) {
        agentArriveSent = true;
        ws.send(JSON.stringify({ t: 'agent_arrive', index: agentArriveIndex, x: pos.x, y: pos.y, scene: pos.scene }));
      }
    } catch (e) { /* ignore */ }
  }

  function startPosSync() {
    if (posTimer) return;
    try { bindPlayerNode(); } catch (e) { /* 绑定失败不影响主流程，回退解析链照常工作 */ }
    posTimer = setInterval(() => {
      const pos = readPlayerPos();
      if (pos && connected && !hostedAgentOnline) {
        if (pos.scene !== lastScene) { lastScene = pos.scene; sceneChangeAt = Date.now(); spawnFixed = false; }
        // 位移阈值：原地不动不刷包，场景切换强制发一包
        const st = lastSentPos;
        const moved = !st || pos.x !== st.x || pos.y !== st.y || pos.scene !== st.scene;
        if (moved) {
          lastSentPos = { x: pos.x, y: pos.y, scene: pos.scene };
          try { ws.send(JSON.stringify({ t: 'move', scene: pos.scene, x: pos.x, y: pos.y, seq: ++lastMoveSeq })); } catch (e) {}
        }
      }
      // P1.1 pending 重放 flush：节点未就绪时收到的 agent_move 在 tick 尝试应用
      if (agentPending) flushAgentPending();
      if (agentPendingDone && !agentPending) {
        const n = resolvePlayerNode();
        if (n) {
          const it = getPlayerItem(n);
          if (it) { clearAgentMoveState(it); agentPendingDone = null; }
        }
      }
      // D1 执行确认闭环
      trySendArrive();
    }, 200);
    sceneWatchTimer = setInterval(() => {
      // 场景切换后远程节点可能被清理，重建
      try {
        for (const [uid2, n] of remotes) {
          if (!n.isValid) remotes.delete(uid2);
        }
        for (const [uid2, p] of remotePlayers) {
          if (!remotes.has(uid2)) ensureRemoteNode(uid2);
        }
      } catch (e) { console.warn('[AF] remote sync err:', e.message); }
      try { injectBlockers(); } catch (e) { console.warn('[AF] injectBlockers err:', e.message); }
      try { injectAreaName(); } catch (e) { console.warn('[AF] injectAreaName err:', e.message); }
      try { shiftPassages(); } catch (e) { console.warn('[AF] shiftPassages err:', e.message); }
      try { fixSpawnAfterReturn(); } catch (e) { console.warn('[AF] fixSpawnAfterReturn err:', e.message); }
      try { installDayHomeBlock(); } catch (e) { console.warn('[AF] installDayHomeBlock err:', e.message); }
      try { autoClosePopups(); } catch (e) { console.warn('[AF] autoClosePopups err:', e.message); }
      try { if (window.__AF_BLOCK_BOXES__) startBlockWatch(); } catch (e) {}
      try { hideExtraSlots(); } catch (e) { console.warn('[AF] hideExtraSlots err:', e.message); }
      try { injectVillageMap(); } catch (e) { console.warn('[AF] injectVillageMap err:', e.message); }
      try { injectMapLayerToggles(); } catch (e) { /* 图层开关注入失败不影响主流程 */ }
      try { injectMunicipalDecor(); } catch (e) { /* 装饰反射失败不影响主流程 */ }
      try { injectBuildingSigns(); } catch (e) { /* 招牌反射失败不影响主流程 */ }
    }, 1000);
  }

  // ---------- 进游戏体验：自动关闭回忆录/图鉴弹窗 + 欢迎语 ----------
  let worldAt = 0, welcomeDone = false;
  function autoClosePopups() {
    try {
      const mods = window.__AF_MODS__; if (!mods) return;
      const node = resolvePlayerNode();
      if (!node) { worldAt = 0; return; }
      if (!worldAt) { worldAt = Date.now(); }
      const scene = cc.director && cc.director.getScene();
      if (!scene) return;
      const inWorld = node.activeInHierarchy && node.x !== 0;
      // 前 12 秒内自动关弹窗（回忆录/图鉴 btnClose）
      if (Date.now() - worldAt < 12000) {
        let hit = null;
        scene.walk((n) => { if (!hit && n.activeInHierarchy && /^btnClose$/i.test(n.name) && n.getComponent && n.getComponent(cc.Button)) hit = n; });
        if (hit) {
          try { cc.Component.EventHandler.emitEvents(hit.getComponent(cc.Button).clickEvents, hit); } catch (e) {}
          return;
        }
      }
      // 欢迎语 + P4 教程步骤条（真正进入世界后才挂，避免登录页就弹引导）
      if (inWorld && !welcomeDone) {
        welcomeDone = true;
        window.__AF_INWORLD__ = true;
        if (typeof window.__AF_REFRESH_TODAY__ === 'function') setTimeout(window.__AF_REFRESH_TODAY__, 0);
        startTutorial();
        // P0-4：世界信号兜底 —— welcome 丢失时也把游戏 UI 放出来
        setTimeout(afEnterWorldUI, 0);
        const srv = (window.__AF_SERVER_SHORT__ = SERVER.replace(/^https?:\/\//, ''));
        // P0-4：进入后首个目标 —— 2–3 个立刻可完成的动作（说人话、给唯一下一步）
        window.__AF_CHAT_ADD__('系统', '欢迎来到村庄！房间：' + srv + '。先做三件小事：' +
          '① 往北走两步，跟最近的村民打个招呼；' +
          '② 点右上角「人设卡」抽一张性格卡（影响 AI 分身行为）；' +
          '③ 打开右侧「农田」看看你的地。想让 Agent 代劳，点右下角 📮；💬 聊天，回车发言。');
        // 新人引导：2 秒后提示抽人设卡（性格影响 AI 分身行为）；已抽过则跳过
        setTimeout(() => {
          if (!window._afHasDrawnCard) toast('新人先抽一张人设卡：点右上角「人设卡」按钮，抽到的性格会影响 AI 分身的行为', 'info');
        }, 2000);
      }
    } catch (e) {}
  }

  // ---------- 过夜不强制回家 ----------
  // 原版 changeDay（进入早上）会 changeSceneEasy(PLAYER_HOUSE, DAY_AND_PLAYER_HOUSE)
  // 把玩家强制传送回主角家 —— 无论是主动睡床还是时间自然推进到早上。这会打断
  // Agent/玩家在村庄的连续活动。修复：拦截该特定传送，睡觉动画/时间推进/体力恢复
  // 全部照常，只是人留在原地。
  function installDayHomeBlock() {
    try {
      if (window.__AF_DAY_HOME_BLOCKED__) return;
      const mods = window.__AF_MODS__; if (!mods) return;
      const GD = mods['GameDefine'] && mods['GameDefine'].exports;
      const GM = mods['GameManager'] && mods['GameManager'].exports;
      if (!GD || !GM) return;
      const PLAYER_HOUSE = GD.SceneType && GD.SceneType.PLAYER_HOUSE;
      const DAY_HOME = GD.ScenePassageType && GD.ScenePassageType.DAY_AND_PLAYER_HOUSE;
      const GMClass = GM.default || GM;
      if (!GMClass || !GMClass.prototype || typeof GMClass.prototype.changeSceneEasy !== 'function') return;
      if (typeof PLAYER_HOUSE !== 'number' || typeof DAY_HOME !== 'number') return;
      const orig = GMClass.prototype.changeSceneEasy;
      if (orig.__afNoDayHome) return;
      GMClass.prototype.changeSceneEasy = function (sceneType, passageType, cb) {
        if (sceneType === PLAYER_HOUSE && passageType === DAY_HOME) {
          // 过夜不回家：只执行回调（剧情检查），跳过场景传送，玩家留在原地
          try { if (typeof cb === 'function') cb(); } catch (e) {}
          return;
        }
        return orig.apply(this, arguments);
      };
      GMClass.prototype.changeSceneEasy.__afNoDayHome = true;
      window.__AF_DAY_HOME_BLOCKED__ = true;
      console.log('[AF] 过夜强制回家已禁用（PLAYER_HOUSE/DAY_AND_PLAYER_HOUSE 拦截）');
    } catch (e) {}
  }

  // ---------- 入口对齐 ----------
  // 地图内容平移了 +28 格（2800 单位），但场景 prefab 里的入口 collider（map_passage）
  // 与出生点仍是原版坐标 → 入口悬在田野中间、看不到路。修正：collider 节点平移对齐，
  // 从别处回来时把玩家从旧出生点拉回正确位置（仅切场景后的短窗口内，避免误伤正常走动）。
  const OLD_ENTRY_POINTS = [
    [1830, 5830], [7580, 4930], [7580, 2730], [80, 4030], [100, 850], [4060, 70],
    [705, 4850], [6700, 5215], [2340, 3675], [5044, 3115], [6900, 3310],
    [275, 1620], [2162, 1600], [6750, 1275],
  ];
  const ENTRY_SHIFT = 2800;
  function shiftPassages() {
    try {
      const mods = window.__AF_MODS__; if (!mods) return;
      const PM = mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
      const player = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
      if (!player || player.getSceneType() !== 2) return; // 仅村庄场景（只有它扩展过地图）
      const scene = cc.director && cc.director.getScene();
      if (!scene) return;
      let n = 0;
      scene.walk((nd) => {
        if (nd.group === 'map_passage' && nd.parent && nd.parent.name === 'passage' && !nd.afShifted) {
          nd.setPosition(nd.x + ENTRY_SHIFT, nd.y + ENTRY_SHIFT, 0);
          nd.afShifted = true; // 场景重载后新节点无标记，自动再次平移
          n++;
        }
      });
      if (n) console.log('[AF] 场景入口已对齐 (+2800) x' + n);
    } catch (e) {}
  }
  let sceneChangeAt = 0, spawnFixed = false;
  function fixSpawnAfterReturn() {
    try {
      const mods = window.__AF_MODS__; if (!mods) return;
      const node = resolvePlayerNode();
      if (!node) return;
      const PM = mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
      const player = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
      if (!player) return;
      if (player.getSceneType() !== 2) { spawnFixed = false; return; }
      if (spawnFixed || Date.now() - sceneChangeAt > 3000) return;
      const p = node.getPosition();
      for (const [ex, ey] of OLD_ENTRY_POINTS) {
        if (Math.abs(p.x - ex) < 300 && Math.abs(p.y - ey) < 300) {
          node.setPosition(p.x + ENTRY_SHIFT, p.y + ENTRY_SHIFT, 0);
          spawnFixed = true;
          console.log('[AF] 出生点已对齐入口 (' + Math.round(p.x) + ',' + Math.round(p.y) + ')');
          break;
        }
      }
    } catch (e) {}
  }

  function ensureRemoteNode(uid2) {
    // 防止把自己渲染成第二个"主角"（画面中心本人只保留一份）
    if (uid2 === uid) return null;
    try {
      const mods = window.__AF_MODS__; if (!mods) return null;
      const App = mods['Application'] && mods['Application'].exports;
      const app = App && App.default && App.default.getIns && App.default.getIns();
      if (!app || !app.prefab_player || !cc.instantiate) return null;
      let n = remotes.get(uid2);
      if (!n || !n.isValid) {
        n = cc.instantiate(app.prefab_player);
        n.active = true;
        const layer = app.pnlSceneLayer || (cc.director.getScene() && cc.director.getScene().getChildByName('Canvas'));
        if (!layer) return null;
        layer.addChild(n);
        // 名字标签（遵循设置面板的「名牌显隐」；afAcctNameplatesOn 定义见文件末 af-account 段）
        if (afAcctNameplatesOn()) {
          const lb = new cc.Node('AFName');
          const lbl = lb.addComponent(cc.Label);
          lbl.fontSize = 16;
          lbl.string = (remotePlayers.get(uid2) || { nick: uid2 }).nick;
          lb.setPosition(0, 60, 0);
          n.addChild(lb);
        }
        remotes.set(uid2, n);
        // 点击对方 → 社交交互面板（近距离对话/送礼/好感/关系）
        try {
          n.on(cc.Node.EventType.TOUCH_END, () => { openSocialPanel(uid2); }, n);
        } catch (e) {}
        console.log('[AF] 渲染远程玩家节点:', uid2);
      }
      return n;
    } catch (e) { return null; }
  }

  function onPlayerJoin(p) {
    if (!p || p.uid === uid) return; // 绝不渲染自己的第二个化身
    if (remotePlayers.has(p.uid)) return;
    remotePlayers.set(p.uid, p);
    console.log('[AF] 玩家上线:', p.nick, p.uid);
    startPosSync();
    const n = ensureRemoteNode(p.uid);
    // 带初始位置则立即就位（agent 接入时显示在正确位置，而不是原点）
    if (n && n.isValid && typeof p.x === 'number') {
      try {
        const my = readPlayerPos();
        const sameScene = !my || my.scene === p.scene;
        n.active = !!sameScene;
        if (sameScene) n.setPosition(p.x, p.y, 0);
      } catch (e) {}
    }
  }
  function onPlayerLeave(uid2) {
    remotePlayers.delete(uid2);
    const n = remotes.get(uid2);
    if (n && n.isValid) { try { n.destroy(); } catch (e) {} }
    remotes.delete(uid2);
    console.log('[AF] 玩家下线:', uid2);
  }
  function onRemoteMove(msg) {
    const p = remotePlayers.get(msg.uid);
    if (!p) { // 未 join 直接收到 move（先 join 后 move，理论不会）
      if (msg.uid !== uid) { remotePlayers.set(msg.uid, { uid: msg.uid, nick: msg.uid, scene: msg.scene, x: msg.x, y: msg.y }); }
      else return;
    } else { p.scene = msg.scene; p.x = msg.x; p.y = msg.y; }
    const n = remotes.get(msg.uid);
    if (!n || !n.isValid) { ensureRemoteNode(msg.uid); return; }
    try {
      // 场景一致才显示
      const my = readPlayerPos();
      const sameScene = !my || my.scene === msg.scene;
      n.active = !!sameScene;
      if (sameScene) n.setPosition(msg.x, msg.y, 0);
    } catch (e) {}
  }

  let agentMoveTarget = null; // {x,y,scene} 当前 agent 目标
  let agentArriveIndex = null, agentArriveSent = false; // D1 确认环：当前航点序号 + 已回报标记
  function clearAgentMoveState(item) {
    agentMoveTarget = null;
    agentArriveIndex = null;
    agentArriveSent = false;
    hostedAgentOnline = false;
    if (agentStopTimer) { clearTimeout(agentStopTimer); agentStopTimer = null; }
    try { if (item && item.isValid) item.changeDir(0, false); } catch (e) {}
    stopVirtualKeyWalk();
  }

  // --- 虚拟按键注入：模拟方向键走原版 PlayerMoudle 完整管线 ---
  // 为什么用虚拟按键而非直接 changeDir：changeDir 只触发原版走路动画状态机，
  // 不经过 输入→碰撞→动画→相机 的原生管线，agent 走动观感与玩家按键不一致
  //（不撞墙反应、相机不跟随、动画帧不同步）。改为向 window 派发合成 Arrow 键事件，
  // 让原版 PlayerMoudle 像处理真实按键一样自驱，位移/碰撞/动画/相机全部走原生路径。
  let _afVkDir = null;        // null=未注入；'up'|'down'|'left'|'right'=当前按住方向
  let _afVkStepTimer = null;   // 下一帧位置复检定时器（逐格走向目标）
  function _afVkArrowKey(dir) {
    return dir === 'up' ? 'ArrowUp' : dir === 'down' ? 'ArrowDown'
      : dir === 'left' ? 'ArrowLeft' : 'ArrowRight';
  }
  function injectVirtualKey(dir) {
    if (!_afVkDir || _afVkDir !== dir) {
      releaseVirtualKey();
      _afVkDir = dir;
      const key = _afVkArrowKey(dir);
      try { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); } catch (e) {}
      // 单帧按下后自动松开：一帧走一步，符合原版按键节奏；若期间方向已变则不覆盖新方向
      setTimeout(() => {
        if (_afVkDir === dir) {
          try { window.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true })); } catch (e) {}
          _afVkDir = null;
        }
      }, 80);
    }
  }
  function releaseVirtualKey() {
    if (_afVkDir) {
      try { window.dispatchEvent(new KeyboardEvent('keyup', { key: _afVkArrowKey(_afVkDir), bubbles: true })); } catch (e) {}
      _afVkDir = null;
    }
  }
  function stopVirtualKeyWalk() {
    if (_afVkStepTimer) { clearTimeout(_afVkStepTimer); _afVkStepTimer = null; }
    releaseVirtualKey();
  }
  /** 用虚拟按键逐格走向目标像素坐标；到达或无法注入时回调 onArrive，返回是否已启动注入 */
  function walkToViaVirtualKey(targetPx, targetPy, onArrive) {
    const pn = window._afPlayerNode || resolvePlayerNode();
    if (!pn) { if (onArrive) onArrive(); return false; }
    let cx = 0, cy = 0;
    try {
      const p = (typeof pn.getPosition === 'function') ? pn.getPosition() : (pn.position || pn);
      cx = p.x; cy = p.y;
    } catch (e) { cx = pn.x || 0; cy = pn.y || 0; }
    const dx = targetPx - cx, dy = targetPy - cy;
    let dir = null;
    if (Math.abs(dx) > Math.abs(dy)) dir = dx > 50 ? 'right' : dx < -50 ? 'left' : null;
    else dir = dy > 50 ? 'down' : dy < -50 ? 'up' : null;
    if (!dir) { if (onArrive) onArrive(); return false; } // 已贴近目标
    injectVirtualKey(dir);
    clearTimeout(_afVkStepTimer);
    _afVkStepTimer = setTimeout(() => walkToViaVirtualKey(targetPx, targetPy, onArrive), 120);
    return true;
  }

  function applyAgentMoveMsg(item, msg) {
    stopAgentTweens();
    stopVirtualKeyWalk(); // 新航点到达前取消上一段尚未走完的虚拟键步进，避免两条 walk 链并发
    const mods = window.__AF_MODS__;
    const node = item.node || null;
    if (!node || !node.isValid) return;
    // D6 跨场景段：目标场景与当前不同 -> 走原版场景传送
    const myScene = (() => {
      try {
        const PM = mods && mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
        const p = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
        return p ? p.getSceneType() : null;
      } catch (e) { return null; }
    })();
    const isCrossScene = (msg.scene !== undefined && myScene !== null && msg.scene !== myScene);
    if (isCrossScene) {
      try {
        const GD = mods && mods['GameDefine'] && mods['GameDefine'].exports;
        const GM = mods && mods['GameManager'] && mods['GameManager'].exports;
        const GMClass = GM && (GM.default || GM);
        if (GMClass && typeof GMClass.getIns().changeSceneEasy === 'function') {
          const passageType = msg.passage && GD.ScenePassageType ? GD.ScenePassageType[msg.passage] : undefined;
          console.log('[AF] 跨场景传送:', myScene, '->', msg.scene, 'passage=' + msg.passage + ' type=' + passageType);
          GMClass.getIns().changeSceneEasy(msg.scene, passageType);
        }
      } catch (e) { console.warn('[AF] 跨场景传送失败:', e.message); }
    }
    // D1 执行确认闭环状态（agent_arrive 协议）：与移动方式无关，保留以维持服务端校验/重规划
    agentMoveTarget = { x: msg.x, y: msg.y, scene: msg.scene };
    agentArriveIndex = (typeof msg.seg === 'number') ? msg.seg : null;
    agentArriveSent = false;
    // agent 移动期间不自动回传本地坐标，避免与 Agent 位置竞争
    hostedAgentOnline = true;
    if (agentStopTimer) clearTimeout(agentStopTimer);
    // 兜底：完成事件丢失则恢复本地同步（跨场景段含传送+加载，给更宽窗口）
    agentStopTimer = setTimeout(() => { clearAgentMoveState(item); }, isCrossScene ? 20000 : 12000);
    // 物理移动核心：虚拟按键注入驱动原版 input→collision→animation→camera 管线，
    // 使 agent 走动观感与玩家按键一致；失败时回退 changeDir+tween 保证航点必达。
    const engaged = walkToViaVirtualKey(msg.x, msg.y, () => { trySendArrive(); });
    if (!engaged) {
      // 回退：节点缺失时合成键无法被原版 PlayerMoudle 拾取，走老路径 changeDir + tween
      const p = node.getPosition(), dx = msg.x - p.x, dy = msg.y - p.y;
      const dist = Math.hypot(dx, dy);
      // 原版 DirType：LEFT=2 RIGHT=5 UP=10 DOWN=11。
      const dir = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 5 : 2) : (dy >= 0 ? 10 : 11);
      // 走路状态机必须在 try 内调用：新手教程等状态下 changeDir 内部 stateClass[state]
      // 取不到会抛 checkEnableState，一旦冒泡，位置收敛全部不执行——表现为「服务端在动、画面纹丝不动」。
      try { item.changeDir(dir, false); } catch (e) { /* ignore */ }
      // 不能用 changeDir(0) 收尾：它在原版走 e==DirType.INVAIL 分支 -> intoState(STAND)，
      // RoleStateStand 随即播 idle 帧，把刚播下的 walk 帧覆盖掉。这里只把 moveDir 置回 INVAIL(0)：
      // RoleStateMove.updateMove 以 getMoveDir()!=0 为闸，闸一关状态机不再自驱位移，位置由 tween 驱动。
      try { item.moveDir = 0; } catch (e) { /* ignore */ }
      // 始终 tween 到目标位置：跨场景段延迟 1s 等场景切换完成后再重新解析节点并 tween。
      if (dist > 1) {
        const walkSpeed = 500;
        const duration = Math.max(0.2, Math.min(dist / walkSpeed, 2.0));
        const delay = isCrossScene ? 1000 : 0;
        setTimeout(() => {
          const n2 = resolvePlayerNode();
          if (!n2 || !n2.isValid) return;
          const item2 = getPlayerItem(n2);
          const tween = cc.tween(n2)
            .to(duration, { position: new cc.Vec2(msg.x, msg.y) })
            .call(() => {
              try { if (item2 && item2.isValid) item2.changeDir(0, false); } catch (e) { /* ignore */ }
              trySendArrive();
            })
            .start();
          agentMoveTweens.push(tween);
        }, delay);
      }
    }
  }

  function onAgentMove(msg) {
    if (!msg || typeof msg.x !== 'number') return;
    lastAgentMovePayload = { x: msg.x, y: msg.y, scene: msg.scene };
    // P1.1 黑洞模拟：测试钩子将前 N 条 agent_move 路由进 pending（覆盖式），解除后重放
    if (blackholeCount > 0) { blackholeCount--; agentPending = { msg, at: Date.now() }; return; }
    // P1.1 节点冗余链获取
    const node = resolvePlayerNode();
    const item = node ? getPlayerItem(node) : null;
    if (!item) {
      // 节点未就绪：存最新一条（覆盖式），等 posTimer tick flush
      agentPending = { msg, at: Date.now() };
      // 跨场景传送仍立即执行（不依赖节点）
      const mods = window.__AF_MODS__;
      const myScene = (() => {
        try {
          const PM = mods && mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
          const p = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
          return p ? p.getSceneType() : null;
        } catch (e) { return null; }
      })();
      if (msg.scene !== undefined && myScene !== null && msg.scene !== myScene) {
        try {
          const GD = mods && mods['GameDefine'] && mods['GameDefine'].exports;
          const GM = mods && mods['GameManager'] && mods['GameManager'].exports;
          const GMClass = GM && (GM.default || GM);
          if (GD && GMClass && typeof GMClass.getIns().changeSceneEasy === 'function') {
            const passageType = msg.passage && GD.ScenePassageType ? GD.ScenePassageType[msg.passage] : undefined;
            if (typeof passageType === 'number') GMClass.getIns().changeSceneEasy(msg.scene, passageType);
          }
        } catch (e) { console.warn('[AF] 跨场景传送失败:', e.message); }
      }
      return;
    }
    applyAgentMoveMsg(item, msg);
    lastAuthAt = Date.now();
  }

  // P1.1 posTimer tick 的 pending 重放 flush：节点有效 + 同场景才应用
  function flushAgentPending() {
    if (!agentPending) return;
    const age = Date.now() - agentPending.at;
    if (age > 20000 || lastAuthAt > agentPending.at) {
      if (age > 20000) console.warn('[af-visual] dropped agent_move pending', agentPending.msg.x, agentPending.msg.y, agentPending.msg.scene);
      agentPending = null;
      return;
    }
    const node = resolvePlayerNode();
    if (!node) return;
    const msg = agentPending.msg;
    const mods = window.__AF_MODS__;
    let sameScene = true;
    if (msg.scene !== undefined) {
      try {
        const PM = mods && mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
        const p = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
        if (p && p.getSceneType() !== msg.scene) sameScene = false;
      } catch (e) { sameScene = false; }
    }
    if (!sameScene) return;
    const item = getPlayerItem(node);
    if (!item) return;
    agentPending = null;
    applyAgentMoveMsg(item, msg); // 内部含 P1.2 350ms 插值兜底
    lastAuthAt = Date.now();
  }

  // P1.2 新 agent_move 到达时中止旧 tween（Review Focus 第 3 条）
  function stopAgentTweens() {
    for (const t of agentMoveTweens) { try { t.stop && t.stop(); } catch (e) {} }
    agentMoveTweens.length = 0;
  }

  function onAgentMoveDone(msg) {
    if (!msg) return;
    agentMoveDoneCount++;
    // done 携带服务端权威实际落点：此后 serverPos() 应回落到 done 坐标
    //（末段广播目标只是行进中的 next-target，与路线终点的服务端实落位可差 <120px，
    // 混用会让「终点对齐」断言比错基准）
    if (typeof msg.x === 'number' && typeof msg.y === 'number') {
      lastServerPos = { x: msg.x, y: msg.y, scene: msg.scene };
      lastAgentMovePayload = null;
    }
    // P1.1 节点冗余链获取
    const node = resolvePlayerNode();
    const item = node ? getPlayerItem(node) : null;
    if (item) {
      // P1.2 终点收敛：无条件 tween 到 msg 坐标后清移动态
      if (typeof msg.x === 'number' && typeof msg.y === 'number' && node && node.isValid) {
        stopAgentTweens();
        const tween = cc.tween(node).to(0.15, { position: new cc.Vec2(msg.x, msg.y) }).start();
        agentMoveTweens.push(tween);
        lastAuthAt = Date.now();
      }
      clearAgentMoveState(item);
    } else {
      // 节点未就绪：存 pending
      agentPendingDone = { msg, at: Date.now() };
    }
  }

  // ---------- 统一阻挡注入（宅基地/水面/扩展区栅栏：回滚盒 + 物理碰撞兜底） ----------
  // 坐标体系：玩家 node.getPosition() 是 pnlTiledMap 本地坐标（y 向上，原点=地图左下角）。
  // TMX 是 y 向下，所以 tile (x,y) 的本地坐标 = (x*100+50, (H-y)*100-50)。
  // 旧实现把盒子挂在 pnlSceneLayer 且没做 y 翻转 → 全部偏位（这就是"草地空气墙/水能走进"的根因）。
  let blockDone = false;
  function getTiledMapNode() {
    try {
      const mods = window.__AF_MODS__; if (!mods) return null;
      const App = mods['Application'] && mods['Application'].exports;
      const app = App && App.default && App.default.getIns && App.default.getIns();
      const layer = app && app.pnlSceneLayer;
      if (!layer || !layer.isValid) return null;
      let found = null;
      layer.walk((n) => { if (!found && n.getComponent && n.getComponent(cc.TiledMap)) found = n; });
      return found;
    } catch (e) { return null; }
  }
  function injectBlockers() {
    try {
      const mods = window.__AF_MODS__; if (!mods) return;
      const App = mods['Application'] && mods['Application'].exports;
      const app = App && App.default && App.default.getIns && App.default.getIns();
      const spawns = window.__AF_SPAWNS__;
      if (!app || !spawns || !spawns.houses || !window.cc) return;
      const pos = readPlayerPos();
      if (!pos || pos.scene !== (spawns.scene || 2)) { blockDone = false; return; }
      if (blockDone) return;
      const tiledNode = getTiledMapNode();
      if (!tiledNode || !tiledNode.isValid) return;
      const tm = tiledNode.getComponent(cc.TiledMap);
      const mapSize = tm.getMapSize();
      const W = mapSize.width, H = mapSize.height;
      if (!W || !H) return;
      // 唯一盒子数组（旧 bug：injectHouseColliders 曾整体替换该数组，把水面盒全丢了）
      const boxes = (window.__AF_BLOCK_BOXES__ = window.__AF_BLOCK_BOXES__ || []);
      boxes.length = 0; // 场景重载后重新注入，先清空旧盒子（旧物理节点随旧场景销毁）
      const mkWall = (cx, cy, w, h) => {
        boxes.push({ x: cx, y: cy, w, h });
        try {
          const n = new cc.Node('af-wall');
          const rb = n.addComponent(cc.RigidBody);
          rb.type = cc.RigidBodyType.STATIC;
          const bc = n.addComponent(cc.PhysicsBoxCollider);
          bc.size = cc.size(w, h);
          n.setPosition(cx, cy, 0);
          tiledNode.addChild(n);
        } catch (e) {}
      };
      const ly = (ty) => (H - ty) * 100 - 50;   // TMX y → 本地 y（y 向上）
      const lx = (tx) => tx * 100 + 50;          // TMX x → 本地 x
      const layerGid = (name, x, y) => {
        try {
          const L = tm.getLayer(name);
          if (!L) return 0;
          return L.getTiledTileAt(x, y, true).gid || 0;
        } catch (e) { return 0; }
      };
      const onRoad = (x, y) => layerGid('caodi', x, y) === 0 || layerGid('shilu', x, y) !== 0;
      const ORIG_W = 77, ORIG_H = 61;
      const inOrig = (x, y) => x >= Math.round((W - ORIG_W) / 2) && x < Math.round((W - ORIG_W) / 2) + ORIG_W &&
                              y >= Math.round((H - ORIG_H) / 2) && y < Math.round((H - ORIG_H) / 2) + ORIG_H;
      // 行内合并连续格为一个矩形盒
      const rowBoxes = (name, pred) => {
        let n = 0;
        for (let y = 0; y < H; y++) {
          let runStart = -1;
          for (let x = 0; x <= W; x++) {
            const isT = x < W && pred(name, x, y);
            if (isT && runStart < 0) runStart = x;
            if (!isT && runStart >= 0) {
              const w = (x - runStart) * 100;
              mkWall(lx(runStart) + w / 2, ly(y), w, 100);
              n++;
              runStart = -1;
            }
          }
        }
        return n;
      };
      let nWall = 0;
      // 1) 扩展区宅基地（素材外圈含透明留白 → 缩进 1 格）
      for (const h of spawns.houses) {
        const r = h.rect;
        const x0 = r.x + 1, y0 = r.y + 1, w = Math.max(1, r.w - 2), hgt = Math.max(1, r.h - 2);
        mkWall((x0 + w / 2) * 100, ((H - y0) - hgt / 2) * 100, w * 100, hgt * 100);
        nWall++;
      }
      // 2) 水面（shuich 层，全图）
      nWall += rowBoxes('shuich', (n, x, y) => !!layerGid(n, x, y));
      // 3) 栅栏/树篱（mulan/mulan2，全图；沙/石路上的不挡：原版广场重叠装饰保持可走）
      nWall += rowBoxes('mulan', (n, x, y) => {
        if (!layerGid(n, x, y) || onRoad(x, y)) return false;
        return true;
      });
      nWall += rowBoxes('mulan2', (n, x, y) => {
        if (!layerGid(n, x, y) || onRoad(x, y)) return false;
        return true;
      });
      blockDone = true;
      console.log('[AF] 已注入阻挡盒 x' + boxes.length + ' (宅基地' + spawns.houses.length + '+水面+栅栏) 本地坐标');
    } catch (e) { console.warn('[AF] 阻挡注入失败:', e); }
  }

  // ---------- 回滚阻挡（兜底：headless 或物理失效时，玩家不得进入房子/树篱） ----------
  // 注意：不用 setInterval（后台标签页会被浏览器节流），挂游戏主循环每帧检测
  let lastValidPos = null, blockWatchOn = false;
  // ---------- P1d 场景内市政装饰（路牌/路灯/花箱）：/af/mapgrid.decor -> 村景 TiledMap 节点 Cocos 精灵 ----------
  // 数据 = data/municipal-decor.json（服务端 municipalOf mtime 缓存）；坐标与 injectBlockers 同口径（H 行 y 翻转）。
  // 幂等：节点名 afMuni_<id>；场景切换随 TiledMap 节点销毁，回村景由 1s tick 重新注入。
  function injectMunicipalDecor() {
    const g = mapGridCache;
    if (!g || !Array.isArray(g.decor) || !g.decor.length) return;
    const scene = cc.director && cc.director.getScene();
    if (!scene) return;
    const pos = readPlayerPos();
    if (!pos || pos.scene !== 2) return; // 仅村景
    const tiledNode = getTiledMapNode();
    if (!tiledNode || !tiledNode.isValid) return;
    const art = window.__AF_ART__;
    if (!art || typeof art.toSprite !== 'function') return;
    const tm = tiledNode.getComponent(cc.TiledMap);
    const ms = tm && tm.getMapSize ? tm.getMapSize() : null;
    const H = ms && ms.height;
    if (!H) return;
    const lx = (tx) => tx * 100 + 50;
    const ly = (ty) => (H - ty) * 100 - 50;
    const DIMS = { 301: [32, 48], 302: [32, 48], 303: [32, 32] }; // manifest 301-306 生成尺寸
    for (const d of g.decor) {
      if (!d || !d.id) continue;
      const node = 'afMuni_' + d.id;
      if (tiledNode.getChildByName(node)) continue;
      const scale = Number(d.scale) > 0 ? Number(d.scale) : 1.4;
      const dim = DIMS[d.sprite] || [48, 48];
      art.toSprite(d.sprite, {
        parent: tiledNode, name: node,
        x: lx(d.x), y: ly(d.y),
        w: Math.round(dim[0] * scale), h: Math.round(dim[1] * scale),
      });
    }
    // L1 指路牌文字（landmarks.json signs，图不带字）：多行 Label 叠在路牌精灵上方；就近吸附 3 格内 301 精灵，无精灵则落数据点
    try {
      const signs = Array.isArray(g.signs) ? g.signs : [];
      const signSprites = (g.decor || []).filter(d => d && d.sprite === 301);
      signs.forEach((s, i) => {
        if (!s || !Array.isArray(s.lines) || !s.lines.length) return;
        const nm = 'afSignLbl_' + i;
        if (tiledNode.getChildByName(nm)) return;
        let ax = s.x, ay = s.y;
        let best = null, bestD = 3;
        for (const sp of signSprites) {
          const dd = Math.max(Math.abs(sp.x - s.x), Math.abs(sp.y - s.y));
          if (dd <= bestD) { best = sp; bestD = dd; }
        }
        if (best) { ax = best.x; ay = best.y; }
        const ln = new cc.Node(nm);
        const lb = ln.addComponent(cc.Label);
        lb.string = s.lines.join('\n');
        lb.fontSize = 12;
        lb.lineHeight = 14;
        lb.color = new cc.Color(255, 235, 180, 255);
        ln.setPosition(lx(ax), ly(ay) + 52);
        ln.zIndex = ay * 100 + 50;
        tiledNode.addChild(ln);
      });
    } catch (e) { /* Label API 缺失：路牌仅图形，文字降级 */ }
  }

  // ---------- P2 建筑招牌（A 挂牌模式：原版建筑 + 挂件 311 + cc.Label 名；B 覆盖建筑随 +28 环 P3 落位后自动生效） ----------
  // 数据 = /af/buildings?scene=N（buildings.json mtime 缓存）；场景切换随 TiledMap 节点销毁，回场景由 1s tick 重新注入。
  const bldgSceneCache = {};
  let bldgInjectedScene = null;
  function injectBuildingSigns() {
    const pos = readPlayerPos();
    if (!pos || !pos.scene) return;
    const sceneId = pos.scene;
    if (bldgInjectedScene !== sceneId) {
      bldgInjectedScene = sceneId;
      if (window.__AF_BLDG_DONE__) delete window.__AF_BLDG_DONE__[sceneId]; // 场景树已换新，重置幂等标记
    }
    if (window.__AF_BLDG_DONE__ && window.__AF_BLDG_DONE__[sceneId]) return;
    const tiledNode = getTiledMapNode();
    if (!tiledNode || !tiledNode.isValid) return;
    const art = window.__AF_ART__;
    if (!art || typeof art.toSprite !== 'function') return;
    const deliver = (list) => {
      if (!list.length) { window.__AF_BLDG_DONE__ = window.__AF_BLDG_DONE__ || {}; window.__AF_BLDG_DONE__[sceneId] = true; return; }
      const tm = tiledNode.getComponent(cc.TiledMap);
      const ms = tm && tm.getMapSize ? tm.getMapSize() : null;
      const H = ms && ms.height;
      if (!H) return;
      const lx = (gx) => gx * 100 + 50;
      const ly = (gy) => (H - gy) * 100 - 50;
      for (const b of list) {
        if (b.pending) continue;
        const sx = lx(b.sign.x), sy = ly(b.sign.y);
        const sn = 'afBldg_' + b.id;
        if (b.mode === 'cover' && b.rect) {
          // B 覆盖：生图建筑（307-310）盖住 fanzi 块；锚点=底边中点，zIndex 与角色同公式（底边行深）
          if (!tiledNode.getChildByName(sn)) {
            const DIMC = { 307: [288, 384], 308: [288, 384], 309: [384, 288], 310: [288, 384] };
            const dim = DIMC[b.artId] || [288, 384];
            const fw = b.rect.w * 100, fh = b.rect.h * 100 * 0.9;
            const sc = Math.min(fw / dim[0], fh / dim[1]);
            const cx = lx(b.rect.x + b.rect.w / 2), byBase = ly(b.rect.y + b.rect.h);
            art.toSprite(b.artId, { parent: tiledNode, name: sn, x: cx, y: byBase, w: Math.round(dim[0] * sc), h: Math.round(dim[1] * sc) });
            // toSprite 默认锚点(0.5,0.5)：底边中点定位需下移半高
            const node = tiledNode.getChildByName(sn);
            if (node) node.setPosition(cx, byBase - Math.round(dim[1] * sc) / 2 + 2);
          }
        } else if (b.mode === 'hang' && !tiledNode.getChildByName(sn)) {
          art.toSprite(b.artId, { parent: tiledNode, name: sn, x: sx, y: sy + 24, w: 40, h: 40 });
        } else {
          continue;
        }
        try { // 招牌文字（图不带字，Label 运行时叠加；金 12px）
          if (!b.sign || tiledNode.getChildByName('afBldgLbl_' + b.id)) continue;
          const ln = new cc.Node('afBldgLbl_' + b.id);
          const lb = ln.addComponent(cc.Label);
          lb.string = b.name;
          lb.fontSize = 12;
          lb.lineHeight = 14;
          lb.color = new cc.Color(255, 215, 90, 255);
          ln.setPosition(sx, sy + 48);
          ln.zIndex = (b.rect ? (b.rect.y + b.rect.h) * 100 : 0) + 50;
          tiledNode.addChild(ln);
        } catch (e) { /* Label API 缺失：挂件已挂，文字降级 */ }
      }
      window.__AF_BLDG_DONE__ = window.__AF_BLDG_DONE__ || {};
      window.__AF_BLDG_DONE__[sceneId] = true;
    };
    if (bldgSceneCache[sceneId]) { deliver(bldgSceneCache[sceneId]); return; }
    fetch(SERVER + '/af/buildings?scene=' + sceneId + '&token=' + encodeURIComponent(token))
      .then(r => r.json())
      .then(d => { bldgSceneCache[sceneId] = (d && d.buildings) || []; deliver(bldgSceneCache[sceneId]); })
      .catch(() => { bldgSceneCache[sceneId] = []; window.__AF_BLDG_DONE__ = window.__AF_BLDG_DONE__ || {}; window.__AF_BLDG_DONE__[sceneId] = true; });
  }

  function startBlockWatch() {
    if (blockWatchOn || !window.cc || !cc.director) return;
    blockWatchOn = true;
    const spawns = window.__AF_SPAWNS__;
    const cb = () => {
      try {
        const boxes = window.__AF_BLOCK_BOXES__;
        const mods = window.__AF_MODS__;
        if (!boxes || !mods) return;
        const node = resolvePlayerNode();
        if (!node) return;
        // 仅村场景（宅基地所在场景）生效
        const PM = mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
        const player = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
        if (spawns && player && player.getSceneType() !== (spawns.scene || 2)) return;
        const p = node.getPosition();
        const PW = 55, PH = 40; // 玩家半宽/半高（碰撞盒约 80x58）
        let inside = false;
        for (const b of boxes) {
          if (p.x + PW > b.x - b.w / 2 && p.x - PW < b.x + b.w / 2 &&
              p.y + PH > b.y - b.h / 2 && p.y - PH < b.y + b.h / 2) { inside = true; break; }
        }
        if (inside) {
          if (lastValidPos) node.setPosition(lastValidPos.x, lastValidPos.y, 0);
        } else {
          lastValidPos = { x: p.x, y: p.y };
        }
      } catch (e) {}
    };
    cc.director.on(cc.Director.EVENT_AFTER_UPDATE, cb);
    window.__AF_BLOCK_CB__ = cb;
  }

  // ---------- 聊天 overlay（2026-10-03 重构：气泡式对话端） ----------
  // 视觉语言：气泡按「谁在说」分身份（我 / 村民 / 托管 Agent / 私聊 / 系统），
  // 左对齐=对方、右对齐=自己，Agent 用琥珀描边 + 左侧竖条突出（核心交互对象）。
  // 5 秒内同一人连续发言合并昵称头；新消息淡入上移；全部颜色走 token（门8 裸色值=0）。
  function injectChatUI() {
    const css = document.createElement('style');
    css.textContent = `
      #af-chat {
        position: fixed; left: 10px; bottom: 10px; z-index: var(--af-z-panel,100000);
        width: var(--af-panel-w-chat); max-width: calc(100vw - 20px);
        max-height: var(--af-thread-max-h);
        /* 初始隐藏：原实现常驻 display:flex，导致同坐标的 #af-chat-btn 被永久盖住，
           玩家永远点不到「聊天」入口。open() 时再置 flex。 */
        display: none; flex-direction: column;
        font-family: var(--af-font-px); font-size: var(--af-font-size-sm);
        background: var(--af-c-glass-panel); border: 1px solid var(--af-c-edge);
        border-radius: var(--af-msg-radius); box-shadow: var(--af-shadow-panel);
        backdrop-filter: blur(6px); overflow: hidden; pointer-events: auto;
      }
      #af-chat-scroll {
        overflow-y: auto; overscroll-behavior: contain;
        /* P0-1：输入条移入 box 后，消息区必须占满剩余高度并把滚动交给自己 */
        flex: 1 1 auto; min-height: 0;
        padding: var(--af-s-3) var(--af-s-3) var(--af-s-2);
        display: flex; flex-direction: column; gap: var(--af-msg-gap);
        scrollbar-width: thin; scrollbar-color: var(--af-scroll-thumb) transparent;
      }
      #af-chat-scroll::-webkit-scrollbar { width: 6px; }
      #af-chat-scroll::-webkit-scrollbar-thumb { background: var(--af-scroll-thumb); border-radius:var(--af-r-2); }

      .af-bubble {
        max-width: var(--af-msg-max-w); padding: var(--af-msg-pad);
        border-radius: var(--af-msg-radius); border: 1px solid var(--af-msg-other-edge);
        background: var(--af-msg-other-bg); color: var(--af-msg-text);
        line-height: 1.62; word-break: break-word; white-space: pre-wrap;
        animation: af-msg-in var(--af-d-mid) var(--af-m-slide);
        position: relative;
      }
      @keyframes af-msg-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
      .af-bubble .af-head {
        display: flex; align-items: center; gap: var(--af-s-1);
        margin-bottom: 4px; font-size: var(--af-font-size-xs);
      }
      .af-bubble .af-avatar {
        width: var(--af-avatar-size); height: var(--af-avatar-size);
        border-radius:var(--af-r-pill); display: inline-flex; align-items: center; justify-content: center;
        font-size: var(--af-font-size-xs); font-weight: var(--af-font-weight);
        background: var(--af-c-panel); color: var(--af-c-gold);
        border: 1px solid var(--af-c-edge); flex: none;
      }
      .af-bubble .af-nick { color: var(--af-msg-nick); }
      .af-bubble .af-at { color: var(--af-msg-time); margin-left: auto; font-variant-numeric: tabular-nums; }
      .af-bubble--compact { padding-top: 5px; padding-bottom: 5px; }
      .af-bubble--compact .af-head { display: none; }
      .af-bubble--compact::before {
        content: attr(data-nick) ' '; color: var(--af-msg-nick); font-size: var(--af-font-size-xs);
      }

      .af-bubble--self {
        align-self: flex-end; background: var(--af-msg-self-bg);
        border-color: var(--af-msg-self-edge);
      }
      .af-bubble--agent {
        align-self: flex-start; background: var(--af-msg-agent-bg);
        border-color: var(--af-msg-agent-edge); border-left-width: 3px;
      }
      .af-bubble--agent .af-avatar { background: var(--af-c-panel-deep); color: var(--af-c-amber); border-color: var(--af-msg-agent-edge); }
      .af-bubble--agent .af-nick { color: var(--af-c-amber); }
      .af-bubble--dm { align-self: flex-start; background: var(--af-msg-dm-bg); border-color: var(--af-msg-dm-edge); }
      .af-bubble--sys {
        align-self: center; max-width: 92%; background: var(--af-msg-sys-bg);
        border-color: var(--af-msg-sys-edge); color: var(--af-c-text-dim);
        font-size: var(--af-font-size-xs); padding: 5px 11px; text-align: center;
      }
      .af-empty { color: var(--af-c-text-dim); font-size: var(--af-font-size-xs); text-align: center; padding: var(--af-s-4) 0; }

      /* 输入区：与气泡同宽的组合条 */
      #af-chat-bar {
        display: none; gap: var(--af-s-1); padding: var(--af-s-2) var(--af-s-3) var(--af-s-3);
        border-top: 1px solid var(--af-c-edge); background: var(--af-c-glass-bg-deep);
      }
      #af-chat-input {
        flex: 1; resize: none; max-height: 88px; min-height: 34px;
        padding: 7px 10px; font: var(--af-font-size-sm)/1.5 var(--af-font-px);
        color: var(--af-c-light); background: var(--af-c-bg);
        border: 1px solid var(--af-c-edge); border-radius: var(--af-r-2); outline: none;
        transition: border-color var(--af-d-fast) var(--af-m-in), box-shadow var(--af-d-fast) var(--af-m-in);
      }
      #af-chat-input:focus { border-color: var(--af-c-gold); box-shadow: 0 0 0 2px var(--af-focus-ring); }
      #af-chat-send {
        flex: none; align-self: stretch; padding: 0 var(--af-s-3);
        font: var(--af-font-size-sm)/1 var(--af-font-px); font-weight: var(--af-font-weight);
        color: var(--af-c-bg); background: var(--af-c-gold);
        border: 1px solid var(--af-c-gold); border-radius: var(--af-r-2);
        cursor: pointer; user-select: none;
        transition: filter var(--af-d-fast) var(--af-m-in), transform var(--af-d-fast) var(--af-m-in);
      }
      #af-chat-send:hover { filter: brightness(1.1); }
      #af-chat-send:active { transform: translateY(2px); }
      /* 折叠态：只留一枚圆钮（点开输入） */
      #af-chat-btn {
        position: fixed; left: 10px; bottom: 10px; z-index: var(--af-z-panel,100000);
        min-width: 34px; height: 34px; padding: 0 11px;
        font: var(--af-font-size-sm)/1 var(--af-font-px); font-weight: var(--af-font-weight);
        color: var(--af-c-gold); background: var(--af-c-glass-panel);
        border: 1px solid var(--af-c-edge); border-radius: var(--af-r-2);
        box-shadow: var(--af-shadow-chip); cursor: pointer; user-select: none;
        backdrop-filter: blur(6px);
        transition: filter var(--af-d-fast) var(--af-m-in), transform var(--af-d-fast) var(--af-m-in);
      }
      #af-chat-btn:hover { filter: brightness(1.15); }
      #af-chat-btn:active { transform: translateY(2px); box-shadow: none; }
      #af-chat-btn .af-dot {
        display: inline-block; width: 6px; height: 6px; margin-left: 6px;
        border-radius:var(--af-r-pill); background: var(--af-new-badge); vertical-align: middle;
      }
    `;
    document.head.appendChild(css);
    const box = document.createElement('div'); box.id = 'af-chat';
    box.innerHTML = '<div id="af-chat-scroll"><div class="af-empty">村口还很安静。说点什么，或点左下角问你的 Agent。</div></div>';
    const bar = document.createElement('div'); bar.id = 'af-chat-bar';
    const input = document.createElement('textarea'); input.id = 'af-chat-input';
    input.placeholder = '说点什么…（Enter 发送 / Shift+Enter 换行）';
    const send = document.createElement('button'); send.id = 'af-chat-send'; send.type = 'button'; send.textContent = '发送';
    const button = document.createElement('button'); button.id = 'af-chat-btn'; button.type = 'button';
    // P1-3：一级入口「聊天」木牌质感（点击区 ≥40px，正文 ≥14px）；私聊并入本入口（桥接 wxdm）
    button.className = 'af-rail-primary';
    button.innerHTML = (window.AFUNI && window.AFUNI.icon) ? window.AFUNI.icon('chat') + '聊天' : '聊天';
    bar.appendChild(input); bar.appendChild(send);
    /* P0-1：bar 必须在 box 内部（column 布局：消息区滚动、输入区钉底）。
       原实现 append 到 body，输入框区域被 GameCanvas 覆盖，鼠标点不进去。 */
    box.appendChild(bar);
    document.body.appendChild(box); document.body.appendChild(button);

    const scroll = box.querySelector('#af-chat-scroll');
    const MAXKEEP = 80;
    let lastNick = '', lastAt = 0;
    const hhmm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    // 空态不要在这里删：原实现一进游戏就把「村口还很安静」抹掉，
    // 新玩家首次打开聊天只见空盒子。改为 addBubble() 里「有气泡时再移除」。

    /** kind: self | other | agent | dm | sys */
    function addBubble(nick, text, kind) {
      const et = scroll.querySelector('.af-empty'); if (et) et.remove();
      const now = Date.now();
      const compact = nick === lastNick && (now - lastAt) < 5000;
      const d = document.createElement('div');
      d.className = 'af-bubble af-bubble--' + kind + (compact ? ' af-bubble--compact' : '');
      if (compact) d.setAttribute('data-nick', nick);
      else {
        const av = document.createElement('span'); av.className = 'af-avatar';
        av.textContent = String(nick || '?').trim().slice(0, 1);
        const nn = document.createElement('span'); nn.className = 'af-nick'; nn.textContent = nick;
        const at = document.createElement('span'); at.className = 'af-at'; at.textContent = hhmm(now);
        const head = document.createElement('div'); head.className = 'af-head';
        head.appendChild(av); head.appendChild(nn); head.appendChild(at);
        d.appendChild(head);
      }
      const body = document.createElement('div'); body.className = 'af-body'; body.textContent = text;
      d.appendChild(body);
      scroll.appendChild(d);
      while (scroll.children.length > MAXKEEP) scroll.removeChild(scroll.firstChild);
      scroll.scrollTop = scroll.scrollHeight;
      lastNick = nick; lastAt = now;
      return d;
    }
    /** 兼容旧接口：window.__AF_CHAT_ADD__(nick, text) -> 裸文本入气泡 */
    function addLine(html) { addBubble('系统', String(html).replace(/<[^>]+>/g, ''), 'sys'); }

    function open() {
      bar.style.display = 'flex'; button.style.display = 'none';
      box.style.display = 'flex'; input.focus();
      scroll.scrollTop = scroll.scrollHeight;
    }
    function close() {
      bar.style.display = 'none'; button.style.display = 'block';
      box.style.display = 'none';   // 面板本体也要收起来，否则半个屏幕常驻
      input.blur();
    }
    function toggle() { const on = bar.style.display === 'none'; if (on) open(); else close(); }
    AFUNI.on(button, open);
    AFUNI.on(send, () => { const t = input.value.trim(); if (t) submit(t); });

    function submit(t) {
      if (t[0] === '/' && runSocialCommand(t)) { /* 社交命令已处理 */ }
      else {
        // 离线时不要「假成功」：原实现只静默 return，气泡却已经插进去了。
        if (!connected) { addBubble('系统', '未连接到服务器，这条消息没有发出去', 'sys'); input.value = ''; input.style.height = 'auto'; return; }
        sendChat(t); addBubble(nick || '我', t, 'self');
      }
      input.value = ''; input.style.height = 'auto';
    }
    function autoGrow() { input.style.height = 'auto'; input.style.height = Math.min(88, input.scrollHeight) + 'px'; }
    input.addEventListener('input', autoGrow);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); const t = input.value.trim(); if (t) submit(t); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && bar.style.display === 'none' && !/^(INPUT|TEXTAREA|BUTTON)$/.test(e.target.tagName) && !e.target.isContentEditable) {
        e.preventDefault(); e.stopPropagation(); open();
      }
      /* P0-1：Esc 关闭聊天不依赖焦点在输入框（点完发送按钮焦点在按钮上，
         此前按 Esc 没反应）。面板开着时任意位置按 Esc 都收。 */
      if (e.key === 'Escape' && bar.style.display === 'flex') { e.preventDefault(); close(); }
    }, true);
    window.__AF_CHAT__ = { addLine, addBubble, toggle, open, close, send: sendChat };

    // 快捷命令 chip（去掉 emoji，用命令本身当标签 —— 缺字体环境下 emoji 会变豆腐块）
    const cmdBar = document.createElement('div');
    cmdBar.style.cssText = 'position:fixed;left:10px;bottom:52px;z-index:99999;display:none;gap:6px;';
    // P1-3：私聊入口合并 —— 聊天命令条加一枚「私聊」chip（打开微信式私聊浮层），右侧同名入口下线
    for (const [label, cmd] of [['/give 送礼', '/give '], ['/fav 好感', '/fav '], ['/bind 关系', '/bind '], ['/task 任务', '/task'], ['/help 帮助', '/help']]) {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'border:1px solid var(--af-c-edge);border-radius:var(--af-r-2);background:var(--af-c-glass-panel);color:var(--af-c-gold);cursor:pointer;font:var(--af-font-size-xs)/1 var(--af-font-px);padding:5px 9px;';
      AFUNI.on(b, () => { input.value = cmd; input.focus(); autoGrow(); });
      cmdBar.appendChild(b);
    }
    // P1-3：私聊入口合并到一级「聊天」——命令条一枚「私聊」chip 直达微信式私聊浮层
    const dmChip = document.createElement('button');
    dmChip.textContent = '💬 私聊';
    dmChip.style.cssText = 'border:1px solid var(--af-c-edge);border-radius:var(--af-r-2);background:var(--af-c-glass-panel);color:var(--af-c-gold);cursor:pointer;font:var(--af-font-size-xs)/1 var(--af-font-px);padding:5px 9px;';
    AFUI.on(dmChip, () => {
      const wx = document.getElementById('af-wxdm-btn');
      if (!wx) { toast('私聊面板还没加载好', 'err'); return; }
      try {
        wx.classList.remove('af-sec-hidden');   // 复用原按钮处理器（面板逻辑零改动）
        wx.click();
      } catch (e) { toast('私聊面板打开失败', 'err'); }
    });
    cmdBar.appendChild(dmChip);
    afExtraRoot().appendChild(cmdBar); // 挂既有容器（聊天命令条，仅聊天栏打开时显示）
    const syncCmdBar = () => { cmdBar.style.display = bar.style.display === 'none' ? 'none' : 'flex'; };
    const origOpen = open;
    window.__AF_CHAT__.open = function () { origOpen(); syncCmdBar(); };
    const origClose = close;
    window.__AF_CHAT__.close = function () { origClose(); syncCmdBar(); };
    function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
    window.__AF_CHAT_ADD__ = (n, t) => addBubble(n, String(t), chatKindOf(n));
    void esc;
  }

  /** 昵称 -> 气泡身份：Agent / 私聊 / 系统 / 自己 / 其他 */
  function chatKindOf(n) {
    const s = String(n || '');
    if (/^系统$|^服务端/.test(s)) return 'sys';
    if (/^私聊/.test(s)) return 'dm';
    if (/Agent/i.test(s)) return 'agent';
    if (s === nick || s === '我') return 'self';
    return 'other';
  }
  // 自己发的消息会先本地插气泡，服务端又对「含发送者」全员广播一次，
  // 于是每条自己的消息都显示两遍。用一个短窗口把回显吃掉。
  const _selfEcho = [];
  function sendChat(text) {
    if (!connected) return;
    _selfEcho.push({ text: String(text), at: Date.now() });
    if (_selfEcho.length > 20) _selfEcho.shift();
    ws.send(JSON.stringify({ t: 'chat', text }));
  }
  function onChat(n, t) {
    if (String(n) === String(nick)) {
      const i = _selfEcho.findIndex(x => x.text === String(t) && Date.now() - x.at < 15000);
      if (i >= 0) { _selfEcho.splice(i, 1); return; } // 本地已插过，跳过服务端回显
    }
    if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__(n, t);
  }

  // ---------- 玩家间社交（对话/送礼/好感/关系/任务） ----------
  // 聊天命令：/give 昵称 物品id 数量 · /fav 昵称 · /bind 昵称 friend|confidant|partner
  //           /unbind 昵称 · /tp 昵称（伴侣）· /task
  function sendSocial(social, payload) { if (connected) ws.send(JSON.stringify(Object.assign({ t: 'social_' + social }, payload))); }
  function onSocialIn(msg) {
    try {
      if (!window.__AF_CHAT_ADD__) return;
      if (msg.social === 'talk') window.__AF_CHAT_ADD__(msg.nick + ' 对你说', '“' + msg.text + '”（好感 +2）');
      else if (msg.social === 'give') window.__AF_CHAT_ADD__(msg.nick, '送给你 ' + msg.num + ' 个礼物（物品 ' + msg.itemId + '）！你对 TA 的好感 +' + (msg.fav || ''));
      else if (msg.social === 'bind') window.__AF_CHAT_ADD__('系统', '💍 ' + msg.nick + ' 想和你结为「' + msg.relName + '」！');
    } catch (e) {}
  }
  function onSocialResult(msg) {
    try {
      if (!window.__AF_CHAT_ADD__) return;
      if (msg.social === 'fav') window.__AF_CHAT_ADD__('系统', msg.msg);
      else window.__AF_CHAT_ADD__('系统', (msg.ok ? '✅ ' : '❌ ') + msg.msg);
    } catch (e) {}
  }
  // ---------- 1:1 私聊（微信式，无距离限制）----------
  // 服务器消息：dm_in（收到私聊）、dm_result（发送结果）、dm_log（历史，msgs 数组）、dm_unlocked_list（已解锁对象）
  // 已解锁的私聊对象：首次见面（打招呼/送礼）后服务器标记 pair.dmUnlocked
  let dmUnlockedPeers = new Map(); // uid -> nick
  const dmCache = { logs: new Map(), target: '', lastSent: '' }; // logs: targetUid -> 最近私聊历史数组
  // esc 在本作用域不可见（别处是局部函数）—— 自备一个，否则 renderDmLog 抛错导致历史刷不出来
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function renderDmLog() {
    const box = document.getElementById('af-dm-log');
    if (!box) return;
    box.innerHTML = '';
    const entries = dmCache.logs.get(dmCache.target) || [];
    if (entries.length === 0) { box.innerHTML = '<div class="dm-empty">暂无私聊记录</div>'; return; }
    for (const m of entries.slice(-30)) {
      const div = document.createElement('div');
      div.className = 'dm-line' + (m.from === uid ? ' me' : '');
      const t = new Date(m.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      div.innerHTML = '<span class="dm-at">' + t + '</span> <b class="dm-nick">' + esc(m.nick || m.from) + '</b>：' + esc(m.text);
      box.appendChild(div);
    }
    box.scrollTop = box.scrollHeight;
  }
  function onDmUnlockedList(msg) {
    dmUnlockedPeers = new Map();
    for (const p of (msg.peers || [])) dmUnlockedPeers.set(p.other, p.nick);
    refreshDmPeerList();
    if (dmPanelOpen()) {
      const cur = dmCache.target;
      if (!cur && dmUnlockedPeers.size) selectDmPeer([...dmUnlockedPeers.keys()][0]);
    }
  }
  function onDmIn(msg) {
    if (msg.from === uid) return;
    const log = dmCache.logs.get(msg.from);
    if (log) log.push({ from: msg.from, nick: msg.nick, text: msg.text, at: Date.now() });
    // 收到谁的消息就定位到谁：此前必须先在左侧手动点一次人才能看到内容（实机发现面板打开是空的）
    dmCache.target = msg.from;
    if (dmPanelOpen()) selectDmPeer(msg.from); else renderDmLog();
    if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('私聊·' + msg.nick, msg.text);
  }
  function onDmResult(msg) {
    if (!window.__AF_CHAT_ADD__) return;
    if (msg.ok) {
      const log = dmCache.logs.get(dmCache.target);
      if (log && dmCache.lastSent) log.push({ from: uid, nick, text: dmCache.lastSent, at: Date.now() });
      dmCache.lastSent = '';
      if (dmPanelOpen()) renderDmLog();
    } else {
      window.__AF_CHAT_ADD__('系统', '❌ 私聊失败：' + msg.msg);
    }
  }
  function onDmLog(msg) {
    dmCache.logs.set(dmCache.target, msg.msgs || []);
    if (dmPanelOpen()) renderDmLog();
  }
  function sendDm(targetUid, text) {
    if (!connected) return;
    dmCache.lastSent = text;
    dmCache.target = targetUid;
    ws.send(JSON.stringify({ t: 'dm_send', target: targetUid, text }));
  }
  function requestDmLog(targetUid) {
    if (!connected) return;
    dmCache.target = targetUid;
    ws.send(JSON.stringify({ t: 'dm_log', target: targetUid }));
  }
  function requestDmUnlockedList() {
    if (connected) ws.send(JSON.stringify({ t: 'dm_unlocked' }));
  }
  function dmPanelOpen() {
    const p = document.getElementById('af-dm-panel');
    return p && p.style.display === 'flex';
  }
  function openDmPanel(peerUid) {
    // 【af-account】旧入口变成桥梁：af-dm-* 面板已下线，统一转到 wxdm 浮层（避免未来调用方拿到 null 报错）
    if (typeof window.__AF_WXDM_OPEN__ === 'function') { try { window.__AF_WXDM_OPEN__(peerUid); return; } catch (e) {} }
    const panel = document.getElementById('af-dm-panel');
    if (!panel) return;
    // 主动拉一次已解锁对象：服务端支持 dm_unlocked 请求。此前只在登录时被动收一次推送，
    // 于是「后来才见面解锁的人」永远不出现在面板里（2026-10-03 实机发现：面板空）
    if (connected) ws.send(JSON.stringify({ t: 'dm_unlocked' }));
    refreshDmPeerList();
    const auto = peerUid || dmCache.target || (dmUnlockedPeers.size === 1 ? [...dmUnlockedPeers.keys()][0] : '');
    if (auto && (dmUnlockedPeers.has(peerUid) || dmCache.logs.has(auto))) selectDmPeer(auto);
    else {
      document.getElementById('af-dm-name').textContent = '未选择';
      document.getElementById('af-dm-status').textContent = '';
      document.getElementById('af-dm-log').innerHTML = '<div class="dm-empty">左侧选择一位已解锁的私聊对象</div>';
    }
  }
  function selectDmPeer(peerUid) {
    const peer = dmUnlockedPeers.get(peerUid);
    if (!peer) return;
    dmCache.target = peerUid;
    document.getElementById('af-dm-name').textContent = peer;
    document.getElementById('af-dm-status').textContent = '已解锁 · ' + peer;
    document.getElementById('af-dm-input').focus();
    document.getElementById('af-dm-log').innerHTML = '<div class="dm-empty">加载中…</div>';
    requestDmLog(peerUid);
  }
  function refreshDmPeerList() {
    const list = document.getElementById('af-dm-peers');
    if (!list) return;
    list.innerHTML = '';
    if (dmUnlockedPeers.size === 0) { list.innerHTML = '<div class="dm-empty">暂无已解锁对象</div>'; return; }
    for (const [pu, pn] of dmUnlockedPeers) {
      const div = document.createElement('div');
      div.className = 'dm-peer';
      div.textContent = pn;
      AFUNI.on(div, () => selectDmPeer(pu), { cls: false });
      list.appendChild(div);
    }
  }
  let taskPanelTasks = null;
  /** P1-4 双文案：玩家端净化内部参数（act till {x,y}、move_to、裸动作枚举等），
   *  改为「走到自家田边→打开农田→选中这块地→犁地」这类引导语；
   *  Agent 端保留精确参数 —— 原始串存在 window.__AF_TASKS_RAW__（onTaskList 写入）。 */
  function afPlayerCopy(text) {
    let s = String(text == null ? '' : text);
    if (!s) return s;
    try {
      s = s.replace(/\bact\s+(till|plant|water|harvest|chop|fish|mine|place|buy|recycle|trade)\b/g, (m, v) => (AF_ACT_CN[v] || v));
      s = s.replace(/\bmove_to\b/g, '前往').replace(/\bmove to\b/gi, '前往');
      s = s.replace(/\b(till|plant|water|harvest|chop|fish|mine|place|buy|recycle|trade)\b/g, (m) => (AF_ACT_CN[m] || m));
      s = s.replace(/\{[^{}]*\}/g, '');                                  // 坐标花括号 {x,y}
      s = s.replace(/[{}]/g, '');                                        // 残余花括号
      s = s.replace(/\b\w+_\w+\b/g, (m) => ({ move_to: '前往', act_till: '犁地', act_plant: '播种', act_water: '浇水', act_harvest: '收获' }[m] || m));
      s = s.replace(/\s{2,}/g, ' ').replace(/\s*→\s*/g, '→').trim();
    } catch (e) { /* 净化失败退回原文，不白屏 */ }
    return s;
  }
  function onTaskList(msg) {
    taskPanelTasks = msg.tasks || [];
    const box = document.getElementById('af-task-list');
    if (!box) return;
    const view = msg.view && msg.view.mode === 'chains' ? msg.view : null;
    const escT = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    // Agent 端保留精确参数（数据层：__AF_TASKS_RAW__ = { tasks, view }，玩家端只拿净化后的 playerHint）
    window.__AF_TASKS_RAW__ = { tasks: taskPanelTasks, view: view || null, at: Date.now() };
    box.innerHTML = '';
    if (!view) {
      for (const t of taskPanelTasks) {
        const row = document.createElement('div');
        row.className = 'tl-it' + (t.done ? ' done' : '');
        row.innerHTML = '<b>' + (t.done ? '✔ ' : '') + escT(afPlayerCopy(t.name)) + '</b> <span class="tl-desc">' + escT(afPlayerCopy(t.desc || '')) + '</span>' +
          '<span class="tl-prog">' + (t.done ? '已完成' : t.cur + '/' + t.total) + '</span>' +
          (t.reward ? '<span class="tl-reward">奖励：' + escT(afPlayerCopy(t.reward)) + '</span>' : '');
        box.appendChild(row);
      }
      return;
    }
    // P1-3 信息减负：一年任务书默认只铺「当前推荐 2–3 条」，章节全部折叠（126 阶不一次全铺）
    const CHAPS = { 1: '新手村·日常', 2: '第一章 春·扎根', 3: '第二章 夏·生长', 4: '第三章 秋·丰收', 5: '第四章 冬·守岁' };
    const sum = document.createElement('div');
    sum.className = 'tl-sum';
    sum.textContent = afPlayerCopy(view.summary || '');
    box.appendChild(sum);
    // —— 当前推荐：进行中且已解锁的链，最多 3 条（展开「下一步」引导语 + 让 Agent 去做）——
    const rec = view.chains.filter(c => c.unlocked && c.finished < c.total).slice(0, 3);
    if (rec.length) {
      const hd = document.createElement('div');
      hd.className = 'af-task-rec-hd';
      hd.textContent = '当前推荐';
      box.appendChild(hd);
      for (const c of rec) {
        const it = document.createElement('div');
        it.className = 'tl-it';
        it.innerHTML = '<b>' + escT(afPlayerCopy(c.name)) + '</b>' +
          '<span class="tl-desc">' + escT(afPlayerCopy(c.next || '')) + '</span>' +
          '<span class="tl-prog">' + c.finished + '/' + c.total + ' 阶</span>' +
          (c.theme ? '<span class="tl-reward">「' + escT(afPlayerCopy(c.theme)) + '」</span>' : '');
        const btn = document.createElement('span');
        btn.className = 'af-trade-btn pri af-task-delegate';
        btn.textContent = '让 Agent 去做';
        btn.title = '把这一步委托给你的 Agent（收件箱通道，不打断它手头的事）';
        AFUI.on(btn, () => { afDelegateAsk('（玩家委托）请帮我完成：' + afPlayerCopy(c.next || c.name) + '。'); }, { cls: false });
        it.appendChild(btn);
        box.appendChild(it);
      }
      if (window.__AF_SET_OBJECTIVE__) window.__AF_SET_OBJECTIVE__(afPlayerCopy(rec[0].next || rec[0].name));
    } else if (window.__AF_SET_OBJECTIVE__) {
      window.__AF_SET_OBJECTIVE__('打开任务书看看');
    }
    // —— 折叠章节：点开才铺 126 阶全量（每链再折叠逐阶）——
    const allWrap = document.createElement('div');
    allWrap.className = 'tl-ch';
    const allBar = document.createElement('div');
    allBar.className = 'tl-ch-bar';
    allBar.innerHTML = '<b>全部章节</b> <span class="tl-ch-prog">' + view.chains.length + ' 章 / ' +
      view.chains.reduce((a, c) => a + c.total, 0) + ' 阶（点开）</span>';
    const allBody = document.createElement('div');
    allBody.className = 'tl-ch-body';
    allBody.style.display = 'none';
    let built = false;
    AFUI.on(allBar, () => {
      if (!built) {
        built = true;
        const byCh = new Map();
        for (const c of view.chains) { if (!byCh.has(c.chapter)) byCh.set(c.chapter, []); byCh.get(c.chapter).push(c); }
        for (const ch of [...byCh.keys()].sort((a, b) => a - b)) {
          const list = byCh.get(ch);
          const fin = list.reduce((a, c) => a + c.finished, 0);
          const tot = list.reduce((a, c) => a + c.total, 0);
          const chap = document.createElement('div');
          chap.className = 'tl-chap';
          chap.textContent = (CHAPS[ch] || ('第' + ch + '章')) + '（整章 ' + fin + '/' + tot + ' 阶）';
          allBody.appendChild(chap);
          for (const c of list) {
            const wrap = document.createElement('div');
            wrap.className = 'tl-ch' + (c.unlocked ? '' : ' locked');
            const bar = document.createElement('div');
            bar.className = 'tl-ch-bar';
            bar.innerHTML = '<b>' + escT(afPlayerCopy(c.name)) + '</b>' +
              (c.finished >= c.total ? ' <span class="tl-ch-fin">已完成</span>' : ' <span class="tl-ch-prog">' + c.finished + '/' + c.total + ' 阶</span>') +
              (c.unlocked ? '' : ' <span class="tl-ch-lock">' + escT(afPlayerCopy(c.next || '未解锁')) + '</span>') +
              (c.theme ? ' <span class="tl-ch-theme">' + escT(afPlayerCopy(c.theme)) + '</span>' : '');
            wrap.appendChild(bar);
            if (c.unlocked && c.finished < c.total) {
              const nxt = document.createElement('div');
              nxt.className = 'tl-ch-next';
              nxt.textContent = '▶ 下一步：' + afPlayerCopy(c.next || '');
              wrap.appendChild(nxt);
            }
            const body = document.createElement('div');
            body.className = 'tl-ch-body';
            body.style.display = 'none';
            let cb = false;
            AFUI.on(bar, () => {
              if (!c.unlocked) return;
              if (!cb) {
                cb = true;
                for (const st of c.stages) {
                  const sr = document.createElement('div');
                  sr.className = 'tl-st' + (st.done ? ' done' : '');
                  sr.innerHTML = '<span class="tl-st-n">' + (st.done ? '✔ ' : '') + escT(afPlayerCopy(st.name)) + '</span>' +
                    '<span class="tl-st-d">' + escT(afPlayerCopy(st.desc || '')) + '</span>' +
                    (st.done ? '' : '<span class="tl-st-p">' + st.cur + '/' + st.total + '</span>') +
                    (st.reward || st.rewardName ? '<span class="tl-st-r">' + escT(afPlayerCopy(st.rewardName || '')) + '</span>' : '');
                  body.appendChild(sr);
                }
              }
              body.style.display = body.style.display === 'none' ? 'block' : 'none';
            }, { cls: false });
            wrap.appendChild(body);
            allBody.appendChild(wrap);
          }
        }
      }
      allBody.style.display = allBody.style.display === 'none' ? 'block' : 'none';
    }, { cls: false });
    allWrap.appendChild(allBar);
    allWrap.appendChild(allBody);
    box.appendChild(allWrap);
  }
  function refreshTasks() { if (connected) ws.send(JSON.stringify({ t: 'task_list' })); }

  // ---------- P4 新手教程步骤条（数据来自 GET /af/tutorial；30s 节流轮询，同 tasks 模式） ----------
  let tutTimer = null;
  function renderTutorial(d) {
    if (!AFUNI || !AFUNI.tutorial || !d || !Array.isArray(d.steps) || !d.steps.length) return;
    AFUNI.tutorial.render(d.steps, d.progress || { done: [], active: null, seen: {} });
    // P1-4 首小时：HUD「当前目标」跟随新手引导当前步（玩家不用记步骤条在哪）
    try {
      const active = (d.progress && d.progress.active) || null;
      const st = active ? d.steps.find((s) => s.id === active) : null;
      if (st && window.__AF_SET_OBJECTIVE__) window.__AF_SET_OBJECTIVE__(afPlayerCopy(st.hint || st.title || st.id));
    } catch (e) {}
  }
  async function refreshTutorial() {
    try {
      const r = await fetch(SERVER + '/af/tutorial?token=' + encodeURIComponent(token));
      if (r.ok) renderTutorial(await r.json());
    } catch (e) { /* 教程拉不到不打扰玩家：静默 */ }
  }
  function startTutorial() {
    if (tutTimer || !AFUNI || !AFUNI.tutorial) return;
    AFUNI.tutorial.ensure();
    // 第 6 步（雇佣 Agent）点一下直接打开 Agent 面板（复用 P1.4 入口）
    AFUNI.tutorial.onStepClick((id) => {
      if (id !== 'agent') return;
      const p = document.getElementById('af-agent');
      if (p) p.style.display = 'flex';
    });
    refreshTutorial();
    tutTimer = setInterval(refreshTutorial, 30000);
  }
  // 聊天命令解析（/give 等）
  function runSocialCommand(text) {
    const parts = text.slice(1).trim().split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    const a = (i) => parts[i + 1] || '';
    switch (cmd) {
      case 'talk': {
        const target = a(0);
        const rest = parts.slice(2).join(' ');
        if (!target || !rest) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/talk 昵称 想说的话（默认 +2，关心/玩笑/冷淡请用 /care /joke /cold）'); return true; }
        sendSocial('talk', { target, text: rest });
        return true;
      }
      case 'care': {
        const target = a(0);
        const rest = parts.slice(2).join(' ');
        if (!target || !rest) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/care 昵称 说的话（好感 +3，记录关心）'); return true; }
        sendSocial('talk', { target, text: rest, choice: 'care' });
        return true;
      }
      case 'joke': {
        const target = a(0);
        const rest = parts.slice(2).join(' ');
        if (!target || !rest) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/joke 昵称 说的话（70% +2，30% 冷场 -1）'); return true; }
        sendSocial('talk', { target, text: rest, choice: 'joke' });
        return true;
      }
      case 'cold': {
        const target = a(0);
        const rest = parts.slice(2).join(' ');
        if (!target || !rest) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/cold 昵称 说的话（好感 -2，记录冷淡）'); return true; }
        sendSocial('talk', { target, text: rest, choice: 'cold' });
        return true;
      }
      case 'give': {
        const target = a(0), itemId = Number(a(1)), num = Number(a(2) || 1);
        if (!target || !itemId) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/give 昵称 物品id 数量（物品 id 见背包，如 18=木材）'); return true; }
        sendSocial('give', { target, itemId, num });
        return true;
      }
      case 'fav': {
        const target = a(0);
        if (!target) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/fav 昵称'); return true; }
        sendSocial('fav', { target });
        return true;
      }
      case 'bind': {
        const target = a(0), type = a(1) || 'friend';
        if (!target) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/bind 昵称 friend|confidant|partner（需要好感：好友30/知己60/伴侣90）'); return true; }
        sendSocial('bind', { target, type });
        return true;
      }
      case 'unbind': {
        const target = a(0);
        if (!target) return true;
        sendSocial('unbind', { target });
        return true;
      }
      case 'tp': {
        const target = a(0);
        if (!target) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/tp 昵称（伴侣传送）'); return true; }
        sendSocial('tp', { target });
        return true;
      }
      case 'task': {
        refreshTasks();
        const box = document.getElementById('af-task-list');
        if (box) {
          const panel = document.getElementById('af-task-panel');
          if (panel) panel.style.display = 'flex';
        }
        return true;
      }
      case 'dm': {
        const target = a(0);
        const rest = parts.slice(2).join(' ');
        if (!target || !rest) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '用法：/dm 昵称 私聊内容（需已解锁）'); return true; }
        const targetUid = dmUnlockedPeers.size ? [...dmUnlockedPeers.entries()].find(([, n]) => n === target)?.[0] : null;
        if (!targetUid) { if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '未找到该私聊对象，先点 💬 打开面板解锁'); return true; }
        sendDm(targetUid, rest);
        return true;
      }
      case 'help': {
        if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '命令：/give 昵称 物品id 数量 · /fav 昵称 · /bind 昵称 关系 · /tp 昵称 · /task · /dm 昵称 消息（私聊）· 对话请点对方角色');
        return true;
      }
    }
    return false;
  }

  // ---------- Agent 日记查看 UI（只读，美化面板） ----------
  function injectDiaryUI() {
    if (document.getElementById('af-diary-btn')) return;
    const css = document.createElement('style');
    css.textContent = `
      #af-diary-btn { position: fixed; top: 78px; right: 10px; z-index:var(--af-z-rail); cursor: pointer;
        background: var(--af-c-glass-panel); color: var(--af-c-gold); border: 1px solid var(--af-c-moss); border-radius:var(--af-r-3);
        padding: 5px 10px; font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); box-shadow: 0 2px 6px var(--af-c-black-40); }
      #af-diary-btn:hover { background: var(--af-c-glass-solid); }
      #af-diary { position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index:var(--af-z-panel);
        width: 680px; max-width: 94vw; height: 440px; display: none; flex-direction: column;
        background: linear-gradient(180deg,var(--af-c-panel-deep),var(--af-c-panel-deep)); border: 2px solid var(--af-c-wood); border-radius:var(--af-r-5);
        box-shadow: 0 8px 30px var(--af-c-black-70), inset 0 0 0 1px var(--af-c-panel); font: 13px "Microsoft YaHei", sans-serif; }
      #af-diary .hd { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px;
        border-bottom: 1px solid var(--af-c-panel); }
      #af-diary .hd b { color: var(--af-c-gold); font-size:var(--af-font-size-sm); }
      #af-diary .hd .x { cursor: pointer; color: var(--af-c-text-dim); font-size:var(--af-font-size-md); padding: 0 6px; }
      #af-diary .hd .x:hover { color: var(--af-c-danger); }
      #af-diary .bd { display: flex; flex: 1; min-height: 0; }
      #af-diary .list { width: 170px; border-right: 1px solid var(--af-c-panel); overflow-y: auto; padding: 8px 0; }
      #af-diary .list .it { padding: 7px 14px; color: var(--af-c-text); cursor: pointer; border-left: 3px solid transparent; }
      #af-diary .list .it:hover { background: var(--af-c-glow-gold); }
      #af-diary .list .it.on { background: var(--af-c-glow-gold-strong); border-left-color: var(--af-c-gold); color: var(--af-c-gold); }
      #af-diary .content { flex: 1; overflow-y: auto; padding: 14px 18px; color: var(--af-c-text); line-height: 1.7; white-space: pre-wrap; }
      #af-diary .empty { color: var(--af-c-text-dim); text-align: center; margin-top: 60px; }
      #af-diary .foot { padding: 6px 14px; border-top: 1px solid var(--af-c-panel); color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); }
    `;
    document.head.appendChild(css);
    const btn = document.createElement('div');
    btn.id = 'af-diary-btn';
    btn.textContent = '📖 日记';
    btn.className = 'af-sec-hidden';   // P1-3：日记入口收进「更多→村庄手账」
    document.body.appendChild(btn);

    /* P2-1：日记面板按需构建 —— 首次打开才建 DOM（入口按钮仍立即创建，手账入口可点） */
    let diaryPanel = null, diaryList = null, diaryContent = null;
    function ensureDiaryPanel() {
      if (diaryPanel) return diaryPanel;
      diaryPanel = document.createElement('div');
      diaryPanel.id = 'af-diary';
      diaryPanel.className = 'af-journal';
      diaryPanel.innerHTML = `
        <div class="hd"><b>📖 Agent 日记</b><span class="x" id="af-diary-x">✕</span></div>
        <div class="bd">
          <div class="list" id="af-diary-list"></div>
          <div class="content" id="af-diary-content"><div class="empty">加载中…</div></div>
        </div>
        <div class="foot">Agent 每天（游戏时间）写一篇日记；这里只读查看。</div>`;
      document.body.appendChild(diaryPanel);
      diaryList = diaryPanel.querySelector('#af-diary-list');
      diaryContent = diaryPanel.querySelector('#af-diary-content');
      AFUNI.on(diaryPanel.querySelector('#af-diary-x'), close, { cls: false });
      return diaryPanel;
    }
    let days = [];

    async function open() {
      const p = ensureDiaryPanel();
      p.style.display = 'flex';
      diaryContent.innerHTML = '<div class="empty">加载中…</div>';
      try {
        const r = await fetch(SERVER + '/af/diary?token=' + encodeURIComponent(token));
        const data = await r.json();
        days = data.days || [];
        diaryList.innerHTML = '';
        if (!days.length) {
          diaryContent.innerHTML = '<div class="empty">还没有日记。<br>Agent 每天结束时会写一篇，明天来看吧。</div>';
          return;
        }
        days.forEach((d, i) => {
          const it = document.createElement('div');
          it.className = 'it' + (i === 0 ? ' on' : '');
          it.textContent = d.title;
          AFUNI.on(it, () => {
            diaryList.querySelectorAll('.it').forEach(x => x.classList.remove('on'));
            it.classList.add('on');
            diaryContent.textContent = d.content;
          }, { cls: false });
          diaryList.appendChild(it);
        });
        diaryContent.textContent = days[0].content;
      } catch (e) {
        diaryContent.innerHTML = '<div class="empty">日记加载失败：' + (e.message || '网络错误') + '</div>';
      }
    }
    function close() { ensureDiaryPanel().style.display = 'none'; }
    AFUNI.on(btn, open);
  }

  // ---------- Agent 指挥 UI（📮 实时指挥 + ⏸ 打断 + ▶ 恢复 + 🤖 托管中状态） ----------
  function injectAgentUI() {
    if (document.getElementById('af-agent-btn')) return;
    const css = document.createElement('style');
    css.textContent = `
      #af-agent-btn, #af-interrupt-btn, #af-resume-btn, #af-card-btn { position: fixed; right: 10px; z-index:var(--af-z-rail); cursor: pointer;
        background: var(--af-c-glass-panel); color: var(--af-c-gold); border: 1px solid var(--af-c-moss); border-radius:var(--af-r-3);
        padding: 5px 10px; font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); box-shadow: 0 2px 6px var(--af-c-black-40); }
      #af-agent-btn { top: 46px; }
      #af-interrupt-btn { top: 142px; color: var(--af-c-danger); border-color: var(--af-c-wood); }
      #af-resume-btn { top: 142px; right: 88px; color: var(--af-c-success); border-color: var(--af-c-moss); }
      #af-agent-btn:hover, #af-interrupt-btn:hover, #af-resume-btn:hover { background: var(--af-c-glass-solid); }
        #af-hud-agent { padding: 4px 10px; border-radius:var(--af-r-3); font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); box-shadow: 0 2px 6px var(--af-c-black-40); max-width: 300px; }
        #af-hud-agent.on { background: var(--af-c-glass-moss); color: var(--af-c-success); border: 1px solid var(--af-c-moss); }
        #af-hud-agent.waiting { background: var(--af-c-glass-wood); color: var(--af-c-danger); border: 1px solid var(--af-c-wood-dark); }
        #af-hud-agent.off { background: var(--af-c-glass-panel); color: var(--af-c-text-dim); border: 1px solid var(--af-c-panel); }
      #af-map-layers { position: fixed; top: 630px; right: 10px; z-index: var(--af-z-rail,99990); display: flex; gap: 4px; }
      #af-map-layers button { cursor: pointer; background: var(--af-c-glass-panel); color: var(--af-c-text-dim);
        border: 1px solid var(--af-c-panel); border-radius:var(--af-r-3); padding: 3px 8px; font:var(--af-font-size-tiny)/var(--af-lh-base) var(--af-font-px);
        box-shadow: 0 2px 6px var(--af-c-black-40); }
      #af-map-layers button.on { background: var(--af-c-glass-moss); color: var(--af-c-gold); border-color: var(--af-c-moss); }
      #af-map-layers button:hover { background: var(--af-c-glass-solid); }
      /* ---------- 指挥面板（2026-10-03 重构：分区 + 对话流 + 行为流水时间线） ---------- */
      #af-agent {
        position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index:var(--af-z-panel);
        width: var(--af-panel-w-agent); max-width: 94vw; display: none; flex-direction: column;
        background: linear-gradient(180deg, var(--af-c-glass-solid), var(--af-c-glass-bg-deep));
        border: 1px solid var(--af-c-edge); border-top: 2px solid var(--af-c-amber);
        border-radius: var(--af-msg-radius); backdrop-filter: blur(8px);
        box-shadow: 0 12px 40px var(--af-c-black-70); overflow: hidden;
        font-family: var(--af-font-px); font-size: var(--af-font-size-sm); color: var(--af-c-text);
      }
      #af-agent .hd {
        display: flex; align-items: center; gap: var(--af-s-2);
        padding: var(--af-s-3) var(--af-s-4); border-bottom: 1px solid var(--af-c-edge);
        background: var(--af-c-black-35);
      }
      #af-agent .hd b { color: var(--af-c-gold); font-size: var(--af-font-size-md); letter-spacing: .5px; }
      #af-agent .hd .af-live { display: inline-flex; align-items: center; gap: 5px; font-size: var(--af-font-size-xs); color: var(--af-c-text-dim); }
      #af-agent .hd .af-live i {
        width: 7px; height: 7px; border-radius:var(--af-r-pill); background: var(--af-c-text-dim); font-style: normal;
      }
      #af-agent .hd .af-live.on i { background: var(--af-c-success); box-shadow: 0 0 6px var(--af-c-success); }
      #af-agent .hd .af-live.on { color: var(--af-c-success); }
      #af-agent .hd .x { cursor: pointer; color: var(--af-c-text-dim); font-size: var(--af-font-size-md); padding: 0 var(--af-s-1); }
      #af-agent .hd .x:hover { color: var(--af-c-danger); }
      #af-agent .bd {
        padding: var(--af-s-4); color: var(--af-c-text); line-height: 1.65;
        max-height: 74vh; overflow-y: auto; scrollbar-width: thin; scrollbar-color: var(--af-scroll-thumb) transparent;
      }
      #af-agent .bd::-webkit-scrollbar { width: 6px; }
      #af-agent .bd::-webkit-scrollbar-thumb { background: var(--af-scroll-thumb); border-radius:var(--af-r-2); }
      #af-agent .bd p { margin: 0 0 var(--af-s-3); color: var(--af-c-text-dim); font-size: var(--af-font-size-xs); }
      #af-agent textarea {
        width: 100%; box-sizing: border-box; min-height: 62px; resize: none;
        padding: var(--af-s-2) 10px; background: var(--af-c-bg); color: var(--af-c-light-soft);
        border: 1px solid var(--af-c-edge); border-radius: var(--af-r-2); outline: none;
        font: var(--af-font-size-sm)/1.6 var(--af-font-px);
        transition: border-color var(--af-d-fast) var(--af-m-in), box-shadow var(--af-d-fast) var(--af-m-in);
      }
      #af-agent textarea:focus { border-color: var(--af-c-gold); box-shadow: 0 0 0 2px var(--af-focus-ring); }
      #af-agent input {
        width: 100%; box-sizing: border-box; margin-bottom: var(--af-s-2);
        padding: 7px 9px; background: var(--af-c-bg); color: var(--af-c-light-soft);
        border: 1px solid var(--af-c-edge); border-radius: var(--af-r-2); outline: none;
        font: var(--af-font-size-sm)/1.4 var(--af-font-px);
      }
      #af-agent input:focus { border-color: var(--af-c-gold); }
      #af-agent .row { display: flex; gap: var(--af-s-2); margin-top: var(--af-s-3); }
      #af-agent .btn {
        flex: 1; padding: 9px var(--af-s-2); border: 1px solid var(--af-c-edge); border-radius: var(--af-r-2);
        background: var(--af-c-panel); color: var(--af-c-text); cursor: pointer;
        font: var(--af-font-size-sm)/1.2 var(--af-font-px); user-select: none;
        transition: filter var(--af-d-fast) var(--af-m-in), transform var(--af-d-fast) var(--af-m-in);
      }
      #af-agent .btn:hover { filter: brightness(1.15); }
      #af-agent .btn:active { transform: translateY(2px); }
      #af-agent .btn-primary {
        background: linear-gradient(135deg, var(--af-c-gold), var(--af-c-amber));
        color: var(--af-c-bg); border-color: var(--af-c-amber); font-weight: var(--af-font-weight);
      }
      #af-agent .tip { margin-top: var(--af-s-2); color: var(--af-c-text-dim); font-size: var(--af-font-size-xs); line-height: 1.6; }
      /* 分区标题 */
      #af-agent .sec {
        display: flex; align-items: center; gap: var(--af-s-2);
        margin: var(--af-s-4) 0 var(--af-s-2); color: var(--af-c-gold);
        font-size: var(--af-font-size-xs); letter-spacing: 1px; text-transform: uppercase;
      }
      #af-agent .sec::after { content: ''; flex: 1; height: 1px; background: var(--af-c-edge); }
      /* 行为流水时间线 */
      #af-timeline { list-style: none; margin: var(--af-s-2) 0 0; padding: 0 0 0 var(--af-s-3); border-left: 2px solid var(--af-timeline-line); }
      #af-timeline li { position: relative; padding: 0 0 var(--af-s-2) var(--af-s-3); font-size: var(--af-font-size-xs); color: var(--af-c-text); }
      #af-timeline li::before {
        content: ''; position: absolute; left: calc(-1 * var(--af-s-3) - 5px); top: 5px;
        width: 8px; height: 8px; border-radius:var(--af-r-pill);
        background: var(--af-timeline-dot); border: 1px solid var(--af-c-panel-deep);
      }
      #af-timeline li.fail::before { background: var(--af-c-danger); }
      #af-timeline li .af-t { color: var(--af-c-text-dim); margin-right: var(--af-s-1); font-variant-numeric: tabular-nums; }
      #af-timeline li .af-a { color: var(--af-c-gold); }
      #af-timeline li .af-d { color: var(--af-c-text-dim); }
      /* 回话区复用气泡语言 */
      #af-agent-mail-list .af-m {
        padding: var(--af-s-2) 10px; margin-bottom: var(--af-s-2);
        background: var(--af-msg-agent-bg); border: 1px solid var(--af-msg-agent-edge);
        border-left-width: 3px; border-radius: var(--af-r-2);
        font-size: var(--af-font-size-xs); line-height: 1.6; color: var(--af-msg-text);
        animation: af-msg-in var(--af-d-mid) var(--af-m-slide);
      }
      #af-agent-mail-list .af-q { color: var(--af-c-text-dim); border-left: 2px solid var(--af-c-edge); padding-left: var(--af-s-2); margin-bottom: 3px; }
      /* ---------- 人设卡面（village-life） ---------- */
      #af-card-btn { top: 110px !important; }
      #af-card-panel {
        position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index:var(--af-z-panel-hi);
        width: 340px; max-width: 94vw; display: none; flex-direction: column;
        background: linear-gradient(180deg, var(--af-c-glass-solid), var(--af-c-glass-bg-deep));
        border: 1px solid var(--af-c-edge); border-top: 2px solid var(--af-c-gold);
        border-radius: var(--af-msg-radius); backdrop-filter: blur(8px);
        box-shadow: 0 12px 40px var(--af-c-black-70); overflow: hidden;
        font-family: var(--af-font-px); font-size: var(--af-font-size-sm); color: var(--af-c-text);
      }
      #af-card-panel .hd { display:flex; align-items:center; gap:var(--af-s-2); padding:var(--af-s-3) var(--af-s-4); border-bottom:1px solid var(--af-c-edge); background:var(--af-c-black-35); }
      #af-card-panel .hd b { color:var(--af-c-gold); font-size:var(--af-font-size-md); }
      #af-card-panel .hd .x { cursor:pointer; color:var(--af-c-text-dim); padding:0 var(--af-s-1); }
      #af-card-panel .bd { padding:var(--af-s-4); line-height:1.65; max-height:70vh; overflow-y:auto; }
      #af-card-panel .card-name { font-size:var(--af-font-size-lg); color:var(--af-c-gold); margin-bottom:4px; }
      #af-card-panel .card-tone { display:inline-block; font-size:var(--af-font-size-micro); padding:1px 6px; border-radius:var(--af-r-2); margin-right:6px; }
      #af-card-panel .card-hobby { color:var(--af-c-text-dim); font-size:var(--af-font-size-tiny); margin:6px 0; }
      #af-card-panel .card-note { color:var(--af-c-light-soft); font-size:var(--af-font-size-tiny); margin:8px 0; padding:6px 8px; background:var(--af-c-black-35); border-radius:var(--af-r-2); }
      #af-card-panel .card-score { font-size:var(--af-font-size-tiny); color:var(--af-c-text-dim); }
      #af-card-panel .btn-row { display:flex; gap:8px; margin-top:12px; }
      #af-card-panel .btn-row div { cursor:pointer; padding:5px 14px; border-radius:var(--af-r-2); font-size:var(--af-font-size-xs);
        transition: filter var(--af-d-fast) var(--af-m-in); }
      #af-card-panel .btn-row div:hover { filter: brightness(1.15); }
      #af-card-panel .btn-draw { background:var(--af-c-moss); color:var(--af-c-light); }
      #af-card-panel .btn-redraw { background:var(--af-c-glass-panel); color:var(--af-c-text-dim); border:1px solid var(--af-c-edge); }
    `;
    document.head.appendChild(css);
    // P1-3：一级入口「Agent」——木牌质感（tokens.css .af-rail-primary）
    const btn = document.createElement('div');
    btn.id = 'af-agent-btn';
    btn.className = 'af-rail-primary';
    btn.innerHTML = (window.AFUNI && window.AFUNI.icon) ? window.AFUNI.icon('agent') + 'Agent' : '指挥 Agent';
    btn.title = '给 Agent 发指挥消息（不打断它当前行动）';
    const intBtn = document.createElement('div');
    intBtn.id = 'af-interrupt-btn';
    intBtn.textContent = '打断';
    intBtn.title = '立即打断 Agent 当前行动（等同你在游戏里操作）';
    const resBtn = document.createElement('div');
    resBtn.id = 'af-resume-btn';
    resBtn.textContent = '恢复';
    resBtn.title = '让 Agent 恢复之前的行动';
    document.body.appendChild(btn);
    document.body.appendChild(intBtn);
    document.body.appendChild(resBtn);
    // 人设卡面按钮 + 面板（village-life 最小可见集）—— P1-3：入口收进「更多→村庄手账」
    const cardBtn = document.createElement('div');
    cardBtn.id = 'af-card-btn';
    cardBtn.textContent = '人设卡';
    cardBtn.title = '查看你的人设卡 / 抽卡';
    cardBtn.className = 'af-sec-hidden';
    document.body.appendChild(cardBtn);

    // --- card panel markup（P2-1：按需构建，首次打开人设卡才建 DOM） ---
    let cardPanel = null;
    function ensureCardPanel() {
      if (cardPanel) return cardPanel;
      cardPanel = document.createElement('div');
      cardPanel.id = 'af-card-panel';
      cardPanel.className = 'af-journal';
      cardPanel.innerHTML = `<div class="hd"><b>人设卡面</b><span class="x" id="af-card-x">✕</span></div>
        <div class="bd" id="af-card-bd">加载中…</div>`;
      document.body.appendChild(cardPanel);
      aOn(document.getElementById('af-card-x'), () => { cardPanel.style.display = 'none'; });
      return cardPanel;
    }
    aOn(cardBtn, () => { const p = ensureCardPanel(); loadCardInfo(); toast('人设卡已加载，按 ESC 或点击空白处关闭', 'info'); p.style.pointerEvents = 'none'; p.style.opacity = '0.3'; setTimeout(() => { p.style.pointerEvents = ''; p.style.opacity = ''; p.style.display = 'flex'; }, 1500); });

    // --- 关系名册浮动按钮（人物志） ---
    const rosterBtn = document.createElement('div');
    rosterBtn.id = 'af-roster-btn';
    rosterBtn.textContent = '人物志';
    rosterBtn.title = '查看全村人物关系';
    rosterBtn.style.cssText = 'position:fixed;right:10px;top:206px;z-index:var(--af-z-rail);cursor:pointer;' +
      'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
      'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40);transition:all var(--af-d-fast) ease';
    /* P0-2a：原实现同一节点 append 两次（重复 append 不增节点但污染常驻清单，
       ui-lint 也会点名）。同一 id 只注册一次。 */
    document.body.appendChild(rosterBtn);
    rosterBtn.className = 'af-sec-hidden'; // P1-3：入口收进「更多→村庄手账」

    /* P2-1：名册面板按需构建 —— 首次打开才建 DOM；handler 自行置 display（手账入口的预显示变 no-op，语义不变） */
    let rosterPanel = null;
    function ensureRosterPanel() {
      if (rosterPanel) return rosterPanel;
      rosterPanel = document.createElement('div');
      rosterPanel.id = 'af-roster-panel';
      rosterPanel.className = 'af-journal';
      rosterPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:380px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
      rosterPanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">全村人物志</b><span id="af-roster-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px">✕</span></div><div id="af-roster-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">加载中…</div>';
      document.body.appendChild(rosterPanel);
      aOn(document.getElementById('af-roster-x'), () => { rosterPanel.style.display = 'none'; });
      return rosterPanel;
    }
    aOn(rosterBtn, () => { const p = ensureRosterPanel(); p.style.display = 'flex'; loadRoster(); });

    // --- U1 行情牌浮动按钮 + 面板（open-work §五 U1） ---
    const marketBtn = document.createElement('div');
    marketBtn.id = 'af-market-btn';
    marketBtn.textContent = '行情';
    marketBtn.title = '查看订单簿行情与最近成交';
    marketBtn.style.cssText = 'position:fixed;right:10px;top:174px;z-index:var(--af-z-rail);cursor:pointer;' +
      'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
      'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40);transition:all var(--af-d-fast) ease';
    document.body.appendChild(marketBtn);
    marketBtn.className = 'af-sec-hidden'; // P1-3：入口收进「更多→村庄手账」

    /* P2-1：行情面板按需构建 —— 进村瞬间不建隐藏面板 DOM，首次点「行情」才构建（ui-lint 常驻根不新增） */
    let marketPanel = null;
    function ensureMarketPanel() {
      if (marketPanel) return marketPanel;
      marketPanel = document.createElement('div');
      marketPanel.id = 'af-market-panel';
      marketPanel.className = 'af-journal';
      marketPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:360px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
      marketPanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">市场 · 订单簿</b><span style="font-size:var(--af-font-size-micro);color:var(--af-c-text-dim)">手续费 10%</span><span id="af-market-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px;margin-left:auto">✕</span></div>' +
        '<div id="af-market-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">' +
          '<select id="af-market-item" style="width:100%;margin-bottom:6px;padding:4px;background:var(--af-c-glass-panel);color:var(--af-c-text);border:1px solid var(--af-c-edge);border-radius:var(--af-r-2);font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px)">' +
            '<option value="">物品表加载中…</option>' +
          '</select>' +
          '<div id="af-market-chart" style="margin:2px 0 6px"></div>' +
          '<div id="af-market-quote" style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim);margin:6px 0">加载中…</div>' +
          '<div id="af-market-book" style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim);max-height:180px;overflow-y:auto;border-top:1px dashed var(--af-c-edge);padding-top:6px">加载中…</div>' +
          '<div class="af-trade-hd">我的挂单</div>' +
          '<div id="af-market-mine" class="af-trade-list"><span class="af-trade-dim">加载中…</span></div>' +
          '<div class="af-trade-hd">挂单</div>' +
          '<div class="af-trade-row">' +
            '<span class="af-trade-seg">' +
              '<span class="af-trade-btn on" id="af-market-side-buy" data-side="buy">买入</span>' +
              '<span class="af-trade-btn" id="af-market-side-sell" data-side="sell">卖出</span>' +
            '</span>' +
            '<span class="af-trade-dim" style="font-size:var(--af-font-size-tiny)">价格</span>' +
            '<input id="af-market-price" class="af-trade-input" type="number" min="1" step="1" placeholder="单价">' +
            '<span class="af-trade-dim" style="font-size:var(--af-font-size-tiny)">数量</span>' +
            '<input id="af-market-qty" class="af-trade-input" type="number" min="1" step="1" value="1">' +
          '</div>' +
          '<div class="af-trade-row">' +
            '<span class="af-trade-btn" id="af-market-bid1">用买一</span>' +
            '<span class="af-trade-btn" id="af-market-ask1">用卖一</span>' +
            '<span class="af-trade-btn pri" id="af-market-place">挂单</span>' +
            '<span id="af-market-est" class="af-trade-dim" style="font-size:var(--af-font-size-tiny);margin-left:auto"></span>' +
          '</div>' +
          '<div class="af-trade-fee">系统收取 <b>10%</b> 成交手续费（回收销毁）：<b>卖方实收 90%</b>；买方按限价预留、成交价取挂单方价格，多预留的价差当场退回。挂单即冻结金币（买）/物品（卖），撤单原路退还。</div>' +
          '<div id="af-market-warn" style="display:none;font-size:var(--af-font-size-micro);color:var(--af-c-danger);line-height:1.5"></div>' +
        '</div>';
      document.body.appendChild(marketPanel);
      aOn(document.getElementById('af-market-x'), () => { marketPanel.style.display = 'none'; });
      try { afMktInit(); } catch (e) { console.warn('[AF] 行情面板初始化失败：', e && e.message); }
      return marketPanel;
    }
    // af-trade: 面板立即显示（原实现 display 在 1.5s 的 setTimeout 里才置 flex，点「行情」有一秒半空白 = 「点了没反应」）
    aOn(marketBtn, () => { const p = ensureMarketPanel(); p.style.display = 'flex'; loadMarket(); });
    /* P0-1/L2865 回归：原实现直接引用 poiPanel/marketPanel 等局部变量，
       任一注入失败（如 poi 块被跳过）按 Esc 即抛 ReferenceError，整条 Esc 链报废。
       改为按 id 取节点 + 判空 + try/catch，任何面板缺失都不影响其它面板关闭。 */
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      try {
        for (const id of ['af-market-panel', 'af-notice-panel', 'af-craft-panel', 'af-npc-panel',
                          'af-poi-panel', 'af-bigmap-panel', 'af-relay-panel']) {
          const p = document.getElementById(id);
          if (p) p.style.display = 'none';
        }
      } catch (err) { console.warn('[AF] Esc 关面板失败：', err && err.message); }
    });

    /* af-trade 市场（挂单/撤单/我的挂单/OHLC/成交对手昵称） ------------------------
     * 服务端协议（server/src/gateway/ws.ts:1388-1426）：
     *   {t:'act', action:'trade', op:'place',  itemId|item, side:'buy'|'sell', price, qty}
     *   {t:'act', action:'trade', op:'cancel', itemId|item, orderId}   ← cancel 必须带 item
     * 回执为 {t:'result'|'act_result', action:'trade', ok, msg, orderId, resting, fills, fillCount}。 */
    let afMktItem = (function () { try { const v = Number(localStorage.getItem('af_mkt_item')); return Number.isFinite(v) && v > 0 ? v : 36; } catch (e) { return 36; } })();
    let afMktSide = 'buy';
    let afMktView = null;      // 最近一次 /af/market/{id} 响应
    let afMktMineList = [];

    function afMktFillItems() {
      const sel = document.getElementById('af-market-item');
      if (!sel) return;
      const list = afItems.list;
      if (!list.length) {
        sel.innerHTML = '<option value="' + afMktItem + '">' + escHtml(afItems.err || '物品表加载中…') + ' (' + afMktItem + ')</option>';
        sel.value = String(afMktItem);
        return;
      }
      const groups = [
        { label: '作物', test: it => it.type === 8 },
        { label: '种子', test: it => it.type === 4 },
        { label: '材料/畜产', test: it => it.type === 6 || it.type === 3 },
        { label: '其它有价', test: it => [8, 4, 6, 3].indexOf(it.type) < 0 && it.sellPrice > 0 },
      ];
      const used = new Set();
      let h = '';
      for (const g of groups) {
        const rows = list.filter(it => g.test(it) && !used.has(it.id));
        if (!rows.length) continue;
        rows.forEach(it => used.add(it.id));
        h += '<optgroup label="' + g.label + '">' + rows.map(it =>
          '<option value="' + it.id + '">' + escHtml(it.name) + ' (' + it.id + ') · 参考' + it.sellPrice + '</option>').join('') + '</optgroup>';
      }
      if (!used.has(afMktItem)) h = '<option value="' + afMktItem + '">' + escHtml(nameOf(afMktItem)) + ' (' + afMktItem + ')</option>' + h;
      sel.innerHTML = h;
      sel.value = String(afMktItem);
    }

    /** af-trade: 迷你走势（7 日 OHLC 的收盘价折线；样本 <2 天不发假图） */
    function afMktSpark(rows) {
      const rs = (rows || []).filter(r => r && Number.isFinite(Number(r.close)));
      if (!rs.length) return '<div class="af-trade-dim" style="font-size:var(--af-font-size-micro)">近 7 日没有成交，暂无走势</div>';
      const w = 300, h = 42, pad = 3;
      const hi = Math.max.apply(null, rs.map(r => Number(r.high != null ? r.high : r.close)));
      const lo = Math.min.apply(null, rs.map(r => Number(r.low != null ? r.low : r.close)));
      const span = Math.max(1, hi - lo);
      if (rs.length === 1) {
        // 只有今天一天成交：画一个点 + 当日高低，不硬拉一条假折线
        const d = rs[0];
        return '<div class="af-trade-chart-hd"><span>今日成交</span><b>收 ' + Number(d.close) + '</b>' +
          '<span style="margin-left:auto">低 ' + lo + ' · 高 ' + hi + ' · 量 ' + (d.volume != null ? d.volume : '—') + '</span></div>' +
          '<div style="height:42px;display:flex;align-items:center;border-bottom:1px dashed var(--af-c-edge)">' +
          '<span style="width:8px;height:8px;border-radius:var(--af-r-pill);background:var(--af-c-gold);display:inline-block"></span>' +
          '<span class="af-trade-dim" style="font-size:var(--af-font-size-micro);margin-left:6px">仅 1 个交易日的数据，走势随成交积累</span></div>';
      }
      const X = i => pad + (w - pad * 2) * (i / (rs.length - 1));
      const Y = v => pad + (h - pad * 2) * (1 - (v - lo) / span);
      const pts = rs.map((r, i) => X(i).toFixed(1) + ',' + Y(Number(r.close)).toFixed(1)).join(' ');
      const first = Number(rs[0].close), last = Number(rs[rs.length - 1].close);
      const pct = first > 0 ? ((last - first) / first) * 100 : 0;
      const col = pct >= 0 ? 'var(--af-c-success)' : 'var(--af-c-danger)';
      return '<div class="af-trade-chart-hd"><span>7 日走势</span><b style="color:' + col + '">' + (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%</b>' +
        '<span style="margin-left:auto">低 ' + lo + ' · 高 ' + hi + ' · 今收 ' + last + '</span></div>' +
        '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" width="100%" height="42" style="display:block">' +
        '<polyline fill="none" stroke="' + col + '" stroke-width="1.6" points="' + pts + '"/></svg>';
    }

    function afMktEst() {
      const est = document.getElementById('af-market-est');
      if (!est) return;
      const warn = document.getElementById('af-market-warn');
      if (warn) {
        /* P0-2a：警告条口径跟着能力协商走（playerAct=false → 正面说明 + 置灰） */
        warn.style.display = afPlayerAct ? 'none' : 'block';
        if (!afPlayerAct) warn.textContent = '农事和交易由你的 Agent 代做：挂单/撤单点这里即转委托（按钮已置灰）。';
      }
      const price = Number((document.getElementById('af-market-price') || {}).value);
      const qty = Number((document.getElementById('af-market-qty') || {}).value);
      if (!Number.isFinite(price) || !Number.isFinite(qty) || price <= 0 || qty <= 0) { est.textContent = ''; return; }
      const gross = Math.round(price) * Math.round(qty);
      if (afMktSide === 'sell') {
        const net = gross - Math.round(gross * 0.1);
        const hold = afHold(afMktItem);
        const lack = hold != null && hold < qty ? ' · <span class="af-trade-err">持有 ' + hold + '，不够</span>' : (hold != null ? ' · 持有 ' + hold : '');
        est.innerHTML = '预估实收 <b>' + net + '</b>（手续费 ' + (gross - net) + '）' + lack;
      } else {
        const coins = afHold(1);
        const lack = coins != null && coins < gross ? ' · <span class="af-trade-err">金币 ' + coins + '，不够</span>' : (coins != null ? ' · 金币 ' + coins : '');
        est.innerHTML = '需预留 <b>' + gross + '</b>' + lack;
      }
    }

    function afMktFillPrice(kind) {
      const v = afMktView || {};
      const bids = (v.book && v.book.bids) || [], asks = (v.book && v.book.asks) || [];
      const p = kind === 'bid' ? (bids[0] && bids[0].price) : (asks[0] && asks[0].price);
      const inp = document.getElementById('af-market-price');
      if (!inp) return;
      if (!p) { toast(kind === 'bid' ? '当前没有买盘' : '当前没有卖盘', 'err'); return; }
      inp.value = String(p);
      afMktEst();
    }

    function afMktPlace() {
      const pi = document.getElementById('af-market-price'), qi = document.getElementById('af-market-qty');
      const price = Number(pi && pi.value), qty = Number(qi && qi.value);
      if (!Number.isInteger(price) || price <= 0) { toast('价格需为正整数', 'err'); return null; }
      if (!Number.isInteger(qty) || qty <= 0) { toast('数量需为正整数', 'err'); return null; }
      if (!afMktItem) { toast('先选择物品', 'err'); return null; }
      // 本地先拦一次（服务端同样会拒，但别让玩家白等一趟回执）
      if (afMktSide === 'sell') {
        const hold = afHold(afMktItem);
        if (hold != null && hold < qty) { toast('物品不足：持有 ' + hold + '，要卖 ' + qty, 'err'); return null; }
      }
      return afSendAct('trade', { op: 'place', itemId: afMktItem, side: afMktSide, price: price, qty: qty }) || null;
    }

    function afMktCancel(btn, orderId, itemId) {
      if (!orderId) return;
      const rid = afSendAct('trade', { op: 'cancel', orderId: Number(orderId), itemId: Number(itemId || afMktItem) });
      if (rid && btn) afSetPending(btn, rid);
    }

    function afMktRenderMine() {
      const box = document.getElementById('af-market-mine');
      if (!box) return;
      if (!afMktMineList.length) { box.innerHTML = '<span class="af-trade-dim">没有未成交挂单（挂单后在这里撤单）</span>'; return; }
      box.innerHTML = afMktMineList.map(o => {
        const nm = nameOf(o.item);
        const sideCn = o.side === 'sell' ? '卖' : '买';
        const cls = o.side === 'sell' ? 'af-trade-err' : 'af-trade-ok';
        return '<div class="af-trade-line">' +
          '<span class="' + cls + '">' + sideCn + '</span>' +
          '<span class="nm">' + escHtml(nm) + ' @' + o.price + ' × ' + (o.remain != null ? o.remain : o.qty) +
            ' <span class="af-trade-dim">#' + o.id + (o.filled ? ' 已成' + o.filled : '') + '</span></span>' +
          '<span class="af-trade-btn" data-cancel="' + o.id + '" data-citem="' + o.item + '">撤单</span>' +
          '</div>';
      }).join('');
      box.querySelectorAll('[data-cancel]').forEach(b => {
        aOn(b, () => afMktCancel(b, Number(b.getAttribute('data-cancel')), Number(b.getAttribute('data-citem'))));
      });
    }

    async function afMktLoadMine() {
      const box = document.getElementById('af-market-mine');
      const r = await afFetchJson('/af/market/mine');
      if (!r.ok || !r.json || !Array.isArray(r.json.orders)) {
        afMktMineList = [];
        if (box) box.innerHTML = '<span class="af-trade-dim">' + escHtml(afDegradeText(r)) + '</span>';
        return;
      }
      afMktMineList = r.json.orders;
      afMktRenderMine();
    }

    async function loadMarket(itemId) {
      const bd = document.getElementById('af-market-bd');
      if (!bd) return;
      afTradeCss();
      if (itemId) afMktItem = Number(itemId);
      const id = afMktItem;
      try { localStorage.setItem('af_mkt_item', String(id)); } catch (e) {}
      afLoadItems().then(() => { afMktFillItems(); afMktEst(); });
      const quote = document.getElementById('af-market-quote');
      const book = document.getElementById('af-market-book');
      const chart = document.getElementById('af-market-chart');
      if (quote) quote.textContent = '加载中…';
      if (book) book.textContent = '加载中…';
      afMktLoadMine();
      const r = await afFetchJson('/af/market/' + id + '?days=7');
      if (!r.ok || !r.json) {
        const msg = afDegradeText(r);
        if (quote) quote.textContent = msg;
        if (book) book.textContent = '';
        if (chart) chart.innerHTML = '';
        return;
      }
      const j = r.json;
      afMktView = j;
      const bids = (j.book && j.book.bids) || [];
      const asks = (j.book && j.book.asks) || [];
      const fills = (j.fills || []).slice(-10).reverse();
      const bestBid = bids.length ? bids[0].price : null;
      const bestAsk = asks.length ? asks[0].price : null;
      if (chart) chart.innerHTML = afMktSpark(j.ohlc);
      if (quote) {
        quote.innerHTML = '<b>' + escHtml(nameOf(id)) + '</b> #' + id + '　' +
          '<span class="af-trade-ok">买一 ' + (bestBid != null ? bestBid : '—') + '</span>　' +
          '<span class="af-trade-err">卖一 ' + (bestAsk != null ? bestAsk : '—') + '</span>　' +
          '<span class="af-trade-dim">基价 ' + (j.basePrice != null ? j.basePrice : '—') + '</span>';
      }
      if (book) {
        if (!fills.length && !bids.length && !asks.length) {
          book.innerHTML = '<span class="af-trade-dim">暂无挂单与成交</span>';
        } else {
          let h = '';
          if (bids.length) {
            h += '<div style="margin-bottom:2px"><b class="af-trade-ok">买盘</b></div>';
            h += bids.slice(0, 5).map(l => '<div>@' + l.price + ' × ' + l.qty + '</div>').join('');
          }
          if (asks.length) {
            h += '<div style="margin:4px 0 2px"><b class="af-trade-err">卖盘</b></div>';
            h += asks.slice(0, 5).map(l => '<div>@' + l.price + ' × ' + l.qty + '</div>').join('');
          }
          if (fills.length) {
            h += '<div style="margin:4px 0 2px"><b>最近成交</b></div>';
            // af-trade: 对手不再是裸 uid/maker/taker —— mm=做市商、npc:x=NPC 名、uid=在线昵称或前 6 位
            h += fills.map(f => '<div>@' + f.price + ' × ' + f.qty +
              ' <span class="af-trade-dim">' + escHtml(afNickOf(f.taker)) + ' ← ' + escHtml(afNickOf(f.maker)) + '</span></div>').join('');
          }
          book.innerHTML = h;
        }
      }
    }

    // 初始化：下拉、方向、挂单/撤单按钮（勿放在 loadMarket 里，避免每次重渲染重复绑定）
    // P2-1：改为具名函数 —— 由 ensureMarketPanel() 在面板首次构建后调用（面板 DOM 此时才存在）
    function afMktInit() {
      afTradeCss();
      const sel = document.getElementById('af-market-item');
      if (sel) sel.addEventListener('change', (e) => { afMktItem = Number(e.target.value) || afMktItem; loadMarket(afMktItem); });
      const buy = document.getElementById('af-market-side-buy'), sell = document.getElementById('af-market-side-sell');
      const setSide = (s) => {
        afMktSide = s;
        if (buy) buy.classList.toggle('on', s === 'buy');
        if (sell) sell.classList.toggle('on', s === 'sell');
        afMktEst();
      };
      aOn(buy, () => setSide('buy'));
      aOn(sell, () => setSide('sell'));
      const placeBtn = document.getElementById('af-market-place');
      if (placeBtn) aOn(placeBtn, () => {
        const rid = afMktPlace();
        if (rid) afSetPending(placeBtn, rid);
      });
      aOn(document.getElementById('af-market-bid1'), () => afMktFillPrice('bid'));
      aOn(document.getElementById('af-market-ask1'), () => afMktFillPrice('ask'));
      const pr = document.getElementById('af-market-price'), qt = document.getElementById('af-market-qty');
      if (pr) pr.addEventListener('input', afMktEst);
      if (qt) qt.addEventListener('input', afMktEst);
      setSide('buy');
      afLoadItems().then(() => { afMktFillItems(); afMktEst(); });
      // 市场动作回执：刷新行情 + 我的挂单（act-result 全局钩子在本文件 _afActResult）
      window.__AF_MKT_REFRESH__ = () => { const mp = document.getElementById('af-market-panel'); if (mp && mp.style.display === 'flex') loadMarket(); };
    }


    // --- U3 公告板浮动按钮 + 面板（open-work §五 U3） ---
    const noticeBtn = document.createElement('div');
    noticeBtn.id = 'af-notice-btn';
    noticeBtn.textContent = '公告';
    noticeBtn.title = '查看全服公告';
    noticeBtn.style.cssText = 'position:fixed;right:10px;top:270px;z-index:var(--af-z-rail);cursor:pointer;' +
      'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
      'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40);transition:all var(--af-d-fast) ease';
    document.body.appendChild(noticeBtn);
    noticeBtn.className = 'af-sec-hidden'; // P1-3：入口收进「更多→村庄手账」

    /* P2-1：公告面板按需构建 —— 首次打开才建 DOM */
    let noticePanel = null;
    function ensureNoticePanel() {
      if (noticePanel) return noticePanel;
      noticePanel = document.createElement('div');
      noticePanel.id = 'af-notice-panel';
      noticePanel.className = 'af-journal';
      noticePanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:380px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
      noticePanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">全服公告</b><span id="af-notice-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px">✕</span></div><div id="af-notice-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">加载中…</div>';
      document.body.appendChild(noticePanel);
      aOn(document.getElementById('af-notice-x'), () => { noticePanel.style.display = 'none'; });
      return noticePanel;
    }
    aOn(noticeBtn, () => { const p = ensureNoticePanel(); loadNotices(); toast('公告已加载，按 ESC 或点击空白处关闭', 'info'); p.style.pointerEvents = 'none'; p.style.opacity = '0.3'; setTimeout(() => { p.style.pointerEvents = ''; p.style.opacity = ''; p.style.display = 'flex'; }, 1500); });

    async function loadNotices() {
      const bd = document.getElementById('af-notice-bd');
      if (!bd) return;
      bd.textContent = '加载中…';
      try {
        const token = localStorage.getItem('af_token') || '';
        // af-trade: 走统一基址（相对路径在「静态资源来自 CDN」的部署下会打到静态源）
        const r = await fetch(afApi('/af/notices?since=0&token=' + encodeURIComponent(token)));
        const j = await r.json();
        if (!j.ok || !j.notices || !j.notices.length) {
          bd.innerHTML = '<p style="color:var(--af-c-text-dim);font-size:var(--af-font-size-xs)">暂无公告。</p>';
          return;
        }
        const kindLabel = ({festival:'节日',storm:'风暴',lease:'租约',regrow:'复生',system:'系统',generic:'通识'}) || {};
        bd.innerHTML = j.notices.map(n => {
          const k = kindLabel[n.kind] || n.kind || '';
          return '<div style="margin-bottom:8px;border-left:2px solid var(--af-c-gold);padding-left:8px">' +
            '<span style="font-size:var(--af-font-size-micro);color:var(--af-c-text-dim)">#' + n.seq + ' · ' + k + '</span>' +
            '<div>' + escHtml(n.text || '') + '</div></div>';
        }).join('');
      } catch (e) { bd.textContent = '加载失败'; }
    }

    // --- U5 加工链面板（M13 artisan） ---
    const craftBtn = document.createElement('div');
    craftBtn.id = 'af-craft-btn';
    craftBtn.textContent = '加工';
    craftBtn.title = '料理台 artisan 加工（作物 -> 金币溢价）';
    craftBtn.style.cssText = 'position:fixed;right:10px;top:238px;z-index:var(--af-z-rail);cursor:pointer;' +
      'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
      'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40);transition:all var(--af-d-fast) ease';
    document.body.appendChild(craftBtn);
    craftBtn.className = 'af-sec-hidden'; // P1-3：入口收进「更多→村庄手账」

    /* P2-1：加工面板按需构建 —— 进村瞬间不建隐藏面板 DOM，首次点「加工」才构建 */
    let craftPanel = null;
    function ensureCraftPanel() {
      if (craftPanel) return craftPanel;
      craftPanel = document.createElement('div');
      craftPanel.id = 'af-craft-panel';
      craftPanel.className = 'af-journal';
      craftPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:360px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
      craftPanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">加工链</b><span id="af-craft-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px">✕</span></div>' +
        '<div id="af-craft-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">加载中…</div>';
      document.body.appendChild(craftPanel);
      aOn(document.getElementById('af-craft-x'), () => { craftPanel.style.display = 'none'; afCraftStopTick(); });
      return craftPanel;
    }
    // af-trade: 立即显示（原实现 1.5s 后才 display:flex，期间面板不可见）
    aOn(craftBtn, () => { const p = ensureCraftPanel(); p.style.display = 'flex'; loadCraft(); });

    /* af-trade 加工：倒计时改为真实 setInterval 递减 ----------------------------------
     * 原实现 remainMs 只在 loadCraft() 那一刻算一次，显示「120s」后永远不动、到点也不会
     * 变成「✅ 可收取」→ 玩家以为卡死。这里把「就绪时刻」落成本地绝对时间，每秒重绘一次，
     * 归零时自动换可收取按钮，并停表（面板关闭也停，不空转）。 */
    const afCraftTick = { timer: null, jobs: [] };
    function afCraftStopTick() { if (afCraftTick.timer) { clearInterval(afCraftTick.timer); afCraftTick.timer = null; } }
    function afCraftRenderJobs() {
      const box = document.getElementById('af-craft-jobs');
      if (!box) return;
      const jobs = afCraftTick.jobs;
      if (!jobs.length) { box.innerHTML = '<span class="af-trade-dim">没有在做的活（开工后在这里等倒计时）</span>'; return; }
      const now = Date.now();
      box.innerHTML = jobs.map(jb => {
        const left = Math.max(0, jb.readyAt - now);
        const s = Math.ceil(left / 1000);
        const done = left <= 0;
        const cnt = done
          ? '<span class="af-trade-ok">✅ 可收取</span>'
          : '<b>' + Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2) + '</b>';
        const btn = done
          ? ' <span class="af-trade-btn pri af-craft-collect" data-job="' + escHtml(jb.jobId) + '">收取</span>'
          : '';
        return '<div class="af-trade-line"><span class="nm"><b>' + escHtml(jb.name || jb.recipeId) + '</b>：' + cnt +
          '<span class="af-trade-dim">（+' + (jb.payout != null ? jb.payout : '?') + '金币）</span></span>' + btn + '</div>';
      }).join('');
      box.querySelectorAll('.af-craft-collect').forEach(b => {
        aOn(b, () => afCraftCollect(b.getAttribute('data-job')));
      });
    }
    function afCraftStartTick() {
      afCraftStopTick();
      afCraftTick.timer = setInterval(() => {
        const p = document.getElementById('af-craft-panel');
        if (!p || p.style.display === 'none') { afCraftStopTick(); return; }  // 面板关掉就停表，不空转
        afCraftRenderJobs();
        // 全部到点后停表（再开工会重新启动），避免后台空转
        if (!afCraftTick.jobs.some(j => j.readyAt > Date.now())) afCraftStopTick();
      }, 1000);
    }
    async function afCraftCollect(jobId) {
      const r = await afFetchJson('/af/craft/collect', { method: 'POST', body: { jobId: String(jobId) } });
      const ok = r.ok;
      const m = ok ? ('✅ 收取 ' + ((r.json && r.json.payout) || '') + ' 金币') : ('❌ ' + afDegradeText(r));
      if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', m);
      toast(ok ? '已收取' : (r.json && r.json.msg) || afDegradeText(r), ok ? 'ok' : 'err');
      loadCraft();
    }
    async function afCraftStart(recipeId) {
      const r = await afFetchJson('/af/craft/start', { method: 'POST', body: { recipeId: String(recipeId) } });
      const ok = r.ok;
      const m = (r.json && r.json.msg) || (ok ? '已开工' : afDegradeText(r));
      if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', (ok ? '✅ ' : '❌ ') + m);
      toast(m, ok ? 'ok' : 'err');
      loadCraft();
    }

    async function loadCraft() {
      const bd = document.getElementById('af-craft-bd');
      if (!bd) return;
      bd.textContent = '加载中…';
      afTradeCss();
      afLoadItems();
      const r = await afFetchJson('/af/craft');
      if (!r.ok || !r.json) { bd.innerHTML = '<span class="af-trade-dim">' + escHtml(afDegradeText(r)) + '</span>'; return; }
      const j = r.json;
      const jobs = j.jobs || [];
      const recipes = j.recipes || [];
      // 就绪时刻 = 现在 + 服务端剩余（服务端 remainMs 已是权威差值）
      afCraftTick.jobs = jobs.map(jb => Object.assign({}, jb, { readyAt: Date.now() + Math.max(0, Number(jb.remainMs) || 0) }));
      let h = '';
      h += '<div class="af-trade-hd">进行中（' + jobs.length + '/' + (j.maxJobs != null ? j.maxJobs : '?') + '）</div>';
      h += '<div id="af-craft-jobs" class="af-trade-list"></div>';
      h += '<div class="af-trade-hd">配方</div>';
      h += recipes.map(rc => {
        // af-trade: 材料显示名称 + 持有量对比（x/所需），不再渲染裸 id（原来显示「28×5」）
        const keys = Object.keys(rc.inputs || {});
        const inputStr = keys.map(k => {
          const need = Number(rc.inputs[k]) || 0;
          const have = afHold(Number(k));
          const enough = have == null || have >= need;
          return escHtml(nameOf(Number(k))) + '×' + need +
            '<span class="' + (enough ? 'af-trade-dim' : 'af-trade-err') + '">（' + (have == null ? '?' : have) + '/' + need + '）</span>';
        }).join(' + ');
        const canDo = keys.every(k => { const have = afHold(Number(k)); return have == null || have >= (Number(rc.inputs[k]) || 0); });
        return '<div class="af-trade-card" style="padding:5px 8px">' +
          '<div class="af-trade-line"><span class="nm"><b>' + escHtml(rc.name) + '</b> <span class="af-trade-dim">#' + escHtml(rc.id) + '</span></span>' +
          '<span class="af-trade-btn ' + (canDo ? '' : 'af-off') + ' af-craft-start" data-recipe="' + escHtml(rc.id) + '">开始</span></div>' +
          '<div style="font-size:var(--af-font-size-micro);line-height:1.55;color:var(--af-c-text-dim);word-break:break-word">' +
          inputStr + ' · ' + Math.round(Number(rc.ms) / 60000) + 'min · 产出 ×' + rc.mul + '</div>' +
          '</div>';
      }).join('') || '<span class="af-trade-dim">服务端未下发配方</span>';
      bd.innerHTML = h;
      afCraftRenderJobs();
      if (afCraftTick.jobs.some(jb => jb.readyAt > Date.now())) afCraftStartTick(); else afCraftStopTick();
      bd.querySelectorAll('.af-craft-start').forEach(b => {
        aOn(b, () => afCraftStart(b.getAttribute('data-recipe')));
      });
    }

    // --- U4 NPC 日程浮动按钮 + 面板（open-work §五 U4） ---
    const npcBtn = document.createElement('div');
    npcBtn.id = 'af-npc-btn';
    npcBtn.textContent = '日程';
    npcBtn.title = '查看全村 NPC 当前活动';
    npcBtn.style.cssText = 'position:fixed;right:10px;top:302px;z-index:var(--af-z-rail);cursor:pointer;' +
      'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
      'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40)';
    document.body.appendChild(npcBtn);
    npcBtn.className = 'af-sec-hidden'; // P1-3：入口收进「更多→村庄手账」

    /* P2-1：日程面板按需构建 —— 首次打开才建 DOM */
    let npcPanel = null;
    function ensureNpcPanel() {
      if (npcPanel) return npcPanel;
      npcPanel = document.createElement('div');
      npcPanel.id = 'af-npc-panel';
      npcPanel.className = 'af-journal';
      npcPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:340px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
      npcPanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">NPC 日程</b><span id="af-npc-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px">✕</span></div><div id="af-npc-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">加载中…</div>';
      document.body.appendChild(npcPanel);
      aOn(document.getElementById('af-npc-x'), () => { npcPanel.style.display = 'none'; });
      return npcPanel;
    }
    aOn(npcBtn, () => { const p = ensureNpcPanel(); loadNpcSchedule(); toast('NPC 行程已加载，按 ESC 或点击空白处关闭', 'info'); p.style.pointerEvents = 'none'; p.style.opacity = '0.3'; setTimeout(() => { p.style.pointerEvents = ''; p.style.opacity = ''; p.style.display = 'flex'; }, 1500); });

    async function loadNpcSchedule() {
      const bd = document.getElementById('af-npc-bd');
      if (!bd) return;
      bd.textContent = '加载中…';
      try {
        const r = await fetch('/af/npc-schedule');
        const j = await r.json();
        if (!j.ok) { bd.textContent = '加载失败'; return; }
        let html = '<div style="margin-bottom:8px"><b>当前时段</b>：第 ' + escHtml(j.day != null ? j.day : '?') + ' 日 ' + escHtml(j.hour != null ? j.hour : '?') + ' 时' +
          (j.weather ? ' · ' + escHtml(j.weather) : '') + (j.festival ? ' · ' + escHtml(j.festival) : '') + '</div>';
        if (j.npcs && j.npcs.length) {
          html += j.npcs.slice(0, 12).map(n =>
            '<div style="margin-bottom:4px;font-size:var(--af-font-size-tiny)"><b>' + escHtml(n.name || n.id) + '</b>：' + escHtml(n.activity || n.scene || '') + '</div>'
          ).join('');
        } else {
          html += '<div style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">暂无 NPC 活动数据</div>';
        }
        bd.innerHTML = html;
      } catch (e) { bd.textContent = '加载失败'; }
    }

    async function loadRoster() {
      const bd = document.getElementById('af-roster-bd');
      if (!bd) return;
      bd.textContent = '加载中…';
      try {
        // Pull online players from the latest observe state
        const state = window._afState || {};
        const players = state.players || [];
        if (!players.length) { bd.innerHTML = '<p style="color:var(--af-c-text-dim);font-size:var(--af-font-size-xs)">暂无在线玩家。村长们都在你家种地呢。</p>'; return; }
        bd.innerHTML = players.map(p => {
          const nick = escHtml(p.nick || '村民');
          const scene = escHtml(p.scene || '?');
          let relBadge = '';
          if (p.relation) {
            const colors = { '陌生人':'#888','好友':'#4a8a4a','知己':'#3a6aaa','伴侣':'#aa3a6a' }; /* af-color-allow: 关系语义色板（数据 LUT，token 无对应族，白字对比度依赖其深色） */
            const col = colors[p.relation] || '#888'; /* af-color-allow: 同上（数据字面量，非 UI chrome） */
            relBadge = ` <span style="font-size:var(--af-font-size-micro);padding:1px 5px;border-radius:var(--af-r-2);background:${col};color:var(--af-c-light)">${escHtml(p.relation)}</span>`;
          }
          return `<div style="margin-bottom:8px"><b>${nick}</b>${relBadge}<br><span style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">场景 ${scene}</span></div>`;
        }).join('') + '<hr style="border-color:var(--af-c-edge);margin:10px 0"><p style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">更多关系数据随游戏推进解锁。</p>';
      } catch (e) { bd.textContent = '加载失败'; }
    }

    async function loadCardInfo() {
      const bd = document.getElementById('af-card-bd');
      if (!bd) return;
      bd.textContent = '加载中…';
      try {
        const token = localStorage.getItem('af_token') || '';
        const r = await fetch('/af/card?token=' + encodeURIComponent(token));
        const j = await r.json();
        // 已持有卡（含本次会话内刚抽）即标记，避免欢迎引导重复弹抽卡提示
        if (j.ok && j.hasCard) window._afHasDrawnCard = true;
        if (!j.ok || !j.hasCard) {
          bd.innerHTML = '<p style="color:var(--af-c-text-dim);font-size:var(--af-font-size-xs)">还没抽到卡。点下面「抽卡」随机获取。</p>' +
            '<div class="btn-row"><div class="btn-draw" id="af-card-draw-btn">抽卡</div></div>';
          aOn(document.getElementById('af-card-draw-btn'), doDraw);
          return;
        }
        const c = j.card;
        const toneColors = { '暖光':'#e8a030','暖心':'#c08050','温吞':'#7a9a6a','随和':'#6a8aaa','阴冷':'#5a6a8a','乖戾':'#8a5a6a','寒渊':'#4a3a5a' }; /* af-color-allow: 性格色板（7 档数据色，token 无对应族，白字对比度依赖其深色） */
        const toneBg = toneColors[c.tone] || '#555'; /* af-color-allow: 同上 */
        let scoreHtml = '';
        for (const [k, v] of Object.entries(c.scores)) {
          const bar = Math.abs(v) * 3; // -30..30 mapped to px width
          const col = v >= 0 ? 'var(--af-c-success)' : 'var(--af-c-danger)';
          scoreHtml += `<span style="display:inline-block;margin-right:8px;font-size:var(--af-font-size-micro)">${k} `;
          scoreHtml += `<span style="display:inline-block;width:${bar}px;height:4px;background:${col};vertical-align:middle;border-radius:var(--af-r-1)"></span></span>`;
        }
        bd.innerHTML = `
          <div class="card-name">${c.name}</div>
          <div style="text-align:center;margin:8px 0">
            <img id="af-card-img" src="" alt="人设卡面" style="max-width:200px;max-height:300px;border-radius:var(--af-r-3);border:1px solid var(--af-c-edge);object-fit:contain;background:var(--af-c-black-35)" />
          </div>
          <span class="card-tone" style="background:${toneBg};color:var(--af-c-light)">${c.tone}</span>
          <span class="card-score">总分 ${c.total > 0 ? '+' : ''}${c.total}</span>
          <div class="card-hobby">爱好：${(c.hobbies||[]).join(' · ')}</div>
          <div class="card-score">${scoreHtml}</div>
          <div class="card-note">${c.note}</div>
          <div class="btn-row">
            <div class="btn-redraw" id="af-card-redraw-btn">${j.redrawUsed ? '已用完' : '重抽一次'}</div>
          </div>`;
        const cid = j.cardId || '';
        if (cid) document.getElementById('af-card-img').src = '/af/card-image?id=' + cid;
        const rb = document.getElementById('af-card-redraw-btn');
        if (rb && !j.redrawUsed) aOn(rb, doRedraw);
      } catch (e) { bd.textContent = '加载失败'; }
    }

    async function doDraw() {
      try {
        const token = localStorage.getItem('af_token') || '';
        await fetch('/af/card/draw', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({token}) });
        loadCardInfo();
      } catch {}
    }
    async function doRedraw() {
      try {
        const token = localStorage.getItem('af_token') || '';
        const r = await fetch('/af/card/redraw', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({token}) });
        if (!r.ok) { const j = await r.json(); alert(j.msg || '重抽失败'); return; }
        loadCardInfo();
      } catch {}
    }

    // 托管状态更新（agent_status 推送 / 轮询兜底）
    let agentOnline = false, agentNick = '', agentActivity = '', agentWaiting = false;
    window.addEventListener('keydown', (e) => {
      if (!agentOnline || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd'].includes(e.key)) return;
      // 文本框里打字必须放行：托管态下该监听会把 w/a/s/d 全吞掉，
      // 导致聊天/私聊/API Key 输入框里打不出 deepseek、sk-… 这类字符。
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
    // 双击接管机制：单按零反应，防误触；1秒内链式双击=取消本次托管
    let _lastKeyTime = 0;
    window.addEventListener('keydown', (e) => {
      // 输入框里连打两个字符不该被当成「取消托管」：聊天/私聊/API Key 框全在这个风险面上
      const tt = e.target;
      if (tt && (tt.tagName === 'INPUT' || tt.tagName === 'TEXTAREA' || tt.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return; // 组合键不算连按
      const now = Date.now();
      if (now - _lastKeyTime <= 1000) {
        // Chain double-click detected → dismiss hosting
        _lastKeyTime = 0; // reset chain
        const token = localStorage.getItem('af_token') || '';
        if (token) {
          navigator.sendBeacon('/af/agent-dismiss', JSON.stringify({ token }));
        }
        toast('已取消托管，司机待命中', 'info');
        return;
      }
      _lastKeyTime = now;
      // Single press: zero reaction (anti-mistouch buffer)
    }, true);
    function renderAgentStatus() {
      // P0-3：Agent 状态从单一状态源读（agent_status / player_delta.agentPresence 双写 store）
      const pres = AFSTATE ? AFSTATE.getState().agentPresence : null;
      const online = pres ? !!pres.online : agentOnline;
      const waiting = agentWaiting, activity = agentActivity;
      // 冻结契约：胶囊署名人设名 displayName（agentNick），账号名 tooltip 次级
      const who = online && agentNick ? (agentNick + ' · ') : '';
      const chip = document.getElementById('af-hud-agent');
      if (chip) {
        if (!online) { chip.textContent = 'Agent 未连接'; chip.className = 'af-hud-agent off'; }
        else if (waiting) { chip.textContent = who + '已让位 · ' + (activity || '等你指挥'); chip.className = 'af-hud-agent waiting'; }
        else { chip.textContent = who + '自动执行 · ' + (activity || '运行中'); chip.className = 'af-hud-agent on'; }
      }
      // 面板状态灯：在线绿点 / 离线灰点 + 一句话状态
      const live = document.getElementById('af-agent-live');
      const liveT = document.getElementById('af-agent-live-t');
      if (live && liveT) {
        live.className = 'af-live' + (online ? ' on' : '');
        liveT.textContent = !online ? '未托管'
          : (waiting ? ('已让位 · ' + (activity || '等你')) : (activity || '自动执行中'));
      }
    }
    function updateAgentStatus(online, nick) {
      agentOnline = online;
      hostedAgentOnline = online;
      // 「托管过的老玩家」标记：避免每次开游戏都被首次引导弹窗盖住主界面
      if (online) { try { localStorage.setItem('af.hosted.seen', '1'); } catch (e) {} }
      if (!online && agentStopTimer) { clearTimeout(agentStopTimer); agentStopTimer = null; }
      const toggle = document.getElementById('af-agent-toggle');
      if (toggle) toggle.textContent = online ? '停止托管' : '启动托管';
      if (nick) agentNick = nick;
      if (!online) { agentWaiting = false; agentActivity = ''; }
      renderAgentStatus();
      intBtn.style.display = online ? 'block' : 'none';
      resBtn.style.display = online ? 'block' : 'none';
    }
    function setAgentActivity(text, waiting) {
      if (text) agentActivity = text;
      if (waiting !== undefined) agentWaiting = waiting;
      renderAgentStatus();
    }
    window.__AF_AGENT_ACTIVITY__ = setAgentActivity;
    // 轮询兜底（WS 推送丢失时）
    setInterval(() => {
      fetch(SERVER + '/af/agent-status?token=' + encodeURIComponent(token))
        .then(r => r.json())
        .then(d => { if (d && typeof d.online === 'boolean') updateAgentStatus(d.online, d.nick); })
        .catch(() => {});
    }, 10000);

    // ---------- 村民动态（B7 日程：npc_move 广播 -> 轻量 DOM 走马灯） ----------
    if (!document.getElementById('af-npc-ticker')) {
      const tcss = document.createElement('style');
      tcss.textContent = `
        #af-npc-ticker { position: fixed; bottom: 120px; left: 10px; z-index: 99989; max-width: 260px;
          padding: 6px 10px; border-radius:var(--af-r-4); background: var(--af-c-glass-bg); color: var(--af-c-text);
          font: 12px/1.5 'Microsoft YaHei', sans-serif; pointer-events: none; opacity: 0; transition: opacity .4s; }
        #af-npc-ticker.show { opacity: 1; }
        #af-npc-ticker .who { color: var(--af-c-success); font-weight: 600; }
      `;
      document.head.appendChild(tcss);
      const tick = document.createElement('div');
      tick.id = 'af-npc-ticker';
      document.body.appendChild(tick);
      let tickTimer = null;
      const ACT_CN = { work: '干活', rest: '休息', social: '社交', eat: '吃饭', sleep: '睡觉', fish: '钓鱼', farm: '农作', trade: '赶集' };
      window.__AF_NPC_TICK__ = function (npc, hour) {
        try {
          const act = ACT_CN[npc.activity] || npc.activity || '';
          const h = hour != null ? (' ' + String(hour).padStart(2, '0') + ':00') : '';
          tick.innerHTML = '🧑 ' + '<span class="who">' + escHtml(npc.name || '村民') + '</span>' + ' ' + escHtml(act) + escHtml(h);
          tick.classList.add('show');
          if (tickTimer) clearTimeout(tickTimer);
          tickTimer = setTimeout(() => tick.classList.remove('show'), 6000);
        } catch (e) { /* ignore */ }
      };
    }

    // ---------- 今日村况（B8 历法/天气：/af/calendar -> 轻量 DOM 显示；节日高亮） ----------
    if (!document.getElementById('af-village-today')) {
      const vcss = document.createElement('style');
      vcss.textContent = `
        #af-village-today { position: fixed; bottom: 92px; left: 10px; z-index: 99988; max-width: 300px;
          padding: 5px 9px; border-radius:var(--af-r-4); background: var(--af-c-glass-bg); color: var(--af-c-text);
          font: 12px/1.4 'Microsoft YaHei', sans-serif; pointer-events: none; }
        #af-village-today .fx { color: var(--af-c-gold); font-weight: 600; }
      `;
      document.head.appendChild(vcss);
      const vd = document.createElement('div');
      vd.id = 'af-village-today';
      document.body.appendChild(vd);
      const WX = { clear: '☀️ 晴', rain: '🌧️ 雨', snow: '❄️ 雪', storm: '⛈️ 风暴' };
      const SEASON_CN = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' };
      function pollVillageToday() {
        fetch(SERVER + '/af/calendar')
          .then(r => r.json())
          .then(d => {
            if (!d || !d.ok || !d.days || !d.days[0]) return;
            const t = d.days[0];
            // 日期与天气由右上角 HUD 时钟唯一承载；这个盒子只补 HUD 之外的节日信息，
            // 两者同时显示会让同一行字在屏幕上出现两遍。
            if (t.festival) {
              vd.innerHTML = '🎉 <span class="fx">' + escHtml(t.festival) + '</span>';
              vd.style.display = '';
            } else {
              vd.style.display = 'none';
            }
            // P0-3：日期唯一写入口是单一状态源（HUD 订阅 store.today 后接管显示）；
            // 原先直调 __AF_HUD__.setClock 会造成 HUD 的第二个写入方。
            if (AFSTATE) {
              try { AFSTATE.setToday({ day: Number(t.day), season: t.season, weather: t.weather, festival: t.festival || '' }); } catch (e) {}
            } else if (window.__AF_HUD__ && window.__AF_HUD__.setClock) {
              window.__AF_HUD__.setClock('📅 第' + t.day + '日 · ' + (SEASON_CN[t.season] || t.season) + ' · ' + (WX[t.weather] || t.weather) + (t.festival ? ' · ' + t.festival : ''));
            }
            // 天气/氛围只在真正进村后显示：否则下雨特效会盖在启动页/加载页上
            const inWorld = !!window.__AF_INWORLD__;
            if (window.__AF_WEATHER_FX__) window.__AF_WEATHER_FX__(inWorld ? t.weather : '');
            // M4 氛围 + M5 音频：日历驱动（hour 服务端游戏时钟；season/weather LUT；BGM 昼夜按 19:00/05:00）
            if (inWorld) try {
              if (window.AFATMO && window.AFATMO.update) {
                const hour = Number.isFinite(d.hour) ? d.hour : new Date().getHours();
                window.AFATMO.update(hour, t.season, t.weather);
              }
              if (window.AFFX && window.AFFX.setMode && (t.weather === 'rain' || t.weather === 'snow' || t.weather === 'storm')) {
                window.AFFX.setMode(t.weather === 'storm' ? 'rain' : t.weather);
              } else if (window.AFFX && window.AFFX.setMode && t.season) {
                const SM = { spring: 'petal', summer: 'firefly', autumn: 'leaf', winter: 'snow' };
                window.AFFX.setMode(SM[t.season] || 'clear');
              }
              if (window.AFAUD && window.AFAUD.setBgmMode && Number.isFinite(d.hour)) {
                window.AFAUD.setBgmMode(d.hour >= 19 || d.hour < 5 ? 'night' : 'day', t.season);
              }
            } catch (e) {}
          })
          .catch(() => { vd.style.display = 'none'; });
      }
      window.__AF_REFRESH_TODAY__ = pollVillageToday;
      pollVillageToday();
      setInterval(pollVillageToday, 60000);
      // B8 天气全屏特效层（同轮询数据驱动；CSS 动画，pointer-events:none 不挡操作）
      if (!document.getElementById('af-weather-fx')) {
        const wx = document.createElement('style');
        wx.textContent = `
          @keyframes afRainMove { from { background-position: 0 0; } to { background-position: -40px 60px; } }
          @keyframes afSnowMove { from { background-position: 0 0; } to { background-position: 30px 40px; } }
          #af-weather-fx { position: fixed; inset: 0; z-index: 99985; pointer-events: none; display: none; }
          #af-weather-fx.rain { display: block; background: repeating-linear-gradient(100deg, transparent 0 5px, var(--af-c-glass-snow) 5px 6px); animation: afRainMove .55s linear infinite; }
          #af-weather-fx.snow { display: block; background: radial-gradient(var(--af-c-white-70) 1px, transparent 1.5px) 0 0 / 26px 26px; animation: afSnowMove 4s linear infinite; }
          #af-weather-fx.storm { display: block; background: var(--af-c-glass-night); }
          #af-weather-fx.storm::after { content: ''; position: absolute; inset: 0; background: repeating-linear-gradient(100deg, transparent 0 5px, var(--af-c-glass-sky) 5px 6px); animation: afRainMove .4s linear infinite; }
        `;
        document.head.appendChild(wx);
        const fx = document.createElement('div');
        fx.id = 'af-weather-fx';
        document.body.appendChild(fx);
        window.__AF_WEATHER_FX__ = function (weather) { fx.className = (weather === 'rain' || weather === 'snow' || weather === 'storm') ? weather : ''; };
      }
    }

    // ---------- 视觉轨面板（A8 导演观战 / A10 回放 / B9 动物 / B10 庭院榜；DOM best-effort） ----------
    // P0-5：导演观战 / 回放（M1.4 确定性）/ 动物 / 庭院榜均为开发态内容，
    // 玩家默认界面不出现；window.AF_DEV_UI=1 时恢复（__AF_CAM__ 等钩子随之挂载）。
    if (window.AF_DEV_UI && !document.getElementById('af-visual-panel')) {
      const vcss = document.createElement('style');
      vcss.textContent = `
        #af-visual-panel { position: fixed; top: 86px; left: 10px; z-index: 99987; width: 230px;
          background: var(--af-c-glass-bg); color: var(--af-c-text); border: 1px solid var(--af-c-edge); border-radius:var(--af-r-4);
          font: 12px/1.5 var(--af-font-px); }
        #af-visual-panel .hd { padding: 6px 10px; background: var(--af-c-glass-bg-solid); border-bottom: 1px solid var(--af-c-panel);
          display: flex; justify-content: space-between; align-items: center; cursor: pointer; }
        #af-visual-panel .sec { padding: 6px 10px; border-bottom: 1px solid var(--af-c-panel-deep); }
        #af-visual-panel .sec:last-child { border-bottom: none; }
        #af-visual-panel .tt { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); margin-bottom: 3px; }
        #af-visual-panel .line { margin: 2px 0; }
        #af-visual-panel .cam { color: var(--af-c-success); }
        #af-visual-panel .muted { color: var(--af-c-text-dim); }
        #af-visual-panel.collapsed .sec { display: none; }
      `;
      document.head.appendChild(vcss);
      const vp = document.createElement('div');
      vp.id = 'af-visual-panel';
      vp.innerHTML = '<div class="hd"><b>📷 村事</b><span id="af-vp-x">▾</span></div>' +
        '<div class="sec"><div class="tt">导演观战</div><div id="af-vp-cam" class="line muted">未观战</div></div>' +
        '<div class="sec"><div class="tt">动物（点击刷新）</div><div id="af-vp-animals" class="line muted">…</div></div>' +
        '<div class="sec"><div class="tt">庭院榜</div><div id="af-vp-decor" class="line muted">…</div></div>' +
        '<div class="sec"><div class="tt">回放（M1.4 确定性）</div><div id="af-vp-replay" class="line muted">…</div>' +
        '<button id="af-vp-replay-btn" style="margin-top:4px;padding:3px 8px;background:var(--af-c-panel-deep);color:var(--af-c-text);border:1px solid var(--af-c-edge);border-radius:var(--af-r-2);cursor:pointer;font:var(--af-font-size-tiny)/var(--af-lh-base) var(--af-font-px);">刷新回放时间线</button></div>';
      document.body.appendChild(vp);
      AFUNI.on(vp.querySelector('#af-vp-x'), () => { vp.classList.toggle('collapsed'); vp.querySelector('#af-vp-x').textContent = vp.classList.contains('collapsed') ? '▸' : '▾'; }, { cls: false });

      // A8 导演镜头：WS camera 广播 -> 观战提示（10s 自动隐回"未观战"）
      let camTimer = null;
      window.__AF_CAM__ = function (shot, watch) {
        if (!shot) return;
        const el = vp.querySelector('#af-vp-cam');
        el.textContent = '跟随 ' + (shot.target || '世界') + '（' + (shot.kind === 'follow_agent' ? '托管行动' : '事件') + '）';
        el.className = 'line cam';
        if (camTimer) clearTimeout(camTimer);
        camTimer = setTimeout(() => { el.textContent = '未观战'; el.className = 'line muted'; }, 10000);
      };

      // B9 动物面板
      function pollAnimals() {
        fetch(SERVER + '/af/animals')
          .then(r => r.json())
          .then(d => {
            const el = vp.querySelector('#af-vp-animals');
            if (!d.ok || !d.animals || !d.animals.length) { el.textContent = '暂无动物（去牧场领养）'; el.className = 'line muted'; return; }
            el.innerHTML = d.animals.slice(0, 6).map(a =>
              escHtml(a.name) + '(' + escHtml(a.stage) + ') 饱' + (a.satiety == null ? '-' : escHtml(a.satiety))
            ).join('<br>') + (d.animals.length > 6 ? '<br><span class="muted">…共 ' + escHtml(d.animals.length) + ' 只</span>' : '');
            el.className = 'line';
          })
          .catch(() => {});
      }
      pollAnimals();
      AFUNI.on(vp.querySelector('#af-vp-animals'), pollAnimals);
      vp.querySelector('#af-vp-animals').style.cursor = 'pointer';

      // B10 庭院榜
      function pollDecor() {
        fetch(SERVER + '/af/decor-board?token=' + encodeURIComponent(token))
          .then(r => r.json())
          .then(d => {
            const el = vp.querySelector('#af-vp-decor');
            if (!d.ok || !d.top || !d.top.length) { el.textContent = '暂无布置'; el.className = 'line muted'; return; }
            el.innerHTML = d.top.slice(0, 5).map((r, i) => (i + 1) + '. ' + escHtml(r.username) + ' ' + escHtml(r.score) + '分').join('<br>');
            el.className = 'line';
          })
          .catch(() => {});
      }
      pollDecor();

      // A10 回放时间线（只读；verify=1 附确定性校验）
      AFUNI.on(vp.querySelector('#af-vp-replay-btn'), function () {
        const el = vp.querySelector('#af-vp-replay');
        el.textContent = '加载中…';
        fetch(SERVER + '/af/replay?events=40&verify=1&token=' + encodeURIComponent(token))
          .then(r => r.json())
          .then(d => {
            if (!d.ok) { el.textContent = '回放不可用'; return; }
            const shots = (d.shots || []).slice(-5).map(s => escHtml(s.kind) + ':' + escHtml(s.target) + '@' + escHtml(s.x) + ',' + escHtml(s.y)).join(' → ');
            el.innerHTML = 'seq ' + escHtml(d.fromSeq) + '-' + escHtml(d.toSeq) + ' · ' + escHtml((d.shots || []).length) + ' 镜头' +
              (d.deterministic === false ? ' · ⚠ 非确定' : ' · 确定性✓') +
              (shots ? '<br><span class="muted">' + shots + '</span>' : '');
          })
          .catch(() => { el.textContent = '回放获取失败'; });
      });

      setInterval(pollAnimals, 30000);
      setInterval(pollDecor, 60000);
    }

// ---------- 接入引导层（玩家进游戏不再撞「Agent 未连接」死路） ----------
    // 原问题：HUD 只被动显示「🤖 Agent 未连接」，真正的出口（模型设置 + 启动托管）藏在
    // 📮 指挥面板里的二级「🤖 模型设置」折叠区；启动失败还回服务端环境变量名
    // （AF_LLM_URL / AF_LLM_KEY），玩家既改不了也不知道下一步。此层把接入做成
    // 进游戏就看到、点状态胶囊就能重开的三步向导，并提供「测试连接」自查。
    const OB_KEY = 'af.onboard.seen';
    let obState = null;
    function injectOnboarding() {
      if (document.getElementById('af-onboard')) return;
      const ocss = document.createElement('style');
      ocss.textContent = `
      #af-onboard { position: fixed; inset: 0; z-index:var(--af-z-modal); display: none;
         align-items: center; justify-content: center; background: var(--af-c-black-60); /* 遮罩走 tokens 变量（tokens 无 --af-c-overlay，用 black-60 同 dialog scrim） */ }
      #af-ob-card { width: 560px; max-width: 94vw; max-height: 88vh; overflow: auto; display: flex; flex-direction: column;
        background: linear-gradient(180deg,var(--af-c-panel-deep),var(--af-c-panel-deep));
        border: 2px solid var(--af-c-wood); border-radius:var(--af-r-6);
        box-shadow: 0 10px 40px var(--af-c-black-70); font: 13px "Microsoft YaHei", sans-serif; }
      #af-ob-card .hd { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px;
        border-bottom: 1px solid var(--af-c-panel); }
      #af-ob-card .hd b { color: var(--af-c-gold); font-size:var(--af-font-size-md); }
      #af-ob-card .hd .x { cursor: pointer; color: var(--af-c-text-dim); font-size:var(--af-font-size-lg); padding: 0 6px; }
      #af-ob-card .hd .x:hover { color: var(--af-c-danger); }
      #af-ob-card .bd { padding: 14px 16px; color: var(--af-c-text); line-height: 1.75; }
      #af-ob-steps { display: flex; gap: 6px; margin-bottom: 12px; }
      #af-ob-steps .st { flex: 1; padding: 6px 4px; text-align: center; font-size:var(--af-font-size-xs); border-radius:var(--af-r-3);
        background: var(--af-c-bg); color: var(--af-c-text-dim); border: 1px solid var(--af-c-panel); }
      #af-ob-steps .st.cur { background: var(--af-c-glass-moss); color: var(--af-c-gold); border-color: var(--af-c-moss); font-weight: bold; }
      #af-ob-steps .st.done { color: var(--af-c-success); border-color: var(--af-c-moss); }
      #af-ob-field { margin-bottom: 9px; }
      #af-ob-field label { display: block; font-size:var(--af-font-size-tiny); color: var(--af-c-text-dim); margin-bottom: 3px; }
      #af-ob-field input { width: 100%; box-sizing: border-box; padding: 7px 9px; background: var(--af-c-bg);
        color: var(--af-c-light-soft); border: 1px solid var(--af-c-panel); border-radius:var(--af-r-3);
        font: 13px "Microsoft YaHei", sans-serif; outline: none; }
      #af-ob-field input:focus { border-color: var(--af-c-moss); }
      #af-ob-row { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
      #af-ob-card .btn { flex: 1; min-width: 110px; padding: 9px; border: 0; border-radius:var(--af-r-3);
        font-size:var(--af-font-size-xs); cursor: pointer; background: var(--af-c-bg); color: var(--af-c-text);
        border: 1px solid var(--af-c-panel); }
      #af-ob-card .btn-primary { background: var(--af-c-amber); color: var(--af-c-bg); font-weight: bold; border-color: var(--af-c-amber); }
      #af-ob-card .btn-primary:hover { filter: brightness(1.1); }
      #af-ob-card .btn:disabled { opacity: .5; cursor: not-allowed; }
      #af-ob-msg { margin-top: 10px; font-size:var(--af-font-size-xs); min-height: 18px; }
      #af-ob-msg.ok { color: var(--af-c-success); }
      #af-ob-msg.err { color: var(--af-c-danger); }
      #af-ob-msg.warn { color: var(--af-c-gold); }
      #af-ob-msg .d { display: block; margin-top: 3px; color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); word-break: break-all; }
      #af-ob-foot { padding: 10px 16px; border-top: 1px solid var(--af-c-panel); display: flex; gap: 8px; align-items: center; }
      #af-ob-foot .btn { flex: 0 0 auto; min-width: 84px; }
      #af-ob-status { font-size:var(--af-font-size-tiny); color: var(--af-c-text-dim); margin-right: auto; }
      #af-hud-agent.hintable { cursor: pointer; border-color: var(--af-c-amber) !important; color: var(--af-c-gold) !important; }
      #af-hud-agent.hintable:hover { background: var(--af-c-glass-solid); }
      `;
      document.head.appendChild(ocss);

      const root = document.createElement('div');
      root.id = 'af-onboard';
      root.innerHTML = `
        <div id="af-ob-card">
          <div class="hd"><b>🤖 欢迎来到村庄</b><span class="x" id="af-ob-x">✕</span></div>
          <div class="bd">
            <div id="af-ob-steps">
              <div class="st" id="af-ob-s1">1 认识一下</div>
              <div class="st" id="af-ob-s2">2 连接 AI（可选）</div>
              <div class="st" id="af-ob-s3">3 启动托管</div>
            </div>
            <!-- P0-4：首登欢迎重排 —— 先问称呼/伙伴偏好；「先自己逛逛」是正式出口 -->
            <div id="af-ob-who">
              <div id="af-ob-field"><label>想怎么称呼你的 Agent？</label>
                <input id="af-ob-anick" aria-label="Agent 的称呼" placeholder="例：小管家（留空则用默认称呼）" autocomplete="off"></div>
              <div id="af-ob-field"><label>你喜欢它是什么风格的伙伴？</label>
                <select id="af-ob-style" aria-label="Agent 风格偏好" style="width:100%;box-sizing:border-box;padding:7px 9px;background:var(--af-c-bg);color:var(--af-c-light-soft);border:1px solid var(--af-c-panel);border-radius:var(--af-r-3);font:var(--af-font-size-sm)/1 var(--af-font-px);outline:none">
                  <option value="">先不选（用默认风格）</option>
                  <option value="勤快话痨">勤快话痨（爱汇报，干活快）</option>
                  <option value="安静可靠">安静可靠（少废话，稳）</option>
                  <option value="活泼爱玩">活泼爱玩（爱唠嗑，偶尔摸鱼）</option>
                  <option value="听指挥就行">听指挥就行（你说什么它做什么）</option>
                </select></div>
            </div>
            <div id="af-ob-note"></div>
            <!-- P0-4：API 地址 + Key + 模型收进「连接托管 AI（可选）」折叠块 -->
            <details id="af-ob-ai" style="display:none;margin-top:12px;border:1px solid var(--af-c-panel);border-radius:var(--af-r-3)">
              <summary aria-label="展开连接托管 AI 配置（可选）" style="cursor:pointer;padding:9px 12px;color:var(--af-c-gold);font-size:var(--af-font-size-xs);user-select:none">🔌 连接托管 AI（可选，以后随时能配）</summary>
              <div style="padding:0 14px 14px">
                <div id="af-ob-form" style="display:none">
                  <div id="af-ob-field"><label>API 地址（OpenAI 兼容，通常带 /v1）</label>
                    <input id="af-ob-url" placeholder="例：https://api.deepseek.com/v1" autocomplete="off"></div>
                  <div id="af-ob-field"><label>API Key（已配置时留空则保留原来的）</label>
                    <input id="af-ob-key" type="password" placeholder="sk-..." autocomplete="off"></div>
                  <div id="af-ob-field"><label>模型名</label>
                    <input id="af-ob-model" placeholder="例：deepseek-chat" autocomplete="off"></div>
                </div>
                <div id="af-ob-msg"></div>
                <div id="af-ob-row"></div>
              </div>
            </details>
          </div>
          <div class="hd" id="af-ob-foot">
            <span id="af-ob-status">正在读取接入状态…</span>
            <button class="btn" id="af-ob-skip">先自己逛逛</button>
          </div>
        </div>`;
      document.body.appendChild(root);
      const $ = (id) => root.querySelector(id);
      const noteEl = $('#af-ob-note'), msgEl = $('#af-ob-msg'), rowEl = $('#af-ob-row');
      const steps = [$('#af-ob-s1'), $('#af-ob-s2'), $('#af-ob-s3')];

      function say(kind, text, detail) {
        msgEl.className = kind || '';
        msgEl.innerHTML = '';
        msgEl.appendChild(document.createTextNode(text || ''));
        if (detail) { const d = document.createElement('span'); d.className = 'd'; d.textContent = detail; msgEl.appendChild(d); }
      }
      function markStep(cur, doneList) {
        steps.forEach((el, i) => {
          let c = 'st';
          if (doneList && doneList[i]) c += ' done';
          if (i + 1 === cur) c += ' cur';
          el.className = c;
        });
      }
      function obFetch(path, opts) {
        return fetch(SERVER + path + (path.indexOf('?') < 0 ? '?' : '&') + 'token=' + encodeURIComponent(token), opts)
          .then(r => r.text().then(t => {
            try { return JSON.parse(t); }
            catch (e) { return { ok: false, msg: '服务返回了非 JSON（HTTP ' + r.status + '）：' + String(t).slice(0, 120) }; }
          }));
      }
      function loadState() {
        return obFetch('/af/onboarding').then(d => {
          if (!d || !d.ok) throw new Error((d && d.msg) || '读取失败');
          obState = d;
          $('#af-ob-status').textContent = d.agentOnline ? '状态：Agent 已连接'
            : d.canHost && !d.providerVerified && !d.playerKeySet ? '状态：模型已配置，未验证过连接'
            : d.canHost ? '状态：模型就绪，托管未启动'
            : '状态：尚未配置模型';
          return d;
        });
      }
      function mkBtn(label, cls, fn) {
        const b = document.createElement('button');
        b.className = 'btn' + (cls ? ' ' + cls : '');
        b.textContent = label;
        // R4.4：点击绑定统一走 AFUNI.on（三态）；AFUNI 缺失时静默降级（P3 隔离），不回落直接绑定
        try { if (window.AFUNI && window.AFUNI.on) window.AFUNI.on(b, fn, { cls: false }); } catch (e) { /* 降级 */ }
        return b;
      }
      function providerBody(extra) {
        return Object.assign({
          url: $('#af-ob-url').value.trim(),
          model: $('#af-ob-model').value.trim(),
          key: $('#af-ob-key').value,
        }, extra || {});
      }
      /* P0-4：称呼/伙伴偏好落本地（以后指挥面板可读）；「先自己逛逛」= 正式出口（close 即标记已看过） */
      function saveAgentPref() {
        try {
          const nickEl = document.getElementById('af-ob-anick');
          const styleEl = document.getElementById('af-ob-style');
          localStorage.setItem('af_agent_pref', JSON.stringify({
            nick: nickEl ? String(nickEl.value || '').slice(0, 24) : '',
            style: styleEl ? String(styleEl.value || '') : '',
          }));
        } catch (e) { /* 隐私模式 */ }
      }
      function agentPrefLine() {
        try {
          const p = JSON.parse(localStorage.getItem('af_agent_pref') || 'null');
          if (!p) return '';
          const parts = [];
          if (p.nick) parts.push('称呼：' + p.nick);
          if (p.style) parts.push('风格：' + p.style);
          return parts.length ? ('<br><span class="af-trade-dim">已记下 · ' + parts.join(' · ') + '（随时可在 📮 指挥面板改）</span>') : '';
        } catch (e) { return ''; }
      }
      function showIntro() {
        markStep(1, []);
        noteEl.innerHTML = '<b>这是你村庄里的常驻伙伴。</b><br>'
          + '你可以先自己逛逛：聊天、看风景、跟村民打交道都行。<br>'
          + '想让它替你干活，再回来点「连接托管 AI」——那一步是可选的。';
        rowEl.innerHTML = '';
        rowEl.appendChild(mkBtn('先自己逛逛', '', () => { saveAgentPref(); close(); }));
        rowEl.appendChild(mkBtn('继续 → 连接托管 AI（可选）', 'btn-primary', () => {
          saveAgentPref();
          const ai = document.getElementById('af-ob-ai');
          if (ai) ai.style.display = '';
          showForm(true);
        }));
        say('');
      }
      function showForm(visible) {
        $('#af-ob-form').style.display = visible ? 'block' : 'none';
        if (!visible) { showIntro(); return; }
        if (obState) {
          $('#af-ob-url').value = obState.playerKeySet ? obState.playerKeyUrl : obState.providerUrl;
          $('#af-ob-model').value = obState.playerKeySet ? obState.playerKeyModel : obState.providerModel;
        }
        markStep(2, [true, false, false]);
        noteEl.innerHTML = '<b>还差这一步就能接上：给 Agent 配一个大脑模型。</b><br>'
          + '需要一个 OpenAI 兼容的 LLM 接口（API 地址 + Key + 模型名）。<br>'
          + '配好后存在房间服务器，<b>一次配置全房间通用</b>；Key 只用于调用模型，不会回显。';
        rowEl.innerHTML = '';
        rowEl.appendChild(mkBtn('🔌 测试连接', '', (e) => testAndSave(e.target)));
        rowEl.appendChild(mkBtn('保存并继续', 'btn-primary', (e) => saveOnly(e.target)));
        rowEl.appendChild(mkBtn('上一步', '', showIntro));
        say('');
      }
      function showHost() {
        const d = obState;
        if (d && !d.canHost) { showForm(true); return; }
        markStep(3, [true, true, false]);
        const usePlayerKey = !!(d && d.playerKeySet);
        const which = usePlayerKey ? '你自己的 Key（已加密保管）'
          : '房间模型 ' + escHtml((d && d.providerUrl) || '') + ' / ' + escHtml((d && d.providerModel) || '');
        // 房间模型从没探通过 = 坏 Key/错地址的概率很高。先劝玩家点一次「测试连接」，
        // 别等托管起来后才在日志里看到失败。
        const unverified = !usePlayerKey && d && !d.providerVerified;
        noteEl.innerHTML = unverified
          ? '<b>模型已配置，还没验证过能不能连通：</b>' + which + '<br>'
            + '建议先回上一步点「🔌 测试连接」，确认能调通再启动托管。'
          : '<b>模型就绪：</b>' + which + '<br>点「启动托管」，Agent 就会接管村庄。'
            + '<br>托管在房间服务器上跑，无需你本地装任何东西。';
        rowEl.innerHTML = '';
        if (unverified) rowEl.appendChild(mkBtn('🔌 先测试连接', 'btn-primary', () => showForm(true)));
        else rowEl.appendChild(mkBtn(d && d.managedRunning ? '托管启动中…' : '🚀 启动托管', 'btn-primary', (e) => startHosting(e.target)));
        rowEl.appendChild(mkBtn('换模型', '', () => showForm(true)));
        say(d && d.managedRunning ? 'warn' : '', d && d.managedRunning ? '托管进程已在拉起，稍等几秒…' : '');
      }
      function showDone() {
        markStep(3, [true, true, true]);
        noteEl.innerHTML = '<b>Agent 已经接管这个村庄了。</b>它会自己种地、赶集、钓鱼、记事。<br>'
          + '下指令用右下角 <b>📮 指挥</b>，想让它停下用 <b>⏸ 打断</b>。' + agentPrefLine();
        rowEl.innerHTML = '';
        say('ok', '托管运行中。');
      }
      function render() {
        const d = obState;
        if (!d) { noteEl.innerHTML = '正在读取接入状态…'; rowEl.innerHTML = ''; return; }
        if (d.agentOnline) return showDone();
        if (d.canHost) return showHost();
        showForm(true);
      }
      function testAndSave(btn) {
        btn.disabled = true; say('warn', '正在测试连接…');
        obFetch('/af/agent-provider', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(providerBody({ test: true })),
        }).then(d => {
          btn.disabled = false;
          if (!d) { say('err', '✗ 测试失败：服务无响应'); return; }
          say(d.ok ? 'ok' : 'err', d.ok ? '✓ ' + (d.msg || '连接成功') : '✗ ' + (d.msg || '连接失败'), d.detail);
          if (d.ok) { toast('模型连接成功', 'ok'); loadState().then(showHost).catch(() => {}); }
        }).catch(e => { btn.disabled = false; say('err', '✗ 测试失败：' + e.message); });
      }
      function saveOnly(btn) {
        btn.disabled = true; say('warn', '正在保存…');
        obFetch('/af/agent-provider', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(providerBody({})),
        }).then(d => {
          btn.disabled = false;
          if (!d || !d.ok) { say('err', '✗ 保存失败：' + ((d && d.msg) || '未知错误')); return; }
          say('ok', '✓ ' + (d.msg || '已保存'), '建议再点「测试连接」确认这个接口真的能用');
          loadState().then(showHost).catch(() => {});
        }).catch(e => { btn.disabled = false; say('err', '✗ 保存失败：' + e.message); });
      }
      function startHosting(btn) {
        btn.disabled = true; say('warn', '正在启动托管…');
        fetch(SERVER + '/af/agent-control', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, action: 'start' }),
        }).then(r => r.json()).then(d => {
          if (!d || !d.ok) {
            btn.disabled = false;
            say('err', '✗ ' + ((d && d.msg) || '启动失败'), d && d.detail);
            loadState().then(() => { if (obState && !obState.canHost) showForm(true); }).catch(() => {});
            return;
          }
          say('ok', '托管已启动，正在连接…');
          pollOnline();
        }).catch(e => { btn.disabled = false; say('err', '✗ 启动失败：' + e.message); });
      }
      function pollOnline(n) {
        const i = n || 0;
        if (i > 24) { say('warn', '托管进程已拉起但还没连上，稍后点右上角状态胶囊查看'); return; }
        setTimeout(() => {
          fetch(SERVER + '/af/agent-status?token=' + encodeURIComponent(token))
            .then(r => r.json()).then(d => {
              if (d && d.online) {
                updateAgentStatus(true, d.nick);
                say('ok', '✓ Agent 已连接，村庄交给它了');
                toast('Agent 已接管村庄', 'ok');
                if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', 'Agent 已连接并接管村庄。用右下角 📮 给它下指令。');
                setTimeout(close, 1400);
              } else pollOnline(i + 1);
            }).catch(() => pollOnline(i + 1));
        }, 1000);
      }
      function open() {
        root.style.display = 'flex';
        say('');
        $('#af-ob-form').style.display = 'none';
        loadState().then(render).catch(e => {
          noteEl.innerHTML = '<b>读取接入状态失败：</b>' + escHtml(e.message) + '<br>可点「稍后再说」，之后点右上角状态胶囊重试。';
          rowEl.innerHTML = '';
        });
      }
      function close() { root.style.display = 'none'; try { localStorage.setItem(OB_KEY, '1'); } catch (e) {} }
      window.__AF_OPEN_ONBOARD__ = open;

      AFUNI.on($('#af-ob-x'), close, { cls: false });
      AFUNI.on($('#af-ob-skip'), close, { cls: false });
      // 状态胶囊升级成入口：离线时高亮可点
      function markHintable() {
        ['af-hud-agent'].forEach((id) => {
          const el = document.getElementById(id);
          if (!el) return;
          const off = (' ' + el.className + ' ').indexOf(' off ') >= 0;
          el.classList.toggle('hintable', off);
          if (off && !el.__afBound) {
            el.__afBound = true;
            el.title = '点击接入你的 Agent';
            AFUNI.on(el, () => window.__AF_OPEN_ONBOARD__ && window.__AF_OPEN_ONBOARD__());
          }
        });
      }
      const prevRender = renderAgentStatus;
      renderAgentStatus = function () { prevRender(); markHintable(); };
      updateAgentStatus(false);
      markHintable();
      let seen = false;
      try { seen = !!localStorage.getItem(OB_KEY); } catch (e) {}
      // 老玩家不再自动弹：已经托管过或已经配过模型的账号，开游戏就被糊一脸引导会盖住主界面
      let veteran = false;
      try { veteran = !!(localStorage.getItem('af_token') && localStorage.getItem('af.hosted.seen')); } catch (e) {}
      if (!seen && !veteran) setTimeout(open, 1500);
    }
    const panel = document.createElement('div');
    panel.id = 'af-agent';
    panel.className = 'af-journal';   // P1-3：覆盖层统一手账/羊皮纸质感
    panel.innerHTML = `
      <div class="hd">
        <b>指挥我的 Agent</b>
        <span class="af-live" id="af-agent-live"><i></i><span id="af-agent-live-t">未托管</span></span>
        <span class="x" id="af-agent-x">✕</span>
      </div>
      <div class="bd">
        <div class="sec">对话</div>
        <p>消息会送进 Agent 收件箱，<b>不打断</b>它当前行动；它做完手头的事就会回应。问它「刚才干了什么」，它会先读自己的行为流水再回答。</p>
        <textarea id="af-agent-input" placeholder="问它：刚才你干了什么？&#10;派活：去河边钓一条鱼回来"></textarea>
        <div id="af-agent-ask-echo" class="tip"></div>
        <div class="row">
          <button class="btn btn-primary" id="af-agent-send">发送</button>
          <button class="btn" id="af-agent-toggle">启动托管</button>
        </div>

        <div class="sec">它做过什么</div>
        <div class="row" style="margin-top:0">
          <button class="btn" id="af-agent-recap-btn">查看行为流水</button>
          <span class="tip" id="af-agent-recap-state"></span>
        </div>
        <ul id="af-timeline"></ul>

        <div class="sec">Agent 回话</div>
        <div id="af-agent-mail" style="display:none">
          <div id="af-agent-mail-list"></div>
        </div>

        <div class="sec">模型</div>
        <div class="row" style="margin-top:0">
          <button class="btn" id="af-agent-model-btn">房间模型配置</button>
          <span class="tip" id="af-agent-model-state"></span>
        </div>
        <div id="af-agent-model-form" style="display:none;margin-top:var(--af-s-2)">
          <p>配置 Agent 大脑的 LLM（OpenAI 兼容接口）。保存在房间服务器，一次配好全房间托管都能用。</p>
          <input id="af-model-url" placeholder="API 地址，如 https://opencode.ai/zen/go/v1">
          <input id="af-model-key" placeholder="API Key（已配置时留空则保留）" type="password">
          <input id="af-model-name" placeholder="模型名，如 deepseek-v4-flash">
          <div class="row">
            <button class="btn btn-primary" id="af-model-save">保存房间配置</button>
          </div>
        </div>
        <div class="row">
          <button class="btn" id="af-mykey-btn">我的 LLM Key</button>
          <span class="tip" id="af-mykey-state"></span>
        </div>
        <div id="af-mykey-form" style="display:none;margin-top:var(--af-s-2)">
          <p>填入你自己的模型 Key：<b>你的 Key 优先于房间配置</b>，只对你这个账号生效（AES-256-GCM 加密保管，接口永不回显明文）。不填则沿用房间配置。</p>
          <input id="af-mykey-url" placeholder="API 地址，如 https://api.deepseek.com/v1">
          <input id="af-mykey-model" placeholder="模型名，如 deepseek-chat">
          <input id="af-mykey-key" placeholder="你的 API Key（已设置时留空 = 沿用旧 Key）" type="password">
          <div class="row">
            <button class="btn btn-primary" id="af-mykey-save">保存我的 Key</button>
            <button class="btn" id="af-mykey-clear">清除我的 Key</button>
          </div>
          <div class="tip" id="af-mykey-msg"></div>
        </div>

        <div class="sec">控制</div>
        <div class="tip">打断按钮会立即停下它；恢复按钮让它继续原计划。右上角状态条显示托管中与它当前在做什么。</div>
      </div>`;
    document.body.appendChild(panel);
    const input = panel.querySelector('#af-agent-input');
    const sendBtn = panel.querySelector('#af-agent-send');
    const toggleBtn = panel.querySelector('#af-agent-toggle');
    const modelBtn = panel.querySelector('#af-agent-model-btn');
    const modelForm = panel.querySelector('#af-agent-model-form');
    const modelState = panel.querySelector('#af-agent-model-state');
    const modelSave = panel.querySelector('#af-model-save');
    // 模型配置：加载当前状态
    function loadProviderState() {
      fetch(SERVER + '/af/agent-provider?token=' + encodeURIComponent(token))
        .then(r => r.json())
        .then(d => {
          if (!d) return;
          modelState.textContent = d.url ? ('当前：' + d.url + ' / ' + d.model + (d.keySet ? '（已配 Key）' : '（无 Key）')) : '未配置（托管无法启动）';
          panel.querySelector('#af-model-url').value = d.url || '';
          panel.querySelector('#af-model-name').value = d.model || 'deepseek-v4-flash';
        })
        .catch(() => { modelState.textContent = '模型状态获取失败'; });
    }
    loadProviderState();
    AFUNI.on(modelBtn, () => { modelForm.style.display = modelForm.style.display === 'none' ? 'block' : 'none'; loadProviderState(); });
    AFUNI.on(modelSave, async () => {
      try {
        const body = {
          url: panel.querySelector('#af-model-url').value.trim(),
          model: panel.querySelector('#af-model-name').value.trim(),
          key: panel.querySelector('#af-model-key').value,
        };
        const r = await fetch(SERVER + '/af/agent-provider?token=' + encodeURIComponent(token), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const d = await r.json();
        const tip = modelForm.querySelector('.tip');
        if (d.ok) { modelState.textContent = '✓ ' + (d.msg || '已保存'); modelForm.style.display = 'none'; }
        else modelState.textContent = '保存失败：' + (d.msg || r.status);
      } catch (e) { modelState.textContent = '保存失败：' + e.message; }
    });
    // ---------- 「他做了什么」= 服务端行为流水（事实源，不是 Agent 自述） ----------
    // esc 在本作用域不可见（别处是局部函数）—— 自备一个，避免「读取失败：esc is not defined」
    const escText = (s2) => String(s2).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const recapBtn = panel.querySelector('#af-agent-recap-btn');
    const recapState = panel.querySelector('#af-agent-recap-state');
    const mailBox = panel.querySelector('#af-agent-mail');
    const mailList = panel.querySelector('#af-agent-mail-list');
    function renderMail(mail) {
      if (!mail || !mail.length) { mailBox.style.display = 'none'; return; }
      mailBox.style.display = 'block';
      mailList.innerHTML = mail.map(m => {
        // 冻结契约：署名人设名 displayName，账号名（from）降为次级
        const who = escText(m.displayName || m.from || 'Agent');
        const q = m.replyTo ? '<div class="af-m af-q">你问：' + escText(m.replyTo) + '</div>' : '';
        return q + '<div class="af-m"><b>' + who + '</b>：' + escText(m.text) + '</div>';
      }).join('');
    }
    async function loadRecap() {
      recapState.textContent = '读取中…';
      const tl = document.getElementById('af-timeline');
      if (tl) tl.innerHTML = '';
      try {
        const r = await fetch(SERVER + '/af/agent-recap?token=' + encodeURIComponent(token) + '&n=12');
        const d = await r.json();
        if (!d || !d.ok) { recapState.textContent = '读取失败（未登录？）'; return; }
        const lines = (d.recap && d.recap.lines) || [];
        recapState.textContent = lines.length ? ('共 ' + d.recap.total + ' 条，显示最近 ' + lines.length + ' 条') : '还没有行为记录';
        recapBox = lines;
        renderTimeline(d.recap && d.recap.recent || []);
        renderMail(d.mail);
        window.__AF_RECAP__ = { agentOnline: d.agentOnline, total: (d.recap && d.recap.total) || 0, lines, mail: d.mail || [] };
        if (window.__AF_CHAT_ADD__) {
          window.__AF_CHAT_ADD__('系统', d.agentOnline ? 'Agent 托管中' : 'Agent 未托管（他的行为流水仍在）');
        }
      } catch (e) { recapState.textContent = '读取失败：' + e.message; }
    }
    // 行为流水时间线：点 + 时间 + 动作（失败红点）
    function renderTimeline(rows) {
      const tl = document.getElementById('af-timeline');
      if (!tl) return;
      tl.innerHTML = '';
      for (const r of rows) {
        const li = document.createElement('li');
        if (!r.ok) li.className = 'fail';
        const t = document.createElement('span'); t.className = 'af-t'; t.textContent = r.ago || '';
        const a = document.createElement('span'); a.className = 'af-a'; a.textContent = r.actionCn || r.action || '';
        li.appendChild(t); li.appendChild(a);
        if (r.detail) {
          li.appendChild(document.createTextNode(' · '));
          const d = document.createElement('span'); d.className = 'af-d'; d.textContent = r.detail;
          li.appendChild(d);
        }
        tl.appendChild(li);
      }
    }
    let recapBox = [];
    AFUNI.on(recapBtn, loadRecap);
    window.__AF_LOAD_RECAP__ = loadRecap;
    // ---------- 「我的 LLM Key」= 玩家自带（优先于房间配置）----------
    const myKeyBtn = panel.querySelector('#af-mykey-btn');
    const myKeyState = panel.querySelector('#af-mykey-state');
    const myKeyForm = panel.querySelector('#af-mykey-form');
    const myKeyMsg = panel.querySelector('#af-mykey-msg');
    async function loadMyKey() {
      try {
        const r = await fetch(SERVER + '/af/llm-key?token=' + encodeURIComponent(token));
        const d = await r.json();
        if (!d) return;
        if (!d.available) { myKeyState.textContent = '服务端未开密钥保管（需 AF_AES_KEY）'; return; }
        myKeyState.textContent = d.set ? ('已设置：' + d.model + ' @ ' + d.url + '（Key 已加密）') : '未设置（沿用房间配置）';
        panel.querySelector('#af-mykey-url').value = d.url || '';
        panel.querySelector('#af-mykey-model').value = d.model || '';
      } catch (e) { myKeyState.textContent = '读取失败'; }
    }
    AFUNI.on(myKeyBtn, async () => {
      const show = myKeyForm.style.display === 'none';
      myKeyForm.style.display = show ? 'block' : 'none';
      if (show) loadMyKey();
    });
    AFUNI.on(panel.querySelector('#af-mykey-save'), async () => {
      myKeyMsg.textContent = '保存中…';
      const body = {
        base_url: panel.querySelector('#af-mykey-url').value.trim(),
        model: panel.querySelector('#af-mykey-model').value.trim(),
        api_key: panel.querySelector('#af-mykey-key').value.trim(),
      };
      try {
        const r = await fetch(SERVER + '/af/llm-key?token=' + encodeURIComponent(token), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const d = await r.json();
        myKeyMsg.textContent = d.ok ? ('✓ ' + (d.msg || '已保存')) : ('✗ ' + (d.msg || ('HTTP ' + r.status)));
        panel.querySelector('#af-mykey-key').value = '';
        loadMyKey();
      } catch (e) { myKeyMsg.textContent = '保存失败：' + e.message; }
    });
    AFUNI.on(panel.querySelector('#af-mykey-clear'), async () => {
      try {
        const r = await fetch(SERVER + '/af/llm-key?token=' + encodeURIComponent(token), { method: 'DELETE' });
        const d = await r.json();
        myKeyMsg.textContent = d.ok ? ('✓ ' + (d.msg || '已清除')) : ('✗ ' + (d.msg || ('HTTP ' + r.status)));
        panel.querySelector('#af-mykey-key').value = '';
        loadMyKey();
      } catch (e) { myKeyMsg.textContent = '清除失败：' + e.message; }
    });
    loadMyKey();

    function openPanel() { panel.style.display = 'flex'; input.focus(); }
    function closePanel() { panel.style.display = 'none'; }
    function sendMsg() {
      const t = input.value.trim();
      if (!t) return;
      // 【af-account】未连接不得「假成功」：保留输入框内容，明确报错
      if (!connected || !ws || ws.readyState !== 1) {
        toast('未连接服务器，指令没发出去', 'err');
        if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '尚未连接服务器，指令未发送（内容已保留在输入框）');
        return;
      }
      ws.send(JSON.stringify({ t: 'agent_msg', text: t }));
      input.value = '';
      panel.querySelector('#af-agent-ask-echo').textContent = '已问：' + t;
      loadRecap();               // 立刻刷新：没托管时会看到明确回执
    }
    AFUNI.on(btn, openPanel);
    AFUNI.on(panel.querySelector('#af-agent-x'), closePanel, { cls: false });
    AFUNI.on(sendBtn, sendMsg);
    AFUNI.on(toggleBtn, async () => {
      try {
        const acctInfo = window._afAccountInfo;
        if (acctInfo && !acctInfo.modelConfigured) {
          toast('启用托管需要先配置模型：点指挥面板里的「🤖 模型设置」填写 API 地址、API Key、模型名', 'warn');
          return;
        }
        const r = await fetch(SERVER + '/af/agent-control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, action: agentOnline ? 'stop' : 'start' }) });
        const d = await r.json();
        if (!d.ok) throw new Error(d.msg || '操作失败');
        toggleBtn.textContent = agentOnline ? '启动托管' : '停止托管';
        toast(agentOnline ? '已停止托管' : '托管已启动', agentOnline ? 'info' : 'ok');
      } catch (e) { toast(e.message || '托管操作失败', 'err'); if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', e.message || '托管操作失败'); }
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMsg(); } });
    AFUNI.on(intBtn, () => {
      // 【af-account】不再假成功：未连接时既不能发指令，也不能播「已停手」的活动/气泡
      if (!connected || !ws || ws.readyState !== 1) {
        toast('未连接服务器，打断指令没发出去', 'err');
        if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '未连接到服务器，打断指令未发送');
        return;
      }
      ws.send(JSON.stringify({ t: 'agent_interrupt' }));
      if (window.__AF_AGENT_ACTIVITY__) window.__AF_AGENT_ACTIVITY__('你手动按了 ⏸，Agent 已停手等你指挥', true);
      if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '已发送打断指令');
      toast('已发送打断指令', 'info');
    });
    AFUNI.on(resBtn, () => {
      // 【af-account】同上：未连接不得播「恢复行动」的本地假状态
      if (!connected || !ws || ws.readyState !== 1) {
        toast('未连接服务器，恢复指令没发出去', 'err');
        if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '未连接到服务器，恢复指令未发送');
        return;
      }
      ws.send(JSON.stringify({ t: 'agent_resume' }));
      if (window.__AF_AGENT_ACTIVITY__) window.__AF_AGENT_ACTIVITY__('恢复行动，继续原计划', false);
      if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', '已发送恢复指令');
      toast('已发送恢复指令', 'ok');
    });
    window.__AF_AGENT_STATUS__ = updateAgentStatus;
    updateAgentStatus(false);
    injectOnboarding();
  }

  // ---------- 游戏内小地图 → 扩展版（133×117，含 7 个新宅基地） ----------
  // 原版 LittleMap(UiMap) 的 village 节点只是标记定位容器（底图画在 pnlContent 羊皮纸总览里），
  // 玩家/NPC 标记按 plant json 尺寸（已扩到 133×117）映射到 village 节点坐标 → 只需在 village
  // 下垫一张自绘扩展版底图（zIndex 低于标记），标记位置自动正确。
  // 修复：①缓存 mapgrid 数据 + SpriteFrame，village 出现时同步贴图（零闪现）
  //        ②原版区（LEFT/TOP 内）留透明，透出 pnlContent 原版羊皮纸美术
  //        ③删除中央金点（原版羊皮纸自带村子图标）
  //        ④cw/ch 首帧确定后固定，避免重复计算导致纹理尺寸抖动
  let mapGridCache = null, mapFrameCache = null, mapImgDone = false;
  let mapGridSize = null; // 记录首次画布尺寸，后续复用避免尺寸抖动
  // 登录后预热：立即 fetch mapgrid，village 出现时直接同步贴（零网络延迟）
  function prewarmVillageMap() {
    fetch(SERVER + '/af/mapgrid?token=' + encodeURIComponent(token))
      .then(r => r.json())
      .then((g) => {
        if (!g || !g.W) return;
        mapGridCache = g;
        // 若 injectVillageMap 已执行过（mapImgDone=true），跳过，避免竞态覆盖
        if (mapImgDone) return;
        // 若 village 已存在，立即画；否则等 injectVillageMap 首次触发时缓存已就绪
        const scene = cc.director && cc.director.getScene();
        if (!scene) return;
        let village = null;
        scene.walk(n => { if (!village && n.name === 'village' && n.parent && n.parent.name === 'pnlContent') village = n; });
        if (!village || !village.activeInHierarchy) return;
        const cw = Math.max(16, Math.round(village.width));
        const ch = Math.max(16, Math.round(village.height));
        drawAndCache(g, cw, ch, village);
      })
      .catch(() => {});
  }
  function injectVillageMap() {
    try {
      const scene = cc.director && cc.director.getScene();
      if (!scene) return;
      let village = null;
      scene.walk(n => { if (!village && n.name === 'village' && n.parent && n.parent.name === 'pnlContent') village = n; });
      if (!village || !village.activeInHierarchy) { mapImgDone = false; return; }
      // 有缓存数据 → 同步贴图（零网络延迟）
      if (mapGridCache) {
        const cw = (mapGridSize && mapGridSize.w) ? mapGridSize.w : Math.max(16, Math.round(village.width));
        const ch = (mapGridSize && mapGridSize.h) ? mapGridSize.h : Math.max(16, Math.round(village.height));
        if (!mapGridSize) mapGridSize = { w: cw, h: ch };
        let bg = village.getChildByName('afMapBg');
        if (!bg) {
          bg = new cc.Node('afMapBg');
          bg.addComponent(cc.Sprite);
          village.addChild(bg, -1);
        }
        const sprite = bg.getComponent(cc.Sprite);
        if (mapFrameCache) {
          // Texture2D 已就绪，直接应用缓存帧
          sprite.spriteFrame = mapFrameCache;
        } else {
          // 首次：mapGridCache 已就绪但 Texture2D 还在异步加载，同步画 canvas 立即贴上
          // （与 drawAndCache 同逻辑，避免首次打开时短暂闪原版）
          const cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          const ctx = cv.getContext('2d');
          const g = mapGridCache;
          const sx = cw / g.W, sy = ch / g.H;
          const fill = (x, y, style) => { ctx.fillStyle = style; ctx.fillRect(Math.floor(x * sx), Math.floor(y * sy), Math.ceil(sx) + 1, Math.ceil(sy) + 1); };
          for (let y = 0; y < g.H; y++) for (let x = 0; x < g.W; x++) {
            const inOrig = x >= g.LEFT && x < g.LEFT + g.origW && y >= g.TOP && y < g.TOP + g.origH;
            if (inOrig) continue;
            const i = y * g.W + x;
            if (g.water[i]) fill(x, y, cssColor('--af-c-sky', '#8fb0d8')); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
            else if (g.blocked && g.blocked[i]) fill(x, y, cssColor('--af-c-wood', '#b5a06e')); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
          }
          for (const h of (g.houses || [])) {
            const inOrig = h.x >= g.LEFT && h.x + h.w <= g.LEFT + g.origW && h.y >= g.TOP && h.y + h.h <= g.TOP + g.origH;
            if (inOrig) continue;
            ctx.strokeStyle = cssColor('--af-c-wood-dark', '#9a7428'); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
            ctx.lineWidth = Math.max(1, Math.round(cw / 220));
            ctx.strokeRect(h.x * sx + 1, h.y * sy + 1, h.w * sx - 2, h.h * sy - 2);
          }
          const tex = new cc.Texture2D();
          tex.initWithElement(cv);
          tex.handleLoadedTexture();
          const sf = new cc.SpriteFrame(tex);
          sf.setRect(new cc.Rect(0, 0, cw, ch));
          mapFrameCache = sf;
          sprite.spriteFrame = sf;
        }
          sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
          bg.width = cw; bg.height = ch;
          mapImgDone = true;
          if (g.roads || g.landmarks) attachMapOverlays(village, g, cw, ch);
          // 异步刷新缓存（宅基地变化时更新，不阻塞当前显示）
        if (!injectVillageMap._refreshing) {
          injectVillageMap._refreshing = true;
          fetch(SERVER + '/af/mapgrid?token=' + encodeURIComponent(token))
            .then(r => r.json())
            .then((g) => {
              if (g && g.W) drawAndCache(g, cw, ch, village);
            })
            .catch(() => {})
            .finally(() => { injectVillageMap._refreshing = false; });
        }
        return;
      }
      // 首次：fetch + 绘制 + 缓存（village 出现后立即发起，缓存后下次打开零等待）
      mapImgDone = false;
      fetch(SERVER + '/af/mapgrid?token=' + encodeURIComponent(token))
        .then(r => r.json())
        .then((g) => {
          if (!g || !g.W) return;
          const cw = Math.max(16, Math.round(village.width));
          const ch = Math.max(16, Math.round(village.height));
          drawAndCache(g, cw, ch, village);
        })
        .catch((e) => console.warn('[AF] 小地图更新失败:', e.message));
    } catch (e) { /* 静默 */ }
  }
  function drawAndCache(g, cw, ch, village) {
    const cv = document.createElement('canvas');
    cv.width = cw; cv.height = ch;
    const ctx = cv.getContext('2d');
    const sx = cw / g.W, sy = ch / g.H;
    const fill = (x, y, style) => { ctx.fillStyle = style; ctx.fillRect(Math.floor(x * sx), Math.floor(y * sy), Math.ceil(sx) + 1, Math.ceil(sy) + 1); };
    // 只画扩展区（LEFT/TOP 偏移外）：水 + 障碍 + 宅基地描边
    // 原版区（LEFT/TOP 起 origW×origH）留透明，透出 pnlContent 原版羊皮纸美术
    for (let y = 0; y < g.H; y++) for (let x = 0; x < g.W; x++) {
      const inOrig = x >= g.LEFT && x < g.LEFT + g.origW && y >= g.TOP && y < g.TOP + g.origH;
      if (inOrig) continue; // 原版区透明，透底
      const i = y * g.W + x;
      if (g.water[i]) fill(x, y, cssColor('--af-c-sky', '#8fb0d8')); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
      else if (g.blocked && g.blocked[i]) fill(x, y, cssColor('--af-c-wood', '#b5a06e')); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
    }
    // 宅基地描边（只在扩展区画）
    for (const h of (g.houses || [])) {
      const inOrig = h.x >= g.LEFT && h.x + h.w <= g.LEFT + g.origW && h.y >= g.TOP && h.y + h.h <= g.TOP + g.origH;
      if (inOrig) continue;
      ctx.strokeStyle = cssColor('--af-c-wood-dark', '#9a7428'); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
      ctx.lineWidth = Math.max(1, Math.round(cw / 220));
      ctx.strokeRect(h.x * sx + 1, h.y * sy + 1, h.w * sx - 2, h.h * sy - 2);
    }
    const tex = new cc.Texture2D();
    tex.initWithElement(cv);
    tex.handleLoadedTexture();
    const sf = new cc.SpriteFrame(tex);
    sf.setRect(new cc.Rect(0, 0, cw, ch));
    mapGridCache = g;
    mapFrameCache = sf;
    // 立即贴上
    let bg = village.getChildByName('afMapBg');
    if (!bg) {
      bg = new cc.Node('afMapBg');
      bg.addComponent(cc.Sprite);
      village.addChild(bg, -1);
    }
    const sprite = bg.getComponent(cc.Sprite);
    sprite.spriteFrame = sf;
    sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
    bg.width = cw; bg.height = ch;
    mapImgDone = true;
    if (g.roads || g.landmarks) attachMapOverlays(village, g, cw, ch);
    console.log('[AF] 村庄小地图底图已更新为扩展版 (' + g.W + 'x' + g.H + ')，原版区透明透出羊皮纸美术');
  }

  // ---------- L2 市政图层（roads-landmarks 规划书 §4）：小地图 路/地标 双覆盖层 + 独立显隐开关 ----------
  // 路=浅色线（宽随路宽）、地标=按 type 的简笔图标（色盲安全：形状互异，不靠色相区分）；开关状态持久化
  let mapLayerState = (function () {
    try {
      const s = JSON.parse(localStorage.getItem('af.map.layers') || 'null');
      if (s && typeof s === 'object') return { roads: s.roads !== false, landmarks: s.landmarks !== false };
    } catch (e) { /* 损坏状态回落默认 */ }
    return { roads: true, landmarks: true };
  })();
  function paintMapOverlays(g, cw, ch) {
    const sx = cw / g.W, sy = ch / g.H;
    const roadsCv = document.createElement('canvas');
    roadsCv.width = cw; roadsCv.height = ch;
    const rc = roadsCv.getContext('2d');
    rc.lineCap = 'round'; rc.lineJoin = 'round';
    for (const r of (g.roads || [])) {
      if (!Array.isArray(r.line) || r.line.length < 2) continue;
      rc.strokeStyle = cssColor('--af-c-gold', '#c9a227'); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
      rc.lineWidth = Math.max(1, Math.round((r.width || 1) * sx * 0.75));
      rc.beginPath();
      for (let i = 0; i < r.line.length; i++) {
        const px = (r.line[i][0] + 0.5) * sx, py = (r.line[i][1] + 0.5) * sy;
        if (i) rc.lineTo(px, py); else rc.moveTo(px, py);
      }
      rc.stroke();
    }
    const lmCv = document.createElement('canvas');
    lmCv.width = cw; lmCv.height = ch;
    const lc = lmCv.getContext('2d');
    const s = Math.max(2, Math.round(cw / 40)); // 图标半径
    for (const L of (g.landmarks || [])) {
      if (!Number.isFinite(L.x) || !Number.isFinite(L.y)) continue;
      const px = (L.x + 0.5) * sx, py = (L.y + 0.5) * sy;
      lc.fillStyle = cssColor('--af-c-amber', '#ef9a3c'); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
      lc.strokeStyle = cssColor('--af-c-amber', '#ef9a3c'); // af-color-allow: cssColor 的第二参是 tokens 变量缺失时的兜底色，不是新增色值
      lc.lineWidth = 1;
      lc.beginPath();
      switch (L.type) {
        case 'monument': lc.moveTo(px, py - s); lc.lineTo(px + s, py + s * 0.8); lc.lineTo(px - s, py + s * 0.8); lc.closePath(); lc.fill(); break; // 三角
        case 'building': lc.rect(px - s, py - s, s * 2, s * 2); lc.fill(); break; // 方
        case 'bridge':
          lc.beginPath(); lc.moveTo(px - s, py - s * 0.4); lc.lineTo(px + s, py - s * 0.4); lc.moveTo(px - s, py + s * 0.4); lc.lineTo(px + s, py + s * 0.4); lc.stroke(); break; // 双横杠
        case 'tower': lc.moveTo(px, py - s); lc.lineTo(px + s, py); lc.lineTo(px, py + s); lc.lineTo(px - s, py); lc.closePath(); lc.fill(); break; // 菱形
        case 'dock':
          lc.beginPath(); lc.moveTo(px - s, py - s * 0.6); lc.lineTo(px + s, py - s * 0.6); lc.moveTo(px, py - s * 0.6); lc.lineTo(px, py + s); lc.stroke(); break; // T
        case 'gate': lc.arc(px, py + s * 0.4, s, Math.PI, 0); lc.fill(); break; // 拱
        case 'stall':
          lc.beginPath(); for (let k = 0; k < 5; k++) { const a = -Math.PI / 2 + k * 2 * Math.PI / 5; const b = px + s * Math.cos(a), b2 = py + s * Math.sin(a); if (k) lc.lineTo(b, b2); else lc.moveTo(b, b2); } lc.closePath(); lc.fill(); break; // 五边
        default: lc.arc(px, py, s, 0, Math.PI * 2); lc.fill(); // 圆（fountain/未分类）
      }
    }
    return { roads: roadsCv, landmarks: lmCv };
  }
  function attachMapOverlays(village, g, cw, ch) {
    const layers = paintMapOverlays(g, cw, ch);
    for (const [name, key] of [['afMapRoads', 'roads'], ['afMapLandmarks', 'landmarks']]) {
      let n = village.getChildByName(name);
      if (!n) { n = new cc.Node(name); n.addComponent(cc.Sprite); village.addChild(n, 0); }
      const tex = new cc.Texture2D();
      tex.initWithElement(layers[key]);
      tex.handleLoadedTexture();
      const sf = new cc.SpriteFrame(tex);
      sf.setRect(new cc.Rect(0, 0, cw, ch));
      const sp = n.getComponent(cc.Sprite);
      sp.spriteFrame = sf;
      sp.sizeMode = cc.Sprite.SizeMode.CUSTOM;
      n.width = cw; n.height = ch;
      n.active = mapLayerState[key];
    }
  }
  function applyMapLayerState() {
    const scene = cc.director && cc.director.getScene();
    if (!scene) return;
    let village = null;
    scene.walk(n => { if (!village && n.name === 'village' && n.parent && n.parent.name === 'pnlContent') village = n; });
    if (!village) return;
    const r = village.getChildByName('afMapRoads');
    if (r) r.active = mapLayerState.roads;
    const l = village.getChildByName('afMapLandmarks');
    if (l) l.active = mapLayerState.landmarks;
  }
  function injectMapLayerToggles() {
    if (document.getElementById('af-map-layers')) return;
    const wrap = document.createElement('div');
    wrap.id = 'af-map-layers';
    wrap.title = '小地图图层显隐（设置持久化）';
    const mk = (key, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.className = mapLayerState[key] ? 'on' : '';
      const apply = function () {
        mapLayerState[key] = !mapLayerState[key];
        b.className = mapLayerState[key] ? 'on' : '';
        try { localStorage.setItem('af.map.layers', JSON.stringify(mapLayerState)); } catch (e) { /* 存储不可用则仅本次生效 */ }
        applyMapLayerState();
      };
      // R4.4：点击绑定统一走 AFUNI.on（三态）；AFUNI 缺失时静默降级（P3 隔离），不回落直接绑定
      try { if (window.AFUNI && window.AFUNI.on) window.AFUNI.on(b, apply, { cls: false }); } catch (e) { /* 降级 */ }
      return b;
    };
    wrap.appendChild(mk('roads', '路网'));
    wrap.appendChild(mk('landmarks', '地标'));
    document.body.appendChild(wrap);
    applyMapLayerState();
  }

  // ---------- 玩家间社交 UI（点击对方角色：对话/送礼/好感/关系；📜 任务面板） ----------
  function injectSocialUI() {
    if (document.getElementById('af-task-btn')) return;
    const css = document.createElement('style');
    css.textContent = `
      /* P1-3：一级入口「任务」——木牌质感（tokens.css .af-rail-primary），点击区 ≥40px，正文 ≥14px */
      #af-task-btn { position: fixed; top: 46px; left: 10px; z-index:var(--af-z-rail); cursor: pointer; }
      #af-task-panel { position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index:var(--af-z-panel);
        width: 460px; max-width: 94vw; display: none; flex-direction: column;
        background: linear-gradient(180deg,var(--af-c-panel-deep),var(--af-c-panel-deep)); border: 2px solid var(--af-c-wood); border-radius:var(--af-r-5);
        box-shadow: 0 8px 30px var(--af-c-black-70); font: 13px "Microsoft YaHei", sans-serif; }
      #af-task-panel .hd { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--af-c-panel); }
      #af-task-panel .hd b { color: var(--af-c-gold); font-size:var(--af-font-size-sm); }
      #af-task-panel .hd .x { cursor: pointer; color: var(--af-c-text-dim); font-size:var(--af-font-size-md); padding: 0 6px; }
      #af-task-list { padding: 10px 14px; max-height: 380px; overflow-y: auto; }
      #af-task-list .tl-sum { color: var(--af-c-gold); font-size:var(--af-font-size-xs); padding: 2px 4px 8px; }
      #af-task-list .tl-chap { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); letter-spacing: 1px; margin: 8px 0 4px; border-bottom: 1px dashed var(--af-c-panel); }
      #af-task-list .tl-ch { margin-bottom: 5px; border-left: 3px solid var(--af-c-wood); background: var(--af-c-white-04); border-radius:var(--af-r-3); }
      #af-task-list .tl-ch.locked { opacity: .5; border-left-color: var(--af-c-panel); }
      #af-task-list .tl-ch-bar { padding: 7px 10px; cursor: pointer; font-size:var(--af-font-size-xs); }
      #af-task-list .tl-ch-bar b { color: var(--af-c-paper); }
      #af-task-list .tl-ch-prog { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); }
      #af-task-list .tl-ch-fin { color: var(--af-c-moss); font-size:var(--af-font-size-tiny); }
      #af-task-list .tl-ch-lock { color: var(--af-c-text-dim); font-size:var(--af-font-size-micro); }
      #af-task-list .tl-ch-theme { color: var(--af-c-gold); font-size:var(--af-font-size-micro); margin-left: 6px; }
      #af-task-list .tl-ch-next { padding: 0 10px 6px; color: var(--af-c-gold); font-size:var(--af-font-size-tiny); }
      #af-task-list .tl-ch-body { padding: 2px 10px 8px; }
      #af-task-list .tl-st { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; padding: 4px 6px; margin: 2px 0; border-radius:var(--af-r-2); background: var(--af-c-white-04); font-size:var(--af-font-size-tiny); }
      #af-task-list .tl-st.done { opacity: .55; }
      #af-task-list .tl-st-n { color: var(--af-c-paper); font-weight: 600; }
      #af-task-list .tl-st-d { color: var(--af-c-text-dim); flex: 1; min-width: 120px; }
      #af-task-list .tl-st-p { color: var(--af-c-gold); }
      #af-task-list .tl-st-r { color: var(--af-c-moss); }
      #af-task-list .tl-it { padding: 8px 10px; margin-bottom: 6px; background: var(--af-c-white-04); border-radius:var(--af-r-3); border-left: 3px solid var(--af-c-wood); }
      #af-task-list .tl-it.done { opacity: .55; border-left-color: var(--af-c-moss); }
      #af-task-list .tl-it b { color: var(--af-c-paper); }
      #af-task-list .tl-desc { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); margin-left: 6px; }
      #af-task-list .tl-prog { float: right; color: var(--af-c-gold); }
      #af-task-list .tl-reward { display: block; color: var(--af-c-moss); font-size:var(--af-font-size-tiny); margin-top: 3px; }
      #af-social-panel { position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index:var(--af-z-panel);
        width: 360px; max-width: 92vw; display: none; flex-direction: column;
        background: linear-gradient(180deg,var(--af-c-panel-deep),var(--af-c-panel-deep)); border: 2px solid var(--af-c-wood); border-radius:var(--af-r-5);
        box-shadow: 0 8px 30px var(--af-c-black-70); font: 13px "Microsoft YaHei", sans-serif; }
      #af-social-panel .hd { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--af-c-panel); }
      #af-social-panel .hd b { color: var(--af-c-gold); font-size:var(--af-font-size-sm); }
      #af-social-panel .hd .x { cursor: pointer; color: var(--af-c-text-dim); font-size:var(--af-font-size-md); padding: 0 6px; }
      #af-social-panel .bd { padding: 12px 14px; color: var(--af-c-text); }
      #af-social-panel input, #af-social-panel select { width: 100%; box-sizing: border-box; margin-bottom: 8px; padding: 7px 9px;
        background: var(--af-c-bg); color: var(--af-c-light-soft); border: 1px solid var(--af-c-panel); border-radius:var(--af-r-3); font: 13px "Microsoft YaHei", sans-serif; outline: none; }
      #af-social-panel .row { display: flex; gap: 8px; margin-bottom: 8px; }
      #af-social-panel .btn { flex: 1; padding: 8px; border: 0; border-radius:var(--af-r-3); font-size:var(--af-font-size-xs); cursor: pointer; color: var(--af-c-bg); }
      #af-social-panel .btn-g { background: var(--af-c-amber); }
      #af-social-panel .btn-b { background: var(--af-c-sky-deep); color: var(--af-c-light-soft); }
      #af-social-panel .st { color: var(--af-c-text-dim); font-size:var(--af-font-size-xs); min-height: 16px; }
    `;
    document.head.appendChild(css);
    // 📜 任务按钮（一级入口，木牌质感）+ 面板（手账质感）
    const tbtn = document.createElement('div');
    tbtn.id = 'af-task-btn';
    tbtn.className = 'af-rail-primary';
    tbtn.innerHTML = (window.AFUNI && window.AFUNI.icon) ? window.AFUNI.icon('task') + '任务' : '📜 任务';
    tbtn.title = '任务书：当前推荐 + 全部章节';
    document.body.appendChild(tbtn);
    const tpanel = document.createElement('div');
    tpanel.id = 'af-task-panel';
    tpanel.className = 'af-journal';
    tpanel.innerHTML = '<div class="hd"><b>📜 任务书</b><span class="x" id="af-task-x">✕</span></div><div id="af-task-list"><div style="color:var(--af-c-text-dim)">加载中…</div></div>';
    document.body.appendChild(tpanel);
    AFUNI.on(tbtn, () => { tpanel.style.display = 'flex'; refreshTasks(); });
    AFUNI.on(tpanel.querySelector('#af-task-x'), () => { tpanel.style.display = 'none'; }, { cls: false });
    // 点击玩家交互面板（手账质感）
    const spanel = document.createElement('div');
    spanel.id = 'af-social-panel';
    spanel.className = 'af-journal';
    spanel.innerHTML = `
      <div class="hd"><b id="af-sp-name">玩家</b><span class="x" id="af-sp-x">✕</span></div>
      <div class="bd">
        <div class="st" id="af-sp-state"></div>
        <input id="af-sp-talk" placeholder="💬 说点什么（近距离，好感 +2）">
        <div class="row">
          <button class="btn btn-g" id="af-sp-send">发送对话</button>
          <button class="btn btn-b" id="af-sp-fav">❤️ 好感</button>
        </div>
        <input id="af-sp-give" placeholder="🎁 送礼：物品id 数量（如 18 2，送木材×2）">
        <div class="row">
          <select id="af-sp-rel">
            <option value="friend">好友（好感30）</option>
            <option value="confidant">知己（好感60）</option>
            <option value="partner">伴侣（好感90）</option>
          </select>
          <button class="btn btn-b" id="af-sp-bind">💍 绑定</button>
          <button class="btn btn-b" id="af-sp-tp">✨ 传送</button>
        </div>
      </div>`;
    document.body.appendChild(spanel);
    let spTarget = null;
    window.__AF_OPEN_SOCIAL__ = (uid2, nick) => {
      spTarget = uid2;
      spanel.querySelector('#af-sp-name').textContent = '与 ' + nick + ' 互动';
      spanel.querySelector('#af-sp-state').textContent = '点 ❤️ 查看好感；/give 可送任意物品';
      spanel.querySelector('#af-sp-talk').value = '';
      spanel.querySelector('#af-sp-give').value = '';
      spanel.style.display = 'flex';
    };
    AFUNI.on(spanel.querySelector('#af-sp-x'), () => { spanel.style.display = 'none'; }, { cls: false });
    AFUNI.on(spanel.querySelector('#af-sp-send'), () => {
      const t = spanel.querySelector('#af-sp-talk').value.trim();
      if (t && spTarget) { sendSocial('talk', { target: spTarget, text: t }); spanel.querySelector('#af-sp-talk').value = ''; }
    });
    AFUNI.on(spanel.querySelector('#af-sp-fav'), () => { if (spTarget) sendSocial('fav', { target: spTarget }); }, { cls: false });
    spanel.querySelector('#af-sp-give').onkeydown = (e) => {
      if (e.key === 'Enter') {
        const m = /(\d+)\s*(\d*)/.exec(spanel.querySelector('#af-sp-give').value.trim());
        if (m && spTarget) { sendSocial('give', { target: spTarget, itemId: Number(m[1]), num: Number(m[2] || 1) }); spanel.querySelector('#af-sp-give').value = ''; }
      }
    };
    AFUNI.on(spanel.querySelector('#af-sp-bind'), () => {         if (spTarget) sendSocial('bind', { target: spTarget, type: spanel.querySelector('#af-sp-rel').value }); toast('已绑定 ' + spTarget, 'ok'); }, { cls: false });
    AFUNI.on(spanel.querySelector('#af-sp-tp'), () => { if (spTarget) sendSocial('tp', { target: spTarget }); }, { cls: false });
  }
  function openSocialPanel(uid2) {
    try {
      if (!window.__AF_OPEN_SOCIAL__) return;
      const p = remotePlayers.get(uid2);
      window.__AF_OPEN_SOCIAL__(uid2, p ? p.nick : uid2);
    } catch (e) {}
  }

  // ---------- 1:1 私聊：入口已合并到微信式浮层（af-wxdm-*），此处不再建「💬 私聊」同名按钮 ----------
  // 【af-account】审计结论：同屏曾有两个都叫「💬 私聊」的入口（左上 af-dm-* / 右下 af-wxdm-*），
  // 数据与状态各维护一份，玩家无法判断该点哪个。保留实现更完整的 wxdm（联系人 + 气泡流 + 司机会话），
  // 旧面板整体下线；dm_* 协议函数（onDmIn/onDmResult/dmCache…）保留不动 —— 收私聊时仍会在主聊天流留一行。
  // 若将来要从「点击玩家」直达会话，调 window.__AF_WXDM_OPEN__(uid) 即可（wxdm 段已导出）。
  function injectDmUI() {
    if (document.getElementById('af-dm-btn')) { try { document.getElementById('af-dm-btn').remove(); } catch (e) {} }
    try { const d = document.getElementById('af-dm-panel'); if (d) d.remove(); } catch (e) {} // 热重载残留清理
  }

  // ---------- 隐藏原版多存档槽（只留槽位 1 作为唯一入口） ----------
  function hideExtraSlots() {
    try {
      const scene = cc.director && cc.director.getScene();
      if (!scene) return;
      const canvas = scene.getChildByName('Canvas');
      if (!canvas) return;
      let uiStorage = null;
      canvas.walk(n => { if (!uiStorage && n.name === 'UiStorage') uiStorage = n; });
      if (!uiStorage) return;
      const pnl = uiStorage.getChildByName('pnlContent');
      if (!pnl) return;
      ['storageItem2', 'storageItem3'].forEach(name => {
        const it = pnl.getChildByName(name);
        if (it && it.active) { it.active = false; console.log('[AF] 已隐藏存档槽', name); }
      });
    } catch (e) {}
  }

  // ---------- C8 美术资产：服务端 /af/art-manifest + /af/art/{id}.png 交付 ----------
  // load(id) 取 PNG dataURL（缓存）；toSprite(id, {parent,x,y,w,h,name}) 挂 Cocos 节点（best-effort：
  // 无 Cocos 运行环境/节点不存在时静默 no-op，不碰原版外壳）。
  if (!window.__AF_ART__) {
    const art = {
      manifest: null,
      _cache: new Map(),
      _img: new Map(),
      fetchManifest() {
        if (this.manifest) return Promise.resolve(this.manifest);
        return fetch(SERVER + '/af/art-manifest')
          .then(r => r.json())
          .then(d => { this.manifest = (d && d.manifest) || null; return this.manifest; })
          .catch(() => { this.manifest = null; return null; });
      },
      item(id) {
        return this.manifest && this.manifest.queue ? this.manifest.queue.find(q => q.id === Number(id)) : null;
      },
      dataUrl(id) {
        if (this._cache.has(id)) return Promise.resolve(this._cache.get(id));
        return fetch(SERVER + '/af/art/' + Number(id) + '.png')
          .then(async r => {
            if (!r.ok) throw new Error('art ' + id + ' -> HTTP ' + r.status);
            const buf = new Uint8Array(await r.arrayBuffer());
            let bin = '';
            for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
            const url = 'data:image/png;base64,' + btoa(bin);
            this._cache.set(id, url);
            return url;
          });
      },
      image(id) {
        if (this._img.has(id)) return this._img.get(id);
        const p = this.dataUrl(id).then(u => new Promise((res, rej) => {
          const im = new Image();
          im.onload = () => { this._img.set(id, im); res(im); };
          im.onerror = e => rej(e);
          im.src = u;
        }));
        this._img.set(id, p);
        return p;
      },
      // Cocos 节点级贴图（复用 mapgrid 注入的 Texture2D/SpriteFrame 模式）
      toSprite(id, opts = {}) {
        try {
          if (typeof cc === 'undefined' || !cc.director) return null; // 无 Cocos 环境：静默 no-op
          const parent = opts.parent && opts.parent.isValid ? opts.parent : null;
          if (!parent) return null;
          const node = new cc.Node('afArt_' + id);
          const sprite = node.addComponent(cc.Sprite);
          parent.addChild(node);
          if (opts.x !== undefined || opts.y !== undefined) node.setPosition(cc.v2(opts.x || 0, opts.y || 0));
          if (opts.name) node.name = opts.name;
          this.image(id).then(im => {
            if (!sprite.isValid) return;
            const tex = new cc.Texture2D();
            tex.initWithElement(im);
            tex.handleLoadedTexture();
            const sf = new cc.SpriteFrame(tex);
            sf.setRect(new cc.Rect(0, 0, im.width, im.height));
            sprite.spriteFrame = sf;
            sprite.sizeMode = cc.Sprite.SizeMode.CUSTOM;
            node.width = opts.w || im.width;
            node.height = opts.h || im.height;
          }).catch(() => { try { node.destroy(); } catch (e) {} });
          return node;
        } catch (e) { console.warn('[AF] art.toSprite 跳过（Cocos 环境不可用）:', e && e.message); return null; }
      },
    };
    window.__AF_ART__ = art;
  }

  window.__AF__ = { uid, nick, get remotePlayers() { return remotePlayers; } };

  // ---------- P1 画面可视化测试钩子：仅当 localStorage.af.test==='1' 时注册 ----------
  // 泄漏防护：无旗标时 __AF_TEST__ 完全不定义（文本无障碍审计不受影响）
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('af.test') === '1') {
      window.__AF_TEST__ = {
        node() {
          const n = resolvePlayerNode();
          if (!n) return null;
          const p = n.getPosition();
          let scene = null;
          try {
            const mods = window.__AF_MODS__;
            const PM = mods && mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
            const pl = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
            if (pl) scene = pl.getSceneType();
          } catch (e) { /* ignore */ }
          return { x: Math.round(p.x), y: Math.round(p.y), scene };
        },
        serverPos() {
          if (lastAgentMovePayload) return { x: lastAgentMovePayload.x, y: lastAgentMovePayload.y, scene: lastAgentMovePayload.scene };
          return lastServerPos ? { x: lastServerPos.x, y: lastServerPos.y, scene: lastServerPos.scene } : null;
        },
        blackhole(n) {
          blackholeCount = Number(n) | 0;
        },
        // 诊断：Application.playerNode 与 PlayerMoudle._gPlayer.node 可能不是同一节点
        //（场景重载后一方变陈旧引用，position 语义随之失真）。两套都报出来供比对。
        nodes() {
          const out = {};
          const mods = window.__AF_MODS__;
          try {
            const App = mods && mods['Application'] && mods['Application'].exports;
            const a = App && App.default && App.default.getIns && App.default.getIns().playerNode;
            out.app = a ? { name: a.name, x: Math.round(a.getPosition().x), y: Math.round(a.getPosition().y), parent: a.parent ? a.parent.name : null, inScene: nodeInScene(a), valid: !!a.isValid } : null;
          } catch (e) { out.app = 'err ' + e.message; }
          try {
            const PM = mods && mods['PlayerMoudle'] && mods['PlayerMoudle'].exports;
            const p = PM && (PM._gPlayer || (PM.default && PM.default._gPlayer));
            const n = p && p.node;
            out.gp = n ? { name: n.name, x: Math.round(n.getPosition().x), y: Math.round(n.getPosition().y), parent: n.parent ? n.parent.name : null, inScene: nodeInScene(n), valid: !!n.isValid } : null;
          } catch (e) { out.gp = 'err ' + e.message; }
          try { out.same = !!(out.app && out.gp && typeof out.app !== 'string' && typeof out.gp !== 'string' && out.app.name === out.gp.name && out.app.x === out.gp.x && out.app.y === out.gp.y); } catch (e) { out.same = null; }
          out.resolved = (() => { const n = resolvePlayerNode(); if (!n) return null; const p = n.getPosition(); return { name: n.name, x: Math.round(p.x), y: Math.round(p.y) }; })();
          out.mods = Object.keys(mods || {}).filter((k) => /player|app|game|scene/i.test(k)).slice(0, 14);
          out.cands = [];
          try {
            const scene = cc.director && cc.director.getScene();
            if (scene && scene.walk) scene.walk((n) => {
              if (out.cands.length >= 8 || !n || !n.isValid) return;
              const isP = n.name && /player/i.test(n.name);
              const wk = hasWalkAbility(n);
              if (!isP && !wk) return;
              out.cands.push({ name: n.name, walk: wk, parent: n.parent ? n.parent.name : null, x: Math.round(n.getPosition().x), y: Math.round(n.getPosition().y) });
            });
          } catch (e) { out.cands = 'err ' + e.message; }
          out.ciTexErrs = (window.__AF_CI_ERR__ || []).slice(0, 8);
          out.ciTexErrCount = (window.__AF_CI_ERR__ || []).length;
          return out;
        },
        floatCount() {
          return floatTextCount;
        },
        doneCount() {
          return agentMoveDoneCount;
        },
        diag() {
          const n = resolvePlayerNode();
          const item = n ? getPlayerItem(n) : null;
          return {
            node: !!n,
            item: !!item,
            itemMethods: item ? Object.getOwnPropertyNames(Object.getPrototypeOf(item) || {}).filter((k) => typeof item[k] === 'function').slice(0, 8) : null,
            lastMove: lastAgentMovePayload,
            pending: !!agentPending,
            pendingAgeMs: agentPending ? Date.now() - agentPending.at : null,
            nodePos: n ? { x: Math.round(n.getPosition().x), y: Math.round(n.getPosition().y) } : null,
            tweens: agentMoveTweens.length,
            arrive: {
              target: agentMoveTarget, index: agentArriveIndex, sent: agentArriveSent,
              hosted: hostedAgentOnline, pos: readPlayerPos(), connected,
            },
          };
        },
      };
      console.log('[AF] __AF_TEST__ 测试钩子已注册（af.test=1）');
    }
  } catch (e) { /* ignore */ }

  console.log('[AF] AgentFarm2 注入层就绪 uid=' + uid + ' nick=' + nick + ' sync=' + syncReady);

  tryAutoLogin(); // 启动流程：自动登录或弹登录框（放在所有定义之后）

  // ★ 区域名兜底定时器：每 500ms 强制覆盖，防止原版代码在 mod 之前写入旧名
  setInterval(() => { try { injectAreaName(); } catch (e) {} }, 500);

  /* ══════════════════════════════════════════════════════════════════════════
   * af-trade：农业与物资 + 市场回执（第二轮 UI 修复 · 交易与农业分区）
   * 依赖：ws/connected/toast/afSendAct/afFetchJson/afApi/nameOf/afHold（本文件上方）
   * 不改动 af-ui/**、server/**、tools/**；样式走独立 <style id="af-trade-css">。
   * ══════════════════════════════════════════════════════════════════════════ */

  // act 回执统一出口（ws 分支 'result' | 'act_result' 调用）
  const AF_ACT_CN = {
    till: '犁地', plant: '播种', water: '浇水', harvest: '收获', chop: '砍树',
    fish: '钓鱼', mine: '挖矿', place: '安装', recycle: '回炉', buy: '购买', trade: '市场',
  };
  const AF_ACT_MARKET = ['trade', 'recycle', 'buy'];
  const AF_ACT_FARM = ['till', 'plant', 'water', 'harvest', 'chop', 'fish', 'mine', 'place'];
  function afActCn(a) { return AF_ACT_CN[a] || a; }
  window.__AF_ACT_RESULT__ = function (msg) {
    if (!msg || typeof msg !== 'object') return;
    const action = String(msg.action || '');
    const isMkt = AF_ACT_MARKET.indexOf(action) >= 0;
    const isFarm = AF_ACT_FARM.indexOf(action) >= 0;
    if (!isMkt && !isFarm) return;                       // 其它动作（社交/任务等）不在此回显
    // P0-3：只认 requestId 回执更新 pending（旧服务端不带 requestId 时按 action 兜底清最早一条）
    const requestId = String(msg.requestId || '');
    if (requestId) afResolvePending(requestId);
    else if (AFSTATE) { try { AFSTATE.endActByAction(action); } catch (e) {} }
    const ok = !!msg.ok;
    const text = String(msg.msg || (ok ? '完成' : '失败'));
    const line = (ok ? '✅ ' : '❌ ') + afActCn(action) + '：' + text;
    // 失败必进聊天流（含「这块地是 X 的，不能替他种」）；成功也进流，进村日志可回溯
    if (window.__AF_CHAT_ADD__) window.__AF_CHAT_ADD__('系统', line);
    // toast：失败一律提示（人话原因）；成功只在相关面板打开时提示，避免日常操作刷屏
    const mktEl = document.getElementById('af-market-panel');
    const farmEl = document.getElementById('af-farm-panel');
    const mktOpen = !!(mktEl && mktEl.style.display === 'flex');
    const farmOpen = !!(farmEl && farmEl.style.display === 'flex');
    if (!ok || (isMkt && mktOpen) || (isFarm && farmOpen)) toast(text, ok ? 'ok' : 'err');
    // 结算后刷新对应面板（金币/挂单/地块状态都变了）；失败即回滚到服务端权威状态。
    // P0-3：面板正在输入时广播不覆盖草稿 —— 挂起到 blur 后补刷。
    flushAfRefresh();
  };

  // ── 农田与物资面板 ────────────────────────────────────────────────────────
  // 洒水器价格口径：server/src/market/shop.ts:84 杂货店（npc13）货架 [77,200] [78,500] [79,1200]
  const AF_SPRINKLERS = [{ id: 77, price: 200 }, { id: 78, price: 500 }, { id: 79, price: 1200 }];
  const AF_SPRINKLER_RANGE = { 1: '3×3', 2: '5×5', 3: '7×7' };
  const AF_FARM_DIRS = [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
  const afFarm = { plots: [], plotMap: new Map(), sprinklers: [], summary: null, err: '', loadAt: 0, dx: 0, dy: 0, seed: 0 };

  function afFarmCell() {
    const me = afMyCell();
    if (!me) return null;
    return { gx: me.gx + afFarm.dx, gy: me.gy + afFarm.dy, mine: me };
  }

  function afFarmSeedList() {
    // 可播种子：items.type=4（种子类）；优先展示背包里有的
    const seeds = afItems.list.filter(it => it.type === 4);
    const held = seeds.filter(it => (afHold(it.id) || 0) > 0);
    return (held.length ? held : seeds);
  }

  function afFarmRender() {
    const bd = document.getElementById('af-farm-bd');
    if (!bd) return;
    afTradeCss();
    const s = afFarm.summary || {};
    const me = afMyCell();
    const cell = afFarmCell();
    const plot = cell ? afFarm.plotMap.get(cell.gx + ',' + cell.gy) : null;
    const cropPlot = plot && plot.cropId != null ? plot : null;   // cropId=null 是「犁过但没种」的地，不是作物
    const steal = Number(s.stealable || 0);
    let h = '';

    // 总览 + 偷菜说明
    h += '<div class="af-trade-card">' +
      '<div style="font-size:var(--af-font-size-tiny)">我的地 <b>' + (s.minePlots != null ? s.minePlots : '?') + '</b>　' +
      '我的熟 <b class="af-trade-ok">' + (s.ripeMine != null ? s.ripeMine : '?') + '</b>　' +
      '别人熟 <b>' + (s.ripeOthers != null ? s.ripeOthers : '?') + '</b>　' +
      '可偷 <b class="af-trade-err">' + steal + '</b> 株</div>' +
      '<div class="af-trade-fee" style="margin:6px 0 0">偷菜：<b>别人成熟</b>的作物也能收（单次最多 5 株），收完作物消失、归属不变；' +
      '但<b>不能给别人种地</b> —— 播种只认「你自己犁过的地」，落在别人地里的播种会被服务端丢弃并回执。<br>' +
      '生长按游戏日慢慢长，长熟了才能收获（面板里会显示长到第几天）。</div>' +
      (afFarm.err ? '<div class="af-trade-err" style="font-size:var(--af-font-size-micro);margin-top:4px">' + escHtml(afFarm.err) + '</div>' : '') +
      '</div>';

    // 目标格选择（3×3 邻格；服务端要求「站在目标相邻格」）
    h += '<div class="af-trade-hd">目标格（你周围）</div>';
    if (!me) {
      h += '<div class="af-trade-dim" style="font-size:var(--af-font-size-tiny)">取不到你的位置 —— 进村后（或移动一步）再打开。</div>';
    } else {
      h += '<div class="af-trade-row" style="align-items:flex-start;gap:10px">' +
        '<div class="af-trade-grid">' + AF_FARM_DIRS.map(d => {
          const on = d[0] === afFarm.dx && d[1] === afFarm.dy;
          const lbl = (d[0] === 0 && d[1] === 0) ? '·' : (d[1] < 0 ? '↑' : d[1] > 0 ? '↓' : '') + (d[0] < 0 ? '←' : d[0] > 0 ? '→' : '');
          return '<span class="af-trade-btn ' + (on ? 'on me' : '') + '" data-fdx="' + d[0] + '" data-fdy="' + d[1] + '">' + (lbl || '·') + '</span>';
        }).join('') + '</div>' +
        '<div style="flex:1;font-size:var(--af-font-size-tiny);line-height:1.5">' +
          '选中 <b>(' + (cell ? cell.gx : '?') + ',' + (cell ? cell.gy : '?') + ')</b>' +
          (cropPlot
            ? '<br>' + escHtml(cropPlot.cropName || nameOf(cropPlot.cropId)) +
              /* P1-4：不再展示「第 X/Y 天」，改为玩家视角的剩余动作（还需 N 天 / 明天成熟 / 今天就能收） */
              (cropPlot.ripe ? ' <b class="af-trade-ok">已成熟，今天就能收</b>'
                : (cropPlot.days != null && cropPlot.growDay != null
                  ? (cropPlot.days - cropPlot.growDay <= 1 ? ' <b>明天成熟</b>' : '还需 <b>' + (cropPlot.days - cropPlot.growDay) + ' 天</b>')
                  : '')) +
              '<br><span class="af-trade-dim">主人：' + escHtml(cropPlot.ownerNick || afNickOf(cropPlot.owner)) + '</span>' +
              (cropPlot.mine ? '' : (cropPlot.ripe ? ' <span class="af-trade-err">可偷</span>' : '')) +
              (cropPlot.watered ? ' <span class="af-trade-dim">· 已浇水</span>' : ' <span class="af-trade-dim">· 还需浇 1 次水</span>')
            : '<br><span class="af-trade-dim">' + (plot
                ? ('已犁过（主人：' + escHtml(plot.ownerNick || afNickOf(plot.owner)) + '）' + (plot.mine ? '，可播种' : '，你不能替他种'))
                : '这块没作物（可犁地/播种）') + '</span>') +
        '</div></div>';
    }

    // 农事按钮（P0-2a：playerAct=false 时置灰，点击转 Agent 委托）
    const farmBtnCls = afPlayerAct ? '' : ' af-off';
    const farmBtnAttr = afPlayerAct ? '' : ' title="当前需由 Agent 代做（点击即委托）"';
    h += '<div class="af-trade-row" style="margin-top:6px">' +
      '<span class="af-trade-btn' + farmBtnCls + '"' + farmBtnAttr + ' data-act="till">犁地</span>' +
      '<span class="af-trade-btn' + farmBtnCls + '"' + farmBtnAttr + ' data-act="water">浇水</span>' +
      '<span class="af-trade-btn pri' + farmBtnCls + '"' + farmBtnAttr + ' data-act="harvest">收获/偷菜</span>' +
      '</div>';
    const seeds = afFarmSeedList();
    if (!afFarm.seed && seeds.length) afFarm.seed = seeds[0].id;
    h += '<div class="af-trade-row">' +
      '<span class="af-trade-dim" style="font-size:var(--af-font-size-tiny)">播种</span>' +
      '<select id="af-farm-seed" class="af-trade-input" style="width:auto;max-width:150px">' +
        (seeds.length ? seeds.map(it => '<option value="' + it.id + '"' + (it.id === afFarm.seed ? ' selected' : '') + '>' +
          escHtml(it.name) + '（持有' + (afHold(it.id) == null ? '?' : afHold(it.id)) + '）</option>').join('')
          : '<option value="">没有种子（先去杂货店买）</option>') +
      '</select>' +
      '<span class="af-trade-btn pri' + farmBtnCls + '"' + farmBtnAttr + ' data-act="plant">播种</span>' +
      '</div>';

    // 我的农田列表
    h += '<div class="af-trade-hd">农田清单（我的 ' + afFarm.plots.filter(p => p.mine).length +
      ' · 别人熟 ' + afFarm.plots.filter(p => !p.mine && p.ripe).length + ' · 全服 ' + afFarm.plots.length + '）</div>';
    const minePlots = afFarm.plots.filter(p => p.mine && p.cropId != null);
    const others = afFarm.plots.filter(p => !p.mine && p.ripe && p.cropId != null);
    const emptyMine = afFarm.plots.filter(p => p.mine && p.cropId == null).length;
    const list = minePlots.concat(others).slice(0, 12);
    h += '<div class="af-trade-list">' + (list.length ? list.map(p => {
      const can = p.mine;
      return '<div class="af-trade-line" data-goto="' + p.x + ',' + p.y + '">' +
        '<span class="nm">' + (p.ripe ? '🌾 ' : '🌱 ') + escHtml(p.cropName || nameOf(p.cropId)) +
        ' <span class="af-trade-dim">(' + p.x + ',' + p.y + ')' +
        (p.ripe ? ' 可收获' : (p.days != null && p.growDay != null ? (p.days - p.growDay <= 1 ? ' 明天成熟' : '还需 ' + (p.days - p.growDay) + ' 天') : '')) +
        (p.watered ? ' · 已浇' : '') + (p.mine ? '' : ' · ' + escHtml(p.ownerNick || afNickOf(p.owner))) + '</span></span>' +
        (p.ripe ? '<span class="af-trade-btn pri' + farmBtnCls + '"' + farmBtnAttr + ' data-harvest="' + p.x + ',' + p.y + '">' + (can ? '收' : '偷') + '</span>' : '') +
        '</div>';
    }).join('') + (emptyMine ? '<div class="af-trade-dim" style="font-size:var(--af-font-size-micro)">另有 ' + emptyMine + ' 块自己的空地待播种</div>' : '')
      : '<span class="af-trade-dim">' + (afFarm.err ? escHtml(afFarm.err) : (emptyMine ? '有 ' + emptyMine + ' 块自己的空地待播种' : '还没有可显示的地块')) + '</span>') + '</div>';

    // 洒水器
    h += '<div class="af-trade-hd">洒水器（杂货店货架价）</div>';
    h += '<div class="af-trade-row">' + AF_SPRINKLERS.map(sp =>
      '<span class="af-trade-btn' + farmBtnCls + '"' + farmBtnAttr + ' data-buy="' + sp.id + '">' + escHtml(nameOf(sp.id)) + ' ' + sp.price + '币' +
      '<span class="af-trade-dim"> 持有' + (afHold(sp.id) == null ? '?' : afHold(sp.id)) + '</span></span>').join('') + '</div>';
    h += '<div class="af-trade-row"><span class="af-trade-btn' + farmBtnCls + '"' + farmBtnAttr + ' data-act="place-sprinkler">安装到选中格</span>' +
      '<span class="af-trade-dim" style="font-size:var(--af-font-size-micro)">每天自动浇水 2 次；覆盖：初级 3×3 · 中级 5×5 · 高级 7×7</span></div>';
    h += '<div class="af-trade-list">' + (afFarm.sprinklers.length
      ? afFarm.sprinklers.map(sp => '<div class="af-trade-line"><span class="nm">💧 (' + sp.x + ',' + sp.y + ') 覆盖 ' +
          (AF_SPRINKLER_RANGE[sp.range] || (sp.range + '×' + sp.range)) + ' <span class="af-trade-dim">' + escHtml(sp.ownerNick || afNickOf(sp.owner)) + '</span></span></div>').join('')
      : '<span class="af-trade-dim">' + (afFarm.err ? '覆盖范围需要更新的服务端' : '村里还没有已登记的洒水器') + '</span>') + '</div>';

    // 回炉
    h += '<div class="af-trade-hd">打铁炉回炉</div>';
    const woodPrice = (afItemOf(18) || {}).sellPrice || 2;
    h += '<div class="af-trade-row">' +
      '<span class="af-trade-dim" style="font-size:var(--af-font-size-tiny)">木材 持有 ' + (afHold(18) == null ? '?' : afHold(18)) + '</span>' +
      '<input id="af-farm-rec-qty" class="af-trade-input" type="number" min="1" step="1" value="1">' +
      '<span class="af-trade-btn' + farmBtnCls + '"' + farmBtnAttr + ' data-act="recycle">回炉</span>' +
      '<span class="af-trade-dim" style="font-size:var(--af-font-size-micro)">约 ' + woodPrice + ' 金币/个（回收价低于订单簿卖方实收 90%）</span>' +
      '</div>';

    bd.innerHTML = h;
    /* P0-2a 首屏说明（正面口径）：直接能做的 / 需要 Agent 代做的，一句话说清 */
    if (!afPlayerAct) {
      const w = document.createElement('div');
      w.className = 'af-trade-err';
      w.style.cssText = 'font-size:var(--af-font-size-micro);line-height:1.5;margin-top:8px';
      w.textContent = '你可以直接：走路 / 看世界 / 聊天；农事和交易由 Agent 代做（按钮已置灰，点击即把委托发给 Agent）。';
      bd.appendChild(w);
    }
    afFarmBind();
  }

  function afFarmBind() {
    const bd = document.getElementById('af-farm-bd');
    if (!bd) return;
    bd.querySelectorAll('[data-fdx]').forEach(b => {
      aOn(b, () => { afFarm.dx = Number(b.getAttribute('data-fdx')); afFarm.dy = Number(b.getAttribute('data-fdy')); afFarmRender(); });
    });
    bd.querySelectorAll('[data-goto]').forEach(b => {
      aOn(b, () => {
        const xy = String(b.getAttribute('data-goto')).split(',');
        const me = afMyCell();
        if (!me) return;
        const dx = Number(xy[0]) - me.gx, dy = Number(xy[1]) - me.gy;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) { toast('这块地不在你相邻格，先走过去', 'err'); return; }
        afFarm.dx = dx; afFarm.dy = dy;
        afFarmRender();
      });
    });
    bd.querySelectorAll('[data-harvest]').forEach(b => {
      aOn(b, () => {
        if (b.__afRid) return; // pending 中不重发（只认 requestId 回执）
        const xy = String(b.getAttribute('data-harvest')).split(',');
        const rid = afSendAct('harvest', afCellPx(Number(xy[0]), Number(xy[1])));
        if (rid) afSetPending(b, rid);
      });
    });
    bd.querySelectorAll('[data-act]').forEach(b => {
      aOn(b, () => {
        if (b.__afRid) return;
        const rid = afFarmDo(b.getAttribute('data-act'));
        if (rid) afSetPending(b, rid);
      });
    });
    bd.querySelectorAll('[data-buy]').forEach(b => {
      aOn(b, () => {
        if (b.__afRid) return;
        const rid = afSendAct('buy', { itemId: Number(b.getAttribute('data-buy')), count: 1 });
        if (rid) afSetPending(b, rid);
      });
    });
    const seedSel = document.getElementById('af-farm-seed');
    if (seedSel) seedSel.addEventListener('change', (e) => { afFarm.seed = Number(e.target.value) || 0; });
  }

  function afFarmDo(kind) {
    const cell = afFarmCell();
    if (!cell) { toast('取不到你的位置，先移动一步', 'err'); return null; }
    const px = afCellPx(cell.gx, cell.gy);
    if (kind === 'till') { return afSendAct('till', px) || null; }
    if (kind === 'water') { return afSendAct('water', px) || null; }
    if (kind === 'harvest') { return afSendAct('harvest', px) || null; }
    if (kind === 'plant') {
      const seed = afFarm.seed || Number((document.getElementById('af-farm-seed') || {}).value);
      if (!seed) { toast('先选一种种子', 'err'); return null; }
      return afSendAct('plant', Object.assign({ itemId: seed }, px)) || null;
    }
    if (kind === 'place-sprinkler') {
      const held = AF_SPRINKLERS.filter(sp => (afHold(sp.id) || 0) > 0);
      if (!held.length) { toast('背包里没有洒水器，先买一个', 'err'); return null; }
      return afSendAct('place', Object.assign({ itemId: held[0].id }, px)) || null;
    }
    if (kind === 'recycle') {
      const q = Number((document.getElementById('af-farm-rec-qty') || {}).value);
      if (!Number.isInteger(q) || q <= 0) { toast('回炉数量需为正整数', 'err'); return null; }
      const have = afHold(18);
      if (have != null && have < q) { toast('木材不足：持有 ' + have + '，要回炉 ' + q, 'err'); return null; }
      return afSendAct('recycle', { itemId: 18, qty: q }) || null;
    }
    return null;
  }

  async function afFarmLoad() {
    const bd = document.getElementById('af-farm-bd');
    if (!bd) return;
    if (!bd.querySelector('[data-fdx]')) bd.innerHTML = '<span class="af-trade-dim">加载中…</span>';
    const panel = document.getElementById('af-farm-panel');
    afLoadItems().then(() => { if (panel && panel.style.display === 'flex') afFarmRender(); });
    const r = await afFetchJson('/af/farm');
    if (!r.ok || !r.json) {
      afFarm.err = afDegradeText(r);
      afFarm.plots = []; afFarm.plotMap = new Map(); afFarm.sprinklers = []; afFarm.summary = null;
      afFarmRender();
      return;
    }
    afFarm.err = r.json.truncated ? '地块过多，只显示最近 500 条' : '';
    afFarm.plots = Array.isArray(r.json.plots) ? r.json.plots : [];
    afFarm.plotMap = new Map(afFarm.plots.map(p => [p.x + ',' + p.y, p]));
    afFarm.sprinklers = Array.isArray(r.json.sprinklers) ? r.json.sprinklers : [];
    afFarm.summary = r.json.summary || null;
    afFarm.loadAt = Date.now();
    afFarmRender();
  }

  function injectAfTradeUI() {
    if (document.getElementById('af-farm-panel')) return;
    afTradeCss();
    // 入口按钮：右侧栈 462px（设置）之下续排，避免与既有 18 个入口争位
    const btn = document.createElement('div');
    btn.id = 'af-farm-btn';
    btn.textContent = '🌾 农田';
    btn.title = '农田/偷菜/洒水器/回炉（农业与物资）';
    btn.setAttribute('role', 'button');
    btn.setAttribute('aria-label', '农田与物资');
    btn.style.cssText = 'position:fixed;right:10px;top:110px;z-index:var(--af-z-rail);cursor:pointer;' +
      'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
      'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40);transition:all var(--af-d-fast) ease';
    afExtraRoot().appendChild(btn);
    btn.className = 'af-rail-primary';   // P1-3：一级入口「农田」木牌质感（点击区 ≥40px，正文 ≥14px）

    const panel = document.createElement('div');
    panel.id = 'af-farm-panel';
    panel.className = 'af-journal';
    panel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:400px;max-width:94vw;display:none;flex-direction:column;' +
      'background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);' +
      'border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);' +
      'box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
    panel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)">' +
      '<b style="color:var(--af-c-gold)">农田与物资</b>' +
      '<span style="font-size:var(--af-font-size-micro);color:var(--af-c-text-dim)">偷菜允许 · 替人种地不允许</span>' +
      '<span id="af-farm-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px;margin-left:auto">✕</span></div>' +
      '<div id="af-farm-bd" style="padding:12px;line-height:1.65;max-height:72vh;overflow-y:auto"></div>';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '农田与物资');
    afExtraRoot().appendChild(panel);
    window.__AF_FARM_REFRESH__ = () => { if (panel.style.display === 'flex') afFarmLoad(); };
    // 入口角标：可偷 N 株（不打开面板也能看见）。90s 轻轮询 + 回到前台补一次。
    function afFarmBadge() {
      const host = document.getElementById('af-farm-btn');
      if (!host) return;
      const steal = Number((afFarm.summary || {}).stealable || 0);
      let b = document.getElementById('af-farm-steal-dot');
      if (steal > 0) {
        if (!b) {
          b = document.createElement('span');
          b.id = 'af-farm-steal-dot';
          b.className = 'af-trade-badge';
          b.style.cssText = 'position:absolute;top:-6px;right:-6px;margin:0';
          host.appendChild(b);
        }
        b.style.display = '';
        b.textContent = steal > 99 ? '99+' : String(steal);
      } else if (b) { b.textContent = ''; b.style.display = 'none'; }
    }
    async function afFarmSummaryPoll() {
      if (document.hidden) return;
      const r = await afFetchJson('/af/farm');
      if (r.ok && r.json) { afFarm.summary = r.json.summary || null; afFarmBadge(); }
    }
    if (btn.style) btn.style.position = 'fixed';   // 角标 absolute 定位的参照系
    // 注意：本函数在 tryAutoLogin 期间被调用，而 afFarm 数组声明在文件更下方（TDZ）——
    // 首帧读取必须让出到下一个 tick，否则 InjectError: Cannot access 'afFarm' before initialization。
    setTimeout(afFarmBadge, 0);
    setTimeout(afFarmSummaryPoll, 4000);
    setInterval(afFarmSummaryPoll, 90000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) afFarmSummaryPoll(); });
    aOn(btn, () => {
      if (panel.style.display === 'flex') { panel.style.display = 'none'; return; }
      panel.style.display = 'flex';
      afFarmLoad();
    });
    aOn(document.getElementById('af-farm-x'), () => { panel.style.display = 'none'; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panel.style.display === 'flex') panel.style.display = 'none'; });
  }

  // ---------- P1-3：更多 → 村庄手账（二级抽屉）
  // 右侧默认只留 5 个一级入口：Agent / 任务 / 农田 / 聊天 / 更多。
  // 行情、加工、图鉴、大地图、快传、日程、私聊、日记、人设卡、人物志、委托、认领、日报、帮助、设置、图层
  // 全部收进「更多」面板（同一功能只留一个入口；私聊入口已合并到一级「聊天」桥接）。
  // 面板本体挂 afExtraRoot()（R10.1：常驻根不新增）；打开走既有面板逻辑（.click() 复用原按钮处理器）。 ----------
  function injectJournalUI() {
    if (document.getElementById('af-more-btn')) return;
    const css = document.createElement('style');
    css.textContent = `
      #af-more-btn { position: fixed; right: 10px; bottom: 56px; z-index: var(--af-z-rail,99990); cursor: pointer; }
      #af-village-journal { position: fixed; top: 50%; left: 50%; transform: translate(-50%,-50%); z-index: var(--af-z-panel-hi,100001);
        width: min(480px, 94vw); max-height: 80vh; display: none; flex-direction: column; overflow: hidden; }
      #af-village-journal .af-jr-bd { padding: 12px 14px; overflow-y: auto; line-height: 1.6; }
      #af-village-journal .af-jr-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
      #af-village-journal .af-jr-sec { color: var(--af-c-wood); font-size: var(--af-font-size-xs); letter-spacing: 1px;
        margin: 12px 0 4px; border-bottom: 1px dashed var(--af-c-wood); }
      #af-village-journal .af-jr-note { font-size: var(--af-font-size-xs); color: var(--af-c-ink-soft); }
      #af-village-journal .af-jr-table { width: 100%; border-collapse: collapse; font-size: var(--af-font-size-xs); }
      #af-village-journal .af-jr-table th, #af-village-journal .af-jr-table td { border: 1px solid var(--af-c-wood-edge);
        padding: 3px 6px; text-align: left; }
      #af-village-journal .af-jr-table th { color: var(--af-c-wood); }
      #af-village-journal .af-jr-loading, #af-village-journal .af-jr-empty { color: var(--af-c-ink-soft); font-size: var(--af-font-size-xs); padding: 6px 0; }
      @media (max-width: 520px) { #af-village-journal .af-jr-grid { grid-template-columns: 1fr; } }
    `;
    document.head.appendChild(css);

    const moreBtn = document.createElement('div');
    moreBtn.id = 'af-more-btn';
    moreBtn.className = 'af-rail-primary';
    moreBtn.innerHTML = (window.AFUNI && window.AFUNI.icon) ? window.AFUNI.icon('more') + '更多' : '更多';
    moreBtn.title = '村庄手账：行情 / 加工 / 图鉴 / 大地图 / 快传 / 日程 / 私聊 / 日记 / 设置';
    afExtraRoot().appendChild(moreBtn);

    const journal = document.createElement('div');
    journal.id = 'af-village-journal';
    journal.className = 'af-journal';
    journal.innerHTML = '<div class="hd"><b>村庄手账</b><span class="x" id="af-jr-x">✕</span></div><div class="af-jr-bd" id="af-jr-bd"></div>';
    afExtraRoot().appendChild(journal);

    const bd = journal.querySelector('#af-jr-bd');
    const close = () => { journal.style.display = 'none'; };
    AFUI.on(moreBtn, () => {
      if (journal.style.display === 'flex') { close(); return; }
      renderJournal();
      journal.style.display = 'flex';
      try { journal.querySelector('#af-jr-x').focus(); } catch (e) {}
    });
    AFUI.on(journal.querySelector('#af-jr-x'), close, { cls: false });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && journal.style.display === 'flex') close(); });
    document.addEventListener('pointerdown', (e) => {
      if (journal.style.display !== 'flex') return;
      if (journal.contains(e.target) || moreBtn.contains(e.target)) return;
      close();
    });

    function entry(iconName, label, targetId, title, count) {
      const b = document.createElement('div');
      b.className = 'af-sec-entry';
      b.innerHTML = (window.AFUNI && window.AFUNI.icon) ? window.AFUNI.icon(iconName) : '';
      const t = document.createElement('span');
      t.textContent = label;
      b.appendChild(t);
      if (count != null) {
        const c = document.createElement('span');
        c.className = 'af-sec-count';
        c.textContent = String(count);
        b.appendChild(c);
      }
      b.title = String(title || label);
      AFUI.on(b, () => {
        const target = document.getElementById(targetId);
        if (!target) { toast('这个入口还没准备好', 'err'); return; }
        if (targetId === 'af-roster-btn') {   // 人物志面板原本不置 display，这里补上
          const p = document.getElementById('af-roster-panel');
          if (p) p.style.display = 'flex';
          target.click();
          return;
        }
        if (targetId === 'af-map-layers') {   // 图层开关是双按钮组：点第一枚（路网）切换
          const first = target.querySelector('button');
          if (first) first.click();
          return;
        }
        target.click();   // 复用原按钮处理器：面板/浮层逻辑零改动
      }, { cls: false });
      return b;
    }

    function renderJournal() {
      bd.innerHTML = '';
      const grid = document.createElement('div');
      grid.className = 'af-jr-grid';
      const secV = document.createElement('div');
      secV.className = 'af-jr-sec';
      secV.textContent = '村庄手账';
      const entries = [
        ['market', '行情', 'af-market-btn', '订单簿行情、挂单与最近成交'],
        ['craft', '加工', 'af-craft-btn', '料理台加工链与倒计时'],
        ['book', '图鉴', 'af-poi-btn', '全村 POI 文本地图（开发态内容）'],
        ['map', '大地图', 'af-bigmap-btn', '当前位置、附近地标与周边方格'],
        ['relay', '快传', 'af-relay-btn', '选地标直接前往'],
        ['calendar', '日程', 'af-npc-btn', '全村 NPC 当前活动'],
        ['dm', '私聊', 'af-wxdm-btn', '微信式私聊（与一级「聊天」同一会话）'],
        ['diary', '日记', 'af-diary-btn', 'Agent 写给你的日记'],
        ['card', '人设卡', 'af-card-btn', '你的人设卡 / 抽卡'],
        ['users', '人物志', 'af-roster-btn', '全村人物关系'],
        ['delegate', '委托', 'af-delegate-btn', '委托栏（随 Agent 夜间活动解锁）'],
        ['claim', '认领', 'af-claim-btn', '资源租约认领查看'],
        ['report', '日报', 'af-report-btn', '经济概况 + 活跃统计 + 经济总账'],
        ['help', '帮助', 'af-help-btn', '快捷操作与斜杠命令'],
        ['settings', '设置', 'af-settings-btn', '名牌显隐 / 音量 / 退出登录'],
        ['layers', '路网/地标', 'af-map-layers', '小地图图层显隐（点击切换路网）'],
      ];
      for (const [icon, label, id, title] of entries) {
        // 开发态门控内容（图鉴）默认不进手账；window.AF_DEV_UI=1 时恢复
        if (id === 'af-poi-btn' && !window.AF_DEV_UI) continue;
        grid.appendChild(entry(icon, label, id, title));
      }
      bd.appendChild(secV);
      bd.appendChild(grid);
      renderEconomyLedger();
      renderNewbieGuard();
    }

    // ---- P1-4 经济护栏：/af/economy-design 金币 Faucet/Sink 清单展示（服务端已有该端点） ----
    function renderEconomyLedger() {
      const sec = document.createElement('div');
      sec.className = 'af-jr-sec';
      sec.textContent = '经济总账（金币水龙头 / 水槽）';
      bd.appendChild(sec);
      const box = document.createElement('div');
      box.innerHTML = '<div class="af-jr-loading">正在读取服务端经济设计总账…</div>';
      bd.appendChild(box);
      afFetchJson('/af/economy-design').then((r) => {
        if (!r.ok || !r.json) {
          box.innerHTML = '<div class="af-jr-empty">' + escHtml(afDegradeText(r)) + '</div>';
          return;
        }
        const j = r.json;
        let h = '';
        h += '<div class="af-jr-note">版本 v' + escHtml(j.tableVersion != null ? j.tableVersion : '?') +
          ' · 通胀目标带 ' + escHtml(Number(j.inflationTarget && j.inflationTarget.bandLow) || '?') + '–' +
          escHtml(Number(j.inflationTarget && j.inflationTarget.bandHigh) || '?') +
          ' · 当前指数 ' + escHtml(j.actual && j.actual.inflationIndex != null ? Number(j.actual.inflationIndex).toFixed(2) : '—') + '</div>';
        // 政策（水龙头参数）
        const pol = j.policy || {};
        h += '<table class="af-jr-table"><tr><th>水龙头（投放）</th><th>设计值</th></tr>';
        h += '<tr><td>种子价格系数</td><td>×' + escHtml(pol.seedPriceMul != null ? pol.seedPriceMul : '?') + '</td></tr>';
        const gather = j.gather || {};
        const gk = Object.keys(gather);
        if (gk.length) {
          h += '<tr><td>采集投放</td><td>' + escHtml(gk.slice(0, 6).map((k) => k + ':' + JSON.stringify(gather[k]).slice(0, 40)).join('，')) + '</td></tr>';
        }
        h += '</table>';
        // 作物 ROI（水龙头明细）
        h += '<table class="af-jr-table"><tr><th>作物（水龙头）</th><th>种子</th><th>售价</th><th>ROI</th><th>周期</th></tr>';
        for (const c of (j.crops || []).slice(0, 10)) {
          h += '<tr><td>' + escHtml(c.name || ('#' + c.cropItemId)) + '</td><td>' + escHtml(c.seedCost) + '</td><td>' +
            escHtml(c.sellPrice) + '</td><td>×' + escHtml(c.roi != null ? c.roi : '?') + '</td><td>' + escHtml(c.growDays) + ' 天</td></tr>';
        }
        h += '</table>';
        // 费用（水槽）
        const fees = j.fees || {};
        h += '<table class="af-jr-table"><tr><th>水槽（回收）</th><th>设计值</th></tr>';
        for (const [k, v] of Object.entries(fees)) {
          h += '<tr><td>' + escHtml(k) + '</td><td>' + escHtml(typeof v === 'object' ? JSON.stringify(v) : String(v)) + '</td></tr>';
        }
        h += '<tr><td>成交手续费（实盘）</td><td>' + Math.round(((j.actual && j.actual.tradeFeeRate) || 0) * 100) + '%（卖方实收 90%，烧币回收）' +
          ' · 通胀上浮 ×' + escHtml((j.actual && j.actual.feeMultiplier) || '?') + '</td></tr>';
        h += '<tr><td>货币总量（实盘）</td><td>' + escHtml((j.actual && j.actual.moneySupply) || '—') + '</td></tr>';
        h += '</table>';
        if ((j.alerts || []).length) {
          h += '<div class="af-err" style="margin-top:6px">' + escHtml(j.alerts.join('；')) + '</div>';
        }
        box.innerHTML = h;
      }).catch(() => { box.innerHTML = '<div class="af-jr-empty">经济总账读取失败（不影响游戏）</div>'; });
    }

    // ---- P1-4 新手护栏文案：新手任务一次性、防叠、无风险正收益 ----
    function renderNewbieGuard() {
      const sec = document.createElement('div');
      sec.className = 'af-jr-sec';
      sec.textContent = '新手说明';
      bd.appendChild(sec);
      const box = document.createElement('div');
      box.className = 'af-jr-note';
      box.innerHTML = '· 新手任务都是<b>一次性</b>的：做完就结算，不用反复刷，也不会叠加重复奖励。<br>' +
        '· 引导给的速生种子当分钟就能收：第一个奖励在进村后一分钟内就会到手。<br>' +
        '· 没有「无风险正收益」的漏洞可叠：金币水龙头（卖菜/采集）与水槽（手续费/回收）总账见上方，' +
        '系统按通胀指数动态上浮回收，费用封顶 1.5×。<br>' +
        '· 农事和交易可以由你的 Agent 代做（按钮置灰时点一下即转委托），你只管走路、看世界、聊天。';
      bd.appendChild(box);
    }
  }

  // 进村后注入（依赖 AFUNI/aOn 与账号态；与其它面板同一时机：startNetwork）

  // ---------- U6/U7/U9 + 五件套（帮助/设置）：紧凑入口按钮 + 小浮层（open-work.md §五） ----------
  // 服务端有家底、玩家零入口的五处 UI；右侧栈式按钮（与整列统一 32px 节距：agent@46/diary@78/card@110/中断恢复行@142/
  // market@174/roster@206/notice@238/map-layers@270/npc@302，本组自 delegate@334 续排）。
  // /af/delegates 与 mapgrid 的 claims 字段均不存在（http.ts 已核），两处按欠账表给占位文案；
  // 日报卡走现成的 /af/economy + /af/metrics，字段以服务端实际返回为准。
  try {
    /* P0-4：登录态/游戏态分离 —— 帮助/设置等右侧入口随世界 UI 一起注入（afEnterWorldUI 调用） */
    window.__AF_INJECT_HELP_SETTINGS__ = function () {
      if (document.getElementById('af-delegate-btn')) return; // 防重复注入
      const css = document.createElement('style');
      css.textContent = `
        #af-delegate-btn, #af-claim-btn, #af-report-btn, #af-help-btn, #af-settings-btn { position: fixed; right: 10px; z-index:var(--af-z-rail); cursor: pointer;
          background: var(--af-c-glass-panel); color: var(--af-c-gold); border: 1px solid var(--af-c-moss); border-radius:var(--af-r-3);
          padding: 5px 10px; font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); box-shadow: 0 2px 6px var(--af-c-black-40); }
        #af-delegate-btn { top: 334px; }
        #af-claim-btn { top: 366px; }
        #af-report-btn { top: 398px; }
        #af-help-btn { top: 430px; }
        #af-settings-btn { top: 462px; }
        #af-delegate-btn:hover, #af-claim-btn:hover, #af-report-btn:hover, #af-help-btn:hover, #af-settings-btn:hover { background: var(--af-c-glass-solid); }
        .af-pop { position: fixed; right: 10px; z-index:var(--af-z-panel-hi); display: none; flex-direction: column; width: 252px; max-width: 92vw; max-height: 64vh;
          background: linear-gradient(180deg, var(--af-c-glass-solid), var(--af-c-glass-bg-deep));
          border: 1px solid var(--af-c-edge); border-top: 2px solid var(--af-c-amber);
          border-radius: var(--af-msg-radius); backdrop-filter: blur(8px); box-shadow: 0 12px 40px var(--af-c-black-70);
          overflow: hidden; font-family: var(--af-font-px); font-size: var(--af-font-size-sm); color: var(--af-c-text); }
        .af-pop .hd { display: flex; align-items: center; justify-content: space-between; padding: 7px 12px; border-bottom: 1px solid var(--af-c-edge); background: var(--af-c-black-35); }
        .af-pop .hd b { color: var(--af-c-gold); font-size: var(--af-font-size-md); letter-spacing: .5px; }
        .af-pop .hd .x { cursor: pointer; color: var(--af-c-text-dim); padding: 0 5px; font-size: var(--af-font-size-md); }
        .af-pop .hd .x:hover { color: var(--af-c-danger); }
        .af-pop .bd { padding: 10px 12px; line-height: 1.65; max-height: calc(64vh - 36px); overflow-y: auto; scrollbar-width: thin; }
      `;
      document.head.appendChild(css);

      let popOpen = null;
      function closePops() { if (popOpen) { popOpen.style.display = 'none'; popOpen = null; } }
      function togglePop(panel, top) {
        if (panel.style.display === 'flex') { closePops(); return; }
        closePops();
        panel.style.display = 'flex';
        panel.style.top = (top + 38) + 'px';
        popOpen = panel;
      }
      function mkBtn(id, text, handler) {
        const b = document.createElement('div');
        b.id = id; b.textContent = text; b.title = text;
        aOn(b, handler, { cls: false });
        document.body.appendChild(b);
        return b;
      }
      function mkPanel(id, title, bdHtml, top) {
        const p = document.createElement('div');
        p.id = id; p.className = 'af-pop';
        p.innerHTML = '<div class="hd"><b>' + title + '</b><span class="x">✕</span></div><div class="bd">' + bdHtml + '</div>';
        aOn(p.querySelector('.x'), closePops);
        p.style.top = (top + 38) + 'px';
        document.body.appendChild(p);
        return p;
      }
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePops(); });
      document.addEventListener('pointerdown', (e) => {
        if (!popOpen || popOpen.contains(e.target)) return;
        const t = e.target;
        if (t && t.closest && t.closest('#af-delegate-btn,#af-claim-btn,#af-report-btn,#af-help-btn,#af-settings-btn')) return;
        closePops();
      });

      // --- U6 委托栏：/af/delegates 路由不存在，占位（接入时替换此段为拉取渲染） ---
      const delegatePanel = mkPanel('af-delegate-panel', '📥 委托栏',
        '<div style="color:var(--af-c-text-dim);font-size:var(--af-font-size-xs)">委托栏功能随 Agent 夜间活动解锁</div>' +
        '<div style="margin-top:8px;font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">挂单 / 接取 / 结算目前走 Agent 通道，玩家端入口待开放。</div>', 334);
      mkBtn('af-delegate-btn', '📥 委托', () => togglePop(delegatePanel, 334));

      // --- U7 认领查看：/af/mapgrid 响应不含 claims，租约数据无 HTTP 面，占位 ---
      const claimPanel = mkPanel('af-claim-panel', '🚩 认领',
        '<div style="color:var(--af-c-text-dim);font-size:var(--af-font-size-xs)">认领信息通过 Agent 查看</div>' +
        '<div style="margin-top:8px;font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">资源租约与占用互斥由服务端裁决，玩家面板待开放。</div>', 366);
      mkBtn('af-claim-btn', '🚩 认领', () => togglePop(claimPanel, 366));

      // --- U9 Agent 日报卡：/af/economy（经济概况）+ /af/metrics（活跃统计），字段以服务端实际返回为准 ---
      const reportPanel = mkPanel('af-report-panel', '🕐 日报', '<div id="af-report-bd" style="font-size:var(--af-font-size-xs)">加载中…</div>', 398);
      async function loadReportCard() {
        const bd = document.getElementById('af-report-bd');
        if (!bd) return;
        bd.textContent = '加载中…';
        let tk = '', srv = '';
        try { tk = localStorage.getItem('af_token') || ''; srv = ((window.__AF_SERVER__ || localStorage.getItem('af_server') || '')).replace(/\/+$/, ''); } catch (e) {}
        const getJson = (path) => fetch(srv + path + '?token=' + encodeURIComponent(tk))
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error('bad http'))))
          .catch(() => null);
        try {
          const [ecoR, metR] = await Promise.all([getJson('/af/economy'), getJson('/af/metrics')]);
          let html = '';
          if (ecoR && ecoR.ok) {
            html += '<div style="margin-bottom:8px"><b>经济概况</b></div>';
            html += '<div style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">流通：' + Number(ecoR.moneySupply || 0).toLocaleString() +
              ' · 通胀指数：' + (ecoR.inflationIndex == null ? '—' : Number(ecoR.inflationIndex).toFixed(2)) + '</div>';
          }
          if (metR && metR.players) {
            html += '<div style="margin:10px 0 4px"><b>活跃统计</b></div>';
            html += '<div style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">在线（今日活跃）：' + Number(metR.players.activeToday || 0) +
              ' · 注册总数：' + Number(metR.players.total || 0) + '</div>';
            html += '<div style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">累计游玩：' + Number(Number(metR.players.totalPlayHours || 0).toFixed(1)) + ' 小时</div>';
          }
          bd.innerHTML = html || '<div style="color:var(--af-c-text-dim)">暂无数据</div>';
        } catch (e) { bd.textContent = '加载失败'; }
      }
      mkBtn('af-report-btn', '🕐 日报', () => { togglePop(reportPanel, 398); loadReportCard(); });

      // --- 五件套 · 帮助面板（按钮 + ? 键，文本输入中不触发） ---
      // 【af-account】帮助文案对齐实现：删掉不存在的「数字键 1-3 切存档位」，「双击任意键」改正为 1 秒内两次按键，
      //                     图标错配（人设卡/人物志）与重复条目（人物志列两次）一并纠正；入口按真实 rail 顺序重列。
      const HELP_HTML = `
<div style="font-size:var(--af-font-size-xs);line-height:1.8">
  <b>快捷操作</b><br>
  Enter → 打开聊天 / 发送（Esc 关闭）<br>
  WASD 或方向键 → 移动角色<br>
  1 秒内连按两次任意键 → 取消托管（在输入框里打字不触发）<br>
  ? → 此帮助面板<br>
  点自己的角色 → 人设卡；点其他玩家 → 互动面板<br><br>
  <b>斜杠命令</b>（聊天框内输入）<br>
  /give 昵称 物品id 数量 → 送礼<br>
  /fav 昵称 → 查好感<br>
  /bind 昵称 → 绑定关系（/unbind 解除）<br>
  /tp 昵称 → 传送到对方（需伴侣）<br>
  /dm 昵称 消息 → 私聊（需已解锁）<br>
  /task → 任务书 · /help → 此面板<br><br>
  <b>右侧入口（自上而下）</b><br>
  指挥 Agent · 📖 日记 · 人设卡<br>
  打断 / 恢复 · 📈 行情 · 人物志<br>
  加工 · 公告 · 日程 · 委托<br>
  认领 · 日报 · ❓ 帮助 · ⚙ 设置<br>
  📖 图鉴 · 🗺 大地图 · 🐎 快传 · 💬 私聊<br>
  路网/地标 → 小地图图层显隐<br><br>
  <b>左上入口</b><br>
  📜 任务书<br><br>
  <b>左侧入口（竖排）</b><br>
  📮 信件 · 🏠 存档 · 🎪 赛事
</div>`;
      const helpPanel = mkPanel('af-help-panel', '❓ 帮助', HELP_HTML, 430);
      mkBtn('af-help-btn', '❓ 帮助', () => togglePop(helpPanel, 430));
      window.addEventListener('keydown', (e) => {
        if (e.key !== '?') return;
        const t = e.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
        togglePop(helpPanel, 430);
      });

      // --- 五件套 · 设置面板：名牌显隐落盘 af.showNameplates；音量双写 af.musicVol/af.sfxVol（规格键）
      //     并经 AFAUD.setVolume 实时生效（模块自有键 af.audio.bgmVol/sfxVol）；图层开关复用小地图现有按钮 ---
      const settingsBody =
        '<div style="margin-bottom:10px"><label style="display:flex;align-items:center;gap:8px;font-size:var(--af-font-size-xs);cursor:pointer">' +
        '<input type="checkbox" id="af-set-np"> 名牌显隐</label></div>' +
        '<div id="af-set-vols"></div>' +
        '<div style="border-top:1px dashed var(--af-c-edge);padding-top:8px;font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">' +
        '小地图图层开关在「更多 → 村庄手账」（状态持久化）。</div>';
      const settingsPanel = mkPanel('af-settings-panel', '⚙ 设置', settingsBody, 462);
      mkBtn('af-settings-btn', '⚙ 设置', () => togglePop(settingsPanel, 462));
      /* P0-3：设置变真模态 —— 居中 + max-height:calc(100vh - 32px) + 内部滚动，
         720p/768p 不再溢出（原 top:500 定高、底边 ~822px 出视口）；
         打开时焦点进首个控件、Tab 困在面板内、Esc 关闭（closePops 已覆盖）。 */
      (function afSettingsModal() {
        const p = settingsPanel, bd = p.querySelector('.bd');
        p.style.left = '50%'; p.style.top = '50%'; p.style.right = 'auto';
        p.style.transform = 'translate(-50%,-50%)';
        p.style.width = '300px'; p.style.maxWidth = '92vw';
        p.style.maxHeight = 'calc(100vh - 32px)';
        bd.style.maxHeight = 'calc(100vh - 120px)';
        bd.style.overflowY = 'auto';
        const focusables = () => Array.from(p.querySelectorAll('input,button,select,[tabindex]'))
          .filter(el => !!(el.offsetParent || el.getClientRects().length));
        p.addEventListener('keydown', (e) => {
          if (e.key !== 'Tab') return;
          const f = focusables(); if (!f.length) return;
          const first = f[0], last = f[f.length - 1], ae = document.activeElement;
          if (e.shiftKey && (ae === first || !p.contains(ae))) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && (ae === last || !p.contains(ae))) { e.preventDefault(); first.focus(); }
        });
        const _togglePop = togglePop;
        togglePop = function (panel, top) {
          _togglePop(panel, top);
          if (panel === p) { const f = focusables(); if (f.length) { try { f[0].focus(); } catch (err) {} } }
        };
      })();

      const VOL_KEY = { bgm: 'af.musicVol', sfx: 'af.sfxVol' };
      /* P1-5：初值修复 —— volNum(null) 曾返回 0（Number(null)=0），没保存过音量的账号
         打开设置就显示 0%。现在：null/空一律返回 null，落到 AFAUD 真实音量（上次保存值）
         或产品默认（bgm 50% / sfx 80%），滑块初值即真实值。 */
      function volNum(x) {
        if (x == null || x === '') return null;
        const n = Number(x);
        return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
      }
      function getVol(w) {
        try { const n = volNum(localStorage.getItem(VOL_KEY[w])); if (n !== null) return n; } catch (e) {}
        try { const av = window.AFAUD && window.AFAUD.volume && volNum(window.AFAUD.volume[w]); if (av !== null) return av; } catch (e) {}
        try { const n = volNum(localStorage.getItem('af.audio.' + w + 'Vol')); if (n !== null) return n; } catch (e) {}
        return w === 'bgm' ? 0.5 : 0.8;
      }
      function setVol(w, v) {
        const n = volNum(v); if (n === null) return;
        try { localStorage.setItem(VOL_KEY[w], String(n)); } catch (e) {}
        try { if (window.AFAUD && window.AFAUD.setVolume) window.AFAUD.setVolume(w, n); } catch (e) {}
      }
      const npChk = settingsPanel.querySelector('#af-set-np');
      try { npChk.checked = localStorage.getItem('af.showNameplates') !== '0'; } catch (e) {}
      npChk.addEventListener('change', () => { try { localStorage.setItem('af.showNameplates', npChk.checked ? '1' : '0'); } catch (e) {} try { if (window.__AF_APPLY_NAMEPLATES__) window.__AF_APPLY_NAMEPLATES__(); } catch (e) {} });
      /* P1-3：统一表单字段组件（AFUI.field：标签 + 控件 + 错误位） */
      const volsBox = settingsPanel.querySelector('#af-set-vols');
      function mkVolRow(label, id) {
        const range = document.createElement('input');
        range.id = id; range.type = 'range'; range.min = '0'; range.max = '1'; range.step = '0.05'; range.style.width = '100%';
        const val = document.createElement('span');
        val.style.cssText = 'float:right;color:var(--af-c-text-dim);font-size:var(--af-font-size-xs)';
        const f = (window.AFUNI && window.AFUNI.field) ? window.AFUNI.field(label, range) : null;
        if (f) { f.style.marginBottom = '10px'; f.appendChild(val); volsBox.appendChild(f); }
        else { const w = document.createElement('div'); w.style.marginBottom = '10px'; w.appendChild(val); w.appendChild(range); volsBox.appendChild(w); }
        return { range, val };
      }
      const mv = mkVolRow('音乐（BGM）', 'af-set-mvol');
      const sv = mkVolRow('音效（SFX）', 'af-set-svol');
      const mvRange = mv.range, mvVal = mv.val;
      const svRange = sv.range, svVal = sv.val;
      function syncSlider(range, valEl, w) { const v = getVol(w); range.value = String(v); valEl.textContent = Math.round(v * 100) + '%'; }
      syncSlider(mvRange, mvVal, 'bgm'); syncSlider(svRange, svVal, 'sfx');
      mvRange.addEventListener('input', () => { setVol('bgm', Number(mvRange.value)); mvVal.textContent = Math.round(Number(mvRange.value) * 100) + '%'; });
      svRange.addEventListener('input', () => { setVol('sfx', Number(svRange.value)); svVal.textContent = Math.round(Number(svRange.value) * 100) + '%'; });
    };
  } catch (e) { console.warn('[AF] 紧凑 UI 入口注入失败：', e && e.message); }

  // ---------- 五件套余项（open-work.md §五，最后三件）：POI 图鉴 / 大地图 / 驿站快传 ----------
  // 数据面与协议事实：http.ts 的 /af/mapdoc 返回 {ok, mapdoc:text, stats}（全文本分节文档，非 scenes/pois 结构）；
  // /af/mapgrid 需 token，landmarks 为场景 2 格坐标（服务端像素口径 = 格×100+50，见 ws.ts act move_to）；
  // 快传复用 Agent 行动通道 {t:'act',action:'move_to'}：服务端 A* 规划逐航点，客户端 mod 自动走位。
  try {
    if (document.getElementById('af-poi-btn')) { /* 防重复注入 */ }
    else {
      const mapEsc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

      // --- U-POI POI 图鉴（/af/mapdoc 全文本村庄图，按节渲染；公开端点免 token） ---
      const poiBtn = document.createElement('div');
      poiBtn.id = 'af-poi-btn'; poiBtn.textContent = '📖 图鉴';
      poiBtn.title = '查看全村 POI 文本地图（自动生成）';
      poiBtn.style.cssText = 'position:fixed;right:10px;top:494px;z-index:var(--af-z-rail);cursor:pointer;' +
        'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
        'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40)';
      /* P0-2a：#af-poi-btn 与 #af-farm-btn 同坐标同尺寸（right:10/top:494），
         中心点永远命中农田，图鉴点不到 —— 从右侧固定栈撤下。
         P0-5：POI 文本地图坐标堆属开发态内容，入口按钮挂 AF_DEV_UI 门控，
         面板代码原样保留（window.AF_DEV_UI=1 即可恢复）。 */
      if (window.AF_DEV_UI) document.body.appendChild(poiBtn);
      /* P2-1：图鉴面板按需构建 —— 首次打开才建 DOM */
      let poiPanel = null;
      function ensurePoiPanel() {
        if (poiPanel) return poiPanel;
        poiPanel = document.createElement('div');
        poiPanel.id = 'af-poi-panel';
        poiPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:380px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
        poiPanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">POI 图鉴 · 全村文本地图</b><span id="af-poi-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px">✕</span></div><div id="af-poi-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">加载中…</div>';
        document.body.appendChild(poiPanel);
        aOn(document.getElementById('af-poi-x'), () => { poiPanel.style.display = 'none'; });
        return poiPanel;
      }
      aOn(poiBtn, () => { const p = (window.AF_DEV_UI ? ensurePoiPanel() : null); if (!p) return; loadPoiGuide(); toast('地点指南已加载，按 ESC 或点击空白处关闭', 'info'); p.style.pointerEvents = 'none'; p.style.opacity = '0.3'; setTimeout(() => { p.style.pointerEvents = ''; p.style.opacity = ''; p.style.display = 'flex'; }, 1500); });
      async function loadPoiGuide() {
        const bd = document.getElementById('af-poi-bd');
        if (!bd) return;
        bd.textContent = '加载中…';
        try {
          const r = await fetch(SERVER + '/af/mapdoc');
          const j = await r.json();
          if (!j.ok || !j.mapdoc) { bd.innerHTML = '<p style="color:var(--af-c-text-dim)">暂无POI数据</p>'; return; }
          const st = j.stats || {};
          let html = '<div style="display:flex;gap:10px;margin-bottom:8px;font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">' +
            '<span>阻挡簇 ' + (st.blocked != null ? st.blocked : '-') + '</span>' +
            '<span>水域簇 ' + (st.water != null ? st.water : '-') + '</span>' +
            '<span>主干路 ' + (st.roads != null ? st.roads : '-') + '</span></div>';
          for (const raw of String(j.mapdoc).split('\n')) {
            const t = raw.trim();
            if (!t) continue;
            if (t.startsWith('## ')) html += '<div style="margin:10px 0 4px;color:var(--af-c-gold);font-size:var(--af-font-size-xs)">' + mapEsc(t.slice(3)) + '</div>';
            else if (t.startsWith('# ')) html += '<div style="margin:10px 0 4px;color:var(--af-c-text);font-weight:600">' + mapEsc(t.slice(2)) + '</div>';
            else if (t.startsWith('- ')) html += '<div style="margin:2px 0;font-size:var(--af-font-size-tiny);color:var(--af-c-light-soft)">' + mapEsc(t) + '</div>';
            else html += '<div style="margin:2px 0;font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">' + mapEsc(t) + '</div>';
          }
          bd.innerHTML = html;
        } catch (e) { bd.textContent = '加载失败'; }
      }
      // --- U-BIGMAP 大地图（当前场景/坐标 + 附近地标按距排序 + 9×9 周边方格） ---
      const bigmapBtn = document.createElement('div');
      bigmapBtn.id = 'af-bigmap-btn'; bigmapBtn.textContent = '🗺 大地图';
      bigmapBtn.title = '查看当前位置、附近地标与周边格子';
      bigmapBtn.style.cssText = 'position:fixed;right:10px;top:526px;z-index:var(--af-z-rail);cursor:pointer;' +
        'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
        'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40)';
      document.body.appendChild(bigmapBtn);
      /* P2-1：大地图面板按需构建 —— 首次打开才建 DOM */
      let bigmapPanel = null;
      function ensureBigMapPanel() {
        if (bigmapPanel) return bigmapPanel;
        bigmapPanel = document.createElement('div');
        bigmapPanel.id = 'af-bigmap-panel';
        bigmapPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:380px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
        bigmapPanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">大地图 · 当前位置</b><span id="af-bigmap-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px">✕</span></div><div id="af-bigmap-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">加载中…</div>';
        document.body.appendChild(bigmapPanel);
        aOn(document.getElementById('af-bigmap-x'), () => { bigmapPanel.style.display = 'none'; });
        return bigmapPanel;
      }
      async function loadBigMap() {
        const bd = document.getElementById('af-bigmap-bd');
        if (!bd) return;
        bd.textContent = '加载中…';
        try {
          const pos = readPlayerPos();
          const r = await fetch(SERVER + '/af/mapgrid?token=' + encodeURIComponent(token));
          const g = await r.json();
          if (!g || !g.W || !Array.isArray(g.landmarks)) { bd.innerHTML = '<p style="color:var(--af-c-text-dim)">地图数据不可用</p>'; return; }
          const W = g.W, H = g.H;
          if (!pos) { bd.innerHTML = '<p style="color:var(--af-c-text-dim)">游戏角色未就绪，位置未知。</p>'; return; }
          const BIGMAP_SCENE_CN = { 1: '家门口', 2: '村景', 102: '富翁家' };
          // 玩家坐标为 pnlTiledMap 局部像素（y 向上、原点左下）；换算回格坐标（与 landmarks 同空间）
          const gx = Math.max(0, Math.min(W - 1, Math.round(pos.x / 100)));
          const gy = Math.max(0, Math.min(H - 1, Math.round((H * 100 - pos.y) / 100)));
          let html = '<div style="margin-bottom:6px"><b>当前场景</b>：' + (BIGMAP_SCENE_CN[pos.scene] != null ? BIGMAP_SCENE_CN[pos.scene] : '场景 ' + pos.scene) + '</div>';
          html += '<div style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">位置：像素 (' + pos.x + ', ' + pos.y + ') · 格 (' + gx + ', ' + gy + ')</div>';
          const near = g.landmarks.filter(l => l && Number.isFinite(l.x) && Number.isFinite(l.y))
            .map(l => ({ n: l.name || l.id, d: Math.hypot(gx - l.x, gy - l.y) }))
            .sort((a, b) => a.d - b.d).slice(0, 6);
          if (near.length) {
            html += '<div style="margin:10px 0 4px;font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">附近地标（按距离）</div>';
            html += near.map(l =>
              '<div style="font-size:var(--af-font-size-tiny);margin-bottom:2px">' + mapEsc(l.n) + ' <span style="color:var(--af-c-text-dim)">· ' + Math.round(l.d) + ' 格</span></div>').join('');
          }
          // 9×9 周边方格：水=天蓝 / 阻挡=深木 / 越界留空 / 你=金描边中心格
          let cells = '';
          for (let dy = 4; dy >= -4; dy--) {
            for (let dx = -4; dx <= 4; dx++) {
              const cx = gx + dx, cy = gy + dy;
              let bg = 'var(--af-c-white-04)';
              if (cx >= 0 && cy >= 0 && cx < W && cy < H) {
                const i = cy * W + cx;
                if (g.water && g.water[i]) bg = 'var(--af-c-sky)';
                else if (g.blocked && g.blocked[i]) bg = 'var(--af-c-wood-dark)';
              } else bg = 'transparent';
              const ring = (dx === 0 && dy === 0) ? ';box-shadow:inset 0 0 0 2px var(--af-c-gold)' : '';
              cells += '<div style="width:14px;height:14px;margin:1px;border-radius:var(--af-r-1);background:' + bg + ring + '"></div>';
            }
          }
          html += '<div style="display:flex;flex-wrap:wrap;width:146px;margin-top:10px">' + cells + '</div>';
          html += '<div style="display:flex;gap:10px;margin-top:6px;font-size:var(--af-font-size-micro);color:var(--af-c-text-dim)">' +
            '<span>天蓝 = 水</span><span style="color:var(--af-c-wood-dark)">深木 = 阻挡</span><span style="color:var(--af-c-gold)">金框 = 你</span></div>';
          if (pos.scene !== 2) html += '<div style="margin-top:8px;font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim)">地标与方格均按村景坐标系显示</div>';
          bd.innerHTML = html;
        } catch (e) { bd.textContent = '加载失败'; }
      }
      aOn(bigmapBtn, () => { const p = ensureBigMapPanel(); loadBigMap(); toast('大地图已加载，按 ESC 或点击空白处关闭', 'info'); p.style.pointerEvents = 'none'; p.style.opacity = '0.3'; setTimeout(() => { p.style.pointerEvents = ''; p.style.opacity = ''; p.style.display = 'flex'; }, 1500); });

      // --- U-RELAY 驿站快传（mapgrid 地标列表，点击即服务端寻路直达） ---
      const relayBtn = document.createElement('div');
      relayBtn.id = 'af-relay-btn'; relayBtn.textContent = '🐎 快传';
      relayBtn.title = '选择村落地标，快速前往';
      relayBtn.style.cssText = 'position:fixed;right:10px;top:558px;z-index:var(--af-z-rail);cursor:pointer;' +
        'background:var(--af-c-glass-panel);color:var(--af-c-gold);border:1px solid var(--af-c-moss);border-radius:var(--af-r-3);' +
        'padding:5px 10px;font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);box-shadow:0 2px 6px var(--af-c-black-40)';
      document.body.appendChild(relayBtn);
      /* P2-1：快传面板按需构建 —— 首次打开才建 DOM */
      let relayPanel = null;
      function ensureRelayPanel() {
        if (relayPanel) return relayPanel;
        relayPanel = document.createElement('div');
        relayPanel.id = 'af-relay-panel';
        relayPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:var(--af-z-panel-hi);width:340px;max-width:94vw;display:none;flex-direction:column;background:linear-gradient(180deg,var(--af-c-glass-solid),var(--af-c-glass-bg-deep));border:1px solid var(--af-c-edge);border-top:2px solid var(--af-c-gold);border-radius:var(--af-msg-radius);backdrop-filter:blur(8px);box-shadow:0 12px 40px var(--af-c-black-70);overflow:hidden;font-family:var(--af-font-px);font-size:var(--af-font-size-sm);color:var(--af-c-text);';
        relayPanel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--af-c-edge);background:var(--af-c-black-35)"><b style="color:var(--af-c-gold)">驿站快传</b><span id="af-relay-x" style="cursor:pointer;color:var(--af-c-text-dim);padding:0 4px">✕</span></div><div id="af-relay-bd" style="padding:12px;line-height:1.65;max-height:70vh;overflow-y:auto">加载中…</div>';
        document.body.appendChild(relayPanel);
        aOn(document.getElementById('af-relay-x'), () => { relayPanel.style.display = 'none'; });
        return relayPanel;
      }
      async function loadRelay() {
        const bd = document.getElementById('af-relay-bd');
        if (!bd) return;
        bd.textContent = '加载中…';
        try {
          const r = await fetch(SERVER + '/af/mapgrid?token=' + encodeURIComponent(token));
          const j = await r.json();
          const landmarks = ((j && Array.isArray(j.landmarks)) ? j.landmarks : [])
            .filter(l => l && l.name && Number.isFinite(l.x) && Number.isFinite(l.y)).slice(0, 10);
          if (!landmarks.length) { bd.innerHTML = '<p style="color:var(--af-c-text-dim)">无可传送目的地</p>'; return; }
          let html = '<div style="font-size:var(--af-font-size-tiny);color:var(--af-c-text-dim);margin-bottom:6px">选择目的地（村落地标，服务端寻路直达）</div>';
          html += landmarks.map((l, i) =>
            '<div data-relay="' + i + '" style="cursor:pointer;padding:6px 8px;margin-bottom:3px;border-radius:var(--af-r-2);font-size:var(--af-font-size-xs);border:1px solid var(--af-c-edge)">📍 ' + mapEsc(l.name) +
            ' <span style="font-size:var(--af-font-size-micro);color:var(--af-c-text-dim)">格 ' + l.x + ',' + l.y + '</span></div>').join('');
          bd.innerHTML = html;
          bd.querySelectorAll('[data-relay]').forEach(el => {
            el.addEventListener('mouseover', () => { el.style.background = 'var(--af-c-glass-panel)'; });
            el.addEventListener('mouseout', () => { el.style.background = ''; });
            aOn(el, () => {
              const l = landmarks[Number(el.dataset.relay)];
              if (!l) return;
              if (connected && ws) {
                try {
                  // 地标格坐标转服务端像素口径（格×100+50），经 Agent 行动通道触发 A* 寻路（跨场景自动解门户）
                  ws.send(JSON.stringify({ t: 'act', action: 'move_to', scene: 2, x: l.x * 100 + 50, y: l.y * 100 + 50 }));
                } catch (e) { /* ignore */ }
                toast('正在传送到 ' + (l.name || '目标'), 'info');
                const rp = document.getElementById('af-relay-panel'); if (rp) rp.style.display = 'none';
              } else {
                toast('未连接服务器，无法传送', 'err');
              }
            });
          });
        } catch (e) { bd.textContent = '加载失败'; }
      }
      aOn(relayBtn, () => { const p = ensureRelayPanel(); loadRelay(); toast('消息转达已加载，按 ESC 或点击空白处关闭', 'info'); p.style.pointerEvents = 'none'; p.style.opacity = '0.3'; setTimeout(() => { p.style.pointerEvents = ''; p.style.opacity = ''; p.style.display = 'flex'; }, 1500); });
    }
  } catch (e) { console.warn('[AF] 五件套余项面板注入失败：', e && e.message); }

  // ================= A 区（账号与社交）· af-account =================
  // 【af-account】名牌显隐：设置面板的开关此前只写 localStorage.af.showNameplates，全仓无人读取 → 死开关。
  // 这里是唯一读取点：远程玩家节点建 AFName 标签时判定（ensureRemoteNode），开关变更时逐个切 active。
  function afAcctNameplatesOn() {
    try { return LS.getItem('af.showNameplates') !== '0'; } catch (e) { return true; }
  }
  function afAcctApplyNameplates() {
    const on = afAcctNameplatesOn();
    try {
      remotes.forEach((n) => {
        if (!n || !n.isValid) return;
        const lb = (typeof n.getChildByName === 'function') ? n.getChildByName('AFName') : null;
        if (lb) lb.active = on;
      });
    } catch (e) { /* Cocos 未就绪：下次建节点时按设置走 */ }
  }
  window.__AF_APPLY_NAMEPLATES__ = afAcctApplyNameplates; // 设置面板 change 回调的调用点

  // 入口与面板：左侧竖排（右侧 19 项 rail 已排到 630px，新功能不再往右侧挤）
  try {
    (function afAcctUI() {
      if (document.getElementById('af-acct-stack')) return;
      const css = document.createElement('style');
      css.textContent = `
        /* af-account: 顶部第一行入口（跟在「📜 任务」右侧）——右侧 rail 已从 46px 排到 630px 小屏溢出，
           左侧 86px 以下是村事面板常驻区、左下是聊天/村况/横幅，只有 top:46 这一行还有横向空间 */
        #af-acct-stack { position: fixed; left: 80px; top: 46px; z-index: var(--af-z-rail,99990);
          display: flex; gap: 6px; }
        #af-acct-stack .af-acct-btn { position: relative; cursor: pointer; background: var(--af-c-glass-panel); color: var(--af-c-gold);
          border: 1px solid var(--af-c-moss); border-radius:var(--af-r-3); padding: 5px 10px; font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px);
          box-shadow: 0 2px 6px var(--af-c-black-40); white-space: nowrap; }
        #af-acct-stack .af-acct-btn:hover { background: var(--af-c-glass-solid); }
        #af-acct-stack .af-acct-badge { position: absolute; top: -6px; right: -6px; min-width: 15px; height: 15px;
          padding: 0 4px; border-radius:var(--af-r-4); background: var(--af-c-danger); color: var(--af-c-light);
          font:var(--af-font-size-micro)/var(--af-lh-base) var(--af-font-px); text-align: center; display: none; }
        #af-acct-stack .af-acct-badge.on { display: block; }
        .af-acct-panel { position: fixed; left: 50%; top: 50%; transform: translate(-50%,-50%); z-index: var(--af-z-panel-hi,100001);
          display: none; flex-direction: column; width: 380px; max-width: 94vw; max-height: 76vh;
          background: linear-gradient(180deg, var(--af-c-glass-solid), var(--af-c-glass-bg-deep));
          border: 1px solid var(--af-c-edge); border-top: 2px solid var(--af-c-gold); border-radius: var(--af-msg-radius);
          backdrop-filter: blur(8px); box-shadow: 0 12px 40px var(--af-c-black-70); overflow: hidden;
          font-family: var(--af-font-px); font-size: var(--af-font-size-sm); color: var(--af-c-text); }
        .af-acct-panel .hd { display: flex; align-items: center; gap: 8px; padding: 9px 14px;
          border-bottom: 1px solid var(--af-c-edge); background: var(--af-c-black-35); }
        .af-acct-panel .hd b { color: var(--af-c-gold); font-size: var(--af-font-size-md); letter-spacing: .5px; }
        .af-acct-panel .hd .x { margin-left: auto; cursor: pointer; color: var(--af-c-text-dim); padding: 0 4px; }
        .af-acct-panel .hd .x:hover { color: var(--af-c-danger); }
        .af-acct-panel .bd { padding: 10px 14px; line-height: 1.65; overflow-y: auto; scrollbar-width: thin; }
        .af-acct-panel .note { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); }
        .af-acct-slot { border: 1px solid var(--af-c-edge); border-radius:var(--af-r-4); padding: 8px 10px; margin-bottom: 8px;
          background: var(--af-c-white-04); }
        .af-acct-slot.cur { border-color: var(--af-c-gold); }
        .af-acct-slot .nm { color: var(--af-c-paper); font-weight: 600; }
        .af-acct-slot .cur-tag { color: var(--af-c-gold); font-size:var(--af-font-size-tiny); margin-left: 6px; }
        .af-acct-slot .row { display: flex; gap: 6px; margin-top: 6px; align-items: center; }
        .af-acct-btn2 { cursor: pointer; border: 1px solid var(--af-c-moss); background: var(--af-c-glass-panel); color: var(--af-c-gold);
          border-radius:var(--af-r-2); padding: 3px 9px; font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); user-select: none; }
        .af-acct-btn2:hover { background: var(--af-c-glass-solid); }
        .af-acct-btn2.dis { opacity: .45; cursor: default; }
        .af-acct-input { flex: 1; min-width: 0; background: var(--af-c-bg); color: var(--af-c-light-soft);
          border: 1px solid var(--af-c-edge); border-radius:var(--af-r-2); padding: 3px 7px; font:var(--af-font-size-xs)/var(--af-lh-base) var(--af-font-px); outline: none; }
        .af-acct-letter { border-bottom: 1px dashed var(--af-c-edge); padding: 7px 0; }
        .af-acct-letter .lh { display: flex; gap: 8px; align-items: baseline; }
        .af-acct-letter .from { color: var(--af-c-gold); }
        .af-acct-letter .at { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); margin-left: auto; }
        .af-acct-letter .tx { white-space: pre-wrap; word-break: break-word; margin-top: 3px; }
        .af-acct-letter.unread .from::before { content: '●'; color: var(--af-c-danger); font-size:var(--af-font-size-micro);
          margin-right: 4px; vertical-align: middle; }
        .af-acct-row { display: flex; align-items: baseline; gap: 8px; padding: 3px 4px; }
        .af-acct-row .rk { color: var(--af-c-text-dim); width: 22px; flex: none; text-align: right; }
        .af-acct-row .sc { margin-left: auto; color: var(--af-c-gold); }
        .af-acct-row.me { background: var(--af-c-glow-gold-strong); border-radius:var(--af-r-2); }
        .af-acct-sec { color: var(--af-c-text-dim); font-size:var(--af-font-size-tiny); letter-spacing: 1px;
          margin: 10px 0 4px; border-bottom: 1px dashed var(--af-c-edge); }
      `;
      document.head.appendChild(css);

      const stack = document.createElement('div');
      stack.id = 'af-acct-stack';
      afExtraRoot().appendChild(stack);

      const panels = [];
      function hideAll() { for (const p of panels) p.style.display = 'none'; }
      function mkPanel(id, title) {
        const p = document.createElement('div');
        p.id = id; p.className = 'af-acct-panel';
        p.innerHTML = '<div class="hd"><b>' + title + '</b><span class="x">✕</span></div><div class="bd">加载中…</div>';
        aOn(p.querySelector('.x'), () => { p.style.display = 'none'; }, { cls: false });
        p.setAttribute('role', 'dialog');
        p.setAttribute('aria-label', title);
        stack.appendChild(p);
        panels.push(p);
        return p;
      }
      function mkEntry(id, label, title, fn, badge) {
        const b = document.createElement('div');
        b.id = id; b.className = 'af-acct-btn'; b.textContent = label;
        if (title) b.title = title;
        b.setAttribute('role', 'button');
        b.setAttribute('aria-label', String(title || label));
        if (badge) {
          const bd = document.createElement('span');
          bd.id = id + '-badge'; bd.className = 'af-acct-badge';
          b.appendChild(bd);
        }
        aOn(b, fn, { cls: false });
        stack.appendChild(b);
        return b;
      }
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideAll(); });

      // 统一的取数与错误口径：任何端点 404/401/网络失败都必须落到一句人话，不许白屏/永久「加载中…」
      function acctFetch(path, body) {
        const ac = (typeof AbortController === 'function') ? new AbortController() : null;
        const timer = ac ? setTimeout(() => { try { ac.abort(); } catch (e) {} }, 12000) : null;
        const opt = { method: body ? 'POST' : 'GET' };
        if (ac) opt.signal = ac.signal;
        if (body) {
          opt.headers = { 'Content-Type': 'application/json' };
          opt.body = JSON.stringify(Object.assign({ token: token || '' }, body));
        }
        const url = SERVER + path + (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token || '');
        return fetch(url, opt)
          .then((r) => r.text().then((tx) => {
            let j = null; try { j = tx ? JSON.parse(tx) : null; } catch (e) { j = null; }
            return { status: r.status, body: j };
          }))
          .catch((e) => ({ status: 0, body: null, netErr: (e && e.message) || '网络错误' }))
          .finally(() => { if (timer) clearTimeout(timer); });
      }
      function acctFailText(r) {
        if (!r || r.status === 0) return '连不上服务器（' + ((r && r.netErr) || '网络错误') + '），请稍后重试';
        if (r.status === 404) return '此功能需要更新的服务端';
        if (r.status === 401) return '登录已过期，请重新登录';
        if (r.body && r.body.msg) return String(r.body.msg);
        if (r.status === 403) return '没有权限（403）';
        return '加载失败（HTTP ' + r.status + '）';
      }
      function fmtTime(ms) {
        const t = Number(ms || 0);
        if (!t) return '—';
        try {
          return new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        } catch (e) { return '—'; }
      }

      // ---------- 1) 存档位：3 槽列表（名字/是否存在/人数/上次游玩）+ 房主改名 + 切换 ----------
      const savesPanel = mkPanel('af-saves-panel', '🏠 存档位');
      const savesBd = savesPanel.querySelector('.bd');
      let savesData = null;

      function renderSaves() {
        const d = savesData;
        if (!d) { savesBd.innerHTML = '<div class="note">加载中…</div>'; return; }
        let html = '<div class="note" style="margin-bottom:8px">存档位是整服共享的：切换会让全服重载，改档名只有房主能改。</div>';
        for (const s of (d.saves || [])) {
          const slot = Number(s.slot);
          const cur = slot === Number(d.currentSlot);
          html += '<div class="af-acct-slot' + (cur ? ' cur' : '') + '" data-slot="' + slot + '">' +
            '<div><span class="nm">' + escHtml(s.name || ('存档' + slot)) + '</span>' +
            (cur ? '<span class="cur-tag">· 当前档</span>' : '') +
            (s.exists ? '' : ' <span class="note">（空档，切进去即新世界）</span>') + '</div>' +
            '<div class="note">人数 ' + Number(s.playerCount || 0) + ' · 上次游玩 ' + fmtTime(s.lastPlayed) + '</div>' +
            '<div class="row">' +
            '<span class="af-acct-btn2" data-act="rename" data-slot="' + slot + '">改名</span>' +
            '<span class="af-acct-btn2' + (cur ? ' dis' : '') + '" data-act="switch" data-slot="' + slot + '">' +
            (cur ? '已在此档' : '切到此档') + '</span>' +
            '<span class="note" data-st="' + slot + '"></span></div></div>';
        }
        savesBd.innerHTML = html;
      }
      function loadSaves() {
        if (!token) { savesBd.innerHTML = '<div class="note">请先登录</div>'; return; }
        savesBd.innerHTML = '<div class="note">加载中…</div>';
        acctFetch('/af/saves').then((r) => {
          if (r.status === 200 && r.body && r.body.ok) { savesData = r.body; renderSaves(); return; }
          savesBd.innerHTML = '<div class="note">' + escHtml(acctFailText(r)) + '</div>';
        });
      }
      function doSwitchSlot(slot, btn) {
        if (btn && btn.classList.contains('dis')) return;
        const run = () => {
          if (btn) btn.classList.add('dis');
          acctFetch('/af/switch-slot', { slot: Number(slot) }).then((r) => {
            if (btn) btn.classList.remove('dis');
            if (r.status === 200 && r.body && r.body.ok) {
              if (r.body.msg && /already/.test(String(r.body.msg))) { toast('已经在这个存档位了', 'info'); loadSaves(); return; }
              toast('已切换到存档' + slot + '，正在重载…', 'ok', 4000);
              // 旧档主键必须清：否则新档拉取失败时原版 boot 会退回显示上一档的世界
              try { localStorage.removeItem('villagedb_10000'); } catch (e) {}
              setTimeout(() => { try { location.reload(); } catch (e) {} }, 1400);
              return;
            }
            const msg = acctFailText(r);
            const st = savesBd.querySelector('[data-st="' + slot + '"]');
            if (st) st.textContent = msg;
            toast(msg, 'err', 4000);
          });
        };
        const U = window.AFUNI;
        if (U && typeof U.dialog === 'function') {
          U.dialog('切换存档位', '切到「存档' + slot + '」会把全服在线玩家踢下线并重载世界（当前进度已保存）。确定切换？', [
            { label: '取消' },
            { label: '确定切换', primary: true, fn: run },
          ]);
        } else run();
      }
      function startRenameSlot(slot) {
        const row = savesBd.querySelector('.af-acct-slot[data-slot="' + slot + '"]');
        if (!row || row.querySelector('.af-acct-input')) return;
        const cur = ((savesData && savesData.saves) || []).find((s) => Number(s.slot) === Number(slot)) || {};
        const bar = document.createElement('div');
        bar.className = 'row';
        const inp = document.createElement('input');
        inp.className = 'af-acct-input'; inp.maxLength = 20; inp.placeholder = '新档名（≤20 字）';
        inp.value = cur.name || '';
        const save = document.createElement('span');
        save.className = 'af-acct-btn2'; save.textContent = '保存';
        const cancel = document.createElement('span');
        cancel.className = 'af-acct-btn2'; cancel.textContent = '取消';
        bar.appendChild(inp); bar.appendChild(save); bar.appendChild(cancel);
        const old = row.querySelector('.row');
        if (old) old.style.display = 'none';
        row.appendChild(bar);
        try { inp.focus(); inp.select(); } catch (e) {}
        aOn(cancel, () => { bar.remove(); if (old) old.style.display = ''; }, { cls: false });
        const submit = () => {
          const nm = String(inp.value || '').trim().slice(0, 20);
          if (!nm) { toast('档名不能为空', 'err'); return; }
          acctFetch('/af/saves/rename', { slot: Number(slot), name: nm }).then((r) => {
            if (r.status === 200 && r.body && r.body.ok) { toast('已改名为「' + nm + '」', 'ok'); loadSaves(); return; }
            const msg = (r.status === 403) ? ((r.body && r.body.msg) || '只有房主能修改存档位') : acctFailText(r);
            const st = row.querySelector('.note[data-st]');
            if (st) st.textContent = msg;
            toast(msg, 'err', 4000);
          });
        };
        aOn(save, submit, { cls: false });
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); submit(); }
          else if (e.key === 'Escape') { e.stopPropagation(); bar.remove(); if (old) old.style.display = ''; }
        });
      }
      aOn(savesBd, (e) => {
        const el = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
        if (!el) return;
        const slot = Number(el.getAttribute('data-slot'));
        const act = el.getAttribute('data-act');
        if (act === 'rename') startRenameSlot(slot);
        else if (act === 'switch') doSwitchSlot(slot, el);
      }, { cls: false });
      function openSaves() {
        const wasOpen = savesPanel.style.display === 'flex';
        hideAll();
        if (wasOpen) return;
        savesPanel.style.display = 'flex';
        loadSaves();
      }
      mkEntry('af-saves-btn', '🏠 存档', '存档位：查看 3 个档的名字/人数/上次游玩；房主可改名与切换', openSaves);

      // ---------- 2) 信件收件箱：GET /af/letter（服务端只给最近 10 封，无已读标记 → 读位存本地） ----------
      const letterPanel = mkPanel('af-letter-panel', '📮 信件');
      const letterBd = letterPanel.querySelector('.bd');
      const LETTER_READ_KEY = 'af.letterReadAt';
      function letterReadAt() {
        try { return Number(LS.getItem(LETTER_READ_KEY) || 0) || 0; } catch (e) { return 0; }
      }
      function setBadge(n) {
        const b = document.getElementById('af-letter-btn-badge');
        if (!b) return;
        b.textContent = n > 99 ? '99+' : String(n);
        b.className = 'af-acct-badge' + (n > 0 ? ' on' : '');
      }
      function loadLetters(opt) {
        const o = opt || {};
        if (!token) { if (o.render) letterBd.innerHTML = '<div class="note">请先登录</div>'; return; }
        if (o.render) letterBd.innerHTML = '<div class="note">加载中…</div>';
        acctFetch('/af/letter').then((r) => {
          if (r.status !== 200 || !r.body || r.body.ok === false) {
            if (o.render) letterBd.innerHTML = '<div class="note">' + escHtml(acctFailText(r)) + '</div>';
            setBadge(0);
            return;
          }
          const inbox = Array.isArray(r.body.inbox) ? r.body.inbox : [];
          const seen = letterReadAt();
          let maxAt = seen, unread = 0;
          for (const m of inbox) {
            const at = Number(m.at || 0);
            if (at > seen) unread++;
            if (at > maxAt) maxAt = at;
          }
          setBadge(unread);
          if (!o.render) return;
          let html = '';
          if (!inbox.length) html = '<div class="note">邮局还空着：串门、送礼、委托完成后会有信进来。</div>';
          for (let i = inbox.length - 1; i >= 0; i--) { // 新 → 旧
            const m = inbox[i];
            const at = Number(m.at || 0);
            html += '<div class="af-acct-letter' + (at > seen ? ' unread' : '') + '">' +
              '<div class="lh"><span class="from">' + escHtml(m.from || '?') + '</span>' +
              '<span class="at">' + fmtTime(at) + '</span></div>' +
              '<div class="tx">' + escHtml(m.text || '') + '</div></div>';
          }
          html += '<div class="note" style="margin-top:8px">只显示最近 10 封；服务端累计 ' + Number(r.body.unread || inbox.length) + ' 封。</div>';
          letterBd.innerHTML = html;
          // 打开即已读：把读位推到最新一封的时间戳（服务端没有已读字段，所以只能本地记）
          if (o.markRead && maxAt) { try { LS.setItem(LETTER_READ_KEY, String(maxAt)); } catch (e) {} setBadge(0); }
        });
      }
      function openLetters() {
        const wasOpen = letterPanel.style.display === 'flex';
        hideAll();
        if (wasOpen) return;
        letterPanel.style.display = 'flex';
        loadLetters({ render: true, markRead: true });
      }
      mkEntry('af-letter-btn', '📮 信件', '收件箱：串门/送礼/委托来的信（未读有角标）', openLetters, true);

      // ---------- 3) 节日赛事：GET /af/festival（契约 §4：今日赛项/规则/我的排名/Top 榜 + 最近结算） ----------
      const festPanel = mkPanel('af-festival-panel', '🎪 赛事');
      const festBd = festPanel.querySelector('.bd');
      function fmtLeft(endsAt) {
        const t = Number(endsAt || 0);
        if (!t) return '—';
        const ms = t - Date.now();
        if (ms <= 0) return '已结束';
        const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
        return h > 0 ? (h + ' 小时 ' + m + ' 分') : (m + ' 分钟');
      }
      function loadFestival() {
        if (!token) { festBd.innerHTML = '<div class="note">请先登录</div>'; return; }
        festBd.innerHTML = '<div class="note">加载中…</div>';
        acctFetch('/af/festival').then((r) => {
          if (r.status !== 200 || !r.body || r.body.ok === false) {
            festBd.innerHTML = '<div class="note">' + escHtml(acctFailText(r)) + '</div>';
            return;
          }
          const d = r.body;
          const t = d.today;
          let html = '';
          if (!t) {
            html += '<div class="note" style="margin-bottom:8px">今天没有节日。</div>';
          } else {
            html += '<div style="font-size:var(--af-font-size-sm);color:var(--af-c-gold);font-weight:600">' + escHtml(t.name || '节日') + '</div>';
            html += '<div class="note">第 ' + Number(t.day || 0) + ' 日 · 剩余 ' + fmtLeft(t.endsAt) + '</div>';
            if (t.rule) html += '<div style="margin:6px 0">规则：' + escHtml(t.rule) + '</div>';
            html += '<div style="margin:6px 0">我的排名：' +
              (t.myRank ? ('第 ' + Number(t.myRank) + ' 名 · ' + Number(t.myScore || 0) + ' 分') : '未上榜') + '</div>';
            const sc = Array.isArray(t.score) ? t.score : [];
            html += '<div class="af-acct-sec">TOP 榜' + (sc.length ? '（' + sc.length + '）' : '') + '</div>';
            if (!sc.length) html += '<div class="note">还没有人得分，去拿第一个名次。</div>';
            for (const s of sc) {
              html += '<div class="af-acct-row' + (s.mine ? ' me' : '') + '">' +
                '<span class="rk">' + Number(s.rank || 0) + '</span>' +
                '<span>' + escHtml(s.nick || s.uid || '?') + (s.mine ? '（我）' : '') + '</span>' +
                '<span class="sc">' + Number(s.score || 0) + '</span></div>';
            }
          }
          const lr = d.lastResult;
          html += '<div class="af-acct-sec">最近结算</div>';
          if (!lr) html += '<div class="note">暂无结算记录。</div>';
          else {
            html += '<div>第 ' + Number(lr.day || 0) + ' 日 · ' + escHtml(lr.name || '赛事') + '</div>';
            if (lr.champion) html += '<div>🥇 ' + escHtml(lr.champion.nick || '?') + '（' + Number(lr.champion.score || 0) + ' 分）</div>';
            if (lr.runnerUp) html += '<div>🥈 ' + escHtml(lr.runnerUp.nick || '?') + '（' + Number(lr.runnerUp.score || 0) + ' 分）</div>';
            html += '<div class="note">我的名次：' + (lr.myPlace ? ('第 ' + Number(lr.myPlace) + ' 名') : '未参加') +
              ' · 奖金 ' + Number(lr.myPrize || 0) + ' 金币</div>';
          }
          festBd.innerHTML = html;
        });
      }
      function openFestival() {
        const wasOpen = festPanel.style.display === 'flex';
        hideAll();
        if (wasOpen) return;
        festPanel.style.display = 'flex';
        loadFestival();
      }
      mkEntry('af-festival-btn', '🎪 赛事', '节日赛事：今日赛项/规则/我的排名/Top 榜/最近结算', openFestival);

      // 角标轮询：登录后每 90s 刷一次未读（面板自带 12s 超时，不会挂住）
      setInterval(() => { try { if (token && connected) loadLetters({ render: false }); } catch (e) {} }, 90000);
      afOnSocketOpen(() => { try { if (ws && connected) { ws.send(JSON.stringify({ t: 'dm_unlocked' })); loadLetters({ render: false }); } } catch (e) {} });

      // ---------- 4) 游戏内登出 / 切换账号（此前只有登录页能清凭证） ----------
      function afAcctLogout() {
        const run = () => {
          try { LS.removeItem('af_token'); LS.removeItem('af_uid'); LS.removeItem('af_nick'); } catch (e) {}
          try { LS.removeItem('af_selected_slot'); } catch (e) {}
          try { const s = document.getElementById('af-acct-stack'); if (s) s.remove(); } catch (e) {}
          toast('已退出登录，正在回到登录页…', 'ok');
          setTimeout(() => { try { location.reload(); } catch (e) {} }, 600);
        };
        const U = window.AFUNI;
        if (U && typeof U.dialog === 'function') {
          U.dialog('退出登录', '会清除本机的登录凭证并回到登录页（服务器上的存档与角色不受影响）。确定退出？', [
            { label: '取消' },
            { label: '退出登录', primary: true, fn: run },
          ]);
        } else run();
      }
      // 挂在设置面板尾部（设置是本区的账号/系统面板，不新占屏幕槽位）
      // P0-4：设置面板随世界 UI 注入（__AF_INJECT_HELP_SETTINGS__），本段改为可延迟执行的具名函数，
      //      由 afEnterWorldUI 在世界就绪后调用（幂等：已挂过即返回）。
      window.__AF_ACCT_SETTINGS__ = function afAcctSettingsSection() {
        const sp = document.getElementById('af-settings-panel');
        const bd = sp && sp.querySelector('.bd');
        if (!bd || document.getElementById('af-acct-logout')) return;
        const box = document.createElement('div');
        box.style.cssText = 'border-top:1px dashed var(--af-c-edge); margin-top:10px; padding-top:8px;';
        const who = document.createElement('div');
        who.id = 'af-acct-who';
        who.style.cssText = 'font-size:var(--af-font-size-xs); margin-bottom:6px; color:var(--af-c-text-dim);';
        /* P0-3：账号从登录态实时读取（原实现注入时刻太早，字符串固化成「未登录」）；
           welcome 到达 / 登录态变化时由 __AF_ACCT_REFRESH__ 重渲染。 */
        function afAcctRefreshWho() {
          try {
            const name = LS.getItem('af_nick') || nick || LS.getItem('af_uid') || uid || '未登录';
            who.innerHTML = '账号：<b style="color:var(--af-c-paper)">' + escHtml(String(name)) + '</b>';
          } catch (e) {}
        }
        afAcctRefreshWho();
        window.__AF_ACCT_REFRESH__ = afAcctRefreshWho;
        const row = document.createElement('div');
        row.style.cssText = 'display:flex; gap:6px; flex-wrap:wrap;';
        const out = document.createElement('span');
        out.id = 'af-acct-logout'; out.className = 'af-acct-btn2'; out.textContent = '退出登录 / 切换账号';
        aOn(out, afAcctLogout, { cls: false });
        const go = document.createElement('span');
        go.className = 'af-acct-btn2'; go.textContent = '存档位…';
        aOn(go, () => { try { sp.style.display = 'none'; } catch (e) {} openSaves(); }, { cls: false });
        row.appendChild(out); row.appendChild(go);
        box.appendChild(who); box.appendChild(row);
        bd.appendChild(box);
      };
      window.__AF_ACCT__ = { openSaves, openLetters, openFestival, logout: afAcctLogout, nameplatesOn: afAcctNameplatesOn, applyNameplates: afAcctApplyNameplates };
    })();
  } catch (e) { console.warn('[AF] 账号/信件/赛事面板注入失败：', e && e.message); }

  // ---------- 微信式私聊浮层（右侧栈按钮入口：联系人 → 会话气泡流） ----------
  // 与左上角旧版私聊面板（injectDmUI 的 af-dm-* 节点）并存独立：ID 全量加 wxdm 前缀，
  // 避免与旧节点同名造成 getElementById 串台；本块纯追加，不改动上方任何逻辑。
  // 私聊协议走既有 /ws 面：dm_send{target,text} / dm_log{target} → dm_log 回包 msgs{from,nick,text,at},
  // dm_result 回执；对方发言 dm_in{from,nick,text,agent?}。
  // 「我的司机」条目走 agent_msg/agent_reply（Agent 收件箱是唯一可用的自连通道，
  // dm_send 对本人 uid 服务端判「无效目标」）；Agent 发言以 🤖 前缀+苔绿气泡区分。
  // P0-4：登录态/游戏态分离 —— 由 afEnterWorldUI 在世界就绪后调用（登录前不显示私聊入口）。
  function injectWxDmUI() {
    try {
      if (document.getElementById('af-wxdm-btn')) return; // 防重复注入
      const css = document.createElement('style');
      css.textContent = `
        #af-wxdm-btn { position: fixed; right: 10px; top: 590px; z-index:var(--af-z-rail); cursor: pointer;
          background: var(--af-c-glass-panel); color: var(--af-c-gold);
          border: 1px solid var(--af-c-moss); border-radius:var(--af-r-3);
          padding: 5px 10px; font: 13px "Microsoft YaHei", sans-serif; box-shadow: 0 2px 6px var(--af-c-black-40); }
        #af-wxdm-btn:hover { background: var(--af-c-glass-solid); }
        #af-wxdm-panel { position: fixed; right: 10px; top: auto; bottom: 10px; z-index: var(--af-z-panel-hi,100001);
          display: none; flex-direction: column;
          width: 360px; max-width: 92vw; height: min(520px, calc(100vh - 20px));
          background: linear-gradient(180deg, var(--af-c-glass-solid), var(--af-c-glass-bg-deep));
          border: 1px solid var(--af-c-edge); border-top: 2px solid var(--af-c-gold);
          border-radius: var(--af-msg-radius); box-shadow: 0 12px 40px var(--af-c-black-70);
          backdrop-filter: blur(8px); overflow: hidden;
          font-family: var(--af-font-px); font-size: var(--af-font-size-sm); color: var(--af-c-text); }
        .wxd-hd { display: flex; align-items: center; gap: var(--af-s-2);
          padding: 7px 12px; border-bottom: 1px solid var(--af-c-edge); background: var(--af-c-black-35); }
        .wxd-hd .back { cursor: pointer; color: var(--af-c-text-dim); user-select: none; }
        .wxd-hd .back:hover { color: var(--af-c-gold); }
        .wxd-hd b { color: var(--af-c-gold); font-size: var(--af-font-size-md); letter-spacing: .5px; margin-left: auto; }
        .wxd-contacts { flex: 1; overflow-y: auto; overscroll-behavior: contain;
          scrollbar-width: thin; scrollbar-color: var(--af-c-edge) transparent; }
        .wxd-contact { display: flex; align-items: center; gap: var(--af-s-2);
          padding: 10px 14px; cursor: pointer; border-bottom: 1px solid var(--af-c-white-04); }
        .wxd-contact:hover { background: var(--af-c-glow-gold-strong); }
        .wxd-contact .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .wxd-badge { flex: none; font-size: var(--af-font-size-xs); color: var(--af-c-bg);
          background: var(--af-c-gold); border-radius:var(--af-r-2); padding: 1px 5px; }
        .wxd-st { flex: none; font-size: var(--af-font-size-xs); color: var(--af-c-success); }
        .wxd-empty { color: var(--af-c-text-dim); text-align: center; padding: var(--af-s-4) 0; font-size: var(--af-font-size-xs); }
        .wxd-msgs { flex: 1; overflow-y: auto; overscroll-behavior: contain;
          display: flex; flex-direction: column; gap: var(--af-msg-gap);
          padding: var(--af-s-3); scrollbar-width: thin; scrollbar-color: var(--af-c-edge) transparent; }
        .wxrow { display: flex; flex-direction: column; max-width: 82%;
          animation: wxb-in 260ms var(--af-m-slide); }
        .wxrow--out { align-self: flex-end; align-items: flex-end; }
        .wxrow--in { align-self: flex-start; align-items: flex-start; }
        .wxrow .wxn { font-size: var(--af-font-size-xs); color: var(--af-msg-nick); margin-bottom: 3px; padding: 0 4px; }
        .wxb { padding: var(--af-msg-pad); border-radius: var(--af-msg-radius);
          line-height: 1.6; word-break: break-word; white-space: pre-wrap; border: 1px solid var(--af-msg-other-edge); }
        .wxb--in { background: var(--af-msg-other-bg); color: var(--af-msg-text); }
        .wxb--out { background: var(--af-msg-self-bg); border-color: var(--af-msg-self-edge); color: var(--af-c-light); }
        .wxb--agent { background: linear-gradient(135deg, var(--af-c-glass-moss), var(--af-c-glass-bg-deep));
          border-color: var(--af-c-moss); color: var(--af-c-light); }
        @keyframes wxb-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
        .wxd-typing { align-self: flex-start; display: inline-flex; gap: 4px; padding: 10px 12px;
          border-radius: var(--af-msg-radius); background: var(--af-msg-other-bg);
          border: 1px solid var(--af-msg-other-edge); }
        .wxd-typing i { width: 6px; height: 6px; border-radius:var(--af-r-pill);
          background: var(--af-c-text-dim); animation: wxd-dot 1s var(--af-m-in) infinite; }
        .wxd-typing i:nth-child(2) { animation-delay: .15s; }
        .wxd-typing i:nth-child(3) { animation-delay: .3s; }
        @keyframes wxd-dot { 0%, 60%, 100% { opacity: .35; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-3px); } }
        .wxd-bar { display: flex; gap: var(--af-s-2); padding: var(--af-s-2) var(--af-s-3); border-top: 1px solid var(--af-c-edge); }
        .wxd-bar input { flex: 1; min-width: 0; background: var(--af-c-bg); color: var(--af-c-light-soft);
          border: 1px solid var(--af-c-edge); border-radius: var(--af-r-2);
          padding: 7px 10px; font: var(--af-font-size-sm)/1.4 var(--af-font-px); outline: none;
          transition: border-color var(--af-d-fast) var(--af-m-in), box-shadow var(--af-d-fast) var(--af-m-in); }
        .wxd-bar input:focus { border-color: var(--af-c-gold); box-shadow: 0 0 0 2px var(--af-focus-ring); }
        .wxd-bar button { flex: none; background: var(--af-c-gold); color: var(--af-c-bg);
          border: 1px solid var(--af-c-gold); border-radius: var(--af-r-2);
          padding: 7px 14px; font: var(--af-font-size-sm)/1 var(--af-font-px); font-weight: var(--af-font-weight);
          cursor: pointer; user-select: none;
          transition: filter var(--af-d-fast) var(--af-m-in), transform var(--af-d-fast) var(--af-m-in); }
        .wxd-bar button:hover { filter: brightness(1.1); }
        .wxd-bar button:active { transform: translateY(2px); }
      `;
      document.head.appendChild(css);

      const S = { view: 'list', target: '', driver: false, agentNick: '', logReq: '' };
      const MAXKEEP = 120;
      const pendingAcks = [];

      const btn = document.createElement('div');
      btn.id = 'af-wxdm-btn'; btn.textContent = '💬 私聊';
      btn.title = '微信式私聊：选联系人 → 气泡会话';
      btn.className = 'af-sec-hidden';   // P1-3：私聊入口统一走一级「聊天」（af-chat-dm 桥），同名入口合并为一个
      document.body.appendChild(btn);
      const panel = document.createElement('div');
      panel.id = 'af-wxdm-panel';
      panel.innerHTML =
        '<div class="wxd-hd"><span class="back" style="display:none">◀ 返回</span>' +
        '<b id="af-wxdm-title">私聊选择</b></div>' +
        '<div class="wxd-contacts" id="af-wxdm-contacts"></div>' +
        '<div class="wxd-msgs" id="af-wxdm-msgs" style="display:none"></div>' +
        '<div class="wxd-bar" id="af-wxdm-bar" style="display:none">' +
        '<input id="af-wxdm-input" placeholder="输入消息…" maxlength="500">' +
        '<button type="button" id="af-wxdm-send">发送</button></div>';
      document.body.appendChild(panel);
      const $ = (sel) => panel.querySelector(sel);
      const titleEl = $('#af-wxdm-title'), backEl = $('.back');
      const contactsEl = $('#af-wxdm-contacts'), msgsEl = $('#af-wxdm-msgs');
      const barEl = $('#af-wxdm-bar'), inputEl = $('#af-wxdm-input');
      const sendBtn = $('#af-wxdm-send');

      function wxdOn(el, fn) { aOn(el, fn); }
      const wsSend = (o) => { try { if (connected && ws) { ws.send(JSON.stringify(o)); return true; } } catch (e) {} return false; };

      function setView(v) {
        S.view = v;
        const chat = v === 'chat';
        contactsEl.style.display = chat ? 'none' : '';
        msgsEl.style.display = chat ? 'flex' : 'none';
        barEl.style.display = chat ? 'flex' : 'none';
        backEl.style.display = chat ? '' : 'none';
      }
      function setTitle(t) { titleEl.textContent = t; }

      // ---- 联系人列表（数据源 window._afState.players，由下方 WS 旁听持续保鲜；司机昵称来自账号侧 agent-status）----
      function renderContacts() {
        contactsEl.innerHTML = '';
        const rows = [];
        if (S.agentNick) rows.push({ drv: true, nick: S.agentNick });
        for (const p of (window._afState && window._afState.players || [])) {
          rows.push({ drv: false, uid: String(p.uid), nick: p.nick || p.uid });
        }
        if (!rows.length) {
          contactsEl.innerHTML = '<div class="wxd-empty">暂无在线村民，去村里逛逛吧</div>';
          return;
        }
        for (const r of rows) {
          const d = document.createElement('div');
          d.className = 'wxd-contact';
          const ic = document.createElement('span');
          ic.className = 'ic'; ic.textContent = r.drv ? '🚗' : '👤';
          const nm = document.createElement('span');
          nm.className = 'nm'; nm.textContent = r.drv ? ('我的司机「' + r.nick + '」') : r.nick;
          d.appendChild(ic); d.appendChild(nm);
          if (r.drv) {
            const bdg = document.createElement('span');
            bdg.className = 'wxd-badge'; bdg.textContent = '(司机)';
            d.appendChild(bdg);
          } else {
            const st = document.createElement('span');
            st.className = 'wxd-st'; st.textContent = '（在线）';
            d.appendChild(st);
          }
          wxdOn(d, () => { if (r.drv) openDriverChat(); else openChat(r.uid, r.nick); });
          contactsEl.appendChild(d);
        }
      }
      function refreshDriverNick() {
        fetch(SERVER + '/af/agent-status?token=' + encodeURIComponent(token))
          .then((r) => r.json())
          .then((d) => { if (d && d.online && d.nick) { S.agentNick = d.nick; if (S.view === 'list') renderContacts(); } })
          .catch(() => {});
      }

      // ---- 气泡渲染（左=对方灰泡，右=我方金泡；Agent 发言 🤖 + 苔绿区分；新消息淡入上移并自动滚底）----
      function makeBubble(out, agent, nick, text) {
        const row = document.createElement('div');
        row.className = 'wxrow wxrow--' + (out ? 'out' : 'in');
        if (!out && nick) {
          const nl = document.createElement('div');
          nl.className = 'wxn'; nl.textContent = nick;
          row.appendChild(nl);
        }
        const b = document.createElement('div');
        b.className = 'wxb wxb--' + (out ? 'out' : 'in') + (agent ? ' wxb--agent' : '');
        b.textContent = agent ? '🤖 ' + text : text;
        row.appendChild(b);
        msgsEl.appendChild(row);
        while (msgsEl.children.length > MAXKEEP) msgsEl.removeChild(msgsEl.firstChild);
        msgsEl.scrollTop = msgsEl.scrollHeight;
        return row;
      }
      function renderHistory(msgs) {
        hideTyping();
        msgsEl.innerHTML = '';
        const arr = Array.isArray(msgs) ? msgs.slice(-60) : [];
        if (!arr.length) {
          msgsEl.innerHTML = '<div class="wxd-empty">还没有消息，打个招呼吧</div>';
          return;
        }
        for (const m of arr) {
          const out = String(m.from) === String(uid);
          makeBubble(out, m.agent === true, out ? '' : (m.nick || m.from), String(m.text || ''));
        }
        msgsEl.scrollTop = msgsEl.scrollHeight;
      }

      // ---- 会话视图 ----
      function openChat(uid, nick) {
        S.target = String(uid); S.driver = false;
        hideTyping();
        setView('chat');
        setTitle('与「' + nick + '」的私聊');
        msgsEl.innerHTML = '<div class="wxd-empty">加载中…</div>';
        S.logReq = S.target;
        wsSend({ t: 'dm_log', target: uid }) || toast('未连接服务器，拉不到记录', 'err');
        inputEl.focus();
      }
      function openDriverChat() {
        S.driver = true; S.target = '';
        hideTyping();
        setView('chat');
        setTitle('与「' + (S.agentNick || '司机') + '」的私聊');
        msgsEl.innerHTML = '<div class="wxd-empty">和司机的实时私聊 · 司机的回答会带 🤖 气泡出现在这里</div>';
        inputEl.focus();
      }
      function showTyping() {
        hideTyping();
        const td = document.createElement('div');
        td.className = 'wxd-typing';
        td.innerHTML = '<i></i><i></i><i></i>';
        msgsEl.appendChild(td);
        msgsEl.scrollTop = msgsEl.scrollHeight;
        S.typing = td;
      }
      function hideTyping() {
        if (S.typing) { S.typing.remove(); S.typing = null; }
      }
      function sendText() {
        const text = inputEl.value.trim();
        if (!text) return;
        // 【af-account】未连接时不再「假成功」：明确报错、**保留输入**（原实现先 toast 后无条件清空输入框）
        if (!connected || !ws || ws.readyState !== 1) {
          toast('未连接服务器，无法发送', 'err');
          inputEl.focus();
          return;
        }
        if (S.driver) {
          // 司机通道：Agent 收件箱（dm_send 对本人 uid 被服务端判无效）
          if (wsSend({ t: 'agent_msg', text })) { makeBubble(true, false, '', text); showTyping(); }
        } else if (S.target) {
          if (wsSend({ t: 'dm_send', target: S.target, text })) {
            const node = makeBubble(true, false, '', text);
            pendingAcks.push(node);
            showTyping();
          }
        } else {
          toast('先选一位联系人', 'info');
          return; // 没选人也不该吃掉输入
        }
        inputEl.value = '';
        inputEl.focus();
      }

      // ---- 打开 / 关闭 / 切换 ----
      function openPanel() {
        setView('list');
        setTitle('私聊选择');
        renderContacts();
        refreshDriverNick();
        panel.style.display = 'flex';
        inputEl.blur();
      }
      function closePanel() {
        panel.style.display = 'none';
        hideTyping();
        pendingAcks.length = 0;
        inputEl.blur();
      }

      wxdOn(btn, () => { panel.style.display === 'flex' ? closePanel() : openPanel(); });
      wxdOn(backEl, () => { hideTyping(); setView('list'); setTitle('私聊选择'); renderContacts(); });
      wxdOn(sendBtn, sendText);
      inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); sendText(); }
        else if (e.key === 'Escape') { e.preventDefault(); closePanel(); }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && panel.style.display === 'flex') closePanel();
      });

      // ---- 全局 WS 旁听：不改动上方 onmessage 的既有分发，以并行 addEventListener 复制一份消息流。
      //     现有连接直接挂；重连后新建的 socket 由构造器补丁自动挂载。
      //     同时把 welcome/player_* 事件沉淀进 window._afState.players（该变量全仓此前无任何写入方）。
      function wxdmOnMsg(m) {
        try {
          if (!m || !m.t) return;
          if (m.t === 'welcome' || m.t === 'player_join' || m.t === 'player_leave') {
            const map = new Map(((window._afState && window._afState.players) || []).map((p) => [String(p.uid), p]));
            if (m.t === 'welcome') {
              map.clear();
              for (const p of (m.players || [])) map.set(String(p.uid), p);
            } else if (m.t === 'player_join' && m.p && m.p.uid) {
              map.set(String(m.p.uid), Object.assign({}, map.get(String(m.p.uid)) || {}, m.p));
            } else if (m.t === 'player_leave' && m.uid) {
              map.delete(String(m.uid));
            }
            window._afState = window._afState || {};
            window._afState.players = Array.from(map.values());
            if (S.view === 'list') renderContacts();
          } else if (m.t === 'agent_status' && m.online && m.nick) {
            S.agentNick = m.nick;
          } else if (m.t === 'dm_in') {
            if (S.view === 'chat' && !S.driver && String(m.from) === String(S.target) && m.from !== uid) {
              makeBubble(false, m.agent === true, m.nick || m.from, String(m.text || ''));
            }
          } else if (m.t === 'dm_result') {
            if (!pendingAcks.length) return;
            const node = pendingAcks.shift();
            hideTyping();
            if (!m.ok && node) {
              node.remove();
              toast('私聊失败：' + (m.msg || '未知原因'), 'err');
            }
          } else if (m.t === 'dm_log') {
            if (S.view === 'chat' && !S.driver && S.logReq && String(S.logReq) === String(S.target)) {
              S.logReq = '';
              renderHistory(m.msgs || []);
            }
          } else if (m.t === 'agent_reply') {
            if (S.view === 'chat' && S.driver) {
              hideTyping();
              makeBubble(false, true, S.agentNick || '司机', String(m.text || ''));
            }
          } else if (m.t === 'agent_msg_ack') {
            hideTyping();
            const node = pendingAcks.shift();
            if (!m.delivered && node) {
              node.remove();
              toast(m.msg || '司机没在线，消息没人处理', 'err');
            }
          }
        } catch (e) {}
      }
      function wxdmWrap(sock) {
        if (!sock || sock.__afWxDmHooked || typeof sock.addEventListener !== 'function') return;
        sock.__afWxDmHooked = true;
        sock.addEventListener('message', (ev) => {
          let m = null;
          try { m = JSON.parse(ev.data); } catch (e) { return; }
          wxdmOnMsg(m);
        });
      }
      // 【af-account】根因修复：本 IIFE 是加载期执行，那时 ws===null，原 `if (ws) wxdmWrap(ws)` 永不生效，
      // 私聊面板的事件监听从未挂上（面板能开、消息永远不进）。改为注册到 socket 就绪钩子：
      // 首连/断线重连每次 onopen 都会重新挂，且 wxdmWrap 自带 __afWxDmHooked 防重复。
      afOnSocketOpen(wxdmWrap);
      try { if (ws) wxdmWrap(ws); } catch (e) {}
      // 「点玩家 → 直达私聊」的统一入口（社交面板/未来入口都从这里进，避免再长出第二个同名按钮）
      window.__AF_WXDM_OPEN__ = function (peerUid) {
        try {
          if (panel.style.display !== 'flex') openPanel();
          if (peerUid) {
            const p = ((window._afState && window._afState.players) || []).find((x) => String(x.uid) === String(peerUid));
            openChat(String(peerUid), (p && p.nick) || String(peerUid));
          }
        } catch (e) { console.warn('[AF] 打开私聊失败:', e && e.message); }
      };
    } catch (e) { console.warn('[AF] 微信式私聊面板注入失败：', e && e.message); }
  }

})();
