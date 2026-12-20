/**
 * cspj-ai-proxy — 给静态页面用的 OpenAI 兼容中转（Cloudflare Worker）
 *
 * 浏览器 → 这个 Worker → 你的中转站/官方接口。Key 只存在 Worker 上，页面里不填。
 *
 * 环境变量（Settings → Variables and Secrets，全部选 Secret）：
 *   UPSTREAM_BASE  必填，你的接口根地址，如 https://xxx/v1
 *   UPSTREAM_KEY   必填，你的 API Key
 *   ALLOW_ORIGIN   允许调用的来源，多个用逗号分隔；默认只允许 https://lxy-code-c.github.io
 *                  想彻底放开就显式写 *（不建议，等于把 Key 白送）
 *   PROXY_TOKEN    可选。设置后，非浏览器请求（没有 Origin 头的 curl 等）
 *                  必须带 Authorization: Bearer <PROXY_TOKEN> 才放行
 *   RATE_LIMIT     可选，每 IP 每分钟最多几次，默认 20
 *
 * 为什么这么写：Worker 一旦部署就是公网地址。原来默认 ALLOW_ORIGIN='*' 且完全
 * 不校验来源，等于任何拿到地址的人都能用你自己的 Key 刷额度（CORS 只是浏览器
 * 侧的限制，curl 根本不看）。这里把「谁能调」升级成真正的服务端校验，并补了
 * 路径白名单、请求体上限、每 IP 限流。
 *
 * 健康检查：GET /health → {"ok":true}
 */
const DEFAULT_ORIGIN = 'https://lxy-code-c.github.io';
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_RATE_LIMIT = 20;
// 只放行聊天补全，别的一律 404：这个 Worker 没有理由做通用代理
const ALLOWED_PATH = /^\/(?:v1\/)?chat\/completions$/;

function jsonResponse(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/** ALLOW_ORIGIN 支持逗号分隔；未配置时只认本站 */
function originList(env) {
  const raw = (env.ALLOW_ORIGIN || DEFAULT_ORIGIN).trim();
  if (raw === '*') return '*';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 校验调用方来源。返回 { ok, cors }。
 * - 浏览器请求一定带 Origin：必须在白名单里
 * - 没有 Origin（curl / 服务端）：只有配了 PROXY_TOKEN 且带对才行
 * - ALLOW_ORIGIN=* 表示用户明确选择全放开
 */
function checkOrigin(req, env) {
  const allow = originList(env);
  const origin = req.headers.get('Origin');

  if (allow === '*') {
    return { ok: true, cors: { 'Access-Control-Allow-Origin': origin || '*' } };
  }
  if (origin) {
    if (!allow.includes(origin)) return { ok: false, reason: 'origin not allowed' };
    return { ok: true, cors: { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } };
  }
  const token = env.PROXY_TOKEN;
  const auth = req.headers.get('Authorization') || '';
  if (token && auth === 'Bearer ' + token) {
    return { ok: true, cors: {} };
  }
  return { ok: false, reason: 'missing Origin（脚本调用请配 PROXY_TOKEN）' };
}

/** 每 IP 每分钟限流：Cache API 只在单个机房生效，是最省事的一层缓解，不是硬保证 */
async function tooManyRequests(req, env) {
  const limit = Number(env.RATE_LIMIT || DEFAULT_RATE_LIMIT);
  if (!Number.isFinite(limit) || limit <= 0) return false;
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const key = new Request('https://ratelimit.local/' + encodeURIComponent(ip), { method: 'GET' });
  try {
    const cache = caches.default;
    const hit = await cache.match(key);
    const n = hit ? Number(await hit.text()) || 0 : 0;
    if (n >= limit) return true;
    await cache.put(key, new Response(String(n + 1), { headers: { 'Cache-Control': 'max-age=60' } }));
    return false;
  } catch {
    // 限流自己出错不该把正常请求挡住
    return false;
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    // 健康检查：不再回显上游地址，避免把内网/隧道地址泄给陌生人
    if (req.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true }, 200, {});
    }

    const guard = checkOrigin(req, env);
    if (!guard.ok) return jsonResponse({ error: { message: 'forbidden: ' + guard.reason } }, 403, {});

    const cors = {
      ...guard.cors,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    };

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return jsonResponse({ error: { message: 'only POST' } }, 405, cors);

    if (!ALLOWED_PATH.test(url.pathname)) {
      return jsonResponse({ error: { message: 'not found: 只代理 /chat/completions' } }, 404, cors);
    }

    const upstream = (env.UPSTREAM_BASE || '').replace(/\/+$/, '');
    if (!upstream) return jsonResponse({ error: { message: 'UPSTREAM_BASE 没配置' } }, 500, cors);
    if (!env.UPSTREAM_KEY) return jsonResponse({ error: { message: 'UPSTREAM_KEY 没配置' } }, 500, cors);

    if (await tooManyRequests(req, env)) {
      return jsonResponse({ error: { message: '请求太频繁，稍后再试' } }, 429, cors);
    }

    // 页面可能带 /v1 前缀，上游地址本身也带 /v1 时去掉重复
    let path = url.pathname;
    if (upstream.endsWith('/v1') && path.startsWith('/v1/')) path = path.slice(3);

    const declared = Number(req.headers.get('Content-Length') || 0);
    if (declared > MAX_BODY_BYTES) {
      return jsonResponse({ error: { message: '请求体太大（上限 256KB）' } }, 413, cors);
    }
    const body = await req.text();
    if (body.length > MAX_BODY_BYTES) {
      return jsonResponse({ error: { message: '请求体太大（上限 256KB）' } }, 413, cors);
    }

    let r;
    try {
      r = await fetch(upstream + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + env.UPSTREAM_KEY,
          Accept: req.headers.get('Accept') || 'application/json',
        },
        body,
      });
    } catch (e) {
      console.error('upstream fetch failed', e && e.message);
      return jsonResponse({ error: { message: '上游请求失败' } }, 502, cors);
    }

    return new Response(r.body, {
      status: r.status,
      headers: {
        ...cors,
        'Content-Type': r.headers.get('Content-Type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  },
};
