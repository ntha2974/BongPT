import express from 'express';
import { openPostgres } from './postgres-store.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HAS_ZLIB = typeof zlib !== 'undefined' && typeof zlib.gzipSync === 'function';
const HAS_ESBUILD = typeof esbuild !== 'undefined' && typeof esbuild.buildSync === 'function';

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
// Reject sessions created by the former automatic / quick-login UI.
const AUTH_VERSION = 2;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_REMEMBER_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const VN_DAY_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_DURATION_MS = 24 * 60 * 60 * 1000;

function getEndOfVnDayTimestamp(ts = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n)) return Date.now() + SESSION_TTL_MS;
  const vnLocal = n + VN_DAY_OFFSET_MS;
  const nextVnMidnightLocal = (Math.floor(vnLocal / DAY_DURATION_MS) + 1) * DAY_DURATION_MS;
  return nextVnMidnightLocal - VN_DAY_OFFSET_MS;
}

function isSessionExpired(sessionData, now = Date.now()) {
  if (!sessionData || typeof sessionData !== 'object') return true;
  if (sessionData.authVersion !== AUTH_VERSION || !Number.isFinite(sessionData.createdAt)) return true;
  if (sessionData.remember24h) {
    if (now - sessionData.createdAt > SESSION_REMEMBER_MAX_TTL_MS) return true;
    if (Number.isFinite(sessionData.expiresAt) && now >= sessionData.expiresAt) return true;
    if (sessionData.vnDay && sessionData.vnDay !== getMonitorVnDayKey(now)) return true;
    return false;
  }
  return now - sessionData.createdAt > SESSION_TTL_MS;
}
app.set('trust proxy', process.env.RENDER === 'true' ? 1 : false);

// ============================================================================
// SECURITY HEADERS, COMPRESSION & PROTECTED BUNDLE CACHE
// ============================================================================
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// ============================================================================
// ANTI-DDOS, SCANNER FIREWALL & O(1) BOUNDED-MEMORY RATE LIMITERS
// ============================================================================
const ALLOWED_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const SCANNER_PATH_RE = /(?:^|\/)(?:wp-admin|wp-login|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer|cgi-bin|actuator|\.aws|\.kube|vendor\/phpunit|boaform|HNAP1)(?:\/|$|\?)|\.php(?:$|\?)|(?:^|\/)\.(?:env|git)(?:\/|$)/i;

// Reject unsupported methods & oversized URLs first, then answer Render health
// probes immediately BEFORE any rate-limiter, IP ban, JSON parser, or DB flush.
app.use((req, res, next) => {
  if (!ALLOWED_HTTP_METHODS.has(req.method)) {
    return res.status(405).json({ success: false, message: 'Phương thức HTTP không được hỗ trợ.' });
  }
  if (String(req.originalUrl || req.url || '').length > 2048) {
    return res.status(414).json({ success: false, message: 'Đường dẫn yêu cầu quá dài.' });
  }
  next();
});

app.get('/api/health', (req, res) => {
  if (!storageHealthy) tryRecoverTransientPostgres();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(storageHealthy ? 200 : 503).end(JSON.stringify({
    success: storageHealthy,
    storage: postgres ? 'postgresql' : 'json',
    persistent: Boolean(postgres || process.env.DATA_DIR),
    upstream: { connected: upstreamStatus.connected, checkedAt: upstreamStatus.lastCheckedAt },
  }));
});
app.head('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(storageHealthy ? 200 : 503).end();
});

function normalizeClientIp(raw) {
  let s = String(raw || '').trim();
  if (!s) return 'unknown';
  if (s.includes(',')) s = s.split(',')[0].trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  return s.slice(0, 64) || 'unknown';
}

function normalizeIp(raw) {
  const cleaned = normalizeClientIp(raw);
  return cleaned === 'unknown' ? '' : cleaned;
}

function getClientIp(req) {
  if (process.env.RENDER === 'true') {
    const cfIp = normalizeIp(req.headers['cf-connecting-ip'] || req.headers['true-client-ip']);
    if (cfIp && /^[0-9a-fA-F:.]+$/.test(cfIp)) return cfIp;
    const xffIp = normalizeIp(String(req.headers['x-forwarded-for'] || '').split(',')[0]);
    if (xffIp && /^[0-9a-fA-F:.]+$/.test(xffIp)) return xffIp;
  }
  return normalizeIp(req.ip || req.socket?.remoteAddress) || 'unknown';
}

function isLoopbackIp(ip) {
  return !ip || ip === 'unknown' || ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function sanitizeUpstreamText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/https?:\/\/(?:[\w.-]*hoannguyen[\w.-]*)[^\s)'"]*/gi, 'nguồn chính')
    .replace(/hoannguyenplaytogether\.com/gi, 'nguồn chính')
    .replace(/hoannguyen/gi, 'nguồn chính');
}

function hasRealAcceptLanguage(req) {
  const raw = String(req?.headers?.['accept-language'] || '').trim();
  // Real browsers & WebViews send locale tags (e.g. "vi-VN,vi;q=0.9"); Node.js undici sends "*".
  return Boolean(raw && raw !== '*' && /[a-z]{2}/i.test(raw));
}

function classifyClientInfo(req) {
  const ip = getClientIp(req);
  const ua = String(req.headers?.['user-agent'] || '').trim();
  const xrw = String(req.headers?.['x-requested-with'] || '').trim();
  const secChUa = String(req.headers?.['sec-ch-ua'] || '').trim();
  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  const origin = String(req.headers?.['origin'] || '').trim();
  const referer = String(req.headers?.['referer'] || '').trim();
  const acceptLang = hasRealAcceptLanguage(req);
  const webClientHeader = String(req.headers?.['x-ebong-client'] || req.headers?.['x-zn-client'] || '').trim().toLowerCase();
  const autoHeader = String(req.headers?.['x-ebong-auto'] || req.headers?.['x-zn-auto'] || '').trim().toLowerCase();
  const method = String(req.method || 'GET').toUpperCase();
  const isApiWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

  // 1. Confirmed frontend browser-automation signal (navigator.webdriver / Playwright / ChromeDriver)
  if (autoHeader && /^(webdriver|playwright|headless|automation|chromedriver)$/.test(autoHeader)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'bot',
      clientLabel: 'Bot trình duyệt tự động',
      clientReason: `Phát hiện trình duyệt đang bị điều khiển tự động (${autoHeader})`,
    };
  }

  // 2. Confirmed headless / script / API tool signatures (strictly anchored to avoid false positives on phone models)
  if (!ua) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'script',
      clientLabel: 'Script (ẩn User-Agent)',
      clientReason: 'Gọi API không có User-Agent (dấu hiệu script/tool trực tiếp)',
    };
  }
  if (/headlesschrome|playwright|puppeteer|selenium|phantomjs|webdriver|slimerjs|htmlunit|cypress\//i.test(ua) || /headlesschrome/i.test(secChUa)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'bot',
      clientLabel: 'Bot trình duyệt tự động',
      clientReason: 'Phát hiện công cụ tự động hóa trình duyệt (HeadlessChrome / Playwright / Puppeteer / Selenium)',
    };
  }
  if (/python-requests|python-urllib|python-httpx|aiohttp|pycurl|scrapy|\bpython\/\d/i.test(ua)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'script',
      clientLabel: 'Script Python',
      clientReason: 'Gọi API trực tiếp từ thư viện HTTP Python (không qua trình duyệt web)',
    };
  }
  if (/^node(\/|\s|$)|undici|node-fetch|axios\/|^got(\/|\s)|superagent/i.test(ua)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'script',
      clientLabel: 'Script Node.js',
      clientReason: 'Gọi API trực tiếp từ thư viện HTTP Node.js (không qua trình duyệt web)',
    };
  }
  if (/^curl\//i.test(ua)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'script',
      clientLabel: 'Script cURL',
      clientReason: 'Gọi API trực tiếp bằng dòng lệnh cURL',
    };
  }
  if (/^wget\//i.test(ua)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'script',
      clientLabel: 'Script Wget',
      clientReason: 'Gọi API trực tiếp bằng dòng lệnh Wget',
    };
  }
  if (/go-http-client/i.test(ua)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'script',
      clientLabel: 'Script Go',
      clientReason: 'Gọi API trực tiếp từ thư viện Go HTTP Client',
    };
  }
  if (/postmanruntime|insomnia|httpie|hoppscotch|thunder client|bruno-runtime/i.test(ua)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'tool',
      clientLabel: 'Công cụ API (Postman/HTTP)',
      clientReason: 'Gọi API trực tiếp bằng công cụ gửi request (Postman / Insomnia / HTTPie)',
    };
  }
  if (/^okhttp\/|apache-httpclient|^java\/|windows-powershell|powershell\/|libwww-perl|^ruby(\/|\s)|^php\/|^dart\/|^rust\/|reqwest\/|guzzlehttp|fasthttp|restsharp|k6\//i.test(ua)) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'tool',
      clientLabel: 'Script / Tool tự động',
      clientReason: 'Gọi API trực tiếp từ thư viện/script tự động ngoài trình duyệt',
    };
  }

  // 3. Operating System / Device detection
  let os = '';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/iPod/i.test(ua)) os = 'iPod';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  // 4. In-App Browsers (TikTok, Zalo, Messenger, Facebook, Instagram, Telegram, etc.)
  let browser = '';
  let isInApp = false;
  if (/TikTok|BytedanceWebview|ByteLocale|ByteFullLocale|musical_ly|TTWebView|\bTrill\b|\bAweme\b|Bytedance/i.test(ua) || /musically|ugc\.trill|ugc\.aweme|bytedance/i.test(xrw)) {
    browser = 'TikTok';
    isInApp = true;
  } else if (/Zalo/i.test(ua) || /zing\.zalo/i.test(xrw)) {
    browser = 'Zalo';
    isInApp = true;
  } else if (/FBAN\/Messenger|MessengerForiOS|Orca-Android|FB_IAB.*Orca/i.test(ua) || /facebook\.orca/i.test(xrw)) {
    browser = 'Messenger';
    isInApp = true;
  } else if (/FBAN|FBAV|FB_IAB|FBIOS|FB4A/i.test(ua) || /facebook\.katana|facebook\.lite/i.test(xrw)) {
    browser = 'Facebook';
    isInApp = true;
  } else if (/Instagram/i.test(ua) || /instagram\.android/i.test(xrw)) {
    browser = 'Instagram';
    isInApp = true;
  } else if (/\bBarcelona\b/i.test(ua) || /instagram\.barcelona/i.test(xrw)) {
    browser = 'Threads';
    isInApp = true;
  } else if (/Telegram/i.test(ua) || /telegram\.messenger/i.test(xrw)) {
    browser = 'Telegram';
    isInApp = true;
  } else if (/Discord/i.test(ua) || /com\.discord/i.test(xrw)) {
    browser = 'Discord';
    isInApp = true;
  } else if (/\bLine\//i.test(ua) || /naver\.line/i.test(xrw)) {
    browser = 'LINE';
    isInApp = true;
  } else if (/MicroMessenger/i.test(ua) || /tencent\.mm/i.test(xrw)) {
    browser = 'WeChat';
    isInApp = true;
  } else if (/Twitter/i.test(ua) || /twitter\.android/i.test(xrw)) {
    browser = 'X (Twitter)';
    isInApp = true;
  } else if (/Shopee/i.test(ua) || /shopee\./i.test(xrw)) {
    browser = 'Shopee';
    isInApp = true;
  } else if (/\bGSA\//i.test(ua) || /googlequicksearchbox/i.test(xrw)) {
    browser = 'Google App';
    isInApp = true;
  } else if (/Snapchat/i.test(ua)) {
    browser = 'Snapchat';
    isInApp = true;
  } else if (/CapCut/i.test(ua)) {
    browser = 'CapCut';
    isInApp = true;
  } else if (/Viber/i.test(ua)) {
    browser = 'Viber';
    isInApp = true;
  } else if (/WhatsApp/i.test(ua)) {
    browser = 'WhatsApp';
    isInApp = true;
  }

  // 5. Standard Desktop & Mobile Browsers
  if (!browser) {
    if (/coc_coc_browser/i.test(ua)) browser = 'Cốc Cốc';
    else if (/EdgA?|EdgiOS|\bEdg\//i.test(ua)) browser = 'Edge';
    else if (/OPR\/|Opera|OPT\//i.test(ua)) browser = 'Opera';
    else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung';
    else if (/MiuiBrowser/i.test(ua)) browser = 'Xiaomi';
    else if (/HuaweiBrowser/i.test(ua)) browser = 'Huawei';
    else if (/HeyTapBrowser|OppoBrowser/i.test(ua)) browser = 'Oppo';
    else if (/VivoBrowser/i.test(ua)) browser = 'Vivo';
    else if (/UCBrowser|UCWEB/i.test(ua)) browser = 'UC Browser';
    else if (/Brave/i.test(ua) || /"Brave"/i.test(secChUa)) browser = 'Brave';
    else if (/Vivaldi/i.test(ua)) browser = 'Vivaldi';
    else if (/DuckDuckGo/i.test(ua)) browser = 'DuckDuckGo';
    else if (/YaBrowser/i.test(ua)) browser = 'Yandex';
    else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
    else if (/Chrome|CriOS/i.test(ua)) browser = 'Chrome';
    else if (/Safari/i.test(ua)) browser = 'Safari';
  }

  // 6. Generic iOS WKWebView / Android WebView / real browser engine fallback
  if (!browser) {
    if (/(iPhone|iPad|iPod)/i.test(ua) && /AppleWebKit\/\d+/i.test(ua)) {
      browser = 'Trình duyệt trong app';
      isInApp = true;
    } else if (/Android/i.test(ua) && /AppleWebKit\/\d+/i.test(ua)) {
      browser = 'Trình duyệt trong app';
      isInApp = true;
    } else if (/^Mozilla\/5\.0\b/i.test(ua) && /(AppleWebKit\/|Gecko\/)/i.test(ua) && Boolean(os)) {
      browser = 'Trình duyệt web';
    }
  }

  const hasOriginOrReferer = Boolean(origin || referer || secFetchSite === 'same-origin');
  const hasWebAppSignal = webClientHeader === 'web' && Boolean(acceptLang);

  // 7. Unrecognized User-Agent: only flag as script if ALL real browser headers are also missing
  if (!browser) {
    if (acceptLang || hasOriginOrReferer || webClientHeader === 'web') {
      return {
        ip,
        clientKind: 'unknown',
        clientType: 'unknown',
        clientLabel: os ? `Ứng dụng khác · ${os}` : 'Ứng dụng / Trình duyệt khác',
        clientReason: '',
      };
    }
    return {
      ip,
      clientKind: 'script',
      clientType: 'script',
      clientLabel: 'Script / Công cụ lạ',
      clientReason: 'User-Agent không thuộc trình duyệt và thiếu toàn bộ header trình duyệt (Origin/Referer/Accept-Language)',
    };
  }

  // 8. Spoofed browser check on write APIs (POST/PUT/PATCH/DELETE).
  if (isApiWrite && !hasOriginOrReferer && !hasWebAppSignal) {
    return {
      ip,
      clientKind: 'script',
      clientType: 'spoofed',
      clientLabel: `Nghi Script giả ${browser}`,
      clientReason: `Giả mạo ${browser} nhưng gọi API ghi trực tiếp không qua giao diện web (thiếu Origin/Referer)`,
    };
  }

  return {
    ip,
    clientKind: 'browser',
    clientType: isInApp ? 'inapp' : 'browser',
    clientLabel: os ? `${browser} · ${os}` : browser,
    clientReason: '',
  };
}

function hasValidSession(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  const sess = token && db?.sessions?.[token];
  return !isSessionExpired(sess);
}

function createWindowCounter(maxEntries = 4096) {
  const store = new Map();
  function evictIfFull(now) {
    if (store.size < maxEntries) return;
    // Strict O(1) bounded eviction (never scan all entries under distributed DDoS)
    let checked = 0;
    for (const [k, v] of store) {
      if (now >= v.resetAt || store.size >= maxEntries) {
        store.delete(k);
      }
      checked += 1;
      if (store.size < maxEntries || checked >= 8) break;
    }
  }
  return {
    hit(key, windowMs, limit, weight = 1) {
      const now = Date.now();
      let entry = store.get(key);
      if (!entry || now >= entry.resetAt) {
        evictIfFull(now);
        entry = { count: 0, resetAt: now + windowMs };
      }
      entry.count += weight;
      store.set(key, entry);
      return {
        allowed: entry.count <= limit,
        count: entry.count,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    },
    peek(key) {
      const now = Date.now();
      const entry = store.get(key);
      if (!entry || now >= entry.resetAt) return null;
      return entry;
    },
    clear(key) {
      store.delete(key);
    },
    prune(now = Date.now()) {
      for (const [k, v] of store) {
        if (!v || now >= v.resetAt) store.delete(k);
      }
    },
  };
}

const globalIpLimiter = createWindowCounter(4096);
const authUserLimiter = createWindowCounter(2048);
const unauthStaticIpLimiter = createWindowCounter(4096);
const pingIpLimiter = createWindowCounter(4096);
const abuseStrikeCounter = createWindowCounter(4096);
const ipTempBan = new Map();
const loginIpLimiter = createWindowCounter(4096);
const loginAccountFailures = createWindowCounter(4096);
const loginAuditThrottle = createWindowCounter(4096);
const assetMissIpLimiter = createWindowCounter(4096);
const refreshUserLimiter = createWindowCounter(2048);
const manualOrderRefreshWindow = createWindowCounter(2048);
const manualOrderRefreshAt = new Map();
const settlementUserLimiter = createWindowCounter(2048);
const ORDER_MANUAL_REFRESH_COOLDOWN_CTV_MS = 15000;
const ORDER_MANUAL_REFRESH_COOLDOWN_ADMIN_MS = 5000;
const ORDER_MANUAL_REFRESH_WINDOW_MS = 5 * 60 * 1000;
const ORDER_MANUAL_REFRESH_LIMIT_CTV = 6;
const ORDER_MANUAL_REFRESH_LIMIT_ADMIN = 20;

// Global unauthenticated bandwidth circuit breaker (stops TB-scale static DDoS
// amplification while leaving logged-in Admin/CTV traffic and /api/health untouched).
const UNAUTH_EGRESS_WINDOW_MS = 10000;
const UNAUTH_EGRESS_CAP_BYTES = Number(process.env.UNAUTH_EGRESS_CAP_BYTES) || (process.env.RENDER === 'true' ? 20 * 1024 * 1024 : 256 * 1024 * 1024);
let unauthEgressWindowStart = 0;
let unauthEgressBytes = 0;

function consumeUnauthEgress(bytes) {
  const now = Date.now();
  if (now - unauthEgressWindowStart >= UNAUTH_EGRESS_WINDOW_MS) {
    unauthEgressWindowStart = now;
    unauthEgressBytes = 0;
  }
  if (unauthEgressBytes + bytes > UNAUTH_EGRESS_CAP_BYTES) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((unauthEgressWindowStart + UNAUTH_EGRESS_WINDOW_MS - now) / 1000)),
    };
  }
  unauthEgressBytes += bytes;
  return { allowed: true, retryAfterSec: 0 };
}

function recordAbuseStrike(ip, weight = 1) {
  const res = abuseStrikeCounter.hit(ip, 120000, 40, weight);
  if (!res.allowed) {
    const now = Date.now();
    if (ipTempBan.size >= 4096) {
      let checked = 0;
      for (const [k, until] of ipTempBan) {
        if (now >= until || ipTempBan.size >= 4096) ipTempBan.delete(k);
        checked += 1;
        if (ipTempBan.size < 4096 || checked >= 8) break;
      }
    }
    ipTempBan.set(ip, now + 5 * 60 * 1000);
  }
}

function sendRateLimited(res, retryAfterSec, message = 'Quá nhiều yêu cầu từ kết nối của bạn. Vui lòng thử lại sau ít phút.') {
  res.setHeader('Retry-After', String(Math.max(1, Number(retryAfterSec) || 60)));
  return res.status(429).json({ success: false, code: 'RATE_LIMITED', message });
}

function dropRateLimited(req, res, retryAfterSec, message) {
  const sec = Math.max(1, Number(retryAfterSec) || 60);
  if (req.path.startsWith('/api/')) {
    return sendRateLimited(res, sec, message);
  }
  res.setHeader('Retry-After', String(sec));
  return res.status(429).end();
}

app.use((req, res, next) => {
  if (req.path === '/robots.txt' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send('User-agent: *\nDisallow: /\n');
  }
  if (req.path === '/favicon.ico' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(204).end();
  }

  const authed = hasValidSession(req);
  const ip = getClientIp(req);
  const now = Date.now();

  if (!authed) {
    const banUntil = ipTempBan.get(ip);
    if (banUntil) {
      if (now < banUntil) {
        return dropRateLimited(req, res, Math.ceil((banUntil - now) / 1000), 'Địa chỉ mạng đang bị tạm chặn do gửi quá nhiều yêu cầu bất thường.');
      }
      ipTempBan.delete(ip);
    }

    if (SCANNER_PATH_RE.test(req.path)) {
      recordAbuseStrike(ip, 5);
      return res.status(404).end();
    }
  }

  const isLightProbe = req.path === '/api/ping' && (req.method === 'GET' || req.method === 'HEAD');
  if (authed) {
    const aHit = authUserLimiter.hit(ip, 60000, 600);
    if (!aHit.allowed) return sendRateLimited(res, aHit.retryAfterSec);
  } else if (isLightProbe) {
    const pHit = pingIpLimiter.hit(ip, 60000, 300);
    if (!pHit.allowed) return sendRateLimited(res, pHit.retryAfterSec);
  } else {
    const gHit = globalIpLimiter.hit(ip, 60000, 180);
    if (!gHit.allowed) {
      recordAbuseStrike(ip, 3);
      return dropRateLimited(req, res, gHit.retryAfterSec);
    }
  }

  // Block cross-origin browser state-changing API requests (CSRF / automated cross-site abuse)
  if (req.path.startsWith('/api/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.trim() && origin !== 'null') {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        const reqHost = String((process.env.RENDER === 'true' ? req.headers['x-forwarded-host'] : '') || req.headers.host || '').split(',')[0].trim().toLowerCase();
        if (reqHost && originHost !== reqHost) {
          if (!authed) recordAbuseStrike(ip, 5);
          return res.status(403).json({ success: false, message: 'Nguồn gốc yêu cầu không hợp lệ.' });
        }
      } catch {
        if (!authed) recordAbuseStrike(ip, 5);
        return res.status(403).json({ success: false, message: 'Nguồn gốc yêu cầu không hợp lệ.' });
      }
    }
  }
  next();
});

app.use((req, res, next) => {
  if (req.path === '/api/admin/backup/import') return next();
  return express.json({ limit: '256kb' })(req, res, next);
});

function sendJsonPayload(req, res, sendOriginal, body) {
  if (!HAS_ZLIB) return sendOriginal(body);
  const accept = String(req.headers['accept-encoding'] || '');
  const jsonStr = JSON.stringify(body);
  if (jsonStr.length < 1024 || !accept.includes('gzip')) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(jsonStr);
  }
  // Fast gzip level 1 prevents synchronous Brotli CPU pauses on 0.1-vCPU containers
  const rawBuf = Buffer.from(jsonStr, 'utf8');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  const compressed = zlib.gzipSync(rawBuf, { level: 1 });
  res.setHeader('Content-Encoding', 'gzip');
  return res.send(compressed);
}

// Read-only POST endpoints (lookup/preview) never mutate persistent DB state.
const READ_ONLY_POST_PATHS = new Set([
  '/catalog/preview-fruit',
  '/customer/search-ingame',
  '/customer/select-ingame',
  '/customer/select-recent',
  '/customer/resolve-role-id',
  '/tools/identity/lookup',
  '/tools/identity/profile',
  '/admin/monitor/suspicious/clear',
]);

app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  const sendOriginal = res.json.bind(res);
  const send = body => sendJsonPayload(req, res, sendOriginal, body);
  const unavailable = () => {
    res.status(503);
    return send({ success: false, message: 'Kho dữ liệu tạm thời chưa sẵn sàng.' });
  };
  const apiPath = req.path;
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  const isReadOnlyPost = req.method === 'POST' && READ_ONLY_POST_PATHS.has(apiPath);
  const isWriteMutation = isMutation && !isReadOnlyPost;

  res.json = body => {
    const actor = req.user || req.auditUser;
    const statusCode = res.statusCode;
    const isCtvBlockedGet = Boolean(
      !isMutation &&
      actor &&
      actor.role === 'ctv' &&
      (statusCode === 403 || statusCode === 429)
    );
    const isRamOnlyGet = Boolean(!isMutation && actor && (req.recordRamAudit === true || isCtvBlockedGet));
    const recordActivity = Boolean(actor && !req.skipAudit && (isMutation || isRamOnlyGet));
    let committed = null;
    if (recordActivity) {
      const clientInfo = req.clientInfo || classifyClientInfo(req);
      const actionStr = `${req.method} ${apiPath}`;
      const isUnauthAdminFailure = actor.role === 'admin' && !req.user && statusCode >= 400;
      const includeClientMeta = actor.role !== 'admin' || isUnauthAdminFailure;
      const details = {
        status: statusCode,
        ...(includeClientMeta ? {
          ip: clientInfo.ip,
          clientLabel: clientInfo.clientLabel,
          clientKind: clientInfo.clientKind,
          ...(clientInfo.clientType ? { clientType: clientInfo.clientType } : {}),
          ...(clientInfo.clientReason ? { clientReason: clientInfo.clientReason } : {}),
        } : {}),
        ...req.auditDetails,
      };
      if (statusCode >= 400 && body && typeof body === 'object') {
        if (body.code && !details.errorCode) details.errorCode = String(body.code).slice(0, 64);
        if (typeof body.message === 'string' && !details.errorMessage) {
          details.errorMessage = sanitizeUpstreamText(body.message).slice(0, 160);
        }
      }
      if (actor.role === 'ctv' && (req.user || statusCode < 400)) {
        trackCtvClientPresence(actor, clientInfo, req);
      }
      if (isMutation && !req.ramOnlyAudit && statusCode !== 429) {
        pushAuditRecord(actor, actionStr, details);
      } else {
        pushRamOnlyAuditRecord(actor, actionStr, details);
      }
      evaluateSuspiciousActivity(actor, actionStr, statusCode, details);
      if (!req.skipDbSave && isMutation && (isWriteMutation || req.needsSave)) {
        committed = saveDb(db);
      } else if (!req.skipDbSave && req.needsSave) {
        committed = saveDb(db);
      }
    } else if (!req.skipDbSave && req.needsSave) {
      committed = saveDb(db);
    } else if (apiPath !== '/ping' && postgres?.hasPending?.()) {
      committed = postgres.flush();
    }
    if (!committed) return send(body);
    committed.then(() => send(body), unavailable);
    return res;
  };
  if (postgres && apiPath !== '/ping') {
    if (!storageHealthy) {
      tryRecoverTransientPostgres();
      return unavailable();
    }
    const mayMutatePostgres = isWriteMutation && Boolean(req.headers.authorization);
    if (mayMutatePostgres) {
      postgres.ready().then(ready => {
        if (!ready) {
          storageHealthy = false;
          storageFailureTransient = false;
          console.error('PostgreSQL writer lock was taken by another instance; marking storage unhealthy for restart.');
          return unavailable();
        }
        return storageHealthy ? next() : unavailable();
      }, unavailable);
      return;
    }
    if (postgres.hasPending?.()) {
      postgres.flush().then(() => storageHealthy ? next() : unavailable(), unavailable);
      return;
    }
  }
  next();
});

// Pre-bundled, minified & compressed static assets (zero source comments, zero raw JS exposure, instant ETag 304)
const PUBLIC_DIR = path.join(__dirname, 'public');
const staticCache = new Map();
let cachedAssetBuildVersion = '';

function getAssetBuildVersion() {
  if (cachedAssetBuildVersion) return cachedAssetBuildVersion;
  try {
    const hash = crypto.createHash('sha1');
    for (const rel of ['index.html', 'app.js', 'styles.css', 'tools.js', 'track-order.js', 'manifest.webmanifest']) {
      const p = path.join(PUBLIC_DIR, rel);
      if (fs.existsSync(p)) hash.update(fs.readFileSync(p));
    }
    cachedAssetBuildVersion = hash.digest('hex').slice(0, 12);
  } catch {
    cachedAssetBuildVersion = 'v1';
  }
  return cachedAssetBuildVersion;
}

function packStaticBuffer(rawBuf, mime, { compress = true } = {}) {
  const hash = crypto.createHash('sha1').update(rawBuf).digest('hex').slice(0, 16);
  const etag = `"${hash}"`;
  const gzip = compress && HAS_ZLIB ? zlib.gzipSync(rawBuf, { level: 6 }) : null;
  const br = compress && HAS_ZLIB && typeof zlib.brotliCompressSync === 'function'
    ? zlib.brotliCompressSync(rawBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
    : null;
  return { raw: rawBuf, gzip, br, etag, hash, mime };
}

function minifyHtmlDocument(html, jsHash = '', cssHash = '') {
  const buildVer = getAssetBuildVersion();
  const cssUrl = cssHash ? `/assets/ebongiu.bundle.css?v=${cssHash}` : '/assets/ebongiu.bundle.css';
  const jsUrl = jsHash ? `/assets/ebongiu.bundle.js?v=${jsHash}` : '/assets/ebongiu.bundle.js';
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/head>/i, `<meta name="ebongiu-build" content="${buildVer}" /></head>`)
    .replace(/href="\/styles\.css"/g, `href="${cssUrl}"`)
    .replace(/<script\s+type="module"\s+src="\/app\.js"><\/script>/g, `<script src="${jsUrl}" defer></script>`)
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function ensureProtectedAssets() {
  if (staticCache.size > 0 || !HAS_ESBUILD) return;
  try {
    const htmlPath = path.join(PUBLIC_DIR, 'index.html');
    const jsPath = path.join(PUBLIC_DIR, 'app.js');
    const cssPath = path.join(PUBLIC_DIR, 'styles.css');
    if (!fs.existsSync(htmlPath) || !fs.existsSync(jsPath) || !fs.existsSync(cssPath)) return;

    const bundledJs = esbuild.buildSync({
      entryPoints: [jsPath],
      bundle: true,
      minify: true,
      format: 'iife',
      target: ['es2020'],
      legalComments: 'none',
      sourcemap: false,
      write: false,
    });
    const jsOut = bundledJs.outputFiles?.[0]?.contents;
    if (!jsOut) return;

    const cssRaw = fs.readFileSync(cssPath, 'utf8');
    const cssMin = esbuild.transformSync(cssRaw, { loader: 'css', minify: true, legalComments: 'none' }).code;

    const jsPacked = packStaticBuffer(Buffer.from(jsOut), 'application/javascript; charset=utf-8');
    const cssPacked = packStaticBuffer(Buffer.from(cssMin, 'utf8'), 'text/css; charset=utf-8');

    const htmlRaw = fs.readFileSync(htmlPath, 'utf8');
    const htmlMin = minifyHtmlDocument(htmlRaw, jsPacked.hash, cssPacked.hash);

    const trackJsPath = path.join(PUBLIC_DIR, 'track-order.js');
    if (fs.existsSync(trackJsPath)) {
      const trackJsOut = esbuild.buildSync({
        entryPoints: [trackJsPath],
        bundle: true,
        minify: true,
        format: 'iife',
        target: ['es2020'],
        legalComments: 'none',
        sourcemap: false,
        write: false,
      }).outputFiles?.[0]?.contents;
      if (trackJsOut) {
        staticCache.set('assets/ebongiu.track.js', packStaticBuffer(Buffer.from(trackJsOut), 'application/javascript; charset=utf-8'));
      }
    }

    const swJsPath = path.join(PUBLIC_DIR, 'sw.js');
    if (fs.existsSync(swJsPath)) {
      const swSrc = fs.readFileSync(swJsPath, 'utf8').replace(/__EBONGIU_SW_BUILD__/g, getAssetBuildVersion());
      const swMin = esbuild.transformSync(swSrc, {
        loader: 'js',
        minify: true,
        target: ['es2020'],
        legalComments: 'none',
      }).code;
      if (swMin) {
        staticCache.set('sw.js', packStaticBuffer(Buffer.from(swMin, 'utf8'), 'application/javascript; charset=utf-8'));
      }
    }

    const manifestPath = path.join(PUBLIC_DIR, 'manifest.webmanifest');
    if (fs.existsSync(manifestPath)) {
      const manifestMin = JSON.stringify(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
      staticCache.set('manifest.webmanifest', packStaticBuffer(Buffer.from(manifestMin, 'utf8'), 'application/manifest+json; charset=utf-8'));
    }

    staticCache.set('index.html', packStaticBuffer(Buffer.from(htmlMin, 'utf8'), 'text/html; charset=utf-8'));
    staticCache.set('assets/ebongiu.bundle.js', jsPacked);
    staticCache.set('assets/ebongiu.bundle.css', cssPacked);

    for (const [imgFile, mime] of [
      ['kitty-shop.jpg', 'image/jpeg'],
      ['icons/apple-touch-icon.png', 'image/png'],
      ['icons/icon-192.png', 'image/png'],
      ['icons/icon-512.png', 'image/png'],
      ['icons/icon-maskable-192.png', 'image/png'],
      ['icons/icon-maskable-512.png', 'image/png'],
    ]) {
      const imgPath = path.join(PUBLIC_DIR, imgFile);
      if (fs.existsSync(imgPath)) {
        staticCache.set(imgFile, packStaticBuffer(fs.readFileSync(imgPath), mime, { compress: false }));
      }
    }
  } catch (err) {
    console.error('Asset bundle build failed:', err.message);
  }
}

function serveCachedStatic(req, res, cacheKey) {
  ensureProtectedAssets();
  const asset = staticCache.get(cacheKey);
  if (!asset) return false;

  const isHtml = cacheKey === 'index.html';
  const isNoCachePwa = cacheKey === 'sw.js' || cacheKey === 'manifest.webmanifest';
  const isVersionedBundle = (cacheKey === 'assets/ebongiu.bundle.js' || cacheKey === 'assets/ebongiu.bundle.css');
  const forceFreshHtml = isHtml && Boolean(req.query?._u);
  let cacheControl = 'public, max-age=604800, immutable';
  if (forceFreshHtml) {
    cacheControl = 'no-store';
  } else if (isNoCachePwa) {
    cacheControl = 'no-cache';
  } else if (isHtml) {
    cacheControl = 'public, max-age=30, stale-while-revalidate=120';
  } else if (isVersionedBundle) {
    cacheControl = req.query?.v === asset.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=300';
  }

  res.setHeader('Content-Type', asset.mime);
  res.setHeader('Cache-Control', cacheControl);
  if (cacheKey === 'sw.js') {
    res.setHeader('Service-Worker-Allowed', '/');
  }
  res.setHeader('ETag', asset.etag);
  if (asset.gzip || asset.br) res.setHeader('Vary', 'Accept-Encoding');

  if (!forceFreshHtml && req.headers['if-none-match'] === asset.etag) {
    res.status(304).end();
    return true;
  }

  const accept = String(req.headers['accept-encoding'] || '');
  let payload = asset.raw;
  let encoding = '';
  if (asset.br && accept.includes('br')) {
    payload = asset.br;
    encoding = 'br';
  } else if (asset.gzip && accept.includes('gzip')) {
    payload = asset.gzip;
    encoding = 'gzip';
  }

  if (!hasValidSession(req)) {
    const ip = getClientIp(req);
    const staticHit = unauthStaticIpLimiter.hit(ip, 60000, 45);
    if (!staticHit.allowed) {
      recordAbuseStrike(ip, 4);
      res.setHeader('Retry-After', String(staticHit.retryAfterSec));
      res.status(429).end();
      return true;
    }
    const egress = consumeUnauthEgress(payload.length);
    if (!egress.allowed) {
      res.setHeader('Retry-After', String(egress.retryAfterSec));
      res.status(429).end();
      return true;
    }
  }

  if (encoding) res.setHeader('Content-Encoding', encoding);
  res.send(payload);
  return true;
}

const BLOCKED_RAW_PATHS = new Set(['app.js', 'tools.js', 'track-order.js', 'styles.css', 'index.html']);
const BLOCKED_EXTENSIONS = /\.(?:js|mjs|cjs|css|json|map|env|sql|log|bak|md|yml|yaml|ts|tsx|jsx|php|sh|ps1)$/i;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path.startsWith('/api/')) return next();
  const cleanPath = req.path.replace(/^\/+/, '');
  if (cleanPath.startsWith('.') || cleanPath.includes('/.')) {
    return res.status(404).end();
  }
  if (req.path === '/') {
    if (serveCachedStatic(req, res, 'index.html')) return;
  }
  if (cleanPath === 'apple-touch-icon.png' || cleanPath === 'apple-touch-icon-precomposed.png') {
    if (serveCachedStatic(req, res, 'icons/apple-touch-icon.png')) return;
  }
  if (
    cleanPath === 'assets/ebongiu.bundle.js' ||
    cleanPath === 'assets/ebongiu.bundle.css' ||
    cleanPath === 'assets/ebongiu.track.js' ||
    cleanPath === 'sw.js' ||
    cleanPath === 'manifest.webmanifest' ||
    cleanPath === 'kitty-shop.jpg' ||
    /^icons\/(?:apple-touch-icon|icon-192|icon-512|icon-maskable-192|icon-maskable-512)\.png$/.test(cleanPath)
  ) {
    if (serveCachedStatic(req, res, cleanPath)) return;
  }
  if ((HAS_ESBUILD && BLOCKED_RAW_PATHS.has(cleanPath)) || BLOCKED_EXTENSIONS.test(cleanPath)) {
    return res.status(404).end();
  }
  next();
});

app.use(express.static(PUBLIC_DIR, {
  dotfiles: 'deny',
  setHeaders(res, filePath) {
    if (/\.(html|js|css|webmanifest)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.(jpg|jpeg|png|webp|svg|ico)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=604800');
  },
}));

// ============================================================================
// PASSWORD HASHING & RATE LIMITING
// ============================================================================
function hashPassword(plain) {
  const s = String(plain || '');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(s, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function hashPasswordAsync(plain) {
  const s = String(plain || '');
  const salt = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(s, salt, 64, (err, derived) => {
      if (err) reject(err);
      else resolve(`scrypt$${salt}$${derived.toString('hex')}`);
    });
  });
}

let activeScryptOps = 0;
const MAX_CONCURRENT_SCRYPT = 6;

function verifyPasswordAsync(plain, stored) {
  const p = String(plain || '');
  const st = String(stored || '');
  if (!p || p.length > 128 || !st) return Promise.resolve(false);
  if (!st.startsWith('scrypt$')) {
    return Promise.resolve(p === st);
  }
  const parts = st.split('$');
  if (parts.length !== 3) return Promise.resolve(false);
  const [, salt, hashHex] = parts;
  const expected = Buffer.from(hashHex, 'hex');
  if (activeScryptOps >= MAX_CONCURRENT_SCRYPT) {
    return Promise.reject(Object.assign(new Error('Hệ thống đang bận xác thực. Vui lòng thử lại sau vài giây.'), { status: 503 }));
  }
  activeScryptOps += 1;
  return new Promise((resolve, reject) => {
    crypto.scrypt(p, salt, 64, (err, derived) => {
      activeScryptOps = Math.max(0, activeScryptOps - 1);
      if (err) reject(err);
      else if (derived.length !== expected.length) resolve(false);
      else resolve(crypto.timingSafeEqual(derived, expected));
    });
  });
}

const LOGIN_SPRAY_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_SPRAY_DISTINCT_THRESHOLD = 3;
const LOGIN_SCRIPT_FAIL_THRESHOLD = 3;
const LOGIN_AUTO_BLOCK_MS = 30 * 60 * 1000;
const ADMIN_LOGIN_FAIL_DELAY_MS = process.env.ADMIN_LOGIN_FAIL_DELAY_MS !== undefined
  ? Math.min(5000, Math.max(0, Number(process.env.ADMIN_LOGIN_FAIL_DELAY_MS) || 0))
  : 500;

const loginIpFailTracker = new Map(); // ip -> Array<{ ts, username, isScript, isAdmin }>
const autoBlockedLoginIps = new Map(); // ip -> { ip, reason, blockedAt, expiresAt, attempts, usernames }

function isValidBlockableIp(ip) {
  const clean = normalizeClientIp(ip);
  if (isLoopbackIp(clean)) return false;
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(clean) || /^[0-9a-f:]{3,45}$/i.test(clean);
}

function sanitizeBlockedIps(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const ip = normalizeClientIp(typeof item === 'string' ? item : item?.ip);
    if (!isValidBlockableIp(ip) || seen.has(ip)) continue;
    seen.add(ip);
    out.push({
      ip,
      reason: sanitizeUpstreamText(String((typeof item === 'object' && item?.reason) || 'Admin chặn thủ công')).slice(0, 180),
      blockedAt: (typeof item === 'object' && typeof item?.blockedAt === 'string' && item.blockedAt) || new Date().toISOString(),
      blockedBy: String((typeof item === 'object' && item?.blockedBy) || 'admin').slice(0, 64),
    });
    if (out.length >= 200) break;
  }
  return out;
}

function getManualIpBlockEntry(ip) {
  const clean = normalizeClientIp(ip);
  if (isLoopbackIp(clean)) return null;
  const list = Array.isArray(db?.settings?.blockedIps) ? db.settings.blockedIps : [];
  const found = list.find(entry => entry && entry.ip === clean);
  if (!found) return null;
  return {
    ip: clean,
    mode: 'manual',
    reason: found.reason || 'Admin chặn thủ công',
    blockedAt: found.blockedAt || null,
    blockedBy: found.blockedBy || 'admin',
    expiresAt: null,
  };
}

function getAutoIpBlockEntry(ip, now = Date.now()) {
  const clean = normalizeClientIp(ip);
  if (isLoopbackIp(clean)) return null;
  const entry = autoBlockedLoginIps.get(clean);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    autoBlockedLoginIps.delete(clean);
    return null;
  }
  return {
    ip: clean,
    mode: 'auto',
    reason: entry.reason,
    blockedAt: entry.blockedAt,
    expiresAt: entry.expiresAt,
    attempts: entry.attempts || 0,
    usernames: Array.isArray(entry.usernames) ? entry.usernames : [],
  };
}

function getIpBlockEntry(ip, now = Date.now()) {
  return getManualIpBlockEntry(ip) || getAutoIpBlockEntry(ip, now);
}

function autoBlockLoginIp(ip, reason, durationMs = LOGIN_AUTO_BLOCK_MS, extra = {}, now = Date.now()) {
  const clean = normalizeClientIp(ip);
  if (!isValidBlockableIp(clean)) return null;
  if (!autoBlockedLoginIps.has(clean) && autoBlockedLoginIps.size >= 500) {
    for (const [k, v] of autoBlockedLoginIps) {
      if (now >= v.expiresAt) autoBlockedLoginIps.delete(k);
    }
    if (autoBlockedLoginIps.size >= 500) {
      autoBlockedLoginIps.delete(autoBlockedLoginIps.keys().next().value);
    }
  }
  const existing = autoBlockedLoginIps.get(clean);
  const mergedUsers = Array.from(new Set([
    ...(existing?.usernames || []),
    ...(Array.isArray(extra.usernames) ? extra.usernames : []),
  ].filter(Boolean))).slice(0, 12);
  const entry = {
    ip: clean,
    reason: sanitizeUpstreamText(String(reason || 'Tự động khóa tạm do dò mật khẩu bất thường')).slice(0, 180),
    blockedAt: existing?.blockedAt || new Date(now).toISOString(),
    expiresAt: Math.max(existing?.expiresAt || 0, now + Math.max(60000, Number(durationMs) || LOGIN_AUTO_BLOCK_MS)),
    attempts: Math.max(Number(existing?.attempts || 0), Number(extra.attempts || 0)),
    usernames: mergedUsers,
  };
  autoBlockedLoginIps.set(clean, entry);
  return entry;
}

function recordIpLoginFailure(ip, { username = '', isScript = false, isAdmin = false } = {}, now = Date.now()) {
  const cleanIp = normalizeClientIp(ip);
  const cleanUser = String(username || '').trim().toLowerCase().slice(0, 120);
  if (!loginIpFailTracker.has(cleanIp) && loginIpFailTracker.size >= 500) {
    for (const [k, arr] of loginIpFailTracker) {
      const fresh = Array.isArray(arr) ? arr.filter(x => now - x.ts <= LOGIN_SPRAY_WINDOW_MS) : [];
      if (fresh.length === 0) loginIpFailTracker.delete(k);
      else loginIpFailTracker.set(k, fresh);
    }
    if (loginIpFailTracker.size >= 500) {
      loginIpFailTracker.delete(loginIpFailTracker.keys().next().value);
    }
  }
  const prev = loginIpFailTracker.get(cleanIp) || [];
  const fresh = prev.filter(x => now - x.ts <= LOGIN_SPRAY_WINDOW_MS);
  fresh.push({ ts: now, username: cleanUser, isScript: Boolean(isScript), isAdmin: Boolean(isAdmin) });
  if (fresh.length > 50) fresh.splice(0, fresh.length - 50);
  loginIpFailTracker.set(cleanIp, fresh);

  const distinctUsernames = [];
  let scriptFails = 0;
  let adminFails = 0;
  for (const item of fresh) {
    if (item.username && item.username !== '(rỗng)' && !distinctUsernames.includes(item.username)) {
      distinctUsernames.push(item.username);
    }
    if (item.isScript) scriptFails += 1;
    if (item.isAdmin) adminFails += 1;
  }
  const cappedUsers = distinctUsernames.slice(0, 12);
  let autoBlocked = false;
  let blockReason = '';
  if (isValidBlockableIp(cleanIp)) {
    if (cappedUsers.length >= LOGIN_SPRAY_DISTINCT_THRESHOLD) {
      blockReason = `Tự động khóa 30 phút: dò sai ${cappedUsers.length} tài khoản khác nhau từ cùng 1 IP`;
      autoBlockLoginIp(cleanIp, blockReason, LOGIN_AUTO_BLOCK_MS, { usernames: cappedUsers, attempts: fresh.length }, now);
      autoBlocked = true;
    } else if (isScript && scriptFails >= LOGIN_SCRIPT_FAIL_THRESHOLD) {
      blockReason = `Tự động khóa 30 phút: Script/Tool tự động đăng nhập sai ${scriptFails} lần liên tiếp`;
      autoBlockLoginIp(cleanIp, blockReason, LOGIN_AUTO_BLOCK_MS, { usernames: cappedUsers, attempts: fresh.length }, now);
      autoBlocked = true;
    } else if (isAdmin && adminFails >= LOGIN_FAIL_THRESHOLD) {
      blockReason = `Tự động khóa 30 phút: dò sai mật khẩu Quản trị viên ${adminFails} lần liên tiếp`;
      autoBlockLoginIp(cleanIp, blockReason, LOGIN_AUTO_BLOCK_MS, { usernames: cappedUsers, attempts: fresh.length }, now);
      autoBlocked = true;
    }
  }
  return {
    distinctUsernames: cappedUsers,
    totalFails: fresh.length,
    scriptFails,
    adminFails,
    autoBlocked,
    blockReason,
  };
}

function getBlockedIpsSummary(now = Date.now()) {
  const result = [];
  const manualSet = new Set();
  const manualList = Array.isArray(db?.settings?.blockedIps) ? db.settings.blockedIps : [];
  for (const entry of manualList) {
    if (!entry || !entry.ip) continue;
    manualSet.add(entry.ip);
    result.push({
      ip: entry.ip,
      mode: 'manual',
      reason: entry.reason || 'Admin chặn thủ công',
      blockedAt: entry.blockedAt || null,
      blockedBy: entry.blockedBy || 'admin',
      expiresAt: null,
      remainingMinutes: null,
      usernames: [],
    });
  }
  for (const [ip, entry] of autoBlockedLoginIps) {
    if (now >= entry.expiresAt) {
      autoBlockedLoginIps.delete(ip);
      continue;
    }
    if (manualSet.has(ip)) continue;
    result.push({
      ip: entry.ip,
      mode: 'auto',
      reason: entry.reason,
      blockedAt: entry.blockedAt,
      blockedBy: 'system',
      expiresAt: new Date(entry.expiresAt).toISOString(),
      remainingMinutes: Math.max(1, Math.ceil((entry.expiresAt - now) / 60000)),
      usernames: Array.isArray(entry.usernames) ? entry.usernames : [],
    });
  }
  result.sort((a, b) => (Date.parse(b.blockedAt || 0) || 0) - (Date.parse(a.blockedAt || 0) || 0));
  return result;
}

function checkLoginRateLimit(ip) {
  return loginIpLimiter.hit(ip, 60000, 15);
}

// ============================================================================
// PERSISTENT ATOMIC DATABASE (data/db.json)
// ============================================================================
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DB_PATH = path.join(DATA_DIR, 'db.json');
let storageHealthy = true;
let storageFailureTransient = false;
let storageRecoverPromise = null;
let lastStorageRecoverAt = 0;
let postgres;
const storageError = () => Object.assign(new Error('Không lưu được dữ liệu. Tạm dừng thao tác để bảo vệ số dư.'), { status: 503 });

function tryRecoverTransientPostgres() {
  if (!postgres || storageHealthy || !storageFailureTransient) return null;
  const now = Date.now();
  if (storageRecoverPromise || now - lastStorageRecoverAt < 10000) return storageRecoverPromise;
  lastStorageRecoverAt = now;
  storageRecoverPromise = (async () => {
    try {
      const stillOwner = await postgres.ready();
      if (!stillOwner) {
        storageFailureTransient = false;
        return false;
      }
      await postgres.save(db);
      storageHealthy = true;
      storageFailureTransient = false;
      console.log('Đã tự khôi phục kết nối PostgreSQL thành công.');
      return true;
    } catch (err) {
      if (!postgres.isTransientError?.(err)) storageFailureTransient = false;
      return false;
    } finally {
      storageRecoverPromise = null;
    }
  })();
  return storageRecoverPromise;
}

function asyncRoute(handler) {
  return (req, res, next) => handler(req, res, next).catch(next);
}

if (!process.env.DATABASE_URL && !fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

const DEFAULT_DB = {
  settings: {
    brandName: 'ebongiu',
    maintenanceMode: false,
    clientUpdateVersion: 0,
    blockedIps: [],
    defaultMarkup: 5000,
    categoryMarkups: {
      fruit_coin: 5000,
      fruit_by_fruit: 0, // Phí cộng thêm tùy chọn mỗi đơn Trái cây lẻ (+VNĐ/đơn)
      buff_tim: 5000,
      buff_luot_xem: 5000,
      buff_fan: 5000,
      buff_buoc_chan: 5000,
      buff_sao: 5000,
      guestbook: 5000,
      farm_gift: 5000,
      mail_gift: 5000,
      weather_buff: 5000,
    },
    // Chế độ cộng giá từng danh mục: 'fixed' (+VNĐ) hoặc 'percent' (+%)
    categoryMarkupModes: {
      fruit_coin: 'fixed',
      fruit_by_fruit: 'fixed',
      buff_tim: 'fixed',
      buff_luot_xem: 'fixed',
      buff_fan: 'fixed',
      buff_buoc_chan: 'fixed',
      buff_sao: 'fixed',
      guestbook: 'fixed',
      farm_gift: 'fixed',
      mail_gift: 'fixed',
      weather_buff: 'fixed',
    },
    // Mức cộng theo % cho từng danh mục (0..500%)
    categoryMarkupPercents: {
      fruit_coin: 0,
      fruit_by_fruit: 0,
      buff_tim: 0,
      buff_luot_xem: 0,
      buff_fan: 0,
      buff_buoc_chan: 0,
      buff_sao: 0,
      guestbook: 0,
      farm_gift: 0,
      mail_gift: 0,
      weather_buff: 0,
    },
    // Tùy chỉnh giá bán CTV trực tiếp cho từng gói cố định: { "fruit_coin:80": 15000, "buff_tim:94": 10000 }
    packagePriceOverrides: {},
    // Tùy chỉnh đơn giá bán CTV cho từng loại trái cây (trống = tự động theo giá gốc HoanNguyen + defaultFruitUnitMarkup)
    fruitUnitPrices: {},
    // Tùy chỉnh đơn giá bán CTV cho từng hệ đột biến của trái: { "1:1": 3500 }
    fruitMutationPrices: {},
    // Mức cộng mặc định cho mỗi trái cây nếu chưa chỉnh riêng từng trái (VNĐ/trái)
    defaultFruitUnitMarkup: 40,
    hoanNguyen: {
      baseUrl: 'https://hoannguyenplaytogether.com',
      email: process.env.HOANNGUYEN_EMAIL || '',
      password: process.env.HOANNGUYEN_PASSWORD || '',
      token: '',
      user: null,
      lastLoginAt: null,
    },
  },
  users: [],
  sessions: {},
  localOrders: [],
  transactions: [],
  orderIntents: [],
  auditLog: [],
};

function createInitialDb() {
  const password = process.env.ADMIN_PASSWORD || '';
  if (password.length < 12 || password.length > 128) {
    throw new Error('Lần chạy đầu cần đặt ADMIN_PASSWORD từ 12 đến 128 ký tự trong biến môi trường.');
  }
  const initial = structuredClone(DEFAULT_DB);
  initial.users.push({
    id: `usr_admin_${crypto.randomUUID()}`,
    username: (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase(),
    email: (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
    password: hashPassword(password),
    name: 'Quản trị viên',
    phone: '',
    role: 'admin',
    balance: 0,
    isLocked: false,
    createdAt: new Date().toISOString(),
  });
  return initial;
}

function applyUpstreamEnvironment(data) {
  const source = data.settings.hoanNguyen;
  let changed = false;
  for (const [key, envKey] of [['email', 'HOANNGUYEN_EMAIL'], ['password', 'HOANNGUYEN_PASSWORD']]) {
    if (process.env[envKey] && source[key] !== process.env[envKey]) {
      source[key] = process.env[envKey];
      changed = true;
    }
  }
  if (changed) {
    source.token = '';
    source.user = null;
    source.lastLoginAt = null;
  }
  return changed;
}

async function saveDb(data) {
  if (!storageHealthy) throw storageError();
  try {
    if (postgres) return await postgres.save(data);
    const json = JSON.stringify(data);
    const tmpPath = `${DB_PATH}.tmp`;
    fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600, flush: true });
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(tmpPath, DB_PATH);
        break;
      } catch (renameErr) {
        if (attempt >= 3 || !['EPERM', 'EBUSY'].includes(renameErr?.code)) throw renameErr;
        await new Promise(resolve => setTimeout(resolve, attempt * 25));
      }
    }
  } catch (err) {
    console.error('saveDb failed; marking storage unhealthy:', err?.code || 'ERR', err?.message || String(err));
    storageHealthy = false;
    storageFailureTransient = Boolean(postgres && postgres.isTransientError?.(err));
    throw storageError();
  }
}

function normalizeDb(raw) {
  const merged = {
    ...DEFAULT_DB,
    ...raw,
    settings: {
      ...DEFAULT_DB.settings,
      ...(raw.settings || {}),
      categoryMarkups: {
        ...DEFAULT_DB.settings.categoryMarkups,
        ...(raw.settings?.categoryMarkups || {}),
      },
      categoryMarkupModes: {
        ...DEFAULT_DB.settings.categoryMarkupModes,
        ...(raw.settings?.categoryMarkupModes || {}),
      },
      categoryMarkupPercents: {
        ...DEFAULT_DB.settings.categoryMarkupPercents,
        ...(raw.settings?.categoryMarkupPercents || {}),
      },
      packagePriceOverrides: {
        ...DEFAULT_DB.settings.packagePriceOverrides,
        ...(raw.settings?.packagePriceOverrides || {}),
      },
      fruitUnitPrices: {
        ...DEFAULT_DB.settings.fruitUnitPrices,
        ...(raw.settings?.fruitUnitPrices || {}),
      },
      fruitMutationPrices: {
        ...DEFAULT_DB.settings.fruitMutationPrices,
        ...(raw.settings?.fruitMutationPrices || {}),
      },
      hoanNguyen: {
        ...DEFAULT_DB.settings.hoanNguyen,
        ...(raw.settings?.hoanNguyen || {}),
      },
      blockedIps: sanitizeBlockedIps(raw.settings?.blockedIps),
    },
  };
  if (!Array.isArray(merged.users) || !merged.users.some(user => user.role === 'admin')) {
    throw new Error('Database has no administrator');
  }
  // Preserve local accounts; never reset their passwords from deployment variables.
  let migrated = applyUpstreamEnvironment(merged);
  if (['znstudio', 'znplay', 'bonglee'].includes(String(merged.settings.brandName || '').trim().toLowerCase())) {
    merged.settings.brandName = DEFAULT_DB.settings.brandName;
    migrated = true;
  }
  for (const u of merged.users || []) {
    if (u.password && !String(u.password).startsWith('scrypt$')) {
      u.password = hashPassword(u.password);
      migrated = true;
    }
    if (u.archivedStats && typeof u.archivedStats === 'object') {
      u.archivedStats = sanitizeArchivedStats(u.archivedStats, true);
    }
    if (u.weeklyArchive && typeof u.weeklyArchive === 'object') {
      u.weeklyArchive = sanitizeWeeklyArchiveMap(u.weeklyArchive, true);
    }
  }
  if (merged.settings.archivedStats && typeof merged.settings.archivedStats === 'object') {
    merged.settings.archivedStats = sanitizeArchivedStats(merged.settings.archivedStats, false);
  }
  if (merged.settings.weeklyArchive && typeof merged.settings.weeklyArchive === 'object') {
    merged.settings.weeklyArchive = sanitizeWeeklyArchiveMap(merged.settings.weeklyArchive, false);
  }
  return { data: merged, migrated };
}

function readSeed(requireFile = false) {
  if (!fs.existsSync(DB_PATH)) {
    if (requireFile) throw new Error('Cần bản sao db.json hiện hành để nhập PostgreSQL. Xem README.');
    return { data: createInitialDb(), migrated: true };
  }
  try {
    return normalizeDb(JSON.parse(fs.readFileSync(DB_PATH, 'utf8')));
  } catch {
    throw new Error('Không thể đọc cơ sở dữ liệu hiện có. Dừng máy chủ để tránh ghi đè dữ liệu; hãy kiểm tra hoặc khôi phục bản sao lưu.');
  }
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DATA_RETENTION_DAYS = 15;
const DATA_RETENTION_MS = DATA_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const WALLET_TX_RETENTION_DAYS = 30;
const WALLET_TX_RETENTION_MS = WALLET_TX_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_WEEKLY_ARCHIVE_WEEKS = 12;
const RETENTION_CHECK_INTERVAL_MS = 2 * 60 * 60 * 1000;
const INTENT_RESPONSE_TTL_MS = 2 * 60 * 60 * 1000;
const SHORT_INTENT_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_AUDIT_LOG_ENTRIES = 300;
const MAX_RETAINED_SETTLED_ORDERS = 600;
const MAX_RETAINED_ORDER_TX = 1000;
const MAX_RETAINED_WALLET_TX = 600;
const MAX_RETAINED_SETTLED_INTENTS = 500;
const MAX_ACTIVE_SESSIONS = 200;
const MEMORY_PRESSURE_RSS_BYTES = 320 * 1024 * 1024;
const MAX_VISIBLE_ORDERS = 20;
const MAX_ORDER_PAGE_DEPTH = 2;
const PRUNABLE_TX_TYPES = new Set(['order_debit', 'order_hold', 'order_release', 'order_refund']);
const WALLET_TX_TYPES = new Set(['admin_topup', 'admin_deduct']);
const SAFE_WEEK_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
let lastRetentionPruneAt = 0;

function safeInt(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function createGlobalArchivedStats() {
  return {
    totalOrders: 0, totalRevenue: 0, totalCost: 0,
    ctvOrders: 0, ctvRevenue: 0, ctvCost: 0, ctvProfit: 0,
    totalTopup: 0, totalDeduct: 0,
  };
}

function createUserArchivedStats() {
  return {
    orderCount: 0, completedCount: 0, cancelledCount: 0,
    totalSell: 0, totalCost: 0, totalProfit: 0, prunedOrderSpent: 0,
    totalTopup: 0, totalDeduct: 0,
  };
}

function createGlobalWeekBucket(weekRange) {
  return {
    weekStart: weekRange.weekStart,
    weekEnd: weekRange.weekEnd,
    orderCount: 0,
    ctvOrderCount: 0,
    totalRevenue: 0,
    totalCost: 0,
    ctvRevenue: 0,
    ctvCost: 0,
    ctvProfit: 0,
    totalTopup: 0,
    totalDeduct: 0,
    transactionCount: 0,
  };
}

function createUserWeekBucket(weekRange) {
  return {
    weekStart: weekRange.weekStart,
    weekEnd: weekRange.weekEnd,
    orderCount: 0,
    completedCount: 0,
    cancelledCount: 0,
    sell: 0,
    cost: 0,
    profit: 0,
    spent: 0,
    topup: 0,
    deduct: 0,
    transactionCount: 0,
  };
}

function sanitizeArchivedStats(raw, isUser) {
  const base = isUser ? createUserArchivedStats() : createGlobalArchivedStats();
  if (!raw || typeof raw !== 'object') return base;
  for (const key of Object.keys(base)) {
    base[key] = safeInt(raw[key]);
  }
  return base;
}

function sanitizeWeeklyArchiveMap(rawMap, isUser) {
  const clean = {};
  if (!rawMap || typeof rawMap !== 'object') return clean;
  for (const [key, bucket] of Object.entries(rawMap)) {
    if (!SAFE_WEEK_KEY_RE.test(key) || !bucket || typeof bucket !== 'object') continue;
    const range = getVnMondayWeekRange(key);
    const normalized = isUser ? createUserWeekBucket(range) : createGlobalWeekBucket(range);
    for (const field of Object.keys(normalized)) {
      if (field === 'weekStart' || field === 'weekEnd') continue;
      normalized[field] = safeInt(bucket[field]);
    }
    clean[range.weekStart] = normalized;
  }
  return clean;
}

function ensureGlobalWeekBucket(weekRange) {
  if (!db.settings.weeklyArchive || typeof db.settings.weeklyArchive !== 'object') {
    db.settings.weeklyArchive = {};
  }
  return (db.settings.weeklyArchive[weekRange.weekStart] ??= createGlobalWeekBucket(weekRange));
}

function ensureUserWeekBucket(user, weekRange) {
  if (!user.weeklyArchive || typeof user.weeklyArchive !== 'object') {
    user.weeklyArchive = {};
  }
  return (user.weeklyArchive[weekRange.weekStart] ??= createUserWeekBucket(weekRange));
}

function trimWeeklyArchiveMap(map, nowMs = Date.now()) {
  if (!map || typeof map !== 'object') return false;
  const curRange = getVnMondayWeekRange(null, nowMs);
  const oldestAllowedStartMs = curRange.startMs - (MAX_WEEKLY_ARCHIVE_WEEKS - 1) * WEEK_MS;
  const oldestAllowedKey = getVnMondayWeekRange(null, oldestAllowedStartMs).weekStart;
  const keys = Object.keys(map).filter(k => SAFE_WEEK_KEY_RE.test(k)).sort((a, b) => b.localeCompare(a));
  const keepSet = new Set(keys.filter(k => k >= oldestAllowedKey).slice(0, MAX_WEEKLY_ARCHIVE_WEEKS));
  let removed = false;
  for (const k of Object.keys(map)) {
    if (!keepSet.has(k)) {
      delete map[k];
      removed = true;
    }
  }
  return removed;
}

function isFullyRefundedCancellation(order) {
  return order?.status === 'cancelled' && Number(order?.refundedAmount || 0) >= Number(order?.sellPrice || 0);
}

function netOrderAmounts(order) {
  const revenue = Number(order.sellPrice || 0) - Number(order.refundedAmount || 0);
  const cost = Number(order.costPrice || 0) - Number(order.sourceRefunded || 0);
  return { revenue, cost, profit: revenue - cost };
}

function getVnMondayWeekRange(weekStartStr = null, nowMs = Date.now()) {
  let startVnMs;
  if (typeof weekStartStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(weekStartStr.trim())) {
    const [y, m, d] = weekStartStr.trim().split('-').map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (Number.isFinite(parsed.getTime())) {
      const offsetToMon = (parsed.getUTCDay() + 6) % 7;
      startVnMs = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate() - offsetToMon);
    }
  }
  if (!Number.isFinite(startVnMs)) {
    const vnNow = new Date(nowMs + VN_OFFSET_MS);
    const offsetToMon = (vnNow.getUTCDay() + 6) % 7;
    startVnMs = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate() - offsetToMon);
  }
  const endVnMs = startVnMs + 6 * 86400 * 1000;
  const startUtcMs = startVnMs - VN_OFFSET_MS;
  const endExclusiveUtcMs = startUtcMs + WEEK_MS;
  return {
    weekStart: new Date(startVnMs).toISOString().slice(0, 10),
    weekEnd: new Date(endVnMs).toISOString().slice(0, 10),
    startMs: startUtcMs,
    endExclusiveMs: endExclusiveUtcMs,
    startIso: new Date(startUtcMs).toISOString(),
    endExclusiveIso: new Date(endExclusiveUtcMs).toISOString(),
  };
}

function getCurrentMondayStr(nowMs = Date.now()) {
  return getVnMondayWeekRange(null, nowMs).weekStart;
}

function isTimestampInWeek(isoOrMs, weekRange) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
  return Number.isFinite(ms) && ms >= weekRange.startMs && ms < weekRange.endExclusiveMs;
}

function listAvailableWeekStarts(nowMs = Date.now(), scopedUser = null) {
  const cur = getVnMondayWeekRange(null, nowMs);
  const prev = getVnMondayWeekRange(null, cur.startMs - 1000);
  const weeks = new Map();
  weeks.set(cur.weekStart, { weekStart: cur.weekStart, weekEnd: cur.weekEnd, current: true });
  weeks.set(prev.weekStart, { weekStart: prev.weekStart, weekEnd: prev.weekEnd, current: false });
  const addRange = (r) => {
    if (!r?.weekStart) return;
    if (!weeks.has(r.weekStart)) {
      weeks.set(r.weekStart, { weekStart: r.weekStart, weekEnd: r.weekEnd, current: r.weekStart === cur.weekStart });
    }
  };
  const addTs = (iso) => {
    const ms = Date.parse(iso || '');
    if (!Number.isFinite(ms)) return;
    addRange(getVnMondayWeekRange(null, ms));
  };
  const addArchiveKeys = (archiveMap) => {
    if (!archiveMap || typeof archiveMap !== 'object') return;
    for (const wk of Object.keys(archiveMap)) {
      if (SAFE_WEEK_KEY_RE.test(wk)) addRange(getVnMondayWeekRange(wk));
    }
  };
  if (scopedUser && scopedUser.role !== 'admin') {
    for (const o of db?.localOrders || []) {
      if (o?.placedBy?.id === scopedUser.id) addTs(o.createdAt);
    }
    for (const t of db?.transactions || []) {
      if (t?.userId === scopedUser.id) addTs(t.createdAt);
    }
    addArchiveKeys(scopedUser.weeklyArchive);
  } else {
    for (const o of db?.localOrders || []) addTs(o?.createdAt);
    for (const t of db?.transactions || []) addTs(t?.createdAt);
    addArchiveKeys(db?.settings?.weeklyArchive);
    for (const u of db?.users || []) {
      if (u?.role === 'ctv') addArchiveKeys(u.weeklyArchive);
    }
  }
  return Array.from(weeks.values())
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart))
    .slice(0, 26);
}

function getRetentionCutoffMs(nowMs = Date.now()) {
  return nowMs - DATA_RETENTION_MS;
}

function getWalletTxRetentionCutoffMs(nowMs = Date.now()) {
  return nowMs - WALLET_TX_RETENTION_MS;
}

function isSettledOrderEligibleForCompaction(order) {
  if (!['completed', 'cancelled'].includes(order?.status)) return false;
  if (order.weatherDeletePending || order.requiresReview || order.refundPending || order.cancelRequested) return false;
  if (order.status === 'cancelled' && Number(order.refundedAmount || 0) < Number(order.sellPrice || 0)) return false;
  return true;
}

function isSettledOrderSafeToPrune(order, cutoffMs) {
  const ts = Date.parse(order?.createdAt || '');
  if (!Number.isFinite(ts) || ts >= cutoffMs) return false;
  return isSettledOrderEligibleForCompaction(order);
}

// Keep Admin & CTV accounts, wallet balances, cumulative archived totals, 12-week weekly rollups, settings, and active orders permanently;
// auto-rollup & prune settled orders/order-tx/intents/audit logs > 15 days (or above safe hard caps to prevent DB/RAM bloat),
// and wallet top-up/deduct records > 30 days (or above safe hard cap).
function pruneExpiredData(nowMs = Date.now()) {
  if (!db) return { changed: false, removedOrders: 0, removedTransactions: 0, removedIntents: 0, removedAudit: 0, removedSessions: 0 };
  const cutoffMs = getRetentionCutoffMs(nowMs);
  const walletCutoffMs = getWalletTxRetentionCutoffMs(nowMs);
  const shortIntentCutoffMs = nowMs - SHORT_INTENT_RETENTION_MS;
  const intentResponseCutoffMs = nowMs - INTENT_RESPONSE_TTL_MS;
  lastRetentionPruneAt = nowMs;

  const userMap = new Map((db.users || []).map(u => [u.id, u]));
  const keptOrders = [];
  const protectedIds = new Set();
  let archivedUpdated = false;
  let keptSettledOrderCount = 0;

  for (const order of db.localOrders || []) {
    const eligible = isSettledOrderEligibleForCompaction(order);
    const exceedOrderCap = eligible && keptSettledOrderCount >= MAX_RETAINED_SETTLED_ORDERS;
    if (isSettledOrderSafeToPrune(order, cutoffMs) || exceedOrderCap) {
      const { revenue, cost, profit } = netOrderAmounts(order);
      const counted = !isFullyRefundedCancellation(order);
      if (counted || revenue !== 0 || cost !== 0) {
        const orderTs = Date.parse(order.createdAt);
        const orderWeek = Number.isFinite(orderTs) ? getVnMondayWeekRange(null, orderTs) : null;
        const gArch = (db.settings.archivedStats ??= createGlobalArchivedStats());
        if (counted) gArch.totalOrders += 1;
        gArch.totalRevenue += revenue;
        gArch.totalCost += cost;
        const gWeek = orderWeek ? ensureGlobalWeekBucket(orderWeek) : null;
        if (gWeek) {
          if (counted) gWeek.orderCount += 1;
          gWeek.totalRevenue += revenue;
          gWeek.totalCost += cost;
        }
        const ownerUser = userMap.get(order.placedBy?.id);
        const isCtvOrder = (ownerUser && ownerUser.role === 'ctv') || order.placedBy?.role === 'ctv';
        if (isCtvOrder) {
          if (counted) gArch.ctvOrders += 1;
          gArch.ctvRevenue += revenue;
          gArch.ctvCost += cost;
          gArch.ctvProfit += profit;
          if (gWeek) {
            if (counted) gWeek.ctvOrderCount += 1;
            gWeek.ctvRevenue += revenue;
            gWeek.ctvCost += cost;
            gWeek.ctvProfit += profit;
          }
        }
        if (ownerUser && ownerUser.role === 'ctv') {
          const uArch = (ownerUser.archivedStats ??= createUserArchivedStats());
          uArch.orderCount += 1;
          if (order.status === 'completed') uArch.completedCount += 1;
          else if (order.status === 'cancelled') uArch.cancelledCount += 1;
          uArch.totalSell += revenue;
          uArch.totalCost += cost;
          uArch.totalProfit += profit;
          if (orderWeek) {
            const uWeek = ensureUserWeekBucket(ownerUser, orderWeek);
            if (counted) uWeek.orderCount += 1;
            if (order.status === 'completed') uWeek.completedCount += 1;
            else if (order.status === 'cancelled') uWeek.cancelledCount += 1;
            uWeek.sell += revenue;
            uWeek.cost += cost;
            uWeek.profit += profit;
          }
        }
        archivedUpdated = true;
      }
      continue;
    }
    if (eligible) keptSettledOrderCount += 1;
    keptOrders.push(order);
    if (order?.id) protectedIds.add(order.id);
    if (order?.intentId) protectedIds.add(order.intentId);
  }
  const removedOrders = (db.localOrders?.length || 0) - keptOrders.length;

  const keptIntents = [];
  let strippedIntentResponses = 0;
  let keptSettledIntentCount = 0;
  for (const intent of db.orderIntents || []) {
    const ts = Date.parse(intent?.createdAt || '');
    const isUnprotectedSettled =
      !['processing', 'uncertain'].includes(intent.status) &&
      !intent.requiresReview &&
      !protectedIds.has(intent.id);
    const isShortLivedRejected =
      Number.isFinite(ts) &&
      ts < shortIntentCutoffMs &&
      ['rejected', 'confirmation_required'].includes(intent.status) &&
      isUnprotectedSettled;
    const oldSettled =
      Number.isFinite(ts) &&
      ts < cutoffMs &&
      isUnprotectedSettled;
    const exceedIntentCap = isUnprotectedSettled && keptSettledIntentCount >= MAX_RETAINED_SETTLED_INTENTS;
    if (isShortLivedRejected || oldSettled || exceedIntentCap) continue;
    if (isUnprotectedSettled) keptSettledIntentCount += 1;
    if (intent.response && Number.isFinite(ts) && ts < intentResponseCutoffMs && intent.status === 'completed') {
      delete intent.response;
      strippedIntentResponses += 1;
    }
    keptIntents.push(intent);
    if (intent?.id) protectedIds.add(intent.id);
  }
  const removedIntents = (db.orderIntents?.length || 0) - keptIntents.length;

  const keptTransactions = [];
  let keptOrderTxCount = 0;
  let keptWalletTxCount = 0;
  for (const tx of db.transactions || []) {
    const ts = Date.parse(tx?.createdAt || '');
    const isUnprotectedOrderTx =
      PRUNABLE_TX_TYPES.has(tx?.type) &&
      !protectedIds.has(tx.id) &&
      (!tx.intentId || !protectedIds.has(tx.intentId)) &&
      (!tx.orderId || !protectedIds.has(tx.orderId));
    const isOldOrderTx = Number.isFinite(ts) && ts < cutoffMs && isUnprotectedOrderTx;
    const exceedOrderTxCap = isUnprotectedOrderTx && keptOrderTxCount >= MAX_RETAINED_ORDER_TX;
    if (isOldOrderTx || exceedOrderTxCap) {
      const txWeek = Number.isFinite(ts) ? getVnMondayWeekRange(null, ts) : null;
      if (txWeek) {
        const gWeek = ensureGlobalWeekBucket(txWeek);
        gWeek.transactionCount += 1;
      }
      const txOwner = userMap.get(tx.userId);
      if (txOwner && txOwner.role === 'ctv') {
        const uArch = (txOwner.archivedStats ??= createUserArchivedStats());
        uArch.prunedOrderSpent = Number(uArch.prunedOrderSpent || 0) - Number(tx.amount || 0);
        if (txWeek) {
          const uWeek = ensureUserWeekBucket(txOwner, txWeek);
          uWeek.spent = Number(uWeek.spent || 0) - Number(tx.amount || 0);
          uWeek.transactionCount += 1;
        }
      }
      archivedUpdated = true;
      continue;
    }
    const isWalletTx = WALLET_TX_TYPES.has(tx?.type);
    const isOldWalletTx = Number.isFinite(ts) && ts < walletCutoffMs && isWalletTx;
    const exceedWalletTxCap = isWalletTx && keptWalletTxCount >= MAX_RETAINED_WALLET_TX;
    if (isOldWalletTx || exceedWalletTxCap) {
      const txWeek = Number.isFinite(ts) ? getVnMondayWeekRange(null, ts) : null;
      const amt = Number(tx.amount || 0);
      const topupAdd = tx.type === 'admin_topup' && amt > 0 ? amt : 0;
      const deductAdd = tx.type === 'admin_deduct' && amt < 0 ? Math.abs(amt) : 0;
      const gArch = (db.settings.archivedStats ??= createGlobalArchivedStats());
      gArch.totalTopup = Number(gArch.totalTopup || 0) + topupAdd;
      gArch.totalDeduct = Number(gArch.totalDeduct || 0) + deductAdd;
      if (txWeek) {
        const gWeek = ensureGlobalWeekBucket(txWeek);
        gWeek.totalTopup = Number(gWeek.totalTopup || 0) + topupAdd;
        gWeek.totalDeduct = Number(gWeek.totalDeduct || 0) + deductAdd;
        gWeek.transactionCount += 1;
      }
      const txOwner = userMap.get(tx.userId);
      if (txOwner && txOwner.role === 'ctv') {
        const uArch = (txOwner.archivedStats ??= createUserArchivedStats());
        uArch.totalTopup = Number(uArch.totalTopup || 0) + topupAdd;
        uArch.totalDeduct = Number(uArch.totalDeduct || 0) + deductAdd;
        if (txWeek) {
          const uWeek = ensureUserWeekBucket(txOwner, txWeek);
          uWeek.topup = Number(uWeek.topup || 0) + topupAdd;
          uWeek.deduct = Number(uWeek.deduct || 0) + deductAdd;
          uWeek.transactionCount += 1;
        }
      }
      archivedUpdated = true;
      continue;
    }
    if (PRUNABLE_TX_TYPES.has(tx?.type)) keptOrderTxCount += 1;
    else if (isWalletTx) keptWalletTxCount += 1;
    keptTransactions.push(tx);
  }
  const removedTransactions = (db.transactions?.length || 0) - keptTransactions.length;

  if (trimWeeklyArchiveMap(db.settings.weeklyArchive, nowMs)) archivedUpdated = true;
  for (const u of db.users || []) {
    if (u?.weeklyArchive && trimWeeklyArchiveMap(u.weeklyArchive, nowMs)) archivedUpdated = true;
  }

  let keptAudit = (db.auditLog || []).filter((e) => {
    const ts = Date.parse(e?.createdAt || '');
    return !Number.isFinite(ts) || ts >= cutoffMs;
  });
  if (keptAudit.length > MAX_AUDIT_LOG_ENTRIES) keptAudit = keptAudit.slice(0, MAX_AUDIT_LOG_ENTRIES);
  const removedAudit = (db.auditLog?.length || 0) - keptAudit.length;

  let removedSessions = 0;
  const liveSessions = [];
  for (const [tok, sess] of Object.entries(db.sessions || {})) {
    if (isSessionExpired(sess, nowMs)) {
      delete db.sessions[tok];
      removedSessions += 1;
    } else {
      liveSessions.push([tok, Number(sess.createdAt)]);
    }
  }
  if (liveSessions.length > MAX_ACTIVE_SESSIONS) {
    liveSessions.sort((a, b) => a[1] - b[1]);
    for (const [tok] of liveSessions.slice(0, liveSessions.length - MAX_ACTIVE_SESSIONS)) {
      delete db.sessions[tok];
      removedSessions += 1;
    }
  }

  const changed = removedOrders > 0 || removedTransactions > 0 || removedIntents > 0 || strippedIntentResponses > 0 || removedAudit > 0 || removedSessions > 0 || archivedUpdated;
  if (changed) {
    db.localOrders = keptOrders;
    db.orderIntents = keptIntents;
    db.transactions = keptTransactions;
    db.auditLog = keptAudit;
  }
  return { changed, removedOrders, removedTransactions, removedIntents, removedAudit, removedSessions };
}

const importOnly = process.argv?.includes('--import-json');
if (importOnly && !process.env.DATABASE_URL) throw new Error('Cần DATABASE_URL để nhập PostgreSQL.');
let db;
if (process.env.DATABASE_URL) {
  // Only require db.json when running explicit --import-json migration.
  // When attaching a fresh free PostgreSQL (Neon/Supabase) on Render, initialize cleanly using ADMIN_PASSWORD.
  const requireFile = importOnly;
  postgres = await openPostgres(process.env.DATABASE_URL, () => readSeed(requireFile).data, { importOnly });
  if (importOnly) {
    console.log('Đã nhập dữ liệu ebongiu vào PostgreSQL.');
    process.exit(0);
  }
  const loaded = normalizeDb(postgres.state);
  db = loaded.data;
  const pruned = pruneExpiredData();
  if (loaded.migrated || pruned.changed) await saveDb(db);
} else {
  const loaded = readSeed();
  db = loaded.data;
  const pruned = pruneExpiredData();
  if (loaded.migrated || pruned.changed) await saveDb(db);
}

const CTV_ACTIVITY_LIMIT = 20;
const SUSPICIOUS_MAX_ITEMS = 10;
const SUSPICIOUS_TTL_MS = 24 * 60 * 60 * 1000;
const SLIDING_WINDOW_MAX_ENTRIES = 200;
const SPAM_WINDOW_MS = 5 * 60 * 1000;
const SPAM_THRESHOLD = 10; // Strictly > 10 repetitions (triggers at 11+)
const ERROR_BURST_WINDOW_MS = 3 * 60 * 1000;
const ERROR_BURST_THRESHOLD = 5;
const LOGIN_FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_FAIL_THRESHOLD = 3;
const SUSPICIOUS_MERGE_WINDOW_MS = 2 * 60 * 1000;
const ABUSE_MERGE_WINDOW_MS = 10 * 60 * 1000;
const BOT_BURST_WINDOW_MS = 15 * 1000;
const BOT_INTERACTIVE_BURST_THRESHOLD = 12;
const BOT_TOTAL_API_BURST_THRESHOLD = 25;
const HEADERLESS_GET_WINDOW_MS = 2 * 60 * 1000;
const HEADERLESS_GET_THRESHOLD = 12;
const PERSONAL_LOOKUP_WINDOW_MS = 15 * 60 * 1000;
const PERSONAL_ORDER_WINDOW_MS = 30 * 60 * 1000;
const PERSONAL_LOOKUP_MASS_THRESHOLD = 15;
const PERSONAL_STALK_THRESHOLD = 8;
const PERSONAL_REFRESH_WINDOW_MS = 10 * 60 * 1000;
const PERSONAL_REFRESH_THRESHOLD = 18;
const SHARED_IP_WINDOW_MS = 30 * 60 * 1000;

const ramActorEvents = new Map(); // actorId -> up to 20 recent events today (RAM-only mirror + GET views)
const ctvViewDedupe = new Map(); // `${actorId}|${viewKey}|${kind}` -> lastTs
const ctvLastClient = new Map(); // ctvId -> { ip, clientKind, clientType, clientLabel, clientReason, seenAt }
const ipToCtvMap = new Map(); // ip -> Map<ctvId, { id, name, username, clientKind, clientType, clientLabel, seenAt }>
const ctvActionWindows = new Map(); // `${actorId}|${normAction}` -> timestamps[]
const ctvErrorWindows = new Map(); // actorId -> timestamps[]
const loginFailWindows = new Map(); // key -> timestamps[]
const ctvBurstWindows = new Map(); // actorId -> timestamps[] (15s interactive actions)
const ctvTotalApiWindows = new Map(); // actorId -> timestamps[] (15s all non-passive API calls)
const ctvHeaderlessWindows = new Map(); // actorId -> timestamps[] (2m headerless GET scraping)
const ctvLookupWindows = new Map(); // actorId -> Array<{ ts, targetKey, targetLabel }> (15m lookups)
const ctvRefreshWindows = new Map(); // actorId -> timestamps[] (10m deduped live refreshes)
const ctvRefreshLastHit = new Map(); // actorId -> lastTs (2s dedupe for paired UI refresh)
const ctvOrderWindows = new Map(); // actorId -> timestamps[] (30m successful orders)
let suspiciousLog = [];
let suspiciousAutoClearCount = 0;
let suspiciousLastClearedAt = null;

function getMonitorVnDayKey(ts = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n)) return '';
  return new Date(n + VN_OFFSET_MS).toISOString().slice(0, 10);
}
let monitorCurrentVnDay = getMonitorVnDayKey();

function clearAllMonitorRuntimeState(now = Date.now()) {
  ramActorEvents.clear();
  ctvViewDedupe.clear();
  ctvLastClient.clear();
  ipToCtvMap.clear();
  ctvActionWindows.clear();
  ctvErrorWindows.clear();
  loginFailWindows.clear();
  loginIpFailTracker.clear();
  for (const [ip, entry] of autoBlockedLoginIps) {
    if (now >= entry.expiresAt) autoBlockedLoginIps.delete(ip);
  }
  ctvBurstWindows.clear();
  ctvTotalApiWindows.clear();
  ctvHeaderlessWindows.clear();
  ctvLookupWindows.clear();
  ctvRefreshWindows.clear();
  ctvRefreshLastHit.clear();
  ctvOrderWindows.clear();
  if (suspiciousLog.length > 0) {
    suspiciousLog = [];
    suspiciousLastClearedAt = new Date(now).toISOString();
  }
}

function ensureMonitorDayFresh(now = Date.now()) {
  const today = getMonitorVnDayKey(now);
  if (today && today !== monitorCurrentVnDay) {
    monitorCurrentVnDay = today;
    clearAllMonitorRuntimeState(now);
    return true;
  }
  return false;
}

function pruneTimestampWindowMap(map, now, windowMs) {
  for (const [k, arr] of map) {
    const fresh = Array.isArray(arr) ? arr.filter(ts => now - ts <= windowMs) : [];
    if (fresh.length === 0) map.delete(k);
    else if (fresh.length !== arr.length) map.set(k, fresh);
  }
}

function pruneMonitorRuntimeMaps(now = Date.now()) {
  if (ensureMonitorDayFresh(now)) return;
  pruneExpiredSuspicious(now);
  pruneTimestampWindowMap(ctvActionWindows, now, SPAM_WINDOW_MS);
  pruneTimestampWindowMap(ctvErrorWindows, now, ERROR_BURST_WINDOW_MS);
  pruneTimestampWindowMap(loginFailWindows, now, LOGIN_FAIL_WINDOW_MS);
  pruneTimestampWindowMap(ctvBurstWindows, now, BOT_BURST_WINDOW_MS);
  pruneTimestampWindowMap(ctvTotalApiWindows, now, BOT_BURST_WINDOW_MS);
  pruneTimestampWindowMap(ctvHeaderlessWindows, now, HEADERLESS_GET_WINDOW_MS);
  pruneTimestampWindowMap(ctvRefreshWindows, now, PERSONAL_REFRESH_WINDOW_MS);
  pruneTimestampWindowMap(ctvOrderWindows, now, PERSONAL_ORDER_WINDOW_MS);
  for (const [uid, arr] of ctvLookupWindows) {
    const fresh = Array.isArray(arr) ? arr.filter(x => now - x.ts <= PERSONAL_LOOKUP_WINDOW_MS) : [];
    if (fresh.length === 0) ctvLookupWindows.delete(uid);
    else if (fresh.length !== arr.length) ctvLookupWindows.set(uid, fresh);
  }
  for (const [k, ts] of ctvRefreshLastHit) {
    if (now - ts > PERSONAL_REFRESH_WINDOW_MS) ctvRefreshLastHit.delete(k);
  }
  for (const [k, ts] of ctvViewDedupe) {
    if (now - ts > 60000) ctvViewDedupe.delete(k);
  }
  for (const [ip, m] of ipToCtvMap) {
    for (const [uid, info] of m) {
      if (now - info.seenAt > SHARED_IP_WINDOW_MS) m.delete(uid);
    }
    if (m.size === 0) ipToCtvMap.delete(ip);
  }
  for (const [uid, info] of ctvLastClient) {
    if (now - info.seenAt > SUSPICIOUS_TTL_MS) ctvLastClient.delete(uid);
  }
  for (const [ip, arr] of loginIpFailTracker) {
    const fresh = Array.isArray(arr) ? arr.filter(x => now - x.ts <= LOGIN_SPRAY_WINDOW_MS) : [];
    if (fresh.length === 0) loginIpFailTracker.delete(ip);
    else if (fresh.length !== arr.length) loginIpFailTracker.set(ip, fresh);
  }
  for (const [ip, entry] of autoBlockedLoginIps) {
    if (now >= entry.expiresAt) autoBlockedLoginIps.delete(ip);
  }
  for (const [ip, until] of ipTempBan) {
    if (now >= until) ipTempBan.delete(ip);
  }
  for (const [k, v] of actionLimits) {
    if (v.until <= now) actionLimits.delete(k);
  }
  for (const [k, v] of lookupPages) {
    if (v.until <= now) lookupPages.delete(k);
  }
  for (const [k, v] of chosenCustomers) {
    if (v.until <= now) chosenCustomers.delete(k);
  }
  for (const [k, v] of searchResults) {
    if (v.until <= now) searchResults.delete(k);
  }
  for (const [k, v] of wsProfileSearchCache) {
    if (!v || v.staleUntil <= now) wsProfileSearchCache.delete(k);
  }
  for (const [k, v] of wsProfileDetailCache) {
    if (!v || v.until <= now) wsProfileDetailCache.delete(k);
  }
  for (const [uid, b] of ctvWsQuotaUsage) {
    pruneCtvWsUsageBucket(b, now);
    if (b.search.length === 0 && b.detail.length === 0) ctvWsQuotaUsage.delete(uid);
  }
  for (const [k, ts] of manualOrderRefreshAt) {
    if (now - ts > ORDER_MANUAL_REFRESH_WINDOW_MS) manualOrderRefreshAt.delete(k);
  }
  for (const [k, v] of orderTrackCache) {
    if (!v || v.until <= now) orderTrackCache.delete(k);
  }
  for (const [k, v] of orderTrackLimits) {
    if (!v || now >= v.resetAt) orderTrackLimits.delete(k);
  }
  for (const [k, until] of assetProxyMissCache) {
    if (now >= until) assetProxyMissCache.delete(k);
  }
  for (const counter of [
    globalIpLimiter, authUserLimiter, unauthStaticIpLimiter, pingIpLimiter,
    abuseStrikeCounter, loginIpLimiter, loginAccountFailures, loginAuditThrottle,
    assetMissIpLimiter, refreshUserLimiter, manualOrderRefreshWindow, settlementUserLimiter,
  ]) {
    counter.prune(now);
  }
  // Evict stale idle order & catalog response caches so long-running uptime keeps RAM flat
  if (orderCache?.streams instanceof Map) {
    for (const [idx, stream] of orderCache.streams) {
      if (stream && !stream.pending && now - (stream.at || 0) > 10 * 60 * 1000) {
        orderCache.streams.delete(idx);
      }
    }
  }
  if (orderCache?.result && !orderCache.pending && now - (orderCache.fetchedAt || 0) > 10 * 60 * 1000) {
    orderCache.result = null;
  }
  if (catalogResponseCache.size > 0 && now - (catalogCache.timestamp || 0) > 15 * 60 * 1000) {
    catalogResponseCache.clear();
  }
  // RAM pressure circuit breaker (keeps Render Free 512MB container comfortably below OOM)
  const rssBytes = typeof process.memoryUsage === 'function' ? process.memoryUsage().rss : 0;
  if (rssBytes > MEMORY_PRESSURE_RSS_BYTES) {
    assetProxyCache.clear();
    assetProxyBytes = 0;
    assetProxyMissCache.clear();
    catalogResponseCache.clear();
    orderCache = {};
    orderTrackCache.clear();
    lookupPages.clear();
    searchResults.clear();
    wsProfileSearchCache.clear();
    wsProfileDetailCache.clear();
  }
}

function countFreshTimestamps(map, key, now, windowMs) {
  const arr = map.get(key);
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  const fresh = arr.filter(ts => now - ts <= windowMs);
  if (fresh.length === 0) map.delete(key);
  else if (fresh.length !== arr.length) map.set(key, fresh);
  return fresh.length;
}

function buildClientMeta(clientInfo) {
  if (!clientInfo) return {};
  return {
    ...(clientInfo.ip ? { ip: clientInfo.ip } : {}),
    ...(clientInfo.clientLabel ? { clientLabel: clientInfo.clientLabel } : {}),
    ...(clientInfo.clientKind ? { clientKind: clientInfo.clientKind } : {}),
    ...(clientInfo.clientType ? { clientType: clientInfo.clientType } : {}),
    ...(clientInfo.clientReason ? { clientReason: clientInfo.clientReason } : {}),
  };
}

function trackCtvBehaviorSignals(req, user, clientInfo) {
  if (!req || !user || user.role !== 'ctv' || !user.id || !clientInfo) return;
  if (req._ctvBehaviorTracked) return;
  req._ctvBehaviorTracked = true;

  const now = Date.now();
  const method = String(req.method || 'GET').toUpperCase();
  const rawPath = String(req.originalUrl || req.path || '').split('?')[0];
  const cleanPath = rawPath.startsWith('/api/') ? rawPath.slice(4) : (rawPath || '/');
  const actionStr = `${method} ${cleanPath}`;
  const clientMeta = buildClientMeta(clientInfo);

  // 1. Confirmed Tool / Bot / Automation Script on authenticated CTV activity
  if (clientInfo.clientKind === 'script') {
    const toolTypeKey = `${clientInfo.clientType || 'script'}:${clientInfo.clientLabel || 'script'}`;
    recordSuspiciousIncident({
      type: 'tool_bot',
      severity: 'high',
      actorId: user.id,
      actorName: user.name,
      actorUsername: user.username || '',
      action: actionStr,
      normAction: `tool_bot:${toolTypeKey}`,
      count: 1,
      reason: `Phát hiện dùng ${clientInfo.clientLabel}${clientInfo.clientReason ? ` — ${clientInfo.clientReason}` : ''}`,
      details: {
        ...clientMeta,
        toolCategory: clientInfo.clientType || 'script',
      },
    });
  }

  // Skip passive keep-alive/session polling from burst & scraping detectors
  const isPassivePoll = cleanPath === '/ping' || cleanPath === '/auth/me';
  if (isPassivePoll) return;

  // 2. Headerless GET API scraping loop (spoofed browser UA with zero browser headers repeated rapidly)
  if (method === 'GET' && clientInfo.clientKind === 'browser') {
    const hasOriginOrReferer = Boolean(req.headers?.origin || req.headers?.referer || String(req.headers?.['sec-fetch-site'] || '').toLowerCase() === 'same-origin');
    const hasAcceptLang = hasRealAcceptLanguage(req);
    const hasWebClient = ['web'].includes(String(req.headers?.['x-ebong-client'] || req.headers?.['x-zn-client'] || '').toLowerCase());
    if (!hasOriginOrReferer && !hasAcceptLang && !hasWebClient) {
      const headerlessCount = pushSlidingTimestamp(ctvHeaderlessWindows, user.id, now, HEADERLESS_GET_WINDOW_MS);
      if (headerlessCount >= HEADERLESS_GET_THRESHOLD) {
        const scrapeLabel = `Nghi Tool cào giả ${clientInfo.clientLabel}`;
        const scrapeReason = 'Gọi đọc API liên tục không có Origin, Referer, Accept-Language hay dấu hiệu giao diện web';
        const curLast = ctvLastClient.get(user.id);
        if (curLast) {
          ctvLastClient.set(user.id, { ...curLast, clientKind: 'script', clientType: 'spoofed', clientLabel: scrapeLabel, clientReason: scrapeReason });
        }
        recordSuspiciousIncident({
          type: 'tool_bot',
          severity: 'high',
          actorId: user.id,
          actorName: user.name,
          actorUsername: user.username || '',
          action: actionStr,
          normAction: 'tool_bot:headerless_get',
          count: headerlessCount,
          reason: `Gửi liên tục ${headerlessCount} yêu cầu đọc API trong 2 phút giả ${clientInfo.clientLabel} nhưng thiếu hoàn toàn header trình duyệt (Origin/Referer/Accept-Language) — nghi Tool/Script cào dữ liệu`,
          details: {
            ...clientMeta,
            clientKind: 'script',
            clientType: 'spoofed',
            clientLabel: scrapeLabel,
            clientReason: scrapeReason,
          },
        });
      }
    }
  }

  // 3. Live upstream refresh spam (GET ...?refresh=1), deduping paired UI clicks within 2s
  const isLiveRefresh = method === 'GET' && String(req.query?.refresh || '') === '1' &&
    (cleanPath === '/catalog' || cleanPath === '/orders');
  let countedNewRefresh = false;
  if (isLiveRefresh) {
    const lastHit = ctvRefreshLastHit.get(user.id) || 0;
    if (now - lastHit >= 2000) {
      if (!ctvRefreshLastHit.has(user.id) && ctvRefreshLastHit.size >= 300) {
        ctvRefreshLastHit.delete(ctvRefreshLastHit.keys().next().value);
      }
      ctvRefreshLastHit.set(user.id, now);
      countedNewRefresh = true;
      const refreshCount = pushSlidingTimestamp(ctvRefreshWindows, user.id, now, PERSONAL_REFRESH_WINDOW_MS);
      const recentOrders = countFreshTimestamps(ctvOrderWindows, user.id, now, PERSONAL_ORDER_WINDOW_MS);
      if ((refreshCount >= PERSONAL_REFRESH_THRESHOLD && recentOrders === 0) || refreshCount >= 25) {
        recordSuspiciousIncident({
          type: 'personal_abuse',
          severity: (refreshCount >= 25 || clientInfo.clientKind === 'script') ? 'high' : 'medium',
          actorId: user.id,
          actorName: user.name,
          actorUsername: user.username || '',
          action: actionStr,
          normAction: 'personal_refresh_spam',
          count: refreshCount,
          reason: `Spam làm mới bảng giá/dữ liệu trực tiếp ${refreshCount} lần trong 10 phút${recentOrders === 0 ? ' (0 đơn đặt mới trong 30 phút)' : ''} — nghi cào bảng giá hoặc theo dõi nguồn cho mục đích cá nhân`,
          details: {
            ...clientMeta,
            recentOrders,
          },
        });
      }
    }
  }

  // 4. Machine-speed burst detection (Bot / Auto-click / Scraper)
  if (cleanPath !== '/auth/logout' && cleanPath !== '/catalog/preview-fruit') {
    const totalBurst = pushSlidingTimestamp(ctvTotalApiWindows, user.id, now, BOT_BURST_WINDOW_MS);
    if (totalBurst >= BOT_TOTAL_API_BURST_THRESHOLD) {
      recordSuspiciousIncident({
        type: 'bot_burst',
        severity: 'high',
        actorId: user.id,
        actorName: user.name,
        actorUsername: user.username || '',
        action: actionStr,
        normAction: 'bot_burst:api_flood',
        count: totalBurst,
        reason: `Gửi dồn dập ${totalBurst} yêu cầu API chỉ trong 15 giây — tốc độ phi nhân loại, nghi dùng Bot / Tool cào dữ liệu tự động`,
        details: clientMeta,
      });
    }

    const isInteractiveWrite = (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && cleanPath !== '/auth/login';
    if (isInteractiveWrite || countedNewRefresh) {
      const interactiveBurst = pushSlidingTimestamp(ctvBurstWindows, user.id, now, BOT_BURST_WINDOW_MS);
      if (interactiveBurst >= BOT_INTERACTIVE_BURST_THRESHOLD) {
        recordSuspiciousIncident({
          type: 'bot_burst',
          severity: 'high',
          actorId: user.id,
          actorName: user.name,
          actorUsername: user.username || '',
          action: actionStr,
          normAction: 'bot_burst:interactive',
          count: interactiveBurst,
          reason: `Thao tác tương tác dồn dập ${interactiveBurst} lần chỉ trong 15 giây — tốc độ bất thường, nghi dùng Bot / Auto-click hoặc Script tự động`,
          details: clientMeta,
        });
      }
    }
  }
}

function trackCtvClientPresence(user, clientInfo, req = null) {
  if (!user || user.role !== 'ctv' || !user.id || !clientInfo) return;
  const now = Date.now();
  ensureMonitorDayFresh(now);
  const ip = clientInfo.ip || 'unknown';
  const entry = {
    id: user.id,
    name: user.name || user.username || 'CTV',
    username: user.username || '',
    ip,
    clientKind: clientInfo.clientKind || 'browser',
    clientType: clientInfo.clientType || 'browser',
    clientLabel: clientInfo.clientLabel || 'Trình duyệt',
    clientReason: clientInfo.clientReason || '',
    seenAt: now,
  };
  if (!ctvLastClient.has(user.id) && ctvLastClient.size >= 250) {
    ctvLastClient.delete(ctvLastClient.keys().next().value);
  }
  ctvLastClient.set(user.id, entry);

  if (req) {
    trackCtvBehaviorSignals(req, user, clientInfo);
  }

  if (isLoopbackIp(ip)) return;
  if (!ipToCtvMap.has(ip) && ipToCtvMap.size >= 500) {
    for (const [k, m] of ipToCtvMap) {
      for (const [uid, info] of m) if (now - info.seenAt > SHARED_IP_WINDOW_MS) m.delete(uid);
      if (m.size === 0) ipToCtvMap.delete(k);
    }
    if (ipToCtvMap.size >= 500) ipToCtvMap.delete(ipToCtvMap.keys().next().value);
  }
  const group = ipToCtvMap.get(ip) || new Map();
  for (const [uid, info] of group) {
    if (now - info.seenAt > SHARED_IP_WINDOW_MS) group.delete(uid);
  }
  group.set(user.id, entry);
  ipToCtvMap.set(ip, group);

  if (group.size >= 2) {
    const members = [...group.values()].sort((a, b) => b.seenAt - a.seenAt);
    const labelList = members.map(m => `${m.name}${m.username ? ` (@${m.username})` : ''}`).join(', ');
    recordSuspiciousIncident({
      type: 'shared_ip',
      severity: 'high',
      actorId: user.id,
      actorName: user.name,
      actorUsername: user.username || '',
      action: 'SHARED_IP',
      normAction: `shared_ip:${ip}`,
      count: group.size,
      reason: `${group.size} tài khoản CTV cùng dùng chung IP ${ip}: ${labelList}`,
      details: {
        ip,
        clientLabel: entry.clientLabel,
        clientKind: entry.clientKind,
        clientType: entry.clientType,
        sharedAccounts: members.map(m => ({ id: m.id, name: m.name, username: m.username, clientLabel: m.clientLabel, clientKind: m.clientKind, clientType: m.clientType })),
      },
    });
  }
}

function getActiveSharedIpGroups() {
  const now = Date.now();
  ensureMonitorDayFresh(now);
  const groups = [];
  for (const [ip, m] of ipToCtvMap) {
    for (const [uid, info] of m) {
      if (now - info.seenAt > SHARED_IP_WINDOW_MS) m.delete(uid);
    }
    if (m.size === 0) {
      ipToCtvMap.delete(ip);
      continue;
    }
    if (m.size >= 2) {
      const members = [...m.values()].sort((a, b) => b.seenAt - a.seenAt);
      groups.push({
        ip,
        count: members.length,
        accounts: members.map(x => ({
          id: x.id,
          name: x.name,
          username: x.username,
          clientLabel: x.clientLabel,
          clientKind: x.clientKind,
          clientType: x.clientType,
          seenAt: new Date(x.seenAt).toISOString(),
        })),
      });
    }
  }
  return groups.slice(0, 20);
}

function recordCtvViewActivity(req, user, viewKey, viewSummary, extra = {}) {
  if (!user || user.role !== 'ctv' || !viewKey) return;
  const now = Date.now();
  const clientInfo = req?.clientInfo || (req ? classifyClientInfo(req) : null);
  if (clientInfo) trackCtvClientPresence(user, clientInfo, req);
  const kind = extra.refresh ? 'refresh' : 'view';
  const windowMs = extra.refresh ? 10000 : 25000;
  const key = `${user.id}|${viewKey}|${kind}`;
  const prev = ctvViewDedupe.get(key) || 0;
  if (now - prev < windowMs) return;
  if (ctvViewDedupe.size >= 500) {
    for (const [k, ts] of ctvViewDedupe) if (now - ts > 60000) ctvViewDedupe.delete(k);
    if (ctvViewDedupe.size >= 500) ctvViewDedupe.delete(ctvViewDedupe.keys().next().value);
  }
  ctvViewDedupe.set(key, now);
  pushRamOnlyAuditRecord(user, `VIEW ${viewKey}`, {
    status: 200,
    category: viewKey,
    viewSummary,
    ...(clientInfo ? buildClientMeta(clientInfo) : {}),
    ...extra,
  });
}

function rememberRamActorEvent(actorId, record) {
  if (!actorId || actorId === 'anonymous') return;
  ensureMonitorDayFresh();
  if (!ramActorEvents.has(actorId) && ramActorEvents.size >= 250) {
    ramActorEvents.delete(ramActorEvents.keys().next().value);
  }
  const list = ramActorEvents.get(actorId) || [];
  list.unshift(record);
  if (list.length > CTV_ACTIVITY_LIMIT) list.length = CTV_ACTIVITY_LIMIT;
  ramActorEvents.set(actorId, list);
}

function pushRamOnlyAuditRecord(actor, action, details = {}) {
  const record = {
    id: crypto.randomUUID(),
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    action: String(action).slice(0, 160),
    details,
    createdAt: new Date().toISOString(),
  };
  rememberRamActorEvent(actor.id, record);
  return record;
}

function sanitizeAuditEvent(e) {
  if (!e || typeof e !== 'object') return e;
  const details = e.details && typeof e.details === 'object'
    ? Object.fromEntries(
        Object.entries(e.details)
          .filter(([k]) => k === 'passwordReset' || !/password|token|secret/i.test(k))
          .map(([k, v]) => [k, typeof v === 'string' ? sanitizeUpstreamText(v) : v])
      )
    : {};
  return {
    id: e.id,
    actorId: e.actorId,
    actorName: sanitizeUpstreamText(String(e.actorName || '')),
    actorRole: e.actorRole,
    action: sanitizeUpstreamText(String(e.action || '')),
    details,
    createdAt: e.createdAt,
  };
}

function pushAuditRecord(actor, action, details = {}) {
  const record = {
    id: crypto.randomUUID(),
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    action: String(action).slice(0, 160),
    details,
    createdAt: new Date().toISOString(),
  };
  db.auditLog.unshift(record);
  if (db.auditLog.length > MAX_AUDIT_LOG_ENTRIES) db.auditLog = db.auditLog.slice(0, MAX_AUDIT_LOG_ENTRIES);
  rememberRamActorEvent(actor.id, record);
  if (details?.userId && details.userId !== actor.id) {
    rememberRamActorEvent(details.userId, record);
  }
  return record;
}

function normalizeActionForSpam(action) {
  return String(action || '')
    .replace(/^((?:PUT|DELETE|GET)\s+\/orders\/)[^/\s]+\/\d+(\/toggle-active)?$/i, '$1:category/:id$2')
    .replace(/^((?:PUT|DELETE)\s+\/orders\/weather_buff\/)\d+(\/slots\/)\d+$/i, '$1:id$2:slot')
    .replace(/^((?:PUT|POST)\s+\/orders\/weather_buff\/)\d+(\/(?:weathers|share-link))$/i, '$1:id$2');
}

function pushSlidingTimestamp(map, key, now, windowMs, maxKeys = 500, maxEntries = SLIDING_WINDOW_MAX_ENTRIES) {
  if (!map.has(key) && map.size >= maxKeys) {
    for (const [k, arr] of map) {
      const fresh = arr.filter(ts => now - ts <= windowMs);
      if (fresh.length === 0) map.delete(k);
      else map.set(k, fresh);
    }
    if (map.size >= maxKeys) map.delete(map.keys().next().value);
  }
  const prev = map.get(key) || [];
  const next = prev.filter(ts => now - ts <= windowMs);
  next.push(now);
  if (next.length > maxEntries) next.splice(0, next.length - maxEntries);
  map.set(key, next);
  return next.length;
}

function pruneExpiredSuspicious(now = Date.now()) {
  if (ensureMonitorDayFresh(now)) return;
  if (suspiciousLog.length === 0) return;
  const before = suspiciousLog.length;
  const todayKey = getMonitorVnDayKey(now);
  suspiciousLog = suspiciousLog.filter(item => {
    const ts = Date.parse(item.updatedAt || item.createdAt || 0);
    return Number.isFinite(ts) && now - ts <= SUSPICIOUS_TTL_MS && getMonitorVnDayKey(ts) === todayKey;
  });
  if (before > 0 && suspiciousLog.length === 0) {
    suspiciousLastClearedAt = new Date(now).toISOString();
  }
}

function recordSuspiciousIncident({ type, severity = 'medium', actorId, actorName, actorUsername = '', action, normAction, count = 1, reason, details = {} }) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  pruneExpiredSuspicious(now);

  const mergeWindowMs = type === 'shared_ip'
    ? SHARED_IP_WINDOW_MS
    : (['tool_bot', 'bot_burst', 'personal_abuse', 'admin_login_attempt', 'login_ip_blocked'].includes(type) ? ABUSE_MERGE_WINDOW_MS : SUSPICIOUS_MERGE_WINDOW_MS);

  const isIpScopedLoginAlert = Boolean(
    details?.ip && details.ip !== 'unknown' && (
      type === 'admin_login_attempt' ||
      type === 'login_ip_blocked' ||
      (actorId === 'anonymous' && (type === 'failed_login_burst' || (type === 'rate_limit' && normAction === 'POST /auth/login')))
    )
  );
  const sanitizeDetailsMap = (obj) => Object.fromEntries(
    Object.entries(obj || {})
      .filter(([k]) => !/password|token|secret/i.test(k))
      .map(([k, v]) => [
        k,
        typeof v === 'string'
          ? sanitizeUpstreamText(v)
          : (Array.isArray(v) ? v.map(x => typeof x === 'string' ? sanitizeUpstreamText(x) : x) : v),
      ])
  );
  const mergeAttemptedUsernames = (prevDetails = {}, nextDetails = {}) => {
    const combined = [
      ...(Array.isArray(prevDetails.attemptedUsernames) ? prevDetails.attemptedUsernames : []),
      prevDetails.username,
      ...(Array.isArray(nextDetails.attemptedUsernames) ? nextDetails.attemptedUsernames : []),
      nextDetails.username,
    ]
      .map(x => String(x || '').trim())
      .filter(Boolean);
    return Array.from(new Set(combined)).slice(0, 12);
  };

  const existingIdx = suspiciousLog.findIndex(
    item =>
      (type === 'shared_ip'
        ? item.normAction === normAction
        : (isIpScopedLoginAlert
          ? item.normAction === normAction && item.details?.ip === details.ip
          : item.actorId === actorId && item.normAction === normAction)) &&
      item.type === type &&
      now - Date.parse(item.updatedAt || item.createdAt || 0) <= mergeWindowMs
  );
  if (existingIdx >= 0) {
    const existing = suspiciousLog[existingIdx];
    existing.count = type === 'shared_ip' ? Math.max(1, Number(count || 1)) : Math.max(existing.count + 1, count);
    if (severity === 'high') existing.severity = 'high';
    existing.updatedAt = nowIso;
    if (action) existing.action = sanitizeUpstreamText(String(action));
    existing.reason = reason ? sanitizeUpstreamText(String(reason)) : existing.reason;
    const cleanNextDetails = sanitizeDetailsMap(details);
    const mergedUsernames = mergeAttemptedUsernames(existing.details, cleanNextDetails);
    existing.details = {
      ...existing.details,
      ...cleanNextDetails,
      ...(mergedUsernames.length > 0 ? { attemptedUsernames: mergedUsernames } : {}),
    };
    if (existing.actorId === 'anonymous' && mergedUsernames.length > 1) {
      existing.actorUsername = `${mergedUsernames[0]} (+${mergedUsernames.length - 1})`;
    }
    if (existingIdx > 0) {
      suspiciousLog.splice(existingIdx, 1);
      suspiciousLog.unshift(existing);
    }
    return existing;
  }

  // Strictly capped at 10 items: when a new (11th) distinct incident arrives, auto-clear old items first.
  if (suspiciousLog.length >= SUSPICIOUS_MAX_ITEMS) {
    suspiciousLog = [];
    suspiciousAutoClearCount += 1;
    suspiciousLastClearedAt = nowIso;
  }

  const cleanDetails = sanitizeDetailsMap(details);
  const initialUsernames = mergeAttemptedUsernames({}, cleanDetails);
  if (initialUsernames.length > 0) cleanDetails.attemptedUsernames = initialUsernames;
  const resolvedActorUsername = (actorId === 'anonymous' || !actorId) && initialUsernames.length > 1
    ? `${initialUsernames[0]} (+${initialUsernames.length - 1})`
    : String(actorUsername || '');

  const item = {
    id: crypto.randomUUID(),
    type,
    severity,
    actorId: actorId || 'anonymous',
    actorName: sanitizeUpstreamText(String(actorName || 'Không xác định')),
    actorUsername: resolvedActorUsername,
    action: sanitizeUpstreamText(String(action || '')),
    normAction: String(normAction || action || ''),
    count: Math.max(1, Number(count || 1)),
    reason: sanitizeUpstreamText(String(reason || '')),
    details: cleanDetails,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  suspiciousLog.unshift(item);
  return item;
}

function evaluateSuspiciousActivity(actor, action, statusCode, details = {}) {
  if (!actor) return;
  const isFailedAdminLogin = action === 'POST /auth/login' && actor.role === 'admin' && statusCode >= 400;
  if (actor.role === 'admin' && !isFailedAdminLogin) return;
  const now = Date.now();
  const userObj = actor.id && actor.id !== 'anonymous' ? db.users.find(u => u.id === actor.id) : null;
  const actorUsername = userObj?.username || details?.username || '';
  const actorName = userObj?.name || actor.name || actorUsername || 'Chưa xác thực';
  const normAction = normalizeActionForSpam(action);

  const clientMeta = {
    ...(details.ip ? { ip: details.ip } : {}),
    ...(details.clientLabel ? { clientLabel: details.clientLabel } : {}),
    ...(details.clientKind ? { clientKind: details.clientKind } : {}),
    ...(details.clientType ? { clientType: details.clientType } : {}),
    ...(details.clientReason ? { clientReason: details.clientReason } : {}),
  };

  // 1. Login security monitoring: failed admin login attempts, IP auto/manual blocks, rate limit, or failed bursts
  if (action === 'POST /auth/login') {
    const attemptedUsernames = Array.from(new Set([
      ...(Array.isArray(details.attemptedUsernames) ? details.attemptedUsernames : []),
      actorUsername,
    ].map(x => String(x || '').trim()).filter(Boolean))).slice(0, 12);

    if (isFailedAdminLogin) {
      const adminFailKey = `admin_login:${details.ip || 'unknown'}`;
      const adminFailCount = pushSlidingTimestamp(loginFailWindows, adminFailKey, now, LOGIN_FAIL_WINDOW_MS);
      const reason = details.autoBlocked
        ? `Dò mật khẩu tài khoản Quản trị viên (${adminFailCount} lần) — đã tự động khóa IP 30 phút`
        : (statusCode === 429
          ? `Bị chặn khi tiếp tục dò mật khẩu tài khoản Quản trị viên (${adminFailCount} lần)`
          : `Phát hiện đăng nhập thất bại vào tài khoản Quản trị viên (${adminFailCount} lần trong 5 phút)`);
      recordSuspiciousIncident({
        type: 'admin_login_attempt',
        severity: 'high',
        actorId: actor.id,
        actorName: actorName || 'Quản trị viên',
        actorUsername,
        action,
        normAction,
        count: adminFailCount,
        reason,
        details: {
          username: actorUsername || undefined,
          ...(attemptedUsernames.length > 0 ? { attemptedUsernames } : {}),
          loginOutcome: details.loginOutcome || (statusCode === 429 ? 'rate_limited' : 'wrong_password'),
          ...(details.autoBlocked ? { autoBlocked: true, blockMode: 'auto' } : {}),
          status: statusCode,
          ...clientMeta,
        },
      });
      return;
    }

    if (details.autoBlocked || details.loginOutcome === 'ip_blocked') {
      const blockMode = details.blockMode || 'auto';
      const reason = details.blockReason || (blockMode === 'manual'
        ? 'IP đang bị Admin chặn nhưng vẫn tiếp tục gửi yêu cầu đăng nhập'
        : 'Đã tự động khóa tạm IP 30 phút do dò mật khẩu bất thường');
      recordSuspiciousIncident({
        type: 'login_ip_blocked',
        severity: 'high',
        actorId: actor.id,
        actorName,
        actorUsername,
        action,
        normAction,
        count: Math.max(1, attemptedUsernames.length),
        reason,
        details: {
          username: actorUsername || undefined,
          ...(attemptedUsernames.length > 0 ? { attemptedUsernames } : {}),
          loginOutcome: details.loginOutcome || 'ip_blocked',
          blockMode,
          status: statusCode,
          ...clientMeta,
        },
      });
      return;
    }

    if (statusCode === 429) {
      recordSuspiciousIncident({
        type: 'rate_limit',
        severity: 'high',
        actorId: actor.id,
        actorName,
        actorUsername,
        action,
        normAction,
        count: 1,
        reason: 'Đăng nhập sai hoặc gửi yêu cầu đăng nhập vượt giới hạn tốc độ (429)',
        details: {
          username: actorUsername || undefined,
          ...(attemptedUsernames.length > 0 ? { attemptedUsernames } : {}),
          loginOutcome: 'rate_limited',
          status: statusCode,
          ...clientMeta,
        },
      });
      return;
    }
    if (statusCode === 401 || statusCode === 403) {
      const loginKey = actor.id !== 'anonymous'
        ? actor.id
        : (details.ip && details.ip !== 'unknown' ? `login_ip:${details.ip}` : `login:${actorUsername || 'unknown'}`);
      const failCount = pushSlidingTimestamp(loginFailWindows, loginKey, now, LOGIN_FAIL_WINDOW_MS);
      if (failCount >= LOGIN_FAIL_THRESHOLD) {
        const reason = attemptedUsernames.length > 1
          ? `Đăng nhập thất bại ${failCount} lần với ${attemptedUsernames.length} tài khoản khác nhau trong 5 phút`
          : `Đăng nhập thất bại liên tiếp ${failCount} lần trong 5 phút`;
        recordSuspiciousIncident({
          type: 'failed_login_burst',
          severity: 'high',
          actorId: actor.id,
          actorName,
          actorUsername,
          action,
          normAction,
          count: failCount,
          reason,
          details: {
            username: actorUsername || undefined,
            ...(attemptedUsernames.length > 0 ? { attemptedUsernames } : {}),
            loginOutcome: details.loginOutcome || (statusCode === 403 ? 'locked' : 'wrong_password'),
            status: statusCode,
            ...clientMeta,
          },
        });
      }
      return;
    }
  }

  if (actor.role !== 'ctv') return;

  // 2. Unauthorized / forbidden action (403)
  if (statusCode === 403) {
    recordSuspiciousIncident({
      type: 'unauthorized_attempt',
      severity: 'high',
      actorId: actor.id,
      actorName,
      actorUsername,
      action,
      normAction,
      count: 1,
      reason: 'Thao tác vượt quyền hoặc truy cập mục bị hạn chế (403)',
      details: {
        category: details.category,
        remoteOrderId: details.remoteOrderId,
        errorCode: details.errorCode,
        status: statusCode,
        ...clientMeta,
      },
    });
    return;
  }

  // 3. Rate limit exceeded (429) — exclude upstream shared search/detail quota & tool reserve so innocent CTVs aren't falsely flagged
  const isLookupQuotaCode = details.errorCode === 'UPSTREAM_SEARCH_QUOTA' ||
    details.errorCode === 'UPSTREAM_DETAIL_QUOTA' ||
    details.errorCode === 'UPSTREAM_LOOKUP_QUOTA' ||
    details.errorCode === 'UPSTREAM_LOOKUP_RESERVED' ||
    details.errorCode === 'CTV_LOOKUP_QUOTA';
  if (statusCode === 429 && !isLookupQuotaCode) {
    recordSuspiciousIncident({
      type: 'rate_limit',
      severity: 'high',
      actorId: actor.id,
      actorName,
      actorUsername,
      action,
      normAction,
      count: 1,
      reason: 'Spam thao tác vượt giới hạn tốc độ hệ thống (429)',
      details: {
        category: details.category,
        roleId: details.roleId,
        nickname: details.nickname,
        status: statusCode,
        ...clientMeta,
      },
    });
    return;
  }

  // 3b. Record productive order placement so normal selling CTVs are not mistaken for personal-lookup abusers
  if (action === 'POST /orders/place' && statusCode < 400) {
    pushSlidingTimestamp(ctvOrderWindows, actor.id, now, PERSONAL_ORDER_WINDOW_MS);
  }

  // 3c. Personal abuse detection on player/ID lookup tools
  const isLookupAction = statusCode < 400 && (
    action === 'POST /tools/identity/lookup' ||
    action === 'POST /tools/identity/profile' ||
    action === 'POST /customer/search-ingame' ||
    action === 'POST /customer/resolve-role-id'
  );
  if (isLookupAction) {
    const rawRoleId = String(details.roleId || details.query || '').trim();
    const rawNick = String(details.nickname || '').trim();
    const rawSuid = String(details.suid || '').trim();
    const targetKey = rawRoleId ? `id:${rawRoleId.toLowerCase()}` : (rawSuid ? `suid:${rawSuid}` : (rawNick ? `nick:${rawNick.toLowerCase()}` : ''));
    const targetLabel = rawNick && rawRoleId
      ? `${rawNick} (ID ${rawRoleId})`
      : (rawNick || (rawRoleId ? `ID ${rawRoleId}` : (rawSuid ? `SUID ${rawSuid}` : '')));
    if (!ctvLookupWindows.has(actor.id) && ctvLookupWindows.size >= 300) {
      ctvLookupWindows.delete(ctvLookupWindows.keys().next().value);
    }
    const prevLookups = ctvLookupWindows.get(actor.id) || [];
    const freshLookups = prevLookups.filter(x => now - x.ts <= PERSONAL_LOOKUP_WINDOW_MS);
    freshLookups.push({ ts: now, targetKey, targetLabel });
    if (freshLookups.length > 100) freshLookups.splice(0, freshLookups.length - 100);
    ctvLookupWindows.set(actor.id, freshLookups);

    const recentOrders = countFreshTimestamps(ctvOrderWindows, actor.id, now, PERSONAL_ORDER_WINDOW_MS);
    const sameTargetCount = targetKey ? freshLookups.filter(x => x.targetKey === targetKey).length : 0;
    const totalLookups = freshLookups.length;
    const distinctTargets = new Set(freshLookups.map(x => x.targetKey).filter(Boolean)).size;

    if (targetKey && ((sameTargetCount >= PERSONAL_STALK_THRESHOLD && recentOrders === 0) || sameTargetCount >= 12)) {
      recordSuspiciousIncident({
        type: 'personal_abuse',
        severity: (sameTargetCount >= 12 || details.clientKind === 'script') ? 'high' : 'medium',
        actorId: actor.id,
        actorName,
        actorUsername,
        action,
        normAction: `personal_stalk:${targetKey}`,
        count: sameTargetCount,
        reason: `Tra cứu/soi lặp lại cùng 1 nhân vật "${targetLabel}" ${sameTargetCount} lần trong 15 phút${recentOrders === 0 ? ' (0 đơn đặt mới)' : ''} — nghi dùng công cụ cho mục đích cá nhân`,
        details: {
          roleId: details.roleId || details.query,
          nickname: details.nickname,
          recentOrders,
          ...clientMeta,
        },
      });
    } else if (totalLookups >= PERSONAL_LOOKUP_MASS_THRESHOLD && recentOrders === 0) {
      recordSuspiciousIncident({
        type: 'personal_abuse',
        severity: (totalLookups >= 20 || details.clientKind === 'script') ? 'high' : 'medium',
        actorId: actor.id,
        actorName,
        actorUsername,
        action,
        normAction: 'personal_lookup_mass',
        count: totalLookups,
        reason: `Lạm dụng tra cứu ID/nhân vật ${totalLookups} lần${distinctTargets > 1 ? ` (${distinctTargets} mục tiêu)` : ''} trong 15 phút nhưng không phát sinh đơn hàng nào (0 đơn/30 phút) — nghi dùng cho mục đích cá nhân hoặc cào dữ liệu`,
        details: {
          roleId: details.roleId || details.query,
          nickname: details.nickname,
          recentOrders,
          ...clientMeta,
        },
      });
    }
  }

  // 4. Same action repeated > 10 times within 5 minutes (11+ calls)
  const repeatKey = `${actor.id}|${normAction}`;
  const repeatCount = pushSlidingTimestamp(ctvActionWindows, repeatKey, now, SPAM_WINDOW_MS);
  if (repeatCount > SPAM_THRESHOLD) {
    const isHighRisk = /^(POST \/orders\/place|PUT \/orders\/|DELETE \/)/.test(normAction) || details.clientKind === 'script';
    const recentOrders = countFreshTimestamps(ctvOrderWindows, actor.id, now, PERSONAL_ORDER_WINDOW_MS);
    const isPersonalLook = /^(POST \/tools\/identity|POST \/customer\/|POST \/catalog\/preview-fruit)/.test(normAction);
    const spamReason = details.clientKind === 'script'
      ? `Dùng ${details.clientLabel || 'Script/Tool'} spam lặp lại thao tác ${repeatCount} lần trong 5 phút`
      : (isPersonalLook && recentOrders === 0
        ? `Spam lặp lại thao tác ${repeatCount} lần trong 5 phút (0 đơn đặt mới — nghi lạm dụng cho mục đích cá nhân)`
        : `Lặp lại thao tác ${repeatCount} lần trong 5 phút (vượt ngưỡng >10 lần)`);
    recordSuspiciousIncident({
      type: 'action_spam',
      severity: isHighRisk ? 'high' : 'medium',
      actorId: actor.id,
      actorName,
      actorUsername,
      action,
      normAction,
      count: repeatCount,
      reason: spamReason,
      details: {
        roleId: details.roleId || details.query,
        nickname: details.nickname,
        category: details.category,
        remoteOrderId: details.remoteOrderId,
        ...clientMeta,
      },
    });
  }

  // 5. Repeated rejected/invalid requests (400 / 409 >= 5 times in 3 minutes)
  if (statusCode === 400 || statusCode === 409) {
    const errCount = pushSlidingTimestamp(ctvErrorWindows, actor.id, now, ERROR_BURST_WINDOW_MS);
    if (errCount >= ERROR_BURST_THRESHOLD) {
      recordSuspiciousIncident({
        type: 'repeated_errors',
        severity: 'medium',
        actorId: actor.id,
        actorName,
        actorUsername,
        action,
        normAction: 'error_burst',
        count: errCount,
        reason: `Gửi ${errCount} yêu cầu bị từ chối/lỗi liên tiếp trong 3 phút`,
        details: {
          category: details.category,
          errorCode: details.errorCode,
          status: statusCode,
          ...clientMeta,
        },
      });
    }
  }
}

function getMergedCtvEvents(ctvId, limit = CTV_ACTIVITY_LIMIT) {
  const now = Date.now();
  ensureMonitorDayFresh(now);
  const todayKey = getMonitorVnDayKey(now);
  const cap = Math.min(CTV_ACTIVITY_LIMIT, Math.max(1, Number(limit) || CTV_ACTIVITY_LIMIT));
  const seen = new Set();
  const merged = [];
  const isToday = (e) => {
    const ts = Date.parse(e?.createdAt || 0);
    return Number.isFinite(ts) && getMonitorVnDayKey(ts) === todayKey;
  };
  const ramList = ramActorEvents.get(ctvId) || [];
  for (const e of ramList) {
    if (!e || seen.has(e.id) || !isToday(e)) continue;
    seen.add(e.id);
    merged.push(e);
  }
  for (const e of db.auditLog) {
    if (!e || seen.has(e.id) || !isToday(e)) continue;
    if (e.actorId === ctvId || e.details?.userId === ctvId) {
      seen.add(e.id);
      merged.push(e);
    }
  }
  merged.sort((a, b) => (Date.parse(b.createdAt || 0) || 0) - (Date.parse(a.createdAt || 0) || 0));
  return merged.slice(0, cap);
}

function getPublicSuspiciousState() {
  pruneExpiredSuspicious();
  return {
    items: suspiciousLog.slice(0, SUSPICIOUS_MAX_ITEMS),
    meta: {
      maxItems: SUSPICIOUS_MAX_ITEMS,
      activityLimit: CTV_ACTIVITY_LIMIT,
      spamThreshold: SPAM_THRESHOLD,
      resetDailyTz: 'UTC+7',
      autoClearCount: suspiciousAutoClearCount,
      lastClearedAt: suspiciousLastClearedAt,
    },
  };
}

function computeCtvWalletReconciliation(ctv, ctvTransactions) {
  const uArch = ctv?.archivedStats || {};
  let totalTopup = Number(uArch.totalTopup || 0);
  let deducted = Number(uArch.totalDeduct || 0);
  let totalSpent = Number(uArch.prunedOrderSpent || 0);
  let held = 0;
  for (const t of ctvTransactions || []) {
    const amt = Number(t.amount || 0);
    if (t.type === 'admin_topup' && amt > 0) totalTopup += amt;
    else if (t.type === 'admin_deduct' && amt < 0) deducted += Math.abs(amt);
    else if (t.type === 'order_debit') totalSpent += -amt;
    else if (t.type === 'order_refund') totalSpent -= amt;
    else if (t.type === 'order_hold') held += -amt;
    else if (t.type === 'order_release') held -= amt;
  }
  const balance = Number(ctv?.balance || 0);
  const unaccountedBalance = balance - (totalTopup - totalSpent - held - deducted);
  return {
    totalTopup,
    totalSpent: Math.max(0, totalSpent),
    held: Math.max(0, held),
    deducted,
    unaccountedBalance,
  };
}

function validMoney(value, allowZero = true) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1) && value <= 1e12;
}

function publicError(req, error, fallback) {
  return req.user?.role === 'ctv' && error.upstream ? `${fallback} Liên hệ admin nếu lỗi tiếp diễn.` : error.message || fallback;
}

function enabled(value) { return value === true || value === 1 || value === '1' || value === 'true'; }

function financialGuard(req, res, next) {
  if (!storageHealthy) return res.status(503).json({ success: false, message: 'Lưu trữ đang lỗi. Tạm khóa thao tác tài chính; liên hệ admin.' });
  if (!req.user || req.user.isLocked || !db.users.some(u => u.id === req.user.id && !u.isLocked)) {
    return res.status(403).json({ success: false, message: 'Tài khoản không còn được phép thao tác.' });
  }
  next();
}

function validFruitInput(qty, mutations) {
  return Number.isSafeInteger(qty) && qty >= 1 && qty <= 1500 && Array.isArray(mutations) &&
    mutations.length <= 19 && new Set(mutations).size === mutations.length &&
    mutations.every(key => Number.isInteger(key) && Object.hasOwn(FRUIT_MUTATIONS, key));
}

const searchResults = new Map();
const lookupPages = new Map();
function lookupPage(req, field, rows) {
  const result = listPage(req, { [field]: rows });
  if (!result.pageInfo?.[field]?.more) return result;
  const key = crypto.randomUUID();
  for (const [id, entry] of lookupPages) {
    if (entry.until < Date.now() || (entry.userId === req.user.id && entry.field === field)) lookupPages.delete(id);
  }
  if (lookupPages.size >= 256) lookupPages.delete(lookupPages.keys().next().value);
  lookupPages.set(key, { userId: req.user.id, field, rows, until: Date.now() + 600000 });
  return { ...result, nextPath: '/api/customer/search-page/' + key + '?paged=1' };
}
const chosenCustomers = new Map();
const actionLimits = new Map();
function limitInteractive(req, res, next) {
  const key = req.user.id;
  const now = Date.now();
  if (actionLimits.size > 1000) {
    for (const [k, v] of actionLimits) if (v.until <= now) actionLimits.delete(k);
    if (actionLimits.size > 1000) actionLimits.delete(actionLimits.keys().next().value);
  }
  const entry = actionLimits.get(key);
  if (entry && entry.until > now && entry.count >= 30) return res.status(429).json({ success: false, message: 'Bạn thao tác quá nhanh. Vui lòng đợi một phút.' });
  if (!entry || entry.until <= now) actionLimits.set(key, { until: now + 60000, count: 1 });
  else entry.count += 1;
  next();
}

function rememberCustomer(userId, customer) {
  const key = `${userId}:${customer.customerId}`;
  chosenCustomers.set(key, { customer, until: Date.now() + 30 * 60000 });
  if (chosenCustomers.size > 1000) {
    for (const [id, entry] of chosenCustomers) if (entry.until < Date.now()) chosenCustomers.delete(id);
    if (chosenCustomers.size > 1000) chosenCustomers.delete(chosenCustomers.keys().next().value);
  }
  return customer;
}

function normalizeWeatherSlots(slots, customerCount = 1) {
  const count = Math.max(1, Math.min(4, Number(customerCount) || 1));
  const list = Array.isArray(slots) ? slots : [];
  const byIdx = new Map();
  for (const s of list) {
    const idx = Number(s?.slot_index);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= count) continue;
    byIdx.set(idx, {
      slot_index: idx,
      customer_id: s.customer_id ? Number(s.customer_id) : null,
      customer: s.customer
        ? {
          id: Number(s.customer.id || s.customer_id || 0),
          nickname: String(s.customer.nickname || ''),
          suid: String(s.customer.suid || ''),
        }
        : null,
    });
  }
  const result = [];
  for (let i = 0; i < count; i++) {
    result.push(byIdx.get(i) || { slot_index: i, customer_id: null, customer: null });
  }
  return result;
}

function normalizeWeatherLines(weathers) {
  if (!Array.isArray(weathers)) return [];
  return [...weathers]
    .sort((a, b) => Number(a?.position || 0) - Number(b?.position || 0))
    .map((w, idx) => ({
      id: w?.id ? Number(w.id) : null,
      weather_type_id: Number(w?.weather_type_id || w?.weather_type?.id || 0),
      position: Number(w?.position ?? idx),
      quantity: Math.max(0, Number(w?.quantity || 0)),
      completed_cnt: Math.max(0, Number(w?.completed_cnt || 0)),
      name: String(w?.weather_type?.name || w?.name || `Thời tiết #${w?.weather_type_id || idx + 1}`),
      icon: w?.weather_type?.icon_path_and_name
        ? `/assets/playtogether/images/${String(w.weather_type.icon_path_and_name).replace(/^\/+/, '').replace(/\.png$/i, '')}.png`
        : w?.icon || null,
    }));
}

function buildSafeWeatherTrackUrl(url, publicToken) {
  const cleanUrl = typeof url === 'string' && /^https:\/\/[A-Za-z0-9.-]+\/track\/weather\/[A-Za-z0-9_-]+$/.test(url.trim()) && !/hoannguyen/i.test(url)
    ? url.trim()
    : null;
  if (cleanUrl) return cleanUrl;
  const tok = typeof publicToken === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(publicToken.trim()) ? publicToken.trim() : null;
  return tok ? `https://thoitietplay.us/track/weather/${tok}` : null;
}

function normalizeWeatherMeta(rem, prev = null) {
  const customerCount = Math.max(1, Math.min(4, Number(rem?.customer_count ?? prev?.customerCount ?? 1)));
  const packageQuantity = Math.max(0, Number(rem?.package_quantity ?? prev?.packageQuantity ?? 0));
  const pricePackageId = Number(rem?.price_package_id ?? prev?.pricePackageId ?? 0) || null;
  const slots = rem?.slots !== undefined ? normalizeWeatherSlots(rem.slots, customerCount) : (prev?.slots || normalizeWeatherSlots([], customerCount));
  const weathers = rem?.weathers !== undefined ? normalizeWeatherLines(rem.weathers) : (prev?.weathers || []);
  const publicToken = (typeof rem?.public_token === 'string' && rem.public_token.trim())
    ? rem.public_token.trim()
    : (prev?.publicToken || null);
  const trackUrl = buildSafeWeatherTrackUrl(rem?.track_url || rem?.url || prev?.trackUrl, publicToken);
  const casting = rem?.casting
    ? {
      weather_id: Number(rem.casting.weather_id || 0) || null,
      name: String(rem.casting.name || ''),
      started_at: rem.casting.started_at || null,
      duration_seconds: Number(rem.casting.duration_seconds || 300),
    }
    : null;
  return {
    pricePackageId,
    packageQuantity,
    customerCount,
    remoteRef: rem?.remote_ref || prev?.remoteRef || null,
    publicToken,
    trackUrl,
    slots,
    weathers,
    casting,
  };
}

function formatWeatherOrderSummary(weatherMeta, fallbackSummary = '') {
  const pkgQty = Number(weatherMeta?.packageQuantity || 0);
  const lines = Array.isArray(weatherMeta?.weathers) ? weatherMeta.weathers : [];
  if (lines.length === 0) {
    return pkgQty > 0 ? `Gói ${pkgQty.toLocaleString('vi-VN')} lần (Chưa chọn thời tiết)` : (fallbackSummary || 'Buff Thời Tiết');
  }
  const parts = lines.slice(0, 3).map(w => `${w.name} ×${Number(w.quantity || 0)}`);
  if (lines.length > 3) parts.push(`+${lines.length - 3} loại`);
  return `${parts.join(', ')}${pkgQty > 0 ? ` (${pkgQty.toLocaleString('vi-VN')} lần)` : ''}`;
}

function publicOrder(order, isAdmin) {
  const custUrl = order?.status !== 'cancelled' ? resolveCustomerTrackUrl(order) : null;
  const trackFields = custUrl ? { customerTrackUrl: custUrl } : {};
  if (isAdmin) return { ...order, ...trackFields };
  const safe = {};
  for (const key of ['id', 'remoteOrderId', 'category', 'categoryName', 'summary', 'customer', 'sellPrice', 'status',
    'isActive', 'totalCnt', 'sendingCnt', 'completedCnt', 'failedCnt', 'createdAt', 'cancelRequested', 'refundedAmount', 'refundPending', 'requiresReview']) safe[key] = order[key];
  if (order.category === 'weather_buff' && order.weather) {
    safe.weather = order.weather;
  }
  return { ...safe, ...trackFields, note: order.requiresReview ? 'Đang được admin đối soát.' : null };
}

function releaseIntent(intent, reason) {
  if (intent.heldAmount > 0 && !intent.releasedAt) {
    const owner = db.users.find(u => u.id === intent.userId);
    if (!owner || !validMoney(owner.balance) || !validMoney(owner.balance + intent.heldAmount)) throw new Error('Không thể đối soát do tài khoản hoặc số dư không hợp lệ.');
    owner.balance += intent.heldAmount;
    intent.releasedAt = new Date().toISOString();
    db.transactions.unshift({
      id: crypto.randomUUID(), userId: owner.id, userName: owner.name,
      type: 'order_release', amount: intent.heldAmount, balanceAfter: owner.balance,
      note: reason, createdAt: intent.releasedAt
    });
  }
}

const interrupted = db.orderIntents.filter(intent => intent.status === 'processing');
for (const intent of interrupted) {
  intent.status = 'uncertain';
  intent.message = 'Máy chủ khởi động lại khi đang gửi đơn. Cần admin đối soát nguồn trước khi xử lý tiếp.';
}
if (interrupted.length) await saveDb(db);

// ============================================================================
// MUTATIONS TABLE & CATEGORY METADATA
// ============================================================================
const FRUIT_MUTATIONS = {
  1: { key: 1, name: 'Ánh vàng', abbr: 'Av', color: '#fac42d' },
  2: { key: 2, name: 'Cầu vồng', abbr: 'Cv', color: '#ff7b68' },
  3: { key: 3, name: 'Ẩm ướt', abbr: 'Au', color: '#61b8ff' },
  4: { key: 4, name: 'Nhiễm điện', abbr: 'Nd', color: '#ded725' },
  5: { key: 5, name: 'Gió', abbr: 'Gi', color: '#56cdf5' },
  6: { key: 6, name: 'Khí lạnh', abbr: 'Kl', color: '#9fd3ff' },
  7: { key: 7, name: 'Cát', abbr: 'Ca', color: '#f0c345' },
  8: { key: 8, name: 'Ánh trăng', abbr: 'At', color: '#be95ff' },
  9: { key: 9, name: 'Băng', abbr: 'Ba', color: '#49e1d1' },
  10: { key: 10, name: 'Cực quang', abbr: 'Cq', color: '#f598f8' },
  11: { key: 11, name: 'Sương', abbr: 'Ss', color: '#a5e049' },
  12: { key: 12, name: 'Khô', abbr: 'Kh', color: '#f3af67' },
  13: { key: 13, name: 'Nguyền rủa', abbr: 'Nr', color: '#cc82be' },
  14: { key: 14, name: 'Đèn trời', abbr: 'Dt', color: '#e87718' },
  15: { key: 15, name: 'Ảo ảnh', abbr: 'Aa', color: '#e597ec' },
  16: { key: 16, name: 'Pháo hoa', abbr: 'Ph', color: '#fd7adf' },
  17: { key: 17, name: 'Bướm', abbr: 'Bu', color: '#7665d3' },
  18: { key: 18, name: 'Giai điệu', abbr: 'Gđ', color: '#49e1d1' },
  19: { key: 19, name: 'Tê điện', abbr: 'Tđ', color: '#00ff00' },
};

const CATEGORY_METADATA = {
  farm_gift: {
    key: 'farm_gift',
    name: 'Đơn quà nông trại',
    menuLabel: 'Quà nông trại',
    unit: 'quà',
    apiOrderPath: '/api/farm-gift-orders',
    settingKey: 'is_send_farmgiftorder',
    rateKey: 'farm_gift_order',
  },
  mail_gift: {
    key: 'mail_gift',
    name: 'Đơn quà thư',
    menuLabel: 'Quà thư',
    unit: 'thư',
    apiOrderPath: '/api/mail-gift-orders',
    settingKey: 'is_send_mailgiftorder',
    rateKey: 'mail_gift_order',
  },
  guestbook: {
    key: 'guestbook',
    name: 'Đơn bài viết lưu bút',
    menuLabel: 'Bài viết',
    unit: 'bài viết',
    apiOrderPath: '/api/guestbook-orders',
    settingKey: 'is_send_guestbookorder',
    rateKey: 'guest_book_order',
  },
  buff_tim: {
    key: 'buff_tim',
    name: 'Đơn Buff Tim',
    menuLabel: 'Buff Tim',
    unit: 'tim',
    apiOrderPath: '/api/buff-tim-orders',
    settingKey: 'is_send_bufftimorder',
    rateKey: 'buff_tim_order',
  },
  buff_luot_xem: {
    key: 'buff_luot_xem',
    name: 'Đơn tăng lượt xem hồ sơ',
    menuLabel: 'Tăng lượt xem hồ sơ',
    unit: 'lượt xem',
    apiOrderPath: '/api/buff-luot-xem-orders',
    settingKey: 'is_send_buffluotxemorder',
    rateKey: 'buff_luot_xem_order',
  },
  buff_fan: {
    key: 'buff_fan',
    name: 'Đơn tăng fan',
    menuLabel: 'Tăng Fan',
    unit: 'Fan',
    apiOrderPath: '/api/buff-fan-orders',
    settingKey: 'is_send_bufffanorder',
    rateKey: 'buff_fan_order',
  },
  buff_buoc_chan: {
    key: 'buff_buoc_chan',
    name: 'Đơn Tăng Bước Chân',
    menuLabel: 'Tăng Bước Chân',
    unit: 'bước chân',
    apiOrderPath: '/api/buff-buoc-chan-orders',
    settingKey: 'is_send_buffbuocchanorder',
    rateKey: 'buff_buoc_chan_order',
  },
  buff_sao: {
    key: 'buff_sao',
    name: 'Đơn Buff Sao',
    menuLabel: 'Buff Sao',
    unit: 'sao',
    apiOrderPath: '/api/buff-sao-orders',
    settingKey: 'is_send_buffsaoorder',
    rateKey: 'buff_sao_order',
  },
  weather_buff: {
    key: 'weather_buff',
    name: 'Đơn Buff Thời Tiết',
    menuLabel: 'Buff Thời Tiết',
    unit: 'lần',
    apiOrderPath: '/api/weather-buff-orders',
    // HoanNguyen's WeatherBuffOrdersBoard uses <OrderSystemStatusChip /> without a category key (depends only on is_send_task).
    settingKey: null,
    rateKey: 'weather_buff_order',
  },
  fruit_coin: {
    key: 'fruit_coin',
    name: 'Đơn Trái cây (Gửi xu)',
    menuLabel: 'Gửi xu',
    unit: 'xu',
    apiOrderPath: '/api/fruit-coin-orders',
    settingKey: 'is_send_fruitorder_coin',
    fallbackSettingKey: 'is_send_fruitorder',
    rateKey: 'fruit_order',
  },
  fruit_by_fruit: {
    key: 'fruit_by_fruit',
    name: 'Đơn Trái cây (Gửi trái cây)',
    menuLabel: 'Gửi trái cây',
    unit: 'trái',
    apiOrderPath: '/api/fruit-coin-orders',
    settingKey: 'is_send_fruitorder_fruit',
    fallbackSettingKey: 'is_send_fruitorder',
    rateKey: 'fruit_order',
  },
};

// ============================================================================
// PRICING ENGINE (PER-PRODUCT, PER-FRUIT, PER-MUTATION & PER-CATEGORY)
// ============================================================================

function validPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 500;
}

function categoryRule(categoryKey, productPrices) {
  const own = productPrices?.categoryRules?.[categoryKey];
  if (own) return own;
  const isFruit = categoryKey === 'fruit_by_fruit';
  const markup = db.settings.categoryMarkups?.[categoryKey];
  return {
    mode: db.settings.categoryMarkupModes?.[categoryKey] === 'percent' ? 'percent' : 'fixed',
    fixed: isFruit ? (db.settings.defaultFruitUnitMarkup ?? 40) : (markup ?? db.settings.defaultMarkup ?? 5000),
    percent: db.settings.categoryMarkupPercents?.[categoryKey] ?? 0,
    ...(isFruit && { orderFee: markup ?? 0 }),
  };
}

function getPackageSellingPrice(categoryKey, pkgId, costEffective, costOriginal, tierMarkupPercent = 0, productPrices) {
  const pkgKey = `${categoryKey}:${pkgId}`;
  const personalPrice = productPrices?.packagePriceOverrides?.[pkgKey];
  const override = personalPrice ?? (productPrices?.categoryRules?.[categoryKey] ? undefined : db.settings.packagePriceOverrides?.[pkgKey]);
  const { mode: catMode, fixed, percent } = categoryRule(categoryKey, productPrices);
  const catMarkup = Number(fixed);
  const catPercent = Number(percent);
  const factor = tierMarkupPercent > 0 ? (100 + tierMarkupPercent) / 100 : 1;

  const adjustedCostEffective = Math.round(Number(costEffective || 0) * factor);
  const adjustedCostOriginal = Math.round(Number(costOriginal || costEffective || 0) * factor);
  if (!validMoney(adjustedCostEffective) || !validMoney(adjustedCostOriginal) || !validMoney(catMarkup) || !validPercent(catPercent)) {
    throw new Error('Giá nguồn hoặc bảng giá chưa hợp lệ.');
  }

  const hasOverride = override !== undefined && override !== null && override !== '' && Number(override) > 0;
  let sellEffective;
  let sellOriginal;
  if (hasOverride) {
    sellEffective = Math.max(adjustedCostEffective, Math.round(Number(override) * factor));
    const markupDiff = sellEffective - adjustedCostEffective;
    sellOriginal = Math.max(sellEffective, adjustedCostOriginal + markupDiff);
  } else if (catMode === 'percent') {
    sellEffective = Math.max(adjustedCostEffective, Math.round(adjustedCostEffective * (100 + catPercent) / 100));
    sellOriginal = Math.max(sellEffective, Math.round(adjustedCostOriginal * (100 + catPercent) / 100));
  } else {
    sellEffective = Math.max(adjustedCostEffective, adjustedCostEffective + catMarkup);
    const markupDiff = sellEffective - adjustedCostEffective;
    sellOriginal = Math.max(sellEffective, adjustedCostOriginal + markupDiff);
  }

  if (!validMoney(sellEffective, false)) throw new Error('Giá bán không hợp lệ.');

  return {
    costEffective: adjustedCostEffective,
    costOriginal: adjustedCostOriginal,
    sellEffective,
    sellOriginal,
    profit: sellEffective - adjustedCostEffective,
    hasCustomOverride: productPrices ? personalPrice != null : hasOverride,
    markupMode: hasOverride ? 'override' : catMode,
  };
}

function getFruitUnitPricing(fruitItem, productPrices) {
  const fid = String(fruitItem.id);
  const costBase = Number(fruitItem.base_price || 0);
  const personalUnit = productPrices?.fruitUnitPrices?.[fid];
  const personalCategory = productPrices?.categoryRules?.fruit_by_fruit;
  const customUnit = personalUnit ?? (personalCategory ? undefined : db.settings.fruitUnitPrices?.[fid]);
  const { mode: fruitMode, fixed, percent } = categoryRule('fruit_by_fruit', productPrices);
  const defaultFruitMarkup = Number(fixed);
  const fruitPercent = Number(percent);
  if (!validMoney(defaultFruitMarkup) || !validPercent(fruitPercent)) throw new Error('Cấu hình mức cộng trái cây không hợp lệ.');

  const hasCustomUnit = customUnit !== undefined && customUnit !== null && customUnit !== '' && Number(customUnit) >= 0;
  const requestedBase = hasCustomUnit
    ? Number(customUnit)
    : fruitMode === 'percent'
      ? Math.round(costBase * (100 + fruitPercent) / 100)
      : costBase + defaultFruitMarkup;

  const sellBase = Math.max(costBase, requestedBase);
  if (!validMoney(costBase) || !validMoney(sellBase)) throw new Error('Đơn giá trái cây không hợp lệ.');
  const unitDiff = sellBase - costBase;

  const mutations = (fruitItem.mutation_prices || []).map((mp) => {
    const mKey = `${fid}:${mp.mutation_key}`;
    const costMut = Number(mp.unit_price || 0);
    const personalMut = productPrices?.fruitMutationPrices?.[mKey];
    const customMut = personalMut ?? (personalCategory ? undefined : db.settings.fruitMutationPrices?.[mKey]);
    const hasCustomMut = customMut !== undefined && customMut !== null && customMut !== '' && Number(customMut) >= 0;
    const requestedMut = hasCustomMut
      ? Number(customMut)
      : fruitMode === 'percent' && !hasCustomUnit
        ? Math.round(costMut * (100 + fruitPercent) / 100)
        : costMut + unitDiff;
    const sellMut = Math.max(costMut, requestedMut);
    if (!validMoney(costMut) || !validMoney(sellMut)) throw new Error('Giá hệ đột biến không hợp lệ.');
    return {
      mutation_key: mp.mutation_key,
      mutation_name: FRUIT_MUTATIONS[mp.mutation_key]?.name || `Hệ ${mp.mutation_key}`,
      mutation_abbr: FRUIT_MUTATIONS[mp.mutation_key]?.abbr || String(mp.mutation_key),
      mutation_color: FRUIT_MUTATIONS[mp.mutation_key]?.color || '#b6d9fc',
      cost_unit_price: costMut,
      sell_unit_price: sellMut,
      has_custom_override: productPrices ? personalMut != null : hasCustomMut,
    };
  });

  return {
    costBase,
    sellBase,
    profitPerFruit: sellBase - costBase,
    hasCustomOverride: productPrices ? personalUnit != null : hasCustomUnit,
    markupMode: hasCustomUnit ? 'override' : fruitMode,
    mutations,
  };
}

// Calculates exact CTV selling price for a fruit order (matching HoanNguyen's multi-mutation formula)
function calculateFruitOrderSellingPrice(fruitItem, totalCnt, mutationList = [], productPrices) {
  const qty = Math.max(1, Math.floor(Number(totalCnt || 1)));
  const pricing = getFruitUnitPricing(fruitItem, productPrices);
  const orderFee = Number(categoryRule('fruit_by_fruit', productPrices).orderFee);

  const cleanMuts = Array.isArray(mutationList) ? mutationList.map(Number).filter(Boolean) : [];
  if (cleanMuts.length === 0) {
    return qty * pricing.sellBase + orderFee;
  }

  let sumMutSell = 0;
  for (const mk of cleanMuts) {
    const mObj = pricing.mutations.find((m) => Number(m.mutation_key) === mk);
    sumMutSell += mObj ? mObj.sell_unit_price : pricing.sellBase;
  }
  const combinedUnitSell = Math.max(pricing.sellBase, sumMutSell - (cleanMuts.length - 1) * pricing.sellBase);
  return qty * combinedUnitSell + orderFee;
}

// ============================================================================
// HOANNGUYEN UPSTREAM API CLIENT
// ============================================================================
let loginPromise = null;
const upstreamStatus = { connected: false, lastCheckedAt: null, lastError: '' };

function upstreamFailure(error) {
  const code = error.cause?.code || error.code;
  let message = error.message;
  if (code === 'EACCES' || code === 'EPERM') {
    message = 'Máy chủ localhost đang bị chặn kết nối mạng tới nguồn HoanNguyen. Cần khởi động lại máy chủ với quyền truy cập mạng.';
  } else if (['TimeoutError', 'AbortError'].includes(error.name) || code === 'UND_ERR_CONNECT_TIMEOUT') {
    message = 'Nguồn HoanNguyen phản hồi quá chậm. Vui lòng thử kết nối lại.';
  } else if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    message = 'Không phân giải được địa chỉ nguồn HoanNguyen. Vui lòng kiểm tra mạng hoặc DNS.';
  } else if (message === 'fetch failed') {
    message = 'Không thể kết nối tới nguồn HoanNguyen. Vui lòng kiểm tra kết nối mạng của máy chủ.';
  }
  const failure = new Error(message || 'Không thể kết nối tới nguồn HoanNguyen.');
  failure.upstream = true;
  failure.status = error.status || 502;
  failure.data = error.data;
  Object.assign(upstreamStatus, { connected: false, lastCheckedAt: new Date().toISOString(), lastError: failure.message });
  return failure;
}

function upstreamSuccess() {
  Object.assign(upstreamStatus, { connected: true, lastCheckedAt: new Date().toISOString(), lastError: '' });
}

async function fetchHoanNguyen(url, options = {}, timeoutMs = 6000) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(Math.max(1000, timeoutMs)) });
  } catch (error) {
    throw upstreamFailure(error);
  }
}

async function loginToHoanNguyen(force = false, timeoutMs = 5000) {
  const hn = db.settings.hoanNguyen;
  if (!force && hn.token) return hn.token;
  if (loginPromise) return loginPromise;
  if (!hn.email || !hn.password) {
    throw upstreamFailure(new Error('Chưa cấu hình tài khoản nguồn. Đặt HOANNGUYEN_EMAIL và HOANNGUYEN_PASSWORD hoặc nhập tại Cấu hình nguồn API.'));
  }

  loginPromise = (async () => {
    try {
      const res = await fetchHoanNguyen(`${hn.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          email: hn.email,
          password: hn.password,
        }),
      }, timeoutMs);
      const data = await res.json();
      if (!res.ok || !data.token) {
        throw new Error(data.message || 'Không thể đăng nhập hệ thống nguồn');
      }
      db.settings.hoanNguyen.token = data.token;
      db.settings.hoanNguyen.user = data.user || null;
      db.settings.hoanNguyen.lastLoginAt = new Date().toISOString();
      await saveDb(db);
      upstreamSuccess();
      return data.token;
    } catch (error) {
      throw upstreamFailure(error);
    } finally {
      loginPromise = null;
    }
  })();

  return loginPromise;
}

async function hnApiCall(apiPath, method = 'GET', body = null, retry = true, timeoutMs = 6000) {
  const deadline = Date.now() + Math.max(1500, timeoutMs);
  const remainingMs = () => Math.max(1000, deadline - Date.now());
  const hn = db.settings.hoanNguyen;
  const token = await loginToHoanNguyen(false, Math.min(5000, remainingMs()));

  const headers = {
    'Accept': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'Authorization': `Bearer ${token}`,
  };

  const options = { method, headers };
  if (body && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  const res = await fetchHoanNguyen(`${hn.baseUrl}${apiPath}`, options, remainingMs());
  if (res.status === 401 && retry) {
    if (db.settings.hoanNguyen.token === token) await loginToHoanNguyen(true, Math.min(4500, remainingMs()));
    return hnApiCall(apiPath, method, body, false, remainingMs());
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw upstreamFailure(new Error(`Nguồn HoanNguyen trả về dữ liệu không hợp lệ (HTTP ${res.status}).`));
  }
  if ((!res.ok || data.success === false) && !data.needs_confirmation) {
    const err = new Error(data.message || `API Error (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw upstreamFailure(err);
  }
  upstreamSuccess();
  return data;
}

// ============================================================================
// WEBSOCKET HELPER FOR IN-GAME PLAYER SEARCH & PROFILE DETAIL
// ============================================================================
let activeWsTotal = 0;
const activeWsByUser = new Map();
const MAX_WS_GLOBAL = 10;
const MAX_WS_PER_USER = 2;

const ROLE_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_PLAY_TOGETHER_SUID = 1n << 60n;
const ROLE_ID_RE = /^([0-9A-Z]{4})(?:\s*-\s*|\s+)?([0-9A-Z]{4})(?:\s*-\s*|\s+)?([0-9A-Z]{4})$/;
const ROLE_ID_DELIMITED_RE = /^[2-9A-HJ-NP-Z]{4}(?:\s*-\s*|\s+)[2-9A-HJ-NP-Z]{4}(?:\s*-\s*|\s+)[2-9A-HJ-NP-Z]{4}$/i;
const ROLE_ID_COMPACT_RE = /^[2-9A-HJ-NP-Z]{12}$/i;
const SUID_STRICT_RE = /^\d{15,20}$/;

const PLAY_TOGETHER_REGIONS = {
  vn1: 'Phố Việt',
  vn2: 'Phố Việt 2',
  use1: 'Phố Mỹ',
  use2: 'Phố Mỹ',
  usw1: 'Phố Mỹ (Tây)',
  usw2: 'Phố Mỹ (Tây)',
  as1: 'Phố Á',
  as2: 'Phố Á 2',
  apse1: 'Phố Á',
  apse2: 'Phố Úc / Á',
  apne1: 'Phố Nhật',
  apne2: 'Phố Hàn',
  apne3: 'Phố Nhật',
  kr1: 'Phố Hàn',
  jp1: 'Phố Nhật',
  tw1: 'Phố Đài',
  eu1: 'Phố Âu',
  euc1: 'Phố Âu',
  euw1: 'Phố Âu',
  sa1: 'Phố Nam Mỹ',
  sae1: 'Phố Nam Mỹ',
  sea1: 'Đông Nam Á',
};

function encodeSuidToRoleId(suid) {
  let value;
  if (typeof suid === 'bigint') {
    value = suid;
  } else {
    const raw = String(suid ?? '').trim();
    if (!/^\d{1,20}$/.test(raw)) return null;
    value = BigInt(raw);
  }
  if (value <= 0n || value >= MAX_PLAY_TOGETHER_SUID) return null;
  let packed = 0n;
  for (let i = 0n; i < 7n; i += 1n) {
    packed = (packed << 8n) | ((value >> (8n * i)) & 255n);
  }
  packed = (packed << 4n) | (value >> 56n);
  let out = '';
  for (let i = 11n; i >= 0n; i -= 1n) {
    out += ROLE_ID_ALPHABET[Number((packed >> (5n * i)) & 31n)];
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8)}`;
}

function decodeRoleIdToSuid(roleId) {
  if (typeof roleId !== 'string' || roleId.length > 64) return null;
  const match = ROLE_ID_RE.exec(roleId.trim().toUpperCase());
  if (!match) return null;
  let packed = 0n;
  for (const ch of match.slice(1).join('')) {
    const idx = ROLE_ID_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    packed = (packed << 5n) | BigInt(idx);
  }
  let suid = 15n & packed;
  let rest = packed >> 4n;
  for (let i = 0; i < 7; i += 1) {
    suid = (suid << 8n) | (255n & rest);
    rest >>= 8n;
  }
  return suid > 0n ? suid.toString() : null;
}

function resolveRegionName(region, regionName) {
  const cleanName = String(regionName || '').trim();
  if (cleanName) return cleanName;
  const code = String(region || '').trim().toLowerCase();
  if (!code) return '';
  return PLAY_TOGETHER_REGIONS[code] || String(region || '').trim();
}

function sanitizeImageUrl(url) {
  const raw = String(url || '').trim();
  if (/^https:\/\//i.test(raw)) return raw;
  if (/^http:\/\//i.test(raw)) return `https://${raw.slice(7)}`;
  return null;
}

function buildPlayerPortraitUrl(suid, myPhotoIdx) {
  const s = String(suid || '').trim();
  const idx = Number(myPhotoIdx || 0);
  if (!/^\d{1,20}$/.test(s) || !Number.isSafeInteger(idx) || idx <= 0) return null;
  return `https://dodw0h24oirpq.cloudfront.net/ProfilePageMyProfilePhoto/slot0/${s}/${idx}`;
}

function normalizeIdentityPlayerFromSearch(p) {
  const suid = String(p?.suid || '').trim();
  const roleId = encodeSuidToRoleId(suid);
  const region = String(p?.Region || p?.region || '').trim();
  const myPhotoIdx = Number(p?.MyProfileUrlIdx || 0) || 0;
  return {
    suid,
    roleId,
    nickname: String(p?.Nickname || p?.nickname || '').slice(0, 100),
    region,
    regionName: resolveRegionName(region, p?.RegionName),
    achievementLevel: Math.max(0, Number(p?.AchievementLevel) || 0),
    photoUrl: sanitizeImageUrl(p?.PhotoUrl),
    portraitUrl: buildPlayerPortraitUrl(suid, myPhotoIdx),
    myPhotoIdx,
    photoId: Number(p?.PhotoID) || 0,
    introStr: String(p?.IntroStr || '').slice(0, 300),
    onlineStatus: String(p?.Online_Status || '').slice(0, 120),
    isOnline: Boolean(p?.Is_Online),
    lastLogin: String(p?.LastLogin || '').slice(0, 80),
    detailLoaded: false,
    stats: null,
  };
}

function normalizeIdentityPlayerFromDetail(detail, fallbackSuid = '') {
  const prof = detail?.Profile || detail || {};
  const suid = String(detail?.UserSuid || prof?.suid || fallbackSuid || '').trim();
  const roleId = encodeSuidToRoleId(suid);
  const region = String(prof?.Region || prof?.region || '').trim();
  const myPhotoIdx = Number(prof?.MyProfileUrlIdx || 0) || 0;
  const counts = prof?.ProfileCount || {};
  return {
    suid,
    roleId,
    nickname: String(prof?.Nickname || prof?.nickname || '').slice(0, 100),
    region,
    regionName: resolveRegionName(region, prof?.RegionName),
    achievementLevel: Math.max(0, Number(prof?.AchievementLevel) || 0),
    photoUrl: sanitizeImageUrl(prof?.PhotoUrl),
    portraitUrl: buildPlayerPortraitUrl(suid, myPhotoIdx),
    myPhotoIdx,
    photoId: Number(prof?.PhotoID) || 0,
    introStr: String(prof?.IntroStr || '').slice(0, 300),
    onlineStatus: String(prof?.Online_Status || '').slice(0, 120),
    isOnline: Boolean(prof?.Is_Online),
    lastLogin: String(prof?.LastLogin || '').slice(0, 80),
    detailLoaded: true,
    stats: {
      userLikes: Math.max(0, Number(prof?.UserLikes) || 0),
      homeLikes: Math.max(0, Number(prof?.HomeLikes) || 0),
      followerCount: Math.max(0, Number(prof?.FollowerCount) || 0),
      friendCount: detail?.FriendCount != null ? Math.max(0, Number(detail.FriendCount) || 0) : null,
      todayProfileVisitCount: Math.max(0, Number(counts?.TodayProfileVisitCount) || 0),
      totalProfileVisitCount: Math.max(0, Number(counts?.TotalProfileVisitCount) || 0),
      totalHomeVisitCount: Math.max(0, Number(counts?.TotalHomeVisitCount) || 0),
    },
  };
}

let lastWsClientStatus = {
  connected: false,
  availableClients: null,
  checkedAt: 0,
};

const GAME_WS_PING_MS = 20000;
const GAME_WS_IDLE_CLOSE_MS = 90000;
const GAME_WS_CONNECT_TIMEOUT_MS = 8000;
const ORDER_SEARCH_QUOTA_RESERVE = 5;
const ORDER_DETAIL_QUOTA_RESERVE = 10;
const CTV_HOURLY_TOOL_SEARCH_LIMIT = 15;
const CTV_HOURLY_TOOL_DETAIL_LIMIT = 30;
const CTV_WS_USAGE_WINDOW_MS = 60 * 60 * 1000;

const upstreamLookupQuota = {
  known: false,
  unlimited: false,
  searchRemaining: null,
  detailRemaining: null,
  searchRetryAfterSec: 0,
  detailRetryAfterSec: 0,
  searchResetAt: 0,
  detailResetAt: 0,
  availableClients: null,
  wsConnected: false,
  updatedAt: null,
};

const lookupCacheStats = {
  searchHits: 0,
  searchMisses: 0,
  detailHits: 0,
  detailMisses: 0,
};

let wsSearchSeq = 0;
const wsProfileSearchCache = new Map();
const wsProfileSearchInflight = new Map();
const wsProfileDetailCache = new Map();
const wsProfileDetailInflight = new Map();
const ctvWsQuotaUsage = new Map(); // userId -> { search: number[], detail: number[] }
const WS_SEARCH_CACHE_MAX = 400;
const WS_SEARCH_FRESH_TTL_MS = 10 * 60 * 1000;
const WS_SEARCH_EMPTY_TTL_MS = 2 * 60 * 1000;
const WS_SEARCH_STALE_TTL_MS = 60 * 60 * 1000;
const WS_DETAIL_CACHE_MAX = 300;
const WS_DETAIL_FRESH_TTL_MS = 10 * 60 * 1000;

function sanitizeSearchNickname(raw) {
  let out = '';
  for (const ch of String(raw || '').trim()) {
    const cp = ch.codePointAt(0);
    if (
      cp < 32 || cp === 127 || cp === 160 || cp === 65279 ||
      (cp >= 8192 && cp <= 8207) ||
      (cp >= 8234 && cp <= 8238) ||
      (cp >= 8294 && cp <= 8297) ||
      cp === 12288
    ) continue;
    out += ch;
  }
  return out.trim();
}

function formatRetryAfterVi(seconds) {
  const sec = Math.max(1, Math.ceil(Number(seconds) || 0));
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

function buildHoanNguyenWsUrl(token = '', view = 'seller-fruit-coin-orders') {
  const rawBase = String(db?.settings?.hoanNguyen?.baseUrl || 'https://hoannguyenplaytogether.com').trim().replace(/\/+$/, '');
  const wsBase = rawBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  const qs = new URLSearchParams({ platform: 'web' });
  const cleanToken = String(token || '').trim();
  if (cleanToken) qs.set('auth_token', cleanToken);
  if (view) qs.set('view', view);
  return `${wsBase}/api/ws/connect?${qs.toString()}`;
}

function recordWsClientCount(count) {
  if (count === undefined || count === null) return;
  const n = Number(count);
  if (!Number.isFinite(n) || n < 0) return;
  const clean = Math.floor(n);
  lastWsClientStatus = {
    connected: true,
    availableClients: clean,
    checkedAt: Date.now(),
  };
  upstreamLookupQuota.availableClients = clean;
}

function parseRetryAfterSecFromMessage(message, quotaRetrySec = 0) {
  const qSec = Math.max(0, Math.ceil(Number(quotaRetrySec) || 0));
  if (qSec > 0) return qSec;
  const m = String(message || '').match(/(\d+)\s*(giây|s|phút|min)/i);
  if (!m) return 0;
  const val = Number(m[1]) || 0;
  return /phút|min/i.test(m[2]) ? val * 60 : val;
}

function recordWsQuota(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.available_clients !== undefined) recordWsClientCount(payload.available_clients);
  const q = payload.quota && typeof payload.quota === 'object'
    ? payload.quota
    : (payload.type === 'profile_lookup_quota' || payload.unlimited !== undefined ? payload : null);
  const retryDirect = Number(payload.retry_after);
  if (!q && !(Number.isFinite(retryDirect) && retryDirect > 0)) return null;
  const now = Date.now();
  if (q && q.unlimited !== undefined) {
    upstreamLookupQuota.known = true;
    upstreamLookupQuota.unlimited = Boolean(q.unlimited);
    if (q.search_remaining !== undefined) {
      upstreamLookupQuota.searchRemaining = q.search_remaining === null ? null : Math.max(0, Math.floor(Number(q.search_remaining) || 0));
    }
    if (q.detail_remaining !== undefined) {
      upstreamLookupQuota.detailRemaining = q.detail_remaining === null ? null : Math.max(0, Math.floor(Number(q.detail_remaining) || 0));
    }
    const sRetry = Math.max(0, Math.ceil(Number(q.search_retry_after) || 0));
    const dRetry = Math.max(0, Math.ceil(Number(q.detail_retry_after) || 0));
    upstreamLookupQuota.searchRetryAfterSec = sRetry;
    upstreamLookupQuota.detailRetryAfterSec = dRetry;
    if (sRetry > 0) upstreamLookupQuota.searchResetAt = now + sRetry * 1000;
    else if (upstreamLookupQuota.searchRemaining !== 0) upstreamLookupQuota.searchResetAt = 0;
    if (dRetry > 0) upstreamLookupQuota.detailResetAt = now + dRetry * 1000;
    else if (upstreamLookupQuota.detailRemaining !== 0) upstreamLookupQuota.detailResetAt = 0;
  } else if (Number.isFinite(retryDirect) && retryDirect > 0) {
    upstreamLookupQuota.known = true;
    const sec = Math.ceil(retryDirect);
    if (payload.request_context === 'request_profile') {
      upstreamLookupQuota.detailRemaining = 0;
      upstreamLookupQuota.detailRetryAfterSec = sec;
      upstreamLookupQuota.detailResetAt = now + sec * 1000;
    } else {
      upstreamLookupQuota.searchRemaining = 0;
      upstreamLookupQuota.searchRetryAfterSec = sec;
      upstreamLookupQuota.searchResetAt = now + sec * 1000;
    }
  }
  upstreamLookupQuota.updatedAt = new Date(now).toISOString();
  return upstreamLookupQuota;
}

function getUpstreamLookupQuotaSnapshot() {
  const now = Date.now();
  const sRetry = upstreamLookupQuota.searchResetAt > now
    ? Math.max(1, Math.ceil((upstreamLookupQuota.searchResetAt - now) / 1000))
    : 0;
  const dRetry = upstreamLookupQuota.detailResetAt > now
    ? Math.max(1, Math.ceil((upstreamLookupQuota.detailResetAt - now) / 1000))
    : 0;
  const sRem = upstreamLookupQuota.searchRemaining === 0 && upstreamLookupQuota.searchResetAt > 0 && now >= upstreamLookupQuota.searchResetAt
    ? null
    : upstreamLookupQuota.searchRemaining;
  const dRem = upstreamLookupQuota.detailRemaining === 0 && upstreamLookupQuota.detailResetAt > 0 && now >= upstreamLookupQuota.detailResetAt
    ? null
    : upstreamLookupQuota.detailRemaining;
  return {
    known: upstreamLookupQuota.known,
    unlimited: upstreamLookupQuota.unlimited,
    wsConnected: upstreamLookupQuota.wsConnected,
    availableClients: upstreamLookupQuota.availableClients ?? lastWsClientStatus.availableClients,
    searchRemaining: sRem,
    detailRemaining: dRem,
    searchRetryAfterSec: sRetry,
    detailRetryAfterSec: dRetry,
    searchRetryAfter: sRetry,
    detailRetryAfter: dRetry,
    updatedAt: upstreamLookupQuota.updatedAt,
    searchCacheSize: wsProfileSearchCache.size,
    detailCacheSize: wsProfileDetailCache.size,
    searchCacheHits: lookupCacheStats.searchHits,
    searchCacheMisses: lookupCacheStats.searchMisses,
    detailCacheHits: lookupCacheStats.detailHits,
    detailCacheMisses: lookupCacheStats.detailMisses,
    reserveOrderSearchThreshold: ORDER_SEARCH_QUOTA_RESERVE,
    reserveOrderDetailThreshold: ORDER_DETAIL_QUOTA_RESERVE,
    ctvHourlyToolSearchLimit: CTV_HOURLY_TOOL_SEARCH_LIMIT,
    ctvHourlyToolDetailLimit: CTV_HOURLY_TOOL_DETAIL_LIMIT,
  };
}

function getPublicWsQuota() {
  if (!upstreamLookupQuota.known || !upstreamLookupQuota.updatedAt) return null;
  const snap = getUpstreamLookupQuotaSnapshot();
  return {
    unlimited: snap.unlimited,
    searchRemaining: snap.searchRemaining,
    detailRemaining: snap.detailRemaining,
    searchRetryAfter: snap.searchRetryAfterSec,
    detailRetryAfter: snap.detailRetryAfterSec,
    searchRetryAfterSec: snap.searchRetryAfterSec,
    detailRetryAfterSec: snap.detailRetryAfterSec,
    updatedAt: snap.updatedAt,
  };
}

function pruneCtvWsUsageBucket(entry, now) {
  if (!entry) return { search: [], detail: [] };
  const cutoff = now - CTV_WS_USAGE_WINDOW_MS;
  entry.search = Array.isArray(entry.search) ? entry.search.filter(ts => ts > cutoff) : [];
  entry.detail = Array.isArray(entry.detail) ? entry.detail.filter(ts => ts > cutoff) : [];
  return entry;
}

function recordCtvWsQuotaUsage(user, kind) {
  if (!user || user.role !== 'ctv' || !user.id) return;
  const now = Date.now();
  if (ctvWsQuotaUsage.size > 500) {
    for (const [uid, b] of ctvWsQuotaUsage) {
      pruneCtvWsUsageBucket(b, now);
      if (b.search.length === 0 && b.detail.length === 0) ctvWsQuotaUsage.delete(uid);
    }
  }
  const bucket = pruneCtvWsUsageBucket(ctvWsQuotaUsage.get(user.id) || { search: [], detail: [] }, now);
  if (kind === 'detail') bucket.detail.push(now);
  else bucket.search.push(now);
  ctvWsQuotaUsage.set(user.id, bucket);
}

function getCtvWsUsageSummary(now = Date.now()) {
  const rows = [];
  for (const [uid, rawBucket] of ctvWsQuotaUsage) {
    const b = pruneCtvWsUsageBucket(rawBucket, now);
    if (b.search.length === 0 && b.detail.length === 0) {
      ctvWsQuotaUsage.delete(uid);
      continue;
    }
    const u = db.users.find(x => x.id === uid);
    rows.push({
      userId: uid,
      name: u?.name || uid,
      username: u?.username || '',
      searchCount: b.search.length,
      detailCount: b.detail.length,
      totalCount: b.search.length + b.detail.length,
      lastAt: new Date(Math.max(b.search[b.search.length - 1] || 0, b.detail[b.detail.length - 1] || 0)).toISOString(),
    });
  }
  return rows.sort((a, b) => b.totalCount - a.totalCount || b.searchCount - a.searchCount).slice(0, 15);
}

function makeLookupQuotaError(kind, retryAfterSec = 0, { code = 'UPSTREAM_LOOKUP_QUOTA', message = '' } = {}) {
  const sec = Math.max(0, Math.ceil(Number(retryAfterSec) || 0));
  const waitStr = sec > 0 ? ` (mở lại sau ${formatRetryAfterVi(sec)})` : '';
  const defaultMsg = kind === 'detail'
    ? `Lượt tải chi tiết hồ sơ trong giờ tạm hết${waitStr}. Bạn vẫn có thể đặt đơn trực tiếp bằng tab "Theo Role ID / SUID" không giới hạn.`
    : `Lượt tìm theo tên nhân vật trong giờ tạm hết${waitStr}. Bạn hãy chuyển sang tab "Theo Role ID / SUID" (nhập mã XXXX-XXXX-XXXX hoặc SUID) hoặc chọn "Khách gần đây" để đặt đơn ngay không giới hạn!`;
  const err = new Error(message || defaultMsg);
  err.status = 429;
  err.code = code;
  err.quotaKind = kind;
  err.retryAfterSec = sec;
  err.quota = getPublicWsQuota();
  return err;
}

function enforceToolLookupGuard(req, kind) {
  const user = req?.user;
  if (!user || user.role === 'admin') return;
  const now = Date.now();

  // 1. Upstream quota reservation: keep last N lookups exclusively for order placement & Admin
  if (upstreamLookupQuota.known && !upstreamLookupQuota.unlimited) {
    if (kind === 'search') {
      const resetActive = upstreamLookupQuota.searchResetAt > now;
      if (upstreamLookupQuota.searchRemaining === 0 && resetActive) {
        throw makeLookupQuotaError('search', Math.ceil((upstreamLookupQuota.searchResetAt - now) / 1000));
      }
      if (upstreamLookupQuota.searchRemaining !== null && upstreamLookupQuota.searchRemaining <= ORDER_SEARCH_QUOTA_RESERVE) {
        const retrySec = resetActive ? Math.ceil((upstreamLookupQuota.searchResetAt - now) / 1000) : 180;
        throw makeLookupQuotaError('search', retrySec, {
          code: 'UPSTREAM_LOOKUP_RESERVED',
          message: `Hệ thống đang ưu tiên giữ ${ORDER_SEARCH_QUOTA_RESERVE} lượt tìm theo tên cuối cùng cho việc đặt đơn hàng. Bạn có thể nhập trực tiếp ID Game (XXXX-XXXX-XXXX) / SUID hoặc thử lại sau ít phút.`,
        });
      }
    } else if (kind === 'detail') {
      const resetActive = upstreamLookupQuota.detailResetAt > now;
      if (upstreamLookupQuota.detailRemaining === 0 && resetActive) {
        throw makeLookupQuotaError('detail', Math.ceil((upstreamLookupQuota.detailResetAt - now) / 1000));
      }
      if (upstreamLookupQuota.detailRemaining !== null && upstreamLookupQuota.detailRemaining <= ORDER_DETAIL_QUOTA_RESERVE) {
        const retrySec = resetActive ? Math.ceil((upstreamLookupQuota.detailResetAt - now) / 1000) : 180;
        throw makeLookupQuotaError('detail', retrySec, {
          code: 'UPSTREAM_LOOKUP_RESERVED',
          message: `Hệ thống đang ưu tiên giữ ${ORDER_DETAIL_QUOTA_RESERVE} lượt xem hồ sơ cuối cùng cho việc đặt đơn hàng. Vui lòng thử lại sau ít phút.`,
        });
      }
    }
  }

  // 2. Per-CTV hourly fair-share limit on the free Identity Extraction Tool (cache misses only)
  const bucket = pruneCtvWsUsageBucket(ctvWsQuotaUsage.get(user.id) || { search: [], detail: [] }, now);
  const list = kind === 'detail' ? bucket.detail : bucket.search;
  const limit = kind === 'detail' ? CTV_HOURLY_TOOL_DETAIL_LIMIT : CTV_HOURLY_TOOL_SEARCH_LIMIT;
  if (list.length >= limit) {
    const oldest = list[0] || now;
    const retrySec = Math.max(10, Math.ceil((oldest + CTV_WS_USAGE_WINDOW_MS - now) / 1000));
    throw makeLookupQuotaError(kind, retrySec, {
      code: 'CTV_LOOKUP_QUOTA',
      message: kind === 'detail'
        ? `Bạn đã dùng hết hạn mức xem hồ sơ chi tiết trên công cụ trong giờ (${limit} lượt/giờ). Vui lòng thử lại sau ${formatRetryAfterVi(retrySec)}.`
        : `Bạn đã dùng hết hạn mức tìm tên trên công cụ trong giờ (${limit} lượt/giờ). Để đặt đơn, hãy nhập mã Role ID / SUID hoặc chọn Khách gần đây (không giới hạn), hoặc thử lại sau ${formatRetryAfterVi(retrySec)}.`,
    });
  }
}

function isWsSearchQuotaError(err) {
  if (!err) return false;
  if (err.code === 'UPSTREAM_SEARCH_QUOTA' || (err.code === 'UPSTREAM_LOOKUP_QUOTA' && err.quotaKind !== 'detail')) return true;
  const msg = String(err.message || '');
  return /hết lượt tìm kiếm|quá nhiều lượt tìm kiếm|search.*quota|rate.?limit/i.test(msg);
}

function isWsDetailQuotaError(err) {
  if (!err) return false;
  if (err.code === 'UPSTREAM_DETAIL_QUOTA' || (err.code === 'UPSTREAM_LOOKUP_QUOTA' && err.quotaKind === 'detail')) return true;
  const msg = String(err.message || '');
  return /hết lượt xem chi tiết|hết lượt xem hồ sơ|detail.*quota/i.test(msg);
}

function isQuotaErrorMsg(msg, kind) {
  if (!msg || typeof msg !== 'object') return false;
  if (Number(msg.retry_after) > 0) return true;
  if (msg.quota && !msg.quota.unlimited) {
    if (kind === 'search' && (Number(msg.quota.search_remaining) === 0 || Number(msg.quota.search_retry_after) > 0)) return true;
    if (kind === 'detail' && (Number(msg.quota.detail_remaining) === 0 || Number(msg.quota.detail_retry_after) > 0)) return true;
  }
  const text = String(msg.message || '');
  if (kind === 'detail') return /hết lượt xem chi tiết|hết lượt xem hồ sơ|detail.*quota|vượt quá giới hạn.*giờ/i.test(text);
  return /hết lượt tìm kiếm|quá nhiều lượt tìm kiếm|vượt quá giới hạn.*giờ|search.*quota|rate.?limit/i.test(text);
}

function pruneBoundedMap(map, maxSize, isExpired) {
  if (map.size < maxSize) return;
  const now = Date.now();
  for (const [k, v] of map) {
    if (isExpired(v, now)) map.delete(k);
  }
  while (map.size >= maxSize) {
    map.delete(map.keys().next().value);
  }
}

async function getWsAuthToken(timeoutMs = 2500) {
  if (db?.settings?.hoanNguyen?.token) return db.settings.hoanNguyen.token;
  try {
    return await loginToHoanNguyen(false, timeoutMs);
  } catch {
    return '';
  }
}

// Persistent multiplexed WebSocket state (reuses single auth_token socket, 20s ping, 90s idle close)
const gameWsState = {
  ws: null,
  token: '',
  open: false,
  connectingPromise: null,
  pingTimer: null,
  idleTimer: null,
  searchQueue: [],
  activeSearch: null,
  pendingDetails: new Map(), // suid -> Set<entry>
  connectedWaiters: [],
  clientsWaiters: [],
};

function clearGameWsTimers() {
  if (gameWsState.pingTimer) {
    if (typeof clearInterval === 'function') clearInterval(gameWsState.pingTimer);
    gameWsState.pingTimer = null;
  }
  if (gameWsState.idleTimer) {
    clearTimeout(gameWsState.idleTimer);
    gameWsState.idleTimer = null;
  }
}

function hasPendingGameWsWork() {
  return Boolean(
    gameWsState.activeSearch ||
    gameWsState.searchQueue.length > 0 ||
    gameWsState.pendingDetails.size > 0 ||
    gameWsState.connectedWaiters.length > 0 ||
    gameWsState.clientsWaiters.length > 0
  );
}

function scheduleGameWsIdleClose() {
  if (gameWsState.idleTimer) {
    clearTimeout(gameWsState.idleTimer);
    gameWsState.idleTimer = null;
  }
  if (!gameWsState.open || hasPendingGameWsWork()) return;
  gameWsState.idleTimer = setTimeout(() => {
    if (!hasPendingGameWsWork()) closePersistentGameSocket('idle');
  }, GAME_WS_IDLE_CLOSE_MS);
  gameWsState.idleTimer?.unref?.();
}

function failAllPendingGameWs(error) {
  if (gameWsState.activeSearch) {
    const cur = gameWsState.activeSearch;
    gameWsState.activeSearch = null;
    clearTimeout(cur.timer);
    if (!cur.settled) {
      cur.settled = true;
      cur.reject(error);
    }
  }
  while (gameWsState.searchQueue.length > 0) {
    const item = gameWsState.searchQueue.shift();
    clearTimeout(item.timer);
    if (!item.settled) {
      item.settled = true;
      item.reject(error);
    }
  }
  for (const [, set] of gameWsState.pendingDetails) {
    for (const entry of set) {
      clearTimeout(entry.timer);
      if (!entry.settled) {
        entry.settled = true;
        entry.reject(error);
      }
    }
  }
  gameWsState.pendingDetails.clear();
  while (gameWsState.connectedWaiters.length > 0) {
    const w = gameWsState.connectedWaiters.shift();
    clearTimeout(w.timer);
    w.resolve(false);
  }
  while (gameWsState.clientsWaiters.length > 0) {
    const w = gameWsState.clientsWaiters.shift();
    clearTimeout(w.timer);
    w.resolve(false);
  }
}

function closePersistentGameSocket(reason = 'reset') {
  clearGameWsTimers();
  const ws = gameWsState.ws;
  gameWsState.ws = null;
  gameWsState.open = false;
  gameWsState.token = '';
  gameWsState.connectingPromise = null;
  upstreamLookupQuota.wsConnected = false;
  if (ws) {
    try { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; } catch { }
    try { ws.close(); } catch { }
  }
  if (reason !== 'idle') {
    failAllPendingGameWs(new Error('Kết nối máy chủ tìm kiếm game bị gián đoạn. Vui lòng thử lại.'));
  }
}

function pumpNextSearchOnSocket() {
  if (gameWsState.activeSearch || !gameWsState.open || !gameWsState.ws) return;
  if (gameWsState.searchQueue.length === 0) {
    scheduleGameWsIdleClose();
    return;
  }
  const next = gameWsState.searchQueue.shift();
  if (next.settled) {
    pumpNextSearchOnSocket();
    return;
  }
  gameWsState.activeSearch = next;
  if (gameWsState.idleTimer) {
    clearTimeout(gameWsState.idleTimer);
    gameWsState.idleTimer = null;
  }
  try {
    gameWsState.ws.send(JSON.stringify(next.payload));
  } catch {
    gameWsState.activeSearch = null;
    clearTimeout(next.timer);
    next.settled = true;
    next.reject(new Error('Không thể gửi yêu cầu tìm kiếm tới máy chủ game.'));
    pumpNextSearchOnSocket();
  }
}

function handleGameWsMessage(rawData) {
  let msg;
  try {
    msg = JSON.parse(rawData, (key, value, context) =>
      (key === 'suid' || key === 'UserSuid') && typeof value === 'number' && context && typeof context.source === 'string'
        ? context.source
        : value);
  } catch { return; }
  if (!msg || typeof msg !== 'object') return;

  recordWsQuota(msg);

  if (msg.available_clients !== undefined) {
    while (gameWsState.clientsWaiters.length > 0) {
      const w = gameWsState.clientsWaiters.shift();
      clearTimeout(w.timer);
      w.resolve(true);
    }
  }

  if (msg.type === 'connected') {
    lastWsClientStatus = {
      connected: true,
      availableClients: lastWsClientStatus.availableClients,
      checkedAt: Date.now(),
    };
    while (gameWsState.connectedWaiters.length > 0) {
      const w = gameWsState.connectedWaiters.shift();
      clearTimeout(w.timer);
      w.resolve(true);
    }
    return;
  }

  if (msg.type === 'profile_lookup_quota' || msg.type === 'available_clients' || msg.type === 'pong' || msg.type === 'is_alive_ack') {
    return;
  }

  if (msg.type === 'profile_search_result') {
    const cur = gameWsState.activeSearch;
    if (!cur) return;
    const tok = msg.search_token != null ? String(msg.search_token) : '';
    if (tok !== '' && cur.searchToken && tok !== cur.searchToken) return;
    gameWsState.activeSearch = null;
    clearTimeout(cur.timer);
    if (!cur.settled) {
      cur.settled = true;
      if (Array.isArray(msg.profiles)) cur.resolve(msg.profiles);
      else cur.reject(new Error('Dữ liệu nhân vật trả về từ máy chủ game không hợp lệ.'));
    }
    pumpNextSearchOnSocket();
    return;
  }

  if (msg.type === 'request_profile_result') {
    const userSuid = msg.profile?.UserSuid != null ? String(msg.profile.UserSuid) : null;
    const profSuid = msg.profile?.Profile?.suid != null ? String(msg.profile.Profile.suid) : null;
    const matchedKey = (userSuid && gameWsState.pendingDetails.has(userSuid))
      ? userSuid
      : (profSuid && gameWsState.pendingDetails.has(profSuid))
        ? profSuid
        : (gameWsState.pendingDetails.size === 1 ? gameWsState.pendingDetails.keys().next().value : null);
    if (!matchedKey) return;
    const waiters = gameWsState.pendingDetails.get(matchedKey);
    gameWsState.pendingDetails.delete(matchedKey);
    for (const entry of waiters) {
      clearTimeout(entry.timer);
      if (entry.settled) continue;
      entry.settled = true;
      if (msg.profile) entry.resolve(msg.profile);
      else entry.reject(new Error('Không nhận được chi tiết hồ sơ từ máy chủ game.'));
    }
    scheduleGameWsIdleClose();
    return;
  }

  if (msg.type === 'error') {
    const ctx = String(msg.request_context || '');
    if (ctx === 'request_profile') {
      const targetSuid = msg.suid != null ? String(msg.suid) : null;
      const keysToReject = targetSuid && gameWsState.pendingDetails.has(targetSuid)
        ? [targetSuid]
        : (isQuotaErrorMsg(msg, 'detail') ? [...gameWsState.pendingDetails.keys()] : (gameWsState.pendingDetails.size === 1 ? [gameWsState.pendingDetails.keys().next().value] : []));
      const retrySec = parseRetryAfterSecFromMessage(msg.message, msg.retry_after || msg.quota?.detail_retry_after || upstreamLookupQuota.detailRetryAfterSec);
      const err = isQuotaErrorMsg(msg, 'detail')
        ? makeLookupQuotaError('detail', retrySec)
        : new Error(sanitizeUpstreamText(msg.message) || 'Không thể lấy thông tin chi tiết nhân vật.');
      for (const k of keysToReject) {
        const waiters = gameWsState.pendingDetails.get(k);
        gameWsState.pendingDetails.delete(k);
        if (!waiters) continue;
        for (const entry of waiters) {
          clearTimeout(entry.timer);
          if (!entry.settled) {
            entry.settled = true;
            entry.reject(err);
          }
        }
      }
      scheduleGameWsIdleClose();
      return;
    }

    if (!ctx || ctx === 'profile_search') {
      const cur = gameWsState.activeSearch;
      if (cur) {
        gameWsState.activeSearch = null;
        clearTimeout(cur.timer);
        if (!cur.settled) {
          cur.settled = true;
          const retrySec = parseRetryAfterSecFromMessage(msg.message, msg.retry_after || msg.quota?.search_retry_after || upstreamLookupQuota.searchRetryAfterSec);
          const err = isQuotaErrorMsg(msg, 'search')
            ? makeLookupQuotaError('search', retrySec)
            : new Error(sanitizeUpstreamText(msg.message) || 'Lỗi khi tìm kiếm nhân vật trong game.');
          cur.reject(err);
        }
        pumpNextSearchOnSocket();
        return;
      }
      if (!ctx && gameWsState.pendingDetails.size === 1) {
        const onlyKey = gameWsState.pendingDetails.keys().next().value;
        const waiters = gameWsState.pendingDetails.get(onlyKey);
        gameWsState.pendingDetails.delete(onlyKey);
        const retrySec = parseRetryAfterSecFromMessage(msg.message, msg.retry_after || msg.quota?.detail_retry_after || upstreamLookupQuota.detailRetryAfterSec);
        const err = isQuotaErrorMsg(msg, 'detail')
          ? makeLookupQuotaError('detail', retrySec)
          : new Error(sanitizeUpstreamText(msg.message) || 'Không thể lấy thông tin chi tiết nhân vật.');
        for (const entry of waiters) {
          clearTimeout(entry.timer);
          if (!entry.settled) {
            entry.settled = true;
            entry.reject(err);
          }
        }
        scheduleGameWsIdleClose();
      }
    }
  }
}

async function ensurePersistentGameSocket(token) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const socketReady = gameWsState.ws && gameWsState.open &&
    (typeof gameWsState.ws.readyState !== 'number' || gameWsState.ws.readyState === 1);
  if (socketReady && gameWsState.token === cleanToken) {
    return gameWsState.ws;
  }
  if (gameWsState.ws && gameWsState.token !== cleanToken) {
    closePersistentGameSocket('token_changed');
  }
  if (gameWsState.connectingPromise && gameWsState.token === cleanToken) {
    return gameWsState.connectingPromise;
  }
  if (typeof WebSocket !== 'function') {
    throw new Error('Máy chủ chưa hỗ trợ kết nối tìm kiếm game.');
  }

  gameWsState.token = cleanToken;
  const connectJob = new Promise((resolve, reject) => {
    let settled = false;
    const wsUrl = buildHoanNguyenWsUrl(cleanToken, 'seller-fruit-coin-orders');
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      gameWsState.connectingPromise = null;
      return reject(new Error('Không thể kết nối máy chủ tìm kiếm game.'));
    }
    gameWsState.ws = ws;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (gameWsState.ws === ws) closePersistentGameSocket('connect_timeout');
      reject(new Error('Kết nối máy chủ tìm kiếm game quá thời gian chờ.'));
    }, GAME_WS_CONNECT_TIMEOUT_MS);
    connectTimer?.unref?.();

    ws.onopen = () => {
      if (gameWsState.ws !== ws) return;
      clearTimeout(connectTimer);
      gameWsState.open = true;
      gameWsState.connectingPromise = null;
      upstreamLookupQuota.wsConnected = true;
      if (typeof setInterval === 'function' && !gameWsState.pingTimer) {
        gameWsState.pingTimer = setInterval(() => {
          if (gameWsState.ws === ws && gameWsState.open) {
            try { ws.send(JSON.stringify({ type: 'ping' })); } catch { }
          }
        }, GAME_WS_PING_MS);
        gameWsState.pingTimer?.unref?.();
      }
      if (!settled) {
        settled = true;
        resolve(ws);
      }
      pumpNextSearchOnSocket();
    };

    ws.onmessage = (ev) => {
      if (gameWsState.ws !== ws) return;
      handleGameWsMessage(ev.data);
    };

    const handleDrop = () => {
      clearTimeout(connectTimer);
      if (gameWsState.ws === ws) {
        clearGameWsTimers();
        gameWsState.ws = null;
        gameWsState.open = false;
        gameWsState.connectingPromise = null;
        upstreamLookupQuota.wsConnected = false;
        failAllPendingGameWs(new Error('Kết nối máy chủ tìm kiếm game bị gián đoạn.'));
      }
      if (!settled) {
        settled = true;
        reject(new Error('Không thể kết nối máy chủ tìm kiếm game.'));
      }
    };
    ws.onerror = handleDrop;
    ws.onclose = handleDrop;
  });

  gameWsState.connectingPromise = connectJob;
  return connectJob;
}

async function probeUpstreamLookupQuota(timeoutMs = 5000, { forceReconnect = true, waitForClients = false } = {}) {
  const token = await getWsAuthToken(Math.min(3000, timeoutMs));
  const prevUpdated = upstreamLookupQuota.updatedAt;
  if (forceReconnect && gameWsState.ws && gameWsState.open && !hasPendingGameWsWork()) {
    // Brief reconnect gets a fresh connected.quota frame at 0 quota cost
    closePersistentGameSocket('quota_probe');
  }
  const waitConnected = new Promise((resolve) => {
    const timer = setTimeout(() => {
      const idx = gameWsState.connectedWaiters.findIndex(w => w.resolve === resolve);
      if (idx >= 0) gameWsState.connectedWaiters.splice(idx, 1);
      resolve(false);
    }, timeoutMs);
    timer?.unref?.();
    gameWsState.connectedWaiters.push({ resolve, timer });
  });
  const waitClients = waitForClients ? new Promise((resolve) => {
    const timer = setTimeout(() => {
      const idx = gameWsState.clientsWaiters.findIndex(w => w.resolve === resolve);
      if (idx >= 0) gameWsState.clientsWaiters.splice(idx, 1);
      resolve(false);
    }, Math.min(timeoutMs, 1500));
    timer?.unref?.();
    gameWsState.clientsWaiters.push({ resolve, timer });
  }) : Promise.resolve(true);

  await ensurePersistentGameSocket(token);
  await waitConnected;
  if (waitForClients && lastWsClientStatus.availableClients === null) {
    await waitClients;
  } else {
    // Clean up unused client waiter if already resolved
    await Promise.race([waitClients, new Promise(r => setTimeout(r, 80).unref?.())]);
  }
  scheduleGameWsIdleClose();
  if (!upstreamLookupQuota.updatedAt && prevUpdated) upstreamLookupQuota.updatedAt = prevUpdated;
  return getUpstreamLookupQuotaSnapshot();
}

async function checkGameClientsByWebSocket(timeoutMs = 4000) {
  const snap = await probeUpstreamLookupQuota(timeoutMs, { forceReconnect: true, waitForClients: true });
  return {
    connected: true,
    availableClients: snap.availableClients ?? lastWsClientStatus.availableClients,
    quota: getPublicWsQuota(),
    checkedAt: new Date().toISOString(),
  };
}

async function withWsSlot(userId, fn) {
  const uid = String(userId || 'anon');
  const cur = activeWsByUser.get(uid) || 0;
  if (cur >= MAX_WS_PER_USER || activeWsTotal >= MAX_WS_GLOBAL) {
    throw Object.assign(new Error('Đang có quá nhiều lượt tìm kiếm đồng thời. Vui lòng đợi vài giây rồi thử lại.'), { status: 429 });
  }
  activeWsTotal += 1;
  activeWsByUser.set(uid, cur + 1);
  try {
    return await fn();
  } finally {
    activeWsTotal = Math.max(0, activeWsTotal - 1);
    const next = (activeWsByUser.get(uid) || 1) - 1;
    if (next <= 0) activeWsByUser.delete(uid);
    else activeWsByUser.set(uid, next);
  }
}

async function runSingleProfileSearchWs(cleanNick, userId, token, timeoutMs) {
  const now = Date.now();
  if (upstreamLookupQuota.known && !upstreamLookupQuota.unlimited &&
    upstreamLookupQuota.searchRemaining === 0 && upstreamLookupQuota.searchResetAt > now) {
    throw makeLookupQuotaError('search', Math.ceil((upstreamLookupQuota.searchResetAt - now) / 1000));
  }
  await ensurePersistentGameSocket(token);
  if (gameWsState.idleTimer) {
    clearTimeout(gameWsState.idleTimer);
    gameWsState.idleTimer = null;
  }
  const reqToken = String(++wsSearchSeq);
  const payload = {
    type: 'profile_search',
    search_nickname: cleanNick,
    search_token: reqToken,
    user_id: userId,
  };
  return new Promise((resolve, reject) => {
    const entry = { payload, searchToken: reqToken, settled: false, resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      entry.settled = true;
      if (gameWsState.activeSearch === entry) {
        gameWsState.activeSearch = null;
        pumpNextSearchOnSocket();
      } else {
        const idx = gameWsState.searchQueue.indexOf(entry);
        if (idx >= 0) gameWsState.searchQueue.splice(idx, 1);
      }
      reject(new Error('Tìm kiếm nhân vật quá thời gian chờ, vui lòng thử lại.'));
    }, timeoutMs);
    entry.timer?.unref?.();
    gameWsState.searchQueue.push(entry);
    pumpNextSearchOnSocket();
  });
}

async function searchInGameByWebSocket(nickname, timeoutMs = 6000) {
  const cleanNick = sanitizeSearchNickname(nickname);
  if (!cleanNick) throw new Error('Vui lòng nhập tên nhân vật hợp lệ.');
  await loginToHoanNguyen(false, 4000);
  if (!db.settings.hoanNguyen.user?.id) await loginToHoanNguyen(true, 4000);
  const userId = db.settings.hoanNguyen.user?.id;
  if (!userId) throw new Error('Nguồn chưa xác nhận tài khoản tìm kiếm. Liên hệ admin.');

  const prevToken = String(db.settings.hoanNguyen.token || '').trim();
  try {
    return await runSingleProfileSearchWs(cleanNick, userId, prevToken, timeoutMs);
  } catch (err) {
    if (isWsSearchQuotaError(err) && !upstreamStatus.connected && db.settings.hoanNguyen.email && db.settings.hoanNguyen.password) {
      try {
        const refreshedToken = String(await loginToHoanNguyen(true, 4000) || '').trim();
        if (refreshedToken && refreshedToken !== prevToken) {
          closePersistentGameSocket('token_refreshed');
          upstreamLookupQuota.searchResetAt = 0;
          upstreamLookupQuota.searchRemaining = null;
          const freshUserId = db.settings.hoanNguyen.user?.id || userId;
          return await runSingleProfileSearchWs(cleanNick, freshUserId, refreshedToken, timeoutMs);
        }
      } catch { }
    }
    throw err;
  }
}

async function requestProfileDetailByWebSocket(suid, timeoutMs = 3500) {
  const now = Date.now();
  if (upstreamLookupQuota.known && !upstreamLookupQuota.unlimited &&
    upstreamLookupQuota.detailRemaining === 0 && upstreamLookupQuota.detailResetAt > now) {
    throw makeLookupQuotaError('detail', Math.ceil((upstreamLookupQuota.detailResetAt - now) / 1000));
  }
  const token = await getWsAuthToken(Math.min(2500, timeoutMs));
  const ws = await ensurePersistentGameSocket(token);
  if (gameWsState.idleTimer) {
    clearTimeout(gameWsState.idleTimer);
    gameWsState.idleTimer = null;
  }
  const key = String(suid);
  const userId = db?.settings?.hoanNguyen?.user?.id;
  const payload = {
    type: 'request_profile',
    suid: key,
    ...(userId ? { user_id: userId } : {}),
  };
  return new Promise((resolve, reject) => {
    const entry = { suid: key, settled: false, resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      entry.settled = true;
      const set = gameWsState.pendingDetails.get(key);
      if (set) {
        set.delete(entry);
        if (set.size === 0) gameWsState.pendingDetails.delete(key);
      }
      scheduleGameWsIdleClose();
      reject(new Error('Không nhận được chi tiết hồ sơ từ máy chủ game'));
    }, timeoutMs);
    entry.timer?.unref?.();

    let set = gameWsState.pendingDetails.get(key);
    const alreadyInFlight = Boolean(set && set.size > 0);
    if (!set) {
      set = new Set();
      gameWsState.pendingDetails.set(key, set);
    }
    set.add(entry);
    if (!alreadyInFlight) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        clearTimeout(entry.timer);
        set.delete(entry);
        if (set.size === 0) gameWsState.pendingDetails.delete(key);
        entry.settled = true;
        reject(new Error('Lỗi kết nối khi lấy chi tiết hồ sơ'));
      }
    }
  });
}

async function cachedSearchInGame(userOrId, nickname, timeoutMs = 6000, { req = null, isTool = false } = {}) {
  const userId = typeof userOrId === 'object' ? userOrId?.id : userOrId;
  const actor = req?.user || (typeof userOrId === 'object' ? userOrId : null);
  const cleanNick = sanitizeSearchNickname(nickname);
  const key = cleanNick.toLowerCase();
  const now = Date.now();
  const cached = wsProfileSearchCache.get(key);
  if (cached && cached.until > now) {
    lookupCacheStats.searchHits += 1;
    return { profiles: cached.profiles.map(p => ({ ...p })), cached: true, fallbackSource: null };
  }

  let inflight = wsProfileSearchInflight.get(key);
  if (inflight) {
    lookupCacheStats.searchHits += 1;
  } else {
    if (isTool) enforceToolLookupGuard(req || { user: actor }, 'search');
    lookupCacheStats.searchMisses += 1;
    recordCtvWsQuotaUsage(actor, 'search');
    inflight = withWsSlot(userId, () => searchInGameByWebSocket(cleanNick, timeoutMs))
      .then((rawProfiles) => {
        const list = Array.isArray(rawProfiles) ? rawProfiles.slice(0, 100) : [];
        const ts = Date.now();
        pruneBoundedMap(wsProfileSearchCache, WS_SEARCH_CACHE_MAX, (v, t) => !v || v.staleUntil <= t);
        wsProfileSearchCache.set(key, {
          profiles: list,
          cachedAt: ts,
          until: ts + (list.length > 0 ? WS_SEARCH_FRESH_TTL_MS : WS_SEARCH_EMPTY_TTL_MS),
          staleUntil: ts + (list.length > 0 ? WS_SEARCH_STALE_TTL_MS : WS_SEARCH_EMPTY_TTL_MS),
        });
        return list;
      })
      .finally(() => {
        wsProfileSearchInflight.delete(key);
      });
    wsProfileSearchInflight.set(key, inflight);
  }

  try {
    const profiles = await inflight;
    return { profiles: profiles.map(p => ({ ...p })), cached: false, fallbackSource: null };
  } catch (err) {
    if (isWsSearchQuotaError(err) && cached && cached.staleUntil > Date.now() && cached.profiles.length > 0) {
      return { profiles: cached.profiles.map(p => ({ ...p })), cached: true, fallbackSource: 'recent_cache' };
    }
    throw err;
  }
}

async function cachedRequestProfileDetail(userOrId, suid, timeoutMs = 3500, { req = null, isTool = false } = {}) {
  const userId = typeof userOrId === 'object' ? userOrId?.id : userOrId;
  const actor = req?.user || (typeof userOrId === 'object' ? userOrId : null);
  const key = String(suid || '').trim();
  if (!key) throw new Error('SUID không hợp lệ.');
  const now = Date.now();
  const cached = wsProfileDetailCache.get(key);
  if (cached && cached.until > now) {
    lookupCacheStats.detailHits += 1;
    return cached.detail;
  }
  let inflight = wsProfileDetailInflight.get(key);
  if (inflight) {
    lookupCacheStats.detailHits += 1;
    return inflight;
  }
  if (isTool) enforceToolLookupGuard(req || { user: actor }, 'detail');
  lookupCacheStats.detailMisses += 1;
  recordCtvWsQuotaUsage(actor, 'detail');
  inflight = withWsSlot(userId, () => requestProfileDetailByWebSocket(key, timeoutMs))
    .then((detail) => {
      if (detail) {
        const ts = Date.now();
        pruneBoundedMap(wsProfileDetailCache, WS_DETAIL_CACHE_MAX, (v, t) => !v || v.until <= t);
        wsProfileDetailCache.set(key, { detail, cachedAt: ts, until: ts + WS_DETAIL_FRESH_TTL_MS });
      }
      return detail;
    })
    .finally(() => {
      wsProfileDetailInflight.delete(key);
    });
  wsProfileDetailInflight.set(key, inflight);
  return inflight;
}

function sendLookupError(req, res, err, fallbackMsg, defaultStatus = 400) {
  if (err?.status === 429) {
    const retryAfterSec = Math.max(1, Math.ceil(Number(err.retryAfterSec) || 60));
    res.setHeader('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      success: false,
      code: err.code || 'UPSTREAM_LOOKUP_QUOTA',
      quotaKind: err.quotaKind || null,
      retryAfterSec,
      quota: getPublicWsQuota(),
      message: err.message || fallbackMsg,
    });
  }
  const status = err?.status === 503 ? 503 : (err?.status === 404 ? 404 : defaultStatus);
  return res.status(status).json({
    success: false,
    ...(err?.code ? { code: err.code } : {}),
    quota: getPublicWsQuota(),
    message: publicError(req, err, fallbackMsg),
  });
}

function normalizeRoleIdOrSuidInput(raw) {
  const trimmed = sanitizeSearchNickname(raw);
  if (!trimmed || trimmed.length > 80) return null;
  if (SUID_STRICT_RE.test(trimmed)) {
    const encoded = encodeSuidToRoleId(trimmed);
    return encoded ? { roleId: encoded, suid: trimmed, inputKind: 'suid' } : null;
  }
  if (ROLE_ID_DELIMITED_RE.test(trimmed) || ROLE_ID_COMPACT_RE.test(trimmed)) {
    const decodedSuid = decodeRoleIdToSuid(trimmed);
    if (decodedSuid) {
      const canonical = encodeSuidToRoleId(decodedSuid);
      if (canonical) return { roleId: canonical, suid: decodedSuid, inputKind: 'role_id' };
    }
  }
  if (/^[\w-]{3,80}$/.test(trimmed)) {
    return { roleId: trimmed, suid: null, inputKind: 'legacy_role_id' };
  }
  return null;
}

async function resolveCustomerByRoleIdOrSuid(rawInput) {
  const parsed = normalizeRoleIdOrSuidInput(rawInput);
  if (!parsed) {
    const err = new Error('Vui lòng nhập đúng Role ID (VD: TL6Z-TS9L-LMYY) hoặc SUID (15-20 chữ số).');
    err.status = 400;
    throw err;
  }
  const r = await hnApiCall('/api/customers/resolve-by-role-id', 'POST', {
    role_id: parsed.roleId,
  }, true, 5500);
  const cust = r?.data;
  if (!cust?.id) {
    const err = new Error('Role ID hoặc SUID không hợp lệ hoặc không tìm thấy.');
    err.status = 404;
    throw err;
  }
  const suid = String(cust.suid || parsed.suid || '').trim();
  const canonicalRoleId = String(cust.role_id || (suid ? encodeSuidToRoleId(suid) : '') || parsed.roleId).trim();
  const cachedDet = suid ? wsProfileDetailCache.get(suid) : null;
  const cachedNick = cachedDet?.detail?.Profile?.Nickname || cachedDet?.detail?.Nickname || '';
  return {
    customerId: Number(cust.id),
    gameProfileId: null,
    nickname: String(cust.nickname || cachedNick || `Role ID: ${canonicalRoleId}`).slice(0, 100),
    suid,
    roleId: canonicalRoleId,
  };
}

// Strict exact-match fallback ONLY used when HoanNguyen WS profile_search quota is exhausted.
// Never returns partial matches or enumerates unrelated customers.
async function lookupExactCustomerFallback(cleanNick, user) {
  const targetLower = cleanNick.toLowerCase();
  const matchesBySuid = new Map();

  try {
    const qs = new URLSearchParams({ q: cleanNick, per_page: '10' });
    const r = await hnApiCall(`/api/customers?${qs.toString()}`, 'GET', null, true, 4500);
    const rows = Array.isArray(r?.data?.data) ? r.data.data : [];
    for (const c of rows) {
      const nick = String(c?.nickname || '').trim();
      const suid = String(c?.suid || '').trim();
      if (!nick || !suid) continue;
      if (nick.toLowerCase() !== targetLower) continue;
      if (!matchesBySuid.has(suid)) {
        matchesBySuid.set(suid, {
          suid,
          Nickname: nick.slice(0, 100),
          Region: 'vn1',
          RegionName: '',
          AchievementLevel: 0,
          PhotoUrl: null,
          PhotoID: 0,
          FriendStatusType: 0,
          Online_Status: '',
          LastLogin: '',
        });
      }
      if (matchesBySuid.size >= 3) break;
    }
  } catch { }

  // Also check user's own local orders for an exact nickname match if not already found
  if (matchesBySuid.size === 0 && Array.isArray(db?.localOrders)) {
    const isAdmin = user?.role === 'admin';
    for (const o of db.localOrders) {
      if (!isAdmin && o?.placedBy?.id !== user?.id) continue;
      const nick = String(o?.customer?.nickname || '').trim();
      const suid = String(o?.customer?.suid || '').trim();
      if (!nick || !suid || !/^\d{1,20}$/.test(suid)) continue;
      if (nick.toLowerCase() !== targetLower) continue;
      if (!matchesBySuid.has(suid)) {
        matchesBySuid.set(suid, {
          suid,
          Nickname: nick.slice(0, 100),
          Region: 'vn1',
          RegionName: '',
          AchievementLevel: 0,
          PhotoUrl: null,
          PhotoID: 0,
          FriendStatusType: 0,
          Online_Status: '',
          LastLogin: '',
        });
      }
      if (matchesBySuid.size >= 3) break;
    }
  }

  const results = [...matchesBySuid.values()];
  if (results.length === 0) return [];

  // Enrich with live profile detail when detail quota is available (separate ~80/hr bucket)
  const canTryDetail = upstreamLookupQuota.unlimited || upstreamLookupQuota.detailRemaining === null || upstreamLookupQuota.detailRemaining > 0;
  if (canTryDetail) {
    await Promise.all(results.map(async (item) => {
      try {
        const detail = await cachedRequestProfileDetail(user, item.suid, 2500, { isTool: false });
        const prof = detail?.Profile || detail;
        if (prof) {
          if (prof.Nickname) item.Nickname = String(prof.Nickname).slice(0, 100);
          if (prof.Region) item.Region = String(prof.Region);
          item.RegionName = resolveRegionName(item.Region, prof.RegionName);
          if (prof.AchievementLevel != null) item.AchievementLevel = Math.max(0, Number(prof.AchievementLevel) || 0);
          if (typeof prof.PhotoUrl === 'string' && /^https:\/\//i.test(prof.PhotoUrl)) item.PhotoUrl = prof.PhotoUrl;
          if (prof.PhotoID != null) item.PhotoID = Number(prof.PhotoID) || 0;
          if (prof.MyProfileUrlIdx != null) item.MyProfileUrlIdx = Number(prof.MyProfileUrlIdx) || 0;
          if (prof.IntroStr) item.IntroStr = String(prof.IntroStr).slice(0, 300);
          if (prof.Online_Status) item.Online_Status = String(prof.Online_Status);
          if (prof.Is_Online != null) item.Is_Online = Boolean(prof.Is_Online);
          if (prof.LastLogin) item.LastLogin = String(prof.LastLogin);
        }
      } catch { }
    }));
  }

  return results;
}

function getRecentCustomersForUser(user, query = '') {
  if (!user?.id) return [];
  const isAdmin = user.role === 'admin';
  const now = Date.now();
  const qLower = String(query || '').trim().toLowerCase();
  const compactQ = qLower.replace(/[-\s]/g, '');
  const byId = new Map();

  const upsertEntry = (c, ts = 0, { fromOrder = false } = {}) => {
    const cid = Number(c?.customerId || 0);
    if (!Number.isSafeInteger(cid) || cid <= 0) return;
    const suid = String(c?.suid || '').trim();
    const roleId = String(c?.roleId || (suid ? encodeSuidToRoleId(suid) : '') || '').trim();
    const nickname = String(c?.nickname || (roleId ? `Role ID: ${roleId}` : `Khách #${cid}`)).slice(0, 100);
    if (!nickname || nickname === 'Chưa gán khách') return;
    const existing = byId.get(cid);
    if (existing) {
      if (fromOrder) existing.orderCount += 1;
      if (!existing.suid && suid) existing.suid = suid;
      if (!existing.roleId && roleId) existing.roleId = roleId;
      if (!existing.region && c?.region) existing.region = String(c.region).slice(0, 64);
      if (!existing.photoUrl && c?.photoUrl) existing.photoUrl = c.photoUrl;
      if (ts && (!existing._ts || ts > existing._ts)) {
        existing._ts = ts;
        existing.lastUsedAt = new Date(ts).toISOString();
      }
      return;
    }
    byId.set(cid, {
      customerId: cid,
      gameProfileId: c?.gameProfileId ? Number(c.gameProfileId) : null,
      nickname,
      suid,
      roleId,
      region: c?.region ? String(c.region).slice(0, 64) : '',
      photoUrl: c?.photoUrl || null,
      lastUsedAt: ts ? new Date(ts).toISOString() : null,
      orderCount: fromOrder ? 1 : 0,
      _ts: ts || 0,
    });
  };

  // 1. This user's active in-session selections first (most recent)
  const prefix = `${user.id}:`;
  const chosenList = [];
  for (const [key, entry] of chosenCustomers) {
    if (!key.startsWith(prefix) || !entry || entry.until <= now) continue;
    chosenList.push(entry);
  }
  chosenList.sort((a, b) => (b.until || 0) - (a.until || 0));
  for (const entry of chosenList) {
    upsertEntry(entry.customer, (entry.until || now) - 30 * 60000, { fromOrder: false });
  }

  // 2. Customers from THIS user's own past orders (strict CTV isolation!)
  if (Array.isArray(db?.localOrders)) {
    const ownedOrders = db.localOrders
      .filter(o => o && (isAdmin || o?.placedBy?.id === user.id) && Number(o?.customer?.customerId || 0) > 0)
      .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    for (const o of ownedOrders) {
      const ts = o?.createdAt ? Date.parse(o.createdAt) : 0;
      upsertEntry(o.customer, Number.isFinite(ts) ? ts : 0, { fromOrder: true });
    }
  }

  let list = [...byId.values()].sort((a, b) => (b._ts || 0) - (a._ts || 0));
  if (qLower) {
    list = list.filter(c =>
      c.nickname.toLowerCase().includes(qLower) ||
      (c.suid && c.suid.toLowerCase().includes(qLower)) ||
      (c.roleId && (c.roleId.toLowerCase().includes(qLower) || c.roleId.replace(/[-\s]/g, '').toLowerCase().includes(compactQ)))
    );
  }
  return list.slice(0, 20).map(({ _ts, ...rest }) => rest);
}

// ============================================================================
// AUTH & STRICT WALLET ENFORCEMENT MIDDLEWARE
// ============================================================================
function getAuthSession(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token || !db.sessions[token]) return null;
  const sessionData = db.sessions[token];
  if (isSessionExpired(sessionData)) return null;
  const userId = sessionData.userId;
  const user = db.users.find((u) => u.id === userId);
  if (!user || user.isLocked) return null;
  return { token, sessionData, user };
}

function getAuthUser(req) {
  return getAuthSession(req)?.user || null;
}

const MAINTENANCE_MESSAGE = 'Hệ thống ebongiu đang bảo trì';

function isMaintenanceActive() {
  return Boolean(db?.settings?.maintenanceMode);
}

function touchUserLastSeen(user) {
  if (!user) return;
  const now = Date.now();
  const prev = user.lastSeenAt ? Date.parse(user.lastSeenAt) : 0;
  if (!Number.isFinite(prev) || now - prev >= 60000) {
    user.lastSeenAt = new Date(now).toISOString();
  }
}

function requireAuth(req, res, next) {
  const user = getAuthUser(req);
  if (!user) {
    return res.status(401).json({
      success: false,
      message: 'Vui lòng đăng nhập tài khoản để tiếp tục.',
    });
  }
  if (user.role !== 'admin' && isMaintenanceActive()) {
    return res.status(503).json({
      success: false,
      code: 'MAINTENANCE',
      maintenance: true,
      message: MAINTENANCE_MESSAGE,
    });
  }
  if (user.role !== 'admin') {
    const manualBlock = getManualIpBlockEntry(getClientIp(req));
    if (manualBlock) {
      return res.status(403).json({
        success: false,
        code: 'IP_BLOCKED',
        message: 'Địa chỉ IP này hiện đang bị quản trị viên chặn truy cập.',
      });
    }
  }
  req.user = user;
  touchUserLastSeen(user);
  req.clientInfo = classifyClientInfo(req);
  if (user.role === 'ctv') trackCtvClientPresence(user, req.clientInfo, req);
  next();
}

function requireAdmin(req, res, next) {
  const user = getAuthUser(req);
  if (user) req.user = user;
  if (!user || user.role !== 'admin') {
    return res.status(403).json({
      success: false,
      message: 'Chỉ Quản trị viên (Admin) mới có quyền truy cập mục này.',
    });
  }
  req.user = user;
  next();
}

function sanitizeUser(u) {
  const { id, username, email, name, phone, role, balance, isLocked, createdAt, lastSeenAt, archivedAt } = u;
  return { id, username, email, name, phone, role, balance, isLocked, createdAt, lastSeenAt, archivedAt };
}

function getPendingReviewSummary(userId) {
  let pendingReviewCount = 0;
  let uncertainIntentCount = 0;
  let priceReviewCount = 0;
  for (const intent of db?.orderIntents || []) {
    if (intent.userId !== userId) continue;
    const isUncertain = intent.status === 'uncertain';
    const isPriceReview = Boolean(intent.requiresReview) && !isUncertain;
    if (isUncertain || isPriceReview) {
      pendingReviewCount += 1;
      if (isUncertain) uncertainIntentCount += 1;
      else priceReviewCount += 1;
    }
  }
  return { pendingReviewCount, uncertainIntentCount, priceReviewCount };
}

// ============================================================================
// PLAY TOGETHER ASSET PROXY (SERVER-SIDE CACHED + ANTI-AMPLIFICATION SHIELD!)
// ============================================================================
const assetProxyCache = new Map();
let assetProxyBytes = 0;
const ASSET_PROXY_MAX_ENTRIES = 300;
const ASSET_PROXY_MAX_BYTES = 12 * 1024 * 1024;
const assetProxyMissCache = new Map();
const assetProxyPending = new Map();
let activeAssetFetches = 0;
const MAX_CONCURRENT_ASSET_FETCHES = 6;
const SAFE_ASSET_PATH = /^\/assets\/playtogether\/images\/[A-Za-z0-9_./-]+\.png$/;

function cacheAssetProxyBuffer(assetPath, buf) {
  while (
    assetProxyCache.size >= ASSET_PROXY_MAX_ENTRIES ||
    (assetProxyBytes + buf.length > ASSET_PROXY_MAX_BYTES && assetProxyCache.size > 0)
  ) {
    const oldestKey = assetProxyCache.keys().next().value;
    const oldestEntry = assetProxyCache.get(oldestKey);
    assetProxyCache.delete(oldestKey);
    assetProxyBytes = Math.max(0, assetProxyBytes - (oldestEntry?.buf?.length || 0));
  }
  const etag = `"${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}"`;
  const entry = { buf, etag };
  assetProxyCache.set(assetPath, entry);
  assetProxyBytes += buf.length;
  return entry;
}

function cacheAssetMiss(assetPath) {
  const now = Date.now();
  if (assetProxyMissCache.size >= 2000) {
    let checked = 0;
    for (const [k, until] of assetProxyMissCache) {
      if (now >= until || assetProxyMissCache.size >= 2000) assetProxyMissCache.delete(k);
      checked += 1;
      if (assetProxyMissCache.size < 2000 || checked >= 8) break;
    }
  }
  assetProxyMissCache.set(assetPath, now + 5 * 60 * 1000);
}

function sendProxyPng(req, res, entry) {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.setHeader('ETag', entry.etag);
  if (req.headers['if-none-match'] === entry.etag) {
    return res.status(304).end();
  }
  if (!hasValidSession(req)) {
    const egress = consumeUnauthEgress(entry.buf.length);
    if (!egress.allowed) {
      res.setHeader('Retry-After', String(egress.retryAfterSec));
      return res.status(429).end();
    }
  }
  return res.send(entry.buf);
}

app.get('/assets/playtogether/*', async (req, res) => {
  const assetPath = req.path;
  if (!SAFE_ASSET_PATH.test(assetPath) || assetPath.includes('..') || assetPath.length > 220) {
    return res.status(404).end();
  }
  const cached = assetProxyCache.get(assetPath);
  if (cached) {
    return sendProxyPng(req, res, cached);
  }
  const missUntil = assetProxyMissCache.get(assetPath);
  if (missUntil && Date.now() < missUntil) {
    return res.status(404).end();
  }
  const ip = getClientIp(req);
  const missLimit = assetMissIpLimiter.hit(ip, 60000, 30);
  if (!missLimit.allowed) {
    res.setHeader('Retry-After', String(missLimit.retryAfterSec));
    return res.status(429).end();
  }
  try {
    let pending = assetProxyPending.get(assetPath);
    if (!pending) {
      if (activeAssetFetches >= MAX_CONCURRENT_ASSET_FETCHES) {
        return res.status(503).end();
      }
      activeAssetFetches += 1;
      pending = (async () => {
        try {
          const baseUrl = db.settings.hoanNguyen?.baseUrl || 'https://hoannguyenplaytogether.com';
          const upstream = await fetch(`${baseUrl}${assetPath}`, { signal: AbortSignal.timeout(5000) });
          if (!upstream.ok) {
            cacheAssetMiss(assetPath);
            return null;
          }
          const buf = Buffer.from(await upstream.arrayBuffer());
          const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
          if (!isPng || buf.length > 512 * 1024) {
            cacheAssetMiss(assetPath);
            return null;
          }
          return cacheAssetProxyBuffer(assetPath, buf);
        } catch {
          return null;
        } finally {
          activeAssetFetches = Math.max(0, activeAssetFetches - 1);
          assetProxyPending.delete(assetPath);
        }
      })();
      assetProxyPending.set(assetPath, pending);
    }
    const entry = await pending;
    if (!entry) return res.status(404).end();
    return sendProxyPng(req, res, entry);
  } catch {
    res.status(404).end();
  }
});

// ============================================================================
// AUTH & PING ENDPOINTS (/api/health is mounted at top of app for zero-delay probes)
// ============================================================================
app.get('/api/ping', (req, res) => {
  res.json({
    ok: true,
    maintenance: isMaintenanceActive(),
    pricingVersion: settingsVersion,
    updateVersion: Number(db?.settings?.clientUpdateVersion || 0),
    assetVersion: getAssetBuildVersion(),
    ts: Date.now(),
  });
});

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  req.auditUser = { id: 'anonymous', name: 'Đăng nhập chưa xác thực', role: 'unauthenticated' };
  const clientInfo = classifyClientInfo(req);
  req.clientInfo = clientInfo;
  const ip = clientInfo.ip;

  const { identifier, email, username, password } = req.body || {};
  const loginKey = String(identifier || email || username || '').trim().toLowerCase();
  const pwd = String(password || '');

  const ipBlock = getIpBlockEntry(ip);
  if (ipBlock) {
    req.skipDbSave = true;
    req.ramOnlyAudit = true;
    req.auditDetails = {
      username: loginKey || undefined,
      loginOutcome: 'ip_blocked',
      blockMode: ipBlock.mode,
      blockReason: ipBlock.reason,
      ...(Array.isArray(ipBlock.usernames) && ipBlock.usernames.length > 0 ? { attemptedUsernames: ipBlock.usernames } : {}),
    };
    if (ipBlock.mode === 'manual') {
      return res.status(403).json({
        success: false,
        code: 'IP_BLOCKED',
        message: 'Địa chỉ IP này đang bị quản trị viên chặn đăng nhập.',
      });
    }
    const minsLeft = Math.max(1, Math.ceil((ipBlock.expiresAt - Date.now()) / 60000));
    return res.status(429).json({
      success: false,
      code: 'LOGIN_IP_BLOCKED',
      message: `Địa chỉ IP này đang bị tạm khóa đăng nhập (còn khoảng ${minsLeft} phút) do có dấu hiệu dò mật khẩu bất thường.`,
    });
  }

  const ipLimit = checkLoginRateLimit(ip);
  if (!ipLimit.allowed) {
    req.skipDbSave = true;
    req.ramOnlyAudit = true;
    req.auditDetails = { username: loginKey || undefined, loginOutcome: 'rate_limited' };
    recordAbuseStrike(ip, 4);
    return sendRateLimited(res, ipLimit.retryAfterSec, 'Bạn đã thử đăng nhập quá nhiều lần. Vui lòng đợi 1 phút rồi thử lại.');
  }

  if (!loginKey || loginKey.length > 254 || !pwd || pwd.length > 128 || !storageHealthy) {
    req.skipDbSave = true;
    req.ramOnlyAudit = true;
    if (storageHealthy && clientInfo.clientKind === 'script') {
      const ipCheck = recordIpLoginFailure(ip, { username: loginKey || '(rỗng)', isScript: true, isAdmin: false });
      req.auditDetails = {
        username: loginKey || undefined,
        loginOutcome: 'wrong_password',
        ...(ipCheck.distinctUsernames.length > 0 ? { attemptedUsernames: ipCheck.distinctUsernames } : {}),
        ...(ipCheck.autoBlocked ? { autoBlocked: true, blockMode: 'auto', blockReason: ipCheck.blockReason } : {}),
      };
    }
    return res.status(storageHealthy ? 401 : 503).json({ success: false, message: 'Không thể đăng nhập. Kiểm tra thông tin hoặc liên hệ admin.' });
  }

  // Account-level brute-force protection BEFORE running CPU-heavy scrypt (stops distributed botnets)
  const acctFailures = loginAccountFailures.peek(loginKey);
  if (acctFailures && acctFailures.count >= 10) {
    req.skipDbSave = true;
    req.ramOnlyAudit = true;
    const throttledUser = db.users.find(
      (u) => u.email?.toLowerCase() === loginKey || u.username?.toLowerCase() === loginKey
    );
    if (throttledUser) {
      req.auditUser = { id: throttledUser.id, name: throttledUser.name, role: throttledUser.role };
    }
    req.auditDetails = { username: throttledUser?.username || loginKey, loginOutcome: 'rate_limited' };
    const retryAfterSec = Math.max(1, Math.ceil((acctFailures.resetAt - Date.now()) / 1000));
    return sendRateLimited(res, retryAfterSec, 'Tài khoản tạm bị khóa đăng nhập do nhập sai quá nhiều lần. Vui lòng thử lại sau ít phút.');
  }

  const user = db.users.find(
    (u) => u.email?.toLowerCase() === loginKey || u.username?.toLowerCase() === loginKey
  );

  if (!user || !(await verifyPasswordAsync(pwd, user.password)) || !db.users.includes(user)) {
    req.skipDbSave = true;
    loginAccountFailures.hit(loginKey, 10 * 60 * 1000, 10);
    recordAbuseStrike(ip, 2);
    const ipCheck = recordIpLoginFailure(ip, {
      username: user?.username || loginKey,
      isScript: clientInfo.clientKind === 'script',
      isAdmin: user?.role === 'admin',
    });
    if (user) {
      req.auditUser = { id: user.id, name: user.name, role: user.role };
    }
    req.auditDetails = {
      username: user?.username || loginKey,
      loginOutcome: 'wrong_password',
      ...(ipCheck.distinctUsernames.length > 0 ? { attemptedUsernames: ipCheck.distinctUsernames } : {}),
      ...(ipCheck.autoBlocked ? { autoBlocked: true, blockMode: 'auto', blockReason: ipCheck.blockReason } : {}),
    };
    // Only record first 3 failed-login entries per IP/minute in db.auditLog so attackers cannot bloat it
    const auditAllowed = loginAuditThrottle.hit(ip, 60000, 3).allowed;
    if (!auditAllowed) {
      req.ramOnlyAudit = true;
    }
    if (user?.role === 'admin' && ADMIN_LOGIN_FAIL_DELAY_MS > 0 && !isLoopbackIp(ip)) {
      await new Promise(resolve => setTimeout(resolve, ADMIN_LOGIN_FAIL_DELAY_MS));
    }
    return res.status(401).json({
      success: false,
      message: 'Tài khoản hoặc mật khẩu không chính xác.',
    });
  }
  loginAccountFailures.clear(loginKey);

  if (user.isLocked) {
    req.skipDbSave = true;
    req.auditUser = { id: user.id, name: user.name, role: user.role };
    req.auditDetails = { username: user.username, loginOutcome: 'locked' };
    return res.status(403).json({
      success: false,
      message: 'Tài khoản của bạn đang tạm khóa. Vui lòng liên hệ Admin ebongiu.',
    });
  }

  if (user.role !== 'admin' && isMaintenanceActive()) {
    req.skipDbSave = true;
    req.auditUser = { id: user.id, name: user.name, role: user.role };
    req.auditDetails = { username: user.username, loginOutcome: 'maintenance' };
    return res.status(503).json({
      success: false,
      code: 'MAINTENANCE',
      maintenance: true,
      message: MAINTENANCE_MESSAGE,
    });
  }

  if (postgres) {
    const ready = await postgres.ready().catch(() => false);
    if (!ready || !storageHealthy) {
      if (!ready) {
        storageHealthy = false;
        storageFailureTransient = false;
      }
      req.skipDbSave = true;
      return res.status(503).json({ success: false, message: 'Kho dữ liệu tạm thời chưa sẵn sàng.' });
    }
  }

  const token = crypto.randomBytes(32).toString('hex');
  const nowMs = Date.now();
  const remember24h = Boolean(req.body?.remember24h);
  for (const [oldToken, session] of Object.entries(db.sessions)) {
    if (isSessionExpired(session, nowMs)) delete db.sessions[oldToken];
  }
  const ownSessions = Object.entries(db.sessions).filter(([, session]) => session.userId === user.id).sort((a, b) => a[1].createdAt - b[1].createdAt);
  while (ownSessions.length >= 5) delete db.sessions[ownSessions.shift()[0]];
  const sessionRecord = remember24h
    ? {
        userId: user.id,
        createdAt: nowMs,
        authVersion: AUTH_VERSION,
        remember24h: true,
        vnDay: getMonitorVnDayKey(nowMs),
        expiresAt: getEndOfVnDayTimestamp(nowMs),
      }
    : {
        userId: user.id,
        createdAt: nowMs,
        authVersion: AUTH_VERSION,
      };
  db.sessions[token] = sessionRecord;
  user.lastSeenAt = new Date(nowMs).toISOString();
  req.user = user;
  req.auditDetails = { username: user.username, remember24h };
  req.needsSave = true;

  res.json({
    success: true,
    message: 'Đăng nhập thành công',
    token,
    remember24h,
    sessionExpiresAt: sessionRecord.expiresAt || (nowMs + SESSION_TTL_MS),
    sessionVnDay: sessionRecord.vnDay || getMonitorVnDayKey(nowMs),
    updateVersion: Number(db?.settings?.clientUpdateVersion || 0),
    user: { ...sanitizeUser(user), pendingReviewCount: getPendingReviewSummary(user.id).pendingReviewCount },
  });
}));

app.get('/api/auth/me', (req, res) => {
  const auth = getAuthSession(req);
  const user = auth?.user || null;
  if (!user) {
    return res.status(401).json({ success: false, message: 'Chưa đăng nhập' });
  }
  if (user.role !== 'admin' && isMaintenanceActive()) {
    return res.status(503).json({
      success: false,
      code: 'MAINTENANCE',
      maintenance: true,
      message: MAINTENANCE_MESSAGE,
      user: sanitizeUser(user),
    });
  }
  if (user.role !== 'admin') {
    const manualBlock = getManualIpBlockEntry(getClientIp(req));
    if (manualBlock) {
      return res.status(403).json({
        success: false,
        code: 'IP_BLOCKED',
        message: 'Địa chỉ IP này hiện đang bị quản trị viên chặn truy cập.',
      });
    }
  }
  touchUserLastSeen(user);
  req.clientInfo = classifyClientInfo(req);
  if (user.role === 'ctv') trackCtvClientPresence(user, req.clientInfo, req);
  const sess = auth.sessionData;
  res.json({
    success: true,
    maintenance: isMaintenanceActive(),
    remember24h: Boolean(sess?.remember24h),
    sessionExpiresAt: Number.isFinite(sess?.expiresAt) ? sess.expiresAt : (Number(sess?.createdAt || Date.now()) + SESSION_TTL_MS),
    sessionVnDay: sess?.vnDay || getMonitorVnDayKey(Date.now()),
    updateVersion: Number(db?.settings?.clientUpdateVersion || 0),
    user: { ...sanitizeUser(user), pendingReviewCount: getPendingReviewSummary(user.id).pendingReviewCount },
  });
});

app.post('/api/auth/logout', asyncRoute(async (req, res) => {
  req.user = getAuthUser(req);
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (token && db.sessions[token]) {
    delete db.sessions[token];
    req.needsSave = true;
  }
  res.json({ success: true });
}));

// ============================================================================
// REALTIME CATALOG, SYSTEM STATUS & PROCESSING RATE SYNC
// - CTV passive browsing: 10 min cache (ultra-light, zero lag)
// - Admin passive browsing: 1 min cache
// - Pre-order / explicit refresh (?refresh=1) & order placement: ALWAYS live from HoanNguyen!
// ============================================================================
const CTV_CATALOG_FRESH_MS = 10 * 60 * 1000;   // 10 phút cho CTV xem thường
const ADMIN_CATALOG_FRESH_MS = 60 * 1000;      // 1 phút cho Admin

let settingsVersion = Date.now();
let catalogCache = {
  timestamp: 0,
  raw: null,
};
const catalogResponseCache = new Map();

const SETTINGS_KEYS_PATH =
  '/api/settings?keys=is_send_task,is_send_fruitorder,is_send_fruitorder_coin,is_send_fruitorder_fruit,is_send_farmgiftorder,is_send_mailgiftorder,is_send_guestbookorder,is_send_bufftimorder,is_send_buffluotxemorder,is_send_bufffanorder,is_send_buffbuocchanorder,is_send_buffsaoorder,is_send_weatherbufforder,min_coin_per_fruit,max_coin_for_fruit_order,max_fruits_per_customer_per_day,is_buff_sao_custom_quantity,is_buff_tim_custom_quantity';

function resolveSettingFlag(hnSettings, key, fallbackKey = null) {
  if (hnSettings && Object.prototype.hasOwnProperty.call(hnSettings, key) && hnSettings[key] !== undefined) {
    return enabled(hnSettings[key]);
  }
  if (fallbackKey && hnSettings && Object.prototype.hasOwnProperty.call(hnSettings, fallbackKey) && hnSettings[fallbackKey] !== undefined) {
    return enabled(hnSettings[fallbackKey]);
  }
  return false;
}

function computeSystemStatus(hnSettings) {
  const isSendTask = enabled(hnSettings?.is_send_task);
  const weatherAllowed = hnSettings?.is_send_weatherbufforder === undefined
    ? true
    : enabled(hnSettings.is_send_weatherbufforder);
  const fruitCoinActive = isSendTask && resolveSettingFlag(hnSettings, 'is_send_fruitorder_coin', 'is_send_fruitorder');
  const fruitByFruitActive = isSendTask && resolveSettingFlag(hnSettings, 'is_send_fruitorder_fruit', 'is_send_fruitorder');
  return {
    farm_gift: isSendTask && enabled(hnSettings?.is_send_farmgiftorder),
    mail_gift: isSendTask && enabled(hnSettings?.is_send_mailgiftorder),
    guestbook: isSendTask && enabled(hnSettings?.is_send_guestbookorder),
    buff_tim: isSendTask && enabled(hnSettings?.is_send_bufftimorder),
    buff_luot_xem: isSendTask && enabled(hnSettings?.is_send_buffluotxemorder),
    buff_fan: isSendTask && enabled(hnSettings?.is_send_bufffanorder),
    buff_buoc_chan: isSendTask && enabled(hnSettings?.is_send_buffbuocchanorder),
    buff_sao: isSendTask && enabled(hnSettings?.is_send_buffsaoorder),
    weather_buff: isSendTask && weatherAllowed,
    fruit_coin: fruitCoinActive,
    fruit_by_fruit: fruitByFruitActive,
    fruit_any: fruitCoinActive || fruitByFruitActive,
  };
}

const VALID_CATALOG_SCOPES = new Set([
  'fruit_coin',
  'fruit_by_fruit',
  'fruit_all',
  'summary',
  'admin_summary',
  'buff_tim',
  'buff_luot_xem',
  'buff_fan',
  'buff_buoc_chan',
  'buff_sao',
  'guestbook',
  'farm_gift',
  'mail_gift',
  'weather_buff',
]);

const catalogScopeTimestamps = new Map();
const scopedCatalogPromises = new Map();

function ensureRawCatalogShell() {
  if (!catalogCache.raw) {
    catalogCache.raw = {
      fruitCoinPackages: [],
      fruitItems: [],
      fruitStock: [],
      fruitStockMeta: {},
      buffTimPackages: [],
      buffLuotXemPackages: [],
      buffFanPackages: [],
      buffBuocChanPackages: [],
      buffSaoPackages: [],
      guestbookPackages: [],
      farmGifts: [],
      mailGifts: [],
      weatherPackages: [],
      weatherTypes: [],
      hnSettings: {},
      processingRates: {},
      weeklyLimit: null,
      syncedAt: new Date().toISOString(),
    };
  }
  return catalogCache.raw;
}

// Fast targeted sync for a SINGLE category (only 2-3 tiny upstream requests instead of all 13!)
async function fetchScopedCatalogFromHoanNguyen(scope, { force = true, maxAgeMs = CTV_CATALOG_FRESH_MS, timeoutMs = 5500 } = {}) {
  if (!VALID_CATALOG_SCOPES.has(scope)) {
    return fetchRawCatalogFromHoanNguyen(force, maxAgeMs, { includeAdminWeeklyLimit: false, timeoutMs });
  }
  const now = Date.now();
  const lastScopeTs = Math.max(catalogScopeTimestamps.get(scope) || 0, catalogCache.timestamp || 0);
  if (!force && catalogCache.raw && now - lastScopeTs < maxAgeMs) {
    return catalogCache.raw;
  }
  const inflight = scopedCatalogPromises.get(scope);
  if (inflight) return inflight;

  const job = (async () => {
    const reqs = {
      settings: hnApiCall(SETTINGS_KEYS_PATH, 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error })),
    };
    if (scope === 'summary' || scope === 'admin_summary') {
      reqs.rates = hnApiCall('/api/tasks/processing-rate', 'GET', null, true, timeoutMs).catch(() => null);
      if (scope === 'admin_summary') reqs.settlement = hnApiCall('/api/seller-settlements?week_start=' + getCurrentMondayStr(), 'GET', null, true, timeoutMs).catch(() => null);
    }
    if (scope === 'fruit_coin' || scope === 'fruit_all') {
      reqs.fruitCoin = hnApiCall('/api/fruit-coin-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
      reqs.fruitStock = hnApiCall('/api/fruit-stock', 'GET', null, true, timeoutMs).catch(() => ({ data: [], meta: {} }));
    }
    if (scope === 'fruit_by_fruit' || scope === 'fruit_all') {
      reqs.fruitItems = hnApiCall('/api/fruit-items?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
      if (!reqs.fruitStock) {
        reqs.fruitStock = hnApiCall('/api/fruit-stock', 'GET', null, true, timeoutMs).catch(() => ({ data: [], meta: {} }));
      }
    }
    if (scope === 'buff_tim') {
      reqs.buffTim = hnApiCall('/api/buff-tim-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'buff_luot_xem') {
      reqs.buffLuotXem = hnApiCall('/api/buff-luot-xem-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'buff_fan') {
      reqs.buffFan = hnApiCall('/api/buff-fan-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'buff_buoc_chan') {
      reqs.buffBuocChan = hnApiCall('/api/buff-buoc-chan-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'buff_sao') {
      reqs.buffSao = hnApiCall('/api/buff-sao-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'guestbook') {
      reqs.guestbook = hnApiCall('/api/guestbook-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'farm_gift') {
      reqs.farmGifts = hnApiCall('/api/gifts?type=farm&active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'mail_gift') {
      reqs.mailGifts = hnApiCall('/api/gifts?type=mail&active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
    }
    if (scope === 'weather_buff') {
      reqs.weatherPkg = hnApiCall('/api/weather-buff-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error }));
      reqs.weatherTypes = hnApiCall('/api/weather-buff-types?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] }));
    }

    const keys = Object.keys(reqs);
    const values = await Promise.all(keys.map(k => reqs[k]));
    const results = Object.fromEntries(keys.map((k, i) => [k, values[i]]));

    const failed = keys.map(k => results[k]).find(r => r && r.upstreamError);
    if (failed) throw upstreamFailure(failed.upstreamError);
    upstreamSuccess();

    const raw = ensureRawCatalogShell();
    raw.hnSettings = results.settings?.data || raw.hnSettings || {};
    if (results.rates) raw.processingRates = results.rates.data || {};
    if (results.settlement) raw.weeklyLimit = results.settlement.data?.weekly_limit || null;
    if (results.fruitCoin) raw.fruitCoinPackages = Array.isArray(results.fruitCoin.data) ? results.fruitCoin.data : [];
    if (results.fruitItems) raw.fruitItems = Array.isArray(results.fruitItems.data) ? results.fruitItems.data : [];
    if (results.fruitStock) {
      raw.fruitStock = Array.isArray(results.fruitStock.data) ? results.fruitStock.data : raw.fruitStock;
      raw.fruitStockMeta = results.fruitStock.meta || raw.fruitStockMeta || {};
    }
    if (results.buffTim) raw.buffTimPackages = Array.isArray(results.buffTim.data) ? results.buffTim.data : [];
    if (results.buffLuotXem) raw.buffLuotXemPackages = Array.isArray(results.buffLuotXem.data) ? results.buffLuotXem.data : [];
    if (results.buffFan) raw.buffFanPackages = Array.isArray(results.buffFan.data) ? results.buffFan.data : [];
    if (results.buffBuocChan) raw.buffBuocChanPackages = Array.isArray(results.buffBuocChan.data) ? results.buffBuocChan.data : [];
    if (results.buffSao) raw.buffSaoPackages = Array.isArray(results.buffSao.data) ? results.buffSao.data : [];
    if (results.guestbook) raw.guestbookPackages = Array.isArray(results.guestbook.data) ? results.guestbook.data : [];
    if (results.farmGifts) raw.farmGifts = Array.isArray(results.farmGifts.data) ? results.farmGifts.data : [];
    if (results.mailGifts) raw.mailGifts = Array.isArray(results.mailGifts.data) ? results.mailGifts.data : [];
    if (results.weatherPkg) raw.weatherPackages = Array.isArray(results.weatherPkg.data) ? results.weatherPkg.data : [];
    if (results.weatherTypes && Array.isArray(results.weatherTypes.data)) raw.weatherTypes = results.weatherTypes.data;

    const finishedAt = Date.now();
    raw.syncedAt = new Date(finishedAt).toISOString();
    catalogScopeTimestamps.set(scope, finishedAt);
    if (scope === 'fruit_all') {
      catalogScopeTimestamps.set('fruit_coin', finishedAt);
      catalogScopeTimestamps.set('fruit_by_fruit', finishedAt);
    }
    catalogResponseCache.clear();
    return raw;
  })();

  scopedCatalogPromises.set(scope, job);
  try { return await job; }
  finally { scopedCatalogPromises.delete(scope); }
}

let catalogPromise = null;
async function fetchRawCatalogFromHoanNguyen(force = false, maxAgeMs = CTV_CATALOG_FRESH_MS, opts = {}) {
  const age = Date.now() - catalogCache.timestamp;
  const includeAdminWeeklyLimit = opts.includeAdminWeeklyLimit !== false;
  if (!force && catalogCache.raw && age < maxAgeMs && (!includeAdminWeeklyLimit || catalogCache.hasWeeklyLimit)) {
    return catalogCache.raw;
  }
  // Stale-While-Revalidate for passive browsing (!force): return warm RAM cache immediately (<15ms)
  // and refresh in background so initial loads / tab switches NEVER wait > 7s.
  if (!force && catalogCache.raw && (!includeAdminWeeklyLimit || catalogCache.hasWeeklyLimit)) {
    if (!catalogPromise) {
      catalogPromise = buildRawCatalogFromHoanNguyen(true, opts).catch(() => { }).finally(() => { catalogPromise = null; });
    }
    return catalogCache.raw;
  }
  if (catalogPromise) return catalogPromise;
  catalogPromise = buildRawCatalogFromHoanNguyen(true, opts);
  try { return await catalogPromise; }
  finally { catalogPromise = null; }
}

async function buildRawCatalogFromHoanNguyen(force = false, opts = {}) {
  const now = Date.now();
  const includeAdminWeeklyLimit = opts.includeAdminWeeklyLimit !== false;
  const timeoutMs = opts.timeoutMs || 5500;
  if (!force && catalogCache.raw && now - catalogCache.timestamp < ADMIN_CATALOG_FRESH_MS && (!includeAdminWeeklyLimit || catalogCache.hasWeeklyLimit)) {
    return catalogCache.raw;
  }

  const weekStart = getCurrentMondayStr();

  const [
    fruitCoinRes,
    fruitItemsRes,
    fruitStockRes,
    buffTimRes,
    buffLuotXemRes,
    buffFanRes,
    buffBuocChanRes,
    buffSaoRes,
    guestbookRes,
    farmGiftsRes,
    mailGiftsRes,
    weatherPkgRes,
    weatherTypesRes,
    settingsRes,
    ratesRes,
    settlementRes,
  ] = await Promise.all([
    hnApiCall('/api/fruit-coin-price-packages?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error })),
    hnApiCall('/api/fruit-items?active=1', 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error })),
    hnApiCall('/api/fruit-stock', 'GET', null, true, timeoutMs).catch(() => ({ data: [], meta: {} })),
    hnApiCall('/api/buff-tim-price-packages?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/buff-luot-xem-price-packages?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/buff-fan-price-packages?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/buff-buoc-chan-price-packages?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/buff-sao-price-packages?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/guestbook-price-packages?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    // IMPORTANT: Only fetch active=1 gifts for seller order creation, matching HoanNguyen exactly!
    hnApiCall('/api/gifts?type=farm&active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/gifts?type=mail&active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/weather-buff-price-packages?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall('/api/weather-buff-types?active=1', 'GET', null, true, timeoutMs).catch(() => ({ data: [] })),
    hnApiCall(SETTINGS_KEYS_PATH, 'GET', null, true, timeoutMs).catch(error => ({ upstreamError: error })),
    hnApiCall('/api/tasks/processing-rate', 'GET', null, true, timeoutMs).catch(() => ({ data: {} })),
    includeAdminWeeklyLimit
      ? hnApiCall(`/api/seller-settlements?week_start=${weekStart}`, 'GET', null, true, timeoutMs).catch(() => ({ data: null }))
      : Promise.resolve({ data: null }),
  ]);

  // Wait for every request before recording failure; late successes must not
  // turn the status green after a required catalog request has failed.
  const failedRequired = [fruitCoinRes, fruitItemsRes, settingsRes].find(result => result.upstreamError);
  if (failedRequired) throw upstreamFailure(failedRequired.upstreamError);
  upstreamSuccess();

  const raw = {
    fruitCoinPackages: Array.isArray(fruitCoinRes?.data) ? fruitCoinRes.data : [],
    fruitItems: Array.isArray(fruitItemsRes?.data) ? fruitItemsRes.data : [],
    fruitStock: Array.isArray(fruitStockRes?.data) ? fruitStockRes.data : [],
    fruitStockMeta: fruitStockRes?.meta || {},
    buffTimPackages: Array.isArray(buffTimRes?.data) ? buffTimRes.data : [],
    buffLuotXemPackages: Array.isArray(buffLuotXemRes?.data) ? buffLuotXemRes.data : [],
    buffFanPackages: Array.isArray(buffFanRes?.data) ? buffFanRes.data : [],
    buffBuocChanPackages: Array.isArray(buffBuocChanRes?.data) ? buffBuocChanRes.data : [],
    buffSaoPackages: Array.isArray(buffSaoRes?.data) ? buffSaoRes.data : [],
    guestbookPackages: Array.isArray(guestbookRes?.data) ? guestbookRes.data : [],
    farmGifts: Array.isArray(farmGiftsRes?.data) ? farmGiftsRes.data : [],
    mailGifts: Array.isArray(mailGiftsRes?.data) ? mailGiftsRes.data : [],
    weatherPackages: Array.isArray(weatherPkgRes?.data) ? weatherPkgRes.data : [],
    weatherTypes: Array.isArray(weatherTypesRes?.data) ? weatherTypesRes.data : [],
    hnSettings: settingsRes?.data || {},
    processingRates: ratesRes?.data || {},
    weeklyLimit: includeAdminWeeklyLimit ? (settlementRes?.data?.weekly_limit || null) : (catalogCache.raw?.weeklyLimit || null),
    syncedAt: new Date().toISOString(),
  };

  const ts = Date.now();
  catalogCache = { timestamp: ts, hasWeeklyLimit: includeAdminWeeklyLimit || Boolean(catalogCache.hasWeeklyLimit), raw };
  for (const s of VALID_CATALOG_SCOPES) catalogScopeTimestamps.set(s, ts);
  catalogResponseCache.clear();
  return raw;
}

function resolveActiveSale(pkg) {
  const salesList = Array.isArray(pkg.sales) && pkg.sales.length
    ? pkg.sales
    : Array.isArray(pkg.active_sales) && pkg.active_sales.length
      ? pkg.active_sales
      : pkg.sale
        ? [pkg.sale]
        : [];
  const activeSales = salesList
    .filter(s => s && Number(s.slots_remaining ?? 1) > 0 && (!s.status || s.status === 'active'))
    .sort((a, b) => Number(a.sale_price ?? Infinity) - Number(b.sale_price ?? Infinity));
  if (activeSales.length === 0 && pkg.sale && Number(pkg.sale.slots_remaining ?? 1) > 0 && (!pkg.sale.status || pkg.sale.status === 'active')) {
    activeSales.push(pkg.sale);
  }
  const primary = activeSales[0] || null;
  const isOnSale = activeSales.length > 0 || (
    enabled(pkg.is_on_sale) &&
    salesList.length === 0 &&
    pkg.effective_price != null &&
    Number(pkg.effective_price) < Number(pkg.original_price ?? pkg.total_price ?? 0)
  );
  return { isOnSale, sale: primary, activeSales };
}

function resolvePackageOrderPricing(categoryKey, pkg, tierMarkupPercent = 0, productPrices = null, expectSale = true, requestedSaleId = null) {
  const { isOnSale, sale: primarySale, activeSales } = resolveActiveSale(pkg);
  const rawBaseCost = Number(pkg.original_price ?? pkg.total_price ?? 0);
  const wantSpecificSale = expectSale !== false && requestedSaleId !== undefined && requestedSaleId !== null && requestedSaleId !== '';
  const matchedSale = wantSpecificSale
    ? activeSales.find(s => Number(s.id) === Number(requestedSaleId)) || null
    : primarySale;
  const requestedSaleMissing = wantSpecificSale && !matchedSale;
  const useSale = expectSale !== false && !requestedSaleMissing && isOnSale && (
    matchedSale !== null ||
    (!wantSpecificSale && pkg.effective_price != null && Number(pkg.effective_price) < rawBaseCost)
  );
  const rawEffectiveCost = Number(
    useSale
      ? (matchedSale?.sale_price ?? pkg.effective_price ?? pkg.total_price ?? 0)
      : (pkg.total_price ?? pkg.original_price ?? 0)
  );
  const calc = getPackageSellingPrice(categoryKey, pkg.id, rawEffectiveCost, rawBaseCost, tierMarkupPercent, productPrices);
  const saleId = useSale && matchedSale?.id != null && Number.isSafeInteger(Number(matchedSale.id)) && Number(matchedSale.id) > 0
    ? Number(matchedSale.id)
    : null;
  return {
    calc,
    isOnSale: useSale,
    sale: useSale ? matchedSale : null,
    saleId,
    activeSales,
    requestedSaleMissing,
  };
}

function buildPublicPackage(pkg, categoryKey, isAdmin, tierMarkupPercent, productPrices) {
  if (!Number.isSafeInteger(Number(pkg.id)) || Number(pkg.id) <= 0) throw new Error('Mã gói nguồn không hợp lệ.');
  const { calc, isOnSale, sale, activeSales } = resolvePackageOrderPricing(categoryKey, pkg, tierMarkupPercent, productPrices, true);
  const basePricing = resolvePackageOrderPricing(categoryKey, pkg, tierMarkupPercent, productPrices, false);
  const rawBaseCost = Number(pkg.original_price ?? pkg.total_price ?? 0);

  const publicSales = activeSales.map(s => {
    const sCost = Number(s.sale_price ?? pkg.effective_price ?? pkg.total_price ?? 0);
    const sCalc = getPackageSellingPrice(categoryKey, pkg.id, sCost, rawBaseCost, tierMarkupPercent, productPrices);
    return {
      id: Number(s.id),
      sale_price: sCalc.sellEffective,
      original_price: basePricing.calc.sellEffective,
      slots_total: s.slots_total,
      slots_used: s.slots_used,
      slots_remaining: s.slots_remaining,
      title: s.title,
      status: s.status,
      ...(isAdmin ? { _admin: { cost_effective: sCalc.costEffective, profit: sCalc.profit } } : {}),
    };
  });

  const result = {
    id: Number(pkg.id),
    quantity: Number(pkg.quantity ?? pkg.coin_quantity),
    coin_quantity: Number(pkg.coin_quantity ?? pkg.quantity),
    is_active: pkg.is_active,
    is_on_sale: isOnSale,
    // CTV ONLY sees the final selling price as the standard package price!
    total_price: calc.sellEffective,
    effective_price: calc.sellEffective,
    base_price: basePricing.calc.sellEffective,
    original_price: calc.sellOriginal,
    sale: isOnSale && sale
      ? (publicSales[0] || {
        id: sale.id,
        sale_price: calc.sellEffective,
        slots_total: sale.slots_total,
        slots_used: sale.slots_used,
        slots_remaining: sale.slots_remaining,
        title: sale.title,
        status: sale.status,
      })
      : null,
    sales: publicSales,
  };

  // ONLY Admin receives the underlying HoanNguyen cost & profit numbers
  if (isAdmin) {
    result._admin = {
      cost_effective: calc.costEffective,
      cost_original: calc.costOriginal,
      cost_base: basePricing.calc.costEffective,
      profit: calc.profit,
      has_custom_override: calc.hasCustomOverride,
    };
  }

  return result;
}

function packCatalogCacheEntry(payload) {
  const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  if (!HAS_ZLIB || rawBuf.length < 1024) {
    return { rawBuf, br: null, gzip: null };
  }
  const br = typeof zlib.brotliCompressSync === 'function'
    ? zlib.brotliCompressSync(rawBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
    : null;
  const gzip = zlib.gzipSync(rawBuf, { level: 6 });
  return { rawBuf, br, gzip };
}

function sendPackedCatalog(req, res, packed) {
  const accept = String(req.headers['accept-encoding'] || '');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (packed.br && accept.includes('br')) {
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Encoding', 'br');
    return res.send(packed.br);
  }
  if (packed.gzip && accept.includes('gzip')) {
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Encoding', 'gzip');
    return res.send(packed.gzip);
  }
  return res.send(packed.rawBuf);
}

app.get('/api/catalog', requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    const now = Date.now();


    let priceOwner = isAdmin ? null : user;
    if (req.query.ctvId !== undefined) {
      if (!isAdmin) return res.status(403).json({ success: false, message: 'Chỉ admin được chọn bảng giá CTV.' });
      priceOwner = db.users.find(u => u.role === 'ctv' && !u.archivedAt && u.id === req.query.ctvId);
      if (!priceOwner) return res.status(404).json({ success: false, message: 'Không tìm thấy CTV.' });
    }

    const rawScope = typeof req.query.scope === 'string' ? req.query.scope.trim() : '';
    const scope = rawScope === 'admin_summary' && !isAdmin ? 'summary' : VALID_CATALOG_SCOPES.has(rawScope) ? rawScope : '';
    const compact = req.query.compact === '1' && !isAdmin;
    const maxAgeMs = isAdmin ? ADMIN_CATALOG_FRESH_MS : CTV_CATALOG_FRESH_MS;
    const lastScopeTs = scope
      ? Math.max(catalogScopeTimestamps.get(scope) || 0, catalogCache.timestamp || 0)
      : catalogCache.timestamp;

    // Pre-order / manual refresh (?refresh=1): ALWAYS fetch live from HoanNguyen (deduplicated, 1.5s burst guard for CTV, hard 5.5s deadline < 7s!).
    const wantRefresh = req.query.refresh === '1';
    if (!isAdmin) {
      const scopeKey = scope && scope !== 'summary' ? scope : 'catalog';
      const catLabel = CATEGORY_METADATA[scopeKey]?.menuLabel || 'bảng giá';
      recordCtvViewActivity(
        req,
        user,
        scopeKey,
        wantRefresh ? `Làm mới bảng giá ${catLabel}` : `Xem bảng giá ${catLabel}`,
        { refresh: wantRefresh }
      );
    }
    if (wantRefresh && !isAdmin) {
      const rLimit = refreshUserLimiter.hit(`cat:${user.id}`, 60000, 25);
      if (!rLimit.allowed) {
        return sendRateLimited(res, rLimit.retryAfterSec, 'Bạn đang làm mới bảng giá quá nhanh. Vui lòng đợi ít giây.');
      }
    }
    const force = wantRefresh && (isAdmin || now - lastScopeTs > 1500);
    const timeoutMs = 5500;

    const raw = scope
      ? await fetchScopedCatalogFromHoanNguyen(scope, { force, maxAgeMs, timeoutMs })
      : await fetchRawCatalogFromHoanNguyen(force, maxAgeMs, { includeAdminWeeklyLimit: isAdmin, timeoutMs });

    const productPrices = priceOwner?.productPrices ?? (isAdmin && priceOwner ? {} : null);
    const cacheKey = `${isAdmin ? 'admin' : 'ctv'}:${productPrices ? priceOwner.id : ''}:${scope || 'all'}:${compact ? 'c' : 'f'}:${settingsVersion}:${raw.syncedAt}`;
    const pageKey = cacheKey + (req.query.paged === '1' ? JSON.stringify([req.query.only, req.query.after, req.query.q, req.query.custom, req.query.sort, req.query.selected, req.query.pricingTab, req.query.pkgCat]) : '');
    const memoized = catalogResponseCache.get(pageKey);
    if (memoized) {
      return sendPackedCatalog(req, res, memoized);
    }

    const coinTiers = Array.isArray(raw.fruitStockMeta?.coin_tiers)
      ? raw.fruitStockMeta.coin_tiers
      : [];

    // System status per category (exact match with HoanNguyen's OrderSystemStatusChip, including separate coin/fruit flags)
    const systemStatus = computeSystemStatus(raw.hnSettings);

    const want = (k) => (!scope || scope === k || (scope === 'fruit_all' && (k === 'fruit_coin' || k === 'fruit_by_fruit'))) && !(isAdmin && req.query.pricingTab === 'packages' && k === 'fruit_by_fruit');
    const catalog = {};
    let fruitPage;
    let fruitStockTotal;
    let fruitCounts;

    // 1. Fruit Coin Packages
    if (want('fruit_coin')) {
      catalog.fruit_coin = raw.fruitCoinPackages.map((pkg) => {
        const basePkg = buildPublicPackage(pkg, 'fruit_coin', isAdmin, 0, productPrices);
        const pricesByTier = {};
        for (const tier of coinTiers) {
          const tPkg = buildPublicPackage(pkg, 'fruit_coin', isAdmin, Number(tier.markup_percent || 0), productPrices);
          pricesByTier[tier.min_coin] = {
            min_coin: tier.min_coin,
            markup_percent: tier.markup_percent,
            total_price: tPkg.total_price,
            original_price: tPkg.original_price,
            _admin: isAdmin ? tPkg._admin : undefined,
          };
        }
        return {
          ...basePkg,
          prices_by_tier: pricesByTier,
        };
      });
    }

    // 2. Fruit Items (154 fruits + 19 mutations — compact mp tuples for CTV cut payload ~10x!)
    if (want('fruit_by_fruit')) {
      const stockMap = new Map();
      for (const s of raw.fruitStock) {
        stockMap.set(Number(s.fruit_item_id), s);
      }

      let fruitItems = raw.fruitItems;
      if (req.query.paged === '1') {
        const q = String(req.query.q || '').trim().toLowerCase();
        const overrides = (productPrices || db.settings).fruitUnitPrices || {};
        fruitStockTotal = fruitItems.reduce((sum, f) => sum + Number(stockMap.get(Number(f.id))?.total_quantity || 0), 0);
        fruitCounts = { all: fruitItems.length, custom: fruitItems.filter(f => overrides[f.id] != null).length };
        fruitItems = fruitItems.filter(f => (!q || String(f.item?.name || 'Trái #' + f.id).toLowerCase().includes(q)) &&
          (req.query.custom !== '1' || (isAdmin && overrides[f.id] != null)));
        if (req.query.sort === 'stock') fruitItems.sort((a, b) => Number(stockMap.get(Number(b.id))?.total_quantity || 0) - Number(stockMap.get(Number(a.id))?.total_quantity || 0));
        const selected = fruitItems.findIndex(f => String(f.id) === req.query.selected);
        if (selected > 0) fruitItems.unshift(...fruitItems.splice(selected, 1));
        const page = listPage(req, { fruit_by_fruit: fruitItems });
        fruitPage = page.pageInfo.fruit_by_fruit;
        fruitItems = page.fruit_by_fruit || [];
        if (req.query.pricingTab === 'categories') fruitItems = fruitItems.slice(0, 1);
      }
      catalog.fruit_by_fruit = fruitItems.map((fi) => {
        const st = stockMap.get(Number(fi.id));
        const iconPath = fi.item?.icon_path_and_name
          ? `/assets/playtogether/images/${fi.item.icon_path_and_name.replace(/^\/+/, '').replace(/\.png$/i, '')}.png`
          : null;
        const fPricing = getFruitUnitPricing(fi, productPrices);

        const itemObj = {
          id: fi.id,
          item_id: fi.item_id,
          name: fi.item?.name || `Trái #${fi.id}`,
          grade: fi.item?.grade || 1,
          icon: iconPath,
          unit_price: fPricing.sellBase,
          stock_quantity: st ? Number(st.total_quantity || 0) : 0,
          priority: fi.priority ?? st?.priority ?? 0,
        };

        if (compact) {
          itemObj.mp = fPricing.mutations.map((m) => [m.mutation_key, m.sell_unit_price]);
        } else {
          itemObj.mutation_prices = fPricing.mutations.map((m) => ({
            mutation_key: m.mutation_key,
            mutation_name: m.mutation_name,
            mutation_abbr: m.mutation_abbr,
            mutation_color: m.mutation_color,
            unit_price: m.sell_unit_price,
            _admin: isAdmin
              ? {
                cost_unit_price: m.cost_unit_price,
                profit: m.sell_unit_price - m.cost_unit_price,
                has_custom_override: m.has_custom_override,
              }
              : undefined,
          }));
        }

        if (isAdmin) {
          itemObj._admin = {
            cost_unit_price: fPricing.costBase,
            profit_per_fruit: fPricing.profitPerFruit,
            has_custom_override: fPricing.hasCustomOverride,
          };
        }
        return itemObj;
      });
    }

    // 3-5. Buff Tim, Buff Sao, Guestbook
    if (want('buff_tim')) {
      catalog.buff_tim = raw.buffTimPackages.map((pkg) => buildPublicPackage(pkg, 'buff_tim', isAdmin, 0, productPrices));
    }
    if (want('buff_luot_xem')) {
      catalog.buff_luot_xem = raw.buffLuotXemPackages.map(pkg => buildPublicPackage(pkg, 'buff_luot_xem', isAdmin, 0, productPrices));
    }
    if (want('buff_fan')) {
      catalog.buff_fan = raw.buffFanPackages
        .filter(pkg => enabled(pkg.is_active))
        .sort((a, b) => Number(a.quantity || 0) - Number(b.quantity || 0))
        .map(pkg => buildPublicPackage(pkg, 'buff_fan', isAdmin, 0, productPrices));
    }
    if (want('buff_buoc_chan')) {
      catalog.buff_buoc_chan = raw.buffBuocChanPackages
        .filter(pkg => enabled(pkg.is_active))
        .sort((a, b) => Number(a.quantity || 0) - Number(b.quantity || 0))
        .map(pkg => buildPublicPackage(pkg, 'buff_buoc_chan', isAdmin, 0, productPrices));
    }
    if (want('buff_sao')) {
      catalog.buff_sao = raw.buffSaoPackages.map((pkg) => buildPublicPackage(pkg, 'buff_sao', isAdmin, 0, productPrices));
    }
    if (want('guestbook')) {
      catalog.guestbook = raw.guestbookPackages.map((pkg) => buildPublicPackage(pkg, 'guestbook', isAdmin, 0, productPrices));
    }

    // 6. Active Farm Gifts & Mail Gifts (Exact match with HoanNguyen active=1)
    const formatGiftList = (giftArr, catKey) =>
      giftArr
        .filter((g) => enabled(g.is_active))
        .map((g) => {
          const iconPath = g.item?.icon_path_and_name
            ? `/assets/playtogether/images/${g.item.icon_path_and_name.replace(/^\/+/, '').replace(/\.png$/i, '')}.png`
            : null;
          const packages = (g.gift_plants || [])
            .filter((gp) => enabled(gp.is_active))
            .map((gp) => buildPublicPackage(gp, catKey, isAdmin, 0, productPrices));
          return {
            id: g.id,
            name: g.item?.name || `Quà #${g.id}`,
            type: g.type,
            grade: g.item?.grade || 1,
            icon: iconPath,
            packages,
          };
        })
        .filter((g) => g.packages.length > 0);

    if (want('farm_gift')) catalog.farm_gift = formatGiftList(raw.farmGifts, 'farm_gift');
    if (want('mail_gift')) catalog.mail_gift = formatGiftList(raw.mailGifts, 'mail_gift');

    // 7. Weather Buff Packages & Active Weather Types
    if (want('weather_buff')) {
      catalog.weather_buff = raw.weatherPackages
        .filter((pkg) => enabled(pkg.is_active))
        .sort((a, b) => Number(a.quantity || 0) - Number(b.quantity || 0))
        .map((pkg) => buildPublicPackage(pkg, 'weather_buff', isAdmin, 0, productPrices));

      catalog.weather_buff_types = (raw.weatherTypes || [])
        .filter((wt) => enabled(wt.is_active))
        .sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0))
        .map((wt) => ({
          id: Number(wt.id),
          name: String(wt.name || `Thời tiết #${wt.id}`),
          enum_key: String(wt.enum_key || ''),
          diamond: Number(wt.diamond || 0),
          icon: wt.icon_path_and_name
            ? `/assets/playtogether/images/${String(wt.icon_path_and_name).replace(/^\/+/, '').replace(/\.png$/i, '')}.png`
            : null,
        }));
    }

    const payload = {
      success: true,
      partialScope: scope || undefined,
      syncedAt: raw.syncedAt,
      pricingVersion: settingsVersion,
      fruitOrderFee: Number(categoryRule('fruit_by_fruit', productPrices).orderFee),
      categoryPricing: isAdmin && priceOwner ? Object.fromEntries(Object.keys(CATEGORY_METADATA).map(key => {
        const productCount = key === 'fruit_by_fruit'
          ? Object.keys(productPrices.fruitUnitPrices || {}).length + Object.keys(productPrices.fruitMutationPrices || {}).length
          : Object.keys(productPrices.packagePriceOverrides || {}).filter(id => id.startsWith(key + ':')).length;
        return [key, { ...categoryRule(key, productPrices), personal: Boolean(productPrices.categoryRules?.[key]), productCount }];
      })) : undefined,
      systemStatus,
      processingRates: !scope || scope.endsWith('summary') ? raw.processingRates : undefined,
      hnSettings: {
        min_coin_per_fruit: Number(raw.hnSettings?.min_coin_per_fruit ?? 400000),
        max_coin_for_fruit_order: Number(raw.hnSettings?.max_coin_for_fruit_order ?? 600000),
        max_fruits_per_customer_per_day: Number(raw.hnSettings?.max_fruits_per_customer_per_day ?? 30),
      },
      weeklyLimit: isAdmin && (!scope || scope === 'admin_summary') ? raw.weeklyLimit : undefined,
      coinStock: (!scope || scope === 'fruit_coin' || scope === 'fruit_by_fruit' || scope === 'fruit_all')
        ? (raw.fruitStockMeta?.coin ? { quantity: Number(raw.fruitStockMeta.coin.quantity) || 0, estimated_per_hour: Number(raw.fruitStockMeta.coin.estimated_per_hour) || 0 } : null)
        : undefined,
      coinTiers: (!scope || scope === 'fruit_coin' || scope === 'fruit_by_fruit' || scope === 'fruit_all')
        ? coinTiers.map(t => ({ min_coin: Number(t.min_coin), markup_percent: Number(t.markup_percent) || 0, quantity: Number(t.quantity) || 0, is_default: enabled(t.is_default) }))
        : undefined,
      mutations: (!scope || scope === 'fruit_by_fruit' || scope === 'fruit_all') ? FRUIT_MUTATIONS : undefined,
      catalog,
    };
    if (req.query.paged === '1') {
      if (isAdmin && !fruitCounts && Array.isArray(raw.fruitItems) && raw.fruitItems.length > 0) {
        const overrides = (productPrices || db.settings).fruitUnitPrices || {};
        fruitCounts = { all: raw.fruitItems.length, custom: raw.fruitItems.filter(f => overrides[f.id] != null).length };
      }
      payload.totalFruitStock = fruitStockTotal;
      if (isAdmin) payload.fruitCounts = fruitCounts;
      let lists = catalog;
      if (isAdmin && req.query.pricingTab === 'packages') {
        const packages = [];
        const counts = {};
        for (const key of ['fruit_coin', 'buff_tim', 'buff_luot_xem', 'buff_fan', 'buff_buoc_chan', 'buff_sao', 'guestbook', 'weather_buff', 'farm_gift', 'mail_gift']) {
          const rows = catalog[key] || [];
          const grouped = key === 'farm_gift' || key === 'mail_gift';
          let count = 0;
          for (const row of rows) {
            for (const pkg of grouped ? row.packages || [] : [row]) {
              count++;
              if (req.query.pkgCat && req.query.pkgCat !== 'all' && req.query.pkgCat !== key) continue;
              packages.push({ id: key + ':' + pkg.id, category: key, giftName: grouped ? row.name : null, pkg });
            }
          }
          counts[key] = count;
        }
        payload.packageCounts = counts;
        lists = { pricing_packages: packages };
      } else if (isAdmin && req.query.pricingTab === 'categories') {
        lists = Object.fromEntries(Object.entries(catalog).map(([key, rows]) => [key, rows.slice(0, 1)]));
      } else if (fruitPage) {
        const { fruit_by_fruit: _alreadyPaged, ...rest } = catalog;
        lists = rest;
      }
      const { pageInfo, ...items } = listPage(req, lists);
      if (fruitPage && req.query.pricingTab !== 'categories' && req.query.pricingTab !== 'packages') {
        if (!req.query.only || req.query.only === 'fruit_by_fruit') {
          items.fruit_by_fruit = catalog.fruit_by_fruit;
          pageInfo.fruit_by_fruit = fruitPage;
        }
      }
      payload.catalog = items;
      payload.pageInfo = pageInfo;
    }
    const packed = packCatalogCacheEntry(payload);
    if (catalogResponseCache.size >= 24) {
      catalogResponseCache.delete(catalogResponseCache.keys().next().value);
    }
    catalogResponseCache.set(pageKey, packed);
    return sendPackedCatalog(req, res, packed);
  } catch (err) {
    console.error('Error in GET /api/catalog:', err);
    res.status(err?.status === 502 ? 502 : 500).json({
      success: false,
      message: publicError(req, err, 'Không thể tải dữ liệu bảng giá (quá thời gian phản hồi).'),
    });
  }
});

// Preview Fruit Order Price (Calculates CTV selling price using Admin's per-fruit/per-mutation prices)
app.post('/api/catalog/preview-fruit', requireAuth, limitInteractive, async (req, res) => {
  req.ramOnlyAudit = true;
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    const { fruit_item_id, total_cnt, mutation_list } = req.body || {};
    const qty = Number(total_cnt);
    const muts = mutation_list === undefined ? [] : mutation_list;
    if (!validFruitInput(qty, muts)) return res.status(400).json({ success: false, message: 'Số lượng phải là số nguyên 1–1500; hệ đột biến phải hợp lệ và không trùng.' });

    const raw = await fetchScopedCatalogFromHoanNguyen('fruit_by_fruit', { force: false });
    const fi = raw.fruitItems.find((f) => Number(f.id) === Number(fruit_item_id));
    if (!fi) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy loại trái cây này.' });
    }

    const previewRes = await hnApiCall('/api/order-pricing/preview-fruit', 'POST', {
      fruit_item_id: Number(fruit_item_id),
      total_cnt: qty,
      mutation_list: muts,
    }, true, 5500);

    const costPrice = Number(previewRes?.data?.total_price ?? 0);
    const sellPrice = calculateFruitOrderSellingPrice(fi, qty, muts, user.productPrices);
    if (!validMoney(costPrice) || !validMoney(sellPrice, false) || sellPrice < costPrice) {
      throw new Error('Bảng giá chưa hợp lệ hoặc giá bán thấp hơn chi phí nguồn. Liên hệ admin để cập nhật giá.');
    }

    const responseData = {
      total_price: sellPrice,
    };
    if (isAdmin) {
      responseData._admin = {
        cost_price: costPrice,
        profit: sellPrice - costPrice,
      };
    }

    req.auditDetails = {
      category: 'fruit_by_fruit',
      fruitName: fi.name || fi.title || `Trái #${fi.id}`,
      totalQty: qty,
      mutationCount: muts.length,
      sellPrice,
    };
    res.json({
      success: true,
      data: responseData,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể tính giá đơn trái cây.'),
    });
  }
});

// Fruit Stock Detail by fruit_item_id
app.get('/api/catalog/fruit-stock/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const data = await hnApiCall(`/api/fruit-stock?fruit_item_id=${encodeURIComponent(req.params.id)}`);
    res.json(data);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ============================================================================
// CUSTOMER SEARCH & PROFILE RESOLUTION (REQUIRES CTV POSITIVE BALANCE!)
// ============================================================================
app.post('/api/customer/search-ingame', requireAuth, limitInteractive, async (req, res) => {
  try {
    const rawNickname = typeof req.body?.nickname === 'string' ? req.body.nickname : '';
    const cleanNick = sanitizeSearchNickname(rawNickname);
    if (!cleanNick || cleanNick.length > 80) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên nhân vật cần tìm.' });
    }

    // If the user pasted a Role ID (XXXX-XXXX-XXXX) or SUID (15-20 digits) into the Name box,
    // resolve immediately via HTTP with ZERO WebSocket search quota consumed.
    if ((ROLE_ID_DELIMITED_RE.test(cleanNick) && decodeRoleIdToSuid(cleanNick)) ||
      (SUID_STRICT_RE.test(cleanNick) && encodeSuidToRoleId(cleanNick))) {
      const resolved = await resolveCustomerByRoleIdOrSuid(cleanNick);
      req.auditDetails = { roleId: resolved.roleId, customerId: resolved.customerId, autoDetected: true };
      return res.json({
        success: true,
        autoResolvedCustomer: rememberCustomer(req.user.id, resolved),
        profiles: [],
        quota: getPublicWsQuota(),
      });
    }

    let rawProfiles = [];
    let fallbackSource = null;
    let cached = false;
    try {
      const searchRes = await cachedSearchInGame(req.user, cleanNick, 6000, { req, isTool: false });
      rawProfiles = searchRes.profiles;
      fallbackSource = searchRes.fallbackSource;
      cached = Boolean(searchRes.cached);
    } catch (searchErr) {
      if (isWsSearchQuotaError(searchErr)) {
        const fallbackRows = await lookupExactCustomerFallback(cleanNick, req.user);
        if (fallbackRows.length > 0) {
          rawProfiles = fallbackRows;
          fallbackSource = 'exact_record';
        } else {
          const retryAfterSec = searchErr.retryAfterSec || parseRetryAfterSecFromMessage(searchErr.message);
          return sendLookupError(req, res, makeLookupQuotaError('search', retryAfterSec), 'Lỗi khi tìm kiếm nhân vật trong game.', 400);
        }
      } else {
        throw searchErr;
      }
    }

    const profiles = rawProfiles.slice(0, 100).map(p => {
      const suid = String(p.suid || '').trim();
      return {
        suid,
        roleId: encodeSuidToRoleId(suid) || '',
        Nickname: String(p.Nickname || p.nickname || '').slice(0, 100),
        Region: String(p.Region || 'vn1'),
        RegionName: resolveRegionName(p.Region, p.RegionName),
        AchievementLevel: Math.max(0, Number(p.AchievementLevel) || 0),
        PhotoUrl: typeof p.PhotoUrl === 'string' && /^https:\/\//.test(p.PhotoUrl) ? p.PhotoUrl : null,
        PhotoID: Number(p.PhotoID) || 0,
        FriendStatusType: Number(p.FriendStatusType) || 0,
        Online_Status: String(p.Online_Status || ''),
        LastLogin: String(p.LastLogin || ''),
      };
    });
    if (searchResults.size > 250) {
      const now = Date.now();
      for (const [k, v] of searchResults) if (v.until <= now) searchResults.delete(k);
      if (searchResults.size > 250) searchResults.delete(searchResults.keys().next().value);
    }
    searchResults.set(req.user.id, { profiles, until: Date.now() + 10 * 60000 });
    req.auditDetails = { nickname: cleanNick, resultCount: profiles.length, cached, ...(fallbackSource ? { fallbackSource } : {}) };
    res.json({
      success: true,
      cached,
      ...(fallbackSource ? { fallbackSource } : {}),
      quota: getPublicWsQuota(),
      ...lookupPage(req, 'profiles', profiles),
    });
  } catch (err) {
    return sendLookupError(req, res, err, 'Lỗi khi tìm kiếm nhân vật trong game.', 400);
  }
});

app.get('/api/customer/search-page/:id', requireAuth, (req, res) => {
  const entry = lookupPages.get(req.params.id);
  if (!entry || entry.userId !== req.user.id || entry.until <= Date.now()) {
    return res.status(404).json({ success: false, message: 'Kết quả đã hết hạn. Vui lòng tìm lại.' });
  }
  return res.json({ success: true, ...listPage(req, { [entry.field]: entry.rows }) });
});

app.post('/api/customer/select-ingame', requireAuth, limitInteractive, async (req, res) => {
  try {
    const supplied = req.body?.profile;
    const found = searchResults.get(req.user.id);
    const profile = found?.until > Date.now() && found.profiles.find(p => p.suid === String(supplied?.suid || ''));
    if (!profile || !profile.suid) {
      return res.status(400).json({ success: false, message: 'Thông tin nhân vật không hợp lệ.' });
    }

    let detail = null;
    const now = Date.now();
    const cachedDet = wsProfileDetailCache.get(String(profile.suid));
    if (cachedDet && cachedDet.until > now && cachedDet.detail) {
      lookupCacheStats.detailHits += 1;
      detail = cachedDet.detail;
    } else {
      const detailExhausted = upstreamLookupQuota.known && !upstreamLookupQuota.unlimited &&
        upstreamLookupQuota.detailRemaining === 0 &&
        (upstreamLookupQuota.detailResetAt > now || (upstreamLookupQuota.detailResetAt === 0 && upstreamLookupQuota.updatedAt && now - Date.parse(upstreamLookupQuota.updatedAt) < 60000));
      if (!detailExhausted) {
        try {
          detail = await cachedRequestProfileDetail(req.user, profile.suid, 3500, { req, isTool: false });
        } catch { }
      }
    }

    const counts = detail?.Profile?.ProfileCount || {};
    const payload = {
      suid: String(profile.suid),
      nickname: profile.Nickname || profile.nickname || 'Player',
      region: profile.Region || profile.region || 'vn1',
      achievement_level: Number(profile.AchievementLevel ?? profile.achievement_level ?? 1),
      photo_url: profile.PhotoUrl ?? profile.photo_url ?? null,
      photo_id: Number(profile.PhotoID ?? profile.photo_id ?? 1),
      friend_status_type: Number(profile.FriendStatusType ?? profile.friend_status_type ?? 0),
      last_login: profile.LastLogin || profile.last_login || new Date().toLocaleString('vi-VN'),
      user_likes: Number(detail?.Profile?.UserLikes ?? 0),
      home_likes: Number(detail?.Profile?.HomeLikes ?? 0),
      total_home_visit_count: Number(counts.TotalHomeVisitCount ?? 0),
      follower_count: Number(detail?.Profile?.FollowerCount ?? 0),
      today_profile_visit_count: Number(counts.TodayProfileVisitCount ?? 0),
      total_profile_visit_count: Number(counts.TotalProfileVisitCount ?? 0),
    };

    let selectedCustomer = null;
    try {
      const saveRes = await hnApiCall('/api/game-profiles', 'POST', payload, true, 5000);
      if (saveRes?.success && saveRes?.data) {
        selectedCustomer = {
          customerId: saveRes.data.customer_id,
          gameProfileId: saveRes.data.id,
          nickname: saveRes.data.nickname || payload.nickname,
          suid: payload.suid,
          roleId: encodeSuidToRoleId(payload.suid) || '',
          region: profile.RegionName || payload.region,
          photoUrl: payload.photo_url,
          onlineStatus: profile.Online_Status || null,
        };
      }
    } catch (saveErr) {
      const encodedRoleId = encodeSuidToRoleId(payload.suid);
      if (!encodedRoleId) throw saveErr;
      const resolved = await resolveCustomerByRoleIdOrSuid(encodedRoleId);
      selectedCustomer = {
        ...resolved,
        nickname: resolved.nickname && !resolved.nickname.startsWith('Role ID:') ? resolved.nickname : payload.nickname,
        region: profile.RegionName || payload.region,
        photoUrl: payload.photo_url,
        onlineStatus: profile.Online_Status || null,
      };
    }
    if (!selectedCustomer) {
      throw new Error('Không thể lưu hồ sơ khách hàng.');
    }
    req.auditDetails = { customerId: selectedCustomer.customerId, suid: payload.suid };

    res.json({
      success: true,
      customer: rememberCustomer(req.user.id, selectedCustomer),
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể chọn nhân vật này.'),
    });
  }
});

app.post('/api/customer/resolve-role-id', requireAuth, limitInteractive, async (req, res) => {
  try {
    const { role_id } = req.body || {};
    const resolved = await resolveCustomerByRoleIdOrSuid(role_id);
    req.auditDetails = { roleId: resolved.roleId, customerId: resolved.customerId };
    res.json({
      success: true,
      customer: rememberCustomer(req.user.id, resolved),
    });
  } catch (err) {
    const status = err?.status === 404 ? 404 : 400;
    res.status(status).json({
      success: false,
      message: publicError(req, err, 'Không tìm thấy khách hàng với Role ID này.'),
    });
  }
});

// Strictly per-user recent customers (CTV only sees their own prior orders / session picks — zero upstream quota!)
app.get('/api/customer/recent', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const customers = getRecentCustomersForUser(req.user, q);
  res.json({ success: true, customers, total: customers.length });
});

app.post('/api/customer/select-recent', requireAuth, limitInteractive, (req, res) => {
  const customerId = Number(req.body?.customerId || req.body?.customer_id || 0);
  if (!Number.isSafeInteger(customerId) || customerId <= 0) {
    return res.status(400).json({ success: false, message: 'Khách hàng gần đây không hợp lệ.' });
  }
  const owned = getRecentCustomersForUser(req.user, '').find(c => Number(c.customerId) === customerId);
  if (!owned) {
    return res.status(403).json({ success: false, message: 'Khách hàng này không thuộc lịch sử đơn của tài khoản bạn.' });
  }
  req.auditDetails = { customerId: owned.customerId, suid: owned.suid || undefined };
  res.json({
    success: true,
    customer: rememberCustomer(req.user.id, {
      customerId: owned.customerId,
      gameProfileId: owned.gameProfileId || null,
      nickname: owned.nickname,
      suid: owned.suid || '',
      roleId: owned.roleId || '',
      region: owned.region || '',
      photoUrl: owned.photoUrl || null,
    }),
  });
});

app.get('/api/customer/saved', requireAuth, requireAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const page = String(req.query.page || '1');
    const qs = new URLSearchParams({ page, per_page: req.query.paged === '1' ? '10' : '15' });
    if (q) qs.set('q', q);

    const r = await hnApiCall(`/api/customers?${qs.toString()}`);
    const list = Array.isArray(r?.data?.data) ? r.data.data : [];
    res.json({
      success: true,
      customers: list,
      pageInfo: req.query.paged === '1' ? {
        customers: {
          total: r?.data?.total,
          more: r?.data?.total != null ? Number(page) * 10 < r.data.total : list.length === 10,
          nextPage: Number(page) + 1
        }
      } : undefined,
      total: r?.data?.total || list.length,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể tải danh sách khách hàng.'),
    });
  }
});

app.get('/api/customer/saved/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const r = await hnApiCall(`/api/customers/${encodeURIComponent(req.params.id)}`);
    const c = r?.data;
    if (!c?.id) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy khách hàng.' });
    }
    const latestProfile =
      Array.isArray(c.game_profiles) && c.game_profiles.length > 0 ? c.game_profiles[0] : null;

    res.json({
      success: true,
      customer: {
        customerId: c.id,
        gameProfileId: latestProfile?.id ?? null,
        nickname: c.nickname || latestProfile?.nickname || `Khách #${c.id}`,
        suid: c.suid || latestProfile?.suid || '',
        roleId: c.role_id || null,
        photoUrl: latestProfile?.photo_url || null,
        region: latestProfile?.region_name || latestProfile?.region || '',
        onlineStatus: latestProfile?.Online_Status || null,
      },
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Lỗi khi lấy chi tiết khách hàng.'),
    });
  }
});

// ============================================================================
// ORDER TRACKING HELPERS (CLOUDFLARE DIRECT — TIM, SAO, FAN, BÀI VIẾT, LƯỢT XEM)
// Render only generates deterministic HMAC URLs (zero Render tracking traffic).
// ============================================================================
const orderTrackLimits = new Map();
const orderTrackCache = new Map();
const orderTrackPending = new Map();

const ORDER_TRACK_CATEGORIES = {
  buff_tim: {
    code: 'bt',
    label: 'Buff Tim',
    kicker: 'THEO DÕI ĐƠN BUFF TIM',
    unit: 'tim',
    runStepTitle: 'Đang gửi tim',
    apiPath: '/api/buff-tim-orders',
    hasStatusGroup: true,
    primaryStat: 'likes',
  },
  buff_sao: {
    code: 'bs',
    label: 'Buff Sao',
    kicker: 'THEO DÕI ĐƠN BUFF SAO',
    unit: 'sao',
    runStepTitle: 'Đang buff sao nhà',
    apiPath: '/api/buff-sao-orders',
    hasStatusGroup: true,
    primaryStat: 'homeLikes',
  },
  buff_fan: {
    code: 'bf',
    label: 'Tăng Fan',
    kicker: 'THEO DÕI ĐƠN TĂNG FAN',
    unit: 'Fan',
    runStepTitle: 'Đang tăng Fan',
    apiPath: '/api/buff-fan-orders',
    hasStatusGroup: true,
    primaryStat: 'followers',
  },
  buff_buoc_chan: {
    code: 'bc',
    label: 'Tăng Bước Chân',
    kicker: 'THEO DÕI ĐƠN BƯỚC CHÂN',
    unit: 'bước chân',
    runStepTitle: 'Đang tăng bước chân',
    apiPath: '/api/buff-buoc-chan-orders',
    hasStatusGroup: true,
    primaryStat: 'visits',
  },
  guestbook: {
    code: 'gb',
    label: 'Bài viết',
    kicker: 'THEO DÕI ĐƠN BÀI VIẾT',
    unit: 'bài viết',
    runStepTitle: 'Đang kí tường lưu bút',
    apiPath: '/api/guestbook-orders',
    hasStatusGroup: false,
    primaryStat: null,
  },
  buff_luot_xem: {
    code: 'bx',
    label: 'Lượt xem hồ sơ',
    kicker: 'THEO DÕI ĐƠN LƯỢT XEM',
    unit: 'lượt xem',
    runStepTitle: 'Đang tăng lượt xem hồ sơ',
    apiPath: '/api/buff-luot-xem-orders',
    hasStatusGroup: true,
    primaryStat: 'profileVisits',
  },
};
const ORDER_TRACK_BY_CODE = Object.fromEntries(
  Object.entries(ORDER_TRACK_CATEGORIES).map(([cat, cfg]) => [cfg.code, { category: cat, ...cfg }])
);

function checkBoundedBucket(map, key, limit, windowMs, maxSize = 1500) {
  const now = Date.now();
  let bucket = map.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (map.size >= maxSize) {
      let checked = 0;
      for (const [k, v] of map) {
        if (!v || now >= v.resetAt || map.size >= maxSize) map.delete(k);
        checked += 1;
        if (map.size < maxSize || checked >= 12) break;
      }
    }
    bucket = { count: 0, resetAt: now + windowMs };
  }
  bucket.count += 1;
  map.set(key, bucket);
  return {
    allowed: bucket.count <= limit,
    retrySec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
  };
}

function trackingUrl(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const backendHost = String(process.env.RENDER_EXTERNAL_HOSTNAME || '').trim().toLowerCase();
  const paired = crypto.createHash('sha256').update(backendHost).digest('hex') === '017d3de163205913a24eec634a3aad9df9434e824c4fd8c03e029aa2b9b8a697';
  const rawOrigin = String(process.env.TRACK_ORIGIN || '').trim().replace(/\/+$/, '');
  const origin = rawOrigin || (paired ? 'https://ebongiu-track.ebongiu-pt.workers.dev' : '');
  if (origin) {
    try {
      const url = new URL(origin);
      if (url.protocol === 'https:' && url.hostname.toLowerCase() !== backendHost && !url.username && !url.password && url.href === url.origin + '/') {
        return url.origin + '/o/#' + token;
      }
    } catch {}
    return null;
  }
  if (process.env.RENDER || process.env.NODE_ENV === 'production') return null;
  return '/track/order/' + token;
}

function getOrderTrackSigningKey() {
  const explicit = String(process.env.TRACK_SIGN_KEY || '').trim();
  if (explicit.length >= 32) {
    return crypto.createHash('sha256').update(explicit, 'utf8').digest();
  }
  const email = String(db.settings?.hoanNguyen?.email || '').trim().toLowerCase();
  const pass = String(db.settings?.hoanNguyen?.password || '');
  if (email && pass) {
    return crypto.createHmac('sha256', 'ebongiu-order-track-v1')
      .update(email + '\0' + pass, 'utf8')
      .digest();
  }
  return null;
}

function orderTrackSignature(category, id) {
  const key = getOrderTrackSigningKey();
  if (!key) return null;
  return crypto.createHmac('sha256', key)
    .update('order:' + category + ':' + id, 'utf8')
    .digest('base64url')
    .slice(0, 32);
}

function orderCustomerUrl(category, id) {
  const cfg = ORDER_TRACK_CATEGORIES[category];
  if (!cfg || !/^[1-9]\d{0,15}$/.test(String(id))) return null;
  const sig = orderTrackSignature(category, id);
  if (!sig) return null;
  return trackingUrl(cfg.code + '_' + id + '_' + sig);
}

function resolveCustomerTrackUrl(order) {
  if (!order || !order.remoteOrderId) return null;
  if (Object.hasOwn(ORDER_TRACK_CATEGORIES, order.category)) return orderCustomerUrl(order.category, order.remoteOrderId);
  return null;
}

function toOptionalNonNegInt(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

function sanitizePublicPhotoUrl(raw) {
  const normalized = sanitizeImageUrl(raw);
  if (!normalized) return null;
  try {
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    if (u.username || u.password) return null;
    if (/hoannguyen/i.test(normalized)) return null;
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return null;
    return normalized.slice(0, 500);
  } catch {
    return null;
  }
}

function sanitizePublicOrderNote(rawNote) {
  let s = sanitizeUpstreamText(String(rawNote || '').trim());
  s = s.replace(/https?:\/\/\S+/gi, '').replace(/\b[a-z0-9-]+\.(?:com|vn|net|org|dev|io|us)\b/gi, '').trim().slice(0, 180);
  if (!s || /hoannguyen/i.test(s)) return null;
  return s;
}

function translateOrderWaitNotice(rawKey, category) {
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
    const unit = ORDER_TRACK_CATEGORIES[category]?.unit || 'lượt';
    return `Đã chạm giới hạn nhận ${unit} trong ngày. Hệ thống sẽ tự động chạy tiếp sau khi reset (07:00 sáng).`;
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
  const cleaned = sanitizePublicOrderNote(s);
  if (cleaned && /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(cleaned)) {
    return cleaned;
  }
  return 'Đơn đang tạm chờ điều kiện phù hợp trong game để tiếp tục chạy.';
}

function extractPublicOrderCustomer(row, localOrder = null) {
  const rawCust = row?.customer && typeof row.customer === 'object' ? row.customer : null;
  const rawProfile = row?.game_profile && typeof row.game_profile === 'object' ? row.game_profile : null;
  const nickname = String(
    rawProfile?.nickname || rawCust?.nickname || localOrder?.customer?.nickname || 'Khách hàng'
  ).trim().slice(0, 100);
  const avatarUrl = sanitizePublicPhotoUrl(rawProfile?.photo_url ?? rawCust?.photo_url ?? null);
  const level = toOptionalNonNegInt(rawProfile?.achievement_level ?? rawCust?.achievement_level);
  const regionName = resolveRegionName(rawProfile?.region, rawProfile?.region_name);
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
  return {
    nickname,
    ...(avatarUrl && { avatarUrl }),
    ...(level !== undefined && { level }),
    ...(regionName && { regionName }),
    ...(stats && { stats }),
  };
}

function buildPublicOrderTrackView(category, row, localOrder = null) {
  const cfg = ORDER_TRACK_CATEGORIES[category];
  if (!cfg || !row) return null;
  const rawStatus = String(row.status || localOrder?.status || 'pending').trim().toLowerCase();
  const totalCnt = Math.max(0, Number(row.total_cnt ?? localOrder?.totalCnt ?? 0));
  const rawCompleted = Math.max(0, Number(row.completed_cnt ?? localOrder?.completedCnt ?? 0));
  const completedCnt = totalCnt > 0 ? Math.min(totalCnt, rawCompleted) : rawCompleted;
  const sendingCnt = Math.max(0, Number(row.sending_cnt ?? localOrder?.sendingCnt ?? 0));
  const remainingCnt = Math.max(0, totalCnt - completedCnt);
  const isCompleted = rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'finished';
  const isCancelled = rawStatus === 'cancelled' || rawStatus === 'canceled';
  const isFailed = rawStatus === 'failed' || rawStatus === 'error';
  const isTerminal = isCompleted || isCancelled || isFailed;
  const isActive = isTerminal ? false : Boolean(row.is_active ?? localOrder?.isActive ?? true);
  const pct = isCompleted ? 100 : (totalCnt > 0 ? Math.min(100, Math.round((completedCnt / totalCnt) * 100)) : 0);

  const waitingInQueue = Boolean(row.waiting_for_order_id || row.waiting_for_turn);
  const waitNotice = isTerminal ? null : translateOrderWaitNotice(row.latest_wait_error_key, category);
  const presence = category === 'buff_tim' ? sanitizePublicOrderNote(row.customer_presence) : null;
  const presenceOnline = category === 'buff_tim' && typeof row.customer_presence_online === 'boolean' ? row.customer_presence_online : null;
  const homePartyOpen = category === 'buff_sao' && typeof row.home_party_open === 'boolean' ? row.home_party_open : null;
  const homePartyPresence = category === 'buff_sao' ? sanitizePublicOrderNote(row.home_party_presence) : null;
  const homePartyNote = category === 'buff_sao' && !isTerminal ? sanitizePublicOrderNote(row.home_party_note) : null;
  const awaitingVerify = !isTerminal && (
    (category === 'buff_sao' && Boolean(row.awaiting_like_verify)) ||
    (category === 'buff_buoc_chan' && Boolean(row.awaiting_visit_verify))
  );
  const guestbookMessage = category === 'guestbook' ? sanitizePublicOrderNote(row.guest_book_message || '') : null;

  let statusText = 'Chờ xử lý';
  let statusHint = '';
  if (isCompleted) {
    statusText = 'Hoàn thành';
    statusHint = `Đơn đã hoàn thành đủ ${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}.`;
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
      statusHint = `Đã đủ ${totalCnt.toLocaleString('vi-VN')} ${cfg.unit} — hệ thống đang đối soát & chốt hoàn thành đơn.`;
    } else if (sendingCnt > 0) {
      statusHint = `Hệ thống đang đẩy tiến độ (+${sendingCnt.toLocaleString('vi-VN')} ${cfg.unit} đang gửi).`;
    } else {
      statusHint = `Hệ thống đang xử lý đơn — còn lại ${remainingCnt.toLocaleString('vi-VN')} ${cfg.unit}.`;
    }
  } else {
    statusText = 'Đang tiếp nhận';
    statusHint = 'Đơn đã vào hàng đợi và sẽ tự động bắt đầu ngay khi đến lượt.';
  }

  const createdAt = row.created_at || localOrder?.createdAt || null;
  const updatedAt = row.updated_at || null;
  const lastAssignedAt = row.last_assigned_at || localOrder?.lastAssignedAt || null;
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
    ? `Đã hoàn tất đủ ${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}`
    : (isCancelled || isFailed)
      ? `Dừng ở ${completedCnt.toLocaleString('vi-VN')}/${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}`
      : !isActive
        ? `Tạm dừng ở ${completedCnt.toLocaleString('vi-VN')}/${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}`
        : waitNotice
          ? `Đã chạy ${completedCnt.toLocaleString('vi-VN')}/${totalCnt.toLocaleString('vi-VN')} ${cfg.unit} · Tạm chờ mở lại`
          : runStepState === 'active'
            ? `Đã đạt ${completedCnt.toLocaleString('vi-VN')}/${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}${sendingCnt > 0 ? ` · Đang gửi +${sendingCnt.toLocaleString('vi-VN')}` : ''}`
            : `Chuẩn bị chạy ${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}`;

  const finishStepState = isCompleted ? 'done' : (isCancelled || isFailed) ? 'error' : 'pending';
  const finishStepTitle = isCancelled ? 'Đơn đã hủy' : isFailed ? 'Đơn gặp lỗi' : 'Hoàn thành đơn';
  const finishStepDesc = isCompleted
    ? `Đã hoàn thành 100% gói ${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}`
    : isCancelled
      ? 'Đơn đã được hủy theo yêu cầu'
      : isFailed
        ? 'Vui lòng liên hệ hỗ trợ để kiểm tra đơn'
        : remainingCnt === 0 && totalCnt > 0
          ? 'Đã đạt 100% số lượng — đang chốt hoàn thành đơn'
          : `Còn lại ${remainingCnt.toLocaleString('vi-VN')} ${cfg.unit} để hoàn tất`;

  const workflow = [
    { key: 'received', title: 'Tiếp nhận đơn', desc: `Đã tạo gói ${totalCnt.toLocaleString('vi-VN')} ${cfg.unit}`, state: 'done', time: createdAt },
    { key: 'queued', title: 'Xếp hàng & kết nối', desc: queueStepDesc, state: queueStepState, time: null },
    { key: 'running', title: cfg.runStepTitle, desc: runStepDesc, state: runStepState, time: lastAssignedAt || (startedRunning ? updatedAt : null) },
    { key: 'completed', title: finishStepTitle, desc: finishStepDesc, state: finishStepState, time: isTerminal ? (completedAt || updatedAt) : null },
  ];

  const summaryByCat = {
    buff_tim: `Buff ${totalCnt.toLocaleString('vi-VN')} Tim`,
    buff_sao: `Buff ${totalCnt.toLocaleString('vi-VN')} Sao`,
    buff_fan: `Tăng ${totalCnt.toLocaleString('vi-VN')} Fan`,
    buff_buoc_chan: `Tăng ${totalCnt.toLocaleString('vi-VN')} Bước chân`,
    guestbook: `Kí tường ${totalCnt.toLocaleString('vi-VN')} bài viết`,
    buff_luot_xem: `Tăng ${totalCnt.toLocaleString('vi-VN')} Lượt xem`,
  };
  const customer = extractPublicOrderCustomer(row, localOrder);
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
    summary: summaryByCat[category] || cfg.label,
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

async function findSourceTrackedOrder(category, id) {
  const cfg = ORDER_TRACK_CATEGORIES[category];
  if (!cfg) return null;
  const searchOne = async (group) => {
    const qs = group
      ? `?status_group=${encodeURIComponent(group)}&search=${encodeURIComponent(id)}&per_page=100`
      : `?search=${encodeURIComponent(id)}&per_page=100`;
    const list = await hnApiCall(`${cfg.apiPath}${qs}`, 'GET', null, true, 12000);
    if (list?.success !== true || !Array.isArray(list.data?.data)) {
      throw new Error('Chưa đọc được trạng thái đơn từ nguồn.');
    }
    return list.data.data.find(o => o && String(o.id) === String(id)) || null;
  };
  if (cfg.hasStatusGroup) {
    const activeHit = await searchOne('active');
    if (activeHit) return activeHit;
    const completedHit = await searchOne('completed');
    if (completedHit) return completedHit;
  } else {
    const hit = await searchOne(null);
    if (hit) return hit;
  }
  try {
    const direct = await hnApiCall(`${cfg.apiPath}/${encodeURIComponent(id)}`, 'GET', null, true, 10000);
    if (direct?.success && direct.data && String(direct.data.id) === String(id)) {
      const { tasks: _ignoredTasks, ...row } = direct.data;
      return row;
    }
  } catch (err) {
    if (err?.status && err.status !== 404) throw err;
  }
  return null;
}

async function readTrackedOrderProgress(category, id) {
  const lo = db.localOrders.find(o => o.category === category && String(o.remoteOrderId) === String(id)) || null;
  const row = await findSourceTrackedOrder(category, id);
  if (row) {
    if (lo && lo.status !== 'cancelled') {
      lo.status = row.status || lo.status;
      if (row.is_active !== undefined) lo.isActive = Boolean(row.is_active);
      if (row.total_cnt != null) lo.totalCnt = Number(row.total_cnt);
      if (row.completed_cnt != null) lo.completedCnt = Number(row.completed_cnt);
      if (row.sending_cnt != null) lo.sendingCnt = Number(row.sending_cnt);
      if (row.last_assigned_at) lo.lastAssignedAt = row.last_assigned_at;
    }
    return buildPublicOrderTrackView(category, row, lo);
  }
  if (lo && lo.status === 'cancelled') {
    return buildPublicOrderTrackView(category, {
      id: Number(lo.remoteOrderId),
      status: 'cancelled',
      is_active: false,
      total_cnt: lo.totalCnt || 0,
      completed_cnt: lo.completedCnt || 0,
      sending_cnt: 0,
      created_at: lo.createdAt,
      customer: lo.customer,
    }, lo);
  }
  return null;
}

function verifyOrderTrackToken(req, res) {
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  const match = /^(bt|bs|bf|bc|gb|bx)_([1-9]\d{0,15})_([A-Za-z0-9_-]{32})$/.exec(String(req.params.token || ''));
  if (!match) {
    res.status(404).json({ success: false, message: 'Không tìm thấy đơn theo dõi.' });
    return null;
  }
  const cfg = ORDER_TRACK_BY_CODE[match[1]];
  if (!cfg) {
    res.status(404).json({ success: false, message: 'Không tìm thấy đơn theo dõi.' });
    return null;
  }
  const expected = orderTrackSignature(cfg.category, match[2]);
  if (!expected || !crypto.timingSafeEqual(Buffer.from(match[3]), Buffer.from(expected))) {
    res.status(404).json({ success: false, message: 'Không tìm thấy đơn theo dõi.' });
    return null;
  }
  return { category: cfg.category, code: cfg.code, id: match[2] };
}

app.get('/track/order/:token', (req, res) => {
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    return res.status(404).type('text/plain; charset=utf-8').send('Liên kết theo dõi không khả dụng trên tên miền này.');
  }
  const tok = String(req.params.token || '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(tok)) return res.status(404).type('text/plain; charset=utf-8').send('Liên kết theo dõi không hợp lệ.');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const sharedUrl = trackingUrl(tok);
  if (sharedUrl?.startsWith('https://')) return res.redirect(302, sharedUrl);
  res.sendFile(path.join(__dirname, 'tracking/page.html'));
});
app.use('/track', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.status(404).type('text/plain; charset=utf-8').send('Liên kết theo dõi không khả dụng.');
});

app.get('/api/public/order-track/:token', asyncRoute(async (req, res) => {
  // In production/Render, Cloudflare Worker serves /api/public/order-track/* directly from HoanNguyen (0 Render load).
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    return res.status(404).json({ success: false, message: 'Không tìm thấy đơn theo dõi.' });
  }
  const verified = verifyOrderTrackToken(req, res);
  if (!verified) return;
  const { category, id } = verified;
  const cacheKey = `${category}:${id}`;
  const missing = () => res.status(404).json({ success: false, message: 'Không tìm thấy đơn theo dõi hoặc đơn đã bị xóa.' });
  const ip = getClientIp(req);
  const ipLimit = checkBoundedBucket(orderTrackLimits, `ip:${ip}`, 30, 60000, 1500);
  if (!ipLimit.allowed) {
    return res.set('Retry-After', String(ipLimit.retrySec)).status(429).json({
      success: false,
      message: 'Bạn tải dữ liệu quá nhanh. Vui lòng đợi ít giây rồi thử lại.',
    });
  }
  const ordLimit = checkBoundedBucket(orderTrackLimits, `ord:${cacheKey}`, 40, 60000, 1500);
  if (!ordLimit.allowed) {
    return res.set('Retry-After', String(ordLimit.retrySec)).status(429).json({
      success: false,
      message: 'Đơn này đang được kiểm tra quá nhiều lần. Vui lòng đợi một phút rồi tải lại.',
    });
  }
  const now = Date.now();
  const wantRefresh = req.query.refresh === '1';
  const entry = orderTrackCache.get(cacheKey);
  if (entry) {
    const isTerminalCached = Boolean(entry.order?.isTerminal);
    const refreshDedupeMs = isTerminalCached ? 30000 : 4000;
    const canReuse = wantRefresh ? (now - (entry.fetchedAt || 0) < refreshDedupeMs) : (now < entry.until);
    if (canReuse) {
      return entry.order ? res.json({ success: true, cached: true, order: entry.order }) : missing();
    }
  }
  let pending = orderTrackPending.get(cacheKey);
  if (!pending) {
    pending = readTrackedOrderProgress(category, id).then(order => {
      if (orderTrackCache.size >= 500) orderTrackCache.delete(orderTrackCache.keys().next().value);
      const t = Date.now();
      const ttlMs = order?.isTerminal ? 300000 : 8000;
      orderTrackCache.set(cacheKey, { order, fetchedAt: t, until: t + ttlMs });
      return order;
    }).finally(() => orderTrackPending.delete(cacheKey));
    orderTrackPending.set(cacheKey, pending);
  }
  try {
    const order = await pending;
    return order ? res.json({ success: true, cached: false, order }) : missing();
  } catch {
    if (entry?.order) {
      return res.status(503).json({
        success: false,
        message: 'Chưa cập nhật được tiến độ mới nhất từ hệ thống. Vui lòng bấm "Tải lại dữ liệu" sau ít giây.',
      });
    }
    return res.status(503).json({ success: false, message: 'Chưa tải được tiến độ đơn. Vui lòng tải lại sau.' });
  }
}));

// ============================================================================
// IDENTITY EXTRACTION TOOL: LIVE GAME CLIENTS, NAME <-> ROLE ID / SUID
// ============================================================================
app.get('/api/tools/game-clients', requireAuth, async (req, res) => {
  try {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const age = Date.now() - (lastWsClientStatus.checkedAt || 0);
    if (!force && lastWsClientStatus.connected && lastWsClientStatus.availableClients !== null && age < 8000) {
      return res.json({
        success: true,
        connected: true,
        availableClients: lastWsClientStatus.availableClients,
        quota: getPublicWsQuota(),
        checkedAt: new Date(lastWsClientStatus.checkedAt).toISOString(),
        cached: true,
      });
    }
    const status = await withWsSlot(req.user.id, () => checkGameClientsByWebSocket(4000));
    res.json({
      success: true,
      connected: Boolean(status.connected),
      availableClients: status.availableClients,
      quota: status.quota ?? getPublicWsQuota(),
      checkedAt: status.checkedAt,
      cached: false,
    });
  } catch (err) {
    res.status(err?.status === 429 ? 429 : 502).json({
      success: false,
      connected: false,
      availableClients: null,
      quota: getPublicWsQuota(),
      message: publicError(req, err, 'Không thể lấy trạng thái client game từ nguồn.'),
    });
  }
});

app.post('/api/tools/identity/lookup', requireAuth, limitInteractive, async (req, res) => {
  try {
    const rawQuery = typeof req.body?.query === 'string' ? sanitizeSearchNickname(req.body.query) : '';
    const requestedMode = ['auto', 'name', 'role_id', 'suid'].includes(req.body?.mode) ? req.body.mode : 'auto';
    if (!rawQuery || rawQuery.length > 80) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập Tên nhân vật, ID Game (Role ID) hoặc SUID cần trích xuất.' });
    }

    const resolveBySuid = async (suid, canonicalRoleId, resolvedBy) => {
      try {
        const wasCached = Boolean(wsProfileDetailCache.get(String(suid))?.until > Date.now());
        const detail = await cachedRequestProfileDetail(req.user, suid, 6000, { req, isTool: true });
        const player = normalizeIdentityPlayerFromDetail(detail, suid);
        if (!player.suid) {
          return {
            found: false,
            cached: wasCached,
            decoded: { suid, roleId: canonicalRoleId || encodeSuidToRoleId(suid) },
            players: [],
          };
        }
        return {
          found: true,
          cached: wasCached,
          resolvedBy,
          decoded: { suid: player.suid, roleId: player.roleId },
          players: [player],
        };
      } catch (err) {
        const msg = String(err?.message || '');
        if (/không nhận được hồ sơ|not found|không tìm thấy/i.test(msg)) {
          return {
            found: false,
            cached: false,
            decoded: { suid, roleId: canonicalRoleId || encodeSuidToRoleId(suid) },
            players: [],
            notFoundMessage: msg,
          };
        }
        throw err;
      }
    };

    const searchByName = async (nickname) => {
      let profiles = [];
      let fallbackSource = null;
      let cached = false;
      try {
        const searchRes = await cachedSearchInGame(req.user, nickname, 7000, { req, isTool: true });
        profiles = searchRes.profiles.slice(0, 100);
        fallbackSource = searchRes.fallbackSource;
        cached = Boolean(searchRes.cached);
      } catch (searchErr) {
        if (isWsSearchQuotaError(searchErr)) {
          const fallbackRows = await lookupExactCustomerFallback(nickname, req.user);
          if (fallbackRows.length > 0) {
            profiles = fallbackRows;
            fallbackSource = 'exact_record';
          } else {
            throw searchErr;
          }
        } else {
          throw searchErr;
        }
      }
      const players = profiles
        .map(normalizeIdentityPlayerFromSearch)
        .filter((p) => p.suid);
      return {
        resolvedBy: 'name',
        cached,
        fallbackSource,
        players,
      };
    };

    let result;
    if (requestedMode === 'role_id') {
      const decodedSuid = decodeRoleIdToSuid(rawQuery);
      if (!decodedSuid) {
        return res.status(400).json({
          success: false,
          message: 'ID Game (Role ID) chưa đúng định dạng 12 ký tự (VD: RK8C-CKHL-LMGG). Lưu ý không chứa 0, 1, I, O.',
        });
      }
      const canonicalRoleId = encodeSuidToRoleId(decodedSuid);
      result = await resolveBySuid(decodedSuid, canonicalRoleId, 'role_id');
      req.auditDetails = { query: canonicalRoleId, mode: 'role_id', resultCount: result.players.length };
      return res.json({
        success: true,
        query: rawQuery,
        mode: 'role_id',
        resolvedBy: 'role_id',
        cached: Boolean(result.cached),
        decoded: result.decoded,
        notFoundInGame: !result.found,
        availableClients: lastWsClientStatus.availableClients,
        quota: getPublicWsQuota(),
        ...lookupPage(req, 'players', result.players),
      });
    }

    if (requestedMode === 'suid') {
      if (!/^\d{1,20}$/.test(rawQuery)) {
        return res.status(400).json({ success: false, message: 'ID số (SUID) phải là chuỗi chữ số hợp lệ (VD: 1070894579678792892).' });
      }
      const canonicalRoleId = encodeSuidToRoleId(rawQuery);
      if (!canonicalRoleId) {
        return res.status(400).json({ success: false, message: 'ID số (SUID) nằm ngoài phạm vi hợp lệ của Play Together.' });
      }
      result = await resolveBySuid(rawQuery, canonicalRoleId, 'suid');
      req.auditDetails = { query: rawQuery, mode: 'suid', resultCount: result.players.length };
      return res.json({
        success: true,
        query: rawQuery,
        mode: 'suid',
        resolvedBy: 'suid',
        cached: Boolean(result.cached),
        decoded: result.decoded,
        notFoundInGame: !result.found,
        availableClients: lastWsClientStatus.availableClients,
        quota: getPublicWsQuota(),
        ...lookupPage(req, 'players', result.players),
      });
    }

    if (requestedMode === 'name') {
      result = await searchByName(rawQuery);
      req.auditDetails = { nickname: rawQuery, mode: 'name', resultCount: result.players.length };
      return res.json({
        success: true,
        query: rawQuery,
        mode: 'name',
        resolvedBy: 'name',
        cached: Boolean(result.cached),
        ...(result.fallbackSource ? { fallbackSource: result.fallbackSource } : {}),
        availableClients: lastWsClientStatus.availableClients,
        quota: getPublicWsQuota(),
        ...lookupPage(req, 'players', result.players),
      });
    }

    // AUTO MODE: detect Role ID (delimited or compact), SUID (15-20 digits), or Character Name
    if (ROLE_ID_DELIMITED_RE.test(rawQuery)) {
      const decodedSuid = decodeRoleIdToSuid(rawQuery);
      if (decodedSuid) {
        const canonicalRoleId = encodeSuidToRoleId(decodedSuid);
        result = await resolveBySuid(decodedSuid, canonicalRoleId, 'role_id');
        req.auditDetails = { query: canonicalRoleId, mode: 'role_id', resultCount: result.players.length };
        return res.json({
          success: true,
          query: rawQuery,
          mode: 'auto',
          resolvedBy: 'role_id',
          decoded: result.decoded,
          notFoundInGame: !result.found,
          availableClients: lastWsClientStatus.availableClients,
          quota: getPublicWsQuota(),
          ...lookupPage(req, 'players', result.players),
        });
      }
    }

    if (SUID_STRICT_RE.test(rawQuery)) {
      const canonicalRoleId = encodeSuidToRoleId(rawQuery);
      if (canonicalRoleId) {
        result = await resolveBySuid(rawQuery, canonicalRoleId, 'suid');
        if (result.found) {
          req.auditDetails = { query: rawQuery, mode: 'suid', resultCount: result.players.length };
          return res.json({
            success: true,
            query: rawQuery,
            mode: 'auto',
            resolvedBy: 'suid',
            decoded: result.decoded,
            notFoundInGame: false,
            availableClients: lastWsClientStatus.availableClients,
            quota: getPublicWsQuota(),
            ...lookupPage(req, 'players', result.players),
          });
        }
        // Fallback: maybe a player literally has a 15+ digit numeric nickname
        const byName = await searchByName(rawQuery);
        if (byName.players.length > 0) {
          req.auditDetails = { nickname: rawQuery, mode: 'name', resultCount: byName.players.length };
          return res.json({
            success: true,
            query: rawQuery,
            mode: 'auto',
            resolvedBy: 'name',
            availableClients: lastWsClientStatus.availableClients,
            quota: getPublicWsQuota(),
            ...lookupPage(req, 'players', byName.players),
          });
        }
        req.auditDetails = { query: rawQuery, mode: 'suid', resultCount: 0 };
        return res.json({
          success: true,
          query: rawQuery,
          mode: 'auto',
          resolvedBy: 'suid',
          decoded: result.decoded,
          notFoundInGame: true,
          availableClients: lastWsClientStatus.availableClients,
          quota: getPublicWsQuota(),
          players: [],
        });
      }
    }

    if (ROLE_ID_COMPACT_RE.test(rawQuery)) {
      const decodedSuid = decodeRoleIdToSuid(rawQuery);
      if (decodedSuid) {
        const canonicalRoleId = encodeSuidToRoleId(decodedSuid);
        const byRole = await resolveBySuid(decodedSuid, canonicalRoleId, 'role_id');
        if (byRole.found) {
          req.auditDetails = { query: canonicalRoleId, mode: 'role_id', resultCount: byRole.players.length };
          return res.json({
            success: true,
            query: rawQuery,
            mode: 'auto',
            resolvedBy: 'role_id',
            decoded: byRole.decoded,
            notFoundInGame: false,
            availableClients: lastWsClientStatus.availableClients,
            quota: getPublicWsQuota(),
            ...lookupPage(req, 'players', byRole.players),
          });
        }
        const byName = await searchByName(rawQuery);
        req.auditDetails = { nickname: rawQuery, mode: 'name', resultCount: byName.players.length };
        return res.json({
          success: true,
          query: rawQuery,
          mode: 'auto',
          resolvedBy: byName.players.length > 0 ? 'name' : 'role_id',
          decoded: byRole.decoded,
          notFoundInGame: byName.players.length === 0,
          availableClients: lastWsClientStatus.availableClients,
          quota: getPublicWsQuota(),
          ...lookupPage(req, 'players', byName.players),
        });
      }
    }

    result = await searchByName(rawQuery);
    req.auditDetails = { nickname: rawQuery, mode: 'name', cached: Boolean(result.cached), resultCount: result.players.length };
    res.json({
      success: true,
      query: rawQuery,
      mode: 'auto',
      resolvedBy: 'name',
      cached: Boolean(result.cached),
      ...(result.fallbackSource ? { fallbackSource: result.fallbackSource } : {}),
      availableClients: lastWsClientStatus.availableClients,
      quota: getPublicWsQuota(),
      ...lookupPage(req, 'players', result.players),
    });
  } catch (err) {
    return sendLookupError(req, res, err, 'Lỗi khi trích xuất dữ liệu nhân vật từ client nguồn.', 400);
  }
});

app.post('/api/tools/identity/profile', requireAuth, limitInteractive, async (req, res) => {
  try {
    const rawSuid = typeof req.body?.suid === 'string' ? req.body.suid.trim() : '';
    const rawRoleId = typeof req.body?.role_id === 'string' ? req.body.role_id.trim() : '';
    const suid = /^\d{1,20}$/.test(rawSuid) ? rawSuid : decodeRoleIdToSuid(rawRoleId);
    if (!suid) {
      return res.status(400).json({ success: false, message: 'SUID hoặc Role ID không hợp lệ.' });
    }
    const wasCached = Boolean(wsProfileDetailCache.get(String(suid))?.until > Date.now());
    const detail = await cachedRequestProfileDetail(req.user, suid, 6000, { req, isTool: true });
    const player = normalizeIdentityPlayerFromDetail(detail, suid);
    req.auditDetails = { suid: player.suid, roleId: player.roleId, cached: wasCached };
    res.json({
      success: true,
      cached: wasCached,
      availableClients: lastWsClientStatus.availableClients,
      quota: getPublicWsQuota(),
      player,
    });
  } catch (err) {
    return sendLookupError(req, res, err, 'Không thể tải hồ sơ chi tiết của nhân vật này.', 400);
  }
});

// ============================================================================
// PLACE ORDER ENDPOINT (STRICT WALLET CHECK + SYSTEM ACTIVE CHECK)
// ============================================================================
app.post('/api/orders/place', requireAuth, financialGuard, limitInteractive, asyncRoute(async (req, res) => {
  let intent = null;
  let sourceDispatched = false;
  try {
    let user = req.user;
    const isAdmin = user.role === 'admin';
    const requestKey = req.body?.idempotency_key;
    if (typeof requestKey !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestKey)) {
      return res.status(400).json({ success: false, message: 'Thiếu mã chống trùng yêu cầu. Tải lại trang và thử lại.' });
    }
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
    const previous = db.orderIntents.find(i => i.userId === user.id && i.requestKey === requestKey);
    if (previous) {
      if (previous.payloadHash !== payloadHash) return res.status(409).json({ success: false, message: 'Mã yêu cầu đã được dùng với nội dung khác.' });
      if (previous.response) return res.status(previous.responseStatus || 200).json({ ...previous.response, userBalance: user.balance });
      return res.status(409).json({ success: false, code: 'ORDER_REVIEW_REQUIRED', message: 'Yêu cầu này đang xử lý hoặc chờ admin đối soát. Không gửi đơn mới để tránh trừ tiền hai lần.' });
    }
    const blockingIntent = db.orderIntents.find(i => i.userId === user.id && (i.status === 'uncertain' || i.requiresReview));
    if (blockingIntent) {
      const reviewMessage = blockingIntent.status === 'uncertain'
        ? 'Có đơn chưa xác định kết quả tại nguồn. Liên hệ admin đối soát trước khi đặt tiếp.'
        : 'Có đơn trước đó cần admin xác nhận đối soát trước khi đặt đơn tiếp. Vui lòng báo admin mở lại đặt đơn.';
      return res.status(409).json({ success: false, code: 'ORDER_REVIEW_REQUIRED', message: reviewMessage });
    }
    const {
      category,
      customer_id,
      game_profile_id,
      customer_snapshot,
      coin_price_package_id,
      min_coin_filter,
      fruit_item_id,
      total_cnt,
      mutation_list,
      variant_mode,
      price_package_id,
      expect_sale,
      expect_package_sale_id,
      guest_book_message,
      gift_id,
      gift_plant_id,
      message,
      confirm_duplicate_customer,
    } = req.body || {};

    if (!Object.hasOwn(CATEGORY_METADATA, category)) {
      return res.status(400).json({ success: false, message: 'Danh mục đặt đơn không hợp lệ.' });
    }
    const isWeatherBuff = category === 'weather_buff';
    if (!isWeatherBuff && (!Number.isSafeInteger(Number(customer_id)) || Number(customer_id) <= 0)) {
      return res.status(400).json({
        success: false,
        message: 'Vui lòng tìm và chọn nhân vật khách hàng trước khi tạo đơn.',
      });
    }

    const selection = isWeatherBuff ? null : chosenCustomers.get(`${user.id}:${customer_id}`);
    if (!isWeatherBuff && !isAdmin && (!selection || selection.until <= Date.now() ||
      Number(selection.customer.gameProfileId || 0) !== Number(game_profile_id || 0))) {
      return res.status(403).json({ success: false, message: 'Vui lòng tìm và chọn lại nhân vật bằng tài khoản của bạn trước khi đặt đơn.' });
    }
    const rawCatalog = await fetchScopedCatalogFromHoanNguyen(category, { force: true, timeoutMs: 5500 });

    // Check if the exact category (including separate fruit_coin vs fruit_by_fruit flags) is currently active on HoanNguyen
    const sysStatus = computeSystemStatus(rawCatalog.hnSettings);
    if (!sysStatus[category]) {
      return res.status(400).json({
        success: false,
        code: 'CATEGORY_INACTIVE',
        message: `Danh mục "${CATEGORY_METADATA[category]?.menuLabel || category}" hiện đang tạm ngưng hoạt động trên hệ thống máy chủ. Vui lòng quay lại sau!`,
      });
    }

    let apiPath = '';
    let hnPayload = {};
    let costPrice = 0;
    let sellPrice = 0;
    let orderSummary = '';
    let selectedWeatherPkg = null;
    let selectedPackageQuantity;

    if (category === 'fruit_coin') {
      apiPath = '/api/fruit-coin-orders';
      const pkg = rawCatalog.fruitCoinPackages.find((p) => Number(p.id) === Number(coin_price_package_id));
      if (!pkg || !enabled(pkg.is_active)) {
        return res.status(400).json({ success: false, message: 'Gói Xu nông trại không hợp lệ.' });
      }
      const tiers = rawCatalog.fruitStockMeta?.coin_tiers || [];
      const selectedTier =
        tiers.find((t) => Number(t.min_coin) === Number(min_coin_filter)) ||
        tiers.find((t) => t.is_default) ||
        tiers[0];
      const tierMarkup = Number(selectedTier?.markup_percent || 0);
      const priced = resolvePackageOrderPricing('fruit_coin', pkg, tierMarkup, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;

      orderSummary = `Gói ${Number(pkg.coin_quantity || pkg.quantity).toLocaleString('vi-VN')} Xu${selectedTier?.min_coin ? ` (Trái ≥ ${Number(selectedTier.min_coin).toLocaleString('vi-VN')} xu)` : ''
        }`;

      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        type: 'by_coin',
        coin_price_package_id: Number(pkg.id),
        min_coin_filter: selectedTier ? Number(selectedTier.min_coin) : undefined,
        expect_sale: !!useSale,
        expect_package_sale_id: useSale ? saleId : null,
        is_active: true,
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'fruit_by_fruit') {
      apiPath = '/api/fruit-coin-orders';
      const qty = Number(total_cnt);
      const muts = mutation_list === undefined ? [] : mutation_list;
      if (!validFruitInput(qty, muts)) return res.status(400).json({ success: false, message: 'Số lượng hoặc hệ đột biến không hợp lệ.' });
      const fi = rawCatalog.fruitItems.find((f) => Number(f.id) === Number(fruit_item_id));
      if (!fi || !enabled(fi.is_active)) {
        return res.status(400).json({ success: false, message: 'Loại trái cây không hợp lệ.' });
      }

      const preview = await hnApiCall('/api/order-pricing/preview-fruit', 'POST', {
        fruit_item_id: Number(fruit_item_id),
        total_cnt: qty,
        mutation_list: muts,
      });
      costPrice = Number(preview?.data?.total_price ?? 0);
      sellPrice = calculateFruitOrderSellingPrice(fi, qty, muts, user.productPrices);

      const mutNames = muts.map((m) => FRUIT_MUTATIONS[m]?.name || m).join(', ');
      orderSummary = `${qty.toLocaleString('vi-VN')} trái ${fi?.item?.name || `#${fruit_item_id}`}${mutNames ? ` [${mutNames}]` : ' [Thường]'
        }`;

      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        type: 'by_fruit',
        fruit_item_id: Number(fruit_item_id),
        total_cnt: qty,
        mutation_list: muts,
        variant_mode: 'select',
        is_active: true,
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'buff_tim') {
      apiPath = '/api/buff-tim-orders';
      const pkg = rawCatalog.buffTimPackages.find((p) => Number(p.id) === Number(price_package_id));
      if (!pkg || !enabled(pkg.is_active)) {
        return res.status(400).json({ success: false, message: 'Gói Buff Tim không hợp lệ.' });
      }
      const priced = resolvePackageOrderPricing('buff_tim', pkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      orderSummary = `Buff ${Number(pkg.quantity).toLocaleString('vi-VN')} Tim${useSale ? ' (Sale)' : ''}`;

      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        price_package_id: Number(pkg.id),
        total_cnt: Number(pkg.quantity),
        is_active: true,
        expect_sale: !!useSale,
        expect_package_sale_id: useSale ? saleId : null,
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'buff_luot_xem') {
      apiPath = CATEGORY_METADATA[category].apiOrderPath;
      const pkg = rawCatalog.buffLuotXemPackages.find(p => Number(p.id) === Number(price_package_id));
      if (!pkg || !enabled(pkg.is_active) || !validMoney(Number(pkg.total_price), false) ||
        !Number.isSafeInteger(Number(pkg.quantity)) || Number(pkg.quantity) <= 0) {
        return res.status(400).json({ success: false, message: 'Gói lượt xem hồ sơ không hợp lệ.' });
      }
      const priced = resolvePackageOrderPricing(category, pkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      selectedPackageQuantity = Number(pkg.quantity);
      orderSummary = `Gói ${selectedPackageQuantity.toLocaleString('vi-VN')} lượt xem hồ sơ${useSale ? ' (Sale)' : ''}`;
      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        price_package_id: Number(pkg.id),
        is_active: true,
        expect_sale: !!useSale,
        expect_package_sale_id: useSale ? saleId : null,
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'buff_fan') {
      apiPath = CATEGORY_METADATA[category].apiOrderPath;
      const pkg = rawCatalog.buffFanPackages.find(p => Number(p.id) === Number(price_package_id));
      if (!pkg || !enabled(pkg.is_active) || !validMoney(Number(pkg.total_price), false) ||
        !Number.isSafeInteger(Number(pkg.quantity)) || Number(pkg.quantity) <= 0) {
        return res.status(400).json({ success: false, message: 'Gói Tăng Fan không hợp lệ.' });
      }
      const priced = resolvePackageOrderPricing(category, pkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      selectedPackageQuantity = Number(pkg.quantity);
      orderSummary = `Gói ${selectedPackageQuantity.toLocaleString('vi-VN')} Fan${useSale ? ' (Sale)' : ''}`;
      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        price_package_id: Number(pkg.id),
        is_active: true,
        ...(useSale || Object.hasOwn(pkg, 'is_on_sale')
          ? { expect_sale: !!useSale, expect_package_sale_id: useSale ? saleId : null }
          : {}),
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'buff_buoc_chan') {
      apiPath = CATEGORY_METADATA[category].apiOrderPath;
      const pkg = rawCatalog.buffBuocChanPackages.find(p => Number(p.id) === Number(price_package_id));
      if (!pkg || !enabled(pkg.is_active) || !validMoney(Number(pkg.total_price), false) ||
        !Number.isSafeInteger(Number(pkg.quantity)) || Number(pkg.quantity) <= 0) {
        return res.status(400).json({ success: false, message: 'Gói Tăng Bước Chân không hợp lệ.' });
      }
      const priced = resolvePackageOrderPricing(category, pkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      selectedPackageQuantity = Number(pkg.quantity);
      orderSummary = `Gói ${selectedPackageQuantity.toLocaleString('vi-VN')} Bước chân${useSale ? ' (Sale)' : ''}`;
      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        price_package_id: Number(pkg.id),
        is_active: true,
        ...(useSale || Object.hasOwn(pkg, 'is_on_sale')
          ? { expect_sale: !!useSale, expect_package_sale_id: useSale ? saleId : null }
          : {}),
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'buff_sao') {
      apiPath = '/api/buff-sao-orders';
      const pkg = rawCatalog.buffSaoPackages.find((p) => Number(p.id) === Number(price_package_id));
      if (!pkg || !enabled(pkg.is_active)) {
        return res.status(400).json({ success: false, message: 'Gói Buff Sao không hợp lệ.' });
      }
      const priced = resolvePackageOrderPricing('buff_sao', pkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      orderSummary = `Buff ${Number(pkg.quantity).toLocaleString('vi-VN')} Sao${useSale ? ' (Sale)' : ''}`;

      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        price_package_id: Number(pkg.id),
        total_cnt: Number(pkg.quantity),
        is_active: true,
        expect_sale: !!useSale,
        expect_package_sale_id: useSale ? saleId : null,
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'guestbook') {
      apiPath = '/api/guestbook-orders';
      const pkg = rawCatalog.guestbookPackages.find((p) => Number(p.id) === Number(price_package_id));
      if (!pkg || !enabled(pkg.is_active)) {
        return res.status(400).json({ success: false, message: 'Gói Bài viết không hợp lệ.' });
      }
      if (typeof guest_book_message !== 'string' || !guest_book_message.trim() || guest_book_message.length > 100) {
        return res.status(400).json({ success: false, message: 'Vui lòng nhập nội dung bài viết lưu bút.' });
      }
      const priced = resolvePackageOrderPricing('guestbook', pkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      orderSummary = `Bài viết ${Number(pkg.quantity).toLocaleString('vi-VN')} lượt${useSale ? ' (Sale)' : ''}`;

      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        price_package_id: Number(pkg.id),
        guest_book_message: String(guest_book_message).trim(),
        is_active: true,
        ...(useSale || Object.hasOwn(pkg, 'is_on_sale')
          ? { expect_sale: !!useSale, expect_package_sale_id: useSale ? saleId : null }
          : {}),
      };
    } else if (category === 'farm_gift' || category === 'mail_gift') {
      apiPath = category === 'farm_gift' ? '/api/farm-gift-orders' : '/api/mail-gift-orders';
      const giftList = category === 'farm_gift' ? rawCatalog.farmGifts : rawCatalog.mailGifts;
      const gift = giftList.find((g) => Number(g.id) === Number(gift_id));
      const plantPkg = (gift?.gift_plants || []).find((gp) => Number(gp.id) === Number(gift_plant_id));
      if (!gift || !plantPkg || !enabled(gift.is_active) || !enabled(plantPkg.is_active) || (message && String(message).length > 500)) {
        return res.status(400).json({
          success: false,
          message: 'Gói quà tặng hiện không hoạt động hoặc không tồn tại.',
        });
      }
      const priced = resolvePackageOrderPricing(category, plantPkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      orderSummary = `${gift.item?.name || 'Quà'} × ${Number(plantPkg.quantity).toLocaleString('vi-VN')}${useSale ? ' (Sale)' : ''}`;

      const includeGiftSale = category === 'mail_gift' || useSale || Object.hasOwn(plantPkg, 'is_on_sale');
      hnPayload = {
        customer_id: Number(customer_id),
        game_profile_id: game_profile_id ? Number(game_profile_id) : undefined,
        gift_id: Number(gift.id),
        gift_plant_id: Number(plantPkg.id),
        message: category === 'mail_gift' ? String(message || 'Cảm ơn quý khách') : undefined,
        expect_sale: includeGiftSale ? !!useSale : undefined,
        expect_package_sale_id: includeGiftSale ? (useSale ? saleId : null) : undefined,
        is_active: true,
        confirm_duplicate_customer: !!confirm_duplicate_customer,
      };
    } else if (category === 'weather_buff') {
      apiPath = '/api/weather-buff-orders';
      const pkg = (rawCatalog.weatherPackages || []).find((p) => Number(p.id) === Number(price_package_id));
      if (!pkg || !enabled(pkg.is_active)) {
        return res.status(400).json({ success: false, message: 'Gói Buff Thời Tiết không hợp lệ hoặc đang tạm ngưng.' });
      }
      selectedWeatherPkg = pkg;
      const priced = resolvePackageOrderPricing('weather_buff', pkg, 0, user.productPrices, expect_sale !== false, expect_package_sale_id);
      if (priced.requestedSaleMissing) {
        return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Gói Sale đã hết slot hoặc vừa thay đổi giá. Vui lòng chọn lại gói khác!' });
      }
      const { calc, isOnSale: useSale, saleId } = priced;
      costPrice = calc.costEffective;
      sellPrice = calc.sellEffective;
      orderSummary = `Gói ${Number(pkg.quantity).toLocaleString('vi-VN')} lần (Chưa chọn thời tiết)${useSale ? ' [Sale]' : ''}`;

      hnPayload = {
        customer_count: 1,
        price_package_id: Number(pkg.id),
        expect_sale: !!useSale,
        expect_package_sale_id: useSale ? saleId : null,
      };
    } else {
      return res.status(400).json({ success: false, message: 'Danh mục đặt đơn không hợp lệ.' });
    }

    if (!validMoney(costPrice) || !validMoney(sellPrice, false) || sellPrice < costPrice) {
      throw new Error('Bảng giá không hợp lệ hoặc thấp hơn chi phí nguồn. Đã chặn đặt đơn; liên hệ admin.');
    }
    if (req.body.expected_price !== sellPrice) {
      return res.status(409).json({ success: false, code: 'PRICE_CHANGED', message: 'Giá đã thay đổi. Vui lòng làm mới bảng giá và xác nhận lại trước khi đặt đơn.' });
    }
    user = db.users.find(u => u.id === req.user.id);
    if (!user || user.isLocked || !storageHealthy) throw new Error('Tài khoản hoặc lưu trữ đã bị khóa. Đơn chưa được gửi.');
    const racedIntent = db.orderIntents.find(i => i.userId === user.id && i.requestKey === requestKey);
    if (racedIntent) {
      if (racedIntent.payloadHash !== payloadHash) return res.status(409).json({ success: false, message: 'Mã yêu cầu đã được dùng với nội dung khác.' });
      if (racedIntent.response) return res.status(racedIntent.responseStatus || 200).json({ ...racedIntent.response, userBalance: user.balance });
      return res.status(409).json({ success: false, code: 'ORDER_REVIEW_REQUIRED', message: 'Yêu cầu đã được tiếp nhận, không gửi lại trong khi đang chờ nguồn.' });
    }
    // Reserve funds synchronously and persist BEFORE any billable source request.
    if (!isAdmin && (!validMoney(user.balance) || user.balance < sellPrice)) {
      return res.status(400).json({
        success: false,
        code: 'INSUFFICIENT_BALANCE',
        message: `Số dư ví CTV không đủ để thanh toán đơn này (Số dư hiện tại: ${Number(
          user.balance || 0
        ).toLocaleString('vi-VN')}đ, Cần thanh toán: ${sellPrice.toLocaleString(
          'vi-VN'
        )}đ). Vui lòng nạp thêm tiền vào ví!`,
      });
    }

    intent = {
      id: crypto.randomUUID(), requestKey, payloadHash, userId: user.id, userName: user.name,
      category, customerId: isWeatherBuff ? null : Number(customer_id), expectedCost: costPrice, sellPrice,
      customer: isWeatherBuff ? { customerId: null, nickname: 'Chưa gán khách', suid: '' } : (selection?.customer || { customerId: Number(customer_id) }), summary: orderSummary,
      heldAmount: isAdmin ? 0 : sellPrice, status: 'processing', createdAt: new Date().toISOString()
    };
    if (!isAdmin) {
      user.balance -= sellPrice;
      db.transactions.unshift({
        id: intent.id, userId: user.id, userName: user.name, type: 'order_hold',
        amount: -sellPrice, balanceAfter: user.balance, note: `Giữ tiền cho yêu cầu ${intent.id}`, createdAt: intent.createdAt
      });
    }
    db.orderIntents.unshift(intent);
    req.auditDetails = { intentId: intent.id, category, customerId: intent.customerId, sellPrice, heldAmount: intent.heldAmount };
    await saveDb(db);
    sourceDispatched = true;
    const hnResult = await hnApiCall(apiPath, 'POST', hnPayload);

    if (hnResult?.needs_confirmation && hnResult?.code === 'duplicate_customer') {
      releaseIntent(intent, 'Nguồn yêu cầu xác nhận đơn trùng; đã trả khoản giữ tiền.');
      intent.status = 'confirmation_required';
      intent.response = {
        success: false,
        needs_confirmation: true,
        code: 'duplicate_customer',
        message:
          hnResult.message ||
          'Khách hàng này đang có đơn hàng đang chạy. Bạn có chắc chắn muốn tạo thêm đơn mới?',
      };
      req.needsSave = true;
      return res.json(intent.response);
    }

    if (!hnResult?.success) {
      throw Object.assign(new Error('Nguồn từ chối tạo đơn.'), { status: 400 });
    }

    const createdRemoteOrder = hnResult.data || {};
    const remoteOrderId = createdRemoteOrder.id || null;
    if (!Number.isSafeInteger(Number(remoteOrderId)) || Number(remoteOrderId) <= 0) throw new Error('Nguồn chưa trả mã đơn hợp lệ.');
    if (db.localOrders.some(order => order.category === category && String(order.remoteOrderId) === String(remoteOrderId))) {
      throw new Error('Nguồn trả mã đơn đã được liên kết. Cần admin đối soát trước khi ghi thêm giao dịch.');
    }
    const actualCost = createdRemoteOrder.total_price === undefined ? costPrice : Number(createdRemoteOrder.total_price);
    const needsReview = !validMoney(actualCost) || actualCost !== costPrice;
    if (validMoney(actualCost)) costPrice = actualCost;

    const profit = sellPrice - costPrice;
    let weatherShareData = null;
    if (isWeatherBuff) {
      weatherShareData = await hnApiCall(`/api/weather-buff-orders/${encodeURIComponent(remoteOrderId)}/share-link`, 'POST')
        .then((r) => (r?.success ? r.data : null))
        .catch(() => null);
    }
    const weatherMeta = isWeatherBuff
      ? normalizeWeatherMeta(
        {
          ...createdRemoteOrder,
          price_package_id: createdRemoteOrder.price_package_id ?? hnPayload.price_package_id,
          package_quantity: createdRemoteOrder.package_quantity ?? selectedWeatherPkg?.quantity ?? 0,
          customer_count: createdRemoteOrder.customer_count ?? 1,
          public_token: weatherShareData?.token || createdRemoteOrder.public_token || null,
          track_url: weatherShareData?.url || null,
        },
        null
      )
      : undefined;

    const localOrder = {
      id: `EBONGIU-${crypto.randomUUID()}`,
      intentId: intent.id,
      remoteOrderId,
      category,
      categoryName: CATEGORY_METADATA[category]?.menuLabel || category,
      apiOrderPath: apiPath,
      summary: isWeatherBuff ? formatWeatherOrderSummary(weatherMeta, orderSummary) : orderSummary,
      customer: isWeatherBuff
        ? { customerId: null, gameProfileId: null, nickname: 'Chưa gán khách', suid: '' }
        : {
          customerId: customer_id,
          gameProfileId: game_profile_id || null,
          nickname:
            createdRemoteOrder.customer?.nickname ||
            selection?.customer.nickname ||
            `Khách #${customer_id}`,
          suid: createdRemoteOrder.customer?.suid || selection?.customer.suid || '',
        },
      costPrice,
      markupAmount: profit,
      sellPrice,
      placedBy: {
        id: user.id,
        name: user.name,
        username: user.username,
        role: user.role,
      },
      status: createdRemoteOrder.status || 'pending',
      isActive: createdRemoteOrder.is_active ?? (isWeatherBuff ? false : true),
      totalCnt: createdRemoteOrder.total_cnt ?? createdRemoteOrder.package_quantity ?? hnPayload.total_cnt ?? selectedPackageQuantity ?? (selectedWeatherPkg?.quantity || 0),
      sendingCnt: createdRemoteOrder.sending_cnt ?? 0,
      completedCnt: createdRemoteOrder.completed_cnt ?? 0,
      failedCnt: createdRemoteOrder.failed_cnt ?? 0,
      note: createdRemoteOrder.price_adjustment_note || null,
      weather: weatherMeta,
      requiresReview: needsReview,
      createdAt: new Date().toISOString(),
    };

    db.localOrders.unshift(localOrder);
    orderCache = {};
    const debit = db.transactions.find(t => t.id === intent.id);
    if (debit) { debit.type = 'order_debit'; debit.note = `Tạo đơn ${localOrder.categoryName}: ${localOrder.summary}`; }
    intent.status = 'completed';
    intent.remoteOrderId = remoteOrderId;
    intent.actualCost = validMoney(actualCost) ? actualCost : null;
    req.auditDetails.remoteOrderId = remoteOrderId;
    req.auditDetails.requiresReview = needsReview;
    intent.requiresReview = needsReview;
    intent.response = {
      success: true,
      message: isWeatherBuff
        ? 'Tạo đơn Buff Thời Tiết thành công! Hãy gán khách hàng và chọn loại thời tiết để bật chạy.'
        : 'Tạo đơn hàng thành công!',
      order: publicOrder(localOrder, isAdmin),
      userBalance: user.balance,
    };
    req.needsSave = true;
    res.json(intent.response);
  } catch (err) {
    const definitiveRejection = err.status >= 400 && err.status < 500 || (err.status === 200 && err.data?.success === false);
    if (intent && sourceDispatched && !definitiveRejection) {
      intent.status = 'uncertain';
      intent.message = 'Chưa xác định nguồn đã tạo đơn hay chưa; khoản tiền vẫn được giữ để admin đối soát. Không đặt lại đơn này.';
      try { await saveDb(db); } catch { }
      return res.status(409).json({ success: false, code: 'ORDER_REVIEW_REQUIRED', message: intent.message });
    }
    if (intent && storageHealthy) {
      releaseIntent(intent, 'Nguồn từ chối đơn; đã trả khoản giữ tiền.');
      intent.status = 'rejected';
      const upstreamReason = String(err.data?.message || err.message || '');
      const isSaleRejection = /(sale|slot|giá|price|hết lượt|hết suất|khuyến mãi)/i.test(upstreamReason);
      intent.responseStatus = isSaleRejection ? 409 : 400;
      intent.response = isSaleRejection
        ? {
          success: false,
          code: 'PRICE_CHANGED',
          message: 'Gói Sale hiện đã hết slot hoặc không còn áp dụng cho đơn này. Tiền đã được hoàn lại ví — vui lòng chọn gói Sale khác hoặc gói Giá thường!',
        }
        : { success: false, message: 'Nguồn đã từ chối đơn. Khoản giữ tiền đã được trả lại.' };
      req.needsSave = true;
      return res.status(intent.responseStatus).json(intent.response);
    }
    res.status(err.status === 503 ? 503 : 400).json({
      success: false,
      message: publicError(req, err, 'Lỗi khi tạo đơn hàng.'),
    });
  }
}));

// ============================================================================
// ORDERS LIST & LIVE TELEMETRY SYNC (STRICT ISOLATION FOR CTV!)
// ============================================================================
const orderPaths = [
  '/api/fruit-coin-orders?page=1&per_page=20&status_group=active&include_summary=1',
  '/api/fruit-coin-orders?page=1&per_page=10&status_group=completed',
  '/api/buff-tim-orders?page=1&per_page=20&status_group=active&include_summary=1',
  '/api/buff-tim-orders?page=1&per_page=10&status_group=completed',
  '/api/buff-sao-orders?page=1&per_page=20&status_group=active&include_summary=1',
  '/api/buff-sao-orders?page=1&per_page=10&status_group=completed',
  '/api/guestbook-orders?page=1&per_page=20',
  '/api/farm-gift-orders?page=1&per_page=20',
  '/api/mail-gift-orders?page=1&per_page=20',
  '/api/weather-buff-orders?page=1&per_page=20&status_group=active&include_summary=1',
  '/api/weather-buff-orders?page=1&per_page=10&status_group=completed',
  '/api/buff-luot-xem-orders?page=1&per_page=20&status_group=active&include_summary=1',
  '/api/buff-luot-xem-orders?page=1&per_page=10&status_group=completed',
  '/api/buff-fan-orders?page=1&per_page=20&status_group=active&include_summary=1',
  '/api/buff-fan-orders?page=1&per_page=10&status_group=completed',
  '/api/buff-buoc-chan-orders?page=1&per_page=20&status_group=active&include_summary=1',
  '/api/buff-buoc-chan-orders?page=1&per_page=10&status_group=completed',
];

const ORDER_FRESH_MS = 25000;
const ORDER_STALE_MS = 90000;
let orderCache = {};
async function loadRemoteOrders(force = false) {
  const cache = orderCache;
  const now = Date.now();
  if (!force && cache.result) {
    if (cache.until > now) return cache.result;
    if (cache.staleUntil > now) {
      if (!cache.pending) {
        cache.pending = fetchRemoteOrderPages(cache).finally(() => { cache.pending = null; });
      }
      return cache.result;
    }
  }
  if (cache.pending) return cache.pending;
  cache.pending = fetchRemoteOrderPages(cache);
  try { return await cache.pending; }
  finally { cache.pending = null; }
}

async function fetchRemoteOrderPages(cache) {
  const responses = await Promise.allSettled(orderPaths.map(path => hnApiCall(path, 'GET', null, true, 5000)));
  const partial = responses.some(r => r.status === 'rejected');
  const pages = responses.map((r, i) => r.status === 'fulfilled' ? r.value : cache.result?.pages[i]);
  cache.result = { pages, partial };
  const finishedAt = Date.now();
  cache.fetchedAt = finishedAt;
  cache.until = finishedAt + (partial ? 2000 : ORDER_FRESH_MS);
  cache.staleUntil = finishedAt + (partial ? 5000 : ORDER_STALE_MS);
  return cache.result;
}

const orderCategories = ['fruit_all', 'fruit_all', 'buff_tim', 'buff_tim', 'buff_sao', 'buff_sao', 'guestbook', 'farm_gift', 'mail_gift', 'weather_buff', 'weather_buff', 'buff_luot_xem', 'buff_luot_xem', 'buff_fan', 'buff_fan', 'buff_buoc_chan', 'buff_buoc_chan'];
const orderPathGroups = ['active', 'completed', 'active', 'completed', 'active', 'completed', 'both', 'both', 'both', 'active', 'completed', 'active', 'completed', 'active', 'completed', 'active', 'completed'];

// Keep only source pages actually requested (hard-capped at 20 items / depth 2).
// For CTV, skip upstream calls for categories where all owned localOrders are already settled.
async function readOrderWindow(category, isAdmin, userId, depth, refresh, progress = 'all', manual = false) {
  const visible = isAdmin ? null : new Set(db.localOrders
    .filter(o => o.placedBy?.id === userId && o.status !== 'completed' && o.status !== 'cancelled')
    .map(o => String(o.category || '').startsWith('fruit_') ? 'fruit_all' : o.category));
  const cache = orderCache;
  const streams = cache.streams ??= new Map();
  let more = false;
  let partial = false;
  const pages = await Promise.all(orderPaths.map(async (path, index) => {
    const cat = orderCategories[index];
    const group = orderPathGroups[index];
    if ((category !== 'all' && cat !== category) || (visible && !visible.has(cat))) return null;
    if (progress === 'running' && group === 'completed') return null;
    const summaryOnlyActive = progress === 'completed' && group === 'active';
    const streamDepth = summaryOnlyActive ? (isAdmin ? 1 : 0) : depth;
    if (streamDepth <= 0) return null;

    let stream = streams.get(index);
    const now = Date.now();
    const allowRefresh = refresh && (isAdmin || manual || !stream || now - stream.at > 2500);
    const needsReset = !stream || allowRefresh || ((depth === 1 || stream.page >= streamDepth) && now - stream.at > ORDER_FRESH_MS);

    if (needsReset) {
      if (stream?.pending) {
        try { await stream.pending; stream = streams.get(index) || stream; }
        catch { partial = true; }
      } else {
        const prevStream = stream;
        const freshStream = { rows: [], page: 0, more: true, at: now, summary: prevStream?.summary, total: prevStream?.total ?? null, pending: null };
        const url = path.replace(/per_page=\d+/, 'per_page=10');
        const job = hnApiCall(url, 'GET', null, true, 5000).then(response => {
          const data = response?.data;
          if (!Array.isArray(data?.data)) throw new Error('Danh sách nguồn chưa sẵn sàng.');
          freshStream.rows = [...data.data];
          freshStream.page = 1;
          freshStream.at = Date.now();
          freshStream.summary = response.summary ?? data.summary ?? freshStream.summary;
          freshStream.total = Number.isFinite(Number(data.total)) ? Number(data.total) : null;
          freshStream.more = freshStream.rows.length > 0 && (data.last_page != null ? 1 < Number(data.last_page) :
            freshStream.total != null ? 10 < freshStream.total : data.data.length === 10);
          streams.set(index, freshStream);
        }).finally(() => {
          freshStream.pending = null;
          if (prevStream && prevStream.pending === job) prevStream.pending = null;
        });
        freshStream.pending = job;
        if (prevStream) prevStream.pending = job;
        else streams.set(index, freshStream);
        try {
          await job;
          stream = streams.get(index) || freshStream;
        } catch {
          partial = true;
          if (!prevStream) streams.delete(index);
          stream = prevStream || { rows: [], page: 0, more: false, at: 0, summary: undefined, total: null };
        }
      }
    }

    while (stream.page < streamDepth && stream.more) {
      if (!stream.pending) {
        const page = stream.page + 1;
        const url = path.replace('page=1', 'page=' + page).replace(/per_page=\d+/, 'per_page=10');
        stream.pending = hnApiCall(url, 'GET', null, true, 5000).then(response => {
          const data = response?.data;
          if (!Array.isArray(data?.data)) throw new Error('Danh sách nguồn chưa sẵn sàng.');
          const known = new Set(stream.rows.map(o => o.id));
          const fresh = data.data.filter(o => !known.has(o.id));
          stream.rows.push(...fresh);
          stream.page = page;
          stream.summary = response.summary ?? data.summary ?? stream.summary;
          stream.total = Number.isFinite(Number(data.total)) ? Number(data.total) : null;
          stream.more = fresh.length > 0 && (data.last_page != null ? page < Number(data.last_page) :
            stream.total != null ? page * 10 < stream.total : data.data.length === 10);
        }).finally(() => { stream.pending = null; });
      }
      try {
        await stream.pending;
      } catch {
        partial = true;
        break;
      }
    }
    const count = Math.min(streamDepth, stream.page) * 10;
    if (!summaryOnlyActive) {
      more ||= stream.more || stream.rows.length > count;
    }
    return {
      summary: stream.summary,
      data: { data: summaryOnlyActive ? [] : stream.rows.slice(0, count), total: stream.total },
    };
  }));
  return { pages, partial, more };
}

app.get('/api/orders', requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    const categoryFilter = req.query.category || 'all';
    const wantRefresh = req.query.refresh === '1';
    const wantManual = wantRefresh && req.query.manual === '1';
    const now = Date.now();
    const manualCooldownMs = isAdmin ? ORDER_MANUAL_REFRESH_COOLDOWN_ADMIN_MS : ORDER_MANUAL_REFRESH_COOLDOWN_CTV_MS;
    const manualCooldownSec = Math.ceil(manualCooldownMs / 1000);
    if (!isAdmin) {
      const viewKey = categoryFilter && categoryFilter !== 'all' ? categoryFilter : 'order_history';
      const catLabel = CATEGORY_METADATA[viewKey]?.menuLabel || 'lịch sử đơn hàng';
      recordCtvViewActivity(
        req,
        user,
        viewKey,
        wantRefresh ? `Làm mới danh sách đơn ${catLabel}` : `Xem danh sách đơn ${catLabel}`,
        { refresh: wantRefresh }
      );
    }
    if (wantManual) {
      const lastManualAt = manualOrderRefreshAt.get(user.id) || 0;
      const elapsed = now - lastManualAt;
      if (elapsed < manualCooldownMs) {
        const retryAfterSec = Math.max(1, Math.ceil((manualCooldownMs - elapsed) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          success: false,
          code: 'REFRESH_COOLDOWN',
          retryAfterSec,
          message: `Vui lòng đợi ${retryAfterSec} giây trước khi bấm Tải dữ liệu mới để chống spam.`,
        });
      }
      const mLimit = manualOrderRefreshWindow.hit(
        user.id,
        ORDER_MANUAL_REFRESH_WINDOW_MS,
        isAdmin ? ORDER_MANUAL_REFRESH_LIMIT_ADMIN : ORDER_MANUAL_REFRESH_LIMIT_CTV
      );
      if (!mLimit.allowed) {
        res.setHeader('Retry-After', String(mLimit.retryAfterSec));
        return res.status(429).json({
          success: false,
          code: 'REFRESH_COOLDOWN',
          retryAfterSec: mLimit.retryAfterSec,
          message: `Bạn đã bấm Tải dữ liệu mới quá nhiều lần. Vui lòng đợi ${mLimit.retryAfterSec} giây rồi thử lại.`,
        });
      }
      if (!manualOrderRefreshAt.has(user.id) && manualOrderRefreshAt.size >= 2048) {
        manualOrderRefreshAt.delete(manualOrderRefreshAt.keys().next().value);
      }
      manualOrderRefreshAt.set(user.id, now);
    }
    if (wantRefresh && !isAdmin) {
      const rLimit = refreshUserLimiter.hit(`ord:${user.id}`, 60000, 15);
      if (!rLimit.allowed) {
        return sendRateLimited(res, rLimit.retryAfterSec, 'Bạn đang làm mới đơn hàng quá nhanh. Vui lòng đợi ít giây.');
      }
    }
    const force = wantRefresh && (isAdmin || wantManual || !orderCache.result || now - (orderCache.fetchedAt || 0) > 2500);

    if (!isAdmin && !db.localOrders.some(order => order.placedBy?.id === user.id)) {
      return res.json({
        success: true,
        orders: [],
        partial: false,
        syncedAt: new Date().toISOString(),
        cooldownSec: manualCooldownSec,
      });
    }
    const paged = req.query.paged === '1';
    const depth = Math.max(1, Math.min(MAX_ORDER_PAGE_DEPTH, Math.floor(Number(req.query.depth) || 1)));
    const progressFilter = ['running', 'completed'].includes(req.query.progress) ? req.query.progress : 'all';
    const hasUnsettledCtvOrder = isAdmin || db.localOrders.some(o => o.placedBy?.id === user.id && o.status !== 'completed' && o.status !== 'cancelled');
    const remote = !hasUnsettledCtvOrder
      ? { pages: orderPaths.map(() => null), partial: false, more: false }
      : paged
        ? await readOrderWindow(categoryFilter, isAdmin, user.id, depth, wantRefresh, progressFilter, wantManual)
        : await loadRemoteOrders(force);

    // Fetch live active & completed orders from HoanNguyen across all endpoints
    const [
      fruitActiveRes,
      fruitCompRes,
      timActiveRes,
      timCompRes,
      saoActiveRes,
      saoCompRes,
      bookRes,
      farmGiftRes,
      mailGiftRes,
      weatherRes,
      weatherCompRes,
      viewsActiveRes,
      viewsCompRes,
      fanActiveRes,
      fanCompRes,
      buocChanActiveRes,
      buocChanCompRes,
    ] = remote.pages;

    const remoteMap = new Map();
    const collectRemote = (arr, catKey) => {
      const list = Array.isArray(arr?.data?.data) ? arr.data.data : [];
      for (const item of list) {
        const actualCat =
          catKey === 'fruit_coin' && item.type === 'by_fruit' ? 'fruit_by_fruit' : catKey;
        remoteMap.set(`${actualCat}:${item.id}`, { ...item, _category: actualCat });
      }
    };

    collectRemote(fruitActiveRes, 'fruit_coin');
    collectRemote(fruitCompRes, 'fruit_coin');
    collectRemote(timActiveRes, 'buff_tim');
    collectRemote(timCompRes, 'buff_tim');
    collectRemote(saoActiveRes, 'buff_sao');
    collectRemote(saoCompRes, 'buff_sao');
    collectRemote(bookRes, 'guestbook');
    collectRemote(farmGiftRes, 'farm_gift');
    collectRemote(mailGiftRes, 'mail_gift');
    collectRemote(weatherRes, 'weather_buff');
    collectRemote(weatherCompRes, 'weather_buff');
    collectRemote(viewsActiveRes, 'buff_luot_xem');
    collectRemote(viewsCompRes, 'buff_luot_xem');
    collectRemote(fanActiveRes, 'buff_fan');
    collectRemote(fanCompRes, 'buff_fan');
    collectRemote(buocChanActiveRes, 'buff_buoc_chan');
    collectRemote(buocChanCompRes, 'buff_buoc_chan');

    const matchedRemoteKeys = new Set();
    let newlyCompletedCount = 0;
    let syncedCostChanged = false;
    for (const lo of db.localOrders) {
      if (lo.remoteOrderId) {
        const rem = remoteMap.get(`${lo.category}:${lo.remoteOrderId}`);
        if (rem && lo.status !== 'cancelled') {
          const prevStatus = lo.status;
          lo.status = rem.status || lo.status;
          if (prevStatus !== 'completed' && lo.status === 'completed') newlyCompletedCount += 1;
          lo.isActive = rem.is_active ?? lo.isActive;
          lo.totalCnt = rem.total_cnt ?? rem.package_quantity ?? lo.totalCnt;
          lo.sendingCnt = rem.sending_cnt ?? 0;
          lo.completedCnt = rem.completed_cnt ?? lo.completedCnt;
          lo.failedCnt = rem.failed_cnt ?? 0;
          lo.lastAssignedAt = rem.last_assigned_at || null;
          lo.note = rem.price_adjustment_note || rem.note || lo.note || null;
          if (rem.total_price !== undefined && rem.total_price !== null && !lo.sourceRefunded && !lo.costAdjustedManually) {
            const remCost = Number(rem.total_price);
            if (validMoney(remCost, false) && remCost !== Number(lo.costPrice || 0)) {
              lo.costPrice = remCost;
              lo.markupAmount = Number(lo.sellPrice || 0) - remCost;
              syncedCostChanged = true;
            }
          }
          if (lo.category === 'weather_buff') {
            lo.weather = normalizeWeatherMeta(rem, lo.weather);
            lo.summary = formatWeatherOrderSummary(lo.weather, lo.summary);
            const assignedCust = lo.weather.slots.find(s => s.customer)?.customer || null;
            lo.customer = assignedCust
              ? {
                customerId: assignedCust.id,
                gameProfileId: lo.customer?.gameProfileId || null,
                nickname: assignedCust.nickname || `Khách #${assignedCust.id}`,
                suid: assignedCust.suid || '',
              }
              : { customerId: null, gameProfileId: null, nickname: 'Chưa gán khách', suid: '' };
          } else if (rem.customer) {
            if (!lo.customer || typeof lo.customer !== 'object') lo.customer = {};
            lo.customer.nickname = rem.customer.nickname || lo.customer.nickname;
            lo.customer.suid = rem.customer.suid || lo.customer.suid;
          }
          matchedRemoteKeys.add(`${rem._category}:${rem.id}`);
        }
      }
    }

    // Build list: hide cancelled orders so they never clutter UI or skew stats; CTV only sees own orders!
    let results = db.localOrders
      .filter((lo) => lo.status !== 'cancelled' && (isAdmin || lo.placedBy?.id === user.id))
      .map((lo) => ({
        id: lo.id,
        remoteOrderId: lo.remoteOrderId,
        category: lo.category,
        categoryName: CATEGORY_METADATA[lo.category]?.menuLabel || lo.categoryName,
        summary: lo.summary,
        customer: lo.customer,
        sellPrice: lo.sellPrice,
        costPrice: isAdmin ? lo.costPrice : undefined,
        markupAmount: isAdmin ? lo.markupAmount : undefined,
        placedBy: isAdmin ? lo.placedBy : undefined,
        status: lo.status,
        isActive: lo.isActive,
        totalCnt: lo.totalCnt || 0,
        sendingCnt: lo.sendingCnt || 0,
        completedCnt: lo.completedCnt || 0,
        failedCnt: lo.failedCnt || 0,
        lastAssignedAt: lo.lastAssignedAt || null,
        note: isAdmin
          ? lo.note || null
          : lo.cancelRequested
            ? 'Đã gửi yêu cầu hủy cho admin.'
            : lo.requiresReview
              ? 'Đang được admin đối soát.'
              : lo.category === 'weather_buff' && lo.note && !/hoannguyen|giá|price/i.test(lo.note)
                ? lo.note
                : null,
        weather: lo.category === 'weather_buff' ? lo.weather || null : undefined,
        customerTrackUrl: resolveCustomerTrackUrl(lo) || undefined,
        weatherDeleteAt: !isAdmin ? weatherDeleteAvailableAt(lo) : undefined,
        cancelRequested: !!lo.cancelRequested,
        requiresReview: !!lo.requiresReview,
        createdAt: lo.createdAt,
        source: 'ebongiu',
      }));

    // Admin also sees pre-existing orders synced from HoanNguyen
    if (isAdmin) {
      for (const [key, rem] of remoteMap.entries()) {
        if (key.startsWith('any:')) continue;
        if (matchedRemoteKeys.has(key)) continue;

        const cat = rem._category;
        const cost = Number(rem.total_price || 0);
        let summary = '';
        let custNickname = rem.customer?.nickname || `Khách #${rem.customer_id || rem.id}`;
        let custSuid = rem.customer?.suid || '';
        let weatherMeta;

        if (cat === 'fruit_coin') {
          summary = `Gói ${Number(rem.total_cnt || 0).toLocaleString('vi-VN')} Xu`;
        } else if (cat === 'fruit_by_fruit') {
          const mutNames = Array.isArray(rem.mutation_list) && rem.mutation_list.length > 0
            ? rem.mutation_list.map((m) => FRUIT_MUTATIONS[Number(m)]?.name || m).join(', ')
            : '';
          summary = `${Number(rem.total_cnt || 0).toLocaleString('vi-VN')} trái ${rem.fruit_item?.item?.name || ''
            }${mutNames ? ` [${mutNames}]` : ''}`.trim();
        } else if (cat === 'buff_tim') {
          summary = `Buff ${Number(rem.total_cnt || 0).toLocaleString('vi-VN')} Tim`;
        } else if (cat === 'buff_sao') {
          summary = `Buff ${Number(rem.total_cnt || 0).toLocaleString('vi-VN')} Sao`;
        } else if (cat === 'buff_luot_xem') {
          summary = `Gói ${Number(rem.total_cnt || 0).toLocaleString('vi-VN')} lượt xem hồ sơ`;
        } else if (cat === 'buff_fan') {
          summary = `Gói ${Number(rem.total_cnt || 0).toLocaleString('vi-VN')} Fan`;
        } else if (cat === 'buff_buoc_chan') {
          summary = `Gói ${Number(rem.total_cnt || 0).toLocaleString('vi-VN')} Bước chân`;
        } else if (cat === 'guestbook') {
          summary = `Bài viết: "${String(rem.guest_book_message || '').slice(0, 28)}"`;
        } else if (cat === 'weather_buff') {
          weatherMeta = normalizeWeatherMeta(rem, null);
          const slotCust = weatherMeta.slots.find((s) => s.customer)?.customer;
          if (slotCust) {
            custNickname = slotCust.nickname || custNickname;
            custSuid = slotCust.suid || custSuid;
          } else {
            custNickname = 'Chưa gán khách';
            custSuid = '';
          }
          summary = formatWeatherOrderSummary(weatherMeta, `Buff Thời Tiết (${rem.package_quantity || 0} lần)`);
        } else {
          summary = `${rem.gift?.item?.name || 'Quà'} × ${Number(rem.total_cnt || 0).toLocaleString('vi-VN')}`;
        }

        results.push({
          id: `HN-${rem.id}`,
          remoteOrderId: rem.id,
          category: cat,
          categoryName: CATEGORY_METADATA[cat]?.menuLabel || cat,
          summary,
          customer: {
            customerId: cat === 'weather_buff' ? (weatherMeta?.slots.find(s => s.customer)?.customer_id ?? null) : rem.customer_id,
            gameProfileId: rem.game_profile_id,
            nickname: custNickname,
            suid: custSuid,
          },
          costPrice: cost,
          markupAmount: 0,
          sellPrice: cost,
          placedBy: {
            id: 'usr_admin_1',
            name: rem.creator?.name || 'Admin (Gốc)',
            role: 'admin',
          },
          status: rem.status || 'assigned',
          isActive: rem.is_active ?? true,
          totalCnt: rem.total_cnt ?? rem.package_quantity ?? 0,
          sendingCnt: rem.sending_cnt ?? 0,
          completedCnt: rem.completed_cnt ?? 0,
          failedCnt: rem.failed_cnt ?? 0,
          lastAssignedAt: rem.last_assigned_at || null,
          note: rem.price_adjustment_note || rem.note || null,
          weather: cat === 'weather_buff' ? weatherMeta : undefined,
          customerTrackUrl: resolveCustomerTrackUrl({ category: cat, remoteOrderId: rem.id }) || undefined,
          createdAt: rem.created_at || new Date().toISOString(),
          source: 'hoannguyen_sync',
        });
      }
    }

    if (categoryFilter && categoryFilter !== 'all') {
      if (categoryFilter === 'fruit_all') {
        results = results.filter((o) => o.category === 'fruit_coin' || o.category === 'fruit_by_fruit');
      } else {
        results = results.filter((o) => o.category === categoryFilter);
      }
    }

    results.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(a.id).localeCompare(String(b.id)));
    const sourceCount = paged && isAdmin ? remote.pages.reduce((n, p) => n + Number(p?.data?.total || 0), 0) : 0;
    const orderStats = paged ? {
      total_orders: Math.max(results.length, sourceCount),
      completed_orders: results.filter(o => o.status === 'completed').length,
      active_orders: results.filter(o => o.status !== 'completed' && o.isActive).length,
      inactive_orders: results.filter(o => o.status !== 'completed' && !o.isActive).length,
      total_units: results.reduce((sum, o) => sum + Number(o.totalCnt || 0), 0),
      completed_units: results.reduce((sum, o) => sum + Number(o.completedCnt || 0), 0),
      active_units: 0, inactive_units: 0, partial: isAdmin && remote.more,
    } : undefined;
    if (paged) {
      if (categoryFilter === 'fruit_all') {
        orderStats.total_fruit_units = 0;
        orderStats.completed_fruit_units = 0;
        orderStats.active_fruit_units = 0;
        orderStats.inactive_fruit_units = 0;
        orderStats.total_coin_units = 0;
        orderStats.completed_coin_units = 0;
        orderStats.active_coin_units = 0;
        orderStats.inactive_coin_units = 0;
      }
      for (const o of results) {
        const tot = Number(o.totalCnt || 0);
        const comp = Number(o.completedCnt || 0);
        const rem = o.status !== 'completed' ? Math.max(0, tot - comp) : 0;
        if (o.status !== 'completed') orderStats[o.isActive ? 'active_units' : 'inactive_units'] += rem;
        if (categoryFilter === 'fruit_all') {
          if (o.category === 'fruit_coin') {
            orderStats.total_coin_units += tot;
            orderStats.completed_coin_units += comp;
            if (o.status !== 'completed') orderStats[o.isActive ? 'active_coin_units' : 'inactive_coin_units'] += rem;
          } else if (o.category === 'fruit_by_fruit') {
            orderStats.total_fruit_units += tot;
            orderStats.completed_fruit_units += comp;
            if (o.status !== 'completed') orderStats[o.isActive ? 'active_fruit_units' : 'inactive_fruit_units'] += rem;
          }
        }
      }
    }
    const q = String(req.query.q || '').trim().toLowerCase();
    const matches = paged ? results.filter(o =>
      (req.query.active !== '1' || o.isActive) && (req.query.active !== '0' || !o.isActive) &&
      (req.query.progress !== 'completed' || o.status === 'completed') && (req.query.progress !== 'running' || o.status !== 'completed') &&
      (!q || [o.customer?.nickname, o.customer?.suid, o.remoteOrderId, o.id, o.weather?.trackUrl].some(v => String(v ?? '').toLowerCase().includes(q)))) : results;

    if ((newlyCompletedCount > 0 || syncedCostChanged) && storageHealthy) {
      req.needsSave = true;
    }
    if (Date.now() - lastRetentionPruneAt >= RETENTION_CHECK_INTERVAL_MS && storageHealthy) {
      if (pruneExpiredData().changed) req.needsSave = true;
    }

    const pageCap = paged ? Math.min(MAX_VISIBLE_ORDERS, depth * 10) : MAX_VISIBLE_ORDERS;
    const hasMoreWithinCap = paged && pageCap < MAX_VISIBLE_ORDERS && (matches.length > pageCap || (isAdmin && remote.more));
    const cappedAtLimit = matches.length > MAX_VISIBLE_ORDERS || (paged && pageCap >= MAX_VISIBLE_ORDERS && isAdmin && remote.more);

    res.json({
      success: true,
      orders: matches.slice(0, pageCap),
      more: hasMoreWithinCap,
      cappedAtLimit,
      maxVisibleOrders: MAX_VISIBLE_ORDERS,
      orderStats,
      partial: remote.partial,
      syncedAt: new Date().toISOString(),
      cooldownSec: manualCooldownSec,
      remoteSummaries: isAdmin
        ? {
          fruit_coin: fruitActiveRes?.summary || fruitActiveRes?.data?.summary || null,
          buff_tim: timActiveRes?.summary || timActiveRes?.data?.summary || null,
          buff_sao: saoActiveRes?.summary || saoActiveRes?.data?.summary || null,
          buff_luot_xem: viewsActiveRes?.summary || viewsActiveRes?.data?.summary || null,
          buff_fan: fanActiveRes?.summary || fanActiveRes?.data?.summary || null,
          buff_buoc_chan: buocChanActiveRes?.summary || buocChanActiveRes?.data?.summary || null,
          weather_buff: weatherRes?.summary || weatherRes?.data?.summary || null,
        }
        : undefined,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: publicError(req, err, 'Không thể tải danh sách đơn hàng.'),
    });
  }
});

// Toggle Active / Inactive Order (Strict ownership check for CTV)
const weatherMutations = new Set();
function orderMutation(handler) {
  return asyncRoute(async (req, res) => {
    if (req.params.category && req.params.category !== 'weather_buff') return handler(req, res);
    const key = String(req.params.remoteId);
    if (weatherMutations.has(key)) return res.status(409).json({ success: false, message: 'Đơn đang được xử lý. Vui lòng thử lại sau.' });
    weatherMutations.add(key);
    try { await handler(req, res); }
    finally { weatherMutations.delete(key); }
  });
}

app.put('/api/orders/:category/:remoteId/toggle-active', requireAuth, financialGuard, limitInteractive, orderMutation(async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    const { category, remoteId } = req.params;

    const lo = db.localOrders.find((o) => o.category === category && String(o.remoteOrderId) === String(remoteId));
    if (!isAdmin && (!lo || lo.placedBy?.id !== user.id)) {
      return res.status(403).json({
        success: false,
        message: 'Bạn chỉ có thể thao tác trên đơn hàng do chính tài khoản của bạn tạo.',
      });
    }

    const meta = CATEGORY_METADATA[category];
    if (!Object.hasOwn(CATEGORY_METADATA, category)) {
      return res.status(400).json({ success: false, message: 'Danh mục đơn không hợp lệ.' });
    }
    if (lo?.status === 'cancelled' || lo?.weatherDeletePending || lo?.requiresReview) return res.status(409).json({ success: false, message: 'Đơn đã hủy hoặc đang chờ đối soát; không thể bật/tắt.' });
    if (category === 'weather_buff' && lo && !lo.isActive && lo.weather) {
      const hasCust = (lo.weather.slots || []).some(s => s.customer_id || s.customer);
      const totalWeathers = (lo.weather.weathers || []).reduce((sum, w) => sum + Number(w.quantity || 0), 0);
      if (!hasCust) {
        return res.status(400).json({ success: false, message: 'Vui lòng gán khách hàng vào đơn Buff Thời Tiết trước khi bật chạy!' });
      }
      if (totalWeathers <= 0) {
        return res.status(400).json({ success: false, message: 'Vui lòng chọn ít nhất 1 loại thời tiết trước khi bật chạy!' });
      }
      if (lo.weather.packageQuantity > 0 && totalWeathers > lo.weather.packageQuantity) {
        return res.status(400).json({ success: false, message: 'Tổng số lần thời tiết đang vượt gói đã mua. Hãy chỉnh lại trước khi bật!' });
      }
    }
    const r = await hnApiCall(`${meta.apiOrderPath}/${encodeURIComponent(remoteId)}/toggle-active`, 'PUT');
    orderCache = {};
    if (category !== 'weather_buff') orderTrackCache.delete(`${category}:${String(remoteId).trim()}`);
    if (lo && r?.data) {
      lo.isActive = r.data.is_active ?? !lo.isActive;
      if (r.data.status) lo.status = r.data.status;
      if (category === 'weather_buff') {
        lo.weather = normalizeWeatherMeta(r.data, lo.weather);
      }
      req.needsSave = true;
    }
    res.json({
      success: true,
      message: 'Đã cập nhật trạng thái bật/tắt đơn hàng.',
      data: isAdmin ? r?.data : undefined,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể bật/tắt đơn hàng này (kiểm tra đã gán khách và chọn đủ thời tiết chưa).'),
    });
  }
}));

// ============================================================================
// WEATHER BUFF ORDER CONFIGURATION (ASSIGN/CLEAR CUSTOMER SLOT + SET WEATHERS)
// Strictly enforces ownership and locks price_package_id so paid price never drifts!
// ============================================================================
function resolveEditableWeatherOrder(req, res) {
  const user = req.user;
  const isAdmin = user.role === 'admin';
  const remoteId = String(req.params.remoteId || '').trim();
  if (!/^\d+$/.test(remoteId)) {
    res.status(400).json({ success: false, message: 'Mã đơn Buff Thời Tiết không hợp lệ.' });
    return null;
  }
  const lo = db.localOrders.find((o) => o.category === 'weather_buff' && String(o.remoteOrderId) === remoteId) || null;
  if (!isAdmin && (!lo || lo.placedBy?.id !== user.id)) {
    res.status(403).json({ success: false, message: 'Bạn chỉ có thể chỉnh sửa đơn Buff Thời Tiết do chính bạn tạo.' });
    return null;
  }
  if (lo && (lo.status === 'cancelled' || lo.status === 'completed' || lo.requiresReview || lo.weatherDeletePending)) {
    res.status(409).json({ success: false, message: 'Đơn đã hoàn thành, đã hủy hoặc đang chờ đối soát; không thể chỉnh sửa.' });
    return null;
  }
  return { user, isAdmin, remoteId, lo };
}

function applyWeatherRemoteUpdate(lo, remoteData) {
  if (!lo || !remoteData) return;
  lo.status = remoteData.status || lo.status;
  lo.isActive = remoteData.is_active ?? lo.isActive;
  lo.totalCnt = remoteData.package_quantity ?? lo.totalCnt;
  lo.completedCnt = remoteData.completed_cnt ?? lo.completedCnt;
  lo.weather = normalizeWeatherMeta(remoteData, lo.weather);
  lo.summary = formatWeatherOrderSummary(lo.weather, lo.summary);
  const assignedCust = lo.weather.slots.find(s => s.customer)?.customer || null;
  lo.customer = assignedCust
    ? {
      customerId: assignedCust.id,
      gameProfileId: lo.customer?.gameProfileId || null,
      nickname: assignedCust.nickname || `Khách #${assignedCust.id}`,
      suid: assignedCust.suid || '',
    }
    : { customerId: null, gameProfileId: null, nickname: 'Chưa gán khách', suid: '' };
}

app.put('/api/orders/weather_buff/:remoteId/slots/:slotIndex', requireAuth, financialGuard, limitInteractive, orderMutation(async (req, res) => {
  try {
    const ctx = resolveEditableWeatherOrder(req, res);
    if (!ctx) return;
    const slotIndex = Number(req.params.slotIndex);
    const maxSlots = Math.max(1, Math.min(4, Number(ctx.lo?.weather?.customerCount || 1)));
    if (!Number.isSafeInteger(slotIndex) || slotIndex < 0 || slotIndex >= maxSlots) {
      return res.status(400).json({ success: false, message: 'Vị trí khách hàng (slot) không hợp lệ.' });
    }
    const customerId = Number(req.body?.customer_id);
    if (!Number.isSafeInteger(customerId) || customerId <= 0) {
      return res.status(400).json({ success: false, message: 'Vui lòng tìm và chọn khách hàng hợp lệ.' });
    }
    const selection = chosenCustomers.get(`${ctx.user.id}:${customerId}`);
    if (!ctx.isAdmin && (!selection || selection.until <= Date.now())) {
      return res.status(403).json({ success: false, message: 'Vui lòng tìm và chọn lại nhân vật khách hàng bằng tài khoản của bạn.' });
    }
    const r = await hnApiCall(`/api/weather-buff-orders/${encodeURIComponent(ctx.remoteId)}/slots/${slotIndex}`, 'PUT', {
      customer_id: customerId,
    });
    if (!r?.success) {
      return res.status(400).json({ success: false, message: publicError(req, new Error(r?.message || ''), 'Không thể gán khách hàng vào đơn này.') });
    }
    orderCache = {};
    if (ctx.lo) {
      applyWeatherRemoteUpdate(ctx.lo, r.data);
      req.needsSave = true;
    }
    req.auditDetails = { remoteOrderId: ctx.remoteId, slotIndex, customerId };
    res.json({
      success: true,
      message: 'Đã gán khách hàng vào đơn Buff Thời Tiết thành công!',
      order: ctx.lo ? publicOrder(ctx.lo, ctx.isAdmin) : undefined,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể gán khách hàng vào đơn Buff Thời Tiết.'),
    });
  }
}));

app.delete('/api/orders/weather_buff/:remoteId/slots/:slotIndex', requireAuth, financialGuard, limitInteractive, orderMutation(async (req, res) => {
  try {
    const ctx = resolveEditableWeatherOrder(req, res);
    if (!ctx) return;
    const slotIndex = Number(req.params.slotIndex);
    const maxSlots = Math.max(1, Math.min(4, Number(ctx.lo?.weather?.customerCount || 1)));
    if (!Number.isSafeInteger(slotIndex) || slotIndex < 0 || slotIndex >= maxSlots) {
      return res.status(400).json({ success: false, message: 'Vị trí khách hàng (slot) không hợp lệ.' });
    }
    if (ctx.lo?.weather?.remoteRef) {
      return res.status(400).json({ success: false, message: 'Đơn đã từng chạy — hãy dùng nút "Đổi khách" để thay trực tiếp khách mới.' });
    }
    const r = await hnApiCall(`/api/weather-buff-orders/${encodeURIComponent(ctx.remoteId)}/slots/${slotIndex}`, 'DELETE');
    if (!r?.success) {
      return res.status(400).json({ success: false, message: publicError(req, new Error(r?.message || ''), 'Không thể gỡ khách hàng khỏi đơn này.') });
    }
    orderCache = {};
    if (ctx.lo) {
      applyWeatherRemoteUpdate(ctx.lo, r.data);
      req.needsSave = true;
    }
    req.auditDetails = { remoteOrderId: ctx.remoteId, slotIndex, cleared: true };
    res.json({
      success: true,
      message: 'Đã gỡ khách hàng khỏi đơn Buff Thời Tiết.',
      order: ctx.lo ? publicOrder(ctx.lo, ctx.isAdmin) : undefined,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể gỡ khách hàng khỏi đơn Buff Thời Tiết.'),
    });
  }
}));

app.put('/api/orders/weather_buff/:remoteId/weathers', requireAuth, financialGuard, limitInteractive, orderMutation(async (req, res) => {
  try {
    const ctx = resolveEditableWeatherOrder(req, res);
    if (!ctx) return;
    const inputLines = req.body?.weathers;
    if (!Array.isArray(inputLines) || inputLines.length === 0 || inputLines.length > 25) {
      return res.status(400).json({ success: false, message: 'Vui lòng chọn ít nhất 1 loại thời tiết hợp lệ.' });
    }

    // Lock price_package_id to the originally paid package so CTV cannot change order cost after payment!
    let fixedPackageId = Number(ctx.lo?.weather?.pricePackageId || 0);
    let packageQty = Number(ctx.lo?.weather?.packageQuantity || ctx.lo?.totalCnt || 0);
    if (!fixedPackageId) {
      const remote = await loadRemoteOrders(false);
      const wbList = [
        ...(Array.isArray(remote?.pages?.[9]?.data?.data) ? remote.pages[9].data.data : []),
        ...(Array.isArray(remote?.pages?.[10]?.data?.data) ? remote.pages[10].data.data : []),
      ];
      const match = wbList.find(o => String(o.id) === ctx.remoteId);
      if (match) {
        fixedPackageId = Number(match.price_package_id || 0);
        packageQty = Number(match.package_quantity || packageQty || 0);
      }
    }
    if (!fixedPackageId) {
      return res.status(400).json({ success: false, message: 'Không xác định được gói gốc của đơn. Hãy làm mới danh sách đơn rồi thử lại.' });
    }

    const cleanLines = [];
    let totalQty = 0;
    for (const line of inputLines) {
      const wtId = Number(line?.weather_type_id);
      const qty = Number(line?.quantity);
      const lineId = line?.id == null ? null : Number(line.id);
      if (!Number.isSafeInteger(wtId) || wtId <= 0 || !Number.isSafeInteger(qty) || qty <= 0 || qty > 10000) {
        return res.status(400).json({ success: false, message: 'Loại thời tiết hoặc số lượng không hợp lệ.' });
      }
      if (lineId !== null && (!Number.isSafeInteger(lineId) || lineId <= 0)) {
        return res.status(400).json({ success: false, message: 'Mã dòng thời tiết không hợp lệ.' });
      }
      totalQty += qty;
      cleanLines.push({ id: lineId, weather_type_id: wtId, quantity: qty });
    }
    if (packageQty > 0 && totalQty > packageQty) {
      return res.status(400).json({
        success: false,
        message: `Tổng số lần thời tiết (${totalQty}) không được vượt quá gói đã mua (${packageQty} lần).`,
      });
    }

    const r = await hnApiCall(`/api/weather-buff-orders/${encodeURIComponent(ctx.remoteId)}/weathers`, 'PUT', {
      weathers: cleanLines,
      price_package_id: fixedPackageId,
    });
    if (!r?.success) {
      return res.status(400).json({ success: false, message: publicError(req, new Error(r?.message || ''), 'Không thể lưu cấu hình thời tiết cho đơn này.') });
    }
    orderCache = {};
    if (ctx.lo) {
      applyWeatherRemoteUpdate(ctx.lo, r.data);
      req.needsSave = true;
    }
    req.auditDetails = { remoteOrderId: ctx.remoteId, totalQty, lineCount: cleanLines.length };
    res.json({
      success: true,
      message: 'Đã lưu cấu hình thời tiết thành công!',
      order: ctx.lo ? publicOrder(ctx.lo, ctx.isAdmin) : undefined,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể lưu cấu hình thời tiết (phần đã chạy xong không được giảm hoặc xóa).'),
    });
  }
}));

// Share / Tracking Link for Weather Buff Order (White-label public link)
app.post('/api/orders/weather_buff/:remoteId/share-link', requireAuth, limitInteractive, asyncRoute(async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    const remoteId = String(req.params.remoteId || '').trim();
    if (!/^\d+$/.test(remoteId)) {
      return res.status(400).json({ success: false, message: 'Mã đơn Buff Thời Tiết không hợp lệ.' });
    }
    const lo = db.localOrders.find((o) => o.category === 'weather_buff' && String(o.remoteOrderId) === remoteId) || null;
    if (!isAdmin && (!lo || lo.placedBy?.id !== user.id)) {
      return res.status(403).json({ success: false, message: 'Bạn chỉ có thể lấy link theo dõi cho đơn do chính bạn tạo.' });
    }
    if (lo?.status === 'cancelled') {
      return res.status(409).json({ success: false, message: 'Đơn đã hủy; không thể tạo link theo dõi.' });
    }
    const r = await hnApiCall(`/api/weather-buff-orders/${encodeURIComponent(remoteId)}/share-link`, 'POST');
    const url = buildSafeWeatherTrackUrl(r?.data?.url, r?.data?.token || lo?.weather?.publicToken);
    if (!r?.success || !url) {
      return res.status(400).json({ success: false, message: 'Không thể tạo link theo dõi cho đơn này.' });
    }
    if (lo) {
      lo.weather = normalizeWeatherMeta({ public_token: r.data?.token, track_url: url }, lo.weather);
      req.needsSave = true;
    }
    res.json({ success: true, url, token: r.data?.token || lo?.weather?.publicToken || null });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể lấy link theo dõi cho đơn Buff Thời Tiết.'),
    });
  }
}));

function weatherDeleteAvailableAt(order) {
  const weather = order.weather;
  if (order.category !== 'weather_buff' || order.placedBy?.role !== 'ctv' || order.requiresReview ||
    order.cancelRequested || order.refundPending || order.refundedAmount || order.status !== 'pending' ||
    ![false, 0, '0'].includes(order.isActive) || order.customer?.customerId || order.lastAssignedAt ||
    [order.completedCnt, order.sendingCnt, order.failedCnt].some(n => Number(n ?? 0) !== 0) ||
    !weather || weather.remoteRef || weather.casting || !Array.isArray(weather.slots) ||
    weather.slots.some(s => !s || s.customer_id || s.customer) || weather.weathers?.length !== 0) return null;
  const created = Date.parse(order.createdAt);
  return Number.isFinite(created) ? created + 15000 : null;
}

async function findActiveWeatherOrder(remoteId) {
  let page = 1;
  while (page <= 20) {
    const result = await hnApiCall(`/api/weather-buff-orders?status_group=active&per_page=100&page=${page}`);
    const rows = result?.data?.data;
    if (!Array.isArray(rows)) return null;
    const order = rows.find(row => String(row.id) === remoteId);
    if (order) return order;
    if (Number(result.data.current_page) !== page || !(page < Number(result.data.last_page))) return null;
    page++;
  }
  return null;
}

function emptyWeatherAtSource(order) {
  return order?.status === 'pending' && [false, 0, '0'].includes(order.is_active) &&
    !order.remote_ref && !order.remote_order_id && !order.casting && !order.casting_started_at &&
    !order.casting_weather_id && !order.completed_at && !order.deleted_at &&
    [order.sending_cnt, order.completed_cnt, order.failed_cnt].every(n => n === 0 || n === '0') &&
    Array.isArray(order.weathers) && order.weathers.length === 0 &&
    Array.isArray(order.slots) && order.slots.every(s => s && !s.customer_id && !s.customer);
}

app.delete('/api/orders/:category/:remoteId', requireAuth, financialGuard, limitInteractive, orderMutation(async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    const { category, remoteId } = req.params;
    const idx = db.localOrders.findIndex((o) => o.category === category && String(o.remoteOrderId) === String(remoteId));

    const meta = CATEGORY_METADATA[category];
    if (!Object.hasOwn(CATEGORY_METADATA, category)) {
      return res.status(400).json({ success: false, message: 'Danh mục đơn không hợp lệ.' });
    }
    const lo = idx >= 0 ? db.localOrders[idx] : null;
    const alreadyCancelled = lo?.status === 'cancelled';
    if (!isAdmin) {
      if (category !== 'weather_buff' || lo?.placedBy?.id !== user.id || lo.placedBy.role !== 'ctv') {
        return res.status(403).json({ success: false, message: 'Bạn chỉ được xóa đơn Buff Thời Tiết của mình.' });
      }
      const availableAt = weatherDeleteAvailableAt(lo);
      if (!availableAt || Date.now() < availableAt) {
        return res.status(409).json({ success: false, message: 'Chỉ được xóa đơn còn trống, chưa chạy và đã tạo ít nhất 15 giây.' });
      }
      const remote = await findActiveWeatherOrder(remoteId);
      if (!emptyWeatherAtSource(remote)) {
        return res.status(409).json({ success: false, message: 'Nguồn chưa xác nhận đơn còn trống và chưa chạy. Vui lòng làm mới danh sách.' });
      }
      if (!validMoney(lo.sellPrice) || !validMoney(user.balance + lo.sellPrice)) {
        return res.status(409).json({ success: false, message: 'Không thể hoàn đúng giá đặt vào ví. Liên hệ admin để đối soát.' });
      }
      lo.cancelRequested = true;
      lo.weatherDeletePending = true;
      req.auditDetails = { userId: user.id, remoteOrderId: lo.remoteOrderId, category, sellPrice: lo.sellPrice };
      await saveDb(db);
    }

    // Delete at upstream source FIRST (skip only if order was already cancelled at source earlier)
    if (!alreadyCancelled) {
      try {
        const r = await hnApiCall(`${meta.apiOrderPath}/${encodeURIComponent(remoteId)}`, 'DELETE', {
          deletion_note: isAdmin ? req.body?.deletion_note || 'Xóa đơn từ ebongiu' : 'CTV xóa đơn thời tiết còn trống',
        });
        if (r?.success !== true || r.needs_confirmation) throw new Error('Nguồn chưa xác nhận kết quả xóa. Vui lòng đối soát.');
      } catch (err) {
        if (!isAdmin && err.data?.success === false && err.status < 500 && err.status !== 404) {
          lo.cancelRequested = false;
          lo.weatherDeletePending = false;
        }
        if (!isAdmin && lo.weatherDeletePending) {
          return res.status(409).json({ success: false, message: 'Chưa xác nhận được kết quả xóa tại nguồn. Đơn đang chờ admin đối soát trước khi hoàn ví.' });
        }
        throw err;
      }
    }
    orderCache = {};
    if (category !== 'weather_buff') orderTrackCache.delete(`${category}:${String(remoteId).trim()}`);

    let refundedAmount = 0;
    let ownerName = '';
    let ownerBalanceAfter = null;

    if (lo) {
      const totalCnt = Number(lo.totalCnt || 0);
      const completedCnt = isAdmin ? Math.max(0, Number(lo.completedCnt || 0)) : 0;
      const isCompleted = isAdmin && (lo.status === 'completed' || (totalCnt > 0 && completedCnt >= totalCnt));
      const alreadyRefunded = Math.max(0, Number(lo.refundedAmount || 0));
      const remainingSell = Math.max(0, Number(lo.sellPrice || 0) - alreadyRefunded);

      if (lo.placedBy?.role === 'ctv' && !isCompleted && remainingSell > 0) {
        const computedRefund = completedCnt <= 0
          ? remainingSell
          : totalCnt > 0
            ? Math.min(remainingSell, Math.floor((Number(lo.sellPrice || 0) * Math.max(0, totalCnt - completedCnt)) / totalCnt))
            : 0;

        const refundKey = `cancel:${lo.id}`;
        const owner = db.users.find((u) => u.id === lo.placedBy.id);
        if (computedRefund > 0 && (!owner || !validMoney(owner.balance + computedRefund))) {
          Object.assign(lo, { status: 'cancelled', refundPending: true, weatherDeletePending: false });
          return res.status(409).json({ success: false, message: 'Nguồn đã xóa đơn. Khoản hoàn đang chờ admin đối soát số dư ví.' });
        }
        if (computedRefund > 0 && !db.transactions.some((t) => t.refundKey === refundKey)) {
          owner.balance += computedRefund;
          refundedAmount = computedRefund;
          ownerName = owner.name;
          ownerBalanceAfter = owner.balance;
          db.transactions.unshift({
            id: crypto.randomUUID(),
            refundKey,
            userId: owner.id,
            userName: owner.name,
            type: 'order_refund',
            amount: computedRefund,
            balanceAfter: owner.balance,
            note: `Hoàn tiền hủy đơn ${lo.categoryName || lo.category} #${lo.remoteOrderId}: ${lo.summary || ''}`.trim(),
            createdAt: new Date().toISOString(),
          });
        }
      }

      // Remove cancelled/deleted order completely from localOrders so it does not clutter UI or database
      const currentIdx = db.localOrders.findIndex((o) => o.id === lo.id);
      if (currentIdx >= 0) db.localOrders.splice(currentIdx, 1);

      req.auditDetails = {
        userId: lo.placedBy?.id,
        category,
        remoteOrderId: lo.remoteOrderId,
        refundedAmount,
        balanceAfter: ownerBalanceAfter,
      };
      req.needsSave = true;
    }

    const msg = refundedAmount > 0
      ? `Đã hủy & xóa đơn #${remoteId} thành công! Đã hoàn ${refundedAmount.toLocaleString('vi-VN')}đ về ví CTV ${ownerName} (Số dư mới: ${ownerBalanceAfter.toLocaleString('vi-VN')}đ).`
      : lo?.placedBy?.role === 'ctv' && lo.status === 'completed'
        ? `Đã xóa đơn #${remoteId} đã hoàn thành khỏi hệ thống (không hoàn tiền vì đơn đã giao đủ).`
        : `Đã hủy & xóa đơn #${remoteId} khỏi hệ thống.`;

    res.json({
      success: true,
      refundedAmount,
      userBalance: !isAdmin ? ownerBalanceAfter ?? user.balance : undefined,
      message: msg,
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Không thể xóa đơn hàng (chỉ xóa được đơn chưa chạy hoặc đã hoàn thành).'),
    });
  }
}));

// ============================================================================
// WEEKLY SETTLEMENTS & TRANSACTION LEDGER
// ============================================================================
// Slice after authorization and filtering. An existing row anchors the next batch
// even when another request inserts newer records at the head of a list.
function listPage(req, lists) {
  if (req.query.paged !== '1') return lists;
  const result = { pageInfo: {} };
  for (const [key, rows] of Object.entries(lists)) {
    if (req.query.only && req.query.only !== key) continue;
    let start = 0;
    if (req.query.after) {
      const index = rows.findIndex(row => String(row.id ?? row.suid) === req.query.after);
      if (index === -1) {
        result.pageInfo[key] = { total: rows.length, expired: true };
        result[key] = [];
        continue;
      }
      start = index + 1;
    }
    const keep = Math.floor(Number(req.query['keep_' + key]) || 10);
    const size = req.query.only ? 10 : Math.max(10, Math.min(rows.length, Math.min(500, keep)));
    const items = rows.slice(start, start + size);
    result[key] = items;
    result.pageInfo[key] = { total: rows.length, more: start + items.length < rows.length };
  }
  return result;
}

app.get('/api/settlements', requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const isAdmin = user.role === 'admin';
    if (!isAdmin) {
      const sLimit = settlementUserLimiter.hit(user.id, 60000, 45);
      if (!sLimit.allowed) return sendRateLimited(res, sLimit.retryAfterSec);
    }
    if (Date.now() - lastRetentionPruneAt >= RETENTION_CHECK_INTERVAL_MS && storageHealthy) {
      if (pruneExpiredData().changed) req.needsSave = true;
    }
    const weekRange = getVnMondayWeekRange(req.query.week_start);
    const weekStart = weekRange.weekStart;
    const weekEnd = weekRange.weekEnd;
    const weekOnly = req.query.week_only === '1';
    const availableWeeks = listAvailableWeekStarts(Date.now(), isAdmin ? null : user);

    const baseTrx = isAdmin ? db.transactions : db.transactions.filter(t => t.userId === user.id);
    const weekTrx = baseTrx.filter(t => isTimestampInWeek(t.createdAt, weekRange));
    const displayTrx = weekOnly ? weekTrx : baseTrx;

    if (req.query.paged === '1' && req.query.only === 'transactions') {
      return res.json({ success: true, weekStart, weekEnd, ...listPage(req, { transactions: displayTrx }) });
    }
    if (isAdmin) {
      const hnSettle = await hnApiCall(`/api/seller-settlements?week_start=${encodeURIComponent(weekStart)}`, 'GET', null, true, 5500).catch(
        () => ({ data: null })
      );
      const ctvIds = new Set(db.users.filter(u => u.role === 'ctv').map(u => u.id));
      const gWeek = db.settings.weeklyArchive?.[weekStart] || {};
      let orderCount = Number(gWeek.orderCount || 0);
      let ctvOrderCount = Number(gWeek.ctvOrderCount || 0);
      let ctvRevenue = Number(gWeek.ctvRevenue || 0);
      let ctvCost = Number(gWeek.ctvCost || 0);
      let ctvProfit = Number(gWeek.ctvProfit || 0);
      let totalRevenue = Number(gWeek.totalRevenue || 0);
      let totalCost = Number(gWeek.totalCost || 0);
      for (const o of db.localOrders) {
        if (!isTimestampInWeek(o.createdAt, weekRange)) continue;
        const { revenue, cost, profit } = netOrderAmounts(o);
        const counted = !isFullyRefundedCancellation(o);
        if (counted) orderCount += 1;
        totalRevenue += revenue;
        totalCost += cost;
        if (ctvIds.has(o.placedBy?.id) || o.placedBy?.role === 'ctv') {
          if (counted) ctvOrderCount += 1;
          ctvRevenue += revenue;
          ctvCost += cost;
          ctvProfit += profit;
        }
      }
      const totalTopup = Number(gWeek.totalTopup || 0) + weekTrx
        .filter(t => t.type === 'admin_topup' && Number(t.amount) > 0)
        .reduce((sum, t) => sum + Number(t.amount || 0), 0);
      res.json({
        success: true,
        mode: 'admin',
        weekStart,
        weekEnd,
        availableWeeks,
        weekSummary: {
          weekStart,
          weekEnd,
          orderCount,
          ctvOrderCount,
          ctvRevenue,
          ctvCost,
          ctvProfit,
          totalRevenue,
          totalCost,
          totalProfit: totalRevenue - totalCost,
          totalTopup,
          transactionCount: Number(gWeek.transactionCount || 0) + weekTrx.length,
        },
        hnSettlement: req.query.paged === '1' ? { weekly_limit: hnSettle?.data?.weekly_limit } : hnSettle?.data || null,
        ...(req.query.paged === '1' ? listPage(req, { transactions: displayTrx }) : { localOrders: db.localOrders, transactions: displayTrx.slice(0, 100) }),
      });
    } else {
      recordCtvViewActivity(req, user, 'weekly_settlements', 'Xem đối soát tuần & số dư ví');
      const myOrders = db.localOrders.filter((o) => o.status !== 'cancelled' && o.placedBy?.id === user.id);
      const myWeekOrders = myOrders.filter((o) => isTimestampInWeek(o.createdAt, weekRange));
      const uArch = user.archivedStats || {};
      const uWeek = user.weeklyArchive?.[weekStart] || {};
      const activeTxSpent = -baseTrx.filter(t => PRUNABLE_TX_TYPES.has(t.type)).reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const totalSpent = Math.max(0, Number(uArch.prunedOrderSpent || 0) + activeTxSpent);
      const liveWeekSpent = -weekTrx.filter(t => PRUNABLE_TX_TYPES.has(t.type)).reduce((sum, t) => sum + Number(t.amount || 0), 0);
      const weekSpent = Math.max(0, Number(uWeek.spent || 0) + liveWeekSpent);
      const weekTopup = Number(uWeek.topup || 0) + weekTrx.filter(t => t.type === 'admin_topup' && Number(t.amount) > 0).reduce((sum, t) => sum + Number(t.amount || 0), 0);
      res.json({
        success: true,
        mode: 'ctv',
        weekStart,
        weekEnd,
        availableWeeks,
        summary: {
          orderCount: Number(uArch.orderCount || 0) + myOrders.length,
          totalSpent,
          currentBalance: user.balance,
        },
        weekSummary: {
          weekStart,
          weekEnd,
          orderCount: Number(uWeek.orderCount || 0) + myWeekOrders.length,
          totalSpent: weekSpent,
          totalTopup: weekTopup,
          currentBalance: user.balance,
          transactionCount: Number(uWeek.transactionCount || 0) + weekTrx.length,
        },
        ...(req.query.paged === '1' ? listPage(req, { transactions: displayTrx }) : {
          orders: myOrders.slice(0, MAX_VISIBLE_ORDERS).map(order => publicOrder({ ...order, note: null }, false)), transactions: displayTrx.slice(0, 100),
        }),
      });
    }
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// ============================================================================
// ADMIN ENDPOINTS (PER-ITEM PRICING, CTV ACCOUNTS, HOANNGUYEN CONFIG)
// ============================================================================
// Apply authorization to the entire namespace, including future admin routes.
app.use('/api/admin', requireAdmin);
app.use('/api/admin', (req, res, next) => req.method === 'GET' ? next() : financialGuard(req, res, next));

app.get('/api/admin/monitor', asyncRoute(async (req, res) => {
  if (Date.now() - lastRetentionPruneAt >= RETENTION_CHECK_INTERVAL_MS && storageHealthy) {
    if (pruneExpiredData().changed) req.needsSave = true;
  }
  const weekRange = getVnMondayWeekRange(req.query.week_start);
  const weekStart = weekRange.weekStart;
  const weekEnd = weekRange.weekEnd;
  const settlement = req.query.only ? null : await hnApiCall(`/api/seller-settlements?week_start=${weekStart}`, 'GET', null, true, 4500).catch(() => null);
  const spent = settlement?.data?.weekly_limit?.spent;
  const sourceSpent = (typeof spent === 'number' || (typeof spent === 'string' && /^\d+$/.test(spent))) && Number.isSafeInteger(Number(spent)) && Number(spent) >= 0
    ? Number(spent) : null;
  const orderStatsByCtv = new Map();
  const txByCtv = new Map();
  for (const t of db.transactions || []) {
    if (!t?.userId) continue;
    let list = txByCtv.get(t.userId);
    if (!list) {
      list = [];
      txByCtv.set(t.userId, list);
    }
    list.push(t);
  }
  const gWeek = db.settings.weeklyArchive?.[weekStart] || {};
  let weekOrderTotal = Number(gWeek.ctvOrderCount || 0);
  let weekCtvSell = Number(gWeek.ctvRevenue || 0);
  let weekCtvCost = Number(gWeek.ctvCost || 0);
  let weekCtvProfit = Number(gWeek.ctvProfit || 0);
  const activeCtvIds = new Set(db.users.filter(u => u.role === 'ctv').map(u => u.id));
  for (const o of db.localOrders) {
    const uid = o.placedBy?.id;
    const { revenue, cost, profit } = netOrderAmounts(o);
    const inWeek = isTimestampInWeek(o.createdAt, weekRange);
    const countedInWeek = inWeek && !isFullyRefundedCancellation(o);
    if (inWeek && (activeCtvIds.has(uid) || o.placedBy?.role === 'ctv')) {
      if (countedInWeek) weekOrderTotal += 1;
      weekCtvSell += revenue;
      weekCtvCost += cost;
      weekCtvProfit += profit;
    }
    if (!uid) continue;
    const st = orderStatsByCtv.get(uid) || {
      orderCount: 0, totalSell: 0, totalProfit: 0,
      weekOrderCount: 0, weekSell: 0, weekProfit: 0,
      lastOrderAt: null,
    };
    st.orderCount += 1;
    st.totalSell += revenue;
    st.totalProfit += profit;
    if (inWeek) {
      if (countedInWeek) st.weekOrderCount += 1;
      st.weekSell += revenue;
      st.weekProfit += profit;
    }
    if (!st.lastOrderAt || String(o.createdAt || '') > st.lastOrderAt) st.lastOrderAt = o.createdAt || null;
    orderStatsByCtv.set(uid, st);
  }
  const ctvs = db.users
    .filter(u => u.role === 'ctv')
    .map(u => {
      const base = sanitizeUser(u);
      const uArch = u.archivedStats || {};
      const uWeek = u.weeklyArchive?.[weekStart] || {};
      const st = orderStatsByCtv.get(u.id) || {
        orderCount: 0, totalSell: 0, totalProfit: 0,
        weekOrderCount: 0, weekSell: 0, weekProfit: 0,
        lastOrderAt: null,
      };
      const wallet = computeCtvWalletReconciliation(u, txByCtv.get(u.id));
      return {
        ...base,
        ...st,
        ...getPendingReviewSummary(u.id),
        totalTopup: wallet.totalTopup,
        totalSpent: wallet.totalSpent,
        unaccountedBalance: wallet.unaccountedBalance,
        orderCount: st.orderCount + Number(uArch.orderCount || 0),
        totalSell: st.totalSell + Number(uArch.totalSell || 0),
        totalProfit: st.totalProfit + Number(uArch.totalProfit || 0),
        weekOrderCount: st.weekOrderCount + Number(uWeek.orderCount || 0),
        weekSell: st.weekSell + Number(uWeek.sell || 0),
        weekProfit: st.weekProfit + Number(uWeek.profit || 0),
      };
    });
  const walletTotals = { totalTopup: 0, totalSpent: 0, balance: 0 };
  for (const ctv of ctvs) {
    walletTotals.totalTopup += Number(ctv.totalTopup || 0);
    walletTotals.totalSpent += Number(ctv.totalSpent || 0);
    walletTotals.balance += Number(ctv.balance || 0);
  }
  const orderByIntentId = new Map();
  for (const o of db.localOrders) {
    if (o.intentId) orderByIntentId.set(o.intentId, o);
  }
  const monitorIntents = db.orderIntents
    .filter(i => ['processing', 'uncertain'].includes(i.status) || i.requiresReview)
    .map(i => {
      const linked = orderByIntentId.get(i.id);
      return {
        ...i,
        remoteOrderId: i.remoteOrderId ?? linked?.remoteOrderId ?? null,
        actualCost: i.actualCost ?? (linked ? Number(linked.costPrice) : null),
        sellPrice: i.sellPrice ?? (linked ? Number(linked.sellPrice) : i.heldAmount),
      };
    });
  const totalBalance = walletTotals.balance;
  const suspicious = getPublicSuspiciousState();
  const sharedIpGroups = getActiveSharedIpGroups();
  const sharedPeersByCtv = new Map();
  for (const grp of sharedIpGroups) {
    for (const acc of grp.accounts) {
      const peers = grp.accounts.filter(x => x.id !== acc.id).map(x => `${x.name}${x.username ? ` (@${x.username})` : ''}`);
      sharedPeersByCtv.set(acc.id, { ip: grp.ip, peers });
    }
  }
  const activeSessionsByCtv = new Map();
  const nowSessionMs = Date.now();
  for (const sess of Object.values(db.sessions || {})) {
    const uid = typeof sess === 'string' ? sess : sess?.userId;
    if (uid && !isSessionExpired(sess, nowSessionMs)) {
      activeSessionsByCtv.set(uid, (activeSessionsByCtv.get(uid) || 0) + 1);
    }
  }
  const suspiciousCountByCtv = new Map();
  const suspiciousTypesByCtv = new Map();
  const addSuspType = (uid, type) => {
    if (!uid || uid === 'anonymous' || !type) return;
    let set = suspiciousTypesByCtv.get(uid);
    if (!set) {
      set = new Set();
      suspiciousTypesByCtv.set(uid, set);
    }
    set.add(type);
  };
  for (const item of suspicious.items) {
    if (item.type === 'shared_ip' && Array.isArray(item.details?.sharedAccounts)) {
      for (const acc of item.details.sharedAccounts) {
        if (acc?.id) {
          suspiciousCountByCtv.set(acc.id, (suspiciousCountByCtv.get(acc.id) || 0) + 1);
          addSuspType(acc.id, item.type);
        }
      }
      continue;
    }
    if (item.actorId && item.actorId !== 'anonymous') {
      suspiciousCountByCtv.set(item.actorId, (suspiciousCountByCtv.get(item.actorId) || 0) + 1);
      addSuspType(item.actorId, item.type);
    }
  }
  const ctvActivitySummary = ctvs.map((u) => {
    const evs = getMergedCtvEvents(u.id, CTV_ACTIVITY_LIMIT);
    const latest = evs[0] ? sanitizeAuditEvent(evs[0]) : null;
    const lastClient = ctvLastClient.get(u.id) || null;
    const sharedInfo = sharedPeersByCtv.get(u.id) || null;
    return {
      id: u.id,
      name: u.name,
      username: u.username,
      isLocked: Boolean(u.isLocked),
      recentEventCount: evs.length,
      lastActivityAt: latest?.createdAt || null,
      lastActivityAction: latest ? sanitizeUpstreamText(String(latest.action || '')) : null,
      lastActivityCategory: latest?.details?.category || null,
      lastIp: lastClient?.ip || latest?.details?.ip || null,
      lastClientLabel: lastClient?.clientLabel || latest?.details?.clientLabel || null,
      lastClientKind: lastClient?.clientKind || latest?.details?.clientKind || null,
      lastClientType: lastClient?.clientType || latest?.details?.clientType || null,
      lastClientReason: lastClient?.clientReason || latest?.details?.clientReason || null,
      activeSessions: activeSessionsByCtv.get(u.id) || 0,
      sharedIpPeers: sharedInfo ? sharedInfo.peers : [],
      suspiciousTypes: [...(suspiciousTypesByCtv.get(u.id) || [])],
      suspiciousCount: suspiciousCountByCtv.get(u.id) || 0,
    };
  });
  const sanitizedAuditLog = db.auditLog.map(sanitizeAuditEvent);
  res.json({
    success: true, storageHealthy,
    walletTotals,
    weekSummary: { weekStart, weekEnd, orderCount: weekOrderTotal, ctvSell: weekCtvSell, ctvCost: weekCtvCost, ctvProfit: weekCtvProfit },
    availableWeeks: listAvailableWeekStarts(),
    payment: { weekStart, weekEnd, sourceSpent, totalBalance, amount: sourceSpent === null ? null : sourceSpent + totalBalance },
    ctvActivitySummary,
    sharedIpGroups,
    blockedIps: getBlockedIpsSummary(),
    lookupQuota: getUpstreamLookupQuotaSnapshot(),
    topCtvLookupUsage: getCtvWsUsageSummary(),
    suspiciousActivities: suspicious.items,
    suspiciousMeta: suspicious.meta,
    ...listPage(req, {
      ctvs,
      intents: monitorIntents,
      cancellations: db.localOrders.filter(o => o.cancelRequested || o.refundPending),
      events: req.query.paged === '1' ? sanitizedAuditLog : sanitizedAuditLog.slice(0, 200),
    }),
  });
}));

app.post('/api/admin/monitor/suspicious/clear', (req, res) => {
  const clearedCount = suspiciousLog.length;
  suspiciousLog = [];
  suspiciousLastClearedAt = new Date().toISOString();
  req.auditDetails = { clearedSuspiciousCount: clearedCount };
  res.json({
    success: true,
    message: clearedCount > 0 ? `Đã xóa ${clearedCount} cảnh báo hoạt động đáng ngờ.` : 'Danh sách hoạt động đáng ngờ hiện đang trống.',
    suspiciousActivities: [],
    suspiciousMeta: getPublicSuspiciousState().meta,
  });
});

app.post('/api/admin/monitor/ip-block', (req, res) => {
  const ip = normalizeClientIp(req.body?.ip);
  if (!isValidBlockableIp(ip)) {
    return res.status(400).json({ success: false, message: 'Địa chỉ IP không hợp lệ hoặc là địa chỉ nội bộ (localhost) không thể chặn.' });
  }
  const callerIp = getClientIp(req);
  if (ip === callerIp) {
    return res.status(400).json({ success: false, message: 'Không thể tự chặn địa chỉ IP hiện tại của bạn.' });
  }
  const reason = sanitizeUpstreamText(String(req.body?.reason || 'Admin chặn thủ công từ bảng giám sát')).slice(0, 180) || 'Admin chặn thủ công';
  if (!Array.isArray(db.settings.blockedIps)) db.settings.blockedIps = [];
  const nextEntry = {
    ip,
    reason,
    blockedAt: new Date().toISOString(),
    blockedBy: req.user?.username || 'admin',
  };
  db.settings.blockedIps = [nextEntry, ...db.settings.blockedIps.filter(x => x && x.ip !== ip)].slice(0, 200);
  autoBlockedLoginIps.delete(ip);
  req.needsSave = true;
  req.auditDetails = { blockedIp: ip, reason };
  res.json({
    success: true,
    message: `Đã chặn địa chỉ IP ${ip}.`,
    blockedIps: getBlockedIpsSummary(),
  });
});

app.post('/api/admin/monitor/ip-unblock', (req, res) => {
  const ip = normalizeClientIp(req.body?.ip);
  if (!ip || ip === 'unknown') {
    return res.status(400).json({ success: false, message: 'Thiếu địa chỉ IP cần bỏ chặn.' });
  }
  const prevManual = Array.isArray(db.settings.blockedIps) ? db.settings.blockedIps : [];
  const hadManual = prevManual.some(x => x && x.ip === ip);
  if (hadManual) {
    db.settings.blockedIps = prevManual.filter(x => x && x.ip !== ip);
    req.needsSave = true;
  }
  const hadAuto = autoBlockedLoginIps.delete(ip);
  const hadTempBan = ipTempBan.delete(ip);
  loginIpFailTracker.delete(ip);
  loginIpLimiter.clear(ip);
  abuseStrikeCounter.clear(ip);
  req.auditDetails = { unblockedIp: ip };
  const removed = hadManual || hadAuto || hadTempBan;
  res.json({
    success: true,
    message: removed ? `Đã bỏ chặn địa chỉ IP ${ip}.` : `Địa chỉ IP ${ip} hiện không nằm trong danh sách chặn.`,
    blockedIps: getBlockedIpsSummary(),
  });
});

app.get('/api/admin/monitor/ctv/:id', (req, res) => {
  const ctv = db.users.find(u => u.id === req.params.id && u.role === 'ctv');
  if (!ctv) {
    return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản CTV này.' });
  }
  if (req.query.only === 'events' && req.query.paged !== '1') {
    const mergedEvents = getMergedCtvEvents(ctv.id, CTV_ACTIVITY_LIMIT);
    const cap = Math.min(CTV_ACTIVITY_LIMIT, Math.max(1, Number(req.query.events) || CTV_ACTIVITY_LIMIT));
    return res.json({
      success: true,
      ctv: sanitizeUser(ctv),
      eventCount: mergedEvents.length,
      events: mergedEvents.slice(0, cap).map(sanitizeAuditEvent),
    });
  }
  if (Date.now() - lastRetentionPruneAt >= RETENTION_CHECK_INTERVAL_MS && storageHealthy) {
    if (pruneExpiredData().changed) req.needsSave = true;
  }
  const weekRange = getVnMondayWeekRange(req.query.week_start);
  const ctvOrders = db.localOrders
    .filter(o => o.placedBy?.id === ctv.id)
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

  const uArch = ctv.archivedStats || {};
  const uWeek = ctv.weeklyArchive?.[weekRange.weekStart] || {};
  let totalSell = Number(uArch.totalSell || 0);
  let totalCost = Number(uArch.totalCost || 0);
  let totalProfit = Number(uArch.totalProfit || 0);
  let completedCount = Number(uArch.completedCount || 0);
  let runningCount = 0;
  let cancelledCount = Number(uArch.cancelledCount || 0);
  let weekOrderCount = Number(uWeek.orderCount || 0);
  let weekCompletedCount = Number(uWeek.completedCount || 0);
  let weekRunningCount = 0;
  let weekCancelledCount = Number(uWeek.cancelledCount || 0);
  let weekSell = Number(uWeek.sell || 0);
  let weekCost = Number(uWeek.cost || 0);
  let weekProfit = Number(uWeek.profit || 0);
  for (const o of ctvOrders) {
    const amounts = netOrderAmounts(o);
    const inWeek = isTimestampInWeek(o.createdAt, weekRange);
    totalSell += amounts.revenue;
    totalCost += amounts.cost;
    totalProfit += amounts.profit;
    if (o.status === 'cancelled') {
      cancelledCount += 1;
    } else if (o.status === 'completed') {
      completedCount += 1;
    } else {
      runningCount += 1;
    }
    if (inWeek) {
      if (!isFullyRefundedCancellation(o)) weekOrderCount += 1;
      weekSell += amounts.revenue;
      weekCost += amounts.cost;
      weekProfit += amounts.profit;
      if (o.status === 'cancelled') weekCancelledCount += 1;
      else if (o.status === 'completed') weekCompletedCount += 1;
      else weekRunningCount += 1;
    }
  }

  const ctvTransactions = db.transactions.filter(t => t.userId === ctv.id);
  const ctvTopups = ctvTransactions.filter(t => t.type === 'admin_topup' && Number(t.amount) > 0);
  const wallet = computeCtvWalletReconciliation(ctv, ctvTransactions);
  const totalTopup = wallet.totalTopup;
  const weekTopup = Number(uWeek.topup || 0) + ctvTopups
    .filter(t => isTimestampInWeek(t.createdAt, weekRange))
    .reduce((sum, t) => sum + Number(t.amount || 0), 0);
  const topupSummary = {
    totalCount: ctvTopups.length,
    mainCount: ctvTopups.length,
    mainTotal: totalTopup,
    archivedMainTopup: Number(uArch.totalTopup || 0),
    lastTopupAt: ctvTopups[0]?.createdAt || null,
  };

  // Link order debits for transparent per-order wallet reconciliation
  const debitRows = ctvTransactions.filter(t => t.type === 'order_debit');
  const debits = new Map(debitRows.map(t => [t.id, -Number(t.amount)]));
  const claimed = new Set(ctvOrders.map(o => o.intentId).filter(Boolean));
  const legacyKey = (dt, price) => JSON.stringify([dt, Number(price)]);
  const oldOrders = new Map();
  for (const o of ctvOrders) {
    if (o.intentId) continue;
    const k = legacyKey(o.createdAt, o.sellPrice);
    const list = oldOrders.get(k) || [];
    list.push(o);
    oldOrders.set(k, list);
  }
  const oldDebits = new Map();
  for (const d of debitRows) {
    if (claimed.has(d.id)) continue;
    const k = legacyKey(d.createdAt, -d.amount);
    const list = oldDebits.get(k) || [];
    list.push(d);
    oldDebits.set(k, list);
  }
  for (const [key, orders] of oldOrders) {
    const matches = oldDebits.get(key);
    if (orders.length === 1 && matches?.length === 1 && orders[0].summary && matches[0].note?.endsWith(orders[0].summary)) {
      debits.set(orders[0].id, -Number(matches[0].amount));
    }
  }

  const ctvEvents = db.auditLog
    .filter(e => e.actorId === ctv.id || e.details?.userId === ctv.id)
    .map(sanitizeAuditEvent);

  const search = String(req.query.q || '').trim().toLowerCase();
  const filtered = ctvOrders.filter(o => (!req.query.category || req.query.category === 'all' || o.category === req.query.category) &&
    (!search || [o.customer?.nickname, o.customer?.suid, o.remoteOrderId, o.id, o.summary].some(v => String(v ?? '').toLowerCase().includes(search))));
  const page = req.query.paged === '1'
    ? listPage(req, { orders: filtered, events: ctvEvents, transactions: ctvTransactions, topups: ctvTopups })
    : { orders: filtered.slice(0, 300), events: ctvEvents.slice(0, 200), transactions: ctvTransactions.slice(0, 200), topups: ctvTopups.slice(0, 200) };
  if (req.query.paged === '1' && req.query.tab && !req.query.only) {
    for (const key of ['orders', 'events', 'transactions', 'topups']) if (key !== req.query.tab) delete page[key];
  }
  res.json({
    success: true,
    ctv: sanitizeUser(ctv),
    topupSummary,
    summary: {
      balance: Number(ctv.balance || 0),
      weekStart: weekRange.weekStart,
      weekEnd: weekRange.weekEnd,
      orderCount: ctvOrders.length + Number(uArch.orderCount || 0),
      completedCount,
      runningCount,
      cancelledCount,
      totalSell,
      totalCost,
      totalProfit,
      totalTopup,
      totalSpent: wallet.totalSpent,
      held: wallet.held,
      deducted: wallet.deducted,
      unaccountedBalance: wallet.unaccountedBalance,
      weekOrderCount,
      weekCompletedCount,
      weekRunningCount,
      weekCancelledCount,
      weekSell,
      weekCost,
      weekProfit,
      weekTopup,
      lastOrderAt: ctvOrders[0]?.createdAt || null,
    },
    ...page,
    orders: page.orders?.map(o => ({
      id: o.id,
      remoteOrderId: o.remoteOrderId,
      category: o.category,
      categoryName: CATEGORY_METADATA[o.category]?.menuLabel || o.categoryName || o.category,
      summary: o.summary,
      customer: o.customer || null,
      debit: debits.get(o.intentId || o.id) ?? null,
      refundedAmount: Number(o.refundedAmount || 0),
      sellPrice: Number(o.sellPrice || 0),
      costPrice: Number(o.costPrice || 0),
      markupAmount: Number(o.markupAmount || 0),
      status: o.status || 'pending',
      isActive: !!o.isActive,
      totalCnt: Number(o.totalCnt || 0),
      completedCnt: Number(o.completedCnt || 0),
      trackUrl: o.weather?.trackUrl || null,
      createdAt: o.createdAt,
    })),

  });
});

app.post('/api/admin/intents/:id/acknowledge', asyncRoute(async (req, res) => {
  const intent = db.orderIntents.find(i => i.id === req.params.id);
  const { note, confirmed, actualCost } = req.body || {};
  if (!intent?.requiresReview || confirmed !== true || typeof note !== 'string' || note.trim().length < 10 || note.length > 500) {
    return res.status(400).json({ success: false, message: 'Cần đơn có cảnh báo, ghi chú và xác nhận đã kiểm tra chi phí tại nguồn.' });
  }
  const hasCustomCost = actualCost !== undefined && actualCost !== null && actualCost !== '';
  if (hasCustomCost && !validMoney(Number(actualCost))) {
    return res.status(400).json({ success: false, message: 'Chi phí thực tế sau đối soát không hợp lệ.' });
  }
  intent.requiresReview = false;
  intent.reviewNote = note.trim();
  intent.reviewedBy = req.user.id;
  intent.reviewedAt = new Date().toISOString();
  const order = db.localOrders.find(o => o.intentId === intent.id);
  if (order) {
    order.requiresReview = false;
    if (hasCustomCost) {
      const adjusted = Number(actualCost);
      order.costPrice = adjusted;
      order.markupAmount = Number(order.sellPrice || 0) - adjusted;
      order.costAdjustedManually = true;
      intent.actualCost = adjusted;
    }
  }
  req.auditDetails = {
    intentId: intent.id,
    note: intent.reviewNote,
    ...(hasCustomCost ? { adjustedCost: Number(actualCost) } : {}),
  };
  req.needsSave = true;
  res.json({ success: true, message: 'Đã ghi nhận chi phí nguồn và mở lại quyền đặt đơn cho CTV. Không tự điều chỉnh thêm tiền ví CTV.' });
}));

app.put('/api/admin/orders/:id/cost', asyncRoute(async (req, res) => {
  const order = db.localOrders.find(o => o.id === req.params.id);
  if (!order) return res.status(404).json({ success: false, message: 'Không tìm thấy đơn hàng này.' });
  const rawCost = Number(req.body?.costPrice);
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (!validMoney(rawCost) || note.length > 300) {
    return res.status(400).json({ success: false, message: 'Giá gốc nguồn phải là số nguyên không âm hợp lệ.' });
  }
  const oldCost = Number(order.costPrice || 0);
  order.costPrice = rawCost;
  order.markupAmount = Number(order.sellPrice || 0) - rawCost;
  order.costAdjustedManually = true;
  if (note) order.note = note;
  let unlockedReview = false;
  if (req.body?.clearReview === true) {
    order.requiresReview = false;
    const linkedIntent = order.intentId ? db.orderIntents.find(i => i.id === order.intentId) : null;
    if (linkedIntent && linkedIntent.status === 'completed' && linkedIntent.requiresReview) {
      linkedIntent.requiresReview = false;
      linkedIntent.actualCost = rawCost;
      linkedIntent.reviewedBy = req.user.id;
      linkedIntent.reviewedAt = new Date().toISOString();
      linkedIntent.reviewNote = note || 'Admin điều chỉnh giá gốc đơn hàng.';
      unlockedReview = true;
    }
  }
  req.auditDetails = {
    orderId: order.id,
    remoteOrderId: order.remoteOrderId,
    userId: order.placedBy?.id,
    oldCost,
    newCost: rawCost,
    markupAmount: order.markupAmount,
    unlockedReview,
    ...(note ? { note } : {}),
  };
  req.needsSave = true;
  res.json({
    success: true,
    order: { id: order.id, costPrice: order.costPrice, sellPrice: order.sellPrice, markupAmount: order.markupAmount, requiresReview: !!order.requiresReview },
    message: `Đã cập nhật giá gốc đơn #${order.remoteOrderId || order.id} từ ${oldCost.toLocaleString('vi-VN')}đ → ${rawCost.toLocaleString('vi-VN')}đ (Lãi mới: ${order.markupAmount > 0 ? '+' : ''}${order.markupAmount.toLocaleString('vi-VN')}đ).`,
  });
}));

app.post('/api/admin/intents/:id/reconcile', asyncRoute(async (req, res) => {
  const intent = db.orderIntents.find(i => i.id === req.params.id);
  const { resolution, note, remoteOrderId, actualCost, confirmed } = req.body || {};
  if (!intent || intent.status !== 'uncertain') return res.status(409).json({ success: false, message: 'Yêu cầu không còn chờ đối soát.' });
  if (confirmed !== true || typeof note !== 'string' || note.trim().length < 10 || note.length > 500) {
    return res.status(400).json({ success: false, message: 'Cần xác nhận đã kiểm tra nguồn và ghi chú đối soát ít nhất 10 ký tự.' });
  }
  if (resolution === 'not_created') {
    releaseIntent(intent, `Admin xác nhận nguồn chưa tạo đơn: ${note.trim()}`);
    intent.status = 'rejected';
    intent.responseStatus = 400;
    intent.response = { success: false, message: 'Admin đã đối soát: nguồn chưa tạo đơn, khoản giữ tiền đã được trả lại.' };
  } else if (resolution === 'created') {
    if (!Number.isSafeInteger(remoteOrderId) || remoteOrderId <= 0 || !validMoney(actualCost) ||
      db.localOrders.some(o => o.category === intent.category && Number(o.remoteOrderId) === remoteOrderId)) {
      return res.status(400).json({ success: false, message: 'Mã đơn/chi phí nguồn không hợp lệ hoặc đơn đã được liên kết.' });
    }
    const owner = db.users.find(u => u.id === intent.userId);
    if (!owner) return res.status(409).json({ success: false, message: 'Tài khoản đặt đơn không còn tồn tại.' });
    const order = {
      id: `EBONGIU-${crypto.randomUUID()}`, intentId: intent.id, remoteOrderId,
      category: intent.category, categoryName: CATEGORY_METADATA[intent.category].menuLabel,
      summary: intent.summary, customer: intent.customer, costPrice: actualCost,
      sellPrice: intent.sellPrice, markupAmount: intent.sellPrice - actualCost,
      placedBy: { id: owner.id, name: owner.name, username: owner.username, role: owner.role },
      status: 'pending', isActive: true, createdAt: intent.createdAt, note: note.trim()
    };
    db.localOrders.unshift(order);
    const debit = db.transactions.find(t => t.id === intent.id);
    if (debit) { debit.type = 'order_debit'; debit.note = `Đối soát đơn nguồn #${remoteOrderId}`; }
    intent.status = 'completed';
    intent.remoteOrderId = remoteOrderId;
    intent.response = { success: true, message: 'Đơn đã được admin đối soát.', order: publicOrder(order, owner.role === 'admin'), userBalance: owner.balance };
  } else return res.status(400).json({ success: false, message: 'Kết quả đối soát không hợp lệ.' });
  intent.reviewedBy = req.user.id;
  intent.reviewedAt = new Date().toISOString();
  intent.reviewNote = note.trim();
  req.auditDetails = { intentId: intent.id, resolution, note: intent.reviewNote };
  req.needsSave = true;
  res.json({ success: true, message: 'Đã lưu kết quả đối soát.' });
}));

app.post('/api/admin/orders/:id/refund', asyncRoute(async (req, res) => {
  const order = db.localOrders.find(o => o.id === req.params.id);
  const { amount, sourceRefund, note, confirmed, idempotency_key } = req.body || {};
  const verifiedDeletion = order?.weatherDeletePending && req.body?.verifiedDeleted === true &&
    !weatherMutations.has(String(order.remoteOrderId)) && sourceRefund === order.costPrice && amount === order.sellPrice;
  if (!order || (order.status !== 'cancelled' && !verifiedDeletion) || order.placedBy?.role !== 'ctv') return res.status(409).json({ success: false, message: 'Chỉ hoàn ví cho đơn CTV đã hủy tại nguồn.' });
  if (typeof idempotency_key !== 'string' || !/^[\w-]{16,80}$/.test(idempotency_key)) return res.status(400).json({ success: false, message: 'Thiếu mã chống hoàn tiền trùng.' });
  if (db.transactions.some(t => t.refundKey === idempotency_key)) return res.status(409).json({ success: false, message: 'Yêu cầu hoàn tiền này đã được xử lý.' });
  const sourceTotal = sourceRefund;
  const refundedTotal = Number(order.refundedAmount || 0) + amount;
  const refundLimit = validMoney(sourceTotal) && validMoney(order.sellPrice) && validMoney(order.costPrice)
    ? order.costPrice > 0 ? Number(BigInt(order.sellPrice) * BigInt(sourceTotal) / BigInt(order.costPrice)) : order.sellPrice
    : -1;
  if (confirmed !== true || typeof note !== 'string' || note.trim().length < 10 || note.length > 500 ||
    !validMoney(amount, false) || !validMoney(sourceRefund) || sourceTotal > order.costPrice || sourceTotal < Number(order.sourceRefunded || 0) ||
    refundedTotal > order.sellPrice || refundedTotal > refundLimit) {
    return res.status(400).json({ success: false, message: 'Số hoàn không được vượt phần đã đối soát nguồn, giá trị đơn hoặc số chưa hoàn; cần ghi chú và xác nhận.' });
  }
  const owner = db.users.find(u => u.id === order.placedBy.id);
  if (!owner || !validMoney(owner.balance + amount)) return res.status(409).json({ success: false, message: 'Số dư tài khoản nhận không hợp lệ.' });
  owner.balance += amount;
  order.sourceRefunded = sourceTotal;
  order.refundedAmount = refundedTotal;
  order.refundPending = refundedTotal < order.sellPrice;
  if (!order.refundPending) {
    const idx = db.localOrders.findIndex(o => o.id === order.id);
    if (idx >= 0) db.localOrders.splice(idx, 1);
  }
  db.transactions.unshift({
    id: crypto.randomUUID(), refundKey: idempotency_key, userId: owner.id, userName: owner.name,
    type: 'order_refund', amount, balanceAfter: owner.balance, note: `Hoàn đơn #${order.remoteOrderId}: ${note.trim()}`, createdAt: new Date().toISOString()
  });
  req.auditDetails = { orderId: order.id, userId: owner.id, amount, sourceRefund, note: note.trim() };
  req.needsSave = true;
  res.json({ success: true, message: !order.refundPending ? 'Đã hoàn đủ tiền về ví CTV và dọn sạch đơn đã hủy.' : 'Đã hoàn ví theo kết quả đối soát; đã ghi nhật ký.' });
}));

app.put('/api/admin/password', asyncRoute(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || !(await verifyPasswordAsync(currentPassword, req.user.password))) {
    return res.status(400).json({ success: false, message: 'Mật khẩu hiện tại không chính xác.' });
  }
  if (typeof newPassword !== 'string' || newPassword.length < 12 || newPassword.length > 128) {
    return res.status(400).json({ success: false, message: 'Mật khẩu mới cần từ 12 đến 128 ký tự.' });
  }
  if (await verifyPasswordAsync(newPassword, req.user.password)) {
    return res.status(400).json({ success: false, message: 'Vui lòng chọn mật khẩu mới khác mật khẩu hiện tại.' });
  }
  req.user.password = await hashPasswordAsync(newPassword);
  for (const [token, session] of Object.entries(db.sessions)) {
    const userId = typeof session === 'string' ? session : session.userId;
    if (userId === req.user.id) delete db.sessions[token];
  }
  req.needsSave = true;
  res.json({ success: true, message: 'Đã đổi mật khẩu. Vui lòng đăng nhập lại bằng mật khẩu mới.' });
}));

let upstreamCheckPending = false;
app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    if (!upstreamStatus.lastCheckedAt) {
      await hnApiCall('/api/settings?keys=is_send_task', 'GET', null, true, 4500);
    } else if (!upstreamCheckPending && Date.now() - Date.parse(upstreamStatus.lastCheckedAt) > 60000) {
      upstreamCheckPending = true;
      hnApiCall('/api/settings?keys=is_send_task', 'GET', null, true, 4500).catch(() => { }).finally(() => { upstreamCheckPending = false; });
    }
  } catch { }

  if (Date.now() - lastRetentionPruneAt >= RETENTION_CHECK_INTERVAL_MS && storageHealthy) {
    if (pruneExpiredData().changed) req.needsSave = true;
  }
  const weekRange = getVnMondayWeekRange(req.query.week_start);
  const gArch = db.settings.archivedStats || {};
  const gWeek = db.settings.weeklyArchive?.[weekRange.weekStart] || {};
  const ctvList = db.users.filter(u => u.role === 'ctv').map(u => {
    const uArch = u.archivedStats || {};
    const uWeek = u.weeklyArchive?.[weekRange.weekStart] || {};
    return {
      ...sanitizeUser(u),
      ...getPendingReviewSummary(u.id),
      totalOrders: Number(uArch.orderCount || 0),
      totalSpent: Number(uArch.totalSell || 0),
      totalProfit: Number(uArch.totalProfit || 0),
      weekOrders: Number(uWeek.orderCount || 0),
      weekSpent: Number(uWeek.sell || 0),
      weekProfit: Number(uWeek.profit || 0),
    };
  });
  if (req.query.selected) {
    const index = ctvList.findIndex(u => u.id === req.query.selected);
    if (index > 0) ctvList.unshift(...ctvList.splice(index, 1));
  }
  const ctvById = new Map(ctvList.map(ctv => [ctv.id, ctv]));
  let ctvRevenue = Number(gArch.ctvRevenue || 0);
  let ctvProfit = Number(gArch.ctvProfit || 0);
  let totalRevenue = Number(gArch.totalRevenue || 0);
  let totalCost = Number(gArch.totalCost || 0);
  let weekCtvRevenue = Number(gWeek.ctvRevenue || 0);
  let weekCtvProfit = Number(gWeek.ctvProfit || 0);
  let weekCtvOrders = Number(gWeek.ctvOrderCount || 0);
  let weekTotalRevenue = Number(gWeek.totalRevenue || 0);
  let weekTotalCost = Number(gWeek.totalCost || 0);
  let weekTotalOrders = Number(gWeek.orderCount || 0);
  for (const order of db.localOrders) {
    const { revenue, cost, profit } = netOrderAmounts(order);
    const inWeek = isTimestampInWeek(order.createdAt, weekRange);
    const countedInWeek = inWeek && !isFullyRefundedCancellation(order);
    totalRevenue += revenue;
    totalCost += cost;
    if (inWeek) {
      weekTotalRevenue += revenue;
      weekTotalCost += cost;
      if (countedInWeek) weekTotalOrders += 1;
    }
    const ctv = ctvById.get(order.placedBy?.id);
    if (ctv || order.placedBy?.role === 'ctv') {
      ctvRevenue += revenue;
      ctvProfit += profit;
      if (inWeek) {
        weekCtvRevenue += revenue;
        weekCtvProfit += profit;
        if (countedInWeek) weekCtvOrders += 1;
      }
    }
    if (ctv) {
      ctv.totalOrders++;
      ctv.totalSpent += revenue;
      ctv.totalProfit += profit;
      if (inWeek) {
        if (countedInWeek) ctv.weekOrders++;
        ctv.weekSpent += revenue;
        ctv.weekProfit += profit;
      }
    }
  }

  const totalLocalOrders = db.localOrders.length;
  const totalProfit = totalRevenue - totalCost;
  const weekTotalProfit = weekTotalRevenue - weekTotalCost;
  if (req.query.paged === '1' && req.query.only === 'ctvs') {
    return res.json({ success: true, ...listPage(req, { ctvs: ctvList }) });
  }
  const totalCtvBalance = ctvList.reduce((s, u) => s + Number(u.balance || 0), 0);
  const pendingReviewTotal = ctvList.reduce((s, u) => s + Number(u.pendingReviewCount || 0), 0);
  const pendingReviewCtvCount = ctvList.filter(u => Number(u.pendingReviewCount || 0) > 0).length;

  res.json({
    success: true,
    storage: {
      mode: postgres ? 'postgresql' : 'json',
      persistent: Boolean(postgres || process.env.DATA_DIR),
      isRender: process.env.RENDER === 'true',
      healthy: storageHealthy,
    },
    settings: {
      brandName: db.settings.brandName,
      maintenanceMode: isMaintenanceActive(),
      clientUpdateVersion: Number(db.settings.clientUpdateVersion || 0),
      defaultMarkup: db.settings.defaultMarkup,
      defaultFruitUnitMarkup: db.settings.defaultFruitUnitMarkup ?? 40,
      categoryMarkups: db.settings.categoryMarkups,
      categoryMarkupModes: db.settings.categoryMarkupModes,
      categoryMarkupPercents: db.settings.categoryMarkupPercents,
      packagePriceOverrides: db.settings.packagePriceOverrides,
      fruitUnitPrices: db.settings.fruitUnitPrices,
      fruitMutationPrices: db.settings.fruitMutationPrices,
      hoanNguyen: {
        baseUrl: db.settings.hoanNguyen.baseUrl,
        email: db.settings.hoanNguyen.email,
        ...upstreamStatus,
        user: db.settings.hoanNguyen.user,
        lastLoginAt: db.settings.hoanNguyen.lastLoginAt,
        lookupQuota: getUpstreamLookupQuotaSnapshot(),
      },
      source: {
        email: db.settings.hoanNguyen.email,
        ...upstreamStatus,
        lastLoginAt: db.settings.hoanNguyen.lastLoginAt,
        lookupQuota: getUpstreamLookupQuotaSnapshot(),
      },
    },
    stats: {
      weekStart: weekRange.weekStart,
      weekEnd: weekRange.weekEnd,
      availableWeeks: listAvailableWeekStarts(),
      weekCtvRevenue,
      weekCtvProfit,
      weekCtvOrders,
      weekTotalOrders,
      weekTotalRevenue,
      weekTotalCost,
      weekTotalProfit,
      ctvRevenue,
      ctvProfit,
      totalLocalOrders,
      totalRevenue,
      totalCost,
      totalProfit,
      totalCtvCount: ctvList.length,
      totalCtvBalance,
      pendingReviewTotal,
      pendingReviewCtvCount,
      totalTransactions: db.transactions.length,
    },
    ...listPage(req, { ctvs: ctvList }),
    transactions: req.query.paged === '1' ? undefined : db.transactions.slice(0, 80),
  });
});

// Toggle System Maintenance Mode (ADMIN ONLY — blocks all CTVs with maintenance screen while Admin retains full access)
app.post('/api/admin/maintenance', requireAdmin, asyncRoute(async (req, res) => {
  const nextState = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !isMaintenanceActive();
  db.settings.maintenanceMode = nextState;
  req.auditDetails = { maintenanceMode: nextState };
  req.needsSave = true;
  res.json({
    success: true,
    maintenanceMode: nextState,
    message: nextState
      ? 'Đã BẬT chế độ bảo trì — tất cả CTV đang đăng nhập sẽ thấy "Hệ thống ebongiu đang bảo trì".'
      : 'Đã TẮT chế độ bảo trì — các tài khoản CTV có thể sử dụng lại bình thường.',
  });
}));

// Notify all logged-in CTVs that a new ebongiu update is available (click banner to F5 reload)
app.post('/api/admin/notify-update', requireAdmin, asyncRoute(async (req, res) => {
  const prev = Number(db.settings.clientUpdateVersion || 0);
  const nextVer = Math.max(prev + 1, Date.now());
  db.settings.clientUpdateVersion = nextVer;
  req.auditDetails = { clientUpdateVersion: nextVer };
  req.needsSave = true;
  res.json({
    success: true,
    updateVersion: nextVer,
    message: 'Đã kích hoạt lệnh tự động F5 cập nhật cho toàn bộ CTV (đang đăng nhập và cả lần truy cập tiếp theo)!',
  });
}));

// Admin Backup Export & Import (Safe snapshot for migration / disaster recovery)
app.get('/api/admin/backup/export', requireAdmin, (req, res) => {
  const safeSettings = structuredClone(db.settings);
  if (safeSettings.hoanNguyen) {
    safeSettings.hoanNguyen.password = '';
    safeSettings.hoanNguyen.token = '';
  }
  const snapshot = {
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: safeSettings,
    users: db.users,
    localOrders: db.localOrders,
    transactions: db.transactions,
    orderIntents: db.orderIntents,
    auditLog: db.auditLog,
  };
  res.setHeader('Content-Disposition', `attachment; filename="ebongiu-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json({ success: true, backup: snapshot });
});

app.post('/api/admin/backup/import', requireAdmin, express.json({ limit: '10mb' }), asyncRoute(async (req, res) => {
  const raw = req.body?.backup || req.body;
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.users) || !raw.users.some(u => u && u.role === 'admin' && u.id && u.username && u.password)) {
    return res.status(400).json({ success: false, message: 'Tệp sao lưu không hợp lệ hoặc thiếu tài khoản quản trị viên.' });
  }
  const arrays = ['localOrders', 'transactions', 'orderIntents', 'auditLog'];
  for (const name of arrays) {
    if (raw[name] !== undefined && !Array.isArray(raw[name])) {
      return res.status(400).json({ success: false, message: `Trường ${name} trong tệp sao lưu không hợp lệ.` });
    }
  }
  const seenUserIds = new Set();
  const seenUsernames = new Set();
  for (const u of raw.users) {
    const cleanUname = typeof u?.username === 'string' ? u.username.trim().toLowerCase() : '';
    if (!u || typeof u !== 'object' || typeof u.id !== 'string' || !u.id.trim() || !cleanUname || !['admin', 'ctv'].includes(u.role) || !validMoney(Number(u.balance ?? 0))) {
      return res.status(400).json({ success: false, message: 'Danh sách tài khoản trong tệp sao lưu không hợp lệ.' });
    }
    if (seenUserIds.has(u.id) || seenUsernames.has(cleanUname)) {
      return res.status(400).json({ success: false, message: 'Danh sách tài khoản trong tệp sao lưu có mã hoặc tên đăng nhập bị trùng.' });
    }
    seenUserIds.add(u.id);
    seenUsernames.add(cleanUname);
  }
  for (const name of arrays) {
    const list = raw[name] || [];
    const seenIds = new Set();
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
        return res.status(400).json({ success: false, message: `Trường ${name} trong tệp sao lưu có bản ghi thiếu mã định danh.` });
      }
      if (seenIds.has(item.id)) {
        return res.status(400).json({ success: false, message: `Trường ${name} trong tệp sao lưu có mã bản ghi bị trùng.` });
      }
      seenIds.add(item.id);
    }
  }

  const currentHn = structuredClone(db.settings.hoanNguyen);
  const currentSessions = structuredClone(db.sessions);
  const candidate = {
    settings: {
      ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}),
      hoanNguyen: {
        ...(raw.settings?.hoanNguyen || {}),
        email: currentHn.email || raw.settings?.hoanNguyen?.email || '',
        password: currentHn.password || '',
        token: currentHn.token || '',
        user: currentHn.user || null,
        lastLoginAt: currentHn.lastLoginAt || null,
      },
    },
    users: structuredClone(raw.users),
    sessions: currentSessions,
    localOrders: structuredClone(raw.localOrders || []),
    transactions: structuredClone(raw.transactions || []),
    orderIntents: structuredClone(raw.orderIntents || []),
    auditLog: structuredClone(raw.auditLog || []).slice(0, MAX_AUDIT_LOG_ENTRIES),
  };

  let normalized;
  try {
    normalized = normalizeDb(candidate).data;
  } catch (err) {
    return res.status(400).json({ success: false, message: `Không thể khôi phục tệp sao lưu: ${err.message}` });
  }

  // Keep only sessions whose user still exists and is unlocked in the restored DB.
  for (const [tok, sess] of Object.entries(normalized.sessions)) {
    const owner = normalized.users.find(u => u.id === sess?.userId && !u.isLocked);
    if (!owner) delete normalized.sessions[tok];
  }

  Object.assign(db, normalized);
  settingsVersion += 1;
  catalogResponseCache.clear();
  orderCache = {};
  req.auditDetails = { restoredUsers: db.users.length, restoredOrders: db.localOrders.length, restoredTransactions: db.transactions.length };
  req.needsSave = true;
  res.json({
    success: true,
    message: `Đã khôi phục thành công ${db.users.filter(u => u.role === 'ctv').length} tài khoản CTV, ${db.localOrders.length} đơn hàng và ${db.transactions.length} giao dịch!`,
  });
}));

app.put(['/api/admin/settings', '/api/admin/ctv/:id/pricing'], requireAdmin, asyncRoute(async (req, res) => {
  try {
    const {
      defaultMarkup,
      defaultFruitUnitMarkup,
      categoryMarkups,
      categoryMarkupModes,
      categoryMarkupPercents,
      packagePriceOverrides,
      fruitUnitPrices,
      fruitMutationPrices,
      resetCategoryOverrides,
      categoryRules,
      hoanNguyenEmail,
      hoanNguyenPassword,
      sourceEmail,
      sourcePassword,
    } = req.body || {};
    const productTables = { packagePriceOverrides, fruitUnitPrices, fruitMutationPrices };
    let ctv;
    if (req.params.id !== undefined) {
      ctv = db.users.find(u => u.id === req.params.id && u.role === 'ctv' && !u.archivedAt);
      if (!ctv) return res.status(404).json({ success: false, message: 'Không tìm thấy CTV.' });
      if (Object.keys(req.body || {}).some(key => !Object.hasOwn(productTables, key) && key !== 'categoryRules' && key !== 'resetCategoryOverrides')) {
        throw new Error('Thay đổi này không thuộc bảng giá của CTV đã chọn.');
      }
    }
    if (categoryRules !== undefined) {
      if (!ctv || !categoryRules || typeof categoryRules !== 'object' || Array.isArray(categoryRules)) {
        throw new Error('Bảng giá danh mục CTV không hợp lệ.');
      }
      for (const [key, rule] of Object.entries(categoryRules)) {
        if (!Object.hasOwn(CATEGORY_METADATA, key)) throw new Error('Danh mục CTV không hợp lệ.');
        if (rule === null) continue;
        if (!rule || !['fixed', 'percent'].includes(rule.mode) || !validMoney(rule.fixed) || !validPercent(rule.percent) ||
          Math.round(rule.percent * 100) / 100 !== rule.percent ||
          (key === 'fruit_by_fruit' ? !validMoney(rule.orderFee) : rule.orderFee !== undefined)) {
          throw new Error('Kiểm tra mức cộng, phần trăm và phí đơn trong danh mục đã chọn.');
        }
      }
    }
    const upstreamEmail = sourceEmail !== undefined ? sourceEmail : hoanNguyenEmail;
    const upstreamPassword = sourcePassword !== undefined ? sourcePassword : hoanNguyenPassword;

    const catKeyPattern = /^(fruit_coin|fruit_by_fruit|buff_tim|buff_luot_xem|buff_fan|buff_buoc_chan|buff_sao|guestbook|farm_gift|mail_gift|weather_buff)$/;
    for (const value of [defaultMarkup, defaultFruitUnitMarkup]) {
      if (value !== undefined && !validMoney(value)) throw new Error('Mức cộng giá phải là số nguyên không âm và hữu hạn.');
    }
    if (categoryMarkupModes !== undefined) {
      if (!categoryMarkupModes || typeof categoryMarkupModes !== 'object' || Array.isArray(categoryMarkupModes)) {
        throw new Error('Chế độ tính giá danh mục không hợp lệ.');
      }
      for (const [key, mode] of Object.entries(categoryMarkupModes)) {
        if (!catKeyPattern.test(key) || !['fixed', 'percent'].includes(mode)) {
          throw new Error('Khóa hoặc chế độ tính giá (VNĐ / %) không hợp lệ.');
        }
      }
    }
    if (categoryMarkupPercents !== undefined) {
      if (!categoryMarkupPercents || typeof categoryMarkupPercents !== 'object' || Array.isArray(categoryMarkupPercents)) {
        throw new Error('Bảng phần trăm danh mục không hợp lệ.');
      }
      for (const [key, pct] of Object.entries(categoryMarkupPercents)) {
        if (!catKeyPattern.test(key) || !validPercent(pct)) {
          throw new Error('Phần trăm cộng giá phải nằm trong khoảng 0 đến 500%.');
        }
      }
    }
    if (resetCategoryOverrides !== undefined) {
      if (!Array.isArray(resetCategoryOverrides) || !resetCategoryOverrides.every(k => typeof k === 'string' && catKeyPattern.test(k))) {
        throw new Error('Danh sách đặt lại giá danh mục không hợp lệ.');
      }
    }
    for (const [label, values, keyPattern] of [
      ['categoryMarkups', categoryMarkups, catKeyPattern],
      ['packagePriceOverrides', packagePriceOverrides, /^(fruit_coin|buff_tim|buff_luot_xem|buff_fan|buff_buoc_chan|buff_sao|guestbook|farm_gift|mail_gift|weather_buff):[1-9]\d*$/],
      ['fruitUnitPrices', fruitUnitPrices, /^[1-9]\d*$/],
      ['fruitMutationPrices', fruitMutationPrices, /^[1-9]\d*:(?:[1-9]|1\d)$/],
    ]) {
      if (values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).length > 5000)) throw new Error(`Bảng ${label} không hợp lệ.`);
      for (const [key, value] of Object.entries(values || {})) {
        if (!keyPattern.test(key) || (value !== null && value !== '' && !validMoney(value))) throw new Error(`Khóa hoặc số tiền trong ${label} không hợp lệ.`);
        if (label === 'categoryMarkups' && !validMoney(value)) throw new Error('Mức cộng danh mục không hợp lệ.');
      }
    }
    if (upstreamEmail !== undefined && (typeof upstreamEmail !== 'string' || upstreamEmail.length > 254)) throw new Error('Email nguồn không hợp lệ.');
    if (upstreamPassword !== undefined && (typeof upstreamPassword !== 'string' || upstreamPassword.length > 128)) throw new Error('Mật khẩu nguồn không hợp lệ.');

    if (defaultMarkup !== undefined) {
      db.settings.defaultMarkup = Math.max(0, Number(defaultMarkup));
    }
    if (defaultFruitUnitMarkup !== undefined) {
      db.settings.defaultFruitUnitMarkup = Math.max(0, Number(defaultFruitUnitMarkup));
    }
    if (categoryMarkups && typeof categoryMarkups === 'object') {
      for (const [k, v] of Object.entries(categoryMarkups)) {
        if (v !== undefined && v !== '') {
          db.settings.categoryMarkups[k] = Math.max(0, Number(v));
        }
      }
    }
    if (categoryMarkupModes && typeof categoryMarkupModes === 'object') {
      db.settings.categoryMarkupModes = db.settings.categoryMarkupModes || {};
      for (const [k, v] of Object.entries(categoryMarkupModes)) {
        db.settings.categoryMarkupModes[k] = v;
      }
    }
    if (categoryMarkupPercents && typeof categoryMarkupPercents === 'object') {
      db.settings.categoryMarkupPercents = db.settings.categoryMarkupPercents || {};
      for (const [k, v] of Object.entries(categoryMarkupPercents)) {
        db.settings.categoryMarkupPercents[k] = Math.round(Number(v) * 100) / 100;
      }
    }
    const target = ctv ? (ctv.productPrices ??= {}) : db.settings;
    if (categoryRules) {
      const rules = target.categoryRules ??= {};
      for (const [key, rule] of Object.entries(categoryRules)) {
        if (rule === null) delete rules[key];
        else rules[key] = {
          mode: rule.mode, fixed: rule.fixed, percent: rule.percent,
          ...(key === 'fruit_by_fruit' && { orderFee: rule.orderFee }),
        };
      }
      if (!Object.keys(rules).length) delete target.categoryRules;
    }
    if (Array.isArray(resetCategoryOverrides)) {
      for (const catKey of resetCategoryOverrides) {
        if (catKey === 'fruit_by_fruit') {
          if (ctv) {
            delete target.fruitUnitPrices;
            delete target.fruitMutationPrices;
          } else {
            target.fruitUnitPrices = {};
            target.fruitMutationPrices = {};
          }
        } else {
          for (const pkgKey of Object.keys(target.packagePriceOverrides || {})) {
            if (pkgKey.startsWith(`${catKey}:`)) delete target.packagePriceOverrides[pkgKey];
          }
          if (ctv && !Object.keys(target.packagePriceOverrides || {}).length) delete target.packagePriceOverrides;
        }
      }
    }
    for (const [table, changes] of Object.entries(productTables)) {
      if (!changes) continue;
      const prices = target[table] ??= {};
      for (const [key, value] of Object.entries(changes)) {
        if (value === null || value === '' || (table === 'packagePriceOverrides' && value === 0)) {
          delete prices[key];
        } else {
          prices[key] = value;
        }
      }
      if (ctv && !Object.keys(prices).length) delete target[table];
    }
    if (ctv && !Object.keys(target).length) delete ctv.productPrices;

    let needRelogin = false;
    if (upstreamEmail && upstreamEmail.trim() !== db.settings.hoanNguyen.email) {
      db.settings.hoanNguyen.email = upstreamEmail.trim();
      needRelogin = true;
    }
    if (upstreamPassword && upstreamPassword.trim() !== '') {
      db.settings.hoanNguyen.password = upstreamPassword;
      needRelogin = true;
    }

    settingsVersion += 1;
    catalogResponseCache.clear();
    if (needRelogin) {
      closePersistentGameSocket('relogin');
      db.settings.hoanNguyen.token = '';
      orderCache = {};
      catalogCache = { timestamp: 0, raw: null };
      await saveDb(db);
      await loginToHoanNguyen(true);
      await fetchRawCatalogFromHoanNguyen(true);
    } else {
      req.needsSave = true;
    }

    res.json({
      success: true,
      message: 'Đã lưu toàn bộ bảng giá CTV và cấu hình hệ thống thành công!',
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: publicError(req, err, 'Lỗi khi lưu cấu hình.'),
    });
  }
}));

async function handleReconnectSource(req, res) {
  try {
    closePersistentGameSocket('reconnect');
    await loginToHoanNguyen(true);
    await fetchRawCatalogFromHoanNguyen(true);
    await probeUpstreamLookupQuota(2000).catch(() => null);
    res.json({
      success: true,
      message: 'Đã kết nối lại và đồng bộ dữ liệu mới nhất từ hệ thống nguồn!',
      hoanNguyen: {
        email: db.settings.hoanNguyen.email,
        ...upstreamStatus,
        user: db.settings.hoanNguyen.user,
        lastLoginAt: db.settings.hoanNguyen.lastLoginAt,
        lookupQuota: getUpstreamLookupQuotaSnapshot(),
      },
    });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: publicError(req, err, 'Không thể kết nối tới hệ thống nguồn.'),
    });
  }
}
app.post('/api/admin/hoannguyen/reconnect', requireAdmin, handleReconnectSource);
app.post('/api/admin/source/reconnect', requireAdmin, handleReconnectSource);

async function handleAdminSourceQuota(req, res) {
  try {
    const wantProbe = req.query.probe === '1' || !upstreamLookupQuota.known;
    const quota = wantProbe ? await probeUpstreamLookupQuota(5500) : getUpstreamLookupQuotaSnapshot();
    res.json({
      success: true,
      lookupQuota: quota,
      topCtvLookupUsage: getCtvWsUsageSummary(),
    });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: publicError(req, err, 'Chưa kiểm tra được hạn mức tra cứu từ hệ thống nguồn.'),
      lookupQuota: getUpstreamLookupQuotaSnapshot(),
      topCtvLookupUsage: getCtvWsUsageSummary(),
    });
  }
}
app.get('/api/admin/source/quota', requireAdmin, asyncRoute(handleAdminSourceQuota));
app.get('/api/admin/hoannguyen/quota', requireAdmin, asyncRoute(handleAdminSourceQuota));

// Create CTV Account
app.post('/api/admin/ctv', requireAdmin, asyncRoute(async (req, res) => {
  const { name, username, email, password, phone, balance } = req.body || {};
  const cleanUsername = String(username || '').trim().toLowerCase();
  const cleanEmail = String(email || `${cleanUsername}@ebongiu.invalid`).trim().toLowerCase();

  if (typeof name !== 'string' || !name.trim() || name.length > 100 || !/^[a-z0-9_.-]{3,50}$/.test(cleanUsername) ||
    typeof password !== 'string' || password.length < 12 || password.length > 128 || cleanEmail.length > 254 || String(phone || '').length > 30) {
    return res.status(400).json({
      success: false,
      message: 'Tên đăng nhập cần 3–50 ký tự hợp lệ, tên tối đa 100 ký tự; mật khẩu cần 12–128 ký tự.',
    });
  }

  const exists = db.users.some(
    (u) => u.username?.toLowerCase() === cleanUsername || u.email?.toLowerCase() === cleanEmail
  );
  if (exists) {
    return res.status(400).json({
      success: false,
      message: 'Tên đăng nhập hoặc Email CTV đã tồn tại.',
    });
  }

  const initBalance = balance === undefined ? 0 : balance;
  if (!validMoney(initBalance)) return res.status(400).json({ success: false, message: 'Số dư khởi tạo phải là số nguyên không âm và hữu hạn.' });
  const newCtv = {
    id: `usr_ctv_${crypto.randomUUID()}`,
    username: cleanUsername,
    email: cleanEmail,
    password: await hashPasswordAsync(String(password)),
    name: String(name).trim(),
    phone: String(phone || '').trim(),
    role: 'ctv',
    balance: initBalance,
    isLocked: false,
    createdAt: new Date().toISOString(),
  };

  db.users.push(newCtv);
  if (initBalance > 0) {
    db.transactions.unshift({
      id: crypto.randomUUID(),
      userId: newCtv.id,
      userName: newCtv.name,
      type: 'admin_topup',
      amount: initBalance,
      balanceAfter: initBalance,
      note: 'Số dư khởi tạo khi mở tài khoản CTV',
      createdAt: new Date().toISOString(),
    });
  }
  req.needsSave = true;

  res.json({
    success: true,
    message: `Đã tạo tài khoản CTV "${newCtv.name}" (${newCtv.username}) thành công!`,
    ctv: sanitizeUser(newCtv),
  });
}));

// Update CTV Account
app.put('/api/admin/ctv/:id', requireAdmin, asyncRoute(async (req, res) => {
  const ctv = db.users.find((u) => u.id === req.params.id && u.role === 'ctv');
  if (!ctv) {
    return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản CTV.' });
  }

  const { name, email, phone, password, isLocked } = req.body || {};
  if ((password !== undefined && (typeof password !== 'string' || password.length < 12 || password.length > 128)) ||
    (isLocked !== undefined && typeof isLocked !== 'boolean') ||
    (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 100)) ||
    (email !== undefined && (typeof email !== 'string' || email.length > 254 || db.users.some(u => u.id !== ctv.id && u.email?.toLowerCase() === email.trim().toLowerCase()))) ||
    (phone !== undefined && (typeof phone !== 'string' || phone.length > 30))) {
    return res.status(400).json({ success: false, message: 'Thông tin cập nhật không hợp lệ, email bị trùng hoặc mật khẩu chưa đủ 12 ký tự.' });
  }
  if (name !== undefined) ctv.name = String(name).trim();
  if (email !== undefined) ctv.email = String(email).trim().toLowerCase();
  if (phone !== undefined) ctv.phone = String(phone).trim();
  if (password !== undefined && String(password).trim() !== '') {
    ctv.password = await hashPasswordAsync(password);
  }
  if (isLocked !== undefined) ctv.isLocked = !!isLocked;
  if (password !== undefined || isLocked === true) {
    for (const [token, session] of Object.entries(db.sessions)) if (session.userId === ctv.id) delete db.sessions[token];
  }
  req.auditDetails = { userId: ctv.id, passwordReset: password !== undefined, isLocked: ctv.isLocked };

  req.needsSave = true;
  res.json({
    success: true,
    message: `Đã cập nhật tài khoản CTV "${ctv.name}".`,
    ctv: sanitizeUser(ctv),
  });
}));

// Top-up / Deduct CTV Balance
app.post('/api/admin/ctv/:id/balance', requireAdmin, asyncRoute(async (req, res) => {
  const ctv = db.users.find((u) => u.id === req.params.id && u.role === 'ctv');
  if (!ctv) {
    return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản CTV.' });
  }

  const amount = req.body?.amount;
  const adjustmentKey = req.body?.idempotency_key;
  if (typeof adjustmentKey !== 'string' || !/^[\w-]{16,80}$/.test(adjustmentKey)) return res.status(400).json({ success: false, message: 'Thiếu mã chống điều chỉnh ví trùng.' });
  if (db.transactions.some(t => t.adjustmentKey === adjustmentKey)) return res.status(409).json({ success: false, message: 'Yêu cầu điều chỉnh ví đã được xử lý.' });
  const note = String(req.body?.note || 'Admin điều chỉnh số dư').trim();
  if (!validMoney(ctv.balance) || !Number.isSafeInteger(amount) || amount === 0 || !validMoney(ctv.balance + amount) || note.length > 500) {
    return res.status(400).json({ success: false, message: 'Số tiền phải là số nguyên khác 0, không làm ví âm hoặc vượt giới hạn.' });
  }

  ctv.balance += amount;
  db.transactions.unshift({
    id: crypto.randomUUID(),
    adjustmentKey,
    userId: ctv.id,
    userName: ctv.name,
    type: amount > 0 ? 'admin_topup' : 'admin_deduct',
    amount,
    balanceAfter: ctv.balance,
    note,
    createdAt: new Date().toISOString(),
  });
  req.auditDetails = { userId: ctv.id, amount, balanceAfter: ctv.balance, note };
  req.needsSave = true;

  res.json({
    success: true,
    message: `Đã ${amount > 0 ? 'nạp' : 'trừ'} ${Math.abs(amount).toLocaleString('vi-VN')}đ cho CTV ${ctv.name
      }. Số dư mới: ${ctv.balance.toLocaleString('vi-VN')}đ`,
    ctv: sanitizeUser(ctv),
  });
}));

// Delete CTV Account
app.delete('/api/admin/ctv/:id', requireAdmin, asyncRoute(async (req, res) => {
  const idx = db.users.findIndex((u) => u.id === req.params.id && u.role === 'ctv');
  if (idx < 0) {
    return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản CTV.' });
  }
  const removed = db.users[idx];
  if (req.body?.confirmDelete !== true) {
    return res.status(400).json({ success: false, message: 'Tải lại trang và xác nhận xóa vĩnh viễn tài khoản CTV.' });
  }
  if (Number(removed.balance ?? 0) !== 0) {
    return res.status(409).json({ success: false, message: 'Hãy đối soát và đưa số dư ví CTV về 0đ trước khi xóa.' });
  }
  const pendingIntent = db.orderIntents.some(i => i.userId === removed.id &&
    (i.requiresReview || ['processing', 'uncertain'].includes(i.status)));
  const pendingOrder = db.localOrders.find(o => o.placedBy?.id === removed.id &&
    (o.requiresReview || o.cancelRequested || o.refundPending || o.weatherDeletePending ||
      (o.status !== 'completed' && !(o.status === 'cancelled' && Number(o.refundedAmount || 0) >= Number(o.sellPrice || 0)))));
  if (pendingIntent || pendingOrder) {
    return res.status(409).json({ success: false, message: 'CTV còn đơn đang xử lý hoặc chờ đối soát. Hãy xử lý xong đơn và khoản hoàn trước khi xóa.' });
  }
  for (const order of db.localOrders) {
    if (order.placedBy?.id === removed.id && !order.placedBy.role) order.placedBy.role = 'ctv';
  }
  db.users.splice(idx, 1);
  db.orderIntents = db.orderIntents.filter(i => i.userId !== removed.id || i.reviewedAt);
  for (const [token, session] of Object.entries(db.sessions)) {
    if ((session?.userId ?? session) === removed.id) delete db.sessions[token];
  }
  req.auditDetails = { userId: removed.id, username: removed.username };
  req.needsSave = true;
  res.json({
    success: true,
    message: `Đã xóa tài khoản CTV "${removed.username}".`,
  });
}));

// SPA Root Fallback + 0-byte 404 for unknown paths (stops cache-busting DDoS amplification)
app.use('/api', (req, res) => {
  if (!req.user) recordAbuseStrike(getClientIp(req), 2);
  res.status(404).json({ success: false, message: 'API không tồn tại.' });
});
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.status === 413 || err?.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Dữ liệu gửi lên vượt quá giới hạn cho phép.' });
  }
  const status = err?.status === 503 ? 503 : err?.status === 429 ? 429 : 400;
  const message = status === 503 || status === 429 ? err.message : 'Yêu cầu không hợp lệ. Vui lòng kiểm tra lại dữ liệu.';
  res.status(status).json({ success: false, message });
});
app.get('/', (req, res) => {
  if (serveCachedStatic(req, res, 'index.html')) return;
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});
app.use((req, res) => {
  if (!hasValidSession(req)) recordAbuseStrike(getClientIp(req), 1);
  res.status(404).end();
});

let retentionTimer = null;
let runtimeCleanupTimer = null;
const httpServer = app.listen(PORT, HOST, async () => {
  ensureProtectedAssets();
  // Release idle esbuild child service process after startup bundle is cached (~23-59MB RAM saved)
  if (HAS_ESBUILD && typeof esbuild.stop === 'function') {
    Promise.resolve(esbuild.stop()).catch(() => { });
  }
  console.log(`ebongiu Server running at http://localhost:${PORT} (storage: ${postgres ? 'postgresql' : 'json'})`);
  if (typeof setInterval === 'function') {
    retentionTimer = setInterval(() => {
      if (!storageHealthy) return;
      const pruned = pruneExpiredData();
      if (pruned.changed) {
        saveDb(db).catch(err => console.warn('Retention cleanup save warning:', err?.message || err));
      }
    }, RETENTION_CHECK_INTERVAL_MS);
    retentionTimer.unref?.();

    runtimeCleanupTimer = setInterval(() => {
      if (!storageHealthy) tryRecoverTransientPostgres();
      pruneMonitorRuntimeMaps(Date.now());
    }, 60 * 1000);
    runtimeCleanupTimer.unref?.();
  }
  try {
    await hnApiCall('/api/settings?keys=is_send_task', 'GET', null, true, 5500);
    console.log('HoanNguyen API verified via HTTPS.');
    probeUpstreamLookupQuota(5000).catch(() => { });
  } catch (err) {
    console.warn('Initial HoanNguyen login warning:', err.message);
  }
});

// Render reverse proxy compatibility & Slowloris/flood socket protection
if (httpServer && typeof httpServer === 'object') {
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;
  httpServer.requestTimeout = 30000;
  httpServer.maxRequestsPerSocket = 100;
  httpServer.maxHeadersCount = 60;
}

let shuttingDown = false;
async function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
  if (runtimeCleanupTimer) {
    clearInterval(runtimeCleanupTimer);
    runtimeCleanupTimer = null;
  }
  closePersistentGameSocket('shutdown');
  try {
    if (httpServer && typeof httpServer.close === 'function') {
      httpServer.closeIdleConnections?.();
      await Promise.race([
        new Promise((resolve) => {
          try { httpServer.close(() => resolve()); } catch { resolve(); }
        }),
        new Promise((resolve) => setTimeout(resolve, 5000).unref?.()),
      ]);
    }
    if (postgres) {
      await postgres.flush().catch(() => { });
      await postgres.close().catch(() => { });
    }
  } finally {
    if (typeof process.exit === 'function') process.exit(0);
  }
}
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
process.on('unhandledRejection', (err) => {
  console.error('Unhandled async error:', err?.message || String(err));
});
