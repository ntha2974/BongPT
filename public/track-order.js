(function () {
  const root = document.getElementById('ebongTrackRoot');
  if (!root) return;
  const pathname = window.location.pathname;
  const match = pathname.match(/^\/track\/order\/([A-Za-z0-9_-]{16,64})$/);
  const isOrderRoute = Boolean(match) || pathname === '/o/';
  const fragment = window.location.hash.slice(1);
  const token = match ? match[1] : (isOrderRoute && /^[A-Za-z0-9_-]{16,64}$/.test(fragment) ? fragment : '');
  const BRAND_NAME = 'ebongiu';
  const LOGO_URL = '/kitty-shop.jpg';
  const ZALO_SUPPORT_URL = 'https://zalo.me/84911872908';
  const ZALO_SUPPORT_LABEL = 'Bạn có thắc mắc, ấn vào đây';
  const apiUrl = '/api/public/order-track/' + encodeURIComponent(token);
  document.title = `${BRAND_NAME} — Theo dõi đơn hàng`;

  let lastRefreshAt = 0;
  let loading = false;

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  const httpErrorMessage = (res, data, fallback) => {
    if (data?.message) return data.message;
    if (res?.status === 429) return 'Hệ thống theo dõi đang tạm giới hạn thao tác. Vui lòng thử lại sau ít giây.';
    if (res?.status >= 500) return 'Chưa liên lạc được với dịch vụ theo dõi. Vui lòng bấm "Tải lại dữ liệu" sau.';
    return fallback;
  };
  const fmtNum = (n) => Math.round(Number(n || 0)).toLocaleString('vi-VN');
  const fmtDateShort = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit', minute: '2-digit',
      day: '2-digit', month: '2-digit', year: 'numeric',
    });
  };
  const fmtDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      day: '2-digit', month: '2-digit', year: 'numeric',
    });
  };
  const statusTone = (st, active) => {
    const s = String(st || '').toLowerCase();
    if (s === 'done' || s === 'completed') return 'green';
    if (s === 'failed' || s === 'cancelled' || s === 'canceled' || s === 'error') return 'red';
    if (active === true || s === 'running' || s === 'preparing' || s === 'queued' || s === 'assigned') return 'violet';
    return 'amber';
  };
  const iconSvg = (path, size = 14) =>
    `<svg class="eb-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  const zaloBadgeSvg = '<svg class="zalo-mini-svg" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="6" fill="#0068FF"/><text x="12" y="15.8" text-anchor="middle" fill="#fff" font-family="Arial,sans-serif" font-weight="800" font-size="8.2">Zalo</text></svg>';
  const ICONS = {
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
    close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    pause: '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
    heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
    star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    fan: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="16 11 18 13 22 9"/>',
    footprints: '<path d="M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z"/><path d="M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z"/><path d="M16 17h4"/><path d="M4 13h4"/>',
    message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8"/><path d="M8 13h5"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    alert: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
  };
  const ORDER_CAT_STYLE = {
    buff_tim: { icon: 'heart', accent: '#d6336c', badge: 'Buff Tim' },
    buff_sao: { icon: 'star', accent: '#b7791f', badge: 'Buff Sao' },
    buff_fan: { icon: 'fan', accent: '#28754e', badge: 'Tăng Fan' },
    buff_buoc_chan: { icon: 'footprints', accent: '#9333ea', badge: 'Tăng Bước Chân' },
    guestbook: { icon: 'message', accent: '#2b6cb0', badge: 'Bài viết' },
    buff_luot_xem: { icon: 'eye', accent: '#7c3aed', badge: 'Lượt xem hồ sơ' },
  };

  async function trackFetch(url, options = {}, timeoutMs = 45000) {
    let controller = null;
    let timer = null;
    const opts = { ...options };
    if (timeoutMs > 0 && typeof AbortController !== 'undefined' && !opts.signal) {
      controller = new AbortController();
      opts.signal = controller.signal;
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
    try {
      return await fetch(url, opts);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('Máy chủ phản hồi quá thời gian chờ. Vui lòng thử lại.');
      }
      throw new Error('Không thể kết nối đến hệ thống theo dõi. Vui lòng kiểm tra mạng và thử lại.');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const renderZaloSupportBtn = () =>
    `<a href="${ZALO_SUPPORT_URL}" target="_blank" rel="noopener noreferrer" class="ot-zalo-btn" title="Liên hệ Zalo hỗ trợ ${BRAND_NAME}">${zaloBadgeSvg}<span>${ZALO_SUPPORT_LABEL}</span></a>`;

  const renderBrandBlock = (kickerHtml = '') => `
    <div class="wt-brand-mini">
      <img src="${LOGO_URL}" alt="${BRAND_NAME}" class="wt-brand-logo" />
      <div class="ot-brand-stack">
        <div class="ot-brand-row">
          <div class="ot-brand-name">${BRAND_NAME}</div>
          ${renderZaloSupportBtn()}
        </div>
        ${kickerHtml}
      </div>
    </div>
  `;

  function renderTrackedOrder(order, notice = '', isError = false) {
    if (order.categoryName && order.remoteOrderId) {
      document.title = `${BRAND_NAME} — ${order.categoryName} #${order.remoteOrderId}`;
    }
    const p = order.progress || {};
    const catCfg = ORDER_CAT_STYLE[order.category] || { icon: 'eye', accent: '#b6386b', badge: order.categoryName || 'Đơn hàng' };
    const total = Math.max(0, Number(order.totalCnt || 0));
    const done = Math.max(0, Number(order.completedCnt || 0));
    const sending = Math.max(0, Number(order.sendingCnt || 0));
    const remaining = Math.max(0, Number(order.remainingCnt ?? Math.max(0, total - done)));
    const unit = p.unit || 'lượt';
    const pct = Math.max(0, Math.min(100, Number(order.pct ?? (total > 0 ? Math.round((done / total) * 100) : 0))));
    const status = String(order.status || 'pending').toLowerCase();
    const isActive = Boolean(order.isActive);
    const details = order.details && typeof order.details === 'object' ? order.details : {};
    const workflow = Array.isArray(order.workflow) ? order.workflow : [];
    const cust = order.customer || null;
    const isWaitPaused = !order.isTerminal && (Boolean(details.waitNotice) || !isActive);
    const tone = order.isTerminal
      ? statusTone(status, false)
      : isWaitPaused
        ? 'amber'
        : details.waitingInQueue
          ? 'amber'
          : statusTone(status, isActive);

    const statsItems = [];
    if (cust?.stats) {
      const prim = order.primaryStat;
      if (cust.stats.likes !== undefined) {
        statsItems.push(`<span class="wt-stat-chip ${prim === 'likes' ? 'is-primary' : ''}"><span>${fmtNum(cust.stats.likes)}</span><span style="color:#e11d48;">♥</span></span>`);
      }
      if (cust.stats.homeLikes !== undefined) {
        statsItems.push(`<span class="wt-stat-chip ${prim === 'homeLikes' ? 'is-primary' : ''}"><span>${fmtNum(cust.stats.homeLikes)}</span><span style="color:#d97706;">★</span></span>`);
      }
      if (cust.stats.followers !== undefined) {
        statsItems.push(`<span class="wt-stat-chip ${prim === 'followers' ? 'is-primary' : ''}">${iconSvg(ICONS.fan, 12)}<span>${fmtNum(cust.stats.followers)}</span></span>`);
      }
      if (cust.stats.profileVisits !== undefined) {
        statsItems.push(`<span class="wt-stat-chip ${prim === 'profileVisits' ? 'is-primary' : ''}">${iconSvg(ICONS.eye, 12)}<span>${fmtNum(cust.stats.profileVisits)}</span></span>`);
      }
      if (cust.stats.visits !== undefined && (prim === 'visits' || cust.stats.profileVisits === undefined)) {
        statsItems.push(`<span class="wt-stat-chip ${prim === 'visits' ? 'is-primary' : ''}">${iconSvg(ICONS.footprints, 12)}<span>${fmtNum(cust.stats.visits)}</span></span>`);
      }
    }

    const presenceText = details.presence || details.homePartyPresence || '';
    const thirdKpiLabel = sending > 0 ? 'Đang xử lý' : (status === 'completed' || status === 'done' ? 'Hoàn tất' : 'Tổng gói');
    const thirdKpiValue = sending > 0 ? `+${fmtNum(sending)}` : (status === 'completed' || status === 'done' ? '100%' : fmtNum(total));
    const thirdKpiTone = sending > 0 ? 'is-accent' : (status === 'completed' || status === 'done' ? 'is-done' : '');

    root.innerHTML = `
      <div class="track-card glass-panel wt-track-card ot-track-card">
        <div class="wt-header">
          <div class="wt-header-top">
            ${renderBrandBlock(`
              <span class="wt-kicker ot-kicker" style="color:${esc(catCfg.accent)};">
                ${iconSvg(ICONS[catCfg.icon] || ICONS.eye, 12)}
                <span>${esc(order.kicker || ('THEO DÕI ' + catCfg.badge.toUpperCase()))}</span>
              </span>
            `)}
            <span class="wt-id-pill">ID đơn <strong>#${esc(order.remoteOrderId)}</strong></span>
          </div>
          <div class="ot-meta-line">
            <span class="wt-created-line">Tạo lúc <strong>${esc(fmtDate(order.createdAt))}</strong></span>
            <span class="ot-summary-pill">${esc(order.summary || catCfg.badge)}</span>
          </div>
        </div>

        <div class="wt-customer-card">
          <div class="wt-customer-top">
            <div class="wt-avatar-wrap">
              ${cust?.avatarUrl
                ? `<img src="${esc(cust.avatarUrl)}" alt="" class="wt-avatar-img" referrerpolicy="no-referrer" data-ot-avatar />`
                : `<div class="wt-avatar-fallback">${iconSvg(ICONS.user, 22)}</div>`
              }
              ${cust?.level !== undefined && cust?.level !== null ? `<span class="wt-level-badge">${fmtNum(cust.level)}</span>` : ''}
            </div>
            <div class="wt-customer-info">
              <div class="ot-customer-name-row">
                <div class="wt-customer-name">${esc(cust?.nickname || order.customerNickname || 'Khách hàng')}</div>
                ${cust?.regionName ? `<span class="ot-region-tag">${esc(cust.regionName)}</span>` : ''}
              </div>
              ${statsItems.length ? `<div class="wt-stats-row">${statsItems.join('')}</div>` : `<div class="tool-note">Đang theo dõi đơn ${esc(catCfg.badge)}</div>`}
              ${presenceText ? `
                <div class="ot-presence-line">
                  <span class="ot-presence-dot ${details.presenceOnline === true ? 'is-online' : details.presenceOnline === false ? 'is-offline' : ''}"></span>
                  <span>${esc(presenceText)}</span>
                </div>
              ` : ''}
            </div>
          </div>
        </div>

        <div class="wt-status-block">
          <div class="wt-status-row">
            <span class="wt-status-pill is-${tone}">
              <span class="wt-status-dot"></span>
              <span>${esc(order.statusText || 'Chờ cập nhật')}</span>
            </span>
          </div>
          ${order.statusHint ? `<div class="wt-status-hint">${esc(order.statusHint)}</div>` : ''}
        </div>

        ${details.guestbookMessage ? `
          <div class="ot-quote-card">
            <div class="ot-quote-label">${iconSvg(ICONS.message, 12)} <span>Nội dung kí tường</span></div>
            <div class="ot-quote-text">"${esc(details.guestbookMessage)}"</div>
          </div>
        ` : ''}

        ${details.waitNotice ? `
          <div class="ot-callout is-amber">
            <span class="ot-callout-icon">${iconSvg(ICONS.alert, 14)}</span>
            <span>${esc(details.waitNotice)}</span>
          </div>
        ` : ''}

        ${!order.isTerminal && order.category === 'buff_sao' && details.homePartyOpen === false && details.homePartyNote ? `
          <div class="ot-callout is-amber">
            <span class="ot-callout-icon">${iconSvg(ICONS.star, 14)}</span>
            <span><strong>Lưu ý tiệc nhà:</strong> ${esc(details.homePartyNote)}. Hãy mở tiệc tại nhà đúng phố để hệ thống gửi sao nhanh hơn.</span>
          </div>
        ` : ''}

        <div class="ot-progress-card">
          <div class="wt-progress-section">
            <div class="wt-progress-head">
              <span>Tiến độ hoàn thành</span>
              <strong>${fmtNum(done)} / ${fmtNum(total)} ${esc(unit)} (${pct}%)</strong>
            </div>
            <div class="progress-track wt-progress-track">
              <div class="progress-fill ${pct >= 100 ? 'is-done' : ''}" style="width:${pct}%"></div>
            </div>
          </div>
          <div class="ot-kpi-grid">
            <div class="ot-kpi-cell">
              <span class="ot-kpi-label">Đã hoàn thành</span>
              <strong class="ot-kpi-val is-done">${fmtNum(done)}</strong>
            </div>
            <div class="ot-kpi-cell">
              <span class="ot-kpi-label">Còn lại</span>
              <strong class="ot-kpi-val">${fmtNum(remaining)}</strong>
            </div>
            <div class="ot-kpi-cell">
              <span class="ot-kpi-label">${esc(thirdKpiLabel)}</span>
              <strong class="ot-kpi-val ${thirdKpiTone}">${esc(thirdKpiValue)}</strong>
            </div>
          </div>
        </div>

        ${workflow.length ? `
          <div class="ot-workflow-card">
            <div class="ot-workflow-heading">QUY TRÌNH XỬ LÝ ĐƠN</div>
            <ol class="ot-workflow-list">
              ${workflow.map((step) => {
                const st = String(step.state || 'pending');
                const markerHtml = st === 'done'
                  ? iconSvg(ICONS.check, 12)
                  : st === 'paused'
                    ? iconSvg(ICONS.pause, 11)
                    : st === 'error'
                      ? iconSvg(ICONS.close, 12)
                      : st === 'active'
                        ? '<span class="ot-wf-pulse"></span>'
                        : '<span class="ot-wf-idle"></span>';
                return `
                  <li class="ot-wf-step is-${esc(st)}">
                    <div class="ot-wf-rail" aria-hidden="true">
                      <span class="ot-wf-node">${markerHtml}</span>
                      <span class="ot-wf-line"></span>
                    </div>
                    <div class="ot-wf-content">
                      <div class="ot-wf-head">
                        <span class="ot-wf-title">${esc(step.title)}</span>
                        ${step.time ? `<span class="ot-wf-time">${esc(fmtDateShort(step.time))}</span>` : ''}
                      </div>
                      ${step.desc ? `<div class="ot-wf-desc">${esc(step.desc)}</div>` : ''}
                    </div>
                  </li>
                `;
              }).join('')}
            </ol>
          </div>
        ` : ''}

        <div class="track-footer-row wt-footer-row">
          <div class="tool-note">
            ${p.syncedAt ? `Cập nhật lúc: <strong>${esc(fmtDate(p.syncedAt))}</strong>` : 'Chỉ tải khi bạn bấm nút bên cạnh.'}
            <div class="ot-static-note">Dữ liệu đứng yên — bấm "Tải lại dữ liệu" khi cần kiểm tra mới.</div>
            <div data-track-notice role="status" style="margin-top:3px;color:${isError ? '#ab334a' : '#28754e'};font-weight:600;">${esc(notice)}</div>
          </div>
          <button type="button" class="btn-violet wt-refresh-btn" id="btnTrackRefresh">
            ${iconSvg(ICONS.refresh, 13)}
            <span>Tải lại dữ liệu</span>
          </button>
        </div>
      </div>
    `;

    const avatarImg = root.querySelector('[data-ot-avatar]');
    avatarImg?.addEventListener('error', () => {
      const wrap = avatarImg.parentElement;
      if (wrap) {
        const fb = document.createElement('div');
        fb.className = 'wt-avatar-fallback';
        fb.innerHTML = iconSvg(ICONS.user, 22);
        avatarImg.replaceWith(fb);
      }
    }, { once: true });

    root.querySelector('#btnTrackRefresh')?.addEventListener('click', () => load(true));
  }

  async function load(refresh) {
    if (loading) return;
    if (!token) {
      root.innerHTML = `<div class="track-card glass-panel wt-track-card ot-track-card"><div class="wt-header-top">${renderBrandBlock()}</div><p class="tool-warning">Liên kết theo dõi không hợp lệ.</p></div>`;
      return;
    }
    const now = Date.now();
    const cooldownMs = 5000;
    if (refresh && now - lastRefreshAt < cooldownMs) {
      const wait = Math.ceil((cooldownMs - (now - lastRefreshAt)) / 1000);
      const btn = root.querySelector('#btnTrackRefresh');
      if (btn) btn.textContent = `Chờ ${wait}s…`;
      setTimeout(() => {
        const b = root.querySelector('#btnTrackRefresh');
        if (b && !loading) b.innerHTML = `${iconSvg(ICONS.refresh, 13)} <span>Tải lại dữ liệu</span>`;
      }, 1000);
      return;
    }
    loading = true;
    const btn = root.querySelector('#btnTrackRefresh');
    if (btn) { btn.disabled = true; btn.textContent = 'Đang tải…'; }
    try {
      const res = await trackFetch(apiUrl + (refresh ? '?refresh=1' : ''), {
        headers: { Accept: 'application/json' },
      }, 45000);
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success || !data.order) {
        throw new Error(httpErrorMessage(res, data, 'Không tìm thấy đơn theo dõi.'));
      }
      lastRefreshAt = Date.now();
      renderTrackedOrder(data.order, refresh ? (data.cached ? 'Đang hiển thị dữ liệu vừa cập nhật.' : 'Đã cập nhật dữ liệu mới nhất.') : '');
    } catch (err) {
      if (root.querySelector('#btnTrackRefresh')) {
        const noticeEl = root.querySelector('[data-track-notice]');
        if (noticeEl) {
          noticeEl.style.color = '#ab334a';
          noticeEl.textContent = err.message;
        }
        const b = root.querySelector('#btnTrackRefresh');
        if (b) { b.disabled = false; b.innerHTML = `${iconSvg(ICONS.refresh, 13)} <span>Tải lại dữ liệu</span>`; }
      } else {
        root.innerHTML = `<div class="track-card glass-panel wt-track-card ot-track-card"><div class="wt-header-top">${renderBrandBlock()}</div><p class="tool-warning">${esc(err.message)}</p><button type="button" class="btn-violet" id="btnTrackRetry">Thử lại</button></div>`;
        root.querySelector('#btnTrackRetry')?.addEventListener('click', () => load(true));
      }
    } finally {
      loading = false;
    }
  }

  // Strictly on-demand: 1 initial load only, then refresh ONLY when user clicks "Tải lại dữ liệu".
  load(false);
})();
