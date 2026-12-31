# 回答与检索配置指南

打开 PDF 后，在侧栏或独立窗口展开「回答与检索」。首次使用建议先选好接口，保持工具关闭并测试基础对话，再逐项启用需要的能力。

## 用一个问题核对三种证据

1. 在 Zotero 设置的「Co-Reader 伴读 → 管理配置」中填写服务商、地址、密钥和模型。选择默认接口并测试连接。也可在对话内单独选择 Responses API。
2. 开启「查阅PDF」核对当前论文。如需查看图表，可再开启「AI截图」。如果模型只接收文字，把「本地 PDF 工具」设为「仅文本」。这不会移除你手动附上的图像。
3. 选择「标准搜索」，按需限制网站。选择「使用向量库」，添加一个已有的库，或确认上传当前 PDF 并等待索引就绪。两项工具可以单独使用。
4. 点击「查证」生成问题草稿，或直接提问。例如「作者报告的样本量和准确率是否与补充材料一致？请给出原文页码、文件名和网页出处，并标出无法独立验证的数据。」
5. 展开「查阅记录」确认模型实际使用了哪些工具。点页码回到 PDF，点带下划线的网页来源打开浏览器。文件引用显示服务商返回的文件名，不会推测本机页码。复制单条回答、复制对话 Markdown 和保存笔记都会保留参考来源。

只有服务商返回引用标注或来源信息时才能显示相应链接和文件名。搜索结果可能重复引用论文原件。重要结论请回到原文和独立来源核实。

## 按接口选择功能

| 接口或服务商 | 建议设置 | 发给服务商的主要字段 |
| --- | --- | --- |
| [OpenAI Responses](https://developers.openai.com/api/docs/guides/migrate-to-responses) | 适用于支持此接口的模型，可结合 PDF 函数、网页与文件工具 | `input`、`tools`、`reasoning.effort`、`text.verbosity`、`max_output_tokens` |
| Chat Completions | 现有配置默认使用，适合本地模型和兼容网关 | `messages`、`reasoning_effort`、`max_completion_tokens` 或 `max_tokens` |
| [OpenAI 搜索模型](https://developers.openai.com/api/docs/guides/tools-web-search) | 在 Chat 中选择专用搜索模型及「OpenAI 搜索模型」 | `web_search_options` |
| [通义千问 / 百炼](https://www.alibabacloud.com/help/en/model-studio/web-search) | 在 Chat 中选择联网，按需设置[思考开关及上限](https://www.alibabacloud.com/help/en/model-studio/deep-thinking) | `enable_search`、`search_options`、`enable_thinking`、`thinking_budget` |
| [智谱](https://docs.bigmodel.cn/cn/guide/tools/web-search) | 在 Chat 中选择「智谱 Search Pro」或独立设置思考开关 | `tools[].web_search`、`thinking.type` |
| [DeepSeek](https://api-docs.deepseek.com/guides/thinking_mode) | 在 Chat 中按模型要求开启或关闭思考 | `thinking.type`，工具调用期间保留 `reasoning_content` |
| [OpenRouter](https://openrouter.ai/docs/guides/features/server-tools/web-search) | 在 Chat 中选择 OpenRouter 联网，按需开启[推理](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) | `openrouter:web_search`、`reasoning` |
| Gemini 兼容接口 | 使用 Chat 模式，选择支持工具的模型 | 工具续答时保留[服务商返回的签名](https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures) |

可填写服务商的版本化基础地址，例如 `https://api.openai.com/v1`，也能识别以 `/chat/completions` 或 `/responses` 结尾的完整地址。管理窗口会预览实际问答路径。请使用可信的 HTTPS 服务。本机模型可使用自己的本地地址。

「测试连接」只验证配置的默认接口和一个简短文本问题。「获取模型列表」访问 `/models`，成功返回模型名也不能保证该模型支持文件、搜索、图片或所有参数。第三方网关可能只实现其中一部分。

## 检索范围与成本

- **网页**　[标准搜索](https://developers.openai.com/api/docs/guides/tools-web-search) 使用 `web_search`，可填最多 100 个纯域名，去掉协议、路径和通配符。高级参数可选网页上下文大小或仅使用服务商缓存。仅使用缓存仍会访问 API。预览版使用 `web_search_preview`，不带网站限制和缓存开关。
- **文件**　[文件检索](https://developers.openai.com/api/docs/guides/tools-file-search) 使用 `file_search`。从列表中逐次选择即可添加多个向量库，也可用逗号分隔填写 ID。删除输入框中的 ID 只会取消选择。高级参数可把结果数限制在 1 到 50 之间，留空由服务商决定。
- **是否检索**　默认由模型判断。「优先检索核实」会在指令中说明偏好。Responses 下的「首轮必须搜网页」和「首轮必须查文件」仅在每个问题的第一次主请求指定工具，后续 PDF 续答不再强制。若未收到所选工具的记录或引用，会提示无法确认。
- **调用限制**　本地 PDF 工具每题默认最多 12 次，可设 1 到 48。同一动作和参数已执行两次后再遇到相同调用，会停止查阅并要求作答。「单次请求云端调用上限」对应 `max_tool_calls`。一个问题若多次查阅 PDF，可能涉及多个请求。文件结果数和调用上限都不是金额上限。
- **回答设置**　默认流式输出。Chat 网关拒绝 `stream_options` 时可改「仅流式」，不支持流式时可用「非流式」。推理强度、温度、详略、输出上限和思考模式仅在明确选择时发送。推理 token 可能占用输出额度。上下文预算用于触发历史摘要，不能扩大模型的实际窗口。

## 使用和清理临时索引

上传前请确认有权把论文发送给所选服务商。点击「上传并索引当前 PDF」后，确认框会显示接收方、论文和保存期限。上传使用通用文件名 `paper.pdf`，不会清除 PDF 内部元数据。插件不会自动上传其他附件，也不会在本地 PDF 更新时自动同步。

- 上传使用 [Files API](https://developers.openai.com/api/reference/resources/files/methods/create)，为文件申请创建 7 天后过期。每个临时索引使用[独立向量库](https://developers.openai.com/api/reference/resources/vector_stores/methods/create)，申请最后使用 7 天后过期。两个期限分别计算，服务端实际策略可能不同。
- 如果上传成功但建库失败，点「继续建立索引」。如果仍在处理，点「刷新索引状态」，就绪后点「使用此索引」。服务商拒绝过期设置时，插件不会自动改成永久存储再上传。
- 要提前删除，在相同配置下切回 Responses，选择「清理云端」。确认后删除插件为此文献创建的向量库和上传文件。若另一个库也使用了同一个云端文件，删除文件会影响该库。插件不提供删除手动添加的既有向量库的入口。
- 停止等待、删除本地记录或卸载插件都不能撤回已提交的云端操作。若网络中断、服务商没有返回资源编号或删除结果不明确，请在服务商后台核实。更换密钥、接口地址或删除供应商配置前，建议先清理不再使用的临时资源。

## 排错

| 现象 | 处理方法 |
| --- | --- |
| Responses 返回 404 | 在管理窗口核对实际地址，确认网关提供 `/responses`，或切回 Chat Completions |
| 返回 400 或 422 | 先把可选参数恢复默认。若专用搜索模型不支持本地函数，把「本地 PDF 工具」设为「不调用」 |
| 没有向量库或报 403 | 确认 API 项目、密钥权限和向量库所属账号。部分网关允许检索但不开放列库或上传接口，可直接填库 ID |
| 有工具记录但没有页码 | 外部文件和网页不等于当前 PDF。确认阅读器中打开了对应附件，并让模型用本地工具定位原文 |
| 流式中断或达到输出上限 | 连续 180 秒没有响应会停止请求。可调整响应格式或提高输出上限，手动点「重试上题」。已显示截断回答时可继续追问 |

[返回首页](../README.md) · [本地数据和隐私](../README.md#隐私与本地数据说明) · [反馈问题](https://github.com/DoraZemon/Co-Reader/issues)

设计时参考了 [H-Reader](https://github.com/YxMingY/H-Reader) 对不同服务商参数、工具调用和流式等待的处理思路。
