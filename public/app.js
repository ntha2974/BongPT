// ============================================================================
// EBONGIU — SELLER & CTV SYSTEM (AUTHKIT FROSTED GLASS + SIDEBAR MENU)
// ============================================================================

import { createToolViews } from './tools.js';

const previousToken = sessionStorage.getItem('bonglee_token') || sessionStorage.getItem('znplay_token');
if (previousToken && !sessionStorage.getItem('ebongiu_token')) {
  sessionStorage.setItem('ebongiu_token', previousToken);
}
sessionStorage.removeItem('bonglee_token');
localStorage.removeItem('bonglee_token');
sessionStorage.removeItem('bonglee_catalog_cache');
sessionStorage.removeItem('znplay_token');
localStorage.removeItem('znplay_token');
sessionStorage.removeItem('znplay_catalog_cache');

const SAVED_SESSION_KEY = 'ebongiu_saved_session';
const VN_TZ_OFFSET_MS = 7 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function getClientVnDayKey(ts = Date.now()) {
  return new Date(Number(ts) + VN_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function getClientEndOfVnDayTs(ts = Date.now()) {
  const vnLocal = Number(ts) + VN_TZ_OFFSET_MS;
  return (Math.floor(vnLocal / ONE_DAY_MS) + 1) * ONE_DAY_MS - VN_TZ_OFFSET_MS;
}

function clearSavedLocalSession() {
  try { localStorage.removeItem(SAVED_SESSION_KEY); } catch {}
  try { localStorage.removeItem('ebongiu_token'); } catch {}
}

function readStoredAuthToken() {
  try {
    const sessTok = sessionStorage.getItem('ebongiu_token');
    if (sessTok) return String(sessTok);
  } catch {}
  try {
    const raw = localStorage.getItem(SAVED_SESSION_KEY);
    if (!raw) return '';
    const parsed = JSON.parse(raw);
    const tok = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    const exp = Number(parsed?.expiresAt || 0);
    const vnDay = String(parsed?.vnDay || '').trim();
    const now = Date.now();
    if (tok && Number.isFinite(exp) && now < exp && vnDay && vnDay === getClientVnDayKey(now)) {
      try { sessionStorage.setItem('ebongiu_token', tok); } catch {}
      return tok;
    }
    clearSavedLocalSession();
  } catch {
    clearSavedLocalSession();
  }
  return '';
}

function saveAuthToken(token, { remember24h = false, expiresAt = 0, vnDay = '' } = {}) {
  const tok = String(token || '').trim();
  if (!tok) return;
  try { sessionStorage.setItem('ebongiu_token', tok); } catch {}
  try { localStorage.removeItem('ebongiu_token'); } catch {}
  if (remember24h) {
    try {
      if (typeof localStorage.setItem === 'function') {
        const now = Date.now();
        const expTs = Number.isFinite(Number(expiresAt)) && Number(expiresAt) > now
          ? Number(expiresAt)
          : getClientEndOfVnDayTs(now);
        const dayKey = String(vnDay || '').trim() || getClientVnDayKey(now);
        localStorage.setItem(SAVED_SESSION_KEY, JSON.stringify({ token: tok, expiresAt: expTs, vnDay: dayKey }));
      }
    } catch {}
  } else {
    try { localStorage.removeItem(SAVED_SESSION_KEY); } catch {}
  }
}

const state = {
  token: readStoredAuthToken(),
  user: null,
  catalogData: null,
  lastFullPricingVersion: null,
  catalogWarning: '',
  ordersWarning: '',
  loadingCatalog: false,
  loadingOrders: false,
  lastOrdersSyncAt: null,
  ordersManualCooldownUntil: 0,
  ordersManualRefreshing: false,
  lastOrdersSig: '',
  lastCatalogSig: '',
  remoteSummaries: {},

  // Active Sidebar View
  currentView: 'fruit_coin', // default to 'fruit_coin' (Trái cây) or 'dashboard'

  // Filters on Order Pages
  orderSearch: '',
  orderActiveFilter: 'all', // 'all' | '1' | '0'
  orderProgressFilter: 'all', // 'all' | 'running' | 'completed'

  // Orders & Admin Data
  orders: [],
  ordersDepth: 2,
  ordersMore: false,
  ordersCapped: false,
  hasScrolledOrderList: false,
  adminOverview: null,
  adminOverviewPeriod: 'week', // 'week' | 'all'
  adminOverviewWeekStart: '',
  settlementWeekStart: '',
  settlementWeekOnly: true,
  adminMonitor: null,
  adminMonitorActivityCtvId: null,
  adminMonitorActivityData: null,
  adminMonitorActivityLoading: false,
  pricingCtvId: '',
  pricingCatalog: null,
  pricingLoading: false,
  pricingLoadError: '',
  adminPricingTab: 'categories', // 'categories' | 'packages' | 'fruits'
  adminPkgCatFilter: 'all',
  adminFruitFilter: 'all', // 'all' | 'custom'
  adminFruitSearch: '',

  // Modal Create Order State
  modalOrder: {
    category: 'fruit_coin',
    fruitOrderType: 'by_coin', // 'by_coin' | 'by_fruit'
    customer: null, // { customerId, gameProfileId, nickname, suid, region, photoUrl }
    customerTab: 'ingame', // 'ingame' | 'roleid' | 'saved'

    coin_price_package_id: null,
    min_coin_filter: 400000,

    fruit_item_id: 1,
    fruitSearch: '',
    fruit_total_cnt: 10,
    fruit_variant_mode: 'regular', // 'regular' | 'specify'
    fruit_mutation_list: [],
    fruit_preview_price: 0,
    fruit_preview_admin: null,

    price_package_id: null,
    price_mode: 'base', // 'sale' | 'base'
    package_sale_id: null,
    guest_book_message: '',
    gift_id: null,
    gift_plant_id: null,
    mail_message: 'Cảm ơn quý khách',
  },
};
localStorage.removeItem('ebongiu_token');

const { renderIdentityToolsHtml, bindIdentityToolsEvents, loadIdentityClientStatus, loadAdminMonitor, renderAdminMonitorHtml, bindAdminMonitorEvents } =
  createToolViews({ state, apiFetch, moreButton, bindMore, createRequestKey, escapeHtml, showToast, formatVnd, formatDateVi, renderCurrentView, loadOrders });

function createRequestKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

const VIEW_TITLES = {
  dashboard: 'Bảng điều khiển tổng quan',
  farm_gift: 'Đơn quà nông trại',
  mail_gift: 'Đơn quà thư',
  guestbook: 'Đơn bài viết lưu bút',
  buff_tim: 'Đơn Buff Tim',
  buff_luot_xem: 'Đơn tăng lượt xem hồ sơ',
  buff_fan: 'Đơn tăng fan',
  buff_buoc_chan: 'Đơn Tăng Bước Chân',
  buff_sao: 'Đơn Buff Sao',
  weather_buff: 'Đơn Buff Thời Tiết',
  fruit_coin: 'Đơn trái cây',
  fruit_by_fruit: 'Đơn gửi trái cây',
  weekly_settlements: 'Đối soát tuần & Lịch sử số dư',
  order_history: 'Lịch sử đơn hàng',
  identity_tools: 'Trích xuất ID Game / Tên nhân vật',
  admin_monitor: 'Quản trị: Giám sát hoạt động & đối soát CTV',
  admin_pricing: 'Quản trị: Tùy chỉnh Giá từng Sản phẩm & Danh mục',
  admin_ctv: 'Quản trị: Quản lý Tài khoản CTV đặt đơn',
  admin_system: 'Quản trị: Cấu hình kết nối Nguồn API',
};

const MAX_VISIBLE_ORDERS = 20;
const ORDER_LIMIT_CONTACT_TEXT = 'Nếu bạn muốn theo dõi thêm đơn khác, vui lòng ấn vào đây';
const ADMIN_ZALO_URL = 'https://zalo.me/84911872908';
const TRACKABLE_ORDER_CATEGORIES = new Set(['buff_tim', 'buff_sao', 'buff_fan', 'buff_buoc_chan', 'guestbook', 'buff_luot_xem']);
const ZALO_ICON_SVG = '<svg class="zalo-icon-svg" width="22" height="22" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="8" fill="#0068FF"/><text x="14" y="18.2" text-anchor="middle" fill="#FFFFFF" font-family="Arial,sans-serif" font-weight="800" font-size="9.5" letter-spacing="-0.2">Zalo</text></svg>';

function renderOrderLimitNoticeHtml() {
  return `
    <div class="order-limit-notice ${state.hasScrolledOrderList ? 'is-visible' : ''}" id="orderLimitNotice" role="note">
      <span class="order-limit-notice-content">
        <span class="order-limit-notice-text">📌 Nếu bạn muốn theo dõi thêm đơn khác, vui lòng <a href="${ADMIN_ZALO_URL}" target="_blank" rel="noopener noreferrer" class="order-limit-zalo-text-link">ấn vào đây</a></span>
        <a href="${ADMIN_ZALO_URL}" target="_blank" rel="noopener noreferrer" class="order-limit-zalo-icon-link" title="Mở Zalo Admin (0911 872 908)" aria-label="Mở Zalo liên hệ Admin">${ZALO_ICON_SVG}</a>
      </span>
    </div>
  `;
}

function getOrdersManualCooldownLeftSec() {
  return Math.max(0, Math.ceil((Number(state.ordersManualCooldownUntil || 0) - Date.now()) / 1000));
}

function formatSyncTimeVi(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

let manualCooldownTimer = null;
function syncManualReloadButtonUI() {
  if (typeof document === 'undefined') return;
  const left = getOrdersManualCooldownLeftSec();
  const busy = Boolean(state.ordersManualRefreshing);
  const btn = document.getElementById('btnManualReloadOrders');
  if (btn) {
    btn.disabled = busy || left > 0;
    btn.textContent = busy
      ? '⏳ Đang tải...'
      : left > 0
      ? `⏳ Chờ ${left}s...`
      : '↻ Tải dữ liệu mới';
  }
  const topBtn = document.getElementById('btnRefreshCatPage');
  if (topBtn) {
    topBtn.disabled = busy || left > 0;
    topBtn.textContent = busy
      ? '↻ Đang tải...'
      : left > 0
      ? `↻ Chờ ${left}s...`
      : '↻ Làm mới dữ liệu';
  }
}

function startOrdersManualCooldown(seconds) {
  const sec = Math.max(1, Math.round(Number(seconds) || (state.user?.role === 'admin' ? 5 : 15)));
  const target = Date.now() + sec * 1000;
  if (target > state.ordersManualCooldownUntil) {
    state.ordersManualCooldownUntil = target;
  }
  syncManualReloadButtonUI();
  if (manualCooldownTimer && typeof clearTimeout === 'function') {
    clearTimeout(manualCooldownTimer);
    manualCooldownTimer = null;
  }
  const tick = () => {
    manualCooldownTimer = null;
    syncManualReloadButtonUI();
    if (getOrdersManualCooldownLeftSec() > 0 && state.user && typeof setTimeout === 'function') {
      manualCooldownTimer = setTimeout(tick, 1000);
    }
  };
  if (typeof setTimeout === 'function') {
    manualCooldownTimer = setTimeout(tick, 1000);
  }
}

const ORDER_VIEWS = [
  'farm_gift',
  'mail_gift',
  'guestbook',
  'buff_tim',
  'buff_luot_xem',
  'buff_fan',
  'buff_buoc_chan',
  'buff_sao',
  'weather_buff',
  'fruit_coin',
];

const STANDARD_PACKAGE_UNITS = {
  buff_tim: 'Tim',
  buff_luot_xem: 'lượt xem',
  buff_fan: 'Fan',
  buff_buoc_chan: 'Bước chân',
  buff_sao: 'Sao',
  guestbook: 'Bài viết',
  weather_buff: 'Lần',
};

// ============================================================================
// UTILITIES
// ============================================================================
function formatVnd(amount) {
  const n = Number(amount || 0);
  if (!Number.isFinite(n)) return '0đ';
  return `${Math.round(n).toLocaleString('vi-VN')}đ`;
}

function formatCompactVnd(amount) {
  const n = Number(amount || 0);
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`;
  return `${n}đ`;
}

function formatCompactCoin(amount) {
  const n = Number(amount || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e9) {
    const b = Math.floor(n / 1e9);
    const m = Math.floor((n % 1e9) / 1e6);
    return m > 0 ? `${b}B${m}M` : `${b}B`;
  }
  if (n >= 1e6) {
    const m = Math.floor(n / 1e6);
    const k = Math.floor((n % 1e6) / 1e3);
    return k > 0 ? `${m}M${k}k` : `${m}M`;
  }
  if (n >= 1e3) {
    return `${Math.round(n / 1e3)}k`;
  }
  return formatNum(n);
}

function formatNum(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('vi-VN');
}

function formatDateVi(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function showToast(message, duration = 4000) {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  while (container.children && container.children.length >= 4 && container.firstElementChild) {
    container.firstElementChild.remove();
  }
  const el = document.createElement('div');
  el.className = 'toast-item';
  el.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" class="btn-frost" style="padding:3px 8px;font-size:11px;">Đóng</button>
  `;
  el.querySelector('button').addEventListener('click', () => el.remove());
  container.appendChild(el);
  setTimeout(() => {
    if (el.parentNode) el.remove();
  }, duration);
}

let cachedAutomationSignal = null;
function getClientAutomationSignal() {
  if (cachedAutomationSignal !== null) return cachedAutomationSignal;
  try {
    if (typeof navigator !== 'undefined' && navigator.webdriver === true) {
      cachedAutomationSignal = 'webdriver';
    } else if (typeof window !== 'undefined' && (window.__playwright || window.__pw_manual || window._phantom || window.callPhantom)) {
      cachedAutomationSignal = 'playwright';
    } else {
      cachedAutomationSignal = '';
    }
  } catch {
    cachedAutomationSignal = '';
  }
  return cachedAutomationSignal;
}

async function apiFetch(url, method = 'GET', body = null, timeoutMs = 0) {
  const requestToken = state.token;
  const headers = { 'Accept': 'application/json', 'X-Ebong-Client': 'web' };
  const autoSig = getClientAutomationSignal();
  if (autoSig) headers['X-Ebong-Auto'] = autoSig;
  if (state.token) {
    headers['Authorization'] = `Bearer ${state.token}`;
  }
  const opts = { method, headers };
  if (body && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let controller = null;
  let timer = null;
  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    opts.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const sec = timeoutMs > 0 ? (timeoutMs / 1000).toFixed(1).replace(/\.0$/, '') : '6.5';
      throw Object.assign(new Error(`Tải dữ liệu quá thời gian (quá ${sec} giây). Vui lòng bấm Thử lại.`), { code: 'TIMEOUT', status: 504 });
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const data = await res.json().catch(() => null);
  if (requestToken && state.token !== requestToken) {
    throw new Error('Phiên đăng nhập đã thay đổi. Vui lòng thử lại.');
  }
  if (res.status === 401 && requestToken && state.token === requestToken) {
    clearAuthState();
    updateShellAuthUI();
  }
  if (res.status === 503 && (data?.code === 'MAINTENANCE' || data?.maintenance) && state.token && state.user?.role !== 'admin') {
    setCtvMaintenanceOverlay(true, data?.message || 'Hệ thống ebongiu đang bảo trì');
  }
  if (!data || typeof data !== 'object') throw new Error('Máy chủ chưa trả về dữ liệu. Vui lòng thử lại.');
  if (!res.ok && !data.needs_confirmation) {
    throw Object.assign(new Error(data.message || `Lỗi kết nối (${res.status})`), {
      code: data.code,
      status: res.status,
      retryAfterSec: Number(data.retryAfterSec) || 0,
      quotaKind: data.quotaKind || null,
      quota: data.quota || null,
    });
  }
  if (data.pageInfo) data.listUrl = data.nextPath || url;
  return data;
}

function moreButton(data, key, label = 'Xem thêm', cls = 'list-more') {
  const info = data?.pageInfo?.[key];
  const rows = (data?.catalog || data)?.[key];
  if (!info?.more || !Array.isArray(rows) || !rows.length) return '';
  const total = Number(info.total);
  const text = Number.isFinite(total) && total > rows.length ? `${label} (${rows.length}/${total})` : label;
  return `<button type="button" class="btn-frost ${cls}" data-more-key="${escapeHtml(key)}">${escapeHtml(text)}</button>`;
}

function bindMore(root, data, redraw) {
  if (!root || !data) return;
  root.querySelectorAll('[data-more-key]').forEach(btn => {
    const key = btn.dataset.moreKey;
    if (!data.pageInfo?.[key] || btn.dataset.boundMore) return;
    btn.dataset.boundMore = '1';
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const collection = data.catalog || data;
      const rows = collection?.[key];
      const baseUrl = data.listUrls?.[key] || data.listUrl;
      if (!Array.isArray(rows) || !baseUrl) return;
      const info = data.pageInfo[key];
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Đang tải…';
      const [path, query = ''] = String(baseUrl).split('?');
      const qs = new URLSearchParams(query);
      qs.delete('refresh');
      for (const k of Array.from(qs.keys())) {
        if (k.startsWith('keep_')) qs.delete(k);
      }
      qs.set('only', key);
      if (info.nextPage) {
        qs.set('page', String(info.nextPage));
      } else {
        const last = rows.at(-1);
        const cursor = last?.id ?? last?.suid;
        if (cursor == null) {
          btn.disabled = false;
          btn.textContent = origText;
          return;
        }
        qs.set('after', String(cursor));
      }
      if (data.catalog && key !== 'pricing_packages') qs.set('scope', key === 'weather_buff_types' ? 'weather_buff' : key);
      try {
        const next = await apiFetch(path + '?' + qs, 'GET', null, 7000);
        if (!btn.isConnected) return;
        const nextInfo = next.pageInfo?.[key];
        if (!nextInfo) throw new Error('Không tải được thêm dữ liệu. Vui lòng thử lại.');
        if (nextInfo.expired) throw new Error('Danh sách vừa thay đổi. Hãy làm mới để tiếp tục.');
        if (data.catalog) expandCompactFruitMutations(next, data.mutations);
        const nextRows = Array.isArray((next.catalog || next)?.[key]) ? (next.catalog || next)[key] : [];
        const seen = new Set(rows.map(row => row.id ?? row.suid));
        rows.push(...nextRows.filter(row => !seen.has(row.id ?? row.suid)));
        data.pageInfo[key] = nextInfo;
        redraw();
      } catch (err) { showToast(err.message); }
      finally {
        if (btn.isConnected) {
          btn.disabled = false;
          btn.textContent = origText;
        }
      }
    });
  });
}

function setCtvMaintenanceOverlay(active, message = 'Hệ thống ebongiu đang bảo trì') {
  if (state.user?.role === 'admin') active = false;
  state.maintenanceLocked = Boolean(active);
  if (typeof document === 'undefined' || !document.body) return;
  let el = document.getElementById('ebongiuMaintenanceOverlay');
  if (!active) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'ebongiuMaintenanceOverlay';
    el.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(5,6,15,0.94);backdrop-filter:blur(14px);display:flex;align-items:center;justify-content:center;padding:24px;';
    el.innerHTML = `
      <div style="max-width:440px;width:100%;background:#fff;border:1px solid rgba(251,191,36,0.45);border-radius:18px;padding:30px 26px;text-align:center;box-shadow:0 24px 64px rgba(0,0,0,0.6);display:flex;flex-direction:column;align-items:center;gap:14px;">
        <img src="/kitty-shop.jpg" alt="ebongiu" class="brand-logo-img brand-logo-lg" />
        <span class="badge-tag amber" style="font-size:12px;">🛠️ ĐANG BẢO TRÌ</span>
        <h2 id="ebongiuMaintenanceTitle" style="margin:0;color:var(--color-pure-white);font-size:22px;font-weight:700;">${escapeHtml(message)}</h2>
        <p style="margin:0;color:var(--color-moon-mist);font-size:13.5px;line-height:1.6;">
          Hệ thống đang được quản trị viên bảo trì để cập nhật. Trang sẽ tự động mở lại ngay khi hoàn tất.
        </p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:6px;">
          <button type="button" class="btn-violet" id="btnRetryMaintenanceCheck">↻ Kiểm tra lại</button>
          <button type="button" class="btn-frost" id="btnLogoutFromMaintenance">Đăng xuất</button>
        </div>
      </div>
    `;
    document.body.appendChild(el);
    el.querySelector('#btnRetryMaintenanceCheck')?.addEventListener('click', async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      b.textContent = '⏳ Đang kiểm tra...';
      try {
        const p = await fetch('/api/ping', { headers: { Accept: 'application/json' } }).then(r => r.json()).catch(() => null);
        if (p && !p.maintenance) {
          setCtvMaintenanceOverlay(false);
          await initAuth();
          if (state.user) await loadInitialAppData();
          return;
        }
        showToast('Hệ thống ebongiu vẫn đang bảo trì. Vui lòng chờ thêm ít phút.');
      } finally {
        if (document.getElementById('ebongiuMaintenanceOverlay')) {
          b.disabled = false;
          b.textContent = '↻ Kiểm tra lại';
        }
      }
    });
    el.querySelector('#btnLogoutFromMaintenance')?.addEventListener('click', () => {
      logout();
    });
  } else {
    const titleEl = el.querySelector('#ebongiuMaintenanceTitle');
    if (titleEl) titleEl.textContent = message;
  }
}

const APPLIED_UPDATE_VER_KEY = 'ebongiu_applied_update_ver';
let pendingForcedReloadVer = 0;

function readAppliedUpdateVersion() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(APPLIED_UPDATE_VER_KEY) : null;
    const n = Number(raw || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeAppliedUpdateVersion(ver) {
  const n = Number(ver || 0);
  if (!Number.isFinite(n) || n <= 0) return;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(APPLIED_UPDATE_VER_KEY, String(n));
  } catch {}
}

function cleanupForcedUpdateQueryParam() {
  let didAutoUpdate = false;
  try {
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('ebongiu_just_updated') === '1') {
      sessionStorage.removeItem('ebongiu_just_updated');
      didAutoUpdate = true;
    }
  } catch {}
  try {
    if (typeof window !== 'undefined' && window.location?.search) {
      const u = new URL(window.location.href);
      if (u.searchParams.has('_u')) {
        didAutoUpdate = true;
        u.searchParams.delete('_u');
        if (typeof window.history?.replaceState === 'function') {
          const next = u.pathname + (u.searchParams.toString() ? `?${u.searchParams.toString()}` : '') + u.hash;
          window.history.replaceState(null, '', next);
        }
      }
    }
  } catch {}
  return didAutoUpdate;
}

function setCtvUpdateBanner(visible, autoReloading = false) {
  if (state.user?.role === 'admin') visible = false;
  if (typeof document === 'undefined' || !document.body) return;
  let bar = document.getElementById('ebongiuCtvUpdateBanner');
  if (!visible) {
    if (bar) bar.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('button');
    bar.id = 'ebongiuCtvUpdateBanner';
    bar.type = 'button';
    bar.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:99998;background:linear-gradient(90deg,#b72f66,#c8487d);color:white;border:1px solid rgba(196,181,253,0.75);border-radius:999px;padding:10px 22px;font-size:13.5px;font-weight:700;cursor:pointer;box-shadow:0 12px 32px rgba(79,70,229,0.55);display:flex;align-items:center;gap:8px;max-width:calc(100vw - 24px);text-align:center;';
    bar.addEventListener('click', () => {
      try { sessionStorage.removeItem('ebongiu_catalog_cache'); } catch {}
      try { window.location.reload(); } catch {}
    });
    document.body.appendChild(bar);
  }
  bar.textContent = autoReloading
    ? '🔄 Bông đã cập nhật phiên bản mới cho bạn — đang tự động tải lại trang...'
    : '🔄 Bông đã cập nhật phiên bản mới cho bạn';
}

function triggerForcedCtvReload(remoteVer) {
  const ver = Number(remoteVer || 0);
  if (!Number.isFinite(ver) || ver <= 0) return false;
  if (state.user?.role === 'admin') {
    writeAppliedUpdateVersion(ver);
    state.seenUpdateVersion = ver;
    return false;
  }
  const applied = readAppliedUpdateVersion();
  if (applied >= ver) {
    state.seenUpdateVersion = Math.max(Number(state.seenUpdateVersion || 0), ver);
    return false;
  }
  // Never interrupt an active order placement POST; defer reload until POST completes.
  if (state.submittingOrder) {
    pendingForcedReloadVer = Math.max(pendingForcedReloadVer, ver);
    setCtvUpdateBanner(true, true);
    return true;
  }
  pendingForcedReloadVer = 0;
  writeAppliedUpdateVersion(ver);
  state.seenUpdateVersion = ver;
  try {
    sessionStorage.removeItem('ebongiu_catalog_cache');
    sessionStorage.setItem('ebongiu_just_updated', '1');
  } catch {}
  setCtvUpdateBanner(true, true);

  const performReload = () => {
    try {
      if (typeof window !== 'undefined' && window.location) {
        if (typeof window.location.replace === 'function' && window.location.href && /^https?:\/\//i.test(window.location.href)) {
          const nextUrl = new URL(window.location.href);
          nextUrl.searchParams.set('_u', String(ver));
          window.location.replace(nextUrl.toString());
          return;
        }
        if (typeof window.location.reload === 'function') {
          window.location.reload();
        }
      }
    } catch {
      try { window.location.reload(); } catch {}
    }
  };

  if (typeof setTimeout === 'function') {
    setTimeout(performReload, 450);
  } else {
    performReload();
  }
  return true;
}

// ============================================================================
// AUTHENTICATION & SESSION GATE
// ============================================================================
function clearAuthState() {
  state.token = '';
  state.user = null;
  state.catalogData = null;
  state.lastFullPricingVersion = null;
  state.pricingCtvId = '';
  state.pricingCatalog = null;
  state.pricingLoading = false;
  state.pricingLoadError = '';
  state.catalogWarning = '';
  state.ordersWarning = '';
  state.ordersMore = false;
  state.ordersCapped = false;
  state.hasScrolledOrderList = false;
  state.ordersDepth = 2;
  state.orderStats = null;
  state.orderSearch = '';
  state.orderActiveFilter = 'all';
  state.orderProgressFilter = 'all';
  state.loadingCatalog = false;
  state.loadingOrders = false;
  state.lastOrdersSyncAt = null;
  state.ordersManualCooldownUntil = 0;
  state.ordersManualRefreshing = false;
  if (manualCooldownTimer && typeof clearTimeout === 'function') {
    clearTimeout(manualCooldownTimer);
    manualCooldownTimer = null;
  }
  state.lastOrdersSig = '';
  state.lastCatalogSig = '';
  state.lastScopeSyncAt = {};
  state.remoteSummaries = {};
  state.orders = [];
  state.adminOverview = null;
  state.adminMonitor = null;
  state.adminMonitorCtvId = null;
  state.adminMonitorCtvDetail = null;
  state.adminMonitorCtvTab = 'orders';
  state.adminMonitorCtvOrderSearch = '';
  state.adminMonitorCtvCatFilter = 'all';
  state.adminMonitorActivityCtvId = null;
  state.adminMonitorActivityData = null;
  state.adminMonitorActivityLoading = false;
  setCtvMaintenanceOverlay(false);
  setCtvUpdateBanner(false);
  state.seenUpdateVersion = null;
  state.currentView = 'fruit_coin';
  state.modalOrder.customer = null;
  state.modalOrder.customerTab = 'ingame';
  state.modalOrder.fruitSearch = '';
  state.modalOrder.fruit_preview_admin = null;
  state.identityTool = null;
  clearSavedLocalSession();
  sessionStorage.removeItem('ebongiu_token');
  sessionStorage.removeItem('ebongiu_catalog_cache');
  const container = document.getElementById('mainViewContainer');
  if (container) container.innerHTML = '';
  const modal = document.getElementById('appModalOverlay');
  if (modal) modal.style.display = 'none';
  const modalBody = document.getElementById('appModalBody');
  if (modalBody) modalBody.innerHTML = '';
  const adminSection = document.getElementById('sidebarAdminSection');
  if (adminSection) adminSection.style.display = 'none';
  const badge = document.getElementById('sidebarActiveOrdersCount');
  if (badge) badge.hidden = true;
}

function catalogSummaryScope() {
  return state.user?.role === 'admin' ? 'admin_summary' : 'summary';
}

function isUserTypingOrModalOpen() {
  if (state.currentView === 'admin_pricing' && document.querySelector?.('[data-dirty="1"]')) return true;
  const modal = document.getElementById('appModalOverlay');
  if (modal && modal.style.display !== 'none') return true;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return true;
  return false;
}

async function loadInitialAppData() {
  if (!state.user) return;

  renderCurrentView();
  const catTask = loadCatalog(false, catalogSummaryScope()).then(() => {
    if (state.user && !isUserTypingOrModalOpen()) renderCurrentView();
  });
  const ordTask = loadOrders(false).then(() => {
    if (state.user && !isUserTypingOrModalOpen()) renderCurrentView();
  });
  await Promise.all([catTask, ordTask]);
}

async function initAuth() {
  const requestToken = state.token;
  if (state.token) {
    try {
      const r = await apiFetch('/api/auth/me');
      if (r.success && r.user) {
        state.user = r.user;
        if (r.remember24h) {
          saveAuthToken(state.token, {
            remember24h: true,
            expiresAt: r.sessionExpiresAt,
            vnDay: r.sessionVnDay,
          });
        }
        if (r.updateVersion !== undefined) {
          const remoteVer = Number(r.updateVersion || 0);
          if (r.user.role === 'admin') {
            writeAppliedUpdateVersion(remoteVer);
            state.seenUpdateVersion = remoteVer;
          } else if (triggerForcedCtvReload(remoteVer)) {
            updateShellAuthUI();
            return;
          } else if (state.seenUpdateVersion == null) {
            state.seenUpdateVersion = remoteVer;
          }
        }
        updateShellAuthUI();
        return;
      }
    } catch (err) {
      if (state.token !== requestToken) return;
      if (err.code === 'MAINTENANCE') {
        setCtvMaintenanceOverlay(true, err.message || 'Hệ thống ebongiu đang bảo trì');
        return;
      }
      if (err.status !== 401) {
        const message = document.getElementById('gateLoginError');
        message.textContent = 'Chưa kiểm tra được phiên đăng nhập. Tải lại trang khi kết nối ổn định.';
        message.style.display = 'block';
        updateShellAuthUI();
        return;
      }
    }
  }
  clearAuthState();
  updateShellAuthUI();
}

async function loginWithCredentials(identifier, password, remember24h = false) {
  const r = await apiFetch('/api/auth/login', 'POST', { identifier, password, remember24h: Boolean(remember24h) });
  if (r.success && r.token) {
    clearAuthState();
    state.token = r.token;
    state.user = r.user;
    saveAuthToken(r.token, {
      remember24h: Boolean(r.remember24h),
      expiresAt: r.sessionExpiresAt,
      vnDay: r.sessionVnDay,
    });
    const passwordInput = document.getElementById('gateLoginPw');
    if (passwordInput) passwordInput.value = '';
    if (r.updateVersion !== undefined) {
      const remoteVer = Number(r.updateVersion || 0);
      if (r.user.role === 'admin') {
        writeAppliedUpdateVersion(remoteVer);
        state.seenUpdateVersion = remoteVer;
      } else if (triggerForcedCtvReload(remoteVer)) {
        updateShellAuthUI();
        return;
      } else {
        state.seenUpdateVersion = remoteVer;
      }
    }
    showToast(r.remember24h ? `Chào mừng ${r.user.name}! Đã lưu phiên đăng nhập trong hôm nay.` : `Chào mừng ${r.user.name}!`);
    updateShellAuthUI();
    await loadInitialAppData();
  }
}

async function logout() {
  const logoutRequest = apiFetch('/api/auth/logout', 'POST');
  clearAuthState();
  updateShellAuthUI();
  try {
    await logoutRequest;
  } catch {}
}

function updateShellAuthUI() {
  const gate = document.getElementById('authGateScreen');
  const shell = document.getElementById('appShell');

  if (!state.user) {
    if (gate) gate.style.display = 'flex';
    if (shell) shell.style.display = 'none';
    return;
  }

  if (gate) gate.style.display = 'none';
  if (shell) shell.style.display = 'flex';

  const isAdmin = state.user.role === 'admin';
  const roleBadge = document.getElementById('sidebarRoleBadge');
  const adminSec = document.getElementById('sidebarAdminSection');
  const userBadge = document.getElementById('topUserNameBadge');
  const walletPill = document.getElementById('topWalletPill');
  const walletText = document.getElementById('topWalletText');

  if (roleBadge) {
    roleBadge.textContent = isAdmin ? 'ADMIN' : 'CTV';
    roleBadge.className = `badge-tag ${isAdmin ? 'violet' : 'green'}`;
  }
  // CTV NEVER sees the Admin menu section!
  if (adminSec) {
    adminSec.style.display = isAdmin ? 'flex' : 'none';
  }
  if (userBadge) {
    userBadge.textContent = state.user.name;
  }

  if (walletPill && walletText) {
    if (isAdmin) {
      const wl = state.catalogData?.weeklyLimit;
      if (wl) {
        walletPill.className = 'wallet-pill-box';
        walletText.innerHTML = `Đã dùng: <strong style="color:#895d0a;">${formatCompactVnd(wl.spent)}</strong> · Hạn mức: <strong style="color:#28754e;">${formatCompactVnd(wl.limit)}</strong>`;
      } else {
        walletPill.className = 'wallet-pill-box';
        walletText.innerHTML = `Quyền: <strong style="color:#28754e;">Quản trị viên (Admin)</strong>`;
      }
    } else {
      const bal = Number(state.user.balance || 0);
      walletPill.className = `wallet-pill-box ${bal <= 0 ? 'is-empty' : ''}`;
      walletText.innerHTML = `Số dư ví CTV: <strong style="color:${bal > 0 ? '#28754e' : '#ab334a'};">${formatVnd(bal)}</strong>`;
    }
  }
}

// ============================================================================
// LOAD CATALOG, SYSTEM STATUS DOTS & FLASH SALE MARQUEE
// ============================================================================
function applyCatalogSideEffects(r) {
  const st = r?.systemStatus || {};
  const updateDot = (id, working) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('is-loading');
    el.classList.toggle('is-off', !working);
    el.title = working ? 'Đang hoạt động' : 'Không hoạt động';
  };
  updateDot('dot_farm_gift', st.farm_gift);
  updateDot('dot_mail_gift', st.mail_gift);
  updateDot('dot_guestbook', st.guestbook);
  updateDot('dot_buff_tim', st.buff_tim);
  updateDot('dot_buff_luot_xem', st.buff_luot_xem);
  updateDot('dot_buff_fan', st.buff_fan);
  updateDot('dot_buff_buoc_chan', st.buff_buoc_chan);
  updateDot('dot_buff_sao', st.buff_sao);
  updateDot('dot_weather_buff', st.weather_buff);
  const fruitCoinOn = Boolean(st.fruit_coin);
  const fruitByFruitOn = Boolean(st.fruit_by_fruit);
  const fruitAnyOn = Boolean(st.fruit_any ?? (fruitCoinOn || fruitByFruitOn));
  updateDot('dot_fruit_coin', fruitAnyOn);
  const fruitDotEl = document.getElementById('dot_fruit_coin');
  if (fruitDotEl) {
    fruitDotEl.title = `Gửi xu: ${fruitCoinOn ? 'Đang hoạt động' : 'Không hoạt động'} · Gửi trái cây: ${fruitByFruitOn ? 'Đang hoạt động' : 'Không hoạt động'}`;
  }

  updateShellAuthUI();
}

function expandCompactFruitMutations(data, fallbackMutations = null) {
  const fruits = data?.catalog?.fruit_by_fruit;
  const mutMeta = data?.mutations || fallbackMutations || {};
  if (!Array.isArray(fruits)) return;
  for (const f of fruits) {
    if (Array.isArray(f.mp) && !Array.isArray(f.mutation_prices)) {
      f.mutation_prices = f.mp.map(([mk, price]) => {
        const meta = mutMeta[mk] || mutMeta[String(mk)] || {};
        return {
          mutation_key: Number(mk),
          mutation_name: meta.name || `Đột biến #${mk}`,
          mutation_abbr: meta.abbr || '',
          mutation_color: meta.color || '#9b3765',
          unit_price: Number(price || 0),
        };
      });
      delete f.mp;
    }
  }
}

async function loadCatalog(forceRefresh = false, scope = '', timeoutMs = 6500, options = {}) {
  if (!state.user) return false;
  const requestToken = state.token;
  state.loadingCatalog = true;
  try {
    const qs = new URLSearchParams({ paged: '1', ...options });
    if (forceRefresh) qs.set('refresh', '1');
    if (scope) qs.set('scope', scope);
    if (state.user.role !== 'admin') qs.set('compact', '1');
    const url = `/api/catalog${qs.toString() ? `?${qs.toString()}` : ''}`;
    const r = await apiFetch(url, 'GET', null, timeoutMs);
    if (!r.success || state.token !== requestToken) return false;

    const prev = state.catalogData;
    if (prev && r.pricingVersion < prev.pricingVersion) return false;
    r.listUrls = Object.fromEntries(Object.keys(r.pageInfo || {}).map(k => [k, url]));
    if (!r.partialScope || r.partialScope.endsWith('summary')) state.lastFullPricingVersion = r.pricingVersion;
    const merged = r.partialScope && prev
      ? {
          ...prev,
          listUrls: { ...prev.listUrls, ...r.listUrls },
          pageInfo: { ...prev.pageInfo, ...r.pageInfo },
          weeklyLimit: r.weeklyLimit ?? prev.weeklyLimit,
          processingRates: r.processingRates ?? prev.processingRates,
          totalFruitStock: r.totalFruitStock ?? prev.totalFruitStock,
          syncedAt: r.syncedAt || prev.syncedAt,
          pricingVersion: r.pricingVersion ?? prev.pricingVersion,
          fruitOrderFee: r.fruitOrderFee ?? prev.fruitOrderFee,
          systemStatus: r.systemStatus || prev.systemStatus,
          hnSettings: r.hnSettings || prev.hnSettings,
          coinStock: r.coinStock !== undefined ? r.coinStock : prev.coinStock,
          coinTiers: r.coinTiers !== undefined ? r.coinTiers : prev.coinTiers,
          mutations: r.mutations || prev.mutations,
          catalog: {
            ...(prev.catalog || {}),
            ...(r.catalog || {}),
          },
        }
      : r;

    expandCompactFruitMutations(merged, prev?.mutations);

    const sig = JSON.stringify({
      pv: merged.pricingVersion,
      s: merged.systemStatus,
      wl: merged.weeklyLimit,
      fc: (merged.catalog?.fruit_coin || []).map(p => [p.id, p.total_price, p.is_on_sale, p.sale?.slots_remaining]),
      fb: (merged.catalog?.fruit_by_fruit || []).map(f => [f.id, f.unit_price, f.stock_quantity]),
      bt: (merged.catalog?.buff_tim || []).map(p => [p.id, p.total_price, p.base_price, p.is_on_sale, (p.sales || []).map(s => [s.id, s.sale_price, s.slots_remaining])]),
      views: (merged.catalog?.buff_luot_xem || []).map(p => [p.id, p.quantity, p.total_price, p.base_price, p.is_on_sale, (p.sales || []).map(s => [s.id, s.sale_price, s.slots_remaining])]),
      fan: (merged.catalog?.buff_fan || []).map(p => [p.id, p.quantity, p.total_price, p.base_price, p.is_on_sale, (p.sales || []).map(s => [s.id, s.sale_price, s.slots_remaining])]),
      bc: (merged.catalog?.buff_buoc_chan || []).map(p => [p.id, p.quantity, p.total_price, p.base_price, p.is_on_sale, (p.sales || []).map(s => [s.id, s.sale_price, s.slots_remaining])]),
      bs: (merged.catalog?.buff_sao || []).map(p => [p.id, p.total_price, p.base_price, p.is_on_sale, (p.sales || []).map(s => [s.id, s.sale_price, s.slots_remaining])]),
      gb: (merged.catalog?.guestbook || []).map(p => [p.id, p.total_price, p.base_price, p.is_on_sale, (p.sales || []).map(s => [s.id, s.sale_price, s.slots_remaining])]),
      wb: (merged.catalog?.weather_buff || []).map(p => [p.id, p.total_price, p.base_price, p.is_on_sale, (p.sales || []).map(s => [s.id, s.sale_price, s.slots_remaining])]),
      fg: (merged.catalog?.farm_gift || []).map(g => [g.id, (g.packages || []).map(p => [p.id, p.total_price, p.is_on_sale, p.sale?.slots_remaining])]),
      mg: (merged.catalog?.mail_gift || []).map(g => [g.id, (g.packages || []).map(p => [p.id, p.total_price, p.is_on_sale, p.sale?.slots_remaining])]),
      cs: merged.coinStock?.quantity,
    });
    const changed = sig !== state.lastCatalogSig || !state.catalogData;
    state.lastCatalogSig = sig;
    state.catalogData = merged;
    state.catalogWarning = '';
    if (!state.lastScopeSyncAt) state.lastScopeSyncAt = {};
    const syncedNow = Date.now();
    if (scope) {
      state.lastScopeSyncAt[scope] = syncedNow;
      if (scope === 'fruit_all') {
        state.lastScopeSyncAt.fruit_coin = syncedNow;
        state.lastScopeSyncAt.fruit_by_fruit = syncedNow;
      }
    } else {
      state.lastScopeSyncAt.all = syncedNow;
    }

    applyCatalogSideEffects(merged);
    return changed;
  } catch (err) {
    if (state.token === requestToken) {
      state.catalogWarning = err?.code === 'TIMEOUT'
        ? err.message
        : 'Chưa đồng bộ được bảng giá nguồn. Bấm Làm mới dữ liệu để thử lại.';
    }
    return false;
  } finally {
    if (state.token === requestToken) state.loadingCatalog = false;
  }
}

// ============================================================================
// LOAD ORDERS & ADMIN OVERVIEW
// ============================================================================
let orderRequestVersion = 0;
async function loadOrders(forceRefresh = false, timeoutMs = 6500, options = {}) {
  if (!state.user) return false;
  const requestToken = state.token;
  const view = state.currentView;
  if (!ORDER_VIEWS.includes(view) && !['order_history', 'dashboard'].includes(view)) return false;
  const version = ++orderRequestVersion;
  const targetDepth = view === 'dashboard' ? 1 : 2;
  state.ordersDepth = targetDepth;
  const category = view === 'fruit_coin' ? 'fruit_all' : ORDER_VIEWS.includes(view) ? view : 'all';
  const qs = new URLSearchParams({ category, paged: '1', depth: String(targetDepth) });
  if (forceRefresh) qs.set('refresh', '1');
  if (forceRefresh && options?.manual) qs.set('manual', '1');
  if (view !== 'dashboard' && state.orderSearch.trim()) qs.set('q', state.orderSearch.trim());
  if (ORDER_VIEWS.includes(view)) { qs.set('active', state.orderActiveFilter); qs.set('progress', state.orderProgressFilter); }
  state.loadingOrders = true;
  try {
    const r = await apiFetch('/api/orders?' + qs, 'GET', null, timeoutMs);
    if (r.success && version === orderRequestVersion && state.currentView === view && state.token === requestToken) {
      state.ordersMore = false;
      state.ordersCapped = Boolean(r.cappedAtLimit);
      state.orderStats = r.orderStats || null;
      if (r.syncedAt) state.lastOrdersSyncAt = r.syncedAt;
      const nextOrders = (r.orders || []).slice(0, MAX_VISIBLE_ORDERS);
      const sig = `${nextOrders.length}:${nextOrders.map(o => `${o.id}:${o.status}:${o.isActive}:${o.completedCnt}:${o.sendingCnt}:${o.failedCnt}:${o.cancelRequested ? 1 : 0}:${o.weatherDeleteAt || ''}:${o.customerTrackUrl || ''}`).join('|')}`;
      const changed = sig !== state.lastOrdersSig;
      state.lastOrdersSig = sig;
      state.orders = nextOrders;
      state.remoteSummaries = r.remoteSummaries || {};
      state.ordersWarning = r.partial ? 'Một phần danh sách đơn chưa đồng bộ được với nguồn.' : '';
      const activeCount = state.orderStats?.active_orders ?? state.orders.filter((o) => o.status !== 'completed' && o.isActive).length;
      const badge = document.getElementById('sidebarActiveOrdersCount');
      if (badge) { badge.hidden = category !== 'all'; badge.textContent = String(activeCount) + (state.orderStats?.partial ? '+' : ''); }
      return options?.returnMeta ? { ok: true, changed, partial: Boolean(r.partial), cooldownSec: r.cooldownSec, syncedAt: r.syncedAt } : changed;
    }
  } catch (err) {
    if (options?.throwOnError) throw err;
    if (state.token === requestToken && version === orderRequestVersion) state.ordersWarning = 'Chưa cập nhật được danh sách đơn.';
  } finally {
    if (state.token === requestToken && version === orderRequestVersion) state.loadingOrders = false;
  }
  return options?.returnMeta ? { ok: false, changed: false } : false;
}

async function handleManualOrdersReload(catKey = null) {
  if (!state.user || state.ordersManualRefreshing) return;
  const left = getOrdersManualCooldownLeftSec();
  if (left > 0) {
    showToast(`Vui lòng đợi ${left} giây trước khi bấm Tải dữ liệu mới.`);
    syncManualReloadButtonUI();
    return;
  }
  state.ordersManualRefreshing = true;
  syncManualReloadButtonUI();
  try {
    const res = await loadOrders(true, 8500, { manual: true, returnMeta: true, throwOnError: true });
    const cdSec = Number(res?.cooldownSec) || (state.user?.role === 'admin' ? 5 : 15);
    startOrdersManualCooldown(cdSec);
    if (res?.partial) {
      showToast('Đã đồng bộ một phần dữ liệu đơn từ hệ thống nguồn.');
    } else {
      showToast('Đã tải dữ liệu đơn hàng mới nhất!');
    }
    if (!catKey || state.currentView === catKey) {
      renderCurrentView();
      syncManualReloadButtonUI();
    }
  } catch (err) {
    if (err?.status === 429 || err?.code === 'REFRESH_COOLDOWN') {
      startOrdersManualCooldown(Number(err?.retryAfterSec) || (state.user?.role === 'admin' ? 5 : 15));
      showToast(err.message || 'Vui lòng đợi ít giây trước khi tải dữ liệu mới.');
    } else {
      startOrdersManualCooldown(5);
      showToast(err?.message || 'Chưa tải được dữ liệu mới. Vui lòng thử lại sau ít giây.');
    }
  } finally {
    state.ordersManualRefreshing = false;
    syncManualReloadButtonUI();
  }
}

let adminOverviewVersion = 0;
function formatWeekRangeLabel(weekStart, weekEnd) {
  const short = (iso) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    return m ? `${m[3]}/${m[2]}` : String(iso || '');
  };
  if (!weekStart) return 'Tuần hiện tại';
  return weekEnd ? `${short(weekStart)} – ${short(weekEnd)}` : short(weekStart);
}

async function loadAdminOverview() {
  if (!state.user || state.user.role !== 'admin') return;
  const requestToken = state.token;
  const version = ++adminOverviewVersion;
  try {
    const selected = state.currentView === 'admin_pricing' && state.pricingCtvId;
    const params = new URLSearchParams({ paged: '1' });
    if (selected) params.set('selected', selected);
    if (state.adminOverviewWeekStart) params.set('week_start', state.adminOverviewWeekStart);
    const r = await apiFetch('/api/admin/overview?' + params.toString());
    if (r.success && version === adminOverviewVersion && state.token === requestToken && state.user?.role === 'admin') {
      state.adminOverview = r;
    }
  } catch (err) {
    console.error('Error loading admin overview:', err);
    return false;
  }
  return true;
}

// ============================================================================
// VIEW ROUTER & RENDERER
// ============================================================================
function setMobileMenuOpen(open) {
  document.getElementById('appSidebar')?.classList.toggle('is-open', open);
  document.getElementById('sidebarBackdrop')?.classList.toggle('is-open', open);
  const toggle = document.getElementById('btnToggleMobileSidebar');
  if (toggle) toggle.ariaExpanded = String(open);
}

function switchView(viewKey) {
  if (!state.user) return;
  if (!Object.hasOwn(VIEW_TITLES, viewKey) || (viewKey.startsWith('admin_') && state.user.role !== 'admin')) {
    viewKey = 'fruit_coin';
  }
  state.currentView = viewKey;
  state.ordersDepth = viewKey === 'dashboard' ? 1 : 2;
  state.ordersMore = false;
  state.ordersCapped = false;
  state.hasScrolledOrderList = false;
  state.orders = [];
  state.orderStats = null;
  state.remoteSummaries = {};
  state.ordersWarning = '';
  state.lastOrdersSig = '';
  state.orderSearch = '';
  state.orderActiveFilter = 'all';
  state.orderProgressFilter = 'all';
  if (viewKey !== 'admin_pricing' && state.pricingCatalog) {
    state.pricingCatalog = null;
  }
  if (viewKey !== 'identity_tools' && state.identityTool?.lastResult) {
    state.identityTool.lastResult = null;
    state.identityTool.selectedSuid = null;
    state.identityTool.selectedDetail = null;
  }
  if (viewKey === 'admin_monitor' || state.adminMonitor) {
    state.adminMonitor = null;
    state.adminMonitorCtvId = null;
    state.adminMonitorCtvDetail = null;
    state.adminMonitorActivityCtvId = null;
    state.adminMonitorActivityData = null;
    state.adminMonitorActivityLoading = false;
  }
  document.querySelectorAll('.sidebar-item[data-view]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === viewKey);
  });
  const titleEl = document.getElementById('topNavbarViewTitle');
  if (titleEl) {
    titleEl.textContent = VIEW_TITLES[viewKey] || 'ebongiu';
  }
  setMobileMenuOpen(false);

  if (viewKey === 'admin_ctv' || (viewKey === 'admin_system' && !state.adminOverview)) {
    const container = document.getElementById('mainViewContainer');
    container.textContent = 'Đang tải dữ liệu quản trị…';
    loadAdminOverview().then(loaded => {
      if (state.currentView !== viewKey || state.user?.role !== 'admin') return;
      if (loaded && state.adminOverview) renderCurrentView();
      else container.textContent = 'Chưa tải được dữ liệu quản trị. Chọn lại mục này để thử lại.';
    });
    return;
  }
  if (viewKey === 'admin_pricing') {
    state.pricingCatalog = null;
    state.pricingLoading = true;
    state.pricingLoadError = '';
    renderCurrentView();
    Promise.all([loadAdminOverview(), loadCtvPricing(state.pricingCtvId, false, { silent: true })]).then(() => {
      if (state.currentView === viewKey && state.user?.role === 'admin') renderCurrentView();
    });
    return;
  }
  if (ORDER_VIEWS.includes(viewKey) || ['order_history','dashboard'].includes(viewKey)) {
    loadOrders().then(() => { if (state.currentView === viewKey && state.user) renderCurrentView(); });
    if (viewKey === 'dashboard') loadCatalog(false, 'fruit_all').then(() => { if (state.currentView === viewKey && state.user) renderCurrentView(); });
  }
  renderCurrentView();
  if (viewKey === 'identity_tools') loadIdentityClientStatus();
  if (viewKey === 'admin_monitor') loadAdminMonitor();
}

function renderCurrentView() {
  const container = document.getElementById('mainViewContainer');
  if (!container || !state.user) return;
  if (state.currentView.startsWith('admin_') && state.user.role !== 'admin') {
    switchView('fruit_coin');
    return;
  }

  const view = state.currentView;

  // Show zero-balance warning banner at top of page if CTV has 0đ
  const isCtvZeroBalance = state.user.role !== 'admin' && Number(state.user.balance || 0) <= 0;
  const zeroBannerHtml = isCtvZeroBalance
    ? `
      <div class="glass-panel" style="background:rgba(228,109,76,0.16);box-shadow:rgba(228,109,76,0.45) 0 0 0 1px inset;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
        <div>
          <div style="font-weight:600;color:#ab334a;font-size:14px;">⚠️ Tài khoản CTV của bạn chưa có số dư (0đ)</div>
          <div style="font-size:12px;color:var(--color-moon-mist);margin-top:2px;">
            Bạn vẫn có thể dùng công cụ tra cứu. Để đặt đơn, cần có đủ số dư và hệ thống lưu trữ ví an toàn. Liên hệ Admin khi cần nạp ví.
          </div>
        </div>
        <span class="badge-tag red">Cần nạp ví để thao tác</span>
      </div>
    `
    : '';

  if (ORDER_VIEWS.includes(view)) {
    container.innerHTML = zeroBannerHtml + renderOrderCategoryPageHtml(view);
    bindOrderCategoryPageEvents(view);
    bindMoreOrders(container);
  } else if (view === 'dashboard') {
    container.innerHTML = zeroBannerHtml + renderDashboardOverviewHtml();
    bindDashboardEvents();
  } else if (view === 'weekly_settlements') {
    container.innerHTML = zeroBannerHtml + `<div class="glass-panel">Đang tải dữ liệu đối soát tuần...</div>`;
    renderWeeklySettlementsView(container, zeroBannerHtml);
  } else if (view === 'order_history') {
    container.innerHTML = zeroBannerHtml + renderOrderHistoryHtml();
    bindOrderHistoryEvents();
    bindMoreOrders(container);
  } else if (view === 'identity_tools') {
    container.innerHTML = zeroBannerHtml + renderIdentityToolsHtml();
    bindIdentityToolsEvents();
  } else if (view === 'admin_monitor' && state.user.role === 'admin') {
    container.innerHTML = renderAdminMonitorHtml();
    bindAdminMonitorEvents();
  } else if (view === 'admin_pricing' && state.user.role === 'admin') {
    container.innerHTML = renderAdminPricingPageHtml();
    bindAdminPricingEvents();
  } else if (view === 'admin_ctv' && state.user.role === 'admin') {
    container.innerHTML = renderAdminCtvPageHtml();
    bindAdminCtvEvents();
  } else if (view === 'admin_system' && state.user.role === 'admin') {
    container.innerHTML = renderAdminSystemPageHtml();
    bindAdminSystemEvents();
  }
}

// ============================================================================
// 1. RENDER ORDER CATEGORY PAGE (MATCHES SCREENSHOT 1 EXACTLY)
// ============================================================================
function renderOrderCategoryPageHtml(catKey) {
  const r = state.catalogData;
  const isWorking = !!(r?.systemStatus?.[catKey]);
  const rates = r?.processingRates || {};

  const rateKeyMap = {
    farm_gift: 'farm_gift_order',
    mail_gift: 'mail_gift_order',
    guestbook: 'guest_book_order',
    buff_tim: 'buff_tim_order',
    buff_luot_xem: 'buff_luot_xem_order',
    buff_fan: 'buff_fan_order',
    buff_buoc_chan: 'buff_buoc_chan_order',
    buff_sao: 'buff_sao_order',
    weather_buff: 'weather_buff_order',
    fruit_coin: 'fruit_order',
  };
  const rateObj = rates[rateKeyMap[catKey]] || { assigned_rate: 0, completed_rate: 0, cooldown_second: 180 };

  // Filter orders belonging to this category
  const catOrders = state.orders.filter((o) =>
    catKey === 'fruit_coin'
      ? o.category === 'fruit_coin' || o.category === 'fruit_by_fruit'
      : o.category === catKey
  );

  // Admin uses HoanNguyen's live summary totals when available so numbers match source 100%.
  const remSum = (state.user?.role === 'admin' && state.remoteSummaries?.[catKey]) || state.orderStats;

  const totalOrders = remSum ? Number(remSum.total_orders ?? catOrders.length) : catOrders.length;
  const completedOrders = remSum ? Number(remSum.completed_orders ?? 0) : catOrders.filter((o) => o.status === 'completed').length;
  const activeOrdersCount = remSum ? Number(remSum.active_orders ?? 0) : catOrders.filter((o) => o.status !== 'completed' && o.isActive).length;
  const inactiveOrdersCount = remSum ? Number(remSum.inactive_orders ?? 0) : catOrders.filter((o) => o.status !== 'completed' && !o.isActive).length;

  const totalUnits = remSum ? Number(remSum.total_units ?? 0) : catOrders.reduce((s, o) => s + Number(o.totalCnt || 0), 0);
  const completedUnits = remSum ? Number(remSum.completed_units ?? 0) : catOrders.reduce((s, o) => s + Number(o.completedCnt || 0), 0);
  const activeRemainingUnits = remSum
    ? Number(remSum.active_units ?? 0)
    : catOrders
        .filter((o) => o.status !== 'completed' && o.isActive)
        .reduce((s, o) => s + Math.max(0, Number(o.totalCnt || 0) - Number(o.completedCnt || 0)), 0);
  const pausedRemainingUnits = remSum
    ? Number(remSum.inactive_units ?? 0)
    : catOrders
        .filter((o) => o.status !== 'completed' && !o.isActive)
        .reduce((s, o) => s + Math.max(0, Number(o.totalCnt || 0) - Number(o.completedCnt || 0)), 0);

  const syncedTimeText = r?.syncedAt
    ? new Date(r.syncedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '';

  const unitLabelMap = {
    farm_gift: 'quà',
    mail_gift: 'thư',
    guestbook: 'bài viết',
    buff_tim: 'tim',
    buff_luot_xem: 'lượt xem',
    buff_fan: 'Fan',
    buff_buoc_chan: 'bước chân',
    buff_sao: 'sao',
    weather_buff: 'lần',
    fruit_coin: 'trái',
  };
  const unitName = unitLabelMap[catKey] || 'đơn vị';

  const isFruitPage = catKey === 'fruit_coin';
  const isFruitCoinWorking = Boolean(r?.systemStatus?.fruit_coin);
  const isFruitByFruitWorking = Boolean(r?.systemStatus?.fruit_by_fruit);

  const renderStatusChip = (working, labelPrefix = '') => {
    const prefix = labelPrefix ? `${escapeHtml(labelPrefix)} · ` : '';
    const statusText = state.catalogWarning
      ? 'Chưa đồng bộ'
      : !r
      ? 'Đang kiểm tra...'
      : working
      ? 'Đang hoạt động'
      : 'Không hoạt động';
    return `
      <span class="system-status-chip ${!r ? '' : working ? 'is-working' : 'is-not-working'}">
        ● ${prefix}${statusText}
      </span>
    `;
  };

  const statusChipsHtml = isFruitPage
    ? `${renderStatusChip(isFruitCoinWorking, 'Gửi xu')}${renderStatusChip(isFruitByFruitWorking, 'Gửi trái cây')}`
    : renderStatusChip(isWorking);

  // Separate fruit vs coin telemetry on fruit_coin page (matching source FruitCoinOrderStatsPanel)
  const fruitOnlyOrders = isFruitPage ? catOrders.filter((o) => o.category === 'fruit_by_fruit') : [];
  const coinOnlyOrders = isFruitPage ? catOrders.filter((o) => o.category === 'fruit_coin') : [];
  const totalFruitUnits = remSum?.total_fruit_units != null
    ? Number(remSum.total_fruit_units)
    : fruitOnlyOrders.reduce((s, o) => s + Number(o.totalCnt || 0), 0);
  const completedFruitUnits = remSum?.completed_fruit_units != null
    ? Number(remSum.completed_fruit_units)
    : fruitOnlyOrders.reduce((s, o) => s + Number(o.completedCnt || 0), 0);
  const activeFruitUnits = remSum?.active_fruit_units != null
    ? Number(remSum.active_fruit_units)
    : fruitOnlyOrders
        .filter((o) => o.status !== 'completed' && o.isActive)
        .reduce((s, o) => s + Math.max(0, Number(o.totalCnt || 0) - Number(o.completedCnt || 0)), 0);
  const inactiveFruitUnits = remSum?.inactive_fruit_units != null
    ? Number(remSum.inactive_fruit_units)
    : fruitOnlyOrders
        .filter((o) => o.status !== 'completed' && !o.isActive)
        .reduce((s, o) => s + Math.max(0, Number(o.totalCnt || 0) - Number(o.completedCnt || 0)), 0);

  const totalCoinUnits = remSum?.total_coin_units != null
    ? Number(remSum.total_coin_units)
    : coinOnlyOrders.reduce((s, o) => s + Number(o.totalCnt || 0), 0);
  const completedCoinUnits = remSum?.completed_coin_units != null
    ? Number(remSum.completed_coin_units)
    : coinOnlyOrders.reduce((s, o) => s + Number(o.completedCnt || 0), 0);
  const activeCoinUnits = remSum?.active_coin_units != null
    ? Number(remSum.active_coin_units)
    : coinOnlyOrders
        .filter((o) => o.status !== 'completed' && o.isActive)
        .reduce((s, o) => s + Math.max(0, Number(o.totalCnt || 0) - Number(o.completedCnt || 0)), 0);
  const inactiveCoinUnits = remSum?.inactive_coin_units != null
    ? Number(remSum.inactive_coin_units)
    : coinOnlyOrders
        .filter((o) => o.status !== 'completed' && !o.isActive)
        .reduce((s, o) => s + Math.max(0, Number(o.totalCnt || 0) - Number(o.completedCnt || 0)), 0);
  const hasCoinTotals = totalCoinUnits > 0 || completedCoinUnits > 0 || activeCoinUnits > 0 || inactiveCoinUnits > 0;

  // Apply search/status filters
  const filteredOrders = catOrders.filter((o) => {
    if (state.orderActiveFilter === '1' && !o.isActive) return false;
    if (state.orderActiveFilter === '0' && o.isActive) return false;
    if (state.orderProgressFilter === 'running' && ['completed', 'cancelled'].includes(o.status)) return false;
    if (state.orderProgressFilter === 'completed' && o.status !== 'completed') return false;
    if (state.orderSearch.trim()) {
      const q = state.orderSearch.trim().toLowerCase();
      const matchName = String(o.customer?.nickname || '').toLowerCase().includes(q);
      const matchSuid = String(o.customer?.suid || '').toLowerCase().includes(q);
      const matchId = String(o.remoteOrderId || o.id).toLowerCase().includes(q);
      if (!matchName && !matchSuid && !matchId) return false;
    }
    return true;
  });

  // Extra footer buttons inside Stats Panel (Kho trái cây / Kho xu / Bảng giá)
  let footerButtonsHtml = '';
  if (catKey === 'fruit_coin') {
    footerButtonsHtml = `
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;">
        <button type="button" class="btn-frost" id="btnViewFruitWarehouse">📦 Xem kho trái cây</button>
        <button type="button" class="btn-frost" id="btnViewCoinWarehouse">🪙 Xem kho xu</button>
        ${isFruitCoinWorking ? `<button type="button" class="btn-frost" id="btnViewCategoryPrices">🏷️ Xem bảng giá gói xu</button>` : ''}
      </div>
    `;
  } else if (Object.hasOwn(STANDARD_PACKAGE_UNITS, catKey) || catKey === 'mail_gift' || catKey === 'farm_gift') {
    footerButtonsHtml = `
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;">
        <button type="button" class="btn-frost" id="btnViewCategoryPrices">🏷️ Xem bảng giá ${escapeHtml(VIEW_TITLES[catKey])}</button>
      </div>
    `;
  }

  const hnCfg = r?.hnSettings || {};
  const minCoinPerFruit = Number(hnCfg.min_coin_per_fruit ?? 400000);
  const maxCoinForFruit = Number(hnCfg.max_coin_for_fruit_order ?? 600000);
  const maxFruitsPerDay = Number(hnCfg.max_fruits_per_customer_per_day ?? 30);

  return `
    ${[state.catalogWarning, state.ordersWarning].filter(Boolean).map(msg => `<p role="status" class="tool-warning">${escapeHtml(msg)}</p>`).join('')}
    <div class="glass-panel">
      <div class="panel-title-row">
        <div class="panel-title-left">
          <span class="panel-title-text">${escapeHtml(VIEW_TITLES[catKey])}</span>
          ${statusChipsHtml}
          ${syncedTimeText ? `<span style="font-size:11px;color:var(--color-fog-veil);">Đồng bộ: ${escapeHtml(syncedTimeText)}</span>` : ''}
        </div>
        <button type="button" class="btn-frost" id="btnRefreshCatPage" style="font-size:12px;">
          ↻ Làm mới dữ liệu
        </button>
      </div>

      ${remSum?.partial ? '<p class="tool-note">Các chỉ số tiến độ tính trên những đơn đã đồng bộ.</p>' : ''}
      <div class="stats-three-grid">
        <div class="stat-subcard">
          <div class="stat-subcard-head">
            <div class="stat-icon-box blue">📋</div>
            <span>Đơn hàng</span>
          </div>
          <div class="stat-main-metric">
            <span>Đã hoàn thành:</span>
            <strong>${completedOrders}</strong>
            <span>/ ${totalOrders}</span>
          </div>
          <hr class="stat-divider" />
          <div class="stat-meta-row">
            <span><span style="color:#28754e;">▶ Đang bật</span> <strong>${activeOrdersCount}</strong></span>
            <span><span style="color:#a8304c;">⏸ Đang tắt</span> <strong>${inactiveOrdersCount}</strong></span>
          </div>
        </div>

        <div class="stat-subcard">
          <div class="stat-subcard-head">
            <div class="stat-icon-box amber">${isFruitPage ? '🍎' : '🎁'}</div>
            <span>${isFruitPage ? 'Đơn trái cây' : `Tiến độ ${escapeHtml(unitName)}`}</span>
          </div>
          ${
            isFruitPage
              ? `
                <div class="stat-main-metric">
                  <span>Đã gửi thành công:</span>
                  <strong>${formatNum(completedFruitUnits)}</strong>
                  <span>/ ${formatNum(totalFruitUnits)} trái cây</span>
                </div>
                ${
                  hasCoinTotals
                    ? `
                      <div class="fruit-dual-stats-coin">
                        <span>🪙</span>
                        <strong>${formatNum(completedCoinUnits)}</strong>
                        <span>/ ${formatCompactCoin(totalCoinUnits)} xu</span>
                      </div>
                    `
                    : ''
                }
                <hr class="stat-divider" />
                <div class="stat-meta-row">
                  <span><span style="color:#28754e;">↗ Đang chạy</span> <strong>${formatNum(activeFruitUnits)} trái</strong></span>
                  <span><span style="color:#a8304c;">⏹ Tạm dừng</span> <strong>${formatNum(inactiveFruitUnits)} trái</strong></span>
                </div>
                ${
                  activeCoinUnits > 0 || inactiveCoinUnits > 0
                    ? `
                      <div class="stat-meta-row">
                        <span><span style="color:#28754e;">↗ Đang chạy</span> <strong>${formatNum(activeCoinUnits)} xu</strong></span>
                        <span><span style="color:#a8304c;">⏹ Tạm dừng</span> <strong>${formatNum(inactiveCoinUnits)} xu</strong></span>
                      </div>
                    `
                    : ''
                }
              `
              : `
                <div class="stat-main-metric">
                  <span>Đã gửi thành công:</span>
                  <strong>${formatNum(completedUnits)}</strong>
                  <span>/ ${formatNum(totalUnits)}</span>
                </div>
                <hr class="stat-divider" />
                <div class="stat-meta-row">
                  <span><span style="color:#28754e;">↗ Đang chạy</span> <strong>${formatNum(activeRemainingUnits)}</strong></span>
                  <span><span style="color:#a8304c;">⏹ Tạm dừng</span> <strong>${formatNum(pausedRemainingUnits)}</strong></span>
                </div>
              `
          }
        </div>

        <div class="stat-subcard">
          <div class="stat-subcard-head">
            <div class="stat-icon-box violet">⚡</div>
            <span>Tốc độ xử lý</span>
          </div>
          <div class="stat-meta-row">
            <span>☁️ Tốc độ gửi:</span>
            <strong style="color:var(--color-pure-white);">${Number(rateObj.assigned_rate || 0).toFixed(1)} ${escapeHtml(unitName)}/phút</strong>
          </div>
          <div class="stat-meta-row">
            <span>✓ Thành công:</span>
            <strong style="color:#28754e;">${Number(rateObj.completed_rate || 0).toFixed(1)} ${escapeHtml(unitName)}/phút</strong>
          </div>
          <div class="stat-meta-row">
            <span>🕒 Chờ sau lỗi:</span>
            <strong style="color:var(--color-pure-white);">${rateObj.cooldown_second ?? 180} giây</strong>
          </div>
        </div>
      </div>

      ${footerButtonsHtml}
    </div>

    ${
      isFruitPage
        ? `
      <div class="glass-panel fruit-notes-card">
        <div class="fruit-notes-badge">Lưu ý:</div>
        <ul class="fruit-notes-list">
          <li>Đơn xu không gửi Sâm.</li>
          <li>Hệ thống chỉ chọn trái từ <strong>${escapeHtml(formatCompactCoin(minCoinPerFruit))}</strong> xu trở lên để gửi đơn xu, hoặc chọn mốc lọc giá khác.</li>
          ${maxCoinForFruit > 0 ? `<li>Hệ thống chỉ chọn trái từ <strong>${escapeHtml(formatCompactCoin(maxCoinForFruit))}</strong> xu trở xuống để gửi đơn gửi trái cây cụ thể.</li>` : ''}
          ${maxFruitsPerDay > 0 ? `<li>Mỗi khách tối đa <strong>${formatNum(maxFruitsPerDay)}</strong> trái/ngày (xu và trái), reset 07:00.</li>` : ''}
          <li>Trái còn ít trong kho có thể gửi chậm, lâu nhất khoảng 1 ngày.</li>
          ${state.user?.role === 'admin' ? `<li>Bạn chỉ có thể xóa đơn chưa gửi trái nào, hoặc đơn đã hoàn thành.</li>` : ''}
        </ul>
      </div>
    `
        : catKey === 'weather_buff'
        ? `
      <div class="glass-panel" style="padding:14px 18px;border-left:3px solid #9b3765;">
        <div style="font-size:13px;font-weight:700;color:#95436c;margin-bottom:6px;">📌 Lưu ý quy tắc Buff Thời Tiết:</div>
        <ul style="margin:0;padding-left:18px;font-size:12.5px;color:var(--color-moon-mist);line-height:1.7;">
          <li><strong>Bước 1:</strong> Bấm <strong>+ Thêm Đơn Hàng</strong> để mua gói số lần thời tiết trước (chưa cần chọn khách khi tạo gói).</li>
          <li><strong>Bước 2:</strong> Sau khi tạo đơn, hệ thống tự trả <strong>Link theo dõi công khai</strong> ở cột <strong>LINK</strong> — bấm <strong>📋 Copy link</strong> gửi cho khách tự xem & chỉnh, hoặc bấm <strong>👤 Gán khách</strong> + <strong>☁️ Chọn thời tiết</strong> trực tiếp trên bảng rồi bật công tắc chạy.</li>
          <li>Sau khi bật đơn vẫn có thể <strong>Đổi khách</strong> — khách mới sẽ nhận phần thời tiết còn lại. Phần thời tiết đã chạy xong sẽ cố định không đổi được.</li>
        </ul>
      </div>
    `
        : ''
    }

    <div class="glass-panel">
      <div class="panel-title-row" style="flex-wrap:wrap;gap:10px;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="panel-title-text">Quản lý đơn hàng</span>
          <span class="tool-note">(Hiển thị tối đa ${MAX_VISIBLE_ORDERS} đơn gần nhất)</span>
          <button type="button" class="btn-frost btn-reload-orders" id="btnManualReloadOrders" ${state.ordersManualRefreshing || getOrdersManualCooldownLeftSec() > 0 ? 'disabled' : ''} title="Cập nhật dữ liệu đơn mới nhất từ nguồn (chống spam)">
            ${state.ordersManualRefreshing ? '⏳ Đang tải...' : getOrdersManualCooldownLeftSec() > 0 ? `⏳ Chờ ${getOrdersManualCooldownLeftSec()}s...` : '↻ Tải dữ liệu mới'}
          </button>
          ${state.lastOrdersSyncAt ? `<span class="tool-note" style="font-size:11px;">Cập nhật: ${escapeHtml(formatSyncTimeVi(state.lastOrdersSyncAt))}</span>` : ''}
        </div>
        <button type="button" class="btn-violet" id="btnOpenAddOrderModal">
          + Thêm Đơn Hàng
        </button>
      </div>

      <div class="filters-grid">
        <div>
          <input
            type="text"
            id="catOrderSearchInput"
            class="input-box"
            placeholder="🔍 Tìm kiếm theo tên, SUID, mã đơn..."
            value="${escapeHtml(state.orderSearch)}"
          />
        </div>
        <div>
          <select id="catOrderActiveSelect" class="input-box">
            <option value="all" ${state.orderActiveFilter === 'all' ? 'selected' : ''}>Lọc theo trạng thái: Tất cả</option>
            <option value="1" ${state.orderActiveFilter === '1' ? 'selected' : ''}>Đang bật (Active)</option>
            <option value="0" ${state.orderActiveFilter === '0' ? 'selected' : ''}>Đang tắt (Paused)</option>
          </select>
        </div>
        <div>
          <select id="catOrderProgressSelect" class="input-box">
            <option value="all" ${state.orderProgressFilter === 'all' ? 'selected' : ''}>Lọc theo tiến trình: Tất cả</option>
            <option value="running" ${state.orderProgressFilter === 'running' ? 'selected' : ''}>Đang chạy</option>
            <option value="completed" ${state.orderProgressFilter === 'completed' ? 'selected' : ''}>Đã hoàn thành</option>
          </select>
        </div>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>KHÁCH HÀNG</th>
              <th>${catKey === 'weather_buff' ? 'GÓI / THỜI TIẾT' : 'GÓI / VẬT PHẨM'}</th>
              <th>SỐ LƯỢNG</th>
              <th>GIÁ</th>
              ${
                catKey === 'weather_buff'
                  ? ''
                  : `
                    <th>TIẾN ĐỘ</th>
                  `
              }
              <th>TRẠNG THÁI</th>
              <th>BẬT/TẮT</th>
              <th>TẠO LÚC</th>
              ${catKey === 'weather_buff'
                ? '<th>LINK</th>'
                : TRACKABLE_ORDER_CATEGORIES.has(catKey)
                  ? `<th>${state.user?.role === 'admin' ? 'LINK / THAO TÁC' : 'LINK THEO DÕI'}</th>`
                  : state.user?.role === 'admin'
                    ? '<th>THAO TÁC</th>'
                    : ''}
            </tr>
          </thead>
          <tbody id="catOrdersTbody">
            ${renderCatOrdersTbodyHtml(catKey)}
          </tbody>
        </table>
      </div>
      ${renderOrderLimitNoticeHtml()}
    </div>
  `;
}

function revealOrderLimitNotice() {
  state.hasScrolledOrderList = true;
  const el = typeof document !== 'undefined' ? document.getElementById('orderLimitNotice') : null;
  if (el?.classList?.toggle) el.classList.toggle('is-visible', true);
}

function bindMoreOrders(container) {
  const table = container?.querySelector?.('#catOrdersTbody, #histOrdersTbody')?.closest?.('.table-wrap');
  if (!table) return;
  if (table.nextElementSibling?.classList?.contains('list-more')) table.nextElementSibling.remove();
  const notice = container?.querySelector?.('#orderLimitNotice');
  if (!notice) return;
  if (state.hasScrolledOrderList || (typeof window !== 'undefined' && Number(window.scrollY || 0) > 16)) {
    revealOrderLimitNotice();
  }
  if (!table.dataset.boundScrollNotice && typeof table.addEventListener === 'function') {
    table.dataset.boundScrollNotice = '1';
    table.addEventListener('scroll', () => {
      if (table.scrollTop > 8) revealOrderLimitNotice();
    }, { passive: true });
  }
}

function getFilteredCatOrders(catKey) {
  const catOrders = state.orders.filter((o) =>
    catKey === 'fruit_coin'
      ? o.category === 'fruit_coin' || o.category === 'fruit_by_fruit'
      : o.category === catKey
  );
  const q = state.orderSearch.trim().toLowerCase();
  return catOrders.filter((o) => {
    if (state.orderActiveFilter === '1' && !o.isActive) return false;
    if (state.orderActiveFilter === '0' && o.isActive) return false;
    if (state.orderProgressFilter === 'running' && ['completed', 'cancelled'].includes(o.status)) return false;
    if (state.orderProgressFilter === 'completed' && o.status !== 'completed') return false;
    if (q) {
      const matchName = String(o.customer?.nickname || '').toLowerCase().includes(q);
      const matchSuid = String(o.customer?.suid || '').toLowerCase().includes(q);
      const matchId = String(o.remoteOrderId || o.id).toLowerCase().includes(q);
      const matchLink = String(o.weather?.trackUrl || '').toLowerCase().includes(q);
      if (!matchName && !matchSuid && !matchId && !matchLink) return false;
    }
    return true;
  }).slice(0, MAX_VISIBLE_ORDERS);
}

function renderCatOrdersTbodyHtml(catKey) {
  const filteredOrders = getFilteredCatOrders(catKey);
  const hasActionCol = catKey === 'weather_buff' || TRACKABLE_ORDER_CATEGORIES.has(catKey) || state.user?.role === 'admin';
  const colSpan = catKey === 'weather_buff' ? 8 : hasActionCol ? 9 : 8;
  if (filteredOrders.length === 0) {
    return `
      <tr>
        <td colspan="${colSpan}" style="text-align:center;padding:32px;color:var(--color-fog-veil);">
          ${state.loadingOrders ? '<span class="loading-inline"><span class="loading-dot"></span>Đang đồng bộ danh sách đơn hàng...</span>' : 'Không có dữ liệu'}
        </td>
      </tr>
    `;
  }
  return filteredOrders.map((o) => renderOrderTableRowHtml(o)).join('');
}

function renderOrderTableRowHtml(o, isHistoryView = false) {
  const isAdmin = state.user?.role === 'admin';
  const pct =
    o.totalCnt > 0
      ? Math.min(100, Math.round((Number(o.completedCnt || 0) / Number(o.totalCnt)) * 100))
      : 0;

  const statusBadge =
    o.status === 'cancelled' ? `<span class="badge-tag red">Đã hủy</span>` : o.status === 'completed'
      ? `<span class="badge-tag green">Hoàn thành</span>`
      : `<span class="badge-tag violet">${escapeHtml(o.status || 'assigned')}</span>`;

  // Admin sees cost & profit tooltip; CTV ONLY sees o.sellPrice!
  const adminNote =
    isAdmin && o.costPrice !== undefined && o.markupAmount > 0
      ? `<div style="font-size:10px;color:#28754e;">Lãi: +${formatVnd(o.markupAmount)}</div>`
      : '';

  const isWeather = o.category === 'weather_buff';
  const canEditWeather = isWeather && o.remoteOrderId && !['completed', 'cancelled'].includes(o.status) && !o.requiresReview && !o.cancelRequested;
  const wbSlots = isWeather ? (o.weather?.slots || []) : [];
  const wbHasCust = isWeather ? wbSlots.some(s => s.customer_id || s.customer) || Boolean(o.customer?.customerId) : true;
  const wbLines = isWeather ? (o.weather?.weathers || []) : [];
  const wbTotalQty = wbLines.reduce((s, w) => s + Number(w.quantity || 0), 0);
  const wbPkgQty = Number(o.weather?.packageQuantity || o.totalCnt || 0);
  const wbReadyToRun = !isWeather || (wbHasCust && wbTotalQty > 0 && (wbPkgQty <= 0 || wbTotalQty <= wbPkgQty));

  const customerCellHtml = isWeather
    ? `
      <div style="display:flex;flex-direction:column;gap:4px;">
        ${
          wbHasCust
            ? `<div style="font-weight:600;color:var(--color-pure-white);">${escapeHtml(o.customer?.nickname || '—')}</div>
               <div style="font-size:11px;color:var(--color-fog-veil);">#${escapeHtml(o.remoteOrderId || o.id)} · SUID: ${escapeHtml(o.customer?.suid || '—')}</div>`
            : `<div><span class="badge-tag amber">⚠️ Chưa gán khách</span></div>
               <div style="font-size:11px;color:var(--color-fog-veil);">Đơn #${escapeHtml(o.remoteOrderId || o.id)}</div>`
        }
        ${
          canEditWeather
            ? `<div><button type="button" class="${wbHasCust ? 'btn-frost' : 'btn-violet'}" style="padding:3px 9px;font-size:11px;" data-weather-slot-order="${escapeHtml(o.remoteOrderId)}">${wbHasCust ? '✏️ Đổi khách' : '👤 Gán khách'}</button></div>`
            : ''
        }
      </div>
    `
    : `
      <div style="font-weight:600;color:var(--color-pure-white);">${escapeHtml(o.customer?.nickname || '—')}</div>
      <div style="font-size:11px;color:var(--color-fog-veil);">
        #${escapeHtml(o.remoteOrderId || o.id)} · SUID: ${escapeHtml(o.customer?.suid || '—')}
      </div>
    `;

  const packageCellHtml = isWeather
    ? `
      <div style="display:flex;flex-direction:column;gap:5px;">
        ${
          wbLines.length > 0
            ? `<div style="display:flex;flex-wrap:wrap;gap:4px;">
                ${wbLines
                  .map(
                    (w) => `
                  <span class="badge-tag" style="display:inline-flex;align-items:center;gap:4px;font-size:11px;">
                    ${w.icon ? `<img src="${escapeHtml(w.icon)}" alt="" style="width:14px;height:14px;object-fit:contain;" />` : '☁️'}
                    ${escapeHtml(w.name)}: <strong>${formatNum(w.completed_cnt || 0)}/${formatNum(w.quantity || 0)}</strong>
                  </span>
                `
                  )
                  .join('')}
              </div>`
            : `<div><span class="badge-tag amber">⚠️ Chưa chọn thời tiết</span> <span style="font-size:11px;color:var(--color-fog-veil);">(Gói ${formatNum(wbPkgQty)} lần)</span></div>`
        }
        ${
          canEditWeather
            ? `<div><button type="button" class="${wbLines.length > 0 ? 'btn-frost' : 'btn-violet'}" style="padding:3px 9px;font-size:11px;" data-weather-config-order="${escapeHtml(o.remoteOrderId)}">${wbLines.length > 0 ? '✏️ Sửa thời tiết' : '☁️ Chọn thời tiết'}</button></div>`
            : ''
        }
      </div>
    `
    : `<span class="badge-tag">${escapeHtml(o.summary)}</span>`;

  const wbTrackUrl = isWeather ? String(o.weather?.trackUrl || '') : '';
  const isTrackableOrder = !isWeather && TRACKABLE_ORDER_CATEGORIES.has(o.category);
  const orderTrackUrl = isTrackableOrder && o.remoteOrderId && o.status !== 'cancelled'
    ? String(o.customerTrackUrl || '')
    : '';
  const orderTrackBtnsHtml = orderTrackUrl
    ? `<div class="order-track-btn-group">
        <button type="button" class="btn-violet table-act-btn order-track-copy-btn" data-copy-order-track="${escapeHtml(orderTrackUrl)}" title="Tạo & sao chép link theo dõi gửi khách">🔗 Tạo / Copy link</button>
        <a href="${escapeHtml(orderTrackUrl)}" target="_blank" rel="noopener noreferrer" class="btn-frost table-act-btn order-track-open-btn" title="Mở trang theo dõi tiến độ đơn">↗ Mở</a>
      </div>`
    : '';
  const showLastCell = isWeather || isHistoryView || isAdmin || isTrackableOrder;
  const lastCellHtml = isWeather
    ? `
      <td>
        <div style="display:flex;flex-direction:column;gap:5px;min-width:128px;">
          ${
            o.remoteOrderId && o.status !== 'cancelled'
              ? `
                <div style="display:flex;align-items:center;gap:5px;">
                  <button type="button" class="btn-violet" style="padding:5px 10px;font-size:11px;white-space:nowrap;" data-copy-weather-link="${escapeHtml(o.remoteOrderId)}" data-track-url="${escapeHtml(wbTrackUrl)}">
                    📋 Copy link
                  </button>
                  ${
                    wbTrackUrl
                      ? `<a href="${escapeHtml(wbTrackUrl)}" target="_blank" rel="noopener noreferrer" class="btn-frost" style="padding:5px 8px;font-size:11px;text-decoration:none;" title="Mở link theo dõi">↗</a>`
                      : ''
                  }
                </div>
                ${
                  wbTrackUrl
                    ? `<div style="font-size:10px;color:var(--color-fog-veil);max-width:165px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(wbTrackUrl)}">${escapeHtml(wbTrackUrl.replace(/^https?:\/\//, ''))}</div>`
                    : ''
                }
              `
              : '—'
          }
          ${
            isAdmin && o.remoteOrderId && o.status !== 'cancelled'
              ? `<div><button type="button" class="btn-frost" style="padding:3px 8px;font-size:10px;color:#ab334a;" data-delete-order="${escapeHtml(o.remoteOrderId)}" data-order-cat="weather_buff">Hủy tại nguồn</button></div>`
              : !isAdmin && o.weatherDeleteAt
              ? `<div><button type="button" class="btn-frost" disabled data-delete-order="${escapeHtml(o.remoteOrderId)}" data-order-cat="weather_buff" data-unlock-at="${Number(o.weatherDeleteAt)}">Xóa đơn</button></div>`
              : ''
          }
        </div>
      </td>
    `
    : showLastCell
    ? `
      <td>
        <div class="${orderTrackBtnsHtml && isAdmin ? 'order-action-stack' : 'order-row-actions'}">
          ${orderTrackBtnsHtml}
          ${
            isAdmin && o.remoteOrderId && o.status !== 'cancelled'
              ? `<div><button type="button" class="btn-frost table-act-btn" style="color:#ab334a;" data-delete-order="${escapeHtml(o.remoteOrderId)}" data-order-cat="${escapeHtml(o.category)}">Hủy tại nguồn</button></div>`
              : ''
          }
          ${!orderTrackBtnsHtml && !(isAdmin && o.remoteOrderId && o.status !== 'cancelled') ? '—' : ''}
        </div>
      </td>
    `
    : '';

  return `
    <tr>
      <td>${customerCellHtml}</td>
      <td>${packageCellHtml}</td>
      <td><strong>${formatNum(o.totalCnt || 0)}</strong></td>
      <td>
        <div style="font-weight:600;color:#895d0a;">${formatVnd(o.sellPrice)}</div>
        ${adminNote}
      </td>
      ${
        isWeather && !isHistoryView
          ? ''
          : `
            <td>
              <div style="font-size:12px;font-weight:600;">${pct}%</div>
            </td>
          `
      }
      <td>${statusBadge}</td>
      <td>
        ${
          o.remoteOrderId && !['completed', 'cancelled'].includes(o.status) && !o.requiresReview && !o.cancelRequested
            ? `<button type="button" class="switch-btn ${o.isActive ? 'is-on' : ''}" role="switch" aria-checked="${Boolean(o.isActive)}" data-toggle-order="${escapeHtml(o.remoteOrderId)}" data-order-cat="${escapeHtml(o.category)}" title="${!wbReadyToRun && !o.isActive ? 'Cần gán khách và chọn thời tiết trước khi bật' : 'Bật/Tắt đơn'}"></button>`
            : '—'
        }
      </td>
      <td style="font-size:12px;color:var(--color-fog-veil);white-space:nowrap;">
        ${formatDateVi(o.createdAt)}
      </td>
      ${lastCellHtml}
    </tr>
  `;
}

let catFilterTimer = null;
function bindOrderCategoryPageEvents(catKey) {
  document.getElementById('btnRefreshCatPage')?.addEventListener('click', async () => {
    if (state.ordersManualRefreshing) return;
    const left = getOrdersManualCooldownLeftSec();
    if (left > 0) {
      showToast(`Vui lòng đợi ${left} giây trước khi làm mới dữ liệu.`);
      syncManualReloadButtonUI();
      return;
    }
    state.ordersManualRefreshing = true;
    syncManualReloadButtonUI();
    showToast('Đang đồng bộ dữ liệu mới nhất...');
    try {
      const scope = catalogSummaryScope();
      const [, ordRes] = await Promise.all([
        loadCatalog(true, scope, 6500),
        loadOrders(true, 8500, { manual: true, returnMeta: true, throwOnError: true }),
      ]);
      const cdSec = Number(ordRes?.cooldownSec) || (state.user?.role === 'admin' ? 5 : 15);
      startOrdersManualCooldown(cdSec);
    } catch (err) {
      if (err?.status === 429 || err?.code === 'REFRESH_COOLDOWN') {
        startOrdersManualCooldown(Number(err?.retryAfterSec) || (state.user?.role === 'admin' ? 5 : 15));
        showToast(err.message || 'Vui lòng đợi ít giây trước khi làm mới dữ liệu.');
      } else {
        startOrdersManualCooldown(5);
        showToast(err?.message || 'Chưa đồng bộ được dữ liệu mới nhất.');
      }
    } finally {
      state.ordersManualRefreshing = false;
      renderCurrentView();
      syncManualReloadButtonUI();
    }
  });

  document.getElementById('btnManualReloadOrders')?.addEventListener('click', () => {
    handleManualOrdersReload(catKey);
  });

  document.getElementById('btnOpenAddOrderModal')?.addEventListener('click', () => {
    openCreateOrderModal(catKey);
  });

  document.getElementById('btnViewFruitWarehouse')?.addEventListener('click', openFruitWarehouseModal);
  document.getElementById('btnViewCoinWarehouse')?.addEventListener('click', openCoinWarehouseModal);
  document.getElementById('btnViewCategoryPrices')?.addEventListener('click', () => {
    openCategoryPriceListModal(catKey);
  });

  const updateTbodyOnly = () => refreshOrderFilter(catKey, 'catOrderSearchInput');

  const searchIn = document.getElementById('catOrderSearchInput');
  searchIn?.addEventListener('input', (e) => {
    state.orderSearch = e.target.value;
    if (catFilterTimer && typeof clearTimeout === 'function') clearTimeout(catFilterTimer);
    catFilterTimer = setTimeout(updateTbodyOnly, 250);
  });

  document.getElementById('catOrderActiveSelect')?.addEventListener('change', (e) => {
    state.orderActiveFilter = e.target.value;
    updateTbodyOnly();
  });

  document.getElementById('catOrderProgressSelect')?.addEventListener('change', (e) => {
    state.orderProgressFilter = e.target.value;
    updateTbodyOnly();
  });

  bindOrderRowActionButtons();
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

function bindOrderRowActionButtons() {
  document.querySelectorAll('[data-toggle-order]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const remId = btn.dataset.toggleOrder;
      const cat = btn.dataset.orderCat;
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/orders/${cat}/${remId}/toggle-active`, 'PUT');
        showToast(res.message || 'Đã cập nhật trạng thái đơn hàng');
        await loadOrders(true, 6500, { keepDepth: true });
        renderCurrentView();
      } catch (err) {
        showToast(`Lỗi: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  document.querySelectorAll('[data-weather-slot-order]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const remId = btn.dataset.weatherSlotOrder;
      const ord = state.orders.find((o) => o.category === 'weather_buff' && String(o.remoteOrderId) === String(remId));
      if (ord) openWeatherSlotModal(ord);
    });
  });

  document.querySelectorAll('[data-weather-config-order]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const remId = btn.dataset.weatherConfigOrder;
      const ord = state.orders.find((o) => o.category === 'weather_buff' && String(o.remoteOrderId) === String(remId));
      if (ord) openWeatherConfigModal(ord);
    });
  });

  document.querySelectorAll('[data-copy-weather-link]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const remId = btn.dataset.copyWeatherLink;
      let url = String(btn.dataset.trackUrl || '').trim();
      const origLabel = btn.textContent;
      btn.disabled = true;
      try {
        if (!url) {
          btn.textContent = '⏳ Đang lấy link...';
          const res = await apiFetch(`/api/orders/weather_buff/${encodeURIComponent(remId)}/share-link`, 'POST');
          url = String(res?.url || '').trim();
          if (!url) throw new Error('Không lấy được link theo dõi.');
          btn.dataset.trackUrl = url;
          const ord = state.orders.find((o) => o.category === 'weather_buff' && String(o.remoteOrderId) === String(remId));
          if (ord) {
            ord.weather = { ...(ord.weather || {}), trackUrl: url };
          }
        }
        const copied = await copyTextToClipboard(url);
        if (copied) {
          showToast('Đã copy link theo dõi thời tiết!');
          btn.textContent = '✓ Đã copy';
          setTimeout(() => { btn.textContent = origLabel; btn.disabled = false; }, 1600);
        } else {
          window.prompt('Copy link theo dõi thời tiết:', url);
          btn.textContent = origLabel;
          btn.disabled = false;
        }
      } catch (err) {
        showToast(err.message || 'Không copy được link.');
        btn.textContent = origLabel;
        btn.disabled = false;
      }
    });
  });

  document.querySelectorAll('[data-copy-order-track]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rawUrl = String(btn.dataset.copyOrderTrack || '').trim();
      if (!rawUrl || btn.disabled) return;
      const baseOrigin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost';
      const fullUrl = rawUrl.startsWith('http') ? rawUrl : new URL(rawUrl, baseOrigin).href;
      const origText = btn.textContent;
      btn.disabled = true;
      try {
        const copied = await copyTextToClipboard(fullUrl);
        if (copied) {
          showToast('Đã sao chép link theo dõi đơn gửi khách!');
          btn.textContent = '✓ Đã copy';
          setTimeout(() => {
            if (btn.isConnected) {
              btn.textContent = origText;
              btn.disabled = false;
            }
          }, 1600);
        } else {
          window.prompt('Sao chép link theo dõi đơn:', fullUrl);
          btn.textContent = origText;
          btn.disabled = false;
        }
      } catch {
        window.prompt('Sao chép link theo dõi đơn:', fullUrl);
        btn.textContent = origText;
        btn.disabled = false;
      }
    });
  });

  document.querySelectorAll('[data-delete-order]').forEach((btn) => {
    if (btn.dataset.unlockAt) {
      const tick = () => {
        if (!btn.isConnected) return;
        const remaining = Number(btn.dataset.unlockAt) - Date.now();
        btn.disabled = remaining > 0;
        btn.textContent = remaining > 0 ? `Xóa sau ${Math.ceil(remaining / 1000)} giây` : 'Xóa đơn';
        if (remaining > 0) setTimeout(tick, Math.min(1000, remaining));
      };
      tick();
    }
    btn.addEventListener('click', async () => {
      const remId = btn.dataset.deleteOrder;
      const cat = btn.dataset.orderCat;
      const ord = state.orders.find((o) => o.category === cat && String(o.remoteOrderId) === String(remId));
      let confirmMsg = `Hủy & xóa đơn #${remId} tại nguồn?`;
      if (state.user?.role === 'ctv') {
        if (!ord?.weatherDeleteAt) return;
        confirmMsg = `Xóa đơn Buff Thời Tiết #${remId} và hoàn ${formatVnd(ord.sellPrice)} vào ví của bạn?`;
      } else if (ord?.placedBy?.role === 'ctv') {
        if (ord.status === 'completed') {
          confirmMsg = `Xóa đơn #${remId} đã hoàn thành khỏi hệ thống? (Đơn đã giao đủ nên không hoàn tiền ví CTV.)`;
        } else if (Number(ord.completedCnt || 0) > 0 && Number(ord.totalCnt || 0) > 0) {
          confirmMsg = `Hủy & xóa đơn #${remId} tại nguồn (đã chạy ${ord.completedCnt}/${ord.totalCnt})? Hệ thống sẽ xóa đơn và tự động hoàn phần chưa chạy vào ví CTV "${ord.placedBy.name}".`;
        } else {
          confirmMsg = `Hủy & xóa đơn #${remId} tại nguồn? Sau khi nguồn xóa thành công, đơn sẽ mất khỏi bảng và tự động hoàn lại ${formatVnd(ord.sellPrice)} vào ví CTV "${ord.placedBy.name}".`;
        }
      }
      if (!confirm(confirmMsg)) return;
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/orders/${cat}/${remId}`, 'DELETE', {
          deletion_note: 'Xóa đơn từ ebongiu',
        });
        showToast(res.message || 'Đã hủy & xóa đơn hàng');
        if (res.userBalance != null && state.user?.role === 'ctv') {
          state.user.balance = res.userBalance;
          updateShellAuthUI();
        }
        state.orders = state.orders.filter(o => o !== ord);
        await Promise.all([loadOrders(true), loadAdminOverview()]);
        renderCurrentView();
      } catch (err) {
        showToast(`Không thể xóa: ${err.message}`);
        btn.disabled = false;
        if (await loadOrders(true)) renderCurrentView();
      }
    });
  });
}

function renderSyncLoadingHtml(message = 'Đang cập nhật bảng giá từ ebongiu...', sub = 'Đang đồng bộ trạng thái hoạt động và giá gốc mới nhất từ hệ thống để đảm bảo chính xác tuyệt đối.') {
  return `
    <div class="sync-loading-screen">
      <div class="sync-spinner-ring" aria-hidden="true"></div>
      <div class="sync-loading-title">${escapeHtml(message)}</div>
      <div class="sync-loading-sub">${escapeHtml(sub)}</div>
    </div>
  `;
}

// ============================================================================
// 2. MODAL: + THÊM ĐƠN HÀNG (CREATE ORDER DIALOG — LIVE SYNC BEFORE ORDER!)
// ============================================================================
let createOrderModalSeq = 0;
async function openCreateOrderModal(catKey, presetOptions = null) {
  // Check CTV wallet balance first!
  if (state.user.role !== 'admin' && Number(state.user.balance || 0) <= 0) {
    showToast('Số dư ví CTV của bạn là 0đ. Vui lòng nạp tiền vào ví trước khi tạo đơn!');
    return;
  }

  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  const mySeq = ++createOrderModalSeq;
  box.className = 'modal-box';
  title.textContent = `+ Thêm mới: ${VIEW_TITLES[catKey] || 'Đơn hàng'}`;
  body.innerHTML = renderSyncLoadingHtml('Đang cập nhật bảng giá từ ebongiu...');
  overlay.style.display = 'flex';

  // ALWAYS sync the exact target category live before opening modal (for Trái cây, sync fruit_all so both coin & fruit status and items are ready immediately!)
  const targetScope = catKey === 'fruit_coin' ? 'fruit_all' : catKey;
  await loadCatalog(true, targetScope, 6500, presetOptions?.fruit_item_id ? { selected: String(presetOptions.fruit_item_id) } : {});
  if (mySeq !== createOrderModalSeq || overlay.style.display === 'none' || !state.user) return;

  const r = state.catalogData;
  if (!r || state.catalogWarning) {
    body.innerHTML = `
      <div class="sync-loading-screen" style="padding:28px 16px;">
        <div style="font-size:28px;">⚠️</div>
        <div class="sync-loading-title" style="color:#ab334a;">Không thể cập nhật bảng giá mới nhất từ ebongiu</div>
        <div class="sync-loading-sub">${escapeHtml(state.catalogWarning || 'Hệ thống nguồn tạm thời không phản hồi. Để tránh sai giá, vui lòng thử cập nhật lại trước khi đặt đơn.')}</div>
        <button type="button" class="btn-violet" id="btnRetryModalCatalogSync">↻ Thử cập nhật lại</button>
      </div>
    `;
    body.querySelector('#btnRetryModalCatalogSync')?.addEventListener('click', () => openCreateOrderModal(catKey, presetOptions));
    return;
  }

  const cat = r.catalog || {};
  const isFruitFlow = catKey === 'fruit_coin' || presetOptions?.category === 'fruit_by_fruit' || presetOptions?.category === 'fruit_coin';
  let resolvedFruitMode = presetOptions?.fruitOrderType || null;
  if (isFruitFlow && !resolvedFruitMode) {
    const coinReady = Boolean(r.systemStatus?.fruit_coin) && (cat.fruit_coin || []).length > 0;
    const fruitReady = Boolean(r.systemStatus?.fruit_by_fruit) && (cat.fruit_by_fruit || []).length > 0;
    if (coinReady && !fruitReady) resolvedFruitMode = 'by_coin';
    else if (fruitReady && !coinReady) resolvedFruitMode = 'by_fruit';
    else if (coinReady && fruitReady) resolvedFruitMode = 'by_coin';
    else resolvedFruitMode = Boolean(r.systemStatus?.fruit_by_fruit) ? 'by_fruit' : Boolean(r.systemStatus?.fruit_coin) ? 'by_coin' : 'by_fruit';
  }

  state.modalOrder.category = presetOptions?.category || (isFruitFlow ? (resolvedFruitMode === 'by_fruit' ? 'fruit_by_fruit' : 'fruit_coin') : catKey);
  state.modalOrder.requestKey = null;
  state.modalOrder.requestSignature = null;
  state.modalOrder.quotedPrice = 0;
  state.modalOrder.fruitOrderType = resolvedFruitMode || 'by_fruit';
  state.modalOrder.fruitSearch = '';
  if (presetOptions?.fruit_item_id) {
    state.modalOrder.fruit_item_id = Number(presetOptions.fruit_item_id);
  } else if (cat.fruit_by_fruit?.length && !cat.fruit_by_fruit.some(f => Number(f.id) === Number(state.modalOrder.fruit_item_id))) {
    state.modalOrder.fruit_item_id = Number(cat.fruit_by_fruit[0].id);
  }

  if (Array.isArray(r.coinTiers) && r.coinTiers.length && !r.coinTiers.some(t => Number(t.min_coin) === Number(state.modalOrder.min_coin_filter))) {
    const defTier = r.coinTiers.find(t => t.is_default) || r.coinTiers[0];
    if (defTier?.min_coin) state.modalOrder.min_coin_filter = Number(defTier.min_coin);
  }
  if (cat.fruit_coin?.length && !cat.fruit_coin.some(p => Number(p.id) === Number(state.modalOrder.coin_price_package_id))) {
    state.modalOrder.coin_price_package_id = cat.fruit_coin[0].id;
  } else if (!cat.fruit_coin?.length) {
    state.modalOrder.coin_price_package_id = null;
  }
  if (Object.hasOwn(STANDARD_PACKAGE_UNITS, catKey)) {
    const stdPkgs = cat[catKey] || [];
    const firstSaleEntry = (() => {
      for (const p of stdPkgs) {
        const list = Array.isArray(p.sales) && p.sales.length ? p.sales : (p.is_on_sale && p.sale ? [p.sale] : []);
        const active = list.find(s => s && Number(s.slots_remaining ?? 1) > 0);
        if (active) return { pkg: p, sale: active };
      }
      return null;
    })();
    if (firstSaleEntry) {
      state.modalOrder.price_package_id = Number(firstSaleEntry.pkg.id);
      state.modalOrder.price_mode = 'sale';
      state.modalOrder.package_sale_id = firstSaleEntry.sale.id != null ? Number(firstSaleEntry.sale.id) : null;
    } else {
      state.modalOrder.price_package_id = stdPkgs[0]?.id ?? null;
      state.modalOrder.price_mode = 'base';
      state.modalOrder.package_sale_id = null;
    }
  } else if (catKey === 'mail_gift' && cat.mail_gift?.length) {
    state.modalOrder.gift_id = cat.mail_gift[0].id;
    state.modalOrder.gift_plant_id = cat.mail_gift[0].packages?.[0]?.id || null;
  } else if (catKey === 'farm_gift' && cat.farm_gift?.length) {
    state.modalOrder.gift_id = cat.farm_gift[0].id;
    state.modalOrder.gift_plant_id = cat.farm_gift[0].packages?.[0]?.id || null;
  }

  renderCreateOrderModalBody();
  if (state.modalOrder.category === 'fruit_by_fruit') triggerModalFruitPreview();
}

function renderCreateOrderModalBody() {
  const body = document.getElementById('appModalBody');
  const r = state.catalogData;
  if (!body || !r) return;

  const catKey = state.modalOrder.category;
  const isWorking = !!(r.systemStatus?.[catKey]);
  const cust = state.modalOrder.customer;

  // Build Category Specific Form Controls
  let categoryFormHtml = '';
  const catalog = r.catalog || {};
  let hasOrderableItem = false;
  let fruitMissingMutations = false;

  if (catKey === 'fruit_coin' || catKey === 'fruit_by_fruit') {
    const isByCoin = state.modalOrder.fruitOrderType === 'by_coin';
    const coinSysOn = Boolean(r.systemStatus?.fruit_coin);
    const fruitSysOn = Boolean(r.systemStatus?.fruit_by_fruit);
    const coinPkgs = catalog.fruit_coin || [];
    const tiers = r.coinTiers || [];
    const fruits = catalog.fruit_by_fruit || [];
    const curFruit = fruits.find((f) => Number(f.id) === Number(state.modalOrder.fruit_item_id)) || fruits[0];
    if (!isByCoin && curFruit && Number(state.modalOrder.fruit_item_id) !== Number(curFruit.id)) {
      state.modalOrder.fruit_item_id = Number(curFruit.id);
    }
    const availMuts = curFruit?.mutation_prices || [];
    fruitMissingMutations = !isByCoin && state.modalOrder.fruit_variant_mode === 'specify' && state.modalOrder.fruit_mutation_list.length === 0;
    hasOrderableItem = isByCoin
      ? coinPkgs.length > 0 && Boolean(state.modalOrder.coin_price_package_id)
      : fruits.length > 0 && Boolean(curFruit);

    categoryFormHtml = `
      <div>
        <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Hình thức đặt đơn Trái cây:</label>
        <div class="order-mode-options">
          <button type="button" class="btn-frost order-mode-tab ${isByCoin ? 'is-active' : ''} ${!coinSysOn ? 'is-off' : ''}" id="modalTabByCoin" style="flex:1;">
            <span>🪙 Gửi Xu Nông Trại</span>
            <span class="badge-tag ${coinSysOn ? 'green' : 'red'}">${coinSysOn ? 'Hoạt động' : 'Tạm ngưng'}</span>
          </button>
          <button type="button" class="btn-frost order-mode-tab ${!isByCoin ? 'is-active' : ''} ${!fruitSysOn ? 'is-off' : ''}" id="modalTabByFruit" style="flex:1;">
            <span>🍎 Gửi Trái Cây</span>
            <span class="badge-tag ${fruitSysOn ? 'green' : 'red'}">${fruitSysOn ? 'Hoạt động' : 'Tạm ngưng'}</span>
          </button>
        </div>
      </div>

      ${
        isByCoin
          ? !coinSysOn || coinPkgs.length === 0
            ? `
          <div style="padding:14px 16px;background:rgba(228,109,76,0.14);border-radius:10px;color:#ab334a;font-size:13px;line-height:1.55;">
            ${
              !coinSysOn
                ? `Hiện chức năng <strong>Gửi xu nông trại</strong> đang <strong>Tạm ngưng</strong> trên hệ thống máy chủ.${fruitSysOn ? ' Bạn có thể chọn tab <strong>🍎 Gửi Trái Cây</strong> ở trên để đặt đơn trái cây.' : ''}`
                : `Hiện chưa có gói <strong>Xu nông trại</strong> nào đang mở bán trên hệ thống máy chủ.${fruitSysOn ? ' Bạn có thể chọn tab <strong>🍎 Gửi Trái Cây</strong> ở trên.' : ''}`
            }
          </div>
        `
            : `
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Chọn gói số lượng Xu:</label>
          <div class="pkg-picker-list">
            ${coinPkgs
              .map((p) => {
                const isSel = Number(state.modalOrder.coin_price_package_id) === Number(p.id);
                const tObj = p.prices_by_tier?.[state.modalOrder.min_coin_filter] || p;
                return `
                  <button type="button" aria-pressed="${isSel}" class="pkg-picker-card ${isSel ? 'is-selected' : ''}" data-modal-coin-pkg="${p.id}">
                    <span style="display:flex;justify-content:space-between;align-items:center;">
                      <strong style="color:var(--color-pure-white);font-size:14px;">${formatNum(p.coin_quantity || p.quantity)} Xu</strong>
                      ${p.is_on_sale ? `<span class="badge-tag amber">Sale</span>` : ''}
                    </span>
                    <span style="display:flex;align-items:baseline;gap:8px;">
                      <span style="font-weight:700;color:#236f60;font-size:15px;">${formatVnd(tObj.total_price)}</span>
                      ${p.is_on_sale ? `<span style="text-decoration:line-through;font-size:11px;color:var(--color-fog-veil);">${formatVnd(tObj.original_price)}</span>` : ''}
                    </span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Lọc giá trị trái tối thiểu:</label>
          <select id="modalCoinTierSelect" class="input-box">
            ${tiers
              .map(
                (t) => `
              <option value="${t.min_coin}" ${Number(state.modalOrder.min_coin_filter) === Number(t.min_coin) ? 'selected' : ''}>
                Trái từ ${formatNum(t.min_coin)} Xu trở lên ${t.markup_percent > 0 ? `(+${t.markup_percent}%)` : '(Mặc định)'} — Kho còn: ${formatNum(t.quantity)} Xu
              </option>
            `
              )
              .join('')}
          </select>
        </div>
      `
          : `
        <div class="fruit-order-fields">
          <div>
            <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Chọn loại trái cây (${r?.pageInfo?.fruit_by_fruit?.total ?? fruits.length} loại):</label>
            <input type="search" id="modalFruitSearchInput" class="input-box" style="margin-bottom:8px;" placeholder="🔍 Tìm tên trái cây (VD: Nhân sâm)..." value="${escapeHtml(state.modalOrder.fruitSearch || '')}" />
            <select id="modalFruitItemSelect" class="input-box">
              ${fruits.length === 0
                ? '<option value="">Không tìm thấy trái cây phù hợp</option>'
                : fruits
                .map(
                  (f) => `
                <option value="${f.id}" ${Number(f.id) === Number(curFruit?.id) ? 'selected' : ''}>
                  ${escapeHtml(f.name)} — Đơn giá: ${formatVnd(f.unit_price)}/trái (Kho: ${formatNum(f.stock_quantity)})
                </option>
              `
                )
                .join('')}
            </select>
            ${moreButton(r, 'fruit_by_fruit', 'Xem thêm trái cây', 'list-more list-more-inline')}
          </div>
          <div>
            <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Số lượng trái:</label>
            <input type="number" id="modalFruitQtyInput" class="input-box" min="1" max="1500" value="${state.modalOrder.fruit_total_cnt}" />
          </div>
        </div>

        ${
          curFruit && Number(curFruit.stock_quantity || 0) <= 0
            ? `<div style="padding:8px 12px;background:rgba(245,158,11,0.14);border-radius:8px;color:#805612;font-size:12px;">⚠️ Kho tổng của <strong>${escapeHtml(curFruit.name)}</strong> hiện là 0 trái — nguồn có thể không nhận hoặc giao chậm.</div>`
            : ''
        }

        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Chế độ đột biến:</label>
          <div class="order-mode-options">
            <button type="button" class="btn-frost ${state.modalOrder.fruit_variant_mode === 'regular' ? 'is-active' : ''}" id="modalFruitModeReg" style="flex:1;">
              Chỉ trái thường
            </button>
            <button type="button" class="btn-frost ${state.modalOrder.fruit_variant_mode === 'specify' ? 'is-active' : ''}" id="modalFruitModeSpec" style="flex:1;">
              Chọn hệ đột biến (${state.modalOrder.fruit_mutation_list.length})
            </button>
          </div>
        </div>

        ${
          state.modalOrder.fruit_variant_mode === 'specify'
            ? `
          ${fruitMissingMutations ? `<div style="font-size:12px;color:#895d0a;">Hãy chọn ít nhất 1 hệ đột biến bên dưới (hoặc chuyển về <strong>Chỉ trái thường</strong>).</div>` : ''}
          <div class="mutation-grid">
            ${availMuts
              .map((m) => {
                const isSel = state.modalOrder.fruit_mutation_list.includes(Number(m.mutation_key));
                return `
                  <button type="button" class="mutation-tile ${isSel ? 'is-selected' : ''}" data-modal-mut="${m.mutation_key}">
                    <span style="display:inline-flex;align-items:center;gap:6px;">
                      <span style="width:8px;height:8px;border-radius:999px;background:${m.mutation_color};"></span>
                      <span>${escapeHtml(m.mutation_name)}</span>
                    </span>
                    <span style="font-size:11px;color:#895d0a;">${formatVnd(m.unit_price)}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        `
            : ''
        }
      `
      }
    `;
  } else if (Object.hasOwn(STANDARD_PACKAGE_UNITS, catKey)) {
    const pkgs = catalog[catKey] || [];
    hasOrderableItem = pkgs.length > 0;
    const unitTxt = STANDARD_PACKAGE_UNITS[catKey];
    const saleEntries = [];
    for (const p of pkgs) {
      const list = Array.isArray(p.sales) && p.sales.length
        ? p.sales
        : (p.is_on_sale && p.sale ? [p.sale] : []);
      for (const s of list) {
        if (s && Number(s.slots_remaining ?? 1) > 0) {
          saleEntries.push({ pkg: p, sale: s });
        }
      }
    }
    // If previously selected sale expired/ran out of slots, smoothly fall back to base mode on the same package
    if (state.modalOrder.price_mode === 'sale') {
      const stillValid = saleEntries.some(e =>
        Number(e.pkg.id) === Number(state.modalOrder.price_package_id) &&
        (state.modalOrder.package_sale_id == null || Number(e.sale.id) === Number(state.modalOrder.package_sale_id))
      );
      if (!stillValid) {
        state.modalOrder.price_mode = 'base';
        state.modalOrder.package_sale_id = null;
      }
    }
    if (!pkgs.some(p => Number(p.id) === Number(state.modalOrder.price_package_id)) && pkgs.length > 0) {
      state.modalOrder.price_package_id = Number(pkgs[0].id);
      state.modalOrder.price_mode = 'base';
      state.modalOrder.package_sale_id = null;
    }

    const saleSectionHtml = saleEntries.length > 0 ? `
      <div style="margin-bottom:12px;">
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;">
          <span class="badge-tag amber" style="font-weight:700;">🔥 Giá Sale đang mở</span>
          <span style="font-size:11.5px;color:var(--color-fog-veil);">Số lượng slot có hạn</span>
        </div>
        <div class="pkg-picker-list">
          ${saleEntries
            .map(({ pkg: p, sale: s }) => {
              const isSel = state.modalOrder.price_mode === 'sale' &&
                Number(state.modalOrder.price_package_id) === Number(p.id) &&
                (state.modalOrder.package_sale_id == null || Number(state.modalOrder.package_sale_id) === Number(s.id));
              const salePrice = Number(s.sale_price ?? p.total_price);
              const origPrice = Number(s.original_price ?? p.base_price ?? p.original_price ?? p.total_price);
              return `
                <button type="button" aria-pressed="${isSel}" class="pkg-picker-card ${isSel ? 'is-selected' : ''}" style="${isSel ? 'border-color:#d97706;' : 'border-color:rgba(217,119,6,0.35);'}" data-modal-std-pkg="${p.id}" data-modal-std-mode="sale" data-modal-std-sale="${s.id ?? ''}">
                  <span style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                    <strong style="color:var(--color-pure-white);font-size:14px;">${catKey === 'weather_buff' ? '☁️ ' : ''}${formatNum(p.quantity)} ${unitTxt}</strong>
                    <span class="badge-tag amber">Còn ${formatNum(s.slots_remaining ?? 0)} slot</span>
                  </span>
                  <span style="display:flex;align-items:baseline;gap:8px;">
                    <span style="font-weight:700;color:#b45309;font-size:15px;">${formatVnd(salePrice)}</span>
                    ${origPrice > salePrice ? `<span style="text-decoration:line-through;font-size:11px;color:var(--color-fog-veil);">${formatVnd(origPrice)}</span>` : ''}
                  </span>
                </button>
              `;
            })
            .join('')}
        </div>
      </div>
    ` : '';

    categoryFormHtml = `
      <div>
        ${
          pkgs.length === 0
            ? `<div style="padding:14px;background:rgba(228,109,76,0.14);border-radius:8px;color:#ab334a;">Hiện chưa có gói giá đang mở cho danh mục này.</div>`
            : `
          ${saleSectionHtml}
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">${saleEntries.length > 0 ? '🏷️ Giá thường (tất cả gói):' : `Chọn gói số lượng${catKey === 'weather_buff' ? ' (Buff Thời Tiết)' : ''}:`}</label>
          <div class="pkg-picker-list">
            ${pkgs
              .map((p) => {
                const isSel = state.modalOrder.price_mode !== 'sale' && Number(state.modalOrder.price_package_id) === Number(p.id);
                const basePrice = Number(p.base_price ?? (saleEntries.length > 0 ? (p.original_price ?? p.total_price) : p.total_price));
                return `
                  <button type="button" aria-pressed="${isSel}" class="pkg-picker-card ${isSel ? 'is-selected' : ''}" data-modal-std-pkg="${p.id}" data-modal-std-mode="base">
                    <span style="display:flex;justify-content:space-between;align-items:center;">
                      <strong style="color:var(--color-pure-white);font-size:14px;">${catKey === 'weather_buff' ? '☁️ ' : ''}${formatNum(p.quantity)} ${unitTxt}</strong>
                    </span>
                    <span style="display:flex;align-items:baseline;gap:8px;">
                      <span style="font-weight:700;color:#236f60;font-size:15px;">${formatVnd(basePrice)}</span>
                    </span>
                  </button>
                `;
              })
              .join('')}
          </div>
        `
        }
      </div>
      ${
        catKey === 'guestbook'
          ? `
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Nội dung bài viết lưu bút (*):</label>
          <input type="text" id="modalGuestbookMsgInput" class="input-box" maxlength="100" value="${escapeHtml(state.modalOrder.guest_book_message)}" placeholder="Nhập lời nhắn lưu bút..." />
        </div>
      `
          : ''
      }
    `;
  } else if (catKey === 'farm_gift' || catKey === 'mail_gift') {
    const gifts = catalog[catKey] || [];
    hasOrderableItem = gifts.length > 0;
    if (gifts.length === 0) {
      categoryFormHtml = `
        <div style="padding:16px;background:rgba(228,109,76,0.14);border-radius:10px;color:#ab334a;">
          Hiện tại danh mục <strong>${escapeHtml(VIEW_TITLES[catKey])}</strong> không có vật phẩm nào đang mở bán trên máy chủ.
        </div>
      `;
    } else {
      const curGift = gifts.find((g) => Number(g.id) === Number(state.modalOrder.gift_id)) || gifts[0];
      const pkgs = curGift?.packages || [];
      categoryFormHtml = `
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Chọn quà tặng:</label>
          <select id="modalGiftSelect" class="input-box">
            ${gifts
              .map(
                (g) => `<option value="${g.id}" ${Number(g.id) === Number(curGift?.id) ? 'selected' : ''}>${escapeHtml(g.name)}</option>`
              )
              .join('')}
          </select>
        </div>
        <div class="pkg-picker-list">
          ${pkgs
            .map((p) => {
              const isSel = Number(state.modalOrder.gift_plant_id) === Number(p.id);
              return `
                <div class="pkg-picker-card ${isSel ? 'is-selected' : ''}" data-modal-gift-pkg="${p.id}">
                  <strong style="color:var(--color-pure-white);">Số lượng: ${formatNum(p.quantity)}</strong>
                  <span style="font-weight:700;color:#236f60;">${formatVnd(p.total_price)}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }
  } else {
    categoryFormHtml = `
      <div style="padding:16px;background:rgba(228,109,76,0.14);border-radius:10px;color:#ab334a;">
        Danh mục này hiện đang tạm ngưng nhận đơn mới.
      </div>
    `;
  }

  const modalCatLabel = catKey === 'fruit_coin'
    ? 'Gửi xu nông trại'
    : catKey === 'fruit_by_fruit'
    ? 'Gửi trái cây'
    : VIEW_TITLES[catKey] || catKey;
  const hasPendingReview = state.user?.role !== 'admin' && Number(state.user?.pendingReviewCount || 0) > 0;
  const canSubmitOrder = isWorking && hasOrderableItem && !fruitMissingMutations && !hasPendingReview;

  body.innerHTML = `
    ${
      hasPendingReview
        ? `
      <div style="padding:12px 14px;background:rgba(217,119,6,0.14);border:1px solid rgba(217,119,6,0.35);border-radius:10px;color:#895d0a;font-size:13px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
        <div>⏳ Tài khoản hiện có <strong>${Number(state.user.pendingReviewCount)}</strong> đơn chờ Admin đối soát nên tạm chưa đặt được đơn mới. Sau khi Admin xác nhận, hãy bấm kiểm tra lại.</div>
        <button type="button" class="btn-frost" id="btnRecheckReviewStatus" style="padding:5px 10px;font-size:12px;white-space:nowrap;">↻ Kiểm tra lại</button>
      </div>
    `
        : ''
    }
    ${
      !isWorking
        ? `
      <div style="padding:12px 14px;background:rgba(228,109,76,0.18);border-radius:8px;color:#ab334a;font-size:13px;">
        ⚠️ Hệ thống chạy đơn <strong>${escapeHtml(modalCatLabel)}</strong> hiện đang ở trạng thái <strong>Không hoạt động</strong> trên máy chủ.
      </div>
    `
        : ''
    }

    ${
      catKey === 'weather_buff'
        ? `
      <div style="padding:11px 14px;background:rgba(139,92,246,0.14);border-radius:10px;border:1px solid rgba(167,139,250,0.3);color:#723651;font-size:12.5px;line-height:1.55;">
        ☁️ <strong>Quy tắc Buff Thời Tiết:</strong> Chọn gói số lần và bấm <strong>Xác Nhận</strong> để tạo đơn trước (chưa cần chọn khách ngay lúc này). Sau khi tạo xong, bấm <strong>👤 Gán khách</strong> và <strong>☁️ Chọn thời tiết</strong> trên bảng đơn rồi bật chạy!
      </div>
    `
        : `
      <div style="background:rgba(255,255,255,0.02);padding:14px;border-radius:12px;box-shadow:var(--shadow-subtle);display:flex;flex-direction:column;gap:12px;">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <strong style="color:var(--color-pure-white);font-size:13px;">1. Chọn khách hàng Play Together</strong>
          <div class="action-row">
            <button type="button" class="btn-frost ${state.modalOrder.customerTab === 'ingame' ? 'is-active' : ''}" data-mcust-tab="ingame" style="padding:4px 10px;font-size:11px;">
              Tìm theo Tên (Trong Game)
            </button>
            <button type="button" class="btn-frost ${state.modalOrder.customerTab === 'roleid' ? 'is-active' : ''}" data-mcust-tab="roleid" style="padding:4px 10px;font-size:11px;">
              Theo Role ID / SUID
            </button>
            <button type="button" class="btn-frost ${state.modalOrder.customerTab === 'recent' ? 'is-active' : ''}" data-mcust-tab="recent" style="padding:4px 10px;font-size:11px;">
              Khách gần đây
            </button>
            ${state.user.role === 'admin' ? `<button type="button" class="btn-frost ${state.modalOrder.customerTab === 'saved' ? 'is-active' : ''}" data-mcust-tab="saved" style="padding:4px 10px;font-size:11px;">
              Khách đã lưu
            </button>` : ''}
          </div>
        </div>

        ${
          cust
            ? `
          <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;background:rgba(102,58,243,0.18);padding:10px 14px;border-radius:8px;box-shadow:rgba(156,127,249,0.5) 0 0 0 1px inset;">
            <div>
              <div style="font-weight:600;color:var(--color-pure-white);font-size:14px;">✓ ${escapeHtml(cust.nickname)}</div>
              <div style="font-size:11px;color:var(--color-moon-mist);">
                ${cust.roleId ? `ID: <strong>${escapeHtml(cust.roleId)}</strong> · ` : ''}SUID: ${escapeHtml(cust.suid || '—')}${cust.region ? ` · ${escapeHtml(cust.region)}` : ''}
              </div>
            </div>
            <button type="button" class="btn-frost" id="btnModalClearCust" style="padding:4px 10px;font-size:11px;">Đổi khách</button>
          </div>
        `
            : `
          <div style="display:flex;gap:8px;">
            <input
              type="text"
              id="modalCustSearchInput"
              class="input-box"
              placeholder="${
                state.modalOrder.customerTab === 'ingame'
                  ? 'Nhập tên nhân vật (hoặc dán Role ID XXXX-XXXX-XXXX)...'
                  : state.modalOrder.customerTab === 'roleid'
                  ? 'Nhập Role ID (XXXX-XXXX-XXXX) hoặc SUID (15-20 số)...'
                  : state.modalOrder.customerTab === 'recent'
                  ? 'Lọc theo tên, Role ID hoặc SUID khách gần đây...'
                  : 'Nhập tên hoặc SUID khách quen...'
              }"
            />
            <button type="button" class="btn-violet" id="btnModalSearchCust">${state.modalOrder.customerTab === 'recent' ? 'Lọc' : 'Tìm'}</button>
          </div>
          ${
            state.modalOrder.customerTab === 'roleid'
              ? `<div style="font-size:11.5px;color:var(--color-moon-mist);line-height:1.45;">💡 Tra cứu theo <strong>Role ID</strong> hoặc <strong>SUID</strong> không tốn lượt tìm theo tên và luôn hoạt động ổn định cả giờ cao điểm.</div>`
              : ''
          }
          <div id="modalCustSearchStatus" style="font-size:12px;color:var(--color-fog-veil);"></div>
          <div id="modalCustSearchResults" style="display:flex;flex-direction:column;gap:6px;max-height:190px;overflow-y:auto;"></div>
        `
        }
      </div>
    `
    }

    <div style="display:flex;flex-direction:column;gap:12px;">
      ${categoryFormHtml}
      ${catKey === 'fruit_by_fruit' ? '' : moreButton(r, catKey)}
    </div>

    <div style="background:#ffeff5;padding:14px 16px;border-radius:10px;box-shadow:var(--shadow-subtle);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
      <div>
        <div style="font-size:12px;color:var(--color-moon-mist);">Tổng tiền thanh toán:</div>
        <div style="font-size:22px;font-weight:700;color:#895d0a;" id="modalTotalPriceText">0đ</div>
      </div>
      <div class="action-row order-submit-actions">
        <button type="button" class="btn-frost" id="btnModalCancel">Hủy</button>
        <button type="button" class="btn-violet" id="btnModalSaveOrder" ${!canSubmitOrder ? 'disabled' : ''}>
          ${hasPendingReview ? 'Chờ admin đối soát' : catKey === 'weather_buff' ? 'Xác Nhận Tạo Gói →' : 'Lưu & Chạy Đơn Hàng →'}
        </button>
      </div>
    </div>
  `;

  bindMore(body, r, renderCreateOrderModalBody);
  bindCreateOrderModalEvents();
  updateCreateOrderModalPrice();
}

let modalFruitSearchTimer = null;
function bindCreateOrderModalEvents() {
  const body = document.getElementById('appModalBody');
  if (!body) return;

  body.querySelectorAll('[data-mcust-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.modalOrder.customerTab = btn.dataset.mcustTab;
      renderCreateOrderModalBody();
      if (state.modalOrder.customerTab === 'saved' || state.modalOrder.customerTab === 'recent') {
        runModalCustomerSearch();
      }
    });
  });

  body.querySelector('#btnModalClearCust')?.addEventListener('click', () => {
    state.modalOrder.customer = null;
    renderCreateOrderModalBody();
  });

  body.querySelector('#btnModalSearchCust')?.addEventListener('click', runModalCustomerSearch);
  body.querySelector('#modalCustSearchInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runModalCustomerSearch();
    }
  });

  // Fruit Order Type Tabs (by_coin vs by_fruit)
  body.querySelector('#modalTabByCoin')?.addEventListener('click', async () => {
    const lastCoinSync = state.lastScopeSyncAt?.fruit_coin || 0;
    if (Date.now() - lastCoinSync > 30000) await loadCatalog(true, 'fruit_coin', 6500);
    const coinList = state.catalogData?.catalog?.fruit_coin || [];
    if (coinList.length && !coinList.some(p => Number(p.id) === Number(state.modalOrder.coin_price_package_id))) {
      state.modalOrder.coin_price_package_id = coinList[0].id;
    } else if (!coinList.length) {
      state.modalOrder.coin_price_package_id = null;
    }
    state.modalOrder.fruitOrderType = 'by_coin';
    state.modalOrder.category = 'fruit_coin';
    renderCreateOrderModalBody();
  });
  body.querySelector('#modalTabByFruit')?.addEventListener('click', async () => {
    state.modalOrder.fruitOrderType = 'by_fruit';
    state.modalOrder.category = 'fruit_by_fruit';
    state.modalOrder.fruitSearch = '';
    const lastFruitSync = state.lastScopeSyncAt?.fruit_by_fruit || 0;
    const hasFruits = (state.catalogData?.catalog?.fruit_by_fruit || []).length > 0;
    const fruitUrl = String(state.catalogData?.listUrls?.fruit_by_fruit || '');
    const wasFiltered = /[?&](?:q|selected)=/.test(fruitUrl);
    if (!hasFruits || wasFiltered || Date.now() - lastFruitSync > 30000) {
      body.innerHTML = renderSyncLoadingHtml('Đang cập nhật bảng giá Trái cây từ ebongiu...', 'Đang lấy tồn kho & đơn giá trái cây mới nhất.');
      await loadCatalog(true, 'fruit_by_fruit', 6500);
      const overlay = document.getElementById('appModalOverlay');
      if (!overlay || overlay.style.display === 'none') return;
    }
    renderCreateOrderModalBody();
    triggerModalFruitPreview();
  });

  body.querySelector('#modalFruitSearchInput')?.addEventListener('input', (e) => {
    const val = e.target.value;
    state.modalOrder.fruitSearch = val;
    if (modalFruitSearchTimer && typeof clearTimeout === 'function') clearTimeout(modalFruitSearchTimer);
    modalFruitSearchTimer = setTimeout(async () => {
      if (state.modalOrder.category !== 'fruit_by_fruit' || val !== state.modalOrder.fruitSearch) return;
      const active = document.activeElement;
      const hadFocus = active?.id === 'modalFruitSearchInput';
      const pos = hadFocus ? active.selectionStart : null;
      await loadCatalog(false, 'fruit_by_fruit', 6500, val.trim() ? { q: val.trim() } : {});
      const overlay = document.getElementById('appModalOverlay');
      if (!overlay || overlay.style.display === 'none' || state.modalOrder.category !== 'fruit_by_fruit' || val !== state.modalOrder.fruitSearch) return;
      renderCreateOrderModalBody();
      if (state.catalogData?.catalog?.fruit_by_fruit?.length) triggerModalFruitPreview();
      if (hadFocus) {
        const inp = document.getElementById('modalFruitSearchInput');
        if (inp) {
          inp.focus();
          if (pos != null) { try { inp.setSelectionRange(pos, pos); } catch {} }
        }
      }
    }, 250);
  });

  // Coin Package & Tier selection
  body.querySelectorAll('[data-modal-coin-pkg]').forEach((card) => {
    card.addEventListener('click', () => {
      state.modalOrder.coin_price_package_id = Number(card.dataset.modalCoinPkg);
      renderCreateOrderModalBody();
    });
  });
  body.querySelector('#modalCoinTierSelect')?.addEventListener('change', (e) => {
    state.modalOrder.min_coin_filter = Number(e.target.value);
    renderCreateOrderModalBody();
  });

  // By Fruit controls
  body.querySelector('#modalFruitItemSelect')?.addEventListener('change', (e) => {
    state.modalOrder.fruit_item_id = Number(e.target.value);
    state.modalOrder.fruit_mutation_list = [];
    renderCreateOrderModalBody();
    triggerModalFruitPreview();
  });
  body.querySelector('#modalFruitQtyInput')?.addEventListener('input', (e) => {
    const rawQty = Math.floor(Number(e.target.value || 1));
    state.modalOrder.fruit_total_cnt = Math.min(1500, Math.max(1, Number.isFinite(rawQty) ? rawQty : 1));
    triggerModalFruitPreview();
  });
  body.querySelector('#modalFruitModeReg')?.addEventListener('click', () => {
    state.modalOrder.fruit_variant_mode = 'regular';
    state.modalOrder.fruit_mutation_list = [];
    renderCreateOrderModalBody();
    triggerModalFruitPreview();
  });
  body.querySelector('#modalFruitModeSpec')?.addEventListener('click', () => {
    state.modalOrder.fruit_variant_mode = 'specify';
    renderCreateOrderModalBody();
    triggerModalFruitPreview();
  });
  body.querySelectorAll('[data-modal-mut]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = Number(btn.dataset.modalMut);
      const idx = state.modalOrder.fruit_mutation_list.indexOf(k);
      if (idx >= 0) state.modalOrder.fruit_mutation_list.splice(idx, 1);
      else state.modalOrder.fruit_mutation_list.push(k);
      renderCreateOrderModalBody();
      triggerModalFruitPreview();
    });
  });

  // Standard packages (Buff Tim, Buff Sao, Buff Lượt xem, Buff Fan, Weather, Guestbook)
  body.querySelectorAll('[data-modal-std-pkg]').forEach((card) => {
    card.addEventListener('click', () => {
      state.modalOrder.price_package_id = Number(card.dataset.modalStdPkg);
      state.modalOrder.price_mode = card.dataset.modalStdMode === 'sale' ? 'sale' : 'base';
      state.modalOrder.package_sale_id = card.dataset.modalStdMode === 'sale' && card.dataset.modalStdSale
        ? Number(card.dataset.modalStdSale)
        : null;
      renderCreateOrderModalBody();
    });
  });
  body.querySelector('#modalGuestbookMsgInput')?.addEventListener('input', (e) => {
    state.modalOrder.guest_book_message = e.target.value;
  });

  // Gift packages
  body.querySelector('#modalGiftSelect')?.addEventListener('change', (e) => {
    const gid = Number(e.target.value);
    state.modalOrder.gift_id = gid;
    const gList = state.catalogData?.catalog?.[state.modalOrder.category] || [];
    const gObj = gList.find((x) => Number(x.id) === gid);
    state.modalOrder.gift_plant_id = gObj?.packages?.[0]?.id || null;
    renderCreateOrderModalBody();
  });
  body.querySelectorAll('[data-modal-gift-pkg]').forEach((card) => {
    card.addEventListener('click', () => {
      state.modalOrder.gift_plant_id = Number(card.dataset.modalGiftPkg);
      renderCreateOrderModalBody();
    });
  });

  body.querySelector('#btnRecheckReviewStatus')?.addEventListener('click', async (ev) => {
    const b = ev.currentTarget;
    b.disabled = true;
    b.textContent = 'Đang kiểm tra...';
    try {
      const current = await apiFetch('/api/auth/me');
      if (current?.user) {
        state.user = current.user;
        updateShellAuthUI();
        renderCreateOrderModalBody();
        if (!Number(current.user.pendingReviewCount || 0)) {
          showToast('Admin đã đối soát xong — bạn có thể đặt đơn lại ngay!');
        } else {
          showToast('Vẫn còn đơn chờ Admin đối soát.');
        }
      }
    } catch (err) {
      showToast(err.message || 'Không thể kiểm tra lại trạng thái.');
      b.disabled = false;
      b.textContent = '↻ Kiểm tra lại';
    }
  });
  body.querySelector('#btnModalCancel')?.addEventListener('click', () => {
    document.getElementById('appModalOverlay').style.display = 'none';
  });
  body.querySelector('#btnModalSaveOrder')?.addEventListener('click', () => {
    submitModalOrder(false);
  });
}

function estimateFruitOrderPriceLocally(fruitItem, qty, muts) {
  if (!fruitItem) return 0;
  const base = Number(fruitItem.unit_price || 0);
  const cleanQty = Math.max(1, Math.floor(Number(qty || 1)));
  const orderFee = Number(state.catalogData?.fruitOrderFee ?? 0);
  if (!muts || muts.length === 0) return cleanQty * base + orderFee;
  let sumMut = 0;
  for (const mk of muts) {
    const m = (fruitItem.mutation_prices || []).find(x => Number(x.mutation_key) === Number(mk));
    sumMut += Number(m?.unit_price ?? base);
  }
  const combined = Math.max(base, sumMut - (muts.length - 1) * base);
  return cleanQty * combined + orderFee;
}

let modalPreviewTimer = null;
function triggerModalFruitPreview() {
  if (modalPreviewTimer && typeof clearTimeout === 'function') clearTimeout(modalPreviewTimer);
  state.modalOrder.fruit_preview_price = 0;
  state.modalOrder.quotedPrice = 0;
  const priceEl = document.getElementById('modalTotalPriceText');
  if (state.modalOrder.fruit_variant_mode === 'specify' && state.modalOrder.fruit_mutation_list.length === 0) {
    if (priceEl) priceEl.textContent = 'Chọn hệ đột biến...';
    return;
  }
  const muts = state.modalOrder.fruit_variant_mode === 'specify' ? state.modalOrder.fruit_mutation_list : [];
  const signature = JSON.stringify([state.modalOrder.fruit_item_id, state.modalOrder.fruit_total_cnt, state.modalOrder.fruit_variant_mode, state.modalOrder.fruit_mutation_list]);
  const fi = (state.catalogData?.catalog?.fruit_by_fruit || []).find(f => Number(f.id) === Number(state.modalOrder.fruit_item_id));
  if (!fi) {
    if (priceEl) priceEl.textContent = '0đ';
    return;
  }
  const localEst = estimateFruitOrderPriceLocally(fi, state.modalOrder.fruit_total_cnt, muts);
  if (priceEl) priceEl.textContent = localEst > 0 ? `~${formatVnd(localEst)}` : 'Đang tính...';

  modalPreviewTimer = setTimeout(async () => {
    try {
      const r = await apiFetch('/api/catalog/preview-fruit', 'POST', {
        fruit_item_id: state.modalOrder.fruit_item_id,
        total_cnt: state.modalOrder.fruit_total_cnt,
        mutation_list: muts,
      });
      const currentSignature = JSON.stringify([state.modalOrder.fruit_item_id, state.modalOrder.fruit_total_cnt, state.modalOrder.fruit_variant_mode, state.modalOrder.fruit_mutation_list]);
      if (r.success && r.data && signature === currentSignature) {
        state.modalOrder.fruit_preview_price = r.data.total_price;
        state.modalOrder.fruit_preview_admin = r.data._admin || null;
        updateCreateOrderModalPrice();
      }
    } catch {
      if (priceEl) priceEl.textContent = 'Lỗi tính giá';
    }
  }, 150);
}

function updateCreateOrderModalPrice() {
  const priceEl = document.getElementById('modalTotalPriceText');
  if (!priceEl || !state.catalogData) return;

  const cat = state.modalOrder.category;
  const catalog = state.catalogData.catalog || {};
  let price = 0;

  if (cat === 'fruit_coin') {
    const pkg = (catalog.fruit_coin || []).find(
      (p) => Number(p.id) === Number(state.modalOrder.coin_price_package_id)
    );
    const tObj = pkg?.prices_by_tier?.[state.modalOrder.min_coin_filter] || pkg;
    price = tObj?.total_price || 0;
  } else if (cat === 'fruit_by_fruit') {
    price = state.modalOrder.fruit_preview_price || 0;
  } else if (Object.hasOwn(STANDARD_PACKAGE_UNITS, cat)) {
    const pkg = (catalog[cat] || []).find((p) => Number(p.id) === Number(state.modalOrder.price_package_id));
    if (pkg) {
      if (state.modalOrder.price_mode === 'sale') {
        const list = Array.isArray(pkg.sales) && pkg.sales.length ? pkg.sales : (pkg.sale ? [pkg.sale] : []);
        const matched = state.modalOrder.package_sale_id != null
          ? list.find(s => Number(s.id) === Number(state.modalOrder.package_sale_id))
          : list[0];
        price = matched?.sale_price ?? pkg.total_price ?? 0;
      } else {
        price = pkg.base_price ?? pkg.total_price ?? 0;
      }
    }
  } else if (cat === 'farm_gift' || cat === 'mail_gift') {
    const gObj = (catalog[cat] || []).find((g) => Number(g.id) === Number(state.modalOrder.gift_id));
    const pObj = (gObj?.packages || []).find((p) => Number(p.id) === Number(state.modalOrder.gift_plant_id));
    price = pObj?.total_price || 0;
  }

  priceEl.textContent = formatVnd(price);
  state.modalOrder.quotedPrice = Number(price);
}

function formatLookupCountdownVi(seconds) {
  const sec = Math.max(0, Math.ceil(Number(seconds) || 0));
  if (sec <= 0) return 'sẵn sàng ngay bây giờ';
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMin = mins % 60;
    return remMin > 0 ? `${hrs} giờ ${remMin} phút` : `${hrs} giờ`;
  }
  if (mins > 0) return rem > 0 ? `${mins} phút ${rem} giây` : `${mins} phút`;
  return `${rem} giây`;
}

function isLookupQuotaError(err) {
  return Boolean(
    err && (
      err.status === 429 ||
      err.code === 'UPSTREAM_LOOKUP_QUOTA' ||
      err.code === 'UPSTREAM_SEARCH_QUOTA' ||
      err.code === 'UPSTREAM_LOOKUP_RESERVED' ||
      err.code === 'CTV_LOOKUP_QUOTA'
    )
  );
}

function renderCustomerSearchErrorBanner(statusEl, err, onSwitchTab) {
  if (!statusEl) return;
  if (isLookupQuotaError(err)) {
    const retrySec = Math.max(0, Math.ceil(Number(err?.retryAfterSec) || 0));
    const endAt = retrySec > 0 ? Date.now() + retrySec * 1000 : 0;
    statusEl.innerHTML = `
      <div class="lookup-quota-alert">
        <div class="lookup-quota-alert-head">
          <strong>⏱️ Tạm hết lượt tìm theo tên trong giờ</strong>
          ${retrySec > 0 ? `<span class="badge-tag amber" data-lq-countdown>Mở lại sau ${escapeHtml(formatLookupCountdownVi(retrySec))}</span>` : ''}
        </div>
        <div class="lookup-quota-alert-msg">${escapeHtml(err?.message || 'Hạn mức tìm tên theo giờ đã tạm hết. Bạn vẫn có thể đặt đơn ngay bằng Role ID / SUID hoặc chọn Khách gần đây (không giới hạn).')}</div>
        <div class="lookup-quota-actions">
          <button type="button" class="btn-violet" data-quota-switch="roleid" style="padding:5px 11px;font-size:11.5px;">🆔 Chuyển sang nhập Role ID / SUID ngay</button>
          <button type="button" class="btn-frost" data-quota-switch="recent" style="padding:5px 11px;font-size:11.5px;">🕒 Chọn Khách gần đây</button>
        </div>
      </div>
    `;
    statusEl.querySelectorAll('[data-quota-switch]').forEach((b) => {
      b.addEventListener('click', () => onSwitchTab(b.dataset.quotaSwitch));
    });
    const cdEl = statusEl.querySelector('[data-lq-countdown]');
    if (cdEl && endAt > Date.now() && typeof setInterval === 'function') {
      const timer = setInterval(() => {
        if (!cdEl.isConnected) {
          clearInterval(timer);
          return;
        }
        const rem = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
        if (rem <= 0) {
          cdEl.textContent = 'Đã mở lại — bấm Tìm lại';
          cdEl.className = 'badge-tag green';
          clearInterval(timer);
        } else {
          cdEl.textContent = `Mở lại sau ${formatLookupCountdownVi(rem)}`;
        }
      }, 1000);
    }
    return;
  }
  statusEl.textContent = `Lỗi: ${err?.message || 'Không thể tìm kiếm khách hàng.'}`;
}

async function runModalCustomerSearch() {
  const input = document.getElementById('modalCustSearchInput');
  const statusEl = document.getElementById('modalCustSearchStatus');
  const resultsEl = document.getElementById('modalCustSearchResults');
  if (!statusEl || !resultsEl) return;

  const q = String(input?.value || '').trim();
  const mode = state.modalOrder.customerTab;

  if (mode === 'ingame') {
    if (!q) {
      showToast('Vui lòng nhập tên nhân vật cần tìm.');
      return;
    }
    statusEl.textContent = '⏳ Đang kết nối máy chủ Play Together tìm nhân vật...';
    resultsEl.innerHTML = '';
    try {
      const r = await apiFetch('/api/customer/search-ingame?paged=1', 'POST', { nickname: q });
      if (r.autoResolvedCustomer) {
        state.modalOrder.customer = r.autoResolvedCustomer;
        showToast('✓ Đã tự nhận diện Role ID / SUID — không tốn lượt tìm theo tên!');
        renderCreateOrderModalBody();
        return;
      }
      const draw = () => {
        const list = r.profiles || [];
        const total = Number(r.pageInfo?.profiles?.total);
        const fallbackHint = r.fallbackSource === 'exact_record'
          ? ' (khớp chính xác từ hồ sơ — không tốn lượt tìm game)'
          : r.fallbackSource === 'recent_cache' || r.cached
          ? ' (từ bộ nhớ đệm nhanh)'
          : '';
        statusEl.textContent = Number.isFinite(total) && total > list.length
          ? `Hiển thị ${list.length}/${total} kết quả${fallbackHint}:`
          : `Tìm thấy ${list.length} kết quả${fallbackHint}:`;
        resultsEl.innerHTML = list
          .map(
            (p, i) => `
            <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:rgba(255,255,255,0.04);border-radius:8px;">
              <div>
                <strong style="color:var(--color-pure-white);">${escapeHtml(p.Nickname)}</strong>
                <span class="badge-tag violet" style="margin-left:6px;">${escapeHtml(p.RegionName || p.Region || 'VN')}</span>
                <div style="font-size:11px;color:var(--color-fog-veil);">${p.roleId ? `ID: ${escapeHtml(p.roleId)} · ` : ''}SUID: ${escapeHtml(p.suid)}${p.Online_Status ? ` · ${escapeHtml(p.Online_Status)}` : ''}</div>
              </div>
              <button type="button" class="btn-violet" style="padding:5px 12px;font-size:11px;" data-pick-ingame="${i}">Chọn</button>
            </div>
          `
          )
          .join('');

        resultsEl.querySelectorAll('[data-pick-ingame]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const prof = list[Number(btn.dataset.pickIngame)];
            btn.disabled = true;
            btn.textContent = 'Đang lưu...';
            try {
              const sel = await apiFetch('/api/customer/select-ingame', 'POST', { profile: prof });
              if (sel.success && sel.customer) {
                state.modalOrder.customer = sel.customer;
                renderCreateOrderModalBody();
              }
            } catch (err) {
              showToast(err.message);
              btn.disabled = false;
              btn.textContent = 'Chọn';
            }
          });
        });
        resultsEl.insertAdjacentHTML('beforeend', moreButton(r, 'profiles'));
        bindMore(resultsEl, r, draw);
      };
      draw();
    } catch (err) {
      renderCustomerSearchErrorBanner(statusEl, err, (nextTab) => {
        state.modalOrder.customerTab = nextTab;
        renderCreateOrderModalBody();
        if (nextTab === 'recent') runModalCustomerSearch();
        else document.getElementById('modalCustSearchInput')?.focus();
      });
    }
  } else if (mode === 'roleid') {
    if (!q) {
      showToast('Vui lòng nhập Role ID hoặc SUID.');
      return;
    }
    statusEl.textContent = '⏳ Đang kiểm tra Role ID / SUID...';
    resultsEl.innerHTML = '';
    try {
      const r = await apiFetch('/api/customer/resolve-role-id', 'POST', { role_id: q });
      if (r.success && r.customer) {
        state.modalOrder.customer = r.customer;
        renderCreateOrderModalBody();
      }
    } catch (err) {
      statusEl.textContent = `Lỗi: ${err.message}`;
    }
  } else if (mode === 'recent') {
    statusEl.textContent = '⏳ Đang tải khách hàng gần đây của bạn...';
    resultsEl.innerHTML = '';
    try {
      const r = await apiFetch(`/api/customer/recent?q=${encodeURIComponent(q)}`);
      const list = r.customers || [];
      if (list.length === 0) {
        statusEl.textContent = q
          ? `Không có khách gần đây nào khớp "${q}".`
          : 'Chưa có khách gần đây. Bạn có thể tìm theo Tên hoặc Role ID / SUID.';
        resultsEl.innerHTML = '';
        return;
      }
      statusEl.textContent = `Hiển thị ${list.length} khách gần đây (chọn ngay không tốn lượt tìm):`;
      resultsEl.innerHTML = list
        .map(
          (c) => `
          <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:rgba(255,255,255,0.04);border-radius:8px;">
            <div>
              <strong style="color:var(--color-pure-white);">${escapeHtml(c.nickname || `Khách #${c.customerId}`)}</strong>
              ${c.orderCount > 1 ? `<span class="badge-tag green" style="margin-left:6px;">${Number(c.orderCount)} đơn</span>` : ''}
              <div style="font-size:11px;color:var(--color-fog-veil);">${c.roleId ? `ID: ${escapeHtml(c.roleId)} · ` : ''}SUID: ${escapeHtml(c.suid || '—')}</div>
            </div>
            <button type="button" class="btn-violet" style="padding:5px 12px;font-size:11px;" data-pick-recent="${c.customerId}">Chọn</button>
          </div>
        `
        )
        .join('');
      resultsEl.querySelectorAll('[data-pick-recent]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = 'Đang chọn...';
          try {
            const sel = await apiFetch('/api/customer/select-recent', 'POST', { customerId: Number(btn.dataset.pickRecent) });
            if (sel.success && sel.customer) {
              state.modalOrder.customer = sel.customer;
              renderCreateOrderModalBody();
            }
          } catch (err) {
            showToast(err.message);
            btn.disabled = false;
            btn.textContent = 'Chọn';
          }
        });
      });
    } catch (err) {
      statusEl.textContent = `Lỗi: ${err.message}`;
    }
  } else if (mode === 'saved') {
    statusEl.textContent = '⏳ Đang tải danh sách khách hàng...';
    try {
      const r = await apiFetch(`/api/customer/saved?paged=1&q=${encodeURIComponent(q)}`);
      const draw = () => {
        const list = r.customers || [];
        const total = Number(r.pageInfo?.customers?.total);
        statusEl.textContent = Number.isFinite(total) && total > list.length ? `Hiển thị ${list.length}/${total} khách hàng:` : `Hiển thị ${list.length} khách hàng:`;
        resultsEl.innerHTML = list
          .map(
            (c) => `
            <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:rgba(255,255,255,0.04);border-radius:8px;">
              <div>
                <strong style="color:var(--color-pure-white);">${escapeHtml(c.nickname || `Khách #${c.id}`)}</strong>
                <div style="font-size:11px;color:var(--color-fog-veil);">SUID: ${escapeHtml(c.suid || '—')}</div>
              </div>
              <button type="button" class="btn-violet" style="padding:5px 12px;font-size:11px;" data-pick-saved="${c.id}">Chọn</button>
            </div>
          `
          )
          .join('');

        resultsEl.querySelectorAll('[data-pick-saved]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
              const det = await apiFetch(`/api/customer/saved/${btn.dataset.pickSaved}`);
              if (det.success && det.customer) {
                state.modalOrder.customer = det.customer;
                renderCreateOrderModalBody();
              }
            } catch (err) {
              showToast(err.message);
              btn.disabled = false;
            }
          });
        });
        resultsEl.insertAdjacentHTML('beforeend', moreButton(r, 'customers'));
        bindMore(resultsEl, r, draw);
      };
      draw();
    } catch (err) {
      statusEl.textContent = `Lỗi: ${err.message}`;
    }
  }
}

async function submitModalOrder(confirmDuplicate = false) {
  const m = state.modalOrder;
  const isWeather = m.category === 'weather_buff';
  if (!state.catalogData?.systemStatus?.[m.category]) {
    showToast('Danh mục này hiện đang tạm ngưng hoạt động trên hệ thống máy chủ.');
    return;
  }
  if (m.category === 'fruit_by_fruit' && m.fruit_variant_mode === 'specify' && m.fruit_mutation_list.length === 0) {
    showToast('Vui lòng chọn ít nhất 1 hệ đột biến hoặc chuyển sang Chỉ trái thường.');
    return;
  }
  if (!isWeather && !m.customer?.customerId) {
    showToast('Vui lòng tìm và chọn khách hàng trước khi lưu đơn!');
    return;
  }
  if (!Number.isSafeInteger(m.quotedPrice) || m.quotedPrice <= 0) {
    showToast('Vui lòng đợi giá hợp lệ trước khi đặt đơn.');
    return;
  }

  const payload = {
    category: m.category,
    customer_id: isWeather ? null : m.customer.customerId,
    game_profile_id: isWeather ? null : m.customer.gameProfileId,
    customer_snapshot: isWeather ? null : m.customer,
    confirm_duplicate_customer: confirmDuplicate,
    expected_price: m.quotedPrice,
  };

  if (m.category === 'fruit_coin') {
    payload.coin_price_package_id = m.coin_price_package_id;
    payload.min_coin_filter = m.min_coin_filter;
    payload.expect_sale = true;
  } else if (m.category === 'fruit_by_fruit') {
    payload.fruit_item_id = m.fruit_item_id;
    payload.total_cnt = m.fruit_total_cnt;
    payload.variant_mode = 'select';
    payload.mutation_list = m.fruit_variant_mode === 'specify' ? m.fruit_mutation_list : [];
  } else if (Object.hasOwn(STANDARD_PACKAGE_UNITS, m.category)) {
    payload.price_package_id = m.price_package_id;
    payload.expect_sale = m.price_mode === 'sale';
    payload.expect_package_sale_id = m.price_mode === 'sale' ? (m.package_sale_id ?? null) : null;
    if (m.category === 'guestbook') {
      payload.guest_book_message = m.guest_book_message;
    }
  } else if (m.category === 'farm_gift' || m.category === 'mail_gift') {
    payload.gift_id = m.gift_id;
    payload.gift_plant_id = m.gift_plant_id;
    payload.message = m.mail_message;
    payload.expect_sale = true;
  }

  const btn = document.getElementById('btnModalSaveOrder');
  const signature = JSON.stringify(payload);
  if (m.requestSignature !== signature) {
    m.requestSignature = signature;
    m.requestKey = createRequestKey();
  }
  payload.idempotency_key = m.requestKey;
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Đang xác thực giá & gửi đơn...';
  }

  state.submittingOrder = true;
  try {
    const r = await apiFetch('/api/orders/place', 'POST', payload);
    if (r.needs_confirmation && r.code === 'duplicate_customer') {
      if (
        confirm(
          `Khách hàng "${m.customer.nickname}" hiện đang có đơn hàng đang chạy. Bạn có chắc chắn muốn tạo thêm đơn mới không?`
        )
      ) {
        await submitModalOrder(true);
      } else if (btn) {
        btn.disabled = false;
        btn.textContent = isWeather ? 'Xác Nhận Tạo Gói →' : 'Lưu & Chạy Đơn Hàng →';
      }
      return;
    }

    if (r.success) {
      showToast(r.message || 'Tạo đơn hàng thành công!');
      if (r.userBalance !== undefined && state.user) {
        state.user.balance = r.userBalance;
        updateShellAuthUI();
      }
      const wbUrl = isWeather ? r.order?.weather?.trackUrl : '';
      const customerTrackUrl = !isWeather ? String(r.order?.customerTrackUrl || '') : '';
      if ((isWeather && wbUrl) || customerTrackUrl) {
        const baseOrigin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost';
        const fullTrackUrl = customerTrackUrl
          ? (customerTrackUrl.startsWith('http') ? customerTrackUrl : new URL(customerTrackUrl, baseOrigin).href)
          : '';
        const title = document.getElementById('appModalTitle');
        const body = document.getElementById('appModalBody');
        if (title) {
          title.textContent = isWeather
            ? `✓ Đã tạo đơn Buff Thời Tiết #${r.order?.remoteOrderId || ''}`
            : `✓ Đã tạo đơn ${r.order?.categoryName || ''} #${r.order?.remoteOrderId || ''}`;
        }
        if (body) {
          body.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:12px;">
              <div style="font-size:13px;color:var(--color-moon-mist);line-height:1.6;">
                ${isWeather
                  ? `Đơn gói <strong>${formatNum(r.order?.totalCnt || 0)} lần</strong> đã tạo thành công! Gửi link theo dõi bên dưới cho khách tự chọn nhân vật &amp; thời tiết, hoặc chỉnh trực tiếp trên bảng đơn:`
                  : `Đã tạo đơn <strong>${escapeHtml(r.order?.summary || '')}</strong> cho nhân vật <strong>${escapeHtml(r.order?.customer?.nickname || '—')}</strong>. Gửi link theo dõi bên dưới cho khách (chỉ cập nhật khi khách bấm Tải lại dữ liệu):`}
              </div>
              ${wbUrl ? `
              <div style="display:flex;gap:8px;align-items:center;">
                <input type="text" class="input-box" id="createdWbLinkInput" readonly value="${escapeHtml(wbUrl)}" />
                <button type="button" class="btn-violet" id="btnCopyCreatedWbLink" style="white-space:nowrap;">📋 Copy link</button>
              </div>
              ` : ''}
              ${fullTrackUrl ? `
              <div style="display:flex;gap:8px;align-items:center;">
                <input type="text" class="input-box" id="createdOrderTrackInput" readonly value="${escapeHtml(fullTrackUrl)}" />
                <button type="button" class="btn-violet" id="btnCopyCreatedOrderTrack" style="white-space:nowrap;">🔗 Copy link</button>
              </div>
              ` : ''}
              <div class="action-row align-end">
                ${wbUrl ? `<a href="${escapeHtml(wbUrl)}" target="_blank" rel="noopener noreferrer" class="btn-frost" style="text-decoration:none;">↗ Mở link</a>` : ''}
                ${fullTrackUrl ? `<a href="${escapeHtml(fullTrackUrl)}" target="_blank" rel="noopener noreferrer" class="btn-frost" style="text-decoration:none;">↗ Mở link theo dõi</a>` : ''}
                <button type="button" class="btn-violet" id="btnDoneCreatedWb">Xong</button>
              </div>
            </div>
          `;
          body.querySelector('#btnCopyCreatedWbLink')?.addEventListener('click', async (ev) => {
            const ok = await copyTextToClipboard(wbUrl);
            if (ok) {
              showToast('Đã copy link theo dõi thời tiết!');
              ev.currentTarget.textContent = '✓ Đã copy';
            }
          });
          body.querySelector('#btnCopyCreatedOrderTrack')?.addEventListener('click', async (ev) => {
            const ok = await copyTextToClipboard(fullTrackUrl);
            if (ok) {
              showToast('Đã sao chép link theo dõi đơn gửi khách!');
              ev.currentTarget.textContent = '✓ Đã copy';
            }
          });
          body.querySelector('#btnDoneCreatedWb')?.addEventListener('click', () => {
            document.getElementById('appModalOverlay').style.display = 'none';
          });
        }
      } else {
        document.getElementById('appModalOverlay').style.display = 'none';
      }
      await loadOrders(true);
      renderCurrentView();
    }
  } catch (err) {
    showToast(err.message);
    if (err.code === 'PRICE_CHANGED' || err.code === 'CATEGORY_INACTIVE') {
      const refreshScope = m.category === 'fruit_coin' || m.category === 'fruit_by_fruit' ? 'fruit_all' : m.category;
      await loadCatalog(true, refreshScope, 6500);
      renderCreateOrderModalBody();
      if (m.category === 'fruit_by_fruit' && state.catalogData?.systemStatus?.fruit_by_fruit) triggerModalFruitPreview();
      return;
    }
    if (err.code === 'ORDER_REVIEW_REQUIRED') {
      const current = await apiFetch('/api/auth/me').catch(() => null);
      if (current?.user) { state.user = current.user; updateShellAuthUI(); }
      if (btn) { btn.disabled = true; btn.textContent = 'Chờ admin đối soát'; }
    } else if (btn) {
      btn.disabled = false;
      btn.textContent = isWeather ? 'Xác Nhận Tạo Gói →' : 'Lưu & Chạy Đơn Hàng →';
    }
  } finally {
    state.submittingOrder = false;
    if (pendingForcedReloadVer) {
      triggerForcedCtvReload(pendingForcedReloadVer);
    }
  }
}

// ============================================================================
// 2B. WEATHER BUFF MODALS: ASSIGN/CHANGE CUSTOMER SLOT & CONFIGURE WEATHERS
// ============================================================================
function openWeatherSlotModal(order) {
  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  let tab = 'ingame';
  const remId = order.remoteOrderId;
  const hasCust = Boolean(order.customer?.customerId || order.weather?.slots?.some(s => s.customer_id || s.customer));
  const canClear = hasCust && !order.weather?.remoteRef && !order.isActive && Number(order.completedCnt || 0) === 0;

  box.className = 'modal-box';
  title.textContent = `${hasCust ? '✏️ Đổi khách hàng' : '👤 Gán khách hàng'} — Đơn Buff Thời Tiết #${remId}`;

  const renderSlotBody = () => {
    body.innerHTML = `
      ${
        hasCust
          ? `
        <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;background:rgba(102,58,243,0.16);border-radius:10px;border:1px solid rgba(167,139,250,0.35);">
          <div>
            <div style="font-size:11px;color:var(--color-moon-mist);">Khách hiện tại:</div>
            <div style="font-weight:600;color:var(--color-pure-white);">${escapeHtml(order.customer?.nickname || '—')} <span style="font-weight:400;font-size:11px;color:var(--color-fog-veil);">(SUID: ${escapeHtml(order.customer?.suid || '—')})</span></div>
          </div>
          ${canClear ? `<button type="button" class="btn-frost" id="btnWbClearSlot" style="color:#ab334a;font-size:11px;padding:5px 10px;">🗑️ Gỡ khách</button>` : ''}
        </div>
      `
          : ''
      }
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button type="button" class="btn-frost ${tab === 'ingame' ? 'is-active' : ''}" data-wb-cust-tab="ingame" style="padding:5px 11px;font-size:12px;">Tìm theo Tên (Trong Game)</button>
        <button type="button" class="btn-frost ${tab === 'roleid' ? 'is-active' : ''}" data-wb-cust-tab="roleid" style="padding:5px 11px;font-size:12px;">Theo Role ID / SUID</button>
        <button type="button" class="btn-frost ${tab === 'recent' ? 'is-active' : ''}" data-wb-cust-tab="recent" style="padding:5px 11px;font-size:12px;">Khách gần đây</button>
        ${state.user?.role === 'admin' ? `<button type="button" class="btn-frost ${tab === 'saved' ? 'is-active' : ''}" data-wb-cust-tab="saved" style="padding:5px 11px;font-size:12px;">Khách đã lưu</button>` : ''}
      </div>
      <div style="display:flex;gap:8px;">
        <input type="text" id="wbCustSearchInput" class="input-box" placeholder="${tab === 'ingame' ? 'Nhập tên nhân vật (hoặc dán Role ID XXXX-XXXX-XXXX)...' : tab === 'roleid' ? 'Nhập Role ID (XXXX-XXXX-XXXX) hoặc SUID (15-20 số)...' : tab === 'recent' ? 'Lọc khách gần đây theo tên / Role ID...' : 'Nhập tên hoặc SUID khách quen...'}" />
        <button type="button" class="btn-violet" id="btnWbCustSearch">${tab === 'recent' ? 'Lọc' : 'Tìm'}</button>
      </div>
      ${tab === 'roleid' ? `<div style="font-size:11.5px;color:var(--color-moon-mist);">💡 Tra cứu bằng Role ID / SUID không tốn lượt tìm theo tên.</div>` : ''}
      <div id="wbCustSearchStatus" style="font-size:12px;color:var(--color-fog-veil);"></div>
      <div id="wbCustSearchResults" style="display:flex;flex-direction:column;gap:6px;max-height:240px;overflow-y:auto;"></div>
    `;

    const assignCustomerId = async (customerId) => {
      const stEl = body.querySelector('#wbCustSearchStatus');
      if (stEl) stEl.textContent = '⏳ Đang gán khách vào đơn Buff Thời Tiết...';
      try {
        const res = await apiFetch(`/api/orders/weather_buff/${encodeURIComponent(remId)}/slots/0`, 'PUT', {
          customer_id: Number(customerId),
        });
        showToast(res.message || 'Đã gán khách hàng thành công!');
        overlay.style.display = 'none';
        await loadOrders(true, 6500, { keepDepth: true });
        renderCurrentView();
      } catch (err) {
        showToast(err.message);
        if (stEl) stEl.textContent = `Lỗi: ${err.message}`;
      }
    };

    const runSearch = async () => {
      const q = String(body.querySelector('#wbCustSearchInput')?.value || '').trim();
      const stEl = body.querySelector('#wbCustSearchStatus');
      const resEl = body.querySelector('#wbCustSearchResults');
      if (!stEl || !resEl) return;

      if (tab === 'ingame') {
        if (!q) { showToast('Vui lòng nhập tên nhân vật cần tìm.'); return; }
        stEl.textContent = '⏳ Đang tìm nhân vật trong game...';
        resEl.innerHTML = '';
        try {
          const r = await apiFetch('/api/customer/search-ingame?paged=1', 'POST', { nickname: q });
          if (r.autoResolvedCustomer?.customerId) {
            await assignCustomerId(r.autoResolvedCustomer.customerId);
            return;
          }
          const draw = () => {
            const list = r.profiles || [];
            const total = Number(r.pageInfo?.profiles?.total);
            const fallbackHint = r.fallbackSource === 'exact_record'
              ? ' (khớp chính xác từ hồ sơ)'
              : r.cached
              ? ' (từ bộ nhớ đệm nhanh)'
              : '';
            stEl.textContent = Number.isFinite(total) && total > list.length ? `Hiển thị ${list.length}/${total} nhân vật${fallbackHint}:` : `Tìm thấy ${list.length} nhân vật${fallbackHint}:`;
            resEl.innerHTML = list.map((p, i) => `
              <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:rgba(255,255,255,0.04);border-radius:8px;">
                <div>
                  <strong style="color:var(--color-pure-white);">${escapeHtml(p.Nickname)}</strong>
                  <span class="badge-tag violet" style="margin-left:6px;">${escapeHtml(p.RegionName || p.Region || 'VN')}</span>
                  <div style="font-size:11px;color:var(--color-fog-veil);">${p.roleId ? `ID: ${escapeHtml(p.roleId)} · ` : ''}SUID: ${escapeHtml(p.suid)}${p.Online_Status ? ` · ${escapeHtml(p.Online_Status)}` : ''}</div>
                </div>
                <button type="button" class="btn-violet" style="padding:5px 12px;font-size:11px;" data-wb-pick-ingame="${i}">Gán khách</button>
              </div>
            `).join('');
            resEl.querySelectorAll('[data-wb-pick-ingame]').forEach((b) => {
              b.addEventListener('click', async () => {
                const prof = list[Number(b.dataset.wbPickIngame)];
                b.disabled = true;
                b.textContent = 'Đang gán...';
                try {
                  const sel = await apiFetch('/api/customer/select-ingame', 'POST', { profile: prof });
                  if (sel.success && sel.customer?.customerId) {
                    await assignCustomerId(sel.customer.customerId);
                  }
                } catch (err) {
                  showToast(err.message);
                  b.disabled = false;
                  b.textContent = 'Gán khách';
                }
              });
            });
            resEl.insertAdjacentHTML('beforeend', moreButton(r, 'profiles'));
            bindMore(resEl, r, draw);
          };
          draw();
        } catch (err) {
          renderCustomerSearchErrorBanner(stEl, err, (nextTab) => {
            tab = nextTab;
            renderSlotBody();
            if (nextTab === 'recent') runSearch();
            else body.querySelector('#wbCustSearchInput')?.focus();
          });
        }
      } else if (tab === 'roleid') {
        if (!q) { showToast('Vui lòng nhập Role ID hoặc SUID.'); return; }
        stEl.textContent = '⏳ Đang kiểm tra Role ID / SUID...';
        resEl.innerHTML = '';
        try {
          const r = await apiFetch('/api/customer/resolve-role-id', 'POST', { role_id: q });
          if (r.success && r.customer?.customerId) {
            await assignCustomerId(r.customer.customerId);
          }
        } catch (err) {
          stEl.textContent = `Lỗi: ${err.message}`;
        }
      } else if (tab === 'recent') {
        stEl.textContent = '⏳ Đang tải khách hàng gần đây của bạn...';
        resEl.innerHTML = '';
        try {
          const r = await apiFetch(`/api/customer/recent?q=${encodeURIComponent(q)}`);
          const list = r.customers || [];
          if (list.length === 0) {
            stEl.textContent = q ? `Không có khách gần đây nào khớp "${q}".` : 'Chưa có khách gần đây.';
            return;
          }
          stEl.textContent = `Hiển thị ${list.length} khách gần đây:`;
          resEl.innerHTML = list.map((c) => `
            <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:rgba(255,255,255,0.04);border-radius:8px;">
              <div>
                <strong style="color:var(--color-pure-white);">${escapeHtml(c.nickname || `Khách #${c.customerId}`)}</strong>
                <div style="font-size:11px;color:var(--color-fog-veil);">${c.roleId ? `ID: ${escapeHtml(c.roleId)} · ` : ''}SUID: ${escapeHtml(c.suid || '—')}</div>
              </div>
              <button type="button" class="btn-violet" style="padding:5px 12px;font-size:11px;" data-wb-pick-recent="${c.customerId}">Gán khách</button>
            </div>
          `).join('');
          resEl.querySelectorAll('[data-wb-pick-recent]').forEach((b) => {
            b.addEventListener('click', async () => {
              b.disabled = true;
              b.textContent = 'Đang gán...';
              try {
                const sel = await apiFetch('/api/customer/select-recent', 'POST', { customerId: Number(b.dataset.wbPickRecent) });
                if (sel.success && sel.customer?.customerId) {
                  await assignCustomerId(sel.customer.customerId);
                }
              } catch (err) {
                showToast(err.message);
                b.disabled = false;
                b.textContent = 'Gán khách';
              }
            });
          });
        } catch (err) {
          stEl.textContent = `Lỗi: ${err.message}`;
        }
      } else if (tab === 'saved') {
        stEl.textContent = '⏳ Đang tải danh sách khách hàng...';
        try {
          const r = await apiFetch(`/api/customer/saved?paged=1&q=${encodeURIComponent(q)}`);
          const draw = () => {
            const list = r.customers || [];
            const total = Number(r.pageInfo?.customers?.total);
            stEl.textContent = Number.isFinite(total) && total > list.length ? `Hiển thị ${list.length}/${total} khách hàng:` : `Hiển thị ${list.length} khách hàng:`;
            resEl.innerHTML = list.map((c) => `
              <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:rgba(255,255,255,0.04);border-radius:8px;">
                <div>
                  <strong style="color:var(--color-pure-white);">${escapeHtml(c.nickname || `Khách #${c.id}`)}</strong>
                  <div style="font-size:11px;color:var(--color-fog-veil);">SUID: ${escapeHtml(c.suid || '—')}</div>
                </div>
                <button type="button" class="btn-violet" style="padding:5px 12px;font-size:11px;" data-wb-pick-saved="${c.id}">Gán khách</button>
              </div>
            `).join('');
            resEl.querySelectorAll('[data-wb-pick-saved]').forEach((b) => {
              b.addEventListener('click', async () => {
                b.disabled = true;
                b.textContent = 'Đang gán...';
                await assignCustomerId(Number(b.dataset.wbPickSaved));
              });
            });
            resEl.insertAdjacentHTML('beforeend', moreButton(r, 'customers'));
            bindMore(resEl, r, draw);
          };
          draw();
        } catch (err) {
          stEl.textContent = `Lỗi: ${err.message}`;
        }
      }
    };

    body.querySelectorAll('[data-wb-cust-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        tab = b.dataset.wbCustTab;
        renderSlotBody();
        if (tab === 'saved' || tab === 'recent') runSearch();
      });
    });
    body.querySelector('#btnWbCustSearch')?.addEventListener('click', runSearch);
    body.querySelector('#wbCustSearchInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); runSearch(); }
    });
    body.querySelector('#btnWbClearSlot')?.addEventListener('click', async () => {
      if (!confirm('Gỡ khách hàng khỏi đơn Buff Thời Tiết này?')) return;
      try {
        const res = await apiFetch(`/api/orders/weather_buff/${encodeURIComponent(remId)}/slots/0`, 'DELETE');
        showToast(res.message || 'Đã gỡ khách hàng khỏi đơn.');
        overlay.style.display = 'none';
        await loadOrders(true, 6500, { keepDepth: true });
        renderCurrentView();
      } catch (err) {
        showToast(err.message);
      }
    });
  };

  overlay.style.display = 'flex';
  renderSlotBody();
}

async function openWeatherConfigModal(order) {
  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  const remId = order.remoteOrderId;
  box.className = 'modal-box';
  title.textContent = `☁️ Chọn loại thời tiết — Đơn #${remId}`;
  overlay.style.display = 'flex';

  if (!Array.isArray(state.catalogData?.catalog?.weather_buff_types) || state.catalogData.catalog.weather_buff_types.length === 0) {
    body.innerHTML = renderSyncLoadingHtml('Đang tải danh sách thời tiết từ ebongiu...', 'Đang đồng bộ các loại thời tiết đang hỗ trợ.');
    await loadCatalog(true, 'weather_buff', 6500);
    if (overlay.style.display === 'none') return;
  }

  const activeTypes = state.catalogData?.catalog?.weather_buff_types || [];
  if (activeTypes.length === 0) {
    body.innerHTML = `<div style="padding:16px;color:#ab334a;">Không tải được danh sách loại thời tiết. Vui lòng thử làm mới dữ liệu.</div>`;
    return;
  }

  const pkgQty = Math.max(1, Number(order.weather?.packageQuantity || order.totalCnt || 1));
  const isLockedMode = Boolean(
    order.isActive ||
    order.weather?.remoteRef ||
    order.status === 'assigned' ||
    order.status === 'completed' ||
    (order.weather?.weathers || []).some(w => Number(w.completed_cnt || 0) > 0) ||
    order.weather?.casting
  );

  // Build draft rows following HoanNguyen's exact split rule for partially completed weather lines
  let seq = 1;
  const draft = [];
  for (const w of (order.weather?.weathers || [])) {
    const qty = Math.max(1, Number(w.quantity || 1));
    const done = Math.max(0, Number(w.completed_cnt || 0));
    if (isLockedMode && done > 0 && done < qty) {
      draft.push({ key: `d-${seq++}`, id: w.id || null, weather_type_id: w.weather_type_id, name: w.name, icon: w.icon, quantity: done, completed_cnt: done, locked: true });
      draft.push({ key: `d-${seq++}`, id: null, weather_type_id: w.weather_type_id, name: w.name, icon: w.icon, quantity: qty - done, completed_cnt: 0, locked: false });
    } else {
      draft.push({ key: `d-${seq++}`, id: w.id || null, weather_type_id: w.weather_type_id, name: w.name, icon: w.icon, quantity: Math.max(qty, done), completed_cnt: done, locked: done > 0 });
    }
  }

  let selectedTypeId = activeTypes[0].id;
  let addQty = Math.max(1, pkgQty - draft.reduce((s, d) => s + d.quantity, 0));

  const renderConfigBody = () => {
    const activeTypes = state.catalogData?.catalog?.weather_buff_types || [];
    const totalUsed = draft.reduce((s, d) => s + Number(d.quantity || 0), 0);
    const remaining = Math.max(0, pkgQty - totalUsed);
    const isOver = totalUsed > pkgQty;
    if (addQty > remaining && remaining > 0) addQty = remaining;

    body.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 14px;border-radius:10px;background:${isOver ? 'rgba(239,68,68,0.16)' : 'rgba(16,185,129,0.12)'};border:1px solid ${isOver ? 'rgba(248,113,113,0.4)' : 'rgba(52,211,153,0.3)'};">
        <div style="font-size:13px;color:var(--color-pure-white);">
          Gói đã mua: <strong>${formatNum(pkgQty)} lần</strong> · Đã chọn: <strong style="color:${isOver ? '#ab334a' : '#28754e'};">${formatNum(totalUsed)}</strong> / ${formatNum(pkgQty)}
        </div>
        <div style="font-size:12px;color:${isOver ? '#ab334a' : 'var(--color-moon-mist)'};">
          ${isOver ? `Vượt gói ${formatNum(totalUsed - pkgQty)} lần!` : `Còn trống: ${formatNum(remaining)} lần`}
        </div>
      </div>

      <div style="background:rgba(255,255,255,0.03);padding:12px;border-radius:10px;display:flex;flex-direction:column;gap:10px;">
        <div style="font-size:12px;color:var(--color-moon-mist);font-weight:600;">Thêm loại thời tiết vào danh sách chạy:</div>
        <div class="weather-add-fields">
          <select id="wbTypeSelect" class="input-box">
            ${activeTypes.map(t => `<option value="${t.id}" ${Number(t.id) === Number(selectedTypeId) ? 'selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
          </select>
          <input type="number" id="wbAddQtyInput" class="input-box" min="1" max="${Math.max(1, remaining)}" value="${Math.max(1, addQty)}" />
          <button type="button" class="btn-violet" id="btnWbAddLine" ${remaining <= 0 ? 'disabled' : ''}>+ Thêm</button>
        </div>
        ${moreButton(state.catalogData, 'weather_buff_types', 'Tải thêm loại thời tiết', 'list-more list-more-inline')}
        ${
          remaining > 0
            ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${[1, 5, 10, 50].filter(n => n <= remaining).map(n => `<button type="button" class="btn-frost" style="padding:3px 9px;font-size:11px;" data-wb-quick-qty="${n}">${n} lần</button>`).join('')}
                <button type="button" class="btn-frost" style="padding:3px 9px;font-size:11px;color:#236f60;" data-wb-quick-qty="${remaining}">Điền hết (${formatNum(remaining)} lần)</button>
              </div>`
            : ''
        }
      </div>

      <div style="display:flex;flex-direction:column;gap:8px;max-height:240px;overflow-y:auto;">
        ${
          draft.length === 0
            ? `<div style="text-align:center;padding:20px;color:var(--color-fog-veil);font-size:12.5px;">Chưa chọn loại thời tiết nào. Hãy chọn loại thời tiết và bấm <strong>+ Thêm</strong> ở trên.</div>`
            : draft.map((line, idx) => `
              <div class="detail-row" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 12px;background:rgba(255,255,255,0.04);border-radius:9px;">
                <div style="display:flex;align-items:center;gap:8px;">
                  ${line.icon ? `<img src="${escapeHtml(line.icon)}" alt="" style="width:22px;height:22px;object-fit:contain;" />` : '<span>☁️</span>'}
                  <div>
                    <div style="font-weight:600;color:var(--color-pure-white);font-size:13px;">${escapeHtml(line.name)}</div>
                    ${line.locked ? `<div style="font-size:11px;color:#28754e;">Đã chạy ${formatNum(line.completed_cnt)} lần (Cố định)</div>` : ''}
                  </div>
                </div>
                <div style="display:flex;align-items:center;gap:6px;">
                  ${
                    line.locked
                      ? `<span class="badge-tag green">${formatNum(line.quantity)} lần</span>`
                      : `
                        <input type="number" class="input-box" style="width:82px;padding:5px 8px;text-align:center;" min="1" max="${pkgQty}" value="${line.quantity}" data-wb-line-qty="${idx}" />
                        <button type="button" class="btn-frost" style="padding:4px 9px;font-size:11px;color:#ab334a;" data-wb-line-del="${idx}">✕</button>
                      `
                  }
                </div>
              </div>
            `).join('')
        }
      </div>

      <div class="action-row align-end" style="padding-top:6px;">
        <button type="button" class="btn-frost" id="btnWbCancelConfig">Hủy</button>
        <button type="button" class="btn-violet" id="btnWbSaveConfig" ${draft.length === 0 || isOver ? 'disabled' : ''}>💾 Lưu cấu hình thời tiết</button>
      </div>
    `;

    bindMore(body, state.catalogData, renderConfigBody);
    body.querySelector('#wbTypeSelect')?.addEventListener('change', (e) => {
      selectedTypeId = Number(e.target.value);
    });
    body.querySelector('#wbAddQtyInput')?.addEventListener('input', (e) => {
      addQty = Math.max(1, Math.floor(Number(e.target.value || 1)));
    });
    body.querySelectorAll('[data-wb-quick-qty]').forEach((b) => {
      b.addEventListener('click', () => {
        addQty = Number(b.dataset.wbQuickQty);
        const inp = body.querySelector('#wbAddQtyInput');
        if (inp) inp.value = String(addQty);
      });
    });
    body.querySelector('#btnWbAddLine')?.addEventListener('click', () => {
      const t = activeTypes.find(x => Number(x.id) === Number(selectedTypeId));
      const qty = Math.max(1, Math.floor(Number(body.querySelector('#wbAddQtyInput')?.value || addQty || 1)));
      if (!t || qty <= 0 || qty > remaining) {
        showToast(`Số lượng thêm vượt mức còn trống (${remaining} lần).`);
        return;
      }
      const existing = draft.find(d => !d.locked && Number(d.weather_type_id) === Number(t.id));
      if (existing) {
        existing.quantity += qty;
      } else {
        draft.push({ key: `d-${seq++}`, id: null, weather_type_id: t.id, name: t.name, icon: t.icon, quantity: qty, completed_cnt: 0, locked: false });
      }
      addQty = Math.max(1, pkgQty - draft.reduce((s, d) => s + d.quantity, 0));
      renderConfigBody();
    });
    body.querySelectorAll('[data-wb-line-qty]').forEach((inp) => {
      inp.addEventListener('change', (e) => {
        const idx = Number(inp.dataset.wbLineQty);
        if (!draft[idx] || draft[idx].locked) return;
        draft[idx].quantity = Math.max(1, Math.floor(Number(e.target.value || 1)));
        renderConfigBody();
      });
    });
    body.querySelectorAll('[data-wb-line-del]').forEach((b) => {
      b.addEventListener('click', () => {
        const idx = Number(b.dataset.wbLineDel);
        if (!draft[idx] || draft[idx].locked) return;
        draft.splice(idx, 1);
        renderConfigBody();
      });
    });
    body.querySelector('#btnWbCancelConfig')?.addEventListener('click', () => {
      overlay.style.display = 'none';
    });
    body.querySelector('#btnWbSaveConfig')?.addEventListener('click', async () => {
      const saveBtn = body.querySelector('#btnWbSaveConfig');
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '⏳ Đang lưu...'; }
      try {
        const res = await apiFetch(`/api/orders/weather_buff/${encodeURIComponent(remId)}/weathers`, 'PUT', {
          weathers: draft.map(d => ({
            id: d.id,
            weather_type_id: Number(d.weather_type_id),
            quantity: Number(d.quantity),
          })),
        });
        showToast(res.message || 'Đã lưu cấu hình thời tiết!');
        overlay.style.display = 'none';
        await loadOrders(true, 6500, { keepDepth: true });
        renderCurrentView();
      } catch (err) {
        showToast(err.message);
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '💾 Lưu cấu hình thời tiết'; }
      }
    });
  };

  renderConfigBody();
}

// ============================================================================
// 3. MODALS: FRUIT WAREHOUSE, COIN WAREHOUSE, CATEGORY PRICE LIST
// ============================================================================
let infoModalSeq = 0;

function renderModalSyncErrorHtml(body, retryFn, customMsg = '') {
  body.innerHTML = `
    <div class="sync-loading-screen" style="padding:28px 16px;">
      <div style="font-size:28px;">⚠️</div>
      <div class="sync-loading-title" style="color:#ab334a;">Không thể tải dữ liệu mới nhất từ ebongiu</div>
      <div class="sync-loading-sub">${escapeHtml(customMsg || state.catalogWarning || 'Hệ thống nguồn tạm thời phản hồi chậm. Vui lòng thử tải lại.')}</div>
      <button type="button" class="btn-violet" id="btnRetryInfoModalSync">↻ Thử tải lại</button>
    </div>
  `;
  body.querySelector('#btnRetryInfoModalSync')?.addEventListener('click', retryFn);
}

async function openFruitWarehouseModal() {
  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  const mySeq = ++infoModalSeq;
  box.className = 'modal-box wide';
  title.textContent = '📦 Kho Trái Cây Trực Tuyến';
  overlay.style.display = 'flex';

  body.innerHTML = '<input type="search" id="whFruitFilterInput" class="input-box" placeholder="🔍 Tìm tên trái cây trong kho..." /><div id="whFruitGrid" class="warehouse-grid"></div><div id="whFruitMore"></div>';
  const input = body.querySelector('#whFruitFilterInput');
  const grid = body.querySelector('#whFruitGrid');
  const footer = body.querySelector('#whFruitMore');
  let data, version = 0;
  const fetchList = async (q = '') => {
    const request = ++version;
    if (!data) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:24px;color:var(--color-fog-veil);">⏳ Đang tải tồn kho trái cây mới nhất...</div>';
    }
    try {
      const params = new URLSearchParams({ paged: '1', scope: 'fruit_by_fruit', sort: 'stock', q });
      if (state.user?.role !== 'admin') params.set('compact', '1');
      if (!data) params.set('refresh', '1');
      const response = await apiFetch('/api/catalog?' + params, 'GET', null, 6500);
      if (version !== request || mySeq !== infoModalSeq || !grid.isConnected) return;
      data = response;
      if (input && response.pageInfo?.fruit_by_fruit?.total != null && !q.trim()) {
        input.placeholder = `🔍 Tìm tên trái cây trong kho (${response.pageInfo.fruit_by_fruit.total} loại)...`;
      }
      renderList();
    } catch (err) { if (request === version && grid.isConnected) grid.innerHTML = `<div style="grid-column:1/-1;color:#ab334a;padding:12px;">${escapeHtml(err.message)}</div>`; }
  };
  const renderList = () => {
    const list = data?.catalog?.fruit_by_fruit || [];
    footer.innerHTML = moreButton(data, 'fruit_by_fruit');
    bindMore(footer, data, renderList);
    if (list.length === 0) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:24px;color:var(--color-fog-veil);">Không tìm thấy trái cây phù hợp.</div>';
      return;
    }
    grid.innerHTML = list
      .map(
        (f) => `
        <div class="pkg-picker-card" data-wh-fruit="${f.id}">
          <div style="display:flex;align-items:center;gap:10px;">
            ${f.icon ? `<img src="${escapeHtml(f.icon)}" loading="lazy" decoding="async" style="width:36px;height:36px;object-fit:contain;" alt="" />` : '🍎'}
            <div>
              <div style="font-weight:600;color:var(--color-pure-white);font-size:13px;">${escapeHtml(f.name)}</div>
              <div style="font-size:11px;color:#28754e;">Tồn kho: ${formatNum(f.stock_quantity)}</div>
              <div style="font-size:11px;color:#895d0a;">Giá: ${formatVnd(f.unit_price)}/trái</div>
            </div>
          </div>
        </div>
      `
      )
      .join('');

    grid.querySelectorAll('[data-wh-fruit]').forEach((card) => {
      card.addEventListener('click', () => {
        openCreateOrderModal('fruit_coin', {
          fruitOrderType: 'by_fruit',
          category: 'fruit_by_fruit',
          fruit_item_id: Number(card.dataset.whFruit),
        });
      });
    });
  };

  fetchList();
  let whTimer = null;
  body.querySelector('#whFruitFilterInput')?.addEventListener('input', (e) => {
    const val = e.target.value;
    if (whTimer && typeof clearTimeout === 'function') clearTimeout(whTimer);
    whTimer = setTimeout(() => fetchList(val), 200);
  });
}

async function openCoinWarehouseModal() {
  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  const mySeq = ++infoModalSeq;
  box.className = 'modal-box';
  title.textContent = '🪙 Kho Xu Nông Trại Trực Tuyến';
  body.innerHTML = renderSyncLoadingHtml('Đang cập nhật bảng giá từ ebongiu...', 'Đang đồng bộ trữ lượng Kho Xu mới nhất từ hệ thống.');
  overlay.style.display = 'flex';

  await loadCatalog(true, 'fruit_coin', 6500);
  if (mySeq !== infoModalSeq || overlay.style.display === 'none' || !state.user) return;
  if (!state.catalogData || state.catalogWarning) {
    renderModalSyncErrorHtml(body, openCoinWarehouseModal);
    return;
  }

  const coin = state.catalogData.coinStock || {};
  const tiers = state.catalogData.coinTiers || [];
  const coinSysOn = Boolean(state.catalogData.systemStatus?.fruit_coin);

  body.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
      <span class="system-status-chip ${coinSysOn ? 'is-working' : 'is-not-working'}">
        ● Gửi xu · ${coinSysOn ? 'Đang hoạt động' : 'Không hoạt động'}
      </span>
      ${!coinSysOn ? `<span style="font-size:12px;color:#ab334a;">Chức năng gửi xu hiện đang tạm ngưng nhận đơn.</span>` : ''}
    </div>
    <div style="background:rgba(38,150,132,0.16);padding:16px;border-radius:12px;box-shadow:var(--shadow-subtle);">
      <div style="font-size:12px;color:var(--color-moon-mist);">Tổng trữ lượng Xu sẵn sàng giao:</div>
      <div style="font-size:26px;font-weight:700;color:#28754e;margin-top:4px;">${formatNum(coin.quantity || 0)} Xu</div>
      <div style="font-size:12px;color:var(--color-fog-veil);margin-top:4px;">Tốc độ sản xuất ước tính: ~${formatNum(coin.estimated_per_hour || 0)} Xu/giờ</div>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Phân khúc giá trái</th>
            <th>Phụ phí chọn lọc</th>
            <th>Trữ lượng khả dụng</th>
          </tr>
        </thead>
        <tbody>
          ${tiers
            .map(
              (t) => `
            <tr>
              <td>Trái từ <strong>${formatNum(t.min_coin)} Xu</strong> trở lên</td>
              <td><span class="badge-tag ${t.markup_percent > 0 ? 'amber' : 'green'}">+${t.markup_percent}%</span></td>
              <td><strong>${formatNum(t.quantity)} Xu</strong></td>
            </tr>
          `
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function openCategoryPriceListModal(catKey, append = false) {
  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  const mySeq = ++infoModalSeq;
  box.className = 'modal-box';
  title.textContent = `🏷️ Bảng giá: ${VIEW_TITLES[catKey] || catKey}`;
  const prevScroll = append ? (body.querySelector('.price-list-scroll')?.scrollTop || 0) : 0;
  if (!append) body.innerHTML = renderSyncLoadingHtml('Đang cập nhật bảng giá từ ebongiu...');
  overlay.style.display = 'flex';

  if (!append) await loadCatalog(true, catKey, 6500);
  if (mySeq !== infoModalSeq || overlay.style.display === 'none' || !state.user) return;
  if (!state.catalogData || state.catalogWarning) {
    renderModalSyncErrorHtml(body, () => openCategoryPriceListModal(catKey));
    return;
  }

  const items = state.catalogData.catalog?.[catKey] || [];
  const isGiftCat = catKey === 'farm_gift' || catKey === 'mail_gift';
  const inactiveNoticeHtml = catKey === 'fruit_coin' && !state.catalogData.systemStatus?.fruit_coin
    ? `<div style="padding:10px 12px;background:rgba(228,109,76,0.16);border-radius:8px;color:#ab334a;font-size:12.5px;">⚠️ Chức năng <strong>Gửi xu nông trại</strong> hiện đang <strong>Không hoạt động</strong> trên hệ thống máy chủ.</div>`
    : '';

  if (!items.length) {
    body.innerHTML = `${inactiveNoticeHtml}<div style="color:var(--color-fog-veil);padding:16px 0;">Hiện chưa có gói giá nào đang mở bán cho danh mục này.</div>`;
  } else if (isGiftCat) {
    body.innerHTML = `
      <div class="price-list-scroll" style="display:flex;flex-direction:column;gap:12px;max-height:440px;overflow-y:auto;">
        ${items
          .map(
            (g) => `
          <div style="background:rgba(255,255,255,0.03);padding:12px;border-radius:10px;">
            <div style="font-weight:600;color:var(--color-pure-white);margin-bottom:8px;">${escapeHtml(g.name)}</div>
            <div class="pkg-picker-list" style="max-height:none;">
              ${(g.packages || [])
                .map(
                  (p) => `
                <div class="pkg-picker-card">
                  <div style="display:flex;justify-content:space-between;gap:6px;">
                    <strong style="color:var(--color-pure-white);">Số lượng ${formatNum(p.quantity)}</strong>
                    ${p.is_on_sale && p.sale ? `<span class="badge-tag amber">Sale còn ${p.sale.slots_remaining}</span>` : ''}
                  </div>
                  <div style="display:flex;align-items:baseline;gap:8px;">
                    <span style="font-size:16px;font-weight:700;color:#236f60;">${formatVnd(p.total_price)}</span>
                    ${p.is_on_sale && p.original_price > p.total_price ? `<span style="text-decoration:line-through;font-size:11px;color:var(--color-fog-veil);">${formatVnd(p.original_price)}</span>` : ''}
                  </div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
  } else {
    const unit = catKey === 'fruit_coin' ? 'Xu' : STANDARD_PACKAGE_UNITS[catKey] || '';
    body.innerHTML = `
      ${inactiveNoticeHtml}
      <div class="pkg-picker-list price-list-scroll" style="max-height:420px;">
        ${items
          .map(
            (p) => `
          <div class="pkg-picker-card">
            <div style="display:flex;justify-content:space-between;gap:6px;">
              <strong style="color:var(--color-pure-white);">Gói ${formatNum(p.quantity || p.coin_quantity)} ${unit}</strong>
              ${p.is_on_sale && p.sale ? `<span class="badge-tag amber">Sale còn ${p.sale.slots_remaining} slot</span>` : ''}
            </div>
            <div style="display:flex;align-items:baseline;gap:8px;">
              <span style="font-size:16px;font-weight:700;color:#236f60;">${formatVnd(p.total_price)}</span>
              ${p.is_on_sale && p.original_price > p.total_price ? `<span style="text-decoration:line-through;font-size:11px;color:var(--color-fog-veil);">${formatVnd(p.original_price)}</span>` : ''}
            </div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
  }
  if (append && prevScroll > 0) {
    const scroller = body.querySelector('.price-list-scroll');
    if (scroller) scroller.scrollTop = prevScroll;
  }
  body.insertAdjacentHTML('beforeend', moreButton(state.catalogData, catKey));
  bindMore(body, state.catalogData, () => openCategoryPriceListModal(catKey, true));
  overlay.style.display = 'flex';
}

// ============================================================================
// 4. BẢNG ĐIỀU KHIỂN (DASHBOARD OVERVIEW)
// ============================================================================
function renderDashboardOverviewHtml() {
  const r = state.catalogData;
  const st = r?.systemStatus || {};
  const coinQty = r?.coinStock?.quantity || 0;
  const totalFruits = r?.totalFruitStock ?? (r?.catalog?.fruit_by_fruit || []).reduce((s, f) => s + Number(f.stock_quantity || 0), 0);
  const activeOrders = state.orderStats?.active_orders ?? state.orders.filter((o) => o.status !== 'completed' && o.isActive).length;

  const catCards = [
    { key: 'farm_gift', icon: '🏪', name: 'Quà nông trại', working: st.farm_gift },
    { key: 'mail_gift', icon: '✉️', name: 'Quà thư', working: st.mail_gift },
    { key: 'guestbook', icon: '📰', name: 'Bài viết', working: st.guestbook },
    { key: 'buff_tim', icon: '🤍', name: 'Buff Tim', working: st.buff_tim },
    { key: 'buff_luot_xem', icon: '👁️', name: 'Tăng lượt xem hồ sơ', working: st.buff_luot_xem },
    { key: 'buff_fan', icon: '👥', name: 'Tăng Fan', working: st.buff_fan },
    { key: 'buff_buoc_chan', icon: '👣', name: 'Tăng Bước Chân', working: st.buff_buoc_chan },
    { key: 'buff_sao', icon: '☆', name: 'Buff Sao', working: st.buff_sao },
    { key: 'weather_buff', icon: '☁️', name: 'Buff Thời Tiết', working: st.weather_buff },
    { key: 'fruit_coin', icon: '🍎', name: 'Trái cây & Xu', dualFruit: true, coinWorking: !!st.fruit_coin, fruitWorking: !!st.fruit_by_fruit },
  ];

  return `
    <div class="stats-three-grid">
      <div class="glass-panel">
        <div style="font-size:12px;color:var(--color-moon-mist);">Trữ lượng Kho Xu Nông Trại</div>
        <div style="font-size:24px;font-weight:700;color:#28754e;margin-top:6px;">${formatNum(coinQty)} Xu</div>
        <div style="font-size:12px;color:var(--color-fog-veil);margin-top:4px;">Kho trái cây: ${formatNum(totalFruits)} trái sẵn sàng</div>
      </div>

      <div class="glass-panel">
        <div style="font-size:12px;color:var(--color-moon-mist);">Đơn hàng đang chạy</div>
        <div style="font-size:24px;font-weight:700;color:var(--color-pure-white);margin-top:6px;">${activeOrders} đơn đang bật</div>
        <div style="font-size:12px;color:var(--color-fog-veil);margin-top:4px;">Tổng số đơn: ${state.orderStats?.total_orders ?? state.orders.length}${state.orderStats?.partial ? '+' : ''} đơn</div>
      </div>

      <div class="glass-panel">
        <div style="font-size:12px;color:var(--color-moon-mist);">${state.user.role === 'admin' ? 'Trạng thái Quản trị Admin' : 'Số dư Ví CTV của bạn'}</div>
        <div style="font-size:24px;font-weight:700;color:#895d0a;margin-top:6px;">
          ${state.user.role === 'admin' ? 'Đã đồng bộ API' : formatVnd(state.user.balance)}
        </div>
        <div style="font-size:12px;color:var(--color-fog-veil);margin-top:4px;">
          ${state.user.role === 'admin' ? 'Bấm mục Quản trị bên trái để chỉnh giá CTV' : 'Đảm bảo có số dư để tạo đơn hàng'}
        </div>
      </div>
    </div>

    <div class="glass-panel">
      <div class="panel-title-row">
        <span class="panel-title-text">Danh mục Chạy Đơn (Đồng bộ trạng thái thực tế)</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:14px;">
        ${catCards
          .map(
            (c) => `
          <button type="button" class="stat-subcard dashboard-category" data-dash-goto="${c.key}">
            <span style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <strong style="color:var(--color-pure-white);font-size:15px;">${c.icon} ${escapeHtml(c.name)}</strong>
              ${
                c.dualFruit
                  ? ''
                  : `<span class="system-status-chip ${c.working ? 'is-working' : 'is-not-working'}" style="font-size:11px;padding:2px 8px;">
                      ● ${c.working ? 'Hoạt động' : 'Tạm ngưng'}
                    </span>`
              }
            </span>
            ${
              c.dualFruit
                ? `
                  <span class="dashboard-dual-chips">
                    <span class="system-status-chip ${c.coinWorking ? 'is-working' : 'is-not-working'}" style="font-size:11px;padding:2px 8px;">
                      ● Gửi xu: ${c.coinWorking ? 'Hoạt động' : 'Tạm ngưng'}
                    </span>
                    <span class="system-status-chip ${c.fruitWorking ? 'is-working' : 'is-not-working'}" style="font-size:11px;padding:2px 8px;">
                      ● Gửi trái cây: ${c.fruitWorking ? 'Hoạt động' : 'Tạm ngưng'}
                    </span>
                  </span>
                `
                : ''
            }
            <span style="display:flex;justify-content:flex-end;margin-top:6px;">
              <span class="btn-frost" style="padding:5px 12px;font-size:11px;">Mở danh mục →</span>
            </span>
          </button>
        `
          )
          .join('')}
      </div>
    </div>
  `;
}

function bindDashboardEvents() {
  document.querySelectorAll('[data-dash-goto]').forEach((card) => {
    card.addEventListener('click', () => {
      switchView(card.dataset.dashGoto);
    });
  });
}

// ============================================================================
// 5. ĐỐI SOÁT TUẦN & LỊCH SỬ ĐƠN HÀNG & KHÁCH HÀNG
// ============================================================================
async function renderWeeklySettlementsView(container, zeroBannerHtml, previous = null) {
  try {
    const params = new URLSearchParams({ paged: '1', keep_transactions: String(MAX_VISIBLE_ORDERS) });
    if (state.settlementWeekStart) params.set('week_start', state.settlementWeekStart);
    if (state.settlementWeekOnly) params.set('week_only', '1');
    const r = previous || await apiFetch('/api/settlements?' + params.toString());
    if (state.currentView !== 'weekly_settlements') return;
    const isAdmin = state.user.role === 'admin';
    const trxList = (r.transactions || []).slice(0, MAX_VISIBLE_ORDERS);
    const weekLabel = formatWeekRangeLabel(r.weekStart, r.weekEnd);
    const weeks = Array.isArray(r.availableWeeks) && r.availableWeeks.length
      ? r.availableWeeks
      : [{ weekStart: r.weekStart, weekEnd: r.weekEnd, current: true }];
    const activeWeekStart = state.settlementWeekStart || r.weekStart || '';
    const weekPickerHtml = `
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <select id="settlementWeekSelect" class="input-box" style="width:auto;min-width:210px;padding:6px 10px;font-size:12.5px;">
          ${weeks.map((w, idx) => `
            <option value="${escapeHtml(w.weekStart)}" ${w.weekStart === activeWeekStart ? 'selected' : ''}>
              ${w.current ? '📅 Tuần này' : idx === 1 ? '📆 Tuần trước' : '🗓️ Tuần'} (${escapeHtml(formatWeekRangeLabel(w.weekStart, w.weekEnd))})
            </option>
          `).join('')}
        </select>
        <button type="button" class="btn-frost ${state.settlementWeekOnly ? 'is-active' : ''}" id="btnSettlementToggleScope" style="padding:6px 12px;font-size:12px;">
          ${state.settlementWeekOnly ? '📌 Đang lọc giao dịch tuần này' : '📋 Đang xem tất cả giao dịch'}
        </button>
      </div>
    `;

    let summaryHtml = '';
    if (isAdmin) {
      const wl = r.hnSettlement?.weekly_limit;
      const ws = r.weekSummary || null;
      const sourceCards = !wl ? '<p class="tool-warning">Chưa có dữ liệu hạn mức tuần từ nguồn.</p>' : `
        <div class="stats-three-grid">
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Hạn mức tuần nguồn</div>
            <div style="font-size:22px;font-weight:700;color:var(--color-pure-white);">${formatVnd(wl.limit)}</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Nguồn đã dùng (${escapeHtml(weekLabel)})</div>
            <div style="font-size:22px;font-weight:700;color:#895d0a;">${formatVnd(wl.spent)}</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Hạn mức còn lại</div>
            <div style="font-size:22px;font-weight:700;color:#28754e;">${formatVnd(wl.remaining)}</div>
          </div>
        </div>
      `;
      const localWeekCards = ws ? `
        <div class="stats-three-grid" style="margin-top:12px;">
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Đơn CTV tuần (${escapeHtml(weekLabel)})</div>
            <div style="font-size:20px;font-weight:700;color:var(--color-pure-white);">${ws.ctvOrderCount || 0} đơn</div>
            <div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:3px;">Tổng hệ thống: ${ws.orderCount || 0} đơn · Nạp ví: ${formatVnd(ws.totalTopup || 0)}</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Doanh thu CTV tuần (${escapeHtml(weekLabel)})</div>
            <div style="font-size:20px;font-weight:700;color:#895d0a;">${formatVnd(ws.ctvRevenue || 0)}</div>
            <div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:3px;">Giá vốn CTV: ${formatVnd(ws.ctvCost || 0)}</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Lợi nhuận Admin tuần (${escapeHtml(weekLabel)})</div>
            <div style="font-size:20px;font-weight:700;color:${(ws.ctvProfit || 0) < 0 ? '#ab334a' : '#28754e'};">${(ws.ctvProfit || 0) > 0 ? '+' : ''}${formatVnd(ws.ctvProfit || 0)}</div>
            <div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:3px;">Giao dịch tuần: ${ws.transactionCount || 0} lượt</div>
          </div>
        </div>
      ` : '';
      summaryHtml = sourceCards + localWeekCards;
    } else {
      const s = r.summary || { orderCount: 0, totalSpent: 0, currentBalance: state.user.balance };
      const ws = r.weekSummary || s;
      summaryHtml = `
        <div class="stats-three-grid">
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Số dư ví hiện tại</div>
            <div style="font-size:22px;font-weight:700;color:#28754e;">${formatVnd(ws.currentBalance ?? s.currentBalance)}</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Đơn đã đặt tuần (${escapeHtml(weekLabel)})</div>
            <div style="font-size:22px;font-weight:700;color:var(--color-pure-white);">${ws.orderCount || 0} đơn</div>
            <div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:3px;">Tích lũy tất cả: ${s.orderCount || 0} đơn</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:12px;color:var(--color-moon-mist);">Đã thanh toán tuần (${escapeHtml(weekLabel)})</div>
            <div style="font-size:22px;font-weight:700;color:#895d0a;">${formatVnd(ws.totalSpent || 0)}</div>
            <div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:3px;">Tích lũy tất cả: ${formatVnd(s.totalSpent || 0)}</div>
          </div>
        </div>
      `;
    }

    container.innerHTML = `
      ${zeroBannerHtml}
      <div class="glass-panel">
        <div class="panel-title-row" style="flex-wrap:wrap;gap:10px;">
          <span class="panel-title-text">💲 Đối soát tuần & Biến động số dư (${escapeHtml(weekLabel)})</span>
          ${weekPickerHtml}
        </div>
        ${summaryHtml}
      </div>

      <div class="glass-panel">
        <div class="panel-title-row">
          <span class="panel-title-text">Lịch sử giao dịch & Trừ ví${state.settlementWeekOnly ? ` (${escapeHtml(weekLabel)})` : ' (Tất cả)'}</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>MÃ GD</th>
                <th>TÀI KHOẢN</th>
                <th>SỐ TIỀN</th>
                <th>SỐ DƯ SAU GD</th>
                <th>NỘI DUNG</th>
                <th>THỜI GIAN</th>
              </tr>
            </thead>
            <tbody>
              ${
                trxList.length === 0
                  ? `<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--color-fog-veil);">${
                      state.settlementWeekOnly && (Number(r.weekSummary?.transactionCount || 0) > 0 || Number(r.weekSummary?.orderCount || 0) > 0)
                        ? 'Chi tiết giao dịch cũ của tuần này đã được chốt sổ & tự động dọn gọn để tối ưu dữ liệu — toàn bộ tổng số liệu phía trên vẫn được bảo toàn chính xác 100%.'
                        : 'Chưa có giao dịch nào trong kỳ này.'
                    }</td></tr>`
                  : trxList
                      .map(
                        (t) => `
                    <tr>
                      <td><strong>${escapeHtml(t.id)}</strong></td>
                      <td>${escapeHtml(t.userName)}</td>
                      <td style="font-weight:700;color:${t.amount >= 0 ? '#28754e' : '#ab334a'};">
                        ${t.amount >= 0 ? `+${formatVnd(t.amount)}` : formatVnd(t.amount)}
                      </td>
                      <td>${formatVnd(t.balanceAfter)}</td>
                      <td>${escapeHtml(t.note)}</td>
                      <td>${formatDateVi(t.createdAt)}</td>
                    </tr>
                  `
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
        ${renderOrderLimitNoticeHtml()}
      </div>
    `;
    if (state.hasScrolledOrderList || (typeof window !== 'undefined' && Number(window.scrollY || 0) > 16)) {
      revealOrderLimitNotice();
    }
    document.getElementById('settlementWeekSelect')?.addEventListener('change', (ev) => {
      state.settlementWeekStart = ev.target.value || '';
      renderWeeklySettlementsView(container, zeroBannerHtml);
    });
    document.getElementById('btnSettlementToggleScope')?.addEventListener('click', () => {
      state.settlementWeekOnly = !state.settlementWeekOnly;
      renderWeeklySettlementsView(container, zeroBannerHtml);
    });
  } catch (err) {
    if (state.currentView !== 'weekly_settlements' || !state.user) return;
    container.innerHTML = `<div class="glass-panel">Lỗi tải đối soát: ${escapeHtml(err.message)}</div>`;
  }
}

function renderOrderHistoryHtml() {
  return `
    ${state.ordersWarning ? `<p class="tool-warning" role="status">${escapeHtml(state.ordersWarning)}</p>` : ''}
    <div class="glass-panel">
      <div class="panel-title-row" style="flex-wrap:wrap;gap:10px;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="panel-title-text">📄 Lịch sử đơn hàng gần nhất</span>
          <span class="tool-note">(Hiển thị tối đa ${MAX_VISIBLE_ORDERS} đơn gần nhất)</span>
          <button type="button" class="btn-frost btn-reload-orders" id="btnManualReloadOrders" ${state.ordersManualRefreshing || getOrdersManualCooldownLeftSec() > 0 ? 'disabled' : ''} title="Cập nhật dữ liệu đơn mới nhất từ nguồn (chống spam)">
            ${state.ordersManualRefreshing ? '⏳ Đang tải...' : getOrdersManualCooldownLeftSec() > 0 ? `⏳ Chờ ${getOrdersManualCooldownLeftSec()}s...` : '↻ Tải dữ liệu mới'}
          </button>
          ${state.lastOrdersSyncAt ? `<span class="tool-note" style="font-size:11px;">Cập nhật: ${escapeHtml(formatSyncTimeVi(state.lastOrdersSyncAt))}</span>` : ''}
        </div>
        <input type="text" id="histSearchInput" class="input-box" style="max-width:280px;" placeholder="🔍 Tìm tên khách, mã đơn, SUID..." value="${escapeHtml(state.orderSearch)}" />
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>KHÁCH HÀNG</th>
              <th>GÓI / VẬT PHẨM</th>
              <th>SỐ LƯỢNG</th>
              <th>GIÁ</th>
              <th>TIẾN ĐỘ</th>
              <th>TRẠNG THÁI</th>
              <th>BẬT/TẮT</th>
              <th>TẠO LÚC</th>
              <th>${state.user?.role === 'admin' ? 'LINK / THAO TÁC' : 'LINK THEO DÕI'}</th>
            </tr>
          </thead>
          <tbody id="histOrdersTbody">
            ${renderOrderHistoryTbodyHtml()}
          </tbody>
        </table>
      </div>
      ${renderOrderLimitNoticeHtml()}
    </div>
  `;
}

function renderOrderHistoryTbodyHtml() {
  const q = state.orderSearch.trim().toLowerCase();
  const list = state.orders.filter((o) => {
    if (!q) return true;
    return (
      String(o.customer?.nickname || '').toLowerCase().includes(q) ||
      String(o.customer?.suid || '').toLowerCase().includes(q) ||
      String(o.remoteOrderId || o.id).toLowerCase().includes(q)
    );
  }).slice(0, MAX_VISIBLE_ORDERS);
  const colSpan = 9;
  if (list.length === 0) {
    return `<tr><td colspan="${colSpan}" style="text-align:center;padding:28px;color:var(--color-fog-veil);">${state.loadingOrders ? '<span class="loading-inline"><span class="loading-dot"></span>Đang đồng bộ lịch sử đơn...</span>' : 'Không có dữ liệu'}</td></tr>`;
  }
  return list.map((o) => renderOrderTableRowHtml(o, true)).join('');
}

async function refreshOrderFilter(view, inputId) {
  if (state.currentView !== view) return;
  state.ordersDepth = 2;
  const search = state.orderSearch;
  const activeFilter = state.orderActiveFilter;
  const progressFilter = state.orderProgressFilter;
  await loadOrders();
  if (state.currentView !== view || state.orderSearch !== search || state.orderActiveFilter !== activeFilter || state.orderProgressFilter !== progressFilter) return;
  const container = document.getElementById('mainViewContainer');
  const tbody = view === 'order_history' ? document.getElementById('histOrdersTbody') : document.getElementById('catOrdersTbody');
  if (tbody && container) {
    tbody.innerHTML = view === 'order_history' ? renderOrderHistoryTbodyHtml() : renderCatOrdersTbodyHtml(view);
    bindOrderRowActionButtons();
    bindMoreOrders(container);
    return;
  }
  const hadFocus = document.activeElement?.id === inputId;
  const pos = document.activeElement?.selectionStart;
  renderCurrentView();
  if (hadFocus) {
    const input = document.getElementById(inputId);
    input?.focus();
    if (pos != null) { try { input?.setSelectionRange(pos, pos); } catch {} }
  }
}
let histFilterTimer = null;
function bindOrderHistoryEvents() {
  document.getElementById('btnManualReloadOrders')?.addEventListener('click', () => {
    handleManualOrdersReload('order_history');
  });
  const input = document.getElementById('histSearchInput');
  input?.addEventListener('input', (e) => {
    state.orderSearch = e.target.value;
    if (histFilterTimer && typeof clearTimeout === 'function') clearTimeout(histFilterTimer);
    histFilterTimer = setTimeout(() => refreshOrderFilter('order_history', 'histSearchInput'), 200);
  });
  bindOrderRowActionButtons();
}

// ============================================================================
// 6. ADMIN PAGE: TÙY CHỈNH GIÁ TỪNG DANH MỤC, GÓI & SẢN PHẨM (VNĐ + %)
// ============================================================================
const PRICING_CATEGORIES = [
  { key: 'fruit_coin', icon: '🪙', label: '01. Gói Xu Nông Trại', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 3000, 5000, 10000] },
  { key: 'fruit_by_fruit', icon: '🍎', label: '02. Trái cây lẻ & 19 Đột biến', unitHint: 'trái', isFruitUnit: true, stepFixed: 10, presetsFixed: [20, 40, 50, 100] },
  { key: 'buff_tim', icon: '🤍', label: '03. Gói Buff Tim', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 3000, 5000, 10000] },
  { key: 'buff_sao', icon: '☆', label: '04. Gói Buff Sao', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 5000, 10000, 20000] },
  { key: 'guestbook', icon: '📰', label: '05. Gói Bài viết lưu bút', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 5000, 10000] },
  { key: 'mail_gift', icon: '✉️', label: '06. Gói Quà thư', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 5000, 10000] },
  { key: 'farm_gift', icon: '🏪', label: '07. Gói Quà nông trại', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 5000, 10000] },
  { key: 'weather_buff', icon: '☁️', label: '08. Gói Buff Thời Tiết', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 5000, 10000] },
  { key: 'buff_luot_xem', icon: '👁️', label: '09. Tăng lượt xem hồ sơ', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 3000, 5000, 10000] },
  { key: 'buff_fan', icon: '👥', label: '10. Tăng Fan', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 3000, 5000, 10000] },
  { key: 'buff_buoc_chan', icon: '👣', label: '11. Tăng Bước Chân', unitHint: 'đơn', stepFixed: 1000, presetsFixed: [2000, 3000, 5000, 10000] },
];

function computePreviewSell(cost, mode, fixedVal, pctVal) {
  const c = Math.max(0, Number(cost || 0));
  if (mode === 'percent') {
    const p = Math.max(0, Math.min(500, Number(pctVal || 0)));
    return Math.max(c, Math.round(c * (100 + p) / 100));
  }
  return Math.max(c, Math.round(c + Math.max(0, Number(fixedVal || 0))));
}

function getCategorySampleItem(catKey, catalog) {
  if (!catalog) return null;
  if (catKey === 'fruit_by_fruit') {
    const f = (catalog.fruit_by_fruit || [])[0];
    if (!f) return null;
    return { name: `${f.name} (1 trái)`, cost: f._admin?.cost_unit_price ?? f.unit_price };
  }
  if (catKey === 'farm_gift' || catKey === 'mail_gift') {
    const g = (catalog[catKey] || [])[0];
    const p = g?.packages?.[0];
    if (!g || !p) return null;
    return { name: `${g.name} × ${formatNum(p.quantity)}`, cost: p._admin?.cost_effective ?? p.total_price };
  }
  const p = (catalog[catKey] || [])[0];
  if (!p) return null;
  const unit = catKey === 'fruit_coin' ? 'Xu' : STANDARD_PACKAGE_UNITS[catKey] || '';
  return { name: `Gói ${formatNum(p.quantity || p.coin_quantity)} ${unit}`, cost: p._admin?.cost_effective ?? p.total_price };
}

function getAllAdminFixedPackages(r) {
  if (r?.catalog?.pricing_packages) {
    const units = { fruit_coin: 'Xu', ...STANDARD_PACKAGE_UNITS };
    return r.catalog.pricing_packages.map(({ id, category, giftName, pkg }) => ({
      key: id, id: pkg.id, catKey: category, catLabel: VIEW_TITLES[category],
      name: giftName ? giftName + ' × ' + formatNum(pkg.quantity) : 'Gói ' + formatNum(pkg.quantity || pkg.coin_quantity) + ' ' + units[category],
      isOnSale: !!pkg.is_on_sale, costPrice: pkg._admin?.cost_effective ?? pkg.total_price,
      costOriginal: pkg._admin?.cost_original ?? pkg.total_price, sellPrice: pkg.total_price,
      profit: pkg._admin?.profit ?? 0, hasOverride: !!pkg._admin?.has_custom_override,
    }));
  }
  const fixedPackages = [];
  const pushPkgs = (arr, catKey, catLabel, unitLabel) => {
    for (const p of arr || []) {
      fixedPackages.push({
        key: `${catKey}:${p.id}`,
        catKey,
        catLabel,
        id: p.id,
        name: `Gói ${formatNum(p.quantity || p.coin_quantity)} ${unitLabel}`,
        isOnSale: !!p.is_on_sale,
        costPrice: p._admin?.cost_effective ?? p.total_price,
        costOriginal: p._admin?.cost_original ?? p._admin?.cost_effective ?? p.total_price,
        sellPrice: p.total_price,
        profit: p._admin?.profit ?? 0,
        hasOverride: p._admin?.has_custom_override ?? false,
      });
    }
  };
  pushPkgs(r?.catalog?.fruit_coin, 'fruit_coin', 'Xu Nông Trại', 'Xu');
  pushPkgs(r?.catalog?.buff_tim, 'buff_tim', 'Buff Tim', 'Tim');
  pushPkgs(r?.catalog?.buff_luot_xem, 'buff_luot_xem', 'Tăng lượt xem hồ sơ', 'lượt xem');
  pushPkgs(r?.catalog?.buff_fan, 'buff_fan', 'Tăng Fan', 'Fan');
  pushPkgs(r?.catalog?.buff_buoc_chan, 'buff_buoc_chan', 'Tăng Bước Chân', 'Bước chân');
  pushPkgs(r?.catalog?.buff_sao, 'buff_sao', 'Buff Sao', 'Sao');
  pushPkgs(r?.catalog?.guestbook, 'guestbook', 'Bài Viết', 'Bài viết');
  pushPkgs(r?.catalog?.weather_buff, 'weather_buff', 'Buff Thời Tiết', 'Lần');
  for (const [catKey, catLabel] of [['farm_gift', 'Quà nông trại'], ['mail_gift', 'Quà thư']]) {
    for (const g of r?.catalog?.[catKey] || []) {
      for (const p of g.packages || []) {
        fixedPackages.push({
          key: `${catKey}:${p.id}`,
          catKey,
          catLabel,
          id: p.id,
          name: `${g.name} × ${formatNum(p.quantity)}`,
          isOnSale: !!p.is_on_sale,
          costPrice: p._admin?.cost_effective ?? p.total_price,
          costOriginal: p._admin?.cost_original ?? p._admin?.cost_effective ?? p.total_price,
          sellPrice: p.total_price,
          profit: p._admin?.profit ?? 0,
          hasOverride: p._admin?.has_custom_override ?? false,
        });
      }
    }
  }
  return fixedPackages;
}

function adminPricingCatalog() {
  return state.pricingCatalog || (state.pricingCtvId || state.pricingLoading ? null : state.catalogData);
}

let pricingLoadVersion = 0;
async function loadCtvPricing(ctvId, refresh = false, { silent = false } = {}) {
  const version = ++pricingLoadVersion;
  state.pricingLoading = true;
  state.pricingLoadError = '';
  if (!silent) {
    state.pricingCatalog = null;
    if (state.currentView === 'admin_pricing') renderCurrentView();
  }
  try {
    const qs = new URLSearchParams({ paged: '1', pricingTab: state.adminPricingTab, pkgCat: state.adminPkgCatFilter });
    if (state.adminPricingTab === 'fruits') {
      qs.set('scope', 'fruit_by_fruit');
      qs.set('q', state.adminFruitSearch.trim());
      if (state.adminFruitFilter === 'custom') qs.set('custom', '1');
    }
    if (ctvId) qs.set('ctvId', ctvId);
    if (refresh) qs.set('refresh', '1');
    const result = await apiFetch('/api/catalog?' + qs, 'GET', null, 6500);
    if (version === pricingLoadVersion && ctvId === state.pricingCtvId) {
      state.pricingCatalog = result;
    }
  } catch (err) {
    if (version === pricingLoadVersion && ctvId === state.pricingCtvId) state.pricingLoadError = err.message;
  } finally {
    if (version === pricingLoadVersion) state.pricingLoading = false;
  }
  if (version === pricingLoadVersion && state.currentView === 'admin_pricing') renderCurrentView();
}

function renderAdminPricingPageHtml() {
  const r = adminPricingCatalog();
  const adm = state.adminOverview;
  const personal = Boolean(state.pricingCtvId);
  const ctvs = (adm?.ctvs || []).filter(u => !u.archivedAt);
  const missingCtv = personal && !ctvs.some(u => u.id === state.pricingCtvId);
  const selector = `<div style="margin-bottom:16px;">
    <label for="pricingCtvSelect">Áp dụng bảng giá cho</label>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;">
      <select class="input-box" id="pricingCtvSelect" style="max-width:360px;">
        <option value="">Bảng giá chung</option>
        ${missingCtv ? '<option selected disabled>CTV không còn trong danh sách</option>' : ''}
        ${ctvs.map(u => `<option value="${escapeHtml(u.id)}" ${u.id === state.pricingCtvId ? 'selected' : ''}>${escapeHtml(u.name)} (@${escapeHtml(u.username)})</option>`).join('')}
      </select>
      ${moreButton(adm, 'ctvs', 'Tải thêm CTV', 'list-more list-more-inline')}
    </div>
  </div>`;
  if (missingCtv) return `<div class="glass-panel">${selector}</div>`;
  if (state.pricingLoadError || (!r && (personal || state.pricingLoading))) {
    return `<div class="glass-panel">${selector}<div role="status" class="tool-note">${escapeHtml(state.pricingLoadError || (personal ? 'Đang tải bảng giá CTV…' : 'Đang tải bảng giá sản phẩm…'))}</div>
      ${state.pricingLoadError ? '<button type="button" class="btn-frost" id="btnRefreshAdminPricing" style="margin-top:10px;">Thử lại</button>' : ''}</div>`;
  }
  const fruits = r?.catalog?.fruit_by_fruit || [];
  const defaultFruitMarkup = adm?.settings?.defaultFruitUnitMarkup ?? 40;
  const cm = adm?.settings?.categoryMarkups || {};
  const modes = adm?.settings?.categoryMarkupModes || {};
  const percents = adm?.settings?.categoryMarkupPercents || {};
  const pkgOverrides = adm?.settings?.packagePriceOverrides || {};
  const fruitOverrideCount = r?.fruitCounts?.custom ?? (personal ? fruits.filter(f => f._admin?.has_custom_override).length : Object.keys(adm?.settings?.fruitUnitPrices || {}).length);
  const sysStatus = r?.systemStatus || {};

  const fixedPackages = getAllAdminFixedPackages(r);
  const filteredPackages = state.adminPkgCatFilter === 'all'
    ? fixedPackages
    : fixedPackages.filter((p) => p.catKey === state.adminPkgCatFilter);

  const qFruit = state.adminFruitSearch.trim().toLowerCase();
  const filteredFruits = fruits.filter((f) => {
    if (state.adminFruitFilter === 'custom' && !f._admin?.has_custom_override) return false;
    if (qFruit && !f.name.toLowerCase().includes(qFruit)) return false;
    return true;
  });

  const fruitMode = modes.fruit_by_fruit === 'percent' ? 'percent' : 'fixed';
  const fruitPercent = Number(percents.fruit_by_fruit ?? 0);
  const syncedText = r?.syncedAt
    ? new Date(r.syncedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'Chưa đồng bộ';

  const pkgCatCounts = { ...r?.packageCounts };
  if (!r?.packageCounts) for (const p of fixedPackages) pkgCatCounts[p.catKey] = (pkgCatCounts[p.catKey] || 0) + 1;
  pkgCatCounts.all = Object.values(pkgCatCounts).reduce((sum, n) => sum + n, 0);

  return `
    <div class="glass-panel">
      <div class="panel-title-row">
        <div>
          <span class="panel-title-text">🏷️ Tùy chỉnh Giá bán CTV cho từng Danh mục & Sản phẩm</span>
          <div style="font-size:12px;color:var(--color-fog-veil);margin-top:4px;">
            ${personal ? 'CTV dùng giá sản phẩm riêng trước, sau đó đến giá danh mục riêng. Các mục còn lại dùng bảng giá chung.' : `Đồng bộ nguồn API lúc <strong style="color:#236f60;">${escapeHtml(syncedText)}</strong> · Hỗ trợ chỉnh <strong>+VNĐ (thủ công)</strong> hoặc <strong>+% (phần trăm)</strong> cho từng danh mục và từng gói riêng lẻ.`}
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-frost" id="btnRefreshAdminPricing">↻ Làm mới giá nguồn</button>
          <button type="button" class="btn-violet" id="btnSaveAllAdminPricing">
            💾 Cập nhật tất cả thay đổi
          </button>
        </div>
      </div>

      ${selector}
      <!-- Sub-navigation tabs -->
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:18px;">
        <button type="button" class="btn-frost ${state.adminPricingTab === 'categories' ? 'is-active' : ''}" data-adm-ptab="categories">
          ⚙️ 1. Chỉnh giá từng Danh mục (VNĐ / %) — ${PRICING_CATEGORIES.length} danh mục
        </button>
        <button type="button" class="btn-frost ${state.adminPricingTab === 'packages' ? 'is-active' : ''}" data-adm-ptab="packages">
          📦 2. Chỉnh từng gói cố định${r?.packageCounts ? ` (${pkgCatCounts.all} gói)` : ''}
        </button>
        <button type="button" class="btn-frost ${state.adminPricingTab === 'fruits' ? 'is-active' : ''}" data-adm-ptab="fruits">
          🍎 3. Chỉnh từng loại Trái cây & 19 Đột biến${(r?.fruitCounts?.all ?? (state.adminPricingTab === 'fruits' ? r?.pageInfo?.fruit_by_fruit?.total : null)) != null ? ` (${r?.fruitCounts?.all ?? r?.pageInfo?.fruit_by_fruit?.total} loại)` : ''}
        </button>
      </div>

      ${
        state.adminPricingTab === 'categories'
          ? `
        <div class="pricing-cat-grid">
          ${PRICING_CATEGORIES.map((cat) => {
            const rule = r?.categoryPricing?.[cat.key];
            const mode = rule?.mode ?? (modes[cat.key] === 'percent' ? 'percent' : 'fixed');
            const fixedVal = rule?.fixed ?? (cat.isFruitUnit ? defaultFruitMarkup : Number(cm[cat.key] ?? 5000));
            const pctVal = rule?.percent ?? Number(percents[cat.key] ?? 0);
            const orderFeeVal = rule?.orderFee ?? Number(cm.fruit_by_fruit ?? 0);
            const isWorking = !!sysStatus[cat.key];
            const overrideCount = rule?.productCount ?? (cat.isFruitUnit
              ? fruitOverrideCount
              : Object.keys(pkgOverrides).filter((k) => k.startsWith(`${cat.key}:`)).length);
            const sample = getCategorySampleItem(cat.key, r?.catalog);
            const sampleSell = sample ? computePreviewSell(sample.cost, mode, fixedVal, pctVal) : 0;
            const sampleProfit = sample ? sampleSell - sample.cost : 0;

            return `
              <div class="pricing-cat-card" data-cat-card="${cat.key}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <strong style="color:var(--color-pure-white);font-size:14px;">${cat.icon} ${escapeHtml(cat.label)}</strong>
                  <span class="system-status-chip ${isWorking ? 'is-working' : 'is-not-working'}" style="font-size:11px;padding:2px 8px;">
                    ● ${isWorking ? 'Hoạt động' : 'Tạm ngưng'}
                  </span>
                </div>

                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <div class="pricing-mode-switch">
                    <button type="button" class="pricing-mode-btn ${mode === 'fixed' ? 'is-active' : ''}" data-cat-mode-btn="${cat.key}" data-mode="fixed">+VNĐ thủ công</button>
                    <button type="button" class="pricing-mode-btn ${mode === 'percent' ? 'is-active' : ''}" data-cat-mode-btn="${cat.key}" data-mode="percent">+% Phần trăm</button>
                  </div>
                  ${personal ? `<span class="badge-tag ${rule?.personal ? 'amber' : 'green'}">${rule?.personal ? 'Danh mục riêng' : 'Theo bảng giá chung'}</span>` : overrideCount > 0 ? `<span class="badge-tag amber">${overrideCount} giá riêng</span>` : `<span class="badge-tag green">Tự động</span>`}
                </div>

                <div data-cat-fixed-wrap="${cat.key}" style="display:${mode === 'fixed' ? 'flex' : 'none'};flex-direction:column;gap:8px;">
                  <div style="display:flex;align-items:center;gap:8px;">
                    <input type="number" id="admCatFixed_${cat.key}" class="input-box adm-cat-fixed-input" data-cat-key="${cat.key}" value="${fixedVal}" step="${cat.stepFixed}" min="0" />
                    <span style="font-size:12px;color:var(--color-moon-mist);white-space:nowrap;">đ / ${cat.unitHint}</span>
                  </div>
                  <div class="pricing-preset-row">
                    ${cat.presetsFixed.map((v) => `<button type="button" class="pricing-preset-chip" data-preset-cat="${cat.key}" data-preset-mode="fixed" data-preset-val="${v}">+${formatVnd(v)}</button>`).join('')}
                  </div>
                </div>

                <div data-cat-percent-wrap="${cat.key}" style="display:${mode === 'percent' ? 'flex' : 'none'};flex-direction:column;gap:8px;">
                  <div style="display:flex;align-items:center;gap:8px;">
                    <input type="number" id="admCatPct_${cat.key}" class="input-box adm-cat-pct-input" data-cat-key="${cat.key}" value="${pctVal}" step="0.01" min="0" max="500" />
                    <span style="font-size:12px;color:var(--color-moon-mist);white-space:nowrap;">% trên giá gốc</span>
                  </div>
                  <div class="pricing-preset-row">
                    ${[5, 10, 15, 20, 30, 50].map((v) => `<button type="button" class="pricing-preset-chip" data-preset-cat="${cat.key}" data-preset-mode="percent" data-preset-val="${v}">+${v}%</button>`).join('')}
                  </div>
                </div>

                ${
                  cat.isFruitUnit
                    ? `
                  <div style="display:flex;align-items:center;gap:8px;padding-top:4px;border-top:1px solid rgba(186,215,247,0.08);">
                    <label style="font-size:11.5px;color:var(--color-fog-veil);white-space:nowrap;" for="admCatFruitOrderFee">Phí cố định / đơn:</label>
                    <input type="number" id="admCatFruitOrderFee" class="input-box" style="max-width:120px;padding:6px 10px;" value="${orderFeeVal}" step="1000" min="0" />
                    <span style="font-size:11.5px;color:var(--color-fog-veil);">đ</span>
                  </div>
                `
                    : ''
                }

                <div class="pricing-preview-line" id="admCatPreview_${cat.key}" data-sample-name="${escapeHtml(sample?.name || '')}" data-sample-cost="${sample?.cost || 0}">
                  ${
                    sample
                      ? `VD: <strong>${escapeHtml(sample.name)}</strong> · gốc ${formatVnd(sample.cost)} → bán CTV <strong style="color:#236f60;">${formatVnd(sampleSell)}</strong> <span style="color:#28754e;">(+${formatVnd(sampleProfit)})</span>`
                      : `Hiện nguồn chưa mở gói mẫu cho danh mục này; mức cộng sẽ tự áp dụng ngay khi nguồn mở bán.`
                  }
                </div>

                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:4px;flex-wrap:wrap;">
                  ${
                    overrideCount > 0
                      ? `<label style="display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:#895d0a;cursor:pointer;">
                          <input type="checkbox" id="admCatApplyOvr_${cat.key}" ${personal ? '' : 'checked'} />
                          <span>Áp dụng luôn cho ${overrideCount} giá riêng</span>
                        </label>`
                      : `<span style="font-size:11px;color:var(--color-fog-veil);">Tất cả đang chạy tự động</span>`
                  }
                  <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                    ${rule?.personal ? `<button type="button" class="btn-frost" style="padding:5px 8px;font-size:11px;" data-inherit-category="${cat.key}">Dùng lại giá danh mục chung</button>` : ''}
                    ${overrideCount > 0 ? `<button type="button" class="btn-frost" style="padding:5px 8px;font-size:11px;" data-reset-cat-overrides="${cat.key}">↺ Gỡ giá riêng</button>` : ''}
                    <button type="button" class="btn-violet" style="padding:6px 14px;font-size:12px;" data-save-single-cat="${cat.key}">
                      ✓ Cập nhật
                    </button>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <div style="display:flex;justify-content:flex-end;margin-top:16px;">
          <button type="button" class="btn-violet" id="btnSaveAllCatsBottom">${personal ? 'Lưu các danh mục đã chỉnh' : `💾 Cập nhật tất cả ${PRICING_CATEGORIES.length} danh mục`}</button>
        </div>
      `
          : state.adminPricingTab === 'packages'
          ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
          ${[
            ['all', 'Tất cả'],
            ['fruit_coin', '🪙 Xu Nông Trại'],
            ['buff_tim', '🤍 Buff Tim'],
            ['buff_luot_xem', '👁️ Tăng lượt xem hồ sơ'],
            ['buff_fan', '👥 Tăng Fan'],
            ['buff_buoc_chan', '👣 Tăng Bước Chân'],
            ['buff_sao', '☆ Buff Sao'],
            ['guestbook', '📰 Bài Viết'],
            ['weather_buff', '☁️ Buff Thời Tiết'],
            ['farm_gift', '🏪 Quà nông trại'],
            ['mail_gift', '✉️ Quà thư'],
          ]
            .map(
              ([k, label]) => `
            <button type="button" class="btn-frost ${state.adminPkgCatFilter === k ? 'is-active' : ''}" style="padding:6px 12px;font-size:12px;" data-adm-pkg-filter="${k}">
              ${label} (${pkgCatCounts[k] || 0})
            </button>
          `
            )
            .join('')}
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>DANH MỤC</th>
                <th>TÊN GÓI DỊCH VỤ</th>
                <th>GIÁ GỐC NGUỒN</th>
                <th>GIÁ BÁN CHO CTV (VNĐ)</th>
                <th>LÃI ADMIN / ĐƠN</th>
                <th>CẬP NHẬT</th>
              </tr>
            </thead>
            <tbody>
              ${
                filteredPackages.length === 0
                  ? `<tr><td colspan="6" style="text-align:center;padding:28px;color:var(--color-fog-veil);">Hiện nguồn API chưa mở gói nào cho danh mục này.</td></tr>`
                  : filteredPackages
                      .map((p) => {
                        const pctProfit = p.costPrice > 0 ? Math.round((p.profit / p.costPrice) * 100) : 0;
                        return `
                <tr>
                  <td><span class="badge-tag violet">${escapeHtml(p.catLabel)}</span></td>
                  <td>
                    <strong style="color:var(--color-pure-white);">${escapeHtml(p.name)}</strong>
                    ${p.isOnSale ? `<span class="badge-tag amber" style="margin-left:6px;">Sale</span>` : ''}
                    <div style="font-size:10.5px;color:${p.hasOverride ? '#895d0a' : '#236f60'};margin-top:2px;">
                      ${p.hasOverride ? 'Giá cố định riêng' : personal ? (r.categoryPricing?.[p.catKey]?.personal ? 'Theo danh mục riêng' : 'Theo bảng giá chung') : modes[p.catKey] === 'percent' ? `Tự động (+${percents[p.catKey] ?? 0}%)` : `Tự động (+${formatVnd(cm[p.catKey] ?? 5000)})`}
                    </div>
                  </td>
                  <td>
                    <strong>${formatVnd(p.costPrice)}</strong>
                    ${p.isOnSale && p.costOriginal > p.costPrice ? `<div style="font-size:11px;text-decoration:line-through;color:var(--color-fog-veil);">${formatVnd(p.costOriginal)}</div>` : ''}
                  </td>
                  <td style="min-width:170px;max-width:210px;">
                    <input
                      type="number"
                      class="input-box adm-pkg-override-input"
                      data-pkg-key="${p.key}"
                      data-cost="${p.costPrice}"
                      data-has-override="${p.hasOverride ? '1' : '0'}"
                      value="${p.sellPrice}"
                      step="1000"
                      min="0"
                    />
                  </td>
                  <td>
                    <span class="badge-tag ${p.profit >= 0 ? 'green' : 'red'}" id="admPkgProfit_${p.key.replace(':', '_')}">
                      ${p.profit >= 0 ? `+${formatVnd(p.profit)}` : formatVnd(p.profit)} (${pctProfit >= 0 ? `+${pctProfit}%` : `${pctProfit}%`})
                    </span>
                  </td>
                  <td>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button type="button" class="btn-violet" style="padding:5px 12px;font-size:11.5px;" data-save-pkg-row="${p.key}">✓ Cập nhật</button>
                      ${p.hasOverride ? `<button type="button" class="btn-frost" style="padding:5px 10px;font-size:11px;" data-reset-pkg-override="${p.key}">↺ Tự động</button>` : ''}
                    </div>
                  </td>
                </tr>
              `;
                      })
                      .join('')
              }
            </tbody>
          </table>
        </div>
      `
          : `
        <div style="background:rgba(102,58,243,0.12);padding:14px 16px;border-radius:10px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
          ${personal ? '' : `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span style="font-size:13px;color:var(--color-pure-white);font-weight:600;">Mức chung cho trái chưa chỉnh riêng:</span>
            <div class="pricing-mode-switch">
              <button type="button" class="pricing-mode-btn ${fruitMode === 'fixed' ? 'is-active' : ''}" id="btnFruitBarModeFixed">+VNĐ/trái</button>
              <button type="button" class="pricing-mode-btn ${fruitMode === 'percent' ? 'is-active' : ''}" id="btnFruitBarModePct">+%</button>
            </div>
            <input type="number" id="admFruitGeneralValInput" class="input-box" style="width:110px;" value="${fruitMode === 'percent' ? fruitPercent : defaultFruitMarkup}" step="${fruitMode === 'percent' ? 1 : 10}" min="0" max="${fruitMode === 'percent' ? 500 : 1000000}" />
            <span id="admFruitGeneralUnit" style="font-size:12px;color:var(--color-moon-mist);">${fruitMode === 'percent' ? '%' : 'đ / trái'}</span>
            ${
              fruitOverrideCount > 0
                ? `<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#895d0a;cursor:pointer;">
                    <input type="checkbox" id="admFruitApplyAllOverrides" checked />
                    <span>Áp dụng luôn cho ${fruitOverrideCount} trái đang đặt giá riêng</span>
                  </label>`
                : ''
            }
            <button type="button" class="btn-violet" id="btnSaveFruitGeneral" style="padding:7px 14px;font-size:12px;">✓ Cập nhật mức chung</button>
          </div>`}
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <select id="admFruitFilterSelect" class="input-box" style="width:auto;">
              <option value="all" ${state.adminFruitFilter === 'all' ? 'selected' : ''}>Tất cả (${r?.fruitCounts?.all ?? fruits.length})</option>
              <option value="custom" ${state.adminFruitFilter === 'custom' ? 'selected' : ''}>Đang đặt giá riêng (${fruitOverrideCount})</option>
            </select>
            <input type="text" id="admFruitSearchInput" class="input-box" style="width:230px;" placeholder="🔍 Tìm trái cây: Nhân sâm..." value="${escapeHtml(state.adminFruitSearch)}" />
          </div>
        </div>

        <div class="table-wrap" style="max-height:540px;overflow-y:auto;">
          <table class="data-table">
            <thead>
              <tr>
                <th>TRÁI CÂY</th>
                <th>TỒN KHO</th>
                <th>GIÁ GỐC NGUỒN</th>
                <th>GIÁ BÁN CHO CTV (VNĐ)</th>
                <th>LÃI ADMIN / TRÁI</th>
                <th>CẬP NHẬT / 19 ĐỘT BIẾN</th>
              </tr>
            </thead>
            <tbody id="admFruitTbody">
              ${renderAdminFruitRowsHtml(filteredFruits)}
            </tbody>
          </table>
        </div>
      `
      }
      ${moreButton(r, state.adminPricingTab === 'fruits' ? 'fruit_by_fruit' : 'pricing_packages')}
    </div>
  `;
}

function renderAdminFruitRowsHtml(fruits) {
  const adm = state.adminOverview;
  const fruitMode = adm?.settings?.categoryMarkupModes?.fruit_by_fruit === 'percent' ? 'percent' : 'fixed';
  const fruitPct = Number(adm?.settings?.categoryMarkupPercents?.fruit_by_fruit ?? 0);
  const defMk = Number(adm?.settings?.defaultFruitUnitMarkup ?? 40);

  if (fruits.length === 0) {
    return `<tr><td colspan="6" style="text-align:center;padding:28px;color:var(--color-fog-veil);">Không tìm thấy trái cây phù hợp.</td></tr>`;
  }

  return fruits
    .map((f) => {
      const cost = f._admin?.cost_unit_price ?? 0;
      const sell = f.unit_price;
      const profit = sell - cost;
      const pctProf = cost > 0 ? Math.round((profit / cost) * 100) : 0;
      const hasOverride = !!f._admin?.has_custom_override;
      return `
        <tr>
          <td>
            <div style="display:flex;align-items:center;gap:10px;">
              ${f.icon ? `<img src="${escapeHtml(f.icon)}" loading="lazy" decoding="async" style="width:30px;height:30px;object-fit:contain;" alt="" />` : '🍎'}
              <div>
                <strong style="color:var(--color-pure-white);">${escapeHtml(f.name)}</strong>
                <div style="font-size:10.5px;color:${hasOverride ? '#895d0a' : '#236f60'};">
                  ${hasOverride ? 'Giá cố định riêng' : state.pricingCtvId ? (state.pricingCatalog?.categoryPricing?.fruit_by_fruit?.personal ? 'Theo danh mục riêng' : 'Theo bảng giá chung') : fruitMode === 'percent' ? `Tự động (+${fruitPct}%)` : `Tự động (+${formatVnd(defMk)})`}
                </div>
              </div>
            </div>
          </td>
          <td>${formatNum(f.stock_quantity)} trái</td>
          <td><strong style="color:var(--color-moon-mist);">${formatVnd(cost)}</strong></td>
          <td style="min-width:140px;max-width:170px;">
            <input
              type="number"
              class="input-box adm-fruit-unit-input"
              data-fruit-id="${f.id}"
              data-cost="${cost}"
              data-has-override="${hasOverride ? '1' : '0'}"
              value="${sell}"
              step="10"
              min="0"
            />
          </td>
          <td>
            <span class="badge-tag ${profit >= 0 ? 'green' : 'red'}" id="admFruitProfit_${f.id}">
              ${profit >= 0 ? `+${formatVnd(profit)}` : formatVnd(profit)} (${pctProf >= 0 ? `+${pctProf}%` : `${pctProf}%`})
            </span>
          </td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn-violet" style="padding:5px 10px;font-size:11px;" data-save-fruit-row="${f.id}">✓ Cập nhật</button>
              ${hasOverride ? `<button type="button" class="btn-frost" style="padding:5px 8px;font-size:11px;" data-reset-fruit-override="${f.id}">↺ Tự động</button>` : ''}
              <button type="button" class="btn-frost" style="padding:5px 9px;font-size:11px;" data-open-mut-pricing="${f.id}">
                19 đột biến
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

async function savePricingSettingsAndReload(payload, successMsg) {
  const ctvId = state.pricingCtvId;
  if (ctvId) {
    await apiFetch('/api/admin/ctv/' + encodeURIComponent(ctvId) + '/pricing', 'PUT', payload);
    const ctv = state.adminOverview?.ctvs?.find(u => u.id === ctvId);
    showToast('Đã lưu bảng giá của ' + (ctv?.username || 'CTV') + '.');
    if (ctvId === state.pricingCtvId) await loadCtvPricing(ctvId);
    return;
  }
  const r = await apiFetch('/api/admin/settings', 'PUT', payload);
  showToast(successMsg || r.message || 'Đã cập nhật bảng giá thành công!');
  await Promise.all([loadCtvPricing('', true), loadAdminOverview()]);
  renderCurrentView();
}

function bindAdminFruitRowEvents() {
  document.querySelectorAll('.adm-fruit-unit-input').forEach((inp) => {
    inp.addEventListener('input', () => {
      inp.dataset.dirty = '1';
      const fid = inp.dataset.fruitId;
      const cost = Number(inp.dataset.cost || 0);
      const sell = Number(inp.value || 0);
      const prof = sell - cost;
      const pctProf = cost > 0 ? Math.round((prof / cost) * 100) : 0;
      const badge = document.getElementById(`admFruitProfit_${fid}`);
      if (badge) {
        badge.textContent = `${prof >= 0 ? `+${formatVnd(prof)}` : formatVnd(prof)} (${pctProf >= 0 ? `+${pctProf}%` : `${pctProf}%`})`;
        badge.className = `badge-tag ${prof >= 0 ? 'green' : 'red'}`;
      }
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.querySelector(`[data-save-fruit-row="${inp.dataset.fruitId}"]`)?.click();
      }
    });
  });

  document.querySelectorAll('[data-save-fruit-row]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fid = btn.dataset.saveFruitRow;
      const inp = document.querySelector(`.adm-fruit-unit-input[data-fruit-id="${fid}"]`);
      if (!inp) return;
      const val = Number(inp.value);
      const cost = Number(inp.dataset.cost || 0);
      if (!Number.isFinite(val) || val < 0) {
        showToast('Giá bán phải là số nguyên không âm.');
        return;
      }
      if (val < cost) {
        showToast(`Lưu ý: Giá nhập (${formatVnd(val)}) thấp hơn giá gốc (${formatVnd(cost)}) — hệ thống tự giữ tối thiểu bằng giá gốc.`);
      }
      btn.disabled = true;
      btn.textContent = 'Đang lưu...';
      try {
        await savePricingSettingsAndReload({ fruitUnitPrices: { [fid]: Math.round(val) } }, 'Đã cập nhật giá bán trái cây!');
      } catch (err) {
        showToast(`Lỗi: ${err.message}`);
        btn.disabled = false;
        btn.textContent = '✓ Cập nhật';
      }
    });
  });

  document.querySelectorAll('[data-reset-fruit-override]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const fid = btn.dataset.resetFruitOverride;
      btn.disabled = true;
      try {
        await savePricingSettingsAndReload({ fruitUnitPrices: { [fid]: null } }, 'Đã đưa giá trái cây về chế độ tự động!');
      } catch (err) {
        showToast(`Lỗi: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  document.querySelectorAll('[data-open-mut-pricing]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openAdminMutationPricingModal(Number(btn.dataset.openMutPricing));
    });
  });
}

function updateCategoryCardPreview(catKey) {
  const card = document.querySelector(`[data-cat-card="${catKey}"]`);
  const previewEl = document.getElementById(`admCatPreview_${catKey}`);
  if (!card || !previewEl) return;
  const sampleName = previewEl.dataset.sampleName;
  const sampleCost = Number(previewEl.dataset.sampleCost || 0);
  if (!sampleName) return;
  const activeModeBtn = card.querySelector('.pricing-mode-btn.is-active');
  const mode = activeModeBtn?.dataset.mode === 'percent' ? 'percent' : 'fixed';
  const fixedVal = Number(document.getElementById(`admCatFixed_${catKey}`)?.value || 0);
  const pctVal = Number(document.getElementById(`admCatPct_${catKey}`)?.value || 0);
  const sell = computePreviewSell(sampleCost, mode, fixedVal, pctVal);
  const profit = sell - sampleCost;
  previewEl.innerHTML = `VD: <strong>${escapeHtml(sampleName)}</strong> · gốc ${formatVnd(sampleCost)} → bán CTV <strong style="color:#236f60;">${formatVnd(sell)}</strong> <span style="color:#28754e;">(+${formatVnd(profit)})</span>`;
}

function buildCategoryPayload(catKey) {
  const card = document.querySelector(`[data-cat-card="${catKey}"]`);
  if (!card) return null;
  const mode = card.querySelector('.pricing-mode-btn.is-active')?.dataset.mode === 'percent' ? 'percent' : 'fixed';
  const applyOvr = document.getElementById(`admCatApplyOvr_${catKey}`);
  if (state.pricingCtvId) {
    const fixed = document.getElementById(`admCatFixed_${catKey}`).valueAsNumber;
    const percent = document.getElementById(`admCatPct_${catKey}`).valueAsNumber;
    const rule = { mode, fixed, percent };
    if (catKey === 'fruit_by_fruit') rule.orderFee = document.getElementById('admCatFruitOrderFee').valueAsNumber;
    const amounts = catKey === 'fruit_by_fruit' ? [fixed, rule.orderFee] : [fixed];
    if (amounts.some(v => !Number.isSafeInteger(v) || v < 0 || v > 1e12) ||
        !Number.isFinite(percent) || percent < 0 || percent > 500 || Math.round(percent * 100) / 100 !== percent) {
      showToast('Nhập mức cộng và phí bằng số nguyên không âm. Phần trăm từ 0 đến 500%, tối đa 2 chữ số thập phân.');
      return null;
    }
    return { categoryRules: { [catKey]: rule }, ...(applyOvr?.checked && { resetCategoryOverrides: [catKey] }) };
  }
  const fixedVal = Math.max(0, Math.round(Number(document.getElementById(`admCatFixed_${catKey}`)?.value || 0)));
  const pctVal = Math.max(0, Math.min(500, Number(document.getElementById(`admCatPct_${catKey}`)?.value || 0)));
  const payload = {
    categoryMarkupModes: { [catKey]: mode },
    categoryMarkupPercents: { [catKey]: pctVal },
  };
  if (catKey === 'fruit_by_fruit') {
    payload.defaultFruitUnitMarkup = fixedVal;
    const feeEl = document.getElementById('admCatFruitOrderFee');
    if (feeEl) payload.categoryMarkups = { fruit_by_fruit: Math.max(0, Math.round(Number(feeEl.value || 0))) };
  } else {
    payload.categoryMarkups = { [catKey]: fixedVal };
  }
  if (applyOvr && applyOvr.checked) {
    payload.resetCategoryOverrides = [catKey];
  }
  return payload;
}

function renderPricingKeepingDrafts() {
  const inputs = Array.from(document.querySelectorAll('input[data-dirty="1"], [data-cat-card][data-dirty="1"] input'));
  const drafts = inputs.map(input => ({
    id: input.id, pkg: input.dataset.pkgKey, fruit: input.dataset.fruitId, value: input.value
  }));
  renderCurrentView();
  for (const draft of drafts) {
    const input = draft.id ? document.getElementById(draft.id) : Array.from(document.querySelectorAll('.adm-pkg-override-input, .adm-fruit-unit-input'))
      .find(el => draft.pkg ? el.dataset.pkgKey === draft.pkg : draft.fruit && el.dataset.fruitId === draft.fruit);
    if (input) { input.value = draft.value; input.dispatchEvent(new Event('input', { bubbles: true })); }
  }
}

let admFruitSearchTimer = null;
function bindAdminPricingEvents() {
  bindMore(document.getElementById('mainViewContainer'), state.adminOverview, renderPricingKeepingDrafts);
  bindMore(document.getElementById('mainViewContainer'), adminPricingCatalog(), renderPricingKeepingDrafts);
  document.getElementById('pricingCtvSelect')?.addEventListener('change', e => {
    const select = e.currentTarget;
    if (select.closest('.glass-panel')?.querySelector('[data-dirty="1"]') && !window.confirm('Bỏ thay đổi chưa lưu để chuyển bảng giá?')) {
      select.value = state.pricingCtvId;
      return;
    }
    state.pricingCtvId = select.value;
    loadCtvPricing(select.value);
  });
  document.getElementById('btnRefreshAdminPricing')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnRefreshAdminPricing');
    if (btn) { btn.disabled = true; btn.textContent = '↻ Đang tải...'; }
    showToast('Đang tải giá gốc mới nhất từ nguồn API...');
    await Promise.all([loadCtvPricing(state.pricingCtvId, true), loadAdminOverview()]);
    renderCurrentView();
  });

  document.querySelectorAll('[data-adm-ptab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.adminPricingTab = btn.dataset.admPtab;
      loadCtvPricing(state.pricingCtvId);
    });
  });

  // --- TAB 1: CATEGORY PRICING (FIXED VNĐ + PERCENT %) ---
  document.querySelectorAll('[data-cat-card]').forEach(card => {
    card.addEventListener('input', () => { card.dataset.dirty = '1'; });
  });
  document.querySelectorAll('[data-inherit-category]').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await savePricingSettingsAndReload({ categoryRules: { [btn.dataset.inheritCategory]: null } });
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
      }
    });
  });
  document.querySelectorAll('[data-cat-mode-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const catKey = btn.dataset.catModeBtn;
      const mode = btn.dataset.mode;
      const card = document.querySelector(`[data-cat-card="${catKey}"]`);
      if (!card) return;
      card.dataset.dirty = '1';
      card.querySelectorAll('[data-cat-mode-btn]').forEach((b) => b.classList.toggle('is-active', b.dataset.mode === mode));
      const fWrap = card.querySelector(`[data-cat-fixed-wrap="${catKey}"]`);
      const pWrap = card.querySelector(`[data-cat-percent-wrap="${catKey}"]`);
      if (fWrap) fWrap.style.display = mode === 'fixed' ? 'flex' : 'none';
      if (pWrap) pWrap.style.display = mode === 'percent' ? 'flex' : 'none';
      updateCategoryCardPreview(catKey);
    });
  });

  document.querySelectorAll('[data-preset-cat]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const catKey = chip.dataset.presetCat;
      const mode = chip.dataset.presetMode;
      const val = chip.dataset.presetVal;
      const inp = document.getElementById(mode === 'percent' ? `admCatPct_${catKey}` : `admCatFixed_${catKey}`);
      if (inp) {
        inp.value = val;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  });

  document.querySelectorAll('.adm-cat-fixed-input, .adm-cat-pct-input').forEach((inp) => {
    inp.addEventListener('input', () => updateCategoryCardPreview(inp.dataset.catKey));
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.querySelector(`[data-save-single-cat="${inp.dataset.catKey}"]`)?.click();
      }
    });
  });

  document.querySelectorAll('[data-save-single-cat]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const catKey = btn.dataset.saveSingleCat;
      const payload = buildCategoryPayload(catKey);
      if (!payload) return;
      btn.disabled = true;
      btn.textContent = 'Đang lưu...';
      try {
        await savePricingSettingsAndReload(payload, 'Đã cập nhật giá danh mục thành công!');
      } catch (err) {
        showToast(`Lỗi: ${err.message}`);
        btn.disabled = false;
        btn.textContent = '✓ Cập nhật';
      }
    });
  });

  document.querySelectorAll('[data-reset-cat-overrides]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const catKey = btn.dataset.resetCatOverrides;
      if (!confirm('Gỡ toàn bộ giá cố định riêng của danh mục này để chạy theo cấu hình tự động?')) return;
      btn.disabled = true;
      try {
        await savePricingSettingsAndReload({ resetCategoryOverrides: [catKey] }, 'Đã gỡ toàn bộ giá riêng của danh mục!');
      } catch (err) {
        showToast(`Lỗi: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  const saveAllCategories = async (triggerBtn) => {
    const categoryMarkups = {};
    const categoryMarkupModes = {};
    const categoryMarkupPercents = {};
    const categoryRules = {};
    const resetCategoryOverrides = [];
    let defaultFruitUnitMarkup;
    for (const cat of PRICING_CATEGORIES) {
      if (state.pricingCtvId && !document.querySelector(`[data-cat-card="${cat.key}"][data-dirty="1"]`)) continue;
      const sub = buildCategoryPayload(cat.key);
      if (!sub) return;
      Object.assign(categoryRules, sub.categoryRules);
      Object.assign(categoryMarkupModes, sub.categoryMarkupModes);
      Object.assign(categoryMarkupPercents, sub.categoryMarkupPercents);
      if (sub.categoryMarkups) Object.assign(categoryMarkups, sub.categoryMarkups);
      if (sub.defaultFruitUnitMarkup !== undefined) defaultFruitUnitMarkup = sub.defaultFruitUnitMarkup;
      if (sub.resetCategoryOverrides?.length) resetCategoryOverrides.push(...sub.resetCategoryOverrides);
    }
    if (state.pricingCtvId && !Object.keys(categoryRules).length) {
      showToast('Chưa có thay đổi giá danh mục cần lưu.');
      return;
    }
    const originalLabel = triggerBtn?.textContent;
    if (triggerBtn) { triggerBtn.disabled = true; triggerBtn.textContent = 'Đang cập nhật...'; }
    try {
      const body = state.pricingCtvId ? { categoryRules } : { categoryMarkups, categoryMarkupModes, categoryMarkupPercents, defaultFruitUnitMarkup };
      if (resetCategoryOverrides.length > 0) body.resetCategoryOverrides = resetCategoryOverrides;
      await savePricingSettingsAndReload(
        body,
        state.pricingCtvId ? 'Đã cập nhật các danh mục đã chỉnh cho CTV.' : `Đã cập nhật giá cho toàn bộ ${PRICING_CATEGORIES.length} danh mục!`
      );
    } catch (err) {
      showToast(`Lỗi: ${err.message}`);
      if (triggerBtn) { triggerBtn.disabled = false; triggerBtn.textContent = originalLabel; }
    }
  };
  document.getElementById('btnSaveAllCatsBottom')?.addEventListener('click', (e) => saveAllCategories(e.currentTarget));

  // --- TAB 2: FIXED PACKAGES ---
  document.querySelectorAll('[data-adm-pkg-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.adminPkgCatFilter = btn.dataset.admPkgFilter;
      loadCtvPricing(state.pricingCtvId, false, { silent: true });
    });
  });

  document.querySelectorAll('.adm-pkg-override-input').forEach((inp) => {
    inp.addEventListener('input', () => {
      inp.dataset.dirty = '1';
      const key = inp.dataset.pkgKey;
      const cost = Number(inp.dataset.cost || 0);
      const sell = Number(inp.value || 0);
      const prof = sell - cost;
      const pctProf = cost > 0 ? Math.round((prof / cost) * 100) : 0;
      const badge = document.getElementById(`admPkgProfit_${key.replace(':', '_')}`);
      if (badge) {
        badge.textContent = `${prof >= 0 ? `+${formatVnd(prof)}` : formatVnd(prof)} (${pctProf >= 0 ? `+${pctProf}%` : `${pctProf}%`})`;
        badge.className = `badge-tag ${prof >= 0 ? 'green' : 'red'}`;
      }
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.querySelector(`[data-save-pkg-row="${inp.dataset.pkgKey}"]`)?.click();
      }
    });
  });

  document.querySelectorAll('[data-save-pkg-row]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.savePkgRow;
      const inp = document.querySelector(`.adm-pkg-override-input[data-pkg-key="${key}"]`);
      if (!inp) return;
      const val = Number(inp.value);
      const cost = Number(inp.dataset.cost || 0);
      if (!Number.isFinite(val) || val <= 0) {
        showToast('Giá bán gói phải lớn hơn 0đ (hoặc bấm ↺ Tự động để gỡ giá riêng).');
        return;
      }
      if (val < cost) {
        showToast(`Lưu ý: Giá nhập (${formatVnd(val)}) thấp hơn giá gốc (${formatVnd(cost)}) — hệ thống tự giữ tối thiểu bằng giá gốc.`);
      }
      btn.disabled = true;
      btn.textContent = 'Đang lưu...';
      try {
        await savePricingSettingsAndReload({ packagePriceOverrides: { [key]: Math.round(val) } }, 'Đã cập nhật giá gói thành công!');
      } catch (err) {
        showToast(`Lỗi: ${err.message}`);
        btn.disabled = false;
        btn.textContent = '✓ Cập nhật';
      }
    });
  });

  document.querySelectorAll('[data-reset-pkg-override]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.resetPkgOverride;
      btn.disabled = true;
      try {
        await savePricingSettingsAndReload({ packagePriceOverrides: { [key]: null } }, 'Đã đặt lại gói về chế độ giá tự động!');
      } catch (err) {
        showToast(`Lỗi: ${err.message}`);
        btn.disabled = false;
      }
    });
  });

  // --- TAB 3: FRUITS ---
  let activeFruitBarMode = state.adminOverview?.settings?.categoryMarkupModes?.fruit_by_fruit === 'percent' ? 'percent' : 'fixed';
  const switchFruitBarMode = (mode) => {
    activeFruitBarMode = mode;
    document.getElementById('btnFruitBarModeFixed')?.classList.toggle('is-active', mode === 'fixed');
    document.getElementById('btnFruitBarModePct')?.classList.toggle('is-active', mode === 'percent');
    const inp = document.getElementById('admFruitGeneralValInput');
    const unitEl = document.getElementById('admFruitGeneralUnit');
    if (inp) {
      inp.value = mode === 'percent'
        ? Number(state.adminOverview?.settings?.categoryMarkupPercents?.fruit_by_fruit ?? 0)
        : Number(state.adminOverview?.settings?.defaultFruitUnitMarkup ?? 40);
      inp.step = mode === 'percent' ? '1' : '10';
    }
    if (unitEl) unitEl.textContent = mode === 'percent' ? '%' : 'đ / trái';
  };
  document.getElementById('btnFruitBarModeFixed')?.addEventListener('click', () => switchFruitBarMode('fixed'));
  document.getElementById('btnFruitBarModePct')?.addEventListener('click', () => switchFruitBarMode('percent'));
  document.getElementById('btnSaveFruitGeneral')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const val = Number(document.getElementById('admFruitGeneralValInput')?.value || 0);
    const payload = { categoryMarkupModes: { fruit_by_fruit: activeFruitBarMode } };
    if (activeFruitBarMode === 'percent') payload.categoryMarkupPercents = { fruit_by_fruit: Math.max(0, Math.min(500, val)) };
    else payload.defaultFruitUnitMarkup = Math.max(0, Math.round(val));
    const applyAllOvr = document.getElementById('admFruitApplyAllOverrides');
    if (applyAllOvr && applyAllOvr.checked) {
      payload.resetCategoryOverrides = ['fruit_by_fruit'];
    }
    btn.disabled = true;
    btn.textContent = 'Đang lưu...';
    try {
      await savePricingSettingsAndReload(payload, 'Đã cập nhật mức cộng chung cho tất cả trái cây!');
    } catch (err) {
      showToast(`Lỗi: ${err.message}`);
      btn.disabled = false;
      btn.textContent = '✓ Cập nhật mức chung';
    }
  });

  document.getElementById('admFruitFilterSelect')?.addEventListener('change', (e) => {
    state.adminFruitFilter = e.target.value;
    loadCtvPricing(state.pricingCtvId, false, { silent: true });
  });

  const searchIn = document.getElementById('admFruitSearchInput');
  searchIn?.addEventListener('input', (e) => {
    const val = e.target.value;
    state.adminFruitSearch = val;
    if (admFruitSearchTimer && typeof clearTimeout === 'function') clearTimeout(admFruitSearchTimer);
    admFruitSearchTimer = setTimeout(async () => {
      if (state.currentView !== 'admin_pricing' || state.adminPricingTab !== 'fruits' || val !== state.adminFruitSearch) return;
      const active = document.activeElement;
      const hadFocus = active?.id === 'admFruitSearchInput';
      const pos = hadFocus ? active.selectionStart : null;
      await loadCtvPricing(state.pricingCtvId, false, { silent: true });
      if (hadFocus && val === state.adminFruitSearch) {
        const inp = document.getElementById('admFruitSearchInput');
        if (inp) {
          inp.focus();
          if (pos != null) { try { inp.setSelectionRange(pos, pos); } catch {} }
        }
      }
    }, 250);
  });

  bindAdminFruitRowEvents();

  // --- TOP MASTER SAVE BUTTON (Works across ALL 3 tabs!) ---
  document.getElementById('btnSaveAllAdminPricing')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (state.adminPricingTab === 'categories') {
      await saveAllCategories(btn);
      return;
    }

    const payload = {};
    if (state.adminPricingTab === 'fruits') {
      const genInput = document.getElementById('admFruitGeneralValInput');
      if (genInput) {
        const val = Number(genInput.value || 0);
        payload.categoryMarkupModes = { fruit_by_fruit: activeFruitBarMode };
        if (activeFruitBarMode === 'percent') payload.categoryMarkupPercents = { fruit_by_fruit: Math.max(0, Math.min(500, val)) };
        else payload.defaultFruitUnitMarkup = Math.max(0, Math.round(val));
      }
      const fruitUnitPrices = {};
      document.querySelectorAll('.adm-fruit-unit-input[data-dirty="1"]').forEach((inp) => {
        fruitUnitPrices[inp.dataset.fruitId] = inp.value === '' ? null : Math.round(Number(inp.value));
      });
      if (Object.keys(fruitUnitPrices).length > 0) {
        payload.fruitUnitPrices = fruitUnitPrices;
      } else if (document.getElementById('admFruitApplyAllOverrides')?.checked) {
        payload.resetCategoryOverrides = ['fruit_by_fruit'];
      }
    } else if (state.adminPricingTab === 'packages') {
      const packagePriceOverrides = {};
      document.querySelectorAll('.adm-pkg-override-input[data-dirty="1"]').forEach((inp) => {
        packagePriceOverrides[inp.dataset.pkgKey] = inp.value === '' ? null : Math.round(Number(inp.value));
      });
      if (Object.keys(packagePriceOverrides).length > 0) payload.packagePriceOverrides = packagePriceOverrides;
    }

    if (Object.keys(payload).length === 0) {
      showToast('Chưa có thay đổi giá nào cần lưu.');
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Đang lưu...';
    try {
      await savePricingSettingsAndReload(payload, 'Đã cập nhật toàn bộ thay đổi bảng giá!');
    } catch (err) {
      showToast(`Lỗi: ${err.message}`);
      btn.disabled = false;
      btn.textContent = '💾 Cập nhật tất cả thay đổi';
    }
  });
}

function openAdminMutationPricingModal(fruitId) {
  const f = (adminPricingCatalog()?.catalog?.fruit_by_fruit || []).find((x) => Number(x.id) === Number(fruitId));
  if (!f) return;

  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  box.className = 'modal-box wide';
  const ctv = state.adminOverview?.ctvs?.find(u => u.id === state.pricingCtvId);
  title.textContent = `Chỉnh giá 19 Hệ Đột Biến: ${f.name}${ctv ? ' · @' + ctv.username : ''}`;
  const muts = f.mutation_prices || [];

  body.innerHTML = `
    <div style="background:rgba(102,58,243,0.12);padding:12px 14px;border-radius:10px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:12px;color:var(--color-pure-white);font-weight:600;">Áp nhanh cả 19 hệ:</span>
        <input type="number" id="mutBulkPctInput" class="input-box" style="width:90px;padding:6px 8px;" placeholder="%" value="20" min="0" max="500" />
        <button type="button" class="btn-frost" id="btnApplyMutBulkPct" style="padding:6px 10px;font-size:12px;">Áp dụng +%</button>
        <input type="number" id="mutBulkVndInput" class="input-box" style="width:110px;padding:6px 8px;" placeholder="VNĐ" value="500" step="100" min="0" />
        <button type="button" class="btn-frost" id="btnApplyMutBulkVnd" style="padding:6px 10px;font-size:12px;">Áp dụng +VNĐ</button>
      </div>
      <button type="button" class="btn-frost" id="btnResetAllMutAuto" style="padding:6px 10px;font-size:11.5px;color:#ab334a;">↺ Đặt lại tất cả về tự động</button>
    </div>

    <div class="table-wrap" style="max-height:400px;overflow-y:auto;">
      <table class="data-table">
        <thead>
          <tr>
            <th>HỆ ĐỘT BIẾN</th>
            <th>GIÁ GỐC NGUỒN</th>
            <th>GIÁ BÁN CHO CTV (VNĐ)</th>
            <th>LÃI / TRÁI</th>
          </tr>
        </thead>
        <tbody>
          ${muts
            .map((m) => {
              const cost = m._admin?.cost_unit_price ?? m.unit_price;
              const prof = m.unit_price - cost;
              const pctProf = cost > 0 ? Math.round((prof / cost) * 100) : 0;
              const hasOvr = !!m._admin?.has_custom_override;
              return `
            <tr>
              <td>
                <span style="display:inline-flex;align-items:center;gap:6px;">
                  <span style="width:10px;height:10px;border-radius:999px;background:${m.mutation_color};"></span>
                  <strong style="color:var(--color-pure-white);">${escapeHtml(m.mutation_name)}</strong>
                </span>
                <div style="font-size:10px;color:${hasOvr ? '#895d0a' : '#236f60'};margin-top:2px;">${hasOvr ? 'Giá cố định riêng' : 'Tự động'}</div>
              </td>
              <td>${formatVnd(cost)}</td>
              <td style="max-width:170px;">
                <input
                  type="number"
                  class="input-box adm-mut-price-input"
                  data-mut-key="${f.id}:${m.mutation_key}"
                  data-cost="${cost}"
                  value="${m.unit_price}"
                  step="100"
                  min="0"
                />
              </td>
              <td>
                <span class="badge-tag ${prof >= 0 ? 'green' : 'red'}" id="admMutProf_${f.id}_${m.mutation_key}">
                  ${prof >= 0 ? `+${formatVnd(prof)}` : formatVnd(prof)} (${pctProf >= 0 ? `+${pctProf}%` : `${pctProf}%`})
                </span>
              </td>
            </tr>
          `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="action-row align-end">
      <button type="button" class="btn-frost" id="btnCloseMutModal">Đóng</button>
      <button type="button" class="btn-violet" id="btnSaveMutPrices">✓ Cập nhật giá đột biến</button>
    </div>
  `;

  const updateMutRowBadge = (inp) => {
    const cost = Number(inp.dataset.cost || 0);
    const sell = Number(inp.value || 0);
    const prof = sell - cost;
    const pctProf = cost > 0 ? Math.round((prof / cost) * 100) : 0;
    const badge = document.getElementById(`admMutProf_${inp.dataset.mutKey.replace(':', '_')}`);
    if (badge) {
      badge.textContent = `${prof >= 0 ? `+${formatVnd(prof)}` : formatVnd(prof)} (${pctProf >= 0 ? `+${pctProf}%` : `${pctProf}%`})`;
      badge.className = `badge-tag ${prof >= 0 ? 'green' : 'red'}`;
    }
  };

  body.querySelectorAll('.adm-mut-price-input').forEach((inp) => {
    inp.addEventListener('input', () => {
      inp.dataset.dirty = '1';
      updateMutRowBadge(inp);
    });
  });

  body.querySelector('#btnApplyMutBulkPct')?.addEventListener('click', () => {
    const pct = Math.max(0, Math.min(500, Number(body.querySelector('#mutBulkPctInput')?.value || 0)));
    body.querySelectorAll('.adm-mut-price-input').forEach((inp) => {
      const cost = Number(inp.dataset.cost || 0);
      inp.value = Math.round(cost * (100 + pct) / 100);
      inp.dataset.dirty = '1';
      updateMutRowBadge(inp);
    });
    showToast(`Đã điền thử +${pct}% cho cả 19 hệ — bấm "✓ Cập nhật giá đột biến" để lưu.`);
  });

  body.querySelector('#btnApplyMutBulkVnd')?.addEventListener('click', () => {
    const add = Math.max(0, Math.round(Number(body.querySelector('#mutBulkVndInput')?.value || 0)));
    body.querySelectorAll('.adm-mut-price-input').forEach((inp) => {
      const cost = Number(inp.dataset.cost || 0);
      inp.value = cost + add;
      inp.dataset.dirty = '1';
      updateMutRowBadge(inp);
    });
    showToast(`Đã điền thử +${formatVnd(add)} cho cả 19 hệ — bấm "✓ Cập nhật giá đột biến" để lưu.`);
  });

  body.querySelector('#btnResetAllMutAuto')?.addEventListener('click', async () => {
    const fruitMutationPrices = {};
    body.querySelectorAll('.adm-mut-price-input').forEach((inp) => {
      fruitMutationPrices[inp.dataset.mutKey] = null;
    });
    try {
      overlay.style.display = 'none';
      await savePricingSettingsAndReload({ fruitMutationPrices }, `Đã đưa 19 hệ đột biến của ${f.name} về tự động!`);
    } catch (err) {
      showToast(err.message);
    }
  });

  body.querySelector('#btnCloseMutModal')?.addEventListener('click', () => {
    overlay.style.display = 'none';
  });

  body.querySelector('#btnSaveMutPrices')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const fruitMutationPrices = {};
    body.querySelectorAll('.adm-mut-price-input[data-dirty="1"]').forEach((inp) => {
      fruitMutationPrices[inp.dataset.mutKey] = inp.value === '' ? null : Math.round(Number(inp.value));
    });
    if (Object.keys(fruitMutationPrices).length === 0) {
      showToast('Chưa có thay đổi giá đột biến nào cần lưu.');
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Đang lưu...';
    try {
      overlay.style.display = 'none';
      await savePricingSettingsAndReload({ fruitMutationPrices }, `Đã cập nhật giá đột biến cho ${f.name}!`);
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
      btn.textContent = '✓ Cập nhật giá đột biến';
    }
  });

  overlay.style.display = 'flex';
}

// ============================================================================
// 7. ADMIN PAGE: QUẢN LÝ TÀI KHOẢN CTV & CẤU HÌNH HỆ THỐNG
// ============================================================================
function renderAdminCtvPageHtml() {
  const ctvs = state.adminOverview?.ctvs || [];
  const stats = state.adminOverview?.stats || {};
  const storage = state.adminOverview?.storage || {};
  const isMaintenance = Boolean(state.adminOverview?.settings?.maintenanceMode);
  const ephemeralBanner = storage.isRender && !storage.persistent
    ? `
      <div class="tool-warning" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
        <span>⚠️ Đang chạy trên ổ tạm Render Free (chưa gắn PostgreSQL miễn phí). Tài khoản CTV và số dư sẽ bị mất khi Render tắt/redeploy — hãy gắn <strong>Neon PostgreSQL miễn phí</strong> trong mục <strong>Cấu hình Nguồn API</strong>.</span>
        <button type="button" class="btn-frost" id="btnGotoStorageSetup" style="font-size:12px;">Xem hướng dẫn gắn DB miễn phí →</button>
      </div>
    `
    : '';

  const maintenanceBanner = `
    <div class="glass-panel" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:14px;border:1px solid ${isMaintenance ? 'rgba(248,113,113,0.55)' : 'rgba(167,139,250,0.3)'};background:${isMaintenance ? 'rgba(239,68,68,0.12)' : 'rgba(255,255,255,0.03)'};">
      <div style="display:flex;flex-direction:column;gap:4px;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong style="color:var(--color-pure-white);font-size:15px;">🛠️ Chế độ Bảo trì CTV</strong>
          <span class="badge-tag ${isMaintenance ? 'red' : 'green'}">${isMaintenance ? '● ĐANG BẢO TRÌ' : '● Đang hoạt động'}</span>
        </div>
        <div style="font-size:12.5px;color:var(--color-moon-mist);">
          ${
            isMaintenance
              ? 'Toàn bộ tài khoản CTV đang đăng nhập hiện đang thấy màn hình <strong>"Hệ thống ebongiu đang bảo trì"</strong> và tạm khóa đặt đơn. Tài khoản Admin vẫn truy cập bình thường.'
              : 'Khi bật nút <strong>Bảo trì</strong>, tất cả các tài khoản CTV đang đăng nhập sẽ ngay lập tức hiển thị <strong>"Hệ thống ebongiu đang bảo trì"</strong> (Admin vẫn dùng bình thường).'
          }
        </div>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
        <button type="button" class="btn-violet" id="btnNotifyCtvUpdate" style="padding:9px 16px;font-size:13px;font-weight:700;">
          🔄 Cập nhật cho CTV
        </button>
        <button type="button" class="${isMaintenance ? 'btn-violet' : 'btn-frost'}" id="btnToggleMaintenanceMode" style="padding:9px 18px;font-size:13px;font-weight:700;${isMaintenance ? '' : 'border-color:rgba(251,191,36,0.5);color:#895d0a;'}">
          ${isMaintenance ? '✓ Tắt bảo trì (Mở lại cho CTV)' : '🛠️ Bảo trì'}
        </button>
      </div>
    </div>
  `;

  const isWeekMode = state.adminOverviewPeriod !== 'all';
  const weekLabel = formatWeekRangeLabel(stats.weekStart, stats.weekEnd);
  const availWeeks = Array.isArray(stats.availableWeeks) ? stats.availableWeeks : [];
  const activeWeekStart = state.adminOverviewWeekStart || stats.weekStart || '';
  const shownRevenue = isWeekMode ? (stats.weekCtvRevenue ?? stats.ctvRevenue ?? 0) : (stats.ctvRevenue ?? 0);
  const shownProfit = isWeekMode ? (stats.weekCtvProfit ?? stats.ctvProfit ?? 0) : (stats.ctvProfit ?? 0);
  const shownOrders = isWeekMode ? (stats.weekCtvOrders ?? 0) : null;

  const periodToolbar = `
    <div class="glass-panel" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:12px 16px;">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong style="font-size:13.5px;color:var(--color-pure-white);">📅 Kỳ thống kê doanh số CTV</strong>
        <span class="badge-tag ${isWeekMode ? 'green' : 'violet'}">${isWeekMode ? `Tuần ${escapeHtml(weekLabel)}` : 'Toàn thời gian (Tích lũy)'}</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn-frost ${isWeekMode ? 'is-active' : ''}" id="btnCtvPeriodWeek" style="padding:6px 12px;font-size:12px;">📅 Theo tuần</button>
        <button type="button" class="btn-frost ${!isWeekMode ? 'is-active' : ''}" id="btnCtvPeriodAll" style="padding:6px 12px;font-size:12px;">📊 Toàn thời gian</button>
        ${isWeekMode && availWeeks.length ? `
          <select id="adminCtvWeekSelect" class="input-box" style="width:auto;min-width:195px;padding:6px 10px;font-size:12px;">
            ${availWeeks.map((w, idx) => `
              <option value="${escapeHtml(w.weekStart)}" ${w.weekStart === activeWeekStart ? 'selected' : ''}>
                ${w.current ? 'Tuần này' : idx === 1 ? 'Tuần trước' : 'Tuần'} (${escapeHtml(formatWeekRangeLabel(w.weekStart, w.weekEnd))})
              </option>
            `).join('')}
          </select>
        ` : ''}
      </div>
    </div>
  `;

  const pendingReviewTotal = Number(stats.pendingReviewTotal || 0);
  const pendingReviewCtvCount = Number(stats.pendingReviewCtvCount || ctvs.filter(u => Number(u.pendingReviewCount || 0) > 0).length);
  const reviewAlertBanner = pendingReviewTotal > 0 ? `
    <div class="glass-panel" style="border:1px solid rgba(217,119,6,0.45);background:rgba(217,119,6,0.10);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:12px 16px;">
      <div style="font-size:13px;color:#78350f;line-height:1.5;">
        ⚠️ Hiện có <strong>${pendingReviewCtvCount} CTV</strong> (${pendingReviewTotal} yêu cầu) đang tạm dừng đặt đơn do <strong>chờ Admin đối soát</strong>. Vào mục <strong>Giám sát & đối soát CTV</strong> để kiểm tra và mở lại đặt đơn ngay.
      </div>
      <button type="button" class="btn-violet" id="btnGotoMonitorReviews" style="padding:7px 14px;font-size:12px;white-space:nowrap;">
        Đi tới đối soát & mở đặt đơn →
      </button>
    </div>
  ` : '';

  return `
    ${ephemeralBanner}
    ${maintenanceBanner}
    ${reviewAlertBanner}
    ${periodToolbar}
    <div class="stats-three-grid">
      <div class="glass-panel">
        <div style="font-size:12px;color:var(--color-moon-mist);">Tổng số tài khoản CTV</div>
        <div style="font-size:24px;font-weight:700;color:var(--color-pure-white);margin-top:4px;">${stats.totalCtvCount ?? ctvs.length} CTV</div>
        ${isWeekMode && shownOrders !== null ? `<div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:4px;">Đơn CTV tuần này: <strong>${shownOrders} đơn</strong></div>` : ''}
      </div>
      <div class="glass-panel">
        <div style="font-size:12px;color:var(--color-moon-mist);">${isWeekMode ? `Doanh thu CTV tuần (${escapeHtml(weekLabel)})` : 'Tổng doanh thu CTV đặt đơn (Tích lũy)'}</div>
        <div style="font-size:24px;font-weight:700;color:#895d0a;margin-top:4px;">${formatVnd(shownRevenue)}</div>
        ${isWeekMode ? `<div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:4px;">Tích lũy tất cả: ${formatVnd(stats.ctvRevenue || 0)}</div>` : ''}
      </div>
      <div class="glass-panel">
        <div style="font-size:12px;color:var(--color-moon-mist);">${isWeekMode ? `Lợi nhuận Admin tuần (${escapeHtml(weekLabel)})` : 'Tổng lợi nhuận chênh lệch Admin (Tích lũy)'}</div>
        <div style="font-size:24px;font-weight:700;color:${shownProfit < 0 ? '#ab334a' : '#28754e'};margin-top:4px;">${shownProfit > 0 ? '+' : ''}${formatVnd(shownProfit)}</div>
        ${isWeekMode ? `<div style="font-size:11.5px;color:var(--color-fog-veil);margin-top:4px;">Tích lũy tất cả: ${(stats.ctvProfit || 0) > 0 ? '+' : ''}${formatVnd(stats.ctvProfit || 0)}</div>` : ''}
      </div>
    </div>

    <div class="glass-panel">
      <div class="panel-title-row">
        <span class="panel-title-text">+ Tạo Tài Khoản Mới Cho CTV Đặt Đơn</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;align-items:end;">
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:4px;">Họ tên / Biệt danh CTV (*)</label>
          <input type="text" id="newCtvName" class="input-box" placeholder="VD: CTV Hoàng Nam" />
        </div>
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:4px;">Tên đăng nhập (*)</label>
          <input type="text" id="newCtvUsername" class="input-box" placeholder="VD: ctvnam01" />
        </div>
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:4px;">Mật khẩu (*)</label>
          <input type="password" id="newCtvPassword" class="input-box" autocomplete="new-password" minlength="12" maxlength="128" placeholder="Mật khẩu riêng, tối thiểu 12 ký tự" />
        </div>
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:4px;">SĐT / Zalo</label>
          <input type="text" id="newCtvPhone" class="input-box" placeholder="09xxxxxxxx" />
        </div>
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:4px;">Số dư ví nạp sẵn (VNĐ)</label>
          <input type="number" id="newCtvBalance" class="input-box" value="0" step="50000" min="0" />
        </div>
        <div>
          <button type="button" class="btn-violet" id="btnCreateCtvSubmit" style="width:100%;">
            + Tạo Tài Khoản CTV
          </button>
        </div>
      </div>
    </div>

    <div class="glass-panel">
      <div class="panel-title-row">
        <span class="panel-title-text">Danh sách Cộng tác viên (CTV phải có số dư ví > 0đ mới được đặt đơn)</span>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>TÊN CTV</th>
              <th>USERNAME / EMAIL</th>
              <th>SỐ DƯ VÍ HIỆN TẠI</th>
              <th>SỐ ĐƠN ĐÃ ĐẶT</th>
              <th>DOANH SỐ / LÃI THU VỀ</th>
              <th>TRẠNG THÁI</th>
              <th>THAO TÁC</th>
            </tr>
          </thead>
          <tbody>
            ${ctvs
              .map(
                (u) => `
              <tr>
                <td><strong style="color:var(--color-pure-white);">${escapeHtml(u.name)}</strong><div style="font-size:11px;color:var(--color-fog-veil);">SĐT: ${escapeHtml(u.phone || '—')}</div></td>
                <td><strong>${escapeHtml(u.username)}</strong><div style="font-size:11px;color:var(--color-fog-veil);">${escapeHtml(u.email)}</div></td>
                <td><strong style="font-size:15px;color:${u.balance > 0 ? '#28754e' : '#ab334a'};">${formatVnd(u.balance)}</strong></td>
                <td>
                  <strong>${(isWeekMode ? (u.weekOrders ?? u.totalOrders) : u.totalOrders) || 0} đơn</strong>
                  ${isWeekMode ? `<div style="font-size:11px;color:var(--color-fog-veil);">Tổng: ${u.totalOrders || 0} đơn</div>` : ''}
                </td>
                <td>
                  <div>${isWeekMode ? 'Tuần này' : 'Đã mua'}: ${formatVnd((isWeekMode ? (u.weekSpent ?? u.totalSpent) : u.totalSpent) || 0)}</div>
                  <div style="font-size:11px;color:${((isWeekMode ? (u.weekProfit ?? u.totalProfit) : u.totalProfit) || 0) < 0 ? '#ab334a' : '#28754e'};">${isWeekMode ? 'Lãi tuần' : 'Lãi Admin'}: ${((isWeekMode ? (u.weekProfit ?? u.totalProfit) : u.totalProfit) || 0) > 0 ? '+' : ''}${formatVnd((isWeekMode ? (u.weekProfit ?? u.totalProfit) : u.totalProfit) || 0)}</div>
                  ${isWeekMode ? `<div style="font-size:10.5px;color:var(--color-fog-veil);">Tích lũy: ${formatVnd(u.totalSpent || 0)}</div>` : ''}
                </td>
                <td>
                  <span class="badge-tag ${u.isLocked ? 'red' : Number(u.pendingReviewCount || 0) > 0 ? 'amber' : u.balance > 0 && !isMaintenance ? 'green' : 'amber'}">
                    ${u.isLocked ? 'Đã khóa' : Number(u.pendingReviewCount || 0) > 0 ? `Chờ admin đối soát (${Number(u.pendingReviewCount)})` : isMaintenance ? 'Đang bảo trì' : u.balance > 0 ? 'Đủ điều kiện đặt đơn' : 'Ví 0đ (Tạm chặn)'}
                  </span>
                </td>
                <td>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    ${Number(u.pendingReviewCount || 0) > 0 ? `
                      <button type="button" class="btn-frost" style="padding:4px 10px;font-size:11px;color:#895d0a;border-color:rgba(217,119,6,0.45);" data-goto-monitor-review="${escapeHtml(u.id)}">
                        ⚠️ Đối soát & mở đơn
                      </button>
                    ` : ''}
                    ${((isWeekMode ? (u.weekProfit ?? u.totalProfit) : u.totalProfit) || 0) < 0 ? `
                      <button type="button" class="btn-frost" style="padding:4px 10px;font-size:11px;color:#ab334a;border-color:rgba(171,51,74,0.45);" data-inspect-ctv-orders="${escapeHtml(u.id)}">
                        🔍 Xem đơn lỗ / sửa gốc
                      </button>
                    ` : ''}
                    <button type="button" class="btn-violet" style="padding:4px 10px;font-size:11px;" data-topup-ctv="${u.id}" data-ctv-name="${escapeHtml(u.name)}">
                      + Nạp / Trừ ví
                    </button>
                    <button type="button" class="btn-frost" style="padding:4px 10px;font-size:11px;" data-lock-ctv="${u.id}" data-locked="${u.isLocked ? '1' : '0'}">
                      ${u.isLocked ? 'Mở khóa' : 'Khóa'}
                    </button>
                    <button type="button" class="btn-frost" style="padding:4px 10px;font-size:11px;color:#ab334a;" data-del-ctv="${escapeHtml(u.id)}">
                      Xóa tài khoản CTV
                    </button>
                    <button type="button" class="btn-frost" style="padding:4px 10px;font-size:11px;" data-reset-ctv="${u.id}">Đổi mật khẩu</button>
                  </div>
                </td>
              </tr>
            `
              )
              .join('') || '<tr><td colspan="7">Chưa có tài khoản CTV.</td></tr>'}
          </tbody>
        </table>
      </div>
      ${moreButton(state.adminOverview, 'ctvs')}
    </div>
  `;
}

function openResetCtvPasswordModal(ctvId) {
  const overlay = document.getElementById('appModalOverlay');
  const body = document.getElementById('appModalBody');
  document.getElementById('appModalBox').className = 'modal-box';
  document.getElementById('appModalTitle').textContent = 'Đổi mật khẩu CTV';
  body.innerHTML = `<form id="resetCtvForm" class="tool-form tool-form-column"><p class="tool-note">Sau khi đổi mật khẩu, tất cả phiên của CTV sẽ bị thu hồi.</p><label>Mật khẩu mới<input type="password" class="input-box" name="password" autocomplete="new-password" minlength="12" maxlength="128" required /></label><label>Nhập lại mật khẩu<input type="password" class="input-box" name="confirmation" autocomplete="new-password" minlength="12" maxlength="128" required /></label><button type="submit" class="btn-violet">Đổi mật khẩu</button></form>`;
  overlay.style.display = 'flex';
  body.querySelector('#resetCtvForm').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    if (form.elements.password.value !== form.elements.confirmation.value) { showToast('Mật khẩu nhập lại chưa khớp.'); return; }
    submit.disabled = true;
    try {
      const result = await apiFetch(`/api/admin/ctv/${encodeURIComponent(ctvId)}`, 'PUT', { password: form.elements.password.value });
      overlay.style.display = 'none'; body.innerHTML = ''; showToast(result.message);
    } catch (error) { showToast(error.message); }
    finally { submit.disabled = false; }
  });
}

function bindAdminCtvEvents() {
  bindMore(document.getElementById('mainViewContainer'), state.adminOverview, () => {
    const fields = Array.from(document.querySelectorAll('#mainViewContainer input')).map(el => [el.id, el.value]);
    renderCurrentView();
    for (const [id, value] of fields) { const input = document.getElementById(id); if (input) input.value = value; }
  });
  document.getElementById('btnCtvPeriodWeek')?.addEventListener('click', async () => {
    state.adminOverviewPeriod = 'week';
    renderCurrentView();
  });
  document.getElementById('btnCtvPeriodAll')?.addEventListener('click', () => {
    state.adminOverviewPeriod = 'all';
    renderCurrentView();
  });
  document.getElementById('adminCtvWeekSelect')?.addEventListener('change', async (ev) => {
    state.adminOverviewWeekStart = ev.target.value || '';
    state.adminOverviewPeriod = 'week';
    await loadAdminOverview();
    renderCurrentView();
  });
  document.getElementById('btnGotoStorageSetup')?.addEventListener('click', () => {
    switchView('admin_system');
  });
  document.getElementById('btnGotoMonitorReviews')?.addEventListener('click', () => {
    switchView('admin_monitor');
  });
  document.querySelectorAll('[data-goto-monitor-review]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.adminMonitorCtvId = btn.dataset.gotoMonitorReview || '';
      switchView('admin_monitor');
    });
  });
  document.querySelectorAll('[data-inspect-ctv-orders]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.adminMonitorCtvId = btn.dataset.inspectCtvOrders || '';
      state.adminMonitorCtvTab = 'orders';
      switchView('admin_monitor');
    });
  });
  document.getElementById('btnNotifyCtvUpdate')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '⏳ Đang gửi...';
    try {
      const r = await apiFetch('/api/admin/notify-update', 'POST');
      if (r.updateVersion) writeAppliedUpdateVersion(r.updateVersion);
      showToast(r.message || 'Đã kích hoạt lệnh tự động F5 cập nhật cho toàn bộ CTV!');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  });
  document.getElementById('btnToggleMaintenanceMode')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const currentlyOn = Boolean(state.adminOverview?.settings?.maintenanceMode);
    const nextEnabled = !currentlyOn;
    const confirmText = nextEnabled
      ? 'Bật chế độ Bảo trì?\n\nTất cả các tài khoản CTV đang đăng nhập sẽ hiển thị "Hệ thống ebongiu đang bảo trì" và tạm khóa đặt đơn. Tài khoản Admin vẫn truy cập bình thường.'
      : 'Tắt chế độ Bảo trì và mở lại hệ thống cho toàn bộ CTV?';
    if (!confirm(confirmText)) return;
    btn.disabled = true;
    try {
      const r = await apiFetch('/api/admin/maintenance', 'POST', { enabled: nextEnabled });
      showToast(r.message);
      await loadAdminOverview();
      renderCurrentView();
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
    }
  });
  document.querySelectorAll('[data-reset-ctv]').forEach(button => button.addEventListener('click', async () => {
    openResetCtvPasswordModal(button.dataset.resetCtv);
  }));
  document.getElementById('btnCreateCtvSubmit')?.addEventListener('click', async () => {
    const name = document.getElementById('newCtvName')?.value || '';
    const username = document.getElementById('newCtvUsername')?.value || '';
    const password = document.getElementById('newCtvPassword')?.value || '';
    const phone = document.getElementById('newCtvPhone')?.value || '';
    const balance = Number(document.getElementById('newCtvBalance')?.value || 0);

    try {
      const r = await apiFetch('/api/admin/ctv', 'POST', { name, username, password, phone, balance });
      showToast(r.message);
      await loadAdminOverview();
      renderCurrentView();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.querySelectorAll('[data-topup-ctv]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openTopupCtvModal(btn.dataset.topupCtv, btn.dataset.ctvName);
    });
  });

  document.querySelectorAll('[data-lock-ctv]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.lockCtv;
      const locked = btn.dataset.locked === '1';
      try {
        const r = await apiFetch(`/api/admin/ctv/${id}`, 'PUT', { isLocked: !locked });
        showToast(r.message);
        await loadAdminOverview();
        renderCurrentView();
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  document.querySelectorAll('[data-del-ctv]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delCtv;
      const ctv = state.adminOverview?.ctvs.find(u => u.id === id);
      if (!ctv || btn.disabled) return;
      if (!confirm(`Xóa vĩnh viễn tài khoản CTV "${ctv.username}" (${ctv.name})?\n\nCTV sẽ mất quyền đăng nhập. Lịch sử đơn và giao dịch ví được giữ để đối soát.`)) return;
      btn.disabled = true;
      try {
        const r = await apiFetch(`/api/admin/ctv/${encodeURIComponent(id)}`, 'DELETE', { confirmDelete: true });
        state.adminOverview.ctvs = state.adminOverview.ctvs.filter(u => u.id !== id);
        state.adminOverview.stats.totalCtvCount = Math.max(0, state.adminOverview.stats.totalCtvCount - 1);
        state.adminMonitor = null;
        if (state.adminMonitorCtvId === id) {
          state.adminMonitorCtvId = null;
          state.adminMonitorCtvDetail = null;
        }
        if (state.pricingCtvId === id) {
          state.pricingCtvId = '';
          state.pricingCatalog = null;
        }
        showToast(r.message);
      } catch (err) {
        showToast(err.message);
      } finally {
        await loadAdminOverview();
        if (state.currentView === 'admin_ctv') renderCurrentView();
        btn.disabled = false;
      }
    });
  });
}

function openTopupCtvModal(ctvId, ctvName) {
  const adjustmentKey = createRequestKey();
  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  box.className = 'modal-box';
  title.textContent = `💲 Nạp / Điều chỉnh số dư ví CTV: ${ctvName}`;
  body.innerHTML = `
    <div>
      <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Số tiền điều chỉnh (Nhập số dương để nạp, số âm để trừ):</label>
      <input type="number" id="modalTopupAmt" class="input-box" value="100000" step="10000" />
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;">
      <button type="button" class="btn-frost" data-q-amt="50000">+50.000đ</button>
      <button type="button" class="btn-frost" data-q-amt="100000">+100.000đ</button>
      <button type="button" class="btn-frost" data-q-amt="500000">+500.000đ</button>
      <button type="button" class="btn-frost" data-q-amt="-50000">Trừ 50.000đ</button>
    </div>
    <div>
      <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Ghi chú:</label>
      <input type="text" id="modalTopupNote" class="input-box" value="Admin nạp tiền ví CTV" />
    </div>
    <div class="action-row align-end">
      <button type="button" class="btn-violet" id="btnConfirmTopupSubmit">Xác nhận cập nhật →</button>
    </div>
  `;

  body.querySelectorAll('[data-q-amt]').forEach((b) => {
    b.addEventListener('click', () => {
      body.querySelector('#modalTopupAmt').value = b.dataset.qAmt;
    });
  });

  body.querySelector('#btnConfirmTopupSubmit')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    const amount = Number(body.querySelector('#modalTopupAmt')?.value || 0);
    const note = body.querySelector('#modalTopupNote')?.value || '';
    try {
      const r = await apiFetch(`/api/admin/ctv/${ctvId}/balance`, 'POST', { amount, note, idempotency_key: adjustmentKey });
      showToast(r.message);
      overlay.style.display = 'none';
      await loadAdminOverview();
      renderCurrentView();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  overlay.style.display = 'flex';
}

function renderAdminSystemPageHtml() {
  const srcCfg = state.adminOverview?.settings?.source || {};
  const storage = state.adminOverview?.storage || { mode: 'json', persistent: false, isRender: false, healthy: true };
  const stats = state.adminOverview?.stats || {};
  const isPg = storage.mode === 'postgresql';

  return `
    <div class="glass-panel" style="max-width:760px;">
      <div class="panel-title-row">
        <span class="panel-title-text">💾 Lưu trữ Dữ liệu & Sao lưu (Chống mất tài khoản CTV)</span>
        <span class="badge-tag ${isPg ? 'green' : storage.isRender ? 'red' : 'amber'}">
          ${isPg ? '● PostgreSQL (Bền vững — Không mất khi hosting tắt)' : storage.isRender ? '● JSON ổ tạm Render (Sẽ mất khi ngủ/redeploy)' : '● JSON cục bộ (data/db.json)'}
        </span>
      </div>
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;">
          <div class="stat-subcard" style="padding:12px 14px;">
            <div style="font-size:11px;color:var(--color-fog-veil);">Tài khoản CTV</div>
            <strong style="font-size:18px;color:var(--color-pure-white);">${stats.totalCtvCount || 0} CTV</strong>
          </div>
          <div class="stat-subcard" style="padding:12px 14px;">
            <div style="font-size:11px;color:var(--color-fog-veil);">Tổng số dư ví CTV</div>
            <strong style="font-size:18px;color:#28754e;">${formatVnd(stats.totalCtvBalance || 0)}</strong>
          </div>
          <div class="stat-subcard" style="padding:12px 14px;">
            <div style="font-size:11px;color:var(--color-fog-veil);">Đơn hàng / Giao dịch</div>
            <strong style="font-size:18px;color:#895d0a;">${stats.totalLocalOrders || 0} / ${stats.totalTransactions || 0}</strong>
          </div>
        </div>

        ${!isPg ? `
          <div class="storage-guide-box">
            <strong style="color:var(--color-pure-white);">✨ Phương án lưu trữ MIỄN PHÍ vĩnh viễn cho Render Free (&lt;10 CTV): Neon PostgreSQL</strong>
            <ol>
              <li>Vào <strong>neon.tech</strong> (đăng nhập bằng GitHub/Google, miễn phí 0đ trọn đời, không cần thẻ tín dụng) → Tạo Project mới (chọn Region gần Render như Singapore hoặc US East).</li>
              <li>Bấm <strong>Connect</strong> → Copy chuỗi kết nối PostgreSQL (bắt đầu bằng <code>postgresql://...</code>).</li>
              <li>Vào Render Dashboard → dịch vụ BongPT → <strong>Environment</strong> → Thêm biến <code>DATABASE_URL</code> = chuỗi vừa copy → Lưu &amp; Deploy lại. Dữ liệu CTV, ví, đơn hàng và bảng giá được lưu trên PostgreSQL qua các lần Render khởi động lại.</li>
            </ol>
            <div style="font-size:12px;color:var(--color-fog-veil);">
              💡 Mẹo giữ web mượt không bị ngủ 15 phút: Tạo monitor miễn phí trên <strong>UptimeRobot</strong> hoặc <strong>cron-job.org</strong> gọi <code>https://&lt;domain-của-bạn&gt;/api/ping</code> mỗi 10 phút.
            </div>
          </div>
        ` : `
          <div style="font-size:12.5px;color:#236f60;background:rgba(38,150,132,0.12);padding:10px 14px;border-radius:10px;">
            ✓ Hệ thống đang kết nối PostgreSQL bền vững. Toàn bộ tài khoản CTV, số dư ví, đơn hàng và bảng giá được bảo toàn an toàn khi hosting nghỉ hoặc khởi động lại.
          </div>
        `}

        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
          <button type="button" class="btn-frost" id="btnExportBackupJson">⬇ Tải bản sao lưu JSON</button>
          <button type="button" class="btn-frost" id="btnImportBackupJson">⬆ Khôi phục từ file JSON</button>
          <input type="file" id="admBackupFileInput" accept="application/json,.json" style="display:none;" />
          <span style="font-size:11.5px;color:var(--color-fog-veil);">Bản sao lưu không chứa mật khẩu hay token nguồn API.</span>
        </div>
      </div>
    </div>

    <div class="glass-panel" style="max-width:760px;">
      <div class="panel-title-row">
        <span class="panel-title-text">⚙️ Cấu hình Tài khoản Nguồn API</span>
        <span class="badge-tag ${srcCfg.connected ? 'green' : 'red'}">
          ${srcCfg.connected ? '● Đã kết nối' : '○ Chưa kết nối'}
        </span>
      </div>
      ${srcCfg.lastError ? `<div style="color:#ab334a;font-size:12px;">${escapeHtml(srcCfg.lastError)}</div>` : ''}
      ${(() => {
        const lq = srcCfg.lookupQuota || null;
        if (!lq) return '';
        const sRem = lq.unlimited ? 'Không giới hạn' : (lq.searchRemaining == null ? 'Chưa đo' : `${lq.searchRemaining} lượt`);
        const dRem = lq.unlimited ? 'Không giới hạn' : (lq.detailRemaining == null ? 'Chưa đo' : `${lq.detailRemaining} lượt`);
        const sTone = lq.unlimited ? 'green' : (lq.searchRemaining === 0 ? 'red' : (lq.searchRemaining != null && lq.searchRemaining <= (lq.reserveOrderSearchThreshold || 5) ? 'amber' : 'green'));
        const dTone = lq.unlimited ? 'green' : (lq.detailRemaining === 0 ? 'red' : (lq.detailRemaining != null && lq.detailRemaining <= (lq.reserveOrderDetailThreshold || 10) ? 'amber' : 'green'));
        return `
          <div class="lookup-quota-box">
            <div class="lookup-quota-box-head">
              <span class="lookup-quota-title">⏱️ Hạn mức tra cứu nhân vật theo giờ (WebSocket nguồn)</span>
              <button type="button" class="btn-frost" id="btnAdmProbeLookupQuota" style="padding:4px 10px;font-size:11px;">↻ Kiểm tra hạn mức</button>
            </div>
            <div class="lookup-quota-grid">
              <div class="stat-subcard lookup-quota-cell">
                <div class="lookup-quota-label">Tìm theo tên còn lại</div>
                <strong class="lookup-quota-val"><span class="badge-tag ${sTone}">${escapeHtml(sRem)}</span></strong>
                <div class="lookup-quota-sub">${lq.searchRetryAfterSec > 0 ? `Mở lại sau ${escapeHtml(formatLookupCountdownVi(lq.searchRetryAfterSec))}` : `Giữ ${Number(lq.reserveOrderSearchThreshold || 5)} lượt cuối cho đặt đơn`}</div>
              </div>
              <div class="stat-subcard lookup-quota-cell">
                <div class="lookup-quota-label">Xem hồ sơ còn lại</div>
                <strong class="lookup-quota-val"><span class="badge-tag ${dTone}">${escapeHtml(dRem)}</span></strong>
                <div class="lookup-quota-sub">${lq.detailRetryAfterSec > 0 ? `Mở lại sau ${escapeHtml(formatLookupCountdownVi(lq.detailRetryAfterSec))}` : `CTV công cụ: tối đa ${Number(lq.ctvHourlyToolSearchLimit || 15)} tìm/giờ`}</div>
              </div>
              <div class="stat-subcard lookup-quota-cell">
                <div class="lookup-quota-label">Bộ nhớ đệm tiết kiệm</div>
                <strong class="lookup-quota-val">${Number(lq.searchCacheHits || 0) + Number(lq.detailCacheHits || 0)} lần đỡ gọi WS</strong>
                <div class="lookup-quota-sub">Cache: ${Number(lq.searchCacheSize || 0)} tên · ${Number(lq.detailCacheSize || 0)} hồ sơ</div>
              </div>
            </div>
          </div>
        `;
      })()}
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Email tài khoản nguồn API:</label>
          <input type="email" id="admSrcEmail" class="input-box" value="${escapeHtml(srcCfg.email || '')}" />
        </div>
        <div>
          <label style="font-size:12px;color:var(--color-moon-mist);display:block;margin-bottom:6px;">Mật khẩu nguồn API (Để trống nếu giữ nguyên):</label>
          <input type="password" id="admSrcPassword" class="input-box" autocomplete="new-password" placeholder="••••••••" />
        </div>
        <div class="action-row align-end">
          <button type="button" class="btn-frost" id="btnAdmReconnectSrc">↻ Đồng bộ & Kết nối lại Token</button>
          <button type="button" class="btn-violet" id="btnAdmSaveSrc">Lưu cấu hình nguồn</button>
        </div>
      </div>
    </div>
    <form class="glass-panel" id="adminPasswordForm" style="max-width:760px;display:flex;flex-direction:column;gap:14px;">
      <div class="panel-title-text">Đổi mật khẩu đăng nhập Admin</div>
      <div style="font-size:12px;color:var(--color-moon-mist);">Sau khi đổi mật khẩu, tất cả phiên đăng nhập Admin sẽ được đăng xuất.</div>
      <label>Mật khẩu hiện tại
        <input type="password" id="admCurrentPassword" class="input-box" autocomplete="current-password" required />
      </label>
      <label>Mật khẩu mới (12–128 ký tự)
        <input type="password" id="admNewPassword" class="input-box" autocomplete="new-password" minlength="12" maxlength="128" required />
      </label>
      <label>Nhập lại mật khẩu mới
        <input type="password" id="admConfirmPassword" class="input-box" autocomplete="new-password" minlength="12" maxlength="128" required />
      </label>
      <button type="submit" class="btn-violet">Đổi mật khẩu Admin</button>
    </form>
  `;
}

function bindAdminSystemEvents() {
  document.getElementById('btnExportBackupJson')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnExportBackupJson');
    if (btn) btn.disabled = true;
    try {
      const r = await apiFetch('/api/admin/backup/export');
      const blob = new Blob([JSON.stringify(r.backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ebongiu-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('Đã tải bản sao lưu JSON thành công!');
    } catch (err) {
      showToast(`Lỗi sao lưu: ${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  const fileInput = document.getElementById('admBackupFileInput');
  document.getElementById('btnImportBackupJson')?.addEventListener('click', () => {
    if (fileInput) {
      fileInput.value = '';
      fileInput.click();
    }
  });
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (!confirm(`Khôi phục toàn bộ CTV, số dư, đơn hàng và bảng giá từ tệp "${file.name}"? Dữ liệu hiện tại sẽ được thay thế bằng bản sao lưu này.`)) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const payload = parsed.backup ? { backup: parsed.backup } : { backup: parsed };
      const r = await apiFetch('/api/admin/backup/import', 'POST', payload);
      showToast(r.message || 'Đã khôi phục dữ liệu thành công!');
      await Promise.all([loadAdminOverview(), loadCatalog(true, catalogSummaryScope()), loadOrders(true)]);
      renderCurrentView();
    } catch (err) {
      showToast(`Lỗi khôi phục: ${err.message}`);
    }
  });
  document.getElementById('adminPasswordForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const currentPassword = document.getElementById('admCurrentPassword').value;
    const newPassword = document.getElementById('admNewPassword').value;
    if (newPassword !== document.getElementById('admConfirmPassword').value) {
      showToast('Mật khẩu nhập lại chưa khớp.');
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const r = await apiFetch('/api/admin/password', 'PUT', { currentPassword, newPassword });
      clearAuthState();
      updateShellAuthUI();
      showToast(r.message);
    } catch (err) {
      showToast(err.message);
    } finally {
      button.disabled = false;
    }
  });
  document.getElementById('btnAdmProbeLookupQuota')?.addEventListener('click', async () => {
    const button = document.getElementById('btnAdmProbeLookupQuota');
    if (!button || button.disabled) return;
    button.disabled = true;
    button.textContent = '⏳ Đang đo...';
    try {
      const r = await apiFetch('/api/admin/source/quota?probe=1');
      if (state.adminOverview?.settings?.source && r.lookupQuota) {
        state.adminOverview.settings.source.lookupQuota = r.lookupQuota;
      }
      showToast('Đã cập nhật hạn mức tra cứu mới nhất (không tốn lượt).');
      renderCurrentView();
    } catch (err) {
      showToast(err.message || 'Chưa đo được hạn mức tra cứu.');
      button.disabled = false;
      button.textContent = '↻ Kiểm tra hạn mức';
    }
  });

  document.getElementById('btnAdmReconnectSrc')?.addEventListener('click', async () => {
    const button = document.getElementById('btnAdmReconnectSrc');
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Đang kết nối...';
    try {
      showToast('⏳ Đang kết nối lại và đồng bộ dữ liệu...');
      const r = await apiFetch('/api/admin/source/reconnect', 'POST');
      showToast(r.message);
      await Promise.all([loadCatalog(true, catalogSummaryScope()), loadAdminOverview()]);
      renderCurrentView();
    } catch (err) {
      showToast(err.message);
      await loadAdminOverview();
      renderCurrentView();
    } finally {
      button.disabled = false;
      button.textContent = '↻ Đồng bộ & Kết nối lại Token';
    }
  });

  document.getElementById('btnAdmSaveSrc')?.addEventListener('click', async () => {
    const button = document.getElementById('btnAdmSaveSrc');
    if (button.disabled) return;
    button.disabled = true;
    const sourceEmail = document.getElementById('admSrcEmail')?.value || '';
    const sourcePassword = document.getElementById('admSrcPassword')?.value || '';
    try {
      const r = await apiFetch('/api/admin/settings', 'PUT', { sourceEmail, sourcePassword });
      showToast(r.message);
      await Promise.all([loadCatalog(true, catalogSummaryScope()), loadAdminOverview()]);
      renderCurrentView();
    } catch (err) {
      showToast(err.message);
      await loadAdminOverview();
      renderCurrentView();
    } finally {
      button.disabled = false;
    }
  });
}

// ============================================================================
// GLOBAL EVENTS & BOOTSTRAP
// ============================================================================
function bindGlobalEvents() {
  // Lightweight idle-activity tracker so tabs left open for hours automatically throttle background polling
  let lastUserActivityAt = Date.now();
  const markUserActivity = () => {
    const now = Date.now();
    if (now - lastUserActivityAt >= 10000) lastUserActivityAt = now;
  };
  const isClientIdle = () => Date.now() - lastUserActivityAt > 5 * 60 * 1000;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pointerdown', markUserActivity, { passive: true });
    window.addEventListener('keydown', markUserActivity, { passive: true });
    window.addEventListener('touchstart', markUserActivity, { passive: true });
  }

  // Catalog auto-sync schedule: Admin every 1 min, CTV every 10 min (idle slows further; pre-order modal ALWAYS live-syncs!).
  let lastClientCatalogSyncAt = Date.now();
  setInterval(async () => {
    if (!state.user || document.hidden) return;
    const isAdmin = state.user.role === 'admin';
    const baseIntervalMs = isAdmin ? 60 * 1000 : 10 * 60 * 1000;
    const intervalMs = isClientIdle() ? Math.max(baseIntervalMs, 5 * 60 * 1000) : baseIntervalMs;
    if (Date.now() - lastClientCatalogSyncAt < intervalMs) return;
    lastClientCatalogSyncAt = Date.now();
    try {
      const catChanged = await loadCatalog(false, catalogSummaryScope());
      if (catChanged && !isUserTypingOrModalOpen() && (ORDER_VIEWS.includes(state.currentView) || state.currentView === 'dashboard' || state.currentView === 'admin_pricing')) {
        renderCurrentView();
      }
    } catch {}
  }, 30000);

  // Sync session, wallet balance, and live orders every 60s (throttles to 5 min when tab is idle > 5m).
  let lastClientOrdersSyncAt = Date.now();
  setInterval(async () => {
    if (!state.user || document.hidden) return;
    const minGap = isClientIdle() ? 5 * 60 * 1000 : 55 * 1000;
    if (Date.now() - lastClientOrdersSyncAt < minGap) return;
    lastClientOrdersSyncAt = Date.now();
    try {
      const result = await apiFetch('/api/auth/me');
      if (result.user) { state.user = result.user; updateShellAuthUI(); }
      if (result.updateVersion && result.user?.role !== 'admin' && triggerForcedCtvReload(result.updateVersion)) return;
      if (state.currentView === 'admin_monitor' && state.user?.role === 'admin' && !isUserTypingOrModalOpen()) {
        await loadAdminMonitor(true);
      } else if ((ORDER_VIEWS.includes(state.currentView) || state.currentView === 'order_history' || (state.currentView === 'dashboard' && (state.orderStats?.active_orders || 0) > 0)) && !isUserTypingOrModalOpen()) {
        const changed = await loadOrders(false);
        if (changed && !isUserTypingOrModalOpen()) renderCurrentView();
      }
    } catch {}
  }, 60000);

  // Ultra-light maintenance, build sync & mandatory auto-F5 update check (25s active / 60s idle)
  let lastPingCheckAt = 0;
  const checkCtvMaintenance = async (force = false) => {
    if (document.hidden) return;
    const now = Date.now();
    if (!force && isClientIdle() && now - lastPingCheckAt < 60 * 1000) return;
    lastPingCheckAt = now;
    try {
      const p = await fetch('/api/ping', { cache: 'no-cache', headers: { Accept: 'application/json' } }).then(r => r.json()).catch(() => null);
      if (!p) return;
      if (syncBuildAndVersionFromPing(p, { allowAutoReload: true })) return;
      if (state.user?.role === 'admin') return;
      const remoteVer = Number(p.updateVersion || 0);
      if (!state.token) {
        if (remoteVer > 0) {
          const activeId = typeof document !== 'undefined' ? document.activeElement?.id : '';
          if (activeId !== 'gateLoginId' && activeId !== 'gateLoginPw') {
            triggerForcedCtvReload(remoteVer);
          }
        }
        return;
      }
      if (p.maintenance) {
        setCtvMaintenanceOverlay(true, 'Hệ thống ebongiu đang bảo trì');
      } else if (state.maintenanceLocked) {
        setCtvMaintenanceOverlay(false);
        await initAuth();
        if (state.user) await loadInitialAppData();
      }
      if (p.pricingVersion && p.pricingVersion !== state.lastFullPricingVersion && state.user?.role === 'ctv' &&
          !state.maintenanceLocked && !state.loadingCatalog && !isUserTypingOrModalOpen()) {
        await loadCatalog(false, catalogSummaryScope());
        if (!isUserTypingOrModalOpen() && (ORDER_VIEWS.includes(state.currentView) || state.currentView === 'dashboard')) renderCurrentView();
      }
      if (remoteVer > 0 && !state.maintenanceLocked) {
        triggerForcedCtvReload(remoteVer);
      }
    } catch {}
  };
  setInterval(() => checkCtvMaintenance(false), 25000);

  // PWA install triggers (Login gate & Sidebar footer)
  document.getElementById('btnGateInstallPwa')?.addEventListener('click', () => {
    triggerPwaInstall();
  });
  document.getElementById('btnSidebarInstallPwa')?.addEventListener('click', () => {
    setMobileMenuOpen(false);
    triggerPwaInstall();
  });

  // Reveal the 20-order contact notice smoothly as soon as user scrolls down on any order/settlement page
  const isOrderLimitedView = (v) => ORDER_VIEWS.includes(v) || v === 'order_history' || v === 'weekly_settlements';
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onOrderPageScrollDown = () => {
      if (state.hasScrolledOrderList || !state.user || !isOrderLimitedView(state.currentView)) return;
      if (Number(window.scrollY || 0) > 16) revealOrderLimitNotice();
    };
    window.addEventListener('scroll', onOrderPageScrollDown, { passive: true });
    window.addEventListener('wheel', (ev) => {
      if (state.hasScrolledOrderList || !state.user || ev.deltaY <= 0) return;
      if (isOrderLimitedView(state.currentView)) revealOrderLimitNotice();
    }, { passive: true });
    window.addEventListener('touchmove', () => {
      if (state.hasScrolledOrderList || !state.user) return;
      if (isOrderLimitedView(state.currentView)) revealOrderLimitNotice();
    }, { passive: true });
  }

  // When returning to tab, resume active polling immediately and refresh only if stale.
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', async () => {
      if (document.hidden) return;
      lastUserActivityAt = Date.now();
      await checkCtvMaintenance(true);
      if (!state.user || state.maintenanceLocked) return;
      const intervalMs = state.user.role === 'admin' ? 60 * 1000 : 10 * 60 * 1000;
      if (Date.now() - lastClientCatalogSyncAt < intervalMs) return;
      lastClientCatalogSyncAt = Date.now();
      try {
        const catChanged = await loadCatalog(false, catalogSummaryScope());
        if (catChanged && !isUserTypingOrModalOpen() && (ORDER_VIEWS.includes(state.currentView) || state.currentView === 'dashboard' || state.currentView === 'admin_pricing')) {
          renderCurrentView();
        }
      } catch {}
    });
  }
  // Sidebar menu navigation
  document.querySelectorAll('.sidebar-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView(btn.dataset.view);
    });
  });

  document.getElementById('brandHomeLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    switchView('dashboard');
  });

  // Mobile sidebar toggle
  document.getElementById('btnToggleMobileSidebar')?.addEventListener('click', () => {
    setMobileMenuOpen(!document.getElementById('appSidebar')?.classList.contains('is-open'));
  });
  document.getElementById('sidebarBackdrop')?.addEventListener('click', () => {
    setMobileMenuOpen(false);
  });

  window.matchMedia?.('(max-width: 860px)').addEventListener('change', () => setMobileMenuOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.getElementById('appSidebar')?.classList.contains('is-open')) {
      setMobileMenuOpen(false);
      document.getElementById('btnToggleMobileSidebar')?.focus();
    }
  });

  // Modal close
  document.getElementById('btnCloseAppModal')?.addEventListener('click', () => {
    document.getElementById('appModalOverlay').style.display = 'none';
  });

  // Logout always returns to the credential form.
  document.getElementById('btnTopLogout')?.addEventListener('click', logout);

  // Auth Gate Login Events
  document.getElementById('gateLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitButton = document.getElementById('btnGateSubmitLogin');
    if (submitButton.disabled) return;
    submitButton.disabled = true;
    const id = document.getElementById('gateLoginId')?.value || '';
    const pw = document.getElementById('gateLoginPw')?.value || '';
    const remember24h = Boolean(document.getElementById('gateRememberDay')?.checked);
    const errEl = document.getElementById('gateLoginError');
    try {
      if (errEl) errEl.style.display = 'none';
      await loginWithCredentials(id, pw, remember24h);
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.style.display = 'block';
      }
    } finally {
      submitButton.disabled = false;
    }
  });
}

function installClientProtection() {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  document.addEventListener('keydown', (e) => {
    const key = String(e.key || '').toLowerCase();
    const ctrlOrMeta = e.ctrlKey || e.metaKey;
    const isBlockedShortcut =
      e.key === 'F12' ||
      (ctrlOrMeta && (key === 'u' || key === 's')) ||
      (ctrlOrMeta && e.shiftKey && ['i', 'j', 'c'].includes(key)) ||
      (e.metaKey && e.altKey && ['i', 'j', 'c', 'u'].includes(key));
    if (isBlockedShortcut) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  document.addEventListener('contextmenu', (e) => {
    const target = e.target;
    const tag = target && target.tagName ? target.tagName.toUpperCase() : '';
    const hasSelection = typeof window !== 'undefined' && typeof window.getSelection === 'function' && String(window.getSelection()).trim().length > 0;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || hasSelection) return;
    e.preventDefault();
  });
}

// ============================================================================
// PWA INSTALL & AUTOMATIC WEB-APP VERSION SYNC (ANDROID, iOS, DESKTOP, IN-APP)
// ============================================================================
const PWA_UPDATED_TOAST_KEY = 'ebongiu_pwa_updated_toast';
const pwaState = {
  deferredPrompt: null,
  swRegistration: null,
  installed: false,
  initialized: false,
  lastSwUpdateCheckAt: 0,
  lastPingSyncAt: 0,
  runningAssetVersion: '',
  pendingAssetVersion: '',
  dismissedAssetVersion: '',
};

function readRunningBuildVersion() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return '';
  try {
    return String(document.querySelector('meta[name="ebongiu-build"]')?.getAttribute?.('content') || '').trim();
  } catch {
    return '';
  }
}

function notifySwClearShellCache() {
  return new Promise((resolve) => {
    try {
      const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
      if (!controller) return resolve(false);
      if (typeof MessageChannel !== 'undefined') {
        const channel = new MessageChannel();
        let settled = false;
        const done = (ok) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        channel.port1.onmessage = () => done(true);
        setTimeout(() => done(false), 220);
        controller.postMessage({ type: 'CLEAR_SHELL_CACHE' }, [channel.port2]);
      } else {
        controller.postMessage({ type: 'CLEAR_SHELL_CACHE' });
        resolve(true);
      }
    } catch {
      resolve(false);
    }
  });
}

function clearSwShellCacheAndReload({ markPwaNotice = false } = {}) {
  try {
    sessionStorage.removeItem('ebongiu_catalog_cache');
    if (markPwaNotice) sessionStorage.setItem(PWA_UPDATED_TOAST_KEY, '1');
  } catch {}
  const doReload = () => {
    if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
      window.location.reload();
    }
  };
  const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
  if (!controller) {
    doReload();
    return;
  }
  pwaState.swRegistration?.update?.().catch?.(() => {});
  notifySwClearShellCache().finally(doReload);
}

function showPwaUpdateAvailableBar() {
  if (typeof document === 'undefined' || !document.body) return;
  if (pwaState.dismissedAssetVersion && pwaState.dismissedAssetVersion === pwaState.pendingAssetVersion) return;
  const existing = document.getElementById('ebongiuPwaUpdateBar');
  if (existing) existing.remove();

  const bar = document.createElement('div');
  bar.id = 'ebongiuPwaUpdateBar';
  bar.className = 'pwa-update-bar';
  bar.setAttribute('role', 'status');

  const textEl = document.createElement('span');
  textEl.className = 'pwa-update-bar-text';
  textEl.textContent = '✨ ebongiu có phiên bản mới';

  const actions = document.createElement('span');
  actions.className = 'pwa-update-bar-actions';

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'pwa-update-apply-btn';
  applyBtn.textContent = 'Cập nhật ngay';
  applyBtn.addEventListener('click', () => {
    applyBtn.disabled = true;
    applyBtn.textContent = 'Đang tải...';
    clearSwShellCacheAndReload({ markPwaNotice: true });
  });

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'pwa-update-dismiss-btn';
  dismissBtn.setAttribute('aria-label', 'Đóng thông báo cập nhật');
  dismissBtn.textContent = '✕';
  dismissBtn.addEventListener('click', () => {
    pwaState.dismissedAssetVersion = pwaState.pendingAssetVersion;
    bar.remove();
  });

  actions.appendChild(applyBtn);
  actions.appendChild(dismissBtn);
  bar.appendChild(textEl);
  bar.appendChild(actions);
  document.body.appendChild(bar);
}

function syncBuildAndVersionFromPing(pingData, { allowAutoReload = true } = {}) {
  if (!pingData || typeof pingData !== 'object') return false;
  const remoteBuild = String(pingData.assetVersion || '').trim();
  if (!remoteBuild) return false;
  if (!pwaState.runningAssetVersion) {
    pwaState.runningAssetVersion = remoteBuild;
    return false;
  }
  if (remoteBuild === pwaState.runningAssetVersion) return false;

  pwaState.pendingAssetVersion = remoteBuild;
  pwaState.swRegistration?.update?.().catch?.(() => {});

  const isCtv = state.user?.role !== 'admin';
  if (allowAutoReload && isCtv && !state.maintenanceLocked && !state.submittingOrder && !isUserTypingOrModalOpen()) {
    clearSwShellCacheAndReload({ markPwaNotice: true });
    return true;
  }

  showPwaUpdateAvailableBar();
  return false;
}

async function checkForAppUpdate({ manual = false } = {}) {
  const now = Date.now();
  if (!manual && now - pwaState.lastPingSyncAt < 30 * 1000) return false;
  pwaState.lastPingSyncAt = now;
  try {
    pwaState.swRegistration?.update?.().catch?.(() => {});
    const fetchOpts = { cache: 'no-cache', headers: { Accept: 'application/json' } };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(8000);
    }
    const p = await fetch('/api/ping', fetchOpts).then(r => r.json()).catch(() => null);
    if (!p) return false;
    return syncBuildAndVersionFromPing(p, { allowAutoReload: !manual });
  } catch {
    return false;
  }
}

function isPwaStandalone() {
  if (typeof window === 'undefined') return false;
  try {
    if (window.navigator?.standalone === true) return true;
    if (typeof window.matchMedia === 'function') {
      if (window.matchMedia('(display-mode: standalone)').matches) return true;
      if (window.matchMedia('(display-mode: window-controls-overlay)').matches) return true;
    }
  } catch {}
  return false;
}

function detectPwaPlatform() {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  const platform = typeof navigator !== 'undefined' ? String(navigator.platform || '') : '';
  const maxTouchPoints = typeof navigator !== 'undefined' ? Number(navigator.maxTouchPoints || 0) : 0;
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isMacSafari = !isIos && /Macintosh|Mac OS X/i.test(ua) && /Safari/i.test(ua) && !/Chrome|Chromium|Edg|Firefox|OPR/i.test(ua);
  const isInApp = /Zalo|FBAN|FBAV|FB_IAB|Messenger|Instagram|TikTok|BytedanceWebview|Telegram|\bLine\//i.test(ua);
  const isIosSafari = isIos && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua) && !isInApp;
  return { isIos, isAndroid, isMacSafari, isInApp, isIosSafari };
}

function syncPwaInstallUI() {
  if (typeof document === 'undefined') return;
  const standaloneNow = isPwaStandalone();
  try {
    document.documentElement?.classList?.toggle?.('pwa-standalone', standaloneNow);
  } catch {}

  const gateBtn = document.getElementById('btnGateInstallPwa');
  const gateLabel = document.getElementById('gateInstallPwaLabel');
  const sidebarFooter = document.getElementById('sidebarPwaFooter');
  const sidebarTitle = document.getElementById('sidebarPwaTitle');
  const sidebarSub = document.getElementById('sidebarPwaSub');

  if (pwaState.installed || standaloneNow) {
    if (gateBtn) gateBtn.style.display = 'none';
    if (sidebarFooter) sidebarFooter.style.display = 'none';
    return;
  }

  const info = detectPwaPlatform();
  const hasNativePrompt = Boolean(pwaState.deferredPrompt);

  let primaryText = 'Cài đặt ứng dụng ebongiu';
  let shortTitle = 'Cài ứng dụng ebongiu';
  let subText = hasNativePrompt ? 'Nhấn cài 1 chạm · Toàn màn hình' : 'Mở nhanh như app trên mọi thiết bị';
  if (!hasNativePrompt && info.isInApp) {
    subText = info.isIos ? 'Mở bằng Safari để cài app' : 'Mở bằng Chrome để cài app';
  } else if (!hasNativePrompt && info.isIos) {
    primaryText = 'Thêm ebongiu vào Màn hình chính';
    shortTitle = 'Thêm vào Màn hình chính';
    subText = 'Cài app trên iPhone/iPad (Safari)';
  } else if (!hasNativePrompt && info.isMacSafari) {
    primaryText = 'Thêm ebongiu vào Dock (macOS)';
    shortTitle = 'Thêm vào Dock (Safari)';
    subText = 'File → Thêm vào Dock';
  }

  if (gateLabel) gateLabel.textContent = primaryText;
  if (sidebarTitle) sidebarTitle.textContent = shortTitle;
  if (sidebarSub) sidebarSub.textContent = subText;
  if (gateBtn) gateBtn.style.display = 'inline-flex';
  if (sidebarFooter) sidebarFooter.style.display = 'block';
}

function openPwaInstallGuideModal() {
  const overlay = document.getElementById('appModalOverlay');
  const box = document.getElementById('appModalBox');
  const title = document.getElementById('appModalTitle');
  const body = document.getElementById('appModalBody');
  if (!overlay || !box || !title || !body) return;

  const info = detectPwaPlatform();
  const iosShareIcon = '<span class="pwa-guide-inline-icon" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m8 7 4-4 4 4"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg></span>';
  box.className = 'modal-box';
  title.textContent = '📲 Cài đặt ứng dụng ebongiu';

  let intro = 'Cài ebongiu về màn hình chính hoặc máy tính để mở nhanh toàn màn hình và thao tác mượt mà hơn:';
  let steps = [
    'Mở menu trình duyệt (biểu tượng <strong>⋮</strong> ở góc phải trên hoặc biểu tượng <strong>Cài đặt ứng dụng</strong> trên thanh địa chỉ).',
    'Chọn <strong>Cài đặt ứng dụng</strong> (hoặc <strong>Thêm vào Màn hình chính</strong>).',
    'Nhấn <strong>Cài đặt</strong> để hoàn tất. Biểu tượng <strong>ebongiu</strong> sẽ xuất hiện ngay trên thiết bị của bạn.',
  ];

  if (info.isInApp) {
    intro = info.isIos
      ? 'Bạn đang mở trong trình duyệt nội bộ (Zalo / Facebook / TikTok). Hãy chuyển sang Safari để cài app trên iPhone/iPad:'
      : 'Bạn đang mở trong trình duyệt nội bộ (Zalo / Facebook / TikTok). Hãy chuyển sang Chrome để cài app:';
    steps = info.isIos
      ? [
          'Nhấn nút <strong>⋯</strong> hoặc biểu tượng <strong>Mở bằng Safari</strong> ở góc màn hình.',
          `Trong <strong>Safari</strong>, nhấn nút <strong>Chia sẻ (Share)</strong> ${iosShareIcon} ở thanh dưới cùng.`,
          'Cuộn xuống chọn <strong>Thêm vào Màn hình chính</strong> rồi nhấn <strong>Thêm</strong>.',
        ]
      : [
          'Nhấn nút <strong>⋮</strong> ở góc phải trên và chọn <strong>Mở bằng trình duyệt / Chrome</strong>.',
          'Trong <strong>Chrome</strong>, nhấn nút <strong>Cài đặt ứng dụng ebongiu</strong> hoặc chọn <strong>Cài đặt ứng dụng</strong> trong menu.',
          'Xác nhận <strong>Cài đặt</strong> để đưa ebongiu ra màn hình chính.',
        ];
  } else if (info.isIos) {
    intro = info.isIosSafari
      ? 'Thực hiện 3 bước nhanh trên Safari để cài ebongiu thành app trên iPhone/iPad:'
      : 'Trên iPhone/iPad (iOS 16.4+), hãy mở bằng <strong>Safari</strong> (khuyên dùng) hoặc nhấn nút Chia sẻ để cài app:';
    steps = [
      `Nhấn nút <strong>Chia sẻ (Share)</strong> ${iosShareIcon} trên thanh công cụ trình duyệt.`,
      'Cuộn xuống và chọn <strong>Thêm vào Màn hình chính (Add to Home Screen)</strong>.',
      'Nhấn <strong>Thêm (Add)</strong> ở góc phải trên — biểu tượng ebongiu sẽ hiện trên màn hình chính và mở toàn màn hình.',
    ];
  } else if (info.isMacSafari) {
    intro = 'Cài ebongiu thành ứng dụng riêng trên macOS Safari:';
    steps = [
      'Trên thanh menu Safari phía trên, chọn <strong>Tệp (File)</strong> → <strong>Thêm vào Dock (Add to Dock)</strong>.',
      'Hoặc bấm nút <strong>Chia sẻ (Share)</strong> ở góc phải thanh địa chỉ rồi chọn <strong>Thêm vào Dock</strong>.',
      'Nhấn <strong>Thêm</strong> để mở nhanh ebongiu ngay trên Dock.',
    ];
  }

  body.innerHTML = `
    <div style="font-size:13px;color:var(--color-moon-mist);line-height:1.5;">${intro}</div>
    <div class="pwa-guide-steps">
      ${steps.map((text, idx) => `
        <div class="pwa-guide-step">
          <span class="pwa-guide-num">${idx + 1}</span>
          <div>${text}</div>
        </div>
      `).join('')}
    </div>
    <div style="font-size:12px;color:var(--color-fog-veil);line-height:1.45;">
      Ứng dụng tự động cập nhật phiên bản và đồng bộ đơn hàng, số dư ví trực tiếp theo bản Web khi có Internet.
    </div>
    <div class="action-row align-end" style="padding-top:4px;">
      <button type="button" class="btn-violet" id="btnClosePwaGuideModal">Đã hiểu</button>
    </div>
  `;
  body.querySelector('#btnClosePwaGuideModal')?.addEventListener('click', () => {
    overlay.style.display = 'none';
  });
  overlay.style.display = 'flex';
}

async function triggerPwaInstall() {
  if (pwaState.installed || isPwaStandalone()) {
    syncPwaInstallUI();
    return;
  }
  const promptEvent = pwaState.deferredPrompt;
  if (!promptEvent) {
    openPwaInstallGuideModal();
    return;
  }
  pwaState.deferredPrompt = null;
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice && choice.outcome === 'accepted') {
      pwaState.installed = true;
      showToast('Đang cài đặt ứng dụng ebongiu...');
    }
  } catch {
    openPwaInstallGuideModal();
  } finally {
    syncPwaInstallUI();
  }
}

function initPwaSupport() {
  if (pwaState.initialized || typeof window === 'undefined' || typeof navigator === 'undefined') return;
  pwaState.initialized = true;
  pwaState.installed = isPwaStandalone();
  pwaState.runningAssetVersion = readRunningBuildVersion();

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      pwaState.deferredPrompt = event;
      syncPwaInstallUI();
    });
    window.addEventListener('appinstalled', () => {
      pwaState.installed = true;
      pwaState.deferredPrompt = null;
      syncPwaInstallUI();
      showToast('Đã cài đặt ứng dụng ebongiu thành công!');
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) checkForAppUpdate({ manual: false });
    });
  }

  try {
    const standaloneMedia = typeof window.matchMedia === 'function' ? window.matchMedia('(display-mode: standalone)') : null;
    standaloneMedia?.addEventListener?.('change', () => {
      if (isPwaStandalone()) pwaState.installed = true;
      syncPwaInstallUI();
    });
  } catch {}

  syncPwaInstallUI();

  if ('serviceWorker' in navigator && typeof navigator.serviceWorker.register === 'function') {
    const isSecure = window.isSecureContext === true
      || window.location?.protocol === 'https:'
      || /^(localhost|127\.0\.0\.1)$/i.test(String(window.location?.hostname || ''));
    if (!isSecure) return;

    const registerSw = () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .then((reg) => {
          pwaState.swRegistration = reg;
          pwaState.lastSwUpdateCheckAt = Date.now();
        })
        .catch(() => {});
    };

    if (typeof document !== 'undefined' && document.readyState === 'complete') {
      registerSw();
    } else if (typeof window.addEventListener === 'function') {
      window.addEventListener('load', registerSw, { once: true });
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        const now = Date.now();
        if (pwaState.swRegistration && now - pwaState.lastSwUpdateCheckAt >= 2 * 60 * 1000) {
          pwaState.lastSwUpdateCheckAt = now;
          pwaState.swRegistration.update().catch(() => {});
        }
        checkForAppUpdate({ manual: false });
      });
    }
  }
}

async function checkForForcedUpdateOnBoot() {
  if (state.user?.role === 'admin') return false;
  try {
    const p = await fetch('/api/ping', { cache: 'no-cache', headers: { Accept: 'application/json' } }).then(r => r.json()).catch(() => null);
    if (p) syncBuildAndVersionFromPing(p, { allowAutoReload: false });
    if (p && Number(p.updateVersion || 0) > 0) {
      return triggerForcedCtvReload(Number(p.updateVersion));
    }
  } catch {}
  return false;
}

async function bootstrap() {
  const didAutoUpdate = cleanupForcedUpdateQueryParam();
  installClientProtection();
  initPwaSupport();
  bindGlobalEvents();
  try {
    if (sessionStorage.getItem(PWA_UPDATED_TOAST_KEY) === '1') {
      sessionStorage.removeItem(PWA_UPDATED_TOAST_KEY);
      showToast('✨ ebongiu đã cập nhật lên phiên bản mới nhất!');
    }
  } catch {}
  await initAuth();
  if (didAutoUpdate && state.user?.role !== 'admin') {
    showToast('✨ Bông đã cập nhật phiên bản mới cho bạn');
  }
  if (state.user) {
    await loadInitialAppData();
  } else {
    await checkForForcedUpdateOnBoot();
  }
}

bootstrap();
