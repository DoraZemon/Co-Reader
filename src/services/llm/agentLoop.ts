import type {
  ApiProfile,
  ChatSession,
  OpenAIChatMessage,
  OpenAIToolDefinition,
  PdfToolRuntime,
  RequestUsage,
  ToolCallRecord,
} from "../../types";
import {
  buildMessagesForSession,
  buildSummaryPromptMessages,
  selectTurnsToSummarize,
} from "./contextManager";
import {
  type StreamCompletionOptions,
  type StreamCompletionResult,
  streamChatCompletion,
} from "./openaiClient";
import { estimateToolDefsTokens } from "./tokenEstimator";

export const MAX_TOOL_CALLS_PER_TURN = 12;

export function buildPdfToolDefinitions(
  runtime: Pick<PdfToolRuntime, "allowPdfRead" | "allowPdfScreenshot">,
): OpenAIToolDefinition[] {
  if (!runtime.allowPdfRead) {
    return [];
  }

  const defs: OpenAIToolDefinition[] = [
    {
      type: "function",
      function: {
        name: "search_pdf",
        description:
          "在当前 PDF 全文中搜索关键词或短语，返回匹配页码及上下文片段。用于定位概念、公式、章节或图表所在页。",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "要搜索的关键词、术语或短语",
            },
            maxResults: {
              type: "integer",
              description: "最多返回匹配条数，默认 8，最大 20",
            },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_pdf_page",
        description:
          "读取 PDF 指定页的文本内容（支持整页或上下/左右半页，并支持长页 offset 续读）。",
        parameters: {
          type: "object",
          properties: {
            page: {
              type: "integer",
              description: "1-based 页码",
            },
            region: {
              type: "string",
              enum: ["full", "top", "bottom", "left", "right"],
              description: "读取区域，默认 full",
            },
            offset: {
              type: "integer",
              description: "字符偏移量，续读时传入上一次返回的 nextOffset",
            },
          },
          required: ["page"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "recall_tool_history",
        description:
          "检索当前会话历史中已执行过的 PDF 查阅结果或摘录，避免重复翻页。",
        parameters: {
          type: "object",
          properties: {
            keyword: {
              type: "string",
              description: "可选，按关键词筛选历史工具结果",
            },
            page: {
              type: "integer",
              description: "可选，按页码筛选历史工具结果",
            },
          },
        },
      },
    },
  ];

  if (runtime.allowPdfScreenshot) {
    defs.push({
      type: "function",
      function: {
        name: "render_pdf_region",
        description:
          "截取当前 PDF 指定页或局部区域为图片，用于查看图表、复杂数学公式或排版布局。",
        parameters: {
          type: "object",
          properties: {
            page: {
              type: "integer",
              description: "1-based 页码",
            },
            region: {
              type: "string",
              enum: ["full", "top", "bottom", "left", "right"],
              description: "快捷区域，默认 full",
            },
            rect: {
              type: "object",
              description:
                "可选，页面归一化矩形坐标 [0..1]：{x, y, width, height}，传入后优先于 region",
              properties: {
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
              },
            },
          },
          required: ["page"],
        },
      },
    });
  }

  return defs;
}

function recallToolHistory(
  session: ChatSession,
  args: { keyword?: string; page?: number },
): string {
  const matches: string[] = [];
  const kw = args.keyword?.trim().toLowerCase();

  for (const turn of session.turns) {
    if (!turn.toolCalls) continue;
    for (const tc of turn.toolCalls) {
      if (args.page && tc.pageNumber !== args.page) continue;
      if (
        kw &&
        !tc.resultText.toLowerCase().includes(kw) &&
        !tc.argumentsJson.toLowerCase().includes(kw)
      ) {
        continue;
      }
      matches.push(
        `[${tc.name}${tc.pageNumber ? ` P.${tc.pageNumber}` : ""}] args=${tc.argumentsJson}\n${tc.resultText.slice(0, 1200)}`,
      );
    }
  }

  if (matches.length === 0) {
    return "当前会话历史中没有匹配的工具查阅记录。";
  }
  return matches.slice(-6).join("\n\n---\n\n");
}

export interface AgentLoopParams {
  profile: ApiProfile;
  model: string;
  session: ChatSession;
  systemPrompt: string;
  documentMeta?: string;
  pdfRuntime: PdfToolRuntime;
  signal?: AbortSignal;
  completionFn?: (opts: StreamCompletionOptions) => Promise<StreamCompletionResult>;
  onTextDelta?: (accumulatedText: string) => void;
  onStatusChange?: (status: string) => void;
  onToolRecord?: (record: ToolCallRecord) => void;
}

export interface AgentLoopResult {
  finalText: string;
  toolCalls: ToolCallRecord[];
  aggregatedUsage?: RequestUsage;
  requestCount: number;
  usageReportedCount: number;
  didSummarize: boolean;
}

function mergeUsage(
  acc: RequestUsage | undefined,
  next: RequestUsage | undefined,
): RequestUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  return {
    promptTokens: acc.promptTokens + next.promptTokens,
    completionTokens: acc.completionTokens + next.completionTokens,
    totalTokens: acc.totalTokens + next.totalTokens,
    cachedTokens:
      acc.cachedTokens !== undefined || next.cachedTokens !== undefined
        ? (acc.cachedTokens ?? 0) + (next.cachedTokens ?? 0)
        : undefined,
  };
}

/**
 * Runs the streaming agentic tool loop (H-Reader style):
 * 1. Compacts older turns into a summary if session exceeds context budget.
 * 2. Streams completions with PDF tools enabled.
 * 3. Executes up to 12 tool calls per turn (search_pdf, read_pdf_page, render_pdf_region, recall_tool_history).
 * 4. Forces a final answer if tool budget is exhausted.
 */
export async function runAgentTurn(
  params: AgentLoopParams,
): Promise<AgentLoopResult> {
  const {
    profile,
    model,
    session,
    systemPrompt,
    documentMeta,
    pdfRuntime,
    signal,
    completionFn = streamChatCompletion,
    onTextDelta,
    onStatusChange,
    onToolRecord,
  } = params;

  const generation = { ...session.generation };
  const toolLimit = Math.max(1, Math.min(48, Math.floor(generation.toolLimit || MAX_TOOL_CALLS_PER_TURN)));
  const tools = buildPdfToolDefinitions(pdfRuntime);
  const toolDefTokens = estimateToolDefsTokens(tools);
  let didSummarize = false;

  // Step 1: Check context budget & compact if needed
  const compaction = selectTurnsToSummarize({
    session,
    systemPrompt,
    toolDefTokens,
  });
  if (compaction.shouldSummarize && compaction.turnsToCompact.length > 0) {
    onStatusChange?.("上下文接近上限，正在整理较早对话摘要...");
    try {
      const summaryMessages = buildSummaryPromptMessages(
        session.summary,
        compaction.turnsToCompact,
      );
      const summaryRes = await completionFn({
        profile,
        model,
        messages: summaryMessages,
        generation: { mode: generation.mode },
        signal,
      });
      if (summaryRes.content.trim()) {
        session.summary = summaryRes.content.trim();
        session.summarizedTurnCount = compaction.newSummarizedTurnCount;
        didSummarize = true;
      }
    } catch {
      // Non-fatal: proceed without blocking user's current turn
    }
  }

  // Step 2: Build initial OpenAI message list
  const messages: OpenAIChatMessage[] = buildMessagesForSession({
    session,
    systemPrompt,
    documentMeta,
  });

  const executedRecords: ToolCallRecord[] = [];
  let aggregatedUsage: RequestUsage | undefined;
  let requestCount = 0;
  let usageReportedCount = 0;
  let toolCallsUsed = 0;
  let finalText = "";

  while (true) {
    if (signal?.aborted) {
      throw new Error("已取消生成");
    }

    const allowToolsThisRound =
      tools.length > 0 && toolCallsUsed < toolLimit;

    onStatusChange?.(
      requestCount === 0 ? "正在思考..." : "正在结合查阅内容继续分析...",
    );

    let roundText = "";
    requestCount++;
    const res = await completionFn({
      profile,
      model,
      messages,
      generation,
      temperature: generation.temperature,
      tools: allowToolsThisRound ? tools : undefined,
      signal,
      onTextDelta: (delta) => {
        roundText += delta;
        onTextDelta?.(roundText);
      },
    });

    if (signal?.aborted) throw new Error("已停止生成");
    if (res.usage) {
      usageReportedCount++;
      aggregatedUsage = mergeUsage(aggregatedUsage, res.usage);
    }

    if (!res.toolCalls.length || !allowToolsThisRound) {
      finalText = res.content;
      if (res.finishReason === "length") finalText += "\n\n> 输出达到上限，可提高上限或发送「继续」。";
      onTextDelta?.(finalText);
      break;
    }

    // Record assistant tool_calls message
    messages.push({
      role: "assistant",
      content: res.content || null,
      ...(res.reasoning ? { reasoning_content: res.reasoning } : {}),
      tool_calls: res.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments: tc.argumentsJson,
        },
      })),
    });

    const pendingVisionImages: Array<{ label: string; dataUrl: string }> = [];

    for (const tc of res.toolCalls) {
      if (signal?.aborted) throw new Error("已停止生成");
      if (toolCallsUsed >= toolLimit) {
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.name,
          content: "已达到本轮工具调用上限，请直接基于已获取信息作答。",
        });
        continue;
      }

      toolCallsUsed++;
      let parsedArgs: any = {};
      try {
        parsedArgs = tc.argumentsJson ? (JSON.parse(tc.argumentsJson) ?? {}) : {};
      } catch {
        parsedArgs = {};
      }

      let resultText = "";
      let imageDataUrl: string | undefined;
      let pageNumber: number | undefined =
        typeof parsedArgs.page === "number" ? parsedArgs.page : undefined;

      try {
        if (tc.name === "search_pdf") {
          onStatusChange?.(`正在搜索全文: "${parsedArgs.query ?? ""}"...`);
          const r = await pdfRuntime.searchPdf(
            String(parsedArgs.query ?? ""),
            Number(parsedArgs.maxResults ?? 8),
          );
          resultText = r.text;
          pageNumber = r.pageNumber;
        } else if (tc.name === "read_pdf_page") {
          onStatusChange?.(`正在翻阅第 ${parsedArgs.page} 页...`);
          const r = await pdfRuntime.readPdfPage({
            page: Number(parsedArgs.page),
            region: parsedArgs.region,
            offset:
              parsedArgs.offset !== undefined
                ? Number(parsedArgs.offset)
                : undefined,
          });
          resultText = r.text;
          pageNumber = r.pageNumber ?? Number(parsedArgs.page);
        } else if (tc.name === "render_pdf_region") {
          if (!pdfRuntime.allowPdfScreenshot) {
            resultText = "用户未开启 PDF 截图权限，无法执行 render_pdf_region。";
          } else {
            onStatusChange?.(`正在截取第 ${parsedArgs.page} 页图像...`);
            const r = await pdfRuntime.renderPdfRegion({
              page: Number(parsedArgs.page),
              region: parsedArgs.region,
              rect: parsedArgs.rect,
            });
            resultText = r.text;
            imageDataUrl = r.imageDataUrl;
            pageNumber = r.pageNumber ?? Number(parsedArgs.page);
            if (imageDataUrl) {
              pendingVisionImages.push({
                label: `第 ${pageNumber} 页截图`,
                dataUrl: imageDataUrl,
              });
            }
          }
        } else if (tc.name === "recall_tool_history") {
          onStatusChange?.("正在回溯本会话历史摘录...");
          resultText = recallToolHistory(session, {
            keyword: parsedArgs.keyword,
            page:
              parsedArgs.page !== undefined
                ? Number(parsedArgs.page)
                : undefined,
          });
        } else {
          resultText = `未知工具: ${tc.name}`;
        }
      } catch (err) {
        resultText = `工具执行失败: ${err instanceof Error ? err.message : String(err)}`;
      }

      const record: ToolCallRecord = {
        id: tc.id,
        name: tc.name,
        argumentsJson: tc.argumentsJson,
        resultText,
        imageDataUrl,
        pageNumber,
        createdAt: Date.now(),
      };
      executedRecords.push(record);
      onToolRecord?.(record);

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        name: tc.name,
        content: resultText,
      });
    }

    // Attach rendered PDF screenshots as a follow-up multimodal user message
    // (widely compatible across OpenAI / DeepSeek / Claude-proxy / Gemini-proxy APIs)
    if (pendingVisionImages.length > 0) {
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: "以上工具调用返回的 PDF 页面截图如下，请结合图像内容回答问题：",
          },
          ...pendingVisionImages.flatMap((img) => [
            { type: "text" as const, text: `[${img.label}]` },
            {
              type: "image_url" as const,
              image_url: { url: img.dataUrl, detail: "auto" as const },
            },
          ]),
        ],
      });
    }

    if (toolCallsUsed >= toolLimit) {
      messages.push({
        role: "user",
        content: "已达到本轮最大翻页/查阅次数，请立即基于目前掌握的内容给出完整回答。",
      });
    }
  }

  return {
    finalText,
    toolCalls: executedRecords,
    aggregatedUsage,
    requestCount,
    usageReportedCount,
    didSummarize,
  };
}
