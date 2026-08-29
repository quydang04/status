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

function installEnvironment() {
  const originalKey = process.env.UPTIMEROBOT_API_KEY;
  process.env.UPTIMEROBOT_API_KEY = 'test-only-key';
  return () => {
    if (originalKey == null) delete process.env.UPTIMEROBOT_API_KEY;
    else process.env.UPTIMEROBOT_API_KEY = originalKey;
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
            { id: 1, friendlyName: 'Main Website', url: 'https://viewer:private@quydang.name.vn:8443/private/path?token=secret#fragment', interval: 300, status: 'UP' },
            { id: 2, friendlyName: 'Private Monitor', url: 'https://private.example/secret', monitorInterval: '30s', status: 'UP' },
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
    if (String(url).includes('/monitors/2/stats/uptime')) {
      return { ok: true, status: 200, json: async () => ({ uptime: 100 }) };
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

test('không cần danh sách ID và tự đồng bộ tất cả monitor', async () => {
  const restoreEnvironment = installEnvironment();
  const upstream = installSuccessfulUpstream();
  try {
    const handler = await freshHandler('automatic-monitors');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.services.length, 2);
    assert.deepEqual(response.body.services.map((service) => service.name), ['Main Website', 'Private Monitor']);
    assert.equal(upstream.calls(), 4);
  } finally {
    upstream.restore();
    restoreEnvironment();
  }
});

test('tự đồng bộ monitor nhưng không công khai ID', async () => {
  const restoreEnvironment = installEnvironment();
  const upstream = installSuccessfulUpstream();
  try {
    const handler = await freshHandler('automatic-monitors-safe-output');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.services.length, 2);
    assert.equal(response.body.services[0].name, 'Main Website');
    assert.equal(response.body.services[0].address, 'quydang.name.vn');
    assert.equal(response.body.services[0].checkIntervalSeconds, 300);
    assert.equal(response.body.services[1].checkIntervalSeconds, 30);
    assert.equal(Object.hasOwn(response.body.services[0], 'id'), false);
    assert.equal(Object.hasOwn(response.body.services[1], 'id'), false);
    assert.equal(upstream.calls(), 4);
    assert.equal(response.headers.get('vercel-cdn-cache-control'), 'max-age=60');
  } finally {
    upstream.restore();
    restoreEnvironment();
  }
});

test('hỗ trợ mọi loại monitor mà không để lộ path, query hay port', async () => {
  const restoreEnvironment = installEnvironment();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/monitors?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 1, friendlyName: 'HTTP', type: 'HTTP', url: 'https://web.example/private?token=secret', status: 'UP' },
            { id: 2, friendlyName: 'Keyword', type: 'KEYWORD', url: 'https://keyword.example/hidden', status: 'UP' },
            { id: 3, friendlyName: 'Ping', type: 'PING', url: '198.51.100.24', status: 'UP' },
            { id: 4, friendlyName: 'Port', type: 'PORT', url: 'mail.example:587', status: 'UP' },
            { id: 5, friendlyName: 'Heartbeat', type: 'HEARTBEAT', url: 'https://heartbeat.example/unique-secret', status: 'UP' },
            { id: 6, friendlyName: 'DNS', type: 'DNS', hostname: 'dns.example:53', status: 'UP' },
            { id: 7, friendlyName: 'UDP', type: 'UDP', host: 'udp.example:9000', status: 'UP' },
            { id: 8, friendlyName: 'API', type: 'API', target: 'https://api.example/v1/private', status: 'UP' },
            { id: 9, friendlyName: 'HTTP IP', type: 'HTTP', url: 'https://203.0.113.44/private', status: 'UP' },
          ],
        }),
      };
    }
    if (String(url).includes('/incidents?')) {
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    }
    if (String(url).includes('/stats/uptime')) {
      return { ok: true, status: 200, json: async () => ({ uptime: 100 }) };
    }
    throw new Error(`URL upstream ngoài dự kiến: ${url}`);
  };
  try {
    const handler = await freshHandler('monitor-types-safe-addresses');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.services.map((service) => service.address), [
      'web.example',
      'keyword.example',
      null,
      'mail.example',
      'heartbeat.example',
      'dns.example',
      'udp.example',
      'api.example',
      null,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});

test('giới hạn cục bộ vẫn chặn burst vượt ngưỡng và trả CORS hợp lệ', async () => {
  const restoreEnvironment = installEnvironment();
  const upstream = installSuccessfulUpstream();
  try {
    const handler = await freshHandler('rate-limit');
    const responses = [];
    for (let index = 0; index < 13; index += 1) {
      const response = createResponse();
      await handler(createRequest(), response);
      responses.push(response);
    }
    assert.deepEqual(responses.map((response) => response.statusCode), [
      ...Array(12).fill(200),
      429,
    ]);
    assert.equal(upstream.calls(), 4);
    assert.equal(responses.at(-1).headers.get('access-control-allow-origin'), 'https://status.quydang.name.vn');
  } finally {
    upstream.restore();
    restoreEnvironment();
  }
});

test('các thống kê monitor được giới hạn để không vượt quota UptimeRobot', async () => {
  const restoreEnvironment = installEnvironment();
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
    assert.equal(calls, 6);
    assert.equal(peakStats, 4);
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

test('pause và start trên UptimeRobot được phản ánh thành trạng thái trang', async () => {
  const restoreEnvironment = installEnvironment();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/monitors?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 1, friendlyName: 'Paused service', url: 'https://paused.example', status: 'PAUSED' },
            { id: 2, friendlyName: 'Starting service', url: 'https://starting.example', status: 'STARTED' },
          ],
        }),
      };
    }
    if (String(url).includes('/incidents?')) return { ok: true, status: 200, json: async () => ({ data: [] }) };
    if (String(url).includes('/stats/uptime')) return { ok: true, status: 200, json: async () => ({ uptime: 100 }) };
    throw new Error(`URL upstream ngoài dự kiến: ${url}`);
  };
  try {
    const handler = await freshHandler('pause-start-state');
    const response = createResponse();
    await handler(createRequest(), response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.services.map((service) => service.statusLabel), ['Tạm dừng', 'Đang kiểm tra']);
    assert.deepEqual(response.body.services.map((service) => service.tone), ['paused', 'paused']);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});
