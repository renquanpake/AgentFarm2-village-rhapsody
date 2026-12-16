// tools/replay-consistency.mjs —— 一致性第九门（online-village A1/M-O1）
// 通过运行中服务 /af/replay-status 判定上次启动自检结论；
// 可选 --run 直接以内存态跑一次重放比对（需可导入 app 的构建）。
// 用法：AF_BASE=http://127.0.0.1:8091 node tools/replay-consistency.mjs [--fail-on-mismatch]
// 第九门约定：服务启动自检 CONSISTENT 或（已知自由桶可覆写）时通过；
// MISMATCH 且无法归因时 --fail-on-mismatch 返回 1 供 CI 拦截。
import http from 'node:http';

const BASE = process.env.AF_BASE || 'http://127.0.0.1:8080';
const failOn = process.argv.includes('--fail-on-mismatch');

// D18 起 /af/replay-status 需 token：优先 AF_ADMIN_TOKEN，其次 AF_REPLAY_TOKEN，
// 都没有就自备一个账号（register/login 是公开通道，CI 全新 checkout 也能跑）
async function resolveToken() {
  if (process.env.AF_ADMIN_TOKEN) return process.env.AF_ADMIN_TOKEN;
  if (process.env.AF_REPLAY_TOKEN) return process.env.AF_REPLAY_TOKEN;
  const username = `afp${Date.now().toString(36).slice(-8)}`; // 注册用户名上限 16 字符
  const password = 'probe_pw_1234';
  const post = (p, body) => new Promise((resolve) => {
    const u = new URL(BASE + p);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({ ok: false }); } });
    });
    req.on('error', () => resolve({}));
    req.end(JSON.stringify(body));
  });
  let r = await post('/af/register', { username, password });
  if (!r || !r.token) r = await post('/af/login', { username, password });
  return (r && r.token) || null;
}

function getJSON(path, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + path);
    const q = token ? `?token=${encodeURIComponent(token)}` : '';
    http.get({ host: u.hostname, port: u.port, path: u.pathname + q, headers: { 'accept': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(d); } });
    }).on('error', reject);
  });
}

const TOKEN = await resolveToken();
const r = await getJSON('/af/replay-status', TOKEN).catch(e => ({ ok: false, error: String(e.message) }));
if (!r.ok) {
  console.log(`[replay-consistency] 无法访问 ${BASE}/af/replay-status：${r.error || '非 ok 响应'}`);
  process.exit(failOn ? 1 : 0);
}
const consistent = r.consistent === true;
console.log(`[replay-consistency] consistent=${consistent} events=${r.events} ts=${r.ts}`);
console.log(`  replayHash=${r.replayHash} liveHash=${r.liveHash}`);
if (consistent) {
  console.log('CONSISTENT');
  process.exit(0);
} else {
  // 旧判定（已废弃）：events=0 才 FAIL。问题是有事件时它永远不拦 ——
  // 无论服务端权威域怎么漂，都只打一行「可接受」，门9 实际是瞎的。
  //
  // 新判定：看**哪个域**漂了。
  //   - 服务端权威域（claimsData/leaseData/socialData/afTasks/agentPos/sprinklerData）
  //     漂了 = 真异常，直接 FAIL，与 events 无关。
  //   - 客户端本来就有写权的域默认容忍，可用 AF_REPLAY_ALLOW_DRIFT 覆盖
  //     （逗号分隔；设成空串即「任何域漂移都 FAIL」）。
  const drifted = Array.isArray(r.drifted) ? r.drifted : [];
  const allow = String(process.env.AF_REPLAY_ALLOW_DRIFT ?? 'plantData,farmData')
    .split(',').map(s => s.trim()).filter(Boolean);
  const hardDrift = drifted.filter(d => !allow.includes(d));
  if (drifted.length) console.log(`  漂移域=${drifted.join(',')}  容忍名单=${allow.join(',') || '(空)'}`);

  // 整体哈希不一致但一个域都对不上：说明 structuredHashParts 漏了域（实现 bug），
  // 这种「无法归因」不能当成可接受，直接判死。
  if (!drifted.length) {
    console.log('MISMATCH (无法归因到任何域 -> FAIL：哈希不一致却无漂移域，说明分域哈希漏了域)');
    process.exit(failOn ? 1 : 0);
  }
  if (hardDrift.length) {
    console.log(`MISMATCH (服务端权威域漂移：${hardDrift.join(',')} -> FAIL)`);
    process.exit(failOn ? 1 : 0);
  }
  console.log('MISMATCH (仅客户端可写域漂移，已按 AF_REPLAY_ALLOW_DRIFT 容忍；CI 不拦截)');
  process.exit(0);
}
