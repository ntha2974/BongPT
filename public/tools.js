export function createToolViews({ state, apiFetch, moreButton, bindMore, createRequestKey, escapeHtml: esc, showToast, formatVnd: money, formatDateVi: date, renderCurrentView, loadOrders }) {
  const panel = (title, content, extra = '') => `<section class="glass-panel" ${extra}><div class="panel-title-row"><span class="panel-title-text">${title}</span></div>${content}</section>`;
  const button = (label, attribute, id, cls = 'btn-frost') => `<button type="button" class="${cls}" ${attribute}="${esc(id)}">${label}</button>`;

  const CAT_LABELS = {
    fruit_coin: 'Xu nông trại',
    fruit_by_fruit: 'Trái cây lẻ',
    buff_tim: 'Buff Tim',
    buff_luot_xem: 'Tăng lượt xem hồ sơ',
    buff_fan: 'Tăng Fan',
    buff_buoc_chan: 'Tăng Bước Chân',
    buff_sao: 'Buff Sao',
    guestbook: 'Bài viết',
    farm_gift: 'Quà nông trại',
    mail_gift: 'Quà thư',
    weather_buff: 'Buff Thời Tiết',
  };

  function resolveOrderCatFromAction(action, details) {
    if (details?.category && CAT_LABELS[details.category]) return details.category;
    const a = String(action || '');
    const mView = a.match(/^VIEW\s+([a-z0-9_]+)$/i);
    if (mView && CAT_LABELS[mView[1]]) return mView[1];
    const mOrder = a.match(/^(?:PUT|DELETE|GET)\s+\/orders\/([a-z0-9_]+)\/\d+/i);
    if (mOrder && CAT_LABELS[mOrder[1]]) return mOrder[1];
    return null;
  }

  function formatAuditAction(action, details = null) {
    const a = String(action || '');
    const cat = resolveOrderCatFromAction(a, details);
    if (a === 'SHARED_IP') return '🚨 Phát hiện dùng chung địa chỉ IP';
    if (a === 'TOOL_BOT') return '🤖 Phát hiện dùng Tool / Bot tự động';
    if (a === 'BOT_BURST') return '⚡ Phát hiện thao tác tốc độ Bot';
    if (a === 'PERSONAL_ABUSE') return '⚠️ Nghi lạm dụng công cụ cho mục đích cá nhân';

    if (a === 'POST /tools/identity/lookup' || a === 'POST /tools/identity/profile') {
      return '🔎 Thao tác ở công cụ Trích xuất ID Game / Tên nhân vật';
    }
    if (a === 'POST /catalog/preview-fruit') return '🧮 Thao tác ở danh mục Trái cây lẻ';
    if (cat && CAT_LABELS[cat]) {
      if (a.startsWith('VIEW ')) return `👀 Xem danh mục ${CAT_LABELS[cat]}`;
      if (a === 'POST /orders/place') return `🛒 Đặt đơn · ${CAT_LABELS[cat]}`;
      if (/^PUT \/orders\/[^/]+\/\d+\/toggle-active$/.test(a)) return `⏯️ Bật / Tắt đơn · ${CAT_LABELS[cat]}`;
      if (/^DELETE \/orders\/[^/]+\/\d+$/.test(a)) return `🗑️ Hủy đơn · ${CAT_LABELS[cat]}`;
      if (/^PUT \/orders\/weather_buff\/\d+\/slots\/\d+$/.test(a)) return '👤 Gán / Đổi khách Buff Thời Tiết';
      if (/^DELETE \/orders\/weather_buff\/\d+\/slots\/\d+$/.test(a)) return '👤 Gỡ khách Buff Thời Tiết';
      if (/^PUT \/orders\/weather_buff\/\d+\/weathers$/.test(a)) return '☁️ Lưu cấu hình thời tiết';
      if (/^POST \/orders\/weather_buff\/\d+\/share-link$/.test(a)) return '🔗 Lấy link theo dõi thời tiết';
      return `📦 Thao tác ở danh mục ${CAT_LABELS[cat]}`;
    }

    if (a === 'VIEW weekly_settlements' || a === 'GET /settlements') return '📊 Xem đối soát tuần';
    if (a === 'VIEW order_history') return '📋 Xem lịch sử đơn hàng';
    if (a === 'VIEW catalog' || /^GET \/catalog/.test(a)) return '🏷️ Xem bảng giá';
    if (a === 'POST /auth/login') return '🔑 Đăng nhập hệ thống';
    if (a === 'POST /auth/logout') return '🚪 Đăng xuất';
    if (a === 'POST /orders/place') return '🛒 Đặt đơn hàng mới';
    if (/^PUT \/orders\/[^/]+\/\d+\/toggle-active$/.test(a)) return '⏯️ Bật / Tắt đơn hàng';
    if (/^DELETE \/orders\/[^/]+\/\d+$/.test(a)) return '🗑️ Hủy đơn hàng';
    if (/^PUT \/orders\/weather_buff\/\d+\/slots\/\d+$/.test(a)) return '👤 Gán / Đổi khách Buff Thời Tiết';
    if (/^DELETE \/orders\/weather_buff\/\d+\/slots\/\d+$/.test(a)) return '👤 Gỡ khách Buff Thời Tiết';
    if (/^PUT \/orders\/weather_buff\/\d+\/weathers$/.test(a)) return '☁️ Lưu cấu hình thời tiết';
    if (/^POST \/orders\/weather_buff\/\d+\/share-link$/.test(a)) return '🔗 Lấy link theo dõi thời tiết';
    if (a === 'POST /customer/search-ingame') return '🔍 Tìm nhân vật trong game';
    if (a === 'POST /customer/select-ingame') return '✓ Chọn nhân vật khách hàng';
    if (a === 'POST /customer/select-recent') return '🕒 Chọn lại khách gần đây';
    if (a === 'POST /customer/resolve-role-id') return '🆔 Tra cứu khách theo Role ID';
    if (/^POST \/admin\/ctv\/[^/]+\/balance$/.test(a)) return '💰 Admin nạp / trừ ví CTV';
    if (/^PUT \/admin\/ctv\/[^/]+$/.test(a)) return '⚙️ Admin cập nhật tài khoản CTV';
    if (a === 'POST /admin/ctv') return '➕ Admin tạo tài khoản CTV';
    if (a === 'POST /admin/maintenance') return '🛠️ Admin bật / tắt chế độ bảo trì';
    if (a === 'POST /admin/notify-update') return '🔄 Admin gửi thông báo cập nhật cho CTV';
    if (/^DELETE \/admin\/ctv\/[^/]+$/.test(a)) return '🔒 Admin khóa / xóa CTV';
    if (/^POST \/admin\/orders\/[^/]+\/refund$/.test(a)) return '↩️ Admin hoàn tiền đối soát';
    if (/^PUT \/admin\/orders\/[^/]+\/cost$/.test(a)) return '✏️ Admin điều chỉnh giá gốc đơn';
    if (/^POST \/admin\/intents\//.test(a)) return '🛡️ Admin đối soát / xác nhận chi phí';
    if (a === 'POST /admin/monitor/ip-block' || a === 'POST /admin/monitor/ip-unblock') return '🚫 Admin chặn / bỏ chặn IP';
    if (a === 'POST /admin/monitor/suspicious/clear') return '🧹 Admin xóa danh sách cảnh báo';
    if (/^GET \/admin\//.test(a)) return '🚫 Truy cập trái phép khu vực Quản trị';
    return a;
  }

  function formatAuditDetails(details, action = '') {
    if (!details || typeof details !== 'object') return '—';
    const a = String(action || '');
    const parts = [];
    const httpStatus = Number(details.status);
    const isErr = Number.isFinite(httpStatus) && httpStatus >= 400;

    if (a === 'SHARED_IP') {
      if (Array.isArray(details.sharedAccounts) && details.sharedAccounts.length > 0) {
        return details.sharedAccounts
          .map(acc => `${acc.name || acc.username || 'CTV'}${acc.clientLabel ? ` (${acc.clientLabel})` : ''}`)
          .join(' · ');
      }
      return '';
    }
    if (a === 'TOOL_BOT' || a === 'BOT_BURST' || a === 'PERSONAL_ABUSE') return '';
    if (a.startsWith('VIEW ') && details.viewSummary) {
      return details.viewSummary;
    }

    if (details.blockedIp) {
      return `Đã chặn IP ${details.blockedIp}${details.reason ? ` (${details.reason})` : ''}`;
    }
    if (details.unblockedIp) {
      return `Đã bỏ chặn IP ${details.unblockedIp}`;
    }
    if (details.clearedSuspiciousCount !== undefined) {
      return `Đã xóa ${details.clearedSuspiciousCount} cảnh báo hoạt động đáng ngờ`;
    }
    if (a === 'POST /auth/login' || details.loginOutcome) {
      const triedUsers = Array.isArray(details.attemptedUsernames)
        ? details.attemptedUsernames.map(x => String(x || '').trim()).filter(Boolean)
        : [];
      if (details.loginOutcome === 'ip_blocked') {
        parts.push(details.blockMode === 'manual' ? 'Bị chặn đăng nhập (IP đang bị Admin chặn)' : 'Bị chặn đăng nhập (IP đang bị tự động khóa tạm)');
      } else if (details.loginOutcome === 'wrong_password') {
        parts.push(`Đăng nhập thất bại (sai mật khẩu${triedUsers.length <= 1 && details.username ? ` · @${details.username}` : ''})`);
      } else if (details.loginOutcome === 'rate_limited') {
        parts.push(`Bị chặn tạm do sai mật khẩu nhiều lần${triedUsers.length <= 1 && details.username ? ` (@${details.username})` : ''}`);
      } else if (details.loginOutcome === 'locked') {
        parts.push(`Tài khoản đang bị khóa${details.username ? ` (@${details.username})` : ''}`);
      } else if (details.loginOutcome === 'maintenance') {
        parts.push('Đăng nhập khi hệ thống đang bảo trì');
      } else {
        parts.push(`Đăng nhập hệ thống${details.username ? ` (@${details.username})` : ''}`);
      }
      if (triedUsers.length > 1) {
        parts.push(`Thử ${triedUsers.length} tài khoản: ${triedUsers.map(u => `@${u}`).join(', ')}`);
      }
      return parts.join(' · ');
    }
    if (a === 'POST /auth/logout') return 'Đăng xuất khỏi hệ thống';

    if (a === 'POST /catalog/preview-fruit') {
      parts.push(`Xem giá ${details.fruitName || 'trái cây'}${details.totalQty ? ` × ${details.totalQty}` : ''}${details.mutationCount > 0 ? ` (${details.mutationCount} đột biến)` : ''}${details.sellPrice !== undefined ? ` · ${money(details.sellPrice)}` : ''}`);
    } else if (a === 'POST /tools/identity/lookup') {
      const target = details.nickname ? `tên "${details.nickname}"` : (details.query ? `ID ${details.query}` : 'nhân vật');
      parts.push(`Tra cứu ${target}${details.resultCount !== undefined ? ` (${details.resultCount} kết quả)` : ''}`);
    } else if (a === 'POST /tools/identity/profile') {
      parts.push(`Xem hồ sơ ${details.roleId ? `ID ${details.roleId}` : (details.suid ? `SUID ${details.suid}` : 'nhân vật')}`);
    } else {
      if (details.category) parts.push(`Mục: ${CAT_LABELS[details.category] || details.category}`);
      if (details.remoteOrderId) parts.push(`Đơn #${details.remoteOrderId}`);
      if (details.sellPrice !== undefined) parts.push(`Giá bán: ${money(details.sellPrice)}`);
      if (details.oldCost !== undefined && details.newCost !== undefined) parts.push(`Giá gốc: ${money(details.oldCost)} → ${money(details.newCost)}`);
      if (details.adjustedCost !== undefined) parts.push(`Giá gốc đối soát: ${money(details.adjustedCost)}`);
      if (details.refundedAmount !== undefined && Number(details.refundedAmount) > 0) parts.push(`Hoàn ví: +${money(details.refundedAmount)}`);
      if (details.amount !== undefined) parts.push(`Số tiền: ${Number(details.amount) >= 0 ? '+' : ''}${money(details.amount)}`);
      if (details.balanceAfter !== undefined) parts.push(`Sau GD: ${money(details.balanceAfter)}`);
      if (details.nickname) parts.push(`Tên tìm: ${details.nickname}${details.resultCount !== undefined ? ` (${details.resultCount} KQ)` : ''}`);
      if (details.query) parts.push(`Tra cứu: ${details.query}${details.resultCount !== undefined ? ` (${details.resultCount} KQ)` : ''}`);
      if (details.roleId) parts.push(`Role ID: ${details.roleId}`);
      if (details.suid) parts.push(`SUID: ${details.suid}`);
      if (details.totalQty !== undefined) parts.push(`Tổng thời tiết: ${details.totalQty} lần`);
      if (details.passwordReset) parts.push('Đặt lại mật khẩu');
      if (details.isLocked === true) parts.push('Đã khóa tài khoản');
      else if (details.isLocked === false) parts.push('Mở khóa tài khoản');
      if (details.note) parts.push(`Ghi chú: ${details.note}`);
    }
    if (isErr) {
      parts.push(details.errorMessage ? `Bị từ chối: ${details.errorMessage}` : `HTTP ${httpStatus}`);
    }
    if (parts.length > 0) return parts.join(' · ');
    if (Number.isFinite(httpStatus) && httpStatus >= 200 && httpStatus < 300) return 'Hoàn tất';
    return '—';
  }

  const IDENTITY_MODES = [
    { key: 'auto', label: '✨ Tự động', placeholder: 'Nhập Tên nhân vật (VD: Kitty), ID Game (RK8C-CKHL-LMGG) hoặc SUID...' },
    { key: 'name', label: '👤 Tên → ID Game', placeholder: 'Nhập tên nhân vật trong game (VD: Kitty, Bong)...' },
    { key: 'role_id', label: '🆔 ID Game → Tên', placeholder: 'Nhập ID Game / Role ID (VD: RK8C-CKHL-LMGG)...' },
    { key: 'suid', label: '🔢 SUID → Tên & ID', placeholder: 'Nhập ID số SUID (VD: 1070894579678792892)...' },
  ];

  function getIdentityState() {
    if (!state.identityTool) {
      state.identityTool = {
        mode: 'auto',
        query: '',
        loading: false,
        error: '',
        clientStatus: { loading: false, connected: false, availableClients: null, checkedAt: null, error: '' },
        lastResult: null, // { query, mode, resolvedBy, decoded, notFoundInGame, players }
        selectedSuid: null,
        selectedDetail: null,
        detailLoadingSuid: null,
        detailError: '',
        history: [],
      };
    }
    return state.identityTool;
  }

  function formatInt(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '—';
    return Math.round(n).toLocaleString('vi-VN');
  }

  async function copyToClipboard(text, label, btnEl) {
    const val = String(text || '').trim();
    if (!val) {
      showToast('Không có dữ liệu để sao chép.');
      return;
    }
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(val);
        ok = true;
      }
    } catch {}
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {}
    }
    if (!ok) {
      showToast('Trình duyệt không cho phép sao chép tự động.');
      return;
    }
    showToast(`Đã sao chép ${label}: ${val}`);
    if (btnEl) {
      const orig = btnEl.dataset.origLabel || btnEl.textContent;
      btnEl.dataset.origLabel = orig;
      btnEl.textContent = '✓ Đã chép';
      btnEl.classList.add('is-copied');
      clearTimeout(Number(btnEl.dataset.copyTimer || 0));
      const tid = setTimeout(() => {
        btnEl.textContent = orig;
        btnEl.classList.remove('is-copied');
      }, 1600);
      btnEl.dataset.copyTimer = String(tid);
    }
  }

  async function loadIdentityClientStatus(force = false) {
    const idState = getIdentityState();
    if (idState.clientStatus.loading) return;
    idState.clientStatus = { ...idState.clientStatus, loading: true, error: '' };
    if (state.currentView === 'identity_tools') renderCurrentView();
    try {
      const r = await apiFetch(`/api/tools/game-clients${force ? '?refresh=1' : ''}`);
      idState.clientStatus = {
        loading: false,
        connected: Boolean(r.connected),
        availableClients: r.availableClients ?? null,
        checkedAt: r.checkedAt || new Date().toISOString(),
        error: '',
      };
      if (r.quota) idState.quota = r.quota;
    } catch (error) {
      idState.clientStatus = {
        loading: false,
        connected: false,
        availableClients: null,
        checkedAt: new Date().toISOString(),
        error: error.message || 'Không thể lấy client từ nguồn.',
      };
      if (error.quota) idState.quota = error.quota;
    }
    if (state.currentView === 'identity_tools') renderCurrentView();
  }

  async function loadIdentityProfileDetail(player) {
    if (!player?.suid) return;
    const idState = getIdentityState();
    const suid = String(player.suid);
    idState.selectedSuid = suid;
    idState.selectedDetail = player.detailLoaded ? player : { ...player };
    idState.detailError = '';
    if (player.detailLoaded) {
      idState.detailLoadingSuid = null;
      if (state.currentView === 'identity_tools') renderCurrentView();
      return;
    }
    idState.detailLoadingSuid = suid;
    if (state.currentView === 'identity_tools') renderCurrentView();
    try {
      const r = await apiFetch('/api/tools/identity/profile', 'POST', { suid });
      if (r.quota) idState.quota = r.quota;
      if (r.availableClients !== undefined && r.availableClients !== null) {
        idState.clientStatus = {
          loading: false,
          connected: true,
          availableClients: r.availableClients,
          checkedAt: new Date().toISOString(),
          error: '',
        };
      }
      if (idState.selectedSuid !== suid) return;
      if (r.player) {
        const merged = {
          ...player,
          ...r.player,
          regionName: r.player.regionName || player.regionName || r.player.region || player.region,
          onlineStatus: r.player.onlineStatus || player.onlineStatus || '',
          photoUrl: r.player.photoUrl || player.photoUrl || null,
          portraitUrl: r.player.portraitUrl || player.portraitUrl || null,
          detailLoaded: true,
        };
        idState.selectedDetail = merged;
        if (Array.isArray(idState.lastResult?.players)) {
          idState.lastResult.players = idState.lastResult.players.map((p) => (p.suid === suid ? merged : p));
        }
      }
    } catch (error) {
      if (idState.selectedSuid === suid) {
        idState.detailError = error.message || 'Chưa tải được chỉ số chi tiết từ client game.';
      }
    } finally {
      if (idState.detailLoadingSuid === suid) idState.detailLoadingSuid = null;
      if (state.currentView === 'identity_tools') renderCurrentView();
    }
  }

  async function runIdentityLookup(customQuery, customMode) {
    const idState = getIdentityState();
    const q = String(customQuery !== undefined ? customQuery : idState.query).trim();
    const mode = customMode || idState.mode || 'auto';
    idState.query = q;
    idState.mode = mode;
    if (!q) {
      showToast('Vui lòng nhập Tên nhân vật hoặc ID Game (Role ID) cần trích xuất.');
      return;
    }
    idState.loading = true;
    idState.error = '';
    idState.errorCode = '';
    idState.detailError = '';
    idState.selectedSuid = null;
    idState.selectedDetail = null;
    idState.detailLoadingSuid = null;
    if (state.currentView === 'identity_tools') renderCurrentView();

    try {
      const r = await apiFetch('/api/tools/identity/lookup?paged=1', 'POST', { query: q, mode });
      if (r.quota) idState.quota = r.quota;
      if (r.availableClients !== undefined && r.availableClients !== null) {
        idState.clientStatus = {
          loading: false,
          connected: true,
          availableClients: r.availableClients,
          checkedAt: new Date().toISOString(),
          error: '',
        };
      }
      const players = Array.isArray(r.players) ? r.players : [];
      idState.lastResult = {
        query: q,
        mode: r.mode || mode,
        resolvedBy: r.resolvedBy || mode,
        cached: Boolean(r.cached),
        fallbackSource: r.fallbackSource || null,
        listUrl: r.listUrl,
        pageInfo: r.pageInfo,
        decoded: r.decoded || null,
        notFoundInGame: Boolean(r.notFoundInGame),
        players,
      };
      idState.history = [q, ...idState.history.filter((item) => item.toLowerCase() !== q.toLowerCase())].slice(0, 6);
      idState.loading = false;

      // Show single exact character passport immediately WITHOUT auto-firing request_profile (saves detail quota; user clicks button if they need full stats)
      if (players.length === 1 && !r.pageInfo?.players?.more) {
        idState.selectedSuid = players[0].suid;
        idState.selectedDetail = players[0];
        if (state.currentView === 'identity_tools') renderCurrentView();
        return;
      }
    } catch (error) {
      idState.loading = false;
      idState.error = error.message || 'Lỗi khi trích xuất dữ liệu nhân vật.';
      idState.errorCode = error.code || '';
      idState.errorStatus = Number(error.status) || 0;
      if (error.quota) idState.quota = error.quota;
      showToast(idState.error);
    }
    if (state.currentView === 'identity_tools') renderCurrentView();
  }

  function renderPlayerAvatarHtml(player, sizeClass = '') {
    const initial = esc((String(player?.nickname || '?').trim().charAt(0) || '?').toUpperCase());
    const primarySrc = player?.portraitUrl || player?.photoUrl || '';
    const fallbackSrc = player?.portraitUrl && player?.photoUrl ? player.photoUrl : '';
    const level = Number(player?.achievementLevel || 0);
    return `
      <div class="id-tool-avatar-wrap ${sizeClass}">
        ${primarySrc
          ? `<img class="id-tool-avatar-img" src="${esc(primarySrc)}" ${fallbackSrc ? `data-fallback-src="${esc(fallbackSrc)}"` : ''} alt="${esc(player?.nickname || 'Avatar')}" loading="lazy" referrerpolicy="no-referrer" />`
          : ''}
        <div class="id-tool-avatar-fallback" ${primarySrc ? 'style="display:none;"' : ''}>${initial}</div>
        ${level > 0 ? `<span class="id-tool-level-pill">Lv.${level}</span>` : ''}
      </div>
    `;
  }

  function renderCopyRowHtml(label, value, copyLabel, highlight = false) {
    const safeVal = String(value || '').trim();
    if (!safeVal) return '';
    return `
      <div class="id-tool-copy-row ${highlight ? 'is-primary' : ''}">
        <div class="id-tool-copy-meta">
          <span class="id-tool-copy-label">${esc(label)}</span>
          <code class="id-tool-copy-value">${esc(safeVal)}</code>
        </div>
        <button type="button" class="${highlight ? 'btn-violet' : 'btn-frost'} id-tool-copy-btn" data-copy-value="${esc(safeVal)}" data-copy-label="${esc(copyLabel)}">
          📋 Sao chép
        </button>
      </div>
    `;
  }

  function renderSelectedPassportHtml(idState) {
    const p = idState.selectedDetail;
    if (!p) return '';
    const isLoadingDetail = idState.detailLoadingSuid === p.suid;
    const regionLabel = p.regionName || p.region || '';
    const stats = p.stats;
    const resolvedBadge = idState.lastResult?.resolvedBy === 'role_id'
      ? '<span class="badge-tag violet">Trích xuất từ ID Game (Role ID)</span>'
      : idState.lastResult?.resolvedBy === 'suid'
      ? '<span class="badge-tag violet">Trích xuất từ ID số (SUID)</span>'
      : '<span class="badge-tag green">Hồ sơ trực tiếp từ Game</span>';

    return `
      <section class="glass-panel id-tool-passport" id="identityPassportPanel">
        <div class="panel-title-row" style="flex-wrap:wrap;gap:10px;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="panel-title-text">🪪 Hồ sơ trích xuất nhân vật</span>
            ${resolvedBadge}
          </div>
          <div class="action-row">
            ${!p.detailLoaded && !isLoadingDetail ? `<button type="button" class="btn-frost" id="btnIdentityLoadDetail">📊 Tải chỉ số hồ sơ</button>` : ''}
            ${(idState.lastResult?.players?.length || 0) > 1 ? `<button type="button" class="btn-frost" id="btnIdentityClosePassport">✕ Đóng chi tiết</button>` : ''}
          </div>
        </div>

        <div class="id-tool-passport-grid">
          <div class="id-tool-passport-hero">
            ${renderPlayerAvatarHtml(p, 'is-lg')}
            <div class="id-tool-passport-heading">
              <div class="id-tool-passport-name">${esc(p.nickname || 'Chưa có tên')}</div>
              <div class="id-tool-meta-chips">
                ${regionLabel ? `<span class="badge-tag violet">📍 ${esc(regionLabel)}</span>` : ''}
                ${p.achievementLevel ? `<span class="badge-tag amber">⭐ Cấp ${p.achievementLevel}</span>` : ''}
                ${p.isOnline ? '<span class="badge-tag green">🟢 Đang online</span>' : p.onlineStatus ? `<span class="badge-tag">${esc(p.onlineStatus)}</span>` : p.lastLogin ? `<span class="badge-tag">🕒 Đăng nhập: ${esc(p.lastLogin)}</span>` : ''}
              </div>
              ${p.introStr ? `<p class="id-tool-bio">“${esc(p.introStr)}”</p>` : ''}
            </div>
          </div>

          <div class="id-tool-copy-stack">
            ${renderCopyRowHtml('Tên nhân vật (In-game)', p.nickname || '—', 'Tên nhân vật', false)}
            ${renderCopyRowHtml('ID Game (Role ID)', p.roleId || '—', 'ID Game (Role ID)', true)}
            ${renderCopyRowHtml('ID số (SUID / Giftcode)', p.suid || '—', 'SUID', false)}
          </div>
        </div>

        ${isLoadingDetail ? `<div class="tool-note" style="margin-top:12px;">⏳ Đang lấy thêm chỉ số tim, lượt thăm & bạn bè từ client game...</div>` : ''}
        ${idState.detailError ? `<div class="tool-note" style="margin-top:12px;color:#a5364b;">⚠️ ${esc(idState.detailError)}</div>` : ''}
        ${stats ? `
          <div class="id-tool-stats-grid">
            <div class="id-tool-stat-box"><span>💗 Tim nhân vật</span><strong>${formatInt(stats.userLikes)}</strong></div>
            <div class="id-tool-stat-box"><span>🏡 Tim nhà</span><strong>${formatInt(stats.homeLikes)}</strong></div>
            <div class="id-tool-stat-box"><span>👥 Người theo dõi</span><strong>${formatInt(stats.followerCount)}</strong></div>
            ${stats.friendCount !== null ? `<div class="id-tool-stat-box"><span>🤝 Bạn bè</span><strong>${formatInt(stats.friendCount)}</strong></div>` : ''}
            <div class="id-tool-stat-box"><span>👀 Thăm hồ sơ</span><strong>${formatInt(stats.totalProfileVisitCount)}</strong></div>
            <div class="id-tool-stat-box"><span>🚪 Thăm nhà</span><strong>${formatInt(stats.totalHomeVisitCount)}</strong></div>
          </div>
        ` : ''}
      </section>
    `;
  }

  function renderIdentityToolsHtml() {
    const idState = getIdentityState();
    const cs = idState.clientStatus;
    const activeModeObj = IDENTITY_MODES.find((m) => m.key === idState.mode) || IDENTITY_MODES[0];

    let clientBadgeHtml = '<span class="badge-tag">⏳ Đang kết nối client nguồn...</span>';
    if (cs.loading) {
      clientBadgeHtml = '<span class="badge-tag amber">⏳ Đang lấy client từ nguồn...</span>';
    } else if (cs.connected) {
      const cnt = cs.availableClients;
      if (cnt !== null && cnt > 0) {
        clientBadgeHtml = `<span class="badge-tag green">🟢 Nguồn sẵn sàng · ${cnt} client game hoạt động</span>`;
      } else if (cnt === 0) {
        clientBadgeHtml = '<span class="badge-tag amber">🟡 Đã kết nối nguồn · Hiện có 0 client game</span>';
      } else {
        clientBadgeHtml = '<span class="badge-tag green">🟢 Đã kết nối máy chủ client nguồn</span>';
      }
    } else if (cs.error) {
      clientBadgeHtml = `<span class="badge-tag red">🔴 ${esc(cs.error)}</span>`;
    }

    const quota = idState.quota;
    let quotaBadgeHtml = '';
    if (quota && !quota.unlimited && (quota.searchRemaining != null || quota.detailRemaining != null)) {
      const sr = quota.searchRemaining;
      const dr = quota.detailRemaining;
      const cls = sr === 0 ? 'red' : sr != null && sr <= 3 ? 'amber' : 'violet';
      const parts = [];
      if (sr != null) parts.push(`Tìm tên: ${sr}`);
      if (dr != null) parts.push(`Hồ sơ: ${dr}`);
      quotaBadgeHtml = `<span class="badge-tag ${cls}" title="Hạn mức tra cứu theo giờ từ nguồn">⏱️ ${esc(parts.join(' · '))}</span>`;
    }

    const modePillsHtml = IDENTITY_MODES.map((m) => `
      <button type="button" class="btn-frost id-tool-mode-btn ${idState.mode === m.key ? 'is-active' : ''}" data-identity-mode="${m.key}">
        ${m.label}
      </button>
    `).join('');

    const historyHtml = idState.history.length > 0
      ? `
        <div class="id-tool-history">
          <span class="tool-note">Gần đây:</span>
          ${idState.history.map((h) => `<button type="button" class="id-tool-history-chip" data-identity-history="${esc(h)}">${esc(h)}</button>`).join('')}
        </div>
      `
      : '';

    let resultsHtml = '';
    const res = idState.lastResult;
    if (idState.loading) {
      resultsHtml = `
        <section class="glass-panel" style="text-align:center;padding:30px 18px;">
          <div style="font-size:15px;font-weight:600;color:var(--color-pure-white);">⏳ Đang truy vấn client game từ nguồn...</div>
          <p class="tool-note" style="margin-top:6px;">Đang tìm nhân vật và trích xuất ID Game (Role ID) / Tên nhân vật trực tiếp.</p>
        </section>
      `;
    } else if (idState.error) {
      const isQuotaErr = idState.errorStatus === 429 ||
        idState.errorCode === 'UPSTREAM_SEARCH_QUOTA' ||
        idState.errorCode === 'UPSTREAM_LOOKUP_QUOTA' ||
        idState.errorCode === 'UPSTREAM_LOOKUP_RESERVED' ||
        idState.errorCode === 'CTV_LOOKUP_QUOTA';
      resultsHtml = isQuotaErr
        ? `
          <section class="glass-panel">
            <div class="lookup-quota-alert">
              <div class="lookup-quota-alert-head">
                <strong>⏱️ Tạm giới hạn tra cứu để bảo vệ hạn mức đặt đơn</strong>
              </div>
              <div class="lookup-quota-alert-msg">${esc(idState.error)}</div>
              <div class="lookup-quota-actions">
                <button type="button" class="btn-violet" id="btnIdentitySwitchRoleId" style="padding:6px 12px;font-size:12px;">🆔 Chuyển sang tra bằng ID Game (Role ID)</button>
              </div>
            </div>
          </section>
        `
        : `
          <section class="glass-panel">
            <div class="tool-warning" style="background:rgba(228,109,76,0.14);color:#a5364b;">
              ⚠️ ${esc(idState.error)}
            </div>
          </section>
        `;
    } else if (res) {
      const players = Array.isArray(res.players) ? res.players : [];
      if (players.length === 0) {
        if (res.notFoundInGame && res.decoded) {
          resultsHtml = `
            <section class="glass-panel">
              <div class="tool-warning" style="margin-bottom:14px;">
                ⚠️ Định dạng mã hợp lệ nhưng client game không tìm thấy nhân vật đang tồn tại cho mã này (có thể sai ký tự hoặc tài khoản đã xóa).
              </div>
              <div class="id-tool-copy-stack">
                ${renderCopyRowHtml('ID Game (Role ID) đã chuẩn hóa', res.decoded.roleId, 'ID Game (Role ID)', true)}
                ${renderCopyRowHtml('ID số (SUID) giải mã tương ứng', res.decoded.suid, 'SUID', false)}
              </div>
            </section>
          `;
        } else {
          resultsHtml = `
            <section class="glass-panel" style="text-align:center;padding:28px 18px;">
              <div style="font-size:15px;font-weight:600;color:var(--color-pure-white);">Không tìm thấy nhân vật phù hợp cho “${esc(res.query)}”</div>
              <p class="tool-note" style="margin-top:6px;">Hãy kiểm tra lại chính tả tên nhân vật (có dấu / ký tự đặc biệt) hoặc dán đúng mã ID Game dạng <code>XXXX-XXXX-XXXX</code>.</p>
            </section>
          `;
        }
      } else {
        const passportHtml = renderSelectedPassportHtml(idState);
        const listHtml = players.length > 1 || !idState.selectedDetail
          ? `
            <section class="glass-panel">
              <div class="panel-title-row" style="flex-wrap:wrap;gap:8px;">
                <span class="panel-title-text">📋 Kết quả trích xuất (${idState.lastResult?.pageInfo?.players?.total ?? players.length} nhân vật${idState.lastResult?.cached ? ' · bộ nhớ đệm nhanh' : ''})</span>
                <span class="tool-note">Nhấn nút sao chép nhanh hoặc bấm vào nhân vật để xem hồ sơ chi tiết</span>
              </div>
              <div class="id-tool-results-grid">
                ${players.map((p, idx) => {
                  const isSel = idState.selectedSuid === p.suid;
                  const reg = p.regionName || p.region || '';
                  return `
                    <article class="id-tool-card ${isSel ? 'is-selected' : ''}" data-identity-open="${idx}">
                      <div class="id-tool-card-top">
                        ${renderPlayerAvatarHtml(p)}
                        <div class="id-tool-card-info">
                          <div class="id-tool-card-name">${esc(p.nickname || 'Chưa có tên')}</div>
                          <div class="id-tool-card-sub">
                            ${reg ? `<span>📍 ${esc(reg)}</span>` : ''}
                            ${p.isOnline ? '<span style="color:#24705e;font-weight:600;">· Online</span>' : p.onlineStatus ? `<span>· ${esc(p.onlineStatus)}</span>` : ''}
                          </div>
                        </div>
                      </div>

                      <div class="id-tool-card-ids">
                        <div class="id-tool-mini-row">
                          <span class="id-tool-mini-lbl">ID Game</span>
                          <code class="id-tool-mini-val is-accent">${esc(p.roleId || '—')}</code>
                        </div>
                        <div class="id-tool-mini-row">
                          <span class="id-tool-mini-lbl">SUID</span>
                          <code class="id-tool-mini-val">${esc(p.suid)}</code>
                        </div>
                      </div>

                      <div class="id-tool-card-actions">
                        <button type="button" class="btn-frost id-tool-sm-btn" data-copy-value="${esc(p.nickname)}" data-copy-label="Tên nhân vật">📋 Chép tên</button>
                        <button type="button" class="btn-violet id-tool-sm-btn" data-copy-value="${esc(p.roleId || '')}" data-copy-label="ID Game (Role ID)">📋 Chép ID Game</button>
                        <button type="button" class="btn-frost id-tool-sm-btn" data-copy-value="${esc(p.suid)}" data-copy-label="SUID">🔢 SUID</button>
                        <button type="button" class="btn-frost id-tool-sm-btn" data-identity-detail="${idx}">👤 Hồ sơ</button>
                      </div>
                    </article>
                  `;
                }).join('')}
              </div>
              ${moreButton(idState.lastResult, 'players')}
            </section>
          `
          : '';
        resultsHtml = passportHtml + listHtml;
      }
    } else {
      resultsHtml = `
        <section class="glass-panel id-tool-guide">
          <div class="id-tool-guide-grid">
            <div class="stat-subcard">
              <div style="font-weight:700;color:var(--color-pure-white);margin-bottom:4px;">👤 Tên nhân vật → ID Game</div>
              <p class="tool-note">Gõ tên nhân vật Play Together (VD: <strong>Kitty</strong>, <strong>Bong</strong>) để lấy danh sách nhân vật từ client nguồn kèm <strong>ID Game (Role ID)</strong> chuẩn xác.</p>
            </div>
            <div class="stat-subcard">
              <div style="font-weight:700;color:var(--color-pure-white);margin-bottom:4px;">🆔 ID Game (Role ID) → Tên nhân vật</div>
              <p class="tool-note">Dán mã <strong>XXXX-XXXX-XXXX</strong> (VD: <strong>RK8C-CKHL-LMGG</strong>) để giải mã SUID và truy vấn tên nhân vật, khu vực, cấp độ, tim trực tiếp trong game.</p>
            </div>
            <div class="stat-subcard">
              <div style="font-weight:700;color:var(--color-pure-white);margin-bottom:4px;">📋 Sao chép 1 chạm</div>
              <p class="tool-note">Mỗi kết quả đều hiển thị sẵn nút sao chép nhanh <strong>Tên nhân vật</strong>, <strong>ID Game (Role ID)</strong> và <strong>SUID</strong>.</p>
            </div>
          </div>
        </section>
      `;
    }

    return `
      <section class="glass-panel">
        <div class="panel-title-row" style="flex-wrap:wrap;gap:10px;">
          <div>
            <div class="panel-title-text">🔎 Trích xuất ID Game / Tên nhân vật</div>
            <div class="tool-note" style="margin-top:3px;">Kết nối trực tiếp client nguồn Play Together để tra cứu hai chiều Tên nhân vật ⇄ ID Game (Role ID) & SUID.</div>
          </div>
          <div class="action-row">
            ${clientBadgeHtml}
            ${quotaBadgeHtml}
            <button type="button" class="btn-frost" id="btnIdentityRefreshClients" ${cs.loading ? 'disabled' : ''}>↻ Lấy lại client</button>
          </div>
        </div>

        <div class="id-tool-mode-bar" role="tablist" aria-label="Chế độ trích xuất">
          ${modePillsHtml}
        </div>

        <form id="identityLookupForm" class="id-tool-search-form">
          <div class="id-tool-input-wrap">
            <input
              type="text"
              id="identityLookupInput"
              class="input-box"
              maxlength="80"
              autocomplete="off"
              spellcheck="false"
              placeholder="${esc(activeModeObj.placeholder)}"
              value="${esc(idState.query)}"
            />
            ${idState.query ? '<button type="button" class="id-tool-clear-btn" id="btnIdentityClearInput" aria-label="Xóa từ khóa">✕</button>' : ''}
          </div>
          <button type="submit" class="btn-violet" id="btnIdentityLookupSubmit" ${idState.loading ? 'disabled' : ''}>
            ${idState.loading ? '⏳ Đang trích xuất...' : '🔍 Trích xuất'}
          </button>
        </form>

        ${historyHtml}
      </section>

      ${resultsHtml}
    `;
  }

  function bindIdentityToolsEvents() {
    bindMore(document.getElementById('mainViewContainer'), getIdentityState().lastResult, renderCurrentView);
    const idState = getIdentityState();

    document.getElementById('btnIdentityRefreshClients')?.addEventListener('click', () => {
      loadIdentityClientStatus(true);
    });

    document.querySelectorAll('[data-identity-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        idState.mode = btn.dataset.identityMode || 'auto';
        renderCurrentView();
        document.getElementById('identityLookupInput')?.focus();
      });
    });

    const inputEl = document.getElementById('identityLookupInput');
    inputEl?.addEventListener('input', (e) => {
      idState.query = e.target.value;
    });

    document.getElementById('btnIdentitySwitchRoleId')?.addEventListener('click', () => {
      idState.mode = 'role_id';
      idState.error = '';
      idState.errorCode = '';
      renderCurrentView();
      document.getElementById('identityLookupInput')?.focus();
    });

    document.getElementById('btnIdentityClearInput')?.addEventListener('click', () => {
      idState.query = '';
      idState.error = '';
      renderCurrentView();
      document.getElementById('identityLookupInput')?.focus();
    });

    document.getElementById('identityLookupForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = document.getElementById('identityLookupInput')?.value ?? idState.query;
      runIdentityLookup(q, idState.mode);
    });

    document.querySelectorAll('[data-identity-history]').forEach((btn) => {
      btn.addEventListener('click', () => {
        runIdentityLookup(btn.dataset.identityHistory || '', 'auto');
      });
    });

    document.querySelectorAll('[data-copy-value]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyToClipboard(btn.dataset.copyValue || '', btn.dataset.copyLabel || 'nội dung', btn);
      });
    });

    const openPlayerByIdx = (idx) => {
      const list = idState.lastResult?.players || [];
      const player = list[Number(idx)];
      if (!player) return;
      loadIdentityProfileDetail(player);
      setTimeout(() => {
        document.getElementById('identityPassportPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 30);
    };

    document.querySelectorAll('[data-identity-detail]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPlayerByIdx(btn.dataset.identityDetail);
      });
    });

    document.querySelectorAll('[data-identity-open]').forEach((card) => {
      card.addEventListener('click', () => {
        openPlayerByIdx(card.dataset.identityOpen);
      });
    });

    document.getElementById('btnIdentityLoadDetail')?.addEventListener('click', () => {
      if (idState.selectedDetail) loadIdentityProfileDetail(idState.selectedDetail);
    });

    document.getElementById('btnIdentityClosePassport')?.addEventListener('click', () => {
      idState.selectedSuid = null;
      idState.selectedDetail = null;
      idState.detailError = '';
      renderCurrentView();
    });

    // Safe avatar image fallback without inline onerror attributes
    document.querySelectorAll('.id-tool-avatar-img').forEach((img) => {
      img.addEventListener('error', () => {
        const fb = img.dataset.fallbackSrc;
        if (fb && img.src !== fb) {
          img.removeAttribute('data-fallback-src');
          img.src = fb;
          return;
        }
        img.style.display = 'none';
        const fallbackEl = img.parentElement?.querySelector('.id-tool-avatar-fallback');
        if (fallbackEl) fallbackEl.style.display = 'grid';
      });
    });
  }

  let activityVersion = 0;
  async function loadCtvActivityPanel(ctvId, silent = false) {
    if (state.user?.role !== 'admin' || !ctvId) return;
    const version = ++activityVersion;
    state.adminMonitorActivityCtvId = ctvId;
    if (!silent && state.adminMonitorActivityData?.ctv?.id !== ctvId) {
      state.adminMonitorActivityLoading = true;
      if (state.currentView === 'admin_monitor') renderCurrentView();
    }
    try {
      const response = await apiFetch(`/api/admin/monitor/ctv/${encodeURIComponent(ctvId)}?only=events&events=20`);
      if (version !== activityVersion || state.user?.role !== 'admin' || state.adminMonitorActivityCtvId !== ctvId) return;
      state.adminMonitorActivityData = response;
    } catch (error) {
      if (!silent) showToast(error.message);
    } finally {
      if (version === activityVersion) {
        state.adminMonitorActivityLoading = false;
        if (state.currentView === 'admin_monitor') renderCurrentView();
      }
    }
  }

  let detailVersion = 0;
  async function loadAdminMonitorCtvDetail(ctvId, silent = false, retain = false) {
    if (state.user?.role !== 'admin' || !ctvId) return;
    state.adminMonitorCtvId = ctvId;
    const version = ++detailVersion;
    if (!silent) {
      state.adminMonitorCtvLoading = true;
      if (state.currentView === 'admin_monitor') renderCurrentView();
    }
    try {
      const qs = retainedPages(retain ? state.adminMonitorCtvDetail : null);
      qs.set('q', state.adminMonitorCtvOrderSearch || '');
      qs.set('tab', state.adminMonitorCtvTab || 'orders');
      if (state.adminMonitorCtvCatFilter && state.adminMonitorCtvCatFilter !== 'all') qs.set('category', state.adminMonitorCtvCatFilter);
      const response = await apiFetch(`/api/admin/monitor/ctv/${encodeURIComponent(ctvId)}?${qs}`);
      if (version !== detailVersion || state.user?.role !== 'admin' || state.adminMonitorCtvId !== ctvId) return;
      state.adminMonitorCtvDetail = response;
    } catch (error) {
      if (!silent) showToast(error.message);
    } finally {
      if (version === detailVersion) {
        state.adminMonitorCtvLoading = false;
        if (state.currentView === 'admin_monitor') renderCurrentView();
      }
    }
  }

  function retainedPages(previous) {
    const qs = new URLSearchParams({ paged: '1' });
    for (const key of Object.keys(previous?.pageInfo || {})) {
      if (previous[key]?.length > 10) qs.set('keep_' + key, String(previous[key].length));
    }
    return qs;
  }

  let monitorVersion = 0;
  async function loadAdminMonitor(retain = false) {
    if (state.user?.role !== 'admin') return;
    try {
      const version = ++monitorVersion;
      const qs = retainedPages(retain === true ? state.adminMonitor : null);
      const response = await apiFetch('/api/admin/monitor?' + qs);
      if (version !== monitorVersion || state.user?.role !== 'admin' || state.currentView !== 'admin_monitor') return;
      state.adminMonitor = response;

      const tasks = [];
      if (state.adminMonitorCtvId) tasks.push(loadAdminMonitorCtvDetail(state.adminMonitorCtvId, true, retain === true));
      if (state.adminMonitorActivityCtvId) tasks.push(loadCtvActivityPanel(state.adminMonitorActivityCtvId, true));
      if (tasks.length) {
        await Promise.all(tasks);
        return;
      }
      if (state.currentView === 'admin_monitor') renderCurrentView();
    } catch (error) { showToast(error.message); }
  }

  function renderClientMetaChip(ip, clientLabel, clientKind, activeSessions = 0, clientType = '', clientReason = '', showReasonInline = false) {
    const cleanIp = ip && ip !== 'unknown' ? String(ip) : '';
    const cleanLabel = clientLabel ? String(clientLabel) : '';
    const cleanReason = clientReason ? String(clientReason) : '';
    const isScript = clientKind === 'script';
    const isInApp = !isScript && (clientType === 'inapp' || (clientKind === 'browser' && /^(TikTok|Zalo|Facebook|Messenger|Instagram|Threads|Telegram|Discord|LINE|WeChat|X \(Twitter\)|Shopee|Google App|Snapchat|CapCut|Viber|WhatsApp|Trình duyệt trong app)\b/i.test(cleanLabel)));
    const isUnknown = !isScript && clientKind === 'unknown';
    const sess = Number(activeSessions || 0);
    if (!cleanIp && !cleanLabel && sess <= 1) return '';
    const bits = [];
    if (cleanLabel) {
      const pillCls = isScript ? ' is-script' : (isInApp ? ' is-inapp' : (isUnknown ? ' is-unknown' : ''));
      const pillTitle = isScript
        ? (cleanReason || 'Phát hiện dấu hiệu Tool / Bot / Script tự động')
        : (isInApp
          ? 'Trình duyệt tích hợp trong ứng dụng (người dùng thật)'
          : (isUnknown ? 'Ứng dụng hoặc trình duyệt chưa rõ tên (có header hợp lệ)' : 'Trình duyệt web tiêu chuẩn'));
      bits.push(`<span class="monitor-client-pill${pillCls}" title="${esc(pillTitle)}">${isScript ? '⚠️ ' : ''}${esc(cleanLabel)}</span>`);
    }
    if (cleanIp) {
      bits.push(`<span class="monitor-ip-pill">IP: ${esc(cleanIp)}</span>`);
    }
    if (sess > 1) {
      bits.push(`<span class="monitor-session-pill">${sess} phiên</span>`);
    }
    const reasonHtml = showReasonInline && isScript && cleanReason
      ? `<div class="monitor-script-reason">${esc(cleanReason)}</div>`
      : '';
    return `<div class="monitor-client-meta">${bits.join('')}</div>${reasonHtml}`;
  }

  const monitorTable = (headers, rows, extraCls = '') => `<div class="table-wrap"><table class="data-table${extraCls ? ' ' + extraCls : ''}"><thead><tr>${headers.map(title => `<th>${title}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="${headers.length}" style="text-align:center;color:var(--color-fog-veil);padding:18px;">Chưa có dữ liệu</td></tr>`}</tbody></table></div>`;

  function renderEventTableHtml(events, targetCtvId = null) {
    const safeEvents = Array.isArray(events) ? events : [];
    const rows = safeEvents.map(ev => {
      const httpStatus = Number(ev?.details?.status);
      const isErr = Number.isFinite(httpStatus) && httpStatus >= 400;
      const isAdminOnCtv = Boolean(targetCtvId && ev.actorId && ev.actorId !== targetCtvId);
      const clientHtml = renderClientMetaChip(
        ev?.details?.ip,
        ev?.details?.clientLabel,
        ev?.details?.clientKind,
        0,
        ev?.details?.clientType,
        ev?.details?.clientReason,
        true
      );
      return `<tr${isErr ? ' class="audit-row-error"' : ''}>
        <td style="white-space:nowrap;font-size:12px;">${esc(date(ev.createdAt))}</td>
        <td style="white-space:nowrap;"><strong>${esc(ev.actorName || '—')}</strong>${isAdminOnCtv ? ' <span class="badge-tag violet monitor-mini-badge">Admin</span>' : `<div class="tool-note">${ev.actorRole === 'admin' ? 'Admin' : ev.actorRole === 'ctv' ? 'CTV' : esc(ev.actorRole || '')}</div>`}</td>
        <td><strong>${esc(formatAuditAction(ev.action, ev.details))}</strong></td>
        <td style="font-size:12px;color:var(--color-moon-mist);"><div>${esc(formatAuditDetails(ev.details, ev.action))}</div>${clientHtml}</td>
      </tr>`;
    }).join('');
    return monitorTable(['Thời điểm', 'Tài khoản', 'Hoạt động', 'Chi tiết'], rows, 'monitor-compact-table');
  }

  function renderSuspiciousPanelHtml(data) {
    const items = Array.isArray(data?.suspiciousActivities) ? data.suspiciousActivities.slice(0, 10) : [];
    const blockedIps = Array.isArray(data?.blockedIps) ? data.blockedIps : [];
    const blockedIpMap = new Map(blockedIps.map(b => [b.ip, b]));
    const meta = data?.suspiciousMeta || { maxItems: 10, spamThreshold: 10 };
    const maxItems = Number(meta.maxItems || 10);
    const typeLabels = {
      admin_login_attempt: 'Dò mật khẩu Admin',
      login_ip_blocked: 'Tự động chặn IP',
      tool_bot: 'Tool / Bot tự động',
      bot_burst: 'Tốc độ Bot / Auto-click',
      personal_abuse: 'Spam mục đích cá nhân',
      shared_ip: 'Dùng chung IP',
      action_spam: 'Spam thao tác',
      rate_limit: 'Vượt tốc độ',
      unauthorized_attempt: 'Vượt quyền',
      failed_login_burst: 'Sai mật khẩu liên tiếp',
      repeated_errors: 'Lỗi liên tiếp',
    };
    const loginAttackItems = items.filter(x => x.type === 'admin_login_attempt' || x.type === 'login_ip_blocked');
    const toolBotItems = items.filter(x => x.type === 'tool_bot' || x.type === 'bot_burst');
    const personalAbuseItems = items.filter(x => x.type === 'personal_abuse');
    const priorityAlerts = [...loginAttackItems, ...toolBotItems, ...personalAbuseItems];
    const priorityBannerHtml = priorityAlerts.length > 0
      ? `<div class="monitor-abuse-banner" id="monitorAbuseSummaryBanner">
          <div class="monitor-abuse-head">
            <span>🚨</span>
            <strong>Cảnh báo trọng điểm:</strong>
            ${loginAttackItems.length > 0 ? `<span class="badge-tag red monitor-mini-badge">${loginAttackItems.length} Dò mật khẩu / Chặn IP</span>` : ''}
            ${toolBotItems.length > 0 ? `<span class="badge-tag red monitor-mini-badge">${toolBotItems.length} Tool / Bot tự động</span>` : ''}
            ${personalAbuseItems.length > 0 ? `<span class="badge-tag amber monitor-mini-badge">${personalAbuseItems.length} Nghi spam mục đích cá nhân</span>` : ''}
          </div>
          <div class="monitor-abuse-list">
            ${priorityAlerts.slice(0, 5).map(item => `
              <button type="button" class="monitor-abuse-chip${item.severity === 'high' ? ' is-high' : ''}" ${item.actorId && item.actorId !== 'anonymous' && item.type !== 'admin_login_attempt' ? `data-open-ctv-activity="${esc(item.actorId)}"` : ''}>
                <strong>${esc(item.actorName)}</strong> · <span>${esc(typeLabels[item.type] || 'Cảnh báo')}</span> (${Number(item.count || 1)} lần)${item.details?.ip && item.details.ip !== 'unknown' ? ` · <em>${esc(item.details.ip)}</em>` : ''}${item.details?.clientLabel ? ` · <em>${esc(item.details.clientLabel)}</em>` : ''}
              </button>
            `).join('')}
          </div>
        </div>`
      : '';
    const blockedIpsBannerHtml = blockedIps.length > 0
      ? `<div class="monitor-blocked-ip-banner" id="monitorBlockedIpsBanner">
          <div class="monitor-blocked-ip-head">
            <span>🚫</span>
            <strong>IP đang bị chặn (${blockedIps.length})</strong>
            <span class="tool-note">Các IP bị tự động khóa tạm (30 phút) hoặc Admin chặn thủ công</span>
          </div>
          <div class="monitor-blocked-ip-list">
            ${blockedIps.map(b => {
              const modeLabel = b.mode === 'manual'
                ? 'Admin chặn thủ công'
                : `Tự động khóa · còn ${Number(b.remainingMinutes || 1)} phút`;
              const triedText = Array.isArray(b.usernames) && b.usernames.length > 0
                ? ` · Thử: ${b.usernames.map(u => `@${u}`).join(', ')}`
                : '';
              return `<div class="monitor-blocked-ip-row">
                <div class="monitor-blocked-ip-info">
                  <span class="monitor-ip-pill is-alert">IP: ${esc(b.ip)}</span>
                  <span class="badge-tag ${b.mode === 'manual' ? 'red' : 'amber'} monitor-mini-badge">${esc(modeLabel)}</span>
                  <span class="tool-note">${esc(b.reason || '')}${esc(triedText)}</span>
                </div>
                <button type="button" class="monitor-ip-action-btn is-unblock" data-unblock-ip="${esc(b.ip)}">Bỏ chặn</button>
              </div>`;
            }).join('')}
          </div>
        </div>`
      : '';
    const rows = items.map(item => {
      const isHigh = item.severity === 'high';
      const detailText = formatAuditDetails(item.details, item.action);
      const hasActorCtv = item.actorId && item.actorId !== 'anonymous' && item.type !== 'admin_login_attempt';
      const actorCell = hasActorCtv
        ? `<button type="button" class="suspicious-ctv-link" data-open-ctv-activity="${esc(item.actorId)}" title="Xem 20 hoạt động gần nhất trong ngày của ${esc(item.actorName)}"><strong>${esc(item.actorName)}</strong>${item.actorUsername ? `<div class="tool-note">@${esc(item.actorUsername)}</div>` : ''}</button>`
        : `<strong>${esc(item.actorName)}</strong>${item.actorUsername ? `<div class="tool-note">@${esc(item.actorUsername)}</div>` : ''}`;
      const countText = item.type === 'shared_ip'
        ? `${Number(item.count || 2)} CTV`
        : `${Number(item.count || 1)} lần`;
      const clientHtml = renderClientMetaChip(
        item.details?.ip,
        item.details?.clientLabel,
        item.details?.clientKind,
        0,
        item.details?.clientType,
        item.details?.clientReason,
        false
      );
      const rowIp = item.details?.ip ? String(item.details.ip).trim() : '';
      const canManageIp = Boolean(rowIp && !['unknown', '127.0.0.1', '::1', 'localhost'].includes(rowIp));
      const blockedEntry = canManageIp ? blockedIpMap.get(rowIp) : null;
      const ipActionHtml = canManageIp
        ? (blockedEntry?.mode === 'manual'
          ? `<div class="monitor-row-ip-actions"><span class="badge-tag red monitor-mini-badge">Đã chặn cứng</span><button type="button" class="monitor-ip-action-btn is-unblock" data-unblock-ip="${esc(rowIp)}">Bỏ chặn IP</button></div>`
          : `<div class="monitor-row-ip-actions">${blockedEntry?.mode === 'auto' ? `<span class="badge-tag amber monitor-mini-badge">Đang khóa tạm ${Number(blockedEntry.remainingMinutes || 1)}p</span>` : ''}<button type="button" class="monitor-ip-action-btn is-block" data-block-ip="${esc(rowIp)}" data-block-reason="${esc(item.reason || typeLabels[item.type] || 'Hoạt động đáng ngờ')}">${blockedEntry?.mode === 'auto' ? 'Chặn cứng IP' : 'Chặn IP'}</button>${blockedEntry?.mode === 'auto' ? `<button type="button" class="monitor-ip-action-btn is-unblock" data-unblock-ip="${esc(rowIp)}">Mở khóa</button>` : ''}</div>`)
        : '';
      return `<tr class="suspicious-row ${isHigh ? 'is-high' : 'is-medium'}">
        <td style="white-space:nowrap;font-size:12px;">${esc(date(item.updatedAt || item.createdAt))}</td>
        <td>${actorCell}</td>
        <td style="white-space:nowrap;"><span class="badge-tag ${isHigh ? 'red' : 'amber'} monitor-mini-badge">${esc(typeLabels[item.type] || 'Bất thường')} · ${countText}</span></td>
        <td><strong>${esc(formatAuditAction(item.action, item.details))}</strong></td>
        <td style="font-size:12px;"><div>${esc(item.reason || '—')}</div>${detailText && detailText !== '—' && detailText !== 'Hoàn tất' ? `<div class="tool-note">${esc(detailText)}</div>` : ''}${clientHtml}${ipActionHtml}</td>
      </tr>`;
    }).join('');
    return `<section class="glass-panel monitor-suspicious-panel${items.length > 0 || blockedIps.length > 0 ? ' has-alerts' : ''}" id="monitorSuspiciousPanel">
      <div class="panel-title-row" style="flex-wrap:wrap;gap:8px;">
        <span class="panel-title-text">
          <span>🚨 Hoạt động đáng ngờ &amp; An toàn bảo mật</span>
          <span class="badge-tag ${items.length > 0 ? 'red' : 'green'}">${items.length}/${maxItems} mục</span>
        </span>
        <div class="tool-actions" style="margin:0;">
          ${items.length > 0 ? button('🗑️ Xóa hết', 'data-clear-suspicious', '', 'monitor-act-btn btn-frost') : ''}
          ${button('↻ Làm mới', 'data-refresh-monitor', '', 'monitor-act-btn btn-frost')}
        </div>
      </div>
      <p class="tool-note" style="margin:0 0 12px;">
        Tự động cảnh báo &amp; chặn khi phát hiện <strong>dò mật khẩu Quản trị viên</strong>, <strong>IP dò sai nhiều tài khoản (tự khóa 30 phút)</strong>, <strong>Tool / Script / Bot tự động</strong> (Python, Node, cURL, Postman, WebDriver/Headless), <strong>tốc độ thao tác kiểu Bot</strong>, <strong>spam công cụ cho mục đích cá nhân</strong>, dùng chung IP (≥2 CTV), lặp thao tác (&gt;${Number(meta.spamThreshold || 10)} lần/5 phút), vượt tốc độ (429), sai mật khẩu liên tiếp hoặc vượt quyền (403). Giới hạn ${maxItems} mục — tự làm mới lúc 00:00 mỗi ngày (giờ VN).
      </p>
      ${priorityBannerHtml}
      ${blockedIpsBannerHtml}
      ${monitorTable(
        ['Thời điểm', 'Tài khoản', 'Cảnh báo', 'Thao tác', 'Chi tiết'],
        rows || `<tr><td colspan="5" class="tool-note" style="text-align:center;padding:18px;">Chưa phát hiện hoạt động đáng ngờ nào.</td></tr>`,
        'monitor-compact-table'
      )}
    </section>`;
  }

  function renderCtvActivityPanelHtml(data) {
    const ctvSummary = Array.isArray(data?.ctvActivitySummary)
      ? data.ctvActivitySummary
      : (Array.isArray(data?.ctvs) ? data.ctvs.filter(u => u.id).map(u => ({
        id: u.id,
        name: u.name,
        username: u.username,
        isLocked: Boolean(u.isLocked),
        recentEventCount: 0,
        lastActivityAt: u.lastSeenAt || null,
        lastActivityAction: null,
        lastIp: null,
        lastClientLabel: null,
        lastClientKind: null,
        lastClientType: null,
        lastClientReason: null,
        activeSessions: 0,
        sharedIpPeers: [],
        suspiciousTypes: [],
        suspiciousCount: 0,
      })) : []);
    const sharedIpGroups = Array.isArray(data?.sharedIpGroups) ? data.sharedIpGroups : [];
    const sharedBannerHtml = sharedIpGroups.length > 0
      ? `<div class="monitor-shared-ip-banner" id="monitorSharedIpBanner">
          <div class="monitor-shared-ip-head">
            <span>⚠️</span>
            <strong>Cảnh báo dùng chung IP (${sharedIpGroups.length} nhóm)</strong>
            <span class="tool-note">Các CTV dưới đây đang truy cập từ cùng một địa chỉ IP trong 30 phút gần nhất</span>
          </div>
          ${sharedIpGroups.map(grp => `
            <div class="monitor-shared-ip-row">
              <span class="monitor-ip-pill is-alert">IP: ${esc(grp.ip)}</span>
              <div class="monitor-shared-ip-accounts">
                ${(grp.accounts || []).map(acc => `
                  <button type="button" class="monitor-shared-ip-chip${acc.clientKind === 'script' ? ' is-script' : ''}" data-open-ctv-activity="${esc(acc.id)}" title="Xem 20 hoạt động gần nhất trong ngày của ${esc(acc.name)}">
                    <strong>${esc(acc.name)}</strong>${acc.username ? ` <span class="tool-note">@${esc(acc.username)}</span>` : ''}${acc.clientLabel ? ` · <span>${esc(acc.clientLabel)}</span>` : ''}
                  </button>
                `).join('')}
              </div>
            </div>
          `).join('')}
        </div>`
      : '';
    const selectedId = state.adminMonitorActivityCtvId;
    const actData = state.adminMonitorActivityData;
    const cardsHtml = ctvSummary.length === 0
      ? `<p class="tool-note">Chưa có tài khoản CTV nào.</p>`
      : `<div class="monitor-activity-ctv-grid">
          ${ctvSummary.map(c => {
            const active = selectedId === c.id;
            const sharedPeers = Array.isArray(c.sharedIpPeers) ? c.sharedIpPeers : [];
            const suspTypes = Array.isArray(c.suspiciousTypes) ? c.suspiciousTypes : [];
            const isShared = sharedPeers.length > 0;
            const isScript = c.lastClientKind === 'script';
            const hasToolBot = isScript || suspTypes.includes('tool_bot') || suspTypes.includes('bot_burst');
            const hasPersonalAbuse = suspTypes.includes('personal_abuse');
            const hasWarn = Number(c.suspiciousCount || 0) > 0 || isShared || hasToolBot;
            const lastText = c.lastActivityAction
              ? `${formatAuditAction(c.lastActivityAction, { category: c.lastActivityCategory })}${c.lastActivityAt ? ` · ${date(c.lastActivityAt)}` : ''}`
              : 'Chưa có hoạt động gần đây';
            const clientHtml = renderClientMetaChip(
              c.lastIp,
              c.lastClientLabel,
              c.lastClientKind,
              c.activeSessions,
              c.lastClientType,
              c.lastClientReason,
              false
            );
            return `<button type="button" class="monitor-activity-ctv-card${active ? ' is-active' : ''}${hasWarn ? ' has-warning' : ''}" data-open-ctv-activity="${esc(c.id)}">
              <div class="monitor-activity-ctv-head">
                <div style="min-width:0;text-align:left;">
                  <strong style="color:var(--color-pure-white);font-size:13.5px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(c.name)}</strong>
                  <span class="tool-note">@${esc(c.username || '—')}${c.isLocked ? ' · Đã khóa' : ''}</span>
                </div>
                <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;justify-content:flex-end;flex-shrink:0;">
                  ${hasToolBot ? `<span class="badge-tag red monitor-mini-badge" title="${esc(c.lastClientReason || 'Phát hiện dấu hiệu Tool / Bot tự động')}">Tool / Bot</span>` : ''}
                  ${hasPersonalAbuse ? `<span class="badge-tag amber monitor-mini-badge" title="Nghi lạm dụng công cụ tra cứu / làm mới cho mục đích cá nhân">Spam cá nhân</span>` : ''}
                  ${isShared ? `<span class="badge-tag red monitor-mini-badge" title="Dùng chung IP với: ${esc(sharedPeers.join(', '))}">Chung IP</span>` : ''}
                  ${Number(c.suspiciousCount || 0) > 0 ? `<span class="badge-tag red monitor-mini-badge">${Number(c.suspiciousCount)} đáng ngờ</span>` : ''}
                  <span class="badge-tag ${c.recentEventCount > 0 ? 'green' : ''} monitor-mini-badge">${Math.min(20, Number(c.recentEventCount || 0))}/20</span>
                </div>
              </div>
              <div class="monitor-activity-ctv-last">${esc(lastText)}</div>
              ${clientHtml}
            </button>`;
          }).join('')}
        </div>`;

    let selectedHtml = '';
    if (selectedId) {
      const selectedSummary = ctvSummary.find(c => c.id === selectedId);
      const ctvName = actData?.ctv?.id === selectedId ? actData.ctv.name : (selectedSummary?.name || 'CTV');
      const ctvUsername = actData?.ctv?.id === selectedId ? actData.ctv.username : (selectedSummary?.username || '');
      const events = actData?.ctv?.id === selectedId ? (actData.events || []).slice(0, 20) : [];
      const selectedClientHtml = selectedSummary
        ? renderClientMetaChip(
          selectedSummary.lastIp,
          selectedSummary.lastClientLabel,
          selectedSummary.lastClientKind,
          selectedSummary.activeSessions,
          selectedSummary.lastClientType,
          selectedSummary.lastClientReason,
          true
        )
        : '';
      selectedHtml = `
        <div class="monitor-activity-detail-box" id="monitorCtvActivityDetail">
          <div class="panel-title-row" style="margin-bottom:10px;flex-wrap:wrap;gap:8px;">
            <span class="panel-title-text" style="font-size:14px;">
              <span>🕒 20 hoạt động gần nhất hôm nay · ${esc(ctvName)}${ctvUsername ? ` (@${esc(ctvUsername)})` : ''}</span>
              <span class="badge-tag green">${events.length}/20</span>
            </span>
            <div class="tool-actions" style="margin:0;">
              ${button('↻ Làm mới', 'data-refresh-ctv-activity', selectedId, 'monitor-act-btn btn-frost')}
              ${button('✕ Đóng', 'data-close-ctv-activity', '', 'monitor-act-btn btn-frost')}
            </div>
          </div>
          ${selectedClientHtml ? `<div style="margin:-4px 0 10px;">${selectedClientHtml}</div>` : ''}
          ${state.adminMonitorActivityLoading && actData?.ctv?.id !== selectedId
            ? `<p class="tool-note" style="padding:14px 0;">Đang tải 20 hoạt động gần nhất của ${esc(ctvName)}…</p>`
            : renderEventTableHtml(events, selectedId)
          }
        </div>
      `;
    }

    return `<section class="glass-panel" id="monitorCtvActivityPanel">
      <div class="panel-title-row">
        <span class="panel-title-text">
          <span>📡 Hoạt động theo từng CTV (tối đa 20 mục/CTV · tự xóa lúc 00:00 giờ VN)</span>
        </span>
      </div>
      ${sharedBannerHtml}
      ${cardsHtml}
      ${selectedHtml}
    </section>`;
  }

  function renderSelectedCtvDetailHtml() {
    const ctvId = state.adminMonitorCtvId;
    if (!ctvId) return '';
    const detail = state.adminMonitorCtvDetail;
    if (state.adminMonitorCtvLoading && (!detail || detail.ctv?.id !== ctvId)) {
      return panel('👤 Hồ sơ chi tiết CTV', '<p class="tool-note">⏳ Đang tải nhật ký hoạt động và đơn hàng của CTV...</p>');
    }
    if (!detail || detail.ctv?.id !== ctvId) return '';

    const ctv = detail.ctv || {};
    const sum = detail.summary || {};
    const tab = state.adminMonitorCtvTab || 'orders';
    const q = String(state.adminMonitorCtvOrderSearch || '').trim().toLowerCase();
    const catFilter = state.adminMonitorCtvCatFilter || 'all';
    const online = ctv.lastSeenAt && Date.now() - Date.parse(ctv.lastSeenAt) < 120000;

    const allOrders = Array.isArray(detail.orders) ? detail.orders : [];
    const filteredOrders = allOrders.filter(o => {
      if (catFilter !== 'all' && o.category !== catFilter) return false;
      if (!q) return true;
      return (
        String(o.customer?.nickname || '').toLowerCase().includes(q) ||
        String(o.customer?.suid || '').toLowerCase().includes(q) ||
        String(o.remoteOrderId || o.id || '').toLowerCase().includes(q) ||
        String(o.summary || '').toLowerCase().includes(q)
      );
    });

    const trxList = Array.isArray(detail.transactions) ? detail.transactions : [];
    const topupList = Array.isArray(detail.topups) ? detail.topups : [];
    const evList = Array.isArray(detail.events) ? detail.events : [];
    const ts = detail.topupSummary || {
      totalCount: detail.pageInfo?.topups?.total ?? topupList.length,
      mainCount: topupList.length,
      mainTotal: sum.totalTopup || 0,
      archivedMainTopup: 0,
      lastTopupAt: topupList[0]?.createdAt || null,
    };

    let tabBody = '';
    if (tab === 'orders') {
      const orderRows = filteredOrders.map(o => {
        const stBadge = o.status === 'cancelled'
          ? '<span class="badge-tag red">Đã hủy</span>'
          : o.status === 'completed'
          ? '<span class="badge-tag green">Hoàn thành</span>'
          : o.isActive
          ? '<span class="badge-tag violet">Đang chạy</span>'
          : '<span class="badge-tag amber">Tạm dừng / Chờ</span>';
        const profitVal = Number(o.markupAmount ?? (Number(o.sellPrice || 0) - Number(o.costPrice || 0)));
        const isLoss = profitVal < 0;
        return `
          <tr${isLoss ? ' style="background:rgba(171,51,74,0.08);"' : ''}>
            <td style="white-space:nowrap;font-size:12px;">${esc(date(o.createdAt))}</td>
            <td>
              <strong style="color:var(--color-pure-white);">${esc(o.categoryName || CAT_LABELS[o.category] || o.category)}</strong>
              <div class="tool-note">#${esc(o.remoteOrderId || o.id)}</div>
            </td>
            <td>
              <strong style="color:var(--color-pure-white);">${esc(o.customer?.nickname || 'Chưa gán khách')}</strong>
              ${o.customer?.suid ? `<div class="tool-note">SUID: ${esc(o.customer.suid)}</div>` : ''}
            </td>
            <td>
              <span class="badge-tag">${esc(o.summary || '—')}</span>
              ${o.trackUrl ? `<div class="tool-note" style="max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(o.trackUrl.replace(/^https?:\/\//, ''))}</div>` : ''}
            </td>
            <td>
              <strong style="color:#895d0a;">${money(o.debit ?? o.sellPrice)}</strong>
              ${o.debit == null ? `<div class="tool-note">Giá đơn ${money(o.sellPrice)}</div>` : ''}
              ${Number(o.refundedAmount || 0) > 0 ? `<div class="tool-note" style="color:#28754e;">Đã hoàn ${money(o.refundedAmount)}</div>` : ''}
            </td>
            <td>
              <div style="font-size:12px;color:var(--color-moon-mist);">Gốc: ${money(o.costPrice)}</div>
              <div style="font-size:11px;color:${isLoss ? '#ab334a' : '#28754e'};font-weight:600;">Lãi: ${profitVal > 0 ? '+' : ''}${money(profitVal)}</div>
              <div style="margin-top:4px;">${button('✏️ Sửa giá gốc', 'data-adjust-order-cost', o.id, isLoss ? 'btn-violet monitor-act-btn' : 'btn-frost monitor-act-btn')}</div>
            </td>
            <td>${stBadge}</td>
          </tr>
        `;
      }).join('');

      tabBody = `
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          <input type="text" id="monitorCtvOrderSearch" class="input-box" style="flex:1;min-width:200px;" placeholder="🔍 Tìm theo khách hàng, SUID, mã đơn, gói..." value="${esc(state.adminMonitorCtvOrderSearch || '')}" />
          <select id="monitorCtvCatFilter" class="input-box" style="width:auto;min-width:170px;">
            <option value="all" ${catFilter === 'all' ? 'selected' : ''}>Tất cả danh mục (${detail.pageInfo?.orders?.total ?? allOrders.length})</option>
            ${Object.entries(CAT_LABELS).map(([k, lbl]) => `<option value="${k}" ${catFilter === k ? 'selected' : ''}>${esc(lbl)}</option>`).join('')}
          </select>
        </div>
        ${monitorTable(['Thời điểm', 'Danh mục / Mã', 'Khách hàng', 'Đơn đã đặt', 'Giá CTV trả', 'Gốc & Lãi', 'Trạng thái'], orderRows, 'monitor-compact-table')}
      `;
    } else if (tab === 'topups') {
      const topupRows = topupList.map(tx => `
        <tr>
          <td style="white-space:nowrap;font-size:12px;">${esc(date(tx.createdAt))}</td>
          <td style="white-space:nowrap;font-weight:700;color:#28754e;">+${money(tx.amount)}</td>
          <td style="white-space:nowrap;font-weight:600;color:var(--color-pure-white);">${money(tx.balanceAfter)}</td>
          <td style="font-size:12px;color:var(--color-moon-mist);">${esc(tx.note || 'Admin nạp ví CTV')}</td>
        </tr>
      `).join('');
      tabBody = `
        <div class="monitor-topup-summary">
          <div class="monitor-topup-stat">
            <span class="tool-note">Tổng nạp Ví CTV</span>
            <strong style="color:#28754e;">+${money(ts.mainTotal)}</strong>
            <span class="tool-note">${Number(ts.totalCount || 0)} lượt nạp gần đây</span>
          </div>
          <div class="monitor-topup-stat">
            <span class="tool-note">Nạp trong tuần này</span>
            <strong style="color:#95436c;">+${money(sum.weekTopup ?? 0)}</strong>
            <span class="tool-note">Số dư hiện tại: ${money(sum.balance || 0)}</span>
          </div>
          <div class="monitor-topup-stat">
            <span class="tool-note">Lần nạp gần nhất</span>
            <strong style="color:var(--color-pure-white);font-size:12.5px;">${ts.lastTopupAt ? esc(date(ts.lastTopupAt)) : 'Chưa có lượt nạp'}</strong>
            <span class="tool-note">Chỉ hiện giao dịch nạp ví</span>
          </div>
        </div>
        ${Number(ts.archivedMainTopup || 0) > 0 ? `<p class="tool-note" style="margin:0 0 8px;">Bao gồm số tiền nạp đã gộp sổ cũ trước đây (>30 ngày): ${money(ts.archivedMainTopup)}.</p>` : ''}
        ${monitorTable(['Thời điểm', 'Số tiền nạp', 'Số dư sau nạp', 'Ghi chú'], topupRows || '<tr><td colspan="4" class="tool-note" style="text-align:center;padding:18px;">Chưa có lịch sử nạp ví nào cho CTV này.</td></tr>', 'monitor-compact-table')}
      `;
    } else if (tab === 'events') {
      tabBody = renderEventTableHtml(evList, ctvId);
    } else {
      const trxLabels = {
        admin_topup: '<span class="badge-tag green">Nạp ví</span>',
        admin_deduct: '<span class="badge-tag red">Trừ ví</span>',
        order_debit: '<span class="badge-tag violet">Đặt đơn</span>',
        order_hold: '<span class="badge-tag amber">Giữ tiền</span>',
        order_release: '<span class="badge-tag green">Trả tiền giữ</span>',
        order_refund: '<span class="badge-tag green">Hoàn đối soát</span>',
      };
      const trxRows = trxList.map(tx => `
        <tr>
          <td style="white-space:nowrap;font-size:12px;">${esc(date(tx.createdAt))}</td>
          <td>${trxLabels[tx.type] || `<span class="badge-tag">${esc(tx.type)}</span>`}</td>
          <td style="font-weight:700;color:${Number(tx.amount) >= 0 ? '#28754e' : '#a8304c'};">${Number(tx.amount) >= 0 ? '+' : ''}${money(tx.amount)}</td>
          <td style="font-weight:600;color:var(--color-pure-white);">${money(tx.balanceAfter)}</td>
          <td style="font-size:12px;color:var(--color-moon-mist);">${esc(tx.note || '—')}</td>
        </tr>
      `).join('');
      tabBody = monitorTable(['Thời điểm', 'Loại GD', 'Số tiền', 'Số dư sau GD', 'Ghi chú'], trxRows, 'monitor-compact-table');
    }

    const extraNotes = [];
    if (Number(sum.held || 0) > 0) extraNotes.push(`Đang giữ đơn: ${money(sum.held)}`);
    if (Number(sum.deducted || 0) > 0) extraNotes.push(`Admin đã trừ ví: ${money(sum.deducted)}`);
    const unaccounted = Number(sum.unaccountedBalance || 0);

    return `
      <section class="glass-panel" id="monitorCtvDetailPanel" style="border:1px solid rgba(182,56,107,0.35);">
        <div class="panel-title-row" style="flex-wrap:wrap;gap:10px;">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span class="panel-title-text">👤 Đối soát CTV: ${esc(ctv.name || '—')}</span>
            <span class="badge-tag violet">@${esc(ctv.username || '')}</span>
            ${ctv.isLocked ? '<span class="badge-tag red">Đã khóa</span>' : online ? '<span class="badge-tag green">Đang hoạt động</span>' : '<span class="badge-tag">Ngoại tuyến</span>'}
          </div>
          <div class="action-row">
            ${button('↻ Tải lại CTV', 'data-refresh-ctv-detail', ctvId, 'btn-frost monitor-act-btn')}
            ${button('✕ Đóng chi tiết', 'data-close-ctv-detail', '', 'btn-frost monitor-act-btn')}
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:12px 0 12px;">
          <div class="stat-subcard">
            <div style="font-size:11px;color:var(--color-fog-veil);">Số dư ví hiện tại</div>
            <div style="font-size:19px;font-weight:700;color:#28754e;margin-top:4px;">${money(sum.balance || 0)}</div>
            <div class="tool-note">Tổng nạp: ${money(sum.totalTopup || 0)} · Đã dùng: ${money(sum.totalSpent ?? sum.totalSell ?? 0)}</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:11px;color:var(--color-fog-veil);">Đơn tuần này${sum.weekStart ? ` (${esc(sum.weekStart.slice(5))})` : ''}</div>
            <div style="font-size:19px;font-weight:700;color:var(--color-pure-white);margin-top:4px;">${Number(sum.weekOrderCount ?? sum.orderCount ?? 0)} đơn</div>
            <div class="tool-note">Tích lũy: ${Number(sum.orderCount || 0)} đơn (HT: ${Number(sum.completedCount || 0)} · Chạy: ${Number(sum.runningCount || 0)})</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:11px;color:var(--color-fog-veil);">CTV đã mua tuần này</div>
            <div style="font-size:19px;font-weight:700;color:#895d0a;margin-top:4px;">${money(sum.weekSell ?? sum.totalSell ?? 0)}</div>
            <div class="tool-note">Tích lũy: ${money(sum.totalSell || 0)} · Nạp tuần: ${money(sum.weekTopup ?? sum.totalTopup ?? 0)}</div>
          </div>
          <div class="stat-subcard">
            <div style="font-size:11px;color:var(--color-fog-veil);">Lãi Admin tuần này</div>
            <div style="font-size:19px;font-weight:700;color:#95436c;margin-top:4px;">${(sum.weekProfit ?? sum.totalProfit ?? 0) > 0 ? '+' : ''}${money(sum.weekProfit ?? sum.totalProfit ?? 0)}</div>
            <div class="tool-note">Tích lũy: ${(sum.totalProfit || 0) > 0 ? '+' : ''}${money(sum.totalProfit || 0)} · Gốc tuần: ${money(sum.weekCost ?? sum.totalCost ?? 0)}</div>
          </div>
        </div>
        ${extraNotes.length ? `<p class="tool-note" style="margin:0 0 8px;">${esc(extraNotes.join(' · '))}</p>` : ''}
        ${unaccounted !== 0 ? `<p class="monitor-ledger-warning">⚠️ Chênh lệch đối soát giữa số dư ví và sổ giao dịch: <strong>${unaccounted > 0 ? '+' : ''}${money(unaccounted)}</strong>. Tổng đã nạp và đã dùng chỉ tính các giao dịch có ghi nhận.</p>` : ''}

        <div class="monitor-tabs" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
          <button type="button" class="${tab === 'orders' ? 'btn-violet' : 'btn-frost'} monitor-act-btn" data-ctv-detail-tab="orders">📦 Đơn đã đặt (${detail.pageInfo?.orders?.total ?? allOrders.length})</button>
          <button type="button" class="${tab === 'topups' ? 'btn-violet' : 'btn-frost'} monitor-act-btn" data-ctv-detail-tab="topups">💵 Lịch sử nạp ví (${ts.totalCount})</button>
          <button type="button" class="${tab === 'transactions' ? 'btn-violet' : 'btn-frost'} monitor-act-btn" data-ctv-detail-tab="transactions">💳 Biến động ví (${detail.pageInfo?.transactions?.total ?? trxList.length})</button>
          <button type="button" class="${tab === 'events' ? 'btn-violet' : 'btn-frost'} monitor-act-btn" data-ctv-detail-tab="events">🕒 Nhật ký hoạt động (${detail.pageInfo?.events?.total ?? evList.length})</button>
        </div>

        ${tabBody}
        ${moreButton(detail, tab)}
      </section>
    `;
  }

  function formatQuotaCountdownShort(sec) {
    const s = Math.max(0, Math.ceil(Number(sec) || 0));
    if (s <= 0) return 'sẵn sàng';
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m >= 60) return `${Math.floor(m / 60)}g ${m % 60}p`;
    if (m > 0) return r > 0 ? `${m}p ${r}s` : `${m}p`;
    return `${r}s`;
  }

  function renderLookupQuotaMonitorPanelHtml(data) {
    const lq = data?.lookupQuota;
    if (!lq) return '';
    const sRem = lq.unlimited ? 'Không giới hạn' : (lq.searchRemaining == null ? 'Chưa đo' : `${lq.searchRemaining} lượt`);
    const dRem = lq.unlimited ? 'Không giới hạn' : (lq.detailRemaining == null ? 'Chưa đo' : `${lq.detailRemaining} lượt`);
    const sTone = lq.unlimited ? 'green' : (lq.searchRemaining === 0 ? 'red' : (lq.searchRemaining != null && lq.searchRemaining <= (lq.reserveOrderSearchThreshold || 5) ? 'amber' : 'green'));
    const dTone = lq.unlimited ? 'green' : (lq.detailRemaining === 0 ? 'red' : (lq.detailRemaining != null && lq.detailRemaining <= (lq.reserveOrderDetailThreshold || 10) ? 'amber' : 'green'));
    const topUsage = Array.isArray(data.topCtvLookupUsage) ? data.topCtvLookupUsage : [];
    const topHtml = topUsage.length > 0
      ? `<div class="lookup-quota-top-list">${topUsage.slice(0, 6).map(u => `
          <span class="lookup-quota-pill">
            <strong>${esc(u.name || u.username)}</strong>
            <span>${Number(u.searchCount || 0)} tìm · ${Number(u.detailCount || 0)} hồ sơ/giờ</span>
          </span>`).join('')}</div>`
      : `<div class="tool-note" style="margin-top:8px;">Chưa có CTV nào tiêu tốn lượt tra cứu trực tiếp trong 60 phút qua.</div>`;

    return panel('⏱️ Hạn mức tra cứu nhân vật (WebSocket nguồn)', `
      <div class="tool-actions" style="flex-wrap:wrap;">
        ${button('↻ Đo hạn mức ngay (0 tốn lượt)', 'data-probe-monitor-quota', '', 'monitor-act-btn btn-frost')}
        ${lq.availableClients != null ? `<span class="badge-tag ${lq.availableClients > 0 ? 'green' : 'amber'}">${lq.availableClients > 0 ? `🟢 ${Number(lq.availableClients)} client game hoạt động` : '🟡 0 client game'}</span>` : ''}
      </div>
      <div class="lookup-quota-grid">
        <div class="stat-subcard lookup-quota-cell">
          <div class="lookup-quota-label">Tìm theo tên còn lại</div>
          <strong class="lookup-quota-val"><span class="badge-tag ${sTone}">${esc(sRem)}</span></strong>
          <div class="lookup-quota-sub">${lq.searchRetryAfterSec > 0 ? `Mở lại sau ${esc(formatQuotaCountdownShort(lq.searchRetryAfterSec))}` : `Dự trữ ${Number(lq.reserveOrderSearchThreshold || 5)} lượt cuối cho đặt đơn`}</div>
        </div>
        <div class="stat-subcard lookup-quota-cell">
          <div class="lookup-quota-label">Xem hồ sơ còn lại</div>
          <strong class="lookup-quota-val"><span class="badge-tag ${dTone}">${esc(dRem)}</span></strong>
          <div class="lookup-quota-sub">${lq.detailRetryAfterSec > 0 ? `Mở lại sau ${esc(formatQuotaCountdownShort(lq.detailRetryAfterSec))}` : `Giới hạn công cụ CTV: ${Number(lq.ctvHourlyToolSearchLimit || 15)} tìm / ${Number(lq.ctvHourlyToolDetailLimit || 30)} hồ sơ`}</div>
        </div>
        <div class="stat-subcard lookup-quota-cell">
          <div class="lookup-quota-label">Bộ nhớ đệm (tiết kiệm WS)</div>
          <strong class="lookup-quota-val">${Number(lq.searchCacheHits || 0) + Number(lq.detailCacheHits || 0)} hits</strong>
          <div class="lookup-quota-sub">Đang lưu ${Number(lq.searchCacheSize || 0)} tên · ${Number(lq.detailCacheSize || 0)} hồ sơ</div>
        </div>
      </div>
      ${topHtml}
    `, 'id="monitorLookupQuotaPanel"');
  }

  function renderAdminMonitorHtml() {
    const data = state.adminMonitor;
    if (!data) return panel('Giám sát & đối soát CTV', `<p class="tool-note">Đang tải nhật ký hoạt động...</p>${button('Tải dữ liệu', 'data-refresh-monitor', '')}`);
    const statuses = { processing: 'Đang gửi nguồn', uncertain: 'Chưa xác định kết quả', completed: 'Có chênh lệch chi phí' };
    const ctvList = Array.isArray(data.ctvs) ? data.ctvs : [];
    const selectedId = state.adminMonitorCtvId || '';
    const curTab = state.adminMonitorCtvTab || 'orders';

    const presence = ctvList.map(user => {
      const online = user.lastSeenAt && Date.now() - Date.parse(user.lastSeenAt) < 120000;
      const isSel = Boolean(selectedId && user.id === selectedId);
      const isOrdersActive = isSel && curTab !== 'topups';
      const isTopupsActive = isSel && curTab === 'topups';
      const uid = user.id || '';
      const wkCount = Number(user.weekOrderCount ?? user.orderCount ?? 0);
      const wkSell = Number(user.weekSell ?? user.totalSell ?? 0);
      const wkProfit = Number(user.weekProfit ?? user.totalProfit ?? 0);
      const hasLedgerDiff = Number(user.unaccountedBalance || 0) !== 0;
      return `<tr class="${isSel ? 'is-selected-ctv-row' : ''}" ${uid ? `data-select-ctv-row="${esc(uid)}" style="cursor:pointer;"` : ''}>
        <td><strong style="color:var(--color-pure-white);">${esc(user.name)}</strong><div class="tool-note">@${esc(user.username)}</div></td>
        <td class="monitor-num-cell">
          <strong style="color:#28754e;">${money(user.balance)}</strong>
          ${user.totalTopup !== undefined ? `<div class="tool-note">Nạp: ${money(user.totalTopup)} · Dùng: ${money(user.totalSpent || 0)}</div>` : ''}
          ${hasLedgerDiff ? `<div class="tool-note" style="color:#ab334a;font-weight:600;">Lệch sổ: ${money(user.unaccountedBalance)}</div>` : ''}
        </td>
        <td>
          <strong>${wkCount} đơn tuần này</strong>
          <div class="tool-note">Mua tuần: ${money(wkSell)} · Lãi tuần: ${wkProfit > 0 ? '+' : ''}${money(wkProfit)}</div>
          ${user.orderCount !== undefined && user.weekOrderCount !== undefined ? `<div class="tool-note">Tích lũy: ${Number(user.orderCount || 0)} đơn (${money(user.totalSell || 0)})</div>` : ''}
        </td>
        <td>${user.isLocked ? '<span class="badge-tag red">Đã khóa</span>' : Number(user.pendingReviewCount || 0) > 0 ? `<span class="badge-tag amber">Chờ đối soát (${Number(user.pendingReviewCount)})</span>` : online ? '<span class="badge-tag green">Hoạt động gần đây</span>' : 'Không có hoạt động gần đây'}</td>
        <td style="white-space:nowrap;font-size:12px;">${esc(date(user.lastSeenAt))}</td>
        <td class="monitor-actions-cell">${uid ? `<div class="monitor-row-actions">
          ${button(isOrdersActive ? '✓ Đang xem' : '👁️ Xem đơn', 'data-select-ctv', uid, `monitor-act-btn ${isOrdersActive ? 'btn-violet' : 'btn-frost'}`)}
          ${button(isTopupsActive ? '✓ Đang xem' : '💵 Lịch sử nạp', 'data-select-ctv-topups', uid, `monitor-act-btn ${isTopupsActive ? 'btn-violet' : 'btn-frost'}`)}
        </div>` : '—'}</td>
      </tr>`;
    }).join('');

    const ctvSelectHtml = ctvList.some(u => u.id)
      ? `<select id="monitorCtvQuickSelect" class="input-box" style="width:auto;min-width:220px;padding:6px 10px;font-size:12px;">
          <option value="">-- Chọn nhanh CTV để xem riêng --</option>
          ${ctvList.filter(u => u.id).map(u => `<option value="${esc(u.id)}" ${u.id === selectedId ? 'selected' : ''}>${esc(u.name)} (@${esc(u.username)}) — ${Number(u.orderCount || 0)} đơn</option>`).join('')}
        </select>`
      : '';

    const intents = (data.intents || []).map(intent => {
      const hasActual = intent.actualCost !== undefined && intent.actualCost !== null && Number.isFinite(Number(intent.actualCost));
      const diff = hasActual ? Number(intent.actualCost) - Number(intent.expectedCost || 0) : 0;
      const diffText = hasActual && diff !== 0
        ? `<div class="tool-note" style="color:${diff > 0 ? '#ab334a' : '#28754e'};font-weight:600;">Thực tế nguồn: ${money(intent.actualCost)} (${diff > 0 ? '+' : ''}${money(diff)})</div>`
        : '';
      const orderTag = intent.remoteOrderId ? ` · Đơn nguồn #${esc(intent.remoteOrderId)}` : '';
      return `<tr><td>${esc(intent.userName)}<div class="tool-note">${esc(date(intent.createdAt))}</div></td><td>${esc(intent.summary || intent.category)}<div class="tool-note">${esc(intent.id)}${orderTag}</div></td><td>${money(intent.sellPrice ?? intent.heldAmount)}<div class="tool-note">Chi phí dự kiến: ${money(intent.expectedCost)}</div>${diffText}</td><td>${esc(statuses[intent.status] || intent.status)}</td><td>${intent.status === 'uncertain' ? button('Đối soát nguồn', 'data-reconcile-intent', intent.id) : intent.requiresReview ? button('Xác nhận & mở đặt đơn', 'data-ack-intent', intent.id, 'btn-violet') : 'Đợi phản hồi nguồn'}</td></tr>`;
    }).join('');
    const cancellations = (data.cancellations || []).map(order => `<tr><td>${esc(order.placedBy?.name)}<div class="tool-note">${esc(order.categoryName)} #${esc(order.remoteOrderId)}</div></td><td>${esc(order.summary)}</td><td>${money(order.sellPrice)}<div class="tool-note">Đã hoàn CTV: ${money(order.refundedAmount || 0)}</div></td><td>${order.status === 'cancelled' ? 'Đã hủy tại nguồn, chờ hoàn tiền & dọn đơn' : 'CTV yêu cầu hủy; cần kiểm tra trạng thái nguồn'}</td><td style="display:flex;gap:6px;flex-wrap:wrap;">${order.status === 'cancelled' ? `${button('💰 Hoàn đủ & xóa đơn', 'data-quick-refund-clean', order.id, 'btn-violet')}${button('Hoàn một phần', 'data-refund-order', order.id)}` : button('Hủy & hoàn tiền', 'data-cancel-source', order.id, 'btn-violet')}${order.weatherDeletePending ? button('Xác nhận nguồn đã xóa', 'data-verify-deleted', order.id) : ''}</td></tr>`).join('');

    const payment = data.payment;
    const wk = data.weekSummary;
    const wt = data.walletTotals;
    const wkRangeText = payment?.weekStart ? `${payment.weekStart}${payment.weekEnd ? ` → ${payment.weekEnd}` : ''}` : '';
    const walletOverviewHtml = `<div class="monitor-wallet-grid">
      <div class="stat-subcard monitor-wallet-card">
        <span class="tool-note monitor-wallet-label">Tổng đã nạp Ví CTV</span>
        <strong class="wallet-value" style="color:#28754e;">${wt ? money(wt.totalTopup) : '—'}</strong>
        <span class="tool-note monitor-wallet-sub">Toàn bộ lượt nạp ghi nhận trên ebongiu</span>
      </div>
      <div class="stat-subcard monitor-wallet-card">
        <span class="tool-note monitor-wallet-label">Tổng đã sử dụng (sau hoàn)</span>
        <strong class="wallet-value" style="color:#895d0a;">${wt ? money(wt.totalSpent) : '—'}</strong>
        <span class="tool-note monitor-wallet-sub">${wk ? `Tuần này: ${Number(wk.orderCount || 0)} đơn · Mua ${money(wk.ctvSell || 0)} · Lãi ${wk.ctvProfit > 0 ? '+' : ''}${money(wk.ctvProfit || 0)}` : 'Tính theo sổ giao dịch ví CTV'}</span>
      </div>
      <div class="stat-subcard monitor-wallet-card">
        <span class="tool-note monitor-wallet-label">Tổng số dư Ví CTV còn lại</span>
        <strong class="wallet-value" style="color:#95436c;">${payment ? money(payment.totalBalance) : (wt ? money(wt.balance) : '—')}</strong>
        <span class="tool-note monitor-wallet-sub">Số dư nội bộ ebongiu hiện có</span>
      </div>
      <div class="stat-subcard monitor-wallet-card is-highlight">
        <span class="tool-note monitor-wallet-label">Admin phải thanh toán</span>
        <strong class="wallet-value" style="color:var(--color-void-violet);">${payment?.amount != null ? money(payment.amount) : 'Chưa có số liệu nguồn'}</strong>
        <span class="tool-note monitor-wallet-sub">Hạn mức nguồn tuần ${esc(wkRangeText)}: ${payment?.sourceSpent != null ? money(payment.sourceSpent) : 'Chưa xác định'} + số dư Ví CTV</span>
      </div>
    </div>`;

    return panel('Tổng ví & Đối soát thanh toán', walletOverviewHtml, 'id="monitorWalletTotals"')
      + renderLookupQuotaMonitorPanelHtml(data)
      + panel('Giám sát & đối soát từng CTV', `<div class="tool-actions" style="flex-wrap:wrap;"><span class="badge-tag ${data.storageHealthy ? 'green' : 'red'}">${data.storageHealthy ? 'Lưu trữ đang hoạt động' : 'Lỗi ghi dữ liệu: tạm dừng giao dịch'}</span>${ctvSelectHtml}${button('↻ Làm mới', 'data-refresh-monitor', '', 'monitor-act-btn btn-frost')}</div><p class="tool-note">Chọn CTV để xem đơn đã đặt, lịch sử nạp ví, biến động ví và nhật ký hoạt động. Dữ liệu tự cập nhật mỗi phút.</p>${monitorTable(['CTV', 'Ví CTV (Số dư / Đối soát)', 'Đơn đã đặt', 'Trạng thái', 'Hoạt động gần nhất', 'Quản lý'], presence, 'monitor-ctv-table')}${moreButton(data, 'ctvs')}`, 'id="monitorCtvListPanel"')
      + renderSelectedCtvDetailHtml()
      + renderSuspiciousPanelHtml(data)
      + renderCtvActivityPanelHtml(data)
      + panel('Yêu cầu cần kiểm tra', monitorTable(['CTV', 'Đơn / yêu cầu', 'Tiền giữ', 'Kết quả', 'Xử lý'], intents, 'monitor-compact-table') + moreButton(data, 'intents'))
      + panel('Yêu cầu hủy / hoàn tiền', `<p class="tool-note">Chỉ hoàn ví sau khi kiểm tra nguồn. Hủy đơn không tự động hoàn toàn bộ tiền.</p>${monitorTable(['CTV / nguồn', 'Đơn', 'Giá bán', 'Trạng thái', 'Thao tác'], cancellations, 'monitor-compact-table')}${moreButton(data, 'cancellations')}`)
      + panel('Nhật ký hoạt động toàn hệ thống', renderEventTableHtml(data.events || []) + moreButton(data, 'events'));
  }

  function openReviewModal(title, content, handler) {
    const overlay = document.getElementById('appModalOverlay');
    const box = document.getElementById('appModalBox');
    const body = document.getElementById('appModalBody');
    box.className = 'modal-box';
    document.getElementById('appModalTitle').textContent = title;
    body.innerHTML = `<form id="reviewForm" class="tool-form tool-form-column">${content}<label>Ghi chú đối soát<textarea class="input-box" name="note" minlength="10" maxlength="500" required placeholder="Mã đơn nguồn, kết quả đã kiểm tra, số tiền đã nhận lại..."></textarea></label><label class="tool-check"><input type="checkbox" name="confirmed" required /> Tôi đã kiểm tra dữ liệu thực tế tại nguồn chính.</label><button type="submit" class="btn-violet">Xác nhận kết quả đối soát</button></form>`;
    overlay.style.display = 'flex';
    const form = body.querySelector('#reviewForm');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = form.querySelector('button[type="submit"]');
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        const response = await handler(form);
        overlay.style.display = 'none';
        body.innerHTML = '';
        showToast(response.message);
        state.adminOverview = null;
        await loadAdminMonitor();
      } catch (error) { showToast(error.message); }
      finally { submit.disabled = false; }
    });
  }

  const readReview = form => ({ note: form.elements.note.value.trim(), confirmed: form.elements.confirmed.checked });
  let detailSearchTimer;
  function bindAdminMonitorEvents() {
    const expanded = () => { monitorVersion++; renderCurrentView(); };
    bindMore(document.getElementById('monitorCtvDetailPanel'), state.adminMonitorCtvDetail, expanded);
    bindMore(document.getElementById('mainViewContainer'), state.adminMonitor, expanded);
    document.querySelectorAll('[data-refresh-monitor]').forEach(control => control.addEventListener('click', () => loadAdminMonitor(false)));
    document.querySelectorAll('[data-probe-monitor-quota]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        btn.textContent = '⏳ Đang đo…';
        try {
          const r = await apiFetch('/api/admin/source/quota?probe=1');
          if (state.adminMonitor) {
            if (r.lookupQuota) state.adminMonitor.lookupQuota = r.lookupQuota;
            if (Array.isArray(r.topCtvLookupUsage)) state.adminMonitor.topCtvLookupUsage = r.topCtvLookupUsage;
          }
          showToast('Đã cập nhật hạn mức tra cứu mới nhất (không tốn lượt).');
          renderCurrentView();
        } catch (err) {
          showToast(err.message || 'Chưa đo được hạn mức tra cứu.');
          btn.disabled = false;
          btn.textContent = '↻ Đo hạn mức ngay (0 tốn lượt)';
        }
      });
    });

    const selectCtv = async (ctvId, initialTab = null) => {
      if (!ctvId) {
        state.adminMonitorCtvId = null;
        state.adminMonitorCtvDetail = null;
        renderCurrentView();
        return;
      }
      const sameCtv = state.adminMonitorCtvId === ctvId && state.adminMonitorCtvDetail?.ctv?.id === ctvId;
      state.adminMonitorCtvTab = initialTab || state.adminMonitorCtvTab || 'orders';
      if (!sameCtv) {
        state.adminMonitorCtvOrderSearch = '';
        state.adminMonitorCtvCatFilter = 'all';
      }
      await loadAdminMonitorCtvDetail(ctvId, sameCtv);
      document.getElementById('monitorCtvDetailPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    document.getElementById('monitorCtvQuickSelect')?.addEventListener('change', (e) => {
      selectCtv(e.target.value, 'orders');
    });
    document.querySelectorAll('[data-select-ctv]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectCtv(btn.dataset.selectCtv, 'orders');
      });
    });
    document.querySelectorAll('[data-select-ctv-topups]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectCtv(btn.dataset.selectCtvTopups, 'topups');
      });
    });
    document.querySelectorAll('[data-select-ctv-row]').forEach(row => {
      row.addEventListener('click', () => {
        selectCtv(row.dataset.selectCtvRow, 'orders');
      });
    });
    document.querySelectorAll('[data-open-ctv-activity]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ctvId = btn.dataset.openCtvActivity;
        if (!ctvId) return;
        const alreadyOpen = state.adminMonitorActivityCtvId === ctvId && state.adminMonitorActivityData?.ctv?.id === ctvId && btn.classList.contains('monitor-activity-ctv-card');
        if (alreadyOpen) {
          state.adminMonitorActivityCtvId = null;
          state.adminMonitorActivityData = null;
          renderCurrentView();
          return;
        }
        await loadCtvActivityPanel(ctvId, false);
        document.getElementById('monitorCtvActivityDetail')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    });
    document.querySelectorAll('[data-refresh-ctv-activity]').forEach(btn => {
      btn.addEventListener('click', () => {
        const ctvId = btn.dataset.refreshCtvActivity || state.adminMonitorActivityCtvId;
        if (ctvId) loadCtvActivityPanel(ctvId, true);
      });
    });
    document.querySelectorAll('[data-close-ctv-activity]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.adminMonitorActivityCtvId = null;
        state.adminMonitorActivityData = null;
        renderCurrentView();
      });
    });
    document.querySelectorAll('[data-clear-suspicious]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const res = await apiFetch('/api/admin/monitor/suspicious/clear', 'POST');
          showToast(res.message || 'Đã xóa danh sách hoạt động đáng ngờ.');
          await loadAdminMonitor(false);
        } catch (err) {
          showToast(err.message);
          btn.disabled = false;
        }
      });
    });
    document.querySelectorAll('[data-block-ip]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ip = btn.dataset.blockIp;
        if (!ip || btn.disabled) return;
        const reason = btn.dataset.blockReason || 'Admin chặn thủ công từ bảng giám sát';
        btn.disabled = true;
        try {
          const res = await apiFetch('/api/admin/monitor/ip-block', 'POST', { ip, reason });
          showToast(res.message || `Đã chặn IP ${ip}.`);
          await loadAdminMonitor(false);
        } catch (err) {
          showToast(err.message);
          btn.disabled = false;
        }
      });
    });
    document.querySelectorAll('[data-unblock-ip]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ip = btn.dataset.unblockIp;
        if (!ip || btn.disabled) return;
        btn.disabled = true;
        try {
          const res = await apiFetch('/api/admin/monitor/ip-unblock', 'POST', { ip });
          showToast(res.message || `Đã bỏ chặn IP ${ip}.`);
          await loadAdminMonitor(false);
        } catch (err) {
          showToast(err.message);
          btn.disabled = false;
        }
      });
    });
    document.querySelectorAll('[data-refresh-ctv-detail]').forEach(btn => {
      btn.addEventListener('click', () => loadAdminMonitorCtvDetail(btn.dataset.refreshCtvDetail, false));
    });
    document.querySelectorAll('[data-close-ctv-detail]').forEach(btn => {
      btn.addEventListener('click', () => selectCtv(''));
    });
    document.querySelectorAll('[data-ctv-detail-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.adminMonitorCtvTab = btn.dataset.ctvDetailTab;
        loadAdminMonitorCtvDetail(state.adminMonitorCtvId, false);
      });
    });
    document.getElementById('monitorCtvOrderSearch')?.addEventListener('input', (e) => {
      const value = e.target.value;
      state.adminMonitorCtvOrderSearch = value;
      clearTimeout(detailSearchTimer);
      detailSearchTimer = setTimeout(async () => {
        if (state.currentView !== 'admin_monitor') return;
        const active = document.activeElement;
        const hadFocus = active?.id === 'monitorCtvOrderSearch';
        const pos = hadFocus ? active.selectionStart : null;
        await loadAdminMonitorCtvDetail(state.adminMonitorCtvId, true);
        if (hadFocus && value === state.adminMonitorCtvOrderSearch) {
          const inp = document.getElementById('monitorCtvOrderSearch');
          if (inp) {
            inp.focus();
            if (pos != null) { try { inp.setSelectionRange(pos, pos); } catch {} }
          }
        }
      }, 250);
    });
    document.getElementById('monitorCtvCatFilter')?.addEventListener('change', (e) => {
      state.adminMonitorCtvCatFilter = e.target.value;
      loadAdminMonitorCtvDetail(state.adminMonitorCtvId, true);
    });

    document.querySelectorAll('[data-adjust-order-cost]').forEach(control => control.addEventListener('click', () => {
      const order = (state.adminMonitorCtvDetail?.orders || []).find(item => item.id === control.dataset.adjustOrderCost);
      if (!order) return;
      const overlay = document.getElementById('appModalOverlay');
      const box = document.getElementById('appModalBox');
      const body = document.getElementById('appModalBody');
      box.className = 'modal-box';
      document.getElementById('appModalTitle').textContent = `Sửa giá gốc đơn #${order.remoteOrderId || order.id}`;
      const curProfit = Number(order.sellPrice || 0) - Number(order.costPrice || 0);
      body.innerHTML = `<form id="adjustOrderCostForm" class="tool-form tool-form-column">
        <p class="tool-note">${esc(order.categoryName || order.category)} · ${esc(order.summary || '')}<br/>Giá CTV đã trả: <strong>${money(order.sellPrice)}</strong> · Giá gốc hiện tại: <strong>${money(order.costPrice)}</strong> · Lãi hiện tại: <strong style="color:${curProfit < 0 ? '#ab334a' : '#28754e'};">${curProfit > 0 ? '+' : ''}${money(curProfit)}</strong></p>
        <p class="tool-note">Thao tác này chỉ cập nhật giá gốc nguồn & lãi Admin (không trừ hay cộng tiền ví CTV).</p>
        <label>Giá gốc nguồn đúng (VNĐ)<input class="input-box" name="costPrice" type="number" min="0" step="1" value="${Number(order.costPrice || 0)}" required /></label>
        <label>Ghi chú đối soát (tùy chọn)<input class="input-box" name="note" maxlength="300" placeholder="VD: Điều chỉnh lại theo giá sale 100.000đ" /></label>
        <label class="tool-check"><input type="checkbox" name="clearReview" checked /> Đồng thời gỡ trạng thái chờ đối soát của đơn này (nếu có).</label>
        <button type="submit" class="btn-violet">Lưu giá gốc mới</button>
      </form>`;
      overlay.style.display = 'flex';
      const form = body.querySelector('#adjustOrderCostForm');
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const submit = form.querySelector('button[type="submit"]');
        if (submit.disabled) return;
        submit.disabled = true;
        try {
          const response = await apiFetch(`/api/admin/orders/${encodeURIComponent(order.id)}/cost`, 'PUT', {
            costPrice: Number(form.elements.costPrice.value),
            note: form.elements.note.value.trim(),
            clearReview: Boolean(form.elements.clearReview.checked),
          });
          overlay.style.display = 'none';
          body.innerHTML = '';
          showToast(response.message);
          state.adminOverview = null;
          await Promise.all([loadAdminMonitor(), loadAdminMonitorCtvDetail(state.adminMonitorCtvId, true)]);
        } catch (error) { showToast(error.message); }
        finally { submit.disabled = false; }
      });
    }));

    document.querySelectorAll('[data-reconcile-intent]').forEach(control => control.addEventListener('click', () => {
      const intent = state.adminMonitor.intents.find(item => item.id === control.dataset.reconcileIntent);
      openReviewModal(`Đối soát: ${intent.userName}`, `<p class="tool-note">Yêu cầu này không tự gửi lại. Chỉ xác nhận sau khi kiểm tra nguồn đã tạo đơn hay chưa.</p><label>Kết quả<select class="input-box" name="resolution" required><option value="">Chọn sau khi kiểm tra nguồn</option><option value="created">Nguồn đã tạo đơn</option><option value="not_created">Nguồn xác nhận chưa tạo đơn — trả khoản giữ</option></select></label><label>Mã đơn nguồn (nếu đã tạo)<input class="input-box" name="remoteOrderId" type="number" min="1" step="1" /></label><label>Chi phí thực tế ở nguồn (nếu đã tạo)<input class="input-box" name="actualCost" type="number" min="0" step="1" /></label>`, form => apiFetch(`/api/admin/intents/${encodeURIComponent(intent.id)}/reconcile`, 'POST', { ...readReview(form), resolution: form.elements.resolution.value, remoteOrderId: form.elements.remoteOrderId.value === '' ? null : Number(form.elements.remoteOrderId.value), actualCost: form.elements.actualCost.value === '' ? null : Number(form.elements.actualCost.value) }));
    }));
    document.querySelectorAll('[data-ack-intent]').forEach(control => control.addEventListener('click', () => {
      const intent = (state.adminMonitor?.intents || []).find(item => item.id === control.dataset.ackIntent);
      const summaryLines = intent ? `<p class="tool-note">CTV: <strong>${esc(intent.userName)}</strong> · ${esc(intent.summary || intent.category)}${intent.remoteOrderId ? ` (#${esc(intent.remoteOrderId)})` : ''}<br/>Giá bán CTV: <strong>${money(intent.sellPrice ?? intent.heldAmount)}</strong> · Dự kiến nguồn: <strong>${money(intent.expectedCost)}</strong>${intent.actualCost != null ? ` · Thực tế nguồn: <strong style="color:#ab334a;">${money(intent.actualCost)}</strong>` : ''}</p>` : '';
      const costInput = intent ? `<label>Chi phí nguồn thực tế sau đối soát (để trống nếu giữ nguyên${intent.actualCost != null ? ` ${money(intent.actualCost)}` : ''})<input class="input-box" name="actualCost" type="number" min="0" step="1" placeholder="Chỉ nhập nếu nguồn đã điều chỉnh lại giá đơn" /></label>` : '';
      openReviewModal('Xác nhận chênh lệch & mở đặt đơn', `${summaryLines}<p class="tool-note">Thao tác này ghi nhận admin đã kiểm tra chi phí và <strong>mở lại quyền đặt đơn ngay cho CTV</strong> (không tự trừ thêm tiền ví CTV).</p>${costInput}`, form => {
        const body = readReview(form);
        const rawCost = form.elements.actualCost?.value;
        if (rawCost !== undefined && rawCost !== '') body.actualCost = Number(rawCost);
        return apiFetch(`/api/admin/intents/${encodeURIComponent(control.dataset.ackIntent)}/acknowledge`, 'POST', body);
      });
    }));
    document.querySelectorAll('[data-quick-refund-clean]').forEach(control => control.addEventListener('click', async () => {
      const order = state.adminMonitor.cancellations.find(item => item.id === control.dataset.quickRefundClean);
      if (!order) return;
      const rem = Math.max(0, Number(order.sellPrice || 0) - Number(order.refundedAmount || 0));
      if (!confirm(`Hoàn đủ ${money(rem)} về ví CTV "${order.placedBy?.name || ''}" và xóa hẳn đơn #${order.remoteOrderId} khỏi hệ thống?`)) return;
      control.disabled = true;
      try {
        const response = await apiFetch(`/api/orders/${encodeURIComponent(order.category)}/${encodeURIComponent(order.remoteOrderId)}`, 'DELETE', { deletion_note: 'Hoàn tiền & dọn đơn đã hủy' });
        showToast(response.message || 'Đã hoàn tiền & xóa đơn!');
        await Promise.all([loadAdminMonitor(), loadOrders(true)]);
      } catch (error) { showToast(error.message); }
      finally { control.disabled = false; }
    }));
    document.querySelectorAll('[data-cancel-source]').forEach(control => control.addEventListener('click', async () => {
      const order = state.adminMonitor.cancellations.find(item => item.id === control.dataset.cancelSource);
      if (!confirm(`Hủy đơn ${order.categoryName} #${order.remoteOrderId} tại nguồn và hoàn phần chưa chạy về ví CTV?`)) return;
      control.disabled = true;
      try {
        const response = await apiFetch(`/api/orders/${encodeURIComponent(order.category)}/${encodeURIComponent(order.remoteOrderId)}`, 'DELETE', { deletion_note: 'Admin duyệt yêu cầu hủy từ CTV' });
        showToast(response.message);
        state.adminOverview = null;
        await loadAdminMonitor();
        await loadOrders(true);
      } catch (error) { showToast(error.message); }
      finally { control.disabled = false; }
    }));
    document.querySelectorAll('[data-verify-deleted]').forEach(control => control.addEventListener('click', () => {
      const order = state.adminMonitor.cancellations.find(o => o.id === control.dataset.verifyDeleted);
      if (!order) return;
      const key = createRequestKey();
      openReviewModal(`Đối soát xóa đơn #${esc(order.remoteOrderId)}`, `<p class="tool-note">Xác minh nguồn đã xóa đơn trống và hoàn đủ chi phí nguồn trước khi hoàn ${money(order.sellPrice)} vào ví CTV.</p>`, form =>
        apiFetch(`/api/admin/orders/${encodeURIComponent(order.id)}/refund`, 'POST', {
          ...readReview(form), verifiedDeleted: true, sourceRefund: order.costPrice, amount: order.sellPrice, idempotency_key: key,
        }));
    }));
    document.querySelectorAll('[data-refund-order]').forEach(control => control.addEventListener('click', () => {
      const order = state.adminMonitor.cancellations.find(item => item.id === control.dataset.refundOrder);
      const key = createRequestKey();
      openReviewModal(`Hoàn ví đơn #${order.remoteOrderId}`, `<p class="tool-note">Nhập tổng tiền nguồn đã hoàn cho đơn, bao gồm các lần trước. Hoàn CTV bị giới hạn theo tỷ lệ tiền nguồn đã hoàn; không thể hoàn trùng hoặc vượt giá trị đơn.</p><label>Tổng tiền nguồn đã hoàn (VNĐ, lũy kế)<input class="input-box" name="sourceRefund" type="number" min="${order.sourceRefunded || 0}" max="${order.costPrice}" value="${order.sourceRefunded || 0}" step="1" required /></label><label>Hoàn thêm vào ví CTV (VNĐ)<input class="input-box" name="amount" type="number" min="1" max="${Math.max(0, order.sellPrice - (order.refundedAmount || 0))}" step="1" required /></label>`, form => apiFetch(`/api/admin/orders/${encodeURIComponent(order.id)}/refund`, 'POST', { ...readReview(form), sourceRefund: Number(form.elements.sourceRefund.value), amount: Number(form.elements.amount.value), idempotency_key: key }));
    }));
  }

  return { renderIdentityToolsHtml, bindIdentityToolsEvents, loadIdentityClientStatus, loadAdminMonitor, renderAdminMonitorHtml, bindAdminMonitorEvents };
}
