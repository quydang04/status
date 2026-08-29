import assert from 'node:assert/strict';
import test from 'node:test';

const STATUS_HOST = 'status-api.quydang.name.vn';
const STATUS_ORIGIN = 'https://status.quydang.name.vn';

function createRequest(overrides = {}) {
  return {
    method: 'GET',
    url: '/api/status',
    headers: {
      host: STATUS_HOST,
      origin: STATUS_ORIGIN,
      'x-forwarded-for': '203.0.113.10',
      ...overrides.headers,
    },
    ...overrides,
  };
}

function createResponse() {
  return {
    headers: new Map(),
    statusCode: null,
    body: null,
    ended: false,
    setHeader(name, value) {
      this.headers.set(name.toLowerCase(), value);
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
  };
}

async function freshHandler(label) {
  return (await import(`./status.js?${label}-${Date.now()}-${Math.random()}`)).default;
}

function installEnvironment(monitorIds = '1') {
  const originalKey = process.env.UPTIMEROBOT_API_KEY;
  const originalIds = process.env.STATUS_MONITOR_IDS;
  process.env.UPTIMEROBOT_API_KEY = 'test-only-key';
  if (monitorIds == null) delete process.env.STATUS_MONITOR_IDS;
  else process.env.STATUS_MONITOR_IDS = monitorIds;
  return () => {
    if (originalKey == null) delete process.env.UPTIMEROBOT_API_KEY;
    else process.env.UPTIMEROBOT_API_KEY = originalKey;
    if (originalIds == null) delete process.env.STATUS_MONITOR_IDS;
    else process.env.STATUS_MONITOR_IDS = originalIds;
  };
}

function installSuccessfulUpstream() {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (String(url).includes('/monitors?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 1, friendlyName: 'Main Website', url: 'https://quydang.name.vn/private/path', status: 'UP' },
            { id: 2, friendlyName: 'Private Monitor', url: 'https://private.example/secret', status: 'UP' },
          ],
        }),
      };
    }
    if (String(url).includes('/incidents?')) {
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }
    if (String(url).includes('/monitors/1/stats/uptime')) {
      return { ok: true, status: 200, json: async () => ({ uptime: 99.95 }) };
    }
    throw new Error(`URL upstream ngoài dự kiến: ${url}`);
  };
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

test('từ chối hostname phụ trước khi gọi upstream', async () => {
  const restoreEnvironment = installEnvironment();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('Không được gọi upstream');
  };
  try {
    const handler = await freshHandler('host');
    const response = createResponse();
    await handler(createRequest({ headers: { host: 'vercel-api-nine-theta.vercel.app', origin: STATUS_ORIGIN } }), response);
    assert.equal(response.statusCode, 421);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});

test('thiếu danh sách monitor thì đóng mặc định và không gọi upstream', async () => {
  const restoreEnvironment = installEnvironment(null);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('Không được gọi upstream');
  };
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    const handler = await freshHandler('allowlist-missing');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 500);
    assert.equal(calls, 0);
  } finally {
    console.error = originalConsoleError;
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});

test('chỉ trả monitor được cho phép và không công khai ID', async () => {
  const restoreEnvironment = installEnvironment('1');
  const upstream = installSuccessfulUpstream();
  try {
    const handler = await freshHandler('allowlist-success');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.services.length, 1);
    assert.equal(response.body.services[0].name, 'Main Website');
    assert.equal(response.body.services[0].address, 'quydang.name.vn');
    assert.equal(Object.hasOwn(response.body.services[0], 'id'), false);
    assert.equal(upstream.calls(), 3);
    assert.equal(response.headers.get('vercel-cdn-cache-control'), 'max-age=60');
  } finally {
    upstream.restore();
    restoreEnvironment();
  }
});

test('giới hạn cục bộ vẫn chặn yêu cầu thứ tư trong cùng một phút', async () => {
  const restoreEnvironment = installEnvironment('1');
  const upstream = installSuccessfulUpstream();
  try {
    const handler = await freshHandler('rate-limit');
    const responses = [];
    for (let index = 0; index < 4; index += 1) {
      const response = createResponse();
      await handler(createRequest(), response);
      responses.push(response);
    }
    assert.deepEqual(responses.map((response) => response.statusCode), [200, 200, 200, 429]);
    assert.equal(upstream.calls(), 3);
  } finally {
    upstream.restore();
    restoreEnvironment();
  }
});

test('các thống kê monitor chạy song song trong ngân sách hàm', async () => {
  const restoreEnvironment = installEnvironment('1,2,3,4,5,6,7');
  const originalFetch = globalThis.fetch;
  let activeStats = 0;
  let peakStats = 0;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (String(url).includes('/monitors?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: Array.from({ length: 7 }, (_, index) => ({
            id: index + 1,
            friendlyName: `Service ${index + 1}`,
            url: `https://service-${index + 1}.example`,
            status: 'UP',
          })),
        }),
      };
    }
    if (String(url).includes('/incidents?')) {
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }
    if (String(url).includes('/stats/uptime')) {
      activeStats += 1;
      peakStats = Math.max(peakStats, activeStats);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeStats -= 1;
      return { ok: true, status: 200, json: async () => ({ uptime: 100 }) };
    }
    throw new Error(`URL upstream ngoài dự kiến: ${url}`);
  };
  try {
    const handler = await freshHandler('parallel-stats');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.services.length, 7);
    assert.equal(calls, 9);
    assert.equal(peakStats, 7);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});

test('một monitor hoặc lịch sử lỗi không làm hỏng toàn bộ trạng thái', async () => {
  const restoreEnvironment = installEnvironment('1,2');
  const originalFetch = globalThis.fetch;
  const originalConsoleWarn = console.warn;
  console.warn = () => {};
  globalThis.fetch = async (url) => {
    if (String(url).includes('/monitors?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 1, friendlyName: 'Main Website', url: 'https://quydang.name.vn', status: 'UP' },
            { id: 2, friendlyName: 'API', url: 'https://api.quydang.name.vn', status: 'DOWN' },
          ],
        }),
      };
    }
    if (String(url).includes('/incidents?')) return { ok: false, status: 403 };
    if (String(url).includes('/monitors/1/stats/uptime')) {
      return { ok: true, status: 200, json: async () => ({ uptime: 100 }) };
    }
    if (String(url).includes('/monitors/2/stats/uptime')) return { ok: false, status: 400 };
    throw new Error(`URL upstream ngoài dự kiến: ${url}`);
  };
  try {
    const handler = await freshHandler('partial-upstream-failure');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.services.length, 2);
    assert.equal(response.body.services[0].uptime, 100);
    assert.equal(response.body.services[1].uptime, null);
    assert.equal(response.body.services[1].tone, 'error');
    assert.equal(response.body.services[0].history[29].state, 'unknown');
  } finally {
    console.warn = originalConsoleWarn;
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});
