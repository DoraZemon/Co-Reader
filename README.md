# Co-Reader

**为 Zotero 打造的原生 AI PDF 伴读插件。**

专为论文精读与学术研究设计——无需在 Zotero、外部聊天网页和截图工具之间反复切换，直接在 Zotero 原生 PDF 阅读器右侧栏中完成划词引用、图表截图、AI 自主翻书核对、大头针双向锚定与笔记沉淀。

[![Latest Release](https://img.shields.io/github/v/release/DoraZemon/Co-Reader?display_name=tag&style=flat-square&color=2563eb)](https://github.com/DoraZemon/Co-Reader/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/DoraZemon/Co-Reader/total?style=flat-square&color=16a34a)](https://github.com/DoraZemon/Co-Reader/releases)
[![Zotero](https://img.shields.io/badge/Zotero-8.0%20--%2010.x-cc2936?style=flat-square)](https://www.zotero.org/)
[![License](https://img.shields.io/github/license/DoraZemon/Co-Reader?style=flat-square)](LICENSE)

[下载安装](#下载安装) · [核心功能](#核心功能) · [AI 工具链](#ai-自主查阅-pdf-工具链) · [快速开始](#快速开始) · [快捷键与操作](#快捷键与操作) · [从源码构建](#从源码构建)

---

## v0.2.0 独立窗口与回答设置

打开 PDF 后，在右侧 Co-Reader 面板点击 **独立窗口**，也可按住这个按钮拖到论文旁边再松开。浮窗可用标题栏移动、用边框缩放。点 **收回侧栏** 或关闭浮窗即可返回，生成中的回答会继续。每篇文献可打开一个窗口。切换到其他标签后，原窗口仍绑定原附件。关闭原 PDF 后需要重新打开它才能继续查阅原文。

**试一次带证据的精读**。选中论文段落，点「引用到 AI」，再点「翻译」或「解读」。也可点「精读」或「审稿」生成问题草稿。修改后点发送。展开工具记录可查看查阅片段，点击回答中的页码核对原文。

**整理结果**。用「复制」取单条消息，用「复制对话 MD」取整个会话的 Markdown 和原文页码链接。导出不包含截图文件、工具日志、内部摘要或供应商配置。保存为 Zotero 笔记时，带父条目的附件生成子笔记，独立 PDF 生成独立笔记。

### 如何调整 API

<details>
<summary>查看独立窗口与回答设置截图（Zotero 10，测试配置）</summary>

![独立窗口与回答设置](docs/chat-window.png)

</details>

顶部下拉框可切换已配置的供应商和模型，选择会影响其他窗口的后续请求。**回答设置** 按对话保存。建议先使用默认设置，仅按模型文档调整。

| 设置 | 用途 |
| --- | --- |
| 响应 | 默认流式并请求用量。网关拒绝 `stream_options` 时选「仅流式」，不支持流式时选「非流式」 |
| 推理强度 | 支持 `reasoning_effort` 的模型可选择 low、medium、high。默认省略 |
| 温度 | 0 到 2。推理模型如不支持温度，保持空白 |
| 输出参数与上限 | 留空由模型决定。填写后发送 `max_completion_tokens` 或 `max_tokens`，以供应商文档为准 |
| 每轮查阅次数 | 默认 12，可调 1 到 48。仅在启用查阅且模型支持工具时生效，提高次数可能增加费用和延迟 |
| 上下文 | 侧栏可选至 256K，也可在设置里为新会话指定预算。这是触发历史摘要的估计值，不能扩大模型实际上下文 |

插件使用 **OpenAI 兼容 Chat Completions**。图像输入、工具、推理参数和用量报告均取决于具体接口。纯文本模型请关闭「查阅PDF」并避免附图。当前未接入 Responses API、托管文件检索、供应商内置网页搜索或音频接口。参数不兼容时会显示接口错误，不自动重复收费请求。

[本版更新说明](releases/v0.2.0.md) · [报告问题](https://github.com/DoraZemon/Co-Reader/issues)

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

### 5. 上下文预算可控，数据留在本地，精华一键云同步

- **BYOK（自带 API Key）**：兼容任意 OpenAI Chat Completions 接口，支持 OpenAI、DeepSeek、OpenRouter、SiliconFlow 以及本地 Ollama / vLLM 等服务，支持多供应商与多模型随时切换。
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
   - 新增或编辑 OpenAI 兼容供应商，填写 **Base URL**（如 `https://api.openai.com/v1`、`https://api.deepseek.com/v1` 等）、**API Key** 与 **模型名称**。
   - 按需调整默认上下文预算、自动摘要压缩和自动大头针选项。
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
└── tests/                  # 单元测试
```

---

## 隐私与本地数据说明

- **本地数据路径**：`<Zotero 数据目录>/co-reader/<attachmentKey>.json`
- **网络传输**：插件本身不含任何遥测或中转服务器；发送问题时会将文献元数据、当前对话历史或摘要、引用和附图发送至当前配置的接口。开启查阅后，还可能按需发送正文和页面截图。切换供应商后继续旧会话也会向新接口发送历史内容。测试连接、获取模型列表会访问配置的服务。API Key 保存在 Zotero 本地首选项中。

---

**技术栈**：TypeScript · Zotero Plugin Toolkit · esbuild · PDF.js · markdown-it · KaTeX · Vitest  
**许可证**：[Apache License 2.0](LICENSE)
