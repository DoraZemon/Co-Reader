import type {
  ApiProfile,
  GenerationOptions,
  OpenAIChatMessage,
  OpenAIToolDefinition,
  RequestUsage,
} from "../../types";
import { createTextDecoder, getFetch } from "../../utils/runtime";

export interface StreamCompletionResult {
  reasoning?: string;
  content: string;
  toolCalls: Array<{
    id: string;
    name: string;
    argumentsJson: string;
  }>;
  finishReason: string | null;
  usage?: RequestUsage;
}

export interface StreamCompletionOptions {
  profile: ApiProfile;
  model: string;
  messages: OpenAIChatMessage[];
  tools?: OpenAIToolDefinition[];
  generation?: GenerationOptions;
  temperature?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  if (/\/(v\d+|openai|v1beta|beta)$/i.test(trimmed)) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

export function normalizeModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/chat/completions")) {
    return `${trimmed.slice(0, -"/chat/completions".length)}/models`;
  }
  if (trimmed.endsWith("/models")) {
    return trimmed;
  }
  if (/\/(v\d+|openai|v1beta|beta)$/i.test(trimmed)) {
    return `${trimmed}/models`;
  }
  return `${trimmed}/v1/models`;
}

export function extractUsage(rawUsage: any): RequestUsage | undefined {
  if (!rawUsage || typeof rawUsage !== "object") return undefined;
  const promptTokens = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0);
  const completionTokens = Number(
    rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0,
  );
  const totalTokens = Number(
    rawUsage.total_tokens ?? promptTokens + completionTokens,
  );
  const cachedTokensRaw =
    rawUsage.prompt_tokens_details?.cached_tokens ??
    rawUsage.prompt_cache_hit_tokens ??
    rawUsage.cached_tokens;
  const cachedTokens =
    cachedTokensRaw !== undefined ? Number(cachedTokensRaw) : undefined;

  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return undefined;
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
  };
}

/**
 * Streams a chat completion from any OpenAI-compatible endpoint,
 * parsing SSE chunks for text deltas, tool calls, and token/cache usage.
 */
export async function streamChatCompletion(
  options: StreamCompletionOptions,
): Promise<StreamCompletionResult> {
  const { profile, model, messages, tools, temperature, signal, onTextDelta } =
    options;

  const url = normalizeBaseUrl(profile.baseUrl);
  const body: Record<string, unknown> = {
    model,
    messages,
    stream: options.generation?.mode !== "json",
  };
  const generation = options.generation;
  if (!generation?.mode) body.stream_options = { include_usage: true };
  if (generation?.effort) body.reasoning_effort = generation.effort;
  if (generation?.limit) {
    body[generation.limitField === "max_tokens" ? "max_tokens" : "max_completion_tokens"] = generation.limit;
  }
  if (temperature !== undefined) {
    body.temperature = temperature;
  }
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (profile.apiKey.trim()) {
    headers["Authorization"] = `Bearer ${profile.apiKey.trim()}`;
  }

  const fetchFn = getFetch();
  const response = await fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `API 请求失败 (${response.status}): ${errText.slice(0, 400) || response.statusText}`,
    );
  }

  // Fallback if provider ignores stream:true and returns plain JSON
  const contentType = response.headers.get("content-type") || "";
  if (!body.stream || contentType.includes("application/json")) {
    const data: any = await response.json();
    if (data?.error) throw new Error(data.error.message || "API 返回错误");
    const choice = data?.choices?.[0];
    const text = choice?.message?.content ?? "";
    if (text && onTextDelta) {
      onTextDelta(text);
    }
    const toolCalls = (choice?.message?.tool_calls ?? []).map((tc: any) => ({
      id: tc.id || `call_${Math.random().toString(36).slice(2, 8)}`,
      name: tc.function?.name || "",
      argumentsJson: tc.function?.arguments || "{}",
    }));
    if (!text.trim() && !toolCalls.length) throw new Error("没有收到回答，请检查模型和输出上限");
    return {
      reasoning: choice?.message?.reasoning_content,
      content: text,
      toolCalls,
      finishReason: choice?.finish_reason ?? null,
      usage: extractUsage(data?.usage),
    };
  }

  if (!response.body) {
    throw new Error("响应体为空，无法读取流式输出");
  }

  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = createTextDecoder();

  let reasoning = "";
  let finished = false;
  let buffer = "";
  let content = "";
  let finishReason: string | null = null;
  let usage: RequestUsage | undefined;

  const toolCallsMap = new Map<
    number,
    { id: string; name: string; argumentsJson: string }
  >();

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") { finished = true; return; }

    let parsed: any;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    if (parsed?.error) throw new Error(parsed.error.message || "流式 API 返回错误");
    if (parsed.usage) {
      usage = extractUsage(parsed.usage) ?? usage;
    }

    const choice = parsed.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }

    const delta = choice.delta;
    if (!delta) return;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;

    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      onTextDelta?.(delta.content);
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tcDelta of delta.tool_calls) {
        const index = Number(tcDelta.index ?? 0);
        const existing = toolCallsMap.get(index) ?? {
          id: tcDelta.id || `call_${index}_${Date.now().toString(36)}`,
          name: "",
          argumentsJson: "",
        };
        if (tcDelta.id) existing.id = tcDelta.id;
        if (tcDelta.function?.name) existing.name += tcDelta.function.name;
        if (tcDelta.function?.arguments) {
          existing.argumentsJson += tcDelta.function.arguments;
        }
        toolCallsMap.set(index, existing);
      }
    }
  };

  try {
    while (!finished) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
        if (finished) break;
      }
    }
    if (!finished && buffer.trim()) processLine(buffer);
  } finally {
    void reader.cancel().catch(() => {});
  }
  if (!content.trim() && !toolCallsMap.size) throw new Error("没有收到回答，请检查流式模式和输出上限");

  const toolCalls = Array.from(toolCallsMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc);

  return {
    reasoning: reasoning || undefined,
    content,
    toolCalls,
    finishReason,
    usage,
  };
}

export async function fetchProfileModels(
  profile: Pick<ApiProfile, "baseUrl" | "apiKey">,
): Promise<{ ok: boolean; models: string[]; message: string; details?: string }> {
  const url = normalizeModelsUrl(profile.baseUrl);
  if (!url) {
    return { ok: false, models: [], message: "请先填写有效的 API 地址（Base URL）" };
  }
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (profile.apiKey.trim()) {
      headers["Authorization"] = `Bearer ${profile.apiKey.trim()}`;
    }
    const fetchFn = getFetch();
    const response = await fetchFn(url, {
      method: "GET",
      headers,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return {
        ok: false,
        models: [],
        message: `获取模型列表失败 (${response.status})`,
        details: errText.slice(0, 600) || response.statusText,
      };
    }
    const payload: any = await response.json();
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
    const result = await streamChatCompletion({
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
