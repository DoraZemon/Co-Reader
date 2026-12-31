import type { AnswerSource, ModelOptions, OpenAIChatMessage, ToolCallRecord } from "../../types";
import type { StreamCompletionOptions, StreamCompletionResult } from "./openaiClient";
import { addSource, collectAnnotations, fileSource, webSource } from "./citations";
import { allowedDomains, validateOptions, vectorIds } from "./modelOptions";
import { apiRequest, extractUsage, readEvents } from "./transport";

type ResponseItem = Record<string, any>;

function inputItems(messages: OpenAIChatMessage[]): ResponseItem[] {
  const items: ResponseItem[] = [];
  for (const message of messages) {
    if (message.responseOutput) {
      // IDs, encrypted reasoning and built-in calls must stay in their original order.
      items.push(...message.responseOutput);
    } else if (message.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: message.content,
      });
    } else {
      const content = Array.isArray(message.content)
        ? message.content.map((part) =>
            part.type === "image_url"
              ? {
                  type: "input_image",
                  image_url: part.image_url?.url,
                  detail: part.image_url?.detail ?? "auto",
                }
              : { type: "input_text", text: part.text ?? "" },
          )
        : (message.content ?? "");
      items.push({ role: message.role, content });
    }
  }
  return items;
}

export function hostedTools(options: ModelOptions): ResponseItem[] {
  if (options.protocol !== "responses") return [];
  validateOptions(options);
  const tools: ResponseItem[] = [];
  if (options.web === "web_search" || options.web === "web_search_preview") {
    const domains = options.web === "web_search" ? allowedDomains(options.domains) : [];
    tools.push({
      type: options.web,
      ...(domains.length && { filters: { allowed_domains: domains } }),
      ...(options.web === "web_search" && options.cacheOnly && { external_web_access: false }),
      ...(options.searchContext && { search_context_size: options.searchContext }),
    });
  }
  if (options.files) {
    tools.push({
      type: "file_search",
      vector_store_ids: vectorIds(options.storeIds),
      ...(options.maxResults && { max_num_results: options.maxResults }),
    });
  }
  return tools;
}

export function responsesPayload(opts: StreamCompletionOptions): ResponseItem {
  const generation = opts.generation ?? {};
  const body: ResponseItem = {
    model: opts.model,
    input: inputItems(opts.messages),
    stream: generation.mode !== "json",
    store: false,
  };
  const tools = (opts.tools ?? []).map(({ function: fn }) => ({
    type: "function",
    ...fn,
    strict: false, // PDF tools intentionally have optional arguments
  }));
  const include: string[] = [];
  if (tools.length) include.push("reasoning.encrypted_content");
  const hosted = hostedTools({ ...generation, protocol: "responses" });
  if (generation.web === "web_search") include.push("web_search_call.action.sources");
  if (generation.files) include.push("file_search_call.results");
  if (include.length) body.include = include;
  if (tools.length || hosted.length) body.tools = [...tools, ...hosted];
  if (generation.hostedLimit && hosted.length) body.max_tool_calls = generation.hostedLimit;
  if (!opts.messages.some((message) => message.role === "tool")) {
    const force =
      generation.searchPolicy === "file"
        ? "file_search"
        : generation.searchPolicy === "web"
          ? generation.web
          : undefined;
    if (force && hosted.some((tool) => tool.type === force)) body.tool_choice = { type: force };
  }
  if (generation.effort) body.reasoning = { effort: generation.effort };
  if (generation.verbosity) body.text = { verbosity: generation.verbosity };
  if (generation.limit) body.max_output_tokens = generation.limit;
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  return body;
}

function hostedRecord(item: ResponseItem): ToolCallRecord {
  const web = item.type === "web_search_call";
  const action = item.action ?? {};
  const sources: AnswerSource[] = [];
  let excerpt = "";
  if (web) {
    for (const ref of Array.isArray(action.sources) ? action.sources : [])
      addSource(sources, webSource(ref?.url, ref?.title));
    addSource(sources, webSource(action.url));
  } else {
    const results = Array.isArray(item.results) ? item.results : [];
    for (const hit of results) addSource(sources, fileSource(hit));
    excerpt = results
      .slice(0, 5)
      .map((hit) => [hit?.filename, String(hit?.text ?? "").slice(0, 320)].filter(Boolean).join(" · "))
      .join("\n");
  }
  const query = web ? (action.queries ?? action.query ?? action.url ?? action.type) : item.queries;
  return {
    origin: web ? "web" : "file",
    status: item.status,
    name: web ? "web_search" : "file_search",
    id: item.id ?? item.type,
    argumentsJson: JSON.stringify(query ?? []),
    resultText: [item.status, excerpt].filter(Boolean).join("\n"),
    sources,
    createdAt: Date.now(),
  };
}

/** Parse only final public output. Opaque model state is ephemeral and never an answer. */
export function parseResponse(response: ResponseItem): StreamCompletionResult {
  if (response?.error || ["failed", "cancelled"].includes(response?.status)) {
    throw new Error(response?.error?.message || "Responses 请求失败或已取消");
  }
  const incomplete = response?.status === "incomplete";
  const reason = response?.incomplete_details?.reason;
  if (incomplete && reason !== "max_output_tokens") {
    throw new Error("Responses 未完成回答：" + (reason ?? "未知原因"));
  }
  if (response?.status && !incomplete && response.status !== "completed") {
    throw new Error("Responses 未完成回答：" + response.status);
  }
  const output: ResponseItem[] = Array.isArray(response?.output) ? response.output : [];
  const sources: AnswerSource[] = [];
  const hostedCalls: ToolCallRecord[] = [];
  const toolCalls: StreamCompletionResult["toolCalls"] = [];
  let content = "";
  for (const item of output) {
    if (item.type === "message") {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        const text =
          part.type === "refusal" ? part.refusal : part.type === "output_text" ? part.text : null;
        if (typeof text !== "string" || !text) continue;
        if (content) content += "\n\n";
        collectAnnotations(sources, part.annotations, text, content.length);
        content += text;
      }
    } else if (item.type === "function_call" && !incomplete) {
      if (
        typeof item.call_id !== "string" ||
        !item.call_id ||
        typeof item.name !== "string" ||
        !item.name ||
        typeof item.arguments !== "string" ||
        (item.status && item.status !== "completed") ||
        toolCalls.some((tc) => tc.id === item.call_id)
      ) {
        throw new Error("Responses 返回的工具调用不完整或重复。");
      }
      toolCalls.push({ id: item.call_id, name: item.name, argumentsJson: item.arguments });
    } else if (item.type === "web_search_call" || item.type === "file_search_call") {
      hostedCalls.push(hostedRecord(item));
    }
  }
  if (!content && typeof response?.output_text === "string") content = response.output_text;
  if (!content.trim() && !toolCalls.length) {
    throw new Error(
      incomplete
        ? "输出额度耗尽，请增加输出上限或降低推理强度。"
        : "没有收到 Responses 回答，请核对接口协议及模型。",
    );
  }
  return {
    content,
    sources,
    hostedCalls,
    toolCalls,
    usage: extractUsage(response.usage),
    finishReason: incomplete ? "length" : toolCalls.length ? "tool_calls" : "stop",
    ...(toolCalls.length && { responseOutput: output }),
  };
}

/** Some gateways send a usage-only terminal frame. Rebuild the ordered output
 * in that case, preferring complete items to deltas, without duplicating text. */
function collectFrame(items: Map<number, ResponseItem>, frame: ResponseItem, type: string) {
  const index = frame.output_index ?? 0;
  if (type === "response.output_item.done" || type === "response.output_item.added") {
    if (frame.item) {
      const previous = frame.item.id && [...items].find(([, item]) => item.id === frame.item.id);
      items.set(frame.output_index ?? previous?.[0] ?? items.size, frame.item);
    }
    return;
  }
  if (type.startsWith("response.function_call_arguments.")) {
    const item = items.get(index);
    if (item?.type !== "function_call") return;
    if (type.endsWith(".delta")) item.arguments = (item.arguments ?? "") + (frame.delta ?? "");
    if (type.endsWith(".done") && typeof frame.arguments === "string") {
      item.arguments = frame.arguments;
      item.status = "completed";
    }
    return;
  }
  if (!/^response\.(?:content_part|output_text|refusal)\./.test(type)) return;
  const item = items.get(index) ?? { type: "message", role: "assistant", content: [] };
  if (item.type !== "message") return;
  items.set(index, item);
  const partIndex = frame.content_index ?? 0;
  if (!Number.isSafeInteger(partIndex) || partIndex < 0 || partIndex > 10_000) {
    throw new Error("Responses 内容序号无效。");
  }
  const parts = (item.content ??= []);
  if (frame.part) {
    parts[partIndex] = frame.part;
    return;
  }
  const refusal = type.startsWith("response.refusal.");
  const field = refusal ? "refusal" : "text";
  const part = (parts[partIndex] ??= { type: refusal ? "refusal" : "output_text" });
  if (type.endsWith(".delta") && typeof frame.delta === "string") {
    part[field] = (part[field] ?? "") + frame.delta;
  } else if (type.endsWith(".done") && typeof frame[field] === "string") {
    part[field] = frame[field];
  } else if (type === "response.output_text.annotation.added" && frame.annotation) {
    (part.annotations ??= []).push(frame.annotation);
  }
}

export async function streamResponses(opts: StreamCompletionOptions): Promise<StreamCompletionResult> {
  const body = responsesPayload(opts);
  return apiRequest(
    opts.profile,
    "responses",
    {
      method: "POST",
      body: JSON.stringify(body),
      signal: opts.signal,
    },
    async (response, activity) => {
      if (!body.stream || response.headers.get("content-type")?.includes("json")) {
        const result = parseResponse((await response.json()) as ResponseItem);
        if (result.content) opts.onTextDelta?.(result.content);
        return result;
      }
      let terminal: ResponseItem | undefined;
      const items = new Map<number, ResponseItem>();
      // SSE deltas are provisional. Only a terminal event may authorize local tool execution.
      await readEvents(response, activity, (frame, event) => {
        const type = String(frame.type ?? event);
        collectFrame(items, frame, type);
        if (type === "response.output_text.delta" || type === "response.refusal.delta") {
          if (typeof frame.delta === "string") opts.onTextDelta?.(frame.delta);
        } else if (
          type === "response.web_search_call.in_progress" ||
          type === "response.web_search_call.searching"
        ) {
          opts.onStatusChange?.("正在联网搜索…");
        } else if (
          type === "response.file_search_call.in_progress" ||
          type === "response.file_search_call.searching"
        ) {
          opts.onStatusChange?.("正在检索向量库…");
        } else if (type === "response.failed" || type === "response.cancelled") {
          throw new Error(frame.response?.error?.message || "Responses 请求失败或已取消");
        } else if (type === "response.completed" || type === "response.incomplete") {
          terminal = {
            ...frame.response,
            status:
              type === "response.incomplete" ? "incomplete" : (frame.response?.status ?? "completed"),
          };
          return true;
        }
      });
      if (!terminal) throw new Error("Responses 流意外中断，未收到完成事件。");
      if (!terminal.output?.length && items.size) {
        terminal.output = [...items].sort(([a], [b]) => a - b).map(([, item]) => item);
      }
      return parseResponse(terminal);
    },
  );
}
