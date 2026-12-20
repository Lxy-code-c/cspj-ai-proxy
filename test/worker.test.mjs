/**
 * Worker 行为测试：node --test test/
 *
 * 不依赖 wrangler，用假的 fetch / caches.default 把 worker 当成普通模块跑，
 * 主要盯「谁能调」这条线：来源校验、路径白名单、体积上限、限流。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const UPSTREAM = 'https://upstream.example/v1';
const KEY = 'sk-test-secret';

/** 每次测试重新装一套假的全局环境 */
function setup(opts = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (opts.failUpstream) throw new Error('connect ECONNREFUSED 10.0.0.1:443');
    return new Response(JSON.stringify({ ok: 1, model: 'x' }), {
      status: opts.upstreamStatus || 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = store.get(req.url);
        return hit === undefined ? undefined : new Response(String(hit));
      },
      async put(req, res) {
        store.set(req.url, await res.text());
      },
    },
  };
  const env = {
    UPSTREAM_BASE: UPSTREAM,
    UPSTREAM_KEY: KEY,
    ...opts.env,
  };
  return { calls, env, store };
}

const post = (path, { origin, token, body = '{"model":"m","messages":[]}', headers = {} } = {}) => {
  const h = { 'Content-Type': 'application/json', ...headers };
  if (origin) h.Origin = origin;
  if (token) h.Authorization = 'Bearer ' + token;
  return new Request('https://proxy.example' + path, { method: 'POST', headers: h, body });
};

test('GET /health 返回 ok，且不泄露上游地址', async () => {
  const { env } = setup();
  const res = await worker.fetch(new Request('https://proxy.example/health'), env);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true });
  assert.ok(!JSON.stringify(body).includes('upstream.example'));
});

test('没带 Origin 也没配 PROXY_TOKEN → 403，不碰上游', async () => {
  const { env, calls } = setup();
  const res = await worker.fetch(post('/v1/chat/completions'), env);
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
});

test('来源不在白名单 → 403', async () => {
  const { env, calls } = setup();
  const res = await worker.fetch(post('/v1/chat/completions', { origin: 'https://evil.example' }), env);
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
});

test('本站来源 → 放行，回显该来源并带上游 Key', async () => {
  const { env, calls } = setup();
  const res = await worker.fetch(
    post('/v1/chat/completions', { origin: 'https://lxy-code-c.github.io' }),
    env
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://lxy-code-c.github.io');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, UPSTREAM + '/chat/completions'); // /v1 去重
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + KEY);
});

test('路径白名单：只放行 chat/completions', async () => {
  const { env, calls } = setup();
  const origin = 'https://lxy-code-c.github.io';
  for (const p of ['/v1/embeddings', '/v1/models', '/admin', '/v1/chat/completions/../x']) {
    const res = await worker.fetch(post(p, { origin }), env);
    assert.equal(res.status, 404, p);
  }
  assert.equal(calls.length, 0);
});

test('请求体超过 256KB → 413', async () => {
  const { env, calls } = setup();
  const big = 'x'.repeat(300 * 1024);
  const res = await worker.fetch(
    new Request('https://proxy.example/v1/chat/completions', {
      method: 'POST',
      headers: { Origin: 'https://lxy-code-c.github.io', 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: big }] }),
    }),
    env
  );
  assert.equal(res.status, 413);
  assert.equal(calls.length, 0);
});

test('每 IP 每分钟限流生效（RATE_LIMIT=2）', async () => {
  const { env } = setup({ env: { RATE_LIMIT: '2' } });
  const mk = () =>
    new Request('https://proxy.example/v1/chat/completions', {
      method: 'POST',
      headers: {
        Origin: 'https://lxy-code-c.github.io',
        'Content-Type': 'application/json',
        'cf-connecting-ip': '203.0.113.9',
      },
      body: '{}',
    });
  assert.equal((await worker.fetch(mk(), env)).status, 200);
  assert.equal((await worker.fetch(mk(), env)).status, 200);
  assert.equal((await worker.fetch(mk(), env)).status, 429);
});

test('不同 IP 各自计数', async () => {
  const { env } = setup({ env: { RATE_LIMIT: '1' } });
  const mk = (ip) =>
    new Request('https://proxy.example/v1/chat/completions', {
      method: 'POST',
      headers: { Origin: 'https://lxy-code-c.github.io', 'cf-connecting-ip': ip },
      body: '{}',
    });
  assert.equal((await worker.fetch(mk('198.51.100.1'), env)).status, 200);
  assert.equal((await worker.fetch(mk('198.51.100.2'), env)).status, 200);
  assert.equal((await worker.fetch(mk('198.51.100.1'), env)).status, 429);
});

test('显式 ALLOW_ORIGIN=* 时放开（用户自己选的）', async () => {
  const { env } = setup({ env: { ALLOW_ORIGIN: '*' } });
  const res = await worker.fetch(post('/v1/chat/completions', { origin: 'https://any.example' }), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://any.example');
});

test('配了 PROXY_TOKEN：带对令牌可以无 Origin 调用，带错不行', async () => {
  const { env } = setup({ env: { PROXY_TOKEN: 'tok-123' } });
  assert.equal((await worker.fetch(post('/v1/chat/completions', { token: 'wrong' }), env)).status, 403);
  const ok = await worker.fetch(post('/v1/chat/completions', { token: 'tok-123' }), env);
  assert.equal(ok.status, 200);
});

test('上游连不上 → 502，且不把内部错误细节回给调用方', async () => {
  const { env } = setup({ failUpstream: true });
  const res = await worker.fetch(
    post('/v1/chat/completions', { origin: 'https://lxy-code-c.github.io' }),
    env
  );
  const body = await res.text();
  assert.equal(res.status, 502);
  assert.ok(!body.includes('ECONNREFUSED'), body);
  assert.ok(!body.includes('10.0.0.1'), body);
});

test('上游状态码与 content-type 原样透传（流式仍可用）', async () => {
  const { env } = setup({ upstreamStatus: 429 });
  const res = await worker.fetch(
    post('/v1/chat/completions', { origin: 'https://lxy-code-c.github.io' }),
    env
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Content-Type'), 'application/json');
});

test('缺 UPSTREAM_KEY 时直接 500，不把空 Key 发给上游', async () => {
  const { env, calls } = setup({ env: { UPSTREAM_KEY: '' } });
  const res = await worker.fetch(
    post('/v1/chat/completions', { origin: 'https://lxy-code-c.github.io' }),
    env
  );
  assert.equal(res.status, 500);
  assert.equal(calls.length, 0);
});

test('GET /v1/chat/completions 之类非 POST 请求 → 405', async () => {
  const { env } = setup();
  const res = await worker.fetch(
    new Request('https://proxy.example/v1/chat/completions', {
      method: 'GET',
      headers: { Origin: 'https://lxy-code-c.github.io' },
    }),
    env
  );
  assert.equal(res.status, 405);
});

test('OPTIONS 预检对允许来源返回 204 且带 CORS', async () => {
  const { env } = setup();
  const res = await worker.fetch(
    new Request('https://proxy.example/v1/chat/completions', {
      method: 'OPTIONS',
      headers: { Origin: 'https://lxy-code-c.github.io' },
    }),
    env
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://lxy-code-c.github.io');
});
