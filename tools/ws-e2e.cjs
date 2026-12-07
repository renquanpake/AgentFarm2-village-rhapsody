// 双客户端联机验证：注册两账号 → WS join → welcome 玩家列表 → move/chat 广播
const WebSocket = require('ws');
const http = require('http');

const HOST = '127.0.0.1', PORT = 8080;

function post(path, data) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const req = http.request({ host: HOST, port: PORT, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve({status:res.statusCode, body:d})); });
    req.on('error', reject); req.write(body); req.end();
  });
}

function openWS(uid, token, nick) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ws`);
    const msgs = [];
    const timer = setTimeout(() => reject(new Error('welcome timeout')), 8000);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'join', uid, token, nick })));
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(String(raw)); } catch { return; }
      msgs.push(m);
      if (m.t === 'welcome') { clearTimeout(timer); resolve({ ws, msgs, welcome: m }); }
    });
    ws.on('error', reject);
  });
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const tag = Math.random().toString(36).slice(2, 7);
  const results = [];
  const chk = (name, cond, extra='') => { results.push(`${cond?'PASS':'FAIL'}  ${name}${extra?' :: '+extra:''}`); };

  // 1) 注册两个账号
  const a = await post('/af/register', { username: 'wsa'+tag, password: 'pw123456' });
  const b = await post('/af/register', { username: 'wsb'+tag, password: 'pw123456' });
  const A = JSON.parse(a.body), B = JSON.parse(b.body);
  chk('注册账号A', a.status===200 && A.token, `uid=${A.uid}`);
  chk('注册账号B', b.status===200 && B.token, `uid=${B.uid}`);
  if (!A.token || !B.token) { console.log(results.join('\n')); process.exit(1); }

  // 2) 错误 token 应被拒
  try {
    const bad = await openWS(A.uid, 'WRONGTOKEN', 'hacker');
    chk('错误token被拒', false, '竟然拿到 welcome: ' + JSON.stringify(bad.welcome).slice(0,80));
    bad.ws.close();
  } catch (e) {
    chk('错误token被拒', true, e.message.slice(0,40));
  }

  // 3) 双端正常连入
  const c1 = await openWS(A.uid, A.token, A.nick || 'A');
  chk('客户端A welcome', c1.welcome.uid === A.uid, `players=${c1.welcome.players?.length}`);
  const c2 = await openWS(B.uid, B.token, B.nick || 'B');
  chk('客户端B welcome', c2.welcome.uid === B.uid, `players=${c2.welcome.players?.length}`);
  chk('B 的 welcome 里能看到 A', Array.isArray(c2.welcome.players) && c2.welcome.players.some(p => p.uid === A.uid));

  await wait(800);

  // 4) A 移动 → B 是否收到广播
  const beforeB = c2.msgs.length;
  // scene 必须是数字：schema 用 z.coerce.number()，字符串场景名会转成 NaN 被静默丢弃
  c1.ws.send(JSON.stringify({ t: 'move', x: 12, y: 34, scene: 0, seq: 1 }));
  await wait(900);
  const moveMsgs = c2.msgs.slice(beforeB).filter(m => m.t === 'move' || m.t === 'player_move' || m.t === 'pos');
  const bTypes = c2.msgs.slice(beforeB).map(m => m.t);
  console.log('    [dbg] B 在 move 后收到的类型:', JSON.stringify(bTypes));
  console.log('    [dbg] A 收到的类型:', JSON.stringify(c1.msgs.map(m => m.t)));
  const ack = c1.msgs.filter(m => m.t === 'move_ack' || m.t === 'move_reject' || m.t === 'move_blocked');
  console.log('    [dbg] A 的 move 回执:', JSON.stringify(ack.slice(-1)));
  chk('A移动广播到B', moveMsgs.length > 0, moveMsgs.length ? JSON.stringify(moveMsgs[0]).slice(0,100) : '无move广播 types='+JSON.stringify(bTypes));

  // 5) A 聊天 → B 收到
  const beforeChat = c2.msgs.length;
  c1.ws.send(JSON.stringify({ t: 'chat', text: '联机验证ping' }));
  await wait(900);
  const chatMsgs = c2.msgs.slice(beforeChat).filter(m => m.t === 'chat');
  chk('A聊天广播到B', chatMsgs.length > 0, chatMsgs.length ? JSON.stringify(chatMsgs[0]).slice(0,100) : '无chat广播');

  // 6) 断线后 online 人数回落
  c1.ws.close(); c2.ws.close();
  await wait(700);
  const room = await new Promise((res) => {
    http.get({ host: HOST, port: PORT, path: '/af/room' }, (r) => { let d=''; r.on('data',c=>d+=c); r.on('end',()=>res(JSON.parse(d))); });
  });
  chk('断线后在线数回落', room.online === 0, `online=${room.online} playerCount=${room.playerCount}`);

  console.log(results.join('\n'));
  const fails = results.filter(r => r.startsWith('FAIL')).length;
  console.log(`\n--- ${results.length - fails} pass / ${fails} fail ---`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('EXCEPTION', e); process.exit(2); });
