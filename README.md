# Co-Reader

**为 Zotero 打造的原生 AI PDF 伴读插件。**

专为论文精读与学术研究设计——无需在 Zotero、外部聊天网页和截图工具之间反复切换，直接在 Zotero 原生 PDF 阅读器右侧栏中完成划词引用、图表截图、AI 自主翻书核对、大头针双向锚定与笔记沉淀。

[![Latest Release](https://img.shields.io/github/v/release/DoraZemon/Co-Reader?display_name=tag&style=flat-square&color=2563eb)](https://github.com/DoraZemon/Co-Reader/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/DoraZemon/Co-Reader/total?style=flat-square&color=16a34a)](https://github.com/DoraZemon/Co-Reader/releases)
[![Zotero](https://img.shields.io/badge/Zotero-8.0%20--%2010.x-cc2936?style=flat-square)](https://www.zotero.org/)
[![License](https://img.shields.io/github/license/DoraZemon/Co-Reader?style=flat-square)](LICENSE)

[下载安装](#下载安装) · [核心功能](#核心功能) · [AI 工具链](#ai-自主查阅-pdf-工具链) · [快速开始](#快速开始) · [快捷键与操作](#快捷键与操作) · [从源码构建](#从源码构建)

---

## v0.3.0 · 联网搜索与文件检索

用同一个问题核对当前 PDF、指定文件和网页。回答中的页码能跳回原文，网页链接可直接打开，文件引用会列出文件名。点「查阅记录」可以检查工具实际做了什么。

**[下载最新版 XPI](https://github.com/DoraZemon/Co-Reader/releases/latest/download/co-reader.xpi)** · [本版更新说明](releases/v0.3.0.md) · [配置与排错](docs/retrieval.md) · [报告问题](https://github.com/DoraZemon/Co-Reader/issues)

| 选择接口与检索范围 | 核对回答与参考来源 |
| --- | --- |
| ![独立窗口中的回答与检索设置](docs/retrieval-settings.png) | ![同一回答中分别标注 PDF、文件和网页证据](docs/retrieval-answer.png) |

上图截自 Linux 上的 Zotero 10.0.12。论文、接口回复和链接均为本机演示数据。

### 选择合适的检索方式

| 想做什么 | 在「回答与检索」中设置 | 数据如何传输 |
| --- | --- | --- |
| 只读当前 PDF | 保持默认接口，按需开启「查阅PDF」和「AI截图」 | 本机提取内容，按需把摘录或截图发给模型，无需上传 PDF 文件 |
| 查网页核对论文主张 | 选择 Responses API，打开「标准搜索」。可填 `arxiv.org, nature.com` 等域名 | 服务商可将搜索词发送给搜索引擎 |
| 查已有论文库 | 选择 Responses API，文件检索选「使用向量库」，点「获取向量库」或填写一个或多个 `vs_…` | 请求携带选定的库 ID，不上传本地文件 |
| 用当前论文建库 | 在文件检索下点「上传并索引当前 PDF」，核对接收方后确认 | 上传完整 PDF 并创建专用临时向量库，可用「清理云端」删除 |

**兼容模式仍是默认值，联网和文件检索默认关闭。** 在「管理配置」中可以给供应商选择默认接口。对话里的接口、检索和高级参数按对话、供应商配置和模型分别保存。切换顶部的供应商和模型会影响其他窗口的后续请求。

有些 Chat Completions 服务也支持联网。可按服务商选择 OpenAI 搜索模型、通义千问 / 百炼、OpenRouter 或智谱 Search Pro。高级参数提供推理强度、思考模式、输出上限和工具调用限制。具体取决于模型、网关及账号权限，详见[配置与排错](docs/retrieval.md)。

### 在论文旁边问答

点击或拖出侧栏顶部的 **独立窗口**，用标题栏移动、边框缩放。每篇文献可打开一个窗口。关闭浮窗或点 **收回侧栏** 即可返回，生成中的回答会继续。切换标签后，窗口仍绑定原附件。重新打开原 PDF 后可继续查阅原文。

- **精读和查证**　选中段落后点「引用到 AI」，或用「翻译」「解读」「精读」「审稿」生成草稿。启用检索后还可以点「查证」，确认问题后发送。
- **整理结果**　用「复制」取单条消息，或「复制对话 MD」导出整段对话和页码链接。导出保留参考来源，省略截图、工具日志、内部摘要和供应商配置。带父条目的附件可以保存子笔记，独立 PDF 可以保存独立笔记。
- **失败后重试**　遇到不兼容的接口或参数，调整后点「重试上题」。它会用当前设置重新提交上一个未回答的问题，保留输入框中的新草稿。插件不会自动切换接口或重发失败的生成请求。

## 核心功能

### 1. 深度融入 Zotero 原生阅读器，不打断阅读节奏

Co-Reader 直接注册在 Zotero 阅读器与条目详情的**右侧边栏**，无需脱离 Zotero 文献库，也不干扰 Zotero 原生高亮、批注与同步体系：

- **多会话管理**：同一篇 PDF 支持创建、切换、清空多个独立对话主题，适合分章节精读或按问题拆解。
- **流式排版 & 公式渲染**：支持流式 Markdown、代码块与 KaTeX 行内/块级数学公式渲染。
- **页码溯源直达**：回答中的 `[P.n]` 页码徽章可直接点击，阅读器立即跳转到对应原文页。
- **多 PDF 附件友好**：同一条目下同时存在原版 PDF、双语/译本 PDF 时，自动绑定当前打开的阅读器标签页。

### 2. 划词多段引用 + 多模态截图，哪里不会问哪里

| 交互方式 | 触发位置 | 适用场景 |
| --- | --- | --- |
| **💬 引用到 AI** | PDF 划词浮动菜单 | 连续收集多段跨页原文到提问草稿区，做对比分析与概念辨析 |
| **✂️ 框选截图** | 阅读器顶栏 / 侧栏输入区 | 精准框选论文中的架构图、实验表格或复杂公式，交给多模态模型解读 |
| **🖼️ 整页截图** | 阅读器顶栏 / 侧栏输入区 | 一键捕获当前整页画面，保留完整上下文版面信息 |
| **📋 剪贴板粘贴** | 侧栏输入框 `Ctrl+V` | 直接粘贴任意截图或图片参与多轮追问 |

### 3. AI 自己「翻书」与看图，点击页码核对依据

无需把整篇几十页 PDF 一次性塞进上下文。勾选侧栏的 **「查阅PDF」** 与 **「AI截图」** 后，模型会像人类研究者一样按需检索与核对原文：

- **自主全文检索与精读**：先搜关键词定位页码，再按需读取目标页正文（内置双栏论文排版顺序识别，支持长页分段续读）。
- **自主截取图表区域**：遇到正文仅提及 `Figure 3`、`Table 2` 等图表时，支持视觉的模型可主动渲染对应页面区域查看细节。
- **工具调用透明可查**：每条回答均折叠展示工具调用记录，点击即可查看 AI 检索了哪些页、读取了什么片段。

### 4. 📌 大头针双向锚定，把思考钉在论文原处

- **自动 / 手动钉住**：可配置发送消息时自动在当前 PDF 页放置大头针，也可点击 **「📌 钉住」** 在页面任意位置手动放置锚点。
- **双向瞬时跳转**：
  - 在 PDF 页面**双击大头针** → 右侧栏立即定位并高亮对应的 AI 对话记录；
  - 在侧栏点击消息上的 **📌 页码徽章** → PDF 阅读器立即跳转回对应原文页。

### 5. 上下文预算、本地记录与笔记同步

- **BYOK（自带 API Key）**：支持 Responses API 和兼容 OpenAI 的 Chat Completions 接口，支持 OpenAI、DeepSeek、OpenRouter、SiliconFlow 以及本地 Ollama / vLLM 等服务，支持多供应商与多模型随时切换。
- **透明的上下文与缓存监控**：实时估算当前会话的 Token 占用、预算占比与 Prompt Cache 命中率；超出预算时自动摘要压缩较早对话，兼顾长对话连贯性与调用成本。
- **本地优先存储**：聊天记录、上下文摘要、工具调用日志与大头针坐标保存在本地 `<Zotero 数据目录>/co-reader/<attachmentKey>.json`，**绝不膨胀 Zotero 云同步数据库**。
- **一键存为 Zotero 笔记**：单条高质量 AI 回答可点击 **「📝 存为笔记」**，直接生成原生 Zotero 子笔记，随 Zotero 账号跨设备同步。

---

## AI 自主查阅 PDF 工具链

| 工具名 | 说明 |
| --- | --- |
| `search_pdf` | 在当前 PDF 全文中按关键词检索匹配页码与上下文摘录 |
| `read_pdf_page` | 按页提取文本，自动处理双栏阅读顺序并支持分段续读 |
| `render_pdf_region` | 将指定页码或局部区域渲染为高清图像，供视觉模型直接读图 |
| `recall_tool_history` | 回溯本会话此前的工具调用输出，避免重复消耗上下文 |

---

## 下载安装

**[📦 GitHub Releases](https://github.com/DoraZemon/Co-Reader/releases)** · **[⬇️ 直接下载最新版 `co-reader.xpi`](https://github.com/DoraZemon/Co-Reader/releases/latest/download/co-reader.xpi)**

| 适配范围 | 安装包 | 安装方式 |
| --- | --- | --- |
| Zotero 8.0 – 10.x（Windows / macOS / Linux 通用） | `co-reader.xpi` | 下载后在 Zotero 插件管理器中选择文件安装 |

> 各版本发布说明及 `SHA256SUMS.txt` 校验文件请见 [Releases](https://github.com/DoraZemon/Co-Reader/releases) 页面附件。

### 安装步骤

1. 点击上方 **[⬇️ 直接下载最新版 `co-reader.xpi`](https://github.com/DoraZemon/Co-Reader/releases/latest/download/co-reader.xpi)**（或在 [Releases](https://github.com/DoraZemon/Co-Reader/releases) 选择指定版本）。
2. 打开 Zotero，进入 **工具 → 插件（Tools → Plugins）**。
3. 点击右上角齿轮图标 → **Install Plugin From File...**，选中刚下载的 `co-reader.xpi`。
4. 重启 Zotero 完成加载。

---

## 快速开始

1. **配置模型供应商**
   - 打开 Zotero **编辑 → 设置 → Co-Reader 伴读**（macOS 为 **Zotero → 设置**）。
   - 点「管理配置」新增或编辑供应商，选择默认接口，填写 **Base URL**（如 `https://api.openai.com/v1`、`https://api.deepseek.com/v1` 等）、**API Key** 与 **模型名称**。
   - 点「测试连接」确认基础问答可用，再「保存并使用」。检索功能请在实际对话中单独测试。
2. **打开右侧伴读栏**
   - 在 Zotero 中打开任意 PDF 文献，展开右侧栏并切换到 **Co-Reader** 面板。
3. **开始伴读**
   - 划选段落点击 **「💬 引用到 AI」**，或点击 **「✂️ 框选截图」 / 「🖼️ 整页」** 添加图像；
   - 勾选 **「查阅PDF」**（视觉模型可同时勾选 **「AI截图」**），输入问题并发送；
   - 点击 `[P.n]` 跳转原文，或点击 **「📝 存为笔记」** 将关键结论保存为 Zotero 子笔记。

---

## 快捷键与操作

| 操作 / 快捷键 | 说明 |
| --- | --- |
| `Ctrl+Enter` / `Cmd+Enter` | 在侧栏输入框中发送消息 |
| `Ctrl+V` / `Cmd+V` | 直接粘贴剪贴板图片到提问草稿区 |
| `Esc` | 取消框选截图或手动大头针放置 |
| 双击 PDF 上的 📌 | 快速定位并高亮侧栏对应的历史对话 |
| 点击回答中的 `[P.n]` | 跳转 PDF 阅读器到第 `n` 页 |

---

## 从源码构建

环境要求：**Node.js 22.12+（推荐 22.x）**、**Python 3**（用于打包 `.xpi`）。

```bash
# 克隆仓库
git clone https://github.com/DoraZemon/Co-Reader.git
cd Co-Reader

# 安装依赖
npm ci

# 运行单元测试
npm test

# TypeScript 类型检查
npm run typecheck

# 构建插件包（输出至 build/co-reader.xpi）
npm run build
```

如需在 Linux 上验证窗口和 PDF 操作，先构建插件，再指定解压后的 Zotero 目录。测试还需要 Xvfb、xauth、Ghostscript 和 GNU timeout。

```bash
ZOTERO_DIR=/path/to/Zotero_linux-x86_64 npm run test:zotero
```

这项测试在临时目录复制程序、新建资料库，使用合成 PDF 和仅监听本机的模拟 API，覆盖配置升级、独立窗口、检索、引用、笔记、重试和资源清理。它不验证特定商业模型的在线可用性。

### 目录结构

```text
Co-Reader/
├── .github/workflows/      # GitHub Actions 自动构建与 Release 发布
├── addon/                  # Zotero 插件清单、样式、本地化与设置页模板
├── scripts/
│   └── build.mjs           # esbuild 打包与 .xpi 构建脚本
├── src/
│   ├── reader/             # PDF.js 桥接、双栏文本提取、阅读器钩子与大头针覆盖层
│   ├── services/           # 本地 JSON 存储、Zotero 子笔记导出与 LLM Agent 循环
│   ├── ui/                 # 右侧栏主界面与设置面板
│   ├── utils/              # Markdown+KaTeX 渲染、首选项与跨文档运行时工具
│   ├── hooks.ts            # Zotero 生命周期与侧边栏注册
│   └── index.ts            # 插件入口
└── tests/                  # 单元测试与 Zotero 隔离集成测试
```

---

## 隐私与本地数据说明

- **本地记录**　对话、引用、图片、摘要、工具日志、检索片段与索引编号保存在 `<Zotero 数据目录>/co-reader/<attachmentKey>.json`。API Key 保存在 Zotero 本地首选项中。请将这些数据视为敏感内容。
- **发送问题**　当前接口会收到文献元数据、对话历史或摘要、用户引用和附图。启用本地 PDF 工具后还可能发送正文和截图。切换供应商后继续旧对话，也会把对话历史发送给新供应商。如需隔离，请新建对话。
- **云端检索**　联网时搜索词可能包含对话或论文片段。获取向量库、测试连接和拉取模型列表会访问配置的服务。只有点击上传并确认后，插件才会把完整 PDF 文件传给服务商。搜索、索引与存储可能产生额外费用。
- **保留期限**　Responses 请求设置 `store: false`。这与文件和向量库的独立存储周期不同。插件为上传文件申请创建 7 天后过期，向量库申请最后使用 7 天后过期。请以服务商实际策略为准，必要时主动清理。清空本地聊天不会删除云端资源。
- **工具状态与笔记**　模型的推理字段、加密状态和工具签名仅在内存中用于衔接请求。复制、导出和保存笔记都不会包含这些字段。主动保存的 Zotero 笔记可能随账号同步。插件没有自建中转或遥测服务。

---

Co-Reader 使用 TypeScript、Zotero Plugin Toolkit、PDF.js、markdown-it、KaTeX 和 Vitest。代码采用 [Apache License 2.0](LICENSE)。
