const UPTIMEROBOT_API = 'https://api.uptimerobot.com/v3';
const HISTORY_DAYS = 30;
const MAX_MONITORS = 50;
const MAX_STATS_REQUESTS_PER_REFRESH = 4;
const SUPPLEMENTARY_CACHE_SECONDS = 60;
// Monitor state is fetched each minute. Incident history and uptime values are
// refreshed in small batches, keeping every refresh below the Free plan's
// 10-request/minute limit even with a full monitor list.
const CACHE_SECONDS = 60;
const STALE_CACHE_SECONDS = 60 * 60;
const STATUS_ORIGIN = 'https://status.quydang.name.vn';
const STATUS_HOST = 'status-api.quydang.name.vn';
const UPSTREAM_TIMEOUT_MS = 4000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
// The browser coalesces refreshes and Vercel caches successful results, while
// this remains a last-resort guard for direct API abuse.
const MAX_REQUESTS_PER_WINDOW = 12;

let cachedPayload = null;
let cachedAt = 0;
let loadingPayload = null;
let cachedIncidents = null;
let cachedIncidentsAt = 0;
let cachedIncidentsStart = '';
let nextStatsOffset = 0;
const uptimeStatsCache = new Map();
const requestBuckets = new Map();

function setHeaders(response) {
  response.setHeader('Access-Control-Allow-Origin', STATUS_ORIGIN);
  response.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Accept');
  response.setHeader('Access-Control-Expose-Headers', 'Retry-After, X-Status-Data-Stale');
  response.setHeader('Access-Control-Max-Age', '86400');
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Vary', 'Origin');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  response.setHeader('Content-Security-Policy', `default-src 'none'; frame-ancestors 'none'; base-uri 'none'`);
  response.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
}

function setSuccessCacheHeaders(response) {
  response.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  response.setHeader('Vercel-CDN-Cache-Control', `max-age=${CACHE_SECONDS}`);
}

function apiUrl(path) {
  return path.startsWith('http') ? path : `${UPTIMEROBOT_API}${path}`;
}

async function uptimeRobotGet(path, apiKey) {
  let lastError;

  // A short retry protects the page from an occasional upstream 429/5xx while
  // still staying comfortably inside this function's 10-second budget.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const upstream = await fetch(apiUrl(path), {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (upstream.ok) return upstream.json();
      lastError = new Error(`UptimeRobot trả về mã HTTP ${upstream.status}`);
      // Retrying 429 consumes more of an already exhausted quota. Let cached
      // data carry the page until the next normal refresh instead.
      if (upstream.status === 429 || upstream.status < 500) break;
    } catch (error) {
      lastError = error;
      if (attempt === 1) break;
    }

    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
  }

  throw lastError || new Error('Không thể kết nối đến UptimeRobot.');
}

function startOfUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function getDateRange() {
  const now = new Date();
  const today = startOfUtcDay(now);
  const start = new Date(today);
  start.setUTCDate(start.getUTCDate() - (HISTORY_DAYS - 1));
  return { start, now };
}

function isOverlapping(leftStart, leftEnd, rightStart, rightEnd) {
  return leftStart <= rightEnd && leftEnd >= rightStart;
}

function toValidDate(value, fallback) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.valueOf()) ? date : fallback;
}

function getMonitorState(status) {
  switch (String(status).toUpperCase()) {
    case 'UP':
      return { online: true, tone: 'ok', label: 'Hoạt động' };
    case 'PAUSED':
    case 'PAUSING':
    case 'STOPPED':
      return { online: null, tone: 'paused', label: 'Tạm dừng' };
    case 'STARTED':
    case 'STARTING':
    case 'PENDING':
      return { online: null, tone: 'paused', label: 'Đang kiểm tra' };
    case 'LOOKS_DOWN':
      return { online: false, tone: 'error', label: 'Có thể lỗi' };
    case 'DOWN':
    default:
      return { online: false, tone: 'error', label: 'Sự cố' };
  }
}

function displayAddress(url) {
  const rawAddress = String(url || '').trim();
  try {
    const hostname = new URL(rawAddress).hostname;
    if (hostname) return hostname;
  } catch {
    // Continue with the non-URL fallback below.
  }

  // Some monitor types can contain a host/IP rather than a full URL. Never
  // expose a path, query string, credentials, or port in that fallback either.
  const withoutProtocol = rawAddress.replace(/^[a-z][a-z\d+.-]*:\/\//i, '');
  const hostname = withoutProtocol
    .split(/[/?#]/, 1)[0]
    .replace(/^.*@/, '')
    .replace(/:\d+$/, '');
  return hostname || 'Không có địa chỉ';
}

function isIpAddress(value) {
  const hostname = String(value || '').replace(/^\[|\]$/g, '');
  const octets = hostname.split('.');
  const isIpv4 = octets.length === 4
    && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
  return isIpv4 || hostname.includes(':');
}

function displayMonitorAddress(monitor) {
  // HTTP, keyword, ping, port, heartbeat, DNS, UDP, and API monitors can use
  // different target field names. Prefer the URL, then fall back to the host
  // fields without ever exposing monitor credentials or request details.
  const target = [monitor.url, monitor.host, monitor.hostname, monitor.address, monitor.target]
    .find((value) => typeof value === 'string' && value.trim());
  const address = displayAddress(target);
  return isIpAddress(address) ? null : address;
}

function getMonitorIntervalSeconds(monitor) {
  const rawInterval = [
    monitor.intervalSeconds,
    monitor.monitorInterval,
    monitor.checkInterval,
    monitor.interval,
  ].find((value) => value !== null && value !== undefined && String(value).trim() !== '');

  if (typeof rawInterval === 'string') {
    const compactInterval = rawInterval.trim().toLowerCase().match(/^(\d+)\s*([smh])$/);
    if (compactInterval) {
      const amount = Number(compactInterval[1]);
      const multiplier = { s: 1, m: 60, h: 3600 }[compactInterval[2]];
      const seconds = amount * multiplier;
      return Number.isSafeInteger(seconds) && seconds >= 10 && seconds <= 86400 ? seconds : null;
    }
  }

  const seconds = Number(rawInterval);
  return Number.isSafeInteger(seconds) && seconds >= 10 && seconds <= 86400 ? seconds : null;
}

function displayName(name) {
  return String(name || '').trim() || 'Dịch vụ chưa đặt tên';
}

function buildHistory(monitor, incidents, rangeStart, now, hasIncidentData) {
  const monitorIncidents = incidents.filter((incident) => Number(incident.monitor?.id) === Number(monitor.id));
  const createdAt = toValidDate(monitor.createDateTime, rangeStart);

  return Array.from({ length: HISTORY_DAYS }, (_, index) => {
    const dayStart = new Date(rangeStart);
    dayStart.setUTCDate(dayStart.getUTCDate() + index);
    const dayEnd = new Date(dayStart);
    dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
    dayEnd.setUTCMilliseconds(-1);
    const date = dayStart.toISOString().slice(0, 10);

    if (dayEnd < createdAt) {
      return { date, state: 'unknown', message: 'Dịch vụ chưa được theo dõi vào ngày này.' };
    }

    if (!hasIncidentData) {
      return { date, state: 'unknown', message: 'Lịch sử sự cố đang tạm thời chưa khả dụng.' };
    }

    const incidentsToday = monitorIncidents.filter((incident) => {
      const incidentStart = toValidDate(incident.startedAt, now);
      const incidentEnd = incident.resolvedAt
        ? toValidDate(incident.resolvedAt, now)
        : incident.duration != null
          ? new Date(incidentStart.valueOf() + Number(incident.duration) * 1000)
          : now;
      return isOverlapping(incidentStart, incidentEnd, dayStart, dayEnd);
    });

    const outage = incidentsToday.find((incident) => String(incident.type).toUpperCase() === 'DOWNTIME');
    if (outage) {
      return { date, state: 'down', message: 'Có ghi nhận gián đoạn trong ngày này.' };
    }

    const degraded = incidentsToday.find((incident) => String(incident.type).toUpperCase() === 'SLOW_RESPONSE');
    if (degraded) {
      return { date, state: 'degraded', message: 'Có ghi nhận phản hồi chậm trong ngày này.' };
    }

    return { date, state: 'up', message: 'Không ghi nhận thời gian gián đoạn trong ngày này.' };
  });
}

async function getIncidents(apiKey, start) {
  const result = await uptimeRobotGet(
    `/incidents?started_after=${encodeURIComponent(start.toISOString())}`,
    apiKey,
  );
  return Array.isArray(result.data) ? result.data : [];
}

async function getIncidentsSafely(apiKey, start) {
  const rangeKey = start.toISOString();
  const cacheIsFresh = cachedIncidents
    && cachedIncidentsStart === rangeKey
    && Date.now() - cachedIncidentsAt < SUPPLEMENTARY_CACHE_SECONDS * 1000;

  if (cacheIsFresh) return { incidents: cachedIncidents, available: true };

  try {
    const incidents = await getIncidents(apiKey, start);
    cachedIncidents = incidents;
    cachedIncidentsAt = Date.now();
    cachedIncidentsStart = rangeKey;
    return { incidents, available: true };
  } catch (error) {
    // Incident history is supplementary. A permission or temporary upstream
    // failure must not take the whole status page down.
    console.warn('Không thể tải lịch sử sự cố UptimeRobot:', error?.message || 'Lỗi không xác định');
    if (cachedIncidents && cachedIncidentsStart === rangeKey) {
      return { incidents: cachedIncidents, available: true };
    }
    return { incidents: [], available: false };
  }
}

function chooseMonitorsForStats(monitors) {
  const now = Date.now();
  const missingStats = monitors.filter((monitor) => !uptimeStatsCache.has(String(monitor.id)));
  const staleStats = monitors.filter((monitor) => {
    const cached = uptimeStatsCache.get(String(monitor.id));
    return cached && now - cached.updatedAt >= SUPPLEMENTARY_CACHE_SECONDS * 1000;
  });
  const candidates = missingStats.length > 0 ? [...missingStats, ...staleStats] : staleStats;

  if (candidates.length <= MAX_STATS_REQUESTS_PER_REFRESH) return candidates;

  const start = missingStats.length > 0 ? 0 : nextStatsOffset % candidates.length;
  const selected = Array.from(
    { length: MAX_STATS_REQUESTS_PER_REFRESH },
    (_, index) => candidates[(start + index) % candidates.length],
  );
  nextStatsOffset = (start + selected.length) % candidates.length;
  return selected;
}

async function refreshUptimeStats(monitors, start, now, apiKey) {
  const activeMonitorIds = new Set(monitors.map((monitor) => String(monitor.id)));
  for (const monitorId of uptimeStatsCache.keys()) {
    if (!activeMonitorIds.has(monitorId)) uptimeStatsCache.delete(monitorId);
  }

  const monitorsToRefresh = chooseMonitorsForStats(monitors);
  const results = await Promise.allSettled(monitorsToRefresh.map((monitor) => uptimeRobotGet(
    `/monitors/${encodeURIComponent(monitor.id)}/stats/uptime?from=${encodeURIComponent(start.toISOString())}&to=${encodeURIComponent(now.toISOString())}`,
    apiKey,
  )));

  results.forEach((result, index) => {
    const monitor = monitorsToRefresh[index];
    if (result.status === 'fulfilled') {
      uptimeStatsCache.set(String(monitor.id), { value: result.value, updatedAt: Date.now() });
      return;
    }
    console.warn(`Không thể tải thống kê uptime cho monitor ${monitor.id}:`, result.reason?.message || 'Lỗi không xác định');
  });
}

async function buildStatusPayload(apiKey) {
  const { start, now } = getDateRange();
  const monitorResult = await uptimeRobotGet('/monitors?limit=50', apiKey);
  const monitors = (Array.isArray(monitorResult.data) ? monitorResult.data : [])
    .slice(0, MAX_MONITORS);

  if (monitors.length === 0) {
    throw new Error('Không tìm thấy monitor nào trên UptimeRobot.');
  }

  const incidentsPromise = getIncidentsSafely(apiKey, start);
  await refreshUptimeStats(monitors, start, now, apiKey);
  const { incidents, available: hasIncidentData } = await incidentsPromise;
  const services = monitors.map((monitor) => {
    const stats = uptimeStatsCache.get(String(monitor.id))?.value || null;
    const state = getMonitorState(monitor.status);

    return {
      name: displayName(monitor.friendlyName),
      address: displayMonitorAddress(monitor),
      checkIntervalSeconds: getMonitorIntervalSeconds(monitor),
      online: state.online,
      tone: state.tone,
      statusLabel: state.label,
      uptime: stats && Number.isFinite(Number(stats.uptime)) ? Number(stats.uptime) : null,
      history: buildHistory(monitor, incidents, start, now, hasIncidentData),
    };
  });

  return {
    updatedAt: now.toISOString(),
    intervalSeconds: CACHE_SECONDS,
    services,
  };
}

async function getStatusPayload(apiKey) {
  if (cachedPayload && Date.now() - cachedAt < CACHE_SECONDS * 1000) {
    return cachedPayload;
  }

  if (!loadingPayload) {
    loadingPayload = buildStatusPayload(apiKey)
      .then((payload) => {
        cachedPayload = payload;
        cachedAt = Date.now();
        return payload;
      })
      .finally(() => {
        loadingPayload = null;
      });
  }

  return loadingPayload;
}

function getCachedPayloadIfUsable() {
  if (!cachedPayload || Date.now() - cachedAt > STALE_CACHE_SECONDS * 1000) return null;
  return cachedPayload;
}

function getRequestHeader(request, name) {
  const value = request.headers?.[name] ?? request.headers?.get?.(name);
  return Array.isArray(value) ? value[0] : String(value || '');
}

function normalizedRequestHost(request) {
  const host = getRequestHeader(request, 'host').trim().toLowerCase();
  const withoutPort = host.replace(/:\d+$/, '');
  return withoutPort.replace(/\.$/, '');
}

function clientKey(request) {
  const forwardedFor = getRequestHeader(request, 'x-forwarded-for').split(',')[0].trim();
  return forwardedFor || getRequestHeader(request, 'x-vercel-ja4-digest') || 'không-xác-định';
}

function isRateLimited(request) {
  const now = Date.now();
  for (const [key, bucket] of requestBuckets) {
    if (now - bucket.startedAt >= RATE_LIMIT_WINDOW_MS) requestBuckets.delete(key);
  }

  const key = clientKey(request);
  const bucket = requestBuckets.get(key);
  if (!bucket) {
    if (requestBuckets.size >= 1000) {
      requestBuckets.delete(requestBuckets.keys().next().value);
    }
    requestBuckets.set(key, { startedAt: now, count: 1 });
    return false;
  }

  if (bucket.count >= MAX_REQUESTS_PER_WINDOW) return true;
  bucket.count += 1;
  return false;
}

function hasQueryParameters(request) {
  return String(request.url || '').includes('?');
}

export default async function handler(request, response) {
  setHeaders(response);

  if (normalizedRequestHost(request) !== STATUS_HOST) {
    response.setHeader('Cache-Control', 'no-store');
    response.status(421).json({ error: 'Tên miền yêu cầu không hợp lệ.' });
    return;
  }

  if (request.method !== 'GET' && request.method !== 'OPTIONS') {
    response.setHeader('Cache-Control', 'no-store');
    response.status(405).json({ error: 'Phương thức không được hỗ trợ.' });
    return;
  }

  if (getRequestHeader(request, 'origin') !== STATUS_ORIGIN) {
    response.setHeader('Cache-Control', 'no-store');
    response.status(403).json({ error: 'Nguồn gửi yêu cầu không được phép.' });
    return;
  }

  if (request.method === 'OPTIONS') {
    response.setHeader('Cache-Control', 'no-store');
    response.status(204).end();
    return;
  }

  if (hasQueryParameters(request)) {
    response.setHeader('Cache-Control', 'no-store');
    response.status(400).json({ error: 'Yêu cầu không hợp lệ.' });
    return;
  }

  if (isRateLimited(request)) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Retry-After', '60');
    response.status(429).json({ error: 'Có quá nhiều yêu cầu. Vui lòng thử lại sau một phút.' });
    return;
  }

  const apiKey = process.env.UPTIMEROBOT_API_KEY;
  if (!apiKey) {
    response.setHeader('Cache-Control', 'no-store');
    response.status(500).json({ error: 'API trạng thái chưa được cấu hình.' });
    return;
  }

  try {
    const payload = await getStatusPayload(apiKey);
    setSuccessCacheHeaders(response);
    response.status(200).json(payload);
  } catch (error) {
    const fallbackPayload = getCachedPayloadIfUsable();
    if (fallbackPayload) {
      console.warn('Đang dùng dữ liệu trạng thái lưu tạm:', error?.message || 'Lỗi không xác định');
      response.setHeader('X-Status-Data-Stale', 'true');
      setSuccessCacheHeaders(response);
      response.status(200).json(fallbackPayload);
      return;
    }
    response.setHeader('Cache-Control', 'no-store');
    console.error('Không thể tải dữ liệu UptimeRobot:', error?.message || 'Lỗi không xác định');
    response.status(502).json({ error: 'Không thể lấy dữ liệu theo dõi.' });
  }
}
