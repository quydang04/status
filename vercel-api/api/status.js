const UPTIMEROBOT_API = 'https://api.uptimerobot.com/v3';
const HISTORY_DAYS = 30;
const MAX_MONITORS = 7;
const CACHE_SECONDS = 300;
const STATUS_ORIGIN = 'https://status.quydang.name.vn';
const STATUS_HOST = 'status-api.quydang.name.vn';
const UPSTREAM_TIMEOUT_MS = 4000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 3;
const MONITOR_NAME_TRANSLATIONS = new Map([
  ['Main Website', 'Trang web chính'],
  ['Raspberry Pi 4 (Home Server)', 'Raspberry Pi 4 (máy chủ tại nhà)'],
  ['Oracle Cloud Server', 'Máy chủ Oracle Cloud'],
  ['CDN & Assets', 'CDN và tài nguyên'],
  ['Cloudfly Server', 'Máy chủ Cloudfly'],
]);

let cachedPayload = null;
let cachedAt = 0;
let loadingPayload = null;
const requestBuckets = new Map();

function setHeaders(response) {
  response.setHeader('Access-Control-Allow-Origin', STATUS_ORIGIN);
  response.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Accept');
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
  response.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=60');
  response.setHeader('Vercel-CDN-Cache-Control', 'max-age=300, stale-while-revalidate=60');
}

function apiUrl(path) {
  return path.startsWith('http') ? path : `${UPTIMEROBOT_API}${path}`;
}

async function uptimeRobotGet(path, apiKey) {
  const upstream = await fetch(apiUrl(path), {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (!upstream.ok) {
    throw new Error(`UptimeRobot trả về mã HTTP ${upstream.status}`);
  }

  return upstream.json();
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
      return { online: null, tone: 'paused', label: 'Tạm dừng' };
    case 'STARTED':
      return { online: null, tone: 'paused', label: 'Đang kiểm tra' };
    case 'LOOKS_DOWN':
      return { online: false, tone: 'error', label: 'Có thể lỗi' };
    case 'DOWN':
    default:
      return { online: false, tone: 'error', label: 'Sự cố' };
  }
}

function displayAddress(url) {
  try {
    return new URL(url).host;
  } catch {
    return url || 'Không có địa chỉ';
  }
}

function displayName(name) {
  return MONITOR_NAME_TRANSLATIONS.get(String(name)) || name || 'Dịch vụ chưa đặt tên';
}

function buildHistory(monitor, incidents, rangeStart, now) {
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

function selectedMonitorIds() {
  const monitorIds = (process.env.STATUS_MONITOR_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  if (monitorIds.length === 0 || monitorIds.length > MAX_MONITORS || monitorIds.some((id) => !/^\d+$/.test(id))) {
    throw new Error('STATUS_MONITOR_IDS chưa được cấu hình hợp lệ.');
  }

  return new Set(monitorIds);
}

async function buildStatusPayload(apiKey, allowedMonitorIds) {
  const { start, now } = getDateRange();
  const monitorResult = await uptimeRobotGet('/monitors?limit=50', apiKey);
  const monitors = (Array.isArray(monitorResult.data) ? monitorResult.data : [])
    .filter((monitor) => allowedMonitorIds.has(String(monitor.id)))
    .slice(0, MAX_MONITORS);

  if (monitors.length !== allowedMonitorIds.size) {
    throw new Error('Không tìm thấy đầy đủ monitor đã được cho phép.');
  }

  const incidentsPromise = getIncidents(apiKey, start);
  const statsResults = await Promise.all(monitors.map((monitor) => uptimeRobotGet(
      `/monitors/${encodeURIComponent(monitor.id)}/stats/uptime?from=${encodeURIComponent(start.toISOString())}&to=${encodeURIComponent(now.toISOString())}`,
      apiKey,
  )));
  const incidents = await incidentsPromise;
  const services = monitors.map((monitor, index) => {
    const stats = statsResults[index];
    const state = getMonitorState(monitor.status);
    return {
      name: displayName(monitor.friendlyName),
      address: displayAddress(monitor.url),
      online: state.online,
      tone: state.tone,
      statusLabel: state.label,
      uptime: Number(stats.uptime ?? 0),
      history: buildHistory(monitor, incidents, start, now),
    };
  });

  return {
    updatedAt: now.toISOString(),
    intervalSeconds: CACHE_SECONDS,
    services,
  };
}

async function getStatusPayload(apiKey, allowedMonitorIds) {
  if (cachedPayload && Date.now() - cachedAt < CACHE_SECONDS * 1000) {
    return cachedPayload;
  }

  if (!loadingPayload) {
    loadingPayload = buildStatusPayload(apiKey, allowedMonitorIds)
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

  let allowedMonitorIds;
  try {
    allowedMonitorIds = selectedMonitorIds();
  } catch (error) {
    response.setHeader('Cache-Control', 'no-store');
    console.error('Cấu hình monitor không hợp lệ:', error?.message || 'Lỗi không xác định');
    response.status(500).json({ error: 'API trạng thái chưa được cấu hình.' });
    return;
  }

  try {
    const payload = await getStatusPayload(apiKey, allowedMonitorIds);
    setSuccessCacheHeaders(response);
    response.status(200).json(payload);
  } catch (error) {
    response.setHeader('Cache-Control', 'no-store');
    console.error('Không thể tải dữ liệu UptimeRobot:', error?.message || 'Lỗi không xác định');
    response.status(502).json({ error: 'Không thể lấy dữ liệu theo dõi.' });
  }
}
