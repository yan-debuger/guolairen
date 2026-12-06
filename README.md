# 过来人 · 纠结的时候，问问走过这条路的人

**输入一个你正在纠结的选择（比如「毕业去大厂还是考公？」），过来人会在知乎上找到真正做过每个选择的人，告诉你他们后来怎么样了——每条结论都能点回知乎原回答。**

知乎黑客松 S3 · 湾区共创季参赛作品（赛道：AI × 知识与探索）。

![结果页](docs/截图/desktop-result.png)

| 分享卡片 | 手机端 |
|---|---|
| <img src="docs/截图/desktop-card.png" width="320"> | <img src="docs/截图/mobile-result.png" width="320"> |

## 它做了什么

1. **拆开你的纠结**：把一道选择题拆成 2–3 个互斥选项（如「去大厂」「考公」），不会做选择的问题（如「要不要辞职读研」）拆成「做 / 不做」。
2. **只找亲历者**：为每个选项用知乎搜索找「XX 后悔吗」这类亲历回答，去重后按赞同数取前 8 条，带上热评。
3. **有据可查地归纳**：大模型只能依据带编号的材料作答，每条结论都要写来源编号；服务端会校验编号，**没有合法来源的结论直接丢弃**。
4. **后悔曲线**：从每条回答里读出「做了这个选择几年」和「现在满意还是后悔」（−2 到 +2），按 0–1 / 1–3 / 3–5 / 5–10 / 10 年以上分段画出曲线，点一下就能看到是哪几条回答。
5. **分享**：一键生成分享卡片（Canvas 绘制），或复制结果链接——结果压缩进 URL 的 `#r=`，不需要数据库。

## 快速运行

需要 Node.js 18 及以上，**没有任何 npm 依赖**。

```bash
# 演示模式（不需要任何密钥，显示明确标注的示例数据）
MOCK=1 node server.js

# 真实模式
ZHIHU_ACCESS_SECRET=你的知乎开放平台AccessSecret GEMINI_API_KEY=可选 node server.js
```

然后打开 http://localhost:3000 。

| 环境变量 | 说明 |
|---|---|
| `ZHIHU_ACCESS_SECRET` | 知乎开放平台 Access Secret（[developer.zhihu.com](https://developer.zhihu.com/)）。也可以放进项目根目录的 `zhihu-secret.local`（已被 .gitignore 忽略）；macOS 上还会读钥匙串里的 `zhihu-access-secret`。都没有时自动进入演示模式。 |
| `GEMINI_API_KEY` | 可选。有它时用 Gemini 做归纳（额度更宽裕），否则用知乎直答。 |
| `GEMINI_MODEL` / `GEMINI_FALLBACKS` | 归纳模型和备用模型，默认 `gemini-flash-latest`，繁忙或超时依次换 `gemini-flash-lite-latest`、`gemini-3.5-flash`。 |
| `PORT` | 端口，默认 3000。 |
| `RATE_LIMIT_PER_HOUR` | 每个 IP 每小时可分析次数，默认 20。 |
| `SEARCH_GAP_MS` | 两次知乎搜索的最小间隔，默认 1500 毫秒。 |
| `MOCK=1` | 强制演示模式。 |

预生成首页示例（结果写入 `data/examples/`，首页点开秒看、不耗额度）：

```bash
node tools/gen-examples.js http://localhost:3000          # 全部
ONLY=2,3 node tools/gen-examples.js http://localhost:3000 # 只生成第 2、3 个
```

## 技术要点

- **零依赖 Node 服务**（`server.js`）+ **单页前端**（`public/index.html`），部署时拷过去就能跑。
- **流式进度**：`/api/analyze` 用 NDJSON 逐步返回「拆选项 → 找到了哪些过来人 → 正在归纳」，每 10 秒发一次心跳，防止代理断开长连接。
- **强制溯源**：材料编号化 → 模型只能引用编号 → 服务端过滤无效编号；原话（quote）要求是材料原文摘录。
- **为低额度账号设计**：
  - 选项用规则拆分，不额外消耗直答；每个选项只搜 1 次。
  - 分析前先查 `/api/v1/quota`（不耗额度），不够就提前告诉用户。
  - 开放平台对并发调用会返回 30001，所以搜索**串行、留间隔**；遇到 30001 先查额度，还有余量才重试一次。
  - 搜索结果单独缓存 24 小时：即使归纳失败，重试也不会再耗搜索额度。
  - 同一问题结果缓存 6 小时，按 IP 限流。
- **诚实的错误提示**：鉴权失败、额度用完、频率限制、搜不到足够亲历回答时，都给出具体原因，不编造结果。
- **可选知乎 OAuth 登录**：配置 `ZHIHU_OAUTH_APP_ID` / `ZHIHU_OAUTH_APP_KEY` / `ZHIHU_OAUTH_REDIRECT_URI`（或 `oauth.local.json`）后启用，登录用户限流更宽。

## 文件结构

```
server.js              后端：静态页面、/api/analyze（流式）、/api/home、/api/quota、/api/health、可选 OAuth
public/index.html      前端：提问、进度、结果、后悔曲线、溯源浮层、分享卡片、结果链接
data/mock.json         演示模式数据（明确标注“演示”）
data/examples/         预生成的真实示例
tools/gen-examples.js  预生成示例脚本
tools/pack-source.sh   打干净的源码包
docs/                  产品说明计划书、截图
```

## 致谢

- [知乎开放平台](https://developer.zhihu.com/)：知乎搜索、知乎直答、热榜与额度查询接口。所有过来人经验都来自知乎社区的公开回答，结果页的每条结论都链接回原回答，版权归原作者所有。
- Google Gemini API：用于归纳。
- 知乎黑客松 S3 · 湾区共创季。

过来人的经验是参考，不是答案——最后的选择，属于你。

## License

[MIT](LICENSE)

---

## English

**Guolairen ("people who've been there")** — type in a dilemma you're stuck on (e.g. *"Big tech job or civil service after graduation?"*). The app splits it into options, searches Zhihu (China's largest Q&A community) for first-hand answers from people who actually made each choice, and summarizes what they found worth it, what they regret, and which factors really decided the outcome. Every claim cites a numbered source and links back to the original Zhihu answer; uncited claims are dropped server-side. A "regret curve" plots how satisfied people feel N years after the choice.

Zero-dependency Node.js (≥18) server plus a single-page frontend. Run `MOCK=1 node server.js` for demo data, or set `ZHIHU_ACCESS_SECRET` (and optionally `GEMINI_API_KEY`) for real results. Built for the Zhihu Hackathon S3. MIT licensed.
