import type {
  AnswerSource,
  ApiProfile,
  ModelOptions,
  OpenAIChatMessage,
  OpenAIToolDefinition,
  RequestUsage,
  ToolCallRecord,
} from "../../types";
import { addSource, collectAnnotations, webSource } from "./citations";
import { allowedDomains, resolveOptions } from "./modelOptions";
import { streamResponses } from "./responses";
import { apiRequest, apiUrl, completionUrl, extractUsage, readEvents } from "./transport";

export { extractUsage } from "./transport";

export interface StreamCompletionResult {
  reasoning?: string;
  reasoningDetails?: Record<string, unknown>[];
  routerReasoning?: string;
  responseOutput?: Record<string, unknown>[];
  sources?: AnswerSource[];
  hostedCalls?: ToolCallRecord[];
  content: string;
  toolCalls: Array<{
    id: string;
    name: string;
    argumentsJson: string;
    extraContent?: Record<string, unknown>;
  }>;
  finishReason: string | null;
  usage?: RequestUsage;
}

export interface StreamCompletionOptions {
  profile: ApiProfile;
  model: string;
  messages: OpenAIChatMessage[];
  tools?: OpenAIToolDefinition[];
  generation?: ModelOptions;
  temperature?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onStatusChange?: (status: string) => void;
}

export function normalizeBaseUrl(baseUrl: string): string {
  return completionUrl(baseUrl, "chat");
}

export function normalizeModelsUrl(baseUrl: string): string {
  return apiUrl(baseUrl, "models");
}

/** Explicit selection only. Never retry a request on another API or drop a tool silently. */
export function complete(options: StreamCompletionOptions) {
  const generation = resolveOptions(options.profile, options.generation ?? {});
  const request = { ...options, generation };
  return generation.protocol === "responses" ? streamResponses(request) : streamChatCompletion(request);
}

export function chatPayload(options: StreamCompletionOptions): Record<string, unknown> {
  const { model, messages, tools, temperature, generation = {} } = options;
  const body: Record<string, unknown> = { model, messages, stream: generation.mode !== "json" };
  if (!generation.mode) body.stream_options = { include_usage: true };
  if (generation.thinking === "openrouter") {
    body.reasoning = generation.effort ? { effort: generation.effort } : { enabled: true };
  } else if (generation.effort) body.reasoning_effort = generation.effort;
  if (generation.limit) {
    body[generation.limitField === "max_tokens" ? "max_tokens" : "max_completion_tokens"] =
      generation.limit;
  }
  if (temperature !== undefined) body.temperature = temperature;
  if (generation.thinking === "enabled" || generation.thinking === "disabled") {
    body.thinking = { type: generation.thinking };
  } else if (generation.thinking === "qwen-on" || generation.thinking === "qwen-off") {
    body.enable_thinking = generation.thinking === "qwen-on";
    if (body.enable_thinking && generation.thinkingBudget)
      body.thinking_budget = generation.thinkingBudget;
  }
  if (generation.chatSearch === "openai") {
    body.web_search_options = generation.searchContext
      ? { search_context_size: generation.searchContext }
      : {};
  }
  if (generation.chatSearch === "dashscope") {
    body.enable_search = true;
    body.search_options = { search_strategy: "agent", enable_source: true };
  }
  const enabledTools: unknown[] = [...(tools ?? [])];
  if (generation.chatSearch === "openrouter") {
    const domains = allowedDomains(generation.domains);
    const parameters = {
      ...(domains.length && { allowed_domains: domains }),
      ...(generation.searchContext && { search_context_size: generation.searchContext }),
    };
    enabledTools.push({
      type: "openrouter:web_search",
      ...(Object.keys(parameters).length && { parameters }),
    });
  }
  if (generation.chatSearch === "zhipu") {
    enabledTools.push({
      type: "web_search",
      web_search: { enable: true, search_result: true, search_engine: "search_pro" },
    });
  }
  if (enabledTools.length) {
    body.tools = enabledTools;
    body.tool_choice = "auto";
  }
  return body;
}

export async function streamChatCompletion(
  options: StreamCompletionOptions,
): Promise<StreamCompletionResult> {
  const body = chatPayload(options);
  return apiRequest(
    options.profile,
    "chat/completions",
    {
      method: "POST",
      body: JSON.stringify(body),
      signal: options.signal,
    },
    async (response, activity) => {
      let content = "";
      let reasoning = "";
      let routerReasoning = "";
      const reasoningDetails: Record<string, unknown>[] = [];
      let finishReason: string | null = null;
      let usage: RequestUsage | undefined;
      const annotations: unknown[] = [];
      const sources: AnswerSource[] = [];
      const calls = new Map<number, StreamCompletionResult["toolCalls"][number]>();
      const consume = (data: any) => {
        if (data?.error) throw new Error(data.error.message || "API 返回错误");
        usage = extractUsage(data?.usage) ?? usage;
        const choice = data?.choices?.[0];
        const delta = choice?.delta ?? choice?.message;
        const results =
          data?.search_info?.search_results ??
          data?.output?.search_info?.search_results ??
          delta?.search_info?.search_results ??
          data?.web_search ??
          delta?.web_search ??
          data?.search_result ??
          delta?.search_result;
        if (Array.isArray(results)) {
          for (const result of results)
            addSource(sources, webSource(result?.url ?? result?.link, result?.title));
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (!delta) return;
        if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
        if (typeof delta.reasoning === "string") routerReasoning += delta.reasoning;
        if (Array.isArray(delta.reasoning_details)) {
          for (const part of delta.reasoning_details) {
            if (!part || typeof part !== "object") continue;
            const last = reasoningDetails[reasoningDetails.length - 1];
            if (
              choice.delta &&
              last &&
              part.index != null &&
              part.index === last.index &&
              part.type === last.type &&
              (!part.id || !last.id || part.id === last.id)
            ) {
              const merged = { ...last, ...part };
              for (const field of ["text", "data", "summary"]) {
                if (typeof last[field] === "string" && typeof part[field] === "string")
                  merged[field] = last[field] + part[field];
              }
              reasoningDetails[reasoningDetails.length - 1] = merged;
            } else reasoningDetails.push(part);
          }
        }
        const text = delta.content || delta.refusal;
        if (typeof text === "string") {
          content += text;
          options.onTextDelta?.(text);
        }
        if (Array.isArray(delta.annotations)) annotations.push(...delta.annotations);
        if (!Array.isArray(delta.tool_calls)) return;
        delta.tool_calls.forEach((part: any, pos: number) => {
          const index = Number(part.index ?? pos);
          const call = calls.get(index) ?? { id: "call_" + index, name: "", argumentsJson: "" };
          if (part.id) call.id = part.id;
          if (part.extra_content && typeof part.extra_content === "object")
            call.extraContent = part.extra_content;
          if (part.function?.name) call.name += part.function.name;
          if (part.function?.arguments) call.argumentsJson += part.function.arguments;
          calls.set(index, call);
        });
      };
      if (!body.stream || response.headers.get("content-type")?.includes("json")) {
        consume(await response.json());
      } else {
        const done = await readEvents(response, activity, consume);
        if (calls.size && !done && !finishReason) throw new Error("工具调用流意外中断，已停止执行。");
      }
      if (calls.size && (finishReason === "length" || finishReason === "content_filter")) {
        throw new Error("模型未完成工具调用，请检查输出上限和模型设置。");
      }
      const toolCalls = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
      if (!content.trim() && !toolCalls.length)
        throw new Error("没有收到回答，请检查响应模式和输出上限");
      collectAnnotations(sources, annotations, content);
      const hostedCalls: ToolCallRecord[] =
        options.generation?.chatSearch && sources.length
          ? [
              {
                id: "chat_search",
                origin: "web",
                name: options.generation.chatSearch,
                argumentsJson: "",
                resultText: "服务商返回的网页来源",
                sources,
                createdAt: Date.now(),
              },
            ]
          : [];
      return {
        reasoning: reasoning || undefined,
        content,
        sources,
        hostedCalls,
        toolCalls,
        finishReason,
        usage,
        ...(toolCalls.length && reasoningDetails.length && { reasoningDetails }),
        ...(toolCalls.length && !reasoningDetails.length && routerReasoning && { routerReasoning }),
      };
    },
  );
}

export async function fetchProfileModels(
  profile: Pick<ApiProfile, "baseUrl" | "apiKey">,
): Promise<{ ok: boolean; models: string[]; message: string; details?: string }> {
  const url = normalizeModelsUrl(profile.baseUrl);
  if (!url) {
    return { ok: false, models: [], message: "请先填写有效的 API 地址（Base URL）" };
  }
  try {
    const payload: any = await apiRequest(profile, "models", { method: "GET" }, (response) =>
      response.json(),
    );
    const rawList: any[] = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : Array.isArray(payload)
          ? payload
          : [];
    const seen = new Set<string>();
    for (const item of rawList) {
      const id =
        typeof item === "string"
          ? item
          : typeof item?.id === "string"
            ? item.id
            : typeof item?.name === "string"
              ? item.name.replace(/^models\//, "")
              : "";
      const cleaned = id.trim();
      if (cleaned) seen.add(cleaned);
    }
    const models = Array.from(seen).sort((a, b) => a.localeCompare(b));
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        message: "接口已返回，但未解析到可用模型，请手动输入模型名。",
      };
    }
    return {
      ok: true,
      models,
      message: `已获取 ${models.length} 个模型，可勾选加入常用列表。`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      models: [],
      message: "获取模型列表失败，请检查网络或 API 地址。",
      details: msg,
    };
  }
}

export async function testProfileConnection(
  profile: ApiProfile,
  model: string,
): Promise<{ ok: boolean; message: string; details?: string }> {
  if (!profile.baseUrl.trim()) {
    return { ok: false, message: "请先填写 API 地址（Base URL）" };
  }
  if (!model.trim()) {
    return { ok: false, message: "请先至少配置一个模型名称" };
  }
  try {
    const start = Date.now();
    const result = await complete({
      profile,
      model,
      messages: [{ role: "user", content: "Reply with OK." }],
    });
    const elapsed = Date.now() - start;
    return {
      ok: true,
      message: `连接成功（${elapsed} ms），模型 ${model} 返回: ${result.content.trim().slice(0, 60) || "OK"}`,
    };
  } catch (err) {
    const full = err instanceof Error ? err.message : String(err);
    const short = full.length > 100 ? `${full.slice(0, 100)}…` : full;
    return {
      ok: false,
      message: `连接失败：${short}`,
      details: full,
    };
  }
}
