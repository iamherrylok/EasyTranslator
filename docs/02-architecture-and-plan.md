# EasyTranslator 架构与详细设计方案（V1 极简定稿版）

> [!NOTE]
> 本方案已与 Figma 设计稿 [EasyTranslator — Minimalist UI System](https://www.figma.com/design/RSaOCjNkWU3HIbpHUfa5Ez) 1:1 对齐。产品理念：**极简零配置、开箱即用、网页排版无感融入**。

## 一、核心产品决策（已锁定）

| 维度 | V1 锁定方案 | 说明 |
| :--- | :--- | :--- |
| **整体形态** | 纯 Chrome / Edge MV3 扩展（零外部后台服务） | 装上即用，极简轻量化 |
| **技术栈** | TypeScript + `esbuild` + 原生 DOM/CSS | 零前端框架依赖，毫秒级打包 |
| **翻译引擎** | **仅 ChatGPT Pro OAuth**（Sign in with ChatGPT，`v1/responses`） | M1 优先实测纯扩展 OAuth 通路 |
| **展示模式** | **固定双语对照**（原文 + 译文） | 去掉「仅译文」模式与切换器，聚焦双语阅读体验 |
| **译文样式** | **固定基础译文样式** | 继承原网页字体与字号，自然段间距与柔和视觉层级，无主题选择器 |
| **翻译范围** | **默认智能主文**（隐藏配置） | 自动跳过 `<header>` / `<nav>` / `<footer>` / 短侧边栏，带长文本防误杀阈值 |
| **缓存策略** | **后台静默 IndexedDB 缓存** | 自动缓存加速、省额度，不在 Popup 增加任何缓存管理 UI |
| **Popup 控件** | **仅 3 项设置**（目标语言、GPT 模型、快捷键录制）+ 1 枚主按钮（默认 `Alt+T`） | 宽 `320px`，一屏极简无滚动，自动适配系统 Light / Dark |

---

## 二、整体架构与通信链路

```mermaid
flowchart LR
    subgraph Tab["当前网页 Tab (Content Script)"]
        Classifier["Classifier\n五维标签分类 + ComputedStyle 缓存\n智能主文过滤（含长文本防误杀）"]
        Walker["Walker\n16ms 切片遍历 + LCA/rootNodes\n内联代码/公式占位符"]
        Renderer["Renderer\n<font> 容器内锚点挂载\n行内/块级智能排版 + 大图浮动避让"]
        Classifier --> Walker --> Renderer
    end

    subgraph Ext["扩展后台 (MV3 Service Worker)"]
        Auth["OAuth Manager\nSign in with ChatGPT + PKCE\n截获回调 + Token 自动刷新"]
        Coord["Translate Coordinator\nPort 长连接流式回传\nXML 合批 + 并发限流 + 429 退避"]
        IDB[("IndexedDB\n静默本地缓存")]
        Store[("chrome.storage.local\n凭证 + 语言/模型配置")]
    end

    subgraph UI["极简 Popup (320px)"]
        Popup["顶栏(Logo + 授权状态)\n翻译本页 / 恢复原文 (Alt+T)\n目标语言 · GPT 模型 · 快捷键"]
    end

    subgraph OpenAI["OpenAI 官方服务"]
        OAuth["auth.openai.com\nOAuth 2.0 / OIDC"]
        API["api.openai.com/v1\n/models & /responses (SSE)"]
    end

    Tab <-->|"chrome.runtime.connect (Port)"| Coord
    Popup <-->|"chrome.runtime.sendMessage"| Auth
    Popup <-->|"chrome.runtime.sendMessage"| Coord
    Auth <-->|"webNavigation 截获回调"| OAuth
    Auth <--> Store
    Coord <--> IDB
    Coord -->|"Bearer Access Token"| API
```

---

## 三、核心模块详细设计

### 1. ChatGPT Pro 纯扩展 OAuth 2.0 + PKCE（`src/background/auth.ts`）
- **端点**：`https://auth.openai.com/api/accounts/authorize`、`.../oauth/token`、`.../oauth/revoke`
- **Scopes**：`openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`
- **Resource**：`https://api.openai.com/v1`
- **动态注册**：首次传 `client_id=dynamic_agent_client`、`ext_agent_host_id=<持久化 UUID>`、`agent_name_hint=EasyTranslator`；成功后保存下发的 `oaiapp_...` 供后续复用。
- **回调拦截**：以 `http://127.0.0.1:41937/easy-translator/callback` 为 `redirect_uri`，由 Background 通过 `chrome.webNavigation.onBeforeNavigate` 提前截获 `code`、`state`、`client_id` 并关闭登录标签页，后台换取并保存 Token，距过期 `< 60s` 自动单飞刷新。
- **M1 验证护栏**：网络层抽象为 `TranslationTransport` 接口。M1 第一时间实测纯扩展 OAuth 与 `/v1/responses`；若 OpenAI 限制非真实本地端口访问，可无缝切换至本地伴随服务，DOM 引擎代码 100% 复用。

### 2. 流式合批翻译与静默缓存（`src/background/`）
- **`Port` 长连接**：翻译页面时由 Content Script 建立 `translate-stream` 长连接，后台每完成一批（最多 **8 段或 1600 字符**，并发上限 **2 路**）即刻推送到页面渲染，期间防止 MV3 Service Worker 休眠。
- **XML 标签合批协议**：输入 `<p id="N">...</p>`，模型按原 ID 输出并完整保留 `<et0></et0>` 占位标签；解析器逐段校验 ID 与占位符，漏段自动单条重试，遇 `429` 自动指数退避。
- **静默 IndexedDB 缓存**：按 `sha256(model + "|" + targetLang + "|" + normalizedSource)` 静默读写（内置容量上限与 LRU 清理，无需用户手动干预）。

### 3. 网页 DOM 双语引擎（`src/content/`）
借鉴沉浸式翻译核心排版算法，专注把**双语对照**做到原生级体验：

1. **智能主文与五维标签分类（`rules.ts` + `classifier.ts`）**
   - **Exclude**：`SCRIPT`, `STYLE`, `NOSCRIPT`, `TEXTAREA`, `SVG`, `PRE`, `KBD`, `RT`, `RP`, `MATH`, `TITLE`, `META`、可编辑区域、`.notranslate`、`[translate="no"]`、代码高亮块、图标字体、不可见及 `(0, 4px)` 极小隐藏元素。
   - **智能主文防误杀**：默认排除 `<header>`、`<nav>`、`<footer>`、短文本 `<aside>`；若某区域内总字数 `> 1000` 或单段超过 `67` 字符（12 词），自动判定为正文容器放行不跳过。
   - **StayOriginal**：`CODE`, `TT`, `IMG`, `SUP`, `SUB`, `SAMP`, `math`（块级跳过；内联编码为 `<etN></etN>` 占位符，返回后用 `cloneNode(true)` 无损回填，彻底防 XSS 且保留样式）。
   - **`isBlock(el)` 判定**：优先 `WeakMap` 缓存的 `getComputedStyle(el).display`；特判父级 `inline-flex` 降为 inline、单字符 `>= 35px` 首字下沉降为 inline。
2. **流式段落切分与锚点定位（`walker.ts`）**
   - `TreeWalker` + **16ms 时间切片**，遇到 `Block`、`<br>`、或越出当前容器时 Flush。
   - 计算最小公共祖先 `commonAncestorContainer` 与连续兄弟区间 `rootNodes[0..k]`，跳过纯数字/标点、URL、Email、孤立 `@mention` / `#tag`、纯 Emoji。
3. **容器内挂载与基础双语样式（`renderer.ts` + `inject.css`）**
   - 译文用 `<font class="notranslate et-wrapper" translate="no" lang="...">` 插在 `commonAncestorContainer` 内部、`rootNodes[last]` 紧后面。
   - **行内 vs 换行智能切换**：
     - 短文本（`words <= 4 && chars <= 24 && !hasNewline`）或容器 `display` 含 `flex` → 行内前置两个 `&nbsp;` 同行展示；
     - 正文段落 → 前置 `<br/>` + 外层 `display: inline-block; margin: 8px 0;`；
     - 大图 `float`（宽高 `>= 140px`）后前 4 段自动切换 `display: inline`，避免图文环绕断层。
   - **加载态**：段落末尾挂载极细 `10px` 旋转圆环，译文到达后无声替换。
   - **恢复原文与自定义快捷键**：点击主按钮或按下用户录制的快捷键（默认 `Alt+T`，在 Popup 中点击键帽即可录制新组合键并持久化到 `chrome.storage.local`，Content Script 全局监听触发）一键切换翻译 / 恢复原文，页面 100% 还原。

---

## 四、目录结构

```text
d:\Repos\EasyTranslator\
├── package.json
├── tsconfig.json
├── build.mjs               # esbuild → dist/
├── public/
│   ├── manifest.json       # MV3 清单（Alt+T 快捷键）
│   ├── popup.html
│   ├── popup.css           # 1:1 映射 Figma Semantic Colors (Light/Dark)
│   └── icons/              # 16 / 32 / 48 / 128px 极简「文/A」图标
├── src/
│   ├── shared/             # 类型、消息协议、存储封装
│   ├── background/         # index.ts / auth.ts / openai.ts / batcher.ts / cache.ts
│   ├── content/            # index.ts / rules.ts / classifier.ts / walker.ts / renderer.ts / inject.css
│   └── popup/              # index.ts
└── test/                   # node:test + JSDOM 单元测试
```

---

## 五、UI 设计系统与 Tokens（Figma 1:1 映射）

- **Figma 源文件**：[EasyTranslator — Minimalist UI System](https://www.figma.com/design/RSaOCjNkWU3HIbpHUfa5Ez)
  - `01 · Design System`：Variables（Light / Dark）+ 文字样式 + 核心组件库（`ET/LogoMark`, `ET/Button`, `ET/StatusPill`, `ET/SettingRow`, `ET/ShortcutRow`）
  - `02 · Extension Popup`：320px 全状态弹窗（未登录 / 就绪 / 翻译中 / 已完成 / 限流重试 × Light & Dark）
  - `03 · In-Page Bilingual`：固定双语对照实景与零配置排版策略卡
  - `04 · Brand & Icons`：128 / 48 / 32 / 16px 图标与浅色/深色工具栏徽章

| CSS Variable | Light | Dark | 用途 |
| :--- | :--- | :--- | :--- |
| `--et-color-bg-canvas` | `#FFFFFF` | `#141416` | Popup 主背景 |
| `--et-color-bg-surface` | `#F5F5F7` | `#1E1E22` | 下拉/键帽/次级按钮面 |
| `--et-color-bg-surface-hover` | `#ECEEF2` | `#27272C` | 控件悬停面 |
| `--et-color-bg-accent` | `#111827` | `#FAFAFB` | 主操作按钮 & 品牌标底色 |
| `--et-color-bg-accent-subtle` | `#EFF6FF` | `#172554` | 快捷键录制态高亮底 |
| `--et-color-bg-danger-subtle` | `#FEF2F2` | `#450A0A` | 行内限流/错误提示底 |
| `--et-color-text-primary` | `#111827` | `#F5F5F7` | 主文字 |
| `--et-color-text-secondary` | `#6B7280` | `#9CA3AF` | 标签与说明文字 |
| `--et-color-text-muted` | `#9CA3AF` | `#6B7280` | 弱提示与快捷键副标 |
| `--et-color-text-on-accent` | `#FFFFFF` | `#111827` | 主按钮文字 |
| `--et-color-border-subtle` | `#E5E7EB` | `#2C2C32` | 1px 极细分割线与控件边框 |
| `--et-color-border-strong` | `#D1D5DB` | `#3F3F46` | 强调边框 |
| `--et-color-status-success` | `#10B981` | `#34D399` | 已授权 / 已完成状态点 |
| `--et-color-status-active` | `#2563EB` | `#60A5FA` | 翻译进度条 / 快捷键录制框 |
| `--et-color-status-danger` | `#EF4444` | `#F87171` | 限流 / 错误提示文字与边框 |

---

## 六、分阶段开发与验证里程碑

1. **M1 — 骨架 + ChatGPT Pro OAuth 实测验证**：构建最小可加载扩展，用你的真实 ChatGPT Pro 账号跑通登录、拉取模型、单句 `/v1/responses` 翻译。
2. **M2 — 核心 DOM 双语引擎 + 单元测试**：实现五维分类、16ms 遍历、LCA/`rootNodes`、内联代码占位、行内/块级与大图浮动避让，JSDOM 自动化验证。
3. **M3 — Port 流式合批 + 静默 IndexedDB 缓存**：完成合批、并发与 `429` 退避、静默缓存与单元测试。
4. **M4 — 极简 Popup 还原 Figma + 真实网页验收**：按 Figma 1:1 还原 320px Light/Dark Popup 与图标，在 GitHub、技术文档、英文博客实测验收。
