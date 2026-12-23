# 沉浸式翻译（Immersive Translate）网页翻译实现深度调研

> [!NOTE]
> 本报告基于沉浸式翻译官方公开仓库 [`immersive-translate/immersive-translate`](https://github.com/immersive-translate/immersive-translate) 最新 Chrome 扩展产物（`dist/chrome/content_main.js`、`dist/chrome/default_config.content.json`、`dist/chrome/styles/inject.css`）进行代码级拆解，重点聚焦**网页标签划分**、**段落归并边界**、**译文展示位置与 DOM 注入策略**以及**防破版机制**。

---

## 整体处理流水线

沉浸式翻译的网页翻译核心并非简单遍历 `TextNode` 逐个替换，而是一套**「区域筛选 → 样式感知的标签分类 → 流式段落切分 → 锚点原位挂载 → 视觉防破版自愈」**的完整引擎：

```mermaid
flowchart TD
    A["触发页面翻译"] --> B["1. 区域与规则初始化"]
    B --> B1["合并 generalRule + 站点 Rule"]
    B --> B2["Readability 克隆解析主文 + 标记 header/nav/footer"]
    B1 & B2 --> C["2. TreeWalker 深度优先遍历 (16ms 时间切片)"]
    C --> D["3. 标签五维分类 (ComputedStyle + 选择器规则)"]
    D -->|"Exclude / 不可见 / 极小尺寸"| X["FILTER_REJECT 跳过子树"]
    D -->|"Inline 文本 / StayOriginal 内联标签"| E["追加到当前 flatNodes 缓冲区"]
    D -->|"Block / BR / IFRAME / 离开公共祖先"| F["Flush: 生成 Paragraph 对象"]
    F --> F1["计算最小公共祖先 commonAncestorContainer"]
    F1 --> F2["锁定连续兄弟区间 rootNodes[0..k]"]
    F2 --> F3["提取文本 + StayOriginal 变量占位符 / 富文本标签映射"]
    F3 --> G["4. 批量翻译与 DOM 渲染"]
    G --> H{"判断行内 or 换行块级"}
    H -->|"短文本(<=4词且<=24字) 或 flex 容器"| H1["Inline 模式: &nbsp;&nbsp; + <font>"]
    H -->|"普通段落"| H2["Block 模式: <br/> + inline-block <font>"]
    H1 & H2 --> I["5. 以 rootNodes 为锚点插到 commonAncestorContainer 内"]
    I --> J["6. autoDualUnlock 溢出/遮挡检测与自愈"]
```

---

## 一、正文区域识别与降噪策略

沉浸式翻译给人的第一好感是“**不乱翻导航栏、页脚、代码块和图标**”，它通过三层过滤协同实现：

### 1. 主文区检测（Readability 反向定位）
- 在主文翻译模式下，先对 `document.cloneNode(true)` 运行 **Mozilla Readability** 解析出干净的 `#readability-page-1` 内容树。
- 再用解析出的节点 `id` / `class` 以及内部最长文本片段（>20 字符），反查原始 `document.body` 中对应的真实 DOM 节点，并求它们的**最小公共祖先**作为 `bodyNode` / `articleNode`。
- 大页面保护：如果页面 DOM 总元素数超过 `maxBodyScreenLength * 400`（默认 `200 * 400 = 80,000` 个节点），则直接跳过昂贵的克隆解析，避免卡顿。

### 2. 页眉 / 页脚 / 侧边栏动态标记（`initialSelectorGlobalAttributes`）
默认配置中会自动给结构性区域打上 `default-translate="no"` 标记（随后被 `excludeSelectors: ["[default-translate]"]` 排除）：
```json
{
  "header": { "header": "1", "default-translate": "no" },
  "footer:last-of-type": { "default-translate": "no" },
  "nav:last-of-type": { "side": "1", "default-translate": "no" },
  "nav": { "side": "1", "default-translate": "no" }
}
```
同时对疑似侧边栏区域还有**字数防误杀阈值**（`asideMaxTextCount: 1000`, `asideMaxWordCount: 200`, `asideMaxTextCountPerParagraph: 67`, `asideMaxWordCountPerParagraph: 12`）：如果某个区域虽然匹配了 `nav`/`aside`，但内部段落字数很长（说明网站把正文写在了里面），就会跳过屏蔽，正常翻译。

### 3. 节点级前置过滤
在 `TreeWalker` 的 `acceptNode` 阶段会直接 `FILTER_REJECT` 掉以下节点：
- **显式排除**：`excludeTags`（`TITLE`, `SCRIPT`, `STYLE`, `TEXTAREA`, `SVG`, `PRE`, `KBD`, `RT`, `RP`, `MATH` 等 20 个标签）、`[contenteditable="true"]`、`[translate="no"]`、`.notranslate`、`[aria-hidden="true"]`、常见代码高亮器（`.prism-code`, `.rc-CodeBlock`, `table.highlight`）、图标字体（`.material-icons`, `i.fa`, `.google-symbols`）。
- **正则排除（`excludeSelectorsRegexes`）**：例如 `td,th` 里匹配纯型号/纯路径/纯数字 token 计数（如 `^[0-9,]+\s+tokens$`）时不翻译。
- **视觉不可见与极小隐藏节点**：`display === "none"`、`opacity === "0"`；或者元素 `width/height` 处于 `(0, 4px)` 之间且非纯标点（常见于屏幕阅读器 `sr-only` 隐藏文本）。
- **穿透规则（`pierceSelectors`）**：如果外层被排除，但内层某些元素明确命中 `pierceSelectors`，引擎会单独把它们作为独立子树拉出来翻译。

---

## 二、网页标签的五维划分体系（核心亮点）

很多自研翻译插件只靠静态数组判断 `div/p` 是块、`span/a` 是行内，这在现代 CSS 布局（Tailwind、Flex/Grid、自定义 Web Components）下极易出错。沉浸式翻译将所有标签划分为 **5 种语义角色**，且**优先采信浏览器真实渲染的 `getComputedStyle`**。

### 1. 五类角色定义

| 角色 | 配置字段（`default_config.content.json`） | 作用与行为 |
| :--- | :--- | :--- |
| **Exclude（彻底忽略）** | `excludeTags`、`excludeSelectors`、`additionalExcludeSelectors` | 整棵子树直接跳过，不提取文本也不放占位符 |
| **StayOriginal（保留原文）** | `stayOriginalTags`（`CODE`, `TT`, `IMG`, `SUP`, `SUB`, `SAMP`, `math` 等）、`stayOriginalSelectors` | **如果是块级**：跳过整个块；**如果是内联**：当作整体原子节点保留，在发给翻译引擎的文本中替换成变量占位符（如 `{{0}}` 或 `<t0></t0>`），译文返回后再把原 DOM（如行内 `<code>`、数学公式、图标 `<img>`）无损塞回译文对应位置！ |
| **Block（段落边界）** | `allBlockTags`（53 个标签）+ `extraBlockSelectors` + **ComputedStyle 判定** | 遇到 Block 元素会触发“截断并结算上一段落”，同时把该 Block 设为新段落的候选容器 |
| **Inline（流内文本）** | `inlineTags`（47 个标签）+ `extraInlineSelectors` + **ComputedStyle 判定** | 不会打断段落，内部文本与周围兄弟文本合并为同一句翻译 |
| **AtomicBlock（原子块）** | `atomicBlockSelectors`（如第三方划词高亮自定义标签） | 虽然自身可能是块级或带结构，但强制降级为不可拆分整体，求公共祖先时也跳过它 |

### 2. 精确的 `isBlock(el)` 判定逻辑（源码级还原）

引擎中判断一个元素是不是“块级段落边界”的核心函数逻辑如下（优先级严格从上到下）：

```ts
const INLINE_DISPLAY_VALUES = [
  "inline", "inline-block", "inline-flex", "inline-grid", "inline-table",
  "contents", "ruby", "ruby-base", "ruby-base-container",
  "ruby-text", "ruby-text-container", "math", "inline-math"
];

function isBlock(el: Element, rule: FilterRule, style?: CSSStyleDeclaration): boolean {
  // 1. 强规则优先：强制视为 Inline（如 p a span）
  if (matchesAny(el, rule.extraInlineSelectors)) return false;

  // 2. 强规则优先：强制视为 Block，或本身就是 <br> / <input>
  if (matchesAny(el, rule.extraBlockSelectors)) return true;
  if (el.nodeName === "BR" || el.nodeName === "INPUT") return true;

  // 3. 父容器是 inline-flex 时，子项一律按 inline 处理，避免打散按钮/徽章内部文字
  const parentStyle = el.parentElement?.cachedComputedStyle;
  if (parentStyle?.display === "inline-flex") return false;

  // 4. 优先按真实计算样式判断（display 不在 inline 列表中即视为块）
  const computed = style || getComputedStyle(el);
  let block = computed?.display
    ? (computed.display === "none" ? false : !INLINE_DISPLAY_VALUES.includes(computed.display))
    : matchesAny(el, rule.blockSelectors);

  // 5. 若被标记为 AtomicBlock，则不作为切分边界
  if (block && matchesAny(el, rule.atomicBlockSelectors)) {
    block = false;
  }
  return block;
}
```

> [!TIP]
> **两个非常细腻的实战特判**：
> 1. **首字下沉（Drop Cap）特判**：很多英文新闻网站（Medium、NYT、Substack）会把段落第一个字母用 `float: left; display: block; font-size: 48px` 包裹。沉浸式翻译专门做了检测：如果一个被判为 Block 的元素只有 1 个文本子节点、长度等于 1、且字号 `>= paragraphFirstLetterFontSize`（默认 `35px`），**强制把它改判为 `isBlock = false`**，这样首字母就能跟后面的单词拼成完整首词，不会被拆成孤立的 `"T"` + `"he ..."`！
> 2. **性能缓存**：在 `TreeWalker` 的过滤阶段调用一次 `getComputedStyle(el)` 后，直接挂到节点缓存属性上（`el.immersiveTranslateComputedStyle` 和 `el.immersiveTranslateIsBlock`），后续遍历与回溯复用该结果，避免反复触发浏览器重排（Forced Reflow）。

---

## 三、DOM 遍历与段落划分细节

### 1. 渐进式流式遍历 + 16ms 时间切片
遍历使用 `document.createTreeWalker(root, SHOW_TEXT | SHOW_ELEMENT, filter)`，维护一个运行状态对象 `walkState`：
- `commonAncestorContainer`：当前正在收集的段落的容器基准节点
- `flatNodes[]`：当前段落收集到的所有叶子节点（`TextNode` 以及内联 `StayOriginal` 元素）
- `_currentStacks[]`：从容器往下进入的元素栈
- `isPreWhitespace`：当前容器是否为 `white-space: pre / pre-wrap / pre-line / break-spaces`

每步循环检查耗时，超过 **16ms（一帧预算）** 就通过 `scheduler.postTask` / `requestIdleCallback` / `setTimeout(0)` 主动让出主线程，保证大网页翻译不掉帧。

### 2. 何时触发“切分并结算（Flush）”一个段落？
在深度优先遍历过程中，遇到以下任一情况，立即把已收集的 `flatNodes` 结算为一个 `Paragraph` 并清空缓冲区：
1. 遇到 **Block 元素**（`isBlock === true`），并把新容器切换到该 Block。
2. 遇到 **`<br>` 标签**：把 `<br>` 之前属于同一父级的 `flatNodes` 切出来独立成段，这样 `<p>第一行<br>第二行</p>` 就能逐行对照翻译！
3. 遇到 **`<iframe>`**（同源内联 iframe 会递归进入）或 **`ShadowRoot`**（`mode === "open"` 的块级 ShadowRoot 单独开启子遍历，行内 ShadowRoot 递归穿透）。
4. **节点越界**：当前节点不再属于 `commonAncestorContainer` 的后代（说明 DFS 已经从某个子块退回上层并走向兄弟节点）。

### 3. 精髓：`commonAncestorContainer` 与 `rootNodes` 锚点计算
这是沉浸式翻译在面对**非规范 HTML**（例如 `<div>文字A <p>段落B</p> 文字C <span>文字D</span></div>`）时依然不会错位的核心算法：

1. 对本段收集到的所有 `flatNodes`，求它们的**最小公共祖先（LCA）**，记作 `s`（跳过 `atomicBlockSelectors`），作为真正的 `commonAncestorContainer`。
2. 对每个 `flatNode`，找到它在 `s` 的直接子节点层级的顶层祖先 `topChild`。
3. 取第一个和最后一个 `topChild`（`u = list[0]`、`c = list[last]`），沿着 `nextSibling` 收集从 `u` 到 `c` 之间的**连续兄弟节点区间**，记为 **`rootNodes`**。

**效果演示**：
```html
<div>
  Hello <b>world</b>!     <!-- 段落 1: commonAncestor=<div>, rootNodes=[Text("Hello "), <b>, Text("!")] -->
  <p>Second paragraph</p> <!-- 段落 2: commonAncestor=<p>,   rootNodes=[Text("Second paragraph")] -->
  Trailing text           <!-- 段落 3: commonAncestor=<div>, rootNodes=[Text("Trailing text")] -->
</div>
```
因为每个段落都精确记录了自己对应的**连续兄弟切片 `rootNodes`**，译文就能精准插在“文字A 的紧后面、`<p>` 的紧前面”，完全不需要破坏或包裹原网页的 `<div>` 结构！

### 4. 其他细节处理
- **`<pre>` / 类代码块多行切分**：当开启 `advanceTransformPreTagNewLine` 时，会把连续空行 `\n\n` 原位切分成 `<br data-imt="1"><br data-imt="1">` 文本分段，还原原文时可无损拼回原文本节点。
- **超长无换行段落切分（`lineBreakMaxTextCount`）**：若配置了阈值，单个超长 `TextNode` 会按句号等标点（避开 `Mr.`、`U.S.`、`etc.` 等缩写正则）切开，并插入带标记的 `<br>`（前后用 `<hr>` 分隔）。
- **无意义文本过滤**：剔除占位符后，若只剩零宽字符、纯数字/标点、URL、Email、单独的 `@mention`、`#hashtag` 或纯 Emoji，则直接跳过不发请求。
- **内联 `StayOriginal` 与富文本保留**：
  - 遇到段落内的 `<code>`、`<sup>`、`<math>` 等内联 `stayOriginal` 节点，遍历时直接把整个元素 push 进 `flatNodes` 并跳过其子树（`nextSibling`），拼接翻译源文本时用占位符替代，同时智能补齐占位符前后空格，译文回来后再用 DOMPurify 清洗并回填原元素 `outerHTML`。
  - 富文本模式（如保留句内 `<a>`、`<strong>` 链接和加粗）会把内联标签序列化为轻量占位标签送给支持的翻译引擎，返回后再映射回真实标签并绑定事件转发。

---

## 四、译文展示位置与 DOM 注入细节（重点参考）

### 1. 为什么外层容器一律使用 `<font>` 标签？
沉浸式翻译默认配置 `targetWrapperTag: "font"`，注入的典型 DOM 结构如下：

```html
<!-- 原段落节点（例如 <p>）内部末尾 -->
<p>
  Original English text here.
  <!-- 1. 外层包裹容器：负责定位、防二次翻译、语言与方向标记 -->
  <font class="notranslate immersive-translate-target-wrapper" translate="no" lang="zh-CN">
    <!-- 2a. 块级模式前缀：<br/> 换行（行内模式则为两个 &nbsp;） -->
    <br/>
    <!-- 2b. 块级/行内语义与主题外框容器 -->
    <font class="notranslate immersive-translate-target-translation-theme-none
                 immersive-translate-target-translation-block-wrapper-theme-none
                 immersive-translate-target-translation-block-wrapper">
      <!-- 3. 内层文本主题容器（控制下划线、高亮、字体、模糊遮罩等） -->
      <font class="notranslate immersive-translate-target-inner
                   immersive-translate-target-translation-theme-none">
        这里是中文译文。
      </font>
    </font>
  </font>
</p>
```

选择 `<font>`（而不是 `<div>` 或 `<p>`）有 **4 个极强的工程原因**：
1. **合法嵌套兼容性极强**：在 HTML 规范中 `<p>` 不能嵌套 `<p>` 或 `<div>`（浏览器会强行闭合 `<p>` 导致结构崩坏），`<a>` / `<h1>` / `<span>` / `<button>` 内放 `<div>` 也容易触发异常样式继承；而 `<font>` 属于短语级（phrasing）内联标签，几乎可以合法插入到任意文本容器内部！
2. **极少命中宿主网站 CSS 选择器**：现代网站大量写 `article p { margin-bottom: 20px }`、`div > div { display: flex }`、`span { ... }`，几乎没有任何现代网站会给废弃的 `<font>` 标签写通用 CSS 规则，天然零污染！
3. **自带字体/颜色继承**：`<font>` 默认继承父级 `font-size`、`line-height`、`color`、`font-weight`，标题译文自动大号加粗，正文译文自动正文样式。
4. **防其他翻译器二次翻译**：同时加上 `class="notranslate"` 与 `translate="no"`，防止 Chrome 内置翻译再次翻一遍中文。

### 2. 译文插入位置：插在“里面”而不是“外面”
沉浸式翻译**并不是**在 `<p>` 外面创建一个新的 `<p>` 兄弟节点，而是通过 `ax()` 和 `ly()` **插在 `commonAncestorContainer` 内部、`rootNodes` 的紧前面或紧后面**：

```ts
// 确定插入锚点 referenceNode
function getAnchorNode(rootNodes: Node[], position: "before" | "after"): Node | null {
  if (position === "before") {
    return rootNodes[0]; // 插在原文首节点之前
  }
  return rootNodes[rootNodes.length - 1].nextSibling; // 插在原文末节点的下一个兄弟之前（若为 null 则 appendChild）
}
```

**为什么要插在容器内部（`rootNodes` 紧邻处）？**
- 完整继承 `<p>` / `<h1>` / `<li>` / `<td>` / `<blockquote>` / `<a>` 自身的**缩进、序号（`<li>` 不会多出一个圆点！）、边框、Flex 对齐、点击跳转区域**。
- 针对 `<p>第一行<br>第二行</p>` 或 `<div>裸文本<p>子段落</p></div>`，译文能紧贴每一小段原文下方，而不是全都堆到 `<div>` 最底部。
- 避免破坏父容器的 CSS 伪类选择器（如 `:nth-child(2n)`、`p + p`、`display: grid` 的网格列数、`display: flex` 的子项数量）。

> [!TIP]
> **防重复注入保护**：`ly()` 在插入前会跳过空白文本和插件生成的 `<br>/<hr>`，检查紧邻的有意义兄弟节点是否已经包含 `.immersive-translate-target-wrapper`，防止动态监听重复插入双份译文。

### 3. 行内展示（Inline）vs 换行展示（Block）的智能切换
沉浸式翻译在**标题、按钮、表格短单元格、导航项**上会自动“同行跟在后面”，而在**正文段落**上会自动“换行独立成块”，决定公式非常简洁且有效（直接来自 `fR()`）：

```ts
const wordCount = sourceText.split(" ").length;
const lineCount = sourceText.split("\n").length;

// 默认阈值：blockMinWordCount = 4, blockMinTextCount = 24
let isInline = false;
if (wordCount <= 4 && sourceText.length <= 24 && lineCount < 2) {
  isInline = true;
}
// 如果容器本身是 flex / inline-flex，强制走 inline，避免把 flex 里的文本强行拆行错位
if (paragraph.display?.includes("flex")) {
  isInline = true;
}
```

对应的 DOM 与 CSS 策略（来自 `q$()` 与 `styles/inject.css`）：
- **Inline 模式（`isInline === true`）**：
  - 双语模式（`dual`）且 `wrapperPrefix === "smart"` 时：在译文前插入两个不可断行空格 `<font class="notranslate">&#160;&#160;</font>`，紧跟原文同行展示。
  - 纯译文模式（`translation`）时：不加前置空格。
- **Block 模式（`isInline === false`）**：
  - `wrapperPrefix === "smart"` 时：在译文块前插入一个 **`<br/>`**（译文在前模式 `before` 时把 `<br/>` 放到译文后，通过数组 `reverse()` 实现）。
  - 外层块容器 `.immersive-translate-target-translation-block-wrapper` 在双语模式下设置：
    ```css
    [imt-state="dual"] .immersive-translate-target-translation-block-wrapper {
      margin: var(--immersive-translate-translation-spacing, 8px) 0 8px !important;
      display: inline-block;
    }
    ```
    **为什么用 `<br/> + display: inline-block` 而不是直接 `display: block`？**
    - 在 `<li>`、`<td>`、`<summary>` 或带 `float` 图片环绕的段落中，`display: block` 往往会把元素挤到浮动图片最下方留出一大片空白，或者把 `<summary>` 的小三角箭头挤到上一行！
    - 而 `<br/>` + `display: inline-block` 既能实现另起一行与上下 `8px` 间距，又能与文字环绕/行内容器自然相处。
    - 不仅如此，引擎还专门检测了**大尺寸浮动元素**（`float !== "none"` 且宽高 `>= 140px`）：紧随其后的前 `4` 个段落（`floatBlockEffectParagraphs: 4`）会被标记 `hasFloatElement = true`，并在行内样式追加 **`display: inline`**，彻底避免图文混排出现大块断层！

### 4. 三层 CSS 架构与状态秒切
根节点 `<html>` 上维护状态属性 `imt-state="dual" | "translation"` 和 `imt-trans-position="before"`：
- 切换“双语 ↔ 纯译文”时，`[imt-state="translation"] .immersive-translate-target-wrapper > br { display: none; }` 自动隐藏换行符，并将 block-wrapper 的 `margin` 归零。
- 主题样式拆分为 **block-wrapper 主题**（如引用左边框 `blockquote`、虚线框 `dashedBorder`、背景卡片 `background`）和 **inner 主题**（如下划线、荧光笔渐变 `marker` + `box-decoration-break: clone` 跨行高亮、模糊遮罩 `mask` hover 显露），互不冲突。
- 暗黑模式下还会用 WCAG 相对亮度公式（最小对比度 `4.5:1`）二分提亮用户自定义字体颜色，防止深色网页看不清译文。

### 5. 译文内的交互事件转发
当段落里包含 `<a>` 或按钮（例如 Twitter/X 的 @用户卡片、文档内链接）时，译文中的富文本标签是新创建的克隆节点，原生 React/Vue 绑定的事件监听器不在它身上。沉浸式翻译通过 `YR()` 在 `targetWrapper` 上捕获 `click / mouseover / mouseout / mouseenter / mouseleave`，按 `id` → `tag+role+href+aria-label` 签名 → `tagName` 映射到原文对应元素，构造合成 `MouseEvent` 转发回原节点！

---

## 五、高阶防破版与状态管理黑科技

### 1. `autoDualUnlock`：溢出、截断与遮挡自愈引擎
双语显示会让文本高度翻倍，在卡片流（YouTube 标题、新闻列表、电商卡片、侧边栏）中经常遇到 `overflow: hidden`、`height: 40px`、`-webkit-line-clamp: 2` 或 `white-space: nowrap; text-overflow: ellipsis` 把译文截断。

沉浸式翻译实现了一套非常硬核的**运行时布局自愈系统**：
1. **精准探测**：在译文渲染可见后（在 `requestAnimationFrame` 内分帧批量测量，每帧预算 ~3ms），向上回溯最多 5 层祖先（`dualUnlockMaxDepth: 5`），通过 `Range.getClientRects()` 判断译文矩形是否被 `overflow: hidden/clip`、`clip-path: inset(...)`、`height` / `max-height` / `line-clamp` 裁剪，或与下一个兄弟重叠。
2. **尝试解锁**：给受限祖先注入解锁样式（解除 `line-clamp`、`max-height: none`、`height: auto`、`white-space` 等），并尝试解锁父容器高度限制。
3. **碰撞检测与自动回滚**：解锁后的下一帧，测量该分支及其前后最多 8 个兄弟节点（包含绝对定位虚拟滚动行 `[role="row"]`）的文本/元素矩形，甚至调用 `elementsFromPoint` 检测背景遮罩层。
   - 如果解锁后**导致撑破卡片或遮挡邻居**：立即**回滚样式**，并降级为**单条切换纯译文（translation-only）**或限制译文行数（`.immersive-translate-auto-unlock-translation-line-limit`，`-webkit-line-clamp: 4`）！

### 2. 纯译文模式的“原位文本节点映射（In-Place Text Mapping）”
传统翻译插件切到“仅显示译文”时，会直接把原文 `rootNodes` 从 DOM 中移除（`removeChild`），这在 React / Vue / Elm 等框架下极易导致框架下次 diff 报 `NotFoundError: Failed to execute 'removeChild'` 崩溃，或导致交互失效。

沉浸式翻译在 `dual -> translation` / `original -> translation` 时优先走 **`GDe()` 原位映射**：
1. 收集原文 `rootNodes` 下的所有有效 `TextNode`，以及新渲染出的 `targetWrapper` 下的所有有效 `TextNode`。
2. 仅当二者数量一致、且通过父元素签名（`tag|role|href|elementIndex|textIndex`）能 100% 对齐且长度相对顺序没有严重倒挂时，**不删原文 DOM，直接把原文每个 `TextNode.nodeValue` 替换为译文文本**，并把原值备份到 `imtTranslationOnlyTextBackup`。
3. 切回原文或双语时，按备份把 `nodeValue` 恢复即可；只有映射失败时，才退化为经典的隐藏/移除 `rootNodes` 方案。

### 3. 动态内容监听（`MutationObserver` 防死循环与稳定窗口）
- **自修改免疫**：凡是插件自己修改的 DOM 节点都打上短暂的 `imtPluginUpdateSeq` 序号或 `node.immersive = true` 标志，MutationObserver 回调里直接过滤掉自身引发的变更，防止死循环。
- **节流与父子去重**：将变更节点缓冲 50ms 后统一做祖先包含去重（若父节点也在队列中则只处理父节点）。
- **流式/打字机稳定窗口**：针对正在高频变化的节点（如 AI 对话输出、实时字幕），设置 `paragraphStableWindow` 延迟重试（如 1100ms 后再翻译），避免每吐一个字就触发一次翻译请求。

---

## 六、给 EasyTranslator 的工程落地参考

如果你正在从零设计 **EasyTranslator** 的网页翻译引擎，建议按以下三层渐进落地，性价比最高：

### 第一阶段（MVP：80% 体验，20% 复杂度）
1. **标签分类器 `classifyElement(el)`**：
   - 维护精简的 `EXCLUDE_TAGS`、`STAY_ORIGINAL_TAGS`（`CODE`, `KBD`, `SAMP`, `SUP`, `SUB`, `MATH`, `IMG`）和 `INLINE_DISPLAY_SET`。
   - 优先读取 `getComputedStyle(el).display`（并在节点上做单次遍历缓存）判断 `isBlock`，别只依赖标签名！
   - 加上两个立刻提升观感的特判：**父级 `inline-flex` 判为 inline** + **单字符超大字号首字下沉判为 inline**。
2. **流式 `TreeWalker` + `commonAncestor` / `rootNodes` 分段**：
   - 遇到 `isBlock` 或 `<br>` 即 flush 当前 `flatNodes`。
   - 用 LCA 计算 `commonAncestorContainer`，锁定连续兄弟区间 `rootNodes`，把译文 `<font class="notranslate easy-translator-wrapper">` **插在 `rootNodes` 紧邻处（容器内部）**。
3. **行内 / 块级智能切换**：
   - `words <= 4 && chars <= 24 && !hasNewline` 或容器 `display.includes("flex")` → 行内 `&nbsp;&nbsp;`；
   - 其余 → `<br/>` + `display: inline-block`（遇大图 `float` 改 `display: inline`）。

### 第二阶段（防破版与动态网页体验）
1. **StayOriginal 内联占位符**：对 `<code>` / `<math>` / `<img>` 用 `{{0}}` 或 `<t0></t0>` 占位，译文回填时恢复原节点。
2. **正文降噪**：给 `<header>`、`<nav>`、`<footer>` 加字数阈值保护的默认排除规则；或集成轻量 `@mozilla/readability` 做主文模式。
3. **SPA 动态监听 + 视口优先**：用 `IntersectionObserver`（提前 1~2 屏 `rootMargin`）按视口顺序调度翻译队列，配合带自修改过滤的 `MutationObserver`。

### 第三阶段（极致细节打磨）
1. **简化版 `autoDualUnlock`**：译文挂载后检查 3 层内祖先是否有 `-webkit-line-clamp` 或 `overflow: hidden` 导致 `scrollHeight > clientHeight`，自动解除限高或降级纯译文。
2. **纯译文原位文本替换**：优先替换 `TextNode.nodeValue`（保活 React/Vue 事件），失败再回退 DOM 替换。
3. **可扩展站点规则表**：像沉浸式翻译一样把选择器配置抽离为 `generalRule + siteRules`（支持 `selectors`、`excludeSelectors`、`extraInlineSelectors`、`extraBlockSelectors`、`stayOriginalSelectors`、`atomicBlockSelectors`），后续适配特殊网站无需改代码。
