const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const clientSource = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
const toolsSource = fs.readFileSync(path.join(root, 'public/tools.js'), 'utf8');

// Run the actual routes with an in-memory database and mocked upstream service.
// Tests never change data/db.json or contact the order provider.
async function startTestServer(t, upstreamFetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }), options = {}) {
  const data = {
    settings: { hoanNguyen: { token: 'test-upstream-token', email: 'source@example.test', password: 'source-test-password' } },
    users: [
      { id: 'owner', username: 'owner', password: 'owner-test-password', role: 'admin', name: 'Owner' },
      { id: 'seller', username: 'seller', password: 'seller-test-password', role: 'ctv', name: 'Seller', balance: 50000 },
    ],
    sessions: {
      legacyAdmin: { userId: 'owner', createdAt: Date.now() },
      legacyString: 'owner',
    },
    localOrders: [], transactions: [],
  };
  if (options.seed) options.seed(data);
  let writeFailure = false;
  const publicDir = path.join(root, 'public');
  const fakeFs = {
    existsSync: filePath => filePath.startsWith(publicDir) ? fs.existsSync(filePath) : !(options.fresh && filePath.endsWith('db.json')),
    mkdirSync() {},
    readFileSync: (filePath, enc) => filePath.startsWith(publicDir) ? fs.readFileSync(filePath, enc) : (options.corrupt ? '{broken json' : JSON.stringify(data)),
    writeFileSync() { if (writeFailure) throw new Error('Disk full'); }, renameSync() {}, unlinkSync() {},
  };
  let mockWsHandler = null;
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      setImmediate(() => {
        if (this.onopen) this.onopen();
        if (mockWsHandler) mockWsHandler('open', null, this);
      });
    }
    send(payload) {
      if (mockWsHandler) mockWsHandler('send', payload, this);
    }
    emitMessage(obj) {
      setImmediate(() => {
        if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  const context = vm.createContext({
    express: () => {
      const app = express();
      app.listen = () => {}; // Avoid the production listener and startup login.
      return app;
    },
    fs: fakeFs, path, crypto, zlib, esbuild,
    fileURLToPath: () => path.join(root, 'server.js'),
    process: { env: options.env || {}, on() {} }, console: { ...console, error() {} }, structuredClone, URL, URLSearchParams, Buffer, AbortSignal,
    setTimeout, clearTimeout,
    fetch: upstreamFetch,
    WebSocket: MockWebSocket,
  });
  context.express.json = express.json;
  context.express.static = express.static;
  await vm.runInContext('(async () => {\n' + serverSource.replace(/^import .*;\r?\n/gm, '')
    .replace('import.meta.url', '"file:///test/server.js"')
    + '\nglobalThis.testApp = app; globalThis.testDb = db; globalThis.testEncodeRoleId = encodeSuidToRoleId; globalThis.testDecodeRoleId = decodeRoleIdToSuid;\n})()', context);
  const server = http.createServer(context.testApp);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (url, method = 'GET', token = '', body) => {
    const response = await fetch(base + url, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
      ...(body && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const login = async (identifier, password) => request('/api/auth/login', 'POST', '', { identifier, password });
  return { base, request, login, db: context.testDb, setUpstreamFetch: value => { context.fetch = value; },
    setWriteFailure: value => { writeFailure = value; },
    mockSearch: handler => { context.searchInGameByWebSocket = handler; },
    mockWebSocket: handler => { mockWsHandler = handler; },
    encodeSuidToRoleId: context.testEncodeRoleId,
    decodeRoleIdToSuid: context.testDecodeRoleId,
  };
}

test('new deployment requires a private admin password and never creates demo CTV accounts', async t => {
  await assert.rejects(startTestServer(t, undefined, { fresh: true }), /ADMIN_PASSWORD/);
  const { db, login, request } = await startTestServer(t, undefined, {
    fresh: true, env: { ADMIN_PASSWORD: 'private-owner-test-password', ADMIN_USERNAME: 'myowner', ADMIN_EMAIL: 'owner@example.test' },
  });
  assert.equal(db.users.length, 1);
  assert.equal(db.users[0].role, 'admin');
  assert.match(db.users[0].password, /^scrypt\$/);
  assert.notEqual(db.users[0].password, 'private-owner-test-password');
  assert.equal((await login('myowner', 'private-owner-test-password')).status, 200);
  assert.equal((await request('/api/health')).status, 200);
  assert.equal(db.settings.hoanNguyen.password, '');
});

test('deployment environment preserves existing admin password and clears an outdated source token', async t => {
  const { db, login } = await startTestServer(t, undefined, {
    env: { ADMIN_PASSWORD: 'different-bootstrap-password', HOANNGUYEN_EMAIL: 'new-source@example.test', HOANNGUYEN_PASSWORD: 'new-source-test-password' },
  });
  assert.equal((await login('owner', 'owner-test-password')).status, 200);
  assert.equal((await login('owner', 'different-bootstrap-password')).status, 401);
  assert.equal(db.settings.hoanNguyen.token, '');
  assert.equal(db.settings.hoanNguyen.email, 'new-source@example.test');
});

test('corrupt existing database stops startup instead of resetting balances and accounts', async t => {
  await assert.rejects(startTestServer(t, undefined, { corrupt: true, env: { ADMIN_PASSWORD: 'private-owner-test-password' } }), /tránh ghi đè dữ liệu/);
});

test('cached token does not imply connectivity and a failed reconnect reports the network cause', async t => {
  const networkFailure = async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'EACCES' } }); };
  const { request, login, setUpstreamFetch } = await startTestServer(t, networkFailure);
  const admin = await login('owner', 'owner-test-password');
  const token = admin.body.token;
  const overview = await request('/api/admin/overview', 'GET', token);
  assert.equal(overview.body.settings.hoanNguyen.connected, false);
  assert.match(overview.body.settings.hoanNguyen.lastError, /bị chặn kết nối mạng/);
  const reconnect = await request('/api/admin/hoannguyen/reconnect', 'POST', token);
  assert.equal(reconnect.status, 502);
  assert.match(reconnect.body.message, /bị chặn kết nối mạng/);
  const catalog = await request('/api/catalog?refresh=1', 'GET', token);
  assert.equal(catalog.body.success, false);
  assert.equal(catalog.body.catalog, undefined);
  setUpstreamFetch(async url => ({
    ok: true, status: 200,
    json: async () => url.endsWith('/api/auth/login') ? { token: 'fresh-upstream-token' } : { success: true, data: [] },
  }));
  const recovered = await request('/api/admin/hoannguyen/reconnect', 'POST', token);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.hoanNguyen.connected, true);
  assert.equal(recovered.body.hoanNguyen.lastError, '');
});

test('a failed required catalog request cannot be hidden by later successful responses', async t => {
  const { request, login } = await startTestServer(t, async url => {
    if (url.includes('/api/fruit-items')) return { ok: false, status: 503, json: async () => ({ message: 'Catalog unavailable' }) };
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  });
  const admin = await login('owner', 'owner-test-password');
  const catalog = await request('/api/catalog?refresh=1', 'GET', admin.body.token);
  assert.equal(catalog.body.success, false);
  const overview = await request('/api/admin/overview', 'GET', admin.body.token);
  assert.equal(overview.body.settings.hoanNguyen.connected, false);
  assert.equal(overview.body.settings.hoanNguyen.lastError, 'Catalog unavailable');
});

test('only authenticated admins can access every admin operation', async t => {
  const { request, login, db } = await startTestServer(t);
  assert.equal((await request('/api/auth/me')).status, 401);
  for (const token of ['legacyAdmin', 'legacyString', 'forged-token']) {
    assert.equal((await request('/api/auth/me', 'GET', token)).status, 401);
    assert.equal((await request('/api/admin/overview', 'GET', token)).status, 403);
  }
  assert.equal((await login('owner', 'wrong-password')).status, 401);
  const seller = await login('seller', 'seller-test-password');
  assert.equal(seller.status, 200);
  assert.equal(seller.body.user.password, undefined);
  assert.equal((await request('/api/auth/me', 'GET', seller.body.token)).body.user.role, 'ctv');
  const before = JSON.stringify({ users: db.users, settings: db.settings });
  for (const [url, method] of [
    ['/api/admin/overview', 'GET'], ['/api/admin/settings', 'PUT'],
    ['/api/admin/ctv', 'POST'], ['/api/admin/ctv/seller', 'PUT'],
    ['/api/admin/ctv/seller', 'DELETE'], ['/api/admin/ctv/seller/balance', 'POST'],
    ['/api/admin/hoannguyen/reconnect', 'POST'], ['/api/admin/password', 'PUT'],
    ['/api/admin/future-route', 'GET'],
  ]) {
    assert.equal((await request(url, method, seller.body.token, { role: 'admin', balance: 999999 })).status, 403, url);
    assert.equal((await request(url, method)).status, 403, url);
  }
  assert.equal(JSON.stringify({ users: db.users, settings: db.settings }), before);
  const admin = await login('owner', 'owner-test-password');
  const overview = await request('/api/admin/overview', 'GET', admin.body.token);
  assert.equal(overview.status, 200);
  assert.equal(overview.headers.get('cache-control'), 'no-store');
  db.users.find(u => u.id === 'owner').isLocked = true;
  assert.equal((await request('/api/admin/overview', 'GET', admin.body.token)).status, 403);
});

test('changing owner password validates credentials and revokes all owner sessions', async t => {
  const { request, login } = await startTestServer(t);
  const first = await login('owner', 'owner-test-password');
  const second = await login('owner', 'owner-test-password');
  const seller = await login('seller', 'seller-test-password');
  const change = body => request('/api/admin/password', 'PUT', first.body.token, body);
  assert.equal((await change({ currentPassword: 'wrong', newPassword: 'new-owner-password' })).status, 400);
  assert.equal((await change({ currentPassword: 'owner-test-password', newPassword: 'short' })).status, 400);
  assert.equal((await change({ currentPassword: 'owner-test-password', newPassword: 'owner-test-password' })).status, 400);
  assert.equal((await change({ currentPassword: 'owner-test-password', newPassword: 'new-owner-password' })).status, 200);
  for (const session of [first, second]) {
    assert.equal((await request('/api/auth/me', 'GET', session.body.token)).status, 401);
  }
  assert.equal((await request('/api/auth/me', 'GET', seller.body.token)).status, 200);
  assert.equal((await login('owner', 'owner-test-password')).status, 401);
  const fresh = await login('owner', 'new-owner-password');
  assert.equal(fresh.status, 200);
  await request('/api/auth/logout', 'POST', fresh.body.token);
  assert.equal((await request('/api/auth/me', 'GET', fresh.body.token)).status, 401);
});

function createClient(fetchImpl = async () => { throw new Error('Unexpected request'); }, token = '') {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      style: {}, innerHTML: '', textContent: '', value: '',
      classList: { remove() {}, toggle() {} },
    });
    return elements.get(id);
  };
  const storage = new Map(token ? [['znplay_token', token]] : []);
  const context = vm.createContext({
    localStorage: { getItem: () => null, removeItem() {} },
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    document: { getElementById: element, querySelectorAll: () => [] },
    URLSearchParams, fetch: fetchImpl, console: { ...console, error() {} }, setTimeout,
  });
  vm.runInContext(toolsSource.replace(/^export /m, '') + '\n' + clientSource.replace(/^import .*;\r?\n/gm, '').replace(/bootstrap\(\);\s*$/, '') + '\nglobalThis.testState = state;', context);
  return { context, state: context.testState, element, storage };
}

test('first visit and invalid session show login without automatic admin login', async () => {
  const first = createClient();
  await first.context.initAuth();
  assert.equal(first.state.user, null);
  assert.equal(first.element('authGateScreen').style.display, 'flex');
  assert.equal(first.element('appShell').style.display, 'none');
  const urls = [];
  const expired = createClient(async url => {
    urls.push(url);
    return { status: 401, ok: false, json: async () => ({ message: 'Expired' }) };
  }, 'old-token');
  await expired.context.initAuth();
  assert.deepEqual(urls, ['/api/auth/me']);
  assert.equal(expired.storage.has('ebongiu_token'), false);
});

test('a temporary connection failure keeps the session for the next page load', async () => {
  const client = createClient(async () => { throw new Error('offline'); }, 'existing-session');
  await client.context.initAuth();
  assert.equal(client.storage.get('ebongiu_token'), 'existing-session');
  assert.equal(client.storage.has('znplay_token'), false);
  assert.equal(client.storage.has('bonglee_token'), false);
  assert.equal(client.state.user, null);
  assert.equal(client.element('appShell').style.display, 'none');
});

test('empty CTV history skips source calls and concurrent admin reads share a partial result', async t => {
  let requests = 0;
  const server = await startTestServer(t, async url => {
    requests++;
    if (url.includes('guestbook-orders')) throw new Error('Temporarily offline');
    return { status: 200, ok: true, json: async () => ({ data: { data: [] } }) };
  });
  const seller = (await server.login('seller', 'seller-test-password')).body.token;
  assert.equal((await server.request('/api/orders', 'GET', seller)).body.partial, false);
  assert.equal(requests, 0);
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const reads = await Promise.all([1, 2].map(() => server.request('/api/orders', 'GET', admin)));
  assert.ok(reads.every(r => r.status === 200 && r.body.partial === true));
  assert.equal(requests, 17);
});

test('CTV navigation cannot render admin pages or preserve prior admin data', () => {
  const { context, state, element } = createClient();
  state.user = { role: 'ctv', balance: 100 };
  context.renderOrderCategoryPageHtml = () => 'CTV order page';
  context.bindOrderCategoryPageEvents = () => {};
  for (const view of ['admin_pricing', 'admin_ctv', 'admin_system']) {
    context.switchView(view);
    assert.equal(state.currentView, 'fruit_coin');
    assert.equal(element('mainViewContainer').innerHTML, 'CTV order page');
  }
  state.catalogData = { secret: true };
  state.adminOverview = { secret: true };
  state.orders = [{ costPrice: 100 }];
  element('appModalBody').innerHTML = 'private information';
  context.clearAuthState();
  assert.equal(state.adminOverview, null);
  assert.equal(state.catalogData, null);
  assert.equal(state.orders.length, 0);
  assert.equal(element('mainViewContainer').innerHTML, '');
  assert.equal(element('appModalBody').innerHTML, '');
});

test('late admin responses cannot restore private data after logout', async () => {
  const pending = [];
  const { context, state } = createClient(() => new Promise(resolve => pending.push(resolve)), 'admin-token');
  state.user = { role: 'admin' };
  const loads = [context.loadCatalog(), context.loadOrders(), context.loadAdminOverview()];
  context.clearAuthState();
  for (const resolve of pending) resolve({ status: 200, ok: true, json: async () => ({ success: true, orders: [{ secret: true }], catalog: { secret: true } }) });
  await Promise.all(loads);
  assert.equal(state.catalogData, null);
  assert.equal(state.adminOverview, null);
  assert.equal(state.orders.length, 0);
});

test('public files contain no embedded credentials or quick-login controls', () => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.doesNotMatch(clientSource + html, /btnQuickSwitchRole|btnGateQuickAdmin|btnGateQuickCtv/);
  assert.doesNotMatch(clientSource, /loginWithCredentials\(\s*['"]/);
  assert.match(html, /id="appShell" style="display:none;"/);
});

function financeSource(onCreate = async () => ({ success: true, data: { id: 501, total_price: 10000, total_cnt: 100 } })) {
  return async (url, options = {}) => {
    const path = new URL(url).pathname;
    let data = { success: true, data: [] };
    if (path === '/api/auth/login') data = { token: 'test-source-token', user: { id: 10 } };
    else if (path === '/api/customers/resolve-by-role-id') data.data = { id: 101, nickname: 'Test customer', suid: 'test-suid', role_id: 'TEST-1234' };
    else if (path === '/api/settings') data.data = { is_send_task: true, is_send_bufftimorder: true, is_send_fruitorder: true, is_send_buffsaoorder: true };
    else if (path === '/api/buff-tim-price-packages') data.data = [{ id: 7, is_active: true, quantity: 100, total_price: 10000 }];
    else if (path === '/api/fruit-coin-price-packages') data.data = [{ id: 8, is_active: true, coin_quantity: 1000, total_price: 10000 }];
    else if (path === '/api/fruit-items') data.data = [{ id: 1, is_active: true, base_price: 130, item: { name: 'Test fruit' }, mutation_prices: [{ mutation_key: 1, unit_price: 1000 }] }];
    else if (path === '/api/order-pricing/preview-fruit') data.data = { total_price: 1300 };
    else if (path === '/api/buff-tim-orders' && options.method === 'POST') data = await onCreate(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => data };
  };
}

async function prepareBuyer(server) {
  const seller = await server.login('seller', 'seller-test-password');
  assert.equal(seller.status, 200);
  const token = seller.body.token;
  const selected = await server.request('/api/customer/resolve-role-id', 'POST', token, { role_id: 'TEST-1234' });
  assert.equal(selected.status, 200);
  return { token, payload: { category: 'buff_tim', customer_id: 101, game_profile_id: null,
    price_package_id: 7, expected_price: 15000, idempotency_key: crypto.randomUUID() } };
}

test('profile-view packages use the selected CTV price at checkout and keep source orders private', async t => {
  const category = 'buff_luot_xem';
  const sourceOrders = '/api/buff-luot-xem-orders';
  const standardSource = financeSource();
  const creates = [];
  let active = true;
  const server = await startTestServer(t, async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    let body;
    if (pathname === '/api/settings') {
      body = { data: { is_send_task: true, is_send_buffluotxemorder: active && searchParams.get('keys').split(',').includes('is_send_buffluotxemorder') } };
    } else if (pathname === '/api/buff-luot-xem-price-packages' && searchParams.get('active') === '1') {
      body = { data: [{ id: 2, quantity: 500, total_price: 9000, is_active: true }] };
    } else if (pathname === sourceOrders && options.method === 'POST') {
      creates.push(JSON.parse(options.body));
      body = { success: true, data: { id: creates.length, total_price: 9000 } };
    } else if (pathname === sourceOrders) {
      const rows = searchParams.get('status_group') === 'completed'
        ? [{ id: 91, total_cnt: 500, status: 'completed', completed_cnt: 500 }]
        : [{ id: 1, total_cnt: 500, status: 'assigned', completed_cnt: 10 }];
      body = { data: { data: rows, total: 1, last_page: 1 }, summary: { total_orders: 2 } };
    } else {
      return standardSource(url, options);
    }
    return { ok: true, status: 200, json: async () => body };
  });
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const { token, payload } = await prepareBuyer(server);
  const catalog = async auth => (await server.request('/api/catalog?scope=' + category, 'GET', auth)).body;
  const initial = await catalog(token);
  assert.equal(initial.systemStatus[category], true);
  assert.equal(initial.catalog[category][0].total_price, 14000);
  assert.equal(initial.catalog[category][0]._admin, undefined);
  const adminPackages = (await server.request('/api/catalog?paged=1&pricingTab=packages&pkgCat=' + category, 'GET', admin)).body;
  assert.equal(adminPackages.packageCounts[category], 1);
  assert.equal(adminPackages.catalog.pricing_packages[0].pkg._admin.cost_effective, 9000);
  const settings = { categoryMarkupModes: { [category]: 'percent' }, categoryMarkupPercents: { [category]: 20 } };
  assert.equal((await server.request('/api/admin/settings', 'PUT', admin, settings)).status, 200);
  assert.equal((await catalog(token)).catalog[category][0].total_price, 10800);
  const override = { packagePriceOverrides: { 'buff_luot_xem:2': 12500 } };
  assert.equal((await server.request('/api/admin/ctv/seller/pricing', 'PUT', admin, override)).status, 200);
  assert.equal((await catalog(token)).catalog[category][0].total_price, 12500);
  const order = { ...payload, category, price_package_id: 2, expected_price: 12500 };
  const place = (auth, change) => server.request('/api/orders/place', 'POST', auth, { ...order, ...change });
  assert.equal((await place(token, { expected_price: 14000 })).body.code, 'PRICE_CHANGED');
  active = false;
  assert.equal((await place(token)).status, 400);
  active = true;
  const placed = (await place(token)).body;
  assert.equal(placed.success, true);
  assert.equal(placed.order.totalCnt, 500);
  assert.equal(placed.userBalance, 37500);
  assert.equal((await place(token)).body.order.id, placed.order.id);
  assert.deepEqual(creates, [{
    customer_id: 101,
    price_package_id: 2,
    is_active: true,
    expect_sale: false,
    expect_package_sale_id: null,
    confirm_duplicate_customer: false,
  }]);
  const list = '/api/orders?paged=1&category=' + category;
  const sellerOrders = (await server.request(list, 'GET', token)).body;
  assert.equal(sellerOrders.orders.length, 1);
  assert.equal(sellerOrders.orders[0].completedCnt, 10);
  assert.equal(sellerOrders.remoteSummaries, undefined);
  const adminOrders = (await server.request(list, 'GET', admin)).body;
  assert.equal(adminOrders.orders.length, 2);
  assert.equal(adminOrders.remoteSummaries[category].total_orders, 2);
  assert.match(adminOrders.orders.find(o => o.remoteOrderId === 91).summary, /500 lượt xem hồ sơ/);
  const adminOrder = await place(admin, { expected_price: 10800, idempotency_key: crypto.randomUUID() });
  assert.equal(adminOrder.body.order.costPrice, 9000);
  assert.equal(adminOrder.body.order.markupAmount, 1800);
});

test('admin and CTV can open the profile-view order form and see their quoted package price', async () => {
  const category = 'buff_luot_xem';
  for (const [role, price] of [['admin', 14000], ['ctv', 12500]]) {
    const { context, state, element } = createClient();
    state.user = { role, balance: 50000 };
    state.catalogData = {
      systemStatus: { [category]: true },
      catalog: { [category]: [{ id: 2, quantity: 500, total_price: price }] },
    };
    context.loadCatalog = async () => true;
    Object.assign(element('appModalBody'), { querySelectorAll: () => [], querySelector: () => null });
    const page = context.renderOrderCategoryPageHtml(category);
    assert.match(page, /Đơn tăng lượt xem hồ sơ/);
    assert.match(page, /id="btnViewCategoryPrices"/);
    assert.match(page, /id="btnOpenAddOrderModal"/);
    await context.openCreateOrderModal(category);
    assert.equal(state.modalOrder.price_package_id, 2);
    assert.equal(state.modalOrder.quotedPrice, price);
    assert.match(element('appModalBody').innerHTML, /500 lượt xem/);
  }
});

test('buff-fan packages use the selected CTV price at checkout and keep source orders private', async t => {
  const category = 'buff_fan';
  const sourceOrders = '/api/buff-fan-orders';
  const standardSource = financeSource();
  const creates = [];
  let active = true;
  const server = await startTestServer(t, async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    let body;
    if (pathname === '/api/settings') {
      body = { data: { is_send_task: true, is_send_bufffanorder: active && searchParams.get('keys').split(',').includes('is_send_bufffanorder') } };
    } else if (pathname === '/api/buff-fan-price-packages' && searchParams.get('active') === '1') {
      body = { data: [{ id: 1, quantity: 1000, total_price: 30000, is_active: true }] };
    } else if (pathname === sourceOrders && options.method === 'POST') {
      creates.push(JSON.parse(options.body));
      body = { success: true, data: { id: creates.length, total_price: 30000 } };
    } else if (pathname === sourceOrders) {
      const rows = searchParams.get('status_group') === 'completed'
        ? [{ id: 81, total_cnt: 1000, status: 'completed', completed_cnt: 1000 }]
        : [{ id: 1, total_cnt: 1000, status: 'assigned', completed_cnt: 234 }];
      body = { data: { data: rows, total: 1, last_page: 1 }, summary: { total_orders: 2 } };
    } else {
      return standardSource(url, options);
    }
    return { ok: true, status: 200, json: async () => body };
  });
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const { token, payload } = await prepareBuyer(server);
  const catalog = async auth => (await server.request('/api/catalog?scope=' + category, 'GET', auth)).body;
  const initial = await catalog(token);
  assert.equal(initial.systemStatus[category], true);
  assert.equal(initial.catalog[category][0].total_price, 35000);
  assert.equal(initial.catalog[category][0]._admin, undefined);
  const adminPackages = (await server.request('/api/catalog?paged=1&pricingTab=packages&pkgCat=' + category, 'GET', admin)).body;
  assert.equal(adminPackages.packageCounts[category], 1);
  assert.equal(adminPackages.catalog.pricing_packages[0].pkg._admin.cost_effective, 30000);
  const settings = { categoryMarkupModes: { [category]: 'percent' }, categoryMarkupPercents: { [category]: 10 } };
  assert.equal((await server.request('/api/admin/settings', 'PUT', admin, settings)).status, 200);
  assert.equal((await catalog(token)).catalog[category][0].total_price, 33000);
  const override = { packagePriceOverrides: { 'buff_fan:1': 32000 } };
  assert.equal((await server.request('/api/admin/ctv/seller/pricing', 'PUT', admin, override)).status, 200);
  assert.equal((await catalog(token)).catalog[category][0].total_price, 32000);
  const order = { ...payload, category, price_package_id: 1, expected_price: 32000 };
  const place = (auth, change) => server.request('/api/orders/place', 'POST', auth, { ...order, ...change });
  assert.equal((await place(token, { expected_price: 35000 })).body.code, 'PRICE_CHANGED');
  active = false;
  assert.equal((await place(token)).status, 400);
  active = true;
  const placed = (await place(token)).body;
  assert.equal(placed.success, true);
  assert.equal(placed.order.totalCnt, 1000);
  assert.equal(placed.userBalance, 18000);
  assert.equal((await place(token)).body.order.id, placed.order.id);
  assert.deepEqual(creates, [{ customer_id: 101, price_package_id: 1, is_active: true, confirm_duplicate_customer: false }]);
  const list = '/api/orders?paged=1&category=' + category;
  const sellerOrders = (await server.request(list, 'GET', token)).body;
  assert.equal(sellerOrders.orders.length, 1);
  assert.equal(sellerOrders.orders[0].completedCnt, 234);
  assert.equal(sellerOrders.remoteSummaries, undefined);
  const adminOrders = (await server.request(list, 'GET', admin)).body;
  assert.equal(adminOrders.orders.length, 2);
  assert.equal(adminOrders.remoteSummaries[category].total_orders, 2);
  assert.match(adminOrders.orders.find(o => o.remoteOrderId === 81).summary, /1\.000 Fan/);
  const adminOrder = await place(admin, { expected_price: 33000, idempotency_key: crypto.randomUUID() });
  assert.equal(adminOrder.body.order.costPrice, 30000);
  assert.equal(adminOrder.body.order.markupAmount, 3000);
});

test('admin and CTV can open the buff-fan order form and see their quoted package price', async () => {
  const category = 'buff_fan';
  for (const [role, price] of [['admin', 35000], ['ctv', 32000]]) {
    const { context, state, element } = createClient();
    state.user = { role, balance: 50000 };
    state.catalogData = {
      systemStatus: { [category]: true },
      catalog: { [category]: [{ id: 1, quantity: 1000, total_price: price }] },
    };
    context.loadCatalog = async () => true;
    Object.assign(element('appModalBody'), { querySelectorAll: () => [], querySelector: () => null });
    const page = context.renderOrderCategoryPageHtml(category);
    assert.match(page, /Đơn tăng fan/);
    assert.match(page, /Tiến độ Fan/);
    assert.match(page, /id="btnViewCategoryPrices"/);
    assert.match(page, /id="btnOpenAddOrderModal"/);
    await context.openCreateOrderModal(category);
    assert.equal(state.modalOrder.price_package_id, 1);
    assert.equal(state.modalOrder.quotedPrice, price);
    assert.match(element('appModalBody').innerHTML, /1\.000 Fan/);
  }
});

test('simultaneous purchases reserve funds before source calls and cannot overdraw the wallet', async t => {
  let creates = 0;
  const server = await startTestServer(t, financeSource(async () => {
    creates += 1;
    const id = creates;
    await new Promise(resolve => setTimeout(resolve, 30));
    return { success: true, data: { id, total_price: 10000 } };
  }));
  const { token, payload } = await prepareBuyer(server);
  const responses = await Promise.all(Array.from({ length: 4 }, () => server.request('/api/orders/place', 'POST', token, { ...payload, idempotency_key: crypto.randomUUID() })));
  assert.equal(responses.filter(r => r.body.success).length, 3);
  assert.equal(creates, 3);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 5000);
  assert.equal(server.db.transactions.filter(tx => tx.type === 'order_debit').length, 3);
  assert.equal(server.db.localOrders.length, 3);
  for (const response of responses.filter(r => r.body.success)) {
    assert.equal(response.body.order.costPrice, undefined);
    assert.equal(response.body.order.markupAmount, undefined);
    assert.equal(response.body.order.apiOrderPath, undefined);
  }
});

test('replaying a purchase returns the same order without another debit or source request', async t => {
  let creates = 0;
  const server = await startTestServer(t, financeSource(async () => {
    creates += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { success: true, data: { id: 501, total_price: 10000 } };
  }));
  const { token, payload } = await prepareBuyer(server);
  await Promise.all([server.request('/api/orders/place', 'POST', token, payload), server.request('/api/orders/place', 'POST', token, payload)]);
  const replay = await server.request('/api/orders/place', 'POST', token, payload);
  assert.equal(replay.body.success, true);
  assert.equal(creates, 1);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 35000);
  const changed = await server.request('/api/orders/place', 'POST', token, { ...payload, price_package_id: 99 });
  assert.equal(changed.status, 409);
  assert.equal(creates, 1);
});

test('wrong price, insufficient funds, bad customer and invalid fruit inputs never reach billable API', async t => {
  let creates = 0;
  const server = await startTestServer(t, financeSource(async () => { creates += 1; return { success: true }; }));
  const { token, payload } = await prepareBuyer(server);
  for (const patch of [
    { customer_id: 999 }, { game_profile_id: 999 }, { expected_price: 1 },
    { category: 'constructor' }, { category: 'fruit_by_fruit', fruit_item_id: 1, total_cnt: -2, mutation_list: [] },
    { category: 'fruit_by_fruit', fruit_item_id: 1, total_cnt: 1501, mutation_list: [] },
    { category: 'fruit_by_fruit', fruit_item_id: 1, total_cnt: 10, mutation_list: [1, 1] },
    { category: 'fruit_by_fruit', fruit_item_id: 1, total_cnt: 10, mutation_list: [999] },
  ]) {
    const response = await server.request('/api/orders/place', 'POST', token, { ...payload, ...patch, idempotency_key: crypto.randomUUID() });
    assert.equal(response.body.success, false);
  }
  server.db.users.find(u => u.id === 'seller').balance = 14000;
  assert.equal((await server.request('/api/orders/place', 'POST', token, payload)).body.code, 'INSUFFICIENT_BALANCE');
  assert.equal(creates, 0);
  assert.equal(server.db.orderIntents.length, 0);
});

test('unknown source outcome holds funds and blocks retries until admin reconciliation', async t => {
  let creates = 0;
  const server = await startTestServer(t, financeSource(async () => {
    creates += 1;
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
  }));
  const { token, payload } = await prepareBuyer(server);
  const response = await server.request('/api/orders/place', 'POST', token, payload);
  assert.equal(response.body.code, 'ORDER_REVIEW_REQUIRED');
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 35000);
  assert.equal(server.db.orderIntents[0].status, 'uncertain');
  await server.request('/api/orders/place', 'POST', token, { ...payload, idempotency_key: crypto.randomUUID() });
  assert.equal(creates, 1);
  const admin = await server.login('owner', 'owner-test-password');
  const path = `/api/admin/intents/${server.db.orderIntents[0].id}/reconcile`;
  const body = { resolution: 'not_created', confirmed: true, note: 'Checked source: no order was created.' };
  assert.equal((await server.request(path, 'POST', token, body)).status, 403);
  assert.equal((await server.request(path, 'POST', admin.body.token, body)).status, 200);
  assert.equal((await server.request(path, 'POST', admin.body.token, body)).status, 409);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 50000);
  assert.equal(server.db.transactions.filter(tx => tx.type === 'order_release').length, 1);
});

test('definitive source rejection and duplicate confirmation release exactly the reserved amount', async t => {
  for (const duplicate of [false, true]) {
    const upstream = financeSource(async () => duplicate
      ? { needs_confirmation: true, code: 'duplicate_customer', data: { existing_orders: [{ private_cost: 999 }], customer: { private_data: true } } }
      : { success: false, message: 'Source rejected the order' });
    const server = await startTestServer(t, upstream);
    const { token, payload } = await prepareBuyer(server);
    const response = await server.request('/api/orders/place', 'POST', token, payload);
    assert.equal(response.body.success, false);
    assert.equal(response.body.existing_orders, undefined);
    assert.equal(response.body.customer, undefined);
    assert.equal(server.db.users.find(u => u.id === 'seller').balance, 50000);
    assert.equal(server.db.transactions.filter(tx => tx.type === 'order_release').length, 1);
  }
});

test('disk failure prevents source dispatch and disables health and subsequent money operations', async t => {
  let creates = 0;
  const server = await startTestServer(t, financeSource(async () => { creates += 1; return { success: true }; }));
  const { token, payload } = await prepareBuyer(server);
  server.setWriteFailure(true);
  const response = await server.request('/api/orders/place', 'POST', token, payload);
  assert.equal(response.status, 503);
  assert.equal((await server.request('/api/health')).status, 503);
  assert.equal((await server.request('/api/orders/place', 'POST', token, payload)).status, 503);
  assert.equal(creates, 0);
});

test('order IDs are scoped by category; CTV cannot delete while Admin delete auto-refunds uncompleted portion and removes order', async t => {
  let deletes = 0;
  let failNextDelete = false;
  const source = financeSource();
  const server = await startTestServer(t, async (url, options) => {
    if (options.method === 'DELETE') {
      if (failNextDelete) return { ok: false, status: 400, json: async () => ({ success: false, message: 'Cannot delete' }) };
      deletes += 1;
    }
    return source(url, options);
  }, { seed: data => {
    data.localOrders.push(
      { id: 'my-order', category: 'buff_tim', remoteOrderId: 42, sellPrice: 15000, costPrice: 10000, totalCnt: 100, completedCnt: 0, status: 'pending', placedBy: { id: 'seller', role: 'ctv', name: 'Seller' }, customer: {} },
      { id: 'partial-order', category: 'buff_tim', remoteOrderId: 43, sellPrice: 15000, costPrice: 10000, totalCnt: 100, completedCnt: 40, status: 'assigned', placedBy: { id: 'seller', role: 'ctv', name: 'Seller' }, customer: {} },
      { id: 'done-order', category: 'buff_tim', remoteOrderId: 44, sellPrice: 15000, costPrice: 10000, totalCnt: 100, completedCnt: 100, status: 'completed', placedBy: { id: 'seller', role: 'ctv', name: 'Seller' }, customer: {} },
      { id: 'foreign-order', category: 'buff_sao', remoteOrderId: 42, status: 'pending', placedBy: { id: 'other', role: 'ctv' }, customer: {} }
    );
  } });
  const seller = await server.login('seller', 'seller-test-password');
  assert.equal((await server.request('/api/orders/buff_sao/42', 'DELETE', seller.body.token)).status, 403);
  assert.equal((await server.request('/api/orders/buff_sao/42/toggle-active', 'PUT', seller.body.token)).status, 403);
  assert.equal((await server.request('/api/orders/buff_tim/42', 'DELETE', seller.body.token)).status, 403);
  assert.equal(deletes, 0);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 50000);

  const admin = await server.login('owner', 'owner-test-password');
  // Upstream failure must NOT refund or remove order
  failNextDelete = true;
  assert.equal((await server.request('/api/orders/buff_tim/42', 'DELETE', admin.body.token)).status, 400);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 50000);
  assert.equal(server.db.localOrders.length, 4);

  // Admin deletes unstarted CTV order -> refunds 100% (15.000đ) and deletes order from localOrders
  failNextDelete = false;
  const delUnstarted = await server.request('/api/orders/buff_tim/42', 'DELETE', admin.body.token);
  assert.equal(delUnstarted.status, 200);
  assert.equal(delUnstarted.body.refundedAmount, 15000);
  assert.equal(deletes, 1);
  assert.equal(server.db.localOrders.some(o => o.id === 'my-order'), false);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 65000);

  // Admin deletes partially completed CTV order (40/100 done) -> refunds remaining 60% (9.000đ) and removes order
  const delPartial = await server.request('/api/orders/buff_tim/43', 'DELETE', admin.body.token);
  assert.equal(delPartial.status, 200);
  assert.equal(delPartial.body.refundedAmount, 9000);
  assert.equal(server.db.localOrders.some(o => o.id === 'partial-order'), false);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 74000);

  // Admin deletes completed CTV order -> 0đ refund, removes order cleanly
  const delDone = await server.request('/api/orders/buff_tim/44', 'DELETE', admin.body.token);
  assert.equal(delDone.status, 200);
  assert.equal(delDone.body.refundedAmount, 0);
  assert.equal(server.db.localOrders.some(o => o.id === 'done-order'), false);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 74000);
  assert.equal(server.db.localOrders.length, 1);
});

test('manual partial refund uses cumulative source credit and cannot over-refund or repeat', async t => {
  const server = await startTestServer(t, financeSource(), { seed: data => {
    data.localOrders.push({ id: 'refund-order', category: 'buff_tim', remoteOrderId: 42, sellPrice: 15000, costPrice: 10000, status: 'cancelled', placedBy: { id: 'seller', role: 'ctv' } });
  } });
  const admin = await server.login('owner', 'owner-test-password');
  const payload = { confirmed: true, note: 'Verified cumulative source refund of 4000.', sourceRefund: 4000, amount: 7000, idempotency_key: crypto.randomUUID() };
  const path = '/api/admin/orders/refund-order/refund';
  assert.equal((await server.request(path, 'POST', admin.body.token, payload)).status, 400);
  payload.amount = 6000;
  assert.equal((await server.request(path, 'POST', admin.body.token, payload)).status, 200);
  assert.equal((await server.request(path, 'POST', admin.body.token, payload)).status, 409);
  assert.equal((await server.request(path, 'POST', admin.body.token, { ...payload, idempotency_key: crypto.randomUUID() })).status, 400);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 56000);
});

test('wallet adjustments are bounded, idempotent and protected by admin authorization', async t => {
  const server = await startTestServer(t);
  const admin = await server.login('owner', 'owner-test-password');
  const payload = { amount: 1000, note: 'Test topup', idempotency_key: crypto.randomUUID() };
  const path = '/api/admin/ctv/seller/balance';
  assert.equal((await server.request(path, 'POST', admin.body.token, payload)).status, 200);
  assert.equal((await server.request(path, 'POST', admin.body.token, payload)).status, 409);
  for (const amount of [-100000, 1.5, 1e15, '1000', null]) {
    assert.equal((await server.request(path, 'POST', admin.body.token, { ...payload, amount, idempotency_key: crypto.randomUUID() })).status, 400);
  }
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 51000);
});

test('price tables reject nonfinite and polluted keys, and never sell a package below source cost', async t => {
  const server = await startTestServer(t, financeSource());
  const admin = await server.login('owner', 'owner-test-password');
  for (const body of [{ defaultMarkup: -1 }, { defaultMarkup: 'NaN' }, { fruitUnitPrices: [] }, { categoryMarkups: { constructor: 100 } }, { fruitMutationPrices: { '1:99': 100 } }]) {
    assert.equal((await server.request('/api/admin/settings', 'PUT', admin.body.token, body)).status, 400);
  }
  assert.equal((await server.request('/api/admin/settings', 'PUT', admin.body.token, { packagePriceOverrides: { 'buff_tim:7': 1 } })).status, 200);
  const seller = await server.login('seller', 'seller-test-password');
  const catalog = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(catalog.body.catalog.buff_tim[0].total_price, 10000);
  assert.equal(catalog.body.catalog.buff_tim[0]._admin, undefined);
});

test('locking or resetting a CTV password revokes sessions, including after the account is unlocked', async t => {
  const server = await startTestServer(t);
  const seller = await server.login('seller', 'seller-test-password');
  const admin = await server.login('owner', 'owner-test-password');
  const path = '/api/admin/ctv/seller';
  await server.request(path, 'PUT', admin.body.token, { isLocked: true });
  await server.request(path, 'PUT', admin.body.token, { isLocked: false });
  assert.equal((await server.request('/api/auth/me', 'GET', seller.body.token)).status, 401);
  const fresh = await server.login('seller', 'seller-test-password');
  await server.request(path, 'PUT', admin.body.token, { password: 'new-ctv-test-password' });
  assert.equal((await server.request('/api/auth/me', 'GET', fresh.body.token)).status, 401);
  assert.equal((await server.login('seller', 'seller-test-password')).status, 401);
  assert.equal((await server.login('seller', 'new-ctv-test-password')).status, 200);
});

test('CTV cannot enumerate saved source customers, read stock internals, monitor logs or other orders', async t => {
  const server = await startTestServer(t, financeSource(), { seed: data => {
    data.localOrders.push({ id: 'foreign', category: 'buff_tim', remoteOrderId: 10, placedBy: { id: 'someone-else' }, customer: {}, sellPrice: 99999 });
  } });
  const seller = await server.login('seller', 'seller-test-password');
  for (const path of ['/api/customer/saved', '/api/customer/saved/101', '/api/catalog/fruit-stock/1', '/api/admin/monitor']) {
    assert.equal((await server.request(path, 'GET', seller.body.token)).status, 403);
  }
  assert.equal((await server.request('/api/orders', 'GET', seller.body.token)).body.orders.length, 0);
  assert.equal((await server.request('/api/settlements', 'GET', seller.body.token)).body.orders.length, 0);
});

test('identity extraction tool renders active lookup form and protects backend endpoints with auth', async t => {
  const { context } = createClient();
  const rendered = vm.runInContext('renderIdentityToolsHtml()', context);
  assert.match(rendered, /Trích xuất ID Game \/ Tên nhân vật/);
  assert.match(rendered, /id="identityLookupForm"/);
  const server = await startTestServer(t);
  const unauthLookup = await server.request('/api/tools/identity/lookup', 'POST', '', { mode: 'name', query: 'unused' });
  assert.equal(unauthLookup.status, 401);
  const unauthClients = await server.request('/api/tools/game-clients', 'GET');
  assert.equal(unauthClients.status, 401);
});

test('Render Free permits CTV credit, positive initial balances and purchases without a persistent disk', async t => {
  let creates = 0;
  const server = await startTestServer(t, financeSource(async () => { creates += 1; return { success: true, data: { id: 501, total_price: 10000 } }; }), { env: { RENDER: 'true' } });
  const { token, payload } = await prepareBuyer(server);
  const admin = await server.login('owner', 'owner-test-password');
  const credit = { amount: 1000, idempotency_key: crypto.randomUUID() };
  assert.equal((await server.request('/api/admin/ctv/seller/balance', 'POST', admin.body.token, credit)).status, 200);
  assert.equal((await server.request('/api/admin/ctv/seller/balance', 'POST', admin.body.token, credit)).status, 409);
  const created = await server.request('/api/admin/ctv', 'POST', admin.body.token, { name: 'Free test CTV', username: 'trial', password: 'private-test-ctv-password', balance: 5000 });
  assert.equal(created.status, 200);
  assert.equal(created.body.ctv.balance, 5000);
  assert.equal((await server.request('/api/orders/place', 'POST', token, payload)).status, 200);
  assert.equal(server.db.users.find(user => user.id === 'seller').balance, 36000);
  assert.equal((await server.request('/api/admin/monitor', 'GET', admin.body.token)).body.storageHealthy, true);
  assert.equal(creates, 1);
});

test('monitor records sensitive operations without passwords or tokens, and sessions expire', async t => {
  const server = await startTestServer(t);
  const admin = await server.login('owner', 'owner-test-password');
  const seller = await server.login('seller', 'seller-test-password');
  await server.request('/api/admin/overview', 'GET', seller.body.token);
  await server.request('/api/admin/ctv/seller', 'PUT', admin.body.token, { password: 'private-replacement-password' });
  const monitor = await server.request('/api/admin/monitor', 'GET', admin.body.token);
  assert.ok(monitor.body.events.length >= 3);
  assert.ok(monitor.body.events.some(event => event.details.passwordReset === true));
  assert.doesNotMatch(JSON.stringify(monitor.body.events), /private-replacement-password|owner-test-password|test-upstream-token/);
  server.db.sessions[admin.body.token].createdAt = Date.now() - 13 * 60 * 60 * 1000;
  assert.equal((await server.request('/api/auth/me', 'GET', admin.body.token)).status, 401);
});

test('new tools sidebar, source script policy and monitoring HTML reject injected markup', async t => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /CÔNG CỤ/);
  assert.match(html, /data-view="identity_tools"/);
  assert.doesNotMatch(html, /data-view="customers"/);
  const { context, state } = createClient();
  state.adminMonitor = { storageHealthy: true, financialReady: true, ctvs: [{ name: '<img src=x onerror=alert(1)>', username: '<script>', balance: 0 }], events: [] };
  const rendered = vm.runInContext('renderAdminMonitorHtml()', context);
  assert.doesNotMatch(rendered, /<img|<script/);
  assert.match(rendered, /&lt;img/);
  const server = await startTestServer(t);
  const response = await server.request('/api/health');
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
});

test('same request arriving while catalog is slow is accepted only once', async t => {
  let creates = 0;
  const base = financeSource(async () => {
    creates += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { success: true, data: { id: 501, total_price: 10000 } };
  });
  const server = await startTestServer(t, async (url, options) => {
    if (options.method === 'GET') await new Promise(resolve => setTimeout(resolve, 25));
    return base(url, options);
  });
  const { token, payload } = await prepareBuyer(server);
  await Promise.all([server.request('/api/orders/place', 'POST', token, payload), server.request('/api/orders/place', 'POST', token, payload)]);
  assert.equal(creates, 1);
  assert.equal(server.db.orderIntents.length, 1);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 35000);
});

test('a restart preserves an in-flight hold as uncertain; admin can link a confirmed source order without resending', async t => {
  let creates = 0;
  const intent = { id: 'interrupted-intent', requestKey: crypto.randomUUID(), payloadHash: 'test', userId: 'seller', userName: 'Seller',
    status: 'processing', category: 'buff_tim', customerId: 101, customer: { customerId: 101, nickname: 'Test' }, summary: 'Test Tim', heldAmount: 15000, sellPrice: 15000, expectedCost: 10000, createdAt: new Date().toISOString() };
  const server = await startTestServer(t, financeSource(async () => { creates += 1; return { success: true }; }), { seed: data => {
    data.users.find(u => u.id === 'seller').balance = 35000;
    data.orderIntents = [intent];
    data.transactions.push({ id: intent.id, userId: 'seller', type: 'order_hold', amount: -15000 });
  } });
  assert.equal(server.db.orderIntents[0].status, 'uncertain');
  const admin = await server.login('owner', 'owner-test-password');
  const result = await server.request('/api/admin/intents/interrupted-intent/reconcile', 'POST', admin.body.token,
    { resolution: 'created', confirmed: true, remoteOrderId: 777, actualCost: 10000, note: 'Source order 777 was verified before linking.' });
  assert.equal(result.status, 200);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 35000);
  assert.equal(server.db.localOrders[0].remoteOrderId, 777);
  assert.equal(server.db.transactions[0].type, 'order_debit');
  assert.equal(creates, 0);
});

test('unexpected source cost creates a review alert and blocks further purchases until explicit admin acknowledgment', async t => {
  let creates = 0;
  const server = await startTestServer(t, financeSource(async () => {
    creates += 1; return { success: true, data: { id: 500 + creates, total_price: 11000 } };
  }));
  const { token, payload } = await prepareBuyer(server);
  const placed = await server.request('/api/orders/place', 'POST', token, payload);
  assert.equal(placed.body.order.requiresReview, true);
  assert.equal(placed.body.order.costPrice, undefined);
  assert.equal(server.db.localOrders[0].costPrice, 11000);
  const blocked = await server.request('/api/orders/place', 'POST', token, { ...payload, idempotency_key: crypto.randomUUID() });
  assert.equal(blocked.body.code, 'ORDER_REVIEW_REQUIRED');
  assert.equal(creates, 1);
  const admin = await server.login('owner', 'owner-test-password');
  const id = server.db.orderIntents[0].id;
  const acknowledged = await server.request(`/api/admin/intents/${id}/acknowledge`, 'POST', admin.body.token,
    { confirmed: true, note: 'Verified changed source cost, no extra CTV debit.' });
  assert.equal(acknowledged.status, 200);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 35000);
});

test('foreign category with the same numeric ID cannot overwrite local customer or completion status', async t => {
  const base = financeSource();
  const server = await startTestServer(t, async (url, options) => {
    if (new URL(url).pathname === '/api/buff-sao-orders') return { ok: true, status: 200, json: async () => ({ data: { data: [{ id: 42, status: 'completed', completed_cnt: 999, customer: { nickname: 'Foreign customer' } }] } }) };
    return base(url, options);
  }, { seed: data => data.localOrders.push({ id: 'owned-tim', category: 'buff_tim', remoteOrderId: 42, status: 'pending', completedCnt: 0, placedBy: { id: 'seller' }, customer: { nickname: 'Own customer' }, sellPrice: 15000 }) });
  const seller = await server.login('seller', 'seller-test-password');
  const response = await server.request('/api/orders', 'GET', seller.body.token);
  assert.equal(response.body.orders[0].customer.nickname, 'Own customer');
  assert.equal(response.body.orders[0].status, 'pending');
  assert.equal(response.body.orders[0].completedCnt, 0);
});

test('settlements expose only CTV-visible order fields, excluding source refund and internal costs', async t => {
  const server = await startTestServer(t, financeSource(), { seed: data => data.localOrders.push({ id: 'mine', placedBy: { id: 'seller' }, customer: {}, sellPrice: 15000, costPrice: 10000, markupAmount: 5000, sourceRefunded: 4000, apiOrderPath: '/private/source', intentId: 'internal' }) });
  const seller = await server.login('seller', 'seller-test-password');
  const response = await server.request('/api/settlements', 'GET', seller.body.token);
  for (const field of ['costPrice', 'markupAmount', 'sourceRefunded', 'apiOrderPath', 'intentId']) assert.equal(response.body.orders[0][field], undefined);
});

test('ping responds immediately, catalog supports compression and invalidates cache on price changes', async t => {
  const server = await startTestServer(t, financeSource());
  const ping = await server.request('/api/ping');
  assert.equal(ping.status, 200);
  assert.equal(ping.body.ok, true);
  const headPing = await fetch(`${server.base}/api/ping`, { method: 'HEAD' });
  assert.equal(headPing.status, 200);

  const admin = await server.login('owner', 'owner-test-password');
  const cat1 = await server.request('/api/catalog', 'GET', admin.body.token);
  assert.equal(cat1.status, 200);
  assert.equal(cat1.body.catalog.buff_tim[0].total_price, 15000);

  await server.request('/api/admin/settings', 'PUT', admin.body.token, { packagePriceOverrides: { 'buff_tim:7': 19000 } });
  const cat2 = await server.request('/api/catalog', 'GET', admin.body.token);
  assert.equal(cat2.status, 200);
  assert.equal(cat2.body.catalog.buff_tim[0].total_price, 19000);
});

test('admin backup export excludes upstream secrets and backup import restores CTVs safely', async t => {
  const server = await startTestServer(t);
  const admin = await server.login('owner', 'owner-test-password');
  const seller = await server.login('seller', 'seller-test-password');

  assert.equal((await server.request('/api/admin/backup/export', 'GET', seller.body.token)).status, 403);
  assert.equal((await server.request('/api/admin/backup/import', 'POST', seller.body.token, { backup: {} })).status, 403);

  const exported = await server.request('/api/admin/backup/export', 'GET', admin.body.token);
  assert.equal(exported.status, 200);
  assert.equal(exported.body.backup.settings.hoanNguyen.password, '');
  assert.equal(exported.body.backup.settings.hoanNguyen.token, '');
  assert.equal(exported.body.backup.users.length, 2);

  // Reject malformed backup (empty users, missing record ID, duplicate ID, duplicate username) without corrupting live DB or storageHealthy
  assert.equal((await server.request('/api/admin/backup/import', 'POST', admin.body.token, { backup: { users: [] } })).status, 400);
  const badMissingId = structuredClone(exported.body.backup);
  badMissingId.localOrders = [{ remoteOrderId: 99, category: 'buff_tim' }];
  assert.equal((await server.request('/api/admin/backup/import', 'POST', admin.body.token, { backup: badMissingId })).status, 400);
  const badDupId = structuredClone(exported.body.backup);
  badDupId.transactions = [{ id: 'dup-1', amount: 1000 }, { id: 'dup-1', amount: 2000 }];
  assert.equal((await server.request('/api/admin/backup/import', 'POST', admin.body.token, { backup: badDupId })).status, 400);
  const badDupUser = structuredClone(exported.body.backup);
  badDupUser.users.push({ id: 'ctv_dup', username: 'SELLER', password: 'dup-ctv-password-123', name: 'Dup', role: 'ctv', balance: 0 });
  assert.equal((await server.request('/api/admin/backup/import', 'POST', admin.body.token, { backup: badDupUser })).status, 400);
  assert.equal((await server.request('/api/health')).status, 200);
  assert.equal(server.db.users.length, 2);

  // Modify backup (add a CTV and legacy brandName 'ZNPLAY') and restore while preserving upstream credentials
  const modified = structuredClone(exported.body.backup);
  modified.settings.brandName = 'ZNPLAY';
  modified.users.push({ id: 'ctv_restored', username: 'restored01', email: 'restored01@ebongiu.vn', password: 'restored-ctv-password-123', name: 'Restored CTV', phone: '', role: 'ctv', balance: 75000, isLocked: false, createdAt: new Date().toISOString() });
  const imported = await server.request('/api/admin/backup/import', 'POST', admin.body.token, { backup: modified });
  assert.equal(imported.status, 200);
  assert.equal(server.db.settings.brandName, 'ebongiu');
  assert.equal(server.db.users.find(u => u.username === 'restored01')?.balance, 75000);
  assert.equal(server.db.settings.hoanNguyen.password, 'source-test-password');
  assert.equal(server.db.settings.hoanNguyen.token, 'test-upstream-token');
  assert.equal((await server.login('restored01', 'restored-ctv-password-123')).status, 200);
});

test('weather_buff status follows is_send_task when source has no separate weather toggle, and exhausted sales fall back to regular price', async t => {
  const base = financeSource();
  const server = await startTestServer(t, async (url, options) => {
    const p = new URL(url).pathname;
    if (p === '/api/settings') {
      return { ok: true, status: 200, json: async () => ({ data: { is_send_task: true, is_send_fruitorder: true, is_send_farmgiftorder: false, is_send_bufftimorder: true } }) };
    }
    if (p === '/api/buff-tim-price-packages') {
      return {
        ok: true, status: 200,
        json: async () => ({
          data: [
            { id: 7, is_active: true, quantity: 1000, total_price: 10000, original_price: 10000, effective_price: 6000, is_on_sale: true, sale: { id: 1, sale_price: 6000, slots_total: 10, slots_used: 10, slots_remaining: 0, status: 'active' } },
            { id: 8, is_active: true, quantity: 5000, total_price: 30000, original_price: 30000, effective_price: 20000, is_on_sale: true, sale: { id: 2, sale_price: 20000, slots_total: 10, slots_used: 3, slots_remaining: 7, status: 'active' } },
          ],
        }),
      };
    }
    return base(url, options);
  });
  const seller = await server.login('seller', 'seller-test-password');
  const cat = await server.request('/api/catalog?refresh=1', 'GET', seller.body.token);
  assert.equal(cat.status, 200);
  assert.equal(cat.body.systemStatus.weather_buff, true);
  assert.equal(cat.body.systemStatus.farm_gift, false);
  assert.equal(cat.body.systemStatus.fruit_coin, true);
  // Package 7 has 0 remaining sale slots -> must use regular price (10000 + 5000 = 15000), not sale price
  assert.equal(cat.body.catalog.buff_tim[0].is_on_sale, false);
  assert.equal(cat.body.catalog.buff_tim[0].total_price, 15000);
  // Package 8 has 7 remaining sale slots -> must use sale price (20000 + 5000 = 25000)
  assert.equal(cat.body.catalog.buff_tim[1].is_on_sale, true);
  assert.equal(cat.body.catalog.buff_tim[1].total_price, 25000);
});

test('per-category percentage and manual pricing modes work across packages, fruits, mutations, and reset overrides', async t => {
  const server = await startTestServer(t, financeSource());
  const admin = await server.login('owner', 'owner-test-password');
  const seller = await server.login('seller', 'seller-test-password');

  // Reject invalid mode or out-of-range percent
  assert.equal((await server.request('/api/admin/settings', 'PUT', admin.body.token, { categoryMarkupModes: { buff_tim: 'invalid' } })).status, 400);
  assert.equal((await server.request('/api/admin/settings', 'PUT', admin.body.token, { categoryMarkupPercents: { buff_tim: 999 } })).status, 400);
  assert.equal((await server.request('/api/admin/settings', 'PUT', admin.body.token, { categoryMarkupPercents: { constructor: 10 } })).status, 400);

  // Switch buff_tim to +20% (base cost 10000 -> 12000) and fruit_by_fruit to +50% (base 130 -> 195, mut1 1000 -> 1500)
  const updated = await server.request('/api/admin/settings', 'PUT', admin.body.token, {
    categoryMarkupModes: { buff_tim: 'percent', fruit_by_fruit: 'percent', weather_buff: 'percent' },
    categoryMarkupPercents: { buff_tim: 20, fruit_by_fruit: 50, weather_buff: 15 },
  });
  assert.equal(updated.status, 200);

  const catPct = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(catPct.body.catalog.buff_tim[0].total_price, 12000);
  assert.equal(catPct.body.catalog.fruit_by_fruit[0].unit_price, 195);
  assert.equal(catPct.body.catalog.fruit_by_fruit[0].mutation_prices[0].unit_price, 1500);

  // Manual package override beats category percentage, then resetCategoryOverrides brings it back to +20%
  await server.request('/api/admin/settings', 'PUT', admin.body.token, { packagePriceOverrides: { 'buff_tim:7': 14500 } });
  const catOvr = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(catOvr.body.catalog.buff_tim[0].total_price, 14500);

  await server.request('/api/admin/settings', 'PUT', admin.body.token, { resetCategoryOverrides: ['buff_tim'] });
  const catReset = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(catReset.body.catalog.buff_tim[0].total_price, 12000);

  // Switch back to fixed +3000đ on buff_tim -> 13000đ, and pricingVersion increments
  const beforeVer = catReset.body.pricingVersion;
  await server.request('/api/admin/settings', 'PUT', admin.body.token, {
    categoryMarkupModes: { buff_tim: 'fixed' },
    categoryMarkups: { buff_tim: 3000 },
  });
  const catFixed = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(catFixed.body.catalog.buff_tim[0].total_price, 13000);
  assert.ok(catFixed.body.pricingVersion > beforeVer);
});

test('CTV product prices stay with the selected account across catalog, preview, checkout and reset', async t => {
  const server = await startTestServer(t, financeSource(), { seed: data => {
    data.users.push({ ...data.users[1], id: 'second', username: 'second' });
  } });
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const other = (await server.login('second', 'seller-test-password')).body.token;
  const { token, payload } = await prepareBuyer(server);
  const path = '/api/admin/ctv/seller/pricing';
  const changes = { packagePriceOverrides: { 'buff_tim:7': 21000 }, fruitUnitPrices: { 1: 300 }, fruitMutationPrices: { '1:1': 1700 } };
  assert.equal((await server.request(path, 'PUT', other, changes)).status, 403);
  assert.equal((await server.request('/api/admin/ctv/missing/pricing', 'PUT', admin, changes)).status, 404);
  assert.equal((await server.request(path, 'PUT', admin, { ...changes, defaultMarkup: 1 })).status, 400);
  assert.equal((await server.request(path, 'PUT', admin, changes)).status, 200);
  assert.equal((await server.request('/api/catalog?ctvId=seller', 'GET', other)).status, 403);

  const catalog = async (auth, query = '') => (await server.request('/api/catalog' + query, 'GET', auth)).body.catalog;
  const scoped = await catalog(admin, '?ctvId=seller');
  assert.equal(scoped.buff_tim[0]._admin.has_custom_override, true);
  assert.equal(scoped.fruit_by_fruit[0].unit_price, 300);
  assert.equal(scoped.fruit_by_fruit[0].mutation_prices[0].unit_price, 1700);
  for (const auth of [token, other, token, admin]) {
    const rows = await catalog(auth, '?scope=buff_tim&compact=1');
    assert.equal(rows.buff_tim[0].total_price, auth === token ? 21000 : 15000);
  }
  const preview = await server.request('/api/catalog/preview-fruit', 'POST', token, { fruit_item_id: 1, total_cnt: 2, mutation_list: [1] });
  assert.equal(preview.body.data.total_price, 3400 + server.db.settings.categoryMarkups.fruit_by_fruit);
  const stale = await server.request('/api/orders/place', 'POST', token, payload);
  assert.equal(stale.body.code, 'PRICE_CHANGED');
  const placed = await server.request('/api/orders/place', 'POST', token, { ...payload, expected_price: 21000 });
  assert.equal(placed.status, 200);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 29000);
  assert.equal(server.db.localOrders[0].sellPrice, 21000);

  await server.request('/api/admin/settings', 'PUT', admin, { packagePriceOverrides: { 'buff_tim:7': 18000 } });
  assert.equal((await catalog(token)).buff_tim[0].total_price, 21000);
  assert.equal((await catalog(other)).buff_tim[0].total_price, 18000);
  assert.equal((await server.request(path, 'PUT', admin, { packagePriceOverrides: { 'buff_tim:7': null } })).status, 200);
  const reset = await catalog(admin, '?ctvId=seller');
  assert.equal(reset.buff_tim[0].total_price, 18000);
  assert.equal(reset.buff_tim[0]._admin.has_custom_override, false);
  assert.equal(reset.fruit_by_fruit[0].unit_price, 300);
});

test('CTV category edits, inheritance and resets stay isolated through quotes and wallet debits', async t => {
  const server = await startTestServer(t, financeSource(), { seed: data => {
    data.users.push({ ...data.users[1], id: 'second', username: 'second' });
    data.settings.packagePriceOverrides = { 'buff_tim:7': 18000 };
    data.settings.fruitMutationPrices = { '1:1': 2000 };
  } });
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const other = (await server.login('second', 'seller-test-password')).body.token;
  const { token, payload } = await prepareBuyer(server);
  const url = '/api/admin/ctv/seller/pricing';
  const percent = { mode: 'percent', fixed: 0, percent: 12.5 };
  const fruit = { mode: 'fixed', fixed: 70, percent: 0, orderFee: 300 };
  const rules = { buff_tim: percent, fruit_by_fruit: fruit };
  const put = body => server.request(url, 'PUT', admin, body);
  const read = async (user, query = '') => (await server.request('/api/catalog' + query, 'GET', user)).body;
  const scoped = () => read(admin, '?ctvId=seller');
  assert.equal((await scoped()).categoryPricing.buff_tim.personal, false);
  assert.equal((await put({ categoryRules: { ...rules, buff_sao: { ...percent, percent: 501 } } })).status, 400);
  assert.equal((await scoped()).categoryPricing.buff_tim.personal, false);
  assert.equal((await server.request(url, 'PUT', token, { categoryRules: rules })).status, 403);
  assert.equal((await put({ categoryRules: rules, packagePriceOverrides: { 'buff_tim:7': 21000 } })).status, 200);
  const selected = await scoped();
  assert.equal(Object.keys(selected.categoryPricing).length, 11);
  assert.equal(selected.categoryPricing.buff_tim.productCount, 1);
  assert.equal(selected.categoryPricing.buff_sao.personal, false);
  assert.equal(selected.catalog.buff_tim[0].total_price, 21000);
  assert.equal(selected.catalog.fruit_by_fruit[0].unit_price, 200);
  assert.equal(selected.catalog.fruit_by_fruit[0].mutation_prices[0].unit_price, 1070);
  assert.equal(selected.fruitOrderFee, 300);
  const preview = await server.request('/api/catalog/preview-fruit', 'POST', token, { fruit_item_id: 1, total_cnt: 2, mutation_list: [1] });
  assert.equal(preview.body.data.total_price, 2440);
  assert.equal((await put({ resetCategoryOverrides: ['buff_tim'] })).status, 200);
  const own = await read(token, '?scope=buff_tim&compact=1');
  assert.equal(own.categoryPricing, undefined);
  assert.equal(own.pricingVersion, (await server.request('/api/ping')).body.pricingVersion);
  assert.equal(own.catalog.buff_tim[0].total_price, 11250);
  assert.equal((await read(other, '?scope=buff_tim&compact=1')).catalog.buff_tim[0].total_price, 18000);
  assert.equal((await server.request('/api/orders/place', 'POST', token, payload)).body.code, 'PRICE_CHANGED');
  assert.equal((await server.request('/api/orders/place', 'POST', token, { ...payload, expected_price: 11250 })).status, 200);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 38750);
  assert.equal(server.db.users.find(u => u.id === 'second').balance, 50000);
  assert.equal((await put({ categoryRules: { buff_tim: null } })).status, 200);
  const restored = await scoped();
  assert.equal(restored.catalog.buff_tim[0].total_price, 18000);
  assert.equal(restored.categoryPricing.buff_tim.personal, false);
  assert.equal(restored.categoryPricing.fruit_by_fruit.personal, true);
});

test('passive CTV catalog reads reuse 10-minute cache while pre-order refresh fetches live upstream prices', async t => {
  let upstreamSettingsHits = 0;
  let livePrice = 10000;
  const base = financeSource();
  const server = await startTestServer(t, async (url, options) => {
    const p = new URL(url).pathname;
    if (p === '/api/settings') upstreamSettingsHits += 1;
    if (p === '/api/buff-tim-price-packages') {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 7, is_active: true, quantity: 100, total_price: livePrice }] }) };
    }
    return base(url, options);
  });
  const seller = await server.login('seller', 'seller-test-password');
  const first = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(first.body.catalog.buff_tim[0].total_price, 15000);
  assert.equal(upstreamSettingsHits, 1);

  // Passive read reuses cache (zero upstream calls)
  livePrice = 12000;
  const cached = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(cached.body.catalog.buff_tim[0].total_price, 15000);
  assert.equal(upstreamSettingsHits, 1);

  // Wait past 1.5s burst guard and verify pre-order ?refresh=1 gets the live updated price
  await new Promise(resolve => setTimeout(resolve, 1600));
  const refreshed = await server.request('/api/catalog?refresh=1', 'GET', seller.body.token);
  assert.equal(refreshed.body.catalog.buff_tim[0].total_price, 17000);
  assert.equal(upstreamSettingsHits, 2);
});

test('raw source files and dotfiles are blocked, minified bundle hides upstream supplier name, and image proxy hides supplier URL', async t => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const base = financeSource();
  let pngHits = 0;
  const server = await startTestServer(t, async (url, options) => {
    if (String(url).includes('/assets/playtogether/images/test.png')) {
      pngHits += 1;
      return { ok: true, status: 200, arrayBuffer: async () => pngHeader };
    }
    return base(url, options);
  });

  // 1. Minified HTML & security headers
  const rootRes = await fetch(`${server.base}/`);
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(rootRes.headers.get('x-permitted-cross-domain-policies'), 'none');
  const htmlText = await rootRes.text();
  assert.match(htmlText, /\/assets\/ebongiu\.bundle\.js/);
  assert.match(htmlText, /\/assets\/ebongiu\.bundle\.css/);
  assert.doesNotMatch(htmlText, /<!--/);
  assert.doesNotMatch(htmlText, /hoannguyen/i);

  // 2. Minified JS & CSS bundles + ETag 304 + zero upstream brand leaks
  const jsRes = await fetch(`${server.base}/assets/ebongiu.bundle.js`);
  assert.equal(jsRes.status, 200);
  const etag = jsRes.headers.get('etag');
  assert.ok(etag);
  const jsText = await jsRes.text();
  assert.doesNotMatch(jsText, /hoannguyen/i);
  assert.doesNotMatch(jsText, /SCREENSHOT 1/i);
  assert.ok(jsText.length < clientSource.length + toolsSource.length);
  const js304 = await fetch(`${server.base}/assets/ebongiu.bundle.js`, { headers: { 'If-None-Match': etag } });
  assert.equal(js304.status, 304);

  const cssRes = await fetch(`${server.base}/assets/ebongiu.bundle.css`);
  assert.equal(cssRes.status, 200);

  // 3. Raw source files, dotfiles, source maps, and backend filenames return 404
  for (const blocked of ['/app.js', '/tools.js', '/styles.css', '/index.html', '/.env', '/.git/config', '/server.js', '/package.json', '/assets/ebongiu.bundle.js.map']) {
    const r = await fetch(`${server.base}${blocked}`);
    assert.equal(r.status, 404, `Expected 404 for ${blocked}`);
  }

  // 4. Image proxy hides supplier origin (200 image/png, no 302 redirect, cached, rejects traversal)
  const img1 = await fetch(`${server.base}/assets/playtogether/images/test.png`, { redirect: 'manual' });
  assert.equal(img1.status, 200);
  assert.equal(img1.headers.get('content-type'), 'image/png');
  assert.equal(pngHits, 1);
  const img2 = await fetch(`${server.base}/assets/playtogether/images/test.png`, { redirect: 'manual' });
  assert.equal(img2.status, 200);
  assert.equal(pngHits, 1);
  for (const badImg of ['/assets/playtogether/images/..%2fsecret.png', '/assets/playtogether/images/bad.html']) {
    const r = await fetch(`${server.base}${badImg}`, { redirect: 'manual' });
    assert.equal(r.status, 404, `Expected 404 for ${badImg}`);
  }
});

test('weather_buff full workflow: Admin pricing, package-first order creation, slot assignment, weather config, package lock, and toggle validation', async t => {
  const upstreamCalls = [];
  let wbOrderState = null;
  const base = financeSource();
  const server = await startTestServer(t, async (url, options = {}) => {
    const p = new URL(url).pathname;
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    if (p === '/api/weather-buff-price-packages') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: [
        { id: 16, quantity: 10, total_price: 2000, original_price: 2000, effective_price: 2000, is_active: true, is_on_sale: false },
        { id: 23, quantity: 200, total_price: 25000, original_price: 25000, effective_price: 25000, is_active: true, is_on_sale: false },
      ] }) };
    }
    if (p === '/api/weather-buff-types') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: [
        { id: 1, name: 'Mưa', enum_key: 'Rain', icon_path_and_name: 'Weather/icon_weather_Rain', diamond: 50, is_active: true, sort_order: 1 },
        { id: 2, name: 'Bão', enum_key: 'Thunderstorm', icon_path_and_name: 'Weather/icon_weather_Thunderstorm', diamond: 60, is_active: true, sort_order: 2 },
      ] }) };
    }
    if (p === '/api/weather-buff-orders' && method === 'POST') {
      upstreamCalls.push({ p, method, body });
      wbOrderState = {
        id: 7701,
        price_package_id: body.price_package_id,
        package_quantity: body.price_package_id === 16 ? 10 : 200,
        total_price: body.price_package_id === 16 ? 2000 : 25000,
        customer_count: body.customer_count || 1,
        is_active: false,
        status: 'pending',
        completed_cnt: 0,
        public_token: 'tok123abc987def',
        slots: [{ slot_index: 0, customer_id: null, customer: null }],
        weathers: [],
      };
      return { ok: true, status: 200, json: async () => ({ success: true, data: wbOrderState }) };
    }
    if (p === '/api/weather-buff-orders/7701/share-link' && method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { token: 'tok123abc987def', path: '/track/weather/tok123abc987def', url: 'https://thoitietplay.us/track/weather/tok123abc987def' } }) };
    }
    if (p === '/api/weather-buff-orders/7701/slots/0' && method === 'PUT') {
      upstreamCalls.push({ p, method, body });
      wbOrderState.slots = [{ slot_index: 0, customer_id: body.customer_id, customer: { id: body.customer_id, nickname: 'KhachWeather', suid: '99887766' } }];
      return { ok: true, status: 200, json: async () => ({ success: true, data: wbOrderState }) };
    }
    if (p === '/api/weather-buff-orders/7701/weathers' && method === 'PUT') {
      upstreamCalls.push({ p, method, body });
      wbOrderState.weathers = body.weathers.map((w, idx) => ({
        id: 900 + idx,
        weather_type_id: w.weather_type_id,
        position: idx,
        quantity: w.quantity,
        completed_cnt: 0,
        weather_type: { id: w.weather_type_id, name: w.weather_type_id === 1 ? 'Mưa' : 'Bão', icon_path_and_name: 'Weather/icon_weather_Rain' },
      }));
      return { ok: true, status: 200, json: async () => ({ success: true, data: wbOrderState }) };
    }
    if (p === '/api/weather-buff-orders/7701/toggle-active' && method === 'PUT') {
      upstreamCalls.push({ p, method });
      wbOrderState.is_active = !wbOrderState.is_active;
      wbOrderState.status = wbOrderState.is_active ? 'assigned' : 'pending';
      return { ok: true, status: 200, json: async () => ({ success: true, data: wbOrderState }) };
    }
    if (p === '/api/weather-buff-orders' && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { data: wbOrderState ? [wbOrderState] : [] } }) };
    }
    if (p === '/api/customers/resolve-by-role-id' && method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 555, nickname: 'KhachWeather', suid: '99887766', role_id: body.role_id } }) };
    }
    return base(url, options);
  }, {
    seed(data) {
      data.users.push({ id: 'seller2', username: 'seller2', password: 'seller2-test-password', role: 'ctv', name: 'Seller2', balance: 50000 });
    },
  });

  const admin = await server.login('owner', 'owner-test-password');
  const seller = await server.login('seller', 'seller-test-password');
  const seller2 = await server.login('seller2', 'seller2-test-password');

  // 1. Admin configures +3.000đ markup on weather_buff -> 10 lần (cost 2.000đ) sells for 5.000đ
  const setRes = await server.request('/api/admin/settings', 'PUT', admin.body.token, {
    categoryMarkups: { weather_buff: 3000 },
    categoryMarkupModes: { weather_buff: 'fixed' },
  });
  assert.equal(setRes.status, 200);

  const cat = await server.request('/api/catalog?refresh=1', 'GET', seller.body.token);
  assert.equal(cat.status, 200);
  assert.equal(cat.body.catalog.weather_buff[0].total_price, 5000);
  assert.equal(cat.body.catalog.weather_buff[0]._admin, undefined);
  assert.equal(cat.body.catalog.weather_buff_types.length, 2);
  assert.match(cat.body.catalog.weather_buff_types[0].icon, /^\/assets\/playtogether\/images\//);

  // 2. CTV places weather_buff package order WITHOUT selecting customer first
  const place = await server.request('/api/orders/place', 'POST', seller.body.token, {
    category: 'weather_buff',
    price_package_id: 16,
    expect_sale: true,
    expected_price: 5000,
    idempotency_key: 'wb_order_place_test_key_001',
  });
  assert.equal(place.status, 200);
  assert.equal(place.body.success, true);
  assert.equal(place.body.userBalance, 45000);
  assert.equal(place.body.order.isActive, false);
  assert.equal(place.body.order.remoteOrderId, 7701);
  assert.deepEqual(upstreamCalls[0].body, {
    customer_count: 1,
    price_package_id: 16,
    expect_sale: false,
    expect_package_sale_id: null,
  });

  // 3. Cannot toggle ON before customer & weathers are configured
  const toggleEarly = await server.request('/api/orders/weather_buff/7701/toggle-active', 'PUT', seller.body.token);
  assert.equal(toggleEarly.status, 400);
  assert.match(toggleEarly.body.message, /gán khách/i);

  // 4. Cannot assign an unselected customer ID (403) or edit another CTV's order (403)
  const badSlot = await server.request('/api/orders/weather_buff/7701/slots/0', 'PUT', seller.body.token, { customer_id: 555 });
  assert.equal(badSlot.status, 403);
  const otherCtvSlot = await server.request('/api/orders/weather_buff/7701/slots/0', 'PUT', seller2.body.token, { customer_id: 555 });
  assert.equal(otherCtvSlot.status, 403);

  // 5. Select customer via Role ID and assign to slot 0
  const resolved = await server.request('/api/customer/resolve-role-id', 'POST', seller.body.token, { role_id: 'ABCD-1234' });
  assert.equal(resolved.status, 200);
  const assignSlot = await server.request('/api/orders/weather_buff/7701/slots/0', 'PUT', seller.body.token, { customer_id: 555 });
  assert.equal(assignSlot.status, 200);
  assert.equal(assignSlot.body.order.customer.nickname, 'KhachWeather');

  // 6. Still cannot toggle ON before choosing weathers
  const toggleNoWeather = await server.request('/api/orders/weather_buff/7701/toggle-active', 'PUT', seller.body.token);
  assert.equal(toggleNoWeather.status, 400);
  assert.match(toggleNoWeather.body.message, /thời tiết/i);

  // 7. Reject weather lines exceeding package quantity (11 > 10)
  const overQty = await server.request('/api/orders/weather_buff/7701/weathers', 'PUT', seller.body.token, {
    weathers: [{ id: null, weather_type_id: 1, quantity: 11 }],
  });
  assert.equal(overQty.status, 400);

  // 8. Save valid weather lines (even if client tries passing price_package_id: 23, server locks to paid 16!)
  const saveW = await server.request('/api/orders/weather_buff/7701/weathers', 'PUT', seller.body.token, {
    price_package_id: 23,
    weathers: [
      { id: null, weather_type_id: 1, quantity: 6 },
      { id: null, weather_type_id: 2, quantity: 4 },
    ],
  });
  assert.equal(saveW.status, 200);
  const weatherCall = upstreamCalls.find(c => c.p === '/api/weather-buff-orders/7701/weathers');
  assert.equal(weatherCall.body.price_package_id, 16);
  assert.equal(weatherCall.body.weathers.length, 2);

  // 9. Toggle ON now succeeds
  const toggleOk = await server.request('/api/orders/weather_buff/7701/toggle-active', 'PUT', seller.body.token);
  assert.equal(toggleOk.status, 200);
  const listRes = await server.request('/api/orders?category=weather_buff&refresh=1', 'GET', seller.body.token);
  assert.equal(listRes.body.orders.length, 1);
  assert.equal(listRes.body.orders[0].isActive, true);
  assert.equal(listRes.body.orders[0].customer.nickname, 'KhachWeather');
  assert.equal(listRes.body.orders[0].weather.weathers.length, 2);
  assert.equal(listRes.body.orders[0].weather.trackUrl, 'https://thoitietplay.us/track/weather/tok123abc987def');

  // The tracking link is private to its owner and a running order cannot be deleted by the CTV.
  const linkOwn = await server.request('/api/orders/weather_buff/7701/share-link', 'POST', seller.body.token);
  assert.equal(linkOwn.status, 200);
  assert.equal(linkOwn.body.url, 'https://thoitietplay.us/track/weather/tok123abc987def');
  const linkOther = await server.request('/api/orders/weather_buff/7701/share-link', 'POST', seller2.body.token);
  assert.equal(linkOther.status, 403);
  const delCtv = await server.request('/api/orders/weather_buff/7701', 'DELETE', seller.body.token);
  assert.equal(delCtv.status, 409);
});

test('empty weather cancellation verifies age, owner and live progress, refunds the original sale once, and updates admin totals', async t => {
  let spent = 2000;
  const remote = { id: 71, status: 'pending', is_active: false, sending_cnt: 0, failed_cnt: 0, completed_cnt: 0,
    slots: [{ slot_index: 0, customer_id: null }], weathers: [] };
  let deletes = 0;
  let rejectDelete = true;
  const server = await startTestServer(t, async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/api/seller-settlements') return Response.json({ data: { weekly_limit: { spent } } });
    if (path === '/api/weather-buff-orders') return Response.json({ data: { data: [remote] } });
    if (options.method === 'DELETE') {
      deletes++;
      if (rejectDelete) return Response.json({ success: false }, { status: 422 });
      await new Promise(resolve => setTimeout(resolve, 20));
      spent = 0;
      return Response.json({ success: true });
    }
    return financeSource()(url, options);
  }, { seed(data) {
    data.users.push({ id: 'second', username: 'second', name: 'Second', password: 'second-seller-password', role: 'ctv', balance: 1000 });
    data.localOrders.push({ id: 'weather-71', category: 'weather_buff', remoteOrderId: 71, status: 'pending',
      isActive: false, totalCnt: 10, costPrice: 2000, sellPrice: 5700, markupAmount: 3700, createdAt: new Date().toISOString(),
      weather: { slots: [], weathers: [] }, placedBy: { id: 'seller', role: 'ctv', name: 'Seller' } });
  } });
  const seller = (await server.login('seller', 'seller-test-password')).body.token;
  const other = (await server.login('second', 'second-seller-password')).body.token;
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const remove = (token = seller) => server.request('/api/orders/weather_buff/71', 'DELETE', token, { sellPrice: 99999 });
  const monitor = async () => (await server.request('/api/admin/monitor', 'GET', admin)).body;
  assert.equal((await monitor()).payment.amount, 53000);
  assert.equal((await remove(other)).status, 403);
  assert.equal((await remove()).status, 409);
  server.db.localOrders[0].createdAt = new Date(Date.now() - 15000).toISOString();
  for (const [key, value] of Object.entries({ slots: [{customer_id: 22}], weathers: [{quantity: 2}], completed_cnt: 1,
    failed_cnt: 1, sending_cnt: 1, remote_ref: 'assigned', casting: {}, is_active: true, status: 'completed' })) {
    const previous = remote[key];
    remote[key] = value;
    assert.equal((await remove()).status, 409, key);
    remote[key] = previous;
  }
  assert.equal(deletes, 0);
  assert.equal((await remove()).status, 400);
  assert.equal((await monitor()).payment.amount, 53000);
  assert.equal(server.db.transactions.length, 0);
  rejectDelete = false;
  const results = await Promise.all([remove(), remove()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(results.find(r => r.status === 200).body.userBalance, 55700);
  assert.equal((await remove()).status, 403);
  assert.equal(deletes, 2);
  assert.equal(server.db.transactions.length, 1);
  assert.equal(server.db.transactions[0].amount, 5700);
  const dashboard = await monitor();
  assert.equal(dashboard.payment.amount, 56700);
  assert.equal(dashboard.ctvs.find(u => u.id === 'seller').orderCount, 0);
  assert.ok(dashboard.events.some(e => e.details?.refundedAmount === 5700));
  const overview = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(overview.stats.totalRevenue, 0);
  assert.equal(overview.stats.totalProfit, 0);
  spent = null;
  assert.equal((await monitor()).payment.amount, null);
});

test('unconfirmed source deletion stays in admin reconciliation until a verified, single refund', async t => {
  const order = { id: 'uncertain-weather', category: 'weather_buff', remoteOrderId: 72, status: 'pending',
    createdAt: new Date(Date.now() - 60000).toISOString(), isActive: false, weather: { slots: [], weathers: [] },
    costPrice: 2000, sellPrice: 5100, placedBy: { id: 'seller', role: 'ctv' } };
  const server = await startTestServer(t, async (url, options) => {
    if (options.method === 'DELETE') throw new Error('Source timed out');
    if (new URL(url).pathname === '/api/weather-buff-orders') return Response.json({ data: { data: [{
      id: 72, status: 'pending', is_active: false, sending_cnt: 0, completed_cnt: 0, failed_cnt: 0, slots: [], weathers: [],
    }] } });
    return financeSource()(url, options);
  }, { seed(data) { data.localOrders.push(order); } });
  const seller = (await server.login('seller', 'seller-test-password')).body.token;
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const remove = () => server.request('/api/orders/weather_buff/72', 'DELETE', seller);
  assert.equal((await remove()).status, 409);
  assert.equal((await remove()).status, 409);
  assert.equal(server.db.transactions.length, 0);
  assert.equal((await server.request('/api/admin/monitor', 'GET', admin)).body.cancellations[0].weatherDeletePending, true);
  const review = { confirmed: true, amount: 5100, sourceRefund: 2000, note: 'Verified deletion and full credit at source.', idempotency_key: crypto.randomUUID() };
  const refund = () => server.request('/api/admin/orders/uncertain-weather/refund', 'POST', admin, review);
  assert.equal((await refund()).status, 409);
  review.verifiedDeleted = true;
  assert.equal((await refund()).status, 200);
  assert.equal((await refund()).status, 409);
  assert.equal(server.db.transactions.length, 1);
  assert.equal(server.db.localOrders.length, 0);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 55100);
});

test('permanent deletion revokes access while retaining net CTV sales and wallet history', async t => {
  const { db, request, login } = await startTestServer(t, undefined, { seed(data) {
    data.localOrders.push(
      { id: 'sale', placedBy: { id: 'seller' }, status: 'completed', sellPrice: 100, costPrice: 80, refundedAmount: 30, sourceRefunded: 20 },
      { id: 'admin-sale', placedBy: { id: 'owner', role: 'admin' }, status: 'completed', sellPrice: 1000, costPrice: 900 }
    );
    data.transactions.push({ id: 'topup', userId: 'seller', type: 'admin_topup', amount: 50000 });
  } });
  const admin = (await login('owner', 'owner-test-password')).body.token;
  const seller = (await login('seller', 'seller-test-password')).body.token;
  const remove = () => request('/api/admin/ctv/seller', 'DELETE', admin, { confirmDelete: true });
  assert.equal((await request('/api/admin/ctv/seller', 'DELETE', admin)).status, 400);
  assert.equal((await request('/api/admin/ctv/owner', 'DELETE', admin, { confirmDelete: true })).status, 404);
  assert.equal((await remove()).status, 409);
  await request('/api/admin/ctv/seller/balance', 'POST', admin, { amount: -50000, idempotency_key: crypto.randomUUID() });
  const order = db.localOrders[0];
  order.status = 'pending';
  assert.equal((await remove()).status, 409);
  order.status = 'cancelled';
  assert.equal((await remove()).status, 409);
  order.status = 'completed';
  db.orderIntents.push({ id: 'check', userId: 'seller', status: 'uncertain' });
  assert.equal((await remove()).status, 409);
  db.orderIntents[0].status = 'completed';
  const overview = async () => (await request('/api/admin/overview', 'GET', admin)).body;
  const before = await overview();
  assert.equal(before.ctvs[0].totalSpent, 70);
  assert.equal(before.ctvs[0].totalProfit, 10);
  db.users.find(u => u.id === 'seller').archivedAt = new Date().toISOString();
  assert.deepEqual((await Promise.all([remove(), remove()])).map(r => r.status).sort(), [200, 404]);
  const after = await overview();
  assert.equal(after.ctvs.length, 0);
  assert.equal(after.stats.totalCtvCount, 0);
  for (const result of [before, after]) {
    assert.equal(result.stats.ctvRevenue, 70);
    assert.equal(result.stats.ctvProfit, 10);
    assert.equal(result.stats.totalRevenue, 1070);
  }
  assert.equal(db.orderIntents.length, 0);
  assert.equal(db.transactions.length, 2);
  assert.equal(db.sessions[seller], undefined);
  assert.equal((await request('/api/auth/me', 'GET', seller)).status, 401);
  assert.equal((await login('seller', 'seller-test-password')).status, 401);
  const replacement = await request('/api/admin/ctv', 'POST', admin, { username: 'seller', name: 'New seller', password: 'replacement-password' });
  assert.equal(replacement.body.success, true);
  assert.notEqual(replacement.body.ctv.id, 'seller');
  assert.equal((await overview()).ctvs[0].totalOrders, 0);
});

test('admin per-CTV monitor endpoint returns isolated orders, wallet transactions, and activity logs without secrets', async t => {
  const server = await startTestServer(t, financeSource(), {
    seed(data) {
      const recentOrderIso = new Date(Date.now() - 2 * 86400 * 1000).toISOString();
      const recentTopupIso = new Date(Date.now() - 3 * 86400 * 1000).toISOString();
      data.users.push({ id: 'seller2', username: 'seller2', password: 'seller2-test-password', role: 'ctv', name: 'Seller Two', balance: 20000 });
      data.localOrders.push(
        { id: 'ord-s1', remoteOrderId: 101, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'Buff 100 Tim', customer: { nickname: 'KhachA', suid: '111' }, sellPrice: 15000, costPrice: 10000, markupAmount: 5000, status: 'completed', isActive: false, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, createdAt: recentOrderIso },
        { id: 'ord-s2', remoteOrderId: 202, category: 'buff_sao', categoryName: 'Buff Sao', summary: 'Buff 50 Sao', customer: { nickname: 'KhachB', suid: '222' }, sellPrice: 12000, costPrice: 8000, markupAmount: 4000, status: 'pending', isActive: true, placedBy: { id: 'seller2', name: 'Seller Two', role: 'ctv' }, createdAt: recentOrderIso }
      );
      data.transactions.push(
        { id: 'tx-s1', userId: 'seller', type: 'admin_topup', amount: 50000, balanceAfter: 50000, note: 'Nap cho seller 1', createdAt: recentTopupIso },
        { id: 'tx-s2', userId: 'seller2', type: 'admin_topup', amount: 20000, balanceAfter: 20000, note: 'Nap cho seller 2', createdAt: recentTopupIso }
      );
    },
  });

  const admin = await server.login('owner', 'owner-test-password');
  const seller = await server.login('seller', 'seller-test-password');
  const seller2 = await server.login('seller2', 'seller2-test-password');
  assert.ok(seller2.body.token);

  // CTV cannot access per-CTV monitor
  assert.equal((await server.request('/api/admin/monitor/ctv/seller', 'GET', seller.body.token)).status, 403);
  // Missing CTV returns 404
  assert.equal((await server.request('/api/admin/monitor/ctv/unknown', 'GET', admin.body.token)).status, 404);

  // Admin top-up on seller appears in seller's activity log
  const topup = await server.request('/api/admin/ctv/seller/balance', 'POST', admin.body.token, {
    amount: 10000,
    note: 'Nap them test',
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(topup.status, 200);

  // Overview monitor includes per-CTV order stats
  const mon = await server.request('/api/admin/monitor', 'GET', admin.body.token);
  const s1Row = mon.body.ctvs.find(u => u.id === 'seller');
  assert.equal(s1Row.orderCount, 1);
  assert.equal(s1Row.totalSell, 15000);
  assert.equal(s1Row.totalProfit, 5000);

  // Detailed CTV endpoint returns strictly seller's orders, transactions, and events
  const det = await server.request('/api/admin/monitor/ctv/seller', 'GET', admin.body.token);
  assert.equal(det.status, 200);
  assert.equal(det.body.ctv.password, undefined);
  assert.equal(det.body.summary.orderCount, 1);
  assert.equal(det.body.summary.completedCount, 1);
  assert.equal(det.body.summary.totalSell, 15000);
  assert.equal(det.body.summary.totalProfit, 5000);
  assert.equal(det.body.summary.totalTopup, 60000);
  assert.equal(det.body.orders.length, 1);
  assert.equal(det.body.orders[0].id, 'ord-s1');
  assert.ok(det.body.transactions.every(tx => tx.userId === 'seller'));
  assert.ok(det.body.events.some(ev => ev.actorId === 'seller'));
  assert.ok(det.body.events.some(ev => ev.details?.userId === 'seller' && ev.details?.amount === 10000));
  assert.ok(det.body.events.every(ev => ev.actorId !== 'seller2'));
  assert.doesNotMatch(JSON.stringify(det.body), /seller-test-password|owner-test-password|test-upstream-token/);

  // Client monitor HTML with selected CTV detail safely escapes XSS payloads
  const { context, state } = createClient();
  state.adminMonitor = mon.body;
  state.adminMonitorCtvId = 'seller';
  state.adminMonitorCtvTab = 'orders';
  state.adminMonitorCtvDetail = {
    ...det.body,
    ctv: { ...det.body.ctv, name: '<img src=x onerror=alert(1)>' },
    orders: [{ ...det.body.orders[0], summary: '<script>evil()</script>' }],
  };
  const rendered = vm.runInContext('renderAdminMonitorHtml()', context);
  assert.doesNotMatch(rendered, /<img|<script/);
  assert.match(rendered, /&lt;script&gt;/);
});

test('admin maintenance toggle blocks logged-in and newly logging-in CTVs with maintenance message while Admin retains full access', async t => {
  const server = await startTestServer(t, financeSource());
  const admin = await server.login('owner', 'owner-test-password');
  const seller = await server.login('seller', 'seller-test-password');

  // CTV cannot toggle maintenance
  assert.equal((await server.request('/api/admin/maintenance', 'POST', seller.body.token, { enabled: true })).status, 403);

  // Admin enables maintenance mode
  const onRes = await server.request('/api/admin/maintenance', 'POST', admin.body.token, { enabled: true });
  assert.equal(onRes.status, 200);
  assert.equal(onRes.body.maintenanceMode, true);

  // /api/ping reports maintenance: true immediately
  const pingOn = await server.request('/api/ping');
  assert.equal(pingOn.body.maintenance, true);

  // Logged-in CTV is blocked on /api/auth/me and /api/catalog with 503 + exact message
  const ctvMe = await server.request('/api/auth/me', 'GET', seller.body.token);
  assert.equal(ctvMe.status, 503);
  assert.equal(ctvMe.body.code, 'MAINTENANCE');
  assert.equal(ctvMe.body.message, 'Hệ thống ebongiu đang bảo trì');

  const ctvCat = await server.request('/api/catalog', 'GET', seller.body.token);
  assert.equal(ctvCat.status, 503);
  assert.equal(ctvCat.body.message, 'Hệ thống ebongiu đang bảo trì');

  // New CTV login is also blocked with 503 maintenance message
  const ctvLoginBlocked = await server.login('seller', 'seller-test-password');
  assert.equal(ctvLoginBlocked.status, 503);
  assert.equal(ctvLoginBlocked.body.message, 'Hệ thống ebongiu đang bảo trì');

  // Admin continues accessing everything normally (login, me, overview, catalog)
  const adminRelogin = await server.login('owner', 'owner-test-password');
  assert.equal(adminRelogin.status, 200);
  const adminOverview = await server.request('/api/admin/overview', 'GET', adminRelogin.body.token);
  assert.equal(adminOverview.status, 200);
  assert.equal(adminOverview.body.settings.maintenanceMode, true);
  assert.equal((await server.request('/api/catalog', 'GET', adminRelogin.body.token)).status, 200);

  // Admin disables maintenance mode -> CTV resumes seamlessly with existing token
  const offRes = await server.request('/api/admin/maintenance', 'POST', adminRelogin.body.token, { enabled: false });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.body.maintenanceMode, false);
  assert.equal((await server.request('/api/ping')).body.maintenance, false);
  assert.equal((await server.request('/api/auth/me', 'GET', seller.body.token)).status, 200);
  assert.equal((await server.request('/api/catalog', 'GET', seller.body.token)).status, 200);

  // Admin notify-update bumps updateVersion exposed by /api/ping; CTV cannot call it
  assert.equal((await server.request('/api/admin/notify-update', 'POST', seller.body.token)).status, 403);
  const beforeVer = (await server.request('/api/ping')).body.updateVersion;
  const notifyRes = await server.request('/api/admin/notify-update', 'POST', adminRelogin.body.token);
  assert.equal(notifyRes.status, 200);
  assert.ok(notifyRes.body.updateVersion > beforeVer);
  assert.equal((await server.request('/api/ping')).body.updateVersion, notifyRes.body.updateVersion);
});

test('scoped catalog refresh calls only target category endpoints, omits seller-settlements for CTV, and returns compact fruit mutations', async t => {
  const hitPaths = [];
  const base = financeSource();
  const server = await startTestServer(t, async (url, options = {}) => {
    hitPaths.push(new URL(url).pathname);
    return base(url, options);
  });
  const seller = await server.login('seller', 'seller-test-password');

  // 1. Scoped buff_tim refresh calls ONLY /api/settings + /api/buff-tim-price-packages (2 calls, zero fruit-items or settlements!)
  hitPaths.length = 0;
  const timRes = await server.request('/api/catalog?refresh=1&scope=buff_tim&compact=1', 'GET', seller.body.token);
  assert.equal(timRes.status, 200);
  assert.equal(timRes.body.partialScope, 'buff_tim');
  assert.equal(timRes.body.catalog.buff_tim.length, 1);
  assert.equal(timRes.body.catalog.fruit_by_fruit, undefined);
  assert.deepEqual([...new Set(hitPaths)].sort(), ['/api/buff-tim-price-packages', '/api/settings']);

  // 2. Scoped fruit_by_fruit refresh with compact=1 calls ONLY 3 fruit endpoints and returns compact mp tuples (no _admin)
  hitPaths.length = 0;
  const fruitRes = await server.request('/api/catalog?refresh=1&scope=fruit_by_fruit&compact=1', 'GET', seller.body.token);
  assert.equal(fruitRes.status, 200);
  assert.equal(fruitRes.body.partialScope, 'fruit_by_fruit');
  assert.deepEqual([...new Set(hitPaths)].sort(), ['/api/fruit-items', '/api/fruit-stock', '/api/settings']);
  const firstFruit = fruitRes.body.catalog.fruit_by_fruit[0];
  assert.ok(Array.isArray(firstFruit.mp));
  assert.equal(firstFruit.mutation_prices, undefined);
  assert.equal(firstFruit._admin, undefined);

  // 3. Full CTV catalog load skips /api/seller-settlements (Admin-only!)
  hitPaths.length = 0;
  const fullCtv = await server.request('/api/catalog?refresh=1&compact=1', 'GET', seller.body.token);
  assert.equal(fullCtv.status, 200);
  assert.equal(hitPaths.includes('/api/seller-settlements'), false);
  assert.equal(fullCtv.body.weeklyLimit, undefined);

  // 4. Order placement uses scoped refresh (for buff_tim, never pulls 586KB fruit-items!)
  await server.request('/api/customer/resolve-role-id', 'POST', seller.body.token, { role_id: 'FAST-123' });
  hitPaths.length = 0;
  const place = await server.request('/api/orders/place', 'POST', seller.body.token, {
    category: 'buff_tim',
    customer_id: 101,
    price_package_id: 7,
    expected_price: 15000,
    idempotency_key: 'fast_scoped_order_key_001',
  });
  assert.equal(place.status, 200);
  assert.equal(hitPaths.includes('/api/fruit-items'), false);
  assert.equal(hitPaths.includes('/api/seller-settlements'), false);
});

test('anti-DDoS shield blocks cross-origin writes, oversized URLs, scanner floods, asset proxy amplification, and login brute-force without bloating auditLog', async t => {
  let upstreamAssetHits = 0;
  const base = financeSource();
  const server = await startTestServer(t, async (url, options = {}) => {
    if (String(url).includes('/assets/playtogether/images/')) {
      upstreamAssetHits += 1;
      return { ok: false, status: 404, arrayBuffer: async () => Buffer.alloc(0) };
    }
    return base(url, options);
  });

  // 1. robots.txt + COOP/CORP headers
  const robots = await fetch(`${server.base}/robots.txt`);
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Disallow:\s*\//);
  assert.equal(robots.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(robots.headers.get('cross-origin-resource-policy'), 'same-origin');

  // 2. Oversized URL rejected with 414
  const longRes = await fetch(`${server.base}/api/ping?x=${'a'.repeat(2100)}`);
  assert.equal(longRes.status, 414);

  // 3. Cross-origin POST rejected with 403
  const csrfRes = await fetch(`${server.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil-competitor.example' },
    body: JSON.stringify({ identifier: 'owner', password: 'owner-test-password' }),
  });
  assert.equal(csrfRes.status, 403);

  // 4. Asset proxy negative cache prevents upstream amplification (5 requests for missing PNG -> only 1 upstream call!)
  upstreamAssetHits = 0;
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${server.base}/assets/playtogether/images/missing_probe.png`);
    assert.equal(r.status, 404);
  }
  assert.equal(upstreamAssetHits, 1);

  // 5. Random missing asset flood is rate-limited at 30 misses/min (429 + Retry-After) without hitting upstream further
  let throttled = 0;
  for (let i = 0; i < 35; i++) {
    const r = await fetch(`${server.base}/assets/playtogether/images/random_miss_${i}.png`);
    if (r.status === 429) {
      throttled += 1;
      assert.ok(Number(r.headers.get('retry-after')) >= 1);
    }
  }
  assert.ok(throttled >= 5, `Expected asset proxy miss flood to be throttled with 429, got ${throttled}`);
  assert.ok(upstreamAssetHits <= 30, `Upstream asset fetches must stay capped <= 30, got ${upstreamAssetHits}`);

  // 6. Login brute-force triggers per-account lockout (429) and never floods auditLog with 429/spam entries
  const auditBefore = server.db.auditLog.length;
  let got429 = false;
  for (let i = 0; i < 14; i++) {
    const r = await server.login('seller', 'wrong-password-123');
    if (r.status === 429) got429 = true;
  }
  assert.equal(got429, true, 'Expected 429 lockout during login brute-force');
  const auditDelta = server.db.auditLog.length - auditBefore;
  assert.ok(auditDelta <= 4, `Audit log must be protected from login flood bloat (delta=${auditDelta})`);

  // 7. Automated vulnerability scanner flood triggers automatic temporary IP ban (429)
  let banned = false;
  for (let i = 0; i < 10; i++) {
    const r = await fetch(`${server.base}/wp-login.php?p=${i}`);
    if (r.status === 429) banned = true;
  }
  assert.equal(banned, true, 'Expected scanner probe flood to trigger automatic IP ban');
});

test('CTV orders refresh burst guard coalesces rapid refresh=1 spam and handles null customer safely', async t => {
  let orderHits = 0;
  const base = financeSource();
  const server = await startTestServer(t, async (url, options = {}) => {
    const p = new URL(url).pathname;
    if (p.includes('-orders')) {
      orderHits += 1;
      return { ok: true, status: 200, json: async () => ({ data: { data: [{ id: 88, status: 'assigned', completed_cnt: 5, customer: { nickname: 'SyncedName', suid: '999' } }] } }) };
    }
    return base(url, options);
  }, {
    seed(data) {
      data.localOrders.push({ id: 'ord-null-cust', category: 'buff_tim', remoteOrderId: 88, status: 'pending', placedBy: { id: 'seller', role: 'ctv' }, customer: null, sellPrice: 15000 });
    },
  });
  const seller = await server.login('seller', 'seller-test-password');
  const first = await server.request('/api/orders?refresh=1', 'GET', seller.body.token);
  assert.equal(first.status, 200);
  assert.equal(first.body.orders[0].customer.nickname, 'SyncedName');
  const hitsAfterFirst = orderHits;
  // Immediate repeated refresh=1 within 2.5s burst guard reuses fresh cache (0 extra upstream calls!)
  const burst = await server.request('/api/orders?refresh=1', 'GET', seller.body.token);
  assert.equal(burst.status, 200);
  assert.equal(orderHits, hitsAfterFirst);
});

test('identity extraction tool replaces user_search sidebar, converts Role ID <-> SUID accurately, queries live clients, and escapes HTML', async t => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /data-view="identity_tools"/);
  assert.match(html, /Trích xuất ID Game \/ Tên nhân vật/);
  assert.doesNotMatch(html, /data-view="user_search"/);

  const server = await startTestServer(t, async () => ({
    ok: true, status: 200, json: async () => ({ token: 'test-upstream-token', user: { id: 161 } }),
  }), {
    seed(data) {
      data.settings.hoanNguyen.user = { id: 161 };
    },
  });
  const { encodeSuidToRoleId, decodeRoleIdToSuid } = server;
  assert.equal(encodeSuidToRoleId('1070894579678792892'), 'RK8C-CKHL-LMGG');
  assert.equal(decodeRoleIdToSuid('RK8C-CKHL-LMGG'), '1070894579678792892');
  assert.equal(decodeRoleIdToSuid('rk8cckhllmgg'), '1070894579678792892');
  assert.equal(encodeSuidToRoleId('1080183253343967556'), 'ALEY-AAZL-LMYY');
  assert.equal(decodeRoleIdToSuid('ALEY-AAZL-LMYY'), '1080183253343967556');
  assert.equal(encodeSuidToRoleId('782945677887790756'), 'NMHG-UA9L-LMGU');
  assert.equal(decodeRoleIdToSuid('0000-1111-OOOO'), null);

  server.mockWebSocket((event, payload, ws) => {
    if (event === 'open') {
      ws.emitMessage({ type: 'available_clients', available_clients: 7 });
      ws.emitMessage({ type: 'connected', message: 'ok' });
      return;
    }
    if (event === 'send') {
      const msg = JSON.parse(payload);
      if (msg.type === 'profile_search') {
        const profiles = msg.search_nickname === 'Kitty' ? [{
          suid: '1070894579678792892',
          Nickname: 'Kitty',
          Region: 'use1',
          RegionName: 'Phố Mỹ',
          AchievementLevel: 21,
          PhotoUrl: 'https://graph.facebook.com/1/picture',
          IntroStr: 'Hello <b>world</b>',
          Online_Status: 'Online lần cuối 2 giờ trước',
        }] : [];
        ws.emitMessage({ type: 'profile_search_result', profiles });
      } else if (msg.type === 'request_profile') {
        if (String(msg.suid) === '1070894579678792892') {
          ws.emitMessage({
            type: 'request_profile_result',
            profile: {
              UserSuid: '1070894579678792892',
              FriendCount: 31,
              Profile: {
                Nickname: 'Kitty',
                Region: 'use1',
                AchievementLevel: 21,
                UserLikes: 40811,
                HomeLikes: 15005,
                FollowerCount: 391,
                MyProfileUrlIdx: 88680400,
                IntroStr: 'Bio <script>alert(1)</script>',
                ProfileCount: { TodayProfileVisitCount: 11, TotalProfileVisitCount: 54348, TotalHomeVisitCount: 3218 },
              },
            },
          });
        } else {
          ws.emitMessage({ type: 'error', request_context: 'request_profile', suid: msg.suid, message: 'Không nhận được hồ sơ' });
        }
      }
    }
  });

  // Unauthenticated access rejected
  assert.equal((await server.request('/api/tools/game-clients', 'GET')).status, 401);
  assert.equal((await server.request('/api/tools/identity/lookup', 'POST', '', { query: 'Kitty' })).status, 401);

  const seller = await server.login('seller', 'seller-test-password');
  const token = seller.body.token;

  // 1. Live client status via real WS protocol
  const clientsRes = await server.request('/api/tools/game-clients?refresh=1', 'GET', token);
  assert.equal(clientsRes.status, 200);
  assert.equal(clientsRes.body.connected, true);
  assert.equal(clientsRes.body.availableClients, 7);

  // 2. Name -> Role ID extraction
  const byName = await server.request('/api/tools/identity/lookup', 'POST', token, { query: 'Kitty', mode: 'auto' });
  assert.equal(byName.status, 200);
  assert.equal(byName.body.resolvedBy, 'name');
  assert.equal(byName.body.players.length, 1);
  assert.equal(byName.body.players[0].nickname, 'Kitty');
  assert.equal(byName.body.players[0].roleId, 'RK8C-CKHL-LMGG');
  assert.equal(byName.body.players[0].suid, '1070894579678792892');

  // 3. Role ID -> Name & live stats extraction (reverse direction)
  const byRole = await server.request('/api/tools/identity/lookup', 'POST', token, { query: 'rk8c-ckhl-lmgg', mode: 'auto' });
  assert.equal(byRole.status, 200);
  assert.equal(byRole.body.resolvedBy, 'role_id');
  assert.equal(byRole.body.players.length, 1);
  assert.equal(byRole.body.players[0].nickname, 'Kitty');
  assert.equal(byRole.body.players[0].roleId, 'RK8C-CKHL-LMGG');
  assert.equal(byRole.body.players[0].stats.userLikes, 40811);
  assert.equal(byRole.body.players[0].stats.friendCount, 31);
  assert.equal(byRole.body.players[0].regionName, 'Phố Mỹ');

  // 4. SUID -> Name & Role ID extraction
  const bySuid = await server.request('/api/tools/identity/lookup', 'POST', token, { query: '1070894579678792892', mode: 'suid' });
  assert.equal(bySuid.status, 200);
  assert.equal(bySuid.body.resolvedBy, 'suid');
  assert.equal(bySuid.body.players[0].roleId, 'RK8C-CKHL-LMGG');
  assert.equal(bySuid.body.players[0].nickname, 'Kitty');

  // 5. Valid-format Role ID not present in game still returns decoded pair cleanly
  const missingRole = await server.request('/api/tools/identity/lookup', 'POST', token, { query: 'ALEY-AAZL-LMYY', mode: 'role_id' });
  assert.equal(missingRole.status, 200);
  assert.equal(missingRole.body.notFoundInGame, true);
  assert.equal(missingRole.body.decoded.suid, '1080183253343967556');
  assert.equal(missingRole.body.decoded.roleId, 'ALEY-AAZL-LMYY');

  // 6. Client rendering escapes injected HTML & renders copy controls for name + Role ID + SUID
  const { context, state } = createClient();
  state.identityTool = {
    mode: 'auto',
    query: 'Kitty',
    loading: false,
    error: '',
    clientStatus: { loading: false, connected: true, availableClients: 7, checkedAt: new Date().toISOString(), error: '' },
    lastResult: { query: 'Kitty', mode: 'auto', resolvedBy: 'role_id', players: [byRole.body.players[0]] },
    selectedSuid: '1070894579678792892',
    selectedDetail: { ...byRole.body.players[0], nickname: '<img src=x onerror=alert(1)>' },
    detailLoadingSuid: null,
    detailError: '',
    history: ['Kitty'],
  };
  const rendered = vm.runInContext('renderIdentityToolsHtml()', context);
  assert.doesNotMatch(rendered, /<script>alert|<img src=x onerror/);
  assert.match(rendered, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(rendered, /RK8C-CKHL-LMGG/);
  assert.match(rendered, /1070894579678792892/);
  assert.match(rendered, /data-copy-value="RK8C-CKHL-LMGG"/);
  assert.match(rendered, /7 client game hoạt động/);
});

test('list pagination keeps ledger totals, cursor order and CTV isolation across concurrent inserts', async t => {
  const calls = [];
  const app = await startTestServer(t, async url => {
    calls.push(url);
    return { ok: true, status: 200, json: async () => ({ data: {} }) };
  }, { seed(data) {
    for (let i = 0; i < 24; i++) {
      data.transactions.push({ id: 'tx' + i, userId: 'seller', type: 'order_debit', amount: -100 });
      data.transactions.push({ id: 'other' + i, userId: 'owner', type: 'order_debit', amount: -999 });
    }
  } });
  const seller = (await app.login('seller', 'seller-test-password')).body.token;
  const admin = (await app.login('owner', 'owner-test-password')).body.token;
  const base = '/api/settlements?paged=1';
  const first = (await app.request(base, 'GET', seller)).body;
  assert.equal(first.transactions.length, 10);
  assert.equal(first.pageInfo.transactions.total, 24);
  assert.equal(first.summary.totalSpent, 2400);
  assert.equal(first.orders, undefined);
  app.db.transactions.unshift({ id: 'newest', userId: 'seller' });
  const next = (await app.request(base + '&only=transactions&after=tx9', 'GET', seller)).body;
  assert.deepEqual(next.transactions.map(t => t.id), Array.from({ length: 10 }, (_,i) => 'tx' + (10+i)));
  const last = (await app.request(base + '&only=transactions&after=tx19', 'GET', seller)).body;
  assert.equal(last.transactions.length, 4);
  assert.equal(last.pageInfo.transactions.more, false);
  for (let i=0; i<25; i++) app.db.auditLog.unshift({ id: 'ev' + i, actorId:'seller' });
  const mon = (await app.request('/api/admin/monitor?paged=1','GET', admin)).body;
  assert.equal(mon.events.length, 10);
  const callCount = calls.length;
  const tail = (await app.request('/api/admin/monitor?paged=1&only=events&after=' + mon.events.at(-1).id,'GET',admin)).body;
  assert.equal(tail.events.length, 10);
  assert.equal(tail.ctvs, undefined);
  assert.equal(calls.length, callCount);
  assert.equal((await app.request('/api/admin/monitor?paged=1&only=events','GET',seller)).status, 403);
});

test('category reads request source pages of ten only when needed and isolate seller orders', async t => {
  const paths = [];
  const app = await startTestServer(t, async url => {
    const path = new URL(url);
    paths.push(path.pathname + path.search);
    const page = Number(path.searchParams.get('page') || 1);
    const active = path.searchParams.get('status_group') === 'active';
    const data = active ? Array.from({length: page < 3 ? 10 : 3}, (_,i) => ({
      id: 100 - (page-1)*10 - i, created_at: new Date(Date.UTC(2026, 0, 30-(page-1)*10-i)).toISOString(), total_cnt:1,
    })) : [];
    return { ok:true, status:200, json:async()=>({data:{data,total:active?23:0,last_page:active?3:1}}) };
  });
  const admin = (await app.login('owner','owner-test-password')).body.token;
  const seller = (await app.login('seller','seller-test-password')).body.token;
  const base = '/api/orders?paged=1&category=buff_tim';
  assert.equal((await app.request(base, 'GET', seller)).body.orders.length, 0);
  assert.deepEqual(paths, []);
  const read = async depth => (await app.request(base + '&depth=' + depth, 'GET', admin)).body;
  const a = await read(1);
  assert.equal(a.orders.length, 10);
  assert.equal(a.more, true);
  assert.equal(paths.length, 2);
  assert.ok(paths.every(p => p.startsWith('/api/buff-tim-orders?') && p.includes('page=1&per_page=10')));
  const b = await read(2);
  assert.equal(b.orders.length, 20);
  assert.equal(b.more, false);
  assert.equal(b.cappedAtLimit, true);
  assert.equal(paths.length, 3);
  assert.match(paths.at(-1), /page=2&per_page=10/);
  const c = await read(3);
  assert.equal(c.orders.length, 20);
  assert.equal(c.more, false);
  assert.equal(c.cappedAtLimit, true);
  assert.equal(paths.length, 3);
});

test('paged order window recovers multi-page depth, skips completed stream when running, and keeps stale rows on refresh error', async t => {
  const paths = [];
  let failUpstream = false;
  const app = await startTestServer(t, async url => {
    const path = new URL(url);
    paths.push(path.pathname + path.search);
    if (failUpstream) throw new Error('upstream down');
    const page = Number(path.searchParams.get('page') || 1);
    const active = path.searchParams.get('status_group') === 'active';
    const data = active ? Array.from({ length: page <= 2 ? 10 : 4 }, (_, i) => ({
      id: 200 - (page - 1) * 10 - i,
      created_at: new Date(Date.UTC(2026, 2, 28 - (page - 1) * 10 - i)).toISOString(),
      total_cnt: 5,
      is_active: true,
      status: 'assigned',
    })) : [];
    return { ok: true, status: 200, json: async () => ({ data: { data, total: active ? 24 : 0, last_page: active ? 3 : 1 } }) };
  });
  const admin = (await app.login('owner', 'owner-test-password')).body.token;
  // Cold start directly at depth=2 with progress=running should skip completed stream and load both pages (capped at 20)
  const res = (await app.request('/api/orders?paged=1&category=buff_tim&depth=2&progress=running', 'GET', admin)).body;
  assert.equal(res.orders.length, 20);
  assert.equal(res.more, false);
  assert.equal(res.cappedAtLimit, true);
  assert.equal(paths.length, 2);
  assert.ok(paths.every(p => p.includes('status_group=active')));

  // Transient upstream failure on refresh should preserve previously loaded page 1 rows instead of returning empty
  failUpstream = true;
  const fallback = (await app.request('/api/orders?paged=1&category=buff_tim&depth=1&refresh=1&progress=running', 'GET', admin)).body;
  assert.equal(fallback.partial, true);
  assert.equal(fallback.orders.length, 10);
});

test('catalog pagination preserves fruitCounts on all pricing tabs, paginates packages/fruits, and skips audit spam on fruit preview', async t => {
  const fruitItems = Array.from({ length: 15 }, (_, i) => ({
    id: i + 1,
    item_id: 100 + i,
    base_price: 100 + i * 10,
    is_active: true,
    item: { name: i === 12 ? 'Nhân sâm vàng' : `Trái mẫu ${i + 1}`, grade: 1 },
  }));
  const buffTimPkgs = Array.from({ length: 14 }, (_, i) => ({
    id: i + 1,
    quantity: (i + 1) * 10,
    total_price: (i + 1) * 1000,
    original_price: (i + 1) * 1000,
    is_active: true,
  }));
  const app = await startTestServer(t, async url => {
    const path = new URL(url).pathname;
    if (path === '/api/settings') return { ok: true, status: 200, json: async () => ({ data: { is_send_task: true, is_send_fruitorder: true, is_send_bufftimorder: true } }) };
    if (path === '/api/fruit-items') return { ok: true, status: 200, json: async () => ({ data: fruitItems }) };
    if (path === '/api/fruit-stock') return { ok: true, status: 200, json: async () => ({ data: fruitItems.map(f => ({ fruit_item_id: f.id, total_quantity: f.id * 5 })), meta: { coin: { quantity: 5000000, estimated_per_hour: 100000 }, coin_tiers: [] } }) };
    if (path === '/api/fruit-coin-price-packages') return { ok: true, status: 200, json: async () => ({ data: [] }) };
    if (path === '/api/buff-tim-price-packages') return { ok: true, status: 200, json: async () => ({ data: buffTimPkgs }) };
    if (path === '/api/order-pricing/preview-fruit') return { ok: true, status: 200, json: async () => ({ data: { total_price: 500 } }) };
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  });
  const admin = (await app.login('owner', 'owner-test-password')).body.token;
  const seller = (await app.login('seller', 'seller-test-password')).body.token;

  const catTab = (await app.request('/api/catalog?paged=1&pricingTab=categories', 'GET', admin)).body;
  assert.equal(catTab.fruitCounts.all, 15);
  assert.equal(catTab.catalog.fruit_by_fruit.length, 1);

  const pkgTab = (await app.request('/api/catalog?paged=1&pricingTab=packages&pkgCat=all', 'GET', admin)).body;
  assert.equal(pkgTab.fruitCounts.all, 15);
  assert.equal(pkgTab.catalog.pricing_packages.length, 10);
  assert.equal(pkgTab.pageInfo.pricing_packages.more, true);
  const pkgNext = (await app.request('/api/catalog?paged=1&pricingTab=packages&pkgCat=all&only=pricing_packages&after=' + encodeURIComponent(pkgTab.catalog.pricing_packages.at(-1).id), 'GET', admin)).body;
  assert.equal(pkgNext.catalog.pricing_packages.length, 4);
  assert.equal(pkgNext.pageInfo.pricing_packages.more, false);

  const ctvFruits = (await app.request('/api/catalog?paged=1&scope=fruit_by_fruit&compact=1', 'GET', seller)).body;
  assert.equal(ctvFruits.catalog.fruit_by_fruit.length, 10);
  assert.equal(ctvFruits.pageInfo.fruit_by_fruit.total, 15);
  assert.equal(ctvFruits.pageInfo.fruit_by_fruit.more, true);
  const ctvSearch = (await app.request('/api/catalog?paged=1&scope=fruit_by_fruit&compact=1&q=' + encodeURIComponent('Nhân sâm'), 'GET', seller)).body;
  assert.equal(ctvSearch.catalog.fruit_by_fruit.length, 1);
  assert.equal(ctvSearch.catalog.fruit_by_fruit[0].id, 13);

  const auditBefore = app.db.auditLog.length;
  const preview = await app.request('/api/catalog/preview-fruit', 'POST', seller, { fruit_item_id: 1, total_cnt: 5, mutation_list: [] });
  assert.equal(preview.status, 200);
  assert.equal(app.db.auditLog.length, auditBefore);
});

test('admin overview and client pagination render accurate counts and history weather alignment', async t => {
  const app = await startTestServer(t, async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) }), {
    seed(data) {
      for (let i = 1; i <= 14; i++) {
        data.users.push({ id: `ctv_${i}`, username: `ctv${i}`, email: `ctv${i}@test.invalid`, name: `CTV ${i}`, role: 'ctv', balance: 0, isLocked: false, password: 'x' });
      }
      for (let i = 1; i <= 13; i++) {
        data.localOrders.push({ id: `ord_${i}`, remoteOrderId: i, category: 'buff_tim', summary: `Gói ${i}`, sellPrice: 1000, costPrice: 500, markupAmount: 500, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, status: 'pending', isActive: true, createdAt: new Date(Date.UTC(2026, 1, 20 - i)).toISOString() });
      }
    },
  });
  const admin = (await app.login('owner', 'owner-test-password')).body.token;
  const ov1 = (await app.request('/api/admin/overview?paged=1', 'GET', admin)).body;
  assert.equal(ov1.ctvs.length, 10);
  assert.equal(ov1.pageInfo.ctvs.more, true);
  assert.equal(ov1.stats.totalCtvCount, 15);
  const ov2 = (await app.request('/api/admin/overview?paged=1&only=ctvs&after=' + encodeURIComponent(ov1.ctvs.at(-1).id), 'GET', admin)).body;
  assert.equal(ov2.ctvs.length, 5);
  assert.equal(ov2.pageInfo.ctvs.more, false);

  const det1 = (await app.request('/api/admin/monitor/ctv/seller?paged=1&tab=orders', 'GET', admin)).body;
  assert.equal(det1.orders.length, 10);
  assert.equal(det1.pageInfo.orders.total, 13);
  assert.equal(det1.events, undefined);
  const det2 = (await app.request('/api/admin/monitor/ctv/seller?paged=1&only=orders&after=' + encodeURIComponent(det1.orders.at(-1).id), 'GET', admin)).body;
  assert.equal(det2.orders.length, 3);
  assert.equal(det2.pageInfo.orders.more, false);

  const { context, state } = createClient();
  state.user = { id: 'seller', name: 'Seller', role: 'ctv', balance: 50000 };
  state.orders = [{ id: 'w1', remoteOrderId: 77, category: 'weather_buff', summary: 'Gói 10 lần', totalCnt: 10, completedCnt: 4, sellPrice: 20000, status: 'assigned', isActive: true, weather: { packageQuantity: 10, slots: [], weathers: [], trackUrl: 'https://example.test/t' }, createdAt: '2026-01-01T00:00:00Z' }];
  const histRow = vm.runInContext('renderOrderHistoryTbodyHtml()', context);
  assert.match(histRow, /40%/);
  const btn = vm.runInContext('moreButton({ items: [1,2,3], pageInfo: { items: { more: true, total: 25 } } }, "items")', context);
  assert.match(btn, /Xem thêm \(3\/25\)/);

  // Admin pricing page renders accurate counts on all 3 tabs with pagination controls
  state.user = { id: 'owner', name: 'Owner', role: 'admin' };
  state.adminOverview = {
    ctvs: Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, username: `ctv${i}`, name: `CTV ${i}`, balance: 0 })),
    pageInfo: { ctvs: { total: 15, more: true } },
    stats: { totalCtvCount: 15, ctvRevenue: 0, ctvProfit: 0 },
    settings: { categoryMarkups: {}, categoryMarkupModes: {}, categoryMarkupPercents: {}, packagePriceOverrides: {}, fruitUnitPrices: {} },
  };
  state.pricingCatalog = {
    syncedAt: '2026-01-01T00:00:00Z',
    systemStatus: { buff_tim: true, fruit_by_fruit: true },
    fruitCounts: { all: 154, custom: 3 },
    packageCounts: { buff_tim: 14 },
    pageInfo: { pricing_packages: { total: 14, more: true }, fruit_by_fruit: { total: 154, more: true } },
    catalog: {
      pricing_packages: Array.from({ length: 10 }, (_, i) => ({ id: `buff_tim:${i + 1}`, category: 'buff_tim', giftName: null, pkg: { id: i + 1, quantity: 10, total_price: 5000, _admin: { cost_effective: 3000, profit: 2000 } } })),
      fruit_by_fruit: [{ id: 1, name: 'Nhân sâm', stock_quantity: 50, unit_price: 200, _admin: { cost_unit_price: 150 } }],
    },
  };
  state.adminPricingTab = 'packages';
  const pkgHtml = vm.runInContext('renderAdminPricingPageHtml()', context);
  assert.match(pkgHtml, /154 loại/);
  assert.match(pkgHtml, /14 gói/);
  assert.match(pkgHtml, /Tải thêm CTV \(10\/15\)/);
  assert.match(pkgHtml, /Xem thêm \(10\/14\)/);

  state.adminPricingTab = 'categories';
  const catHtml = vm.runInContext('renderAdminPricingPageHtml()', context);
  assert.match(catHtml, /154 loại/);

  const ctvHtml = vm.runInContext('renderAdminCtvPageHtml()', context);
  assert.match(ctvHtml, /15 CTV/);
  assert.match(ctvHtml, /Xem thêm \(10\/15\)/);
});

test('split fruit/coin flags enforce source order availability for both Admin and CTV and track dual fruit/coin stats', async t => {
  let coinFlag = false;
  let fruitFlag = true;
  let taskFlag = true;
  const createdPayloads = [];
  const requestedSettingsKeys = [];
  const baseSource = financeSource();

  const server = await startTestServer(t, async (url, options = {}) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/settings') {
      const keys = (searchParams.get('keys') || '').split(',').filter(Boolean);
      requestedSettingsKeys.push(...keys);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            is_send_task: taskFlag,
            is_send_fruitorder: coinFlag || fruitFlag,
            is_send_fruitorder_coin: coinFlag,
            is_send_fruitorder_fruit: fruitFlag,
            min_coin_per_fruit: 400000,
            max_coin_for_fruit_order: 600000,
            max_fruits_per_customer_per_day: 30,
          },
        }),
      };
    }
    if (pathname === '/api/fruit-coin-orders' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      createdPayloads.push(body);
      const id = 700 + createdPayloads.length;
      const totalPrice = body.type === 'by_fruit' ? 1300 : 10000;
      const totalCnt = body.type === 'by_fruit' ? body.total_cnt : 1000;
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id, type: body.type, total_price: totalPrice, total_cnt: totalCnt, status: 'pending', is_active: true } }) };
    }
    if (pathname === '/api/fruit-coin-orders') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: { data: [], total: 0, last_page: 1 },
          summary: {
            total_orders: 97,
            completed_orders: 4,
            active_orders: 72,
            inactive_orders: 21,
            total_fruit_units: 2237,
            completed_fruit_units: 1029,
            active_fruit_units: 1137,
            inactive_fruit_units: 71,
            total_coin_units: 5540000000,
            completed_coin_units: 2503637177,
            active_coin_units: 2680123396,
            inactive_coin_units: 356665289,
          },
        }),
      };
    }
    return baseSource(url, options);
  });

  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const { token: seller } = await prepareBuyer(server);

  // 1. Catalog requests explicit split keys and reflects coin=false, fruit=true for both Admin and CTV
  for (const auth of [admin, seller]) {
    const cat = (await server.request('/api/catalog?refresh=1&scope=fruit_all', 'GET', auth)).body;
    assert.equal(cat.success, true);
    assert.equal(cat.systemStatus.fruit_coin, false);
    assert.equal(cat.systemStatus.fruit_by_fruit, true);
    assert.equal(cat.systemStatus.fruit_any, true);
    assert.equal(cat.hnSettings.min_coin_per_fruit, 400000);
    assert.equal(cat.hnSettings.max_coin_for_fruit_order, 600000);
    assert.equal(cat.hnSettings.max_fruits_per_customer_per_day, 30);
  }
  assert.ok(requestedSettingsKeys.includes('is_send_fruitorder_coin'));
  assert.ok(requestedSettingsKeys.includes('is_send_fruitorder_fruit'));

  // 2. While coin=false & fruit=true: coin order is blocked for BOTH CTV & Admin without debiting or hitting upstream!
  for (const auth of [seller, admin]) {
    const blockedCoin = await server.request('/api/orders/place', 'POST', auth, {
      category: 'fruit_coin',
      customer_id: 101,
      game_profile_id: null,
      coin_price_package_id: 8,
      min_coin_filter: 400000,
      expected_price: 15000,
      idempotency_key: crypto.randomUUID(),
    });
    assert.equal(blockedCoin.status, 400);
    assert.equal(blockedCoin.body.code, 'CATEGORY_INACTIVE');
  }
  assert.equal(createdPayloads.length, 0);
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, 50000);

  // 3. While fruit=true: fruit_by_fruit order succeeds for BOTH CTV and Admin!
  const ctvFruit = await server.request('/api/orders/place', 'POST', seller, {
    category: 'fruit_by_fruit',
    customer_id: 101,
    game_profile_id: null,
    fruit_item_id: 1,
    total_cnt: 10,
    mutation_list: [],
    expected_price: 1700,
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(ctvFruit.status, 200);
  assert.equal(ctvFruit.body.success, true);
  assert.equal(ctvFruit.body.userBalance, 48300);

  const adminFruit = await server.request('/api/orders/place', 'POST', admin, {
    category: 'fruit_by_fruit',
    customer_id: 101,
    game_profile_id: null,
    fruit_item_id: 1,
    total_cnt: 10,
    mutation_list: [],
    expected_price: 1700,
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(adminFruit.status, 200);
  assert.equal(createdPayloads.length, 2);
  assert.equal(createdPayloads[0].type, 'by_fruit');

  // 4. Flip flags (coin=true, fruit=false): fruit_by_fruit is blocked while fruit_coin succeeds!
  coinFlag = true;
  fruitFlag = false;
  const blockedFruit = await server.request('/api/orders/place', 'POST', seller, {
    category: 'fruit_by_fruit',
    customer_id: 101,
    game_profile_id: null,
    fruit_item_id: 1,
    total_cnt: 10,
    mutation_list: [],
    expected_price: 1700,
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(blockedFruit.status, 400);
  assert.equal(blockedFruit.body.code, 'CATEGORY_INACTIVE');

  const allowedCoin = await server.request('/api/orders/place', 'POST', seller, {
    category: 'fruit_coin',
    customer_id: 101,
    game_profile_id: null,
    coin_price_package_id: 8,
    min_coin_filter: 400000,
    expected_price: 15000,
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(allowedCoin.status, 200);
  assert.equal(allowedCoin.body.userBalance, 33300);

  // 5. GET /api/orders?paged=1&category=fruit_all separates fruit and coin stats for CTV and passes remoteSummaries for Admin
  const ctvOrders = (await server.request('/api/orders?paged=1&category=fruit_all', 'GET', seller)).body;
  assert.equal(ctvOrders.orderStats.total_fruit_units, 10);
  assert.equal(ctvOrders.orderStats.active_fruit_units, 10);
  assert.equal(ctvOrders.orderStats.total_coin_units, 1000);
  assert.equal(ctvOrders.orderStats.active_coin_units, 1000);
  const admOrders = (await server.request('/api/orders?paged=1&category=fruit_all', 'GET', admin)).body;
  assert.equal(admOrders.remoteSummaries.fruit_coin.total_fruit_units, 2237);
  assert.equal(admOrders.remoteSummaries.fruit_coin.total_coin_units, 5540000000);

  // 6. Global is_send_task=false blocks both
  taskFlag = false;
  const blockedAll = await server.request('/api/orders/place', 'POST', seller, {
    category: 'fruit_coin',
    customer_id: 101,
    game_profile_id: null,
    coin_price_package_id: 8,
    min_coin_filter: 400000,
    expected_price: 15000,
    idempotency_key: crypto.randomUUID(),
  });
  assert.equal(blockedAll.status, 400);
  assert.equal(blockedAll.body.code, 'CATEGORY_INACTIVE');
});

test('fruit client UI renders dual coin/fruit status chips, sidebar dot, notes, and auto-selects active order tab for Admin and CTV', async () => {
  for (const role of ['admin', 'ctv']) {
    const { context, state, element } = createClient();
    state.user = { role, balance: 50000, name: role === 'admin' ? 'Admin' : 'CTV' };
    const dotClasses = new Map();
    const dotEl = element('dot_fruit_coin');
    dotEl.classList = {
      remove(c) { dotClasses.delete(c); },
      toggle(c, force) { if (force) dotClasses.add(c); else dotClasses.delete(c); },
    };

    const catalogPayload = {
      syncedAt: '2026-11-28T17:00:00Z',
      systemStatus: { fruit_coin: false, fruit_by_fruit: true, fruit_any: true, buff_tim: true },
      hnSettings: { min_coin_per_fruit: 400000, max_coin_for_fruit_order: 600000, max_fruits_per_customer_per_day: 30 },
      processingRates: { fruit_order: { assigned_rate: 4.6, completed_rate: 1.2, cooldown_second: 180 } },
      coinTiers: [{ min_coin: 400000, markup_percent: 0, quantity: 1000000, is_default: true }],
      catalog: {
        fruit_coin: [],
        fruit_by_fruit: [{ id: 1, name: 'Nhân sâm', unit_price: 170, stock_quantity: 50, mutation_prices: [{ mutation_key: 1, mutation_name: 'Ánh vàng', mutation_color: '#fac42d', unit_price: 1040 }] }],
      },
    };
    state.catalogData = catalogPayload;
    if (role === 'admin') {
      state.remoteSummaries = {
        fruit_coin: {
          total_orders: 97, completed_orders: 4, active_orders: 72, inactive_orders: 21,
          total_fruit_units: 2237, completed_fruit_units: 1029, active_fruit_units: 1137, inactive_fruit_units: 71,
          total_coin_units: 5540000000, completed_coin_units: 2503637177, active_coin_units: 2680123396, inactive_coin_units: 356665289,
        },
      };
    }

    context.applyCatalogSideEffects(catalogPayload);
    assert.equal(dotClasses.has('is-off'), false);
    assert.match(dotEl.title, /Gửi xu: Không hoạt động/);
    assert.match(dotEl.title, /Gửi trái cây: Đang hoạt động/);

    const pageHtml = context.renderOrderCategoryPageHtml('fruit_coin');
    assert.match(pageHtml, /Gửi xu · Không hoạt động/);
    assert.match(pageHtml, /Gửi trái cây · Đang hoạt động/);
    assert.match(pageHtml, /Đơn xu không gửi Sâm/);
    assert.match(pageHtml, /400k/);
    assert.match(pageHtml, /600k/);
    assert.match(pageHtml, /30/);
    assert.doesNotMatch(pageHtml, /btnViewCategoryPrices/);
    if (role === 'admin') {
      assert.match(pageHtml, /5B540M/);
      assert.match(pageHtml, /1\.029|1,029/);
    }

    const dashHtml = context.renderDashboardOverviewHtml();
    assert.match(dashHtml, /Gửi xu: Tạm ngưng/);
    assert.match(dashHtml, /Gửi trái cây: Hoạt động/);

    // Opening create order modal auto-picks fruit_by_fruit when coin is OFF and fruit is ON
    context.loadCatalog = async () => true;
    context.triggerModalFruitPreview = () => {};
    Object.assign(element('appModalBody'), { querySelectorAll: () => [], querySelector: () => null });
    await context.openCreateOrderModal('fruit_coin');
    assert.equal(state.modalOrder.fruitOrderType, 'by_fruit');
    assert.equal(state.modalOrder.category, 'fruit_by_fruit');
    assert.match(element('appModalBody').innerHTML, /id="btnModalSaveOrder"\s*>/);

    // Switching to specify mode with 0 mutations disables submit
    state.modalOrder.fruit_variant_mode = 'specify';
    state.modalOrder.fruit_mutation_list = [];
    context.renderCreateOrderModalBody();
    assert.match(element('appModalBody').innerHTML, /id="btnModalSaveOrder"[^>]*disabled/);

    // Switching to inactive by_coin mode shows warning and disables submit
    state.modalOrder.fruitOrderType = 'by_coin';
    state.modalOrder.category = 'fruit_coin';
    context.renderCreateOrderModalBody();
    assert.match(element('appModalBody').innerHTML, /Gửi xu nông trại/);
    assert.match(element('appModalBody').innerHTML, /id="btnModalSaveOrder"[^>]*disabled/);
  }
});

test('DDoS shield keeps /api/health and logged-in sessions alive, drops unknown paths with 0-byte 404, caches immutable bundles, and enforces unauth egress cap', async t => {
  const server = await startTestServer(t, financeSource(), {
    env: { RENDER: 'true', UNAUTH_EGRESS_CAP_BYTES: '120000' },
  });

  // 1. Versioned bundle URLs are immutable; images are cached in RAM with ETag 304
  const rootRes = await fetch(`${server.base}/`, { headers: { 'CF-Connecting-IP': '198.51.100.10' } });
  assert.equal(rootRes.status, 200);
  const html = await rootRes.text();
  const jsMatch = html.match(/\/assets\/ebongiu\.bundle\.js\?v=[a-f0-9]+/);
  assert.ok(jsMatch, 'Expected versioned bundle JS URL in index.html');
  const jsRes = await fetch(`${server.base}${jsMatch[0]}`, { headers: { 'CF-Connecting-IP': '198.51.100.10' } });
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('cache-control'), /immutable/);

  // 2. Random unknown non-root paths return 0-byte 404 (no 11KB HTML cache-busting amplification)
  const junk = await fetch(`${server.base}/random-ddos-path-${Date.now()}`, { headers: { 'CF-Connecting-IP': '198.51.100.11' } });
  assert.equal(junk.status, 404);
  assert.equal((await junk.text()).length, 0);

  // 3. Log in a CTV from IP 198.51.100.20, then trigger IP temp-ban on the SAME IP via scanner probes
  const loginRes = await fetch(`${server.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.20' },
    body: JSON.stringify({ identifier: 'seller', password: 'seller-test-password' }),
  });
  const loginBody = await loginRes.json();
  assert.equal(loginRes.status, 200);
  const ctvToken = loginBody.token;

  let scannerBanned = false;
  for (let i = 0; i < 10; i++) {
    const r = await fetch(`${server.base}/wp-login.php?i=${i}`, { headers: { 'CF-Connecting-IP': '198.51.100.20' } });
    if (r.status === 429) {
      scannerBanned = true;
      assert.equal((await r.text()).length, 0, 'Banned non-API flood must drop with 0-byte body');
    }
  }
  assert.equal(scannerBanned, true);

  // Even while IP is banned, /api/health ALWAYS returns 200 immediately (zero Render health-check timeout)
  const healthDuringBan = await fetch(`${server.base}/api/health`, { headers: { 'CF-Connecting-IP': '198.51.100.20' } });
  assert.equal(healthDuringBan.status, 200);
  const healthHead = await fetch(`${server.base}/api/health`, { method: 'HEAD', headers: { 'CF-Connecting-IP': '198.51.100.20' } });
  assert.equal(healthHead.status, 200);

  // Even while IP is banned, logged-in CTV with valid Bearer token keeps working smoothly
  const meDuringBan = await fetch(`${server.base}/api/auth/me`, {
    headers: { Authorization: `Bearer ${ctvToken}`, 'CF-Connecting-IP': '198.51.100.20' },
  });
  assert.equal(meDuringBan.status, 200);

  // 4. Unauthenticated image flood hits global egress circuit breaker with 0-byte 429
  let imgHit = null;
  for (let i = 0; i < 4; i++) {
    imgHit = await fetch(`${server.base}/kitty-shop.jpg`, { headers: { 'CF-Connecting-IP': `198.51.100.${30 + i}` } });
    if (imgHit.status === 429) break;
    await imgHit.arrayBuffer();
  }
  assert.equal(imgHit.status, 429, 'Expected repeated unauth image fetches to trip tight 120KB test egress cap');
  assert.equal((await imgHit.text()).length, 0);

  // Health check and authenticated session STILL succeed even when unauth egress breaker is tripped
  assert.equal((await fetch(`${server.base}/api/health`)).status, 200);
  assert.equal((await fetch(`${server.base}/api/auth/me`, { headers: { Authorization: `Bearer ${ctvToken}` } })).status, 200);
});

test('weekly accounting isolates current Monday-Sunday VN week from prior week across overview, monitor, and settlements', async t => {
  // Compute exact current Monday 00:00 VN (UTC+7) so test stays deterministic on any date
  const VN = 7 * 60 * 60 * 1000;
  const vnNow = new Date(Date.now() + VN);
  const offsetMon = (vnNow.getUTCDay() + 6) % 7;
  const monVnMs = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate() - offsetMon);
  const monUtcMs = monVnMs - VN;
  const prevMonStr = new Date(monVnMs - 7 * 86400 * 1000).toISOString().slice(0, 10);
  const curMonStr = new Date(monVnMs).toISOString().slice(0, 10);

  const lastWeekIso = new Date(monUtcMs - 1000).toISOString(); // Sunday 23:59:59 VN
  const thisWeekIso = new Date(monUtcMs + 1000).toISOString(); // Monday 00:00:01 VN

  const server = await startTestServer(t, async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/seller-settlements') {
      const ws = u.searchParams.get('week_start');
      return { ok: true, status: 200, json: async () => ({ data: { weekly_limit: { limit: 50000000, spent: ws === curMonStr ? 10000 : 500000, remaining: 49990000 } } }) };
    }
    return financeSource()(url, {});
  }, {
    seed(data) {
      data.localOrders.push(
        { id: 'ord-prev', remoteOrderId: 1, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'Old', sellPrice: 550000, costPrice: 500000, markupAmount: 50000, status: 'completed', isActive: false, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, createdAt: lastWeekIso },
        { id: 'ord-cur', remoteOrderId: 2, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'New', sellPrice: 12000, costPrice: 10000, markupAmount: 2000, status: 'pending', isActive: true, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, createdAt: thisWeekIso },
        { id: 'ord-cur-cancelled', remoteOrderId: 3, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'Refunded', sellPrice: 8000, costPrice: 6000, refundedAmount: 8000, sourceRefunded: 6000, markupAmount: 2000, status: 'cancelled', isActive: false, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, createdAt: thisWeekIso }
      );
      data.transactions.push(
        { id: 'tx-prev', userId: 'seller', userName: 'Seller', type: 'order_debit', amount: -550000, balanceAfter: 50000, note: 'Old week', createdAt: lastWeekIso },
        { id: 'tx-cur', userId: 'seller', userName: 'Seller', type: 'order_debit', amount: -12000, balanceAfter: 38000, note: 'New week', createdAt: thisWeekIso }
      );
    },
  });

  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const seller = (await server.login('seller', 'seller-test-password')).body.token;

  // 1. Overview defaults to current week (only 12,000 revenue / 2,000 profit / 1 order) while preserving all-time totals
  const ovCur = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(ovCur.stats.weekStart, curMonStr);
  assert.equal(ovCur.stats.weekCtvRevenue, 12000);
  assert.equal(ovCur.stats.weekCtvProfit, 2000);
  assert.equal(ovCur.stats.weekCtvOrders, 1);
  assert.equal(ovCur.stats.ctvRevenue, 562000);
  assert.equal(ovCur.ctvs[0].weekOrders, 1);
  assert.equal(ovCur.ctvs[0].weekSpent, 12000);
  assert.equal(ovCur.ctvs[0].weekProfit, 2000);
  assert.equal(ovCur.ctvs[0].totalSpent, 562000);

  // 2. Overview for previous week returns exact previous-week figures (550,000 / 50,000)
  const ovPrev = (await server.request(`/api/admin/overview?week_start=${prevMonStr}`, 'GET', admin)).body;
  assert.equal(ovPrev.stats.weekStart, prevMonStr);
  assert.equal(ovPrev.stats.weekCtvRevenue, 550000);
  assert.equal(ovPrev.stats.weekCtvProfit, 50000);
  assert.equal(ovPrev.stats.weekCtvOrders, 1);

  // 3. Monitor & per-CTV detail report exact weekly numbers
  const mon = (await server.request('/api/admin/monitor', 'GET', admin)).body;
  assert.equal(mon.weekSummary.ctvSell, 12000);
  assert.equal(mon.weekSummary.ctvProfit, 2000);
  assert.equal(mon.weekSummary.orderCount, 1);
  assert.equal(mon.ctvs[0].weekSell, 12000);
  assert.equal(mon.ctvs[0].weekOrderCount, 1);

  const det = (await server.request('/api/admin/monitor/ctv/seller', 'GET', admin)).body;
  assert.equal(det.summary.weekSell, 12000);
  assert.equal(det.summary.weekProfit, 2000);
  assert.equal(det.summary.weekOrderCount, 1);

  // 4. Settlements with week_only=1 filters transactions & weekly totals strictly to selected week
  const settleAdmin = (await server.request('/api/settlements?paged=1&week_only=1', 'GET', admin)).body;
  assert.equal(settleAdmin.weekStart, curMonStr);
  assert.equal(settleAdmin.weekSummary.ctvRevenue, 12000);
  assert.equal(settleAdmin.weekSummary.ctvProfit, 2000);
  assert.deepEqual(settleAdmin.transactions.map(x => x.id), ['tx-cur']);

  const settleCtvPrev = (await server.request(`/api/settlements?paged=1&week_only=1&week_start=${prevMonStr}`, 'GET', seller)).body;
  assert.equal(settleCtvPrev.weekStart, prevMonStr);
  assert.equal(settleCtvPrev.weekSummary.orderCount, 1);
  assert.equal(settleCtvPrev.weekSummary.totalSpent, 550000);
  assert.deepEqual(settleCtvPrev.transactions.map(x => x.id), ['tx-prev']);
});

test('15-day order / 30-day wallet auto-retention rolls up into archivedStats + 12-week weeklyArchive while preserving exact balances, weekly reports, and CTV isolation', async t => {
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const oldOrderIso = new Date(now - 18 * DAY).toISOString();      // 18d ago (> 15d -> order & order_debit pruned; wallet tx kept!)
  const oldWalletIso = new Date(now - 35 * DAY).toISOString();     // 35d ago (> 30d -> wallet topup/deduct & order pruned, within 12 weeks -> in weeklyArchive!)
  const ancientIso = new Date(now - 105 * DAY).toISOString();      // 105d ago (> 12 weeks -> trimmed from weeklyArchive, preserved in archivedStats!)
  const recentIso = new Date(now - 12 * DAY).toISOString();        // 12d ago (< 15d -> kept!)

  const toVnWeekStart = (iso) => {
    const vn = new Date(Date.parse(iso) + 7 * 3600 * 1000);
    const offset = (vn.getUTCDay() + 6) % 7;
    return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate() - offset)).toISOString().slice(0, 10);
  };
  const oldOrderWeek = toVnWeekStart(oldOrderIso);
  const oldWalletWeek = toVnWeekStart(oldWalletIso);
  const ancientWeek = toVnWeekStart(ancientIso);

  const server = await startTestServer(t, financeSource(), {
    seed(data) {
      data.localOrders.push(
        // PRUNED (18d old, completed) -> 10,000 sell / 8,000 cost / +2,000 profit rolled into archivedStats & weeklyArchive[oldOrderWeek]
        { id: 'old-done', intentId: 'int-old-done', remoteOrderId: 11, category: 'buff_tim', sellPrice: 10000, costPrice: 8000, status: 'completed', placedBy: { id: 'seller', role: 'ctv' }, createdAt: oldOrderIso },
        // PRUNED (35d old, completed) -> 20,000 sell / 15,000 cost / +5,000 profit rolled into archivedStats & weeklyArchive[oldWalletWeek]
        { id: 'old-done-35d', intentId: 'int-old-35d', remoteOrderId: 16, category: 'buff_tim', sellPrice: 20000, costPrice: 15000, status: 'completed', placedBy: { id: 'seller', role: 'ctv' }, createdAt: oldWalletIso },
        // PRUNED (105d old, completed) -> 30,000 sell / 24,000 cost / +6,000 profit rolled into archivedStats ONLY (trimmed from 12-week weeklyArchive!)
        { id: 'ancient-done', intentId: 'int-ancient', remoteOrderId: 17, category: 'buff_tim', sellPrice: 30000, costPrice: 24000, status: 'completed', placedBy: { id: 'seller', role: 'ctv' }, createdAt: ancientIso },
        // PRUNED (18d old, cancelled & fully refunded -> 0 net revenue/profit)
        { id: 'old-cancel-refunded', remoteOrderId: 12, category: 'buff_tim', sellPrice: 10000, costPrice: 8000, refundedAmount: 10000, sourceRefunded: 8000, status: 'cancelled', placedBy: { id: 'seller', role: 'ctv' }, createdAt: oldOrderIso },
        // KEPT (18d old, STILL pending/running!)
        { id: 'old-running', intentId: 'int-old-run', remoteOrderId: 13, category: 'buff_tim', sellPrice: 10000, costPrice: 8000, status: 'pending', isActive: true, placedBy: { id: 'seller', role: 'ctv' }, createdAt: oldOrderIso },
        // KEPT (18d old, cancelled but NOT yet refunded!)
        { id: 'old-cancel-unrefunded', remoteOrderId: 14, category: 'buff_tim', sellPrice: 10000, costPrice: 8000, refundedAmount: 0, status: 'cancelled', refundPending: true, placedBy: { id: 'seller', role: 'ctv' }, createdAt: oldOrderIso },
        // KEPT (12d old, within 15 days!)
        { id: 'recent-done', intentId: 'int-recent', remoteOrderId: 15, category: 'buff_tim', sellPrice: 10000, costPrice: 8000, status: 'completed', placedBy: { id: 'seller', role: 'ctv' }, createdAt: recentIso }
      );
      data.orderIntents = [
        { id: 'int-old-done', userId: 'seller', status: 'completed', createdAt: oldOrderIso },
        { id: 'int-old-35d', userId: 'seller', status: 'completed', createdAt: oldWalletIso },
        { id: 'int-ancient', userId: 'seller', status: 'completed', createdAt: ancientIso },
        { id: 'int-old-run', userId: 'seller', status: 'completed', createdAt: oldOrderIso }, // linked to kept order!
        { id: 'int-old-uncertain', userId: 'seller', status: 'uncertain', createdAt: oldOrderIso }, // unresolved!
        { id: 'int-recent', userId: 'seller', status: 'completed', response: { success: true }, createdAt: recentIso },
      ];
      data.transactions.push(
        // PRUNED (35d old > 30d wallet retention -> rolled into archivedStats.totalTopup/totalDeduct & weeklyArchive[oldWalletWeek]!)
        { id: 'tx-wallet-35d-topup', userId: 'seller', type: 'admin_topup', amount: 300000, balanceAfter: 300000, note: 'Nap 35d truoc', createdAt: oldWalletIso },
        { id: 'tx-wallet-35d-deduct', userId: 'seller', type: 'admin_deduct', amount: -25000, balanceAfter: 275000, note: 'Tru 35d truoc', createdAt: oldWalletIso },
        // PRUNED (105d old > 12w -> rolled into archivedStats.totalTopup ONLY, trimmed from weeklyArchive)
        { id: 'tx-wallet-ancient-topup', userId: 'seller', type: 'admin_topup', amount: 100000, balanceAfter: 100000, note: 'Nap rat cu', createdAt: ancientIso },
        // KEPT (18d old <= 30d wallet retention!)
        { id: 'tx-wallet-18d-topup', userId: 'seller', type: 'admin_topup', amount: 500000, balanceAfter: 500000, note: 'Nap 18d truoc', createdAt: oldOrderIso },
        { id: 'tx-wallet-18d-deduct', userId: 'seller', type: 'admin_deduct', amount: -50000, balanceAfter: 450000, note: 'Tru 18d truoc', createdAt: oldOrderIso },
        // PRUNED order debits (> 15d, unlinked)
        { id: 'tx-old-debit', userId: 'seller', type: 'order_debit', intentId: 'int-old-done', amount: -10000, balanceAfter: 440000, note: 'Don cu 18d', createdAt: oldOrderIso },
        { id: 'tx-old-35d-debit', userId: 'seller', type: 'order_debit', intentId: 'int-old-35d', amount: -20000, balanceAfter: 420000, note: 'Don cu 35d', createdAt: oldWalletIso },
        // KEPT order debits (linked to running order or <= 15d)
        { id: 'tx-old-run-debit', userId: 'seller', type: 'order_debit', intentId: 'int-old-run', amount: -10000, balanceAfter: 410000, note: 'Don dang chay', createdAt: oldOrderIso },
        { id: 'tx-recent-debit', userId: 'seller', type: 'order_debit', intentId: 'int-recent', amount: -10000, balanceAfter: 400000, note: 'Don moi 12d', createdAt: recentIso }
      );
      data.auditLog = [
        { id: 'ev-old', actorId: 'seller', action: 'POST /orders/place', createdAt: oldOrderIso },
        { id: 'ev-recent', actorId: 'seller', action: 'POST /orders/place', createdAt: recentIso },
      ];
      data.sessions.expiredTok = { userId: 'seller', createdAt: now - 24 * 60 * 60 * 1000, authVersion: 2 };
    },
  });

  // Accounts & CTV wallet balance untouched
  const sellerObj = server.db.users.find(u => u.id === 'seller');
  assert.equal(sellerObj.balance, 50000);
  assert.ok(server.db.users.find(u => u.id === 'owner'));

  // Only settled >15d orders removed; active/unrefunded/<=15d kept
  assert.deepEqual(Array.from(server.db.localOrders, o => o.id), ['old-running', 'old-cancel-unrefunded', 'recent-done']);

  // Only settled unlinked >15d intents removed; linked/uncertain/<=15d kept (and >2h completed response cache stripped)
  assert.deepEqual(Array.from(server.db.orderIntents, i => i.id), ['int-old-run', 'int-old-uncertain', 'int-recent']);
  assert.equal(server.db.orderIntents.find(i => i.id === 'int-recent').response, undefined);

  // Wallet topup/deduct <=30d kept; wallet topup/deduct >30d pruned; unlinked order_debit >15d pruned; linked/<=15d order_debit kept
  assert.deepEqual(Array.from(server.db.transactions, x => x.id), ['tx-wallet-18d-topup', 'tx-wallet-18d-deduct', 'tx-old-run-debit', 'tx-recent-debit']);

  // 12-week weeklyArchive keeps oldOrderWeek & oldWalletWeek, trims ancientWeek (>12w)!
  assert.ok(server.db.settings.weeklyArchive[oldOrderWeek]);
  assert.ok(server.db.settings.weeklyArchive[oldWalletWeek]);
  assert.equal(server.db.settings.weeklyArchive[ancientWeek], undefined);
  assert.equal(sellerObj.weeklyArchive[ancientWeek], undefined);

  // Old auditLog (>15d) pruned; <=15d kept; expired session removed
  assert.deepEqual(Array.from(server.db.auditLog, e => e.id), ['ev-recent']);
  assert.equal(server.db.sessions.expiredTok, undefined);

  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const seller = (await server.login('seller', 'seller-test-password')).body.token;

  // 1. Cumulative Admin totals include ALL pruned (18d + 35d + 105d = 60,000 / +13,000) + 3 kept (30,000 / +6,000) = 90,000 / +19,000!
  const ovCur = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(ovCur.stats.ctvRevenue, 90000);
  assert.equal(ovCur.stats.ctvProfit, 19000);
  assert.equal(ovCur.ctvs[0].totalOrders, 6);
  assert.equal(ovCur.ctvs[0].totalSpent, 90000);

  // 2. Archived 35-day-old week report stays 100% accurate across overview, monitor, monitor/ctv, and settlements!
  const ov35 = (await server.request(`/api/admin/overview?week_start=${oldWalletWeek}`, 'GET', admin)).body;
  assert.equal(ov35.stats.weekCtvOrders, 1);
  assert.equal(ov35.stats.weekCtvRevenue, 20000);
  assert.equal(ov35.stats.weekCtvProfit, 5000);
  assert.equal(ov35.ctvs[0].weekOrders, 1);
  assert.equal(ov35.ctvs[0].weekSpent, 20000);
  assert.equal(ov35.ctvs[0].weekProfit, 5000);

  const mon35 = (await server.request(`/api/admin/monitor?week_start=${oldWalletWeek}`, 'GET', admin)).body;
  assert.equal(mon35.weekSummary.orderCount, 1);
  assert.equal(mon35.weekSummary.ctvSell, 20000);
  assert.equal(mon35.weekSummary.ctvProfit, 5000);
  assert.equal(mon35.ctvs[0].weekOrderCount, 1);
  assert.equal(mon35.ctvs[0].weekSell, 20000);
  assert.equal(mon35.ctvs[0].weekProfit, 5000);

  const det35 = (await server.request(`/api/admin/monitor/ctv/seller?week_start=${oldWalletWeek}`, 'GET', admin)).body;
  assert.equal(det35.summary.totalTopup, 900000); // 100k (105d) + 300k (35d) + 500k (18d)!
  assert.equal(det35.summary.weekTopup, 300000);  // rolled up from pruned 35d wallet tx!
  assert.equal(det35.summary.weekOrderCount, 1);
  assert.equal(det35.summary.weekSell, 20000);
  assert.equal(det35.summary.weekProfit, 5000);

  const settleAdmin35 = (await server.request(`/api/settlements?paged=1&week_only=1&week_start=${oldWalletWeek}`, 'GET', admin)).body;
  assert.equal(settleAdmin35.weekSummary.ctvOrderCount, 1);
  assert.equal(settleAdmin35.weekSummary.ctvRevenue, 20000);
  assert.equal(settleAdmin35.weekSummary.ctvProfit, 5000);
  assert.equal(settleAdmin35.weekSummary.totalTopup, 300000);
  assert.ok(settleAdmin35.availableWeeks.some(w => w.weekStart === oldWalletWeek));

  // 3. CTV cumulative + archived 35-day-old week report are exact AND never leak internal cost/profit/archive internals!
  const settleCtv35 = (await server.request(`/api/settlements?paged=1&week_only=1&week_start=${oldWalletWeek}`, 'GET', seller)).body;
  assert.equal(settleCtv35.summary.currentBalance, 50000);
  assert.equal(settleCtv35.summary.totalSpent, 50000); // 10k (18d) + 20k (35d) + 10k (running) + 10k (recent)
  assert.equal(settleCtv35.summary.orderCount, 5);     // 3 pruned completed + 2 kept non-cancelled orders
  assert.equal(settleCtv35.weekSummary.orderCount, 1);
  assert.equal(settleCtv35.weekSummary.totalSpent, 20000);
  assert.equal(settleCtv35.weekSummary.totalTopup, 300000);
  assert.equal(settleCtv35.weekSummary.cost, undefined);
  assert.equal(settleCtv35.weekSummary.profit, undefined);

  const ctvMe = (await server.request('/api/auth/me', 'GET', seller)).body;
  assert.equal(ctvMe.user.archivedStats, undefined);
  assert.equal(ctvMe.user.weeklyArchive, undefined);

  // 4. Backup export/import preserves archivedStats + weeklyArchive and strips unsafe keys!
  const exported = (await server.request('/api/admin/backup/export', 'GET', admin)).body.backup;
  exported.settings.weeklyArchive['__proto__'] = { polluted: 1 };
  exported.settings.weeklyArchive['bad-key'] = { orderCount: 999 };
  const imported = await server.request('/api/admin/backup/import', 'POST', admin, { backup: exported });
  assert.equal(imported.status, 200);
  assert.equal(server.db.settings.weeklyArchive['bad-key'], undefined);
  assert.equal(({}).polluted, undefined);
  const ovAfterImport = (await server.request(`/api/admin/overview?week_start=${oldWalletWeek}`, 'GET', admin)).body;
  assert.equal(ovAfterImport.stats.weekCtvProfit, 5000);
  assert.equal(ovAfterImport.stats.ctvProfit, 19000);
});

test('all CTV and Admin order pages cap displayed orders at 20 and reveal contact Admin notice on scroll', () => {
  for (const role of ['ctv', 'admin']) {
    const { context, state } = createClient();
    state.user = { id: role, name: role.toUpperCase(), role, balance: 100000 };
    state.catalogData = { systemStatus: { buff_tim: true }, catalog: { buff_tim: [] } };
    state.orders = Array.from({ length: 28 }, (_, i) => ({
      id: `ord-${i + 1}`,
      remoteOrderId: 1000 + i,
      category: 'buff_tim',
      categoryName: 'Buff Tim',
      summary: `Gói ${i + 1}`,
      customer: { nickname: `Khach ${i + 1}`, suid: String(10000 + i) },
      sellPrice: 15000,
      costPrice: role === 'admin' ? 10000 : undefined,
      markupAmount: role === 'admin' ? 5000 : undefined,
      status: 'completed',
      isActive: false,
      totalCnt: 100,
      completedCnt: 100,
      createdAt: new Date(Date.now() - i * 60000).toISOString(),
    }));

    const catFiltered = context.getFilteredCatOrders('buff_tim');
    assert.equal(catFiltered.length, 20);

    const catHtml = context.renderOrderCategoryPageHtml('buff_tim');
    assert.match(catHtml, /Nếu bạn muốn theo dõi thêm đơn khác, vui lòng .*ấn vào đây/);
    assert.match(catHtml, /https:\/\/zalo\.me\/84911872908/);
    assert.match(catHtml, /id="btnManualReloadOrders"/);
    assert.match(catHtml, /Tải dữ liệu mới/);
    assert.doesNotMatch(catHtml, /Xem thêm đơn/);

    const histRowsHtml = context.renderOrderHistoryTbodyHtml();
    assert.equal((histRowsHtml.match(/<tr>/g) || []).length, 20);

    const histHtml = context.renderOrderHistoryHtml();
    assert.match(histHtml, /Nếu bạn muốn theo dõi thêm đơn khác, vui lòng .*ấn vào đây/);
    assert.match(histHtml, /https:\/\/zalo\.me\/84911872908/);
    assert.match(histHtml, /id="btnManualReloadOrders"/);
    assert.match(histHtml, /Tải dữ liệu mới/);

    assert.equal(state.hasScrolledOrderList, false);
    context.revealOrderLimitNotice();
    assert.equal(state.hasScrolledOrderList, true);
    const scrolledHtml = context.renderOrderCategoryPageHtml('buff_tim');
    assert.match(scrolledHtml, /order-limit-notice is-visible/);
  }
});

test('buff_luot_xem and buff_sao send expect_sale + expect_package_sale_id for active sales and avoid negative profit / review lockouts', async t => {
  const standardSource = financeSource();
  const creates = [];
  const server = await startTestServer(t, async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    let body;
    if (pathname === '/api/settings') {
      body = { data: { is_send_task: true, is_send_buffluotxemorder: true, is_send_buffsaoorder: true } };
    } else if (pathname === '/api/buff-luot-xem-price-packages' && searchParams.get('active') === '1') {
      body = {
        data: [
          {
            id: 11,
            quantity: 100000,
            total_price: 300000,
            original_price: 300000,
            effective_price: 100000,
            is_active: true,
            is_on_sale: true,
            sale: { id: 3, sale_price: 100000, slots_total: 15, slots_used: 10, slots_remaining: 5, status: 'active' },
            sales: [
              { id: 3, sale_price: 100000, slots_total: 15, slots_used: 10, slots_remaining: 5, status: 'active' },
              { id: 2, sale_price: 200000, slots_total: 100, slots_used: 0, slots_remaining: 100, status: 'active' },
            ],
          },
          {
            id: 12,
            quantity: 50000,
            total_price: 250000,
            original_price: 250000,
            effective_price: 90000, // stale effective_price when first sale has 0 slots left
            is_active: true,
            is_on_sale: true,
            sale: { id: 9, sale_price: 90000, slots_total: 10, slots_used: 10, slots_remaining: 0, status: 'active' },
            sales: [
              { id: 9, sale_price: 90000, slots_total: 10, slots_used: 10, slots_remaining: 0, status: 'active' },
              { id: 10, sale_price: 150000, slots_total: 50, slots_used: 1, slots_remaining: 49, status: 'active' },
            ],
          },
        ],
      };
    } else if (pathname === '/api/buff-sao-price-packages' && searchParams.get('active') === '1') {
      body = {
        data: [
          {
            id: 5,
            quantity: 50000,
            total_price: 60000,
            original_price: 60000,
            effective_price: 40000,
            is_active: true,
            is_on_sale: true,
            sale: { id: 77, sale_price: 40000, slots_total: 20, slots_used: 2, slots_remaining: 18, status: 'active' },
          },
        ],
      };
    } else if (pathname === '/api/buff-luot-xem-orders' && options.method === 'POST') {
      const sent = JSON.parse(options.body);
      creates.push({ path: pathname, sent });
      // Mimic HoanNguyen real billing: full price unless expect_sale + valid expect_package_sale_id are sent!
      const billed = sent.price_package_id === 11
        ? (sent.expect_sale && sent.expect_package_sale_id === 3 ? 100000 : 300000)
        : (sent.expect_sale && sent.expect_package_sale_id === 10 ? 150000 : 250000);
      body = { success: true, data: { id: 900 + creates.length, total_price: billed, package_sale_id: sent.expect_package_sale_id } };
    } else if (pathname === '/api/buff-sao-orders' && options.method === 'POST') {
      const sent = JSON.parse(options.body);
      creates.push({ path: pathname, sent });
      const billed = sent.expect_sale && sent.expect_package_sale_id === 77 ? 40000 : 60000;
      body = { success: true, data: { id: 800 + creates.length, total_price: billed, package_sale_id: sent.expect_package_sale_id } };
    } else {
      return standardSource(url, options);
    }
    return { ok: true, status: 200, json: async () => body };
  }, {
    seed: data => {
      data.users.find(u => u.id === 'seller').balance = 500000;
      data.settings.categoryMarkups = { ...data.settings.categoryMarkups, buff_luot_xem: 1, buff_sao: 2000 };
    },
  });

  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const { token, payload } = await prepareBuyer(server);

  const viewsCat = (await server.request('/api/catalog?scope=buff_luot_xem', 'GET', token)).body;
  assert.equal(viewsCat.catalog.buff_luot_xem[0].total_price, 100001);
  assert.equal(viewsCat.catalog.buff_luot_xem[0].is_on_sale, true);
  // Multi-sale fallback uses active sale #10 (150000 + 1 = 150001), NOT stale effective_price 90000!
  assert.equal(viewsCat.catalog.buff_luot_xem[1].total_price, 150001);
  assert.equal(viewsCat.catalog.buff_luot_xem[1].sale.id, 10);

  const placedViews = (await server.request('/api/orders/place', 'POST', token, {
    ...payload, category: 'buff_luot_xem', price_package_id: 11, expect_sale: true, expected_price: 100001, idempotency_key: crypto.randomUUID(),
  })).body;
  assert.equal(placedViews.success, true);
  assert.equal(placedViews.order.requiresReview, false);

  const placedFallback = (await server.request('/api/orders/place', 'POST', token, {
    ...payload, category: 'buff_luot_xem', price_package_id: 12, expect_sale: true, expected_price: 150001, idempotency_key: crypto.randomUUID(),
  })).body;
  assert.equal(placedFallback.success, true);
  assert.equal(placedFallback.order.requiresReview, false);

  const placedSao = (await server.request('/api/orders/place', 'POST', token, {
    ...payload, category: 'buff_sao', price_package_id: 5, expect_sale: true, expected_price: 42000, idempotency_key: crypto.randomUUID(),
  })).body;
  assert.equal(placedSao.success, true);
  assert.equal(placedSao.order.requiresReview, false);

  assert.equal(creates[0].sent.expect_sale, true);
  assert.equal(creates[0].sent.expect_package_sale_id, 3);
  assert.equal(creates[1].sent.expect_sale, true);
  assert.equal(creates[1].sent.expect_package_sale_id, 10);
  assert.equal(creates[2].sent.expect_sale, true);
  assert.equal(creates[2].sent.expect_package_sale_id, 77);

  // Positive profit, zero pending reviews, CTV remains completely unblocked!
  const ov = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(ov.stats.weekCtvProfit, 2002);
  assert.equal(ov.stats.pendingReviewTotal, 0);
  assert.equal(ov.ctvs[0].pendingReviewCount, 0);
  const me = (await server.request('/api/auth/me', 'GET', token)).body;
  assert.equal(me.user.pendingReviewCount, 0);
});

test('pending review status surfaces on overview, monitor, and /api/auth/me; acknowledging with optional cost adjustment and order sync keep profit accurate', async t => {
  let remoteCost = 30000;
  const standardSource = financeSource(async () => ({ success: true, data: { id: 601, total_price: 30000 } }));
  const server = await startTestServer(t, async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/buff-tim-orders' && (!options?.method || options.method === 'GET')) {
      return { ok: true, status: 200, json: async () => ({ data: { data: [{ id: 601, total_cnt: 1000, total_price: remoteCost, status: 'assigned', is_active: true }] } }) };
    }
    return standardSource(url, options);
  });

  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const { token, payload } = await prepareBuyer(server);

  const placed = await server.request('/api/orders/place', 'POST', token, payload);
  assert.equal(placed.status, 200);
  assert.equal(placed.body.order.requiresReview, true);

  // /api/auth/me, /api/admin/overview, and /api/admin/monitor all expose pendingReviewCount & actualCost
  const meBlocked = (await server.request('/api/auth/me', 'GET', token)).body;
  assert.equal(meBlocked.user.pendingReviewCount, 1);

  const ovBlocked = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(ovBlocked.stats.pendingReviewTotal, 1);
  assert.equal(ovBlocked.stats.pendingReviewCtvCount, 1);
  assert.equal(ovBlocked.ctvs[0].pendingReviewCount, 1);
  assert.equal(ovBlocked.ctvs[0].weekProfit, -15000);

  const monBlocked = (await server.request('/api/admin/monitor', 'GET', admin)).body;
  assert.equal(monBlocked.ctvs[0].pendingReviewCount, 1);
  assert.equal(monBlocked.intents[0].actualCost, 30000);
  assert.equal(monBlocked.intents[0].remoteOrderId, 601);

  // 1. Before manual override, GET /api/orders syncs remote total_price adjustment automatically
  remoteCost = 28000;
  await server.request('/api/orders?refresh=1', 'GET', admin);
  const ovSynced = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(ovSynced.ctvs[0].weekProfit, -13000);

  // 2. Admin acknowledges without custom cost -> unblocks CTV, keeps order cost
  const ack = await server.request(`/api/admin/intents/${monBlocked.intents[0].id}/acknowledge`, 'POST', admin, {
    confirmed: true,
    note: 'Acknowledged cost mismatch on #601 to unblock CTV.',
  });
  assert.equal(ack.status, 200);

  const meUnblocked = (await server.request('/api/auth/me', 'GET', token)).body;
  assert.equal(meUnblocked.user.pendingReviewCount, 0);

  // 3. CTV cannot call PUT /api/admin/orders/:id/cost (403); Admin adjusts cost to 10000 -> heals profit AND stays locked against stale remote 28000!
  const orderId = placed.body.order.id;
  const ctvEdit = await server.request(`/api/admin/orders/${orderId}/cost`, 'PUT', token, { costPrice: 10000 });
  assert.equal(ctvEdit.status, 403);

  const adminEdit = await server.request(`/api/admin/orders/${orderId}/cost`, 'PUT', admin, {
    costPrice: 10000,
    note: 'Corrected to 10000 sale cost',
    clearReview: true,
  });
  assert.equal(adminEdit.status, 200);
  assert.equal(adminEdit.body.order.markupAmount, 5000);

  const ovHealed = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(ovHealed.stats.pendingReviewTotal, 0);
  assert.equal(ovHealed.ctvs[0].pendingReviewCount, 0);
  assert.equal(ovHealed.ctvs[0].weekProfit, 5000);

  // Subsequent GET /api/orders must NOT overwrite Admin's manually adjusted cost back to stale remote 28000!
  await server.request('/api/orders?refresh=1', 'GET', admin);
  const ovStillHealed = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(ovStillHealed.ctvs[0].weekProfit, 5000);
});

test('notify-update forces mandatory cache-busted F5 for logged-in and returning unlogged-in CTVs without looping or reloading Admin', async t => {
  const server = await startTestServer(t, financeSource());
  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const notify = await server.request('/api/admin/notify-update', 'POST', admin);
  assert.equal(notify.status, 200);
  const ver = notify.body.updateVersion;
  assert.ok(ver > 0);

  // Server bypasses ETag 304 and forces no-store on /?_u=<ver> so CDN/browser cache never serves stale HTML
  const freshRes = await fetch(`${server.base}/?_u=${ver}`);
  assert.equal(freshRes.status, 200);
  assert.equal(freshRes.headers.get('cache-control'), 'no-store');
  const etag = freshRes.headers.get('etag');
  if (etag) {
    const secondForced = await fetch(`${server.base}/?_u=${ver}`, { headers: { 'If-None-Match': etag } });
    assert.equal(secondForced.status, 200);
  }

  // Client-side: verify returning unlogged-in CTV triggers forced F5 once, persists version, never loops, defers mid-order, and skips Admin
  const makeLocalStorage = () => {
    const map = new Map();
    return {
      map,
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k),
    };
  };

  const ls = makeLocalStorage();
  const replaced = [];
  let reloaded = 0;
  const { context, state } = createClient(async url => {
    if (url === '/api/ping') return { status: 200, ok: true, json: async () => ({ ok: true, updateVersion: ver }) };
    return { status: 200, ok: true, json: async () => ({ success: true }) };
  });
  context.localStorage = ls;
  context.URL = URL;
  context.window = {
    location: {
      href: 'https://ebongiu.example/',
      replace: u => replaced.push(u),
      reload: () => { reloaded += 1; },
    },
  };
  context.setTimeout = fn => fn();

  // 1. Unlogged-in CTV opens site after Admin clicked notify-update -> auto-F5 with ?_u=<ver>
  assert.equal(await context.checkForForcedUpdateOnBoot(), true);
  assert.equal(replaced.length, 1);
  assert.match(replaced[0], new RegExp(`_u=${ver}`));
  assert.equal(ls.getItem('ebongiu_applied_update_ver'), String(ver));

  // 2. After reload completes, same updateVersion does NOT reload again (zero infinite loop!)
  assert.equal(await context.checkForForcedUpdateOnBoot(), false);
  assert.equal(replaced.length, 1);

  // 3. Admin NEVER gets auto-reloaded even when remote version is higher
  state.user = { id: 'owner', role: 'admin' };
  assert.equal(context.triggerForcedCtvReload(ver + 10), false);
  assert.equal(replaced.length, 1);
  assert.equal(ls.getItem('ebongiu_applied_update_ver'), String(ver + 10));

  // 4. Logged-in CTV mid-order defers F5 until submittingOrder is false
  state.user = { id: 'seller', role: 'ctv' };
  state.submittingOrder = true;
  assert.equal(context.triggerForcedCtvReload(ver + 20), true);
  assert.equal(replaced.length, 1); // still deferred while POST is in flight
  state.submittingOrder = false;
  assert.equal(context.triggerForcedCtvReload(ver + 20), true);
  assert.equal(replaced.length, 2);
  assert.match(replaced[1], new RegExp(`_u=${ver + 20}`));
  assert.equal(reloaded, 0);
});

test('buff_sao supports separate Sale and Base package selections, exact saleId checkout, and clean fallback when sale slots expire', async t => {
  const standardSource = financeSource();
  const creates = [];
  let saleSlots = 4;
  let rejectSaleUpstream = false;
  const server = await startTestServer(t, async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/settings') {
      return { ok: true, status: 200, json: async () => ({ data: { is_send_task: true, is_send_buffsaoorder: true } }) };
    }
    if (pathname === '/api/buff-sao-price-packages' && searchParams.get('active') === '1') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 2, quantity: 10000, total_price: 15000, original_price: 15000, effective_price: 15000, is_active: true, is_on_sale: false, sale: null, sales: [] },
            {
              id: 3,
              quantity: 100000,
              total_price: 100000,
              original_price: 100000,
              effective_price: saleSlots > 0 ? 80000 : 100000,
              is_active: true,
              // Even if upstream omits is_on_sale or sets it via sales[] array alone:
              sales: saleSlots > 0
                ? [{ id: 2, sale_price: 80000, slots_total: 30, slots_used: 30 - saleSlots, slots_remaining: saleSlots, status: 'active' }]
                : [],
            },
          ],
        }),
      };
    }
    if (pathname === '/api/buff-sao-orders' && options.method === 'POST') {
      const sent = JSON.parse(options.body);
      creates.push(sent);
      if (rejectSaleUpstream && sent.expect_sale) {
        return { ok: false, status: 409, json: async () => ({ success: false, message: 'Gói sale đã hết lượt cho tài khoản này' }) };
      }
      const billed = sent.price_package_id === 3
        ? (sent.expect_sale && sent.expect_package_sale_id === 2 ? 80000 : 100000)
        : 15000;
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 2100 + creates.length, total_price: billed, package_sale_id: sent.expect_package_sale_id } }) };
    }
    return standardSource(url, options);
  }, {
    seed: data => {
      data.users.find(u => u.id === 'seller').balance = 500000;
      data.settings.categoryMarkups = { ...data.settings.categoryMarkups, buff_sao: 1000 };
    },
  });

  const { token, payload } = await prepareBuyer(server);
  const cat = (await server.request('/api/catalog?scope=buff_sao&refresh=1', 'GET', token)).body;
  const pkg3 = cat.catalog.buff_sao.find(p => p.id === 3);
  assert.equal(pkg3.is_on_sale, true);
  assert.equal(pkg3.total_price, 81000);
  assert.equal(pkg3.base_price, 101000);
  assert.equal(pkg3.sales.length, 1);
  assert.equal(pkg3.sales[0].id, 2);
  assert.equal(pkg3.sales[0].sale_price, 81000);
  assert.equal(pkg3.sales[0]._admin, undefined);

  // 1. Place Sale order on pkg #3 (expect_sale: true, expect_package_sale_id: 2)
  const saleOrder = await server.request('/api/orders/place', 'POST', token, {
    ...payload, category: 'buff_sao', price_package_id: 3, expect_sale: true, expect_package_sale_id: 2, expected_price: 81000, idempotency_key: crypto.randomUUID(),
  });
  assert.equal(saleOrder.status, 200);
  assert.equal(saleOrder.body.order.requiresReview, false);
  assert.equal(creates[0].expect_sale, true);
  assert.equal(creates[0].expect_package_sale_id, 2);

  // 2. Place Base-price order on the EXACT SAME pkg #3 (expect_sale: false, expect_package_sale_id: null)
  const baseOrder = await server.request('/api/orders/place', 'POST', token, {
    ...payload, category: 'buff_sao', price_package_id: 3, expect_sale: false, expect_package_sale_id: null, expected_price: 101000, idempotency_key: crypto.randomUUID(),
  });
  assert.equal(baseOrder.status, 200);
  assert.equal(baseOrder.body.order.requiresReview, false);
  assert.equal(creates[1].expect_sale, false);
  assert.equal(creates[1].expect_package_sale_id, null);

  // 3. Upstream rejects sale slot -> wallet refunded cleanly + returns PRICE_CHANGED so UI refreshes
  rejectSaleUpstream = true;
  const balBeforeReject = server.db.users.find(u => u.id === 'seller').balance;
  const rejected = await server.request('/api/orders/place', 'POST', token, {
    ...payload, category: 'buff_sao', price_package_id: 3, expect_sale: true, expect_package_sale_id: 2, expected_price: 81000, idempotency_key: crypto.randomUUID(),
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, 'PRICE_CHANGED');
  assert.equal(server.db.users.find(u => u.id === 'seller').balance, balBeforeReject);

  // 4. Requested saleId already sold out -> 409 PRICE_CHANGED before hitting upstream
  rejectSaleUpstream = false;
  saleSlots = 0;
  const expired = await server.request('/api/orders/place', 'POST', token, {
    ...payload, category: 'buff_sao', price_package_id: 3, expect_sale: true, expect_package_sale_id: 2, expected_price: 81000, idempotency_key: crypto.randomUUID(),
  });
  assert.equal(expired.status, 409);
  assert.equal(expired.body.code, 'PRICE_CHANGED');

  // 5. Client modal renders separate Sale and Base sections and picks Sale first
  const { context, state, element } = createClient();
  state.user = { role: 'ctv', balance: 500000 };
  state.catalogData = {
    systemStatus: { buff_sao: true },
    catalog: { buff_sao: cat.catalog.buff_sao },
  };
  context.loadCatalog = async () => true;
  Object.assign(element('appModalBody'), { querySelectorAll: () => [], querySelector: () => null });
  await context.openCreateOrderModal('buff_sao');
  assert.equal(state.modalOrder.price_mode, 'sale');
  assert.equal(state.modalOrder.price_package_id, 3);
  assert.equal(state.modalOrder.package_sale_id, 2);
  assert.equal(state.modalOrder.quotedPrice, 81000);
  assert.match(element('appModalBody').innerHTML, /Giá Sale đang mở/);
  assert.match(element('appModalBody').innerHTML, /Giá thường/);
});

test('upgraded admin monitor tracks per-CTV daily activity, top-up history, wallet reconciliation, client/bot detection, shared IP, and IP block/unblock', async t => {
  const server = await startTestServer(t, financeSource(), {
    env: { RENDER: 'true', ADMIN_LOGIN_FAIL_DELAY_MS: '0' },
    seed: data => {
      const seller = data.users.find(u => u.id === 'seller');
      seller.balance = 50000;
      data.users.push({
        id: 'seller2',
        username: 'seller2',
        email: 'seller2@test.local',
        password: 'seller2-test-password',
        name: 'Seller Hai',
        role: 'ctv',
        balance: 20000,
        isLocked: false,
        createdAt: new Date().toISOString(),
      });
      data.transactions.push(
        { id: 'tx-top-1', userId: 'seller', userName: 'Seller', type: 'admin_topup', amount: 50000, balanceAfter: 50000, note: 'Nap dau ky', createdAt: new Date().toISOString() },
        { id: 'tx-top-2', userId: 'seller2', userName: 'Seller Hai', type: 'admin_topup', amount: 20000, balanceAfter: 20000, note: 'Nap CTV 2', createdAt: new Date().toISOString() }
      );
    },
  });

  const reqWithHeaders = async (urlPath, method, token, body, extraHeaders = {}) => {
    const res = await fetch(`${server.base}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  // Admin login from distinct IP so admin can block attacker IP without self-blocking
  const adminLogin = await reqWithHeaders('/api/auth/login', 'POST', null, {
    username: 'owner',
    password: 'owner-test-password',
  }, {
    'cf-connecting-ip': '203.0.113.10',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36',
    'accept-language': 'vi-VN,vi;q=0.9',
    'x-ebong-client': 'web',
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.body.token;

  // 1. Two CTVs logging in from the SAME non-loopback IP trigger shared_ip alert; TikTok in-app UA recognized as real browser
  const s1Login = await reqWithHeaders('/api/auth/login', 'POST', null, {
    username: 'seller',
    password: 'seller-test-password',
  }, {
    'cf-connecting-ip': '198.51.100.22',
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 musical_ly_34.1.0 JsSdk/2.0 ByteLocale/vi',
    'accept-language': 'vi-VN,vi;q=0.9',
    'x-ebong-client': 'web',
  });
  assert.equal(s1Login.status, 200);
  const s1Token = s1Login.body.token;

  const s2Login = await reqWithHeaders('/api/auth/login', 'POST', null, {
    username: 'seller2',
    password: 'seller2-test-password',
  }, {
    'cf-connecting-ip': '198.51.100.22',
    'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    'accept-language': 'vi-VN,vi;q=0.9',
    'x-ebong-client': 'web',
  });
  assert.equal(s2Login.status, 200);

  // 2. CTV calls API via cURL -> detected as tool_bot; CTV views catalog & settlements -> tracked in RAM-only daily activity
  const curlHit = await reqWithHeaders('/api/catalog?scope=buff_tim', 'GET', s1Token, null, {
    'cf-connecting-ip': '198.51.100.22',
    'user-agent': 'curl/8.6.0',
  });
  assert.equal(curlHit.status, 200);

  const settleHit = await reqWithHeaders('/api/settlements', 'GET', s1Token, null, {
    'cf-connecting-ip': '198.51.100.22',
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 musical_ly_34.1.0',
    'accept-language': 'vi-VN,vi;q=0.9',
    'x-ebong-client': 'web',
  });
  assert.equal(settleHit.status, 200);

  // 3. Attacker probes Admin password from external IP -> triggers admin_login_attempt & auto-blocks on 3rd failure (without DB write bloat)
  for (let i = 0; i < 3; i++) {
    const bad = await reqWithHeaders('/api/auth/login', 'POST', null, {
      username: 'owner',
      password: 'wrong-admin-password',
    }, {
      'cf-connecting-ip': '198.51.100.77',
      'user-agent': 'python-requests/2.31.0',
    });
    assert.equal(bad.status, 401);
  }
  const blockedRetry = await reqWithHeaders('/api/auth/login', 'POST', null, {
    username: 'owner',
    password: 'owner-test-password',
  }, {
    'cf-connecting-ip': '198.51.100.77',
    'user-agent': 'python-requests/2.31.0',
  });
  assert.equal(blockedRetry.status, 429);
  assert.equal(blockedRetry.body.code, 'LOGIN_IP_BLOCKED');

  // 4. Inspect upgraded /api/admin/monitor payload
  const monRes = await reqWithHeaders('/api/admin/monitor', 'GET', adminToken, null, {
    'cf-connecting-ip': '203.0.113.10',
  });
  assert.equal(monRes.status, 200);
  const mon = monRes.body;
  assert.equal(mon.walletTotals.totalTopup, 70000);
  assert.equal(mon.walletTotals.balance, 70000);
  assert.equal(mon.sharedIpGroups.length, 1);
  assert.equal(mon.sharedIpGroups[0].ip, '198.51.100.22');
  assert.ok(mon.suspiciousActivities.some(x => x.type === 'shared_ip'));
  assert.ok(mon.suspiciousActivities.some(x => x.type === 'tool_bot'));
  assert.ok(mon.suspiciousActivities.some(x => x.type === 'admin_login_attempt'));
  assert.ok(mon.blockedIps.some(b => b.ip === '198.51.100.77' && b.mode === 'auto'));
  const s1Act = mon.ctvActivitySummary.find(c => c.id === 'seller');
  assert.ok(s1Act && s1Act.recentEventCount >= 2);
  assert.ok(s1Act.sharedIpPeers.length >= 1);
  assert.match(s1Act.lastClientLabel, /TikTok/i);

  // 5. Per-CTV fast daily events endpoint (?only=events&events=20) + full detail topups & wallet reconciliation
  const ctvEv = await reqWithHeaders('/api/admin/monitor/ctv/seller?only=events&events=20', 'GET', adminToken, null, {
    'cf-connecting-ip': '203.0.113.10',
  });
  assert.equal(ctvEv.status, 200);
  assert.ok(ctvEv.body.events.some(e => e.action === 'VIEW weekly_settlements'));

  const ctvDet = await reqWithHeaders('/api/admin/monitor/ctv/seller', 'GET', adminToken, null, {
    'cf-connecting-ip': '203.0.113.10',
  });
  assert.equal(ctvDet.status, 200);
  assert.equal(ctvDet.body.summary.unaccountedBalance, 0);
  assert.equal(ctvDet.body.topupSummary.mainTotal, 50000);
  assert.equal(ctvDet.body.topups.length, 1);

  // 6. Manual IP block rejects loopback & self IP, blocks CTV IP cleanly, and unblock restores access
  const blockLoopback = await reqWithHeaders('/api/admin/monitor/ip-block', 'POST', adminToken, { ip: '127.0.0.1' }, { 'cf-connecting-ip': '203.0.113.10' });
  assert.equal(blockLoopback.status, 400);
  const blockSelf = await reqWithHeaders('/api/admin/monitor/ip-block', 'POST', adminToken, { ip: '203.0.113.10' }, { 'cf-connecting-ip': '203.0.113.10' });
  assert.equal(blockSelf.status, 400);
  const blockCtvIp = await reqWithHeaders('/api/admin/monitor/ip-block', 'POST', adminToken, { ip: '198.51.100.22', reason: 'Test block' }, { 'cf-connecting-ip': '203.0.113.10' });
  assert.equal(blockCtvIp.status, 200);
  const blockedCtvMe = await reqWithHeaders('/api/auth/me', 'GET', s1Token, null, { 'cf-connecting-ip': '198.51.100.22' });
  assert.equal(blockedCtvMe.status, 403);
  assert.equal(blockedCtvMe.body.code, 'IP_BLOCKED');

  const unblockCtvIp = await reqWithHeaders('/api/admin/monitor/ip-unblock', 'POST', adminToken, { ip: '198.51.100.22' }, { 'cf-connecting-ip': '203.0.113.10' });
  assert.equal(unblockCtvIp.status, 200);
  const restoredCtvMe = await reqWithHeaders('/api/auth/me', 'GET', s1Token, null, { 'cf-connecting-ip': '198.51.100.22' });
  assert.equal(restoredCtvMe.status, 200);

  // 7. Clear suspicious activity alerts
  const cleared = await reqWithHeaders('/api/admin/monitor/suspicious/clear', 'POST', adminToken, {}, { 'cf-connecting-ip': '203.0.113.10' });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.suspiciousActivities, []);

  // 8. Client monitor HTML renders new panels cleanly and escapes XSS in suspicious/activity/topups
  const { context, state } = createClient();
  state.adminMonitor = {
    ...mon,
    suspiciousActivities: [{
      id: 'susp-1',
      type: 'tool_bot',
      severity: 'high',
      actorId: 'seller',
      actorName: '<img src=x onerror=alert(1)>',
      actorUsername: 'seller',
      action: 'GET /catalog',
      count: 2,
      reason: '<script>xss()</script>',
      details: { ip: '198.51.100.22', clientLabel: 'Script cURL', clientKind: 'script' },
      createdAt: new Date().toISOString(),
    }],
  };
  state.adminMonitorCtvId = 'seller';
  state.adminMonitorCtvTab = 'topups';
  state.adminMonitorCtvDetail = ctvDet.body;
  const rendered = vm.runInContext('renderAdminMonitorHtml()', context);
  assert.match(rendered, /monitorSuspiciousPanel/);
  assert.match(rendered, /monitorCtvActivityPanel/);
  assert.match(rendered, /monitorSharedIpBanner/);
  assert.match(rendered, /monitorBlockedIpsBanner/);
  assert.match(rendered, /Lịch sử nạp ví/);
  assert.doesNotMatch(rendered, /<img|<script/);
  assert.match(rendered, /&lt;script&gt;xss\(\)&lt;\/script&gt;/);
});

test('order tracking generates HMAC Cloudflare/local links for 5 categories, isolates production, and serves sanitized local dev tracking', async t => {
  const mkUpstream = () => async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/buff-tim-orders') {
      return {
        ok: true, status: 200,
        json: async () => ({
          success: true,
          data: {
            data: [{
              id: 501, status: 'assigned', is_active: true, total_cnt: 1000, completed_cnt: 350, sending_cnt: 5,
              failed_cnt: 9, total_price: 20000, created_at: '2026-12-20T09:00:00+07:00',
              customer: { id: 1, nickname: 'BeBong', suid: 'SECRET-SUID-501', role_id: 'SECRET-ROLE-501' },
              game_profile: { nickname: 'BeBong', region: 'vn1', achievement_level: 25, user_likes: 4321 },
            }],
            total: 1,
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: { data: [], total: 0 } }) };
  };

  // 1. Local dev mode: emits /track/order/<token>, verifies HMAC, strips secrets
  const localSrv = await startTestServer(t, mkUpstream(), {
    seed(data) {
      data.localOrders.push(
        { id: 'lo-tim', remoteOrderId: 501, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'Buff 1.000 Tim', sellPrice: 25000, costPrice: 20000, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, status: 'assigned', isActive: true, totalCnt: 1000, completedCnt: 350, createdAt: '2026-12-20T09:00:00Z' },
        { id: 'lo-fruit', remoteOrderId: 601, category: 'fruit_coin', categoryName: 'Xu nông trại', summary: 'Gói Xu', sellPrice: 25000, costPrice: 20000, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, status: 'assigned', isActive: true, totalCnt: 100, completedCnt: 0, createdAt: '2026-12-20T08:00:00Z' },
      );
    },
  });
  const sellerTok = (await localSrv.login('seller', 'seller-test-password')).body.token;
  const ordRes = await localSrv.request('/api/orders?category=buff_tim&paged=1&depth=2', 'GET', sellerTok);
  assert.equal(ordRes.status, 200);
  const trackUrl = ordRes.body.orders[0].customerTrackUrl;
  assert.match(trackUrl, /^\/track\/order\/bt_501_[A-Za-z0-9_-]{32}$/);

  const fruitRes = await localSrv.request('/api/orders?category=fruit_all&paged=1&depth=2', 'GET', sellerTok);
  assert.equal(fruitRes.body.orders[0].customerTrackUrl, undefined);

  const tok = trackUrl.split('/').pop();
  assert.equal((await localSrv.request('/api/public/order-track/bt_501_' + 'x'.repeat(32))).status, 404);
  const pubRes = await localSrv.request('/api/public/order-track/' + tok);
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.body.order.completedCnt, 350);
  assert.equal(pubRes.body.order.customer.nickname, 'BeBong');
  const rawPub = JSON.stringify(pubRes.body).toLowerCase();
  for (const s of ['secret-suid', 'secret-role', '20000', '25000', 'failed_cnt', 'hoannguyen']) {
    assert.equal(rawPub.includes(s), false, `local order-track leaked ${s}`);
  }

  // Client table renders tracking link button for CTV on trackable categories and history
  const { context, state } = createClient();
  state.user = { id: 'seller', name: 'Seller', role: 'ctv', balance: 50000 };
  state.catalogData = { systemStatus: { buff_tim: true, fruit_coin: true }, catalog: { buff_tim: [] } };
  state.orders = ordRes.body.orders;
  const timPageHtml = context.renderOrderCategoryPageHtml('buff_tim');
  assert.match(timPageHtml, /data-copy-order-track="\/track\/order\/bt_501_/);
  assert.match(timPageHtml, /Tạo \/ Copy link/);
  const histHtml = context.renderOrderHistoryHtml();
  assert.match(histHtml, /data-copy-order-track="\/track\/order\/bt_501_/);

  // 2. Production mode with TRACK_ORIGIN: emits Cloudflare Worker /o/#<token> and blocks Render public tracking routes
  const prodSrv = await startTestServer(t, mkUpstream(), {
    env: { RENDER: 'true', RENDER_EXTERNAL_HOSTNAME: 'bongpt-a9sh.onrender.com' },
    seed(data) {
      data.localOrders.push({
        id: 'lo-tim-p', remoteOrderId: 501, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'Buff 1.000 Tim',
        sellPrice: 25000, costPrice: 20000, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' },
        status: 'assigned', isActive: true, totalCnt: 1000, completedCnt: 350, createdAt: '2026-12-20T09:00:00Z',
      });
    },
  });
  const prodSeller = (await prodSrv.login('seller', 'seller-test-password')).body.token;
  const prodOrd = await prodSrv.request('/api/orders?category=buff_tim&paged=1&depth=2', 'GET', prodSeller);
  assert.match(prodOrd.body.orders[0].customerTrackUrl, /^https:\/\/ebongiu-track\.ebongiu-pt\.workers\.dev\/o\/#bt_501_[A-Za-z0-9_-]{32}$/);
  assert.equal((await prodSrv.request('/api/public/order-track/' + tok)).status, 404);
  const trackPageResp = await fetch(`${prodSrv.base}/track/order/${tok}`);
  assert.equal(trackPageResp.status, 404);
});

test('manual "Tải dữ liệu mới" syncs live HoanNguyen progress at depth=2, blocks rapid spam with 429, and strictly isolates CTV orders', async t => {
  let upstreamCalls = 0;
  let remoteCompleted = 100;
  const server = await startTestServer(t, async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/buff-tim-orders') {
      upstreamCalls += 1;
      const isActiveGroup = u.searchParams.get('status_group') === 'active';
      const rows = isActiveGroup ? [
        { id: 701, status: 'assigned', is_active: true, total_cnt: 500, completed_cnt: remoteCompleted, customer: { nickname: 'KhachCTV1', suid: '111' } },
        { id: 702, status: 'assigned', is_active: true, total_cnt: 500, completed_cnt: 450, customer: { nickname: 'KhachCTV2', suid: '222' } },
        { id: 703, status: 'assigned', is_active: true, total_cnt: 500, completed_cnt: 200, customer: { nickname: 'KhachAdmin', suid: '333' } },
      ] : [];
      return { ok: true, status: 200, json: async () => ({ success: true, data: { data: rows, total: rows.length, last_page: 1 } }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: { data: [], total: 0, last_page: 1 } }) };
  }, {
    seed(data) {
      data.users.push({ id: 'seller2', username: 'seller2', password: 'seller2-test-password', role: 'ctv', name: 'Seller Two', balance: 50000 });
      data.localOrders.push(
        { id: 'o1', remoteOrderId: 701, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'Buff 500 Tim', sellPrice: 12000, costPrice: 10000, placedBy: { id: 'seller', name: 'Seller', role: 'ctv' }, status: 'assigned', isActive: true, totalCnt: 500, completedCnt: 100, createdAt: '2026-12-20T10:00:00Z' },
        { id: 'o2', remoteOrderId: 702, category: 'buff_tim', categoryName: 'Buff Tim', summary: 'Buff 500 Tim', sellPrice: 12000, costPrice: 10000, placedBy: { id: 'seller2', name: 'Seller Two', role: 'ctv' }, status: 'assigned', isActive: true, totalCnt: 500, completedCnt: 50, createdAt: '2026-12-20T10:05:00Z' },
      );
    },
  });

  const ctv1 = (await server.login('seller', 'seller-test-password')).body.token;
  const ctv2 = (await server.login('seller2', 'seller2-test-password')).body.token;

  // Initial load at depth=2: CTV1 sees ONLY order #701 (never #702 of CTV2 or #703 of Admin!)
  const first = await server.request('/api/orders?category=buff_tim&paged=1&depth=2', 'GET', ctv1);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.orders.map(o => o.remoteOrderId), [701]);
  assert.equal(first.body.orders[0].completedCnt, 100);

  const ctv2Res = await server.request('/api/orders?category=buff_tim&paged=1&depth=2', 'GET', ctv2);
  assert.deepEqual(ctv2Res.body.orders.map(o => o.remoteOrderId), [702]);

  // Upstream progress advances; clicking "Tải dữ liệu mới" (refresh=1&manual=1) at depth=2 MUST fetch fresh progress!
  remoteCompleted = 320;
  const manual1 = await server.request('/api/orders?category=buff_tim&paged=1&depth=2&refresh=1&manual=1', 'GET', ctv1);
  assert.equal(manual1.status, 200);
  assert.equal(manual1.body.orders[0].completedCnt, 320);
  assert.equal(manual1.body.cooldownSec, 15);
  assert.ok(manual1.body.syncedAt);

  // Immediate spam retry of manual=1 MUST be rejected with 429 REFRESH_COOLDOWN and 0 extra upstream calls!
  const callsBeforeSpam = upstreamCalls;
  const spam = await server.request('/api/orders?category=buff_tim&paged=1&depth=2&refresh=1&manual=1', 'GET', ctv1);
  assert.equal(spam.status, 429);
  assert.equal(spam.body.code, 'REFRESH_COOLDOWN');
  assert.ok(spam.body.retryAfterSec >= 1);
  assert.equal(upstreamCalls, callsBeforeSpam, 'Blocked manual refresh spam must make 0 upstream calls');
});

test('PWA manifest, network-first SW, icons, CSP headers, and build sync work across all devices', async t => {
  const srv = await startTestServer(t);

  // 1. HTML includes manifest, apple-touch-icon, ebongiu-build meta, and install buttons
  const htmlRes = await fetch(srv.base + '/');
  assert.equal(htmlRes.status, 200);
  const csp = htmlRes.headers.get('content-security-policy') || '';
  assert.match(csp, /worker-src 'self'/);
  assert.match(csp, /manifest-src 'self'/);
  const html = await htmlRes.text();
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(html, /rel="apple-touch-icon"/);
  assert.match(html, /name="ebongiu-build" content="[a-f0-9]{12}"/);
  assert.match(html, /id="btnGateInstallPwa"/);
  assert.match(html, /id="btnSidebarInstallPwa"/);
  assert.match(html, /id="gateRememberDay"/);

  // 2. /api/ping exposes matching assetVersion for web-to-PWA sync
  const ping = await srv.request('/api/ping');
  assert.equal(ping.status, 200);
  assert.match(ping.body.assetVersion, /^[a-f0-9]{12}$/);
  assert.ok(html.includes(`content="${ping.body.assetVersion}"`));

  // 3. Manifest & icons serve with proper MIME types
  const mfRes = await fetch(srv.base + '/manifest.webmanifest');
  assert.equal(mfRes.status, 200);
  assert.match(mfRes.headers.get('content-type') || '', /application\/manifest\+json/);
  const mf = await mfRes.json();
  assert.equal(mf.short_name, 'ebongiu');
  assert.equal(mf.display, 'standalone');
  assert.equal(mf.icons.length, 4);
  for (const iconPath of [
    '/apple-touch-icon.png',
    '/icons/apple-touch-icon.png',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/icon-maskable-192.png',
    '/icons/icon-maskable-512.png',
  ]) {
    const ic = await fetch(srv.base + iconPath);
    assert.equal(ic.status, 200, `icon ${iconPath} must return 200`);
    assert.equal(ic.headers.get('content-type'), 'image/png');
  }

  // 4. Service Worker sets Service-Worker-Allowed, injects build hash, and never caches /api/
  const swRes = await fetch(srv.base + '/sw.js');
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get('service-worker-allowed'), '/');
  assert.match(swRes.headers.get('cache-control') || '', /no-cache/);
  const swCode = await swRes.text();
  assert.ok(swCode.includes(ping.body.assetVersion), 'SW must embed current build version');
  assert.equal(swCode.includes('__EBONGIU_SW_BUILD__'), false);
  assert.ok(swCode.includes('/api/'), 'SW must skip /api/ requests');
});

test('24h same-day login persistence keeps session across restarts until VN midnight and revokes cleanly on logout', async t => {
  const srv = await startTestServer(t);
  const loginRes = await srv.request('/api/auth/login', 'POST', '', {
    identifier: 'seller',
    password: 'seller-test-password',
    remember24h: true,
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.body.remember24h, true);
  assert.ok(loginRes.body.sessionExpiresAt > Date.now());
  assert.match(loginRes.body.sessionVnDay, /^\d{4}-\d{2}-\d{2}$/);
  const tok = loginRes.body.token;

  const meRes = await srv.request('/api/auth/me', 'GET', tok);
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.remember24h, true);
  assert.equal(meRes.body.sessionVnDay, loginRes.body.sessionVnDay);

  // Simulating midnight rollover immediately expires the 24h same-day session
  srv.db.sessions[tok].vnDay = '2020-01-01';
  srv.db.sessions[tok].expiresAt = Date.now() - 1000;
  assert.equal((await srv.request('/api/auth/me', 'GET', tok)).status, 401);

  // Fresh login + explicit logout revokes immediately
  const fresh = await srv.request('/api/auth/login', 'POST', '', {
    identifier: 'seller',
    password: 'seller-test-password',
    remember24h: true,
  });
  assert.equal((await srv.request('/api/auth/logout', 'POST', fresh.body.token)).status, 200);
  assert.equal((await srv.request('/api/auth/me', 'GET', fresh.body.token)).status, 401);

  // Client saveAuthToken persists to localStorage for same VN day and restores even when sessionStorage is empty (PWA restart)
  const localMap = new Map();
  const sessMap = new Map();
  const ctx = vm.createContext({
    localStorage: { getItem: k => localMap.get(k) ?? null, setItem: (k, v) => localMap.set(k, v), removeItem: k => localMap.delete(k) },
    sessionStorage: { getItem: k => sessMap.get(k) ?? null, setItem: (k, v) => sessMap.set(k, v), removeItem: k => sessMap.delete(k) },
    document: { getElementById: () => null, querySelectorAll: () => [] },
    URLSearchParams, fetch: async () => { throw new Error('unused'); }, console: { ...console, error() {} }, setTimeout,
  });
  vm.runInContext(toolsSource.replace(/^export /m, '') + '\n' + clientSource.replace(/^import .*;\r?\n/gm, '').replace(/bootstrap\(\);\s*$/, ''), ctx);
  ctx.saveAuthToken('tok-pwa-24h', { remember24h: true, expiresAt: Date.now() + 3600000, vnDay: ctx.getClientVnDayKey() });
  sessMap.clear(); // Simulate closing & reopening iOS/Android PWA
  assert.equal(ctx.readStoredAuthToken(), 'tok-pwa-24h');
  ctx.clearSavedLocalSession();
  sessMap.clear();
  assert.equal(ctx.readStoredAuthToken(), '');
});

test('long-term hard-cap compaction rolls up excess settled orders and transactions without losing balances or weekly reports', async t => {
  const nowIso = new Date().toISOString();
  const srv = await startTestServer(t, undefined, {
    seed(data) {
      for (let i = 0; i < 650; i++) {
        data.localOrders.push({
          id: `settled-${i}`,
          remoteOrderId: 5000 + i,
          category: 'buff_tim',
          categoryName: 'Buff Tim',
          summary: `Buff #${i}`,
          sellPrice: 10000,
          costPrice: 7000,
          markupAmount: 3000,
          placedBy: { id: 'seller', name: 'Seller', role: 'ctv' },
          status: 'completed',
          isActive: false,
          totalCnt: 100,
          completedCnt: 100,
          createdAt: nowIso,
        });
      }
      data.localOrders.unshift({
        id: 'active-keep',
        remoteOrderId: 9999,
        category: 'buff_tim',
        categoryName: 'Buff Tim',
        summary: 'Active order',
        sellPrice: 15000,
        costPrice: 10000,
        markupAmount: 5000,
        placedBy: { id: 'seller', name: 'Seller', role: 'ctv' },
        status: 'assigned',
        isActive: true,
        totalCnt: 100,
        completedCnt: 20,
        createdAt: nowIso,
      });
    },
  });

  // Startup pruneExpiredData caps settled orders at 600 while preserving active order and exact financials!
  assert.equal(srv.db.localOrders.length, 601, '600 capped settled + 1 active order');
  assert.equal(srv.db.localOrders[0].id, 'active-keep');
  assert.equal(srv.db.settings.archivedStats.ctvOrders, 50);
  assert.equal(srv.db.settings.archivedStats.ctvRevenue, 50 * 10000);
  assert.equal(srv.db.settings.archivedStats.ctvProfit, 50 * 3000);

  const adminTok = (await srv.login('owner', 'owner-test-password')).body.token;
  const ov = (await srv.request('/api/admin/overview', 'GET', adminTok)).body;
  // 650 * 10,000 + 15,000 = 6,515,000 total revenue (zero loss after compaction!)
  assert.equal(ov.stats.ctvRevenue, 6515000);
  assert.equal(ov.stats.ctvProfit, 650 * 3000 + 5000);
});

test('buff-buoc-chan packages, CTV pricing, checkout, order isolation, and bc_ tracking work end-to-end', async t => {
  const category = 'buff_buoc_chan';
  const sourceOrders = '/api/buff-buoc-chan-orders';
  const standardSource = financeSource();
  const creates = [];
  let active = true;
  const server = await startTestServer(t, async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    let body;
    if (pathname === '/api/settings') {
      body = { data: { is_send_task: true, is_send_buffbuocchanorder: active && searchParams.get('keys').split(',').includes('is_send_buffbuocchanorder') } };
    } else if (pathname === '/api/buff-buoc-chan-price-packages' && searchParams.get('active') === '1') {
      body = { data: [
        { id: 1, quantity: 1000, total_price: 50000, is_active: true },
        { id: 3, quantity: 5000, total_price: 100000, is_active: true },
      ] };
    } else if (pathname === sourceOrders && options.method === 'POST') {
      creates.push(JSON.parse(options.body));
      body = { success: true, data: { id: 700 + creates.length, total_price: 50000 } };
    } else if (pathname === sourceOrders) {
      const rows = searchParams.get('status_group') === 'completed'
        ? [{ id: 88, total_cnt: 5000, status: 'completed', completed_cnt: 5000, total_price: 100000 }]
        : [{
            id: 701,
            total_cnt: 1000,
            status: 'assigned',
            is_active: true,
            completed_cnt: 350,
            sending_cnt: 12,
            awaiting_visit_verify: true,
            total_price: 50000,
            customer: { id: 101, nickname: 'KhachBuocChan', suid: 'SUID-SECRET-BC' },
            game_profile: { nickname: 'KhachBuocChan', region: 'vn1', achievement_level: 25, total_home_visit_count: 1450 },
          }];
      body = { success: true, data: { data: rows, total: rows.length, last_page: 1 }, summary: { total_orders: 2 } };
    } else {
      return standardSource(url, options);
    }
    return { ok: true, status: 200, json: async () => body };
  }, { seed: data => { data.users[1].balance = 100000; } });

  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const { token, payload } = await prepareBuyer(server);
  const catalog = async auth => (await server.request('/api/catalog?scope=' + category, 'GET', auth)).body;
  const initial = await catalog(token);
  assert.equal(initial.systemStatus[category], true);
  assert.equal(initial.catalog[category].length, 2);
  assert.equal(initial.catalog[category][0].total_price, 55000);
  assert.equal(initial.catalog[category][0]._admin, undefined);

  const adminPackages = (await server.request('/api/catalog?paged=1&pricingTab=packages&pkgCat=' + category, 'GET', admin)).body;
  assert.equal(adminPackages.packageCounts[category], 2);
  assert.equal(adminPackages.catalog.pricing_packages[0].pkg._admin.cost_effective, 50000);

  // Per-category percent + per-CTV override
  const settings = { categoryMarkupModes: { [category]: 'percent' }, categoryMarkupPercents: { [category]: 10 } };
  assert.equal((await server.request('/api/admin/settings', 'PUT', admin, settings)).status, 200);
  assert.equal((await catalog(token)).catalog[category][0].total_price, 55000);
  const override = { packagePriceOverrides: { 'buff_buoc_chan:1': 52000 } };
  assert.equal((await server.request('/api/admin/ctv/seller/pricing', 'PUT', admin, override)).status, 200);
  assert.equal((await catalog(token)).catalog[category][0].total_price, 52000);

  // Checkout validation, inactive check, idempotency, balance debit, tracking URL generation
  const order = { ...payload, category, price_package_id: 1, expected_price: 52000 };
  const place = (auth, change) => server.request('/api/orders/place', 'POST', auth, { ...order, ...change });
  assert.equal((await place(token, { expected_price: 55000 })).body.code, 'PRICE_CHANGED');
  active = false;
  assert.equal((await place(token)).status, 400);
  active = true;

  const placed = (await place(token)).body;
  assert.equal(placed.success, true);
  assert.equal(placed.order.totalCnt, 1000);
  assert.equal(placed.userBalance, 48000);
  assert.match(String(placed.order.customerTrackUrl || ''), /bc_701_[A-Za-z0-9_-]{32}/);
  assert.equal((await place(token)).body.order.id, placed.order.id);
  assert.deepEqual(creates, [{ customer_id: 101, price_package_id: 1, is_active: true, confirm_duplicate_customer: false }]);

  // Order list isolation (CTV only sees own order, Admin sees remote + own)
  const list = '/api/orders?paged=1&category=' + category;
  const sellerOrders = (await server.request(list, 'GET', token)).body;
  assert.equal(sellerOrders.orders.length, 1);
  assert.equal(sellerOrders.orders[0].completedCnt, 350);
  assert.match(String(sellerOrders.orders[0].customerTrackUrl || ''), /bc_701_/);
  assert.equal(sellerOrders.remoteSummaries, undefined);
  const adminOrders = (await server.request(list, 'GET', admin)).body;
  assert.equal(adminOrders.orders.length, 2);
  assert.equal(adminOrders.remoteSummaries[category].total_orders, 2);
  assert.match(adminOrders.orders.find(o => o.remoteOrderId === 88).summary, /5\.000 Bước chân/);

  // Public local tracking endpoint verifies HMAC, renders visits primaryStat + awaitingVerify, and strips secrets
  const trackToken = String(placed.order.customerTrackUrl).split('/').pop().replace(/^#/, '');
  const trackRes = await server.request('/api/public/order-track/' + trackToken, 'GET');
  assert.equal(trackRes.status, 200);
  assert.equal(trackRes.body.order.category, 'buff_buoc_chan');
  assert.equal(trackRes.body.order.primaryStat, 'visits');
  assert.equal(trackRes.body.order.details.awaitingVerify, true);
  assert.match(trackRes.body.order.statusHint, /đối chiếu số bước chân/i);
  assert.equal(trackRes.body.order.customer.stats.visits, 1450);
  assert.equal(JSON.stringify(trackRes.body).includes('SUID-SECRET-BC'), false);
});

test('admin and CTV can open the buff-buoc-chan order form and see their quoted package price', async () => {
  const category = 'buff_buoc_chan';
  for (const [role, price] of [['admin', 55000], ['ctv', 52000]]) {
    const { context, state, element } = createClient();
    state.user = { role, balance: 100000 };
    state.catalogData = {
      systemStatus: { [category]: true },
      catalog: { [category]: [{ id: 1, quantity: 1000, total_price: price }] },
    };
    context.loadCatalog = async () => true;
    Object.assign(element('appModalBody'), { querySelectorAll: () => [], querySelector: () => null });
    const page = context.renderOrderCategoryPageHtml(category);
    assert.match(page, /Đơn Tăng Bước Chân/);
    assert.match(page, /Tiến độ bước chân/);
    assert.match(page, /id="btnViewCategoryPrices"/);
    assert.match(page, /id="btnOpenAddOrderModal"/);
    await context.openCreateOrderModal(category);
    assert.equal(state.modalOrder.price_package_id, 1);
    assert.equal(state.modalOrder.quotedPrice, price);
    assert.match(element('appModalBody').innerHTML, /1\.000 Bước chân/);
  }
});

test('WS persistent auth_token socket, shared cache, order quota reservation, monitor quota panel, exact fallback, Role ID/SUID auto-route, and CTV recent customers', async t => {
  const wsUrls = [];
  let wsSearchCalls = 0;
  let wsDetailCalls = 0;
  let mockSearchRemaining = 8;
  let mockDetailRemaining = 20;
  let mockSearchRetry = 0;
  let mockDetailRetry = 0;
  let failGameProfiles = false;
  const resolvedRolePayloads = [];

  const server = await startTestServer(t, async (url, opts) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/customers' && opts?.method !== 'POST') {
      const q = (parsed.searchParams.get('q') || '').toLowerCase();
      const rows = [
        { id: 51588, suid: '1080183256516430284', role_id: 'TL6Z-TS9L-LMYY', nickname: 'tn4ul' },
        { id: 51589, suid: '1080183253343967556', role_id: 'ALEY-AAZL-LMYY', nickname: 'tn4ul_other' },
      ].filter(c => c.nickname.toLowerCase().includes(q));
      return { ok: true, status: 200, json: async () => ({ success: true, data: { data: rows, total: rows.length } }) };
    }
    if (parsed.pathname === '/api/customers/resolve-by-role-id') {
      const body = JSON.parse(opts.body);
      resolvedRolePayloads.push(body.role_id);
      if (body.role_id === 'TL6Z-TS9L-LMYY') {
        return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 51588, suid: '1080183256516430284', role_id: 'TL6Z-TS9L-LMYY', nickname: 'tn4ul' } }) };
      }
      return { ok: false, status: 404, json: async () => ({ success: false, message: 'Not found' }) };
    }
    if (parsed.pathname === '/api/game-profiles') {
      if (failGameProfiles) {
        return { ok: false, status: 422, json: async () => ({ success: false, message: 'Missing detail' }) };
      }
      const body = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 901, customer_id: 51588, nickname: body.nickname } }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: [] }) };
  }, {
    seed(data) {
      data.settings.hoanNguyen.user = { id: 161 };
      data.users.push({ id: 'seller2', username: 'seller2', password: 'seller2-test-password', role: 'ctv', name: 'Seller 2', balance: 50000 });
      data.localOrders.push(
        { id: 'ord-s1', category: 'buff_tim', remoteOrderId: 11, placedBy: { id: 'seller' }, customer: { customerId: 51588, gameProfileId: null, nickname: 'tn4ul', suid: '1080183256516430284' }, createdAt: '2026-12-30T10:00:00.000Z' },
        { id: 'ord-s1b', category: 'buff_sao', remoteOrderId: 13, placedBy: { id: 'seller' }, customer: { customerId: 51588, gameProfileId: null, nickname: 'tn4ul', suid: '1080183256516430284' }, createdAt: '2026-12-30T12:00:00.000Z' },
        { id: 'ord-s2', category: 'buff_tim', remoteOrderId: 12, placedBy: { id: 'seller2' }, customer: { customerId: 77777, gameProfileId: null, nickname: 'SecretOtherBuyer', suid: '1070894579678792892' }, createdAt: '2026-12-30T11:00:00.000Z' },
      );
    },
  });

  server.mockWebSocket((event, payload, ws) => {
    if (event === 'open') {
      wsUrls.push(ws.url);
      ws.emitMessage({
        type: 'connected',
        message: 'ok',
        quota: {
          unlimited: false,
          search_remaining: mockSearchRemaining,
          detail_remaining: mockDetailRemaining,
          search_retry_after: mockSearchRetry,
          detail_retry_after: mockDetailRetry,
        },
      });
      ws.emitMessage({ type: 'available_clients', available_clients: 6 });
      return;
    }
    if (event === 'send') {
      const msg = JSON.parse(payload);
      if (msg.type === 'ping') return;
      if (msg.type === 'profile_search') {
        wsSearchCalls += 1;
        if (mockSearchRemaining <= 0) {
          ws.emitMessage({
            type: 'error',
            request_context: 'profile_search',
            retry_after: mockSearchRetry || 52,
            message: 'Bạn đã hết lượt tìm kiếm trong giờ này. Vui lòng thử lại sau 52 giây.',
            quota: { unlimited: false, search_remaining: 0, detail_remaining: mockDetailRemaining, search_retry_after: mockSearchRetry || 52, detail_retry_after: mockDetailRetry },
          });
          return;
        }
        mockSearchRemaining = Math.max(0, mockSearchRemaining - 1);
        const nick = String(msg.search_nickname || '');
        const suid = nick === 'SkipDetailHero' ? '1080183253343967556' : '1080183256516430284';
        const profiles = ['CachedHero', 'Burn1', 'Burn2', 'OrderOnlyHero', 'AdminToolHero', 'SkipDetailHero'].includes(nick) ? [{
          suid,
          Nickname: nick,
          Region: 'vn1',
          RegionName: 'Phố Việt',
          AchievementLevel: 15,
        }] : [];
        ws.emitMessage({
          type: 'profile_search_result',
          search_token: msg.search_token,
          profiles,
          quota: { unlimited: false, search_remaining: mockSearchRemaining, detail_remaining: mockDetailRemaining, search_retry_after: 0, detail_retry_after: mockDetailRetry },
        });
      } else if (msg.type === 'request_profile') {
        wsDetailCalls += 1;
        mockDetailRemaining = Math.max(0, mockDetailRemaining - 1);
        ws.emitMessage({
          type: 'request_profile_result',
          profile: {
            UserSuid: String(msg.suid),
            Profile: {
              Nickname: 'tn4ul',
              Region: 'vn1',
              AchievementLevel: 19,
              UserLikes: 500,
              HomeLikes: 120,
              FollowerCount: 20,
              ProfileCount: { TodayProfileVisitCount: 2, TotalProfileVisitCount: 80, TotalHomeVisitCount: 15 },
            },
          },
          quota: { unlimited: false, search_remaining: mockSearchRemaining, detail_remaining: mockDetailRemaining, search_retry_after: mockSearchRetry, detail_retry_after: mockDetailRetry },
        });
      }
    }
  });

  const admin = (await server.login('owner', 'owner-test-password')).body.token;
  const seller = (await server.login('seller', 'seller-test-password')).body.token;
  const seller2 = (await server.login('seller2', 'seller2-test-password')).body.token;

  // 1. Admin quota probe endpoint protects against CTV (403), opens WS with auth_token, and spends 0 quota
  assert.equal((await server.request('/api/admin/source/quota?probe=1', 'GET', seller)).status, 403);
  const probe = await server.request('/api/admin/source/quota?probe=1', 'GET', admin);
  assert.equal(probe.status, 200);
  assert.equal(probe.body.lookupQuota.searchRemaining, 8);
  assert.equal(probe.body.lookupQuota.detailRemaining, 20);
  assert.equal(wsSearchCalls, 0);
  assert.equal(wsDetailCalls, 0);
  assert.match(wsUrls[0], /auth_token=test-upstream-token/);

  // 2. Shared search cache across endpoints & CTVs + persistent single WS reuse
  const firstSearch = await server.request('/api/tools/identity/lookup?paged=1', 'POST', seller, { mode: 'name', query: 'CachedHero\u200B' });
  const secondSearch = await server.request('/api/customer/search-ingame?paged=1', 'POST', seller2, { nickname: 'cachedhero' });
  assert.equal(firstSearch.status, 200);
  assert.equal(firstSearch.body.cached, false);
  assert.equal(secondSearch.status, 200);
  assert.equal(secondSearch.body.cached, true);
  assert.equal(wsSearchCalls, 1);
  assert.equal(wsUrls.length, 1); // Reused single persistent WS!
  assert.equal(secondSearch.body.profiles[0].roleId, 'TL6Z-TS9L-LMYY');

  // 3. Pasting Role ID or SUID into search-ingame auto-resolves over HTTP with ZERO extra WS search calls
  const autoRole = await server.request('/api/customer/search-ingame', 'POST', seller, { nickname: 'TL6Z-TS9L-LMYY' });
  assert.equal(autoRole.status, 200);
  assert.equal(autoRole.body.autoResolvedCustomer.customerId, 51588);
  assert.equal(wsSearchCalls, 1);
  const autoSuid = await server.request('/api/customer/search-ingame', 'POST', seller, { nickname: '1080183256516430284' });
  assert.equal(autoSuid.status, 200);
  assert.equal(autoSuid.body.autoResolvedCustomer.roleId, 'TL6Z-TS9L-LMYY');
  assert.equal(wsSearchCalls, 1);

  // 4. resolve-role-id normalizes spaced/compact Role IDs and SUIDs
  const spaced = await server.request('/api/customer/resolve-role-id', 'POST', seller, { role_id: 'tl6z ts9l lmyy' });
  const suidResolve = await server.request('/api/customer/resolve-role-id', 'POST', seller, { role_id: '1080183256516430284' });
  assert.equal(spaced.status, 200);
  assert.equal(suidResolve.status, 200);
  assert.equal(spaced.body.customer.roleId, 'TL6Z-TS9L-LMYY');
  assert.equal(suidResolve.body.customer.customerId, 51588);
  assert.ok(resolvedRolePayloads.every(id => id === 'TL6Z-TS9L-LMYY'));

  // 5. Order reservation pool (reserve last 5 searches for order placement & Admin):
  // Burn from 7 -> 6 -> 5 via CTV Identity Tool
  assert.equal((await server.request('/api/tools/identity/lookup', 'POST', seller, { mode: 'name', query: 'Burn1' })).status, 200);
  assert.equal((await server.request('/api/tools/identity/lookup', 'POST', seller, { mode: 'name', query: 'Burn2' })).status, 200);
  const wsBeforeReserve = wsSearchCalls;
  const blockedTool = await server.request('/api/tools/identity/lookup', 'POST', seller, { mode: 'name', query: 'BlockedByReserve' });
  assert.equal(blockedTool.status, 429);
  assert.equal(blockedTool.body.code, 'UPSTREAM_LOOKUP_RESERVED');
  assert.equal(wsSearchCalls, wsBeforeReserve); // Blocked locally without touching WS!
  // Order modal search & Admin tool STILL SUCCEED during reservation!
  const allowedOrder = await server.request('/api/customer/search-ingame?paged=1', 'POST', seller, { nickname: 'OrderOnlyHero' });
  assert.equal(allowedOrder.status, 200);
  const allowedAdmin = await server.request('/api/tools/identity/lookup', 'POST', admin, { mode: 'name', query: 'AdminToolHero' });
  assert.equal(allowedAdmin.status, 200);

  // 6. Under WS search quota exhaustion (0 remaining):
  // Exact returning nickname falls back cleanly (never returns partial matches!)
  mockSearchRemaining = 0;
  mockSearchRetry = 52;
  await server.request('/api/admin/source/quota?probe=1', 'GET', admin);
  const wsBeforeZero = wsSearchCalls;
  const exactFallback = await server.request('/api/customer/search-ingame?paged=1', 'POST', seller, { nickname: 'tn4ul' });
  assert.equal(exactFallback.status, 200);
  assert.equal(exactFallback.body.fallbackSource, 'exact_record');
  assert.equal(exactFallback.body.profiles.length, 1);
  assert.equal(exactFallback.body.profiles[0].Nickname, 'tn4ul');
  assert.equal(wsSearchCalls, wsBeforeZero); // Pre-flight fast-fail avoided redundant WS search!
  assert.equal(wsDetailCalls, 1);

  // select-ingame uses cached detail (no extra detail WS call!) and falls back to resolve-role-id if /api/game-profiles fails
  failGameProfiles = true;
  const selectedFallback = await server.request('/api/customer/select-ingame', 'POST', seller, { profile: exactFallback.body.profiles[0] });
  assert.equal(selectedFallback.status, 200);
  assert.equal(selectedFallback.body.customer.customerId, 51588);
  assert.equal(wsDetailCalls, 1);

  // Partial query under quota exhaustion does NOT enumerate saved customers; pre-flight fast-fails 429 UPSTREAM_LOOKUP_QUOTA
  // and does NOT falsely flag the innocent CTV as a rate_limit abuser in Admin Monitor
  const partialBlocked = await server.request('/api/customer/search-ingame?paged=1', 'POST', seller, { nickname: 'tn4' });
  assert.equal(partialBlocked.status, 429);
  assert.equal(partialBlocked.body.code, 'UPSTREAM_LOOKUP_QUOTA');
  assert.ok(partialBlocked.body.retryAfterSec > 0);
  assert.ok(Number(partialBlocked.headers.get('retry-after')) > 0);
  assert.match(partialBlocked.body.message, /Role ID/);
  assert.equal(wsSearchCalls, wsBeforeZero);

  // 6b. When detail_remaining === 0, select-ingame skips WS detail immediately and still saves /api/game-profiles!
  failGameProfiles = false;
  mockSearchRemaining = 10;
  mockSearchRetry = 0;
  mockDetailRemaining = 0;
  mockDetailRetry = 600;
  await server.request('/api/admin/source/quota?probe=1', 'GET', admin);
  const skipSearch = await server.request('/api/customer/search-ingame?paged=1', 'POST', seller, { nickname: 'SkipDetailHero' });
  assert.equal(skipSearch.status, 200);
  const detailBeforeSkip = wsDetailCalls;
  const selSkip = await server.request('/api/customer/select-ingame', 'POST', seller, { profile: skipSearch.body.profiles[0] });
  assert.equal(selSkip.status, 200);
  assert.equal(wsDetailCalls, detailBeforeSkip); // Skipped WS detail cleanly!

  // 7. Admin Monitor & Admin Overview expose lookupQuota + topCtvLookupUsage without false rate_limit alerts
  const monitor = (await server.request('/api/admin/monitor', 'GET', admin)).body;
  assert.equal(monitor.lookupQuota.detailRemaining, 0);
  assert.ok(monitor.lookupQuota.searchCacheHits >= 1);
  assert.ok(monitor.topCtvLookupUsage.some(u => u.userId === 'seller' && u.searchCount >= 3));
  assert.equal((monitor.suspiciousActivities || []).some(s => s.actorId === 'seller' && s.type === 'rate_limit'), false);
  const overview = (await server.request('/api/admin/overview', 'GET', admin)).body;
  assert.equal(overview.settings.source.lookupQuota.detailRemaining, 0);

  // 8. CTV recent customers strictly isolated per CTV (zero cross-CTV leak) + orderCount badge
  const s1Recent = await server.request('/api/customer/recent', 'GET', seller);
  assert.equal(s1Recent.status, 200);
  const tn4Recent = s1Recent.body.customers.find(c => c.customerId === 51588);
  assert.ok(tn4Recent);
  assert.equal(tn4Recent.orderCount, 2);
  assert.equal(s1Recent.body.customers.some(c => c.customerId === 77777), false);

  const s2Recent = await server.request('/api/customer/recent', 'GET', seller2);
  assert.equal(s2Recent.body.customers.some(c => c.customerId === 77777), true);
  assert.equal(s2Recent.body.customers.some(c => c.customerId === 51588), false);

  assert.equal((await server.request('/api/customer/select-recent', 'POST', seller, { customerId: 77777 })).status, 403);
  const okRecent = await server.request('/api/customer/select-recent', 'POST', seller, { customerId: 51588 });
  assert.equal(okRecent.status, 200);
  assert.equal(okRecent.body.customer.customerId, 51588);

  // 9. UI renders Admin Monitor quota panel (XSS-escaped), Admin System quota box, Identity Tool quota alert, and removes auto-detail burn
  const { context, state } = createClient();
  state.adminMonitor = {
    storageHealthy: true,
    ctvs: [],
    events: [],
    lookupQuota: { known: true, unlimited: false, availableClients: 6, searchRemaining: 0, detailRemaining: 50, searchRetryAfterSec: 600, searchCacheHits: 12, detailCacheHits: 7, searchCacheSize: 4, detailCacheSize: 3 },
    topCtvLookupUsage: [{ userId: 'x', name: '<img src=x onerror=alert(1)>', searchCount: 9, detailCount: 2 }],
  };
  const monHtml = vm.runInContext('renderAdminMonitorHtml()', context);
  assert.match(monHtml, /id="monitorLookupQuotaPanel"/);
  assert.match(monHtml, /data-probe-monitor-quota/);
  assert.match(monHtml, /19 hits/);
  assert.doesNotMatch(monHtml, /<img src=x onerror=alert\(1\)>/);
  assert.match(monHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);

  state.adminOverview = {
    storage: { mode: 'json', persistent: false, isRender: false, healthy: true },
    stats: { totalCtvCount: 2, totalCtvBalance: 100000, totalLocalOrders: 3, totalTransactions: 4 },
    settings: { source: { connected: true, email: 'test@example.com', lookupQuota: state.adminMonitor.lookupQuota } },
  };
  const sysHtml = vm.runInContext('renderAdminSystemPageHtml()', context);
  assert.match(sysHtml, /id="btnAdmProbeLookupQuota"/);
  assert.match(sysHtml, /19 lần đỡ gọi WS/);

  state.identityTool = {
    mode: 'name',
    query: 'BrandNewPlayer',
    loading: false,
    error: partialBlocked.body.message,
    errorCode: 'UPSTREAM_LOOKUP_QUOTA',
    errorStatus: 429,
    quota: { unlimited: false, searchRemaining: 0, detailRemaining: 75 },
    clientStatus: { loading: false, connected: true, availableClients: 6, checkedAt: new Date().toISOString(), error: '' },
    lastResult: null,
    selectedSuid: null,
    selectedDetail: null,
    detailLoadingSuid: null,
    detailError: '',
    history: [],
  };
  const idHtml = vm.runInContext('renderIdentityToolsHtml()', context);
  assert.match(idHtml, /Tìm tên: 0 · Hồ sơ: 75/);
  assert.match(idHtml, /id="btnIdentitySwitchRoleId"/);
  assert.match(idHtml, /lookup-quota-alert/);
  // Confirm single name search no longer auto-fires detail lookup
  assert.equal(toolsSource.includes('loadIdentityProfileDetail(players[0])'), false);
});
