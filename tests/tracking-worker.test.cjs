const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function signOrderToken(code, category, id, email, password) {
  const derived = crypto.createHmac('sha256', 'ebongiu-order-track-v1')
    .update(email.trim().toLowerCase() + '\0' + password, 'utf8')
    .digest();
  const sig = crypto.createHmac('sha256', derived)
    .update('order:' + category + ':' + id, 'utf8')
    .digest('base64url')
    .slice(0, 32);
  return `${code}_${id}_${sig}`;
}

test('tracking Worker fetches order-track directly from upstream (zero Render load), verifies HMAC, strips secrets, and enforces rate limits', async t => {
  const { default: worker } = await import('../tracking/worker.js');
  const env = {
    TRACK_BACKEND: 'https://backend.test',
    HN_BASE_URL: 'https://upstream-source.test',
    HN_EMAIL: 'Shop@Example.Test',
    HN_PASSWORD: 'super-secret-hn-password',
    TRACK_LIMIT: { limit: async () => ({ success: true }) },
  };
  const origin = 'https://tracking.test';
  const backendCalls = [];
  const upstreamCalls = [];
  let tokenEpoch = 0;
  let forceOne401 = false;

  t.mock.method(global, 'fetch', async (url, options = {}) => {
    const href = typeof url === 'string' ? url : url.href;
    const u = new URL(href);
    if (u.origin === env.TRACK_BACKEND) {
      backendCalls.push({ url: href, options });
      return Response.json({ success: true });
    }
    if (u.origin === env.HN_BASE_URL) {
      upstreamCalls.push({ url: href, method: options.method || 'GET', auth: options.headers?.Authorization || null });
      if (u.pathname === '/api/auth/login' && options.method === 'POST') {
        tokenEpoch++;
        return Response.json({ token: 'tok-' + tokenEpoch });
      }
      if (forceOne401) {
        forceOne401 = false;
        return new Response(JSON.stringify({ message: 'Unauthenticated' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      }
      assert.equal(options.headers?.Authorization, 'Bearer tok-' + tokenEpoch);
      if (u.pathname === '/api/buff-tim-orders') {
        const list = u.searchParams.get('status_group') === 'active'
          ? [{
              id: 22400, status: 'assigned', is_active: true, total_cnt: 5000, completed_cnt: 1400, sending_cnt: 6, failed_cnt: 55,
              total_price: 25000, created_at: '2026-12-17T10:00:00+07:00',
              customer_presence: 'Online, Phố Việt', customer_presence_online: true,
              latest_wait_error_key: 'Daily like receive limit reached, sending resumes at 07:00',
              customer: { id: 10, nickname: 'KhachTim', suid: 'LEAK-SUID-1', role_id: 'LEAK-ROLE-1' },
              game_profile: {
                nickname: 'KhachTim', region: 'vn1', achievement_level: 30,
                photo_url: 'https://upstream-source.test/secret-avatar.png',
                user_likes: 9900, home_likes: 300,
              },
              creator: { id: 1, name: 'InternalCreator' },
            }]
          : [];
        return Response.json({ success: true, data: { data: list, total: list.length } });
      }
      if (u.pathname === '/api/buff-buoc-chan-orders') {
        const list = u.searchParams.get('status_group') === 'active'
          ? [{
              id: 509, status: 'assigned', is_active: true, total_cnt: 5000, completed_cnt: 1200, sending_cnt: 8,
              awaiting_visit_verify: true, waiting_for_turn: false, total_price: 100000,
              created_at: '2026-12-23T14:00:00+07:00',
              customer: { id: 15, nickname: 'KhachBuoc', suid: 'LEAK-SUID-BC' },
              game_profile: { nickname: 'KhachBuoc', region: 'vn1', achievement_level: 19, total_home_visit_count: 3420 },
            }]
          : [];
        return Response.json({ success: true, data: { data: list, total: list.length } });
      }
      if (u.pathname === '/api/guestbook-orders') {
        return Response.json({
          success: true,
          data: {
            data: [{
              id: 265, status: 'completed', is_active: true, total_cnt: 500, completed_cnt: 500, sending_cnt: 0,
              guest_book_message: 'Chúc vui vẻ!', created_at: '2026-12-16T10:00:00+07:00',
              customer: { id: 11, nickname: 'KhachTuong', suid: 'LEAK-SUID-2' },
              game_profile: { nickname: 'KhachTuong', region: 'vn1', achievement_level: 12 },
            }],
            total: 1,
          },
        });
      }
      return Response.json({ success: true, data: { data: [], total: 0 } });
    }
    throw new Error('Unexpected fetch to ' + href);
  });

  const send = (p, options) => worker.fetch(new Request(origin + p, options), env);

  // 1. Disallowed routes return 404 with 0 upstream calls
  for (const p of ['/', '/api/admin', '/api/auth/login', '/api/orders', '/api/public/weather-track/4020_' + 'a'.repeat(32)]) {
    assert.equal((await send(p)).status, 404, `expected 404 for ${p}`);
  }
  assert.equal(backendCalls.length, 0);
  assert.equal(upstreamCalls.length, 0);

  // 2. Tampered sig, wrong category code, or non-GET mutations are strictly 404 (0 upstream calls)
  const timToken = signOrderToken('bt', 'buff_tim', '22400', env.HN_EMAIL, env.HN_PASSWORD);
  const gbToken = signOrderToken('gb', 'guestbook', '265', env.HN_EMAIL, env.HN_PASSWORD);
  const bcToken = signOrderToken('bc', 'buff_buoc_chan', '509', env.HN_EMAIL, env.HN_PASSWORD);
  assert.equal((await send('/api/public/order-track/bt_22400_' + 'z'.repeat(32))).status, 404);
  assert.equal((await send('/api/public/order-track/bs_22400_' + timToken.split('_')[2])).status, 404);
  assert.equal((await send('/api/public/order-track/zz_22400_' + 'z'.repeat(32))).status, 404);
  assert.equal((await send('/api/public/order-track/' + timToken, { method: 'POST', headers: { Origin: origin } })).status, 404);
  assert.equal(upstreamCalls.length, 0);
  assert.equal(backendCalls.length, 0);

  // 3. Valid GET fetches directly from upstream (login once + 1 GET), NEVER touches Render backend!
  const timRes = await send('/api/public/order-track/' + timToken);
  assert.equal(timRes.status, 200);
  assert.equal(timRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(timRes.headers.get('cache-control'), 'no-store');
  const timBody = await timRes.json();
  assert.equal(timBody.success, true);
  assert.equal(timBody.cached, false);
  assert.equal(timBody.order.category, 'buff_tim');
  assert.equal(timBody.order.completedCnt, 1400);
  assert.equal(timBody.order.customer.avatarUrl, undefined); // Blocked upstream-source.test avatar
  assert.ok(timBody.order.details.waitNotice.includes('07:00'));
  assert.equal(timBody.order.workflow.length, 4);
  const rawTim = JSON.stringify(timBody).toLowerCase();
  for (const secret of ['leak-suid', 'leak-role', 'upstream-source', '25000', 'internalcreator', 'failed_cnt', 'super-secret']) {
    assert.equal(rawTim.includes(secret), false, `worker leaked "${secret}"`);
  }
  assert.equal(backendCalls.length, 0, 'order-track must NEVER call Render backend');
  const hitsAfterFirst = upstreamCalls.length;

  // 4. Immediate passive re-read hits isolate cache (0 extra upstream calls)
  const timCached = await (await send('/api/public/order-track/' + timToken)).json();
  assert.equal(timCached.cached, true);
  assert.equal(upstreamCalls.length, hitsAfterFirst);

  // 5. Automatic 401 token expiry recovery on guestbook order
  forceOne401 = true;
  const gbRes = await send('/api/public/order-track/' + gbToken);
  assert.equal(gbRes.status, 200);
  const gbBody = await gbRes.json();
  assert.equal(gbBody.order.isTerminal, true);
  assert.equal(gbBody.order.details.guestbookMessage, 'Chúc vui vẻ!');
  assert.equal(tokenEpoch, 2);
  assert.equal(backendCalls.length, 0);

  // 5b. Valid Tăng Bước Chân (bc_) fetches directly from /api/buff-buoc-chan-orders with primaryStat=visits & awaitingVerify
  const bcRes = await send('/api/public/order-track/' + bcToken);
  assert.equal(bcRes.status, 200);
  const bcBody = await bcRes.json();
  assert.equal(bcBody.order.category, 'buff_buoc_chan');
  assert.equal(bcBody.order.primaryStat, 'visits');
  assert.equal(bcBody.order.completedCnt, 1200);
  assert.equal(bcBody.order.details.awaitingVerify, true);
  assert.match(bcBody.order.statusHint, /đối chiếu số bước chân/i);
  assert.equal(bcBody.order.customer.stats.visits, 3420);
  assert.equal(JSON.stringify(bcBody).toLowerCase().includes('leak-suid-bc'), false);
  assert.equal(backendCalls.length, 0);

  // 6. Rate limit blocks requests before hitting upstream
  env.TRACK_LIMIT.limit = async () => ({ success: false });
  assert.equal((await send('/api/public/order-track/' + timToken)).status, 429);
});

test('tracking Worker dist builds cleanly with ebongiu branding, Zalo support link, zero supplier leakage, and on-demand refresh only', () => {
  const root = path.resolve(__dirname, '..');
  execFileSync(process.execPath, [path.join(root, 'tracking/build.mjs')], { cwd: root });
  const js = fs.readFileSync(path.join(root, 'tracking/dist/assets/ebongiu.track.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'tracking/dist/assets/ebongiu.bundle.css'), 'utf8');
  const workerSrc = fs.readFileSync(path.join(root, 'tracking/worker.js'), 'utf8');
  const oHtml = fs.readFileSync(path.join(root, 'tracking/dist/o/index.html'), 'utf8');
  assert.ok(js.length > 1000);
  assert.ok(css.length > 1000);
  assert.ok(fs.existsSync(path.join(root, 'tracking/dist/kitty-shop.jpg')));
  assert.ok(oHtml.includes('/assets/ebongiu.track.js'));
  assert.ok(oHtml.includes('/assets/ebongiu.bundle.css'));
  assert.ok(oHtml.includes('ebongiu'), 'tracking page must show ebongiu branding');
  assert.ok(oHtml.includes('https://zalo.me/84911872908'), 'tracking page must include ebongiu Zalo link');
  assert.ok(js.includes('ebongiu'), 'tracking JS bundle must show ebongiu branding');
  assert.ok(js.includes('https://zalo.me/84911872908'), 'tracking JS bundle must include ebongiu Zalo link');
  assert.equal(fs.existsSync(path.join(root, 'tracking/dist/w')), false);
  assert.equal(fs.existsSync(path.join(root, 'tracking/dist/t')), false);
  // Zero upstream supplier / other shop leakage in client bundle and Worker source
  for (const forbidden of ['hoannguyen', 'qzeen', 'zn studio', 'znplay', 'onrender.com', '84388486348']) {
    assert.equal(js.toLowerCase().includes(forbidden), false, `tracking bundle leaked "${forbidden}"`);
    assert.equal(workerSrc.toLowerCase().includes(forbidden), false, `worker source leaked "${forbidden}"`);
    assert.equal(oHtml.toLowerCase().includes(forbidden), false, `tracking html leaked "${forbidden}"`);
  }
  // Verify zero background network auto-polling in public/track-order.js
  const src = fs.readFileSync(path.join(root, 'public/track-order.js'), 'utf8');
  assert.equal(/setInterval\s*\(/i.test(src), false);
});
