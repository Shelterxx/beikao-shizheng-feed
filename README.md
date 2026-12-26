# 备考基座 · 公开时政自动订阅源

这是一个**纯公开、零真题版权内容**的时政自动更新仓库。GitHub Actions 每天北京时间 **07:30** 自动抓取多类官方权威源，生成静态订阅文件 `public/shizheng-feed.json` 并发布到 GitHub Pages，供「备考基座」App 静默拉取。

> [!IMPORTANT]
> **版权声明**：本仓库仅收录公开官媒要闻摘要、官方原文直链及 AI 基于真实原文命制的自测题（不含任何 `zhenti` 真题题库或名师方法论）。

---

## 一、订阅直链（默认主链 + 国内加速备链）

- **主链（GitHub Pages）**：
  `https://shelterxx.github.io/beikao-shizheng-feed/shizheng-feed.json`
- **备链（jsDelivr CDN）**：
  `https://cdn.jsdelivr.net/gh/Shelterxx/beikao-shizheng-feed@main/public/shizheng-feed.json`

「备考基座」App `v1.2+` 已内置以上地址并默认开启「启动时每日自动静默更新」，主链不通时自动切换备链。

---

## 二、仓库密钥（Secrets / Variables）怎么配？有什么作用？

进入本仓库 → **`Settings` → `Secrets and variables` → `Actions`**：

| 名称 | 类型 | 必填？ | 作用 |
|---|---|---|---|
| `LLM_API_KEY` | **Secret** | 可选 | 你的大模型 API Key（如 DeepSeek、通义千问、智谱等 OpenAI 兼容接口）。存放在 Secrets 中会被加密隐藏，**外部绝对看不到**。 |
| `LLM_BASE_URL` | Secret 或 Variable | 可选 | 接口地址，不填默认 `https://api.deepseek.com/v1` |
| `LLM_MODEL` | Secret 或 Variable | 可选 | 模型名称，不填默认 `deepseek-chat` |
| `FOCUS_PROVINCE` | Variable | 可选 | 重点关注的省情名称（如 `福建`、`广东`、`江苏`），不填读 `sources.json` |

### 配与不配的区别
- **不配 `LLM_API_KEY`（零成本模式）**：脚本依然每天正常运行！会直接抓取 6 个权威源的最新标题、日期、来源、原文首段摘要与官方直链写入 `shizheng-feed.json`（不生成单选题）。
- **配置 `LLM_API_KEY`（AI 精炼模式，推荐）**：脚本把抓取到的**真实官媒原文**喂给模型，自动提炼 3–8 条可考要点/硬数字，并命制 1–2 道单选题。脚本内置**防幻觉校验**：模型输出的每一条 `url` 必须精确匹配本次真实抓取到的官方链接，否则直接丢弃。每天跑 1 次，DeepSeek API 每月成本通常不到 1 元。

---

## 三、别人想自己做本省时政，怎么改？

1. **Fork 本仓库**到你自己的 GitHub 账号下。
2. **开启 GitHub Pages**：
   - 进入你的仓库 → `Settings` → `Pages` → `Build and deployment` → **Source** 选择 **`GitHub Actions`**。
3. **修改 [sources.json](sources.json)** 换成你备考的省份或专业源：
   - 修改 `meta.focusProvince`（例如 `"广东"` / `"江苏"` / `"山东"`）。
   - 把 `fujian-yw` 那一项替换成你目标省份的政府要闻列表页，支持 4 种解析类型：
     - `gov_json`：中国政府网要闻 JSON 样式
     - `gov_policy_json`：中国政府网政策 JSON 样式
     - `html_links`：普通 HTML 列表页（填 `url` + `pattern` 匹配文章链接正则）
     - `rss_xml`：标准 RSS XML 订阅源
   - 示例（广东要闻替换）：
     ```json
     {
       "id": "guangdong-yw",
       "type": "html_links",
       "url": "https://www.gd.gov.cn/gdywdt/gdyw/",
       "pattern": "content/post_\\d+\\.html",
       "source": "广东省人民政府",
       "tags": ["地方-广东", "省情"],
       "limit": 10,
       "enabled": true
     }
     ```
   - 不需要环保专业源（`mee-yw`）的，把 `"enabled": false` 即可。
4. **（可选）修改更新频率**：编辑 [.github/workflows/daily-shizheng.yml](.github/workflows/daily-shizheng.yml) 中的 `cron: '30 23 * * *'`（GitHub 使用 UTC 时间，北京 07:30 = UTC 23:30）。
5. **（可选）配置你的 `LLM_API_KEY`**：按上面第二节在 `Settings → Secrets` 添加。
6. **触发首次运行**：在 `Actions` 页面点击 `Daily Shizheng Feed` → `Run workflow`。
7. **填入 App**：打开「备考基座」App → `我的 → AI 接口、时政订阅与外观` → 把「时政远程订阅 JSON」改成：
   `https://<你的用户名>.github.io/<你的仓库名>/shizheng-feed.json`

---

## 四、当前内置权威源（6 个）

| ID | 来源 | 类型 | 侧重 |
|---|---|---|---|
| `gov-yaowen` | 中国政府网（要闻 JSON） | `gov_json` | 中央重大会议、政策动态 |
| `gov-zhengce` | 中国政府网（最新政策 JSON） | `gov_policy_json` | 国务院最新文件 |
| `qstheory` | 求是网 | `html_links` | 理论解读、申论金句 |
| `stats-zxfb` | 国家统计局（最新发布） | `html_links` | 必考经济/粮食/人口硬数据 |
| `fujian-yw` | 福建省人民政府 | `html_links` | 福建选调/省考省情 |
| `mee-yw` | 生态环境部 | `html_links` | 双碳/环保法规/专业赛道 |

> 说明：如某官方页面日后改版或临时超时，单源失败不会中断整个任务，日志会打印 `[WARN] <id> skipped`，按实际情况更新 `sources.json` 的 `pattern` 或 `url` 即可。
