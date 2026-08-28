const UPTIMEROBOT_API = 'https://api.uptimerobot.com/v3';
const HISTORY_DAYS = 30;
const MAX_MONITORS = 7;
const CACHE_SECONDS = 300;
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

function setHeaders(response) {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
}

function setSuccessCacheHeaders(response) {
  response.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=60');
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

function selectedMonitorNames() {
  return (process.env.STATUS_MONITORS || '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

async function buildStatusPayload(apiKey) {
  const { start, now } = getDateRange();
  const monitorResult = await uptimeRobotGet('/monitors?limit=50', apiKey);
  const incidents = await getIncidents(apiKey, start);
  const configuredNames = selectedMonitorNames();
  const monitors = (Array.isArray(monitorResult.data) ? monitorResult.data : [])
    .filter((monitor) => configuredNames.length === 0 || configuredNames.includes(String(monitor.friendlyName).toLowerCase()))
    .slice(0, MAX_MONITORS);
  const services = [];

  for (const monitor of monitors) {
    const stats = await uptimeRobotGet(
      `/monitors/${encodeURIComponent(monitor.id)}/stats/uptime?from=${encodeURIComponent(start.toISOString())}&to=${encodeURIComponent(now.toISOString())}`,
      apiKey,
    );
    const state = getMonitorState(monitor.status);
    services.push({
      id: monitor.id,
      name: displayName(monitor.friendlyName),
      address: displayAddress(monitor.url),
      online: state.online,
      tone: state.tone,
      statusLabel: state.label,
      uptime: Number(stats.uptime ?? 0),
      history: buildHistory(monitor, incidents, start, now),
    });
  }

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

export default async function handler(request, response) {
  setHeaders(response);

  if (request.method === 'OPTIONS') {
    response.status(204).end();
    return;
  }

  if (request.method !== 'GET') {
    response.setHeader('Cache-Control', 'no-store');
    response.status(405).json({ error: 'Phương thức không được hỗ trợ.' });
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
    response.setHeader('Cache-Control', 'no-store');
    console.error('Không thể tải dữ liệu UptimeRobot:', error);
    response.status(502).json({ error: 'Không thể lấy dữ liệu theo dõi.' });
  }
}