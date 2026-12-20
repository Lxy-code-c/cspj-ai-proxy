# cspj-ai-proxy

给 `https://lxy-code-c.github.io/bank/ai.html` 用的中转：把「不支持浏览器直连」的 OpenAI 兼容接口
（比如各类 token 工厂 / 中转站）转成支持跨域的地址，Key 存在 Worker 上，页面里不用填 Key。

## 一键部署（推荐）

1. 点这个按钮：

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Lxy-code-c/cspj-ai-proxy)

   登录 Cloudflare（免费账号即可）→ 一路 Next → Deploy。

2. 部署完成后进入这个 Worker → **Settings → Variables and Secrets**，加两个 **Secret**：

   | 名称 | 值 |
   |---|---|
   | `UPSTREAM_BASE` | 你的接口根地址，例如 `https://你的中转站域名/v1` |
   | `UPSTREAM_KEY` | 你的 API Key |
   | `ALLOW_ORIGIN` | 可选，允许调用的来源，多个用逗号分隔。**不填时只允许 `https://lxy-code-c.github.io`** |
   | `PROXY_TOKEN` | 可选，给脚本调用用；填了以后没有 Origin 的请求必须带 `Authorization: Bearer <PROXY_TOKEN>` |
   | `RATE_LIMIT` | 可选，每 IP 每分钟最多几次，默认 20 |

   保存后 **Deploy / Save** 一次让变量生效。

3. 打开 `https://你的worker名.你的账号.workers.dev/health`，看到 `{"ok":true}` 就说明已上线。

4. 回到出题页 <https://lxy-code-c.github.io/bank/ai.html>：
   - 点「自定义」
   - 接口地址填 `https://你的worker名.你的账号.workers.dev/v1`
   - 模型填你的模型名（如 `deepseek-v4-flash`）
   - **API Key 留空**
   - 点「测试连接」

## 手动部署（有 wrangler 的话）

```bash
npm i -g wrangler
wrangler login
wrangler deploy
wrangler secret put UPSTREAM_BASE
wrangler secret put UPSTREAM_KEY
```

## 这个 Worker 会拦什么

部署到公网之后，Worker 的地址本身没有保密性可言，所以默认按「陌生人会拿到这个地址」来设计：

- **来源校验是真的在服务端做**：请求带 `Origin` 时必须是 `ALLOW_ORIGIN` 里的来源，否则 403；
  没有 `Origin` 的脚本请求（curl 之类）只有在配了 `PROXY_TOKEN` 且令牌正确时才放行。
  默认只允许 `https://lxy-code-c.github.io`，想彻底放开得显式写 `ALLOW_ORIGIN=*`。
- **路径白名单**：只代理 `/chat/completions`（带不带 `/v1` 前缀都行），其它路径一律 404，
  免得这个地址被当成免费通用代理。
- **请求体上限 256KB**，超过直接 413。
- **每 IP 每分钟 20 次**（`RATE_LIMIT` 可调）。这层用 Cache API 实现，只在单个机房内生效，
  是最省事的缓解而不是硬保证；真要抗刷额度请在 Cloudflare 控制台再加一条 Rate limiting 规则。
- `/health` 只回 `{"ok":true}`，不再回显上游地址。
- 上游连不上时只回「上游请求失败」，不把内部地址和错误细节透出去。

## 测试

```bash
npm test     # node --test，15 个用例：来源校验 / 路径白名单 / 体积上限 / 限流 / 错误不泄露
```

## 注意

- `UPSTREAM_KEY` 只放在 Cloudflare 的 Secret 里，不要写进代码、也不要写进页面。
- 换 Key 或换上游：改 Cloudflare 里的变量再 Deploy 一次即可，不用改代码。
