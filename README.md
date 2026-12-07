# Co-Reader

面向 Zotero 8–10 的 AI PDF 伴读插件，将 **右侧栏 AI 对话、AI 自主查阅 PDF 工具链、多模态截图提问与 📌 大头针双向锚定** 深度融入 Zotero 原生 PDF 阅读器。

---

## 核心特性

- **原生右侧栏 AI 伴读**
  - 注册在 Zotero 阅读器与条目详情右侧边栏中，支持多会话管理、流式输出、Markdown 与 KaTeX 数学公式渲染。
  - 回复中的 `[P.n]` 页码引用可直接点击跳转至 PDF 对应页。
- **多选文引用 & 多模态截图**
  - **划词引用**：在 PDF 文本选择浮动工具栏中点击 **「💬 引用到 AI」**，支持向草稿区连续追加多段原文引用，不干扰 Zotero 原生高亮与批注。
  - **框选 / 整页截图**：支持在阅读器顶部工具栏或侧栏输入区点击 **「✂️ 框选截图」**、**「🖼️ 整页」**，也支持在输入框直接 `Ctrl+V` 粘贴剪贴板图片进行多模态提问。
  - **多附件兼容**：同一文献下存在原版 PDF 与翻译版 PDF 等多个附件时，自动绑定当前打开的阅读器标签页。
- **AI 自主查阅 PDF 工具链（Agentic Tools）**
  - 勾选 **「查阅PDF」** 与 **「AI截图」** 后，模型可根据问题自主检索全文、按页精读（自动识别双栏排版并支持分段续读）或主动截取指定页面区域查看图表与公式。
- **📌 大头针双向锚定**
  - 支持发送消息时自动在 PDF 当前页放置大头针，也可点击 **「📌 钉住」** 手动在 PDF 页面上放置锚点。
  - PDF 页面双击大头针可快速定位到侧栏对应消息；侧栏点击大头针徽章可跳转回 PDF 原文页。
- **可控的上下文预算 & 缓存统计**
  - 实时估算当前会话上下文 Token 占用与 Prompt Cache 命中率。
  - 超出预算时自动触发较早对话的摘要压缩，兼顾长文阅读连贯性与调用成本。
- **BYOK（自带 API Key）**
  - 兼容任意 OpenAI Chat Completions 接口，支持 OpenAI、DeepSeek、OpenRouter、本地 Ollama / vLLM 等自定义供应商与多模型切换。
- **本地优先存储 + 一键存为 Zotero 笔记**
  - 聊天记录、上下文摘要、工具调用日志和大头针坐标保存在本地 `<Zotero 数据目录>/co-reader/<attachmentKey>.json`，不占用 Zotero 云同步空间。
  - 单条高质量回答支持一键点击 **「📝 存为笔记」** 生成原生 Zotero 子笔记，便于跨设备同步与归档。

---

## AI 自主 PDF 工具一览

| 工具名 | 作用 |
| --- | --- |
| `search_pdf` | 在当前 PDF 全文中按关键词检索匹配页码与上下文片段 |
| `read_pdf_page` | 按页提取正文文本，支持双栏顺序识别与长页分段续读 |
| `render_pdf_region` | 将指定页码或局部区域渲染为图像供多模态模型直接查看图表/公式 |
| `recall_tool_history` | 回溯本会话此前的工具调用结果，避免重复读取 |

---

## 安装与配置

### 1. 安装插件

1. 从源码构建或下载发布的 `co-reader.xpi` 安装包。
2. 打开 Zotero（8.0 – 10.x），进入 **工具 → 插件（Tools → Plugins）**。
3. 点击右上角齿轮图标 → **Install Plugin From File...**，选择 `co-reader.xpi` 并重启 Zotero。

### 2. 配置模型供应商

1. 进入 **编辑 → 设置 → Co-Reader 伴读**（macOS 为 **Zotero → 设置**）。
2. 添加或编辑 OpenAI 兼容供应商，填写：
   - **Base URL**（如 `https://api.openai.com/v1`、`https://api.deepseek.com/v1` 或本地服务地址）
   - **API Key**
   - **模型名称**（如 `gpt-4o`、`deepseek-chat` 等）
3. 根据需要调整默认上下文预算、自动摘要及自动放置大头针等选项。

---

## 使用说明

1. 在 Zotero 中打开任意 PDF 文献，展开右侧栏并切换到 **Co-Reader** 面板。
2. 在 PDF 中划选文本，点击浮动按钮 **「💬 引用到 AI」**；或点击 **「✂️ 框选截图」** / **「🖼️ 整页」** 添加图像上下文。
3. 勾选 **「查阅PDF」**（以及多模态模型下勾选 **「AI截图」**），输入问题并按 `Ctrl+Enter`（macOS 为 `Cmd+Enter`）发送。
4. 点击回答中的 `[P.n]` 跳转原文页，或点击 **「📝 存为笔记」** 将回答沉淀为 Zotero 子笔记。

---

## 本地开发与构建

环境要求：Node.js 20+

```bash
# 安装依赖
npm install

# 运行单元测试
npm test

# TypeScript 类型检查
npm run typecheck

# 构建插件包（输出至 build/co-reader.xpi）
npm run build
```

---

## 目录结构

```text
co-reader/
├── addon/                  # Zotero 插件清单、样式、本地化与设置页模板
├── scripts/
│   └── build.mjs           # esbuild 打包与 .xpi 构建脚本
├── src/
│   ├── reader/             # PDF.js 桥接、文本提取、阅读器钩子与大头针覆盖层
│   ├── services/           # 本地存储、Zotero 子笔记导出与 LLM Agent 循环/上下文管理
│   ├── ui/                 # 右侧栏主界面与设置面板
│   ├── utils/              # Markdown+KaTeX 渲染、首选项与运行时工具
│   ├── hooks.ts            # Zotero 生命周期与侧边栏注册
│   └── index.ts            # 插件入口
└── tests/                  # 单元测试
```

---

## 开源协议

本项目基于 [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) 协议开源。
