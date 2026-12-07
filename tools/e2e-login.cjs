// 端到端联机体验验证：首屏 → 登录 → 进入游戏 → 房间信息
const puppeteer = require('puppeteer-core');
const BASE = 'http://127.0.0.1:8080/';
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const wait = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({
    executablePath: EDGE, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,800', '--autoplay-policy=no-user-gesture-required'],
    defaultViewport: { width: 1280, height: 800 },
  });
  const page = await browser.newPage();
  const logs = [], errs = [], failed = [];
  page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`.slice(0, 160)));
  page.on('pageerror', e => errs.push(String(e).slice(0, 200)));
  page.on('response', r => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url().slice(0, 90)}`); });

  const R = [];
  const chk = (n, c, x = '') => R.push(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' :: ' + x : ''}`);

  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await wait(3500);

  // 1) 首屏
  const s1 = await page.evaluate(() => ({
    enter: !!document.querySelector('#af-enter-btn'),
    roomInfo: (document.querySelector('#af-room-info')?.textContent || '').trim(),
    canvas: document.querySelector('canvas') ? { w: document.querySelector('canvas').width, h: document.querySelector('canvas').height } : null,
  }));
  chk('首屏显示「进入」按钮', s1.enter);
  chk('首屏显示公网地址', s1.roomInfo.includes('http'), s1.roomInfo.slice(0, 60));
  chk('canvas 存在', !!s1.canvas, s1.canvas ? `${s1.canvas.w}x${s1.canvas.h}` : 'none');

  // 2) 进入登录页
  await page.click('#af-enter-btn');
  await wait(1200);
  const s2 = await page.evaluate(() => ({
    user: !!document.querySelector('#af-user'), pass: !!document.querySelector('#af-pass'),
    btn: !!document.querySelector('#af-login-btn'),
  }));
  chk('登录页有账号框', s2.user);
  chk('登录页有密码框', s2.pass);
  chk('登录页有登录按钮', s2.btn);

  // 3) 自动注册 + 登录
  const uname = 'e2e' + Math.random().toString(36).slice(2, 8);
  await page.type('#af-user', uname, { delay: 12 });
  await page.type('#af-pass', 'pw123456', { delay: 12 });
  await page.click('#af-login-btn');
  await wait(6000);

  const s3 = await page.evaluate(() => ({
    loginGone: !document.querySelector('#af-login') || getComputedStyle(document.querySelector('#af-login')).display === 'none',
    err: document.querySelector('#af-err')?.textContent || '',
    afReady: !!window.__AF_READY || !!document.querySelector('#af-ui-root'),
    uiRoot: !!document.querySelector('#af-ui-root'),
    hudText: (document.querySelector('#af-ui-root')?.textContent || '').slice(0, 120),
    body: document.body.innerText.replace(/\s+/g, ' ').slice(0, 300),
  }));
  chk('登录后登录层隐藏/消失', s3.loginGone, 'err=' + (s3.err || '无'));
  chk('登录无报错', !s3.err, s3.err.slice(0, 60));
  chk('注入 UI 层挂载', s3.uiRoot, s3.hudText.slice(0, 60));

  await page.screenshot({ path: 'e2e_after_login.png' });
  await page.setViewport({ width: 1280, height: 800 });
  await wait(1500);
  const pe = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    if (!c) return { ok: false };
    try {
      const ctx = c.getContext('2d') || c.getContext('webgl');
      return { ok: !!ctx, ctxType: ctx ? ctx.constructor.name : 'none' };
    } catch (e) { return { ok: false, err: String(e).slice(0, 60) }; }
  });
  chk('canvas 拿到绘图上下文', pe.ok, pe.ctxType || pe.err || '');

  console.log(R.join('\n'));
  console.log('\n--- body 快照 ---\n' + s3.body);
  console.log('\n--- pageerror (' + errs.length + ') ---');
  errs.slice(0, 6).forEach(e => console.log('  ' + e));
  console.log('\n--- 失败请求 (' + failed.length + ') ---');
  failed.slice(0, 8).forEach(e => console.log('  ' + e));
  const fails = R.filter(r => r.startsWith('FAIL')).length;
  console.log(`\n=== ${R.length - fails} pass / ${fails} fail ===`);
  await browser.close();
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('EXCEPTION', e.message); process.exit(2); });
