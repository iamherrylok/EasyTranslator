# EasyTranslator

极简双语对照 Chrome / Edge 浏览器扩展，通过 OpenAI 官方 **Sign in with ChatGPT（OAuth 2.0 + PKCE）** 直接使用你的 ChatGPT Pro 订阅驱动网页翻译，无需额外 API Key，零后台服务进程。

## 核心特性

- **极简零配置**：固定双语对照与原生基础译文样式；Popup 仅保留 `翻译本页 / 恢复原文` 主按钮与 3 项设置（目标语言、GPT 模型、自定义快捷键录制）。
- **智能主文识别**：自动跳过 `<header>` / `<nav>` / `<footer>` / 短侧边栏，并内置长文本防误杀阈值。
- **精细 DOM 排版引擎**：
  - 优先按 `getComputedStyle` 划分块级与行内边界，含 `inline-flex` 子项保护与首字下沉（Drop Cap）特判；
  - 16ms 时间切片遍历，基于 LCA 最小公共祖先与连续兄弟区间 `rootNodes` 精准挂载 `<font class="notranslate">`；
  - 短文本（`<=4 词 && <=24 字`）与 `flex` 容器同行 `&nbsp;&nbsp;` 展示，正文段落 `<br/> + inline-block` 换行，大图 `float` 自动避让；
  - 行内 `<code>` / `<math>` / `<img>` 占位符保护并用 `cloneNode(true)` 安全回填（零 `innerHTML` 风险）。
- **流式合批 + 静默缓存**：`Port` 长连接逐批回传渲染，XML 标签合批防限流，内置静默 IndexedDB 持久化缓存。

## 开发与加载

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

在 Chrome / Edge 中打开 `chrome://extensions/` → 开启「开发者模式」→ 「加载已解压的扩展程序」→ 选择 `dist/` 目录即可使用。

## 设计与调研文档

- [docs/01-research-immersive-translate.md](./docs/01-research-immersive-translate.md)
- [docs/02-architecture-and-plan.md](./docs/02-architecture-and-plan.md)
