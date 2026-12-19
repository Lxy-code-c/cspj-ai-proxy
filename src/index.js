/**
 * cspj-ai-proxy — 给静态页面用的 OpenAI 兼容中转（Cloudflare Worker）
 * 页面 → 这个 Worker → 你的中转站/官方接口
 * 好处：Key 存在 Worker 上，浏览器不用填，也不受跨域限制。
 * 健康检查：GET /health 返回 ok
 */
export default {
  async fetch(req, env) {
    const allow = env.ALLOW_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': allow,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    };

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, upstream: (env.UPSTREAM_BASE || '').replace(/\/+$/, '') }), {
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }
    if (req.method !== 'POST') {
      return new Response(JSON.stringify({ error: { message: 'only POST' } }), {
        status: 405, headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    const upstream = (env.UPSTREAM_BASE || '').replace(/\/+$/, '');
    if (!upstream) {
      return new Response(JSON.stringify({ error: { message: 'UPSTREAM_BASE 没配置' } }), {
        status: 500, headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    // 页面可能带 /v1 前缀，上游地址本身也带 /v1 时去掉重复
    let path = url.pathname;
    if (upstream.endsWith('/v1') && path.startsWith('/v1/')) path = path.slice(3);

    const body = await req.text();
    let r;
    try {
      r = await fetch(upstream + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + (env.UPSTREAM_KEY || ''),
        },
        body,
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: { message: 'upstream failed: ' + e.message } }), {
        status: 502, headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    return new Response(r.body, {
      status: r.status,
      headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' },
    });
  },
};
