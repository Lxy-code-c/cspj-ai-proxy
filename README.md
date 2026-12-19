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
   | `ALLOW_ORIGIN` | 可选，建议填 `https://lxy-code-c.github.io` |

   保存后 **Deploy / Save** 一次让变量生效。

3. 打开 `https://你的worker名.你的账号.workers.dev/health`，看到 `{"ok":true,...}` 就说明已上线。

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

## 注意

- 这个地址公开后任何人都能调，建议在 Cloudflare 后台加 Rate limiting（例如每 IP 每分钟 6 次）。
- `ALLOW_ORIGIN` 填上你的站点域名，可以挡住其他网站盗用。
