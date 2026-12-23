const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Frame-Options': 'DENY',
};
const jsonResp = (body, status = 200) => Response.json(body, { status, headers });
const errorResp = (status, message) => jsonResp({ success: false, message }, status);

const textEnc = new TextEncoder();
const ORDER_TRACK_CATEGORIES = {
  bt: {
    category: 'buff_tim',
    label: 'Buff Tim',
    kicker: 'THEO DÕI ĐƠN BUFF TIM',
    unit: 'tim',
    runStepTitle: 'Đang gửi tim',
    apiPath: '/api/buff-tim-orders',
    hasStatusGroup: true,
    primaryStat: 'likes',
  },
  bs: {
    category: 'buff_sao',
    label: 'Buff Sao',
    kicker: 'THEO DÕI ĐƠN BUFF SAO',
    unit: 'sao',
    runStepTitle: 'Đang buff sao nhà',
    apiPath: '/api/buff-sao-orders',
    hasStatusGroup: true,
    primaryStat: 'homeLikes',
  },
  bf: {
    category: 'buff_fan',
    label: 'Tăng Fan',
    kicker: 'THEO DÕI ĐƠN TĂNG FAN',
    unit: 'Fan',
    runStepTitle: 'Đang tăng Fan',
    apiPath: '/api/buff-fan-orders',
    hasStatusGroup: true,
    primaryStat: 'followers',
  },
  bc: {
    category: 'buff_buoc_chan',
    label: 'Tăng Bước Chân',
    kicker: 'THEO DÕI ĐƠN BƯỚC CHÂN',
    unit: 'bước chân',
    runStepTitle: 'Đang tăng bước chân',
    apiPath: '/api/buff-buoc-chan-orders',
    hasStatusGroup: true,
    primaryStat: 'visits',
  },
  gb: {
    category: 'guestbook',
    label: 'Bài viết',
    kicker: 'THEO DÕI ĐƠN BÀI VIẾT',
    unit: 'bài viết',
    runStepTitle: 'Đang kí tường lưu bút',
    apiPath: '/api/guestbook-orders',
    hasStatusGroup: false,
    primaryStat: null,
  },
  bx: {
    category: 'buff_luot_xem',
    label: 'Lượt xem hồ sơ',
    kicker: 'THEO DÕI ĐƠN LƯỢT XEM',
    unit: 'lượt xem',
    runStepTitle: 'Đang tăng lượt xem hồ sơ',
    apiPath: '/api/buff-luot-xem-orders',
    hasStatusGroup: true,
    primaryStat: 'profileVisits',
  },
};

const REGION_LABELS = {
  vn: 'Phố Việt', vnm: 'Phố Việt', vn1: 'Phố Việt', vn2: 'Phố Việt 2',
  kr: 'Phố Hàn', kor: 'Phố Hàn', kr1: 'Phố Hàn', apne2: 'Phố Hàn',
  us: 'Phố Mỹ', usa: 'Phố Mỹ', use1: 'Phố Mỹ', use2: 'Phố Mỹ', usw1: 'Phố Mỹ (Tây)', usw2: 'Phố Mỹ (Tây)',
  jp: 'Phố Nhật', jpn: 'Phố Nhật', jp1: 'Phố Nhật', apne1: 'Phố Nhật', apne3: 'Phố Nhật',
  tw: 'Phố Đài', twn: 'Phố Đài', tw1: 'Phố Đài',
  as1: 'Phố Á', as2: 'Phố Á 2', apse1: 'Phố Á', apse2: 'Phố Úc / Á',
  eu1: 'Phố Âu', euc1: 'Phố Âu', euw1: 'Phố Âu',
  sa1: 'Phố Nam Mỹ', sae1: 'Phố Nam Mỹ', sea1: 'Đông Nam Á',
  th: 'TH', tha: 'TH', id: 'ID', idn: 'ID', ph: 'PH', phl: 'PH',
  hk: 'HK', hkg: 'HK', cn: 'CN', chn: 'CN', my: 'MY', mys: 'MY', sg: 'SG', sgp: 'SG',
};

// Bounded per-isolate caches (keyed by upstream origin so isolated tests never collide)
const upstreamTokens = new Map();
const upstreamLoginPending = new Map();
const orderTrackCache = new Map();
const orderTrackPending = new Map();
const signingKeyCache = new Map();

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parseSafeOrigin(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash) {
      return null;
    }
    return { origin: u.origin, hostname: u.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

async function getSigningHmacKey(env) {
  const explicit = String(env.TRACK_SIGN_KEY || '').trim();
  const email = String(env.HN_EMAIL || '').trim().toLowerCase();
  const pass = String(env.HN_PASSWORD || '');
  const modeKey = explicit.length >= 32 ? 'exp:' + explicit : (email && pass ? 'cred:' + email + '\0' + pass : '');
  if (!modeKey) return null;

  const cacheHash = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', textEnc.encode(modeKey))));
  const cached = signingKeyCache.get(cacheHash);
  if (cached) return cached;

  let rawKeyBytes;
  if (explicit.length >= 32) {
    rawKeyBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', textEnc.encode(explicit)));
  } else {
    const masterKey = await crypto.subtle.importKey(
      'raw',
      textEnc.encode('ebongiu-order-track-v1'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    rawKeyBytes = new Uint8Array(await crypto.subtle.sign('HMAC', masterKey, textEnc.encode(email + '\0' + pass)));
  }
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    rawKeyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  if (signingKeyCache.size >= 8) signingKeyCache.clear();
  signingKeyCache.set(cacheHash, hmacKey);
  return hmacKey;
}

async function verifyOrderToken(code, id, sig, env) {
  const cfg = ORDER_TRACK_CATEGORIES[code];
  if (!cfg) return null;
  const hmacKey = await getSigningHmacKey(env);
  if (!hmacKey) return null;
  const expectedBuf = await crypto.subtle.sign(
    'HMAC',
    hmacKey,
    textEnc.encode('order:' + cfg.category + ':' + id),
  );
  const expected = toBase64Url(new Uint8Array(expectedBuf)).slice(0, 32);
  if (!timingSafeEqualStr(sig, expected)) return null;
  return cfg;
}

function toOptionalNonNegInt(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

function fmtNumVi(n) {
  return Math.round(Number(n || 0)).toLocaleString('vi-VN');
}

function sanitizePhotoUrl(raw, blockedHost) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = /^http:\/\//i.test(trimmed) ? 'https://' + trimmed.slice(7) : trimmed;
  if (!/^https:\/\//i.test(normalized)) return null;
  try {
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    if (u.username || u.password) return null;
    const blockedStem = blockedHost ? blockedHost.split('.')[0] : '';
    if (blockedHost && (host === blockedHost || host.endsWith('.' + blockedHost) || normalized.toLowerCase().includes(blockedHost))) {
      return null;
    }
    if (blockedStem.length >= 6 && normalized.toLowerCase().includes(blockedStem)) {
      return null;
    }
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return null;
    return normalized.slice(0, 500);
  } catch {
    return null;
  }
}

function sanitizePublicNote(raw, blockedHost) {
  let s = String(raw || '').trim();
  if (!s) return null;
  s = s.replace(/https?:\/\/\S+/gi, '').replace(/\b[a-z0-9-]+\.(?:com|vn|net|org|dev|io|us)\b/gi, '').trim();
  const blockedStem = blockedHost ? blockedHost.split('.')[0] : '';
  if (blockedHost && s.toLowerCase().includes(blockedHost)) return null;
  if (blockedStem.length >= 6 && s.toLowerCase().includes(blockedStem)) return null;
  s = s.slice(0, 180).trim();
  return s || null;
}

function translateWaitNotice(rawKey, cfg, blockedHost) {
  const s = String(rawKey || '').trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (/daily\s+home\s+like\s+receive\s+limit/.test(low)) {
    return 'Đã chạm giới hạn nhận sao nhà trong ngày. Hệ thống sẽ tự động chạy tiếp lúc 07:00 sáng.';
  }
  if (/daily\s+like\s+receive\s+limit/.test(low)) {
    return 'Đã chạm giới hạn nhận tim trong ngày. Hệ thống sẽ tự động chạy tiếp lúc 07:00 sáng.';
  }
  if (/daily.*limit/.test(low)) {
    return `Đã chạm giới hạn nhận ${cfg.unit} trong ngày. Hệ thống sẽ tự động chạy tiếp sau khi reset (07:00 sáng).`;
  }
  if (/player\s+not\s+found/.test(low)) {
    return 'Chưa tìm thấy nhân vật trong game. Vui lòng kiểm tra lại tài khoản hoặc liên hệ hỗ trợ.';
  }
  if (/home\s+party|party/.test(low)) {
    return 'Cần mở tiệc tại nhà ở đúng phố để hệ thống tiếp tục buff sao.';
  }
  if (/offline|not\s+online/.test(low)) {
    return 'Nhân vật đang ngoại tuyến — hệ thống sẽ tự động thử lại khi đủ điều kiện.';
  }
  const cleaned = sanitizePublicNote(s, blockedHost);
  if (cleaned && /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(cleaned)) {
    return cleaned;
  }
  return 'Đơn đang tạm chờ điều kiện phù hợp trong game để tiếp tục chạy.';
}

function buildPublicOrderView(cfg, row, blockedHost) {
  if (!cfg || !row) return null;
  const category = cfg.category;
  const rawStatus = String(row.status || 'pending').trim().toLowerCase();
  const totalCnt = Math.max(0, Number(row.total_cnt ?? 0));
  const rawCompleted = Math.max(0, Number(row.completed_cnt ?? 0));
  const completedCnt = totalCnt > 0 ? Math.min(totalCnt, rawCompleted) : rawCompleted;
  const sendingCnt = Math.max(0, Number(row.sending_cnt ?? 0));
  const remainingCnt = Math.max(0, totalCnt - completedCnt);
  const isCompleted = rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'finished';
  const isCancelled = rawStatus === 'cancelled' || rawStatus === 'canceled';
  const isFailed = rawStatus === 'failed' || rawStatus === 'error';
  const isTerminal = isCompleted || isCancelled || isFailed;
  const isActive = isTerminal ? false : Boolean(row.is_active ?? true);
  const pct = isCompleted ? 100 : (totalCnt > 0 ? Math.min(100, Math.round((completedCnt / totalCnt) * 100)) : 0);

  const waitingInQueue = Boolean(row.waiting_for_order_id || row.waiting_for_turn);
  const waitNotice = isTerminal ? null : translateWaitNotice(row.latest_wait_error_key, cfg, blockedHost);
  const presence = category === 'buff_tim' ? sanitizePublicNote(row.customer_presence, blockedHost) : null;
  const presenceOnline = category === 'buff_tim' && typeof row.customer_presence_online === 'boolean' ? row.customer_presence_online : null;
  const homePartyOpen = category === 'buff_sao' && typeof row.home_party_open === 'boolean' ? row.home_party_open : null;
  const homePartyPresence = category === 'buff_sao' ? sanitizePublicNote(row.home_party_presence, blockedHost) : null;
  const homePartyNote = category === 'buff_sao' && !isTerminal ? sanitizePublicNote(row.home_party_note, blockedHost) : null;
  const awaitingVerify = !isTerminal && (
    (category === 'buff_sao' && Boolean(row.awaiting_like_verify)) ||
    (category === 'buff_buoc_chan' && Boolean(row.awaiting_visit_verify))
  );
  const guestbookMessage = category === 'guestbook' ? sanitizePublicNote(row.guest_book_message || '', blockedHost) : null;

  let statusText = 'Chờ xử lý';
  let statusHint = '';
  if (isCompleted) {
    statusText = 'Hoàn thành';
    statusHint = `Đơn đã hoàn thành đủ ${fmtNumVi(totalCnt)} ${cfg.unit}.`;
  } else if (isCancelled) {
    statusText = 'Đã hủy';
    statusHint = 'Đơn đã được hủy và dừng xử lý.';
  } else if (isFailed) {
    statusText = 'Lỗi đơn';
    statusHint = 'Đơn gặp sự cố trong quá trình xử lý. Vui lòng liên hệ hỗ trợ.';
  } else if (!isActive) {
    statusText = 'Tạm dừng';
    statusHint = 'Đơn đang tạm dừng (giữ nguyên toàn bộ tiến độ đã chạy).';
  } else if (waitNotice) {
    statusText = 'Tạm chờ giới hạn';
    statusHint = waitNotice;
  } else if (waitingInQueue) {
    statusText = 'Đang xếp hàng';
    statusHint = 'Đang chờ đơn trước cùng nhân vật hoàn tất để tự động chạy tiếp.';
  } else if (rawStatus === 'assigned' || rawStatus === 'running' || rawStatus === 'processing' || rawStatus === 'sending' || completedCnt > 0 || sendingCnt > 0) {
    statusText = 'Đang chạy';
    if (category === 'buff_sao' && homePartyOpen === false && homePartyNote) {
      statusHint = `Đang chờ tiệc tại nhà: ${homePartyNote}.`;
    } else if (awaitingVerify) {
      statusHint = category === 'buff_buoc_chan'
        ? 'Đang đối chiếu số bước chân vừa tăng cho nhân vật.'
        : 'Đang xác minh lượt sao vừa buff cho nhân vật.';
    } else if (remainingCnt === 0 && totalCnt > 0) {
      statusHint = `Đã đủ ${fmtNumVi(totalCnt)} ${cfg.unit} — hệ thống đang đối soát & chốt hoàn thành đơn.`;
    } else if (sendingCnt > 0) {
      statusHint = `Hệ thống đang đẩy tiến độ (+${fmtNumVi(sendingCnt)} ${cfg.unit} đang gửi).`;
    } else {
      statusHint = `Hệ thống đang xử lý đơn — còn lại ${fmtNumVi(remainingCnt)} ${cfg.unit}.`;
    }
  } else {
    statusText = 'Đang tiếp nhận';
    statusHint = 'Đơn đã vào hàng đợi và sẽ tự động bắt đầu ngay khi đến lượt.';
  }

  const createdAt = row.created_at || null;
  const updatedAt = row.updated_at || null;
  const lastAssignedAt = row.last_assigned_at || null;
  const completedAt = row.completed_at || (isCompleted ? updatedAt : null);

  const startedRunning = isCompleted || completedCnt > 0 || sendingCnt > 0 || rawStatus === 'assigned' || rawStatus === 'running' || rawStatus === 'processing';
  const queueStepState = isCompleted
    ? 'done'
    : (isCancelled || isFailed)
      ? (startedRunning ? 'done' : 'error')
      : (!isActive && !startedRunning)
        ? 'paused'
        : (startedRunning && !waitingInQueue)
          ? 'done'
          : 'active';

  const queueStepDesc = waitingInQueue
    ? 'Đang xếp hàng chờ đơn trước cùng nhân vật hoàn tất'
    : (category === 'buff_sao' && homePartyOpen === false && completedCnt === 0 && !isTerminal)
      ? 'Cần mở tiệc tại nhà đúng khu vực để bắt đầu nhận sao'
      : queueStepState === 'done'
        ? 'Đã xác nhận nhân vật & kết nối luồng chạy'
        : queueStepState === 'paused'
          ? 'Đơn tạm dừng trước khi vào luồng chạy'
          : queueStepState === 'error'
            ? 'Đã dừng trước khi bắt đầu xử lý'
            : 'Đang xác nhận nhân vật & sắp xếp lượt xử lý';

  const runStepState = isCompleted
    ? 'done'
    : (isCancelled || isFailed)
      ? 'error'
      : (!isActive || Boolean(waitNotice))
        ? 'paused'
        : (startedRunning && !waitingInQueue)
          ? 'active'
          : 'pending';

  const runStepDesc = isCompleted
    ? `Đã hoàn tất đủ ${fmtNumVi(totalCnt)} ${cfg.unit}`
    : (isCancelled || isFailed)
      ? `Dừng ở ${fmtNumVi(completedCnt)}/${fmtNumVi(totalCnt)} ${cfg.unit}`
      : !isActive
        ? `Tạm dừng ở ${fmtNumVi(completedCnt)}/${fmtNumVi(totalCnt)} ${cfg.unit}`
        : waitNotice
          ? `Đã chạy ${fmtNumVi(completedCnt)}/${fmtNumVi(totalCnt)} ${cfg.unit} · Tạm chờ mở lại`
          : runStepState === 'active'
            ? `Đã đạt ${fmtNumVi(completedCnt)}/${fmtNumVi(totalCnt)} ${cfg.unit}${sendingCnt > 0 ? ` · Đang gửi +${fmtNumVi(sendingCnt)}` : ''}`
            : `Chuẩn bị chạy ${fmtNumVi(totalCnt)} ${cfg.unit}`;

  const finishStepState = isCompleted ? 'done' : (isCancelled || isFailed) ? 'error' : 'pending';
  const finishStepTitle = isCancelled ? 'Đơn đã hủy' : isFailed ? 'Đơn gặp lỗi' : 'Hoàn thành đơn';
  const finishStepDesc = isCompleted
    ? `Đã hoàn thành 100% gói ${fmtNumVi(totalCnt)} ${cfg.unit}`
    : isCancelled
      ? 'Đơn đã được hủy theo yêu cầu'
      : isFailed
        ? 'Vui lòng liên hệ hỗ trợ để kiểm tra đơn'
        : remainingCnt === 0 && totalCnt > 0
          ? 'Đã đạt 100% số lượng — đang chốt hoàn thành đơn'
          : `Còn lại ${fmtNumVi(remainingCnt)} ${cfg.unit} để hoàn tất`;

  const workflow = [
    { key: 'received', title: 'Tiếp nhận đơn', desc: `Đã tạo gói ${fmtNumVi(totalCnt)} ${cfg.unit}`, state: 'done', time: createdAt },
    { key: 'queued', title: 'Xếp hàng & kết nối', desc: queueStepDesc, state: queueStepState, time: null },
    { key: 'running', title: cfg.runStepTitle, desc: runStepDesc, state: runStepState, time: lastAssignedAt || (startedRunning ? updatedAt : null) },
    { key: 'completed', title: finishStepTitle, desc: finishStepDesc, state: finishStepState, time: isTerminal ? (completedAt || updatedAt) : null },
  ];

  const rawCust = row.customer && typeof row.customer === 'object' ? row.customer : null;
  const rawProfile = row.game_profile && typeof row.game_profile === 'object' ? row.game_profile : null;
  const nickname = String(rawProfile?.nickname || rawCust?.nickname || 'Khách hàng').trim().slice(0, 100);
  const avatarUrl = sanitizePhotoUrl(rawProfile?.photo_url ?? rawCust?.photo_url ?? null, blockedHost);
  const level = toOptionalNonNegInt(rawProfile?.achievement_level ?? rawCust?.achievement_level);
  const regKey = String(rawProfile?.region || '').trim().toLowerCase();
  const regionName = String(rawProfile?.region_name || '').trim().slice(0, 64) || REGION_LABELS[regKey] || '';
  const likes = toOptionalNonNegInt(rawProfile?.user_likes);
  const homeLikes = toOptionalNonNegInt(rawProfile?.home_likes);
  const visits = toOptionalNonNegInt(rawProfile?.total_home_visit_count);
  const followers = toOptionalNonNegInt(rawProfile?.follower_count);
  const profileVisits = toOptionalNonNegInt(rawProfile?.total_profile_visit_count);
  const todayProfileVisits = toOptionalNonNegInt(rawProfile?.today_profile_visit_count);
  const stats = (likes !== undefined || homeLikes !== undefined || visits !== undefined || followers !== undefined || profileVisits !== undefined)
    ? {
        ...(likes !== undefined && { likes }),
        ...(homeLikes !== undefined && { homeLikes }),
        ...(visits !== undefined && { visits }),
        ...(followers !== undefined && { followers }),
        ...(profileVisits !== undefined && { profileVisits }),
        ...(todayProfileVisits !== undefined && { todayProfileVisits }),
      }
    : null;
  const customer = {
    nickname,
    ...(avatarUrl && { avatarUrl }),
    ...(level !== undefined && { level }),
    ...(regionName && { regionName }),
    ...(stats && { stats }),
  };

  const summaryMap = {
    buff_tim: `Buff ${fmtNumVi(totalCnt)} Tim`,
    buff_sao: `Buff ${fmtNumVi(totalCnt)} Sao`,
    buff_fan: `Tăng ${fmtNumVi(totalCnt)} Fan`,
    buff_buoc_chan: `Tăng ${fmtNumVi(totalCnt)} Bước chân`,
    guestbook: `Kí tường ${fmtNumVi(totalCnt)} bài viết`,
    buff_luot_xem: `Tăng ${fmtNumVi(totalCnt)} Lượt xem`,
  };
  const details = {};
  if (presence) details.presence = presence;
  if (presenceOnline !== null) details.presenceOnline = presenceOnline;
  if (homePartyOpen !== null) details.homePartyOpen = homePartyOpen;
  if (homePartyPresence) details.homePartyPresence = homePartyPresence;
  if (homePartyNote) details.homePartyNote = homePartyNote;
  if (awaitingVerify) details.awaitingVerify = true;
  if (guestbookMessage) details.guestbookMessage = guestbookMessage;
  if (waitingInQueue) details.waitingInQueue = true;
  if (waitNotice) details.waitNotice = waitNotice;

  return {
    trackKind: 'order',
    category,
    categoryName: cfg.label,
    kicker: cfg.kicker,
    primaryStat: cfg.primaryStat,
    remoteOrderId: Number(row.id),
    summary: summaryMap[category] || cfg.label,
    customerNickname: customer.nickname,
    customer,
    status: rawStatus,
    statusText,
    statusHint,
    isActive,
    isTerminal,
    totalCnt,
    completedCnt,
    sendingCnt,
    remainingCnt,
    pct,
    createdAt,
    updatedAt,
    lastAssignedAt,
    completedAt,
    details,
    workflow,
    progress: {
      unit: cfg.unit,
      syncedAt: new Date().toISOString(),
    },
  };
}

async function loginUpstream(origin, env, force = false) {
  if (!force) {
    const cached = upstreamTokens.get(origin);
    if (cached) return cached;
  }
  const existing = upstreamLoginPending.get(origin);
  if (existing) return existing;
  const email = String(env.HN_EMAIL || '').trim();
  const password = String(env.HN_PASSWORD || '');
  if (!email || !password) throw new Error('UPSTREAM_CONFIG_MISSING');

  const job = (async () => {
    const res = await fetch(origin + '/api/auth/login', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('application/json')) {
      throw new Error('UPSTREAM_AUTH_FAILED');
    }
    const data = await res.json();
    if (!data || typeof data.token !== 'string' || !data.token) {
      throw new Error('UPSTREAM_AUTH_FAILED');
    }
    if (upstreamTokens.size >= 8) upstreamTokens.clear();
    upstreamTokens.set(origin, data.token);
    return data.token;
  })().finally(() => {
    upstreamLoginPending.delete(origin);
  });
  upstreamLoginPending.set(origin, job);
  return job;
}

async function upstreamGet(origin, pathAndQuery, env, retry = true) {
  const token = await loginUpstream(origin, env, false);
  const res = await fetch(origin + pathAndQuery, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    headers: {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Authorization: 'Bearer ' + token,
    },
  });
  if (res.status === 401 && retry) {
    if (upstreamTokens.get(origin) === token) upstreamTokens.delete(origin);
    await loginUpstream(origin, env, true);
    return upstreamGet(origin, pathAndQuery, env, false);
  }
  if (res.status === 404) return { notFound: true, data: null };
  if (!res.ok || !res.headers.get('content-type')?.startsWith('application/json')) {
    throw new Error('UPSTREAM_HTTP_' + res.status);
  }
  const data = await res.json();
  if (data && data.success === false) {
    throw new Error('UPSTREAM_REJECTED');
  }
  return { notFound: false, data };
}

async function fetchDirectOrderProgress(origin, hostname, cfg, id, env) {
  const searchOne = async (group) => {
    const qs = group
      ? `?status_group=${group}&search=${id}&per_page=100`
      : `?search=${id}&per_page=100`;
    const r = await upstreamGet(origin, cfg.apiPath + qs, env);
    const list = Array.isArray(r.data?.data?.data) ? r.data.data.data : null;
    if (!list) throw new Error('UPSTREAM_INVALID_LIST');
    return list.find(o => o && String(o.id) === String(id)) || null;
  };
  let row = null;
  if (cfg.hasStatusGroup) {
    row = await searchOne('active');
    if (!row) row = await searchOne('completed');
  } else {
    row = await searchOne(null);
  }
  if (!row) {
    const direct = await upstreamGet(origin, `${cfg.apiPath}/${id}`, env);
    if (!direct.notFound && direct.data?.success && direct.data.data && String(direct.data.data.id) === String(id)) {
      const { tasks: _ignoredTasks, ...cleanRow } = direct.data.data;
      row = cleanRow;
    }
  }
  return row ? buildPublicOrderView(cfg, row, hostname) : null;
}

async function handleDirectOrderTrack(url, match, env) {
  const [, code, id, sig] = match;
  const cfg = await verifyOrderToken(code, id, sig, env);
  if (!cfg) return errorResp(404, 'Không tìm thấy đơn theo dõi.');

  const upstream = parseSafeOrigin(env.HN_BASE_URL);
  if (!upstream) return errorResp(503, 'Dịch vụ theo dõi đang bảo trì. Vui lòng thử lại sau.');

  const cacheKey = `${upstream.origin}|${cfg.category}:${id}`;
  const now = Date.now();
  const wantRefresh = url.searchParams.get('refresh') === '1';
  const entry = orderTrackCache.get(cacheKey);
  if (entry) {
    const isTerminalCached = Boolean(entry.order?.isTerminal);
    const refreshDedupeMs = isTerminalCached ? 30000 : 4000;
    const canReuse = wantRefresh ? (now - (entry.fetchedAt || 0) < refreshDedupeMs) : (now < entry.until);
    if (canReuse) {
      return entry.order
        ? jsonResp({ success: true, cached: true, order: entry.order })
        : errorResp(404, 'Không tìm thấy đơn theo dõi hoặc đơn đã bị xóa.');
    }
  }

  let pending = orderTrackPending.get(cacheKey);
  if (!pending) {
    pending = fetchDirectOrderProgress(upstream.origin, upstream.hostname, cfg, id, env)
      .then(order => {
        if (orderTrackCache.size >= 500) orderTrackCache.delete(orderTrackCache.keys().next().value);
        const t = Date.now();
        const ttlMs = order?.isTerminal ? 300000 : 8000;
        orderTrackCache.set(cacheKey, { order, fetchedAt: t, until: t + ttlMs });
        return order;
      })
      .finally(() => orderTrackPending.delete(cacheKey));
    orderTrackPending.set(cacheKey, pending);
  }

  try {
    const order = await pending;
    if (!order) return errorResp(404, 'Không tìm thấy đơn theo dõi hoặc đơn đã bị xóa.');
    return jsonResp({ success: true, cached: false, order });
  } catch {
    return errorResp(503, 'Chưa tải được tiến độ đơn. Vui lòng bấm "Tải lại dữ liệu" sau ít giây.');
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Direct Read-Only Order Tracking (Tim, Sao, Fan, Bước chân, Bài viết, Lượt xem) -> Direct to upstream, ZERO Render load!
    const order = /^\/api\/public\/order-track\/(bt|bs|bf|bc|gb|bx)_([1-9]\d{0,15})_([A-Za-z0-9_-]{32})$/.exec(url.pathname);
    if (!order || request.method !== 'GET') return errorResp(404, 'Không tìm thấy trang.');

    const limit = await env.TRACK_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!limit.success) return errorResp(429, 'Bạn thao tác quá nhanh. Vui lòng thử lại sau một phút.');
    return handleDirectOrderTrack(url, order, env);
  },
};
